// 把扩展侧的共享模块同步进 mcp/shared，保证两侧协议与脱敏规则永远一致。
// 复制的文件带只读头注释；测试会校验两侧内容完全一致。

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const target = path.resolve(here, "..", "shared");

export const SHARED_FILES = [
  { source: "lib/bridge-protocol.js", target: "bridge-protocol.js" },
  { source: "lib/redaction.js", target: "redaction.js" }
];

const HEADER = "// [generated] 由 scripts/sync-shared.js 从扩展侧同步，请勿手改。\n";

export async function syncShared({ quiet = false } = {}) {
  await mkdir(target, { recursive: true });
  const results = [];
  for (const file of SHARED_FILES) {
    const content = await readFile(path.resolve(root, file.source), "utf8");
    const destination = path.resolve(target, file.target);
    await writeFile(destination, `${HEADER}${content}`, "utf8");
    results.push({ from: file.source, to: `mcp/shared/${file.target}`, bytes: content.length });
    if (!quiet) console.log(`sync ${file.source} → mcp/shared/${file.target}`);
  }
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncShared().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
