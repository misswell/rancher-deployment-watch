// 扩展 ↔ Daemon 的 WebSocket 服务：只监听 127.0.0.1，校验 Origin / Host / 扩展 ID / 配对密钥。
// 它是内部桥接协议，不是公网 MCP 服务。

import { WebSocketServer } from "ws";
import {
  BRIDGE_WS_HOST,
  BRIDGE_WS_PATH,
  BRIDGE_MAX_MESSAGE_BYTES,
  BRIDGE_HEARTBEAT_MS,
  createHelloChallenge,
  createHelloOk,
  createPong,
  createEvent,
  checkUpgradeRequest,
  validateEnvelope,
  bridgeError,
  isValidRequestId
} from "../shared/bridge-protocol.js";
import { createChallenge, PairingAuthority } from "../security/authentication.js";

export class BridgeConnectionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BridgeConnectionError";
    this.code = code;
  }
}

export class ExtensionWebSocketServer {
  constructor({
    port,
    host = BRIDGE_WS_HOST,
    path = BRIDGE_WS_PATH,
    authority = new PairingAuthority(),
    logger = () => {},
    now = () => Date.now(),
    maxPayload = BRIDGE_MAX_MESSAGE_BYTES,
    handshakeTimeoutMs = 10000,
    heartbeatMs = BRIDGE_HEARTBEAT_MS,
    WebSocketServerImpl = WebSocketServer
  } = {}) {
    this.port = port;
    this.host = host;
    this.path = path;
    this.authority = authority;
    this.logger = logger;
    this.now = now;
    this.maxPayload = maxPayload;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.heartbeatMs = heartbeatMs;
    this.WebSocketServerImpl = WebSocketServerImpl;
    this.server = null;
    this.extension = null;
    this.pendingForward = new Map();
    this.sequence = 0;
    this.eventListeners = new Set();
    this.heartbeatTimer = null;
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  emitEvent(event, data = undefined) {
    for (const listener of this.eventListeners) {
      try {
        listener({ event, data });
      } catch {
        /* 监听器异常忽略 */
      }
    }
  }

  get connected() {
    return Boolean(this.extension && this.extension.ready);
  }

  async start() {
    await new Promise((resolve, reject) => {
      this.server = new this.WebSocketServerImpl({
        host: this.host,
        port: this.port,
        path: this.path,
        maxPayload: this.maxPayload,
        perMessageDeflate: false,
        clientTracking: true,
        verifyClient: (info, callback) => {
          const error = checkUpgradeRequest({
            origin: info?.origin,
            host: info?.req?.headers?.host,
            extensionId: this.authority.extensionId,
            hostHeaderPort: this.port
          });
          if (error) {
            this.logger(`reject upgrade: ${error.message}`);
            callback(false, error.code === "BRIDGE_UNPAIRED" ? 403 : 403, error.message);
            return;
          }
          callback(true);
        }
      });
      this.server.once("listening", () => resolve());
      this.server.once("error", (error) => reject(error));
    });
    this.server.on("connection", (socket, request) => this.handleConnection(socket, request));
    this.heartbeatTimer = setInterval(() => this.checkHeartbeat(), Math.max(5000, Math.floor(this.heartbeatMs / 2)));
    this.emitEvent("bridge.ready", { port: this.port });
    return { port: this.port, host: this.host, path: this.path };
  }

  async stop() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const [requestId, pending] of this.pendingForward) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeConnectionError("BRIDGE_DISCONNECTED", "Daemon 已停止"));
      this.pendingForward.delete(requestId);
    }
    if (this.extension?.socket) {
      try { this.extension.socket.close(); } catch { /* 已关闭 */ }
    }
    this.extension = null;
    if (!this.server) return;
    await new Promise((resolve) => {
      this.server.close(() => resolve());
    });
    this.server = null;
  }

  handleConnection(socket, request) {
    const extensionId = String(request?.headers?.origin || "").replace("chrome-extension://", "");
    const role = "extension";
    const daemonNonce = createChallenge();
    const session = {
      socket,
      role,
      daemonNonce,
      clientNonce: "",
      extensionId,
      ready: false,
      lastSeen: this.now(),
      connectedAt: this.now()
    };
    // 只允许一个扩展连接：Service Worker 重启后新连接直接替换旧连接。
    if (this.extension?.socket && this.extension.socket !== socket) {
      try { this.extension.socket.close(1000, "replaced by a new extension connection"); } catch { /* 已关闭 */ }
    }
    this.extension = session;
    socket.send(JSON.stringify(createHelloChallenge(daemonNonce)));
    const handshakeTimer = setTimeout(() => {
      if (!session.ready) {
        this.logger("handshake timeout");
        try { socket.close(1008, "handshake timeout"); } catch { /* 已关闭 */ }
      }
    }, this.handshakeTimeoutMs);

    socket.on("message", (raw) => {
      session.lastSeen = this.now();
      let frame;
      try {
        frame = JSON.parse(String(raw));
      } catch {
        this.sendToSession(session, {
          version: 1,
          type: "response",
          requestId: "req-invalid",
          ok: false,
          error: bridgeError("INVALID_ARGUMENT", "消息不是合法 JSON")
        });
        return;
      }
      this.handleFrame(session, frame).catch((error) => {
        this.logger(`frame error: ${error?.message || error}`);
      });
    });

    socket.on("pong", () => {
      session.lastSeen = this.now();
    });

    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      if (this.extension === session) {
        this.extension = null;
        this.emitEvent("bridge.extension-disconnected", { extensionId });
        this.failPending("BRIDGE_DISCONNECTED", "扩展连接已断开");
      } else {
        this.emitEvent("bridge.extension-disconnected", { extensionId, replaced: true });
      }
    });

    socket.on("error", (error) => {
      this.logger(`extension socket error: ${error?.message || error}`);
    });
  }

  async handleFrame(session, frame) {
    if (frame?.type === "hello") {
      if (session.ready) return;
      try {
        this.authority.verifyExtension({
          clientNonce: frame.nonce,
          daemonNonce: session.daemonNonce,
          proof: frame.proof,
          extensionId: frame.extensionId
        });
      } catch (error) {
        this.logger(`pairing rejected: ${error.message}`);
        this.sendToSession(session, {
          version: 1,
          type: "hello-ok",
          sessionId: "",
          daemonVersion: "",
          capabilities: {},
          error: bridgeError(error.code || "BRIDGE_UNPAIRED", error.message)
        });
        try { session.socket.close(1008, "pairing failed"); } catch { /* 已关闭 */ }
        return;
      }
      session.ready = true;
      session.clientNonce = frame.nonce;
      session.clientVersion = frame.clientVersion || "";
      this.sendToSession(session, createHelloOk({
        sessionId: `ext-${session.connectedAt}`,
        daemonVersion: this.daemonVersion || "",
        capabilities: { clients: 0, protocol: 1 }
      }));
      this.emitEvent("bridge.extension-connected", {
        extensionId: frame.extensionId || session.extensionId,
        clientVersion: frame.clientVersion || ""
      });
      this.logger(`extension connected (${frame.extensionId || session.extensionId || "chrome-extension"})`);
      return;
    }
    if (!session.ready) {
      this.sendToSession(session, {
        version: 1,
        type: "response",
        requestId: isValidRequestId(frame?.requestId) ? frame.requestId : "req-invalid",
        ok: false,
        error: bridgeError("BRIDGE_UNPAIRED", "握手尚未完成")
      });
      return;
    }
    if (frame?.type === "response") {
      const pending = this.pendingForward.get(frame.requestId);
      if (!pending) return;
      this.pendingForward.delete(frame.requestId);
      clearTimeout(pending.timer);
      if (frame.ok) pending.resolve(frame.result);
      else {
        const error = frame.error || {};
        pending.reject(new BridgeConnectionError(error.code || "UPSTREAM_ERROR", error.message || "扩展返回失败"));
      }
      return;
    }
    if (frame?.type === "ping") {
      this.sendToSession(session, createPong(frame.seq));
      return;
    }
    if (frame?.type === "pong") return;
    if (frame?.type === "cancel") {
      const pending = this.pendingForward.get(frame.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(new BridgeConnectionError("REQUEST_TIMEOUT", "请求已取消"));
        this.pendingForward.delete(frame.requestId);
      }
      return;
    }
    if (frame?.type === "event") {
      this.emitEvent(frame.event, frame.data);
      return;
    }
    this.sendToSession(session, {
      version: 1,
      type: "response",
      requestId: isValidRequestId(frame?.requestId) ? frame.requestId : "req-invalid",
      ok: false,
      error: bridgeError("INVALID_ARGUMENT", `Daemon 不接受扩展发来的 ${frame?.type || "未知"} 帧`)
    });
  }

  sendToSession(session, frame) {
    if (!session?.socket) return false;
    try {
      session.socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.logger(`send failed: ${error?.message || error}`);
      return false;
    }
  }

  sendEvent(event, data = undefined) {
    if (!this.extension?.ready) return false;
    return this.sendToSession(this.extension, createEvent(event, data));
  }

  /**
   * 把 MCP 客户端的请求转到扩展。写操作超时后不会被重发——
   * 不确定是否执行成功的写操作必须先查询状态。
   */
  forward(method, params, { clientName = "", timeoutMs = 12000 } = {}) {
    if (!this.connected) {
      return Promise.reject(new BridgeConnectionError(
        "BRIDGE_DISCONNECTED",
        "扩展没有连接本地 Bridge。请确认 Chrome 已启动、Rancher Deployment Watch 已启用、MCP Bridge 已配对、扩展已获得本地连接权限"
      ));
    }
    if (!this.authority.paired) {
      return Promise.reject(new BridgeConnectionError("BRIDGE_UNPAIRED", "本地还没有配对密钥，请先执行 rancher-mcp init"));
    }
    this.sequence += 1;
    const forwardId = `fwd-${this.sequence}`;
    const frame = {
      version: 1,
      type: "request",
      requestId: forwardId,
      method,
      params,
      clientName,
      timeoutMs
    };
    const checked = validateEnvelope(frame);
    if (!checked.ok) {
      return Promise.reject(new BridgeConnectionError(checked.error.code, checked.error.message));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingForward.delete(forwardId);
        reject(new BridgeConnectionError("REQUEST_TIMEOUT", `扩展在 ${timeoutMs} 毫秒内没有完成 ${method}`));
      }, Math.max(1000, timeoutMs));
      this.pendingForward.set(forwardId, { resolve, reject, timer, method });
      const sent = this.sendToSession(this.extension, frame);
      if (!sent) {
        clearTimeout(timer);
        this.pendingForward.delete(forwardId);
        reject(new BridgeConnectionError("BRIDGE_DISCONNECTED", "无法向扩展发送请求"));
      }
    });
  }

  failPending(code, message) {
    for (const [requestId, pending] of this.pendingForward) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeConnectionError(code, message));
      this.pendingForward.delete(requestId);
    }
  }

  checkHeartbeat() {
    if (!this.extension) return;
    const silentFor = this.now() - this.extension.lastSeen;
    if (silentFor > Math.max(this.heartbeatMs * 3, 30000)) {
      this.logger("extension heartbeat timeout, closing");
      try { this.extension.socket.close(1001, "heartbeat timeout"); } catch { /* 已关闭 */ }
      this.extension = null;
      this.failPending("BRIDGE_DISCONNECTED", "扩展心跳超时");
      this.emitEvent("bridge.extension-disconnected", { reason: "heartbeat-timeout" });
      return;
    }
    try { this.extension.socket.ping(); } catch { /* 忽略 */ }
  }
}
