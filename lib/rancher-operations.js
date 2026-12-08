// 运维操作：预览 → 审批 → 重新校验 resourceVersion → 执行。
// 这里只负责「怎么改」，不负责「能不能改」——权限与审批在 mcp-handlers / approval 页那一层。

import { RancherRequestError, encodeSegment } from "./rancher-api.js";
import { bridgeError } from "./bridge-protocol.js";

export const APPROVAL_TIMEOUT_MS = 120000;
export const SCALE_MIN = 0;
export const SCALE_MAX = 500;

export const OPERATION_LABELS = {
  restart: "重启 Deployment",
  scale: "修改副本数",
  image: "更新容器镜像",
  pause: "暂停 Deployment",
  resume: "恢复 Deployment",
  deletePod: "删除 Pod"
};

export const OPERATION_RISK = {
  restart: "medium",
  scale: "medium",
  image: "high",
  pause: "low",
  resume: "low",
  deletePod: "high"
};

export const OPERATION_STATES = [
  "previewed",
  "awaiting-approval",
  "approved",
  "executing",
  "succeeded",
  "failed",
  "rejected",
  "expired",
  "cancelled",
  "stale"
];

export const TERMINAL_STATES = new Set([
  "succeeded",
  "failed",
  "rejected",
  "expired",
  "cancelled",
  "stale"
]);

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

export function operationSignature({ operationId, operation, siteId, clusterId, namespace, name, container, replicas, image, resourceVersion }) {
  return stableStringify({
    operationId,
    operation,
    siteId,
    clusterId,
    namespace: namespace || "",
    name: name || "",
    container: container || "",
    replicas: replicas === undefined || replicas === null ? "" : replicas,
    image: image || "",
    resourceVersion: resourceVersion || ""
  });
}

export async function operationDigest(signature, { subtle = globalThis.crypto?.subtle } = {}) {
  const text = String(signature);
  if (subtle) {
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  // 没有 SubtleCrypto 时退化成 FNV，只影响摘要强度，不影响绑定关系。
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").repeat(4);
}

export function deploymentPath(namespace, name) {
  return `/apis/apps/v1/namespaces/${encodeSegment(namespace)}/deployments/${encodeSegment(name)}`;
}

export function deploymentScalePath(namespace, name) {
  return `${deploymentPath(namespace, name)}/scale`;
}

export function podPath(namespace, name) {
  return `/api/v1/namespaces/${encodeSegment(namespace)}/pods/${encodeSegment(name)}`;
}

export function validateOperationInput(operation, params = {}) {
  const invalid = (message) => ({ ok: false, error: bridgeError("INVALID_ARGUMENT", message) });
  if (!OPERATION_LABELS[operation]) return invalid(`不支持的运维操作 ${operation}`);
  if (!params.namespace) return invalid("运维操作必须指定 namespace");
  if (!params.name) return invalid("运维操作必须指定资源名称");
  if (operation === "scale") {
    if (!Number.isInteger(params.replicas)) return invalid("修改副本数必须提供整数 replicas");
    if (params.replicas < SCALE_MIN || params.replicas > SCALE_MAX) {
      return invalid(`replicas 必须在 ${SCALE_MIN} 到 ${SCALE_MAX} 之间`);
    }
  }
  if (operation === "image") {
    if (!params.container) return invalid("更新镜像必须明确指定 container，不支持不指定容器批量改镜像");
    if (!params.image) return invalid("更新镜像必须提供新的 image");
    if (!/^[\w.\-/:@]+$/.test(params.image)) return invalid("镜像地址包含非法字符");
  }
  return { ok: true };
}

export async function loadOperationTarget(api, operation, params) {
  if (operation === "deletePod") {
    return { kind: "Pod", resource: await api.getJson(podPath(params.namespace, params.name)) };
  }
  return { kind: "Deployment", resource: await api.getJson(deploymentPath(params.namespace, params.name)) };
}

function containersOf(resource) {
  return resource?.spec?.template?.spec?.containers || [];
}

export async function buildOperationPreview({ operation, params, api, now = () => new Date(), operationId }) {
  const validation = validateOperationInput(operation, params);
  if (!validation.ok) return validation;
  const target = await loadOperationTarget(api, operation, params);
  const resource = target.resource;
  if (!resource) {
    throw new RancherRequestError("RESOURCE_NOT_FOUND", `找不到 ${target.kind} ${params.namespace}/${params.name}`);
  }
  const resourceVersion = resource?.metadata?.resourceVersion || "";
  const base = {
    operationId,
    operation,
    label: OPERATION_LABELS[operation],
    risk: OPERATION_RISK[operation],
    siteId: params.siteId,
    clusterId: params.clusterId,
    namespace: params.namespace,
    resourceKind: target.kind,
    resourceName: params.name,
    resourceVersion,
    createdAt: now().toISOString(),
    expiresAt: (now().getTime() + APPROVAL_TIMEOUT_MS) + 0,
    affectsTraffic: operation !== "pause"
  };
  if (operation === "deletePod") {
    const owners = resource?.metadata?.ownerReferences || [];
    const owner = owners.find((item) => item.controller !== false) || null;
    if (!owner) {
      return {
        ok: false,
        error: bridgeError(
          "OPERATION_REJECTED",
          "这个 Pod 没有控制器（OwnerReference），默认不允许删除独立 Pod"
        )
      };
    }
    const status = resource?.status || {};
    return {
      ok: true,
      preview: {
        ...base,
        risk: "high",
        before: {
          phase: status.phase || "Unknown",
          node: resource?.spec?.nodeName || "",
          restarts: (status.containerStatuses || []).reduce((sum, item) => sum + (item.restartCount || 0), 0),
          owner: `${owner.kind}/${owner.name}`
        },
        after: { deleted: true, note: "删除后由控制器重建同名前缀的新 Pod" },
        summary: `删除 Pod ${params.name}（由 ${owner.kind}/${owner.name} 管理，删除后会自动重建）`,
        sameResourceVersion: true
      }
    };
  }
  const paused = Boolean(resource?.spec?.paused);
  const replicas = Number(resource?.spec?.replicas ?? 0);
  if (operation === "restart") {
    const previous = resource?.spec?.template?.metadata?.annotations?.["kubectl.kubernetes.io/restartedAt"] || "";
    return {
      ok: true,
      preview: {
        ...base,
        before: { restartedAt: previous, replicas, ready: Number(resource?.status?.readyReplicas ?? 0) },
        after: { restartedAt: now().toISOString() },
        summary: "修改 spec.template.metadata.annotations 的 restartedAt，触发滚动更新（不会删除全部 Pod）",
        sameResourceVersion: true
      }
    };
  }
  if (operation === "scale") {
    return {
      ok: true,
      preview: {
        ...base,
        before: {
          replicas,
          ready: Number(resource?.status?.readyReplicas ?? 0),
          available: Number(resource?.status?.availableReplicas ?? 0)
        },
        after: { replicas: params.replicas },
        summary: `副本数 ${replicas} → ${params.replicas}`,
        sameResourceVersion: true
      }
    };
  }
  if (operation === "image") {
    const container = containersOf(resource).find((item) => item.name === params.container);
    if (!container) {
      return {
        ok: false,
        error: bridgeError("RESOURCE_NOT_FOUND", `Deployment 中不存在容器 ${params.container}`)
      };
    }
    if (params.currentImage && container.image !== params.currentImage) {
      return {
        ok: false,
        error: bridgeError("STALE_RESOURCE", `当前镜像已经是 ${container.image}，与请求里的 current_image 不一致`)
      };
    }
    return {
      ok: true,
      preview: {
        ...base,
        before: { container: container.name, image: container.image },
        after: { container: container.name, image: params.image },
        summary: `容器 ${container.name} 镜像 ${container.image} → ${params.image}`,
        sameResourceVersion: true
      }
    };
  }
  // pause / resume
  const targetPaused = operation === "pause";
  if (paused === targetPaused) {
    return {
      ok: false,
      error: bridgeError(
        "OPERATION_REJECTED",
        targetPaused ? "Deployment 已经是暂停状态" : "Deployment 当前没有暂停"
      )
    };
  }
  return {
    ok: true,
    preview: {
      ...base,
      before: { paused },
      after: { paused: targetPaused },
      summary: targetPaused ? "暂停发布：后续镜像与模板变更不会触发滚动更新" : "恢复发布：允许新的滚动更新",
      sameResourceVersion: true
    }
  };
}

export function operationPatch(preview) {
  if (!preview) throw new RancherRequestError("INVALID_ARGUMENT", "缺少操作预览");
  switch (preview.operation) {
    case "restart":
      return {
        path: deploymentPath(preview.namespace, preview.resourceName),
        body: {
          spec: {
            template: {
              metadata: {
                annotations: {
                  "kubectl.kubernetes.io/restartedAt": preview.after.restartedAt
                }
              }
            }
          }
        }
      };
    case "scale":
      return {
        path: deploymentScalePath(preview.namespace, preview.resourceName),
        body: { spec: { replicas: preview.after.replicas } }
      };
    case "image":
      return {
        path: deploymentPath(preview.namespace, preview.resourceName),
        body: {
          spec: {
            template: {
              spec: {
                containers: [
                  { name: preview.after.container, image: preview.after.image }
                ]
              }
            }
          }
        }
      };
    case "pause":
    case "resume":
      return {
        path: deploymentPath(preview.namespace, preview.resourceName),
        body: { spec: { paused: Boolean(preview.after.paused) } }
      };
    case "deletePod":
      return { path: podPath(preview.namespace, preview.resourceName), body: null };
    default:
      throw new RancherRequestError("INVALID_ARGUMENT", `不支持的运维操作 ${preview.operation}`);
  }
}

/**
 * 执行前的二次校验：resourceVersion 变了就拒绝，要求用户重新确认。
 */
export async function verifyResourceVersion(api, preview) {
  const path = preview.resourceKind === "Pod"
    ? podPath(preview.namespace, preview.resourceName)
    : deploymentPath(preview.namespace, preview.resourceName);
  const current = await api.getJson(path);
  const currentVersion = current?.metadata?.resourceVersion || "";
  if (preview.resourceVersion && currentVersion !== preview.resourceVersion) {
    throw new RancherRequestError(
      "STALE_RESOURCE",
      `资源在确认期间发生了变化（${preview.resourceVersion} → ${currentVersion}），请重新发起操作`
    );
  }
  return current;
}

export async function applyOperation(api, preview) {
  const patch = operationPatch(preview);
  if (preview.operation === "deletePod") {
    return api.deleteResource(patch.path, { kind: "write" });
  }
  return api.patchJson(patch.path, patch.body);
}

/**
 * 操作登记表：绑定 operationId ↔ 参数摘要 ↔ 资源版本，一次一用，过期作废。
 */
export class OperationRegistry {
  constructor({ now = () => Date.now(), timeoutMs = APPROVAL_TIMEOUT_MS, limit = 32 } = {}) {
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.limit = limit;
    this.operations = new Map();
  }

  prune() {
    for (const [id, entry] of this.operations) {
      if (entry.expiresAt <= this.now() && !TERMINAL_STATES.has(entry.state)) {
        entry.state = "expired";
        entry.message = "审批超时，操作已失效";
      }
      if (TERMINAL_STATES.has(entry.state) && this.now() - entry.expiresAt > this.timeoutMs) {
        this.operations.delete(id);
      }
    }
    while (this.operations.size > this.limit) {
      const [oldestId] = this.operations.keys();
      this.operations.delete(oldestId);
    }
  }

  async register(preview, digest) {
    this.prune();
    const expiresAt = this.now() + this.timeoutMs;
    const entry = {
      operationId: preview.operationId,
      preview,
      digest,
      state: "awaiting-approval",
      expiresAt,
      createdAt: this.now(),
      decidedAt: null,
      executedAt: null,
      result: null,
      message: "",
      attempts: 0
    };
    this.operations.set(entry.operationId, entry);
    return entry;
  }

  get(operationId) {
    this.prune();
    const entry = this.operations.get(operationId);
    if (!entry) throw new RancherRequestError("RESOURCE_NOT_FOUND", `没有进行中的操作 ${operationId}`);
    return entry;
  }

  // 审批必须带摘要：用户确认的是参数，不是「随便什么操作」。
  assertDigest(entry, digest) {
    if (!digest || digest !== entry.digest) {
      throw new RancherRequestError("OPERATION_REJECTED", "审批绑定参数与当前操作不一致，已拒绝执行");
    }
    return true;
  }

  markExpired(entry) {
    if (!TERMINAL_STATES.has(entry.state)) {
      entry.state = "expired";
      entry.message = "审批在确认时限内未完成";
    }
    return entry;
  }

  reject(entry, reason = "用户拒绝执行") {
    if (TERMINAL_STATES.has(entry.state)) {
      return { duplicate: true, entry };
    }
    entry.state = "rejected";
    entry.decidedAt = this.now();
    entry.message = reason;
    return { duplicate: false, entry };
  }

  approve(entry, digest) {
    this.assertDigest(entry, digest);
    if (entry.state === "executing") {
      return { duplicate: true, entry };
    }
    if (TERMINAL_STATES.has(entry.state)) {
      return { duplicate: true, entry };
    }
    if (entry.expiresAt <= this.now()) {
      entry.state = "expired";
      entry.message = "审批已过期";
      return { duplicate: false, entry };
    }
    entry.state = "approved";
    entry.decidedAt = this.now();
    return { duplicate: false, entry };
  }

  startExecution(entry) {
    if (entry.state === "executing" || entry.state === "succeeded" || entry.state === "failed") {
      throw new RancherRequestError("OPERATION_REJECTED", "写操作已经在执行或已执行完成，不会重复执行");
    }
    if (entry.state === "previewed" || entry.state === "awaiting-approval") {
      throw new RancherRequestError("OPERATION_REJECTED", "操作尚未获得审批");
    }
    entry.state = "executing";
    entry.executedAt = this.now();
    entry.attempts += 1;
    return entry;
  }

  complete(entry, { ok, result = null, message = "" }) {
    entry.state = ok ? "succeeded" : "failed";
    entry.result = result;
    entry.message = message;
    return entry;
  }

  markStale(entry) {
    entry.state = "stale";
    entry.message = "资源版本已变化";
    return entry;
  }

  snapshot(entry) {
    return {
      operationId: entry.operationId,
      state: entry.state,
      digest: entry.digest,
      expiresAt: new Date(entry.expiresAt).toISOString(),
      preview: entry.preview,
      message: entry.message,
      result: entry.result
    };
  }
}

// 审批页面展示用：把预览整理成固定字段，缺字段直接暴露而不是拼一句自然语言。
export function approvalViewModel(entry) {
  const preview = entry.preview;
  return {
    operationId: entry.operationId,
    title: `AI 运维操作审批 — ${preview.label}`,
    site: { siteId: preview.siteId, label: preview.siteLabel || "" },
    clusterId: preview.clusterId,
    namespace: preview.namespace,
    resourceKind: preview.resourceKind,
    resourceName: preview.resourceName,
    operation: preview.operation,
    risk: preview.risk,
    before: preview.before,
    after: preview.after,
    summary: preview.summary,
    resourceVersion: preview.resourceVersion,
    expiresAt: new Date(entry.expiresAt).toISOString(),
    digest: entry.digest,
    state: entry.state
  };
}
