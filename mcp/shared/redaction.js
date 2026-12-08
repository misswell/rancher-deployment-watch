// [generated] 由 scripts/sync-shared.js 从扩展侧同步，请勿手改。
// 日志与工具输出脱敏：扩展在把内容交给 MCP 之前先过一遍这里。
// 只记录命中类型和次数，不保留命中的原文，避免脱敏本身变成泄露渠道。

export const REDACTION_RULES = [
  {
    name: "private-key",
    // 私钥块整段替换，避免密钥正文散落在多个片段里。
    pattern: /-----BEGIN[^-\n]*PRIVATE KEY-----[\s\S]*?-----END[^-\n]*PRIVATE KEY-----/g,
    replace: "[REDACTED PRIVATE KEY]"
  },
  {
    name: "authorization-header",
    pattern: /(authorization\s*[:=]\s*)(bearer|basic|token)?\s*[\w.~+\/=-]{8,}/gi,
    replace: (_match, prefix) => `${prefix}[REDACTED]`
  },
  {
    name: "bearer-token",
    pattern: /\bbearer\s+[\w.~+\/=-]{12,}/gi,
    replace: "Bearer [REDACTED]"
  },
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: "[REDACTED JWT]"
  },
  {
    name: "rancher-session-cookie",
    pattern: /\bR_SESS=[^;\s"']+/g,
    replace: "R_SESS=[REDACTED]"
  },
  {
    name: "cookie-header",
    pattern: /(\bcookie\s*[:=]\s*)([^\n]{8,200})/gi,
    replace: (_match, prefix) => `${prefix}[REDACTED]`
  },
  {
    name: "password-field",
    pattern: /([\w.-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)[\w.-]*\s*[:=]\s*)(["']?)([^\s"',;}\n]{4,})/gi,
    replace: (_match, prefix, quote) => `${prefix}${quote}[REDACTED]`
  },
  {
    name: "json-secret-field",
    pattern: /("(?:password|passwd|secret|token|apiKey|api_key|accessKey|access_key|privateKey|private_key)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
    replace: (_match, prefix) => `${prefix}"[REDACTED]"`
  },
  {
    name: "credential-url",
    pattern: /(?:mysql|postgres|postgresql|mongodb|mongodb\+srv|redis|rediss|amqp|jdbc:[a-z]+):\/\/[^\s:@\/]+:[^\s@\/]+@/gi,
    replace: (match) => `${match.split("://")[0]}://[REDACTED]@`
  },
  {
    name: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: "[REDACTED AWS KEY]"
  },
  {
    name: "aliyun-access-key",
    pattern: /\bLTAI[0-9A-Za-z]{10,24}\b/g,
    replace: "[REDACTED ALIYUN KEY]"
  },
  {
    name: "github-token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replace: "[REDACTED GITHUB TOKEN]"
  },
  {
    name: "slack-token",
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: "[REDACTED SLACK TOKEN]"
  },
  {
    name: "openai-key",
    pattern: /\bsk-[A-Za-z0-9]{20,}\b/g,
    replace: "[REDACTED API KEY]"
  },
  {
    name: "google-api-key",
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: "[REDACTED GOOGLE KEY]"
  },
  {
    name: "tencent-secret-id",
    pattern: /\bAKID[0-9A-Za-z]{20,}\b/g,
    replace: "[REDACTED TENCENT KEY]"
  }
];

export const REDACTION_KEEP_LIMIT = 64;

/**
 * 对一段文本做脱敏。返回脱敏后的文本与命中统计（不含命中内容）。
 */
export function redactText(input, { maxFindings = REDACTION_KEEP_LIMIT } = {}) {
  const text = typeof input === "string" ? input : String(input ?? "");
  if (!text) return { text, findings: [], changed: false };
  let output = text;
  const findings = [];
  for (const rule of REDACTION_RULES) {
    // 每条规则独立统计，避免一条规则的替换结果影响另一条。
    let count = 0;
    output = output.replace(rule.pattern, (...args) => {
      count += 1;
      return typeof rule.replace === "function" ? rule.replace(...args) : rule.replace;
    });
    if (count > 0 && findings.length < maxFindings) {
      findings.push({ rule: rule.name, count });
    }
  }
  return {
    text: output,
    findings,
    changed: output !== text,
    redactedCount: findings.reduce((sum, item) => sum + item.count, 0)
  };
}

export function redactionSummary(findings = []) {
  if (!findings.length) return "";
  return findings.map((item) => `${item.rule}×${item.count}`).join("，");
}

// 写审计前先跑一遍：即使上层误传了原始片段，也不会落盘。
export function redactForAudit(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") return redactText(value).text;
  if (Array.isArray(value)) return value.map((item) => redactForAudit(item));
  if (typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value)) output[key] = redactForAudit(item);
    return output;
  }
  return value;
}
