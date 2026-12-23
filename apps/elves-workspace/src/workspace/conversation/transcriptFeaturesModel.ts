// 会话正文高级特性薄适配层：
// 1. 排队消息排序/撤回编辑投影；
// 2. 行内用户消息编辑引用脱壳还原直接委托留存原件 assets/harness/features/quotes/model.js::extractEditableQuotesFromItem；
// 3. OPT-012 左侧用户消息导览刻度栏阈值与 64 项密度分组直接委托 src/protocol/conversation/user-message-nav.ts 与 windowed-transcript.ts；
// 4. 上下文压缩横幅状态直接委托 src/protocol/conversation/compaction.ts。

import { extractEditableQuotesFromItem, normalizeQuoteNewlines, splitQuotesByPlacement } from "../../../../../assets/harness/features/quotes/model.js";
import { pendingFeedbackReady as protocolPendingFeedbackReady } from "../../protocol/composer/send-state";
import { compactionInProgress } from "../../protocol/conversation/compaction";
import {
  USER_MSG_NAV_BOOKMARK_STORAGE_KEY as PROTOCOL_USER_MSG_NAV_BOOKMARK_STORAGE_KEY,
  USER_MSG_NAV_FLASH_MS as PROTOCOL_USER_MSG_NAV_FLASH_MS,
  USER_MSG_NAV_GROUP_SIZE as PROTOCOL_USER_MSG_NAV_GROUP_SIZE,
  USER_MSG_NAV_HOVER_DELAY_MS as PROTOCOL_USER_MSG_NAV_HOVER_DELAY_MS,
  USER_MSG_NAV_MIN_COUNT as PROTOCOL_USER_MSG_NAV_MIN_COUNT,
  USER_MSG_NAV_MIN_GUTTER_PX as PROTOCOL_USER_MSG_NAV_MIN_GUTTER_PX,
} from "../../protocol/conversation/user-message-nav";
import { groupNavigationEntries } from "../../protocol/conversation/windowed-transcript";
import type {
  ComposerAttachmentRef,
  ConversationBackend,
  FileMentionChip,
  InlineQuoteChip,
  SkillChip,
  TopQuoteCard,
  TranscriptItem,
} from "./conversationCoreModel";

export {
  computeRetryChainState,
  isRetryableTurnError,
  parseTurnError,
  splitErrorLinkedSegments,
  type ErrorLinkedSegment,
  type ErrorSemanticTone,
  type ParsedTurnError,
  type RetryChainResult,
  type RetryChainTurnLike,
} from "./turnErrorModel";

/* ---------- 1. 排队消息区投影 ---------- */

export interface QueuedMessageItem {
  readonly id: string;
  readonly prompt: string;
  readonly displayPrompt?: string;
  readonly status?: "queued" | "steering" | "accepted" | "failed";
  readonly canSteer?: boolean;
  readonly canEdit?: boolean;
  readonly canDelete?: boolean;
  readonly createdAtMs?: number;
  readonly attachments?: readonly ComposerAttachmentRef[];
  readonly composerDraftText?: string;
  readonly fileMentions?: readonly FileMentionChip[];
  readonly skills?: readonly SkillChip[];
  readonly inlineQuotes?: readonly InlineQuoteChip[];
  readonly quotes?: readonly TopQuoteCard[];
}

export interface QueuedEditRecoveryState {
  readonly editId: string;
  readonly threadId: string;
  readonly draftText?: string;
  readonly loading?: boolean;
  readonly error?: string;
  readonly notFound?: boolean;
  readonly canResume?: boolean;
  readonly canDismiss?: boolean;
  readonly operationPending?: boolean;
  readonly editState?: "editing" | "committed" | "canceled" | "missing" | "unknown";
}

export interface WithdrawnQueuedDraft {
  readonly text: string;
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly queueInsertBeforeIds: readonly string[];
}

export function moveQueuedMessageByIndex<T extends { readonly id: string }>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex < 0 || fromIndex >= items.length || toIndex < 0 || toIndex >= items.length || fromIndex === toIndex) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  if (moved) next.splice(toIndex, 0, moved);
  return next;
}

export function moveQueuedMessageByDelta<T extends { readonly id: string }>(
  items: readonly T[],
  messageId: string,
  delta: -1 | 1,
): { readonly items: T[]; readonly changed: boolean; readonly nextIndex: number } {
  const fromIndex = items.findIndex(item => item.id === messageId);
  if (fromIndex < 0) return { items: [...items], changed: false, nextIndex: -1 };
  const toIndex = Math.max(0, Math.min(items.length - 1, fromIndex + delta));
  if (toIndex === fromIndex) return { items: [...items], changed: false, nextIndex: fromIndex };
  return { items: moveQueuedMessageByIndex(items, fromIndex, toIndex), changed: true, nextIndex: toIndex };
}

export function canReorderQueuedMessages(
  items: readonly QueuedMessageItem[],
  options: { readonly readOnly?: boolean; readonly busy?: boolean; readonly backend?: ConversationBackend; readonly supportsRemoteQueue?: boolean } = {},
): boolean {
  if (options.readOnly || options.busy) return false;
  if (options.backend === "claude" && options.supportsRemoteQueue === false) return false;
  if (items.length <= 1) return false;
  return items.every(item => Boolean(item.id) && item.status !== "accepted" && item.status !== "steering");
}

export function buildWithdrawnQueuedDraft(target: QueuedMessageItem, allItems: readonly QueuedMessageItem[]): WithdrawnQueuedDraft {
  const idx = allItems.findIndex(item => item.id === target.id);
  const queueInsertBeforeIds =
    idx >= 0
      ? allItems
          .slice(idx + 1)
          .map(item => item.id)
          .filter(Boolean)
      : [];
  return {
    text: target.prompt,
    attachments: target.attachments ? [...target.attachments] : [],
    fileMentions: target.fileMentions ? [...target.fileMentions] : [],
    skills: target.skills ? [...target.skills] : [],
    inlineQuotes: target.inlineQuotes ? [...target.inlineQuotes] : [],
    quotes: target.quotes ? [...target.quotes] : [],
    queueInsertBeforeIds,
  };
}

/* ---------- 2. 行内消息编辑引用脱壳还原（直接委托 assets/harness/features/quotes/model.js） ---------- */

const PATH_BLOCK_PREFIX = "\n\n附加的本地文件和文件夹：\n";

function stripTrailingInputFilesBlock(raw: string): string {
  const text = normalizeQuoteNewlines(raw).replace(/\n$/, "");
  const index = text.lastIndexOf(PATH_BLOCK_PREFIX);
  if (index < 0) return text;
  const tail = text.slice(index + PATH_BLOCK_PREFIX.length);
  const lines = tail.split("\n");
  if (lines.length === 0 || lines.length > 16) return text;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed !== "string" || !parsed) return text;
    } catch {
      return text;
    }
  }
  return text.slice(0, index);
}

export interface ExtractedMessageEditDraft {
  readonly promptText: string;
  readonly topQuotes: readonly TopQuoteCard[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
}

/** 历史用户消息原地行内编辑引用脱壳还原：直接调用留存原件 `quotes/model.js::extractEditableQuotesFromItem`。 */
export function extractEditableQuotesFromMessage(item: TranscriptItem): ExtractedMessageEditDraft {
  const rawSource = item.rawTextForQuoteUnwrap ?? item.text ?? "";
  const quotedReferences = [
    ...(item.quotes ?? []).map(ref => ({
      ...ref,
      placement: "top",
      ...(ref.rawLineRange ? { lineRange: [...ref.rawLineRange] } : {}),
    })),
    ...(item.inlineQuotes ?? []).map(ref => ({
      ...ref,
      placement: "inline",
      ...(ref.promptRange ? { promptRange: [...ref.promptRange] } : {}),
    })),
  ];

  const restoredAll = extractEditableQuotesFromItem({ quotedReferences, quotePromptText: item.text ?? "" }, rawSource);
  const split = splitQuotesByPlacement(restoredAll);

  const topQuotes: TopQuoteCard[] = (item.quotes ?? []).map((orig, index) => {
    const restored = split.topQuotes[index];
    return {
      ...orig,
      text: (typeof restored?.text === "string" && restored.text ? restored.text : orig.text) || orig.preview || "",
    };
  });

  const inlineQuotes: InlineQuoteChip[] = (item.inlineQuotes ?? []).map((orig, index) => {
    const restored = split.inlineQuotes[index];
    return {
      ...orig,
      text: typeof restored?.text === "string" ? restored.text : orig.text || "",
    };
  });

  const rawBody = stripTrailingInputFilesBlock(rawSource).trim();
  const lines = rawBody ? rawBody.split("\n") : [];
  const consumedLineRanges: Array<readonly [number, number]> = [];
  for (const ref of item.quotes ?? []) {
    if (ref.rawLineRange && ref.rawLineRange.length === 2) {
      const [start, end] = ref.rawLineRange;
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= lines.length) {
        consumedLineRanges.push([start, end]);
      }
    }
  }

  let promptText = stripTrailingInputFilesBlock(item.text ?? "").trim();
  if (consumedLineRanges.length > 0) {
    const remainingLines = lines.filter((_, idx) => !consumedLineRanges.some(([start, end]) => idx >= start && idx < end));
    promptText = remainingLines.join("\n").trim();
  }

  return { promptText, topQuotes, inlineQuotes };
}

/* ---------- 3. OPT-012 左侧用户消息导览刻度栏模型（委托 protocol/conversation/user-message-nav.ts & windowed-transcript.ts） ---------- */

export const USER_MSG_NAV_MIN_COUNT = PROTOCOL_USER_MSG_NAV_MIN_COUNT;
export const USER_MSG_NAV_MIN_GUTTER_PX = PROTOCOL_USER_MSG_NAV_MIN_GUTTER_PX;
export const USER_MSG_NAV_GROUP_SIZE = PROTOCOL_USER_MSG_NAV_GROUP_SIZE;
export const USER_MSG_NAV_HOVER_DELAY_MS = PROTOCOL_USER_MSG_NAV_HOVER_DELAY_MS;
export const USER_MSG_NAV_FLASH_MS = PROTOCOL_USER_MSG_NAV_FLASH_MS;
export const USER_MSG_NAV_BOOKMARK_STORAGE_KEY = PROTOCOL_USER_MSG_NAV_BOOKMARK_STORAGE_KEY;

export interface UserMessageNavEntry {
  readonly id: string;
  readonly messageId: string;
  readonly turnId: string | null;
  readonly ordinal: number;
  readonly userPreview: string;
  readonly isFallbackPreview?: boolean;
  readonly replyPreview: string;
}

export interface UserMessageNavGroup {
  readonly key: string;
  readonly groupIndex: number;
  readonly startOrdinal: number;
  readonly endOrdinal: number;
  readonly label: string;
  readonly entries: readonly UserMessageNavEntry[];
}

export function shouldShowUserMessageNavRail(
  confirmedUserCount: number,
  leftGutterPx: number,
  options: { readonly isDesktopMain?: boolean; readonly enabled?: boolean } = {},
): boolean {
  if (options.enabled === false || options.isDesktopMain === false) return false;
  return confirmedUserCount >= USER_MSG_NAV_MIN_COUNT && leftGutterPx >= USER_MSG_NAV_MIN_GUTTER_PX;
}

function collapseNavPreview(text: string, maxChars: number): string {
  const clean = text
    .replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

/** 从已确认消息流提取 OPT-012 用户消息导览目录（严格排除 sending/queued/unknown 未确认项）。 */
export function extractUserMessageNavEntries(items: readonly TranscriptItem[]): UserMessageNavEntry[] {
  const confirmedUserIndices: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.role !== "user") continue;
    if (item.outcomeUnknown === true) continue;
    if (item.sendStatus && item.sendStatus !== "confirmed" && item.sendStatus !== "native_received") continue;
    confirmedUserIndices.push(i);
  }

  return confirmedUserIndices.map((idx, order) => {
    const userItem = items[idx]!;
    const nextUserIdx = confirmedUserIndices[order + 1] ?? items.length;
    let replyPreview = "";
    for (let j = idx + 1; j < nextUserIdx; j += 1) {
      const candidate = items[j];
      if (candidate?.role === "assistant" && candidate.text.trim()) {
        replyPreview = collapseNavPreview(candidate.text, 360);
      }
    }
    const fallbackLabel =
      userItem.media?.some(m => m.kind === "image") || userItem.attachments?.some(a => a.kind === "image" || a.kind === "staged-image")
        ? "[图片附件]"
        : userItem.media?.some(m => m.kind === "video")
          ? "[视频附件]"
          : userItem.attachments?.some(a => a.kind === "file" || a.kind === "folder") || (userItem.fileMentions?.length ?? 0) > 0
            ? "[文件附件]"
            : (userItem.quotes?.length ?? 0) > 0
              ? "[引用内容]"
              : "（空消息）";
    const rawPreview = collapseNavPreview(userItem.text, 240);
    const userPreview = rawPreview || fallbackLabel;
    return {
      id: userItem.turnId || userItem.id,
      messageId: userItem.id,
      turnId: userItem.turnId ?? null,
      ordinal: order + 1,
      userPreview,
      isFallbackPreview: !rawPreview,
      replyPreview,
    };
  });
}

/** 万级消息稳定密度分组器：直接委托 `protocol/conversation/windowed-transcript.ts::groupNavigationEntries`。 */
export function groupUserMessageNavEntries(entries: readonly UserMessageNavEntry[], groupSize = USER_MSG_NAV_GROUP_SIZE): UserMessageNavGroup[] {
  const safeSize = Number.isInteger(groupSize) && groupSize > 0 ? groupSize : USER_MSG_NAV_GROUP_SIZE;
  const groups = groupNavigationEntries(entries, { groupSize: safeSize });
  return groups.map((group: any) => {
    const slice = (group.entries ?? []) as readonly UserMessageNavEntry[];
    const first = slice[0];
    return {
      key: `nav-group:${group.groupIndex}:${first?.id ?? group.groupIndex}`,
      groupIndex: group.groupIndex,
      startOrdinal: group.startOrdinal,
      endOrdinal: group.endOrdinal,
      label: group.startOrdinal === group.endOrdinal ? String(group.startOrdinal) : `${group.startOrdinal}–${group.endOrdinal}`,
      entries: slice,
    };
  });
}

/* ---------- 4. 上下文压缩状态与手动解锁模型（委托 protocol/conversation/compaction.ts） ---------- */

export interface CompactionStateSnapshot {
  readonly state: "idle" | "pending" | "running" | "unknown";
  readonly receiptId?: string | null;
  readonly acknowledged?: boolean;
  readonly nativeConfirmed?: boolean;
  readonly deviceMismatch?: boolean;
  readonly deviceId?: string | null;
  readonly currentDeviceId?: string | null;
  readonly sendReason?: string | null;
  readonly invalid?: boolean;
  readonly recoveryUnavailable?: boolean;
  readonly receiptMissing?: boolean;
  readonly receiptState?: string | null;
  readonly recoveryState?: string | null;
  readonly message?: string;
}

export interface CompactionNativeCommandLike {
  readonly name?: string;
  readonly state?: string;
}

export interface ResolveCompactionBannerOptions {
  readonly showInProgressBanner?: boolean;
  readonly enforcePendingFeedbackReady?: boolean;
  readonly isClaude?: boolean;
  readonly nativeCommands?: readonly CompactionNativeCommandLike[] | null;
  readonly pendingFeedbackReady?: (record: CompactionStateSnapshot) => boolean;
}

export interface CompactionBannerModel {
  readonly visible: boolean;
  readonly tone: "info" | "warning";
  readonly text: string;
  readonly showCheckReceipt: boolean;
  readonly showReload: boolean;
  readonly showManualUnlock: boolean;
}

const HIDDEN_COMPACTION_BANNER: CompactionBannerModel = {
  visible: false,
  tone: "info",
  text: "",
  showCheckReceipt: false,
  showReload: false,
  showManualUnlock: false,
};

/**
 * 解析上下文压缩状态横幅（结合 `protocol/conversation/compaction.ts::compactionUnconfirmed`）。
 * 按 6072e9be6 恢复（LP-0549）：旧位置 assets/harness/features/conversation/compaction.js:180-239。
 * - 用户要求（2026-12-07）：彻底去除输入区正常压缩及与正文/占位符/按钮提示重复的横幅（不采用屏蔽方式），
 *   主会话与侧边会话统一复用此函数；仅在旧设备授权异常或回执结果未知/待确认需要人工核对解锁时渲染恢复横幅。（LP-0549 按 6072e9be6 恢复）
 * - 用户要求：Claude 已受理、尚未开始不是异常，空闲多久都不提示；真实结果未知或授权异常仍保留恢复入口。（LP-0549 按 6072e9be6 恢复）
 */
export function resolveCompactionBannerState(
  compaction: CompactionStateSnapshot | null | undefined,
  options: ResolveCompactionBannerOptions = {},
): CompactionBannerModel {
  if (!compaction || compaction.state === "idle") {
    return HIDDEN_COMPACTION_BANNER;
  }
  const unavailable = Boolean(
    compaction.deviceMismatch || (compaction.deviceId && compaction.currentDeviceId && compaction.deviceId !== compaction.currentDeviceId),
  );
  if (unavailable) {
    const defaultText = compaction.sendReason
      ? `${compaction.sendReason}不会自动重发压缩请求。`
      : "压缩回执属于旧设备授权，不会自动重发压缩请求；请重新读取或在本机核对后人工解除锁定。";
    return {
      visible: true,
      tone: "warning",
      text: compaction.message || defaultText,
      showCheckReceipt: false,
      showReload: true,
      showManualUnlock: true,
    };
  }
  // 用户要求：Claude 已受理、尚未开始不是异常，空闲多久都不提示；真实结果未知或授权异常仍保留恢复入口。（LP-0549 按 6072e9be6 恢复）
  if (
    options.isClaude === true &&
    compaction.state === "pending" &&
    options.nativeCommands?.some(command => command?.name === "compact" && command?.state === "pending")
  ) {
    return HIDDEN_COMPACTION_BANNER;
  }
  const enforceFeedbackGate = options.enforcePendingFeedbackReady === true || options.showInProgressBanner === false;
  const feedbackReady =
    typeof options.pendingFeedbackReady === "function" ? options.pendingFeedbackReady(compaction) : Boolean(protocolPendingFeedbackReady(compaction));
  const awaitingReceipt = compaction.state === "unknown" || (compaction.state === "pending" && !compaction.acknowledged && !compaction.nativeConfirmed);
  if (awaitingReceipt) {
    if (enforceFeedbackGate && !feedbackReady) {
      return HIDDEN_COMPACTION_BANNER;
    }
    if (compaction.state === "unknown") {
      return {
        visible: true,
        tone: "warning",
        text: compaction.message || "压缩结果仍待确认，不会自动重发压缩请求；请查回执、重新读取或在本机核对后手动解锁。",
        showCheckReceipt: Boolean(compaction.receiptId),
        showReload: true,
        showManualUnlock: true,
      };
    }
    return {
      visible: true,
      tone: "warning",
      text: compaction.message || "正在确认压缩结果。",
      showCheckReceipt: Boolean(compaction.receiptId),
      showReload: true,
      showManualUnlock: false,
    };
  }
  if (options.showInProgressBanner === false) {
    return HIDDEN_COMPACTION_BANNER;
  }
  const protocolState = {
    state: compaction.state === "running" ? "active" : compaction.state,
    receiptId: compaction.receiptId ?? null,
    acknowledged: compaction.acknowledged,
    nativeConfirmed: compaction.nativeConfirmed,
    deviceMismatch: compaction.deviceMismatch,
  };
  if (compaction.state === "running" || compactionInProgress(protocolState) || options.showInProgressBanner) {
    return {
      visible: true,
      tone: "info",
      text: compaction.message || "正在压缩上下文，完成后自动继续。",
      showCheckReceipt: false,
      showReload: true,
      showManualUnlock: false,
    };
  }
  return HIDDEN_COMPACTION_BANNER;
}
