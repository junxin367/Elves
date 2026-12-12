// 回执的界面归属：已有会话用原线程，新建首条还没有线程时用原项目和实例。授权变化不能借用旧记录。
import { getBusy, session, setBusy, setStopping, getStopping } from "../../core/state.js";
import {
  getConversationPanesForThread,
  getMainConversationPane,
  notifySidePanesReceiptChanged,
  readMainSessionState,
} from "../../core/pane-registry.js";
import { notice, syncNoticeOwner } from "../../ui/notice.js";
import { creationBackend, creationInstanceId, creationProject } from "../composer/creation-state.js";
import { sending, setSending } from "../composer/send-state.js";
import { privateInputScope } from "../session/capabilities.js";

export function receiptSurfaceForLocation() {
  // 同文档多实例架构下主会话与所有右侧面板共用主文档，回执归属按 payload.threadId 精确隔离。
  return "main";
}
export const receiptSurface = receiptSurfaceForLocation(globalThis.location);
export const receiptStorageKey = "elves-pending";
export const goalReceiptStorageKey = "elves-goal-composer-recoveries";
export function clearStoredReceipts(scope) {
  // 只有显式退出或换授权时才清理同源主/侧边存档；别的窗口已写入的新授权记录必须留下。
  const bases = ["elves-pending", "elves-goal-composer-recoveries"];
  try {
    const keys = new Set([...bases, receiptStorageKey, goalReceiptStorageKey]);
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (bases.some(base => key?.startsWith(`${base}:side:`))) keys.add(key);
    }
    for (const key of keys) {
      const raw = sessionStorage.getItem(key);
      if (!raw) continue;
      let values;
      try {
        values = JSON.parse(raw);
      } catch {
        sessionStorage.removeItem(key);
        continue;
      }
      const kept = (Array.isArray(values) ? values : [values]).filter(
        r => scope && (r?.operationScope || r?.recoveryScope) && (r.operationScope || r.recoveryScope) !== scope,
      );
      if (!kept.length) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(Array.isArray(values) ? kept : kept[0]));
    }
  } catch {
    /* 无存储权限时仍清理内存与当前授权的 IndexedDB。 */
  }
}
export function receiptBelongsHere(record) {
  return record?.receiptSurface
    ? record.receiptSurface === receiptSurface
    : receiptSurface === "main" || receiptSurface === `side:${record?.payload?.threadId}`;
}
export function receiptOwnerKey(payload) {
  if (typeof payload?.threadId === "string" && payload.threadId) return JSON.stringify(["thread", payload.threadId]);
  if (!payload || !("projectId" in payload || "backend" in payload)) return null;
  const backend = payload.backend || "codex";
  return JSON.stringify([
    "new",
    backend,
    payload.instanceId || (backend === "claude" ? session?.claudeInstanceId : null) || `${backend}:local`,
    payload.projectId || "",
  ]);
}
export function receiptInView(record) {
  if (
    !record ||
    !receiptBelongsHere(record) ||
    (record.deviceId && record.deviceId !== session?.device?.id) ||
    ((record.operationScope || record.recoveryScope) && (record.operationScope || record.recoveryScope) !== privateInputScope(session))
  )
    return false;
  const owner = receiptOwnerKey(record.payload);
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
const activities = new Set(),
  deferredErrors = new Map();
function receiptInVisibleSidePane(record) {
  const threadId = record?.payload?.threadId;
  if (typeof threadId !== "string" || !threadId) return false;
  if (
    (record.deviceId && record.deviceId !== session?.device?.id) ||
    ((record.operationScope || record.recoveryScope) && (record.operationScope || record.recoveryScope) !== privateInputScope(session))
  )
    return false;
  return getConversationPanesForThread(threadId).some(pane => pane?.isVisible?.() === true);
}
function canShowReceipt(record) {
  return (
    !globalThis.document?.hidden &&
    !globalThis.document?.querySelector?.(".workspace")?.hidden &&
    (receiptInView(record) || receiptInVisibleSidePane(record))
  );
}
export function captureReceiptOwner(payload) {
  return { payload, deviceId: session?.device?.id, operationScope: privateInputScope(session), receiptSurface };
}
export function receiptNotice(record, message, error = false) {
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
  const key = receiptOwnerKey(record.payload);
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
export function receiptActivityForPayload(payload) {
  if (!payload || !session) return { busy: false, stopping: false, sending: null };
  const owner = receiptOwnerKey(payload);
  if (!owner) return { busy: false, stopping: false, sending: null };
  const scope = privateInputScope(session);
  const matched = [...activities].filter(
    token =>
      (!token.deviceId || token.deviceId === session.device.id) &&
      (!token.operationScope || token.operationScope === scope) &&
      receiptOwnerKey(token.payload) === owner,
  );
  return {
    busy: matched.some(a => a.kind !== "stop"),
    stopping: matched.some(a => a.kind === "stop"),
    sending: matched.find(a => a.submission)?.submission || null,
  };
}
export function receiptActivityForThread(threadId) {
  if (!threadId) return { busy: false, stopping: false, sending: null };
  return receiptActivityForPayload({ threadId });
}
export function syncReceiptActivity({ notifySide = true } = {}) {
  const prevBusy = getBusy();
  const prevStopping = getStopping();
  const prevSending = sending;
  const current = [...activities].filter(receiptInView);
  const nextBusy = current.some(a => a.kind !== "stop");
  const nextStopping = current.some(a => a.kind === "stop");
  const nextSending = current.find(a => a.submission)?.submission || null;
  setBusy(nextBusy);
  setStopping(nextStopping);
  setSending(nextSending);
  syncReceiptNotices();
  const mainPane = getMainConversationPane();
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
export function syncReceiptNotices() {
  syncNoticeOwner();
  for (const [key, entry] of deferredErrors)
    if (canShowReceipt(entry.record)) {
      deferredErrors.delete(key);
      receiptNotice(entry.record, entry.message, true);
    }
}
export function beginReceiptActivity(payload, kind = "write", submission = null) {
  const token = { ...captureReceiptOwner(payload), kind, submission };
  activities.add(token);
  syncReceiptActivity();
  const finish = () => {
    if (activities.delete(token)) syncReceiptActivity();
  };
  // 供持有写活动锁的调用方在异步准备后复检同归属是否存在其他并发写活动，避免读取聚合态 busy 误锁死自身。
  finish.hasOtherBusy = () => {
    if (!session) return false;
    const owner = receiptOwnerKey(token.payload);
    if (!owner) return false;
    const scope = privateInputScope(session);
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
  finish.rebind = nextPayload => {
    if (!activities.has(token) || !nextPayload) return;
    token.payload = nextPayload;
    syncReceiptActivity();
  };
  return finish;
}
export function clearReceiptActivity() {
  activities.clear();
  deferredErrors.clear();
  syncReceiptActivity();
}
