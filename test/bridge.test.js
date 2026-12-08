import assert from "assert";
import { access, stat } from "node:fs/promises";
import { test } from "./harness.js";
import { BridgeClient, BridgeError } from "../mcp/client/bridge-client.js";
import {
  startTestDaemon,
  getFreePort,
  testConfig,
  FakeExtension,
  TEST_KEY,
  TEST_EXTENSION_ID
} from "./fixtures/daemon.js";
import { probeDaemon, stopDaemon, ensureDaemon, readPidFile, processAlive } from "../mcp/daemon/process-manager.js";

async function withDaemon(run, { config = testConfig(), handlers = {} } = {}) {
  const port = await getFreePort();
  const context = await startTestDaemon({ config, port });
  const extension = new FakeExtension({ port, handlers });
  try {
    await extension.connect();
    await extension.waitForPairing();
    return await run({ ...context, extension });
  } finally {
    extension.close();
    await context.stop();
  }
}

function clientFor(context, key = TEST_KEY) {
  return new BridgeClient({
    socketPath: context.socketPath,
    pairingKey: key,
    clientName: "test-client",
    clientVersion: "0.1.0-test",
    defaultTimeoutMs: 2000
  });
}

test("daemon refuses upgrades from non-extension origins", async () => {
  const port = await getFreePort();
  const context = await startTestDaemon({ config: testConfig(), port });
  const extension = new FakeExtension({ port, origin: "https://evil.example.com" });
  try {
    await assert.rejects(extension.connect(), (error) => /Unexpected server response|403|socket hang up/.test(error.message));
    assert.equal(context.daemon.status().websocket.extensionConnected, false);
  } finally {
    extension.close();
    await context.stop();
  }
});

test("pairs only when the pairing proof matches", async () => {
  const port = await getFreePort();
  const context = await startTestDaemon({ config: testConfig(), port });
  const wrongKey = new FakeExtension({ port, key: "0".repeat(64) });
  try {
    await wrongKey.connect();
    await wrongKey.waitForPairing();
    assert.equal(wrongKey.paired, false, "错误密钥不能通过握手");
    assert.equal(context.daemon.status().websocket.extensionConnected, false);
    assert.ok(context.logs.some((line) => /pairing rejected/.test(line)));

    // MCP 客户端同样要证明自己。
    const badClient = clientFor(context, "1".repeat(64));
    await assert.rejects(badClient.connect(), (error) => error.code === "BRIDGE_UNPAIRED");
    badClient.close();

    const goodClient = clientFor(context);
    await goodClient.connect();
    assert.ok(goodClient.sessionId.startsWith("mcp-"));
    goodClient.close();
  } finally {
    wrongKey.close();
    await context.stop();
  }
});

test("forwards requests to the extension and correlates responses", async () => {
  await withDaemon(async (context) => {
    const client = clientFor(context);
    await client.connect();
    const result = await client.call("site.list", {});
    assert.deepStrictEqual(result, { echo: "site.list", params: {} });
    assert.equal(context.extension.received.length, 1);
    assert.equal(context.daemon.status().ipc.clients, 1);
    client.close();
  }, {
    handlers: {
      "pod.list": async (params) => ({ pods: [{ name: "payment-api" }], params })
    }
  });
});

test("keeps concurrent requests from two MCP clients apart", async () => {
  await withDaemon(async (context) => {
    const alice = clientFor(context);
    const bob = clientFor(context);
    await Promise.all([alice.connect(), bob.connect()]);
    const [first, second] = await Promise.all([
      alice.call("pod.list", { siteId: "site-1", clusterId: "c-m-prod", namespace: "payment", limit: 1 }),
      bob.call("workload.list", { siteId: "site-1", clusterId: "c-m-prod", namespace: "payment", kind: "deployment" })
    ]);
    assert.deepStrictEqual(first.params.namespace, "payment");
    assert.deepStrictEqual(second.params.kind, "deployment");
    assert.equal(first.params.limit, 1, "两个客户端的参数不能串");
    assert.equal(context.daemon.status().ipc.clients, 2);

    // 一个客户端断开不影响另一个。
    alice.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const stillWorks = await bob.call("site.list", {});
    assert.ok(stillWorks);
    bob.close();
  });
});

test("times out unanswered requests with REQUEST_TIMEOUT", async () => {
  await withDaemon(async (context) => {
    const client = clientFor(context);
    await client.connect();
    context.extension.silent = true;
    await assert.rejects(
      client.call("site.list", {}, { timeoutMs: 1200 }),
      (error) => error.code === "REQUEST_TIMEOUT" && /1200/.test(error.message)
    );
    client.close();
  });
});

test("fails in-flight requests when the extension disconnects", async () => {
  await withDaemon(async (context) => {
    const client = clientFor(context);
    await client.connect();
    context.extension.silent = true;
    const pending = client.call("site.list", {}, { timeoutMs: 3000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    context.extension.close();
    await assert.rejects(pending, (error) => error.code === "BRIDGE_DISCONNECTED");
    await assert.rejects(
      client.call("site.list", {}),
      (error) => error.code === "BRIDGE_DISCONNECTED" && /Chrome|扩展/.test(error.message)
    );
    client.close();
  });
});

test("forwards extension events to every MCP client", async () => {
  await withDaemon(async (context) => {
    const first = clientFor(context);
    const second = clientFor(context);
    await Promise.all([first.connect(), second.connect()]);
    const seen = [];
    first.onEvent((frame) => seen.push(frame.event));
    second.onEvent((frame) => seen.push(frame.event));
    context.extension.sendEvent("terminal.output", { terminalId: "t1", stream: "stdout", data: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(seen.includes("terminal.output"));
    first.close();
    second.close();
  });
});

test("enforces permissions at the daemon layer", async () => {
  await withDaemon(async (context) => {
    const client = clientFor(context);
    await client.connect();
    await assert.rejects(
      client.call("operation.commit", { operationId: "op-1", digest: "d" }),
      (error) => error.code === "PERMISSION_DENIED"
    );
    await assert.rejects(
      client.call("exec.command", {
        siteId: "site-1", clusterId: "c", namespace: "payment", pod: "p", command: ["df"]
      }),
      (error) => error.code === "PERMISSION_DENIED"
    );
    // 只读方法不受影响。
    assert.ok(await client.call("pod.get", { siteId: "site-1", clusterId: "c", namespace: "payment", pod: "p" }));
    client.close();
  });
});

test("records audit entries for forwarded calls", async () => {
  await withDaemon(async (context) => {
    const client = clientFor(context);
    await client.connect();
    await client.call("pod.get", { siteId: "site-1", clusterId: "c-m-prod", namespace: "payment", pod: "payment-api" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    const records = await context.audit.recent(10);
    assert.equal(records.length, 1);
    assert.equal(records[0].tool_name, "pod.get");
    assert.equal(records[0].client_name, "test-client");
    assert.equal(records[0].result, "succeeded");
    client.close();
  });
});

test("rejects oversized or malformed IPC frames without crashing", async () => {
  await withDaemon(async (context) => {
    const net = await import("node:net");
    const socket = new net.Socket();
    await new Promise((resolve, reject) => {
      socket.connect(context.socketPath, resolve);
      socket.once("error", reject);
    });
    socket.write(`${"x".repeat(200)}{"no newline"}\n`);
    socket.write("{\"version\":1,\"type\":\"request\",\"requestId\":\"req-1\",\"method\":\"site.list\",\"params\":{},\"junk\":true}\n");
    await new Promise((resolve) => setTimeout(resolve, 200));
    // 未握手的客户端只会收到 BRIDGE_UNPAIRED 类的错误，Daemon 仍然存活。
    assert.equal(context.daemon.ready, true);
    socket.destroy();
    const client = clientFor(context);
    await client.connect();
    client.close();
  });
});

test("stops cleanly and removes the socket file", async () => {
  const port = await getFreePort();
  const workspace = await startTestDaemon({ config: testConfig(), port });
  const socket = workspace.socketPath;
  await workspace.stop();
  await assert.rejects(access(socket));
});

test("daemon status helpers report pid and liveness", async () => {
  const port = await getFreePort();
  const context = await startTestDaemon({ config: testConfig(), port });
  try {
    const status = await probeDaemon({ socketPath: context.socketPath, config: testConfig(), timeoutMs: 2000 });
    assert.equal(status.running, true);
    assert.equal(status.status.state, "running");
    assert.equal(status.status.websocket.port, port);
    assert.equal(processAlive(process.pid), true);
    assert.equal(processAlive(999999), false);
  } finally {
    await context.stop();
  }

  const afterStop = await probeDaemon({ socketPath: context.socketPath, config: testConfig(), timeoutMs: 2000 });
  assert.equal(afterStop.running, false);
  const stopped = await stopDaemon({ socketPath: context.socketPath, config: testConfig() });
  assert.equal(stopped.stopped, false);
  assert.equal(stopped.reason, "not-running");
});

test("keeps socket permissions private", async () => {
  if (process.platform === "win32") return;
  const port = await getFreePort();
  const context = await startTestDaemon({ config: testConfig(), port });
  try {
    const mode = (await stat(context.socketPath)).mode & 0o777;
    assert.equal(mode, 0o600, `Socket 权限应为 0600，实际 ${mode.toString(8)}`);
    const { stat: statDir } = await import("node:fs/promises");
    const dirMode = (await statDir(context.workdir)).mode & 0o777;
    assert.equal(dirMode & 0o077, 0, `Socket 目录不应允许其他用户访问：${dirMode.toString(8)}`);
  } finally {
    await context.stop();
  }
});

test("reuses a running daemon instead of spawning a second one", async () => {
  const port = await getFreePort();
  const context = await startTestDaemon({ config: testConfig(), port });
  try {
    const result = await ensureDaemon({
      socketPath: context.socketPath,
      config: { ...testConfig(), port },
      waitMs: 2000
    });
    assert.equal(result.started, false);
    assert.equal(result.status.state, "running");
  } finally {
    await context.stop();
  }
});

test("spawns a real daemon process, then stops it", async () => {
  const { mkdtemp, writeFile, rm, stat, mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const home = await mkdtemp(path.join(tmpdir(), "rancher-mcp-home-"));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: "", XDG_RUNTIME_DIR: "" };
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_RUNTIME_DIR;
  const configDir = path.join(home, "Library", "Application Support", "rancher-mcp");
  await mkdir(configDir, { recursive: true });
  const configFile = path.join(configDir, "config.json");
  const port = await getFreePort();
  // Unix Socket 路径有长度上限，测试里放在 /tmp 的短目录下。
  const socketDir = await mkdtemp(path.join(tmpdir(), "rmspawn-"));
  const socketPath = path.join(socketDir, "bridge.sock");
  const config = testConfig({ port });
  await writeFile(configFile, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  let started = null;
  try {
    started = await ensureDaemon({
      socketPath,
      config,
      logFile: path.join(configDir, "bridge.log"),
      waitMs: 12000,
      env
    });
    assert.equal(started.started, true, "Daemon 不存在时应自动拉起");
    const probe = await probeDaemon({ socketPath, config, timeoutMs: 3000 });
    assert.equal(probe.running, true);
    const pid = await readPidFile(path.join(configDir, "bridge.pid"));
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.equal(processAlive(pid), true);
    if (process.platform !== "win32") {
      const mode = (await stat(socketPath)).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    await rm(socketDir, { recursive: true, force: true });
  } finally {
    if (started) {
      const stopped = await stopDaemon({
        socketPath,
        config,
        pidFile: path.join(configDir, "bridge.pid")
      });
      assert.equal(stopped.stopped, true);
    }
    await rm(home, { recursive: true, force: true });
  }
});

test("extension bridge reconnects by itself after a daemon restart", async () => {
  const { ExtensionBridge } = await import("../lib/mcp-bridge.js");
  const port = await getFreePort();
  let context = await startTestDaemon({ config: testConfig(), port });
  const { access } = await import("node:fs/promises");
  const states = [];
  const WS = (await import("ws")).default;
  class BrowserLikeWebSocket extends WS {
    constructor(url, protocols) {
      super(url, protocols, { headers: { origin: `chrome-extension://${TEST_EXTENSION_ID}` } });
    }
  }
  const bridge = new ExtensionBridge({
    url: `ws://127.0.0.1:${port}/bridge`,
    extensionId: TEST_EXTENSION_ID,
    pairingKey: TEST_KEY,
    handlers: { dispatch: async () => ({ ok: true }) },
    WebSocketImpl: BrowserLikeWebSocket,
    onState: (status) => states.push(status.state),
    logger: () => {}
  });
  try {
    await bridge.start();
    const deadline = Date.now() + 5000;
    while (bridge.state !== "connected" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(bridge.state, "connected");
    const socketPath = context.socketPath;
    await context.daemon.stop({ removePid: true });
    await access(socketPath).catch(() => {});
    // 同端口同密钥重新起一个 Daemon，扩展应按退避自己连回来。
    context = await startTestDaemon({ config: testConfig(), port });
    const reconnectDeadline = Date.now() + 12000;
    while (bridge.state !== "connected" && Date.now() < reconnectDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(bridge.state, "connected", `扩展未自动重连，状态轨迹：${states.join(" → ")}`);
    assert.ok(states.includes("reconnecting"), "断线后应进入 reconnecting 状态");
  } finally {
    bridge.stop();
    await context.stop();
  }
});

test("pins the paired extension id into the config file", async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const { BridgeDaemon } = await import("../mcp/daemon/index.js");
  const dir = await mkdtemp(path.join(tmpdir(), "rm-pin-"));
  const configFile = path.join(dir, "config.json");
  const port = await getFreePort();
  const config = testConfig({ port });
  await writeFile(configFile, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  const socketPath = path.join(dir, "bridge.sock");
  const daemon = new BridgeDaemon({
    config,
    socketPath,
    configFile,
    logger: () => {},
    idleCheckIntervalMs: 100000
  });
  await daemon.start();
  const extension = new FakeExtension({ port });
  try {
    await extension.connect();
    await extension.waitForPairing();
    const deadline = Date.now() + 2000;
    let stored = "";
    while (Date.now() < deadline) {
      stored = await readFile(configFile, "utf8");
      if (JSON.parse(stored).extensionId) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const parsed = JSON.parse(stored);
    assert.equal(parsed.extensionId, TEST_EXTENSION_ID, "配对后应把扩展 ID 固定到配置文件");
    // 配对密钥仍然只在 0600 配置文件里，且能被读回。
    assert.equal(parsed.pairingKey, TEST_KEY);
  } finally {
    extension.close();
    await daemon.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
