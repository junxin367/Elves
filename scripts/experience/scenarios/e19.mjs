// E19（阶段 4 · 4-2 弱网断线 1s 平滑补出 + OPT-045 桌面刷新 SharedWorker 秒连）：
// 1) reconnect-catchup：真实无头 Chromium 播放录制流式回复，中途分别切断推送 1500ms 与 6000ms 再恢复下发积压增量，
//    逐帧采样正文长度变化；未触发断线或补出总字数 < 50 判 unmeasured（2）；单帧最大补出占比 > E19.maxFrameSharePct（10%）
//    或出现前缀回退/最终正文与原文不一致（丢字/重复）判 failed（1）。
// 2) reload-stream-ready：启用 SharedWorker 的桌面页面连续执行 5 次真实页面刷新（Page.reload）+ 1 次僵死旧 Worker 降级边界校验，
//    分别测量建流前冷启耗时 streamCreateAtMs（导航起点至首次构造 SharedWorker/WebSocket，上限 E19.streamCreateMs=2000ms）、
//    事件流建流后至收到 remote/streamReady 且「新建会话」按钮可点击的握手就绪耗时 reloadReadyMs（上限 E19.reloadReadyMs=500ms），
//    并同步输出完整端到端耗时 totalReloadReadyMs（导航起点至事件流就绪与按钮可点）供核查；
//    SharedWorker 未启用或未命中就绪信号判 unmeasured（2）；任一次握手就绪超 500ms 或建流前冷启超上限判 failed（1）。

import path from "node:path";
import { pathToFileURL } from "node:url";
import { waitForPageCondition } from "../../harness-browser-cdp.mjs";
import { expectedVisibleMarkdownText, makeCheckResult, round1, sleep } from "../probe.mjs";
import {
  DEFAULT_FIXTURES_DIR,
  PLAIN_ANSWER,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  prepareRecording,
  resolveFixturePath,
  runSingleCheckScenarioCli,
  syncMockTurn,
} from "../replay.mjs";

const THREAD_ID = "th-conv-rich";
const DEFAULT_SCROLLER_SELECTOR = '[data-engine="virtual-transcript"][data-keepalive-active="true"] > [role="log"]';
const DEFAULT_NEW_CHAT_SELECTOR = '[data-sidebar-new-session="true"]';
const OUTAGE_DURATIONS_MS = [1500, 6000];
const RELOAD_CYCLES = 5;

export const E19_DEFAULT_LIMITS = Object.freeze({
  "E19.maxFrameSharePct": 10,
  "E19.reloadReadyMs": 500,
  "E19.streamCreateMs": 2000,
});

function extractCurrentTurnAnswerText(turn) {
  if (!turn || !Array.isArray(turn.items)) return "";
  const msg = [...turn.items].reverse().find(it => it?.type === "agentMessage");
  if (!msg) return "";
  if (typeof msg.text === "string") return msg.text;
  if (Array.isArray(msg.content)) {
    return msg.content.map(part => (typeof part === "string" ? part : part?.text || "")).join("");
  }
  return "";
}

async function runSingleOutageCatchupProbe({ cdp, mock, socketCtl, agyPlainRaw, baseHistory, turnSeq, downMs, scrollerSelector }) {
  const turnId = `e19-live-${turnSeq}`;
  const turn = { id: turnId, status: "inProgress", items: [] };
  const targetAnswer = `${PLAIN_ANSWER}${PLAIN_ANSWER}`.slice(0, 2200);
  const prepared = prepareRecording(agyPlainRaw, {
    threadId: THREAD_ID,
    turn,
    historyIds: baseHistory.map(t => t.id),
    text: targetAnswer,
  });
  const expectedFinalText = expectedVisibleMarkdownText(prepared.answer);

  // 启动逐帧正文可见字数采样器
  await cdp.eval(`(() => {
    const scrollerSel = ${JSON.stringify(scrollerSelector)};
    const ids = ${JSON.stringify(prepared.ids)};
    const state = (window.__e19Catchup = {
      running: true,
      samples: [],
      rowGoneAfterReveal: 0,
      hasRevealed: false,
    });
    const readVisibleText = () => {
      const s = document.querySelector(scrollerSel) || window.__ux?.scroller?.();
      if (!s) return { found: false, text: "" };
      let text = "";
      let found = false;
      for (const id of ids) {
        const row = s.querySelector('[data-row-id="' + id + '"]');
        if (row) {
          found = true;
          const md = row.querySelector(".markdown") || row;
          text += window.__ux?.visibleTextString ? window.__ux.visibleTextString(md, row) : (md.textContent || "").replace(/\\s+/g, "");
        }
      }
      return { found, text };
    };
    state.readVisibleText = readVisibleText;
    const tick = () => {
      if (!state.running) return;
      const cur = readVisibleText();
      const len = cur.found ? cur.text.length : -1;
      if (len > 0) state.hasRevealed = true;
      if (state.hasRevealed && len < 0) state.rowGoneAfterReveal += 1;
      state.samples.push([performance.now(), len]);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return 1;
  })()`);

  // 1) 先正常推流直到屏幕已稳定展示 >= 140 字的前缀 A
  let eventIdx = 0;
  while (eventIdx < prepared.events.length - 4) {
    const [, ev] = prepared.events[eventIdx];
    eventIdx += 1;
    prepared.apply(ev);
    syncMockTurn(mock, THREAD_ID, turn, baseHistory);
    mock.pushEvent(ev);
    const serverChars = expectedVisibleMarkdownText(extractCurrentTurnAnswerText(turn)).length;
    if (serverChars >= 220) break;
    await sleep(45);
  }

  await waitForPageCondition(
    cdp,
    `(() => {
      const cur = window.__e19Catchup?.readVisibleText?.();
      return Boolean(cur?.found && cur.text.length >= 120);
    })()`,
    { timeoutMs: 8000, intervalMs: 30 },
  ).catch(() => {});
  // 等待已到达的前缀帧排空稳定，确保补出测量纯度
  await sleep(360);

  const preDownInfo = await cdp.eval(`(() => {
    const cur = window.__e19Catchup?.readVisibleText?.() || { found: false, text: "" };
    return { now: performance.now(), len: cur.found ? cur.text.length : 0 };
  })()`);
  const lenAtDown = preDownInfo.len;
  const tDown = preDownInfo.now;

  // 2) 物理切断所有活动连接并拒收新连接 downMs（1500ms / 6000ms）
  const socketsDropped = socketCtl.disconnectAll();

  // 断线期间服务端继续推进积压增量 B：
  // - 1.5s 短断线：积压 >= 680 字且保留尾部供重连后续推；
  // - 6.0s 长断线：推至包含 turn/completed 在内的完整轮次（还原长断线期间服务端完结 + remote/resync 补齐，
  //   改前产物因清游标后按 completed 快照 1 帧砸出 100% 必红，改后保留前缀并走 1s 平滑补出 <= 10% 必绿）。
  const stopIdx = downMs >= 3000 ? prepared.events.length : prepared.events.length - 2;
  while (eventIdx < stopIdx) {
    const [, ev] = prepared.events[eventIdx];
    eventIdx += 1;
    prepared.apply(ev);
    syncMockTurn(mock, THREAD_ID, turn, baseHistory);
    mock.pushEvent(ev);
    if (downMs < 3000) {
      const serverVisibleLen = expectedVisibleMarkdownText(extractCurrentTurnAnswerText(turn)).length;
      if (serverVisibleLen - lenAtDown >= 680) break;
    }
  }
  const serverTargetAfterOutage = expectedVisibleMarkdownText(extractCurrentTurnAnswerText(turn)).length;

  await sleep(downMs);

  // 3) 恢复连接并触发 online 唤醒事件流即时重连，待新 WS 升级建立后按断线时长走对应补齐链路：
  //    - 1.5s 断线：继续推送下一条含积压 B 的真实录制帧（还原流式续推突刺）；
  //    - 6.0s 断线：下发 remote/resync 触发 reloadThread / /api/read/history 补齐（还原长断线重同步）。
  const nextUpgrade = socketCtl.waitNextUpgrade(3500);
  socketCtl.allowConnections();
  const tUp = await cdp.eval(`(() => {
    window.dispatchEvent(new Event("online"));
    return performance.now();
  })()`);
  await nextUpgrade;
  await sleep(120);

  if (downMs >= 3000) {
    mock.pushEvent({ method: "remote/resync", params: { threadId: THREAD_ID } });
  } else if (eventIdx < prepared.events.length - 1) {
    const [, ev] = prepared.events[eventIdx];
    eventIdx += 1;
    prepared.apply(ev);
    syncMockTurn(mock, THREAD_ID, turn, baseHistory);
    mock.pushEvent(ev);
  } else {
    const lastEv = prepared.events[Math.max(0, eventIdx - 1)]?.[1];
    if (lastEv) mock.pushEvent(lastEv);
  }

  await waitForPageCondition(
    cdp,
    `(() => {
      const cur = window.__e19Catchup?.readVisibleText?.();
      return Boolean(cur?.found && cur.text.length >= ${Math.max(lenAtDown + 50, serverTargetAfterOutage - 4)});
    })()`,
    { timeoutMs: 6500, intervalMs: 25 },
  ).catch(() => {});
  await sleep(180);

  const postCatchupNow = await cdp.eval("performance.now()");

  // 4) 继续推完本轮剩余尾部事件直至 turn/completed，校验最终全文零丢字零重复
  while (eventIdx < prepared.events.length) {
    const [, ev] = prepared.events[eventIdx];
    eventIdx += 1;
    prepared.apply(ev);
    syncMockTurn(mock, THREAD_ID, turn, baseHistory);
    mock.pushEvent(ev);
    await sleep(30);
  }

  await waitForPageCondition(
    cdp,
    `(() => {
      const cur = window.__e19Catchup?.readVisibleText?.();
      return Boolean(cur?.found && cur.text.length >= ${expectedFinalText.length});
    })()`,
    { timeoutMs: 6000, intervalMs: 30 },
  ).catch(() => {});
  await sleep(320);

  const probeOut = await cdp.eval(`(() => {
    const st = window.__e19Catchup;
    if (st) st.running = false;
    const finalCur = st?.readVisibleText?.() || { found: false, text: "" };
    return {
      samples: st?.samples ?? [],
      rowGoneAfterReveal: st?.rowGoneAfterReveal ?? 0,
      finalText: finalCur.text,
    };
  })()`);

  // 分析 [tDown, postCatchupNow] 窗口内的补出逐帧步长、单帧最大占比与回退次数
  const windowSamples = probeOut.samples.filter(([t, n]) => t >= tDown - 4 && t <= postCatchupNow + 4 && n >= 0);
  let backsteps = 0;
  let maxSingleFrameChars = 0;
  let prevLen = lenAtDown;
  let minObservedDuringOutage = lenAtDown;
  let endCatchupLen = lenAtDown;

  for (const [t, n] of windowSamples) {
    if (t <= tUp && n < minObservedDuringOutage) {
      minObservedDuringOutage = n;
    }
    if (n < prevLen) {
      backsteps += 1;
    } else if (t >= tUp - 4 && n > prevLen) {
      const delta = n - prevLen;
      if (delta > maxSingleFrameChars) {
        maxSingleFrameChars = delta;
      }
    }
    prevLen = n;
    if (n > endCatchupLen) endCatchupLen = n;
  }

  // 全程样本一并检查是否存在任何字数倒退
  let totalBacksteps = 0;
  let lastValid = null;
  for (const [, n] of probeOut.samples) {
    if (n < 0) continue;
    if (lastValid !== null && n < lastValid) totalBacksteps += 1;
    lastValid = n;
  }

  const catchupChars = Math.max(0, endCatchupLen - lenAtDown);
  const maxFrameSharePct = catchupChars > 0 ? (round1((maxSingleFrameChars / catchupChars) * 100) ?? 0) : 0;
  const exactTextMatch = probeOut.finalText === expectedFinalText;
  const textDiffChars = exactTextMatch ? 0 : Math.max(1, Math.abs(expectedFinalText.length - probeOut.finalText.length));

  return {
    downMs,
    socketsDropped,
    lenAtDown,
    minObservedDuringOutage,
    catchupChars,
    maxSingleFrameChars,
    maxFrameSharePct,
    backsteps: Math.max(backsteps, totalBacksteps),
    rowGoneAfterReveal: probeOut.rowGoneAfterReveal,
    exactTextMatch,
    textDiffChars,
    finalChars: probeOut.finalText.length,
    expectedChars: expectedFinalText.length,
  };
}

export async function runReconnectCatchupScenario({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, selectorOverride } = {}) {
  const rerunCmd = "npm run experience:check -- --only E19";
  const scrollerSelector = selectorOverride || DEFAULT_SCROLLER_SELECTOR;
  const agyPlainRaw = loadRecording(resolveFixturePath(fixturesDir, "agy-plain"));
  const baseHistory = buildHistory(12);

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile: false,
    desktop: false,
    width: 1440,
    height: 900,
    cpu: 1,
    patchState: base => ({
      transportMode: "remote",
      threads: {
        ...base.threads,
        [THREAD_ID]: {
          ...base.threads[THREAD_ID],
          backend: "antigravity",
          instanceId: "antigravity:local",
        },
      },
    }),
  });

  const sockets = new Set();
  let refuse = false;
  const onConnection = socket => {
    if (refuse) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };

  const { cdp, mock } = app;
  try {
    mock.server.on("connection", onConnection);

    // 重新导航一次以确保当前页面与 SharedWorker 的长连接套接字均纳入 sockets 集合受控切断
    await cdp.navigateAndWaitLoad("about:blank");
    await sleep(160);
    await cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${THREAD_ID}`);
    await waitForPageCondition(
      cdp,
      `(() => {
        const s = window.__ux?.scroller?.();
        return Boolean(s && s.querySelectorAll('[data-index], .message[data-item-id]').length > 2);
      })()`,
      { timeoutMs: 15000 },
    );
    await sleep(450);

    const selectorMatched = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(scrollerSelector)}))`);
    if (!selectorMatched) {
      const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
      return makeCheckResult({
        id: "E19",
        target: "reconnect-catchup",
        device: "电脑",
        errors: pageErrors,
        unmeasuredReasons: [`目标滚动容器选择器未命中：${scrollerSelector}`],
        preconditions: { scrollerSelector, selectorMatched: false },
        rerunCmd,
      });
    }

    const upgradeWaiters = [];
    const onUpgrade = () => {
      while (upgradeWaiters.length > 0) {
        const resolve = upgradeWaiters.shift();
        resolve?.(true);
      }
    };
    mock.server.on("upgrade", onUpgrade);

    const socketCtl = {
      disconnectAll() {
        const count = sockets.size;
        refuse = true;
        for (const s of [...sockets]) {
          try {
            s.destroy();
          } catch {}
        }
        sockets.clear();
        try {
          mock.server.closeAllConnections?.();
        } catch {}
        return count;
      },
      allowConnections() {
        refuse = false;
      },
      waitNextUpgrade(timeoutMs = 3500) {
        return new Promise(resolve => {
          const timer = setTimeout(() => {
            const idx = upgradeWaiters.indexOf(done);
            if (idx >= 0) upgradeWaiters.splice(idx, 1);
            resolve(false);
          }, timeoutMs);
          const done = ok => {
            clearTimeout(timer);
            resolve(ok);
          };
          upgradeWaiters.push(done);
        });
      },
    };

    const runs = [];
    try {
      for (let idx = 0; idx < OUTAGE_DURATIONS_MS.length; idx += 1) {
        const freshHistory = buildHistory(12, { prefix: `e19h${idx + 1}` });
        if (idx > 0) {
          const curState = mock.getState();
          mock.setState({
            threads: {
              ...curState.threads,
              [THREAD_ID]: { ...curState.threads[THREAD_ID], status: { type: "idle" } },
            },
            historyByThread: {
              ...curState.historyByThread,
              [THREAD_ID]: freshHistory,
            },
          });
          await cdp.navigateAndWaitLoad("about:blank");
          await sleep(160);
          await cdp.navigateAndWaitLoad(`${mock.baseUrl}/#thread=${THREAD_ID}`);
          await waitForPageCondition(
            cdp,
            `(() => {
              const s = window.__ux?.scroller?.();
              return Boolean(s && s.querySelectorAll('[data-index], .message[data-item-id]').length > 2);
            })()`,
            { timeoutMs: 15000 },
          );
          await sleep(450);
        }
        const runResult = await runSingleOutageCatchupProbe({
          cdp,
          mock,
          socketCtl,
          agyPlainRaw,
          baseHistory: idx === 0 ? baseHistory : freshHistory,
          turnSeq: idx + 1,
          downMs: OUTAGE_DURATIONS_MS[idx],
          scrollerSelector,
        });
        runs.push(runResult);
      }
    } finally {
      mock.server.off("upgrade", onUpgrade);
    }

    const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
    const reasons = [];
    for (const r of runs) {
      if (r.socketsDropped < 1) {
        reasons.push(`断线 ${r.downMs}ms 子场景未捕获到活动连接断开（socketsDropped=${r.socketsDropped}）`);
      }
      if (r.lenAtDown < 50) {
        reasons.push(`断线 ${r.downMs}ms 前已渲染前缀不足 50 字（lenAtDown=${r.lenAtDown}）`);
      }
      if (r.catchupChars < 50) {
        reasons.push(`断线 ${r.downMs}ms 恢复后补出总字数不足 50 字（catchupChars=${r.catchupChars}）`);
      }
    }

    const limMaxSharePct = limits["E19.maxFrameSharePct"] ?? E19_DEFAULT_LIMITS["E19.maxFrameSharePct"];
    const worstSharePct = round1(Math.max(...runs.map(r => r.maxFrameSharePct))) ?? 0;
    const totalBacksteps = runs.reduce((acc, r) => acc + r.backsteps + r.rowGoneAfterReveal, 0);
    const totalTextDiffChars = runs.reduce((acc, r) => acc + r.textDiffChars, 0);
    const allExactMatch = runs.every(r => r.exactTextMatch);

    const passed = reasons.length === 0 && worstSharePct <= limMaxSharePct && totalBacksteps === 0 && allExactMatch && totalTextDiffChars === 0;

    const r15 = runs[0];
    const r60 = runs[1];
    return makeCheckResult({
      id: "E19",
      target: "reconnect-catchup",
      device: "电脑",
      passed,
      errors: pageErrors,
      unmeasuredReasons: reasons,
      preconditions: {
        scrollerSelector,
        runs: runs.map(r => ({
          downMs: r.downMs,
          socketsDropped: r.socketsDropped,
          lenAtDown: r.lenAtDown,
          catchupChars: r.catchupChars,
        })),
      },
      value: {
        maxFrameSharePct: worstSharePct,
        share1500Pct: r15?.maxFrameSharePct ?? null,
        share6000Pct: r60?.maxFrameSharePct ?? null,
        catchup1500Chars: r15?.catchupChars ?? 0,
        catchup6000Chars: r60?.catchupChars ?? 0,
        backsteps: totalBacksteps,
        textDiffChars: totalTextDiffChars,
      },
      limit: {
        maxFrameSharePct: limMaxSharePct,
        backsteps: 0,
        textDiffChars: 0,
      },
      summary:
        `1.5s 补出 ${r15?.catchupChars ?? 0} 字单帧峰值 ${r15?.maxFrameSharePct ?? 0}%、` +
        `6s 补出 ${r60?.catchupChars ?? 0} 字单帧峰值 ${r60?.maxFrameSharePct ?? 0}%（上限 ≤${limMaxSharePct}%），` +
        `回退 ${totalBacksteps} 次，全文误差 ${totalTextDiffChars} 字`,
      rerunCmd,
    });
  } finally {
    refuse = false;
    mock.server.off("connection", onConnection);
    await app.close();
  }
}

function buildReloadStreamReadyProbeSource(newChatSelector) {
  return `(() => {
    const freezeWorker = (() => {
      try {
        return sessionStorage.getItem("__e19_freeze_worker") === "1";
      } catch {
        return false;
      }
    })();
    const state = (window.__e19ReloadProbe = {
      hasSharedWorkerGlobal: typeof window.SharedWorker === "function",
      sharedWorkerInstances: 0,
      freezeWorker,
      streamCreateAtMs: null,
      streamReadyAtMs: null,
      streamReadyVia: null,
      buttonClickableAtMs: null,
      reloadReadyMs: null,
      totalReloadReadyMs: null,
    });
    const checkReady = () => {
      if (state.buttonClickableAtMs === null) {
        const btn = document.querySelector(${JSON.stringify(newChatSelector)});
        if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
          const rect = btn.getBoundingClientRect();
          const st = getComputedStyle(btn);
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            st.display !== "none" &&
            st.visibility !== "hidden" &&
            st.pointerEvents !== "none"
          ) {
            state.buttonClickableAtMs = performance.now();
          }
        }
      }
      if (state.reloadReadyMs === null && state.streamCreateAtMs !== null && state.streamReadyAtMs !== null && state.buttonClickableAtMs !== null) {
        const readyAtMs = Math.max(state.streamReadyAtMs, state.buttonClickableAtMs);
        state.totalReloadReadyMs = Math.max(0, Math.round(readyAtMs));
        state.reloadReadyMs = Math.max(0, Math.round(readyAtMs - state.streamCreateAtMs));
        return;
      }
      requestAnimationFrame(checkReady);
    };
    const markStreamReady = via => {
      if (state.streamReadyAtMs === null) {
        state.streamReadyAtMs = performance.now();
        state.streamReadyVia = via;
      }
    };
    if (typeof window.SharedWorker === "function") {
      const NativeSharedWorker = window.SharedWorker;
      window.SharedWorker = new Proxy(NativeSharedWorker, {
        construct(Target, args, newTarget) {
          state.sharedWorkerInstances += 1;
          if (state.streamCreateAtMs === null) {
            state.streamCreateAtMs = performance.now();
          }
          if (freezeWorker) {
            // OPT-045 WebView2 刷新边界复现：模拟刷新后挂载到濒死静默旧 SharedWorker（无 ready/pong 应答），
            // 验证 events-client.js 快速探活并在 <= 500ms 内安全降级直连 WS（改前会硬等 10000ms）。
            const silentPort = {
              onmessage: null,
              onmessageerror: null,
              start() {},
              close() {},
              postMessage() {},
              addEventListener() {},
              removeEventListener() {},
            };
            return { port: silentPort, onerror: null };
          }
          const instance = Reflect.construct(Target, args, newTarget);
          try {
            instance.port.addEventListener("message", ev => {
              // channels.js 内部验证并消费服务端 remote/streamReady 后置 hasContinuousCursor=true，
              // 再经 events-worker.js 广播 { type: "open", continuous: true }；同步兼容直接事件转发形态。
              if (ev?.data?.type === "open" && ev?.data?.continuous === true) {
                markStreamReady("shared-worker-streamReady");
              } else if (ev?.data?.type === "event" && typeof ev.data.data === "string" && ev.data.data.includes('"remote/streamReady"')) {
                markStreamReady("shared-worker-event");
              }
            });
          } catch {}
          return instance;
        },
      });
    }
    if (typeof window.WebSocket === "function") {
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = new Proxy(NativeWebSocket, {
        construct(Target, args, newTarget) {
          if (state.streamCreateAtMs === null) {
            state.streamCreateAtMs = performance.now();
          }
          const ws = Reflect.construct(Target, args, newTarget);
          try {
            ws.addEventListener("message", ev => {
              if (typeof ev?.data === "string" && ev.data.includes('"remote/streamReady"')) {
                markStreamReady("direct-ws");
              }
            });
          } catch {}
          return ws;
        },
      });
    }
    requestAnimationFrame(checkReady);
  })();\n`;
}

export async function runReloadStreamReadyScenario({ assetRoot, limits = {}, selectorOverride } = {}) {
  const rerunCmd = "npm run experience:check -- --only E19";
  const newChatSelector = selectorOverride || DEFAULT_NEW_CHAT_SELECTOR;
  const baseHistory = buildHistory(8);

  const app = await openWorkspaceApp({
    assetRoot,
    history: { [THREAD_ID]: baseHistory },
    startThread: THREAD_ID,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 900,
    cpu: 1,
  });

  let probeScriptId = null;
  try {
    const { cdp } = app;
    const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildReloadStreamReadyProbeSource(newChatSelector),
    });
    probeScriptId = added?.identifier ?? null;

    // 连续执行 5 次真实 SharedWorker 刷新 + 第 6 次 WebView2 濒死静默旧 Worker 快速降级边界校验（不顶替第 5 次真实刷新）
    const totalCycles = RELOAD_CYCLES + 1;
    const reloadSamples = [];
    for (let cycle = 1; cycle <= totalCycles; cycle += 1) {
      const simulateFrozenWorker = cycle === totalCycles;
      await cdp
        .eval(
          `(() => {
            window.__e19StaleDoc = true;
            try {
              if (${JSON.stringify(simulateFrozenWorker)}) sessionStorage.setItem("__e19_freeze_worker", "1");
              else sessionStorage.removeItem("__e19_freeze_worker");
            } catch {}
            return 1;
          })()`,
        )
        .catch(() => {});
      const loadDone = new Promise(resolve => {
        const timer = setTimeout(() => {
          off();
          resolve(false);
        }, 10000);
        const off = cdp.on("Page.loadEventFired", () => {
          clearTimeout(timer);
          off();
          resolve(true);
        });
      });
      await cdp.send("Page.reload", { ignoreCache: false });
      await loadDone;
      await waitForPageCondition(cdp, `Boolean(!window.__e19StaleDoc && window.__e19ReloadProbe && window.__e19ReloadProbe.reloadReadyMs !== null)`, {
        timeoutMs: 12000,
        intervalMs: 20,
      }).catch(() => {});

      const snap = await cdp.eval(`(() => {
        const p = window.__e19StaleDoc ? null : window.__e19ReloadProbe;
        return p
          ? {
              hasSharedWorkerGlobal: Boolean(p.hasSharedWorkerGlobal),
              sharedWorkerInstances: p.sharedWorkerInstances ?? 0,
              freezeWorker: Boolean(p.freezeWorker),
              streamCreateAtMs: p.streamCreateAtMs !== null ? Math.round(p.streamCreateAtMs) : null,
              streamReadyAtMs: p.streamReadyAtMs !== null ? Math.round(p.streamReadyAtMs) : null,
              streamReadyVia: p.streamReadyVia ?? null,
              buttonClickableAtMs: p.buttonClickableAtMs !== null ? Math.round(p.buttonClickableAtMs) : null,
              reloadReadyMs: p.reloadReadyMs,
              totalReloadReadyMs: p.totalReloadReadyMs,
            }
          : null;
      })()`);
      reloadSamples.push({ cycle, ...(snap || {}) });
      await sleep(80);
    }

    const pageErrors = await cdp.eval("window.__ux?.errors ?? []");
    const reasons = [];

    if (!reloadSamples.length || reloadSamples.some(s => !s.hasSharedWorkerGlobal || (s.sharedWorkerInstances ?? 0) < 1)) {
      reasons.push("页面上下文未启用或未触发 SharedWorker 实例连接");
    }
    const missingStreamCreate = reloadSamples.filter(s => typeof s.streamCreateAtMs !== "number");
    if (missingStreamCreate.length > 0) {
      reasons.push(`${missingStreamCreate.length}/${totalCycles} 次刷新未捕获到 SharedWorker/WebSocket 建流起点`);
    }
    const missingStreamReady = reloadSamples.filter(s => typeof s.streamReadyAtMs !== "number");
    if (missingStreamReady.length > 0) {
      reasons.push(`${missingStreamReady.length}/${totalCycles} 次刷新未捕获到 remote/streamReady 就绪信号`);
    }
    const missingButton = reloadSamples.filter(s => typeof s.buttonClickableAtMs !== "number");
    if (missingButton.length > 0) {
      reasons.push(`${missingButton.length}/${totalCycles} 次刷新未命中可点击的新建会话按钮（${newChatSelector}）`);
    }

    const validStreamCreateTimes = reloadSamples.map(s => s.streamCreateAtMs).filter(v => typeof v === "number" && Number.isFinite(v));
    const maxStreamCreateMs = validStreamCreateTimes.length === totalCycles ? Math.max(...validStreamCreateTimes) : null;
    const validReadyTimes = reloadSamples.map(s => s.reloadReadyMs).filter(v => typeof v === "number" && Number.isFinite(v));
    const maxReloadReadyMs = validReadyTimes.length === totalCycles ? Math.max(...validReadyTimes) : null;
    const validTotalReadyTimes = reloadSamples.map(s => s.totalReloadReadyMs).filter(v => typeof v === "number" && Number.isFinite(v));
    const maxTotalReloadReadyMs = validTotalReadyTimes.length === totalCycles ? Math.max(...validTotalReadyTimes) : null;
    const limReloadReadyMs = limits["E19.reloadReadyMs"] ?? E19_DEFAULT_LIMITS["E19.reloadReadyMs"];
    const limStreamCreateMs = limits["E19.streamCreateMs"] ?? E19_DEFAULT_LIMITS["E19.streamCreateMs"];

    const passed =
      reasons.length === 0 &&
      maxReloadReadyMs !== null &&
      maxReloadReadyMs <= limReloadReadyMs &&
      maxStreamCreateMs !== null &&
      maxStreamCreateMs <= limStreamCreateMs;

    return makeCheckResult({
      id: "E19",
      target: "reload-stream-ready",
      device: "电脑",
      passed,
      errors: pageErrors,
      unmeasuredReasons: reasons,
      preconditions: {
        newChatSelector,
        reloadCycles: RELOAD_CYCLES,
        frozenWorkerCycle: totalCycles,
        samples: reloadSamples,
      },
      value: {
        reloadReadyMs: maxReloadReadyMs,
        perReloadMs: validReadyTimes,
        streamCreateMs: maxStreamCreateMs,
        perStreamCreateMs: validStreamCreateTimes,
        totalReloadReadyMs: maxTotalReloadReadyMs,
        perTotalReloadReadyMs: validTotalReadyTimes,
      },
      limit: {
        reloadReadyMs: limReloadReadyMs,
        streamCreateMs: limStreamCreateMs,
      },
      summary:
        `连续 ${RELOAD_CYCLES} 次真实刷新 + 1 次僵死降级建流后握手耗时 [${validReadyTimes.join(", ")}]ms（最慢 ${maxReloadReadyMs ?? "未测到"}ms，上限 ≤${limReloadReadyMs}ms），` +
        `建流前冷启最慢 ${maxStreamCreateMs ?? "未测到"}ms（上限 ≤${limStreamCreateMs}ms），端到端最慢 ${maxTotalReloadReadyMs ?? "未测到"}ms`,
      rerunCmd,
    });
  } finally {
    if (probeScriptId) {
      await app.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: probeScriptId }).catch(() => {});
    }
    await app.close();
  }
}

export async function runE19({ assetRoot, fixturesDir = DEFAULT_FIXTURES_DIR, limits = {}, forceUnmeasured = false, selectorOverride } = {}) {
  const rerunCmd = "npm run experience:check -- --only E19";
  if (forceUnmeasured) {
    return [
      makeCheckResult({
        id: "E19",
        target: "reconnect-catchup",
        device: "电脑",
        unmeasuredReasons: ["forceUnmeasured=true 破坏性自检注入"],
        preconditions: { forceUnmeasured: true },
        rerunCmd,
      }),
      makeCheckResult({
        id: "E19",
        target: "reload-stream-ready",
        device: "电脑",
        unmeasuredReasons: ["forceUnmeasured=true 破坏性自检注入"],
        preconditions: { forceUnmeasured: true },
        rerunCmd,
      }),
    ];
  }

  const reconnectResult = await runReconnectCatchupScenario({
    assetRoot,
    fixturesDir,
    limits,
    selectorOverride,
  });
  const reloadResult = await runReloadStreamReadyScenario({
    assetRoot,
    limits,
    selectorOverride,
  });
  return [reconnectResult, reloadResult];
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSingleCheckScenarioCli(args => runE19({ assetRoot: args.assets, fixturesDir: args.fixtures, forceUnmeasured: args.has("force-unmeasured") }));
}
