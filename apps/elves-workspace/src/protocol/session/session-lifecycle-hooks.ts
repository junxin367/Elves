// 会话连接与页面生命周期协议模块的薄宿主回调注册表：
// 承载原样迁移自 6072e9be6 的 connection.ts / lifecycle.ts / page-lifecycle.ts 所调用的视图/宿主副作用钩子，
// 避免搬入已随 React 整壳退役的旧 Vanilla DOM 实现，同时保持协议规则真源的函数体逐字对齐。

import { getSyncAppearanceThemeControls } from "../../../../../assets/harness/features/appearance/theme.js";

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
