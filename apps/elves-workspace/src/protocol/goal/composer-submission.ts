// 按 6072e9be6 恢复（LP-0597）：旧位置 assets/harness/features/goal/composer-submission.js:37-237
// 目标输入提交确认控制器：提供待确认回执写入降级（updateGoalComposerPending）、分阶段目标回执结案（applyGoalComposerReceipt）与人工核对解锁（manuallyResolveGoalComposer）。

import { recoveryStorageMessage } from "../../../../../assets/harness/recovery-store.js";
import { validRelatedThreadId } from "../session/capabilities";
import {
  goalComposerAction,
  goalComposerReceiptMessage,
  goalComposerRecoveries as defaultGoalComposerRecoveries,
  goalReceiptOutcome,
  goalRecordThreadId,
  goalSubmissionState,
} from "./state";

export interface GoalComposerSubmissionPane {
  readonly primaryMain?: boolean;
  readonly applyGoalUpdate?: (
    goal: unknown,
    options: { readonly threadId: string; readonly expectedVersion: number | null; readonly broadcast: boolean },
  ) => void;
  readonly handleReceiptChanged?: () => void;
  readonly reloadThread?: () => Promise<unknown> | void;
}

export interface GoalComposerSubmissionDeps {
  readonly getDeviceId: () => string;
  readonly getScope: () => string | null;
  readonly getSelectedThreadId: () => string | null;
  readonly isCreating: () => boolean;
  readonly isBusy: () => boolean;
  readonly isConnected: () => boolean;
  readonly isEditingMessage?: () => boolean;
  readonly isEditingQueuedMessage?: () => boolean;
  readonly goalComposerRecoveries?: Map<string, any>;
  readonly persistGoalComposerRecoveries: (required?: boolean) => void;
  readonly savePending: (record: any, previous?: any) => void;
  readonly installReceipt: (record: any) => void;
  readonly receiptById: (id: string) => any;
  readonly getPendingReceipt?: () => any;
  readonly receiptInView?: (record: any) => boolean;
  readonly draftKey?: () => string;
  readonly newDraftKey?: (projectId?: string | null, backend?: string | null, instanceId?: string | null) => string;
  readonly snapshotDraft?: () => any;
  readonly matchingDraft?: (currentDraft: any, payload: any) => boolean;
  readonly clearSubmittedDraft: (payload: any, clearVisible?: boolean) => void;
  readonly storeDraft?: (threadId: string, draft: any) => void;
  readonly hasDraftForThread?: (threadId: string) => boolean;
  readonly isThreadDeleted: (threadId: string, deviceId?: string) => boolean;
  readonly recoveryStorePut?: (scope: string, records: readonly { readonly kind: string; readonly id: string; readonly value: unknown }[]) => Promise<unknown>;
  readonly getPanesForThread?: (threadId: string, options?: { readonly includeMain?: boolean }) => readonly GoalComposerSubmissionPane[];
  readonly selectThread: (threadId: string, options?: { readonly closeSidebar?: boolean }) => Promise<unknown>;
  readonly selectCreatedThread: (threadId: string) => Promise<unknown>;
  readonly reloadThread: (threadId?: string) => Promise<unknown>;
  readonly loadSidebar: (options?: { readonly fresh?: boolean }) => Promise<unknown>;
  readonly updateComposer: () => void;
  readonly readThread: (threadId: string) => Promise<{ readonly thread?: { readonly id?: string } | null } | null | undefined>;
  readonly confirmAction: (title: string, body: string, confirmLabel: string, danger: boolean, kind?: string) => Promise<boolean>;
  readonly onNotice: (message: string, isError?: boolean, record?: any) => void;
}

export interface ApplyGoalComposerReceiptOptions {
  readonly allowSelection?: boolean;
  readonly manuallyVerified?: boolean;
  readonly pane?: GoalComposerSubmissionPane | null;
}

export type GoalComposerReceiptOutcome = "succeeded" | "failed" | "pending" | "unknown";

export interface GoalComposerSubmissionController {
  readonly updateGoalComposerPending: (record: any) => void;
  readonly applyGoalComposerReceipt: (record: any, receipt: any, options?: ApplyGoalComposerReceiptOptions) => Promise<GoalComposerReceiptOutcome | undefined>;
  readonly manuallyResolveGoalComposer: (record: any) => Promise<void>;
}

function defaultNewDraftKey(projectId?: string | null, backend?: string | null, instanceId?: string | null): string {
  const b = typeof backend === "string" && backend.trim() ? backend.trim() : "codex";
  const p = typeof projectId === "string" ? projectId.trim() : "";
  const i = typeof instanceId === "string" ? instanceId.trim() : "";
  return `new:${p}:${b}:${i}`;
}

function goalPayloadForThread(record: any, threadId: string): Record<string, unknown> {
  return {
    ...(record?.payload ?? {}),
    threadId,
    goalMode: true,
  };
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "object" && error && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return String(error ?? "未知错误");
}

function errorCodeOf(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const rec = error as { readonly code?: unknown; readonly status?: unknown };
  if (typeof rec.code === "number") return rec.code;
  if (typeof rec.status === "number") return rec.status;
  return null;
}

export function createGoalComposerSubmissionController(deps: GoalComposerSubmissionDeps): GoalComposerSubmissionController {
  const recoveries = deps.goalComposerRecoveries ?? (defaultGoalComposerRecoveries as Map<string, any>);
  const computeNewDraftKey = deps.newDraftKey ?? defaultNewDraftKey;

  const notify = (record: any, message: string, isError = false) => {
    deps.onNotice(message, isError, record);
  };

  // 按 6072e9be6 恢复（LP-0597）：旧位置 assets/harness/features/goal/composer-submission.js:37-44
  // sessionStorage 写入异常时降级保留在内存页面并明确提示用户保持页面打开核对。
  const updateGoalComposerPending = (record: any): void => {
    try {
      deps.savePending(record);
    } catch {
      deps.installReceipt(record);
      notify(record, "目标回执已保留在当前页面，但浏览器无法更新会话存储；请保持页面打开并核对。", true);
    }
  };

  // 按 6072e9be6 恢复（LP-0597）：旧位置 assets/harness/features/goal/composer-submission.js:45-179
  const applyGoalComposerReceipt = async (
    record: any,
    receipt: any,
    { allowSelection = false, manuallyVerified = false, pane = null }: ApplyGoalComposerReceiptOptions = {},
  ): Promise<GoalComposerReceiptOutcome | undefined> => {
    const deviceId = deps.getDeviceId();
    const scope = deps.getScope();
    if (
      !record ||
      (record.deviceId && deviceId && record.deviceId !== deviceId) ||
      !goalComposerAction(record.action, record.payload) ||
      ((record.operationScope || record.recoveryScope) && scope && (record.operationScope || record.recoveryScope) !== scope)
    ) {
      return undefined;
    }
    const result = receipt?.result || {};
    if (
      receipt?.state === "completed" &&
      result.ok === true &&
      result.backend === "claude" &&
      result.nativeCommand?.name === "goal" &&
      typeof result.nativeCommand.id === "string" &&
      validRelatedThreadId(result.threadId) &&
      (!record.payload?.threadId || record.payload.threadId === result.threadId)
    ) {
      // Claude 回执仅确认原生命令受理；清空已提交草稿，目标栏等原生记录，正文不提前插入。（LP-0597 按 6072e9be6 恢复）
      const claudeSourceKey = record.payload?.threadId || computeNewDraftKey(record.payload?.projectId, record.payload?.backend, record.payload?.instanceId);
      const inView = deps.receiptInView ? deps.receiptInView(record) : true;
      const currentDraftKey = deps.draftKey ? deps.draftKey() : claudeSourceKey;
      const owns = inView && (!deps.draftKey || currentDraftKey === claudeSourceKey || deps.isCreating());
      deps.clearSubmittedDraft(record.payload, owns);
      if (deps.receiptById(record.id)) deps.savePending(null, record);
      recoveries.delete(result.threadId);
      deps.persistGoalComposerRecoveries();
      if (record.action === "create" && allowSelection && owns && deps.isCreating()) {
        await deps.selectCreatedThread(result.threadId).catch(error => notify(record, `命令已受理，会话读取失败：${errorMessageOf(error)}`, true));
      } else if (deps.getSelectedThreadId() === result.threadId) {
        await deps.reloadThread(result.threadId).catch(error => notify(record, `命令已受理，状态读取失败：${errorMessageOf(error)}`, true));
      }
      for (const targetPane of deps.getPanesForThread?.(result.threadId) ?? []) {
        targetPane.handleReceiptChanged?.();
        void Promise.resolve(targetPane.reloadThread?.()).catch(() => {});
      }
      void Promise.resolve(deps.loadSidebar({ fresh: true })).catch(() => {});
      deps.updateComposer();
      return "succeeded";
    }

    const state = goalSubmissionState(result.goalSubmission, record.action) || goalSubmissionState(record.goalSubmission, record.action);
    const deletedThreadId = state?.threadId || record.payload?.threadId;
    if (deletedThreadId && deps.isThreadDeleted(deletedThreadId, record.deviceId)) {
      recoveries.delete(deletedThreadId);
      deps.persistGoalComposerRecoveries();
      if (deps.receiptById(record.id)) deps.savePending(null, record);
      return "failed";
    }

    const outcome: GoalComposerReceiptOutcome = manuallyVerified ? "failed" : (goalReceiptOutcome(receipt, record.action) as GoalComposerReceiptOutcome);
    const confirmedCreated =
      record.action === "create" && Boolean(record.confirmedCreated || result.status === "created" || state?.firstTurnAccepted || manuallyVerified);
    const updated: Record<string, any> = {
      ...record,
      result,
      receiptState: outcome === "unknown" ? "unknown" : receipt?.state || "unknown",
      ...(confirmedCreated ? { confirmedCreated: true } : {}),
      ...(state ? { goalSubmission: state } : {}),
      ...(manuallyVerified ? { manuallyVerified: true } : {}),
    };

    if (record.recoveryRef && scope && deps.recoveryStorePut) {
      try {
        await deps.recoveryStorePut(scope, [{ kind: "pending", id: record.recoveryRef, value: updated }]);
      } catch (error) {
        updateGoalComposerPending(updated);
        notify(record, `目标结果已收到，但恢复记录未能更新：${recoveryStorageMessage(error)}`, true);
        return undefined;
      }
      const latestDeviceId = deps.getDeviceId();
      if (record.deviceId && latestDeviceId && record.deviceId !== latestDeviceId) return undefined;
    }

    const sourceKey = record.payload?.threadId || computeNewDraftKey(record.payload?.projectId, record.payload?.backend, record.payload?.instanceId);
    const inView = deps.receiptInView ? deps.receiptInView(record) : true;
    const ownsSelection = inView && (!deps.draftKey || deps.draftKey() === sourceKey);
    const unchangedCurrent = !ownsSelection || !deps.matchingDraft || !deps.snapshotDraft || deps.matchingDraft(deps.snapshotDraft(), record.payload);
    const threadId: string | null = state?.threadId || record.payload?.threadId || null;
    const consumedCreation = Boolean(record.action === "create" && threadId && confirmedCreated);

    if (consumedCreation && threadId) {
      // 已确认创建会话后，后续恢复始终绑定其 ID，不能回到 create。（LP-0597 按 6072e9be6 恢复）
      if (!record.consumed) deps.clearSubmittedDraft(record.payload, ownsSelection && deps.isCreating());
      updated.consumed = true;
      if (outcome !== "succeeded") {
        const previous = recoveries.get(threadId);
        const recovery = { ...updated, recoveryState: outcome === "failed" ? "failed" : "unknown" };
        recoveries.set(threadId, recovery);
        if (!previous && !deps.hasDraftForThread?.(threadId)) deps.storeDraft?.(threadId, record.draft);
        try {
          // 明确失败时把同一记录移到恢复存储，避免临时存两份图片占满配额。
          if (outcome === "failed" && deps.receiptById(record.id)) deps.savePending(null, record);
          deps.persistGoalComposerRecoveries(true);
        } catch (error) {
          updateGoalComposerPending(updated);
          notify(record, errorMessageOf(error), true);
          return undefined;
        }
      } else {
        deps.clearSubmittedDraft(
          goalPayloadForThread(record, threadId),
          deps.getSelectedThreadId() === threadId && !deps.isEditingMessage?.() && !deps.isEditingQueuedMessage?.(),
        );
        recoveries.delete(threadId);
        deps.persistGoalComposerRecoveries();
      }
    } else if (outcome === "succeeded") {
      deps.clearSubmittedDraft(record.payload, ownsSelection && deps.getSelectedThreadId() === record.payload?.threadId);
      if (threadId) recoveries.delete(threadId);
      deps.persistGoalComposerRecoveries();
    } else if (outcome === "failed" && threadId && recoveries.get(threadId)?.id === record.id) {
      recoveries.set(threadId, { ...updated, recoveryState: "failed" });
      deps.persistGoalComposerRecoveries();
    }

    const targetPanes = pane ? [pane] : threadId ? (deps.getPanesForThread?.(threadId, { includeMain: true }) ?? []) : [];
    if (outcome === "succeeded" && result.goal && threadId) {
      for (const targetPane of targetPanes) {
        targetPane.applyGoalUpdate?.(result.goal, {
          threadId,
          expectedVersion: targetPane.primaryMain && typeof record.goalReadVersion === "number" ? record.goalReadVersion : null,
          broadcast: targetPanes.length === 1,
        });
      }
    }
    if (deps.receiptById(record.id)) {
      if (outcome === "succeeded" || outcome === "failed") deps.savePending(null, record);
      else updateGoalComposerPending(updated);
    }
    if (consumedCreation && threadId && allowSelection && ownsSelection && deps.isCreating()) {
      if (unchangedCurrent) await deps.selectThread(threadId, { closeSidebar: false });
      else await deps.selectCreatedThread(threadId);
    }
    if (outcome === "succeeded" || outcome === "failed") {
      void Promise.resolve(deps.loadSidebar({ fresh: true })).catch(error =>
        notify(record, `目标提交已处理，但会话列表更新失败：${errorMessageOf(error)}`, true),
      );
    }
    if (outcome === "succeeded" && threadId && deps.getSelectedThreadId() === threadId) {
      void Promise.resolve(deps.reloadThread(threadId)).catch(error => notify(record, `目标已创建，但会话同步失败：${errorMessageOf(error)}`, true));
    }
    for (const targetPane of targetPanes) {
      if (targetPane.primaryMain) continue;
      targetPane.handleReceiptChanged?.();
      if (outcome === "succeeded") void Promise.resolve(targetPane.reloadThread?.()).catch(() => {});
    }
    // 尚在处理时只读核对，不让每次轮询都弹出“请查回执”。
    if (outcome === "failed") notify(record, goalComposerReceiptMessage(updated, outcome), true);
    deps.updateComposer();
    return outcome;
  };

  // 按 6072e9be6 恢复（LP-0597）：旧位置 assets/harness/features/goal/composer-submission.js:180-237
  const manuallyResolveGoalComposer = async (record: any): Promise<void> => {
    const id = goalRecordThreadId(record);
    const findInstalledReceipt = () => deps.receiptById(record.id) || (deps.getPendingReceipt?.()?.id === record.id ? deps.getPendingReceipt?.() : null);
    const isCurrentRecord = () => Boolean(findInstalledReceipt() || (id && recoveries.get(id)?.id === record.id));
    const currentDeviceId = () => deps.getDeviceId();
    if (
      !record ||
      !isCurrentRecord() ||
      (record.deviceId && currentDeviceId() && record.deviceId !== currentDeviceId()) ||
      deps.isBusy() ||
      !deps.isConnected()
    ) {
      return;
    }
    // 精简解锁说明，保留本机核对、草稿处理和结果未知时禁止重发的边界。（LP-0597 按 6072e9be6 恢复）
    const description = id
      ? "本机核对首条消息和目标后，仅继续设置目标，不重建会话或重发。未完成目标请从目标栏编辑。"
      : "本机确认未创建会话、未执行首条消息后解锁，草稿保留。无法确认时保留回执，勿重复提交。";
    const confirmed = await deps.confirmAction("核对目标提交", description, "已在本机核对，解除锁定", true, "goal-manual-resolve");
    if (
      !confirmed ||
      !isCurrentRecord() ||
      (record.deviceId && currentDeviceId() && record.deviceId !== currentDeviceId()) ||
      deps.isBusy() ||
      !deps.isConnected()
    ) {
      return;
    }
    if (id) {
      try {
        const read = await deps.readThread(id);
        if (!isCurrentRecord() || (record.deviceId && currentDeviceId() && record.deviceId !== currentDeviceId())) return;
        if (read?.thread?.id !== id) throw new Error("会话读取结果不匹配，请保留原回执继续核对");
        // 只核对会话存在与当前目标，不把相同正文当成本次提交成功证据。
        if (deps.getSelectedThreadId() === id) await deps.reloadThread(id);
        const state = goalSubmissionState(record.goalSubmission, record.action) || {
          action: record.action,
          phase: record.action === "create" ? "firstTurn" : "goalSet",
          threadId: id,
          firstTurnAccepted: false,
          goalSet: "unknown",
        };
        await applyGoalComposerReceipt(
          { ...record, goalSubmission: state },
          { state: "failed", result: { ...record.result, goalSubmission: state } },
          { allowSelection: true, manuallyVerified: true },
        );
      } catch (error) {
        // 目标所属会话已被其他端删除时 /api/read/thread 返回 404，允许按人工核对解除目标恢复锁定，避免死锁。（LP-0597 按 6072e9be6 恢复）
        if (errorCodeOf(error) === 404) {
          if (!isCurrentRecord() || (record.deviceId && currentDeviceId() && record.deviceId !== currentDeviceId())) return;
          recoveries.delete(id);
          deps.persistGoalComposerRecoveries();
          const installed = findInstalledReceipt();
          if (installed) deps.savePending(null, installed);
          deps.updateComposer();
          deps.onNotice("目标所属会话已不存在，已解除锁定。", false, record);
          return;
        }
        deps.onNotice(`核对失败，仍保留目标提交锁定：${errorMessageOf(error)}`, true, record);
        return;
      }
    } else {
      const installed = findInstalledReceipt();
      if (installed) deps.savePending(null, installed);
      deps.updateComposer();
    }
    deps.onNotice("已按人工核对解除锁定，目标草稿已保留。已有会话只会重试设置目标。", false, record);
  };

  return {
    updateGoalComposerPending,
    applyGoalComposerReceipt,
    manuallyResolveGoalComposer,
  };
}
