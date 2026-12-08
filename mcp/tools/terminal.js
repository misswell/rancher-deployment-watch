// 命令执行与交互式终端：默认关闭，每次执行都要在扩展审批页确认。
// 只接受 argv 数组，不接受 shell 字符串，禁止交互式 Shell 与解释器。

import {
  strictObject,
  SiteId,
  ClusterId,
  Namespace,
  PodName,
  ContainerName,
  CommandArray,
  z
} from "../security/validation.js";
import { assertPermission } from "../security/permissions.js";
import { errorText, jsonResult } from "../server/toolkit.js";

const podTarget = {
  site_id: SiteId,
  cluster_id: ClusterId,
  namespace: Namespace,
  pod: PodName,
  container: ContainerName.optional()
};

export function registerTerminalTools(tool, { client, config, server }) {
  tool({
    name: "rancher_exec_command",
    title: "在容器内执行诊断命令",
    description: [
      "在 Pod 容器内执行一条非交互式命令，command 必须是 argv 数组，例如 [\"df\",\"-h\"]。",
      "只允许诊断命令白名单（ls/df/free/top/ps/grep/netstat/curl 等），禁止 sh、bash 等 Shell 与解释器，禁止 sh -c 形式。",
      "默认关闭，每次执行都需要用户在扩展审批页确认；有超时与输出大小限制。"
    ].join(""),
    inputSchema: strictObject({
      ...podTarget,
      command: CommandArray.describe("命令数组，不接受 shell 字符串"),
      timeout_seconds: z.number().int().min(1).max(60).default(15)
    }),
    method: "exec.command",
    destructive: true,
    outputDescription: "stdout、stderr、exit_code、timed_out、truncated、redacted[]"
  });

  tool({
    name: "rancher_exec_capabilities",
    title: "查询 Exec 能力",
    description: "返回当前扩展支持的 Exec 传输方式、子协议与受限命令白名单。只读。",
    inputSchema: strictObject({ ...podTarget }),
    method: "exec.capabilities",
    outputDescription: "transport、subprotocols、restricted_mode"
  });

  tool({
    name: "rancher_terminal_start",
    title: "打开交互式终端",
    description: "在 Pod 容器内打开交互式 TTY 终端。需要 Terminal Exec 权限与审批；浏览器 WebSocket 无法升级时返回 UNSUPPORTED_FEATURE。P4 能力，不作为第一版发布阻塞项。",
    inputSchema: strictObject({
      ...podTarget,
      command: CommandArray,
      cols: z.number().int().min(1).max(500).default(80),
      rows: z.number().int().min(1).max(200).default(24)
    }),
    method: "terminal.start",
    destructive: true,
    outputDescription: "terminal_id、protocol、cols、rows"
  });

  tool({
    name: "rancher_terminal_write",
    title: "向终端写入",
    description: "向已打开的终端写入内容（自动把 \\n 转成 \\r）。单次最多 4096 字节。",
    inputSchema: strictObject({
      terminal_id: z.string().min(1).max(96),
      data: z.string().min(0).max(4096)
    }),
    method: "terminal.write",
    destructive: true,
    outputDescription: "ok"
  });

  tool({
    name: "rancher_terminal_read",
    title: "读取终端输出",
    description: "读取终端缓冲输出（stdout/stderr/status），返回 closed、exit_code 与丢弃块数。",
    inputSchema: strictObject({
      terminal_id: z.string().min(1).max(96),
      max_bytes: z.number().int().min(1024).max(262144).default(65536)
    }),
    method: "terminal.read",
    outputDescription: "chunks[]、closed、exit_code、dropped"
  });

  tool({
    name: "rancher_terminal_resize",
    title: "调整终端窗口大小",
    description: "发送 TTY resize 帧。",
    inputSchema: strictObject({
      terminal_id: z.string().min(1).max(96),
      cols: z.number().int().min(1).max(500),
      rows: z.number().int().min(1).max(200)
    }),
    method: "terminal.resize",
    outputDescription: "cols、rows"
  });

  tool({
    name: "rancher_terminal_close",
    title: "关闭终端",
    description: "关闭并释放终端连接。",
    inputSchema: strictObject({ terminal_id: z.string().min(1).max(96) }),
    method: "terminal.close",
    outputDescription: "closed"
  });

  // 桥状态：确认 Daemon、扩展、审批队列与终端数量。
  server.registerTool(
    "rancher_bridge_status",
    {
      title: "Bridge 状态",
      description: "返回扩展侧 Bridge 状态：协议版本、已注册方法数、站点数、权限、待审批操作与活动终端。只读。",
      inputSchema: strictObject({}),
      annotations: {
        title: "Bridge 状态",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => {
      try {
        assertPermission("bridge.status", config);
        const result = await client.call("bridge.status", {});
        return jsonResult(result);
      } catch (error) {
        throw new Error(errorText(error));
      }
    }
  );
}
