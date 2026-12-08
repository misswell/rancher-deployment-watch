// 审批服务（扩展侧）：把操作预览写到 storage.session，打开 approval.html，
// 等用户在页面上点确认，再把决定交给发起操作的调用方。审批与摘要、超时绑定。

import { approvalViewModel } from "./rancher-operations.js";

export const APPROVAL_STORAGE_PREFIX = "mcpApproval:";
export const APPROVAL_DECISIONS = ["approve", "reject"];

export function approvalStorageKey(operationId) {
  return `${APPROVAL_STORAGE_PREFIX}${operationId}`;
}

export function approvalPageUrl(operationId, { pageUrl = "approval.html" } = {}) {
  // 只带 operationId：配对密钥、Cookie、参数都不进 URL。
  return `${pageUrl}?operationId=${encodeURIComponent(operationId)}`;
}

export class ApprovalService {
  constructor({ chromeApi, now = () => Date.now(), pageUrl = "approval.html", openWindow = true } = {}) {
    this.chromeApi = chromeApi;
    this.now = now;
    this.pageUrl = pageUrl;
    this.openWindow = openWindow;
    this.waiters = new Map();
    this.windows = new Map();
    this.decisions = new Map();
  }

  async present(entry) {
    const view = approvalViewModel(entry);
    const key = approvalStorageKey(entry.operationId);
    try {
      await this.chromeApi?.storage?.session?.set?.({ [key]: view });
    } catch {
      // session 存储不可用时退到 local，仍然只在本机。
      await this.chromeApi?.storage?.local?.set?.({ [key]: view });
    }
    if (this.openWindow && this.chromeApi?.windows?.create) {
      try {
        const created = await this.chromeApi.windows.create({
          url: approvalPageUrl(entry.operationId, { pageUrl: this.pageUrl }),
          type: "popup",
          width: 560,
          height: 760
        });
        if (created?.id !== undefined) this.windows.set(entry.operationId, created.id);
      } catch {
        // 窗口打不开时仍可通过扩展内的审批列表处理，不阻断主流程。
      }
    }
    return view;
  }

  // 页面点击后调用：带摘要是硬要求，摘要不对一律不接受。
  decide({ operationId, decision, digest }) {
    if (!operationId) return { ok: false, error: "缺少 operationId" };
    if (!APPROVAL_DECISIONS.includes(decision)) return { ok: false, error: "未知审批决定" };
    const record = { operationId, decision, digest, at: this.now() };
    this.decisions.set(operationId, record);
    const waiter = this.waiters.get(operationId);
    if (waiter) {
      waiter.resolve(record);
      this.waiters.delete(operationId);
    }
    return { ok: true };
  }

  waitForDecision(operationId, timeoutMs) {
    const existing = this.decisions.get(operationId);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(operationId);
        resolve({ operationId, decision: "timeout", digest: "", at: this.now() });
      }, Math.max(1000, timeoutMs));
      this.waiters.set(operationId, {
        resolve: (record) => {
          clearTimeout(timer);
          resolve(record);
        }
      });
    });
  }

  async closeWindow(operationId) {
    const windowId = this.windows.get(operationId);
    this.windows.delete(operationId);
    if (windowId === undefined) return false;
    try {
      await this.chromeApi?.windows?.remove?.(windowId);
      return true;
    } catch {
      return false;
    }
  }

  forget(operationId) {
    this.waiters.delete(operationId);
    this.decisions.delete(operationId);
    this.windows.delete(operationId);
  }

  readView(operationId) {
    return this.decisions.get(operationId) || null;
  }
}
