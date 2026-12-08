// Pod 工具：列表、详情、容器、Conditions、重启记录、Pod 相关 Events。全部只读。

import {
  strictObject,
  SiteId,
  ClusterId,
  Namespace,
  ResourceName,
  PodName,
  LabelSelector,
  Pagination,
  z
} from "../security/validation.js";

export function registerPodTools(tool) {
  // 其余 Pod 工具反复使用同一组定位参数。
  const podTarget = {
    site_id: SiteId,
    cluster_id: ClusterId,
    namespace: Namespace,
    pod: PodName
  };

  tool({
    name: "rancher_list_pods",
    title: "查询 Pod",
    description: "按 namespace / 标签 / 控制器 / 相位筛选 Pod，返回就绪状态、重启次数与所属控制器。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      label_selector: LabelSelector,
      owner_kind: z.string().min(1).max(32).optional(),
      owner_name: z.string().min(1).max(253).optional(),
      phase: z.string().min(1).max(32).optional(),
      ...Pagination
    }),
    method: "pod.list",
    outputDescription: "pods[]：phase、ready、restart_count、node、pod_ip、conditions[]、owner_references[]"
  });

  tool({
    name: "rancher_get_pod",
    title: "获取 Pod 详情",
    description: "返回 Pod 的状态、容器规格（含探针）、卷与 Conditions。只读。",
    inputSchema: strictObject({ ...podTarget }),
    method: "pod.get",
    outputDescription: "pod（状态汇总）、spec（containers/volumes）、status（conditions）"
  });

  tool({
    name: "rancher_list_containers",
    title: "查询 Pod 容器",
    description: "列出 Pod 内每个容器的镜像、状态、重启次数与上次终止原因。只读。",
    inputSchema: strictObject({ ...podTarget }),
    method: "pod.containers",
    outputDescription: "containers[]：name、state、reason、restart_count、last_state"
  });

  tool({
    name: "rancher_get_pod_conditions",
    title: "查询 Pod Conditions",
    description: "返回 Pod 的 Ready / ContainersReady / PodScheduled 等条件与消息。只读。",
    inputSchema: strictObject({ ...podTarget }),
    method: "pod.conditions",
    outputDescription: "ready、conditions[]：type、status、reason、message"
  });

  tool({
    name: "rancher_get_pod_restart_history",
    title: "查询容器重启信息",
    description: "汇总 Pod 各容器的重启次数、当前状态与上一次终止原因（OOMKilled / Error 等）。只读。",
    inputSchema: strictObject({ ...podTarget }),
    method: "pod.restartHistory",
    outputDescription: "total_restarts、containers[]：restart_count、reason、exit_code、last_terminated"
  });

  tool({
    name: "rancher_get_pod_events",
    title: "查询 Pod 相关 Events",
    description: "只返回 regarding 指向该 Pod 的 Kubernetes Events，按时间倒序并合并重复。只读。",
    inputSchema: strictObject({ ...podTarget }),
    mapArgs: (args) => ({ ...args, kind: "Pod", name: args.pod }),
    method: "events.resource",
    outputDescription: "events[]：type、reason、message、count、时间戳；summary"
  });
}
