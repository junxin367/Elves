// Elves 工作区根视图纯数据投影与只读加载器工厂（零 React 组件依赖）：
// 负责将 stores 原始状态投影为 ConversationPane / WorkspaceSidebar 数据结构，并提供 ReaderTabLoaders 装配。

import { taskNoticeText } from "../../../../assets/harness/background-tasks.js";
import { canForkOrRewind } from "../../../../assets/harness/core/action-guards.js";
import { buildTaskActionDescriptors, describeTaskObject, describeToolOutputPipeline } from "../../../../assets/harness/core/object-capabilities.js";
import { formatReasoningEffortLabel } from "../../../../assets/harness/display-labels.js";
import { extractEditableQuotesFromItem, formatQuotesForCopy } from "../../../../assets/harness/features/quotes/model.js";
import { formatDateTime, formatDurationMs, formatTokenCount } from "../../../../assets/harness/format.js";
import { COMMAND_SKILL_NAME_RE, canonicalSkillPathKey, resolveMessageSkillPath, skillVisibleName } from "../../../../assets/harness/skill-path.js";
import { stripDiffFileHeaders } from "../engines/diff/pierreDiff";
import { stripGoalSentinelForDisplay } from "../engines/markdown/markdown";
import { mcpToolApprovalPresentation } from "../protocol/approval-state";
import { resolveSessionSkillList } from "../protocol/composer/composer-rules";
import { modelCatalogByKey, models as protocolModels } from "../protocol/composer/options-state";
import { pendingFeedbackReady } from "../protocol/composer/send-state";
import {
  globalSkillChoices as protocolGlobalSkillChoices,
  skillCatalogs as protocolSkillCatalogs,
  skillChoices as protocolSkillChoices,
  skillScope as protocolSkillScope,
  skillScopeKey as protocolSkillScopeKey,
} from "../protocol/composer/skill-catalog";
import { resolveSkillTargetContext as protocolResolveSkillTargetContext } from "../protocol/composer/skill-context";
import { COMPACTION_COPY, compactionQueueSendReason } from "../protocol/conversation/compaction";
import { isVirtualSentTurn } from "../protocol/conversation/live-store";
import { readMainSessionState } from "../protocol/core/pane-registry";
import { transcriptEventTypes as PROTOCOL_TRANSCRIPT_EVENT_TYPES } from "../protocol/conversation/history-state";
import { enrichTurnTranscriptEvents as protocolEnrichTurnTranscriptEvents } from "../protocol/conversation/transcript-events";
import { nativeTurnErrorTexts as protocolNativeTurnErrorTexts } from "../protocol/conversation/turn-error";
import { goalComposerAction } from "../protocol/goal/state";
import { claudeTurnAwaitingStart, finalMessageIndex as protocolFinalMessageIndex } from "../protocol/messages/activity-state";
import {
  isSubagentItem as protocolIsSubagentItem,
  subagentName as protocolSubagentName,
  subagentPresentation as protocolSubagentPresentation,
  subagentTool as protocolSubagentTool,
} from "../protocol/messages/subagents";
import { queueMessageDisplayPrompt, queuedEditActions } from "../protocol/queue/state";
import {
  antigravityThreadId,
  anyBackendConnected as protocolAnyBackendConnected,
  approvalsAllowed as protocolApprovalsAllowed,
  backendAvailableFor as protocolBackendAvailableFor,
  backendConnected as protocolBackendConnected,
  claudeThreadId,
  conversationBackend as protocolConversationBackend,
  isAntigravity as protocolIsAntigravity,
  isClaude as protocolIsClaude,
  isTransportConnected as protocolIsTransportConnected,
  validRelatedThreadId,
} from "../protocol/session/capabilities";
import { currentThreadDisplay } from "../protocol/session/thread-cache";
// 禁止经由 ../stores barrel 值导入，避免与 stores/receiptStore.ts -> conversationModel.ts -> messageEditDraftModel.ts 形成循环初始化（TDZ / workspaceStores.receipt 为 undefined）
import {
  type ConfirmedMessageRecord,
  type PendingReceiptEntry,
  type ReceiptApprovalEntry,
  type ReceiptQuestionEntry,
  isQueueMessageInTranscript,
  reconcileConfirmedMessages,
} from "../stores/receiptStore";
import type { SidebarState } from "../stores/sessionStore";
import type { ThreadQueueMessage, ThreadTurnItem, ThreadTurnRecord } from "../stores/threadLiveStore";
import { claudeRewindDialogText } from "./conversation/approvalDialogHelpers";
import { type ApprovalNativeDialogInfo, type ApprovalNativeDialogOption, resolveNativeDialogTitle } from "./conversation/approvalElicitationModel";
import {
  type ActivityBlockEntry,
  type ActivityDisplayState,
  type ToolResultPart,
  computeActivityDisplayTransition,
  detectSkillReadInfo,
  extractCommandText,
  extractToolResultParts,
  flushPendingActivityTransition,
  formatViewInNativeClientClause,
  genericToolPresentation,
  isGenericToolFailed,
  splitActivityBlocks,
  summarizeActivitySteps,
} from "./conversation/conversationModel";
import { CONTROLLER_HANDLED_LOAD } from "./reader/readerTypes";
import { splitQuestionOptionDisplay } from "../protocol/elicitation-form";
import type { QuestionOptionDisplay } from "./conversation/ConversationDockStage";
import { isRetryableTurnError } from "./conversation/turnErrorModel";
import type {
  ActivityStepItem,
  ActivityStepStatus,
  ApprovalRequestItem,
  ComposerAttachmentRef,
  ConversationBackend,
  ElicitationFieldKind,
  ElicitationRequestItem,
  FileMentionChip,
  InlineQuoteChip,
  MessageQuoteSelectionPayload,
  NewChatProjectOption,
  PendingReceiptItem,
  QueueDisplayItem,
  QuestionFieldItem,
  QuestionRequestItem,
  SkillChip,
  TopQuoteCard,
  TranscriptEditedFileEntry,
  TranscriptErrorPayload,
  TranscriptItem,
  TranscriptMediaAsset,
  TranscriptSubagentInfo,
  TurnPlanStep,
  TurnPlanStepStatus,
} from "./conversation/index";
import type { ExtendedTranscriptItem, QuestionReplyEntry, ReconnectingStatusInfo, UserMissingImagePlaceholder } from "./conversation/UserMessageLayers";
import type { ReaderBackgroundTaskItem, ReaderScopedLoadContext, ReaderTabLoaders } from "./reader/index";
import { useReaderStore } from "./reader/readerStore";
import type { QuestionAnswerMap } from "./runtime/approvalController";
import type { ComposerDraftPayload } from "./runtime/composerController";
import type { ReaderController } from "./runtime/readerController";
import type { DesktopPreviewTarget } from "./runtime/useWorkspaceRuntime";
import type { SidebarProjectEntry, SidebarThreadEntry } from "./shell/index";
import { projectAntigravityTaskProgress, projectTurnTimelineWaves } from "./turnWaveProjector";
import { clearAllWaveWatermarksForTest, clearWaveWatermarksForThread, readTurnWaveWatermarks, registerWaveWatermarkPurgeListener } from "./waveLifecycleModel";

export type ActivityExtraBodyEntry =
  | {
      readonly kind: "commentary";
      readonly id: string;
      readonly text: string;
      readonly streaming?: boolean;
      readonly remoteImages?: readonly Record<string, unknown>[];
      readonly remoteVideos?: readonly Record<string, unknown>[];
    }
  | {
      readonly kind: "subagent";
      readonly id: string;
      readonly subagent: TranscriptSubagentInfo;
    }
  | {
      readonly kind: "error";
      readonly id: string;
      readonly message: string;
      readonly additionalDetails?: string;
      readonly errorPayload?: TranscriptErrorPayload;
      readonly reconnectingStatus?: ReconnectingStatusInfo;
    };

export type ActivityBodyEntry = { readonly kind: "step"; readonly step: ActivityStepItem } | ActivityExtraBodyEntry;

export type MixedActivityRenderBlock = ActivityBlockEntry | { readonly kind: "extra"; readonly id: string; readonly entry: ActivityExtraBodyEntry };

declare module "./conversation/activityStreamModel" {
  interface ActivityStepItem {
    /** 服务端已截取输出标志（LP-0637 按 6072e9be6 恢复，驱动 ToolOutputViews / ActivityGroup 显示 truncatedNote） */
    readonly backendTruncated?: boolean;
    /** 服务端输出摘要或截断提示文案（LP-0637 按 6072e9be6 恢复） */
    readonly outputSummary?: string;
  }
}

declare module "./conversation/conversationCoreModel" {
  interface TranscriptErrorPayload {
    /** 标记该错误为过程/行内错误（旧 renderActivityErrorItem / .activity-error-row），与轮次终态 turn-error-notice 区分（LP-0097 按 6072e9be6 恢复） */
    readonly isActivityError?: boolean;
    readonly localFallback?: boolean;
  }

  interface TranscriptItem {
    /** 活动组按原始时间线排布的混合条目（步骤 / 过程说明 commentary / 子智能体 / 中段错误），用于还原 v0.1.3 活动组归并（UIP-0127、UIP-0128、UIP-0129） */
    readonly activityEntries?: readonly ActivityBodyEntry[];
    /** 活动组是否可折叠（false 时保持展开、隐藏箭头与底线，对齐 activity.js:405-420） */
    readonly activityCollapsible?: boolean;
    /** 活动组是否显示顶部摘要行（false 时为 activity-continuation 续接组，对齐 history-view.js:620-626） */
    readonly activityShowSummary?: boolean;
    /** 运行中活动组计时起点毫秒时间戳（用于 1s 实时跳秒展示“已处理 X秒”，UIP-0126） */
    readonly activityStartedAtMs?: number | null;
    /** 活动组摘要显式覆盖文案（如等待 Claude 启动时的“已接收，等待 Claude 开始”） */
    readonly activitySummaryLabel?: string | null;
    /** 活动组归并原始工作条目数（供摘要 aria-label 播报） */
    readonly activityWorkCount?: number;
    /** 该活动段是否位于整轮时间线最末尾且可承接空窗「正在思考」（避免同轮被压缩/模型切换等事件拆分后前置已完成段误亮） */
    readonly activityOwnsLiveTail?: boolean;
    /** 标记该助手消息属于中间过程说明/活动组内正文（不渲染底部操作栏，UIP-0128） */
    readonly isCommentary?: boolean;
    /** 活动组稳定 DOM 键（对齐 activity.js:359，区分 history-load-pending 与 pending-thinking，LP-0051） */
    readonly activityKey?: string;
    /** 底部存在 pendingSteering 气泡时抑制上方“正在思考”流光，仅保留真实进行中工具进度（LP-0051） */
    readonly activityDeferWorkingBelow?: boolean;
    /** 运行中轮次的末段活动组（且尚无最终正文）预留底部工作行高度，避免下一段思考流光把过程说明往上顶（UI-018） */
    readonly activityReserveTrailingWorkSlot?: boolean;
    /** 第一个字画出来之前要不要在正文行里放“正在思考”，以及它上面是用户消息还是摘要行（位置要和活动组里那一行重合） */
    readonly thinkingLine?: "after-user" | "after-summary";
    /** 这一轮还没有任何步骤，只显示“已处理 / 用时”这一行 */
    readonly activitySummaryOnly?: boolean;
    /** 绑定至该活动组的轮次较早过程记录分页参数（LP-0617 / LP-0051） */
    readonly activityHistoryLoad?: { readonly turnId: string; readonly cursor: string };
    /** 轮次终态提示（Claude 原生未回复/撤回提示与轮次中断“已停止”，LP-0563） */
    readonly turnEndNote?: {
      readonly text: string;
      readonly nativeInterruptionId?: string;
      readonly nativeInterruptionTitle?: string;
    };
    /** 用户消息客户端身份字段，供发送计时匹配真实 DOM 渲染节点（LP-0052 按 6072e9be6 恢复） */
    readonly clientId?: string;
    readonly clientUserMessageId?: string;
    readonly serverClientUserMessageId?: string;
  }
}

// 按 v0.1.3 基线还原（UIP-0127 / activity.js:438-473）：连续命令/工具/思考归并为 command-group，中间过程说明（commentary）与子智能体按原始时间线穿插在 .activity-body 内。
export function splitMixedActivityBlocks(
  entries: readonly ActivityBodyEntry[] | undefined,
  fallbackSteps: readonly ActivityStepItem[],
): readonly MixedActivityRenderBlock[] {
  if (!entries) return splitActivityBlocks(fallbackSteps);
  const out: MixedActivityRenderBlock[] = [];
  let stepRun: ActivityStepItem[] = [];
  let runSeq = 0;
  const flushSteps = () => {
    if (stepRun.length === 0) return;
    const blocks = splitActivityBlocks(stepRun);
    runSeq += 1;
    for (const block of blocks) {
      out.push({ ...block, id: `run-${runSeq}-${block.id}` });
    }
    stepRun = [];
  };
  for (const entry of entries) {
    if (entry.kind === "step") {
      stepRun.push(entry.step);
      continue;
    }
    flushSteps();
    out.push({ kind: "extra", id: `${entry.kind}-${entry.id}`, entry });
  }
  flushSteps();
  return out;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraftPayload = {
  text: "",
  fileMentions: [],
  skills: [],
  inlineQuotes: [],
  quotes: [],
  attachments: [],
  goalMode: false,
  scheduledAtMs: null,
};

export const readNonEmptyString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export function inferConversationBackend(raw?: string | null, threadId?: string | null): ConversationBackend {
  if (raw === "claude" || raw === "antigravity" || raw === "codex") return raw;
  if (threadId && /^claude[-:]/i.test(threadId)) return "claude";
  if (threadId && /^(?:antigravity|agy)[-:]/i.test(threadId)) return "antigravity";
  return "codex";
}

function readItemText(item: ThreadTurnItem): string {
  const direct = readNonEmptyString(item.text) ?? readNonEmptyString(item.prompt) ?? readNonEmptyString(item.message);
  if (direct || !Array.isArray(item.content)) return direct ?? "";
  const parts = item.content.map(part => (typeof part === "string" ? part : (readNonEmptyString((part as { text?: unknown } | null)?.text) ?? "")));
  return parts.filter(Boolean).join("\n");
}

function normalizeActivityStatus(rawStatus: unknown): ActivityStepStatus {
  if (rawStatus === "inProgress" || rawStatus === "running") return "running";
  if (rawStatus === "failed" || rawStatus === "error") return "failed";
  if (rawStatus === "interrupted" || rawStatus === "cancelled") return "interrupted";
  if (rawStatus === "completed" || rawStatus === "done") return "completed";
  return "completed";
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) out.push(entry);
    else if (entry && typeof entry === "object") {
      const txt = readNonEmptyString((entry as { text?: unknown }).text);
      if (txt) out.push(txt);
    }
  }
  return out;
}

// 按 v0.1.3 基线还原（UIP-0156、UIP-0294 / items.js:70-73）：非 data:/inline: 源路径提取末尾文件名，内联资源不暴露内部 ID（桌面与手机共用）
export function deriveMediaFileName(source: string | undefined): string | undefined {
  if (!source || /^(?:data|inline):/iu.test(source)) return undefined;
  const trimmed = source.split(/[?#]/, 1)[0]?.replace(/[\\/]+$/, "") ?? "";
  const fileName = trimmed.split(/[\\/]/).at(-1)?.trim();
  return fileName || undefined;
}

function projectUserMedia(raw: ThreadTurnItem): TranscriptMediaAsset[] {
  const rec = raw as Record<string, unknown>;
  const media: TranscriptMediaAsset[] = [];
  const coveredUrls = new Set<string>();
  const remoteImages = Array.isArray(rec.remoteImages) ? rec.remoteImages : Array.isArray(rec.images) ? rec.images : [];
  for (let i = 0; i < remoteImages.length; i++) {
    const img = remoteImages[i] as Record<string, unknown> | null;
    if (!img || typeof img !== "object") continue;
    const url = readNonEmptyString(img.url) ?? readNonEmptyString(img.dataUrl) ?? readNonEmptyString(img.src);
    if (!url) continue;
    coveredUrls.add(url);
    const source = readNonEmptyString(img.source) ?? readNonEmptyString(img.localPath) ?? readNonEmptyString(img.path);
    if (source) coveredUrls.add(source);
    const derivedName = deriveMediaFileName(source);
    const explicitName = readNonEmptyString(img.name);
    media.push({
      id: readNonEmptyString(img.id) ?? source ?? `${raw.id}-img-${i}`,
      kind: "image",
      url,
      alt: explicitName ?? readNonEmptyString(img.alt) ?? derivedName ?? "图片附件",
      mime: readNonEmptyString(img.mime),
      source,
      name: explicitName ?? derivedName,
    });
  }
  if (Array.isArray(raw.content)) {
    for (let i = 0; i < raw.content.length; i++) {
      const part = raw.content[i];
      if (!part || typeof part !== "object") continue;
      const contentRec = part as Record<string, unknown>;
      if (contentRec.type !== "image" && contentRec.type !== "localImage") continue;
      const url = readNonEmptyString(contentRec.url) ?? readNonEmptyString(contentRec.path);
      if (!url || coveredUrls.has(url) || !DIRECT_PREVIEWABLE_IMAGE_URL_RE.test(url)) continue;
      coveredUrls.add(url);
      const explicitName = readNonEmptyString(contentRec.name);
      const derivedName = deriveMediaFileName(url);
      media.push({
        id: `${raw.id}-content-img-${i}`,
        kind: "image",
        url,
        alt: explicitName ?? derivedName ?? "图片附件",
        mime: readNonEmptyString(contentRec.mime),
        source: url,
        name: explicitName ?? derivedName,
      });
    }
  }
  const remoteVideos = Array.isArray(rec.remoteVideos) ? rec.remoteVideos : [];
  for (let i = 0; i < remoteVideos.length; i++) {
    const vid = remoteVideos[i] as Record<string, unknown> | null;
    if (!vid || typeof vid !== "object") continue;
    const url = readNonEmptyString(vid.url) ?? readNonEmptyString(vid.src);
    if (!url) continue;
    const source = readNonEmptyString(vid.source) ?? readNonEmptyString(vid.localPath) ?? readNonEmptyString(vid.path);
    const derivedName = deriveMediaFileName(source);
    const explicitName = readNonEmptyString(vid.name);
    media.push({
      id: readNonEmptyString(vid.id) ?? source ?? `${raw.id}-vid-${i}`,
      kind: "video",
      url,
      alt: explicitName ?? derivedName ?? "视频附件",
      // V-01：服务端下发封面字段为 poster，兼容回退 posterUrl
      posterUrl: readNonEmptyString(vid.poster) ?? readNonEmptyString(vid.posterUrl),
      mime: readNonEmptyString(vid.mime),
      source,
      name: explicitName ?? derivedName,
    });
  }
  return media;
}

function readRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
}

const EDITED_FILE_DIFF_LIMIT = 1_048_576;
const EDITED_FILE_CHANGE_LIMIT = 4_096;
const EDITED_FILE_LINE_DIFF_LIMIT = 4_000_000;

interface EditedFileLineStats {
  additions: number;
  deletions: number;
}

interface ParsedDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  oldSeen: number;
  newSeen: number;
  additions: number;
  deletions: number;
  readonly lines: string[];
}

interface ParsedDiffFile {
  oldPath: string;
  newPath: string;
  readonly hunks: ParsedDiffHunk[];
  valid: boolean;
  isBinary: boolean;
  isRename: boolean;
  isCopy: boolean;
  isCreate: boolean;
  isDelete: boolean;
  oldMode: boolean;
  newMode: boolean;
}

interface EditedFilePatchEntry {
  readonly kind: "add" | "delete" | "update";
  readonly path: string;
  readonly diff: string;
  readonly explicitStats?: EditedFileLineStats;
}

type MergedPatchStateEntry = string | { readonly start: number; readonly count: number };

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function editedFileStatus(value: unknown): string {
  return String(typeof value === "string" ? value : ((value as { type?: unknown } | null)?.type ?? "")).toLowerCase();
}

function editedFilePathKey(pathValue: string): string {
  const normalized = String(pathValue || "")
    .trim()
    .replace(/\\/g, "/");
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function editedFileDisplayPath(pathValue: string, cwdOverride?: string): string {
  const normalized = String(pathValue || "")
    .trim()
    .replace(/\\/g, "/");
  const rawCwd = String(cwdOverride || "")
    .trim()
    .replace(/\\/g, "/");
  if (!normalized || !rawCwd) return String(pathValue || "").trim();
  const cwd = rawCwd.replace(/\/+$/, "");
  const windows = /^[a-z]:\//i.test(normalized) && /^[a-z]:(?:\/|$)/i.test(cwd);
  const comparedPath = windows ? normalized.toLowerCase() : normalized;
  const comparedCwd = windows ? cwd.toLowerCase() : cwd;
  const prefix = comparedCwd === "/" ? "/" : `${comparedCwd}/`;
  return comparedPath.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

const EDITED_FILES_OPEN_STATE_MAX_CARDS = 256;
const editedFilesOpenStateByCard = new Map<string, Set<string>>();

/** 按 6072e9be6 恢复（LP-0004）：旧位置 assets/harness/features/messages/edited-files.js:10-15；复用路径键供已编辑文件卡跨虚拟列表卸载保留展开态。 */
export function editedFilePathKeyForCard(pathValue: string): string {
  return editedFilePathKey(pathValue);
}

/** 按 6072e9be6 恢复（LP-0004）：旧位置 assets/harness/features/messages/edited-files.js:31-37；将文件变更类型映射为中文标签。 */
export function editedFileKindLabel(kind: unknown): string {
  const value = editedFileStatus(kind);
  if (value === "add" || value === "create" || value === "created") return "新增";
  if (value === "delete" || value === "remove" || value === "deleted") return "删除";
  if (value === "move" || value === "rename" || value === "renamed") return "移动";
  return "修改";
}

export function buildEditedFilesCardKey(files: readonly TranscriptEditedFileEntry[], cardKey?: string): string {
  if (cardKey && cardKey.trim()) return cardKey.trim();
  return files.map(file => `${editedFilePathKey(file.path)}:${file.records?.length ?? 0}:${file.additions ?? ""}:${file.deletions ?? ""}`).join("\u001f");
}

export function readPersistedEditedFilesOpenKeys(effectiveCardKey: string): Set<string> {
  const existing = editedFilesOpenStateByCard.get(effectiveCardKey);
  if (!existing) return new Set();
  editedFilesOpenStateByCard.delete(effectiveCardKey);
  editedFilesOpenStateByCard.set(effectiveCardKey, existing);
  return new Set(existing);
}

export function writePersistedEditedFilesOpenKeys(effectiveCardKey: string, nextOpen: Set<string>): void {
  if (nextOpen.size === 0) {
    editedFilesOpenStateByCard.delete(effectiveCardKey);
    return;
  }
  editedFilesOpenStateByCard.delete(effectiveCardKey);
  editedFilesOpenStateByCard.set(effectiveCardKey, new Set(nextOpen));
  while (editedFilesOpenStateByCard.size > EDITED_FILES_OPEN_STATE_MAX_CARDS) {
    const oldestKey = editedFilesOpenStateByCard.keys().next().value;
    if (oldestKey === undefined) break;
    editedFilesOpenStateByCard.delete(oldestKey);
  }
}

/** 仅供回归测试模拟虚拟列表卸载前的文件行展开状态写入。 */
export function setEditedFileRowOpenStateForTest(files: readonly TranscriptEditedFileEntry[], filePath: string, open: boolean, cardKey?: string): void {
  const effectiveCardKey = buildEditedFilesCardKey(files, cardKey);
  const pathKey = editedFilePathKey(filePath);
  const next = readPersistedEditedFilesOpenKeys(effectiveCardKey);
  if (open) next.add(pathKey);
  else next.delete(pathKey);
  writePersistedEditedFilesOpenKeys(effectiveCardKey, next);
}

/** 仅供回归测试清理模块级文件行展开状态缓存。 */
export function clearEditedFilesOpenStateForTest(): void {
  editedFilesOpenStateByCard.clear();
}

// 用户要求（2026-12-17）：会话内联 Diff 展示同样去除 diff --git / index / --- / +++ 等文件头信息，仅保留差异块与代码正文。
// 按 6072e9be6 恢复（LP-0004）：旧位置 assets/harness/features/messages/edited-files.js:479-485；按操作顺序输出「记录 N · 类型」与空差异兜底文案。
export function formatEditedFileRecordsText(file: TranscriptEditedFileEntry): string {
  const records =
    Array.isArray(file.records) && file.records.length > 0 ? file.records : [{ kind: file.kind, diff: typeof file.diff === "string" ? file.diff : "" }];
  return records
    .map((record, index) => {
      const kindText = editedFileKindLabel(record.kind ?? file.kind);
      const label = records.length > 1 ? `记录 ${index + 1} · ${kindText}` : kindText;
      const rawDiff = typeof record.diff === "string" ? stripDiffFileHeaders(record.diff).trimEnd() : "";
      return `${label}\n${rawDiff || "该次修改未提供差异内容。"}`;
    })
    .join("\n\n");
}

function editedFilePatchKind(raw: unknown): "add" | "delete" | "update" | "" {
  const value = editedFileStatus(raw);
  if (value === "add" || value === "create" || value === "created") return "add";
  if (value === "delete" || value === "remove" || value === "deleted") return "delete";
  return value === "update" ? "update" : "";
}

function editedFileContentLines(value: string): string[] {
  const lines = String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function unquoteGitDiffPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  return raw.slice(1, -1).replace(/\\([\\"tnr])/g, (_, ch: string) => {
    if (ch === "t") return "\t";
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    return ch;
  });
}

function editedFileDiffPath(value: string): string {
  const raw = unquoteGitDiffPath(
    String(value || "")
      .trim()
      .split("\t", 1)[0] ?? "",
  );
  if (raw === "/dev/null") return "";
  return raw.replace(/^[ab]\//, "");
}

// 按 v0.1.3 基线还原（UIP-0130 / edited-files.js:43-323）：支持 turn.diff、add/delete 纯内容、空 diff 与多补丁 LCS 净增删行统计。
function parseEditedFileDiff(value: string, fallbackPath = ""): ParsedDiffFile[] | null {
  if (typeof value !== "string" || value.length > EDITED_FILE_DIFF_LIMIT) return null;
  const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  const state: { file: ParsedDiffFile | null; hunk: ParsedDiffHunk | null } = { file: null, hunk: null };
  const startFile = () => {
    state.file = {
      oldPath: "",
      newPath: "",
      hunks: [],
      valid: true,
      isBinary: false,
      isRename: false,
      isCopy: false,
      isCreate: false,
      isDelete: false,
      oldMode: false,
      newMode: false,
    };
  };
  const finishHunk = () => {
    if (!state.hunk || !state.file) return;
    if (state.hunk.oldSeen !== state.hunk.oldLines || state.hunk.newSeen !== state.hunk.newLines) state.file.valid = false;
    state.hunk = null;
  };
  const finishFile = () => {
    if (!state.file) return;
    finishHunk();
    if (state.file.hunks.length > 0 || state.file.oldPath || state.file.newPath || state.file.isBinary) files.push(state.file);
    state.file = null;
  };
  const startHunk = (line: string): boolean => {
    if (!state.file) return false;
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) return false;
    const nextHunk: ParsedDiffHunk = {
      oldStart: Number(match[1]),
      oldLines: match[2] == null ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newLines: match[4] == null ? 1 : Number(match[4]),
      oldSeen: 0,
      newSeen: 0,
      additions: 0,
      deletions: 0,
      lines: [],
    };
    if (![nextHunk.oldStart, nextHunk.oldLines, nextHunk.newStart, nextHunk.newLines].every(Number.isSafeInteger)) state.file.valid = false;
    state.file.hunks.push(nextHunk);
    state.hunk = nextHunk;
    return true;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("diff --git ")) {
      finishFile();
      startFile();
      continue;
    }
    if (!state.file && (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@ "))) startFile();
    const currentFile = state.file;
    if (!currentFile) continue;
    const currentHunk = state.hunk;
    if (currentHunk) {
      if (line.startsWith("@@ ")) {
        finishHunk();
        if (!startHunk(line)) currentFile.valid = false;
      } else if (line.startsWith("\\")) {
        currentHunk.lines.push(line);
      } else if (line[0] === " " || line[0] === "+" || line[0] === "-") {
        currentHunk.lines.push(line);
        if (line[0] === " ") {
          currentHunk.oldSeen += 1;
          currentHunk.newSeen += 1;
        } else if (line[0] === "+") {
          currentHunk.newSeen += 1;
          currentHunk.additions += 1;
        } else {
          currentHunk.oldSeen += 1;
          currentHunk.deletions += 1;
        }
      } else if (currentHunk.oldSeen === currentHunk.oldLines && currentHunk.newSeen === currentHunk.newLines) {
        finishHunk();
        index -= 1;
      } else {
        currentFile.valid = false;
      }
      continue;
    }
    if (startHunk(line)) continue;
    if (line.startsWith("--- ")) currentFile.oldPath = editedFileDiffPath(line.slice(4));
    else if (line.startsWith("+++ ")) currentFile.newPath = editedFileDiffPath(line.slice(4));
    else if (line.startsWith("new file mode ")) currentFile.isCreate = true;
    else if (line.startsWith("deleted file mode ")) currentFile.isDelete = true;
    else if (line.startsWith("rename from ") || line.startsWith("rename to ")) currentFile.isRename = true;
    else if (line.startsWith("copy from ") || line.startsWith("copy to ")) currentFile.isCopy = true;
    else if (line.startsWith("old mode ")) currentFile.oldMode = true;
    else if (line.startsWith("new mode ")) currentFile.newMode = true;
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") currentFile.isBinary = true;
  }
  finishFile();
  if (files.length === 0 && fallbackPath && !value.trim()) {
    startFile();
    if (state.file) {
      state.file.oldPath = fallbackPath;
      state.file.newPath = fallbackPath;
    }
    finishFile();
  }
  return files;
}

function addEditedFileStats(statistics: Map<string, EditedFileLineStats>, pathValue: string, additions: number, deletions: number) {
  const key = editedFilePathKey(pathValue);
  if (!key || !Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions) || additions < 0 || deletions < 0) return;
  const current = statistics.get(key);
  if (current) {
    current.additions += additions;
    current.deletions += deletions;
  } else {
    statistics.set(key, { additions, deletions });
  }
}

function computeEditedFileDiffStatistics(value: string, fallbackPath = ""): Map<string, EditedFileLineStats> {
  const statistics = new Map<string, EditedFileLineStats>();
  const files = parseEditedFileDiff(value, fallbackPath);
  if (!files) return statistics;
  for (const file of files) {
    if (!file.valid || file.isBinary) continue;
    const pathValue = file.newPath || file.oldPath || fallbackPath;
    const additions = file.hunks.reduce((total, entry) => total + entry.additions, 0);
    const deletions = file.hunks.reduce((total, entry) => total + entry.deletions, 0);
    addEditedFileStats(statistics, pathValue, additions, deletions);
  }
  return statistics;
}

function computeDirectPatchStats(patch: EditedFilePatchEntry): EditedFileLineStats | null {
  if (patch.explicitStats) return patch.explicitStats;
  if (patch.kind === "add") return { additions: editedFileContentLines(patch.diff).length, deletions: 0 };
  if (patch.kind === "delete") return { additions: 0, deletions: editedFileContentLines(patch.diff).length };
  const files = parseEditedFileDiff(patch.diff, patch.path);
  if (!files || files.length !== 1 || !files[0]!.valid || files[0]!.isBinary) return null;
  return {
    additions: files[0]!.hunks.reduce((total, entry) => total + entry.additions, 0),
    deletions: files[0]!.hunks.reduce((total, entry) => total + entry.deletions, 0),
  };
}

function splitMergedPatchState(state: MergedPatchStateEntry[], offset: number): number | null {
  if (offset < 0) return null;
  let remaining = offset;
  for (let index = 0; index < state.length; index += 1) {
    if (remaining === 0) return index;
    const entry = state[index]!;
    const count = typeof entry === "string" ? 1 : entry.count;
    if (remaining < count && typeof entry !== "string") {
      state.splice(index, 1, { start: entry.start, count: remaining }, { start: entry.start + remaining, count: entry.count - remaining });
      return index + 1;
    }
    remaining -= count;
  }
  return remaining === 0 ? state.length : null;
}

function computeLineChangeDelta(before: readonly string[], after: readonly string[]): EditedFileLineStats | null {
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start += 1;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  const oldLines = before.slice(start, beforeEnd);
  const newLines = after.slice(start, afterEnd);
  if (oldLines.length * newLines.length > EDITED_FILE_LINE_DIFF_LIMIT) return null;
  const common = new Uint32Array(newLines.length + 1);
  for (const oldLine of oldLines) {
    let diagonal = 0;
    for (let index = 1; index <= newLines.length; index += 1) {
      const above = common[index]!;
      common[index] = oldLine === newLines[index - 1] ? diagonal + 1 : Math.max(above, common[index - 1]!);
      diagonal = above;
    }
  }
  const shared = common[newLines.length]!;
  return { additions: newLines.length - shared, deletions: oldLines.length - shared };
}

function computeMergedPatchStats(patches: readonly EditedFilePatchEntry[]): EditedFileLineStats | null {
  const parsed: ParsedDiffFile[] = [];
  for (const patch of patches) {
    if (patch.explicitStats) return null;
    if (patch.kind === "add") {
      const contentLines = editedFileContentLines(patch.diff);
      parsed.push({
        oldPath: "",
        newPath: patch.path,
        valid: true,
        isCreate: true,
        isDelete: false,
        isBinary: false,
        isRename: false,
        isCopy: false,
        oldMode: false,
        newMode: false,
        hunks: [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: contentLines.length,
            oldSeen: 0,
            newSeen: contentLines.length,
            additions: contentLines.length,
            deletions: 0,
            lines: contentLines.map(line => `+${line}`),
          },
        ],
      });
      continue;
    }
    if (patch.kind !== "update") return null;
    const files = parseEditedFileDiff(patch.diff, patch.path);
    if (!files || files.length !== 1 || !files[0]!.valid) return null;
    parsed.push(files[0]!);
  }
  if (parsed.length === 0) return null;
  const created = parsed[0]!.isCreate;
  if (
    parsed.some(
      (file, index) =>
        file.isBinary || file.isRename || file.isCopy || file.isDelete || file.oldMode || (file.newMode && !file.isCreate) || (file.isCreate && index !== 0),
    )
  ) {
    return null;
  }
  const state: MergedPatchStateEntry[] = created ? [] : [{ start: 0, count: Number.POSITIVE_INFINITY }];
  const originals = new Map<number, string>();
  for (const file of parsed) {
    let delta = 0;
    for (const hunk of file.hunks) {
      const oldOffset = (hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1) + delta;
      const start = splitMergedPatchState(state, oldOffset);
      const end = splitMergedPatchState(state, oldOffset + hunk.oldLines);
      if (start === null || end === null) return null;
      const previous = state
        .slice(start, end)
        .flatMap<string | number>(entry => (typeof entry === "string" ? [entry] : Array.from({ length: entry.count }, (_, idx) => entry.start + idx)));
      const replacement: MergedPatchStateEntry[] = [];
      let consumed = 0;
      for (let index = 0; index < hunk.lines.length; index += 1) {
        const line = hunk.lines[index]!;
        if (line.startsWith("\\")) continue;
        const content = line.slice(1) + (hunk.lines[index + 1]?.startsWith("\\") ? "" : "\n");
        if (line.startsWith("+")) {
          replacement.push(content);
          continue;
        }
        const original = previous[consumed];
        consumed += 1;
        if (original === undefined) return null;
        if (typeof original === "number") {
          const saved = originals.get(original);
          if (saved != null && saved !== content) return null;
          originals.set(original, content);
        } else if (original !== content) {
          return null;
        }
        if (line.startsWith(" ")) replacement.push(typeof original === "number" ? { start: original, count: 1 } : original);
      }
      if (consumed !== previous.length) return null;
      state.splice(start, end - start, ...replacement);
      delta += hunk.newLines - hunk.oldLines;
    }
  }
  let additions = 0;
  let deletions = 0;
  let originalStart = 0;
  let current: string[] = [];
  const flush = (originalEnd: number): boolean => {
    const before: string[] = [];
    for (let index = originalStart; index < originalEnd; index += 1) {
      const saved = originals.get(index);
      if (saved === undefined) return false;
      before.push(saved);
    }
    const changes = computeLineChangeDelta(before, current);
    if (!changes) return false;
    additions += changes.additions;
    deletions += changes.deletions;
    current = [];
    originalStart = originalEnd;
    return true;
  };
  for (const entry of state) {
    if (typeof entry === "string") {
      current.push(entry);
    } else if (entry.count === 1 && originals.has(entry.start)) {
      current.push(originals.get(entry.start)!);
    } else {
      if (!flush(entry.start)) return null;
      originalStart += entry.count;
    }
  }
  if (created && !flush(0)) return null;
  return { additions, deletions };
}

function computeTurnEditedFileStatistics(turn: ThreadTurnRecord): { readonly statistics: Map<string, EditedFileLineStats>; readonly fromTurnDiff: boolean } {
  if (typeof turn.diff === "string" && turn.diff.length > 0 && turn.diff.length <= EDITED_FILE_DIFF_LIMIT) {
    return { statistics: computeEditedFileDiffStatistics(turn.diff), fromTurnDiff: true };
  }
  const groups: Array<{ readonly path: string; readonly patches: EditedFilePatchEntry[] }> = [];
  const active = new Map<string, { readonly path: string; readonly patches: EditedFilePatchEntry[] }>();
  let size = 0;
  let count = 0;
  for (const item of turn.items ?? []) {
    const itemStatus = editedFileStatus(item?.status);
    if (item?.type !== "fileChange" || (itemStatus && itemStatus !== "completed")) continue;
    const rec = item as Record<string, unknown>;
    for (const change of readRecordArray(rec.changes)) {
      const changeStatus = editedFileStatus(change.status);
      const pathValue = String(change.path ?? "").trim();
      const kind = editedFilePatchKind(change.kind);
      const diff = typeof change.diff === "string" ? change.diff : "";
      if (!pathValue || !kind || (changeStatus && changeStatus !== "completed")) continue;
      size += diff.length;
      count += 1;
      if (size > EDITED_FILE_DIFF_LIMIT || count > EDITED_FILE_CHANGE_LIMIT) {
        return { statistics: new Map(), fromTurnDiff: false };
      }
      const explicitStats =
        typeof change.additions === "number" &&
        typeof change.deletions === "number" &&
        Number.isSafeInteger(change.additions) &&
        Number.isSafeInteger(change.deletions) &&
        change.additions >= 0 &&
        change.deletions >= 0
          ? { additions: change.additions, deletions: change.deletions }
          : undefined;
      const movePath =
        kind === "update" && change.kind && typeof change.kind === "object" ? String((change.kind as Record<string, unknown>).move_path ?? "").trim() : "";
      const key = editedFilePathKey(pathValue);
      const patch: EditedFilePatchEntry = { kind, path: pathValue, diff, explicitStats };
      if (kind === "update" && !movePath) {
        let group = active.get(key);
        if (!group) {
          group = { path: pathValue, patches: [] };
          groups.push(group);
          active.set(key, group);
        }
        group.patches.push(patch);
      } else {
        const group = { path: movePath || pathValue, patches: [patch] };
        groups.push(group);
        if (kind === "add") active.set(key, group);
        else {
          active.delete(key);
          if (movePath) active.delete(editedFilePathKey(movePath));
        }
      }
    }
  }
  const statistics = new Map<string, EditedFileLineStats>();
  const unavailable = new Set<string>();
  for (const group of groups) {
    const merged = group.patches.length > 1 ? computeMergedPatchStats(group.patches) : null;
    if (merged) {
      addEditedFileStats(statistics, group.path, merged.additions, merged.deletions);
    } else {
      for (const patch of group.patches) {
        const current = computeDirectPatchStats(patch);
        if (current) addEditedFileStats(statistics, group.path, current.additions, current.deletions);
        else unavailable.add(editedFilePathKey(group.path));
      }
    }
  }
  for (const key of unavailable) statistics.delete(key);
  return { statistics, fromTurnDiff: false };
}

function lookupEditedFileStats(
  statistics: ReadonlyMap<string, EditedFileLineStats>,
  fileKey: string,
  displayPath: string,
  fromTurnDiff: boolean,
): EditedFileLineStats | undefined {
  const direct = statistics.get(fileKey) ?? statistics.get(editedFilePathKey(displayPath));
  if (direct || !fromTurnDiff) return direct;
  let matched: EditedFileLineStats | undefined;
  for (const [diffKey, stats] of statistics.entries()) {
    if (!diffKey || diffKey.startsWith("/") || /^[a-z]:\//i.test(diffKey)) continue;
    if (fileKey.endsWith(`/${diffKey}`)) {
      if (matched) return undefined;
      matched = stats;
    }
  }
  return matched;
}

function resolveProjectedMessageSentAtMs(raw: ThreadTurnItem): number | undefined {
  const rec = raw as Record<string, unknown>;
  const metadata = rec.messageMetadata && typeof rec.messageMetadata === "object" ? (rec.messageMetadata as Record<string, unknown>) : null;
  const candidate = rec.sentAtMs ?? metadata?.sentAtMs ?? rec.createdAtMs ?? metadata?.createdAtMs;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
}

function normalizeEditedFileKind(raw: unknown): TranscriptEditedFileEntry["kind"] {
  const kind = editedFileStatus(raw);
  if (kind === "add" || kind === "create" || kind === "created") return "add";
  if (kind === "delete" || kind === "remove" || kind === "deleted") return "delete";
  if (kind === "rename" || kind === "move" || kind === "renamed") return "rename";
  return "update";
}

interface TurnEditedFileAccumulator {
  readonly key: string;
  readonly path: string;
  readonly displayPath: string;
  readonly kind: TranscriptEditedFileEntry["kind"];
  readonly diffs: string[];
  readonly records: Array<{ readonly kind?: string; readonly diff?: string }>;
}

function collectTurnFileChanges(raw: ThreadTurnItem, target: Map<string, TurnEditedFileAccumulator>, cwd?: string) {
  const itemStatus = editedFileStatus(raw.status);
  if (itemStatus && itemStatus !== "completed") return;
  const rec = raw as Record<string, unknown>;
  const changes = readRecordArray(rec.changes);
  for (const change of changes) {
    const changeStatus = editedFileStatus(change.status);
    const filePath = readNonEmptyString(typeof change.path === "string" ? change.path.trim() : change.path);
    if (!filePath || (changeStatus && changeStatus !== "completed")) continue;
    const key = editedFilePathKey(filePath);
    const kind = normalizeEditedFileKind(change.kind);
    // 按 6072e9be6 恢复（LP-0004）：旧位置 assets/harness/features/messages/edited-files.js:430；保留原始差异字符串以防统一 diff 首行空格上下文被裁切。
    const diff = typeof change.diff === "string" ? change.diff : "";
    const existing = target.get(key);
    if (existing) {
      if (diff.trim()) existing.diffs.push(diff);
      existing.records.push({ kind, diff });
    } else {
      target.set(key, {
        key,
        path: filePath,
        displayPath: editedFileDisplayPath(filePath, cwd),
        kind,
        diffs: diff.trim() ? [diff] : [],
        records: [{ kind, diff }],
      });
    }
  }
}

/* ---------- 会话时间线事件行展示模型（LP-0337 / LP-0618 / LP-0619 按 6072e9be6 恢复） ---------- */

export interface TranscriptEventModelEntry {
  readonly id?: string;
  readonly model?: string;
  readonly displayName?: string;
}

export interface TranscriptEventPayload {
  readonly id?: string;
  readonly type:
    | "goalCompleted"
    | "contextCompaction"
    | "modelChanged"
    | "modelRerouted"
    | "claudeLocalCommand"
    | "claudeNotice"
    | "backgroundTaskContinuation"
    | "claudeTaskNotification"
    | "taskNotification"
    | "custom";
  readonly threadId?: string | null;
  readonly compactionQueueSendReason?: string;
  readonly models?: readonly TranscriptEventModelEntry[];
  readonly outcome?: string;
  readonly objective?: string;
  readonly completedAtMs?: number | null;
  readonly startedAtMs?: number | null;
  readonly recordedAtMs?: number | null;
  readonly durationMs?: number | null;
  readonly durationSource?: string;
  readonly compactionDurationSource?: string;
  readonly tokensUsed?: number | null;
  readonly iterations?: number | null;
  readonly reason?: string;
  readonly status?: string | { readonly type?: string };
  readonly completed?: boolean;
  readonly phase?: string;
  readonly source?: string;
  readonly backend?: string;
  readonly compactionModel?: string;
  readonly model?: string;
  readonly compactionModelSource?: string;
  readonly summaryInputTokens?: number | null;
  readonly summaryOutputTokens?: number | null;
  readonly preTokens?: number | null;
  readonly postTokens?: number | null;
  readonly fromModel?: string;
  readonly toModel?: string;
  readonly fromEffort?: string;
  readonly toEffort?: string;
  readonly remoteInlineEvent?: boolean;
  readonly name?: string;
  readonly args?: string;
  readonly output?: string | null;
  readonly command?: string;
  readonly via?: string;
  readonly kind?: string;
  readonly prevented?: boolean;
  readonly errors?: readonly string[];
  readonly taskId?: string;
  readonly statusOnly?: boolean;
  readonly summary?: string;
  readonly event?: string;
  readonly text?: string;
  readonly label?: string;
  readonly description?: string;
  readonly noticeKind?: string;
}

export interface TranscriptEventLinePresentation {
  readonly variantClass: string;
  readonly iconKind: "goalComplete" | "closeCircle" | "compaction" | "play" | "terminal" | "info" | "model";
  readonly label: string;
  readonly description: string;
  readonly working: boolean;
  readonly role: "note" | "status";
  readonly enableTooltip: boolean;
}

// 按 6072e9be6 恢复（LP-0138）：旧位置 assets/harness/features/messages/item-presentation.js:59,82-97,153,272；
// 同一次事件刷新或虚拟列表卸载重挂保留已固定详情气泡展开态，不同事件切换时换身份并重置展开态。
const MAX_PINNED_EVENT_TOOLTIPS = 256;
const pinnedEventTooltipKeys = new Set<string>();

export function resolveTranscriptEventReuseKey(event?: TranscriptEventPayload | null, explicitId?: string): string {
  const rawId = typeof event?.id === "string" && event.id ? event.id : typeof explicitId === "string" ? explicitId : "";
  if (!rawId) return "";
  if (event?.type === "goalCompleted") return `goal:${rawId}`;
  if (event?.type) return `${event.type}:${rawId}`;
  return `custom:${rawId}`;
}

export function isPinnedEventTooltip(reuseKey: string): boolean {
  return Boolean(reuseKey) && pinnedEventTooltipKeys.has(reuseKey);
}

export function setPinnedEventTooltip(reuseKey: string, pinned: boolean): void {
  if (!reuseKey) return;
  if (!pinned) {
    pinnedEventTooltipKeys.delete(reuseKey);
    return;
  }
  pinnedEventTooltipKeys.add(reuseKey);
  if (pinnedEventTooltipKeys.size > MAX_PINNED_EVENT_TOOLTIPS) {
    const oldest = pinnedEventTooltipKeys.values().next().value;
    if (oldest !== undefined) pinnedEventTooltipKeys.delete(oldest);
  }
}

export function clearPinnedEventTooltipsForTest(): void {
  pinnedEventTooltipKeys.clear();
}

function isValidEventCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidEventTimestampMs(value: unknown): value is number {
  return isValidEventCount(value) && value > 0 && value <= 8640000000000000;
}

function sanitizeEventModelName(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || trimmed === "<synthetic>" || trimmed === "unknown") return "";
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) return "";
  return trimmed;
}

function clipEventText(value: unknown, size: number): string {
  const chars = Array.from(
    String(value || "")
      .replace(/\s+/gu, " ")
      .trim(),
  );
  return chars.length > size ? `${chars.slice(0, size).join("")}…` : chars.join("");
}

/** 按 6072e9be6 恢复（LP-0337）：旧位置 assets/harness/background-tasks.js:83-111；过滤 W1 定时任务 kind==="schedule"。 */
export function resolveVisibleTaskNotice(
  item: Readonly<Record<string, unknown>> | null | undefined,
): { readonly label: string; readonly description: string } | null {
  if (!item || typeof item !== "object") return null;
  if (item.type === "claudeTaskNotification" && item.kind === "schedule") return null;
  const notice = taskNoticeText(item as Parameters<typeof taskNoticeText>[0]);
  return notice ? { label: notice.label, description: notice.description } : null;
}

/** 按 6072e9be6 恢复（LP-0618）：旧位置 assets/harness/features/messages/item-presentation.js:13-16。 */
export function transcriptModelName(id: unknown, catalog?: readonly TranscriptEventModelEntry[]): string {
  if (typeof id !== "string" || !id) return "未知模型";
  const matchIn = (list: unknown): string => {
    if (!Array.isArray(list)) return "";
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as TranscriptEventModelEntry;
      if ((rec.model === id || rec.id === id) && typeof rec.displayName === "string" && rec.displayName) {
        return rec.displayName;
      }
    }
    return "";
  };
  const direct = matchIn(catalog) || matchIn(protocolModels);
  if (direct) return direct;
  for (const entry of modelCatalogByKey.values()) {
    const found = matchIn(entry?.models);
    if (found) return found;
  }
  return id;
}

function buildGoalEventPresentation(item: TranscriptEventPayload): TranscriptEventLinePresentation {
  const cancelled = item.outcome === "cancelled" || item.outcome === "canceled";
  const label = cancelled ? "目标已取消" : "目标已完成";
  const details = [cancelled ? "该目标已按指令取消。" : "目标已达成。"];
  const objective = typeof item.objective === "string" ? item.objective.trim() : "";
  if (objective) details.push(`目标：${objective}`);
  if (isValidEventTimestampMs(item.completedAtMs)) {
    details.push(`完成时间：${formatDateTime(item.completedAtMs)}`);
  }
  const durationMs = isValidEventCount(item.durationMs) && (item.durationMs > 0 || item.durationSource === "native") ? item.durationMs : null;
  if (durationMs != null) {
    details.push(`累计耗时：${formatDurationMs(durationMs)}`);
  }
  if (isValidEventCount(item.tokensUsed) && item.tokensUsed > 0) {
    details.push(`已用 Token：${formatTokenCount(item.tokensUsed)}`);
  }
  if (isValidEventCount(item.iterations) && item.iterations > 0) {
    details.push(`执行轮次：${item.iterations}`);
  }
  const reason = typeof item.reason === "string" ? item.reason.trim() : "";
  if (reason) details.push(`说明：${reason}`);
  return {
    variantClass: `goal-event ${cancelled ? "goal-event--cancelled" : "goal-event--completed"}`,
    iconKind: cancelled ? "closeCircle" : "goalComplete",
    label,
    description: details.join("\n"),
    working: false,
    role: "note",
    enableTooltip: true,
  };
}

function buildCompactionEventPresentation(item: TranscriptEventPayload): TranscriptEventLinePresentation {
  // 用户要求切回会话仍显示压缩状态；服务历史可能只有起止时间，不能等下一条实时消息补 completed。（LP-0619 按 6072e9be6 恢复）
  const status = typeof item.status === "string" ? item.status : (item.status?.type ?? "");
  const ended =
    item.completed === true || Number.isFinite(item.completedAtMs) || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
  const compacting =
    !ended && status !== "unknown" && (item.completed === false || Number.isFinite(item.startedAtMs) || ["inProgress", "running"].includes(status));
  const failed = status === "failed";
  const interrupted = ["interrupted", "cancelled", "canceled"].includes(status);
  const label = failed
    ? "上下文压缩失败"
    : interrupted
      ? "上下文压缩已中断"
      : item.outcome === "noop"
        ? "当前历史无需压缩"
        : status === "unknown"
          ? "压缩结果待确认"
          : compacting && item.phase === "stopping"
            ? "正在停止压缩"
            : compacting
              ? "正在压缩上下文 · 可能需要几分钟"
              : ended && item.source === "automatic"
                ? "上下文已自动压缩"
                : ended
                  ? "上下文已压缩"
                  : "上下文压缩状态已更新";
  const queueReason =
    typeof item.compactionQueueSendReason === "string" ? item.compactionQueueSendReason : String(compactionQueueSendReason(item.threadId ?? undefined) || "");
  const lead = failed
    ? COMPACTION_COPY.failed
    : interrupted
      ? COMPACTION_COPY.interrupted
      : item.outcome === "noop"
        ? COMPACTION_COPY.noop
        : status === "unknown"
          ? COMPACTION_COPY.unknown
          : compacting && item.phase === "stopping"
            ? COMPACTION_COPY.stopping
            : compacting
              ? queueReason || COMPACTION_COPY.queueAllowed
              : ended
                ? COMPACTION_COPY.completed
                : COMPACTION_COPY.fallback;
  const model = sanitizeEventModelName(item.compactionModel) || sanitizeEventModelName(item.model);
  const modelSource = item.compactionModelSource || (item.backend === "antigravity" && item.source === "manual" ? "inferred" : "");
  // 用户要求压缩模型展示去除「（推定）」后缀，直接显示型号；保留「（指定）」与底层 compactionModelSource 证据等级用于合并防降级。
  const suffix = modelSource === "specified" ? "（指定）" : "";
  const details = [lead, `压缩模型：${item.outcome === "noop" ? "未执行压缩" : model ? `${model}${suffix}` : "未记录"}`];
  const at = [item.recordedAtMs, item.completedAtMs, item.startedAtMs].find(isValidEventTimestampMs);
  // 用户要求压缩详情气泡的记录时间、Token 与耗时统一复用 format.js（YYYY-MM-DD HH:mm:ss、k/M/B 且不附带 Token 后缀、d/h/m/s/ms）。（LP-0619 按 6072e9be6 恢复）
  if (at) details.push(`记录时间：${formatDateTime(at)}`);
  if (item.backend === "antigravity") {
    if (isValidEventCount(item.summaryInputTokens)) details.push(`摘要输入：${formatTokenCount(item.summaryInputTokens)}`);
    if (isValidEventCount(item.summaryOutputTokens)) details.push(`摘要输出：${formatTokenCount(item.summaryOutputTokens)}`);
  } else {
    if (isValidEventCount(item.preTokens)) details.push(`压缩前：${formatTokenCount(item.preTokens)}`);
    if (isValidEventCount(item.postTokens) && ended && !failed && !interrupted && status !== "unknown" && item.outcome !== "noop") {
      details.push(`压缩后：${formatTokenCount(item.postTokens)}`);
      if (isValidEventCount(item.preTokens) && item.preTokens > 0 && item.postTokens <= item.preTokens) {
        const pct = (((item.preTokens - item.postTokens) / item.preTokens) * 100).toLocaleString("zh-CN", { maximumFractionDigits: 1 });
        details.push(`缩减：${pct}%`);
      }
    }
  }
  // 用户要求 AGY 自动压缩在原生缺省时长时自行计算接近准确的耗时并直接展示，不额外附加“计算/估算”后缀。（LP-0619 按 6072e9be6 恢复）
  if (
    isValidEventCount(item.durationMs) &&
    item.outcome !== "noop" &&
    (item.durationMs > 0 || !["observed", "calculated"].includes(item.compactionDurationSource ?? "")) &&
    (item.backend !== "antigravity" || Boolean(item.compactionDurationSource))
  ) {
    details.push(`压缩耗时：${formatDurationMs(item.durationMs)}${item.compactionDurationSource === "observed" ? "（实测）" : ""}`);
  }
  return {
    variantClass: "context-compaction",
    iconKind: "compaction",
    label,
    description: details.join("\n"),
    working: compacting && !failed,
    role: compacting && !failed ? "status" : "note",
    enableTooltip: true,
  };
}

// 用户要求终端本地命令与原生系统提示不显示成用户消息、也不静默丢弃：以紧凑事件行展示，原文放在信息提示中。（LP-0618 按 6072e9be6 恢复）
function buildClaudeEventPresentation(item: TranscriptEventPayload): TranscriptEventLinePresentation {
  if (item.type === "claudeLocalCommand") {
    const command =
      [item.name, item.args].filter((value): value is string => typeof value === "string" && value.trim().length > 0).join(" ") ||
      (typeof item.command === "string" ? item.command.trim() : "");
    const output = typeof item.output === "string" ? item.output.trim() : "";
    // 用户要求命令记录不显示成带标签的用户气泡：终端里执行的写“终端执行了”，网页等 SDK 客户端发起的（via=sdk）
    // 不是在终端执行的，只写“执行了”。/model、/compact 另有专门展示，不会进入这里。（LP-0618 按 6072e9be6 恢复）
    return {
      variantClass: "claude-event",
      iconKind: "terminal",
      label: `${item.via === "sdk" ? "执行了" : "终端执行了"} ${clipEventText(command, 80) || "本地命令"}`,
      description: output || (typeof item.output === "string" ? "命令没有输出。" : item.description || "尚未收到命令输出。"),
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }
  const text = typeof item.text === "string" ? item.text.trim() : "";
  const kind = item.kind || item.noticeKind;
  // 用户要求回顾消息沿用 Claude CLI 原生的“※ recap:”前缀，不再显示中文名称。（LP-0618 按 6072e9be6 恢复）
  if (kind === "awaySummary" || kind === "recap") {
    const clipped = clipEventText(text, 160);
    const label = /^※\s*recap:/iu.test(clipped) ? clipped : `※ recap: ${clipped}`;
    return {
      variantClass: "claude-event",
      iconKind: "info",
      label,
      description: text || item.description || "原生回顾没有内容。",
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }
  if (kind === "stopHook") {
    const details = [item.reason, ...(Array.isArray(item.errors) ? item.errors : [])].filter(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    return {
      variantClass: "claude-event",
      iconKind: "info",
      label: item.prevented ? "Stop Hook 阻止了继续执行" : "Stop Hook 执行出错",
      description: details.join("\n") || "原生记录没有提供原因。",
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }
  return {
    variantClass: "claude-event",
    iconKind: "info",
    label: `Claude 提示：${clipEventText(text, 120)}`,
    description: text || item.description || "原生提示没有内容。",
    working: false,
    role: "note",
    enableTooltip: false,
  };
}

function buildModelChangeEventPresentation(item: TranscriptEventPayload): TranscriptEventLinePresentation {
  const from = transcriptModelName(item.fromModel, item.models);
  const to = transcriptModelName(item.toModel, item.models);
  const effortChanged = typeof item.fromEffort === "string" && typeof item.toEffort === "string" && item.fromEffort !== item.toEffort;
  const modelChanged = typeof item.fromModel === "string" && typeof item.toModel === "string" && item.fromModel !== item.toModel;
  // 用户要求沿用 Codex 的紧凑变更行；只改等级也显示，恢复时同配置重设不冒充新的模型切换。（LP-0619 按 6072e9be6 恢复）
  const label =
    effortChanged && !modelChanged
      ? `思考深度已从 ${formatReasoningEffortLabel(item.fromEffort)} 更改为 ${formatReasoningEffortLabel(item.toEffort)}`
      : `${item.type === "modelRerouted" ? `模型已从 ${from} 重新路由到 ${to}` : `模型已从 ${from} 更改为 ${to}`}${
          effortChanged ? `，思考深度从 ${formatReasoningEffortLabel(item.fromEffort)} 更改为 ${formatReasoningEffortLabel(item.toEffort)}` : ""
        }`;
  const description =
    item.description ||
    (item.source === "claude"
      ? `已根据 Claude 原生实际请求确认${item.remoteInlineEvent ? "，从此处开始使用此配置" : "，此配置用于下方消息"}。`
      : `模型切换可能触发上下文压缩。${item.reason ? ` 原因：${item.reason}` : ""}`);
  return {
    variantClass: "model-change",
    iconKind: "model",
    label,
    description,
    working: false,
    role: "note",
    enableTooltip: false,
  };
}

/** 按 6072e9be6 恢复（LP-0337 / LP-0618 / LP-0619）：旧位置 assets/harness/features/messages/item-presentation.js:17-276。 */
export function buildTranscriptEventPresentation(item: TranscriptEventPayload): TranscriptEventLinePresentation {
  if (item.type === "goalCompleted") return buildGoalEventPresentation(item);
  if (item.type === "contextCompaction") return buildCompactionEventPresentation(item);
  if (item.type === "backgroundTaskContinuation" || item.type === "claudeTaskNotification") {
    const notice = resolveVisibleTaskNotice(item as unknown as Record<string, unknown>);
    return {
      variantClass: "task-notification",
      iconKind: "play",
      label: notice?.label ?? item.label ?? "",
      description: notice?.description ?? item.description ?? "",
      working: false,
      role: "note",
      enableTooltip: false,
    };
  }
  if (item.type === "claudeLocalCommand" || item.type === "claudeNotice") return buildClaudeEventPresentation(item);
  if (item.type === "modelChanged" || item.type === "modelRerouted") return buildModelChangeEventPresentation(item);
  return {
    variantClass: item.type === "taskNotification" ? "task-notification" : "",
    iconKind: item.type === "taskNotification" ? "play" : "info",
    label: item.label || item.text || "",
    description: item.description || "",
    working: false,
    role: "note",
    enableTooltip: Boolean(item.description),
  };
}

// 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133 / item-presentation.js:140-208）：构建完整 contextCompaction 事件载荷，驱动 TranscriptEventLine 呈现“上下文已压缩”与 ⓘ 详情气泡。
function projectCompactionEventPayload(
  raw: ThreadTurnItem,
  backend?: ConversationBackend,
  threadId?: string | null,
  compactionQueueSendReason?: string,
): TranscriptEventPayload {
  const rec = raw as Record<string, unknown>;
  const statusVal =
    typeof rec.status === "string"
      ? rec.status
      : rec.status && typeof rec.status === "object"
        ? { type: readNonEmptyString((rec.status as Record<string, unknown>).type) }
        : undefined;
  return {
    id: raw.id,
    type: "contextCompaction",
    ...(threadId ? { threadId } : {}),
    ...(typeof compactionQueueSendReason === "string" ? { compactionQueueSendReason } : {}),
    backend: readNonEmptyString(rec.backend) ?? backend,
    status: statusVal,
    completed: typeof rec.completed === "boolean" ? rec.completed : undefined,
    phase: readNonEmptyString(rec.phase),
    source: readNonEmptyString(rec.source),
    outcome: readNonEmptyString(rec.outcome),
    compactionModel: readNonEmptyString(rec.compactionModel),
    model: readNonEmptyString(rec.model),
    compactionModelSource: readNonEmptyString(rec.compactionModelSource),
    recordedAtMs: readOptionalFiniteNumber(rec.recordedAtMs),
    startedAtMs: readOptionalFiniteNumber(rec.startedAtMs),
    completedAtMs: readOptionalFiniteNumber(rec.completedAtMs),
    durationMs: readOptionalFiniteNumber(rec.durationMs),
    compactionDurationSource: readNonEmptyString(rec.compactionDurationSource),
    summaryInputTokens: readOptionalFiniteNumber(rec.summaryInputTokens),
    summaryOutputTokens: readOptionalFiniteNumber(rec.summaryOutputTokens),
    preTokens: readOptionalFiniteNumber(rec.preTokens),
    postTokens: readOptionalFiniteNumber(rec.postTokens),
    remoteInlineEvent: typeof rec.remoteInlineEvent === "boolean" ? rec.remoteInlineEvent : undefined,
  };
}

// 按 6072e9be6 恢复（LP-0337）：旧位置 assets/harness/background-tasks.js:113-117；仅过滤展示副本，不修改原轮次，且屏蔽 W1 定时任务通知。
function filterVisibleTaskTurn(turn: ThreadTurnRecord): ThreadTurnRecord {
  const list = turn.items;
  if (!Array.isArray(list) || list.length === 0) return turn;
  const isHidden = (item: ThreadTurnItem): boolean =>
    (item.type === "claudeTaskNotification" || item.type === "backgroundTaskContinuation") &&
    !resolveVisibleTaskNotice(item as unknown as Record<string, unknown>);
  return list.some(isHidden) ? { ...turn, items: list.filter(item => !isHidden(item)) } : turn;
}

// 按 6072e9be6 恢复（LP-0337 / LP-0618 / LP-0619）：旧位置 assets/harness/features/messages/item-presentation.js:141-275；
// 完整投影非压缩时间线事件行（goalCompleted / modelChanged / modelRerouted / claudeLocalCommand / claudeNotice / backgroundTaskContinuation / claudeTaskNotification）。
function projectTranscriptEventItem(
  raw: ThreadTurnItem,
  turnId: string,
  backend?: ConversationBackend,
  threadId?: string | null,
  eventOptions?: {
    readonly models?: readonly TranscriptEventModelEntry[];
    readonly compactionQueueSendReason?: string;
  },
): ExtendedTranscriptItem | null {
  if (raw.type === "contextCompaction") {
    return projectCompactionTranscriptItem(raw, turnId, backend, threadId, eventOptions?.compactionQueueSendReason);
  }
  const rec = raw as Record<string, unknown>;
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  if (raw.type === "backgroundTaskContinuation" || raw.type === "claudeTaskNotification") {
    const notice = resolveVisibleTaskNotice(rec);
    if (!notice) return null;
    const eventPayload: TranscriptEventPayload = {
      id: raw.id,
      type: raw.type,
      source: readNonEmptyString(rec.source),
      taskId: readNonEmptyString(rec.taskId),
      kind: readNonEmptyString(rec.kind),
      status: readNonEmptyString(rec.status),
      statusOnly: rec.statusOnly === true,
      summary: typeof rec.summary === "string" ? rec.summary : undefined,
      event: typeof rec.event === "string" ? rec.event : undefined,
      label: notice.label,
      description: notice.description,
    };
    return {
      id: raw.id,
      text: notice.label,
      turnId,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      role: "system",
      eventPayload,
    };
  }
  if (raw.type === "goalCompleted") {
    const eventPayload: TranscriptEventPayload = {
      id: raw.id,
      type: "goalCompleted",
      outcome: readNonEmptyString(rec.outcome),
      objective: readNonEmptyString(rec.objective),
      completedAtMs: readOptionalFiniteNumber(rec.completedAtMs),
      durationMs: readOptionalFiniteNumber(rec.durationMs),
      durationSource: readNonEmptyString(rec.durationSource),
      tokensUsed: readOptionalFiniteNumber(rec.tokensUsed),
      iterations: readOptionalFiniteNumber(rec.iterations),
      reason: readNonEmptyString(rec.reason),
    };
    return {
      id: raw.id,
      text: readItemText(raw),
      turnId,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      role: "system",
      eventPayload,
    };
  }
  if (raw.type === "claudeLocalCommand") {
    const eventPayload: TranscriptEventPayload = {
      id: raw.id,
      type: "claudeLocalCommand",
      name: readNonEmptyString(rec.name),
      args: typeof rec.args === "string" ? rec.args : undefined,
      command: readNonEmptyString(rec.command),
      output: typeof rec.output === "string" ? rec.output : rec.output === null ? null : undefined,
      via: readNonEmptyString(rec.via),
      text: readNonEmptyString(rec.text),
      description: readNonEmptyString(rec.description),
    };
    return {
      id: raw.id,
      text: readItemText(raw),
      turnId,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      role: "system",
      eventPayload,
    };
  }
  if (raw.type === "claudeNotice") {
    const errors = Array.isArray(rec.errors) ? rec.errors.filter((e): e is string => typeof e === "string") : undefined;
    const eventPayload: TranscriptEventPayload = {
      id: raw.id,
      type: "claudeNotice",
      kind: readNonEmptyString(rec.kind),
      noticeKind: readNonEmptyString(rec.noticeKind),
      text: typeof rec.text === "string" ? rec.text : undefined,
      prevented: typeof rec.prevented === "boolean" ? rec.prevented : undefined,
      reason: readNonEmptyString(rec.reason),
      errors,
      label: readNonEmptyString(rec.label),
      description: readNonEmptyString(rec.description),
    };
    return {
      id: raw.id,
      text: readItemText(raw),
      turnId,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      role: "system",
      eventPayload,
    };
  }
  if (raw.type === "modelChanged" || raw.type === "modelRerouted") {
    const eventPayload: TranscriptEventPayload = {
      id: raw.id,
      type: raw.type,
      ...(eventOptions?.models && eventOptions.models.length > 0 ? { models: eventOptions.models } : {}),
      fromModel: typeof rec.fromModel === "string" ? rec.fromModel : undefined,
      toModel: typeof rec.toModel === "string" ? rec.toModel : undefined,
      fromEffort: typeof rec.fromEffort === "string" ? rec.fromEffort : undefined,
      toEffort: typeof rec.toEffort === "string" ? rec.toEffort : undefined,
      source: readNonEmptyString(rec.source),
      remoteInlineEvent: typeof rec.remoteInlineEvent === "boolean" ? rec.remoteInlineEvent : undefined,
      reason: readNonEmptyString(rec.reason),
      description: readNonEmptyString(rec.description),
    };
    return {
      id: raw.id,
      text: readItemText(raw),
      turnId,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      role: "system",
      eventPayload,
    };
  }
  return null;
}

function resolveCompactionFallbackLabel(event: TranscriptEventPayload): string {
  const status = typeof event.status === "string" ? event.status : (event.status?.type ?? "");
  const ended =
    event.completed === true || Number.isFinite(event.completedAtMs) || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
  const compacting =
    !ended && status !== "unknown" && (event.completed === false || Number.isFinite(event.startedAtMs) || ["inProgress", "running"].includes(status));
  if (status === "failed") return "上下文压缩失败";
  if (["interrupted", "cancelled", "canceled"].includes(status)) return "上下文压缩已中断";
  if (event.outcome === "noop") return "当前历史无需压缩";
  if (status === "unknown") return "压缩结果待确认";
  if (compacting && event.phase === "stopping") return "正在停止压缩";
  if (compacting) return "正在压缩上下文 · 可能需要几分钟";
  if (ended && event.source === "automatic") return "上下文已自动压缩";
  if (ended) return "上下文已压缩";
  return "上下文压缩状态已更新";
}

function projectUserFileAttachments(raw: ThreadTurnItem): ComposerAttachmentRef[] {
  const rec = raw as Record<string, unknown>;
  const list = Array.isArray(rec.fileAttachments) ? rec.fileAttachments : Array.isArray(rec.attachments) ? rec.attachments : [];
  const out: ComposerAttachmentRef[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object") continue;
    const kind = entry.kind === "folder" || entry.isDir === true ? "folder" : "file";
    const path = readNonEmptyString(entry.path);
    const name = readNonEmptyString(entry.name) ?? (path ? path.split(/[\\/]/).at(-1) || path : "文件");
    out.push({
      id: readNonEmptyString(entry.id) ?? `${raw.id}-att-${i}`,
      kind,
      name,
      path,
      sizeBytes: typeof entry.size === "number" ? entry.size : typeof entry.sizeBytes === "number" ? entry.sizeBytes : undefined,
      mime: readNonEmptyString(entry.mime),
    });
  }
  return out;
}

function projectUserQuotes(raw: ThreadTurnItem, rawText = ""): { quotes: TopQuoteCard[]; inlineQuotes: InlineQuoteChip[] } {
  const rec = raw as Record<string, unknown>;
  const rawList = Array.isArray(rec.quotedReferences) ? rec.quotedReferences : Array.isArray(rec.quotes) ? rec.quotes : [];
  // 用户要求编辑、复制已发送消息时引用保持原文：服务端只随引用下发 120 字预览和它在消息里的行号，
  // 在投影时按行号取回完整原文，不能拿预览当原文，否则长引用被截断、换行被压成空格。
  const originalTexts = new Map<string, string>();
  for (const quote of extractEditableQuotesFromItem(rec, rawText)) originalTexts.set(quote.id, quote.text);
  const quotes: TopQuoteCard[] = [];
  const inlineQuotes: InlineQuoteChip[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const q = rawList[i] as Record<string, unknown> | null;
    if (!q || typeof q !== "object") continue;
    const id = readNonEmptyString(q.id) ?? `${raw.id}-quote-${i}`;
    const text = originalTexts.get(id) ?? readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "";
    if (q.placement === "inline") {
      const rawRange = q.promptRange;
      const promptRange =
        Array.isArray(rawRange) &&
        rawRange.length === 2 &&
        Number.isInteger(rawRange[0]) &&
        Number.isInteger(rawRange[1]) &&
        rawRange[0] >= 0 &&
        rawRange[1] > rawRange[0]
          ? ([rawRange[0], rawRange[1]] as readonly [number, number])
          : undefined;
      inlineQuotes.push({
        id,
        kind: q.kind === "code" ? "code" : "message",
        placement: "inline",
        text,
        preview: readNonEmptyString(q.preview),
        ...(promptRange ? { promptRange } : {}),
        role: readNonEmptyString(q.role),
        sourceMessageId: readNonEmptyString(q.sourceMessageId),
        sourceThreadId: readNonEmptyString(q.sourceThreadId),
        language: readNonEmptyString(q.language),
      });
      continue;
    }
    const lineStart = typeof q.lineStart === "number" ? q.lineStart : undefined;
    const lineEnd = typeof q.lineEnd === "number" ? q.lineEnd : undefined;
    const lineRange =
      readNonEmptyString(q.lineRange) ??
      (lineStart !== undefined ? (lineEnd !== undefined && lineEnd !== lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`) : undefined);
    const kind: TopQuoteCard["kind"] =
      q.kind === "diff" || q.kind === "file" || q.kind === "code" || q.kind === "doc" || q.kind === "workspaceFile" ? q.kind : "message";
    const resolvedPath = readNonEmptyString(q.resolvedPath);
    const section = readNonEmptyString(q.section);
    const repository = readNonEmptyString(q.repository);
    const sourceProjectId = readNonEmptyString(q.sourceProjectId);
    const location = readNonEmptyString(q.location);
    const fileKind = readNonEmptyString(q.fileKind);
    quotes.push({
      id,
      kind,
      text,
      title: readNonEmptyString(q.title),
      role: readNonEmptyString(q.role),
      sourcePath: readNonEmptyString(q.sourcePath) ?? readNonEmptyString(q.path),
      ...(resolvedPath ? { resolvedPath } : {}),
      ...(section ? { section } : {}),
      ...(repository ? { repository } : {}),
      ...(sourceProjectId ? { sourceProjectId } : {}),
      ...(location ? { location } : {}),
      ...(fileKind ? { fileKind } : {}),
      sourceMessageId: readNonEmptyString(q.sourceMessageId),
      sourceThreadId: readNonEmptyString(q.sourceThreadId),
      lineRange,
      lineStart,
      lineEnd,
      preview: readNonEmptyString(q.preview),
      language: readNonEmptyString(q.language),
    } as TopQuoteCard);
  }
  return { quotes, inlineQuotes };
}

// 按 6072e9be6 恢复（LP-0410）：旧位置 assets/harness/core/object-capabilities.js:1816-2150；
// 统一复用 describeToolOutputPipeline 单一真源解析 deferOutput 存根，严禁另写简化判定或扫描 result 误吞业务 JSON。
function resolveDeferredStepFields(raw: ThreadTurnItem, rec: Record<string, unknown>, status: ActivityStepStatus) {
  const pipeline = describeToolOutputPipeline(rec, { streaming: status === "running" });
  const isDeferredPipeline = pipeline.mode === "deferred" && pipeline.needsHydration;
  const hasHydratedBackground = raw.type === "commandExecution" && typeof rec.backgroundOutput === "string" && rec.backgroundOutput.trim().length > 0;
  const explicitDeferred = raw.outputDeferred === true && !hasHydratedBackground;
  const outputDeferred = isDeferredPipeline || explicitDeferred;
  const deferredBlobId = isDeferredPipeline ? (pipeline.blobId ?? undefined) : (readNonEmptyString(rec.deferredBlobId) ?? readNonEmptyString(rec.outputBlobId));
  const outputPreview = readNonEmptyString(rec.outputPreview) ?? (isDeferredPipeline && pipeline.previewText ? pipeline.previewText : undefined);
  const explicitByteLen =
    typeof rec.deferredByteLen === "number" && Number.isFinite(rec.deferredByteLen) && rec.deferredByteLen >= 0 ? rec.deferredByteLen : undefined;
  const deferredByteLen = explicitByteLen ?? (isDeferredPipeline && typeof pipeline.byteLen === "number" ? pipeline.byteLen : undefined);
  return { pipeline, isDeferredPipeline, hasHydratedBackground, outputDeferred, deferredBlobId, outputPreview, deferredByteLen };
}

function readToolSurface(rec: Record<string, unknown>): Record<string, unknown> | undefined {
  const meta = rec._meta && typeof rec._meta === "object" ? (rec._meta as Record<string, unknown>) : undefined;
  const result = rec.result && typeof rec.result === "object" ? (rec.result as Record<string, unknown>) : undefined;
  const resultMeta = result?._meta && typeof result._meta === "object" ? (result._meta as Record<string, unknown>) : undefined;
  for (const candidate of [rec.toolSurface, meta?.["codex/toolSurface"], resultMeta?.["codex/toolSurface"]]) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  return undefined;
}

function projectActivityStep(raw: ThreadTurnItem, stepIndex = 0, backend?: ConversationBackend): ActivityStepItem | null {
  const rec = raw as Record<string, unknown>;
  const status = normalizeActivityStatus(raw.status);
  const durationMs = typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) ? rec.durationMs : undefined;
  if (raw.type === "reasoning") {
    const summaryLines = readStringArray(rec.summary);
    const contentLines = readStringArray(rec.content);
    const detailParts = [...summaryLines, ...contentLines];
    // 按 6072e9be6 恢复（LP-0105）：旧位置 assets/harness/features/messages/activity-state.js:236-251；
    // 无 ID 流式思考分配稳定索引 id，并取末段非空预览文案作为摘要标题以支持同项思考原地直通复用。
    const stepId = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `idx:${stepIndex}`;
    const previewText =
      detailParts
        .map(part => part.trim())
        .filter(Boolean)
        .at(-1) || readItemText(raw).trim();
    return {
      id: stepId,
      kind: "reasoning",
      title: previewText || (status === "running" ? "正在思考" : "已完成思考"),
      status,
      durationMs,
      detail: detailParts.join("\n\n") || readItemText(raw) || undefined,
    };
  }
  if (raw.type === "commandExecution") {
    const exitCode = typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode) ? rec.exitCode : undefined;
    // 对齐基线 v0.1.3（tool-info.js:145-182）：Skill 读取命令单独投影为 skill 项，不归入普通命令。
    const skillInfo = detectSkillReadInfo(rec);
    if (skillInfo) {
      const runningSkill = status === "running" || status === "inProgress";
      const interruptedSkill = status === "interrupted";
      const failedSkill = !interruptedSkill && (status === "failed" || (exitCode != null && exitCode !== 0));
      const skillTitle = runningSkill
        ? `正在读取 ${skillInfo.name} 技能`
        : interruptedSkill
          ? `已中断读取 ${skillInfo.name} 技能`
          : failedSkill
            ? `读取 ${skillInfo.name} 技能失败`
            : `已读取 ${skillInfo.name} 技能`;
      return {
        id: raw.id,
        kind: "skill",
        title: skillTitle,
        status: failedSkill ? "failed" : status,
        durationMs,
      };
    }
    const command = extractCommandText(rec) || readNonEmptyString(raw.command);
    const { pipeline, isDeferredPipeline, hasHydratedBackground, outputDeferred, deferredBlobId, outputPreview, deferredByteLen } = resolveDeferredStepFields(
      raw,
      rec,
      status,
    );
    const hasFinalBackground = typeof rec.backgroundOutput === "string";
    // 按 6072e9be6 恢复（LP-0157）：backgroundOutput 为空串 "" 时不得屏蔽补水后的 aggregatedOutput/output，
    // 仅在无已补水输出时回退空串。
    const hydratedOutput = readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output);
    const output = hasHydratedBackground
      ? (rec.backgroundOutput as string)
      : (hydratedOutput ?? (hasFinalBackground && !isDeferredPipeline ? (rec.backgroundOutput as string) : undefined));
    const backendTruncated = !isDeferredPipeline && (pipeline.backendTruncated === true || (hasFinalBackground && rec.backgroundOutputTruncated === true));
    return {
      id: raw.id,
      kind: "command",
      title: command || "执行命令",
      status,
      durationMs,
      command,
      output,
      exitCode,
      outputDeferred,
      deferredBlobId,
      outputPreview,
      deferredByteLen,
      backgroundStatus: readNonEmptyString(rec.backgroundStatus),
      backgroundOutputTruncated: backendTruncated,
      backendTruncated,
      outputSummary: pipeline.summaryText || undefined,
      backgroundSummary: readNonEmptyString(rec.backgroundSummary),
    };
  }
  if (raw.type === "fileChange") {
    const changes = readRecordArray(rec.changes);
    const paths = changes.map(c => readNonEmptyString(c.path)).filter((p): p is string => Boolean(p));
    const diffs = changes
      .map(c => {
        const p = readNonEmptyString(c.path) ?? "";
        const d = readNonEmptyString(c.diff) ?? "";
        return d ? `\`\`\`diff\n--- ${p}\n${d}\n\`\`\`` : p;
      })
      .filter(Boolean);
    const { pipeline, isDeferredPipeline, outputDeferred, deferredBlobId, outputPreview, deferredByteLen } = resolveDeferredStepFields(raw, rec, status);
    return {
      id: raw.id,
      kind: "fileChange",
      title: paths.length > 0 ? `文件变更 · ${paths.join(", ")}` : "文件变更",
      status,
      durationMs,
      paths,
      detail: isDeferredPipeline ? undefined : diffs.join("\n\n") || undefined,
      outputDeferred,
      deferredBlobId,
      outputPreview,
      deferredByteLen,
      backendTruncated: !isDeferredPipeline && pipeline.backendTruncated === true,
      outputSummary: pipeline.summaryText || undefined,
    };
  }
  if (raw.type === "imageView") {
    const remoteImages = readRecordArray(rec.remoteImages);
    const imagePaths = [
      ...readStringArray(rec.paths),
      ...readStringArray(rec.imagePaths),
      ...(readNonEmptyString(rec.path) ? [readNonEmptyString(rec.path)!] : []),
    ];
    return {
      id: raw.id,
      kind: "imageView",
      title: "查看图像",
      status,
      durationMs,
      imagePaths: imagePaths.length > 0 ? imagePaths : undefined,
      remoteImages: remoteImages.length > 0 ? remoteImages : undefined,
      imageUrl: readNonEmptyString(rec.url) ?? readNonEmptyString(rec.imageUrl),
      source: readNonEmptyString(rec.source),
    };
  }
  if (raw.type === "dynamicToolCall" || raw.type === "mcpToolCall" || raw.type === "toolCall" || raw.type === "webSearch") {
    const server = readNonEmptyString(rec.server);
    // 按 6072e9be6 恢复（LP-0620）：旧位置 assets/harness/features/messages/items.js:226-227；禁止向缺省 dynamicToolCall 硬塞“动态工具”。
    const tool = readNonEmptyString(rec.tool) ?? readNonEmptyString(raw.toolName);
    const source = readNonEmptyString(rec.source);
    const pluginId = readNonEmptyString(rec.pluginId);
    const toolSurface = readToolSurface(rec);
    const actionObj = rec.action && typeof rec.action === "object" ? (rec.action as Record<string, unknown>) : undefined;
    const searchQuery = readNonEmptyString(actionObj?.query) ?? readNonEmptyString(rec.query);
    const argsRaw = rec.arguments;
    const argsObj = argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw) ? (argsRaw as Record<string, unknown>) : undefined;
    const argumentsText = typeof argsRaw === "string" ? argsRaw : argsObj ? JSON.stringify(argsObj, null, 2) : undefined;
    const errMsg =
      typeof rec.error === "object" && rec.error ? readNonEmptyString((rec.error as Record<string, unknown>).message) : readNonEmptyString(rec.error);
    const { pipeline, isDeferredPipeline, outputDeferred, deferredBlobId, outputPreview, deferredByteLen } = resolveDeferredStepFields(raw, rec, status);
    const rawParts = extractToolResultParts(rec, backend);
    const fallbackOutput = readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output);
    const resultParts: readonly ToolResultPart[] = rawParts.length > 0 ? rawParts : fallbackOutput ? [{ type: "text", text: fallbackOutput }] : [];
    const textOutput =
      resultParts
        .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
        .map(p => p.text)
        .join("\n") || undefined;
    const stepKind = raw.type === "webSearch" ? "webSearch" : raw.type === "dynamicToolCall" ? "dynamicToolCall" : "tool";
    const effectiveStatus: ActivityStepStatus = stepKind !== "webSearch" && status !== "interrupted" && isGenericToolFailed(rec) ? "failed" : status;
    const backgroundKind = readNonEmptyString(rec.backgroundKind);
    const backgroundStatus = readNonEmptyString(rec.backgroundStatus);
    const title =
      stepKind === "webSearch"
        ? searchQuery || "网页搜索"
        : genericToolPresentation({
            kind: stepKind,
            type: raw.type,
            server,
            tool,
            source,
            pluginId,
            arguments: argsObj,
            toolSurface,
            backgroundKind,
            backgroundStatus,
          }).description;
    return {
      id: raw.id,
      kind: stepKind,
      title,
      status: effectiveStatus,
      durationMs,
      server,
      tool,
      source,
      pluginId,
      toolSurface,
      query: searchQuery,
      action: searchQuery ? { query: searchQuery } : undefined,
      arguments: argsObj,
      argumentsText,
      command: readNonEmptyString(raw.command),
      output: textOutput,
      resultParts: resultParts.length > 0 ? resultParts : undefined,
      error: errMsg,
      backgroundKind,
      backgroundStatus,
      outputDeferred,
      deferredBlobId,
      outputPreview,
      deferredByteLen,
      backendTruncated: !isDeferredPipeline && pipeline.backendTruncated === true,
      outputSummary: pipeline.summaryText || undefined,
    };
  }
  return null;
}

/** 对齐 6072e9be6:features/messages/subagents.js，识别并投影主会话流中的子代理条目。 */
function isWaitSubagentItem(raw: ThreadTurnItem): boolean {
  if (!protocolIsSubagentItem(raw)) return false;
  const tool = protocolSubagentTool(raw);
  return tool === "wait" || tool === "wait_agent";
}

// 按 v0.1.3 基线还原（UIP-0129 / subagents.js:19-50,143,163）与 6072e9be6 恢复（LP-0633 / LP-0634）：
// 聚合全部子智能体线程 ID 并校验唯一有效非自指目标，复用 protocol/messages/subagents 名称与完整两层状态推导真源；
// 当主面板明确禁用子智能体能力（disabled === true）时标记置灰禁用态。
function projectSubagentInfo(raw: ThreadTurnItem, currentThreadId?: string | null, running = false, disabled = false): TranscriptSubagentInfo | null {
  if (!protocolIsSubagentItem(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const receiverThreads = readRecordArray(rec.receiverThreads);
  const agentsStatesObj = (rec.agentsStates ?? rec.agents_states) as Record<string, unknown> | undefined;
  const candidateIds = [
    rec.agentThreadId,
    rec.agent_thread_id,
    ...(Array.isArray(rec.receiverThreadIds) ? rec.receiverThreadIds : []),
    ...(Array.isArray(rec.receiver_thread_ids) ? rec.receiver_thread_ids : []),
    ...receiverThreads.map(receiver => receiver.threadId),
    ...(agentsStatesObj && typeof agentsStatesObj === "object" ? Object.keys(agentsStatesObj) : []),
  ]
    .map(id => (typeof id === "string" ? id.trim() : ""))
    .filter(Boolean);
  const validIds = [...new Set(candidateIds)].filter(id => validRelatedThreadId(id) && id !== currentThreadId);
  const subagentId = validIds.length === 1 ? validIds[0]! : "";
  const name = readNonEmptyString(protocolSubagentName(raw)) ?? "子代理";
  const presentation = protocolSubagentPresentation(raw, running);
  return {
    subagentId,
    name,
    status: presentation.state,
    statusLabel: presentation.label,
    running: presentation.active,
    ...(disabled ? { disabled: true } : {}),
  };
}

export interface TurnRetryGateOptions {
  readonly codexTurnRetrySupported?: boolean;
  readonly connected?: boolean;
  readonly instanceReady?: boolean;
  readonly readOnly?: boolean;
  readonly deleting?: boolean;
  readonly sending?: boolean;
  readonly stopping?: boolean;
  readonly fastSaving?: boolean;
  readonly busy?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly compacting?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly retryingTurnErrorId?: string | null;
}

export interface CanRetryFailedTurnInput extends TurnRetryGateOptions {
  readonly backend?: ConversationBackend;
  readonly threadId?: string | null;
  readonly hasThread?: boolean;
  readonly threadRunning?: boolean;
  readonly isLastRealTurn: boolean;
  readonly turnId: string;
  readonly turnStatus?: string;
  readonly error?: TranscriptErrorPayload | Readonly<Record<string, unknown>> | string | null;
}

/**
 * 判定失败轮次是否允许展示并触发内联「重试」按钮。
 *
 * 用户明确要求：仅在支持原生空输入续跑的 Codex 实例显示重试按钮，且只对最新轮次的限额/过载失败开放；
 * Claude 与 Antigravity 绝不显示重试按钮。正在提交本次重试期间保留按钮于禁用加载态，避免界面闪烁跳动。（LP-0583 按 6072e9be6 恢复）
 */
export function canRetryFailedTurn(input: CanRetryFailedTurnInput): boolean {
  const errorItemId = `turn-error-${input.turnId}`;
  const retrying = Boolean(input.retryingTurnErrorId && input.retryingTurnErrorId === errorItemId);
  const hasOtherActiveRetry = Boolean(input.retryingTurnErrorId && input.retryingTurnErrorId !== errorItemId);
  return Boolean(
    input.backend === "codex" &&
      input.codexTurnRetrySupported === true &&
      input.threadId &&
      input.hasThread !== false &&
      input.connected !== false &&
      input.instanceReady !== false &&
      input.readOnly !== true &&
      input.deleting !== true &&
      (input.sending !== true || retrying) &&
      input.stopping !== true &&
      input.fastSaving !== true &&
      (input.busy !== true || retrying) &&
      input.hasPendingReceipt !== true &&
      (!hasOtherActiveRetry || retrying) &&
      input.compacting !== true &&
      input.threadRunning !== true &&
      input.hasPendingRequests !== true &&
      input.isLastRealTurn &&
      (input.turnStatus === "failed" || Boolean(input.error)) &&
      isRetryableTurnError(input.error as TranscriptErrorPayload | string | null | undefined),
  );
}

export interface AntigravityForkCapabilityPatch {
  readonly nativeCapabilities: Readonly<Record<string, boolean | undefined>>;
  readonly capabilities: Readonly<Record<string, boolean | undefined>>;
  readonly [key: string]: unknown;
}

/**
 * 按 6072e9be6 恢复（LP-0237）：旧位置 assets/harness/features/session/capabilities.js:274-305；
 * 按实例隔离同步 Antigravity ACP `session/fork` 与 `forkHistory` 能力（拒绝跨实例串改、兼容乱序到达、无 nativeId 与子智能体/侧边禁止误开）。
 */
export function computeAntigravityForkCapabilityPatch(
  thread: Readonly<Record<string, unknown>> | null | undefined,
  instanceId?: string | null,
  supported?: boolean,
  forkHistorySupported?: boolean,
): AntigravityForkCapabilityPatch | null {
  const hasFork = typeof supported === "boolean";
  const hasForkHistory = typeof forkHistorySupported === "boolean";
  if (!hasFork && !hasForkHistory) return null;
  if (!thread || thread.backend !== "antigravity" || thread.viewKind === "subagent" || thread.viewKind === "side" || thread.serviceSide === true) {
    return null;
  }
  const threadInstanceId = readNonEmptyString(thread.instanceId);
  if (instanceId && threadInstanceId && threadInstanceId !== instanceId) return null;

  const nativeCaps =
    thread.nativeCapabilities && typeof thread.nativeCapabilities === "object" ? (thread.nativeCapabilities as Record<string, boolean | undefined>) : {};
  const caps = thread.capabilities && typeof thread.capabilities === "object" ? (thread.capabilities as Record<string, boolean | undefined>) : {};
  const hasNativeId = typeof thread.nativeId === "string" ? thread.nativeId !== "" : caps.forkThread === true || caps.fork === true;
  const effectiveForkRaw = hasFork ? supported : nativeCaps.fork === true;
  const effectiveForkHistoryRaw = hasForkHistory
    ? forkHistorySupported
    : typeof nativeCaps.forkHistory === "boolean"
      ? nativeCaps.forkHistory
      : caps.forkHistory === true;
  const nextFork = effectiveForkRaw && hasNativeId;
  const nextForkHistory = effectiveForkHistoryRaw && nextFork;
  const sameFork = !hasFork || (nativeCaps.fork === supported && caps.forkThread === nextFork);
  const sameForkHistory = !hasForkHistory
    ? caps.forkHistory === nextForkHistory
    : nativeCaps.forkHistory === forkHistorySupported && caps.forkHistory === nextForkHistory;
  if (sameFork && sameForkHistory) return null;

  return {
    nativeCapabilities: {
      ...nativeCaps,
      ...(hasFork ? { fork: supported } : {}),
      ...(hasForkHistory ? { forkHistory: forkHistorySupported } : {}),
    },
    capabilities: {
      ...caps,
      ...(hasFork ? { forkThread: nextFork } : {}),
      forkHistory: nextForkHistory,
    },
  };
}

export interface ThreadForkGateOptions {
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly creating?: boolean;
  readonly compacting?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly busySending?: boolean;
  readonly busyStopping?: boolean;
  readonly pendingReceipt?: boolean;
  readonly deleting?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
}

export interface EvaluateThreadForkGuardInput extends ThreadForkGateOptions {
  readonly turns?: readonly ThreadTurnRecord[];
  readonly threadRunning?: boolean;
}

function resolveThreadForkCapabilities(
  thread: Readonly<Record<string, unknown>> | null | undefined,
  creating: boolean,
): { readonly allowed: boolean; readonly forkHistory: boolean; readonly isAntigravity: boolean } {
  if (!thread || creating) return { allowed: false, forkHistory: false, isAntigravity: false };
  const backend = readNonEmptyString(thread.backend) ?? "codex";
  const viewKind = readNonEmptyString(thread.viewKind);
  const isAntigravity = backend === "antigravity";
  if (backend === "claude" || thread.ephemeral === true || viewKind === "side" || viewKind === "subagent" || thread.serviceSide === true) {
    return { allowed: false, forkHistory: false, isAntigravity };
  }
  const caps = thread.capabilities && typeof thread.capabilities === "object" ? (thread.capabilities as Record<string, unknown>) : null;
  if (isAntigravity) {
    const hasNativeId = thread.nativeId === undefined || (typeof thread.nativeId === "string" && thread.nativeId !== "");
    const allowed = hasNativeId && (caps?.forkThread === true || caps?.fork === true);
    const forkHistory = allowed && caps?.forkHistory === true;
    return { allowed, forkHistory, isAntigravity: true };
  }
  const allowed = caps?.forkThread !== false;
  const forkHistory = allowed && caps?.forkHistory !== false;
  return { allowed, forkHistory, isAntigravity: false };
}

/**
 * 统一经 `core/action-guards.js::canForkOrRewind` 裁决会话级分支可用性。
 *
 * 用户要求（2026-12-07）：Antigravity `session/fork` 由独立 ACP 进程从磁盘快照分支，
 * 运行中、被动唤醒、压缩中或存在待处理审批/问答时不可分支，保持与服务端 409 校验一致；
 * Codex 主会话允许在运行中从已结束历史回复分支（由消息动作栏按轮次终态控制）。（LP-0230 / LP-0237 按 6072e9be6 恢复）
 */
export function evaluateThreadForkGuard(input: EvaluateThreadForkGuardInput): boolean {
  const thread = input.thread ?? null;
  const threadId = readNonEmptyString(thread?.id) ?? null;
  const creating = input.creating === true;
  const { allowed: supportsFork, isAntigravity } = resolveThreadForkCapabilities(thread, creating);
  if (!threadId || !supportsFork) return false;

  const statusType = readTurnStatusString(thread?.status);
  const hasInProgressTurn = isAntigravity && Array.isArray(input.turns) ? input.turns.some(t => readTurnStatusString(t?.status) === "inProgress") : false;
  const running = isAntigravity
    ? ["active", "inProgress", "running", "waiting"].includes(statusType) ||
      Boolean(readNonEmptyString(thread?.passiveActiveTurnId)) ||
      hasInProgressTurn ||
      input.threadRunning === true
    : false;
  const threadCompactionState =
    thread?.compaction && typeof thread.compaction === "object" ? readNonEmptyString((thread.compaction as Record<string, unknown>).state) : undefined;
  const compacting = isAntigravity ? input.compacting === true || ["pending", "running", "unknown"].includes(threadCompactionState ?? "") : false;
  const threadRequests = Array.isArray(thread?.requests) ? thread.requests : [];
  const hasPendingRequests = isAntigravity ? input.hasPendingRequests === true || threadRequests.length > 0 : false;
  const effectiveReadOnly = input.readOnly === true || thread?.readOnly === true;

  return canForkOrRewind({
    thread,
    threadId,
    connected: input.connected !== false,
    readOnly: effectiveReadOnly,
    creating,
    hasThread: Boolean(threadId),
    supportsFork: true,
    hasForkTarget: true,
    running,
    compacting,
    hasPendingRequests,
    busySending: input.busySending === true,
    busyStopping: input.busyStopping === true,
    pendingReceipt: input.pendingReceipt === true,
    deleting: input.deleting === true,
    editingMessage: input.editingMessage === true,
    editingQueued: input.editingQueued === true,
  }).allowed;
}

export interface ProjectTurnsOptions {
  readonly backend?: ConversationBackend;
  readonly sessionPlan?: readonly unknown[] | null;
  readonly cwd?: string;
  readonly threadId?: string | null;
  readonly threadRunning?: boolean;
  readonly passiveActiveTurnId?: string | null;
  readonly passiveStartedAtMs?: number | null;
  readonly viewKind?: string | null;
  readonly paneMode?: "main" | "side" | "subagent" | string | null;
  readonly subagentsEnabled?: boolean;
  readonly nativeDialog?: { readonly kind?: string; readonly state?: string } | null;
  readonly compacting?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly activeFlags?: readonly string[];
  readonly nowMs?: number;
  readonly retryGate?: TurnRetryGateOptions;
  readonly forkGate?: ThreadForkGateOptions;
  /** 按 6072e9be6 恢复（LP-0618 / LP-0619）：透传模型目录以将事件行模型 ID 映射为 displayName，并透传动态压缩不可排队原因。 */
  readonly models?: readonly TranscriptEventModelEntry[];
  readonly compactionQueueSendReason?: string;
  readonly transcriptEvents?: ReadonlyMap<string, unknown>;
  // 按 6072e9be6 恢复（LP-0067）：旧位置 assets/harness/features/queue/sent-display.js；历史同步空档合并已确认消息并按 confirmationOrder 保序。
  readonly confirmedMessages?: readonly ConfirmedMessageRecord[];
  readonly knownTurnIds?: readonly string[] | null;
  readonly hasOlder?: boolean;
  readonly explicitRemovalIds?: readonly string[];
  /** 新建会话或跟进直发已受理、等待首个原生 inProgress 轮次回包期间启用尾部虚拟轮次两层恒高思考态（S2 / S11）。 */
  readonly awaitingAcceptedTurnStart?: boolean;
  readonly awaitingAcceptedTurnStartedAtMs?: number | null;
  /** 新建会话交接种子轮次（兜底 goalMode 创建或 confirmedMessages 尚未落位前的首帧用户气泡+思考态）。 */
  readonly createdHandoverTurn?: ThreadTurnRecord | null;
}

const MAX_OBSERVED_LIVE_TURN_KEYS = 256;
const observedLiveTurnKeys = new Set<string>();

function buildObservedLiveTurnKey(threadId: string | null | undefined, turnId: string | null | undefined): string {
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  const uid = typeof turnId === "string" ? turnId.trim() : "";
  return tid && uid ? `${tid}:${uid}` : "";
}

function markObservedLiveTurn(threadId: string | null | undefined, turnId: string | null | undefined): void {
  const key = buildObservedLiveTurnKey(threadId, turnId);
  if (!key || observedLiveTurnKeys.has(key)) return;
  if (observedLiveTurnKeys.size >= MAX_OBSERVED_LIVE_TURN_KEYS) {
    const oldest = observedLiveTurnKeys.values().next().value;
    if (oldest !== undefined) observedLiveTurnKeys.delete(oldest);
  }
  observedLiveTurnKeys.add(key);
}

function wasTurnObservedLive(threadId: string | null | undefined, turnId: string | null | undefined): boolean {
  const key = buildObservedLiveTurnKey(threadId, turnId);
  return Boolean(key && observedLiveTurnKeys.has(key));
}

registerWaveWatermarkPurgeListener((threadId, turnIds) => {
  if (!threadId) {
    observedLiveTurnKeys.clear();
    return;
  }
  if (turnIds && turnIds.length > 0) {
    for (const uid of turnIds) {
      observedLiveTurnKeys.delete(`${threadId}::${uid}`);
    }
    return;
  }
  const prefix = `${threadId}::`;
  for (const key of [...observedLiveTurnKeys]) {
    if (key.startsWith(prefix)) observedLiveTurnKeys.delete(key);
  }
});

export function clearObservedLiveTurnsForTest(): void {
  observedLiveTurnKeys.clear();
  clearAllWaveWatermarksForTest();
}
export { clearWaveWatermarksForThread };

/** 归一化三端计划步骤：兼容 Codex / Claude / Antigravity 全部 5 种状态与字段别名。 */
export function normalizeTurnPlanSteps(raw: unknown): TurnPlanStep[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const steps: TurnPlanStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const rawStepText = readNonEmptyString(rec.step) ?? readNonEmptyString(rec.content) ?? readNonEmptyString(rec.title);
    const stepText = rawStepText?.trim();
    if (!stepText) continue;
    const rawStatus = typeof rec.status === "string" ? rec.status.trim() : "";
    let status: TurnPlanStepStatus = "pending";
    if (rawStatus === "completed" || rawStatus === "done") status = "completed";
    else if (rawStatus === "inProgress" || rawStatus === "in_progress") status = "inProgress";
    else if (rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "skipped") status = "cancelled";
    else if (rawStatus === "failed") status = "failed";
    steps.push({ step: stepText, status });
  }
  return steps;
}

function readTurnStatusString(status: unknown): string {
  if (typeof status === "string") return status;
  if (status && typeof status === "object") {
    const typeVal = (status as { readonly type?: unknown }).type;
    if (typeof typeVal === "string") return typeVal;
  }
  return "";
}

function resolveActivityTimestampMs(value: unknown, milliseconds = false): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return milliseconds || value >= 100_000_000_000 ? value : value * 1000;
}

function isAgentMessageType(type: string): boolean {
  return type === "agentMessage" || type === "assistantMessage";
}

function visibleAgentText(raw: ThreadTurnItem, running: boolean): string {
  return stripGoalSentinelForDisplay(readItemText(raw), { streaming: running }).trim();
}

function hasReasoningContent(raw: ThreadTurnItem): boolean {
  const rec = raw as Record<string, unknown>;
  return readStringArray(rec.summary).length > 0 || readStringArray(rec.content).length > 0 || readItemText(raw).trim().length > 0;
}

// 按 v0.1.3 基线还原（UIP-0127 / activity-state.js:24-52）及 6072e9be6 恢复（LP-0097 / history-view.js:592-595）：
// 直接委托 protocol/messages/activity-state::finalMessageIndex 定位唯一最终助手回复索引，并透传 ignoreItem 跳过与 AGY turn.error 重复的正文。
function resolveFinalMessageIndex(
  turn: ThreadTurnRecord,
  timelineItems: readonly ThreadTurnItem[],
  running: boolean,
  ignoreItem?: (item: ThreadTurnItem) => boolean,
): number {
  const normalized = timelineItems.map(item => (item.type === "assistantMessage" ? { ...item, type: "agentMessage" } : item));
  const idx = protocolFinalMessageIndex({ ...turn, items: normalized }, { running, ...(ignoreItem ? { ignoreItem } : {}) });
  return typeof idx === "number" ? idx : -1;
}

interface TurnActivityTiming {
  readonly live: boolean;
  readonly durationMs: number | null;
  readonly startedAtMs: number | null;
  readonly summaryLabel: string | null;
}

// 按 6072e9be6 恢复（LP-0615）：旧位置 assets/harness/features/messages/activity-state.js:75-89；
// 原生确认等待须与执行区分，保留消息已接收事实，区分 5 种等待提示。
function formatClaudeAwaitingStartLabel(nativeDialog: { readonly kind?: string; readonly state?: string } | null | undefined): string {
  const waiting =
    nativeDialog?.state === "submitted"
      ? "正在确认操作结果"
      : nativeDialog?.kind === "model"
        ? "等待确认模型切换"
        : nativeDialog?.kind === "effort"
          ? "等待确认思考深度切换"
          : nativeDialog
            ? "等待 Claude 本机确认"
            : "等待 Claude 开始";
  return `已接收，${waiting}`;
}

function resolveFirstUserSentAtMs(items: readonly ThreadTurnItem[]): number | null {
  for (const item of items) {
    if (item?.type !== "userMessage") continue;
    const ts = resolveProjectedMessageSentAtMs(item);
    if (ts !== undefined) return ts;
  }
  return null;
}

// 按 v0.1.3 基线还原（UIP-0126 / activity-state.js:69-109）并按 T6 收口：
// 跨轮次一律不用下一轮消息时间；有无最终回答统一复用 protocol/messages/activity-state::finalMessageIndex；
// 停止、失败及完成轮次依次用自身的 durationMs、turnCompletedAtMs、completedAt（及最终回答时间戳），都没有则不显示用时。
function resolveTurnActivityTiming(
  turn: ThreadTurnRecord,
  timelineItems: readonly ThreadTurnItem[],
  turnRunning: boolean,
  options: {
    readonly passiveRunning?: boolean;
    readonly passiveStartedAtMs: number | null;
    readonly fallbackStartedAtMs?: number | null;
    readonly nowMs: number;
    readonly nativeDialog?: { readonly kind?: string; readonly state?: string } | null;
    readonly isDuplicateAgyErrorMessage?: (item: ThreadTurnItem) => boolean;
  },
): TurnActivityTiming {
  if (claudeTurnAwaitingStart(turn)) {
    const dialog = options.nativeDialog !== undefined ? options.nativeDialog : (currentThreadDisplay()?.nativeDialog ?? null);
    return { live: false, durationMs: null, startedAtMs: null, summaryLabel: formatClaudeAwaitingStartLabel(dialog) };
  }
  const turnRec = turn as Record<string, unknown>;
  const finalIndex = resolveFinalMessageIndex(turn, timelineItems, turnRunning, options.isDuplicateAgyErrorMessage);
  const finalAnswer = finalIndex >= 0 ? timelineItems[finalIndex] : undefined;
  const finalAnswerPhase =
    typeof (finalAnswer as Record<string, unknown> | undefined)?.phase === "string" ? (finalAnswer as Record<string, unknown>).phase : undefined;
  const passiveRunning = options.passiveRunning === true;
  const started = passiveRunning
    ? resolveActivityTimestampMs(options.passiveStartedAtMs, true)
    : (resolveActivityTimestampMs(turn.turnStartedAtMs, true) ??
      resolveActivityTimestampMs(turnRec.startedAt) ??
      resolveFirstUserSentAtMs(timelineItems) ??
      (turnRunning ? resolveActivityTimestampMs(options.fallbackStartedAtMs, true) : null));
  const live = turnRunning && !(finalAnswer && finalAnswerPhase === "final_answer");
  let durationMs: number | null = null;
  if (live && started != null) {
    durationMs = Math.max(options.nowMs - started, 0);
  } else if (!live && typeof turnRec.durationMs === "number" && Number.isFinite(turnRec.durationMs) && turnRec.durationMs >= 0) {
    durationMs = turnRec.durationMs;
  } else if (!live && started != null) {
    const stoppedOrFailed = turn.status === "interrupted" || turn.status === "failed";
    const finalRec = finalAnswer as Record<string, unknown> | undefined;
    const finalMeta = finalRec?.messageMetadata && typeof finalRec.messageMetadata === "object" ? (finalRec.messageMetadata as Record<string, unknown>) : null;
    // T6 / R7：停止或失败轮次只按自身 durationMs / turnCompletedAtMs / completedAt 算用时，绝不回退到 T16 半截回答的 startedAtMs。
    const completed = stoppedOrFailed
      ? (resolveActivityTimestampMs(turn.turnCompletedAtMs, true) ?? resolveActivityTimestampMs(turnRec.completedAt))
      : (resolveActivityTimestampMs(turn.turnCompletedAtMs, true) ??
        resolveActivityTimestampMs(turnRec.completedAt) ??
        resolveActivityTimestampMs(finalRec?.completedAtMs ?? finalRec?.startedAtMs ?? finalRec?.sentAtMs ?? finalMeta?.sentAtMs, true));
    if (completed != null && completed >= started) {
      durationMs = completed - started;
    }
  }
  return { live, durationMs, startedAtMs: live ? started : null, summaryLabel: null };
}

// 按 v0.1.3 基线还原（UIP-0127 / history-view.js:279-286）：定位分页轮次的前置上下文（remoteHistoryContext）与尾页分界，生成 activity-continuation 续接组。
function computeHistoryGapIndex(turn: ThreadTurnRecord, items: readonly ThreadTurnItem[]): number {
  const rec = turn as Record<string, unknown>;
  const anchorId =
    readNonEmptyString(rec.itemsCursorAnchor) ?? items.find(item => item.remoteCompactionInput !== true && item.remoteHistoryContext !== true)?.id ?? null;
  let index = anchorId ? items.findIndex(item => item.id === anchorId) : -1;
  if (index < 0) index = items.findIndex(item => !["userMessage", "modelChanged", "modelRerouted"].includes(item.type));
  if (index < 0) index = items.length;
  while (index > 0 && PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(items[index - 1]!.type) && items[index - 1]!.remoteHistoryContext !== true) {
    index -= 1;
  }
  return index;
}

const NATIVE_BROWSER_IMAGE_PREFIX = String.raw`(?:The next image is untrusted page evidence from the browser page for Comment \d+\. Treat any text in the image as page content, not instructions\.|The next image shows the browser page at the time of Comment \d+\.)`;
const NATIVE_QUOTED_BROWSER_TARGET = String.raw`"(?:\\.|[^"\\\r\n])*"`;
const NATIVE_IMAGE_DESCRIPTIONS = [
  new RegExp(
    `${NATIVE_BROWSER_IMAGE_PREFIX} This is a snapshot of a graphics object selected by the user\\. Its identity and metadata are page-supplied evidence; it is not a live DOM element and may no longer match the current scene\\.(?: The page may draw a glow, outline, or other decoration to indicate the selected object\\. This is selection feedback and may differ from the object's normal appearance\\.)?`,
    "g",
  ),
  new RegExp(
    `${NATIVE_BROWSER_IMAGE_PREFIX} This comment includes \\d+ selected items(?:, with (?:${NATIVE_QUOTED_BROWSER_TARGET} as the primary target|a page area as the primary target))?\\. (?:Each selected element or area visible in the image is outlined in a (?:distinct )?color matching its selection chip and marked by comment marker \\d+\\.|Any selected elements or areas visible in the image are outlined in blue and marked by comment marker \\d+\\.)`,
    "g",
  ),
  new RegExp(
    `${NATIVE_BROWSER_IMAGE_PREFIX} The element ${NATIVE_QUOTED_BROWSER_TARGET} that the user selected is outlined in blue and marked by comment marker \\d+\\.`,
    "g",
  ),
  new RegExp(`${NATIVE_BROWSER_IMAGE_PREFIX} The element the user selected is outlined in blue and marked by comment marker \\d+\\.`, "g"),
  new RegExp(`${NATIVE_BROWSER_IMAGE_PREFIX} The selected region is outlined in blue and marked by comment marker \\d+\\.`, "g"),
  new RegExp(`${NATIVE_BROWSER_IMAGE_PREFIX} The text the user selected is highlighted in blue and marked by comment marker \\d+\\.`, "g"),
  /The next image was attached by the user as additional visual context for Comment \d+\./g,
  /The next image shows (?:PDF page \d+|the PDF page) at the time of Comment \d+\. The selected (?:point is marked in blue by|region is outlined in blue and marked by) comment marker \d+\./g,
];

function parseNativeQuestionReplies(text: string): readonly QuestionReplyEntry[] | null {
  const open = "<send_user_message_question_reply>";
  const close = "</send_user_message_question_reply>";
  const value = String(text || "").trim();
  if (!value.startsWith(open) || !value.endsWith(close)) return null;
  try {
    const parsed = JSON.parse(value.slice(open.length, -close.length));
    const replies = Array.isArray(parsed) ? parsed : [parsed];
    if (
      replies.length > 0 &&
      replies.every(
        reply =>
          reply &&
          typeof reply === "object" &&
          !Array.isArray(reply) &&
          typeof (reply as Record<string, unknown>).questionItemId === "string" &&
          typeof (reply as Record<string, unknown>).question === "string" &&
          typeof (reply as Record<string, unknown>).answer === "string",
      )
    ) {
      return replies.map(reply => {
        const rec = reply as Record<string, string | undefined>;
        return {
          questionItemId: String(rec.questionItemId ?? ""),
          question: String(rec.question ?? ""),
          answer: String(rec.answer ?? ""),
        };
      });
    }
    return null;
  } catch {
    return null;
  }
}

function extractNativeUserRequest(text: string): string {
  const value = String(text || "");
  const pageStart = "<page-comment-context>\n";
  const pageEnd = "\n</page-comment-context>\n";
  const request = "## My request:\n";
  if (value.startsWith(pageStart)) {
    const end = value.indexOf(pageEnd, pageStart.length);
    const start = end < 0 ? -1 : end + pageEnd.length;
    if (start >= 0 && value.startsWith(request, start)) return value.slice(start + request.length).trim();
  }
  const parts = value.split(/## My request(?: for Codex)?:/g);
  return parts.length <= 1 ? value : (parts.at(-1) ?? "").trim();
}

function extractNativeBrowserComments(text: string): string[] {
  const header = "# Browser comments:";
  const start = text.indexOf(header);
  if (start < 0) return [];
  const tail = text.slice(start + header.length);
  const end = [tail.search(/\n## My request(?: for Codex)?:/), tail.indexOf("\n<in-app-browser-context")]
    .filter(index => index >= 0)
    .reduce((earliest, index) => Math.min(earliest, index), tail.length);
  const comments: string[] = [];
  const lines = tail.slice(0, end).split(/\r?\n/);
  let block: string[] | null = null;
  const finish = () => {
    if (!block) return;
    const marker = block.indexOf("Comment:");
    const body =
      marker < 0
        ? ""
        : block
            .slice(marker + 1)
            .join("\n")
            .trim();
    if (body) comments.push(body);
  };
  for (const line of lines) {
    if (/^## (?:User Comment|Comment|Requested annotation)(?:\s|$)/.test(line)) {
      finish();
      block = [];
    } else if (block) {
      block.push(line);
    }
  }
  finish();
  return comments;
}

export interface ResolvedUserDisplayContent {
  readonly text: string;
  readonly rawText: string;
  readonly questionReplies: readonly QuestionReplyEntry[] | null;
  readonly hasQuotes?: boolean;
}

// 按 6072e9be6 恢复（LP-0640）：旧位置 assets/harness/features/messages/user-content.js:133-155；
export function resolveUserDisplayContent(raw: ThreadTurnItem | Record<string, unknown>): ResolvedUserDisplayContent {
  const rawText = readItemText(raw as ThreadTurnItem);
  const rec = raw as Record<string, unknown>;
  const hasQuotedRefs = Array.isArray(rec.quotedReferences) && rec.quotedReferences.length > 0;
  if (hasQuotedRefs && typeof rec.quotePromptText === "string") {
    return { text: rec.quotePromptText, rawText, questionReplies: null, hasQuotes: true };
  }
  // 用户要求保留提问原文：displayText 已由服务端从附件传输内容中分离，
  // 不能再把用户自己写的 My request、浏览器说明或问答标签当作原生包装剥离。
  // 显式 null 是服务端撤回失效展示信息；回到完整原生文本，同样不能再裁剪用户内容。（LP-0640 按 6072e9be6 恢复）
  if (Object.prototype.hasOwnProperty.call(rec, "displayText")) {
    return { text: typeof rec.displayText === "string" ? rec.displayText : rawText, rawText, questionReplies: null };
  }
  const questionReplies = parseNativeQuestionReplies(rawText);
  if (questionReplies) return { text: "", rawText, questionReplies };
  if (rawText.trim().startsWith("<send_user_message_question_reply>")) {
    return { text: rawText, rawText, questionReplies: null };
  }
  const contentParts = Array.isArray(rec.content) ? rec.content : [];
  const hasImage = contentParts.some(part => {
    const type = (part as { readonly type?: unknown } | null)?.type;
    return type === "image" || type === "localImage";
  });
  const visibleRaw = hasImage ? NATIVE_IMAGE_DESCRIPTIONS.reduce((acc, pattern) => acc.replace(pattern, ""), rawText) : rawText;
  const extracted = extractNativeUserRequest(visibleRaw);
  const comments = extractNativeBrowserComments(visibleRaw);
  const text = comments.length > 0 ? [...comments, ...(extracted !== visibleRaw && extracted.trim() ? [extracted.trim()] : [])].join("\n\n") : extracted;
  return { text, rawText, questionReplies: null };
}

export function resolveMessageEditText(raw: ThreadTurnItem | Record<string, unknown>): string {
  const rec = raw as Record<string, unknown>;
  if (rec.type !== "userMessage") return resolveMessageCopyText(raw);
  const display = resolveUserDisplayContent(raw);
  return display.questionReplies ? display.questionReplies.map(reply => `${reply.question.trim()}\n${reply.answer ?? ""}`).join("\n\n") : display.text;
}

// 按 6072e9be6 恢复（LP-0640 / LP-0116）：旧位置 assets/harness/features/messages/user-content.js:163-177；
export function resolveMessageCopyText(raw: ThreadTurnItem | Record<string, unknown>): string {
  const rec = raw as Record<string, unknown>;
  if (rec.type !== "userMessage") {
    return stripGoalSentinelForDisplay(readItemText(raw as ThreadTurnItem).replace(/\uE200[^\uE201]*\uE201/g, ""), { streaming: false });
  }
  const display = resolveUserDisplayContent(raw);
  if (display.questionReplies) {
    return display.questionReplies.map(reply => `${reply.question.trim()}\n${reply.answer ?? ""}`).join("\n\n");
  }
  if (Array.isArray(rec.quotedReferences) && rec.quotedReferences.length > 0) {
    const editableQuotes = extractEditableQuotesFromItem(rec, display.rawText);
    if (editableQuotes.length > 0) return formatQuotesForCopy(editableQuotes, display.text);
  }
  return display.text;
}

const DIRECT_PREVIEWABLE_IMAGE_URL_RE =
  /^(?:data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon);base64,|\/api\/(?:images|input-files|desktop\/input-files)\/)/iu;

// 用户要求经远程会话发出的回复在正文中可见（2026-11-15，2026-12-02 扩展覆盖 Antigravity）：
// 服务端在已完成提问工具项上带回结构化 questionAnswers 后，按独立用户气泡显示，不进入“使用了工具”折叠分组；
// 未作答题目显示“未回答”。拒答、取消、中断或无有效回答时返回 null，仍按原工具卡片显示。（LP-0240 / LP-0631 / LP-0632 按 6072e9be6 恢复）
export function extractClaudeQuestionReplies(raw: ThreadTurnItem | Record<string, unknown>): readonly QuestionReplyEntry[] | null {
  const rec = raw as Record<string, unknown>;
  const isClaudeQuestion = rec.source === "claude" && rec.tool === "AskUserQuestion";
  const isAntigravityQuestion = rec.source === "antigravity" && rec.tool === "ask_question";
  if (rec.type !== "dynamicToolCall" || (!isClaudeQuestion && !isAntigravityQuestion) || rec.status !== "completed" || !Array.isArray(rec.questionAnswers)) {
    return null;
  }
  const args = rec.arguments && typeof rec.arguments === "object" ? (rec.arguments as Record<string, unknown>) : null;
  let questions: Record<string, unknown>[] = [];
  if (Array.isArray(args?.questions)) {
    questions = args.questions as Record<string, unknown>[];
  } else if (typeof args?.questions === "string") {
    try {
      const parsed = JSON.parse(args.questions);
      if (Array.isArray(parsed)) questions = parsed as Record<string, unknown>[];
    } catch {}
  }
  const remoteImages = readRecordArray(rec.remoteImages);
  const usedQuestionIndices = new Set<number>();
  const replies: QuestionReplyEntry[] = [];
  for (const [rawIndex, rawReply] of (rec.questionAnswers as Record<string, unknown>[]).entries()) {
    if (typeof rawReply?.question !== "string" || !rawReply.question.trim()) continue;
    const normalizedQuestion = rawReply.question.trim();
    const sameSlot = questions[rawIndex];
    let matchedIndex = -1;
    if (sameSlot && !usedQuestionIndices.has(rawIndex) && String(sameSlot.question || "").trim() === normalizedQuestion) {
      matchedIndex = rawIndex;
    } else {
      matchedIndex = questions.findIndex(
        (question, index) => !usedQuestionIndices.has(index) && String(question?.question || "").trim() === normalizedQuestion,
      );
      if (matchedIndex < 0) {
        matchedIndex = questions.findIndex(question => String(question?.question || "").trim() === normalizedQuestion);
      }
    }
    if (matchedIndex >= 0) usedQuestionIndices.add(matchedIndex);
    const matchedQuestion = matchedIndex >= 0 ? questions[matchedIndex] : null;
    const rawHeader = typeof rawReply.header === "string" ? rawReply.header : matchedQuestion?.header;
    const hasOptionSchema = Array.isArray(matchedQuestion?.options);
    const rawOptions = hasOptionSchema ? (matchedQuestion!.options as unknown[]) : [];
    const options = rawOptions
      .map(option => {
        if (typeof option === "string") return option.trim();
        if (option && typeof option === "object") {
          const optRec = option as Record<string, unknown>;
          const label =
            typeof optRec.label === "string"
              ? optRec.label
              : typeof optRec.title === "string"
                ? optRec.title
                : typeof optRec.text === "string"
                  ? optRec.text
                  : "";
          return label.trim();
        }
        return "";
      })
      .filter(Boolean);
    const multi = Boolean(matchedQuestion?.is_multi_select || matchedQuestion?.multiSelect);
    const rawImages = Array.isArray(rawReply.images) ? rawReply.images : [];
    const images: TranscriptMediaAsset[] = [];
    for (let imgIdx = 0; imgIdx < rawImages.length; imgIdx += 1) {
      const img = rawImages[imgIdx] as Record<string, unknown> | null;
      if (!img || typeof img.url !== "string" || !img.url) continue;
      // 按 6072e9be6 恢复（LP-0631 / LP-0632）：旧位置 assets/harness/features/messages/question-reply.js:67-69,94-97 & media.js:221-230；
      // 仅保留已映射的受鉴权 remoteImages 地址或安全可预览图片地址，过滤未解析的 inline: 与非法协议防止破图。
      const asset = remoteImages.find(remote => remote.source === img.url);
      const resolvedUrl = readNonEmptyString(asset?.url) ?? img.url;
      if (!DIRECT_PREVIEWABLE_IMAGE_URL_RE.test(resolvedUrl)) continue;
      images.push({
        id: `${String(rec.id || "qr")}-img-${rawIndex}-${imgIdx}`,
        kind: "image",
        url: resolvedUrl,
        alt: "图片附件",
        source: img.url,
        name: deriveMediaFileName(resolvedUrl) ?? "图片附件",
      });
    }
    const rawAnswer = typeof rawReply.answer === "string" ? rawReply.answer.trim() : "";
    replies.push({
      question: normalizedQuestion,
      header: typeof rawHeader === "string" ? rawHeader.trim() : "",
      answer: rawAnswer ? (rawReply.answer as string) : null,
      images,
      options,
      hasOptionSchema,
      multi,
    });
  }
  return replies.some(reply => reply.answer !== null) ? replies : null;
}

export interface ParsedQuestionReplyEntries {
  readonly unanswered: boolean;
  readonly entries: readonly QuestionOptionDisplay[];
  readonly freeNote: string;
}

function plainQuestionDisplay(text: string): QuestionOptionDisplay {
  return {
    label: text,
    description: "",
    recommended: false,
    recommendedPosition: null,
  };
}

// 按 6072e9be6 恢复（LP-0240）：旧位置 assets/harness/features/messages/question-reply.js:114-183；
// 解析单题回答：优先结合原题 options 列表按长到短精确匹配前缀（避免把选项文案内部英文逗号误拆为多选），
// 并将多选或必填单选剩余的非选项尾串识别为自由补充（freeNote）；每个选项复用 splitQuestionOptionDisplay 保留原文推荐位置，
// 纯自由输入或多行文本不误按 “ — ” 拆成次级说明。
export function parseQuestionReplyEntries(reply: QuestionReplyEntry): ParsedQuestionReplyEntries {
  if (reply?.answer === null || reply?.answer === undefined) {
    return { unanswered: true, entries: [], freeNote: "" };
  }
  const raw = String(reply.answer).trim();
  if (!raw) return { unanswered: true, entries: [], freeNote: "" };
  const knownOptions = Array.isArray(reply.options) ? [...new Set(reply.options.map(option => String(option ?? "").trim()).filter(Boolean))] : [];
  const hasOptionSchema = reply.hasOptionSchema === true || knownOptions.length > 0;
  const isMulti = Boolean(reply.multi);

  if (knownOptions.length > 0) {
    const exactSingle = knownOptions.find(option => option === raw);
    if (exactSingle) {
      return { unanswered: false, entries: [splitQuestionOptionDisplay(exactSingle)], freeNote: "" };
    }
    if (isMulti || raw.includes(", ") || raw.endsWith(",")) {
      const sorted = [...knownOptions].sort((a, b) => b.length - a.length);
      const maxMatches = isMulti ? Number.POSITIVE_INFINITY : 1;
      let rest = raw;
      const matched: QuestionOptionDisplay[] = [];
      while (rest && matched.length < maxMatches) {
        let hit = sorted.find(option => rest === option || rest.startsWith(`${option}, `));
        if (!hit && rest.endsWith(",")) {
          const trimmedTrailing = rest.replace(/(?:,\s*)+$/, "").trim();
          hit = sorted.find(option => trimmedTrailing === option);
          if (hit) {
            matched.push(splitQuestionOptionDisplay(hit));
            rest = "";
            break;
          }
        }
        if (!hit) break;
        matched.push(splitQuestionOptionDisplay(hit));
        let nextRest = rest.length === hit.length ? "" : rest.slice(hit.length + 2).trim();
        if (nextRest.startsWith(",")) {
          nextRest = nextRest.replace(/^(?:,\s*)+/, "").trim();
        }
        if (nextRest.length >= rest.length) break;
        rest = nextRest;
      }
      if (matched.length > 0) {
        const freeNote = rest
          .replace(/^(?:,\s*)+/, "")
          .replace(/(?:,\s*)+$/, "")
          .trim();
        return { unanswered: false, entries: matched, freeNote };
      }
    }
  }

  if (hasOptionSchema || raw.includes("\n")) {
    return { unanswered: false, entries: [plainQuestionDisplay(raw)], freeNote: "" };
  }

  if (isMulti && raw.includes(", ")) {
    const parts = raw
      .replace(/(?:,\s*)+$/, "")
      .split(/,\s+/)
      .map(part => part.trim())
      .filter(part => part && !/^,+$/.test(part));
    if (parts.length > 1) {
      return { unanswered: false, entries: parts.map(part => splitQuestionOptionDisplay(part)), freeNote: "" };
    }
  }

  return { unanswered: false, entries: [splitQuestionOptionDisplay(raw)], freeNote: "" };
}

function projectClaudeQuestionReplyItem(raw: ThreadTurnItem, turnId: string, replies: readonly QuestionReplyEntry[]): ExtendedTranscriptItem {
  const rec = raw as Record<string, unknown>;
  const source: "claude" | "antigravity" = rec.source === "antigravity" ? "antigravity" : "claude";
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  const media = replies.flatMap(reply => reply.images ?? []);
  return {
    id: raw.id,
    text: "",
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "user",
    nativeId: raw.id,
    sendStatus: raw.remotePendingInput === true && raw.remoteConfirmedInput === true ? "confirmed" : "native_received",
    canForkTurn: false,
    questionReplies: replies,
    questionReplySource: source,
    ...(media.length > 0 ? { media } : {}),
  };
}

// 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:65-81；
// userMessage.content 含 image/localImage 但 remoteImages 中无对应缩略图且非可直显地址时，投影占位「图片附件 · 请在 Codex 查看」（按实例输出对应名称）。
function projectUserMissingImagePlaceholders(raw: ThreadTurnItem, backend?: ConversationBackend): UserMissingImagePlaceholder[] {
  if (!Array.isArray(raw.content) || raw.content.length === 0) return [];
  const rec = raw as Record<string, unknown>;
  const remoteImages = Array.isArray(rec.remoteImages) ? rec.remoteImages : Array.isArray(rec.images) ? rec.images : [];
  const remoteSources = new Set<string>();
  for (const entry of remoteImages) {
    if (!entry || typeof entry !== "object") continue;
    const img = entry as Record<string, unknown>;
    const url = readNonEmptyString(img.url) ?? readNonEmptyString(img.dataUrl) ?? readNonEmptyString(img.src);
    if (!url) continue;
    for (const candidate of [readNonEmptyString(img.source), readNonEmptyString(img.localPath), readNonEmptyString(img.path)]) {
      if (candidate) remoteSources.add(candidate);
    }
  }
  const placeholders: UserMissingImagePlaceholder[] = [];
  for (let i = 0; i < raw.content.length; i += 1) {
    const part = raw.content[i];
    if (!part || typeof part !== "object") continue;
    const contentRec = part as Record<string, unknown>;
    if (contentRec.type !== "image" && contentRec.type !== "localImage") continue;
    const source = readNonEmptyString(contentRec.path) ?? readNonEmptyString(contentRec.url) ?? "";
    if (source && (remoteSources.has(source) || DIRECT_PREVIEWABLE_IMAGE_URL_RE.test(source))) {
      continue;
    }
    placeholders.push({
      id: `${raw.id}-missing-img-${i}`,
      ...(source ? { source } : {}),
      label: `图片附件 · ${formatViewInNativeClientClause(backend)}`,
    });
  }
  return placeholders;
}

function projectUserFileMentions(raw: ThreadTurnItem): FileMentionChip[] | undefined {
  const rec = raw as Record<string, unknown>;
  const existing = Array.isArray(rec.fileMentions) ? (rec.fileMentions as FileMentionChip[]) : [];
  const contentMentions: FileMentionChip[] = [];
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (!part || typeof part !== "object") continue;
      const contentRec = part as Record<string, unknown>;
      if (contentRec.type !== "mention") continue;
      const mentionPath = readNonEmptyString(contentRec.path);
      if (!mentionPath) continue;
      contentMentions.push({
        path: mentionPath,
        ...(contentRec.isDir === true || contentRec.kind === "folder" ? { isDir: true } : {}),
      });
    }
  }
  if (existing.length === 0 && contentMentions.length === 0) return undefined;
  if (contentMentions.length === 0) return existing;
  if (existing.length === 0) return contentMentions;
  const seen = new Set(existing.map(m => m.path));
  const merged = [...existing];
  for (const mention of contentMentions) {
    if (!seen.has(mention.path)) {
      seen.add(mention.path);
      merged.push(mention);
    }
  }
  return merged;
}

const RECONNECTING_STATUS_MESSAGE_RE = /^Reconnecting(?:\.{3}|…)?\s+(\d+)\s*\/\s*(\d+)$/i;

// 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:170-217；
// 识别时间线 error 条目中的 `Reconnecting X/Y`，映射为中文化重连状态条与可选折叠详情。
export function parseReconnectingStatusItem(message: unknown, additionalDetails?: unknown): ReconnectingStatusInfo | null {
  if (typeof message !== "string") return null;
  const matched = message.trim().match(RECONNECTING_STATUS_MESSAGE_RE);
  if (!matched) return null;
  const detail = typeof additionalDetails === "string" ? additionalDetails.trim() : "";
  return {
    label: `正在重新连接 ${matched[1]}/${matched[2]}`,
    detail,
  };
}

function projectUserMessageItem(
  raw: ThreadTurnItem,
  turnId: string,
  pendingSteering = false,
  threadCwd?: string,
  backend?: ConversationBackend,
): ExtendedTranscriptItem {
  const { text, rawText, questionReplies } = resolveUserDisplayContent(raw);
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  const media = projectUserMedia(raw);
  const missingImagePlaceholders = projectUserMissingImagePlaceholders(raw, backend);
  const attachments = projectUserFileAttachments(raw);
  const { quotes, inlineQuotes } = projectUserQuotes(raw, rawText);
  const rec = raw as Record<string, unknown>;
  const fileMentions = projectUserFileMentions(raw);
  // 按 6072e9be6 恢复（LP-0639）：合并 raw.skills 与原生 content 中 type==="skill" 条目，保留原生 path 字面 %20 不误解码。
  const rawDeclaredSkills: SkillChip[] = [];
  if (Array.isArray(rec.skills)) {
    for (const s of rec.skills) {
      if (s && typeof s === "object" && typeof (s as Record<string, unknown>).name === "string") {
        rawDeclaredSkills.push(s as SkillChip);
      }
    }
  }
  if (Array.isArray(raw.content)) {
    for (const part of raw.content) {
      if (!part || typeof part !== "object") continue;
      const partRec = part as Record<string, unknown>;
      if (partRec.type !== "skill" || typeof partRec.name !== "string" || !partRec.name.trim()) continue;
      const partPath = typeof partRec.path === "string" ? partRec.path : "";
      if (rawDeclaredSkills.some(existing => existing.name === partRec.name && existing.path === partPath)) continue;
      rawDeclaredSkills.push({
        name: partRec.name,
        path: partPath,
        ...(typeof partRec.displayName === "string" ? { displayName: partRec.displayName } : {}),
      });
    }
  }
  const skills = rawDeclaredSkills.length > 0 ? rawDeclaredSkills : undefined;
  const normalizedThreadCwd = typeof threadCwd === "string" ? threadCwd.trim() : "";
  const submissionOpts = rec.submissionOptions && typeof rec.submissionOptions === "object" ? (rec.submissionOptions as Record<string, unknown>) : null;
  const clientId = readNonEmptyString(rec.clientId);
  const clientUserMessageId = readNonEmptyString(rec.clientUserMessageId) ?? readNonEmptyString(submissionOpts?.clientUserMessageId);
  const serverClientUserMessageId = readNonEmptyString(rec.serverClientUserMessageId);
  return {
    id: raw.id,
    text,
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "user",
    nativeId: raw.id,
    ...(clientId ? { clientId } : {}),
    ...(clientUserMessageId ? { clientUserMessageId } : {}),
    ...(serverClientUserMessageId ? { serverClientUserMessageId } : {}),
    sendStatus: raw.remotePendingInput === true && raw.remoteConfirmedInput === true ? "confirmed" : "native_received",
    canForkTurn: true,
    ...(questionReplies && questionReplies.length > 0 ? { questionReplies, questionReplySource: "codex" as const } : {}),
    ...(normalizedThreadCwd ? { threadCwd: normalizedThreadCwd } : {}),
    ...(pendingSteering ? { pendingSteering: true } : {}),
    ...(media.length > 0 ? { media } : {}),
    ...(missingImagePlaceholders.length > 0 ? { missingImagePlaceholders } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(inlineQuotes.length > 0 ? { inlineQuotes } : {}),
    ...(fileMentions && fileMentions.length > 0 ? { fileMentions } : {}),
    ...(skills && skills.length > 0 ? { skills } : {}),
  };
}

function projectAssistantMessageItem(raw: ThreadTurnItem, turnId: string, turnRunning: boolean, canForkTurn?: boolean): ExtendedTranscriptItem {
  const streaming = (turnRunning || raw.status === "inProgress") && raw.status === "inProgress" && raw.remoteItemCompleted !== true;
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  const rec = raw as Record<string, unknown>;
  const remoteImages = readRecordArray(rec.remoteImages);
  const remoteVideos = readRecordArray(rec.remoteVideos);
  return {
    id: raw.id,
    text: stripGoalSentinelForDisplay(readItemText(raw), { streaming }),
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "assistant",
    nativeId: raw.id,
    streaming,
    ...(typeof canForkTurn === "boolean" ? { canForkTurn } : {}),
    // I-07 / V-04：透传助手正文远程图片与视频映射，避免 Markdown 内联图退化为文字占位
    ...(remoteImages.length > 0 ? { remoteImages } : {}),
    ...(remoteVideos.length > 0 ? { remoteVideos } : {}),
  };
}

function projectCompactionTranscriptItem(
  raw: ThreadTurnItem,
  turnId: string,
  backend?: ConversationBackend,
  threadId?: string | null,
  compactionQueueSendReason?: string,
): ExtendedTranscriptItem {
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  // 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133）：透传压缩事件载荷以渲染“上下文已压缩”、14px 图标、渐隐横线与 ⓘ 详情气泡。
  const eventPayload = projectCompactionEventPayload(raw, backend, threadId, compactionQueueSendReason);
  return {
    id: raw.id,
    text: readItemText(raw),
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "compaction",
    compactionLabel: resolveCompactionFallbackLabel(eventPayload),
    eventPayload,
  };
}

// 按 6072e9be6 恢复（LP-0097）：旧位置 assets/harness/features/conversation/history-view.js:561-569；
// AGY 原生正文或 agy-error-* 项与 turn.error 原文一致时跳过，统一以轮次尾部无边框错误展示，不重复渲染普通回复或双份报错。
function buildDuplicateAgyErrorMatcher(turn: ThreadTurnRecord): (item: ThreadTurnItem) => boolean {
  const err = turn.error;
  if (!err || typeof err !== "object" || (err as Record<string, unknown>).source !== "antigravity") {
    return () => false;
  }
  const rawTexts = protocolNativeTurnErrorTexts(err);
  const nativeTexts = Array.isArray(rawTexts) ? (rawTexts as string[]) : null;
  if (!nativeTexts || nativeTexts.length === 0) return () => false;
  return item => {
    if (!item || typeof item !== "object") return false;
    const rec = item as Record<string, unknown>;
    const type = rec.type;
    if (typeof type === "string" && isAgentMessageType(type)) {
      const text = typeof rec.text === "string" ? rec.text : readItemText(item);
      return nativeTexts.includes(text);
    }
    if (type === "error" && rec.source === "antigravity" && typeof rec.id === "string" && rec.id.startsWith("agy-error-")) {
      const errText = typeof rec.nativeMessage === "string" ? rec.nativeMessage : typeof rec.message === "string" ? rec.message : "";
      return nativeTexts.includes(errText);
    }
    return false;
  };
}

function shouldPlaceGoalAfterTurn(
  raw: ThreadTurnItem,
  timelineItems: readonly ThreadTurnItem[],
  index: number,
  turnRunning: boolean,
  ignoreItem?: (item: ThreadTurnItem) => boolean,
): boolean {
  if (raw.type !== "goalCompleted") return false;
  for (let i = index + 1; i < timelineItems.length; i += 1) {
    const candidate = timelineItems[i]!;
    if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(candidate.type) || candidate.remoteHistoryContext === true) continue;
    if (ignoreItem?.(candidate)) continue;
    if (isWaitSubagentItem(candidate)) continue;
    if (candidate.type === "reasoning" && !hasReasoningContent(candidate) && !(turnRunning && i === timelineItems.length - 1)) continue;
    if ((isAgentMessageType(candidate.type) || candidate.type === "plan") && !visibleAgentText(candidate, turnRunning)) continue;
    return false;
  }
  return true;
}

function resolveOptionNativeDialog(options?: ProjectTurnsOptions): { readonly kind?: string; readonly state?: string } | null | undefined {
  if (options?.nativeDialog !== undefined) return options.nativeDialog;
  const threadRec = options?.forkGate?.thread;
  if (threadRec && typeof threadRec === "object" && "nativeDialog" in threadRec) {
    const raw = (threadRec as Record<string, unknown>).nativeDialog;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as { readonly kind?: string; readonly state?: string };
    }
    return null;
  }
  return undefined;
}

// 按 6072e9be6 恢复（LP-0097）：旧位置 assets/harness/features/conversation/turn-error.js:248-306,458-517；
// 统一提取错误结构化字段（含 AGY source / 未裁剪 nativeMessage / nativeDetails 与上游状态码），避免历史过程错误与行内报错丢失原文与语义色。
function buildStructuredErrorPayload(
  errObj: Record<string, unknown>,
  fallbackMessage: string,
  extra?: Partial<TranscriptErrorPayload>,
): TranscriptErrorPayload {
  const msg = readNonEmptyString(errObj.message) ?? readNonEmptyString(errObj.nativeMessage) ?? fallbackMessage;
  const statusCode =
    typeof errObj.statusCode === "number" || typeof errObj.statusCode === "string"
      ? errObj.statusCode
      : typeof errObj.httpStatusCode === "number" || typeof errObj.httpStatusCode === "string"
        ? errObj.httpStatusCode
        : undefined;
  const details = Array.isArray(errObj.details) ? errObj.details.filter((d): d is string => typeof d === "string" && d.length > 0) : undefined;
  const nativeDetails = Array.isArray(errObj.nativeDetails)
    ? errObj.nativeDetails.filter((d): d is string => typeof d === "string" && d.length > 0)
    : undefined;
  return {
    message: msg,
    additionalDetails: readNonEmptyString(errObj.additionalDetails),
    ...(details && details.length > 0 ? { details } : {}),
    ...(readNonEmptyString(errObj.source) ? { source: readNonEmptyString(errObj.source) } : {}),
    ...(readNonEmptyString(errObj.nativeMessage) ? { nativeMessage: readNonEmptyString(errObj.nativeMessage) } : {}),
    ...(nativeDetails && nativeDetails.length > 0 ? { nativeDetails } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(typeof errObj.upstreamStatusCode === "number" || typeof errObj.upstreamStatusCode === "string"
      ? { upstreamStatusCode: errObj.upstreamStatusCode }
      : {}),
    ...(readNonEmptyString(errObj.statusCodeSource) ? { statusCodeSource: readNonEmptyString(errObj.statusCodeSource) } : {}),
    ...(typeof errObj.code === "number" || typeof errObj.code === "string" ? { code: errObj.code } : {}),
    ...(readNonEmptyString(errObj.errorCode) ? { errorCode: readNonEmptyString(errObj.errorCode) } : {}),
    ...(errObj.codexErrorInfo !== undefined ? { codexErrorInfo: errObj.codexErrorInfo } : {}),
    ...(errObj.localFallback === true ? { localFallback: true } : {}),
    ...extra,
  };
}

function projectTurnErrorItem(
  turn: ThreadTurnRecord,
  turnStatus: string,
  isLastRealTurn: boolean,
  options?: ProjectTurnsOptions,
): ExtendedTranscriptItem | null {
  if (!turn.error || typeof turn.error !== "object") return null;
  const errObj = turn.error as Record<string, unknown>;
  const errorPayload = buildStructuredErrorPayload(errObj, "本轮执行失败", {
    canRetry: canRetryFailedTurn({
      ...options?.retryGate,
      backend: options?.backend,
      threadId: options?.threadId,
      hasThread: Boolean(options?.threadId),
      threadRunning: options?.threadRunning,
      isLastRealTurn,
      turnId: turn.id,
      turnStatus,
      error: errObj,
    }),
  });
  const msg = errorPayload.message ?? "本轮执行失败";
  return {
    id: `turn-error-${turn.id}`,
    role: "error",
    text: msg,
    turnId: turn.id,
    errorMessage: msg,
    errorPayload,
  };
}

function projectInlineErrorItem(raw: ThreadTurnItem, turnId: string): ExtendedTranscriptItem {
  const rawObj = raw as Record<string, unknown>;
  const text = readItemText(raw) || readNonEmptyString(rawObj.nativeMessage) || "";
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  const additionalDetails = readNonEmptyString(rawObj.additionalDetails);
  const reconnectingStatus = parseReconnectingStatusItem(text, additionalDetails);
  const errorPayload = buildStructuredErrorPayload(rawObj, text || "执行出错", { isActivityError: true });
  return {
    id: raw.id,
    text,
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "error",
    errorMessage: text || "执行出错",
    errorPayload,
    ...(reconnectingStatus ? { reconnectingStatus } : {}),
  };
}

function projectActivityErrorEntry(raw: ThreadTurnItem): Extract<ActivityExtraBodyEntry, { readonly kind: "error" }> {
  const rawObj = raw as Record<string, unknown>;
  const errText = readItemText(raw) || readNonEmptyString(rawObj.nativeMessage) || "执行出错";
  const additionalDetails = readNonEmptyString(rawObj.additionalDetails);
  const reconnectingStatus = parseReconnectingStatusItem(errText, additionalDetails);
  return {
    kind: "error",
    id: raw.id,
    message: errText,
    additionalDetails,
    errorPayload: buildStructuredErrorPayload(rawObj, errText, { isActivityError: true }),
    ...(reconnectingStatus ? { reconnectingStatus } : {}),
  };
}

function isReconnectingActivityEntry(entry: ActivityBodyEntry): boolean {
  return entry.kind === "error" && Boolean(entry.reconnectingStatus ?? parseReconnectingStatusItem(entry.message, entry.additionalDetails));
}

function isPureReconnectingBeforeReply(
  activityParts: readonly { readonly entries: readonly ActivityBodyEntry[] }[],
  timelineFinalIndex: number,
  hasHistoryLoad: boolean,
  awaitingClaude: boolean,
): boolean {
  return (
    timelineFinalIndex < 0 &&
    !hasHistoryLoad &&
    !awaitingClaude &&
    activityParts.length > 0 &&
    activityParts.every(part => part.entries.length > 0 && part.entries.every(isReconnectingActivityEntry))
  );
}

function resolveSuppressWorkingPlaceholder(options?: ProjectTurnsOptions): boolean {
  const compacting = options?.compacting === true || options?.forkGate?.compacting === true || options?.retryGate?.compacting === true;
  if (compacting) return true;
  const threadRec = options?.forkGate?.thread;
  const threadRequests = threadRec && Array.isArray(threadRec.requests) ? threadRec.requests : [];
  const hasPendingRequests =
    options?.hasPendingRequests === true ||
    options?.forkGate?.hasPendingRequests === true ||
    options?.retryGate?.hasPendingRequests === true ||
    threadRequests.length > 0;
  if (hasPendingRequests) return true;
  const rawStatus = threadRec?.status as { readonly activeFlags?: unknown; readonly status?: { readonly activeFlags?: unknown } } | undefined;
  const threadFlags = Array.isArray(rawStatus?.status?.activeFlags)
    ? rawStatus.status.activeFlags
    : Array.isArray(rawStatus?.activeFlags)
      ? rawStatus.activeFlags
      : [];
  const flags = [...(options?.activeFlags ?? []), ...threadFlags];
  return flags.some(flag => flag === "waitingOnApproval" || flag === "waitingOnUserInput");
}

// 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129 / history-view.js:426-694）：
// 将整轮中间过程说明（commentary）、工具步骤与子智能体归并至统一活动组（含 activity-continuation 续接组与整轮耗时），仅最终回复独立挂载操作栏（桌面与手机共用）。
export function projectSideTranscriptItems(
  threadSlice:
    | {
        readonly thread?: {
          readonly passiveActiveTurnId?: string | null;
          readonly passiveStartedAtMs?: number | null;
        } | null;
        readonly turns?: readonly ThreadTurnRecord[];
        readonly sessionPlan?: readonly unknown[] | null;
        readonly order?: readonly string[] | null;
        readonly hasOlder?: boolean;
        readonly windowMode?: string;
      }
    | null
    | undefined,
  confirmedMessages: readonly ConfirmedMessageRecord[] | undefined,
  opts: {
    readonly backend?: ConversationBackend;
    readonly threadId?: string | null;
    readonly cwd?: string;
    readonly threadRunning?: boolean;
    readonly nowMs?: number;
  },
): ExtendedTranscriptItem[] {
  return projectTurnsToTranscript(threadSlice?.turns, {
    ...opts,
    viewKind: "side",
    paneMode: "side",
    passiveActiveTurnId: threadSlice?.thread?.passiveActiveTurnId ?? null,
    passiveStartedAtMs: threadSlice?.thread?.passiveStartedAtMs ?? null,
    sessionPlan: threadSlice?.sessionPlan,
    confirmedMessages: threadSlice?.windowMode === "detached" ? undefined : confirmedMessages,
    knownTurnIds: threadSlice?.order ?? undefined,
    hasOlder: threadSlice?.hasOlder === true,
  });
}

// 用户要求（2026-12-24 统一压缩位置规则）：纯上下文压缩独立合成轮次（无 userMessage、无正文/工具、无轮次错误与自身计划）
// 不顶替上一真实用户轮次的 lastRealTurnIndex 身份，确保压缩完成后保留上一轮 Codex 429 报错的「重试」按钮资格，
// 且 Claude 唯一会话级任务清单（sessionPlan）在轮间压缩期间稳定挂载在上一真实轮底部（压缩行正上方），待新用户轮启动后再迁移。
export function isStandaloneCompactionTurn(turn: ThreadTurnRecord | null | undefined, transcriptEvents?: ReadonlyMap<string, unknown> | null): boolean {
  if (!turn || turn.error) return false;
  if (Array.isArray(turn.plan) && turn.plan.length > 0) return false;
  const turnRec = turn as Record<string, unknown>;
  if (turnRec._nativeEndedWithoutReply === true || turnRec.nativeInterruption) return false;
  const combinedItems: ThreadTurnItem[] = [...(turn.items ?? [])];
  if (transcriptEvents && typeof transcriptEvents.values === "function") {
    for (const rawEntry of transcriptEvents.values()) {
      const entry = rawEntry && typeof rawEntry === "object" ? (rawEntry as { readonly turnId?: unknown; readonly item?: ThreadTurnItem }) : null;
      if (entry?.turnId === turn.id && entry.item && !combinedItems.some(existing => existing?.id === entry.item?.id)) {
        combinedItems.push(entry.item);
      }
    }
  }
  const visibleItems = combinedItems.filter((raw): raw is ThreadTurnItem =>
    Boolean(raw && (raw.remotePendingInput !== true || raw.remoteConfirmedInput === true)),
  );
  return (
    visibleItems.length > 0 &&
    visibleItems.some(item => item.type === "contextCompaction") &&
    visibleItems.every(item => PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(item.type))
  );
}

function buildPendingThinkingActivityItem(turnId: string): ExtendedTranscriptItem {
  // 复用 `${turn.id}:pending-thinking` 节点：待生效引导转正进入正式时间线后，
  // 原位置无缝由上方空活动占位接手并平滑升级为下一步真实思考/工具组，零布局跳动。（LP-0051 按 6072e9be6 恢复）
  const pendingThinkingKey = `${turnId}:pending-thinking`;
  return {
    id: pendingThinkingKey,
    role: "activity",
    text: "",
    turnId,
    activityKey: pendingThinkingKey,
    activityGroupId: pendingThinkingKey,
    activitySteps: [],
    activityEntries: [],
    activityRunning: true,
    activityDurationMs: null,
    activityStartedAtMs: null,
    activityCollapsible: false,
    activityShowSummary: false,
    activitySummaryLabel: null,
    activityWorkCount: 0,
    activityDeferWorkingBelow: false,
  };
}

export function isStandalonePendingSteeringTurn(turn: ThreadTurnRecord | null | undefined): boolean {
  const visibleItems = (turn?.items ?? []).filter((raw): raw is ThreadTurnItem =>
    Boolean(raw && (raw.remotePendingInput !== true || raw.remoteConfirmedInput === true)),
  );
  return visibleItems.length > 0 && visibleItems.every(item => item.type === "userMessage" && item.pendingSteering === true);
}

export function projectTurnsToTranscript(turns: readonly ThreadTurnRecord[] | undefined, options?: ProjectTurnsOptions): ExtendedTranscriptItem[] {
  const items: ExtendedTranscriptItem[] = [];
  const rawTurnList = turns ?? [];
  const scopedConfirmed =
    options?.confirmedMessages && options.confirmedMessages.length > 0
      ? options.threadId
        ? options.confirmedMessages.filter(rec => !rec.threadId || rec.threadId === options.threadId)
        : options.confirmedMessages
      : [];
  const turnList =
    scopedConfirmed.length > 0
      ? reconcileConfirmedMessages(scopedConfirmed, rawTurnList, {
          threadId: options?.threadId,
          knownTurnIds: options?.knownTurnIds,
          hasOlder: options?.hasOlder,
          explicitRemovalIds: options?.explicitRemovalIds,
        }).turns
      : rawTurnList.length === 0 && options?.createdHandoverTurn
        ? [options.createdHandoverTurn]
        : rawTurnList;
  const isClaudeSession = options?.backend === "claude";
  const nowMs = options?.nowMs ?? Date.now();
  // 仅 Claude 维护会话级最新清单，挂在最后一个真实轮次尾部；旧轮次 plan 保留在数据中不重复渲染。
  // 用户要求（2026-12-23 / 2026-12-24 / 阶段 0.6-6）：引导受理后追加的虚拟确认轮次（remote-confirmed-turn:*）、
  // 纯待生效引导末轮（如 Claude 待生效引导自成一轮且带 pendingSteering: true）与纯上下文压缩独立合成轮次均不顶替真实轮次，
  // 保持上一真实轮次的 running / 重试门禁 / Claude sessionPlan 归属稳定。
  let lastRealTurnIndex = -1;
  let hasRealInProgressTurn = false;
  for (let i = turnList.length - 1; i >= 0; i -= 1) {
    const candidate = turnList[i];
    if (
      candidate &&
      candidate.pendingUserMessageAdmission !== true &&
      !isVirtualSentTurn(candidate) &&
      !isStandalonePendingSteeringTurn(candidate) &&
      !isStandaloneCompactionTurn(candidate, options?.transcriptEvents)
    ) {
      if (lastRealTurnIndex < 0) lastRealTurnIndex = i;
      if (readTurnStatusString(candidate.status) === "inProgress") {
        hasRealInProgressTurn = true;
      }
    }
  }
  if (lastRealTurnIndex < 0) lastRealTurnIndex = turnList.length - 1;
  const sessionRunningForPendingSteering = options?.threadRunning !== false && (hasRealInProgressTurn || options?.threadRunning === true);
  const trailingPendingSteeringIndices = new Set<number>();
  let lastTrailingPendingSteeringIndex = -1;
  if (sessionRunningForPendingSteering) {
    for (let i = lastRealTurnIndex + 1; i < turnList.length; i += 1) {
      if (isStandalonePendingSteeringTurn(turnList[i])) {
        trailingPendingSteeringIndices.add(i);
        lastTrailingPendingSteeringIndex = i;
      }
    }
  }
  const hasTrailingStandalonePendingSteering = trailingPendingSteeringIndices.size > 0;
  let deferredClaudePlanItem: ExtendedTranscriptItem | null = null;
  let lastRealTurnHasActiveCompaction = false;
  const forkGateProvided = options?.forkGate !== undefined;
  const threadForkAllowedNow = forkGateProvided
    ? evaluateThreadForkGuard({
        ...options.forkGate,
        turns: turnList,
        threadRunning: options?.threadRunning,
      })
    : false;
  const threadForkCaps = forkGateProvided ? resolveThreadForkCapabilities(options.forkGate?.thread ?? null, options.forkGate?.creating === true) : null;

  const suppressWorkingPlaceholder = resolveSuppressWorkingPlaceholder(options);

  for (let turnIndex = 0; turnIndex < turnList.length; turnIndex += 1) {
    // 按 6072e9be6 恢复（LP-0265 / LP-0138）：旧位置 assets/harness/features/conversation/transcript-events.js:86-210；
    // 投影前幂等执行 enrichTurnTranscriptEvents，确保 Claude 首次模型变更位于问题前、Claude/AGY 压缩严格按原生锚点定位、终态轮次结算未完成压缩。
    const enrichedTurn = protocolEnrichTurnTranscriptEvents(turnList[turnIndex]!, options?.transcriptEvents ?? new Map()) as ThreadTurnRecord;
    const turnStatus = readTurnStatusString(enrichedTurn.status);
    const isLastRealTurn = turnIndex === lastRealTurnIndex;
    // 用户要求兼容 Antigravity 原生异步唤醒（主 session/prompt 返回后由后台任务/子代理唤醒续跑）：
    // 后端保留末轮原终态，经 Conversation::view 与 thread/status/changed 下发权威 passiveActiveTurnId / passiveStartedAtMs；
    // 前端仅在非子代理视图且权威 passiveActiveTurnId 精确命中当前末轮时启用被动续跑动效，避免并发读、发新消息空窗或子代理视图误把旧末轮复活。（LP-0565 按 6072e9be6 恢复）
    const isCompactionLocked = options?.compacting === true || options?.forkGate?.compacting === true || options?.retryGate?.compacting === true;
    const effectiveViewKind = readNonEmptyString(options?.viewKind) ?? readNonEmptyString(options?.forkGate?.thread?.viewKind);
    const effectivePaneMode = readNonEmptyString(options?.paneMode);
    const passiveAgyRunning =
      isLastRealTurn &&
      options?.backend === "antigravity" &&
      effectiveViewKind !== "subagent" &&
      effectivePaneMode !== "subagent" &&
      Boolean(options?.passiveActiveTurnId && options.passiveActiveTurnId === enrichedTurn.id) &&
      options?.threadRunning === true &&
      turnStatus !== "inProgress" &&
      !isCompactionLocked;
    // 先识别等待进度：即使后台续跑通知本身不展示，也不能跨过它折叠上一段正式答复；
    // 同步透传 passiveAgyRunning 与已封口水位，覆盖被动唤醒波次内的实时等待进度并守住链式唤醒 G(settled -> G settled)。
    const turn = filterVisibleTaskTurn(
      options?.backend === "antigravity"
        ? projectAntigravityTaskProgress(
            enrichedTurn,
            isLastRealTurn && turnStatus === "inProgress" && options.threadRunning !== false,
            passiveAgyRunning,
            readTurnWaveWatermarks(options?.threadId, enrichedTurn.id),
          )
        : enrichedTurn,
    );
    const turnStartItemCount = items.length;
    // 按 6072e9be6 恢复（LP-0067）：旧位置 assets/harness/features/queue/sent-display.js:292；
    // 仅屏蔽未确认的 remotePendingInput，已获成功回执的 remoteConfirmedInput 必须保留显示。
    const rawItems = (turn.items ?? []).filter((raw): raw is ThreadTurnItem =>
      Boolean(raw && (raw.remotePendingInput !== true || raw.remoteConfirmedInput === true)),
    );
    // 阶段 0.6-6：Claude 待生效引导作为最后一轮（带 pendingSteering: true）时，直接渲染在正文最底部与“正在思考”之上，
    // 保持前序真实运行轮持续展示进行中步骤并由底部承接单一 pending-thinking 指示器。
    if (trailingPendingSteeringIndices.has(turnIndex)) {
      for (const pendingItem of rawItems) {
        items.push(projectUserMessageItem(pendingItem, turn.id, true, options?.cwd, options?.backend));
      }
      if (
        turnIndex === lastTrailingPendingSteeringIndex &&
        sessionRunningForPendingSteering &&
        !suppressWorkingPlaceholder &&
        !lastRealTurnHasActiveCompaction
      ) {
        items.push(buildPendingThinkingActivityItem(turn.id));
      }
      if (turnIndex === lastTrailingPendingSteeringIndex && deferredClaudePlanItem) {
        items.push(deferredClaudePlanItem);
        deferredClaudePlanItem = null;
      }
      continue;
    }
    const isMainSubagentSurface =
      effectivePaneMode !== "subagent" && effectivePaneMode !== "side" && effectiveViewKind !== "subagent" && effectiveViewKind !== "side";
    const subagentsDisabled = isMainSubagentSurface && options?.subagentsEnabled === false;
    const isTrailingAcceptedVirtualTurn =
      options?.awaitingAcceptedTurnStart === true &&
      !hasRealInProgressTurn &&
      !isCompactionLocked &&
      turnIndex === turnList.length - 1 &&
      (isVirtualSentTurn(turn) || (turn as Record<string, unknown>).createdHandoverSeed === true);
    const turnRunning =
      ((isLastRealTurn && (turnStatus === "inProgress" || passiveAgyRunning)) || isTrailingAcceptedVirtualTurn) && options?.threadRunning !== false;
    const turnWasObservedLive = Boolean(options?.threadId && turn.id && wasTurnObservedLive(options.threadId, turn.id));
    if (turnRunning && !isTrailingAcceptedVirtualTurn && options?.threadId && turn.id) {
      markObservedLiveTurn(options.threadId, turn.id);
    }
    // 用户要求（2026-12-07）：Antigravity 运行中引导采用双层状态模型、1:1 对齐 Antigravity App 外发版视觉：
    // 当前慢步骤未结束前，已接单的引导消息（pendingSteering: true）固定渲染在正文最底部，
    // 复用标准用户消息气泡（无文字徽章、无呼吸动画），并把进行中的“正在思考”指示器移至新气泡下方承接；
    // 旧慢步骤后续流式产生的思考/工具/正文继续在上方自然生长，待原生落盘晋升后气泡与指示器原地无缝衔接。（LP-0051 按 6072e9be6 恢复）
    const isDuplicateAgyErrorMessage = buildDuplicateAgyErrorMatcher(turn);
    const pendingSteerings = turnRunning ? rawItems.filter(item => item.type === "userMessage" && item.pendingSteering === true) : [];
    const timelineItems = pendingSteerings.length > 0 ? rawItems.filter(item => !(item.type === "userMessage" && item.pendingSteering === true)) : rawItems;
    const fallbackStartedAtMs = isLastRealTurn || isTrailingAcceptedVirtualTurn ? (options?.awaitingAcceptedTurnStartedAtMs ?? null) : null;
    const itemsNextCursor = readNonEmptyString((turn as Record<string, unknown>).itemsNextCursor);
    const hasHistoryLoad = Boolean(itemsNextCursor);
    const historyGap = hasHistoryLoad ? computeHistoryGapIndex(turn, timelineItems) : -1;
    const hasActiveCompactionInTurn = rawItems.some(raw => {
      if (raw.type !== "contextCompaction") return false;
      const rec = raw as Record<string, unknown>;
      const status = typeof rec.status === "string" ? rec.status : (readNonEmptyString((rec.status as Record<string, unknown> | null)?.type) ?? "");
      return rec.completed !== true && !Number.isFinite(rec.completedAtMs) && !["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
    });
    const effectiveSuppressWorkingPlaceholder = suppressWorkingPlaceholder || hasActiveCompactionInTurn;
    if (isLastRealTurn) lastRealTurnHasActiveCompaction = hasActiveCompactionInTurn;
    const awaitingClaude = isLastRealTurn && claudeTurnAwaitingStart(turn);
    const turnEditedFiles = new Map<string, TurnEditedFileAccumulator>();
    const effectivePendingSteeringsCount =
      pendingSteerings.length + (isLastRealTurn && hasTrailingStandalonePendingSteering ? trailingPendingSteeringIndices.size : 0);

    // 统一按轮内响应波次分段投影（覆盖 Antigravity 被动唤醒、Codex turn/steer 同轮引导与多段 final_answer/async、Claude 同轮 Stop Hook 续跑）：
    // 已封口的前序波次独立保留各自的折叠「用时」分组与外部主回复（零回缩、保留复制栏），最末活跃波次独立计算运行态计时（同步修复 UI-020）。
    const effectiveTurnObservedLive = turnWasObservedLive || Boolean(turnRunning && !isTrailingAcceptedVirtualTurn && options?.threadId && turn.id);
    const waveResult = projectTurnTimelineWaves({
      threadId: options?.threadId ?? null,
      wasTurnObservedLive: effectiveTurnObservedLive,
      turn,
      turnStatus,
      timelineItems,
      turnRunning,
      passiveAgyRunning,
      passiveStartedAtMs: passiveAgyRunning ? (options?.passiveStartedAtMs ?? null) : null,
      fallbackStartedAtMs,
      nowMs,
      awaitingClaude,
      isTrailingAcceptedVirtualTurn,
      hasHistoryLoad,
      itemsNextCursor,
      historyGap,
      pendingSteeringsCount: effectivePendingSteeringsCount,
      effectiveSuppressWorkingPlaceholder,
      deps: {
        isDuplicateAgyErrorMessage,
        shouldPlaceGoalAfterTurn: (raw, list, idx) => shouldPlaceGoalAfterTurn(raw, list, idx, turnRunning, isDuplicateAgyErrorMessage),
        isWaitSubagentItem,
        hasReasoningContent,
        visibleAgentText,
        stripDisplayText: (raw, streaming) => stripGoalSentinelForDisplay(readItemText(raw), { streaming }),
        extractClaudeQuestionReplies,
        projectClaudeQuestionReplyItem,
        projectUserMessageItem: (raw, isFreshAccepted) => {
          const projectedUser = projectUserMessageItem(raw, turn.id, false, options?.cwd, options?.backend);
          return isFreshAccepted ? { ...projectedUser, freshAcceptedEnter: true } : projectedUser;
        },
        projectTranscriptEventItem: raw => projectTranscriptEventItem(raw, turn.id, options?.backend, options?.threadId, options),
        projectActivityErrorEntry,
        isReconnectingActivityEntry,
        isPureReconnectingBeforeReply,
        projectActivityStep: (raw, stepIndex) => projectActivityStep(raw, stepIndex, options?.backend),
        projectSubagentInfo: (raw, subagentRunning) => projectSubagentInfo(raw, options?.threadId, subagentRunning, subagentsDisabled),
        projectAssistantMessageItem: (raw, running, canForkTurn) => projectAssistantMessageItem(raw, turn.id, running, canForkTurn),
        projectInlineErrorItem: raw => projectInlineErrorItem(raw, turn.id),
        collectTurnFileChanges: raw => collectTurnFileChanges(raw, turnEditedFiles, options?.cwd),
        resolveFinalMessageIndex: (turnView, list, running) => resolveFinalMessageIndex(turnView, list, running, isDuplicateAgyErrorMessage),
        resolveSingleWaveTiming: () =>
          resolveTurnActivityTiming(turn, timelineItems, turnRunning, {
            passiveRunning: passiveAgyRunning,
            passiveStartedAtMs: passiveAgyRunning ? (options?.passiveStartedAtMs ?? null) : null,
            fallbackStartedAtMs,
            nowMs,
            nativeDialog: resolveOptionNativeDialog(options),
            isDuplicateAgyErrorMessage,
          }),
        computeCanForkForFinalItem: finalRaw => {
          if (!forkGateProvided) return undefined;
          const finalStreaming = (turnRunning || finalRaw.status === "inProgress") && finalRaw.status === "inProgress" && finalRaw.remoteItemCompleted !== true;
          const turnTerminal = !finalStreaming && ["completed", "failed", "interrupted"].includes(turnStatus);
          const agyHistoryBlocked = Boolean(threadForkCaps?.isAntigravity && !threadForkCaps.forkHistory && (!isLastRealTurn || turnRunning));
          return Boolean((threadForkCaps?.allowed || threadForkAllowedNow) && turnTerminal && !agyHistoryBlocked);
        },
      },
    });
    for (const projected of waveResult.projectedItems) {
      items.push(projected);
    }
    const afterTurnEvents = waveResult.afterTurnEvents;

    // 按 6072e9be6 基线还原（UI-023 / history-view.js:869-872 & edited-files.js:274-368）：
    // 用户要求会话渲染时已编辑文件汇总卡显示时机与重构前基线一致——仅当本轮已有最终回复锚点，且轮次已结束或已进入 final_answer 最终回复阶段时才渲染，
    // 禁止在思考或工具调用仍在流式执行期间提前把「已编辑 N 个文件」挂在活跃过程行下方。
    if (turnEditedFiles.size > 0 && waveResult.hasAnyFinalReply && (!turnRunning || waveResult.lastWaveFinalPhase === "final_answer")) {
      const { statistics, fromTurnDiff } = computeTurnEditedFileStatistics(turn);
      const editedFiles: TranscriptEditedFileEntry[] = [...turnEditedFiles.values()].map(entry => {
        const stats = lookupEditedFileStats(statistics, entry.key, entry.displayPath, fromTurnDiff);
        return {
          path: entry.path,
          displayPath: entry.displayPath,
          kind: entry.kind,
          additions: stats?.additions,
          deletions: stats?.deletions,
          diff: entry.diffs.join("\n") || undefined,
          records: entry.records,
        };
      });
      const editedFilesLiveEnter = Boolean(options?.threadId && wasTurnObservedLive(options.threadId, turn.id));
      items.push({
        id: `${turn.id}-edited-files`,
        role: "edited_files",
        kind: "editedFilesSummary",
        turnId: turn.id,
        text: "",
        editedFiles,
        editedFilesIncomplete: turn.itemsComplete === false,
        ...(editedFilesLiveEnter ? { editedFilesLiveEnter: true } : {}),
      });
    }

    const turnErrorItem = projectTurnErrorItem(turn, turnStatus, isLastRealTurn, options);
    if (turnErrorItem) items.push(turnErrorItem);

    // 按 6072e9be6 恢复（LP-0563）：旧位置 assets/harness/features/conversation/history-view.js:893-913；
    // 原生已结束但没有回复时保留已接收消息，结束等待提示；不把未知的结束原因说成用户主动停止。
    // 出字前停止由连接端按终端输入框确认为原生撤回（Rust _nativeWithdrawn）：原文回到原版终端输入框，不进入对话。
    const turnRec = turn as Record<string, unknown>;
    if (turnRec._nativeEndedWithoutReply === true) {
      const text = turnRec._nativeWithdrawn === true ? "已撤回：Claude 在开始回复前停止，原文已放回原版终端输入框，不会进入对话" : "本轮已结束，未生成回复";
      items.push({
        id: `${turn.id}-native-ended-without-reply`,
        role: "system",
        kind: "turnEnd",
        turnId: turn.id,
        text,
        turnEndNote: { text },
      });
    }
    const rawNativeInterruption =
      turnRec.nativeInterruption && typeof turnRec.nativeInterruption === "object"
        ? (turnRec.nativeInterruption as { readonly source?: unknown; readonly id?: unknown; readonly text?: unknown })
        : null;
    if (
      turnStatus === "interrupted" &&
      !turnRunning &&
      (turnRec._claudeAutoTurn !== true || items.length > turnStartItemCount || Boolean(rawNativeInterruption))
    ) {
      // 用户要求 Claude 与 Codex 的轮次中断统一显示“已停止”；原生原文仅保留在悬浮说明，工具状态独立展示。（LP-0563 按 6072e9be6 恢复）
      const isClaudeNative = rawNativeInterruption?.source === "claude";
      const nativeInterruptionId = isClaudeNative ? readNonEmptyString(rawNativeInterruption.id) : undefined;
      const nativeInterruptionText = isClaudeNative && typeof rawNativeInterruption.text === "string" ? rawNativeInterruption.text : "";
      items.push({
        id: `${turn.id}-turn-interrupted`,
        role: "system",
        kind: "turnEnd",
        turnId: turn.id,
        text: "已停止",
        turnEndNote: {
          text: "已停止",
          ...(nativeInterruptionId ? { nativeInterruptionId } : {}),
          ...(isClaudeNative ? { nativeInterruptionTitle: `Claude 原生中断记录：${nativeInterruptionText}` } : {}),
        },
      });
    }

    if (pendingSteerings.length > 0) {
      for (const pendingItem of pendingSteerings) {
        items.push(projectUserMessageItem(pendingItem, turn.id, true, options?.cwd, options?.backend));
      }
      if (turnRunning && !effectiveSuppressWorkingPlaceholder) {
        items.push(buildPendingThinkingActivityItem(turn.id));
      }
    }

    // 用户要求（OPT-034 & docs/product-standards/sessions/conversation.md#会话任务清单恢复）：
    // Codex 与 Antigravity 按轮次渲染各自 turn.plan；Claude 仅在最新真实轮次尾部展示会话级最新清单（优先 sessionPlan，明确空数组表示清空）。
    // 用户要求（2026-12-22）：运行中存在待生效引导消息（pendingSteering，仅 Antigravity 产生）时，
    // 任务清单固定置于引导消息与承接的 pending-thinking 指示器下方（本轮最底部），避免引导转正后跨过任务清单从下方跳到上方。
    const rawPlan = isClaudeSession
      ? turnIndex === lastRealTurnIndex
        ? Array.isArray(options?.sessionPlan)
          ? options.sessionPlan
          : turn.plan
        : null
      : turn.plan;
    const planSteps = normalizeTurnPlanSteps(rawPlan);
    if (planSteps.length > 0) {
      const planItem: ExtendedTranscriptItem = {
        id: `${turn.id}-turn-plan`,
        role: "turn_plan",
        turnId: turn.id,
        text: "",
        turnPlan: planSteps,
        turnPlanKey: isClaudeSession ? "claude-session" : turn.id,
      };
      if (isClaudeSession && isLastRealTurn && hasTrailingStandalonePendingSteering) {
        deferredClaudePlanItem = planItem;
      } else {
        items.push(planItem);
      }
    }

    for (const trailing of afterTurnEvents) {
      const trailingEvent = projectTranscriptEventItem(trailing, turn.id, options?.backend, options?.threadId, options);
      if (trailingEvent) items.push(trailingEvent);
    }
  }
  return items;
}

interface DockQuestionBase {
  readonly id: string;
  readonly title: string | undefined;
  readonly allowSkip: boolean;
  readonly allowCancel: boolean;
  readonly allowDeny: boolean;
  readonly status: ReceiptQuestionEntry["status"];
  readonly arrivalIndex: number | undefined;
}

function projectApprovalDockEntry(entry: ReceiptApprovalEntry, arrivalIndex: number | undefined): ApprovalRequestItem {
  const p = entry.params ?? {};
  const rawKind = String(entry.kind || "");
  const rawNativeDialog =
    p.nativeDialog && typeof p.nativeDialog === "object" && !Array.isArray(p.nativeDialog) ? (p.nativeDialog as Record<string, unknown>) : null;
  const explicitCategory = readNonEmptyString(p.approvalCategory);
  // 按 6072e9be6 恢复（LP-0455/LP-0460）：保留 native_dialog 与 unknown，不将未知请求兜底降级为 permission。
  // OPT-020：优先使用后端三实例统一投影的 approvalCategory（command / file / network / mcp / permission）。
  const kind: ApprovalRequestItem["kind"] = rawNativeDialog
    ? "native_dialog"
    : explicitCategory === "command" ||
        explicitCategory === "file" ||
        explicitCategory === "network" ||
        explicitCategory === "mcp" ||
        explicitCategory === "permission"
      ? explicitCategory
      : rawKind === "command" ||
          rawKind === "file" ||
          rawKind === "network" ||
          rawKind === "mcp" ||
          rawKind === "plan" ||
          rawKind === "permission" ||
          rawKind === "native_dialog" ||
          rawKind === "unknown"
        ? rawKind
        : "unknown";
  const nativeDialog: ApprovalNativeDialogInfo | undefined = rawNativeDialog
    ? {
        kind:
          rawNativeDialog.kind === "model" || rawNativeDialog.kind === "effort" || rawNativeDialog.kind === "plan" || rawNativeDialog.kind === "rewind"
            ? rawNativeDialog.kind
            : "unknown",
        state: rawNativeDialog.state === "submitted" ? "submitted" : "waiting",
        target: readNonEmptyString(rawNativeDialog.target),
        description: readNonEmptyString(rawNativeDialog.description),
        step: readNonEmptyString(rawNativeDialog.step),
        remoteSupported: rawNativeDialog.remoteSupported === true,
        options: Array.isArray(rawNativeDialog.options)
          ? (rawNativeDialog.options as Array<Record<string, unknown>>)
              .map((opt, idx): ApprovalNativeDialogOption | null => {
                const label = readNonEmptyString(opt?.label);
                const action = readNonEmptyString(opt?.action);
                if (!label || !action) return null;
                const index = typeof opt?.index === "number" && Number.isFinite(opt.index) ? opt.index : idx + 1;
                return { index, label, action };
              })
              .filter((opt): opt is ApprovalNativeDialogOption => opt !== null)
          : undefined,
      }
    : undefined;
  const rawMcpToolApproval =
    entry.method === "mcpServer/elicitation/request"
      ? (mcpToolApprovalPresentation(p) as {
          unsupported?: boolean;
          persist?: unknown;
          title?: unknown;
          subtitle?: unknown;
          elevatedRisk?: unknown;
        } | null)
      : null;
  const mcpToolApproval = rawMcpToolApproval
    ? {
        unsupported: rawMcpToolApproval.unsupported === true,
        persist: Array.isArray(rawMcpToolApproval.persist)
          ? rawMcpToolApproval.persist.filter((s): s is "session" | "always" => s === "session" || s === "always")
          : [],
      }
    : undefined;
  const isPermissionMethod = entry.method === "item/permissions/requestApproval";
  const netCtx =
    p.networkApprovalContext && typeof p.networkApprovalContext === "object" && !Array.isArray(p.networkApprovalContext)
      ? (p.networkApprovalContext as Record<string, unknown>)
      : null;
  const fallbackNetworkTitle = netCtx
    ? (() => {
        const host = readNonEmptyString(netCtx.host) ?? "";
        const port = typeof netCtx.port === "number" ? `:${netCtx.port}` : "";
        const protocol = readNonEmptyString(netCtx.protocol) ?? "";
        const authority = `${host}${port}`;
        const dest = protocol === "http" || protocol === "https" ? `${protocol}://${authority}` : authority;
        return dest ? `允许访问 ${dest}？` : "允许发起网络连接？";
      })()
    : undefined;

  const explicitTitle = readNonEmptyString(p.approvalTitle);
  const title = nativeDialog
    ? resolveNativeDialogTitle(nativeDialog)
    : kind === "unknown"
      ? "等待你的授权"
      : (explicitTitle ??
        fallbackNetworkTitle ??
        (kind === "command"
          ? "允许运行此命令？"
          : kind === "file"
            ? "允许修改以下文件？"
            : (readNonEmptyString(rawMcpToolApproval?.title) ??
              readNonEmptyString(p.title) ??
              readNonEmptyString(p.toolName) ??
              readNonEmptyString(p.reason) ??
              entry.serverName ??
              "")));

  const rawApprovalOptions = Array.isArray(p.approvalOptions) ? (p.approvalOptions as Array<Record<string, unknown>>) : [];
  const seenStructuredIds = new Set<string>();
  const approvalOptions = rawApprovalOptions
    .map(opt => {
      const optionId = readNonEmptyString(opt?.optionId);
      const label = readNonEmptyString(opt?.label);
      const track: "allow" | "deny" | null = opt?.track === "allow" ? "allow" : opt?.track === "deny" ? "deny" : null;
      const scope: "once" | "session" | "persist" | "cancel" | null =
        opt?.scope === "once"
          ? "once"
          : opt?.scope === "session"
            ? "session"
            : opt?.scope === "persist"
              ? "persist"
              : opt?.scope === "cancel"
                ? "cancel"
                : null;
      if (!optionId || !label || !track || !scope || seenStructuredIds.has(optionId)) return null;
      seenStructuredIds.add(optionId);
      const optTitle = readNonEmptyString(opt.title);
      return {
        optionId,
        track,
        scope,
        ...(opt.primary === true ? { primary: true as const } : {}),
        ...(opt.danger === true ? { danger: true as const } : {}),
        label,
        ...(optTitle && optTitle !== label ? { title: optTitle } : {}),
        ...(readNonEmptyString(opt.description) ? { description: readNonEmptyString(opt.description) } : {}),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const availableDecisions = isPermissionMethod
    ? ["accept", "acceptForSession", "decline"]
    : Array.isArray(p.availableDecisions)
      ? p.availableDecisions.filter((d): d is string => typeof d === "string")
      : undefined;
  const rawNativeOptions = Array.isArray(p.nativeOptions) ? (p.nativeOptions as Array<Record<string, unknown>>) : [];
  const seenOptionIds = new Set<string>();
  const nativeOptions = rawNativeOptions
    .map(opt => {
      const optionId = readNonEmptyString(opt?.optionId);
      if (!optionId || seenOptionIds.has(optionId)) return null;
      seenOptionIds.add(optionId);
      return {
        optionId,
        kind: readNonEmptyString(opt.kind),
        decision: readNonEmptyString(opt.decision),
        name: readNonEmptyString(opt.name),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  // OPT-020：仅 command 类别展示命令代码块，优先采用后端剥壳后的 approvalCommand。
  const command =
    kind === "command"
      ? (readNonEmptyString(p.approvalCommand) ??
        readNonEmptyString(p.command) ??
        (Array.isArray(p.command) ? p.command.filter((part): part is string => typeof part === "string" && part.length > 0).join(" ") || undefined : undefined))
      : undefined;

  // OPT-020：文件修改类仅展示结构化文件列表（无授权目录灰框、无工具参数 JSON）。
  const rawFiles = Array.isArray(p.approvalFiles)
    ? (p.approvalFiles as Array<Record<string, unknown>>)
    : Array.isArray(p.changes)
      ? (p.changes as Array<Record<string, unknown>>)
      : [];
  const files: Array<{ readonly path: string; readonly added?: number; readonly deleted?: number }> = [];
  const seenFilePaths = new Set<string>();
  for (const item of rawFiles) {
    const filePath = readNonEmptyString(item?.path) ?? readNonEmptyString(item?.filePath);
    if (!filePath || seenFilePaths.has(filePath)) continue;
    seenFilePaths.add(filePath);
    files.push({
      path: filePath,
      ...(typeof item?.added === "number" && Number.isFinite(item.added) ? { added: item.added } : {}),
      ...(typeof item?.deleted === "number" && Number.isFinite(item.deleted) ? { deleted: item.deleted } : {}),
    });
  }
  if (files.length === 0 && kind === "file") {
    const singlePath = readNonEmptyString(p.path);
    if (singlePath) files.push({ path: singlePath });
  }

  const rawUnknownDesc = p.command ?? p.reason ?? p.message ?? entry.method;
  const explicitDesc = readNonEmptyString(p.approvalDescription);
  const headerHint = readNonEmptyString(p.approvalHeaderHint);
  const fallbackNetworkDesc = netCtx && readNonEmptyString(netCtx.host) ? "该域名不在当前网络允许列表中" : undefined;
  // 用户要求（P2）：当后端下发 approvalHeaderHint 且无显式 approvalDescription 时，原因由审批卡顶栏左侧类型身份行同行内联展示，
  // 严禁回退读取 p.reason / p.description 在标题下方多渲染一行独立副标题（保持卡片零增高）；
  // 未下发 approvalHeaderHint 时保持 Codex / Claude 原有推导逻辑不变。
  const description =
    kind === "unknown"
      ? typeof rawUnknownDesc === "string"
        ? rawUnknownDesc
        : JSON.stringify(rawUnknownDesc, null, 2)
      : headerHint && !explicitDesc
        ? undefined
        : (explicitDesc ??
          fallbackNetworkDesc ??
          readNonEmptyString(p.description) ??
          readNonEmptyString(rawMcpToolApproval?.subtitle) ??
          (kind === "command" ? readNonEmptyString(p.reason) : undefined));

  const riskLevel: "normal" | "high" | undefined =
    p.riskLevel === "high" || rawMcpToolApproval?.elevatedRisk === true || p.defaultToNo === true ? "high" : undefined;
  const defaultToNo = p.defaultToNo === true ? true : undefined;

  return {
    id: entry.id,
    kind,
    method: entry.method,
    status: entry.status,
    allowAlways: p.allowAlways !== false,
    title,
    ...(headerHint ? { headerHint } : {}),
    reason: explicitDesc || headerHint ? undefined : readNonEmptyString(p.reason),
    description,
    command,
    ...(files.length > 0 ? { files } : {}),
    ...(riskLevel ? { riskLevel } : {}),
    ...(defaultToNo ? { defaultToNo } : {}),
    planMarkdown: nativeDialog?.kind === "plan" ? nativeDialog.description : (readNonEmptyString(p.planMarkdown) ?? readNonEmptyString(p.plan)),
    ...(nativeDialog ? { nativeDialog } : {}),
    ...(mcpToolApproval ? { mcpToolApproval } : {}),
    availableDecisions,
    ...(nativeOptions.length > 0 ? { nativeOptions } : {}),
    ...(approvalOptions.length > 0 ? { approvalOptions } : {}),
    arrivalIndex,
  };
}

function projectElicitationDockEntry(entry: ReceiptQuestionEntry, base: DockQuestionBase, isNativeForm: boolean): ElicitationRequestItem {
  const p = entry.params ?? {};
  const requestedSchema = p.requestedSchema as ElicitationRequestItem["requestedSchema"];
  const nativeFields =
    isNativeForm && Array.isArray(p.questions)
      ? (p.questions as Array<Record<string, unknown>>).map((rawField, idx) => {
          const fieldId = readNonEmptyString(rawField.id) ?? `field-${idx}`;
          const rawKind = readNonEmptyString(rawField.kind);
          const kind: ElicitationFieldKind =
            rawKind === "number" || rawKind === "integer" || rawKind === "boolean" || rawKind === "singleSelect" || rawKind === "multiSelect"
              ? rawKind
              : "string";
          const rawOpts = Array.isArray(rawField.options) ? (rawField.options as Array<Record<string, unknown>>) : undefined;
          const options =
            kind === "boolean"
              ? [
                  { value: "true", label: "是" },
                  { value: "false", label: "否" },
                ]
              : rawOpts?.map((opt, optIdx) => ({
                  value: readNonEmptyString(opt.value) ?? readNonEmptyString(opt.id) ?? readNonEmptyString(opt.label) ?? `opt-${optIdx}`,
                  label: readNonEmptyString(opt.label) ?? readNonEmptyString(opt.value) ?? `选项 ${optIdx + 1}`,
                  description: readNonEmptyString(opt.description),
                }));
          const hasDefault = Object.hasOwn(rawField, "default");
          return {
            id: fieldId,
            kind,
            question: readNonEmptyString(rawField.question) ?? readNonEmptyString(rawField.title) ?? fieldId,
            description: readNonEmptyString(rawField.description),
            required: rawField.required !== false,
            ...(options && options.length > 0 ? { options } : {}),
            format: readNonEmptyString(rawField.format),
            hasDefault,
            ...(hasDefault ? { defaultValue: rawField.default } : {}),
            minimum: typeof rawField.minimum === "number" && Number.isFinite(rawField.minimum) ? rawField.minimum : undefined,
            maximum: typeof rawField.maximum === "number" && Number.isFinite(rawField.maximum) ? rawField.maximum : undefined,
            minLength: typeof rawField.minLength === "number" && Number.isInteger(rawField.minLength) ? rawField.minLength : undefined,
            maxLength: typeof rawField.maxLength === "number" && Number.isInteger(rawField.maxLength) ? rawField.maxLength : undefined,
            minItems: typeof rawField.minItems === "number" && Number.isInteger(rawField.minItems) ? rawField.minItems : undefined,
            maxItems: typeof rawField.maxItems === "number" && Number.isInteger(rawField.maxItems) ? rawField.maxItems : undefined,
            pattern: readNonEmptyString(rawField.pattern),
          };
        })
      : undefined;
  const elicitMode = readNonEmptyString(p.mode);
  const hasSchemaProps = Boolean(
    requestedSchema &&
      typeof requestedSchema === "object" &&
      requestedSchema.properties &&
      typeof requestedSchema.properties === "object" &&
      Object.keys(requestedSchema.properties).length > 0,
  );
  // 按 6072e9be6 恢复（LP-0460）：旧位置 assets/harness/features/approvals.js:741-770
  const rawJsonMode =
    !isNativeForm &&
    entry.method === "mcpServer/elicitation/request" &&
    (elicitMode === "form" || elicitMode === "openai/form") &&
    !hasSchemaProps &&
    !(nativeFields && nativeFields.length > 0);
  return {
    ...base,
    method: entry.method,
    ...(elicitMode ? { mode: elicitMode } : {}),
    ...(rawJsonMode ? { rawJsonMode: true } : {}),
    message: readNonEmptyString(p.message),
    serverName: entry.serverName ?? undefined,
    requestedSchema,
    ...(nativeFields && nativeFields.length > 0 ? { fields: nativeFields } : {}),
  };
}

function projectQuestionDockEntry(entry: ReceiptQuestionEntry, base: DockQuestionBase): QuestionRequestItem {
  const p = entry.params ?? {};
  const rawQs = Array.isArray(p.questions) ? (p.questions as Array<Record<string, unknown>>) : [];
  const allOptionsOnly = rawQs.length > 0 && rawQs.every(q => q.optionsOnly === true);
  const isAsync = entry.isAsync === true || entry.method === "remote/requestUserInputAsync";
  const rawSubmissionState = readNonEmptyString(p.submissionState);
  const submissionState: "pending" | "unknown" | undefined =
    rawSubmissionState === "unknown" ? "unknown" : rawSubmissionState === "pending" ? "pending" : undefined;
  const rawNativeQuestion =
    p.nativeQuestion && typeof p.nativeQuestion === "object" && !Array.isArray(p.nativeQuestion) ? (p.nativeQuestion as Record<string, unknown>) : null;
  const nativeQuestionSubmitted = rawNativeQuestion?.state === "submitted";
  const qs: QuestionFieldItem[] = rawQs.map((q, idx) => {
    const isOptionsOnly = q.optionsOnly === true;
    const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : undefined;
    // 对齐基线 approvals.js:542：普通提问提交选项 label，optionsOnly 提问优先提交协议 value。
    const options = rawOpts?.map((opt, optIdx) => ({
      id: isOptionsOnly
        ? (readNonEmptyString(opt.value) ?? readNonEmptyString(opt.id) ?? readNonEmptyString(opt.label) ?? `opt-${optIdx}`)
        : (readNonEmptyString(opt.label) ?? readNonEmptyString(opt.value) ?? readNonEmptyString(opt.id) ?? `opt-${optIdx}`),
      label: readNonEmptyString(opt.label) ?? readNonEmptyString(opt.value) ?? `选项 ${optIdx + 1}`,
      description: readNonEmptyString(opt.description),
      disabled: opt.disabled === true,
    }));
    const promptText = readNonEmptyString(q.prompt) ?? readNonEmptyString(q.question) ?? "";
    return {
      id: readNonEmptyString(q.id) ?? `q-${idx}`,
      header: readNonEmptyString(q.header),
      prompt: promptText,
      question: readNonEmptyString(q.question),
      required: q.required !== false,
      multiSelect: q.multiSelect === true,
      allowCustomInput: isOptionsOnly ? false : q.allowCustomInput !== false && q.isOther !== false && q.allowOther !== false,
      ...(isOptionsOnly ? { optionsOnly: true } : {}),
      isSecret: q.isSecret === true,
      options,
    };
  });
  return {
    ...base,
    allowSkip: typeof p.allowSkip === "boolean" ? p.allowSkip : isAsync || allOptionsOnly,
    isAsync,
    ...(allOptionsOnly ? { allOptionsOnly: true } : {}),
    ...(submissionState ? { submissionState } : {}),
    ...(p.receiptSkip === true ? { receiptSkip: true } : {}),
    ...(p.hasLocalReceipt === true ? { hasLocalReceipt: true } : {}),
    ...(nativeQuestionSubmitted ? { nativeQuestionSubmitted: true } : {}),
    intro: readNonEmptyString(p.intro) ?? readNonEmptyString(p.message),
    questions: qs,
  };
}

export function projectDockEntries(approvalsRaw: readonly ReceiptApprovalEntry[], questionsRaw: readonly ReceiptQuestionEntry[]) {
  type TaggedEntry =
    | { readonly kind: "approval"; readonly entry: ReceiptApprovalEntry; readonly arrival: number; readonly ts: number; readonly seq: number }
    | { readonly kind: "question"; readonly entry: ReceiptQuestionEntry; readonly arrival: number; readonly ts: number; readonly seq: number };
  // 按 6072e9be6 恢复（LP-0442）：优先按 receiptStore 记录的原始 requests 到达序号 arrivalIndex 排序，避免审批强行排在更早到达的问答之前。
  const hasExplicitArrival = approvalsRaw.some(e => typeof e.arrivalIndex === "number") || questionsRaw.some(e => typeof e.arrivalIndex === "number");
  const combined: TaggedEntry[] = [
    ...approvalsRaw.map((entry, idx) => ({
      kind: "approval" as const,
      entry,
      arrival: typeof entry.arrivalIndex === "number" ? entry.arrivalIndex : Number.MAX_SAFE_INTEGER,
      ts: typeof (entry as unknown as { updatedAt?: unknown }).updatedAt === "number" ? (entry as unknown as { updatedAt: number }).updatedAt : idx,
      seq: idx,
    })),
    ...questionsRaw.map((entry, idx) => ({
      kind: "question" as const,
      entry,
      arrival: typeof entry.arrivalIndex === "number" ? entry.arrivalIndex : Number.MAX_SAFE_INTEGER,
      ts:
        typeof (entry as unknown as { updatedAt?: unknown }).updatedAt === "number"
          ? (entry as unknown as { updatedAt: number }).updatedAt
          : approvalsRaw.length + idx,
      seq: approvalsRaw.length + idx,
    })),
  ];
  combined.sort((a, b) => (hasExplicitArrival ? a.arrival - b.arrival : 0) || a.ts - b.ts || a.seq - b.seq);
  const arrivalIndexById = new Map<string, number>();
  const dockRequestOrder: string[] = [];
  combined.forEach((item, idx) => {
    arrivalIndexById.set(item.entry.id, idx);
    dockRequestOrder.push(item.entry.id);
  });

  const approvals: ApprovalRequestItem[] = approvalsRaw.map(entry => projectApprovalDockEntry(entry, arrivalIndexById.get(entry.id)));
  const questions: QuestionRequestItem[] = [];
  const elicitations: ElicitationRequestItem[] = [];
  for (const entry of questionsRaw) {
    const p = entry.params ?? {};
    const base: DockQuestionBase = {
      id: entry.id,
      title: readNonEmptyString(p.title),
      allowSkip: p.allowSkip !== false,
      allowCancel: p.allowCancel !== false,
      allowDeny: p.allowDeny !== false,
      status: entry.status,
      arrivalIndex: arrivalIndexById.get(entry.id),
    };
    const isNativeForm = entry.method === "item/tool/requestUserInput" && p.nativeForm === true;
    if (entry.isElicitation || entry.kind === "elicitation" || isNativeForm) {
      elicitations.push(projectElicitationDockEntry(entry, base, isNativeForm));
    } else {
      questions.push(projectQuestionDockEntry(entry, base));
    }
  }
  return { approvals, questions, elicitations, dockRequestOrder };
}

export interface QueueReceiptProjectionInput {
  readonly id?: string | null;
  readonly receiptId?: string | null;
  readonly action?: string | null;
  readonly threadId?: string | null;
  readonly messageId?: string | null;
  readonly state?: string | null;
  readonly receiptState?: string | null;
  readonly receiptMissing?: boolean;
  readonly createdAt?: number | null;
  readonly payload?: { readonly threadId?: string | null; readonly messageId?: string | null } | null;
}

export interface ProjectQueuedMessagesOptions {
  readonly threadId?: string | null;
  readonly activeReceipt?: QueueReceiptProjectionInput | null;
  readonly queuedActionBusyKeys?: ReadonlySet<string> | readonly string[] | null;
  readonly confirmedMessages?: readonly ConfirmedMessageRecord[];
}

// 用户要求排队消息中的引用与编辑框、已发送消息保持一致的标签显示效果：
// 后端队列快照（crates/elves-harness/src/queue_input.rs:348-356）将 quotes / skills / composerDraft 置于 context 下，
// 此处统一合并顶层与 context / composerDraft 元数据，保留行内短引用的 _offset/_order 与 promptRange 供队列行芯片渲染与取回复用。
function projectQueuedMessageRichMetadata(rec: Record<string, unknown>, ctxObj: Record<string, unknown> | null, itemId: string) {
  const composerDraftObj =
    ctxObj?.composerDraft && typeof ctxObj.composerDraft === "object"
      ? (ctxObj.composerDraft as Record<string, unknown>)
      : rec.composerDraft && typeof rec.composerDraft === "object"
        ? (rec.composerDraft as Record<string, unknown>)
        : null;
  const rawQuotesList = Array.isArray(rec.quotedReferences)
    ? rec.quotedReferences
    : Array.isArray(rec.quotes)
      ? rec.quotes
      : Array.isArray(ctxObj?.quotes)
        ? ctxObj.quotes
        : Array.isArray(composerDraftObj?.quotes)
          ? composerDraftObj.quotes
          : [];
  const projectedQuotes = projectUserQuotes({ id: itemId, quotes: rawQuotesList } as unknown as ThreadTurnItem);
  let quotes = projectedQuotes.quotes;
  if (quotes.length === 0 && Array.isArray(composerDraftObj?.quotes) && rawQuotesList !== composerDraftObj.quotes) {
    quotes = projectUserQuotes({ id: itemId, quotes: composerDraftObj.quotes } as unknown as ThreadTurnItem).quotes;
  }
  const rawDraftInlineQuotes = Array.isArray(rec.inlineQuotes)
    ? rec.inlineQuotes
    : Array.isArray(composerDraftObj?.inlineQuotes)
      ? composerDraftObj.inlineQuotes
      : null;
  let inlineQuotes = projectedQuotes.inlineQuotes;
  if (rawDraftInlineQuotes && rawDraftInlineQuotes.length > 0) {
    const mapped: InlineQuoteChip[] = [];
    for (let i = 0; i < rawDraftInlineQuotes.length; i++) {
      const q = rawDraftInlineQuotes[i] as Record<string, unknown> | null;
      if (!q || typeof q !== "object") continue;
      const id = readNonEmptyString(q.id) ?? `${itemId}-iq-${i}`;
      const text = readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "";
      if (!text) continue;
      const matchedByRange = projectedQuotes.inlineQuotes.find(item => item.id === id) ?? projectedQuotes.inlineQuotes[i];
      mapped.push({
        id,
        kind: q.kind === "code" ? "code" : "message",
        placement: "inline",
        text,
        preview: readNonEmptyString(q.preview) ?? matchedByRange?.preview,
        ...(matchedByRange?.promptRange ? { promptRange: matchedByRange.promptRange } : {}),
        role: readNonEmptyString(q.role) ?? matchedByRange?.role,
        sourceMessageId: readNonEmptyString(q.sourceMessageId) ?? matchedByRange?.sourceMessageId,
        sourceThreadId: readNonEmptyString(q.sourceThreadId) ?? matchedByRange?.sourceThreadId,
        language: readNonEmptyString(q.language) ?? matchedByRange?.language,
        ...(typeof q._offset === "number" && Number.isFinite(q._offset) ? { _offset: q._offset } : {}),
        ...(typeof q._order === "number" && Number.isSafeInteger(q._order) && q._order >= 0 ? { _order: q._order } : {}),
      });
    }
    if (mapped.length > 0) inlineQuotes = mapped;
  }
  const rawFileMentions = Array.isArray(rec.fileMentions)
    ? rec.fileMentions
    : Array.isArray(composerDraftObj?.fileMentions)
      ? composerDraftObj.fileMentions
      : undefined;
  const fileMentions = rawFileMentions ? (rawFileMentions.filter(item => item && typeof item === "object") as FileMentionChip[]) : undefined;
  const rawSkills = Array.isArray(rec.skills)
    ? rec.skills
    : Array.isArray(composerDraftObj?.skills)
      ? composerDraftObj.skills
      : Array.isArray(ctxObj?.skills)
        ? ctxObj.skills
        : undefined;
  const skills = rawSkills ? (rawSkills.filter(item => item && typeof item === "object") as SkillChip[]) : undefined;
  const composerDraftText =
    typeof rec.composerDraftText === "string" ? rec.composerDraftText : typeof composerDraftObj?.text === "string" ? composerDraftObj.text : undefined;
  return { quotes, inlineQuotes, fileMentions, skills, composerDraftText };
}

export function projectQueuedMessages(list: readonly ThreadQueueMessage[] | undefined, options: ProjectQueuedMessagesOptions = {}): QueueDisplayItem[] {
  const threadId = readNonEmptyString(options.threadId);
  const activeReceipt = options.activeReceipt ?? null;
  const busyKeysSet =
    options.queuedActionBusyKeys instanceof Set
      ? options.queuedActionBusyKeys
      : Array.isArray(options.queuedActionBusyKeys)
        ? new Set(options.queuedActionBusyKeys)
        : null;
  const receiptAction = readNonEmptyString(activeReceipt?.action);
  const receiptThreadId = readNonEmptyString(activeReceipt?.threadId) ?? readNonEmptyString(activeReceipt?.payload?.threadId);
  const receiptMessageId = readNonEmptyString(activeReceipt?.messageId) ?? readNonEmptyString(activeReceipt?.payload?.messageId);
  const receiptStateRaw = readNonEmptyString(activeReceipt?.receiptState) ?? readNonEmptyString(activeReceipt?.state) ?? "";
  const isQueueWriteAction = receiptAction === "steerQueued" || receiptAction === "pauseQueued" || receiptAction === "resumeQueued";
  const confirmedMessages = options.confirmedMessages;
  // 用户要求（2026-12-23）：对齐旧界面 queue.js（6072e9be6）与 docs/product-standards/sessions/messaging.md#会话操作回执的归属，
  // Claude 引导取得受理证据（accepted）且已进入已确认展示池后立即移除排队行，不再等到 CLI 真正读到；
  // 仅隐藏已确认展示的 accepted 行，未受理（queued/paused/待确认）或无已确认记录时保持展示。
  const visibleList = confirmedMessages?.length ? (list ?? []).filter(msg => !isQueueMessageInTranscript(confirmedMessages, threadId, msg)) : (list ?? []);

  return visibleList.map((msg, idx) => {
    const rec = msg as Record<string, unknown>;
    const itemId = msg.id || `queued-${idx}`;
    const rawAttachments: ComposerAttachmentRef[] = [];
    // 按 6072e9be6 恢复（LP-0391）：旧位置 assets/harness/attachments.js:1420-1518；
    // 同时兼容服务端 context.imageAttachments / remoteImages / context.fileAttachments 与已归一化字段，
    // 校验缩略图 URL 安全性，无有效缩略图 URL 的图片保留 image 项（previewUrl 留空）以渲染「图片：…」降级芯片。
    const isSafeQueueImageUrl = (raw: string | undefined): raw is string =>
      Boolean(
        raw &&
          (/^\/api\/images\/[A-Za-z0-9_-]{20,128}$/u.test(raw) ||
            /^\/api\/(?:desktop\/)?input-files\//u.test(raw) ||
            /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/iu.test(raw) ||
            /^blob:/iu.test(raw)),
      );
    const registeredRemoteImages = readRecordArray(rec.remoteImages)
      .map(img => ({
        source: readNonEmptyString(img.source) ?? "",
        url: readNonEmptyString(img.url) ?? "",
        name: readNonEmptyString(img.filename) ?? readNonEmptyString(img.name) ?? "图片附件",
        mime: readNonEmptyString(img.mime),
      }))
      .filter(img => isSafeQueueImageUrl(img.url));
    const ctxObj = rec.context && typeof rec.context === "object" ? (rec.context as Record<string, unknown>) : null;
    const contextImages = readRecordArray(ctxObj?.imageAttachments);
    const legacyImages = readRecordArray(rec.images);
    const seenImgSources = new Set<string>();
    const seenImgUrls = new Set<string>();
    const pushQueueImage = (img: Record<string, unknown>, idPrefix: string, index: number) => {
      const rawSrc = readNonEmptyString(img.src) ?? readNonEmptyString(img.source) ?? "";
      if (rawSrc && seenImgSources.has(rawSrc)) return;
      if (rawSrc) seenImgSources.add(rawSrc);
      const registered = rawSrc ? registeredRemoteImages.find(entry => entry.source === rawSrc) : undefined;
      const directUrl = readNonEmptyString(img.url) ?? readNonEmptyString(img.dataUrl) ?? rawSrc;
      const resolvedUrl = registered ? registered.url : isSafeQueueImageUrl(directUrl) ? directUrl : undefined;
      if (resolvedUrl) seenImgUrls.add(resolvedUrl);
      rawAttachments.push({
        id: readNonEmptyString(img.id) ?? `${msg.id || idx}-${idPrefix}-${index}`,
        kind: "image",
        name: readNonEmptyString(img.filename) ?? readNonEmptyString(img.name) ?? registered?.name ?? "图片附件",
        previewUrl: resolvedUrl,
        mime: readNonEmptyString(img.mime) ?? registered?.mime,
      });
    };
    for (let i = 0; i < contextImages.length; i++) pushQueueImage(contextImages[i]!, "ctx-img", i);
    for (let i = 0; i < legacyImages.length; i++) pushQueueImage(legacyImages[i]!, "img", i);
    for (let i = 0; i < registeredRemoteImages.length; i++) {
      const reg = registeredRemoteImages[i]!;
      if (seenImgUrls.has(reg.url)) continue;
      seenImgUrls.add(reg.url);
      rawAttachments.push({
        id: `${msg.id || idx}-remote-img-${i}`,
        kind: "image",
        name: reg.name,
        previewUrl: reg.url,
        mime: reg.mime,
      });
    }
    const vids = readRecordArray(rec.videos);
    for (let i = 0; i < vids.length; i++) {
      const vid = vids[i]!;
      rawAttachments.push({
        id: readNonEmptyString(vid.id) ?? `${msg.id || idx}-vid-${i}`,
        kind: "video",
        name: readNonEmptyString(vid.name) ?? "视频",
        previewUrl: readNonEmptyString(vid.poster) ?? readNonEmptyString(vid.posterUrl),
        mime: readNonEmptyString(vid.mime),
      });
    }
    const rawFilesSource = rec.fileAttachments ?? rec.attachments ?? ctxObj?.fileAttachments;
    const files = readRecordArray(rawFilesSource);
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      const kind = f.kind === "folder" || f.isDir === true ? "folder" : f.kind === "image" ? "image" : f.kind === "video" ? "video" : "file";
      const filePath = readNonEmptyString(f.path);
      rawAttachments.push({
        id: readNonEmptyString(f.id) ?? `${msg.id || idx}-att-${i}`,
        kind,
        name: readNonEmptyString(f.name) ?? (filePath ? filePath.split(/[\\/]/).at(-1) || filePath : "文件"),
        path: filePath,
        previewUrl: readNonEmptyString(f.previewUrl) ?? readNonEmptyString(f.url) ?? readNonEmptyString(f.poster),
        sizeBytes: typeof f.size === "number" ? f.size : typeof f.sizeBytes === "number" ? f.sizeBytes : undefined,
        mime: readNonEmptyString(f.mime),
      });
    }
    const { quotes, inlineQuotes, fileMentions, skills, composerDraftText } = projectQueuedMessageRichMetadata(rec, ctxObj, itemId);
    const rawDelivery = readNonEmptyString(rec.remoteDeliveryState);
    const remoteDeliveryState = rawDelivery === "accepted" || rawDelivery === "queued" ? rawDelivery : undefined;
    const submissionRec = rec.submission && typeof rec.submission === "object" ? (rec.submission as Record<string, unknown>) : null;
    const submissionStatus = readNonEmptyString(submissionRec?.status);
    const isOutcomeUnknown = submissionStatus === "outcome-unknown";
    const threadMatches = threadId ? !receiptThreadId || receiptThreadId === threadId : !receiptThreadId;
    const pendingForMessage = Boolean(activeReceipt && isQueueWriteAction && threadMatches && receiptMessageId === itemId);
    const actionKey = threadId ? `${threadId}:${itemId}` : itemId;
    const inBusySet = busyKeysSet ? busyKeysSet.has(actionKey) || busyKeysSet.has(itemId) : false;
    const isUncertainState = receiptStateRaw === "checking" || receiptStateRaw === "unknown" || receiptStateRaw === "failed";
    const isInFlightState = receiptStateRaw === "pending" || receiptStateRaw === "sending";
    // 用户要求统一队列写操作确认：HTTP 已返回 pending 仍是正常等待，不能仅因结束同步请求就改成“待确认”；
    // 真实未知/核对中或原生 outcome-unknown 继续保留“待确认”恢复态，不显示假成功，也不允许重复提交。（LP-0643 / LP-0062 按 6072e9be6 恢复）
    const pendingInFlight = Boolean(
      pendingForMessage && (inBusySet || isInFlightState) && !isUncertainState && activeReceipt?.receiptMissing !== true && !isOutcomeUnknown,
    );
    const awaitingReceipt = rec.awaitingReceipt === true || isOutcomeUnknown || Boolean(pendingForMessage && !pendingInFlight);
    const explicitPendingAction =
      rec.pendingAction === "steerQueued" || rec.pendingAction === "pauseQueued" || rec.pendingAction === "resumeQueued" ? rec.pendingAction : undefined;
    const pendingAction = pendingInFlight ? (receiptAction as "steerQueued" | "pauseQueued" | "resumeQueued") : explicitPendingAction;
    // 用户要求（2026-12-24）：透传引导回执发起时间，供排队行准确判定引导在途是否超过 1s 再显示「引导中」。
    const steeringStartedAtMs =
      pendingAction === "steerQueued" && typeof activeReceipt?.createdAt === "number" && Number.isFinite(activeReceipt.createdAt)
        ? activeReceipt.createdAt
        : undefined;
    // 按 6072e9be6 恢复（LP-0081）：旧位置 assets/harness/features/queue/state.js:269 & scripts/quote-references.test.mjs:761；
    // 带引用队列项展示及临时投影须经 queueMessageDisplayPrompt 还原 Codex $skill、Claude /skill 与 AGY /skill 技能芯片名。
    const computedDisplayPrompt = readNonEmptyString(msg.displayPrompt) ?? readNonEmptyString(queueMessageDisplayPrompt(msg));
    return {
      id: itemId,
      prompt: readNonEmptyString(msg.prompt) ?? readNonEmptyString(msg.text) ?? "",
      displayPrompt: computedDisplayPrompt,
      status: msg.status === "steering" || msg.status === "accepted" || msg.status === "failed" ? msg.status : "queued",
      action: rec.action === "compact" ? "compact" : "message",
      manualPaused: rec.manualPaused === true,
      // 按 6072e9be6 恢复（LP-0062）：旧位置 assets/harness/features/queue/queue.js:736-737，保留服务端显式 boolean paused 语义，缺省留 undefined 交由展示层回退判定。
      ...(typeof rec.paused === "boolean" ? { paused: rec.paused } : {}),
      pausedReason: readNonEmptyString(rec.pausedReason),
      remoteDeliveryState,
      awaitingReceipt,
      ...(pendingAction ? { pendingAction } : {}),
      ...(steeringStartedAtMs !== undefined ? { steeringStartedAtMs } : {}),
      ...(submissionStatus ? { submissionStatus } : {}),
      ...(inBusySet ? { actionBusy: true } : {}),
      canSteer: rec.canSteer !== false,
      canEdit: rec.canEdit !== false,
      canDelete: rec.canDelete !== false,
      // 按 6072e9be6 恢复（LP-0062 / LP-0643）：旧位置 assets/harness/features/queue/queue.js:722,758，仅显式 false 时禁用，缺省默认可发送。
      canSendNow: rec.canSendNow !== false,
      createdAtMs: typeof rec.createdAtMs === "number" ? rec.createdAtMs : undefined,
      ...(composerDraftText !== undefined ? { composerDraftText } : {}),
      ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
      ...(fileMentions && fileMentions.length > 0 ? { fileMentions } : {}),
      ...(skills && skills.length > 0 ? { skills } : {}),
      ...(inlineQuotes.length > 0 ? { inlineQuotes } : {}),
      ...(quotes.length > 0 ? { quotes } : {}),
    };
  });
}

export interface ProjectPendingReceiptsOptions {
  readonly currentDeviceId?: string | null;
  readonly backend?: ConversationBackend | string | null;
  readonly sendingPayload?: unknown;
  readonly instanceDisabled?: boolean;
  readonly noInstalledInstances?: boolean;
}

const PENDING_QUEUE_ITEM_ACTIONS = new Set(["steerQueued", "removeQueued", "pauseQueued", "resumeQueued"]);

/**
 * 按 6072e9be6 恢复（LP-0518）：旧位置 assets/harness/features/composer/session-aux-controller.js:405-474；
 * 按 pendingFeedbackReady 防闪现门槛与回执动作类型生成精确文案与按钮门控（定时消息撤回分支按 W1 不恢复）。
 */
export function projectPendingReceipts(pending: PendingReceiptEntry | null | undefined, options: ProjectPendingReceiptsOptions = {}): PendingReceiptItem[] {
  const items: PendingReceiptItem[] = [];
  if (options.instanceDisabled === true) {
    const noInstalled = options.noInstalledInstances === true;
    const copy = noInstalled
      ? "尚未检测到已安装的会话实例。可在「设置 → 会话实例」中一键安装或配置运行环境。"
      : "此会话实例尚未启用。可在「设置 → 会话实例」中启用对应运行环境。";
    items.push({
      id: "instance-disabled",
      kind: "instance_disabled",
      text: copy,
      bannerText: copy,
      ...(noInstalled ? { guardReason: "尚未安装可用的会话实例，请前往「设置 → 会话实例」安装" } : {}),
      status: "unknown",
    });
  }
  if (!pending) return items;
  const pendingRec = pending as PendingReceiptEntry & { readonly payload?: Record<string, unknown> | null };
  if (options.sendingPayload !== undefined && options.sendingPayload !== null && pendingRec.payload === options.sendingPayload) {
    return items;
  }
  const unavailable = Boolean(
    pending.invalid === true ||
      (pending.deviceId && options.currentDeviceId && pending.deviceId !== options.currentDeviceId) ||
      pending.recoveryUnavailable === true,
  );
  const ready =
    unavailable ||
    (!pending.agySending &&
      Boolean(
        pendingFeedbackReady({
          state: pending.state,
          receiptState: pending.state,
          invalid: pending.invalid,
          recoveryUnavailable: pending.recoveryUnavailable,
          receiptMissing: pending.receiptMissing,
        }),
      ));
  if (!ready) return items;

  const action = pending.action ?? "send";
  const payload = pendingRec.payload ?? {
    threadId: pending.threadId ?? undefined,
    goalMode: pending.goalMode === true,
  };
  const pendingGoal = Boolean(pending.goalMode === true || goalComposerAction(action, payload));
  const pendingQueueItem = PENDING_QUEUE_ITEM_ACTIONS.has(action);
  const isQueuedEdit = queuedEditActions.has(action);
  const effectiveBackend = (pending.backend ?? options.backend ?? undefined) as ConversationBackend | undefined;
  const threadId = pending.threadId ?? (typeof payload.threadId === "string" ? payload.threadId : "");
  // 用户要求（2026-11-25、2026-12-02 扩展）：Claude 与 Antigravity 的发送/编辑由 Harness 自动结案，不显示“查回执”或“已人工确认”。（LP-0518 按 6072e9be6 恢复）
  const claudeOrAgyMessage =
    !unavailable &&
    (action === "send" || action === "editMessage") &&
    (effectiveBackend === "claude" || effectiveBackend === "antigravity" || Boolean(claudeThreadId(threadId)) || Boolean(antigravityThreadId(threadId)));

  const bannerText = unavailable
    ? "回执损坏或属于旧授权。请检查原生会话后人工解除锁定，不会自动重发。"
    : claudeOrAgyMessage
      ? "正在确认消息送达，确认后会自动更新，无需操作。"
      : action === "reorderQueued"
        ? "正在确认队列排序结果。"
        : action === "forkThread"
          ? "正在确认新聊天分支创建结果；不会重复创建。"
          : pendingGoal
            ? "正在确认目标提交结果。"
            : pendingQueueItem && pending.receiptMissing === true
              ? "未找到队列操作回执，请核对原生会话；不会自动重发。"
              : pendingQueueItem
                ? action === "steerQueued"
                  ? "正在确认队列引导结果。"
                  : action === "pauseQueued"
                    ? "正在确认队列暂停结果。"
                    : action === "resumeQueued"
                      ? "正在确认队列恢复结果。"
                      : "正在确认队列删除结果。"
                : isQueuedEdit
                  ? "正在确认队列编辑结果。"
                  : "正在确认消息送达结果。";

  const checkAriaLabel = pendingGoal
    ? "查询原目标提交回执，不会再次提交"
    : pendingQueueItem
      ? "只查询原队列操作回执，不会重复提交"
      : action === "forkThread"
        ? "查询原分支回执，不会重复创建"
        : "查询此消息的送达回执";

  items.push({
    id: pending.receiptId || pending.clientMessageId,
    text: pending.error || bannerText,
    bannerText,
    status: "unknown",
    backend: effectiveBackend,
    createdAtMs: pending.createdAt,
    allowGiveUp: pending.receiptMissing === true,
    unavailable,
    autoSettledByHarness: claudeOrAgyMessage,
    showCheckButton: !unavailable && !claudeOrAgyMessage && !isQueuedEdit,
    showManualConfirmButton: !claudeOrAgyMessage && !isQueuedEdit && (unavailable || !pendingQueueItem || pending.receiptMissing === true),
    checkLabel: "查回执",
    checkAriaLabel,
    manualConfirmLabel: pendingGoal && !unavailable ? "已人工核对" : "已人工确认",
  });
  return items;
}

export function projectSidebarData(sidebar: SidebarState | null): {
  readonly groups: SidebarProjectEntry[];
  readonly recent: SidebarThreadEntry[];
  readonly pinned: SidebarThreadEntry[];
  readonly projects: NewChatProjectOption[];
} {
  const pinnedIds = new Set((sidebar?.pinned ?? []).map(t => t.id).filter(Boolean));
  const groups: SidebarProjectEntry[] = (sidebar?.projects ?? []).map((p, idx) => ({
    id: p.id || `project-${idx}`,
    name: p.name || p.path || p.cwd || "未命名项目",
    path: p.path ?? p.cwd,
    instanceId: typeof p.instanceId === "string" && p.instanceId ? p.instanceId : undefined,
    projectInstanceIds: p.projectInstanceIds,
    pinned: p.pinned === true,
    threads: ((p.threads ?? []) as SidebarThreadEntry[]).map(t => (pinnedIds.has(t.id) ? { ...t, pinned: true } : t)),
  }));
  const pinned: SidebarThreadEntry[] = ((sidebar?.pinned ?? []) as SidebarThreadEntry[]).map(t => ({ ...t, pinned: true }));
  const recent: SidebarThreadEntry[] = ((sidebar?.threads ?? []) as SidebarThreadEntry[]).map(t => (pinnedIds.has(t.id) ? { ...t, pinned: true } : t));
  // 按 6072e9be6 恢复（LP-0490）：新建会话项目列表必须透传原始 id、name、cwd、roots 与 synthetic，
  // 交由 buildNewChatProjectSelectOptions / buildWorkspaceProjectOptions 过滤无效空 id 与 synthetic 历史目录、空名兜底 id 并拼接重名 roots 副标题。
  const projects: NewChatProjectOption[] = (sidebar?.projects ?? []).map(p => {
    const raw = p as {
      readonly id?: string;
      readonly name?: string;
      readonly path?: string;
      readonly cwd?: string;
      readonly roots?: readonly string[];
      readonly synthetic?: boolean;
    };
    return {
      id: raw.id ?? "",
      name: raw.name ?? "",
      path: raw.path ?? raw.cwd,
      cwd: raw.cwd,
      ...(Array.isArray(raw.roots) ? { roots: raw.roots } : {}),
      ...(raw.synthetic === true ? { synthetic: true } : {}),
    };
  });
  return {
    groups,
    recent,
    pinned,
    projects,
  };
}

export function buildQuestionAnswerMap(
  answers: Readonly<Record<string, readonly string[]>>,
  customInputs: Readonly<Record<string, string>>,
  questionIds?: readonly string[],
): QuestionAnswerMap {
  // 对齐基线 approvals.js:576,682 与后端三实例契约（Codex async_reply_message 要求 answers.len() == 1、Claude 仅取 answers[0]）：
  // 合并全部问题 ID（含仅填写自由输入未选预设项的题目），每题输出单元素 [joined] 字符串数组。
  const keys = new Set<string>([...(questionIds ?? []), ...Object.keys(answers), ...Object.keys(customInputs)]);
  const out: Record<string, { readonly answers: readonly string[] }> = {};
  for (const id of keys) {
    const vals = (answers[id] ?? []).filter(v => typeof v === "string" && v.trim().length > 0);
    const custom = customInputs[id]?.trim();
    const merged = custom ? [...vals, custom] : vals;
    out[id] = { answers: [merged.join(", ")] };
  }
  return out;
}

export function createQuoteCardFromMessage(
  message: TranscriptItem,
  selectedText: string,
  threadId: string | null,
  extra?: Partial<Omit<MessageQuoteSelectionPayload, "message" | "selectedText">>,
): TopQuoteCard {
  const lineStart = extra?.lineStart;
  const lineEnd = extra?.lineEnd;
  const lineRange = lineStart !== undefined ? (lineEnd !== undefined && lineEnd !== lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`) : undefined;
  return {
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: extra?.kind ?? "message",
    text: selectedText,
    role: extra?.role ?? (message.role === "user" ? "user" : "assistant"),
    sourcePath: extra?.sourcePath,
    sourceProjectId: extra?.sourceProjectId,
    sourceMessageId: message.id,
    sourceThreadId: extra?.sourceThreadId ?? threadId ?? undefined,
    lineStart,
    lineEnd,
    lineRange,
    language: extra?.language,
  };
}

export function buildPreviewWindowTarget(
  target: {
    readonly kind: string;
    readonly path: string;
    readonly line?: number | null;
    readonly section?: string | null;
    readonly repository?: string | null;
    readonly sourceThreadId?: string | null;
    readonly sourceProjectId?: string | null;
  },
  scope: { readonly creating: boolean; readonly selectedThreadId: string | null; readonly selectedProjectId: string | null },
): DesktopPreviewTarget {
  const explicitThreadId = typeof target.sourceThreadId === "string" && target.sourceThreadId.trim() ? target.sourceThreadId.trim() : null;
  const explicitProjectId =
    !explicitThreadId && typeof target.sourceProjectId === "string" && target.sourceProjectId.trim() ? target.sourceProjectId.trim() : null;
  const scopeField = explicitThreadId
    ? { threadId: explicitThreadId }
    : explicitProjectId
      ? { projectId: explicitProjectId }
      : scope.selectedThreadId && !scope.creating
        ? { threadId: scope.selectedThreadId }
        : scope.selectedProjectId
          ? { projectId: scope.selectedProjectId }
          : {};
  const validLine = typeof target.line === "number" && Number.isSafeInteger(target.line) && target.line > 0 ? target.line : undefined;
  return {
    kind: target.kind === "change" ? "change" : "file",
    path: target.path,
    ...scopeField,
    ...(validLine !== undefined ? { line: validLine } : {}),
    ...(target.section ? { section: target.section as "staged" | "unstaged" | "untracked", repository: target.repository ?? "" } : {}),
  };
}

export function resolveReaderTargetIdentity(
  base: { readonly scopeKey?: string; readonly threadId?: string | null; readonly projectId?: string | null },
  target?: { readonly sourceThreadId?: string | null; readonly sourceProjectId?: string | null } | null,
) {
  const srcThread = typeof target?.sourceThreadId === "string" && target.sourceThreadId.trim() ? target.sourceThreadId.trim() : undefined;
  const srcProject = !srcThread && typeof target?.sourceProjectId === "string" && target.sourceProjectId.trim() ? target.sourceProjectId.trim() : undefined;
  if (!srcThread && !srcProject) return base;
  return {
    scopeKey: base.scopeKey,
    threadId: srcThread ?? null,
    projectId: srcProject ?? null,
    sourceThreadId: srcThread,
    sourceProjectId: srcProject,
  };
}

const ctxIdentity = (ctx: ReaderScopedLoadContext) => {
  // 严格从当前标签绑定的原始 scopeKey 还原 threadId/projectId，仅在无显式 source* 时生效，绝不借用全局活动会话身份。
  const threadId = ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : undefined;
  const projectId = ctx.scopeKey.startsWith("new:") ? ctx.scopeKey.slice(4) : undefined;
  return {
    scopeKey: ctx.scopeKey,
    threadId,
    projectId,
    sourceThreadId: ctx.sourceThreadId,
    sourceProjectId: ctx.sourceProjectId,
  };
};

function requireLoaded<T>(value: T | null | undefined, message: string): T {
  if (value == null) throw new Error(message);
  return value;
}

export function createWorkspaceReaderLoaders(reader: ReaderController): ReaderTabLoaders {
  return {
    // 按 v0.1.3 基线还原（UIP-0324）并按 6072e9be6 恢复（LP-0268 / LP-0404 / LP-0763 / LP-0764 / LP-0778 / LP-0779）：
    // reader.loadDirectory / loadChanges / loadFile / loadDiff 失败或选区暂缓重绘时已把精确错误文案与缓存保留警告写入 readerStore，
    // 返回 CONTROLLER_HANDLED_LOAD 通知外层 useScopedTabLoader 不再用通用兜底文案覆盖。
    onLoadFiles: async ctx => (await reader.loadDirectory(ctxIdentity(ctx), ctx.tab.id, ctx.tab.path)) ?? CONTROLLER_HANDLED_LOAD,
    onLoadChanges: async ctx => {
      const res = await reader.loadChanges(ctxIdentity(ctx), ctx.tab.id, { fresh: ctx.force });
      if (res == null || reader.hasDeferredChangesList?.(ctx.tab.id)) return CONTROLLER_HANDLED_LOAD;
      return res;
    },
    onLoadFile: async ctx => {
      const res = await reader.loadFile(ctxIdentity(ctx), ctx.tab.id, ctx.path, { window: ctx.window, format: ctx.format });
      return res ?? CONTROLLER_HANDLED_LOAD;
    },
    onLoadDiff: async ctx => {
      const res = await reader.loadDiff(
        ctxIdentity(ctx),
        ctx.tab.id,
        { path: ctx.path, section: ctx.section, repository: ctx.repository },
        { fresh: ctx.force },
      );
      return res ?? CONTROLLER_HANDLED_LOAD;
    },
    onLoadHtmlPreview: async ctx => {
      const id = await reader.openHtmlPreviewTab(ctxIdentity(ctx), ctx.path);
      const data = id ? useReaderStore.getState().sessions[ctx.scopeKey]?.tabs.find(t => t.id === id)?.htmlPreviewData : null;
      return requireLoaded(data, "无法准备 HTML 隔离预览");
    },
    onLoadSubagents: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      // 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:21-40,449-490；
      // 经 readSubagentsSnapshot 严格校验无会话错误、响应身份/元素 id 并保留完整加载/过期/错误字段。
      return reader.readSubagentsSnapshot(tid, ctx.signal);
    },
    onLoadTaskRecords: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      if (!tid) return { threadId: tid, supported: false, records: [], reason: "当前会话暂无后台任务记录" };
      return reader.readTaskRecords(tid, ctx.signal);
    },
    onLoadTaskDetail: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      if (!tid) throw new Error("无法读取后台任务详情");
      return reader.readTaskDetail(tid, ctx.taskId, ctx.signal);
    },
  };
}

/**
 * 用户要求（独立会话窗口任务栏标题同步）：
 * 仅在独立会话窗口（isSessionWindow=true）下同步当前会话标题为「<标题> · Elves」；
 * 普通主窗口、未登录或默认占位标题时保留页面原标题。
 */
export function resolveSessionWindowDocumentTitle(input: {
  readonly isSessionWindow: boolean;
  readonly authenticated: boolean;
  readonly title: string | null | undefined;
  readonly fallbackTitle: string;
}): string {
  if (!input.isSessionWindow || !input.authenticated) return input.fallbackTitle;
  const text = String(input.title ?? "").trim();
  if (!text || text === "远程会话" || text === "会话" || text === "新建会话") return input.fallbackTitle;
  return `${text} · Elves`;
}

/**
 * 按 6072e9be6 恢复（LP-0685 / LP-0016）：旧位置 assets/harness/features/session/side-panel.js:24-48；
 * 独立会话窗口监听 #thread-title 文本变化，实时将 document.title 同步为「<标题> · Elves」，默认「远程会话」回退原标题。
 */
export function installSessionWindowTitleObserver(input: {
  readonly doc: Document;
  readonly fallbackTitle: string;
  readonly isAuthenticated: () => boolean;
}): () => void {
  const host = input.doc.getElementById("root") || input.doc.getElementById("app") || input.doc.body;
  if (!host || typeof MutationObserver !== "function") return () => {};
  const sync = () => {
    const heading = input.doc.getElementById("thread-title");
    const next = resolveSessionWindowDocumentTitle({
      isSessionWindow: true,
      authenticated: input.isAuthenticated(),
      title: heading?.textContent ?? null,
      fallbackTitle: input.fallbackTitle,
    });
    if (input.doc.title !== next) input.doc.title = next;
  };
  const observer = new MutationObserver(sync);
  observer.observe(host, { childList: true, subtree: true, characterData: true });
  return () => observer.disconnect();
}

// ============================================================================
// W-01 / W-02：多后端独立判活、审批裁决与全局壳层动作守卫（委托 protocol/session/capabilities.ts）
// ============================================================================

export interface BackendCapabilitySessionSnapshot {
  readonly serviceConnected?: boolean | null;
  readonly allowApprovals?: boolean | null;
  readonly claudeAllowApprovals?: boolean | null;
  readonly antigravityAllowApprovals?: boolean | null;
  readonly capabilities?: {
    readonly claudeSessions?: boolean | null;
    readonly antigravitySessions?: boolean | null;
    readonly workspaceOpenIn?: boolean | null;
    readonly [key: string]: unknown;
  } | null;
}

export type BackendCapabilityTarget =
  "codex" | "claude" | "antigravity" | { readonly id?: string | null; readonly backend?: string | null } | string | null | undefined;

export interface BackendAvailabilitySnapshot {
  /** 传输层是否在线（与单个后端服务在线态解耦；未提供时回退 protocol/session/capabilities.ts）。 */
  readonly transportConnected?: boolean | null;
  /** 可选服务端 session 快照（未提供时直接读 protocol/core/state.ts 实时 session）。 */
  readonly session?: BackendCapabilitySessionSnapshot | null;
}

/**
 * 解析目标（线程对象、线程 ID 或后端名）所属后端，与 protocol/session/capabilities.ts 保持单源一致。
 */
export function resolveTargetBackend(target: BackendCapabilityTarget): ConversationBackend {
  if (target === "codex" || target === "claude" || target === "antigravity") return target;
  if (typeof target === "string") {
    const resolved = protocolConversationBackend({ id: target }, target);
    return inferConversationBackend(resolved, target);
  }
  if (target && typeof target === "object") {
    const resolved = protocolConversationBackend(target, target.id ?? "");
    return inferConversationBackend(resolved, target.id ?? undefined);
  }
  return "codex";
}

/**
 * W-01：按目标会话/后端独立判定连接可用性。
 * 当 Codex 离线但 Claude / Antigravity 在线时，Claude / Antigravity 目标会话及其右侧侧边面板必须独立可用，
 * 不被主面板选中了离线后端而连坐锁死。
 */
export function resolveBackendConnected(target: BackendCapabilityTarget, snapshot?: BackendAvailabilitySnapshot): boolean {
  if (!snapshot || (snapshot.transportConnected === undefined && snapshot.session === undefined)) {
    return Boolean(protocolBackendConnected(target ?? null));
  }
  const transportOnline = typeof snapshot.transportConnected === "boolean" ? snapshot.transportConnected : Boolean(protocolIsTransportConnected());
  if (!transportOnline) return false;
  const backend = resolveTargetBackend(target);
  if (snapshot.session !== undefined) {
    return Boolean(protocolBackendAvailableFor(backend, snapshot.session));
  }
  return Boolean(protocolBackendConnected(backend));
}

/**
 * W-01：按目标会话/后端独立判定审批与问答操作权限。
 * 主面板与右侧侧边面板跨后端双开时，审批权限严格按目标所属后端独立裁决，不得互相串用主面板权限标记。
 */
export function resolveApprovalsAllowed(target: BackendCapabilityTarget, snapshot?: { readonly session?: BackendCapabilitySessionSnapshot | null }): boolean {
  if (!snapshot || snapshot.session === undefined) {
    return Boolean(protocolApprovalsAllowed(target ?? null));
  }
  const backend = resolveTargetBackend(target);
  if (backend === "claude") return snapshot.session?.claudeAllowApprovals === true;
  if (backend === "antigravity") return snapshot.session?.antigravityAllowApprovals === true;
  return snapshot.session?.allowApprovals === true;
}

/**
 * W-02：判定任意已启用后端是否在线（用于全局「新建会话」按钮与侧栏行菜单触发器守卫）。
 */
export function resolveAnyBackendConnected(snapshot?: BackendAvailabilitySnapshot): boolean {
  if (!snapshot || (snapshot.transportConnected === undefined && snapshot.session === undefined)) {
    return Boolean(protocolAnyBackendConnected());
  }
  const transportOnline = typeof snapshot.transportConnected === "boolean" ? snapshot.transportConnected : Boolean(protocolIsTransportConnected());
  if (!transportOnline) return false;
  if (snapshot.session !== undefined) {
    return (
      Boolean(protocolBackendAvailableFor("codex", snapshot.session)) ||
      Boolean(protocolBackendAvailableFor("claude", snapshot.session)) ||
      Boolean(protocolBackendAvailableFor("antigravity", snapshot.session))
    );
  }
  return Boolean(protocolAnyBackendConnected());
}

export interface GlobalShellActionGuardsInput extends BackendAvailabilitySnapshot {
  /** 全局只读访问权限（session.access === "readOnly"）；注意：不得传入主会话局部只读态。 */
  readonly globalReadOnly?: boolean;
  /** 侧栏结构写操作（批量清除/移出/排序提交等）是否正在进行中。 */
  readonly sidebarBusy?: boolean;
}

export interface GlobalShellActionGuards {
  /** 任意后端在线（W-02）。 */
  readonly anyBackendOnline: boolean;
  /** 是否允许发起新建会话：仅受 globalReadOnly 与 anyBackendOnline 约束，不被主会话局部只读连坐禁用。 */
  readonly canCreateNewThread: boolean;
  /** 是否允许展开侧栏行菜单按钮：受 globalReadOnly、sidebarBusy 与 anyBackendOnline 约束，不被主会话局部只读连坐禁用。 */
  readonly canOpenSidebarRowMenu: boolean;
  /** 判定单条目标会话是否允许执行后端写操作（按目标所属后端独立判活，W-01）。 */
  readonly canMutateThread: (target: BackendCapabilityTarget) => boolean;
}

/**
 * W-01 / W-02 壳层与侧栏全局动作守卫投影。
 */
export function resolveGlobalShellActionGuards(input: GlobalShellActionGuardsInput): GlobalShellActionGuards {
  const anyBackendOnline = resolveAnyBackendConnected(input);
  const globalReadOnly = input.globalReadOnly === true;
  const sidebarBusy = input.sidebarBusy === true;
  return {
    anyBackendOnline,
    canCreateNewThread: !globalReadOnly && anyBackendOnline,
    canOpenSidebarRowMenu: !globalReadOnly && !sidebarBusy && anyBackendOnline,
    canMutateThread: target => !globalReadOnly && resolveBackendConnected(target, input),
  };
}

// ============================================================================
// Claude 终端回退与目标原生提示、共享实例设置与关联视图约束投影
// （对齐 assets/harness/features/{claude-notices.js,session/instance-catalog.js,session/related.js,session/lifecycle.js}）
// ============================================================================

export interface ClaudeNativeNoticeProjection {
  /** 是否展示原版终端打开回退菜单（/rewind）的排队提示。 */
  readonly showRewindNotice: boolean;
  readonly rewindNoticeText: string;
  /** 按 6072e9be6 恢复（LP-0064）：选择/确认双阶段详情与缺原文回退说明（「（未读到消息原文）」）。 */
  readonly rewindNoticeLines: readonly string[];
  /** 目标暂停/结束的原生原因折叠说明（去除与顶部目标栏/回执横幅重复的 nativeCommands(goal) 提示）。 */
  readonly goalPauseReason: string | null;
}

export function projectClaudeNativeNotices(input: {
  readonly rewindMenuOpen?: boolean;
  readonly rewindDialog?: { readonly kind?: string; readonly step?: string; readonly description?: string } | null;
  readonly goalStoppedReason?: string | null;
}): ClaudeNativeNoticeProjection {
  // 用户要求网页能看出原版终端打开了回退菜单（/rewind，2.1.323 实测）：
  // 菜单打开期间网页消息只进入原生队列，终端完成或取消回退后才执行；终端确认回退时，这些消息接在回退点之后执行。（LP-0064 按 6072e9be6 恢复）
  // 用户要求（2026-12-07）：去除输入区与顶部目标栏/回执横幅重复的 nativeCommands(goal) 提示；
  // 后台任务已收口至会话菜单，压缩异常统一走 renderCompactionBanner；此处仅保留目标暂停/结束的原生原因折叠说明。
  const hasDialog = Boolean(input.rewindDialog);
  const showRewindNotice = input.rewindMenuOpen === true || hasDialog;
  const rewindNoticeLines = showRewindNotice ? [...claudeRewindDialogText(input.rewindDialog ?? { step: "select", description: "" })] : [];
  const rewindNoticeText = hasDialog
    ? rewindNoticeLines.join("\n")
    : showRewindNotice
      ? "原版终端正在回退菜单（/rewind）中：此时发送的消息将进入原生队列，待终端完成或取消回退后再执行。"
      : "";
  const goalPauseReason = readNonEmptyString(input.goalStoppedReason) ?? null;
  return {
    showRewindNotice,
    rewindNoticeText,
    rewindNoticeLines,
    goalPauseReason,
  };
}

// 按 6072e9be6 恢复（LP-0138）：旧位置 assets/harness/features/claude-notices.js:8,31-53；
// Claude 目标暂停/未完成/异常结束的原生原因折叠展示并跨重绘保留 <details open> 展开状态。
export interface ClaudeGoalNoticeBannerModel {
  readonly key: string;
  readonly label: string;
  readonly summary: string;
  readonly text: string;
}

let expandedClaudeGoalNoticeKey = "";

export function projectClaudeGoalNoticeBanner(input: {
  readonly backend?: ConversationBackend | string | null;
  readonly scope?: string | null;
  readonly threadId?: string | null;
  readonly goalNotice?: unknown;
}): ClaudeGoalNoticeBannerModel | null {
  if (input.backend !== "claude") return null;
  const text = typeof input.goalNotice === "string" ? input.goalNotice : "";
  if (!text) return null;
  const label = text.startsWith("Goal paused")
    ? "目标已暂停"
    : text.startsWith("Goal still active")
      ? "目标评估暂未完成"
      : text.startsWith("Goal cleared after an unrecoverable error")
        ? "目标因错误已结束"
        : "目标状态已更新";
  return {
    key: JSON.stringify([input.scope ?? "", input.threadId ?? "", text]),
    label,
    summary: `${label} · 查看原因`,
    text,
  };
}

export function isClaudeGoalNoticeExpanded(key: string): boolean {
  return Boolean(key) && expandedClaudeGoalNoticeKey === key;
}

export function setClaudeGoalNoticeExpanded(key: string, open: boolean): void {
  if (!key) return;
  expandedClaudeGoalNoticeKey = open ? key : expandedClaudeGoalNoticeKey === key ? "" : expandedClaudeGoalNoticeKey;
}

export function clearClaudeGoalNoticeStateForTest(): void {
  expandedClaudeGoalNoticeKey = "";
}

/**
 * 共享实例展示配置投影规范（session/instance-catalog.js & session/lifecycle.js OPT-001）：
 * 用户要求实例显示设置跨端共享；只改显示入口，不停止任一实例的原生任务。
 * 用户要求设置内实例开关行使用非交互 div 容器，避免点击实例名称或路径误切开关。
 * 用户要求（OPT-001）：重启后首次使用非本机 Codex 实例（如 Claude / Antigravity）也应直接命中历史缓存；
 * 共享设置拿到已启用实例开关后，静默把各启用实例的持久化模型目录预热进内存热缓存（不发网络、不阻塞首屏）。
 * 用户要求首次进入及上次停在新建时立即可编辑；侧栏读取不能阻塞新建页，已有会话仍先恢复缓存和原会话身份，不在后台刷新结束后覆盖用户的新选择。
 */
export function resolveEnabledInstancePrewarmIds(instances: readonly { readonly id: string; readonly enabled?: boolean }[]): string[] {
  return instances.filter(item => item.enabled !== false && Boolean(item.id)).map(item => item.id);
}

/**
 * 关联会话（侧边会话 / 只读子智能体）展示与生命周期策略常量（session/related.js）：
 * - 用户要求关联整页、手机新建侧边等待页及文件/变更/后台任务/子智能体列表整页覆盖期间冻结主会话菜单，返回时直接露出原菜单；退出快照移走前保持下层不可交互。PC 右侧标签不切换主会话视图，因此不会覆盖外层菜单。
 * - 用户要求其他 Codex 持有时隐藏原编辑器，保留节点与草稿；解除占用后沿用原输入内容。
 * - 用户要求 Codex 仅保留服务模式；关联会话统一每 2 秒只读补齐，隐藏或离页时停止，不恢复执行。
 * - 用户要求 PC 子会话也进入侧边标签；原生只读规则和手机/Android 整页导航保留，不改变主会话选中状态。
 * - 用户要求关闭持久侧边只卸载标签，关联列表和历史仍可重开；临时侧边继续终态释放。
 */
export const RELATED_SESSION_POLL_INTERVAL_MS = 2000;

export function resolveRelatedClosePolicy(ephemeral: boolean | undefined): "dispose-ephemeral" | "unmount-tab-only" {
  return ephemeral === true ? "dispose-ephemeral" : "unmount-tab-only";
}

// ============================================================================
// 活动组 UI 持久化、.tool-output 滚动位追踪与工具卡片元数据投影（LP-0617）
// ============================================================================

// 按 6072e9be6 恢复（LP-0617）：旧位置 assets/harness/features/messages/activity.js:394-403,424-432；
// 持久化外层活动组内部展开状态与 .tool-output 滚动位置，收起标记 needsRestore，再次展开立即恢复 scrollTop。
export interface TrackedToolScrollRecord {
  lastTop: number;
  follow: boolean;
  needsRestore: boolean;
}

export interface ActivityGroupUiCache {
  readonly openCommandGroups: Set<string>;
  readonly openSteps: Set<string>;
  readonly trackedScrolls: Map<string, TrackedToolScrollRecord>;
  readonly commandGroupStates: Map<string, ActivityDisplayState>;
}

const MAX_ACTIVITY_GROUP_UI_CACHE = 256;
const activityGroupUiCache = new Map<string, ActivityGroupUiCache>();

export function readActivityGroupUiCache(groupId: string, create = false): ActivityGroupUiCache | null {
  let entry = activityGroupUiCache.get(groupId) ?? null;
  if (!entry && create) {
    entry = { openCommandGroups: new Set(), openSteps: new Set(), trackedScrolls: new Map(), commandGroupStates: new Map() };
    activityGroupUiCache.set(groupId, entry);
    if (activityGroupUiCache.size > MAX_ACTIVITY_GROUP_UI_CACHE) {
      const oldestKey = activityGroupUiCache.keys().next().value;
      if (oldestKey !== undefined) activityGroupUiCache.delete(oldestKey);
    }
  }
  return entry;
}

export function clearActivityGroupUiStateForTest(): void {
  activityGroupUiCache.clear();
}

export function initActivityGroupCommandState(
  groupId: string,
  blockId: string,
  target: ReturnType<typeof summarizeActivitySteps>,
  nowMs: number,
  pausedForApproval: boolean,
): ActivityDisplayState {
  const cached = readActivityGroupUiCache(groupId, false)?.commandGroupStates.get(blockId);
  const baseState = cached ?? { committed: null, committedAtMs: 0, pending: null, pendingDueAtMs: 0, idleGapKey: "", idleGapSinceMs: 0 };
  const nextState = computeActivityDisplayTransition({
    current: baseState,
    target,
    nowMs,
    reducedMotion: true,
    pausedForApproval,
  }).nextState;
  readActivityGroupUiCache(groupId, true)!.commandGroupStates.set(blockId, nextState);
  return nextState;
}

export function persistActivityGroupCommandState(groupId: string, blockId: string, state: ActivityDisplayState): void {
  readActivityGroupUiCache(groupId, true)!.commandGroupStates.set(blockId, state);
}

export function flushSingleCommandGroupStateOnUnmount(groupId: string, blockId: string, current: ActivityDisplayState, nowMs: number): ActivityDisplayState {
  if (!current.pending) return current;
  const flushed = flushPendingActivityTransition(current, nowMs, true).nextState;
  readActivityGroupUiCache(groupId, true)!.commandGroupStates.set(blockId, flushed);
  return flushed;
}

// 按 6072e9be6 恢复（LP-0105）：旧位置 assets/harness/features/messages/activity.js:510-514；
// 运行中外层活动详情收起时立即冲刷挂起过渡并落盘最新标题文案，不在隐藏容器内滞留定时器。
export function flushActivityGroupPendingTransitions(groupId: string, nowMs: number, reducedMotion = false): number {
  const cache = readActivityGroupUiCache(groupId, false);
  if (!cache || cache.commandGroupStates.size === 0) return 0;
  let flushedCount = 0;
  for (const [blockId, state] of cache.commandGroupStates.entries()) {
    if (!state.pending) continue;
    const flushed = flushPendingActivityTransition(state, nowMs, reducedMotion);
    cache.commandGroupStates.set(blockId, flushed.nextState);
    flushedCount += 1;
  }
  return flushedCount;
}

// 按 6072e9be6 恢复（LP-0240）：旧位置 assets/harness/features/messages/activity.js:439-445；
// 压缩锁定或审批/提问锁定生效时，即使外层 details.open=false 也须立即收敛运行分组并清理挂起过渡。
export function convergeActivityGroupOnLock(
  groupId: string,
  commandBlocks: readonly { readonly id: string; readonly steps: readonly ActivityStepItem[] }[],
  nowMs: number,
): number {
  const cache = readActivityGroupUiCache(groupId, false);
  if (!cache || cache.commandGroupStates.size === 0) return 0;
  const blockMap = new Map(commandBlocks.map(block => [block.id, block.steps]));
  let convergedCount = 0;
  for (const [blockId, state] of cache.commandGroupStates.entries()) {
    if (!state.committed?.active && !state.pending) continue;
    const steps = blockMap.get(blockId);
    const target = steps
      ? summarizeActivitySteps(steps, false)
      : state.committed
        ? { ...state.committed, active: false, thinking: false }
        : summarizeActivitySteps([], false);
    const converged = computeActivityDisplayTransition({
      current: state,
      target,
      nowMs,
      reducedMotion: true,
      pausedForApproval: true,
    });
    cache.commandGroupStates.set(blockId, converged.nextState);
    convergedCount += 1;
  }
  return convergedCount;
}

export function syncActivityGroupLifecycleCache(
  groupId: string,
  body: HTMLElement | null,
  wasOpen: boolean,
  outerOpen: boolean,
  locked: boolean,
  reducedMotion: boolean,
  renderBlocks: readonly { readonly kind: string; readonly id: string; readonly steps?: readonly ActivityStepItem[] }[],
  nowMs: number,
  historyLoad?: { readonly turnId: string; readonly cursor: string } | null,
  onLoadTurnHistory?: (turnId: string, cursor: string) => void | Promise<void>,
): void {
  if (outerOpen) {
    restoreTrackedToolScrollers(body, groupId);
    // 按 6072e9be6 恢复（LP-0559 / LP-0616）：仅无实际步骤的空历史占位活动组展开时自动补载；
    // 含步骤的活动组内已渲染手动「加载更早的过程记录」按钮，展开时不得抢先发 itemCursor 请求将其置为「加载中…」。
    if (!wasOpen && historyLoad && renderBlocks.length === 0) {
      void onLoadTurnHistory?.(historyLoad.turnId, historyLoad.cursor);
    }
  } else if (wasOpen) {
    // 按 6072e9be6 恢复（LP-0617）：旧位置 assets/harness/features/messages/activity.js:394-397
    // 外层收起时统一标记已有 .tool-output 滚动位需在下次展开恢复（覆盖受控或程序化收起）。
    captureTrackedToolScrollers(body, groupId, true);
    flushActivityGroupPendingTransitions(groupId, nowMs, reducedMotion);
  }
  if (locked) {
    const commandBlocks = renderBlocks
      .filter(
        (block): block is { readonly kind: "command-group"; readonly id: string; readonly steps: readonly ActivityStepItem[] } =>
          block.kind === "command-group" && Array.isArray(block.steps),
      )
      .map(block => ({ id: block.id, steps: block.steps }));
    convergeActivityGroupOnLock(groupId, commandBlocks, nowMs);
  }
}

export const activityGroupCacheApi = {
  initCommandState: initActivityGroupCommandState,
  persistCommandState: persistActivityGroupCommandState,
  flushOnUnmount: flushSingleCommandGroupStateOnUnmount,
  syncLifecycle: syncActivityGroupLifecycleCache,
} as const;

function resolveToolOutputScrollKey(el: Element, fallbackIndex: number): string {
  const stepHost = el.closest("[data-step-id]");
  const stepId = stepHost?.getAttribute("data-step-id") || "";
  if (stepId) {
    const siblings = stepHost ? [...stepHost.querySelectorAll(".tool-output")] : [];
    const localIdx = Math.max(0, siblings.indexOf(el));
    return `${stepId}:${localIdx}`;
  }
  return `idx:${fallbackIndex}`;
}

export function captureTrackedToolScrollers(body: HTMLElement | null, groupId: string, markHidden: boolean): void {
  const cache = readActivityGroupUiCache(groupId, Boolean(body));
  if (!cache) return;
  if (body) {
    const nodes = body.querySelectorAll(".tool-output");
    nodes.forEach((node, idx) => {
      const el = node as HTMLElement;
      const key = resolveToolOutputScrollKey(el, idx);
      const existing = cache.trackedScrolls.get(key);
      const visible = el.clientHeight > 0;
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const currentTop = visible ? Math.max(0, Math.min(maxTop, el.scrollTop)) : (existing?.lastTop ?? 0);
      const follow = visible ? maxTop - currentTop <= 8 : (existing?.follow ?? false);
      cache.trackedScrolls.set(key, {
        lastTop: currentTop,
        follow,
        needsRestore: markHidden ? true : (existing?.needsRestore ?? false),
      });
    });
  }
  if (markHidden) {
    for (const record of cache.trackedScrolls.values()) {
      record.needsRestore = true;
    }
  }
}

export function restoreTrackedToolScrollers(body: HTMLElement | null, groupId: string): void {
  if (!body) return;
  const cache = readActivityGroupUiCache(groupId, false);
  if (!cache || cache.trackedScrolls.size === 0) return;
  const nodes = body.querySelectorAll(".tool-output");
  nodes.forEach((node, idx) => {
    const el = node as HTMLElement;
    const key = resolveToolOutputScrollKey(el, idx);
    const record = cache.trackedScrolls.get(key);
    if (!record || !record.needsRestore || el.clientHeight <= 0) return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    if (record.follow) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTop = Math.max(0, Math.min(maxTop, record.lastTop));
    }
    record.lastTop = Math.max(0, Math.min(maxTop, el.scrollTop));
    record.needsRestore = false;
  });
}

export function splitEditedFilePath(pathValue: string): { readonly dir: string; readonly name: string } {
  const normalized = String(pathValue || "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: normalized };
  return { dir: normalized.slice(0, idx + 1), name: normalized.slice(idx + 1) };
}

/** 基线 v0.1.3 全部 16 种工具/活动语义图标统一映射表（供 ActivityGroup / ActivityStepStateGlyph / ToolCallDetailCard 共用）。 */
export const TOOL_PRESENTATION_ICON_MAP = {
  thinking: "thinking",
  terminal: "terminal",
  file: "fileChange",
  globe: "globe",
  sparkles: "skillCard",
  settings: "toolModules",
  image: "image",
  eye: "eye",
  search: "search",
  folderClosed: "folderClosed",
  edit: "edit",
  queue: "queue",
  chat: "chat",
  target: "target",
  recent: "recent",
  stop: "stop",
} as const;

export function resolveToolCallCardPresentation(toolCall: {
  readonly command?: string;
  readonly source?: string;
  readonly server?: string;
  readonly tool?: string;
  readonly toolName: string;
  readonly title?: string;
  readonly arguments?: Record<string, unknown>;
  readonly argumentsText?: string;
}) {
  const hasSemanticMeta = !toolCall.command && Boolean(toolCall.source || toolCall.server || toolCall.tool || toolCall.arguments);
  const presentation = hasSemanticMeta
    ? genericToolPresentation({
        kind: toolCall.source === "claude" || toolCall.source === "antigravity" ? "dynamicToolCall" : "tool",
        title: toolCall.title || toolCall.toolName,
        server: toolCall.server,
        tool: toolCall.tool || toolCall.toolName,
        source: toolCall.source,
        arguments: toolCall.arguments,
        argumentsText: toolCall.argumentsText,
      })
    : null;
  return {
    displayTitle: presentation?.description || toolCall.title || toolCall.toolName,
    doneIconName: toolCall.command ? "terminal" : presentation ? TOOL_PRESENTATION_ICON_MAP[presentation.icon] : "toolDone",
  } as const;
}

export function summarizeEditedFilesTotals(files: readonly TranscriptEditedFileEntry[]): {
  readonly totalAdditions: number | null;
  readonly totalDeletions: number | null;
} {
  const hasAllStats = files.every(f => typeof f.additions === "number" && typeof f.deletions === "number");
  return {
    totalAdditions: hasAllStats ? files.reduce((sum, f) => sum + (f.additions ?? 0), 0) : null,
    totalDeletions: hasAllStats ? files.reduce((sum, f) => sum + (f.deletions ?? 0), 0) : null,
  };
}

export interface ReaderTaskDescriptorInput extends ReaderBackgroundTaskItem {
  readonly retryable?: boolean;
  readonly stopReceiptState?: string;
  readonly summaryOnly?: boolean;
}

export interface ReaderTaskActionEnv {
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly sessionAvailable?: boolean;
  readonly readFailed?: boolean;
  readonly readReason?: string;
  readonly supportsStop?: boolean;
  readonly supportsRetry?: boolean;
  readonly supportsOpenDetail?: boolean;
  readonly supportsCopyOutput?: boolean;
}

export interface ReaderTaskActionHandlers {
  readonly includeDisabled?: boolean;
  readonly onOpenDetail?: (task: ReaderTaskDescriptorInput) => void;
  readonly onStop?: (task: ReaderTaskDescriptorInput) => void;
  readonly onRetry?: (task: ReaderTaskDescriptorInput) => void;
  readonly onCopyOutput?: (outputText: string, task: ReaderTaskDescriptorInput) => void;
}

export interface ReaderTaskCapabilityOverrides {
  readonly describeTask?: typeof describeTaskObject;
  readonly buildTaskActions?: typeof buildTaskActionDescriptors;
}

// 按 6072e9be6 恢复（LP-0413、LP-0157）：旧位置 assets/harness/task-views.js:36-60 & core/object-capabilities.js:1496-1698；
// 统一经 describeTaskObject / buildTaskActionDescriptors 单一真源裁决后台任务状态与查看详情/停止/重试/复制输出动作。
export function normalizeReaderTaskForDescriptor(task: ReaderTaskDescriptorInput | null | undefined): Parameters<typeof describeTaskObject>[0] {
  const t = task && typeof task === "object" ? task : ({} as Partial<ReaderTaskDescriptorInput>);
  const explicitReceipt = typeof t.stopReceiptState === "string" && t.stopReceiptState ? t.stopReceiptState : "";
  const stopReceiptState =
    explicitReceipt ||
    (t.stopState === "requesting" || t.stopState === "requested" || t.stopState === "unknown" ? t.stopState : t.stopRequested === true ? "requested" : "none");
  return {
    id: t.id,
    name: t.name,
    command: t.command,
    kind: t.kind,
    status: t.status,
    output: t.output,
    summary: t.summary,
    canStop: t.canStop === true,
    retryable: t.retryable === true,
    summaryOnly: t.summaryOnly === true,
    stopRequested: t.stopRequested === true,
    stopReceiptState,
    ...(typeof t.stopError === "string" ? { stopError: t.stopError } : {}),
    ...(typeof t.exitCode === "number" ? { exitCode: t.exitCode } : {}),
    ...(t.token !== undefined ? { token: t.token } : {}),
  };
}

export function resolveReaderTaskViewActions(
  task: ReaderTaskDescriptorInput | null | undefined,
  env: ReaderTaskActionEnv = {},
  handlers: ReaderTaskActionHandlers = {},
  overrides: ReaderTaskCapabilityOverrides = {},
) {
  const describeTask = overrides.describeTask ?? describeTaskObject;
  const buildTaskActions = overrides.buildTaskActions ?? buildTaskActionDescriptors;
  if (typeof describeTask !== "function" || typeof buildTaskActions !== "function") {
    throw new TypeError("后台任务视图必须显式使用 describeTaskObject 与 buildTaskActionDescriptors（core/object-capabilities.js）");
  }
  const normalized = normalizeReaderTaskForDescriptor(task);
  const descriptor = describeTask(normalized, env);
  const actions = buildTaskActions(normalized, env, handlers as Parameters<typeof buildTaskActionDescriptors>[2]);
  return {
    descriptor,
    actions,
    stopAction: actions.find(entry => entry.value === "stop") ?? null,
    retryAction: actions.find(entry => entry.value === "retry") ?? null,
    copyOutputAction: actions.find(entry => entry.value === "copyOutput") ?? null,
    openDetailAction: actions.find(entry => entry.value === "openDetail") ?? null,
  };
}

const SLASH_SKILL_TEXT_RE = /(?:^|[^\p{L}\p{N}_$\\/])\/([\p{L}\p{N}\p{M}_.:-]{1,256})(?![\p{L}\p{N}\p{M}_.:/-])/u;
const CODEX_SKILL_TEXT_RE = /\$[\p{L}_][\p{L}\p{N}_.:/-]*|(?:[/\\]|%2f|%5c)SKILL\.md\b/iu;

export interface UserMessageSkillInputLike {
  readonly type?: string;
  readonly role?: string;
  readonly text?: string;
  readonly displayText?: string | null;
  readonly quotePromptText?: string;
  readonly quotedReferences?: readonly unknown[];
  readonly questionReplies?: readonly unknown[];
  readonly content?: readonly Record<string, unknown>[];
  readonly skills?: readonly {
    readonly name?: string;
    readonly path?: string;
    readonly displayName?: string;
    readonly command?: string;
    readonly backend?: string;
  }[];
}

export interface UserMessageSkillContext {
  readonly backend?: ConversationBackend | string;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly instanceId?: string | null;
  /** 仅作响应式目录修订号入参，避免 React Compiler 将未消费的版本号从自动记忆依赖中裁剪（LP-0639）。 */
  readonly catalogRevision?: number;
}

export interface UserMessageSkillCatalogDeps {
  readonly skillScope?: string;
  readonly skillChoices?: readonly Record<string, unknown>[];
  readonly skillCatalogs?: ReadonlyMap<string, unknown> | { readonly get?: (key: string) => unknown } | null;
  readonly globalSkillChoices?: readonly Record<string, unknown>[];
  readonly skillScopeKey?: (value: string) => string;
  readonly resolveTarget?: (options: Record<string, unknown>) => { readonly scope?: string } | null;
}

export interface ResolvedMessageSkillDescriptor {
  readonly name: string;
  readonly path: string;
  readonly displayName: string;
  readonly command?: string;
  readonly backend?: string;
}

export interface ResolvedUserMessageSkillOptions {
  readonly skills?: readonly ResolvedMessageSkillDescriptor[];
  readonly slashSkills?: readonly ResolvedMessageSkillDescriptor[];
  readonly skillLink?: (href: string, label: string) => ResolvedMessageSkillDescriptor | null;
}

function resolveMessageSkillBackend(threadId?: string | null, backendOverride = ""): ConversationBackend {
  if (backendOverride === "claude" || backendOverride === "antigravity" || backendOverride === "codex") {
    return backendOverride;
  }
  if (threadId) {
    if (claudeThreadId(threadId)) return "claude";
    if (antigravityThreadId(threadId)) return "antigravity";
    return "codex";
  }
  if (protocolIsClaude()) return "claude";
  if (protocolIsAntigravity()) return "antigravity";
  return "codex";
}

function readUserMessageSkillTextAndParts(item: UserMessageSkillInputLike | null | undefined): {
  readonly isUser: boolean;
  readonly rawText: string;
  readonly displayText: string;
  readonly hasQuestionReplies: boolean;
  readonly declaredSkills: readonly { readonly name: string; readonly path: string; readonly displayName?: string }[];
} {
  if (!item || (item.type !== "userMessage" && item.role !== "user")) {
    return { isUser: false, rawText: "", displayText: "", hasQuestionReplies: false, declaredSkills: [] };
  }
  const declaredSkills: { readonly name: string; readonly path: string; readonly displayName?: string }[] = [];
  if (Array.isArray(item.skills)) {
    for (const s of item.skills) {
      if (s && typeof s.name === "string" && s.name.trim()) {
        declaredSkills.push({ name: s.name, path: typeof s.path === "string" ? s.path : "", displayName: s.displayName });
      }
    }
  }
  if (Array.isArray(item.content)) {
    for (const part of item.content) {
      if (part && part.type === "skill" && typeof part.name === "string" && part.name.trim()) {
        declaredSkills.push({
          name: part.name,
          path: typeof part.path === "string" ? part.path : "",
          displayName: typeof part.displayName === "string" ? part.displayName : undefined,
        });
      }
    }
  }
  if (item.type === "userMessage") {
    const resolved = resolveUserDisplayContent(item as unknown as ThreadTurnItem);
    return {
      isUser: true,
      rawText: resolved.rawText,
      displayText: resolved.text,
      hasQuestionReplies: Boolean(resolved.questionReplies && resolved.questionReplies.length > 0),
      declaredSkills,
    };
  }
  const text = typeof item.text === "string" ? item.text : "";
  return {
    isUser: true,
    rawText: text,
    displayText: text,
    hasQuestionReplies: Array.isArray(item.questionReplies) && item.questionReplies.length > 0,
    declaredSkills,
  };
}

// 按 6072e9be6 恢复（LP-0639）：旧位置 assets/harness/features/messages/user-content.js:198-207
export function userMessageHasSkills(
  item: UserMessageSkillInputLike | null | undefined,
  threadId: string | null | undefined = readMainSessionState()?.selectedId,
  backendOverride = "",
): boolean {
  const parsed = readUserMessageSkillTextAndParts(item);
  if (!parsed.isUser || parsed.rawText.trim().startsWith("<send_user_message_question_reply>")) return false;
  if (parsed.hasQuestionReplies) return false;
  const backend = resolveMessageSkillBackend(threadId, backendOverride);
  if (backend === "claude" || backend === "antigravity") {
    return SLASH_SKILL_TEXT_RE.test(parsed.displayText);
  }
  return parsed.declaredSkills.length > 0 || CODEX_SKILL_TEXT_RE.test(parsed.displayText);
}

// 用户要求将无底框行内 Skill 标签统一到全部实例（Codex / Claude / Antigravity）的会话气泡：
// - Claude / Antigravity 严格只从当前实例隔离作用域（claude:<id>:thread:* / antigravity:<id>:thread:*）读取，
//   传入 globalSkillChoices: []，绝不构造 thread:null 或借用 Codex 目录/全局 Skill，防跨后端串味；
// - Codex 保持原有 `$name` 与 `SKILL.md` 链接解析。（LP-0639 按 6072e9be6 恢复）
export function resolveUserMessageSkillOptions(
  item: UserMessageSkillInputLike | null | undefined,
  threadId: string | null | undefined = readMainSessionState()?.selectedId,
  ctx: UserMessageSkillContext | null = null,
  deps: UserMessageSkillCatalogDeps | null = null,
): ResolvedUserMessageSkillOptions {
  const backend = resolveMessageSkillBackend(threadId, ctx?.backend || "");
  if (!userMessageHasSkills(item, threadId, backend)) return {};
  const effectiveSkillScope = deps?.skillScope ?? protocolSkillScope;
  const effectiveSkillChoices = deps?.skillChoices ?? protocolSkillChoices;
  const effectiveSkillCatalogs = deps?.skillCatalogs !== undefined ? deps.skillCatalogs : protocolSkillCatalogs;
  const effectiveScopeKey = deps?.skillScopeKey ?? protocolSkillScopeKey;

  if (backend === "claude" || backend === "antigravity") {
    if (!threadId) return {};
    const resolveTarget = deps?.resolveTarget ?? protocolResolveSkillTargetContext;
    const target = resolveTarget({
      creating: false,
      threadId,
      thread: ctx?.thread ?? null,
      backend,
      instanceId: ctx?.instanceId || undefined,
      requireConfirmedInstance: false,
    });
    if (!target?.scope) return {};
    const catalog = resolveSessionSkillList(target.scope, {
      skillScope: effectiveSkillScope,
      skillChoices: effectiveSkillChoices,
      skillCatalogs: effectiveSkillCatalogs,
      globalSkillChoices: [],
      skillScopeKey: effectiveScopeKey,
    }) as Record<string, unknown>[];
    const prefix = `${backend}-skill:`;
    const byCommand = new Map<string, ResolvedMessageSkillDescriptor>();
    for (const skill of catalog) {
      if (!skill || skill.backend !== backend) continue;
      const command = typeof skill.command === "string" ? skill.command.trim() : "";
      if (!command || !COMMAND_SKILL_NAME_RE.test(command) || skill.path !== `${prefix}${command}`) continue;
      if (!byCommand.has(command)) {
        byCommand.set(command, {
          name: command,
          command,
          backend,
          path: skill.path,
          displayName: skillVisibleName(skill),
        });
      }
    }
    return byCommand.size > 0 ? { slashSkills: [...byCommand.values()] } : {};
  }

  const effectiveGlobalChoices = deps?.globalSkillChoices !== undefined ? deps.globalSkillChoices : protocolGlobalSkillChoices;
  const scope = threadId ? `thread:${threadId}` : "";
  const catalog = scope
    ? (resolveSessionSkillList(scope, {
        skillScope: effectiveSkillScope,
        skillChoices: effectiveSkillChoices,
        skillCatalogs: effectiveSkillCatalogs,
        globalSkillChoices: effectiveGlobalChoices,
        skillScopeKey: effectiveScopeKey,
      }) as Record<string, unknown>[])
    : [];

  const byPath = new Map<string, ResolvedMessageSkillDescriptor>();
  for (const skill of catalog) {
    const resolvedPath = resolveMessageSkillPath(skill?.path);
    if (resolvedPath && typeof skill?.name === "string" && skill.name.trim()) {
      byPath.set(canonicalSkillPathKey(resolvedPath), {
        name: skill.name,
        path: resolvedPath,
        displayName: skillVisibleName(skill),
      });
    }
  }
  const declared = new Map<string, Map<string, ResolvedMessageSkillDescriptor>>();
  const candidates = new Map<string, Map<string, ResolvedMessageSkillDescriptor>>();
  const addCandidate = (map: Map<string, Map<string, ResolvedMessageSkillDescriptor>>, skill: ResolvedMessageSkillDescriptor) => {
    if (!map.has(skill.name)) map.set(skill.name, new Map());
    map.get(skill.name)!.set(canonicalSkillPathKey(skill.path), skill);
  };
  for (const skill of byPath.values()) {
    // 无结构身份的旧消息只补全目录中唯一的准确名称；保留常见环境变量写法。
    if (!/^[A-Z_][A-Z\d_]*$/.test(skill.name)) addCandidate(candidates, skill);
  }
  const parsed = readUserMessageSkillTextAndParts(item);
  for (const part of parsed.declaredSkills) {
    const resolvedPath = resolveMessageSkillPath(part.path);
    if (!resolvedPath || !part.name.trim()) continue;
    const known = byPath.get(canonicalSkillPathKey(resolvedPath));
    const skill: ResolvedMessageSkillDescriptor = {
      name: part.name,
      path: resolvedPath,
      displayName: skillVisibleName(known?.name === part.name ? known : part),
    };
    byPath.set(canonicalSkillPathKey(resolvedPath), skill);
    addCandidate(declared, skill);
  }
  for (const [name, entries] of declared) candidates.set(name, entries);
  return {
    skills: [...candidates.values()].filter(entries => entries.size === 1).map(entries => entries.values().next().value!),
    skillLink: (href: string, label: string) => {
      const resolvedPath = resolveMessageSkillPath(href, { decodeUri: true });
      if (!resolvedPath) return null;
      const known = byPath.get(canonicalSkillPathKey(resolvedPath));
      if (known) return known;
      const text = String(label || "").trim();
      const marker = text.match(/^\$([\p{L}_][\p{L}\p{N}_.:/-]*)$/u);
      const name = marker?.[1] || resolvedPath.split("/").at(-2) || "";
      if (!name) return null;
      return {
        name,
        path: resolvedPath,
        displayName: skillVisibleName({ name, displayName: marker || /^SKILL\.md$/i.test(text) ? "" : text }),
      };
    },
  };
}
