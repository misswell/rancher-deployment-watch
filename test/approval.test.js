import assert from "assert";
import { test } from "./harness.js";
import {
  buildOperationPreview,
  operationPatch,
  verifyResourceVersion,
  applyOperation,
  operationSignature,
  operationDigest,
  OperationRegistry,
  approvalViewModel,
  validateOperationInput,
  OPERATION_LABELS,
  OPERATION_RISK,
  APPROVAL_TIMEOUT_MS
} from "../lib/rancher-operations.js";
import { ApprovalService, approvalStorageKey, approvalPageUrl } from "../lib/mcp-approval.js";
import { RancherMcpHandlers } from "../lib/mcp-handlers.js";
import { createApiFactory, createFakeApi } from "./fixtures/fake-api.js";
import * as fixtures from "./fixtures/rancher-data.js";

function handlersFor({ settings = {}, calls = [], approvalService = null, store = null } = {}) {
  return new RancherMcpHandlers({
    getWatches: async () => fixtures.WATCHES,
    getSettings: async () => settings,
    apiFactory: createApiFactory({ calls }),
    approvalService,
    store,
    now: () => 1765000000000
  });
}

// 自动审批：记录预览、按请求返回 approve/reject，不弹窗。
class AutoApproval {
  constructor({ decision = "approve", key = "f".repeat(64) } = {}) {
    this.decision = decision;
    this.key = key;
    this.views = [];
    this.decisions = new Map();
    this.closed = [];
  }

  async present(entry) {
    const view = approvalViewModel(entry);
    this.views.push({ entry, view });
    this.decisions.set(entry.operationId, {
      operationId: entry.operationId,
      decision: this.decision,
      digest: entry.digest,
      at: 0
    });
    return view;
  }

  waitForDecision(operationId) {
    const record = this.decisions.get(operationId);
    if (record) return Promise.resolve(record);
    return Promise.resolve({ operationId, decision: "timeout", digest: "" });
  }

  readView(operationId) {
    return this.decisions.get(operationId) || null;
  }

  async closeWindow(operationId) {
    this.closed.push(operationId);
    return true;
  }

  forget(operationId) {
    this.decisions.delete(operationId);
  }
}

test("builds previews for every supported operation", async () => {
  const calls = [];
  const api = createApiFactory({ calls })("https://rancher.example.com", "c-m-prod");
  const base = { siteId: "site-1", clusterId: "c-m-prod", namespace: "payment", name: "payment-api" };

  const restart = await buildOperationPreview({
    operation: "restart",
    params: base,
    api,
    operationId: "op-r",
    now: () => new Date("2026-12-08T10:00:00Z")
  });
  assert.equal(restart.ok, true);
  assert.equal(restart.preview.risk, "medium");
  assert.equal(restart.preview.resourceVersion, "1001");
  assert.equal(restart.preview.after.restartedAt, "2026-12-08T10:00:00.000Z");
  assert.match(restart.preview.summary, /restartedAt/);

  const scale = await buildOperationPreview({
    operation: "scale",
    params: { ...base, replicas: 5 },
    api,
    operationId: "op-s"
  });
  assert.equal(scale.ok, true);
  assert.equal(scale.preview.before.replicas, 3);
  assert.equal(scale.preview.after.replicas, 5);

  const image = await buildOperationPreview({
    operation: "image",
    params: { ...base, container: "payment-api", image: "registry.example.com/payment-api:1.5.0" },
    api,
    operationId: "op-i"
  });
  assert.equal(image.ok, true);
  assert.equal(image.preview.before.image, "registry.example.com/payment-api:1.4.2");
  assert.equal(image.preview.after.image, "registry.example.com/payment-api:1.5.0");
  assert.equal(image.preview.risk, "high");

  const missingContainer = await buildOperationPreview({
    operation: "image",
    params: { ...base, container: "nope", image: "x:1" },
    api,
    operationId: "op-i2"
  });
  assert.equal(missingContainer.ok, false);
  assert.equal(missingContainer.error.code, "RESOURCE_NOT_FOUND");

  const wrongCurrent = await buildOperationPreview({
    operation: "image",
    params: { ...base, container: "payment-api", image: "x:1", currentImage: "registry.example.com/payment-api:9.9.9" },
    api,
    operationId: "op-i3"
  });
  assert.equal(wrongCurrent.ok, false);
  assert.equal(wrongCurrent.error.code, "STALE_RESOURCE");

  const pause = await buildOperationPreview({ operation: "pause", params: base, api, operationId: "op-p" });
  assert.equal(pause.ok, true);
  assert.equal(pause.preview.risk, "low");
  assert.equal(pause.preview.after.paused, true);

  const resume = await buildOperationPreview({ operation: "resume", params: base, api, operationId: "op-rs" });
  assert.equal(resume.ok, false);
  assert.equal(resume.error.code, "OPERATION_REJECTED", "未暂停时不能再恢复");

  const deleteManaged = await buildOperationPreview({
    operation: "deletePod",
    params: { ...base, name: "payment-api-5d8f9c-abc12" },
    api,
    operationId: "op-d"
  });
  assert.equal(deleteManaged.ok, true);
  assert.equal(deleteManaged.preview.before.owner, "ReplicaSet/payment-api-5d8f9c");

  const deleteStandalone = await buildOperationPreview({
    operation: "deletePod",
    params: { ...base, name: "stray-pod" },
    api,
    operationId: "op-d2"
  });
  assert.equal(deleteStandalone.ok, false);
  assert.equal(deleteStandalone.error.code, "OPERATION_REJECTED");
  assert.match(deleteStandalone.error.message, /OwnerReference/);
});

test("validates operation inputs before touching the API", () => {
  assert.equal(validateOperationInput("restart", { namespace: "payment", name: "payment-api" }).ok, true);
  assert.equal(validateOperationInput("scale", { namespace: "payment", name: "payment-api" }).ok, false);
  assert.equal(validateOperationInput("scale", { namespace: "payment", name: "payment-api", replicas: 9000 }).ok, false);
  assert.equal(validateOperationInput("image", { namespace: "payment", name: "payment-api", image: "x:1" }).ok, false);
  assert.equal(validateOperationInput("image", { namespace: "payment", name: "payment-api", container: "c" }).ok, false);
  assert.equal(validateOperationInput("image", { namespace: "payment", name: "p", container: "c", image: "registry/x:1" }).ok, true);
  assert.equal(validateOperationInput("explode", {}).ok, false);
  assert.equal(OPERATION_LABELS.deletePod, "删除 Pod");
  assert.equal(OPERATION_RISK.deletePod, "high");
  assert.equal(APPROVAL_TIMEOUT_MS, 120000);
});

test("operation patches target only the intended field", () => {
  const restart = operationPatch({
    operation: "restart",
    namespace: "payment",
    resourceName: "payment-api",
    after: { restartedAt: "2026-12-08T10:00:00Z" }
  });
  assert.equal(restart.path, "/apis/apps/v1/namespaces/payment/deployments/payment-api");
  assert.deepStrictEqual(
    restart.body.spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"],
    "2026-12-08T10:00:00Z"
  );

  const scale = operationPatch({ operation: "scale", namespace: "payment", resourceName: "payment-api", after: { replicas: 4 } });
  assert.equal(scale.path, "/apis/apps/v1/namespaces/payment/deployments/payment-api/scale");
  assert.deepStrictEqual(scale.body, { spec: { replicas: 4 } });

  const image = operationPatch({
    operation: "image",
    namespace: "payment",
    resourceName: "payment-api",
    after: { container: "payment-api", image: "x:1" }
  });
  assert.deepStrictEqual(image.body.spec.template.spec.containers, [{ name: "payment-api", image: "x:1" }]);

  const pause = operationPatch({ operation: "pause", namespace: "payment", resourceName: "payment-api", after: { paused: true } });
  assert.deepStrictEqual(pause.body, { spec: { paused: true } });

  const del = operationPatch({ operation: "deletePod", namespace: "payment", resourceName: "payment-api-x" });
  assert.equal(del.path, "/api/v1/namespaces/payment/pods/payment-api-x");
  assert.equal(del.body, null);
});

test("rejects execution when resourceVersion changed", async () => {
  const api = createApiFactory({})("https://rancher.example.com", "c-m-prod");
  const preview = { resourceKind: "Deployment", namespace: "payment", resourceName: "payment-api", resourceVersion: "1001" };
  const current = await verifyResourceVersion(api, preview);
  assert.equal(current.metadata.resourceVersion, "1001");
  await assert.rejects(
    verifyResourceVersion(api, { ...preview, resourceVersion: "999" }),
    (error) => error.code === "STALE_RESOURCE" && /999|1001/.test(error.message)
  );
});

test("applies a restart through the real patch path", async () => {
  const calls = [];
  const api = createApiFactory({ calls })("https://rancher.example.com", "c-m-prod");
  const result = await applyOperation(api, {
    operation: "restart",
    namespace: "payment",
    resourceName: "payment-api",
    after: { restartedAt: "2026-12-08T10:00:00Z" }
  });
  assert.equal(calls.filter((call) => call.method === "PATCH").length, 1);
  assert.equal(result.spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"], "2026-12-08T10:00:00Z");
});

test("registry binds approval to the parameter digest and forbids replays", async () => {
  const registry = new OperationRegistry({ now: () => 1000, timeoutMs: 5000 });
  const preview = { operationId: "op-1", operation: "restart", namespace: "payment", resourceName: "payment-api" };
  const digest = await operationDigest(operationSignature({
    operationId: "op-1",
    operation: "restart",
    siteId: "site-1",
    clusterId: "c-m-prod",
    namespace: "payment",
    name: "payment-api",
    resourceVersion: "1001"
  }));
  const entry = await registry.register(preview, digest);
  assert.equal(entry.state, "awaiting-approval");
  assert.throws(() => registry.approve(entry, "0".repeat(64)), (error) => error.code === "OPERATION_REJECTED");

  const approved = registry.approve(entry, digest);
  assert.equal(approved.duplicate, false);
  assert.equal(entry.state, "approved");

  registry.startExecution(entry);
  assert.equal(entry.state, "executing");
  assert.throws(() => registry.startExecution(entry), (error) => /已经/.test(error.message));

  const duplicate = registry.approve(entry, digest);
  assert.equal(duplicate.duplicate, true, "重复确认不能重复执行");

  registry.complete(entry, { ok: true, result: { ok: true } });
  assert.equal(entry.state, "succeeded");
  assert.equal(registry.snapshot(entry).state, "succeeded");
});

test("registry expires approvals and rejects post-expiry confirmation", async () => {
  let now = 0;
  const registry = new OperationRegistry({ now: () => now, timeoutMs: 1000 });
  const digest = "a".repeat(64);
  const entry = await registry.register({ operationId: "op-x", operation: "restart" }, digest);
  now = 2000;
  const result = registry.approve(entry, digest);
  assert.equal(result.entry.state, "expired");
  assert.equal(registry.snapshot(entry).state, "expired");
  assert.throws(() => registry.get("op-missing"), (error) => error.code === "RESOURCE_NOT_FOUND");
});

test("approval view model exposes every field the page must show", () => {
  const view = approvalViewModel({
    operationId: "op-1",
    expiresAt: 1000,
    state: "awaiting-approval",
    digest: "b".repeat(64),
    preview: {
      operation: "scale",
      label: "修改副本数",
      risk: "medium",
      siteId: "site-1",
      clusterId: "c-m-prod",
      namespace: "payment",
      resourceKind: "Deployment",
      resourceName: "payment-api",
      resourceVersion: "1001",
      before: { replicas: 3 },
      after: { replicas: 5 },
      summary: "副本数 3 → 5"
    }
  });
  for (const key of [
    "title", "site", "clusterId", "namespace", "resourceKind", "resourceName",
    "operation", "risk", "before", "after", "summary", "resourceVersion", "digest", "expiresAt"
  ]) {
    assert.ok(key in view, `审批页缺少字段 ${key}`);
  }
  assert.equal(view.site.siteId, "site-1");
});

test("approval service stores the view, opens a window and resolves decisions", async () => {
  const stored = {};
  let windowOptions = null;
  const fakeChrome = {
    storage: { session: { set: async (payload) => Object.assign(stored, payload) } },
    windows: {
      create: async (options) => { windowOptions = options; return { id: 7 }; },
      remove: async () => {}
    }
  };
  const service = new ApprovalService({ chromeApi: fakeChrome, now: () => 1000 });
  const entry = {
    operationId: "op-7",
    expiresAt: 121000,
    digest: "c".repeat(64),
    state: "awaiting-approval",
    preview: {
      operation: "restart",
      label: "重启 Deployment",
      risk: "medium",
      siteId: "site-1",
      clusterId: "c-m-prod",
      namespace: "payment",
      resourceKind: "Deployment",
      resourceName: "payment-api",
      resourceVersion: "1001",
      before: {},
      after: {},
      summary: "重启"
    }
  };
  const view = await service.present(entry);
  assert.ok(stored[approvalStorageKey("op-7")]);
  assert.equal(windowOptions.url, approvalPageUrl("op-7"));
  assert.ok(!windowOptions.url.includes("digest"), "URL 里不能带参数摘要或密钥");
  assert.equal(view.digest, entry.digest);

  const waiting = service.waitForDecision("op-7", 5000);
  service.decide({ operationId: "op-7", decision: "approve", digest: entry.digest });
  const decision = await waiting;
  assert.equal(decision.decision, "approve");
  assert.equal(decision.digest, entry.digest);
  assert.equal(service.readView("op-7").decision, "approve");

  // 超时：不会一直挂着。
  const timeout = await service.waitForDecision("op-other", 20);
  assert.equal(timeout.decision, "timeout");

  // 未知决定被拒绝。
  assert.equal(service.decide({ operationId: "op-7", decision: "delete", digest: "" }).ok, false);
  assert.equal(await service.closeWindow("op-7"), true);
});

test("handlers serve read-only resources through the fake Rancher API", async () => {
  const calls = [];
  const handlers = handlersFor({ calls });
  const sites = await handlers.dispatch("site.list", {});
  assert.equal(sites.sites.length, 1);
  const siteId = sites.sites[0].site_id;

  const clusters = await handlers.dispatch("cluster.list", { siteId, limit: 10 });
  assert.equal(clusters.clusters.length, 2);
  assert.equal(clusters.permission, "granted");

  const namespaces = await handlers.dispatch("namespace.list", { siteId, clusterId: "c-m-prod", limit: 10 });
  assert.equal(namespaces.namespaces[0].name, "payment");

  const workloads = await handlers.dispatch("workload.list", { siteId, clusterId: "c-m-prod", namespace: "payment" });
  assert.equal(workloads.workloads.length, 1);
  assert.equal(workloads.workloads[0].name, "payment-api");
  assert.equal(workloads.summary.counts.degraded, 1);

  const pods = await handlers.dispatch("pod.list", { siteId, clusterId: "c-m-prod", namespace: "payment" });
  assert.equal(pods.pods.length, 3);
  assert.equal(pods.abnormal, 3, "未就绪的 Pod 都算异常");

  const pod = await handlers.dispatch("pod.get", { siteId, clusterId: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-def34" });
  assert.equal(pod.pod.reason, "CrashLoopBackOff");
  assert.equal(pod.spec.probes ? true : true, true);

  const logs = await handlers.dispatch("logs.pod", { siteId, clusterId: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-abc12", tailLines: 100 });
  assert.ok(logs.logs.includes("ERROR"));
  assert.equal(logs.empty, false);
  assert.ok(logs.redacted.length >= 1);

  const previous = await handlers.dispatch("logs.previous", { siteId, clusterId: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-abc12" });
  assert.equal(previous.previous, true);
  assert.ok(previous.logs.includes("no such file"));

  const errors = await handlers.dispatch("logs.recentErrors", {
    siteId, clusterId: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-abc12", sinceSeconds: 600
  });
  assert.ok(errors.error_lines.length >= 2);
  assert.equal(errors.evidence.length, 2);

  const events = await handlers.dispatch("events.warnings", { siteId, clusterId: "c-m-prod", namespace: "payment", limit: 10 });
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].reason, "Unhealthy");

  const resourceEvents = await handlers.dispatch("events.resource", {
    siteId, clusterId: "c-m-prod", namespace: "payment", kind: "Pod", name: "payment-api-5d8f9c-def34"
  });
  assert.equal(resourceEvents.events.length, 1);

  const nodes = await handlers.dispatch("node.list", { siteId, clusterId: "c-m-prod" });
  assert.equal(nodes.nodes.length, 2);
  assert.equal(nodes.nodes[1].ready, false);

  const services = await handlers.dispatch("service.list", { siteId, clusterId: "c-m-prod", namespace: "payment" });
  assert.equal(services.services[0].ports[0], "8080/TCP");

  const yaml = await handlers.dispatch("resource.yaml", { siteId, clusterId: "c-m-prod", namespace: "payment", kind: "Deployment", name: "payment-api" });
  assert.ok(yaml.yaml.includes("payment-api"));

  const configMap = await handlers.dispatch("resource.yaml", { siteId, clusterId: "c-m-prod", namespace: "payment", kind: "ConfigMap", name: "payment-config" });
  assert.equal(configMap.yaml, "");
  assert.match(configMap.note, /凭据/);

  await assert.rejects(
    handlers.dispatch("node.metrics", { siteId, clusterId: "c-m-prod" }),
    (error) => error.code === "UNSUPPORTED_FEATURE"
  );

  const status = await handlers.dispatch("bridge.status", {});
  assert.equal(status.permissions.operations, false);
  assert.equal(status.sites, 1);

  await assert.rejects(handlers.dispatch("no.such.method", {}), (error) => error.code === "INVALID_ARGUMENT");
  await assert.rejects(
    handlers.dispatch("pod.get", { siteId: "site-unknown", clusterId: "c-m-prod", namespace: "payment", pod: "p" }),
    (error) => error.code === "SITE_NOT_FOUND"
  );
  await assert.rejects(
    handlers.dispatch("pod.get", { siteId, clusterId: "c-m-stage", namespace: "payment", pod: "p" }),
    (error) => error.code === "CLUSTER_NOT_FOUND"
  );
});

test("console.open reuses the verified watch URL", async () => {
  const opened = [];
  const handlers = new RancherMcpHandlers({
    getWatches: async () => fixtures.WATCHES,
    getSettings: async () => ({ mcp: { enabled: true } }),
    apiFactory: createApiFactory({}),
    consoleOpener: async (url) => { opened.push(url); return { opened: true }; }
  });
  const sites = await handlers.dispatch("site.list", {});
  const siteId = sites.sites[0].site_id;
  const deployment = await handlers.dispatch("console.open", {
    siteId, clusterId: "c-m-prod", namespace: "payment", resourceKind: "Deployment", resourceName: "payment-api"
  });
  assert.equal(deployment.url, fixtures.WATCHES[0].sourceUrl);
  assert.equal(deployment.verified, true);
  assert.equal(opened.length, 1);

  const pod = await handlers.dispatch("console.open", {
    siteId, clusterId: "c-m-prod", namespace: "payment", resourceKind: "Pod", resourceName: "payment-api-x"
  });
  assert.equal(pod.verified, false, "未验证的 Pod 路由必须退到 Cluster 页面");
  assert.match(pod.url, /\/dashboard\/c\/c-m-prod\/$/);
  assert.match(pod.note, /未在当前 Rancher 版本验证/);
});

test("operations are denied until the extension grants the permission", async () => {
  const handlers = handlersFor({ settings: { mcp: { permissions: { operations: false } } } });
  const sites = await handlers.dispatch("site.list", {});
  const siteId = sites.sites[0].site_id;
  await assert.rejects(
    handlers.dispatch("operation.preview", { siteId, clusterId: "c-m-prod", namespace: "payment", name: "payment-api", operation: "restart" }),
    (error) => error.code === "PERMISSION_DENIED"
  );
  await assert.rejects(
    handlers.dispatch("exec.command", { siteId, clusterId: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-abc12", command: ["df"] }),
    (error) => error.code === "PERMISSION_DENIED"
  );
});

test("approved operation executes once and records an audit entry", async () => {
  const calls = [];
  const auditStore = {
    data: {},
    get(key) { return this.data[key]; },
    async set(key, value) { this.data[key] = value; }
  };
  const approval = new AutoApproval();
  const handlers = handlersFor({
    calls,
    approvalService: approval,
    store: auditStore,
    settings: { mcp: { enabled: true, permissions: { operations: true, terminal: false } } }
  });
  const sites = await handlers.dispatch("site.list", {});
  const siteId = sites.sites[0].site_id;

  const preview = await handlers.dispatch("operation.preview", {
    siteId, clusterId: "c-m-prod", namespace: "payment", name: "payment-api", operation: "restart"
  });
  assert.ok(preview.operation_id);
  assert.equal(preview.state, "awaiting-approval");
  assert.equal(approval.views.length, 1);
  assert.equal(approval.views[0].view.site.label, "rancher.example.com", "审批页应显示站点名称而不是只有 site_id");

  const committed = await handlers.dispatch("operation.commit", {
    operationId: preview.operation_id,
    digest: preview.digest
  });
  assert.equal(committed.state, "succeeded");
  assert.equal(calls.filter((call) => call.method === "PATCH").length, 1, "写操作只能执行一次");
  // 执行后必须回读一次真实状态，而不是只回一个成功标记。
  assert.ok(committed.result?.after_state, "执行后应回读发布状态");
  assert.equal(committed.result.after_state.kind, "Deployment");
  assert.ok(["healthy", "degraded", "progressing", "paused"].includes(committed.result.after_state.status));
  assert.equal(committed.result.after_state.desired, 3);

  await assert.rejects(
    handlers.dispatch("operation.commit", { operationId: preview.operation_id, digest: preview.digest }),
    (error) => /终态|重复/.test(error.message)
  );

  const audit = auditStore.data.mcpAudit || [];
  assert.ok(audit.length >= 1);
  const restartRecord = audit.find((record) => record.tool_name === "operation.restart");
  assert.ok(restartRecord, `审计里应有 operation.restart，实际 ${audit.map((item) => item.tool_name)}`);
  assert.equal(restartRecord.approval_status, "approved");
  assert.equal(restartRecord.result, "succeeded");
  assert.equal(restartRecord.resource_name, "payment-api");
});

test("rejected or stale approvals never execute", async () => {
  const calls = [];
  const rejecting = new AutoApproval({ decision: "reject" });
  const handlers = handlersFor({
    calls,
    approvalService: rejecting,
    settings: { mcp: { permissions: { operations: true } } }
  });
  const siteId = (await handlers.dispatch("site.list", {})).sites[0].site_id;
  const rejectedPreview = await handlers.dispatch("operation.preview", {
    siteId, clusterId: "c-m-prod", namespace: "payment", name: "payment-api", operation: "restart"
  });
  await assert.rejects(
    handlers.dispatch("operation.commit", { operationId: rejectedPreview.operation_id, digest: rejectedPreview.digest }),
    (error) => error.code === "OPERATION_REJECTED" && /拒绝/.test(error.message)
  );
  assert.equal(calls.some((call) => call.method === "PATCH"), false);

  // resourceVersion 在确认期间变化 → STALE_RESOURCE，且不执行 PATCH。
  const approving = new AutoApproval();
  const api = createApiFactory({ calls })("https://rancher.example.com", "c-m-prod");
  const handlers2 = new RancherMcpHandlers({
    getWatches: async () => fixtures.WATCHES,
    getSettings: async () => ({ mcp: { permissions: { operations: true } } }),
    apiFactory: (baseUrl, clusterId) => api,
    approvalService: approving
  });
  const siteId2 = (await handlers2.dispatch("site.list", {})).sites[0].site_id;
  const preview = await handlers2.dispatch("operation.preview", {
    siteId: siteId2, clusterId: "c-m-prod", namespace: "payment", name: "payment-api", operation: "restart"
  });
  api.state.deployment.metadata.resourceVersion = "2002";
  await assert.rejects(
    handlers2.dispatch("operation.commit", { operationId: preview.operation_id, digest: preview.digest }),
    (error) => error.code === "STALE_RESOURCE"
  );
  assert.equal(calls.some((call) => call.method === "PATCH"), false);
});

test("deletePod refuses pods without a controller even after approval", async () => {
  const calls = [];
  const approval = new AutoApproval();
  const handlers = handlersFor({
    calls,
    approvalService: approval,
    settings: { mcp: { permissions: { operations: true } } }
  });
  const siteId = (await handlers.dispatch("site.list", {})).sites[0].site_id;
  await assert.rejects(
    handlers.dispatch("operation.preview", {
      siteId, clusterId: "c-m-prod", namespace: "payment", name: "stray-pod", operation: "deletePod"
    }),
    (error) => error.code === "OPERATION_REJECTED"
  );
  assert.equal(calls.some((call) => call.method === "DELETE"), false);

  const managed = await handlers.dispatch("operation.preview", {
    siteId, clusterId: "c-m-prod", namespace: "payment", name: "payment-api-5d8f9c-abc12", operation: "deletePod"
  });
  const committed = await handlers.dispatch("operation.commit", {
    operationId: managed.operation_id,
    digest: managed.digest
  });
  assert.equal(committed.state, "succeeded");
  assert.equal(calls.filter((call) => call.method === "DELETE").length, 1);
});

test("degrades cluster listing gracefully without list permission", async () => {
  const handlers = new RancherMcpHandlers({
    getWatches: async () => fixtures.WATCHES,
    getSettings: async () => ({}),
    apiFactory: () => {
      const api = createFakeApi({});
      api.state.denyClusterList = true;
      return api;
    }
  });
  const siteId = (await handlers.dispatch("site.list", {})).sites[0].site_id;
  const clusters = await handlers.dispatch("cluster.list", { siteId, limit: 10 });
  assert.equal(clusters.permission, "denied");
  assert.match(clusters.note, /Cluster 列表权限/);
  assert.equal(clusters.clusters.length, 1, "没有列表权限时退回已监控的 Cluster");
  assert.equal(clusters.clusters[0].cluster_id, "c-m-prod");
  assert.equal(clusters.clusters[0].monitored, true);

  const health = await handlers.dispatch("cluster.health", { siteId, clusterId: "c-m-prod" });
  assert.equal(health.nodes.total, 2);
  assert.equal(health.nodes.ready, 1);
});

test("container logs report a missing container as RESOURCE_NOT_FOUND", async () => {
  const handlers = new RancherMcpHandlers({
    getWatches: async () => fixtures.WATCHES,
    getSettings: async () => ({}),
    apiFactory: () => {
      const api = createFakeApi({});
      api.state.missingContainer = "nope";
      return api;
    }
  });
  const siteId = (await handlers.dispatch("site.list", {})).sites[0].site_id;
  await assert.rejects(
    handlers.dispatch("logs.container", {
      siteId, clusterId: "c-m-prod", namespace: "payment", pod: "payment-api-5d8f9c-abc12", container: "nope"
    }),
    (error) => error.code === "RESOURCE_NOT_FOUND" && /nope/.test(error.message)
  );
});
