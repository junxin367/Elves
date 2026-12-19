// Elves 工作区核心会话正文增量对账、停靠态复位、相关能力与业务只读纯 TS 辅助模块。
// 零 DOM、零 React 依赖，由 conversationCoreModel.ts 全量 re-export 保持向后兼容。

import type { ConversationBackend, TranscriptItem } from "./conversationCoreModel";

export type MessageSendStatus = "idle" | "sending" | "guiding" | "queued" | "unknown" | "failed" | "confirmed" | "native_received";

/**
 * 远程会话正文准入守卫（AGENTS.md「远程会话发送与显示约束」硬要求）：
 * - 发送中（sending）、引导中（guiding）、仅确认入队（queued）、结果未知（unknown）、失败（failed）与空闲（idle）一律返回 false；
 * - 只有收到成功回执（confirmed）或同一原生消息已接收证据（native_received）才返回 true。
 */
export function shouldShowOptimisticMessageInTranscript(sendStatus: MessageSendStatus | string | null | undefined): boolean {
  return sendStatus === "confirmed" || sendStatus === "native_received";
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

export type DockPanelMode = "card" | "composer-focus" | "manual-collapse";

// 按 6072e9be6 恢复（LP-0077）：旧位置 assets/harness/features/approval-deck.js:188-198 & features/main-navigation.js:106,125
// 供主导航切离会话页时统一复位处于 composer-focus 的审批/问答面板，不破坏 manual-collapse。
export function resolveDockModeOnNavLeave(mode: DockPanelMode): DockPanelMode {
  return mode === "composer-focus" ? "card" : mode;
}

// 按 6072e9be6 恢复（LP-0077）：旧位置 assets/harness/features/approval-deck.js:240,420
// 切会话或进入新建态时彻底复位审批/问答停靠态为 card，杜绝上一会话 manual-collapse 或 composer-focus 滞留。
export function resolveDockModeOnSessionChange(): DockPanelMode {
  return "card";
}

export interface ComposerBackgroundTasksInput {
  readonly creating: boolean;
  readonly connected: boolean;
  readonly selectedThreadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly sessionCapabilities?: Readonly<Record<string, unknown>> | null;
  readonly sideMenuBackgroundTasks?: readonly unknown[] | null;
  readonly sideMenuThreadId?: string | null;
}

// 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀。（LP-0181 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/composer-view-model.js:65-77）
export function resolveComposerHasBackgroundTasks(input: ComposerBackgroundTasksInput): boolean {
  if (input.sessionCapabilities?.backgroundTasksIndicator === false) return false;
  if (input.creating || !input.connected || !input.selectedThreadId) return false;
  if (!input.thread || input.thread.id !== input.selectedThreadId) return false;
  if (input.sideMenuThreadId === input.selectedThreadId && Array.isArray(input.sideMenuBackgroundTasks)) {
    return input.sideMenuBackgroundTasks.length > 0;
  }
  const items = input.thread.backgroundTaskItems;
  if (Array.isArray(items) && items.length > 0) return true;
  const fallback = input.thread.backgroundTasks;
  if (Array.isArray(fallback) && fallback.length > 0) return true;
  return typeof fallback === "string" && fallback.trim().length > 0;
}

export interface MainRelatedCapabilityInput {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly backend: ConversationBackend;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly sessionCapabilities?: Readonly<Record<string, unknown>> | null;
  readonly cachedEnabled?: boolean;
}

// 用户选择开放 Antigravity 本地转录只读子智能体：与 Claude 一致，仅在当前后台明确声明读取能力时复用子代理列表与只读详情。（LP-0181 按 6072e9be6 恢复：旧位置 assets/harness/features/session/capabilities.js:155-168）
export function resolveMainSubagentsEnabled(input: MainRelatedCapabilityInput): boolean {
  if (input.creating || !input.selectedThreadId) return false;
  const matchedThread = input.thread && input.thread.id === input.selectedThreadId ? input.thread : null;
  if (input.backend === "claude" || input.backend === "antigravity") {
    if (matchedThread) {
      const caps = matchedThread.capabilities as Readonly<Record<string, unknown>> | undefined;
      return caps?.subagents === true;
    }
    return input.cachedEnabled === true;
  }
  return input.sessionCapabilities?.serviceSubagents === true;
}

// 用户选择服务独立管理临时/持久侧边会话；只有新后台声明能力时开放，旧后台仍保持禁用。（LP-0181 按 6072e9be6 恢复：旧位置 assets/harness/features/session/capabilities.js:169-185）
export function resolveMainSideThreadsEnabled(input: MainRelatedCapabilityInput): boolean {
  if (input.creating || !input.selectedThreadId) return false;
  if (input.backend === "claude") return false;
  if (input.sessionCapabilities?.serviceSideThreads !== true) return false;
  if (input.backend === "antigravity") {
    const matchedThread = input.thread && input.thread.id === input.selectedThreadId ? input.thread : null;
    if (matchedThread) {
      if (matchedThread.viewKind === "side" || matchedThread.serviceSide === true) return true;
      const caps = matchedThread.capabilities as Readonly<Record<string, unknown>> | undefined;
      return caps?.sideThreads === true;
    }
    return input.cachedEnabled === true;
  }
  return true;
}

export interface EvaluateComposerBusinessReadOnlyInput {
  readonly isCreating: () => boolean;
  readonly getSession: () => { readonly readOnly?: boolean } | null | undefined;
  readonly getThreadId: () => string | null | undefined;
  readonly getActiveThread: () => Readonly<Record<string, unknown>> | null | undefined;
  readonly isMissing: () => boolean;
  readonly fixedThread?: boolean;
  readonly includeUnloadedFixedThread?: boolean;
  readonly isThreadReadOnly?: (threadId: string) => boolean;
  readonly isSideThreadExpired?: (thread: Readonly<Record<string, unknown>> | null | undefined) => boolean;
  readonly isThreadOwnedElsewhere?: (thread: Readonly<Record<string, unknown>> | null | undefined) => boolean;
}

function defaultIsSideThreadExpired(thread: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!thread) return false;
  return thread.sideExpired === true || thread.sideThreadExpired === true || thread.sideIdleReleased === true;
}

function defaultIsThreadOwnedElsewhere(thread: Readonly<Record<string, unknown>> | null | undefined): boolean {
  if (!thread) return false;
  return thread.externalWriter === true || thread.ownedElsewhere === true;
}

// 业务只读（不含短暂/持续断网）：用户要求手机端 Wi-Fi 切换和断线波动不能直接踢焦收起软键盘，
// 或将断线误显示为“当前会话仅支持只读查看”；发送、停止、审批及联机写入仍由 isReadOnly() 与 !connected 严格保护。
// 提示词优化的只读拦截排除侧边面板尚未完成首次加载的短暂 (fixedThread && !t) 态（includeUnloadedFixedThread: false），
// 避免重开侧边会话标签时把后台仍在执行的优化误判为只读取消。（LP-0189 按 6072e9be6 恢复：旧位置 assets/harness/features/composer/session-composer.js:43-66）
export function evaluateComposerBusinessReadOnly({
  isCreating,
  getSession,
  getThreadId,
  getActiveThread,
  isMissing,
  fixedThread = false,
  includeUnloadedFixedThread = true,
  isThreadReadOnly = () => false,
  isSideThreadExpired = defaultIsSideThreadExpired,
  isThreadOwnedElsewhere = defaultIsThreadOwnedElsewhere,
}: EvaluateComposerBusinessReadOnlyInput): boolean {
  const currentSession = getSession();
  if (isCreating()) return !currentSession || currentSession.readOnly === true || isThreadReadOnly("");
  const id = getThreadId();
  if (!id) return !currentSession || currentSession.readOnly === true || isThreadReadOnly("");
  const t = getActiveThread();
  return (
    currentSession?.readOnly === true ||
    isMissing() ||
    (includeUnloadedFixedThread && fixedThread && !t) ||
    t?.sideThreadClosed === true ||
    (t?.ephemeral !== false && isSideThreadExpired(t)) ||
    isThreadOwnedElsewhere(t) ||
    t?.readOnly === true ||
    isThreadReadOnly(id)
  );
}
