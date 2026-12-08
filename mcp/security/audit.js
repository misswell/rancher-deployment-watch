// 审计：本机 JSONL，记录谁在什么时候对哪个资源做了什么。
// 永远不写 Cookie、Token、密码、Secret 数据和容器日志正文；写盘前再统一脱敏一遍。

import { appendFile, readFile, writeFile, stat, rename, mkdir } from "node:fs/promises";
import path from "node:path";
import { auditPath, ensureSecureDir } from "../config/paths.js";
import { redactForAudit } from "./redaction.js";

export const AUDIT_FIELDS = [
  "timestamp",
  "client_name",
  "tool_name",
  "operation_id",
  "site_id",
  "cluster_id",
  "namespace",
  "resource_kind",
  "resource_name",
  "operation",
  "approval_status",
  "resource_version_before",
  "resource_version_after",
  "result",
  "error_code",
  "duration_ms"
];

export const FORBIDDEN_AUDIT_FIELDS = [
  "cookie",
  "cookies",
  "token",
  "password",
  "secret",
  "secret_data",
  "logs",
  "log_content",
  "pairing_key",
  "authorization"
];

export class AuditLog {
  constructor({
    file = auditPath(),
    retentionDays = 30,
    maxBytes = 5 * 1024 * 1024,
    now = () => new Date(),
    enabled = true
  } = {}) {
    this.file = file;
    this.retentionDays = retentionDays;
    this.maxBytes = maxBytes;
    this.now = now;
    this.enabled = enabled;
  }

  normalize(entry = {}) {
    const record = {};
    for (const field of AUDIT_FIELDS) {
      const value = entry[field];
      if (value === undefined || value === null) {
        record[field] = "";
        continue;
      }
      record[field] = redactForAudit(value);
    }
    record.timestamp = record.timestamp || this.now().toISOString();
    for (const forbidden of FORBIDDEN_AUDIT_FIELDS) {
      delete record[forbidden];
    }
    return record;
  }

  async append(entry) {
    if (!this.enabled) return null;
    const record = this.normalize(entry);
    try {
      await ensureSecureDir(path.dirname(this.file));
      await this.rotateIfNeeded();
      await appendFile(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      return record;
    } catch {
      // 审计失败不应该阻断运维操作，但必须显式返回 null 供调用方记录日志。
      return null;
    }
  }

  async rotateIfNeeded() {
    try {
      const info = await stat(this.file);
      if (info.size < this.maxBytes) return false;
      await rename(this.file, `${this.file}.1`);
      return true;
    } catch {
      return false;
    }
  }

  async prune() {
    try {
      const text = await readFile(this.file, "utf8");
      const cutoff = this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000;
      const kept = text
        .split("\n")
        .filter(Boolean)
        .filter((line) => {
          try {
            const record = JSON.parse(line);
            const time = Date.parse(record.timestamp || "");
            return Number.isFinite(time) ? time >= cutoff : true;
          } catch {
            return false;
          }
        });
      await ensureSecureDir(path.dirname(this.file));
      await writeFile(this.file, kept.length ? `${kept.join("\n")}\n` : "", { mode: 0o600 });
      return kept.length;
    } catch {
      return 0;
    }
  }

  async recent(limit = 50) {
    try {
      const text = await readFile(this.file, "utf8");
      const lines = text.split("\n").filter(Boolean).slice(-Math.max(1, limit));
      return lines.map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      }).filter(Boolean).reverse();
    } catch {
      return [];
    }
  }

  async summary() {
    const records = await this.recent(200);
    return {
      total: records.length,
      last_at: records[0]?.timestamp || "",
      failures: records.filter((item) => item.error_code).length,
      approved: records.filter((item) => item.approval_status === "approved").length,
      rejected: records.filter((item) => item.approval_status === "rejected").length,
      file: this.file
    };
  }
}

export async function ensureAuditDir(file = auditPath()) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  return file;
}
