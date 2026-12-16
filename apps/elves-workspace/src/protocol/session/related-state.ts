// 关联会话共享状态：关联与侧边会话视图、操作记录与计时器、侧边新建与返回状态。

import { $ } from "../ui/host-hooks";
import { updateSessionMenuAria } from "../../../../../assets/harness/background-tasks.js";
import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { getSidebar } from "../core/state";
import { randomId } from "../core/util";
import { sessionMenu, sessionTools } from "./shell-hooks";

export let relatedSessionView: any = null;
export function setRelatedSessionView(value?: any): any {
  relatedSessionView = value;
  const mainPane: any = getMainConversationPane();
  if (mainPane?.state) mainPane.state.relatedView = value;
  return relatedSessionView;
}
export let relatedBackPending: any = false;
export function setRelatedBackPending(value?: any): any {
  return (relatedBackPending = value);
}
export let relatedExitTransition: any = null;
export function setRelatedExitTransition(value?: any): any {
  return (relatedExitTransition = value);
}
export let sideCreationView: any = null;
export function setSideCreationView(value?: any): any {
  return (sideCreationView = value);
}
export let relatedMenuTimer: any = null,
  relatedOperationTimer: any = null,
  relatedSessionCheckTimer: any = null;
export function setRelatedOperationTimer(value?: any): any {
  return (relatedOperationTimer = value);
}
export function setRelatedSessionCheckTimer(value?: any): any {
  return (relatedSessionCheckTimer = value);
}
export function setRelatedMenuTimer(value?: any): any {
  return (relatedMenuTimer = value);
}
export let transientHistoryView: any = null,
  restoringTransientHistory: any = null;
export function setTransientHistoryView(value?: any): any {
  return (transientHistoryView = value);
}
export function setRestoringTransientHistory(value?: any): any {
  return (restoringTransientHistory = value);
}
export const relatedThreadViews = new Map<any, any>(),
  relatedThreadOperations = new Map<any, any>();
// 缓存同授权下已确认的 Claude/Antigravity 会话子智能体与侧边能力，避免 rebind 暂态下菜单与正文卡片闪现禁用态（UI-007）。
export const threadSubagentCapabilities = new Map<any, any>();
export const threadSideCapabilities = new Map<any, any>();
export function syncRelatedMenuCapabilities(): any {
  sessionMenu?.updateContext?.();
  sessionTools?.updateContext?.();
}
export const relatedHistoryKey = "elvesRelatedSession",
  relatedOperationStorageKey = "elves-related-operations";
export const sideCreationHistoryKey = "elvesSideCreation";
export const conversationHistoryKey = "elvesConversationPosition";
export const relatedNavigationOwner = randomId();
export function syncSideThreadUnread(): any {
  const trigger: any = $("#open-session-tools");
  if (!trigger) return;
  const unread: any =
    !readMainSessionState().creating &&
    !relatedSessionView &&
    (getSidebar()?.unreadSideThreads || []).some((item: any) => item.parentThreadId === readMainSessionState().selectedId);
  trigger.classList.toggle("has-unread-side-thread", unread);
  // 侧边未读和后台任务是两个独立状态；更新左下角时保留右上角任务提示及无障碍说明。
  updateSessionMenuAria(trigger);
}
export function sessionMenuIsOpen(): any {
  if (relatedSessionView) return false;
  return typeof sessionMenu?.isOpen === "function" ? sessionMenu.isOpen() : !!sessionMenu?.isOpen;
}
export function conversationHistoryPosition(state?: any): any {
  const value: any = state?.[conversationHistoryKey];
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
export function stopRelatedSessionTimers(): any {
  clearTimeout(relatedMenuTimer);
  relatedMenuTimer = null;
  clearTimeout(relatedOperationTimer);
  relatedOperationTimer = null;
  clearTimeout(relatedSessionCheckTimer);
  relatedSessionCheckTimer = null;
}
export function persistRelatedOperations(required: any = false): any {
  try {
    const records: any = [...relatedThreadOperations.values()].map((record: any) => ({
      id: record.id,
      action: record.action,
      scope: record.scope,
      parentThreadId: record.parentThreadId,
      threadId: record.threadId,
      state: record.state,
      selectionToken: record.selectionToken,
      autoOpen: record.autoOpen,
      time: record.time,
      ...(typeof record.message === "string" && record.message ? { message: record.message } : {}),
      ...(record.terminalUnknown === true ? { terminalUnknown: true } : {}),
    }));
    if (records.length) sessionStorage.setItem(relatedOperationStorageKey, JSON.stringify(records));
    else sessionStorage.removeItem(relatedOperationStorageKey);
  } catch {
    if (required) throw new Error("无法保存侧边会话操作回执，操作未提交。请允许浏览器会话存储。");
  }
}
export function relatedOperationKey(record?: any): any {
  return JSON.stringify([record.scope, record.action, record.parentThreadId, record.threadId || null]);
}
