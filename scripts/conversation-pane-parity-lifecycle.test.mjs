// 主/侧对等矩阵真实浏览器回归测试：生命周期、同屏隔离、过期状态与迟到快照对等（Suite 5 / Suite 7 / M1 / M2 / M4-10A / M4-10B）。
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import {
  CLAUDE_PARENT_ID,
  CODEX_PARITY_ID,
  EXPIRED_PARITY_ID,
  MATRIX_TARGETS,
  OTHER_THREAD_ID,
  PARENT_ID,
  runParitySuite,
} from "./conversation-pane-parity-helpers.mjs";

runParitySuite(
  "主/侧对等矩阵（生命周期、同屏隔离与状态快照）：Suite 5 / Suite 7 / M1 / M2 / M4-10A / M4-10B（PC/手机双宽度）",
  async (_t, { subtest, shouldRun }) => {
    // =========================================================================
    // [Suite 5] 生命周期、历史分页、队列版本、回退、隔离与未读对等（R1-BUG2/4/5/6, R2-BUG07/09/10）
    // =========================================================================
    if (shouldRun("Suite5"))
      subtest(
        "[Suite 5][R1-BUG2/4/5/6][R2-BUG07/09/10] 生命周期、过期分页、队列防覆写、回退、第三方隔离与未读（主/侧 × PC/手机）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);

            // 5.1 [R1-BUG2] 已过期临时侧边：显示过期横幅、只读、仍允许加载更早分页历史（自动触顶或手动点击），并在最后一页隐藏分页按钮，且忽略后续 WS 实时增量
            const expSel = await h.openThreadInTarget(target, EXPIRED_PARITY_ID, "过期前保留末轮消息");
            const expCheck = await cdp.eval(`(() => {
        const root = document.querySelector(${JSON.stringify(expSel)});
        const banner = root?.querySelector(".side-thread-expired-banner");
        const loadBtn = root?.querySelector(".history-load");
        const text = root?.querySelector(".messages")?.textContent || "";
        if (loadBtn && !text.includes("更早分页旧消息")) loadBtn.click();
        return { bannerVisible: banner && !banner.hidden, hasLoadBtn: !!loadBtn, olderAlreadyLoaded: text.includes("更早分页旧消息") };
      })()`);
            assert.equal(expCheck.bannerVisible, true, `[${target.label}][R1-BUG2] 过期临时侧边必须展示过期横幅`);
            assert.ok(expCheck.hasLoadBtn || expCheck.olderAlreadyLoaded, `[${target.label}][R1-BUG2] 过期临时侧边必须支持读取更早分页历史`);
            await h.waitFor(`(document.querySelector(${JSON.stringify(expSel)})?.querySelector(".messages")?.textContent || "").includes("更早分页旧消息")`);
            // [R1-BUG4] 加载完最后一页（nextCursor: null）后更早加载按钮必须消失
            await h.waitFor(`!document.querySelector(${JSON.stringify(`${expSel} .history-load`)})`);
            // 推送实时增量给已过期线程：绝不得写入正文
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: EXPIRED_PARITY_ID, turn: { id: "exp-live", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: EXPIRED_PARITY_ID, turnId: "exp-live", itemId: "exp-la", delta: "不应复活内容" },
            });
            // 负断言静默窗：推送实时增量给已过期线程后，确认一段时间内绝不写入正文复活
            await new Promise(resolve => setTimeout(resolve, 80));
            const expTextAfterLive = await cdp.eval(`document.querySelector(${JSON.stringify(expSel)})?.querySelector(".messages")?.textContent || ""`);
            assert.ok(!expTextAfterLive.includes("不应复活内容"), `[${target.label}][R1-BUG2] 过期线程不得接收实时流复活`);

            // 5.2 打开普通对等线程，集中验证 R1-BUG5 / R1-BUG6 / R2-BUG07 / R2-BUG09 / R2-BUG10
            const codexEntry = mock.state.threads.get(CODEX_PARITY_ID);
            codexEntry.turns.push({
              id: "c-turn-revert",
              status: "completed",
              items: [{ id: "c-rev-1", type: "agentMessage", status: "completed", text: "待回退消息" }],
            });
            codexEntry.transcriptEvents = [{ turnId: "c-turn-1", item: { id: "te-1", type: "contextCompaction", status: "completed", completed: true } }];
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "待回退消息");

            // [R2-BUG09] 推送无关第三线程事件：不得串入当前面板 DOM
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: OTHER_THREAD_ID, turn: { id: "other-t2", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/started",
              params: {
                threadId: OTHER_THREAD_ID,
                turnId: "other-t2",
                item: { id: "other-a2", type: "agentMessage", status: "inProgress", text: "" },
              },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: OTHER_THREAD_ID, turnId: "other-t2", itemId: "other-a2", delta: "第三线程串页毒丸" },
            });
            mock.pushEvent({
              method: "turn/completed",
              params: { threadId: OTHER_THREAD_ID, turn: { id: "other-t2", status: "completed" } },
            });
            // 等待后台第三线程完成轮次在侧栏落盘 .thread-state.unread（同 WS 有序，至此前面所有第三方事件均已处理完毕）
            await h.waitFor(`Boolean(document.querySelector('#sidebar-content .thread-row[data-thread-id="${OTHER_THREAD_ID}"] .thread-state.unread'))`);
            const afterOther = await cdp.eval(`document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || ""`);
            assert.ok(!afterOther.includes("第三线程串页毒丸"), `[${target.label}][R2-BUG09] 无关线程事件不得泄漏到当前面板`);

            // [R2-BUG10] 后台第三线程完成后侧栏标 .thread-state.unread；同时前台可见且贴底的当前线程完成轮次后 liveStore 不得误标 unread
            const otherUnread = await cdp.eval(`(() => {
        return Boolean(document.querySelector('#sidebar-content .thread-row[data-thread-id="${OTHER_THREAD_ID}"] .thread-state.unread'));
      })()`);
            assert.equal(otherUnread, true, `[${target.label}][R2-BUG10] 后台完成轮次必须在侧栏渲染 .thread-state.unread`);
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "c-fg-read", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/completed",
              params: {
                threadId: CODEX_PARITY_ID,
                turnId: "c-fg-read",
                item: { id: "c-fg-a", type: "agentMessage", status: "completed", text: "前台已读轮次" },
              },
            });
            mock.pushEvent({
              method: "turn/completed",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "c-fg-read", status: "completed" } },
            });
            await h.waitFor(`(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("前台已读轮次")`);
            if (target.mode === "main") {
              const fgStoreUnread = await cdp.eval(`(async () => {
          const ls = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const store = ls.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
          return store?.thread?.priority?.attentionState === "unread" || store?.thread?.hasUnreadTurn === true;
        })()`);
              assert.equal(fgStoreUnread, false, `[${target.label}][R2-BUG10] 前台可见且贴底的会话完成轮次后不得在 liveStore 误标未读`);
            }

            // [R1-BUG5] 较新的 WS thread/queue/changed (rev=5) 不得被过时的 /api/read/thread (rev=1) 覆写回旧队列
            mock.state.onReadThread = async body => {
              if (body.threadId !== CODEX_PARITY_ID) return null;
              const base = { ...codexEntry };
              delete base.turns;
              return {
                status: 200,
                body: {
                  thread: {
                    ...base,
                    queueEpoch: "ep-q",
                    queueRevision: 1,
                    queuedMessages: [{ id: "q-old", prompt: "旧排队消息-rev1" }],
                  },
                },
              };
            };
            mock.pushEvent({
              method: "thread/queue/changed",
              params: {
                threadId: CODEX_PARITY_ID,
                queueEpoch: "ep-q",
                queueRevision: 5,
                queuedMessages: [{ id: "q-new", prompt: "最新排队消息-rev5" }],
              },
            });
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".queued-area")?.textContent || "").includes("最新排队消息-rev5")`,
            );
            // 触发一次读线程（推送 remote/sidebarChanged 并执行真实 reloadThread）让旧快照 rev=1 返回并被版本守卫拒绝
            mock.pushEvent({ method: "remote/sidebarChanged", params: { threadId: CODEX_PARITY_ID, title: "对等核心线程" } });
            await cdp.eval(`(async () => {
            const reg = await import("/core/pane-registry.js");
            const pane = ${JSON.stringify(target.mode)} === "side"
              ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
              : reg.getMainConversationPane();
            await pane?.reloadThread?.();
          })()`);
            const qText = await cdp.eval(`document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".queued-area")?.textContent || ""`);
            assert.ok(qText.includes("最新排队消息-rev5"), `[${target.label}][R1-BUG5] 较新队列 rev=5 不得被旧线程快照 rev=1 覆盖`);
            assert.ok(!qText.includes("旧排队消息-rev1"), `[${target.label}][R1-BUG5] 旧队列内容不得回流`);
            mock.state.onReadThread = null;
            // 清空队列以便后续步骤干净
            mock.pushEvent({
              method: "thread/queue/changed",
              params: { threadId: CODEX_PARITY_ID, queueEpoch: "ep-q", queueRevision: 6, queuedMessages: [] },
            });

            // [R2-BUG07] + [R1-BUG6] remote/threadReverted 立即清除被回退轮次，且 history 刷新干净替换 transcriptEvents 不重复
            codexEntry.turns = codexEntry.turns.filter(turn => turn.id !== "c-turn-revert");
            codexEntry.transcriptEvents = [{ turnId: "c-turn-1", item: { id: "te-2", type: "contextCompaction", status: "completed", completed: true } }];
            mock.pushEvent({ method: "remote/threadReverted", params: { threadId: CODEX_PARITY_ID } });
            await h.waitFor(`(() => {
        const text = document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "";
        return !text.includes("待回退消息") && text.includes("保留基底消息");
      })()`);
            const afterRevert = await cdp.eval(`document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || ""`);
            assert.ok(!afterRevert.includes("待回退消息"), `[${target.label}][R2-BUG07] 被回退轮次不得残留`);
            assert.ok(afterRevert.includes("保留基底消息"), `[${target.label}][R2-BUG07] 回退后保留轮次必须继续可见`);
            assert.equal(cdp.exceptions.length, 0, `[${target.label}] Suite 5 不得有异常：${cdp.exceptions.join(" | ")}`);
          }
        },
        { weight: 6 },
      );

    // =========================================================================
    // [Suite 7] PC 双面板同屏隔离 + 手机登出清理（R1-BUG3, R2-BUG05/08, R3-BUG3/4）
    // =========================================================================
    if (shouldRun("Suite7"))
      subtest(
        "[Suite 7][R1-BUG3][R2-BUG05/08][R3-BUG3/4] 双面板同屏零抢焦点、登出清租约与清双附件、后台中断读与故障隔离（PC + 手机）",
        async ({ cdp, mock, h }) => {
          // --- 7A. PC 双面板同屏（1280×860） ---
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[0]);
          const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          const mainSel = `main.conversation[data-pane-mode="main"][data-thread-id=${JSON.stringify(PARENT_ID)}]`;

          // [R3-BUG4 方向 1] 主面板发起异步提示词优化 → 立即聚焦侧边输入框并把光标放到偏移 3 → 主面板异步完成后侧边焦点与选区纹丝不动
          let releaseMainOpt = null;
          let mainOptStartedResolve = null;
          const mainOptStarted = new Promise(resolve => {
            mainOptStartedResolve = resolve;
          });
          mock.state.onOptimizeAction = async (body, requestId) => {
            mainOptStartedResolve();
            await new Promise(resolve => {
              releaseMainOpt = resolve;
            });
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: { ok: true, state: "completed", text: `主面板已优化：${body.input}`, totalTokens: 20 },
              },
            };
          };
          await h.setPromptText(mainSel, "主待优化");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${mainSel} .prompt-optimize-button`)})?.disabled === false`);
          await cdp.clickSelector(`${mainSel} .prompt-optimize-button`);
          let mainOptTimer = null;
          try {
            await Promise.race([
              mainOptStarted,
              new Promise((_, rej) => {
                mainOptTimer = setTimeout(() => rej(new Error("主面板 optimizePrompt 未触发")), 4000);
              }),
            ]);
          } finally {
            clearTimeout(mainOptTimer);
          }

          // 聚焦侧边输入框、键入文本并用统一编辑器选区接口设置非折叠选区区间 [1, 4]
          const preSideSel = await cdp.eval(`(async () => {
      const pe = await import("/features/composer/prompt-editor.js");
      const p = document.querySelector(${JSON.stringify(`${sideSel} .prompt-editor`)});
      p.focus();
      p.value = "侧边输入不变";
      p.dispatchEvent(new Event("input", { bubbles: true }));
      pe.setPromptSelection(p, 1, 4);
      const noticeEl = document.getElementById("notice");
      if (noticeEl) noticeEl.textContent = "";
      return { start: p.selectionStart, end: p.selectionEnd };
    })()`);
          assert.deepEqual(preSideSel, { start: 1, end: 4 }, "侧边输入框前置选区必须成功定位在 [1, 4]");
          releaseMainOpt();
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${mainSel} .prompt-editor`)})?.value || "").includes("主面板已优化") && (document.getElementById("notice")?.textContent || "").includes("提示词已优化")`,
          );
          const focusAfterMainOpt = await cdp.eval(`(() => {
      const sidePrompt = document.querySelector(${JSON.stringify(`${sideSel} .prompt-editor`)});
      return {
        activeIsSide: document.activeElement === sidePrompt,
        sideVal: sidePrompt?.value || "",
        selStart: sidePrompt?.selectionStart ?? -1,
        selEnd: sidePrompt?.selectionEnd ?? -1
      };
    })()`);
          assert.equal(focusAfterMainOpt.activeIsSide, true, "[PC][R3-BUG4] 主面板异步优化完成后绝不得从侧边输入框抢走焦点");
          assert.equal(focusAfterMainOpt.sideVal, "侧边输入不变", "[PC][R3-BUG4] 主面板异步优化不得改写侧边输入框文本");
          assert.deepEqual([focusAfterMainOpt.selStart, focusAfterMainOpt.selEnd], [1, 4], "[PC][R3-BUG4] 主面板异步优化不得破坏侧边非折叠选区 [1, 4]");

          // [R3-BUG4 方向 2] 侧边面板发起异步提示词优化 → 立即聚焦主面板输入框并设置非折叠选区 [1, 4] → 侧边完成后主面板焦点与选区纹丝不动
          let releaseSideOpt = null;
          let sideOptStartedResolve = null;
          const sideOptStarted = new Promise(resolve => {
            sideOptStartedResolve = resolve;
          });
          mock.state.onOptimizeAction = async (body, requestId) => {
            sideOptStartedResolve();
            await new Promise(resolve => {
              releaseSideOpt = resolve;
            });
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: { ok: true, state: "completed", text: `侧边已优化：${body.input}`, totalTokens: 20 },
              },
            };
          };
          await h.setPromptText(sideSel, "侧待优化");
          await h.waitFor(`document.querySelector(${JSON.stringify(`${sideSel} .prompt-optimize-button`)})?.disabled === false`);
          await cdp.clickSelector(`${sideSel} .prompt-optimize-button`);
          let sideOptTimer = null;
          try {
            await Promise.race([
              sideOptStarted,
              new Promise((_, rej) => {
                sideOptTimer = setTimeout(() => rej(new Error("侧边面板 optimizePrompt 未触发")), 4000);
              }),
            ]);
          } finally {
            clearTimeout(sideOptTimer);
          }

          const preMainSel = await cdp.eval(`(async () => {
      const pe = await import("/features/composer/prompt-editor.js");
      const p = document.querySelector(${JSON.stringify(`${mainSel} .prompt-editor`)});
      p.focus();
      p.value = "主区输入不变";
      p.dispatchEvent(new Event("input", { bubbles: true }));
      pe.setPromptSelection(p, 1, 4);
      const noticeEl = document.getElementById("notice");
      if (noticeEl) noticeEl.textContent = "";
      return { start: p.selectionStart, end: p.selectionEnd };
    })()`);
          assert.deepEqual(preMainSel, { start: 1, end: 4 }, "主面板输入框前置选区必须成功定位在 [1, 4]");
          releaseSideOpt();
          await h.waitFor(
            `(document.querySelector(${JSON.stringify(`${sideSel} .prompt-editor`)})?.value || "").includes("侧边已优化") && (document.getElementById("notice")?.textContent || "").includes("提示词已优化")`,
          );
          const focusAfterSideOpt = await cdp.eval(`(() => {
      const mainPrompt = document.querySelector(${JSON.stringify(`${mainSel} .prompt-editor`)});
      return {
        activeIsMain: document.activeElement === mainPrompt,
        mainVal: mainPrompt?.value || "",
        selStart: mainPrompt?.selectionStart ?? -1,
        selEnd: mainPrompt?.selectionEnd ?? -1
      };
    })()`);
          assert.equal(focusAfterSideOpt.activeIsMain, true, "[PC][R3-BUG4] 侧边面板异步优化完成后绝不得从主面板输入框抢走焦点");
          assert.equal(focusAfterSideOpt.mainVal, "主区输入不变", "[PC][R3-BUG4] 侧边面板异步优化不得改写主面板输入框文本");
          assert.deepEqual([focusAfterSideOpt.selStart, focusAfterSideOpt.selEnd], [1, 4], "[PC][R3-BUG4] 侧边面板异步优化不得破坏主面板非折叠选区 [1, 4]");
          mock.state.onOptimizeAction = null;

          // [R2-BUG05] 双面板诊断零分发异常与零订阅异常
          const diagBeforeLogout = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const model = await import("/features/conversation/session-model.js");
      const cap = await import("/features/session/capabilities.js");
      const st = await import("/core/state.js");
      const scope = cap.privateInputScope(st.session);
      const mp = reg.getMainConversationPane();
      return {
        scope,
        dispatchErrors: mp?.getDiagnostics?.()?.dispatchErrors?.length ?? -1,
        subscriberErrors: mp?.getDiagnostics?.()?.subscriberErrors?.length ?? -1,
        mainLease: model.getSessionLeaseCount(scope, ${JSON.stringify(PARENT_ID)}),
        sideLease: model.getSessionLeaseCount(scope, ${JSON.stringify(CODEX_PARITY_ID)}),
      };
    })()`);
          assert.equal(diagBeforeLogout.dispatchErrors, 0, "[PC][R2-BUG05] 双面板事件分发不得产生异常");
          assert.equal(diagBeforeLogout.subscriberErrors, 0, "[PC][R2-BUG05] SessionModel 订阅不得产生异常");
          assert.ok(diagBeforeLogout.mainLease >= 1 && diagBeforeLogout.sideLease >= 1, "[PC][R1-BUG3] 登出前主/侧面板均应持有租约");

          // [R2-BUG08] visibilitychange(hidden) 中断在途读取
          let abortedOnHide = false;
          let releaseHistoryGate = null;
          const holdHistoryGate = new Promise(resolve => {
            releaseHistoryGate = resolve;
          });
          mock.state.onReadHistory = async () => {
            await holdHistoryGate;
            return null;
          };
          let hidAborted = null;
          try {
            await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        const main = reg.getMainConversationPane();
        window.__s7PendingHistoryReads = [side?.loadHistory?.(false), main?.loadHistory?.(false)];
      })()`);
            await h.waitFor(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        const main = reg.getMainConversationPane();
        return side?.hasInFlightRead?.() === true && main?.hasInFlightRead?.() === true;
      })()`);
            hidAborted = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const side = reg.getSideConversationPanes()[0];
        const main = reg.getMainConversationPane();
        const inFlightBefore = side?.hasInFlightRead?.() === true;
        const mainInFlightBefore = main?.hasInFlightRead?.() === true;
        side?.handlePageVisibilityChange?.(false);
        main?.abortReads?.("页面进入后台");
        const inFlightAfter = side?.hasInFlightRead?.() === true;
        const mainInFlightAfter = main?.hasInFlightRead?.() === true;
        await Promise.allSettled(window.__s7PendingHistoryReads || []);
        delete window.__s7PendingHistoryReads;
        return { inFlightBefore, inFlightAfter, mainInFlightBefore, mainInFlightAfter };
      })()`);
          } finally {
            releaseHistoryGate?.();
            mock.state.onReadHistory = null;
          }
          assert.equal(hidAborted.inFlightBefore, true, "[PC][R2-BUG08] 切后台前侧边必须确有在途读取");
          assert.equal(hidAborted.mainInFlightBefore, true, "[PC][R2-BUG08] 切后台前主面板必须确有在途读取");
          abortedOnHide = !hidAborted.inFlightAfter && !hidAborted.mainInFlightAfter;
          assert.equal(abortedOnHide, true, "[PC][R2-BUG08] 页面进入后台时必须中止主/侧全部在途读取");

          // [R1-BUG3] + [R3-BUG3] + [M2] 给主面板与侧边面板分别添加图片附件，验证实例级内存隔离后再触发未授权登出（remote/unauthorized）
          await h.attachTinyImageToPane(mainSel, "main-pic.png");
          const attIsolationMid = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const main = reg.getMainConversationPane();
      const side = reg.getSideConversationPanes()[0];
      return {
        mainMem: main?.attachments?.snapshot?.().map(x => x.name) || [],
        sideMem: side?.attachments?.snapshot?.().map(x => x.name) || [],
        sameController: Boolean(main?.attachments && main.attachments === side?.attachments),
      };
    })()`);
          assert.equal(attIsolationMid.sameController, false, "[PC][M2] 主面板与侧边面板必须持有独立的附件控制器实例");
          assert.deepEqual(attIsolationMid.mainMem, ["main-pic.png"], "[PC][M2] 给主面板添加附件后主面板内存快照应仅含 main-pic.png");
          assert.deepEqual(attIsolationMid.sideMem, [], "[PC][M2] 给主面板添加附件绝不得泄漏到侧边面板");
          await h.attachTinyImageToPane(sideSel, "side-pic.png");
          const attIsolationBoth = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const main = reg.getMainConversationPane();
      const side = reg.getSideConversationPanes()[0];
      window.__m2MainAttCtrl = main?.attachments || null;
      window.__m2SideAttCtrl = side?.attachments || null;
      return {
        mainMem: main?.attachments?.snapshot?.().map(x => x.name) || [],
        sideMem: side?.attachments?.snapshot?.().map(x => x.name) || [],
      };
    })()`);
          assert.deepEqual(attIsolationBoth.mainMem, ["main-pic.png"], "[PC][M2] 给侧边添加附件绝不得污染主面板附件列表");
          assert.deepEqual(attIsolationBoth.sideMem, ["side-pic.png"], "[PC][M2] 侧边附件内存快照应仅含 side-pic.png");

          mock.state.authenticated = false;
          mock.pushEvent({ method: "remote/unauthorized", params: {} });
          await h.waitFor(`(async () => {
      const model = await import("/features/conversation/session-model.js");
      const m = model.getSessionLeaseCount(${JSON.stringify(diagBeforeLogout.scope)}, ${JSON.stringify(PARENT_ID)});
      const s = model.getSessionLeaseCount(${JSON.stringify(diagBeforeLogout.scope)}, ${JSON.stringify(CODEX_PARITY_ID)});
      return m === 0 && s === 0;
    })()`);
          const afterLogout = await cdp.eval(`(async () => {
      const ls = await import("/features/conversation/live-store.js");
      return {
        mainAtts: document.querySelectorAll(${JSON.stringify(`${mainSel} .composer-attachment, ${mainSel} .attachment-item`)}).length,
        sideAtts: document.querySelectorAll(${JSON.stringify(`${sideSel} .composer-attachment, ${sideSel} .attachment-item`)}).length,
        mainMemAfter: window.__m2MainAttCtrl?.snapshot?.().length ?? -1,
        sideMemAfter: window.__m2SideAttCtrl?.snapshot?.().length ?? -1,
        dockHidden: document.querySelector(".workspace-reader")?.hidden !== false,
        liveStoreCount: ls.liveThreadStoreCount(${JSON.stringify(diagBeforeLogout.scope)}),
      };
    })()`);
          assert.equal(afterLogout.mainAtts, 0, "[PC][R3-BUG3] 登出后主面板附件 DOM 必须清零");
          assert.equal(afterLogout.sideAtts, 0, "[PC][R3-BUG3] 登出后侧边面板附件 DOM 必须清零");
          assert.equal(afterLogout.mainMemAfter, 0, "[PC][M2] 登出后主面板附件控制器内存快照必须清零");
          assert.equal(afterLogout.sideMemAfter, 0, "[PC][M2] 登出后侧边面板附件控制器内存快照必须清零");
          assert.equal(afterLogout.dockHidden, true, "[PC][R2-BUG08] 登出/授权失效后必须释放侧边标签面板");
          assert.equal(afterLogout.liveStoreCount, 0, "[PC][4A-P1-4] 登出销毁面板绝不得将敏感会话复活写回 liveStore");
          assert.equal(cdp.exceptions.length, 0, `[PC] Suite 7A 不得有异常：${cdp.exceptions.join(" | ")}`);

          // --- 7B. 手机宽度（390×844）登出清租约与清附件 ---
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[2]);
          const mobMainSel = await h.openThreadInTarget(MATRIX_TARGETS[2], PARENT_ID, "父会话初始正文");
          const mobScope = await cdp.eval(`(async () => {
      const cap = await import("/features/session/capabilities.js");
      const st = await import("/core/state.js");
      return cap.privateInputScope(st.session);
    })()`);
          await h.attachTinyImageToPane(mobMainSel, "mobile-pic.png");
          mock.state.authenticated = false;
          mock.pushEvent({ method: "remote/unauthorized", params: {} });
          await h.waitFor(`(async () => {
      const model = await import("/features/conversation/session-model.js");
      return model.getSessionLeaseCount(${JSON.stringify(mobScope)}, ${JSON.stringify(PARENT_ID)}) === 0;
    })()`);
          const mobAtts = await cdp.eval(
            `document.querySelectorAll(${JSON.stringify(`${mobMainSel} .composer-attachment, ${mobMainSel} .attachment-item`)}).length`,
          );
          assert.equal(mobAtts, 0, "[Mobile][R3-BUG3] 手机端登出后主面板附件必须清零");
          assert.equal(cdp.exceptions.length, 0, `[Mobile] Suite 7B 不得有异常：${cdp.exceptions.join(" | ")}`);
        },
        { weight: 1 },
      );

    if (shouldRun("Suite8"))
      subtest(
        "[M1] 临时侧边 404 过期保留正文并可续读历史，持久侧边 503 notLoaded 不误判过期（PC/手机真浏览器回归）",
        async ({ cdp, mock, h }) => {
          // --- 8A. PC 侧边面板：活跃临时侧边遇中文 404 进过期态、保留已有正文并可续读历史 ---
          mock.resetThreads();
          mock.state.threads.get(CODEX_PARITY_ID).ephemeral = true;
          await h.bootPage(MATRIX_TARGETS[1]);
          const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          await h.setPromptText(sideSel, "过期前保留草稿");
          mock.state.onReadThread = body => (body.threadId === CODEX_PARITY_ID ? { status: 404, body: { ok: false, message: "会话已关闭或不存在" } } : null);
          await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const side = reg.getSideConversationPanes()[0];
      await side?.reloadThread?.();
    })()`);
          await h.waitFor(`(() => {
      const b = document.querySelector(${JSON.stringify(`${sideSel} .side-thread-expired-banner`)});
      return Boolean(b && !b.hidden);
    })()`);
          const afterExpire = await cdp.eval(`(() => {
      const root = document.querySelector(${JSON.stringify(sideSel)});
      const form = root?.querySelector("form");
      const banner = root?.querySelector(".side-thread-expired-banner");
      const text = root?.querySelector(".messages")?.textContent || "";
      const draftVal = root?.querySelector(".prompt-editor")?.value || "";
      return {
        formHidden: form?.hidden === true,
        bannerVisible: Boolean(banner && !banner.hidden),
        hasPrevText: text.includes("保留基底消息"),
        draftVal,
      };
    })()`);
          assert.equal(afterExpire.formHidden, true, "[PC][M1] 临时侧边 404 过期后输入框必须隐藏");
          assert.equal(afterExpire.bannerVisible, true, "[PC][M1] 临时侧边 404 过期后必须显示过期横幅");
          assert.equal(afterExpire.hasPrevText, true, "[PC][M1] 临时侧边 404 过期不得清除已保留正文");
          assert.equal(afterExpire.draftVal, "过期前保留草稿", "[PC][M1] 临时侧边 404 过期必须保留未发送草稿");

          // 过期后仍可续读服务保留的新历史
          mock.state.onReadThread = null;
          mock.state.threads.get(CODEX_PARITY_ID).turns.push({
            id: "ephem-late-turn",
            status: "completed",
            items: [{ id: "ephem-late-msg", type: "agentMessage", status: "completed", text: "过期后补读到的最终回复" }],
          });
          await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const side = reg.getSideConversationPanes()[0];
      await side?.loadHistory?.(false);
    })()`);
          await h.waitFor(`(document.querySelector(${JSON.stringify(`${sideSel} .messages`)})?.textContent || "").includes("过期后补读到的最终回复")`);

          // --- 8B. PC 侧边面板：持久侧边 503 thread not loaded 绝不误判过期 ---
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[1]);
          const persistSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          mock.state.onReadHistory = body =>
            body.threadId === CODEX_PARITY_ID ? { status: 503, body: { ok: false, message: `thread not loaded: ${CODEX_PARITY_ID}` } } : null;
          await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const side = reg.getSideConversationPanes()[0];
      await side?.loadHistory?.(false);
    })()`);
          const afterPersist503 = await cdp.eval(`(() => {
      const root = document.querySelector(${JSON.stringify(persistSel)});
      const form = root?.querySelector("form");
      const banner = root?.querySelector(".side-thread-expired-banner");
      const text = root?.querySelector(".messages")?.textContent || "";
      return { formHidden: form?.hidden === true, bannerHidden: banner ? banner.hidden === true : true, hasPrevText: text.includes("保留基底消息") };
    })()`);
          assert.equal(afterPersist503.formHidden, false, "[PC][M1] 持久侧边 503 notLoaded 不得隐藏输入框");
          assert.equal(afterPersist503.bannerHidden, true, "[PC][M1] 持久侧边 503 notLoaded 不得显示过期横幅");
          assert.equal(afterPersist503.hasPrevText, true, "[PC][M1] 持久侧边 503 notLoaded 必须保留正文");
          mock.state.onReadHistory = null;

          // --- 8C. 手机宽度：整页临时侧边收到 404 进入过期态、隐藏 #composer 并保留正文 ---
          mock.resetThreads();
          mock.state.threads.get(CODEX_PARITY_ID).ephemeral = true;
          await h.bootPage(MATRIX_TARGETS[3]);
          const mobSideSel = await h.openThreadInTarget(MATRIX_TARGETS[3], CODEX_PARITY_ID, "保留基底消息");
          mock.state.onReadThread = body => (body.threadId === CODEX_PARITY_ID ? { status: 404, body: { ok: false, message: "会话已关闭或不存在" } } : null);
          await cdp.eval(`(async () => {
      const hist = await import("/features/conversation/history.js");
      await hist.reloadThread();
    })()`);
          await h.waitFor(`document.querySelector("#side-thread-expired")?.hidden === false`);
          const mobExpired = await cdp.eval(`(() => ({
      composerHidden: document.querySelector("#composer")?.hidden === true,
      bannerVisible: document.querySelector("#side-thread-expired")?.hidden === false,
      hasPrevText: (document.querySelector(${JSON.stringify(`${mobSideSel} .messages, #messages`)})?.textContent || "").includes("保留基底消息"),
    }))()`);
          assert.equal(mobExpired.composerHidden, true, "[Mobile][M1] 手机整页临时侧边 404 过期后 #composer 必须隐藏");
          assert.equal(mobExpired.bannerVisible, true, "[Mobile][M1] 手机整页临时侧边 404 过期后必须显示过期提示");
          assert.equal(mobExpired.hasPrevText, true, "[Mobile][M1] 手机整页临时侧边 404 过期不得清除已保留正文");
          mock.state.onReadThread = null;
          assert.equal(cdp.exceptions.length, 0, `[M1] Suite 8 不得有异常：${cdp.exceptions.join(" | ")}`);
        },
        { weight: 3 },
      );

    if (shouldRun("Suite9"))
      subtest(
        "[M2] 主会话 6 字段单源态、侧栏点击自动聚焦、跨面板选区保护、新建草稿键隔离与用量浮层内部交互回归",
        async ({ cdp, mock, h }) => {
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[0]);

          // --- 9A. PC 侧栏真实点击切换会话 -> 主面板输入框自动聚焦（验证 M2-P0-5 canPaneTakeFocus 不拦截侧栏按钮） ---
          // 先切到另一会话，避免跨用例 IndexedDB 的 last-view 缓存让目标会话已处于选中态而落入“同会话再点不切焦点”快速路径。
          await h.openThreadInTarget(MATRIX_TARGETS[0], OTHER_THREAD_ID, "无关会话初始文本");
          const rowSel = `#sidebar-content .thread-row[data-thread-id=${JSON.stringify(PARENT_ID)}]`;
          await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(rowSel)}))`);
          await cdp.clickSelector(rowSel);
          await h.waitFor(`(() => {
      const main = document.querySelector("main.conversation");
      const prompt = main?.querySelector(".prompt-editor");
      return Boolean(main?.dataset.threadId === ${JSON.stringify(PARENT_ID)} && prompt && document.activeElement === prompt);
    })()`);

          // --- 9B. 主会话 6 字段单源态：模型菜单改选同步到 readMainComposerState + 目标与定时互斥 + 新建草稿键含实例/后端 ---
          const mainSel = await h.openThreadInTarget(MATRIX_TARGETS[0], PARENT_ID, "父会话初始正文");
          await cdp.clickSelector(`${mainSel} .model-button`);
          await h.waitFor(
            `!document.querySelector(${JSON.stringify(`${mainSel} .model-settings`)})?.hidden && document.querySelectorAll(${JSON.stringify(`${mainSel} .model-settings .model-option`)}).length >= 2`,
          );
          await cdp.clickSelector(`${mainSel} .model-settings button[data-choice-key="model:gpt-5.4-mini"]`);
          await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          return reg.getMainConversationPane()?.composer?.state?.selectedModel === "gpt-5.4-mini";
        })()`);
          const singleSourceModel = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const main = reg.getMainConversationPane();
      const view = reg.readMainComposerState();
      return {
        paneModel: main?.composer?.state?.selectedModel || "",
        viewModel: view.selectedModel,
        paneVer: main?.composer?.state?.modelChoiceVersion ?? -1,
        viewVer: view.modelChoiceVersion,
      };
    })()`);
          assert.equal(singleSourceModel.paneModel, "gpt-5.4-mini", "[M2-P0-1] 选模型后主面板 state.selectedModel 应立即更新");
          assert.equal(singleSourceModel.viewModel, "gpt-5.4-mini", "[M2-P0-1] readMainComposerState().selectedModel 必须与主面板单源一致");
          assert.equal(singleSourceModel.viewVer, singleSourceModel.paneVer, "[M2-P0-1] modelChoiceVersion 必须单源一致");
          assert.ok(singleSourceModel.viewVer >= 1, "[M2-P0-1] 选模型后 modelChoiceVersion 应递增");

          // 目标模式与定时发送互斥（验证 scheduled-message.js 读单源 selectedGoal 拦截打开弹窗）
          const goalScheduleExclusion = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const sched = await import("/features/composer/scheduled-message.js");
      const main = reg.getMainConversationPane();
      main.composer.state.selectedGoal = "goal-parity-1";
      sched.openScheduledMessagePicker();
      const blockedWhenGoal = !document.querySelector("#scheduled-send-dialog")?.open;
      main.composer.state.selectedGoal = null;
      const futureMs = Date.now() + 3600_000;
      main.composer.state.selectedScheduledAt = futureMs;
      sched.openScheduledMessagePicker();
      const openedWhenNoGoal = document.querySelector("#scheduled-send-dialog")?.open === true;
      document.querySelector("#scheduled-send-dialog")?.close?.();
      main.composer.state.selectedScheduledAt = null;
      return { blockedWhenGoal, openedWhenNoGoal };
    })()`);
          assert.equal(
            goalScheduleExclusion.blockedWhenGoal,
            true,
            "[M2-P0-1] 目标模式激活时 scheduled-message.js 必须读到主面板单源 selectedGoal 并阻止定时弹窗",
          );
          assert.equal(goalScheduleExclusion.openedWhenNoGoal, true, "[M2-P0-1] 取消目标模式后定时发送弹窗可正常打开");

          // --- 9C. 非聚焦面板直接调 setPromptSelection 不篡改聚焦面板 [1, 4] 非折叠选区（M2-P1-13） ---
          const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          await h.setPromptText(mainSel, "main-alpha");
          await h.setPromptText(sideSel, "abcdef");
          const selectionGuard = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const editor = await import("/features/composer/prompt-editor.js");
      const main = reg.getMainConversationPane();
      const side = reg.getSideConversationPanes()[0];
      const mp = main.refs.prompt;
      const sp = side.refs.prompt;
      // 聚焦侧边面板并建立非折叠选区 [1, 4] ("bcd")
      sp.focus();
      reg.setFocusedConversationPane(side);
      editor.setPromptSelection(sp, 1, 4);
      const beforeText = window.getSelection()?.toString() || "";
      // 对非聚焦的主面板直接调用 setPromptSelection，必须被拦截且不破坏侧边选区
      editor.setPromptSelection(mp, 0, 4);
      const afterSideText = window.getSelection()?.toString() || "";
      const activeStillSide = document.activeElement === sp;
      // 反方向：聚焦主面板并建立 [1, 5] ("ain-")，对非聚焦侧边调用 setPromptSelection
      mp.focus();
      reg.setFocusedConversationPane(main);
      editor.setPromptSelection(mp, 1, 5);
      const beforeMainText = window.getSelection()?.toString() || "";
      editor.setPromptSelection(sp, 0, 3);
      const afterMainText = window.getSelection()?.toString() || "";
      const activeStillMain = document.activeElement === mp;
      return { beforeText, afterSideText, activeStillSide, beforeMainText, afterMainText, activeStillMain };
    })()`);
          assert.equal(selectionGuard.beforeText, "bcd", "[M2-P1-13] 前置：侧边面板选区应为 bcd");
          assert.equal(selectionGuard.afterSideText, "bcd", "[M2-P1-13] 主面板非聚焦调用 setPromptSelection 不得篡改侧边面板非折叠选区");
          assert.equal(selectionGuard.activeStillSide, true, "[M2-P1-13] 侧边焦点应保持不变");
          assert.equal(selectionGuard.beforeMainText, "ain-", "[M2-P1-13] 前置：主面板选区应为 ain-");
          assert.equal(selectionGuard.afterMainText, "ain-", "[M2-P1-13] 侧边非聚焦调用 setPromptSelection 不得篡改主面板非折叠选区");
          assert.equal(selectionGuard.activeStillMain, true, "[M2-P1-13] 主面板焦点应保持不变");

          // --- 9D. 新建会话统一共用单一草稿键 $new（对齐 Codex App 方案 B，切换实例保留正文与附件） ---
          const newDraftIsolation = await cdp.eval(`(async () => {
      const reg = await import("/core/pane-registry.js");
      const sel = await import("/features/conversation/selection.js");
      const nc = await import("/features/composer/new-chat.js");
      const theme = await import("/features/appearance/theme.js");
      theme.appearance.sessionInstances = { ...(theme.appearance.sessionInstances || {}), "codex:local": true, "claude:local": true };
      await sel.startNewChat("proj-parity", { focus: false });
      const main = reg.getMainConversationPane();
      const codexKey = main.composer.draftKey();
      nc.setCreationBackend("claude:local");
      const claudeKey = main.composer.draftKey();
      return { codexKey, claudeKey };
    })()`);
          assert.equal(newDraftIsolation.codexKey, "$new", "[M2-P0-2] Codex 新建草稿键应统一为单一 $new（方案 B）");
          assert.equal(newDraftIsolation.claudeKey, "$new", "[M2-P0-2] 切换 Claude 实例后新建草稿键保持单一 $new 以继承正文与附件");

          // --- 9E. Claude 用量浮层点击内部节点不误关，按 Esc 关闭并归还焦点（验证 M2-P0-7） ---
          await h.openThreadInTarget(MATRIX_TARGETS[0], CLAUDE_PARENT_ID, "Claude 父会话正文");
          await h.waitFor(`(() => {
      const btn = document.getElementById("claude-usage");
      return Boolean(btn && !btn.hidden);
    })()`);
          await cdp.clickSelector("#claude-usage");
          await h.waitFor(`Boolean(document.getElementById("claude-usage-tooltip"))`);
          const tipInteraction = await cdp.eval(`(async () => {
      const usage = await import("/features/composer/claude-usage.js");
      const tipNode = usage.claudeUsageState?.tip?.node || document.getElementById("claude-usage-tooltip");
      if (!tipNode) return { opened: false };
      // 在浮层内部派发真实冒泡 pointerdown（触发 overlay-coordinator 的 outside-click 判定）
      const inner = tipNode.querySelector("button, strong, span, div") || tipNode;
      inner.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true, pointerId: 1, button: 0 }));
      const stillOpenAfterInsideClick = Boolean(usage.claudeUsageState?.tip?.node?.isConnected);
      // 派发 Escape 键关闭并检查焦点归还到 #claude-usage
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const closedAfterEsc = !usage.claudeUsageState?.tip;
      const focusReturned = document.activeElement === document.getElementById("claude-usage");
      return { opened: true, stillOpenAfterInsideClick, closedAfterEsc, focusReturned };
    })()`);
          assert.equal(tipInteraction.opened, true, "[M2-P0-7] Claude 用量浮层应成功打开");
          assert.equal(tipInteraction.stillOpenAfterInsideClick, true, "[M2-P0-7] 点击 Claude 用量浮层内部元素不得误关闭浮层");
          assert.equal(tipInteraction.closedAfterEsc, true, "[M2-P0-7] 按 Escape 应关闭 Claude 用量浮层");
          assert.equal(tipInteraction.focusReturned, true, "[M2-P0-7] 按 Escape 关闭后焦点应归还至 #claude-usage");

          // --- 9F. PC 快捷键 Ctrl+Alt+S 创建侧边会话 & 点击侧边标签自动切换焦点 + 加载期间交互取消不迟到抢焦 ---
          await h.openThreadInTarget(MATRIX_TARGETS[0], PARENT_ID, "父会话初始正文");
          const createdSideId = "side-shortcut-focus-1";
          const canceledSideId = "side-shortcut-cancel-2";
          let createSeq = 0;
          let releaseDelayedSideRead = null;
          let delayedSideReadReached = null;
          const delayedSideReadReachedPromise = new Promise(resolve => {
            delayedSideReadReached = resolve;
          });
          const holdDelayedSideRead = new Promise(resolve => {
            releaseDelayedSideRead = resolve;
          });
          mock.state.onAction = async (actionName, body, requestId) => {
            if (actionName !== "createSideThread") return null;
            createSeq += 1;
            const nextId = createSeq === 1 ? createdSideId : canceledSideId;
            const entry = {
              id: nextId,
              title: "新建侧边会话",
              viewKind: "side",
              parentThreadId: body.threadId || PARENT_ID,
              backend: "codex",
              instanceId: "codex:local",
              cwd: "/workspace/parity",
              model: body.model || "gpt-5.4",
              reasoningEffort: body.reasoningEffort || "medium",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: false,
              ephemeral: true,
              sideHistoryVersion: 1,
              capabilities: { subagents: false, sideThreads: true, goalComposer: false, compact: true },
              turns: [],
            };
            mock.state.threads.set(nextId, entry);
            return {
              status: 200,
              body: {
                requestId,
                state: "completed",
                result: {
                  ok: true,
                  parentThreadId: entry.parentThreadId,
                  threadId: nextId,
                  thread: { id: nextId, title: entry.title, ephemeral: true, viewKind: "side", parentThreadId: entry.parentThreadId },
                },
              },
            };
          };
          mock.state.onReadThread = async body => {
            if (body?.threadId === canceledSideId) {
              delayedSideReadReached?.();
              await holdDelayedSideRead;
            }
            return null;
          };
          try {
            // 1) 主会话编辑区获焦时按 Ctrl+Alt+S，创建完成并加载就绪后焦点自动切入新建侧边编辑区
            await cdp.clickSelector("main.conversation .prompt-editor");
            await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
            await cdp.send("Input.dispatchKeyEvent", {
              type: "keyDown",
              modifiers: 3, // Alt (1) + Ctrl (2)
              key: "s",
              code: "KeyS",
              windowsVirtualKeyCode: 83,
              nativeVirtualKeyCode: 83,
            });
            await cdp.send("Input.dispatchKeyEvent", {
              type: "keyUp",
              modifiers: 3,
              key: "s",
              code: "KeyS",
              windowsVirtualKeyCode: 83,
              nativeVirtualKeyCode: 83,
            });
            const createdSideSel = `.workspace-reader-views .conversation-pane[data-pane-mode="side"][data-thread-id=${JSON.stringify(createdSideId)}]`;
            await h.waitFor(`(() => {
        const prompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
        return Boolean(prompt && !prompt.disabled && document.activeElement === prompt);
      })()`);
            const afterShortcut = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const sidePrompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
        const focused = reg.getFocusedConversationPane();
        return {
          activeIsSidePrompt: document.activeElement === sidePrompt,
          focusedMode: focused?.mode || "",
          focusedThreadId: focused?.threadId || "",
        };
      })()`);
            assert.equal(afterShortcut.activeIsSidePrompt, true, "[9F] Ctrl+Alt+S 创建侧边会话后焦点必须自动落入侧边编辑区");
            assert.equal(afterShortcut.focusedMode, "side", "[9F] 侧边编辑区获焦后活动面板必须同步为 side");
            assert.equal(afterShortcut.focusedThreadId, createdSideId, "[9F] 活动面板 threadId 必须指向新建侧边会话");

            // 2) 在侧边输入草稿后点回主会话编辑区，再点击该侧边标签，焦点必须切回侧边编辑区且光标位于末尾
            await h.setPromptText(createdSideSel, "继续编辑草稿");
            await cdp.clickSelector("main.conversation .prompt-editor");
            await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
            await cdp.clickSelector(".workspace-reader-tabs .workspace-reader-tab.selected .workspace-reader-tab-select");
            await h.waitFor(`(() => {
        const prompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
        return Boolean(prompt && document.activeElement === prompt);
      })()`);
            const afterTabClick = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const editor = await import("/features/composer/prompt-editor.js");
        const sidePrompt = document.querySelector(${JSON.stringify(`${createdSideSel} .prompt-editor`)});
        const sel = editor.promptSelection(sidePrompt);
        return {
          activeIsSidePrompt: document.activeElement === sidePrompt,
          focusedThreadId: reg.getFocusedConversationPane()?.threadId || "",
          start: sel?.start ?? -1,
          end: sel?.end ?? -1,
          len: editor.promptPlainText(sidePrompt).length,
        };
      })()`);
            assert.equal(afterTabClick.activeIsSidePrompt, true, "[9F] 主会话聚焦时点击侧边标签必须切焦至侧边编辑区");
            assert.equal(afterTabClick.focusedThreadId, createdSideId, "[9F] 点击侧边标签后活动面板应更新为对应侧边");
            assert.equal(afterTabClick.start, afterTabClick.len, "[9F] 侧边编辑区含草稿时切焦后光标必须位于末尾");
            assert.equal(afterTabClick.end, afterTabClick.len, "[9F] 侧边编辑区含草稿时切焦后应保持折叠末尾光标");

            // 3) 侧边加载等待期间用户主动点回主会话编辑区，取消延迟聚焦后不得迟到抢焦
            await cdp.clickSelector("main.conversation .prompt-editor");
            await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
            await cdp.send("Input.dispatchKeyEvent", {
              type: "keyDown",
              modifiers: 3,
              key: "s",
              code: "KeyS",
              windowsVirtualKeyCode: 83,
              nativeVirtualKeyCode: 83,
            });
            await cdp.send("Input.dispatchKeyEvent", {
              type: "keyUp",
              modifiers: 3,
              key: "s",
              code: "KeyS",
              windowsVirtualKeyCode: 83,
              nativeVirtualKeyCode: 83,
            });
            await delayedSideReadReachedPromise;
            await cdp.clickSelector("main.conversation .prompt-editor");
            await h.waitFor(`document.activeElement === document.querySelector("main.conversation .prompt-editor")`);
            releaseDelayedSideRead?.();
            const canceledSideSel = `.workspace-reader-views .conversation-pane[data-pane-mode="side"][data-thread-id=${JSON.stringify(canceledSideId)}]`;
            await h.waitFor(`(() => {
        const prompt = document.querySelector(${JSON.stringify(`${canceledSideSel} .prompt-editor`)});
        return Boolean(prompt && !prompt.disabled);
      })()`);
            const afterCancelWait = await cdp.eval(`(async () => {
        await new Promise(r => setTimeout(r, 60));
        const mainPrompt = document.querySelector("main.conversation .prompt-editor");
        return { activeStillMain: document.activeElement === mainPrompt };
      })()`);
            assert.equal(afterCancelWait.activeStillMain, true, "[9F] 等待侧边加载期间用户点击主编辑区后，侧边就绪不得迟到抢焦");
          } finally {
            releaseDelayedSideRead?.();
            mock.state.onAction = null;
            mock.state.onReadThread = null;
          }
          assert.equal(cdp.exceptions.length, 0, `[M2] Suite 9 不得有异常：${cdp.exceptions.join(" | ")}`);
        },
        { weight: 2 },
      );

    // =========================================================================
    // [M4-10A] 跨 epoch 迟到快照（事件和回执各一次）：排队区不变，并触发一次权威重读（主/侧 × PC/手机）
    // =========================================================================
    if (shouldRun("Suite10") || shouldRun("Suite10A"))
      subtest(
        "[M4-10A] 跨 epoch 迟到快照（事件与回执各一次）：排队区不变并触发一次权威重读（主/侧 × PC/手机）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            entry.queueEpoch = "ep-live";
            entry.queueRevision = 5;
            entry.queuedMessages = [{ id: "q-keep-1", text: "当前权威排队消息", submission: { status: "queued" } }];
            entry.queuedEdits = [];
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("当前权威排队消息")`,
            );

            // 1) 事件路径：推送跨 epoch 迟到 thread/queue/changed；先挂起权威 /api/read/queue，
            // 在权威响应返回之前断言排队区与 liveStore 未被错 epoch 覆写（杜绝假阳性盲区），再放行并校验总调用次数严格等于 1。
            const readQueueCountBeforeEv = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length;
            const evLogStart = mock.apiLog.length;
            let releaseEvQueueRead = null;
            const holdEvQueueRead = new Promise(resolve => {
              releaseEvQueueRead = resolve;
            });
            mock.state.onReadQueue = async body => {
              if (body.threadId === CODEX_PARITY_ID) await holdEvQueueRead;
              return null;
            };
            mock.pushEvent({
              method: "thread/queue/changed",
              params: {
                threadId: CODEX_PARITY_ID,
                queueEpoch: "ep-stale-ev",
                queueRevision: 99,
                queuedMessages: [{ id: "q-stale-ev", text: "迟到事件错epoch", submission: { status: "queued" } }],
                queuedEdits: [],
              },
            });
            await mock.waitForApi(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID, {
              timeoutMs: 5000,
              fromIndex: evLogStart,
              label: "跨 epoch 事件权威 /api/read/queue",
            });
            let evReloadDelta = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeEv;
            assert.equal(evReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 事件必须立即触发权威 /api/read/queue`);
            // 在权威 /api/read/queue 尚未返回前先检查 DOM/pane/liveStore，证明绝没有先覆写再拉回
            const beforeEvRelease = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const storeMod = await import("/features/conversation/live-store.js");
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        const root = document.querySelector(${JSON.stringify(rootSel)});
        const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
        const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
        return {
          queueText,
          paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
          paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
          liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
          liveEpoch: live?.queueSnapshotVersion?.queueEpoch || null,
        };
      })()`);
            assert.equal(beforeEvRelease.queueText.includes("当前权威排队消息"), true, `[${target.label}][M4-10A] 权威重读返回前排队区必须保持当前权威消息`);
            assert.equal(beforeEvRelease.queueText.includes("迟到事件错epoch"), false, `[${target.label}][M4-10A] 权威重读返回前不得写入错 epoch 文本`);
            assert.deepEqual(beforeEvRelease.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 权威重读返回前面板排队状态不得被错 epoch 覆盖`);
            assert.deepEqual(beforeEvRelease.liveIds, ["q-keep-1"], `[${target.label}][M4-10A] 权威重读返回前 liveStore 排队状态不得被错 epoch 覆盖`);
            assert.equal(beforeEvRelease.paneEpoch, "ep-live", `[${target.label}][M4-10A] 权威重读返回前面板 queueEpoch 必须保持 ep-live`);
            releaseEvQueueRead();
            mock.state.onReadQueue = null;
            // 负断言静默窗：放行权威重读后确认未触发第二次重读且排队状态保持不变
            await new Promise(resolve => setTimeout(resolve, 60));
            evReloadDelta = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeEv;
            const afterEv = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const storeMod = await import("/features/conversation/live-store.js");
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        const root = document.querySelector(${JSON.stringify(rootSel)});
        const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
        const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
        return {
          queueText,
          paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
          paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
          paneRev: pane?.state?.queueSnapshotVersion?.queueRevision ?? null,
          liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
          liveEpoch: live?.queueSnapshotVersion?.queueEpoch || null,
        };
      })()`);
            assert.equal(evReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 事件必须触发恰好 1 次权威 /api/read/queue`);
            assert.equal(afterEv.queueText.includes("当前权威排队消息"), true, `[${target.label}][M4-10A] 跨 epoch 事件后排队区必须保持当前权威消息`);
            assert.equal(afterEv.queueText.includes("迟到事件错epoch"), false, `[${target.label}][M4-10A] 跨 epoch 事件不得写入错 epoch 排队文本`);
            assert.deepEqual(afterEv.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 面板排队状态不得被错 epoch 事件覆盖`);
            assert.deepEqual(afterEv.liveIds, ["q-keep-1"], `[${target.label}][M4-10A] liveStore 排队状态不得被错 epoch 事件覆盖`);
            assert.equal(afterEv.paneEpoch, "ep-live", `[${target.label}][M4-10A] 面板 queueEpoch 必须保持 ep-live`);

            // 2) 回执路径：steerQueued 回执携带跨 epoch 迟到快照（同 epoch 时 steerQueued 不会额外调 /api/read/queue，仅 needsReload 时触发 1 次权威重读）
            // 同样挂起权威 /api/read/queue，先在放行前断言未被错 epoch 覆写，再放行校验严格触发 1 次。
            const readQueueCountBeforeRcpt = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length;
            const rcptLogStart = mock.apiLog.length;
            let releaseRcptQueueRead = null;
            const holdRcptQueueRead = new Promise(resolve => {
              releaseRcptQueueRead = resolve;
            });
            mock.state.onReadQueue = async body => {
              if (body.threadId === CODEX_PARITY_ID) await holdRcptQueueRead;
              return null;
            };
            mock.state.onReceipt = requestId => {
              if (requestId === "rcpt-m4-cross-epoch") {
                return {
                  status: 200,
                  body: {
                    id: requestId,
                    requestId,
                    state: "completed",
                    result: {
                      ok: true,
                      threadId: CODEX_PARITY_ID,
                      messageId: "q-other-steer",
                      queueEpoch: "ep-stale-rcpt",
                      queueRevision: 88,
                      queuedMessages: [{ id: "q-stale-rcpt", text: "回执迟到错epoch", submission: { status: "queued" } }],
                      queuedEdits: [],
                    },
                  },
                };
              }
              return null;
            };
            await cdp.eval(`(async () => {
        const st = await import("/core/state.js");
        const cap = await import("/features/session/capabilities.js");
        const store = await import("/features/conversation/pending-store.js");
        const pendingMod = await import("/features/conversation/pending.js");
        const record = {
          id: "rcpt-m4-cross-epoch",
          action: "steerQueued",
          payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, messageId: "q-other-steer" },
          deviceId: st.session.device.id,
          operationScope: cap.privateInputScope(st.session),
          time: Date.now()
        };
        store.savePending(record);
        await pendingMod.resolvePending(record);
      })()`);
            await mock.waitForApi(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID, {
              timeoutMs: 5000,
              fromIndex: rcptLogStart,
              label: "跨 epoch 回执权威 /api/read/queue",
            });
            let rcptReloadDelta =
              mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeRcpt;
            assert.equal(rcptReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 回执必须立即触发权威 /api/read/queue`);
            const beforeRcptRelease = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const storeMod = await import("/features/conversation/live-store.js");
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        const root = document.querySelector(${JSON.stringify(rootSel)});
        const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
        const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
        return {
          queueText,
          paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
          liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
          paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
        };
      })()`);
            assert.equal(
              beforeRcptRelease.queueText.includes("当前权威排队消息"),
              true,
              `[${target.label}][M4-10A] 回执权威重读返回前排队区必须保持当前权威消息`,
            );
            assert.equal(beforeRcptRelease.queueText.includes("回执迟到错epoch"), false, `[${target.label}][M4-10A] 回执权威重读返回前不得写入错 epoch 内容`);
            assert.deepEqual(beforeRcptRelease.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执权威重读返回前面板排队状态必须不变`);
            assert.deepEqual(beforeRcptRelease.liveIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执权威重读返回前 liveStore 排队状态必须不变`);
            assert.equal(beforeRcptRelease.paneEpoch, "ep-live", `[${target.label}][M4-10A] 回执权威重读返回前 queueEpoch 必须保持 ep-live`);
            releaseRcptQueueRead();
            mock.state.onReadQueue = null;
            // 负断言静默窗：放行权威重读后确认未触发第二次重读且排队状态保持不变
            await new Promise(resolve => setTimeout(resolve, 60));
            rcptReloadDelta = mock.apiLog.filter(x => x.path === "/api/read/queue" && x.body?.threadId === CODEX_PARITY_ID).length - readQueueCountBeforeRcpt;
            const afterRcpt = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const storeMod = await import("/features/conversation/live-store.js");
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        const root = document.querySelector(${JSON.stringify(rootSel)});
        const queueText = (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim();
        const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
        return {
          queueText,
          paneIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
          liveIds: (live?.thread?.queuedMessages || []).map(m => m.id),
          paneEpoch: pane?.state?.queueSnapshotVersion?.queueEpoch || null,
        };
      })()`);
            assert.equal(rcptReloadDelta, 1, `[${target.label}][M4-10A] 跨 epoch 回执必须触发恰好 1 次权威 /api/read/queue`);
            assert.equal(afterRcpt.queueText.includes("当前权威排队消息"), true, `[${target.label}][M4-10A] 跨 epoch 回执后排队区必须保持当前权威消息`);
            assert.equal(afterRcpt.queueText.includes("回执迟到错epoch"), false, `[${target.label}][M4-10A] 跨 epoch 回执不得覆盖为错 epoch 内容`);
            assert.deepEqual(afterRcpt.paneIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执跨 epoch 后面板排队状态必须不变`);
            assert.deepEqual(afterRcpt.liveIds, ["q-keep-1"], `[${target.label}][M4-10A] 回执跨 epoch 后 liveStore 排队状态必须不变`);
            assert.equal(afterRcpt.paneEpoch, "ep-live", `[${target.label}][M4-10A] 回执跨 epoch 后 queueEpoch 必须保持 ep-live`);
            assert.equal(cdp.exceptions.length, 0, `[${target.label}][M4-10A] 不得有异常：${cdp.exceptions.join(" | ")}`);
          }
        },
        { weight: 5 },
      );

    // =========================================================================
    // [M4-10B] 读取或回执更新排队、目标、权限模式后，紧接无关实时事件（thread/tokenUsage/updated）：显示不回退
    // =========================================================================
    if (shouldRun("Suite10") || shouldRun("Suite10B"))
      subtest(
        "[M4-10B] 更新排队、目标、权限模式后紧接无关实时事件不回退（主/侧 × PC/手机）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            mock.state.sessionPermissions = true;
            const entry = mock.state.threads.get(CODEX_PARITY_ID);
            entry.queueEpoch = "ep-norevert";
            entry.queueRevision = 1;
            entry.queuedMessages = [{ id: "q-init", text: "初始排队项", submission: { status: "queued" } }];
            entry.queuedEdits = [];
            entry.goal = null;
            entry.permissionMode = "auto";
            entry.permissionRevision = 1;
            mock.state.threads.get(PARENT_ID).permissionMode = "auto";
            mock.state.threads.get(PARENT_ID).permissionRevision = 1;

            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("初始排队项")`,
            );

            // 1) 通过真实权威读取 /api/read/thread 更新权限模式（侧边按规范无权限按钮，经真实读取验证权限态入面板与 liveStore）
            entry.permissionMode = "full-access";
            entry.permissionRevision = 5;
            await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        await pane.reloadThread();
      })()`);

            // 2) 通过权威 /api/read/queue 更新排队
            entry.queueRevision = 2;
            entry.queuedMessages = [{ id: "q-read-new", text: "权威重读新排队", submission: { status: "queued" } }];
            await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        await pane.reloadQueue();
      })()`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .queued-area, ${rootSel} #queued-area`)})?.textContent || "").includes("权威重读新排队")`,
            );

            // 3) 通过回执写入目标（暂停后续 /api/read/thread 直到无关实时事件派发完成，精准检验 liveStore 同步而非靠 reloadThread 掩盖）
            let releaseThreadRead = null;
            const holdThreadRead = new Promise(resolve => {
              releaseThreadRead = resolve;
            });
            mock.state.onReadThread = async body => {
              if (body.threadId === CODEX_PARITY_ID) await holdThreadRead;
              return null;
            };
            const goalObj = {
              objective: "回执写入的持久目标",
              status: "active",
              createdAt: 1700001000000,
              updatedAt: 1700001000000,
            };
            mock.state.onReceipt = requestId => {
              if (requestId === "rcpt-m4-goal-keep") {
                return {
                  status: 200,
                  body: {
                    id: requestId,
                    requestId,
                    state: "completed",
                    result: {
                      ok: true,
                      threadId: CODEX_PARITY_ID,
                      goalSubmission: {
                        action: "setGoal",
                        phase: "complete",
                        threadId: CODEX_PARITY_ID,
                        firstTurnAccepted: false,
                        goalSet: "succeeded",
                      },
                      goal: goalObj,
                    },
                  },
                };
              }
              return null;
            };
            await cdp.eval(`(async () => {
        const st = await import("/core/state.js");
        const cap = await import("/features/session/capabilities.js");
        const store = await import("/features/conversation/pending-store.js");
        const pendingMod = await import("/features/conversation/pending.js");
        const record = {
          id: "rcpt-m4-goal-keep",
          action: "setGoal",
          payload: { threadId: ${JSON.stringify(CODEX_PARITY_ID)}, prompt: "回执写入的持久目标", goalMode: true },
          draft: { text: "回执写入的持久目标", skills: [], attachments: [], goalMode: true },
          deviceId: st.session.device.id,
          operationScope: cap.privateInputScope(st.session),
          time: Date.now()
        };
        store.savePending(record);
        await pendingMod.resolvePending(record);
      })()`);
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(`${rootSel} .goal-area, ${rootSel} #goal-area`)})?.textContent || "").includes("回执写入的持久目标")`,
            );

            // 4) 紧接推送无关实时事件 thread/tokenUsage/updated（会触发 live-ingest -> pullStateFromLiveStore）
            mock.pushEvent({
              method: "thread/tokenUsage/updated",
              params: {
                threadId: CODEX_PARITY_ID,
                tokenUsage: { last: { totalTokens: 12345 }, modelContextWindow: 200000 },
              },
            });
            await h.waitFor(`(async () => {
        const [reg, storeMod, cap, st] = await Promise.all([
          import("/core/pane-registry.js"),
          import("/features/conversation/live-store.js"),
          import("/features/session/capabilities.js"),
          import("/core/state.js"),
        ]);
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
        return live?.thread?.tokenUsage?.last?.totalTokens === 12345 && pane?.state?.thread?.tokenUsage?.last?.totalTokens === 12345;
      })()`);

            const afterUnrelated = await cdp.eval(`(async () => {
        const reg = await import("/core/pane-registry.js");
        const storeMod = await import("/features/conversation/live-store.js");
        const cap = await import("/features/session/capabilities.js");
        const st = await import("/core/state.js");
        const pane = ${JSON.stringify(target.mode)} === "side"
          ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
          : reg.getMainConversationPane();
        const root = document.querySelector(${JSON.stringify(rootSel)});
        const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(CODEX_PARITY_ID)});
        return {
          queueText: (root?.querySelector(".queued-area, #queued-area")?.textContent || "").trim(),
          goalText: (root?.querySelector(".goal-area, #goal-area")?.textContent || "").trim(),
          paneQueueIds: (pane?.state?.thread?.queuedMessages || []).map(m => m.id),
          liveQueueIds: (live?.thread?.queuedMessages || []).map(m => m.id),
          paneGoal: pane?.state?.thread?.goal?.objective || null,
          liveGoal: live?.thread?.goal?.objective || null,
          panePerm: pane?.state?.thread?.permissionMode || null,
          panePermRev: pane?.state?.thread?.permissionRevision ?? null,
          livePerm: live?.thread?.permissionMode || null,
          liveTokens: live?.thread?.tokenUsage?.last?.totalTokens ?? null,
          paneTokens: pane?.state?.thread?.tokenUsage?.last?.totalTokens ?? null,
        };
      })()`);
            entry.goal = goalObj;
            entry.permissionMode = "full-access";
            entry.permissionRevision = 5;
            releaseThreadRead();
            mock.state.onReadThread = null;

            assert.equal(afterUnrelated.liveTokens, 12345, `[${target.label}][M4-10B] 前置：无关 tokenUsage 事件必须已到达 liveStore`);
            assert.equal(afterUnrelated.paneTokens, 12345, `[${target.label}][M4-10B] 前置：无关 tokenUsage 事件必须已回流到面板`);
            assert.equal(afterUnrelated.queueText.includes("权威重读新排队"), true, `[${target.label}][M4-10B] tokenUsage 事件后排队区显示不得回退`);
            assert.deepEqual(afterUnrelated.paneQueueIds, ["q-read-new"], `[${target.label}][M4-10B] tokenUsage 事件后面板排队状态不得回退`);
            assert.deepEqual(afterUnrelated.liveQueueIds, ["q-read-new"], `[${target.label}][M4-10B] tokenUsage 事件后 liveStore 排队状态不得回退`);
            assert.equal(afterUnrelated.goalText.includes("回执写入的持久目标"), true, `[${target.label}][M4-10B] tokenUsage 事件后目标区显示不得回退`);
            assert.equal(afterUnrelated.paneGoal, "回执写入的持久目标", `[${target.label}][M4-10B] tokenUsage 事件后面板目标状态不得回退`);
            assert.equal(afterUnrelated.liveGoal, "回执写入的持久目标", `[${target.label}][M4-10B] tokenUsage 事件后 liveStore 目标状态不得回退`);
            assert.equal(afterUnrelated.panePerm, "full-access", `[${target.label}][M4-10B] tokenUsage 事件后面板 permissionMode 不得回退`);
            assert.equal(afterUnrelated.panePermRev, 5, `[${target.label}][M4-10B] tokenUsage 事件后面板 permissionRevision 不得回退`);
            assert.equal(afterUnrelated.livePerm, "full-access", `[${target.label}][M4-10B] tokenUsage 事件后 liveStore permissionMode 不得回退`);

            // 主面板（PC 与手机）额外验证真实 setPermissions 动作回执更新可见权限控件 DOM 后，紧接无关实时事件不回退
            if (target.mode === "main") {
              mock.state.onAction = (action, body, requestId) => {
                if (action === "setPermissions" && body.threadId === PARENT_ID) {
                  return {
                    status: 200,
                    body: {
                      requestId,
                      state: "completed",
                      result: {
                        ok: true,
                        threadId: PARENT_ID,
                        instanceId: body.instanceId || "codex:local",
                        permissionMode: body.permissionMode,
                        permissionRevision: 6,
                      },
                    },
                  };
                }
                return null;
              };
              const parentSel = await h.openThreadInTarget(target, PARENT_ID, "父会话初始正文");
              await h.waitFor(`(() => {
          const btn = document.querySelector("#permission-button");
          return Boolean(btn && !btn.hidden && btn.dataset.permissionMode === "auto");
        })()`);
              const setPermCountBefore = mock.apiLog.filter(x => x.path === "/api/action/setPermissions").length;
              // 经由真实控件 change 事件驱动 changeComposerPermissions -> mutate("setPermissions") 完整回执链路（不手调内部函数）
              await cdp.eval(`(() => {
          const btn = document.querySelector("#permission-button");
          btn.value = "full-access";
          btn.onchange?.();
        })()`);
              await h.waitFor(`(() => {
          const btn = document.querySelector("#permission-button");
          return Boolean(btn && btn.dataset.permissionMode === "full-access" && btn.dataset.saving === "false");
        })()`);
              const setPermCountAfter = mock.apiLog.filter(x => x.path === "/api/action/setPermissions").length;
              assert.equal(setPermCountAfter - setPermCountBefore, 1, `[${target.label}][M4-10B] 权限变更必须走真实 /api/action/setPermissions 回执`);
              mock.pushEvent({
                method: "thread/tokenUsage/updated",
                params: {
                  threadId: PARENT_ID,
                  tokenUsage: { last: { totalTokens: 54321 }, modelContextWindow: 200000 },
                },
              });
              await h.waitFor(`(async () => {
          const [reg, storeMod, cap, st] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/live-store.js"),
            import("/features/session/capabilities.js"),
            import("/core/state.js"),
          ]);
          const mp = reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(PARENT_ID)});
          return live?.thread?.tokenUsage?.last?.totalTokens === 54321 && mp?.state?.thread?.tokenUsage?.last?.totalTokens === 54321;
        })()`);
              const permDom = await cdp.eval(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const storeMod = await import("/features/conversation/live-store.js");
          const cap = await import("/features/session/capabilities.js");
          const st = await import("/core/state.js");
          const mp = reg.getMainConversationPane();
          const live = storeMod.getLiveThreadStore(cap.privateInputScope(st.session), ${JSON.stringify(PARENT_ID)});
          const btn = document.querySelector(${JSON.stringify(`${parentSel} #permission-button`)}) || document.querySelector("#permission-button");
          return {
            domMode: btn?.dataset?.permissionMode || "",
            paneMode: mp?.state?.thread?.permissionMode || "",
            liveMode: live?.thread?.permissionMode || "",
            tokens: mp?.state?.thread?.tokenUsage?.last?.totalTokens ?? null
          };
        })()`);
              mock.state.onAction = null;
              assert.equal(permDom.tokens, 54321, `[${target.label}][M4-10B] 主会话 tokenUsage 事件必须已落地`);
              assert.equal(permDom.domMode, "full-access", `[${target.label}][M4-10B] 主会话权限按钮 DOM 在 tokenUsage 事件后不得回退`);
              assert.equal(permDom.paneMode, "full-access", `[${target.label}][M4-10B] 主会话 permissionMode 在 tokenUsage 事件后不得回退`);
              assert.equal(permDom.liveMode, "full-access", `[${target.label}][M4-10B] 主会话 liveStore permissionMode 在 tokenUsage 事件后不得回退`);
            }
            assert.equal(cdp.exceptions.length, 0, `[${target.label}][M4-10B] 不得有异常：${cdp.exceptions.join(" | ")}`);
          }
        },
        { weight: 4 },
      );
  },
  { concurrency: 2 },
);
