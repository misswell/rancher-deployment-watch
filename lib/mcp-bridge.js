// 扩展侧的 Bridge 客户端：一条到本机 Bridge Daemon 的 WebSocket 连接。
// 负责握手（HMAC 配对证明）、心跳、指数退避重连、请求分发与结果回传。
// 任何 Rancher 凭据都不经过这里——它只转发方法名和参数。

import {
  BRIDGE_WS_URL,
  BRIDGE_HEARTBEAT_MS,
  BRIDGE_HEARTBEAT_TIMEOUT_MS,
  BRIDGE_RECONNECT_MIN_MS,
  BRIDGE_RECONNECT_MAX_MS,
  BRIDGE_MAX_RESULT_BYTES,
  BRIDGE_PROTOCOL_VERSION,
  createHello,
  createErrorResponse,
  createResponse,
  createPong,
  createEvent,
  createPing,
  pairingProofMessage,
  validateEnvelope,
  timeoutForMethod,
  bridgeError
} from "./bridge-protocol.js";

export const BRIDGE_STATUS_STORAGE_KEY = "mcpBridgeStatus";
export const HEARTBEAT_ALARM = "mcp-bridge-heartbeat";

export const BRIDGE_STATES = {
  idle: "idle",
  unpaired: "unpaired",
  connecting: "connecting",
  connected: "connected",
  reconnecting: "reconnecting",
  stopped: "stopped",
  error: "error"
};

export async function hmacHex(keyText, message, { subtle = globalThis.crypto?.subtle } = {}) {
  if (!subtle) throw new Error("当前环境没有 WebCrypto，无法完成 MCP 配对证明");
  const keyBytes = new TextEncoder().encode(String(keyText));
  const key = await subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await subtle.sign("HMAC", key, new TextEncoder().encode(String(message)));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function newNonce() {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function backoffDelay(attempt, { min = BRIDGE_RECONNECT_MIN_MS, max = BRIDGE_RECONNECT_MAX_MS } = {}) {
  const base = Math.min(max, min * 2 ** Math.max(0, attempt));
  const jitter = Math.floor(Math.random() * Math.min(1000, base / 2));
  return Math.min(max, base + jitter);
}

export class ExtensionBridge {
  constructor({
    url = BRIDGE_WS_URL,
    extensionId = "",
    pairingKey = "",
    handlers,
    WebSocketImpl = globalThis.WebSocket,
    storage = null,
    now = () => Date.now(),
    clientVersion = "0.6.0",
    onState = () => {},
    onEvent = () => {},
    logger = () => {}
  } = {}) {
    this.url = url;
    this.extensionId = extensionId;
    this.pairingKey = pairingKey;
    this.handlers = handlers;
    this.WebSocketImpl = WebSocketImpl;
    this.storage = storage;
    this.now = now;
    this.clientVersion = clientVersion;
    this.onState = onState;
    this.onEvent = onEvent;
    this.logger = logger;
    this.socket = null;
    this.state = BRIDGE_STATES.idle;
    this.attempt = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.lastPongAt = 0;
    this.sessionId = "";
    this.clientCount = 0;
    this.lastConnectedAt = "";
    this.lastError = "";
    this.stopped = true;
    this.inflight = new Set();
  }

  status() {
    return {
      state: this.state,
      connected: this.state === BRIDGE_STATES.connected,
      url: this.url,
      sessionId: this.sessionId,
      clients: this.clientCount,
      attempt: this.attempt,
      lastConnectedAt: this.lastConnectedAt,
      lastError: this.lastError,
      protocolVersion: BRIDGE_PROTOCOL_VERSION
    };
  }

  setState(state, extra = {}) {
    this.state = state;
    const status = { ...this.status(), ...extra };
    this.onState(status);
    this.persistStatus(status);
  }

  persistStatus(status) {
    if (!this.storage?.set) return;
    try {
      this.storage.set({ [BRIDGE_STATUS_STORAGE_KEY]: { ...status, updatedAt: this.now() } });
    } catch {
      // 状态写失败不影响连接。
    }
  }

  async start() {
    this.stopped = false;
    if (!this.pairingKey) {
      this.setState(BRIDGE_STATES.unpaired, { lastError: "尚未完成 MCP 配对，请在设置页粘贴配对密钥" });
      return this.status();
    }
    await this.connect();
    return this.status();
  }

  async connect() {
    if (this.stopped) return;
    this.clearTimers();
    this.setState(BRIDGE_STATES.connecting);
    let socket;
    try {
      socket = new this.WebSocketImpl(this.url);
    } catch (error) {
      this.lastError = error?.message || "无法连接本地 Bridge";
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.nonce = newNonce();
    socket.onopen = () => {
      this.attempt = 0;
      this.logger("bridge-open", this.url);
    };
    socket.onmessage = (event) => {
      this.handleFrame(event.data).catch((error) => this.logger("frame-error", error?.message || ""));
    };
    socket.onerror = () => {
      this.lastError = "本地 Bridge 不可达，请确认 rancher-mcp bridge start 已执行";
    };
    socket.onclose = () => {
      if (this.socket === socket) this.socket = null;
      this.clearTimers();
      if (this.stopped) {
        this.setState(BRIDGE_STATES.stopped);
        return;
      }
      this.lastError = this.lastError || "与本地 Bridge 的连接断开";
      this.scheduleReconnect();
    };
  }

  scheduleReconnect() {
    if (this.stopped) return;
    const delay = backoffDelay(this.attempt);
    this.attempt += 1;
    this.setState(BRIDGE_STATES.reconnecting, { nextRetryMs: delay });
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  clearTimers() {
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    try { this.socket?.close(); } catch { /* 已关闭 */ }
    this.socket = null;
    this.setState(BRIDGE_STATES.stopped);
  }

  send(frame) {
    if (!this.socket || this.socket.readyState !== 1) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch (error) {
      this.logger("send-failed", error?.message || "");
      return false;
    }
  }

  sendEvent(event, data) {
    return this.send(createEvent(event, data));
  }

  async handleFrame(raw) {
    let parsed;
    try {
      parsed = JSON.parse(typeof raw === "string" ? raw : String(raw));
    } catch {
      return;
    }
    if (parsed?.type === "hello-challenge") {
      await this.answerChallenge(parsed.nonce);
      return;
    }
    if (parsed?.type === "hello-ok") {
      this.sessionId = parsed.sessionId || "";
      this.lastConnectedAt = new Date(this.now()).toISOString();
      this.clientCount = Number(parsed.capabilities?.clients ?? 0);
      this.setState(BRIDGE_STATES.connected, { lastError: "" });
      this.startHeartbeat();
      return;
    }
    if (parsed?.type === "ping") {
      this.send(createPong(parsed.seq));
      return;
    }
    if (parsed?.type === "pong") {
      this.lastPongAt = this.now();
      return;
    }
    if (parsed?.type === "event") {
      if (parsed.event === "bridge.clients") this.clientCount = Number(parsed.data?.clients || 0);
      this.onEvent(parsed);
      return;
    }
    if (parsed?.type === "request") {
      await this.handleRequest(parsed);
      return;
    }
    if (parsed?.type === "cancel") {
      this.cancelRequest(parsed.requestId);
    }
  }

  async answerChallenge(daemonNonce) {
    try {
      const proof = await hmacHex(
        this.pairingKey,
        pairingProofMessage("extension", this.nonce, String(daemonNonce || ""))
      );
      this.send(createHello({
        role: "extension",
        nonce: this.nonce,
        proof,
        extensionId: this.extensionId,
        clientVersion: this.clientVersion
      }));
    } catch (error) {
      this.lastError = error?.message || "配对证明计算失败";
      this.setState(BRIDGE_STATES.error, { lastError: this.lastError });
    }
  }

  startHeartbeat() {
    clearInterval(this.heartbeatTimer);
    this.lastPongAt = this.now();
    let seq = 0;
    this.heartbeatTimer = setInterval(() => {
      if (!this.socket || this.socket.readyState !== 1) return;
      const silentFor = this.now() - this.lastPongAt;
      if (silentFor > BRIDGE_HEARTBEAT_TIMEOUT_MS) {
        // 心跳停了：主动断开并按退避重连，不把「看起来在线」当成可靠保证。
        try { this.socket.close(); } catch { /* 已关闭 */ }
        return;
      }
      seq += 1;
      this.send(createPing(seq));
    }, BRIDGE_HEARTBEAT_MS);
  }

  async handleRequest(frame) {
    const checked = validateEnvelope(frame);
    if (!checked.ok) {
      this.send(createErrorResponse(frame.requestId || "req-invalid", checked.error));
      return;
    }
    const requestId = frame.requestId;
    const method = frame.method;
    this.inflight.add(requestId);
    const timeoutMs = (frame.timeoutMs || timeoutForMethod(method)) + 5000;
    let timeoutHandle;
    const timeout = new Promise((resolve) => {
      timeoutHandle = setTimeout(
        () => resolve({ __timeout: true }),
        Math.max(1000, timeoutMs)
      );
    });
    try {
      const result = await Promise.race([
        this.handlers.dispatch(method, frame.params || {}, { clientName: frame.clientName || "", requestId }),
        timeout
      ]);
      if (result && result.__timeout) {
        this.send(createErrorResponse(requestId, bridgeError("REQUEST_TIMEOUT", `扩展在 ${timeoutMs} 毫秒内没有完成 ${method}`)));
        return;
      }
      const response = createResponse(requestId, result);
      const size = JSON.stringify(response).length;
      if (size > BRIDGE_MAX_RESULT_BYTES) {
        this.send(createErrorResponse(
          requestId,
          bridgeError("UPSTREAM_ERROR", `结果过大（${size} 字节），请缩小查询范围或调低 limit`, { bytes: size })
        ));
        return;
      }
      this.send(response);
    } catch (error) {
      const code = error?.code || "UPSTREAM_ERROR";
      this.send(createErrorResponse(requestId, {
        code,
        message: error?.message || `${method} 执行失败`,
        details: error?.details
      }));
    } finally {
      clearTimeout(timeoutHandle);
      this.inflight.delete(requestId);
    }
  }

  cancelRequest(requestId) {
    this.inflight.delete(requestId);
  }
}
