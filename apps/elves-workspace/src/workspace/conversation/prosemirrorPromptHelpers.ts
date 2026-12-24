import type { ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip } from "./conversationModel";
import type { PromptEditorDocSnapshot } from "./PromptComposer";

export {
  type FileMentionInsertAvailability,
  type FileMentionInsertInput,
  type FileMentionInsertOptions,
  type FileMentionInsertResult,
  MAX_FILE_MENTIONS,
  type PromptFileMentionHostContext,
  attachProseMirrorContextMenuHooks,
  detachProseMirrorContextMenuHooks,
  formatFileMentionLimitError,
  isFileMentionInsertAvailable,
  prepareFileMentionInsertPayload,
} from "./prosemirrorPromptExtra";

export interface ProseMirrorExtractedSkill {
  readonly name: string;
  readonly path: string;
  readonly displayName?: string;
  readonly backend?: string;
  readonly unresolved?: boolean;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface ProseMirrorExtractedFileMention {
  readonly path: string;
  readonly isDir?: boolean;
  readonly isAbsolute?: boolean;
  readonly unresolved?: boolean;
  readonly projectId?: string;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface ProseMirrorExtractedInlineQuote {
  readonly id: string;
  readonly kind?: "message" | "code";
  readonly text: string;
  readonly role?: string;
  readonly sourceMessageId?: string;
  readonly sourceThreadId?: string;
  readonly language?: string;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface ProseMirrorExtractedState {
  readonly text: string;
  readonly skills: readonly ProseMirrorExtractedSkill[];
  readonly fileMentions: readonly ProseMirrorExtractedFileMention[];
  readonly inlineQuotes: readonly ProseMirrorExtractedInlineQuote[];
  readonly hasGoal: boolean;
  readonly scheduledAtMs: number | null;
  readonly hasCompact?: boolean;
}

export interface ProseMirrorSerializedClipboardRange {
  readonly plain: string;
  readonly html: string | null;
  readonly plainOnly: boolean;
}

export interface ProseMirrorTransactionLike {
  readonly doc?: unknown;
  readonly mapping?: { readonly map: (pos: number, assoc?: number) => number };
  replaceRange?: (from: number, to: number, slice: unknown) => ProseMirrorTransactionLike;
  setSelection: (selection: unknown) => ProseMirrorTransactionLike;
  setMeta: (key: string, value: unknown) => ProseMirrorTransactionLike;
  scrollIntoView?: () => ProseMirrorTransactionLike;
}

export interface ProseMirrorEditorViewLike {
  readonly state: {
    readonly doc: unknown;
    readonly selection: {
      readonly from: number;
      readonly to: number;
      readonly empty: boolean;
      readonly constructor?: { readonly create?: (doc: unknown, from: number, to?: number) => unknown };
    };
    readonly tr?: ProseMirrorTransactionLike;
  };
  readonly isDestroyed: boolean;
  readonly composing?: boolean;
  readonly hasFocus?: () => boolean;
  readonly dispatch?: (tr: unknown) => void;
  readonly focus: () => void;
  readonly destroy: () => void;
}

export interface ProseMirrorPromptController {
  readonly view: ProseMirrorEditorViewLike;
  readonly isComposing?: () => boolean;
  readonly getDisabled: () => boolean;
  readonly setDisabled: (next: boolean) => void;
  readonly syncEditable: () => void;
  readonly resetState: (doc?: unknown, options?: { silent?: boolean }) => void;
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly closeHistoryGroup: () => void;
  readonly destroy: () => void;
}

export interface ProseMirrorPromptHooks {
  readonly isReadOnly?: () => boolean;
  readonly allowSkills?: () => boolean;
  readonly allowedSkillBackend?: () => string;
  readonly allowGoal?: () => boolean;
  readonly allowScheduled?: () => boolean;
  readonly allowCompact?: () => boolean;
  readonly allowAbsoluteFileMentions?: () => boolean;
  readonly resolveProjectName?: (projectId: string) => string;
  readonly getCurrentProjectId?: () => string;
  readonly onDocChanged?: (info: {
    readonly doc: unknown;
    readonly state: unknown;
    readonly extracted: ProseMirrorExtractedState;
    readonly isHistoryStep: boolean;
    readonly inputType: string;
    readonly composing: boolean;
    readonly syncSource: string;
  }) => void;
  readonly onSelectionChanged?: (info: { readonly state: unknown; readonly composing: boolean }) => void;
  readonly onKeydown?: (view: ProseMirrorEditorViewLike, event: KeyboardEvent) => boolean | undefined;
  readonly resolveEnterAction?: (event: KeyboardEvent) => "send" | "steer" | "newline" | "ignore" | "none";
  readonly onPaste?: (view: ProseMirrorEditorViewLike, event: ClipboardEvent) => boolean | undefined;
  readonly onDrop?: (view: ProseMirrorEditorViewLike, event: DragEvent) => boolean | undefined;
  readonly onUndoAtEmptyHistory?: () => void;
  readonly onCompositionStart?: () => void;
  readonly onCompositionEnd?: (event: CompositionEvent) => void;
}

export interface ProseMirrorSlashSnapshotLike {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  readonly collapsed: boolean;
  readonly minStart: number;
  readonly tokenOffsets?: ReadonlySet<number> | null;
  readonly pmFrom?: number;
  readonly pmTo?: number;
}

export interface ProseMirrorPromptModule {
  readonly mountProseMirrorPrompt: (prompt: HTMLElement, hooks?: ProseMirrorPromptHooks) => ProseMirrorPromptController;
  readonly buildDocFromParts: (
    text?: string,
    skills?: ReadonlyArray<unknown>,
    goalMode?: boolean,
    scheduledAt?: number | null,
    fileMentions?: ReadonlyArray<unknown>,
    inlineQuotes?: ReadonlyArray<unknown>,
    compactMode?: boolean,
    options?: { readonly allowAbsoluteFileMentions?: boolean },
  ) => unknown;
  readonly extractStateFromDoc: (doc: unknown, options?: { readonly allowAbsoluteFileMentions?: boolean }) => ProseMirrorExtractedState;
  readonly docToPlainText?: (doc: unknown) => string;
  readonly pmPosToPlainOffset?: (doc: unknown, targetPos: number) => number;
  readonly readPmSlashSnapshot?: (state: unknown, view?: unknown) => ProseMirrorSlashSnapshotLike;
  readonly insertPmSkillAtSlash: (
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
    skill: unknown,
  ) => { appendedSpace: boolean; caretPos: number } | null;
  readonly insertPmCompactAtSlash?: (
    prompt: HTMLElement,
    range: { pmFrom?: number; pmTo?: number; queryStart?: number; queryEnd?: number },
  ) => { active: boolean; caretPos: number } | null;
  readonly insertPmFileMentionAtCaret: (prompt: HTMLElement, fileMention: unknown) => unknown;
  readonly insertPmFileMentionAtRange?: (
    prompt: HTMLElement,
    range: { readonly pmFrom?: number; readonly pmTo?: number; readonly queryStart?: number; readonly queryEnd?: number },
    fileMention: unknown,
  ) => {
    readonly appendedSpace?: boolean;
    readonly caretPos?: number;
    readonly limitReached?: boolean;
    readonly path?: string;
    readonly isDir?: boolean;
  } | null;
  readonly insertPmInlineQuoteAtCaret: (prompt: HTMLElement, rawQuote: unknown) => unknown;
  readonly removePmInlineQuoteById: (prompt: HTMLElement, quoteId: string) => boolean;
  readonly plainOffsetToPmPos?: (doc: unknown, targetOffset: number, afterTokens?: boolean) => number;
  readonly clampInlinePos?: (doc: unknown, pos: number, bias?: number) => number;
  readonly syncDomSelectionToView?: (view: ProseMirrorEditorViewLike, prompt: HTMLElement) => void;
  readonly resolvePmDocRange?: (
    prompt: HTMLElement,
    rangeOverride?: unknown,
    options?: { readonly requireNonCollapsed?: boolean },
  ) => { readonly from: number; readonly to: number } | null;
  readonly serializePmRangeForClipboard?: (
    doc: unknown,
    from: number,
    to: number,
    options?: { readonly includePlainOnly?: boolean },
  ) => ProseMirrorSerializedClipboardRange | null;
  readonly buildPlainTextSlice?: (text: string) => unknown;
  readonly pastePmInlineMentions?: (
    prompt: HTMLElement,
    parsedInline: unknown,
    knownById: Map<string, unknown>,
    options?: {
      readonly rangeOverride?: unknown;
      readonly backend?: string;
      readonly allowGoal?: boolean;
      readonly allowScheduled?: boolean;
      readonly allowCompact?: boolean;
      readonly hasTopQuotes?: boolean;
    },
  ) => {
    readonly handled?: boolean;
    readonly skippedOnly?: boolean;
    readonly duplicateCount?: number;
    readonly overflowed?: boolean;
    readonly skillOverflowed?: boolean;
    readonly fileOverflowed?: boolean;
    readonly quoteOverflowed?: boolean;
    readonly insertedGoal?: boolean;
    readonly insertedScheduled?: boolean;
    readonly goalRejectedReason?: string;
    readonly scheduledRejectedReason?: string;
  } | null;
  readonly pastePmCodexSkills?: (
    prompt: HTMLElement,
    parsedSkills: unknown,
    knownById: Map<string, unknown>,
    options?: { readonly rangeOverride?: unknown },
  ) => {
    readonly handled?: boolean;
    readonly skippedOnly?: boolean;
    readonly duplicateCount?: number;
    readonly overflowed?: boolean;
  } | null;
}

export type ProseMirrorPromptModuleLoader = () => Promise<ProseMirrorPromptModule>;

export interface ProseMirrorPromptBridgeOptions {
  /** 可选直接注入宿主已加载的 prosemirror-prompt 模块，零异步延迟挂载且共享单一 promptSchema/promptViews */
  readonly promptModule?: ProseMirrorPromptModule;
  /** 可选自定义模块异步加载器（缺省经外部 ESM 动态加载 DEFAULT_PROSEMIRROR_PROMPT_MODULE_URL） */
  readonly loadPromptModule?: ProseMirrorPromptModuleLoader;
  /** 外部 ESM 运行时路径，默认 "/features/composer/prosemirror-prompt.js" */
  readonly moduleUrl?: string;
  /** 动态读取发送快捷键偏好（默认按 mountOptions.sendShortcut 或 "ctrl_enter"） */
  readonly getSendShortcut?: () => "enter" | "ctrl_enter";
  /** 可选项目名解析器，供同名文件芯片显示父目录/项目名消歧 */
  readonly resolveProjectName?: (projectId: string) => string;
  /** 可选当前项目 ID 解析器 */
  readonly getCurrentProjectId?: () => string;
  /** 可选透传键盘/选区/输入法/粘贴/拖放/空撤销钩子 */
  readonly onKeydown?: ProseMirrorPromptHooks["onKeydown"];
  readonly onSelectionChanged?: ProseMirrorPromptHooks["onSelectionChanged"];
  readonly onCompositionStart?: ProseMirrorPromptHooks["onCompositionStart"];
  readonly onCompositionEnd?: ProseMirrorPromptHooks["onCompositionEnd"];
  readonly onPaste?: ProseMirrorPromptHooks["onPaste"];
  readonly onDrop?: ProseMirrorPromptHooks["onDrop"];
  readonly onUndoAtEmptyHistory?: ProseMirrorPromptHooks["onUndoAtEmptyHistory"];
  /** 异步按需加载外部模块失败时的可选回调 */
  readonly onLoadError?: (error: unknown) => void;
}

export interface PromptInputMetaRecord {
  readonly inputType: string;
  readonly isHistoryStep: boolean;
  readonly syncSource: string;
  readonly caretAtEnd: boolean;
  readonly heightSyncedText?: string;
}

export interface MountedProseMirrorRuntime {
  readonly element: HTMLElement;
  readonly getModule: () => ProseMirrorPromptModule | null;
  readonly getController: () => ProseMirrorPromptController | null;
  readonly isDestroyed: () => boolean;
}

export function isProseMirrorPromptModule(candidate: unknown): candidate is ProseMirrorPromptModule {
  if (!candidate || typeof candidate !== "object") return false;
  const mod = candidate as Partial<ProseMirrorPromptModule>;
  return typeof mod.mountProseMirrorPrompt === "function" && typeof mod.buildDocFromParts === "function" && typeof mod.extractStateFromDoc === "function";
}

function normalizeBackendTag(value: unknown): ConversationBackend | "" {
  return value === "codex" || value === "claude" || value === "antigravity" ? value : "";
}

export function normalizeExtractedSnapshot(extracted: ProseMirrorExtractedState): PromptEditorDocSnapshot {
  const skills: SkillChip[] = (Array.isArray(extracted.skills) ? extracted.skills : []).map(item => ({
    name: String(item.name || ""),
    path: String(item.path || ""),
    ...(item.displayName ? { displayName: String(item.displayName) } : {}),
    ...(normalizeBackendTag(item.backend) ? { backend: normalizeBackendTag(item.backend) } : {}),
    ...(item.unresolved === true || !item.path ? { unresolved: true } : {}),
    ...(Number.isFinite(item._offset) ? { _offset: item._offset } : {}),
    ...(Number.isFinite(item._order) ? { _order: item._order } : {}),
  }));

  const fileMentions: FileMentionChip[] = (Array.isArray(extracted.fileMentions) ? extracted.fileMentions : []).map(item => ({
    path: String(item.path || ""),
    ...(item.isDir === true ? { isDir: true } : {}),
    ...(item.isAbsolute === true ? { isAbsolute: true } : {}),
    ...(item.unresolved === true ? { unresolved: true } : {}),
    ...(item.projectId ? { projectId: String(item.projectId) } : {}),
    ...(Number.isFinite(item._offset) ? { _offset: item._offset } : {}),
    ...(Number.isFinite(item._order) ? { _order: item._order } : {}),
  }));

  const inlineQuotes: InlineQuoteChip[] = (Array.isArray(extracted.inlineQuotes) ? extracted.inlineQuotes : []).map(item => ({
    id: String(item.id || ""),
    kind: item.kind === "code" ? "code" : "message",
    text: String(item.text || ""),
    ...(item.role ? { role: String(item.role) } : {}),
    ...(item.sourceMessageId ? { sourceMessageId: String(item.sourceMessageId) } : {}),
    ...(item.sourceThreadId ? { sourceThreadId: String(item.sourceThreadId) } : {}),
    ...(item.language ? { language: String(item.language) } : {}),
    ...(Number.isFinite(item._offset) ? { _offset: item._offset } : {}),
    ...(Number.isFinite(item._order) ? { _order: item._order } : {}),
  }));

  const scheduledAtMs =
    typeof extracted.scheduledAtMs === "number" && Number.isFinite(extracted.scheduledAtMs) && extracted.scheduledAtMs > 0 ? extracted.scheduledAtMs : null;
  return {
    text: String(extracted.text ?? ""),
    skills,
    fileMentions,
    inlineQuotes,
    hasGoal: extracted.hasGoal === true,
    scheduledAtMs,
    hasCompact: Boolean(scheduledAtMs !== null && extracted.hasCompact === true),
  };
}

export function resolveEnterBehavior(event: KeyboardEvent, shortcut: "enter" | "ctrl_enter"): "send" | "newline" | "ignore" {
  if (event.key !== "Enter") return "ignore";
  if (event.altKey) return "ignore";
  if (shortcut === "enter") {
    if (!event.shiftKey && !event.ctrlKey && !event.metaKey) {
      return "send";
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey) {
      return "ignore";
    }
    return "newline";
  }
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey) {
    return "send";
  }
  if (event.ctrlKey || event.metaKey) {
    return "ignore";
  }
  return "newline";
}

export function resolveBridgeOptions(
  first?: ProseMirrorPromptModule | ProseMirrorPromptModuleLoader | ProseMirrorPromptBridgeOptions,
  extraOptions?: Omit<ProseMirrorPromptBridgeOptions, "promptModule" | "loadPromptModule">,
): ProseMirrorPromptBridgeOptions {
  if (typeof first === "function") {
    return { ...(extraOptions ?? {}), loadPromptModule: first };
  }
  if (isProseMirrorPromptModule(first)) {
    return { ...(extraOptions ?? {}), promptModule: first };
  }
  return first ?? {};
}

/** 从 ProseMirror state 估算纯文本选区范围（from/to），供打开定时弹窗等场景失焦前快照原编辑位置。 */
export function computePlainSelectionRangeFromPmState(
  state: unknown,
  fallbackLength: number,
): { readonly start: number; readonly end: number; readonly empty: boolean } {
  const pmState = state as {
    readonly doc?: {
      readonly content?: { readonly size?: number };
      readonly textBetween?: (from: number, to: number, blockSeparator?: string, leafText?: string | ((node: unknown) => string)) => string;
    };
    readonly selection?: { readonly from?: number; readonly to?: number; readonly empty?: boolean };
  } | null;
  const from = pmState?.selection?.from;
  const to = pmState?.selection?.to;
  const empty = pmState?.selection?.empty !== false && from === to;
  if (typeof from === "number" && typeof to === "number" && pmState?.doc && typeof pmState.doc.textBetween === "function") {
    const docSize = typeof pmState.doc.content?.size === "number" ? pmState.doc.content.size : Math.max(from, to);
    const clampedFrom = Math.max(0, Math.min(from, docSize));
    const clampedTo = Math.max(clampedFrom, Math.min(to, docSize));
    // prosemirror-model 对 leafText 做真值判断，传 "" 会回退到 spec.leafText（如 "Browser"），
    // 使 [Browser] /| 后方有文字时光标偏移多算芯片显示名长度并导致 / 菜单失配；必须传函数 () => ""。
    const emptyLeafText = () => "";
    const start = pmState.doc.textBetween(0, clampedFrom, "\n", emptyLeafText).length;
    const end = clampedTo === clampedFrom ? start : pmState.doc.textBetween(0, clampedTo, "\n", emptyLeafText).length;
    return { start, end, empty };
  }
  return { start: fallbackLength, end: fallbackLength, empty };
}

/** 从 ProseMirror state 估算纯文本光标偏移量，供 `/` 与 `@` 实时补全查询与 textarea 保持一致行为。 */
export function computePlainCaretOffsetFromPmState(state: unknown, fallbackLength: number): { readonly caretOffset: number; readonly empty: boolean } {
  const range = computePlainSelectionRangeFromPmState(state, fallbackLength);
  return { caretOffset: range.start, empty: range.empty };
}

export interface PromptSelectionSnapshot {
  readonly caretOffset: number;
  readonly selectionEnd: number;
  readonly empty: boolean;
  readonly minStart?: number;
  readonly tokenOffsets?: ReadonlySet<number> | null;
}

/**
 * 参考 Codex App（TYyY）：优先复用 prosemirror-prompt.js::readPmSlashSnapshot 通过 `\uFFFC` 投影
 * 计算原子节点之后的 `minStart` 与 `tokenOffsets` 及 DOM 选区折叠态，防止跨标签误拦 `/`、`@` 或非折叠选区误触发。
 */
export function computePromptSelectionSnapshotFromPmState(
  pmModule: Pick<ProseMirrorPromptModule, "readPmSlashSnapshot"> | null | undefined,
  state: unknown,
  view: unknown,
  fallbackLength: number,
): PromptSelectionSnapshot {
  const pmState = state as {
    readonly doc?: unknown;
    readonly selection?: { readonly $from?: { readonly parent?: unknown } };
  } | null;
  if (typeof pmModule?.readPmSlashSnapshot === "function" && pmState?.doc && pmState?.selection?.$from?.parent) {
    const snap = pmModule.readPmSlashSnapshot(state, view);
    return {
      caretOffset: snap.selectionStart,
      selectionEnd: snap.selectionEnd,
      empty: snap.collapsed !== false && snap.selectionStart === snap.selectionEnd,
      minStart: snap.minStart,
      // 显式区分“已通过 live doc 计算且当前无原子节点(空 Set)”与“未接入 readPmSlashSnapshot(null)”。
      tokenOffsets: snap.tokenOffsets ?? new Set<number>(),
    };
  }
  const range = computePlainSelectionRangeFromPmState(state, fallbackLength);
  return { caretOffset: range.start, selectionEnd: range.end, empty: range.empty };
}

/**
 * 参考 Codex App（range: { from, to }）：当实时 ProseMirror 选区折叠且区间长度精确匹配无换行、无原子节点的纯文本查询时，
 * 补充 `pmFrom`/`pmTo` 供单事务替换，避免 plainOffsetToPmPos(..., true) 在 `/|[Chip]` 处右跳误删右侧芯片。
 * 保留原 queryStart/queryEnd 供兼容与测试桩复用。
 */
export function resolveExactLivePmQueryRange<
  TRange extends { readonly pmFrom?: number; readonly pmTo?: number; readonly queryStart?: number; readonly queryEnd?: number },
>(state: unknown, range: TRange): TRange {
  if (Number.isInteger(range.pmFrom) && Number.isInteger(range.pmTo)) return range;
  const pmState = state as {
    readonly doc?: {
      readonly content?: { readonly size?: number };
      readonly textBetween?: (from: number, to: number, blockSeparator?: string, leafText?: string | ((node: unknown) => string)) => string;
    };
    readonly selection?: { readonly from?: number; readonly to?: number; readonly empty?: boolean };
  } | null;
  const sel = pmState?.selection;
  const doc = pmState?.doc;
  if (!sel || sel.empty === false || typeof sel.from !== "number" || sel.from !== sel.to) return range;
  if (typeof range.queryStart !== "number" || typeof range.queryEnd !== "number" || range.queryEnd < range.queryStart) return range;
  const spanLen = range.queryEnd - range.queryStart;
  const pmTo = sel.from;
  const pmFrom = pmTo - spanLen;
  const docSize = typeof doc?.content?.size === "number" ? doc.content.size : pmTo;
  if (pmFrom < 1 || pmTo > docSize || typeof doc?.textBetween !== "function") return range;
  // 与 computePlainSelectionRangeFromPmState 保持一致：传 () => ""，防止 "" 回退为 spec.leafText。
  if (doc.textBetween(0, pmTo, "\n", () => "").length !== range.queryEnd) return range;
  const spanText = doc.textBetween(pmFrom, pmTo, "\n", "\uFFFC");
  if (spanText.length !== spanLen || spanText.includes("\uFFFC") || spanText.includes("\n")) return range;
  return { ...range, pmFrom, pmTo };
}

/**
 * 在实际编辑器节点（ProseMirror `[contenteditable="true"]` 或 `<textarea>`）上维护 W-30 组合框无障碍属性：
 * 菜单展开时写入 `aria-autocomplete="list"`、`aria-controls`、`aria-expanded="true"` 与 `aria-activedescendant`；
 * 菜单收起时清除 `aria-activedescendant` 与 `aria-controls` 并设 `aria-expanded="false"`。
 */
export function syncComposerAutocompleteAria(
  editorElement: HTMLElement | null,
  state: {
    readonly expanded: boolean;
    readonly menuId: string;
    readonly activeOptionId: string | null;
  },
): void {
  if (!editorElement || typeof editorElement.setAttribute !== "function") return;
  editorElement.setAttribute("aria-autocomplete", "list");
  editorElement.setAttribute("aria-expanded", state.expanded ? "true" : "false");
  if (state.expanded) {
    editorElement.setAttribute("aria-controls", state.menuId);
    if (state.activeOptionId) {
      editorElement.setAttribute("aria-activedescendant", state.activeOptionId);
    } else {
      editorElement.removeAttribute("aria-activedescendant");
    }
  } else {
    editorElement.removeAttribute("aria-controls");
    editorElement.removeAttribute("aria-activedescendant");
  }
}
