// 回执的界面归属：已有会话用原线程，新建首条还没有线程时用原项目和实例。授权变化不能借用旧记录。
import { getBusy, session, setBusy, setStopping, getStopping } from "../core/state";
import { getConversationPanesForThread, getMainConversationPane, notifySidePanesReceiptChanged, readMainSessionState } from "../core/pane-registry";
import { notice, syncNoticeOwner } from "../ui/host-hooks";
import { creationBackend, creationInstanceId, creationProject } from "../composer/creation-state";
import { sending, setSending } from "../composer/send-state";
import { privateInputScope } from "../session/capabilities";

// 同文档回执保留落盘来源值，实际面板归属仍按 payload.threadId 隔离。
export const receiptSurface = "main";
export const receiptStorageKey = "elves-pending";
export const goalReceiptStorageKey = "elves-goal-composer-recoveries";
export function clearStoredReceipts(scope?: any): any {
  // 仅在显式退出或换授权时清理旧版分窗存档；保留不属于本次失效授权的记录。
  const bases: any = ["elves-pending", "elves-goal-composer-recoveries"];
  try {
    const keys = new Set<any>([...bases, receiptStorageKey, goalReceiptStorageKey]);
    for (let i: any = 0; i < sessionStorage.length; i++) {
      const key: any = sessionStorage.key(i);
      if (bases.some((base: any) => key?.startsWith(`${base}:side:`))) keys.add(key);
    }
    for (const key of keys) {
      const raw: any = sessionStorage.getItem(key);
      if (!raw) continue;
      let values: any;
      try {
        values = JSON.parse(raw);
      } catch {
        sessionStorage.removeItem(key);
        continue;
      }
      const kept: any = (Array.isArray(values) ? values : [values]).filter(
        (r: any) => scope && (r?.operationScope || r?.recoveryScope) && (r.operationScope || r.recoveryScope) !== scope,
      );
      if (!kept.length) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(Array.isArray(values) ? kept : kept[0]));
    }
  } catch {
    /* 无存储权限时仍清理内存与当前授权的 IndexedDB。 */
  }
}
export function receiptBelongsHere(record?: any): any {
  return !record?.receiptSurface || record.receiptSurface === receiptSurface;
}
export function receiptOwnerKey(payload?: any): any {
  if (typeof payload?.threadId === "string" && payload.threadId) return JSON.stringify(["thread", payload.threadId]);
  if (!payload || !("projectId" in payload || "backend" in payload)) return null;
  const backend: any = payload.backend || "codex";
  return JSON.stringify([
    "new",
    backend,
    payload.instanceId || (backend === "claude" ? session?.claudeInstanceId : null) || `${backend}:local`,
    payload.projectId || "",
  ]);
}
export function receiptInView(record?: any): any {
  if (
    !record ||
    !receiptBelongsHere(record) ||
    (record.deviceId && record.deviceId !== session?.device?.id) ||
    ((record.operationScope || record.recoveryScope) && (record.operationScope || record.recoveryScope) !== privateInputScope(session))
  )
    return false;
  const owner: any = receiptOwnerKey(record.payload);
  if (!owner) return false; // 不猜损坏记录属于当前会话；可恢复的原件按请求 ID 从 IndexedDB 补回。
  return (
    owner ===
    receiptOwnerKey(
      readMainSessionState().selectedId
        ? { threadId: readMainSessionState().selectedId }
        : readMainSessionState().creating
          ? { backend: creationBackend, instanceId: creationInstanceId, projectId: creationProject }
          : null,
    )
  );
}
const activities = new Set<any>(),
  deferredErrors = new Map<any, any>();
function receiptInVisibleSidePane(record?: any): any {
  const threadId: any = record?.payload?.threadId;
  if (typeof threadId !== "string" || !threadId) return false;
  if (
    (record.deviceId && record.deviceId !== session?.device?.id) ||
    ((record.operationScope || record.recoveryScope) && (record.operationScope || record.recoveryScope) !== privateInputScope(session))
  )
    return false;
  return getConversationPanesForThread(threadId).some((pane: any) => pane?.isVisible?.() === true);
}
function canShowReceipt(record?: any): any {
  return (
    !globalThis.document?.hidden &&
    !(globalThis.document?.querySelector?.(".workspace") as any)?.hidden &&
    (receiptInView(record) || receiptInVisibleSidePane(record))
  );
}
export function captureReceiptOwner(payload?: any): any {
  return { payload, deviceId: session?.device?.id, operationScope: privateInputScope(session), receiptSurface };
}
export function receiptNotice(record?: any, message?: any, error: any = false): any {
  if (
    !record ||
    !session ||
    !receiptBelongsHere(record) ||
    (record.deviceId && record.deviceId !== session.device.id) ||
    ((record.operationScope || record.recoveryScope) && (record.operationScope || record.recoveryScope) !== privateInputScope(session))
  )
    return;
  if (canShowReceipt(record)) {
    notice(message, error, () => canShowReceipt(record));
    return;
  }
  // 不把后台成功提示带到另一会话；失败保留原文，回到来源会话再提示。
  const key: any = receiptOwnerKey(record.payload);
  if (error && key)
    deferredErrors.set(key, {
      record: {
        payload: {
          threadId: record.payload?.threadId,
          projectId: record.payload?.projectId,
          backend: record.payload?.backend,
          instanceId: record.payload?.instanceId,
        },
        operationScope: record.operationScope || record.recoveryScope,
        deviceId: record.deviceId,
        receiptSurface: record.receiptSurface,
      },
      message,
    });
}
export function receiptActivityForPayload(payload?: any): any {
  if (!payload || !session) return { busy: false, stopping: false, sending: null };
  const owner: any = receiptOwnerKey(payload);
  if (!owner) return { busy: false, stopping: false, sending: null };
  const scope: any = privateInputScope(session);
  const matched: any = [...activities].filter(
    (token: any) =>
      (!token.deviceId || token.deviceId === session.device.id) &&
      (!token.operationScope || token.operationScope === scope) &&
      receiptOwnerKey(token.payload) === owner,
  );
  return {
    busy: matched.some((a: any) => a.kind !== "stop"),
    stopping: matched.some((a: any) => a.kind === "stop"),
    sending: matched.find((a: any) => a.submission)?.submission || null,
  };
}
export function receiptActivityForThread(threadId?: any): any {
  if (!threadId) return { busy: false, stopping: false, sending: null };
  return receiptActivityForPayload({ threadId });
}
export function syncReceiptActivity({ notifySide = true }: any = {}): any {
  const prevBusy: any = getBusy();
  const prevStopping: any = getStopping();
  const prevSending = sending;
  const current: any = [...activities].filter(receiptInView);
  const nextBusy: any = current.some((a: any) => a.kind !== "stop");
  const nextStopping: any = current.some((a: any) => a.kind === "stop");
  const nextSending: any = current.find((a: any) => a.submission)?.submission || null;
  setBusy(nextBusy);
  setStopping(nextStopping);
  setSending(nextSending);
  syncReceiptNotices();
  const mainPane: any = getMainConversationPane();
  // history-view.js 的消息操作栏同时依赖 !busy && !stopping；任意写活动锁从阻塞态收敛为可用态时统一通知主面板重绘，
  // 避免队列编辑、排序、定时撤回、慢回执同步或停止收尾后编辑按钮停留在隐藏态。
  if ((prevBusy && !nextBusy) || (prevStopping && !nextStopping)) {
    if (mainPane?.threadId && mainPane.state?.historyInitialized && !mainPane.state?.creating) {
      mainPane.scheduleMessages?.();
    }
  }
  // 同线程主/侧双开时，侧边面板发起、结束活动或跨面板提前释放 sendSyncSatisfied 也须通知主面板刷新输入区，
  // 仅在 notifySide=true（非主面板自身 onBeforeComposerUpdate 同步）且主视图活动态实际变化时触发，避免冗余重绘与重入。
  if (notifySide && (prevBusy !== nextBusy || prevStopping !== nextStopping || prevSending !== nextSending)) {
    mainPane?.handleReceiptChanged?.();
  }
  if (notifySide) notifySidePanesReceiptChanged();
}
export function syncReceiptNotices(): any {
  syncNoticeOwner();
  for (const [key, entry] of deferredErrors)
    if (canShowReceipt(entry.record)) {
      deferredErrors.delete(key);
      receiptNotice(entry.record, entry.message, true);
    }
}
export function beginReceiptActivity(payload?: any, kind: any = "write", submission: any = null): any {
  const token: any = { ...captureReceiptOwner(payload), kind, submission };
  activities.add(token);
  syncReceiptActivity();
  const finish = () => {
    if (activities.delete(token)) syncReceiptActivity();
  };
  // 供持有写活动锁的调用方在异步准备后复检同归属是否存在其他并发写活动，避免读取聚合态 busy 误锁死自身。
  finish.hasOtherBusy = () => {
    if (!session) return false;
    const owner: any = receiptOwnerKey(token.payload);
    if (!owner) return false;
    const scope: any = privateInputScope(session);
    for (const entry of activities) {
      if (entry === token || entry.kind === "stop") continue;
      if (
        (!entry.deviceId || entry.deviceId === session.device.id) &&
        (!entry.operationScope || entry.operationScope === scope) &&
        receiptOwnerKey(entry.payload) === owner
      ) {
        return true;
      }
    }
    return false;
  };
  // 新建或切换目标会话拿到正式 threadId 后同步迁移活动归属，避免“同步中…”在切页瞬间失效或串回空白新建页。
  finish.rebind = (nextPayload: any) => {
    if (!activities.has(token) || !nextPayload) return;
    token.payload = nextPayload;
    syncReceiptActivity();
  };
  return finish;
}
export function clearReceiptActivity(): any {
  activities.clear();
  deferredErrors.clear();
  syncReceiptActivity();
}
