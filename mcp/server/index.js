// MCP Server 入口：stdio Transport，stdout 只允许 MCP 协议消息，其余全部走 stderr。

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools, TOOL_INVENTORY } from "./register-tools.js";
import { registerResources, RESOURCE_URIS } from "./register-resources.js";
import { registerPrompts, PROMPT_NAMES } from "./register-prompts.js";
import { socketPath as defaultSocketPath } from "../config/paths.js";
import { BridgeClient } from "../client/bridge-client.js";
import { ensureDaemon } from "../daemon/process-manager.js";
import { loadConfig } from "../config/storage.js";
import { permissionSnapshot } from "../security/permissions.js";

export const SERVER_NAME = "rancher-deployment-watch";
export const SERVER_VERSION = "0.1.0";
export const INSTRUCTIONS = [
  "这个 MCP Server 通过本机 Chrome 扩展的 Rancher 登录态访问 Rancher，不需要也不接受 kubeconfig。",
  "先调用 rancher_list_sites 获取 site_id，再调用 rancher_list_clusters 获取 cluster_id；所有工具只接受资源标识，不接受 URL 或 API 路径。",
  "只读工具（查询、日志、Events）默认可用；运维工具与命令执行默认关闭，且每次执行都需要用户在扩展审批页确认。",
  "日志会进入当前 AI 客户端上下文，敏感信息已在扩展侧脱敏；只读取需要的行数。"
].join("\n");

export function stderrLogger(prefix = "rancher-mcp") {
  return (message) => {
    try {
      process.stderr.write(`[${prefix}] ${new Date().toISOString()} ${message}\n`);
    } catch {
      // stderr 不可写时保持静默。
    }
  };
}

export function createServer({ client, config, logger = stderrLogger(), onToolCall = () => {} } = {}) {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} } }
  );
  const context = { client, config, logger, onToolCall, server };
  const registry = registerTools(server, context);
  registerResources(server, context);
  registerPrompts(server);
  return { server, registry, context };
}

export async function serveStdio({
  config = null,
  socketPath = defaultSocketPath(),
  clientName = "rancher-mcp",
  clientVersion = SERVER_VERSION,
  logger = stderrLogger(),
  ensure = ensureDaemon
} = {}) {
  const loaded = config || await loadConfig();
  // Daemon 不在就自动拉起；已在运行则直接复用。
  let daemonInfo = null;
  if (loaded.pairingKey) {
    daemonInfo = await ensure({ socketPath, config: loaded }).catch((error) => {
      logger(`daemon ensure failed: ${error?.message || error}`);
      return null;
    });
  } else {
    logger("没有配对密钥：先执行 rancher-mcp init，再把密钥粘贴到扩展设置页");
  }
  const client = new BridgeClient({
    socketPath,
    pairingKey: loaded.pairingKey || "",
    clientName,
    clientVersion,
    logger
  });
  try {
    await client.connect();
  } catch (error) {
    logger(`bridge connect failed: ${error?.message || error}`);
  }
  client.onEvent((frame) => logger(`bridge event: ${frame.event}`));

  const { server } = createServer({ client, config: loaded, logger });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger(`mcp server ready (tool=${TOOL_INVENTORY.length} resource=${RESOURCE_URIS.length} prompt=${PROMPT_NAMES.length} permission=${JSON.stringify(permissionSnapshot(loaded))})`);

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // 已关闭。
    }
    client.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return { server, client, daemonInfo };
}

export { TOOL_INVENTORY, RESOURCE_URIS, PROMPT_NAMES };
