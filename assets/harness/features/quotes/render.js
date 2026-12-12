// OPT-011 引用展示组件（编辑框合规弹性胶囊栏、点击预览 Popover、气泡内静态禁止展开引用条、定位原内容降级引擎）。
// 用户定稿（2026-12-08）：
// 1. 已发送气泡内彻底去除展开效果、不允许展开：单条渲染 1 行紧凑微引用条，多条渲染单行紧凑横排微胶囊，点击直接定位原内容；
// 2. 编辑框胶囊栏与 .composer-attachments（80×80 / 40×40 外部上传附件）物理分区，「清空引用」绝不误删上传附件；
// 3. 胶囊基于 --control-font-size-sm 弹性高度，必须配前置线性图标（非仅靠色条，符合 DESIGN.md 第 13 条），
//    × 按钮在触屏经伪元素扩充热区至 >=32×32px（符合 DESIGN.md 第 115 条），点击胶囊弹出轻量预览 Popover。

import { createButton } from "../../ui/button.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { pathContainsNode, registerOverlay } from "../../core/overlay-coordinator.js";
import { getConversationPanesForThread, getMainConversationPane } from "../../core/pane-registry.js";
import { getSidebar } from "../../core/state.js";
import { sessionTools } from "../shell-state.js";
import { revealActivityItem } from "../messages/activity-state.js";
import { quoteIconName, quotePreviewText, quoteShortLabel } from "./model.js";

const MENU_EXIT_MS = 120;
let activePreview = null; // { node, trigger, container, quoteId, timer, ownerPaneId, onRemove }
let overlayRegistered = false;

// 用户要求（2026-12-08）去除所有引用展示中的来源/角色信息描述（如“AI 回复”“我的消息”“思考过程”“命令输出”“错误详情”“AI 代码”“代码片段”）：
// - 带 path 的文件/Diff/文档/工作区整文件引用保持展示等宽文件名/行号/位置；
// - 无 path 的消息/代码引用直接展示单行摘录文本，不前置来源信息描述（同时覆盖历史旁路已存储的 label 字段），仅当摘录为空时兜底回退。
function quoteDisplayLabel(quote) {
  if (!quote || typeof quote !== "object") return "引用内容";
  if (quote.path) return quoteShortLabel(quote);
  const preview = quotePreviewText(quote);
  if (preview) return preview;
  return quoteShortLabel(quote);
}

function ensurePreviewOverlayRegistered() {
  if (overlayRegistered) return;
  overlayRegistered = true;
  registerOverlay({
    id: "quote-preview-popover",
    kind: "quote-preview",
    escPriority: 16,
    getOwnerPaneId: () => activePreview?.ownerPaneId || null,
    isOpen: () => Boolean(activePreview && activePreview.node?.isConnected),
    containsPath: path =>
      Boolean(
        activePreview &&
          (pathContainsNode(path, activePreview.node) || (activePreview.trigger && pathContainsNode(path, activePreview.trigger))),
      ),
    close: (reason, event) => {
      if (!activePreview) return false;
      if (reason === "escape" && event) {
        event.preventDefault();
        event.stopPropagation();
      }
      const restore = reason === "escape" ? activePreview.trigger : null;
      closeQuotePreviewPopover({ immediate: reason === "owner-hidden" || reason === "owner-disposed" });
      if (restore?.isConnected && typeof restore.focus === "function") {
        try {
          restore.focus({ preventScroll: true });
        } catch {}
      }
      return true;
    },
  });
}

export function closeQuotePreviewPopover({ immediate = false, ownerPaneId = null, container = null } = {}) {
  const current = activePreview;
  if (!current) return;
  if (ownerPaneId && current.ownerPaneId !== ownerPaneId) return;
  if (container && current.container !== container) return;
  activePreview = null;
  current.cleanupTracking?.();
  if (current.trigger?.classList) {
    current.trigger.classList.remove("is-previewing");
    current.trigger.setAttribute("aria-expanded", "false");
  }
  const node = current.node;
  if (!node) return;
  clearTimeout(current.timer);
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (immediate || reduced) {
    node.remove();
    return;
  }
  node.classList.add("is-closing");
  current.timer = setTimeout(() => node.remove(), MENU_EXIT_MS);
}

function positionPopoverNearTrigger(node, trigger) {
  if (!node || !trigger?.getBoundingClientRect) return;
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  const margin = 8;
  const maxWidth = Math.min(460, vw - margin * 2);
  node.style.maxWidth = `${maxWidth}px`;
  const popRect = node.getBoundingClientRect();
  let left = rect.left;
  if (left + popRect.width > vw - margin) left = Math.max(margin, vw - margin - popRect.width);
  if (left < margin) left = margin;
  let top = rect.top - popRect.height - 8;
  if (top < margin) top = Math.min(vh - margin - popRect.height, rect.bottom + 8);
  node.style.left = `${Math.round(left)}px`;
  node.style.top = `${Math.round(Math.max(margin, top))}px`;
}

function findMessageElementById(container, messageId) {
  if (!container || !messageId) return null;
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return container.querySelector(`[data-item-id="${CSS.escape(messageId)}"], [data-message-id="${CSS.escape(messageId)}"]`);
  }
  return (
    [...container.querySelectorAll("[data-item-id],[data-message-id]")].find(
      el => el.dataset.itemId === messageId || el.dataset.messageId === messageId,
    ) || null
  );
}

function paneMessagesContainer(targetPane) {
  return targetPane?.refs?.messages || targetPane?.root || null;
}

function paneActivitiesMap(targetPane) {
  return targetPane?.state?.renderedActivities || targetPane?.renderedActivities || null;
}

function paneHasActivityForItem(targetPane, container, messageId) {
  if (!messageId) return false;
  const activities = paneActivitiesMap(targetPane);
  if (activities && typeof activities.values === "function") {
    for (const activity of activities.values()) {
      const activityItems = Array.isArray(activity?.work) ? activity.work : Array.isArray(activity?.turn?.items) ? activity.turn.items : [];
      if (activityItems.some(item => String(item?.id || "") === messageId)) return true;
      if (activity?.commandGroups && typeof activity.commandGroups.values === "function") {
        for (const group of activity.commandGroups.values()) {
          const items = Array.isArray(group?.commandGroupState?.items) ? group.commandGroupState.items : [];
          if (items.some(item => String(item?.id || "") === messageId)) return true;
        }
      }
    }
  }
  for (const group of container?.querySelectorAll?.("details.command-group") || []) {
    const items = Array.isArray(group?.commandGroupState?.items) ? group.commandGroupState.items : [];
    if (items.some(item => String(item?.id || "") === messageId)) return true;
  }
  return false;
}

function revealCollapsedActivityForItem(targetPane, container, messageId, existingEl = null) {
  if (!container) return false;
  return revealActivityItem(paneActivitiesMap(targetPane), container, messageId, existingEl);
}

function revealAndPulseTarget(container, targetEl) {
  let ancestor = targetEl.parentElement;
  while (ancestor && container.contains(ancestor)) {
    if (ancestor.tagName === "DETAILS" && !ancestor.open) ancestor.open = true;
    ancestor = ancestor.parentElement;
  }
  if (targetEl.tagName === "DETAILS" && !targetEl.open) targetEl.open = true;
  targetEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
  targetEl.classList.remove("quote-locate-pulse");
  void targetEl.offsetWidth;
  targetEl.classList.add("quote-locate-pulse");
  setTimeout(() => targetEl.classList.remove("quote-locate-pulse"), 1600);
}

/**
 * 定位原内容（含完整降级策略）：
 * - 会话消息：在当前或来源面板查找节点（必要时激活隐藏右侧标签页、展开懒渲染的折叠活动组/命令组）并平滑滚动与高亮脉冲；未加载到当前页则友好提示；
 * - 变更 Diff：打开对应变更差异并定位行号；若该变更已提交/撤销消失，降级打开当前工作区同名文件；
 * - 工作区文件/文档/整文件：打开工作区文件页并定位行号；文件已删或远程越权则友好提示。
 */
export async function locateQuoteTarget(quote, { pane = null } = {}) {
  if (!quote || typeof quote !== "object") return false;

  // 1. 会话消息定位
  if (quote.sourceMessageId || quote.kind === "message" || quote.kind === "code") {
    const candidatePanes = [];
    if (quote.sourceThreadId) {
      for (const p of getConversationPanesForThread(quote.sourceThreadId, { includeMain: true })) {
        if (!candidatePanes.includes(p)) candidatePanes.push(p);
      }
    }
    if (pane && !pane.disposed && !candidatePanes.includes(pane)) candidatePanes.push(pane);
    const main = getMainConversationPane();
    if (main && !candidatePanes.includes(main)) candidatePanes.push(main);

    let hiddenPaneBlocked = false;
    for (const targetPane of candidatePanes) {
      const container = paneMessagesContainer(targetPane);
      if (!container) continue;
      let targetEl = findMessageElementById(container, quote.sourceMessageId);
      const hasCollapsedMatch = !targetEl && quote.sourceMessageId && paneHasActivityForItem(targetPane, container, quote.sourceMessageId);
      if (targetEl || hasCollapsedMatch) {
        // 若命中的来源面板处于隐藏态右侧标签页，必须先尝试激活并严格核验 visible === true；
        // 窗口缩窄至移动断点时 dock.hidden === true，activateThreadTab 返回 false，严禁对不可见 DOM 静默返回 true。
        if (!targetPane.visible) {
          if (targetPane.threadId) sessionTools?.activateThreadTab?.(targetPane.threadId);
          if (!targetPane.visible) {
            hiddenPaneBlocked = true;
            continue;
          }
          targetEl = findMessageElementById(container, quote.sourceMessageId);
        }
        // 无论目标节点是否已在折叠态 activity.body 中残留，均先通过 revealActivityItem 同步置 activity.manualOpen = true，
        // 防止仅改 DOM details.open = true 在下一动画帧被 activity.js 状态机重新合拢。
        if (quote.sourceMessageId) {
          const touched = revealCollapsedActivityForItem(targetPane, container, quote.sourceMessageId, targetEl);
          if (!targetEl && touched) {
            targetEl = findMessageElementById(container, quote.sourceMessageId);
            if (!targetEl && typeof requestAnimationFrame === "function") {
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              // 同步展开 activity-group 后再展开其中新挂载的 command-group
              revealCollapsedActivityForItem(targetPane, container, quote.sourceMessageId, targetEl);
              targetEl = findMessageElementById(container, quote.sourceMessageId);
            }
          }
        }
        if (targetEl) {
          revealAndPulseTarget(container, targetEl);
          return true;
        }
      }
    }
    const crossThreadClosed = Boolean(
      quote.sourceThreadId && getConversationPanesForThread(quote.sourceThreadId, { includeMain: true }).length === 0,
    );
    notice(
      !quote.sourceMessageId
        ? "该引用为纯文本片段，无原文锚点"
        : hiddenPaneBlocked
          ? "来源侧边或子智能体面板当前未显示，请切回宽屏或重新打开对应面板后查看"
          : crossThreadClosed
            ? "来源会话面板已关闭，请重新打开对应侧边或子智能体后查看"
            : "原消息位于更早历史中，请向上加载更早消息后查看",
    );
    return false;
  }

  // 2. 工作区变更 Diff 定位（消失时自动降级打开当前工作区同名文件）
  if (quote.kind === "diff" && quote.path) {
    if (!sessionTools) {
      notice("当前视图暂不可打开变更详情");
      return false;
    }
    try {
      if (typeof sessionTools.openChange === "function") {
        const opened = await sessionTools.openChange(quote.path, {
          section: quote.section || undefined,
          repository: quote.repository || undefined,
          line: quote.lineStart || undefined,
          projectId: quote.sourceProjectId || null,
        });
        if (opened !== false) return true;
      }
    } catch {}
    if (typeof sessionTools.openFile === "function") {
      try {
        await sessionTools.openFile(quote.path, quote.lineStart || undefined, {
          threadId: quote.sourceThreadId || null,
          projectId: quote.sourceProjectId || null,
        });
        notice("该变更已提交或撤销，已打开当前文件");
        return true;
      } catch (error) {
        notice(error?.message || "无法打开对应变更或文件", true);
        return false;
      }
    }
    notice("该变更已不可用");
    return false;
  }

  // 3. 工作区文件 / 文档 / 整文件定位
  if (quote.path && sessionTools && typeof sessionTools.openFile === "function") {
    try {
      await sessionTools.openFile(quote.path, quote.lineStart || undefined, {
        threadId: quote.sourceThreadId || null,
        projectId: quote.sourceProjectId || null,
      });
      return true;
    } catch (error) {
      notice(error?.message || "无法打开引用文件（文件可能已删除或超出访问范围）", true);
      return false;
    }
  }
  notice("无法定位该引用来源");
  return false;
}

export function openQuotePreviewPopover(quote, trigger, { ownerPaneId = null, container = null, pane = null, onRemove = null } = {}) {
  ensurePreviewOverlayRegistered();
  if (!quote || !trigger) return;
  if (activePreview && activePreview.trigger === trigger) {
    closeQuotePreviewPopover();
    return;
  }
  closeQuotePreviewPopover({ immediate: true });

  const pop = element("div", "quote-preview-popover");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "引用内容预览");

  const header = element("div", "quote-preview-header");
  const titleWrap = element("div", "quote-preview-title-wrap");
  const typeIcon = icon(quoteIconName(quote));
  typeIcon.classList.add("quote-preview-icon");
  const titleText = quoteDisplayLabel(quote);
  const title = element("span", "quote-preview-title", titleText);
  titleWrap.append(typeIcon, title);
  if (quote.path && (quote.path !== titleText || quote.sourceProjectId)) {
    const sourceProjName = quote.sourceProjectId
      ? (getSidebar()?.projects || []).find(p => p?.id === quote.sourceProjectId)?.name || ""
      : "";
    const subPathText = sourceProjName ? `${sourceProjName} · ${quote.path}` : quote.path;
    const subPath = element("span", "quote-preview-path", subPathText);
    titleWrap.append(subPath);
  }
  const closeBtn = element("button", "quote-preview-close");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "关闭引用预览");
  closeBtn.append(icon("close"));
  closeBtn.onclick = () => closeQuotePreviewPopover();
  header.append(titleWrap, closeBtn);

  const body = element("div", "quote-preview-body");
  if (quote.kind === "workspaceFile") {
    const desc = element(
      "p",
      "quote-preview-meta",
      quote.fileKind === "folder"
        ? `实时引用工作区目录：${quote.path || ""}（不拷贝磁盘副本）`
        : `实时引用工作区整文件：${quote.path || ""}（不拷贝磁盘副本）`,
    );
    body.append(desc);
  } else {
    const pre = element("pre", "quote-preview-code");
    pre.textContent = quote.text || quotePreviewText(quote);
    body.append(pre);
  }

  const actions = element("div", "quote-preview-actions");
  const canLocate = Boolean(quote.path || quote.sourceMessageId);
  if (canLocate) {
    const locateBtn = createButton({
      label: "定位原内容",
      accessibleLabel: "定位到原内容位置",
      icon: "locate",
      variant: "secondary",
      size: "sm",
      compact: true,
      onClick: () => {
        closeQuotePreviewPopover();
        void locateQuoteTarget(quote, { pane });
      },
    });
    actions.append(locateBtn);
  }
  if (typeof onRemove === "function") {
    const removeBtn = createButton({
      label: "移除此引用",
      accessibleLabel: "移除此引用",
      variant: "danger",
      size: "sm",
      compact: true,
      onClick: () => {
        closeQuotePreviewPopover();
        onRemove(quote);
      },
    });
    actions.append(removeBtn);
  }

  pop.tabIndex = -1;
  pop.append(header, body, ...(actions.childElementCount ? [actions] : []));
  document.body.append(pop);
  positionPopoverNearTrigger(pop, trigger);

  // 实时跟踪外层滚屏（含 .messages 等局部裁切容器带动行内编辑器位移）与窗口缩放；
  // 将视口与所有滚动/裁切祖先容器矩形取交集，触发胶囊滑出可视区即关闭防止浮层悬空压盖。
  let trackRaf = 0;
  const syncPositionOrClose = () => {
    trackRaf = 0;
    if (!activePreview || activePreview.node !== pop) return;
    const t = activePreview.trigger;
    if (!t?.isConnected || !t.getBoundingClientRect) {
      closeQuotePreviewPopover({ immediate: true });
      return;
    }
    const rect = t.getBoundingClientRect();
    let visLeft = 0;
    let visTop = 0;
    let visRight = window.innerWidth || 1200;
    let visBottom = window.innerHeight || 800;
    let clipAncestor = t.parentElement;
    while (clipAncestor && clipAncestor !== document.body && clipAncestor !== document.documentElement) {
      if (typeof getComputedStyle === "function" && clipAncestor.getBoundingClientRect) {
        const st = getComputedStyle(clipAncestor);
        const clipsX = st && /(?:auto|scroll|hidden|clip)/.test(st.overflowX || st.overflow || "");
        const clipsY = st && /(?:auto|scroll|hidden|clip)/.test(st.overflowY || st.overflow || "");
        if (clipsX || clipsY) {
          const cr = clipAncestor.getBoundingClientRect();
          if (clipsX) {
            visLeft = Math.max(visLeft, cr.left);
            visRight = Math.min(visRight, cr.right);
          }
          if (clipsY) {
            visTop = Math.max(visTop, cr.top);
            visBottom = Math.min(visBottom, cr.bottom);
          }
        }
      }
      clipAncestor = clipAncestor.parentElement;
    }
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      visRight <= visLeft ||
      visBottom <= visTop ||
      rect.bottom <= visTop ||
      rect.top >= visBottom ||
      rect.right <= visLeft ||
      rect.left >= visRight
    ) {
      closeQuotePreviewPopover({ immediate: true });
      return;
    }
    positionPopoverNearTrigger(pop, t);
  };
  const onScrollOrResize = event => {
    // window.resize 时 event.target 为 window（非 Node），仅在 scroll 且 target 为 Node 时判断 pop.contains，避免抛出 TypeError。
    if (event?.type === "scroll" && typeof Node === "function" && event.target instanceof Node && pop.contains(event.target)) {
      return;
    }
    if (trackRaf) return;
    if (typeof requestAnimationFrame === "function") {
      trackRaf = requestAnimationFrame(syncPositionOrClose);
    } else {
      syncPositionOrClose();
    }
  };
  window.addEventListener("resize", onScrollOrResize, { passive: true });
  document.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
  const cleanupTracking = () => {
    if (trackRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(trackRaf);
    trackRaf = 0;
    window.removeEventListener("resize", onScrollOrResize);
    document.removeEventListener("scroll", onScrollOrResize, true);
  };

  trigger.classList.add("is-previewing");
  trigger.setAttribute("aria-expanded", "true");
  activePreview = {
    node: pop,
    trigger,
    container: container || trigger?.closest?.(".composer-context-bar") || null,
    quoteId: quote.id || "",
    ownerPaneId,
    onRemove,
    cleanupTracking,
    timer: null,
  };
  // 打开后将焦点移入弹窗内部（优先关闭按钮），确保纯键盘 Tab 可达全部操作且不会因焦点仍在外侧触发 focusin 立即销毁。
  try {
    (closeBtn || pop).focus?.({ preventScroll: true });
  } catch {}
}

/**
 * 渲染编辑框或历史行内编辑框顶部的弹性合规引用胶囊栏（`.composer-context-bar`）：
 * - 独立于 `.composer-attachments` 外部上传附件框；
 * - 前置线性图标 + 短来源标签 + 常驻显式移除 `×`；
 * - 2 项及以上显示「清空引用」按钮（仅清空引用栏，绝不联动删上传附件）；
 * - 审批展开紧凑态下自动收敛为单行摘要胶囊（点击展开编辑框）。
 */
export function renderComposerQuotesBar(
  container,
  quotes,
  {
    disabled = false,
    compactSummary = false,
    ownerPaneId = null,
    pane = null,
    onExpandFromCompact = null,
    onRemove = null,
    onClearAll = null,
  } = {},
) {
  if (!container) return;
  const list = Array.isArray(quotes) ? quotes : [];
  const previewBelongsToBar = () => Boolean(activePreview && activePreview.container === container);
  if (!list.length) {
    container.hidden = true;
    container.replaceChildren();
    delete container.dataset.quoteBarSignature;
    if (previewBelongsToBar()) closeQuotePreviewPopover({ immediate: true, container });
    return;
  }
  container.hidden = false;
  container.classList.toggle("is-compact-summary", compactSummary);

  // 仅当打开的预览归属于当前胶囊栏容器（区分同面板主编辑框与历史行内编辑框）且进入禁用态、紧凑态或引用已消失时，关闭预览 Popover。
  if (previewBelongsToBar()) {
    const stillPresent = !disabled && !compactSummary && list.some(entry => (entry?.id || "") === activePreview.quoteId);
    if (!stillPresent) closeQuotePreviewPopover({ immediate: true, container });
  }

  const barSignature = JSON.stringify([
    Boolean(disabled),
    Boolean(compactSummary),
    typeof onRemove === "function",
    typeof onClearAll === "function",
    list.map(q => [
      q?.id || "",
      q?.kind || "",
      q?.role || "",
      q?.label || "",
      q?.path || "",
      q?.lineStart || 0,
      q?.lineEnd || 0,
      q?.section || "",
      q?.location || "",
      q?.fileKind || "",
      q?.preview || "",
      q?.text || "",
    ]),
  ]);
  if (container.dataset.quoteBarSignature === barSignature && container.childElementCount > 0) {
    // 引用列表与禁用/紧凑态未变化时原位复用 DOM，保护编辑框运行态键盘焦点与已打开预览 Popover 的 trigger 绑定。
    if (!compactSummary) {
      for (const pill of container.querySelectorAll?.(".quote-pill") || []) {
        const mainBtn = pill.querySelector?.(".quote-pill-main");
        if (!mainBtn) continue;
        const isOpen = Boolean(previewBelongsToBar() && activePreview.quoteId === (pill.dataset?.quoteId || ""));
        mainBtn.classList.toggle("is-previewing", isOpen);
        mainBtn.setAttribute("aria-expanded", String(isOpen));
      }
    }
    return;
  }
  container.dataset.quoteBarSignature = barSignature;

  if (compactSummary) {
    const summaryBtn = element("button", "quote-compact-summary-pill");
    summaryBtn.type = "button";
    summaryBtn.disabled = disabled;
    const ico = icon("quote");
    ico.classList.add("quote-pill-icon");
    const label = element(
      "span",
      "quote-pill-label",
      list.length === 1 ? `已引用：${quoteDisplayLabel(list[0])}` : `已引用 ${list.length} 处内容`,
    );
    summaryBtn.append(ico, label);
    summaryBtn.onclick = () => onExpandFromCompact?.();
    container.replaceChildren(summaryBtn);
    return;
  }

  const fragment = document.createDocumentFragment();
  let reboundPreviewBtn = null;
  for (const quote of list) {
    const pill = element("span", "quote-pill");
    pill.dataset.kind = quote.kind || "message";
    if (quote.role) pill.dataset.role = quote.role;
    if (quote.id) pill.dataset.quoteId = quote.id;

    const mainBtn = element("button", "quote-pill-main");
    mainBtn.type = "button";
    mainBtn.disabled = disabled;
    const isPreviewing = Boolean(previewBelongsToBar() && activePreview.quoteId === quote.id);
    if (isPreviewing) {
      mainBtn.classList.add("is-previewing");
      reboundPreviewBtn = mainBtn;
    }
    const displayText = quoteDisplayLabel(quote);
    mainBtn.setAttribute("aria-expanded", String(isPreviewing));
    mainBtn.setAttribute("aria-label", `预览引用：${displayText}`);
    const ico = icon(quoteIconName(quote));
    ico.classList.add("quote-pill-icon");
    const labelEl = element("span", "quote-pill-label", displayText);
    if (quote.path || quote.kind === "code") labelEl.classList.add("is-mono");
    mainBtn.append(ico, labelEl);
    mainBtn.onclick = event => {
      event.stopPropagation();
      openQuotePreviewPopover(quote, mainBtn, {
        ownerPaneId,
        container,
        pane,
        onRemove: disabled ? null : onRemove,
      });
    };

    pill.append(mainBtn);
    if (typeof onRemove === "function") {
      const rmBtn = element("button", "quote-pill-rm");
      rmBtn.type = "button";
      rmBtn.disabled = disabled;
      rmBtn.setAttribute("aria-label", `移除引用：${displayText}`);
      rmBtn.append(icon("close"));
      // 防止 Enter 聚焦移除按钮时意外冒泡提交外层表单（OPT-010 联动约束），并同步关闭对应预览浮层。
      rmBtn.onkeydown = event => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          if (!disabled) {
            if (previewBelongsToBar() && activePreview.quoteId === quote.id) {
              closeQuotePreviewPopover({ immediate: true, container });
            }
            onRemove(quote);
          }
        }
      };
      rmBtn.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        if (!disabled) {
          if (previewBelongsToBar() && activePreview.quoteId === quote.id) {
            closeQuotePreviewPopover({ immediate: true, container });
          }
          onRemove(quote);
        }
      };
      pill.append(rmBtn);
    }
    fragment.append(pill);
  }

  if (list.length >= 2 && typeof onClearAll === "function") {
    const clearBtn = element("button", "quote-clear-all");
    clearBtn.type = "button";
    clearBtn.disabled = disabled;
    clearBtn.textContent = "清空引用";
    clearBtn.setAttribute("aria-label", "清空全部引用内容");
    clearBtn.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      if (!disabled) {
        closeQuotePreviewPopover({ immediate: true, container });
        onClearAll();
      }
    };
    fragment.append(clearBtn);
  }
  container.replaceChildren(fragment);
  if (reboundPreviewBtn && previewBelongsToBar()) {
    activePreview.trigger = reboundPreviewBtn;
  }
}

/**
 * 渲染已发送消息气泡内的静态紧凑引用胶囊（用户第 3 项拍板：彻底去除展开效果，不允许展开；
 * 用户要求 2026-12-08：会话中的引用呈现与编辑区 `.quote-pill` 保持视觉与结构一致，单条/多条上限 240px，
 * 并去除所有引用内容里的来源/角色信息描述，如“AI 回复”）：
 * - 带 `quote.path` 的文件/目录/代码片段/Diff 引用展示 `[语义色图标] + [等宽文件名/行号/位置]`
 *   （完整路径放在 `title` 与 `aria-label` 供悬浮查看）；
 * - 无路径消息/代码引用（`!quote.path`）直接展示 `[语义色图标] + [单行省略摘录]`，不显示“AI 回复”等来源描述；
 * - 整块带 data-no-quote="true" 禁止递归划词套娃，点击直接跳转定位原内容（无移除按钮、无展开态）。
 */
export const renderMessageQuotesBar = (item, { pane = null } = {}) => {
  const refs = Array.isArray(item?.quotedReferences) ? item.quotedReferences : [];
  if (!refs.length) return null;

  const isSingle = refs.length === 1;
  const wrap = element("div", `message-quotes-bar${isSingle ? " is-single" : " is-multi"}`);
  wrap.dataset.noQuote = "true";

  const buildItem = (quote, className) => {
    const btn = element("button", className);
    btn.type = "button";
    btn.dataset.kind = quote.kind || "message";
    if (quote.role) btn.dataset.role = quote.role;
    const displayText = quoteDisplayLabel(quote);
    const hasPath = Boolean(quote.path);
    const ariaSuffix = hasPath && quote.path !== displayText ? `：${quote.path}` : "";
    btn.setAttribute("aria-label", `定位引用 ${displayText}${ariaSuffix}`);
    if (hasPath && quote.path) {
      btn.title = quote.path;
    } else if (displayText) {
      btn.title = displayText;
    }
    const ico = icon(quoteIconName(quote));
    ico.classList.add("message-quote-icon");
    const labelEl = element("span", "message-quote-label", displayText);
    if (hasPath || quote.kind === "code") labelEl.classList.add("is-mono");
    btn.append(ico, labelEl);
    btn.onclick = event => {
      event.stopPropagation();
      void locateQuoteTarget(quote, { pane });
    };
    return btn;
  };

  if (isSingle) {
    wrap.append(buildItem(refs[0], "message-quote-line"));
    return wrap;
  }

  for (const quote of refs) {
    wrap.append(buildItem(quote, "message-quote-chip"));
  }
  return wrap;
};
