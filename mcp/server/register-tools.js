// 工具注册总入口：所有工具都在这里挂到 MCP Server 上。

import { createToolkit } from "./toolkit.js";
import { registerSiteTools } from "../tools/sites.js";
import { registerClusterTools } from "../tools/clusters.js";
import { registerWorkloadTools } from "../tools/workloads.js";
import { registerPodTools } from "../tools/pods.js";
import { registerLogTools } from "../tools/logs.js";
import { registerEventTools } from "../tools/events.js";
import { registerNetworkTools } from "../tools/network.js";
import { registerConsoleTools } from "../tools/console.js";
import { registerOperationTools } from "../tools/operations.js";
import { registerTerminalTools } from "../tools/terminal.js";

export function registerTools(server, context) {
  const toolkit = createToolkit({
    server,
    client: context.client,
    config: context.config,
    logger: context.logger,
    onToolCall: context.onToolCall
  });

  registerSiteTools(toolkit.tool);
  registerClusterTools(toolkit.tool);
  registerWorkloadTools(toolkit.tool);
  registerPodTools(toolkit.tool);
  registerLogTools(toolkit.tool);
  registerEventTools(toolkit.tool);
  registerNetworkTools(toolkit.tool);
  registerConsoleTools(toolkit.tool);
  registerOperationTools(server, context);
  registerTerminalTools(toolkit.tool, { ...context, server });

  return toolkit.registry;
}

// 工具清单（用于 --list-tools 与 README 校验）。
export const TOOL_INVENTORY = [
  "rancher_list_sites",
  "rancher_get_site",
  "rancher_list_clusters",
  "rancher_get_cluster",
  "rancher_list_namespaces",
  "rancher_get_cluster_health",
  "rancher_list_workloads",
  "rancher_get_workload",
  "rancher_list_deployments",
  "rancher_list_statefulsets",
  "rancher_list_daemonsets",
  "rancher_list_jobs",
  "rancher_list_cronjobs",
  "rancher_get_rollout_status",
  "rancher_get_rollout_history",
  "rancher_list_pods",
  "rancher_get_pod",
  "rancher_list_containers",
  "rancher_get_pod_conditions",
  "rancher_get_pod_restart_history",
  "rancher_get_pod_events",
  "rancher_get_pod_logs",
  "rancher_get_container_logs",
  "rancher_get_previous_logs",
  "rancher_get_recent_errors",
  "rancher_list_events",
  "rancher_get_resource_events",
  "rancher_get_recent_warning_events",
  "rancher_list_nodes",
  "rancher_get_node",
  "rancher_get_node_metrics",
  "rancher_list_services",
  "rancher_list_ingresses",
  "rancher_list_endpoints",
  "rancher_get_resource_yaml",
  "rancher_open_console",
  "rancher_restart_deployment",
  "rancher_scale_deployment",
  "rancher_update_deployment_image",
  "rancher_pause_deployment",
  "rancher_resume_deployment",
  "rancher_delete_pod",
  "rancher_get_operation_status",
  "rancher_exec_command",
  "rancher_exec_capabilities",
  "rancher_terminal_start",
  "rancher_terminal_write",
  "rancher_terminal_read",
  "rancher_terminal_resize",
  "rancher_terminal_close",
  "rancher_bridge_status"
];
