// 设置页：MCP 开关、配对密钥、Bridge 状态、AI 权限与操作记录。
// 页面只读写 chrome.storage.local，实际连接由 background 的 Service Worker 负责。

import { SETTINGS_KEY, WATCHES_KEY } from "./lib/rancher.js";
import {
  MCP_PAIRING_STORAGE_KEY,
  mcpSettingsFromSettings,
  settingsWithMcp
} from "./lib/mcp-settings.js";
import { BRIDGE_STATUS_STORAGE_KEY } from "./lib/mcp-bridge.js";
import { MCP_AUDIT_STORAGE_KEY } from "./lib/mcp-audit.js";
import { sitesFromWatches } from "./lib/rancher-sites.js";

const PAIRING_MIN_LENGTH = 32;
const LOCAL_ORIGIN = "http://127.0.0.1/*";

// 接入指引里展示的三份客户端配置：只描述「启动哪个命令」，不含任何密钥。
const CLIENT_CONFIGS = {
  codex: {
    label: "Codex",
    code: `[mcp_servers.rancher]\ncommand = "rancher-mcp"\nargs = ["mcp"]`,
    note: "写入 ~/.codex/config.toml；没有执行 npm link 时 command 改成 node，args 补上 mcp/bin/rancher-mcp.js 的绝对路径。"
  },
  claude: {
    label: "Claude Code",
    code: "claude mcp add rancher -- rancher-mcp mcp",
    note: "等价于在 ~/.claude.json 的 mcpServers.rancher 里写 {\"command\":\"rancher-mcp\",\"args\":[\"mcp\"]}。"
  },
  cursor: {
    label: "Cursor",
    code: `{\n  "mcpServers": {\n    "rancher": {\n      "command": "rancher-mcp",\n      "args": ["mcp"]\n    }\n  }\n}`,
    note: "写入 ~/.cursor/mcp.json（或项目级 .cursor/mcp.json）。"
  }
};
let activeClient = "codex";

const el = {
  version: document.getElementById("version"),
  enabled: document.getElementById("mcp-enabled"),
  bridgeDot: document.getElementById("bridge-dot"),
  bridgeState: document.getElementById("bridge-state"),
  bridgeUrl: document.getElementById("bridge-url"),
  bridgeClients: document.getElementById("bridge-clients"),
  bridgeLast: document.getElementById("bridge-last"),
  bridgeError: document.getElementById("bridge-error"),
  reconnect: document.getElementById("reconnect"),
  requestLocal: document.getElementById("request-local"),
  pairingState: document.getElementById("pairing-state"),
  pairingKey: document.getElementById("pairing-key"),
  savePairing: document.getElementById("save-pairing"),
  clearPairing: document.getElementById("clear-pairing"),
  permOperations: document.getElementById("perm-operations"),
  permTerminal: document.getElementById("perm-terminal"),
  sites: document.getElementById("sites"),
  auditRows: document.getElementById("audit-rows"),
  auditEmpty: document.getElementById("audit-empty"),
  guideProgress: document.getElementById("guide-progress"),
  clientConfig: document.getElementById("client-config"),
  clientConfigNote: document.getElementById("client-config-note"),
  copyClientConfig: document.getElementById("copy-client-config"),
  steps: [1, 2, 3, 4].map((index) => ({
    dot: document.getElementById(`step-${index}-dot`),
    state: document.getElementById(`step-${index}-state`)
  })),
  tabs: ["codex", "claude", "cursor"].map((client) => document.getElementById(`tab-${client}`))
};

let settings = {};
let watches = [];

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

function statusText(status) {
  switch (status?.state) {
    case "connected": return "已连接";
    case "connecting": return "连接中";
    case "reconnecting": return "重连中";
    case "unpaired": return "未配对";
    case "stopped": return "已停止";
    case "idle": return "未启用";
    case "error": return "错误";
    default: return status?.connected ? "已连接" : "未连接";
  }
}

async function loadState() {
  const data = await chrome.storage.local.get([
    SETTINGS_KEY,
    WATCHES_KEY,
    MCP_PAIRING_STORAGE_KEY,
    BRIDGE_STATUS_STORAGE_KEY,
    MCP_AUDIT_STORAGE_KEY
  ]);
  settings = data[SETTINGS_KEY] || {};
  watches = data[WATCHES_KEY] || [];
  renderBridge(data[BRIDGE_STATUS_STORAGE_KEY] || {});
  renderPairing(data[MCP_PAIRING_STORAGE_KEY] || "");
  renderPermissions();
  await renderGuide(data[MCP_PAIRING_STORAGE_KEY] || "", data[BRIDGE_STATUS_STORAGE_KEY] || {});
  await renderSites();
  renderAudit(data[MCP_AUDIT_STORAGE_KEY] || []);
}

function setStep(index, state, text, tone = "muted") {
  const step = el.steps[index - 1];
  if (!step) return;
  step.state.textContent = text;
  step.dot.className = `step-dot${tone === "ok" ? " ok" : tone === "bad" ? " bad" : ""}`;
}

// 把 4 步指引跟真实状态对齐：哪一步已完成、哪一步卡住了。
async function renderGuide(pairingKey, bridgeStatus) {
  const configured = typeof pairingKey === "string" && pairingKey.length >= PAIRING_MIN_LENGTH;
  const mcp = mcpSettingsFromSettings(settings);
  let localGranted = false;
  try {
    localGranted = Boolean(await chrome.permissions.contains({ origins: [LOCAL_ORIGIN] }));
  } catch {
    localGranted = false;
  }
  const connected = Boolean(bridgeStatus?.connected);
  setStep(1, "muted", "需在终端执行");
  setStep(2, configured ? "ok" : "bad", configured ? "已配置" : "未配置");
  setStep(3, mcp.enabled && localGranted ? "ok" : "bad",
    mcp.enabled && localGranted ? "已启用并授权" : mcp.enabled ? "已启用，未授权本地连接" : "未启用");
  setStep(4, connected ? "ok" : "bad", connected ? "Bridge 已连接" : statusText(bridgeStatus));
  const done = [configured, mcp.enabled && localGranted, connected].filter(Boolean).length;
  el.guideProgress.textContent = `已完成 ${done} / 3（第 1 步在终端执行）`;
}

function renderClientConfig() {
  const config = CLIENT_CONFIGS[activeClient] || CLIENT_CONFIGS.codex;
  el.clientConfig.textContent = config.code;
  el.clientConfigNote.textContent = config.note;
  for (const tab of el.tabs) {
    tab.classList.toggle("active", tab.id === `tab-${activeClient}`);
  }
}

async function copyText(text, button) {
  const value = String(text ?? "");
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    // 剪贴板不可用时的兜底：选中命令行内容，用户手动复制。
    const range = document.createRange();
    range.selectNodeContents(button.closest(".cmd")?.querySelector("code") || el.clientConfig);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return;
  }
  const original = button.textContent;
  button.textContent = "已复制";
  setTimeout(() => { button.textContent = original; }, 1500);
}

function renderBridge(status) {
  const connected = Boolean(status?.connected);
  const state = status?.state || "idle";
  el.bridgeDot.className = `dot ${connected ? "ok" : state === "error" || state === "unpaired" ? "bad" : ""}`;
  el.bridgeState.textContent = statusText(status);
  el.bridgeUrl.textContent = status?.url || "ws://127.0.0.1:17381/bridge";
  el.bridgeClients.textContent = String(status?.clients ?? 0);
  el.bridgeLast.textContent = formatTime(status?.lastConnectedAt);
  el.bridgeError.textContent = status?.lastError || "—";
}

function renderPairing(key) {
  const configured = typeof key === "string" && key.length >= PAIRING_MIN_LENGTH;
  el.pairingState.textContent = configured ? `已配置（${key.length} 字符）` : "未配置";
  if (!configured) el.pairingKey.value = "";
}

function renderPermissions() {
  const mcp = mcpSettingsFromSettings(settings);
  el.enabled.checked = mcp.enabled;
  el.permOperations.checked = mcp.permissions.operations;
  el.permTerminal.checked = mcp.permissions.terminal;
}

async function renderSites() {
  const sites = await sitesFromWatches(watches, settings);
  if (!sites.length) {
    el.sites.textContent = "还没有监控项；先在扩展主界面添加 Rancher Deployment。";
    return;
  }
  el.sites.innerHTML = "";
  const list = document.createElement("ul");
  list.style.margin = "0";
  for (const site of sites) {
    const item = document.createElement("li");
    item.textContent = `${site.label} — Cluster ${site.clusters.join(", ") || "（无）"}，监控 ${site.watchCount} 项`;
    list.appendChild(item);
  }
  el.sites.appendChild(list);
}

function renderAudit(records) {
  const rows = Array.isArray(records) ? records.slice(0, 50) : [];
  el.auditRows.innerHTML = "";
  el.auditEmpty.style.display = rows.length ? "none" : "block";
  for (const record of rows) {
    const tr = document.createElement("tr");
    const cells = [
      formatTime(record.timestamp),
      record.client_name || "—",
      record.tool_name || "—",
      [record.namespace, record.resource_name].filter(Boolean).join("/") || "—",
      record.approval_status || "—",
      record.error_code ? `${record.result} (${record.error_code})` : (record.result || "—")
    ];
    for (const value of cells) {
      const td = document.createElement("td");
      td.textContent = String(value);
      tr.appendChild(td);
    }
    el.auditRows.appendChild(tr);
  }
}

async function saveSettings(patch) {
  settings = settingsWithMcp(settings, patch);
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  renderPermissions();
}

el.version.textContent = `v${chrome.runtime.getManifest().version}`;

document.addEventListener("click", (event) => {
  const copyButton = event.target.closest?.("[data-copy]");
  if (copyButton) {
    copyText(copyButton.dataset.copy, copyButton);
    return;
  }
  const tab = event.target.closest?.("[data-client]");
  if (tab) {
    activeClient = tab.dataset.client;
    renderClientConfig();
  }
});

if (el.copyClientConfig) {
  el.copyClientConfig.addEventListener("click", () => {
    copyText(CLIENT_CONFIGS[activeClient]?.code || "", el.copyClientConfig);
  });
}

el.enabled.addEventListener("change", () => {
  saveSettings({ enabled: el.enabled.checked });
});

el.permOperations.addEventListener("change", () => {
  saveSettings({ permissions: { operations: el.permOperations.checked } });
});

el.permTerminal.addEventListener("change", () => {
  saveSettings({ permissions: { terminal: el.permTerminal.checked } });
});

el.reconnect.addEventListener("click", async () => {
  el.bridgeState.textContent = "连接中";
  try {
    await chrome.runtime.sendMessage({ type: "mcp-bridge-restart" });
  } catch {
    el.bridgeError.textContent = "后台 Service Worker 未响应，请重新打开页面";
  }
  await loadState();
});

el.requestLocal.addEventListener("click", async () => {
  try {
    const granted = await chrome.permissions.request({ origins: [LOCAL_ORIGIN] });
    el.bridgeError.textContent = granted ? "本地连接权限已授予" : "未授予本地连接权限";
  } catch (error) {
    el.bridgeError.textContent = `授权失败：${error?.message || "未知原因"}`;
  }
});

el.savePairing.addEventListener("click", async () => {
  const key = el.pairingKey.value.trim();
  if (key.length < PAIRING_MIN_LENGTH) {
    el.pairingState.textContent = `密钥至少 ${PAIRING_MIN_LENGTH} 个字符，请粘贴 rancher-mcp init 的完整输出`;
    return;
  }
  await chrome.storage.local.set({ [MCP_PAIRING_STORAGE_KEY]: key });
  el.pairingKey.value = "";
  await chrome.runtime.sendMessage({ type: "mcp-bridge-restart" }).catch(() => {});
  await loadState();
});

el.clearPairing.addEventListener("click", async () => {
  await chrome.storage.local.remove(MCP_PAIRING_STORAGE_KEY);
  await chrome.runtime.sendMessage({ type: "mcp-bridge-stop" }).catch(() => {});
  await loadState();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[BRIDGE_STATUS_STORAGE_KEY] || changes[SETTINGS_KEY] || changes[WATCHES_KEY]) loadState();
  if (changes[MCP_AUDIT_STORAGE_KEY]) loadState();
});

renderClientConfig();
loadState().catch((error) => {
  el.bridgeError.textContent = `读取设置失败：${error?.message || "未知原因"}`;
});
