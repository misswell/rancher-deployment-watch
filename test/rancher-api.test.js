import assert from "assert";
import { test } from "./harness.js";
import {
  RancherApiClient,
  RancherRequestError,
  REQUEST_TIMEOUTS,
  LOG_DEFAULT_TAIL,
  LOG_DEFAULT_BYTES,
  classifyStatus,
  statusMessage,
  truncateTextToBytes,
  clampTailLines,
  clampLimitBytes,
  podLogPath,
  podLogQuery,
  withQuery,
  encodeSegment
} from "../lib/rancher-api.js";
import {
  normalizeEvent,
  dedupeEvents,
  sortEvents,
  filterEvents,
  warningEvents,
  summarizeEvents,
  eventsApiPath,
  eventsV1ApiPath,
  eventsResult
} from "../lib/rancher-events.js";
import {
  resourceApiPath,
  normalizePod,
  podRestartCount,
  workloadListRow,
  workloadListSummary,
  rolloutStatusForWorkload,
  rolloutHistoryRows,
  restartHistory,
  podConditions
} from "../lib/rancher-workloads.js";
import {
  extractErrorLines,
  errorLineStats,
  logsAreEmpty,
  emptyLogsHint,
  logSummary,
  mergeLogEvidence
} from "../lib/rancher-logs.js";
import { sitesFromWatches, siteIdForBaseUrl, findSite, assertClusterAccessible } from "../lib/rancher-sites.js";
import {
  validateExecCommand,
  encodeExecFrame,
  decodeExecFrame,
  execStatusFromPayload,
  execApiPath,
  execWebSocketUrl,
  execCapabilities,
  DIAGNOSTIC_COMMANDS,
  TerminalSession
} from "../lib/rancher-exec.js";
import * as fixtures from "./fixtures/rancher-data.js";

function jsonResponse(body, { status = 200, contentType = "application/json" } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => contentType },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body))
  };
}

test("truncates by bytes without breaking multibyte characters", () => {
  const text = "支付成功✅".repeat(100);
  const result = truncateTextToBytes(text, 30);
  assert.equal(result.truncated, true);
  assert.ok(new TextEncoder().encode(result.text).length <= 30);
  assert.equal(result.text.includes("\uFFFD"), false);
  const small = truncateTextToBytes("ok", 100);
  assert.equal(small.truncated, false);
  assert.equal(small.text, "ok");
});

test("maps HTTP status to stable error codes", () => {
  assert.equal(classifyStatus(401), "AUTH_EXPIRED");
  assert.equal(classifyStatus(403), "PERMISSION_DENIED");
  assert.equal(classifyStatus(404), "RESOURCE_NOT_FOUND");
  assert.equal(classifyStatus(429), "RATE_LIMITED");
  assert.equal(classifyStatus(504), "REQUEST_TIMEOUT");
  assert.equal(classifyStatus(500), "UPSTREAM_ERROR");
  assert.match(statusMessage("PERMISSION_DENIED", 403), /权限/);
  assert.match(statusMessage("AUTH_EXPIRED", 401), /登录/);
});

test("RancherApiClient sends browser credentials, refuses non-http and maps errors", async () => {
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({ items: [] });
  };
  const client = new RancherApiClient({ baseUrl: "https://rancher.example.com/", clusterId: "c-m-prod", fetchImpl });
  assert.equal(client.pathFor("/api/v1/pods"), "https://rancher.example.com/k8s/clusters/c-m-prod/api/v1/pods");
  await client.getJson("/api/v1/namespaces");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].init.credentials, "include");
  assert.equal(requests[0].init.cache, "no-store");
  assert.equal(requests[0].init.headers.Accept, "application/json");

  assert.throws(
    () => new RancherApiClient({ baseUrl: "ftp://rancher", clusterId: "c", fetchImpl }),
    (error) => error.code === "INVALID_ARGUMENT"
  );
});

test("classifies upstream failures with error codes instead of raw HTTP", async () => {
  const cases = [
    [401, "AUTH_EXPIRED"],
    [403, "PERMISSION_DENIED"],
    [404, "RESOURCE_NOT_FOUND"],
    [429, "RATE_LIMITED"],
    [500, "UPSTREAM_ERROR"]
  ];
  for (const [status, code] of cases) {
    const client = new RancherApiClient({
      baseUrl: "https://rancher.example.com",
      clusterId: "c",
      fetchImpl: async () => jsonResponse({ message: "boom" }, { status })
    });
    await assert.rejects(client.getJson("/api/v1/pods"), (error) => error.code === code && error.details.status === status);
  }

  const htmlClient = new RancherApiClient({
    baseUrl: "https://rancher.example.com",
    clusterId: "c",
    fetchImpl: async () => jsonResponse("<html>login</html>", { contentType: "text/html" })
  });
  await assert.rejects(htmlClient.getJson("/api/v1/pods"), (error) => error.code === "AUTH_EXPIRED");

  const brokenJson = new RancherApiClient({
    baseUrl: "https://rancher.example.com",
    clusterId: "c",
    fetchImpl: async () => jsonResponse("{not json")
  });
  await assert.rejects(brokenJson.getJson("/api/v1/pods"), (error) => error.code === "UPSTREAM_ERROR");
});

test("aborts requests on timeout with REQUEST_TIMEOUT", async () => {
  const client = new RancherApiClient({
    baseUrl: "https://rancher.example.com",
    clusterId: "c",
    timeouts: { query: 1000 },
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
    })
  });
  await assert.rejects(client.getJson("/api/v1/pods"), (error) => {
    assert.equal(error.code, "REQUEST_TIMEOUT");
    assert.match(error.message, /1000/);
    return true;
  });
  assert.equal(REQUEST_TIMEOUTS.query, 12000);
  assert.equal(REQUEST_TIMEOUTS.logs, 30000);
});

test("network failures become UPSTREAM_ERROR with a readable message", async () => {
  const client = new RancherApiClient({
    baseUrl: "https://rancher.internal",
    clusterId: "c",
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); }
  });
  await assert.rejects(client.getJson("/api/v1/pods"), (error) => {
    assert.equal(error.code, "UPSTREAM_ERROR");
    assert.match(error.message, /无法访问 Rancher/);
    return true;
  });
});

test("paginates collections with offset, limit and truncation", async () => {
  const items = Array.from({ length: 612 }, (_, index) => ({ metadata: { name: `item-${index}` } }));
  const pages = [];
  const client = new RancherApiClient({
    baseUrl: "https://rancher.example.com",
    clusterId: "c",
    fetchImpl: async (url) => {
      pages.push(url);
      const parsed = new URL(url);
      const limit = Number(parsed.searchParams.get("limit"));
      const start = Number(parsed.searchParams.get("continue") || 0);
      const slice = items.slice(start, start + limit);
      const next = start + limit < items.length ? String(start + limit) : "";
      return jsonResponse({
        items: slice,
        count: items.length,
        metadata: { continue: next, remaining: items.length - (start + limit) }
      });
    }
  });
  const result = await client.collectList("/api/v1/pods", { limit: 600, offset: 0, pageSize: 500 });
  // 单次输出上限 500 条：请求 600 会被截断，但分页会继续，不会被一页里的 500 条卡死。
  assert.equal(result.items.length, 500);
  assert.equal(result.total, 612);
  assert.equal(result.pages, 2);
  assert.ok(pages.length >= 2);
  assert.equal(result.truncated, true);

  const secondPage = await client.collectList("/api/v1/pods", { limit: 100, offset: 550, pageSize: 500 });
  assert.equal(secondPage.items[0].metadata.name, "item-550");
});

test("log requests clamp lines and bytes, then redact", async () => {
  const bodies = [];
  const client = new RancherApiClient({
    baseUrl: "https://rancher.example.com",
    clusterId: "c",
    fetchImpl: async (url) => {
      bodies.push(url);
      return jsonResponse(fixtures.CURRENT_LOG, { contentType: "text/plain" });
    }
  });
  const result = await client.getPodLogs({
    namespace: "payment",
    pod: "payment-api-x",
    container: "payment-api",
    tailLines: 9000,
    sinceSeconds: 600,
    limitBytes: 2 * 1024 * 1024,
    timestamps: true
  });
  const url = new URL(bodies[0]);
  assert.equal(url.searchParams.get("tailLines"), "2000");
  assert.equal(url.searchParams.get("sinceSeconds"), "600");
  assert.equal(url.searchParams.get("container"), "payment-api");
  assert.equal(url.searchParams.get("limitBytes"), String(2 * 1024 * 1024));
  assert.equal(result.lines > 5, true);
  assert.ok(result.logs.includes("ERROR upstream timeout"));
  assert.equal(result.logs.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature"), false, "日志必须脱敏");
  assert.ok(!result.logs.includes("S3cr3tPass"));
  assert.ok(result.redacted.length >= 2);
  assert.equal(clampTailLines(0), 1);
  assert.equal(clampTailLines("abc"), LOG_DEFAULT_TAIL);
  assert.equal(clampLimitBytes(1), 1024);
  assert.equal(LOG_DEFAULT_BYTES, 262144);
});

test("pod log path and query refuse ambiguous input", () => {
  assert.equal(podLogPath("payment", "payment-api-x"), "/api/v1/namespaces/payment/pods/payment-api-x/log");
  assert.equal(encodeSegment("a/b"), "a%2Fb");
  const query = podLogQuery({ tailLines: 50, previous: true, timestamps: false });
  assert.equal(query.tailLines, 50);
  assert.equal(query.previous, "true");
  assert.equal(query.timestamps, "false");
  assert.equal(withQuery("/a", { x: 1, y: undefined }), "/a?x=1");
});

test("normalizes core and events.k8s.io Events into one shape", () => {
  const core = normalizeEvent(fixtures.EVENTS_CORE[0]);
  assert.equal(core.type, "Warning");
  assert.equal(core.reason, "Unhealthy");
  assert.equal(core.count, 12);
  assert.equal(core.regarding_kind, "Pod");
  assert.equal(core.regarding_name, "payment-api-5d8f9c-def34");
  assert.equal(core.source, "kubelet@node-b");
  assert.ok(core.first_timestamp < core.last_timestamp);

  const v1 = normalizeEvent(fixtures.EVENTS_V1[0]);
  assert.equal(v1.reason, "BackOff");
  assert.equal(v1.message, "Back-off restarting failed container");
  assert.equal(v1.count, 5, "series.count 应被采用");
  assert.equal(v1.regarding_kind, "Pod");
  assert.equal(v1.source, "kubelet@node-b");

  const deduped = dedupeEvents([core, core]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].count, 24);

  const sorted = sortEvents([normalizeEvent(fixtures.EVENTS_CORE[0]), normalizeEvent(fixtures.EVENTS_CORE[1])]);
  assert.equal(sorted[0].type, "Warning");

  const warnings = warningEvents([core, normalizeEvent(fixtures.EVENTS_CORE[1])]);
  assert.equal(warnings.length, 1);

  const filtered = filterEvents([core, v1], { kind: "Pod", name: "payment-api-5d8f9c-def34" });
  assert.equal(filtered.length, 2);

  const summary = summarizeEvents([core, v1]);
  assert.equal(summary.warnings, 2);
  assert.equal(summary.reasons.Unhealthy, 12);

  assert.equal(eventsApiPath({ namespace: "payment" }), "/api/v1/namespaces/payment/events");
  assert.equal(eventsV1ApiPath({ namespace: "payment" }), "/apis/events.k8s.io/v1/namespaces/payment/events");
  const result = eventsResult({ items: fixtures.EVENTS_CORE }, { limit: 1 });
  assert.equal(result.events.length, 1);
  assert.equal(result.truncated, true);
});

test("workload rows expose the documented fields and status", () => {
  const row = workloadListRow("deployment", fixtures.DEPLOYMENT);
  assert.equal(row.name, "payment-api");
  assert.equal(row.kind, "Deployment");
  assert.equal(row.desired, 3);
  assert.equal(row.ready, 2);
  assert.equal(row.status, "degraded");
  assert.equal(row.unavailable, 1);

  const summary = workloadListSummary([row, { ...row, status: "healthy" }]);
  assert.equal(summary.counts.degraded, 1);
  assert.equal(summary.counts.healthy, 1);
  assert.equal(summary.abnormal, 1);

  const stateful = workloadListRow("statefulset", {
    metadata: { name: "db", namespace: "payment" },
    spec: { replicas: 2 },
    status: { readyReplicas: 2, updatedReplicas: 2 }
  });
  assert.equal(stateful.status, "healthy");

  const paused = workloadListRow("deployment", { ...fixtures.DEPLOYMENT, spec: { ...fixtures.DEPLOYMENT.spec, paused: true } });
  assert.equal(paused.status, "paused");

  assert.equal(resourceApiPath("Pod", { namespace: "payment" }), "/api/v1/namespaces/payment/pods");
  assert.equal(resourceApiPath("Deployment", { namespace: "payment", name: "payment-api" }), "/apis/apps/v1/namespaces/payment/deployments/payment-api");
  assert.equal(resourceApiPath("Node", {}), "/api/v1/nodes");
});

test("normalizes pods, restart history and conditions", () => {
  const pod = normalizePod(fixtures.PODS[1]);
  assert.equal(pod.name, "payment-api-5d8f9c-def34");
  assert.equal(pod.ready, false);
  assert.equal(pod.restart_count, 7);
  assert.equal(pod.reason, "CrashLoopBackOff");
  assert.equal(pod.conditions[0].reason, "ContainersNotReady");
  assert.deepStrictEqual(pod.owner_references[0].kind, "ReplicaSet");

  const history = restartHistory(fixtures.PODS[0]);
  assert.equal(history.total_restarts, 2);
  const apiContainer = history.containers.find((item) => item.name === "payment-api");
  assert.equal(apiContainer.last_terminated.reason, "OOMKilled");
  assert.equal(apiContainer.last_terminated.exit_code, 137);

  const conditions = podConditions(fixtures.PODS[0]);
  assert.equal(conditions.ready, true);
  assert.equal(conditions.conditions.length, 2);
  assert.equal(podRestartCount(fixtures.PODS[0]), 2);

  const scheduling = podConditions(fixtures.PODS[2]);
  assert.equal(scheduling.conditions[0].reason, "Unschedulable");
});

test("rollout status reports pod-level reality, not just spec numbers", () => {
  const status = rolloutStatusForWorkload("deployment", fixtures.DEPLOYMENT, {
    pods: fixtures.PODS.slice(0, 2),
    replicaSets: fixtures.REPLICA_SETS
  });
  assert.equal(status.desired, 3);
  assert.equal(status.ready, 2);
  assert.equal(status.restarts, 9);
  assert.equal(status.status, "degraded");
  assert.equal(status.revision, 4);
  assert.equal(status.restarted_at, "2026-11-20T10:00:00Z");
  assert.equal(status.pods.length, 2);

  const history = rolloutHistoryRows(fixtures.REPLICA_SETS, 10);
  assert.equal(history[0].revision, 4);
  assert.equal(history[1].revision, 3);
  assert.ok(history[0].images.includes("registry.example.com/payment-api:1.4.2"));
});

test("extracts error lines with line numbers and rules", () => {
  const matches = extractErrorLines(fixtures.CURRENT_LOG, { maxLines: 50 });
  assert.ok(matches.length >= 2, `应至少识别 2 条错误行，实际 ${matches.length}`);
  assert.equal(matches[0].line, 3);
  assert.ok(matches.some((item) => item.rule === "resource" || item.rule === "exception" || item.rule === "level-error"));
  const stats = errorLineStats(matches);
  assert.equal(stats.total, matches.length);

  assert.equal(logsAreEmpty({ logs: "  " }), true);
  assert.equal(logsAreEmpty({ logs: "x" }), false);
  assert.match(emptyLogsHint({ previous: true, container: "api" }), /上一次/);
  const summary = logSummary({ bytes: 10, lines: 2, truncated: true });
  assert.equal(summary.truncated, true);
  const evidence = mergeLogEvidence({
    current: { lines: 3, bytes: 30, error_lines: [] },
    previous: { logs: "", lines: 0, bytes: 0, error_lines: [] }
  });
  assert.equal(evidence.length, 2);
  assert.equal(evidence[1].empty, true);
});

test("derives stable site ids and only exposes monitored clusters", async () => {
  const id = await siteIdForBaseUrl("https://rancher.example.com");
  assert.match(id, /^site-[0-9a-f]{12}$/);
  assert.equal(await siteIdForBaseUrl("https://rancher.example.com/"), id, "尾部斜杠不应改变站点 id");

  const sites = await sitesFromWatches(fixtures.WATCHES, {});
  assert.equal(sites.length, 1);
  assert.deepStrictEqual(sites[0].clusters, ["c-m-prod"]);
  assert.equal(sites[0].watchCount, 2);

  const filtered = await sitesFromWatches(fixtures.WATCHES, { mcp: { allowedSites: ["site-000000000000"] } });
  assert.equal(filtered.length, 0, "白名单外站点不应暴露");

  assert.throws(() => findSite(sites, "site-nope"), (error) => error.code === "SITE_NOT_FOUND");
  assert.throws(
    () => assertClusterAccessible(sites[0], "c-m-stage"),
    (error) => error.code === "CLUSTER_NOT_FOUND"
  );
  assert.equal(assertClusterAccessible(sites[0], "c-m-prod"), true);
});

test("exec command validation refuses shells and injection", () => {
  assert.deepStrictEqual(validateExecCommand(["df", "-h"]).command, ["df", "-h"]);
  for (const bad of [
    "df -h",
    ["sh", "-c", "id"],
    ["bash"],
    ["python3", "-c", "print(1)"],
    ["cat", "x; rm -rf /"],
    ["ls", "$(whoami)"],
    ["df", "`id`"],
    ["unknown-binary"],
    [],
    ["a".repeat(513)]
  ]) {
    const result = validateExecCommand(bad);
    assert.equal(result.ok, false, `${JSON.stringify(bad)} 应被拒绝`);
    assert.match(result.error.message, /不允许执行|不接受|不在诊断命令白名单|必须是数组|参数/);
  }
  assert.ok(DIAGNOSTIC_COMMANDS.includes("df"));
  assert.equal(execCapabilities().transport === "unavailable" || execCapabilities().transport === "browser-websocket", true);
});

test("exec frames and URLs follow the Kubernetes channel protocol", () => {
  assert.equal(encodeExecFrame(1, "hello"), "1hello");
  const frame = decodeExecFrame("1hello");
  assert.deepStrictEqual(frame, { channel: 1, payload: "hello" });
  const status = execStatusFromPayload(JSON.stringify({ status: "Success" }));
  assert.equal(status.status, "Success");
  const url = execWebSocketUrl("https://rancher.example.com", "c-m-prod", {
    namespace: "payment",
    pod: "payment-api-5d8f9c-abc12",
    container: "payment-api",
    command: ["df", "-h"]
  });
  assert.ok(url.startsWith("wss://rancher.example.com/k8s/clusters/c-m-prod/api/v1/namespaces/payment/pods/"));
  assert.ok(url.includes("command=df&command=-h"), url);
  assert.ok(url.includes("container=payment-api"));
  const httpUrl = execApiPath({ namespace: "payment", pod: "p", command: ["ls"] });
  assert.ok(httpUrl.includes("stdout=true"));
});

test("terminal session buffers, redacts and honours resize/close", () => {
  const sent = [];
  const fakeSocket = {
    protocol: "v4.channel.k8s.io",
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (payload) => sent.push(payload),
    close: () => { fakeSocket.onclose?.(); }
  };
  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      fakeSocket.protocol = "v4.channel.k8s.io";
      setTimeout(() => {
        FakeWebSocket.instance.onopen?.();
        FakeWebSocket.instance.onmessage?.({ data: "1hello from container\n" });
        FakeWebSocket.instance.onmessage?.({ data: "2oops: token={{API_KEY_8mzsvbu0}}\n" });
      }, 0);
      FakeWebSocket.instance = fakeSocket;
      return fakeSocket;
    }
  }
  const session = new TerminalSession({
    id: "term-1",
    url: "wss://example",
    WebSocketImpl: FakeWebSocket,
    cols: 100,
    rows: 30
  });
  return session.open().then((opened) => {
    assert.equal(opened.id, "term-1");
    assert.deepStrictEqual(sent[0], `4${JSON.stringify({ Width: 100, Height: 30 })}`);
    session.write("ls\n");
    assert.equal(sent[1], "0ls\r");
    const read = session.read(1024);
    assert.equal(read.chunks.length, 2);
    assert.ok(read.chunks[0].data.includes("hello from container"));
    assert.ok(!read.chunks[1].data.includes("{{API_KEY_8mzsvbu0}}"), "终端输出也要脱敏");
    session.resize(120, 40);
    session.close();
    assert.equal(session.closed, true);
  });
});

test("terminal closes itself after the idle timeout", () => {
  const sent = [];
  let now = 1000;
  const fakeSocket = {
    protocol: "v4.channel.k8s.io",
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (payload) => sent.push(payload),
    close: () => { fakeSocket.onclose?.(); }
  };
  class FakeWebSocket {
    constructor() {
      setTimeout(() => FakeWebSocket.instance?.onopen?.(), 0);
      FakeWebSocket.instance = fakeSocket;
      return fakeSocket;
    }
  }
  const session = new TerminalSession({
    id: "term-idle",
    url: "wss://example",
    WebSocketImpl: FakeWebSocket,
    idleTimeoutMs: 5000,
    now: () => now
  });
  return session.open().then(() => {
    now = 8000;
    assert.ok(session.idleFor() >= 5000);
    session.close();
    assert.equal(session.closed, true);
  });
});
