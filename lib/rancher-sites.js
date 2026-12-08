// 站点（Rancher Server）模型：站点来自用户已经监控的 Deployment，
// 不要求额外配置，也不允许 AI 自己指定 URL。

import { RancherRequestError } from "./rancher-api.js";
import { mcpSettingsFromSettings } from "./mcp-settings.js";

const SITE_ID_LENGTH = 12;

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = (hash * 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function normalizeBaseUrlText(baseUrl) {
  const url = new URL(String(baseUrl || ""));
  const path = url.pathname.replace(/\/$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/**
 * 站点 id 必须稳定：同一个 Rancher 地址在任何一次扩展重启后都要得到同样的 id。
 * 浏览器和 Node 都提供 crypto.subtle，测试里也可注入。
 */
export async function siteIdForBaseUrl(baseUrl, { subtle = globalThis.crypto?.subtle } = {}) {
  const normalized = normalizeBaseUrlText(baseUrl);
  if (!subtle) return `site-${fnv1a(normalized)}${fnv1a(`${normalized}#salt`)}`.slice(0, 20);
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `site-${hex.slice(0, SITE_ID_LENGTH)}`;
}

export function siteLabelForBaseUrl(baseUrl) {
  try {
    return new URL(baseUrl).host;
  } catch {
    return String(baseUrl || "");
  }
}

/**
 * 从 watches 推导出站点列表。每个站点包含其出现过的 cluster，
 * 这是「已授权站点」的唯一来源，AI 不能凭空造站点。
 */
export async function sitesFromWatches(watches = [], settings = {}, options = {}) {
  const groups = new Map();
  for (const watch of watches) {
    if (!watch?.baseUrl || !watch?.clusterId) continue;
    let normalized;
    try {
      normalized = normalizeBaseUrlText(watch.baseUrl);
    } catch {
      continue;
    }
    const key = normalized;
    if (!groups.has(key)) {
      groups.set(key, {
        baseUrl: normalized,
        label: siteLabelForBaseUrl(normalized),
        clusters: new Set(),
        watchCount: 0,
        namespaces: new Set()
      });
    }
    const group = groups.get(key);
    group.clusters.add(String(watch.clusterId));
    group.watchCount += 1;
    if (watch.namespace) group.namespaces.add(String(watch.namespace));
  }
  const mcp = mcpSettingsFromSettings(settings);
  const sites = [];
  for (const [baseUrl, group] of groups) {
    const siteId = await siteIdForBaseUrl(baseUrl, options);
    sites.push({
      siteId,
      baseUrl,
      label: group.label,
      clusters: [...group.clusters].sort(),
      watchCount: group.watchCount,
      knownNamespaces: [...group.namespaces].sort().slice(0, 200)
    });
  }
  const allowed = mcp.allowedSites;
  if (allowed.length) {
    return sites.filter((site) => allowed.includes(site.siteId));
  }
  return sites.sort((left, right) => left.label.localeCompare(right.label));
}

export function findSite(sites, siteId) {
  const site = (sites || []).find((item) => item.siteId === siteId);
  if (!site) {
    throw new RancherRequestError("SITE_NOT_FOUND", `没有已授权的 Rancher 站点 ${siteId || "（空）"}`);
  }
  return site;
}

export function clusterKnownForSite(site, clusterId) {
  return Boolean(site?.clusters?.includes(String(clusterId)));
}

export function assertClusterAccessible(site, clusterId) {
  if (!clusterId) {
    throw new RancherRequestError("INVALID_ARGUMENT", "必须提供 cluster_id");
  }
  if (site?.clusters?.length && !clusterKnownForSite(site, clusterId)) {
    throw new RancherRequestError(
      "CLUSTER_NOT_FOUND",
      `站点 ${site.label} 尚未监控 Cluster ${clusterId}，请先在扩展里添加该 Cluster 的监控项`
    );
  }
  return true;
}

export function siteSearchText(site) {
  return [site.siteId, site.label, site.baseUrl, ...(site.clusters || [])].join(" ").toLowerCase();
}

export function siteMatchesQuery(site, query) {
  const text = String(query || "").trim().toLowerCase();
  if (!text) return true;
  return siteSearchText(site).includes(text);
}
