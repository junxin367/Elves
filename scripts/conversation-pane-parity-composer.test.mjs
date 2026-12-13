// 主/侧对等矩阵真实浏览器回归测试：输入区发送、排队、停止、压缩锁、IME 与目标草稿对等（Suite 6）。
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { CODEX_PARITY_ID, COMPACT_PARITY_ID, MATRIX_TARGETS, NOGOAL_PARITY_ID, PARENT_ID, runParitySuite } from "./conversation-pane-parity-helpers.mjs";

runParitySuite(
  "主/侧对等矩阵（输入区与发送约束）：Suite 6（PC/手机双宽度）",
  async (t, { cdp: defaultCdp, mock: defaultMock, h: defaultH, openIsolatedSession, shouldRun }) => {
    // =========================================================================
    // [Suite 6] 发送约束、排队、停止、压缩锁、IME、防连点、/goal 与草稿对等
    // 覆盖 R2-BUG04/06/11, R3-BUG1/2/5/6/7/8/9
    // =========================================================================
    if (shouldRun("Suite6"))
      await t.test("[Suite 6][R2-BUG04/06/11][R3-BUG1/2/5/6/7/8/9] 输入区发送/排队/停止/压缩锁/IME/连点/目标/草稿对等（主/侧 × PC/手机）", async () => {
        async function runComposerTarget(target, { cdp, mock, h }) {
          mock.resetThreads();
          await h.bootPage(target, { bringToFront: false });
          const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");

          // 6.1 [R2-BUG04] + [R3-BUG6] + [R3-BUG9]:
          // deliveryState:"accepted" + queuedMessages:[] 判为直发；发送中不提前插正文；连点只发 1 次；
          // 成功回执后展示 1 次且不进 queued-area；原生 userMessage 到达去重仍为 1 次；草稿清零不复活
          let sendCalls = 0;
          let releaseSend = null;
          let lastSendBody = null;
          mock.state.onSendAction = async (body, requestId) => {
            sendCalls += 1;
            lastSendBody = body;
            await new Promise(resolve => {
              releaseSend = resolve;
            });
            const turnId = "turn-s6-direct-1";
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: {
                  ok: true,
                  threadId: body.threadId,
                  turnId,
                  clientUserMessageId: body.clientUserMessageId,
                  deliveryState: "accepted",
                  queuedMessages: [],
                },
              },
            };
          };

          const sendLogStart = mock.apiLog.length;
          await h.setPromptText(rootSel, "对等直发测试消息");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.disabled === false`);
          // 连续快速点击两次发送按钮（R3-BUG6 并发防重入）
          await cdp.clickSelector(`${rootSel} .send-button`);
          await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.click()`);
          await Promise.all([
            h.waitFor(`(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`),
            mock.waitForApi(x => x.path === "/api/action/send" && x.body?.threadId === CODEX_PARITY_ID, {
              timeoutMs: 5000,
              fromIndex: sendLogStart,
              label: "首轮发送请求",
            }),
          ]);
          // 负断言静默窗：连点两次后在途期间不得发起第二次 /api/action/send 或提前把消息插入正文
          await new Promise(resolve => setTimeout(resolve, 50));
          const whileInFlight = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || ""`);
          assert.ok(!whileInFlight.includes("对等直发测试消息"), `[${target.label}][AGENTS.md] 发送中未确认前不得提前插入正文`);
          assert.equal(sendCalls, 1, `[${target.label}][R3-BUG6] 在途期间连点发送按钮只能发起 1 次请求`);

          releaseSend();
          await h.waitFor(`(document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").includes("对等直发测试消息")`);
          await h.waitFor(`!(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`);
          const queuedTextAfterDirect = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || ""`);
          assert.ok(!queuedTextAfterDirect.includes("对等直发测试消息"), `[${target.label}][R2-BUG04] accepted+queuedMessages:[] 必须按直发而非排队处理`);
          const promptAfterSubmit = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || ""`);
          assert.equal(promptAfterSubmit, "", `[${target.label}][R3-BUG9] 成功发送后草稿必须清空`);

          // 推送同 clientUserMessageId 的原生 userMessage，断言去重后仅出现 1 次
          mock.state.threads.get(CODEX_PARITY_ID).turns.push({
            id: "turn-s6-direct-1",
            status: "completed",
            items: [
              {
                id: "native-u-s6-1",
                type: "userMessage",
                clientUserMessageId: lastSendBody.clientUserMessageId,
                content: [{ type: "text", text: "对等直发测试消息" }],
              },
            ],
          });
          mock.pushEvent({
            method: "turn/started",
            params: { threadId: CODEX_PARITY_ID, turn: { id: "turn-s6-direct-1", status: "inProgress", items: [] } },
          });
          mock.pushEvent({
            method: "item/completed",
            params: {
              threadId: CODEX_PARITY_ID,
              turnId: "turn-s6-direct-1",
              item: {
                id: "native-u-s6-1",
                type: "userMessage",
                clientUserMessageId: lastSendBody.clientUserMessageId,
                content: [{ type: "text", text: "对等直发测试消息" }],
              },
            },
          });
          mock.pushEvent({
            method: "turn/completed",
            params: { threadId: CODEX_PARITY_ID, turn: { id: "turn-s6-direct-1", status: "completed" } },
          });
          await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          const turn = pane?.state?.turns?.get("turn-s6-direct-1");
          const hasNative = Array.isArray(turn?.items) && turn.items.some(item => item.id === "native-u-s6-1");
          const msgText = document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "";
          return turn?.status === "completed" && hasNative && msgText.includes("对等直发测试消息");
        })()`);
          const dupCount = await cdp.eval(
            `((document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").match(/对等直发测试消息/g) || []).length`,
          );
          assert.equal(dupCount, 1, `[${target.label}][R2-BUG04] 原生消息接替后必须精确显示 1 次`);

          // 6.2 [R2-BUG04 finally] + [R2-BUG11]: 明确发送失败（HTTP 400）时清除发送中状态、不插正文并恢复草稿
          mock.state.onSendAction = async () => ({ status: 400, body: { message: "模拟上游发送失败" } });
          await h.setPromptText(rootSel, "失败待恢复草稿文本");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.disabled === false`);
          await cdp.clickSelector(`${rootSel} .send-button`);
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || "") === "失败待恢复草稿文本" && !(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`,
          );
          const textAfterFail = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || ""`);
          assert.ok(!textAfterFail.includes("失败待恢复草稿文本"), `[${target.label}][R2-BUG04] 发送失败绝不得把消息写入正文`);

          // 6.3 [R3-BUG5]: IME compositionstart/compositionend 保留规范文本不损坏撤销栈
          await h.setPromptText(rootSel, "初始词");
          await cdp.eval(`(() => {
        const p = document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)});
        p.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "拼音" }));
        p.value = "初始词中文";
        p.dispatchEvent(new Event("input", { bubbles: true }));
        p.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
      })()`);
          const afterIme = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || ""`);
          assert.equal(afterIme, "初始词中文", `[${target.label}][R3-BUG5] IME 结束必须完整保留规范文本`);
          await h.setPromptText(rootSel, "");

          // 6.4 [R2-BUG06] + [R3-BUG1]: 活跃态空输入切换为停止按钮（点击触发 interrupt），有输入发送入队并可即时清空
          let stopCalls = 0;
          mock.state.onStopAction = async (_b, reqId) => {
            stopCalls += 1;
            return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
          };
          mock.state.threads.get(CODEX_PARITY_ID).status = { type: "active" };
          mock.pushEvent({ method: "thread/status/changed", params: { threadId: CODEX_PARITY_ID, status: { type: "active" } } });
          await h.waitFor(`(() => {
        const btn = document.querySelector(${JSON.stringify(`${rootSel} .send-button`)});
        return btn && !btn.disabled && /停止/.test(btn.getAttribute("aria-label") || btn.title || "");
      })()`);
          const stopLogStart = mock.apiLog.length;
          await cdp.clickSelector(`${rootSel} .send-button`);
          await mock.waitForApi(x => (x.path === "/api/action/interrupt" || x.path === "/api/action/stop") && x.body?.threadId === CODEX_PARITY_ID, {
            timeoutMs: 4000,
            fromIndex: stopLogStart,
            label: "停止生成请求",
          });
          assert.ok(stopCalls >= 1, `[${target.label}][R3-BUG1] 活跃态空输入点击停止必须触发中断接口`);

          // 活跃态入队发送 + queueChanged 即时清空（R2-BUG06）
          mock.state.onSendAction = async (body, requestId) => {
            const entry = mock.state.threads.get(body.threadId);
            const qItems = [{ id: "q-s6-1", prompt: body.prompt }];
            if (entry) {
              entry.queueEpoch = "ep-s6";
              entry.queueRevision = 2;
              entry.queuedMessages = qItems;
            }
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: {
                  ok: true,
                  threadId: body.threadId,
                  deliveryState: "queued",
                  queueEpoch: "ep-s6",
                  queueRevision: 2,
                  queuedMessages: qItems,
                },
              },
            };
          };
          await h.setPromptText(rootSel, "活跃入队消息A");
          await h.waitFor(`(() => {
        const btn = document.querySelector(${JSON.stringify(`${rootSel} .send-button`)});
        return btn && !btn.disabled && !/停止/.test(btn.getAttribute("aria-label") || "");
      })()`);
          await cdp.clickSelector(`${rootSel} .send-button`);
          await h.waitFor(`(document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || "").includes("活跃入队消息A")`);
          mock.state.threads.get(CODEX_PARITY_ID).queuedMessages = [];
          mock.state.threads.get(CODEX_PARITY_ID).queueRevision = 3;
          mock.pushEvent({
            method: "thread/queue/changed",
            params: { threadId: CODEX_PARITY_ID, queueEpoch: "ep-s6", queueRevision: 3, queuedMessages: [] },
          });
          await h.waitFor(`!(document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || "").includes("活跃入队消息A")`);
          mock.state.onSendAction = null;

          // 6.5 [R3-BUG2]: 压缩锁定且服务不支持 compactionQueueSend 时拦截发送，不得发出 /api/action/send
          const cmpSel = await h.openThreadInTarget(target, COMPACT_PARITY_ID, "压缩中基底消息");
          let compactSendCount = 0;
          mock.state.onSendAction = async (_b, reqId) => {
            compactSendCount += 1;
            return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
          };
          await h.setPromptText(cmpSel, "压缩期间尝试发送");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${cmpSel} .prompt-editor`)})?.value === "压缩期间尝试发送"`);
          await cdp.eval(`(() => {
        const noticeEl = document.getElementById("notice");
        if (noticeEl) noticeEl.textContent = "";
        const form = document.querySelector(${JSON.stringify(`${cmpSel} form.composer`)});
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      })()`);
          await h.waitFor(`(document.getElementById("notice")?.textContent || "").includes("压缩")`);
          assert.equal(compactSendCount, 0, `[${target.label}][R3-BUG2] 压缩锁期间不得放行未经许可的 /api/action/send`);
          mock.state.onSendAction = null;

          // 6.6 [R3-BUG7]:
          // (1) 不支持 goalComposer 的线程按 72dc6824 语义关闭 /goal 前缀解析，输入 "/goal 目标校验" 作为普通正文完整发送、绝不静默剥离 /goal，也不得调用 /api/action/setGoal；
          // (2) 支持 goalComposer 但存在阻断条件（已有未完成目标）的线程输入 "/goal 目标校验" 提交时必须拦截发送且完整保留输入框内 /goal 前缀，按线程校验 /api/action/send 与 /api/action/setGoal 均零新增请求。
          const ngSel = await h.openThreadInTarget(target, NOGOAL_PARITY_ID, "禁目标基底消息");
          const noGoalSentBodies = [];
          mock.state.onSendAction = async (body, reqId) => {
            noGoalSentBodies.push(body);
            return {
              status: 200,
              body: {
                requestId: reqId,
                state: "completed",
                result: { ok: true, threadId: body.threadId, deliveryState: "accepted", queuedMessages: [] },
              },
            };
          };
          const ngLogStart = mock.apiLog.length;
          await h.setPromptText(ngSel, "/goal 目标校验");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${ngSel} .send-button`)})?.disabled === false`);
          await cdp.eval(`(() => {
        const form = document.querySelector(${JSON.stringify(`${ngSel} form.composer`)});
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      })()`);
          await mock.waitForApi(x => x.path === "/api/action/send" && x.body?.threadId === NOGOAL_PARITY_ID, {
            timeoutMs: 4000,
            fromIndex: ngLogStart,
            label: "禁目标线程普通发送请求",
          });
          assert.equal(noGoalSentBodies.length, 1, `[${target.label}][R3-BUG7] 禁目标线程应按普通消息完整发送`);
          assert.equal(
            noGoalSentBodies[0]?.prompt,
            "/goal 目标校验",
            `[${target.label}][R3-BUG7] 禁目标线程不得静默剥离 /goal 前缀，实得：${noGoalSentBodies[0]?.prompt}`,
          );
          const ngSetGoalCalls = mock.apiLog
            .slice(ngLogStart)
            .filter(entry => entry.path === "/api/action/setGoal" && entry.body?.threadId === NOGOAL_PARITY_ID);
          assert.deepEqual(ngSetGoalCalls, [], `[${target.label}][R3-BUG7] 禁目标线程不得调用 /api/action/setGoal，实得：${JSON.stringify(ngSetGoalCalls)}`);
          mock.state.onSendAction = null;

          // 切到支持 goalComposer 的 CODEX_PARITY_ID 并写入进行中目标，校验 /goal 被阻断时不剥离前缀且不发 send/setGoal 请求
          mock.state.threads.get(CODEX_PARITY_ID).status = { type: "idle" };
          mock.state.threads.get(CODEX_PARITY_ID).goal = { objective: "进行中目标", status: "active" };
          const goalBlockedSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
          mock.pushEvent({
            method: "thread/goal/updated",
            params: { threadId: CODEX_PARITY_ID, goal: { objective: "进行中目标", status: "active" } },
          });
          await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          return pane?.state?.thread?.goal?.status === "active"
            && (document.querySelector(${JSON.stringify(`${goalBlockedSel} .goal-area, ${goalBlockedSel} #goal-area`)})?.textContent || "").includes("进行中目标");
        })()`);
          let blockedGoalSendCalls = 0;
          mock.state.onSendAction = async (_b, reqId) => {
            blockedGoalSendCalls += 1;
            return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
          };
          const blockedLogStart = mock.apiLog.length;
          await h.setPromptText(goalBlockedSel, "/goal 目标校验");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${goalBlockedSel} .prompt-editor`)})?.value === "/goal 目标校验"`);
          await cdp.eval(`(() => {
        const noticeEl = document.getElementById("notice");
        if (noticeEl) noticeEl.textContent = "";
        const form = document.querySelector(${JSON.stringify(`${goalBlockedSel} form.composer`)});
        form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      })()`);
          await h.waitFor(`(document.getElementById("notice")?.textContent || "").includes("目标")`);
          const blockedGoalPrompt = await cdp.eval(`document.querySelector(${JSON.stringify(`${goalBlockedSel} .prompt-editor`)})?.value || ""`);
          assert.ok(blockedGoalPrompt.includes("/goal"), `[${target.label}][R3-BUG7] /goal 被阻断时不得静默剥离 /goal 前缀，实得：${blockedGoalPrompt}`);
          assert.equal(blockedGoalSendCalls, 0, `[${target.label}][R3-BUG7] /goal 被阻断时不得调用 /api/action/send`);
          const blockedGoalWriteCalls = mock.apiLog
            .slice(blockedLogStart)
            .filter(entry => (entry.path === "/api/action/send" || entry.path === "/api/action/setGoal") && entry.body?.threadId === CODEX_PARITY_ID);
          assert.deepEqual(
            blockedGoalWriteCalls,
            [],
            `[${target.label}][R3-BUG7] /goal 被阻断时目标线程不得产生 /api/action/send 或 /api/action/setGoal 请求，实得：${JSON.stringify(blockedGoalWriteCalls)}`,
          );
          await h.setPromptText(goalBlockedSel, "");
          delete mock.state.threads.get(CODEX_PARITY_ID).goal;
          mock.pushEvent({ method: "thread/goal/cleared", params: { threadId: CODEX_PARITY_ID } });
          await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : reg.getMainConversationPane();
          return !pane?.state?.thread?.goal
            && !(document.querySelector(${JSON.stringify(`${goalBlockedSel} .goal-area, ${goalBlockedSel} #goal-area`)})?.textContent || "").includes("进行中目标");
        })()`);
          mock.state.onSendAction = null;

          // 6.7 [R3-BUG8]: 发送在途期间切走后请求失败，不得把失败草稿污染到其他线程输入框
          if (target.mode === "main") {
            mock.state.threads.get(CODEX_PARITY_ID).status = { type: "idle" };
            let failRelease = null;
            let sendEntered = null;
            const sendStarted = new Promise(resolve => {
              sendEntered = resolve;
            });
            mock.state.onSendAction = async () => {
              sendEntered?.();
              await new Promise(resolve => {
                failRelease = resolve;
              });
              return { status: 400, body: { message: "切走后失败" } };
            };
            const sSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.setPromptText(sSel, "旧线程失败草稿");
            await h.waitFor(`(() => {
          const btn = document.querySelector(${JSON.stringify(`${sSel} .send-button`)});
          if (!btn || btn.disabled || /停止/.test(btn.getAttribute("aria-label") || "")) return false;
          const r = btn.getBoundingClientRect();
          const top = r.width > 0 && r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
          return !!top && (top === btn || btn.contains(top));
        })()`);
            const clickInfo67 = await cdp.clickSelector(`${sSel} .send-button`);
            let sendDiagTimer = null;
            try {
              await Promise.race([
                sendStarted,
                new Promise((_, rej) => {
                  sendDiagTimer = setTimeout(async () => {
                    const d = await cdp
                      .eval(`(async () => {
                const reg = await import("/core/pane-registry.js");
                const ps = await import("/features/conversation/pending-state.js");
                const st = await import("/core/state.js");
                const btn = document.querySelector(${JSON.stringify(`${sSel} .send-button`)});
                const p = document.querySelector(${JSON.stringify(`${sSel} .prompt-editor`)});
                const ws = document.querySelector(".workspace");
                const mc = document.querySelector("main.conversation");
                const r = btn?.getBoundingClientRect();
                const stack = r ? document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2).map(e => e.tagName + "." + e.className + "#" + e.id) : [];
                return {
                  target: ${JSON.stringify(target.label)},
                  prompt: p?.value,
                  btnDisabled: btn?.disabled,
                  btnLabel: btn?.getAttribute("aria-label"),
                  wsInert: ws?.inert, wsHidden: ws?.hidden, wsClass: ws?.className, wsPE: ws && getComputedStyle(ws).pointerEvents,
                  mcInert: mc?.inert, mcHidden: mc?.hidden, mcPE: mc && getComputedStyle(mc).pointerEvents,
                  btnPE: btn && getComputedStyle(btn).pointerEvents,
                  stack,
                  mainSelected: reg.readMainSessionState().selectedId,
                  mainThreadId: reg.readMainSessionState().thread?.id,
                  mainThreadStatus: reg.readMainSessionState().thread?.status,
                  pending: !!ps.pending,
                  busy: st.getBusy(),
                  connected: st.getConnected(),
                  notices: [...document.querySelectorAll("#notice, .notice, [role='alert']")].map(n => n.textContent.trim()).filter(Boolean),
                };
              })()`)
                      .catch(e => String(e));
                    rej(
                      new Error(
                        `发送请求未进入在途 click=${JSON.stringify(clickInfo67)} diag=${JSON.stringify(d)} apiTail=${JSON.stringify(mock.apiLog.slice(-6))}`,
                      ),
                    );
                  }, 2500);
                }),
              ]);
            } finally {
              clearTimeout(sendDiagTimer);
            }
            // 切到父会话并在父会话输入框写入内容
            const pSel = await h.openThreadInTarget(target, PARENT_ID, "父会话初始正文");
            await h.setPromptText(pSel, "父会话当前输入");
            assert.ok(failRelease, `[${target.label}][R3-BUG8] 切走前发送请求必须确已进入在途`);
            failRelease();
            await h.waitFor(`(async () => {
            const rc = await import("/features/conversation/receipt-context.js");
            const act = rc.receiptActivityForThread(${JSON.stringify(CODEX_PARITY_ID)});
            return !act?.busy && !act?.sending;
          })()`);
            const pVal = await cdp.eval(`document.querySelector(${JSON.stringify(`${pSel} .prompt-editor`)})?.value || ""`);
            assert.equal(pVal, "父会话当前输入", `[${target.label}][R3-BUG8] 旧线程失败恢复绝不得污染当前线程输入框`);
            mock.state.onSendAction = null;
          }

          assert.equal(cdp.exceptions.length, 0, `[${target.label}] Suite 6 不得有异常：${cdp.exceptions.join(" | ")}`);
        }

        // 同一共享浏览器进程内用 2 个完全隔离的 BrowserContext + 独立 mock 并行执行 PC 与手机两组目标
        const mobileSession = await openIsolatedSession();
        try {
          await Promise.all([
            (async () => {
              const pcSession = { cdp: defaultCdp, mock: defaultMock, h: defaultH };
              await runComposerTarget(MATRIX_TARGETS[0], pcSession);
              await runComposerTarget(MATRIX_TARGETS[1], pcSession);
            })(),
            (async () => {
              await runComposerTarget(MATRIX_TARGETS[2], mobileSession);
              await runComposerTarget(MATRIX_TARGETS[3], mobileSession);
            })(),
          ]);
        } finally {
          await mobileSession.close();
        }
      });
  },
);
