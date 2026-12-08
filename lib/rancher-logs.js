// 日志层：把「读日志」拆成可测试的纯函数。
// 真正的网络请求由 RancherApiClient 完成；这里负责参数收敛、错误行提取与结果裁剪。

export const LOG_LIMITS = {
  defaultTail: 200,
  maxTail: 2000,
  defaultBytes: 262144,
  maxBytes: 2097152
};

export const ERROR_LINE_PATTERNS = [
  { name: "level-error", pattern: /\b(?:error|fatal|critical|panic|severe)\b/i },
  { name: "exception", pattern: /\b(?:exception|traceback|stacktrace|stack trace)\b/i },
  { name: "failure", pattern: /\b(?:failed|failure|cannot|unable to|denied|refused|rejected)\b/i },
  { name: "timeout", pattern: /\b(?:timeout|timed out|deadline exceeded|context canceled)\b/i },
  { name: "resource", pattern: /\b(?:OOMKilled|out of memory|no space left|disk full|too many open files)\b/i },
  { name: "network", pattern: /\b(?:connection reset|connection refused|no such host|i\/o timeout|tls handshake)\b/i },
  { name: "http-5xx", pattern: /(?:^|\s)(?:5\d\d)\s+(?:Internal Server Error|Bad Gateway|Service Unavailable)/i }
];

export function lineMatchesError(line) {
  if (!line || !line.trim()) return null;
  for (const rule of ERROR_LINE_PATTERNS) {
    if (rule.pattern.test(line)) return rule.name;
  }
  return null;
}

/**
 * 从日志文本里挑出可疑行。返回行索引，便于 AI 定位上下文。
 */
export function extractErrorLines(text, { maxLines = 200, patterns = ERROR_LINE_PATTERNS } = {}) {
  const lines = String(text || "").split("\n");
  const matches = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const rule = patterns.find((item) => item.pattern.test(line));
    if (!rule) continue;
    matches.push({ line: index + 1, rule: rule.name, text: line.slice(0, 2000) });
    if (matches.length >= maxLines) break;
  }
  return matches;
}

export function errorLineStats(matches = []) {
  const rules = {};
  for (const match of matches) rules[match.rule] = (rules[match.rule] || 0) + 1;
  return { total: matches.length, rules };
}

// 上次崩溃日志可能为空（容器从未重启过），这里把空结果也表达清楚，前端不要显示成错误。
export function mergeLogEvidence({ current = null, previous = null } = {}) {
  const evidence = [];
  if (current) {
    evidence.push({
      source: current.previous ? "previous" : "current",
      container: current.container || "",
      lines: current.lines,
      truncated: current.truncated,
      bytes: current.bytes,
      error_lines: current.error_lines || []
    });
  }
  if (previous) {
    evidence.push({
      source: "previous",
      container: previous.container || "",
      lines: previous.lines,
      truncated: previous.truncated,
      bytes: previous.bytes,
      error_lines: previous.error_lines || [],
      empty: previous.logs ? false : true
    });
  }
  return evidence;
}

export function logsAreEmpty(result) {
  return !result || !String(result.logs || "").trim();
}

export function emptyLogsHint({ previous = false, container = "" } = {}) {
  if (previous) {
    return `没有取到上一次的日志：容器${container ? ` ${container} ` : ""}可能从未重启过，或上一次日志已轮转`;
  }
  return "容器当前没有日志输出";
}

export function logSummary(result) {
  if (!result) return { bytes: 0, lines: 0, truncated: false, empty: true };
  return {
    bytes: result.bytes || 0,
    lines: result.lines || 0,
    truncated: Boolean(result.truncated),
    empty: logsAreEmpty(result),
    redacted: result.redacted || []
  };
}
