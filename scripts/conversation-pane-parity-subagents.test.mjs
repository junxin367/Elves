// 主/侧对等矩阵真实浏览器回归测试：PC 居中布局与子智能体交互对等（Suite-11 / Suite-12 / Suite-13）。
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { CLAUDE_SUBAGENT_ID, CODEX_PARITY_ID, MATRIX_TARGETS, PARENT_ID, runParitySuite } from "./conversation-pane-parity-helpers.mjs";

runParitySuite(
  "主/侧对等矩阵（PC 居中布局与子智能体交互）：Suite-11 / Suite-12 / Suite-13（PC/手机双宽度）",
  async (_t, { subtest, shouldRun }) => {
    // =========================================================================
    // [Suite 11] PC 主会话居中方案 B：未开标签页整窗 50vw 居中，开标签页主会话列内对称居中且拖宽自动收窄
    // =========================================================================
    if (shouldRun("LAYOUT-11"))
      subtest(
        "[Suite-11] PC 主会话未开标签整窗居中、开标签列内对称居中且拖宽右侧标签自动收窄",
        async ({ cdp, mock, h }) => {
          mock.resetThreads();
          const target1920 = { mode: "main", width: 1920, height: 900, mobile: false, label: "PC-1920-Main" };
          await h.bootPage(target1920);
          await cdp.eval(`localStorage.removeItem("elvesWorkspacePanelWidth")`);
          await h.openThreadInTarget(target1920, PARENT_ID, "父会话初始正文");

          const measureLayout = () =>
            cdp.eval(`(() => {
      const ws = document.querySelector(".workspace");
      const conv = document.querySelector("main.conversation");
      const msgs = document.querySelector("#messages");
      const comp = document.querySelector(".composer-area");
      const anchor = document.querySelector(".composer-anchor");
      const turn = document.querySelector("#messages .turn");
      const reader = document.querySelector(".workspace-reader");
      const r = el => el ? {
        left: Math.round(el.getBoundingClientRect().left),
        right: Math.round(el.getBoundingClientRect().right),
        width: Math.round(el.getBoundingClientRect().width)
      } : null;
      const mcs = getComputedStyle(msgs);
      const acs = getComputedStyle(comp);
      const cr = r(conv), ar = r(anchor), tr = r(turn), rr = r(reader);
      return {
        vw: window.innerWidth,
        readerOpen: ws?.classList.contains("workspace-reader-open") === true,
        conv: cr,
        anchor: ar,
        turn: tr,
        reader: rr,
        msgsPad: { left: parseFloat(mcs.paddingLeft), right: parseFloat(mcs.paddingRight) },
        compPad: { left: parseFloat(acs.paddingLeft), right: parseFloat(acs.paddingRight) },
        msgsOverflowX: msgs.scrollWidth > msgs.clientWidth + 1,
        compOverflowX: comp.scrollWidth > comp.clientWidth + 1,
        anchorMid: ar ? (ar.left + ar.right) / 2 : null,
        turnMid: tr ? (tr.left + tr.right) / 2 : null,
        convMid: cr ? (cr.left + cr.right) / 2 : null,
        turnLeftGap: cr && tr ? tr.left - cr.left : null,
        turnRightGap: cr && tr ? cr.right - tr.right : null
      };
    })()`);

          // 1) 未开标签页（1920px）：保留整窗 50vw 居中逻辑（左 153px / 右 485px，内容宽 950px，中轴对齐 960px）
          const closed1920 = await measureLayout();
          assert.equal(closed1920.readerOpen, false);
          assert.equal(closed1920.anchor.width, 950, "未开标签页应保留 950px 正文宽度上限");
          assert.ok(Math.abs(closed1920.anchorMid - 960) <= 1, `未开标签页应以整窗 50vw(960) 居中，实际=${closed1920.anchorMid}`);
          assert.ok(Math.abs(closed1920.turnMid - 960) <= 1, `未开标签页正文 .turn 中轴应同样对齐 50vw(960)，实际=${closed1920.turnMid}`);
          assert.ok(
            Math.abs(closed1920.msgsPad.left - 153) <= 1 && Math.abs(closed1920.msgsPad.right - 485) <= 1,
            `未开标签页留白不符：${JSON.stringify(closed1920.msgsPad)}`,
          );

          // 2) 点击打开右侧标签页（默认 480px，主会话列 1108px）：在主会话列内左右对称居中（左 79px / 右 79px，不再贴左 24px）
          await cdp.clickSelector(".workspace-reader-toggle");
          await h.waitFor(`document.querySelector(".workspace")?.classList.contains("workspace-reader-open") === true`);
          // 右侧阅读面板与主会话推栏遵循 DESIGN.md 99.1 / OPT-013 播放 220ms 弹入与纯 GPU 子块平移，须等 push-motion-gpu-shift 结算及终态宽度到位后再测量。
          await h.waitFor(`(() => {
      const reader = document.querySelector(".workspace-reader");
      const conv = document.querySelector("main.conversation");
      if (!reader || !conv || conv.classList.contains("push-motion-gpu-shift")) return false;
      const rt = getComputedStyle(reader).transform;
      return (rt === "none" || !rt) && Math.abs(reader.getBoundingClientRect().width - 480) <= 0.1;
    })()`);
          const open480 = await measureLayout();
          assert.equal(open480.readerOpen, true);
          assert.equal(open480.reader.width, 480);
          assert.equal(open480.conv.width, 1108);
          assert.equal(open480.anchor.width, 950, "开标签页且空间充足时应保持 950px 宽度");
          assert.ok(
            Math.abs(open480.turnMid - open480.convMid) <= 1 && Math.abs(open480.turnLeftGap - open480.turnRightGap) <= 1,
            `开标签页后正文 .turn 应在主会话列内左右对称居中（含 scrollbar-gutter: stable both-edges），实际=${JSON.stringify(open480)}`,
          );
          assert.ok(
            Math.abs(open480.msgsPad.left - 79) <= 1 && Math.abs(open480.msgsPad.right - 79) <= 1,
            `开 480px 标签页后主会话应左右各 79px 对称居中，实际=${JSON.stringify(open480.msgsPad)}`,
          );
          assert.ok(Math.abs(open480.compPad.left - open480.compPad.right) <= 1, `输入区应左右对称居中：${JSON.stringify(open480.compPad)}`);
          assert.ok(Math.abs(open480.anchorMid - open480.convMid) <= 1, `开标签页后主会话中轴(${open480.anchorMid})应对齐主会话列中轴(${open480.convMid})`);

          // 3) 拖动分隔线收窄右侧标签到最小 320px（Home 键）：主会话列 1268px，左右各 159px 对称居中
          await cdp.eval(`(() => {
      const sep = document.querySelector(".workspace-reader-resize");
      sep.focus();
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    })()`);
          await h.waitFor(`Math.round(document.querySelector(".workspace-reader")?.getBoundingClientRect().width || 0) === 320`);
          const open320 = await measureLayout();
          assert.equal(open320.reader.width, 320);
          assert.equal(open320.conv.width, 1268);
          assert.equal(open320.anchor.width, 950);
          assert.ok(
            Math.abs(open320.msgsPad.left - 159) <= 1 && Math.abs(open320.msgsPad.right - 159) <= 1,
            `右侧标签 320px 时应左右各 159px 对称居中，实际=${JSON.stringify(open320.msgsPad)}`,
          );

          // 4) 拖宽右侧标签至空间不足（按 End 键到最大宽度，给主会话留 360px）：主会话自动兼容收窄并保留左右 24px 边距且无横向溢出
          await cdp.eval(`(() => {
      const sep = document.querySelector(".workspace-reader-resize");
      sep.focus();
      sep.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    })()`);
          await h.waitFor(`Math.round(document.querySelector("main.conversation")?.getBoundingClientRect().width || 0) === 360`);
          const openMax = await measureLayout();
          assert.equal(openMax.conv.width, 360, "拖到最宽时主会话列应保留 360px 下限");
          assert.equal(openMax.anchor.width, 312, "主会话列 360px 时正文应自动收窄为 360 - 48 = 312px");
          assert.ok(
            Math.abs(openMax.msgsPad.left - 24) <= 1 && Math.abs(openMax.msgsPad.right - 24) <= 1,
            `拖宽收窄态应保持左右各 24px 最小边距，实际=${JSON.stringify(openMax.msgsPad)}`,
          );
          assert.equal(openMax.msgsOverflowX, false, "收窄后正文区不得横向溢出");
          assert.equal(openMax.compOverflowX, false, "收窄后输入区不得横向溢出");

          // 5) 鼠标拖拽到中间较宽值（例如 900px，主会话列 688px < 998px）：自动收窄为 640px、左右各 24px
          await cdp.eval(`(() => {
      const sep = document.querySelector(".workspace-reader-resize");
      sep.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    })()`);
          await h.waitFor(`Math.round(document.querySelector(".workspace-reader")?.getBoundingClientRect().width || 0) === 480`);
          await cdp.eval(`(() => {
      const sep = document.querySelector(".workspace-reader-resize");
      const rect = sep.getBoundingClientRect();
      const startX = rect.left + rect.width / 2;
      sep.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerId: 1, clientX: startX }));
      sep.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, clientX: startX - 420 }));
      sep.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1, clientX: startX - 420 }));
    })()`);
          await h.waitFor(`Math.round(document.querySelector(".workspace-reader")?.getBoundingClientRect().width || 0) === 900`);
          const open900 = await measureLayout();
          assert.equal(open900.reader.width, 900, "拖拽向左 420px 后右侧标签应为 900px");
          assert.equal(open900.conv.width, 688);
          assert.equal(open900.anchor.width, 640, "主会话列 688px 时应自动收窄为 640px");
          assert.ok(
            Math.abs(open900.msgsPad.left - 24) <= 1 && Math.abs(open900.msgsPad.right - 24) <= 1,
            `900px 标签收窄态应保留左右各 24px 边距，实际=${JSON.stringify(open900.msgsPad)}`,
          );
          assert.equal(open900.msgsOverflowX, false);

          // 6) 超宽屏 2560px 打开 480px 标签页（主会话列 1748px）：列内左右各 399px 居中
          await cdp.eval(`document.querySelector(".workspace-reader-resize").dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))`);
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 2560, height: 900, deviceScaleFactor: 1, mobile: false });
          await h.waitFor(`window.innerWidth === 2560 && Math.round(document.querySelector("main.conversation")?.getBoundingClientRect().width || 0) === 1748`);
          const open2560 = await measureLayout();
          assert.equal(open2560.conv.width, 1748);
          assert.equal(open2560.anchor.width, 950);
          assert.ok(
            Math.abs(open2560.msgsPad.left - 399) <= 1 && Math.abs(open2560.msgsPad.right - 399) <= 1,
            `2560px 开 480px 标签页应左右各 399px 居中，实际=${JSON.stringify(open2560.msgsPad)}`,
          );

          // 7) 切回 1920px 并收起标签页：恢复未开标签页的整窗 50vw 居中逻辑，清理测试持久化宽度
          await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 900, deviceScaleFactor: 1, mobile: false });
          await h.waitFor(`window.innerWidth === 1920 && Math.round(document.querySelector("main.conversation")?.getBoundingClientRect().width || 0) === 1108`);
          await cdp.clickSelector(".workspace-reader-toggle");
          await h.waitFor(`document.querySelector(".workspace")?.classList.contains("workspace-reader-open") === false`);
          // 等待右侧标签 165ms 退场与主会话 push-motion-gpu-shift 纯 GPU 子块平移完全结算后再测量终态位置。
          await h.waitFor(`(() => {
      const conv = document.querySelector("main.conversation");
      const ws = document.querySelector(".workspace");
      if (!conv || !ws) return false;
      return !conv.classList.contains("push-motion-gpu-shift")
        && !ws.classList.contains("workspace-reader-closing");
    })()`);
          const restored1920 = await measureLayout();
          assert.equal(restored1920.readerOpen, false);
          assert.ok(Math.abs(restored1920.anchorMid - 960) <= 1, `收起标签页后应恢复整窗 50vw(960) 居中，实际=${restored1920.anchorMid}`);
          assert.ok(
            Math.abs(restored1920.msgsPad.left - 153) <= 1 && Math.abs(restored1920.msgsPad.right - 485) <= 1,
            `收起标签页后留白应恢复为 153/485，实际=${JSON.stringify(restored1920.msgsPad)}`,
          );
          await cdp.eval(`localStorage.removeItem("elvesWorkspacePanelWidth")`);
          assert.equal(cdp.exceptions.length, 0, `[Suite-11] 不得有未捕获运行时异常：${cdp.exceptions.join(" | ")}`);
        },
        { weight: 1 },
      );

    if (shouldRun("Suite-12"))
      subtest(
        "Suite-12: AGY 会话正文子智能体卡片点击进入子智能体页面（PC 右侧标签 + 手机整页 + 侧边/子智能体防嵌套）",
        async ({ cdp, mock, h }) => {
          const AGY_PARENT_ID = "antigravity-64e5eafd-8976-43c6-99b8-a91a9642b832";
          const AGY_SUBAGENT_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__17146761-fde2-453f-8ad3-88890abe718d";
          const AGY_ACTIVE_SUBAGENT_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__33333333-4444-5555-6666-777777777777";
          const AGY_GRANDCHILD_ID = "antigravity-agent-64e5eafd-8976-43c6-99b8-a91a9642b832__22222222-3333-4444-5555-666666666666";

          mock.resetThreads();
          try {
            mock.state.antigravitySessions = true;
            mock.state.threads.set(AGY_PARENT_ID, {
              id: AGY_PARENT_ID,
              title: "AGY 主会话（含子智能体卡片）",
              backend: "antigravity",
              instanceId: "antigravity:local",
              cwd: "/workspace/parity",
              model: "gemini-4-neon",
              reasoningEffort: "high",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: false,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false, goalComposer: false, compact: false, queue: true },
              turns: [
                {
                  id: "agy-turn-1",
                  status: "completed",
                  items: [
                    { id: "agy-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "派发子智能体做排查" }] },
                    {
                      id: "agy-subcard-1",
                      type: "collabAgentToolCall",
                      source: "antigravity",
                      tool: "spawn_agent",
                      displayName: "AGY 排查子智能体",
                      displayStatus: "completed",
                      status: "completed",
                      agentThreadId: AGY_SUBAGENT_ID,
                    },
                    { id: "agy-a1", type: "agentMessage", status: "completed", text: "AGY 主会话总结完成" },
                  ],
                },
                {
                  id: "agy-turn-2",
                  status: "inProgress",
                  items: [
                    { id: "agy-u2", type: "userMessage", status: "completed", content: [{ type: "text", text: "继续派发实时巡检子智能体" }] },
                    {
                      id: "agy-subcard-active",
                      type: "collabAgentToolCall",
                      source: "antigravity",
                      tool: "spawn_agent",
                      displayName: "AGY 实时巡检子智能体",
                      displayStatus: "active",
                      status: "inProgress",
                      agentThreadId: AGY_ACTIVE_SUBAGENT_ID,
                    },
                  ],
                },
              ],
            });
            mock.state.threads.set(AGY_SUBAGENT_ID, {
              id: AGY_SUBAGENT_ID,
              title: "AGY 排查子智能体",
              agentName: "AGY 排查子智能体",
              viewKind: "subagent",
              parentThreadId: AGY_PARENT_ID,
              backend: "antigravity",
              instanceId: "antigravity:local",
              cwd: "/workspace/parity",
              model: "gemini-4-neon",
              reasoningEffort: "high",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: true,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false },
              turns: [
                {
                  id: "agy-sub-turn-1",
                  status: "completed",
                  items: [
                    { id: "agy-sub-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "子智能体任务指令" }] },
                    {
                      id: "agy-nested-card-1",
                      type: "collabAgentToolCall",
                      source: "antigravity",
                      tool: "spawn_agent",
                      displayName: "孙级嵌套子智能体",
                      displayStatus: "completed",
                      status: "completed",
                      agentThreadId: AGY_GRANDCHILD_ID,
                    },
                    { id: "agy-sub-a1", type: "agentMessage", status: "completed", text: "AGY 子智能体真实排查正文" },
                  ],
                },
              ],
            });
            mock.state.threads.set(AGY_ACTIVE_SUBAGENT_ID, {
              id: AGY_ACTIVE_SUBAGENT_ID,
              title: "AGY 实时巡检子智能体",
              agentName: "AGY 实时巡检子智能体",
              viewKind: "subagent",
              parentThreadId: AGY_PARENT_ID,
              backend: "antigravity",
              instanceId: "antigravity:local",
              cwd: "/workspace/parity",
              model: "gemini-4-neon",
              reasoningEffort: "high",
              status: { type: "active" },
              hasUnreadTurn: false,
              readOnly: true,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false },
              turns: [
                {
                  id: "agy-active-sub-turn-1",
                  status: "inProgress",
                  items: [
                    { id: "agy-active-sub-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "实时巡检任务" }] },
                    { id: "agy-active-sub-a1", type: "agentMessage", status: "inProgress", text: "AGY 活跃子智能体实时正文" },
                  ],
                },
              ],
            });
            // 同时在 Codex 侧边线程内放一张有效子智能体卡片，验证同文档 side 面板同样禁止嵌套打开
            const sideThread = mock.state.threads.get(CODEX_PARITY_ID);
            sideThread.turns[0].items.splice(1, 0, {
              id: "side-nested-subcard",
              type: "collabAgentToolCall",
              tool: "spawn_agent",
              displayName: "侧边内嵌子智能体",
              displayStatus: "completed",
              status: "completed",
              agentThreadId: CLAUDE_SUBAGENT_ID,
            });

            // 1) PC 宽屏：未折叠活跃卡片经真实键盘 Space 首次打开右侧标签，再点击已完成卡片打开第二标签，验证防嵌套与切回不置灰
            await h.bootPage(MATRIX_TARGETS[0]);
            await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 主会话总结完成");
            const activeCardSel = 'main.conversation [data-key="agy-turn-2:agy-subcard-active"][role="button"]';
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(activeCardSel)}))`);

            // 首次未展开右侧面板时，通过真实 CDP 键盘 Space 直接激活未折叠活跃子智能体卡片
            await cdp.eval(`document.querySelector(${JSON.stringify(activeCardSel)})?.focus()`);
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", text: " " });
            await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space" });
            const activeSubPaneSel = `.workspace-reader [data-pane-mode="subagent"][data-thread-id=${JSON.stringify(AGY_ACTIVE_SUBAGENT_ID)}]`;
            await h.waitFor(`(() => {
        const pane = document.querySelector(${JSON.stringify(activeSubPaneSel)});
        return Boolean(pane && (pane.querySelector('.messages')?.textContent || '').includes('AGY 活跃子智能体实时正文'));
      })()`);

            // 展开首轮折叠活动，验证已完成卡片属性并真实鼠标点击打开第二个只读子智能体标签
            await cdp.eval(`(() => {
        const group = document.querySelector('main.conversation .turn[data-turn-id="agy-turn-1"] .activity-group');
        if (group && !group.open) group.querySelector('summary')?.click();
      })()`);
            const completedCardSel = 'main.conversation [data-key="agy-turn-1:agy-subcard-1"][role="button"]';
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(completedCardSel)}))`);

            const pcCardMeta = await cdp.eval(`(() => {
        const card = document.querySelector(${JSON.stringify(completedCardSel)});
        if (!card) return null;
        return {
          role: card.getAttribute('role'),
          tabIndex: card.tabIndex,
          ariaLabel: card.getAttribute('aria-label'),
          cursor: getComputedStyle(card).cursor
        };
      })()`);
            assert.equal(pcCardMeta?.role, "button", "PC 主会话正文 AGY 子智能体卡片必须具有 role=button");
            assert.equal(pcCardMeta?.tabIndex, 0);
            assert.equal(pcCardMeta?.cursor, "pointer");
            assert.match(pcCardMeta?.ariaLabel || "", /查看会话/);

            const clickRes = await cdp.clickSelector(completedCardSel);
            assert.equal(clickRes.hitSelf, true, "点击 AGY 主会话正文子智能体卡片必须直接命中卡片");

            const subPaneSel = `.workspace-reader [data-pane-mode="subagent"][data-thread-id=${JSON.stringify(AGY_SUBAGENT_ID)}]`;
            await h.waitFor(`(() => {
        const pane = document.querySelector(${JSON.stringify(subPaneSel)});
        return Boolean(pane && (pane.querySelector('.messages')?.textContent || '').includes('AGY 子智能体真实排查正文'));
      })()`);

            // 验证右侧只读标签页形态与主会话未切换
            const pcOpenState = await cdp.eval(`(() => {
        const main = document.querySelector('main.conversation');
        const pane = document.querySelector(${JSON.stringify(subPaneSel)});
        const group = pane?.querySelector('.activity-group');
        if (group && !group.open) group.querySelector('summary')?.click();
        return {
          mainThreadId: main?.dataset.threadId,
          readerOpen: document.querySelector('.workspace')?.classList.contains('workspace-reader-open'),
          hasMetaBar: Boolean(pane?.querySelector('.conversation-pane-meta')),
          hasForm: Boolean(pane?.querySelector('form')),
          tabCount: document.querySelectorAll('.workspace-reader-tab').length
        };
      })()`);
            assert.equal(pcOpenState.mainThreadId, AGY_PARENT_ID, "打开右侧子智能体标签不得切换主会话");
            assert.equal(pcOpenState.readerOpen, true);
            assert.equal(pcOpenState.hasMetaBar, true);
            assert.equal(pcOpenState.hasForm, false, "只读子智能体标签页不得渲染输入框");
            assert.equal(pcOpenState.tabCount, 2);

            // 展开子智能体面板中的折叠活动，验证内部孙级子智能体卡片不可点击（防嵌套）
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)}))`);
            const nestedSubCard = await cdp.eval(`(() => {
        const card = document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)});
        if (!card) return null;
        card.click();
        return {
          role: card.getAttribute('role'),
          tabindex: card.getAttribute('tabindex'),
          hasOnClick: typeof card.onclick === 'function',
          disabledClass: card.classList.contains('subagent-item-disabled'),
          ariaDisabled: card.getAttribute('aria-disabled'),
          tabCountAfterClick: document.querySelectorAll('.workspace-reader-tab').length
        };
      })()`);
            assert.equal(nestedSubCard?.role, null, "只读子智能体标签页内嵌套卡片不得为 button");
            assert.equal(nestedSubCard?.tabindex, null);
            assert.equal(nestedSubCard?.hasOnClick, false);
            assert.equal(nestedSubCard?.disabledClass, false);
            assert.equal(nestedSubCard?.ariaDisabled, null);
            assert.equal(nestedSubCard?.tabCountAfterClick, 2, "点击只读子智能体面板内卡片不得嵌套打开新标签");

            // 主会话正文卡片经真实 CDP 键盘 Enter 激活并复用既有右侧标签（不重复开第三个标签）
            await cdp.eval(`document.querySelector(${JSON.stringify(completedCardSel)})?.focus()`);
            await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
            await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
            // 负断言静默窗：真实键盘 Enter 复用既有标签后确认未异步打开第三个标签
            await new Promise(resolve => setTimeout(resolve, 60));
            const tabCountAfterKey = await cdp.eval(`document.querySelectorAll('.workspace-reader-tab').length`);
            assert.equal(tabCountAfterKey, 2, "真实键盘 Enter 再次打开同一子智能体应复用既有标签");

            // 切到 Codex 主会话并打开侧边会话标签页（mode="side"），验证侧边正文内子智能体卡片真点禁止嵌套打开
            const sideRootSel = await h.openThreadInTarget(MATRIX_TARGETS[1], CODEX_PARITY_ID, "保留基底消息");
            await cdp.eval(`(() => {
        const group = document.querySelector(${JSON.stringify(`${sideRootSel} .activity-group`)});
        if (group && !group.open) group.querySelector('summary')?.click();
      })()`);
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${sideRootSel} .subagent-item`)}))`);
            const sideNestedCard = await cdp.eval(`(() => {
        const card = document.querySelector(${JSON.stringify(`${sideRootSel} .subagent-item`)});
        if (!card) return null;
        const beforeTabs = document.querySelectorAll('.workspace-reader-tab').length;
        card.click();
        return {
          role: card.getAttribute('role'),
          tabindex: card.getAttribute('tabindex'),
          hasOnClick: typeof card.onclick === 'function',
          disabledClass: card.classList.contains('subagent-item-disabled'),
          beforeTabs,
          afterTabs: document.querySelectorAll('.workspace-reader-tab').length
        };
      })()`);
            assert.equal(sideNestedCard?.role, null, "同文档侧边会话面板内的子智能体卡片不得嵌套打开");
            assert.equal(sideNestedCard?.tabindex, null);
            assert.equal(sideNestedCard?.hasOnClick, false);
            assert.equal(sideNestedCard?.disabledClass, false);
            assert.equal(sideNestedCard?.afterTabs, sideNestedCard?.beforeTabs, "点击侧边面板内子智能体卡片不得新增标签");

            // 切回 AGY 主会话，验证恢复的右侧子智能体标签页卡片不会被 rebind 暂态空 thread 误置灰残留
            await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 主会话总结完成");
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)}))`);
            const restoredSubCard = await cdp.eval(`(() => {
        const card = document.querySelector(${JSON.stringify(`${subPaneSel} .subagent-item`)});
        return card ? {
          disabledClass: card.classList.contains('subagent-item-disabled'),
          ariaDisabled: card.getAttribute('aria-disabled'),
          role: card.getAttribute('role')
        } : null;
      })()`);
            assert.equal(restoredSubCard?.disabledClass, false, "切回已有只读子智能体标签的 AGY 主会话时，右侧卡片不得被误置灰");
            assert.equal(restoredSubCard?.ariaDisabled, null);
            assert.equal(restoredSubCard?.role, null);

            // 2) 手机窄屏：点击 AGY 主会话正文子智能体卡片 -> 整页进入只读子智能体，内部卡片防嵌套，返回后真实二次点击仍可进入
            await h.bootPage(MATRIX_TARGETS[2]);
            await h.openThreadInTarget(MATRIX_TARGETS[2], AGY_PARENT_ID, "AGY 主会话总结完成");
            await cdp.eval(`(() => {
        const group = document.querySelector('main.conversation .turn[data-turn-id="agy-turn-1"] .activity-group');
        if (group && !group.open) group.querySelector('summary')?.click();
      })()`);
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(completedCardSel)}))`);

            const mobileClick = await cdp.clickSelector(completedCardSel);
            assert.equal(mobileClick.hitSelf, true);

            const waitMobileSubagentPage = () =>
              h.waitFor(`(() => {
        const main = document.querySelector('main.conversation');
        const back = document.getElementById('related-session-back');
        const dockOpen = !!document.querySelector('.workspace-reader:not([hidden])');
        return main?.dataset.threadId === ${JSON.stringify(AGY_SUBAGENT_ID)}
          && back?.hidden === false
          && !dockOpen
          && (main.querySelector('.messages')?.textContent || '').includes('AGY 子智能体真实排查正文');
      })()`);
            await waitMobileSubagentPage();

            await cdp.eval(`(() => {
        const group = document.querySelector('main.conversation .activity-group');
        if (group && !group.open) group.querySelector('summary')?.click();
      })()`);
            await h.waitFor(`Boolean(document.querySelector('main.conversation .subagent-item'))`);
            const mobileNestedCard = await cdp.eval(`(() => {
        const card = document.querySelector('main.conversation .subagent-item');
        const composerHidden = document.querySelector('main.conversation form')?.hidden === true;
        return card ? {
          role: card.getAttribute('role'),
          tabindex: card.getAttribute('tabindex'),
          hasOnClick: typeof card.onclick === 'function',
          composerHidden
        } : null;
      })()`);
            assert.equal(mobileNestedCard?.composerHidden, true, "手机只读子智能体整页必须隐藏输入区");
            assert.equal(mobileNestedCard?.role, null, "手机只读子智能体整页内的嵌套卡片不得可点击");
            assert.equal(mobileNestedCard?.tabindex, null);
            assert.equal(mobileNestedCard?.hasOnClick, false);

            // 点击返回回到 AGY 主会话，确认卡片恢复后真正执行第二次点击并再次进入 AGY 子智能体整页
            await h.waitFor(
              `document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
            );
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(`(() => {
        const main = document.querySelector('main.conversation');
        const back = document.getElementById('related-session-back');
        return main?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)}
          && back?.hidden === true
          && !document.querySelector('.workspace')?.inert;
      })()`);
            await cdp.eval(`(() => {
        const group = document.querySelector('main.conversation .turn[data-turn-id="agy-turn-1"] .activity-group');
        if (group && !group.open) group.querySelector('summary')?.click();
      })()`);
            await h.waitFor(`Boolean(document.querySelector(${JSON.stringify(completedCardSel)}))`);
            const secondMobileClick = await cdp.clickSelector(completedCardSel);
            assert.equal(secondMobileClick.hitSelf, true, "返回主会话后二次点击子智能体卡片必须命中");
            await waitMobileSubagentPage();
            // 等待二次进入子智能体页的在途读取完成，避免 finally 里 resetThreads 后迟到 404 触发 history.back() 撞上下一用例的 bootPage
            await h.waitFor(`(async () => {
          const reg = await import("/core/pane-registry.js");
          return !reg.getMainConversationPane()?.hasInFlightRead?.();
        })()`);

            assert.equal(cdp.exceptions.length, 0, `[Suite-12] 不得有未捕获运行时异常：${cdp.exceptions.join(" | ")}`);
          } finally {
            mock.resetThreads();
          }
        },
        { weight: 2 },
      );

    if (shouldRun("Suite-13"))
      subtest(
        "Suite-13: UI-007/UI-008 手机与 PC 子智能体菜单稳定性、多入口层级返回与全屏覆盖冻结",
        async ({ cdp, mock, h }) => {
          const AGY_PARENT_ID = "antigravity-77e5eafd-8976-43c6-99b8-a91a9642b832";
          const AGY_DONE_SUB_ID = "antigravity-agent-77e5eafd-8976-43c6-99b8-a91a9642b832__17146761-fde2-453f-8ad3-88890abe718d";
          const AGY_ACTIVE_SUB_ID = "antigravity-agent-77e5eafd-8976-43c6-99b8-a91a9642b832__33333333-4444-5555-6666-777777777777";
          const CODEX_ACTIVE_SUB_ID = "codex-subagent-active-13";
          const CODEX_DONE_SUB_ID = "codex-subagent-done-13";

          mock.resetThreads();
          try {
            mock.state.antigravitySessions = true;
            mock.state.threads.set(AGY_PARENT_ID, {
              id: AGY_PARENT_ID,
              title: "AGY 导航验收主会话",
              backend: "antigravity",
              instanceId: "antigravity:local",
              cwd: "/workspace/parity",
              model: "gemini-4-neon",
              reasoningEffort: "high",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: false,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false, goalComposer: false, compact: false, queue: true },
              turns: [
                {
                  id: "agy13-t1",
                  status: "completed",
                  items: [
                    { id: "agy13-u1", type: "userMessage", status: "completed", content: [{ type: "text", text: "测试子智能体导航" }] },
                    {
                      id: "agy13-card-done",
                      type: "collabAgentToolCall",
                      source: "antigravity",
                      tool: "spawn_agent",
                      displayName: "已完成 AGY 子代理",
                      displayStatus: "completed",
                      status: "completed",
                      agentThreadId: AGY_DONE_SUB_ID,
                    },
                    { id: "agy13-a1", type: "agentMessage", status: "completed", text: "AGY 导航验收正文" },
                  ],
                },
              ],
            });
            mock.state.threads.set(AGY_DONE_SUB_ID, {
              id: AGY_DONE_SUB_ID,
              title: "已完成 AGY 子代理",
              agentName: "已完成 AGY 子代理",
              viewKind: "subagent",
              parentThreadId: AGY_PARENT_ID,
              backend: "antigravity",
              instanceId: "antigravity:local",
              cwd: "/workspace/parity",
              model: "gemini-4-neon",
              reasoningEffort: "high",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: true,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false },
              turns: [
                {
                  id: "agy13-st1",
                  status: "completed",
                  items: [{ id: "agy13-sa1", type: "agentMessage", status: "completed", text: "已完成 AGY 子代理详情正文" }],
                },
              ],
            });
            mock.state.threads.set(AGY_ACTIVE_SUB_ID, {
              id: AGY_ACTIVE_SUB_ID,
              title: "运行中 AGY 子代理",
              agentName: "运行中 AGY 子代理",
              viewKind: "subagent",
              parentThreadId: AGY_PARENT_ID,
              backend: "antigravity",
              instanceId: "antigravity:local",
              cwd: "/workspace/parity",
              model: "gemini-4-neon",
              reasoningEffort: "high",
              status: { type: "active" },
              hasUnreadTurn: false,
              readOnly: true,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false },
              turns: [
                {
                  id: "agy13-st2",
                  status: "inProgress",
                  items: [{ id: "agy13-sa2", type: "agentMessage", status: "inProgress", text: "运行中 AGY 子代理详情正文" }],
                },
              ],
            });
            mock.state.threads.set(CODEX_ACTIVE_SUB_ID, {
              id: CODEX_ACTIVE_SUB_ID,
              title: "运行中 Codex 子代理",
              agentName: "运行中 Codex 子代理",
              viewKind: "subagent",
              parentThreadId: PARENT_ID,
              backend: "codex",
              instanceId: "codex:local",
              cwd: "/workspace/parity",
              model: "gpt-5.4",
              reasoningEffort: "medium",
              status: { type: "active" },
              hasUnreadTurn: false,
              readOnly: true,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false },
              turns: [
                {
                  id: "cdx13-st1",
                  status: "inProgress",
                  items: [{ id: "cdx13-sa1", type: "agentMessage", status: "inProgress", text: "运行中 Codex 子代理详情正文" }],
                },
              ],
            });
            mock.state.threads.set(CODEX_DONE_SUB_ID, {
              id: CODEX_DONE_SUB_ID,
              title: "已完成 Codex 子代理",
              agentName: "已完成 Codex 子代理",
              viewKind: "subagent",
              parentThreadId: PARENT_ID,
              backend: "codex",
              instanceId: "codex:local",
              cwd: "/workspace/parity",
              model: "gpt-5.4",
              reasoningEffort: "medium",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: true,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: false },
              turns: [
                {
                  id: "cdx13-st2",
                  status: "completed",
                  items: [{ id: "cdx13-sa2", type: "agentMessage", status: "completed", text: "已完成 Codex 子代理详情正文，查看 `src/demo.js`" }],
                },
              ],
            });

            const installMenuWatch = async () =>
              cdp.eval(`(() => {
        const menu = document.querySelector('.session-related-menu');
        window.__menuDrops = [];
        const record = (phase) => {
          if (!menu) return;
          const keys = [...menu.querySelectorAll('[data-menu-key^="subagent:"], [data-menu-key="open-subagents-list"]')].map(n => n.dataset.menuKey);
          const subGroup = menu.querySelector('section[aria-label="子智能体"]');
          const disabled = !!subGroup?.classList.contains('session-related-menu-disabled');
          if (!keys.length || disabled) {
            window.__menuDrops.push({ phase, keys, disabled, hash: location.hash, covered: !!document.querySelector('.session-related-menu-layer')?.inert });
          }
        };
        window.__menuWatchObserver?.disconnect();
        window.__menuWatchObserver = new MutationObserver(() => record('mutation'));
        if (menu) window.__menuWatchObserver.observe(menu, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
        record('init');
      })()`);

            // 1) 手机窄屏（AGY + 慢 read/thread 260ms）：会话菜单 -> "1 完成" 列表整页 -> 子智能体详情 -> 返回列表 -> 返回主会话
            await h.bootPage(MATRIX_TARGETS[2]);
            await h.openThreadInTarget(MATRIX_TARGETS[2], AGY_PARENT_ID, "AGY 导航验收正文");
            await cdp.clickSelector("#open-session-tools");
            await h.waitFor(
              `Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]') && document.querySelector('.session-related-menu [data-menu-key="subagent:${AGY_ACTIVE_SUB_ID}"]'))`,
            );
            await installMenuWatch();

            const beforeRelatedCount = mock.apiLog.filter(e => e.path === "/api/read/relatedThreads").length;
            let slowReadInFlight = 0;
            const slowReadIdleWaiters = new Set();
            const waitSlowReadsSettled = () =>
              slowReadInFlight === 0
                ? Promise.resolve()
                : new Promise(resolve => {
                    slowReadIdleWaiters.add(resolve);
                  });
            mock.state.onReadThread = async () => {
              slowReadInFlight += 1;
              try {
                await new Promise(resolve => setTimeout(resolve, 260));
                return null;
              } finally {
                slowReadInFlight -= 1;
                if (slowReadInFlight === 0) {
                  for (const done of [...slowReadIdleWaiters]) {
                    slowReadIdleWaiters.delete(done);
                    done();
                  }
                }
              }
            };

            // 点击“1 完成”打开子智能体列表整页（等待 220ms 滑入动画到位后再点击行）
            await cdp.clickSelector('.session-related-menu [data-menu-key="open-subagents-list"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible');
        const row = panel?.querySelector('.subagent-list-row[data-subagent-id="${AGY_DONE_SUB_ID}"]');
        return Boolean(panel && row && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);

            // 从列表整页点击已完成子智能体进入详情：校验入场过渡期间列表保持在 z-index:200 垫底（hidden=false + inert=true），
            // 避免先隐藏列表露出下层主会话背景与常驻会话菜单，待 170ms 动画结束后自动隐藏。
            await cdp.eval(`(() => {
        const panel = document.querySelector('.subagents-mobile');
        window.__subagentEntrySamples = [];
        const sample = (phase) => {
          const conv = document.querySelector('main.conversation');
          const rect = panel?.getBoundingClientRect?.();
          window.__subagentEntrySamples.push({
            phase,
            panelHidden: panel?.hidden ?? null,
            panelInert: panel?.inert ?? null,
            panelSuspendedClass: Boolean(panel?.classList?.contains('subagents-mobile-suspended')),
            panelLeft: rect ? Math.round(rect.left) : null,
            convThreadId: conv?.dataset?.threadId || '',
            relatedView: Boolean(document.querySelector('.workspace.related-session-view')),
          });
        };
        panel?.addEventListener('click', () => {
          queueMicrotask(() => sample('microtask'));
          requestAnimationFrame(() => sample('raf-1'));
        }, { once: true });
      })()`);
            await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${AGY_DONE_SUB_ID}"]`);
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_DONE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false && (document.querySelector('#messages')?.textContent || '').includes('已完成 AGY 子代理详情正文') && document.querySelector('.subagents-mobile')?.hidden === true`,
            );
            const entrySamples = await cdp.eval(`window.__subagentEntrySamples`);
            const microSample = entrySamples.find(item => item.phase === "microtask");
            assert.ok(microSample, "应采到点击子代理列表项后的同步过渡采样");
            assert.equal(microSample.relatedView, true, "点击后应立即进入关联子代理详情视图");
            assert.equal(microSample.panelHidden, false, `进入详情过渡期子代理列表不得提前隐藏露出主会话，实际=${JSON.stringify(entrySamples)}`);
            assert.equal(microSample.panelInert, true, "进入详情过渡期垫底列表须立即置 inert 禁交互");
            assert.equal(microSample.panelSuspendedClass, true, "进入详情过渡期垫底列表须挂载 subagents-mobile-suspended 类");
            assert.equal(microSample.panelLeft, 0, "进入详情过渡期垫底列表须留在视口 left=0 处覆盖下层");

            const detailBackAria = await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`);
            assert.equal(detailBackAria, "返回子智能体列表", "从子智能体列表整页进入详情时，返回按钮无障碍名称应为返回子智能体列表");

            // 点击返回：必须准确回到 .subagents-mobile 子智能体列表整页，绝不跳回主会话！
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(
              `!document.querySelector('.related-session-exit-layer') && document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)}`,
              8000,
            );
            const afterBackToList = await cdp.eval(`({
        listVisible: !!document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible'),
        rowPresent: !!document.querySelector('.subagents-mobile .subagent-list-row[data-subagent-id="${AGY_DONE_SUB_ID}"]'),
        hasListRoute: Boolean(history.state?.elvesSubagentsView),
        menuCovered: !!document.querySelector('.session-related-menu-layer')?.inert,
        mainThreadId: document.querySelector('main.conversation')?.dataset.threadId
      })`);
            assert.equal(afterBackToList.listVisible, true, `UI-008：从列表整页进子智能体详情后返回必须回到列表整页，实际=${JSON.stringify(afterBackToList)}`);
            assert.equal(afterBackToList.rowPresent, true);
            assert.equal(afterBackToList.hasListRoute, true);
            assert.equal(afterBackToList.menuCovered, true, "停留在列表整页时下层主会话菜单应保持覆盖冻结");
            assert.equal(afterBackToList.mainThreadId, AGY_PARENT_ID);

            // 验证浏览器前进（H1 -> H2）再经 Android 原生返回键回到列表（H2 -> H1），再经原生返回键回到主会话（H1 -> H0）
            await cdp.eval(`history.forward()`);
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_DONE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false`,
            );
            assert.equal(
              await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`),
              "返回子智能体列表",
              "浏览器前进回子智能体详情后应保持可返回子智能体列表",
            );
            await cdp.eval(`window.dispatchEvent(new CustomEvent('elves-native-back', { cancelable: true }))`);
            await h.waitFor(
              `Boolean(document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible') && !document.querySelector('.related-session-exit-layer'))`,
              8000,
            );
            assert.equal(
              await cdp.eval(`document.querySelector('.session-related-menu-layer')?.inert === true`),
              true,
              "原生返回键退回列表整页时下层会话菜单应继续冻结",
            );

            // 再经原生返回键退出列表整页：退回主会话并露出保持展开且从未清空的会话菜单
            await cdp.eval(`window.dispatchEvent(new CustomEvent('elves-native-back', { cancelable: true }))`);
            await h.waitFor(`!document.querySelector('.subagents-mobile') && document.querySelector('.session-related-menu-layer')?.inert === false`);
            await waitSlowReadsSettled();
            await h.waitFor(`(async () => {
          const reg = await import('/core/pane-registry.js');
          return !reg.getMainConversationPane()?.hasInFlightRead?.();
        })()`);

            const listFlowDrops = await cdp.eval(`window.__menuDrops`);
            assert.deepEqual(
              listFlowDrops,
              [],
              `UI-007：经列表页进入子智能体并返回全过程，会话菜单子智能体列表不得消失或置灰，实际=${JSON.stringify(listFlowDrops)}`,
            );
            const badRelatedCalls = mock.apiLog
              .slice(beforeRelatedCount)
              .filter(e => e.path === "/api/read/relatedThreads" && e.body?.threadId !== AGY_PARENT_ID);
            assert.deepEqual(badRelatedCalls, [], `进入/返回子智能体期间不得以子智能体 ID 发起 relatedThreads 请求，实际=${JSON.stringify(badRelatedCalls)}`);

            // 2) 手机窄屏入口 2（会话菜单运行中条目直接进详情）：进入与返回过程菜单不清空、返回直接落回主会话（不误开列表页）
            await installMenuWatch();
            await cdp.clickSelector(`.session-related-menu [data-menu-key="subagent:${AGY_ACTIVE_SUB_ID}"]`);
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_ACTIVE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
            );
            const directBackAria = await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`);
            assert.equal(directBackAria, "返回主会话");
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)} && !document.querySelector('.related-session-exit-layer') && document.querySelector('.session-related-menu-layer')?.inert === false`,
            );
            await waitSlowReadsSettled();
            await h.waitFor(`(async () => {
          const reg = await import('/core/pane-registry.js');
          return !reg.getMainConversationPane()?.hasInFlightRead?.();
        })()`);
            const directFlowDrops = await cdp.eval(`window.__menuDrops`);
            assert.deepEqual(
              directFlowDrops,
              [],
              `UI-007：从会话菜单直接点击运行中子智能体进出详情，菜单子智能体列表不得消失或置灰，实际=${JSON.stringify(directFlowDrops)}`,
            );
            assert.equal(await cdp.eval(`Boolean(document.querySelector('.subagents-mobile'))`), false, "从菜单直接进详情返回后不得误弹出子智能体列表页");

            // 3) 手机窄屏入口 3（正文子智能体卡片）与入口切换往返：关闭菜单后点正文卡片 -> 返回主会话（菜单保持关闭且不误弹列表页）
            await cdp.clickSelector("#open-session-tools");
            await h.waitFor(`document.querySelector('.session-related-menu-layer')?.hidden === true`);
            await cdp.eval(`(() => {
        const group = document.querySelector('main.conversation .turn[data-turn-id="agy13-t1"] .activity-group');
        if (group && !group.open) group.querySelector('summary')?.click();
      })()`);
            await h.waitFor(`Boolean(document.querySelector('main.conversation .subagent-item'))`);
            await cdp.clickSelector("main.conversation .subagent-item");
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_DONE_SUB_ID)} && document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
            );
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(AGY_PARENT_ID)} && !document.querySelector('.related-session-exit-layer')`,
            );
            assert.equal(await cdp.eval(`Boolean(document.querySelector('.subagents-mobile'))`), false, "从正文卡片进详情返回后不得误弹出列表页");
            assert.equal(
              await cdp.eval(`document.querySelector('.session-related-menu-layer')?.hidden === true`),
              true,
              "原菜单关闭时从正文卡片返回不得自动重开菜单",
            );

            // 4) 手机窄屏 Codex 主会话：测试侧边会话进出 + 文件/变更/后台任务覆盖冻结 + 列表页快速返回竞态（50ms 内不跳过列表页）
            mock.state.onReadThread = null;
            await h.openThreadInTarget(MATRIX_TARGETS[2], PARENT_ID, "父会话初始正文");
            await cdp.clickSelector("#open-session-tools");
            await h.waitFor(
              `Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]') && document.querySelector('.session-related-menu [data-menu-key="side:${CODEX_PARITY_ID}"]'))`,
            );

            // 4a) 手机进入侧边会话再返回，原主会话菜单的侧边/子智能体条目不得清空
            await installMenuWatch();
            await cdp.clickSelector(`.session-related-menu [data-menu-key="side:${CODEX_PARITY_ID}"]`);
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_PARITY_ID)} && document.getElementById('related-session-back')?.hidden === false && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
            );
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(PARENT_ID)} && !document.querySelector('.related-session-exit-layer') && document.querySelector('.session-related-menu-layer')?.inert === false`,
            );
            const sideFlowDrops = await cdp.eval(`window.__menuDrops`);
            assert.deepEqual(sideFlowDrops, [], `手机进出侧边会话期间，主会话菜单子智能体列表不得消失，实际=${JSON.stringify(sideFlowDrops)}`);

            // 4b) 手机打开“变更”、“文件”与“后台任务”全屏页期间，下层菜单与主会话均应冻结 inert；
            //     并验证变更退出 250ms 动画窗口内立即打开文件页不会发生脏 inert 解锁或抢焦
            await cdp.clickSelector('.session-related-menu [data-menu-key="changes"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            assert.deepEqual(
              await cdp.eval(`({
        menuInert: document.querySelector('.session-related-menu-layer')?.inert === true,
        convInert: document.querySelector('main.conversation')?.inert === true
      })`),
              { menuInert: true, convInert: true },
              "手机打开变更整页覆盖期间菜单与主会话均应冻结 inert",
            );
            await cdp.clickSelector(".session-tools-screen.session-tools-visible .session-tools-back");
            // 不等 250ms 变更退出动画完成，立即通过程序/菜单切到文件页，跨过 250ms 后校验主会话仍保持 inert=true 且未抢焦
            await new Promise(resolve => setTimeout(resolve, 25));
            await cdp.eval(`document.querySelector('.session-related-menu [data-menu-key="files"]')?.click()`);
            await h.waitFor(`(() => {
        const panel = document.querySelector('.session-files-screen.session-tools-visible');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            await new Promise(resolve => setTimeout(resolve, 320));
            assert.deepEqual(
              await cdp.eval(`({
        fileVisible: !!document.querySelector('.session-files-screen.session-tools-visible:not([hidden])'),
        menuInert: document.querySelector('.session-related-menu-layer')?.inert === true,
        convInert: document.querySelector('main.conversation')?.inert === true,
        activeId: document.activeElement?.id || ""
      })`),
              { fileVisible: true, menuInert: true, convInert: true, activeId: "" },
              "变更页 250ms 退出期内重入文件页不得解锁主会话或抢焦到 #open-session-tools",
            );
            await cdp.clickSelector(".session-files-screen.session-tools-visible .session-tools-back");
            await h.waitFor(
              `document.querySelector('.session-related-menu-layer')?.inert === false && document.querySelector('main.conversation')?.inert === false`,
            );

            await cdp.clickSelector('.session-related-menu [data-menu-key="task-records"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.task-mobile.session-tools-visible');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            assert.deepEqual(
              await cdp.eval(`({
        menuInert: document.querySelector('.session-related-menu-layer')?.inert === true,
        convInert: document.querySelector('main.conversation')?.inert === true
      })`),
              { menuInert: true, convInert: true },
              "手机打开后台任务整页覆盖期间菜单与主会话均应冻结 inert",
            );
            await cdp.clickSelector(".task-mobile.session-tools-visible .session-tools-back");
            await h.waitFor(
              `!document.querySelector('.task-mobile') && document.querySelector('.session-related-menu-layer')?.inert === false && document.querySelector('main.conversation')?.inert === false`,
            );

            // 4c) 手机从 Codex 列表整页点击子智能体后立即返回（不等待慢读结束）仍须准确返回列表整页
            mock.state.onReadThread = async () => {
              await new Promise(resolve => setTimeout(resolve, 260));
              return null;
            };
            await cdp.clickSelector('.session-related-menu [data-menu-key="open-subagents-list"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible');
        const row = panel?.querySelector('.subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]');
        return Boolean(panel && row && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]`);
            await h.waitFor(
              `document.getElementById('related-session-back')?.hidden === false && document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)}`,
            );
            // 170ms 入场动画尚未完成、260ms 慢读尚未结束时立即触发原生返回：须取消待隐藏定时器且准确回到列表整页，跨过 260ms 后列表不得被残留定时器误隐藏
            await cdp.eval(`window.dispatchEvent(new CustomEvent('elves-native-back', { cancelable: true }))`);
            await h.waitFor(
              `Boolean(document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible') && !document.querySelector('.related-session-exit-layer'))`,
              8000,
            );
            await new Promise(resolve => setTimeout(resolve, 260));
            assert.deepEqual(
              await cdp.eval(`(() => {
        const panel = document.querySelector('.subagents-mobile');
        return {
          hidden: panel?.hidden ?? null,
          inert: panel?.inert ?? null,
          suspendedClass: Boolean(panel?.classList?.contains('subagents-mobile-suspended')),
          visibleClass: Boolean(panel?.classList?.contains('session-tools-visible')),
          wsScrollLeft: document.querySelector('.workspace')?.scrollLeft ?? null,
        };
      })()`),
              { hidden: false, inert: false, suspendedClass: false, visibleClass: true, wsScrollLeft: 0 },
              "动画中段快速返回后，列表须保持可见可交互、不被残留 220ms 定时器误隐藏，且 .workspace 不发生横向偏移",
            );

            // 4d) 完整 H1 -> H2 -> H3（子智能体详情打开文件）-> 返回 H2 -> 返回 H1 -> 再进 H2/H3 后拉宽到桌面，点击返回不得死锁
            mock.state.onReadThread = null;
            await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]`);
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)} && Boolean(document.querySelector('main.conversation a.local-file-reference')) && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
            );
            await cdp.clickSelector("main.conversation a.local-file-reference");
            await h.waitFor(`(() => {
        const panel = document.querySelector('.session-tools-file-screen.session-tools-visible');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1 && (panel.textContent || '').includes('demo'));
      })()`);
            assert.equal(
              await cdp.eval(
                `document.querySelector('main.conversation')?.inert === true && document.querySelector('.session-related-menu-layer')?.inert === true`,
              ),
              true,
              "H3 文件页覆盖 H2 期间主面板与菜单均应保持 inert",
            );
            await cdp.clickSelector(".session-tools-file-screen.session-tools-visible .session-tools-back");
            await h.waitFor(
              `document.querySelector('main.conversation')?.inert === false && document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)}`,
            );
            assert.equal(
              await cdp.eval(`document.getElementById('related-session-back')?.getAttribute('aria-label')`),
              "返回子智能体列表",
              "H3 返回 H2 后仍须保留返回子智能体列表目标",
            );
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(
              `Boolean(document.querySelector('.subagents-mobile:not([hidden]).session-tools-visible') && !document.querySelector('.related-session-exit-layer'))`,
              8000,
            );

            // 4e) H1 -> H2 -> H3（文件页）后拉宽窗口到桌面 1280x860：隐藏文件页、aria-label 切为“返回主会话”，点击返回不得卡死 relatedBackPending，且不挂载 .subagents-mobile
            await cdp.clickSelector(`.subagents-mobile .subagent-list-row[data-subagent-id="${CODEX_DONE_SUB_ID}"]`);
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(CODEX_DONE_SUB_ID)} && Boolean(document.querySelector('main.conversation a.local-file-reference')) && getComputedStyle(document.querySelector('main.conversation')).transform === 'none'`,
            );
            await cdp.clickSelector("main.conversation a.local-file-reference");
            await h.waitFor(`(() => {
        const panel = document.querySelector('.session-tools-file-screen.session-tools-visible');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
            await h.waitFor(
              `!document.querySelector('.session-tools-file-screen.session-tools-visible') && document.getElementById('related-session-back')?.getAttribute('aria-label') === '返回主会话'`,
            );
            // 模拟在桌面宽屏停留触发一次关联会话 2s 轮询 reloadThread -> applyRelatedThreadMetadata -> syncThreadHash，
            // 确认已失效的 H3 returnToParent 绝不会被内存态复活，随后点返回仍不陷入 H3->H2 永久死锁
            const readsBeforePoll = mock.apiLog.filter(e => e.path === "/api/read/thread" && e.body?.threadId === CODEX_DONE_SUB_ID).length;
            await cdp.eval(`(async () => {
        const actions = await import('/core/actions.js');
        await actions.reloadThread();
      })()`);
            assert.ok(
              mock.apiLog.filter(e => e.path === "/api/read/thread" && e.body?.threadId === CODEX_DONE_SUB_ID).length > readsBeforePoll,
              "须真实完成一次跨断点后的 reloadThread 补读",
            );
            assert.equal(
              await cdp.eval(`history.state?.elvesRelatedSession?.returnToParent === true`),
              false,
              "跨断点补读后不得在已清理的 H3 历史条目上复活 returnToParent",
            );
            await cdp.clickSelector("#related-session-back");
            await h.waitFor(
              `document.querySelector('main.conversation')?.dataset.threadId === ${JSON.stringify(PARENT_ID)} && !document.querySelector('.related-session-exit-layer') && document.getElementById('related-session-back')?.hidden === true`,
              8000,
            );
            assert.equal(await cdp.eval(`Boolean(document.querySelector('.subagents-mobile'))`), false, "H2/H3 窄转宽后点击返回不得挂载移动端列表整页");
            assert.equal(await cdp.eval(`document.querySelector('main.conversation')?.inert === false`), true, "窄转宽返回主会话后主会话不得残留 inert");

            // 4f) 缺失主会话 404 退回欢迎页：打开移动端变更页期间触发缺失，须关闭变更页且重选正常会话后仍可打开会话菜单
            const MISSING_MAIN_ID = "thread-missing-suite13";
            mock.state.threads.set(MISSING_MAIN_ID, {
              id: MISSING_MAIN_ID,
              title: "将被删除的主会话",
              backend: "codex",
              instanceId: "codex:local",
              cwd: "/workspace/parity",
              model: "gpt-5.4",
              reasoningEffort: "medium",
              status: { type: "idle" },
              hasUnreadTurn: false,
              readOnly: false,
              ephemeral: false,
              capabilities: { subagents: true, sideThreads: true },
              turns: [
                {
                  id: "m13-t1",
                  status: "completed",
                  items: [{ id: "m13-a1", type: "agentMessage", status: "completed", text: "待缺失主会话正文" }],
                },
              ],
            });
            await h.bootPage(MATRIX_TARGETS[2]);
            await h.openThreadInTarget(MATRIX_TARGETS[2], MISSING_MAIN_ID, "待缺失主会话正文");
            await cdp.clickSelector("#open-session-tools");
            await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="changes"]'))`);
            await cdp.clickSelector('.session-related-menu [data-menu-key="changes"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            mock.state.threads.delete(MISSING_MAIN_ID);
            await cdp.eval(`(async () => {
        const rel = await import('/features/session/related.js');
        await rel.clearMissingThreadSelection(${JSON.stringify(MISSING_MAIN_ID)});
      })()`);
            await h.waitFor(
              `!document.querySelector('.session-tools-screen.session-tools-visible') && document.querySelector('main.conversation')?.inert === false`,
            );
            await h.openThreadInTarget(MATRIX_TARGETS[2], PARENT_ID, "父会话初始正文");
            await cdp.clickSelector("#open-session-tools");
            await h.waitFor(
              `document.querySelector('.session-related-menu-layer')?.hidden === false && Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]'))`,
            );

            // 4g) 跨断点路由不互锁：手机开变更页 -> 拉宽到桌面隐藏变更页 -> 缩窄回手机开后台任务页点返回 -> 不得复活旧变更页且主会话不得锁死 inert
            await cdp.clickSelector('.session-related-menu [data-menu-key="changes"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
            await h.waitFor(
              `!document.querySelector('.session-tools-screen.session-tools-visible:not(.subagents-mobile)') && document.querySelector('main.conversation')?.inert === false`,
            );
            assert.equal(await cdp.eval(`Boolean(history.state?.elvesTools)`), false, "跨断点隐藏变更页后应清除当前历史项的 elvesTools 路由键");
            await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
            await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="task-records"]'))`);
            await cdp.clickSelector('.session-related-menu [data-menu-key="task-records"]');
            await h.waitFor(`(() => {
        const panel = document.querySelector('.task-mobile.session-tools-visible');
        return Boolean(panel && Math.abs(panel.getBoundingClientRect().left) < 1);
      })()`);
            await cdp.clickSelector(".task-mobile.session-tools-visible .session-tools-back");
            await h.waitFor(`!document.querySelector('.task-mobile')`);
            // 负断言静默窗：关闭后台任务页后确认异步 popstate 不复活旧变更页
            await new Promise(resolve => setTimeout(resolve, 80));
            assert.deepEqual(
              await cdp.eval(`({
        changesRevived: !!document.querySelector('#session-tools-screen:not([hidden])'),
        convInert: document.querySelector('main.conversation')?.inert === true,
        menuInert: document.querySelector('.session-related-menu-layer')?.inert === true
      })`),
              { changesRevived: false, convInert: false, menuInert: false },
              "跨断点后再开后台任务返回不得复活旧变更页或将主会话永久锁死 inert",
            );

            // 5) PC 宽屏（1280x860）：常驻展开会话菜单切到 Codex 再切回 AGY（260ms 延迟），子智能体分组不得先置灰消失再弹出
            mock.state.onReadThread = null;
            await h.bootPage(MATRIX_TARGETS[0]);
            await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 导航验收正文");
            await cdp.clickSelector("#open-session-tools");
            await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]'))`);
            await h.openThreadInTarget(MATRIX_TARGETS[0], PARENT_ID, "父会话初始正文");
            mock.state.onReadThread = async body => {
              if (body?.threadId === AGY_PARENT_ID) await new Promise(resolve => setTimeout(resolve, 260));
              return null;
            };
            await cdp.eval(`(() => {
        window.__pcAgyDisabledDuringSwitch = false;
        const menu = document.querySelector('.session-related-menu');
        window.__pcSwitchObserver?.disconnect();
        window.__pcSwitchObserver = new MutationObserver(() => {
          const cur = document.querySelector('main.conversation')?.dataset.threadId;
          if (cur === ${JSON.stringify(AGY_PARENT_ID)}) {
            const subGroup = menu?.querySelector('section[aria-label="子智能体"]');
            if (subGroup?.classList.contains('session-related-menu-disabled')) {
              window.__pcAgyDisabledDuringSwitch = true;
            }
          }
        });
        if (menu) window.__pcSwitchObserver.observe(menu, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      })()`);
            await h.openThreadInTarget(MATRIX_TARGETS[0], AGY_PARENT_ID, "AGY 导航验收正文");
            await h.waitFor(`Boolean(document.querySelector('.session-related-menu [data-menu-key="open-subagents-list"]'))`);
            const pcDisabled = await cdp.eval(`window.__pcAgyDisabledDuringSwitch`);
            assert.equal(pcDisabled, false, "PC 切回曾加载的 AGY 会话期间，会话菜单子智能体分组不得闪现置灰禁用态");

            assert.equal(cdp.exceptions.length, 0, `[Suite-13] 不得有未捕获运行时异常：${cdp.exceptions.join(" | ")}`);
          } finally {
            mock.state.onReadThread = null;
            mock.resetThreads();
          }
        },
        { weight: 3 },
      );
  },
  { concurrency: 2 },
);
