// 容器命令执行：命令白名单、参数校验，以及 Kubernetes Pod Exec 的 WebSocket 适配器。
// 扩展侧只用浏览器 WebSocket（Cookie 由浏览器带上），不复制任何浏览器凭据到 Node。

import { RancherRequestError, encodeSegment, withQuery, truncateTextToBytes } from "./rancher-api.js";
import { redactText } from "./redaction.js";

export const EXEC_CHANNEL = { stdin: 0, stdout: 1, stderr: 2, error: 3, resize: 4 };

export const DIAGNOSTIC_COMMANDS = [
  "ls", "cat", "head", "tail", "grep", "wc", "stat", "find", "du", "df", "free",
  "top", "ps", "uptime", "date", "hostname", "nproc", "id", "whoami", "env", "printenv",
  "uname", "netstat", "ss", "ip", "ifconfig", "nslookup", "dig", "getent", "ping",
  "curl", "wget", "mount", "pg_isready", "redis-cli"
];

// 交互式 Shell 与解释器默认禁止：rancher_exec_command 不是终端。
export const FORBIDDEN_COMMANDS = [
  "sh", "bash", "ash", "zsh", "dash", "ksh", "csh", "tcsh", "fish",
  "python", "python3", "perl", "ruby", "node", "nodejs", "java", "php", "lua",
  "eval", "exec", "source", "su", "sudo", "doas", "nsenter", "chroot", "nc", "ncat", "netcat", "socat", "telnet", "ssh", "scp"
];

const SHELL_META = /[;&|`$<>(){}\\[\]\\\n\r]|\$\('/;

export const MAX_EXEC_ARGS = 24;
export const MAX_EXEC_ARG_LENGTH = 512;
export const EXEC_OUTPUT_LIMIT_BYTES = 262144;

export function validateExecCommand(command, { allowlist = DIAGNOSTIC_COMMANDS } = {}) {
  const invalid = (message) => ({ ok: false, error: new RancherRequestError("INVALID_ARGUMENT", message) });
  if (!Array.isArray(command)) return invalid("command 必须是数组，例如 [\"df\", \"-h\"]；不接受 shell 字符串");
  if (command.length < 1 || command.length > MAX_EXEC_ARGS) return invalid(`command 参数个数必须在 1 到 ${MAX_EXEC_ARGS} 之间`);
  for (const part of command) {
    if (typeof part !== "string") return invalid("command 的每个元素都必须是字符串");
    if (!part.length || part.length > MAX_EXEC_ARG_LENGTH) return invalid(`command 参数长度必须在 1 到 ${MAX_EXEC_ARG_LENGTH}`);
    if (SHELL_META.test(part)) return invalid(`command 参数包含 shell 元字符：${part}`);
  }
  const program = command[0].split("/").pop().toLowerCase();
  if (FORBIDDEN_COMMANDS.includes(program)) {
    return invalid(`不允许执行 ${program}：非交互式 exec 不开放 Shell 与解释器，完整终端请使用 rancher_terminal_start`);
  }
  if (program === "sh" || program === "bash") return invalid("不接受 sh -c / bash -c 形式");
  if (allowlist.length && !allowlist.includes(program)) {
    return invalid(`命令 ${program} 不在诊断命令白名单内：${allowlist.join(" / ")}`);
  }
  return { ok: true, command: [...command] };
}

export function execApiPath({ namespace, pod, container, command, stdin = false, tty = false, cols = 80, rows = 24 }) {
  const path = `/api/v1/namespaces/${encodeSegment(namespace)}/pods/${encodeSegment(pod)}/exec`;
  const query = {
    container: container || undefined,
    stdin: stdin ? "true" : undefined,
    stdout: "true",
    stderr: "true",
    tty: tty ? "true" : undefined,
    command: command
  };
  // command 需要重复出现，withQuery 会做数组展开。
  const base = withQuery(path, Object.fromEntries(
    Object.entries(query).filter(([, value]) => value !== undefined && value !== "")
  ));
  const commandQuery = command
    .map((part) => `command=${encodeURIComponent(part)}`)
    .join("&");
  return `${base}${base.includes("?") ? "&" : "?"}${commandQuery}`;
}

export function execWebSocketUrl(baseUrl, clusterId, params) {
  const scheme = baseUrl.startsWith("https://") ? "wss" : "ws";
  const host = baseUrl.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const clusterPrefix = clusterId ? `/k8s/clusters/${encodeSegment(clusterId)}` : "";
  return `${scheme}://${host}${clusterPrefix}${execApiPath(params)}`;
}

// v4.channel.k8s.io：首字节是 channel，payload 原样；v3：payload 是 base64。
export function encodeExecFrame(channel, payload, { base64 = false } = {}) {
  const text = String(payload ?? "");
  if (base64) return `${channel}${BufferLike(text)}`;
  return `${channel}${text}`;
}

function BufferLike(text) {
  // 浏览器环境没有 Buffer，用 btoa 编码 UTF-8。
  if (typeof btoa === "function") {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  /* c8 ignore next */
  return text;
}

export function decodeExecFrame(data, { base64 = false } = {}) {
  const text = String(data ?? "");
  const channel = Number(text.slice(0, 1));
  const payload = text.slice(1);
  if (!Number.isInteger(channel)) return { channel: null, payload: text };
  if (!base64) return { channel, payload };
  try {
    const binary = typeof atob === "function" ? atob(payload) : payload;
    const bytes = new Uint8Array([...binary].map((char) => char.charCodeAt(0)));
    return { channel, payload: new TextDecoder().decode(bytes) };
  } catch {
    return { channel, payload };
  }
}

export function execStatusFromPayload(payload) {
  try {
    const parsed = JSON.parse(payload);
    if (parsed && typeof parsed === "object") {
      return {
        status: parsed.status || "",
        exit_code: Number.isInteger(parsed.details?.causes?.[0]?.message)
          ? Number(parsed.details.causes[0].message)
          : (Number.isInteger(parsed.exitCode) ? parsed.exitCode : null),
        raw: payload
      };
    }
  } catch {
    /* 非 JSON 的状态帧按未知处理 */
  }
  return { status: "", exit_code: null, raw: payload };
}

const EXEC_SUBPROTOCOLS = ["v4.channel.k8s.io", "v3.channel.k8s.io", "channel.k8s.io"];

export function execSubprotocols() {
  return EXEC_SUBPROTOCOLS;
}

/**
 * 非交互式命令：连上 exec 子协议、发送参数、等 channel 3 的关闭状态。
 * 浏览器 WebSocket 是否支持，取决于目标 Rancher 版本；不支持就明确返回 UNSUPPORTED_FEATURE。
 */
export async function runExecCommand({
  url,
  timeoutMs = 15000,
  maxBytes = EXEC_OUTPUT_LIMIT_BYTES,
  WebSocketImpl = globalThis.WebSocket,
  command = []
} = {}) {
  if (!url) throw new RancherRequestError("INVALID_ARGUMENT", "缺少 exec 地址");
  if (!WebSocketImpl) {
    throw new RancherRequestError("UNSUPPORTED_FEATURE", "当前环境没有 WebSocket，无法执行容器命令");
  }
  return new Promise((resolve, reject) => {
    let socket;
    let settled = false;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let exitCode = null;
    let statusText = "";
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.close?.(); } catch { /* 已经关闭 */ }
      if (error) {
        reject(error);
        return;
      }
      resolve({
        command,
        stdout: stdout.slice(0, maxBytes),
        stderr: stderr.slice(0, maxBytes),
        exit_code: exitCode,
        status: statusText,
        truncated,
        timed_out: false
      });
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { socket?.close?.(); } catch { /* 已经关闭 */ }
      resolve({
        command,
        stdout: stdout.slice(0, maxBytes),
        stderr: stderr.slice(0, maxBytes),
        exit_code: exitCode,
        status: "Timeout",
        truncated,
        timed_out: true
      });
    }, Math.max(1000, timeoutMs));

    try {
      socket = new WebSocketImpl(url, EXEC_SUBPROTOCOLS);
    } catch (error) {
      finish(new RancherRequestError("UNSUPPORTED_FEATURE", `WebSocket 无法建立：${error?.message || "unknown"}`));
      return;
    }
    const usesBase64 = () => socket?.protocol === "v3.channel.k8s.io" || socket?.protocol === "channel.k8s.io";
    socket.onerror = () => finish(new RancherRequestError("UNSUPPORTED_FEATURE", "Rancher 不支持浏览器 WebSocket Exec，或当前账号无 exec 权限"));
    socket.onclose = () => {
      if (!settled) finish(null);
    };
    socket.onmessage = (event) => {
      const frame = decodeExecFrame(event.data, { base64: usesBase64() });
      if (frame.channel === EXEC_CHANNEL.stdout) {
        stdout += frame.payload;
        if (stdout.length > maxBytes) {
          stdout = stdout.slice(0, maxBytes);
          truncated = true;
        }
      } else if (frame.channel === EXEC_CHANNEL.stderr) {
        stderr += frame.payload;
        if (stderr.length > maxBytes) {
          stderr = stderr.slice(0, maxBytes);
          truncated = true;
        }
      } else if (frame.channel === EXEC_CHANNEL.error) {
        const status = execStatusFromPayload(frame.payload);
        statusText = status.status;
        exitCode = status.exit_code;
        socket.close();
        finish(null);
      }
    };
  });
}

export async function execPodCommand(api, { namespace, pod, container, command, timeoutSeconds = 15 } = {}) {
  const validation = validateExecCommand(command);
  if (!validation.ok) throw validation.error;
  const url = execWebSocketUrl(api.baseUrl, api.clusterId, {
    namespace,
    pod,
    container,
    command: validation.command,
    stdin: false,
    tty: false
  });
  const result = await runExecCommand({
    url,
    timeoutMs: Math.min(60, Math.max(1, timeoutSeconds)) * 1000,
    command: validation.command
  });
  const redactedOut = redactText(truncateTextToBytes(result.stdout, EXEC_OUTPUT_LIMIT_BYTES).text);
  const redactedErr = redactText(truncateTextToBytes(result.stderr, EXEC_OUTPUT_LIMIT_BYTES).text);
  return {
    ...result,
    stdout: redactedOut.text,
    stderr: redactedErr.text,
    redacted: [...redactedOut.findings, ...redactedErr.findings]
  };
}

export function execCapabilities() {
  return {
    interactive_terminal: true,
    non_interactive_exec: true,
    transport: typeof globalThis.WebSocket === "function" ? "browser-websocket" : "unavailable",
    subprotocols: EXEC_SUBPROTOCOLS,
    restricted_mode: {
      allowlist: DIAGNOSTIC_COMMANDS,
      forbidden: FORBIDDEN_COMMANDS,
      max_args: MAX_EXEC_ARGS,
      output_limit_bytes: EXEC_OUTPUT_LIMIT_BYTES
    }
  };
}

// —— 交互式终端 ——
// P4 阶段能力：持续 WebSocket、stdin/stdout/stderr、TTY、窗口大小、Ctrl+C、空闲超时。
// 浏览器 WebSocket 无法升级时，这一层就是明确失败（UNSUPPORTED_FEATURE），不影响浏览器认证体系。

export class TerminalSession {
  constructor({
    id,
    url,
    WebSocketImpl = globalThis.WebSocket,
    cols = 80,
    rows = 24,
    maxBufferBytes = 1024 * 1024,
    idleTimeoutMs = 5 * 60 * 1000,
    onOutput = () => {},
    now = () => Date.now()
  }) {
    this.id = id;
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.cols = cols;
    this.rows = rows;
    this.maxBufferBytes = maxBufferBytes;
    this.idleTimeoutMs = idleTimeoutMs;
    this.onOutput = onOutput;
    this.now = now;
    this.socket = null;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.droppedChunks = 0;
    this.closed = false;
    this.exitCode = null;
    this.lastActivity = now();
    this.base64 = false;
  }

  open() {
    if (!this.WebSocketImpl) {
      throw new RancherRequestError("UNSUPPORTED_FEATURE", "当前环境没有 WebSocket，无法打开交互式终端");
    }
    return new Promise((resolve, reject) => {
      try {
        this.socket = new this.WebSocketImpl(this.url, EXEC_SUBPROTOCOLS);
      } catch (error) {
        reject(new RancherRequestError("UNSUPPORTED_FEATURE", `WebSocket 无法建立：${error?.message || "unknown"}`));
        return;
      }
      let settled = false;
      this.socket.onopen = () => {
        settled = true;
        this.base64 = this.socket.protocol === "v3.channel.k8s.io" || this.socket.protocol === "channel.k8s.io";
        this.resize(this.cols, this.rows);
        resolve({ id: this.id, protocol: this.socket.protocol, cols: this.cols, rows: this.rows });
      };
      this.socket.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new RancherRequestError("UNSUPPORTED_FEATURE", "Rancher 不支持浏览器 WebSocket Exec，或当前账号没有 exec 权限"));
        }
      };
      this.socket.onclose = () => {
        this.closed = true;
        this.onOutput({ id: this.id, stream: "closed", data: "", exitCode: this.exitCode });
      };
      this.socket.onmessage = (event) => this.handleFrame(event.data);
    });
  }

  handleFrame(data) {
    const frame = decodeExecFrame(data, { base64: this.base64 });
    if (!Object.values(EXEC_CHANNEL).includes(frame.channel)) return;
    if (frame.channel === EXEC_CHANNEL.error) {
      const status = execStatusFromPayload(frame.payload);
      this.exitCode = status.exit_code;
      this.pushChunk("status", status.raw);
      this.closed = true;
      return;
    }
    const stream = frame.channel === EXEC_CHANNEL.stdin
      ? "stdin"
      : frame.channel === EXEC_CHANNEL.stdout ? "stdout" : "stderr";
    this.pushChunk(stream, frame.payload);
  }

  pushChunk(stream, data) {
    if (!data) return;
    this.lastActivity = this.now();
    this.chunks.push({ stream, data });
    this.bufferedBytes += data.length;
    while (this.bufferedBytes > this.maxBufferBytes && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      this.bufferedBytes -= dropped.data.length;
      this.droppedChunks += 1;
    }
    this.onOutput({ id: this.id, stream, data });
  }

  write(data) {
    if (this.closed) throw new RancherRequestError("RESOURCE_NOT_FOUND", "终端已关闭");
    // 终端里换行要发 \r，否则远端 shell 不会执行。
    const text = String(data ?? "").replace(/\r?\n/g, "\r");
    if (text.length > 4096) throw new RancherRequestError("INVALID_ARGUMENT", "单次写入不能超过 4096 字节");
    this.socket?.send(encodeExecFrame(EXEC_CHANNEL.stdin, text, { base64: this.base64 }));
    this.lastActivity = this.now();
    return { ok: true };
  }

  resize(cols, rows) {
    if (this.closed) throw new RancherRequestError("RESOURCE_NOT_FOUND", "终端已关闭");
    this.cols = Number(cols) || this.cols;
    this.rows = Number(rows) || this.rows;
    const payload = JSON.stringify({ Width: this.cols, Height: this.rows });
    this.socket?.send(encodeExecFrame(EXEC_CHANNEL.resize, payload, { base64: this.base64 }));
    return { cols: this.cols, rows: this.rows };
  }

  read(maxBytes = 65536) {
    if (this.closed && !this.chunks.length) {
      return { chunks: [], closed: true, exit_code: this.exitCode, dropped: this.droppedChunks };
    }
    const output = [];
    let budget = Math.max(1024, maxBytes);
    while (this.chunks.length && budget > 0) {
      const chunk = this.chunks[0];
      if (chunk.data.length <= budget) {
        this.chunks.shift();
        this.bufferedBytes -= chunk.data.length;
        output.push(chunk);
        budget -= chunk.data.length;
      } else {
        output.push({ stream: chunk.stream, data: chunk.data.slice(0, budget) });
        chunk.data = chunk.data.slice(budget);
        this.bufferedBytes -= budget;
        budget = 0;
      }
    }
    const redacted = output.map((chunk) => ({ stream: chunk.stream, data: redactLog(chunk.data) }));
    return {
      chunks: redacted,
      closed: this.closed,
      exit_code: this.exitCode,
      dropped: this.droppedChunks,
      idle_ms: this.now() - this.lastActivity
    };
  }

  idleFor() {
    return this.now() - this.lastActivity;
  }

  close() {
    if (this.socket && !this.closed) {
      try { this.socket.close(); } catch { /* 已经关闭 */ }
    }
    this.closed = true;
    return { ok: true };
  }
}

function redactLog(text) {
  // 终端输出同样过脱敏，避免 AI 上下文里出现凭据。
  return redactText(String(text ?? "")).text;
}
