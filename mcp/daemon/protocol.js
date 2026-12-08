// Daemon 内部协议辅助：共享的帧定义 + 行分隔的 IPC 编解码。

export * from "../shared/bridge-protocol.js";

export const IPC_LINE_LIMIT_BYTES = 4 * 1024 * 1024;

export function encodeFrame(frame) {
  return `${JSON.stringify(frame)}\n`;
}

/**
 * 按行拆分 IPC 缓冲区。返回完整帧与剩余未完成的尾巴。
 */
export function decodeLines(buffer, { limitBytes = IPC_LINE_LIMIT_BYTES } = {}) {
  const frames = [];
  let rest = String(buffer ?? "");
  let index = rest.indexOf("\n");
  while (index >= 0) {
    const line = rest.slice(0, index);
    rest = rest.slice(index + 1);
    index = rest.indexOf("\n");
    if (!line.trim()) continue;
    if (line.length > limitBytes) {
      frames.push({ __oversized: line.length });
      continue;
    }
    try {
      frames.push(JSON.parse(line));
    } catch {
      frames.push({ __malformed: line.slice(0, 200) });
    }
  }
  if (rest.length > limitBytes) {
    rest = "";
    frames.push({ __oversized: limitBytes });
  }
  return { frames, rest };
}

export function frameBytes(frame) {
  return encodeFrame(frame).length;
}
