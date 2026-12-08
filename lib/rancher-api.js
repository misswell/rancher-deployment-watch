// Rancher API 客户端：只在 Chrome 扩展里跑。
// Node 侧的 MCP Server 不复制这里的任何东西——所有 Rancher 请求都由扩展带 Cookie 发起。

import { bridgeError } from "./bridge-protocol.js";
import { redactText } from "./redaction.js";

export const REQUEST_TIMEOUTS = {
  query: 12000,
  discovery: 20000,
  logs: 30000,
  events: 20000,
  write: 30000,
  exec: 30000,
  yaml: 12000
};

export const LOG_DEFAULT_TAIL = 200;
export const LOG_MAX_TAIL = 2000;
export const LOG_DEFAULT_BYTES = 262144;
export const LOG_MAX_BYTES = 2097152;
export const MAX_LIST_PAGE_SIZE = 500;
export const MAX_LIST_PAGES = 5;
export const MAX_LIST_ITEMS = 500;

export class RancherRequestError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "RancherRequestError";
    this.code = code;
    this.details = details;
  }

  toBridgeError() {
    return bridgeError(this.code, this.message, this.details);
  }
}

// 统一错误码：不让 MCP 只拿到 "HTTP 500"。
export function classifyStatus(status, bodyText = "") {
  if (status === 401) return "AUTH_EXPIRED";
  if (status === 403) return "PERMISSION_DENIED";
  if (status === 404) return "RESOURCE_NOT_FOUND";
  if (status === 429) return "RATE_LIMITED";
  if (status === 408 || status === 504) return "REQUEST_TIMEOUT";
  if (status >= 500) return "UPSTREAM_ERROR";
  if (bodyText && /"message"\s*:/i.test(bodyText)) return "INVALID_ARGUMENT";
  return "UPSTREAM_ERROR";
}

export function statusMessage(code, status) {
  switch (code) {
    case "AUTH_EXPIRED": return "Rancher 登录已失效，请在浏览器里重新登录";
    case "PERMISSION_DENIED": return `当前 Rancher 账号没有该操作的权限 (HTTP ${status})`;
    case "RESOURCE_NOT_FOUND": return `Rancher 找不到目标资源 (HTTP ${status})`;
    case "RATE_LIMITED": return "Rancher 限流，请稍后重试";
    case "REQUEST_TIMEOUT": return "Rancher 请求超时";
    default: return `Rancher API 返回 HTTP ${status}`;
  }
}

function normalizeBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(String(baseUrl));
  } catch {
    throw new RancherRequestError("INVALID_ARGUMENT", "Rancher 站点地址无效");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new RancherRequestError("INVALID_ARGUMENT", "Rancher 站点只支持 http/https");
  }
  return `${url.origin}${url.pathname.replace(/\/$/, "")}`;
}

export function encodeSegment(value) {
  return encodeURIComponent(String(value));
}

export function withQuery(path, params = {}) {
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  return query.length ? `${path}${path.includes("?") ? "&" : "?"}${query.join("&")}` : path;
}

// 截断按字节而不是字符，且不切断多字节字符。
export function truncateTextToBytes(text, limitBytes) {
  const source = typeof text === "string" ? text : "";
  const encoder = new TextEncoder();
  const bytes = encoder.encode(source);
  if (bytes.length <= limitBytes) {
    return { text: source, truncated: false, bytes: bytes.length };
  }
  let end = Math.min(source.length, Math.max(0, limitBytes));
  while (end > 0 && encoder.encode(source.slice(0, end)).length > limitBytes) {
    end -= 1;
  }
  return { text: source.slice(0, end), truncated: true, bytes: end };
}

export function clampTailLines(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return LOG_DEFAULT_TAIL;
  return Math.min(LOG_MAX_TAIL, Math.max(1, Math.floor(numeric)));
}

export function clampLimitBytes(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return LOG_DEFAULT_BYTES;
  return Math.min(LOG_MAX_BYTES, Math.max(1024, Math.floor(numeric)));
}

export function podLogPath(namespace, pod) {
  return `/api/v1/namespaces/${encodeSegment(namespace)}/pods/${encodeSegment(pod)}/log`;
}

export function podLogQuery({ container, tailLines, previous, timestamps, sinceSeconds, limitBytes }) {
  const query = {
    tailLines: clampTailLines(tailLines),
    previous: previous === true ? "true" : "false",
    timestamps: timestamps === false ? "false" : "true",
    limitBytes: clampLimitBytes(limitBytes)
  };
  if (container) query.container = container;
  if (Number.isInteger(sinceSeconds) && sinceSeconds > 0) query.sinceSeconds = sinceSeconds;
  return query;
}

export class RancherApiClient {
  constructor({ baseUrl, clusterId, fetchImpl = globalThis.fetch, timeouts = {}, now = () => Date.now() } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new RancherRequestError("UNSUPPORTED_FEATURE", "当前运行环境没有 fetch");
    }
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.clusterId = String(clusterId || "");
    this.fetchImpl = fetchImpl;
    this.timeouts = { ...REQUEST_TIMEOUTS, ...timeouts };
    this.now = now;
  }

  pathFor(path) {
    if (typeof path !== "string" || !path.startsWith("/")) {
      throw new RancherRequestError("INVALID_ARGUMENT", "API 路径必须以 / 开头");
    }
    if (!this.clusterId) return `${this.baseUrl}${path}`;
    return `${this.baseUrl}/k8s/clusters/${encodeSegment(this.clusterId)}${path}`;
  }

  async request(path, { method = "GET", body = undefined, timeoutMs, kind = "query", accept = "application/json", headers = {} } = {}) {
    const url = this.pathFor(path);
    const controller = new AbortController();
    const budget = Math.max(1000, timeoutMs || this.timeouts[kind] || this.timeouts.query);
    const timer = setTimeout(() => controller.abort(), budget);
    const requestHeaders = {
      Accept: accept,
      ...headers
    };
    let payload;
    if (body !== undefined) {
      requestHeaders["Content-Type"] = requestHeaders["Content-Type"] || "application/json";
      payload = typeof body === "string" ? body : JSON.stringify(body);
    }
    try {
      const response = await this.fetchImpl(url, {
        method,
        body: payload,
        credentials: "include",
        cache: "no-store",
        headers: requestHeaders,
        signal: controller.signal
      });
      const text = await response.text().catch(() => "");
      if (!response.ok) {
        const code = classifyStatus(response.status, text);
        throw new RancherRequestError(code, statusMessage(code, response.status), {
          status: response.status,
          method,
          path: stripQuery(path),
          upstreamMessage: extractUpstreamMessage(text)
        });
      }
      return { response, text, url };
    } catch (error) {
      if (error instanceof RancherRequestError) throw error;
      if (error?.name === "AbortError") {
        throw new RancherRequestError("REQUEST_TIMEOUT", `Rancher 请求超过 ${budget} 毫秒未返回`, { method, path: stripQuery(path) });
      }
      throw new RancherRequestError("UPSTREAM_ERROR", "无法访问 Rancher，请检查网络、VPN、证书或站点权限", {
        method,
        path: stripQuery(path),
        reason: error?.message || "network error"
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async getJson(path, options = {}) {
    const { text, response } = await this.request(path, options);
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("json")) {
      throw new RancherRequestError("AUTH_EXPIRED", "Rancher 返回了非 JSON 页面，通常是登录已失效，请重新登录");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new RancherRequestError("UPSTREAM_ERROR", "Rancher 返回的 JSON 无法解析");
    }
  }

  async getText(path, options = {}) {
    const { text } = await this.request(path, { accept: "text/plain", kind: "logs", ...options });
    return text;
  }

  async postJson(path, body, options = {}) {
    const { text } = await this.request(path, { method: "POST", body, kind: "write", ...options });
    return parseJsonOrEmpty(text);
  }

  async patchJson(path, body, options = {}) {
    const { text } = await this.request(path, {
      method: "PATCH",
      body,
      kind: "write",
      headers: { "Content-Type": options.contentType || "application/merge-patch+json" },
      ...options
    });
    return parseJsonOrEmpty(text);
  }

  async deleteResource(path, options = {}) {
    const { text } = await this.request(path, { method: "DELETE", kind: "write", ...options });
    return parseJsonOrEmpty(text);
  }

  async getYaml(path, options = {}) {
    return this.getText(path, { accept: "application/yaml", kind: "yaml", ...options });
  }

  // 单页列表。Rancher 代理对 Cluster 级列表要求每页不超过 500。
  async listPage(path, { limit = MAX_LIST_PAGE_SIZE, continueToken = undefined, kind = "discovery" } = {}) {
    const pageSize = Math.min(MAX_LIST_PAGE_SIZE, Math.max(1, Math.floor(limit)));
    const payload = await this.getJson(withQuery(path, { limit: pageSize, continue: continueToken }), { kind });
    const items = Array.isArray(payload?.items) ? payload.items : [];
    return {
      items,
      continueToken: payload?.metadata?.continue || "",
      remaining: payload?.metadata?.remaining ?? undefined,
      count: payload?.count ?? payload?.metadata?.count ?? items.length
    };
  }

  // 分页收集：先按 offset 丢弃，再按 limit 截断，永远不会一次拉完整个集群。
  async collectList(path, { limit = MAX_LIST_ITEMS, offset = 0, pageSize = MAX_LIST_PAGE_SIZE, maxPages = MAX_LIST_PAGES, kind = "discovery" } = {}) {
    const wanted = Math.min(MAX_LIST_ITEMS, Math.max(1, Math.floor(limit)));
    const skip = Math.max(0, Math.floor(offset));
    const items = [];
    let continueToken = "";
    let pages = 0;
    let seen = 0;
    let total = 0;
    let truncated = false;
    while (pages < maxPages) {
      const page = await this.listPage(path, { limit: pageSize, continueToken, kind });
      pages += 1;
      total = Number.isFinite(page.count) ? Math.max(total, page.count) : total + page.items.length;
      for (const item of page.items) {
        seen += 1;
        if (seen <= skip) continue;
        if (items.length >= wanted) {
          truncated = true;
          break;
        }
        items.push(item);
      }
      if (truncated) break;
      if (!page.continueToken) break;
      continueToken = page.continueToken;
    }
    if (!truncated && continueToken) truncated = items.length >= wanted;
    return { items, total, pages, truncated };
  }

  async getPodLogs({
    namespace,
    pod,
    container = undefined,
    previous = false,
    timestamps = true,
    tailLines = LOG_DEFAULT_TAIL,
    sinceSeconds = undefined,
    limitBytes = LOG_DEFAULT_BYTES
  } = {}) {
    if (!namespace || !pod) {
      throw new RancherRequestError("INVALID_ARGUMENT", "读取日志必须指定 namespace 和 pod");
    }
    const query = podLogQuery({ container, tailLines, previous, timestamps, sinceSeconds, limitBytes });
    const path = withQuery(podLogPath(namespace, pod), query);
    const text = await this.getText(path, { kind: "logs" });
    const clipped = truncateTextToBytes(text, clampLimitBytes(limitBytes));
    const redacted = redactText(clipped.text);
    return {
      container: container || "",
      previous: Boolean(previous),
      logs: redacted.text,
      truncated: clipped.truncated,
      bytes: clipped.bytes,
      lines: redacted.text ? redacted.text.split("\n").length : 0,
      redacted: redacted.findings
    };
  }

  // 交互式与非交互式 Exec 都需要 WebSocket；扩展侧的具体实现放在 lib/rancher-exec.js。
  async execPodCommand(params) {
    const { execPodCommand } = await import("./rancher-exec.js");
    return execPodCommand(this, params);
  }
}

function stripQuery(path) {
  return String(path || "").split("?")[0];
}

function parseJsonOrEmpty(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractUpstreamMessage(text) {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text);
    return String(parsed?.message || "").slice(0, 300);
  } catch {
    return String(text).replace(/\s+/g, " ").slice(0, 200);
  }
}
