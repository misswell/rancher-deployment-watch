// 节点与网络工具：Node、Service、Ingress、Endpoints、资源 YAML、只读 Metrics。全部只读。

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

export function registerNetworkTools(tool) {
  tool({
    name: "rancher_list_nodes",
    title: "查询 Node",
    description: "列出 Cluster 内节点与就绪状态、角色、kubelet 版本。只读。",
    inputSchema: strictObject({ site_id: SiteId, cluster_id: ClusterId, ...Pagination }),
    method: "node.list",
    outputDescription: "nodes[]：ready、roles、kubelet_version、internal_ip、capacity"
  });

  tool({
    name: "rancher_get_node",
    title: "获取 Node 详情",
    description: "返回节点的容量、可分配资源、Conditions、地址与污点。只读。",
    inputSchema: strictObject({ site_id: SiteId, cluster_id: ClusterId, node: ResourceName }),
    method: "node.get",
    outputDescription: "capacity、allocatable、conditions[]、addresses[]、taints[]"
  });

  tool({
    name: "rancher_get_node_metrics",
    title: "查询节点指标",
    description: "从 Metrics Server 读取节点 CPU/内存使用量。集群未安装 Metrics Server 时返回 UNSUPPORTED_FEATURE，不会伪造指标。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      node: z.string().min(1).max(253).optional()
    }),
    method: "node.metrics",
    outputDescription: "metrics[]：name、cpu、memory、timestamp"
  });

  tool({
    name: "rancher_list_services",
    title: "查询 Service",
    description: "列出 Service 的类型、ClusterIP、端口与选择器。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      ...Pagination
    }),
    method: "service.list",
    outputDescription: "services[]：type、cluster_ip、ports、selector"
  });

  tool({
    name: "rancher_list_ingresses",
    title: "查询 Ingress",
    description: "列出 Ingress 的 host、路径、class 与 TLS 配置。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      ...Pagination
    }),
    method: "ingress.list",
    outputDescription: "ingresses[]：class_name、hosts、paths、tls"
  });

  tool({
    name: "rancher_list_endpoints",
    title: "查询 Endpoints",
    description: "列出 Endpoints 及其后端地址，用于判断 Service 是否有可用后端。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      ...Pagination
    }),
    method: "endpoint.list",
    outputDescription: "endpoints[]：subsets、addresses"
  });

  tool({
    name: "rancher_get_resource_yaml",
    title: "获取资源 YAML",
    description: "按白名单资源类型取资源 YAML（不含 Secret）。ConfigMap 只返回元数据，避免把凭据带进 AI 上下文。只读。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      kind: KindEnum,
      namespace: Namespace.optional(),
      name: ResourceName
    }),
    method: "resource.yaml",
    outputDescription: "yaml（最多 256 KiB）、metadata、note"
  });
}
