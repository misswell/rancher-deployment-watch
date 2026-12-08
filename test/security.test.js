import assert from "assert";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "./harness.js";
import { redactText, redactForAudit, redactionSummary } from "../lib/redaction.js";
import { AuditLog, AUDIT_FIELDS } from "../mcp/security/audit.js";
import {
  assertPermission,
  permissionsFromConfig,
  permissionSnapshot,
  PermissionError
} from "../mcp/security/permissions.js";
import { constantTimeEqual, verifyProof, proofFor, PairingAuthority } from "../mcp/security/authentication.js";
import {
  initConfig,
  rotatePairingKey,
  revokePairingKey,
  exportConfig,
  setPermissions
} from "../mcp/config/storage.js";

async function tempDir(prefix = "rancher-mcp-test-") {
  return mkdtemp(path.join(tmpdir(), prefix));
}

test("redacts tokens, keys and credentials without keeping the originals", () => {
  const samples = [
    "Authorization: Bearer abcdefghijklmnop123456",
    "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
    "aws_key=AKIAIOSFODNN7EXAMPLE",
    "aliyun LTAI5tAbcdefghij1234567890",
    "mysql://admin:{{SECRET_mrbp5374}}@db.internal:3306/app",
    "{\"password\":\"hunter2x\",\"token\":\"tok-abcdef\"}",
    "R_SESS=abcd1234; Path=/",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
    "github ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "slack xoxb-123456789-abcdefghijkl",
    "openai sk-abcdefghijklmnopqrstuvwx"
  ];
  for (const sample of samples) {
    const result = redactText(sample);
    assert.ok(result.changed, `未脱敏：${sample}`);
    assert.ok(result.text.includes("[REDACTED"), `缺少替换标记：${result.text}`);
  }
  const combined = redactText(samples.join("\n"));
  assert.ok(combined.findings.length >= 4);
  const serialized = JSON.stringify(combined.findings);
  assert.ok(!serialized.includes("hunter2x"), "命中统计不能带原文");
  assert.ok(!serialized.includes("AKIAIOSFODNN7EXAMPLE"), "命中统计不能带密钥");
  assert.ok(redactionSummary(combined.findings).includes("×"));
});

test("redactText keeps ordinary log lines untouched", () => {
  const plain = "INFO connected to db host=db.payment.svc port=5432";
  const result = redactText(plain);
  assert.equal(result.text, plain);
  assert.equal(result.changed, false);
  const nested = redactForAudit({ a: plain, b: ["x", plain] });
  assert.deepStrictEqual(nested, { a: plain, b: ["x", plain] });
});

test("audit log writes only allowed fields, redacts and respects permissions", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "audit.jsonl");
  const audit = new AuditLog({ file, retentionDays: 30, now: () => new Date("2026-12-08T10:00:00Z") });
  const record = await audit.append({
    client_name: "codex",
    tool_name: "rancher_restart_deployment",
    operation_id: "op-1",
    site_id: "site-1",
    cluster_id: "c-m-prod",
    namespace: "payment",
    resource_kind: "Deployment",
    resource_name: "payment-api",
    operation: "restart",
    approval_status: "approved",
    resource_version_before: "1001",
    result: "succeeded",
    error_code: "",
    cookie: "R_SESS=secret-cookie",
    token: "secret-token",
    logs: "huge log body",
    pairing_key: "key-material"
  });
  assert.ok(record);
  assert.deepStrictEqual(Object.keys(record).sort(), [...AUDIT_FIELDS].sort(), "只能出现审计字段");
  const text = await readFile(file, "utf8");
  assert.ok(!text.includes("secret-cookie-value"));
  assert.ok(!text.includes("secret-token"));
  assert.ok(!text.includes("key-material"));
  assert.ok(!text.includes("huge log body"));
  const mode = (await stat(file)).mode & 0o777;
  assert.equal(mode, 0o600, `审计文件权限应为 0600，实际 ${mode.toString(8)}`);

  const pruned = await audit.prune();
  assert.equal(pruned, 1);
  const recent = await audit.recent(10);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].tool_name, "rancher_restart_deployment");
  await rm(dir, { recursive: true, force: true });
});

test("audit retention drops old records", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "audit.jsonl");
  const old = JSON.stringify({ timestamp: "2020-01-01T00:00:00.000Z", tool_name: "old" });
  const fresh = JSON.stringify({ timestamp: "2026-12-08T00:00:00.000Z", tool_name: "fresh" });
  await readFile(file, "utf8").catch(() => null);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(file, `${old}\n${fresh}\n`, "utf8");
  const audit = new AuditLog({ file, retentionDays: 30, now: () => new Date("2026-12-08T12:00:00Z") });
  const kept = await audit.prune();
  assert.equal(kept, 1);
  const recent = await audit.recent(5);
  assert.equal(recent[0].tool_name, "fresh");
  await rm(dir, { recursive: true, force: true });
});

test("permissions default to read-only and gate operations and terminal", () => {
  const config = { permissions: { operations: false, terminal: false } };
  assert.equal(assertPermission("site.list", config), true);
  assert.equal(permissionsFromConfig(config).readOnly, true);

  assert.throws(() => assertPermission("operation.commit", config), PermissionError);
  assert.throws(() => assertPermission("exec.command", config), PermissionError);
  assert.throws(() => assertPermission("terminal.start", config), PermissionError);

  const enabled = { permissions: { operations: true, terminal: true } };
  assert.equal(assertPermission("operation.commit", enabled), true);
  assert.equal(assertPermission("exec.command", enabled), true);

  const snapshot = permissionSnapshot(enabled);
  assert.deepStrictEqual(snapshot, { readOnly: true, operations: true, terminal: true });
  // 只读权限不可关闭。
  assert.equal(permissionSnapshot({ permissions: { readOnly: false } }).readOnly, true);
});

test("pairing authority rejects wrong keys, wrong roles and foreign extension ids", () => {
  const key = "f".repeat(64);
  const authority = new PairingAuthority({ key: "" });
  assert.equal(authority.paired, false);
  assert.throws(() => authority.assertPaired());

  const paired = new PairingAuthority({ key, extensionId: "abc" });
  const daemonNonce = "daemonnonce";
  const clientNonce = "clientnonce";
  const proof = proofFor({ key, role: "extension", clientNonce, daemonNonce });
  assert.equal(paired.verifyExtension({ clientNonce, daemonNonce, proof, extensionId: "abc" }), true);
  assert.throws(
    () => paired.verifyExtension({ clientNonce, daemonNonce, proof, extensionId: "zzz" }),
    (error) => error.code === "PERMISSION_DENIED"
  );
  assert.throws(
    () => paired.verifyExtension({ clientNonce, daemonNonce, proof: "0".repeat(64), extensionId: "abc" }),
    (error) => error.code === "BRIDGE_UNPAIRED"
  );
  const mcpProof = proofFor({ key, role: "mcp", clientNonce, daemonNonce });
  assert.throws(
    () => paired.verifyExtension({ clientNonce, daemonNonce, proof: mcpProof, extensionId: "abc" }),
    (error) => error.code === "BRIDGE_UNPAIRED"
  );
  assert.equal(paired.verifyMcpClient({ clientNonce, daemonNonce, proof: mcpProof }), true);
  assert.equal(constantTimeEqual(proof, proof), true);
  assert.equal(constantTimeEqual(proof, proof.slice(0, -1) + "0"), false);
  assert.equal(constantTimeEqual("", "x"), false);
});

test("config storage keeps the pairing key out of exports and enforces 0600", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "config.json");
  const { created, pairingKey } = await initConfig({ file });
  assert.equal(created, true);
  assert.equal(pairingKey.length, 64);

  const mode = (await stat(file)).mode & 0o777;
  assert.equal(mode, 0o600, `配置文件权限应为 0600，实际 ${mode.toString(8)}`);

  const exported = exportConfig({ ...(await initConfig({ file })).config });
  assert.equal("pairingKey" in exported, false);
  assert.equal(JSON.stringify(exported).includes(pairingKey), false);

  // 重复 init 不覆盖已有密钥。
  const again = await initConfig({ file });
  assert.equal(again.created, false);
  assert.equal(again.pairingKey, pairingKey);

  const rotated = await rotatePairingKey({ file });
  assert.notEqual(rotated.pairingKey, pairingKey);
  assert.equal(rotated.pairingKey.length, 64);

  const revoked = await revokePairingKey({ file });
  assert.equal(revoked.config.pairingKey, "");

  const withPermissions = await setPermissions({ operations: true, terminal: false }, { file });
  assert.equal(withPermissions.permissions.operations, true);
  assert.equal(withPermissions.permissions.terminal, false);
  assert.equal(withPermissions.permissions.readOnly, true);
  await rm(dir, { recursive: true, force: true });
});

test("approval policy module keeps risk levels and decision binding consistent", async () => {
  const {
    APPROVAL_TIMEOUT_SECONDS,
    OPERATION_RISK,
    RISK_LEVELS,
    riskLabel,
    riskLevel,
    approvalNotice,
    approvalTimeoutSeconds,
    assertDecisionBinding,
    approvalStateHint,
    operationFingerprint
  } = await import("../mcp/security/approval.js");

  assert.equal(APPROVAL_TIMEOUT_SECONDS, 120);
  for (const operation of ["restart", "scale", "image", "pause", "resume", "deletePod", "exec"]) {
    assert.ok(RISK_LEVELS.includes(riskLevel(operation)), `${operation} 风险等级非法`);
    assert.ok(riskLabel(operation).length > 4);
  }
  assert.equal(riskLevel("image"), "high");
  assert.equal(riskLevel("pause"), "low");
  assert.match(approvalNotice("restart"), /审批页|resourceVersion/);
  assert.equal(approvalTimeoutSeconds({ limits: { approvalTimeoutMs: 60000 } }), 60);
  assert.equal(approvalTimeoutSeconds({ limits: { approvalTimeoutMs: 1000 * 1000 } }), 600, "审批时限要有上限");
  assert.equal(approvalTimeoutSeconds({}), 120);

  const digest = "a".repeat(64);
  assert.equal(assertDecisionBinding({ decision: "approve", operationId: "op-1", digest }, { operationId: "op-1", digest }), true);
  assert.throws(
    () => assertDecisionBinding({ decision: "approve", operationId: "op-1", digest: "b".repeat(64) }, { digest }),
    (error) => error.code === "OPERATION_REJECTED"
  );
  assert.throws(
    () => assertDecisionBinding({ decision: "approve", operationId: "op-2", digest }, { operationId: "op-1" }),
    (error) => error.code === "OPERATION_REJECTED"
  );
  assert.throws(
    () => assertDecisionBinding({ decision: "yes", operationId: "op-1" }, {}),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  assert.match(approvalStateHint("stale"), /重新发起/);
  assert.equal(operationFingerprint({ operation: "restart", namespace: "payment", name: "payment-api" }).length, 8);
  assert.equal(Object.values(OPERATION_RISK).every((value) => RISK_LEVELS.includes(value)), true);
});
