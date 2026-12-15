// 主/侧对等矩阵真实浏览器回归测试：输入区发送、排队、停止、压缩锁、IME 与目标草稿对等（Suite 6）。
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { CODEX_PARITY_ID, COMPACT_PARITY_ID, MATRIX_TARGETS, NOGOAL_PARITY_ID, PARENT_ID, runParitySuite } from "./conversation-pane-parity-helpers.mjs";

function accepted(body, requestId, extra = {}) {
  return {
    status: 200,
    body: { requestId, state: "completed", result: { ok: true, threadId: body.threadId, deliveryState: "accepted", queuedMessages: [], ...extra } },
  };
}

function activateThread(mock) {
  const status = { type: "active" };
  mock.state.threads.get(CODEX_PARITY_ID).status = status;
  mock.pushEvent({ method: "thread/status/changed", params: { threadId: CODEX_PARITY_ID, status } });
}

async function submit(cdp, selector) {
  await cdp.eval(`(() => {
    const notice = document.getElementById("notice");
    if (notice) notice.textContent = "";
    document.querySelector(${JSON.stringify(`${selector} form.composer`)}).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  })()`);
}

async function clickComposerButton(cdp, h, rootSel) {
  const selector = `${rootSel} .send-button`;
  // 整页切入动画期间按钮可能已启用但仍在视口外。只有中心落点稳定且命中按钮才派发真实指针事件。
  await h.waitFor(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)});
    if (!button || button.disabled) return false;
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return button.contains(hit) && !document.getAnimations().some(a =>
      a.playState === "running" && a.effect?.target?.contains(button) && a.effect.getComputedTiming().endTime < Infinity);
  })()`);
  return cdp.clickSelector(selector);
}

runParitySuite(
  "主/侧对等矩阵（输入区与发送约束）：Suite 6（PC/手机双宽度）",
  async (_t, { subtest, shouldRun }) => {
    // 沿用 Suite6 整组入口；每个场景和面板可分别运行，不继承上个用例的草稿、回执和线程状态。
    function scenario(tag, name, run, { threadId = CODEX_PARITY_ID, text = "保留基底消息", mainOnly = false } = {}) {
      for (const target of MATRIX_TARGETS) {
        if (mainOnly && target.mode !== "main") continue;
        if (!shouldRun("Suite6", tag, `${tag}:${target.id}`)) continue;
        subtest(`[${tag}] ${name} · ${target.label}`, async ({ cdp, mock, h }) => {
          await h.bootPage(target, { bringToFront: false });
          const rootSel = await h.openThreadInTarget(target, threadId, text);
          assert.equal(await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)}).value`), "");
          await run({ target, cdp, mock, h, rootSel });
          assert.deepEqual(cdp.exceptions, [], `[${target.label}] ${name} 不得有异常`);
        });
      }
    }

    scenario("Suite6-direct", "[R2-BUG04/R3-BUG6/9] 连点只直发一次，回执后清空草稿，原生消息接替不重复", async ({ target, cdp, mock, h, rootSel }) => {
      const pending = Promise.withResolvers();
      let sendCalls = 0;
      let lastSendBody;
      mock.state.onSendAction = async (body, requestId) => {
        sendCalls++;
        lastSendBody = body;
        await pending.promise;
        return accepted(body, requestId, { turnId: "turn-s6-direct-1", clientUserMessageId: body.clientUserMessageId });
      };

      try {
        const sendLogStart = mock.apiLog.length;
        await h.setPromptText(rootSel, "对等直发测试消息");
        // 连续快速点击两次发送按钮（R3-BUG6 并发防重入）
        await clickComposerButton(cdp, h, rootSel);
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
      } finally {
        pending.resolve();
      }
      await h.waitFor(`(document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || "").includes("对等直发测试消息")`);
      await h.waitFor(`!(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`);
      const queuedTextAfterDirect = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || ""`);
      assert.ok(!queuedTextAfterDirect.includes("对等直发测试消息"), `[${target.label}][R2-BUG04] accepted+queuedMessages:[] 必须按直发而非排队处理`);
      const promptAfterSubmit = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || ""`);
      assert.equal(promptAfterSubmit, "", `[${target.label}][R3-BUG9] 成功发送后草稿必须清空`);

      // 推送同 clientUserMessageId 的原生 userMessage，断言去重后仅出现 1 次
      const item = {
        id: "native-u-s6-1",
        type: "userMessage",
        clientUserMessageId: lastSendBody.clientUserMessageId,
        content: [{ type: "text", text: "对等直发测试消息" }],
      };
      mock.state.threads.get(CODEX_PARITY_ID).turns.push({ id: "turn-s6-direct-1", status: "completed", items: [item] });
      mock.pushEvent({
        method: "turn/started",
        params: { threadId: CODEX_PARITY_ID, turn: { id: "turn-s6-direct-1", status: "inProgress", items: [] } },
      });
      mock.pushEvent({
        method: "item/completed",
        params: {
          threadId: CODEX_PARITY_ID,
          turnId: "turn-s6-direct-1",
          item,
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
    });

    scenario("Suite6-failure", "[R2-BUG04/11] 发送被拒绝后退出发送中，恢复草稿且不插正文", async ({ target, cdp, mock, h, rootSel }) => {
      mock.state.onSendAction = async () => ({ status: 400, body: { message: "模拟上游发送失败" } });
      await h.setPromptText(rootSel, "失败待恢复草稿文本");
      await clickComposerButton(cdp, h, rootSel);
      await mock.waitForApi(x => x.path === "/api/action/send" && x.body?.threadId === CODEX_PARITY_ID, { label: "失败草稿发送请求" });
      await h.waitFor(
        `(document.querySelector(${JSON.stringify(`${rootSel} .prompt-editor`)})?.value || "") === "失败待恢复草稿文本" && !(document.querySelector(${JSON.stringify(`${rootSel} .composer-send-status`)})?.textContent || "").includes("发送中")`,
      );
      const textAfterFail = await cdp.eval(`document.querySelector(${JSON.stringify(`${rootSel} .messages`)})?.textContent || ""`);
      assert.ok(!textAfterFail.includes("失败待恢复草稿文本"), `[${target.label}][R2-BUG04] 发送失败绝不得把消息写入正文`);
    });

    scenario("Suite6-ime", "[R3-BUG5] 输入法组词结束保留完整文本", async ({ target, cdp, h, rootSel }) => {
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
    });

    scenario("Suite6-stop", "[R3-BUG1] 活跃态空输入可停止生成", async ({ target, cdp, mock, h, rootSel }) => {
      let stopCalls = 0;
      mock.state.onStopAction = async (_b, reqId) => {
        stopCalls += 1;
        return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
      };
      activateThread(mock);
      await h.waitFor(`(() => {
        const btn = document.querySelector(${JSON.stringify(`${rootSel} .send-button`)});
        return btn && !btn.disabled && /停止/.test(btn.getAttribute("aria-label") || btn.title || "");
      })()`);
      const stopLogStart = mock.apiLog.length;
      await clickComposerButton(cdp, h, rootSel);
      await mock.waitForApi(x => (x.path === "/api/action/interrupt" || x.path === "/api/action/stop") && x.body?.threadId === CODEX_PARITY_ID, {
        timeoutMs: 4000,
        fromIndex: stopLogStart,
        label: "停止生成请求",
      });
      assert.ok(stopCalls >= 1, `[${target.label}][R3-BUG1] 活跃态空输入点击停止必须触发中断接口`);
    });

    scenario("Suite6-queue", "[R2-BUG06] 活跃态有输入时入队并随队列事件清空", async ({ cdp, mock, h, rootSel }) => {
      activateThread(mock);
      await h.waitFor(`/停止/.test(document.querySelector(${JSON.stringify(`${rootSel} .send-button`)})?.getAttribute("aria-label") || "")`);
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
      await clickComposerButton(cdp, h, rootSel);
      await h.waitFor(`(document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || "").includes("活跃入队消息A")`);
      mock.state.threads.get(CODEX_PARITY_ID).queuedMessages = [];
      mock.state.threads.get(CODEX_PARITY_ID).queueRevision = 3;
      mock.pushEvent({
        method: "thread/queue/changed",
        params: { threadId: CODEX_PARITY_ID, queueEpoch: "ep-s6", queueRevision: 3, queuedMessages: [] },
      });
      await h.waitFor(`!(document.querySelector(${JSON.stringify(`${rootSel} .queued-area`)})?.textContent || "").includes("活跃入队消息A")`);
    });

    scenario(
      "Suite6-compact",
      "[R3-BUG2] 不支持压缩排队时禁止提交",
      async ({ target, cdp, mock, h, rootSel: cmpSel }) => {
        let compactSendCount = 0;
        mock.state.onSendAction = async (_b, reqId) => {
          compactSendCount += 1;
          return { status: 200, body: { requestId: reqId, state: "completed", result: { ok: true } } };
        };
        await h.setPromptText(cmpSel, "压缩期间尝试发送");
        await h.waitFor(`document.querySelector(${JSON.stringify(`${cmpSel} .prompt-editor`)})?.value === "压缩期间尝试发送"`);
        await submit(cdp, cmpSel);
        await h.waitFor(`(document.getElementById("notice")?.textContent || "").includes("压缩")`);
        assert.equal(compactSendCount, 0, `[${target.label}][R3-BUG2] 压缩锁期间不得放行未经许可的 /api/action/send`);
      },
      { threadId: COMPACT_PARITY_ID, text: "压缩中基底消息" },
    );

    scenario(
      "Suite6-no-goal",
      "[R3-BUG7] 不支持目标的线程将 /goal 按原文发送",
      async ({ target, cdp, mock, h, rootSel: ngSel }) => {
        const noGoalSentBodies = [];
        mock.state.onSendAction = async (body, reqId) => {
          noGoalSentBodies.push(body);
          return accepted(body, reqId);
        };
        const ngLogStart = mock.apiLog.length;
        await h.setPromptText(ngSel, "/goal 目标校验");
        await h.waitFor(`document.querySelector(${JSON.stringify(`${ngSel} .send-button`)})?.disabled === false`);
        await submit(cdp, ngSel);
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
        const ngSetGoalCalls = mock.apiLog.slice(ngLogStart).filter(entry => entry.path === "/api/action/setGoal" && entry.body?.threadId === NOGOAL_PARITY_ID);
        assert.deepEqual(ngSetGoalCalls, [], `[${target.label}][R3-BUG7] 禁目标线程不得调用 /api/action/setGoal，实得：${JSON.stringify(ngSetGoalCalls)}`);
      },
      { threadId: NOGOAL_PARITY_ID, text: "禁目标基底消息" },
    );

    scenario("Suite6-active-goal", "[R3-BUG7] 已有目标时保留 /goal 输入并阻止重复提交", async ({ target, cdp, mock, h, rootSel: goalBlockedSel }) => {
      mock.state.threads.get(CODEX_PARITY_ID).goal = { objective: "进行中目标", status: "active" };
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
      await submit(cdp, goalBlockedSel);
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
    });

    scenario(
      "Suite6-switch",
      "[R3-BUG8] 切走后旧请求失败不覆盖当前线程草稿",
      async ({ target, cdp, mock, h, rootSel: sSel }) => {
        const failure = Promise.withResolvers();
        const started = Promise.withResolvers();
        mock.state.onSendAction = async () => {
          started.resolve();
          await failure.promise;
          return { status: 400, body: { message: "切走后失败" } };
        };
        let pSel;
        try {
          await h.setPromptText(sSel, "旧线程失败草稿");
          const clickInfo67 = await clickComposerButton(cdp, h, sSel);
          let sendDiagTimer = null;
          try {
            await Promise.race([
              started.promise,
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
          pSel = await h.openThreadInTarget(target, PARENT_ID, "父会话初始正文");
          await h.setPromptText(pSel, "父会话当前输入");
        } finally {
          failure.resolve();
        }
        await h.waitFor(`(async () => {
            const rc = await import("/features/conversation/receipt-context.js");
            const act = rc.receiptActivityForThread(${JSON.stringify(CODEX_PARITY_ID)});
            return !act?.busy && !act?.sending;
          })()`);
        const pVal = await cdp.eval(`document.querySelector(${JSON.stringify(`${pSel} .prompt-editor`)})?.value || ""`);
        assert.equal(pVal, "父会话当前输入", `[${target.label}][R3-BUG8] 旧线程失败恢复绝不得污染当前线程输入框`);
      },
      { mainOnly: true },
    );
  },
  { concurrency: 2, isolateEach: true },
);
