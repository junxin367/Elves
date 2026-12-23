// 侧边会话创建/关闭回执防重与确认控制器（LP-0683 按 6072e9be6 恢复）：
// 旧位置：assets/harness/features/session/related.js:897-1305
// - 关闭侧边会话：先校验父子归属，区分持久侧边（非危险确认）与临时侧边（危险确认），确认期间切会话/换授权中止；
// - 新建侧边会话：防重复用等待页与回执核查、等待主会话 permissionWrites 完成并复核上下文、冻结 model 与 reasoningEffort、提交前强制持久化回执；
// - finishRelatedOperation：严格校验 ok/parentThreadId/threadId/closed 字段，区分持久侧边（historyRetained）与临时侧边（retireNativeSideThreads），处理 warning 与隐藏态不强弹；
// - resolveRelatedOperation & selectBanners：2s 自动轮询 /api/receipts/:id，404/无效回执置 terminalUnknown 锁定，502/断网保持非终态仅允许“查回执”，输出待确认横幅模型。

import { operationErrorState, receiptResultState } from "../../protocol/api";
import { pendingFeedbackReady } from "../../protocol/composer/send-state";
import { validRelatedThreadId } from "../../protocol/session/capabilities";
import { relatedOperationKey, relatedOperationStorageKey } from "../../protocol/session/related-state";
import { type SimpleStorageLike, resolveBrowserStorage } from "./authController";

export const INVALID_SIDE_RECEIPT_MESSAGE = "侧边会话回执内容无效，请在本机核对。不会重复执行";
export const RELATED_OPERATION_FAILED_MESSAGE = "侧边会话操作未完成";
export const RELATED_RECEIPT_NOT_FOUND_MESSAGE = "未找到该侧边会话回执（服务可能已重启），请核对关联会话列表后解除锁定。";
export const CLOSE_SIDE_CONFIRM_TITLE = "关闭侧边会话";
export const CLOSE_PERSISTENT_SIDE_CONFIRM_MESSAGE = "关闭标签后保留持久侧边历史，可从会话菜单重新打开；正在执行的任务继续运行。";
export const CLOSE_TEMPORARY_SIDE_CONFIRM_MESSAGE = "关闭后，此临时侧边会话及其内容将无法恢复。确定关闭吗？";
export const CLOSE_SIDE_CONFIRM_LABEL = "关闭会话";
export const CREATE_SIDE_PENDING_BANNER = "正在确认侧边会话创建结果。";
export const CLOSE_SIDE_PENDING_BANNER = "正在确认侧边会话关闭结果。";
export const CHECK_RECEIPT_LABEL = "查回执";
export const CHECK_RECEIPT_ARIA_LABEL = "查询原操作回执，不会重复创建或关闭";
export const CLEAR_LOCK_LABEL = "已核对，解除锁定";
export const CLEAR_LOCK_ARIA_LABEL = "确认已核对关联会话列表并解除锁定";
export const RELATED_OPERATION_POLL_MS = 2000;

export type RelatedOperationAction = "createSideThread" | "closeSideThread";
export type RelatedOperationState = "submitting" | "pending" | "unknown";

export interface RelatedOperationRecord {
  readonly id: string;
  readonly action: RelatedOperationAction;
  readonly scope: string;
  readonly parentThreadId: string;
  readonly threadId?: string;
  state: RelatedOperationState;
  selectionToken: number | string | null;
  time: number;
  autoOpen: boolean;
  message?: string;
  terminalUnknown?: boolean;
  request?: Promise<void> | null;
}

export interface RelatedOperationConfirmRequest {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly danger: boolean;
}

export interface RelatedOperationBannerButton {
  readonly label: string;
  readonly ariaLabel: string;
  readonly disabled: boolean;
}

export interface RelatedOperationBannerItem {
  readonly key: string;
  readonly record: RelatedOperationRecord;
  readonly text: string;
  readonly checkButton: RelatedOperationBannerButton;
  readonly clearButton: RelatedOperationBannerButton | null;
}

export interface RelatedOperationReceiptResult {
  readonly ok?: boolean;
  readonly parentThreadId?: string;
  readonly threadId?: string;
  readonly closed?: boolean;
  readonly ephemeral?: boolean;
  readonly historyRetained?: boolean;
  readonly warning?: string;
  readonly message?: string;
  readonly outcomeUnknown?: boolean;
  readonly thread?: {
    readonly id?: string;
    readonly title?: string;
    readonly ephemeral?: boolean;
    readonly canPersist?: boolean;
  } | null;
  readonly synchronization?: {
    readonly status?: string;
  } | null;
}

export interface RelatedOperationControllerDeps {
  readonly storage?: SimpleStorageLike | null;
  readonly randomId?: () => string;
  readonly now?: () => number;
  readonly isEnabled: () => boolean;
  readonly isConnected: () => boolean;
  readonly isReadOnly: (parentThreadId: string) => boolean;
  readonly isPageLeaving?: () => boolean;
  readonly isDocumentHidden?: () => boolean;
  readonly getScope: () => string;
  readonly getMainSession: () => {
    readonly selectedId: string;
    readonly threadId: string;
    readonly selectionToken: number | string;
  };
  readonly getRelatedSessionView: () => unknown;
  readonly getRelatedView: (threadId: string) => {
    readonly threadId?: string;
    readonly id?: string;
    readonly kind?: string;
    readonly parentThreadId?: string;
    readonly openedFromThreadId?: string;
    readonly ephemeral?: boolean;
  } | null;
  readonly getSelectedModel?: () => string;
  readonly getSelectedReasoningEffort?: () => string | null;
  readonly awaitPermissionWrite?: (parentThreadId: string, scope: string) => Promise<boolean>;
  readonly confirmAction: (req: RelatedOperationConfirmRequest) => Promise<boolean>;
  readonly mutate: (
    action: RelatedOperationAction,
    payload: Record<string, unknown>,
    opts: { readonly receiptId: string },
  ) => Promise<RelatedOperationReceiptResult>;
  readonly fetchReceipt: (receiptId: string) => Promise<{ readonly state?: string; readonly result?: RelatedOperationReceiptResult }>;
  readonly isSideCreationVisible?: (record: RelatedOperationRecord) => boolean;
  readonly isSideCreationShowingRecord?: (record: RelatedOperationRecord) => boolean;
  readonly onShowSideCreation?: (record: RelatedOperationRecord) => void;
  readonly onUpdateSideCreation?: (record: RelatedOperationRecord) => void;
  readonly onDismissSideCreation?: (record: RelatedOperationRecord) => void;
  readonly onOpenSideThread?: (payload: {
    readonly threadId: string;
    readonly title: string;
    readonly ephemeral?: boolean;
    readonly canPersist?: boolean;
    readonly parentThreadId: string;
    readonly initialThread: RelatedOperationReceiptResult["thread"];
    readonly revealSidePanel: boolean;
    readonly preparedView: boolean;
  }) => Promise<void> | void;
  readonly onUpdateSideThreadList?: (payload: {
    readonly parentThreadId: string;
    readonly threadId: string;
    readonly title?: string;
    readonly ephemeral?: boolean;
    readonly canPersist?: boolean;
    readonly remove?: boolean;
  }) => void;
  readonly onCloseSideTab?: (payload: { readonly threadId: string; readonly parentThreadId: string }) => void;
  readonly onRetireSideThreads?: (threadIds: readonly string[], opts: { readonly notify: boolean }) => Promise<void> | void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onChange?: () => void;
  readonly scheduleTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

function defaultRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `side-op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 按 6072e9be6 恢复（LP-0683）：旧位置 assets/harness/features/session/related.js:1037-1047。
 * 严格校验侧边会话创建/关闭回执结构，无效时抛出 outcomeUnknown + invalidReceipt 异常防止重复执行。
 */
export function validateRelatedOperationReceipt(record: RelatedOperationRecord, result: RelatedOperationReceiptResult | null | undefined): void {
  if (
    result?.ok !== true ||
    result.parentThreadId !== record.parentThreadId ||
    !validRelatedThreadId(result.threadId) ||
    result.threadId === record.parentThreadId ||
    (record.action === "closeSideThread" && (result.threadId !== record.threadId || result.closed !== true))
  ) {
    throw Object.assign(new Error(INVALID_SIDE_RECEIPT_MESSAGE), {
      outcomeUnknown: true,
      invalidReceipt: true,
    });
  }
}

export function createRelatedOperationController(deps: RelatedOperationControllerDeps) {
  const operations = new Map<string, RelatedOperationRecord>();
  const storage = deps.storage !== undefined ? deps.storage : resolveBrowserStorage("sessionStorage");
  const now = deps.now ?? (() => Date.now());
  const randomId = deps.randomId ?? defaultRandomId;
  let pollTimer: unknown = null;
  let disposed = false;

  const scheduleFn = deps.scheduleTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearFn = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const ownsRelatedOperation = (record: RelatedOperationRecord): boolean =>
    !disposed && record.scope === deps.getScope() && operations.get(relatedOperationKey(record)) === record;

  const persistRelatedOperations = (required = false): void => {
    try {
      const records = [...operations.values()].map(record => ({
        id: record.id,
        action: record.action,
        scope: record.scope,
        parentThreadId: record.parentThreadId,
        ...(record.threadId ? { threadId: record.threadId } : {}),
        state: record.state,
        selectionToken: record.selectionToken,
        autoOpen: record.autoOpen,
        time: record.time,
        ...(typeof record.message === "string" && record.message ? { message: record.message } : {}),
        ...(record.terminalUnknown === true ? { terminalUnknown: true } : {}),
      }));
      // 按 6072e9be6 恢复（LP-0680）：旧位置 assets/harness/features/session/related-state.js:90-110；
      // 提交前强制持久化（required=true）时若会话存储不可用，立即抛错中止提交；记录清空时移除存储键。
      if (!storage) {
        if (required) throw new Error("无法保存侧边会话操作回执，操作未提交。请允许浏览器会话存储。");
        return;
      }
      if (records.length > 0) storage.setItem(relatedOperationStorageKey, JSON.stringify(records));
      else if (typeof storage.removeItem === "function") storage.removeItem(relatedOperationStorageKey);
    } catch {
      if (required) throw new Error("无法保存侧边会话操作回执，操作未提交。请允许浏览器会话存储。");
    }
  };

  const stopTimer = (): void => {
    if (pollTimer !== null) {
      clearFn(pollTimer);
      pollTimer = null;
    }
  };

  const scheduleRelatedOperationCheck = (): void => {
    stopTimer();
    if (disposed || !deps.isConnected() || deps.isPageLeaving?.() || deps.isDocumentHidden?.()) return;
    const pending = [...operations.values()].filter(record => ownsRelatedOperation(record) && record.state === "pending" && !record.request);
    if (pending.length === 0) return;
    pollTimer = scheduleFn(() => {
      pollTimer = null;
      for (const record of [...operations.values()]) {
        if (ownsRelatedOperation(record) && record.state === "pending" && !record.request) {
          // 按 6072e9be6 恢复（LP-0029）：pending 轮询期间若桌面等待标签仍在（含面板隐藏态），允许完成时静默原位替换标签（是否展开由 revealSidePanel 决定）。
          const allowSelection = record.action === "createSideThread" && deps.isSideCreationShowingRecord?.(record) === true;
          void resolveRelatedOperation(record, { allowSelection });
        }
      }
    }, RELATED_OPERATION_POLL_MS);
  };

  const finishRelatedOperation = async (
    record: RelatedOperationRecord,
    result: RelatedOperationReceiptResult | null | undefined,
    { allowSelection = false }: { readonly allowSelection?: boolean } = {},
  ): Promise<void> => {
    if (!ownsRelatedOperation(record)) return;
    validateRelatedOperationReceipt(record, result);
    const confirmed = result as RelatedOperationReceiptResult & { readonly threadId: string };
    operations.delete(relatedOperationKey(record));
    persistRelatedOperations();
    if (record.action === "createSideThread") {
      const title = confirmed.thread?.title || "新建侧边会话";
      const canPersist = confirmed.thread?.canPersist === true;
      deps.onUpdateSideThreadList?.({
        parentThreadId: record.parentThreadId,
        threadId: confirmed.threadId,
        title,
        ephemeral: confirmed.thread?.ephemeral,
        canPersist,
      });
      const main = deps.getMainSession();
      if (
        allowSelection &&
        record.autoOpen !== false &&
        !deps.getRelatedSessionView() &&
        main.selectedId === record.parentThreadId &&
        record.selectionToken === main.selectionToken
      ) {
        const prepared = deps.isSideCreationShowingRecord?.(record) === true;
        // 用户隐藏等待标签后，创建成功只更新保留的标签，不自动把已隐藏面板重新展开。（LP-0683 按 6072e9be6 恢复）
        const revealSidePanel = deps.isSideCreationVisible ? deps.isSideCreationVisible(record) : true;
        await deps.onOpenSideThread?.({
          threadId: confirmed.threadId,
          title,
          ephemeral: confirmed.thread?.ephemeral,
          canPersist,
          parentThreadId: record.parentThreadId,
          initialThread: record.state === "submitting" && confirmed.synchronization?.status !== "failed" ? (confirmed.thread ?? null) : null,
          revealSidePanel,
          preparedView: prepared,
        });
        if (prepared) deps.onDismissSideCreation?.(record);
      } else if (deps.isSideCreationShowingRecord?.(record)) {
        deps.onDismissSideCreation?.(record);
      }
      if (record.scope === deps.getScope() && typeof confirmed.warning === "string" && confirmed.warning.trim()) {
        deps.onNotice?.(`侧边会话已创建。${confirmed.warning.trim()}`, true);
      }
    } else if (confirmed.ephemeral === false && confirmed.historyRetained === true) {
      // 用户要求关闭持久侧边只卸载标签，关联列表和历史仍可重开；临时侧边继续终态释放。（LP-0683 按 6072e9be6 恢复）
      deps.onCloseSideTab?.({ threadId: confirmed.threadId, parentThreadId: record.parentThreadId });
    } else {
      deps.onUpdateSideThreadList?.({ parentThreadId: record.parentThreadId, threadId: confirmed.threadId, remove: true });
      await deps.onRetireSideThreads?.([confirmed.threadId], { notify: false });
    }
    deps.onChange?.();
  };

  const resolveRelatedOperation = async (
    record: RelatedOperationRecord,
    { allowSelection = false }: { readonly allowSelection?: boolean } = {},
  ): Promise<void> => {
    if (!ownsRelatedOperation(record) || !deps.isConnected()) return;
    if (record.request) return record.request;
    record.request = (async () => {
      try {
        const received = await deps.fetchReceipt(record.id);
        const state = receiptResultState(received);
        if (!ownsRelatedOperation(record)) return;
        if (state === "completed") {
          await finishRelatedOperation(record, received?.result, { allowSelection });
        } else if (state === "failed" && received?.result?.outcomeUnknown !== true) {
          operations.delete(relatedOperationKey(record));
          persistRelatedOperations();
          if (deps.isSideCreationShowingRecord?.(record)) deps.onDismissSideCreation?.(record);
          deps.onNotice?.(received?.result?.message || RELATED_OPERATION_FAILED_MESSAGE, true);
        } else {
          record.state = state === "pending" ? "pending" : "unknown";
          if (state === "unknown" || received?.result?.outcomeUnknown === true) {
            record.terminalUnknown = true;
            if (typeof received?.result?.message === "string" && received.result.message.trim()) {
              record.message = received.result.message.trim();
            }
          }
          persistRelatedOperations();
          deps.onUpdateSideCreation?.(record);
        }
      } catch (error) {
        if (!ownsRelatedOperation(record)) return;
        const err = error as {
          readonly code?: unknown;
          readonly invalidReceipt?: boolean;
          readonly terminalUnknown?: boolean;
          readonly message?: string;
        } | null;
        record.state = "unknown";
        // 仅当回执明确已丢失（404）或回执载荷无效（invalidReceipt/terminalUnknown）时置终态可人工解锁；
        // 普通网络抖动/502 保持非终态，引导用户稍后继续“查回执”避免重复创建孤儿侧边。
        if (Number(err?.code) === 404) {
          record.terminalUnknown = true;
          record.message = RELATED_RECEIPT_NOT_FOUND_MESSAGE;
        } else if (err?.invalidReceipt === true || err?.terminalUnknown === true) {
          record.terminalUnknown = true;
          if (typeof err?.message === "string" && err.message.trim()) {
            record.message = err.message.trim();
          }
        }
        persistRelatedOperations();
        deps.onUpdateSideCreation?.(record);
      } finally {
        record.request = null;
        if (record.scope === deps.getScope()) {
          scheduleRelatedOperationCheck();
          deps.onChange?.();
        }
      }
    })();
    return record.request;
  };

  const clearTerminalUnknownRelatedOperation = (record: RelatedOperationRecord): void => {
    if (!ownsRelatedOperation(record)) return;
    if (record.state !== "unknown" || record.terminalUnknown !== true) return;
    operations.delete(relatedOperationKey(record));
    persistRelatedOperations();
    if (deps.isSideCreationShowingRecord?.(record)) deps.onDismissSideCreation?.(record);
    deps.onChange?.();
  };

  const runRelatedOperation = async (
    action: RelatedOperationAction,
    item: { readonly id: string; readonly ephemeral?: boolean } | null = null,
  ): Promise<void> => {
    if (disposed || !deps.isEnabled()) return;
    const main = deps.getMainSession();
    const parentThreadId = main.selectedId;
    const scope = deps.getScope();
    if (
      !scope ||
      deps.getRelatedSessionView() ||
      !validRelatedThreadId(parentThreadId) ||
      main.threadId !== parentThreadId ||
      deps.isReadOnly(parentThreadId) ||
      !deps.isConnected()
    ) {
      return;
    }

    if (action === "closeSideThread") {
      const targetId = item?.id ?? "";
      const rawView = deps.getRelatedView(targetId);
      const viewThreadId = rawView?.threadId ?? rawView?.id ?? "";
      const viewScope = (rawView as { readonly scope?: string } | null)?.scope;
      const viewParent = rawView?.openedFromThreadId || rawView?.parentThreadId || "";
      if (
        !rawView ||
        !validRelatedThreadId(targetId) ||
        viewThreadId !== targetId ||
        (viewScope !== undefined && viewScope !== scope) ||
        rawView.kind !== "side" ||
        viewParent !== parentThreadId ||
        targetId === parentThreadId
      ) {
        return;
      }
      const persistent = item?.ephemeral === false || rawView.ephemeral === false;
      const confirmed = await deps.confirmAction({
        title: CLOSE_SIDE_CONFIRM_TITLE,
        message: persistent ? CLOSE_PERSISTENT_SIDE_CONFIRM_MESSAGE : CLOSE_TEMPORARY_SIDE_CONFIRM_MESSAGE,
        confirmLabel: CLOSE_SIDE_CONFIRM_LABEL,
        danger: !persistent,
      });
      const afterConfirm = deps.getMainSession();
      if (!confirmed || afterConfirm.selectedId !== parentThreadId || scope !== deps.getScope() || deps.getRelatedSessionView()) {
        return;
      }
    }

    const record: RelatedOperationRecord = {
      id: randomId(),
      action,
      scope,
      parentThreadId,
      ...(item ? { threadId: item.id } : {}),
      state: "submitting",
      selectionToken: main.selectionToken,
      time: now(),
      autoOpen: action === "createSideThread",
    };
    const key = relatedOperationKey(record);
    const existing = operations.get(key);
    if (existing) {
      if (action === "createSideThread") {
        existing.autoOpen = true;
        existing.selectionToken = deps.getMainSession().selectionToken;
        deps.onShowSideCreation?.(existing);
        deps.onUpdateSideCreation?.(existing);
      }
      if (existing.state === "submitting") return;
      await resolveRelatedOperation(existing, { allowSelection: true });
      return;
    }

    let creationSettings: Record<string, unknown> = {};
    if (action === "createSideThread") {
      // 与 App 等待主会话设置保存的行为一致；权限失败或等待期间切换会话/授权时不能继承旧值创建。
      if (deps.awaitPermissionWrite) {
        const permOk = await deps.awaitPermissionWrite(parentThreadId, scope);
        if (!permOk) return;
      }
      const afterPerm = deps.getMainSession();
      if (
        afterPerm.selectedId !== parentThreadId ||
        afterPerm.threadId !== parentThreadId ||
        deps.getRelatedSessionView() ||
        record.selectionToken !== afterPerm.selectionToken ||
        scope !== deps.getScope() ||
        !deps.isConnected() ||
        deps.isReadOnly(parentThreadId) ||
        operations.has(key)
      ) {
        return;
      }
      // 创建时冻结当前模型和深度，包括下拉菜单已选但尚未发送的值；不写回主会话或新建会话默认值。
      const model = (deps.getSelectedModel?.() ?? "").trim();
      if (model) {
        const effort = deps.getSelectedReasoningEffort?.();
        creationSettings = { model, reasoningEffort: effort || null };
      }
    }

    operations.set(key, record);
    try {
      persistRelatedOperations(true);
    } catch (error) {
      operations.delete(key);
      throw error;
    }
    deps.onChange?.();
    if (action === "createSideThread") deps.onShowSideCreation?.(record);

    try {
      const payload = action === "createSideThread" ? { threadId: parentThreadId, ...creationSettings } : { threadId: item?.id ?? "", parentThreadId };
      const result = await deps.mutate(action, payload, { receiptId: record.id });
      await finishRelatedOperation(record, result, { allowSelection: true });
    } catch (error) {
      if (!ownsRelatedOperation(record)) return;
      const err = error as { readonly invalidReceipt?: boolean; readonly terminalUnknown?: boolean; readonly message?: string } | null;
      const state = operationErrorState(error) as RelatedOperationState | "failed";
      if (state === "failed") {
        operations.delete(key);
        if (deps.isSideCreationShowingRecord?.(record)) deps.onDismissSideCreation?.(record);
      } else {
        record.state = state;
        // 仅后端明确返回终态 unknown 回执或回执校验无效时开放“已核对，解除锁定”；
        // 瞬态断网/502/超时/pending 一律只走“查回执”，严禁在未核查原请求前过早解锁引发重复创建。
        if (state === "unknown" && (err?.terminalUnknown === true || err?.invalidReceipt === true)) {
          record.terminalUnknown = true;
          if (typeof err?.message === "string" && err.message.trim()) {
            record.message = err.message.trim();
          }
        }
      }
      deps.onUpdateSideCreation?.(record);
      persistRelatedOperations();
      scheduleRelatedOperationCheck();
      if (state === "failed") throw error;
    } finally {
      if (scope === deps.getScope()) deps.onChange?.();
    }
  };

  const restoreRelatedOperations = (): void => {
    const scope = deps.getScope();
    if (!scope || !storage) return;
    try {
      const parsed = JSON.parse(storage.getItem(relatedOperationStorageKey) || "[]");
      if (Array.isArray(parsed)) {
        for (const raw of parsed) {
          if (
            raw?.scope !== scope ||
            !/^[A-Za-z0-9-]{1,100}$/.test(String(raw.id ?? "")) ||
            !validRelatedThreadId(raw.parentThreadId) ||
            (raw.action !== "createSideThread" && raw.action !== "closeSideThread") ||
            (raw.action === "closeSideThread" && (!validRelatedThreadId(raw.threadId) || raw.threadId === raw.parentThreadId))
          ) {
            continue;
          }
          const rec: RelatedOperationRecord = {
            id: String(raw.id),
            action: raw.action,
            scope,
            parentThreadId: String(raw.parentThreadId),
            ...(raw.threadId ? { threadId: String(raw.threadId) } : {}),
            state: raw.state === "pending" ? "pending" : "unknown",
            selectionToken: null,
            time: typeof raw.time === "number" ? raw.time : now(),
            autoOpen: false,
            ...(typeof raw.message === "string" && raw.message ? { message: raw.message } : {}),
            ...(raw.terminalUnknown === true ? { terminalUnknown: true } : {}),
          };
          operations.set(relatedOperationKey(rec), rec);
        }
      }
    } catch {
      // 忽略损坏的 sessionStorage JSON 残留，不影响主流程恢复。
    }
    scheduleRelatedOperationCheck();
  };

  // 按 6072e9be6 恢复（LP-0683）：旧位置 assets/harness/features/session/related.js:1265-1305（renderRelatedOperationStatus）。
  const selectBanners = (opts: { readonly parentThreadId?: string } = {}): readonly RelatedOperationBannerItem[] => {
    if (deps.getRelatedSessionView()) return [];
    const selectedId = opts.parentThreadId ?? deps.getMainSession().selectedId;
    const connected = deps.isConnected();
    const list: RelatedOperationBannerItem[] = [];
    for (const [key, record] of operations.entries()) {
      if (
        !ownsRelatedOperation(record) ||
        record.parentThreadId !== selectedId ||
        deps.isSideCreationShowingRecord?.(record) ||
        !pendingFeedbackReady(record)
      ) {
        continue;
      }
      const text =
        typeof record.message === "string" && record.message.trim()
          ? record.message.trim()
          : record.action === "createSideThread"
            ? CREATE_SIDE_PENDING_BANNER
            : CLOSE_SIDE_PENDING_BANNER;
      list.push({
        key,
        record,
        text,
        checkButton: {
          label: CHECK_RECEIPT_LABEL,
          ariaLabel: CHECK_RECEIPT_ARIA_LABEL,
          disabled: !connected || Boolean(record.request) || record.state === "submitting",
        },
        clearButton:
          record.state === "unknown" && record.terminalUnknown === true
            ? {
                label: CLEAR_LOCK_LABEL,
                ariaLabel: CLEAR_LOCK_ARIA_LABEL,
                disabled: false,
              }
            : null,
      });
    }
    return list;
  };

  return {
    runRelatedOperation,
    finishRelatedOperation,
    resolveRelatedOperation,
    clearTerminalUnknownRelatedOperation,
    restoreRelatedOperations,
    scheduleRelatedOperationCheck,
    selectBanners,
    getOperations: (): ReadonlyMap<string, RelatedOperationRecord> => operations,
    dispose() {
      disposed = true;
      stopTimer();
      operations.clear();
    },
  };
}
