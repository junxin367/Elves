// Elves 工作区核心会话停靠态复位、相关能力与业务只读纯 TS 辅助模块。
// 零 DOM、零 React 依赖，由 conversationCoreModel.ts 全量 re-export 保持向后兼容。

import { isValidNonNegativeNumber } from "../../../../../assets/harness/format.js";
import { composerMetricsTurnDuration, enrichComposerMetricsWithTurnTimings } from "../../protocol/composer/metrics";
import type { ConversationBackend } from "./conversationCoreModel";

export type MessageSendStatus = "idle" | "sending" | "guiding" | "queued" | "unknown" | "failed" | "confirmed" | "native_received";

/**
 * 远程会话正文准入守卫（AGENTS.md「远程会话发送与显示约束」硬要求）：
 * - 发送中（sending）、引导中（guiding）、仅确认入队（queued）、结果未知（unknown）、失败（failed）与空闲（idle）一律返回 false；
 * - 只有收到成功回执（confirmed）或同一原生消息已接收证据（native_received）才返回 true。
 */
export function shouldShowOptimisticMessageInTranscript(sendStatus: MessageSendStatus | string | null | undefined): boolean {
  return sendStatus === "confirmed" || sendStatus === "native_received";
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
// 当增量元数据补丁（如后台任务/指标事件）先于 /api/read/thread 写入不含 capabilities 布尔字段的局部记录时，回退已确认的同会话缓存，防止菜单分组短暂失能卸载重建导致 hover 高亮闪烁。
export function resolveMainSubagentsEnabled(input: MainRelatedCapabilityInput): boolean {
  if (input.creating || !input.selectedThreadId) return false;
  const matchedThread = input.thread && input.thread.id === input.selectedThreadId ? input.thread : null;
  if (input.backend === "claude" || input.backend === "antigravity") {
    if (matchedThread) {
      const caps = matchedThread.capabilities as Readonly<Record<string, unknown>> | undefined;
      if (typeof caps?.subagents === "boolean") return caps.subagents;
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
      if (typeof caps?.sideThreads === "boolean") return caps.sideThreads;
    }
    return input.cachedEnabled === true;
  }
  return true;
}

export interface SideSessionMenuOwnerInput {
  readonly creating: boolean;
  readonly selectedThreadId: string | null | undefined;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly relatedView?: {
    readonly threadId?: string | null;
    readonly openedFromThreadId?: string | null;
    readonly parentThreadId?: string | null;
    readonly kind?: string | null;
  } | null;
}

/**
 * 推导会话菜单（SideSessionMenu）归属的主会话 ID（对齐 6072e9be6 shell.js:929-933 / UI-007）：
 * 手机/Android 整页查看侧边会话或只读子智能体期间，底层常驻会话菜单始终绑定原父主会话身份，
 * 绝不因切入子会话而改绑到子会话 ID 导致列表清空、误中止父会话在途拉取或返回时消失重现。
 */
export function resolveSideSessionMenuOwnerThreadId(input: SideSessionMenuOwnerInput): string | null {
  if (input.creating) return null;
  const currentId = typeof input.selectedThreadId === "string" ? input.selectedThreadId.trim() : "";
  if (!currentId) return null;
  const relatedMatches = Boolean(input.relatedView && (!input.relatedView.threadId || input.relatedView.threadId === currentId));
  if (relatedMatches) {
    const fromRelated =
      (typeof input.relatedView?.openedFromThreadId === "string" && input.relatedView.openedFromThreadId.trim()) ||
      (typeof input.relatedView?.parentThreadId === "string" && input.relatedView.parentThreadId.trim()) ||
      "";
    if (fromRelated && fromRelated !== currentId) return fromRelated;
  }
  const matchedThread = input.thread && input.thread.id === currentId ? input.thread : null;
  if (matchedThread && (matchedThread.viewKind === "side" || matchedThread.viewKind === "subagent" || matchedThread.serviceSide === true)) {
    const fromThread =
      (typeof matchedThread.openedFromThreadId === "string" && matchedThread.openedFromThreadId.trim()) ||
      (typeof matchedThread.parentThreadId === "string" && matchedThread.parentThreadId.trim()) ||
      "";
    if (fromThread && fromThread !== currentId) return fromThread;
  }
  return currentId;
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

/**
 * 阶段 2-3 共用纯函数：按当前活跃轮次与运行态计算实时本轮耗时及是否处于跳秒活跃态，
 * 供 `useWorkspaceRootAux` 与 `ConversationDockStage` 共用，避免重复实现并把每秒跳秒下沉出根组件。
 */
export function resolveActiveTurnDurationInfo(
  composerMetrics: Readonly<Record<string, unknown>> | null | undefined,
  threadTurns: readonly Readonly<Record<string, unknown>>[] | null | undefined,
  isRunning: boolean,
  opts: {
    readonly thread?: Readonly<Record<string, unknown>> | null;
    readonly compactionLocked?: boolean;
    readonly now?: number;
  } = {},
): { readonly durationMs: number; readonly live: boolean } | null {
  if (!composerMetrics) return null;
  const enriched =
    "turnDurationContext" in composerMetrics && composerMetrics.turnDurationContext
      ? composerMetrics
      : (enrichComposerMetricsWithTurnTimings(composerMetrics as Record<string, unknown>, threadTurns, {
          isRunning,
          thread: opts.thread ?? null,
          compactionLocked: opts.compactionLocked === true,
        }) as Readonly<Record<string, unknown>> | null);
  const durationCtx = (enriched?.turnDurationContext ?? null) as {
    readonly sameTurn: boolean;
    readonly matchedTurn: Readonly<Record<string, unknown>> | null;
    readonly running: boolean;
    readonly passiveActive: boolean;
    readonly passiveStartedAtMs: number | null;
  } | null;
  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const computed = durationCtx
    ? composerMetricsTurnDuration(durationCtx.matchedTurn, enriched, {
        running: durationCtx.sameTurn && durationCtx.running,
        passiveActive: durationCtx.passiveActive,
        passiveStartedAtMs: durationCtx.passiveStartedAtMs,
        now,
      })
    : composerMetricsTurnDuration(null, enriched ?? composerMetrics, { now });
  if (!computed || !isValidNonNegativeNumber(computed.durationMs)) return null;
  return { durationMs: computed.durationMs, live: Boolean(computed.live) };
}
