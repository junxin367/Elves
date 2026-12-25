import { Button, Icon, cn, showToast } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatSendShortcutLabels } from "../../protocol/composer/composer-rules";
import { reportSendSubmitBlocked } from "../../protocol/composer/send-timing";
import type { PromptEditorApprovalElement } from "./ComposerBanners";
import { type PromptEditorSizingElement, shouldFollowEndForPromptInput, syncPromptEditorHeight } from "./ComposerBodyParts";
import { type ConversationBackend, type ConversationPaneCapabilities, type InlineQuoteChip, decideSendDisposition } from "./conversationModel";
import type { PromptComposerProps, PromptEditorBridge, PromptEditorDocSnapshot, PromptEditorHandle, PromptEditorMountOptions } from "./promptComposerTypes";
import { markPromptInputMetaHeightSynced, notifyPromptEndFocusSync, peekPromptInputMeta, syncPromptSelectionAfterGoalBadge } from "./prosemirrorPromptBridge";
import {
  type ClippedRectLike,
  type ContextMenuPasteResult,
  type CreatePromptContextMenuPasteHandlerParams,
  type InlineChipClickContext,
  type InlineQuotePreviewState,
  type ProseMirrorEditorFocusContext,
  collectClipAncestorRects,
  computeClippedTriggerVisibility,
  computeQuotePreviewPosition,
  createPromptContextMenuPasteHandler,
  handleProseMirrorEditorFocus,
  handleProseMirrorInlineChipClick,
  isTouchShortcutDevice,
  resolveComposerPromptAriaLabel,
  serializePromptDocSignature,
  validatePromptComposerSubmission,
} from "./usePromptComposerLifecycleHelpers";

export {
  type ClippedRectLike,
  type ContextMenuPasteResult,
  type CreatePromptContextMenuPasteHandlerParams,
  type InlineChipClickContext,
  type InlineQuotePreviewState,
  type ProseMirrorEditorFocusContext,
  computeClippedTriggerVisibility,
  computeQuotePreviewPosition,
  createPromptContextMenuPasteHandler,
  handleProseMirrorEditorFocus,
  handleProseMirrorInlineChipClick,
  isTouchShortcutDevice,
  resolveComposerPromptAriaLabel,
  serializePromptDocSignature,
};

/** C-16：按连接/只读/删除/队列编辑/压缩/目标/运行引导或排队/新建与空闲状态动态推导输入提示语。 */
export function resolveComposerPlaceholder(props: PromptComposerProps): string {
  const {
    backend,
    capabilities,
    creating = false,
    isSidePane = false,
    connected = true,
    deleting = false,
    compacting = false,
    editingQueued = false,
    goalMode = false,
    confirmedRunning = false,
    canSteerOnSend = false,
    sendMode,
    hasBackgroundTasks = false,
    placeholder: explicitPlaceholder,
  } = props;

  let base = "";
  if (deleting) {
    base = "正在删除当前会话…";
  } else if (capabilities.readOnly) {
    base = "当前会话仅支持只读查看";
  } else if (!connected) {
    // 按 6072e9be6 恢复（LP-0348）：旧位置 assets/harness/features/composer/composer-view-model.js:637-638
    base = "连接已中断，可继续编辑草稿，恢复连接后发送…";
  } else if (editingQueued) {
    base = "编辑待发消息…";
  } else if (explicitPlaceholder && explicitPlaceholder.trim()) {
    base = explicitPlaceholder.trim();
  } else if (compacting) {
    base = "正在压缩上下文，输入新消息将加入待发队列…";
  } else if (goalMode) {
    base = "输入要持续推进的目标…";
  } else if (confirmedRunning === true) {
    base = canSteerOnSend || sendMode === "steer" ? "正在回复，输入消息可立即引导…" : "正在回复，输入消息将加入待发队列…";
  } else if (isSidePane) {
    // 按 6072e9be6 恢复（LP-0550）：旧位置 assets/harness/features/conversation/conversation-pane.js:342-344, composer-view-model.js:622-629
    // OPT-010：侧边会话空闲占位提示按当前 sendShortcut 与触屏/Android 环境动态生成，不再写死文案。
    const shortcutLabels = formatSendShortcutLabels(props.sendShortcut);
    const isAndroid = typeof window !== "undefined" && Boolean((window as { ElvesAndroid?: { postMessage?: unknown } }).ElvesAndroid?.postMessage);
    base = isAndroid || isTouchShortcutDevice() ? shortcutLabels.touchSidePlaceholder : shortcutLabels.sidePlaceholder;
  } else {
    // 用户要求（2026-12-23）：Codex、Claude、Antigravity 三个实例的默认输入占位文案统一模板，不再各写一套后缀。
    const backendLabel = backend === "claude" ? "Claude" : backend === "antigravity" ? "Antigravity" : "Codex";
    base = `给 ${backendLabel} 发送消息，输入 / 选择命令…`;
  }

  // 用户要求当前会话存在后台任务时，编辑区内所有提示文字（只读、压缩、目标及各实例运行/空闲提示）统一加上“后台任务执行中，”前缀。（LP-0181 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/composer-view-model.js:79-84,616）
  if (hasBackgroundTasks && !creating && connected && base.length > 0) {
    return base.startsWith("后台任务执行中，") ? base : `后台任务执行中，${base}`;
  }
  return base;
}

export function useProseMirrorLifecycle({
  pmHostRef,
  externalHandleRef,
  createPromptEditor,
  backend,
  capabilities,
  placeholder,
  isDisabled,
  sendShortcut,
  currentDocSnapshot,
  currentDocSignature,
  resolveProjectName,
  getCurrentProjectId,
  onTextChange,
  onEditorSnapshotSync,
  onSelectionChanged,
  onKeydown,
  onCompositionStart,
  onCompositionEnd,
  onUndoAtEmptyHistory,
  compactForDock = false,
  getRecentFormPointerAt,
  onComposerFocusIntent,
  onComposerBlur,
  onSubmit,
}: {
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly externalHandleRef?: React.MutableRefObject<PromptEditorHandle | null>;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly backend: ConversationBackend;
  readonly capabilities: ConversationPaneCapabilities;
  readonly placeholder: string;
  readonly isDisabled: boolean;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly currentDocSnapshot: PromptEditorDocSnapshot;
  readonly currentDocSignature: string;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly getCurrentProjectId?: () => string;
  readonly onTextChange: (nextText: string) => void;
  readonly onEditorSnapshotSync?: (snapshot: PromptEditorDocSnapshot) => void;
  readonly onSelectionChanged?: PromptEditorMountOptions["onSelectionChanged"];
  readonly onKeydown?: PromptEditorMountOptions["onKeydown"];
  readonly onCompositionStart?: PromptEditorMountOptions["onCompositionStart"];
  readonly onCompositionEnd?: PromptEditorMountOptions["onCompositionEnd"];
  readonly onUndoAtEmptyHistory?: PromptEditorMountOptions["onUndoAtEmptyHistory"];
  readonly compactForDock?: boolean;
  readonly getRecentFormPointerAt?: () => number;
  readonly onComposerFocusIntent?: () => void;
  readonly onComposerBlur?: () => void;
  readonly onSubmit: (options?: { readonly sendModeOverride?: "steer" }) => void;
}) {
  const pmHandleRef = useRef<PromptEditorHandle | null>(null);
  const latestDocSignatureFromPmRef = useRef<string | null>(null);
  const prevHasGoalRef = useRef<boolean>(currentDocSnapshot.hasGoal);
  const prevHasCompactRef = useRef<boolean>(Boolean(currentDocSnapshot.hasCompact));
  const latestCaretOffsetRef = useRef<number>(currentDocSnapshot.text.length);
  const [pmMounted, setPmMounted] = useState(false);

  const callbacksRef = useRef({
    onTextChange,
    onEditorSnapshotSync,
    onSelectionChanged,
    onKeydown,
    onCompositionStart,
    onCompositionEnd,
    onUndoAtEmptyHistory,
    compactForDock,
    getRecentFormPointerAt,
    onComposerFocusIntent,
    onComposerBlur,
    onSubmit,
    resolveProjectName,
    getCurrentProjectId,
  });
  const latestMountMetaRef = useRef({ placeholder, isDisabled, sendShortcut, initialSnapshot: currentDocSnapshot });
  useEffect(() => {
    callbacksRef.current = {
      onTextChange,
      onEditorSnapshotSync,
      onSelectionChanged,
      onKeydown,
      onCompositionStart,
      onCompositionEnd,
      onUndoAtEmptyHistory,
      compactForDock,
      getRecentFormPointerAt,
      onComposerFocusIntent,
      onComposerBlur,
      onSubmit,
      resolveProjectName,
      getCurrentProjectId,
    };
    latestMountMetaRef.current = { placeholder, isDisabled, sendShortcut, initialSnapshot: currentDocSnapshot };
  });

  // 原生 ProseMirror 挂载生命周期：严禁把 placeholder 加入依赖数组，防止切换提示文案重建编辑器
  useEffect(() => {
    const host = pmHostRef.current;
    if (!createPromptEditor || !host) {
      setPmMounted(false);
      return;
    }
    const mountMeta = latestMountMetaRef.current;
    host.dataset.placeholder = mountMeta.placeholder;
    host.setAttribute("aria-placeholder", mountMeta.placeholder);
    const handle = createPromptEditor({
      element: host,
      placeholder: mountMeta.placeholder,
      readOnly: capabilities.readOnly,
      disabled: mountMeta.isDisabled,
      allowSkills: capabilities.canUseSkills,
      allowedSkillBackend: backend,
      sendShortcut: mountMeta.sendShortcut,
      getSendShortcut: () => latestMountMetaRef.current.sendShortcut,
      initialSnapshot: mountMeta.initialSnapshot,
      resolveProjectName: id => callbacksRef.current.resolveProjectName?.(id) ?? "",
      getCurrentProjectId: () => callbacksRef.current.getCurrentProjectId?.() ?? "",
      onDocChanged: snapshot => {
        latestDocSignatureFromPmRef.current = serializePromptDocSignature(snapshot);
        // 用户要求编辑框高度调整更顺滑、更跟手（2026-12-24）：
        // ProseMirror dispatchTransaction 已同步更新 DOM，在触发 React 异步重渲染前于同一输入事件栈内直接同步高度，
        // 消除换行/粘贴/删行时首帧文字先在旧高度内被裁切、下一帧才跳高的 1 帧滞后。
        if (!callbacksRef.current.compactForDock) {
          const pmMeta = peekPromptInputMeta(host);
          syncPromptEditorHeight(host as unknown as PromptEditorSizingElement, false, {
            followEnd: pmMeta ? shouldFollowEndForPromptInput(pmMeta) : false,
            text: snapshot.text,
            selectionAtEnd: pmMeta?.caretAtEnd,
          });
          markPromptInputMetaHeightSynced(host, snapshot.text);
        }
        callbacksRef.current.onTextChange(snapshot.text);
        callbacksRef.current.onEditorSnapshotSync?.(snapshot);
      },
      onSelectionChanged: info => {
        latestCaretOffsetRef.current = info.caretOffset;
        callbacksRef.current.onSelectionChanged?.(info);
      },
      onKeydown: event => callbacksRef.current.onKeydown?.(event),
      onCompositionStart: () => callbacksRef.current.onCompositionStart?.(),
      onCompositionEnd: event => callbacksRef.current.onCompositionEnd?.(event),
      onUndoAtEmptyHistory: () => callbacksRef.current.onUndoAtEmptyHistory?.(),
      onFocus: () => {
        const editorEl =
          (host.querySelector<HTMLElement>('[contenteditable="true"]') as unknown as PromptEditorApprovalElement | null) ??
          (host as unknown as PromptEditorApprovalElement);
        handleProseMirrorEditorFocus({
          editorEl,
          hostEl: host as unknown as PromptEditorApprovalElement,
          compactForDock: callbacksRef.current.compactForDock,
          recentFormPointerAt: callbacksRef.current.getRecentFormPointerAt?.() ?? 0,
          onComposerFocusIntent: callbacksRef.current.onComposerFocusIntent,
        });
      },
      onBlur: () => callbacksRef.current.onComposerBlur?.(),
      onSubmit: submitOptions => callbacksRef.current.onSubmit(submitOptions),
    });
    pmHandleRef.current = handle;
    if (externalHandleRef) externalHandleRef.current = handle;
    setPmMounted(true);
    return () => {
      handle.destroy();
      if (pmHandleRef.current === handle) pmHandleRef.current = null;
      if (externalHandleRef && externalHandleRef.current === handle) externalHandleRef.current = null;
      setPmMounted(false);
    };
  }, [createPromptEditor, backend, capabilities.readOnly, capabilities.canUseSkills, externalHandleRef, pmHostRef]);

  useEffect(() => {
    pmHandleRef.current?.setDisabled?.(isDisabled);
    pmHandleRef.current?.syncEditable?.();
  }, [isDisabled]);

  // 用户要求（UI-023）：发送多行消息清空草稿后会话编辑框必须立即恢复单行默认 80px 高度。
  // 子组件 ComposerEditorSurface 的 useLayoutEffect 先于父级钩子执行，若在晚一拍的 useEffect 中以 { silent: true } 清空 ProseMirror，
  // 测高时会读到清空前的多行 DOM 并锁死 ~180px；此处在同一布局阶段同步 setDoc 后立即复测宿主高度。
  useLayoutEffect(() => {
    const handle = pmHandleRef.current;
    const prevHasGoal = prevHasGoalRef.current;
    const prevHasCompact = prevHasCompactRef.current;
    prevHasGoalRef.current = currentDocSnapshot.hasGoal;
    prevHasCompactRef.current = Boolean(currentDocSnapshot.hasCompact);
    if (!handle?.setDoc) return;
    if (latestDocSignatureFromPmRef.current === currentDocSignature) {
      latestDocSignatureFromPmRef.current = null;
      return;
    }
    latestDocSignatureFromPmRef.current = null;
    handle.setDoc(currentDocSnapshot, { silent: true });
    syncPromptEditorHeight(pmHostRef.current as unknown as PromptEditorSizingElement | null, Boolean(callbacksRef.current.compactForDock), {
      text: currentDocSnapshot.text,
    });
    // 用户要求（2026-12-09 / 2026-12-23）：通过左下角「+」菜单点击「目标」或定时态「压缩」后光标必须落在标签之后（与 `/` 路径一致）。
    if ((!prevHasGoal && currentDocSnapshot.hasGoal) || (!prevHasCompact && currentDocSnapshot.hasCompact)) {
      const targetOffset = Math.max(0, Math.min(latestCaretOffsetRef.current, currentDocSnapshot.text.length));
      syncPromptSelectionAfterGoalBadge(handle, { plainOffset: targetOffset, forceFocus: !isDisabled });
    } else if (!isDisabled) {
      // 按 6072e9be6 恢复（LP-0070）：旧位置 assets/harness/features/conversation/selection.js:479,544；
      // 切换会话并完成最终草稿（含排队编辑接替）写入 ProseMirror 后，同步触发挂起的末尾定位请求。
      notifyPromptEndFocusSync();
    }
  }, [currentDocSignature, currentDocSnapshot, isDisabled, pmHostRef]);

  return { pmMounted, pmHandleRef };
}

/** C-06：在 ProseMirror 编辑区内绑定 4 类行内芯片点击（定时 / Skill / @file / 行内短引用预览含 `.is-previewing`）。 */
export function useProseMirrorInlineChipClicks({
  pmHostRef,
  pmMounted,
  isDisabled,
  connected = true,
  inlineQuotes,
  onOpenScheduleDialog,
  onOpenSkillFile,
  onOpenFileMention,
  onNotice,
}: {
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly pmMounted: boolean;
  readonly isDisabled: boolean;
  readonly connected?: boolean;
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly onOpenScheduleDialog: () => void;
  readonly onOpenSkillFile?: (path: string) => void;
  readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}) {
  const [preview, setPreview] = useState<InlineQuotePreviewState | null>(null);
  const inlineQuotesRef = useRef(inlineQuotes);
  const connectedRef = useRef(connected);
  const handlersRef = useRef({ onOpenScheduleDialog, onOpenSkillFile, onOpenFileMention, onNotice });

  useEffect(() => {
    inlineQuotesRef.current = inlineQuotes;
    connectedRef.current = connected;
    handlersRef.current = { onOpenScheduleDialog, onOpenSkillFile, onOpenFileMention, onNotice };
  });

  const closePreview = useCallback(() => {
    setPreview(prev => {
      prev?.chipEl.classList.remove("is-previewing");
      return null;
    });
  }, []);

  useEffect(() => {
    if (!preview) return;
    let trackRaf = 0;
    const handleDocClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-role="inline-quote-preview-popover"]')) return;
      if (preview.chipEl.contains(target)) return;
      closePreview();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const triggerEl = preview.chipEl;
        closePreview();
        if (triggerEl.isConnected && typeof triggerEl.focus === "function") {
          triggerEl.focus({ preventScroll: true });
        }
      }
    };
    // 按 6072e9be6 恢复（LP-0654）：旧位置 assets/harness/features/quotes/render.js:370-441
    // 实时跟踪外层滚屏（含 .messages 等局部裁切容器）与窗口缩放，触发胶囊滑出可视交集立即关闭防止浮层悬空压盖。
    const syncPositionOrClose = () => {
      trackRaf = 0;
      const chip = preview.chipEl;
      if (!chip.isConnected || typeof chip.getBoundingClientRect !== "function") {
        closePreview();
        return;
      }
      const rect = chip.getBoundingClientRect();
      const viewport = { width: window.innerWidth || 1200, height: window.innerHeight || 800 };
      const clipRects = collectClipAncestorRects(chip);
      if (!computeClippedTriggerVisibility(rect, clipRects, viewport)) {
        closePreview();
        return;
      }
      const nextPos = computeQuotePreviewPosition(rect, viewport);
      setPreview(prev => (prev && prev.chipEl === chip ? { ...prev, left: nextPos.left, top: nextPos.top, placement: nextPos.placement } : prev));
    };
    const onScrollOrResize = (event: Event) => {
      if (event.type === "scroll" && typeof Node === "function" && event.target instanceof Node) {
        const popEl = document.querySelector('[data-role="inline-quote-preview-popover"]');
        if (popEl && popEl.contains(event.target)) return;
      }
      if (trackRaf) return;
      if (typeof requestAnimationFrame === "function") {
        trackRaf = requestAnimationFrame(syncPositionOrClose);
      } else {
        syncPositionOrClose();
      }
    };
    document.addEventListener("mousedown", handleDocClick);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    document.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    return () => {
      if (trackRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(trackRaf);
      document.removeEventListener("mousedown", handleDocClick);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("resize", onScrollOrResize);
      document.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [closePreview, preview]);

  useEffect(() => {
    const host = pmHostRef.current;
    if (!host || !pmMounted) return;
    let downX = 0;
    let downY = 0;

    const handlePointerDown = (event: PointerEvent) => {
      downX = event.clientX;
      downY = event.clientY;
    };

    const handleClick = (event: MouseEvent) => {
      handleProseMirrorInlineChipClick(event, {
        host,
        downX,
        downY,
        isDisabled,
        connected: connectedRef.current,
        inlineQuotes: inlineQuotesRef.current,
        onOpenScheduleDialog: () => handlersRef.current.onOpenScheduleDialog(),
        onOpenSkillFile: handlersRef.current.onOpenSkillFile,
        onOpenFileMention: handlersRef.current.onOpenFileMention,
        onNotice: (message, isError) => {
          if (handlersRef.current.onNotice) handlersRef.current.onNotice(message, isError);
          else showToast(message, { variant: isError ? "error" : "info" });
        },
        onToggleQuotePreview: (matched, quoteChip) => {
          setPreview(prev => {
            prev?.chipEl.classList.remove("is-previewing");
            if (prev && prev.chipEl === quoteChip) return null;
            quoteChip.classList.add("is-previewing");
            const rect = quoteChip.getBoundingClientRect();
            const viewport = { width: window.innerWidth || 1200, height: window.innerHeight || 800 };
            const pos = computeQuotePreviewPosition(rect, viewport);
            return { quote: matched, left: pos.left, top: pos.top, placement: pos.placement, chipEl: quoteChip };
          });
        },
      });
    };

    host.addEventListener("pointerdown", handlePointerDown);
    host.addEventListener("click", handleClick);
    return () => {
      host.removeEventListener("pointerdown", handlePointerDown);
      host.removeEventListener("click", handleClick);
      closePreview();
    };
  }, [closePreview, isDisabled, pmHostRef, pmMounted]);

  return { inlineQuotePreview: preview, closeInlineQuotePreview: closePreview };
}

/**
 * 提交判定与可发送内容校验（对齐 composer-view-model.js:185,350,399,607,757）：
 * - 用户拍板 OPT-011（第 4 项方案 B）：允许空正文仅引用直接发送；运行态清空引用与正文/附件后恢复「停止」；
 * - 只有定时标记而无正文/附件/引用时仍按空输入处理，执行中保留停止按钮。
 */
export function usePromptComposerSubmission(props: PromptComposerProps) {
  const {
    backend,
    capabilities,
    text,
    fileMentions = [],
    skills = [],
    inlineQuotes = [],
    quotes = [],
    attachments = [],
    goalMode = false,
    scheduledAtMs = null,
    compactMode = false,
    selectedModelId = "",
    reasoningEffort = "",
    permissionMode = backend === "codex" ? "configured" : backend === "antigravity" && props.creating ? "" : "default",
    confirmedRunning = false,
    pendingLaunchToken = null,
    activeLaunchToken = null,
    hasStaleQueueOnly = false,
    sending = false,
    disabled = false,
    connected = true,
    deleting = false,
  } = props;

  // 按 6072e9be6 恢复（LP-0053）：旧位置 assets/harness/features/composer/session-send-controller.js:2002-2013
  // 同帧同步防重入锁：React prop sending 尚未重渲染前阻断同帧连点重复派发 onSubmit。
  const submittingSyncRef = useRef(false);
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  useEffect(() => {
    if (!sending) submittingSyncRef.current = false;
  }, [sending]);

  // 按 6072e9be6 恢复（LP-0188）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:384,484-490, composer-view-model.js:596-605
  // 区分业务只读/禁用（isPromptDisabled）与硬离线（!connected）：硬离线但非业务只读时保持编辑框可编辑与软键盘焦点不踢焦，仅禁用联机发送与联机动作。
  const isPromptDisabled = disabled || deleting || capabilities.readOnly || !capabilities.canSend;
  const isDisabled = isPromptDisabled || !connected;
  const hasScheduledCompact = Boolean(typeof scheduledAtMs === "number" && Number.isFinite(scheduledAtMs) && scheduledAtMs > 0 && compactMode);
  const currentDocSnapshot = useMemo<PromptEditorDocSnapshot>(
    () => ({ text, skills, fileMentions, inlineQuotes, hasGoal: goalMode, scheduledAtMs, hasCompact: hasScheduledCompact }),
    [text, skills, fileMentions, inlineQuotes, goalMode, scheduledAtMs, hasScheduledCompact],
  );
  const currentDocSignature = useMemo(() => serializePromptDocSignature(currentDocSnapshot), [currentDocSnapshot]);
  const sendDisposition = decideSendDisposition({ confirmedRunning, pendingLaunchToken, activeLaunchToken, hasStaleQueueOnly });
  // 用户要求（2026-12-23）：已选定时发送并叠加「压缩」标签时，即使无正文/附件也可直接提交为定时压缩任务。
  const hasSubmittableContent = Boolean(
    hasScheduledCompact ||
      text.trim().length > 0 ||
      fileMentions.length > 0 ||
      skills.some(s => !s.unresolved && Boolean(s.path)) ||
      inlineQuotes.length > 0 ||
      quotes.length > 0 ||
      attachments.length > 0,
  );
  const isComposerEmpty = !hasSubmittableContent && !goalMode && !scheduledAtMs;
  const lineCount = useMemo(() => (text ? text.split(/\r\n|\r|\n/u).length : 0), [text]);

  const submitCurrentPrompt = useCallback(
    (submitOptions?: { readonly sendModeOverride?: "steer" }) => {
      if (isDisabled || sending || submittingSyncRef.current || !hasSubmittableContent) {
        const reasonCode = isDisabled
          ? !connected
            ? "offline"
            : "is_disabled"
          : sending
            ? "sending_prop_true"
            : submittingSyncRef.current
              ? "submitting_sync_locked"
              : "empty_draft";
        reportSendSubmitBlocked({
          action: props.creating ? "create" : "send",
          backend,
          stage: "composer_submit",
          reasonCode,
          creating: Boolean(props.creating),
          instanceId: props.selectedInstanceId || undefined,
          threadId: props.creating ? null : (props.threadId ?? null),
          hasProjectId: Boolean(props.selectedProjectId?.trim()),
          hasSubmittableContent,
          connected,
          sending,
          submittingSync: submittingSyncRef.current,
          disabled: isDisabled,
          isPromptDisabled,
          readOnly: Boolean(capabilities.readOnly),
          promptChars: text.length,
          quoteCount: quotes.length + inlineQuotes.length,
          silent: true,
        });
        return;
      }
      const blockNotice = validatePromptComposerSubmission(props);
      if (blockNotice) {
        reportSendSubmitBlocked({
          action: props.creating ? "create" : "send",
          backend,
          stage: "composer_submit",
          reasonCode: "submission_validation",
          creating: Boolean(props.creating),
          instanceId: props.selectedInstanceId || undefined,
          threadId: props.creating ? null : (props.threadId ?? null),
          hasProjectId: Boolean(props.selectedProjectId?.trim()),
          hasSubmittableContent,
          connected,
          promptChars: text.length,
          silent: false,
          reason: blockNotice.message,
        });
        showToast(blockNotice.message, blockNotice.variant ? { variant: blockNotice.variant } : undefined);
        return;
      }
      submittingSyncRef.current = true;
      // 用户要求（2026-12-22）：Ctrl/⌘ + Shift + Enter 仅对普通已有会话发送生效；新建、目标、定时与排队编辑不透传引导覆盖。
      const shouldOverrideSteer = submitOptions?.sendModeOverride === "steer" && !props.editingQueued && !props.creating && !goalMode && !scheduledAtMs;
      const result = props.onSubmit?.({
        text,
        disposition: sendDisposition,
        modelId: selectedModelId,
        reasoningEffort,
        permissionMode,
        fileMentions,
        skills: skills.filter(s => !s.unresolved && Boolean(s.path)),
        inlineQuotes,
        quotes,
        attachments,
        goalMode,
        scheduledAtMs,
        ...(hasScheduledCompact ? { compactMode: true } : {}),
        ...(shouldOverrideSteer ? { sendModeOverride: "steer" as const } : {}),
      }) as unknown;
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).finally(() => {
          submittingSyncRef.current = false;
        });
      } else {
        queueMicrotask(() => {
          if (!sendingRef.current) submittingSyncRef.current = false;
        });
      }
    },
    [
      attachments,
      backend,
      capabilities.readOnly,
      connected,
      fileMentions,
      goalMode,
      hasScheduledCompact,
      hasSubmittableContent,
      inlineQuotes,
      isDisabled,
      isPromptDisabled,
      permissionMode,
      props,
      quotes,
      reasoningEffort,
      scheduledAtMs,
      selectedModelId,
      sendDisposition,
      sending,
      skills,
      text,
    ],
  );

  return {
    isPromptDisabled,
    isDisabled,
    currentDocSnapshot,
    currentDocSignature,
    sendDisposition,
    hasSubmittableContent,
    isComposerEmpty,
    lineCount,
    submitCurrentPrompt,
  };
}

export function InlineQuotePreviewPopover({
  preview,
  isDisabled,
  onClose,
  onLocate,
  onRemove,
}: {
  readonly preview: InlineQuotePreviewState;
  readonly isDisabled: boolean;
  readonly onClose: () => void;
  readonly onLocate?: (quote: InlineQuoteChip) => void;
  readonly onRemove: (quoteId: string) => void;
}) {
  const canLocate = Boolean(onLocate && (preview.quote.sourceMessageId || preview.quote.sourceThreadId));
  const flipBelow = preview.placement === "bottom";
  const popoverNode = (
    <div
      role="dialog"
      // 按 6072e9be6 恢复（LP-0654）：旧位置 assets/harness/features/quotes/render.js:296-297,333-363
      aria-label="引用内容预览"
      data-role="inline-quote-preview-popover"
      data-placement={flipBelow ? "bottom" : "top"}
      style={{ left: `${preview.left}px`, top: `${preview.top}px` }}
      className={cn(
        "quote-preview-popover fixed z-[350] w-[min(320px,calc(100vw-16px))] overflow-hidden rounded-[12px] border border-line bg-control text-fg shadow-[0_12px_32px_rgba(0,0,0,0.18)]",
        !flipBelow && "-translate-y-full",
      )}
    >
      <div className="quote-preview-header flex items-center justify-between gap-2 border-b border-menu-divider bg-[color-mix(in_srgb,var(--text)_3%,var(--control-bg,var(--side)))] px-3 py-2">
        <span className="text-[length:var(--control-font-size-sm,12px)] font-semibold text-fg">{preview.quote.kind === "code" ? "代码引用" : "行内引用"}</span>
        <button
          type="button"
          aria-label="关闭引用预览"
          onClick={onClose}
          className="quote-preview-close elves-focus-ring inline-flex h-[26px] w-[26px] cursor-pointer items-center justify-center rounded-[6px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg"
        >
          <Icon name="close" size={13} />
        </button>
      </div>
      <div className="quote-preview-body max-h-[min(220px,36dvh)] overflow-y-auto px-3 py-2.5">
        <p
          className={cn(
            "m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.55] break-words whitespace-pre-wrap text-fg select-text",
            preview.quote.kind === "code" && "font-mono",
          )}
        >
          {preview.quote.text}
        </p>
      </div>
      <div className="quote-preview-actions flex items-center justify-end gap-1.5 border-t border-menu-divider px-3 py-1.5">
        {canLocate ? (
          <Button
            variant="secondary"
            size="sm"
            compact
            aria-label="定位到原内容位置"
            leadingIcon={<Icon name="locate" size="1em" />}
            onClick={() => {
              onClose();
              onLocate?.(preview.quote);
            }}
          >
            定位原内容
          </Button>
        ) : null}
        <Button variant="danger" size="sm" compact aria-label="移除此引用" disabled={isDisabled} onClick={() => onRemove(preview.quote.id)}>
          移除此引用
        </Button>
      </div>
    </div>
  );
  // 脱离虚拟列表行 .message-turn-item 的 contain: layout style 包含块，避免 position: fixed 预览浮层被视口偏移或滚动裁切。
  if (typeof document !== "undefined" && document.body) {
    return createPortal(popoverNode, document.body);
  }
  return popoverNode;
}
