import { showToast } from "@elves/ui";
import { type ChangeEvent, type DragEvent, type MutableRefObject, type RefObject, useCallback } from "react";
import { skillIdentity } from "../../../../../assets/harness/skill-path.js";
import { parsePastedCodexSkills, parsePastedInlineMentionsFromHtml } from "../../protocol/composer/composer-rules";
import { workerRuntime } from "../../workers/runtime/workerRuntime";
import {
  type AttachmentFetchFn,
  type FoldPastedTextOptions,
  type FoldPastedTextResult,
  PASTED_TEXT_FOLD_THRESHOLD_CHARS,
  type StageTransferredInputsFn,
  dispatchDropAttachments,
  hasTransferFiles,
  readImageFilesBatch,
} from "./composerAttachments";
import { type ActiveTriggerQuery, type SlashAutocompleteItem, type WorkspaceFileCandidate, applyInlineTriggerReplacement } from "./composerAutocompleteModel";
import { MAX_FILE_MENTIONS, MAX_INLINE_QUOTES, formatFileMentionToken } from "./composerFileMentions";
import type { ComposerAttachmentRef, ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip } from "./conversationCoreModel";
import { type DesktopLocalInputsBridge, type ExtendedComposerAttachmentRef, getDesktopLocalInputsBridge, pickDesktopLocalInputs } from "./localInputsBridge";
import {
  formatFileMentionLimitError,
  getMountedProseMirrorRuntime,
  insertProseMirrorFileMentionAtRange,
  insertProseMirrorSkillAtSlash,
} from "./prosemirrorPromptBridge";
import type { PromptContextMenuHostElement } from "./prosemirrorPromptExtra";

export const MAX_CODEX_SKILLS = 16;

export interface ScopedAttachmentSignalHandle {
  readonly signal: AbortSignal;
  readonly isAuthCurrent: () => boolean;
  readonly dispose: () => void;
}

/**
 * OPT-031（阶段 4 · 4-3）：合并会话级 `AbortSignal` 与 `workerRuntime` 授权世代 `AbortSignal`。
 * 当用户切换会话、组件卸载或 `workerRuntime.resetAuth()` 推进 `authEpoch` 时，
 * 立即中止在途 Worker / 主线程转码与暂存上传，确保旧会话在途结果零串入新会话草稿。
 */
export function createScopedAttachmentSignal(sessionSignal?: AbortSignal): ScopedAttachmentSignalHandle {
  const startAuthEpoch = workerRuntime.authEpoch;
  const authSignal = workerRuntime.signal;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (sessionSignal?.aborted || authSignal.aborted) {
    controller.abort();
  } else {
    sessionSignal?.addEventListener("abort", onAbort, { once: true });
    authSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    isAuthCurrent: () => workerRuntime.authEpoch === startAuthEpoch && !authSignal.aborted,
    dispose: () => {
      sessionSignal?.removeEventListener("abort", onAbort);
      authSignal.removeEventListener("abort", onAbort);
    },
  };
}

export function resolveActiveAttachmentSignal(ref: { current: AbortController | null }): AbortSignal {
  if (!ref.current || ref.current.signal.aborted) {
    ref.current = new AbortController();
  }
  return ref.current.signal;
}

/** 按 6072e9be6 恢复（LP-0114 C2-0215 / LP-0393）：旧位置 assets/harness/attachments.js:1975-2040,2229-2240。 */
export async function runVersionedDesktopAttach(params: {
  readonly bridge: DesktopLocalInputsBridge | null;
  readonly version: number;
  readonly isCurrent: () => boolean;
  readonly isDisabled?: boolean;
  readonly isLocked?: boolean;
  readonly isReading?: boolean;
  readonly setReading?: (reading: boolean) => void;
  readonly onAddAttachments: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
}): Promise<void> {
  if (params.isDisabled || params.isLocked || params.isReading) {
    params.onAddAttachments([], "当前不能添加文件和文件夹");
    return;
  }
  if (!params.bridge) return;
  params.setReading?.(true);
  try {
    const picked = await pickDesktopLocalInputs(params.bridge);
    if (!params.isCurrent()) return;
    if (picked.attachments.length > 0 || picked.notice) params.onAddAttachments(picked.attachments, picked.notice);
  } catch (error) {
    if (!params.isCurrent()) return;
    params.onAddAttachments([], (error instanceof Error ? error.message : String(error || "")) || "无法添加附件");
  } finally {
    if (params.isCurrent()) params.setReading?.(false);
  }
}

export interface PasteNoticeRecord {
  readonly message: string;
  readonly isError: boolean;
}

export interface PastedCodexSkillsPayload {
  readonly skills?: readonly Partial<SkillChip>[];
}

export interface PastedInlineMentionsPayload {
  readonly text?: string;
  readonly skills?: readonly Partial<SkillChip>[];
  readonly fileMentions?: readonly Partial<FileMentionChip>[];
  readonly inlineQuotes?: readonly Partial<InlineQuoteChip>[];
  readonly hasGoal?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly hasCompact?: boolean;
}

export interface ApplyPastedMentionsOptions {
  readonly pmHost?: HTMLElement | null;
  readonly rangeOverride?: unknown;
  readonly backend?: ConversationBackend;
  readonly knownSkillsById?: Map<string, unknown>;
  readonly existingSkills?: readonly SkillChip[];
  readonly existingFileMentions?: readonly FileMentionChip[];
  readonly existingInlineQuotes?: readonly InlineQuoteChip[];
  readonly allowGoalBadge?: boolean;
  readonly allowScheduledBadge?: boolean;
  readonly allowCompactBadge?: boolean;
  readonly hasTopQuotes?: boolean;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly onSetGoalMode?: (next: boolean) => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onSetCompactMode?: (next: boolean) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

export type EditableProseMirrorPasteHost = PromptContextMenuHostElement;

/**
 * 通过 ProseMirror 宿主的 `setRangeText` 单事务插入纯文本（UI-038）：
 * - 显式将 `captureSelectionRange()` 返回的 `{ pmFrom, pmTo }` 映射为 `{ from, to }`，避免前置 goalBadge 等原子节点旁退化偏移；
 * - 强制携带 `syncSource: "user"` 驱动阶段 2 `composerDraftStore` 同步回写，`separateHistory: true` 支持单步 Ctrl+Z 撤回。
 */
export function insertPlainTextIntoProseMirrorHost(
  pmHost: EditableProseMirrorPasteHost | null | undefined,
  plainText: string,
  pmRangeOverride?: { readonly from: number; readonly to: number } | null,
): boolean {
  const normalized = plainText.replace(/\r\n?/g, "\n");
  if (!normalized || typeof pmHost?.setRangeText !== "function") return false;
  const snap = pmRangeOverride === undefined ? (pmHost.captureSelectionRange?.() ?? null) : null;
  const pmRange = pmRangeOverride !== undefined ? pmRangeOverride : snap ? { from: snap.pmFrom, to: snap.pmTo } : null;
  pmHost.setRangeText(normalized, undefined, undefined, "end", {
    pmRange,
    separateHistory: true,
    syncSource: "user",
    inputType: "insertFromPaste",
  });
  return true;
}

export interface LocalPasteCoordinatorParams {
  readonly getBridge: () => DesktopLocalInputsBridge | null;
  readonly getAttachments: () => readonly ExtendedComposerAttachmentRef[];
  readonly isDisabled: () => boolean;
  readonly isLocked: () => boolean;
  readonly isReading: () => boolean;
  readonly setReading: (next: boolean) => void;
  readonly getVersion: () => number;
  readonly getSignal?: () => AbortSignal | undefined;
  readonly allowFileInputs?: () => boolean;
  readonly canManageAttachments?: () => boolean;
  readonly isUnifiedStaged?: () => boolean;
  readonly allowDesktopImages?: () => boolean;
  readonly scheduleTimer?: (fn: () => void, ms: number) => unknown;
  readonly onAddAttachments: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  /** LP-0471：异步长文本折叠被跳过时的回退插入守卫与行内芯片粘贴依赖 */
  readonly getBackend?: () => ConversationBackend;
  readonly getPmHost?: () => HTMLElement | null;
  readonly allowEdit?: () => boolean;
  readonly getEditingMessage?: () => unknown;
  readonly getEditingQueued?: () => unknown;
  readonly isDisposed?: () => boolean;
  readonly isReadOnly?: () => boolean;
  readonly getText?: () => string;
  readonly getSelection?: () => { readonly start: number; readonly end: number };
  readonly getExistingSkills?: () => readonly SkillChip[];
  readonly getExistingFileMentions?: () => readonly FileMentionChip[];
  readonly getExistingInlineQuotes?: () => readonly InlineQuoteChip[];
  readonly getKnownSkillsById?: () => Map<string, unknown>;
  readonly canPasteGoalBadge?: () => boolean;
  readonly canPasteScheduledBadge?: () => boolean;
  readonly canPasteCompactBadge?: () => boolean;
  readonly hasTopQuotes?: () => boolean;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly onSetGoalMode?: (next: boolean) => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onSetCompactMode?: (next: boolean) => void;
  readonly onFallbackInsertText?: (text: string, range: { readonly start: number; readonly end: number; readonly sameText: boolean }) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly foldPastedTextImpl?: (rawText: string, options: FoldPastedTextOptions) => Promise<FoldPastedTextResult>;
  readonly stageTransferredInputsImpl?: StageTransferredInputsFn;
  readonly fetchImpl?: AttachmentFetchFn;
}

function skillPasteKey(item: Partial<SkillChip> | null | undefined): string {
  if (!item) return "";
  const pathKey = String(item.path ?? "").trim();
  const nameKey = String(item.name ?? "").trim();
  const backendKey = String(item.backend ?? "").trim();
  return `${backendKey}:${pathKey || nameKey}`.toLowerCase();
}

function emitPasteNotice(notices: PasteNoticeRecord[], message: string, isError: boolean, onNotice?: (message: string, isError?: boolean) => void): void {
  notices.push({ message, isError });
  if (onNotice) onNotice(message, isError);
  else showToast(message, { variant: isError ? "error" : "info" });
}

/**
 * 按 6072e9be6 恢复（LP-0471 / LP-0474）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:142-153。
 * 解析粘贴的 Codex/行内 Skill 标签，处理去重（已选择该 Skill）与 16 项上限提示（最多选择 16 项 Skill）。
 */
export function applyPastedCodexSkills(
  parsedSkills: PastedCodexSkillsPayload | null | undefined,
  options: ApplyPastedMentionsOptions = {},
): { readonly handled: boolean; readonly skippedOnly?: boolean; readonly notices: readonly PasteNoticeRecord[] } {
  const incoming = parsedSkills?.skills ?? [];
  if (incoming.length === 0) return { handled: false, notices: [] };
  const notices: PasteNoticeRecord[] = [];
  const runtime = getMountedProseMirrorRuntime(options.pmHost ?? null);
  const pmMod = runtime?.getModule();
  if (runtime && !runtime.isDestroyed() && pmMod && typeof pmMod.pastePmCodexSkills === "function") {
    const res = pmMod.pastePmCodexSkills(runtime.element, parsedSkills, options.knownSkillsById ?? new Map(), {
      rangeOverride: options.rangeOverride ?? null,
    });
    if (!res?.handled) return { handled: false, notices };
    if (res.skippedOnly) {
      if (res.overflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
      else if ((res.duplicateCount ?? 0) > 0) emitPasteNotice(notices, "已选择该 Skill", false, options.onNotice);
      return { handled: true, skippedOnly: true, notices };
    }
    if (res.overflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
    return { handled: true, notices };
  }

  const existingKeys = new Set((options.existingSkills ?? []).map(skillPasteKey).filter(Boolean));
  let count = options.existingSkills?.length ?? 0;
  let inserted = 0;
  let duplicateCount = 0;
  let overflowed = false;
  for (const raw of incoming) {
    const key = skillPasteKey(raw);
    if (!key) continue;
    if (existingKeys.has(key)) {
      duplicateCount += 1;
      continue;
    }
    if (count >= MAX_CODEX_SKILLS) {
      overflowed = true;
      continue;
    }
    existingKeys.add(key);
    count += 1;
    inserted += 1;
    options.onSelectSkillItem?.({
      name: String(raw.name ?? ""),
      path: String(raw.path ?? ""),
      ...(raw.displayName ? { displayName: raw.displayName } : {}),
      ...(raw.backend ? { backend: raw.backend } : {}),
    });
  }
  const skippedOnly = inserted === 0;
  if (skippedOnly) {
    if (overflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
    else if (duplicateCount > 0) emitPasteNotice(notices, "已选择该 Skill", false, options.onNotice);
    return { handled: true, skippedOnly: true, notices };
  }
  if (overflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
  return { handled: true, notices };
}

/**
 * 按 6072e9be6 恢复（LP-0471）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:155-172。
 * 解析粘贴的行内 Skill、@工作区文件提及与行内短引用芯片，并按 16 / 32 / 8 上限提示用户。
 */
export function applyPastedInlineMentions(
  parsedInline: PastedInlineMentionsPayload | null | undefined,
  options: ApplyPastedMentionsOptions = {},
): { readonly handled: boolean; readonly skippedOnly?: boolean; readonly notices: readonly PasteNoticeRecord[] } {
  const skills = parsedInline?.skills ?? [];
  const files = parsedInline?.fileMentions ?? [];
  const quotes = parsedInline?.inlineQuotes ?? [];
  const wantsGoal = parsedInline?.hasGoal === true;
  const rawScheduledMs = Number(parsedInline?.scheduledAtMs);
  const wantsScheduled = Number.isSafeInteger(rawScheduledMs) && rawScheduledMs > 0;
  const wantsCompact = parsedInline?.hasCompact === true;
  if (skills.length === 0 && files.length === 0 && quotes.length === 0 && !wantsGoal && !wantsScheduled && !wantsCompact) {
    return { handled: false, notices: [] };
  }
  const notices: PasteNoticeRecord[] = [];
  const runtime = getMountedProseMirrorRuntime(options.pmHost ?? null);
  const pmMod = runtime?.getModule();
  if (runtime && !runtime.isDestroyed() && pmMod && typeof pmMod.pastePmInlineMentions === "function") {
    const res = pmMod.pastePmInlineMentions(runtime.element, parsedInline, options.knownSkillsById ?? new Map(), {
      rangeOverride: options.rangeOverride ?? null,
      backend: options.backend ?? "",
      allowGoal: options.allowGoalBadge !== false,
      allowScheduled: options.allowScheduledBadge !== false,
      allowCompact: options.allowCompactBadge !== false,
      hasTopQuotes: options.hasTopQuotes === true,
    });
    if (!res?.handled) return { handled: false, notices };
    if (res.goalRejectedReason) emitPasteNotice(notices, res.goalRejectedReason, true, options.onNotice);
    if (res.scheduledRejectedReason) emitPasteNotice(notices, res.scheduledRejectedReason, true, options.onNotice);
    if (res.skippedOnly) {
      if (res.skillOverflowed || res.overflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
      else if ((res.duplicateCount ?? 0) > 0) emitPasteNotice(notices, "已选择该 Skill", false, options.onNotice);
      return { handled: true, skippedOnly: true, notices };
    }
    if (res.skillOverflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
    if (res.fileOverflowed) emitPasteNotice(notices, `单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录`, true, options.onNotice);
    if (res.quoteOverflowed) emitPasteNotice(notices, `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用`, true, options.onNotice);
    return { handled: true, notices };
  }

  const existingSkillKeys = new Set((options.existingSkills ?? []).map(skillPasteKey).filter(Boolean));
  let skillCount = options.existingSkills?.length ?? 0;
  let fileCount = options.existingFileMentions?.length ?? 0;
  let quoteCount = options.existingInlineQuotes?.length ?? 0;
  let inserted = 0;
  let duplicateCount = 0;
  let skillOverflowed = false;
  let fileOverflowed = false;
  let quoteOverflowed = false;

  for (const raw of skills) {
    const key = skillPasteKey(raw);
    if (!key) continue;
    if (existingSkillKeys.has(key)) {
      duplicateCount += 1;
      continue;
    }
    if (skillCount >= MAX_CODEX_SKILLS) {
      skillOverflowed = true;
      continue;
    }
    existingSkillKeys.add(key);
    skillCount += 1;
    inserted += 1;
    options.onSelectSkillItem?.({
      name: String(raw.name ?? ""),
      path: String(raw.path ?? ""),
      ...(raw.displayName ? { displayName: raw.displayName } : {}),
      ...(raw.backend ? { backend: raw.backend } : {}),
    });
  }
  for (const raw of files) {
    const filePath = String(raw?.path ?? "").trim();
    if (!filePath) continue;
    if (fileCount >= MAX_FILE_MENTIONS) {
      fileOverflowed = true;
      continue;
    }
    fileCount += 1;
    inserted += 1;
    options.onSelectFileMentionItem?.({
      path: filePath,
      ...(raw.isDir ? { isDir: true } : {}),
      ...(raw.projectId ? { projectId: raw.projectId } : {}),
      ...(raw.projectName ? { projectName: raw.projectName } : {}),
    });
  }
  for (const raw of quotes) {
    if (!raw?.text) continue;
    if (quoteCount >= MAX_INLINE_QUOTES) {
      quoteOverflowed = true;
      continue;
    }
    quoteCount += 1;
    inserted += 1;
  }
  const nowMs = Date.now();
  if (wantsScheduled) {
    if (options.allowScheduledBadge === false) {
      emitPasteNotice(notices, "当前会话暂不支持定时发送，未还原定时标记", true, options.onNotice);
    } else if (!(rawScheduledMs > nowMs && rawScheduledMs <= nowMs + 24 * 60 * 60 * 1000)) {
      emitPasteNotice(notices, "定时时间已过期或超出 24 小时范围，未还原定时标记", true, options.onNotice);
    } else {
      options.onSetScheduledAt?.(rawScheduledMs);
      if (wantsCompact && options.allowCompactBadge !== false) {
        options.onSetCompactMode?.(true);
      }
      inserted += 1;
    }
  } else if (wantsGoal) {
    if (options.allowGoalBadge === false) {
      emitPasteNotice(notices, "当前会话暂不支持目标模式，未还原目标模式", true, options.onNotice);
    } else if (options.hasTopQuotes || quoteCount > 0) {
      emitPasteNotice(notices, "目标模式暂不支持附带引用，未还原目标模式", true, options.onNotice);
    } else {
      options.onSetGoalMode?.(true);
      inserted += 1;
    }
  }

  const skippedOnly = inserted === 0 && !fileOverflowed && !quoteOverflowed;
  if (skippedOnly) {
    if (skillOverflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
    else if (duplicateCount > 0) emitPasteNotice(notices, "已选择该 Skill", false, options.onNotice);
    return { handled: true, skippedOnly: true, notices };
  }
  if (skillOverflowed) emitPasteNotice(notices, `最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true, options.onNotice);
  if (fileOverflowed) emitPasteNotice(notices, `单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录`, true, options.onNotice);
  if (quoteOverflowed) emitPasteNotice(notices, `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用`, true, options.onNotice);
  return { handled: true, notices };
}

/** 处理纯文本/HTML 粘贴：5,000 字符超长文本折叠、行内芯片还原与 ProseMirror 纯文本保真兜底（LP-0471 / LP-0553 / UI-038）。 */
export function handlePastedTextAndMentions(ctx: {
  readonly event: { readonly target?: EventTarget | null; preventDefault(): void };
  readonly plainText: string;
  readonly html: string;
  readonly canAttach: boolean;
  readonly params: LocalPasteCoordinatorParams;
  readonly runGuarded: (task: (isCurrent: () => boolean) => Promise<void>) => Promise<void>;
  readonly foldAsync: (rawText: string, options: FoldPastedTextOptions) => Promise<FoldPastedTextResult>;
  readonly consumeForcePlainPaste: () => boolean;
}): boolean {
  const { event, plainText, html, canAttach, params, runGuarded, foldAsync, consumeForcePlainPaste } = ctx;
  const normalizedPlain = plainText.replace(/\r\n?/g, "\n");
  const rawTarget = event.target as (Node & { readonly closest?: (selector: string) => Element | null }) | null;
  // 浏览器 contenteditable 粘贴事件 target 可能为 Text 节点（无 .closest），回退父元素并兜底取绑定宿主 pmHostRef，避免误落入丢引用的 fallback 分支。
  const targetEl = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentElement : (rawTarget as HTMLElement | null);
  const pmHost = ((targetEl && typeof targetEl.closest === "function" ? targetEl.closest<HTMLElement>('[data-role="prosemirror-host"]') : null) ??
    params.getPmHost?.() ??
    null) as EditableProseMirrorPasteHost | null;

  const allowFiles = canAttach && (params.allowFileInputs ? params.allowFileInputs() : true);
  if (normalizedPlain.length >= PASTED_TEXT_FOLD_THRESHOLD_CHARS && allowFiles && !params.isReadOnly?.() && params.isReading()) {
    event.preventDefault();
    params.onAddAttachments([], "附件正在读取，请稍后再粘贴长文本");
    return true;
  }
  if (normalizedPlain.length >= PASTED_TEXT_FOLD_THRESHOLD_CHARS && allowFiles && !params.isDisabled() && !params.isLocked() && !params.isReadOnly?.()) {
    event.preventDefault();
    // 用户要求超长粘贴文本自动折叠为文件附件；仅未触发折叠（如被条件跳过）且会话与编辑模式均未变化时回退插入，
    // 期间若用户继续打字则按最新光标位置插入，避免过期选区覆写正文。（LP-0471 按 6072e9be6 恢复）
    const beforeValue = params.getText ? params.getText() : "";
    const selBefore = params.getSelection ? params.getSelection() : { start: beforeValue.length, end: beforeValue.length };
    const pmSnapBefore = pmHost?.captureSelectionRange?.() ?? null;
    const pmRangeBefore = pmSnapBefore ? { from: pmSnapBefore.pmFrom, to: pmSnapBefore.pmTo } : null;
    const pasteVersion = params.getVersion();
    const pasteQueuedEdit = params.getEditingQueued ? params.getEditingQueued() : undefined;
    const pasteEditingMessage = params.allowEdit?.() === true ? params.getEditingMessage?.() : null;
    void runGuarded(async isCurrent => {
      // 按 6072e9be6 恢复（LP-0553 / C1b-0053）：旧位置 assets/harness/features/conversation/conversation-pane.js:1426 & attachments.js:2066-2092；
      // 粘贴文本折叠期间校验 isStillCurrent（版本、销毁态与编辑模式均未变化），防止旧折叠结果写入新会话或新编辑态。
      const isStillCurrent = () =>
        isCurrent() &&
        !params.isDisposed?.() &&
        !(params.getEditingQueued && params.getEditingQueued() !== pasteQueuedEdit) &&
        !(params.allowEdit?.() === true && params.getEditingMessage?.() !== pasteEditingMessage);
      const res = await foldAsync(normalizedPlain, {
        allowFileInputs: allowFiles,
        existingAttachments: params.getAttachments(),
        unifiedStagedInputs: params.isUnifiedStaged?.(),
        desktopStagedSupported: typeof params.getBridge()?.pickStaged === "function",
        isStillCurrent,
      });
      if (!isStillCurrent() || res.aborted) return;
      if (res.attachment) {
        params.onAddAttachments([res.attachment], res.notice);
        return;
      }
      if (res.error) {
        params.onAddAttachments([], res.error);
        return;
      }
      if (
        res.handled ||
        params.isDisposed?.() ||
        params.getVersion() !== pasteVersion ||
        (params.getEditingQueued && params.getEditingQueued() !== pasteQueuedEdit) ||
        (params.allowEdit?.() === true && params.getEditingMessage?.() !== pasteEditingMessage) ||
        params.isReadOnly?.() ||
        params.isDisabled() ||
        params.isLocked()
      ) {
        return;
      }
      const liveText = params.getText ? params.getText() : beforeValue;
      const sameText = liveText === beforeValue;
      // 用户要求（UI-038）：前置 goalBadge 等原子节点旁异步折叠回退插入必须优先使用同步快照 pmRangeBefore 经 ProseMirror 精确落位，防止偏移。
      if (sameText && pmRangeBefore && typeof pmHost?.setRangeText === "function") {
        insertPlainTextIntoProseMirrorHost(pmHost, normalizedPlain, pmRangeBefore);
        return;
      }
      const liveSel = params.getSelection ? params.getSelection() : selBefore;
      const rawStart = sameText ? selBefore.start : liveSel.start;
      const rawEnd = sameText ? selBefore.end : liveSel.end;
      if (params.onFallbackInsertText) {
        params.onFallbackInsertText(normalizedPlain, {
          start: Math.max(0, Math.min(rawStart, liveText.length)),
          end: Math.max(0, Math.min(rawEnd, liveText.length)),
          sameText,
        });
      } else if (typeof pmHost?.setRangeText === "function") {
        insertPlainTextIntoProseMirrorHost(pmHost, normalizedPlain);
      }
    });
    return true;
  }

  // 按 6072e9be6 恢复（LP-0471）：非 Ctrl/Cmd+Shift+V 纯文本粘贴时解析同后端行内提及/短引用/Skill 芯片并提示上限。
  const forcePlainPaste = consumeForcePlainPaste();
  if (!forcePlainPaste && !params.isDisabled() && !params.isReadOnly?.()) {
    const backend = params.getBackend ? params.getBackend() : "codex";
    const pasteOpts: ApplyPastedMentionsOptions = {
      pmHost,
      backend,
      knownSkillsById: params.getKnownSkillsById?.(),
      existingSkills: params.getExistingSkills?.(),
      existingFileMentions: params.getExistingFileMentions?.(),
      existingInlineQuotes: params.getExistingInlineQuotes?.(),
      allowGoalBadge: params.canPasteGoalBadge ? params.canPasteGoalBadge() : true,
      allowScheduledBadge: params.canPasteScheduledBadge ? params.canPasteScheduledBadge() : true,
      allowCompactBadge: params.canPasteCompactBadge ? params.canPasteCompactBadge() : true,
      hasTopQuotes: params.hasTopQuotes ? params.hasTopQuotes() : false,
      onSelectSkillItem: params.onSelectSkillItem,
      onSelectFileMentionItem: params.onSelectFileMentionItem,
      onSetGoalMode: params.onSetGoalMode,
      onSetScheduledAt: params.onSetScheduledAt,
      onSetCompactMode: params.onSetCompactMode,
      onNotice: params.onNotice,
    };
    const parsedInline = html ? parsePastedInlineMentionsFromHtml(html, backend) : null;
    if (parsedInline && applyPastedInlineMentions(parsedInline, pasteOpts).handled) {
      event.preventDefault();
      return true;
    }
    const parsedSkills = parsePastedCodexSkills({ html, plain: normalizedPlain, backend });
    if (parsedSkills?.skills?.length && applyPastedCodexSkills(parsedSkills, pasteOpts).handled) {
      event.preventDefault();
      return true;
    }
  }

  // 用户要求（UI-038 + Elves Debug 实机空行闭环修复）：第 ⑤ 级 ProseMirror 纯文本保真兜底——
  // 当剪贴板含非 Elves 芯片 HTML（脏语言名、<pre><code>、<br>、外部纯 HTML）、Ctrl/Cmd+Shift+V 强制纯文本粘贴（含空 plain 前置徽章 HTML），
  // 或多行纯文本（normalizedPlain.includes("\n")）时，一律 preventDefault() 拦截：
  // - 避免多行纯文本穿透进 ProseMirror 默认 clipboardTextParser（/(?:\r\n?|\n)+/）合并吞并连续空行（\n\n -> \n），对齐 6072e9be6 composer-editor-bindings.js:344-351；
  // - 有非空纯文本时经 setRangeText（显式映射 pmRange + syncSource:"user" + separateHistory:true）单事务插入，空 plain 时直接返回 true 阻断内置 DOMParser；
  // - 无 pmHost 或单行纯文本（无 html、非 forcePlainPaste、无换行）保持 return false 兼容 <textarea> 与协调器单测。
  if (
    !params.isDisabled() &&
    !params.isReadOnly?.() &&
    (Boolean(html) || forcePlainPaste || normalizedPlain.includes("\n")) &&
    typeof pmHost?.setRangeText === "function"
  ) {
    event.preventDefault();
    if (normalizedPlain.length > 0) {
      return insertPlainTextIntoProseMirrorHost(pmHost, normalizedPlain);
    }
    return true;
  }
  return false;
}

const SLASH_SKILL_COMMAND_RE = /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u;

export interface SelectSlashSkillItemOptions {
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly slashScope: string;
  readonly pmHost?: HTMLElement | null;
  readonly existingSkills?: readonly SkillChip[];
  readonly onTextChange: (nextText: string) => void;
  readonly onCaretChange: (nextCaret: number) => void;
  readonly onRecordCommittedSlash?: (entry: { readonly start: number; readonly prefix: string; readonly scope: string }) => void;
  readonly onSelectSkillItem?: (skill: SkillChip) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

export interface SelectSlashSkillItemResult {
  readonly blocked: boolean;
  readonly insertedViaProseMirror: boolean;
}

/**
 * 用户要求（2026-12-08）将 Codex App 风格无底框行内 Skill 标签统一到 Codex / Claude / Antigravity 全部实例：
 * - Claude 与 Antigravity 先校验命令与所属后端匹配，再与 Codex 统一插入 ProseMirror 原子 skillMention 标签；
 * - 发送时由 composerPrompt 自动序列化为原生 `/command` 且不附带 Codex `skills` 字段。（LP-0119 / LP-0533 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/composer/session-menu-controller.js:1033-1076。
 */
export function selectSlashSkillItem(item: SlashAutocompleteItem, query: ActiveTriggerQuery, options: SelectSlashSkillItemOptions): SelectSlashSkillItemResult {
  const { backend } = options;
  const rawCommand = (item as SlashAutocompleteItem & { readonly command?: unknown }).command;
  const commandName = rawCommand !== undefined ? (typeof rawCommand === "string" ? rawCommand : "") : typeof item.name === "string" ? item.name : "";
  if (backend === "claude" || backend === "antigravity") {
    if (item.backend !== backend || !commandName || !SLASH_SKILL_COMMAND_RE.test(commandName)) {
      return { blocked: true, insertedViaProseMirror: false };
    }
  }
  if ((options.existingSkills?.length ?? 0) >= MAX_CODEX_SKILLS) {
    if (options.onNotice) options.onNotice(`最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, true);
    else showToast(`最多选择 ${MAX_CODEX_SKILLS} 项 Skill`, { variant: "error" });
    return { blocked: true, insertedViaProseMirror: false };
  }

  const skillPayload = {
    name: backend === "claude" || backend === "antigravity" ? commandName : item.name,
    path: item.path ?? "",
    ...(item.displayName ? { displayName: item.displayName } : {}),
    ...(item.backend ? { backend: item.backend } : {}),
  };

  // 参考 Codex App（insertMentionNodeInRange）：单条 ProseMirror 事务完成
  // 删除 /query + 插入原子 skillMention + 右侧非水平空白自动补 1 个真实空格，Ctrl+Z 一步完整撤回。（LP-0119 / LP-0533 按 6072e9be6 恢复）
  const pmResult = insertProseMirrorSkillAtSlash(options.pmHost ?? null, { queryStart: query.start, queryEnd: query.end }, skillPayload);
  if (pmResult.inserted) {
    if (typeof pmResult.plainCaretOffset === "number") options.onCaretChange(pmResult.plainCaretOffset);
    return { blocked: false, insertedViaProseMirror: true };
  }

  // 无 ProseMirror 视图的极简单测或纯 textarea 回退（Claude/AGY 仅插入 `/command ` 不写入 Codex skills 字段）
  if (backend === "claude" || backend === "antigravity") {
    const insertedPrefix = `/${commandName} `;
    options.onRecordCommittedSlash?.({ start: query.start, prefix: insertedPrefix, scope: options.slashScope });
    const { nextText, nextCaret } = applyInlineTriggerReplacement(options.text, query, insertedPrefix);
    options.onTextChange(nextText);
    options.onCaretChange(nextCaret);
    return { blocked: false, insertedViaProseMirror: false };
  }

  const { nextText, nextCaret } = applyInlineTriggerReplacement(options.text, query, "");
  options.onTextChange(nextText);
  options.onCaretChange(nextCaret);
  if (skillPayload.path || skillPayload.name) options.onSelectSkillItem?.({ ...skillPayload, _offset: query.start });
  return { blocked: false, insertedViaProseMirror: false };
}

export interface SelectAtFileMentionItemOptions {
  readonly text: string;
  readonly pmHost?: HTMLElement | null;
  readonly existingFileMentions?: readonly FileMentionChip[];
  readonly onTextChange: (nextText: string) => void;
  readonly onCaretChange: (nextCaret: number) => void;
  readonly onSelectFileMentionItem?: (mention: FileMentionChip) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

export interface SelectAtFileMentionItemResult {
  readonly blocked: boolean;
  readonly insertedViaProseMirror: boolean;
}

/**
 * 用户要求会话编辑区输入 `@` 选择工作区文件/目录后，立即替换为 `.inline-file` 行内原子标签（与 `/` 选择 Skill 标签一致）：
 * - 优先走 ProseMirror `insertProseMirrorFileMentionAtRange` 单事务删除 `@query` 并插入 `fileMention` 节点（右侧非水平空白自动补 1 个空格，Ctrl+Z 一步完整撤销）；
 * - 达到 32 个上限时拦截并提示，绝不退化为纯文本 `@path`；仅在无 ProseMirror 视图的纯 textarea / 无头单测回退路径走纯文本替换。
 */
export function selectAtFileMentionItem(
  file: WorkspaceFileCandidate,
  query: ActiveTriggerQuery,
  options: SelectAtFileMentionItemOptions,
): SelectAtFileMentionItemResult {
  const emitLimitNotice = () => {
    const msg = formatFileMentionLimitError(MAX_FILE_MENTIONS);
    if (options.onNotice) options.onNotice(msg, true);
    else showToast(msg, { variant: "error" });
  };
  if ((options.existingFileMentions?.length ?? 0) >= MAX_FILE_MENTIONS) {
    emitLimitNotice();
    return { blocked: true, insertedViaProseMirror: false };
  }

  const pmResult = insertProseMirrorFileMentionAtRange(
    options.pmHost ?? null,
    { queryStart: query.start, queryEnd: query.end },
    {
      path: file.path,
      isDir: Boolean(file.isDir),
      ...(file.projectId ? { projectId: file.projectId } : {}),
    },
  );
  if (pmResult.limitReached) {
    emitLimitNotice();
    return { blocked: true, insertedViaProseMirror: false };
  }
  if (pmResult.inserted) {
    if (typeof pmResult.plainCaretOffset === "number") options.onCaretChange(pmResult.plainCaretOffset);
    return { blocked: false, insertedViaProseMirror: true };
  }

  const token = `${formatFileMentionToken(file.path, Boolean(file.isDir))} `;
  const { nextText, nextCaret } = applyInlineTriggerReplacement(options.text, query, token);
  options.onTextChange(nextText);
  options.onCaretChange(nextCaret);
  options.onSelectFileMentionItem?.({
    path: file.path,
    isDir: file.isDir,
    ...(file.projectId ? { projectId: file.projectId } : {}),
    ...(file.projectName ? { projectName: file.projectName } : {}),
    _offset: query.start,
  });
  return { blocked: false, insertedViaProseMirror: false };
}

export function indexKnownSkillsByPath(slashItems: readonly SlashAutocompleteItem[]): Map<string, unknown> {
  const map = new Map<string, unknown>();
  for (const item of slashItems) {
    if (item.kind === "skill" && item.path) {
      map.set(skillIdentity(item), item);
    }
  }
  return map;
}

/** 封装附件选择、文件输入与拖拽上传回调，保持主 Hook 精简且满足函数行数守卫。 */
export function useComposerAttachmentCallbacks(params: {
  readonly isDisabled: boolean;
  readonly canManageAttachments: boolean;
  readonly unifiedStagedInputs: boolean;
  readonly allowDesktopImages: boolean;
  readonly editingLocked: boolean;
  readonly editingQueued: boolean;
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly onAddAttachments?: (next: readonly ComposerAttachmentRef[], notice?: string) => void;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly isReadingRef: MutableRefObject<boolean>;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly attachmentVersionRef: MutableRefObject<number>;
  readonly attachmentAbortRef?: MutableRefObject<AbortController | null>;
  readonly setReading: (next: boolean) => void;
  readonly setDragOver: (next: boolean) => void;
}) {
  const {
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
  } = params;

  const handleTriggerAttach = useCallback(async () => {
    if (!onAddAttachments) return;
    const bridge = getDesktopLocalInputsBridge();
    // 按 6072e9be6 恢复（LP-0393）：旧位置 assets/harness/attachments.js:1840-1845,1976-1979；禁用/锁定/读取态明确提示原因。
    if (isDisabled || editingLocked || isReadingRef.current || !canManageAttachments) {
      if (bridge) {
        onAddAttachments([], "当前不能添加文件和文件夹");
      } else {
        onAddAttachments(
          [],
          editingLocked ? (editingQueued ? "编辑排队消息时只能删除原图片，不能添加图片" : "编辑时保留原附件，不能增删图片") : "当前不能添加图片",
        );
      }
      return;
    }
    if (bridge) {
      const version = attachmentVersionRef.current;
      await runVersionedDesktopAttach({
        bridge,
        version,
        isCurrent: () => mountedRef.current && attachmentVersionRef.current === version,
        setReading,
        onAddAttachments,
      });
      return;
    }
    fileInputRef.current?.click();
  }, [
    attachmentVersionRef,
    canManageAttachments,
    editingLocked,
    editingQueued,
    fileInputRef,
    isDisabled,
    isReadingRef,
    mountedRef,
    onAddAttachments,
    setReading,
  ]);

  const handleFileInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length === 0 || !onAddAttachments) return;
      const version = attachmentVersionRef.current;
      const scoped = createScopedAttachmentSignal(attachmentAbortRef ? resolveActiveAttachmentSignal(attachmentAbortRef) : undefined);
      const isCurrent = () => mountedRef.current && attachmentVersionRef.current === version && scoped.isAuthCurrent() && !scoped.signal.aborted;
      setReading(true);
      void readImageFilesBatch(files, {
        existingAttachments: attachments,
        unifiedStagedInputs,
        allowDesktopImages,
        isDisabled,
        isLocked: editingLocked,
        removableRemote: editingQueued,
        isReading: false,
        signal: scoped.signal,
        isCurrent,
      })
        .then(res => {
          if (!isCurrent() || res.aborted) return;
          if (res.attachments.length > 0 || res.errors.length > 0) onAddAttachments(res.attachments, res.errors.join("；") || undefined);
        })
        .finally(() => {
          scoped.dispose();
          if (mountedRef.current && attachmentVersionRef.current === version) setReading(false);
        });
    },
    [
      allowDesktopImages,
      attachmentAbortRef,
      attachmentVersionRef,
      attachments,
      editingLocked,
      editingQueued,
      isDisabled,
      mountedRef,
      onAddAttachments,
      setReading,
      unifiedStagedInputs,
    ],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      setDragOver(false);
      if (!onAddAttachments) return;
      // 按 6072e9be6 恢复（LP-0393）：旧位置 assets/harness/attachments.js:1920-1922；锁定或读取中拖入附件明确提示原因。
      if (isDisabled || editingLocked || isReadingRef.current || !canManageAttachments) {
        if (event.dataTransfer && hasTransferFiles(event.dataTransfer)) {
          onAddAttachments([], "当前不能添加附件，请先完成读取或退出编辑");
        }
        return;
      }
      const version = attachmentVersionRef.current;
      const scoped = createScopedAttachmentSignal(attachmentAbortRef ? resolveActiveAttachmentSignal(attachmentAbortRef) : undefined);
      const isCurrent = () => mountedRef.current && attachmentVersionRef.current === version && scoped.isAuthCurrent() && !scoped.signal.aborted;
      setReading(true);
      void dispatchDropAttachments({
        dataTransfer: event.dataTransfer,
        isDisabled,
        isLocked: editingLocked,
        isReading: false,
        canManageAttachments,
        existingCount: attachments.length,
        existingAttachments: attachments,
        unifiedStagedInputs,
        desktopStagedSupported: typeof getDesktopLocalInputsBridge()?.pickStaged === "function",
        allowDesktopImages,
        signal: scoped.signal,
        isCurrent,
        onAddAttachments,
      }).finally(() => {
        scoped.dispose();
        if (mountedRef.current && attachmentVersionRef.current === version) setReading(false);
      });
    },
    [
      allowDesktopImages,
      attachmentAbortRef,
      attachmentVersionRef,
      attachments,
      canManageAttachments,
      editingLocked,
      isDisabled,
      isReadingRef,
      mountedRef,
      onAddAttachments,
      setDragOver,
      setReading,
      unifiedStagedInputs,
    ],
  );

  return { handleTriggerAttach, handleFileInputChange, handleDrop };
}
