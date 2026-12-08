// 站点工具（只读）：site_id 是后续所有工具的入口，AI 不能自己指定 Rancher 地址。

import { strictObject, SiteId } from "../security/validation.js";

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
