// 测试用 Daemon / 假扩展：直接在本进程里跑 BridgeDaemon 与 ws 客户端，不需要 Chrome。

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHmac } from "node:crypto";
import WebSocket from "ws";
import { BridgeDaemon } from "../../mcp/daemon/index.js";
import { AuditLog } from "../../mcp/security/audit.js";
import { pairingProofMessage } from "../../mcp/shared/bridge-protocol.js";

export const TEST_EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";
export const TEST_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

export async function makeTempDir(prefix = "rancher-mcp-bridge-") {
  return mkdtemp(path.join(tmpdir(), prefix));
}

export function testConfig(overrides = {}) {
  return {
    port: 17381,
    protocolVersion: 1,
    pairingKey: TEST_KEY,
    extensionId: "",
    permissions: { readOnly: true, operations: false, terminal: false },
    limits: {
      maxMessageBytes: 4 * 1024 * 1024,
      defaultLogLines: 200,
      maxLogLines: 2000,
      defaultLogBytes: 262144,
      maxLogBytes: 2097152,
      requestTimeoutMs: 12000,
      writeTimeoutMs: 30000,
      approvalTimeoutMs: 120000
    },
    auditRetentionDays: 30,
    idleTimeoutMinutes: 0,
    logLevel: "info",
    ...overrides
  };
}

export async function startTestDaemon({ config = testConfig(), port, dir = null } = {}) {
  const workdir = dir || await makeTempDir();
  const socketPath = path.join(workdir, "bridge.sock");
  const logs = [];
  const audit = new AuditLog({ file: path.join(workdir, "audit.jsonl"), retentionDays: 30 });
  const daemon = new BridgeDaemon({
    config: { ...config, port },
    socketPath,
    logger: (message) => logs.push(message),
    audit,
    idleCheckIntervalMs: 100000
  });
  await daemon.start();
  return {
    daemon,
    socketPath,
    port,
    workdir,
    logs,
    audit,
    async stop() {
      await daemon.stop();
      await rm(workdir, { recursive: true, force: true });
    }
  };
}

export async function getFreePort() {
  const { createServer } = await import("node:net");
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

/**
 * 假扩展：按方法名回一个由 handler 生成的响应，可配置延迟、静默、断开。
 */
export class FakeExtension {
  constructor({ port, key = TEST_KEY, extensionId = TEST_EXTENSION_ID, handlers = {}, origin = null } = {}) {
    this.port = port;
    this.key = key;
    this.extensionId = extensionId;
    this.handlers = handlers;
    this.origin = origin || `chrome-extension://${extensionId}`;
    this.socket = null;
    this.paired = false;
    this.received = [];
    this.silent = false;
    this.rejectPairing = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${this.port}/bridge`, { headers: { origin: this.origin } });
      this.socket = socket;
      socket.on("upgrade", (response) => {
        this.upgradeStatus = response.statusCode;
      });
      socket.on("message", (raw) => this.handleFrame(JSON.parse(String(raw))));
      socket.on("open", () => resolve(this));
      socket.on("error", (error) => reject(error));
    });
  }

  async handleFrame(frame) {
    if (frame.type === "hello-challenge") {
      if (this.rejectPairing) {
        this.socket.close();
        return;
      }
      const nonce = "extensionnonce123456";
      const proof = createHmac("sha256", this.key)
        .update(pairingProofMessage("extension", nonce, frame.nonce))
        .digest("hex");
      this.socket.send(JSON.stringify({
        version: 1,
        type: "hello",
        role: "extension",
        nonce,
        proof,
        extensionId: this.extensionId,
        clientVersion: "0.6.0-test"
      }));
      return;
    }
    if (frame.type === "hello-ok") {
      this.paired = !frame.error;
      this.sessionId = frame.sessionId;
      this.pairedSignal?.();
      return;
    }
    if (frame.type === "request") {
      this.received.push(frame);
      if (this.silent) return;
      const handler = this.handlers[frame.method];
      try {
        const result = handler ? await handler(frame.params, frame) : { echo: frame.method, params: frame.params };
        this.socket.send(JSON.stringify({
          version: 1,
          type: "response",
          requestId: frame.requestId,
          ok: true,
          result
        }));
      } catch (error) {
        this.socket.send(JSON.stringify({
          version: 1,
          type: "response",
          requestId: frame.requestId,
          ok: false,
          error: { code: error?.code || "UPSTREAM_ERROR", message: error?.message || "fake failure" }
        }));
      }
    }
  }

  waitForPairing(timeoutMs = 2000) {
    if (this.paired) return Promise.resolve(this);
    return new Promise((resolve) => {
      this.pairedSignal = () => resolve(this);
      setTimeout(() => resolve(this), timeoutMs);
    });
  }

  sendEvent(event, data) {
    this.socket?.send(JSON.stringify({ version: 1, type: "event", event, data }));
  }

  close() {
    try { this.socket?.close(); } catch { /* 已关闭 */ }
  }
}
