// Elves 工作区核心会话面板身份、发送显示硬约束与窗口化历史双模式纯 TS 模型。
// 零 DOM、零 React 依赖，可由 Node 单测直接导入并与 React 视图层共用同一真源。

import { evaluateSendSubmissionPolicy } from "../../protocol/composer/session-send-rules";
import { WINDOW_MODES } from "../../protocol/conversation/windowed-transcript";
import type { ActivityStepItem, ActivityStepStatus } from "./activityStreamModel";
import type { ToolResultPart } from "./toolPresentationModel";
export {
  ACTIVITY_CROSSFADE_MS,
  ACTIVITY_DWELL_MS,
  ACTIVITY_EXIT_MS,
  THINKING_FALLBACK_DELAY_MS,
  computeActivityDisplayTransition,
  createInitialActivityDisplayState,
  flushPendingActivityTransition,
  resolveActivityCrossfadeMs,
  summarizeActivitySteps,
  type ActivityDisplayState,
  type ActivityPresentation,
  type ActivityStepItem,
  type ActivityStepKind,
  type ActivityStepStatus,
  type ActivityTransitionAction,
  type ActivityTransitionInput,
  type ActivityTransitionResult,
} from "./activityStreamModel";

/* ---------- 1. 多实例会话面板内核模型（main / side / subagent + bindingEpoch） ---------- */

export type ConversationPaneKind = "main" | "side" | "subagent";
export type ConversationBackend = "codex" | "claude" | "antigravity";

export interface ConversationPaneCapabilities {
  readonly canSend: boolean;
  readonly canApprove: boolean;
  readonly canEditMessages: boolean;
  readonly canSwitchModel: boolean;
  readonly canSwitchReasoningEffort: boolean;
  readonly canSwitchPermissionMode: boolean;
  readonly canManageAttachments: boolean;
  readonly canUseSkills: boolean;
  readonly canUseGoalAndSchedule: boolean;
  readonly canQuote: boolean;
  readonly readOnly: boolean;
}

export interface ConversationPaneIdentity {
  readonly paneId: string;
  readonly paneKind: ConversationPaneKind;
  readonly threadId: string | null;
  readonly bindingEpoch: number;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly capabilities: ConversationPaneCapabilities;
}

export interface CreateConversationPaneInput {
  readonly paneId: string;
  readonly paneKind: ConversationPaneKind;
  readonly threadId?: string | null;
  readonly bindingEpoch?: number;
  readonly backend?: ConversationBackend;
  readonly instanceId?: string;
  readonly capabilityOverrides?: Partial<ConversationPaneCapabilities>;
}

/**
 * 解析三类会话面板（main / side / subagent）的权威能力集。
 * 产品约束：
 * - subagent 强制只读（canSend: false, canApprove: false, canEditMessages: false），任何外部覆写均不得放开写权限；
 * - side 面板支持独立发送、审批与模型/思考深度切换，但隐藏权限选择并禁用目标/定时模式；
 * - readOnly 覆写为 true 时统一关闭所有写与审批入口，仅保留阅读与划词引用。
 */
export function resolvePaneCapabilities(paneKind: ConversationPaneKind, overrides: Partial<ConversationPaneCapabilities> = {}): ConversationPaneCapabilities {
  if (paneKind === "subagent") {
    return Object.freeze({
      canSend: false,
      canApprove: false,
      canEditMessages: false,
      canSwitchModel: false,
      canSwitchReasoningEffort: false,
      canSwitchPermissionMode: false,
      canManageAttachments: false,
      canUseSkills: false,
      canUseGoalAndSchedule: false,
      canQuote: overrides.canQuote !== false,
      readOnly: true,
    });
  }

  const readOnly = overrides.readOnly === true;
  if (readOnly) {
    return Object.freeze({
      canSend: false,
      canApprove: false,
      canEditMessages: false,
      canSwitchModel: false,
      canSwitchReasoningEffort: false,
      canSwitchPermissionMode: false,
      canManageAttachments: false,
      canUseSkills: false,
      canUseGoalAndSchedule: false,
      canQuote: overrides.canQuote !== false,
      readOnly: true,
    });
  }

  const isMain = paneKind === "main";
  // 对齐 6072e9be6 permissions.js:182（control.hidden = session?.capabilities?.sessionPermissions !== true）：
  // 会话权限选择按钮仅在主面板且服务端明确宣告支持会话权限（overrides.canSwitchPermissionMode === true）时展示，
  // 防止 Codex 在默认态或未开启 sessionPermissions 的服务中误显权限下拉框。
  return Object.freeze({
    canSend: overrides.canSend ?? true,
    canApprove: overrides.canApprove ?? true,
    canEditMessages: overrides.canEditMessages ?? true,
    canSwitchModel: overrides.canSwitchModel ?? true,
    canSwitchReasoningEffort: overrides.canSwitchReasoningEffort ?? true,
    canSwitchPermissionMode: isMain ? overrides.canSwitchPermissionMode === true : false,
    canManageAttachments: overrides.canManageAttachments ?? true,
    canUseSkills: overrides.canUseSkills ?? true,
    canUseGoalAndSchedule: isMain ? (overrides.canUseGoalAndSchedule ?? true) : false,
    canQuote: overrides.canQuote ?? true,
    readOnly: false,
  });
}

export function createConversationPaneIdentity(input: CreateConversationPaneInput): ConversationPaneIdentity {
  const normalizedEpoch =
    typeof input.bindingEpoch === "number" && Number.isSafeInteger(input.bindingEpoch) && input.bindingEpoch >= 1 ? input.bindingEpoch : 1;
  const paneId = input.paneId.trim() || `${input.paneKind}-pane`;
  return Object.freeze({
    paneId,
    paneKind: input.paneKind,
    threadId: input.threadId ?? null,
    bindingEpoch: normalizedEpoch,
    backend: input.backend ?? "codex",
    instanceId: (input.instanceId ?? "").trim(),
    capabilities: resolvePaneCapabilities(input.paneKind, input.capabilityOverrides),
  });
}

/**
 * 切换或刷新面板绑定代次：
 * - main 面板可动态重绑任意 threadId，每次重绑单调递增 bindingEpoch；
 * - side / subagent 硬绑定初始 threadId，禁止被重绑到其他线程（仅允许同线程刷新代次或能力更新）。
 */
export function rebindConversationPane(
  pane: ConversationPaneIdentity,
  nextThreadId: string | null,
  options: {
    readonly backend?: ConversationBackend;
    readonly instanceId?: string;
    readonly capabilityOverrides?: Partial<ConversationPaneCapabilities>;
    readonly forceBumpEpoch?: boolean;
  } = {},
): ConversationPaneIdentity {
  if (pane.paneKind !== "main" && pane.threadId !== null && nextThreadId !== pane.threadId) {
    throw new Error(`面板 ${pane.paneId}（${pane.paneKind}）硬绑定线程 ${pane.threadId}，禁止跨线程重绑至 ${String(nextThreadId)}`);
  }
  const threadChanged = pane.threadId !== nextThreadId;
  const nextEpoch = threadChanged || options.forceBumpEpoch ? pane.bindingEpoch + 1 : pane.bindingEpoch;
  return Object.freeze({
    paneId: pane.paneId,
    paneKind: pane.paneKind,
    threadId: nextThreadId,
    bindingEpoch: nextEpoch,
    backend: options.backend ?? pane.backend,
    instanceId: options.instanceId !== undefined ? options.instanceId.trim() : pane.instanceId,
    capabilities: options.capabilityOverrides ? resolvePaneCapabilities(pane.paneKind, options.capabilityOverrides) : pane.capabilities,
  });
}

/**
 * 异步事件/快照防串台守卫：
 * 当入站回调携带的代次与面板当前 bindingEpoch 不一致（或线程 ID 不一致）时判定为过期事件，调用方必须直接丢弃。
 */
export function isPaneEventStale(
  pane: Pick<ConversationPaneIdentity, "bindingEpoch" | "threadId">,
  eventEpoch: number,
  eventThreadId?: string | null,
): boolean {
  if (!Number.isSafeInteger(eventEpoch) || eventEpoch !== pane.bindingEpoch) {
    return true;
  }
  if (eventThreadId !== undefined && eventThreadId !== pane.threadId) {
    return true;
  }
  return false;
}

/* ---------- 2. 窗口化历史双模式（LIVE_TAIL / DETACHED）与自动已读抑制 ---------- */

export type TranscriptWindowMode = "live_tail" | "detached";

export interface ReadReportSuppressionOptions {
  readonly windowMode?: TranscriptWindowMode;
  readonly isDetached?: boolean;
  readonly isReadOnly?: boolean;
  readonly pageHidden?: boolean;
  readonly autoFollow?: boolean;
  readonly manuallyMarkedUnread?: boolean;
}

/**
 * 窗口化历史自动已读上报抑制判定（对齐 windowed-transcript.js & session-reader.js）：
 * - 处于 DETACHED 历史中间窗口时必须显式抑制自动已读上报，防止翻看旧历史误消最新未读红点；
 * - 页面隐藏、只读设备或手动标为未读时同样抑制自动已读上报。
 */
export function shouldSuppressReadReport(options: ReadReportSuppressionOptions | TranscriptWindowMode): boolean {
  const isDetachedMode = (mode: unknown) => mode === "detached" || mode === WINDOW_MODES.DETACHED;
  if (typeof options === "string") {
    return isDetachedMode(options);
  }
  if (!options) return false;
  if (isDetachedMode(options.windowMode) || options.isDetached === true) return true;
  if (options.isReadOnly === true || options.pageHidden === true || options.manuallyMarkedUnread === true) return true;
  return false;
}

/* ---------- 3. 远程会话发送与显示硬约束（AGENTS.md） ---------- */

export type SendDisposition = "direct" | "enqueue";

export interface SendDispositionInput {
  /** 是否已明确确认当前会话正在执行（true 才代表已确认运行；false / "unknown" / null / undefined 均非确认运行） */
  readonly confirmedRunning?: boolean | "unknown" | null;
  /** 本次发送自身持有的启动占位令牌；当活跃运行态正是本次启动占位时绝不误判为入队 */
  readonly pendingLaunchToken?: string | null;
  /** 当前会话观测到的活跃执行令牌（若省略且存在 pendingLaunchToken，则视为当前活跃态即本次启动占位） */
  readonly activeLaunchToken?: string | null;
  /** 是否显式标记当前观测到的活跃态就是本次发送自身的启动占位 */
  readonly isOwnPendingLaunch?: boolean;
  /** 是否仅有历史旧队列残留或旧 queueOnly 标记 */
  readonly hasStaleQueueOnly?: boolean;
}

/**
 * 远程会话发送路由判定薄兼容适配（保留签名仅供非本组可写文件 PromptComposer.tsx 与既有单测调用；
 * 待输入区组件同步改造后直接调用 `protocol/composer/session-send-rules.ts::evaluateSendSubmissionPolicy`）。
 * 内部规则严格委托 `protocol/composer/session-send-rules.ts::evaluateSendSubmissionPolicy`（原样迁移自 6072e9be6 session-send-controller.js）：
 * 仅在明确确认当前会话正在执行且并非本次发送自身启动占位时才走入队，空闲/未知/仅旧队列残留一律直发。
 */
export function decideSendDisposition(input: SendDispositionInput): SendDisposition {
  const ownToken = typeof input.pendingLaunchToken === "string" ? input.pendingLaunchToken.trim() : "";
  const activeToken = typeof input.activeLaunchToken === "string" ? input.activeLaunchToken.trim() : "";
  const isOwnPending = input.isOwnPendingLaunch === true || Boolean(ownToken && (!activeToken || activeToken === ownToken));
  const wasActiveOnSend = input.confirmedRunning === true && !isOwnPending;
  const policy = evaluateSendSubmissionPolicy({
    wasCreating: false,
    goalMode: false,
    scheduledAt: null,
    backend: "codex",
    compacting: false,
    wasActiveOnSend,
    supportsSteerNow: false,
    sessionSendModeCapability: false,
    configuredSendMode: "queue",
  });
  return policy.willQueueSubmission ? "enqueue" : "direct";
}

export type MessageSendStatus = "idle" | "sending" | "guiding" | "queued" | "unknown" | "failed" | "confirmed" | "native_received";

/**
 * 远程会话正文准入守卫（AGENTS.md「远程会话发送与显示约束」硬要求）：
 * - 发送中（sending）、引导中（guiding）、仅确认入队（queued）、结果未知（unknown）、失败（failed）与空闲（idle）一律返回 false；
 * - 只有收到成功回执（confirmed）或同一原生消息已接收证据（native_received）才返回 true。
 */
export function shouldShowOptimisticMessageInTranscript(sendStatus: MessageSendStatus | string | null | undefined): boolean {
  return sendStatus === "confirmed" || sendStatus === "native_received";
}

export type TranscriptRole = "user" | "assistant" | "system" | "activity" | "error" | "tool" | "subagent" | "edited_files" | "turn_plan" | "compaction";

export interface ComposerAttachmentRef {
  readonly id: string;
  readonly kind: "image" | "file" | "folder" | "video" | "staged-image";
  readonly name: string;
  readonly path?: string;
  readonly mime?: string;
  readonly sizeBytes?: number;
  readonly previewUrl?: string;
  readonly posterUrl?: string;
  readonly dataUrl?: string;
  readonly staged?: {
    readonly id: string;
    readonly index: number;
    readonly entries: number;
  };
  readonly legacyDesktop?: boolean;
  readonly downgradedHint?: string;
}

export interface FileMentionChip {
  readonly path: string;
  readonly isDir?: boolean;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly unresolved?: boolean;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface SkillChip {
  readonly name: string;
  readonly path: string;
  readonly displayName?: string;
  readonly backend?: ConversationBackend | "";
  readonly unresolved?: boolean;
  readonly _offset?: number;
  readonly _order?: number;
}

export interface InlineQuoteChip {
  readonly id: string;
  readonly kind: "message" | "code";
  readonly text: string;
  readonly placement?: "inline";
  readonly preview?: string;
  readonly role?: string;
  readonly sourceMessageId?: string;
  readonly sourceThreadId?: string;
  readonly language?: string;
  readonly promptRange?: readonly [number, number];
  readonly _offset?: number;
  readonly _order?: number;
}

export interface TopQuoteCard {
  readonly id: string;
  readonly kind: "message" | "code" | "file" | "diff" | "doc" | "workspaceFile";
  readonly text: string;
  readonly title?: string;
  readonly role?: string;
  readonly sourcePath?: string;
  readonly sourceProjectId?: string;
  readonly sourceMessageId?: string;
  readonly sourceThreadId?: string;
  readonly lineRange?: string;
  readonly rawLineRange?: readonly [number, number];
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly section?: "staged" | "unstaged" | "untracked";
  readonly location?: string;
  readonly fileKind?: "file" | "folder";
  readonly language?: string;
  readonly preview?: string;
}

export interface TranscriptMediaAsset {
  readonly id: string;
  readonly kind: "image" | "video";
  readonly url: string;
  readonly alt?: string;
  readonly posterUrl?: string;
  readonly mime?: string;
  readonly width?: number;
  readonly height?: number;
  readonly unavailable?: boolean;
}

export interface TranscriptEditedFileEntry {
  readonly path: string;
  readonly displayPath?: string;
  readonly kind?: "add" | "update" | "delete" | "rename";
  readonly additions?: number;
  readonly deletions?: number;
}

export type TurnPlanStepStatus = "completed" | "inProgress" | "pending" | "cancelled" | "failed";

export interface TurnPlanStep {
  readonly step: string;
  readonly status: TurnPlanStepStatus;
}

export const TURN_PLAN_STATUS_ICON_NAMES = Object.freeze({
  completed: "taskCompleted",
  inProgress: "taskInProgress",
  pending: "taskPending",
  cancelled: "taskCancelled",
  failed: "taskFailed",
}) as Readonly<Record<TurnPlanStepStatus, "taskCompleted" | "taskInProgress" | "taskPending" | "taskCancelled" | "taskFailed">>;

export function formatTurnPlanSummary(steps: readonly TurnPlanStep[]): string {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let cancelled = 0;
  let failed = 0;
  for (const step of steps) {
    if (step.status === "completed") completed += 1;
    else if (step.status === "inProgress") inProgress += 1;
    else if (step.status === "cancelled") cancelled += 1;
    else if (step.status === "failed") failed += 1;
    else pending += 1;
  }
  const parts = [`${completed} 个已完成`, `${inProgress} 个进行中`, `${pending} 个待办`];
  if (cancelled > 0) parts.push(`${cancelled} 个已跳过`);
  if (failed > 0) parts.push(`${failed} 个失败`);
  return `${steps.length} 个任务（${parts.join("，")}）`;
}

export interface TranscriptSubagentInfo {
  readonly subagentId: string;
  readonly name: string;
  readonly status: "active" | "completed" | "failed" | "interrupted" | "closed" | "updated" | "unknown";
  readonly statusLabel?: string;
  readonly running?: boolean;
  readonly disabled?: boolean;
}

export interface TranscriptToolCallInfo {
  readonly toolName: string;
  readonly title?: string;
  readonly status: ActivityStepStatus;
  readonly command?: string;
  readonly server?: string;
  readonly tool?: string;
  readonly source?: string;
  readonly arguments?: Record<string, unknown>;
  readonly argumentsText?: string;
  readonly output?: string;
  readonly resultParts?: readonly ToolResultPart[];
  readonly outputPreview?: string;
  readonly outputDeferred?: boolean;
  readonly deferredBlobId?: string;
  readonly deferredByteLen?: number;
  readonly backgroundOutputTruncated?: boolean;
  readonly backgroundSummary?: string;
  readonly hydrating?: boolean;
  readonly hydrateError?: string;
  readonly exitCode?: number | null;
  readonly durationMs?: number | null;
}

export interface TranscriptErrorPayload {
  readonly message?: string;
  readonly details?: readonly string[];
  readonly additionalDetails?: string;
  readonly source?: ConversationBackend | string;
  readonly nativeMessage?: string;
  readonly nativeDetails?: readonly string[];
  readonly statusCode?: number | string;
  readonly upstreamStatusCode?: number | string;
  readonly statusCodeSource?: string;
  readonly code?: number | string;
  readonly errorCode?: string;
  readonly backendAuthRequired?: boolean;
  readonly codexErrorInfo?: unknown;
  readonly canRetry?: boolean;
  readonly retrying?: boolean;
  readonly collapsedRetryCount?: number;
}

export interface TranscriptEditVersion {
  readonly versionId: string;
  readonly label?: string;
  readonly text: string;
  readonly createdAtMs?: number;
}

export interface TranscriptItem {
  readonly id: string;
  readonly role: TranscriptRole;
  readonly text: string;
  readonly turnId?: string | null;
  readonly nativeId?: string | null;
  readonly clientReceiptId?: string | null;
  readonly sendStatus?: MessageSendStatus;
  readonly outcomeUnknown?: boolean;
  readonly autoRetryAllowed?: boolean;
  readonly streaming?: boolean;
  readonly createdAtMs?: number;
  readonly estimatedHeight?: number;
  readonly activityGroupId?: string;
  readonly activitySteps?: readonly ActivityStepItem[];
  readonly activityRunning?: boolean;
  readonly activityDurationMs?: number | null;
  readonly attachments?: readonly ComposerAttachmentRef[];
  readonly media?: readonly TranscriptMediaAsset[];
  readonly fileMentions?: readonly FileMentionChip[];
  readonly skills?: readonly SkillChip[];
  readonly inlineQuotes?: readonly InlineQuoteChip[];
  readonly quotes?: readonly TopQuoteCard[];
  readonly rawTextForQuoteUnwrap?: string;
  readonly toolCall?: TranscriptToolCallInfo;
  readonly editedFiles?: readonly TranscriptEditedFileEntry[];
  readonly editedFilesIncomplete?: boolean;
  readonly turnPlan?: readonly TurnPlanStep[];
  readonly turnPlanKey?: string;
  readonly subagent?: TranscriptSubagentInfo;
  readonly errorMessage?: string;
  readonly errorPayload?: TranscriptErrorPayload;
  readonly compactionLabel?: string;
  readonly compactionDetail?: string;
  readonly canForkTurn?: boolean;
  readonly editVersions?: readonly TranscriptEditVersion[];
  readonly activeVersionIndex?: number;
}

export interface ReconcileTranscriptOptions {
  /** 明确由编辑回退、会话删除等操作指定移除的条目 ID（可匹配 id / nativeId / clientReceiptId） */
  readonly explicitRemovalIds?: ReadonlyArray<string> | ReadonlySet<string>;
}

export interface ReconcileTranscriptResult {
  /** 合并对账后的权威正文列表 */
  readonly items: TranscriptItem[];
  /** 结果未知的在途回执列表（不冒充正文成功，严禁自动重发） */
  readonly preservedReceipts: TranscriptItem[];
  /** 本次已被原生消息接替去重的旧条目 ID */
  readonly replacedByNativeIds: string[];
  /** 本次因 explicitRemovalIds 显式移除的条目 ID */
  readonly removedIds: string[];
}

function toIdSet(ids?: ReadonlyArray<string> | ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  if (!ids) return out;
  for (const id of ids) {
    const trimmed = typeof id === "string" ? id.trim() : "";
    if (trimmed) out.add(trimmed);
  }
  return out;
}

function collectTranscriptIdentities(item: TranscriptItem): string[] {
  const ids: string[] = [];
  if (item.nativeId && item.nativeId.trim()) ids.push(`native:${item.nativeId.trim()}`);
  if (item.clientReceiptId && item.clientReceiptId.trim()) ids.push(`receipt:${item.clientReceiptId.trim()}`);
  if (item.id && item.id.trim()) ids.push(`id:${item.id.trim()}`);
  return ids;
}

function matchesRemovalSet(item: TranscriptItem, removalIds: ReadonlySet<string>): boolean {
  if (removalIds.size === 0) return false;
  if (item.id && removalIds.has(item.id)) return true;
  if (item.nativeId && removalIds.has(item.nativeId)) return true;
  if (item.clientReceiptId && removalIds.has(item.clientReceiptId)) return true;
  return false;
}

function isConfirmedTranscriptItem(item: TranscriptItem): boolean {
  if (item.outcomeUnknown === true) return false;
  if (item.sendStatus === undefined) return true;
  return shouldShowOptimisticMessageInTranscript(item.sendStatus);
}

function isUnknownOutcomeItem(item: TranscriptItem): boolean {
  return item.outcomeUnknown === true || item.sendStatus === "unknown";
}

function mergeNativeReplacement(nativeItem: TranscriptItem, previousConfirmed: TranscriptItem): TranscriptItem {
  return {
    ...nativeItem,
    clientReceiptId: nativeItem.clientReceiptId ?? previousConfirmed.clientReceiptId ?? null,
    sendStatus: "native_received",
    outcomeUnknown: false,
    autoRetryAllowed: false,
    attachments: nativeItem.attachments?.length ? nativeItem.attachments : previousConfirmed.attachments,
    media: nativeItem.media?.length ? nativeItem.media : previousConfirmed.media,
    fileMentions: nativeItem.fileMentions?.length ? nativeItem.fileMentions : previousConfirmed.fileMentions,
    skills: nativeItem.skills?.length ? nativeItem.skills : previousConfirmed.skills,
    inlineQuotes: nativeItem.inlineQuotes?.length ? nativeItem.inlineQuotes : previousConfirmed.inlineQuotes,
    quotes: nativeItem.quotes?.length ? nativeItem.quotes : previousConfirmed.quotes,
  };
}

function findIdentityIndex(identities: readonly string[], indexMap: ReadonlyMap<string, number>): number {
  for (const identity of identities) {
    const idx = indexMap.get(identity);
    if (idx !== undefined) return idx;
  }
  return -1;
}

function rebuildIdentityIndex(items: readonly TranscriptItem[], indexMap: Map<string, number>): void {
  indexMap.clear();
  for (let idx = 0; idx < items.length; idx += 1) {
    const row = items[idx];
    if (!row) continue;
    for (const identity of collectTranscriptIdentities(row)) {
      indexMap.set(identity, idx);
    }
  }
}

/**
 * 会话正文增量对账器（AGENTS.md「远程会话发送与显示约束」硬要求）：
 * 1. 已确认并展示的消息不得因空队列、迟到快照、空快照或历史暂未同步而消失；
 * 2. 原生消息到达后按稳定身份（nativeId / clientReceiptId / id）接替已确认投影并去重，同时保留已确认的附件与引用防闪烁；
 * 3. 发送中、引导中、仅入队的消息严禁提前进入正文；
 * 4. 结果未知时保留原回执在 preservedReceipts（强制 autoRetryAllowed: false），不展示假成功、不自动重发；
 * 5. 只有 explicitRemovalIds（编辑回退、删除等显式操作）可移除已确认条目。
 */
export function reconcileTranscriptItems(
  current: readonly TranscriptItem[],
  snapshot: readonly TranscriptItem[],
  options: ReconcileTranscriptOptions = {},
): ReconcileTranscriptResult {
  const removalIds = toIdSet(options.explicitRemovalIds);
  const removedIds: string[] = [];
  const replacedByNativeIds: string[] = [];
  const preservedReceipts: TranscriptItem[] = [];
  const receiptKeySeen = new Set<string>();

  const pushUnknownReceipt = (item: TranscriptItem) => {
    const key = item.clientReceiptId || item.id;
    if (!key || receiptKeySeen.has(key)) return;
    receiptKeySeen.add(key);
    preservedReceipts.push({ ...item, sendStatus: "unknown", outcomeUnknown: true, autoRetryAllowed: false });
  };

  const currentConfirmedByIdentity = new Map<string, TranscriptItem>();
  for (const item of current) {
    if (matchesRemovalSet(item, removalIds)) {
      removedIds.push(item.id);
      continue;
    }
    if (isConfirmedTranscriptItem(item)) {
      for (const identity of collectTranscriptIdentities(item)) {
        currentConfirmedByIdentity.set(identity, item);
      }
    }
  }

  const resultItems: TranscriptItem[] = [];
  const resultIndexByIdentity = new Map<string, number>();

  for (const rawItem of snapshot) {
    if (matchesRemovalSet(rawItem, removalIds)) {
      if (!removedIds.includes(rawItem.id)) removedIds.push(rawItem.id);
      continue;
    }
    if (isUnknownOutcomeItem(rawItem)) {
      pushUnknownReceipt(rawItem);
      continue;
    }
    if (!isConfirmedTranscriptItem(rawItem)) continue;

    const identities = collectTranscriptIdentities(rawItem);
    const isNative = Boolean(rawItem.nativeId) || rawItem.sendStatus === "native_received";
    const existingIndex = findIdentityIndex(identities, resultIndexByIdentity);

    if (existingIndex >= 0) {
      const existing = resultItems[existingIndex];
      if (existing) {
        const existingIsNative = Boolean(existing.nativeId) || existing.sendStatus === "native_received";
        if (isNative && !existingIsNative) {
          const merged = mergeNativeReplacement(rawItem, existing);
          resultItems[existingIndex] = merged;
          replacedByNativeIds.push(existing.id);
          for (const identity of collectTranscriptIdentities(merged)) resultIndexByIdentity.set(identity, existingIndex);
        } else if (isNative) {
          const merged = { ...existing, ...rawItem, sendStatus: "native_received" as const };
          resultItems[existingIndex] = merged;
          for (const identity of collectTranscriptIdentities(merged)) resultIndexByIdentity.set(identity, existingIndex);
        }
      }
      continue;
    }

    let previousMatch: TranscriptItem | undefined;
    for (const identity of identities) {
      const found = currentConfirmedByIdentity.get(identity);
      if (found) {
        previousMatch = found;
        break;
      }
    }

    const finalItem =
      isNative && previousMatch && previousMatch.sendStatus === "confirmed" && !previousMatch.nativeId
        ? (() => {
            replacedByNativeIds.push(previousMatch.id);
            return mergeNativeReplacement(rawItem, previousMatch);
          })()
        : rawItem;

    const nextIdx = resultItems.length;
    resultItems.push(finalItem);
    for (const identity of collectTranscriptIdentities(finalItem)) resultIndexByIdentity.set(identity, nextIdx);
    if (previousMatch) {
      for (const identity of collectTranscriptIdentities(previousMatch)) resultIndexByIdentity.set(identity, nextIdx);
    }
  }

  const preservedMissing: Array<{ item: TranscriptItem; anchorNextIds: string[] }> = [];
  for (let i = 0; i < current.length; i += 1) {
    const item = current[i];
    if (!item || matchesRemovalSet(item, removalIds)) continue;
    const identities = collectTranscriptIdentities(item);
    const alreadyInResult = identities.some(identity => resultIndexByIdentity.has(identity));
    if (isUnknownOutcomeItem(item)) {
      if (!alreadyInResult) pushUnknownReceipt(item);
      continue;
    }
    if (!isConfirmedTranscriptItem(item) || alreadyInResult) continue;
    const anchorNextIds: string[] = [];
    for (let j = i + 1; j < current.length; j += 1) {
      const nextItem = current[j];
      if (!nextItem) continue;
      for (const id of collectTranscriptIdentities(nextItem)) anchorNextIds.push(id);
    }
    preservedMissing.push({ item, anchorNextIds });
  }

  for (const entry of preservedMissing) {
    let insertAt = resultItems.length;
    for (const anchorId of entry.anchorNextIds) {
      const idx = resultIndexByIdentity.get(anchorId);
      if (idx !== undefined && idx < insertAt) insertAt = idx;
    }
    resultItems.splice(insertAt, 0, entry.item);
    rebuildIdentityIndex(resultItems, resultIndexByIdentity);
  }

  return { items: resultItems, preservedReceipts, replacedByNativeIds, removedIds };
}
