// 每个请求保留自己的记录和只读重查定时器；pending 只是当前输入框的投影，不是整个工作区的写锁。
import { session } from "../core/state";
import { getMainConversationPane, notifySidePanesReceiptChanged, scheduleInitializedMainPaneMessages } from "../core/pane-registry";
import { pending, setPending } from "./pending-state";
import { privateInputScope } from "../session/capabilities";
import { receiptInView, receiptOwnerKey, syncReceiptActivity } from "./receipt-context";

const records = new Map<any, any>(),
  admissions = new Map<any, any>(),
  timers = new Map<any, any>();
export function allReceipts(): any {
  return pending && !records.has(pending.id) ? [...records.values(), pending] : [...records.values()];
}
export function receiptById(id?: any): any {
  return records.get(id) || (pending?.id === id ? pending : null);
}
export function receiptForPayload(payload?: any): any {
  if (!pending && !records.size) return null;
  const key: any = receiptOwnerKey(payload),
    scope: any = privateInputScope(session);
  return (
    allReceipts().find(
      (r: any) =>
        (!r.deviceId || r.deviceId === session?.device?.id) &&
        (!(r.operationScope || r.recoveryScope) || (r.operationScope || r.recoveryScope) === scope) &&
        key &&
        receiptOwnerKey(r.payload) === key,
    ) || null
  );
}
export function reserveReceipt(payload?: any): any {
  const key: any = JSON.stringify([privateInputScope(session), receiptOwnerKey(payload)]),
    token: any = {};
  if (admissions.has(key) || receiptForPayload(payload)) return null;
  admissions.set(key, token);
  return () => {
    if (admissions.get(key) === token) admissions.delete(key);
  };
}
export function syncReceiptView({ notifySide = true, prevHadPending = false }: any = {}): any {
  const prevPending = pending;
  const hadPending: any = prevHadPending || Boolean(prevPending);
  const nextPending: any = [...records.values()].find(receiptInView) || null;
  setPending(nextPending);
  // history-view.js 的消息操作栏以 !pending 门控编辑按钮；待确认回执从有到无时统一通知已初始化主面板重绘，
  // 覆盖人工确认、放弃等待、非重载回执结案及重读失败兜底等全部清除出口。
  if (hadPending && !nextPending) scheduleInitializedMainPaneMessages();
  if (notifySide && (prevPending !== nextPending || (hadPending && !nextPending))) {
    const mainPane: any = getMainConversationPane();
    mainPane?.handleReceiptChanged?.();
  }
  if (notifySide) notifySidePanesReceiptChanged();
}
export function syncReceiptSelection(): any {
  syncReceiptView({ notifySide: false });
  syncReceiptActivity({ notifySide: false });
}
export function installReceipt(record?: any): any {
  records.set(record.id, record);
  syncReceiptView();
}
export function removeReceipt(record?: any): any {
  if (!record) return;
  const hadPending: any = Boolean(pending);
  records.delete(record.id);
  clearTimeout(timers.get(record.id));
  timers.delete(record.id);
  if (pending?.id === record.id) setPending(null);
  syncReceiptView({ prevHadPending: hadPending });
}
export function retryReceipt(record?: any, delay?: any, check?: any): any {
  clearTimeout(timers.get(record.id));
  timers.set(
    record.id,
    setTimeout(() => {
      timers.delete(record.id);
      const current: any = receiptById(record.id);
      if (current) void check(current);
    }, delay),
  );
}
export function stopReceiptChecks(): any {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
}
export function clearReceiptRegistry(): any {
  stopReceiptChecks();
  records.clear();
  admissions.clear();
  setPending(null);
}
