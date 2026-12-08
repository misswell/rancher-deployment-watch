// 工具参数校验：zod 严格模式 + 不允许未定义字段 + 拒绝任意 URL / API 路径。
// 校验通过后统一转成 Bridge 的 camelCase 参数，再交给共享协议做最终白名单检查。

import { z } from "zod";
import { validateParams } from "../shared/bridge-protocol.js";

export const RESOURCE_KINDS = [
  "Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob",
  "Pod", "Service", "Ingress", "Endpoints", "Node", "Namespace", "ConfigMap"
];

export const CONSOLE_KINDS = ["Cluster", "Namespace", "Deployment", "Pod", "Service"];
export const WORKLOAD_KINDS = ["deployment", "statefulset", "daemonset", "job", "cronjob"];
export const OPERATION_KINDS = ["restart", "scale", "image", "pause", "resume", "deletePod"];

const unsafe = /(:\/\/|\/\/|\\|(^|\/)\.\.(\/|$)|\/api\/|\/apis\/|[\u0000-\u001f\u007f])/;

export function safeIdentifier(description, { max = 253 } = {}) {
  return z
    .string()
    .min(1, `${description}不能为空`)
    .max(max, `${description}过长`)
    .refine((value) => !unsafe.test(value), {
      message: `${description}只接受资源标识，不接受 URL 或 API 路径`
    });
}

export const SiteId = safeIdentifier("site_id", { max: 128 });
export const ClusterId = safeIdentifier("cluster_id", { max: 128 });
export const Namespace = safeIdentifier("namespace", { max: 191 });
export const ResourceName = safeIdentifier("resource_name", { max: 253 });
export const PodName = safeIdentifier("pod", { max: 253 });
export const ContainerName = safeIdentifier("container", { max: 253 });
export const KindEnum = z.enum(RESOURCE_KINDS);
export const WorkloadKindEnum = z.enum(WORKLOAD_KINDS);
export const ConsoleKindEnum = z.enum(CONSOLE_KINDS);
export const OperationEnum = z.enum(OPERATION_KINDS);

export const Pagination = {
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).max(1000000).default(0)
};

export const TailLines = z.number().int().min(1).max(2000).default(200);
export const LimitBytes = z.number().int().min(1024).max(2097152).default(262144);
export const LabelSelector = z.string().min(1).max(1024).optional();
export const CommandArray = z
  .array(z.string().min(1).max(512))
  .min(1)
  .max(24);

export function snakeToCamel(key) {
  return key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
}

export function camelToSnake(key) {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

// 工具参数 → Bridge 参数。只做键名转换，不做值改写；随后仍由共享协议校验。
export function toBridgeParams(method, args = {}) {
  const converted = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    converted[snakeToCamel(key)] = value;
  }
  const result = validateParams(method, converted);
  if (!result.ok) {
    const error = new Error(result.error.message);
    error.code = result.error.code;
    throw error;
  }
  return result.params;
}

export const strictObject = (shape) => z.object(shape).strict();

export function formatZodError(error) {
  if (!error?.issues?.length) return error?.message || "参数校验失败";
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("；");
}

// 工具调用的通用入口：校验 zod schema，再转成 Bridge 参数。
export function parseToolArgs(schema, args) {
  const parsed = schema.safeParse(args ?? {});
  if (!parsed.success) {
    const error = new Error(formatZodError(parsed.error));
    error.code = "INVALID_ARGUMENT";
    error.issues = parsed.error.issues;
    throw error;
  }
  return parsed.data;
}

export { z };
