// 每个请求保留自己的记录和只读重查定时器；pending 只是当前输入框的投影，不是整个工作区的写锁。
import { session } from "../../core/state.js";
import { getMainConversationPane, notifySidePanesReceiptChanged } from "../../core/pane-registry.js";
import { pending, setPending } from "./pending-state.js";
import { privateInputScope } from "../session/capabilities.js";
import { receiptInView, receiptOwnerKey, syncReceiptActivity } from "./receipt-context.js";

const records = new Map(), admissions = new Map(), timers = new Map();
export function allReceipts() {
  return pending && !records.has(pending.id) ? [...records.values(), pending] : [...records.values()];
}
export function receiptById(id) { return records.get(id) || (pending?.id === id ? pending : null); }
export function receiptForPayload(payload) {
  if (!pending && !records.size) return null;
  const key = receiptOwnerKey(payload), scope = privateInputScope(session);
  return allReceipts().find(r => (!r.deviceId || r.deviceId === session?.device?.id)
    && (!(r.operationScope || r.recoveryScope) || (r.operationScope || r.recoveryScope) === scope)
    && key && receiptOwnerKey(r.payload) === key) || null;
}
export function reserveReceipt(payload) {
  const key = JSON.stringify([privateInputScope(session), receiptOwnerKey(payload)]), token = {};
  if (admissions.has(key) || receiptForPayload(payload)) return null;
  admissions.set(key, token);
  return () => { if (admissions.get(key) === token) admissions.delete(key); };
}
function scheduleMainPaneAfterPendingClear() {
  // history-view.js 的消息操作栏以 !pending 门控编辑按钮；待确认回执从有到无时统一通知已初始化主面板重绘，
  // 覆盖人工确认、放弃等待、非重载回执结案及重读失败兜底等全部清除出口。
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane?.threadId && mainPane.state?.historyInitialized && !mainPane.state?.creating) {
    mainPane.scheduleMessages?.();
  }
}
export function syncReceiptView({ notifySide = true, prevHadPending = false } = {}) {
  const prevPending = pending;
  const hadPending = prevHadPending || Boolean(prevPending);
  const nextPending = [...records.values()].find(receiptInView) || null;
  setPending(nextPending);
  if (hadPending && !nextPending) scheduleMainPaneAfterPendingClear();
  if (notifySide && (prevPending !== nextPending || (hadPending && !nextPending))) {
    const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
    mainPane?.handleReceiptChanged?.();
  }
  if (notifySide && typeof notifySidePanesReceiptChanged === "function") notifySidePanesReceiptChanged();
}
export function syncReceiptSelection() {
  syncReceiptView({ notifySide: false });
  syncReceiptActivity({ notifySide: false });
}
export function installReceipt(record) {
  records.set(record.id, record);
  syncReceiptView();
}
export function removeReceipt(record) {
  if (!record) return;
  const hadPending = Boolean(pending);
  records.delete(record.id); clearTimeout(timers.get(record.id)); timers.delete(record.id);
  if (pending?.id === record.id) setPending(null);
  syncReceiptView({ prevHadPending: hadPending });
}
export function retryReceipt(record, delay, check) {
  clearTimeout(timers.get(record.id));
  timers.set(record.id, setTimeout(() => {
    timers.delete(record.id);
    const current = receiptById(record.id);
    if (current) void check(current);
  }, delay));
}
export function stopReceiptChecks() { for (const timer of timers.values()) clearTimeout(timer); timers.clear(); }
export function clearReceiptRegistry() {
  stopReceiptChecks(); records.clear(); admissions.clear(); setPending(null);
}
