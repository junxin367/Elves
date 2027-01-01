// Elves 生产工作区运行时总装 Hook（useWorkspaceRuntime.ts）：
// 1. 统一装配 10 大纯 TS 运行时控制器与宿主底层传输/事件流注入（未注入时自动回退 createFetchRuntimeTransport）；
// 2. 接入原样迁移的会话探活与页面生命周期编排（protocol/session/{connection-state,connection,lifecycle,page-lifecycle}.ts），
//    覆盖 4.5s/6s 软重连宽限、[800, 1600, 2600]ms 快速复探、400ms/1000ms 探测合流替换、WS 活跃 45s/15s 降频轮询、
//    navigator.connection / online / offline / visibilitychange / pageshow / elves-network-changed 监听，并向 Shell 顶栏暴露真实延迟状态与探测回调；
// 3. 落实全局快捷键与焦点模态仲裁（仅放行纯 Ctrl+F5、维护 :root[data-input-modality]、捕获阶段 Esc 与 elves-native-back 优先收起 overlayStore 栈顶）；
// 4. 接入桌面原生桥：__ELVES_CLIENT__、__ELVES_UNREAD_BADGE__、__ELVES_DESKTOP_UPDATE__、__ELVES_LOCAL_INPUTS__。

import { copyText as copyTextToClipboard, dismissToast, isMobileUiSurface, showToast, syncRootDeviceSurface } from "@elves/ui";
import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clearRemoteChannels } from "../../../../../assets/harness/channels.js";
import { recordDiagnostic as defaultRecordDiagnostic } from "../../../../../assets/harness/diagnostics.js";
import { createScheduledMessageController } from "./scheduledMessageController";
import { sharedEventsAvailable } from "../../../../../assets/harness/events-client.js";
import { appearance as legacyAppearance } from "../../../../../assets/harness/features/appearance/theme.js";
import { creationBackend, creationInstanceId, creationProject } from "../../protocol/composer/creation-state";
import { rememberInstancePermissionCatalog as protocolRememberInstancePermissionCatalog } from "../../protocol/composer/options-state";
import { dispatchInstancePermissionCatalogUpdated } from "../useWorkspaceRootAux";
import { createWorkspaceConversationEventsHostHooks, registerConversationEventsHostHooks } from "../../protocol/conversation/events";
import { registerActions } from "../../protocol/core/actions";
import { createWorkspaceHistoryHostHooks, registerHistoryHostHooks } from "../../protocol/conversation/history";
import { clearThreadInlineError } from "../../protocol/conversation/history-state";
import {
  clearLiveThreadStores as clearProtocolLiveThreadStores,
  pruneLiveThreadStores as pruneProtocolLiveThreadStores,
} from "../../protocol/conversation/live-store";
import {
  createWorkspacePendingHostHooks,
  persistGoalComposerRecoveries,
  registerPendingHostHooks,
  resolvePending,
  restoreGoalComposerDrafts,
  restoreGoalComposerRecoveries,
} from "../../protocol/conversation/pending";
import { pending as protocolPending } from "../../protocol/conversation/pending-state";
import { createWorkspacePendingStoreHostHooks, registerPendingStoreHooks, restoreStoredPending, savePending } from "../../protocol/conversation/pending-store";
import { receiptInView, receiptNotice } from "../../protocol/conversation/receipt-context";
import { installReceipt, receiptById } from "../../protocol/conversation/receipt-registry";
import { createGoalComposerSubmissionController } from "../../protocol/goal/composer-submission";
import { goalComposerRecoveries } from "../../protocol/goal/state";
import { resumePendingGoalEditReceipts as resumeProtocolPendingGoalEditReceipts } from "../../protocol/goal/status";
import { registerMessageEditRecovery } from "../../protocol/messages/message-edit";
import { clearSentMessageDisplays } from "../../protocol/queue/sent-display";
import { queuedActionBusy, queuedEditChain, queuedEdits, restoreQueuedEdits } from "../../protocol/queue/state";
import {
  abortAllPaneReads,
  clearAllPaneAttachments,
  getConversationPanesForThread,
  getMainConversationPane,
  getMainPaneRef,
  notifySidePanesVisibilityChanged,
  readMainSessionState,
} from "../../protocol/core/pane-registry";
import { readCache as protocolReadCache, recoveryStore as protocolRecoveryStore } from "../../protocol/core/stores";
import {
  coreStateStore,
  getBusy,
  getNativeConnectionVersion,
  getPageLeaving,
  getStopping,
  session,
  setPageVisible,
  setSession,
  setSidebar as setCoreSidebar,
  subscribeSessionSnapshot,
} from "../../protocol/core/state";
import {
  backendConnected,
  isTransportConnected,
  normalizeRelatedView,
  privateInputScope,
  queueCapability,
  threadOwnedElsewhere,
  threadReadOnly,
  validRelatedThreadId,
} from "../../protocol/session/capabilities";
import { computeInstanceDisplayed, extractInstanceDisplayPreferences, normalizeEnvironmentInstances } from "../../pages/settings/adapter/instanceAdapter";
import { useWorkspaceAuxStore } from "../../stores/workspaceAuxStore";
import { arbitrateBubbleEscape, arbitrateCaptureEscape, arbitrateNativeBack, syncFocusedPaneAndDismissOutsideOverlays } from "../../protocol/global-input";
import {
  beginConnectionGrace,
  bindConnectionStream,
  clearConnectionGrace,
  installChannelConfigurationObserver,
  observeBackendAvailability,
  observeStreamActivity,
  observeStreamOpen,
  refreshConnectedSession,
  setConnection,
  syncConnectionForActiveBackend,
  syncConnectionState,
} from "../../protocol/session/connection";
import {
  type ConnectionIndicatorSnapshot,
  cancelConnectionProbe,
  connectionReconnecting,
  foregroundReadsRetired,
  initialAuthenticationRequired,
  readConnectionIndicatorSnapshot,
  recordRuntimeDiagnostic,
  setForegroundReadsRetired,
  setStream,
  setStreamBackoff,
  setStreamRetry,
  stream,
  streamBackoff,
  streamRetry,
  subscribeConnectionIndicator,
} from "../../protocol/session/connection-state";
import {
  disconnect,
  probeConnectionRecovery,
  refreshConnectionFromIndicator,
  rememberPageInputs,
  scheduleFastRecoveryProbe,
  startConnectionPoll,
  stopConnectionPoll,
  superviseStreamLoss,
} from "../../protocol/session/lifecycle";
import { beginOfflineConnectionGrace, installPageLifecycle, retryConnectionRecovery } from "../../protocol/session/page-lifecycle";
import {
  createWorkspaceRelatedSessionHostHooks,
  registerRelatedSessionHooks,
  resetRelatedSessionsState,
  returnToParentSession,
  sideThreadExpired,
} from "../../protocol/session/related";
import { relatedHistoryKey, relatedSessionView, setRelatedBackPending, setRelatedSessionView } from "../../protocol/session/related-state";
import {
  createWorkspaceForkReceiptHandler,
  createWorkspaceSessionLifecycleHostHooks,
  isWorkspaceSelectedThreadReadIncomplete,
  registerSessionLifecycleHooks,
  selectionController,
  setSuppressAutomaticNewChat,
} from "../../protocol/session/session-lifecycle-hooks";
import { setProtocolShellHooks } from "../../protocol/session/shell-hooks";
import {
  RESTORABLE_THREAD_ID_RE,
  bindReadCache,
  discardPersistentThreadDisplay,
  markRestoredReadingPositionThread,
  optionalCachedRead,
  persistentThreadDisplayAllowed,
  readFastLastView,
  setReadScope,
  writeFastLastView,
  type FastLastViewStorageLike,
} from "../../protocol/session/thread-cache";
import {
  attachSidebarProtocolMirror,
  createWorkspaceSidebarListPriorityHostHooks,
  installSidebarPrioritySortSync,
  readStoredThreadHasUnsentDraft,
  registerSidebarListPriorityHooks,
  stopClientUnreadBadgePolling,
} from "../../protocol/sidebar/list";
import { clearThreadUnreadAfterSend } from "../../protocol/sidebar/list-state";
import { threadDeleted } from "../../protocol/sidebar/deletion-state";
import { sidebarBusy } from "../../protocol/sidebar/actions";
import {
  applyThreadDeletion,
  createWorkspaceThreadDeletionHostHooks,
  registerThreadDeletionHostHooks,
  threadDeletionConflict,
} from "../../protocol/sidebar/thread-deletion";
import { createWorkspaceProtocolUiHostHooks, registerProtocolUiHooks } from "../../protocol/ui/host-hooks";
import { type SettingsRuntimeBridge, createNoopSettingsRuntimeBridge } from "../../pages/settings/runtimeBridge";
import {
  IDLE_RECEIPT_ACTIVITY,
  MAIN_RECEIPT_OWNER_KEY,
  type ReceiptStoreHook,
  type SidebarStoreHook,
  type ThreadLiveSlice,
  type ThreadLiveStoreHook,
  type ThreadRecordLike,
  type WorkspaceInstanceSummary,
  buildReceiptTargetKey,
  isThreadSliceActive,
  sideReceiptOwnerKey,
  workspaceStores,
} from "../../stores";
import { armStreamPacerReconnectCatchup, installWorkspaceStreamPacer } from "../../stores/streamPacerStore";
import { type PromptEditorBridge, pickDesktopLocalInputs } from "../conversation/index";
import type { SidePaneRuntimeHandle } from "../reader/SideSessionView";
import {
  type MergeableOrdinaryDraftLike,
  hydrateWithdrawnOrdinaryDraft,
  mergeOrdinaryDrafts,
  mergeQueueInsertBeforeIds,
} from "../conversation/queuedWithdrawModel";
import { useReaderStore } from "../reader/readerStore";
import { type DesktopUpdateController, createDesktopUpdateController } from "../shell/desktopUpdateModel";
import type { WorkspaceConnectionIndicatorState } from "../shell/openInModel";
import type { DesktopUpdateSnapshot, ShellOsPlatform, ShellPlatform } from "../shell/shellModel";
import type { AuthControllerState, AuthResetContext, ConversationTransportDeps } from "./authController";
import { abortAllConversationControllerReads, releaseAllConversationControllerLeases } from "./conversationController";
import type { ActiveMessageEditSnapshot, AgyOnboardingFailureDetail } from "./conversationRuntimeIndex";
import { createConversationController, createConversationRuntimeBundle, syncNewChatHash, syncThreadHash } from "./conversationRuntimeIndex";
import { createNotificationOpenController, installNotificationOpenListener } from "./notificationOpen";
import { createWorkspaceRecovery } from "./workspaceRecovery";
import { invalidateWorkspacePathsExist } from "../localFileMenuController";
import { ELVES_RESET_CLAUDE_USAGE_EVENT } from "../useWorkspaceRootAux";
import {
  ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT,
  type DeferredSidebarRootElement,
  createSidebarHiddenRenderController,
  createWorkspaceEventsBridge,
  createWorkspaceStreamSupervisor,
  isWorkspaceDocumentHidden,
} from "./eventsBridge";
import { createReaderController } from "./readerController";
import type {
  HostApiFn,
  HostScheduleRequestFn,
  HostStreamPacerAdapter,
  HostWsReadFn,
  RuntimeEventListener,
  RuntimeServerEvent,
  RuntimeTransport,
} from "./runtimeTransport";
import { createFetchRuntimeTransport, createHostBridgedTransport, generateIdempotencyKey, isAbortError } from "./runtimeTransport";
import { type SharedSettingsController, createSharedSettingsController } from "./sharedSettingsBridge";
import {
  type RetireNativeSideThreadsOptions,
  type SidePresenceManager,
  createSidePresenceManager,
  retireNativeSideThreadsInRuntime,
} from "./sidePresenceManager";
import {
  type ActiveThreadReconcileContext,
  type NativeProjectBridgeAuthLike,
  type NativeProjectBridgeSidebarLike,
  type SidebarController,
  consumeNativeProjectBridge,
  createSidebarController,
  toProtocolSidebarMirror,
} from "./sidebarController";

export { type RetireNativeSideThreadsOptions, consumeNativeProjectBridge, retireNativeSideThreadsInRuntime };

export interface DispatchRelatedThreadsChangedInput {
  readonly parentThreadId: string | null;
  readonly closedIds: readonly string[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly selectedThreadId: string | null;
  readonly relatedView: { readonly kind?: string; readonly threadId?: string; readonly parentThreadId?: string } | null;
  readonly readerSessions: Readonly<Record<string, { readonly tabs?: readonly { readonly kind?: string; readonly threadId?: string }[] } | undefined>>;
  readonly retireClosedSideThreads: (ids: readonly string[], opts: { readonly notify?: boolean; readonly reason?: string }) => unknown;
  readonly invalidateRelatedMenu?: (parentThreadId: string | null) => void;
  readonly reloadMainSideThread?: (threadId: string) => unknown;
  readonly invalidateSideTabThread?: (threadId: string) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0555）：旧位置 assets/harness/features/conversation/conversation-pane.js:2707-2716；
 * 处理 remote/relatedThreadsChanged：
 * 1) closedIds 命中已打开侧边时统一执行退场（跨会话卸载标签，手机/Android 整页退回父会话）；
 * 2) 父会话关联列表刷新；
 * 3) 对父会话匹配且未在 closedIds 中的存活侧边会话（手机/Android 整页侧边或桌面右侧侧边标签）触发重载。
 */
export function dispatchRelatedThreadsChangedInRuntime(input: DispatchRelatedThreadsChangedInput): void {
  const closedList = input.closedIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0);
  const closedSet = new Set(closedList);
  if (closedList.length > 0) {
    const reason = typeof input.params.reason === "string" ? input.params.reason : "closed";
    input.retireClosedSideThreads(closedList, { notify: true, reason });
  }
  input.invalidateRelatedMenu?.(input.parentThreadId);
  const parentId = typeof input.parentThreadId === "string" ? input.parentThreadId.trim() : "";
  if (!parentId) return;

  const reloadedIds = new Set<string>();
  const selectedId = typeof input.selectedThreadId === "string" ? input.selectedThreadId.trim() : "";
  if (input.relatedView?.kind === "side" && input.relatedView.parentThreadId === parentId && selectedId && !closedSet.has(selectedId)) {
    reloadedIds.add(selectedId);
    input.reloadMainSideThread?.(selectedId);
  }

  const parentSession = input.readerSessions[`thread:${parentId}`];
  for (const tab of parentSession?.tabs ?? []) {
    if (tab.kind !== "side" || typeof tab.threadId !== "string") continue;
    const sideId = tab.threadId.trim();
    if (!sideId || closedSet.has(sideId) || reloadedIds.has(sideId)) continue;
    reloadedIds.add(sideId);
    input.invalidateSideTabThread?.(sideId);
  }
}

export interface WorkspaceVisibilityChangeDeps {
  readonly conversation: { readonly abortDisplayReads: (reason?: string) => number };
  readonly sidebar: {
    readonly retireForegroundReads: (reason?: string) => void;
    readonly startUnreadBadgePolling: () => void;
    readonly stopUnreadBadgePolling: (resetCount?: boolean) => void;
    readonly syncUnreadBadge: () => void;
  };
  readonly recovery: { readonly flush: () => void };
  readonly scheduledMessages?: { readonly retireScheduledMessageRead: () => void };
}

// 按 6072e9be6 恢复（LP-0037 / LP-0034 / LP-0113 / LP-0353）：旧位置 assets/harness/features/session/page-lifecycle.js:454-494 & lifecycle.js:491-515；
// 页面 visibilitychange(hidden) 时统一中止侧栏、主面板、定时消息读取与全部侧边面板的在途历史/显示读取，联动 abortAllPaneReads 与 notifySidePanesVisibilityChanged(false)，
// 回前台对称通知侧边面板恢复并冲刷在途恢复任务。
export function handleWorkspaceVisibilityChange(hidden: boolean, deps: WorkspaceVisibilityChangeDeps): void {
  setPageVisible(!hidden);
  if (hidden) {
    deps.sidebar.retireForegroundReads("页面已进入后台");
    deps.scheduledMessages?.retireScheduledMessageRead();
    deps.conversation.abortDisplayReads("页面已进入后台");
    abortAllConversationControllerReads("页面已进入后台");
    abortAllPaneReads("页面已进入后台");
    notifySidePanesVisibilityChanged(false);
    deps.sidebar.startUnreadBadgePolling();
  } else {
    notifySidePanesVisibilityChanged(true);
    deps.sidebar.stopUnreadBadgePolling(false);
    deps.sidebar.syncUnreadBadge();
    deps.recovery.flush();
  }
}

export interface WorkspaceClearPrivateInputsDeps {
  readonly composer: {
    readonly clearPrivateInputs: (opts?: { readonly persisted?: boolean; readonly scope?: string | null }) => Promise<void>;
  };
  readonly sidebar?: { readonly retireForegroundReads: (reason?: string) => void } | null;
  readonly recoveryStore?: { readonly clear?: (scope?: string | null) => Promise<unknown> | unknown } | null;
  readonly clearRecoveryScope?: () => void;
}

// 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/draft-restore.js:103-194 & scripts/conversation-pane-parity-lifecycle.test.mjs:401-480；
// 远程未授权或主动登出时统一中止读取、释放协议层 session-model 与 threadLiveStore 租约、清空双面板附件、
// 清空 composerController 持久化草稿与优化任务，并清空 protocol live-store 防敏感会话残留或复活。
export function createWorkspaceClearPrivateInputsHandler(
  deps: WorkspaceClearPrivateInputsDeps,
): (options: { readonly persisted: boolean; readonly context: AuthResetContext }) => Promise<void> {
  return async ({ persisted, context }) => {
    deps.clearRecoveryScope?.();
    deps.sidebar?.retireForegroundReads("授权已变更");
    abortAllConversationControllerReads("授权已变更");
    abortAllPaneReads("授权已变更");
    releaseAllConversationControllerLeases();
    clearAllPaneAttachments();
    clearSentMessageDisplays();
    resetRelatedSessionsState({ persisted: true });
    await deps.composer.clearPrivateInputs({ persisted, scope: context.previousScope });
    if (persisted && typeof deps.recoveryStore?.clear === "function") {
      await Promise.resolve(deps.recoveryStore.clear(context.previousScope || null));
    }
    clearProtocolLiveThreadStores();
  };
}

// 按 6072e9be6 恢复（LP-0068）：旧位置 assets/harness/features/session/thread-display.js:166,191；
// 连接就绪后统一绑定并激活宿主与协议层 readCache，确保 rememberThreadDisplay 与 selectAndLoadThread 读写同一已激活的 IndexedDB 实例。
// 真机冷启动实测：首屏 React 挂载 + IndexedDB 打开在 Android WebView 上常达 240ms–285ms，
// 原 250ms 超时位于临界线导致偶发放弃恢复并落回新建会话页；放宽至 1500ms（与 recovery-store 1000ms openTimeout 配套），
// 正常快盘读取仍立即返回，不增加额外等待，同时保留对损坏/卡死库的兜底上限。
export const RESTORE_LAST_SESSION_CACHE_TIMEOUT_MS = 1500;
const RESTORE_CACHED_SIDEBAR_TIMEOUT_MS = 800;

export function activateWorkspaceReadCache(
  scope: string | null | undefined,
  hostReadCache?:
    | SettingsRuntimeBridge["readCache"]
    | { readonly activate?: (scope: string) => Promise<unknown>; readonly get?: (...args: never[]) => unknown }
    | null,
): void {
  const activeCache = (hostReadCache ?? protocolReadCache) as { readonly activate?: (scope: string) => Promise<unknown> };
  bindReadCache(activeCache);
  const normalized = typeof scope === "string" && scope.trim() ? scope.trim() : null;
  setReadScope(normalized);
  if (!normalized) return;
  // 协议层已统一经 getActiveReadCache() 复用唯一 activeCache 实例，不再并发激活 protocolReadCache 打开第二条 IndexedDB 连接。
  if (typeof activeCache?.activate === "function") {
    swallow(Promise.resolve(activeCache.activate(normalized)));
  }
}

function isValidCachedSidebarSnapshot(value: unknown): value is NonNullable<Parameters<SidebarController["applyCachedSidebarSnapshot"]>[0]> {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  const validItem = (item: unknown) => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string");
  return Boolean(
    rec.preferences &&
      typeof rec.preferences === "object" &&
      Array.isArray(rec.recent) &&
      Array.isArray(rec.pinnedThreads) &&
      Array.isArray(rec.projects) &&
      rec.recent.every(validItem) &&
      rec.pinnedThreads.every(validItem) &&
      rec.projects.every(
        project =>
          validItem(project) && Array.isArray((project as { threads?: unknown }).threads) && (project as { threads: unknown[] }).threads.every(validItem),
      ),
  );
}

// 冷启动秒开侧栏：从已激活的 IndexedDB readCache 读取上次持久化的 "sidebar"/"main" 快照；
// 仅在同授权域且权威 /api/read/sidebar 尚未落地前先行投影，绝不覆盖已返回的新快照或因损坏库阻塞网络首读。
export async function restoreWorkspaceCachedSidebar(
  scope: string | null | undefined,
  hostReadCache:
    | SettingsRuntimeBridge["readCache"]
    | { readonly activate?: (scope: string) => Promise<unknown>; readonly get?: (scope: string, kind: string, id: string) => Promise<unknown> | unknown }
    | null
    | undefined,
  sidebar: Pick<SidebarController, "applyCachedSidebarSnapshot" | "getLatestSnapshot">,
  isCurrent: () => boolean,
): Promise<boolean> {
  const normalized = typeof scope === "string" && scope.trim() ? scope.trim() : null;
  if (!normalized || sidebar.getLatestSnapshot()) return false;
  const activeCache = (hostReadCache ?? protocolReadCache) as {
    readonly activate?: (targetScope: string) => Promise<unknown>;
    readonly get?: (targetScope: string, kind: string, id: string) => Promise<unknown> | unknown;
  };
  if (typeof activeCache?.get !== "function") return false;
  const loadTask = (async () => {
    if (typeof activeCache.activate === "function") {
      await activeCache.activate(normalized);
    }
    return await activeCache.get!(normalized, "sidebar", "main");
  })().catch(() => null);
  const cached = await optionalCachedRead(loadTask, RESTORE_CACHED_SIDEBAR_TIMEOUT_MS);
  if (!isCurrent() || sidebar.getLatestSnapshot() || !isValidCachedSidebarSnapshot(cached)) return false;
  return Boolean(sidebar.applyCachedSidebarSnapshot(cached));
}

// 对齐基线 6072e9be6（lifecycle.js:614,644-652 & thread-display.js:169-259）：
// 正常重开程序时地址栏不含 #thread 参数；从独立 IndexedDB readCache 读取 ("view", "last") 恢复退出前的会话、关联视图与展示缓存。
// 仅在同授权域、未发生用户切会话且实时地址栏仍无 #thread 时提交恢复；侧边与临时子智能体继续按 persistentThreadDisplayAllowed 拦截并清理。
export type ColdStartBootRestoreState =
  | { readonly status: "pending"; readonly threadId: null; readonly loading: false }
  | { readonly status: "checking-last"; readonly threadId: null; readonly loading: true }
  | { readonly status: "opening-thread"; readonly threadId: string; readonly loading: boolean }
  | { readonly status: "no-last-session"; readonly threadId: null; readonly loading: false };

export interface RestoreWorkspaceLastSessionParams {
  readonly scope: string | null | undefined;
  readonly hostReadCache?:
    | SettingsRuntimeBridge["readCache"]
    | {
        readonly activate?: (targetScope: string) => Promise<unknown>;
        readonly get?: (targetScope: string, kind: string, id: string) => Promise<unknown> | unknown;
      }
    | null;
  readonly isCurrent: () => boolean;
  readonly selectThread: (threadId: string, opts: { readonly replaceHistory: true }) => Promise<unknown> | unknown;
  /** 从 IndexedDB 命中上次会话 ID 后、历史拉取完成前立即回调，供冷启动遮罩原地更新文案为“正在加载最新消息…”。 */
  readonly onThreadResolved?: (threadId: string) => void;
  /** 可选覆盖读盘兜底超时（毫秒），默认 RESTORE_LAST_SESSION_CACHE_TIMEOUT_MS（1500ms）。 */
  readonly cacheTimeoutMs?: number;
  /** 可选诊断上报钩子（默认直连 diagnostics.js recordDiagnostic）。 */
  readonly recordDiagnostic?: (name: string, fields?: Record<string, unknown>) => void;
  /** 可选覆盖 ("view", "last") 同步快读镜像存储（默认 globalThis.localStorage，传 null 禁用镜像直走 IndexedDB）。 */
  readonly lastViewStorage?: FastLastViewStorageLike | null;
  /** 可选时钟注入（供测试验证 7 天 TTL 过期回退）。 */
  readonly now?: () => number;
}

function readCurrentHashThreadId(): string | null {
  if (typeof location === "undefined") return null;
  const raw = new URLSearchParams(location.hash.slice(1)).get("thread");
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export async function restoreWorkspaceLastSession(params: RestoreWorkspaceLastSessionParams): Promise<string | null> {
  const normalized = typeof params.scope === "string" && params.scope.trim() ? params.scope.trim() : null;
  if (!normalized || !params.isCurrent() || readCurrentHashThreadId()) return null;
  const activeCache = (params.hostReadCache ?? protocolReadCache) as {
    readonly activate?: (targetScope: string) => Promise<unknown>;
    readonly get?: (targetScope: string, kind: string, id: string) => Promise<unknown> | unknown;
  };
  const startedAt = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
  const elapsedMs = () => {
    const now = typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
    return Math.max(0, Math.round(now - startedAt));
  };
  const emitRestoreDiag = (fields: Record<string, unknown>) => {
    const sink = params.recordDiagnostic ?? defaultRecordDiagnostic;
    try {
      sink("session.restore", { durationMs: elapsedMs(), ...fields });
    } catch {
      /* 诊断上报失败不得阻断会话恢复。 */
    }
  };
  const storageOptions = { storage: params.lastViewStorage, now: params.now };
  // 方案一：优先同步读取同 scope 的 localStorage ("view", "last") 镜像，在首个 await 之前（+0ms）即可完成判定并发起会话请求；
  // 镜像未命中（首次升级、过期、损坏或存储受限）时再回退 IndexedDB。
  const fastMirror = readFastLastView(normalized, storageOptions);
  type RestorableView = {
    readonly threadId?: unknown;
    readonly relatedView?: unknown;
    readonly ephemeral?: unknown;
  };
  let view: RestorableView | null = null;
  const fromFastMirror = fastMirror.hit;
  if (fastMirror.hit) {
    view = fastMirror.view;
  } else {
    if (typeof activeCache?.get !== "function") return null;
    const timeoutMs =
      typeof params.cacheTimeoutMs === "number" && Number.isFinite(params.cacheTimeoutMs) && params.cacheTimeoutMs > 0
        ? params.cacheTimeoutMs
        : RESTORE_LAST_SESSION_CACHE_TIMEOUT_MS;
    // 方案三：回退 IndexedDB 时仅读取 ("view", "last")，不再串行阻塞等待 get("thread", id)；
    // thread 展示元数据由 selectAndLoadThread 内部的 LP-0068 路径与网络请求并发预读。
    const loadTask = (async () => {
      if (typeof activeCache.activate === "function") {
        await activeCache.activate(normalized);
      }
      const loaded = (await activeCache.get!(normalized, "view", "last")) as RestorableView | null;
      return { ok: true as const, view: loaded };
    })().catch(() => ({ ok: false as const, view: null }));
    const saved = await optionalCachedRead(loadTask, timeoutMs);
    if (saved === null) {
      emitRestoreDiag({ phase: "failure", decision: "cancelled", reason: "timeout" });
      return null;
    }
    if (!saved.ok) {
      emitRestoreDiag({ phase: "failure", decision: "cancelled", reason: "native-failed" });
      return null;
    }
    view = saved.view;
  }
  const threadId = typeof view?.threadId === "string" && RESTORABLE_THREAD_ID_RE.test(view.threadId) ? view.threadId : null;
  if (!threadId) {
    if (!fromFastMirror && view && typeof view === "object" && params.isCurrent()) {
      writeFastLastView(normalized, view, storageOptions);
    }
    emitRestoreDiag({ phase: "complete", decision: "cancelled", reason: "success" });
    return null;
  }
  if (!params.isCurrent() || readCurrentHashThreadId() || threadDeleted(threadId)) {
    emitRestoreDiag({ phase: "complete", decision: "cancelled", reason: "cancelled", threadId });
    return null;
  }
  const id = threadId;
  if (!persistentThreadDisplayAllowed(id, view)) {
    if (fromFastMirror) writeFastLastView(normalized, { threadId: null }, storageOptions);
    discardPersistentThreadDisplay(id);
    emitRestoreDiag({ phase: "complete", decision: "cancelled", reason: "cancelled", threadId: id });
    return null;
  }
  if (!fromFastMirror) {
    // 首次升级或镜像缺失经 IndexedDB 恢复命中后顺手回填镜像，确保后续冷启动直接走同步快读路径。
    writeFastLastView(normalized, view, storageOptions);
  }
  const restoredRelatedView = normalizeRelatedView(view?.relatedView, id);
  if (typeof history !== "undefined" && typeof location !== "undefined") {
    const nextState: Record<string, unknown> = { ...(history.state && typeof history.state === "object" ? (history.state as Record<string, unknown>) : {}) };
    if (restoredRelatedView) nextState[relatedHistoryKey] = restoredRelatedView;
    else delete nextState[relatedHistoryKey];
    history.replaceState(nextState, "", `${location.pathname}${location.search}#thread=${encodeURIComponent(id)}`);
  }
  if (restoredRelatedView) setRelatedSessionView(restoredRelatedView);
  // 标记本次会话由持久化 ("view", "last") 恢复，避免 React 初渲染尚未还原滚动位置时被 useThreadHashHistorySync 用 scrollTop=0 抢先覆写。
  markRestoredReadingPositionThread(id);
  emitRestoreDiag({ phase: "complete", decision: "applied", reason: "success", threadId: id });
  params.onThreadResolved?.(id);
  try {
    await params.selectThread(id, { replaceHistory: true });
  } catch (error) {
    markRestoredReadingPositionThread(null);
    throw error;
  }
  return id;
}

function serializeEnabledInstanceKey(ids: readonly string[] | undefined): string {
  if (!ids) return "__unset__";
  return JSON.stringify([...ids].sort());
}

// 按 6072e9be6 恢复（LP-0057 / LP-0060）：旧位置 assets/harness/features/conversation/pending-store.js:14-55 & features/session/login.js；
// 生产启动恢复链同时执行 restoreStoredPending 与 receiptStore.hydratePersistedPending，并将同授权域待确认回执同步装入 receipt-registry，
// 使冷重载后 approvalController.getQueuedEditRecoveryState 立即拿到 editQueued 记录并渲染「核对编辑状态」恢复横幅。
export function restoreWorkspacePendingReceipts(params: {
  readonly scope: string;
  readonly deviceId?: string | null;
  readonly mainThreadId?: string | null;
  readonly receiptStore?: ReceiptStoreHook;
  readonly onQueueEditChanged?: () => void;
}): number {
  const store = params.receiptStore ?? workspaceStores.receipt;
  const targetScope = params.scope.trim() || "local";
  restoreStoredPending();
  const hydratedCount = store.getState().hydratePersistedPending(targetScope, { mainThreadId: params.mainThreadId ?? null });
  const state = store.getState();
  const candidates = state.listPendingEntries().map(item => item.entry);
  let syncedCount = 0;
  for (const entry of candidates) {
    const id = (entry.receiptId || entry.clientMessageId || "").trim();
    if (!id || !entry.action) continue;
    const entryScope = (entry.operationScope || entry.scope || "").trim();
    if (entryScope && entryScope !== targetScope && entryScope !== "default") continue;
    if (!receiptById(id)) {
      installReceipt({
        id,
        action: entry.action,
        deviceId: entry.deviceId || params.deviceId || session?.device?.id || "",
        operationScope: entryScope || targetScope,
        receiptState: entry.state === "sending" ? "unknown" : entry.state,
        ...(entry.receiptMissing ? { receiptMissing: true } : {}),
        ...(entry.invalid ? { invalid: true } : {}),
        ...(entry.recoveryRef ? { recoveryRef: entry.recoveryRef } : {}),
        ...(entry.draft ? { draft: entry.draft } : {}),
        time: entry.createdAt,
        payload: {
          ...(entry.threadId ? { threadId: entry.threadId } : {}),
          ...(entry.editId ? { editId: entry.editId } : {}),
          ...(entry.messageId ? { messageId: entry.messageId } : {}),
          ...(entry.turnId ? { turnId: entry.turnId } : {}),
          ...(entry.projectId ? { projectId: entry.projectId } : {}),
          ...(entry.instanceId ? { instanceId: entry.instanceId } : {}),
          ...(entry.backend ? { backend: entry.backend } : {}),
          ...(entry.clientMessageId ? { clientUserMessageId: entry.clientMessageId } : {}),
          ...(entry.draft?.text ? { prompt: entry.draft.text } : {}),
        },
      });
      syncedCount += 1;
    }
  }
  if (hydratedCount > 0 || syncedCount > 0) {
    params.onQueueEditChanged?.();
  }
  return Math.max(hydratedCount, syncedCount);
}

// 按 6072e9be6 恢复（LP-0096）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3808-3842；
// 只要 /api/session 探测已应用（refresh=true），即使 WS 仍在连接中（readyState=0）或原生未就绪，也不得额外封锁会话与历史补读。
export function shouldRunWorkspaceRecovery(params: {
  readonly authenticated: boolean;
  readonly pageLeaving: boolean;
  readonly documentHidden: boolean;
  readonly streamReadyState: number | null | undefined;
  readonly refresh: boolean;
}): boolean {
  if (!params.authenticated || params.pageLeaving || params.documentHidden) return false;
  if (params.refresh) return true;
  const openState = typeof EventSource !== "undefined" ? EventSource.OPEN : 1;
  return params.streamReadyState === openState;
}

export interface WorkspaceThreadDeletionConflictDeps {
  readonly sidebarStore?: SidebarStoreHook;
  readonly sessionStore?: typeof workspaceStores.session;
  readonly threadLiveStore?: ThreadLiveStoreHook;
  readonly receiptStore?: ReceiptStoreHook;
}

// 按 6072e9be6 恢复（LP-0838）：旧位置 assets/harness/features/sidebar/thread-deletion.js:167-183,196,216
// 生产运行时显式注入侧栏删除并发冲突检查：仅拦截目标会话自身 busy/stopping、侧栏写忙、待确认回执、压缩锁、
// 排队取回在途、队列动作忙、审批/提问提交中与协议层 threadDeletionConflict，绝不因另一会话运行误阻空闲会话。
export function hasWorkspaceThreadDeletionConflict(threadId: string, deps: WorkspaceThreadDeletionConflictDeps = {}): boolean {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) return false;
  const sbState = (deps.sidebarStore ?? workspaceStores.sidebar).getState();
  const sessionState = (deps.sessionStore ?? workspaceStores.session).getState();
  const liveSlice = (deps.threadLiveStore ?? workspaceStores.threadLive).getState().byThreadId[id];
  const receiptState = (deps.receiptStore ?? workspaceStores.receipt).getState();
  const receiptOwners = Object.values(receiptState.owners);
  const sideOwner = receiptState.owners[sideReceiptOwnerKey(id)];
  const selectedIsTarget = sessionState.selectedThreadId === id;
  // UI-026：按目标键隔离读取主面板忙态/停止态，避免其他会话在途令牌或跨会话遗留活动态误阻空闲会话删除。
  const threadTargetKey = buildReceiptTargetKey({ threadId: id });
  const hasTargetTokens = (receiptState.targetActivities[`${MAIN_RECEIPT_OWNER_KEY}::${threadTargetKey}`]?.length ?? 0) > 0;
  const mainTargetActivity =
    selectedIsTarget || hasTargetTokens ? receiptState.getActivityForTarget(MAIN_RECEIPT_OWNER_KEY, threadTargetKey) : IDLE_RECEIPT_ACTIVITY;
  const storeBusyOrStopping =
    (selectedIsTarget && isThreadSliceActive(liveSlice)) ||
    mainTargetActivity.busy === true ||
    mainTargetActivity.stopping === true ||
    sideOwner?.activities.busy === true ||
    sideOwner?.activities.stopping === true;
  const storeSidebarBusy = Boolean(sbState.priorityClearingScope) || Boolean(sidebarBusy);
  const storePendingReceipt = receiptState.listPendingEntries().some(item => item.entry.threadId === id);
  const storeCompactionLocked = Boolean((liveSlice?.compaction?.state && liveSlice.compaction.state !== "idle") || liveSlice?.compaction?.active === true);
  const storeApprovalOrQuestionInFlight = receiptOwners.some(
    owner =>
      owner?.approvals.some(item => item.threadId === id && (item.status === "submitting" || item.status === "confirming")) ||
      owner?.questions.some(item => item.threadId === id && (item.status === "submitting" || item.status === "confirming")),
  );
  const protocolConflict = session?.device?.id
    ? Boolean(threadDeletionConflict(id))
    : (readMainSessionState().selectedId === id && (Boolean(getBusy()) || Boolean(getStopping()))) ||
      queuedEdits.get(id)?.state === "starting" ||
      [...queuedActionBusy].some((key: unknown) => typeof key === "string" && key.startsWith(`${id}:`));
  return Boolean(
    storeBusyOrStopping || storeSidebarBusy || storePendingReceipt || storeCompactionLocked || storeApprovalOrQuestionInFlight || protocolConflict,
  );
}

export interface RunWorkspaceNativeProjectBridgeParams {
  readonly auth: NativeProjectBridgeAuthLike;
  readonly sidebar: NativeProjectBridgeSidebarLike;
  readonly isSessionWindow: boolean;
  readonly onReady: (projectId: string) => void | Promise<void>;
  readonly getSelectionVersion?: () => number;
  readonly showConversationPage?: () => boolean | Promise<boolean | undefined | void> | undefined | void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}

// 按 6072e9be6 恢复（LP-0042）：旧位置 scripts/harness-ui-state/11-compaction-fork-scheduled.case.mjs:1137-1174 & features/session/native-projects.js:39-46
// 必须等待 UI 真正完成切会话页、保留草稿并打开目标项目新建后，才 resolve 让 consumeNativeProjectBridge 确认消费原生请求。
export function createNativeProjectReadyHandler(params: {
  readonly openNativeProject?: ((projectId: string) => Promise<void> | void) | null;
  readonly onFallbackQueue?: (projectId: string) => Promise<void> | void;
}): (projectId: string) => Promise<void> {
  return async (projectId: string) => {
    if (typeof params.openNativeProject === "function") {
      await params.openNativeProject(projectId);
      return;
    }
    if (typeof params.onFallbackQueue === "function") {
      await params.onFallbackQueue(projectId);
    }
  };
}

// 单源解析独立会话窗口状态（LP-0015）：远程会话强制退出独立窗口；桌面端以 dataset.sessionWindow（无 DOM 测试环境回退 host 标志）为准。
export function resolveWorkspaceIsSessionWindow(sessionTransport: unknown, hostIsSessionWindow?: boolean): boolean {
  if (sessionTransport === "remote") return false;
  const hasDatasetFlag = typeof document !== "undefined" && document.documentElement?.dataset?.sessionWindow === "true";
  if (sessionTransport === "desktop") return typeof document !== "undefined" ? hasDatasetFlag : hostIsSessionWindow === true;
  return hostIsSessionWindow === true || hasDatasetFlag;
}

// 按 6072e9be6 恢复（LP-0675）：旧位置 assets/harness/features/session/native-projects.js:10-56
// 统一封装授权就绪与 elves:project-added/focus 两条原生“添加文件夹”消费入口：
// 透传 selectionVersion 与 showConversationPage，仅在当前授权未变更且非只读时通过 showNotice 报告校验或列表缺失错误。
export async function runWorkspaceNativeProjectBridge(params: RunWorkspaceNativeProjectBridgeParams): Promise<void> {
  const initial = params.auth.getState();
  const initialScope = initial.authScope ?? "";
  const initialEpoch = initial.authEpoch;
  const isCurrentAuth = () => {
    const st = params.auth.getState();
    return Boolean(st.authenticated && !st.readOnly && (st.authScope ?? "") === initialScope && st.authEpoch === initialEpoch);
  };
  try {
    await consumeNativeProjectBridge(params.auth, params.sidebar, params.isSessionWindow, params.onReady, {
      getSelectionVersion: params.getSelectionVersion ?? (() => Number(readMainSessionState().selectionVersion ?? 0)),
      showConversationPage: params.showConversationPage,
    });
  } catch (error) {
    if (isCurrentAuth()) {
      params.showNotice(formatWindowBridgeError(error, "无法打开所选文件夹"), true);
    }
  }
}

type MaybePromise<T> = Promise<T> | T;
export type NativeProjectNavigationPayload = { readonly projectId: string; readonly requestId: string };
export type DesktopUnreadBadgeBridge = { readonly setCount?: (count: number) => void };
export type WorkspaceInputGuardOptions = {
  readonly onEscapeFallback?: (event: KeyboardEvent) => boolean | void;
  readonly onNativeBackFallback?: (event: Event) => boolean | void;
  readonly onVisibilityChange?: (hidden: boolean) => void;
};
export interface DesktopPreviewTarget {
  readonly kind: "file" | "change";
  readonly path: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly line?: number;
  readonly section?: "staged" | "unstaged" | "untracked";
  readonly repository?: string;
}
export type DesktopClientBridge = {
  readonly open?: (threadId: string) => MaybePromise<unknown>;
  readonly openPreview?: (preview: DesktopPreviewTarget) => MaybePromise<unknown>;
  readonly openExternal?: (url: string) => MaybePromise<unknown>;
  readonly addProject?: () => MaybePromise<unknown>;
  readonly recoverAuthentication?: () => MaybePromise<unknown>;
  readonly projectNavigation?: (acknowledge?: string) => MaybePromise<NativeProjectNavigationPayload | null>;
  readonly getUpdateState?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly triggerUpdateAction?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly checkForUpdate?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly getSystemTheme?: () => "light" | "dark" | null;
};
export type DesktopUpdateBridge = {
  readonly getState?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly getUpdateState?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly triggerAction?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly triggerUpdateAction?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly subscribe?: (listener: (snapshot: DesktopUpdateSnapshot) => void) => () => void;
};
export interface HostPlatformDeps {
  readonly isDesktopClient?: () => boolean;
  readonly isAndroidContainer?: () => boolean;
  readonly postPlatformMessage?: (type: string) => boolean | void;
  readonly openExternalUrl?: (url: string) => void;
  readonly wslIcon?: string | null;
  readonly subscribeAndroidAmbientLight?: SettingsRuntimeBridge["appearance"]["subscribeAndroidAmbientLight"];
  readonly androidNotifications?: Partial<SettingsRuntimeBridge["platform"]["androidNotifications"]>;
  readonly androidDiagnostics?: Partial<SettingsRuntimeBridge["platform"]["androidDiagnostics"]>;
}
/** 宿主底层服务注入契约（供 assets/harness/app.js 注入 channels/events-client/platform/pwa/appearance/sharedSettings；未注入时自动回退 fetch）。 */
export interface WorkspaceHostDeps {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly hostApi?: HostApiFn;
  readonly readOverWs?: HostWsReadFn | null;
  readonly scheduleRequest?: HostScheduleRequestFn | null;
  readonly activateRemoteChannels?: (deviceId: string) => void;
  readonly clearRemoteChannels?: () => void;
  readonly subscribeEvents?: (listener: RuntimeEventListener, bindStream: typeof setStream) => () => void;
  readonly hostStreamPacer?: HostStreamPacerAdapter | null;
  readonly platform?: HostPlatformDeps;
  readonly pwa?: Partial<Pick<SettingsRuntimeBridge["platform"], "pwaState" | "subscribePwaState" | "retryPwaCache">>;
  readonly appearance?: Partial<SettingsRuntimeBridge["appearance"]>;
  readonly sharedSettings?: Partial<SettingsRuntimeBridge["sharedSettings"]>;
  readonly readCache?: SettingsRuntimeBridge["readCache"];
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly osPlatform?: ShellOsPlatform;
  readonly isSessionWindow?: boolean;
  readonly initialThreadId?: string | null;
  readonly allowNonDesktopPreview?: boolean;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

const NON_TEXT_INPUTS = new Set("button submit reset checkbox radio range color file hidden image".split(" "));
const NAV_ARROW_KEYS = new Set("ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown".split(" "));
const PREVIEW_APPEARANCE_KEY = "elves-preview-appearance";
// 完整同步主窗外观颜色、强调色派生色、按钮色、Toast 语义色、控件字号及字体变量，确保独立文件预览窗实时联动。
const PREVIEW_SYNC_TOKENS =
  "bg text text-secondary accent on-accent accent-text accent-text-hover accent-solid accent-solid-hover accent-solid-active accent-soft accent-soft-hover accent-soft-active accent-indicator focus-ring selection-bg selection-text primary-bg primary-text primary-hover primary-active button-bg button-text button-hover button-active button-outline button-card-bg button-card-text button-card-hover button-card-active button-card-outline button-side-bg button-side-text button-side-hover button-side-active button-side-outline notice-bg notice-text notice-border notice-accent notice-error-bg notice-error-text notice-error-border user-message-bg user-message-text appearance-card-bg appearance-card-translucent side-tint muted side code hover line line-heavy line-light composer-bg composer-hover control-bg control-hover menu-divider tooltip-bg tooltip-text info warning warning-text danger danger-text green green-text skill skill-text skill-mention-text file-mention-text font-size control-font-size-lg control-font-size-md control-font-size-sm menu-font-size menu-description-font-size menu-search-font-size code-font-size file-reading-font-size ui-font-family code-font-family ui-font-weight code-font-weight".split(
    " ",
  );

const swallow = (p: Promise<unknown> | undefined) => void p?.catch(() => {});
const safeRun = (fn: () => unknown) => {
  try {
    fn();
  } catch {}
};
const getSession = () => workspaceStores.session.getState();

function isTextEditableTarget(target: EventTarget | null): boolean {
  const el = target && typeof target === "object" ? (target as Partial<HTMLElement & HTMLInputElement>) : null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || (tag === "INPUT" && !NON_TEXT_INPUTS.has(String(el.type || "text").toLowerCase()))) return !el.readOnly && !el.disabled;
  return Boolean(el.closest?.('[contenteditable="true"],[contenteditable=""],.prompt-editor'));
}

/** 仅把导航键盘事件切入 keyboard 模态（对齐 UI-003 规范）。 */
export function isKeyboardNavigationKey(event: KeyboardEvent | null | undefined): boolean {
  if (!event || event.isComposing) return false;
  if (event.key === "Tab" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) return true;
  const cls = (event.target as HTMLElement | null)?.classList;
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowDown" && cls?.contains?.("ui-datetime-input")) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && cls?.contains?.("menu-search")) return true;
  return NAV_ARROW_KEYS.has(event.key) && !isTextEditableTarget(event.target);
}

/** 用户要求禁用普通 F5 及非纯 Ctrl+F5 刷新，仅放行纯 Ctrl+F5 强制刷新（须与 desktop.rs WebView2 加速键层保持一致）。 */
export function isBlockedF5Shortcut(event: KeyboardEvent | null | undefined): boolean {
  if (!event || (event.key !== "F5" && event.code !== "F5" && event.keyCode !== 116)) return false;
  return !(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey);
}

/** 安装全局 F5 拦截、:root[data-input-modality] 同步、捕获阶段 Esc 与 elves-native-back 浮层栈顶仲裁。 */
export function installWorkspaceInputGuards(options: WorkspaceInputGuardOptions = {}): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const ac = new AbortController();
  const { signal } = ac;
  const setModality = (modality: "pointer" | "keyboard") => {
    const ds = document.documentElement?.dataset;
    if (!ds || ds.inputModality === modality) return;
    ds.inputModality = modality;
    workspaceStores.theme.getState().syncFromDom();
  };
  const syncHidden = (force: boolean | null = null) => {
    const hidden = force ?? document.hidden === true;
    if (document.documentElement?.dataset) document.documentElement.dataset.pageHidden = hidden ? "true" : "false";
    options.onVisibilityChange?.(hidden);
  };
  const halt = (e: Event, immediate = false) => {
    e.preventDefault();
    e.stopPropagation();
    if (immediate) e.stopImmediatePropagation();
  };
  setModality("pointer");
  syncHidden();

  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (isBlockedF5Shortcut(event)) return halt(event, true);
    if (event.isComposing) return;
    if (isKeyboardNavigationKey(event)) setModality("keyboard");
    if (event.key !== "Escape") return;
    // 委托原样迁移真源 `protocol/global-input.ts::arbitrateCaptureEscape` 完成捕获阶段顶层弹层仲裁。
    arbitrateCaptureEscape(event, {
      closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
    });
  };
  const onKeyDownBubble = (event: KeyboardEvent) => {
    if (event.isComposing || event.key !== "Escape") return;
    // 委托原样迁移真源 `protocol/global-input.ts::arbitrateBubbleEscape` 执行 6072e9be6 单一 Esc 优先级与右侧面板保护。
    const handled = arbitrateBubbleEscape(event, {
      closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
      onError: message => showToast(message, { variant: "error" }),
    });
    if (!handled && options.onEscapeFallback?.(event) === true) halt(event);
  };
  const onBack = (event: Event) => {
    if (event.defaultPrevented) return;
    // 委托原样迁移真源 `protocol/global-input.ts::arbitrateNativeBack` 执行 Android 返回键分层仲裁与子智能体挂起底衬放行。
    const handled = arbitrateNativeBack(event, {
      closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
      onError: message => showToast(message, { variant: "error" }),
    });
    if (handled) return;
    const dlg = document.querySelector<HTMLDialogElement>("dialog[open]");
    if (dlg?.close) {
      event.preventDefault();
      dlg.close("cancel");
    } else if (options.onNativeBackFallback?.(event) === true) event.preventDefault();
  };
  window.addEventListener(
    "pointerdown",
    event => {
      setModality("pointer");
      syncFocusedPaneAndDismissOutsideOverlays(event);
    },
    { capture: true, signal },
  );
  window.addEventListener("keydown", onKeyDownCapture, { capture: true, signal });
  window.addEventListener("keydown", onKeyDownBubble, { signal });
  window.addEventListener("elves-native-back", onBack, { signal });
  document.addEventListener("visibilitychange", () => syncHidden(), { signal });
  window.addEventListener("pagehide", () => syncHidden(true), { signal });
  window.addEventListener("pageshow", () => syncHidden(false), { signal });
  return () => ac.abort();
}

const readGlobal = <T>(key: string): T | null => {
  const val = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>)[key] : undefined;
  return val && typeof val === "object" ? (val as T) : null;
};
export const readDesktopClientBridge = (): DesktopClientBridge | null => readGlobal<DesktopClientBridge>("__ELVES_CLIENT__");
export function readDesktopUpdateBridge(): DesktopUpdateBridge | null {
  const d = readGlobal<DesktopUpdateBridge>("__ELVES_DESKTOP_UPDATE__");
  const c = d ? null : readDesktopClientBridge();
  const getState = d?.getState ?? d?.getUpdateState ?? c?.getUpdateState;
  const triggerAction = d?.triggerAction ?? d?.triggerUpdateAction ?? c?.triggerUpdateAction;
  if (typeof getState !== "function" && typeof triggerAction !== "function") return null;
  return { getState: () => getState?.() ?? null, triggerAction: () => triggerAction?.() ?? null, subscribe: d?.subscribe };
}
export const isNativeAndroidContainer = (hostDeps?: WorkspaceHostDeps): boolean =>
  typeof hostDeps?.platform?.isAndroidContainer === "function"
    ? hostDeps.platform.isAndroidContainer()
    : typeof readGlobal<{ readonly postMessage?: unknown }>("ElvesAndroid")?.postMessage === "function";
export function isNativeDesktopClient(hostDeps?: WorkspaceHostDeps): boolean {
  if (isNativeAndroidContainer(hostDeps)) return false;
  if (typeof hostDeps?.platform?.isDesktopClient === "function") return hostDeps.platform.isDesktopClient();
  const c = readDesktopClientBridge();
  return typeof c?.open === "function" || typeof c?.openPreview === "function";
}
export function detectShellPlatform(hostDeps?: WorkspaceHostDeps): ShellPlatform {
  if (isNativeAndroidContainer(hostDeps)) return "android";
  if (isNativeDesktopClient(hostDeps)) return "desktop";
  if (typeof window === "undefined") return "web";
  const isPwa = window.matchMedia?.("(display-mode: standalone)")?.matches || (window.navigator as Navigator & { readonly standalone?: boolean }).standalone;
  return isPwa ? "pwa" : "web";
}
export function detectOsPlatform(hostDeps?: WorkspaceHostDeps): ShellOsPlatform {
  if (hostDeps?.osPlatform) return hostDeps.osPlatform;
  if (isNativeAndroidContainer(hostDeps)) return "android";
  const raw = typeof navigator !== "undefined" ? `${navigator.platform || ""} ${navigator.userAgent || ""}` : "";
  if (/Mac/i.test(raw)) return "macos";
  if (/Win/i.test(raw)) return "windows";
  if (/Android/i.test(raw)) return "android";
  return /iPhone|iPad|iPod/i.test(raw) ? "ios" : /Linux/i.test(raw) ? "linux" : "unknown";
}

let previewAppearanceObserver: MutationObserver | null = null;
let previewAppearanceObservedRoot: Element | null = null;

export function resetPreviewAppearanceObserverForTest(): void {
  previewAppearanceObserver?.disconnect();
  previewAppearanceObserver = null;
  previewAppearanceObservedRoot = null;
}

// 按 6072e9be6 恢复（LP-0836）：旧位置 assets/harness/workspace-preview.js:91-106
function publishPreviewAppearanceSnapshot(options: { readonly observe?: boolean } = {}): void {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return;
  const root = document.documentElement;
  if (!root) return;
  safeRun(() => {
    const style = getComputedStyle(root);
    const values = Object.fromEntries(PREVIEW_SYNC_TOKENS.map(t => [t, style.getPropertyValue(`--${t}`).trim()]));
    const snapshot = JSON.stringify({ theme: root.dataset.theme, values });
    if (localStorage.getItem(PREVIEW_APPEARANCE_KEY) !== snapshot) localStorage.setItem(PREVIEW_APPEARANCE_KEY, snapshot);
  });
  if (options.observe && typeof MutationObserver === "function") {
    if (previewAppearanceObserver && previewAppearanceObservedRoot === root) return;
    previewAppearanceObserver?.disconnect();
    // 只在首次打开文件窗口后同步已经计算好的主题变量；不复制配色公式，也不把大背景图或访问凭据写入此记录。（LP-0836 按 6072e9be6 恢复）
    previewAppearanceObserver = new MutationObserver(() => publishPreviewAppearanceSnapshot({ observe: false }));
    previewAppearanceObservedRoot = root;
    previewAppearanceObserver.observe(root, { attributes: true, attributeFilter: ["style", "data-theme"] });
  }
}

function formatWindowBridgeError(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : ((error as { readonly message?: unknown } | null)?.message ?? error);
  const message = typeof raw === "string" ? raw.trim() : raw != null ? String(raw).trim() : "";
  return message || fallback;
}

// 按 6072e9be6 恢复（LP-0731）：旧位置 assets/harness/features/sidebar/actions.js:596-607
export async function openWorkspaceThreadWindow(
  threadId: unknown,
  options: {
    readonly isDesktopClient: boolean;
    readonly client?: DesktopClientBridge | null;
    readonly onNotice?: (message: string, isError?: boolean) => void;
  },
): Promise<boolean> {
  const open = options.isDesktopClient ? (options.client ?? readDesktopClientBridge())?.open : undefined;
  if (typeof open !== "function" || !validRelatedThreadId(threadId)) return false;
  try {
    await open(String(threadId));
    return true;
  } catch (error) {
    options.onNotice?.(formatWindowBridgeError(error, "无法打开独立窗口"), true);
    return false;
  }
}

const PREVIEW_THREAD_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const PREVIEW_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const PREVIEW_REPO_INVALID_RE = /[\\:\u0000-\u001f\u007f]/u;
const PREVIEW_CHANGE_SECTIONS = new Set(["staged", "unstaged", "untracked"]);
const PREVIEW_REPO_FORBIDDEN_PARTS = new Set([".", "..", ".git"]);

function normalizeWorkspacePreviewTarget(value: unknown): DesktopPreviewTarget | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const kind = rec.kind;
  const path = rec.path;
  if ((kind !== "file" && kind !== "change") || typeof path !== "string" || !path || path.length > 32768 || PREVIEW_CONTROL_CHAR_RE.test(path)) {
    return null;
  }
  const hasValidThread = typeof rec.threadId === "string" && PREVIEW_THREAD_ID_RE.test(rec.threadId);
  const hasValidProject =
    typeof rec.projectId === "string" && rec.projectId.length > 0 && rec.projectId.length <= 4096 && !PREVIEW_CONTROL_CHAR_RE.test(rec.projectId);
  if (hasValidThread === hasValidProject || (rec.threadId != null && !hasValidThread) || (rec.projectId != null && !hasValidProject)) {
    return null;
  }
  let line: number | undefined;
  if (rec.line != null) {
    if (typeof rec.line !== "number" || !Number.isSafeInteger(rec.line) || rec.line < 1 || rec.line > 4294967295) return null;
    line = rec.line;
  }
  const baseTarget: DesktopPreviewTarget = {
    kind,
    path,
    ...(hasValidThread ? { threadId: rec.threadId as string } : { projectId: rec.projectId as string }),
    ...(line !== undefined ? { line } : {}),
  };
  if (kind === "change") {
    const section = rec.section;
    const repository = rec.repository ?? "";
    if (
      typeof section !== "string" ||
      !PREVIEW_CHANGE_SECTIONS.has(section) ||
      typeof repository !== "string" ||
      repository.length > 16384 ||
      PREVIEW_REPO_INVALID_RE.test(repository) ||
      (repository !== "" && repository.split("/").some(part => !part || PREVIEW_REPO_FORBIDDEN_PARTS.has(part.toLowerCase())))
    ) {
      return null;
    }
    return { ...baseTarget, section: section as "staged" | "unstaged" | "untracked", repository };
  }
  if (rec.section != null || rec.repository != null) return null;
  return baseTarget;
}

// 按 6072e9be6 恢复（LP-0836）：旧位置 assets/harness/workspace-preview.js:108-119
export async function openWorkspacePreviewWindow(
  value: unknown,
  options: {
    readonly isDesktopClient: boolean;
    readonly client?: DesktopClientBridge | null;
    readonly onNotice?: (message: string, isError?: boolean) => void;
  },
): Promise<boolean> {
  const openPreview = options.isDesktopClient ? (options.client ?? readDesktopClientBridge())?.openPreview : undefined;
  if (typeof openPreview !== "function") return false;
  try {
    const target = normalizeWorkspacePreviewTarget(value);
    if (!target) throw new Error("文件预览目标无效。");
    publishPreviewAppearanceSnapshot({ observe: true });
    await openPreview(target);
    return true;
  } catch (error) {
    options.onNotice?.(formatWindowBridgeError(error, "无法打开文件预览窗口。"), true);
    return false;
  }
}

// 按 6072e9be6 恢复（LP-0735）：旧位置 assets/harness/features/sidebar/list.js:92-104
// 透传 creating（新建态）、active（真实执行态）与 busy（切会话 selectionController 或在途详情读取），防误触发 reconcile 重载。
export function resolveActiveThreadReconcileState(input: {
  readonly selectedId: string | null;
  readonly slice: ThreadLiveSlice | undefined;
  readonly creating?: boolean;
  readonly selectionInFlight?: boolean;
  readonly conversationInFlightRead?: boolean;
  readonly mainPaneInFlightRead?: boolean;
}): ActiveThreadReconcileContext | null {
  const selectedId = typeof input.selectedId === "string" && input.selectedId.trim() ? input.selectedId.trim() : null;
  const creating = input.creating === true;
  const busy = Boolean(input.selectionInFlight || input.conversationInFlightRead || input.mainPaneInFlightRead);
  if (!selectedId) {
    return creating ? { selectedId: null, thread: null, creating: true, active: false, busy } : null;
  }
  return {
    selectedId,
    thread: input.slice?.thread ?? null,
    creating,
    active: isThreadSliceActive(input.slice),
    busy,
  };
}

function postAndroidEvent(type: string, hostDeps?: WorkspaceHostDeps): void {
  if (typeof hostDeps?.platform?.postPlatformMessage === "function") return void hostDeps.platform.postPlatformMessage(type);
  safeRun(() => readGlobal<{ readonly postMessage?: (msg: string) => unknown }>("ElvesAndroid")?.postMessage?.(JSON.stringify({ type })));
}

export type CatalogInstanceRecord = Pick<
  ReturnType<typeof normalizeEnvironmentInstances>[number],
  "id" | "backend" | "label" | "ready" | "installed" | "legacyDefault" | "distribution" | "connectionMode"
>;

// 冷启动或共享设置尚未就绪（ready=false）时，不将全部实例误判为 enabled=false，而是按默认显示偏好投影：
// 已安装的 legacyDefault Codex 保持启用（避免侧栏误显「没有符合实例筛选的会话」），检测到的 AGY / Claude 仍保持关闭直到显式启用。
export function projectCatalogInstances(
  catalog: readonly CatalogInstanceRecord[],
  settingsSnapshot: { readonly ready: boolean; readonly settings: unknown },
): WorkspaceInstanceSummary[] {
  const prefs = settingsSnapshot.ready ? extractInstanceDisplayPreferences(settingsSnapshot.settings) : null;
  return catalog.map(({ id, backend, label, ready, installed, legacyDefault, distribution, connectionMode }) => ({
    id,
    backend,
    label,
    connected: ready,
    wslDistribution: distribution,
    connectionMode,
    enabled: computeInstanceDisplayed({ id, backend, installed, legacyDefault }, prefs),
  }));
}

const INSTANCE_CATALOG_RETRY_DELAYS_MS = [1_500, 3_500] as const;

export function createInstanceCatalog(
  transport: RuntimeTransport,
  settings: SharedSettingsController,
  sidebar: SidebarController,
  options: {
    readonly setTimer?: (callback: () => void, ms: number) => unknown;
    readonly clearTimer?: (timerId: unknown) => void;
    readonly retryDelaysMs?: readonly number[];
    readonly onInstancesSynced?: (instances: readonly WorkspaceInstanceSummary[], loaded: boolean) => void;
    readonly onInitialAttemptSettled?: () => void;
  } = {},
) {
  let generation = 0;
  let loaded = false;
  let initialSettled = false;
  let retryAttempt = 0;
  const markInitialSettled = () => {
    if (initialSettled) return;
    initialSettled = true;
    options.onInitialAttemptSettled?.();
  };
  let retryTimer: unknown = null;
  let inFlight: { readonly epoch: number | undefined; readonly promise: Promise<readonly WorkspaceInstanceSummary[]> } | null = null;
  let catalog: ReturnType<typeof normalizeEnvironmentInstances> = [];
  const retryDelays = options.retryDelaysMs ?? INSTANCE_CATALOG_RETRY_DELAYS_MS;
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const clearTimer = options.clearTimer ?? ((timerId: unknown) => clearTimeout(timerId as ReturnType<typeof setTimeout>));
  const clearRetryTimer = () => {
    if (retryTimer != null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  };
  const syncInstances = (instances: readonly WorkspaceInstanceSummary[], nextLoaded: boolean) => {
    if (options.onInstancesSynced) options.onInstancesSynced(instances, nextLoaded);
    else workspaceStores.syncFromCoreState({ instances, instancesLoaded: nextLoaded });
  };
  // 目录只描述检测结果；主会话和侧栏按设置页的同一份显示偏好选实例，不能自动开启检测到的 AGY。
  const project = () => projectCatalogInstances(catalog, settings.getSnapshot());
  const refresh = (force = false): Promise<readonly WorkspaceInstanceSummary[]> => {
    const epoch = transport.getAuthEpoch?.();
    // 合并冷启动/恢复期并发的非强制实例目录读取，避免在途期间因共享设置同步或重连恢复重复发出 /api/settings/environments。
    if (!force && inFlight && inFlight.epoch === epoch) {
      return inFlight.promise;
    }
    clearRetryTimer();
    const request = ++generation;
    const tracked: { readonly epoch: number | undefined; promise?: Promise<readonly WorkspaceInstanceSummary[]> } = { epoch };
    const promise = (async () => {
      try {
        const result = await transport.request<{ instances: unknown[]; environments?: unknown[] }>("/api/settings/environments", {
          method: "POST",
          body: { force },
          resourcePriority: "background",
        });
        if (request !== generation || epoch !== transport.getAuthEpoch?.()) return getSession().instances;
        if (!Array.isArray(result?.instances)) throw new Error("服务未返回会话实例目录。");
        catalog = normalizeEnvironmentInstances(result.instances, result.environments).filter(item => item.installed);
        loaded = true;
        retryAttempt = 0;
        const instances = project();
        syncInstances(instances, true);
        markInitialSettled();
        return instances;
      } finally {
        if (inFlight === tracked) inFlight = null;
      }
    })();
    tracked.promise = promise;
    inFlight = tracked as { readonly epoch: number | undefined; readonly promise: Promise<readonly WorkspaceInstanceSummary[]> };
    return promise;
  };
  const refreshOnConnect = (params: {
    readonly sameIdentity: boolean;
    readonly initialEnabledKey: string;
    readonly onErrorNotice?: (message: string) => void;
  }): Promise<void> => {
    const expectedEpoch = transport.getAuthEpoch?.();
    const attemptGeneration = generation;
    return refresh(false)
      .then(() => {
        if (expectedEpoch !== transport.getAuthEpoch?.() || params.sameIdentity) return;
        if (serializeEnabledInstanceKey(transport.getEnabledInstanceIds?.()) !== params.initialEnabledKey) {
          swallow(sidebar.loadSidebar({ fresh: true }));
        }
      })
      .catch(error => {
        if (expectedEpoch !== transport.getAuthEpoch?.() || loaded || generation > attemptGeneration + 1) return;
        const delayMs = retryDelays[retryAttempt];
        if (delayMs !== undefined) {
          if (!isAbortError(error)) markInitialSettled();
          retryAttempt += 1;
          clearRetryTimer();
          retryTimer = setTimer(() => {
            retryTimer = null;
            if (expectedEpoch !== transport.getAuthEpoch?.() || loaded) return;
            void refreshOnConnect(params);
          }, delayMs);
          return;
        }
        markInitialSettled();
        // 中止型错误（如页面切后台、授权变更或传输重试）不向用户误报异常提示，交由后续重连恢复补读。
        if (!isAbortError(error)) {
          params.onErrorNotice?.(error instanceof Error ? error.message : "读取会话实例失败。");
        }
      });
  };
  const subscribe = () =>
    settings.subscribe(change => {
      if (change.instance && change.runtimeChanged === true) {
        swallow(refresh(true));
      } else if (change.instance && (!loaded || !change.instanceId || change.instanceId.startsWith("claude:"))) {
        swallow(refresh(false));
      }
      if (change.preferences && !loaded) {
        swallow(refresh(false));
        return;
      }
      if (!change.preferences || !catalog.length) return;
      const instances = project();
      const previous = getSession().instances;
      if (instances.length === previous.length && !instances.some((item, index) => item.enabled !== previous[index]?.enabled)) return;
      syncInstances(instances, true);
      swallow(sidebar.loadSidebar({ fresh: true }));
    });
  return {
    refresh,
    refreshOnConnect,
    subscribe,
    hasLoaded: () => loaded,
    reset: () => {
      clearRetryTimer();
      inFlight = null;
      generation++;
      loaded = false;
      retryAttempt = 0;
      catalog = [];
    },
  };
}

const hasBrowserDom = () => typeof window !== "undefined" && typeof document !== "undefined";

function createMessageEditRuntimeBridge(bundle: ReturnType<typeof createConversationRuntimeBundle>) {
  const handlers: {
    onMessageEditProgress: ((threadId: string, stage: string) => void) | null;
    onAgyOnboardingFailure: ((threadId: string, detail: AgyOnboardingFailureDetail) => boolean | void) | null;
    onAbortIdleMessageEdit: ((threadId: string, options: { readonly reason: string }) => unknown) | null;
    onCancelMessageEdit: ((threadId?: string) => void) | null;
    getActiveMessageEdit: (() => ActiveMessageEditSnapshot | null) | null;
  } = {
    onMessageEditProgress: null,
    onAgyOnboardingFailure: null,
    onAbortIdleMessageEdit: null,
    onCancelMessageEdit: null,
    getActiveMessageEdit: null,
  };
  const bridge = {
    setHandlers: (next: {
      readonly onMessageEditProgress?: ((threadId: string, stage: string) => void) | null;
      readonly onAgyOnboardingFailure?: ((threadId: string, detail: AgyOnboardingFailureDetail) => boolean | void) | null;
      readonly onAbortIdleMessageEdit?: ((threadId: string, options: { readonly reason: string }) => unknown) | null;
      readonly onCancelMessageEdit?: ((threadId?: string) => void) | null;
      readonly getActiveMessageEdit?: (() => ActiveMessageEditSnapshot | null) | null;
    }) => {
      if (next.onMessageEditProgress !== undefined) handlers.onMessageEditProgress = next.onMessageEditProgress;
      if (next.onAgyOnboardingFailure !== undefined) handlers.onAgyOnboardingFailure = next.onAgyOnboardingFailure;
      if (next.onAbortIdleMessageEdit !== undefined) handlers.onAbortIdleMessageEdit = next.onAbortIdleMessageEdit;
      if (next.onCancelMessageEdit !== undefined) handlers.onCancelMessageEdit = next.onCancelMessageEdit;
      if (next.getActiveMessageEdit !== undefined) handlers.getActiveMessageEdit = next.getActiveMessageEdit;
      bundle.conversation.setMessageEditHooks({
        getActiveMessageEdit: handlers.getActiveMessageEdit,
        onAbortIdleMessageEdit: handlers.onAbortIdleMessageEdit,
        onCancelMessageEdit: handlers.onCancelMessageEdit,
      });
      bundle.composer.setAgyOnboardingFailureHandler(handlers.onAgyOnboardingFailure);
    },
    getActiveMessageEdit: () => handlers.getActiveMessageEdit?.() ?? null,
    applyMessageEditProgress: (threadId: string, stage: string) => {
      handlers.onMessageEditProgress?.(threadId, stage);
    },
    applyAgyOnboardingFailure: (threadId: string, detail: Partial<AgyOnboardingFailureDetail> | null | undefined) => {
      const normalized: AgyOnboardingFailureDetail = {
        message: typeof detail?.message === "string" ? detail.message : "",
        onboardingCommand: typeof detail?.onboardingCommand === "string" ? detail.onboardingCommand : "",
        instanceLabel: typeof detail?.instanceLabel === "string" ? detail.instanceLabel : "",
      };
      return Boolean(handlers.onAgyOnboardingFailure?.(threadId, normalized));
    },
    abortIdleMessageEdit: (threadId: string, options: { readonly reason: string }) => handlers.onAbortIdleMessageEdit?.(threadId, options),
    cancelMessageEdit: (threadId?: string) => {
      handlers.onCancelMessageEdit?.(threadId);
    },
  };
  // 按 6072e9be6 恢复（LP-0001 / LP-0286 / LP-0626）：保留消息编辑恢复注册，其余协议层宿主回调由 registerProtocolConversationHostHooks 统一总装。
  const saveProtocolEditRecovery = async (record: {
    readonly payload?: { readonly threadId?: string; readonly prompt?: string; readonly quotes?: readonly unknown[] };
    readonly draft?: { readonly text?: string; readonly quotes?: readonly unknown[] };
    readonly reason?: string;
  }) => {
    const tid = typeof record?.payload?.threadId === "string" ? record.payload.threadId : "";
    if (!tid) return null;
    const text = typeof record?.draft?.text === "string" ? record.draft.text : typeof record?.payload?.prompt === "string" ? record.payload.prompt : "";
    const quotes = Array.isArray(record?.draft?.quotes) ? record.draft.quotes : Array.isArray(record?.payload?.quotes) ? record.payload.quotes : [];
    return bundle.composer.saveAbortedMessageEditRecovery({
      threadId: tid,
      text,
      originalText: "",
      quotes,
      originalQuotes: [],
      reason: record?.reason,
    });
  };
  registerMessageEditRecovery(saveProtocolEditRecovery);
  return bridge;
}

function registerProtocolConversationHostHooks(params: {
  readonly bundle: ReturnType<typeof createConversationRuntimeBundle>;
  readonly sidebar: SidebarController;
  readonly transport: RuntimeTransport;
  readonly messageEditBridge: ReturnType<typeof createMessageEditRuntimeBridge>;
  readonly getRecoveryScope: () => string | null;
  readonly setRecoveryScope: (scope: string | null) => void;
  readonly focusPromptEditor: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly confirmAction: (title: string, body: string, confirmLabel: string, danger: boolean, kind?: string) => Promise<boolean>;
  readonly notifyFailedRecoveries?: () => void;
  readonly onApplyWithdrawnDraft?: (threadId: string, draft: Readonly<Record<string, unknown>>, opts?: { readonly interactive?: boolean }) => void;
}) {
  const {
    bundle,
    sidebar,
    transport,
    messageEditBridge,
    getRecoveryScope,
    setRecoveryScope,
    focusPromptEditor,
    showNotice,
    confirmAction,
    notifyFailedRecoveries,
  } = params;
  // 按 6072e9be6 恢复（LP-0006）：在唯一总装位置登记事件流全部 4 个宿主回调。
  const eventsHooks = createWorkspaceConversationEventsHostHooks({
    refreshSkillCatalog: () => bundle.composer.clearCaches(),
    applyMessageEditProgress: (threadId, stage) => messageEditBridge.applyMessageEditProgress(threadId, stage),
    refreshConnectedSession,
    setConnection,
  });
  registerConversationEventsHostHooks({
    refreshSkillCatalog: eventsHooks.refreshSkillCatalog,
    applyMessageEditProgress: eventsHooks.applyMessageEditProgress,
    refreshConnectedSession: eventsHooks.refreshConnectedSession,
    setConnection: eventsHooks.setConnection,
  });

  // 按 6072e9be6 恢复（LP-0008）：登记 pending-store 全部 3 个宿主回调（恢复作用域 + 目标草稿校验与瘦身存储）。
  const pendingStoreHooks = createWorkspacePendingStoreHostHooks({ getRecoveryScope });
  registerPendingStoreHooks({
    getRecoveryScope: pendingStoreHooks.getRecoveryScope,
    goalComposerStorageRecord: pendingStoreHooks.goalComposerStorageRecord,
    validGoalComposerDraft: pendingStoreHooks.validGoalComposerDraft,
  });

  // 按 6072e9be6 恢复（LP-0009 / LP-0010 / LP-0293）：登记 pending 全部业务/草稿/编辑/分支/目标与队列宿主回调，
  // 其中 applyAcceptedMessageEdit 单源委托至 bundle.conversation.applyAcceptedMessageEdit。
  const pendingHooks = createWorkspacePendingHostHooks({
    auth: bundle.auth,
    conversation: bundle.conversation,
    composer: {
      saveDraft: bundle.composer.saveDraft,
      loadDraft: bundle.composer.loadDraft,
      deleteDraft: bundle.composer.deleteDraft,
      saveAbortedMessageEditRecovery: bundle.composer.saveAbortedMessageEditRecovery,
      cancelPromptOptimizationsForThread: bundle.composer.cancelPromptOptimizationsForThread,
      notifyFailedRecoveries,
    },
    approval: bundle.approval,
    sidebar,
    transport,
    messageEditBridge,
    stores: {
      threadLive: workspaceStores.threadLive,
      receipt: workspaceStores.receipt,
      streamPacer: workspaceStores.streamPacer,
    },
    getSelectedThreadId: () => getSession().selectedThreadId,
    // 按 6072e9be6 恢复（LP-0180）：补齐 selectionToken 校验与分支落地回焦编辑器，防止切换会话后误跳转。
    getSelectionToken: () => readMainSessionState().selectionToken || "",
    focusPromptEditor,
    showNotice,
    getRecoveryScope,
    setRecoveryScope,
  });
  // 按 6072e9be6 恢复（LP-0558）：异步分支回执经 createWorkspaceForkReceiptHandler 校验身份、防切走强跳（含 selectionToken）并在落地后回焦编辑器。
  const forkReceiptHandler = createWorkspaceForkReceiptHandler({
    validForkResult: pendingHooks.validForkResult,
    getDeviceId: () => bundle.auth.getState().deviceId || session?.device?.id || "",
    getScope: () => getRecoveryScope() || "",
    getSelectedThreadId: () => getSession().selectedThreadId || readMainSessionState().selectedId,
    getSelectionToken: () => readMainSessionState().selectionToken || "",
    loadSidebar: () => sidebar.loadSidebar({ fresh: true }),
    selectAndLoadThread: id => bundle.conversation.selectAndLoadThread(id),
    focusPromptEditor,
    showNotice,
  });
  // 按 6072e9be6 恢复（LP-0597 / LP-0600）：旧位置 assets/harness/features/goal/composer-submission.js:37-237 & goal/composer.js:102-118
  // 统一复用 protocol/conversation/pending.ts 单源 persistGoalComposerRecoveries（含 pending 重叠过滤与 goalImageIndex 去重），并启动恢复。
  restoreGoalComposerRecoveries();
  const persistGoalRecoveries = (required = false) =>
    persistGoalComposerRecoveries(required, {
      activePendingId: protocolPending?.id ?? null,
      onNotice: showNotice,
    });
  const goalSubmissionController = createGoalComposerSubmissionController({
    getDeviceId: () => bundle.auth.getState().deviceId || session?.device?.id || "",
    getScope: () => getRecoveryScope(),
    getSelectedThreadId: () => getSession().selectedThreadId || readMainSessionState().selectedId || null,
    isCreating: () => readMainSessionState().creating === true,
    // UI-026：按当前主面板会话或新建目标键读取忙态，避免其他会话后台写令牌或遗留活动态误阻当前目标人工核对解锁。
    isBusy: () => {
      const mainState = readMainSessionState();
      const selectedId = getSession().selectedThreadId || mainState.selectedId || "";
      const targetKey = buildReceiptTargetKey(
        selectedId
          ? { threadId: selectedId }
          : mainState.creating === true
            ? { creating: true, backend: creationBackend, instanceId: creationInstanceId, projectId: creationProject }
            : null,
      );
      const receiptState = workspaceStores.receipt.getState();
      return targetKey
        ? receiptState.getActivityForTarget(MAIN_RECEIPT_OWNER_KEY, targetKey).busy === true
        : receiptState.owners.main?.activities.busy === true;
    },
    isConnected: () => isTransportConnected(),
    goalComposerRecoveries,
    persistGoalComposerRecoveries: persistGoalRecoveries,
    savePending: (record, previous) => savePending(record, previous),
    installReceipt: record => installReceipt(record),
    receiptById: id => receiptById(id),
    getPendingReceipt: () => protocolPending,
    receiptInView: record => receiptInView(record),
    // 按 6072e9be6 恢复（LP-0174）：透传 clearVisible，使 Claude 目标已受理回执按归属视图精准决定是否清空当前输入框。
    clearSubmittedDraft: (payload, clearVisible) => pendingHooks.clearSubmittedDraft(payload, clearVisible),
    storeDraft: (threadId, draft) => {
      void bundle.composer.saveDraft(threadId, draft);
    },
    isThreadDeleted: (threadId, deviceId) => Boolean(threadDeleted(threadId, deviceId)),
    recoveryStorePut: (scope, records) => protocolRecoveryStore.put(scope, [...records]),
    getPanesForThread: (threadId, options) => getConversationPanesForThread(threadId, options) ?? [],
    selectThread: id => bundle.conversation.selectAndLoadThread(id),
    selectCreatedThread: id => pendingHooks.selectCreatedThread(id),
    reloadThread: id => bundle.conversation.reloadThread(id),
    loadSidebar: opts => sidebar.loadSidebar({ fresh: opts?.fresh === true }),
    updateComposer: () => {
      const selectedId = getSession().selectedThreadId;
      if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
      workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
    },
    readThread: id => transport.request("/api/read/thread", { method: "POST", body: { threadId: id } }),
    confirmAction: (title, body, label, danger, kind) => confirmAction(title, body, label, danger, kind),
    onNotice: (message, isError, record) => {
      if (record) receiptNotice(record, message, Boolean(isError));
      else showNotice(message, Boolean(isError));
    },
  });

  const appliedWithdrawnKeys = new Set<string>();
  // 按 6072e9be6 恢复（LP-0651）：旧位置 assets/harness/features/queue/queued-edit.js:431-522
  // 断网延迟回执结案时先读取目标会话当前普通草稿再经 mergeOrdinaryDrafts 安全合并，绝不覆写丢稿，并通知活跃面板以 passive-restore 刷新。
  const applyWithdrawnQueuedMessageDraftSafely = (
    threadId: string,
    result: Record<string, unknown> | null | undefined,
    opts: { readonly fallbackDraft?: unknown; readonly interactive?: boolean } = {},
  ): boolean => {
    if (!threadId) return false;
    const scope = getRecoveryScope() || "";
    const messageId = typeof result?.messageId === "string" ? result.messageId : "";
    const dedupKey = messageId ? `${scope}|${threadId}|${messageId}` : "";
    if (dedupKey && appliedWithdrawnKeys.has(dedupKey)) return false;
    const rawDraft =
      result?.draft && typeof result.draft === "object"
        ? (result.draft as Record<string, unknown>)
        : opts.fallbackDraft && typeof opts.fallbackDraft === "object"
          ? (opts.fallbackDraft as Record<string, unknown>)
          : null;
    if (!rawDraft || typeof rawDraft !== "object") return false;
    if (dedupKey) appliedWithdrawnKeys.add(dedupKey);
    if (Array.isArray(result?.queuedMessages)) {
      workspaceStores.threadLive.getState().ingestQueueSnapshot(threadId, {
        queuedMessages: result.queuedMessages as never,
        queuedEdits: Array.isArray(result.queuedEdits) ? (result.queuedEdits as never) : undefined,
        queueEpoch: typeof result.queueEpoch === "string" ? result.queueEpoch : null,
        queueRevision: typeof result.queueRevision === "number" ? result.queueRevision : null,
        authoritative: false,
        updatedAt: Date.now(),
      });
    }
    const liveQueueIds = (workspaceStores.threadLive.getState().byThreadId[threadId]?.queue.messages ?? [])
      .map(item => item.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    const currentQueueIds =
      liveQueueIds.length > 0
        ? liveQueueIds
        : Array.isArray(result?.queuedMessages)
          ? (result.queuedMessages as ReadonlyArray<{ readonly id?: unknown }>).map(item => (typeof item?.id === "string" ? item.id : "")).filter(Boolean)
          : null;
    const rawAnchors =
      (result?.queueInsertBeforeIds as readonly string[] | undefined) ??
      (result?.draft as { readonly queueInsertBeforeIds?: readonly string[] } | undefined)?.queueInsertBeforeIds ??
      (rawDraft.queueInsertBeforeIds as readonly string[] | undefined) ??
      null;
    const resolvedAnchors = mergeQueueInsertBeforeIds(null, rawAnchors, { removedId: messageId, currentQueueIds });
    const hydrated = hydrateWithdrawnOrdinaryDraft(rawDraft);
    const incoming: MergeableOrdinaryDraftLike = {
      ...(hydrated as unknown as MergeableOrdinaryDraftLike),
      ...(resolvedAnchors ? { queueInsertBeforeIds: resolvedAnchors } : {}),
    };
    void Promise.resolve(bundle.composer.loadDraft(threadId))
      .catch(() => null)
      .then(existing => {
        const merged = mergeOrdinaryDrafts((existing as MergeableOrdinaryDraftLike | null) ?? null, incoming, {
          removedId: messageId,
          currentQueueIds,
        });
        params.onApplyWithdrawnDraft?.(threadId, merged, { interactive: opts.interactive === true });
        return bundle.composer.saveDraft(threadId, merged as never);
      })
      .catch(() => {});
    return true;
  };

  registerPendingHostHooks({
    getRecoveryGeneration: pendingHooks.getRecoveryGeneration,
    setRecoveryScope: pendingHooks.setRecoveryScope,
    smallInputStorageRecord: pendingHooks.smallInputStorageRecord,
    snapshotDraft: pendingHooks.snapshotDraft,
    clearSubmittedDraft: pendingHooks.clearSubmittedDraft,
    recoverFailedInput: pendingHooks.recoverFailedInput,
    restorePrivateInputs: pendingHooks.restorePrivateInputs,
    openForkResult: forkReceiptHandler,
    validForkResult: pendingHooks.validForkResult,
    selectCreatedThread: pendingHooks.selectCreatedThread,
    applyGoalComposerReceipt: goalSubmissionController.applyGoalComposerReceipt,
    updateGoalComposerPending: goalSubmissionController.updateGoalComposerPending,
    applyAcceptedMessageEdit: pendingHooks.applyAcceptedMessageEdit,
    applyAgyOnboardingFailure: pendingHooks.applyAgyOnboardingFailure,
    cancelMessageEdit: pendingHooks.cancelMessageEdit,
    applyQueueReorderResult: pendingHooks.applyQueueReorderResult,
    confirmQueuedSteerDisplay: pendingHooks.confirmQueuedSteerDisplay,
    reloadQueue: pendingHooks.reloadQueue,
    checkQueuedMessageEdit: pendingHooks.checkQueuedMessageEdit,
    applyWithdrawnQueuedMessageDraft: applyWithdrawnQueuedMessageDraftSafely,
    completeQueuedEditAction: pendingHooks.completeQueuedEditAction,
    finishQueuedMessageEdit: pendingHooks.finishQueuedMessageEdit,
    // 按 6072e9be6 恢复（LP-0057）：登记定时消息撤回应用钩子，撤回完成后恢复草稿并同步同会话已打开侧边面板。
    applyScheduledMessageWithdrawal: pendingHooks.applyScheduledMessageWithdrawal,
    // 按 6072e9be6 恢复（LP-0060）：协议层结案清除待确认回执时同步清理 receiptStore 与持久化存储。
    clearStorePending: pendingHooks.clearStorePending,
  });

  // 按 6072e9be6 恢复（LP-0007）：登记 history 全部 10 个宿主回调（失败恢复、上下文用量、URL hash、转写缓存、编辑交接、已读、队列对账与占位）。
  const historyHooks = createWorkspaceHistoryHostHooks({
    recoverFailedInput: pendingHooks.recoverFailedInput,
    applyAcceptedMessageEdit: pendingHooks.applyAcceptedMessageEdit,
    syncThreadHash,
    markVisibleThreadRead: (threadId, opts) =>
      threadId ? bundle.conversation.reportThreadRead(threadId, opts) : Promise.resolve({ reported: false, suppressed: true }),
    finishQueuedMessageEdit: pendingHooks.finishQueuedMessageEdit,
    getSelectedThreadId: () => getSession().selectedThreadId,
    clearSentMessageDisplays,
    clearThreadInlineError,
    queuedEdits,
    queuedEditChain,
    stores: {
      threadLive: workspaceStores.threadLive,
      receipt: workspaceStores.receipt,
      streamPacer: workspaceStores.streamPacer,
    },
  });
  registerHistoryHostHooks({
    recoverFailedInput: historyHooks.recoverFailedInput,
    updateContextUsage: historyHooks.updateContextUsage,
    syncThreadHash: historyHooks.syncThreadHash,
    rememberTranscript: historyHooks.rememberTranscript,
    resetMessages: historyHooks.resetMessages,
    applyAcceptedMessageEdit: historyHooks.applyAcceptedMessageEdit,
    prepareHistoryPageEditHandoff: historyHooks.prepareHistoryPageEditHandoff,
    markVisibleThreadRead: historyHooks.markVisibleThreadRead,
    reconcileQueuedEditRecovery: historyHooks.reconcileQueuedEditRecovery,
    historyPlaceholder: historyHooks.historyPlaceholder,
  });
  return { pendingHooks, historyHooks, goalSubmissionController, applyWithdrawnQueuedMessageDraftSafely };
}

function createRuntimeAssembly(
  hostDepsRef: { current: WorkspaceHostDeps },
  showNotice: (message: string, isError?: boolean) => void,
  onNativeProjectReady: (projectId: string) => Promise<void> | void,
  onBootRestoreStateChange?: (state: ColdStartBootRestoreState) => void,
  onInitialInstancesSettled?: () => void,
) {
  let coldStartResolved = false;
  const late: {
    bundle?: ReturnType<typeof createConversationRuntimeBundle>;
    sidebar?: SidebarController;
    reader?: ReturnType<typeof createReaderController>;
    events?: ReturnType<typeof createWorkspaceEventsBridge>;
    streamSupervisor?: ReturnType<typeof createWorkspaceStreamSupervisor>;
    sharedSettings?: SharedSettingsController;
    instanceCatalog?: ReturnType<typeof createInstanceCatalog>;
    notificationOpen?: ReturnType<typeof createNotificationOpenController>;
    sidePresence?: SidePresenceManager;
    pendingHooks?: ReturnType<typeof createWorkspacePendingHostHooks>;
    sessionLifecycleHooks?: ReturnType<typeof createWorkspaceSessionLifecycleHostHooks>;
  } = {};
  const sidePaneHandles = new Map<string, Set<SidePaneRuntimeHandle>>();
  const resolveSidePaneHandle = (threadId: string, opts?: { readonly visibleOnly?: boolean }): SidePaneRuntimeHandle | null => {
    const handles = sidePaneHandles.get(threadId);
    if (!handles || handles.size === 0) return null;
    let fallback: SidePaneRuntimeHandle | null = null;
    for (const handle of handles) {
      if (handle.isVisible()) return handle;
      fallback = handle;
    }
    return opts?.visibleOnly ? null : fallback;
  };
  const uiBridgeHandlers: {
    showConversationPage: (() => boolean | Promise<boolean> | void) | null;
    showWelcome: ((opts?: { readonly startNew?: boolean; readonly clearHash?: boolean }) => void) | null;
    openNativeProject: ((projectId: string) => Promise<void> | void) | null;
    getSelectionVersion: (() => number) | null;
    selectNotificationThread: ((threadId: string) => Promise<unknown>) | null;
    rememberCurrentDraft: (() => void) | null;
    hasUnsentDraft: ((threadId: string) => boolean) | null;
    confirmAction: ((title: string, body: string, confirmLabel: string, danger: boolean, kind: string) => Promise<boolean>) | null;
    isFollowingMessages: ((threadId: string) => boolean) | null;
    onRelatedThreadsInvalidated: ((parentThreadId: string | null) => void) | null;
    focusPromptEditor: (() => void) | null;
    onApplyWithdrawnDraft: ((threadId: string, draft: Readonly<Record<string, unknown>>, opts?: { readonly interactive?: boolean }) => void) | null;
    onAutoRestoreDraft:
      | ((
          threadId: string | null,
          draft: Readonly<Record<string, unknown>>,
          record: Readonly<Record<string, unknown>>,
        ) => Promise<boolean | "applied" | "inactive" | "blocked"> | boolean | "applied" | "inactive" | "blocked")
      | null;
  } = {
    showConversationPage: null,
    showWelcome: null,
    openNativeProject: null,
    getSelectionVersion: null,
    selectNotificationThread: null,
    rememberCurrentDraft: null,
    hasUnsentDraft: null,
    confirmAction: null,
    isFollowingMessages: null,
    onRelatedThreadsInvalidated: null,
    focusPromptEditor: null,
    onApplyWithdrawnDraft: null,
    onAutoRestoreDraft: null,
  };
  const runtimeUiBridge = {
    setHandlers: (next: {
      readonly showConversationPage?: (() => boolean | Promise<boolean> | void) | null;
      readonly showWelcome?: ((opts?: { readonly startNew?: boolean; readonly clearHash?: boolean }) => void) | null;
      readonly openNativeProject?: ((projectId: string) => Promise<void> | void) | null;
      readonly getSelectionVersion?: (() => number) | null;
      readonly selectNotificationThread?: ((threadId: string) => Promise<unknown>) | null;
      readonly rememberCurrentDraft?: (() => void) | null;
      readonly hasUnsentDraft?: ((threadId: string) => boolean) | null;
      readonly confirmAction?: ((title: string, body: string, confirmLabel: string, danger: boolean, kind: string) => Promise<boolean>) | null;
      readonly isFollowingMessages?: ((threadId: string) => boolean) | null;
      readonly onRelatedThreadsInvalidated?: ((parentThreadId: string | null) => void) | null;
      readonly focusPromptEditor?: (() => void) | null;
      readonly onApplyWithdrawnDraft?: ((threadId: string, draft: Readonly<Record<string, unknown>>, opts?: { readonly interactive?: boolean }) => void) | null;
      readonly onAutoRestoreDraft?:
        | ((
            threadId: string | null,
            draft: Readonly<Record<string, unknown>>,
            record: Readonly<Record<string, unknown>>,
          ) => Promise<boolean | "applied" | "inactive" | "blocked"> | boolean | "applied" | "inactive" | "blocked")
        | null;
    }) => {
      if (next.showConversationPage !== undefined) uiBridgeHandlers.showConversationPage = next.showConversationPage;
      if (next.showWelcome !== undefined) uiBridgeHandlers.showWelcome = next.showWelcome;
      if (next.openNativeProject !== undefined) uiBridgeHandlers.openNativeProject = next.openNativeProject;
      if (next.getSelectionVersion !== undefined) uiBridgeHandlers.getSelectionVersion = next.getSelectionVersion;
      if (next.selectNotificationThread !== undefined) uiBridgeHandlers.selectNotificationThread = next.selectNotificationThread;
      if (next.rememberCurrentDraft !== undefined) uiBridgeHandlers.rememberCurrentDraft = next.rememberCurrentDraft;
      if (next.hasUnsentDraft !== undefined) uiBridgeHandlers.hasUnsentDraft = next.hasUnsentDraft;
      if (next.confirmAction !== undefined) uiBridgeHandlers.confirmAction = next.confirmAction;
      if (next.isFollowingMessages !== undefined) uiBridgeHandlers.isFollowingMessages = next.isFollowingMessages;
      if (next.onRelatedThreadsInvalidated !== undefined) uiBridgeHandlers.onRelatedThreadsInvalidated = next.onRelatedThreadsInvalidated;
      if (next.focusPromptEditor !== undefined) uiBridgeHandlers.focusPromptEditor = next.focusPromptEditor;
      if (next.onApplyWithdrawnDraft !== undefined) uiBridgeHandlers.onApplyWithdrawnDraft = next.onApplyWithdrawnDraft;
      if (next.onAutoRestoreDraft !== undefined) uiBridgeHandlers.onAutoRestoreDraft = next.onAutoRestoreDraft;
    },
    registerSidePane: (threadId: string, handle: SidePaneRuntimeHandle): (() => void) => {
      const safeId = threadId.trim();
      if (!safeId) return () => {};
      let handles = sidePaneHandles.get(safeId);
      if (!handles) {
        handles = new Set();
        sidePaneHandles.set(safeId, handles);
      }
      handles.add(handle);
      return () => {
        const current = sidePaneHandles.get(safeId);
        if (!current) return;
        current.delete(handle);
        if (current.size === 0) sidePaneHandles.delete(safeId);
      };
    },
  };
  // 按 6072e9be6 恢复（LP-0019）：在唯一总装位置登记全部 3 个 ProtocolUiHooks（notice / syncNoticeOwner / confirmAction）。
  const protocolUiHooks = createWorkspaceProtocolUiHostHooks({
    showNotice: (message, isError) => {
      if (typeof hostDepsRef.current.onNotice === "function") {
        hostDepsRef.current.onNotice(message, Boolean(isError));
        return "";
      }
      return showToast(message, { variant: isError ? "error" : "info" });
    },
    dismissNotice: toastId => {
      if (toastId) dismissToast(toastId);
    },
    closeOverlays: reason => {
      // 按 6072e9be6 恢复（LP-0019 / LP-0130）：弹出确认弹窗前只收起悬空的菜单/气泡等非模态浮层，
      // 严禁把正在操作的外层模态弹窗（如 GoalEditDialog）弹出关闭。
      const top = workspaceStores.overlay.getState().getTopOverlay();
      if (top && top.kind !== "dialog") {
        workspaceStores.closeTopReactOverlay(reason);
      }
    },
    confirmAction: async (title, body, confirmLabel, danger, kind) => {
      if (typeof uiBridgeHandlers.confirmAction === "function") {
        return uiBridgeHandlers.confirmAction(title, body, confirmLabel, danger, kind);
      }
      return false;
    },
  });
  registerProtocolUiHooks({
    notice: protocolUiHooks.notice,
    syncNoticeOwner: protocolUiHooks.syncNoticeOwner,
    confirmAction: protocolUiHooks.confirmAction,
  });
  let currentRecoveryScope: string | null = null;
  const resolveRecoveryScope = () =>
    currentRecoveryScope || privateInputScope(session) || late.bundle?.auth.getState().authScope || late.bundle?.auth.getState().deviceId || null;
  const { hostApi, baseUrl, fetchImpl, readOverWs, scheduleRequest, initialThreadId, hostStreamPacer } = hostDepsRef.current;
  const ctx = {
    subscribeEvents: (listener: RuntimeEventListener) => {
      const generation = late.bundle?.auth.getRequestSignal();
      return (
        hostDepsRef.current.subscribeEvents?.(event => {
          if (generation?.aborted) return;
          if (late.streamSupervisor) {
            late.streamSupervisor.deliverSafely(event, ev => recovery.deliver(ev, listener));
          } else {
            recovery.deliver(event, listener);
          }
        }, bindConnectionStream) ?? (() => {})
      );
    },
    getDeviceId: () => late.bundle?.auth.getState().deviceId || getSession().deviceId,
    getScope: () => late.bundle?.auth.getState().authScope || workspaceStores.sidebar.getState().scope,
    getAuthEpoch: () => late.bundle?.auth.getState().authEpoch ?? workspaceStores.receipt.getState().authEpoch,
    getRequestSignal: () => late.bundle?.auth.getRequestSignal(),
    isRenewing: () => late.bundle?.auth.isRenewing() === true,
    getConnected: isTransportConnected,
    getReadOnly: () => late.bundle?.auth.getState().readOnly === true || getSession().readOnly === true,
    getEnabledInstanceIds: () => {
      if (late.instanceCatalog?.hasLoaded()) {
        const list = getSession().instances;
        return list.filter(i => i.enabled !== false).map(i => i.id);
      }
      // 冷启动 /api/settings/environments 尚未返回前，直接按 /api/session 带回的 sharedSettings 派生已启用实例，
      // 既消除 await instanceCatalog.refresh() 串行阻塞，又防止误传空数组 [] 把全部会话过滤为空。
      const snap = late.sharedSettings?.getSnapshot();
      if (snap?.ready) {
        const prefs = extractInstanceDisplayPreferences(snap.settings);
        if (prefs.sessionInstances && typeof prefs.sessionInstances === "object") {
          return Object.entries(prefs.sessionInstances)
            .filter(([, enabled]) => enabled === true)
            .map(([id]) => id);
        }
        if (prefs.sessionTypes && typeof prefs.sessionTypes === "object") {
          const fallbackIds: string[] = [];
          const codexInstalled = (session as { readonly codexInstalled?: unknown } | null)?.codexInstalled !== false;
          if (codexInstalled && prefs.sessionTypes.codex !== false) fallbackIds.push("codex:local");
          if (prefs.sessionTypes.antigravity === true) fallbackIds.push("antigravity:local");
          const claudeId =
            typeof (session as { readonly claudeInstanceId?: unknown } | null)?.claudeInstanceId === "string"
              ? (session as { readonly claudeInstanceId: string }).claudeInstanceId.trim()
              : "";
          if (prefs.sessionTypes.claude === true && claudeId) fallbackIds.push(claudeId);
          return fallbackIds;
        }
      }
      return undefined;
    },
    onUnauthorized: (err: Error) => void late.bundle?.auth.handleUnauthorized(err),
  };
  const transport: RuntimeTransport =
    typeof hostApi === "function"
      ? createHostBridgedTransport({ ...ctx, hostApi, fetchImpl })
      : createFetchRuntimeTransport({ ...ctx, baseUrl, fetchImpl, readOverWs, scheduleRequest });

  const conversationTransport: ConversationTransportDeps = {
    requestJson: (path, body, reqOpts) => transport.request(path, { method: body === undefined ? "GET" : "POST", body, ...reqOpts }),
    randomId: () => generateIdempotencyKey("elv"),
    isElvesClient: () => isNativeDesktopClient(hostDepsRef.current),
    isAndroidContainer: () => isNativeAndroidContainer(hostDepsRef.current),
    recoverNativeAuthentication: async () => {
      const bridge = readDesktopClientBridge();
      if (typeof bridge?.recoverAuthentication !== "function") throw new Error("当前客户端尚不支持本机授权恢复，请重新启动或更新 Elves。");
      await bridge.recoverAuthentication();
    },
    postPlatformMessage: event => postAndroidEvent(event, hostDepsRef.current),
  };

  // 按 6072e9be6 恢复（LP-0289）：跨控制器失败恢复订阅广播，确保历史消息编辑直接失败写入恢复记录后立即刷新 .pending-area 横幅。
  const extraFailedRecoveryListeners = new Set<() => void>();
  const notifyFailedRecoveryListeners = () => {
    for (const listener of [...extraFailedRecoveryListeners]) {
      listener();
    }
  };

  // 按 6072e9be6 恢复（LP-0217 / LP-0219 / LP-0220）：统一复用已激活的 elves-read-cache-v1 "skills" 分区作为 SkillCatalogStore，
  // 并经 resolveThreadCwd / resolveProjectCwd 提前读取侧栏目录，保证同实例盘符大小写归一化目录在切会话首帧即命中共享缓存。
  const boundReadCache = bindReadCache(hostDepsRef.current.readCache ?? protocolReadCache) as unknown as {
    readonly activate?: (scope: string) => Promise<unknown>;
    readonly get: (scope: string, kind: string, id: string) => Promise<unknown>;
    readonly put?: (scope: string, kind: string, id: string, value: unknown, options?: { readonly maxAge?: number }) => Promise<unknown>;
    readonly remove?: (scope: string, kind: string, id: string) => Promise<unknown>;
  };
  const skillStore = {
    get: (owner: string, key: string) => boundReadCache.get(owner, "skills", key) as Promise<any>,
    set: (owner: string, key: string, value: unknown) =>
      typeof boundReadCache.put === "function"
        ? boundReadCache.put(owner, "skills", key, value, { maxAge: 7 * 24 * 60 * 60 * 1000 }).then(() => undefined)
        : Promise.resolve(),
    delete: (owner: string, key: string) =>
      typeof boundReadCache.remove === "function" ? boundReadCache.remove(owner, "skills", key).then(() => undefined) : Promise.resolve(),
  };

  const bundle = createConversationRuntimeBundle({
    transport: conversationTransport,
    composer: {
      skillStore,
      isOnline: () => isTransportConnected(),
      resolveThreadCwd: (threadId: string) => {
        const sb = getSession().sidebar;
        const fromList = sb?.threads?.find(item => item.id === threadId)?.cwd;
        if (typeof fromList === "string" && fromList.trim()) return fromList;
        const fromProj = sb?.projects?.flatMap(p => p.threads ?? []).find(item => item.id === threadId)?.cwd;
        return typeof fromProj === "string" && fromProj.trim() ? fromProj : undefined;
      },
      resolveProjectCwd: (projectId: string) => {
        const proj = getSession().sidebar?.projects?.find(p => p.id === projectId);
        return typeof proj?.cwd === "string" && proj.cwd.trim() ? proj.cwd : undefined;
      },
    },
    conversation: {
      paneId: "main-pane",
      paneKind: "main",
      onHistoryCommitted: (threadId: string) => late.events?.replayHeldDeltas(threadId) ?? false,
      initialThreadId: initialThreadId ?? null,
      onFailedRecoverySaved: notifyFailedRecoveryListeners,
      onNotice: showNotice,
      // 按 6072e9be6 恢复（LP-0276 / LP-0573）：生产主路径手动解除压缩锁定走 confirmAction 异步确认、引用重验与侧边同步。
      confirmAction: (title, body, label, danger, kind) => protocolUiHooks.confirmAction(title, body, label ?? "确认", Boolean(danger), kind ?? "compaction"),
      onCompactionUnlocked: threadId => {
        workspaceStores.threadLive.getState().touchThread(threadId);
        workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
      },
      // 按 6072e9be6 恢复（LP-0071）：压缩排队小事件只同步队列不重下历史，缺快照时补读权威队列。
      onCompactionQueuedResult: (threadId, result) => {
        if (Array.isArray(result.queuedMessages)) {
          workspaceStores.threadLive.getState().ingestQueueSnapshot(threadId, {
            queuedMessages: result.queuedMessages as never,
            ...(Array.isArray(result.queuedEdits) ? { queuedEdits: result.queuedEdits as never } : {}),
            ...(typeof result.queueEpoch === "string" ? { queueEpoch: result.queueEpoch } : {}),
            ...(typeof result.queueRevision === "number" ? { queueRevision: result.queueRevision } : {}),
            authoritative: false,
          });
        } else {
          swallow(late.bundle?.approval.reloadQueue(threadId));
        }
      },
      // 按 6072e9be6 恢复（LP-0106）：历史编辑截断点缺失/回退失败全量重选、在途回执唤醒及 8s Fast-Ack 异步轮询接线。
      onForceSelectThread: threadId => swallow(late.bundle?.conversation.selectAndLoadThread(threadId, { replaceHistory: true })),
      onWakeEditReceipt: () => swallow(late.bundle?.recoverReceipts()),
      onScheduleEditReceiptPoll: params => late.bundle?.composer.schedulePendingReceiptPoll(params),
      onEditMessageSettled: params => late.bundle?.composer.settleStreamConfirmedEditReceipt(params),
      // 按 6072e9be6 恢复（LP-0354 / LP-0068）：注入并统一绑定真实 IndexedDB readCache 与 SSE 退避状态。
      readCache: boundReadCache,
      getStreamState: () => ({
        connected: isTransportConnected(),
        readyState: typeof stream?.readyState === "number" ? stream.readyState : null,
        inErrorBackoff: streamRetry != null || (typeof streamBackoff === "number" && streamBackoff > 1000),
        streamRetry,
        streamBackoff: typeof streamBackoff === "number" ? streamBackoff : null,
      }),
      // 按 6072e9be6 恢复（LP-0296）：接入 reduceSessionLifecycle 6 类声明式副作用宿主回调。
      lifecycleHooks: {
        onReleasePresence: id => late.sidePresence?.releaseThreadSidePresences(id),
        onUpdateComposer: () => {
          const selectedId = getSession().selectedThreadId;
          if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
        },
        onRenderMessages: () => {
          const selectedId = getSession().selectedThreadId;
          if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
        },
        onSyncTabState: () => {
          workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
        },
      },
    },
    auth: {
      onNativeRenewing: () => {
        // 按 6072e9be6 恢复（LP-0671）：旧位置 assets/harness/features/session/login.js:587-589、lifecycle.js:164
        // 本机 401 自动恢复或重试断流前先保存未落盘输入草稿、正文缓存与阅读位置，并清理远端通道健康态，绝不清空待确认回执。
        rememberPageInputs();
        if (!(session && getMainPaneRef("prompt"))) {
          uiBridgeHandlers.rememberCurrentDraft?.();
        }
        clearRemoteChannels();
        hostDepsRef.current.clearRemoteChannels?.();
        cancelConnectionProbe();
        late.events?.stop();
        httpRecoveryAllowed = false;
        recovery.reset();
        stopConnectionPoll();
        setStream(null);
      },
      // 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/draft-restore.js:103-194；
      // 远程未授权或主动登出时联动清空双面板附件、session-model 租约、live-store、持久化草稿与优化任务。
      onClearPrivateInputs: async ({ persisted, context }) => {
        if (!late.bundle) return;
        const clearHandler = createWorkspaceClearPrivateInputsHandler({
          composer: late.bundle.composer,
          sidebar: late.sidebar ?? null,
          recoveryStore: protocolRecoveryStore,
          clearRecoveryScope: () => {
            currentRecoveryScope = null;
          },
        });
        await clearHandler({ persisted, context });
      },
      onSessionConnected: async (_session, state, sameIdentity) => {
        // 按 6072e9be6 恢复（LP-0208 / LP-0679 / LP-0068）：连接就绪立即同步协议层 session、readScope 并激活宿主与协议层 readCache。
        if (_session && typeof _session === "object") setSession(_session);
        // 按 6072e9be6 恢复（LP-0015 / LP-0016）：拿到会话快照后立即按 session.transport 同步独立会话窗口标记与任务栏标题监听。
        late.sessionLifecycleHooks?.applyWorkspaceWindowMode?.();
        late.sessionLifecycleHooks?.installSessionWindowTitleSync?.();
        const activeIsSessionWindow = resolveWorkspaceIsSessionWindow(
          (_session as { readonly transport?: unknown } | null | undefined)?.transport,
          hostDepsRef.current.isSessionWindow,
        );
        const cacheScope = privateInputScope(_session) || state.authScope || state.deviceId || null;
        const activeReadCache = hostDepsRef.current.readCache ?? protocolReadCache;
        activateWorkspaceReadCache(cacheScope, activeReadCache);
        hostDepsRef.current.activateRemoteChannels?.(state.deviceId);
        workspaceStores.sidebar.getState().setScope(state.authScope);
        if (!sameIdentity && late.sidebar) {
          swallow(restoreWorkspaceCachedSidebar(cacheScope, activeReadCache, late.sidebar, () => state.authEpoch === ctx.getAuthEpoch()));
        }
        // 按 6072e9be6 恢复（LP-0491）：授权启动恢复时清理旧版残留 sessionStorage elves-queue-edits 与 IndexedDB queue-edit 记录。
        restoreQueuedEdits();
        // 按 6072e9be6 恢复（LP-0491 & 缺陷修复）：首次连接或切换设备身份时以 replace: true 激活当前授权 recoveryStore，
        // 清理客户端重启后残留的旧设备 owner；同身份运行期重连保持 replace: false 以保护其他标签页可能刚切换的新授权。
        swallow(late.pendingHooks?.restorePrivateInputs(_session, { replace: !sameIdentity }));
        // 按 6072e9be6 恢复（LP-0289 / LP-0319 / LP-0057 / LP-0060）：连接就绪后恢复跨刷新持久化待确认回执至 receiptStore 与 receipt-registry，并触发普通发送、排队编辑与分支回执核对。
        const hydratedPending = restoreWorkspacePendingReceipts({
          scope: state.authScope || state.deviceId || "local",
          deviceId: state.deviceId,
          mainThreadId: getSession().selectedThreadId,
          receiptStore: workspaceStores.receipt,
          onQueueEditChanged: () => bundle.approval.notifyQueuedEditRecoveryChanged(),
        });
        if (hydratedPending > 0) {
          swallow(bundle.recoverReceipts());
          swallow(
            bundle.conversation.recoverPendingForkReceipts({
              onForkCompleted: async newThreadId => {
                await late.sidebar?.loadSidebar({ fresh: true });
                await bundle.conversation.selectAndLoadThread(newThreadId);
              },
            }),
          );
        }
        if (hasBrowserDom()) {
          startConnectionPoll(state.deviceId);
        }
        late.events?.start();
        const rawSharedSnapshot =
          _session && typeof _session === "object" && "sharedSettings" in _session
            ? ((_session as { readonly sharedSettings?: Record<string, unknown> | null }).sharedSettings ?? null)
            : null;
        late.sharedSettings?.applySessionSnapshot({
          scope: state.authScope || state.deviceId || "local",
          snapshot: rawSharedSnapshot,
          supported: state.capabilities.sharedSettings !== false,
        });
        // 对齐旧基线（lifecycle.ts:616-634）：立即并发启动侧栏读取与初始会话恢复，不串行等待 /api/settings/environments 探测；
        // 实例目录后台返回后仅当有效启用实例集合发生变化（如某已勾选实例实际未安装）才补刷一次侧栏。
        const initialEnabledKey = serializeEnabledInstanceKey(ctx.getEnabledInstanceIds?.());
        swallow(late.sidebar?.syncSharedPreferences());
        if (!sameIdentity) swallow(late.sidebar?.loadSidebar({ fresh: true }));
        else recovery.invalidate();
        const initThread = hostDepsRef.current.initialThreadId?.trim();
        const trackColdStart = !coldStartResolved;
        if (trackColdStart) coldStartResolved = true;
        if (initThread && !sameIdentity) {
          if (trackColdStart) onBootRestoreStateChange?.({ status: "opening-thread", threadId: initThread, loading: true });
          const initTask = Promise.resolve(bundle.conversation.selectAndLoadThread(initThread));
          if (trackColdStart) {
            void initTask.then(
              () => onBootRestoreStateChange?.({ status: "opening-thread", threadId: initThread, loading: false }),
              () => onBootRestoreStateChange?.({ status: "opening-thread", threadId: initThread, loading: false }),
            );
          } else {
            swallow(initTask);
          }
        } else if (!sameIdentity && hostDepsRef.current.isSessionWindow !== true && !activeIsSessionWindow) {
          if (trackColdStart) onBootRestoreStateChange?.({ status: "checking-last", threadId: null, loading: true });
          let resolvedThreadId: string | null = null;
          const initialSelectionVersion =
            typeof uiBridgeHandlers.getSelectionVersion === "function"
              ? uiBridgeHandlers.getSelectionVersion()
              : Number(readMainSessionState().selectionVersion ?? 0);
          const initialBindingEpoch = bundle.conversation.getPaneIdentity().bindingEpoch;
          // 对齐基线 6072e9be6：正常重启无 URL thread 参数时，自动恢复上次持久化的会话选择与展示缓存。
          const restoreTask = restoreWorkspaceLastSession({
            scope: cacheScope,
            hostReadCache: activeReadCache,
            isCurrent: () =>
              state.authEpoch === ctx.getAuthEpoch() &&
              bundle.conversation.getPaneIdentity().bindingEpoch === initialBindingEpoch &&
              !getSession().selectedThreadId &&
              (typeof uiBridgeHandlers.getSelectionVersion === "function"
                ? uiBridgeHandlers.getSelectionVersion()
                : Number(readMainSessionState().selectionVersion ?? 0)) === initialSelectionVersion,
            selectThread: (threadId, opts) => bundle.conversation.selectAndLoadThread(threadId, opts),
            onThreadResolved: threadId => {
              if (trackColdStart) {
                resolvedThreadId = threadId;
                onBootRestoreStateChange?.({ status: "opening-thread", threadId, loading: true });
              }
            },
          });
          if (trackColdStart) {
            void restoreTask.then(
              restoredId => {
                const targetId = restoredId || resolvedThreadId;
                if (targetId) onBootRestoreStateChange?.({ status: "opening-thread", threadId: targetId, loading: false });
                else onBootRestoreStateChange?.({ status: "no-last-session", threadId: null, loading: false });
              },
              () => {
                if (resolvedThreadId) onBootRestoreStateChange?.({ status: "opening-thread", threadId: resolvedThreadId, loading: false });
                else onBootRestoreStateChange?.({ status: "no-last-session", threadId: null, loading: false });
              },
            );
          } else {
            swallow(restoreTask);
          }
        } else if (trackColdStart) {
          onBootRestoreStateChange?.({ status: "no-last-session", threadId: null, loading: false });
        }
        // 用户要求：连接后后台自动拉取会话实例列表失败时静默处理（重连恢复会再次补拉），不弹强提示。
        void instanceCatalog.refreshOnConnect({
          sameIdentity,
          initialEnabledKey,
        });
        if (late.sidebar) {
          // 按 6072e9be6 恢复（LP-0675 / LP-0042）：授权就绪入口经 runWorkspaceNativeProjectBridge 统一报告校验错误，
          // 读取 UI 侧实时 selectionVersion，并等待 UI 真正切页保留草稿打开目标项目后再确认消费原生请求。
          void runWorkspaceNativeProjectBridge({
            auth: bundle.auth,
            sidebar: late.sidebar,
            isSessionWindow: activeIsSessionWindow,
            onReady: createNativeProjectReadyHandler({
              openNativeProject: typeof uiBridgeHandlers.openNativeProject === "function" ? pid => uiBridgeHandlers.openNativeProject?.(pid) : null,
              onFallbackQueue: onNativeProjectReady,
            }),
            getSelectionVersion: () =>
              typeof uiBridgeHandlers.getSelectionVersion === "function"
                ? uiBridgeHandlers.getSelectionVersion()
                : Number(readMainSessionState().selectionVersion ?? 0),
            showConversationPage: () => uiBridgeHandlers.showConversationPage?.(),
            showNotice,
          });
        }
        // 按 6072e9be6 恢复（LP-0002）：授权与连接就绪后消费暂存的 Android 系统通知跳转。
        late.notificationOpen?.drainPending();
      },
      onAfterAuthReset: resetCtx => {
        currentRecoveryScope = null;
        setReadScope(null);
        markRestoredReadingPositionThread(null);
        if (!resetCtx.preserveDrafts) {
          coldStartResolved = false;
          onBootRestoreStateChange?.({ status: "pending", threadId: null, loading: false });
        }
        // 按 6072e9be6 恢复（LP-0002）：连接重置或登出时清除旧授权留下的待跳转通知。
        late.notificationOpen?.setPending(null);
        httpRecoveryAllowed = false;
        recovery.reset();
        instanceCatalog.reset();
        clearRemoteChannels();
        hostDepsRef.current.clearRemoteChannels?.();
        cancelConnectionProbe();
        late.events?.stop();
        if (hasBrowserDom()) {
          disconnect();
        } else {
          stopConnectionPoll();
          clearConnectionGrace({ render: false });
          setStream(null);
        }
        late.sidebar?.handleAuthChanged("");
        late.reader?.handleAuthChanged(resetCtx.authEpoch);
        invalidateWorkspacePathsExist();
        late.sidePresence?.resetForAuthChange();
        late.sharedSettings?.reset();
      },
    },
  });
  late.bundle = bundle;
  const baseSubscribeFailedRecoveries = bundle.composer.subscribeFailedRecoveries;
  bundle.composer.subscribeFailedRecoveries = listener => {
    const unsubBase = baseSubscribeFailedRecoveries(listener);
    extraFailedRecoveryListeners.add(listener);
    return () => {
      extraFailedRecoveryListeners.delete(listener);
      unsubBase();
    };
  };

  const caps = () => bundle.auth.getState().capabilities;
  let deletingThreadSnapshot: { readonly threadId: string; readonly thread: ThreadRecordLike | null } | null = null;
  const clearDeleted = (threadId: string, context?: { readonly deviceId?: string; readonly thread?: ThreadRecordLike | null }) => {
    // 按 6072e9be6 恢复（LP-0038 C2-0638）：删除回执落地时立即中止在途 /api/read/thread 详情读取，防止迟到 409 覆盖错误态或复活已删会话。
    bundle.conversation.abortThreadReads(threadId, "会话已删除");
    late.reader?.disposeSession(`thread:${threadId}`);
    const effectiveDeviceId = context?.deviceId || bundle.auth.getState().deviceId || session?.device?.id || "";
    deletingThreadSnapshot = { threadId, thread: context?.thread ?? null };
    try {
      // 按 6072e9be6 恢复（LP-0018）：统一经 applyThreadDeletion 收口删除后清理（侧边退回父会话/showWelcome、草稿、恢复记录、提示词优化、排队编辑栈与 hash）。
      applyThreadDeletion(threadId, effectiveDeviceId);
    } finally {
      deletingThreadSnapshot = null;
    }
  };
  const sidebar = createSidebarController({
    transport,
    // 按 6072e9be6 恢复（LP-0838）：生产组装点显式传入 hasDeletionConflict，与弹窗前拦截共享单源并发写冲突判定。
    hasDeletionConflict: threadId =>
      hasWorkspaceThreadDeletionConflict(threadId, {
        sidebarStore: workspaceStores.sidebar,
        sessionStore: workspaceStores.session,
        threadLiveStore: workspaceStores.threadLive,
        receiptStore: workspaceStores.receipt,
      }),
    // 按 6072e9be6 恢复（LP-0811 / LP-0045 / LP-0034）：统一传入 isDocumentHidden、isPageLeaving 与桌面未读角标桥可用性。
    isDocumentHidden: () => isWorkspaceDocumentHidden(),
    isPageLeaving: getPageLeaving,
    isUnreadBadgeAvailable: () => typeof readGlobal<DesktopUnreadBadgeBridge>("__ELVES_UNREAD_BADGE__")?.setCount === "function",
    getCapabilities: () => ({ sharedSettings: caps().sharedSettings !== false, nativePermanentDeletion: caps().nativePermanentDeletion !== false }),
    getActiveThreadState: () => {
      const selectedId = getSession().selectedThreadId;
      const slice = selectedId ? workspaceStores.threadLive.getState().byThreadId[selectedId] : undefined;
      return resolveActiveThreadReconcileState({
        selectedId,
        slice,
        creating: readMainSessionState().creating === true,
        selectionInFlight: Boolean(selectionController),
        conversationInFlightRead: bundle.conversation.hasInFlightRead(),
        mainPaneInFlightRead: getMainConversationPane()?.hasInFlightRead?.() === true,
      });
    },
    onNotice: showNotice,
    onReloadSelectedThread: () => swallow(bundle.conversation.reloadThread()),
    onMarkVisibleThreadRead: threadId => swallow(bundle.conversation.reportThreadRead(threadId)),
    onThreadDeleted: clearDeleted,
    onUnreadBadgeSync: count => safeRun(() => readGlobal<DesktopUnreadBadgeBridge>("__ELVES_UNREAD_BADGE__")?.setCount?.(count)),
  });
  late.sidebar = sidebar;

  // 按 6072e9be6 恢复（LP-0722）：注入 Android 容器通知桥与全局提示回调，支持跨端通知同步与旧设置迁移错误提示。
  const sharedSettings = createSharedSettingsController({
    transport,
    isConnected: () => bundle.auth.getState().authenticated && isTransportConnected(),
    isReadOnly: () => bundle.auth.getState().readOnly,
    isSupported: () => caps().sharedSettings !== false,
    isAndroidContainer: () => isNativeAndroidContainer(hostDepsRef.current),
    ...(hostDepsRef.current.platform?.androidNotifications?.read
      ? {
          getAndroidNotificationSettings: () =>
            hostDepsRef.current.platform!.androidNotifications!.read!().then(res => ({
              supported: res?.supported,
              settings: res?.settings as unknown as Record<string, unknown> | undefined,
            })),
        }
      : {}),
    onNotice: showNotice,
  });
  late.sharedSettings = sharedSettings;
  const instanceCatalog = createInstanceCatalog(transport, sharedSettings, sidebar, { onInitialAttemptSettled: onInitialInstancesSettled });
  late.instanceCatalog = instanceCatalog;

  const reader = createReaderController({
    transport,
    getCapabilities: () => ({
      workspaceFilePreview: caps().workspaceFilePreview !== false,
      // 按 6072e9be6 恢复（LP-0347）：旧位置 assets/harness/session-files.js:1191，未声明或 false 时关闭 HTML 隔离预览。
      workspaceHtmlPreview: caps().workspaceHtmlPreview === true,
      workspaceChangesLive: caps().workspaceChangesLive === true,
      workspaceFilesLive: caps().workspaceFilesLive === true,
      workspaceOpenIn: caps().workspaceOpenIn !== false,
    }),
    onNotice: showNotice,
  });
  late.reader = reader;

  // 按 6072e9be6 恢复（LP-0028 / LP-0684）：多面板与主页面共用的 30s sidePresence 续租与断线/隐藏/离页立即释放管理器。
  const sidePresence = createSidePresenceManager({
    requestSidePresence: payload => transport.request("/api/read/sidePresence", { method: "POST", body: payload, resourcePriority: "background" }),
    getScope: () => resolveRecoveryScope() || "",
    isSideIdleReleaseEnabled: () => caps().sideIdleRelease === true,
    isBackendOnline: target => backendConnected(target),
    isMainConnected: () => getSession().connected,
    isPageLeaving: getPageLeaving,
    isDocumentHidden: () => isWorkspaceDocumentHidden(),
  });
  late.sidePresence = sidePresence;

  const retireClosedSideThreads = (ids: readonly string[], opts: { readonly notify?: boolean; readonly reason?: string } = {}) =>
    retireNativeSideThreadsInRuntime(ids, {
      authEpoch: transport.getAuthEpoch?.(),
      notify: opts.notify,
      reason: opts.reason,
      getSelectedThreadId: () => getSession().selectedThreadId,
      getRelatedView: () => relatedSessionView,
      releasePresence: id => sidePresence.releaseThreadSidePresences(id),
      returnToParent: () => returnToParentSession(),
      onNotice: showNotice,
    });

  const isSideTabVisibleInReader = (threadId: string): boolean => {
    const handle = resolveSidePaneHandle(threadId, { visibleOnly: true });
    if (handle?.isVisible()) return true;
    const readerState = useReaderStore.getState();
    const activeSession = readerState.activeScopeKey ? readerState.sessions[readerState.activeScopeKey] : null;
    if (!activeSession?.open || !activeSession.activeTabId) return false;
    return activeSession.tabs.some(tab => tab.id === activeSession.activeTabId && tab.kind === "side" && tab.threadId === threadId);
  };

  let httpRecoveryAllowed = false;
  const targets = () => {
    const main = getSession().selectedThreadId;
    const { activeScopeKey, sessions } = useReaderStore.getState();
    const session = activeScopeKey ? sessions[activeScopeKey] : null;
    const ids = new Set<string>(main ? [main] : []);
    if (session?.open) {
      for (const tab of session.tabs) if ((tab.kind === "side" || tab.kind === "subagent") && tab.threadId) ids.add(tab.threadId);
    }
    return [...ids];
  };
  const recovery = createWorkspaceRecovery({
    targets,
    // 按 6072e9be6 恢复（LP-0096）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3808-3842；
    // 已应用 /api/session 探测后（httpRecoveryAllowed=true），即使 WS 仍在握手或原生尚未就绪，也不得封锁会话与历史补读。
    visible: () => bundle.auth.getState().authenticated && !isWorkspaceDocumentHidden() && !getPageLeaving() && (isTransportConnected() || httpRecoveryAllowed),
    diagnostic: recordRuntimeDiagnostic,
    stale: id => workspaceStores.threadLive.getState().markThreadStale(id),
    read: async (id, signal) => {
      const main = getSession().selectedThreadId === id;
      // 阶段 4（4-2）：断线恢复 / resync 触发 reloadThread 补拉历史前，若目标会话正处于流式输出中，
      // 预先武装 1 秒平滑补出保护以保留已展示前缀基准，避免 reloadThread 内部清空节拍器造成整段突刺。
      const liveSlice = workspaceStores.threadLive.getState().byThreadId[id];
      const hasStreamingTurn =
        Boolean(liveSlice && (isThreadSliceActive(liveSlice) || liveSlice.thread?.passiveActiveTurnId)) ||
        Boolean(
          liveSlice?.turns?.some(
            turn =>
              turn?.status === "inProgress" ||
              (Array.isArray(turn?.items) && turn.items.some((item: { readonly status?: unknown } | null | undefined) => item?.status === "inProgress")),
          ),
        ) ||
        workspaceStores.streamPacer.getTrackedKeys().some(key => key.startsWith(`${id}:`) || key.includes(`:${id}:`));
      if (hasStreamingTurn) {
        armStreamPacerReconnectCatchup(id);
      }
      // 侧会话独占自己的读取槽和回执 owner，不复用主面板的绑定，也不切换选中项。
      const pane = main
        ? bundle.conversation
        : createConversationController({
            onHistoryCommitted: (threadId: string) => late.events?.replayHeldDeltas(threadId) ?? false,
            transport: conversationTransport,
            paneKind: "side",
            initialThreadId: id,
          });
      try {
        const result = await pane.reloadThread(id, { signal, recoveryCurrent: () => targets().includes(id) && !document.hidden });
        if ("superseded" in result && result.superseded) {
          recovery.invalidate(id);
          return true;
        }
        return result.ok;
      } finally {
        if (!main) pane.dispose();
      }
    },
    refreshWorkspace: async () => {
      invalidateWorkspacePathsExist();
      reader.handleWorkspaceChanged();
      // 若冷启动阶段实例目录读取曾失败或被中止，重连/恢复刷新时一并自愈补读。
      if (!instanceCatalog.hasLoaded()) {
        swallow(instanceCatalog.refresh(false));
      }
      return Boolean(await sidebar.loadSidebar({ fresh: true, resourcePriority: "background" }));
    },
  });
  const recoverOperations = () => {
    sidebar.restorePendingDeletions();
    // 按 6072e9be6 恢复（LP-0289 / LP-0057）：恢复未结案的持久化待确认回执（同步装入 receiptStore 与 receipt-registry）再统一轮询。
    restoreWorkspacePendingReceipts({
      scope: resolveRecoveryScope() || "local",
      deviceId: bundle.auth.getState().deviceId,
      mainThreadId: getSession().selectedThreadId,
      receiptStore: workspaceStores.receipt,
      onQueueEditChanged: () => bundle.approval.notifyQueuedEditRecoveryChanged(),
    });
    swallow(bundle.recoverReceipts());
  };
  const messageEditBridge = createMessageEditRuntimeBridge(bundle);

  // 用户要求请求出现和处理完成时同步主侧栏与侧边标签，不能仅刷新审批卡片或等待执行状态变化。（LP-0454 按 6072e9be6 恢复）
  const syncApprovalRequestViews = (
    rawThreadId?: string | null,
    requests?: ReadonlyArray<{ readonly id?: unknown; readonly method?: string }>,
    opts: { readonly isAntigravity?: boolean } = {},
  ) => {
    const targetId = (rawThreadId ?? getSession().selectedThreadId ?? readMainSessionState().selectedId ?? "").trim();
    if (targetId) {
      const liveSlice = workspaceStores.threadLive.getState().byThreadId[targetId];
      const effectiveRequests = Array.isArray(requests)
        ? requests
        : (((liveSlice?.thread as { readonly requests?: ReadonlyArray<{ readonly method?: string }> } | undefined)?.requests ?? []) as ReadonlyArray<{
            readonly method?: string;
          }>);
      const waiting = effectiveRequests.length > 0;
      reader.syncSideThreadState(targetId, { requests: effectiveRequests, waiting }, { source: "event" });
      useReaderStore.getState().updateSideTabState(targetId, { requests: effectiveRequests, waiting }, undefined, "event");
      // AGY 表单出现和消失时立即更新队列引导按钮，不能等下一条队列或正文事件才禁用/恢复。
      if (opts.isAntigravity === true || liveSlice?.thread?.backend === "antigravity" || targetId.startsWith("antigravity-")) {
        workspaceStores.threadLive.getState().touchThread(targetId);
      }
      if (targetId === getSession().selectedThreadId) {
        workspaceStores.threadLive.getState().touchThread(targetId);
      }
    }
    workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
  };

  const eventsBridge = createWorkspaceEventsBridge({
    transport,
    hostStreamPacer,
    streamPacerStore: workspaceStores.streamPacer,
    // 按 6072e9be6 恢复（LP-0811）：旧位置 assets/harness/ui/icons.js:255-262；同时判定 document.hidden 与 data-page-hidden="true"。
    isDocumentHidden: () => isWorkspaceDocumentHidden(),
    // 按 6072e9be6 恢复（LP-0024）：识别 PC 右侧可见侧边面板并与主会话共用可见跟随未读规则。
    isThreadVisible: threadId => isSideTabVisibleInReader(threadId),
    // 按 6072e9be6 恢复（LP-0844 / LP-0024）：旧位置 assets/harness/features/conversation/events.js:641-645,815
    // 读取主对话与可见侧边面板真实的底部跟随状态，滚离底部看历史时新轮次完成正确标未读。
    isFollowingMessages: threadId => {
      const sideHandle = resolveSidePaneHandle(threadId, { visibleOnly: true });
      if (sideHandle) return sideHandle.isFollowing();
      return typeof uiBridgeHandlers.isFollowingMessages === "function" ? uiBridgeHandlers.isFollowingMessages(threadId) : true;
    },
    onMarkVisibleThreadRead: threadId => {
      const sideHandle = resolveSidePaneHandle(threadId, { visibleOnly: true });
      if (sideHandle) {
        // 按 6072e9be6 恢复（LP-0024）：turn/completed 刚将本地 hasUnreadTurn 置为 false，贴底自动已读须传 force: true 才不跳过 /api/action/markRead。
        swallow(sideHandle.reportRead({ force: true }));
        return;
      }
      if (getSession().selectedThreadId === threadId) {
        // 对齐侧边面板：turn/completed 刚将本地 hasUnreadTurn 置为 false，主会话贴底自动已读同样须传 force: true 才不会被 hasUnreadState 短路吞掉。
        swallow(bundle.conversation.reportThreadRead(threadId, { force: true }));
      }
    },
    // 按 6072e9be6 恢复（LP-0091 / AGY-003）：旧位置 assets/harness/features/conversation/history.js:1349,1379 & session-reader.js:2415-2428；
    // 将服务端终态/回空闲事件同步派发给当前主会话面板与已挂载的右侧非主面板，经 handlePaneEvent 刷新 messageEditReady / editableMessage 并按指纹决定是否补读历史。
    onMainPaneEvent: (threadId, event) => {
      if (getSession().selectedThreadId !== threadId || !isTransportConnected() || foregroundReadsRetired) return;
      if (bundle.conversation.getLifecycleState().availability === "missing") return;
      const pending = bundle.conversation.handlePaneEvent(event);
      if (pending) swallow(pending);
    },
    onSidePaneEvent: (threadId, event) => {
      const sideHandle = resolveSidePaneHandle(threadId);
      if (!sideHandle?.handleEvent) return;
      const pending = sideHandle.handleEvent(event);
      if (pending) swallow(pending);
    },
    onSideThreadUnreadChanged: (threadId, unread, _reason, extra) => {
      const sidePatch = {
        unread,
        hasUnreadTurn: unread,
        ...(typeof extra?.running === "boolean" ? { running: extra.running } : {}),
      };
      reader.syncSideThreadState(threadId, sidePatch, { source: "event" });
      useReaderStore.getState().updateSideTabState(threadId, sidePatch, undefined, "event");
      workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
    },
    onThreadNameUpdated: (threadId, title) => {
      useReaderStore.getState().updateThreadTitleAcrossSessions(threadId, title, "event", transport.getAuthEpoch?.());
      reader.syncSideThreadState(threadId, { title }, { source: "event" });
    },
    onSideIdleReleased: threadId => {
      sidePresence.releaseThreadSidePresences(threadId);
      reader.syncSideThreadState(threadId, { displayStatus: null }, { source: "event" });
    },
    // 按 6072e9be6 恢复（LP-0023 / LP-0029 C2-1460 / LP-0555）：旧位置 assets/harness/features/conversation/conversation-pane.js:2707-2716
    // 原生推送侧边关闭事件时跨会话卸载标签、手机整页退回父会话，并对同父会话未关闭的存活侧边（桌面右侧侧边标签与手机整页侧边）触发重载。
    onRelatedThreadsChanged: (parentThreadId, closedIds, params) => {
      dispatchRelatedThreadsChangedInRuntime({
        parentThreadId,
        closedIds,
        params,
        selectedThreadId: getSession().selectedThreadId,
        relatedView: relatedSessionView,
        readerSessions: useReaderStore.getState().sessions,
        retireClosedSideThreads: (ids, opts) => swallow(retireClosedSideThreads(ids, opts)),
        invalidateRelatedMenu: parentId => uiBridgeHandlers.onRelatedThreadsInvalidated?.(parentId),
        reloadMainSideThread: threadId => swallow(bundle.conversation.reloadThread(threadId)),
        invalidateSideTabThread: threadId => recovery.invalidate(threadId),
      });
    },
    onUnauthorized: () => swallow(bundle.auth.handleUnauthorized()),
    onScheduleSidebarRefresh: () => sidebar.scheduleRefresh(),
    // 按 6072e9be6 恢复（LP-0844）：旧位置 assets/harness/features/conversation/events.js:304-325
    // 服务端推送 remote/conversationNaming 完成态时，除刷新侧栏外立即同步当前已打开会话（含侧边会话）标题与详情。
    onConversationNaming: params => {
      if (params.state !== "completed" || typeof params.threadId !== "string") return;
      const tid = params.threadId.trim();
      if (!tid) return;
      if (getSession().selectedThreadId === tid) {
        swallow(bundle.conversation.reloadThread(tid, { skipHistory: true }));
      } else if (targets().includes(tid)) {
        recovery.invalidate(tid);
      }
    },
    onReaderEvent: reader.handleReaderEvent,
    onWorkspaceChanged: watchId => {
      invalidateWorkspacePathsExist();
      reader.handleWorkspaceChanged(watchId);
    },
    // 按 6072e9be6 恢复（LP-0006）：服务端推送 skills/changed 时失效并通知重拉 Skill 补全目录，不误清模型缓存。
    onSkillsChanged: () => {
      swallow(bundle.composer.catalog.invalidateSkillCatalog());
    },
    // 按 6072e9be6 恢复（Wave 2：LP-0566 / LP-0851）：服务端推送 remote/scheduledMessagesChanged 时刷新当前会话定时消息列表。
    onScheduledMessagesChanged: threadId => {
      const targetId = threadId || getSession().selectedThreadId;
      if (targetId) swallow(scheduledMessages.reloadScheduledMessages(targetId));
    },
    onSettingsChanged: params => {
      late.sharedSettings?.handleSettingsEvent(params);
      swallow(sidebar.syncSharedPreferences());
    },
    onThreadDeleted: clearDeleted,
    // 按 6072e9be6 恢复（LP-0554）：旧位置 assets/harness/features/conversation/conversation-pane.js:1680-1705
    onThreadReverted: threadId => {
      bundle.conversation.handleThreadReverted(threadId);
    },
    // 按 6072e9be6 恢复（LP-0106）：吸收晚到回退回声后静默补读；cutIndex < 0 退回全量重选；Claude Frame 2 唤醒在途回执。
    onAbsorbedThreadRevertReload: threadId => swallow(bundle.conversation.reloadThread(threadId)),
    onForceSelectThread: threadId => swallow(bundle.conversation.selectAndLoadThread(threadId, { replaceHistory: true })),
    onWakeEditReceipt: () => swallow(bundle.recoverReceipts()),
    onMessageEditProgress: (threadId, stage) => messageEditBridge.applyMessageEditProgress(threadId, stage),
    onAbortIdleMessageEdit: (threadId, opts) => void messageEditBridge.abortIdleMessageEdit(threadId, opts),
    getActiveMessageEdit: () => messageEditBridge.getActiveMessageEdit(),
    onCancelMessageEdit: threadId => messageEditBridge.cancelMessageEdit(threadId),
    onEditMessageSettledByStream: params => bundle.composer.settleStreamConfirmedEditReceipt(params),
    // 按 6072e9be6 恢复（LP-0454）：审批/问答变更即时同步主侧栏、侧边标签与 AGY 队列引导态。
    onRequestsChanged: (threadId, requests, meta) => syncApprovalRequestViews(threadId, requests, meta),
    // 按 6072e9be6 恢复（LP-0148）：流式思考/回复/直发可见时经 sendSyncSatisfied 立即释放同步中。
    onLiveTurnActivity: threadId => {
      bundle.composer.tryReleaseSendSync(threadId);
    },
    onPendingMatchedByStream: info => bundle.composer.handleStreamMatchedPending(info),
    // 按 6072e9be6 恢复（LP-0054）：跨 queueEpoch 迟到非权威快照触发 needsReload 时立即补读权威队列。
    onReloadQueue: threadId => {
      swallow(bundle.approval.reloadQueue(threadId));
    },
    // 按 6072e9be6 恢复（LP-0101）：压缩生命周期事件统一驱动 receiveCompactionLifecycle 守卫。
    onCompactionLifecycle: (event, payload) => {
      bundle.conversation.receiveCompactionLifecycle(event, payload);
    },
    onStreamActivity: (_atMs, method) => {
      if (method !== "remote/reconnected") observeStreamActivity();
    },
    onConnectionFluctuation: reason => superviseStreamLoss(reason, false),
    // 按 6072e9be6 恢复（LP-0670）：交由 createWorkspaceStreamSupervisor 处理软重连连续游标无缝续接、异常诊断与 CLOSED 外层指数退避重建流。
    onDisconnected: (reason, params) => late.streamSupervisor?.handleDisconnected(reason, params) ?? true,
    onReconnected: params => {
      if (late.streamSupervisor) {
        void late.streamSupervisor.handleReconnected(params);
        return true;
      }
      return true;
    },
    onResyncThread: id => recovery.invalidate(id),
    onResyncAll: () => {
      invalidateWorkspacePathsExist();
      recovery.invalidate();
    },
    onNotice: showNotice,
  });
  late.events = eventsBridge;

  // 按 6072e9be6 恢复（LP-0670）：旧位置 assets/harness/features/session/lifecycle.js:229-354
  const streamSupervisor = createWorkspaceStreamSupervisor({
    getStream: () => stream,
    isTransportConnected: () => isTransportConnected(),
    isSoftReconnecting: () => Boolean(connectionReconnecting),
    isForegroundReadsRetired: () => Boolean(foregroundReadsRetired),
    setForegroundReadsRetired: value => {
      setForegroundReadsRetired(value);
    },
    isSelectedThreadReadIncomplete: () => {
      const st = readMainSessionState();
      const selectedId = getSession().selectedThreadId || st.selectedId;
      const slice = selectedId ? workspaceStores.threadLive.getState().byThreadId[selectedId] : undefined;
      return isWorkspaceSelectedThreadReadIncomplete({
        selectedThreadId: selectedId,
        creating: st.creating,
        slice,
        mainState: st,
        isSideThreadExpired: sideThreadExpired,
      });
    },
    isPageLeaving: () => Boolean(getPageLeaving()),
    isDocumentHidden: () => isWorkspaceDocumentHidden(),
    isSharedEventsAvailable: () => sharedEventsAvailable(),
    isAuthenticated: () => bundle.auth.getState().authenticated === true,
    getRequestSignal: () => bundle.auth.getRequestSignal(),
    getStreamRetry: () => streamRetry,
    setStreamRetry: handle => {
      setStreamRetry(handle);
    },
    getStreamBackoff: () => (typeof streamBackoff === "number" ? streamBackoff : 1000),
    setStreamBackoff: delayMs => {
      setStreamBackoff(delayMs);
    },
    observeStreamOpen,
    observeBackendAvailability,
    superviseStreamLoss,
    syncConnectionState,
    recoverOperations,
    invalidateRecovery: () => recovery.invalidate(),
    flushRecovery: () => recovery.flush(),
    restartStream: () => {
      eventsBridge.stop();
      eventsBridge.start();
    },
    recordDiagnostic: (name, fields) => recordRuntimeDiagnostic(name, fields),
  });
  late.streamSupervisor = streamSupervisor;

  // 将协议层动作注册表与会话生命周期宿主钩子装配到真实控制器，确保探活、轮询与页面恢复全链路可执行。
  registerActions({
    loadSidebar: (_cursor?: string | null, opts?: { readonly fresh?: boolean; readonly resourcePriority?: string }) =>
      sidebar.loadSidebar({
        fresh: opts?.fresh === true,
        resourcePriority: opts?.resourcePriority === "background" ? "background" : "foreground",
      }),
    reloadThread: () => bundle.conversation.reloadThread(getSession().selectedThreadId || readMainSessionState().selectedId || undefined),
    selectThread: (id: string) => bundle.conversation.selectAndLoadThread(id),
    loadModels: async (force?: boolean) => {
      if (force) await bundle.composer.clearCaches();
    },
    refreshSkillCatalog: async () => {
      await bundle.composer.clearCaches();
    },
    receive: (event: unknown) => recovery.deliver(event as RuntimeServerEvent, eventsBridge.receive),
    reconnectChangedAuthorization: () => bundle.auth.handleAuthorizationChanged(),
    requireAuthentication: () => {
      swallow(bundle.auth.handleUnauthorized());
    },
    syncSharedSettings: (value?: unknown) => {
      if (value) swallow(sidebar.syncSharedPreferences());
    },
    // 按 6072e9be6 恢复（LP-0454）：真实执行审批、主侧栏、侧边标签与编辑区同步，严禁登记空函数。
    renderApprovals: () => {
      syncApprovalRequestViews();
    },
    renderMessages: () => {
      const selectedId = getSession().selectedThreadId;
      if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
    },
    renderSidebar: () => {
      workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
    },
    scheduleMessages: () => {
      const selectedId = getSession().selectedThreadId;
      if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
    },
    updateComposer: () => {
      const selectedId = getSession().selectedThreadId;
      if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
      workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
    },
    resolvePending,
    retryConnectionRecovery: (opts?: Parameters<typeof retryConnectionRecovery>[0]) => retryConnectionRecovery(opts),
    shell: () => {
      workspaceStores.syncFromCoreState({ connected: isTransportConnected() });
    },
    // 按 6072e9be6 恢复（selection.js:557-612 & thread-deletion.js:89）：
    // 删除当前主会话或 showWelcome() 时，可写且 startNew !== false 须完整切回新建会话态（creating=true、显示项目/实例选择条、不抢焦、不关手机侧栏）；
    // 只读或 startNew === false 时停留在无选择条的纯欢迎空态，并清理关联视图、creating 与可选 #thread。
    showWelcome: (opts?: { readonly startNew?: boolean; readonly clearHash?: boolean }) => {
      const readOnly = Boolean(bundle.auth.getState().readOnly || session?.readOnly);
      const startNew = opts?.startNew !== false && !readOnly;
      setRelatedBackPending(false);
      setRelatedSessionView(null);
      if (startNew) {
        setSuppressAutomaticNewChat(false);
      }
      if (typeof uiBridgeHandlers.showWelcome === "function") {
        uiBridgeHandlers.showWelcome({ startNew, clearHash: opts?.clearHash === true });
        return;
      }
      workspaceStores.syncFromCoreState({ selectedThreadId: null });
      if (opts?.clearHash === true) {
        syncNewChatHash({ replace: true });
      }
    },
  });
  const notificationOpen = createNotificationOpenController({
    isAndroidContainer: () => isNativeAndroidContainer(hostDepsRef.current),
    isReady: () => {
      const authed = Boolean(session || bundle.auth.getState().authenticated);
      if (!authed || initialAuthenticationRequired || getPageLeaving()) return false;
      if (!hasBrowserDom()) return true;
      return Boolean(getMainPaneRef("prompt") || document.querySelector("#messages, .conversation-pane"));
    },
    showConversationPage: () => (uiBridgeHandlers.showConversationPage ? uiBridgeHandlers.showConversationPage() : true),
    selectThread: threadId =>
      uiBridgeHandlers.selectNotificationThread ? uiBridgeHandlers.selectNotificationThread(threadId) : bundle.conversation.selectAndLoadThread(threadId),
    notice: showNotice,
  });
  late.notificationOpen = notificationOpen;

  // 按 6072e9be6 恢复（LP-0013 / LP-0141 C2-0723）：旧位置 assets/harness/features/session/related.js:135,555,770 与 features/conversation/selection-state.js:34
  const syncMainSidePresenceFromHooks = (leaving = false) => {
    const selectedId = getSession().selectedThreadId ?? readMainSessionState().selectedId ?? null;
    const thread = selectedId ? ((workspaceStores.threadLive.getState().byThreadId[selectedId]?.thread as Record<string, unknown> | null) ?? null) : null;
    sidePresence.syncMainSidePresence({ threadId: selectedId, thread, leaving: leaving === true });
    sidePresence.syncAllSidePresences(leaving === true);
  };
  const relatedHooks = createWorkspaceRelatedSessionHostHooks({
    getSelectedThreadId: () => getSession().selectedThreadId ?? readMainSessionState().selectedId ?? null,
    getThread: id => (workspaceStores.threadLive.getState().byThreadId[id]?.thread as Record<string, unknown> | null) ?? null,
    selectThread: (id, opts) => {
      setRelatedBackPending(false);
      if (opts && "relatedView" in opts && opts.relatedView === null) {
        setRelatedSessionView(null);
      }
      return bundle.conversation.selectAndLoadThread(id, { replaceHistory: opts?.replaceHistory === true });
    },
    showWelcome: opts => {
      setRelatedBackPending(false);
      setRelatedSessionView(null);
      if (typeof uiBridgeHandlers.showWelcome === "function") {
        uiBridgeHandlers.showWelcome({ startNew: false, clearHash: opts?.clearHash === true });
      } else {
        workspaceStores.syncFromCoreState({ selectedThreadId: null });
      }
      if (opts?.clearHash === true) {
        syncNewChatHash({ replace: true });
      }
    },
    retryConnectionRecovery: () => void retryConnectionRecovery(),
    setSuppressAutomaticNewChat,
    syncSideThreadPresence: syncMainSidePresenceFromHooks,
    threadOwnedElsewhere,
    clearSessionMenu: () => setProtocolShellHooks({ sessionMenu: null }),
    onNotice: showNotice,
    // 按 6072e9be6 恢复（LP-0088）：手机整页临时侧边 404/410 过期时同步写入 threadLiveStore 且保留已有正文。
    onRetireExpiredSideThread: (id, meta) => {
      workspaceStores.threadLive.getState().ingestThreadMeta(id, { ...meta, updatedAt: Date.now() });
    },
  });
  registerRelatedSessionHooks({
    clearMissingThreadSelection: relatedHooks.clearMissingThreadSelection,
    returnToParentSession: relatedHooks.returnToParentSession,
    syncRelatedSessionLayout: relatedHooks.syncRelatedSessionLayout,
    syncThreadHash: relatedHooks.syncThreadHash,
    getThread: relatedHooks.getThread,
    onRetireExpiredSideThread: relatedHooks.onRetireExpiredSideThread,
  });

  const { pendingHooks, historyHooks, goalSubmissionController, applyWithdrawnQueuedMessageDraftSafely } = registerProtocolConversationHostHooks({
    bundle,
    sidebar,
    transport,
    messageEditBridge,
    getRecoveryScope: resolveRecoveryScope,
    setRecoveryScope: scope => {
      currentRecoveryScope = scope;
    },
    focusPromptEditor: () => {
      uiBridgeHandlers.focusPromptEditor?.();
    },
    showNotice,
    confirmAction: (title, body, label, danger, kind) => protocolUiHooks.confirmAction(title, body, label, danger, kind ?? "goal"),
    notifyFailedRecoveries: notifyFailedRecoveryListeners,
    onApplyWithdrawnDraft: (threadId, draft, opts) => {
      uiBridgeHandlers.onApplyWithdrawnDraft?.(threadId, draft, opts);
    },
  });
  late.pendingHooks = pendingHooks;
  const reloadRuntimeThread = async (tid: string, opts?: { readonly force?: boolean }) => {
    const safeId = typeof tid === "string" ? tid.trim() : "";
    if (!safeId) return bundle.conversation.reloadThread();
    if (getSession().selectedThreadId === safeId) {
      return opts?.force ? bundle.conversation.selectAndLoadThread(safeId) : bundle.conversation.reloadThread(safeId);
    }
    const sideHandle = resolveSidePaneHandle(safeId);
    if (sideHandle?.reloadThread) return sideHandle.reloadThread();
    if (targets().includes(safeId)) {
      const sidePane = createConversationController({
        onHistoryCommitted: (threadId: string) => late.events?.replayHeldDeltas(threadId) ?? false,
        transport: conversationTransport,
        paneKind: "side",
        initialThreadId: safeId,
      });
      try {
        return await sidePane.reloadThread(safeId);
      } finally {
        sidePane.dispose();
      }
    }
    return undefined;
  };
  bundle.approval.setQueueRuntimeHooks({
    onNotice: showNotice,
    confirmAction: (title, body, label, danger, kind) => protocolUiHooks.confirmAction(title, body, label, danger, kind ?? "queue"),
    getDeviceId: () => bundle.auth.getState().deviceId || session?.device?.id || "",
    getRecoveryScope: resolveRecoveryScope,
    getSelectedThreadId: () => getSession().selectedThreadId,
    onReloadThread: tid => reloadRuntimeThread(tid),
    onScheduleReload: tid => {
      void reloadRuntimeThread(tid).catch(() => {});
    },
    onClearThreadUnread: tid => {
      clearThreadUnreadAfterSend(tid, {
        scope: resolveRecoveryScope() || undefined,
        pane: getMainConversationPane(),
        onChanged: () => workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 })),
      });
    },
    onRequestsChanged: (tid, reqs) => syncApprovalRequestViews(tid, reqs),
  });
  // 按 6072e9be6 恢复（LP-0492 / LP-0568 ～ LP-0572 / LP-0597 / LP-0651）：将生产 composerController 接线到统一的未读清理、新建跳转、原位编辑交接、目标与队列回执回调。
  bundle.composer.setRuntimeHooks({
    onNotice: showNotice,
    onClearThreadUnread: (tid, scope) => {
      clearThreadUnreadAfterSend(tid, {
        scope,
        pane: getMainConversationPane(),
        onChanged: () => workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 })),
      });
    },
    onSelectCreatedThread: tid => pendingHooks.selectCreatedThread(tid),
    onReloadThread: (tid, opts) => reloadRuntimeThread(tid, opts),
    // 按 6072e9be6 恢复（LP-0293）：回执恢复与编辑原位切换统一单源经 pendingHooks -> bundle.conversation.applyAcceptedMessageEdit。
    onApplyAcceptedMessageEdit: params => pendingHooks.applyAcceptedMessageEdit(params),
    onCancelMessageEdit: threadId => pendingHooks.cancelMessageEdit(threadId),
    onApplyGoalComposerReceipt: (record, receipt, opts) => goalSubmissionController.applyGoalComposerReceipt(record, receipt, opts),
    onAutoRestoreDraft: (tid, nextDraft, record) =>
      uiBridgeHandlers.onAutoRestoreDraft?.(
        tid,
        nextDraft as unknown as Readonly<Record<string, unknown>>,
        record as unknown as Readonly<Record<string, unknown>>,
      ) ?? "inactive",
    // 用户要求（AC-R2-10）：多标签页更换授权触发 RecoveryAuthorizationError 时自动重拉 /api/session 同步最新设备身份。
    onAuthorizationChanged: () => swallow(bundle.auth.handleAuthorizationChanged()),
    queueHooks: {
      confirmQueuedSteerDisplay: (tid, mid, res) => pendingHooks.confirmQueuedSteerDisplay(tid, mid, res),
      applyWithdrawnQueuedMessageDraft: (tid, res, opts) =>
        applyWithdrawnQueuedMessageDraftSafely(tid, res as Record<string, unknown> | null | undefined, opts),
      applyQueueReorderResult: (tid, res, readVersion) => pendingHooks.applyQueueReorderResult(tid, res, readVersion),
      reloadQueue: tid => bundle.approval.reloadQueue(tid),
      checkQueuedMessageEdit: (tid, editId) => pendingHooks.checkQueuedMessageEdit(tid, editId),
      completeQueuedEditAction: (action, payload, res) => pendingHooks.completeQueuedEditAction(action, payload, res),
      finishQueuedMessageEdit: edit => pendingHooks.finishQueuedMessageEdit(edit),
    },
  });

  // 按 6072e9be6 恢复（LP-0002 / LP-0014 / LP-0015 / LP-0016 / LP-0096）：在唯一总装位置登记全部会话生命周期宿主回调，杜绝空跑。
  const sessionLifecycleHooks = createWorkspaceSessionLifecycleHostHooks({
    recoverWorkspace: refresh => {
      const allowed = shouldRunWorkspaceRecovery({
        authenticated: bundle.auth.getState().authenticated,
        pageLeaving: getPageLeaving(),
        documentHidden: isWorkspaceDocumentHidden(),
        streamReadyState: stream?.readyState,
        refresh,
      });
      if (!allowed) return;
      if (refresh) httpRecoveryAllowed = true;
      recoverOperations();
      if (refresh) recovery.invalidate();
      else recovery.flush();
    },
    loadSessionInstances: () => instanceCatalog.refresh(true),
    // 按 6072e9be6 恢复（LP-0674）：旧位置 assets/harness/features/session/login.js:664-670,759-765
    // 运行期或初始化期断线切入连接恢复视图（401 走重新鉴权），不再仅弹 Toast 滞留故障页面。
    handleInitialConnectionError: (error: unknown) => {
      const code =
        (error as { readonly code?: number; readonly status?: number } | null | undefined)?.code ??
        (error as { readonly status?: number } | null | undefined)?.status;
      if (code === 401) {
        swallow(bundle.auth.handleUnauthorized(error));
        return;
      }
      bundle.auth.showConnectionRecovery(error);
    },
    showConnectionRecovery: (error: unknown) => {
      bundle.auth.showConnectionRecovery(error);
    },
    syncAppearanceThemeControls: () => workspaceStores.theme.getState().syncFromDom(),
    clearPrivateInputs: async options => {
      const clearHandler = createWorkspaceClearPrivateInputsHandler({
        composer: bundle.composer,
        sidebar,
        recoveryStore: protocolRecoveryStore,
        clearRecoveryScope: () => {
          currentRecoveryScope = null;
        },
      });
      const authSnap = bundle.auth.getState();
      await clearHandler({
        persisted: options?.persisted !== false,
        context: {
          reason: "auth-changed",
          authEpoch: authSnap.authEpoch + 1,
          previousScope: authSnap.authScope || resolveRecoveryScope() || "",
          preserveDrafts: false,
        },
      });
      if (options?.persisted !== false) {
        workspaceStores.receipt.getState().resetForAuthChange(authSnap.authEpoch + 1);
      }
    },
    restorePrivateInputs: async (latest, options) => {
      await pendingHooks.restorePrivateInputs(latest, options);
    },
    restoreSmallInputRecoveries: () => {
      swallow(bundle.recoverReceipts());
    },
    rememberCurrentDraft: () => {
      uiBridgeHandlers.rememberCurrentDraft?.();
    },
    // 按 6072e9be6 恢复（LP-0208）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3878
    isSelectedThreadReadIncomplete: () => {
      const st = readMainSessionState();
      const selectedId = getSession().selectedThreadId || st.selectedId;
      const slice = selectedId ? workspaceStores.threadLive.getState().byThreadId[selectedId] : undefined;
      return isWorkspaceSelectedThreadReadIncomplete({
        selectedThreadId: selectedId,
        creating: st.creating,
        slice,
        mainState: st,
        isSideThreadExpired: sideThreadExpired,
      });
    },
    isSideThreadExpired: sideThreadExpired,
    resetMessages: historyHooks.resetMessages,
    flushPendingTranscriptPersists: () => {
      // 按 6072e9be6 恢复（LP-0582）：挂起/离页立即冲刷 60ms 延迟写盘队列并落盘当前终态轮次。
      bundle.conversation.flushPendingTranscriptPersists();
      historyHooks.rememberTranscript();
    },
    rememberTranscript: (opts?: { readonly deferPersist?: boolean }) => {
      bundle.conversation.rememberTranscriptSnapshot(getSession().selectedThreadId, { deferPersist: opts?.deferPersist === true });
      historyHooks.rememberTranscript(opts);
    },
    // 按 6072e9be6 恢复（LP-0129）：旧位置 assets/harness/features/goal/status.js:99-106
    // 续查按 threadId 持久化在 sessionStorage 的同设备 pending 目标操作回执。
    resumePendingGoalEditReceipts: () => {
      resumeProtocolPendingGoalEditReceipts({
        requestApi: (path, payload, idempotencyKey) =>
          transport.request(path, {
            method: payload === undefined ? "GET" : "POST",
            body: payload,
            ...(idempotencyKey ? { idempotencyKey } : {}),
            resourcePriority: "background",
          }),
        getDeviceId: () => bundle.auth.getState().deviceId || session?.device?.id || "",
        getThread: tid => (workspaceStores.threadLive.getState().byThreadId[tid]?.thread as { readonly id?: string; readonly goal?: unknown } | null) ?? null,
        isOnline: tid => {
          const slice = workspaceStores.threadLive.getState().byThreadId[tid];
          return backendConnected(slice?.thread || { id: tid }) && isTransportConnected();
        },
        isReadOnly: tid => bundle.auth.getState().readOnly === true || getSession().readOnly === true || threadReadOnly(tid),
        applyGoalUpdate: (tid, updatedGoal) => {
          workspaceStores.threadLive.getState().ingestThreadMeta(tid, { goal: updatedGoal, updatedAt: Date.now() });
        },
        reloadThread: tid => bundle.conversation.reloadThread(tid),
        confirm: (title, body, confirmLabel, danger) => protocolUiHooks.confirmAction(title, body, confirmLabel, danger, "goal"),
        onNotice: showNotice,
      });
      swallow(bundle.recoverReceipts());
    },
    invalidateFileMenuCapabilities: () => {
      invalidateWorkspacePathsExist();
      reader.handleWorkspaceChanged();
    },
    cancelPendingFileContextMenu: () => {
      workspaceStores.closeTopReactOverlay("lifecycle");
    },
    scheduleRelatedSessionCheck: () => {
      swallow(bundle.conversation.reloadThread());
    },
    resetRelatedSessions: options => {
      resetRelatedSessionsState({ ...options, clearSessionMenu: () => setProtocolShellHooks({ sessionMenu: null }) });
    },
    scheduleRelatedOperationCheck: () => {
      swallow(bundle.recoverReceipts());
    },
    checkThreadDeletion: (record, options) => sidebar.checkThreadDeletion(record, options),
    // 按 6072e9be6 恢复（LP-0102）：旧位置 assets/harness/features/composer/claude-usage.js:680,1016；
    // 接通 session-lifecycle-hooks 的 syncClaudeUsage / resetClaudeUsage 到前端额度控制器，保证切前台恢复自动刷新与登出/切授权中止在途请求。
    syncClaudeUsage: () => {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent("elves:sync-claude-usage"));
      }
    },
    resetClaudeUsage: options => {
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent(ELVES_RESET_CLAUDE_USAGE_EVENT, { detail: options }));
      }
    },
    // 按 6072e9be6 恢复（LP-0192）：旧位置 assets/harness/features/sidebar/list.js:1149-1167,2078-2097 & scripts/session-active-sync.test.mjs:338；
    // 隐藏态跳过侧栏 DOM 重排仅同步未读角标并写入 #sidebar-content 延后标记，回前台经 flushDeferredSidebarRender 携带 projectionOnly 一次性补绘。
    renderSidebar: opts => {
      const hiddenCtrl = createSidebarHiddenRenderController({
        getDocument: () => (typeof document !== "undefined" ? document : null),
        getRoot: () => (typeof document !== "undefined" ? (document.getElementById("sidebar-content") as DeferredSidebarRootElement | null) : null),
        onHiddenSync: () => {
          if (!opts?.projectionOnly) {
            swallow(sidebar.loadSidebar({ fresh: false, resourcePriority: "background" }));
          }
        },
        onRender: ({ projectionOnly }) => {
          if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
            window.dispatchEvent(new CustomEvent(ELVES_FLUSH_DEFERRED_SIDEBAR_EVENT, { detail: { projectionOnly } }));
          }
          workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
          if (!projectionOnly) {
            swallow(sidebar.loadSidebar({ fresh: false, resourcePriority: "background" }));
          }
        },
      });
      hiddenCtrl.requestRender({ projectionOnly: opts?.projectionOnly === true });
    },
    drainPendingNotificationOpen: notificationOpen.drainPending,
    setPendingNotificationOpen: value => notificationOpen.setPending(typeof value === "string" ? value : null),
    // 按 6072e9be6 恢复（LP-0600）：旧位置 assets/harness/features/goal/composer.js:125-143；恢复目标恢复记录与草稿。
    restoreGoalComposerDrafts: () => {
      restoreGoalComposerRecoveries();
      restoreGoalComposerDrafts({
        deviceId: bundle.auth.getState().deviceId || session?.device?.id || "",
        activePending: protocolPending,
        storeDraft: (key, draft) => {
          swallow(bundle.composer.saveDraft(key.startsWith("new:") ? null : key, draft));
        },
      });
    },
    isDesktopClient: () => isNativeDesktopClient(hostDepsRef.current),
    getRecoveryScope: resolveRecoveryScope,
    requestSidePresence: payload => transport.request("/api/read/sidePresence", { method: "POST", body: payload, resourcePriority: "background" }),
  });
  registerSessionLifecycleHooks({
    recoverWorkspace: sessionLifecycleHooks.recoverWorkspace,
    loadSessionInstances: sessionLifecycleHooks.loadSessionInstances,
    handleInitialConnectionError: sessionLifecycleHooks.handleInitialConnectionError,
    showConnectionRecovery: sessionLifecycleHooks.showConnectionRecovery,
    closeActiveMediaPreviews: sessionLifecycleHooks.closeActiveMediaPreviews,
    syncAppearanceThemeControls: sessionLifecycleHooks.syncAppearanceThemeControls,
    cancelAllQuestionAutoAdvance: sessionLifecycleHooks.cancelAllQuestionAutoAdvance,
    resetClaudeUsage: sessionLifecycleHooks.resetClaudeUsage,
    syncClaudeUsage: sessionLifecycleHooks.syncClaudeUsage,
    syncComposerMetrics: sessionLifecycleHooks.syncComposerMetrics,
    clearPrivateInputs: sessionLifecycleHooks.clearPrivateInputs,
    restorePrivateInputs: sessionLifecycleHooks.restorePrivateInputs,
    restoreSmallInputRecoveries: sessionLifecycleHooks.restoreSmallInputRecoveries,
    rememberDraft: sessionLifecycleHooks.rememberDraft,
    resetComposerMetrics: sessionLifecycleHooks.resetComposerMetrics,
    closeContextUsageTip: sessionLifecycleHooks.closeContextUsageTip,
    promptSelection: sessionLifecycleHooks.promptSelection,
    focusPromptEditor: sessionLifecycleHooks.focusPromptEditor,
    syncHistoryButtons: sessionLifecycleHooks.syncHistoryButtons,
    selectedThreadReadIncomplete: sessionLifecycleHooks.selectedThreadReadIncomplete,
    resetMessages: sessionLifecycleHooks.resetMessages,
    flushPendingTranscriptPersists: sessionLifecycleHooks.flushPendingTranscriptPersists,
    rememberTranscript: sessionLifecycleHooks.rememberTranscript,
    restoreGoalComposerDrafts: sessionLifecycleHooks.restoreGoalComposerDrafts,
    resumePendingGoalEditReceipts: sessionLifecycleHooks.resumePendingGoalEditReceipts,
    invalidateFileMenuCapabilities: sessionLifecycleHooks.invalidateFileMenuCapabilities,
    cancelPendingFileContextMenu: sessionLifecycleHooks.cancelPendingFileContextMenu,
    stopActivityTimer: sessionLifecycleHooks.stopActivityTimer,
    syncActivityTimer: sessionLifecycleHooks.syncActivityTimer,
    finishQueueDrag: sessionLifecycleHooks.finishQueueDrag,
    scheduleRelatedSessionCheck: sessionLifecycleHooks.scheduleRelatedSessionCheck,
    resetRelatedSessions: sessionLifecycleHooks.resetRelatedSessions,
    scheduleRelatedOperationCheck: sessionLifecycleHooks.scheduleRelatedOperationCheck,
    applyWorkspaceWindowMode: sessionLifecycleHooks.applyWorkspaceWindowMode,
    installSessionWindowTitleSync: sessionLifecycleHooks.installSessionWindowTitleSync,
    syncSideThreadPresence: sessionLifecycleHooks.syncSideThreadPresence,
    flushDeferredSidebarRender: sessionLifecycleHooks.flushDeferredSidebarRender,
    checkThreadDeletion: sessionLifecycleHooks.checkThreadDeletion,
    warmMarkdownRenderer: sessionLifecycleHooks.warmMarkdownRenderer,
    syncSessionActiveAnimations: sessionLifecycleHooks.syncSessionActiveAnimations,
    drainPendingNotificationOpen: sessionLifecycleHooks.drainPendingNotificationOpen,
    setPendingNotificationOpen: sessionLifecycleHooks.setPendingNotificationOpen,
  });
  late.sessionLifecycleHooks = sessionLifecycleHooks;
  // 按 6072e9be6 恢复（LP-0015 / LP-0016）：若协议层已持有 session 快照（如二次装配或同步恢复），立即应用独立窗口模式并安装标题同步。
  if (session) {
    sessionLifecycleHooks.applyWorkspaceWindowMode?.();
    sessionLifecycleHooks.installSessionWindowTitleSync?.();
  }

  // 按 6072e9be6 恢复（LP-0017）：登记 protocol/sidebar/list.ts 全部 8 个侧栏优先与草稿保护回调。
  const sidebarListPriorityHooks = createWorkspaceSidebarListPriorityHostHooks({
    getActivePopup: () =>
      workspaceStores.sidebar.getState().priorityDemotionState.popupOpenInSidebar ? (workspaceStores.overlay.getState().stack.at(-1) ?? true) : null,
    renderSidebar: () => {
      workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 }));
    },
    threadHasUnsentDraft: id => {
      if (!id) return false;
      if (uiBridgeHandlers.hasUnsentDraft) return uiBridgeHandlers.hasUnsentDraft(id);
      return readStoredThreadHasUnsentDraft(id, resolveRecoveryScope());
    },
    getScope: resolveRecoveryScope,
    copyText: async text => {
      if (!text) return false;
      const ok = await copyTextToClipboard(text, { silent: true }).catch(() => false);
      showNotice(ok ? "已复制" : "无法复制，请手动选择内容。", !ok);
      return Boolean(ok);
    },
    applicationIcon: target => {
      const id = typeof target === "string" ? target : target?.target;
      if (id === "fileManager") return bundle.auth.getState().sessionSnapshot?.openInExplorerIcon ?? null;
      return typeof target?.icon === "string" ? target.icon : null;
    },
    reconcileSelectedThread: () => sidebar.reconcileSelectedThread(),
    markVisibleThreadRead: id => {
      const targetId = id || getSession().selectedThreadId;
      return targetId ? bundle.conversation.reportThreadRead(targetId) : Promise.resolve({ reported: false, suppressed: true });
    },
  });
  registerSidebarListPriorityHooks({
    getActivePopup: sidebarListPriorityHooks.getActivePopup,
    renderSidebar: sidebarListPriorityHooks.renderSidebar,
    threadHasUnsentDraft: sidebarListPriorityHooks.threadHasUnsentDraft,
    copyText: sidebarListPriorityHooks.copyText,
    copySessionId: sidebarListPriorityHooks.copySessionId,
    applicationIcon: sidebarListPriorityHooks.applicationIcon,
    reconcileSelectedThread: sidebarListPriorityHooks.reconcileSelectedThread,
    markVisibleThreadRead: sidebarListPriorityHooks.markVisibleThreadRead,
  });

  const resolveActiveSideView = (threadId: string) => {
    const snap =
      deletingThreadSnapshot?.threadId === threadId
        ? deletingThreadSnapshot.thread
        : (workspaceStores.threadLive.getState().byThreadId[threadId]?.thread ?? null);
    if (!snap || snap.viewKind !== "side") return null;
    const parentThreadId = typeof snap.parentThreadId === "string" ? snap.parentThreadId : "";
    const openedFromThreadId = typeof snap.openedFromThreadId === "string" ? snap.openedFromThreadId : parentThreadId;
    if (!parentThreadId && !openedFromThreadId) return null;
    return { kind: "side", threadId, parentThreadId, openedFromThreadId };
  };
  // 按 6072e9be6 恢复（LP-0018）：旧位置 assets/harness/features/sidebar/thread-deletion.js:93-123
  const threadDeletionHooks = createWorkspaceThreadDeletionHostHooks({
    composer: bundle.composer,
    getCurrentDeviceId: () => bundle.auth.getState().deviceId || session?.device?.id || "",
    getRecoveryScope: () => privateInputScope(session) || bundle.auth.getState().authScope || bundle.auth.getState().deviceId || null,
    getSelectedThreadId: () => getSession().selectedThreadId,
    getActiveSideView: resolveActiveSideView,
    isParentThreadDeleted: parentId => workspaceStores.sidebar.getState().isThreadDeleted(parentId, bundle.auth.getState().deviceId || undefined),
    returnToParentSession: parentId => bundle.conversation.selectAndLoadThread(parentId),
    onNotice: showNotice,
  });
  registerThreadDeletionHostHooks({
    deleteDraft: threadDeletionHooks.deleteDraft,
    clearFailedRecoveriesForThread: threadDeletionHooks.clearFailedRecoveriesForThread,
    getRecoveryScope: threadDeletionHooks.getRecoveryScope,
    persistSmallInputRecoveries: threadDeletionHooks.persistSmallInputRecoveries,
    persistQueuedEditDraft: threadDeletionHooks.persistQueuedEditDraft,
    persistQueuedEdits: threadDeletionHooks.persistQueuedEdits,
    persistGoalComposerRecoveries: threadDeletionHooks.persistGoalComposerRecoveries,
    cancelPromptOptimizationsForThread: threadDeletionHooks.cancelPromptOptimizationsForThread,
    getCurrentDeviceId: threadDeletionHooks.getCurrentDeviceId,
    getSelectedThreadId: threadDeletionHooks.getSelectedThreadId,
    getActiveSideView: threadDeletionHooks.getActiveSideView,
    isParentThreadDeleted: threadDeletionHooks.isParentThreadDeleted,
    returnToParentSession: threadDeletionHooks.returnToParentSession,
  });

  // 按 6072e9be6 恢复（LP-0642 / LP-0645 / LP-0646 / LP-0647 / LP-0649）：向 approvalController 注入队列通知、引导清未读/重读与排队编辑恢复运行时钩子。
  bundle.approval.setQueueRuntimeHooks({
    onNotice: showNotice,
    onClearThreadUnread: tid => {
      clearThreadUnreadAfterSend(tid, {
        scope: resolveRecoveryScope(),
        pane: getMainConversationPane(),
        onChanged: () => workspaceStores.sidebar.setState(s => ({ revision: s.revision + 1 })),
      });
    },
    onReloadThread: tid => bundle.conversation.reloadThread(tid),
    getRecoveryScope: resolveRecoveryScope,
    getRecoveryGeneration: () => bundle.auth.getState().authEpoch ?? workspaceStores.receipt.getState().authEpoch ?? 0,
    getSelectedThreadId: () => getSession().selectedThreadId,
    getDeviceId: () => bundle.auth.getState().deviceId || getSession().deviceId || session?.device?.id || "",
    isBackendOnline: tid => {
      const slice = workspaceStores.threadLive.getState().byThreadId[tid];
      return backendConnected(slice?.thread || tid) && isTransportConnected();
    },
    isThreadReadOnly: tid => bundle.auth.getState().readOnly === true || getSession().readOnly === true || threadReadOnly(tid),
    supportsQueueEditRecovery: tid => {
      const slice = workspaceStores.threadLive.getState().byThreadId[tid];
      return caps().queueEditRecovery === true || queueCapability("queueEditRecovery", tid, slice?.thread);
    },
    confirmAction: (title, body, confirmLabel, danger, kind) => protocolUiHooks.confirmAction(title, body, confirmLabel, danger, kind),
    onFocusPromptEditor: () => {
      uiBridgeHandlers.focusPromptEditor?.();
    },
    onRefreshComposer: () => {
      const selectedId = getSession().selectedThreadId;
      if (selectedId) workspaceStores.threadLive.getState().touchThread(selectedId);
    },
    onRequestsChanged: (tid, requests) => {
      syncApprovalRequestViews(tid, requests);
    },
  });

  const scheduledMessages = createScheduledMessageController({
    callJson: (apiPath, body, opts) =>
      conversationTransport.requestJson(apiPath, body, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
        ...(opts?.resourcePriority ? { resourcePriority: opts.resourcePriority } : {}),
      }),
    randomId: conversationTransport.randomId,
    isConnected: () => isTransportConnected() && getSession().connected !== false,
    isHidden: () => isWorkspaceDocumentHidden(),
    isPageLeaving: () => Boolean(getPageLeaving()),
    isSupported: () => caps().scheduledMessages === true,
    isWithdrawalSupported: () => caps().scheduledMessageWithdrawal === true,
    // 按 6072e9be6 恢复（LP-0866 C5-0030）：前端同步读取服务端声明的 scheduledMessageEditing 能力位。
    isEditingSupported: () => caps().scheduledMessageEditing === true,
    isReadOnly: tid => bundle.auth.getState().readOnly === true || getSession().readOnly === true || (tid ? threadReadOnly(tid) : false),
    isBusyOrLocked: tid => {
      const receiptState = workspaceStores.receipt.getState();
      const targetId = typeof tid === "string" ? tid.trim() : "";
      if (!targetId) return false;
      const targetKey = buildReceiptTargetKey({ threadId: targetId });
      const pending =
        receiptState.getPendingForTarget(MAIN_RECEIPT_OWNER_KEY, targetKey) ?? receiptState.getPendingForTarget(sideReceiptOwnerKey(targetId), targetKey);
      return Boolean(pending && pending.state !== "failed");
    },
    getSelectedThreadId: () => getSession().selectedThreadId,
    getAuthScope: () => bundle.auth.getState().authScope || resolveRecoveryScope() || "",
    getDeviceId: () => bundle.auth.getState().deviceId || getSession().deviceId || session?.device?.id || "",
    getSelectionToken: () => readMainSessionState().selectionToken ?? null,
    getAuthConnectionKey: () => JSON.stringify([bundle.auth.getState().authScope || bundle.auth.getState().deviceId || "", getNativeConnectionVersion()]),
    isSideThreadActive: tid => Boolean(resolveActiveSideView(tid)),
    getScopeKey: () =>
      JSON.stringify([
        bundle.auth.getState().authScope || bundle.auth.getState().deviceId || "",
        getNativeConnectionVersion(),
        getSession().selectedThreadId ?? null,
        Number(readMainSessionState().selectionVersion ?? 0),
      ]),
    getThreadRevision: tid => {
      const raw = (workspaceStores.threadLive.getState().byThreadId[tid]?.thread as { readonly scheduledMessageRevision?: unknown } | undefined)
        ?.scheduledMessageRevision;
      return typeof raw === "number" && Number.isSafeInteger(raw) ? raw : -1;
    },
    // 用户要求（AC-R2-05）：撤回定时消息前强制落盘共享 IndexedDB recoveryStore；换授权触发重连自愈，结果未知登记待核对回执。
    recoveryStore: protocolRecoveryStore,
    onAuthorizationChanged: () => swallow(bundle.auth.handleAuthorizationChanged()),
    onRegisterPendingWithdrawal: record => {
      try {
        savePending(record);
        swallow(resolvePending(record));
      } catch {
        installReceipt(record);
      }
    },
    onNotice: showNotice,
    onSummaryUpdated: (tid, summary, revision) => {
      workspaceStores.threadLive.getState().ingestThreadMeta(tid, {
        scheduledMessageSummary: summary,
        scheduledMessageRevision: revision,
        updatedAt: Date.now(),
      });
    },
  });

  const connectionLifecycle = {
    probeConnectionRecovery,
    refreshConnectionFromIndicator,
    beginConnectionGrace,
    beginOfflineConnectionGrace,
    clearConnectionGrace,
    scheduleFastRecoveryProbe,
    startConnectionPoll,
    stopConnectionPoll,
    syncConnectionState,
    syncConnectionForActiveBackend,
    readIndicatorSnapshot: readConnectionIndicatorSnapshot,
  };

  return {
    transport,
    ...bundle,
    sidebar,
    scheduledMessages,
    reader,
    sharedSettings,
    instanceCatalog,
    eventsBridge,
    messageEditBridge,
    connectionLifecycle,
    recovery,
    notificationOpen,
    sidePresence,
    retireClosedSideThreads,
    runtimeUiBridge,
    showConversationPage: () => uiBridgeHandlers.showConversationPage?.(),
    openNativeProject: (projectId: string) =>
      typeof uiBridgeHandlers.openNativeProject === "function" ? uiBridgeHandlers.openNativeProject(projectId) : undefined,
    hasOpenNativeProjectHandler: () => typeof uiBridgeHandlers.openNativeProject === "function",
    getUiSelectionVersion: () =>
      typeof uiBridgeHandlers.getSelectionVersion === "function"
        ? uiBridgeHandlers.getSelectionVersion()
        : Number(readMainSessionState().selectionVersion ?? 0),
    manuallyResolveGoalComposer: goalSubmissionController.manuallyResolveGoalComposer,
    cancelStreamRetry: streamSupervisor.cancelRetry,
  };
}

export type WorkspaceRuntimeControllers = ReturnType<typeof createRuntimeAssembly>;

function useWorkspaceRuntimeSubscriptions(
  controllers: WorkspaceRuntimeControllers,
  hostDepsRef: MutableRefObject<WorkspaceHostDeps>,
  setAuthState: Dispatch<SetStateAction<AuthControllerState>>,
  setIndicatorSnapshot: (next: ConnectionIndicatorSnapshot) => void,
) {
  useEffect(() => {
    const unsubAuth = controllers.auth.subscribe(setAuthState);
    const unsubInstances = controllers.instanceCatalog.subscribe();
    let previousSettings = controllers.sharedSettings.getSnapshot();
    const unsubModels = controllers.sharedSettings.subscribe(change => {
      const snapshot = controllers.sharedSettings.getSnapshot();
      const sameScope = snapshot.scope && previousSettings.scope === snapshot.scope;
      const restarted = sameScope && previousSettings.epoch && snapshot.epoch && previousSettings.epoch !== snapshot.epoch;
      previousSettings = snapshot;
      if (restarted) {
        // 同一授权的服务换代只软失效，核对新目录期间保留可用菜单。
        controllers.composer.invalidateModelCatalog(null, false);
      } else if (change.instance && change.modelCatalogChanged !== false) {
        controllers.composer.invalidateModelCatalog(change.instanceId);
      }
      // 按 6072e9be6 恢复（LP-0722）：旧位置 assets/harness/features/settings/shared.js:155,345-352；
      // 实例 Skill 目录变化或跨实例 skills 变更时仅失效输入区 '/' Skill 目录，绝不调用 clearCaches 中止模型在途请求或清空 dirtyModels。
      if (change.skillsChanged || (change.instance && change.skillCatalogChanged !== false)) {
        swallow(controllers.composer.catalog.invalidateSkillCatalog());
      }
    });
    const unsubIndicator = subscribeConnectionIndicator(setIndicatorSnapshot);
    setIndicatorSnapshot(readConnectionIndicatorSnapshot());
    // 仅将 protocol/core/state 的连接态变化单向投影至 useSessionStore（不覆盖 sidebar/instances），保证协议层与 React 视图单一真相源一致。
    const unsubCoreConnection = coreStateStore.subscribe((next: { readonly connected?: boolean; readonly transportConnected?: boolean | null }) => {
      workspaceStores.session.getState().syncFromCoreState({
        connected: Boolean(next?.connected),
        transportConnected: next?.transportConnected ?? null,
      });
      controllers.sidePresence.syncAllSidePresences(false);
    });
    // 同步协议层 syncConnectionState 写回的最新 /api/session 快照，修复冷启动/重连后 capabilities（如 fastMode）失步。
    const unsubSessionSnapshot = subscribeSessionSnapshot(latest => {
      controllers.auth.syncSessionSnapshot(latest);
    });
    // 按 6072e9be6 恢复（LP-0089）并加引用守卫（OPT-052 / 阶段 3.9-6）：仅当 sidebar 引用变化时执行镜像转换，避免切会话或连接态变化无条件浅克隆。
    const unsubSidebarMirror = attachSidebarProtocolMirror(workspaceStores.session, setCoreSidebar, toProtocolSidebarMirror);
    const stopTheme = workspaceStores.installThemeObserver();
    // 按 6072e9be6 恢复（LP-0580）：旧位置 assets/harness/features/conversation/stream-pacer.js:149-166
    const stopStreamPacer = hasBrowserDom() ? installWorkspaceStreamPacer({ store: workspaceStores.streamPacer }) : () => {};
    const stopChannelObserver = hasBrowserDom() ? installChannelConfigurationObserver() : () => {};
    const stopPageLifecycle = hasBrowserDom() ? installPageLifecycle() : () => {};
    // 按 6072e9be6 恢复（LP-0684）：监听 visibilitychange / pagehide / pageshow 同步主页面与多面板侧边在线租约。
    const stopSidePresence = hasBrowserDom() ? controllers.sidePresence.installLifecycleListeners() : () => {};
    // 按 6072e9be6 恢复（LP-0002）：在 Android 容器内监听 elves-notification-open 通知跳转事件。
    const stopNotificationOpen = hasBrowserDom() ? installNotificationOpenListener(controllers.notificationOpen) : () => {};
    // 按 6072e9be6 恢复（LP-0017 / LP-0224）并单源收口（OPT-052 / 阶段 3.9-6）：唯一跨标签页/多窗口优先序 storage 同步入口，
    // 一次事件同步失效协议缓存并只读投影 sidebarStore（含 data-page-hidden 与按压态延后），杜绝三重监听重复读取与投影。
    const stopPrioritySortSync = hasBrowserDom()
      ? installSidebarPrioritySortSync({ win: window, doc: document, sidebarStore: workspaceStores.sidebar })
      : () => {};
    const stopGuards = installWorkspaceInputGuards({
      onVisibilityChange: hidden => {
        handleWorkspaceVisibilityChange(hidden, {
          conversation: controllers.conversation,
          sidebar: controllers.sidebar,
          recovery: controllers.recovery,
          scheduledMessages: controllers.scheduledMessages,
        });
      },
    });
    const onAppearanceChanged = () => publishPreviewAppearanceSnapshot();
    if (typeof window !== "undefined") window.addEventListener("elves-appearance-changed", onAppearanceChanged);
    publishPreviewAppearanceSnapshot();
    postAndroidEvent("ready", hostDepsRef.current);
    void controllers.auth.bootstrap();
    return () => {
      if (typeof window !== "undefined") window.removeEventListener("elves-appearance-changed", onAppearanceChanged);
      unsubAuth();
      unsubInstances();
      unsubModels();
      controllers.instanceCatalog.reset();
      unsubIndicator();
      unsubCoreConnection();
      unsubSessionSnapshot();
      unsubSidebarMirror();
      stopNotificationOpen();
      stopPrioritySortSync();
      stopSidePresence();
      controllers.sidePresence.dispose();
      stopPageLifecycle?.();
      stopChannelObserver?.();
      stopStreamPacer();
      stopGuards();
      stopTheme();
      stopConnectionPoll();
      clearConnectionGrace({ render: false });
      stopClientUnreadBadgePolling(false);
      controllers.cancelStreamRetry();
      controllers.eventsBridge.stop();
      controllers.recovery.reset();
      controllers.sidebar.stopUnreadBadgePolling(false);
      useReaderStore.getState().disposeAllSessions();
    };
  }, [controllers, hostDepsRef, setAuthState, setIndicatorSnapshot]);
}

function useDesktopUpdateAndNativeProjectBridge(params: {
  readonly controllers: WorkspaceRuntimeControllers;
  readonly isDesktopClient: boolean;
  readonly isSessionWindow: boolean;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly enqueuePendingNativeProject: (projectId: string) => Promise<void>;
  readonly setDesktopUpdate: Dispatch<SetStateAction<DesktopUpdateSnapshot | null>>;
  readonly desktopUpdateControllerRef: MutableRefObject<DesktopUpdateController | null>;
}) {
  const { controllers, isDesktopClient, isSessionWindow, showNotice, enqueuePendingNativeProject, setDesktopUpdate, desktopUpdateControllerRef } = params;
  // 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/desktop-update.js:262-391；
  // 订阅桌面自动更新桥与「添加文件夹」原生通知事件：统一经 createDesktopUpdateController 处理 initialFetch / stateSeq 单调校验与异常 Toast。
  useEffect(() => {
    if (!isDesktopClient || isSessionWindow || typeof window === "undefined") return;
    const ac = new AbortController();
    const updateController = createDesktopUpdateController({
      bridge: readDesktopUpdateBridge(),
      onSnapshot: snap => setDesktopUpdate(snap),
      onNotice: showNotice,
      targetWindow: window,
    });
    desktopUpdateControllerRef.current = updateController;
    const onProject = () =>
      // 按 6072e9be6 恢复（LP-0675 / LP-0042）：原生添加文件夹与窗口回焦入口经 runWorkspaceNativeProjectBridge 统一透传
      // UI 侧实时 selectionVersion、showConversationPage 与异步 openNativeProject，等待选择项目完成再确认原生请求。
      void runWorkspaceNativeProjectBridge({
        auth: controllers.auth,
        sidebar: controllers.sidebar,
        isSessionWindow,
        onReady: createNativeProjectReadyHandler({
          openNativeProject: controllers.hasOpenNativeProjectHandler() ? pid => controllers.openNativeProject(pid) : null,
          onFallbackQueue: enqueuePendingNativeProject,
        }),
        getSelectionVersion: () => controllers.getUiSelectionVersion(),
        showConversationPage: () => controllers.showConversationPage(),
        showNotice,
      });
    const sig = { signal: ac.signal };
    window.addEventListener("elves:project-added", onProject, sig);
    window.addEventListener("focus", onProject, sig);
    return () => {
      if (desktopUpdateControllerRef.current === updateController) {
        desktopUpdateControllerRef.current = null;
      }
      updateController.dispose();
      ac.abort();
    };
  }, [controllers, desktopUpdateControllerRef, enqueuePendingNativeProject, isDesktopClient, isSessionWindow, setDesktopUpdate, showNotice]);
}

function createWorkspaceNativeActions(params: {
  readonly isDesktopClient: boolean;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly setDesktopUpdate: Dispatch<SetStateAction<DesktopUpdateSnapshot | null>>;
  readonly desktopUpdateControllerRef: MutableRefObject<DesktopUpdateController | null>;
}) {
  const { isDesktopClient, showNotice, setDesktopUpdate, desktopUpdateControllerRef } = params;
  const run = async <T>(fn: () => MaybePromise<T>, fallback: string): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : fallback, true);
      return undefined;
    }
  };
  const client = () => (isDesktopClient ? readDesktopClientBridge() : null);
  return {
    triggerDesktopUpdate: async () => {
      // 按 6072e9be6 恢复（LP-0593）：旧位置 assets/harness/features/desktop-update.js:352-368；
      // 统一经 createDesktopUpdateController.triggerAction 拦截忙态并将返回快照经 applySnapshot 同步错误通知。
      const activeController = desktopUpdateControllerRef.current;
      if (activeController) {
        await activeController.triggerAction();
        return;
      }
      const bridge = readDesktopUpdateBridge();
      if (!bridge?.triggerAction) return;
      const fallbackController = createDesktopUpdateController({
        bridge: { triggerAction: bridge.triggerAction },
        onSnapshot: snap => setDesktopUpdate(snap),
        onNotice: showNotice,
        targetWindow: null,
      });
      try {
        await fallbackController.triggerAction();
      } finally {
        fallbackController.dispose();
      }
    },
    openThreadInWindow: async (tid: string) => {
      await openWorkspaceThreadWindow(tid, { isDesktopClient, client: client(), onNotice: showNotice });
    },
    openPreviewInWindow: async (target: DesktopPreviewTarget) => {
      await openWorkspacePreviewWindow(target, { isDesktopClient, client: client(), onNotice: showNotice });
    },
    requestAddFolder: async () => {
      if (!isDesktopClient) return;
      const addProject = client()?.addProject;
      if (addProject) await run(() => addProject(), "无法打开文件夹选择器");
      else showNotice("请通过 Elves 顶部菜单「文件 → 添加文件夹」选择项目目录。", false);
    },
  };
}

function buildWorkspaceSettingsRuntimeBridge(params: {
  readonly hostDepsRef: MutableRefObject<WorkspaceHostDeps>;
  readonly controllers: WorkspaceRuntimeControllers;
  readonly wslIcon: string | null;
  readonly capabilities: SettingsRuntimeBridge["platform"]["capabilities"];
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly refreshInstances: WorkspaceRuntimeControllers["instanceCatalog"]["refresh"];
}): SettingsRuntimeBridge {
  const { hostDepsRef, controllers, wslIcon, capabilities, isDesktopClient, isAndroidContainer, refreshInstances } = params;
  const deps = hostDepsRef.current;
  const plat = deps.platform;
  const clearCaches = async () => controllers.composer.clearCaches();
  return createNoopSettingsRuntimeBridge({
    request: (path, body, methodOrNull, signal, opts) => {
      const method = methodOrNull === "DELETE" ? "DELETE" : body === undefined ? "GET" : "POST";
      return controllers.transport.request(path, { method, body, signal, resourcePriority: opts?.resourcePriority });
    },
    appearance: { ...deps.appearance, ...(plat?.subscribeAndroidAmbientLight ? { subscribeAndroidAmbientLight: plat.subscribeAndroidAmbientLight } : {}) },
    sharedSettings: deps.sharedSettings ?? controllers.sharedSettings,
    readCache: deps.readCache,
    platform: {
      isDesktopClient,
      isAndroidContainer,
      isMobileViewport: () => isMobileUiSurface({ isDesktopClient, isAndroidContainer }),
      isConnected: () => controllers.auth.getState().authenticated && isTransportConnected(),
      readOnly: () => controllers.auth.getState().readOnly,
      // 按 6072e9be6 恢复（LP-0712）：实时读取 authController 当前 authScope，避免设置页保存飞行中收到 remote/unauthorized 切授权后闭包含旧值误判同 scope。
      authorizationScope: () => controllers.auth.getState().authScope || "local",
      waitForAuthSettled: () => controllers.auth.waitForRecovery(),
      // 按 v0.1.3 基线还原（UIP-0265）：透传 /api/session 返回的原生 WSL 彩色企鹅 PNG（同时覆盖桌面矩阵表头与手机端卡片分组）。
      wslIcon: wslIcon ?? plat?.wslIcon ?? null,
      capabilities,
      ...deps.pwa,
      ...(plat?.androidNotifications ? { androidNotifications: plat.androidNotifications } : {}),
      ...(plat?.androidDiagnostics ? { androidDiagnostics: plat.androidDiagnostics } : {}),
    },
    hostActions: {
      loadModels: async force => (force ? clearCaches() : undefined),
      refreshSkillCatalog: clearCaches,
      invalidateModelCatalog: async (_scope, options) => {
        controllers.composer.invalidateModelCatalog(options?.instanceId, options?.mode !== "soft");
      },
      rememberInstancePermissionCatalog: (instanceId, result) => {
        protocolRememberInstancePermissionCatalog(instanceId, result);
        dispatchInstancePermissionCatalogUpdated({
          instanceId,
          result,
        });
      },
      syncInstanceCatalog: force => refreshInstances(Boolean(force)),
      renderSidebar: () => swallow(controllers.sidebar.loadSidebar({ fresh: true })),
      // 按 6072e9be6 恢复（LP-0432）：旧位置 assets/harness/features/appearance/dialog.js:1334；
      // 常规页修改「会话缓存数」后立即裁剪协议层 live-store 与 React threadLiveStore 超限空闲会话，始终保护当前选中会话、打开的侧边会话与运行中会话。
      pruneLiveThreadStores: (scope, selectedThreadId) => {
        const effectiveScope = scope || controllers.auth.getState().authScope || privateInputScope(session) || "local";
        const primaryId = selectedThreadId ?? getSession().selectedThreadId ?? readMainSessionState().selectedId ?? null;
        const protectedIds = new Set<string>();
        if (primaryId) protectedIds.add(primaryId);
        const readerState = useReaderStore.getState();
        const activeReaderSession = readerState.activeScopeKey ? readerState.sessions[readerState.activeScopeKey] : null;
        if (activeReaderSession?.open) {
          for (const tab of activeReaderSession.tabs) {
            if ((tab.kind === "side" || tab.kind === "subagent") && tab.threadId) protectedIds.add(tab.threadId);
          }
        }
        const rawLimit = deps.appearance?.getState?.()?.liveThreadCacheLimit ?? legacyAppearance?.liveThreadCacheLimit;
        const limit = typeof rawLimit === "number" && Number.isInteger(rawLimit) ? Math.min(20, Math.max(1, rawLimit)) : 4;
        if (legacyAppearance && typeof rawLimit === "number" && Number.isInteger(rawLimit)) {
          legacyAppearance.liveThreadCacheLimit = limit;
        }
        pruneProtocolLiveThreadStores(effectiveScope, protectedIds.size > 0 ? protectedIds : primaryId);
        workspaceStores.threadLive.getState().evictStaleThreads(limit, protectedIds);
      },
      openExternalHelp: url => {
        const openExt = hostDepsRef.current.platform?.openExternalUrl ?? readDesktopClientBridge()?.openExternal;
        if (typeof openExt === "function") void openExt(url);
        else if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
      },
    },
  });
}

/** 工作区运行时总装 Hook：统一管理鉴权、10 大控制器、全局快捷键/浮层仲裁与桌面原生桥接。 */
export function useWorkspaceRuntime(hostDeps: WorkspaceHostDeps = {}) {
  const hostDepsRef = useRef<WorkspaceHostDeps>(hostDeps);
  hostDepsRef.current = hostDeps;

  const platform = detectShellPlatform(hostDeps);
  const osPlatform = detectOsPlatform(hostDeps);
  const isDesktopClient = platform === "desktop";
  const isAndroidContainer = platform === "android";
  useEffect(() => {
    syncRootDeviceSurface({ isDesktopClient, isAndroidContainer });
  }, [isAndroidContainer, isDesktopClient]);

  const [pendingNativeProjectId, setPendingNativeProjectId] = useState<string | null>(null);
  const pendingNativeProjectWaiterRef = useRef<(() => void) | null>(null);
  const enqueuePendingNativeProject = useCallback((projectId: string): Promise<void> => {
    pendingNativeProjectWaiterRef.current?.();
    pendingNativeProjectWaiterRef.current = null;
    return new Promise<void>(resolve => {
      pendingNativeProjectWaiterRef.current = resolve;
      setPendingNativeProjectId(projectId);
    });
  }, []);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateSnapshot | null>(null);
  const desktopUpdateControllerRef = useRef<DesktopUpdateController | null>(null);
  const showNotice = useCallback((message: string, isError = false) => {
    if (!message) return;
    if (typeof hostDepsRef.current.onNotice === "function") hostDepsRef.current.onNotice(message, isError);
    else showToast(message, { variant: isError ? "error" : "info" });
  }, []);

  const [bootRestoreState, setBootRestoreState] = useState<ColdStartBootRestoreState>(() => {
    const t = hostDeps.initialThreadId?.trim();
    return t ? { status: "opening-thread", threadId: t, loading: true } : { status: "pending", threadId: null, loading: false };
  });
  const [initialInstancesSettled, setInitialInstancesSettled] = useState(false);
  const controllersRef = useRef<WorkspaceRuntimeControllers | null>(null);
  if (!controllersRef.current)
    controllersRef.current = createRuntimeAssembly(hostDepsRef, showNotice, enqueuePendingNativeProject, setBootRestoreState, () =>
      setInitialInstancesSettled(true),
    );
  const controllers = controllersRef.current;
  const [authState, setAuthState] = useState<AuthControllerState>(() => controllers.auth.getState());
  // 阶段 2-3：网络延迟与探测状态写入独立 useWorkspaceAuxStore，仅顶栏 ConnectionStateButton 订阅，避免每次 RTT 测量引发整页 WorkspaceRootApp 重算。
  const syncIndicatorSnapshot = useCallback((next: ConnectionIndicatorSnapshot) => {
    useWorkspaceAuxStore.getState().setConnectionIndicator({
      connected: next.connected,
      connecting: next.connecting,
      reconnecting: next.reconnecting,
      rttMs: next.rttMs,
      probing: next.probing,
      ...(next.channels ? { channels: next.channels } : {}),
    });
  }, []);
  // 按 6072e9be6 恢复（LP-0015）：统一经 resolveWorkspaceIsSessionWindow 单源解析独立会话窗口状态。
  const isSessionWindow = resolveWorkspaceIsSessionWindow(
    (authState.sessionSnapshot as { readonly transport?: unknown } | null | undefined)?.transport,
    hostDeps.isSessionWindow,
  );
  const env = { platform, osPlatform, isDesktopClient, isAndroidContainer, isSessionWindow };

  useWorkspaceRuntimeSubscriptions(controllers, hostDepsRef, setAuthState, syncIndicatorSnapshot);
  useDesktopUpdateAndNativeProjectBridge({
    controllers,
    isDesktopClient,
    isSessionWindow,
    showNotice,
    enqueuePendingNativeProject,
    setDesktopUpdate,
    desktopUpdateControllerRef,
  });

  const refreshInstances = controllers.instanceCatalog.refresh;
  const consumePendingNativeProject = useCallback(() => {
    setPendingNativeProjectId(null);
    const resolve = pendingNativeProjectWaiterRef.current;
    pendingNativeProjectWaiterRef.current = null;
    resolve?.();
  }, []);
  const refreshConnection = useCallback(() => Promise.resolve(refreshConnectionFromIndicator()).then(() => undefined), []);
  const connectionIndicator = useMemo<WorkspaceConnectionIndicatorState>(() => {
    const initial = readConnectionIndicatorSnapshot();
    return {
      connected: initial.connected,
      connecting: initial.connecting,
      reconnecting: initial.reconnecting,
      rttMs: initial.rttMs,
      probing: initial.probing,
      ...(initial.channels ? { channels: initial.channels } : {}),
      onProbe: refreshConnection,
    };
  }, [refreshConnection]);

  const nativeActions = useMemo(
    () => createWorkspaceNativeActions({ isDesktopClient, showNotice, setDesktopUpdate, desktopUpdateControllerRef }),
    [isDesktopClient, showNotice],
  );

  // 仅在真正影响设置桥接的标量字段（wslIcon / capabilities）变化时重建桥接，避免 authState 无关更新清空 SettingsPage 的内存缓存并引发会话实例页重刷回顶。
  const bridgeWslIcon =
    authState.wslIcon ??
    (typeof authState.sessionSnapshot?.wslIcon === "string" && authState.sessionSnapshot.wslIcon.trim() ? authState.sessionSnapshot.wslIcon : null);
  const bridgeCapabilitiesKey = JSON.stringify(authState.capabilities ?? {});
  const bridgeCapabilitiesRef = useRef(authState.capabilities);
  bridgeCapabilitiesRef.current = authState.capabilities;
  const stableCapabilities = useMemo(() => bridgeCapabilitiesRef.current, [bridgeCapabilitiesKey]);

  const settingsRuntimeBridge = useMemo<SettingsRuntimeBridge>(
    () =>
      buildWorkspaceSettingsRuntimeBridge({
        hostDepsRef,
        controllers,
        wslIcon: bridgeWslIcon,
        capabilities: stableCapabilities,
        isDesktopClient,
        isAndroidContainer,
        refreshInstances,
      }),
    [bridgeWslIcon, controllers, isAndroidContainer, isDesktopClient, refreshInstances, stableCapabilities],
  );

  return {
    ...env,
    authState,
    bootRestoreState,
    initialInstancesSettled,
    desktopUpdate,
    connectionIndicator,
    refreshConnection,
    controllers,
    settingsRuntimeBridge,
    pendingNativeProjectId,
    consumePendingNativeProject,
    ...nativeActions,
    pickLocalInputs: pickDesktopLocalInputs,
    refreshInstances,
    showNotice,
  };
}

export type UseWorkspaceRuntimeResult = ReturnType<typeof useWorkspaceRuntime>;
