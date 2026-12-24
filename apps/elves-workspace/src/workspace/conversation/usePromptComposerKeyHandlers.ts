import { showToast } from "@elves/ui";
import {
  type Dispatch,
  type MutableRefObject,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  evaluateSlashSuppression,
  isAppleTouchShortcutPlatform,
  isTouchOnlyShortcutEnvironment,
  recordSlashSuppression,
  resolveSendShortcutAction,
} from "../../protocol/composer/composer-rules";
import { useOverlayStore } from "../../stores/overlayStore";
import { buildFlattenedAutocompleteEntries, getAutocompleteOptionId } from "./ComposerAutocompleteMenu";
import {
  type ActiveTriggerQuery,
  type EscapedMenuSuppressionEntry,
  type SlashAutocompleteItem,
  type WorkspaceFileCandidate,
  applyInlineTriggerReplacement,
  buildEscapedMenuSuppressionEntry,
  clampEnabledAutocompleteIndex,
  evaluateEscapedMenuSuppression,
  isQueuedSkillBlocked,
  readAtQuery,
  readSlashQuery,
  resolveNextEnabledAutocompleteIndex,
  setPendingSlashPromptOptimizationText,
} from "./composerAutocompleteModel";
import type { ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip } from "./conversationCoreModel";
import type { PromptEditorSelectionInfo } from "./promptComposerTypes";
import { insertProseMirrorCompactAtSlash } from "./prosemirrorPromptBridge";
import { selectAtFileMentionItem, selectSlashSkillItem } from "./usePromptComposerInputHelpers";

/**
 * 按 6072e9be6 恢复（LP-0529）：旧位置 assets/harness/features/composer/session-menu-controller.js:213-236,1065-1067。
 * 记录选中 `/command ` 后的 committed 抑制，防止原位插入命令后立即复弹。
 */
export function recordCommittedSlashSuppression(
  suppressed: unknown,
  entry: { readonly start: number; readonly prefix: string; readonly scope: string },
): unknown {
  return recordSlashSuppression(suppressed, {
    reason: "committed",
    start: entry.start,
    prefix: entry.prefix,
    scope: entry.scope,
  });
}

/**
 * 按 6072e9be6 恢复（LP-0526 C3-0109）：旧位置 assets/harness/features/composer/session-menu-controller.js:209-218。
 * 用户要求（UI-006）：输入法中的 /fai 等字母也要实时显示候选；临时组合预览不能改写 Esc/已插入命令的抑制，取消输入后仍按原状态判断。（LP-0526 按 6072e9be6 恢复）
 */
export function resolveUnsuppressedSlashQuery(
  suppressed: unknown,
  rawQuery: ActiveTriggerQuery | null,
  options: {
    readonly promptText: string;
    readonly scope: string;
    readonly boundaryOffsets?: { readonly has?: (value: number) => boolean } | null;
    readonly isComposing?: boolean;
  },
): { readonly query: ActiveTriggerQuery | null; readonly nextSuppressed: unknown } {
  const result = evaluateSlashSuppression(suppressed, rawQuery, {
    promptText: options.promptText,
    boundaryOffsets: options.boundaryOffsets ?? null,
    scope: options.scope,
  });
  const nextSuppressed = options.isComposing ? suppressed : result.nextSuppressed;
  return {
    query: result.blocked ? null : rawQuery,
    nextSuppressed,
  };
}

/** 评估当前 `/` 补全查询是否处于 Esc 或 committed 抑制态（LP-0529）。 */
export function isSlashQuerySuppressed(
  suppressed: unknown,
  query: ActiveTriggerQuery | null,
  promptText: string,
  scope: string,
): { readonly nextSuppressed: unknown; readonly blocked: boolean } {
  if (!query) return { nextSuppressed: suppressed, blocked: false };
  return evaluateSlashSuppression(suppressed, query, { promptText, scope });
}

/**
 * 按 6072e9be6 恢复（LP-0119）：旧位置 assets/harness/features/composer/session-menu-controller.js:186-198。
 * 收集行内原子芯片（Skill / @file / 行内短引用）的纯文本偏移作为 `/` 抑制边界集合，确保紧邻原子芯片或非 BMP 前缀时的 Esc 抑制精准追踪。
 */
export function collectSlashBoundaryOffsets(
  skills?: readonly SkillChip[],
  fileMentions?: readonly FileMentionChip[],
  inlineQuotes?: readonly InlineQuoteChip[],
): Set<number> {
  const offsets = new Set<number>();
  for (const list of [skills, fileMentions, inlineQuotes]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const off = (item as { readonly _offset?: number } | null)?.["_offset"];
      if (typeof off === "number" && Number.isInteger(off) && off >= 0) offsets.add(off);
    }
  }
  return offsets;
}

export interface ComposerSelectionState {
  readonly caretOffset: number;
  readonly selectionEnd: number;
  readonly empty: boolean;
  readonly minStart: number | null;
  readonly tokenOffsets: ReadonlySet<number> | null;
}

/** 无 ProseMirror 快照时仅取严格位于光标左侧（off < caretPos）的最后内联芯片偏移，避免 `/|[Chip]` 被误截断。 */
export function resolveFallbackSlashMinStart(boundaryOffsets: ReadonlySet<number> | null | undefined, caretPos: number): number {
  if (!boundaryOffsets || boundaryOffsets.size === 0) return 0;
  let maxBoundary = 0;
  for (const off of boundaryOffsets) {
    if (Number.isInteger(off) && off >= 0 && off < caretPos && off > maxBoundary) {
      maxBoundary = off;
    }
  }
  return maxBoundary;
}

/**
 * 参考 Codex App（TYyY）：统一解析当前光标处的 `/` 与 `@` 触发查询。
 * - 非折叠选区（empty === false）不触发任何菜单；
 * - 优先使用 ProseMirror `\uFFFC` 投影算出的 `minStart` 隔离芯片前文，缺省时回退到严格小于光标的 `boundaryOffsets`。
 */
export function resolveComposerTriggerSnapshot(params: {
  readonly text: string;
  readonly selection: ComposerSelectionState;
  readonly slashBlockedByQueued: boolean;
  readonly hasSlashItems: boolean;
  readonly hasWorkspaceFileLookup: boolean;
  readonly fallbackBoundaryOffsets?: ReadonlySet<number> | null;
}): {
  readonly rawSlashQuery: ActiveTriggerQuery | null;
  readonly rawAtQuery: ActiveTriggerQuery | null;
  readonly minStart: number;
  readonly boundaryOffsets: ReadonlySet<number>;
} {
  const boundaryOffsets = params.selection.tokenOffsets ?? params.fallbackBoundaryOffsets ?? new Set<number>();
  const minStart = params.selection.minStart !== null ? params.selection.minStart : resolveFallbackSlashMinStart(boundaryOffsets, params.selection.caretOffset);
  if (!params.selection.empty) {
    return { rawSlashQuery: null, rawAtQuery: null, minStart, boundaryOffsets };
  }
  const cursor = params.selection.caretOffset;
  const rawSlashQuery = !params.slashBlockedByQueued && params.hasSlashItems ? readSlashQuery(params.text, cursor, cursor, minStart) : null;
  const rawAtQuery = params.hasWorkspaceFileLookup ? readAtQuery(params.text, cursor, cursor, minStart) : null;
  return { rawSlashQuery, rawAtQuery, minStart, boundaryOffsets };
}

export type KeyEventLike = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "preventDefault"> & {
  readonly code?: string;
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly nativeEvent?: { readonly isComposing?: boolean };
  readonly repeat?: boolean;
};

export interface ExecuteSlashCommandOptions {
  readonly text: string;
  readonly onTextChange: (nextText: string) => void;
  readonly onCaretChange?: (nextCaret: number) => void;
  readonly onExecuteSlashCommand?: (item: SlashAutocompleteItem) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0247 / LP-0534）：旧位置 assets/harness/features/composer/session-menu-controller.js:1079-1115 & 10-workspace-metrics-prosemirror.case.mjs:4666。
 * 执行 `/` 内置命令（压缩 / 目标 / 提示词优化）：禁用态不触发、不改写文本；启用态仅移除当前 `/query` 并保留命令外输入，
 * 触发 `promptOptimize` 前同步写入移除 `/query` 后的剩余正文，避免 React 渲染前旧闭包残留命令文本。
 */
export function executeSlashCommandItem(
  item: SlashAutocompleteItem,
  query: ActiveTriggerQuery,
  options: ExecuteSlashCommandOptions,
): { readonly executed: boolean; readonly nextText: string; readonly nextCaret: number } {
  if (item.disabled === true) {
    return { executed: false, nextText: options.text, nextCaret: query.end };
  }
  const { nextText, nextCaret } = applyInlineTriggerReplacement(options.text, query, "");
  options.onTextChange(nextText);
  options.onCaretChange?.(nextCaret);
  if (item.id === "promptOptimize") {
    // 用户要求只移除 / 查询文本，保留其余提示词、Skill 和附件，再复用现有独立优化流程。（LP-0533 按 6072e9be6 恢复）
    setPendingSlashPromptOptimizationText(nextText);
  }
  options.onExecuteSlashCommand?.(item);
  return { executed: true, nextText, nextCaret };
}

export function handleAutocompleteMenuKey(
  event: KeyEventLike,
  params: {
    readonly activeTriggerQuery: ActiveTriggerQuery;
    readonly flatEntries: ReturnType<typeof buildFlattenedAutocompleteEntries>["flat"];
    readonly autocompleteIndex: number;
    readonly text: string;
    readonly backend: ConversationBackend;
    readonly setAutocompleteIndex: Dispatch<SetStateAction<number>>;
    readonly onSelectSlashItem: (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => void;
    readonly onSelectFileMention: (file: WorkspaceFileCandidate, query: ActiveTriggerQuery) => void;
    readonly onEscapeTrigger: (entry: EscapedMenuSuppressionEntry | null, trigger: "/" | "@") => void;
  },
): boolean {
  const { activeTriggerQuery, flatEntries, autocompleteIndex } = params;
  if (event.key === "Escape") {
    event.preventDefault();
    params.onEscapeTrigger(buildEscapedMenuSuppressionEntry(activeTriggerQuery, params.text, params.backend), activeTriggerQuery.trigger);
    return true;
  }
  if (flatEntries.length === 0) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    // 按 6072e9be6 恢复（LP-0534）：旧位置 session-menu-controller.js:954-960；上下移动仅在可用项之间循环，跳过禁用命令。
    params.setAutocompleteIndex(prev => resolveNextEnabledAutocompleteIndex(flatEntries, prev, delta));
    return true;
  }
  if (event.key === "Enter" || event.key === "Tab") {
    const chosen = flatEntries[autocompleteIndex];
    if (!chosen) return false;
    event.preventDefault();
    if (chosen.slashItem?.disabled === true) return true;
    if (chosen.slashItem) params.onSelectSlashItem(chosen.slashItem, activeTriggerQuery);
    else if (chosen.fileItem) params.onSelectFileMention(chosen.fileItem, activeTriggerQuery);
    return true;
  }
  return false;
}

// 纯锁定态：发送按钮禁用且无快捷键弹窗提示需求，按发送快捷键时直接静默阻断；
// 其余前置校验提示态（如 goal / project-required / images-loading / fast-saving / permissions-saving / pending-receipt /
// compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）
// 放行交由提交前置校验弹 notice(...) 并阻断。（LP-0081 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/composer-view-model.js:48-63）
export const SILENT_KEY_BLOCKED_STATES = new Set<string>([
  "offline",
  "read-only",
  "busy",
  "stopping",
  "delete",
  "backend-disabled",
  "message-edit",
  "queue-edit-loading",
  "thread-not-loaded",
  "claude-models",
]);

export function handleNonMenuComposerKeyDown(
  event: KeyEventLike,
  source: "prosemirror" | "textarea",
  params: {
    readonly text: string;
    readonly isComposerEmpty?: boolean;
    readonly editingQueued: boolean;
    readonly queuedEditBaseline: string | null;
    readonly sendShortcut: "enter" | "ctrl_enter";
    readonly blockedBy?: string;
    readonly quoteConflictReason?: string;
    readonly sendDisabled?: boolean;
    readonly primaryButtonAction?: "sending" | "stop" | "send";
    readonly hasInput?: boolean;
    readonly touchOnly?: boolean;
    readonly isAppleTouch?: boolean;
    readonly hasActivePopup?: boolean;
    readonly onNotice?: (message: string, isError?: boolean) => void;
    readonly onCloseAutocompleteMenus?: () => void;
    readonly onRecallLastQueuedMessage?: () => void;
    readonly onUndoQueuedEdit?: () => void;
    readonly onSubmit: (options?: { readonly sendModeOverride?: "steer" }) => void;
  },
): boolean {
  // 用户要求参考 Codex App：空输入框且无弹出菜单打开时，按上方向键快捷取回最后一条可编辑的排队消息；
  // 取回后的消息即为普通草稿，Ctrl+Z 遵循普通编辑区撤销历史，不再自动回插队列。（LP-0470 / LP-0074 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/composer-editor-bindings.js:184-201 & queued-edit.js:756-759）
  const composerEmptyNow = params.isComposerEmpty !== undefined ? params.isComposerEmpty : !params.text;
  const hasOpenPopup =
    params.hasActivePopup === true ||
    (params.hasActivePopup !== false &&
      (useOverlayStore.getState().hasOpenOverlay() ||
        (typeof document !== "undefined" && Boolean(document.querySelector?.("dialog[open], .ui-popup:not([hidden])")))));
  if (
    event.key === "ArrowUp" &&
    !event.repeat &&
    !hasOpenPopup &&
    composerEmptyNow &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    params.onRecallLastQueuedMessage
  ) {
    event.preventDefault();
    params.onRecallLastQueuedMessage();
    return true;
  }
  if (event.key === "Enter") {
    const isAndroid = typeof window !== "undefined" && Boolean((window as { ElvesAndroid?: { postMessage?: unknown } }).ElvesAndroid?.postMessage);
    const touchOnly = params.touchOnly !== undefined ? params.touchOnly : isAndroid || isTouchOnlyShortcutEnvironment();
    const isAppleTouch = params.isAppleTouch !== undefined ? params.isAppleTouch : isAppleTouchShortcutPlatform();
    const enterAction = resolveSendShortcutAction(event, {
      mode: params.sendShortcut,
      isComposing: Boolean(event.isComposing || event.nativeEvent?.isComposing),
      allowShiftEnterNewline: true,
      allowSteerShortcut: true,
      touchOnly,
      isAppleTouch,
    });
    if (enterAction === "send" || enterAction === "steer") {
      event.preventDefault();
      params.onCloseAutocompleteMenus?.();
      const hasInput = params.hasInput !== undefined ? params.hasInput : !composerEmptyNow || params.editingQueued;
      if (hasInput && params.primaryButtonAction !== "stop") {
        // 用户要求（2026-12-08）：发送按钮处于禁用态时按 state.blockedBy 与 state.quoteConflictReason 分工处理快捷键：
        // 1) 引用冲突（quotes-conflict，或 goal 态同时存在 quoteConflictReason）直接弹出提示并阻断，绝不穿透提交；
        // 2) 纯锁定态（SILENT_KEY_BLOCKED_STATES，及非队列编辑下的 empty）静默阻断；
        // 3) 其余前置校验提示态（goal / project-required / images-loading / fast-saving / permissions-saving /
        //    pending-receipt / compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）
        //    放行执行 pane.sendMessage()，由 sendSessionMessage() / submitQueuedMessageEdit() 前置校验弹 notice(...) 且不穿透后端。（LP-0131 按 6072e9be6 恢复）
        const isSendDisabled = params.sendDisabled !== undefined ? params.sendDisabled : Boolean(params.blockedBy);
        if (isSendDisabled) {
          const blocked = params.blockedBy || "";
          if (blocked === "quotes-conflict" || (blocked === "goal" && Boolean(params.quoteConflictReason))) {
            if (params.quoteConflictReason) {
              if (params.onNotice) params.onNotice(params.quoteConflictReason, true);
              else showToast(params.quoteConflictReason, { variant: "error" });
            }
            return true;
          }
          if (SILENT_KEY_BLOCKED_STATES.has(blocked) || (blocked === "empty" && !params.editingQueued)) {
            return true;
          }
        }
        params.onSubmit(enterAction === "steer" ? { sendModeOverride: "steer" } : undefined);
      }
      return true;
    }
    if (enterAction === "ignore" && !event.isComposing && event.keyCode !== 229) {
      // 长按防重（event.repeat）：拦截连发且阻止插入空行；真正 IME 组合态保持返回 false 交由输入法。（LP-0131 按 6072e9be6 恢复）
      event.preventDefault();
      return true;
    }
  }
  return false;
}

/** 补全查询与抑制状态子 Hook（保持 usePromptComposerHandlers 短小清晰，满足 <= 300 行函数门禁）。 */
export function useComposerAutocomplete(params: {
  readonly paneId?: string;
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly isDisabled: boolean;
  readonly isPromptDisabled?: boolean;
  readonly editingQueued?: boolean;
  readonly isComposing?: boolean;
  readonly pmHostRef?: RefObject<HTMLDivElement | null>;
  readonly scheduledAtMs?: number | null;
  readonly canScheduledCompact?: boolean;
  readonly skills?: readonly SkillChip[];
  readonly fileMentions?: readonly FileMentionChip[];
  readonly inlineQuotes?: readonly InlineQuoteChip[];
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly workspaceFiles: readonly WorkspaceFileCandidate[];
  readonly onSearchWorkspaceFiles?: (query: string) => void;
  readonly onTextChange: (nextText: string) => void;
  readonly onExecuteSlashCommand?: (item: SlashAutocompleteItem) => void;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}) {
  const reactUid = useId();
  const autocompleteMenuId = useMemo(() => `composer-autocomplete-${(params.paneId || reactUid).replace(/[^A-Za-z0-9_-]/g, "_")}`, [params.paneId, reactUid]);
  const slashScope = `${params.paneId ?? ""}:${params.backend}`;
  const [selectionState, setSelectionState] = useState<ComposerSelectionState>(() => ({
    caretOffset: params.text.length,
    selectionEnd: params.text.length,
    empty: true,
    minStart: null,
    tokenOffsets: null,
  }));
  const caretPos = selectionState.caretOffset;
  const setCaretPos = useCallback((pos: number) => {
    setSelectionState({
      caretOffset: pos,
      selectionEnd: pos,
      empty: true,
      minStart: null,
      tokenOffsets: null,
    });
  }, []);
  const handleSelectionChanged = useCallback((info: PromptEditorSelectionInfo) => {
    setSelectionState({
      caretOffset: info.caretOffset,
      selectionEnd: typeof info.selectionEnd === "number" ? info.selectionEnd : info.caretOffset,
      empty: info.empty !== false,
      minStart: typeof info.minStart === "number" && Number.isFinite(info.minStart) ? info.minStart : null,
      tokenOffsets: info.tokenOffsets ?? null,
    });
  }, []);
  const [autocompleteIndex, setAutocompleteIndex] = useState(0);
  const [suppressedSlash, setSuppressedSlash] = useState<unknown>(null);
  const [escapedAt, setEscapedAt] = useState<EscapedMenuSuppressionEntry | null>(null);

  const resetSlashSuppression = useCallback(() => {
    setSuppressedSlash(null);
    setAutocompleteIndex(0);
  }, []);

  // 按 6072e9be6 恢复（LP-0107）：应用提示词优化或二次点击恢复原文后清除旧 Esc 斜杠抑制，使光标聚焦到末尾时重新可触发斜杠菜单。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOptApplied = (rawEvent: Event) => {
      const detail = (rawEvent as CustomEvent<{ readonly text?: string }>).detail;
      resetSlashSuppression();
      if (typeof detail?.text === "string") {
        setCaretPos(detail.text.length);
      }
    };
    window.addEventListener("elves:prompt-optimization-applied", onOptApplied);
    return () => {
      window.removeEventListener("elves:prompt-optimization-applied", onOptApplied);
    };
  }, [resetSlashSuppression]);

  const setEscapedSlash = useCallback(
    (entry: EscapedMenuSuppressionEntry | null) => {
      if (!entry) {
        setSuppressedSlash(null);
        return;
      }
      setSuppressedSlash((prev: unknown) => recordSlashSuppression(prev, { ...entry, scope: slashScope }));
    },
    [slashScope],
  );

  const slashBlockedByQueued = isQueuedSkillBlocked({ editingQueued: params.editingQueued });
  const hasWorkspaceFileSearch = Boolean(params.onSearchWorkspaceFiles);
  const onSearchWorkspaceFilesRef = useRef(params.onSearchWorkspaceFiles);
  onSearchWorkspaceFilesRef.current = params.onSearchWorkspaceFiles;
  const fallbackBoundaryOffsets = useMemo(
    () => collectSlashBoundaryOffsets(params.skills, params.fileMentions, params.inlineQuotes),
    [params.fileMentions, params.inlineQuotes, params.skills],
  );
  // 参考 Codex App（TYyY）：统一透传原子节点边界 minStart 与选区折叠态，避免「前文+芯片+/」被误拦及非折叠选区误弹菜单。
  const triggerSnapshot = useMemo(
    () =>
      resolveComposerTriggerSnapshot({
        text: params.text,
        selection: selectionState,
        slashBlockedByQueued,
        hasSlashItems: params.slashItems.length > 0,
        hasWorkspaceFileLookup: params.workspaceFiles.length > 0 || hasWorkspaceFileSearch,
        fallbackBoundaryOffsets,
      }),
    [
      fallbackBoundaryOffsets,
      hasWorkspaceFileSearch,
      params.slashItems.length,
      params.text,
      selectionState,
      slashBlockedByQueued,
      params.workspaceFiles.length,
    ],
  );
  const { rawSlashQuery, rawAtQuery, boundaryOffsets } = triggerSnapshot;
  const slashResolution = useMemo(
    () =>
      resolveUnsuppressedSlashQuery(suppressedSlash, rawSlashQuery, {
        promptText: params.text,
        scope: slashScope,
        boundaryOffsets,
        isComposing: params.isComposing === true,
      }),
    [boundaryOffsets, params.isComposing, params.text, rawSlashQuery, slashScope, suppressedSlash],
  );
  useEffect(() => {
    // 仅在非 IME 组合态回写评估后的抑制状态，避免临时组合预览覆盖既有 Esc / committed 抑制。
    if (!params.isComposing && slashResolution.nextSuppressed !== suppressedSlash) {
      setSuppressedSlash(slashResolution.nextSuppressed);
    }
  }, [params.isComposing, slashResolution.nextSuppressed, suppressedSlash]);
  const autocompleteDisabled = params.isPromptDisabled ?? params.isDisabled;
  const activeTriggerQuery = useMemo<ActiveTriggerQuery | null>(() => {
    if (autocompleteDisabled) return null;
    if (slashResolution.query) return slashResolution.query;
    if (rawAtQuery && !evaluateEscapedMenuSuppression(escapedAt, "@", rawAtQuery, params.text, params.backend).blocked) return rawAtQuery;
    return null;
  }, [autocompleteDisabled, escapedAt, params.backend, params.text, rawAtQuery, slashResolution.query]);

  const autocompleteEntries = useMemo(
    () => buildFlattenedAutocompleteEntries(activeTriggerQuery, params.slashItems, params.workspaceFiles, params.skills),
    [activeTriggerQuery, params.skills, params.slashItems, params.workspaceFiles],
  );
  useEffect(() => {
    if (!activeTriggerQuery || autocompleteEntries.flat.length === 0) return;
    const clamped = clampEnabledAutocompleteIndex(autocompleteEntries.flat, autocompleteIndex);
    if (clamped !== autocompleteIndex) setAutocompleteIndex(clamped);
  }, [activeTriggerQuery, autocompleteEntries.flat, autocompleteIndex]);
  const activeAutocompleteOptionId = useMemo(() => {
    if (!activeTriggerQuery || autocompleteEntries.flat.length === 0) return null;
    const entry = autocompleteEntries.flat[Math.max(0, Math.min(autocompleteIndex, autocompleteEntries.flat.length - 1))];
    return entry ? getAutocompleteOptionId(autocompleteMenuId, entry.id) : null;
  }, [activeTriggerQuery, autocompleteEntries.flat, autocompleteIndex, autocompleteMenuId]);

  const activeAtQuerySegment = activeTriggerQuery?.trigger === "@" ? `${activeTriggerQuery.start}:${activeTriggerQuery.query}` : null;
  const activeAtQueryValue = activeTriggerQuery?.trigger === "@" ? activeTriggerQuery.query : null;
  // 按 6072e9be6 恢复（LP-0530）：旧位置 assets/harness/features/composer/session-menu-controller.js:1645-1652；
  // 仅当 @ 查询起止或词条变化时经 ref 触发远端检索，避免回调函数引用变化引起 setState 重渲染循环（React #185）。
  useEffect(() => {
    if (activeAtQuerySegment !== null && activeAtQueryValue !== null) {
      onSearchWorkspaceFilesRef.current?.(activeAtQueryValue);
    }
  }, [activeAtQuerySegment, activeAtQueryValue]);

  const handleSelectSlashItem = useCallback(
    (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => {
      if (item.disabled === true) return;
      if (item.kind === "command") {
        const isScheduled = typeof params.scheduledAtMs === "number" && Number.isFinite(params.scheduledAtMs) && params.scheduledAtMs > 0;
        // 用户要求（2026-12-23）：已选定时发送时 `/compact` 不立即发压缩请求，而是在单条 ProseMirror 事务内删除 `/compact` 并切换行内「压缩」标签。
        if (item.id === "compact" && isScheduled && params.canScheduledCompact !== false) {
          const pmResult = insertProseMirrorCompactAtSlash(params.pmHostRef?.current ?? null, {
            queryStart: query.start,
            queryEnd: query.end,
          });
          if (pmResult.toggled) {
            if (typeof pmResult.plainCaretOffset === "number") setCaretPos(pmResult.plainCaretOffset);
            return;
          }
        }
        executeSlashCommandItem(item, query, {
          text: params.text,
          onTextChange: params.onTextChange,
          onCaretChange: setCaretPos,
          onExecuteSlashCommand: params.onExecuteSlashCommand,
        });
        return;
      }
      selectSlashSkillItem(item, query, {
        backend: params.backend,
        text: params.text,
        slashScope,
        pmHost: params.pmHostRef?.current ?? null,
        existingSkills: params.skills,
        onTextChange: params.onTextChange,
        onCaretChange: setCaretPos,
        onRecordCommittedSlash: entry => {
          // 按 6072e9be6 恢复（LP-0529）：原位插入 `/command ` 后记录 committed 抑制防复弹。
          setSuppressedSlash((prev: unknown) => recordCommittedSlashSuppression(prev, entry));
        },
        onSelectSkillItem: params.onSelectSkillItem,
        onNotice: params.onNotice,
      });
    },
    [
      params.backend,
      params.canScheduledCompact,
      params.onExecuteSlashCommand,
      params.onNotice,
      params.onSelectSkillItem,
      params.onTextChange,
      params.pmHostRef,
      params.scheduledAtMs,
      params.skills,
      params.text,
      slashScope,
    ],
  );

  const handleSelectFileMention = useCallback(
    (file: WorkspaceFileCandidate, query: ActiveTriggerQuery) => {
      selectAtFileMentionItem(file, query, {
        text: params.text,
        pmHost: params.pmHostRef?.current ?? null,
        existingFileMentions: params.fileMentions,
        onTextChange: params.onTextChange,
        onCaretChange: setCaretPos,
        onSelectFileMentionItem: params.onSelectFileMentionItem,
        onNotice: params.onNotice,
      });
    },
    [params.fileMentions, params.onNotice, params.onSelectFileMentionItem, params.onTextChange, params.pmHostRef, params.text],
  );

  return {
    caretPos,
    setCaretPos,
    handleSelectionChanged,
    autocompleteMenuId,
    activeAutocompleteOptionId,
    autocompleteIndex,
    setAutocompleteIndex,
    activeTriggerQuery,
    autocompleteEntries,
    setEscapedSlash,
    setEscapedAt,
    handleSelectSlashItem,
    handleSelectFileMention,
    resetSlashSuppression,
  };
}

/** 封装 ProseMirror 与 Textarea 共享键盘交互（组合态、补全菜单、快捷取回与发送阻断）。 */
export function useComposerKeyboardHandlers(params: {
  readonly ac: ReturnType<typeof useComposerAutocomplete>;
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly isDisabled: boolean;
  readonly isComposerEmpty?: boolean;
  readonly editingQueued: boolean;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly blockedBy?: string;
  readonly quoteConflictReason?: string;
  readonly sendDisabled?: boolean;
  readonly primaryButtonAction?: "sending" | "stop" | "send";
  readonly hasInput?: boolean;
  readonly isComposingRef: MutableRefObject<boolean>;
  readonly onShortcut: (event: Pick<KeyboardEvent, "ctrlKey" | "altKey" | "shiftKey" | "key" | "repeat"> & { readonly metaKey?: boolean }) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onRecallLastQueuedMessage?: () => void;
  readonly onUndoQueuedEdit?: () => void;
  readonly onSubmit: (options?: { readonly sendModeOverride?: "steer" }) => void;
}) {
  const {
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
    onShortcut,
    onNotice,
    onRecallLastQueuedMessage,
    onUndoQueuedEdit,
    onSubmit,
  } = params;

  const handleSharedKeyDown = useCallback(
    (event: KeyEventLike, source: "prosemirror" | "textarea"): boolean => {
      const composing = Boolean(isComposingRef.current || event.isComposing || event.nativeEvent?.isComposing);
      if (composing) return false;
      if (isDisabled) {
        if (event.key !== "Enter") return false;
        return handleNonMenuComposerKeyDown(event, source, {
          text,
          isComposerEmpty,
          editingQueued,
          queuedEditBaseline: null,
          sendShortcut,
          blockedBy: blockedBy || "offline",
          quoteConflictReason,
          sendDisabled: true,
          primaryButtonAction,
          hasInput,
          onNotice,
          onSubmit,
        });
      }
      onShortcut({
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        key: event.key,
        repeat: Boolean(event.repeat),
      });
      if (ac.activeTriggerQuery) {
        const handled = handleAutocompleteMenuKey(event, {
          activeTriggerQuery: ac.activeTriggerQuery,
          flatEntries: ac.autocompleteEntries.flat,
          autocompleteIndex: ac.autocompleteIndex,
          text,
          backend,
          setAutocompleteIndex: ac.setAutocompleteIndex,
          onSelectSlashItem: ac.handleSelectSlashItem,
          onSelectFileMention: ac.handleSelectFileMention,
          onEscapeTrigger: (entry, trigger) => (trigger === "/" ? ac.setEscapedSlash(entry) : ac.setEscapedAt(entry)),
        });
        if (handled) return true;
      }
      return handleNonMenuComposerKeyDown(event, source, {
        text,
        isComposerEmpty,
        editingQueued,
        queuedEditBaseline: null,
        sendShortcut,
        blockedBy,
        quoteConflictReason,
        sendDisabled,
        primaryButtonAction,
        hasInput,
        onNotice,
        onRecallLastQueuedMessage,
        onUndoQueuedEdit,
        onSubmit,
      });
    },
    [
      ac,
      backend,
      blockedBy,
      editingQueued,
      hasInput,
      isComposerEmpty,
      isComposingRef,
      isDisabled,
      onNotice,
      onRecallLastQueuedMessage,
      onShortcut,
      onSubmit,
      onUndoQueuedEdit,
      primaryButtonAction,
      quoteConflictReason,
      sendDisabled,
      sendShortcut,
      text,
    ],
  );

  const handleProseMirrorKeyDown = useCallback((event: KeyboardEvent) => handleSharedKeyDown(event, "prosemirror"), [handleSharedKeyDown]);
  const handleTextareaKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      handleSharedKeyDown(event, "textarea");
    },
    [handleSharedKeyDown],
  );

  return { handleProseMirrorKeyDown, handleTextareaKeyDown };
}
