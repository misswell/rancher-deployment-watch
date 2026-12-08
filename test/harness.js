// 测试注册表：所有 *.test.js 都通过 test() 注册，由 run-tests.js 统一执行。

export const tests = [];

export function test(name, run) {
  tests.push({ name, run });
}

export function group(prefix) {
  return (name, run) => test(`${prefix} ${name}`, run);
}

export async function runAll({ label = "" } = {}) {
  let failed = 0;
  for (const { name, run } of tests) {
    try {
      await run();
      console.log(`✓ ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`✗ ${name}`);
      console.error(error);
    }
  }
  if (failed) {
    console.error(`\n${failed} / ${tests.length} tests failed${label ? ` (${label})` : ""}`);
    process.exitCode = 1;
  } else {
    console.log(`\n${tests.length} tests passed${label ? ` (${label})` : ""}`);
  }
  return { failed, total: tests.length };
}
