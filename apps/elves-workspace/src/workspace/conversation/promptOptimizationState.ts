// 提示词优化运行态注册表（无上层业务依赖，避免循环引用）：
// 用户要求切换会话、新建会话、切换侧边标签或导航页等操作不能中断正在进行的提示词优化，
// 也不能阻止优化结果写回原会话草稿（含后台草稿与排队消息编辑草稿）或丢失“恢复原提示词”状态。
// 按 [ownerScope, draftKey, queuedEditId] 独立追踪每个草稿的优化任务，并与活动输入区宿主解耦同步。（LP-0507 按 6072e9be6 恢复）

import { createIdempotencyKey } from "../runtime/authController";
import { consumePendingSlashPromptOptimizationText } from "./composerAutocompleteModel";
import { type FileMentionChip, type InlineQuoteChip, NEW_CHAT_DRAFT_KEY, type SkillChip } from "./conversationModel";
import {
  DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
  PROMPT_OPTIMIZATION_MODEL_REQUIRED_STATUS,
  PROMPT_OPTIMIZATION_READ_ONLY_STATUS,
  type PromptOptimizationAppliedInfo,
  type PromptOptimizationDefaultsSnapshot,
  type PromptOptimizationDraftSnapshot,
  type PromptOptimizationFileMentionLike,
  type PromptOptimizationFocusGuardParams,
  type PromptOptimizationHost,
  type PromptOptimizationInlineQuoteLike,
  type PromptOptimizationOffsetItem,
  type PromptOptimizationPromptTemplates,
  type PromptOptimizationRecentContext,
  type PromptOptimizationRecord,
  type PromptOptimizationRegistryContext,
  type PromptOptimizationRunnerDeps,
  type PromptOptimizationRunnerViewState,
  type PromptOptimizationSettingsWithTemplates,
  type PromptOptimizationSkillLike,
  applyCompletedPromptOptimization,
  buildPromptOptimizationCustomModelOption,
  buildPromptOptimizationSavePayload,
  canPromptOptimizationHostTakeFocus,
  clampPromptOptimizationFileMentions,
  clampPromptOptimizationInlineQuotes,
  clampPromptOptimizationOffsetItem,
  clampPromptOptimizationSkills,
  diffPromptOptimizationPatch,
  draftSnapshotSignature,
  extractRecentPromptOptimizationContext,
  filterEligiblePromptOptimizationInstances,
  findMatchingOptimizationHosts,
  handlePromptOptimizationModelRequired,
  mergePromptOptimizationConfig,
  normalizePromptOptimizationText,
  parsePromptOptimizationDefaults,
  promptOptimizationScopeKey,
  promptOptimizationSignature,
  shouldBlockPromptOptimizationSettingsOpen,
  validatePromptOptimizationDraft,
} from "./promptOptimizationHelpers";

export {
  DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
  PROMPT_OPTIMIZATION_MODEL_REQUIRED_STATUS,
  PROMPT_OPTIMIZATION_READ_ONLY_STATUS,
  buildPromptOptimizationCustomModelOption,
  buildPromptOptimizationSavePayload,
  canPromptOptimizationHostTakeFocus,
  clampPromptOptimizationFileMentions,
  clampPromptOptimizationInlineQuotes,
  clampPromptOptimizationOffsetItem,
  clampPromptOptimizationSkills,
  diffPromptOptimizationPatch,
  extractRecentPromptOptimizationContext,
  filterEligiblePromptOptimizationInstances,
  handlePromptOptimizationModelRequired,
  mergePromptOptimizationConfig,
  normalizePromptOptimizationText,
  parsePromptOptimizationDefaults,
  promptOptimizationScopeKey,
  promptOptimizationSignature,
  shouldBlockPromptOptimizationSettingsOpen,
  validatePromptOptimizationDraft,
};
export type {
  PromptOptimizationAppliedInfo,
  PromptOptimizationDefaultsSnapshot,
  PromptOptimizationDraftSnapshot,
  PromptOptimizationFileMentionLike,
  PromptOptimizationFocusGuardParams,
  PromptOptimizationHost,
  PromptOptimizationInlineQuoteLike,
  PromptOptimizationOffsetItem,
  PromptOptimizationPromptTemplates,
  PromptOptimizationRecentContext,
  PromptOptimizationRecord,
  PromptOptimizationRunnerDeps,
  PromptOptimizationRunnerViewState,
  PromptOptimizationSettingsWithTemplates,
  PromptOptimizationSkillLike,
};

export const MAX_RETAINED_OPTIMIZED_RECORDS = 64;

export const promptOptimizations = new Map<string, PromptOptimizationRecord>();
export const promptOptimizationHosts = new Set<PromptOptimizationHost>();
let activeSettingsDialog: unknown = null;

export function getPromptOptimizationSettingsDialog(): unknown {
  return activeSettingsDialog;
}

export function setPromptOptimizationSettingsDialog(dialog: unknown): void {
  activeSettingsDialog = dialog || null;
}

export function prunePromptOptimizations(): void {
  if (promptOptimizations.size <= MAX_RETAINED_OPTIMIZED_RECORDS) return;
  for (const [key, record] of promptOptimizations) {
    if (promptOptimizations.size <= MAX_RETAINED_OPTIMIZED_RECORDS) break;
    if (record.state !== "pending") promptOptimizations.delete(key);
  }
}

export function notifyPromptOptimizationHosts(): void {
  for (const host of promptOptimizationHosts) {
    if (typeof host.syncButton === "function") {
      host.syncButton();
    }
  }
}

export function registerPromptOptimizationHost(host: PromptOptimizationHost | null | undefined): () => void {
  if (!host) return () => {};
  promptOptimizationHosts.add(host);
  return () => {
    promptOptimizationHosts.delete(host);
  };
}

export function cancelPromptOptimizationForScope(scopeKey: string, opts: { readonly notifyServer?: boolean; readonly clearOptimized?: boolean } = {}): boolean {
  const { notifyServer = true, clearOptimized = false } = opts;
  if (!scopeKey) return false;
  const record = promptOptimizations.get(scopeKey);
  if (!record) return false;
  if (record.state === "pending") {
    if (typeof record.cancel === "function") {
      record.cancel({ notifyServer });
    } else {
      record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
    notifyPromptOptimizationHosts();
    return true;
  }
  if (clearOptimized) {
    promptOptimizations.delete(scopeKey);
    notifyPromptOptimizationHosts();
    return true;
  }
  return false;
}

export function cancelPromptOptimizationsForThread(threadId: string, opts: { readonly notifyServer?: boolean } = {}): number {
  const { notifyServer = true } = opts;
  if (typeof threadId !== "string" || !threadId) return 0;
  let count = 0;
  for (const [scopeKey, record] of [...promptOptimizations.entries()]) {
    if (record.draftKey !== threadId) continue;
    if (record.state === "pending" && typeof record.cancel === "function") {
      record.cancel({ notifyServer });
    } else {
      record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
    count += 1;
  }
  if (count > 0) {
    notifyPromptOptimizationHosts();
  }
  return count;
}

// 按 6072e9be6 恢复（LP-0246 / C2-0582）：旧位置 assets/harness/features/composer/prompt-optimization-state.js:151-166；
// 结束排队编辑时仅取消并清理对应 (threadId, editId) 作用域的提示词优化，绝不影响普通草稿或其他排队项。
export function cancelPromptOptimizationsForQueuedEdit(threadId: string, editId: string, opts: { readonly notifyServer?: boolean } = {}): number {
  const { notifyServer = true } = opts;
  if (typeof threadId !== "string" || !threadId || typeof editId !== "string" || !editId) return 0;
  let count = 0;
  for (const [scopeKey, record] of [...promptOptimizations.entries()]) {
    if (record.draftKey !== threadId || record.queuedEditId !== editId) continue;
    if (record.state === "pending" && typeof record.cancel === "function") {
      record.cancel({ notifyServer });
    } else {
      record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
    count += 1;
  }
  if (count > 0) {
    notifyPromptOptimizationHosts();
  }
  return count;
}

export function clearPromptOptimizations(opts: { readonly notifyServer?: boolean } = {}): void {
  const { notifyServer = false } = opts;
  for (const [scopeKey, record] of [...promptOptimizations.entries()]) {
    if (record.state === "pending" && typeof record.cancel === "function") {
      record.cancel({ notifyServer });
    } else {
      record.state = "cancelled";
      promptOptimizations.delete(scopeKey);
    }
  }
  promptOptimizations.clear();
  notifyPromptOptimizationHosts();
}

const registryContext: PromptOptimizationRegistryContext = {
  optimizations: promptOptimizations,
  hosts: promptOptimizationHosts,
  prune: prunePromptOptimizations,
  notifyHosts: notifyPromptOptimizationHosts,
};

function evaluateRunnerViewState(params: {
  readonly scopeKey: string;
  readonly deps: PromptOptimizationRunnerDeps;
  readonly selfHost: PromptOptimizationHost;
  readonly authMatchesRecord: (record: PromptOptimizationRecord) => boolean;
  readonly isPaneVisibleNow: () => boolean;
}): PromptOptimizationRunnerViewState {
  const { scopeKey, deps, selfHost, authMatchesRecord, isPaneVisibleNow } = params;
  if (!scopeKey) return { status: "idle", canUndo: false };
  const record = promptOptimizations.get(scopeKey);
  if (!record) return { status: "idle", canUndo: false };
  if (!authMatchesRecord(record)) {
    // 切换设备授权后不得携带新授权凭据取消旧设备的优化请求，仅本地丢弃。（LP-0246 按 6072e9be6 恢复）
    record.cancel?.({ notifyServer: false });
    promptOptimizations.delete(scopeKey);
    return { status: "idle", canUndo: false };
  }
  // 后台隐藏的侧边标签可能保留未同步的陈旧 DOM，不得触发签名比对误取消主面板的优化任务。（LP-0246 按 6072e9be6 恢复）
  if (!isPaneVisibleNow()) {
    return { status: "idle", canUndo: false };
  }
  const rebinding = Boolean(deps.isRebinding && deps.isRebinding());
  if (record.state === "pending") {
    if (!rebinding) {
      const sig = draftSnapshotSignature(deps.getActiveDraft());
      if (sig === record.baseSignature) {
        record.syncedHosts?.add(selfHost);
        if (deps.canOptimize?.() === false || deps.isBlocked?.() === true) {
          record.cancel?.({ notifyServer: true });
          return { status: "idle", canUndo: false };
        }
      } else if (record.syncedHosts?.has(selfHost)) {
        record.cancel?.({ notifyServer: true });
        return { status: "idle", canUndo: false };
      } else {
        // 同会话共存但尚未与该记录同步过的另一面板，仅本地按 idle 展示，不误取消对方面板的优化记录。
        return { status: "idle", canUndo: false };
      }
    }
    return { status: "loading", originalDraftText: record.originalText, canUndo: false };
  }
  if (record.state === "optimized") {
    if (rebinding) {
      return {
        status: "applied",
        originalDraftText: record.originalText,
        optimizedText: record.optimizedText,
        canUndo: record.originalText !== undefined,
      };
    }
    const sig = draftSnapshotSignature(deps.getActiveDraft());
    if (sig === record.optimizedSignature) {
      record.syncedHosts?.add(selfHost);
      return {
        status: "applied",
        originalDraftText: record.originalText,
        optimizedText: record.optimizedText,
        canUndo: record.originalText !== undefined,
      };
    }
    if (!record.syncedHosts || record.syncedHosts.has(selfHost)) {
      promptOptimizations.delete(scopeKey);
    }
    return { status: "idle", canUndo: false };
  }
  return { status: "idle", canUndo: false };
}

// 按 6072e9be6 恢复（LP-0507 / LP-0246）：旧位置 assets/harness/features/composer/prompt-optimization-state.js & session-send-controller.js:589-1091；
// 基于独立作用域注册表 promptOptimizations 追踪跨会话/新建会话/排队编辑的并发提示词优化任务，
// 切走后台完成写回原草稿或排队编辑并钳位偏移，切回保留淡绿恢复态且撤销还原原始偏移，并支持主/侧多宿主隔离与切授权零串权。
export function createPromptOptimizationRunner(deps: PromptOptimizationRunnerDeps) {
  let disposed = false;

  const currentScopeKey = () => promptOptimizationScopeKey(deps.getOwnerScope(), deps.getActiveDraftKey(), deps.getActiveQueuedEditId());
  const isPaneVisibleNow = () => (typeof deps.isPaneVisible === "function" ? deps.isPaneVisible() : true);
  const isSurfaceVisibleNow = () =>
    isPaneVisibleNow() && (typeof deps.isSurfaceVisible === "function" ? deps.isSurfaceVisible() : typeof document === "undefined" || !document.hidden);
  // 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/session-composer.js:159 & session-send-controller.js:313-320,832-835；
  // 默认结合 canPaneTakeFocus 与 document.activeElement 校验当前面板焦点归属，双面板同屏异步优化完成绝不抢走对侧输入框焦点与选区。
  const canTakeFocusNow = () =>
    canPromptOptimizationHostTakeFocus({
      paneKind: deps.paneKind ?? "main",
      paneId: deps.paneId,
      isPaneVisible: isPaneVisibleNow(),
      isSurfaceVisible: isSurfaceVisibleNow(),
      customCanTakeFocus: deps.canTakeFocus ?? null,
    });
  const authMatchesRecord = (record: PromptOptimizationRecord) => {
    if (record.ownerScope && deps.getOwnerScope() !== record.ownerScope) return false;
    if (record.deviceId && typeof deps.getDeviceId === "function" && deps.getDeviceId() !== record.deviceId) return false;
    return true;
  };

  let selfHost: PromptOptimizationHost = {};

  const computeView = (): PromptOptimizationRunnerViewState =>
    evaluateRunnerViewState({
      scopeKey: currentScopeKey(),
      deps,
      selfHost,
      authMatchesRecord,
      isPaneVisibleNow,
    });

  let viewState: PromptOptimizationRunnerViewState = { status: "idle", canUndo: false };
  const syncView = () => {
    if (disposed) return;
    const next = computeView();
    if (
      next.status !== viewState.status ||
      next.originalDraftText !== viewState.originalDraftText ||
      next.optimizedText !== viewState.optimizedText ||
      next.canUndo !== viewState.canUndo
    ) {
      viewState = next;
      if (typeof deps.onViewChange === "function") deps.onViewChange(viewState);
    }
  };

  selfHost = {
    syncButton: syncView,
    matchesScope: (scopeKey, { requireVisible = false } = {}) =>
      !disposed && !(deps.isRebinding && deps.isRebinding()) && (!requireVisible || isPaneVisibleNow()) && currentScopeKey() === scopeKey,
    isPaneVisible: isPaneVisibleNow,
    isVisible: isSurfaceVisibleNow,
    canTakeFocus: canTakeFocusNow,
    readSnapshot: () => ({
      ...deps.getActiveDraft(),
      blocked: deps.canOptimize?.() === false || deps.isBlocked?.() === true,
    }),
    writeContent: next => {
      deps.applyActiveDraft(next);
      return draftSnapshotSignature(next);
    },
    afterApplied: opts => {
      deps.onAfterApplied?.({ focus: opts?.focus === true });
    },
  };
  const unregisterHost = registerPromptOptimizationHost(selfHost);
  viewState = computeView();

  const trigger = async (): Promise<void> => {
    if (deps.canOptimize?.() === false || deps.isBlocked?.() === true) return;
    const ownerScope = deps.getOwnerScope();
    const deviceId = typeof deps.getDeviceId === "function" ? deps.getDeviceId() : null;
    const draftKey = deps.getActiveDraftKey();
    const queuedEditId = deps.getActiveQueuedEditId();
    const scopeKey = promptOptimizationScopeKey(ownerScope, draftKey, queuedEditId);
    if (!scopeKey || !draftKey) return;
    const activeDraft = deps.getActiveDraft();
    const currentSig = draftSnapshotSignature(activeDraft);
    const existing = promptOptimizations.get(scopeKey);
    if (existing && existing.state === "pending") {
      if (existing.baseSignature === currentSig || existing.syncedHosts?.has(selfHost)) return;
      existing.cancel?.({ notifyServer: true });
    }

    const raw = activeDraft.text.trim();
    if (!raw) return;

    // 发起优化前先落盘当前草稿快照（含 `/` 触发后已去除命令文本的正文），保证立刻切走会话时后台草稿签名与 baseSignature 一致。（LP-0246 按 6072e9be6 恢复）
    if (typeof deps.persistActiveDraft === "function") {
      await deps.persistActiveDraft(activeDraft);
    }

    const requestId = createIdempotencyKey();
    const controller = new AbortController();
    const originalSkills = structuredClone(activeDraft.skills ?? []);
    const originalFileMentions = structuredClone(activeDraft.fileMentions ?? []);
    const originalInlineQuotes = structuredClone(activeDraft.inlineQuotes ?? []);
    const baseSignature = promptOptimizationSignature(activeDraft.text, originalSkills, originalFileMentions, originalInlineQuotes);
    const recentContext = typeof deps.getRecentContext === "function" ? deps.getRecentContext() : undefined;

    const record: PromptOptimizationRecord = {
      scopeKey,
      ownerScope,
      deviceId,
      draftKey,
      queuedEditId,
      state: "pending",
      requestId,
      originalText: activeDraft.text,
      originalSkills,
      originalFileMentions,
      originalInlineQuotes,
      baseSignature,
      syncedHosts: new WeakSet<PromptOptimizationHost>([selfHost]),
      cancel: ({ notifyServer = true } = {}) => {
        if (record.state !== "pending") return;
        record.state = "cancelled";
        controller.abort();
        if (promptOptimizations.get(scopeKey) === record) {
          promptOptimizations.delete(scopeKey);
        }
        // 切换设备授权后不得携带新授权凭据取消旧设备的优化请求，仅本地丢弃。（LP-0246 按 6072e9be6 恢复）
        if (notifyServer && record.requestId && authMatchesRecord(record)) {
          void deps.cancelPromptOptimization(record.requestId);
        }
      },
    };
    promptOptimizations.set(scopeKey, record);
    notifyPromptOptimizationHosts();

    try {
      const targetThreadId = draftKey === NEW_CHAT_DRAFT_KEY ? null : draftKey;
      const res = await deps.optimizePrompt({
        input: raw,
        ...(recentContext ? { recentContext } : {}),
        requestId,
        threadId: targetThreadId,
        signal: controller.signal,
      });
      if (promptOptimizations.get(scopeKey) !== record || record.state !== "pending") return;
      if (!authMatchesRecord(record)) {
        record.cancel?.({ notifyServer: false });
        notifyPromptOptimizationHosts();
        return;
      }
      const globalAllowed = deps.canOptimizeBackground ? deps.canOptimizeBackground() !== false : deps.canOptimize?.() !== false;
      if (!globalAllowed || (targetThreadId && deps.isThreadDeleted?.(targetThreadId))) {
        record.cancel?.({ notifyServer: true });
        notifyPromptOptimizationHosts();
        return;
      }
      if (res.status === "model_required") {
        record.state = "idle";
        promptOptimizations.delete(scopeKey);
        notifyPromptOptimizationHosts();
        deps.onModelRequired(res.message);
        return;
      }
      if (res.status === "cancelled") {
        record.state = "cancelled";
        promptOptimizations.delete(scopeKey);
        notifyPromptOptimizationHosts();
        return;
      }
      const rewritten = typeof res.text === "string" ? res.text.trim() : "";
      if (res.status !== "completed" || !rewritten) {
        record.state = "idle";
        promptOptimizations.delete(scopeKey);
        notifyPromptOptimizationHosts();
        deps.showNotice(res.message || "提示词优化失败，原输入未改动", true);
        return;
      }

      const totalTokens = typeof res.totalTokens === "number" && res.totalTokens > 0 ? res.totalTokens : undefined;
      await applyCompletedPromptOptimization({
        registry: registryContext,
        deps,
        record,
        scopeKey,
        draftKey,
        queuedEditId,
        targetThreadId,
        baseSignature,
        rewritten,
        originalSkills,
        originalFileMentions,
        originalInlineQuotes,
        totalTokens,
        authMatchesRecord,
      });
    } catch (error) {
      if (promptOptimizations.get(scopeKey) === record && record.state === "pending") {
        const sameAuth = authMatchesRecord(record);
        record.state = "idle";
        promptOptimizations.delete(scopeKey);
        notifyPromptOptimizationHosts();
        if (sameAuth) {
          deps.showNotice(error instanceof Error ? error.message : "提示词优化失败", true);
        }
      }
    }
  };

  const cancel = () => {
    const scopeKey = currentScopeKey();
    if (!scopeKey) return;
    cancelPromptOptimizationForScope(scopeKey, { notifyServer: true });
  };

  const undo = () => {
    const scopeKey = currentScopeKey();
    if (!scopeKey) return;
    const record = promptOptimizations.get(scopeKey);
    if (!record || record.state !== "optimized" || record.originalText === undefined) return;
    const prevSig = record.optimizedSignature;
    const matchingHosts = findMatchingOptimizationHosts(promptOptimizationHosts, scopeKey, false).filter(host => {
      const snap = host.readSnapshot?.();
      return Boolean(snap && draftSnapshotSignature(snap) === prevSig);
    });
    promptOptimizations.delete(scopeKey);
    const restoredPayload = (base: PromptOptimizationDraftSnapshot): PromptOptimizationDraftSnapshot => ({
      ...base,
      text: record.originalText ?? "",
      skills: structuredClone((record.originalSkills ?? []) as readonly SkillChip[]) as SkillChip[],
      fileMentions: structuredClone((record.originalFileMentions ?? []) as readonly FileMentionChip[]) as FileMentionChip[],
      inlineQuotes: structuredClone((record.originalInlineQuotes ?? []) as readonly InlineQuoteChip[]) as InlineQuoteChip[],
    });
    if (matchingHosts.length > 0) {
      for (const host of matchingHosts) {
        host.writeContent?.(restoredPayload(host.readSnapshot?.() ?? deps.getActiveDraft()));
      }
      for (const host of matchingHosts) {
        const allowFocus = host === selfHost && (typeof host.canTakeFocus === "function" ? host.canTakeFocus() === true : true);
        host.afterApplied?.({ focus: allowFocus });
      }
    } else {
      deps.applyActiveDraft(restoredPayload(deps.getActiveDraft()));
      deps.onAfterApplied?.({ focus: canTakeFocusNow() });
    }
    notifyPromptOptimizationHosts();
  };

  return {
    getViewState: () => viewState,
    syncView,
    trigger,
    cancel,
    undo,
    dispose: () => {
      disposed = true;
      unregisterHost();
    },
  };
}

export interface PanePromptOptimizationContext {
  readonly paneKind: "main" | "side";
  readonly paneId: string;
  readonly ownerScope: string;
  readonly deviceId: string | null;
  readonly draftKey: string | null;
  readonly queuedEditId?: string | null;
  readonly supported: boolean;
  readonly settingsSupported: boolean;
  readonly readOnly: boolean;
  readonly deviceReadOnly?: boolean;
  readonly isThreadDeleted?: (threadId: string) => boolean;
  readonly isThreadReadOnly?: (threadId: string) => boolean;
  readonly hasPendingReceiptForThread?: (threadId: string) => boolean;
  readonly blocked?: boolean;
  readonly visible: boolean;
  readonly isAndroidContainer?: boolean;
  readonly draft: {
    readonly text: string;
    readonly skills: readonly SkillChip[];
    readonly fileMentions: readonly FileMentionChip[];
    readonly inlineQuotes: readonly InlineQuoteChip[];
  };
  readonly turns?: readonly unknown[] | null;
  readonly onConsumePendingSlashText?: (nextText: string) => void;
  readonly applyDraft: (next: PromptOptimizationDraftSnapshot) => void;
  readonly loadDraft: (threadId: string | null) => Promise<PromptOptimizationDraftSnapshot | null>;
  readonly saveDraft: (threadId: string | null, next: PromptOptimizationDraftSnapshot) => Promise<unknown>;
  readonly optimizePrompt: PromptOptimizationRunnerDeps["optimizePrompt"];
  readonly cancelPromptOptimization: (requestId: string) => Promise<void>;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onAppliedNotice?: (mode: "foreground" | "draft-background" | "queued-background", totalTokens?: number) => void;
  readonly formatFailureNotice?: (message: string | undefined, opts: { readonly isForeground: boolean }) => string;
  readonly onOpenSettings?: (initialStatus: string) => void;
  readonly onAfterApplied?: (opts: { readonly focus: boolean }) => void;
  readonly canTakeFocus?: () => boolean;
  readonly getPromptElement?: () => unknown;
  readonly onViewChange?: (view: PromptOptimizationRunnerViewState) => void;
}

// 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/session-composer.js:159 & session-send-controller.js:589-1091；
// 为主/侧边会话面板提供统一、零抢焦的提示词优化运行器（含前置校验、recentContext、后台草稿同步与双面板焦点/选区保护）。
export function createPanePromptOptimizationRunner(getContext: () => PanePromptOptimizationContext) {
  // 对齐 useWorkspaceRootAux（UI-042③）：消费 `/` 菜单移除 `/query` 后的待优化正文，避免旧闭包在同帧或下一帧 syncView 误判改稿自取消。
  let pendingSlashSync: { readonly staleText: string; readonly nextText: string } | null = null;
  const readEffectiveDraft = (): PromptOptimizationDraftSnapshot => {
    const ctx = getContext();
    const slashText = consumePendingSlashPromptOptimizationText();
    if (slashText !== null) {
      ctx.onConsumePendingSlashText?.(slashText);
      const refreshed = getContext().draft;
      pendingSlashSync = refreshed.text === slashText ? null : { staleText: refreshed.text, nextText: slashText };
      return { ...refreshed, text: slashText, skills: refreshed.skills, fileMentions: refreshed.fileMentions, inlineQuotes: refreshed.inlineQuotes };
    }
    const d = ctx.draft;
    if (pendingSlashSync) {
      if (d.text !== pendingSlashSync.staleText) pendingSlashSync = null;
      else return { ...d, text: pendingSlashSync.nextText, skills: d.skills, fileMentions: d.fileMentions, inlineQuotes: d.inlineQuotes };
    }
    return { ...d, text: d.text, skills: d.skills, fileMentions: d.fileMentions, inlineQuotes: d.inlineQuotes };
  };

  const runner = createPromptOptimizationRunner({
    paneKind: getContext().paneKind,
    paneId: getContext().paneId,
    getOwnerScope: () => getContext().ownerScope,
    getDeviceId: () => getContext().deviceId,
    getActiveDraftKey: () => getContext().draftKey,
    getActiveQueuedEditId: () => getContext().queuedEditId ?? null,
    canOptimize: () => {
      const ctx = getContext();
      return ctx.supported && !ctx.readOnly;
    },
    canOptimizeBackground: () => {
      const ctx = getContext();
      return ctx.supported && (ctx.deviceReadOnly !== undefined ? !ctx.deviceReadOnly : !ctx.readOnly);
    },
    isThreadDeleted: tid => Boolean(getContext().isThreadDeleted?.(tid)),
    isThreadReadOnly: tid => Boolean(getContext().isThreadReadOnly?.(tid)),
    hasPendingReceiptForThread: tid => Boolean(getContext().hasPendingReceiptForThread?.(tid)),
    isBlocked: () => Boolean(getContext().blocked),
    isPaneVisible: () => getContext().visible,
    isSurfaceVisible: () => getContext().visible && (typeof document === "undefined" || !document.hidden),
    canTakeFocus: () => {
      const ctx = getContext();
      return canPromptOptimizationHostTakeFocus({
        paneKind: ctx.paneKind,
        paneId: ctx.paneId,
        isPaneVisible: ctx.visible,
        isSurfaceVisible: ctx.visible && (typeof document === "undefined" || !document.hidden),
        customCanTakeFocus: ctx.canTakeFocus ?? null,
        getPromptElement: ctx.getPromptElement,
      });
    },
    getRecentContext: () => {
      const ctx = getContext();
      if (!ctx.draftKey || ctx.draftKey === NEW_CHAT_DRAFT_KEY) return null;
      return extractRecentPromptOptimizationContext(ctx.turns);
    },
    getActiveDraft: readEffectiveDraft,
    applyActiveDraft: next => {
      pendingSlashSync = null;
      getContext().applyDraft(next);
    },
    persistActiveDraft: async draft => {
      const ctx = getContext();
      const targetId = ctx.draftKey === NEW_CHAT_DRAFT_KEY ? null : ctx.draftKey;
      if (!ctx.draftKey) return;
      await ctx.saveDraft(targetId, { ...draft, text: draft.text, skills: draft.skills, fileMentions: draft.fileMentions, inlineQuotes: draft.inlineQuotes });
    },
    loadBackgroundDraft: async draftKey => {
      const targetId = draftKey === NEW_CHAT_DRAFT_KEY ? null : draftKey;
      return getContext().loadDraft(targetId);
    },
    saveBackgroundDraft: async (draftKey, next) => {
      const targetId = draftKey === NEW_CHAT_DRAFT_KEY ? null : draftKey;
      await getContext().saveDraft(targetId, next);
    },
    optimizePrompt: async params => {
      const origin = getContext();
      const originScope = promptOptimizationScopeKey(origin.ownerScope, origin.draftKey, origin.queuedEditId ?? null);
      const outcome = await origin.optimizePrompt(params);
      if (outcome.status === "failed" && typeof origin.formatFailureNotice === "function") {
        const live = getContext();
        const liveScope = promptOptimizationScopeKey(live.ownerScope, live.draftKey, live.queuedEditId ?? null);
        const isForeground = live.visible && liveScope === originScope && (typeof document === "undefined" || !document.hidden);
        return { ...outcome, message: origin.formatFailureNotice(outcome.message, { isForeground }) };
      }
      return outcome;
    },
    cancelPromptOptimization: requestId => getContext().cancelPromptOptimization(requestId),
    onModelRequired: message => {
      const ctx = getContext();
      handlePromptOptimizationModelRequired({
        isAndroidContainer: ctx.isAndroidContainer,
        readOnly: ctx.readOnly,
        settingsSupported: ctx.settingsSupported,
        message,
        onOpenSettings: ctx.onOpenSettings,
        showNotice: ctx.showNotice,
      });
    },
    showNotice: (msg, isErr) => getContext().showNotice(msg, isErr),
    onApplied: info => {
      const ctx = getContext();
      if (typeof ctx.onAppliedNotice === "function") {
        ctx.onAppliedNotice(info.mode, info.totalTokens);
      }
    },
    onAfterApplied: opts => getContext().onAfterApplied?.(opts),
    onViewChange: view => getContext().onViewChange?.(view),
  });

  const triggerWithValidation = (): Promise<void> | undefined => {
    const ctx = getContext();
    if (!ctx.supported || ctx.readOnly) return;
    const effectiveDraft = readEffectiveDraft();
    if (!effectiveDraft.text.trim()) {
      pendingSlashSync = null;
      ctx.showNotice("请先输入需要优化的提示词");
      return;
    }
    if (Array.from(effectiveDraft.text).length > 100_000) {
      pendingSlashSync = null;
      ctx.showNotice("提示词过长，无法优化", true);
      return;
    }
    return runner.trigger();
  };

  return { ...runner, triggerWithValidation };
}

export function buildPanePromptOptimizationViewProps(
  ctx: Pick<PanePromptOptimizationContext, "supported" | "settingsSupported" | "readOnly" | "isAndroidContainer" | "showNotice">,
  view: PromptOptimizationRunnerViewState,
) {
  return {
    supported: ctx.supported,
    status: ctx.supported ? view.status : ("idle" as const),
    originalDraftText: ctx.supported ? view.originalDraftText : undefined,
    optimizedText: ctx.supported ? view.optimizedText : undefined,
    canUndo: ctx.supported && view.canUndo,
    settingsSupported: ctx.settingsSupported,
    readOnly: ctx.readOnly,
    isAndroidContainer: ctx.isAndroidContainer,
    onShowNotice: ctx.showNotice,
  };
}
