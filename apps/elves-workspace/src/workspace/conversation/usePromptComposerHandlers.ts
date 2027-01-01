import { readClipboardContent } from "@elves/ui/lib/clipboard";
import { type ClipboardEvent, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStagedImageAutoInline } from "./ComposerAttachmentsBar";
import {
  type FoldPastedTextOptions,
  type FoldPastedTextResult,
  PASTED_TEXT_FOLD_THRESHOLD_CHARS,
  captureDropAttachmentsSync,
  classifyLocalInputsBatch,
  dispatchDropAttachments,
  foldPastedTextAsync,
  hasTransferFiles,
  readImageFilesBatch,
} from "./composerAttachments";
import type { SlashAutocompleteItem, WorkspaceFileCandidate } from "./composerAutocompleteModel";
import type { ComposerAttachmentRef, ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip } from "./conversationCoreModel";
import { getDesktopLocalInputsBridge, isImageInputFile } from "./localInputsBridge";
import {
  type ApplyPastedMentionsOptions,
  type LocalPasteCoordinatorParams,
  MAX_CODEX_SKILLS,
  type PasteNoticeRecord,
  type PastedCodexSkillsPayload,
  type PastedInlineMentionsPayload,
  type SelectAtFileMentionItemOptions,
  type SelectAtFileMentionItemResult,
  type SelectSlashSkillItemOptions,
  type SelectSlashSkillItemResult,
  applyPastedCodexSkills,
  applyPastedInlineMentions,
  createScopedAttachmentSignal,
  handlePastedTextAndMentions,
  indexKnownSkillsByPath,
  resolveActiveAttachmentSignal,
  runVersionedDesktopAttach,
  selectAtFileMentionItem,
  selectSlashSkillItem,
  useComposerAttachmentCallbacks,
} from "./usePromptComposerInputHelpers";
import {
  type ExecuteSlashCommandOptions,
  SILENT_KEY_BLOCKED_STATES,
  collectSlashBoundaryOffsets,
  executeSlashCommandItem,
  handleAutocompleteMenuKey,
  handleNonMenuComposerKeyDown,
  isSlashQuerySuppressed,
  recordCommittedSlashSuppression,
  resolveComposerTriggerSnapshot,
  resolveFallbackSlashMinStart,
  resolveUnsuppressedSlashQuery,
  useComposerAutocomplete,
  useComposerKeyboardHandlers,
} from "./usePromptComposerKeyHandlers";

export {
  MAX_CODEX_SKILLS,
  SILENT_KEY_BLOCKED_STATES,
  applyPastedCodexSkills,
  applyPastedInlineMentions,
  collectSlashBoundaryOffsets,
  executeSlashCommandItem,
  handleAutocompleteMenuKey,
  handleNonMenuComposerKeyDown,
  indexKnownSkillsByPath,
  isSlashQuerySuppressed,
  recordCommittedSlashSuppression,
  resolveComposerTriggerSnapshot,
  resolveFallbackSlashMinStart,
  resolveUnsuppressedSlashQuery,
  runVersionedDesktopAttach,
  selectAtFileMentionItem,
  selectSlashSkillItem,
};

export type {
  ApplyPastedMentionsOptions,
  ExecuteSlashCommandOptions,
  LocalPasteCoordinatorParams,
  PasteNoticeRecord,
  PastedCodexSkillsPayload,
  PastedInlineMentionsPayload,
  SelectAtFileMentionItemOptions,
  SelectAtFileMentionItemResult,
  SelectSlashSkillItemOptions,
  SelectSlashSkillItemResult,
};

export interface UsePromptComposerHandlersOptions {
  readonly paneId?: string;
  readonly draftTargetKey?: string;
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly onTextChange: (nextText: string) => void;
  readonly isDisabled: boolean;
  readonly isPromptDisabled?: boolean;
  readonly canManageAttachments: boolean;
  readonly unifiedStagedInputs?: boolean;
  readonly allowFileInputs?: boolean;
  readonly allowDesktopImages?: boolean;
  readonly canReadDesktopImages?: boolean;
  readonly editingLocked?: boolean;
  readonly skills?: readonly SkillChip[];
  readonly fileMentions?: readonly FileMentionChip[];
  readonly inlineQuotes?: readonly InlineQuoteChip[];
  readonly allowGoalBadge?: boolean;
  readonly allowScheduledBadge?: boolean;
  readonly allowCompactBadge?: boolean;
  readonly canScheduledCompact?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly hasTopQuotes?: boolean;
  readonly onSetGoalMode?: (next: boolean) => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onSetCompactMode?: (next: boolean) => void;
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly workspaceFiles: readonly WorkspaceFileCandidate[];
  readonly onSearchWorkspaceFiles?: (query: string) => void;
  readonly onExecuteSlashCommand?: (item: SlashAutocompleteItem) => void;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly blockedBy?: string;
  readonly quoteConflictReason?: string;
  readonly sendDisabled?: boolean;
  readonly primaryButtonAction?: "sending" | "stop" | "send";
  readonly hasInput?: boolean;
  readonly pmHostRef?: RefObject<HTMLDivElement | null>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onSubmit: (options?: { readonly sendModeOverride?: "steer" }) => void;
  readonly onRecallLastQueuedMessage?: () => void;
  readonly editingQueued?: boolean;
  readonly onUndoQueuedEdit?: () => void;
  readonly isComposerEmpty?: boolean;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
}

async function runGuardedPasteTask(params: LocalPasteCoordinatorParams, task: (isCurrent: () => boolean, signal: AbortSignal) => Promise<void>): Promise<void> {
  const version = params.getVersion();
  const scoped = createScopedAttachmentSignal(params.getSignal?.());
  const isCurrent = () => params.getVersion() === version && scoped.isAuthCurrent() && !scoped.signal.aborted;
  params.setReading(true);
  try {
    await task(isCurrent, scoped.signal);
  } finally {
    scoped.dispose();
    if (params.getVersion() === version) params.setReading(false);
  }
}

async function readNativePasteInputs(params: LocalPasteCoordinatorParams, fallbackCaptured: readonly unknown[] = []): Promise<boolean> {
  const bridge = params.getBridge();
  if (!bridge || params.isDisabled() || params.isLocked() || params.isReading()) return false;
  let attached = false;
  await runGuardedPasteTask(params, async (isCurrent, signal) => {
    try {
      const canStage = Boolean(params.isUnifiedStaged?.() || params.allowDesktopImages?.());
      const raw = typeof bridge.pasteStaged === "function" ? await bridge.pasteStaged(canStage) : await bridge.paste();
      if (!isCurrent()) return;
      if (Array.isArray(raw) && raw.length > 0) {
        const classified = await classifyLocalInputsBatch(raw as readonly Record<string, unknown>[], {
          existingAttachments: params.getAttachments(),
          allowStaged: typeof bridge.pickStaged === "function" || Boolean(params.isUnifiedStaged?.()),
          classifyImages: true,
          canStageImages: canStage,
          unifiedStagedInputs: params.isUnifiedStaged?.(),
          allowDesktopImages: params.allowDesktopImages?.(),
          stageTransferredInputsImpl: params.stageTransferredInputsImpl,
          fetchImpl: params.fetchImpl,
          signal,
          isCurrent,
        });
        if (!isCurrent() || classified.aborted) return;
        const next = [...classified.files, ...classified.images];
        if (next.length > 0) {
          attached = true;
          params.onAddAttachments(next);
        }
      } else if (fallbackCaptured.length > 0) {
        // 按 6072e9be6 恢复（LP-0299）：旧位置 assets/harness/attachments.js:2016-2019,2276；桥接为空时复用已同步捕获的入口，不得丢弃。
        params.setReading(false);
        await dispatchDropAttachments({
          dataTransfer: null,
          captured: { hasFiles: true, entries: fallbackCaptured, files: [] },
          isDisabled: params.isDisabled(),
          canManageAttachments: true,
          existingCount: params.getAttachments().length,
          existingAttachments: params.getAttachments(),
          unifiedStagedInputs: params.isUnifiedStaged?.(),
          desktopStagedSupported: typeof bridge.pickStaged === "function",
          allowDesktopImages: params.allowDesktopImages?.(),
          stageTransferredInputsImpl: params.stageTransferredInputsImpl,
          fetchImpl: params.fetchImpl,
          signal,
          isCurrent,
          onAddAttachments: params.onAddAttachments,
        });
        attached = true;
      }
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
      if (isCurrent()) {
        params.onAddAttachments([], (error instanceof Error ? error.message : String(error || "")) || "无法读取剪贴板附件");
      }
    }
  });
  return attached;
}

// 按 6072e9be6 恢复（LP-0831）：旧位置 assets/harness/attachments.js:2287-2326；
// 右键粘贴先读桌面 CF_HDROP 桥接，再读浏览器剪贴板位图图片与 5,000 字符长文本自动折叠；短文本与富文本芯片返回 false 交由上层解析。
async function pasteFromContextMenuClipboard(
  params: LocalPasteCoordinatorParams,
  foldAsync: (rawText: string, options: FoldPastedTextOptions) => Promise<FoldPastedTextResult>,
): Promise<boolean> {
  const isDisposedNow = () => (typeof params.isDisposed === "function" ? params.isDisposed() : false);
  if (isDisposedNow() || params.isDisabled() || params.isLocked()) return false;
  if (await readNativePasteInputs(params)) return true;
  const canAttach = typeof params.canManageAttachments === "function" ? params.canManageAttachments() : true;
  if (!canAttach) return false;
  const version = params.getVersion();
  const clip = await readClipboardContent();
  if (isDisposedNow() || params.getVersion() !== version || params.isDisabled() || params.isLocked()) {
    return false;
  }
  if (!clip.ok) return false;
  const unifiedStaged = typeof params.isUnifiedStaged === "function" ? params.isUnifiedStaged() : undefined;
  const desktopImages = typeof params.allowDesktopImages === "function" ? params.allowDesktopImages() : undefined;
  if (clip.images.length > 0 && !clip.text) {
    if (params.isReading()) return false;
    const imageFiles = clip.images.map((item, idx) => {
      if (typeof File === "function" && item instanceof File) return item;
      const mime = item.type || "image/png";
      const ext =
        mime
          .split("/")[1]
          ?.split(";")[0]
          ?.replace(/[^a-z0-9]/gi, "") || "png";
      return typeof File === "function"
        ? new File([item], `clipboard-image-${idx + 1}.${ext}`, { type: mime })
        : Object.assign(item, { name: `clipboard-image-${idx + 1}.${ext}` });
    }) as File[];
    let imageHandled = false;
    await runGuardedPasteTask(params, async (isCurrent, signal) => {
      const res = await readImageFilesBatch(imageFiles, {
        existingAttachments: params.getAttachments(),
        unifiedStagedInputs: unifiedStaged,
        allowDesktopImages: desktopImages,
        isDisabled: params.isDisabled(),
        isLocked: params.isLocked(),
        removableRemote: Boolean(params.getEditingQueued?.()),
        isReading: false,
        signal,
        isCurrent,
      });
      if (!isCurrent() || res.aborted) return;
      if (res.attachments.length > 0 || res.errors.length > 0) {
        imageHandled = true;
        params.onAddAttachments(res.attachments, res.errors.join("；") || undefined);
      }
    });
    return imageHandled;
  }
  const allowFiles = typeof params.allowFileInputs === "function" ? params.allowFileInputs() : true;
  if (clip.text && allowFiles) {
    const normalized = clip.text.replace(/\r\n?/g, "\n");
    if (normalized.length >= PASTED_TEXT_FOLD_THRESHOLD_CHARS) {
      if (params.isReading()) {
        params.onAddAttachments([], "附件正在读取，请稍后再粘贴长文本");
        return true;
      }
      let folded = false;
      const bridge = params.getBridge();
      const pasteQueuedEdit = params.getEditingQueued ? params.getEditingQueued() : undefined;
      const pasteEditingMessage = params.allowEdit?.() === true ? params.getEditingMessage?.() : null;
      await runGuardedPasteTask(params, async isCurrent => {
        // 按 6072e9be6 恢复（LP-0553 / C1b-0053）：剪贴板桥接粘贴长文本同样校验完整 isStillCurrent（版本、销毁态与编辑态）。
        const isStillCurrent = () =>
          isCurrent() &&
          !params.isDisposed?.() &&
          !(params.getEditingQueued && params.getEditingQueued() !== pasteQueuedEdit) &&
          !(params.allowEdit?.() === true && params.getEditingMessage?.() !== pasteEditingMessage);
        const res = await foldAsync(normalized, {
          allowFileInputs: allowFiles,
          existingAttachments: params.getAttachments(),
          unifiedStagedInputs: unifiedStaged,
          desktopStagedSupported: Boolean(bridge && typeof bridge.pickStaged === "function"),
          isStillCurrent,
        });
        if (!isStillCurrent() || res.aborted) return;
        if (res.attachment) {
          folded = true;
          params.onAddAttachments([res.attachment], res.notice);
        } else if (res.error) {
          folded = true;
          params.onAddAttachments([], res.error);
        }
      });
      return folded;
    }
  }
  return false;
}

/**
 * 剪贴板粘贴与 Ctrl+V CF_HDROP 协调器（按 6072e9be6 恢复 LP-0114 C2-0211/C2-0217 & LP-0394）：
 * 旧位置 assets/harness/attachments.js:2241-2326。
 * - 用户要求图片、文件、目录可粘贴；独立客户端补读 CF_HDROP，网页只读取本次剪贴板授予的对象；
 * - Ctrl+V 与 DOM paste 去重只添加一次，纯文字与纯图片不被本机文件粘贴拦截；
 * - 读取中再次粘贴长文本返回 handled=true 并提示「附件正在读取，请稍后再粘贴长文本」。
 */
export function createLocalPasteCoordinator(params: LocalPasteCoordinatorParams) {
  let pasteShortcutCounter = 0;
  let plainTextPasteUntil = 0;
  const schedule = params.scheduleTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const foldAsync = params.foldPastedTextImpl ?? foldPastedTextAsync;
  const runGuarded = (task: (isCurrent: () => boolean, signal: AbortSignal) => Promise<void>) => runGuardedPasteTask(params, task);

  const handleShortcut = (event: Pick<KeyboardEvent, "ctrlKey" | "altKey" | "shiftKey" | "key" | "repeat"> & { readonly metaKey?: boolean }) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "v") {
      // 对齐 Codex App Shift+Paste 纯文本粘贴模式：短窗期内跳过 Skill Markdown/HTML 还原，按字面纯文本粘贴。（LP-0471 按 6072e9be6 恢复）
      plainTextPasteUntil = Date.now() + 250;
      return;
    }
    if (!params.getBridge() || !event.ctrlKey || event.altKey || event.shiftKey || event.key.toLowerCase() !== "v" || event.repeat) return;
    const version = params.getVersion();
    const shortcut = ++pasteShortcutCounter;
    schedule(() => {
      if (params.getVersion() === version && shortcut === pasteShortcutCounter) void readNativePasteInputs(params);
    }, 0);
  };

  const handlePaste = (event: { readonly clipboardData?: DataTransfer | null; readonly target?: EventTarget | null; preventDefault(): void }): boolean => {
    ++pasteShortcutCounter;
    const data = event.clipboardData;
    const files = Array.from(data?.files ?? []);
    const plainText = (data?.getData?.("text/plain") ?? "").replace(/\r\n?/g, "\n");
    const html = data?.getData?.("text/html") ?? "";
    let fileTransfer = false;
    let capturedEntries: readonly unknown[] = [];
    if (data) {
      try {
        fileTransfer = hasTransferFiles(data);
        if (fileTransfer) capturedEntries = captureDropAttachmentsSync(data).entries;
      } catch (error) {
        event.preventDefault();
        params.onAddAttachments([], error instanceof Error && error.message ? error.message : "无法读取粘贴的附件");
        return true;
      }
    }
    const onlyImages =
      files.length > 0 &&
      files.every(isImageInputFile) &&
      capturedEntries.every(c => {
        const cand = c as { entry?: { isDirectory?: boolean }; handle?: unknown; file?: File };
        return !cand.entry?.isDirectory && !cand.handle && Boolean(cand.file) && isImageInputFile(cand.file);
      });
    const canAttach = params.canManageAttachments ? params.canManageAttachments() : true;
    if (onlyImages) {
      if (!canAttach) return false;
      event.preventDefault();
      // 按 6072e9be6 恢复（LP-0299）：旧位置 assets/harness/attachments.js:1840-1845,2241-2246；读取中拒绝重入，透传暂存校验链路。
      if (params.isReading()) {
        params.onAddAttachments([], "当前不能添加图片");
        return true;
      }
      void runGuarded(async (isCurrent, signal) => {
        const res = await readImageFilesBatch(files, {
          existingAttachments: params.getAttachments(),
          unifiedStagedInputs: params.isUnifiedStaged?.(),
          allowDesktopImages: params.allowDesktopImages?.(),
          stageTransferredInputsImpl: params.stageTransferredInputsImpl,
          fetchImpl: params.fetchImpl,
          isDisabled: params.isDisabled(),
          isLocked: params.isLocked(),
          removableRemote: Boolean(params.getEditingQueued?.()),
          isReading: false,
          signal,
          isCurrent,
        });
        if (!isCurrent() || res.aborted) return;
        if (res.attachments.length > 0 || res.errors.length > 0) params.onAddAttachments(res.attachments, res.errors.join("；") || undefined);
      });
      return true;
    }
    if ((plainText || html) && !fileTransfer) {
      return handlePastedTextAndMentions({
        event,
        plainText,
        html,
        canAttach,
        params,
        runGuarded,
        foldAsync,
        consumeForcePlainPaste: () => {
          const force = Date.now() <= plainTextPasteUntil;
          plainTextPasteUntil = 0;
          return force;
        },
      });
    }
    if (!canAttach) return false;
    if (!params.getBridge()) {
      if (!fileTransfer) return false;
      event.preventDefault();
      const version = params.getVersion();
      const scoped = createScopedAttachmentSignal(params.getSignal?.());
      // 按 6072e9be6 恢复（LP-0299）：无桌面桥接（含侧边面板）粘贴时须透传 allowDesktopImages 与已捕获入口。
      void dispatchDropAttachments({
        dataTransfer: data,
        captured: { hasFiles: true, entries: capturedEntries, files },
        isDisabled: params.isDisabled(),
        canManageAttachments: true,
        existingCount: params.getAttachments().length,
        existingAttachments: params.getAttachments(),
        unifiedStagedInputs: params.isUnifiedStaged?.(),
        desktopStagedSupported: false,
        allowDesktopImages: params.allowDesktopImages?.(),
        stageTransferredInputsImpl: params.stageTransferredInputsImpl,
        fetchImpl: params.fetchImpl,
        signal: scoped.signal,
        isCurrent: () => params.getVersion() === version && scoped.isAuthCurrent() && !scoped.signal.aborted,
        onAddAttachments: params.onAddAttachments,
      }).finally(() => {
        scoped.dispose();
      });
      return true;
    }
    event.preventDefault();
    void readNativePasteInputs(params, capturedEntries);
    return true;
  };

  return {
    handleShortcut,
    handlePaste,
    pasteFromClipboardBridge: () => pasteFromContextMenuClipboard(params, foldAsync),
  };
}

/**
 * 封装 PromptComposer 的补全、附件读取锁、防串页版本守卫、CF_HDROP 粘贴与键盘交互控制器。
 * 用户要求对齐 Slash 抑制、中文 IME 实时联想、桌面 __ELVES_LOCAL_INPUTS__ 桥接、5,000 字符长文本折叠与切会话防串页。
 */
export function usePromptComposerHandlers(options: UsePromptComposerHandlersOptions) {
  const {
    paneId,
    draftTargetKey,
    backend,
    text,
    isDisabled,
    canManageAttachments,
    unifiedStagedInputs = true,
    allowFileInputs = true,
    allowDesktopImages = false,
    canReadDesktopImages = false,
    editingLocked = false,
    attachments,
    onAddAttachments,
    onRemoveAttachment,
    sendShortcut,
    blockedBy,
    quoteConflictReason,
    sendDisabled,
    primaryButtonAction,
    hasInput,
    onNotice,
    onSubmit,
    onRecallLastQueuedMessage,
    editingQueued = false,
    onUndoQueuedEdit,
    isComposerEmpty,
    fileInputRef,
  } = options;

  const [isComposing, setIsComposing] = useState(false);
  const ac = useComposerAutocomplete({ ...options, isComposing });
  const [dragOver, setDragOver] = useState(false);
  const [isReadingAttachments, setIsReadingAttachmentsState] = useState(false);
  const isComposingRef = useRef(false);
  const isReadingRef = useRef(false);
  const mountedRef = useRef(true);
  const attachmentVersionRef = useRef(0);
  const attachmentAbortRef = useRef<AbortController | null>(null);
  const latestSnapshot = {
    backend,
    text,
    caretPos: ac.caretPos,
    editingQueued,
    canManageAttachments,
    attachments,
    isDisabled,
    editingLocked,
    unifiedStagedInputs,
    allowFileInputs,
    allowDesktopImages,
    pmHostRef: options.pmHostRef,
    slashItems: options.slashItems,
    skills: options.skills,
    fileMentions: options.fileMentions,
    inlineQuotes: options.inlineQuotes,
    allowGoalBadge: options.allowGoalBadge !== false,
    allowScheduledBadge: options.allowScheduledBadge !== false,
    allowCompactBadge: options.allowCompactBadge !== false,
    hasTopQuotes: options.hasTopQuotes === true,
    onTextChange: options.onTextChange,
    onSelectSkillItem: options.onSelectSkillItem,
    onSelectFileMentionItem: options.onSelectFileMentionItem,
    onSetGoalMode: options.onSetGoalMode,
    onSetScheduledAt: options.onSetScheduledAt,
    onSetCompactMode: options.onSetCompactMode,
    onAddAttachments,
    onNotice,
  };
  const latestRef = useRef(latestSnapshot);
  latestRef.current = latestSnapshot;

  const setReading = useCallback((next: boolean) => {
    isReadingRef.current = next;
    setIsReadingAttachmentsState(next);
  }, []);

  // 按 6072e9be6 恢复（LP-0114 C2-0215 / LP-0394）+ OPT-031：
  // 切换主会话、新建页或卸载时同步推进 attachmentVersionRef 并中止上一会话在途转码/上传 AbortController，零串页。
  const effectiveTargetKey = draftTargetKey ?? paneId ?? "main";
  useEffect(() => {
    mountedRef.current = true;
    attachmentVersionRef.current += 1;
    attachmentAbortRef.current?.abort();
    const controller = new AbortController();
    attachmentAbortRef.current = controller;
    setReading(false);
    return () => {
      mountedRef.current = false;
      attachmentVersionRef.current += 1;
      controller.abort();
      if (attachmentAbortRef.current === controller) {
        attachmentAbortRef.current = null;
      }
    };
  }, [effectiveTargetKey, setReading]);

  const stagedImageDowngradeNote = useStagedImageAutoInline({
    targetKey: effectiveTargetKey,
    attachments,
    unifiedStagedInputs,
    allowDesktopImages,
    canReadDesktopImages,
    isDisabled,
    editingLocked,
    isReadingRef,
    versionRef: attachmentVersionRef,
    setIsReading: setReading,
    onRemoveAttachment,
    onAddAttachments,
  });

  const localPasteCoordinator = useMemo(
    () =>
      createLocalPasteCoordinator({
        getBridge: getDesktopLocalInputsBridge,
        getAttachments: () => latestRef.current.attachments,
        isDisabled: () => latestRef.current.isDisabled,
        isLocked: () => latestRef.current.editingLocked,
        isReading: () => isReadingRef.current,
        setReading,
        getVersion: () => attachmentVersionRef.current,
        getSignal: () => resolveActiveAttachmentSignal(attachmentAbortRef),
        allowFileInputs: () => latestRef.current.allowFileInputs,
        canManageAttachments: () => latestRef.current.canManageAttachments && Boolean(latestRef.current.onAddAttachments),
        isUnifiedStaged: () => latestRef.current.unifiedStagedInputs,
        allowDesktopImages: () => latestRef.current.allowDesktopImages,
        getBackend: () => latestRef.current.backend,
        getPmHost: () => latestRef.current.pmHostRef?.current ?? null,
        getEditingQueued: () => latestRef.current.editingQueued,
        isDisposed: () => !mountedRef.current,
        getText: () => latestRef.current.text,
        getSelection: () => ({ start: latestRef.current.caretPos, end: latestRef.current.caretPos }),
        getExistingSkills: () => latestRef.current.skills ?? [],
        getExistingFileMentions: () => latestRef.current.fileMentions ?? [],
        getExistingInlineQuotes: () => latestRef.current.inlineQuotes ?? [],
        getKnownSkillsById: () => indexKnownSkillsByPath(latestRef.current.slashItems),
        canPasteGoalBadge: () => latestRef.current.allowGoalBadge,
        canPasteScheduledBadge: () => latestRef.current.allowScheduledBadge,
        canPasteCompactBadge: () => latestRef.current.allowCompactBadge,
        hasTopQuotes: () => latestRef.current.hasTopQuotes,
        onSelectSkillItem: skill => latestRef.current.onSelectSkillItem?.(skill),
        onSelectFileMentionItem: mention => latestRef.current.onSelectFileMentionItem?.(mention),
        onSetGoalMode: next => latestRef.current.onSetGoalMode?.(next),
        onSetScheduledAt: ms => latestRef.current.onSetScheduledAt?.(ms),
        onSetCompactMode: next => latestRef.current.onSetCompactMode?.(next),
        // 按 6072e9be6 恢复（LP-0474）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:142-172，透传粘贴 Skill 上限与去重提示。
        onNotice: (message, isError) => latestRef.current.onNotice?.(message, isError),
        onFallbackInsertText: (inserted, range) => {
          const current = latestRef.current.text;
          const next = `${current.slice(0, range.start)}${inserted}${current.slice(range.end)}`;
          latestRef.current.onTextChange(next);
          ac.setCaretPos(range.start + inserted.length);
        },
        onAddAttachments: (next, notice) => latestRef.current.onAddAttachments?.(next, notice),
      }),
    [ac.setCaretPos, setReading],
  );

  const { handleTriggerAttach, handleFileInputChange, handleDrop } = useComposerAttachmentCallbacks({
    isDisabled,
    canManageAttachments,
    unifiedStagedInputs,
    allowDesktopImages,
    editingLocked,
    editingQueued,
    attachments,
    onAddAttachments,
    fileInputRef,
    isReadingRef,
    mountedRef,
    attachmentVersionRef,
    attachmentAbortRef,
    setReading,
    setDragOver,
  });

  const handleRawPaste = useCallback(
    (event: Pick<globalThis.ClipboardEvent, "clipboardData" | "target" | "preventDefault" | "defaultPrevented">): boolean => {
      if (isDisabled || event.defaultPrevented) return false;
      return localPasteCoordinator.handlePaste(event);
    },
    [isDisabled, localPasteCoordinator],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLElement>) => {
      if (isDisabled || event.defaultPrevented) return;
      localPasteCoordinator.handlePaste(event);
    },
    [isDisabled, localPasteCoordinator],
  );

  const handleSelectionChanged = ac.handleSelectionChanged;
  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
    setIsComposing(true);
  }, []);
  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
    setIsComposing(false);
  }, []);
  // 取回后的消息即为普通草稿，Ctrl+Z 遵循普通编辑区撤销历史，不再自动回插队列。（LP-0470 按 6072e9be6 恢复：旧位置 queued-edit.js:756-759）
  const handleUndoAtEmptyHistory = useCallback(() => {}, []);

  const { handleProseMirrorKeyDown, handleTextareaKeyDown } = useComposerKeyboardHandlers({
    ac,
    backend,
    text,
    isDisabled,
    isComposerEmpty,
    editingQueued,
    sendShortcut,
    blockedBy,
    quoteConflictReason,
    sendDisabled,
    primaryButtonAction,
    hasInput,
    isComposingRef,
    onShortcut: localPasteCoordinator.handleShortcut,
    onNotice,
    onRecallLastQueuedMessage,
    onUndoQueuedEdit,
    onSubmit,
  });

  return {
    ...ac,
    dragOver,
    setDragOver,
    isReadingAttachments,
    stagedImageDowngradeNote,
    handleTriggerAttach,
    handleFileInputChange,
    handlePaste,
    handleRawPaste,
    pasteFromClipboardBridge: localPasteCoordinator.pasteFromClipboardBridge,
    handleDrop,
    handleTextareaKeyDown,
    handleProseMirrorKeyDown,
    handleSelectionChanged,
    handleCompositionStart,
    handleCompositionEnd,
    handleUndoAtEmptyHistory,
  };
}
