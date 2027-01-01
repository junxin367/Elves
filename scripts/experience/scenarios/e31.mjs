// E31（阶段 4 · 4-4 / OPT-032 长会话展示缓存序列化去阻塞）：
// 在真实无头 Chromium 中打开序列化载荷 >= 2MB（150+ 轮）的超长定态会话并等待渲染落稳，
// 点击侧栏切换到另一目标会话，测量新会话首屏落稳绘制完成前旧长会话展示缓存序列化（JSON.stringify / UTF-8 编码）
// 在主线程造成的同步阻塞耗时 E31.persistBlockMs，并核验空闲窗口后 >= 2MB 展示缓存仍真实落入 IndexedDB。
// 三态判定：
// - unmeasured（2）：forceUnmeasured=true、侧栏目标选择器未命中、长会话载荷 < 2MB 或未渲染落稳、或空闲刷盘后未观测到 >= 2MB 缓存落盘；
// - failed（1）：新会话首屏完成前缓存保存同步阻塞耗时 persistBlockMs > limits["E31.persistBlockMs"]（默认 8ms）；
// - passed（0）：新会话首屏前 persistBlockMs <= 8ms（且零 > 50ms 缓存长任务），空闲窗口后 >= 2MB 快照完整落盘。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { makeCheckResult, round1, sleep } from "../probe.mjs";
import { DEFAULT_FIXTURES_DIR, openWorkspaceApp, runSingleCheckScenarioCli } from "../replay.mjs";

const LONG_THREAD_ID = "th-conv-rich";
const TARGET_THREAD_ID = "th-tools";
const LONG_TURN_COUNT = 240;
const MIN_PAYLOAD_BYTES = 2 * 1024 * 1024;
const TARGET_HISTORY_RTT_MS = 160;
const DEFAULT_SWITCH_SELECTOR = `[data-row-kind="thread"][data-thread-id="${TARGET_THREAD_ID}"] > [role="option"], [data-sidebar-row-key$=":${TARGET_THREAD_ID}"]`;

export const E31_DEFAULT_LIMITS = Object.freeze({
  "E31.persistBlockMs": 8,
});

function buildLargeCompletedTurns(turnCount = LONG_TURN_COUNT) {
  const turns = [];
  for (let i = 1; i <= turnCount; i += 1) {
    const codeChunk =
      "```ts\n" +
      `export function analyzeSnapshotSegment${i}(records: readonly Record<string, unknown>[]): number {\n` +
      `  let acc = ${i};\n` +
      `  for (let idx = 0; idx < records.length; idx += 1) {\n` +
      `    acc = (acc * 31 + idx + ${i % 97}) >>> 0;\n` +
      `  }\n` +
      `  return acc;\n` +
      "}\n```\n";
    const prose = `第 ${i} 轮架构与展示缓存回归说明：核对长会话滚出视口、切换会话与本地恢复存储的幂等性，确保阅读位置与历史分页游标准确无误。`.repeat(44);
    turns.push({
      id: `e31-long-turn-${i}`,
      status: "completed",
      items: [
        {
          id: `e31-u-${i}`,
          type: "userMessage",
          content: [{ type: "text", text: `请检查第 ${i} 组长会话展示缓存分页与阅读锚点一致性。` }],
        },
        {
          id: `e31-a-${i}`,
          type: "agentMessage",
          text: `### 第 ${i} 轮核查结论\n\n${prose}\n\n${codeChunk}\n${prose}`,
        },
      ],
    });
  }
  return turns;
}

function buildTargetThreadTurns() {
  return Array.from({ length: 4 }, (_, idx) => ({
    id: `e31-next-turn-${idx + 1}`,
    status: "completed",
    items: [
      {
        id: `e31-nu-${idx + 1}`,
        type: "userMessage",
        content: [{ type: "text", text: `目标会话第 ${idx + 1} 轮快速验证` }],
      },
      {
        id: `e31-na-${idx + 1}`,
        type: "agentMessage",
        text: `E31_TARGET_READY_${idx + 1}：新会话首屏正文已成功挂载并完成绘制。`,
      },
    ],
  }));
}

export async function runE31({ assetRoot, fixturesDir: _fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const rerunCmd = "npm run experience:check -- --only E31";
  const limPersistBlockMs = limits["E31.persistBlockMs"] ?? E31_DEFAULT_LIMITS["E31.persistBlockMs"];
  const switchSelector = selectorOverride || DEFAULT_SWITCH_SELECTOR;

  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E31",
        target: "recovery-persist-block",
        device: "电脑",
        unmeasuredReasons: ["forceUnmeasured=true 破坏性自检注入"],
        preconditions: { forceUnmeasured: true },
        rerunCmd,
      }),
    ];
  }

  const longTurns = buildLargeCompletedTurns(LONG_TURN_COUNT);
  const targetTurns = buildTargetThreadTurns();
  const payloadBytes = Buffer.byteLength(JSON.stringify({ turns: longTurns }), "utf8");

  const app = await openWorkspaceApp({
    assetRoot,
    history: {
      [LONG_THREAD_ID]: longTurns,
      [TARGET_THREAD_ID]: targetTurns,
    },
    startThread: LONG_THREAD_ID,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 900,
    cpu: 1,
    patchState: () => ({
      // 通过 mock-harness-server 统一拦截（同时覆盖 HTTP 与 SharedWorker WS RPC）为目标会话历史读取注入真实 160ms RTT，
      // 还原切会话期间新会话首读在途窗口，检验改前 60ms 同步写盘阻塞与改后首屏后空闲写盘。
      readOverrideHandler: async (action, body) => {
        if (action === "history" && body?.threadId === TARGET_THREAD_ID) {
          await sleep(TARGET_HISTORY_RTT_MS);
        }
        return null;
      },
    }),
  });

  try {
    const { cdp } = app;

    // 1) 等待 >= 2MB 长会话首屏渲染落稳
    await waitForPageCondition(
      cdp,
      `(() => {
        const s = window.__ux?.scroller?.();
        return Boolean(s && s.querySelectorAll('[data-index], .message[data-item-id]').length >= 3);
      })()`,
      { timeoutMs: 15000 },
    );
    await sleep(350);

    const precheck = await cdp.eval(`(() => {
      const s = window.__ux?.scroller?.();
      const renderedRows = s ? s.querySelectorAll('[data-index], .message[data-item-id]').length : 0;
      const customTarget = document.querySelector(${JSON.stringify(switchSelector)});
      let fallbackTarget = null;
      if (!${JSON.stringify(Boolean(selectorOverride))} && !customTarget) {
        const candidates = Array.from(document.querySelectorAll('aside [data-sidebar-row-key], aside [data-thread-id], a[href*="#thread="], button, [role="button"], [role="treeitem"]'));
        fallbackTarget = candidates.find(el => {
          const href = el.getAttribute?.("href") || "";
          const tid = el.getAttribute?.("data-thread-id") || el.getAttribute?.("data-sidebar-thread-id") || "";
          const rowKey = el.getAttribute?.("data-sidebar-row-key") || "";
          return href.includes(${JSON.stringify(TARGET_THREAD_ID)}) || tid === ${JSON.stringify(TARGET_THREAD_ID)} || rowKey.endsWith(":" + ${JSON.stringify(TARGET_THREAD_ID)});
        }) || null;
      }
      const btn = customTarget || fallbackTarget;
      const clickable = btn?.querySelector?.(':scope > [role="option"]') || btn?.closest?.('[role="option"], button, [role="treeitem"], [role="button"]') || btn;
      if (clickable) clickable.setAttribute("data-e31-switch-target", "true");
      return {
        renderedRows,
        targetFound: Boolean(clickable),
      };
    })()`);

    if (!precheck.targetFound) {
      const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
      return [
        makeCheckResult({
          id: "E31",
          target: "recovery-persist-block",
          device: "电脑",
          errors: pageErrors,
          unmeasuredReasons: [`侧栏切会话目标选择器未命中：${switchSelector}`],
          preconditions: { switchSelector, payloadBytes, renderedRows: precheck.renderedRows, targetFound: false },
          rerunCmd,
        }),
      ];
    }

    // 2) 安装大载荷序列化同步耗时探针（仅计量 >= 200KB 的展示缓存 JSON.stringify + TextEncoder.encode 同步主线程耗时），
    //    点击切往目标会话，精确记录 [点击时刻 -> 新会话首屏正文挂载并完成首帧绘制] 窗口内的同步缓存保存耗时 persistBlockMs。
    const probe = await cdp.eval(`(async () => {
      const origStringify = JSON.stringify;
      const origEncode = TextEncoder.prototype.encode;
      const serializeEvents = [];
      let activeSerializeDepth = 0;

      JSON.stringify = function (...args) {
        const t0 = performance.now();
        activeSerializeDepth += 1;
        try {
          const out = origStringify.apply(this, args);
          const dt = performance.now() - t0;
          // 同时覆盖改前整包 >=200KB 与改后按轮 ~10-16KB 的长会话序列化调用，杜绝拆小粒度后探针失明。
          if (activeSerializeDepth === 1 && typeof out === "string" && (out.length >= 200000 || (out.length >= 4096 && out.includes("e31-long-turn-")))) {
            serializeEvents.push({ kind: "stringify", startMs: t0, endMs: t0 + dt, durationMs: dt, chars: out.length });
          }
          return out;
        } finally {
          activeSerializeDepth -= 1;
        }
      };

      TextEncoder.prototype.encode = function (input, ...rest) {
        const t0 = performance.now();
        const out = origEncode.call(this, input, ...rest);
        const dt = performance.now() - t0;
        if (typeof input === "string" && input.length >= 200000) {
          serializeEvents.push({ kind: "utf8-encode", startMs: t0, endMs: t0 + dt, durationMs: dt, chars: input.length });
        }
        return out;
      };

      const longTasks = [];
      let observer = null;
      if (typeof PerformanceObserver === "function" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
        observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            if (entry.duration > 50) {
              longTasks.push({ startMs: entry.startTime, endMs: entry.startTime + entry.duration, durationMs: entry.duration });
            }
          }
        });
        observer.observe({ type: "longtask", buffered: false });
      }

      let switchStartMs = 0;
      let firstScreenPaintedMs = 0;
      let targetMounted = false;

      try {
        const btn = document.querySelector('[data-e31-switch-target="true"]');
        switchStartMs = performance.now();
        btn.click();

        // 等待目标会话正文挂载到活跃滚动容器并完成下一帧浏览器绘制
        const deadline = performance.now() + 10000;
        while (performance.now() < deadline) {
          const s = window.__ux?.scroller?.();
          if (s && (s.textContent || "").includes("E31_TARGET_READY_1")) {
            targetMounted = true;
            break;
          }
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        await new Promise(resolve => requestAnimationFrame(resolve));
        firstScreenPaintedMs = performance.now();

        // 继续等待首屏后空闲落盘窗口完成（最多 2800ms），验证长会话展示缓存真实落入 IndexedDB（防止跳过落盘作弊）
        const idleDeadline = performance.now() + 2800;
        let idbBytes = 0;
        const readIdbRecordBytes = () =>
          new Promise(resolve => {
            try {
              const openReq = indexedDB.open("elves-read-cache-v1", 1);
              openReq.onerror = () => resolve(0);
              openReq.onsuccess = () => {
                const db = openReq.result;
                if (!db.objectStoreNames.contains("records")) {
                  db.close();
                  resolve(0);
                  return;
                }
                const tx = db.transaction(["records"], "readonly");
                const getReq = tx.objectStore("records").get(origStringify(["transcript", ${JSON.stringify(LONG_THREAD_ID)}]));
                getReq.onsuccess = () => {
                  const val = getReq.result;
                  db.close();
                  resolve(typeof val === "string" ? origEncode.call(new TextEncoder(), val).length : 0);
                };
                getReq.onerror = () => {
                  db.close();
                  resolve(0);
                };
              };
            } catch {
              resolve(0);
            }
          });

        while (performance.now() < idleDeadline) {
          idbBytes = await readIdbRecordBytes();
          if (idbBytes >= ${MIN_PAYLOAD_BYTES * 0.75}) break;
          await new Promise(resolve => setTimeout(resolve, 80));
        }

        const preFirstScreenEvents = serializeEvents.filter(ev => ev.startMs >= switchStartMs - 1 && ev.startMs <= firstScreenPaintedMs);
        const persistBlockMs = preFirstScreenEvents.reduce((sum, ev) => sum + ev.durationMs, 0);
        const preFirstScreenLongTasks = longTasks.filter(t => t.endMs >= switchStartMs && t.startMs <= firstScreenPaintedMs);

        return {
          targetMounted,
          firstScreenLatencyMs: firstScreenPaintedMs - switchStartMs,
          persistBlockMs,
          preFirstScreenEventCount: preFirstScreenEvents.length,
          totalSerializeEventCount: serializeEvents.length,
          preFirstScreenLongTasks: preFirstScreenLongTasks.length,
          idbPersistedChars: idbBytes,
        };
      } finally {
        JSON.stringify = origStringify;
        TextEncoder.prototype.encode = origEncode;
        if (observer) observer.disconnect();
      }
    })()`);

    const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
    const reasons = [];

    if (payloadBytes < MIN_PAYLOAD_BYTES) {
      reasons.push(`测试长会话序列化体积不足 2MB（payloadBytes=${payloadBytes}）`);
    }
    if ((precheck.renderedRows ?? 0) < 3) {
      reasons.push(`长会话初始消息行未完整渲染（renderedRows=${precheck.renderedRows ?? 0}）`);
    }
    if (!probe.targetMounted) {
      reasons.push(`切换会话后未渲染出目标会话 ${TARGET_THREAD_ID} 首屏内容`);
    }
    if ((probe.idbPersistedChars ?? 0) < MIN_PAYLOAD_BYTES * 0.75) {
      reasons.push(`切离长会话后直至空闲窗口结束仍未将 >=2MB 展示缓存落盘 IndexedDB（idbPersistedChars=${probe.idbPersistedChars ?? 0}）`);
    }
    if ((probe.totalSerializeEventCount ?? 0) === 0) {
      reasons.push("长会话缓存序列化钩子全程零命中（totalSerializeEventCount=0），无法证明序列化耗时已测到");
    }

    const persistBlockMs = round1(probe.persistBlockMs ?? 0) ?? 0;
    const firstScreenLatencyMs = round1(probe.firstScreenLatencyMs ?? 0) ?? 0;
    const preFirstScreenLongTasks = probe.preFirstScreenLongTasks ?? 0;
    const passed = reasons.length === 0 && persistBlockMs <= limPersistBlockMs && preFirstScreenLongTasks === 0;

    return [
      makeCheckResult({
        id: "E31",
        target: "recovery-persist-block",
        device: "电脑",
        passed,
        errors: pageErrors,
        unmeasuredReasons: reasons,
        preconditions: {
          switchSelector,
          longTurnCount: LONG_TURN_COUNT,
          payloadBytes,
          renderedRows: precheck.renderedRows,
          targetMounted: probe.targetMounted,
          idbPersistedChars: probe.idbPersistedChars,
          totalSerializeEventCount: probe.totalSerializeEventCount,
        },
        value: {
          persistBlockMs,
          firstScreenLatencyMs,
          preFirstScreenSerializeCalls: probe.preFirstScreenEventCount ?? 0,
          idbPersistedChars: probe.idbPersistedChars ?? 0,
        },
        limit: {
          persistBlockMs: limPersistBlockMs,
        },
        summary: `切离 ${(payloadBytes / (1024 * 1024)).toFixed(2)}MB（${LONG_TURN_COUNT} 轮）长会话：新会话首屏前缓存同步阻塞 ${persistBlockMs}ms（上限 ≤${limPersistBlockMs}ms），首屏耗时 ${firstScreenLatencyMs}ms，空闲落盘 ${Math.round((probe.idbPersistedChars ?? 0) / 1024)}KB`,
        rerunCmd,
      }),
    ];
  } finally {
    await app.close();
  }
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSingleCheckScenarioCli(args => runE31({ assetRoot: args.assets, fixturesDir: args.fixtures }));
}
