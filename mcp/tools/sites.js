// 站点与集群工具（只读）。

import { strictObject, SiteId, ClusterId, Pagination } from "../security/validation.js";

export function registerSiteTools(tool) {
  tool({
    name: "rancher_list_sites",
    title: "列出已授权的 Rancher 站点",
    description: "列出扩展里已经监控过的 Rancher 站点。site_id 是后续所有工具都必须携带的站点标识，AI 不能自己指定 Rancher 地址。",
    inputSchema: strictObject({}),
    method: "site.list",
    outputDescription: "sites[]：site_id、label、base_url、clusters[]、watch_count；permissions、enabled"
  });

  tool({
    name: "rancher_get_site",
    title: "获取 Rancher 站点详情",
    description: "返回某个站点的地址、已监控的 Cluster 和已知 Namespace。只读。",
    inputSchema: strictObject({ site_id: SiteId }),
    method: "site.get",
    outputDescription: "site_id、label、base_url、clusters[]、known_namespaces[]、watch_count"
  });
}

export function registerClusterTools(tool) {
  tool({
    name: "rancher_list_clusters",
    title: "列出站点的 Cluster",
    description: "列出站点下的 Cluster。返回的 cluster_id 用于后续资源查询。只读。",
    inputSchema: strictObject({ site_id: SiteId, ...Pagination }),
    method: "cluster.list",
    outputDescription: "clusters[]：cluster_id、state、kubernetes_version、node_count、monitored；permission 表示是否具备 Cluster 列表权限"
  });

  tool({
    name: "rancher_get_cluster",
    title: "获取 Cluster 详情",
    description: "获取单个 Cluster 的版本、状态、节点数与条件。只读。",
    inputSchema: strictObject({ site_id: SiteId, cluster_id: ClusterId }),
    method: "cluster.get",
    outputDescription: "cluster_id、name、state、kubernetes_version、node_count、conditions[]"
  });

  tool({
    name: "rancher_list_namespaces",
    title: "列出 Namespace",
    description: "列出 Cluster 内的 Namespace 及其状态。只读。",
    inputSchema: strictObject({ site_id: SiteId, cluster_id: ClusterId, ...Pagination }),
    method: "namespace.list",
    outputDescription: "namespaces[]：name、status、labels、created_at"
  });

  tool({
    name: "rancher_get_cluster_health",
    title: "集群健康概览",
    description: "汇总节点就绪情况、Deployment 状态分布与本扩展监控中的 Deployment。只读。",
    inputSchema: strictObject({ site_id: SiteId, cluster_id: ClusterId }),
    method: "cluster.health",
    outputDescription: "nodes{total,ready,not_ready}；workloads{counts,abnormal}；watched_deployments[]"
  });
}
