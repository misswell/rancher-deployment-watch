// 运维操作工具：默认关闭，必须在扩展审批页确认后才执行。
// 一次工具调用 = 预览 + 等待审批 + 重新校验 resourceVersion + 执行。

import {
  strictObject,
  SiteId,
  ClusterId,
  Namespace,
  ResourceName,
  PodName,
  ContainerName,
  OperationEnum,
  toBridgeParams,
  z
} from "../security/validation.js";
import { assertPermission, PermissionError } from "../security/permissions.js";
import { errorText, jsonResult } from "../server/toolkit.js";

export const APPROVAL_WAIT_TIMEOUT_MS = 150000;

export const OPERATION_RISK_LABELS = {
  restart: "中风险：触发一次滚动更新，期间可能短暂不可用",
  scale: "中风险：改变副本数会影响容量与资源占用",
  image: "高风险：更换镜像会发布新版本",
  pause: "低风险：暂停后续发布",
  resume: "低风险：恢复发布",
  deletePod: "高风险：Pod 会被删除并由控制器重建"
};

export async function runOperation({ client, config, operation, params }) {
  assertPermission("operation.preview", config);
  // 工具参数是 snake_case，Bridge 协议是 camelCase，这里统一转换并做严格校验。
  const bridgeParams = toBridgeParams("operation.preview", { ...params, operation });
  const preview = await client.call("operation.preview", bridgeParams);
  if (!preview?.operation_id || !preview?.digest) {
    throw Object.assign(new Error("扩展没有返回 operation_id / digest，无法进入审批"), { code: "UPSTREAM_ERROR" });
  }
  const committed = await client.call(
    "operation.commit",
    { operationId: preview.operation_id, digest: preview.digest },
    { timeoutMs: APPROVAL_WAIT_TIMEOUT_MS }
  );
  return {
    operation: operation,
    operation_id: preview.operation_id,
    approval: "approved",
    preview: preview.preview,
    result: committed,
    note: "操作已执行。如需再次确认状态，可调用 rancher_get_operation_status 或查询发布状态。"
  };
}

function operationTool(server, { client, config }, definition) {
  server.registerTool(
    definition.name,
    {
      title: definition.title,
      description: `${definition.description}\n\n风险：${OPERATION_RISK_LABELS[definition.operation]}。默认关闭，需在扩展审批页点击确认后才执行；参数摘要与操作绑定，审批 120 秒后失效。`,
      inputSchema: definition.inputSchema,
      annotations: {
        title: definition.title,
        readOnlyHint: false,
        destructiveHint: definition.operation === "deletePod" || definition.operation === "image",
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (args) => {
      try {
        const params = definition.mapArgs(args || {});
        const result = await runOperation({ client, config, operation: definition.operation, params });
        return jsonResult(result);
      } catch (error) {
        throw new Error(errorText(error));
      }
    }
  );
}

export function registerOperationTools(server, context) {
  const target = {
    site_id: SiteId,
    cluster_id: ClusterId,
    namespace: Namespace,
    name: ResourceName
  };

  operationTool(server, context, {
    name: "rancher_restart_deployment",
    title: "重启 Deployment",
    description: "通过修改 spec.template.metadata.annotations 的 kubectl.kubernetes.io/restartedAt 触发滚动更新，不会删除全部 Pod。",
    operation: "restart",
    inputSchema: strictObject({ ...target }),
    mapArgs: (args) => ({ ...args })
  });

  operationTool(server, context, {
    name: "rancher_scale_deployment",
    title: "修改 Deployment 副本数",
    description: "通过 Deployment 的 scale 子资源修改副本数（0-500）。审批页会显示原值与目标值。",
    operation: "scale",
    inputSchema: strictObject({
      ...target,
      replicas: z.number().int().min(0).max(500).describe("目标副本数")
    }),
    mapArgs: (args) => ({ ...args })
  });

  operationTool(server, context, {
    name: "rancher_update_deployment_image",
    title: "更新容器镜像",
    description: "必须指定 container 与新 image；可选 current_image 用于确认当前镜像没有被别人改过。不支持不指定容器就批量改镜像。",
    operation: "image",
    inputSchema: strictObject({
      ...target,
      container: ContainerName,
      image: z.string().min(1).max(512).describe("新镜像地址，例如 registry.example.com/app:1.2.3"),
      current_image: z.string().min(1).max(512).optional().describe("期望的当前镜像，不一致会返回 STALE_RESOURCE")
    }),
    mapArgs: (args) => ({ ...args })
  });

  operationTool(server, context, {
    name: "rancher_pause_deployment",
    title: "暂停 Deployment",
    description: "设置 spec.paused=true，后续镜像与模板变更不会触发滚动更新。",
    operation: "pause",
    inputSchema: strictObject({ ...target }),
    mapArgs: (args) => ({ ...args })
  });

  operationTool(server, context, {
    name: "rancher_resume_deployment",
    title: "恢复 Deployment",
    description: "设置 spec.paused=false，允许新的滚动更新。",
    operation: "resume",
    inputSchema: strictObject({ ...target }),
    mapArgs: (args) => ({ ...args })
  });

  operationTool(server, context, {
    name: "rancher_delete_pod",
    title: "删除 Pod",
    description: "只允许删除由控制器管理的 Pod；没有 OwnerReference 的独立 Pod 会被拒绝。",
    operation: "deletePod",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace,
      pod: PodName
    }),
    mapArgs: (args) => ({
      site_id: args.site_id,
      cluster_id: args.cluster_id,
      namespace: args.namespace,
      name: args.pod
    })
  });

  server.registerTool(
    "rancher_get_operation_status",
    {
      title: "查询操作状态",
      description: "查询某次运维操作的状态（previewed/approved/succeeded/failed/rejected/expired/stale）。只读。",
      inputSchema: strictObject({ operation_id: z.string().min(1).max(96) }),
      annotations: {
        title: "查询操作状态",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true
      }
    },
    async (args) => {
      try {
        assertPermission("operation.status", context.config);
        const result = await context.client.call("operation.status", { operationId: args.operation_id });
        return jsonResult(result);
      } catch (error) {
        if (error instanceof PermissionError) throw new Error(errorText(error));
        throw new Error(errorText(error));
      }
    }
  );
}
