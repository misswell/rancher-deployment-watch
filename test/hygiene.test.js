import assert from "assert";
import { readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { test } from "./harness.js";
import { methodNames } from "../lib/bridge-protocol.js";
import { HANDLER_METHODS } from "../lib/mcp-handlers.js";
import { TOOL_INVENTORY } from "../mcp/server/register-tools.js";

const run = promisify(execFile);
const ROOT = new URL("../", import.meta.url);
const ROOT_PATH = path.resolve(new URL("../", import.meta.url).pathname);

async function listJs(dir, collected = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listJs(target, collected);
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      collected.push(target);
    }
  }
  return collected;
}

test("every JavaScript file parses with node --check", async () => {
  const files = await listJs(ROOT_PATH);
  assert.ok(files.length >= 30, `应检查到全部源码，实际 ${files.length}`);
  for (const file of files) {
    try {
      await run(process.execPath, ["--check", file]);
    } catch (error) {
      assert.fail(`${file} 语法检查失败：${error?.stderr || error?.message}`);
    }
  }
});

test("manifest is valid MV3 and ships the MCP settings page", async () => {
  const manifest = JSON.parse(await readFile(new URL("manifest.json", ROOT), "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, "0.6.0");
  assert.ok(manifest.minimum_chrome_version);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.background.type, "module");
  assert.equal(manifest.options_ui.page, "options.html");
  assert.ok(manifest.permissions.includes("storage"));
  assert.ok(manifest.optional_host_permissions.includes("http://127.0.0.1/*"));
  for (const permission of manifest.permissions) {
    assert.ok(!["<all_urls>", "debugger", "webRequestBlocking", "cookies"].includes(permission));
  }
  for (const file of ["options.html", "approval.html", "options.js", "approval.js", "popup.html", "lib/mcp-bridge.js"]) {
    await readFile(new URL(file, ROOT), "utf8");
  }
});

test("extension pages reference only existing element ids", async () => {
  const pages = [
    ["options.html", "options.js"],
    ["approval.html", "approval.js"]
  ];
  for (const [htmlFile, jsFile] of pages) {
    const html = await readFile(new URL(htmlFile, ROOT), "utf8");
    const js = await readFile(new URL(jsFile, ROOT), "utf8");
    const ids = [...js.matchAll(/getElementById\((['"])([\w-]+)\1\)/g)].map((match) => match[2]);
    assert.ok(ids.length >= 5, `${jsFile} 应检查到多个元素 id`);
    for (const id of new Set(ids)) {
      assert.ok(html.includes(`id="${id}"`), `${jsFile} 引用的 #${id} 在 ${htmlFile} 中不存在`);
    }
  }
});

test("every bridge method has an extension handler and every handler is declared", () => {
  const declared = methodNames().sort();
  const implemented = [...HANDLER_METHODS].sort();
  assert.deepStrictEqual(implemented, declared, "扩展实现的方法必须与协议白名单完全一致");
});

test("tool inventory is unique and covers the documented capabilities", () => {
  assert.equal(new Set(TOOL_INVENTORY).size, TOOL_INVENTORY.length);
  const required = [
    "rancher_list_sites",
    "rancher_list_clusters",
    "rancher_list_namespaces",
    "rancher_get_cluster_health",
    "rancher_list_workloads",
    "rancher_get_rollout_status",
    "rancher_get_rollout_history",
    "rancher_list_pods",
    "rancher_get_pod",
    "rancher_get_pod_logs",
    "rancher_get_previous_logs",
    "rancher_get_recent_errors",
    "rancher_list_events",
    "rancher_get_recent_warning_events",
    "rancher_list_nodes",
    "rancher_list_services",
    "rancher_list_ingresses",
    "rancher_get_resource_yaml",
    "rancher_open_console",
    "rancher_restart_deployment",
    "rancher_scale_deployment",
    "rancher_update_deployment_image",
    "rancher_delete_pod",
    "rancher_exec_command",
    "rancher_terminal_start",
    "rancher_terminal_write",
    "rancher_terminal_read",
    "rancher_terminal_resize",
    "rancher_terminal_close"
  ];
  for (const name of required) assert.ok(TOOL_INVENTORY.includes(name), `缺少工具 ${name}`);
  for (const forbidden of ["rancher_request", "rancher_fetch", "rancher_api", "rancher_get_secret_data"]) {
    assert.ok(!TOOL_INVENTORY.includes(forbidden), `不应存在 ${forbidden}`);
  }
});

test("settings page explains how to use MCP without leaving the UI", async () => {
  const html = await readFile(new URL("options.html", ROOT), "utf8");
  const js = await readFile(new URL("options.js", ROOT), "utf8");
  for (const keyword of [
    "接入指引",
    "rancher-mcp init",
    "rancher-mcp bridge status",
    "cd mcp",
    "Codex",
    "Claude Code",
    "Cursor",
    "BRIDGE_DISCONNECTED",
    "BRIDGE_UNPAIRED",
    "STALE_RESOURCE",
    "120 秒"
  ]) {
    assert.ok(html.includes(keyword), `设置页应包含「${keyword}」`);
  }
  assert.ok(js.includes("CLIENT_CONFIGS"), "配置片段应由 options.js 提供");
  assert.ok(js.includes("renderGuide"), "接入指引应随真实状态更新");
  // 界面里不能出现任何真实密钥形态的内容。
  assert.ok(!/pairingKey\s*[:=]\s*"[0-9a-f]{32,}"/i.test(`${html}${js}`));
  for (const id of ["step-1-dot", "step-2-dot", "step-3-dot", "step-4-dot", "client-config", "guide-progress"]) {
    assert.ok(html.includes(`id="${id}"`), `缺少 ${id}`);
  }
});

test("README and PRIVACY document the MCP boundary", async () => {
  const readme = await readFile(new URL("README.md", ROOT), "utf8");
  const privacy = await readFile(new URL("PRIVACY.md", ROOT), "utf8");
  for (const keyword of ["MCP", "rancher-mcp init", "rancher-mcp bridge", "配对密钥", "Claude Code", "Cursor", "Codex"]) {
    assert.ok(readme.includes(keyword), `README 缺少 ${keyword}`);
  }
  for (const keyword of ["MCP", "Cookie", "本机", "日志"]) {
    assert.ok(privacy.includes(keyword), `PRIVACY 缺少 ${keyword}`);
  }
});
