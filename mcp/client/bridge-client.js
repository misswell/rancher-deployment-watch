// MCP Server 侧的 Bridge 客户端：一条到本机 Daemon 的 Unix Socket / 命名管道连接。
// 读操作允许一次安全重试；写操作绝不因为断线而自动重发。

import net from "node:net";
import {
  BRIDGE_PROTOCOL_VERSION,
  createHello,
  createRequest,
  createCancel,
  createPong,
  isValidRequestId,
  isMutatingMethod,
  timeoutForMethod,
  validateEnvelope
} from "../shared/bridge-protocol.js";
import { proofFor, PairingAuthority } from "../security/authentication.js";

export class BridgeError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.details = details;
  }
}

export function randomNonce() {
  return Math.random().toString(16).slice(2).padEnd(8, "0") + Date.now().toString(16);
}

export class BridgeClient {
  constructor({
    socketPath,
    pairingKey = "",
    clientName = "rancher-mcp",
    clientVersion = "0.1.0",
    defaultTimeoutMs = 12000,
    logger = () => {}
  } = {}) {
    this.socketPath = socketPath;
    this.pairingKey = pairingKey;
    this.clientName = clientName;
    this.clientVersion = clientVersion;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.logger = logger;
    this.socket = null;
    this.connected = false;
    this.sessionId = "";
    this.pending = new Map();
    this.sequence = 0;
    this.buffer = "";
    this.eventListeners = new Set();
    this.connecting = null;
  }

  nextRequestId() {
    this.sequence += 1;
    return `req-${Date.now().toString(36)}-${this.sequence}`;
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  emitEvent(frame) {
    for (const listener of this.eventListeners) {
      try {
        listener(frame);
      } catch {
        /* 监听器异常不影响主流程 */
      }
    }
  }

  connect() {
    if (this.connected) return Promise.resolve(this);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const socket = new net.Socket();
      let settled = false;
      const fail = (code, message) => {
        if (settled) return;
        settled = true;
        this.connecting = null;
        socket.destroy();
        reject(new BridgeError(code, message));
      };
      const timeout = setTimeout(() => {
        fail("BRIDGE_DISCONNECTED", "连接本地 Bridge Daemon 超时，请确认 rancher-mcp bridge start 已执行");
      }, 5000);
      socket.once("connect", () => {
        this.socket = socket;
        this.nonce = randomNonce();
        // Daemon 会先发 hello-challenge，收到后再回 hello。
      });
      socket.on("data", (chunk) => {
        this.buffer += chunk.toString("utf8");
        let index = this.buffer.indexOf("\n");
        while (index >= 0) {
          const line = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 1);
          index = this.buffer.indexOf("\n");
          if (!line.trim()) continue;
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            continue;
          }
          if (frame?.type === "hello-challenge") {
            try {
              const proof = proofFor({
                key: this.pairingKey,
                role: "mcp",
                clientNonce: this.nonce,
                daemonNonce: String(frame.nonce || "")
              });
              socket.write(`${JSON.stringify(createHello({
                role: "mcp",
                nonce: this.nonce,
                proof,
                clientName: this.clientName,
                clientVersion: this.clientVersion
              }))}\n`);
            } catch (error) {
              fail(error?.code || "BRIDGE_UNPAIRED", error?.message || "配对证明失败");
            }
            continue;
          }
          if (frame?.type === "hello-ok") {
            if (frame.error) {
              fail(frame.error.code || "BRIDGE_UNPAIRED", frame.error.message || "Bridge 拒绝了握手");
              continue;
            }
            this.sessionId = frame.sessionId || "";
            this.connected = true;
            settled = true;
            clearTimeout(timeout);
            this.connecting = null;
            resolve(this);
            continue;
          }
          if (frame?.type === "ping") {
            socket.write(`${JSON.stringify(createPong(frame.seq))}\n`);
            continue;
          }
          if (frame?.type === "response") {
            const pending = this.pending.get(frame.requestId);
            if (!pending) continue;
            this.pending.delete(frame.requestId);
            clearTimeout(pending.timer);
            if (frame.ok) pending.resolve(frame.result);
            else {
              const error = frame.error || {};
              pending.reject(new BridgeError(error.code || "UPSTREAM_ERROR", error.message || "Bridge 请求失败", error.details));
            }
            continue;
          }
          if (frame?.type === "event") {
            this.emitEvent(frame);
          }
        }
      });
      socket.once("error", (error) => {
        fail("BRIDGE_DISCONNECTED", `无法连接本地 Bridge Daemon（${error?.code || error?.message || "unknown"}）`);
      });
      socket.once("close", () => {
        this.connected = false;
        this.socket = null;
        for (const [requestId, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(new BridgeError("BRIDGE_DISCONNECTED", "与本地 Bridge Daemon 的连接已断开"));
          this.pending.delete(requestId);
        }
        if (!settled) fail("BRIDGE_DISCONNECTED", "本地 Bridge Daemon 关闭了连接");
      });
      socket.connect(this.socketPath);
    });
    return this.connecting;
  }

  async call(method, params = {}, { timeoutMs, retryRead = true } = {}) {
    const attempt = async () => {
      await this.connect();
      return this.sendRequest(method, params, timeoutMs);
    };
    try {
      return await attempt();
    } catch (error) {
      const retryable = error?.code === "BRIDGE_DISCONNECTED" && retryRead && !isMutatingMethod(method);
      if (!retryable) throw error;
      this.logger(`bridge-retry ${method}`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return attempt();
    }
  }

  sendRequest(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.connected) {
        reject(new BridgeError("BRIDGE_DISCONNECTED", "本地 Bridge Daemon 尚未连接"));
        return;
      }
      const requestId = this.nextRequestId();
      if (!isValidRequestId(requestId)) {
        reject(new BridgeError("INVALID_ARGUMENT", "内部 requestId 非法"));
        return;
      }
      const budget = Math.max(1000, timeoutMs || timeoutForMethod(method) || this.defaultTimeoutMs);
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        try {
          this.socket?.write(`${JSON.stringify(createCancel(requestId, "timeout"))}\n`);
        } catch { /* 连接已断 */ }
        reject(new BridgeError("REQUEST_TIMEOUT", `Bridge 在 ${budget} 毫秒内没有返回 ${method}`));
      }, budget);
      this.pending.set(requestId, { resolve, reject, timer, method });
      const frame = createRequest(requestId, method, params, budget);
      const checked = validateEnvelope(frame);
      if (!checked.ok) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new BridgeError(checked.error.code, checked.error.message));
        return;
      }
      frame.clientName = this.clientName;
      try {
        this.socket.write(`${JSON.stringify(frame)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new BridgeError("BRIDGE_DISCONNECTED", `发送失败：${error?.message || "socket closed"}`));
      }
    });
  }

  async ping() {
    const started = Date.now();
    const result = await this.call("bridge.status", {}, { timeoutMs: 5000, retryRead: false });
    return { latencyMs: Date.now() - started, status: result, sessionId: this.sessionId };
  }

  close() {
    try { this.socket?.destroy(); } catch { /* 已关闭 */ }
    this.socket = null;
    this.connected = false;
  }
}

export function createBridgeClient({ socketPath, config, ...options }) {
  const authority = new PairingAuthority({ key: config?.pairingKey || "" });
  return new BridgeClient({ socketPath, pairingKey: authority.key, ...options });
}

export const BRIDGE_PROTOCOL_INFO = { version: BRIDGE_PROTOCOL_VERSION };
