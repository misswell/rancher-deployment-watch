#!/usr/bin/env node
// rancher-mcp 命令行：init / bridge / token / mcp / config / doctor。
// 所有人类可读输出走 stdout，日志与诊断细节走 stderr，避免污染 MCP 的 stdio 协议。

import { loadConfig, initConfig, rotatePairingKey, revokePairingKey, setPermissions, exportConfig, describePermissions } from "../config/storage.js";
import { socketPath as defaultSocketPath, configPath, auditPath, logPath, configDir } from "../config/paths.js";
import { BridgeDaemon, DAEMON_VERSION } from "../daemon/index.js";
import { daemonStatus, stopDaemon, ensureDaemon, logTail } from "../daemon/process-manager.js";
import { BridgeClient } from "../client/bridge-client.js";
import { serveStdio, SERVER_VERSION, stderrLogger, TOOL_INVENTORY } from "../server/index.js";
import { TOOL_INVENTORY as TOOLS } from "../server/register-tools.js";
import { permissionSnapshot } from "../security/permissions.js";
import { AuditLog } from "../security/audit.js";

const HELP = `rancher-mcp ${SERVER_VERSION} — Rancher Deployment Watch 的 MCP Server 与本地 Bridge

用法：
  rancher-mcp init [--extension-id <id>]        生成配对密钥（已存在时打印现有密钥）
  rancher-mcp bridge start                      启动本地 Bridge Daemon
  rancher-mcp bridge stop                       停止本地 Bridge Daemon
  rancher-mcp bridge status                     查看 Daemon / 扩展 / MCP 客户端状态
  rancher-mcp bridge logs [--lines N]           查看 Daemon 日志尾部
  rancher-mcp token rotate                      轮换配对密钥（需要同步更新扩展设置页）
  rancher-mcp token revoke                      撤销配对密钥
  rancher-mcp mcp [--client <name>]             以 stdio 方式启动 MCP Server（AI 客户端入口）
  rancher-mcp config --show                     查看配置（不含配对密钥）
  rancher-mcp config --allow-operations         打开运维操作权限
  rancher-mcp config --deny-operations          关闭运维操作权限
  rancher-mcp config --allow-terminal           打开 Terminal Exec 权限
  rancher-mcp config --deny-terminal            关闭 Terminal Exec 权限
  rancher-mcp doctor                            自检：配置权限、Socket、Daemon、扩展连接
  rancher-mcp tools                             列出工具清单
  rancher-mcp --version | --help
`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[index + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function out(text = "") {
  process.stdout.write(`${text}\n`);
}

function log(message) {
  process.stderr.write(`[rancher-mcp] ${message}\n`);
}

async function commandInit(flags) {
  const result = await initConfig({ extensionId: flags["extension-id"] || "" });
  out("Rancher Deployment Watch MCP 初始化");
  out("");
  out(`配置文件：${configPath()}`);
  out(`配对密钥：${result.pairingKey}`);
  out("");
  out(result.created ? "已生成新的配对密钥。" : "已存在配对密钥，重新显示供粘贴；如需更换执行 rancher-mcp token rotate。");
  out("");
  out("下一步：");
  out("1. 打开 Chrome 扩展 Rancher Deployment Watch 的「设置 → MCP 设置」。");
  out("2. 粘贴上面的配对密钥，勾选「启用 MCP」。");
  out("3. 首次启用时允许扩展访问 http://127.0.0.1/*。");
  out("4. 执行 rancher-mcp bridge start，然后配置 AI 客户端：");
  out(`   command: ${process.execPath}`);
  out(`   args: ["${process.argv[1]}", "mcp"]`);
  return 0;
}

async function commandBridge(action, flags) {
  const config = await loadConfig();
  const socket = flags.socket || defaultSocketPath();
  if (action === "start") {
    const result = await ensureDaemon({ socketPath: socket, config, logFile: logPath() });
    if (!result.started) {
      out("Bridge Daemon 已在运行。");
    } else {
      out(`Bridge Daemon 已启动（pid ${result.pid}）。`);
    }
    const status = await daemonStatus({ socketPath: socket, config });
    out(`WebSocket：ws://127.0.0.1:${config.port || 17381}/bridge`);
    out(`Socket：${socket}`);
    out(`扩展连接：${status.status?.websocket?.extensionConnected ? "已连接" : "未连接"}`);
    out(`MCP 客户端：${status.status?.ipc?.clients ?? 0}`);
    return 0;
  }
  if (action === "stop") {
    const result = await stopDaemon({ socketPath: socket, config });
    out(result.stopped ? `Bridge Daemon 已停止${result.forced ? "（强制）" : ""}。` : `Bridge Daemon 未运行（${result.reason || "unknown"}）。`);
    return 0;
  }
  if (action === "status") {
    const status = await daemonStatus({ socketPath: socket, config });
    if (!status.running) {
      out("Bridge Daemon 未运行。");
      out(`Socket：${socket}`);
      if (status.pid) out(`pid 文件记录：${status.pid}（进程${status.pidAlive ? "仍在" : "已退出"}）`);
      return 0;
    }
    const info = status.status || {};
    out("Bridge Daemon 运行中");
    out(`  pid：${info.pid}`);
    out(`  版本：${info.version} 协议：${info.methods} 个方法`);
    out(`  WebSocket：ws://${info.websocket?.host}:${info.websocket?.port}/bridge`);
    out(`  扩展连接：${info.websocket?.extensionConnected ? "已连接" : "未连接"}`);
    out(`  MCP 客户端：${info.ipc?.clients ?? 0}`);
    out(`  已配对：${info.paired ? "是" : "否"}  扩展 ID：${info.extensionId || "未记录"}`);
    out(`  权限：${describePermissions(info.permissions || {})}`);
    return 0;
  }
  if (action === "logs") {
    const tail = await logTail(logPath(), Number(flags.lines) || 40);
    if (!tail.exists) {
      out(`日志文件还不存在：${logPath()}`);
      return 0;
    }
    out(`日志：${logPath()}（${tail.size} 字节）`);
    for (const line of tail.lines) out(line);
    return 0;
  }
  if (action === "run") {
    // 内部命令：前台运行 Daemon（供 MCP Server 自动拉起时使用）。
    let logger = stderrLogger("bridge");
    if (typeof flags.log === "string" && flags.log) {
      const { createWriteStream } = await import("node:fs");
      const { mkdir } = await import("node:fs/promises");
      const path = await import("node:path");
      await mkdir(path.dirname(flags.log), { recursive: true, mode: 0o700 }).catch(() => {});
      const stream = createWriteStream(flags.log, { flags: "a", mode: 0o600 });
      logger = (message) => {
        try { stream.write(`[bridge] ${new Date().toISOString()} ${message}\n`); } catch { /* 忽略 */ }
      };
    }
    const daemon = new BridgeDaemon({
      config,
      socketPath: flags.socket || defaultSocketPath(),
      logger,
      configFile: configPath()
    });
    await daemon.start();
    const shutdown = async () => {
      await daemon.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    out(`Bridge Daemon 前台运行中（pid ${process.pid}）`);
    // 保持进程存活。
    setInterval(() => {}, 1 << 30);
    return 0;
  }
  out(`未知的 bridge 子命令：${action || "(空)"}`);
  return 1;
}

async function commandToken(action) {
  if (action === "rotate") {
    const { pairingKey } = await rotatePairingKey();
    out("配对密钥已轮换，请立刻更新扩展设置页：");
    out(pairingKey);
    out("");
    out("旧密钥立即失效；如果扩展还在用旧密钥，会显示 BRIDGE_UNPAIRED。");
    return 0;
  }
  if (action === "revoke") {
    await revokePairingKey();
    out("配对密钥已撤销。扩展侧需要重新 init 并粘贴新密钥。");
    return 0;
  }
  out(`未知的 token 子命令：${action || "(空)"}`);
  return 1;
}

async function commandConfig(flags) {
  const config = await loadConfig();
  if (flags["allow-operations"]) await setPermissions({ operations: true });
  if (flags["deny-operations"]) await setPermissions({ operations: false });
  if (flags["allow-terminal"]) await setPermissions({ terminal: true });
  if (flags["deny-terminal"]) await setPermissions({ terminal: false });
  if (flags["idle-minutes"]) {
    const { saveConfig } = await import("../config/storage.js");
    await saveConfig({ ...config, idleTimeoutMinutes: Number(flags["idle-minutes"]) });
  }
  if (flags["audit-retention-days"]) {
    const { saveConfig } = await import("../config/storage.js");
    await saveConfig({ ...config, auditRetentionDays: Number(flags["audit-retention-days"]) });
  }
  const current = await loadConfig();
  out("当前配置（配对密钥不显示）：");
  out(JSON.stringify(exportConfig(current), null, 2));
  out(`权限：${describePermissions(permissionSnapshot(current))}`);
  out(`配置文件：${configPath()}`);
  return 0;
}

async function commandStatus() {
  const config = await loadConfig();
  const status = await daemonStatus({ socketPath: defaultSocketPath(), config });
  out(JSON.stringify({
    daemon: status.running ? status.status : { running: false, code: status.code, message: status.message },
    permissions: permissionSnapshot(config),
    tools: TOOLS.length,
    config: configPath()
  }, null, 2));
  return 0;
}

async function commandMcp(flags) {
  const clientName = flags.client || "rancher-mcp";
  await serveStdio({ clientName });
  return 0;
}

async function commandDoctor(flags) {
  const config = await loadConfig();
  const socket = flags.socket || defaultSocketPath();
  const lines = [];
  lines.push(`配置文件：${configPath()}（${config.__exists ? "存在" : "不存在"}）`);
  lines.push(`配置目录：${configDir()}`);
  lines.push(`审计文件：${auditPath()}`);
  lines.push(`Daemon 日志：${logPath()}`);
  lines.push(`Socket：${socket}`);
  lines.push(`配对密钥：${config.pairingKey ? "已生成" : "缺失，请执行 rancher-mcp init"}`);
  lines.push(`权限：${describePermissions(permissionSnapshot(config))}`);
  const status = await daemonStatus({ socketPath: socket, config });
  lines.push(`Daemon：${status.running ? `运行中（pid ${status.status?.pid}）` : "未运行"}`);
  if (status.running) {
    lines.push(`扩展连接：${status.status?.websocket?.extensionConnected ? "已连接" : "未连接"}`);
    lines.push(`MCP 客户端：${status.status?.ipc?.clients ?? 0}`);
  }
  try {
    const { chmod, stat } = await import("node:fs/promises");
    const info = await stat(configPath());
    lines.push(`配置文件权限：${(info.mode & 0o777).toString(8)}`);
    const audit = new AuditLog({ file: auditPath(), retentionDays: config.auditRetentionDays });
    const summary = await audit.summary();
    lines.push(`审计记录：${summary.total} 条（最近 ${summary.last_at || "无"}）`);
  } catch (error) {
    lines.push(`文件检查失败：${error?.message || error}`);
  }
  out(lines.join("\n"));
  if (!config.pairingKey) return 1;
  return 0;
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const command = positional[0];
  if (flags.version) {
    out(`rancher-mcp ${SERVER_VERSION}（daemon ${DAEMON_VERSION}，协议 1，工具 ${TOOL_INVENTORY.length} 个）`);
    return 0;
  }
  if (!command || flags.help || command === "help") {
    out(HELP);
    return 0;
  }
  if (command === "init") return commandInit(flags);
  if (command === "bridge") return commandBridge(positional[1], flags);
  if (command === "token") return commandToken(positional[1]);
  if (command === "mcp") return commandMcp(flags);
  if (command === "config") return commandConfig(flags);
  if (command === "status") return commandStatus();
  if (command === "doctor") return commandDoctor(flags);
  if (command === "tools") {
    out(TOOL_INVENTORY.join("\n"));
    return 0;
  }
  out(`未知命令：${command}`);
  out(HELP);
  return 1;
}

main(process.argv.slice(2)).then((code) => {
  if (code && Number.isInteger(code)) process.exitCode = code;
}).catch((error) => {
  log(`错误：${error?.message || error}`);
  if (error?.code) log(`错误码：${error.code}`);
  process.exitCode = 1;
});
