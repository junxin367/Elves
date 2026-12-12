// 会话输入区审批三态 Dock 与延迟跨面板切焦显式状态机：
// 1) Dock & 紧凑展开过渡状态机：显式维护 panelMode（none | card | composer-focus | manual-collapse）、
//    hasRequests 与 expandPhase（idle | transitioning），驱动 240ms/280ms 高度过渡、多行草稿徽标与 overlay-coordinator Esc 仲裁；
// 2) 延迟跨面板切焦状态机：显式维护 focusPhase（idle | pending），避免切会话/侧边标签程序性抢焦压扁审批弹窗，
//    并由外部点击正文拖选保护监听负责在非划词场景下将 composer-focus 回弹至 card。

import { registerOverlay } from "../../core/overlay-coordinator.js";
import { setFocusedConversationPane } from "../../core/pane-registry.js";
import { randomId } from "../../core/util.js";
import {
  cancelQuestionAutoAdvance,
  closeApprovalDeckOverlays,
  getApprovalPanelMode,
  hasActiveApprovalRequests,
  resetApprovalPanelState,
  setApprovalPanelMode,
} from "../approval-deck.js";
import { blurPromptForApproval, focusPromptEditor, focusPromptEnd, promptPlainText, resizeEditorInput } from "./prompt-editor.js";

const PENDING_FOCUS_DOC_EVENTS = ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"];
const PENDING_FOCUS_WIN_EVENTS = ["blur", "pagehide"];

// 点击输入框及其附属区/弹出菜单以外的其他区域时，若处于点击输入框进入的收起态（composer-focus），自动恢复弹窗展开与两行紧凑态。
// 正文区（.messages）延后至非拖选 click 恢复，避免鼠标按下瞬间展开卡片引起跳滚打断用户划词复制代码。
const OUTSIDE_EXEMPT_SELECTOR =
  ".ui-popup, .composer-popover, .model-settings, .composer-tooltip, .ui-datetime-popover, .approval-split-menu, .approval-mobile-sheet, .approval-mobile-sheet-backdrop, dialog[open], .image-preview-dialog, .video-preview-dialog, .composer-context-bar, .quote-selection-toolbar, .quote-mobile-bar, .quote-mobile-dock, .quote-preview-popover";

export function createComposerApprovalFocusController({
  pane,
  fixedThread = false,
  refs,
  draftLineBadge,
  lifecycleAbort,
  composerScroll,
  isDisposed,
  isPromptReadOnly,
  isComposerReady,
  canTakeFocus,
  isInComposerPass,
  updateSessionComposer,
  syncQuotesBar,
  closeSkillMenu,
  closeFileMentionMenu,
  fitApprovalArea,
}) {
  const { composerArea, composerDockStage, approvalArea, form, prompt, quotesBar } = refs;

  // 显式状态机 1：审批三态 Dock & 240ms/280ms 紧凑展开高度过渡状态机
  const dockMachine = {
    panelMode: "none",
    hasRequests: false,
    expandPhase: "idle",
    compactExpandTimer: null,
    compactExpandEndHandler: null,
    recentFormPointerAt: 0,
    pendingMessageClick: null,
  };

  // 显式状态机 2：侧边面板延迟切焦状态机
  const focusMachine = {
    phase: "idle",
  };

  function cancelPendingFocus() {
    if (focusMachine.phase !== "pending") return;
    focusMachine.phase = "idle";
    for (const name of PENDING_FOCUS_DOC_EVENTS) document.removeEventListener(name, cancelPendingFocus, true);
    if (typeof window !== "undefined") {
      for (const name of PENDING_FOCUS_WIN_EVENTS) window.removeEventListener?.(name, cancelPendingFocus);
    }
  }

  function tryTransferFocus() {
    if (focusMachine.phase !== "pending" || !isComposerReady()) return;
    cancelPendingFocus();
    // 当前面板存在展开态问答/审核弹窗时，不得因切换会话/侧边标签程序性抢焦把刚加载的卡片压扁成胶囊。
    if (form.classList.contains("is-compact-for-approval")) return;
    if (document.hasFocus?.() === false) return;
    // 用户要求通过快捷键创建、菜单打开、点击侧边标签或重新展开侧边面板时，输入框就绪后自动切入侧边编辑区；
    // PC 端主/侧会话并排可见，此处属于显式跨面板切焦，不能沿用被动防抢焦守卫 canPaneTakeFocus 拦截原主面板焦点。
    // 可见/可编辑/无弹窗/非审批紧凑态由 isComposerReady() 与上方判断校验，等待期间的新交互由 cancelPendingFocus() 取消。
    if (
      focusPromptEnd(prompt, { allowEmpty: true }) ||
      focusPromptEditor(prompt, { intent: "passive-restore", requireFocusGuard: false, requireActiveAfterFocus: true })
    ) {
      setFocusedConversationPane(pane);
    }
  }

  function focusSessionComposer({ allowEmpty = true } = {}) {
    if (isDisposed() || !pane.visible) return false;
    if (!fixedThread) {
      return canTakeFocus() ? focusPromptEnd(prompt, { allowEmpty }) : false;
    }
    cancelPendingFocus();
    focusMachine.phase = "pending";
    for (const name of PENDING_FOCUS_DOC_EVENTS) document.addEventListener(name, cancelPendingFocus, true);
    if (typeof window !== "undefined") {
      for (const name of PENDING_FOCUS_WIN_EVENTS) window.addEventListener?.(name, cancelPendingFocus);
    }
    tryTransferFocus();
    return true;
  }

  // 同步多行草稿提示徽标（仅在两行紧凑态下存在多行草稿时轻量提示）
  function syncDraftLineBadge() {
    const raw = promptPlainText(prompt);
    const lines = raw ? raw.split(/\r?\n/).length : 0;
    const visible = form.classList.contains("is-compact-for-approval") && lines > 1;
    draftLineBadge.textContent = visible ? `${lines} 行草稿` : "";
    draftLineBadge.classList.toggle("visible", visible);
  }

  // 用户要求问答/审核与输入区三态联动：
  // 1) 弹窗展开（card）时，输入框收紧为两行紧凑态（单行 max(24px,1.7em) 编辑区 + 原有完整按钮栏）；
  // 2) 点击输入框聚焦或手动点右上角收起时，弹窗收为 38px 胶囊，输入框均平滑恢复原有 80px 完整编辑区；
  // 3) 问答无论展开还是收起均叠在消息队列上方（is-qa-overlap），普通审核避让在消息队列上方。
  function finishCompactExpandTransition({ resize = true } = {}) {
    clearTimeout(dockMachine.compactExpandTimer);
    dockMachine.compactExpandTimer = null;
    if (dockMachine.compactExpandEndHandler) {
      prompt.removeEventListener("transitionend", dockMachine.compactExpandEndHandler);
      dockMachine.compactExpandEndHandler = null;
    }
    dockMachine.expandPhase = "idle";
    if (prompt._approvalTransitioning) {
      prompt._approvalTransitioning = false;
      if (resize && !isDisposed() && !form.classList.contains("is-compact-for-approval")) {
        resizeEditorInput(prompt, { followEnd: document.activeElement === prompt });
      }
    }
  }

  function startCompactExpandTransition(expandTargetHeight) {
    dockMachine.expandPhase = "transitioning";
    prompt._approvalTransitioning = true;
    void prompt.offsetHeight;
    prompt.style.height = `${expandTargetHeight}px`;
    dockMachine.compactExpandEndHandler = event => {
      if (event.target === prompt && event.propertyName === "height") {
        finishCompactExpandTransition({ resize: true });
      }
    };
    prompt.addEventListener("transitionend", dockMachine.compactExpandEndHandler);
    dockMachine.compactExpandTimer = setTimeout(() => finishCompactExpandTransition({ resize: true }), 280);
  }

  function syncApprovalDockState({
    hasRequests = hasActiveApprovalRequests(approvalArea),
    isQuestion = approvalArea.classList.contains("has-active-question"),
    mode = getApprovalPanelMode(approvalArea),
  } = {}) {
    // 若编辑区已隐藏（占用/过期/子代理）或切入业务只读，解除滞留的 composer-focus 态，避免只读会话误留在 38px 胶囊；
    // 短暂或持续断网期间仍允许编辑草稿，不强行压扁正在输入中的编辑区。
    if (hasRequests && mode === "composer-focus" && (form.hidden || isPromptReadOnly())) {
      setApprovalPanelMode(approvalArea, "card", { silent: true });
      mode = "card";
    }
    dockMachine.panelMode = hasRequests ? mode || "card" : "none";
    const collapsed = hasRequests && mode !== "card";
    const wasCompact = form.classList.contains("is-compact-for-approval");
    const compactComposer = hasRequests && !collapsed && !form.hidden;
    const expandingFromCompact = wasCompact && !compactComposer;
    const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)")?.matches === true;
    let expandFromHeight = 24;
    let expandTargetHeight = 80;
    if (expandingFromCompact && !reducedMotion && prompt.isConnected) {
      // 在移除紧凑类前一次性读完起点高度与内容目标高度（80px~180px），再锁定起点启动单段 240ms 过渡，
      // 避免切类瞬间与 ResizeObserver 反复 height=auto 打断过渡或引发多帧重排。
      expandFromHeight = Math.max(24, Math.round(prompt.getBoundingClientRect?.().height || 24));
      const maxH = parseFloat(getComputedStyle(prompt).getPropertyValue("--prompt-editor-max-height")) || 180;
      expandTargetHeight = Math.round(Math.min(maxH, Math.max(80, prompt.scrollHeight || 80)));
      prompt.style.height = `${expandFromHeight}px`;
      prompt.style.overflowY = "hidden";
    }

    composerDockStage.classList.toggle("has-active-approval", hasRequests);
    composerDockStage.classList.toggle("is-qa-overlap", hasRequests && isQuestion);
    composerDockStage.classList.toggle("is-approval-collapsed", collapsed);
    form.classList.toggle("is-compact-for-approval", compactComposer);
    syncDraftLineBadge();
    syncQuotesBar();

    if (compactComposer) {
      finishCompactExpandTransition({ resize: false });
      closeSkillMenu();
      closeFileMentionMenu();
      composerScroll?.expand?.();
      blurPromptForApproval(prompt);
      resizeEditorInput(prompt);
    } else if (expandingFromCompact) {
      finishCompactExpandTransition({ resize: false });
      if (reducedMotion || !prompt.isConnected) {
        prompt.style.height = "";
        resizeEditorInput(prompt, { followEnd: document.activeElement === prompt });
      } else {
        startCompactExpandTransition(expandTargetHeight);
      }
    }
    fitApprovalArea();
    pane.updateScrollControl?.();
  }

  approvalArea._onApprovalPanelChange = payload => {
    const nextHasRequests = Boolean(payload?.hasRequests);
    const presenceChanged = nextHasRequests !== dockMachine.hasRequests;
    dockMachine.hasRequests = nextHasRequests;
    syncApprovalDockState(payload);
    // OPT-003：主面板与侧边面板审批/问答到达或结案后同步刷新发送按钮图标（steer ↔ arrowUp）与降级占位符；
    // 通过 isInComposerPass() 防止 runUpdateSessionComposerPass 内部触发 renderApprovals 时产生重入。
    if (presenceChanged && !isDisposed() && !isInComposerPass()) {
      updateSessionComposer();
    }
  };

  // 将点击输入框触发的收起态（composer-focus）接入统一 overlay-coordinator Esc 仲裁（escPriority: 55，
  // 严格排在 tooltip 10 / approval-menu 15 / popup 20 / datetime 30 / model 40 / skill 45 之后、主会话中断/返回之前），
  // 无论焦点在编辑框还是工具栏按钮上均能按层级单次消费 Esc 恢复弹窗展开，同时礼让模态框 dialog[open]。
  const unregisterComposerFocusOverlay = registerOverlay({
    id: `approval-composer-focus-${pane.id || randomId()}`,
    kind: "approval-composer-focus",
    escPriority: 55,
    getOwnerPaneId: () => pane.id || null,
    isOpen: () =>
      !isDisposed() &&
      pane.visible &&
      !composerArea.closest?.("[hidden],[inert]") &&
      !document.querySelector?.("dialog[open]") &&
      hasActiveApprovalRequests(approvalArea) &&
      getApprovalPanelMode(approvalArea) === "composer-focus",
    containsPath: (path, target) =>
      Boolean(target && composerArea.contains(target)) || (Array.isArray(path) && path.includes(composerArea)),
    close: (reason = "escape", event = null, options = {}) => {
      const ownerCleanup = reason === "owner-hidden" || reason === "owner-readonly";
      if (
        isDisposed() ||
        (!ownerCleanup && (!pane.visible || composerArea.closest?.("[hidden],[inert]"))) ||
        !hasActiveApprovalRequests(approvalArea) ||
        getApprovalPanelMode(approvalArea) !== "composer-focus"
      ) {
        return false;
      }
      // 外部点击由本模块带正文拖选保护的监听统一处理，避免通用 dismissOverlaysOutside 打断划词复制
      if (reason === "outside") return false;
      if (reason === "escape") {
        if (document.querySelector?.("dialog[open]")) return false;
        event?.preventDefault?.();
        if (options?.capture) event?.stopImmediatePropagation?.();
        else event?.stopPropagation?.();
      }
      blurPromptForApproval(prompt);
      setApprovalPanelMode(approvalArea, "card");
      return true;
    },
  });

  // 点击或用户主动键盘导航聚焦输入框时，若当前有展开的问答/审核弹窗（card），自动恢复编辑区高度并收起弹窗（composer-focus）；
  // 手动收起态（manual-collapse）保持手动锁定，不改为自动弹回态；程序性自动聚焦不误收起弹窗。
  const expandComposerFromApproval = (target, { focusPrompt = false } = {}) => {
    if (isDisposed() || !hasActiveApprovalRequests(approvalArea)) return;
    if (target?.closest?.(".context-info, .fast-button, .send-button[data-action=stop]")) return;
    if (getApprovalPanelMode(approvalArea) === "card") {
      setApprovalPanelMode(approvalArea, "composer-focus");
    }
    if (focusPrompt && !isPromptReadOnly() && !prompt.disabled && document.activeElement !== prompt) {
      requestAnimationFrame(() => {
        if (!isDisposed() && !isPromptReadOnly() && !prompt.disabled) {
          // 同步步骤已将 card -> composer-focus；延迟帧用 passive-restore，防止中途新到审批被二次压扁
          focusPromptEditor(prompt, { intent: "passive-restore", canTakeFocus });
        }
      });
    }
  };

  form.addEventListener(
    "pointerdown",
    event => {
      if (event.isPrimary === false || event.button !== 0) return;
      dockMachine.recentFormPointerAt = Date.now();
      // 审批紧凑态点击摘要引用胶囊（.quote-compact-summary-pill）须立即展开编辑框并聚焦输入框，
      // 其余工具按钮与正常态引用胶囊继续维持原行为不抢焦。
      const isCompactQuoteSummary = Boolean(event.target?.closest?.(".quote-compact-summary-pill"));
      const isControlBtn =
        !isCompactQuoteSummary &&
        Boolean(
          event.target?.closest?.(
            ".composer-add-button, .permission-button, .prompt-optimize-button, .context-info, .fast-button, .model-button, .send-button, .composer-popover, .composer-attachments, .composer-context-bar",
          ),
        );
      expandComposerFromApproval(event.target, { focusPrompt: !isControlBtn });
      // 用户要求（2026-12-08）：点击编辑区卡片非控件空白留白处直接恢复编辑框焦点与可见光标，
      // 点击编辑框自身时若浏览器处于“activeElement 已在编辑框但 rangeCount === 0”的异常无光标态，下一帧兜底同步 ProseMirror 光标。
      if (!isPromptReadOnly() && !prompt.disabled && !isControlBtn) {
        const target = event.target;
        const clickedInsidePrompt = target === prompt || Boolean(prompt.contains?.(target));
        if (
          !clickedInsidePrompt &&
          !target?.closest?.("button, a, input, select, textarea, [role='button'], [role='menuitem'], [role='option'], .composer-toolbar")
        ) {
          event.preventDefault();
          focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
          setFocusedConversationPane(pane);
        } else if (clickedInsidePrompt && document.activeElement === prompt) {
          const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
          if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !prompt.contains?.(sel.anchorNode)) {
            requestAnimationFrame(() => {
              if (isDisposed() || isPromptReadOnly() || prompt.disabled || document.activeElement !== prompt) return;
              const liveSel = typeof window !== "undefined" ? window.getSelection?.() : null;
              if (!liveSel || liveSel.rangeCount === 0 || !liveSel.anchorNode || !prompt.contains?.(liveSel.anchorNode)) {
                focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
              }
            });
          }
        }
      }
    },
    { signal: lifecycleAbort.signal },
  );

  form.addEventListener(
    "focusin",
    event => {
      // 仅允许用户主动指针点击、单一门面显式 user-edit 授权或键盘导航聚焦触发 card -> composer-focus，
      // 拦截右键/中键/切会话/侧边打开/后台切回等未授权聚焦；若原生焦点已落入 24px 紧凑框，立即兜底踢出防止首字踢焦。
      const now = Date.now();
      const userInitiated =
        now - dockMachine.recentFormPointerAt <= 250 ||
        now - (prompt._authorizedEditFocusAt || 0) <= 250 ||
        document.documentElement?.dataset?.inputModality === "keyboard";
      if (!userInitiated) {
        if (event.target === prompt && form.classList.contains("is-compact-for-approval")) {
          blurPromptForApproval(prompt);
        }
        return;
      }
      const focusedCompactSummary = Boolean(event.target?.closest?.(".quote-compact-summary-pill"));
      expandComposerFromApproval(event.target, { focusPrompt: false });
      // 审批紧凑态键盘聚焦摘要引用胶囊并触发展开后，原摘要按钮会被替换为常规胶囊列表，
      // 显式将焦点移交至首枚胶囊主按钮或输入框，避免焦点跌回 document.body。
      if (focusedCompactSummary) {
        requestAnimationFrame(() => {
          if (isDisposed()) return;
          const firstPill = quotesBar.querySelector?.(".quote-pill-main:not(:disabled)");
          if (firstPill?.isConnected && typeof firstPill.focus === "function") {
            firstPill.focus({ preventScroll: true });
          } else if (!isPromptReadOnly() && !prompt.disabled) {
            focusPromptEditor(prompt, { intent: "passive-restore", canTakeFocus });
          }
        });
      }
    },
    { signal: lifecycleAbort.signal },
  );

  const restoreFromOutside = () => {
    if (isDisposed() || !pane.visible || !hasActiveApprovalRequests(approvalArea)) return;
    if (getApprovalPanelMode(approvalArea) !== "composer-focus") return;
    blurPromptForApproval(prompt);
    setApprovalPanelMode(approvalArea, "card");
  };

  document.addEventListener(
    "pointerdown",
    event => {
      dockMachine.pendingMessageClick = null;
      if (isDisposed() || !pane.visible || !hasActiveApprovalRequests(approvalArea)) return;
      if (getApprovalPanelMode(approvalArea) !== "composer-focus") return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (composerArea.contains(target) || target.closest(OUTSIDE_EXEMPT_SELECTOR)) return;
      if (pane.refs?.messages?.contains?.(target)) {
        dockMachine.pendingMessageClick = { x: event.clientX, y: event.clientY };
        return;
      }
      restoreFromOutside();
    },
    { signal: lifecycleAbort.signal },
  );

  document.addEventListener(
    "click",
    event => {
      const down = dockMachine.pendingMessageClick;
      dockMachine.pendingMessageClick = null;
      if (!down || isDisposed() || !pane.visible || !hasActiveApprovalRequests(approvalArea)) return;
      if (getApprovalPanelMode(approvalArea) !== "composer-focus") return;
      if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6) return;
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed) return;
      const target = event.target;
      if (!(target instanceof Element) || composerArea.contains(target) || target.closest(OUTSIDE_EXEMPT_SELECTOR)) return;
      restoreFromOutside();
    },
    { signal: lifecycleAbort.signal },
  );

  return {
    getState: () => ({
      panelMode: dockMachine.panelMode,
      expandPhase: dockMachine.expandPhase,
      focusPhase: focusMachine.phase,
    }),
    syncDraftLineBadge,
    syncApprovalDockState,
    expandComposerFromApproval,
    finishCompactExpandTransition,
    cancelPendingFocus,
    tryTransferFocus,
    focusSessionComposer,
    onSubmittedCleared: () => {
      if (hasActiveApprovalRequests(approvalArea) && getApprovalPanelMode(approvalArea) === "composer-focus") {
        blurPromptForApproval(prompt);
        setApprovalPanelMode(approvalArea, "card");
      }
    },
    closeOverlays: () => {
      closeApprovalDeckOverlays(approvalArea);
    },
    onRebind: () => {
      resetApprovalPanelState(approvalArea, { notify: true });
    },
    onHidden: () => {
      cancelPendingFocus();
      cancelQuestionAutoAdvance(approvalArea);
      closeApprovalDeckOverlays(approvalArea);
      // pane.setVisible(false) 在调用 onHidden 前已将 visible 置 false，此处须显式复位 composer-focus，
      // 避免切回侧边会话标签后卡片滞留在 38px 胶囊态。
      if (hasActiveApprovalRequests(approvalArea) && getApprovalPanelMode(approvalArea) === "composer-focus") {
        setApprovalPanelMode(approvalArea, "card");
      }
    },
    onPageHidden: () => {
      cancelQuestionAutoAdvance(approvalArea);
    },
    dispose: () => {
      finishCompactExpandTransition({ resize: false });
      cancelPendingFocus();
      unregisterComposerFocusOverlay();
      resetApprovalPanelState(approvalArea, { notify: false, dispose: true });
    },
  };
}
