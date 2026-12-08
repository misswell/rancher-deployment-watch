// 进程管理：按需拉起单例 Daemon、查询状态、主动停止。
// MCP Server 启动时如果发现 Daemon 不在，就自己拉起一个，然后继续。

import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeClient, BridgeError } from "../client/bridge-client.js";
import { pidPath } from "../config/paths.js";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DAEMON_ENTRY = path.resolve(here, "..", "bin", "rancher-mcp.js");

export const START_WAIT_MS = 10000;
export const STOP_WAIT_MS = 5000;

export async function probeDaemon({ socketPath, config = {}, timeoutMs = 3000 } = {}) {
  const client = new BridgeClient({
    socketPath,
    pairingKey: config.pairingKey || "",
    clientName: "rancher-mcp-probe",
    clientVersion: "0.1.0",
    defaultTimeoutMs: timeoutMs
  });
  try {
    await client.connect();
    const result = await client.call("bridge.status", {}, { timeoutMs, retryRead: false });
    return { running: true, status: result, sessionId: client.sessionId };
  } catch (error) {
    return {
      running: false,
      code: error?.code || "BRIDGE_DISCONNECTED",
      message: error?.message || "本地 Bridge Daemon 未运行"
    };
  } finally {
    client.close();
  }
}

export async function readPidFile(file = pidPath()) {
  try {
    const text = await readFile(file, "utf8");
    const pid = Number(text.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function daemonStatus({ socketPath, config = {}, timeoutMs = 3000, pidFile = pidPath() } = {}) {
  const probe = await probeDaemon({ socketPath, config, timeoutMs });
  const pid = await readPidFile(pidFile);
  return {
    ...probe,
    pid,
    pidAlive: processAlive(pid),
    socketPath
  };
}

export function spawnDaemon({
    socketPath,
    logFile = null,
    env = process.env,
    spawnImpl = spawn,
    entry = DAEMON_ENTRY
  } = {}) {
  const args = [entry, "bridge", "run"];
  if (socketPath) args.push("--socket", socketPath);
  if (logFile) args.push("--log", logFile);
  const child = spawnImpl(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: { ...env, RANCHER_MCP_DAEMON: "1" }
  });
  child.unref?.();
  return { pid: child.pid, args };
}

export async function ensureDaemon({
  socketPath,
  config = {},
  logFile = null,
  waitMs = START_WAIT_MS,
  spawnImpl = spawn,
  pollMs = 250,
  env = process.env,
  entry = DAEMON_ENTRY
} = {}) {
  const existing = await probeDaemon({ socketPath, config, timeoutMs: 1500 });
  if (existing.running) {
    return { started: false, status: existing.status, sessionId: existing.sessionId };
  }
  const spawned = spawnDaemon({ socketPath, logFile, spawnImpl, env, entry });
  const deadline = Date.now() + Math.max(1000, waitMs);
  let lastError = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const probe = await probeDaemon({ socketPath, config, timeoutMs: 1000 });
    if (probe.running) {
      return { started: true, pid: spawned.pid, status: probe.status, sessionId: probe.sessionId };
    }
    lastError = probe;
  }
  throw new BridgeError(
    "BRIDGE_DISCONNECTED",
    `本地 Bridge Daemon 启动超时（${Math.round(waitMs / 1000)} 秒）。请手动执行 rancher-mcp bridge start 查看日志`
  );
}

export async function stopDaemon({ socketPath, config = {}, waitMs = STOP_WAIT_MS, pidFile = pidPath() } = {}) {
  const pid = await readPidFile(pidFile);
  const probe = await probeDaemon({ socketPath, config, timeoutMs: 1000 });
  if (!probe.running && !processAlive(pid)) {
    return { stopped: false, reason: "not-running" };
  }
  const targetPid = pid || probe.status?.pid;
  if (!targetPid) {
    return { stopped: false, reason: "unknown-pid" };
  }
  try {
    process.kill(targetPid, "SIGTERM");
  } catch (error) {
    return { stopped: false, reason: error?.code || "signal-failed" };
  }
  const deadline = Date.now() + Math.max(1000, waitMs);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (!processAlive(targetPid)) {
      return { stopped: true, pid: targetPid };
    }
  }
  try {
    process.kill(targetPid, "SIGKILL");
  } catch {
    // 进程已经退出。
  }
  return { stopped: true, pid: targetPid, forced: true };
}

export async function logTail(logFile, lines = 40) {
  try {
    const info = await stat(logFile);
    const text = await readFile(logFile, "utf8");
    const tail = text.split("\n").filter(Boolean).slice(-Math.max(1, lines));
    return { exists: true, size: info.size, lines: tail };
  } catch {
    return { exists: false, size: 0, lines: [] };
  }
}
