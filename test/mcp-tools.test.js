import assert from "assert";
import { test } from "./harness.js";
import { createServer, TOOL_INVENTORY, RESOURCE_URIS, PROMPT_NAMES } from "../mcp/server/index.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const BASE_CONFIG = {
  pairingKey: "a".repeat(64),
  permissions: { readOnly: true, operations: false, terminal: false },
  limits: { defaultLogLines: 200, maxLogLines: 2000 }
};

class RecordingClient {
  constructor({ config }) {
    this.config = config;
    this.calls = [];
    this.events = [];
  }

  async call(method, params = {}) {
    this.calls.push({ method, params });
    if (method === "operation.preview") {
      return {
        operation_id: "op-test-1",
        digest: "d".repeat(64),
        state: "awaiting-approval",
        preview: { operation: params.operation, summary: "preview" }
      };
    }
    if (method === "operation.commit") {
      return { operationId: params.operationId, state: "succeeded", result: { patched: true } };
    }
    return { method, params };
  }

  onEvent(listener) { this.events.push(listener); }
  close() {}
}

async function connectPair({ config = BASE_CONFIG, client = null } = {}) {
  const recording = client || new RecordingClient({ config });
  const { server } = createServer({
    client: recording,
    config,
    logger: () => {}
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const sdkClient = new Client({ name: "test-client", version: "0.1.0" }, { capabilities: {} });
  await sdkClient.connect(clientTransport);
  return { server, sdkClient, recording };
}

test("registers every documented tool with a strict schema", async () => {
  const { sdkClient } = await connectPair();
  const listed = await sdkClient.listTools();
  const names = listed.tools.map((tool) => tool.name);
  assert.deepStrictEqual([...names].sort(), [...TOOL_INVENTORY].sort(), "注册的工具与清单必须一致");
  assert.equal(names.length, TOOL_INVENTORY.length);
  assert.equal(new Set(names).size, names.length, "工具名不能重复");

  const writeTools = [
    "rancher_restart_deployment",
    "rancher_scale_deployment",
    "rancher_update_deployment_image",
    "rancher_pause_deployment",
    "rancher_resume_deployment",
    "rancher_delete_pod",
    "rancher_exec_command",
    "rancher_terminal_start"
  ];
  for (const name of writeTools) {
    const tool = listed.tools.find((item) => item.name === name);
    assert.ok(tool, `缺少写操作工具 ${name}`);
    assert.match(tool.description, /审批|风险/, `${name} 描述必须说明审批与风险`);
    assert.equal(tool.annotations?.readOnlyHint, false);
  }

  for (const name of ["rancher_list_sites", "rancher_get_pod_logs", "rancher_list_pods"]) {
    const tool = listed.tools.find((item) => item.name === name);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.ok(tool.description.length > 10);
  }

  await sdkClient.close();
});

test("exposes MCP resources and prompts", async () => {
  const { sdkClient } = await connectPair();
  const resources = await sdkClient.listResources();
  const prompts = await sdkClient.listPrompts();
  assert.deepStrictEqual(prompts.prompts.map((item) => item.name).sort(), [...PROMPT_NAMES].sort());
  assert.ok(RESOURCE_URIS.includes("rancher://sites"));

  const prompt = await sdkClient.getPrompt({
    name: "rancher_diagnose_deployment",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", name: "payment-api" }
  });
  const text = prompt.messages[0].content.text;
  assert.match(text, /neglect|取证顺序|rancher_get_workload/);
  assert.match(text, /原因置信度/);

  const podPrompt = await sdkClient.getPrompt({
    name: "rancher_diagnose_pod",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", pod: "payment-api-x" }
  });
  assert.match(podPrompt.messages[0].content.text, /已确认事实|可能原因|尚未验证/);
  await sdkClient.close();
});

test("rejects undeclared fields, URLs and API paths at the tool boundary", async () => {
  const { sdkClient } = await connectPair();
  const extra = await sdkClient.callTool({
    name: "rancher_list_pods",
    arguments: {
      site_id: "site-1",
      cluster_id: "c-m-prod",
      namespace: "payment",
      url: "https://evil.example.com/api/v1/pods"
    }
  });
  assert.equal(extra.isError, true);
  assert.match(extra.content[0].text, /Unrecognized key|未定义|validation/i);

  const apiPath = await sdkClient.callTool({
    name: "rancher_get_pod",
    arguments: {
      site_id: "site-1",
      cluster_id: "/apis/apps/v1/namespaces/payment/deployments",
      namespace: "payment",
      pod: "p"
    }
  });
  assert.equal(apiPath.isError, true);
  assert.match(apiPath.content[0].text, /URL|API 路径|validation/i);

  const tooManyLines = await sdkClient.callTool({
    name: "rancher_get_pod_logs",
    arguments: {
      site_id: "site-1",
      cluster_id: "c-m-prod",
      namespace: "payment",
      pod: "p",
      tail_lines: 5000
    }
  });
  assert.equal(tooManyLines.isError, true);
  await sdkClient.close();
});

test("forwards read tools to the bridge with camelCase params", async () => {
  const { sdkClient, recording } = await connectPair();
  const result = await sdkClient.callTool({
    name: "rancher_get_pod_logs",
    arguments: {
      site_id: "site-1",
      cluster_id: "c-m-prod",
      namespace: "payment",
      pod: "payment-api-x",
      container: "payment-api",
      tail_lines: 100,
      previous: true,
      timestamps: false,
      limit_bytes: 1024
    }
  });
  assert.equal(result.isError, undefined);
  const call = recording.calls.find((item) => item.method === "logs.pod");
  assert.ok(call, "应调用 logs.pod");
  assert.equal(call.params.siteId, "site-1");
  assert.equal(call.params.clusterId, "c-m-prod");
  assert.equal(call.params.tailLines, 100);
  assert.equal(call.params.previous, true);
  assert.equal(call.params.timestamps, false);
  assert.equal(call.params.limitBytes, 1024);
  assert.equal("tail_lines" in call.params, false, "发出去的参数必须是 camelCase");

  await sdkClient.callTool({ name: "rancher_list_deployments", arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment" } });
  const workloadCall = recording.calls.find((item) => item.method === "workload.list");
  assert.equal(workloadCall.params.kind, "deployment");

  await sdkClient.close();
});

test("denies operations and terminal tools until permissions are on", async () => {
  const { sdkClient, recording } = await connectPair();
  const restart = await sdkClient.callTool({
    name: "rancher_restart_deployment",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", name: "payment-api" }
  });
  assert.equal(restart.isError, true);
  assert.match(restart.content[0].text, /PERMISSION_DENIED/);
  assert.equal(recording.calls.length, 0, "没有权限时不应发出任何 Bridge 请求");

  const exec = await sdkClient.callTool({
    name: "rancher_exec_command",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", pod: "p", command: ["df", "-h"] }
  });
  assert.equal(exec.isError, true);
  assert.match(exec.content[0].text, /PERMISSION_DENIED/);
  await sdkClient.close();
});

test("runs preview + approval + commit for write tools when enabled", async () => {
  const config = { ...BASE_CONFIG, permissions: { readOnly: true, operations: true, terminal: true } };
  const { sdkClient, recording } = await connectPair({ config });
  const scale = await sdkClient.callTool({
    name: "rancher_scale_deployment",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", name: "payment-api", replicas: 5 }
  });
  assert.equal(scale.isError, undefined);
  const parsed = JSON.parse(scale.content[0].text);
  assert.equal(parsed.operation, "scale");
  assert.equal(parsed.operation_id, "op-test-1");
  assert.equal(parsed.approval, "approved");
  assert.equal(recording.calls[0].method, "operation.preview");
  assert.equal(recording.calls[0].params.operation, "scale");
  assert.equal(recording.calls[0].params.replicas, 5);
  assert.equal(recording.calls[1].method, "operation.commit");
  assert.equal(recording.calls[1].params.operationId, "op-test-1");

  const exec = await sdkClient.callTool({
    name: "rancher_exec_command",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", pod: "payment-api-x", command: ["df", "-h"] }
  });
  assert.equal(exec.isError, undefined);
  assert.ok(recording.calls.some((call) => call.method === "exec.command"));
  await sdkClient.close();
});

test("surfaces bridge errors with actionable hints", async () => {
  class FailingClient extends RecordingClient {
    async call(method) {
      const error = new Error(method === "site.list" ? "扩展没有连接本地 Bridge" : "失败");
      error.code = method === "site.list" ? "BRIDGE_DISCONNECTED" : "UPSTREAM_ERROR";
      throw error;
    }
  }
  const { sdkClient } = await connectPair({ client: new FailingClient({ config: BASE_CONFIG }) });
  const result = await sdkClient.callTool({ name: "rancher_list_sites", arguments: {} });
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /BRIDGE_DISCONNECTED/);
  assert.match(text, /Chrome|扩展/);
  await sdkClient.close();
});

test("rejects shell strings and unknown binaries before calling the bridge", async () => {
  const config = { ...BASE_CONFIG, permissions: { readOnly: true, operations: true, terminal: true } };
  class StrictClient extends RecordingClient {
    constructor(options) {
      super(options);
      this.called = 0;
    }
    async call(method, params) {
      this.called += 1;
      return super.call(method, params);
    }
  }
  const { sdkClient, recording } = await connectPair({ config, client: new StrictClient({ config }) });
  const shell = await sdkClient.callTool({
    name: "rancher_exec_command",
    arguments: { site_id: "site-1", cluster_id: "c-m-prod", namespace: "payment", pod: "p", command: "df -h" }
  });
  assert.equal(shell.isError, true);
  assert.match(shell.content[0].text, /array|数组/);
  assert.equal(recording.calls.length, 0);
  await sdkClient.close();
});
