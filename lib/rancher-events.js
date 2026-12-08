// Kubernetes Events 归一化：同时兼容核心 v1（involvedObject / message / count）
// 与 events.k8s.io/v1（regarding / note / series）。输出字段固定，便于 AI 引用证据。

import { encodeSegment, withQuery } from "./rancher-api.js";

export const EVENT_OUTPUT_FIELDS = [
  "type",
  "reason",
  "message",
  "count",
  "first_timestamp",
  "last_timestamp",
  "regarding_kind",
  "regarding_name",
  "regarding_namespace",
  "source"
];

export function eventsApiPath({ namespace } = {}) {
  return namespace
    ? `/api/v1/namespaces/${encodeSegment(namespace)}/events`
    : "/api/v1/events";
}

export function eventsV1ApiPath({ namespace } = {}) {
  return namespace
    ? `/apis/events.k8s.io/v1/namespaces/${encodeSegment(namespace)}/events`
    : "/apis/events.k8s.io/v1/events";
}

export function eventsQuery({ limit = 100, type = undefined, fieldSelector = undefined, labelSelector = undefined } = {}) {
  return withQuery("", {
    limit,
    type,
    fieldSelector,
    labelSelector
  });
}

function toTime(value) {
  if (!value) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : String(value);
}

function earliest(first, second) {
  if (!first) return second || "";
  if (!second) return first;
  const left = Date.parse(first);
  const right = Date.parse(second);
  if (!Number.isFinite(left)) return second;
  if (!Number.isFinite(right)) return first;
  return left <= right ? first : second;
}

export function normalizeEvent(raw) {
  const regarding = raw?.regarding || raw?.involvedObject || {};
  const series = raw?.series || {};
  const count = Number(raw?.count ?? series.count ?? raw?.deprecatedCount ?? 1);
  const message = raw?.message ?? raw?.note ?? "";
  const firstTimestamp = toTime(
    raw?.firstTimestamp
    || raw?.deprecatedFirstTimestamp
    || raw?.eventTime
    || series.firstObservedTime
    || raw?.metadata?.creationTimestamp
  );
  const lastTimestamp = toTime(
    raw?.lastTimestamp
    || raw?.deprecatedLastTimestamp
    || series.lastObservedTime
    || raw?.eventTime
    || raw?.metadata?.creationTimestamp
  );
  const source = raw?.source
    ? [raw.source.component, raw.source.host].filter(Boolean).join("@")
    : [raw?.reportingController, raw?.reportingInstance].filter(Boolean).join("@");
  return {
    type: raw?.type || "Normal",
    reason: raw?.reason || "",
    message: String(message),
    count: Number.isFinite(count) && count > 0 ? Math.floor(count) : 1,
    first_timestamp: firstTimestamp,
    last_timestamp: lastTimestamp,
    regarding_kind: regarding.kind || "",
    regarding_name: regarding.name || "",
    regarding_namespace: regarding.namespace || raw?.metadata?.namespace || "",
    regarding_uid: regarding.uid || "",
    regarding_field_path: regarding.fieldPath || "",
    source: source || "",
    action: raw?.action || "",
    name: raw?.metadata?.name || "",
    namespace: raw?.metadata?.namespace || "",
    event_time: toTime(raw?.eventTime)
  };
}

export function eventSortTime(event) {
  const time = Date.parse(event?.last_timestamp || event?.event_time || event?.first_timestamp || "");
  return Number.isFinite(time) ? time : 0;
}

export function sortEvents(events = [], direction = "desc") {
  const sorted = [...events].sort((left, right) => {
    const delta = eventSortTime(left) - eventSortTime(right);
    return direction === "asc" ? delta : -delta;
  });
  return sorted;
}

// 同 reason + 同对象 + 同 message 的重复事件合并计数，避免刷屏。
export function dedupeEvents(events = []) {
  const map = new Map();
  for (const event of events) {
    const key = `${event.regarding_kind}|${event.regarding_name}|${event.reason}|${event.message}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, { ...event });
      continue;
    }
    existing.count += event.count;
    existing.first_timestamp = earliest(existing.first_timestamp, event.first_timestamp);
    const existingLast = Date.parse(existing.last_timestamp || "");
    const eventLast = Date.parse(event.last_timestamp || "");
    if (!Number.isFinite(existingLast) || (Number.isFinite(eventLast) && eventLast > existingLast)) {
      existing.last_timestamp = event.last_timestamp;
    }
  }
  return sortEvents([...map.values()]);
}

export function filterEvents(events = [], { type = undefined, kind = undefined, name = undefined, namespace = undefined } = {}) {
  return events.filter((event) => {
    if (type && String(event.type).toLowerCase() !== String(type).toLowerCase()) return false;
    if (kind && String(event.regarding_kind).toLowerCase() !== String(kind).toLowerCase()) return false;
    if (name && event.regarding_name !== name) return false;
    if (namespace && event.regarding_namespace && event.regarding_namespace !== namespace) return false;
    return true;
  });
}

export function warningEvents(events = []) {
  return events.filter((event) => String(event.type).toLowerCase() === "warning");
}

export function summarizeEvents(events = []) {
  const warnings = warningEvents(events);
  const reasons = {};
  for (const event of warnings) {
    const key = event.reason || "Unknown";
    reasons[key] = (reasons[key] || 0) + event.count;
  }
  return {
    total: events.length,
    warnings: warnings.length,
    normal: events.length - warnings.length,
    reasons,
    latest_warning_at: warnings.length ? sortEvents(warnings)[0].last_timestamp : ""
  };
}

export function eventsResult(payload, { limit = 100, fieldSelector = undefined } = {}) {
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const events = dedupeEvents(items.map(normalizeEvent));
  const limited = events.slice(0, Math.max(1, Math.min(500, limit)));
  return {
    events: limited,
    total: events.length,
    truncated: limited.length < events.length,
    summary: summarizeEvents(events)
  };
}
