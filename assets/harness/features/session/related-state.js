// 关联会话共享状态：关联与侧边会话视图、操作记录与计时器、侧边新建与返回状态。

import { $ } from "../../ui/dom.js";
import { updateSessionMenuAria } from "../../background-tasks.js";
import { getMainConversationPane, readMainSessionState } from "../../core/pane-registry.js";
import { getSidebar } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { sessionMenu, sessionTools } from "../shell-state.js";

export let relatedSessionView = null;
export function setRelatedSessionView(value) {
  relatedSessionView = value;
  const mainPane = getMainConversationPane();
  if (mainPane?.state) mainPane.state.relatedView = value;
  return relatedSessionView;
}
export let relatedBackPending = false;
export function setRelatedBackPending(value) {
  return (relatedBackPending = value);
}
export let relatedExitTransition = null;
export function setRelatedExitTransition(value) {
  return (relatedExitTransition = value);
}
export let sideCreationView = null;
export function setSideCreationView(value) {
  return (sideCreationView = value);
}
export let relatedMenuTimer = null,
  relatedOperationTimer = null,
  relatedSessionCheckTimer = null;
export function setRelatedOperationTimer(value) {
  return (relatedOperationTimer = value);
}
export function setRelatedSessionCheckTimer(value) {
  return (relatedSessionCheckTimer = value);
}
export function setRelatedMenuTimer(value) {
  return (relatedMenuTimer = value);
}
export let transientHistoryView = null,
  restoringTransientHistory = null;
export function setTransientHistoryView(value) {
  return (transientHistoryView = value);
}
export function setRestoringTransientHistory(value) {
  return (restoringTransientHistory = value);
}
export const relatedThreadViews = new Map(),
  relatedThreadOperations = new Map();
// 缓存同授权下已确认的 Claude/Antigravity 会话子智能体与侧边能力，避免 rebind 暂态下菜单与正文卡片闪现禁用态（UI-007）。
export const threadSubagentCapabilities = new Map();
export const threadSideCapabilities = new Map();
export function syncRelatedMenuCapabilities() {
  sessionMenu?.updateContext?.();
  sessionTools?.updateContext?.();
}
export const relatedHistoryKey = "elvesRelatedSession",
  relatedOperationStorageKey = "elves-related-operations";
export const sideCreationHistoryKey = "elvesSideCreation";
export const conversationHistoryKey = "elvesConversationPosition";
export const relatedNavigationOwner = randomId();
export function syncSideThreadUnread() {
  const trigger = $("#open-session-tools");
  if (!trigger) return;
  const unread =
    !readMainSessionState().creating &&
    !relatedSessionView &&
    (getSidebar()?.unreadSideThreads || []).some(item => item.parentThreadId === readMainSessionState().selectedId);
  trigger.classList.toggle("has-unread-side-thread", unread);
  // 侧边未读和后台任务是两个独立状态；更新左下角时保留右上角任务提示及无障碍说明。
  updateSessionMenuAria(trigger);
}
export function sessionMenuIsOpen() {
  if (relatedSessionView) return false;
  return typeof sessionMenu?.isOpen === "function" ? sessionMenu.isOpen() : !!sessionMenu?.isOpen;
}
export function conversationHistoryPosition(state) {
  const value = state?.[conversationHistoryKey];
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
export function stopRelatedSessionTimers() {
  clearTimeout(relatedMenuTimer);
  relatedMenuTimer = null;
  clearTimeout(relatedOperationTimer);
  relatedOperationTimer = null;
  clearTimeout(relatedSessionCheckTimer);
  relatedSessionCheckTimer = null;
}
export function persistRelatedOperations(required = false) {
  try {
    const records = [...relatedThreadOperations.values()].map(record => ({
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
export function relatedOperationKey(record) {
  return JSON.stringify([record.scope, record.action, record.parentThreadId, record.threadId || null]);
}
