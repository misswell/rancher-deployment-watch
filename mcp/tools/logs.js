// 日志工具：默认 200 行、上限 2000 行、默认 256 KiB。日志会交给当前 AI 客户端，工具描述里必须写清楚。

import {
  strictObject,
  SiteId,
  ClusterId,
  Namespace,
  PodName,
  ContainerName,
  TailLines,
  LimitBytes,
  z
} from "../security/validation.js";

const LOG_NOTICE = "返回的日志会进入当前 AI 客户端的上下文，敏感信息已在扩展侧做脱敏，但仍建议只读取需要的行数。";

export function registerLogTools(tool) {
  const base = {
    site_id: SiteId,
    cluster_id: ClusterId,
    namespace: Namespace,
    pod: PodName,
    tail_lines: TailLines,
    timestamps: z.boolean().default(true),
    since_seconds: z.number().int().min(1).max(86400).optional(),
    limit_bytes: LimitBytes
  };

  tool({
    name: "rancher_get_pod_logs",
    title: "读取 Pod 日志",
    description: `读取 Pod 日志（默认最近 200 行，最多 2000 行，默认 256 KiB，超出会截断并标记 truncated）。${LOG_NOTICE}只读。`,
    inputSchema: strictObject({ ...base, container: ContainerName.optional(), previous: z.boolean().default(false) }),
    method: "logs.pod",
    outputDescription: "logs、lines、bytes、truncated、redacted[]、empty"
  });

  tool({
    name: "rancher_get_container_logs",
    title: "读取指定容器日志",
    description: `读取多容器 Pod 中某个容器的日志。container 必填。${LOG_NOTICE}只读。`,
    inputSchema: strictObject({ ...base, container: ContainerName }),
    method: "logs.container",
    outputDescription: "logs、container、truncated、redacted[]"
  });

  tool({
    name: "rancher_get_previous_logs",
    title: "读取上一次容器日志",
    description: `读取容器崩溃前的上一次日志（previous=true），用于 CrashLoopBackOff 诊断。没有历史时返回 empty=true 与提示。${LOG_NOTICE}只读。`,
    inputSchema: strictObject({ ...base, container: ContainerName.optional() }),
    method: "logs.previous",
    outputDescription: "logs、previous=true、empty、hint"
  });

  tool({
    name: "rancher_get_recent_errors",
    title: "提取最近错误日志",
    description: `在一次调用里同时读取当前与上一次日志并挑出错误行（error/exception/timeout/OOM 等），附行号。${LOG_NOTICE}只读。`,
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace,
      pod: PodName,
      container: ContainerName.optional(),
      tail_lines: TailLines,
      since_seconds: z.number().int().min(1).max(86400).default(600),
      include_previous: z.boolean().default(true),
      limit_bytes: LimitBytes
    }),
    method: "logs.recentErrors",
    outputDescription: "error_lines[]：line、rule、text；evidence[]（当前与上次日志的统计）"
  });
}
