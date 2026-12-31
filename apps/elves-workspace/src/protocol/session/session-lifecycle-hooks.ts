// 会话连接与页面生命周期协议模块的薄宿主回调注册表：
// 承载原样迁移自 6072e9be6 的 connection.ts / lifecycle.ts / page-lifecycle.ts 所调用的视图/宿主副作用钩子，
// 避免搬入已随 React 整壳退役的旧 Vanilla DOM 实现，同时保持协议规则真源的函数体逐字对齐。

import { getSyncAppearanceThemeControls } from "../../../../../assets/harness/features/appearance/theme.js";
import { warmMarkdownRenderer as warmSharedMarkdownRenderer } from "../../engines/markdown/markdown";
import { closeActiveMediaPreviews as closeSharedMediaPreviews } from "../../workspace/media/activeMediaRegistry";
import { api } from "../api";
import { claudeUsageState } from "../composer/claude-usage";
import { composerMetricsContext, composerMetricsState, contextUsageTip, setComposerMetricsState } from "../composer/metrics";
import { restoreGoalComposerDrafts as restoreGoalComposerDraftsSingleSource, restoreGoalComposerRecoveries } from "../conversation/pending";
import * as paneRegistry from "../core/pane-registry";
import { canMainPaneTakeFocus, getMainConversationPane, getMainPaneRef, readMainSessionState } from "../core/pane-registry";
import { getConnected, getPageLeaving, session } from "../core/state";
import { randomId } from "../core/util";
import { clearAllGoalEditState, goalComposerRecoveries, goalEditPendings } from "../goal/state";
import { threadDeleted } from "../sidebar/deletion-state";
import { backendConnected, normalizeRelatedView, privateInputScope, sideThreadsEnabled, subagentsEnabled } from "./capabilities";
import {
  relatedOperationTimer,
  relatedSessionCheckTimer,
  relatedSessionView,
  relatedThreadOperations,
  relatedThreadViews,
  setRelatedBackPending,
  setRelatedExitTransition,
  setRelatedOperationTimer,
  setRelatedSessionCheckTimer,
  setRelatedSessionView,
  setRestoringTransientHistory,
  setSideCreationView,
  setTransientHistoryView,
  stopRelatedSessionTimers,
} from "./related-state";
import { sessionMenu, setProtocolShellHooks } from "./shell-hooks";

export interface SessionLifecycleHostHooks {
  recoverWorkspace?: (refresh: boolean) => void;
  syncAppearanceThemeControls?: () => void;
  reloadScheduledMessages?: (threadId?: any, options?: any) => any;
  retireScheduledMessageRead?: (...args: any[]) => any;
  resumePendingGoalEditReceipts?: () => any;
  scheduleRelatedOperationCheck?: () => any;
  scheduleRelatedSessionCheck?: () => any;
  resetRelatedSessions?: () => any;
  checkThreadDeletion?: (record?: any, options?: any) => any;
  closeActiveMediaPreviews?: () => any;
  warmMarkdownRenderer?: () => any;
  cancelAllQuestionAutoAdvance?: () => any;
  clearPrivateInputs?: (options?: any) => Promise<any>;
  restorePrivateInputs?: (latest?: any, options?: any) => Promise<any>;
  rememberDraft?: () => any;
  restoreSmallInputRecoveries?: () => any;
  resetClaudeUsage?: (options?: any) => any;
  syncClaudeUsage?: () => any;
  closeContextUsageTip?: () => any;
  resetComposerMetrics?: () => any;
  syncComposerMetrics?: () => any;
  syncHistoryButtons?: () => any;
  selectedThreadReadIncomplete?: () => boolean;
  flushPendingTranscriptPersists?: () => any;
  rememberTranscript?: () => any;
  resetMessages?: () => any;
  restoreGoalComposerDrafts?: () => any;
  stopActivityTimer?: () => any;
  syncActivityTimer?: () => any;
  drainPendingNotificationOpen?: () => any;
  setPendingNotificationOpen?: (value?: any) => any;
  finishQueueDrag?: () => any;
  loadSessionInstances?: () => Promise<any>;
  applyWorkspaceWindowMode?: () => any;
  installSessionWindowTitleSync?: () => any;
  syncSideThreadPresence?: (force?: any) => any;
  cancelPendingFileContextMenu?: () => any;
  invalidateFileMenuCapabilities?: () => any;
  syncSessionActiveAnimations?: () => any;
  focusPromptEditor?: (prompt?: any, options?: any) => any;
  promptSelection?: (prompt?: any) => any;
  handleInitialConnectionError?: (error?: any) => any;
  showConnectionRecovery?: (error?: any) => any;
  flushDeferredSidebarRender?: () => any;
}

let lifecycleHostHooks: SessionLifecycleHostHooks = {};

export function recoverWorkspace(refresh: boolean): boolean {
  if (!lifecycleHostHooks.recoverWorkspace) return false;
  lifecycleHostHooks.recoverWorkspace(refresh);
  return true;
}

export function registerSessionLifecycleHooks(hooks: SessionLifecycleHostHooks = {}): void {
  lifecycleHostHooks = { ...lifecycleHostHooks, ...hooks };
}

export function getSessionLifecycleHooks(): SessionLifecycleHostHooks {
  return { ...lifecycleHostHooks };
}

export function resetSessionLifecycleHooks(): void {
  lifecycleHostHooks = {};
}

export let recoveryGeneration: any = 0;
export function setRecoveryGeneration(value?: any): any {
  return (recoveryGeneration = Number(value) || 0);
}

export let selectionController: any = null;
export function setSelectionController(value?: any): any {
  return (selectionController = value);
}

export let suppressAutomaticNewChat: any = false;
export function setSuppressAutomaticNewChat(value?: any): any {
  return (suppressAutomaticNewChat = Boolean(value));
}

export function syncAppearanceThemeControls(): any {
  if (typeof lifecycleHostHooks.syncAppearanceThemeControls === "function") {
    return lifecycleHostHooks.syncAppearanceThemeControls();
  }
  const fn: any = typeof getSyncAppearanceThemeControls === "function" ? getSyncAppearanceThemeControls() : null;
  return typeof fn === "function" ? fn() : undefined;
}
export function reloadScheduledMessages(threadId?: any, options?: any): any {
  return lifecycleHostHooks.reloadScheduledMessages?.(threadId, options) ?? Promise.resolve();
}
export function retireScheduledMessageRead(...args: any[]): any {
  return lifecycleHostHooks.retireScheduledMessageRead?.(...args);
}
export function resumePendingGoalEditReceipts(): any {
  return lifecycleHostHooks.resumePendingGoalEditReceipts?.();
}
export function scheduleRelatedOperationCheck(): any {
  return lifecycleHostHooks.scheduleRelatedOperationCheck?.();
}
export function scheduleRelatedSessionCheck(): any {
  return lifecycleHostHooks.scheduleRelatedSessionCheck?.();
}
export function resetRelatedSessions(): any {
  return lifecycleHostHooks.resetRelatedSessions?.();
}
export function checkThreadDeletion(record?: any, options?: any): any {
  return lifecycleHostHooks.checkThreadDeletion?.(record, options) ?? Promise.resolve();
}
export function closeActiveMediaPreviews(): any {
  return lifecycleHostHooks.closeActiveMediaPreviews?.();
}
export function warmMarkdownRenderer(): any {
  return lifecycleHostHooks.warmMarkdownRenderer?.() ?? Promise.resolve();
}
export function cancelAllQuestionAutoAdvance(): any {
  return lifecycleHostHooks.cancelAllQuestionAutoAdvance?.();
}
export function clearPrivateInputs(options?: any): Promise<any> {
  return Promise.resolve(lifecycleHostHooks.clearPrivateInputs?.(options));
}
export function restorePrivateInputs(latest?: any, options?: any): Promise<any> {
  if (typeof lifecycleHostHooks.restorePrivateInputs === "function") {
    return Promise.resolve(lifecycleHostHooks.restorePrivateInputs(latest, options));
  }
  options?.onAuthorizedScopeReady?.();
  return Promise.resolve();
}
export function rememberDraft(): any {
  return lifecycleHostHooks.rememberDraft?.();
}
export function restoreSmallInputRecoveries(): any {
  return lifecycleHostHooks.restoreSmallInputRecoveries?.();
}
export function resetClaudeUsage(options?: any): any {
  return lifecycleHostHooks.resetClaudeUsage?.(options);
}
export function syncClaudeUsage(): any {
  return lifecycleHostHooks.syncClaudeUsage?.();
}
export function closeContextUsageTip(): any {
  return lifecycleHostHooks.closeContextUsageTip?.();
}
export function resetComposerMetrics(): any {
  return lifecycleHostHooks.resetComposerMetrics?.();
}
export function syncComposerMetrics(): any {
  return lifecycleHostHooks.syncComposerMetrics?.();
}
export function syncHistoryButtons(): any {
  return lifecycleHostHooks.syncHistoryButtons?.();
}
export function selectedThreadReadIncomplete(): any {
  return Boolean(lifecycleHostHooks.selectedThreadReadIncomplete?.());
}
export function flushPendingTranscriptPersists(): any {
  return lifecycleHostHooks.flushPendingTranscriptPersists?.();
}
export function rememberTranscript(): any {
  return lifecycleHostHooks.rememberTranscript?.();
}
export function resetMessages(): any {
  return lifecycleHostHooks.resetMessages?.();
}
export function restoreGoalComposerDrafts(): any {
  return lifecycleHostHooks.restoreGoalComposerDrafts?.();
}
export function stopActivityTimer(): any {
  return lifecycleHostHooks.stopActivityTimer?.();
}
export function syncActivityTimer(): any {
  return lifecycleHostHooks.syncActivityTimer?.();
}
export function drainPendingNotificationOpen(): any {
  return lifecycleHostHooks.drainPendingNotificationOpen?.();
}
export function setPendingNotificationOpen(value?: any): any {
  return lifecycleHostHooks.setPendingNotificationOpen?.(value);
}
export function finishQueueDrag(): any {
  return lifecycleHostHooks.finishQueueDrag?.();
}
export function loadSessionInstances(): Promise<any> {
  return Promise.resolve(lifecycleHostHooks.loadSessionInstances?.());
}
export function applyWorkspaceWindowMode(): any {
  return lifecycleHostHooks.applyWorkspaceWindowMode?.();
}
export function installSessionWindowTitleSync(): any {
  return lifecycleHostHooks.installSessionWindowTitleSync?.();
}
export function syncSideThreadPresence(force?: any): any {
  return lifecycleHostHooks.syncSideThreadPresence?.(force);
}
export function cancelPendingFileContextMenu(): any {
  return lifecycleHostHooks.cancelPendingFileContextMenu?.();
}
export function invalidateFileMenuCapabilities(): any {
  return lifecycleHostHooks.invalidateFileMenuCapabilities?.();
}
export function syncSessionActiveAnimations(): any {
  return lifecycleHostHooks.syncSessionActiveAnimations?.();
}
export function focusPromptEditor(prompt?: any, options?: any): any {
  return Boolean(lifecycleHostHooks.focusPromptEditor?.(prompt, options));
}
export function promptSelection(prompt?: any): any {
  return lifecycleHostHooks.promptSelection?.(prompt) ?? null;
}
export function handleInitialConnectionError(error?: any): any {
  return lifecycleHostHooks.handleInitialConnectionError?.(error);
}
export function showConnectionRecovery(error?: any): any {
  return lifecycleHostHooks.showConnectionRecovery?.(error);
}
export function flushDeferredSidebarRender(): any {
  return lifecycleHostHooks.flushDeferredSidebarRender?.();
}

export interface WorkspaceSessionLifecycleHostDeps {
  readonly recoverWorkspace?: (refresh: boolean) => void;
  readonly loadSessionInstances?: () => Promise<any>;
  readonly handleInitialConnectionError?: (error?: any) => any;
  readonly showConnectionRecovery?: (error?: any) => any;
  readonly syncAppearanceThemeControls?: () => void;
  readonly cancelAllQuestionAutoAdvance?: () => void;
  readonly resetClaudeUsage?: (options?: any) => void;
  readonly syncClaudeUsage?: () => void;
  readonly resetComposerMetrics?: () => void;
  readonly syncComposerMetrics?: () => void;
  readonly closeContextUsageTip?: () => void;
  readonly clearPrivateInputs?: (options?: any) => Promise<any> | void;
  readonly restorePrivateInputs?: (latest?: any, options?: any) => Promise<any> | void;
  readonly restoreSmallInputRecoveries?: () => void;
  readonly rememberCurrentDraft?: () => void;
  readonly syncHistoryButtons?: () => void;
  readonly isSelectedThreadReadIncomplete?: () => boolean;
  readonly isSideThreadExpired?: (id?: any) => boolean;
  readonly resetMessages?: () => void;
  readonly flushPendingTranscriptPersists?: () => void;
  readonly rememberTranscript?: () => void;
  readonly restoreGoalComposerDrafts?: (records: readonly [unknown, unknown][]) => void;
  readonly resumePendingGoalEditReceipts?: () => void;
  readonly invalidateFileMenuCapabilities?: () => void;
  readonly cancelPendingFileContextMenu?: () => void;
  readonly stopActivityTimer?: (options?: any) => void;
  readonly syncActivityTimer?: () => void;
  readonly finishQueueDrag?: () => void;
  readonly scheduleRelatedSessionCheck?: () => void;
  readonly resetRelatedSessions?: (options?: any) => void;
  readonly scheduleRelatedOperationCheck?: () => void;
  readonly checkThreadDeletion?: (record?: any, options?: any) => Promise<any> | void;
  readonly renderSidebar?: (opts?: { readonly projectionOnly?: boolean }) => void;
  readonly drainPendingNotificationOpen?: () => void;
  readonly setPendingNotificationOpen?: (value?: any) => any;
  readonly isDesktopClient?: () => boolean;
  readonly getRecoveryScope?: () => string | null;
  readonly requestSidePresence?: (payload: {
    readonly threadId: string;
    readonly viewId: string;
    readonly sequence: number;
    readonly visible: boolean;
  }) => Promise<unknown>;
}

const SESSION_ACTIVE_ANIMATION_NAMES = new Set(["session-active-orbit", "session-active-halo"]);
const SESSION_ACTIVE_ANIMATION_SELECTOR = ".session-active-rotor, .session-active-halo";
const SIDE_PRESENCE_INTERVAL = 30000;

function isDocumentHidden(doc: Document | null | undefined): boolean {
  if (!doc) return true;
  if (doc.hidden === true) return true;
  const root = doc.documentElement;
  if (!root) return false;
  if (typeof root.getAttribute === "function") return root.getAttribute("data-page-hidden") === "true";
  return root.dataset?.pageHidden === "true";
}

function alignSessionActiveAnimations(animations: readonly any[]): void {
  if (!Array.isArray(animations)) return;
  for (const animation of animations) {
    if (!animation || !SESSION_ACTIVE_ANIMATION_NAMES.has(animation.animationName)) continue;
    if (animation.playState === "paused" || animation.playState === "finished" || animation.playState === "idle") continue;
    if (animation.timeline && animation.timeline.currentTime == null) continue;
    if (animation.startTime === 0) continue;
    try {
      animation.startTime = 0;
    } catch {}
  }
}

function dispatchLifecycleWindowEvent(name: string, detail?: unknown): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  const event =
    typeof CustomEvent === "function" ? new CustomEvent(name, detail === undefined ? undefined : { detail }) : ({ type: name, detail } as unknown as Event);
  window.dispatchEvent(event);
}

function createWorkspaceInputAndDraftLifecycleHooks(deps: WorkspaceSessionLifecycleHostDeps): Partial<SessionLifecycleHostHooks> {
  const closeContextUsageTipHook = () => {
    const tip = contextUsageTip;
    if (tip?.closeTimer) clearTimeout(tip.closeTimer);
    tip?.node?.remove?.();
    deps.closeContextUsageTip?.();
  };

  const resetComposerMetricsHook = () => {
    if (composerMetricsState) {
      clearTimeout(composerMetricsState.timer);
      composerMetricsState.controller?.abort?.();
      setComposerMetricsState(null);
    }
    closeContextUsageTipHook();
    const node = getMainPaneRef("metricsNode");
    if (node) node.hidden = true;
    deps.resetComposerMetrics?.();
  };

  const syncComposerMetricsHook = () => {
    const context = composerMetricsContext();
    if (!context) {
      resetComposerMetricsHook();
      return;
    }
    deps.syncComposerMetrics?.();
  };

  const resetClaudeUsageHook = (options: any = {}) => {
    if (claudeUsageState) {
      clearTimeout(claudeUsageState.timer);
      claudeUsageState.controller?.abort?.();
      claudeUsageState.detailsController?.abort?.();
      claudeUsageState.timer = null;
      claudeUsageState.controller = null;
      claudeUsageState.detailsController = null;
      claudeUsageState.pending = false;
      claudeUsageState.detailsPending = false;
    }
    const trigger = getMainPaneRef("claudeUsageBtn");
    if (trigger && options?.hideTrigger !== false) trigger.hidden = true;
    deps.resetClaudeUsage?.(options);
  };

  const syncClaudeUsageHook = () => {
    deps.syncClaudeUsage?.();
    dispatchLifecycleWindowEvent("elves:sync-claude-usage");
  };

  const syncAppearanceThemeControlsHook = () => {
    const fn: any = typeof getSyncAppearanceThemeControls === "function" ? getSyncAppearanceThemeControls() : null;
    if (typeof fn === "function") fn();
    deps.syncAppearanceThemeControls?.();
  };

  const cancelAllQuestionAutoAdvanceHook = () => {
    dispatchLifecycleWindowEvent("elves:cancel-question-auto-advance");
    deps.cancelAllQuestionAutoAdvance?.();
    return true;
  };

  const clearPrivateInputsHook = async (options: any = {}) => {
    clearAllGoalEditState();
    await deps.clearPrivateInputs?.(options);
  };

  const restorePrivateInputsHook = async (latest?: any, options?: any) => {
    if (typeof deps.restorePrivateInputs === "function") {
      await deps.restorePrivateInputs(latest, options);
      return;
    }
    options?.onAuthorizedScopeReady?.();
  };

  const restoreSmallInputRecoveriesHook = () => {
    deps.restoreSmallInputRecoveries?.();
  };

  const rememberDraftHook = () => {
    deps.rememberCurrentDraft?.();
  };

  const promptSelectionHook = (prompt: any = getMainPaneRef("prompt")) => {
    if (!prompt) return null;
    // 富文本宿主只提供只读 selectionStart/End；由 ProseMirror 自身维护带方向的选区及行内芯片位置。
    if (typeof prompt.focusForContextMenu === "function") return null;
    const value = typeof prompt.value === "string" ? prompt.value : typeof prompt.textContent === "string" ? prompt.textContent : "";
    const length = value.length;
    if (Number.isInteger(prompt.selectionStart) || Number.isInteger(prompt.selectionEnd)) {
      const start = Number.isInteger(prompt.selectionStart) ? Math.min(length, Math.max(0, prompt.selectionStart)) : length;
      const end = Number.isInteger(prompt.selectionEnd) ? Math.min(length, Math.max(start, prompt.selectionEnd)) : start;
      return { start, end, startTokens: new Set(), endTokens: new Set() };
    }
    if (typeof window !== "undefined" && typeof window.getSelection === "function") {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0);
        return { start: range.startOffset, end: range.endOffset, startTokens: new Set(), endTokens: new Set() };
      }
    }
    return { start: length, end: length, startTokens: new Set(), endTokens: new Set() };
  };

  const focusPromptEditorHook = (prompt: any = getMainPaneRef("prompt"), options: any = {}) => {
    if (!prompt) return false;
    const openDialog = typeof document !== "undefined" && typeof document.querySelector === "function" ? document.querySelector("dialog[open]") : null;
    if (prompt.closest?.("[hidden],[inert]") || openDialog) return false;
    const activeMain = getMainConversationPane();
    const allowed = typeof options?.canTakeFocus === "function" ? options.canTakeFocus(prompt) : activeMain ? canMainPaneTakeFocus(prompt) : true;
    if (!allowed) return false;
    if (typeof prompt.focusForContextMenu === "function") {
      if (!prompt.focusForContextMenu({ intent: options.intent })) return false;
    } else if (typeof prompt.focus === "function") {
      prompt.focus({ preventScroll: true });
    } else {
      return false;
    }
    // 用户要求切回后能直接输入：WebView2 的页面获焦可能早于编辑器，真实获焦前不得消费选区。
    if (options.requireActiveAfterFocus) {
      const active = document.activeElement;
      if (document.hasFocus?.() === false || (active !== prompt && !(active && prompt.contains?.(active)))) return false;
    }
    const sel = options?.selection;
    if (sel && typeof prompt.setSelectionRange === "function" && Number.isInteger(sel.start)) {
      const end = Number.isInteger(sel.end) ? sel.end : sel.start;
      prompt.setSelectionRange(sel.start, end);
    }
    return true;
  };

  // 按 6072e9be6 恢复（LP-0600）：旧位置 assets/harness/features/goal/composer.js:55,125；重载先恢复 goalComposerRecoveries 再恢复目标草稿。
  const restoreGoalComposerDraftsHook = () => {
    restoreGoalComposerRecoveries();
    restoreGoalComposerDraftsSingleSource();
    const matched = [...goalComposerRecoveries.entries()].filter(([, record]) => !session?.device?.id || record?.deviceId === session.device.id);
    deps.restoreGoalComposerDrafts?.(matched);
  };

  const resumePendingGoalEditReceiptsHook = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    const hasPending = [...goalEditPendings.values()].some(
      record => record?.state === "pending" && (!session?.device?.id || record.deviceId === session.device.id) && backendConnected({ id: record.threadId }),
    );
    if (hasPending || typeof deps.resumePendingGoalEditReceipts === "function") {
      deps.resumePendingGoalEditReceipts?.();
    }
  };

  return {
    syncAppearanceThemeControls: syncAppearanceThemeControlsHook,
    cancelAllQuestionAutoAdvance: cancelAllQuestionAutoAdvanceHook,
    resetClaudeUsage: resetClaudeUsageHook,
    syncClaudeUsage: syncClaudeUsageHook,
    syncComposerMetrics: syncComposerMetricsHook,
    clearPrivateInputs: clearPrivateInputsHook,
    restorePrivateInputs: restorePrivateInputsHook,
    restoreSmallInputRecoveries: restoreSmallInputRecoveriesHook,
    rememberDraft: rememberDraftHook,
    resetComposerMetrics: resetComposerMetricsHook,
    closeContextUsageTip: closeContextUsageTipHook,
    promptSelection: promptSelectionHook,
    focusPromptEditor: focusPromptEditorHook,
    restoreGoalComposerDrafts: restoreGoalComposerDraftsHook,
    resumePendingGoalEditReceipts: resumePendingGoalEditReceiptsHook,
  };
}

function createWorkspaceTranscriptAndRelatedLifecycleHooks(deps: WorkspaceSessionLifecycleHostDeps): Partial<SessionLifecycleHostHooks> {
  let activityTimer: ReturnType<typeof setInterval> | null = null;
  const pendingTranscriptPersists = new Map<string, () => void>();

  const stopActivityTimerHook = (options: any = {}) => {
    if (activityTimer !== null) {
      clearInterval(activityTimer);
      activityTimer = null;
    }
    deps.stopActivityTimer?.(options);
  };

  const syncActivityTimerHook = () => {
    if (getPageLeaving() || (typeof document !== "undefined" && document.hidden) || !session) {
      stopActivityTimerHook();
      return;
    }
    deps.syncActivityTimer?.();
  };

  const syncHistoryButtonsHook = () => {
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      const loading = Boolean(readMainSessionState().historyLoading);
      for (const btn of document.querySelectorAll<HTMLButtonElement>("#messages button[data-history-load]")) {
        btn.disabled = loading;
        btn.setAttribute("aria-busy", loading ? "true" : "false");
      }
    }
    deps.syncHistoryButtons?.();
  };

  // 按 6072e9be6 恢复（LP-0015）：旧位置 assets/harness/features/conversation/selection.js:615-629
  const selectedThreadReadIncompleteHook = () => {
    if (typeof deps.isSelectedThreadReadIncomplete === "function") {
      return Boolean(deps.isSelectedThreadReadIncomplete());
    }
    const st = readMainSessionState();
    return Boolean(
      st.selectedId &&
        !st.creating &&
        !threadDeleted(st.selectedId) &&
        !deps.isSideThreadExpired?.(st.selectedId) &&
        (st.thread?.id !== st.selectedId ||
          st.threadReadFailed ||
          st.latestHistoryReadFailed ||
          !st.historyInitialized ||
          st.transcriptChecking ||
          Boolean(st.historyError)),
    );
  };

  const flushPendingTranscriptPersistsHook = () => {
    if (pendingTranscriptPersists.size) {
      const tasks = [...pendingTranscriptPersists.values()];
      pendingTranscriptPersists.clear();
      for (const task of tasks) task();
    }
    deps.flushPendingTranscriptPersists?.();
  };

  const rememberTranscriptHook = () => {
    deps.rememberTranscript?.();
  };

  const resetMessagesHook = () => {
    pendingTranscriptPersists.clear();
    deps.resetMessages?.();
  };

  const invalidateFileMenuCapabilitiesHook = () => {
    dispatchLifecycleWindowEvent("elves:invalidate-file-menu-capabilities");
    deps.invalidateFileMenuCapabilities?.();
  };

  const cancelPendingFileContextMenuHook = () => {
    dispatchLifecycleWindowEvent("elves:cancel-file-context-menu");
    deps.cancelPendingFileContextMenu?.();
  };

  const finishQueueDragHook = () => {
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      for (const node of document.querySelectorAll(".queued-message.is-dragging, .queued-messages.is-dragging")) {
        node.classList.remove("is-dragging");
      }
    }
    deps.finishQueueDrag?.();
  };

  const scheduleRelatedSessionCheckHook = () => {
    clearTimeout(relatedSessionCheckTimer);
    setRelatedSessionCheckTimer(null);
    const view = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
    if (
      view &&
      (view.kind === "subagent" ? subagentsEnabled() : sideThreadsEnabled()) &&
      getConnected() &&
      (typeof document === "undefined" || !document.hidden)
    ) {
      deps.scheduleRelatedSessionCheck?.();
    }
  };

  const scheduleRelatedOperationCheckHook = () => {
    clearTimeout(relatedOperationTimer);
    setRelatedOperationTimer(null);
    if (relatedThreadOperations.size && getConnected() && (typeof document === "undefined" || !document.hidden)) {
      deps.scheduleRelatedOperationCheck?.();
    }
  };

  const resetRelatedSessionsHook = (options: any = {}) => {
    if (typeof deps.resetRelatedSessions === "function") {
      deps.resetRelatedSessions(options);
      return;
    }
    setSideCreationView(null);
    setRelatedExitTransition(null);
    stopRelatedSessionTimers();
    if (options?.disposeMenu !== false) {
      sessionMenu?.dispose?.();
      setProtocolShellHooks({ sessionMenu: null });
    } else {
      sessionMenu?.close?.(false, true);
    }
    setRelatedSessionView(null);
    setRelatedBackPending(false);
    setTransientHistoryView(setRestoringTransientHistory(null));
    if (!options?.threadId) relatedThreadViews.clear();
  };

  return {
    closeActiveMediaPreviews: () => closeSharedMediaPreviews(),
    syncHistoryButtons: syncHistoryButtonsHook,
    selectedThreadReadIncomplete: selectedThreadReadIncompleteHook,
    resetMessages: resetMessagesHook,
    flushPendingTranscriptPersists: flushPendingTranscriptPersistsHook,
    rememberTranscript: rememberTranscriptHook,
    invalidateFileMenuCapabilities: invalidateFileMenuCapabilitiesHook,
    cancelPendingFileContextMenu: cancelPendingFileContextMenuHook,
    stopActivityTimer: stopActivityTimerHook,
    syncActivityTimer: syncActivityTimerHook,
    finishQueueDrag: finishQueueDragHook,
    scheduleRelatedSessionCheck: scheduleRelatedSessionCheckHook,
    resetRelatedSessions: resetRelatedSessionsHook,
    scheduleRelatedOperationCheck: scheduleRelatedOperationCheckHook,
    checkThreadDeletion: (record?: any, options?: any) => Promise.resolve(deps.checkThreadDeletion?.(record, options)),
    warmMarkdownRenderer: () => warmSharedMarkdownRenderer(),
    drainPendingNotificationOpen: () => deps.drainPendingNotificationOpen?.(),
    setPendingNotificationOpen: (value?: any) => deps.setPendingNotificationOpen?.(value),
  };
}

function createWorkspaceWindowAndPresenceLifecycleHooks(deps: WorkspaceSessionLifecycleHostDeps): Partial<SessionLifecycleHostHooks> {
  let sessionWindowTitleObserver: MutationObserver | null = null;
  let sidePresenceViewId: string | null = null;
  let sidePresenceSequence = 0;
  let sidePresenceRecord: { scope: string; id: string; visible: boolean; sentAt: number } | null = null;
  let sidePresenceTimer: ReturnType<typeof setTimeout> | null = null;

  // 用户要求独立窗口保留完整会话/标签页，仅隐藏左侧列表。
  // 远程旧链接仍可进入原会话，但 sessionWindow 参数不再让网页进入独立窗口布局。（LP-0015 按 6072e9be6 恢复）
  const applyWorkspaceWindowModeHook = () => {
    if (typeof document === "undefined" || !document.documentElement?.dataset) return;
    const search = typeof window !== "undefined" && window.location ? window.location.search : typeof location !== "undefined" ? location.search : "";
    const desktopOpenBridge =
      typeof window !== "undefined" && typeof (window as unknown as { __ELVES_CLIENT__?: { open?: unknown } }).__ELVES_CLIENT__?.open === "function";
    const isDesktop = typeof deps.isDesktopClient === "function" ? deps.isDesktopClient() : desktopOpenBridge;
    if (session?.transport === "desktop" && (desktopOpenBridge || isDesktop) && new URLSearchParams(search).get("sessionWindow") === "1") {
      document.documentElement.dataset.sessionWindow = "true";
    } else {
      delete document.documentElement.dataset.sessionWindow;
    }
  };

  // 用户要求独立会话窗口在任务栏显示会话标题（如会话窗口显示会话标题、文件预览窗口显示文件标题）：
  // 页面标题跟随顶部会话标题，Windows 客户端监听页面标题变化后更新原生窗口标题，不向网页开放窗口命令。（LP-0016 按 6072e9be6 恢复）
  const installSessionWindowTitleSyncHook = () => {
    if (sessionWindowTitleObserver || typeof document === "undefined" || document.documentElement?.dataset?.sessionWindow !== "true") return;
    const host = document.getElementById("app") || document.body;
    if (!host || typeof MutationObserver !== "function") return;
    const fallback = document.title || "Elves";
    let applied = fallback;
    const sync = () => {
      const heading = document.getElementById("thread-title");
      const text = heading?.textContent?.trim() || "";
      // 对齐 6072e9be6 side-panel.js:34：独立窗口标题格式为「<标题> · Elves」，默认占位「远程会话」回退原标题。
      const next = text && text !== "远程会话" ? `${text} · Elves` : fallback;
      if (next !== applied) document.title = applied = next;
    };
    sessionWindowTitleObserver = new MutationObserver(sync);
    sessionWindowTitleObserver.observe(host, { childList: true, subtree: true, characterData: true });
    sync();
  };

  // 按 6072e9be6 恢复（LP-0016）：旧位置 assets/harness/features/session/side-panel.js:143-181
  const syncSideThreadPresenceHook = (leaving = false) => {
    if (sidePresenceTimer !== null) {
      clearTimeout(sidePresenceTimer);
      sidePresenceTimer = null;
    }
    const scope = privateInputScope(session) || deps.getRecoveryScope?.() || "";
    const st = readMainSessionState();
    const currentThread = st.thread;
    const eligible = Boolean(
      scope &&
        session?.capabilities?.sideIdleRelease === true &&
        st.selectedId &&
        currentThread?.id === st.selectedId &&
        currentThread.serviceSide === true &&
        !currentThread.sideThreadClosed &&
        !currentThread.sideThreadExpired &&
        !(currentThread.ephemeral !== false && currentThread.sideIdleReleased === true),
    );
    const visible = eligible && getConnected() && !leaving && !getPageLeaving() && (typeof document === "undefined" || !document.hidden);
    const id = eligible ? st.selectedId : null;
    const previous = sidePresenceRecord;
    const now = Date.now();
    const send = (threadId: string, isVisible: boolean) => {
      sidePresenceViewId ||= randomId();
      const payload = { threadId, viewId: sidePresenceViewId, sequence: ++sidePresenceSequence, visible: isVisible };
      const req =
        typeof deps.requestSidePresence === "function"
          ? deps.requestSidePresence(payload)
          : api("/api/read/sidePresence", payload, undefined, undefined, { resourcePriority: "background" });
      void Promise.resolve(req).catch(() => {});
    };
    if (previous && previous.scope === scope && previous.visible && (previous.id !== id || !visible)) send(previous.id, false);
    const changed = !previous || previous.scope !== scope || previous.id !== id || previous.visible !== visible;
    if (!id) {
      sidePresenceRecord = null;
      return;
    }
    const shouldSendVisible = visible && (changed || (previous !== null && now - previous.sentAt >= SIDE_PRESENCE_INTERVAL));
    if (shouldSendVisible) send(id, true);
    sidePresenceRecord = {
      scope,
      id,
      visible,
      sentAt: shouldSendVisible ? now : (previous?.sentAt ?? now),
    };
    if (visible) {
      sidePresenceTimer = setTimeout(() => syncSideThreadPresenceHook(false), Math.max(1, SIDE_PRESENCE_INTERVAL - (Date.now() - sidePresenceRecord.sentAt)));
    }
  };

  // 配合 renderSidebar() 的隐藏态延后重绘：页面切回前台后仅在存在挂起更新时立即同步补绘一次。（LP-0016 按 6072e9be6 恢复）
  const flushDeferredSidebarRenderHook = () => {
    if (typeof document !== "undefined" && document.hidden === true) return false;
    const root =
      typeof document !== "undefined"
        ? ((typeof document.getElementById === "function" ? document.getElementById("sidebar-content") : null) ??
          (typeof document.querySelector === "function" ? document.querySelector("#sidebar-content") : null))
        : null;
    const deferredRoot = root as (HTMLElement & { _sidebarHiddenDeferred?: boolean; _sidebarHiddenDeferredProjectionOnly?: boolean }) | null;
    if (!deferredRoot?._sidebarHiddenDeferred) return false;
    const projectionOnly = deferredRoot._sidebarHiddenDeferredProjectionOnly === true;
    deferredRoot._sidebarHiddenDeferred = false;
    deferredRoot._sidebarHiddenDeferredProjectionOnly = false;
    deps.renderSidebar?.({ projectionOnly });
    return true;
  };

  // 用户要求全站会话执行中的星轨彗星动效（session-active-orbit / session-active-halo）保持一致步调：
  // 页面从隐藏/最小化/托盘恢复且 data-page-hidden 已置回 false 后显式调用本函数，在首帧绘制前把 startTime 归零。（LP-0016 按 6072e9be6 恢复）
  const syncSessionActiveAnimationsHook = (doc: Document | null = typeof document === "undefined" ? null : document) => {
    if (!doc || isDocumentHidden(doc)) return;
    if (typeof doc.querySelectorAll === "function") {
      const nodes = doc.querySelectorAll(SESSION_ACTIVE_ANIMATION_SELECTOR);
      if (!nodes || !nodes.length) return;
      for (const node of nodes) {
        if (typeof (node as Element & { getAnimations?: () => Animation[] })?.getAnimations !== "function") continue;
        alignSessionActiveAnimations((node as Element & { getAnimations: () => Animation[] }).getAnimations());
      }
      return;
    }
    if (typeof (doc as Document & { getAnimations?: () => Animation[] }).getAnimations === "function") {
      alignSessionActiveAnimations((doc as Document & { getAnimations: () => Animation[] }).getAnimations());
    }
  };

  return {
    applyWorkspaceWindowMode: applyWorkspaceWindowModeHook,
    installSessionWindowTitleSync: installSessionWindowTitleSyncHook,
    syncSideThreadPresence: syncSideThreadPresenceHook,
    flushDeferredSidebarRender: flushDeferredSidebarRenderHook,
    syncSessionActiveAnimations: syncSessionActiveAnimationsHook,
  };
}

// 按 6072e9be6 恢复（LP-0014 / LP-0015 / LP-0016）：集中构造 session-lifecycle-hooks 全部真实宿主回调供 useWorkspaceRuntime.ts 唯一总装位置登记。
export function createWorkspaceSessionLifecycleHostHooks(deps: WorkspaceSessionLifecycleHostDeps = {}): SessionLifecycleHostHooks {
  return {
    ...(deps.recoverWorkspace ? { recoverWorkspace: deps.recoverWorkspace } : {}),
    ...(deps.loadSessionInstances ? { loadSessionInstances: deps.loadSessionInstances } : {}),
    ...(deps.handleInitialConnectionError ? { handleInitialConnectionError: deps.handleInitialConnectionError } : {}),
    ...(deps.showConnectionRecovery ? { showConnectionRecovery: deps.showConnectionRecovery } : {}),
    ...createWorkspaceInputAndDraftLifecycleHooks(deps),
    ...createWorkspaceTranscriptAndRelatedLifecycleHooks(deps),
    ...createWorkspaceWindowAndPresenceLifecycleHooks(deps),
  };
}

export interface RuntimeMainPaneStateSnapshot {
  readonly selectedThreadId: string | null;
  readonly creating: boolean;
  readonly thread: Record<string, unknown> | null;
  readonly followMessages?: boolean;
  readonly bindingEpoch?: number;
  readonly bindingToken?: string;
  readonly historyInitialized?: boolean;
  readonly transcriptChecking?: boolean;
  readonly threadReadFailed?: boolean;
  readonly latestHistoryReadFailed?: boolean;
  readonly historyError?: string;
}

export interface RuntimeMainPaneAdapterOptions {
  readonly getState: () => RuntimeMainPaneStateSnapshot;
  readonly getPromptRef?: () => unknown;
  readonly getMessagesRef?: () => unknown;
  readonly getRootRef?: () => { readonly dataset?: Record<string, string | undefined> } | null;
  readonly hasInFlightRead?: () => boolean;
  // 按 6072e9be6 恢复（LP-0557）：旧位置 assets/harness/features/conversation/conversation-pane.js:2118-2126；
  // 推进主面板绑定代次、中止在途读取、更新 root.dataset.bindingEpoch 并触发重绑。
  readonly bumpBinding?: (opts?: { readonly resetToken?: boolean; readonly expectDraftRestore?: boolean }) => {
    readonly bindingEpoch: number;
    readonly bindingToken: string;
  } | null;
}

// 按 6072e9be6 恢复（LP-0208 / LP-0324 / LP-0679）：旧位置 assets/harness/core/pane-registry.js & features/session/page-lifecycle.js:521-525
// 将 React 主会话面板实时状态与 DOM 句柄桥接至 protocol/core/pane-registry，使在线轮询补读、慢回执归属校验与 beforeunload 冲刷全链路生效。
export function registerRuntimeMainPaneAdapter(options: RuntimeMainPaneAdapterOptions): () => void {
  const pane: Record<string, unknown> = {
    id: "main-pane",
    primaryMain: true,
    disposed: false,
    get threadId() {
      return options.getState().selectedThreadId || null;
    },
    get bindingEpoch() {
      return options.getState().bindingEpoch ?? 0;
    },
    state: {
      get threadId() {
        return options.getState().selectedThreadId || null;
      },
      get creating() {
        return options.getState().creating === true;
      },
      get thread() {
        return options.getState().thread ?? null;
      },
      get followMessages() {
        return options.getState().followMessages !== false;
      },
      get bindingEpoch() {
        return options.getState().bindingEpoch ?? 0;
      },
      get bindingToken() {
        return options.getState().bindingToken ?? "";
      },
      get historyInitialized() {
        const snap = options.getState();
        if (typeof snap.historyInitialized === "boolean") return snap.historyInitialized;
        return Boolean(snap.selectedThreadId && snap.thread?.id === snap.selectedThreadId);
      },
      get transcriptChecking() {
        return options.getState().transcriptChecking === true;
      },
      get threadReadFailed() {
        return options.getState().threadReadFailed === true;
      },
      get latestHistoryReadFailed() {
        return options.getState().latestHistoryReadFailed === true;
      },
      get historyError() {
        return options.getState().historyError || "";
      },
    },
    refs: {
      get prompt() {
        const provided = options.getPromptRef?.();
        if (provided) return provided;
        if (typeof document !== "undefined" && typeof document.querySelector === "function") {
          return document.querySelector("#prompt, .prompt-editor");
        }
        return null;
      },
      get messages() {
        const provided = options.getMessagesRef?.();
        if (provided) return provided;
        if (typeof document !== "undefined" && typeof document.querySelector === "function") {
          return document.querySelector("#messages");
        }
        return null;
      },
    },
    hasInFlightRead: () => options.hasInFlightRead?.() === true,
    // 按 6072e9be6 恢复（LP-0557）：旧位置 assets/harness/features/conversation/conversation-pane.js:2118-2126
    bumpBinding: (opts?: { readonly resetToken?: boolean; readonly expectDraftRestore?: boolean }) => {
      if (pane.disposed) return null;
      const result = options.bumpBinding?.(opts) ?? null;
      if (result) {
        const root =
          options.getRootRef?.() ??
          (typeof document !== "undefined" && typeof document.querySelector === "function"
            ? (document.querySelector(".workspace, main.conversation") as { dataset?: Record<string, string | undefined> } | null)
            : null);
        if (root?.dataset) {
          root.dataset.bindingEpoch = String(result.bindingEpoch);
        }
      }
      return result;
    },
  };
  paneRegistry.registerMainConversationPane?.(pane);
  return () => {
    pane.disposed = true;
    paneRegistry.unregisterMainConversationPane?.(pane);
  };
}

// 按 6072e9be6 恢复（LP-0208）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:3878 & features/conversation/selection.js:615-629
export function isWorkspaceSelectedThreadReadIncomplete(input: {
  readonly selectedThreadId: string | null | undefined;
  readonly creating: boolean;
  readonly slice: { readonly thread?: { readonly id?: string } | null; readonly syncState?: string } | null | undefined;
  readonly mainState?: {
    readonly threadReadFailed?: boolean;
    readonly latestHistoryReadFailed?: boolean;
    readonly historyInitialized?: boolean;
    readonly transcriptChecking?: boolean;
    readonly historyError?: string;
  } | null;
  readonly isSideThreadExpired?: (id: string) => boolean;
}): boolean {
  const selectedId = typeof input.selectedThreadId === "string" ? input.selectedThreadId.trim() : "";
  if (!selectedId || input.creating || threadDeleted(selectedId) || input.isSideThreadExpired?.(selectedId)) return false;
  const st = input.mainState ?? readMainSessionState();
  return Boolean(
    !input.slice ||
      input.slice.syncState === "stale" ||
      input.slice.thread?.id !== selectedId ||
      st.threadReadFailed ||
      st.latestHistoryReadFailed ||
      st.historyInitialized === false ||
      st.transcriptChecking ||
      st.historyError,
  );
}

function readForkWarningText(warning?: unknown, permissionWarning?: unknown): string {
  return [warning, permissionWarning].filter((value): value is string => typeof value === "string" && value.length > 0).join("；");
}

// 按 6072e9be6 恢复（LP-0558）：旧位置 assets/harness/features/conversation/fork.js:52-84
export async function applyForkTurnOutcome(input: {
  readonly sourceThreadId: string;
  readonly originScope: string;
  readonly originSelectionToken?: string;
  readonly outcome: {
    readonly status: string;
    readonly threadId?: string | null;
    readonly warning?: string;
    readonly permissionWarning?: string;
    readonly error?: string;
  };
  readonly getCurrentState: () => {
    readonly selectedThreadId: string | null;
    readonly creating: boolean;
    readonly selectionToken?: string;
    readonly authScope: string;
  };
  readonly loadSidebar: () => Promise<unknown>;
  readonly selectForkedThread: (threadId: string) => Promise<unknown>;
  readonly focusPromptEditor?: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}): Promise<void> {
  const { outcome, originScope, originSelectionToken, sourceThreadId, getCurrentState, loadSidebar, selectForkedThread, focusPromptEditor, showNotice } = input;
  const current = getCurrentState();
  if (current.authScope !== originScope) return;
  if (outcome.status !== "created" || !outcome.threadId) {
    if (outcome.error) showNotice(outcome.error, true);
    return;
  }
  void Promise.resolve(loadSidebar()).catch((error: unknown) => {
    if (getCurrentState().authScope === originScope) {
      const msg = error instanceof Error ? error.message : String(error || "未知错误");
      showNotice(`分支已创建，会话列表刷新失败：${msg}`, true);
    }
  });
  const tokenMatches = !originSelectionToken || current.selectionToken === originSelectionToken;
  if (!current.creating && current.selectedThreadId === sourceThreadId && tokenMatches) {
    await selectForkedThread(outcome.threadId);
    const after = getCurrentState();
    if (after.authScope === originScope && !after.creating && after.selectedThreadId === outcome.threadId) {
      focusPromptEditor?.();
    }
  }
  if (getCurrentState().authScope === originScope) {
    const warning = readForkWarningText(outcome.warning, outcome.permissionWarning);
    showNotice(warning || "已分支到新聊天", Boolean(warning));
  }
}

function defaultValidForkResult(result: any, sourceId: any): boolean {
  const threadId = typeof result?.threadId === "string" ? result.threadId.trim() : "";
  return Boolean(
    result?.ok === true &&
      result.status === "created" &&
      result.sourceThreadId === sourceId &&
      threadId &&
      threadId !== sourceId &&
      result.conversationId === threadId,
  );
}

// 按 6072e9be6 恢复（LP-0558）：旧位置 assets/harness/features/conversation/fork.js:52-84
// 异步回执恢复通道中的 openForkResult：校验身份、防切走强跳（含 selectionToken）、捕获侧栏刷新失败并在落地后回焦编辑器。
export function createWorkspaceForkReceiptHandler(deps: {
  readonly validForkResult?: (result: any, sourceId: any) => boolean;
  readonly getDeviceId: () => string;
  readonly getScope: () => string;
  readonly getSelectedThreadId: () => string | null;
  readonly getSelectionToken: () => string;
  readonly loadSidebar: () => Promise<unknown>;
  readonly selectAndLoadThread: (threadId: string) => Promise<unknown>;
  readonly focusPromptEditor?: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}) {
  const isValidFork = deps.validForkResult ?? defaultValidForkResult;
  return async (record: any, result: any): Promise<void> => {
    if (!isValidFork(result, record?.payload?.threadId)) {
      throw new Error("分支回执身份不匹配，请核对原请求，不要重复创建");
    }
    const scope = deps.getScope();
    const deviceId = deps.getDeviceId();
    if ((record.deviceId && deviceId && record.deviceId !== deviceId) || (record.operationScope && scope && record.operationScope !== scope)) return;
    void Promise.resolve(deps.loadSidebar()).catch((error: unknown) => {
      if (scope === deps.getScope()) {
        const msg = error instanceof Error ? error.message : String(error || "未知错误");
        deps.showNotice(`分支已创建，会话列表刷新失败：${msg}`, true);
      }
    });
    const selectedId = deps.getSelectedThreadId() || readMainSessionState().selectedId;
    const tokenMatches = !record.selectionToken || deps.getSelectionToken() === record.selectionToken;
    if (selectedId === record.payload.threadId && tokenMatches) {
      await deps.selectAndLoadThread(result.threadId);
      if (scope === deps.getScope() && (deps.getSelectedThreadId() || readMainSessionState().selectedId) === result.threadId) {
        deps.focusPromptEditor?.();
      }
    }
    if (scope === deps.getScope()) {
      const warning = readForkWarningText(result.warning, result.permissionWarning);
      deps.showNotice(warning || "已分支到新聊天", Boolean(warning));
    }
  };
}
