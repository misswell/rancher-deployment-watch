// Bridge Daemon：单例进程。它只做三件事——接扩展、接 MCP 客户端、把请求转发过去并记账。
// 不做业务判断、不碰 Cookie、不缓存 Rancher 数据。

import { writeFile, rm } from "node:fs/promises";
import { ExtensionWebSocketServer } from "./websocket-server.js";
import { IpcServer } from "./ipc-server.js";
import { PairingAuthority } from "../security/authentication.js";
import { AuditLog } from "../security/audit.js";
import { assertPermission } from "../security/permissions.js";
import { auditPath, pidPath, socketPath as defaultSocketPath, configPath } from "../config/paths.js";
import { saveConfig } from "../config/storage.js";
import { timeoutForMethod, isMutatingMethod, methodNames } from "../shared/bridge-protocol.js";

export const DAEMON_VERSION = "0.1.0";

export class BridgeDaemon {
  constructor({
    config = {},
    socketPath = defaultSocketPath(),
    host = "127.0.0.1",
    logger = () => {},
    now = () => Date.now(),
    audit = null,
    idleCheckIntervalMs = 60 * 1000,
    configFile = null
  } = {}) {
    this.config = config;
    this.socketPath = socketPath;
    this.host = host;
    this.logger = logger;
    this.now = now;
    this.audit = audit || new AuditLog({ file: auditPath(), retentionDays: config.auditRetentionDays || 30 });
    this.idleCheckIntervalMs = idleCheckIntervalMs;
    this.configFile = configFile;
    this.authority = new PairingAuthority({ key: config.pairingKey, extensionId: config.extensionId });
    this.wsServer = null;
    this.ipcServer = null;
    this.lastActivityAt = now();
    this.idleTimer = null;
    this.state = "idle";
    this.extensionsEvents = [];
  }

  get port() {
    return this.config.port || 17381;
  }

  get ready() {
    return this.state === "running";
  }

  async start() {
    if (this.state === "running") return this.status();
    this.extendAuthority();
    this.wsServer = new ExtensionWebSocketServer({
      port: this.port,
      host: this.host,
      authority: this.authority,
      logger: this.logger,
      now: this.now,
      maxPayload: this.config.limits?.maxMessageBytes
    });
    this.wsServer.daemonVersion = DAEMON_VERSION;
    this.ipcServer = new IpcServer({
      socketPath: this.socketPath,
      authority: this.authority,
      getConfig: () => this.config,
      onRequest: (method, params, meta) => this.handleRequest(method, params, meta),
      logger: this.logger,
      now: this.now
    });
    this.ipcServer.daemonVersion = DAEMON_VERSION;

    const wsInfo = await this.wsServer.start();
    const ipcInfo = await this.ipcServer.start();
    this.wsServer.onEvent((event) => this.handleExtensionEvent(event));
    this.state = "running";
    await this.writePidFile();
    this.startIdleWatch();
    this.logger(`bridge daemon running: ws=${wsInfo.host}:${wsInfo.port}${wsInfo.path} ipc=${ipcInfo.socketPath}`);
    return this.status();
  }

  extendAuthority() {
    this.authority.setKey(this.config.pairingKey || "");
    this.authority.setExtensionId(this.config.extensionId || "");
  }

  async writePidFile() {
    try {
      await writeFile(pidPath(), `${process.pid}\n`, { mode: 0o600 });
    } catch (error) {
      this.logger(`pid file failed: ${error?.message || error}`);
    }
  }

  async stop({ removePid = true } = {}) {
    if (this.state === "stopped") return { stopped: true };
    this.state = "stopping";
    this.wsServer?.sendEvent("bridge.daemon-stopping", {});
    this.stopIdleWatch();
    if (this.ipcServer) this.ipcServer.broadcast({ version: 1, type: "event", event: "bridge.daemon-stopping", data: {} });
    await this.wsServer?.stop();
    await this.ipcServer?.stop();
    this.wsServer = null;
    this.ipcServer = null;
    this.state = "stopped";
    if (removePid) {
      try { await rm(pidPath(), { force: true }); } catch { /* 文件已不存在 */ }
    }
    this.logger("bridge daemon stopped");
    return { stopped: true };
  }

  async handleRequest(method, params, meta = {}) {
    this.lastActivityAt = this.now();
    // bridge.status 先由 Daemon 自己回答：状态探测不能依赖扩展是否在线。
    if (method === "bridge.status") {
      const local = this.status();
      if (!this.wsServer?.connected) {
        return { ...local, extension: { connected: false }, permissions: this.config.permissions || {} };
      }
      try {
        const extension = await this.wsServer.forward("bridge.status", {}, {
          clientName: meta.clientName || "",
          timeoutMs: 5000
        });
        return { ...local, extension, permission: this.config.permissions || {} };
      } catch {
        return { ...local, extension: { connected: false }, permissions: this.config.permissions || {} };
      }
    }
    const mutating = isMutatingMethod(method);
    const timeoutMs = timeoutForMethod(method);
    try {
      assertPermission(method, this.config);
    } catch (error) {
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta.clientName || "",
        tool_name: method,
        operation_id: params?.operationId || "",
        site_id: params?.siteId || "",
        cluster_id: params?.clusterId || "",
        namespace: params?.namespace || "",
        resource_kind: params?.kind || params?.resourceKind || "",
        resource_name: params?.name || params?.pod || params?.resourceName || "",
        operation: method,
        approval_status: "n/a",
        result: "failed",
        error_code: error.code || "PERMISSION_DENIED"
      });
      throw error;
    }
    const startedAt = this.now();
    try {
      const result = await this.wsServer.forward(method, params || {}, {
        clientName: meta.clientName || "",
        // 审批要在扩展里等人点确认，超时必须覆盖审批时限。
        timeoutMs: mutating ? Math.max(timeoutMs, 150000) : timeoutMs
      });
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta.clientName || "",
        tool_name: method,
        operation_id: result?.operation_id || result?.operationId || params?.operationId || "",
        site_id: params?.siteId || "",
        cluster_id: params?.clusterId || "",
        namespace: params?.namespace || "",
        resource_kind: params?.kind || params?.resourceKind || "",
        resource_name: params?.name || params?.pod || params?.resourceName || "",
        operation: method,
        approval_status: mutating ? "approved" : "n/a",
        result: "succeeded",
        error_code: "",
        duration_ms: this.now() - startedAt
      });
      return result;
    } catch (error) {
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        client_name: meta.clientName || "",
        tool_name: method,
        operation_id: params?.operationId || "",
        site_id: params?.siteId || "",
        cluster_id: params?.clusterId || "",
        namespace: params?.namespace || "",
        resource_kind: params?.kind || params?.resourceKind || "",
        resource_name: params?.name || params?.pod || params?.resourceName || "",
        operation: method,
        approval_status: mutating ? "failed" : "n/a",
        result: "failed",
        error_code: error?.code || "UPSTREAM_ERROR",
        duration_ms: this.now() - startedAt
      });
      throw error;
    }
  }

  handleExtensionEvent({ event, data }) {
    this.lastActivityAt = this.now();
    this.extensionsEvents.push({ event, data, at: this.now() });
    if (this.extensionsEvents.length > 50) this.extensionsEvents.shift();
    // 扩展事件（例如终端输出）原样广播给所有 MCP 客户端。
    this.ipcServer?.broadcast({
      version: 1,
      type: "event",
      event,
      data
    });
    if (event === "bridge.extension-connected") {
      this.recordExtensionId(data?.extensionId);
    }
    this.logger(`extension event: ${event}`);
  }

  // 首次配对成功后把扩展 ID 固定下来：之后的连接必须是同一个扩展。
  recordExtensionId(extensionId) {
    if (!extensionId || this.config.extensionId === extensionId) return;
    this.config.extensionId = extensionId;
    this.authority.setExtensionId(extensionId);
    if (this.configFile) {
      saveConfig({ ...this.config, __path: this.configFile }, { file: this.configFile })
        .catch((error) => this.logger(`persist extension id failed: ${error?.message || error}`));
    }
  }

  startIdleWatch() {
    const minutes = Number(this.config.idleTimeoutMinutes ?? 30);
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    const idleMs = minutes * 60 * 1000;
    this.idleTimer = setInterval(() => {
      const clients = this.ipcServer?.clientCount || 0;
      const extension = this.wsServer?.connected ? 1 : 0;
      const idleFor = this.now() - this.lastActivityAt;
      if (clients === 0 && extension === 0 && idleFor >= idleMs) {
        this.logger(`idle for ${Math.round(idleFor / 1000)}s, stopping`);
        this.stop().catch((error) => this.logger(`idle stop failed: ${error?.message || error}`));
      }
    }, this.idleCheckIntervalMs);
    this.idleTimer.unref?.();
  }

  stopIdleWatch() {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
  }

  status() {
    return {
      state: this.state,
      pid: process.pid,
      version: DAEMON_VERSION,
      websocket: {
        host: this.host,
        port: this.port,
        path: "/bridge",
        extensionConnected: Boolean(this.wsServer?.connected)
      },
      ipc: {
        socketPath: this.socketPath,
        clients: this.ipcServer?.clientCount || 0,
        clientList: this.ipcServer?.clientSummary() || []
      },
      paired: this.authority.paired,
      extensionId: this.config.extensionId || "",
      permissions: this.config.permissions || {},
      methods: methodNames().length,
      idleTimeoutMinutes: this.config.idleTimeoutMinutes,
      lastActivityAt: new Date(this.lastActivityAt).toISOString()
    };
  }
}
