// [generated] 由 scripts/sync-shared.js 从扩展侧同步，请勿手改。
// MCP Bridge 协议：扩展、Bridge Daemon、MCP Server 共用的一份定义。
// 这个文件不含任何浏览器或 Node 专有 API，两侧可以各自引入并得到同样的校验结果。
// mcp/shared/bridge-protocol.js 由 scripts/sync-shared.js 从本文件生成，两侧不得各写一套。

export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_WS_PORT = 17381;
export const BRIDGE_WS_PATH = "/bridge";
export const BRIDGE_WS_HOST = "127.0.0.1";
export const BRIDGE_WS_URL = `ws://${BRIDGE_WS_HOST}:${BRIDGE_WS_PORT}${BRIDGE_WS_PATH}`;

export const BRIDGE_MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
export const BRIDGE_MAX_RESULT_BYTES = 2 * 1024 * 1024;
export const BRIDGE_HEARTBEAT_MS = 20000;
export const BRIDGE_HEARTBEAT_TIMEOUT_MS = 65000;
export const BRIDGE_RECONNECT_MIN_MS = 1000;
export const BRIDGE_RECONNECT_MAX_MS = 30000;
export const BRIDGE_APPROVAL_TIMEOUT_MS = 120000;
export const BRIDGE_REQUEST_TIMEOUT_MS = 12000;
export const BRIDGE_WRITE_TIMEOUT_MS = 30000;
export const BRIDGE_LOGS_TIMEOUT_MS = 30000;
export const BRIDGE_DISCOVERY_TIMEOUT_MS = 20000;
export const BRIDGE_EXEC_TIMEOUT_MS = 30000;
export const PAIRING_KEY_BYTES = 32;
export const PAIRING_KEY_MIN_LENGTH = 32;

export const BRIDGE_MESSAGE_TYPES = [
  "hello-challenge",
  "hello",
  "hello-ok",
  "request",
  "response",
  "cancel",
  "ping",
  "pong",
  "event"
];

export const ERROR_CODES = [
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
];

const ERROR_CODE_SET = new Set(ERROR_CODES);

export function isErrorCode(code) {
  return ERROR_CODE_SET.has(code);
}

export function bridgeError(code, message, details = undefined) {
  const error = {
    code: isErrorCode(code) ? code : "UPSTREAM_ERROR",
    message: String(message || "Bridge 请求失败")
  };
  if (details && typeof details === "object") error.details = details;
  return error;
}

// —— 参数 Schema ——
// 只是一个很小的描述语法：类型、范围、枚举、长度、数组元素。两侧共用，不引入第三方依赖。

const STRING_MAX = 256;

function S(max = STRING_MAX, extra = {}) {
  return { type: "string", min: 1, max, ...extra };
}

function OPTIONAL_STRING(max = STRING_MAX, extra = {}) {
  return { type: "string", min: 1, max, optional: true, ...extra };
}

function OPTIONAL_INT(min, max) {
  return { type: "integer", min, max, optional: true };
}

function INT(min, max, fallback = undefined) {
  const shape = { type: "integer", min, max };
  if (fallback !== undefined) {
    shape.optional = true;
    shape.default = fallback;
  }
  return shape;
}

function BOOL(fallback = false) {
  return { type: "boolean", optional: true, default: fallback };
}

function ENUM(...values) {
  return { type: "string", values };
}

function ARRAY_OF_STRINGS(min = 1, max = 24, itemMax = 512) {
  return { type: "array", items: { type: "string", min: 1, max: itemMax }, min, max };
}

// resource_kind 白名单：资源查询永远不开放任意 API 路径。
export const RESOURCE_KINDS = [
  "Deployment",
  "StatefulSet",
  "DaemonSet",
  "Job",
  "CronJob",
  "Pod",
  "Service",
  "Ingress",
  "Endpoints",
  "Node",
  "Namespace",
  "ConfigMap"
];

export const CONSOLE_RESOURCE_KINDS = ["Cluster", "Namespace", "Deployment", "Pod", "Service"];

export const WORKLOAD_KINDS = ["deployment", "statefulset", "daemonset", "job", "cronjob"];

export const OPERATION_KINDS = ["restart", "scale", "image", "pause", "resume", "deletePod"];

const siteId = () => S(128);
const clusterId = () => S(128);
const namespace = () => S(191);
const resourceName = () => S(253);
const labelSelector = () => OPTIONAL_STRING(1024);

const TARGET = {
  siteId: siteId(),
  clusterId: clusterId()
};

const NAMESPACED_TARGET = {
  ...TARGET,
  namespace: namespace()
};

const NAMED_TARGET = {
  ...NAMESPACED_TARGET,
  name: resourceName()
};

const POD_TARGET = {
  ...NAMESPACED_TARGET,
  pod: resourceName(),
  container: OPTIONAL_STRING(253)
};

const PAGE = {
  limit: INT(1, 500, 100),
  offset: INT(0, 1000000, 0)
};

const LOG_PARAMS = {
  ...POD_TARGET,
  previous: BOOL(false),
  timestamps: BOOL(true),
  tailLines: INT(1, 2000, 200),
  sinceSeconds: OPTIONAL_INT(1, 86400),
  limitBytes: INT(1024, 2097152, 262144)
};

export const BRIDGE_METHODS = {
  "bridge.status": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: {}
  },
  "site.list": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: {}
  },
  "site.get": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { siteId: siteId() }
  },
  "cluster.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { siteId: siteId(), ...PAGE }
  },
  "cluster.get": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...TARGET }
  },
  "cluster.health": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET }
  },
  "namespace.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, ...PAGE }
  },
  "workload.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: {
      ...TARGET,
      kind: OPTIONAL_STRING(32),
      namespace: OPTIONAL_STRING(191),
      name: OPTIONAL_STRING(253),
      labelSelector: labelSelector(),
      includePods: BOOL(false),
      ...PAGE
    }
  },
  "workload.get": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...NAMED_TARGET, kind: OPTIONAL_STRING(32), includePods: BOOL(true) }
  },
  "workload.rolloutStatus": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...NAMED_TARGET, kind: OPTIONAL_STRING(32) }
  },
  "workload.rolloutHistory": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...NAMED_TARGET, kind: OPTIONAL_STRING(32), limit: INT(1, 50, 10) }
  },
  "pod.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: {
      ...TARGET,
      namespace: OPTIONAL_STRING(191),
      labelSelector: labelSelector(),
      ownerKind: OPTIONAL_STRING(32),
      ownerName: OPTIONAL_STRING(253),
      phase: OPTIONAL_STRING(32),
      ...PAGE
    }
  },
  "pod.get": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...POD_TARGET }
  },
  "pod.containers": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...POD_TARGET }
  },
  "pod.conditions": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...POD_TARGET }
  },
  "pod.restartHistory": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...POD_TARGET }
  },
  "logs.pod": {
    permission: "read",
    timeoutMs: BRIDGE_LOGS_TIMEOUT_MS,
    params: { ...LOG_PARAMS }
  },
  "logs.container": {
    permission: "read",
    timeoutMs: BRIDGE_LOGS_TIMEOUT_MS,
    params: { ...LOG_PARAMS, container: resourceName() }
  },
  "logs.previous": {
    permission: "read",
    timeoutMs: BRIDGE_LOGS_TIMEOUT_MS,
    params: { ...LOG_PARAMS, previous: BOOL(true) }
  },
  "logs.recentErrors": {
    permission: "read",
    timeoutMs: BRIDGE_LOGS_TIMEOUT_MS,
    params: {
      ...POD_TARGET,
      tailLines: INT(1, 2000, 500),
      sinceSeconds: INT(1, 86400, 600),
      includePrevious: BOOL(true),
      limitBytes: INT(1024, 2097152, 262144)
    }
  },
  "events.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: {
      ...TARGET,
      namespace: OPTIONAL_STRING(191),
      type: OPTIONAL_STRING(32),
      ...PAGE
    }
  },
  "events.resource": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...NAMED_TARGET, kind: ENUM(...RESOURCE_KINDS), includeWarnings: BOOL(false) }
  },
  "events.warnings": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, namespace: OPTIONAL_STRING(191), limit: INT(1, 500, 100) }
  },
  "node.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, ...PAGE }
  },
  "node.get": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...TARGET, node: resourceName() }
  },
  "node.metrics": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, node: OPTIONAL_STRING(253) }
  },
  "service.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, namespace: OPTIONAL_STRING(191), ...PAGE }
  },
  "ingress.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, namespace: OPTIONAL_STRING(191), ...PAGE }
  },
  "endpoint.list": {
    permission: "read",
    timeoutMs: BRIDGE_DISCOVERY_TIMEOUT_MS,
    params: { ...TARGET, namespace: OPTIONAL_STRING(191), ...PAGE }
  },
  "resource.yaml": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { ...TARGET, kind: ENUM(...RESOURCE_KINDS), namespace: OPTIONAL_STRING(191), name: resourceName() }
  },
  "console.open": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: {
      ...TARGET,
      namespace: OPTIONAL_STRING(191),
      resourceKind: ENUM(...CONSOLE_RESOURCE_KINDS),
      resourceName: OPTIONAL_STRING(253)
    }
  },
  "operation.preview": {
    permission: "operations",
    mutating: true,
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: {
      ...NAMESPACED_TARGET,
      operation: ENUM(...OPERATION_KINDS),
      name: resourceName(),
      container: OPTIONAL_STRING(253),
      replicas: OPTIONAL_INT(0, 500),
      image: OPTIONAL_STRING(512),
      currentImage: OPTIONAL_STRING(512)
    }
  },
  "operation.commit": {
    permission: "operations",
    mutating: true,
    timeoutMs: BRIDGE_WRITE_TIMEOUT_MS,
    params: { operationId: S(96), digest: S(96) }
  },
  "operation.cancel": {
    permission: "operations",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { operationId: S(96) }
  },
  "operation.status": {
    permission: "read",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { operationId: S(96) }
  },
  "exec.capabilities": {
    permission: "terminal",
    timeoutMs: BRIDGE_EXEC_TIMEOUT_MS,
    params: { ...POD_TARGET }
  },
  "exec.command": {
    permission: "terminal",
    mutating: true,
    timeoutMs: BRIDGE_EXEC_TIMEOUT_MS,
    params: {
      ...POD_TARGET,
      command: ARRAY_OF_STRINGS(1, 24, 512),
      timeoutSeconds: INT(1, 60, 15)
    }
  },
  "terminal.start": {
    permission: "terminal",
    mutating: true,
    timeoutMs: BRIDGE_EXEC_TIMEOUT_MS,
    params: {
      ...POD_TARGET,
      command: ARRAY_OF_STRINGS(1, 24, 512),
      cols: INT(1, 500, 80),
      rows: INT(1, 200, 24)
    }
  },
  "terminal.write": {
    permission: "terminal",
    mutating: true,
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { terminalId: S(96), data: S(4096) }
  },
  "terminal.read": {
    permission: "terminal",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { terminalId: S(96), maxBytes: INT(1024, 262144, 65536) }
  },
  "terminal.resize": {
    permission: "terminal",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { terminalId: S(96), cols: INT(1, 500), rows: INT(1, 200) }
  },
  "terminal.close": {
    permission: "terminal",
    timeoutMs: BRIDGE_REQUEST_TIMEOUT_MS,
    params: { terminalId: S(96) }
  }
};

export function methodNames() {
  return Object.keys(BRIDGE_METHODS);
}

export function methodSpec(method) {
  return Object.prototype.hasOwnProperty.call(BRIDGE_METHODS, method) ? BRIDGE_METHODS[method] : null;
}

export function isMutatingMethod(method) {
  return Boolean(methodSpec(method)?.mutating);
}

export function permissionForMethod(method) {
  return methodSpec(method)?.permission || null;
}

export function timeoutForMethod(method) {
  return methodSpec(method)?.timeoutMs || BRIDGE_REQUEST_TIMEOUT_MS;
}

// 这些值一律不接受：任何 URL、任何 API 路径、路径穿越、控制字符。
const UNSAFE_VALUE = /(:\/\/|\/\/|\\|(^|\/)\.\.(\/|$)|\/api\/|\/apis\/|[\u0000-\u001f\u007f])/;

export function looksLikeUrlOrPath(value) {
  return typeof value === "string" && UNSAFE_VALUE.test(value);
}

function validateValue(name, shape, value, path) {
  const label = path ? `${path}.${name}` : name;
  if (value === undefined || value === null) {
    if (shape.optional) return { ok: true, value: shape.default };
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", `缺少参数 ${label}`) };
  }
  if (shape.type === "string") {
    if (typeof value !== "string") {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 必须是字符串`) };
    }
    if (value.length < (shape.min ?? 0) || value.length > (shape.max ?? STRING_MAX)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 长度超出允许范围`) };
    }
    if (shape.values && !shape.values.includes(value)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 只能是 ${shape.values.join(" / ")}`) };
    }
    if (looksLikeUrlOrPath(value)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 只接受资源标识，不接受 URL 或 API 路径`) };
    }
    return { ok: true, value };
  }
  if (shape.type === "integer") {
    if (!Number.isInteger(value)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 必须是整数`) };
    }
    if (value < shape.min || value > shape.max) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 必须在 ${shape.min} 到 ${shape.max} 之间`) };
    }
    return { ok: true, value };
  }
  if (shape.type === "boolean") {
    if (typeof value !== "boolean") {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 必须是布尔值`) };
    }
    return { ok: true, value };
  }
  if (shape.type === "array") {
    if (!Array.isArray(value)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 必须是数组`) };
    }
    if (value.length < shape.min || value.length > shape.max) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 元素个数必须在 ${shape.min} 到 ${shape.max} 之间`) };
    }
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      const result = validateValue(`${index}`, shape.items, value[index], label);
      if (!result.ok) return result;
      items.push(result.value);
    }
    return { ok: true, value: items };
  }
  return { ok: false, error: bridgeError("INVALID_ARGUMENT", `${label} 类型不受支持`) };
}

// 严格模式：出现 Schema 之外字段直接失败，防止 AI 顺手塞进任意 URL 或 API 路径。
export function validateParams(method, params = {}) {
  const spec = methodSpec(method);
  if (!spec) {
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", `未知方法 ${method}`) };
  }
  if (params !== undefined && params !== null && typeof params !== "object") {
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", "params 必须是对象") };
  }
  const input = params || {};
  const shape = spec.params || {};
  for (const key of Object.keys(input)) {
    if (!Object.prototype.hasOwnProperty.call(shape, key)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", `不接受未定义字段 ${key}`) };
    }
  }
  const normalized = {};
  for (const [key, fieldShape] of Object.entries(shape)) {
    const result = validateValue(key, fieldShape, input[key], "");
    if (!result.ok) return result;
    if (result.value !== undefined) normalized[key] = result.value;
  }
  return { ok: true, params: normalized };
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidRequestId(value) {
  return typeof value === "string" && REQUEST_ID.test(value);
}

export function createRequest(requestId, method, params = {}, timeoutMs = undefined) {
  const frame = {
    version: BRIDGE_PROTOCOL_VERSION,
    type: "request",
    requestId,
    method,
    params
  };
  if (timeoutMs) frame.timeoutMs = timeoutMs;
  return frame;
}

export function createResponse(requestId, result) {
  return { version: BRIDGE_PROTOCOL_VERSION, type: "response", requestId, ok: true, result };
}

export function createErrorResponse(requestId, error) {
  return {
    version: BRIDGE_PROTOCOL_VERSION,
    type: "response",
    requestId,
    ok: false,
    error: isErrorCode(error?.code) ? contextError(error) : bridgeError("UPSTREAM_ERROR", error?.message || "Bridge 请求失败")
  };
}

function contextError(error) {
  const result = { code: error.code, message: String(error.message || "") };
  if (error.details && typeof error.details === "object") result.details = error.details;
  return result;
}

export function createCancel(requestId, reason = undefined) {
  const frame = { version: BRIDGE_PROTOCOL_VERSION, type: "cancel", requestId };
  if (reason) frame.reason = String(reason).slice(0, 200);
  return frame;
}

export function createHelloChallenge(nonce) {
  return { version: BRIDGE_PROTOCOL_VERSION, type: "hello-challenge", nonce };
}

export function createHello({ role, nonce, proof, extensionId = undefined, clientName = undefined, clientVersion = undefined }) {
  const frame = { version: BRIDGE_PROTOCOL_VERSION, type: "hello", role, nonce, proof };
  if (extensionId) frame.extensionId = extensionId;
  if (clientName) frame.clientName = clientName;
  if (clientVersion) frame.clientVersion = clientVersion;
  return frame;
}

export function createHelloOk({ sessionId, daemonVersion, capabilities = {} }) {
  return {
    version: BRIDGE_PROTOCOL_VERSION,
    type: "hello-ok",
    sessionId,
    daemonVersion,
    capabilities
  };
}

export function createPing(seq) {
  return { version: BRIDGE_PROTOCOL_VERSION, type: "ping", seq };
}

export function createPong(seq) {
  return { version: BRIDGE_PROTOCOL_VERSION, type: "pong", seq };
}

export function createEvent(event, data = undefined) {
  const frame = { version: BRIDGE_PROTOCOL_VERSION, type: "event", event };
  if (data !== undefined) frame.data = data;
  return frame;
}

export const BRIDGE_EVENTS = [
  "bridge.ready",
  "bridge.extension-connected",
  "bridge.extension-disconnected",
  "bridge.daemon-stopping",
  "approval.pending",
  "approval.decided",
  "terminal.output",
  "terminal.closed"
];

// 握手证明：扩展与 Daemon 用配对密钥对同一个字符串做 HMAC-SHA256，彼此都不传密钥本身。
export function pairingProofMessage(role, clientNonce, daemonNonce) {
  return `rancher-mcp/${BRIDGE_PROTOCOL_VERSION}/hello/${role}/${clientNonce}/${daemonNonce}`;
}

export function isLoopbackHost(host) {
  const text = String(host || "").toLowerCase();
  return text === "127.0.0.1" || text === "localhost" || text === "[::1]" || text === "::1";
}

export function allowedOrigin(extensionId) {
  return extensionId ? `chrome-extension://${extensionId}` : null;
}

// Host 头与 Origin 双检，挡掉 DNS Rebinding 与页面脚本伪造。
// 已记录扩展 ID 时只接受该扩展；首次配对时接受任意 chrome-extension:// Origin，握手成功后把扩展 ID 落盘。
export function checkUpgradeRequest({ origin, host, extensionId, hostHeaderPort = BRIDGE_WS_PORT }) {
  const allowedHosts = new Set([
    `127.0.0.1:${hostHeaderPort}`,
    `localhost:${hostHeaderPort}`,
    `[::1]:${hostHeaderPort}`
  ]);
  if (!allowedHosts.has(String(host || "").toLowerCase())) {
    return bridgeError("PERMISSION_DENIED", `拒绝非本机 Host：${host || "空"}`);
  }
  if (!origin) {
    return bridgeError("PERMISSION_DENIED", "缺少 Origin，拒绝连接");
  }
  const text = String(origin);
  if (!text.startsWith("chrome-extension://")) {
    return bridgeError("PERMISSION_DENIED", `拒绝非扩展 Origin：${text}`);
  }
  if (extensionId && text !== allowedOrigin(extensionId)) {
    return bridgeError("PERMISSION_DENIED", `拒绝未知 Origin：${text}`);
  }
  return null;
}

export function extensionIdFromOrigin(origin) {
  const text = String(origin || "");
  if (!text.startsWith("chrome-extension://")) return "";
  return text.slice("chrome-extension://".length).replace(/\/$/, "");
}

// 只审结构，不做业务校验；transport 负责大小限制。
export function validateEnvelope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", "消息必须是对象") };
  }
  if (raw.version !== BRIDGE_PROTOCOL_VERSION) {
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", `协议版本必须是 ${BRIDGE_PROTOCOL_VERSION}`) };
  }
  if (!BRIDGE_MESSAGE_TYPES.includes(raw.type)) {
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", `未知消息类型 ${raw.type}`) };
  }
  if (raw.type === "request") {
    if (!isValidRequestId(raw.requestId)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", "requestId 非法") };
    }
    const spec = methodSpec(raw.method);
    if (!spec) return { ok: false, error: bridgeError("INVALID_ARGUMENT", `未知方法 ${raw.method}`) };
    const params = validateParams(raw.method, raw.params || {});
    if (!params.ok) return params;
    raw.params = params.params;
    return { ok: true, message: raw };
  }
  if (raw.type === "response" || raw.type === "cancel") {
    if (!isValidRequestId(raw.requestId)) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", "requestId 非法") };
    }
  }
  if (raw.type === "hello" || raw.type === "hello-challenge") {
    if (typeof raw.nonce !== "string" || raw.nonce.length < 8 || raw.nonce.length > 128) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", "nonce 非法") };
    }
  }
  if (raw.type === "hello-ok") {
    if (typeof raw.sessionId !== "string" || raw.sessionId.length > 128) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", "sessionId 非法") };
    }
    if (!raw.error && (!raw.capabilities || typeof raw.capabilities !== "object")) {
      return { ok: false, error: bridgeError("INVALID_ARGUMENT", "capabilities 缺失") };
    }
  }
  if (raw.type === "event" && !BRIDGE_EVENTS.includes(raw.event)) {
    return { ok: false, error: bridgeError("INVALID_ARGUMENT", `未知事件 ${raw.event}`) };
  }
  return { ok: true, message: raw };
}

// 审计用的方法分类，扩展和 Daemon 都要按同一张表记录。
export function auditOperationLabel(method) {
  const map = {
    "operation.preview": "preview",
    "operation.commit": "commit",
    "operation.cancel": "cancel",
    "exec.command": "exec",
    "terminal.start": "terminal-start",
    "terminal.write": "terminal-write",
    "terminal.close": "terminal-close",
    "console.open": "open-console"
  };
  return map[method] || method;
}
