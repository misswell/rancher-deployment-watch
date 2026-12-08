// MCP 侧的审批策略：风险等级、审批时限与决定绑定。
// 真正的用户确认发生在扩展的审批页；这里负责把「什么样的操作需要什么提示」固定下来，
// 并校验 AI 客户端拿回的 operationId / 摘要没有被换掉。

export const APPROVAL_TIMEOUT_SECONDS = 120;
export const APPROVAL_TIMEOUT_MS = APPROVAL_TIMEOUT_SECONDS * 1000;
export const RISK_LEVELS = ["low", "medium", "high"];

export const OPERATION_RISK = {
  restart: "medium",
  scale: "medium",
  image: "high",
  pause: "low",
  resume: "low",
  deletePod: "high",
  exec: "high"
};

export const OPERATION_RISK_LABELS = {
  restart: "中风险：触发一次滚动更新，期间可能短暂不可用",
  scale: "中风险：改变副本数会影响容量与资源占用",
  image: "高风险：更换镜像会发布新版本",
  pause: "低风险：暂停后续发布",
  resume: "低风险：恢复发布",
  deletePod: "高风险：Pod 会被删除并由控制器重建",
  exec: "高风险：在容器内执行命令可能改变运行状态"
};

export const DECISION_VALUES = ["approve", "reject", "timeout"];

export function riskLabel(operation) {
  return OPERATION_RISK_LABELS[operation] || "未定义风险等级";
}

export function riskLevel(operation) {
  return OPERATION_RISK[operation] || "high";
}

// 工具描述统一拼出来的审批提示：写操作必须在扩展审批页确认。
export function approvalNotice(operation, { timeoutSeconds = APPROVAL_TIMEOUT_SECONDS } = {}) {
  return [
    `风险：${riskLabel(operation)}。`,
    `默认关闭，需要在扩展审批页点击确认后才执行；审批与参数摘要绑定，${timeoutSeconds} 秒后失效。`,
    "执行前会重新校验 resourceVersion，资源已变化则返回 STALE_RESOURCE，需要重新发起。"
  ].join("");
}

export function approvalTimeoutSeconds(config = {}) {
  const limits = config?.limits || {};
  const seconds = Number(limits.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS) / 1000;
  return Math.min(600, Math.max(30, Math.round(seconds)));
}

/**
 * 决定绑定：operationId 与参数摘要是审批的全部凭据，任何一个对不上都视为被篡改。
 */
export function assertDecisionBinding(decision, expected = {}) {
  if (!decision || typeof decision !== "object") {
    throw Object.assign(new Error("审批决定缺失"), { code: "OPERATION_REJECTED" });
  }
  if (!DECISION_VALUES.includes(decision.decision)) {
    throw Object.assign(new Error(`未知审批决定 ${decision.decision}`), { code: "INVALID_ARGUMENT" });
  }
  if (expected.operationId && decision.operationId !== expected.operationId) {
    throw Object.assign(new Error("审批对应的操作与请求不一致"), { code: "OPERATION_REJECTED" });
  }
  if (expected.digest && decision.digest && decision.digest !== expected.digest) {
    throw Object.assign(new Error("审批绑定的参数摘要与当前操作不一致"), { code: "OPERATION_REJECTED" });
  }
  return true;
}

export function approvalStateHint(state) {
  switch (state) {
    case "awaiting-approval": return "等待用户在扩展审批页确认";
    case "approved": return "已确认，正在执行";
    case "executing": return "正在执行";
    case "succeeded": return "已执行成功";
    case "failed": return "执行失败";
    case "rejected": return "用户拒绝执行";
    case "expired": return "审批超时，需要重新发起";
    case "stale": return "资源已变化，需要重新发起";
    case "cancelled": return "操作已取消";
    default: return "";
  }
}

// 审计与日志里只记指纹，不记完整参数。
export function operationFingerprint(params = {}) {
  const text = [
    params.operation || "",
    params.siteId || "",
    params.clusterId || "",
    params.namespace || "",
    params.name || params.pod || "",
    params.container || "",
    params.replicas === undefined ? "" : params.replicas,
    params.image || ""
  ].join("|");
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}
