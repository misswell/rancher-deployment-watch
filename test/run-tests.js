// 测试入口：按顺序引入各个套件，再由 harness 统一执行。

import { runAll } from "./harness.js";

import "./regression.test.js";
import "./protocol.test.js";
import "./security.test.js";
import "./rancher-api.test.js";
import "./approval.test.js";
import "./bridge.test.js";
import "./mcp-tools.test.js";
import "./integration.test.js";
import "./hygiene.test.js";

await runAll();
