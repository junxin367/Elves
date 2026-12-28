// stream-pacer.ts 长期单测：
// 1. 虚拟时钟回放 agy-plain / agy-steps / claude-plain 三份真实录制的到达节奏，校验无超过 6 帧停顿、每帧字数与延迟均满足 E1 范围，且结束 ≤8 帧排空；
// 2. 表格分隔行已到齐时，逐帧推进显示位置不会停在分隔行中间（避免表头后卡顿 0.35 秒）。

import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { compressGapMs } from "./experience/derive.mjs";
import { pct } from "./experience/probe.mjs";
import { DEFAULT_FIXTURES_DIR, loadRecording, prepareRecording, resolveFixturePath } from "./experience/replay.mjs";
import { importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const LIMITS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "scripts/experience/limits.json"), "utf8")).limits;
const FRAME_MS = 1000 / 60;

async function withVirtualClock(fn) {
  let virtualNow = 1000;
  let nextRafId = 1;
  const rafQueue = new Map();
  const prevPerf = globalThis.performance;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevDoc = globalThis.document;
  const prevMatchMedia = globalThis.matchMedia;

  const fakePerf = { now: () => virtualNow };
  Object.defineProperty(globalThis, "performance", { value: fakePerf, writable: true, configurable: true });
  globalThis.requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = id => {
    rafQueue.delete(id);
  };
  globalThis.document = { hidden: false };
  globalThis.matchMedia = () => ({ matches: false });

  const clock = {
    now: () => virtualNow,
    setNow(t) {
      virtualNow = t;
    },
    hasPendingRaf: () => rafQueue.size > 0,
    runFrame(at) {
      virtualNow = at;
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(virtualNow);
    },
  };

  try {
    return await fn(clock);
  } finally {
    Object.defineProperty(globalThis, "performance", { value: prevPerf, writable: true, configurable: true });
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.document = prevDoc;
    globalThis.matchMedia = prevMatchMedia;
  }
}

function extractRecordedAnswerBatches(fixtureName) {
  const raw = loadRecording(resolveFixturePath(DEFAULT_FIXTURES_DIR, fixtureName));
  const turn = { id: "live-1", status: "inProgress", items: [] };
  const prepared = prepareRecording(raw, { threadId: "th-pacer-test", turn, historyIds: [] });

  const batches = [];
  const bigGapWindows = [];
  let cursorMs = 0;
  let prevTextLen = 0;
  for (let i = prepared.from; i < prepared.to; i += 1) {
    const [at] = prepared.events[i];
    const rawGap = i > prepared.from ? at - prepared.events[i - 1][0] : 0;
    const stepDelay = compressGapMs(rawGap, { maxGapMs: 400, speed: 1 });
    const gapStart = cursorMs;
    cursorMs += stepDelay;
    if (i > prepared.from && rawGap >= 400) {
      bigGapWindows.push([gapStart, cursorMs]);
    }
    const text = prepared.track[i]?.text ?? "";
    if (text.length > prevTextLen) {
      batches.push({ atMs: cursorMs, text });
      prevTextLen = text.length;
    }
  }
  return {
    batches,
    bigGapWindows,
    fullText: prepared.answer,
    arrivalSpanMs: Math.max(1, batches.at(-1)?.atMs ?? 1),
  };
}

test("出字速度：虚拟时钟回放 agy-plain / agy-steps / claude-plain 真实节奏，无超 6 帧停顿且每帧字数与延迟符合 E1", async () => {
  const pacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const fixtures = ["agy-plain", "agy-steps", "claude-plain"];

  for (const fixtureName of fixtures) {
    const { batches, bigGapWindows, fullText, arrivalSpanMs } = extractRecordedAnswerBatches(fixtureName);
    assert.ok(batches.length >= 10, `${fixtureName} 应包含足够多的真实正文批次`);

    await withVirtualClock(async clock => {
      pacer.clearStreamPacer("*");
      const key = `pacer-test:${fixtureName}`;
      const baseT = clock.now();
      const arrivals = [];
      const jumps = [];
      const frameChanges = [];
      const lags = [];

      let batchIdx = 0;
      let prevShown = 0;
      let nextFrameT = baseT + FRAME_MS;
      let lagCursor = 0;
      let finishedFeed = false;

      const recordDisplayed = (atT, displayedLen) => {
        if (displayedLen > prevShown) {
          jumps.push(displayedLen - prevShown);
          frameChanges.push(true);
          for (; lagCursor < displayedLen; lagCursor += 1) {
            const hit = arrivals.find(a => a[1] >= lagCursor + 1);
            if (hit) lags.push(Math.max(0, atT - hit[0]));
          }
          prevShown = displayedLen;
        } else {
          frameChanges.push(false);
        }
      };

      const frameTimes = [];
      // 喂入第一批（t=0，首字立即呈现，不等待下一帧）
      const first = batches[batchIdx++];
      clock.setNow(baseT + first.atMs);
      arrivals.push([clock.now(), first.text.length]);
      const firstRes = pacer.syncStreamText(key, first.text, { running: true });
      assert.ok(firstRes.text.length > 0, `${fixtureName}: 首批到达必须立即出字，首字不能晚`);
      frameTimes.push(clock.now() - baseT);
      recordDisplayed(clock.now(), firstRes.text.length);

      while (batchIdx < batches.length) {
        const nextArrivalT = baseT + batches[batchIdx].atMs;
        if (nextArrivalT <= nextFrameT) {
          clock.setNow(nextArrivalT);
          const cur = batches[batchIdx++];
          arrivals.push([clock.now(), cur.text.length]);
          pacer.syncStreamText(key, cur.text, { running: true });
        } else {
          clock.runFrame(nextFrameT);
          const state = pacer.streamPacerRenderState(key);
          const curShown = state.displayedLength >= 0 ? state.displayedLength : prevShown;
          frameTimes.push(nextFrameT - baseT);
          recordDisplayed(nextFrameT, curShown);
          nextFrameT += FRAME_MS;
        }
      }

      // 结束流式，验证 ≤8 帧排空全部尾字
      finishedFeed = true;
      const finishT = Math.max(clock.now(), baseT + arrivalSpanMs);
      clock.setNow(finishT);
      const endSync = pacer.syncStreamText(key, fullText, { running: false });
      let drainFrames = 0;
      if (endSync.text.length < fullText.length) {
        let curT = Math.max(nextFrameT, finishT + FRAME_MS);
        while (clock.hasPendingRaf() && drainFrames < 20) {
          clock.runFrame(curT);
          drainFrames += 1;
          const st = pacer.streamPacerRenderState(key);
          const curShown = st.displayedLength >= 0 ? st.displayedLength : fullText.length;
          for (; lagCursor < curShown; lagCursor += 1) {
            const hit = arrivals.find(a => a[1] >= lagCursor + 1);
            if (hit) lags.push(Math.max(0, curT - hit[0]));
          }
          prevShown = curShown;
          curT += FRAME_MS;
        }
      } else {
        for (; lagCursor < fullText.length; lagCursor += 1) {
          const hit = arrivals.find(a => a[1] >= lagCursor + 1);
          if (hit) lags.push(Math.max(0, finishT - hit[0]));
        }
        prevShown = fullText.length;
      }

      assert.equal(finishedFeed, true);
      assert.equal(prevShown, fullText.length, `${fixtureName}: 结束后必须完整吐完所有文字`);
      assert.ok(drainFrames <= 8, `${fixtureName}: 结束后必须在 8 帧内补完尾字，实际 ${drainFrames} 帧`);

      const inBigGap = relMs => bigGapWindows.some(([s, e]) => relMs >= s - 10 && relMs <= e + 30);
      const changeIndices = [];
      for (let i = 0; i < frameChanges.length; i += 1) {
        if (frameChanges[i]) changeIndices.push(i);
      }
      let silentRun = 0;
      let maxSilentRun = 0;
      let stalledFrames = 0;
      let eligibleFrames = 0;
      const firstIdx = changeIndices[0] ?? 0;
      const lastIdx = changeIndices.at(-1) ?? 0;
      for (let i = firstIdx + 1; i <= lastIdx; i += 1) {
        const excluded = inBigGap(frameTimes[i]);
        if (frameChanges[i]) {
          if (silentRun > LIMITS["E1.stallGapFrames"]) stalledFrames += silentRun;
          if (silentRun > maxSilentRun) maxSilentRun = silentRun;
          silentRun = 0;
          if (!excluded) eligibleFrames += 1;
        } else if (!excluded) {
          eligibleFrames += 1;
          silentRun += 1;
          if (silentRun > maxSilentRun) maxSilentRun = silentRun;
        }
      }
      if (silentRun > LIMITS["E1.stallGapFrames"]) stalledFrames += silentRun;

      const arrivalPerFrame = fullText.length / (arrivalSpanMs / 16.7);
      const medLimit = Math.max(LIMITS["E1.jumpMedianMin"], LIMITS["E1.jumpMedianArrivalMult"] * arrivalPerFrame);
      const p95Limit = Math.max(LIMITS["E1.jumpP95Min"], LIMITS["E1.jumpP95ArrivalMult"] * arrivalPerFrame);
      const jumpMed = pct(jumps, 0.5) ?? 0;
      const jumpP95 = pct(jumps, 0.95) ?? 0;
      const stallPct = (stalledFrames / Math.max(1, eligibleFrames)) * 100;
      const lagMed = Math.round(pct(lags, 0.5) ?? 0);
      const lagP95 = Math.round(pct(lags, 0.95) ?? 0);

      assert.ok(
        maxSilentRun <= LIMITS["E1.stallGapFrames"],
        `${fixtureName}: 最长停顿 ${maxSilentRun} 帧超过上限 ${LIMITS["E1.stallGapFrames"]} 帧（停顿占比 ${stallPct.toFixed(1)}%）`,
      );
      assert.ok(stallPct <= LIMITS["E1.stallRatioPct"], `${fixtureName}: 停顿占比 ${stallPct.toFixed(1)}% 超过上限 ${LIMITS["E1.stallRatioPct"]}%`);
      assert.ok(jumpMed <= medLimit, `${fixtureName}: 每帧字数中位 ${jumpMed} 超过上限 ${medLimit.toFixed(1)}`);
      assert.ok(jumpP95 <= p95Limit, `${fixtureName}: 每帧字数 P95 ${jumpP95} 超过上限 ${p95Limit.toFixed(1)}`);
      assert.ok(lagMed <= LIMITS["E1.lagMedianMs"], `${fixtureName}: 延迟中位 ${lagMed}ms 超过上限 ${LIMITS["E1.lagMedianMs"]}ms`);
      assert.ok(lagP95 <= LIMITS["E1.lagP95Ms"], `${fixtureName}: 延迟 P95 ${lagP95}ms 超过上限 ${LIMITS["E1.lagP95Ms"]}ms`);

      pacer.clearStreamPacer("*");
    });
  }
});

test("表格分隔行调速：分隔行已到齐时，逐帧推进显示位置不会停在分隔行中间", async () => {
  const pacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const head = "结论如下：\n\n| 写入方 | 触发时机 | 是否同帧 | 影响 |\n";
  const delimLine = "| --- | --- | --- | --- |\n";
  const body = "| 锚定执行器 | 尺寸变化回调 | 是 | 正常 |\n";
  const fullText = head + delimLine + body;
  const delimStart = head.length;
  const delimEnd = head.length + delimLine.length;

  await withVirtualClock(async clock => {
    pacer.clearStreamPacer("*");
    const key = "pacer-table-delim";
    const visitedLengths = [];

    // 先将表头和分隔行以及第一行正文都喂入（模拟分隔行已经到齐）
    const first = pacer.syncStreamText(key, fullText, { running: true });
    visitedLengths.push(first.text.length);

    let t = clock.now() + FRAME_MS;
    for (let i = 0; i < 300 && clock.hasPendingRaf(); i += 1) {
      clock.runFrame(t);
      const st = pacer.streamPacerRenderState(key);
      if (st.displayedLength >= 0) visitedLengths.push(st.displayedLength);
      if (st.displayedLength >= fullText.length) break;
      t += FRAME_MS;
    }

    assert.ok(visitedLengths.at(-1) === fullText.length, "逐帧推进必须最终到达全文末尾");
    const stuckInsideDelimiter = visitedLengths.filter(len => len > delimStart && len < delimEnd);
    assert.deepEqual(
      stuckInsideDelimiter,
      [],
      `表格分隔行 [${delimStart}, ${delimEnd}) 已到齐时，显示位置不得停在分隔行中间，实际停留：${JSON.stringify(stuckInsideDelimiter)}`,
    );
    pacer.clearStreamPacer("*");
  });
});

test("阶段 1 返工 F1-3：慢设备更新耗时 >24ms 按 4 倍隔开（最多 160ms），收尾 8 帧绝不隔开", async () => {
  const pacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const fullText = "这是一段用于验证慢设备自适应隔开更新与收尾 8 帧不隔开的长正文。".repeat(30);

  await withVirtualClock(async clock => {
    pacer.clearStreamPacer("*");
    const key = "pacer-slow-device";
    const updateTimes = [];
    const listenerId = "test-slow-device-spacing";
    pacer.registerMainStreamPacerListener(listenerId, dirtyKeys => {
      if (Array.isArray(dirtyKeys) && dirtyKeys.includes(key)) {
        updateTimes.push(clock.now());
      }
    });

    try {
      // 1) 喂入第一批 200 字，后续再持续喂入全文，确保流式进行中有足够积压
      const part1 = fullText.slice(0, 200);
      pacer.syncStreamText(key, part1, { running: true });
      clock.setNow(clock.now() + 160);
      pacer.syncStreamText(key, fullText.slice(0, 600), { running: true });

      // 模拟慢设备：凡是上一帧实际触发了画面更新，下一帧耗时 45ms（>24ms）；空帧耗时 16.67ms
      let t = clock.now();
      let prevUpdates = updateTimes.length;
      for (let i = 0; i < 45 && clock.hasPendingRaf(); i += 1) {
        const hadUpdate = updateTimes.length > prevUpdates;
        prevUpdates = updateTimes.length;
        t += hadUpdate ? 45 : FRAME_MS;
        clock.runFrame(t);
        if (i === 15) {
          pacer.syncStreamText(key, fullText, { running: true });
        }
      }

      // 验证慢设备隔开更新生效：相邻更新间隔应被拉大到接近 160ms（上限），而非每帧 45ms 更新一次
      assert.ok(updateTimes.length >= 4, `慢设备下应观测到多次更新，实际 ${updateTimes.length} 次`);
      const intervals = [];
      for (let i = 1; i < updateTimes.length; i += 1) {
        intervals.push(updateTimes[i] - updateTimes[i - 1]);
      }
      const tailIntervals = intervals.slice(1);
      assert.ok(
        tailIntervals.some(ms => ms >= 140 && ms <= 185),
        `慢设备耗时 45ms(>24ms) 时更新间隔应按 4 倍拉开至约 160ms，实际间隔序列：${JSON.stringify(intervals.map(x => Math.round(x)))}`,
      );
      assert.ok(
        tailIntervals.every(ms => ms >= 100),
        `进入慢设备稳态后不得仍按单帧高频更新，实际间隔：${JSON.stringify(tailIntervals.map(x => Math.round(x)))}`,
      );

      // 2) 进入收尾（running: false）：此时处于慢设备状态，但收尾 ≤8 帧绝不能被隔开，必须连续每帧补完尾字
      const remainingBeforeDrain = fullText.length - pacer.streamPacerRenderState(key).displayedLength;
      assert.ok(remainingBeforeDrain > 50, `收尾前应仍有足够尾字验证 8 帧排空，实际剩余 ${remainingBeforeDrain}`);
      pacer.syncStreamText(key, fullText, { running: false });
      const drainUpdates = [];
      const drainStartCount = updateTimes.length;
      let drainFrames = 0;
      while (clock.hasPendingRaf() && drainFrames < 12) {
        t += FRAME_MS;
        const before = updateTimes.length;
        clock.runFrame(t);
        drainFrames += 1;
        if (updateTimes.length > before) drainUpdates.push(drainFrames);
      }
      assert.ok(drainFrames <= 8, `慢设备收尾也必须在 8 帧内补完，实际 ${drainFrames} 帧`);
      assert.equal(
        updateTimes.length - drainStartCount,
        drainFrames,
        `收尾阶段绝不隔开：每一帧都必须推进（推进 ${updateTimes.length - drainStartCount} 次 / 共 ${drainFrames} 帧）`,
      );
      assert.equal(pacer.streamPacerRenderState(key).displayedLength, -1, "收尾完成后条目必须干净退出调度器");
    } finally {
      pacer.unregisterMainStreamPacerListener(listenerId);
      pacer.clearStreamPacer("*");
    }
  });
});

test("阶段 1 返工 F4：切后台清空出字进度后仍判定为已有可见内容，且已显气泡任何情况不再收成 0 高度", async () => {
  const pacerProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const pacerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");
  const activityModel = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/activityStreamModel.ts");

  const store = pacerStoreMod.createStreamPacerExternalStore();
  const visibilityHandlers = new Set();
  const fakeDoc = {
    hidden: false,
    addEventListener: (type, fn) => {
      if (type === "visibilitychange") visibilityHandlers.add(fn);
    },
    removeEventListener: (type, fn) => {
      if (type === "visibilitychange") visibilityHandlers.delete(fn);
    },
    dispatchVisibility: () => {
      for (const fn of [...visibilityHandlers]) fn({ type: "visibilitychange" });
    },
  };
  const prevDoc = globalThis.document;
  const prevMm = globalThis.matchMedia;
  globalThis.document = fakeDoc;
  globalThis.matchMedia = () => ({ matches: false });
  pacerProto.clearStreamPacer("*");
  const dispose = pacerStoreMod.installWorkspaceStreamPacer({ store, document: fakeDoc, matchMedia: () => ({ matches: false }) });

  try {
    const key = "th-f4:item-1";
    const fullText = `## 结论\n\n${"已经输出可见正文。".repeat(40)}`;

    // 1) 条目刚出现，还没有任何可见字（空串或孤立 Markdown 标记）：仍判 false，保持“正在思考”
    assert.equal(pacerStoreMod.hasStreamPacerVisibleContent(key, "", activityModel.hasVisibleStreamingAnswerText, store), false);
    assert.equal(pacerStoreMod.hasStreamPacerVisibleContent(key, "## ", activityModel.hasVisibleStreamingAnswerText, store), false);

    // 2) 有进度记录但仅吐到孤立标记 "##" 时判 false，吐出可见字后判 true
    store.publishDisplayedLength(key, 2, true);
    assert.equal(pacerStoreMod.hasStreamPacerVisibleContent(key, fullText, activityModel.hasVisibleStreamingAnswerText, store), false);
    store.publishDisplayedLength(key, 20, true);
    assert.equal(pacerStoreMod.hasStreamPacerVisibleContent(key, fullText, activityModel.hasVisibleStreamingAnswerText, store), true);

    // 3) 切到后台触发 flushAll 清空进度记录（displayedLength 变回 -1）：没有进度记录表示“已全部显示”，必须仍为 true
    fakeDoc.hidden = true;
    fakeDoc.dispatchVisibility();
    assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, -1, "切后台 flushAll 后外部 Store 进度记录应清空为 -1");
    assert.equal(
      pacerStoreMod.hasStreamPacerVisibleContent(key, fullText, activityModel.hasVisibleStreamingAnswerText, store),
      true,
      "切后台清空出字进度后，没有进度记录表示已全部显示，绝不得返回 false 导致正文收成 0 高度",
    );

    // 4) 切回前台且尚未收到新推送前仍无进度记录：同样必须为 true
    fakeDoc.hidden = false;
    fakeDoc.dispatchVisibility();
    assert.equal(pacerStoreMod.hasStreamPacerVisibleContent(key, fullText, activityModel.hasVisibleStreamingAnswerText, store), true);

    // 5) 单调锁：刚出现且未画出可见字时暂藏；一旦已显可见文字，任何情况都不能再收成 0 高度
    assert.equal(
      pacerStoreMod.shouldHideStreamingAssistantBubble({
        isStreamingAssistant: true,
        hasSourceVisibleContent: false,
        hasRevealedCurrentItem: false,
        domEmptyForCurrentItem: true,
      }),
      true,
    );
    assert.equal(
      pacerStoreMod.shouldHideStreamingAssistantBubble({
        isStreamingAssistant: true,
        hasSourceVisibleContent: false,
        hasRevealedCurrentItem: true,
        domEmptyForCurrentItem: true,
      }),
      false,
      "已有可见文字的气泡任何情况都不能再收成 0 高度",
    );
    assert.equal(
      pacerStoreMod.shouldHideStreamingAssistantBubble({
        isStreamingAssistant: false,
        hasSourceVisibleContent: false,
        hasRevealedCurrentItem: false,
        domEmptyForCurrentItem: true,
      }),
      false,
    );
  } finally {
    dispose();
    pacerProto.clearStreamPacer("*");
    globalThis.document = prevDoc;
    globalThis.matchMedia = prevMm;
  }
});

test("阶段 1 返工 F3：挂载时已有字一次全部显示不重打，仅平滑放出挂载后新到的字；过程说明收起再展开遵循同一规则", async () => {
  const pacerProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const pacerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");

  await withVirtualClock(async clock => {
    pacerProto.clearStreamPacer("*");

    // 1) 切走 5 个会话移出保活池再切回（或过程说明收起再展开）：挂载时已有 ~1000 字，不看历史写没写完，第一帧必须一次全部显示
    const existingText = "这是一段切回前后端已经输出的正文内容。".repeat(55);
    assert.ok(existingText.length > 900);
    assert.equal(
      pacerStoreMod.resolveStreamPacerInitialSyncAction({ isFirstForKey: true, fullTextLength: existingText.length }),
      "seed_existing",
      "挂载时已有字必须直接以全文打底一次显示",
    );

    const remountKey = "th-f3-remount:msg-1";
    const firstMountRes = pacerProto.syncStreamText(remountKey, existingText, { running: true, seedIfNew: true });
    assert.equal(firstMountRes.text.length, existingText.length, "重新挂载第一帧必须直接显示全部已有字数，绝不回退到 24 字从头重打");
    assert.equal(firstMountRes.active, false, "挂载打底后不应处于从头补打状态");

    // 挂载以后新到达 80 字：必须仅对新到达的部分平滑推进
    const addedAfterMount = "挂载后新到达的文字内容应该逐帧平滑放出，不打扰前面已显示的全部内容。".repeat(2);
    const updatedText = existingText + addedAfterMount;
    clock.setNow(clock.now() + 160);
    assert.equal(pacerStoreMod.resolveStreamPacerInitialSyncAction({ isFirstForKey: false, fullTextLength: updatedText.length }), "pace_normal");
    const afterAddRes = pacerProto.syncStreamText(remountKey, updatedText, { running: true, seedIfNew: false });
    assert.equal(afterAddRes.text.length, existingText.length, "新字刚到达瞬间保持已有全文不回退");
    assert.equal(afterAddRes.active, true, "挂载后新到的字必须进入平滑出字队列");
    clock.runFrame(clock.now() + FRAME_MS);
    const afterOneFrame = pacerProto.streamPacerRenderState(remountKey);
    assert.ok(
      afterOneFrame.displayedLength > existingText.length && afterOneFrame.displayedLength < updatedText.length,
      `挂载后新到的字应逐帧平滑推进（已有 ${existingText.length}，1 帧后 ${afterOneFrame.displayedLength}，目标 ${updatedText.length}）`,
    );

    // 2) 全新回答挂载时是空串（如 Codex item/started）：不种入空条目，首批到达时从第 0 字零延迟平滑出
    assert.equal(
      pacerStoreMod.resolveStreamPacerInitialSyncAction({ isFirstForKey: true, fullTextLength: 0 }),
      "skip_empty_mount",
      "挂载时没有字不得种入空条目",
    );
    const freshKey = "th-f3-fresh:msg-2";
    const freshBatch = "这是一条从空消息开始的新回答正文。".repeat(4);
    const freshRes = pacerProto.syncStreamText(freshKey, freshBatch, { running: true, seedIfNew: false });
    assert.ok(freshRes.text.length > 0 && freshRes.text.length < freshBatch.length, "空挂载后首批文字到达必须零延迟首拍并平滑展开");

    // 3) 确认正文与过程说明均使用同一条规则（无 seedIfNew: false、已删掉依赖历史写入的 markStreamPacerSeedKey）
    assert.equal("markStreamPacerSeedKey" in pacerStoreMod, false, "旧的 markStreamPacerSeedKey 必须已删除");
    const paneSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationPane.tsx"), "utf8");
    const rowSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationMessageRow.tsx"), "utf8");
    const ctrlSrc = fs.readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/conversationController.ts"), "utf8");
    assert.doesNotMatch(paneSrc, /seedIfNew\s*:\s*false/, "ConversationPane 正文不得写死 seedIfNew: false");
    assert.doesNotMatch(rowSrc, /seedIfNew\s*:\s*false/, "ConversationMessageRow 过程说明不得写死 seedIfNew: false");
    assert.doesNotMatch(ctrlSrc, /markStreamPacerSeedKey/, "conversationController 不得再依赖历史写完才标记打底");

    pacerProto.clearStreamPacer("*");
  });
});

test("验收修复（P1 / Carbon #6）：单帧 33.3ms 丢帧抖动不误触发慢设备 4 倍跳帧，且排空结束后 updateGapMs 清零不拖累下一轮", async () => {
  const pacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const fullText = "用于验证单帧偶发抖动与跨轮次重置的流式正文内容。".repeat(25);

  await withVirtualClock(async clock => {
    pacer.clearStreamPacer("*");
    const key1 = "pacer-jitter-guard-1";
    const times1 = [];
    const lid = "test-jitter-guard";
    pacer.registerMainStreamPacerListener(lid, dirtyKeys => {
      if (Array.isArray(dirtyKeys) && dirtyKeys.includes(key1)) times1.push(clock.now());
    });
    try {
      // 1) 首帧 1 帧偶发 33.3ms 抖动后立刻恢复 16.67ms，绝不得误触发 133ms 慢设备跳帧导致停顿暴吐
      pacer.syncStreamText(key1, fullText.slice(0, 120), { running: true });
      clock.setNow(clock.now() + 80);
      pacer.syncStreamText(key1, fullText, { running: true });
      let t = clock.now();
      t += 16.67;
      clock.runFrame(t);
      t += 16.67; // 正常 60fps 首帧建立基线
      clock.runFrame(t);
      t += 33.3; // 偶发丢 1 帧（33.3ms）
      clock.runFrame(t);
      for (let i = 0; i < 12 && clock.hasPendingRaf(); i += 1) {
        t += 16.67;
        clock.runFrame(t);
      }
      const gaps1 = [];
      for (let i = 1; i < times1.length; i += 1) gaps1.push(times1[i] - times1[i - 1]);
      assert.ok(gaps1.length >= 8, `单帧抖动后应连续逐帧推进，实际仅 ${gaps1.length} 次更新`);
      assert.ok(
        Math.max(...gaps1) <= 40,
        `正常 60fps 遇单帧 33.3ms 偶发丢帧不得误触发慢设备 4 倍跳帧，实际间隔：${JSON.stringify(gaps1.map(x => Math.round(x)))}`,
      );

      // 2) 真正慢设备排空结束后，开启下一轮短回答不得继承旧 updateGapMs 被强制隔开 160ms
      pacer.clearStreamPacer("*");
      const slowKey = "pacer-slow-round-1";
      const nextKey = "pacer-fast-round-2";
      const slowTimes = [];
      const nextTimes = [];
      pacer.unregisterMainStreamPacerListener(lid);
      pacer.registerMainStreamPacerListener(lid, dirtyKeys => {
        if (!Array.isArray(dirtyKeys)) return;
        if (dirtyKeys.includes(slowKey)) slowTimes.push(clock.now());
        if (dirtyKeys.includes(nextKey)) nextTimes.push(clock.now());
      });
      pacer.syncStreamText(slowKey, fullText.slice(0, 300), { running: true });
      let prevSlow = slowTimes.length;
      for (let i = 0; i < 16 && clock.hasPendingRaf(); i += 1) {
        const updated = slowTimes.length > prevSlow;
        prevSlow = slowTimes.length;
        t += updated ? 55 : 16.67;
        clock.runFrame(t);
      }
      // 排空结束（不调用 clearStreamPacer("*")）
      pacer.syncStreamText(slowKey, fullText.slice(0, 300), { running: false });
      for (let i = 0; i < 12 && clock.hasPendingRaf(); i += 1) {
        t += 16.67;
        clock.runFrame(t);
      }
      assert.equal(pacer.streamPacerRenderState(slowKey).displayedLength, -1, "上一轮应已排空结束");

      // 开启新一轮短回答（电脑 60fps 正常速度）
      t += 200;
      clock.setNow(t);
      pacer.syncStreamText(nextKey, fullText.slice(0, 120), { running: true });
      for (let i = 0; i < 8 && clock.hasPendingRaf(); i += 1) {
        t += 16.67;
        clock.runFrame(t);
      }
      const nextGaps = [];
      for (let i = 1; i < nextTimes.length; i += 1) nextGaps.push(nextTimes[i] - nextTimes[i - 1]);
      assert.ok(nextGaps.length >= 5, `新一轮回答前几帧应逐帧推进，实际仅 ${nextGaps.length} 次`);
      assert.ok(
        Math.max(...nextGaps) <= 40,
        `上一轮排空结束后 updateGapMs 应清零，不得把新一轮正常回答隔开 160ms，实际间隔：${JSON.stringify(nextGaps.map(x => Math.round(x)))}`,
      );
    } finally {
      pacer.unregisterMainStreamPacerListener(lid);
      pacer.clearStreamPacer("*");
    }
  });
});

test("W6 根因回归（E2b③）：收尾 8 帧推进标题与 Markdown 表格时，多起点下均不得单帧跨越多块边界且仍在 8 帧内补完", async () => {
  const pacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const { LONG_ANSWER, SHORT_ANSWER } = await import("./experience/replay.mjs");
  const idxH = SHORT_ANSWER.indexOf("### 2.");
  const idxT = SHORT_ANSWER.indexOf("| 写入方");
  const idxR1 = SHORT_ANSWER.indexOf("| 锚定");
  const idxR2 = SHORT_ANSWER.indexOf("| 虚拟");
  assert.ok(idxH > 0 && idxT > idxH && idxR1 > idxT && idxR2 > idxR1, "SHORT_ANSWER 标题与表格索引必须有效");

  for (const startLen of [150, 210, 280, idxH - 120]) {
    await withVirtualClock(async clock => {
      pacer.clearStreamPacer("*");
      const key = `pacer-e2b3-table-split-${startLen}`;
      // 先把游标以 seedIfNew 落到不同前置位置（覆盖 E2b③ 在 CPU=1/2/3/4 与 8 并发下的不同收尾起点）
      pacer.syncStreamText(key, SHORT_ANSWER.slice(0, startLen), { running: true, seedIfNew: true });
      let t = clock.now();
      pacer.syncStreamText(key, SHORT_ANSWER, { running: false });

      const steps = [];
      let prev = pacer.streamPacerRenderState(key).displayedLength;
      let frames = 0;
      while (clock.hasPendingRaf() && frames < 16) {
        t += FRAME_MS;
        clock.runFrame(t);
        frames += 1;
        const st = pacer.streamPacerRenderState(key);
        const cur = st.displayedLength >= 0 ? st.displayedLength : SHORT_ANSWER.length;
        steps.push([prev, cur]);
        prev = cur;
      }

      assert.equal(prev, SHORT_ANSWER.length, `startLen=${startLen} 收尾必须完整输出全文`);
      assert.ok(frames <= 8, `startLen=${startLen} 收尾必须在 8 帧内补完，实际 ${frames} 帧`);

      for (const [a, b] of steps) {
        // 0) 不得在同一帧里既推进表前列表项（a < idxH）又跨入标题行（b > idxH + 2，28px + 52px = 80px）
        const crossedListAndHeading = a < idxH && b > idxH + 2 && SHORT_ANSWER.slice(a, idxH).trim().length > 0;
        // 1) 不得在同一帧里既推进表前正文/标题（a < idxT）又推进到表头内容（b > idxT + 2）
        const crossedHeadingAndTable = a < idxT && b > idxT + 2;
        // 2) 不得在同一帧里既推进表头（a < idxR1）又推进到首行表体文字（b > idxR1 + 2）
        const crossedHeaderAndRow1 = a < idxR1 && b > idxR1 + 2;
        // 3) 不得在同一帧里跨过首行表体直入第二行表体（a < idxR1 + 2 且 b > idxR2 + 2）
        const crossedTwoBodyRows = a < idxR1 + 2 && b > idxR2 + 2;
        assert.equal(
          crossedListAndHeading || crossedHeadingAndTable || crossedHeaderAndRow1 || crossedTwoBodyRows,
          false,
          `startLen=${startLen} 单帧 [${a} -> ${b}] 同时跨越标题/表格多块边界（idxH=${idxH}, idxT=${idxT}, idxR1=${idxR1}, idxR2=${idxR2}），会导致单帧上移 70~87px`,
        );
      }

      pacer.clearStreamPacer("*");
    });
  }

  // 同时验证完整表格末行 → 表后新段落（35px + 45px = 80px）不被同帧合并
  const idxR4 = LONG_ANSWER.indexOf("| 输入区收放");
  const idxPost = LONG_ANSWER.indexOf("下面是修正后的写法");
  assert.ok(idxR4 > 0 && idxPost > idxR4, "LONG_ANSWER 表尾与表后段落索引必须有效");
  const tableAndPost = LONG_ANSWER.slice(0, idxPost + 40);
  await withVirtualClock(async clock => {
    pacer.clearStreamPacer("*");
    const key = "pacer-e2b3-post-table";
    pacer.syncStreamText(key, tableAndPost.slice(0, idxH - 40), { running: true, seedIfNew: true });
    let t = clock.now();
    pacer.syncStreamText(key, tableAndPost, { running: false });
    let prev = pacer.streamPacerRenderState(key).displayedLength;
    let frames = 0;
    while (clock.hasPendingRaf() && frames < 16) {
      t += FRAME_MS;
      clock.runFrame(t);
      frames += 1;
      const st = pacer.streamPacerRenderState(key);
      const cur = st.displayedLength >= 0 ? st.displayedLength : tableAndPost.length;
      const crossedLastRowAndPost = prev <= idxR4 && cur > idxPost + 2;
      assert.equal(crossedLastRowAndPost, false, `单帧 [${prev} -> ${cur}] 同时跨出表格末行与表后新段落（idxR4=${idxR4}, idxPost=${idxPost}）`);
      prev = cur;
    }
    assert.equal(prev, tableAndPost.length, "含表后段落的收尾必须完整输出");
    assert.ok(frames <= 8, `含表后段落的收尾必须在 8 帧内补完，实际 ${frames} 帧`);
    pacer.clearStreamPacer("*");
  });
});

test("W7 手机帧率回归：AGY/Claude 批间短暂吐完（!hasPending）不得清零慢设备 updateGapMs，整轮结束后才清零", async () => {
  const pacer = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const chunk1 = "第一批到达的回答文字，在慢设备上需要数帧吐完并触发隔开更新。".repeat(3);
  const chunk2 = "第二批到达的回答文字，批间已经短暂吐完但整轮仍在运行，不应重置慢设备间隔。".repeat(3);

  await withVirtualClock(async clock => {
    pacer.clearStreamPacer("*");
    const key = "pacer-phone-between-chunks";
    const updateTimes = [];
    const lid = "test-phone-between-chunks";
    pacer.registerMainStreamPacerListener(lid, dirtyKeys => {
      if (Array.isArray(dirtyKeys) && dirtyKeys.includes(key)) updateTimes.push(clock.now());
    });
    try {
      // 第 1 批：在慢设备上每更新一帧耗时 50ms，一直吐完使 !hasPending 触发
      pacer.syncStreamText(key, chunk1, { running: true });
      let t = clock.now();
      let prevUpdates = updateTimes.length;
      for (let i = 0; i < 40 && clock.hasPendingRaf(); i += 1) {
        const updated = updateTimes.length > prevUpdates;
        prevUpdates = updateTimes.length;
        t += updated ? 50 : FRAME_MS;
        clock.runFrame(t);
      }
      assert.equal(pacer.streamPacerRenderState(key).displayedLength, chunk1.length, "第 1 批应已吐完进入批间等待");

      // 批间等待 150ms 后到达第 2 批（整轮仍 running=true）
      t += 150;
      clock.setNow(t);
      const beforeChunk2Count = updateTimes.length;
      pacer.syncStreamText(key, chunk1 + chunk2, { running: true });
      prevUpdates = updateTimes.length;
      for (let i = 0; i < 20 && clock.hasPendingRaf(); i += 1) {
        const updated = updateTimes.length > prevUpdates;
        prevUpdates = updateTimes.length;
        t += updated ? 50 : FRAME_MS;
        clock.runFrame(t);
      }
      const chunk2Times = updateTimes.slice(beforeChunk2Count);
      assert.ok(chunk2Times.length >= 2, `第 2 批应有至少 2 次更新，实际 ${chunk2Times.length}`);
      const firstGapInChunk2 = chunk2Times[1] - chunk2Times[0];
      assert.ok(
        firstGapInChunk2 >= 110,
        `第 2 批首两次更新间隔必须直接保持慢设备隔开（>=110ms），不得因批间吐完清零退回 50ms，实际 ${Math.round(firstGapInChunk2)}ms`,
      );

      // 慢衰减滞回回归：慢设备已进入隔开更新后，单次隔开更新成功落回 16.67ms 时不得立刻关掉隔开保护导致震荡掉帧；
      // 同时偶发冷启动单帧 40ms 尖峰不得误触发隔开，极端 65ms 尖峰在 7 拍内恢复正常 60fps（防止 E25 刷新冷启动锁死 160ms）。
      pacer.clearStreamPacer("*");
      const bootKey = "pacer-cold-boot-spike";
      const bootTimes = [];
      pacer.unregisterMainStreamPacerListener(lid);
      pacer.registerMainStreamPacerListener(lid, dirtyKeys => {
        if (Array.isArray(dirtyKeys) && dirtyKeys.includes(bootKey)) bootTimes.push(clock.now());
      });
      const longBody = "非对称慢衰减滞回用于防止慢设备保护生效后单帧回落立刻关断并震荡掉帧。".repeat(12);
      pacer.syncStreamText(bootKey, longBody, { running: true });
      let prevBoot = bootTimes.length;
      let bootInjected = false;
      for (let i = 0; i < 45 && clock.hasPendingRaf(); i += 1) {
        const updated = bootTimes.length > prevBoot;
        prevBoot = bootTimes.length;
        if (updated && !bootInjected) {
          bootInjected = true;
          t += 65; // 首帧冷启动极端 65ms 尖峰，随后全部恢复正常 16.67ms
        } else {
          t += FRAME_MS;
        }
        clock.runFrame(t);
      }
      const bootGaps = [];
      for (let i = 1; i < bootTimes.length; i += 1) bootGaps.push(bootTimes[i] - bootTimes[i - 1]);
      const bootSpaced = bootGaps.filter(g => g >= 80).length;
      assert.ok(
        bootSpaced <= 7,
        `单次冷启动 65ms 尖峰后应在 7 拍内退回正常 60fps，不得锁死隔开更新，实际隔开 ${bootSpaced} 次，间隔=${JSON.stringify(bootGaps.map(x => Math.round(x)))}`,
      );

      pacer.clearStreamPacer("*");
      const hystKey = "pacer-phone-hysteresis";
      const hystTimes = [];
      pacer.unregisterMainStreamPacerListener(lid);
      pacer.registerMainStreamPacerListener(lid, dirtyKeys => {
        if (Array.isArray(dirtyKeys) && dirtyKeys.includes(hystKey)) hystTimes.push(clock.now());
      });
      pacer.syncStreamText(hystKey, longBody, { running: true });
      let prevHyst = hystTimes.length;
      // 前 2 次更新模拟慢设备卡顿（42ms）使 updateGapMs 稳定跨过 24ms 进入隔开保护，随后更新帧落回 16.67ms
      let slowDrops = 0;
      for (let i = 0; i < 50 && clock.hasPendingRaf(); i += 1) {
        const updated = hystTimes.length > prevHyst;
        prevHyst = hystTimes.length;
        if (updated && slowDrops < 2) {
          slowDrops += 1;
          t += 42;
        } else {
          t += FRAME_MS;
        }
        clock.runFrame(t);
      }
      const hystGaps = [];
      for (let i = 1; i < hystTimes.length; i += 1) hystGaps.push(hystTimes[i] - hystTimes[i - 1]);
      const spacedCount = hystGaps.filter(g => g >= 80).length;
      assert.ok(
        spacedCount >= 4,
        `进入慢设备隔开保护后，后续即使单帧落回 16.67ms 也应通过慢衰减滞回稳态保持至少 4 次隔开更新（>=80ms），实际仅 ${spacedCount} 次，间隔=${JSON.stringify(hystGaps.map(x => Math.round(x)))}`,
      );

      // A1-0 回归（refresh-mid --slow 2000）：2 秒延迟后一次性回放 350 字积压且恰逢隔开更新时，慢速流单拍跳出不得超过 36 字
      pacer.clearStreamPacer("*");
      const burstKey = "pacer-refresh-2000-burst";
      const seedText = "刷新前已显示的正文内容。".repeat(20);
      const delayedBurst = "刷新后两秒延迟期间暂存并一次性回放的续写正文内容。".repeat(16);
      pacer.syncStreamText(burstKey, seedText, { running: true, seedIfNew: true });
      t += 2000;
      clock.setNow(t);
      pacer.syncStreamText(burstKey, seedText + delayedBurst, { running: true });
      let prevLen = pacer.streamPacerRenderState(burstKey).displayedLength;
      const stepSizes = [];
      for (let i = 0; i < 20 && clock.hasPendingRaf(); i += 1) {
        t += 130; // 模拟隔开更新大 dt
        clock.runFrame(t);
        const st = pacer.streamPacerRenderState(burstKey);
        const curLen = st.displayedLength >= 0 ? st.displayedLength : (seedText + delayedBurst).length;
        if (curLen > prevLen) {
          stepSizes.push(curLen - prevLen);
          prevLen = curLen;
        }
      }
      assert.ok(stepSizes.length >= 4, `2 秒回放积压应分多拍平稳放出，实际仅 ${stepSizes.length} 拍`);
      assert.ok(
        Math.max(...stepSizes) <= 38,
        `2 秒延迟回放叠加隔开更新时单拍不得超过 38 字（严格低于 40 字上限），实际最大 ${Math.max(...stepSizes)} 字，步长=${JSON.stringify(stepSizes)}`,
      );
    } finally {
      pacer.unregisterMainStreamPacerListener(lid);
      pacer.clearStreamPacer("*");
    }
  });
});

test("阶段 1 返工 F3 刷新首显回归：冷打开/整页刷新历史加载完成前绝不提前放开首批重打与淡入", async () => {
  const { isSlotHistoryReadyForNewStream, resolveMainPaneHistoryInitialized } = await importWorkspaceModule(
    "apps/elves-workspace/src/stores/streamPacerStore.ts",
  );

  assert.equal(isSlotHistoryReadyForNewStream(false, false), false, "historyInitialized=false 时槽位不得提前就绪");
  assert.equal(isSlotHistoryReadyForNewStream(undefined, true), false, "仅传 historyLoading=true 时槽位也不得提前就绪");
  assert.equal(isSlotHistoryReadyForNewStream(true, true), false, "仍在加载首屏历史时不得提前就绪");
  assert.equal(isSlotHistoryReadyForNewStream(true, false), true, "历史已初始化且非加载态才允许后续新回复淡入");
  assert.equal(isSlotHistoryReadyForNewStream(undefined, false), true, "单测未显式传 historyInitialized 且非加载态保持兼容");

  // 整页刷新第 0 帧：threadSlice 尚未载入，loadingThreadId 甚至尚未置位时也必须为 false
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-live-1",
      hasCreatedHandover: false,
      loadingThreadId: null,
      threadIdInSlice: undefined,
      syncState: undefined,
      turnsRev: undefined,
      transcriptChecking: undefined,
      hasHistoryError: false,
    }),
    false,
    "刷新首帧尚无匹配 threadSlice 时不得提前标记历史已初始化",
  );
  // 侧栏/辅助元数据先写入 threadSlice（syncState=live，但 turnsRev=0 尚未提交历史）且冷启动未置 loadingThreadId 时也必须为 false
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-live-1",
      hasCreatedHandover: false,
      loadingThreadId: null,
      threadIdInSlice: "claude-live-1",
      syncState: "live",
      turnsRev: 0,
      transcriptChecking: false,
      hasHistoryError: false,
    }),
    false,
    "仅 ingestThreadMeta 写入元数据而 turnsRev=0 时不得提前标记历史已初始化",
  );
  // 刷新期间读到 stale 缓存或正在 loading / transcriptChecking 时必须为 false
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-live-1",
      hasCreatedHandover: false,
      loadingThreadId: "claude-live-1",
      threadIdInSlice: "claude-live-1",
      syncState: "live",
      turnsRev: 1,
      transcriptChecking: false,
      hasHistoryError: false,
    }),
    false,
    "会话正在加载中不得提前标记历史已初始化",
  );
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-live-1",
      hasCreatedHandover: false,
      loadingThreadId: null,
      threadIdInSlice: "claude-live-1",
      syncState: "stale",
      turnsRev: 1,
      transcriptChecking: false,
      hasHistoryError: false,
    }),
    false,
    "仅命中 stale 缓存时尚未完成最新历史同步",
  );
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-live-1",
      hasCreatedHandover: false,
      loadingThreadId: null,
      threadIdInSlice: "claude-live-1",
      syncState: "live",
      turnsRev: 1,
      transcriptChecking: true,
      hasHistoryError: false,
    }),
    false,
    "transcriptChecking 补拉期间不得提前标记已初始化",
  );
  // 首读历史同步完成后返回 true
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-live-1",
      hasCreatedHandover: false,
      loadingThreadId: null,
      threadIdInSlice: "claude-live-1",
      syncState: "live",
      turnsRev: 1,
      transcriptChecking: false,
      hasHistoryError: false,
    }),
    true,
    "首读完成（turnsRev>0）且 syncState=live 后返回 true",
  );
  // 新建会话切入 handover 返回 true，保证首轮助手回复正常走平滑出字与渐显
  assert.equal(
    resolveMainPaneHistoryInitialized({
      creating: false,
      selectedThreadId: "claude-new-1",
      hasCreatedHandover: true,
      loadingThreadId: null,
      threadIdInSlice: undefined,
      syncState: undefined,
      turnsRev: undefined,
      transcriptChecking: undefined,
      hasHistoryError: false,
    }),
    true,
    "新建会话刚切入时首条用户消息已就位，应允许首轮助手回复平滑出字与渐显",
  );
});

test("验收修复（Neon P6 / G2）：停止后外部清进度或 immediateFinish 复位后再收到迟到 inProgress 快照，均须从已有全文续接不重打", async () => {
  const pacerProto = await importWorkspaceModule("apps/elves-workspace/src/protocol/conversation/stream-pacer.ts");
  const pacerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/streamPacerStore.ts");

  await withVirtualClock(async clock => {
    pacerProto.clearStreamPacer("*");
    const store = pacerStoreMod.createStreamPacerExternalStore();
    const dispose = pacerStoreMod.bindHostStreamPacer(pacerProto.registerMainStreamPacerListener, { store });
    try {
      const key = "th-g2:item-1";
      const textBeforeStop = "用户点停止前已经平滑展示出来的完整回答段落。".repeat(20);
      assert.ok(textBeforeStop.length > 300);

      // 1) 路径 A：流式输出中（tracked=true）外部 flushStreamPacerForThread 清空进度（displayedLength=-1），随后补读到 inProgress
      assert.equal(
        pacerStoreMod.shouldSeedStreamPacerOnSync({
          action: "pace_normal",
          tracked: true,
          everDisplayedForKey: true,
          currentDisplayedLength: -1,
        }),
        true,
        "G2 路径 A：进度被清空后 tracked 仍为 true 时必须以 seedIfNew=true 从已有全文续接",
      );

      // 2) 路径 B（Neon 存疑实证）：先收到 interrupted (streaming:false, immediateFinish:true) 复位 tracked=false / seededKey=""，
      // 约 0.1s 后补读迟到快照把 streaming 翻回 true 且仍处于 allowInitialStreamFade (seedIfNewOverride=false)
      assert.equal(
        pacerStoreMod.shouldSeedStreamPacerOnSync({
          action: "pace_normal",
          tracked: false,
          everDisplayedForKey: true,
          currentDisplayedLength: -1,
        }),
        true,
        "G2 路径 B：immediateFinish 复位追踪后，同一条目已展示过非空正文再收迟到 inProgress 仍须 seedIfNew=true，禁止回退第 0 字重打",
      );

      // 3) 对照：全新未展示过的条目首帧到达（everDisplayedForKey=false, tracked=false, seedIfNewOverride=false）必须保持从 0 平滑吐字
      assert.equal(
        pacerStoreMod.shouldSeedStreamPacerOnSync({
          action: "pace_normal",
          tracked: false,
          everDisplayedForKey: false,
          currentDisplayedLength: -1,
        }),
        false,
        "全新流式回答首次到达仍应从 0 平滑吐字，不得误打底",
      );

      // 4) 端到端 pacer 验证：seedIfNew=true 续接后 0 掉字，随后新到达内容继续平滑推进
      pacerProto.syncStreamText(key, textBeforeStop, { running: true, seedIfNew: true });
      pacerStoreMod.clearProtocolStreamPacerForThread("th-g2", store);
      assert.equal(store.getDisplayedLengthSnapshot(key).displayedLength, -1, "停止清进度后 Store 进度应重置为 -1");
      const lateSeed = pacerStoreMod.shouldSeedStreamPacerOnSync({
        action: "pace_normal",
        tracked: false,
        everDisplayedForKey: true,
        currentDisplayedLength: store.getDisplayedLengthSnapshot(key).displayedLength,
      });
      const resumed = pacerProto.syncStreamText(key, textBeforeStop, { running: true, seedIfNew: lateSeed });
      assert.equal(resumed.text.length, textBeforeStop.length, "迟到 inProgress 续接首帧不得掉回几十字重打");
      clock.setNow(clock.now() + 100);
      const afterMore = pacerProto.syncStreamText(key, `${textBeforeStop}后续增量文字继续平滑放出。`, { running: true, seedIfNew: false });
      assert.equal(afterMore.text.length, textBeforeStop.length, "续接后已有全文不回退");
      assert.equal(afterMore.active, true, "续接后的新增文字应进入平滑出字队列");
    } finally {
      dispose();
      pacerProto.clearStreamPacer("*");
    }
  });
});
