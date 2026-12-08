// 工作负载工具：Deployment / StatefulSet / DaemonSet / Job / CronJob。全部只读。

import {
  strictObject,
  SiteId,
  ClusterId,
  Namespace,
  ResourceName,
  WorkloadKindEnum,
  LabelSelector,
  Pagination,
  z
} from "../security/validation.js";

const includePods = z.boolean().default(false).describe("是否附带 Pod 列表（会增加一次 Pod 查询）");

export function registerWorkloadTools(tool) {
  tool({
    name: "rancher_list_workloads",
    title: "查询工作负载",
    description: "按类型查询工作负载列表，默认 deployment。支持 namespace、名称子串、标签筛选与分页；只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      kind: WorkloadKindEnum.default("deployment"),
      namespace: Namespace.optional(),
      name: z.string().min(1).max(253).optional().describe("名称子串筛选"),
      label_selector: LabelSelector,
      include_pods: includePods,
      ...Pagination
    }),
    method: "workload.list",
    outputDescription: "kind、workloads[]（status/desired/ready/updated/available/restarts/images）、summary"
  });

  tool({
    name: "rancher_get_workload",
    title: "获取工作负载详情",
    description: "返回单个工作负载的完整状态、容器、条件与 Pod 列表。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace,
      name: ResourceName,
      kind: WorkloadKindEnum.default("deployment"),
      include_pods: z.boolean().default(true)
    }),
    method: "workload.get",
    outputDescription: "状态汇总、containers[]、conditions[]、pods[]、images[]"
  });

  for (const [kind, label] of [
    ["deployment", "Deployment"],
    ["statefulset", "StatefulSet"],
    ["daemonset", "DaemonSet"],
    ["job", "Job"],
    ["cronjob", "CronJob"]
  ]) {
    tool({
      name: `rancher_list_${kind}s`,
      title: `查询 ${label}`,
      description: `查询 ${label} 列表，支持 namespace、标签与分页。只读。`,
      inputSchema: strictObject({
        site_id: SiteId,
        cluster_id: ClusterId,
        namespace: Namespace.optional(),
        label_selector: LabelSelector,
        ...Pagination
      }),
      mapArgs: (args) => ({ ...args, kind }),
      method: "workload.list",
      outputDescription: `workloads[]（${label} 状态汇总）`
    });
  }

  tool({
    name: "rancher_get_rollout_status",
    title: "查询发布状态",
    description: "查询工作负载当前滚动发布进度，包含 desired/ready/updated、Pod 明细与条件。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace,
      name: ResourceName,
      kind: WorkloadKindEnum.default("deployment")
    }),
    method: "workload.rolloutStatus",
    outputDescription: "status、desired/ready/updated/available、pods[]、progressing"
  });

  tool({
    name: "rancher_get_rollout_history",
    title: "查询发布历史",
    description: "Deployment 返回按 revision 排序的 ReplicaSet 历史；其他工作负载只返回当前 revision。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace,
      name: ResourceName,
      kind: WorkloadKindEnum.default("deployment"),
      limit: z.number().int().min(1).max(50).default(10)
    }),
    method: "workload.rolloutHistory",
    outputDescription: "history[]：revision、images、replicas、created_at"
  });
}
