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

test("3.7-3: useTextIndex 为 <128 KiB 文本提供 16 槽 / 4 MiB LRU，超限驱逐且随 authEpoch 清空", async () => {
  const { workerRuntime } = await importWorkspaceModule(`${workers}/runtime/workerRuntime.ts`);
  const textIndexMod = await importWorkspaceModule(`${workers}/document/useTextIndex.ts`);

  assert.equal(typeof textIndexMod.getOrCreateCachedTextIndex, "function", "useTextIndex.ts 必须导出 getOrCreateCachedTextIndex");
  assert.equal(typeof textIndexMod.peekCachedTextIndex, "function", "useTextIndex.ts 必须导出 peekCachedTextIndex");
  assert.equal(typeof textIndexMod.storeCachedTextIndex, "function", "useTextIndex.ts 必须导出 storeCachedTextIndex");
  assert.equal(typeof textIndexMod.clearCachedTextIndexes, "function", "useTextIndex.ts 必须导出 clearCachedTextIndexes");
  assert.equal(typeof textIndexMod.getCachedTextIndexStats, "function", "useTextIndex.ts 必须导出 getCachedTextIndexStats");
  assert.equal(textIndexMod.MAX_TEXT_INDEX_CACHE_ENTRIES, 16);
  assert.equal(textIndexMod.MAX_TEXT_INDEX_CACHE_BYTES, 4 * 1024 * 1024);

  textIndexMod.clearCachedTextIndexes();

  // 1) <128 KiB 命中复用（=== 同一索引对象），>=128 KiB 不入同步缓存
  const smallDoc = "const a = 1;\n".repeat(400);
  const idx1 = textIndexMod.getOrCreateCachedTextIndex(smallDoc);
  const idx2 = textIndexMod.getOrCreateCachedTextIndex(smallDoc);
  assert.equal(idx1, idx2, "<128 KiB 文本二次索引必须按 === 引用命中 LRU");
  const largeDoc = "x".repeat(128 * 1024);
  const largeIdx = textIndexMod.getOrCreateCachedTextIndex(largeDoc);
  assert.ok(largeIdx.offsets.length > 0);
  assert.equal(textIndexMod.peekCachedTextIndex(largeDoc), null, ">=128 KiB 文本不得进入同步行索引 LRU");

  // 2) 16 槽上限 LRU 淘汰（命中第 0 项刷新热度后写入第 17 项，保留第 0 项淘汰第 1 项）
  textIndexMod.clearCachedTextIndexes();
  const docs = Array.from({ length: 17 }, (_, i) => `line-${i}\nbody-${i}`);
  const firstIndexes = docs.slice(0, 16).map(d => textIndexMod.getOrCreateCachedTextIndex(d));
  assert.equal(textIndexMod.getCachedTextIndexStats().entries, 16);
  assert.equal(textIndexMod.peekCachedTextIndex(docs[0]), firstIndexes[0], "命中第 0 项刷新其 LRU 热度");
  textIndexMod.getOrCreateCachedTextIndex(docs[16]);
  assert.equal(textIndexMod.getCachedTextIndexStats().entries, 16);
  assert.equal(textIndexMod.peekCachedTextIndex(docs[0]), firstIndexes[0], "热点项 0 必须保留");
  assert.equal(textIndexMod.peekCachedTextIndex(docs[1]), null, "最久未用项 1 必须被 16 槽上限淘汰");

  // 3) 4 MiB 字节上限淘汰（约 120 KiB 多行文本每份占 >320 KiB，连续写入 15 份须触发字节驱逐且总字节 <= 4 MiB）
  textIndexMod.clearCachedTextIndexes();
  const mediumDocs = Array.from({ length: 15 }, (_, i) => `${String(i).padStart(2, "0")}:abcdef\n`.repeat(12_000));
  for (const doc of mediumDocs) {
    textIndexMod.getOrCreateCachedTextIndex(doc);
  }
  const byteStats = textIndexMod.getCachedTextIndexStats();
  assert.ok(byteStats.totalBytes <= 4 * 1024 * 1024, `行索引 LRU 总字节不得超过 4 MiB，实际=${byteStats.totalBytes}`);
  assert.ok(byteStats.entries < 15, "超 4 MiB 字节上限时必须提前淘汰最老条目");
  assert.equal(textIndexMod.peekCachedTextIndex(mediumDocs[0]), null, "最早写入的中等大文本须因字节上限被驱逐");
  assert.ok(textIndexMod.peekCachedTextIndex(mediumDocs.at(-1)), "最新写入的文本必须保留");

  // 4) workerRuntime.authEpoch 变化后立即清空
  workerRuntime.reset();
  assert.equal(textIndexMod.getCachedTextIndexStats().entries, 0, "authEpoch 变化后统计入口须清空行索引缓存");
  assert.equal(textIndexMod.peekCachedTextIndex(mediumDocs.at(-1)), null, "authEpoch 变化后旧授权行索引不得命中");
  textIndexMod.clearCachedTextIndexes();
});

test("3.7-3: document.worker 4 槽长度+内容指纹 LRU（命中保留、第 5 份淘汰最老与 authEpoch 清空）", async () => {
  const docWorkerMod = await importWorkspaceModule(`${workers}/document/document.worker.ts`);
  assert.equal(typeof docWorkerMod.createDocumentWorkerHandler, "function", "document.worker.ts 必须导出 createDocumentWorkerHandler");
  assert.equal(typeof docWorkerMod.computeDocumentFingerprint, "function", "document.worker.ts 必须导出 computeDocumentFingerprint");
  assert.equal(docWorkerMod.DOCUMENT_WORKER_LRU_CAPACITY, 4);

  const replies = [];
  const handle = docWorkerMod.createDocumentWorkerHandler(payload => replies.push(payload));
  const call = (taskId, input) => {
    const before = replies.length;
    handle({ data: { taskId, input } });
    assert.equal(replies.length, before + 1);
    return replies.at(-1);
  };

  const makeMd = tag => `# Doc ${tag}\n\nparagraph ${tag}\n\n## End ${tag}\n`;
  const docs = ["A", "B", "C", "D", "E"].map(tag => {
    const text = makeMd(tag);
    return { tag, text, key: docWorkerMod.computeDocumentFingerprint(text) };
  });

  // 同长度但中间仅差 1 字符的两份文档必须生成不同指纹
  const diffMidA = "a".repeat(500) + "X" + "b".repeat(500);
  const diffMidB = "a".repeat(500) + "Y" + "b".repeat(500);
  assert.notEqual(docWorkerMod.computeDocumentFingerprint(diffMidA), docWorkerMod.computeDocumentFingerprint(diffMidB));

  // 1) 写入 4 份文档 A、B、C、D 后，无 text 再次读取全部命中；读取 A 刷新其 LRU 热度
  for (const doc of docs.slice(0, 4)) {
    const r = call(`load-${doc.tag}`, { key: doc.key, authEpoch: 1, start: 0, size: 10, text: doc.text });
    assert.equal(r.result.count, 3);
  }
  const hitA = call("hit-A", { key: docs[0].key, authEpoch: 1, start: 0, size: 10 });
  assert.equal(hitA.result?.count, 3, "4 槽内无 text 重读 A 必须命中");
  assert.equal(hitA.result.tokens[0].text, "Doc A");

  // 2) 写入第 5 份文档 E，最久未用的 B 被驱逐，A/C/D/E 仍命中
  const loadE = call("load-E", { key: docs[4].key, authEpoch: 1, start: 0, size: 10, text: docs[4].text });
  assert.equal(loadE.result?.count, 3);
  assert.equal(call("miss-B", { key: docs[1].key, authEpoch: 1, start: 0, size: 10 }).result, null, "最久未用的 B 必须被 4 槽 LRU 淘汰");
  for (const idx of [0, 2, 3, 4]) {
    const hit = call(`keep-${docs[idx].tag}`, { key: docs[idx].key, authEpoch: 1, start: 0, size: 10 });
    assert.equal(hit.result?.tokens[0].text, `Doc ${docs[idx].tag}`, `保留槽 ${docs[idx].tag} 必须命中`);
  }

  // 3) authEpoch 变更后立即清空全部 4 槽
  assert.equal(call("auth-miss-A", { key: docs[0].key, authEpoch: 2, start: 0, size: 10 }).result, null, "authEpoch 变化后旧授权缓存必须立即清空");
  assert.equal(call("auth-miss-E", { key: docs[4].key, authEpoch: 2, start: 0, size: 10 }).result, null, "authEpoch 变化后所有旧槽必须清空");
});

test("3.7-3/收口: 桌面端 reserveDiffPool 占 1 槽与 highlight-worker 并存不误毁空闲 Diff 池，移动端满额仍正常让位", async t => {
  const verifyMode = async (mobile, expectedAvail, expectedReleased) => {
    let released = 0;
    let lease = null;
    const runtime = new WorkerRuntime(new WorkerBudget(mobile), () => ({
      postMessage({ taskId }) {
        queueMicrotask(() => this.onmessage?.({ data: { taskId, result: mobile ? "ok-m" : "ok" } }));
      },
      terminate() {},
    }));
    t.after(() => runtime.reset());
    runtime.registerDiffPool(
      () => {},
      () => {
        released += 1;
        lease?.release();
        lease = null;
      },
    );
    lease = await runtime.reserveDiffPool();
    assert.equal(lease?.size, 1);
    assert.equal(runtime.budget.highlightAvailable, expectedAvail);
    const res = await runtime.run("highlight", target, 1, { lines: ["a"], language: "ts" }, runtime.signal);
    assert.equal(res, mobile ? "ok-m" : "ok");
    assert.equal(released, expectedReleased);
    lease?.release();
  };
  await verifyMode(false, 1, 0);
  await verifyMode(true, 0, 1);
});

test("3.7-3/竞态收口: cancelQueued 仅移除尚未启动的排队任务而不终止活跃 document.worker", async t => {
  const { runtime, requests } = fixture(t);
  const targetA = { authEpoch: 1, scopeKey: "th:1", targetId: "doc-a", revision: "1" };
  const targetB = { authEpoch: 1, scopeKey: "th:1", targetId: "doc-b", revision: "1" };
  const activeA = runtime.run("document", targetA, 0, { start: 0 }, runtime.signal);
  await tick();
  const queuedA = assert.rejects(runtime.run("document", targetA, 1, { start: 8 }, runtime.signal), { name: "AbortError" });
  const queuedB = runtime.run("document", targetB, 0, { start: 0 }, runtime.signal);
  runtime.cancelQueued("document", targetA);
  await queuedA;
  assert.equal(requests[0].worker.closed, undefined, "cancelQueued 不得终止仍在运行的 document.worker 及其 4 槽 LRU");
  requests[0].reply("page-a0");
  assert.equal(await activeA, "page-a0");
  await tick();
  assert.equal(requests.length, 2, "已取消的 queuedA 不得再发往 Worker，应直接轮到 queuedB");
  requests[1].reply("page-b0");
  assert.equal(await queuedB, "page-b0");
});

test("OPT-031: image.worker 与 convertAttachmentImageInWorker 离线程转码、16384/1e8 校验、并发 1 门控、30s 超时、AbortSignal 中止及剪贴板兼容", async t => {
  const imgWorkerMod = await importWorkspaceModule(`${workers}/image/image.worker.ts`);
  const convertMod = await importWorkspaceModule(`${workers}/image/convertImage.ts`);
  const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  // 1) image.worker 结构化附件请求与剪贴板 Blob 兼容核对（含 >16384 与 >1e8 拦截及 bitmap.close() 释放）
  const savedGlobals = {
    createImageBitmap: globalThis.createImageBitmap,
    OffscreenCanvas: globalThis.OffscreenCanvas,
    Worker: globalThis.Worker,
  };
  let nextDims = { width: 320, height: 240 };
  let closedBitmaps = 0;
  try {
    globalThis.createImageBitmap = async () => ({
      width: nextDims.width,
      height: nextDims.height,
      close() {
        closedBitmaps += 1;
      },
    });
    globalThis.OffscreenCanvas = class FakeOffscreenCanvas {
      constructor(w, h) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return { drawImage() {} };
      }
      async convertToBlob() {
        return new Blob([pngBytes], { type: "image/png" });
      }
    };

    const workerReplies = [];
    const handler = imgWorkerMod.createImageWorkerHandler(msg => workerReplies.push(msg));

    // 1a) 合法附件转码请求返回 { ok: true, blob, width, height }
    await handler({ data: { taskId: "att-ok", input: { kind: "attachment-png", blob: new Blob(["BM"], { type: "image/bmp" }) } } });
    assert.equal(workerReplies.at(-1)?.result?.ok, true);
    assert.equal(workerReplies.at(-1)?.result?.width, 320);
    assert.equal(workerReplies.at(-1)?.result?.height, 240);
    assert.equal(closedBitmaps, 1, "转码成功后必须在 finally 中调用 bitmap.close()");

    // 1b) 边长 > 16384 拒绝并返回明确中文错误且释放 bitmap
    nextDims = { width: 16385, height: 100 };
    await handler({ data: { taskId: "att-dim", input: { kind: "attachment-png", blob: new Blob(["BM"], { type: "image/bmp" }) } } });
    assert.equal(workerReplies.at(-1)?.result?.ok, false);
    assert.equal(workerReplies.at(-1)?.result?.errorCode, "DIMENSION_EXCEEDED");
    assert.match(workerReplies.at(-1)?.result?.message ?? "", /16384/);
    assert.equal(closedBitmaps, 2, "超边长拒绝时也必须调用 bitmap.close()");

    // 1c) 总像素 > 1e8（如 12000 x 10000 = 1.2e8）拒绝并返回明确中文错误
    nextDims = { width: 12000, height: 10000 };
    await handler({ data: { taskId: "att-px", input: { kind: "attachment-png", blob: new Blob(["BM"], { type: "image/bmp" }) } } });
    assert.equal(workerReplies.at(-1)?.result?.ok, false);
    assert.equal(workerReplies.at(-1)?.result?.errorCode, "DIMENSION_EXCEEDED");
    assert.equal(closedBitmaps, 3);

    // 1d) 既有剪贴板直接传 Blob 路径 100% 向后兼容
    nextDims = { width: 64, height: 64 };
    await handler({ data: { taskId: "clip-1", input: new Blob(["raw"], { type: "image/webp" }) } });
    assert.equal(workerReplies.at(-1)?.result instanceof Blob, true, "剪贴板路径仍须直接回传 PNG Blob");

    // 2) convertAttachmentImageInWorker：4 个并发转码严格按并发上限 1 串行执行、超尺寸不静默回退、signal.abort() 与 authEpoch 失效立即中止、超 30s 超时
    let inFlightWorkerTasks = 0;
    let peakWorkerConcurrency = 0;
    const pendingReplies = [];
    const customRuntime = new WorkerRuntime(new WorkerBudget(false), () => ({
      postMessage({ taskId, input }) {
        inFlightWorkerTasks += 1;
        peakWorkerConcurrency = Math.max(peakWorkerConcurrency, inFlightWorkerTasks);
        pendingReplies.push({
          taskId,
          input,
          respond: payload => {
            inFlightWorkerTasks = Math.max(0, inFlightWorkerTasks - 1);
            this.onmessage?.({ data: { taskId, result: payload } });
          },
        });
      },
      terminate() {
        inFlightWorkerTasks = 0;
      },
    }));
    t.after(() => customRuntime.reset());
    globalThis.Worker = function FakeWorker() {};

    const fourTasks = [1, 2, 3, 4].map(idx =>
      convertMod.convertAttachmentImageInWorker(new Blob([`BM-${idx}`], { type: "image/bmp" }), {
        runtime: customRuntime,
        scopeKey: "thread:opt031",
      }),
    );
    for (let step = 0; step < 4; step += 1) {
      await tick();
      await tick();
      assert.equal(pendingReplies.length, step + 1, `并发上限 1 门控下第 ${step + 1} 个任务完成前不得提前派发后续任务`);
      assert.equal(peakWorkerConcurrency, 1, "Worker 图像转码峰值并发度必须严格为 1");
      pendingReplies[step].respond({
        ok: true,
        blob: new Blob([pngBytes], { type: "image/png" }),
        width: 100 + step,
        height: 80 + step,
      });
    }
    const fourResults = await Promise.all(fourTasks);
    assert.deepEqual(
      fourResults.map(r => [r.width, r.height]),
      [
        [100, 80],
        [101, 81],
        [102, 82],
        [103, 83],
      ],
    );

    // 2b) 超尺寸错误必须直接抛错而非返回 undefined 掩盖
    const overLimitPromise = convertMod.convertAttachmentImageInWorker(new Blob(["BM-huge"], { type: "image/bmp" }), {
      runtime: customRuntime,
      scopeKey: "thread:opt031",
    });
    await tick();
    await tick();
    pendingReplies.at(-1).respond({
      ok: false,
      errorCode: "DIMENSION_EXCEEDED",
      message: "图片尺寸过大，最大边不能超过 16384 像素",
    });
    await assert.rejects(() => overLimitPromise, /最大边不能超过 16384 像素/);

    // 2c) 切会话 signal.abort() 与 authEpoch 变更（runtime.reset()）立即中止
    const switchCtrl = new AbortController();
    const abortedJob = convertMod.convertAttachmentImageInWorker(new Blob(["BM-abort"], { type: "image/bmp" }), {
      runtime: customRuntime,
      signal: switchCtrl.signal,
      scopeKey: "thread:before-switch",
    });
    await tick();
    switchCtrl.abort();
    await assert.rejects(() => abortedJob, { name: "AbortError" });

    const authResetJob = convertMod.convertAttachmentImageInWorker(new Blob(["BM-auth"], { type: "image/bmp" }), {
      runtime: customRuntime,
      scopeKey: "thread:auth",
    });
    await tick();
    customRuntime.reset();
    await assert.rejects(() => authResetJob, { name: "AbortError" });

    // 2d) 单任务超 30s（或配置 timeoutMs）触发明确超时错误
    const timeoutJob = convertMod.convertAttachmentImageInWorker(new Blob(["BM-slow"], { type: "image/bmp" }), {
      runtime: customRuntime,
      timeoutMs: 35,
      scopeKey: "thread:timeout",
    });
    await assert.rejects(() => timeoutJob, /图片转换超时/);

    // 2e) 保持既有 convertImage(blob, signal) 导出签名与能力探测兼容
    assert.equal(typeof convertMod.convertImage, "function");
  } finally {
    for (const [k, v] of Object.entries(savedGlobals)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});
