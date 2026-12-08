// MCP Resources：只暴露「当前 Rancher 上下文」。动态日志与大数据仍走 Tools。

import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";

export const RESOURCE_URIS = [
  "rancher://sites",
  "rancher://sites/{siteId}/clusters",
  "rancher://sites/{siteId}/clusters/{clusterId}/namespaces",
  "rancher://sites/{siteId}/clusters/{clusterId}/deployments",
  "rancher://sites/{siteId}/clusters/{clusterId}/pods"
];

const MIME = "application/json";

function contents(uri, payload) {
  return {
    contents: [{ uri: uri.href, mimeType: MIME, text: JSON.stringify(payload, null, 2) }]
  };
}

export function registerResources(server, { client, config }) {
  server.registerResource(
    "rancher-sites",
    "rancher://sites",
    { title: "已授权的 Rancher 站点", description: "站点列表与权限；后续工具都用 site_id 引用。", mimeType: MIME },
    async (uri) => contents(uri, await client.call("site.list", {}))
  );

  server.registerResource(
    "rancher-clusters",
    new ResourceTemplate("rancher://sites/{siteId}/clusters", {
      list: async () => {
        const sites = await client.call("site.list", {});
        return {
          resources: (sites.sites || []).map((site) => ({
            uri: `rancher://sites/${site.site_id}/clusters`,
            name: `${site.label} clusters`,
            mimeType: MIME
          }))
        };
      },
      complete: { siteId: (value) => (value ? [value] : []) }
    }),
    { title: "站点下的 Cluster", description: "按 siteId 列出 Cluster。", mimeType: MIME },
    async (uri, variables) => contents(
      uri,
      await client.call("cluster.list", { siteId: variables.siteId, limit: 100 })
    )
  );

  server.registerResource(
    "rancher-namespaces",
    new ResourceTemplate("rancher://sites/{siteId}/clusters/{clusterId}/namespaces", { list: undefined }),
    { title: "Namespace 列表", description: "按站点与 Cluster 列出 Namespace。", mimeType: MIME },
    async (uri, variables) => contents(
      uri,
      await client.call("namespace.list", { siteId: variables.siteId, clusterId: variables.clusterId, limit: 100 })
    )
  );

  server.registerResource(
    "rancher-deployments",
    new ResourceTemplate("rancher://sites/{siteId}/clusters/{clusterId}/deployments", { list: undefined }),
    { title: "Deployment 列表", description: "按站点与 Cluster 列出 Deployment 状态。", mimeType: MIME },
    async (uri, variables) => contents(
      uri,
      await client.call("workload.list", { siteId: variables.siteId, clusterId: variables.clusterId, kind: "deployment", limit: 100 })
    )
  );

  server.registerResource(
    "rancher-pods",
    new ResourceTemplate("rancher://sites/{siteId}/clusters/{clusterId}/pods", { list: undefined }),
    { title: "Pod 列表", description: "按站点与 Cluster 列出 Pod 概览。", mimeType: MIME },
    async (uri, variables) => contents(
      uri,
      await client.call("pod.list", { siteId: variables.siteId, clusterId: variables.clusterId, limit: 100 })
    )
  );

  return RESOURCE_URIS;
}
