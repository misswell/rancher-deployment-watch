// 配对认证：Daemon 与扩展各持同一份配对密钥，用 HMAC-SHA256 互相证明，
// 密钥本身从不经过 WebSocket、URL 或日志。

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { pairingProofMessage } from "../shared/bridge-protocol.js";

export const CHALLENGE_BYTES = 16;

export class AuthenticationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AuthenticationError";
    this.code = code;
  }
}

export function createChallenge(bytes = CHALLENGE_BYTES) {
  return randomBytes(bytes).toString("hex");
}

export function proofFor({ key, role, clientNonce, daemonNonce }) {
  if (!key) throw new AuthenticationError("BRIDGE_UNPAIRED", "本地还没有生成配对密钥，请先执行 rancher-mcp init");
  return createHmac("sha256", String(key))
    .update(pairingProofMessage(role, String(clientNonce || ""), String(daemonNonce || "")))
    .digest("hex");
}

// 常量时间比较：长度不同也按定长补齐后再比，避免通过耗时判断前缀。
export function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left ?? ""), "utf8");
  const b = Buffer.from(String(right ?? ""), "utf8");
  const length = Math.max(a.length, b.length, 32);
  const paddedA = Buffer.alloc(length);
  const paddedB = Buffer.alloc(length);
  a.copy(paddedA);
  b.copy(paddedB);
  return timingSafeEqual(paddedA, paddedB) && a.length === b.length;
}

export function verifyProof({ key, role, clientNonce, daemonNonce, proof }) {
  if (!key) throw new AuthenticationError("BRIDGE_UNPAIRED", "本地还没有生成配对密钥");
  if (!proof || typeof proof !== "string") return false;
  const expected = proofFor({ key, role, clientNonce, daemonNonce });
  return constantTimeEqual(expected, proof);
}

export class PairingAuthority {
  constructor({ key = "", extensionId = "" } = {}) {
    this.key = key;
    this.extensionId = extensionId;
  }

  setKey(key) {
    this.key = key || "";
    return this;
  }

  setExtensionId(extensionId) {
    this.extensionId = extensionId || "";
    return this;
  }

  get paired() {
    return Boolean(this.key);
  }

  assertPaired() {
    if (!this.paired) throw new AuthenticationError("BRIDGE_UNPAIRED", "本地还没有配对密钥");
    return true;
  }

  // 扩展侧握手：必须携带扩展 ID，且与配置记录一致（如果已记录）。
  verifyExtension({ clientNonce, daemonNonce, proof, extensionId }) {
    this.assertPaired();
    if (this.extensionId && extensionId && extensionId !== this.extensionId) {
      throw new AuthenticationError("PERMISSION_DENIED", `扩展 ID 与已配对记录不一致：${extensionId}`);
    }
    if (!verifyProof({ key: this.key, role: "extension", clientNonce, daemonNonce, proof })) {
      throw new AuthenticationError("BRIDGE_UNPAIRED", "配对证明校验失败");
    }
    return true;
  }

  // MCP 客户端只经过本机 Socket（0700/0600），仍然做一次证明，防止本地其他进程连上来。
  verifyMcpClient({ clientNonce, daemonNonce, proof }) {
    this.assertPaired();
    if (!verifyProof({ key: this.key, role: "mcp", clientNonce, daemonNonce, proof })) {
      throw new AuthenticationError("BRIDGE_UNPAIRED", "MCP 客户端配对证明校验失败");
    }
    return true;
  }
}
