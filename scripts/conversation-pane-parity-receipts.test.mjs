// 主/侧对等矩阵真实浏览器回归测试：5 类回执主侧逐类比对（M4-10C）。
import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { CLAUDE_PARITY_ID, CLAUDE_SUBAGENT_ID, CODEX_PARITY_ID, MATRIX_TARGETS, runParitySuite } from "./conversation-pane-parity-helpers.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { flushMicrotasks, localPage } from "./harness-ui-state/fixtures.mjs";

runParitySuite(
  "主/侧对等矩阵（5 类回执主侧比对）：M4-10C（PC/手机双宽度）",
  async (t, { cdp: defaultCdp, mock: defaultMock, h: defaultH, openIsolatedSession, shouldRun }) => {
    // =========================================================================
    // [M4-10C] 5 类回执逐类比对：主侧结果一致（PC 1280×860 与手机 390×844 各跑主/侧一遍）
    // =========================================================================
    if (shouldRun("Suite10") || shouldRun("Suite10C"))
      await t.test("[M4-10C] 5 类回执逐类比对：主侧结果一致（PC 与手机各跑主/侧）", async () => {
        const viewportPairs = [
          { label: "PC(1280×860)", main: MATRIX_TARGETS[0], side: MATRIX_TARGETS[1] },
          { label: "手机(390×844)", main: MATRIX_TARGETS[2], side: MATRIX_TARGETS[3] },
        ];

        async function runFiveReceiptsOnTarget(target, { cdp, mock, h }) {
          const outcome = {};

          // 1) queue_completed (pauseQueued -> 更新为已暂停且触发权威重读)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            entry.queueEpoch = "ep-r1";
            entry.queueRevision = 1;
            entry.queuedMessages = [{ id: "q-rcpt-1", text: "待暂停排队项", paused: false, manualPaused: false, submission: { status: "queued" } }];
            entry.queuedEdits = [];
            await h.bootPage(target, { bringToFront: false });
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("待暂停排队项")`,
            );
            const updatedQueue = [{ id: "q-rcpt-1", text: "待暂停排队项", paused: true, manualPaused: true, submission: { status: "queued" } }];
            entry.queueRevision = 2;
            entry.queuedMessages = updatedQueue;
            const readBefore = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length;
            const readLogStart = mock.apiLog.length;
            mock.state.onReceipt = requestId =>
              requestId === "r-q-ok"
                ? {
                    status: 200,
                    body: {
                      id: requestId,
                      requestId,
                      state: "completed",
                      result: {
                        ok: true,
                        threadId: CODEX_PARITY_ID,
                        messageId: "q-rcpt-1",
                        queueEpoch: "ep-r1",
                        queueRevision: 2,
                        queuedMessages: updatedQueue,
                        queuedEdits: [],
                      },
                    },
                  }
                : null;
            await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "r-q-ok", action: "pauseQueued",
            payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, messageId: "q-rcpt-1" },
            deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
            await mock.waitForApi(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID, {
              timeoutMs: 4000,
              fromIndex: readLogStart,
              label: "queue_completed /api/read/queue",
            });
            await h.waitFor(`(async () => {
          const [reg, rr, storeMod, cap, st] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/receipt-registry.js"),
            import("/features/conversation/live-store.js"),
            import("/features/session/capabilities.js"),
            import("/core/state.js"),
          ]);
          const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return Boolean(
            area
            && (area.querySelector('button[aria-label="重试此队列消息"], button[aria-label="恢复此排队消息"]') || /(重试|恢复)/.test(area.textContent || ""))
            && !rr.receiptById("r-q-ok")
            && pane?.state?.thread?.queuedMessages?.[0]?.paused === true
            && live?.thread?.queuedMessages?.[0]?.paused === true
            && pane?.state?.queueSnapshotVersion?.queueRevision === 2
          );
        })()`);
            const readDelta = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readBefore;
            const snap = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const rr = await import("/features/conversation/receipt-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
          const hasResumeControl = Boolean(area?.querySelector('button[aria-label="重试此队列消息"], button[aria-label="恢复此排队消息"]'));
          return {
            pendingCleared: !rr.receiptById("r-q-ok"),
            hasResumeControl,
            panePaused: pane?.state?.thread?.queuedMessages?.[0]?.paused === true,
            livePaused: live?.thread?.queuedMessages?.[0]?.paused === true,
            queueRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null
          };
        })()`);
            outcome.queue_completed = { ...snap, reloadedQueue: readDelta >= 1 };
          }

          // 2) queue_failed (pauseQueued 失败 -> 清理回执并刷新权威队列)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            entry.queueEpoch = "ep-r2";
            entry.queueRevision = 1;
            entry.queuedMessages = [{ id: "q-rcpt-fail", text: "即将失败清空项", paused: false, submission: { status: "queued" } }];
            entry.queuedEdits = [];
            await h.bootPage(target, { bringToFront: false });
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("即将失败清空项")`,
            );
            entry.queueRevision = 2;
            entry.queuedMessages = [];
            const readBefore = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length;
            const readLogStart = mock.apiLog.length;
            mock.state.onReceipt = requestId =>
              requestId === "r-q-fail"
                ? {
                    status: 200,
                    body: { id: requestId, requestId, state: "failed", result: { ok: false, code: 409, message: "队列项状态冲突" } },
                  }
                : null;
            await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "r-q-fail", action: "pauseQueued",
            payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, messageId: "q-rcpt-fail" },
            deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
            await mock.waitForApi(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID, {
              timeoutMs: 4000,
              fromIndex: readLogStart,
              label: "queue_failed /api/read/queue",
            });
            await h.waitFor(`(async () => {
          const [reg, rr, storeMod, cap, st] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/receipt-registry.js"),
            import("/features/conversation/live-store.js"),
            import("/features/session/capabilities.js"),
            import("/core/state.js"),
          ]);
          const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return Boolean(
            (!area || area.hidden === true || !(area.textContent || "").includes("即将失败清空项"))
            && !rr.receiptById("r-q-fail")
            && (pane?.state?.thread?.queuedMessages || []).length === 0
            && (live?.thread?.queuedMessages || []).length === 0
            && pane?.state?.queueSnapshotVersion?.queueRevision === 2
          );
        })()`);
            const readDelta = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readBefore;
            const snap = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const rr = await import("/features/conversation/receipt-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          const area = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)});
          return {
            pendingCleared: !rr.receiptById("r-q-fail"),
            areaHidden: area ? area.hidden === true : true,
            paneCount: (pane?.state?.thread?.queuedMessages || []).length,
            liveCount: (live?.thread?.queuedMessages || []).length,
            queueRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null
          };
        })()`);
            outcome.queue_failed = { ...snap, reloadedQueue: readDelta >= 1 };
          }

          // 3) send_settled (send 回执完成 -> 确认展示并刷新线程显示真实消息且不重复)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            await h.bootPage(target, { bringToFront: false });
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            const readThreadBefore = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length;
            const readLogStart = mock.apiLog.length;
            entry.turns.push({
              id: "turn-m4-settled",
              status: "completed",
              items: [
                {
                  id: "u-m4-settled",
                  type: "userMessage",
                  clientId: "cid-m4-settled",
                  clientUserMessageId: "cid-m4-settled",
                  content: [{ type: "text", text: "回执确认发送正文" }],
                },
              ],
            });
            mock.state.onReceipt = requestId =>
              requestId === "r-send-ok"
                ? {
                    status: 200,
                    body: {
                      id: requestId,
                      requestId,
                      state: "completed",
                      result: {
                        ok: true,
                        threadId: CODEX_PARITY_ID,
                        turnId: "turn-m4-settled",
                        clientUserMessageId: "cid-m4-settled",
                        deliveryState: "accepted",
                      },
                    },
                  }
                : null;
            await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "r-send-ok", action: "send",
            payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, prompt: "回执确认发送正文", clientUserMessageId: "cid-m4-settled" },
            deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
            await mock.waitForApi(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID, {
              timeoutMs: 4000,
              fromIndex: readLogStart,
              label: "send_settled /api/read/thread",
            });
            await h.waitFor(`(async () => {
          const [reg, rr] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/receipt-registry.js"),
          ]);
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const msgText = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          return Boolean(
            msgText.includes("回执确认发送正文")
            && !rr.receiptById("r-send-ok")
            && pane
            && !pane.hasInFlightRead?.()
            && pane.state?.turns?.has("turn-m4-settled")
          );
        })()`);
            const readThreadDelta = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length - readThreadBefore;
            const snap = await cdp.eval(`(async () => {
          const rr = await import("/features/conversation/receipt-registry.js");
          const text = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          const occurrences = text.split("回执确认发送正文").length - 1;
          return { pendingCleared: !rr.receiptById("r-send-ok"), occurrences };
        })()`);
            outcome.send_settled = { ...snap, reloadedThread: readThreadDelta >= 1 };
          }

          // 4) steer_404_confirmed (Claude 引导回执 404 -> 读 queue + history 核对确认，更新队列与 liveStore)
          {
            mock.resetThreads();
            // 手机关联整页按产品规则仅允许 Claude 子代理（canSelectRelatedView 对 side 限制 Codex），与 P0-1 保持一致
            const claudeTid = target.mode === "mobile-side" ? CLAUDE_SUBAGENT_ID : CLAUDE_PARITY_ID;
            const claudeEntry = mock.state.threads.get(claudeTid);
            claudeEntry.capabilities = { ...(claudeEntry.capabilities || {}), queue: true, remoteQueue: true };
            claudeEntry.queueEpoch = "ep-cl-404";
            claudeEntry.queueRevision = 1;
            claudeEntry.queuedMessages = [
              { id: "q-cl-steer", text: "待引导的Claude消息", submission: { status: "queued" } },
              { id: "q-cl-rest", text: "剩余Claude排队", submission: { status: "queued" } },
            ];
            claudeEntry.queuedEdits = [];
            await h.bootPage(target, { bringToFront: false });
            const rootSel = await h.openThreadInTarget(target, claudeTid, "Claude 初始回复");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("待引导的Claude消息")`,
            );
            // 模拟服务端已完成引导：队列移除 q-cl-steer，历史已接收 clientId = q-cl-steer
            claudeEntry.queueRevision = 2;
            claudeEntry.queuedMessages = [{ id: "q-cl-rest", text: "剩余Claude排队", submission: { status: "queued" } }];
            claudeEntry.turns.push({
              id: "cl-turn-steered",
              status: "completed",
              items: [
                {
                  id: "cl-u-steered",
                  type: "userMessage",
                  clientId: "q-cl-steer",
                  content: [{ type: "text", text: "待引导的Claude消息" }],
                },
              ],
            });
            mock.state.onReceipt = requestId => (requestId === "r-steer-404" ? { status: 404, body: { ok: false, message: "receipt not found" } } : null);
            const steerQueueReadBefore = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === claudeTid).length;
            const steerHistoryReadBefore = mock.apiLog.filter(x => x.path === "/api/read/history" && x.body?.threadId === claudeTid).length;
            const steerLogStart = mock.apiLog.length;
            await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "r-steer-404", action: "steerQueued",
            payload: { threadId: ${JSON.stringify(claudeTid)}, messageId: "q-cl-steer" },
            deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
            await Promise.all([
              mock.waitForApi(x => x.path === "/api/read/queue" && x.body?.threadId === claudeTid, {
                timeoutMs: 4000,
                fromIndex: steerLogStart,
                label: "steer_404 /api/read/queue",
              }),
              mock.waitForApi(x => x.path === "/api/read/history" && x.body?.threadId === claudeTid, {
                timeoutMs: 4000,
                fromIndex: steerLogStart,
                label: "steer_404 /api/read/history",
              }),
            ]);
            await h.waitFor(`(async () => {
          const [reg, rr] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/receipt-registry.js"),
          ]);
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(claudeTid)})
            : reg.getMainConversationPane();
          const txt = document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "";
          const msgTxt = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          return Boolean(
            !txt.includes("待引导的Claude消息")
            && txt.includes("剩余Claude排队")
            && msgTxt.includes("待引导的Claude消息")
            && !rr.receiptById("r-steer-404")
            && pane
            && !pane.hasInFlightRead?.()
            && pane.state?.queueSnapshotVersion?.queueRevision === 2
          );
        })()`);
            const checkedQueue = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === claudeTid).length > steerQueueReadBefore;
            const checkedHistory = mock.apiLog.filter(x => x.path === "/api/read/history" && x.body?.threadId === claudeTid).length > steerHistoryReadBefore;
            const snap = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const rr = await import("/features/conversation/receipt-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(claudeTid)})
            : reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(claudeTid)});
          const msgTxt = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          return {
            pendingCleared: !rr.receiptById("r-steer-404"),
            paneQueueIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
            liveQueueIds: (live?.thread?.queuedMessages || []).map(m => m.id),
            queueRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null,
            hasSteeredMessageInBody: msgTxt.includes("待引导的Claude消息")
          };
        })()`);
            outcome.steer_404_confirmed = { ...snap, checkedQueue, checkedHistory };
          }

          // 5) send_404_confirmed (send 回执 404 -> /api/read/sendState 确认已送达 -> 展示并刷新线程)
          {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            await h.bootPage(target, { bringToFront: false });
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            const readThreadBefore = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length;
            const readLogStart = mock.apiLog.length;
            entry.turns.push({
              id: "turn-m4-404",
              status: "completed",
              items: [
                {
                  id: "u-m4-404",
                  type: "userMessage",
                  clientId: "cid-m4-404",
                  clientUserMessageId: "cid-m4-404",
                  content: [{ type: "text", text: "404补认送达正文" }],
                },
              ],
            });
            mock.state.onReceipt = requestId => (requestId === "r-send-404" ? { status: 404, body: { ok: false, message: "receipt not found" } } : null);
            mock.state.onReadSendState = body =>
              body.threadId === CODEX_PARITY_ID && body.clientUserMessageId === "cid-m4-404"
                ? {
                    status: 200,
                    body: {
                      ok: true,
                      threadId: CODEX_PARITY_ID,
                      clientUserMessageId: "cid-m4-404",
                      confirmed: true,
                      deliveryState: "accepted",
                      turnId: "turn-m4-404",
                    },
                  }
                : null;
            await cdp.eval(`(async () => {
          const st = await import("/core/state.js");
          const cap = await import("/features/session/capabilities.js");
          const store = await import("/features/conversation/pending-store.js");
          const pendingMod = await import("/features/conversation/pending.js");
          const record = {
            id: "r-send-404", action: "send",
            payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, prompt: "404补认送达正文", clientUserMessageId: "cid-m4-404" },
            deviceId: st.session.device.id, operationScope: cap.privateInputScope(st.session), time: Date.now()
          };
          store.savePending(record);
          await pendingMod.resolvePending(record);
        })()`);
            await Promise.all([
              mock.waitForApi(x => x.path === "/api/read/sendState" && x.body?.clientUserMessageId === "cid-m4-404", {
                timeoutMs: 4000,
                fromIndex: readLogStart,
                label: "send_404 /api/read/sendState",
              }),
              mock.waitForApi(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID, {
                timeoutMs: 4000,
                fromIndex: readLogStart,
                label: "send_404 /api/read/thread",
              }),
            ]);
            await h.waitFor(`(async () => {
          const [reg, rr] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/receipt-registry.js"),
          ]);
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const msgText = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          return Boolean(
            msgText.includes("404补认送达正文")
            && !rr.receiptById("r-send-404")
            && pane
            && !pane.hasInFlightRead?.()
            && pane.state?.turns?.has("turn-m4-404")
          );
        })()`);
            const readThreadDelta = mock.apiLog.filter(x => x.path === "/api/read/thread" && x.body?.threadId === CODEX_PARITY_ID).length - readThreadBefore;
            const sendStateCalled = mock.apiLog.some(x => x.path === "/api/read/sendState" && x.body?.clientUserMessageId === "cid-m4-404");
            const snap = await cdp.eval(`(async () => {
          const rr = await import("/features/conversation/receipt-registry.js");
          const text = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          const occurrences = text.split("404补认送达正文").length - 1;
          return { pendingCleared: !rr.receiptById("r-send-404"), occurrences };
        })()`);
            outcome.send_404_confirmed = { ...snap, sendStateCalled, reloadedThread: readThreadDelta >= 1 };
          }

          assert.equal(cdp.exceptions.length, 0, `[${target.label}][M4-10C] 5 类回执执行不得有异常：${cdp.exceptions.join(" | ")}`);
          return outcome;
        }

        // 同一共享浏览器进程内用 2 个完全隔离的 BrowserContext + 独立 mock 并行执行 PC 与手机两组回执比对
        const mobileSession = await openIsolatedSession();
        let pairResults;
        try {
          pairResults = await Promise.all([
            (async () => {
              const pair = viewportPairs[0];
              const session = { cdp: defaultCdp, mock: defaultMock, h: defaultH };
              const mainOutcome = await runFiveReceiptsOnTarget(pair.main, session);
              const sideOutcome = await runFiveReceiptsOnTarget(pair.side, session);
              return { pair, mainOutcome, sideOutcome };
            })(),
            (async () => {
              const pair = viewportPairs[1];
              const mainOutcome = await runFiveReceiptsOnTarget(pair.main, mobileSession);
              const sideOutcome = await runFiveReceiptsOnTarget(pair.side, mobileSession);
              return { pair, mainOutcome, sideOutcome };
            })(),
          ]);
        } finally {
          await mobileSession.close();
        }

        for (const { pair, mainOutcome, sideOutcome } of pairResults) {
          // 先断言每类回执的预期结果，再逐类做主/侧严格等价断言
          assert.deepEqual(
            mainOutcome.queue_completed,
            {
              pendingCleared: true,
              hasResumeControl: true,
              panePaused: true,
              livePaused: true,
              queueRev: 2,
              reloadedQueue: true,
            },
            `[${pair.label}][M4-10C] 主面板 queue_completed 结果不符`,
          );
          assert.deepEqual(sideOutcome.queue_completed, mainOutcome.queue_completed, `[${pair.label}][M4-10C] queue_completed 主侧结果必须完全一致`);

          assert.deepEqual(
            mainOutcome.queue_failed,
            {
              pendingCleared: true,
              areaHidden: true,
              paneCount: 0,
              liveCount: 0,
              queueRev: 2,
              reloadedQueue: true,
            },
            `[${pair.label}][M4-10C] 主面板 queue_failed 结果不符`,
          );
          assert.deepEqual(sideOutcome.queue_failed, mainOutcome.queue_failed, `[${pair.label}][M4-10C] queue_failed 主侧结果必须完全一致`);

          assert.deepEqual(
            mainOutcome.send_settled,
            {
              pendingCleared: true,
              occurrences: 1,
              reloadedThread: true,
            },
            `[${pair.label}][M4-10C] 主面板 send_settled 结果不符`,
          );
          assert.deepEqual(sideOutcome.send_settled, mainOutcome.send_settled, `[${pair.label}][M4-10C] send_settled 主侧结果必须完全一致`);

          assert.deepEqual(
            mainOutcome.steer_404_confirmed,
            {
              pendingCleared: true,
              paneQueueIds: ["q-cl-rest"],
              liveQueueIds: ["q-cl-rest"],
              queueRev: 2,
              hasSteeredMessageInBody: true,
              checkedQueue: true,
              checkedHistory: true,
            },
            `[${pair.label}][M4-10C] 主面板 steer_404_confirmed 结果不符`,
          );
          assert.deepEqual(
            sideOutcome.steer_404_confirmed,
            mainOutcome.steer_404_confirmed,
            `[${pair.label}][M4-10C] steer_404_confirmed 主侧结果必须完全一致`,
          );

          assert.deepEqual(
            mainOutcome.send_404_confirmed,
            {
              pendingCleared: true,
              occurrences: 1,
              sendStateCalled: true,
              reloadedThread: true,
            },
            `[${pair.label}][M4-10C] 主面板 send_404_confirmed 结果不符`,
          );
          assert.deepEqual(sideOutcome.send_404_confirmed, mainOutcome.send_404_confirmed, `[${pair.label}][M4-10C] send_404_confirmed 主侧结果必须完全一致`);
        }
      });
  },
);

test("[ARCH-R45 单元测试] conversation-pane.js::applyQueueReceiptSettlement 表驱动覆盖回执收口参数分支", async () => {
  const browser = localPage({ innerWidth: 1280, innerHeight: 800, dispatchEvent: () => true });
  await withHarnessMocks(
    {},
    async loader => {
      const { applyQueueReceiptSettlement } = await loader.importModule("features/conversation/conversation-pane.js");
      const cases = [
        {
          name: "queue_completed(removeQueued) 无快照时按 fallbackMessageId 本地过滤并总是 reloadQueue",
          sameBinding: true,
          queueUnchanged: true,
          receiptEvent: { kind: "queue_completed", action: "removeQueued", result: {}, payload: { messageId: "m1" } },
          options: { fallbackMessageId: "m1", reloadOnCannotApply: false, reloadThread: false },
          applyOutcome: { needsReload: false },
          expectAppliedIds: ["m2"],
          expectReloadQueue: true,
          expectReloadThread: false,
          expectAfterQueueReload: false,
        },
        {
          name: "queue_completed(resumeQueued) 触发 onAfterQueueReload 并上报 refresh 错误",
          sameBinding: true,
          queueUnchanged: true,
          receiptEvent: { kind: "queue_completed", action: "resumeQueued", result: { queuedMessages: [{ id: "m2" }] } },
          options: { fallbackMessageId: null, reloadOnCannotApply: false, reloadThread: false, withRefreshError: true, withAfterQueueReload: true },
          applyOutcome: { needsReload: false },
          rejectReloadQueue: new Error("queue-refresh-failed"),
          expectAppliedIds: ["m2"],
          expectReloadQueue: true,
          expectReloadThread: false,
          expectAfterQueueReload: true,
          expectRefreshErrors: ["queue-refresh-failed"],
        },
        {
          name: "queue_completed(steerQueued) !canApply 时 reloadOnCannotApply=false 仅 reloadThread",
          sameBinding: false,
          queueUnchanged: true,
          receiptEvent: { kind: "queue_completed", action: "steerQueued", result: {} },
          options: { fallbackMessageId: "m1", reloadOnCannotApply: false, reloadThread: true },
          applyOutcome: { needsReload: false },
          expectAppliedIds: null,
          expectReloadQueue: false,
          expectReloadThread: true,
          expectAfterQueueReload: false,
        },
        {
          name: "steer_404_confirmed !canApply 时 reloadOnCannotApply=true 同时 reloadQueue 与 reloadThread 且静默忽略错误",
          sameBinding: false,
          queueUnchanged: true,
          receiptEvent: { kind: "steer_404_confirmed", result: {}, payload: { messageId: "m1" } },
          options: { fallbackMessageId: "m1", reloadOnCannotApply: true, reloadThread: true },
          applyOutcome: { needsReload: false },
          rejectReloadQueue: new Error("ignored-queue-err"),
          rejectReloadThread: new Error("ignored-thread-err"),
          expectAppliedIds: null,
          expectReloadQueue: true,
          expectReloadThread: true,
          expectAfterQueueReload: false,
          expectRefreshErrors: [],
        },
        {
          name: "steer_404_confirmed canApply 且 applyQueueSnapshot 返回 needsReload=true 时同时重载队列与会话",
          sameBinding: true,
          queueUnchanged: true,
          receiptEvent: { kind: "steer_404_confirmed", result: {}, payload: { messageId: "m1" } },
          options: { fallbackMessageId: "m1", reloadOnCannotApply: true, reloadThread: true },
          applyOutcome: { needsReload: true },
          expectAppliedIds: ["m2"],
          expectReloadQueue: true,
          expectReloadThread: true,
          expectAfterQueueReload: false,
        },
      ];

      for (const item of cases) {
        const order = [];
        let appliedMessages = null;
        let reloadQueueCalls = 0;
        let reloadThreadCalls = 0;
        let afterQueueReloadCalls = 0;
        const refreshErrors = [];
        const pane = { id: "pane-1" };
        const state = { thread: { id: "t-1", queuedMessages: [{ id: "m1" }, { id: "m2" }] } };
        const dataController = {
          applyQueueSnapshot(messages) {
            order.push("applyQueueSnapshot");
            appliedMessages = messages;
            return item.applyOutcome;
          },
          reloadQueue() {
            reloadQueueCalls += 1;
            order.push("reloadQueue");
            return item.rejectReloadQueue ? Promise.reject(item.rejectReloadQueue) : Promise.resolve();
          },
          reloadThread() {
            reloadThreadCalls += 1;
            order.push("reloadThread");
            return item.rejectReloadThread ? Promise.reject(item.rejectReloadThread) : Promise.resolve();
          },
        };
        applyQueueReceiptSettlement(
          {
            pane,
            state,
            id: "t-1",
            sameBinding: item.sameBinding,
            queueUnchanged: item.queueUnchanged,
            receiptEvent: item.receiptEvent,
            dataController,
            callbacks: { onReceiptSettled: () => order.push("onReceiptSettled") },
            composerController: {
              renderQueueArea: () => order.push("renderQueueArea"),
              updateComposer: () => order.push("updateComposer"),
            },
            schedulePaneMessages: () => order.push("schedulePaneMessages"),
          },
          {
            fallbackMessageId: item.options.fallbackMessageId,
            reloadOnCannotApply: item.options.reloadOnCannotApply,
            reloadThread: item.options.reloadThread,
            onRefreshError: item.options.withRefreshError ? error => refreshErrors.push(error.message) : null,
            onAfterQueueReload: item.options.withAfterQueueReload ? () => (afterQueueReloadCalls += 1) : null,
          },
        );
        await flushMicrotasks();

        assert.deepEqual(appliedMessages ? appliedMessages.map(msg => msg.id) : null, item.expectAppliedIds, item.name);
        assert.equal(reloadQueueCalls > 0, item.expectReloadQueue, item.name);
        assert.equal(reloadThreadCalls > 0, item.expectReloadThread, item.name);
        assert.equal(afterQueueReloadCalls > 0, item.expectAfterQueueReload, item.name);
        if (item.expectRefreshErrors) {
          assert.deepEqual(refreshErrors, item.expectRefreshErrors, item.name);
        }
        const coreSeq = order.filter(step => ["onReceiptSettled", "renderQueueArea", "updateComposer", "schedulePaneMessages"].includes(step));
        assert.deepEqual(coreSeq, ["onReceiptSettled", "renderQueueArea", "updateComposer", "schedulePaneMessages"], item.name);
      }
    },
    {
      globals: {
        window: browser.window,
        document: {
          ...browser.document,
          hidden: false,
          createElement: () => ({ style: {}, setAttribute() {}, append() {}, remove() {} }),
          dispatchEvent: () => true,
        },
        location: browser.window.location,
        matchMedia: browser.window.matchMedia,
      },
    },
  );
});
