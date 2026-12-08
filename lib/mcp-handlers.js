// 扩展侧的方法路由：Bridge 收到的每个 request 都在这里变成一次 Rancher API 调用。
// 所有 Rancher 请求都带浏览器 Cookie（credentials: include），MCP Server 永远看不到 Cookie。

import { RancherApiClient, RancherRequestError, withQuery } from "./rancher-api.js";
import { bridgeError, methodNames, permissionForMethod } from "./bridge-protocol.js";
import { sitesFromWatches, findSite, assertClusterAccessible, normalizeBaseUrlText } from "./rancher-sites.js";
import { mcpSettingsFromSettings } from "./mcp-settings.js";
import { auditRecord, appendAudit, MCP_AUDIT_STORAGE_KEY } from "./mcp-audit.js";
import {
  WORKLOAD_KINDS,
  workloadKindFromString,
  workloadResourcePath,
  workloadListRow,
  workloadListSummary,
  normalizeWorkload,
  rolloutStatusForWorkload,
  rolloutHistoryRows,
  normalizePod,
  podListPath,
  podOwnerFilter,
  podPhaseFilter,
  restartHistory,
  podConditions,
  containerStatuses,
  resourceApiPath,
  RESOURCE_PATHS
} from "./rancher-workloads.js";
import {
  eventsApiPath,
  eventsV1ApiPath,
  normalizeEvent,
  dedupeEvents,
  sortEvents,
  filterEvents,
  warningEvents,
  summarizeEvents
} from "./rancher-events.js";
import { extractErrorLines, errorLineStats, mergeLogEvidence, emptyLogsHint, logsAreEmpty } from "./rancher-logs.js";
import {
  OPERATION_LABELS,
  OperationRegistry,
  buildOperationPreview,
  verifyResourceVersion,
  applyOperation,
  operationSignature,
  operationDigest,
  approvalViewModel,
  TERMINAL_STATES
} from "./rancher-operations.js";
import {
  validateExecCommand,
  execPodCommand,
  execCapabilities,
  execWebSocketUrl,
  TerminalSession
} from "./rancher-exec.js";
import { redactText } from "./redaction.js";

export const CONSOLE_KINDS = ["Cluster", "Namespace", "Deployment", "Pod", "Service"];

export const RESOURCE_YAML_KINDS = [
  "Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob",
  "Pod", "Service", "Ingress", "Endpoints", "Node", "Namespace", "ConfigMap"
];

function randomId(prefix, now = () => Date.now()) {
  const random = globalThis.crypto?.randomUUID?.()
    || `${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${random}`.slice(0, 96);
}

function boundedText(text, limit = 262144) {
  const value = String(text ?? "");
  return value.length > limit ? value.slice(0, limit) : value;
}

function safeNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

export function consoleRouteFor(site, { resourceKind, namespace, resourceName }) {
  const base = site.baseUrl.replace(/\/$/, "");
  const clusterId = encodeURIComponent(site.clusterId || "");
  const ns = encodeURIComponent(namespace || "");
  const name = encodeURIComponent(resourceName || "");
  if (resourceKind === "Cluster") {
    return { url: `${base}/dashboard/c/${clusterId}/`, verified: true };
  }
  if (resourceKind === "Deployment" && namespace && resourceName) {
    return {
      url: `${base}/dashboard/c/${clusterId}/apps.deployment/${ns}/${name}`,
      verified: true
    };
  }
  // 未验证的路由一律退回 Cluster 页面，不拼接凭猜测的 URL。
  return {
    url: `${base}/dashboard/c/${clusterId}/`,
    verified: false,
    note: `${resourceKind} 详情页路由未在当前 Rancher 版本验证，已打开 Cluster 页面`
  };
}

export class RancherMcpHandlers {
  constructor({
    getWatches = async () => [],
    getSettings = async () => ({}),
    apiFactory = (baseUrl, clusterId) => new RancherApiClient({ baseUrl, clusterId }),
    consoleOpener = async () => ({ opened: false }),
    approvalService = null,
    store = null,
    now = () => Date.now(),
    terminalFactory = (options) => new TerminalSession(options),
    WebSocketImpl = globalThis.WebSocket,
    onTerminalOutput = null
  } = {}) {
    this.getWatches = getWatches;
    this.getSettings = getSettings;
    this.apiFactory = apiFactory;
    this.consoleOpener = consoleOpener;
    this.approvalService = approvalService;
    this.store = store;
    this.now = now;
    this.terminalFactory = terminalFactory;
    this.WebSocketImpl = WebSocketImpl;
    this.onTerminalOutput = onTerminalOutput;
    this.registry = new OperationRegistry({ now });
    this.terminals = new Map();
  }

  async settings() {
    return mcpSettingsFromSettings(await this.getSettings());
  }

  async sites() {
    const settings = await this.getSettings();
    return sitesFromWatches(await this.getWatches(), settings);
  }

  assertPermission(method) {
    // 权限在这里做一次，Daemon 侧还会再做一次；两层都不依赖 AI 的自述。
    return permissionForMethod(method);
  }

  async siteFor(params) {
    const sites = await this.sites();
    return findSite(sites, params.siteId);
  }

  async contextFor(params, { requireCluster = true } = {}) {
    const site = await this.siteFor(params);
    if (requireCluster && params.clusterId) {
      assertClusterAccessible(site, params.clusterId);
    }
    const api = this.apiFactory(site.baseUrl, params.clusterId || "");
    return { site, api };
  }

  async checkPermission(method) {
    const level = permissionForMethod(method);
    if (level === "read") return true;
    const settings = await this.settings();
    if (level === "operations" && settings.permissions.operations) return true;
    if (level === "terminal" && settings.permissions.terminal) return true;
    throw new RancherRequestError(
      "PERMISSION_DENIED",
      level === "terminal"
        ? "扩展设置里没有开启 Terminal Exec 权限"
        : "扩展设置里没有开启运维操作权限"
    );
  }

  async audit(entry) {
    const record = auditRecord(entry, () => new Date(this.now()));
    if (this.store) {
      try {
        const current = (await this.store.get?.(MCP_AUDIT_STORAGE_KEY)) || [];
        await this.store.set?.(MCP_AUDIT_STORAGE_KEY, appendAudit(current, record));
      } catch {
        // 记录失败不能影响主流程。
      }
    }
    return record;
  }

  async dispatch(method, params = {}, meta = {}) {
    const handler = HANDLERS[method];
    if (!handler) {
      throw new RancherRequestError("INVALID_ARGUMENT", `扩展不支持 ${method}`);
    }
    await this.checkPermission(method);
    const startedAt = this.now();
    try {
      const result = await handler.call(this, params, meta);
      return result;
    } catch (error) {
      const code = error?.code || (error instanceof RancherRequestError ? error.code : "UPSTREAM_ERROR");
      await this.audit({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta.clientName || "",
        tool_name: method,
        operation_id: params?.operationId || "",
        site_id: params?.siteId || "",
        cluster_id: params?.clusterId || "",
        namespace: params?.namespace || "",
        resource_kind: params?.kind || params?.resourceKind || "",
        resource_name: params?.name || params?.pod || params?.resourceName || "",
        operation: method,
        approval_status: "n/a",
        result: "failed",
        error_code: code,
        duration_ms: this.now() - startedAt
      });
      throw error;
    }
  }

  // —— 站点与集群 ——

  async "site.list"() {
    const sites = await this.sites();
    const settings = await this.settings();
    return {
      sites: sites.map((site) => ({
        site_id: site.siteId,
        label: site.label,
        base_url: site.baseUrl,
        clusters: site.clusters,
        watch_count: site.watchCount
      })),
      permissions: settings.permissions,
      enabled: settings.enabled
    };
  }

  async "site.get"(params) {
    const site = await this.siteFor(params);
    return {
      site_id: site.siteId,
      label: site.label,
      base_url: site.baseUrl,
      clusters: site.clusters,
      known_namespaces: site.knownNamespaces,
      watch_count: site.watchCount
    };
  }

  async "cluster.list"(params) {
    const site = await this.siteFor(params);
    const api = this.apiFactory(site.baseUrl, "");
    let rows = [];
    let permission = "granted";
    try {
      const page = await api.listPage("/api/v1/clusters", { limit: params.limit || 100 });
      rows = page.items.map((cluster) => ({
        cluster_id: cluster?.id || cluster?.metadata?.name || "",
        name: cluster?.name || cluster?.spec?.displayName || "",
        state: cluster?.state || cluster?.status?.phase || "",
        kubernetes_version: cluster?.version?.gitVersion || "",
        node_count: safeNumber(cluster?.status?.nodeCount ?? cluster?.nodeCount, 0),
        provider: cluster?.provider || "",
        monitored: site.clusters.includes(cluster?.id || "")
      }));
    } catch (error) {
      if (error?.code !== "PERMISSION_DENIED" && error?.code !== "AUTH_EXPIRED") throw error;
      permission = error.code === "AUTH_EXPIRED" ? "auth-expired" : "denied";
    }
    if (!rows.length) {
      rows = site.clusters.map((clusterId) => ({
        cluster_id: clusterId,
        name: "",
        state: "unknown",
        kubernetes_version: "",
        node_count: 0,
        provider: "",
        monitored: true
      }));
    }
    const start = Math.max(0, params.offset || 0);
    const sliced = rows.slice(start, start + (params.limit || 100));
    return {
      clusters: sliced,
      total: rows.length,
      permission,
      note: permission === "denied"
        ? "当前 Rancher 账号没有 Cluster 列表权限，仅返回已监控的 Cluster"
        : ""
    };
  }

  async "cluster.get"(params) {
    const { site, api } = await this.contextFor(params);
    try {
      const cluster = await api.getJson(`/api/v1/clusters/${encodeURIComponent(params.clusterId)}`);
      return {
        cluster_id: params.clusterId,
        name: cluster?.name || cluster?.spec?.displayName || "",
        state: cluster?.state || cluster?.status?.phase || "",
        kubernetes_version: cluster?.version?.gitVersion || "",
        node_count: safeNumber(cluster?.status?.nodeCount, 0),
        provider: cluster?.provider || "",
        conditions: cluster?.conditions || [],
        monitored: site.clusters.includes(params.clusterId),
        resource_version: cluster?.metadata?.resourceVersion || ""
      };
    } catch (error) {
      if (error?.code !== "PERMISSION_DENIED") throw error;
      return {
        cluster_id: params.clusterId,
        monitored: true,
        permission: "denied",
        note: "当前 Rancher 账号没有读取 Cluster 详情的权限，只返回已监控的 Cluster 标识"
      };
    }
  }

  async "cluster.health"(params) {
    const { api } = await this.contextFor(params);
    const nodes = await api.collectList("/api/v1/nodes", { limit: 100, pageSize: 100 });
    const readyNodes = nodes.items.filter((node) =>
      (node?.status?.conditions || []).some((item) => item.type === "Ready" && item.status === "True")
    );
    const deployments = await api.collectList("/apis/apps/v1/deployments", { limit: 200, pageSize: 200 });
    const rows = deployments.items.map((resource) => workloadListRow("deployment", resource));
    const watched = (await this.getWatches()).filter((watch) =>
      String(watch.clusterId) === String(params.clusterId)
    );
    return {
      cluster_id: params.clusterId,
      nodes: {
        total: nodes.total || nodes.items.length,
        ready: readyNodes.length,
        not_ready: nodes.items.length - readyNodes.length
      },
      workloads: workloadListSummary(rows),
      watched_deployments: watched.map((watch) => ({
        namespace: watch.namespace,
        deployment: watch.deployment
      }))
    };
  }

  async "namespace.list"(params) {
    const { api } = await this.contextFor(params);
    const page = await api.collectList("/api/v1/namespaces", {
      limit: params.limit || 100,
      offset: params.offset || 0,
      pageSize: 100
    });
    return {
      namespaces: page.items.map((item) => ({
        name: item?.metadata?.name || "",
        status: item?.status?.phase || "",
        labels: item?.metadata?.labels || {},
        created_at: item?.metadata?.creationTimestamp || ""
      })),
      total: page.total,
      truncated: page.truncated
    };
  }

  // —— 工作负载 ——

  async "workload.list"(params) {
    const kindKey = workloadKindFromString(params.kind || "deployment");
    if (!kindKey) throw new RancherRequestError("INVALID_ARGUMENT", `工作负载类型只支持 ${Object.keys(WORKLOAD_KINDS).join(" / ")}`);
    const { api } = await this.contextFor(params);
    const path = params.namespace
      ? workloadResourcePath(kindKey, { namespace: params.namespace })
      : workloadResourcePath(kindKey, {});
    const page = await api.collectList(path, {
      limit: params.limit || 100,
      offset: params.offset || 0,
      pageSize: 200
    });
    let rows = page.items.map((resource) => workloadListRow(kindKey, resource));
    if (params.name) {
      const needle = String(params.name).toLowerCase();
      rows = rows.filter((row) => row.name.toLowerCase().includes(needle));
    }
    if (params.includePods) {
      const enrich = rows.slice(0, 10);
      for (const row of enrich) {
        const podPath = podListPath({ namespace: row.namespace });
        const pods = await api.collectList(podPath, { limit: 200, pageSize: 200 });
        const owned = pods.items.filter((pod) =>
          (pod?.metadata?.ownerReferences || []).some((owner) => owner.name === row.name)
        );
        row.pods = owned.map(normalizePod);
        row.restarts = row.pods.reduce((sum, pod) => sum + pod.restart_count, 0);
      }
    }
    return {
      kind: WORKLOAD_KINDS[kindKey].kind,
      workloads: rows,
      total: page.total,
      truncated: page.truncated,
      summary: workloadListSummary(rows)
    };
  }

  async workloadDetail(params, { includePods = true } = {}) {
    const kindKey = workloadKindFromString(params.kind || "deployment");
    if (!kindKey) throw new RancherRequestError("INVALID_ARGUMENT", "工作负载类型无效");
    const { api } = await this.contextFor(params);
    const resource = await api.getJson(workloadResourcePath(kindKey, { namespace: params.namespace, name: params.name }));
    const context = { pods: [], replicaSets: [] };
    if (includePods) {
      const pods = await api.collectList(podListPath({ namespace: params.namespace }), { limit: 500, pageSize: 500 });
      context.pods = pods.items;
      if (kindKey === "deployment") {
        const replicaSets = await api.collectList(
          withQuery(`/apis/apps/v1/namespaces/${encodeURIComponent(params.namespace)}/replicasets`, { limit: 500 }),
          { limit: 500, pageSize: 500 }
        );
        context.replicaSets = replicaSets.items;
      }
    }
    return { kindKey, api, resource, detail: normalizeWorkload(kindKey, resource, context) };
  }

  async "workload.get"(params) {
    const { resource, detail } = await this.workloadDetail(params, { includePods: params.includePods !== false });
    return {
      ...detail,
      containers: detail.containers,
      resource_version: resource?.metadata?.resourceVersion || "",
      annotations: resource?.metadata?.annotations || {}
    };
  }

  async "workload.rolloutStatus"(params) {
    const kindKey = workloadKindFromString(params.kind || "deployment");
    if (!kindKey) throw new RancherRequestError("INVALID_ARGUMENT", "工作负载类型无效");
    const { api } = await this.contextFor(params);
    const resource = await api.getJson(workloadResourcePath(kindKey, { namespace: params.namespace, name: params.name }));
    const pods = await api.collectList(podListPath({ namespace: params.namespace }), { limit: 500, pageSize: 500 });
    const status = rolloutStatusForWorkload(kindKey, resource, { pods: pods.items, replicaSets: [] });
    return {
      ...status,
      progressing: status.ready < status.desired || status.updated < status.desired,
      pod_count: status.pods.length
    };
  }

  async "workload.rolloutHistory"(params) {
    const kindKey = workloadKindFromString(params.kind || "deployment");
    if (!kindKey) throw new RancherRequestError("INVALID_ARGUMENT", "工作负载类型无效");
    const { api } = await this.contextFor(params);
    const resource = await api.getJson(workloadResourcePath(kindKey, { namespace: params.namespace, name: params.name }));
    if (kindKey !== "deployment") {
      return {
        kind: WORKLOAD_KINDS[kindKey].kind,
        history: [{
          revision: resource?.metadata?.annotations?.["deployment.kubernetes.io/revision"] || "",
          created_at: resource?.metadata?.creationTimestamp || "",
          images: (resource?.spec?.template?.spec?.containers || []).map((container) => container.image),
          note: `${WORKLOAD_KINDS[kindKey].kind} 没有 ReplicaSet 发布历史`
        }]
      };
    }
    const replicaSets = await api.collectList(
      withQuery(`/apis/apps/v1/namespaces/${encodeURIComponent(params.namespace)}/replicasets`, { limit: 500 }),
      { limit: 500, pageSize: 500 }
    );
    return {
      kind: "Deployment",
      history: rolloutHistoryRows(replicaSets.items, params.limit || 10)
    };
  }

  // —— Pod ——

  async "pod.list"(params) {
    const { api } = await this.contextFor(params);
    const path = podListPath({ namespace: params.namespace, labelSelector: params.labelSelector });
    const page = await api.collectList(path, {
      limit: params.limit || 100,
      offset: params.offset || 0,
      pageSize: 200
    });
    let pods = page.items;
    pods = podOwnerFilter(pods, { ownerKind: params.ownerKind, ownerName: params.ownerName });
    pods = podPhaseFilter(pods, params.phase);
    const rows = pods.map(normalizePod);
    return {
      pods: rows,
      total: page.total,
      truncated: page.truncated,
      abnormal: rows.filter((pod) => !pod.ready || pod.restart_count > 0).length
    };
  }

  async podResource(params) {
    const { api } = await this.contextFor(params);
    const pod = await api.getJson(`/api/v1/namespaces/${encodeURIComponent(params.namespace)}/pods/${encodeURIComponent(params.pod)}`);
    return { api, pod };
  }

  async "pod.get"(params) {
    const { pod } = await this.podResource(params);
    return {
      pod: normalizePod(pod),
      spec: {
        node_name: pod?.spec?.nodeName || "",
        service_account: pod?.spec?.serviceAccountName || "",
        restart_policy: pod?.spec?.restartPolicy || "",
        containers: (pod?.spec?.containers || []).map((container) => ({
          name: container.name,
          image: container.image,
          resources: container.resources || {},
          probes: {
            readiness: Boolean(container.readinessProbe),
            liveness: Boolean(container.livenessProbe),
            startup: Boolean(container.startupProbe)
          }
        })),
        volumes: (pod?.spec?.volumes || []).map((volume) => volume.name)
      },
      status: {
        phase: pod?.status?.phase || "",
        pod_ip: pod?.status?.podIP || "",
        host_ip: pod?.status?.hostIP || "",
        qos_class: pod?.status?.qosClass || "",
        conditions: podConditions(pod).conditions
      }
    };
  }

  async "pod.containers"(params) {
    const { pod } = await this.podResource(params);
    return {
      pod: pod?.metadata?.name || "",
      containers: containerStatuses(pod),
      spec_containers: (pod?.spec?.containers || []).map((container) => container.name)
    };
  }

  async "pod.conditions"(params) {
    const { pod } = await this.podResource(params);
    return podConditions(pod);
  }

  async "pod.restartHistory"(params) {
    const { pod } = await this.podResource(params);
    return restartHistory(pod);
  }

  // —— Event ——

  async fetchEvents(api, { namespace, limit = 500, fieldSelector = undefined }) {
    const attempts = [eventsApiPath({ namespace })];
    for (const path of attempts) {
      try {
        const payload = await api.getJson(withQuery(path, {
          limit,
          fieldSelector
        }));
        return payload;
      } catch (error) {
        if (error?.code !== "RESOURCE_NOT_FOUND" && error?.code !== "PERMISSION_DENIED") throw error;
        // 核心 v1 不可用时退回 events.k8s.io/v1。
        const fallback = await api.getJson(withQuery(eventsV1ApiPath({ namespace }), { limit }));
        return fallback;
      }
    }
    return { items: [] };
  }

  async "events.list"(params) {
    const { api } = await this.contextFor(params);
    const payload = await this.fetchEvents(api, { namespace: params.namespace, limit: 500 });
    let events = dedupeEvents((payload?.items || []).map(normalizeEvent));
    events = filterEvents(events, { type: params.type, namespace: params.namespace });
    const limited = sortEvents(events).slice(0, params.limit || 100);
    return {
      events: limited.map((event) => ({
        type: event.type,
        reason: event.reason,
        message: event.message,
        count: event.count,
        first_timestamp: event.first_timestamp,
        last_timestamp: event.last_timestamp,
        regarding_kind: event.regarding_kind,
        regarding_name: event.regarding_name,
        source: event.source
      })),
      total: events.length,
      truncated: limited.length < events.length,
      summary: summarizeEvents(events)
    };
  }

  async "events.resource"(params) {
    const { api } = await this.contextFor(params);
    const payload = await this.fetchEvents(api, { namespace: params.namespace, limit: 500 });
    const events = filterEvents((payload?.items || []).map(normalizeEvent), {
      kind: params.kind,
      name: params.name,
      namespace: params.namespace
    });
    const deduped = sortEvents(dedupeEvents(events));
    return {
      resource: { kind: params.kind, name: params.name, namespace: params.namespace },
      events: deduped.map((event) => ({
        type: event.type,
        reason: event.reason,
        message: event.message,
        count: event.count,
        first_timestamp: event.first_timestamp,
        last_timestamp: event.last_timestamp,
        regarding_kind: event.regarding_kind,
        regarding_name: event.regarding_name,
        source: event.source
      })),
      summary: summarizeEvents(deduped)
    };
  }

  async "events.warnings"(params) {
    const { api } = await this.contextFor(params);
    const payload = await this.fetchEvents(api, { namespace: params.namespace, limit: 500 });
    const events = warningEvents(dedupeEvents((payload?.items || []).map(normalizeEvent)));
    const limited = sortEvents(events).slice(0, params.limit || 100);
    return {
      events: limited,
      total: events.length,
      summary: summarizeEvents(events)
    };
  }

  // —— 节点与网络 ——

  async "node.list"(params) {
    const { api } = await this.contextFor(params);
    const page = await api.collectList("/api/v1/nodes", {
      limit: params.limit || 100,
      offset: params.offset || 0,
      pageSize: 100
    });
    return {
      nodes: page.items.map(nodeRow),
      total: page.total,
      truncated: page.truncated
    };
  }

  async "node.get"(params) {
    const { api } = await this.contextFor(params);
    const node = await api.getJson(`/api/v1/nodes/${encodeURIComponent(params.node)}`);
    return {
      ...nodeRow(node),
      capacity: node?.status?.capacity || {},
      allocatable: node?.status?.allocatable || {},
      conditions: (node?.status?.conditions || []).map((condition) => ({
        type: condition.type,
        status: condition.status,
        reason: condition.reason || "",
        message: condition.message || "",
        last_transition_time: condition.lastTransitionTime || ""
      })),
      addresses: node?.status?.addresses || [],
      taints: node?.spec?.taints || [],
      created_at: node?.metadata?.creationTimestamp || "",
      resource_version: node?.metadata?.resourceVersion || ""
    };
  }

  async "node.metrics"(params) {
    const { api } = await this.contextFor(params);
    const path = params.node
      ? `/apis/metrics.k8s.io/v1beta1/nodes/${encodeURIComponent(params.node)}`
      : "/apis/metrics.k8s.io/v1beta1/nodes";
    try {
      const payload = await api.getJson(path);
      const items = Array.isArray(payload?.items) ? payload.items : [payload];
      return {
        metrics: items.map((item) => ({
          name: item?.metadata?.name || "",
          cpu: item?.usage?.cpu || "",
          memory: item?.usage?.memory || "",
          timestamp: item?.timestamp || ""
        }))
      };
    } catch (error) {
      if (error?.code === "RESOURCE_NOT_FOUND" || error?.code === "PERMISSION_DENIED") {
        throw new RancherRequestError(
          "UNSUPPORTED_FEATURE",
          "当前集群没有安装 Metrics Server，或当前账号无 metrics 读取权限"
        );
      }
      throw error;
    }
  }

  async listSimple(params, kind) {
    const { api } = await this.contextFor(params);
    const path = params.namespace
      ? resourceApiPath(kind, { namespace: params.namespace })
      : resourceApiPath(kind, {});
    const page = await api.collectList(path, {
      limit: params.limit || 100,
      offset: params.offset || 0,
      pageSize: 200
    });
    return { api, page, kind };
  }

  async "service.list"(params) {
    const { page } = await this.listSimple(params, "Service");
    return {
      services: page.items.map((service) => ({
        name: service?.metadata?.name || "",
        namespace: service?.metadata?.namespace || "",
        type: service?.spec?.type || "",
        cluster_ip: service?.spec?.clusterIP || "",
        ports: (service?.spec?.ports || []).map((port) => `${port.port}/${port.protocol || "TCP"}`),
        selector: service?.spec?.selector || {},
        external_ips: service?.spec?.externalIPs || []
      })),
      total: page.total,
      truncated: page.truncated
    };
  }

  async "ingress.list"(params) {
    const { page } = await this.listSimple(params, "Ingress");
    return {
      ingresses: page.items.map((ingress) => ({
        name: ingress?.metadata?.name || "",
        namespace: ingress?.metadata?.namespace || "",
        class_name: ingress?.spec?.ingressClassName || "",
        hosts: (ingress?.spec?.rules || []).map((rule) => rule.host).filter(Boolean),
        paths: (ingress?.spec?.rules || []).flatMap((rule) =>
          (rule?.http?.paths || []).map((item) => `${rule.host || "*"}${item.path || "/"}`)
        ),
        tls: (ingress?.spec?.tls || []).map((item) => (item.hosts || []).join(","))
      })),
      total: page.total,
      truncated: page.truncated
    };
  }

  async "endpoint.list"(params) {
    const { page } = await this.listSimple(params, "Endpoints");
    return {
      endpoints: page.items.map((endpoint) => ({
        name: endpoint?.metadata?.name || "",
        namespace: endpoint?.metadata?.namespace || "",
        subsets: (endpoint?.subsets || []).length,
        addresses: (endpoint?.subsets || []).flatMap((subset) =>
          (subset.addresses || []).map((address) => address.ip)
        )
      })),
      total: page.total,
      truncated: page.truncated
    };
  }

  async "resource.yaml"(params) {
    const { api } = await this.contextFor(params);
    const spec = RESOURCE_PATHS[params.kind];
    if (!spec) throw new RancherRequestError("INVALID_ARGUMENT", `资源类型 ${params.kind} 不在白名单内`);
    if (spec.namespaced && !params.namespace) {
      throw new RancherRequestError("INVALID_ARGUMENT", `${params.kind} 必须指定 namespace`);
    }
    const path = resourceApiPath(params.kind, { namespace: params.namespace, name: params.name });
    if (params.kind === "ConfigMap") {
      // ConfigMap 内容可能包含凭据，默认只返回元数据。
      const meta = await api.getJson(path);
      return {
        kind: params.kind,
        name: params.name,
        namespace: params.namespace,
        yaml: "",
        note: "ConfigMap 内容可能包含凭据，默认只返回元数据；需要内容请人工在 Rancher 控制台查看",
        metadata: meta?.metadata || {}
      };
    }
    const yaml = await api.getYaml(path);
    return {
      kind: params.kind,
      name: params.name,
      namespace: params.namespace,
      yaml: boundedText(yaml, 262144),
      truncated: yaml.length > 262144
    };
  }

  // —— 控制台 ——

  async "console.open"(params) {
    const site = await this.siteFor(params);
    const watches = await this.getWatches();
    let watch = null;
    if (params.resourceKind === "Deployment" && params.namespace && params.resourceName) {
      watch = watches.find((item) =>
        normalizeBaseUrlText(item.baseUrl) === site.baseUrl &&
        String(item.clusterId) === String(params.clusterId || "") &&
        item.namespace === params.namespace &&
        item.deployment === params.resourceName
      ) || null;
    }
    const route = consoleRouteFor(
      { baseUrl: site.baseUrl, clusterId: params.clusterId || "" },
      { resourceKind: params.resourceKind, namespace: params.namespace, resourceName: params.resourceName }
    );
    const url = watch?.sourceUrl || route.url;
    const opened = await this.consoleOpener(url, {
      siteId: site.siteId,
      clusterId: params.clusterId,
      resourceKind: params.resourceKind,
      resourceName: params.resourceName || ""
    });
    return {
      url,
      opened: Boolean(opened?.opened ?? opened),
      verified: Boolean(watch?.sourceUrl) || route.verified,
      note: watch?.sourceUrl
        ? "已复用监控项的 Rancher 页面地址"
        : route.note || ""
    };
  }

  // —— 日志 ——

  async readLog(params, { previous = false, container = undefined } = {}) {
    const { api } = await this.contextFor(params);
    const result = await api.getPodLogs({
      namespace: params.namespace,
      pod: params.pod,
      container: container ?? params.container,
      previous,
      timestamps: params.timestamps !== false,
      tailLines: params.tailLines,
      sinceSeconds: params.sinceSeconds,
      limitBytes: params.limitBytes
    });
    return {
      pod: params.pod,
      namespace: params.namespace,
      container: result.container || container || "",
      previous: result.previous,
      logs: result.logs,
      truncated: result.truncated,
      bytes: result.bytes,
      lines: result.lines,
      redacted: result.redacted,
      empty: logsAreEmpty(result),
      hint: logsAreEmpty(result) ? emptyLogsHint({ previous: result.previous, container: result.container }) : ""
    };
  }

  async "logs.pod"(params) {
    return this.readLog(params, { previous: false });
  }

  async "logs.container"(params) {
    return this.readLog(params, { previous: false, container: params.container });
  }

  async "logs.previous"(params) {
    return this.readLog(params, { previous: true });
  }

  async "logs.recentErrors"(params) {
    const { api } = await this.contextFor(params);
    const read = async (previous) => {
      try {
        const result = await api.getPodLogs({
          namespace: params.namespace,
          pod: params.pod,
          container: params.container,
          previous,
          timestamps: true,
          tailLines: params.tailLines,
          sinceSeconds: params.sinceSeconds,
          limitBytes: params.limitBytes
        });
        return {
          ...result,
          error_lines: extractErrorLines(result.logs, { maxLines: 100 })
        };
      } catch (error) {
        if (previous && error?.code === "RESOURCE_NOT_FOUND") return null;
        throw error;
      }
    };
    const current = await read(false);
    const previous = params.includePrevious === false ? null : await read(true).catch(() => null);
    return {
      pod: params.pod,
      namespace: params.namespace,
      container: params.container || "",
      evidence: mergeLogEvidence({ current, previous }),
      error_lines: [...(current?.error_lines || [])].slice(0, 200),
      stats: errorLineStats(current?.error_lines || []),
      redacted: current?.redacted || []
    };
  }

  // —— 运维操作 ——

  async approvalFlow(preview, digest, meta) {
    const entry = await this.registry.register(preview, digest);
    if (this.approvalService) {
      const view = await this.approvalService.present(entry);
      entry.view = view;
    }
    const settings = await this.settings();
    const timeoutMs = Math.min(600, Math.max(30, settings.approvalTimeoutSeconds)) * 1000;
    const decision = this.approvalService
      ? await this.approvalService.waitForDecision(entry.operationId, timeoutMs)
      : { decision: "reject", digest: "", at: this.now() };
    if (decision.decision !== "approve") {
      this.registry.reject(entry, decision.decision === "timeout" ? "审批超时，用户未确认" : "用户拒绝执行");
      await this.approvalService?.closeWindow?.(entry.operationId);
      await this.audit({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta?.clientName || "",
        tool_name: `operation.${preview.operation}`,
        operation_id: entry.operationId,
        site_id: preview.siteId,
        cluster_id: preview.clusterId,
        namespace: preview.namespace,
        resource_kind: preview.resourceKind,
        resource_name: preview.resourceName,
        operation: OPERATION_LABELS[preview.operation] || preview.operation,
        approval_status: entry.state,
        result: "rejected",
        error_code: "OPERATION_REJECTED"
      });
      throw new RancherRequestError(
        "OPERATION_REJECTED",
        entry.state === "expired" ? "审批超时，操作未执行" : "用户拒绝执行该操作"
      );
    }
    return entry;
  }

  async "operation.preview"(params, meta) {
    const operation = params.operation;
    if (!OPERATION_LABELS[operation]) {
      throw new RancherRequestError("INVALID_ARGUMENT", `不支持的运维操作 ${operation}`);
    }
    const { site, api } = await this.contextFor(params);
    const operationId = randomId("op", this.now);
    const built = await buildOperationPreview({
      operation,
      params,
      api,
      operationId,
      now: () => new Date(this.now())
    });
    if (!built.ok) throw built.error;
    const preview = { ...built.preview, siteLabel: site.label };
    const digest = await operationDigest(operationSignature({
      operationId,
      operation,
      siteId: preview.siteId,
      clusterId: preview.clusterId,
      namespace: preview.namespace,
      name: preview.resourceName,
      container: params.container || "",
      replicas: params.replicas,
      image: params.image || "",
      resourceVersion: preview.resourceVersion
    }));
    preview.digest = digest;
    const entry = await this.registry.register(preview, digest);
    const view = this.approvalService ? await this.approvalService.present(entry) : approvalViewModel(entry);
    return {
      operation_id: operationId,
      digest,
      state: entry.state,
      expires_at: new Date(entry.expiresAt).toISOString(),
      preview: view,
      approval_page: Boolean(this.approvalService)
    };
  }

  // 写操作执行后立刻回读一次状态：返回给 AI 的是「改完之后是什么样」，不是只回一个 200。
  async readOperationState(api, preview) {
    try {
      if (preview.resourceKind === "Pod") {
        const pod = await api.getJson(`/api/v1/namespaces/${encodeURIComponent(preview.namespace)}/pods/${encodeURIComponent(preview.resourceName)}`);
        return { kind: "Pod", exists: true, phase: pod?.status?.phase || "Unknown" };
      }
      const resource = await api.getJson(
        `/apis/apps/v1/namespaces/${encodeURIComponent(preview.namespace)}/deployments/${encodeURIComponent(preview.resourceName)}`
      );
      const pods = await api.collectList(
        podListPath({ namespace: preview.namespace }),
        { limit: 200, pageSize: 200 }
      ).catch(() => ({ items: [] }));
      const status = rolloutStatusForWorkload("deployment", resource, { pods: pods.items, replicaSets: [] });
      return {
        kind: "Deployment",
        status: status.status,
        desired: status.desired,
        ready: status.ready,
        updated: status.updated,
        available: status.available,
        restarts: status.restarts,
        resource_version: resource?.metadata?.resourceVersion || "",
        restarted_at: status.restarted_at
      };
    } catch (error) {
      return { kind: preview.resourceKind, error: error?.code || "UPSTREAM_ERROR", message: error?.message || "" };
    }
  }

  async "operation.commit"(params, meta) {
    const entry = this.registry.get(params.operationId);
    if (TERMINAL_STATES.has(entry.state)) {
      throw new RancherRequestError(
        "OPERATION_REJECTED",
        `操作已处于终态 ${entry.state}，不会重复执行`
      );
    }
    const decision = this.approvalService
      ? this.approvalService.readView(entry.operationId)
      : null;
    if (!decision) {
      await this.approvalService?.closeWindow?.(entry.operationId);
      throw new RancherRequestError("OPERATION_REJECTED", "操作尚未在审批页面被确认");
    }
    if (decision.decision !== "approve") {
      this.registry.reject(entry, decision.decision === "timeout" ? "审批超时，用户未确认" : "用户拒绝执行");
      await this.approvalService?.closeWindow?.(entry.operationId);
      throw new RancherRequestError(
        "OPERATION_REJECTED",
        decision.decision === "timeout" ? "审批超时，操作未执行" : "用户拒绝执行该操作"
      );
    }
    if (decision.digest && decision.digest !== entry.digest) {
      this.registry.reject(entry, "审批摘要与操作不一致");
      throw new RancherRequestError("OPERATION_REJECTED", "审批绑定的参数摘要与当前操作不一致");
    }
    const { entry: approved } = this.registry.approve(entry, params.digest);
    const { api } = await this.contextFor(approved.preview);
    try {
      this.registry.startExecution(approved);
      await verifyResourceVersion(api, approved.preview);
      const result = await applyOperation(api, approved.preview);
      const after = await this.readOperationState(api, approved.preview);
      this.registry.complete(approved, {
        ok: true,
        result: { ...summarizeOperationResult(result), after_state: after },
        message: ""
      });
      await this.audit({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta?.clientName || "",
        tool_name: `operation.${approved.preview.operation}`,
        operation_id: approved.operationId,
        site_id: approved.preview.siteId,
        cluster_id: approved.preview.clusterId,
        namespace: approved.preview.namespace,
        resource_kind: approved.preview.resourceKind,
        resource_name: approved.preview.resourceName,
        operation: OPERATION_LABELS[approved.preview.operation],
        approval_status: "approved",
        resource_version_before: approved.preview.resourceVersion,
        result: "succeeded",
        error_code: ""
      });
      return this.registry.snapshot(approved);
    } catch (error) {
      if (error?.code === "STALE_RESOURCE") this.registry.markStale(approved);
      else this.registry.complete(approved, { ok: false, message: error?.message || "执行失败" });
      await this.audit({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta?.clientName || "",
        tool_name: `operation.${approved.preview.operation}`,
        operation_id: approved.operationId,
        site_id: approved.preview.siteId,
        cluster_id: approved.preview.clusterId,
        namespace: approved.preview.namespace,
        resource_kind: approved.preview.resourceKind,
        resource_name: approved.preview.resourceName,
        operation: OPERATION_LABELS[approved.preview.operation],
        approval_status: "approved",
        resource_version_before: approved.preview.resourceVersion,
        result: "failed",
        error_code: error?.code || "UPSTREAM_ERROR"
      });
      throw error;
    } finally {
      await this.approvalService?.closeWindow?.(approved.operationId);
      await this.approvalService?.forget?.(approved.operationId);
    }
  }

  async "operation.cancel"(params) {
    const entry = this.registry.get(params.operationId);
    this.registry.reject(entry, "MCP 客户端取消");
    await this.approvalService?.closeWindow?.(params.operationId);
    return this.registry.snapshot(entry);
  }

  async "operation.status"(params) {
    return this.registry.snapshot(this.registry.get(params.operationId));
  }

  // —— 命令执行与终端 ——

  async requestExecApproval(params, command, meta) {
    const operationId = randomId("exec", this.now);
    const site = await this.siteFor(params);
    const preview = {
      operationId,
      operation: "exec",
      label: "容器命令执行",
      risk: "high",
      siteId: params.siteId,
      siteLabel: site.label,
      clusterId: params.clusterId,
      namespace: params.namespace,
      resourceKind: "Pod",
      resourceName: params.pod,
      resourceVersion: "",
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: this.now() + 120000,
      affectsTraffic: false,
      before: { container: params.container || "", command: command.join(" ") },
      after: { container: params.container || "", command: command.join(" ") },
      summary: `在 Pod ${params.pod}${params.container ? ` 的容器 ${params.container}` : ""} 执行 ${command.join(" ")}`
    };
    const digest = await operationDigest(operationSignature({
      operationId,
      operation: "exec",
      siteId: params.siteId,
      clusterId: params.clusterId,
      namespace: params.namespace,
      name: params.pod,
      container: params.container || "",
      resourceVersion: ""
    }));
    preview.digest = digest;
    const entry = await this.approvalFlow(preview, digest, meta);
    entry.state = "approved";
    return entry;
  }

  async "exec.command"(params, meta) {
    const validation = validateExecCommand(params.command);
    if (!validation.ok) throw validation.error;
    await this.requestExecApproval(params, validation.command, meta);
    const { api } = await this.contextFor(params);
    const result = await execPodCommand(api, {
      namespace: params.namespace,
      pod: params.pod,
      container: params.container,
      command: validation.command,
      timeoutSeconds: params.timeoutSeconds
    });
    await this.audit({
      timestamp: new Date(this.now()).toISOString(),
      client_name: meta?.clientName || "",
      tool_name: "rancher_exec_command",
      site_id: params.siteId,
      cluster_id: params.clusterId,
      namespace: params.namespace,
      resource_kind: "Pod",
      resource_name: params.pod,
      operation: `exec ${validation.command.join(" ")}`,
      approval_status: "approved",
      result: result.timed_out ? "timeout" : "succeeded",
      error_code: ""
    });
    return result;
  }

  async "exec.capabilities"(params) {
    return {
      ...execCapabilities(),
      transport: typeof this.WebSocketImpl === "function" ? "browser-websocket" : "unavailable",
      note: "浏览器 WebSocket 能否升级取决于 Rancher 版本；失败时返回 UNSUPPORTED_FEATURE"
    };
  }

  async "terminal.start"(params, meta) {
    const validation = validateExecCommand(params.command);
    if (!validation.ok) throw validation.error;
    await this.requestExecApproval(params, validation.command, meta);
    const { api } = await this.contextFor(params);
    const id = randomId("term", this.now);
    const session = this.terminalFactory({
      id,
      url: execWebSocketUrl(api.baseUrl, api.clusterId, {
        namespace: params.namespace,
        pod: params.pod,
        container: params.container,
        command: validation.command,
        stdin: true,
        tty: true,
        cols: params.cols,
        rows: params.rows
      }),
      WebSocketImpl: this.WebSocketImpl,
      cols: params.cols,
      rows: params.rows,
      now: this.now,
      onOutput: this.onTerminalOutput ? (event) => this.onTerminalOutput(event) : () => {}
    });
    const opened = await session.open();
    this.terminals.set(id, session);
    await this.audit({
      timestamp: new Date(this.now()).toISOString(),
      client_name: meta?.clientName || "",
      tool_name: "rancher_terminal_start",
      site_id: params.siteId,
      cluster_id: params.clusterId,
      namespace: params.namespace,
      resource_kind: "Pod",
      resource_name: params.pod,
      operation: `terminal ${validation.command.join(" ")}`,
      approval_status: "approved",
      result: "succeeded"
    });
    return { terminal_id: id, ...opened };
  }

  terminalFor(params) {
    const session = this.terminals.get(params.terminalId);
    if (!session) throw new RancherRequestError("RESOURCE_NOT_FOUND", `终端 ${params.terminalId} 不存在或已关闭`);
    return session;
  }

  async "terminal.write"(params) {
    return this.terminalFor(params).write(capitalizeControl(params.data));
  }

  async "terminal.read"(params) {
    const session = this.terminalFor(params);
    const result = session.read(params.maxBytes);
    // 空闲超时：终端不会永久占着一条 exec 连接。
    if (!result.closed && session.idleFor() > session.idleTimeoutMs) {
      session.close();
      this.terminals.delete(params.terminalId);
      return { ...result, closed: true, reason: "idle-timeout" };
    }
    if (result.closed) {
      this.terminals.delete(params.terminalId);
    }
    return result;
  }

  async "terminal.resize"(params) {
    return this.terminalFor(params).resize(params.cols, params.rows);
  }

  async "terminal.close"(params) {
    const session = this.terminals.get(params.terminalId);
    if (!session) return { closed: true, already: true };
    session.close();
    this.terminals.delete(params.terminalId);
    return { closed: true };
  }

  async "bridge.status"() {
    const settings = await this.settings();
    const sites = await this.sites();
    return {
      protocol_version: 1,
      methods: methodNames().length,
      sites: sites.length,
      permissions: settings.permissions,
      enabled: settings.enabled,
      approval_pending: [...this.registry.operations.values()]
        .filter((entry) => entry.state === "awaiting-approval" || entry.state === "approved")
        .map((entry) => ({
          operation_id: entry.operationId,
          operation: entry.preview.operation,
          resource: `${entry.preview.namespace}/${entry.preview.resourceName}`,
          expires_at: new Date(entry.expiresAt).toISOString()
        })),
      terminals: this.terminals.size
    };
  }
}

function capitalizeControl(data) {
  // 终端里需要把 \r\n 之外的转义序列透传；这里只做最基本的 \n → \r 适配。
  return String(data ?? "").replace(/\n/g, "\r");
}

function nodeRow(node) {
  const conditions = node?.status?.conditions || [];
  const ready = conditions.some((item) => item.type === "Ready" && item.status === "True");
  const labels = node?.metadata?.labels || {};
  const roles = Object.keys(labels)
    .filter((key) => key.startsWith("node-role.kubernetes.io/"))
    .map((key) => key.replace("node-role.kubernetes.io/", ""))
    .sort();
  const address = (node?.status?.addresses || []).find((item) => item.type === "InternalIP");
  return {
    name: node?.metadata?.name || "",
    ready,
    roles,
    kubelet_version: node?.status?.nodeInfo?.kubeletVersion || "",
    internal_ip: address?.address || "",
    cpu: node?.status?.capacity?.cpu || "",
    memory: node?.status?.capacity?.memory || "",
    created_at: node?.metadata?.creationTimestamp || "",
    unschedulable: Boolean(node?.spec?.unschedulable)
  };
}

function summarizeOperationResult(result) {
  if (!result) return null;
  if (typeof result !== "object") return { raw: String(result).slice(0, 200) };
  return {
    kind: result.kind || "",
    name: result?.metadata?.name || "",
    resource_version: result?.metadata?.resourceVersion || "",
    replicas: result?.spec?.replicas ?? result?.spec?.replicas ?? null,
    paused: result?.spec?.paused ?? null,
    status: result?.status?.phase || ""
  };
}

// 方法名里带点的（"site.list"）用显式表把请求分到对应实现。
export const HANDLER_METHODS = [];

const HANDLERS = {
  "site.list": RancherMcpHandlers.prototype["site.list"],
  "site.get": RancherMcpHandlers.prototype["site.get"],
  "cluster.list": RancherMcpHandlers.prototype["cluster.list"],
  "cluster.get": RancherMcpHandlers.prototype["cluster.get"],
  "cluster.health": RancherMcpHandlers.prototype["cluster.health"],
  "namespace.list": RancherMcpHandlers.prototype["namespace.list"],
  "workload.list": RancherMcpHandlers.prototype["workload.list"],
  "workload.get": RancherMcpHandlers.prototype["workload.get"],
  "workload.rolloutStatus": RancherMcpHandlers.prototype["workload.rolloutStatus"],
  "workload.rolloutHistory": RancherMcpHandlers.prototype["workload.rolloutHistory"],
  "pod.list": RancherMcpHandlers.prototype["pod.list"],
  "pod.get": RancherMcpHandlers.prototype["pod.get"],
  "pod.containers": RancherMcpHandlers.prototype["pod.containers"],
  "pod.conditions": RancherMcpHandlers.prototype["pod.conditions"],
  "pod.restartHistory": RancherMcpHandlers.prototype["pod.restartHistory"],
  "logs.pod": RancherMcpHandlers.prototype["logs.pod"],
  "logs.container": RancherMcpHandlers.prototype["logs.container"],
  "logs.previous": RancherMcpHandlers.prototype["logs.previous"],
  "logs.recentErrors": RancherMcpHandlers.prototype["logs.recentErrors"],
  "events.list": RancherMcpHandlers.prototype["events.list"],
  "events.resource": RancherMcpHandlers.prototype["events.resource"],
  "events.warnings": RancherMcpHandlers.prototype["events.warnings"],
  "node.list": RancherMcpHandlers.prototype["node.list"],
  "node.get": RancherMcpHandlers.prototype["node.get"],
  "node.metrics": RancherMcpHandlers.prototype["node.metrics"],
  "service.list": RancherMcpHandlers.prototype["service.list"],
  "ingress.list": RancherMcpHandlers.prototype["ingress.list"],
  "endpoint.list": RancherMcpHandlers.prototype["endpoint.list"],
  "resource.yaml": RancherMcpHandlers.prototype["resource.yaml"],
  "console.open": RancherMcpHandlers.prototype["console.open"],
  "operation.preview": RancherMcpHandlers.prototype["operation.preview"],
  "operation.commit": RancherMcpHandlers.prototype["operation.commit"],
  "operation.cancel": RancherMcpHandlers.prototype["operation.cancel"],
  "operation.status": RancherMcpHandlers.prototype["operation.status"],
  "exec.command": RancherMcpHandlers.prototype["exec.command"],
  "exec.capabilities": RancherMcpHandlers.prototype["exec.capabilities"],
  "terminal.start": RancherMcpHandlers.prototype["terminal.start"],
  "terminal.write": RancherMcpHandlers.prototype["terminal.write"],
  "terminal.read": RancherMcpHandlers.prototype["terminal.read"],
  "terminal.resize": RancherMcpHandlers.prototype["terminal.resize"],
  "terminal.close": RancherMcpHandlers.prototype["terminal.close"],
  "bridge.status": RancherMcpHandlers.prototype["bridge.status"]
};

for (const method of Object.keys(HANDLERS)) HANDLER_METHODS.push(method);
