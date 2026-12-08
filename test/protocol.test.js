import assert from "assert";
import { readFile } from "node:fs/promises";
import { createHmac } from "node:crypto";
import { test } from "./harness.js";
import {
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_METHODS,
  BRIDGE_WS_PORT,
  BRIDGE_MAX_MESSAGE_BYTES,
  BRIDGE_APPROVAL_TIMEOUT_MS,
  ERROR_CODES,
  RESOURCE_KINDS,
  WORKLOAD_KINDS,
  OPERATION_KINDS,
  methodNames,
  methodSpec,
  isMutatingMethod,
  permissionForMethod,
  timeoutForMethod,
  validateParams,
  validateEnvelope,
  createRequest,
  createResponse,
  createErrorResponse,
  createCancel,
  createHello,
  createHelloChallenge,
  createHelloOk,
  createPing,
  createPong,
  createEvent,
  pairingProofMessage,
  checkUpgradeRequest,
  extensionIdFromOrigin,
  bridgeError,
  isErrorCode,
  looksLikeUrlOrPath,
  auditOperationLabel
} from "../lib/bridge-protocol.js";
import { hmacHex, backoffDelay, newNonce } from "../lib/mcp-bridge.js";

const ROOT = new URL("../", import.meta.url);

test("declares exactly the documented error codes", () => {
  assert.deepStrictEqual(ERROR_CODES, [
    "AUTH_EXPIRED",
    "PERMISSION_DENIED",
    "SITE_NOT_FOUND",
    "CLUSTER_NOT_FOUND",
    "NAMESPACE_NOT_FOUND",
    "RESOURCE_NOT_FOUND",
    "RATE_LIMITED",
    "REQUEST_TIMEOUT",
    "BRIDGE_DISCONNECTED",
    "BRIDGE_UNPAIRED",
    "INVALID_ARGUMENT",
    "OPERATION_REJECTED",
    "STALE_RESOURCE",
    "UPSTREAM_ERROR",
    "UNSUPPORTED_FEATURE"
  ]);
  assert.equal(isErrorCode("UNSUPPORTED_FEATURE"), true);
  assert.equal(isErrorCode("NOT_A_CODE"), false);
  assert.equal(bridgeError("NOT_A_CODE", "x").code, "UPSTREAM_ERROR");
});

test("uses protocol constants that match the plan", () => {
  assert.equal(BRIDGE_PROTOCOL_VERSION, 1);
  assert.equal(BRIDGE_WS_PORT, 17381);
  assert.equal(BRIDGE_MAX_MESSAGE_BYTES, 4 * 1024 * 1024);
  assert.equal(BRIDGE_APPROVAL_TIMEOUT_MS, 120000);
});

test("every bridge method declares permission, timeout and a schema", () => {
  const names = methodNames();
  assert.ok(names.length >= 40, `方法数量应覆盖全部工具：${names.length}`);
  for (const name of names) {
    const spec = methodSpec(name);
    assert.equal(spec.permission, permissionForMethod(name));
    assert.ok(["read", "operations", "terminal"].includes(spec.permission), `${name} 权限级别非法`);
    assert.ok(spec.timeoutMs >= 5000 && spec.timeoutMs <= 60000, `${name} 超时时间不合理`);
    assert.equal(typeof spec.params, "object");
  }
  assert.equal(isMutatingMethod("operation.commit"), true);
  assert.equal(isMutatingMethod("pod.get"), false);
  assert.equal(isMutatingMethod("terminal.start"), true);
});

test("rejects unknown methods and undeclared fields", () => {
  const unknown = validateParams("rancher.fake", {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "INVALID_ARGUMENT");

  const extra = validateParams("pod.get", {
    siteId: "site-1",
    clusterId: "c-m-prod",
    namespace: "payment",
    pod: "payment-api-x",
    url: "https://evil.example.com"
  });
  assert.equal(extra.ok, false);
  assert.match(extra.error.message, /未定义字段 url/);
});

test("rejects URLs, API paths and traversal in identifier fields", () => {
  for (const value of [
    "https://evil.example.com/api/v1/pods",
    "/apis/apps/v1/namespaces/payment/deployments",
    "../../etc/passwd",
    "\\\\server\\share",
    "payment\nnamespace"
  ]) {
    const result = validateParams("pod.get", { siteId: "site-1", clusterId: value, namespace: "payment", pod: "p" });
    assert.equal(result.ok, false, `${value} 应被拒绝`);
    assert.equal(looksLikeUrlOrPath(value), true);
  }
});

test("enforces integer ranges and defaults", () => {
  const defaults = validateParams("logs.pod", {
    siteId: "site-1",
    clusterId: "c-m-prod",
    namespace: "payment",
    pod: "p"
  });
  assert.equal(defaults.ok, true);
  assert.equal(defaults.params.tailLines, 200);
  assert.equal(defaults.params.timestamps, true);
  assert.equal(defaults.params.previous, false);
  assert.equal(defaults.params.limitBytes, 262144);

  const tooBig = validateParams("logs.pod", {
    siteId: "site-1",
    clusterId: "c-m-prod",
    namespace: "payment",
    pod: "p",
    tailLines: 9000
  });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error.message, /2000/);

  const zeroTail = validateParams("logs.pod", {
    siteId: "site-1",
    clusterId: "c-m-prod",
    namespace: "payment",
    pod: "p",
    tailLines: 0
  });
  assert.equal(zeroTail.ok, false);
});

test("validates envelopes and request ids", () => {
  const request = createRequest("req-1", "site.list", {});
  assert.equal(validateEnvelope(request).ok, true);

  const wrongVersion = validateEnvelope({ ...request, version: 2 });
  assert.equal(wrongVersion.ok, false);

  const badType = validateEnvelope({ ...request, type: "hack" });
  assert.equal(badType.ok, false);
  assert.match(badType.error.message, /未知消息类型/);

  const badId = validateEnvelope({ ...request, requestId: "req 1; rm -rf" });
  assert.equal(badId.ok, false);

  const badMethod = validateEnvelope({ ...request, method: "fs.read" });
  assert.equal(badMethod.ok, false);

  const response = createResponse("req-1", { ok: "yes" });
  assert.equal(validateEnvelope(response).ok, true);

  const errorResponse = createErrorResponse("req-1", bridgeError("PERMISSION_DENIED", "无权限"));
  assert.deepStrictEqual(errorResponse.error, { code: "PERMISSION_DENIED", message: "无权限" });

  const cancel = createCancel("req-1", "timeout");
  assert.equal(validateEnvelope(cancel).ok, true);

  const hello = createHello({ role: "extension", nonce: newNonce(), proof: "0".repeat(64) });
  assert.equal(validateEnvelope(hello).ok, true);

  const shortNonce = validateEnvelope(createHello({ role: "mcp", nonce: "abc", proof: "p" }));
  assert.equal(shortNonce.ok, false);

  const challenge = createHelloChallenge("0123456789abcdef");
  assert.equal(validateEnvelope(challenge).ok, true);

  const helloOk = createHelloOk({ sessionId: "s1", daemonVersion: "0.1.0", capabilities: {} });
  assert.equal(validateEnvelope(helloOk).ok, true);

  assert.equal(validateEnvelope(createPing(1)).ok, true);
  assert.equal(validateEnvelope(createPong(1)).ok, true);
  assert.equal(validateEnvelope(createEvent("terminal.output", { terminalId: "t1" })).ok, true);
  assert.equal(validateEnvelope(createEvent("unknown.event", {})).ok, false);
});

test("guards the WebSocket upgrade against rebinding and foreign origins", () => {
  const extensionId = "abcdefghijklmnopabcdefghijklmnop";
  assert.equal(checkUpgradeRequest({
    origin: `chrome-extension://${extensionId}`,
    host: `127.0.0.1:${BRIDGE_WS_PORT}`,
    extensionId
  }), null);
  assert.equal(checkUpgradeRequest({
    origin: `chrome-extension://${extensionId}`,
    host: `localhost:${BRIDGE_WS_PORT}`,
    extensionId
  }), null);

  const badHost = checkUpgradeRequest({
    origin: `chrome-extension://${extensionId}`,
    host: "evil.example.com:17381",
    extensionId
  });
  assert.equal(badHost.code, "PERMISSION_DENIED");

  const badOrigin = checkUpgradeRequest({
    origin: "https://evil.example.com",
    host: `127.0.0.1:${BRIDGE_WS_PORT}`,
    extensionId
  });
  assert.equal(badOrigin.code, "PERMISSION_DENIED");

  const wrongExtension = checkUpgradeRequest({
    origin: "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
    host: `127.0.0.1:${BRIDGE_WS_PORT}`,
    extensionId
  });
  assert.equal(wrongExtension.code, "PERMISSION_DENIED");

  const missingOrigin = checkUpgradeRequest({ origin: "", host: "127.0.0.1:17381", extensionId });
  assert.equal(missingOrigin.code, "PERMISSION_DENIED");

  // 首次配对：还没记录扩展 ID 时，接受任意扩展来源，但拒绝非扩展来源。
  assert.equal(checkUpgradeRequest({ origin: "chrome-extension://first", host: "127.0.0.1:17381" }), null);
  assert.equal(extensionIdFromOrigin("chrome-extension://abc/"), "abc");
});

test("pairing proof is symmetric between WebCrypto and Node crypto", async () => {
  const key = "0123456789abcdef".repeat(4);
  const message = pairingProofMessage("extension", "nonce-a", "nonce-b");
  const nodeProof = createHmac("sha256", key).update(message).digest("hex");
  const webProof = await hmacHex(key, message);
  assert.equal(webProof, nodeProof);
  assert.equal(webProof.length, 64);
  // 角色参与证明：换角色就一定对不上。
  assert.notEqual(
    await hmacHex(key, pairingProofMessage("mcp", "nonce-a", "nonce-b")),
    webProof
  );
});

test("backoff grows and stays capped", () => {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const delay = backoffDelay(attempt);
    assert.ok(delay >= 1000 && delay <= 30000, `第 ${attempt} 次退避越界：${delay}`);
  }
  assert.equal(backoffDelay(0, { min: 5000, max: 10000 }) >= 5000, true);
});

test("maps mutating methods to audit labels", () => {
  assert.equal(auditOperationLabel("operation.commit"), "commit");
  assert.equal(auditOperationLabel("exec.command"), "exec");
  assert.equal(auditOperationLabel("pod.get"), "pod.get");
  assert.deepStrictEqual(OPERATION_KINDS, ["restart", "scale", "image", "pause", "resume", "deletePod"]);
  assert.deepStrictEqual(WORKLOAD_KINDS, ["deployment", "statefulset", "daemonset", "job", "cronjob"]);
  assert.ok(RESOURCE_KINDS.includes("ConfigMap"));
  assert.ok(!RESOURCE_KINDS.includes("Secret"), "Secret 不能出现在资源白名单里");
});

test("keeps mcp/shared copies identical to the extension sources", async () => {
  const pairs = [
    ["lib/bridge-protocol.js", "mcp/shared/bridge-protocol.js"],
    ["lib/redaction.js", "mcp/shared/redaction.js"]
  ];
  for (const [source, generated] of pairs) {
    const original = await readFile(new URL(source, ROOT), "utf8");
    const copy = await readFile(new URL(generated, ROOT), "utf8");
    assert.ok(copy.endsWith(original), `${generated} 与 ${source} 不一致，请执行 node mcp/scripts/sync-shared.js`);
  }
});
