// 工作负载与 Pod 的统一视图：把 Deployment / StatefulSet / DaemonSet / Job / CronJob 与 Pod
// 归一成 MCP 工具能直接输出的结构。URL 只从白名单生成，不接受外部传入的 API 路径。

import { summarizeDeployment, podsForDeployment } from "./rancher.js";
import { encodeSegment, withQuery } from "./rancher-api.js";

export const WORKLOAD_KINDS = {
  deployment: { kind: "Deployment", group: "apps", version: "v1", plural: "deployments" },
  statefulset: { kind: "StatefulSet", group: "apps", version: "v1", plural: "statefulsets" },
  daemonset: { kind: "DaemonSet", group: "apps", version: "v1", plural: "daemonsets" },
  job: { kind: "Job", group: "batch", version: "v1", plural: "jobs" },
  cronjob: { kind: "CronJob", group: "batch", version: "v1", plural: "cronjobs" }
};

export const RESOURCE_PATHS = {
  Deployment: { group: "apps", version: "v1", plural: "deployments", namespaced: true },
  StatefulSet: { group: "apps", version: "v1", plural: "statefulsets", namespaced: true },
  DaemonSet: { group: "apps", version: "v1", plural: "daemonsets", namespaced: true },
  Job: { group: "batch", version: "v1", plural: "jobs", namespaced: true },
  CronJob: { group: "batch", version: "v1", plural: "cronjobs", namespaced: true },
  Pod: { group: "", version: "v1", plural: "pods", namespaced: true },
  Service: { group: "", version: "v1", plural: "services", namespaced: true },
  Endpoints: { group: "", version: "v1", plural: "endpoints", namespaced: true },
  Namespace: { group: "", version: "v1", plural: "namespaces", namespaced: false },
  Node: { group: "", version: "v1", plural: "nodes", namespaced: false },
  Ingress: { group: "networking.k8s.io", version: "v1", plural: "ingresses", namespaced: true },
  ConfigMap: { group: "", version: "v1", plural: "configmaps", namespaced: true }
};

export function resourceApiPath(kind, { namespace = undefined, name = undefined } = {}) {
  const spec = RESOURCE_PATHS[kind];
  if (!spec) throw new Error(`不支持的资源类型 ${kind}`);
  const prefix = spec.group ? `/apis/${spec.group}/${spec.version}` : `/api/${spec.version}`;
  const namespaced = spec.namespaced
    ? `/namespaces/${encodeSegment(namespace ?? "")}`
    : "";
  const base = `${prefix}${namespaced}/${spec.plural}`;
  return name ? `${base}/${encodeSegment(name)}` : base;
}

export function requireNamespace(kind, namespace) {
  const spec = RESOURCE_PATHS[kind];
  if (spec?.namespaced && !namespace) {
    throw new Error(`${kind} 必须指定 namespace`);
  }
}

export function workloadResourcePath(kindKey, { namespace, name } = {}) {
  const spec = WORKLOAD_KINDS[kindKey];
  if (!spec) throw new Error(`未知工作负载类型 ${kindKey}`);
  return resourceApiPath(spec.kind, { namespace, name });
}

export function workloadKindFromString(value) {
  const key = String(value || "").toLowerCase();
  if (key === "deployment") return "deployment";
  if (key === "statefulset") return "statefulset";
  if (key === "daemonset") return "daemonset";
  if (key === "job") return "job";
  if (key === "cronjob") return "cronjob";
  return null;
}

function nonnegativeInteger(value, fallback = 0) {
  const numeric = Number(value ?? fallback);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : fallback;
}

function ownerOf(resource, kind) {
  return (resource?.metadata?.ownerReferences || []).find(
    (owner) => owner.kind === kind && owner.controller !== false
  ) || null;
}

export function podIsReady(pod) {
  return (pod?.status?.conditions || []).some(
    (condition) => condition.type === "Ready" && condition.status === "True"
  );
}

export function containerStatuses(pod) {
  return (pod?.status?.containerStatuses || []).map((status) => ({
    name: status.name,
    image: status.image || "",
    image_id: status.imageID || "",
    ready: Boolean(status.ready),
    started: Boolean(status.started),
    restart_count: nonnegativeInteger(status.restartCount),
    state: status.state ? Object.keys(status.state).find((key) => status.state[key]) || "unknown" : "unknown",
    reason: status.state?.waiting?.reason || status.state?.terminated?.reason || "",
    message: status.state?.waiting?.message || status.state?.terminated?.message || "",
    exit_code: status.state?.terminated?.exitCode ?? null,
    started_at: status.state?.running?.startedAt || status.state?.terminated?.startedAt || "",
    finished_at: status.state?.terminated?.finishedAt || "",
    last_state: status.lastState
      ? {
          state: Object.keys(status.lastState).find((key) => status.lastState[key]) || "unknown",
          reason: status.lastState?.terminated?.reason || status.lastState?.waiting?.reason || "",
          exit_code: status.lastState?.terminated?.exitCode ?? null,
          finished_at: status.lastState?.terminated?.finishedAt || ""
        }
      : null
  }));
}

export function podRestartCount(pod) {
  return (pod?.status?.containerStatuses || []).reduce(
    (sum, status) => sum + nonnegativeInteger(status.restartCount),
    0
  );
}

export function podReason(pod) {
  const statuses = pod?.status?.containerStatuses || [];
  for (const status of statuses) {
    const waiting = status?.state?.waiting;
    if (waiting?.reason) return waiting.reason;
    const terminated = status?.state?.terminated;
    if (terminated?.reason) return terminated.reason;
  }
  const condition = (pod?.status?.conditions || []).find(
    (item) => item.type === "Ready" && item.status !== "True"
  );
  return condition?.reason || pod?.status?.reason || pod?.status?.phase || "Unknown";
}

export function normalizePod(pod) {
  const owner = (pod?.metadata?.ownerReferences || []).find((item) => item.controller !== false)
    || (pod?.metadata?.ownerReferences || [])[0]
    || null;
  return {
    name: pod?.metadata?.name || "",
    namespace: pod?.metadata?.namespace || "",
    phase: pod?.status?.phase || "Unknown",
    ready: podIsReady(pod),
    reason: podReason(pod),
    node: pod?.spec?.nodeName || "",
    pod_ip: pod?.status?.podIP || "",
    host_ip: pod?.status?.hostIP || "",
    restart_count: podRestartCount(pod),
    qos_class: pod?.status?.qosClass || "",
    containers: containerStatuses(pod),
    conditions: (pod?.status?.conditions || []).map((condition) => ({
      type: condition.type,
      status: condition.status,
      reason: condition.reason || "",
      message: condition.message || "",
      last_transition_time: condition.lastTransitionTime || ""
    })),
    created_at: pod?.metadata?.creationTimestamp || "",
    labels: pod?.metadata?.labels || {},
    images: (pod?.spec?.containers || []).map((container) => container.image).filter(Boolean),
    owner_references: (pod?.metadata?.ownerReferences || []).map((item) => ({
      kind: item.kind,
      name: item.name,
      uid: item.uid,
      controller: item.controller !== false
    })),
    controller: owner ? { kind: owner.kind, name: owner.name } : null,
    resource_version: pod?.metadata?.resourceVersion || "",
    deleted: Boolean(pod?.metadata?.deletionTimestamp)
  };
}

export function podsOwnedBy(pods, kind, uid) {
  return (pods || []).filter((pod) =>
    (pod?.metadata?.ownerReferences || []).some(
      (owner) => owner.kind === kind && owner.uid === uid && owner.controller !== false
    )
  );
}

export function workloadPods(kindKey, resource, { pods = [], replicaSets = [] } = {}) {
  const uid = resource?.metadata?.uid;
  const kind = WORKLOAD_KINDS[kindKey]?.kind;
  if (!kind) return [];
  if (kindKey === "deployment") return podsForDeployment(resource, replicaSets, pods);
  if (kindKey === "cronjob") {
    const jobNames = new Set(
      (pods || [])
        .map((pod) => ownerOf(pod, "Job"))
        .filter(Boolean)
        .map((owner) => owner.name)
        .filter((name) => name?.startsWith(`${resource?.metadata?.name || ""}-`))
    );
    return (pods || []).filter((pod) => jobNames.has(ownerOf(pod, "Job")?.name));
  }
  return podsOwnedBy(pods, kind, uid);
}

export function workloadImages(resource) {
  const containers = resource?.spec?.template?.spec?.containers
    || resource?.spec?.template?.spec?.initContainers
    || resource?.spec?.jobTemplate?.spec?.template?.spec?.containers
    || [];
  return containers.map((container) => container.image).filter(Boolean);
}

export function workloadContainers(resource) {
  const containers = resource?.spec?.template?.spec?.containers
    || resource?.spec?.jobTemplate?.spec?.template?.spec?.containers
    || [];
  return containers.map((container) => ({
    name: container.name,
    image: container.image || "",
    pull_policy: container.imagePullPolicy || "",
    ports: (container.ports || []).map((port) => `${port.containerPort}/${port.protocol || "TCP"}`)
  }));
}

export function deploymentRevision(resource) {
  const revision = resource?.metadata?.annotations?.["deployment.kubernetes.io/revision"];
  const numeric = Number(revision);
  return Number.isFinite(numeric) ? Math.floor(numeric) : null;
}

export function restartedAt(resource) {
  return resource?.spec?.template?.metadata?.annotations?.["kubectl.kubernetes.io/restartedAt"] || "";
}

export function rolloutStatusForWorkload(kindKey, resource, context = {}) {
  const kind = WORKLOAD_KINDS[kindKey]?.kind || "Unknown";
  const name = resource?.metadata?.name || "";
  const namespace = resource?.metadata?.namespace || "";
  const paused = kindKey === "deployment" ? Boolean(resource?.spec?.paused)
    : kindKey === "cronjob" ? Boolean(resource?.spec?.suspend) : false;
  let summary;
  if (kindKey === "deployment") {
    summary = summarizeDeployment(resource, workloadPods(kindKey, resource, context));
  } else if (kindKey === "statefulset") {
    const desired = nonnegativeInteger(resource?.spec?.replicas);
    const ready = nonnegativeInteger(resource?.status?.readyReplicas);
    const updated = nonnegativeInteger(resource?.status?.updatedReplicas);
    const current = nonnegativeInteger(resource?.status?.currentReplicas);
    summary = {
      desired,
      ready,
      updated,
      available: ready,
      unavailable: Math.max(0, desired - ready),
      status: desired === 0 ? "paused" : ready >= desired && updated >= desired ? "healthy" : "degraded",
      current,
      conditions: (resource?.status?.conditions || []).map((condition) => ({
        type: condition.type,
        status: condition.status,
        reason: condition.reason || "",
        message: condition.message || ""
      }))
    };
  } else if (kindKey === "daemonset") {
    const desired = nonnegativeInteger(resource?.status?.desiredNumberScheduled);
    const ready = nonnegativeInteger(resource?.status?.numberReady);
    const updated = nonnegativeInteger(resource?.status?.updatedNumberScheduled);
    const available = nonnegativeInteger(resource?.status?.numberAvailable);
    summary = {
      desired,
      ready,
      updated,
      available,
      unavailable: nonnegativeInteger(resource?.status?.numberUnavailable, Math.max(0, desired - available)),
      status: desired === 0 ? "paused" : ready >= desired && available >= desired ? "healthy" : "degraded",
      misscheduled: nonnegativeInteger(resource?.status?.numberMisscheduled)
    };
  } else if (kindKey === "job") {
    const succeeded = nonnegativeInteger(resource?.status?.succeeded);
    const failed = nonnegativeInteger(resource?.status?.failed);
    const active = nonnegativeInteger(resource?.status?.active);
    const completions = nonnegativeInteger(resource?.spec?.completions, 1);
    const conditions = (resource?.status?.conditions || []).map((condition) => ({
      type: condition.type,
      status: condition.status,
      reason: condition.reason || "",
      message: condition.message || ""
    }));
    const complete = conditions.some((item) => item.type === "Complete" && item.status === "True");
    const failedCondition = conditions.some((item) => item.type === "Failed" && item.status === "True");
    summary = {
      desired: completions,
      ready: succeeded,
      updated: succeeded,
      available: succeeded,
      unavailable: failed,
      active,
      status: failedCondition || failed > 0 ? "degraded" : complete || succeeded >= completions ? "healthy" : "progressing",
      conditions
    };
  } else {
    const lastSchedule = resource?.status?.lastScheduleTime || "";
    const lastSuccessful = resource?.status?.lastSuccessfulTime || "";
    const activeJobs = (resource?.status?.active || []).map((item) => item.name);
    summary = {
      desired: 1,
      ready: activeJobs.length ? 0 : 1,
      updated: 1,
      available: activeJobs.length ? 0 : 1,
      unavailable: 0,
      status: paused ? "paused" : activeJobs.length ? "progressing" : "healthy",
      last_schedule_time: lastSchedule,
      last_successful_time: lastSuccessful,
      active_jobs: activeJobs
    };
  }
  const pods = workloadPods(kindKey, resource, context).map(normalizePod);
  const restarts = pods.reduce((sum, pod) => sum + pod.restart_count, 0);
  return {
    kind,
    namespace,
    name,
    status: summary.status,
    paused,
    desired: summary.desired ?? 0,
    ready: summary.ready ?? 0,
    updated: summary.updated ?? 0,
    available: summary.available ?? 0,
    unavailable: summary.unavailable ?? 0,
    restarts,
    revision: kindKey === "deployment" ? deploymentRevision(resource) : null,
    restarted_at: restartedAt(resource),
    images: workloadImages(resource),
    selector: resource?.spec?.selector || null,
    conditions: summary.conditions || [],
    pods,
    created_at: resource?.metadata?.creationTimestamp || "",
    resource_version: resource?.metadata?.resourceVersion || "",
    observed_generation: resource?.status?.observedGeneration ?? null,
    generation: resource?.metadata?.generation ?? null
  };
}

export function normalizeWorkload(kindKey, resource, context = {}) {
  const status = rolloutStatusForWorkload(kindKey, resource, context);
  return {
    ...status,
    kind_key: kindKey,
    containers: workloadContainers(resource),
    labels: resource?.metadata?.labels || {},
    annotations: pickAnnotations(resource?.metadata?.annotations || {}),
    strategy: resource?.spec?.strategy || null,
    min_ready_seconds: resource?.spec?.minReadySeconds ?? null,
    replicas_spec: resource?.spec?.replicas ?? null
  };
}

function pickAnnotations(annotations) {
  const keys = [
    "kubectl.kubernetes.io/restartedAt",
    "deployment.kubernetes.io/revision",
    "deployment.kubernetes.io/revision-history",
    "kubernetes.io/change-cause"
  ];
  const picked = {};
  for (const key of keys) {
    if (annotations[key]) picked[key] = annotations[key];
  }
  return picked;
}

export function summarizeWorkloads(rows = []) {
  const counts = { healthy: 0, degraded: 0, progressing: 0, paused: 0, unknown: 0 };
  let restarts = 0;
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(counts, row.status)) counts[row.status] += 1;
    else counts.unknown += 1;
    restarts += Number(row.restarts || 0);
  }
  return { total: rows.length, counts, restarts, abnormal: counts.degraded + counts.progressing };
}

// 发布历史：Deployment 靠 ReplicaSet 注解，其他类型只回传自身 revision 信息。
export function rolloutHistoryRows(replicaSets = [], limit = 10) {
  const rows = (replicaSets || []).map((replicaSet) => ({
    name: replicaSet?.metadata?.name || "",
    revision: Number(replicaSet?.metadata?.annotations?.["deployment.kubernetes.io/revision"]) || null,
    images: (replicaSet?.spec?.template?.spec?.containers || []).map((container) => container.image).filter(Boolean),
    replicas: nonnegativeInteger(replicaSet?.spec?.replicas),
    ready: nonnegativeInteger(replicaSet?.status?.readyReplicas),
    available: nonnegativeInteger(replicaSet?.status?.availableReplicas),
    created_at: replicaSet?.metadata?.creationTimestamp || "",
    annotations: pickAnnotations(replicaSet?.metadata?.annotations || {})
  }));
  return rows
    .sort((left, right) => (right.revision ?? -1) - (left.revision ?? -1))
    .slice(0, Math.max(1, limit));
}

export function listQueryForKind({ kindKey, namespace, labelSelector, name }) {
  const spec = WORKLOAD_KINDS[kindKey];
  if (!spec) throw new Error(`未知工作负载类型 ${kindKey}`);
  return resourceApiPath(spec.kind, { namespace });
}

export function workloadLabelSelector(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  if (text.length > 1024) throw new Error("labelSelector 过长");
  return text;
}

export function podListPath({ namespace, labelSelector, fieldSelector }) {
  const base = namespace
    ? resourceApiPath("Pod", { namespace })
    : `/api/v1/pods`;
  return withQuery(base, {
    labelSelector: labelSelector || undefined,
    fieldSelector: fieldSelector || undefined
  });
}

export function podOwnerFilter(pods, { ownerKind, ownerName } = {}) {
  if (!ownerKind && !ownerName) return pods;
  return (pods || []).filter((pod) => {
    const owners = pod?.metadata?.ownerReferences || [];
    return owners.some((owner) =>
      (!ownerKind || String(ownerKind).toLowerCase() === String(owner.kind).toLowerCase()) &&
      (!ownerName || owner.name === ownerName)
    );
  });
}

export function podPhaseFilter(pods, phase) {
  if (!phase) return pods;
  const target = String(phase).toLowerCase();
  return (pods || []).filter((pod) => String(pod?.status?.phase || "").toLowerCase() === target);
}

export function restartHistory(pod) {
  const statuses = containerStatuses(pod);
  return {
    pod: pod?.metadata?.name || "",
    namespace: pod?.metadata?.namespace || "",
    total_restarts: podRestartCount(pod),
    containers: statuses.map((status) => ({
      name: status.name,
      restart_count: status.restart_count,
      state: status.state,
      reason: status.reason,
      exit_code: status.exit_code,
      last_terminated: status.last_state,
      started_at: status.started_at,
      finished_at: status.finished_at
    }))
  };
}

export function podConditions(pod) {
  const ready = pod?.status?.conditions || [];
  return {
    pod: pod?.metadata?.name || "",
    phase: pod?.status?.phase || "Unknown",
    ready: podIsReady(pod),
    conditions: ready.map((condition) => ({
      type: condition.type,
      status: condition.status,
      reason: condition.reason || "",
      message: condition.message || "",
      last_transition_time: condition.lastTransitionTime || ""
    }))
  };
}

export function workloadDocForYaml(resource) {
  if (!resource) return "";
  const clone = { ...resource };
  delete clone.managedFields;
  return clone;
}

// 列表视图只看 resource.status：不额外拉 Pod，避免一次查询打爆集群。
export function workloadListRow(kindKey, resource) {
  const spec = WORKLOAD_KINDS[kindKey];
  if (!spec) throw new Error(`未知工作负载类型 ${kindKey}`);
  const desired = nonnegativeInteger(
    resource?.spec?.replicas ?? resource?.status?.desiredNumberScheduled ?? resource?.spec?.completions,
    kindKey === "daemonset" ? 0 : 1
  );
  const ready = nonnegativeInteger(
    resource?.status?.readyReplicas ?? resource?.status?.numberReady ?? resource?.status?.succeeded
  );
  const updated = nonnegativeInteger(
    resource?.status?.updatedReplicas ?? resource?.status?.updatedNumberScheduled ?? ready
  );
  const available = nonnegativeInteger(
    resource?.status?.availableReplicas ?? resource?.status?.numberAvailable ?? ready
  );
  const unavailable = nonnegativeInteger(resource?.status?.unavailableReplicas);
  let status = "healthy";
  if (kindKey === "job") {
    const conditions = resource?.status?.conditions || [];
    const failed = conditions.some((item) => item.type === "Failed" && item.status === "True");
    const complete = conditions.some((item) => item.type === "Complete" && item.status === "True");
    status = failed ? "degraded" : complete ? "healthy" : "progressing";
  } else if (kindKey === "cronjob") {
    status = resource?.spec?.suspend ? "paused" : (resource?.status?.active || []).length ? "progressing" : "healthy";
  } else if (kindKey === "deployment" && resource?.spec?.paused) {
    status = "paused";
  } else if (desired === 0) {
    status = "paused";
  } else if (available === 0 && ready === 0) {
    status = "unavailable";
  } else if (ready < desired || updated < desired || unavailable > 0) {
    status = "degraded";
  }
  return {
    kind: spec.kind,
    kind_key: kindKey,
    namespace: resource?.metadata?.namespace || "",
    name: resource?.metadata?.name || "",
    status,
    desired,
    ready,
    updated,
    available,
    unavailable,
    images: workloadImages(resource),
    restarted_at: restartedAt(resource),
    paused: kindKey === "deployment" ? Boolean(resource?.spec?.paused)
      : kindKey === "cronjob" ? Boolean(resource?.spec?.suspend) : false,
    created_at: resource?.metadata?.creationTimestamp || "",
    resource_version: resource?.metadata?.resourceVersion || "",
    labels: resource?.metadata?.labels || {},
    selector: resource?.spec?.selector || null
  };
}

export function workloadListSummary(rows = []) {
  return summarizeWorkloads(rows);
}

