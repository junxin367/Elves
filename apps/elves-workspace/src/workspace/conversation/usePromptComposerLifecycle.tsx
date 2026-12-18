import { Button, Icon, cn } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type ConversationBackend, type ConversationPaneCapabilities, type InlineQuoteChip, decideSendDisposition } from "./conversationModel";
import type { PromptComposerProps, PromptEditorBridge, PromptEditorDocSnapshot, PromptEditorHandle, PromptEditorMountOptions } from "./promptComposerTypes";

export function serializePromptDocSignature(snapshot: PromptEditorDocSnapshot): string {
  const skillsSig = snapshot.skills
    .map(
      item =>
        `${item.name}\u001F${item.path}\u001F${item.displayName ?? ""}\u001F${item.backend ?? ""}\u001F${item.unresolved ? "1" : "0"}\u001F${item._offset ?? ""}\u001F${item._order ?? ""}`,
    )
    .join("\u001E");
  const filesSig = snapshot.fileMentions
    .map(
      item =>
        `${item.projectId ?? ""}\u001F${item.path}\u001F${item.isDir ? "1" : "0"}\u001F${item.unresolved ? "1" : "0"}\u001F${item._offset ?? ""}\u001F${item._order ?? ""}`,
    )
    .join("\u001E");
  const quotesSig = snapshot.inlineQuotes
    .map(
      item =>
        `${item.id}\u001F${item.kind}\u001F${item.text}\u001F${item.role ?? ""}\u001F${item.sourceMessageId ?? ""}\u001F${item.sourceThreadId ?? ""}\u001F${item.language ?? ""}\u001F${item._offset ?? ""}\u001F${item._order ?? ""}`,
    )
    .join("\u001E");
  return `${snapshot.text}\u001D${snapshot.hasGoal ? "1" : "0"}\u001D${snapshot.scheduledAtMs ?? ""}\u001D${skillsSig}\u001D${filesSig}\u001D${quotesSig}`;
}

export function isTouchShortcutDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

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
    base = "连接已断开，重连后可继续发送";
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
    base = "输入侧边会话消息…";
  } else if (backend === "claude") {
    // 按 v0.1.3 基线还原（UIP-0110）：在线新建会话与空闲态复用各实例基线占位文案（桌面与手机共用），不改写为“开始新会话…”
    base = "给 Claude 发送消息…";
  } else if (backend === "antigravity") {
    base = "给 Antigravity 发送消息，输入 / 选择命令…";
  } else {
    base = "给 Codex 发送消息，输入 / 选择命令或 Skill…";
  }

  if (hasBackgroundTasks && !creating && !deleting && !capabilities.readOnly && connected) {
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
  readonly onComposerFocusIntent?: () => void;
  readonly onComposerBlur?: () => void;
  readonly onSubmit: () => void;
}) {
  const pmHandleRef = useRef<PromptEditorHandle | null>(null);
  const latestDocSignatureFromPmRef = useRef<string | null>(null);
  const [pmMounted, setPmMounted] = useState(false);

  const callbacksRef = useRef({
    onTextChange,
    onEditorSnapshotSync,
    onSelectionChanged,
    onKeydown,
    onCompositionStart,
    onCompositionEnd,
    onUndoAtEmptyHistory,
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
        callbacksRef.current.onTextChange(snapshot.text);
        callbacksRef.current.onEditorSnapshotSync?.(snapshot);
      },
      onSelectionChanged: info => callbacksRef.current.onSelectionChanged?.(info),
      onKeydown: event => callbacksRef.current.onKeydown?.(event),
      onCompositionStart: () => callbacksRef.current.onCompositionStart?.(),
      onCompositionEnd: event => callbacksRef.current.onCompositionEnd?.(event),
      onUndoAtEmptyHistory: () => callbacksRef.current.onUndoAtEmptyHistory?.(),
      onFocus: () => callbacksRef.current.onComposerFocusIntent?.(),
      onBlur: () => callbacksRef.current.onComposerBlur?.(),
      onSubmit: () => callbacksRef.current.onSubmit(),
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

  useEffect(() => {
    const handle = pmHandleRef.current;
    if (!handle?.setDoc) return;
    if (latestDocSignatureFromPmRef.current === currentDocSignature) {
      latestDocSignatureFromPmRef.current = null;
      return;
    }
    latestDocSignatureFromPmRef.current = null;
    handle.setDoc(currentDocSnapshot, { silent: true });
  }, [currentDocSignature, currentDocSnapshot]);

  return { pmMounted, pmHandleRef };
}

export interface InlineQuotePreviewState {
  readonly quote: InlineQuoteChip;
  readonly left: number;
  readonly top: number;
  readonly chipEl: HTMLElement;
}

/** C-06：在 ProseMirror 编辑区内绑定 4 类行内芯片点击（定时 / Skill / @file / 行内短引用预览含 `.is-previewing`）。 */
export function useProseMirrorInlineChipClicks({
  pmHostRef,
  pmMounted,
  isDisabled,
  inlineQuotes,
  onOpenScheduleDialog,
  onOpenSkillFile,
  onOpenFileMention,
}: {
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly pmMounted: boolean;
  readonly isDisabled: boolean;
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly onOpenScheduleDialog: () => void;
  readonly onOpenSkillFile?: (path: string) => void;
  readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
}) {
  const [preview, setPreview] = useState<InlineQuotePreviewState | null>(null);
  const inlineQuotesRef = useRef(inlineQuotes);
  const handlersRef = useRef({ onOpenScheduleDialog, onOpenSkillFile, onOpenFileMention });

  useEffect(() => {
    inlineQuotesRef.current = inlineQuotes;
    handlersRef.current = { onOpenScheduleDialog, onOpenSkillFile, onOpenFileMention };
  });

  const closePreview = useCallback(() => {
    setPreview(prev => {
      prev?.chipEl.classList.remove("is-previewing");
      return null;
    });
  }, []);

  useEffect(() => {
    if (!preview) return;
    const handleDocClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-role="inline-quote-preview-popover"]')) return;
      if (preview.chipEl.contains(target)) return;
      closePreview();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closePreview();
    };
    document.addEventListener("mousedown", handleDocClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleDocClick);
      document.removeEventListener("keydown", handleKey);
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
      if (isDisabled || host.getAttribute("aria-disabled") === "true") return;
      if (Math.hypot(event.clientX - downX, event.clientY - downY) > 6) return;
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;

      const scheduledChip = target.closest<HTMLElement>(".inline-scheduled");
      if (scheduledChip) {
        event.preventDefault();
        handlersRef.current.onOpenScheduleDialog();
        return;
      }

      const skillChip = target.closest<HTMLElement>('.inline-skill[data-skill-openable="true"]');
      if (skillChip) {
        const skillPath = skillChip.dataset.skillPath || "";
        if (skillPath) {
          event.preventDefault();
          handlersRef.current.onOpenSkillFile?.(skillPath);
        }
        return;
      }

      const fileChip = target.closest<HTMLElement>('.inline-file:not([data-file-mention-unresolved="true"])');
      if (fileChip) {
        const filePath = fileChip.dataset.fileMentionPath || fileChip.dataset.path || "";
        if (filePath) {
          event.preventDefault();
          handlersRef.current.onOpenFileMention?.(filePath, {
            isDir: fileChip.dataset.fileMentionDir === "true",
            projectId: fileChip.dataset.fileMentionProjectId || undefined,
          });
        }
        return;
      }

      const quoteChip = target.closest<HTMLElement>(".inline-quote");
      if (quoteChip) {
        event.preventDefault();
        const quoteId = quoteChip.dataset.quoteId || quoteChip.dataset.inlineQuoteId || "";
        const matched =
          inlineQuotesRef.current.find(q => q.id === quoteId) ??
          (quoteChip.textContent?.trim()
            ? {
                id: quoteId || "inline-quote-preview",
                kind: (quoteChip.dataset.kind === "code" ? "code" : "message") as InlineQuoteChip["kind"],
                text: quoteChip.dataset.quoteText || quoteChip.textContent.trim(),
                role: quoteChip.dataset.role || undefined,
              }
            : null);
        if (!matched) return;

        setPreview(prev => {
          prev?.chipEl.classList.remove("is-previewing");
          if (prev && prev.chipEl === quoteChip) return null;
          quoteChip.classList.add("is-previewing");
          const rect = quoteChip.getBoundingClientRect();
          const vw = window.innerWidth || 1200;
          const left = Math.max(8, Math.min(vw - 328, rect.left));
          const top = Math.max(8, rect.top - 8);
          return { quote: matched, left, top, chipEl: quoteChip };
        });
      }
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
    selectedModelId = "",
    reasoningEffort = "",
    permissionMode = backend === "codex" ? "configured" : "default",
    confirmedRunning = false,
    pendingLaunchToken = null,
    activeLaunchToken = null,
    hasStaleQueueOnly = false,
    sending = false,
    disabled = false,
    connected = true,
    deleting = false,
  } = props;

  const isDisabled = disabled || deleting || !connected || capabilities.readOnly || !capabilities.canSend;
  const currentDocSnapshot = useMemo<PromptEditorDocSnapshot>(
    () => ({ text, skills, fileMentions, inlineQuotes, hasGoal: goalMode, scheduledAtMs }),
    [text, skills, fileMentions, inlineQuotes, goalMode, scheduledAtMs],
  );
  const currentDocSignature = useMemo(() => serializePromptDocSignature(currentDocSnapshot), [currentDocSnapshot]);
  const sendDisposition = decideSendDisposition({ confirmedRunning, pendingLaunchToken, activeLaunchToken, hasStaleQueueOnly });
  const hasSubmittableContent = Boolean(
    text.trim().length > 0 ||
      fileMentions.length > 0 ||
      skills.some(s => !s.unresolved && Boolean(s.path)) ||
      inlineQuotes.length > 0 ||
      quotes.length > 0 ||
      attachments.length > 0,
  );
  const isComposerEmpty = !hasSubmittableContent && !goalMode && !scheduledAtMs;
  const lineCount = useMemo(() => (text ? text.split(/\r\n|\r|\n/u).length : 0), [text]);

  const submitCurrentPrompt = useCallback(() => {
    if (isDisabled || sending || !hasSubmittableContent) return;
    props.onSubmit?.({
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
    });
  }, [
    attachments,
    fileMentions,
    goalMode,
    hasSubmittableContent,
    inlineQuotes,
    isDisabled,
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
  ]);

  return { isDisabled, currentDocSnapshot, currentDocSignature, sendDisposition, hasSubmittableContent, isComposerEmpty, lineCount, submitCurrentPrompt };
}

export function InlineQuotePreviewPopover({
  preview,
  isDisabled,
  onClose,
  onRemove,
}: {
  readonly preview: InlineQuotePreviewState;
  readonly isDisabled: boolean;
  readonly onClose: () => void;
  readonly onRemove: (quoteId: string) => void;
}) {
  return (
    <div
      role="dialog"
      aria-label="行内引用预览"
      data-role="inline-quote-preview-popover"
      style={{ left: `${preview.left}px`, top: `${preview.top}px` }}
      className="quote-preview-popover fixed z-[350] w-[min(320px,calc(100vw-16px))] -translate-y-full overflow-hidden rounded-[12px] border border-line bg-control text-fg shadow-[0_12px_32px_rgba(0,0,0,0.18)]"
    >
      <div className="quote-preview-header flex items-center justify-between gap-2 border-b border-menu-divider bg-[color-mix(in_srgb,var(--text)_3%,var(--control-bg,var(--side)))] px-3 py-2">
        <span className="text-[length:var(--control-font-size-sm,12px)] font-semibold text-fg">{preview.quote.kind === "code" ? "代码引用" : "行内引用"}</span>
        <button
          type="button"
          aria-label="关闭行内引用预览"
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
        <Button variant="text" size="sm" compact disabled={isDisabled} className="text-danger-text" onClick={() => onRemove(preview.quote.id)}>
          移除
        </Button>
      </div>
    </div>
  );
}
