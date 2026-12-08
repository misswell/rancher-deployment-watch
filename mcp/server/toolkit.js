// 工具注册的小工具：统一参数校验、权限预检、错误码转成 AI 能读懂的文案。

import { z } from "zod";
import { toBridgeParams, strictObject } from "../security/validation.js";
import { assertPermission, PermissionError } from "../security/permissions.js";
import { isMutatingMethod } from "../shared/bridge-protocol.js";

export const DISCONNECT_HINT = [
  "本地 Bridge 没有连上 Rancher 扩展。请依次确认：",
  "1. Chrome 已启动，Rancher Deployment Watch 扩展已启用；",
  "2. 扩展设置里「启用 MCP」已打开，并粘贴了 rancher-mcp init 生成的配对密钥；",
  "3. 扩展已获得 http://127.0.0.1/* 的本地连接权限；",
  "4. 本机已执行 rancher-mcp bridge start。"
].join("\n");

export const UNPAIRED_HINT = "本机还没有可用的配对密钥：执行 rancher-mcp init，把输出的密钥粘贴到扩展的 MCP 设置页。";

export class ToolCallError extends Error {
  constructor(code, message, hint = "") {
    super(hint ? `${code}: ${message}\n${hint}` : `${code}: ${message}`);
    this.name = "ToolCallError";
    this.code = code;
    this.hint = hint;
  }
}

export function errorText(error) {
  const code = error?.code || "UPSTREAM_ERROR";
  const message = error?.message || "工具执行失败";
  if (code === "BRIDGE_DISCONNECTED") return [`${code}: ${message}`, DISCONNECT_HINT].join("\n");
  if (code === "BRIDGE_UNPAIRED") return [`${code}: ${message}`, UNPAIRED_HINT].join("\n");
  if (code === "PERMISSION_DENIED") return `${code}: ${message}`;
  return `${code}: ${message}`;
}

export function jsonResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload ?? null, null, 2) }]
  };
}

export function createToolkit({ server, client, config, logger = () => {}, onToolCall = () => {} }) {
  const registry = [];

  function tool(definition) {
    const {
      name,
      title,
      description,
      inputSchema = {},
      method,
      outputDescription = "",
      mapArgs = (args) => args
    } = definition;
    const mutating = isMutatingMethod(method);
    const shape = typeof inputSchema === "object" && inputSchema !== null && typeof inputSchema.safeParse === "function"
      ? inputSchema
      : strictObject(inputSchema);
    registry.push({ name, method, mutating });

    server.registerTool(
      name,
      {
        title,
        description: outputDescription ? `${description}\n\n返回：${outputDescription}` : description,
        inputSchema: shape,
        annotations: {
          title,
          readOnlyHint: !mutating,
          destructiveHint: Boolean(definition.destructive),
          idempotentHint: !mutating || Boolean(definition.idempotent),
          openWorldHint: true
        }
      },
      async (args) => {
        try {
          assertPermission(method, config);
          const params = toBridgeParams(method, mapArgs(args || {}));
          onToolCall({ name, method, params });
          const result = await client.call(method, params, { timeoutMs: definition.timeoutMs });
          return jsonResult(result);
        } catch (error) {
          if (error instanceof PermissionError) {
            throw new Error(errorText(error));
          }
          throw new Error(errorText(error));
        }
      }
    );
    return name;
  }

  return { tool, registry, call: (method, params, options) => client.call(method, params, options) };
}

export { z };
