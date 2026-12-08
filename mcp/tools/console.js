// 控制台跳转：由扩展构造经过校验的 Rancher 页面地址并用 tabs API 打开，AI 只传资源标识。

import { strictObject, SiteId, ClusterId, Namespace, ResourceName, ConsoleKindEnum, z } from "../security/validation.js";

export function registerConsoleTools(tool) {
  tool({
    name: "rancher_open_console",
    title: "打开 Rancher 控制台页面",
    description: "在 Chrome 中打开指定资源的 Rancher 页面。Deployment 优先复用监控项的已验证地址；未验证的资源类型会退到 Cluster 页面，不拼接猜测的 URL。属于只读操作，但会在用户桌面上打开窗口。",
    inputSchema: strictObject({
      site_id: SiteId,
      cluster_id: ClusterId,
      namespace: Namespace.optional(),
      resource_kind: ConsoleKindEnum,
      resource_name: z.string().min(1).max(253).optional()
    }),
    method: "console.open",
    outputDescription: "url、opened、verified、note"
  });
}
