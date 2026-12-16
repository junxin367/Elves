// 跨实例扩展写入并发调度器、snapshotSeq 防回滚与批量开关执行器。
// 严格对齐 assets/harness/features/settings/extension-matrix-model.js。

import { type ExtensionMatrixEntry, type ExtensionMatrixInstance, entryEnabledMap, formatInstanceDisplayLabel } from "./extensionTypes";

/** 并发开关响应防回滚判断：后端每次写入递增 snapshotSeq，仅新序号不小于已应用序号时覆盖状态。 */
export function shouldApplySnapshotSeq(currentSeq: unknown, incomingSeq: unknown): boolean {
  const cur = Number(currentSeq);
  const next = Number(incomingSeq);
  if (!Number.isFinite(next) || next <= 0) return true;
  if (!Number.isFinite(cur) || cur <= 0) return true;
  return next >= cur;
}

export interface InstanceMutationScheduler {
  enqueueInstance: <T>(instanceId: string, task: () => Promise<T> | T) => Promise<T>;
  enqueueBatch: <T>(instanceIds: readonly string[], task: () => Promise<T> | T) => Promise<T>;
  enqueueExclusive: <T>(task: () => Promise<T> | T) => Promise<T>;
  pendingCount: () => number;
}

/**
 * 用户要求（2026-12-10）：MCP 与 Skills 设置开关支持跨实例并发处理，替代原先单一全局串行队列：
 * - enqueueInstance(instanceId, task)：不同实例立即并发执行，同一实例内按序执行以衔接最新 expectedInstanceRevision；
 * - enqueueBatch(instanceIds, task)：等待所涉实例的前序任务汇合后单次并发批量执行，并占住这些实例队尾，不阻塞无关实例；
 * - enqueueExclusive(task)：供 upsert / import / delete / sync 等涉及仓库/多实例结构性变更的操作使用，等待在途任务排空后独占执行。
 */
export function createInstanceMutationScheduler(options: { onStart?: () => void; onFinish?: () => void } = {}): InstanceMutationScheduler {
  const { onStart, onFinish } = options;
  let exclusiveTail: Promise<unknown> = Promise.resolve();
  const instanceTails = new Map<string, Promise<unknown>>();
  let pending = 0;

  const begin = () => {
    pending += 1;
    onStart?.();
  };

  const end = () => {
    pending = Math.max(0, pending - 1);
    onFinish?.();
  };

  function enqueueExclusive<T>(task: () => Promise<T> | T): Promise<T> {
    begin();
    const waits = [exclusiveTail, ...instanceTails.values()];
    const run = Promise.all(waits)
      .catch(() => {})
      .then(() => task())
      .finally(() => end());
    exclusiveTail = run.catch(() => {});
    return run;
  }

  function enqueueInstance<T>(instanceId: string, task: () => Promise<T> | T): Promise<T> {
    const key = String(instanceId || "");
    if (!key) return enqueueExclusive(task);
    begin();
    const prevInst = instanceTails.get(key) ?? Promise.resolve();
    const barrier = exclusiveTail;
    const run = Promise.all([barrier, prevInst])
      .catch(() => {})
      .then(() => task())
      .finally(() => end());
    const settled = run.catch(() => {});
    const tracked = settled.finally(() => {
      if (instanceTails.get(key) === tracked) instanceTails.delete(key);
    });
    instanceTails.set(key, tracked);
    return run;
  }

  function enqueueBatch<T>(instanceIds: readonly string[], task: () => Promise<T> | T): Promise<T> {
    const keys = [...new Set(instanceIds.map(id => String(id || "")).filter(Boolean))];
    if (!keys.length) return enqueueExclusive(task);
    begin();
    const waits: Promise<unknown>[] = [exclusiveTail];
    for (const key of keys) {
      const prev = instanceTails.get(key);
      if (prev) waits.push(prev);
    }
    const run = Promise.all(waits)
      .catch(() => {})
      .then(() => task())
      .finally(() => end());
    const settled = run.catch(() => {});
    const tracked = settled.finally(() => {
      for (const key of keys) {
        if (instanceTails.get(key) === tracked) instanceTails.delete(key);
      }
    });
    for (const key of keys) {
      instanceTails.set(key, tracked);
    }
    return run;
  }

  return {
    enqueueInstance,
    enqueueBatch,
    enqueueExclusive,
    pendingCount: () => pending,
  };
}

export interface BatchToggleFailureItem {
  instanceId: string;
  label?: string;
  status?: number;
  code?: number | string;
  errorCode?: string;
  outcomeUnknown?: boolean;
  revisionConflict?: boolean;
  conflictInstanceId?: string;
  message?: string;
}

export interface BatchToggleOutcome {
  skipped: boolean;
  stale: boolean;
  succeeded: string[];
  failed: BatchToggleFailureItem[];
  conflictItem: BatchToggleFailureItem | null;
  errorMessage: string;
}

export interface ExecuteBatchToggleOptions<TResponse = Record<string, unknown>> {
  request: (body: Record<string, unknown>) => Promise<TResponse>;
  id: string;
  itemLabel?: string;
  enabled: boolean;
  targetIds: readonly string[];
  latestItem: ExtensionMatrixEntry | null | undefined;
  latestInstances: readonly ExtensionMatrixInstance[];
  registryRevision: string;
  unsupportedPattern?: RegExp;
  isPauseWriteError?: (error: unknown, options?: { allowPlain409?: boolean }) => boolean;
  applySnapshot?: (res: TResponse) => void;
  isStale?: () => boolean;
}

export function isPauseWriteError(error: unknown, options: { allowPlain409?: boolean } = {}): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as Record<string, unknown>;
  const httpStatus = typeof err.status === "number" ? err.status : typeof err.code === "number" ? err.code : undefined;
  return (
    err.revisionConflict === true ||
    err.errorCode === "revisionConflict" ||
    err.code === "revisionConflict" ||
    err.outcomeUnknown === true ||
    err.errorCode === "outcomeUnknown" ||
    err.code === "outcomeUnknown" ||
    (Boolean(options.allowPlain409) && httpStatus === 409)
  );
}

export function formatSyncReportSuffix(report?: { skippedOffline?: readonly unknown[]; failed?: readonly unknown[] } | null): string {
  if (!report) return "";
  const parts: string[] = [];
  if (report.skippedOffline?.length) {
    parts.push(`${report.skippedOffline.length} 个离线实例已跳过`);
  }
  if (report.failed?.length) {
    parts.push(`${report.failed.length} 个实例同步失败`);
  }
  return parts.length ? `（${parts.join("，")}）` : "";
}

interface PendingToggleTarget {
  instanceId: string;
  expectedInstanceRevision: string;
  inst: ExtensionMatrixInstance;
}

async function executeSerialToggleFallback<TResponse>(params: {
  request: (body: Record<string, unknown>) => Promise<TResponse>;
  id: string;
  label: string;
  verb: string;
  targetState: boolean;
  pendingTargets: readonly PendingToggleTarget[];
  registryRevision: string;
  checkPause: (error: unknown, options?: { allowPlain409?: boolean }) => boolean;
  applySnapshot?: (res: TResponse) => void;
  isStale?: () => boolean;
}): Promise<{ stale: boolean; succeeded: string[]; failed: BatchToggleFailureItem[] }> {
  const succeeded: string[] = [];
  const failed: BatchToggleFailureItem[] = [];
  for (const target of params.pendingTargets) {
    if (params.isStale?.()) return { stale: true, succeeded: [], failed: [] };
    try {
      const itemRes = await params.request({
        action: "toggle",
        id: params.id,
        instanceId: target.instanceId,
        enabled: params.targetState,
        expectedRegistryRevision: params.registryRevision || "",
        expectedInstanceRevision: target.expectedInstanceRevision,
      });
      if (params.isStale?.()) return { stale: true, succeeded: [], failed: [] };
      succeeded.push(target.instanceId);
      params.applySnapshot?.(itemRes);
    } catch (err) {
      if (params.isStale?.()) return { stale: true, succeeded: [], failed: [] };
      const rec = (err && typeof err === "object" ? err : {}) as Record<string, unknown>;
      const failItem: BatchToggleFailureItem = {
        instanceId: target.instanceId,
        label: formatInstanceDisplayLabel(target.inst),
        status: typeof rec.status === "number" ? rec.status : undefined,
        code: typeof rec.code === "number" || typeof rec.code === "string" ? rec.code : undefined,
        errorCode: typeof rec.errorCode === "string" ? rec.errorCode : undefined,
        outcomeUnknown: rec.outcomeUnknown === true,
        revisionConflict: rec.revisionConflict === true,
        conflictInstanceId: typeof rec.conflictInstanceId === "string" ? rec.conflictInstanceId : undefined,
        message: err instanceof Error && err.message ? err.message : `${params.verb} ${formatInstanceDisplayLabel(target.inst)} 的「${params.label}」失败`,
      };
      failed.push(failItem);
      if (params.checkPause(failItem, { allowPlain409: true })) break;
    }
  }
  return { stale: false, succeeded, failed };
}

export async function executeBatchToggle<TResponse extends { batchReport?: { succeeded?: string[]; failed?: BatchToggleFailureItem[] } }>(
  options: ExecuteBatchToggleOptions<TResponse>,
): Promise<BatchToggleOutcome> {
  const {
    request,
    id,
    itemLabel,
    enabled,
    targetIds,
    latestItem,
    latestInstances,
    registryRevision,
    unsupportedPattern,
    isPauseWriteError: checkPause = isPauseWriteError,
    applySnapshot,
    isStale,
  } = options;
  const targetState = Boolean(enabled);
  const verb = targetState ? "开启" : "关闭";
  const label = String(itemLabel || id || "");
  if (!latestItem) {
    return { skipped: true, stale: false, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
  }

  const latestById = new Map(latestInstances.map(inst => [inst.id, inst]));
  const currentEnabled = entryEnabledMap(latestItem);
  const pendingTargets: PendingToggleTarget[] = [];
  for (const instId of targetIds) {
    const latestInst = latestById.get(instId);
    if (!latestInst || !latestInst.available) continue;
    if (Boolean(currentEnabled[latestInst.id]) === targetState) continue;
    pendingTargets.push({
      instanceId: latestInst.id,
      expectedInstanceRevision: latestInst.revision || "",
      inst: latestInst,
    });
  }
  if (!pendingTargets.length) {
    return { skipped: true, stale: false, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
  }

  let succeeded: string[] = [];
  let failed: BatchToggleFailureItem[] = [];
  try {
    const res = await request({
      action: "toggleBatch",
      id,
      enabled: targetState,
      targets: pendingTargets.map(({ instanceId, expectedInstanceRevision }) => ({
        instanceId,
        expectedInstanceRevision,
      })),
      expectedRegistryRevision: registryRevision || "",
    });
    if (isStale?.()) return { skipped: false, stale: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
    applySnapshot?.(res);
    succeeded = Array.isArray(res?.batchReport?.succeeded) ? [...res.batchReport.succeeded] : [];
    failed = Array.isArray(res?.batchReport?.failed) ? [...res.batchReport.failed] : [];
  } catch (error) {
    const errObj = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
    const httpStatus = typeof errObj.status === "number" ? errObj.status : typeof errObj.code === "number" ? errObj.code : undefined;
    const errMsg = error instanceof Error ? error.message : String(errObj.message || "");
    const unsupportedBatch = httpStatus === 400 && unsupportedPattern instanceof RegExp && unsupportedPattern.test(errMsg);
    if (!unsupportedBatch) throw error;

    const fallbackResult = await executeSerialToggleFallback({
      request,
      id,
      label,
      verb,
      targetState,
      pendingTargets,
      registryRevision,
      checkPause,
      applySnapshot,
      isStale,
    });
    if (fallbackResult.stale) {
      return { skipped: false, stale: true, succeeded: [], failed: [], conflictItem: null, errorMessage: "" };
    }
    succeeded = fallbackResult.succeeded;
    failed = fallbackResult.failed;
  }

  let conflictItem: BatchToggleFailureItem | null = null;
  let errorMessage = "";
  if (failed.length > 0) {
    conflictItem = failed.find(item => checkPause(item, { allowPlain409: true })) ?? null;
    const first = failed[0];
    const reason = first?.message || `${verb}「${label}」失败`;
    const prefix =
      succeeded.length > 0
        ? `已${verb} ${succeeded.length} 个实例，${failed.length} 个失败：`
        : failed.length > 1
          ? `${failed.length} 个实例${verb}失败：`
          : "";
    errorMessage = `${prefix}${reason}`;
  }
  return { skipped: false, stale: false, succeeded, failed, conflictItem, errorMessage };
}
