// E28（阶段 3.1）：过程活动组（details.activity-group）收尾临界点时序不变量（LTL invariant）与故障注入验收。
// 断言：
// 1. G(settled -> G settled)：同一活动组（同时按 data-activity-group-id 与 turnId+首步 itemId 双键追踪防换键卸载绕过）
//    一旦进入 settled（data-running="false" 且摘要以「用时」开头），后续帧严禁回退为 running="true" 或「已处理」；
// 2. 无用户点击单向折叠律：未发生用户点击时，同一活动组的 open 属性严禁发生 true -> false -> true 弹开扑动；
// 3. UI-020 续跑活性前置校验：注入同轮后续工作或被动唤醒后，必须实际观测到新波次独立活动组进入 running="true" 实时计时，
//    同时防止通过把后续新工作永久冻死在 settled 来作弊通过单调性检查。

import { buildCodexPaginatedHistoryTurnSnapshot, compressGapMs, injectEndBoundaryFlappingFault } from "../derive.mjs";
import { makeCheckResult, sleep } from "../probe.mjs";
import {
  CLAUDE_HISTORY_EVENT,
  ITEM_UPDATED_EVENT,
  SHORT_ANSWER,
  backendOf,
  buildHistory,
  loadRecording,
  openWorkspaceApp,
  prepareRecording,
  resolveFixturePath,
  switchThreadInApp,
  syncMockTurn,
} from "../replay.mjs";

/**
 * 注入页面的活动组 LTL 单调性实时监视器源码（供 E28 自动检查与 watch.mjs 右上角 HUD 共用同一真源）。
 */
export const ACTIVITY_LTL_MONITOR_INIT_SOURCE = `(() => {
  const createMonitor = (selector = 'details.activity-group[data-activity-group-id]') => {
    const clickedKeys = new Set();
    const resolveGroupTurnId = (host, gid) =>
      host?.closest?.('[data-turn-id]')?.getAttribute('data-turn-id') ||
      String(gid || '').replace(/(?:-w\\d+)?-activity-\\d+(?:@r\\d+)?$/, '').replace(/:(?:pending-thinking|history-load-pending|wave-\\d+-pending-thinking)(?:@r\\d+)?$/, '');

    const onDocClick = ev => {
      const summary = ev.target?.closest?.('details.activity-group > summary');
      if (!summary || !ev.isTrusted) return;
      const host = summary.parentElement;
      const gid = host?.getAttribute('data-activity-group-id') || '';
      const turnId = resolveGroupTurnId(host, gid);
      const itemIds = (host?.getAttribute('data-activity-item-ids') || '').trim().split(/\\s+/)[0] || '';
      if (gid) clickedKeys.add('gid:' + gid);
      if (itemIds) clickedKeys.add('step:' + turnId + ':' + itemIds);
    };
    document.addEventListener('click', onDocClick, true);

    const state = {
      active: true,
      frames: 0,
      byKey: new Map(),
      liveGroupKeys: new Set(),
      foldedSettledKeys: new Set(),
      postFoldLiveGroupKeys: new Set(),
      settledRegressions: [],
      unclickedReopens: [],
      commentaryEscapes: [],
      // 通用物理不变量（与具体 bug/组件无关，覆盖全会话所有消息块、代码块、表格、卡片与横线）：
      itemPeakChars: new Map(),
      observedContentItemKeys: new Set(),
      everInsideDetailsItems: new Set(),
      prevBlockSnapshot: null,
      foldToggleAtByKey: new Map(),
      contentDrops: [],
      unexpectedShifts: [],
      pageErrors: [],
    };

    const onWinError = ev => {
      const msg = String(ev?.message || ev?.reason?.message || ev?.reason || '');
      if (msg && !msg.includes('ResizeObserver loop')) state.pageErrors.push(msg.slice(0, 160));
    };
    window.addEventListener('error', onWinError);
    window.addEventListener('unhandledrejection', onWinError);
    let lastUserInteractAt = 0;
    const markUserInteract = ev => {
      if (ev && ev.isTrusted) lastUserInteractAt = performance.now();
    };
    window.addEventListener('wheel', markUserInteract, { passive: true, capture: true });
    window.addEventListener('pointerdown', markUserInteract, { passive: true, capture: true });
    window.addEventListener('resize', () => { lastUserInteractAt = performance.now(); }, { passive: true });

    const STATIC_HISTORY_RE = /^(?:h|w\\d+|e2b\\d+|e28-\\d+)-/;
    const isStaticHistoryNode = node => {
      const idAttr = node.getAttribute('data-item-id') || node.getAttribute('data-activity-group-id') || '';
      const turnAttr = node.closest?.('[data-turn-id]')?.getAttribute('data-turn-id') || '';
      return STATIC_HISTORY_RE.test(idAttr) || STATIC_HISTORY_RE.test(turnAttr);
    };
    const isNodeShown = node => {
      if (!node || !node.isConnected) return false;
      const r = node.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) return false;
      const cs = getComputedStyle(node);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.05;
    };

    const findVisibleMainPane = () => {
      for (const pane of document.querySelectorAll('.conversation-pane[data-pane-kind="main"]')) {
        const r = pane.getBoundingClientRect();
        const st = getComputedStyle(pane);
        if (r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden') return pane;
      }
      return null;
    };

    const sampleNow = () => {
      if (!state.active) return;
      const pane = findVisibleMainPane();
      if (!pane) return;
      const threadId = pane.getAttribute('data-thread-id') || '';
      state.frames += 1;
      const t = Math.round(performance.now());
      for (const el of pane.querySelectorAll(selector)) {
        // 排除历史预置轮次（w1-turn-*, h-turn-*, e28*-turn-*）
        const gid = el.getAttribute('data-activity-group-id') || '';
        if (!gid || /^(?:h|w\\d+|e2b\\d+|e28-\\d+)-turn-/.test(gid)) continue;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        const summaryEl = el.querySelector(':scope > summary');
        if (!summaryEl) continue;
        const isPendingPlaceholder = /(?:^|[:-])pending-thinking(?:@r\\d+)?$/.test(gid);
        if (summaryEl.hidden) {
          // 诱因 ④（codex 01a2bc3a 图 3 检测）：无标题强制展开的 .activity-continuation 孤儿组若在出现 settled 折叠组时把过程说明裸露在外部，立即记为逃逸违例
          // （排除多轮对话新轮次尚未产出步骤时的合法空白占位 :pending-thinking「正在思考」）
          if (!isPendingPlaceholder && el.open && el.classList.contains('activity-continuation') && state.foldedSettledKeys.size >= 1) {
            const leakedText = (el.textContent || '').replace(/\\s+/g, ' ').trim();
            const escKey = 'escape:' + threadId + ':' + gid;
            if (leakedText.length > 0 && !state.commentaryEscapes.some(v => v.trackKey === escKey)) {
              state.commentaryEscapes.push({
                t,
                trackKey: escKey,
                gid,
                heightPx: Math.round(rect.height),
                preview: leakedText.slice(0, 40),
              });
            }
          }
          continue;
        }
        const summaryText = (summaryEl.textContent || '').replace(/\\s+/g, ' ').trim();
        const open = Boolean(el.open);
        const running = el.getAttribute('data-running') === 'true';
        const settled = !running && summaryText.startsWith('用时');
        const firstStep = (el.getAttribute('data-activity-item-ids') || '').trim().split(/\\s+/)[0] || '';
        const turnId = resolveGroupTurnId(el, gid);

        const keys = [['gid', 'gid:' + threadId + ':' + gid, 'gid:' + gid]];
        // 严格按 turnId + 首步 itemId 双键追踪（避免 Antigravity 多轮对话复用 agy-thought-1/2 跨轮撞键）
        if (firstStep) keys.push(['step', 'step:' + threadId + ':' + turnId + ':' + firstStep, 'step:' + turnId + ':' + firstStep]);

        const fullGidKey = 'gid:' + threadId + ':' + gid;
        if (running && open && !isPendingPlaceholder) {
          state.liveGroupKeys.add(fullGidKey);
          if (state.foldedSettledKeys.size >= 1 && !state.foldedSettledKeys.has(fullGidKey)) {
            state.postFoldLiveGroupKeys.add(fullGidKey);
          }
        }
        if (settled && !open) state.foldedSettledKeys.add(fullGidKey);

        for (const [kind, trackKey, clickKey] of keys) {
          const prev = state.byKey.get(trackKey) || {
            everSettled: false,
            everOpen: false,
            everClosedAfterOpen: false,
            closedHeight: 0,
            lastSummary: '',
          };
          if (prev.everSettled && (running || summaryText.startsWith('已处理'))) {
            if (!state.settledRegressions.some(v => v.trackKey === trackKey)) {
              state.settledRegressions.push({
                t,
                kind,
                trackKey,
                gid,
                from: prev.lastSummary,
                to: summaryText,
                running,
                open,
              });
            }
          }
          if (!clickedKeys.has(clickKey) && prev.everClosedAfterOpen && open) {
            if (!state.unclickedReopens.some(v => v.trackKey === trackKey)) {
              state.unclickedReopens.push({
                t,
                kind,
                trackKey,
                gid,
                deltaHeightPx: Math.round(rect.height - prev.closedHeight),
                summaryText,
              });
            }
          }
          const nextEverOpen = prev.everOpen || open;
          const justClosed = nextEverOpen && !open;
          state.byKey.set(trackKey, {
            everSettled: prev.everSettled || settled,
            everOpen: nextEverOpen,
            everClosedAfterOpen: prev.everClosedAfterOpen || justClosed,
            closedHeight: justClosed && !prev.everClosedAfterOpen ? rect.height : prev.closedHeight,
            lastSummary: settled ? summaryText : (prev.lastSummary || summaryText),
          });
        }
      }

      // 通用物理不变量采样（U1 内容非退化 + U2 非预期布局跳变 + U3 跨折叠容器逃逸）：
      // 从首条非静态历史前缀的可见用户消息起覆盖当前会话的全部波次与多轮内容（避免 allUsers.at(-1) 跳过同轮引导前波）
      const scroller = pane.querySelector('[role="log"]') || pane;
      const scrollerRect = scroller.getBoundingClientRect();
      const allUsers = [...scroller.querySelectorAll('[data-message-role="user"]')].filter(isNodeShown);
      const anchorUser = allUsers.find(u => !isStaticHistoryNode(u)) || allUsers.at(-1) || null;
      const curBlocks = [];
      const curVisibleItemKeys = new Set();
      for (const blk of scroller.querySelectorAll('[data-item-id], details.activity-group[data-activity-group-id], [data-role="turn-plan"], [data-role="edited-files-summary-card"], [data-role="transcript-error-item"], [data-role="activity-error-row"], [data-role="activity-error-details"], [data-role="reconnecting-status"], [data-message-role="error"], [data-role="turn-end-note"], [data-role="compaction-row"], [data-role="transcript-event-row"]')) {
        if (anchorUser && blk !== anchorUser && !(anchorUser.compareDocumentPosition(blk) & 4)) continue;
        if (blk.hasAttribute('data-item-id') && blk.parentElement?.closest('[data-item-id]')) continue;
        // 阶段 3.1 返工（R5② / 验收 M2）：仅对非助手正文的外层纯包装 <article data-item-id>（直接包裹折叠活动组/任务计划卡）交给内层计块；
        // 助手主回复 <article data-message-role="assistant"> 内联挂载 edited-files-summary-card 时绝不跳过外层助手正文，防止正文逃出 U1 掉字监控。
        const blkMsgRole = blk.getAttribute('data-message-role') || '';
        const blkRole = blk.getAttribute('data-role') || '';
        if (
          blk.hasAttribute('data-item-id') &&
          blkMsgRole !== 'assistant' &&
          !blk.classList.contains('activity-group') &&
          blkRole !== 'turn-plan' &&
          blkRole !== 'edited-files-summary-card' &&
          blk.querySelector('details.activity-group[data-activity-group-id], details[data-role="turn-plan"]')
        ) {
          continue;
        }
        // 内嵌在助手 <article data-message-role="assistant"> 内部的 edited-files-summary-card 在 sampleNow 中随父正文一起计位，不产生父子重叠伪间距。
        if (blkRole === 'edited-files-summary-card' && blk.parentElement?.closest('article[data-message-role="assistant"]')) {
          continue;
        }
        const rawId =
          blk.getAttribute('data-item-id') ||
          blk.getAttribute('data-activity-group-id') ||
          blk.getAttribute('data-plan-key') ||
          blkRole ||
          blkMsgRole ||
          '';
        if (!rawId || STATIC_HISTORY_RE.test(rawId) || isStaticHistoryNode(blk)) continue;
        if (!isNodeShown(blk)) continue;
        const insideDetails = Boolean(blk.parentElement?.closest('details.activity-group'));
        const blkTurnId = blk.closest?.('[data-turn-id]')?.getAttribute('data-turn-id') || '';
        const itemKey = threadId + '::' + (blkTurnId ? blkTurnId + '::' : '') + rawId;
        if (insideDetails) {
          state.everInsideDetailsItems.add(itemKey);
        } else if (state.everInsideDetailsItems.has(itemKey) && !blk.classList.contains('activity-group')) {
          if (!state.commentaryEscapes.some(v => v.trackKey === 'item-escape:' + itemKey)) {
            state.commentaryEscapes.push({
              t,
              trackKey: 'item-escape:' + itemKey,
              gid: rawId,
              heightPx: Math.round(blk.getBoundingClientRect().height),
              preview: (blk.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
            });
          }
        }
        if (insideDetails) continue;
        const r = blk.getBoundingClientRect();
        const cs = getComputedStyle(blk);
        // 阶段 3 过程步骤自动收起时允许对收起行及其上方行施加约 0.2s 合成层 WAAPI translateY 过渡（保持正文不动）；
        // 还原扣除行容器合成层 translateY 后的真实文档流坐标，避免把合法合成层平滑过渡误判为非预期布局间距跳变，同时 100% 保留对真实布局跳变的 2.5px 检测。
        const rowHost = blk.closest('[data-index]');
        let rowTranslateY = 0;
        if (rowHost) {
          const tStr = getComputedStyle(rowHost).transform;
          if (tStr && tStr !== 'none') {
            if (typeof DOMMatrixReadOnly === 'function') {
              const m42 = new DOMMatrixReadOnly(tStr).m42;
              if (Number.isFinite(m42)) rowTranslateY = m42;
            } else {
              const m = /matrix\\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\\s*([^)]+)\\)/.exec(tStr);
              if (m && Number.isFinite(Number(m[1]))) rowTranslateY = Number(m[1]);
            }
          }
        }
        const innerDetails = blk.tagName === 'DETAILS' ? blk : blk.querySelector(':scope > details');
        const isSummaryCard = blkRole === 'edited-files-summary-card';
        const isFoldHost = Boolean(innerDetails) || isSummaryCard;
        const foldOpen = innerDetails ? Boolean(innerDetails.open) : isSummaryCard ? blk.getAttribute('data-expanded') === 'true' : null;
        let textSource = innerDetails ? (innerDetails.querySelector(':scope > summary')?.textContent || '') : (blk.textContent || '');
        if (!innerDetails && blkMsgRole === 'assistant') {
          const bodyEl = blk.querySelector('[data-role="assistant-body"]');
          if (bodyEl) {
            textSource = bodyEl.textContent || '';
          } else {
            const inlineCard = blk.querySelector('[data-role="edited-files-summary-card"]');
            if (inlineCard && inlineCard.textContent) {
              textSource = textSource.replace(inlineCard.textContent, '');
            }
          }
        }
        const charCount = textSource.replace(/\\s+/g, '').length;
        if (!isFoldHost) {
          if (blk.hasAttribute('data-item-id') && charCount > 0) {
            state.observedContentItemKeys.add(itemKey);
          }
          curVisibleItemKeys.add(itemKey);
          const prevMeta = state.itemPeakChars.get(itemKey);
          const prevPeak = prevMeta ? prevMeta.peak : 0;
          if (prevPeak >= 16 && charCount < prevPeak * 0.82 && prevPeak - charCount >= 8) {
            if (!state.contentDrops.some(v => v.itemKey === itemKey)) {
              state.contentDrops.push({ t, itemKey, fromChars: prevPeak, toChars: charCount });
            }
          }
          state.itemPeakChars.set(itemKey, {
            peak: Math.max(prevPeak, charCount),
            lastTop: r.top,
            lastBottom: r.bottom,
            lastScrollTop: scroller.scrollTop,
            threadId,
            rawId,
            isUserLike: blk.getAttribute('data-message-role') === 'user' || rawId.includes('-steer-') || rawId.startsWith('remote-confirmed-input:'),
            sampleText: textSource.replace(/\\s+/g, '').slice(0, 16),
          });
        }
        curBlocks.push({
          key: itemKey,
          rowIndex: rowHost && rowHost.dataset?.index !== undefined ? Number(rowHost.dataset.index) : null,
          isFoldHost,
          open: foldOpen,
          top: r.top - rowTranslateY,
          bottom: r.bottom - rowTranslateY,
          width: Math.round(r.width),
          styleSig: [Math.round(r.width), cs.fontSize, cs.lineHeight].join('/'),
          chars: charCount,
        });
      }
      // U1 消失检出：已渲染 >=16 字且上一帧位于视口内部的顶层非折叠块，在无用户交互下若突然整块从 DOM 消失或隐藏
      // （且既未滑出视口外、也未被合法归入 details.activity-group 的 data-activity-item-ids、且非临时引导项被原生用户消息接替或停止退回排队区），立即记为掉字至 0
      if (performance.now() - lastUserInteractAt > 400 && scrollerRect.height > 80) {
        const groupedItemIds = new Set();
        for (const grp of scroller.querySelectorAll('details.activity-group[data-activity-item-ids]')) {
          for (const gidItem of (grp.getAttribute('data-activity-item-ids') || '').trim().split(/\\s+/)) {
            if (gidItem) groupedItemIds.add(gidItem);
          }
        }
        let userAndQueueText = null;
        const hasHandedOffUserText = sample => {
          if (!sample || sample.length < 8) return false;
          if (userAndQueueText === null) {
            const parts = [];
            for (const n of pane.querySelectorAll('[data-message-role="user"], [data-role="queued-list"], [data-queue-id], [role="listitem"]')) {
              if (isNodeShown(n)) parts.push((n.textContent || '').replace(/\\s+/g, ''));
            }
            userAndQueueText = parts.join('\\n');
          }
          return userAndQueueText.includes(sample);
        };
        for (const [itemKey, meta] of state.itemPeakChars.entries()) {
          if (meta.threadId !== threadId || meta.peak < 16 || curVisibleItemKeys.has(itemKey)) continue;
          if (groupedItemIds.has(meta.rawId)) continue;
          if (meta.isUserLike && hasHandedOffUserText(meta.sampleText)) continue;
          if (meta.rawId.startsWith('remote-confirmed-input:')) {
            const cid = meta.rawId.slice('remote-confirmed-input:'.length);
            if (cid) {
              const nativeReplaced = [...scroller.querySelectorAll('[data-item-id], [data-turn-id]')].some(
                n => (n.getAttribute('data-item-id') === cid || n.getAttribute('data-turn-id') === cid) && isNodeShown(n),
              );
              if (nativeReplaced) continue;
            }
          }
          if (meta.rawId.includes('-steer-') && pane.querySelector('[data-role="turn-end-note"]')) continue;
          const scrollDelta = Math.max(0, scroller.scrollTop - (meta.lastScrollTop ?? scroller.scrollTop));
          const projectedTop = meta.lastTop - scrollDelta;
          const wasInsideViewport = projectedTop >= scrollerRect.top + 48 && meta.lastTop <= scrollerRect.bottom - 20;
          if (!wasInsideViewport) continue;
          const domMatches = [...scroller.querySelectorAll('[data-item-id]')].filter(n => n.getAttribute('data-item-id') === meta.rawId);
          const stillInDomOffscreenOrSplitTurn = domMatches.some(n => {
            if (n.parentElement?.closest('details.activity-group')) return true;
            const nr = n.getBoundingClientRect();
            const cs = getComputedStyle(n);
            if (nr.width <= 1 || nr.height <= 1 || cs.display === 'none' || cs.visibility === 'hidden') return false;
            if (nr.bottom <= scrollerRect.top + 8 || nr.top >= scrollerRect.bottom - 8) return true;
            // remote/resync 将含中途引导的单轮合法拆分为 -steer-turn-* 后，同 rawId 正文完整迁入新 turnId 且在视口内可见且未掉字，不误报为掉字至 0。
            const visibleChars = (n.textContent || '').replace(/\\s+/g, '').length;
            return visibleChars >= meta.peak * 0.82;
          });
          if (!stillInDomOffscreenOrSplitTurn && !state.contentDrops.some(v => v.itemKey === itemKey)) {
            state.contentDrops.push({ t, itemKey, fromChars: meta.peak, toChars: 0 });
          }
        }
      }
      if (state.prevBlockSnapshot && state.prevBlockSnapshot.threadId === threadId && performance.now() - lastUserInteractAt > 400) {
        const prevList = state.prevBlockSnapshot.blocks;
        for (const blkItem of curBlocks) {
          if (!blkItem.isFoldHost) continue;
          const prevBlk = prevList.find(x => x.key === blkItem.key);
          if (prevBlk && prevBlk.isFoldHost && blkItem.open !== prevBlk.open) {
            state.foldToggleAtByKey.set(blkItem.key, t);
          }
        }
        for (let k = 1; k < curBlocks.length; k += 1) {
          const cur = curBlocks[k];
          const above = curBlocks[k - 1];
          const pIdx = prevList.findIndex(x => x.key === cur.key);
          if (pIdx < 1 || prevList[pIdx - 1].key !== above.key) continue;
          const pCur = prevList[pIdx];
          const pAbove = prevList[pIdx - 1];
          if (above.isFoldHost && (above.open !== pAbove.open || t - (state.foldToggleAtByKey.get(above.key) ?? -1e9) < 80)) continue;
          if (cur.isFoldHost && (cur.open !== pCur.open || t - (state.foldToggleAtByKey.get(cur.key) ?? -1e9) < 80)) continue;
          // 展开态活动组流式追加步骤时（commentary pb-3 与 CommandGroup mb-2 末行切换）高度正在生长，不把盒外塌陷的 8px 误报为相邻块异常跳变。
          if (above.isFoldHost && above.open === true && Math.abs((above.bottom - above.top) - (pAbove.bottom - pAbove.top)) > 2) continue;
          // 虚拟列表两块之间新插入了尚未画出首字的流式消息行时，data-index 差值变化，已不再是直接相邻的一对块。
          if (
            cur.rowIndex !== null &&
            above.rowIndex !== null &&
            pCur.rowIndex !== null &&
            pAbove.rowIndex !== null &&
            cur.rowIndex - above.rowIndex !== pCur.rowIndex - pAbove.rowIndex
          ) {
            continue;
          }
          const curGap = +(cur.top - above.bottom).toFixed(1);
          const prevGap = +(pCur.top - pAbove.bottom).toFixed(1);
          const gapDelta = Math.abs(curGap - prevGap);
          if (gapDelta > 2.5 && !state.unexpectedShifts.some(v => v.pairKey === above.key + '->' + cur.key)) {
            state.unexpectedShifts.push({
              t,
              pairKey: above.key + '->' + cur.key,
              fromGapPx: prevGap,
              toGapPx: curGap,
              deltaPx: +gapDelta.toFixed(1),
            });
          }
          if (!cur.isFoldHost && cur.chars > 0 && cur.chars === pCur.chars && cur.styleSig !== pCur.styleSig) {
            if (!state.unexpectedShifts.some(v => v.pairKey === 'style:' + cur.key)) {
              state.unexpectedShifts.push({
                t,
                pairKey: 'style:' + cur.key,
                fromGapPx: 0,
                toGapPx: 0,
                deltaPx: 0,
                styleChange: pCur.styleSig + ' -> ' + cur.styleSig,
              });
            }
          }
        }
      }
      state.prevBlockSnapshot = { threadId, blocks: curBlocks };
    };

    // U5：采集当前主面板顶层可见块的终态结构指纹，用于「流式终态 === 整页冷重载」1:1 自动同构对账
    const captureDigest = () => {
      const pane = findVisibleMainPane();
      if (!pane) return [];
      const scroller = pane.querySelector('[role="log"]') || pane;
      const allUsers = [...scroller.querySelectorAll('[data-message-role="user"]')].filter(isNodeShown);
      const anchorUser = allUsers.find(u => !isStaticHistoryNode(u)) || allUsers.at(-1) || null;
      const digest = [];
      let prevBottom = null;
      for (const blk of scroller.querySelectorAll('[data-message-role="user"], article[data-message-role="assistant"], [data-role="transcript-error-item"], [data-role="activity-error-row"], [data-role="activity-error-details"], [data-role="reconnecting-status"], [data-message-role="error"], details.activity-group, [data-role="turn-plan"], [data-role="edited-files-summary-card"], [data-role="turn-end-note"], [data-role="compaction-row"], [data-role="transcript-event-row"]')) {
        if (anchorUser && blk !== anchorUser && !(anchorUser.compareDocumentPosition(blk) & 4)) continue;
        if (blk.parentElement?.closest('details.activity-group')) continue;
        if (isStaticHistoryNode(blk)) continue;
        if (!isNodeShown(blk)) continue;
        const r = blk.getBoundingClientRect();
        const isDetails = blk.tagName === 'DETAILS';
        const roleAttr = blk.getAttribute('data-role') || '';
        const msgRole = blk.getAttribute('data-message-role') || '';
        const isSummaryCard = roleAttr === 'edited-files-summary-card';
        const isInlineSummaryCard = isSummaryCard && Boolean(blk.parentElement?.closest('article[data-message-role="assistant"]'));
        // 阶段 3.1 返工（R5② / 验收 M1+M2）：先取 data-message-role / data-role（含真实报错卡 transcript-error-item 等），
        // 避免 <details data-role="turn-plan"> 误标为 activity-group，并隔离内联 edited-files-summary-card 文本与坐标防负间距。
        const kind =
          msgRole ||
          roleAttr ||
          (isDetails ? (blk.classList.contains('activity-continuation') ? 'orphan-continuation' : 'activity-group') : 'block');
        let text = isDetails ? (blk.querySelector(':scope > summary')?.textContent || '') : (blk.textContent || '');
        if (!isDetails && msgRole === 'assistant') {
          const bodyEl = blk.querySelector('[data-role="assistant-body"]');
          if (bodyEl) {
            text = bodyEl.textContent || '';
          } else {
            const inlineCard = blk.querySelector('[data-role="edited-files-summary-card"]');
            if (inlineCard && inlineCard.textContent) {
              text = text.replace(inlineCard.textContent, '');
            }
          }
        }
        const cleanChars = text.replace(/\\s+/g, '').length;
        const sig = isDetails
          ? (text.trim().split(/\\s+/)[0] || 'summary') + ':open=' + Boolean(blk.open)
          : isSummaryCard
            ? 'expanded=' + (blk.getAttribute('data-expanded') === 'true') + ':chars=' + cleanChars
            : 'chars=' + cleanChars;
        const gapPx = isInlineSummaryCard ? 0 : prevBottom === null ? 0 : Math.round(r.top - prevBottom);
        if (!isInlineSummaryCard) {
          prevBottom = r.bottom;
        }
        digest.push({ kind, sig, gapPx });
      }
      return digest;
    };

    const loop = () => {
      if (!state.active) return;
      sampleNow();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);

    return {
      sampleNow,
      captureDigest,
      reset() {
        state.frames = 0;
        state.byKey.clear();
        state.liveGroupKeys.clear();
        state.foldedSettledKeys.clear();
        state.postFoldLiveGroupKeys.clear();
        state.settledRegressions.length = 0;
        state.unclickedReopens.length = 0;
        state.commentaryEscapes.length = 0;
        state.itemPeakChars.clear();
        state.observedContentItemKeys.clear();
        state.everInsideDetailsItems.clear();
        state.prevBlockSnapshot = null;
        state.foldToggleAtByKey.clear();
        state.contentDrops.length = 0;
        state.unexpectedShifts.length = 0;
        state.pageErrors.length = 0;
      },
      snapshot() {
        sampleNow();
        return {
          frames: state.frames,
          liveGroupCount: state.liveGroupKeys.size,
          foldedSettledCount: state.foldedSettledKeys.size,
          postFoldLiveGroupCount: state.postFoldLiveGroupKeys.size,
          observedContentItems: state.observedContentItemKeys.size,
          settledRegressions: [...state.settledRegressions],
          unclickedReopens: [...state.unclickedReopens],
          commentaryEscapes: [...state.commentaryEscapes],
          contentDrops: [...state.contentDrops],
          unexpectedShifts: [...state.unexpectedShifts],
          pageErrors: [...state.pageErrors],
        };
      },
      stop() {
        sampleNow();
        state.active = false;
        document.removeEventListener('click', onDocClick, true);
        window.removeEventListener('error', onWinError);
        window.removeEventListener('unhandledrejection', onWinError);
        return this.snapshot();
      },
    };
  };

  window.__elvesCreateActivityLtlMonitor = createMonitor;
  return 1;
})()`;

export function syncFaultEventToMock(mock, threadId, turn, baseHistory, event, { includeCommentaryInContext = true } = {}) {
  const s = mock.getState();
  const thread = s.threads[threadId];
  const past = baseHistory ?? (s.historyByThread[threadId] ?? []).filter(t => t.id !== turn.id);
  const p = event.params ?? {};
  let nextStatus = thread.status;
  let nextPassiveId = thread.passiveActiveTurnId ?? null;
  let nextPassiveStart = thread.passiveStartedAtMs ?? null;
  if (event.method === "thread/status/changed") {
    if (p.status) nextStatus = p.status;
    if (Object.hasOwn(p, "passiveActiveTurnId")) nextPassiveId = p.passiveActiveTurnId;
    if (Object.hasOwn(p, "passiveStartedAtMs")) nextPassiveStart = p.passiveStartedAtMs;
  } else if (event.method === CLAUDE_HISTORY_EVENT && p.thread?.status) {
    nextStatus = p.thread.status;
  } else {
    const running = turn.status === "inProgress" || Boolean(nextPassiveId);
    nextStatus = running ? { type: "active", activeFlags: [] } : { type: "idle" };
    if (event.method === "turn/completed") nextPassiveId = null;
  }
  const active = nextStatus?.type === "active" || Boolean(nextPassiveId);
  const storedTurn =
    thread?.backend === "codex" && turn.status !== "inProgress" && Array.isArray(turn.items) && turn.items.length > 40
      ? buildCodexPaginatedHistoryTurnSnapshot(turn, { pageLimit: 40, includeCommentaryInContext })
      : structuredClone(turn);
  mock.setState({
    threads: {
      ...s.threads,
      [threadId]: {
        ...thread,
        status: nextStatus,
        passiveActiveTurnId: nextPassiveId,
        passiveStartedAtMs: nextPassiveStart,
        priority: { ...(thread.priority ?? {}), active, attentionState: active ? "active" : "idle" },
      },
    },
    historyByThread: {
      ...s.historyByThread,
      [threadId]: [...past, storedTurn],
    },
  });
}

export function diffTerminalDigests(streamDigest, coldDigest) {
  const diffs = [];
  if (!Array.isArray(streamDigest) || !Array.isArray(coldDigest) || streamDigest.length === 0 || coldDigest.length === 0) {
    diffs.push(`终态指纹为空（流式 ${streamDigest?.length ?? 0} 块 vs 冷重载 ${coldDigest?.length ?? 0} 块）`);
    return diffs;
  }
  if (streamDigest.length !== coldDigest.length) {
    diffs.push(
      `顶层可见块数量不一致：流式终态 ${streamDigest.length} 块（${streamDigest.map(d => d.kind).join(",")}） vs 冷重载 ${coldDigest.length} 块（${coldDigest.map(d => d.kind).join(",")}）`,
    );
    return diffs;
  }
  for (let i = 0; i < streamDigest.length; i += 1) {
    const a = streamDigest[i];
    const b = coldDigest[i];
    if (a.kind !== b.kind || a.sig !== b.sig) {
      diffs.push(`第 ${i + 1} 块结构/内容不一致：流式 [${a.kind} ${a.sig}] vs 冷重载 [${b.kind} ${b.sig}]`);
    } else if (i > 0 && Math.abs(a.gapPx - b.gapPx) > 3) {
      diffs.push(`第 ${i + 1} 块（${a.kind}）上方间距不一致：流式 ${a.gapPx}px vs 冷重载 ${b.gapPx}px`);
    }
  }
  return diffs;
}

export async function verifyStreamVsColdReloadParity(cdp, threadId, streamDigest) {
  const isTransientNavError = err => {
    const msg = String(err?.message || err || "");
    return /(-32000|Promise was collected|Execution context was destroyed|Cannot find context|Inspected target navigated)/i.test(msg);
  };
  await cdp.eval(`window.__elvesPreReloadMarker = 1;`).catch(() => {});
  await cdp.send("Page.reload", { ignoreCache: false });
  for (let w = 0; w < 80; w += 1) {
    await sleep(120);
    let ready = false;
    try {
      // 阶段 3.1 返工（R5③ / S4）：先确认已进入重载后新文档上下文（!window.__elvesPreReloadMarker），
      // 容忍导航切换瞬态 CDP 上下文销毁，并兼容纯工具/中断/报错轮次就绪判定。
      ready = await cdp.eval(
        `(() => { if (window.__elvesPreReloadMarker) return false; const p = document.querySelector('.conversation-pane[data-pane-kind="main"][data-thread-id=${JSON.stringify(threadId)}]'); const s = p?.querySelector('[role="log"]'); if (!s) return false; const hasUser = s.querySelectorAll('[data-message-role="user"]').length > 0; const hasBody = s.querySelectorAll('article[data-message-role="assistant"], details.activity-group, [data-role="turn-end-note"], [data-role="transcript-error-item"], [data-role="activity-error-row"], [data-role="activity-error-details"], [data-role="reconnecting-status"], [data-message-role="error"], [data-role="turn-plan"], [data-role="edited-files-summary-card"]').length > 0; return hasUser && hasBody; })()`,
      );
    } catch (err) {
      if (!isTransientNavError(err)) throw err;
    }
    if (ready) break;
  }
  await sleep(350);
  let coldDigest = [];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await cdp.eval(ACTIVITY_LTL_MONITOR_INIT_SOURCE);
      coldDigest = await cdp.eval(`(() => { const m = window.__elvesCreateActivityLtlMonitor(); const d = m.captureDigest(); m.stop(); return d; })()`);
      break;
    } catch (err) {
      if (!isTransientNavError(err) || attempt === 4) throw err;
      await sleep(200);
    }
  }
  return { coldDigest, mismatches: diffTerminalDigests(streamDigest, coldDigest) };
}

export async function runE28({ assetRoot, fixturesDir, limits, selectorOverride = null }) {
  const targets = [
    { fixtureName: "agy-steps", threadId: "th-conv-rich", prefix: "e28-0" },
    { fixtureName: "claude-steps", threadId: "th-tools", prefix: "e28-1" },
    { fixtureName: "codex-steps", threadId: "th-queued", prefix: "e28-2" },
  ];
  const historyMap = {};
  const backendByThread = {};
  const rawByFixture = {};
  for (const t of targets) {
    const raw = loadRecording(resolveFixturePath(fixturesDir, t.fixtureName));
    rawByFixture[t.fixtureName] = raw;
    historyMap[t.threadId] = buildHistory(6, { prefix: t.prefix });
    backendByThread[t.threadId] = backendOf(raw.threadId);
  }

  const app = await openWorkspaceApp({
    assetRoot,
    history: historyMap,
    startThread: targets[0].threadId,
    mobile: false,
    desktop: true,
    width: 1440,
    height: 1000,
    cpu: 1,
    patchState: base => {
      const threads = { ...base.threads };
      for (const t of targets) {
        const backend = backendByThread[t.threadId];
        if (threads[t.threadId]) {
          threads[t.threadId] = { ...threads[t.threadId], backend, instanceId: `${backend}:local` };
        }
      }
      return { threads, extraCapabilities: { messageEditHistory: true } };
    },
  });

  try {
    await app.cdp.eval(ACTIVITY_LTL_MONITOR_INIT_SOURCE);
    const results = [];
    const limSettled = limits["E28.settledRegressions"];
    const limReopen = limits["E28.unclickedReopens"];
    const limEscape = limits["E28.commentaryEscapes"];
    const limDrops = limits["E28.contentDrops"] ?? 0;
    const limShifts = limits["E28.unexpectedShifts"] ?? 0;
    const limParity = limits["E28.reloadParityMismatches"] ?? 0;

    for (let idx = 0; idx < targets.length; idx += 1) {
      const { fixtureName, threadId } = targets[idx];
      if (idx > 0) await switchThreadInApp(app.cdp, threadId, 200);
      const raw = rawByFixture[fixtureName];
      const baseHistory = historyMap[threadId];
      const turn = { id: `live-e28-${idx}`, status: "inProgress", items: [] };
      const prepared = prepareRecording(raw, {
        threadId,
        turn,
        historyIds: baseHistory.map(h => h.id),
        text: SHORT_ANSWER,
      });
      const faultEvents = injectEndBoundaryFlappingFault(prepared.events, prepared, prepared.backend, threadId);

      await app.cdp.eval(`window.__ux.start({ light: true }); 1`);
      const selArg = selectorOverride ? JSON.stringify(selectorOverride) : "undefined";
      await app.cdp.eval(`window.__e28Mon = window.__elvesCreateActivityLtlMonitor(${selArg}); 1`);

      for (let i = 0; i < faultEvents.length; i += 1) {
        const [at, ev] = faultEvents[i];
        const rawGap = i ? at - faultEvents[i - 1][0] : 0;
        const nearEnd = i >= Math.max(0, prepared.from - 1);
        const waitMs = compressGapMs(rawGap, { maxGapMs: nearEnd ? 220 : 120, speed: nearEnd ? 1.5 : 8 });
        if (waitMs > 0) await sleep(waitMs);
        prepared.apply(ev);
        if (ev.method === "thread/status/changed" || ev.method === CLAUDE_HISTORY_EVENT || ev.method === "turn/completed") {
          syncFaultEventToMock(app.mock, threadId, turn, baseHistory, ev);
        } else {
          syncMockTurn(app.mock, threadId, turn, baseHistory);
        }
        app.mock.pushEvent(ev);
        // 关键临界点事件后强制让页面至少经过两帧 rAF 排版采样，绝不合并吞掉中间瞬态帧
        if (
          nearEnd &&
          (ev.method === "turn/completed" ||
            ev.method === "thread/status/changed" ||
            ev.method === CLAUDE_HISTORY_EVENT ||
            ev.method === ITEM_UPDATED_EVENT ||
            ev.method === "item/started" ||
            ev.method === "item/completed")
        ) {
          await app.cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        }
      }

      await sleep(500);
      const streamDigest = await app.cdp.eval(`window.__e28Mon.captureDigest()`);
      const snap = await app.cdp.eval(`window.__e28Mon.stop()`);
      const ux = await app.cdp.eval(`window.__ux.stop()`);
      let parityMismatches = [];
      if (!selectorOverride) {
        const parity = await verifyStreamVsColdReloadParity(app.cdp, threadId, streamDigest);
        parityMismatches = parity.mismatches;
        await app.cdp.eval(ACTIVITY_LTL_MONITOR_INIT_SOURCE);
      }

      const unmeasuredReasons = [];
      if (typeof limSettled !== "number" || typeof limReopen !== "number" || typeof limEscape !== "number") {
        unmeasuredReasons.push("limits.json 缺少 E28.settledRegressions / E28.unclickedReopens / E28.commentaryEscapes");
      }
      if ((snap.frames ?? 0) < 15) {
        unmeasuredReasons.push(`采样帧数不足（仅 ${snap.frames ?? 0} 帧）`);
      }
      if ((snap.liveGroupCount ?? 0) < 1) {
        unmeasuredReasons.push("未观测到任何带实质步骤的运行态 details.activity-group（选择器可能已失效）");
      }
      if ((snap.foldedSettledCount ?? 0) < 1) {
        unmeasuredReasons.push("未观测到任何自动收起的 settled 活动组");
      }
      if ((snap.observedContentItems ?? 0) < 1) {
        unmeasuredReasons.push("未观测到任何带 data-item-id 的非折叠普通消息块（U1/U2 采样器选择器可能已失效）");
      }

      const regCount = snap.settledRegressions?.length ?? 0;
      const reopenCount = snap.unclickedReopens?.length ?? 0;
      const escapeCount = snap.commentaryEscapes?.length ?? 0;
      const dropCount = snap.contentDrops?.length ?? 0;
      const shiftCount = snap.unexpectedShifts?.length ?? 0;
      const parityCount = parityMismatches.length;
      const postFoldLiveCount = snap.postFoldLiveGroupCount ?? 0;
      // UI-020 活性核验：首波自动折叠后，同轮续跑阶段必须产生至少 1 个新的独立 live 活动组（排除首波 :pending-thinking 占位），禁止靠永久冻死整轮计时绕过单调性
      const ui020SecondWaveOk = postFoldLiveCount >= 1;
      const passed =
        regCount <= limSettled &&
        reopenCount <= limReopen &&
        escapeCount <= limEscape &&
        dropCount <= limDrops &&
        shiftCount <= limShifts &&
        parityCount <= limParity &&
        ui020SecondWaveOk;
      const details = [
        ...(snap.settledRegressions || []).map(
          v => `[G(settled->G settled) 违例 @${v.t}ms] ${v.trackKey}: "${v.from}" -> "${v.to}" (running=${v.running}, open=${v.open})`,
        ),
        ...(snap.unclickedReopens || []).map(v => `[无点击 open 弹开 @${v.t}ms] ${v.trackKey}: 高度突增 +${v.deltaHeightPx}px (${v.summaryText})`),
        ...(snap.commentaryEscapes || []).map(v => `[过程说明/子块逃逸 @${v.t}ms] ${v.trackKey}: 折叠组外裸露展开 +${v.heightPx}px ("${v.preview}")`),
        ...(snap.contentDrops || []).map(v => `[通用字数退化 @${v.t}ms] ${v.itemKey}: ${v.fromChars} -> ${v.toChars} 字`),
        ...(snap.unexpectedShifts || []).map(v =>
          v.styleChange
            ? `[通用样式突变 @${v.t}ms] ${v.pairKey}: ${v.styleChange}`
            : `[通用间距突变 @${v.t}ms] ${v.pairKey}: ${v.fromGapPx}px -> ${v.toGapPx}px (Δ${v.deltaPx}px)`,
        ),
        ...parityMismatches.map(m => `[流式终态≠冷重载] ${m}`),
        ...(!ui020SecondWaveOk && regCount === 0 && reopenCount === 0 && escapeCount === 0
          ? [`[UI-020 活性缺失] 首波收起后观测到 ${postFoldLiveCount} 个次波运行态活动组（预期首波封口后后续工作开启新的独立实时计时活动组）`]
          : []),
      ];

      results.push(
        makeCheckResult({
          id: "E28",
          target: `${fixtureName}-fault`,
          device: "电脑",
          passed,
          errors: ux.errors,
          unmeasuredReasons,
          preconditions: {
            frames: snap.frames,
            liveGroupCount: snap.liveGroupCount,
            foldedSettledCount: snap.foldedSettledCount,
            postFoldLiveGroupCount: postFoldLiveCount,
            observedContentItems: snap.observedContentItems ?? 0,
          },
          value: {
            settledRegressions: regCount,
            unclickedReopens: reopenCount,
            commentaryEscapes: escapeCount,
            contentDrops: dropCount,
            unexpectedShifts: shiftCount,
            reloadParityMismatches: parityCount,
            postFoldLiveGroups: postFoldLiveCount,
          },
          limit: {
            settledRegressions: limSettled,
            unclickedReopens: limReopen,
            commentaryEscapes: limEscape,
            contentDrops: limDrops,
            unexpectedShifts: limShifts,
            reloadParityMismatches: limParity,
          },
          summary: `回退 ${regCount}、弹开 ${reopenCount}、逃逸 ${escapeCount}、掉字 ${dropCount}、跳变 ${shiftCount}、冷重载差 ${parityCount}（上限均 0），次波活跃组 ${postFoldLiveCount} 个`,
          details,
          rerunCmd: "npm run experience:check -- --only E28",
        }),
      );
    }

    return results;
  } finally {
    await app.close();
  }
}
