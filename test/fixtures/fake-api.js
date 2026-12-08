// 测试用的 Rancher API 假实现：同一份 fixture 数据，记录每个请求，便于断言副作用。

import { RancherRequestError } from "../../lib/rancher-api.js";
import { redactText } from "../../lib/redaction.js";
import * as fixtures from "./rancher-data.js";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function matchName(path, prefix, name) {
  return path.includes(`${prefix}/${name}`);
}

export function createFakeApi({
  baseUrl = "https://rancher.example.com",
  clusterId = "c-m-prod",
  overrides = {},
  calls = []
} = {}) {
  const state = {
    deployment: clone(fixtures.DEPLOYMENT),
    pods: clone(fixtures.PODS),
    replicaSets: clone(fixtures.REPLICA_SETS),
    eventsCore: clone(fixtures.EVENTS_CORE),
    eventsV1: clone(fixtures.EVENTS_V1),
    yamlFail: false,
    denyClusterList: false,
    missingContainer: ""
  };
  Object.assign(state, overrides);

  function record(method, path, body) {
    calls.push({ method, path, body: body === undefined ? null : body });
  }

  function listForKey(path) {
    if (path.includes("/namespaces") && path.endsWith("/namespaces")) return state.namespaces || clone(fixtures.NAMESPACES);
    if (path.includes("/events") && path.includes("/apis/events.k8s.io/v1")) return state.eventsV1;
    if (path.includes("/events")) return state.eventsCore;
    if (path.includes("/replicasets")) return state.replicaSets;
    if (path.includes("/deployments")) return [state.deployment];
    if (path.includes("/statefulsets") || path.includes("/daemonsets") || path.includes("/jobs") || path.includes("/cronjobs")) return [];
    if (path.includes("/pods")) return state.pods;
    if (path.includes("/nodes")) return clone(fixtures.NODES);
    if (path.includes("/services")) return clone(fixtures.SERVICES);
    if (path.includes("/ingresses")) return clone(fixtures.INGRESSES);
    if (path.includes("/endpoints")) return clone(fixtures.ENDPOINTS);
    if (path.includes("/api/v1/clusters")) return clone(fixtures.CLUSTERS);
    return [];
  }

  const api = {
    baseUrl,
    clusterId,
    calls,
    state,
    async getJson(path) {
      record("GET", path);
      if (state.denyClusterList && path.startsWith("/api/v1/clusters")) {
        throw new RancherRequestError("PERMISSION_DENIED", "当前 Rancher 账号没有 Cluster 列表权限");
      }
      if (path.startsWith("/apis/metrics.k8s.io")) {
        throw new RancherRequestError("RESOURCE_NOT_FOUND", "metrics 不存在");
      }
      if (path.startsWith("/api/v1/clusters/")) {
        const id = decodeURIComponent(path.split("/").pop());
        const cluster = fixtures.CLUSTERS.find((item) => item.id === id);
        if (!cluster) throw new RancherRequestError("RESOURCE_NOT_FOUND", "cluster 不存在");
        return clone(cluster);
      }
      if (path.includes("/deployments/")) {
        const name = decodeURIComponent(path.split("?")[0].split("/").pop().replace("/scale", ""));
        if (name !== state.deployment.metadata.name && name !== "scale") {
          throw new RancherRequestError("RESOURCE_NOT_FOUND", `没有 Deployment ${name}`);
        }
        return clone(state.deployment);
      }
      if (path.includes("/pods/")) {
        const name = decodeURIComponent(path.split("?")[0].split("/").pop());
        const pod = state.pods.find((item) => item.metadata.name === name);
        if (!pod) throw new RancherRequestError("RESOURCE_NOT_FOUND", `没有 Pod ${name}`);
        return clone(pod);
      }
      if (path.includes("/nodes/")) {
        const name = decodeURIComponent(path.split("?")[0].split("/").pop());
        const node = clone(fixtures.NODES).find((item) => item.metadata.name === name);
        if (!node) throw new RancherRequestError("RESOURCE_NOT_FOUND", `没有 Node ${name}`);
        return node;
      }
      if (path.includes("/configmaps/")) {
        return { metadata: { name: "payment-config", namespace: "payment", resourceVersion: "50" } };
      }
      if (/\/pods\/[^/]+\/log$/.test(path.split("?")[0])) {
        throw new RancherRequestError("INVALID_ARGUMENT", "日志必须走 getPodLogs");
      }
      const items = listForKey(path);
      const limit = Number(new URL(`https://x${path}`).searchParams.get("limit")) || items.length;
      return { items: items.slice(0, limit), count: items.length, metadata: { continue: "" } };
    },
    async getText(path) {
      record("GET", path);
      if (state.yamlFail) throw new RancherRequestError("UPSTREAM_ERROR", "yaml 读取失败");
      return JSON.stringify(clone(state.deployment), null, 2);
    },
    async getYaml(path) {
      record("GET-YAML", path);
      return JSON.stringify(clone(state.deployment), null, 2);
    },
    async listPage(path, { limit = 500, continueToken = "" } = {}) {
      if (state.denyClusterList && path.startsWith("/api/v1/clusters")) {
        throw new RancherRequestError("PERMISSION_DENIED", "当前 Rancher 账号没有 Cluster 列表权限");
      }
      const items = listForKey(path);
      record("LIST", path);
      return { items: items.slice(0, limit), continueToken: "", remaining: Math.max(0, items.length - limit), count: items.length };
    },
    async collectList(path, { limit = 100, offset = 0, pageSize = 200 } = {}) {
      const items = listForKey(path);
      record("COLLECT", path);
      const available = Math.max(0, items.length - Math.max(0, offset));
      const selected = items.slice(Math.max(0, offset), Math.max(0, offset) + Math.min(limit, pageSize));
      return { items: selected, total: items.length, pages: 1, truncated: selected.length < available };
    },
    async patchJson(path, body) {
      record("PATCH", path, body);
      const target = state.deployment;
      const nextVersion = String(Number(target.metadata.resourceVersion) + 1);
      target.metadata.resourceVersion = nextVersion;
      if (body?.spec?.template?.metadata?.annotations?.["kubectl.kubernetes.io/restartedAt"]) {
        target.spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"] =
          body.spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"];
      }
      if (body?.spec?.replicas !== undefined) {
        target.spec.replicas = body.spec.replicas;
      }
      if (body?.spec?.paused !== undefined) {
        target.spec.paused = body.spec.paused;
      }
      const containers = body?.spec?.template?.spec?.containers;
      if (Array.isArray(containers)) {
        for (const patch of containers) {
          const container = target.spec.template.spec.containers.find((item) => item.name === patch.name);
          if (!container) throw new RancherRequestError("RESOURCE_NOT_FOUND", `没有容器 ${patch.name}`);
          container.image = patch.image;
        }
      }
      return clone(target);
    },
    async deleteResource(path) {
      record("DELETE", path);
      const name = decodeURIComponent(path.split("/").pop());
      const index = state.pods.findIndex((item) => item.metadata.name === name);
      if (index < 0) throw new RancherRequestError("RESOURCE_NOT_FOUND", `没有 Pod ${name}`);
      state.pods.splice(index, 1);
      return { kind: "Status", status: "Success" };
    },
    async getPodLogs({ namespace, pod, container, previous = false, limitBytes = 262144 } = {}) {
      record("LOGS", `${namespace}/${pod}${container ? `/${container}` : ""}${previous ? "?previous" : ""}`);
      if (state.missingContainer && container === state.missingContainer) {
        throw new RancherRequestError("RESOURCE_NOT_FOUND", `Pod 里没有容器 ${container}`);
      }
      const source = previous ? fixtures.PREVIOUS_LOG : fixtures.CURRENT_LOG;
      const redacted = redactText(source);
      return {
        container: container || "",
        previous,
        logs: redacted.text,
        truncated: false,
        bytes: redacted.text.length,
        lines: redacted.text.split("\n").length,
        redacted: redacted.findings,
        limitBytes
      };
    }
  };
  return api;
}

export function createApiFactory({ calls = [], overrides = {} } = {}) {
  return (baseUrl, clusterId) => createFakeApi({ baseUrl, clusterId, overrides, calls });
}
