// MCP Prompts：把「按步骤取证再下结论」的流程固化下来，避免 AI 凭单条日志猜原因。

import { z } from "zod";

export const PROMPT_NAMES = ["rancher_diagnose_deployment", "rancher_diagnose_pod"];

const DEPLOYMENT_FLOW = [
  "1. rancher_get_workload：确认 desired / ready / available / updated 与条件。",
  "2. rancher_get_rollout_status：确认是否卡在滚动发布。",
  "3. rancher_list_pods（owner_kind=ReplicaSet 或按 namespace）：找出异常 Pod 与重启次数。",
  "4. rancher_get_pod_conditions：确认 Ready / PodScheduled 等条件。",
  "5. rancher_get_pod_restart_history：确认容器是否 CrashLoop / OOMKilled。",
  "6. rancher_get_recent_warning_events：收集 Warning Events 作为证据。",
  "7. rancher_get_pod_logs：读取当前日志；必要时 rancher_get_previous_logs。",
  "8. 综合以上证据，按固定格式输出；不得仅凭单条日志断言原因。"
].join("\n");

const POD_FLOW = [
  "1. rancher_get_pod：获取 phase、容器状态、owner 与资源。",
  "2. rancher_get_pod_conditions：区分 Ready=False 的具体原因。",
  "3. rancher_get_pod_restart_history：查看 restart 次数与 last_terminated（OOMKilled / Error）。",
  "4. rancher_get_pod_events：定位调度失败、ImagePullBackOff、探针失败、PVC 挂载失败。",
  "5. rancher_get_recent_errors：抓取错误日志行（含 previous）。",
  "6. 必要时 rancher_get_node 与 rancher_list_nodes：确认节点资源与就绪状态。",
  "7. rancher_list_services / rancher_list_endpoints：确认 Service 是否有后端。",
  "8. 输出时把「已确认事实」「可能原因」「尚未验证的假设」分开写。"
].join("\n");

const DEPLOYMENT_FORMAT = [
  "问题概述",
  "影响范围",
  "异常资源",
  "日志证据",
  "Events 证据",
  "可能原因",
  "原因置信度",
  "建议处理方案",
  "是否涉及写操作（如涉及，说明会调用哪个运维工具，并提示需要用户在扩展审批页确认）"
].join("\n");

export function registerPrompts(server) {
  server.registerPrompt(
    "rancher_diagnose_deployment",
    {
      title: "诊断 Deployment 异常",
      description: "按固定取证顺序诊断一个 Deployment 的发布异常，并输出证据、原因、置信度与建议。",
      argsSchema: {
        site_id: z.string().describe("rancher_list_sites 返回的 site_id"),
        cluster_id: z.string().describe("Cluster 标识"),
        namespace: z.string().describe("Namespace"),
        name: z.string().describe("Deployment 名称")
      }
    },
    ({ site_id, cluster_id, namespace, name }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `请诊断 Rancher Deployment：site_id=${site_id} cluster_id=${cluster_id} namespace=${namespace} name=${name}。`,
            "取证顺序（每一步都使用对应 MCP 工具，不要跳步）：",
            DEPLOYMENT_FLOW,
            "",
            "输出格式：",
            DEPLOYMENT_FORMAT,
            "",
            "约束：只读取你需要的最小数据量；日志默认 200 行；不要把 Secret、Cookie、Token 写进结论。"
          ].join("\n")
        }
      }]
    })
  );

  server.registerPrompt(
    "rancher_diagnose_pod",
    {
      title: "诊断 Pod 异常",
      description: "针对单个 Pod 做完整诊断，区分已确认事实、可能原因与未验证假设。",
      argsSchema: {
        site_id: z.string().describe("site_id"),
        cluster_id: z.string().describe("Cluster 标识"),
        namespace: z.string().describe("Namespace"),
        pod: z.string().describe("Pod 名称"),
        container: z.string().optional().describe("容器名（可选）")
      }
    },
    ({ site_id, cluster_id, namespace, pod, container }) => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `请诊断 Rancher Pod：site_id=${site_id} cluster_id=${cluster_id} namespace=${namespace} pod=${pod}${container ? ` container=${container}` : ""}。`,
            "重点覆盖：Pending、ImagePullBackOff、CrashLoopBackOff、OOMKilled、ErrImagePull、ContainerCreating、Readiness/Liveness 探针、Node 资源与调度、PVC 挂载异常。",
            "取证顺序：",
            POD_FLOW,
            "",
            "输出必须分成三段：已确认事实 / 可能原因 / 尚未验证的假设。每条结论都要引用具体的日志行或 Event。"
          ].join("\n")
        }
      }]
    })
  );

  return PROMPT_NAMES;
}
