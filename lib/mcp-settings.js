// MCP 设置：存在 chrome.storage.local 的 settings.mcp 下。
// 配对密钥不在这里——它单独存放在 MCP_PAIRING_KEY 键，导出配置时会自动跳过。

export const MCP_SETTINGS_KEY = "mcp";
export const MCP_PAIRING_STORAGE_KEY = "mcpPairing";
export const MCP_PERMISSION_LEVELS = ["readOnly", "operations", "terminal"];

export const MCP_DEFAULT_SETTINGS = {
  enabled: false,
  port: 17381,
  bridgeUrl: "ws://127.0.0.1:17381/bridge",
  permissions: {
    readOnly: true,
    operations: false,
    terminal: false
  },
  allowedSites: [],
  approvalTimeoutSeconds: 120,
  execDefaultTimeoutSeconds: 15,
  openConsoleOnOperation: true,
  idleTimeoutMinutes: 30
};

function toBoolean(value, fallback) {
  return typeof value === "boolean" ? value : fallback;
}

function toPort(value, fallback) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1024 || numeric > 65535) return fallback;
  return numeric;
}

export function mcpSettingsFromSettings(settings = {}) {
  const raw = settings?.mcp && typeof settings.mcp === "object" ? settings.mcp : {};
  const permissionsRaw = raw.permissions && typeof raw.permissions === "object" ? raw.permissions : {};
  const permissions = {
    readOnly: true,
    operations: toBoolean(permissionsRaw.operations, MCP_DEFAULT_SETTINGS.permissions.operations),
    terminal: toBoolean(permissionsRaw.terminal, MCP_DEFAULT_SETTINGS.permissions.terminal)
  };
  const port = toPort(raw.port, MCP_DEFAULT_SETTINGS.port);
  return {
    enabled: toBoolean(raw.enabled, MCP_DEFAULT_SETTINGS.enabled),
    port,
    bridgeUrl: typeof raw.bridgeUrl === "string" && raw.bridgeUrl.startsWith("ws://127.0.0.1")
      ? raw.bridgeUrl
      : `ws://127.0.0.1:${port}/bridge`,
    permissions,
    allowedSites: Array.isArray(raw.allowedSites)
      ? raw.allowedSites.filter((item) => typeof item === "string" && item.length > 0).slice(0, 50)
      : [],
    approvalTimeoutSeconds: Number.isInteger(raw.approvalTimeoutSeconds)
      ? Math.min(600, Math.max(30, raw.approvalTimeoutSeconds))
      : MCP_DEFAULT_SETTINGS.approvalTimeoutSeconds,
    execDefaultTimeoutSeconds: Number.isInteger(raw.execDefaultTimeoutSeconds)
      ? Math.min(60, Math.max(1, raw.execDefaultTimeoutSeconds))
      : MCP_DEFAULT_SETTINGS.execDefaultTimeoutSeconds,
    openConsoleOnOperation: toBoolean(raw.openConsoleOnOperation, MCP_DEFAULT_SETTINGS.openConsoleOnOperation),
    idleTimeoutMinutes: Number.isInteger(raw.idleTimeoutMinutes)
      ? Math.min(1440, Math.max(1, raw.idleTimeoutMinutes))
      : MCP_DEFAULT_SETTINGS.idleTimeoutMinutes
  };
}

export function settingsWithMcp(settings = {}, patch = {}) {
  const current = mcpSettingsFromSettings(settings);
  const merged = { ...current, ...patch };
  if (patch.permissions) {
    merged.permissions = { ...current.permissions, ...patch.permissions };
  }
  const normalized = mcpSettingsFromSettings({ mcp: merged });
  return { ...settings, mcp: normalized };
}

export function mcpPermissionEnabled(settings = {}, level) {
  const mcp = mcpSettingsFromSettings(settings);
  if (level === "read") return true;
  if (level === "operations") return mcp.permissions.operations;
  if (level === "terminal") return mcp.permissions.terminal;
  return false;
}

export function mcpPermissionSummary(settings = {}) {
  const mcp = mcpSettingsFromSettings(settings);
  return {
    readOnly: true,
    operations: mcp.permissions.operations,
    terminal: mcp.permissions.terminal,
    enabled: mcp.enabled
  };
}

export function mcpStatusBadge({ connected, clients = 0, sites = 0, daemonVersion = "" }) {
  return {
    connected: Boolean(connected),
    label: connected ? "已连接" : "未连接",
    clients,
    sites,
    daemonVersion
  };
}
