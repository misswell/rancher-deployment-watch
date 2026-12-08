// Events 工具：Namespace Events、资源相关 Events、Warning Events。全部只读。

import {
  strictObject,
  SiteId,
  ClusterId,
  Namespace,
  ResourceName,
  KindEnum,
  Pagination,
  z
} from "../security/validation.js";

export function registerEventTools(tool) {
  tool({
    name: "rancher_list_events",
    title: "查询 Namespace Events",
    description: "按 namespace 查询 Kubernetes Events，按时间倒序、同因由合并计数。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      type: z.enum(["Normal", "Warning"]).optional(),
      ...Pagination
    }),
    method: "events.list",
    outputDescription: "events[]：type、reason、message、count、first/last_timestamp、regarding_kind/name、source"
  });

  tool({
    name: "rancher_get_resource_events",
    title: "查询资源相关 Events",
    description: "返回 regarding 指向指定资源的 Events，用于定位调度失败、探针失败、镜像拉取失败等原因。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace,
      kind: KindEnum,
      name: ResourceName
    }),
    method: "events.resource",
    outputDescription: "events[]、summary{total,warnings,reasons}"
  });

  tool({
    name: "rancher_get_recent_warning_events",
    title: "查询 Warning Events",
    description: "只返回 type=Warning 的 Events，按时间倒序。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      limit: z.number().int().min(1).max(500).default(100)
    }),
    method: "events.warnings",
    outputDescription: "events[]、summary"
  });
}
