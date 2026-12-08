// 权限分层：Read Only 默认开启，Operations 与 Terminal 默认关闭。
// 这是 Daemon 侧的第二次准入检查——扩展侧还有一次，两层都不相信 AI 的自述。

import { permissionForMethod } from "../shared/bridge-protocol.js";
import { DEFAULT_PERMISSIONS } from "../config/defaults.js";

export class PermissionError extends Error {
  constructor(message, { level = "", method = "" } = {}) {
    super(message);
    this.name = "PermissionError";
    this.code = "PERMISSION_DENIED";
    this.level = level;
    this.method = method;
  }
}

export function permissionsFromConfig(config = {}) {
  return { readOnly: true, ...DEFAULT_PERMISSIONS, ...(config.permissions || {}), readOnly: true };
}

export function assertPermission(method, config = {}) {
  const level = permissionForMethod(method);
  if (!level || level === "read") return true;
  const permissions = permissionsFromConfig(config);
  if (level === "operations" && permissions.operations) return true;
  if (level === "terminal" && permissions.terminal) return true;
  throw new PermissionError(
    level === "terminal"
      ? `方法 ${method} 需要 Terminal Exec 权限，当前配置为关闭`
      : `方法 ${method} 需要运维操作权限，当前配置为关闭`,
    { level, method }
  );
}

export function permissionSnapshot(config = {}) {
  const permissions = permissionsFromConfig(config);
  return {
    readOnly: true,
    operations: Boolean(permissions.operations),
    terminal: Boolean(permissions.terminal)
  };
}

export function describePermissionError(error) {
  if (!(error instanceof PermissionError)) return error?.message || "";
  return `${error.message}。在扩展设置页或 rancher-mcp config --allow-${error.level} 打开后再试。`;
}
