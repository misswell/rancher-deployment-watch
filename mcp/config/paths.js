// 本地路径：配置文件、配对密钥、审计、Socket 一律落在当前系统用户目录下，
// 目录 0700、文件 0600，避免同机制下其他账号读到配对密钥。

import os from "node:os";
import path from "node:path";
import { mkdir, chmod, readFile, writeFile, rename } from "node:fs/promises";

export const APP_DIR_NAME = "rancher-mcp";
export const CONFIG_FILE_NAME = "config.json";
export const AUDIT_FILE_NAME = "audit.jsonl";
export const LOG_FILE_NAME = "bridge.log";
export const PID_FILE_NAME = "bridge.pid";
export const LOCK_FILE_NAME = "bridge.lock";

export function homeDir({ env = process.env } = {}) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function configDir({ platform = process.platform, env = process.env, home = homeDir({ env }) } = {}) {
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, APP_DIR_NAME);
  }
  if (platform === "darwin") {
    return path.join(home, "Library", "Application Support", APP_DIR_NAME);
  }
  const xdg = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(xdg, APP_DIR_NAME);
}

export function configPath(options = {}) {
  return path.join(configDir(options), CONFIG_FILE_NAME);
}

export function auditPath(options = {}) {
  return path.join(configDir(options), AUDIT_FILE_NAME);
}

export function logPath(options = {}) {
  return path.join(configDir(options), LOG_FILE_NAME);
}

export function pidPath(options = {}) {
  return path.join(configDir(options), PID_FILE_NAME);
}

export function lockPath(options = {}) {
  return path.join(configDir(options), LOCK_FILE_NAME);
}

// macOS/Linux 用 Unix Domain Socket；Windows 用命名管道。
export function socketPath({ platform = process.platform, env = process.env, home = homeDir({ env }) } = {}) {
  if (platform === "win32") {
    const user = (env.USERNAME || "user").replace(/[^\w.-]/g, "_");
    return `\\\\.\\pipe\\rancher-mcp-bridge-${user}`;
  }
  if (platform === "linux" && env.XDG_RUNTIME_DIR) {
    return path.join(env.XDG_RUNTIME_DIR, `${APP_DIR_NAME}-bridge.sock`);
  }
  const candidate = path.join(configDir({ platform, env, home }), "bridge.sock");
  // macOS/Linux 的 Unix Domain Socket 路径上限约 104 字节：过长时退回 /tmp 下的短路径。
  if (candidate.length > 100) {
    let uid = "user";
    try { uid = String(os.userInfo().uid); } catch { /* 取不到 uid 时用固定名 */ }
    return path.join(os.tmpdir(), `${APP_DIR_NAME}-${uid}`, "bridge.sock");
  }
  return candidate;
}

export function socketDir(socketFile) {
  return path.dirname(socketFile);
}

export async function ensureSecureDir(dir, { mode = 0o700 } = {}) {
  await mkdir(dir, { recursive: true, mode });
  try {
    await chmod(dir, mode);
  } catch {
    // Windows 不支持 POSIX 权限位，忽略。
  }
  return dir;
}

export async function writeSecureFile(file, content, { mode = 0o600 } = {}) {
  await ensureSecureDir(path.dirname(file));
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, content, { encoding: "utf8", mode });
  await rename(temporary, file);
  try {
    await chmod(file, mode);
  } catch {
    // Windows 下忽略。
  }
  return file;
}

export async function readJsonFile(file, fallback = null) {
  try {
    const text = await readFile(file, "utf8");
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
