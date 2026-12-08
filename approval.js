// 审批页：展示一次 AI 运维操作的完整信息，用户点确认后才执行。
// 页面不接受 URL 里的参数，操作数据只从 chrome.storage.session 读取。

import { approvalStorageKey } from "./lib/mcp-approval.js";

const OPERATION_LABELS = {
  restart: "重启 Deployment",
  scale: "修改副本数",
  image: "更新容器镜像",
  pause: "暂停 Deployment",
  resume: "恢复 Deployment",
  deletePod: "删除 Pod",
  exec: "容器命令执行"
};

const RISK_LABELS = {
  low: "低风险",
  medium: "中风险",
  high: "高风险"
};

const el = {
  title: document.getElementById("title"),
  risk: document.getElementById("risk"),
  countdown: document.getElementById("countdown"),
  operation: document.getElementById("operation"),
  site: document.getElementById("site"),
  cluster: document.getElementById("cluster"),
  namespace: document.getElementById("namespace"),
  kind: document.getElementById("kind"),
  name: document.getElementById("name"),
  rv: document.getElementById("rv"),
  digest: document.getElementById("digest"),
  before: document.getElementById("before"),
  after: document.getElementById("after"),
  summary: document.getElementById("summary"),
  approve: document.getElementById("approve"),
  reject: document.getElementById("reject"),
  foot: document.getElementById("foot")
};

const operationId = new URLSearchParams(location.search).get("operationId") || "";
let view = null;
let countdownTimer = null;

function text(value) {
  if (value === undefined || value === null || value === "") return "—";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function render(viewModel) {
  el.title.textContent = `AI 运维操作审批 — ${OPERATION_LABELS[viewModel.operation] || viewModel.operation}`;
  el.risk.textContent = RISK_LABELS[viewModel.risk] || viewModel.risk || "未知风险";
  el.risk.className = `risk ${viewModel.risk || "medium"}`;
  el.operation.textContent = OPERATION_LABELS[viewModel.operation] || viewModel.operation;
  el.site.textContent = [viewModel.site?.label, viewModel.site?.siteId].filter(Boolean).join(" / ") || "—";
  el.cluster.textContent = viewModel.clusterId || "—";
  el.namespace.textContent = viewModel.namespace || "—";
  el.kind.textContent = viewModel.resourceKind || "—";
  el.name.textContent = viewModel.resourceName || "—";
  el.rv.textContent = viewModel.resourceVersion || "（无）";
  el.digest.textContent = viewModel.digest ? viewModel.digest.slice(0, 32) : "—";
  el.before.textContent = text(viewModel.before);
  el.after.textContent = text(viewModel.after);
  el.summary.textContent = viewModel.summary || "—";
}

function startCountdown(expiresAt) {
  const deadline = Date.parse(expiresAt || "");
  const tick = () => {
    if (!Number.isFinite(deadline)) {
      el.countdown.textContent = "";
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      el.countdown.textContent = "已过期，请让 AI 重新发起操作";
      el.approve.disabled = true;
      el.reject.disabled = true;
      clearInterval(countdownTimer);
      return;
    }
    el.countdown.textContent = `剩余 ${Math.ceil(remaining / 1000)} 秒`;
  };
  tick();
  countdownTimer = setInterval(tick, 1000);
}

async function decide(decision) {
  if (!view) return;
  el.approve.disabled = true;
  el.reject.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: "mcp-approval-decision",
      operationId: view.operationId,
      decision,
      digest: view.digest
    });
  } catch (error) {
    el.foot.textContent = `无法提交决定：${error?.message || "后台无响应"}。请回到扩展重新发起。`;
    el.approve.disabled = false;
    el.reject.disabled = false;
    return;
    }
  el.foot.textContent = decision === "approve" ? "已确认，正在执行并等待结果…" : "已拒绝，操作不会执行。";
  setTimeout(() => window.close(), decision === "approve" ? 800 : 1200);
}

el.approve.addEventListener("click", () => decide("approve"));
el.reject.addEventListener("click", () => decide("reject"));

async function init() {
  if (!operationId) {
    el.title.textContent = "缺少 operationId，无法审批";
    el.approve.disabled = true;
    el.reject.disabled = true;
    return;
  }
  const key = approvalStorageKey(operationId);
  const session = await chrome.storage.session.get(key).catch(() => ({}));
  const local = session[key] ? session : await chrome.storage.local.get(key).catch(() => ({}));
  view = local[key] || null;
  if (!view) {
    el.title.textContent = "审批数据已失效（可能已过期或已完成）";
    el.approve.disabled = true;
    el.reject.disabled = true;
    return;
  }
  render(view);
  startCountdown(view.expiresAt);
}

init().catch((error) => {
  el.foot.textContent = `读取审批数据失败：${error?.message || "未知原因"}`;
});
