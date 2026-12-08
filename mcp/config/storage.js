// 配置读写：原子写入 + 0600 权限。配对密钥只在配置文件里，不进任何导出。

import { randomBytes } from "node:crypto";
import { chmod } from "node:fs/promises";
import {
  configPath,
  readJsonFile,
  writeSecureFile,
  ensureSecureDir,
  configDir,
} from "./paths.js";
import { DEFAULT_CONFIG, clampConfig, CONFIG_EXPORT_FIELDS, PERMISSION_LABELS } from "./defaults.js";

export const PAIRING_KEY_BYTES = 32;

export function createPairingKey() {
  return randomBytes(PAIRING_KEY_BYTES).toString("hex");
}

export async function loadConfig({ file = null } = {}) {
  const target = file || configPath();
  const raw = await readJsonFile(target, null);
  if (!raw) return { ...clampConfig(DEFAULT_CONFIG), __exists: false, __path: target };
  const config = clampConfig(raw);
  return { ...config, __exists: true, __path: target };
}

export async function saveConfig(config, { file = null } = {}) {
  const target = file || configPath();
  await ensureSecureDir(configDir());
  const stored = clampConfig(config);
  const payload = { ...stored };
  delete payload.__exists;
  delete payload.__path;
  await writeSecureFile(target, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  return { ...stored, __exists: true, __path: target };
}

export async function initConfig({ file = null, extensionId = "" } = {}) {
  const existing = await loadConfig({ file });
  if (existing.__exists && existing.pairingKey) {
    return { created: false, config: existing, pairingKey: existing.pairingKey };
  }
  const pairingKey = createPairingKey();
  const config = await saveConfig({
    ...existing,
    pairingKey,
    extensionId: extensionId || existing.extensionId || ""
  }, { file });
  return { created: true, config, pairingKey };
}

export async function rotatePairingKey({ file = null } = {}) {
  const config = await loadConfig({ file });
  const pairingKey = createPairingKey();
  const saved = await saveConfig({ ...config, pairingKey }, { file });
  return { config: saved, pairingKey };
}

export async function revokePairingKey({ file = null } = {}) {
  const config = await loadConfig({ file });
  const saved = await saveConfig({ ...config, pairingKey: "" }, { file });
  return { config: saved };
}

export async function setPermissions(patch = {}, { file = null } = {}) {
  const config = await loadConfig({ file });
  const enabled = Object.keys(patch).filter((key) => Object.prototype.hasOwnProperty.call(PERMISSION_LABELS, key));
  if (enabled.length === 0) {
    throw new Error(`可设置的权限级别：${Object.keys(PERMISSION_LABELS).join(" / ")}`);
  }
  const permissions = { ...config.permissions };
  for (const key of enabled) {
    if (key !== "readOnly") permissions[key] = patch[key] === true;
  }
  return saveConfig({ ...config, permissions }, { file });
}

// 导出配置时永远不包含配对密钥。
export function exportConfig(config) {
  const output = {};
  for (const field of CONFIG_EXPORT_FIELDS) output[field] = config[field];
  return output;
}

export async function chmodConfigFile(file = configPath()) {
  try {
    await chmod(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function describePermissions(permissions) {
  return Object.entries(permissions)
    .map(([key, value]) => `${PERMISSION_LABELS[key] || key}: ${value ? "开启" : "关闭"}`)
    .join("；");
}
