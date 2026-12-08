// 扩展侧的操作记录：只用于界面显示与用户回溯。
// 权威审计落盘在 Bridge Daemon（mcp/security/audit.js）；这里永远不写 Cookie、Token、日志正文。

import { redactForAudit } from "./redaction.js";

export const MCP_AUDIT_STORAGE_KEY = "mcpAudit";
export const MCP_AUDIT_LIMIT = 200;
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
  "error_code"
];

export function auditRecord(entry = {}, now = () => new Date()) {
  const record = {};
  for (const field of AUDIT_FIELDS) {
    const value = entry[field];
    record[field] = value === undefined || value === null ? "" : redactForAudit(value);
  }
  record.timestamp = record.timestamp || now().toISOString();
  return record;
}

export function appendAudit(list = [], entry, limit = MCP_AUDIT_LIMIT) {
  const records = Array.isArray(list) ? list : [];
  return [auditRecord(entry), ...records].slice(0, limit);
}

export function auditSummary(list = []) {
  const records = Array.isArray(list) ? list : [];
  return {
    total: records.length,
    last_at: records[0]?.timestamp || "",
    failures: records.filter((item) => item.error_code).length,
    approved: records.filter((item) => item.approval_status === "approved").length,
    rejected: records.filter((item) => item.approval_status === "rejected").length
  };
}
