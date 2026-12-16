// 会话删除状态：删除记录的持久化与恢复、删除中判断与侧栏过滤。api.js 据此拒绝对删除中或已删除会话的操作，本模块须保持在最底层，只依赖 core。

import { readMainSessionState } from "../core/pane-registry";
import { session } from "../core/state";

export const threadDeletions = new Map<any, any>(),
  threadDeletionChecks = new Set<any>(),
  threadDeletionPollTimers = new Map<any, any>();
export const threadDeletionStorageKey = "elves-thread-deletions";
// 用户要求：对齐线上效果，协议规则以旧模块为准；抽取删除记录恢复校验纯函数供 sidebarStore 委托复用。
export function parseRestoredThreadDeletionRecords(raw?: any): any {
  const restored: any = [];
  try {
    const records: any = JSON.parse(raw || "[]");
    if (Array.isArray(records))
      for (const record of records) {
        if (
          typeof record?.deviceId !== "string" ||
          typeof record.threadId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,120}$/.test(record.threadId) ||
          !["submitting", "pending", "unknown", "deleted"].includes(record.state) ||
          (record.state !== "deleted" && (typeof record.id !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(record.id)))
        )
          continue;
        restored.push({
          ...record,
          state: record.state === "submitting" ? "unknown" : record.state,
        });
      }
  } catch {}
  return restored;
}
// 从会话存储恢复删除会话的待核对记录；提交中的记录恢复为结果未知。
export function restoreThreadDeletions(): any {
  try {
    for (const record of parseRestoredThreadDeletionRecords(sessionStorage.getItem(threadDeletionStorageKey))) {
      threadDeletions.set(JSON.stringify([record.deviceId, record.threadId]), record);
    }
  } catch {}
}
export function threadDeletionKey(id?: any, deviceId: any = session?.device.id): any {
  return JSON.stringify([deviceId, id]);
}
export function threadDeleted(id?: any, deviceId: any = session?.device.id): any {
  return threadDeletions.get(threadDeletionKey(id, deviceId))?.state === "deleted";
}
export function threadDeletionLocked(id: any = readMainSessionState().selectedId): any {
  const record: any = threadDeletions.get(threadDeletionKey(id));
  return !!record && record.state !== "deleted";
}
export function setThreadDeletion(key?: any, record?: any, required: any = false): any {
  const previous: any = threadDeletions.get(key);
  if (record && !Number.isFinite(record.time)) record.time = Date.now();
  if (record) threadDeletions.set(key, record);
  else threadDeletions.delete(key);
  if (!record || record.state !== "pending") clearThreadDeletionPoll(key);
  try {
    sessionStorage.setItem(threadDeletionStorageKey, JSON.stringify([...threadDeletions.values()].filter((value: any) => value.state !== "confirming")));
  } catch {
    if (required) {
      if (previous) threadDeletions.set(key, previous);
      else threadDeletions.delete(key);
      throw new Error("无法保存删除回执，会话未删除。请允许此网页使用浏览器会话存储。");
    }
  }
}
export function filterDeletedSidebar(value?: any, deviceId: any = session?.device.id): any {
  if (!value) return;
  const keep = (item: any) => !threadDeleted(item.id, deviceId);
  value.recent = value.recent.filter(keep);
  value.pinnedThreads = value.pinnedThreads.filter(keep);
  for (const project of value.projects) project.threads = project.threads.filter(keep);
}
export function clearThreadDeletionPoll(key?: any): any {
  if (typeof threadDeletionPollTimers === "undefined") return;
  const timer: any = threadDeletionPollTimers.get(key);
  if (timer != null && typeof clearTimeout === "function") clearTimeout(timer);
  threadDeletionPollTimers.delete(key);
}
export function clearAllThreadDeletionPolls(): any {
  if (typeof threadDeletionPollTimers === "undefined") return;
  if (typeof clearTimeout === "function") {
    for (const timer of threadDeletionPollTimers.values()) clearTimeout(timer);
  }
  threadDeletionPollTimers.clear();
}
