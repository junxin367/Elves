// 主/侧对等矩阵真实浏览器回归测试：核心流式与事件渲染对等（P0-1 / P0-2 / P0-3 / P0-4）。
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import {
  CLAUDE_PARITY_ID,
  CLAUDE_SUBAGENT_ID,
  CODEX_PARITY_ID,
  MATRIX_TARGETS,
  PARENT_ID,
  REQUEST_PARITY_ID,
  runParitySuite,
} from "./conversation-pane-parity-helpers.mjs";

runParitySuite(
  "主/侧对等矩阵（流式与事件渲染）：P0-1 / P0-2 / P0-3 / P0-4（PC/手机双宽度）",
  async (_t, { subtest, shouldRun }) => {
    // =========================================================================
    // [P0-1 / R1-BUG1] Claude 会话级 sessionPlan 不被后续单源同步 / 状态事件回滚
    // =========================================================================
    if (shouldRun("P0-1"))
      subtest(
        "[P0-1][R1-BUG1] Claude 会话级计划在后续轮次与状态同步后保持可见不回滚（主/侧 × PC/手机）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);
            // 手机关联整页按产品规则仅允许 Claude 子代理（非 Codex 临时侧边）；PC 侧边与其他三象限复用同一 Claude 计划断言
            const claudeTid = target.mode === "mobile-side" ? CLAUDE_SUBAGENT_ID : CLAUDE_PARITY_ID;
            const rootSel = await h.openThreadInTarget(target, claudeTid, "Claude 初始回复");

            // 1) 在首轮上推送 turn/plan/updated 写入会话级 sessionPlan
            mock.pushEvent({
              method: "turn/plan/updated",
              params: {
                threadId: claudeTid,
                turnId: "cl-turn-1",
                plan: [{ step: "步骤P0：单源计划不回滚", status: "inProgress" }],
              },
            });
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("步骤P0：单源计划不回滚")`,
            );

            // 2) 启动新轮次 cl-turn-2（自身无 turn.plan），推送 idle 状态触发真实 reloadThread -> /api/read/thread -> 单源同步
            const readThreadLogStart = mock.apiLog.length;
            mock.state.threads.get(claudeTid).turns.push({
              id: "cl-turn-2",
              status: "inProgress",
              items: [{ id: "cl-a2", type: "agentMessage", status: "inProgress", text: "" }],
            });
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: claudeTid, turn: { id: "cl-turn-2", status: "inProgress", items: [] } },
            });
            mock.pushEvent({ method: "thread/status/changed", params: { threadId: claudeTid, status: { type: "idle" } } });
            // 等待 reloadThread 真正完成至少一次 /api/read/thread（覆盖单源状态同步路径）
            const reloadedEntry = await mock
              .waitForApi(x => x.path === "/api/read/thread" && x.body?.threadId === claudeTid, {
                timeoutMs: 4000,
                fromIndex: readThreadLogStart,
                label: "/api/read/thread",
              })
              .catch(() => null);
            assert.equal(Boolean(reloadedEntry), true, `[${target.label}][P0-1] 空闲状态事件后必须真正触发 /api/read/thread 重读`);
            await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(claudeTid)})
            : reg.getMainConversationPane();
          return Boolean(pane && !pane.hasInFlightRead?.() && pane.state?.thread?.status?.type === "idle" && pane.state?.turns?.has("cl-turn-2"));
        })()`);
            // 3) 推送二轮流式增量触发正文重绘，校验 sessionPlan 仍持续展示、未被单源同步回滚清空
            mock.state.threads.get(claudeTid).turns[1] = {
              id: "cl-turn-2",
              status: "completed",
              items: [{ id: "cl-a2", type: "agentMessage", status: "completed", text: "二轮跟进回复" }],
            };
            mock.pushEvent({
              method: "item/started",
              params: {
                threadId: claudeTid,
                turnId: "cl-turn-2",
                item: { id: "cl-a2", type: "agentMessage", status: "inProgress", text: "" },
              },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: claudeTid, turnId: "cl-turn-2", itemId: "cl-a2", delta: "二轮跟进回复" },
            });
            mock.pushEvent({
              method: "item/completed",
              params: {
                threadId: claudeTid,
                turnId: "cl-turn-2",
                item: { id: "cl-a2", type: "agentMessage", status: "completed", text: "二轮跟进回复" },
              },
            });
            mock.pushEvent({ method: "turn/completed", params: { threadId: claudeTid, turn: { id: "cl-turn-2", status: "completed" } } });

            await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? reg.getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(claudeTid)})
            : reg.getMainConversationPane();
          const msgText = document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "";
          return msgText.includes("二轮跟进回复") && pane?.state?.turns?.get("cl-turn-2")?.status === "completed";
        })()`);
            // Claude 会话级 sessionPlan 必须随最新轮次（cl-turn-2）迁移渲染在最后一个 .turn 内；
            // 若单源状态同步把 sessionPlan 回滚为 null，末轮将丢失 .turn-plan。
            const lastTurnPlan = await cdp.eval(`(() => {
        const turns = [...document.querySelectorAll(${JSON.stringify(`${rootSel} .messages .turn`)})];
        const last = turns.at(-1);
        return {
          turnCount: turns.length,
          lastText: last?.textContent || "",
          lastPlanText: last?.querySelector(".turn-plan")?.textContent || ""
        };
      })()`);
            assert.ok(lastTurnPlan.lastText.includes("二轮跟进回复"), `[${target.label}] 末轮必须包含二轮跟进回复`);
            assert.ok(
              lastTurnPlan.lastPlanText.includes("步骤P0：单源计划不回滚"),
              `[${target.label}] 末轮 sessionPlan 不得被后续单源同步或状态事件回滚消失，实得：${JSON.stringify(lastTurnPlan)}`,
            );
            assert.equal(cdp.exceptions.length, 0, `[${target.label}] 不得有未捕获异常：${cdp.exceptions.join(" | ")}`);
          }
        },
        { weight: 4 },
      );

    // =========================================================================
    // [P0-2 / R2-BUG01] editingMessage===null 且事件缺失 params.threadId 时零崩溃且后续流正常
    // =========================================================================
    if (shouldRun("P0-2"))
      subtest(
        "[P0-2][R2-BUG01] 缺失 threadId 的 turn/started 事件零崩溃且后续流正常（主/侧 × PC/手机）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);
            const rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");

            // 1) 推送缺 params.threadId、改带 params.conversationId 的真实 turn/started 事件（此时 editingMessage === null）：
            // 若缺少 R2-BUG01 守卫，events.js 在入口处会因 undefined === undefined 解引用 editingMessage.submitting 抛 TypeError 导致整条事件被丢弃。
            mock.pushEvent({
              method: "turn/started",
              params: {
                conversationId: CODEX_PARITY_ID,
                turn: {
                  id: "p02-conv-turn",
                  status: "inProgress",
                  items: [{ id: "p02-conv-a1", type: "agentMessage", status: "completed", text: "无threadId有conversationId正文" }],
                },
              },
            });
            await h.waitFor(
              `(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("无threadId有conversationId正文")`,
            );

            // 2) 推送彻底缺失 threadId 与 conversationId 的孤儿事件后再推正常流式增量（同 WS 严格 FIFO 有序），确认管线零崩溃
            mock.pushEvent({
              method: "turn/started",
              params: { turn: { id: "orphan-no-tid", status: "inProgress", items: [] } },
            });

            mock.pushEvent({
              method: "turn/started",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "p02-turn", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/started",
              params: {
                threadId: CODEX_PARITY_ID,
                turnId: "p02-turn",
                item: { id: "p02-a1", type: "agentMessage", status: "inProgress", text: "" },
              },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: CODEX_PARITY_ID, turnId: "p02-turn", itemId: "p02-a1", delta: "崩溃免疫流式正文" },
            });
            mock.pushEvent({
              method: "item/completed",
              params: {
                threadId: CODEX_PARITY_ID,
                turnId: "p02-turn",
                item: { id: "p02-a1", type: "agentMessage", status: "completed", text: "崩溃免疫流式正文" },
              },
            });
            mock.pushEvent({
              method: "turn/completed",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "p02-turn", status: "completed" } },
            });

            await h.waitFor(`(document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "").includes("崩溃免疫流式正文")`);
            assert.equal(cdp.exceptions.length, 0, `[${target.label}] 缺失 threadId 事件不得抛出 TypeError：${cdp.exceptions.join(" | ")}`);
          }
        },
        { weight: 2 },
      );

    // =========================================================================
    // [P0-3 / R2-BUG02] 共享 liveStore 线程流式增量严格单次追加（杜绝双倍 delta 叠加）
    // =========================================================================
    if (shouldRun("P0-3"))
      subtest(
        "[P0-3][R2-BUG02] 共享 liveStore 线程流式增量仅追加一次，不发生双倍重复（主/侧 × PC/手机 + PC同屏）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);
            let rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");

            // 先切走再切回（保证该线程已落入 liveStore 并完成引用装载）
            if (target.mode === "main") {
              await cdp.eval(`window.location.hash = ${JSON.stringify(`thread=${PARENT_ID}`)};`);
              await h.waitFor(`document.querySelector("main.conversation")?.dataset.threadId === ${JSON.stringify(PARENT_ID)}`);
              rootSel = await h.openThreadInTarget(target, CODEX_PARITY_ID, "保留基底消息");
            }

            // 连续推送两段 streaming delta（暂不发 item/completed，直接检验实时增量拼接！）
            mock.pushEvent({
              method: "turn/started",
              params: { threadId: CODEX_PARITY_ID, turn: { id: "p03-turn", status: "inProgress", items: [] } },
            });
            mock.pushEvent({
              method: "item/started",
              params: {
                threadId: CODEX_PARITY_ID,
                turnId: "p03-turn",
                item: { id: "p03-a1", type: "agentMessage", status: "inProgress", text: "" },
              },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: CODEX_PARITY_ID, turnId: "p03-turn", itemId: "p03-a1", delta: "单源片段A_" },
            });
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: CODEX_PARITY_ID, turnId: "p03-turn", itemId: "p03-a1", delta: "单源片段B" },
            });

            await h.waitFor(`(async () => {
          const [{ getMainConversationPane, getSideConversationPanes }, { getLiveThreadStore }, { session }, { privateInputScope }] = await Promise.all([
            import("/core/pane-registry.js"),
            import("/features/conversation/live-store.js"),
            import("/core/state.js"),
            import("/features/session/capabilities.js"),
          ]);
          const pane = ${JSON.stringify(target.mode)} === "side"
            ? getSideConversationPanes().find(p => p.threadId === ${JSON.stringify(CODEX_PARITY_ID)})
            : getMainConversationPane();
          const live = getLiveThreadStore(privateInputScope(session), ${JSON.stringify(CODEX_PARITY_ID)});
          const paneText = pane?.state?.turns?.get("p03-turn")?.items?.[0]?.text || "";
          const liveText = live?.turns?.get("p03-turn")?.items?.[0]?.text || "";
          const domText = document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || "";
          return paneText.includes("单源片段B") && liveText.includes("单源片段B") && domText.includes(paneText);
        })()`);
            const text = await cdp.eval(`document.querySelector(${JSON.stringify(rootSel)})?.querySelector(".messages")?.textContent || ""`);
            assert.equal((text.match(/单源片段A_/g) || []).length, 1, `[${target.label}] 增量片段A必须精确出现 1 次，实得：${text}`);
            assert.equal((text.match(/单源片段B/g) || []).length, 1, `[${target.label}] 增量片段B必须精确出现 1 次，实得：${text}`);
            assert.equal(cdp.exceptions.length, 0, `[${target.label}] 不得有异常：${cdp.exceptions.join(" | ")}`);
          }

          // PC 额外验证：主面板与侧边面板先后/共享同线程，流式增量在 liveStore 与两处 DOM 均严格为单倍
          mock.resetThreads();
          await h.bootPage(MATRIX_TARGETS[0]);
          const sideSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
          // 把主面板也切到同一线程 CODEX_PARITY_ID（此时 liveStore 与主面板同看该线程）
          await cdp.eval(`window.location.hash = ${JSON.stringify(`thread=${CODEX_PARITY_ID}`)};`);
          const mainSel = `main.conversation[data-pane-mode="main"][data-thread-id=${JSON.stringify(CODEX_PARITY_ID)}]`;
          await h.waitFor(`(document.querySelector(${JSON.stringify(mainSel)})?.querySelector(".messages")?.textContent || "").includes("保留基底消息")`);

          mock.state.threads.get(CODEX_PARITY_ID).turns.push({
            id: "p03-both",
            status: "inProgress",
            items: [{ id: "p03-ba1", type: "agentMessage", status: "inProgress", text: "同屏唯一增量X" }],
          });
          mock.pushEvent({
            method: "turn/started",
            params: { threadId: CODEX_PARITY_ID, turn: { id: "p03-both", status: "inProgress", items: [] } },
          });
          mock.pushEvent({
            method: "item/started",
            params: {
              threadId: CODEX_PARITY_ID,
              turnId: "p03-both",
              item: { id: "p03-ba1", type: "agentMessage", status: "inProgress", text: "" },
            },
          });
          mock.pushEvent({
            method: "item/agentMessage/delta",
            params: { threadId: CODEX_PARITY_ID, turnId: "p03-both", itemId: "p03-ba1", delta: "同屏唯一增量X" },
          });
          await h.waitFor(`(document.querySelector(${JSON.stringify(mainSel)})?.querySelector(".messages")?.textContent || "").includes("同屏唯一增量X")`);

          // 返回父会话使右侧侧边标签恢复可见，核对主曾看与侧恢复看均只有 1 份增量，且主面板与 liveStore 绝不共享 turn/items 引用
          const aliasing = await cdp.eval(`(async () => {
      const [{ getMainConversationPane }, { getLiveThreadStore }, { session }, { privateInputScope }] = await Promise.all([
        import("/core/pane-registry.js"),
        import("/features/conversation/live-store.js"),
        import("/core/state.js"),
        import("/features/session/capabilities.js"),
      ]);
      const mainPane = getMainConversationPane();
      const scope = privateInputScope(session);
      const live = getLiveThreadStore(scope, ${JSON.stringify(CODEX_PARITY_ID)});
      const paneTurn = mainPane?.state?.turns?.get("p03-both");
      const liveTurn = live?.turns?.get("p03-both");
      return {
        hasPaneTurn: Boolean(paneTurn),
        hasLiveTurn: Boolean(liveTurn),
        sameTurnRef: paneTurn === liveTurn,
        sameItemsRef: paneTurn?.items === liveTurn?.items,
        paneText: paneTurn?.items?.[0]?.text || "",
        liveText: liveTurn?.items?.[0]?.text || "",
      };
    })()`);
          assert.equal(aliasing.hasPaneTurn, true, "主面板必须包含实时轮次 p03-both");
          assert.equal(aliasing.hasLiveTurn, true, "liveStore 必须包含实时轮次 p03-both");
          assert.equal(aliasing.sameTurnRef, false, "主面板与 liveStore 绝不得共享同一个 turn 对象引用");
          assert.equal(aliasing.sameItemsRef, false, "主面板与 liveStore 绝不得共享同一个 turn.items 数组引用");
          assert.equal(aliasing.paneText, "同屏唯一增量X");
          assert.equal(aliasing.liveText, "同屏唯一增量X");
          const mainCount = await cdp.eval(
            `((document.querySelector(${JSON.stringify(mainSel)})?.querySelector(".messages")?.textContent || "").match(/同屏唯一增量X/g) || []).length`,
          );
          assert.equal(mainCount, 1, "主面板同看时增量不得翻倍");
          await h.waitFor(
            `document.getElementById("related-session-back")?.hidden === false && getComputedStyle(document.querySelector("main.conversation")).transform === "none"`,
          );
          await cdp.clickSelector("#related-session-back");
          await h.waitFor(`(document.querySelector(${JSON.stringify(sideSel)})?.querySelector(".messages")?.textContent || "").includes("同屏唯一增量X")`);
          const sideCount = await cdp.eval(
            `((document.querySelector(${JSON.stringify(sideSel)})?.querySelector(".messages")?.textContent || "").match(/同屏唯一增量X/g) || []).length`,
          );
          assert.equal(sideCount, 1, "侧边面板恢复后 liveStore 增量绝不得出现双倍叠加");
          assert.equal(cdp.exceptions.length, 0);
        },
        { weight: 3 },
      );

    // =========================================================================
    // [P0-4 / R2-BUG03] blockingRequestState.requests === null 且存在已解决记录时零 TypeError 且正确过滤
    // =========================================================================
    if (shouldRun("P0-4"))
      subtest(
        "[P0-4][R2-BUG03] requests===null 且存在已解决审批时零崩溃并过滤已处理项（主/侧 × PC/手机）",
        async ({ cdp, mock, h }) => {
          for (const target of MATRIX_TARGETS) {
            mock.resetThreads();
            await h.bootPage(target);

            // 先在未打开 REQUEST_PARITY_ID 时收到 serverRequest/resolved，使 blockingRequestState.requests===null 且 completed 含 req-done-p0
            mock.pushEvent({
              method: "serverRequest/resolved",
              params: { threadId: REQUEST_PARITY_ID, requestId: "req-done-p0" },
            });
            await h.waitFor(`(async () => {
          const { blockingRequestState } = await import("/features/approval-state.js");
          return blockingRequestState(${JSON.stringify(REQUEST_PARITY_ID)}).completed.has(JSON.stringify("req-done-p0"));
        })()`);

            // 再打开目标线程：session-reader / 主读须在不崩 TypeError 的前提下过滤 req-done-p0 并渲染 req-keep-p0
            const rootSel = await h.openThreadInTarget(target, REQUEST_PARITY_ID, "审批等待正文");
            // 再推送一次普通事件触发 pullStateFromLiveStore -> syncAuthoritativeRequests 覆盖热路径
            mock.pushEvent({
              method: "item/agentMessage/delta",
              params: { threadId: REQUEST_PARITY_ID, turnId: "req-turn-1", itemId: "req-a1", delta: "·热同步" },
            });
            // 审批卡按需加载，正文增量先到并不代表卡片已挂载。两项就绪后读取同一帧的审批内容。
            const approvalText = await h.waitFor(`(() => {
              const root = document.querySelector(${JSON.stringify(rootSel)});
              const area = root?.querySelector(".approval-area");
              if (!root?.querySelector(".messages")?.textContent.includes("·热同步") || !area?.querySelector(".approval-card")) return false;
              return area.textContent;
            })()`);
            assert.ok(approvalText.includes("echo keep-p0"), `[${target.label}] 未解决审批 echo keep-p0 必须展示，实得：${approvalText}`);
            assert.ok(!approvalText.includes("echo done-p0"), `[${target.label}] 已解决审批 echo done-p0 不得复活，实得：${approvalText}`);
            assert.equal(cdp.exceptions.length, 0, `[${target.label}] requests===null 时不得抛 TypeError：${cdp.exceptions.join(" | ")}`);
          }
        },
        { weight: 1 },
      );
  },
  { concurrency: 2 },
);
