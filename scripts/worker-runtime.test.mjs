import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const workers = "apps/elves-workspace/src/workers";
const { WorkerBudget } = await importWorkspaceModule(`${workers}/runtime/workerBudget.ts`);
const { WorkerRuntime } = await importWorkspaceModule(`${workers}/runtime/workerRuntime.ts`);
const target = { authEpoch: 1, scopeKey: "thread:a", targetId: "file", revision: "1" };

test("高亮池与代码块共享高亮配额，不能侵占文档和图片的全部线程", async () => {
  for (const mobile of [true, false]) {
    const budget = new WorkerBudget(mobile);
    const diff = await budget.acquire(2, true);
    assert.equal(diff.size, mobile ? 1 : 2);
    assert.equal(await budget.acquire(1, true), null);
    const document = await budget.acquire();
    assert.ok(document);
    diff.release();
    document.release();
    assert.equal(budget.available, mobile ? 2 : 4);
  }
});

test("文档行偏移索引兼容各种换行、末尾空行、中文和最长行", async () => {
  const { indexText, lineAt } = await importWorkspaceModule(`${workers}/document/documentModel.ts`);
  for (const text of ["", "abc\r\n中文\r末尾\n", "\r\n\r", "abc\n" + "测试\n".repeat(60000)]) {
    const { offsets, widest } = indexText(text);
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    assert.deepEqual(
      Array.from(offsets, (_, i) => lineAt(text, offsets, i)),
      lines,
    );
    assert.equal(
      lineAt(text, offsets, widest),
      lines.reduce((a, b) => (a.length >= b.length ? a : b)),
    );
  }
});

test("[LP-0744] 超长单行按 4096 字符切片并保留行号映射，超多行虚拟源码总高度受限于 8,000,000px", async () => {
  const docMod = await importWorkspaceModule(`${workers}/document/documentModel.ts`);
  const layoutMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/virtualSourceLayout.ts");
  const longText = "A".repeat(20000);
  const indexed = docMod.indexText(longText);
  assert.equal(indexed.offsets.length, 5, "20000 字符单行须切分为 5 个 <=4096 显示行");
  for (let i = 0; i < indexed.offsets.length; i += 1) {
    const seg = docMod.lineAt(longText, indexed.offsets, i);
    assert.ok(seg.length > 0 && seg.length <= 4096, `切片长度超限: ${seg.length}`);
    assert.equal(indexed.lineNumbers?.[i], 1, "同逻辑行切片须保留原行号 1");
  }
  assert.equal(layoutMod.computeVirtualSourceHeightPx(450000 * 21, 16), 8_000_000);
  assert.equal(layoutMod.computeVirtualSourceHeightPx(200, 16), 216);
});

function fixture(t) {
  const requests = [];
  const runtime = new WorkerRuntime(new WorkerBudget(true), () => ({
    postMessage({ taskId, input }) {
      const callback = this.onmessage;
      requests.push({ input, worker: this, reply: (result, id = taskId) => callback({ data: { taskId: id, result } }) });
    },
    terminate() {
      this.closed = true;
    },
  }));
  t.after(() => runtime.reset());
  return { runtime, requests };
}

test("计算任务按优先级出队，同一类别串行且跨类别遵守移动预算", async t => {
  const { runtime, requests } = fixture(t);
  const lease = await runtime.budget.acquire(1);
  const jobs = [3, 1, 2, 0].map(priority => runtime.run(priority === 0 ? "image" : "document", target, priority, priority, runtime.signal));
  for (const priority of [0, 1, 2, 3]) {
    await tick();
    assert.equal(requests.length, priority + 1);
    assert.equal(requests.at(-1).input, priority);
    requests.at(-1).reply(priority);
  }
  assert.deepEqual(await Promise.all(jobs), [3, 1, 2, 0]);
  assert.equal(runtime.metrics.started, 2);
  lease.release();
  runtime.reset();
  assert.equal(runtime.budget.available, 2);
});

test("同目标新版本替换旧请求，不串会话，授权撤销拒绝迟到回包", async t => {
  const { runtime, requests } = fixture(t);
  const run = (changes = {}) => runtime.run("document", { ...target, ...changes }, 1, {}, runtime.signal);
  const old = assert.rejects(run(), { name: "AbortError" });
  await tick();
  const next = run({ revision: "2" });
  const other = assert.rejects(run({ scopeKey: "thread:b" }), { name: "AbortError" });
  await old;
  await tick();
  assert.equal(requests[0].worker.closed, true);
  requests[0].reply("stale");
  requests[1].reply("mismatch", "0");
  requests[1].reply("new");
  assert.equal(await next, "new");
  await tick();
  assert.equal(requests.length, 3);
  runtime.reset();
  requests[2].reply("late");
  await other;
  assert.equal(runtime.metrics.completed, 1);
  assert.equal(runtime.budget.available, 2);
});

test("脚本异常回收线程，下次任务重新创建，空闲后释放", async t => {
  const { runtime, requests } = fixture(t);
  const run = () => runtime.run("image", target, 0, {}, runtime.signal);
  const failed = assert.rejects(run(), /不可用/);
  await tick();
  requests[0].worker.onerror();
  await failed;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const next = run();
  await tick();
  requests[1].reply("png");
  assert.equal(await next, "png");
  t.mock.timers.tick(29_999);
  assert.equal(runtime.budget.available, 1);
  t.mock.timers.tick(1);
  assert.equal(runtime.budget.available, 2);
  assert.equal(runtime.metrics.started, 2);
});
