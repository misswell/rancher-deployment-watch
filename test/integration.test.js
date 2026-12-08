import assert from "assert";
import { test } from "./harness.js";
import { startTestDaemon, getFreePort, testConfig, FakeExtension, TEST_KEY } from "./fixtures/daemon.js";
import { createFakeApi } from "./fixtures/fake-api.js";
import { RancherMcpHandlers } from "../lib/mcp-handlers.js";
import { approvalViewModel } from "../lib/rancher-operations.js";
import { BridgeClient } from "../mcp/client/bridge-client.js";
import { createServer } from "../mcp/server/index.js";
import { TOOL_INVENTORY } from "../mcp/server/register-tools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import * as fixtures from "./fixtures/rancher-data.js";

class AutoApproval {
  constructor({ decision = "approve" } = {}) {
    this.decision = decision;
    this.views = [];
    this.decisions = new Map();
  }

  async present(entry) {
    const view = approvalViewModel(entry);
    this.views.push(view);
    this.decisions.set(entry.operationId, {
      operationId: entry.operationId,
      decision: this.decision,
      digest: entry.digest,
      at: 0
    });
    return view;
  }

  waitForDecision(operationId) {
    return Promise.resolve(this.decisions.get(operationId)
      || { operationId, decision: "timeout", digest: "" });
  }

  readView(operationId) {
    return this.decisions.get(operationId) || null;
  }

  async closeWindow() { return true; }

  forget(operationId) {
    this.decisions.delete(operationId);
  }
}

async function bootStack({ permissions = { operations: true, terminal: false }, decision = "approve" } = {}) {
  const port = await getFreePort();
  const config = testConfig({ permissions: { readOnly: true, ...permissions } });
  const context = await startTestDaemon({ config, port });
  const calls = [];
  // 同一个假 API 实例贯穿整个栈：便于断言 resourceVersion 变化等副作用。
  const api = createFakeApi({ baseUrl: "https://rancher.example.com", clusterId: "c-m-prod", calls });
  const approval = new AutoApproval({ decision });
  const store = {
    data: {},
    get(key) { return this.data[key]; },
    async set(key, value) { this.data[key] = value; }
  };
  const handlers = new RancherMcpHandlers({
    getWatches: async () => fixtures.WATCHES,
    getSettings: async () => ({
      mcp: { enabled: true, permissions: { operations: permissions.operations, terminal: permissions.terminal } }
    }),
    apiFactory: () => api,
    approvalService: approval,
    store
  });
  const methods = [
    "site.list", "cluster.list", "namespace.list", "workload.list", "workload.get",
    "pod.list", "pod.get", "logs.pod", "logs.container", "logs.previous", "logs.recentErrors",
    "events.list", "events.resource", "events.warnings", "node.list", "service.list",
    "ingress.list", "resource.yaml", "console.open", "operation.preview", "operation.commit",
    "operation.status", "exec.capabilities", "bridge.status"
  ];
  const extension = new FakeExtension({
    port,
    handlers: Object.fromEntries(methods.map((method) => [
      method,
      (params) => handlers.dispatch(method, params, { clientName: "codex-test" })
    ]))
  });
  await extension.connect();
  await extension.waitForPairing();

  const bridge = new BridgeClient({
    socketPath: context.socketPath,
    pairingKey: TEST_KEY,
    clientName: "codex-test",
    clientVersion: "0.1.0-test",
    defaultTimeoutMs: 5000
  });
  await bridge.connect();
  const { server } = createServer({ client: bridge, config, logger: () => {} });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const sdk = new Client({ name: "integration-client", version: "0.1.0" }, { capabilities: {} });
  await sdk.connect(clientTransport);

  return {
    context,
    calls,
    api,
    approval,
    store,
    extension,
    bridge,
    sdk,
    handlers,
    async siteId() {
      const sites = await handlers.dispatch("site.list", {});
      return sites.sites[0].site_id;
    },
    async stop() {
      await sdk.close().catch(() => {});
      bridge.close();
      extension.close();
      await context.stop();
    }
  };
}

test("end to end: AI queries sites, pods and redacted logs through the real bridge stack", async () => {
  const stack = await bootStack();
  try {
    const tools = await stack.sdk.listTools();
    assert.ok(tools.tools.length >= 45);

    const sites = await stack.sdk.callTool({ name: "rancher_list_sites", arguments: {} });
    const sitesPayload = JSON.parse(sites.content[0].text);
    assert.equal(sitesPayload.sites.length, 1);
    assert.match(sitesPayload.sites[0].site_id, /^site-/);
    const siteId = sitesPayload.sites[0].site_id;

    const pods = await stack.sdk.callTool({
      name: "rancher_list_pods",
      arguments: { site_id: siteId, cluster_id: "c-m-prod", namespace: "payment" }
    });
    const podsPayload = JSON.parse(pods.content[0].text);
    assert.equal(podsPayload.pods.length, 3);
    assert.equal(podsPayload.abnormal, 3);

    const logs = await stack.sdk.callTool({
      name: "rancher_get_pod_logs",
      arguments: { site_id: siteId, cluster_id: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-abc12", tail_lines: 50 }
    });
    const logsPayload = JSON.parse(logs.content[0].text);
    assert.ok(logsPayload.logs.includes("ERROR upstream timeout"));
    assert.equal(logsPayload.truncated, false);
    assert.ok(logsPayload.redacted.length >= 1);
    assert.ok(!logsPayload.logs.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature"), "日志必须脱敏后才交给 AI");

    const warnings = await stack.sdk.callTool({
      name: "rancher_get_recent_warning_events",
      arguments: { site_id: siteId, cluster_id: "c-m-prod", namespace: "payment" }
    });
    const warningsPayload = JSON.parse(warnings.content[0].text);
    assert.equal(warningsPayload.events[0].reason, "Unhealthy");

    const records = await stack.context.audit.recent(50);
    assert.ok(records.length >= 4, `Daemon 应记录每次调用，实际 ${records.length}`);
    assert.ok(records.every((record) => !record.logs && !record.cookie && !record.token));
    assert.ok(records.every((record) => record.timestamp));
    assert.ok(records.some((record) => record.tool_name === "pod.list"));
  } finally {
    await stack.stop();
  }
});

test("end to end: write tool waits for approval, then executes exactly once", async () => {
  const stack = await bootStack();
  try {
    const siteId = await stack.siteId();
    const started = Date.now();
    const result = await stack.sdk.callTool({
      name: "rancher_restart_deployment",
      arguments: { site_id: siteId, cluster_id: "c-m-prod", namespace: "payment", name: "payment-api" }
    });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.approval, "approved");
    assert.equal(payload.result.state, "succeeded");
    assert.ok(Date.now() - started < 10000);
    assert.equal(stack.calls.filter((call) => call.method === "PATCH").length, 1);
    assert.equal(stack.approval.views.length, 1, "审批页应只被打开一次");
    assert.equal(stack.approval.views[0].resourceName, "payment-api");
    assert.equal(stack.approval.views[0].risk, "medium");
    assert.equal(stack.api.state.deployment.spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"] !==
      fixtures.DEPLOYMENT.spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"], true);

    await assert.rejects(
      stack.bridge.call("operation.commit", { operationId: payload.operation_id, digest: payload.preview.digest }),
      (error) => /终态|重复/.test(error.message)
    );
    assert.equal(stack.calls.filter((call) => call.method === "PATCH").length, 1);
  } finally {
    await stack.stop();
  }
});

test("end to end: user rejection blocks execution", async () => {
  const rejecting = await bootStack({ decision: "reject" });
  try {
    const siteId = await rejecting.siteId();
    const result = await rejecting.sdk.callTool({
      name: "rancher_scale_deployment",
      arguments: { site_id: siteId, cluster_id: "c-m-prod", namespace: "payment", name: "payment-api", replicas: 0 }
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /OPERATION_REJECTED/);
    assert.equal(rejecting.calls.some((call) => call.method === "PATCH"), false);
  } finally {
    await rejecting.stop();
  }
});

test("end to end: changed resourceVersion returns STALE_RESOURCE and skips the patch", async () => {
  const stale = await bootStack();
  try {
    const siteId = await stale.siteId();
    const preview = await stale.bridge.call("operation.preview", {
      siteId, clusterId: "c-m-prod", namespace: "payment", name: "payment-api", operation: "restart"
    });
    // 模拟用户确认期间别的发布改了资源。
    stale.api.state.deployment.metadata.resourceVersion = "5555";
    await assert.rejects(
      stale.bridge.call("operation.commit", { operationId: preview.operation_id, digest: preview.digest }),
      (error) => error.code === "STALE_RESOURCE" || /变化/.test(error.message)
    );
    assert.equal(stale.calls.some((call) => call.method === "PATCH"), false);
  } finally {
    await stale.stop();
  }
});

test("end to end: bridge disconnect surfaces BRIDGE_DISCONNECTED with the checklist", async () => {
  const stack = await bootStack();
  try {
    stack.extension.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const result = await stack.sdk.callTool({ name: "rancher_list_sites", arguments: {} });
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /BRIDGE_DISCONNECTED/);
    assert.match(text, /Chrome/);
    assert.match(text, /配对/);
  } finally {
    await stack.stop();
  }
});

test("end to end: MCP resources resolve through the bridge", async () => {
  const stack = await bootStack();
  try {
    const siteId = await stack.siteId();
    const read = await stack.sdk.readResource({ uri: `rancher://sites/${siteId}/clusters` });
    const payload = JSON.parse(read.contents[0].text);
    assert.equal(payload.clusters.length, 2);
    assert.equal(payload.permission, "granted");
  } finally {
    await stack.stop();
  }
});

test("end to end: the real rancher-mcp stdio entry registers tools and reports bridge state", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { socketPath: socketPathFor } = await import("../mcp/config/paths.js");
  const { stopDaemon } = await import("../mcp/daemon/process-manager.js");

  const home = await mkdtemp(path.join(tmpdir(), "rm-stdio-"));
  const configDir = path.join(home, "Library", "Application Support", "rancher-mcp");
  await mkdir(configDir, { recursive: true });
  const key = "a".repeat(64);
  const port = await getFreePort();
  await writeFile(
    path.join(configDir, "config.json"),
    `${JSON.stringify({ port, pairingKey: key, extensionId: "", permissions: { operations: false, terminal: false }, limits: {}, idleTimeoutMinutes: 0 })}\n`,
    { mode: 0o600 }
  );
  const env = { ...process.env, HOME: home };
  delete env.XDG_RUNTIME_DIR;
  delete env.XDG_CONFIG_HOME;
  const socketPath = socketPathFor({ platform: process.platform, env, home });
  let client = null;
  try {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["mcp/bin/rancher-mcp.js", "mcp"],
      env,
      cwd: path.resolve(new URL("../", import.meta.url).pathname),
      stderr: "pipe"
    });
    client = new Client({ name: "stdio-integration", version: "0.1.0" }, { capabilities: {} });
    await client.connect(transport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, TOOL_INVENTORY.length);

    const result = await client.callTool({ name: "rancher_list_sites", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /BRIDGE_DISCONNECTED/);
    assert.match(result.content[0].text, /rancher-mcp init|配对/);
  } finally {
    if (client) await client.close().catch(() => {});
    await stopDaemon({ socketPath, config: { pairingKey: key } }).catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});
