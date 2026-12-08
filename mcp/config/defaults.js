// 默认值：权限默认关闭写操作与终端，日志大小有硬上限，审计有保留期限。

import { BRIDGE_WS_PORT, BRIDGE_APPROVAL_TIMEOUT_MS, BRIDGE_PROTOCOL_VERSION } from "../shared/bridge-protocol.js";

export const CONFIG_VERSION = 1;

export const DEFAULT_PERMISSIONS = {
  readOnly: true,
  operations: false,
  terminal: false
};

export const DEFAULT_LIMITS = {
  maxLogLines: 2000,
  defaultLogLines: 200,
  defaultLogBytes: 262144,
  maxLogBytes: 2097152,
  maxListItems: 500,
  maxListPages: 5,
  maxResultBytes: 2097152,
  maxMessageBytes: 4 * 1024 * 1024,
  requestTimeoutMs: 12000,
  discoveryTimeoutMs: 20000,
  logsTimeoutMs: 30000,
  writeTimeoutMs: 30000,
  execTimeoutMs: 30000,
  approvalTimeoutMs: BRIDGE_APPROVAL_TIMEOUT_MS,
  heartbeatMs: 20000,
  heartbeatTimeoutMs: 65000,
  idleExitMinutes: 30,
  mcpClientIdleMinutes: 60
};

export const DEFAULT_CONFIG = {
  version: CONFIG_VERSION,
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  port: BRIDGE_WS_PORT,
  pairingKey: "",
  extensionId: "",
  permissions: { ...DEFAULT_PERMISSIONS },
  limits: { ...DEFAULT_LIMITS },
  auditRetentionDays: 30,
  idleTimeoutMinutes: DEFAULT_LIMITS.idleExitMinutes,
  logLevel: "info"
};

export const CONFIG_EXPORT_FIELDS = [
  "version",
  "protocolVersion",
  "port",
  "extensionId",
  "permissions",
  "limits",
  "auditRetentionDays",
  "idleTimeoutMinutes",
  "logLevel"
];

export const PERMISSION_LABELS = {
  readOnly: "只读查询",
  operations: "运维操作",
  terminal: "Terminal Exec"
};

export function clampConfig(config = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(config.limits || {}) };
  const permissions = { ...DEFAULT_PERMISSIONS, ...(config.permissions || {}) };
  return {
    version: CONFIG_VERSION,
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    port: Number.isInteger(config.port) && config.port >= 1024 && config.port <= 65535 ? config.port : BRIDGE_WS_PORT,
    pairingKey: typeof config.pairingKey === "string" ? config.pairingKey : "",
    extensionId: typeof config.extensionId === "string" ? config.extensionId : "",
    permissions: {
      readOnly: true,
      operations: permissions.operations === true,
      terminal: permissions.terminal === true
    },
    limits: {
      ...limits,
      defaultLogLines: Math.min(limits.maxLogLines, Math.max(1, limits.defaultLogLines)),
      defaultLogBytes: Math.min(limits.maxLogBytes, Math.max(1024, limits.defaultLogBytes))
    },
    auditRetentionDays: Math.min(365, Math.max(1, Number(config.auditRetentionDays) || 30)),
    idleTimeoutMinutes: Math.min(1440, Math.max(0, Number(config.idleTimeoutMinutes ?? DEFAULT_LIMITS.idleExitMinutes))),
    logLevel: ["debug", "info", "warn", "error"].includes(config.logLevel) ? config.logLevel : "info"
  };
}
