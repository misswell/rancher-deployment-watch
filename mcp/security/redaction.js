// 脱敏唯一实现来自共享模块（扩展与 Daemon 同一份），这里只做转发与 MCP 输出包装。

export { redactText, redactForAudit, redactionSummary, REDACTION_RULES } from "../shared/redaction.js";

import { redactText } from "../shared/redaction.js";

/**
 * MCP 工具输出之前统一走这里：日志类结果附上脱敏统计，其余文本一并脱敏。
 */
export function redactToolResult(result, { keepFindings = true } = {}) {
  if (typeof result === "string") return redactText(result).text;
  if (Array.isArray(result)) return result.map((item) => redactToolResult(item, { keepFindings }));
  if (result && typeof result === "object") {
    const output = {};
    for (const [key, value] of Object.entries(result)) {
      if (key === "redacted") {
        output[key] = value;
        continue;
      }
      output[key] = typeof value === "string" ? redactText(value).text : redactToolResult(value, { keepFindings });
    }
    return output;
  }
  return result;
}

export function redactionNotice(findings) {
  if (!findings?.length) return "";
  const total = findings.reduce((sum, item) => sum + item.count, 0);
  return `已自动脱敏 ${total} 处敏感内容（${findings.map((item) => item.rule).join("，")}）`;
}
