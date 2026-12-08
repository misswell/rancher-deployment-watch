// MCP Server ↔ Daemon 的本地 IPC：Unix Domain Socket（Windows 为命名管道）。
// 目录 0700、Socket 0600，仍然做一次配对证明，避免本机其他进程直接接管。

import net from "node:net";
import { chmod, mkdir, lstat, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  createHelloChallenge,
  createHelloOk,
  createPong,
  createEvent,
  createErrorResponse,
  validateEnvelope,
  isValidRequestId,
  bridgeError,
  timeoutForMethod,
  BRIDGE_PROTOCOL_VERSION
} from "../shared/bridge-protocol.js";
import { createChallenge, PairingAuthority } from "../security/authentication.js";
import { PermissionError, assertPermission } from "../security/permissions.js";
import { decodeLines, encodeFrame } from "./protocol.js";

const PROBE_CLIENTS = new Set(["rancher-mcp-probe", "rancher-mcp-probe-status"]);

export class IpcServer {
  constructor({
    socketPath,
    authority = new PairingAuthority(),
    getConfig = () => ({}),
    onRequest = async () => { throw new Error("onRequest 未实现"); },
    logger = () => {},
    now = () => Date.now(),
    maxClients = 8,
    maxInflightPerClient = 16,
    handshakeTimeoutMs = 10000,
    NetServerImpl = net.createServer,
    ready = () => true
  } = {}) {
    this.socketPath = socketPath;
    this.authority = authority;
    this.getConfig = getConfig;
    this.onRequest = onRequest;
    this.logger = logger;
    this.now = now;
    this.maxClients = maxClients;
    this.maxInflightPerClient = maxInflightPerClient;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.NetServerImpl = NetServerImpl;
    this.ready = ready;
    this.server = null;
    this.clients = new Set();
  }

  get clientCount() {
    // 状态探测用的短连接不算真实 MCP 客户端。
    return [...this.clients].filter((client) => client.ready && !PROBE_CLIENTS.has(client.clientName)).length;
  }

  clientSummary() {
    return [...this.clients]
      .filter((client) => client.ready && !PROBE_CLIENTS.has(client.clientName))
      .map((client) => ({
        clientName: client.clientName,
        clientVersion: client.clientVersion,
        connectedAt: client.connectedAt,
        inflight: client.inflight.size
      }));
  }

  async start() {
    await this.prepareSocketPath();
    await new Promise((resolve, reject) => {
      this.server = this.NetServerImpl();
      this.server.once("error", (error) => {
        if (error?.code === "EADDRINUSE") {
          reject(error);
          return;
        }
        reject(error);
      });
      this.server.once("listening", () => resolve());
      this.server.listen(this.socketPath);
    });
    if (process.platform !== "win32") {
      try {
        await chmod(this.socketPath, 0o600);
      } catch (error) {
        this.logger(`chmod socket failed: ${error?.message || error}`);
      }
    }
    this.server.on("connection", (socket) => this.handleConnection(socket));
    this.logger(`ipc listening on ${this.socketPath}`);
    return { socketPath: this.socketPath };
  }

  async prepareSocketPath() {
    if (process.platform === "win32") return;
    const dir = path.dirname(this.socketPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await chmod(dir, 0o700);
    } catch {
      // 目录属于别人时保持原样，只记日志。
    }
    try {
      await lstat(this.socketPath);
      // 只有确认是无人监听的旧 Socket 才删除，避免误删其他实例的 Socket。
      const connectable = await this.probeSocket();
      if (!connectable) {
        await rm(this.socketPath, { force: true });
      } else {
        const error = new Error(`Socket ${this.socketPath} 已被另一个 Bridge Daemon 占用`);
        error.code = "BRIDGE_IN_USE";
        throw error;
      }
    } catch (error) {
      if (error?.code === "BRIDGE_IN_USE") throw error;
      if (error?.code !== "ENOENT") throw error;
    }
  }

  probeSocket() {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(500);
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.once("timeout", () => finish(false));
      socket.connect(this.socketPath);
    });
  }

  async stop() {
    for (const client of this.clients) {
      try { client.socket.end(); } catch { /* 已关闭 */ }
      try { client.socket.destroy(); } catch { /* 已关闭 */ }
    }
    this.clients.clear();
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
    if (process.platform !== "win32") {
      try {
        await stat(this.socketPath);
        await rm(this.socketPath, { force: true });
      } catch {
        // Socket 已经不在了。
      }
    }
  }

  handleConnection(socket) {
    if (this.clients.size >= this.maxClients) {
      socket.write(encodeFrame({
        version: BRIDGE_PROTOCOL_VERSION,
        type: "hello-ok",
        sessionId: "",
        daemonVersion: "",
        capabilities: {},
        error: bridgeError("RATE_LIMITED", `同时连接的 MCP 客户端已达上限 ${this.maxClients}`)
      }));
      socket.destroy();
      return;
    }
    const client = {
      socket,
      ready: false,
      clientName: "",
      clientVersion: "",
      connectedAt: this.now(),
      inflight: new Map(),
      buffer: "",
      daemonNonce: createChallenge()
    };
    this.clients.add(client);
    socket.write(encodeFrame(createHelloChallenge(client.daemonNonce)));
    const handshakeTimer = setTimeout(() => {
      if (!client.ready) {
        this.logger("mcp client handshake timeout");
        socket.destroy();
      }
    }, this.handshakeTimeoutMs);

    socket.on("data", (chunk) => {
      const decoded = decodeLines(`${client.buffer}${chunk.toString("utf8")}`);
      client.buffer = decoded.rest;
      for (const frame of decoded.frames) {
        if (frame?.__oversized) {
          socket.write(encodeFrame(createErrorResponse("req-oversized", bridgeError("INVALID_ARGUMENT", "IPC 消息超过大小上限"))));
          continue;
        }
        if (frame?.__malformed) {
          socket.write(encodeFrame(createErrorResponse("req-malformed", bridgeError("INVALID_ARGUMENT", "IPC 消息不是合法 JSON"))));
          continue;
        }
        this.handleFrame(client, frame).catch((error) => {
          this.logger(`ipc frame error: ${error?.message || error}`);
        });
      }
    });

    socket.on("close", () => {
      clearTimeout(handshakeTimer);
      this.clients.delete(client);
      for (const [, pending] of client.inflight) {
        clearTimeout(pending.timer);
      }
      client.inflight.clear();
      if (client.ready) {
        this.broadcastClientCount();
        this.logger(`mcp client disconnected (${client.clientName || "unknown"})`);
      }
    });

    socket.on("error", (error) => {
      this.logger(`ipc socket error: ${error?.message || error}`);
    });
  }

  async handleFrame(client, frame) {
    if (frame?.type === "hello") {
      if (client.ready) return;
      try {
        this.authority.verifyMcpClient({
          clientNonce: frame.nonce,
          daemonNonce: client.daemonNonce,
          proof: frame.proof
        });
      } catch (error) {
        this.logger(`mcp pairing rejected: ${error.message}`);
        client.socket.write(encodeFrame({
          version: BRIDGE_PROTOCOL_VERSION,
          type: "hello-ok",
          sessionId: "",
          daemonVersion: "",
          capabilities: {},
          error: bridgeError(error.code || "BRIDGE_UNPAIRED", error.message)
        }));
        client.socket.destroy();
        return;
      }
      client.ready = true;
      client.clientName = String(frame.clientName || "mcp-client").slice(0, 64);
      client.clientVersion = String(frame.clientVersion || "").slice(0, 32);
      client.socket.write(encodeFrame(createHelloOk({
        sessionId: `mcp-${client.connectedAt}`,
        daemonVersion: this.daemonVersion || "",
        capabilities: { protocol: BRIDGE_PROTOCOL_VERSION, clients: this.clientCount }
      })));
      this.broadcastClientCount();
      this.logger(`mcp client connected (${client.clientName})`);
      return;
    }

    if (!client.ready) {
      client.socket.write(encodeFrame(createErrorResponse(
        isValidRequestId(frame?.requestId) ? frame.requestId : "req-unpaired",
        bridgeError("BRIDGE_UNPAIRED", "MCP 客户端尚未完成握手")
      )));
      return;
    }

    if (frame?.type === "ping") {
      client.socket.write(encodeFrame(createPong(frame.seq)));
      return;
    }
    if (frame?.type === "cancel") {
      const pending = client.inflight.get(frame.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        client.inflight.delete(frame.requestId);
        client.socket.write(encodeFrame(createErrorResponse(frame.requestId, bridgeError("REQUEST_TIMEOUT", "请求已取消"))));
      }
      return;
    }
    if (frame?.type !== "request") {
      client.socket.write(encodeFrame(createErrorResponse(
        isValidRequestId(frame?.requestId) ? frame.requestId : "req-unknown",
        bridgeError("INVALID_ARGUMENT", `IPC 不接受 ${frame?.type || "未知"} 帧`)
      )));
      return;
    }

    const checked = validateEnvelope(frame);
    if (!checked.ok) {
      client.socket.write(encodeFrame(createErrorResponse(frame.requestId, checked.error)));
      return;
    }
    if (client.inflight.size >= this.maxInflightPerClient) {
      client.socket.write(encodeFrame(createErrorResponse(
        frame.requestId,
        bridgeError("RATE_LIMITED", `单个 MCP 客户端并发请求上限为 ${this.maxInflightPerClient}`)
      )));
      return;
    }

    const method = frame.method;
    const params = frame.params || {};
    const timeoutMs = frame.timeoutMs || timeoutForMethod(method);
    const timer = setTimeout(() => {
      client.inflight.delete(frame.requestId);
      client.socket.write(encodeFrame(createErrorResponse(
        frame.requestId,
        bridgeError("REQUEST_TIMEOUT", `Daemon 在 ${timeoutMs} 毫秒内没有完成 ${method}`)
      )));
    }, Math.max(1000, timeoutMs));
    client.inflight.set(frame.requestId, { timer, method });

    try {
      assertPermission(method, this.getConfig());
      const result = await this.onRequest(method, params, {
        clientName: client.clientName,
        clientVersion: client.clientVersion,
        requestId: frame.requestId
      });
      clearTimeout(timer);
      client.inflight.delete(frame.requestId);
      this.send(client, {
        version: BRIDGE_PROTOCOL_VERSION,
        type: "response",
        requestId: frame.requestId,
        ok: true,
        result
      });
    } catch (error) {
      clearTimeout(timer);
      client.inflight.delete(frame.requestId);
      const code = error?.code && typeof error.code === "string" ? error.code : "UPSTREAM_ERROR";
      this.send(client, createErrorResponse(frame.requestId, {
        code,
        message: error?.message || `${method} 执行失败`,
        details: error instanceof PermissionError ? { level: error.level } : error?.details
      }));
    }
  }

  send(client, frame) {
    try {
      client.socket.write(encodeFrame(frame));
      return true;
    } catch (error) {
      this.logger(`ipc send failed: ${error?.message || error}`);
      return false;
    }
  }

  broadcastClientCount() {
    const count = this.clientCount;
    this.broadcast(createEvent("bridge.clients", { clients: count }));
    return count;
  }

  broadcast(frame) {
    let sent = 0;
    for (const client of this.clients) {
      if (!client.ready) continue;
      if (this.send(client, frame)) sent += 1;
    }
    return sent;
  }
}
