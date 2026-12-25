// WorkspaceRootApp 辅助状态与副作用封装：
// 将 Fast 模式、提示词优化、会话 Token 统计、Claude/AGY 额度、Skill 目录、新建会话项目分支、
// 排队撤回编辑与多源引用路由收口到独立模块，避免 WorkspaceRootApp 单函数持续膨胀。

import { type MutableRefObject, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatDateTime,
  formatExactTokenCount,
  formatQuotaResetCompact,
  formatQuotaResetDetailed,
  formatTokenCount,
  isValidNonNegativeNumber,
} from "../../../../assets/harness/format.js";
import {
  evaluateFastModePolicy,
  externalHolderLabelFor,
  isFastModelSupported,
  isThreadOwnedElsewhere,
  isThreadReleasableElsewhere,
} from "../protocol/composer/composer-rules";
import {
  composerMetricsHasTurn,
  composerMetricsTurnDuration,
  enrichComposerMetricsWithTurnTimings,
  normalizeComposerMetrics,
} from "../protocol/composer/metrics";
import { catalogFallbackMs, catalogWithinMaxAge } from "../protocol/composer/skill-catalog";
import { getMainConversationPane, isWorkspaceVisible } from "../protocol/core/pane-registry";
import { threadReadOnly as isProtocolThreadReadOnly } from "../protocol/session/capabilities";
import { getNativeConnectionVersion as getProtocolNativeConnectionVersion } from "../protocol/core/state";
import { recoveryStore } from "../protocol/core/stores";
import { buildReceiptTargetKey, useReceiptStore } from "../stores/receiptStore";
import { selectThreadTokenUsageVersion, useThreadLiveStore } from "../stores/threadLiveStore";
import type { ComposerMetricsSnapshot } from "./conversation/ComposerFooterBar";
import {
  type RawSelectionQuoteInput,
  type RoutedComposerQuoteResult,
  canAddQuoteToComposer,
  queuedMessageInputDraft,
} from "./conversation/composerFileMentions";
import {
  type MergeableOrdinaryDraftLike,
  mergeOrdinaryDrafts as mergeOrdinaryDraftsCore,
  mergeQueueInsertBeforeIds as mergeQueueInsertBeforeIdsCore,
  validateMergeBeforeWithdraw as validateMergeBeforeWithdrawCore,
  withdrawQueuedMessageToOrdinaryDraft,
} from "./conversation/queuedWithdrawModel";
import type { MessageQuoteSelectionPayload } from "./conversation/ConversationPane";
import type { PromptComposerFastModeState, PromptEditorHandle } from "./conversation/PromptComposer";
import type { QueueDisplayItem } from "./conversation/QueueSection";
import { findComposerModelEntry } from "./conversation/composerViewModel";
import {
  type ComposerAttachmentRef,
  type ComposerModelCapability,
  type ConversationBackend,
  type FileMentionChip,
  type InlineQuoteChip,
  type InstanceQuotaSummary,
  NEW_CHAT_DRAFT_KEY,
  PERMISSION_MODES_BY_BACKEND,
  PROMPT_OPTIMIZATION_STYLES,
  type PromptOptimizationSettings,
  type PromptOptimizationState,
  type PromptOptimizationStyle,
  type QuotaGroupSummary,
  type QuotaWindowMetric,
  REASONING_EFFORT_FIELD_LABEL,
  type ReasoningEffortOption,
  type SkillChip,
  type SlashAutocompleteItem,
  type TopQuoteCard,
  buildSchedulePresets,
  formatReasoningEffortLabel,
  minScheduledAtMs,
  resolveComposerReasoningEffortOptions,
  routeQuoteForComposer,
  sortAntigravityQuotaGroups,
  validateScheduledAtMs,
} from "./conversation/conversationModel";
import { consumePendingSlashPromptOptimizationText, setPendingSlashPromptOptimizationText } from "./conversation/composerAutocompleteModel";
export { consumePendingSlashPromptOptimizationText, setPendingSlashPromptOptimizationText };
import {
  DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
  PROMPT_OPTIMIZATION_MODEL_REQUIRED_STATUS,
  PROMPT_OPTIMIZATION_READ_ONLY_STATUS,
  type PromptOptimizationDefaultsSnapshot,
  type PromptOptimizationDraftSnapshot,
  type PromptOptimizationPromptTemplates,
  type PromptOptimizationRunnerDeps,
  type PromptOptimizationRunnerViewState,
  type PromptOptimizationSettingsWithTemplates,
  buildPromptOptimizationCustomModelOption,
  buildPromptOptimizationSavePayload,
  canPromptOptimizationHostTakeFocus,
  cancelPromptOptimizationsForQueuedEdit,
  clearPromptOptimizations,
  createPromptOptimizationRunner,
  diffPromptOptimizationPatch,
  extractRecentPromptOptimizationContext,
  filterEligiblePromptOptimizationInstances,
  handlePromptOptimizationModelRequired,
  mergePromptOptimizationConfig,
  parsePromptOptimizationDefaults,
  promptOptimizationSignature,
  setPromptOptimizationSettingsDialog,
  shouldBlockPromptOptimizationSettingsOpen,
  validatePromptOptimizationDraft,
} from "./conversation/promptOptimizationState";
export {
  PROMPT_OPTIMIZATION_MODEL_REQUIRED_STATUS,
  PROMPT_OPTIMIZATION_READ_ONLY_STATUS,
  type PromptOptimizationDefaultsSnapshot,
  type PromptOptimizationDraftSnapshot,
  type PromptOptimizationPromptTemplates,
  type PromptOptimizationRunnerDeps,
  type PromptOptimizationRunnerViewState,
  type PromptOptimizationSettingsWithTemplates,
  buildPromptOptimizationCustomModelOption,
  buildPromptOptimizationSavePayload,
  canPromptOptimizationHostTakeFocus,
  cancelPromptOptimizationsForQueuedEdit,
  createPromptOptimizationRunner,
  diffPromptOptimizationPatch,
  extractRecentPromptOptimizationContext,
  filterEligiblePromptOptimizationInstances,
  handlePromptOptimizationModelRequired,
  mergePromptOptimizationConfig,
  parsePromptOptimizationDefaults,
  shouldBlockPromptOptimizationSettingsOpen,
  validatePromptOptimizationDraft,
} from "./conversation/promptOptimizationState";
import type { SettingsSharedBridge } from "../pages/settings/runtimeBridge";
import type { DiffSelectionQuotePayload } from "../engines/diff/index";
import type { ReaderCodeQuotePayload, ReaderFileContextTarget } from "./reader/index";
import type { ApprovalController } from "./runtime/approvalController";
import {
  type QuotaUsageSnapshot,
  type SkillCatalogEntry,
  extractCodexGlobalSkills,
  resolveWorkspaceSkillsLoadParams,
} from "./runtime/composerCatalogController";
import type { ComposerController, ComposerDraftPayload } from "./runtime/composerController";
import { type ReceiptEnvelope, createIdempotencyKey, normalizeReceiptEnvelopeState } from "./runtime/authController";
import type { RuntimeTransport } from "./runtime/runtimeTransport";
import { cleanupLegacyQueuedEditStorage } from "./runtime/workspaceRecovery";
import { EMPTY_COMPOSER_DRAFT, createQuoteCardFromMessage, readNonEmptyString } from "./workspaceViewProjectors";

export interface ExternalQuotaWindowExtra extends QuotaWindowMetric {
  readonly usedCostUsd?: number | null;
  readonly usedTokens?: number | null;
  readonly consumedPending?: boolean;
  readonly estimatedTotalCostUsd?: number | null;
  readonly estimatedTotalTokens?: number | null;
  readonly forecastCarriedOver?: boolean;
  readonly timeZone?: string | null;
  readonly hostLocal?: boolean;
}

export interface ExternalQuotaGroupExtra extends QuotaGroupSummary {
  readonly description?: string;
  readonly windows: readonly ExternalQuotaWindowExtra[];
}

export interface ExternalQuotaSummary extends InstanceQuotaSummary {
  readonly instanceId?: string;
  readonly accountScope?: string | null;
  readonly subscriptionType?: string | null;
  readonly timeZone?: string | null;
  readonly hostLocal?: boolean;
  readonly historical?: boolean;
  readonly windows?: readonly ExternalQuotaWindowExtra[];
  readonly groups?: readonly ExternalQuotaGroupExtra[];
}

export interface QuotaRefreshRequestOptions {
  readonly manual: boolean;
  readonly verifyAccount: boolean;
  readonly tipOpen?: boolean;
}

export interface RememberedNewChatChoice {
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly permissionMode?: string;
}

export interface CodexCreationDefaultsSnapshot {
  readonly key: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly permissionMode: string;
  readonly permissionModes: readonly string[];
}

export interface ComposerModelCatalogMeta {
  readonly models: readonly ComposerModelCapability[];
  readonly loadedAt: number;
  readonly ready: boolean;
  readonly fastModeAvailability?: unknown;
  readonly fastModelAliases?: Readonly<Record<string, string>> | null;
  readonly fastModeOwner?: string;
  readonly error?: string;
}

export interface WorkspaceRootAuxParams {
  readonly ownerKey: string;
  readonly authenticated: boolean;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly deviceReadOnly?: boolean;
  readonly deviceId?: string | null;
  readonly isThreadDeleted?: (threadId: string) => boolean;
  readonly isThreadReadOnly?: (threadId: string) => boolean;
  readonly hasPendingReceiptForThread?: (threadId: string) => boolean;
  readonly getActiveTargetKey?: () => string | null;
  readonly metricsActive: boolean;
  readonly isRunning: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly activeBackend: ConversationBackend;
  readonly activeInstanceId: string;
  readonly selectedModelId?: string;
  readonly modelCatalog?: ComposerModelCatalogMeta | null;
  readonly rememberedNewChat?: RememberedNewChatChoice | null;
  readonly codexCreationDefaults?: CodexCreationDefaultsSnapshot | null;
  readonly onRememberNewChat?: (patch: RememberedNewChatChoice) => void;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly draft: ComposerDraftPayload;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly composer: ComposerController;
  readonly approval: ApprovalController;
  readonly transport: RuntimeTransport;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly saveSharedSettings?: (
    patch: Record<string, unknown>,
    options?: { readonly base?: Record<string, unknown>; readonly expectedRevision?: number },
  ) => Promise<unknown>;
  readonly refreshSharedSettings?: (force?: boolean) => Promise<unknown>;
  readonly sharedSettingsBridge?: Pick<SettingsSharedBridge, "getSnapshot" | "subscribe" | "refreshSharedSettings" | "saveSharedSettings">;
  readonly sharedSettingsReady?: boolean;
  readonly sharedPromptOptimization?: unknown;
  readonly isAndroidContainer?: boolean;
  readonly authScope?: string;
  readonly selectionVersion?: number;
  readonly nativeConnectionVersion?: number;
  readonly threadFastMode?: boolean;
  /** 新建会话刚切入、首个 /api/read/thread 尚未返回期间的临时权限交接值，服务端回包后自动让权。 */
  readonly handoverPermissionMode?: string;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
  readonly threadTurns?: readonly Readonly<Record<string, unknown>>[] | null;
  readonly threadMissing?: boolean;
  readonly threadMissingChecking?: boolean;
  readonly onReloadThread?: (threadId: string) => Promise<unknown>;
  readonly composerEditorHandleRef?: MutableRefObject<PromptEditorHandle | null>;
  readonly isDraftRebinding?: () => boolean;
  readonly draftRebindSeq?: number;
  readonly onExpandComposerForQuote?: (opts?: { readonly expandApproval?: boolean }) => void;
}

export interface WorkspaceRootAuxState {
  readonly gitBranch: string | null;
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly loadingSkills: boolean;
  /** 按 6072e9be6 恢复（LP-0210）：Skill 目录读取失败错误文案，供斜杠菜单顶部提示且保留底部命令组 */
  readonly slashErrorMessage: string;
  readonly fastMode: PromptComposerFastModeState | null;
  readonly onToggleFastMode: (nextEnabled: boolean) => void;
  readonly promptOptimization: PromptOptimizationStateWithConfig | null;
  readonly promptOptimizationDefaultSystemPrompt: string;
  readonly onTriggerPromptOptimization: () => void;
  readonly onCancelPromptOptimization: () => void;
  readonly onUndoPromptOptimization: () => void;
  readonly onSavePromptOptimizationSettings: (settings: PromptOptimizationSettingsWithTemplates) => Promise<void>;
  readonly composerMetrics: ComposerMetricsSnapshot | null;
  readonly activeTurnDurationMs: number | null;
  readonly quotaSummary: ExternalQuotaSummary | null;
  readonly onQuotaRefresh: (opts: {
    readonly manual: boolean;
    readonly verifyAccount: boolean;
    readonly includeLocal?: boolean;
    readonly tipOpen?: boolean;
  }) => void;
  readonly editingQueued: boolean;
  readonly queuedEditState: "" | "starting" | "editing";
  readonly queueInsertBeforeIds: readonly string[];
  readonly clearQueuedEditMeta: () => void;
  readonly resetNewChatDraftAux: () => void;
  readonly handleWithdrawQueuedToDraft: (item: QueueDisplayItem) => Promise<void>;
  readonly handleQuoteMessage: (payload: MessageQuoteSelectionPayload) => void;
  readonly handleQuoteReaderCode: (quote: ReaderCodeQuotePayload) => void;
  readonly handleQuoteReaderDiff: (quote: DiffSelectionQuotePayload | null) => void;
  readonly handleQuoteReaderFileTarget: (target: ReaderFileContextTarget) => void;
  readonly permissionMode: string;
  readonly explicitDraftPermissionMode: string | null;
  readonly supportedPermissionModes: readonly string[] | null;
  readonly allowBypassPermission: boolean;
  readonly permissionPendingMode: string | null;
  readonly permissionEffectiveMode: string | null;
  readonly permissionPendingReason: string | null;
  readonly permissionCatalogError: string | null;
  readonly permissionSaving: boolean;
  readonly awaitPermissionWrite: (threadId: string | null | undefined, expectedScope?: string) => Promise<boolean>;
  readonly onPermissionModeChange: (mode: string) => void;
  readonly onPermissionOpenIntent: () => void;
}

export interface PermissionCatalogEntry {
  readonly scope: string;
  readonly modes: readonly string[];
  readonly defaultMode: string;
  readonly loadedAt: number;
  readonly error?: string;
}

export interface PermissionCatalogControllerOptions {
  readonly now?: () => number;
  readonly getScope: () => string;
  readonly loadPermissions: (instanceId: string, signal?: AbortSignal) => Promise<Record<string, unknown> | null | undefined>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onChange?: (catalogs: Readonly<Record<string, PermissionCatalogEntry>>) => void;
}

// 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/session-composer.js:159 & session-send-controller.js:313-320,832-835；
// 主面板提示词优化显式焦点守卫：仅当已授权、主工作区与页面均可见且焦点未落在侧边输入框/弹窗/外部输入控件时才允许回焦主编辑器。
export function canMainPromptOptimizationTakeFocus(params: { readonly authenticated: boolean; readonly promptElement?: unknown }): boolean {
  const paneVisible = params.authenticated && isWorkspaceVisible() === true;
  const surfaceVisible = paneVisible && (typeof document === "undefined" || !document.hidden);
  return canPromptOptimizationHostTakeFocus({
    paneKind: "main",
    paneId: "main-pane",
    isPaneVisible: paneVisible,
    isSurfaceVisible: surfaceVisible,
    getPromptElement: () => params.promptElement ?? getMainConversationPane()?.refs?.prompt ?? null,
  });
}

// 按 6072e9be6 恢复（LP-0171）：旧位置 assets/harness/features/composer/permissions.js:59-69；
// 严格校验 /api/settings/permissions 回包 instanceId、backend、supportedModes 与 settings，不匹配立即拒绝。
export function validatePermissionCatalogResponse(
  instanceId: string,
  result: Record<string, unknown> | null | undefined,
): { readonly modes: readonly string[]; readonly defaultMode: string } {
  const expectedBackend = instanceId.startsWith("antigravity:") ? "antigravity" : "claude";
  const settings =
    result?.settings && typeof result.settings === "object" && !Array.isArray(result.settings) ? (result.settings as Record<string, unknown>) : null;
  if (
    result?.instanceId !== instanceId ||
    result.backend !== expectedBackend ||
    !Array.isArray(result.supportedModes) ||
    result.supportedModes.some(mode => typeof mode !== "string") ||
    !settings
  ) {
    throw new Error("实例权限读取结果不匹配，请重新读取。");
  }
  const modes = result.supportedModes as string[];
  // 按 v0.1.3 基线还原（UIP-0214 / options-state.js:27）：/api/settings/permissions 将实例默认权限返回在 settings.permissionMode（兼容旧 mock 的 defaultMode）。
  const defaultMode = readNonEmptyString(settings.permissionMode) ?? readNonEmptyString(settings.defaultMode) ?? readNonEmptyString(result.defaultMode) ?? "";
  return { modes, defaultMode };
}

// 按 6072e9be6 恢复（LP-0171）：旧位置 assets/harness/features/composer/permissions.js:39-86,128-135；
// - 自动同步（explicit: false）：同 scope 已缓存（含 error 记录）且未过 60 秒时绝不重复自动请求，杜绝读取失败循环；
// - 显式重读（explicit: true）：跳过 error 缓存重新拉取，同 scope 在途去重，切实例中止其他实例在途请求；
// - 回包校验失败写入空候选与 error 缓存并错误提示，显式重读成功后清除 error 恢复选项。
export const ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT = "elves:instance-permission-catalog-updated";

export interface InstancePermissionCatalogUpdatedDetail {
  readonly instanceId: string;
  readonly result: unknown;
  readonly resetNewChatChoice?: boolean;
}

export function dispatchInstancePermissionCatalogUpdated(detail: InstancePermissionCatalogUpdatedDetail): void {
  if (!detail.instanceId || typeof window === "undefined" || typeof window.dispatchEvent !== "function" || typeof CustomEvent !== "function") {
    return;
  }
  window.dispatchEvent(new CustomEvent<InstancePermissionCatalogUpdatedDetail>(ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT, { detail }));
}

export function createPermissionCatalogController(options: PermissionCatalogControllerOptions) {
  const now = options.now ?? (() => Date.now());
  const catalogs = new Map<string, PermissionCatalogEntry>();
  const inflight = new Map<
    string,
    { readonly scope: string; readonly controller: AbortController | null; readonly promise: Promise<PermissionCatalogEntry | null> }
  >();
  let disposed = false;

  const emitSnapshot = () => {
    if (disposed) return;
    options.onChange?.(Object.fromEntries(catalogs.entries()));
  };

  const get = (instanceId: string): PermissionCatalogEntry | null => {
    const entry = catalogs.get(instanceId);
    return entry && entry.scope === options.getScope() ? entry : null;
  };

  const load = async (instanceId: string, opts?: { readonly explicit?: boolean }): Promise<PermissionCatalogEntry | null> => {
    if (disposed || !instanceId || (!instanceId.startsWith("claude:") && !instanceId.startsWith("antigravity:"))) return null;
    const explicit = opts?.explicit === true;
    const scope = options.getScope();
    const pending = inflight.get(instanceId);
    if (pending && pending.scope === scope) return pending.promise;

    const cached = catalogs.get(instanceId);
    if (cached && cached.scope === scope) {
      // 自动同步遇到同 scope 的错误缓存直接停止，避免失败后的页面刷新形成读取循环；
      // 显式重读仅复用 60 秒内无错误的成功缓存，遇到错误缓存则重新发起读取。
      if (!explicit && cached.error) return cached;
      if (!cached.error && now() - cached.loadedAt < PERMISSION_CATALOG_TTL_MS) return cached;
    }

    // 切换至其他实例时中止已失效实例的在途权限目录查询，释放 HTTP/1.1 连接槽位。
    for (const [otherId, otherOp] of [...inflight.entries()]) {
      if (otherId !== instanceId) {
        otherOp.controller?.abort();
        inflight.delete(otherId);
      }
    }

    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const promise: Promise<PermissionCatalogEntry | null> = Promise.resolve()
      .then(() => options.loadPermissions(instanceId, controller?.signal))
      .then(result => {
        if (disposed || controller?.signal?.aborted || scope !== options.getScope()) return null;
        const { modes, defaultMode } = validatePermissionCatalogResponse(instanceId, result);
        const entry: PermissionCatalogEntry = { scope, modes, defaultMode, loadedAt: now() };
        catalogs.set(instanceId, entry);
        emitSnapshot();
        return entry;
      })
      .catch(rawError => {
        if (disposed || controller?.signal?.aborted || (rawError instanceof Error && rawError.name === "AbortError")) return null;
        if (scope === options.getScope()) {
          const message = rawError instanceof Error && rawError.message ? rawError.message : "读取实例权限失败";
          const entry: PermissionCatalogEntry = { scope, modes: [], defaultMode: "", loadedAt: now(), error: message };
          catalogs.set(instanceId, entry);
          emitSnapshot();
          // 用户要求：权限目录后台自动同步失败时静默保留错误缓存防循环重读，仅用户显式打开权限菜单（explicit=true）失败时提示。
          if (explicit) options.onNotice?.(message, true);
          return entry;
        }
        return null;
      })
      .finally(() => {
        if (inflight.get(instanceId)?.promise === promise) inflight.delete(instanceId);
      });

    inflight.set(instanceId, { scope, controller, promise });
    return promise;
  };

  const remember = (instanceId: string, rawResult: unknown): PermissionCatalogEntry | null => {
    if (disposed || !instanceId || (!instanceId.startsWith("claude:") && !instanceId.startsWith("antigravity:"))) {
      return null;
    }
    const scope = options.getScope();
    try {
      const { modes, defaultMode } = validatePermissionCatalogResponse(instanceId, asRecord(rawResult));
      const entry: PermissionCatalogEntry = { scope, modes, defaultMode, loadedAt: now() };
      catalogs.set(instanceId, entry);
      emitSnapshot();
      return entry;
    } catch {
      return null;
    }
  };

  const dispose = () => {
    disposed = true;
    for (const op of inflight.values()) op.controller?.abort();
    inflight.clear();
  };

  return { load, get, remember, dispose };
}

const PERMISSION_CATALOG_TTL_MS = 60_000;
const QUOTA_MAX_AGE_MS = 72 * 60 * 60 * 1000;
const QUOTA_FUTURE_SKEW_MS = 30_000;
const QUOTA_LOCAL_SOURCES = new Set(["claude-wsl-local-journal", "claude-local-journal", "antigravity-local-journal"]);

function mapSkillCatalogToSlashItems(skills: readonly SkillCatalogEntry[], fallbackBackend: ConversationBackend): SlashAutocompleteItem[] {
  return skills
    .filter(skill => typeof skill?.name === "string" && skill.name.trim().length > 0 && typeof skill?.path === "string" && skill.path.trim().length > 0)
    .map(skill => ({
      id: `skill:${skill.name}:${skill.path}`,
      kind: "skill",
      name: skill.name,
      displayName: typeof skill.displayName === "string" && skill.displayName.trim() ? skill.displayName.trim() : undefined,
      description: typeof skill.description === "string" ? skill.description : "",
      argumentHint: typeof skill.argumentHint === "string" && skill.argumentHint.trim() ? skill.argumentHint.trim() : undefined,
      path: skill.path,
      backend: skill.backend === "codex" || skill.backend === "claude" || skill.backend === "antigravity" ? skill.backend : fallbackBackend,
    }));
}

interface QuotaWindowMetricsRecord {
  source: string;
  windowStartMs: number;
  windowEndMs: number;
  observedAtMs: number;
  usedCostUsd: number | null;
  costObservedAtMs: number | null;
  costUsedPercentage?: number;
  usedTokens: number | null;
  tokensObservedAtMs: number | null;
  tokensUsedPercentage?: number;
}

interface QuotaForecastRecord {
  source: string;
  costUsd: number | null;
  costObservedAtMs: number | null;
  tokens: number | null;
  tokensObservedAtMs: number | null;
  observedAtMs: number;
}

export interface QuotaInstanceMemory {
  accountScope: string | null;
  accountEmail: string | null;
  subscriptionType: string | null;
  details: Record<string, QuotaWindowMetricsRecord>;
  lastForecasts: Record<string, QuotaForecastRecord>;
}

const isQuotaNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const isPositiveQuotaNumber = (v: unknown): v is number => isQuotaNumber(v) && v > 0;
const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function sanitizeQuotaEmail(raw: unknown): string | undefined {
  const email = typeof raw === "string" ? raw.trim() : "";
  return email && email.length <= 320 && email.includes("@") && !/[\s\u0000-\u001f\u007f]/u.test(email) ? email : undefined;
}

function sanitizeQuotaSubscription(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9 _+()./-]{0,63}$/u.test(value) ? value : undefined;
}

function sanitizeQuotaTimeZone(raw: unknown): string | null {
  const tz = typeof raw === "string" ? raw.trim() : "";
  if (!tz || tz.length > 128 || !/^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/u.test(tz) || (tz !== "UTC" && !tz.includes("/"))) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format();
    return tz;
  } catch {
    return null;
  }
}

function parseQuotaResetAtMs(raw: unknown, observedAtMs: number): number | null | undefined {
  if (raw == null) return null;
  const ms = typeof raw === "string" ? Date.parse(raw) : typeof raw === "number" && Number.isFinite(raw) ? raw * (raw < 1e12 ? 1000 : 1) : Number.NaN;
  return Number.isFinite(ms) && ms > observedAtMs && ms <= 8_640_000_000_000_000 ? ms : undefined;
}

function estimateQuotaTotal(used: number | null | undefined, pct: number): number | null {
  if (!isPositiveQuotaNumber(used) || !isPositiveQuotaNumber(pct) || pct > 100) return null;
  const total = used / (pct / 100);
  return isPositiveQuotaNumber(total) ? total : null;
}

function quotaMetricsMatchWindow(rec: Record<string, unknown> | null, key: "fiveHour" | "sevenDay", resetAtMs: number | null, now: number): boolean {
  if (!rec || resetAtMs === null) return false;
  const duration = key === "fiveHour" ? 18_000_000 : 604_800_000;
  return (
    typeof rec.source === "string" &&
    QUOTA_LOCAL_SOURCES.has(rec.source) &&
    isPositiveQuotaNumber(rec.observedAtMs) &&
    rec.observedAtMs <= now + QUOTA_FUTURE_SKEW_MS &&
    rec.windowEndMs === resetAtMs &&
    rec.windowStartMs === resetAtMs - duration
  );
}

function mergeQuotaMetrics(
  incoming: Record<string, unknown> | null,
  prev: QuotaWindowMetricsRecord | undefined,
  key: "fiveHour" | "sevenDay",
  resetAtMs: number | null,
  usedPct: number,
  expectedSource: string,
  now: number,
): QuotaWindowMetricsRecord | null {
  const maxAt = now + QUOTA_FUTURE_SKEW_MS;
  const retained = prev && quotaMetricsMatchWindow(prev as unknown as Record<string, unknown>, key, resetAtMs, now) ? prev : null;
  const usable = quotaMetricsMatchWindow(incoming, key, resetAtMs, now) ? incoming : null;
  if (resetAtMs === null || (!retained && !usable)) return null;
  const duration = key === "fiveHour" ? 18_000_000 : 604_800_000;
  const merged: QuotaWindowMetricsRecord = {
    source: (typeof usable?.source === "string" ? usable.source : null) ?? retained?.source ?? expectedSource,
    windowStartMs: resetAtMs - duration,
    windowEndMs: resetAtMs,
    observedAtMs: 0,
    usedCostUsd: null,
    costObservedAtMs: null,
    usedTokens: null,
    tokensObservedAtMs: null,
  };
  for (const [valKey, timeKey, pctKey] of [
    ["usedCostUsd", "costObservedAtMs", "costUsedPercentage"],
    ["usedTokens", "tokensObservedAtMs", "tokensUsedPercentage"],
  ] as const) {
    const oldAt = retained?.[timeKey] ?? retained?.observedAtMs ?? null;
    const oldVal = retained && isQuotaNumber(retained[valKey]) && isPositiveQuotaNumber(oldAt) && oldAt <= maxAt ? retained[valKey] : null;
    const incAt = usable
      ? isPositiveQuotaNumber(usable[timeKey])
        ? usable[timeKey]
        : isPositiveQuotaNumber(usable.observedAtMs)
          ? usable.observedAtMs
          : null
      : null;
    if (usable && isQuotaNumber(usable[valKey]) && incAt !== null && incAt <= maxAt && (oldVal === null || oldAt === null || incAt > oldAt)) {
      merged[valKey] = usable[valKey];
      merged[timeKey] = incAt;
      merged[pctKey] = isQuotaNumber(usable[pctKey]) ? usable[pctKey] : usedPct;
    } else {
      merged[valKey] = oldVal;
      merged[timeKey] = oldVal !== null ? oldAt : null;
      merged[pctKey] = retained?.[pctKey];
    }
  }
  merged.observedAtMs = Math.max(merged.costObservedAtMs ?? 0, merged.tokensObservedAtMs ?? 0);
  return merged.observedAtMs > 0 ? merged : null;
}

function resolveQuotaWindowStats(
  bucket: Record<string, unknown>,
  metrics: QuotaWindowMetricsRecord | null,
  usedPct: number,
  expectedSource: string,
  detailKey: string,
  memory: QuotaInstanceMemory,
  now: number,
) {
  const maxAt = now + QUOTA_FUTURE_SKEW_MS;
  const prev = memory.lastForecasts[detailKey];
  const entry: QuotaForecastRecord = {
    source: expectedSource,
    costUsd: isPositiveQuotaNumber(prev?.costUsd) ? prev.costUsd : null,
    costObservedAtMs: isPositiveQuotaNumber(prev?.costUsd) && isQuotaNumber(prev?.costObservedAtMs) ? prev.costObservedAtMs : null,
    tokens: isPositiveQuotaNumber(prev?.tokens) ? prev.tokens : null,
    tokensObservedAtMs: isPositiveQuotaNumber(prev?.tokens) && isQuotaNumber(prev?.tokensObservedAtMs) ? prev.tokensObservedAtMs : null,
    observedAtMs: 0,
  };
  const absorb = (field: "costUsd" | "tokens", timeKey: "costObservedAtMs" | "tokensObservedAtMs", val: unknown, at: unknown) => {
    if (!isPositiveQuotaNumber(val) || !isPositiveQuotaNumber(at) || at > maxAt) return;
    if (!isPositiveQuotaNumber(entry[field]) || at > (entry[timeKey] ?? 0)) {
      entry[field] = val;
      entry[timeKey] = at;
    }
  };
  const incForecast = asRecord(bucket.lastForecast);
  if (incForecast?.source === expectedSource) {
    absorb("costUsd", "costObservedAtMs", incForecast.costUsd, incForecast.costObservedAtMs ?? incForecast.observedAtMs);
    absorb("tokens", "tokensObservedAtMs", incForecast.tokens, incForecast.tokensObservedAtMs ?? incForecast.observedAtMs);
  }
  const costPct = usedPct > 0 ? (metrics?.costUsedPercentage ?? usedPct) : 0;
  const tokensPct = usedPct > 0 ? (metrics?.tokensUsedPercentage ?? usedPct) : 0;
  const currCost = estimateQuotaTotal(metrics?.usedCostUsd, costPct);
  const currTokens = estimateQuotaTotal(metrics?.usedTokens, tokensPct);
  if (metrics?.source === expectedSource) {
    absorb("costUsd", "costObservedAtMs", currCost, metrics.costObservedAtMs ?? metrics.observedAtMs);
    absorb("tokens", "tokensObservedAtMs", currTokens, metrics.tokensObservedAtMs ?? metrics.observedAtMs);
  }
  entry.observedAtMs = Math.max(entry.costObservedAtMs ?? 0, entry.tokensObservedAtMs ?? 0);
  if (entry.observedAtMs > 0) memory.lastForecasts[detailKey] = entry;

  // 按 v0.1.3 基线还原（UIP-0184/UIP-0186）：已消耗与预估总额度严格成对展示；重置后沿用 lastForecast 并以 0 消耗配对。
  const hasCurr = currCost !== null || currTokens !== null;
  const fallback = memory.lastForecasts[detailKey];
  const forecast = hasCurr
    ? { cost: currCost, tokens: currTokens, carriedOver: false }
    : fallback && (isPositiveQuotaNumber(fallback.costUsd) || isPositiveQuotaNumber(fallback.tokens))
      ? { cost: fallback.costUsd, tokens: fallback.tokens, carriedOver: true }
      : null;
  if (!forecast)
    return { usedCostUsd: null, usedTokens: null, consumedPending: false, estimatedTotalCostUsd: null, estimatedTotalTokens: null, forecastCarriedOver: false };
  const hasConsumed = isQuotaNumber(metrics?.usedCostUsd) || isQuotaNumber(metrics?.usedTokens);
  return {
    usedCostUsd: hasConsumed ? (metrics?.usedCostUsd ?? null) : forecast.cost !== null ? 0 : null,
    usedTokens: hasConsumed ? (metrics?.usedTokens ?? null) : forecast.tokens !== null ? 0 : null,
    consumedPending: !hasConsumed,
    estimatedTotalCostUsd: forecast.cost,
    estimatedTotalTokens: forecast.tokens,
    forecastCarriedOver: forecast.carriedOver,
  };
}

function parseQuotaWindowPair(
  bucketSource: Readonly<Record<string, unknown>>,
  fallbackObservedAtMs: number,
  groupId: string,
  expectedSource: string,
  timeZone: string | null,
  hostLocal: boolean,
  memory: QuotaInstanceMemory,
  now: number,
): readonly ExternalQuotaWindowExtra[] {
  const observedAt = typeof bucketSource.observedAtMs === "number" ? bucketSource.observedAtMs : fallbackObservedAtMs;
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now + QUOTA_FUTURE_SKEW_MS) return [];
  const specs = [
    ["fiveHour", "5h", "5 小时"],
    ["sevenDay", "7d", "7 天"],
  ] as const;
  const parsed = specs.flatMap(([key, short, label]) => {
    const rec = asRecord(bucketSource[key]);
    if (!rec) return [];
    const used = typeof rec.usedPercentage === "number" ? rec.usedPercentage : typeof rec.usedPercent === "number" ? rec.usedPercent : Number.NaN;
    if (!Number.isFinite(used) || used < 0 || used > 100) return [];
    const resetAtMs = parseQuotaResetAtMs(rec.resetsAt !== undefined ? rec.resetsAt : rec.resetAtMs, observedAt);
    return resetAtMs === undefined ? [] : [{ key, short, label, used, remainingPercent: Math.round(100 - used), resetAtMs, rec }];
  });
  if (parsed.length !== 2) return [];
  const historical = bucketSource.historical === true || now - observedAt >= QUOTA_MAX_AGE_MS || parsed.some(w => w.resetAtMs !== null && w.resetAtMs <= now);

  return parsed.map(win => {
    const detailKey = groupId ? `${groupId}:${win.key}` : win.key;
    const metrics = mergeQuotaMetrics(asRecord(win.rec.metrics), memory.details[detailKey], win.key, win.resetAtMs, win.used, expectedSource, now);
    if (metrics) memory.details[detailKey] = metrics;
    else delete memory.details[detailKey];
    const stats = resolveQuotaWindowStats(win.rec, metrics, win.used, expectedSource, detailKey, memory, now);
    return {
      key: win.key,
      short: win.short,
      label: win.label,
      usedPercent: win.used,
      remainingPercent: win.remainingPercent,
      resetAtMs: win.resetAtMs,
      historical,
      ...stats,
      timeZone,
      hostLocal,
    };
  });
}

export function formatQuotaSubscriptionBadge(raw: string | null | undefined, backend: ExternalQuotaSummary["backend"]): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  const stripped = backend === "antigravity" ? trimmed.replace(/^Google\s+AI(?:\s+|$)/iu, "") : trimmed;
  return stripped ? stripped[0]!.toUpperCase() + stripped.slice(1) : "";
}

export function formatQuotaUsd(value: number): string {
  const unit = [
    [999_995_000_000, 1e12, "T"],
    [999_995_000, 1e9, "B"],
    [999_995, 1e6, "M"],
    [999.995, 1e3, "k"],
  ].find(([limit]) => value >= (limit as number));
  return `$${unit ? `${(value / (unit[1] as number)).toFixed(2)}${unit[2] as string}` : value.toFixed(2)}`;
}

export function resolveModelQuotaGroupId(selectedModelId?: string): "gemini" | "thirdParty" {
  return /^(?:claude-|gpt-|o1|o3|o4)/iu.test((selectedModelId ?? "").trim()) ? "thirdParty" : "gemini";
}

/**
 * 按 6072e9be6 基线恢复（assets/harness/features/composer/claude-usage.js:267-310）：
 * 首行详细中文倒计时，次行目标实例重置时间与 IANA 时区，本机环境时区不同时追加第三行；非 IANA 时区（如 PST8PDT）回退空串交由未知时区提示兜底。
 */
export function formatQuotaResetHoverTitle(
  resetAtMs: number | null,
  timeZone: string | null | undefined,
  hostLocal: boolean | undefined,
  nowMs: number,
): string {
  if (!resetAtMs || !Number.isFinite(resetAtMs) || resetAtMs <= nowMs) return "";
  const detailed = formatQuotaResetDetailed(resetAtMs, nowMs);
  if (!detailed) return "";
  let rawEnvTz = "";
  try {
    rawEnvTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    rawEnvTz = "";
  }
  const envTz = sanitizeQuotaTimeZone(rawEnvTz) ?? "";
  const wslTz = sanitizeQuotaTimeZone(timeZone) ?? "";
  if (!wslTz && !(hostLocal && envTz)) return "";
  try {
    const fmt = (tz: string) => formatDateTime(resetAtMs, { includeSeconds: false, timeZone: tz, includeTimeZoneName: true });
    if (!wslTz) {
      const envAt = fmt(envTz);
      return envAt ? `${detailed}\n${envAt}（${envTz}）` : "";
    }
    const wslAt = fmt(wslTz);
    if (!wslAt) return "";
    const wslLine = `${wslAt}（${wslTz}）`;
    const envAt = envTz ? fmt(envTz) : "";
    const envLine = envAt ? `${envAt}（${envTz}）` : "";
    return `${detailed}\n${wslLine}${envLine && envLine !== wslLine ? `\n${envLine}` : ""}`;
  } catch {
    return "";
  }
}

/** 按 v0.1.3 基线还原（UIP-0181～UIP-0186）：解析 Claude / Antigravity 原生额度字段（usedPercentage / resetsAt / subscriptionType / groups / metrics / lastForecast）。 */
export function parseQuotaUsageSnapshot(
  snap: (Pick<QuotaUsageSnapshot, "backend" | "accountScope" | "usage" | "profile" | "refreshing" | "checkedAt"> & { readonly instanceId?: string }) | null,
  memory: QuotaInstanceMemory,
  now = Date.now(),
): ExternalQuotaSummary | null {
  if (!snap?.usage) return null;
  const usage = snap.usage;
  const profile = snap.profile ?? {};
  const source = typeof usage.source === "string" ? usage.source : "";
  if (source !== "claude-native-usage" && source !== "antigravity-native-usage") return null;
  const observedAtMs = typeof usage.observedAtMs === "number" ? usage.observedAtMs : Number.NaN;
  if (!Number.isFinite(observedAtMs) || observedAtMs <= 0 || observedAtMs > now + QUOTA_FUTURE_SKEW_MS) return null;

  const incomingScope = readNonEmptyString(snap.accountScope) ?? null;
  const accountEmail = sanitizeQuotaEmail(profile.accountEmail) ?? sanitizeQuotaEmail(usage.accountEmail) ?? sanitizeQuotaEmail(profile.email);
  // 按 6072e9be6 恢复（LP-0350）：旧位置 assets/harness/features/composer/claude-usage.js:230-240,1175；
  // 若新响应 usage 显式携带 subscriptionType（含 null），以 usage 为准不被旧 profile 遮盖，且缺失时清零 memory.subscriptionType。
  const hasExplicitUsageTier = Object.prototype.hasOwnProperty.call(usage, "subscriptionType");
  const subscriptionType = hasExplicitUsageTier
    ? sanitizeQuotaSubscription(usage.subscriptionType)
    : (sanitizeQuotaSubscription(profile.subscriptionType) ??
      sanitizeQuotaSubscription(usage.subscriptionType) ??
      sanitizeQuotaSubscription(profile.plan) ??
      sanitizeQuotaSubscription(usage.subscriptionLabel));

  if (
    (incomingScope !== null && memory.accountScope !== null && memory.accountScope !== incomingScope) ||
    (memory.accountEmail && accountEmail && accountEmail !== memory.accountEmail)
  ) {
    memory.details = {};
    memory.lastForecasts = {};
    memory.subscriptionType = null;
  } else if (memory.subscriptionType && subscriptionType && memory.subscriptionType.toLowerCase() !== subscriptionType.toLowerCase()) {
    memory.lastForecasts = {};
  }
  if (incomingScope !== null) memory.accountScope = incomingScope;
  if (accountEmail) memory.accountEmail = accountEmail;
  memory.subscriptionType = subscriptionType ?? null;

  const hostLocal = usage.hostLocal === true;
  const timeZone = sanitizeQuotaTimeZone(usage.timeZone);
  const base = {
    instanceId: snap.instanceId,
    accountScope: memory.accountScope,
    accountEmail,
    subscriptionType: subscriptionType ?? null,
    subscriptionLabel: subscriptionType,
    timeZone,
    hostLocal,
    // 按 6072e9be6 恢复（LP-0311）：旧位置 assets/harness/features/composer/claude-usage.js:1170；
    // 必须保留原生响应的原始采集时间 usage.observedAtMs，供历史记录态与保留额度校验，不得改写成检查时间 checkedAt。
    observedAtMs,
    refreshing: snap.refreshing,
  };

  if (source === "antigravity-native-usage") {
    const rawGroups = Array.isArray(usage.groups) ? usage.groups : [];
    const rank = (id: string) => (id === "gemini" ? 0 : id === "thirdParty" ? 1 : 2);
    const groups: ExternalQuotaGroupExtra[] = rawGroups
      .flatMap(item => {
        const rec = asRecord(item);
        const id = readNonEmptyString(rec?.id);
        if (!rec || !id) return [];
        const windows = parseQuotaWindowPair(rec, observedAtMs, id, "antigravity-local-journal", timeZone, hostLocal, memory, now);
        if (windows.length === 0) return [];
        const label = (readNonEmptyString(rec.label) ?? readNonEmptyString(rec.name) ?? id).slice(0, 32);
        const description = typeof rec.description === "string" ? rec.description.slice(0, 240) : "";
        return [{ id, label, description, windows }];
      })
      .sort((a, b) => rank(a.id) - rank(b.id));
    return groups.length > 0 ? { backend: "antigravity", ...base, historical: usage.historical === true, groups } : null;
  }

  const windows = parseQuotaWindowPair(
    usage,
    observedAtMs,
    "",
    hostLocal ? "claude-local-journal" : "claude-wsl-local-journal",
    timeZone,
    hostLocal,
    memory,
    now,
  );
  return windows.length > 0 ? { backend: "claude", ...base, historical: usage.historical === true || windows[0]?.historical === true, windows } : null;
}

// 按 v0.1.3 基线还原（UIP-0107 / permissions.js:permissionModeKnown）：校验各后端合法权限模式。
export function isKnownPermissionMode(backend: ConversationBackend, mode: unknown): mode is string {
  if (typeof mode !== "string" || !mode.trim()) return false;
  if (PERMISSION_MODES_BY_BACKEND[backend].some(opt => opt.value === mode)) return true;
  if (backend === "claude") return mode === "manual" || mode === "configured" || mode === "dontAsk";
  return backend === "antigravity" ? mode === "configured" : mode === "read-only";
}

// 按 v0.1.3 基线还原（UIP-0107 / UIP-0108 / new-chat-settings.js:120-127）：校验 /api/read/newSessionDefaults 响应契约。
export function parseCodexCreationDefaults(raw: unknown, key: string): CodexCreationDefaultsSnapshot | null {
  const rec = asRecord(raw);
  if (
    !rec ||
    rec.ok !== true ||
    typeof rec.model !== "string" ||
    !isKnownPermissionMode("codex", rec.permissionMode) ||
    !Array.isArray(rec.permissionModes) ||
    rec.permissionModes.some(mode => !isKnownPermissionMode("codex", mode)) ||
    (rec.reasoningEffort != null && typeof rec.reasoningEffort !== "string")
  ) {
    return null;
  }
  return {
    key,
    model: rec.model,
    reasoningEffort: typeof rec.reasoningEffort === "string" ? rec.reasoningEffort : "",
    permissionMode: rec.permissionMode,
    permissionModes: rec.permissionModes as string[],
  };
}

// 按 v0.1.3 基线还原（UIP-0107 / UIP-0108 / new-chat-settings.js:76-83）：读取共享设置 settings.newChat[instanceId]。
export function readRememberedNewChatChoice(settings: Readonly<Record<string, unknown>> | null | undefined, instanceId: string): RememberedNewChatChoice {
  const entry = settings && instanceId ? asRecord(asRecord(settings.newChat)?.[instanceId]) : null;
  if (!entry) return {};
  return {
    model: readNonEmptyString(entry.model) ?? undefined,
    reasoningEffort: readNonEmptyString(entry.reasoningEffort) ?? undefined,
    permissionMode: readNonEmptyString(entry.permissionMode) ?? undefined,
  };
}

// 按 6072e9be6 恢复（LP-0179）：旧位置 assets/harness/features/composer/new-chat-settings.js:149-158 & 09-claude-codex-history-models.case.mjs:5286-5304；
// 记忆不能越过目标 CLI 能力；只恢复当前菜单实际开放的 Claude 模式（拒绝 dontAsk/configured 等旧兼容模式），manual/default 视为同一选择。
export function resolveRememberedClaudeNewChatPermissionMode(rememberedMode: string | undefined, catalogModes: readonly string[]): string {
  if (!rememberedMode || !Array.isArray(catalogModes) || catalogModes.length === 0) return "";
  const openModes = catalogModes.filter(mode => mode === "manual" || PERMISSION_MODES_BY_BACKEND.claude.some(opt => opt.value === mode));
  const matched = openModes.find(mode => mode === rememberedMode || sameClaudePermissionMode(mode, rememberedMode));
  return matched || "";
}

// 按 v0.1.3 基线还原（UIP-0107 / new-chat-settings.js:139-161, permissions.js:84-104）
// 并按 6072e9be6 恢复（LP-0236）：旧位置 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:5413；
// 新建权限优先级：有效草稿显式选择 > 共享记忆（均受目录/newSessionDefaults 允许列表约束）> Codex /api/read/newSessionDefaults 或实例默认权限；
// 管理员禁用旧权限后，草稿与记忆均不得继续沿用被禁用权限，须按允许列表降级。
export function resolveNewChatPermissionMode(
  backend: ConversationBackend,
  codexSessionDefaultsEnabled: boolean,
  draftChoice: string | null,
  rememberedMode: string | undefined,
  codexDefaults: CodexCreationDefaultsSnapshot | null,
  catalogModes: readonly string[],
  catalogDefaultMode: string,
): string {
  const validDraftChoice = draftChoice && isKnownPermissionMode(backend, draftChoice) ? draftChoice : null;
  if (backend === "codex") {
    if (!codexSessionDefaultsEnabled) {
      if (validDraftChoice) return validDraftChoice;
      return rememberedMode && isKnownPermissionMode("codex", rememberedMode) ? rememberedMode : "configured";
    }
    const allowedModes = codexDefaults?.permissionModes;
    const isAllowed = (mode: string | null | undefined): mode is string => Boolean(mode && (!Array.isArray(allowedModes) || allowedModes.includes(mode)));
    if (isAllowed(validDraftChoice)) return validDraftChoice;
    if (isAllowed(rememberedMode)) return rememberedMode;
    return codexDefaults?.permissionMode || "";
  }
  if (backend === "antigravity") {
    if (validDraftChoice) return validDraftChoice;
    const opts = PERMISSION_MODES_BY_BACKEND.antigravity;
    // 权限目录尚未返回（catalogDefaultMode 为空）且无显式草稿与记忆时返回 ""（与 Codex / Claude 对齐），
    // 避免极速发送与首字输入预热误将未就绪态当作显式 "default" 覆盖服务端实例默认的无限制配置。
    return opts.find(opt => opt.value === rememberedMode)?.value || opts.find(opt => opt.value === catalogDefaultMode)?.value || "";
  }
  if (validDraftChoice) {
    if (catalogModes.length === 0) return validDraftChoice;
    const matchedDraft = resolveRememberedClaudeNewChatPermissionMode(validDraftChoice, catalogModes);
    if (matchedDraft) return matchedDraft;
  }
  const matched = resolveRememberedClaudeNewChatPermissionMode(rememberedMode, catalogModes);
  return matched || catalogDefaultMode || "";
}

// 按 v0.1.3 基线还原（UIP-0214 / baseline-src permissions.js:103-104）与 AC-R2-07 修正：
// 已有 Claude 会话未显式设置 permissionMode 或值为 "configured" 时，优先回退读取 threadMeta.nativeSettings.permissionMode，
// 再回退实例默认权限；若实例 ~/.claude/settings.json 未显式配置 permissions.defaultMode 导致两者均为空，则回退 "default"
// （下游 normalizeDisplayPermissionMode 自动对齐该实例支持的 "default" 或 "manual" 项，消除按钮退化显示无选中态“权限”）。
export function resolveExistingThreadPermissionMode(params: {
  readonly backend: ConversationBackend;
  readonly overrideMode?: string | null;
  readonly threadPermissionMode?: string | null;
  readonly nativePermissionMode?: string | null;
  readonly catalogDefaultMode?: string | null;
}): string {
  const { backend, overrideMode, threadPermissionMode, nativePermissionMode, catalogDefaultMode } = params;
  const chosen = readNonEmptyString(overrideMode) ?? readNonEmptyString(threadPermissionMode) ?? "";
  if (backend === "codex") return chosen || "configured";
  if (backend === "antigravity") return chosen || readNonEmptyString(catalogDefaultMode) || "default";
  if (!chosen || chosen === "configured") {
    return readNonEmptyString(nativePermissionMode) || readNonEmptyString(catalogDefaultMode) || "default";
  }
  return chosen;
}

export interface ScopedThreadPermissionOverride {
  readonly scope: string;
  readonly threadId: string;
  readonly mode: string;
  readonly baseRevision: number | null;
}

export interface ScopedThreadFastOverride {
  readonly scope: string;
  readonly threadId: string;
  readonly enabled: boolean;
}

// 用户要求（AC-R2-10）：按 authScope 隔离会话级权限与 Fast 乐观覆盖，杜绝切换只读/读写授权重登落回同会话时串读旧授权乐观状态。
export function resolveScopedThreadPermissionOverride(params: {
  readonly authScope: string;
  readonly selectedThreadId: string | null;
  readonly override: ScopedThreadPermissionOverride | null;
  readonly serverPermissionMode: string | null;
  readonly serverPermissionRevision: number | null;
}): string | null {
  const { authScope, selectedThreadId, override, serverPermissionMode, serverPermissionRevision } = params;
  if (!selectedThreadId || !override) return null;
  if (override.scope !== authScope || override.threadId !== selectedThreadId) return null;
  if (override.baseRevision !== null && serverPermissionRevision !== null && serverPermissionRevision > override.baseRevision) {
    return null;
  }
  if (serverPermissionMode === override.mode) return null;
  return override.mode;
}

export function resolveScopedThreadFastOverride(params: {
  readonly authScope: string;
  readonly selectedThreadId: string | null;
  readonly override: ScopedThreadFastOverride | null;
  readonly fallback: boolean | undefined;
}): boolean | undefined {
  const { authScope, selectedThreadId, override, fallback } = params;
  if (selectedThreadId && override && override.scope === authScope && override.threadId === selectedThreadId) {
    return override.enabled;
  }
  return fallback;
}

// 按 6072e9be6 恢复（LP-0500）：旧位置 assets/harness/features/composer/model-choice.js:63-82
export function buildRemoteFastKey(input: {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly backend: ConversationBackend;
  readonly authScope: string;
  readonly instanceId: string;
  readonly draftKey: string;
  readonly modelId: string;
  readonly selectionVersion: number;
  readonly nativeConnectionVersion: number;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
}): string {
  // 用户要求 Codex 仅使用服务模式；Fast 必须由当前服务明确声明能力，并按会话保存。（LP-0500 按 6072e9be6 恢复）
  if (
    input.capabilities.fastMode !== true ||
    input.capabilities.serviceFastMode !== true ||
    input.backend !== "codex" ||
    !input.modelId ||
    (!input.creating && !input.selectedThreadId)
  ) {
    return "";
  }
  return JSON.stringify([input.authScope, input.instanceId, input.draftKey, input.modelId, input.selectionVersion, input.nativeConnectionVersion]);
}

// 按 v0.1.3 基线还原（UIP-0109 / session-send-controller.js:992-1088, composer-rules.js:104-129）与 6072e9be6 恢复（LP-0538 / LP-0060）：
// 复用 evaluateFastModePolicy 与 isFastModelSupported：非 GPT 隐藏；校验 fastOwner 与目录时效；
// 消息编辑与队列草稿态不禁用 Fast，实际提交（busySending）、回执待确认（hasPendingReceipt）、目录未就绪、离线或只读时锁定。
export function resolveComposerFastModeView(input: {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly backend: ConversationBackend;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedModelId: string;
  readonly modelCatalog: ComposerModelCatalogMeta | null | undefined;
  readonly fastOwner?: string;
  readonly preference: boolean | undefined;
  readonly writing: boolean;
  readonly connected: boolean;
  readonly readOnly: boolean;
  readonly busySending?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
}): { readonly state: PromptComposerFastModeState | null; readonly supported: boolean; readonly canDisable: boolean } {
  const serviceFastMode = input.capabilities.serviceFastMode === true;
  if (
    input.capabilities.fastMode !== true ||
    !serviceFastMode ||
    input.backend !== "codex" ||
    (!input.creating && !input.selectedThreadId) ||
    !input.selectedModelId
  ) {
    return { state: null, supported: false, canDisable: false };
  }
  // 用户要求选择不支持 Fast 的模型时隐藏按钮；沿用实际请求模型及目录能力判断，切回支持模型后恢复原偏好。（LP-0538 按 6072e9be6 恢复）
  const modelSupported = isFastModelSupported(input.selectedModelId, {
    fastModelAliases: input.modelCatalog?.fastModelAliases ?? null,
    modelsList: input.modelCatalog?.models ?? [],
  });
  if (!modelSupported) return { state: null, supported: false, canDisable: false };
  const ownerMatches = !input.fastOwner || !input.modelCatalog?.fastModeOwner || input.modelCatalog.fastModeOwner === input.fastOwner;
  const directoryReady = Boolean(
    input.modelCatalog?.ready && ownerMatches && catalogWithinMaxAge({ loadedAt: input.modelCatalog.loadedAt }, catalogFallbackMs),
  );
  const rawAvail = directoryReady ? asRecord(input.modelCatalog?.fastModeAvailability) : null;
  const availValue = rawAvail && (typeof rawAvail.available === "boolean" || rawAvail.available === null) ? rawAvail.available : undefined;
  const availability = availValue !== undefined ? { available: availValue, reason: typeof rawAvail?.reason === "string" ? rawAvail.reason : "" } : null;
  const policy = evaluateFastModePolicy({
    modelSupported,
    directoryReady,
    availability,
    preference: input.preference,
    serviceFastMode,
    modelLoadError: input.modelCatalog?.error ?? "",
  });
  const loadingNow =
    !input.writing &&
    (!directoryReady || (policy.modelSupported && (availability?.available === null || (availability?.available === true && !policy.preferenceKnown))));
  const busy = input.writing || loadingNow;
  const pressed = policy.enabled === true;
  const disabled =
    (!policy.supported && !policy.canDisable) || busy || input.busySending === true || input.hasPendingReceipt === true || !input.connected || input.readOnly;
  const label = pressed || policy.canDisable ? "关闭本会话 Fast" : "开启本会话 Fast";
  const reason = input.writing
    ? "正在保存 Fast 设置…"
    : policy.supported
      ? pressed
        ? "本会话 Fast 已开启，点击关闭"
        : "本会话 Fast 已关闭，点击开启"
      : policy.canDisable
        ? `${policy.reason ? `${policy.reason}；` : ""}点击关闭本会话 Fast`
        : policy.reason || label;
  return {
    // 按 6072e9be6 修复（LP-0207）：区分目录加载中（loading）与实际写入保存中（saving），防止冷启动目录加载态锁死新建发送按钮。
    state: { visible: true, enabled: pressed, loading: busy, saving: input.writing, disabled, reason },
    supported: policy.supported === true,
    canDisable: policy.canDisable === true,
  };
}

function readStringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return items.length > 0 ? items : null;
}

function sameClaudePermissionMode(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  return (a === "default" || a === "manual") && (b === "default" || b === "manual");
}

export interface WorkspaceBranchGitInfo {
  readonly branch?: string | null;
  readonly detachedHead?: string | null;
  readonly unavailable?: boolean;
}

export interface NewChatBranchBadgeState {
  readonly label: string | null;
  readonly title: string | null;
  readonly git: WorkspaceBranchGitInfo | null;
}

export interface NewChatBranchContext {
  readonly authenticated: boolean;
  readonly creating: boolean;
  readonly projectId: string | null;
  readonly authScope: string;
  readonly nativeConnectionVersion: number | null;
  readonly selectionToken: string | number;
}

export interface NewChatBranchControllerDeps {
  readonly getContext: () => NewChatBranchContext;
  readonly requestWorkspaceContext: (payload: { readonly projectId: string }, signal: AbortSignal) => Promise<Record<string, unknown> | null | undefined>;
  readonly onChange: (state: NewChatBranchBadgeState) => void;
  readonly now?: () => number;
}

const NEW_CHAT_BRANCH_CACHE_TTL_MS = 15_000;

// 按 6072e9be6 恢复（LP-0501）：旧位置 assets/harness/ui/workspace-branch.js:11-26
export function formatWorkspaceBranchLabel(git: WorkspaceBranchGitInfo | null | undefined): string {
  if (!git || typeof git !== "object") return "";
  if (git.unavailable === true) return "分支不可用";
  if (typeof git.branch === "string" && git.branch.length > 0 && git.branch.length <= 16384 && !/[\u0000-\u001f\u007f]/u.test(git.branch)) {
    return git.branch;
  }
  if (typeof git.detachedHead === "string" && /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu.test(git.detachedHead)) {
    return `分离 HEAD · ${git.detachedHead.slice(0, 8)}`;
  }
  return git.branch === null && git.detachedHead === null ? "无 Git 分支" : "分支不可用";
}

export function formatNewChatBranchBadge(git: WorkspaceBranchGitInfo | null | undefined, placeholder = ""): NewChatBranchBadgeState {
  const label = formatWorkspaceBranchLabel(git) || placeholder || "";
  if (!label) return { label: null, title: null, git: git ?? null };
  const title = git?.branch === label ? `当前分支：${label}` : label;
  return { label, title, git: git ?? null };
}

// 按 6072e9be6 恢复（LP-0501）：旧位置 assets/harness/features/composer/new-chat-settings.js:27-71
export function createNewChatBranchController(deps: NewChatBranchControllerDeps) {
  const now = deps.now ?? (() => Date.now());
  let activeRead: { readonly key: string; readonly controller: AbortController; promise: Promise<void> } | null = null;
  let snapshot: { readonly key: string; readonly git: WorkspaceBranchGitInfo; readonly loadedAt: number } | null = null;

  const keyFor = (ctx: NewChatBranchContext): string =>
    // 用户要求新建页展示所选项目的当前分支；按授权、运行方式和本次选择隔离，晚到响应不能串到另一项目。（LP-0501 按 6072e9be6 恢复）
    JSON.stringify([ctx.authScope, ctx.nativeConnectionVersion ?? null, ctx.projectId, ctx.selectionToken]);

  const reset = () => {
    activeRead?.controller.abort();
    activeRead = null;
    snapshot = null;
  };

  return {
    refresh(): Promise<void> | undefined {
      const ctx = deps.getContext();
      if (!ctx.creating || !ctx.authenticated || !ctx.projectId) {
        reset();
        // 用户要求“不在项目中工作”不显示分支标签；同时清空旧项目文字，避免切换时短暂残留。（LP-0501 按 6072e9be6 恢复）
        deps.onChange({ label: null, title: null, git: null });
        return undefined;
      }
      const key = keyFor(ctx);
      if (activeRead?.key === key) return activeRead.promise;
      // 与现有 15 秒连接/侧栏轮询同步刷新，不因输入、展开菜单或重复渲染而频繁启动 Git。
      if (snapshot?.key === key && now() - snapshot.loadedAt < NEW_CHAT_BRANCH_CACHE_TTL_MS) {
        deps.onChange(formatNewChatBranchBadge(snapshot.git));
        return undefined;
      }
      activeRead?.controller.abort();
      const controller = new AbortController();
      const record: { readonly key: string; readonly controller: AbortController; promise: Promise<void> } = {
        key,
        controller,
        promise: Promise.resolve(),
      };
      activeRead = record;
      deps.onChange(formatNewChatBranchBadge(snapshot?.key === key ? snapshot.git : null, "读取分支…"));
      const isCurrent = () => {
        const live = deps.getContext();
        return (
          activeRead === record && !record.controller.signal.aborted && live.creating && live.authenticated && Boolean(live.projectId) && keyFor(live) === key
        );
      };
      record.promise = deps
        .requestWorkspaceContext({ projectId: ctx.projectId }, record.controller.signal)
        .then(result => {
          if (!isCurrent()) return;
          const git: WorkspaceBranchGitInfo =
            result?.ok === true && result.git && typeof result.git === "object" ? (result.git as WorkspaceBranchGitInfo) : { unavailable: true };
          snapshot = { key, git, loadedAt: now() };
          deps.onChange(formatNewChatBranchBadge(git));
        })
        .catch(error => {
          const errName = (error as { readonly name?: string } | null)?.name;
          if (!isCurrent() || errName === "AbortError") return;
          const git: WorkspaceBranchGitInfo = { unavailable: true };
          snapshot = { key, git, loadedAt: now() };
          deps.onChange(formatNewChatBranchBadge(git));
        })
        .finally(() => {
          if (activeRead === record) activeRead = null;
        });
      return record.promise;
    },
    reset,
    dispose: reset,
  };
}

// 按 6072e9be6 恢复（LP-0172）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:5096-5155 & features/composer/new-chat.js:68；
// 新建页重开或切换项目时均递增 selectionToken，使切回曾失败的项目立即重新读取而不沿用旧错误快照。
export function shouldBumpNewChatBranchSelectionToken(params: {
  readonly prevCreating: boolean;
  readonly nextCreating: boolean;
  readonly prevProjectId: string | null;
  readonly nextProjectId: string | null;
}): boolean {
  if (!params.nextCreating) return false;
  return !params.prevCreating || params.prevProjectId !== params.nextProjectId;
}

// 按 6072e9be6 恢复（LP-0172）：旧位置 assets/harness/features/sidebar/list.js:2064 & features/composer/new-chat-settings.js:39；
// 新建页停留期间按 15 秒周期随现有轮询刷新当前项目 Git 分支，未选项目或离开新建页立即清理定时器。
export function createNewChatBranchPoller(deps: {
  readonly intervalMs?: number;
  readonly onTick: () => void;
  readonly setIntervalFn?: (fn: () => void, ms: number) => unknown;
  readonly clearIntervalFn?: (id: unknown) => void;
}) {
  const intervalMs = deps.intervalMs ?? NEW_CHAT_BRANCH_CACHE_TTL_MS;
  const setTimer = deps.setIntervalFn ?? ((fn: () => void, ms: number) => globalThis.setInterval(fn, ms));
  const clearTimer = deps.clearIntervalFn ?? ((id: unknown) => globalThis.clearInterval(id as ReturnType<typeof setInterval>));
  let timerId: unknown = null;

  const stop = () => {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
  };

  return {
    sync(active: boolean) {
      if (!active) {
        stop();
        return;
      }
      if (timerId === null) {
        timerId = setTimer(() => deps.onTick(), intervalMs);
      }
    },
    dispose: stop,
  };
}

export function formatAuxCompactDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatAuxResetTime(resetAtMs: number | null): string {
  if (!resetAtMs || !Number.isFinite(resetAtMs)) return "—";
  const diffMin = Math.max(0, Math.round((resetAtMs - Date.now()) / 60_000));
  if (diffMin < 60) return `${diffMin} 分钟后重置`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分后重置` : `${hours} 小时后重置`;
}

export const PROMPT_OPT_SKELETON_LABEL_WIDTHS = ["52px", "34px", "52px", "52px"] as const;
export const PROMPT_OPT_SKELETON_LINE_WIDTHS = ["88%", "76%", "62%", "70%"] as const;
export const PROMPT_OPT_STYLE_OPTIONS = PROMPT_OPTIMIZATION_STYLES.map(s => ({ value: s.value, label: s.label }));

export function resolveScheduledMessageStatusLabel(status: string | undefined): string {
  return status === "running" ? "发送中" : status === "error" ? "发送失败" : status === "unknown" ? "结果待确认" : "";
}

export function resolveGoalStatusText(status: string | undefined): string {
  return status === "running" ? "目标推进中" : status === "paused" ? "目标已暂停" : status === "completed" ? "目标已完成" : "目标已取消";
}

export function buildGoalActionSpecs(
  status: string,
  handlers: { readonly onPause?: () => void; readonly onResume?: () => void; readonly onEdit?: () => void; readonly onCancel?: () => void },
): Array<{ readonly key: string; readonly label: string; readonly onClick: () => void }> {
  const active = status === "running" || status === "paused";
  const list: Array<{ readonly key: string; readonly label: string; readonly onClick: () => void }> = [];
  if (status === "running" && handlers.onPause) list.push({ key: "pause", label: "暂停", onClick: handlers.onPause });
  if (status === "paused" && handlers.onResume) list.push({ key: "resume", label: "继续", onClick: handlers.onResume });
  if (active && handlers.onEdit) list.push({ key: "edit", label: "编辑目标", onClick: handlers.onEdit });
  if (active && handlers.onCancel) list.push({ key: "cancel", label: "结束", onClick: handlers.onCancel });
  return list;
}

// 按 6072e9be6 恢复（LP-0537）：旧位置 assets/harness/features/composer/session-send-controller.js:743,757,774,793
export function formatPromptOptimizationAppliedNotice(mode: "foreground" | "draft-background" | "queued-background", totalTokens?: number | null): string {
  const tokenSuffix =
    typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens > 0 ? `。当前使用 ${formatTokenCount(totalTokens)} Token` : "";
  if (mode === "foreground") return `提示词已优化，再次点击可恢复原文${tokenSuffix}`;
  if (mode === "queued-background") return `原会话排队消息提示词已优化，切回后可查看或恢复原文${tokenSuffix}`;
  return `原会话提示词已优化，切回后可查看或恢复原文${tokenSuffix}`;
}

// 按 6072e9be6 恢复（LP-0538）：旧位置 assets/harness/features/composer/session-send-controller.js:1107-1109
export function shouldPreventOptimizeButtonPointerDown(
  event: { readonly isPrimary?: boolean; readonly button?: number },
  activeElement: Element | null | undefined,
): boolean {
  if (event.isPrimary !== true || event.button !== 0 || !activeElement) return false;
  const el = activeElement as HTMLElement;
  return Boolean(el.classList?.contains?.("prompt-editor") || el.closest?.(".prompt-editor"));
}

// 按 6072e9be6 恢复（LP-0537）：旧位置 assets/harness/features/composer/session-send-controller.js:845-904
export function resolvePromptOptimizeButtonMeta(state: PromptOptimizationStateWithConfig, hasUndo: boolean, opts?: { readonly isNarrowViewport?: boolean }) {
  const supported = state.supported !== false;
  const isLoading = supported && state.status === "loading";
  const canUndo = supported && state.status === "applied" && state.canUndo !== false && hasUndo;
  const label = isLoading ? "取消提示词优化" : canUndo ? "恢复原提示词" : "优化提示词";
  const isNarrow =
    typeof opts?.isNarrowViewport === "boolean"
      ? opts.isNarrowViewport
      : typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(max-width: 760px)").matches;
  const showRightClickHint = supported && state.settingsSupported === true && state.isAndroidContainer !== true && !isNarrow;
  return {
    isLoading,
    canUndo,
    disabled: !supported,
    buttonState: isLoading ? "loading" : canUndo ? "optimized" : "idle",
    ariaLabel: label,
    title: supported ? `${label}${showRightClickHint ? "（右键设置）" : ""}` : "当前远程服务尚不支持提示词优化",
  } as const;
}

export type PromptOptimizationDialogBodyState = PromptOptimizationDialogViewState & {
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly retryLoad?: () => void;
  readonly selectInstance?: (val: string) => void;
  readonly selectModel?: (val: string) => void;
  readonly selectEffort?: (val: string) => void;
  readonly selectStyle?: (val: string) => void;
  readonly setIncludeContext?: (checked: boolean) => void;
  readonly setPromptText?: (text: string) => void;
  readonly resetDefaultPrompt?: () => void;
};

// 按 6072e9be6 恢复（LP-0512）：旧位置 assets/harness/features/composer/prompt-optimization.js:798；
// 点击「恢复默认」写回默认系统提示词后将焦点回焦至系统提示词 textarea。
export function focusPromptOptimizationTextarea(textarea: { readonly focus?: () => void } | null | undefined): boolean {
  if (!textarea || typeof textarea.focus !== "function") return false;
  textarea.focus();
  return true;
}

// 按 6072e9be6 恢复（LP-0513）：旧位置 assets/harness/features/composer/prompt-optimization.js:845；
// 提示词优化设置首读或重试完成后聚焦模型控件，若模型控件不可用则回退聚焦会话实例控件。
export function focusInitialPromptOptimizationControl(doc?: Pick<Document, "getElementById"> | null): string | null {
  const targetDoc = doc === undefined ? (typeof document !== "undefined" ? document : null) : doc;
  if (!targetDoc || typeof targetDoc.getElementById !== "function") return null;
  const modelEl = targetDoc.getElementById("prompt-optimization-model") as { readonly disabled?: boolean; readonly focus?: () => void } | null;
  const instanceEl = targetDoc.getElementById("prompt-optimization-instance") as { readonly disabled?: boolean; readonly focus?: () => void } | null;
  const target = modelEl && !modelEl.disabled ? modelEl : instanceEl;
  const targetId = target === modelEl ? "prompt-optimization-model" : target === instanceEl ? "prompt-optimization-instance" : null;
  if (!target || !targetId || typeof target.focus !== "function") return null;
  target.focus();
  return targetId;
}

// 按 6072e9be6 恢复（LP-0544）：旧位置 assets/harness/features/composer/session-send-controller.js:1081-1084；
// 原会话已切至后台或页面不可见时，优化失败提示统一附带「原会话提示词优化失败：」前缀。
export function formatPromptOptimizationFailureNotice(message: string | undefined, opts: { readonly isForeground: boolean }): string {
  const base = (message ?? "").trim() || "提示词优化失败，原输入未改动";
  if (opts.isForeground || base.startsWith("原会话提示词优化失败：")) return base;
  return `原会话提示词优化失败：${base}`;
}

export function useScheduledSendDialogState(params: {
  readonly open: boolean;
  readonly initialAtMs: number | null;
  readonly onConfirm: (scheduledAtMs: number) => void;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { open, initialAtMs, onConfirm, onOpenChange } = params;
  const [selectedMs, setSelectedMs] = useState<number | null>(() => initialAtMs ?? minScheduledAtMs());
  const [errorMsg, setErrorMsg] = useState("");
  const presets = useMemo(() => buildSchedulePresets(), []);
  useEffect(() => {
    if (open) {
      setSelectedMs(initialAtMs ?? minScheduledAtMs());
      setErrorMsg("");
    }
  }, [initialAtMs, open]);
  const handleConfirm = () => {
    const check = validateScheduledAtMs(selectedMs);
    if (!check.valid || selectedMs === null) {
      setErrorMsg(check.reason);
      return;
    }
    setErrorMsg("");
    onConfirm(selectedMs);
    onOpenChange(false);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) setErrorMsg("");
    onOpenChange(nextOpen);
  };
  const handleSelectMs = (nextMs: number | null) => {
    setSelectedMs(nextMs);
    if (errorMsg) setErrorMsg("");
  };
  return { selectedMs, errorMsg, presets, handleConfirm, handleOpenChange, handleSelectMs };
}

export function resolveQuotaIndicatorView(quota: InstanceQuotaSummary | null | undefined, selectedGroupId: string) {
  if (!quota) return null;
  const sortedGroups = sortAntigravityQuotaGroups(quota.groups);
  const activeGroup = sortedGroups.find(g => g.id === selectedGroupId) ?? sortedGroups[0] ?? null;
  const windows = activeGroup ? activeGroup.windows : (quota.windows ?? []);
  if (windows.length === 0 && !quota.accountEmail && !quota.subscriptionLabel) return null;
  const compactLabel = windows.map(w => `${w.short} ${w.remainingPercent}%`).join(" ");
  const backendLabel = quota.backend === "antigravity" ? "Antigravity" : "Claude";
  return {
    sortedGroups,
    activeGroup,
    windows,
    compactLabel: compactLabel || "额度",
    ariaLabel: `查看 ${backendLabel} 5h/7d 额度详情`,
    headerTitle: quota.accountEmail || `${backendLabel} 额度`,
  };
}

export function buildPromptOptimizationTailFields(
  dialog: PromptOptimizationDialogBodyState,
  effortOptions?: readonly { readonly value: string; readonly label: string }[],
  effortValue?: string,
) {
  const resolvedEffortOptions = effortOptions ?? dialog.effortSelection.options;
  const resolvedEffortValue = effortValue ?? dialog.effortSelection.value;
  const effortSelectItems =
    resolvedEffortOptions.length > 0
      ? resolvedEffortOptions.map(opt => ({ value: opt.value, label: opt.label }))
      : [{ value: resolvedEffortValue || "", label: "默认" }];
  return [
    {
      id: "prompt-optimization-effort",
      label: REASONING_EFFORT_FIELD_LABEL,
      ariaLabel: `优化${REASONING_EFFORT_FIELD_LABEL}`,
      value: resolvedEffortValue,
      disabled: dialog.modelControlsDisabled || resolvedEffortOptions.length === 0,
      options: effortSelectItems,
      onChange: dialog.selectEffort,
    },
    {
      id: "prompt-optimization-style",
      label: "优化风格",
      ariaLabel: "优化风格",
      value: dialog.draft.style,
      disabled: dialog.controlsDisabled,
      options: PROMPT_OPT_STYLE_OPTIONS,
      onChange: dialog.selectStyle,
    },
  ] as const;
}

export interface PromptOptimizationModelCatalogResult {
  readonly models: readonly ComposerModelCapability[];
  readonly defaultModel?: string;
  readonly allowUltra?: boolean;
}

export interface PromptOptimizationSharedSettingsAdapter {
  readonly getSnapshot: () => {
    readonly ready: boolean;
    readonly error?: string;
    readonly revision: number;
    readonly epoch: string;
    readonly settings: Readonly<Record<string, unknown>>;
  };
  readonly subscribe: (listener: (change?: unknown) => void) => () => void;
  readonly refreshSharedSettings: (force?: boolean) => Promise<unknown>;
  readonly saveSharedSettings: (
    patch: Record<string, unknown>,
    options?: { readonly base?: Record<string, unknown>; readonly expectedRevision?: number },
  ) => Promise<unknown>;
}

export interface PromptOptimizationStateWithConfig extends PromptOptimizationState {
  readonly supported?: boolean;
  readonly settings?: PromptOptimizationSettingsWithTemplates;
  readonly defaultPrompts?: PromptOptimizationPromptTemplates;
  readonly settingsSupported?: boolean;
  readonly readOnly?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly openRequest?: { readonly seq: number; readonly initialStatus: string } | null;
  readonly onShowNotice?: (message: string, isError?: boolean) => void;
  readonly sharedSettings?: PromptOptimizationSharedSettingsAdapter;
  readonly fetchDefaults?: () => Promise<unknown>;
  readonly onEnsureLoaded?: () => void | Promise<void>;
  readonly readCachedModelsForInstance?: (instanceId: string, backend: "codex" | "claude") => Promise<PromptOptimizationModelCatalogResult | null>;
  readonly loadModelsForInstance?: (instanceId: string, backend: "codex" | "claude") => Promise<PromptOptimizationModelCatalogResult>;
}

const CLAUDE_PROMPT_OPT_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const CODEX_FALLBACK_OPTIMIZATION_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh"];
const STANDARD_REASONING_EFFORT_ORDER: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function canonicalizePromptOptimizationEffort(raw: unknown): string {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!text) return "";
  if (text === "extra_high" || text === "extra-high" || text === "very_high") return "xhigh";
  return text;
}

function sortAndBuildEffortOptions(values: readonly string[], allowUltra: boolean): ReasoningEffortOption[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of values) {
    const val = canonicalizePromptOptimizationEffort(raw);
    if (!val || (!allowUltra && val === "ultra") || seen.has(val)) continue;
    seen.add(val);
    normalized.push(val);
  }
  normalized.sort((a, b) => {
    const ia = STANDARD_REASONING_EFFORT_ORDER.indexOf(a);
    const ib = STANDARD_REASONING_EFFORT_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
  return normalized.map(value => ({ value, label: formatReasoningEffortLabel(value) }));
}

function extractRawCatalogEfforts(selectedModelCap: ComposerModelCapability | null): string[] {
  const rawList = selectedModelCap?.supportedReasoningEfforts;
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const out: string[] = [];
  for (const entry of rawList) {
    if (typeof entry === "string") {
      out.push(entry);
    } else if (entry && typeof entry === "object") {
      const rec = entry as unknown as Record<string, unknown>;
      const val = typeof rec.reasoningEffort === "string" ? rec.reasoningEffort : typeof rec.value === "string" ? rec.value : "";
      if (val) out.push(val);
    }
  }
  return out;
}

// 按 v0.1.3 基线还原（UIP-0218 / baseline-src prompt-optimization.js:83-103）：
// 合并已保存共享配置与三套风格默认系统提示词，确保弹窗打开时完整回显模型、思考深度、上下文开关与系统提示词。
export function resolvePromptOptimizationDraft(
  state: PromptOptimizationStateWithConfig,
  fallbackInstanceId: string,
  defaultSystemPrompt: string,
): PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates } {
  const saved = state.settings;
  const styleRaw = saved?.style;
  const style: PromptOptimizationStyle = styleRaw === "structured" || styleRaw === "coding" ? styleRaw : "concise";
  const defPrompts = state.defaultPrompts;
  const savedPrompts = saved?.prompts;
  const resolvePrompt = (key: PromptOptimizationStyle): string =>
    savedPrompts?.[key] || (style === key ? saved?.systemPrompt : "") || defPrompts?.[key] || (style === key ? defaultSystemPrompt : "") || "";
  const prompts: PromptOptimizationPromptTemplates = {
    concise: resolvePrompt("concise"),
    structured: resolvePrompt("structured"),
    coding: resolvePrompt("coding"),
  };
  return {
    instanceId: saved?.instanceId || fallbackInstanceId,
    model: saved?.model ?? "",
    reasoningEffort: saved?.reasoningEffort || "medium",
    style,
    includeRecentContext: Boolean(saved?.includeRecentContext),
    prompts,
    systemPrompt: prompts[style],
  };
}

// 按 6072e9be6 恢复（LP-0244 / LP-0511）：旧位置 assets/harness/features/composer/prompt-optimization.js:360-466；
// 支持实例不可用（暂无可用模型）、无缓存加载中（正在读取模型…）、无缓存失败回退以及保留已保存/隐藏/目录外模型选项。
export function resolvePromptOptimizationModelSelection(
  activeModels: readonly ComposerModelCapability[],
  savedModel: string,
  catalogDefaultModel?: string,
  opts?: {
    readonly loadingModels?: boolean;
    readonly instanceUnavailable?: boolean;
    readonly loadFailed?: boolean;
  },
): {
  readonly value: string;
  readonly options: Array<{ readonly value: string; readonly label: string; readonly description?: string; readonly disabled?: boolean }>;
} {
  if (opts?.instanceUnavailable) {
    return { value: "", options: [{ value: "", label: "暂无可用模型", disabled: true }] };
  }
  if (opts?.loadingModels) {
    return { value: "", options: [{ value: "", label: "正在读取模型…" }] };
  }
  if (opts?.loadFailed && activeModels.length === 0) {
    const fallbackVal = savedModel.trim();
    return {
      value: fallbackVal,
      options: fallbackVal ? [{ value: fallbackVal, label: fallbackVal }] : [{ value: "", label: "选择模型或输入名称" }],
    };
  }
  const matched = activeModels.find(m => m.id === savedModel || m.model === savedModel) ?? null;
  const visibleModels = activeModels.filter(m => m.hidden !== true);
  const catalogDefault = catalogDefaultModel ? visibleModels.find(m => m.id === catalogDefaultModel || m.model === catalogDefaultModel) : null;
  const value = savedModel ? (matched?.id ?? savedModel) : (catalogDefault?.id ?? visibleModels[0]?.id ?? "");
  const options: Array<{ readonly value: string; readonly label: string; readonly description?: string; readonly disabled?: boolean }> = visibleModels.map(
    m => ({
      value: m.id,
      label: m.displayName || m.id,
      description: m.displayName && m.displayName !== m.id ? m.id : undefined,
    }),
  );
  if (value && !options.some(opt => opt.value === value)) {
    const hiddenMatch = activeModels.find(m => m.id === value || m.model === value);
    options.unshift({
      value,
      label: hiddenMatch?.hidden === true ? `${hiddenMatch.displayName || value}（已隐藏，保留当前配置）` : value,
    });
  }
  if (options.length === 0) options.push({ value: "", label: "选择模型或输入名称" });
  return { value, options };
}

// 用户要求 Codex 优化沿用模型目录返回的思考深度并遵循实例 Ultra 开关防御；Claude 仍受 Claude 支持集合约束。（LP-0249 按 6072e9be6 恢复）
// 当用户手填目录外模型或目录读取失败/未命中时，回退 Codex 4 档（low/medium/high/xhigh）或 Claude 5 档，并按标准顺序保留已保存的非空思考深度而不静默改写为 medium。
export function resolvePromptOptimizationEffortSelection(params: {
  readonly effortOptions: readonly ReasoningEffortOption[];
  readonly selectedModelCap: ComposerModelCapability | null;
  readonly backend: "codex" | "claude";
  readonly allowUltra: boolean;
  readonly savedEffort: string;
}): { readonly value: string; readonly options: readonly ReasoningEffortOption[] } {
  const { effortOptions, selectedModelCap, backend, allowUltra, savedEffort } = params;
  const rawCatalogValues = selectedModelCap ? extractRawCatalogEfforts(selectedModelCap) : [];
  const catalogSource = rawCatalogValues.length > 0 ? rawCatalogValues : selectedModelCap ? effortOptions.map(opt => opt.value) : [];
  const fromCatalog = sortAndBuildEffortOptions(catalogSource, allowUltra).filter(opt => backend !== "claude" || CLAUDE_PROMPT_OPT_EFFORTS.includes(opt.value));
  const fallback = backend === "claude" ? CLAUDE_PROMPT_OPT_EFFORTS : CODEX_FALLBACK_OPTIMIZATION_EFFORTS;
  let options = fromCatalog.length > 0 ? fromCatalog : sortAndBuildEffortOptions(fallback, allowUltra);
  const normalizedSaved = canonicalizePromptOptimizationEffort(savedEffort);
  const canPreserveSaved =
    Boolean(normalizedSaved) &&
    (!selectedModelCap || fromCatalog.length === 0) &&
    (allowUltra || normalizedSaved !== "ultra") &&
    (backend !== "claude" || CLAUDE_PROMPT_OPT_EFFORTS.includes(normalizedSaved));
  if (canPreserveSaved && !options.some(opt => opt.value === normalizedSaved)) {
    options = sortAndBuildEffortOptions([...options.map(opt => opt.value), normalizedSaved], allowUltra);
  }
  const value =
    normalizedSaved && options.some(opt => opt.value === normalizedSaved)
      ? normalizedSaved
      : options.some(opt => opt.value === "medium")
        ? "medium"
        : (options[0]?.value ?? "medium");
  return { value, options };
}

export interface PromptOptimizationDialogInstanceLike {
  readonly id: string;
  readonly backend: ConversationBackend;
  readonly label: string;
  readonly ready?: boolean;
  readonly disabled?: boolean;
  readonly error?: string;
  readonly connectionMode?: string;
}

export interface PromptOptimizationDialogViewState {
  readonly open: boolean;
  readonly phase: "idle" | "loading" | "error" | "ready";
  readonly loadError: string;
  readonly saving: boolean;
  readonly reloading: boolean;
  readonly loadingModels: boolean;
  readonly needsReload: boolean;
  readonly reloadConfirmOpen: boolean;
  readonly statusText: string;
  readonly statusIsError: boolean;
  readonly readOnly: boolean;
  readonly userEdited: boolean;
  readonly draft: PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates };
  readonly selectedInstanceBackend: "codex" | "claude";
  readonly selectedInstanceEligible: boolean;
  readonly allowUltra: boolean;
  readonly selectedModelCap: ComposerModelCapability | null;
  readonly modelSelection: {
    readonly value: string;
    readonly options: Array<{ readonly value: string; readonly label: string; readonly description?: string; readonly disabled?: boolean }>;
  };
  readonly effortSelection: { readonly value: string; readonly options: readonly ReasoningEffortOption[] };
  readonly instanceOptionSpecs: Array<{
    readonly value: string;
    readonly label: string;
    readonly iconBackend?: ConversationBackend;
    readonly disabled?: boolean;
  }>;
  readonly activeSystemPrompt: string;
  readonly promptHeadingText: string;
  readonly controlsDisabled: boolean;
  readonly modelControlsDisabled: boolean;
  readonly canSave: boolean;
  readonly canResetDefault: boolean;
}

export interface PromptOptimizationDialogEngineDeps {
  readonly sharedSettings: PromptOptimizationSharedSettingsAdapter;
  readonly getInstances: () => readonly PromptOptimizationDialogInstanceLike[];
  readonly getReadOnly: () => boolean;
  readonly getSettingsSupported: () => boolean;
  readonly getIsAndroidContainer: () => boolean;
  readonly getDefaultSystemPrompt?: () => string;
  readonly fetchDefaults: () => Promise<unknown>;
  readonly readCachedModels: (instanceId: string, backend: "codex" | "claude") => Promise<PromptOptimizationModelCatalogResult | null>;
  readonly fetchModelsFromServer: (instanceId: string, backend: "codex" | "claude") => Promise<PromptOptimizationModelCatalogResult>;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onSaved?: () => void;
  readonly onChange?: (state: PromptOptimizationDialogViewState) => void;
}

// 按 6072e9be6 恢复（LP-0244 / LP-0248 / LP-0508 / LP-0509 / LP-0511）：
interface PromptOptDialogCtx {
  open: boolean;
  phase: "idle" | "loading" | "error" | "ready";
  loadError: string;
  saving: boolean;
  reloading: boolean;
  loadingModels: boolean;
  needsReload: boolean;
  reloadConfirmOpen: boolean;
  statusText: string;
  statusIsError: boolean;
  readOnly: boolean;
  userEdited: boolean;
  loadEpoch: number;
  modelEpoch: number;
  defaults: PromptOptimizationDefaultsSnapshot | null;
  base: Record<string, unknown> | null;
  baseRevision: number;
  baseEpoch: string;
  activeModels: readonly ComposerModelCapability[];
  catalogDefaultModel: string;
  allowUltra: boolean;
  modelLoadFailed: boolean;
  unsubscribeShared: (() => void) | null;
  draft: PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates };
}

function setPromptOptDialogStatus(ctx: PromptOptDialogCtx, text: string, isError = false): void {
  ctx.statusText = text;
  ctx.statusIsError = Boolean(isError && text);
}

function resolvePromptOptSelectedBackend(ctx: PromptOptDialogCtx, deps: PromptOptimizationDialogEngineDeps): "codex" | "claude" {
  const inst = filterEligiblePromptOptimizationInstances(deps.getInstances()).find(item => item.id === ctx.draft.instanceId) ?? null;
  if (inst?.backend === "claude" || inst?.backend === "codex") return inst.backend;
  return ctx.draft.instanceId.startsWith("claude:") ? "claude" : "codex";
}

function isPromptOptSelectedInstanceReady(ctx: PromptOptDialogCtx, deps: PromptOptimizationDialogEngineDeps): boolean {
  const inst = filterEligiblePromptOptimizationInstances(deps.getInstances()).find(item => item.id === ctx.draft.instanceId) ?? null;
  return Boolean(inst && !inst.disabled && inst.ready !== false && !inst.error);
}

function computePromptOptDialogView(ctx: PromptOptDialogCtx, deps: PromptOptimizationDialogEngineDeps): PromptOptimizationDialogViewState {
  const allInstances = deps.getInstances();
  const eligibleInstances = filterEligiblePromptOptimizationInstances(allInstances);
  const selectedInstanceEntry = eligibleInstances.find(inst => inst.id === ctx.draft.instanceId) ?? null;
  const selectedInstanceBackend = resolvePromptOptSelectedBackend(ctx, deps);
  const selectedInstanceEligible = Boolean(
    selectedInstanceEntry && !selectedInstanceEntry.disabled && selectedInstanceEntry.ready !== false && !selectedInstanceEntry.error,
  );
  const instanceOptionSpecs: Array<{
    readonly value: string;
    readonly label: string;
    readonly iconBackend?: ConversationBackend;
    readonly disabled?: boolean;
  }> = eligibleInstances.map(inst => ({
    value: inst.id,
    label: !inst.disabled && inst.ready !== false && !inst.error ? inst.label : `${inst.label}（暂不可用）`,
    iconBackend: inst.backend,
    disabled: inst.disabled || inst.ready === false || Boolean(inst.error),
  }));
  if (ctx.draft.instanceId && !instanceOptionSpecs.some(opt => opt.value === ctx.draft.instanceId)) {
    const known = allInstances.find(inst => inst.id === ctx.draft.instanceId);
    const isClaudeAccount = known?.backend === "claude" && known.connectionMode !== "api";
    const label = known ? (isClaudeAccount ? `${known.label}（账号登录暂不支持）` : `${known.label}（暂不可用）`) : `${ctx.draft.instanceId}（暂不可用）`;
    instanceOptionSpecs.unshift({ value: ctx.draft.instanceId, label, iconBackend: known?.backend, disabled: true });
  } else if (instanceOptionSpecs.length === 0) {
    instanceOptionSpecs.push({ value: DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID, label: "Codex（暂不可用）", iconBackend: "codex", disabled: true });
  }
  const modelSelection = resolvePromptOptimizationModelSelection(ctx.activeModels, ctx.draft.model, ctx.catalogDefaultModel, {
    loadingModels: ctx.loadingModels,
    instanceUnavailable: ctx.phase === "ready" && !selectedInstanceEligible,
    loadFailed: ctx.modelLoadFailed,
  });
  const selectedModelCap = ctx.activeModels.find(m => m.id === modelSelection.value || m.model === modelSelection.value) ?? null;
  const effortSelection =
    ctx.phase === "ready" && !selectedInstanceEligible
      ? { value: "medium", options: [{ value: "medium", label: formatReasoningEffortLabel("medium") }] }
      : resolvePromptOptimizationEffortSelection({
          effortOptions: [],
          selectedModelCap,
          backend: selectedInstanceBackend,
          allowUltra: ctx.allowUltra,
          savedEffort: ctx.draft.reasoningEffort,
        });
  const activeStyleLabel = PROMPT_OPTIMIZATION_STYLES.find(s => s.value === ctx.draft.style)?.label || ctx.draft.style || "";
  const promptHeadingText = activeStyleLabel ? `${activeStyleLabel}系统提示词` : "系统提示词";
  const activeSystemPrompt = ctx.draft.prompts[ctx.draft.style] ?? ctx.draft.systemPrompt ?? "";
  const busy = ctx.saving || ctx.reloading;
  const controlsDisabled = busy || ctx.readOnly || ctx.phase !== "ready";
  return {
    open: ctx.open,
    phase: ctx.phase,
    loadError: ctx.loadError,
    saving: ctx.saving,
    reloading: ctx.reloading,
    loadingModels: ctx.loadingModels,
    needsReload: ctx.needsReload,
    reloadConfirmOpen: ctx.reloadConfirmOpen,
    statusText: ctx.statusText,
    statusIsError: ctx.statusIsError,
    readOnly: ctx.readOnly,
    userEdited: ctx.userEdited,
    draft: ctx.draft,
    selectedInstanceBackend,
    selectedInstanceEligible,
    allowUltra: ctx.allowUltra,
    selectedModelCap,
    modelSelection,
    effortSelection,
    instanceOptionSpecs,
    activeSystemPrompt,
    promptHeadingText,
    controlsDisabled,
    modelControlsDisabled: controlsDisabled || ctx.loadingModels || !selectedInstanceEligible,
    canSave: ctx.phase === "ready" && !busy && !ctx.loadingModels && selectedInstanceEligible && !ctx.readOnly,
    canResetDefault: ctx.phase === "ready" && !busy && !ctx.readOnly && Boolean(ctx.defaults),
  };
}

// 用户要求（OPT-001）：已有模型目录优先展示，更新在后台静默完成，不打断选择。（LP-0244 按 6072e9be6 恢复）
function applyPromptOptModelCatalog(
  ctx: PromptOptDialogCtx,
  deps: PromptOptimizationDialogEngineDeps,
  catalog: PromptOptimizationModelCatalogResult,
  opts: { readonly preferredModel: string; readonly preferredEffort: string; readonly statusHint: string; readonly preferCurrent: boolean },
): void {
  ctx.allowUltra = catalog.allowUltra !== false;
  ctx.activeModels = Array.isArray(catalog.models) ? catalog.models.filter(m => Boolean(m.id || m.model)) : [];
  ctx.catalogDefaultModel = typeof catalog.defaultModel === "string" ? catalog.defaultModel.trim() : "";
  ctx.modelLoadFailed = false;
  const visibleIds = new Set(ctx.activeModels.filter(m => m.hidden !== true).map(m => m.id));
  const currentModel = opts.preferCurrent ? ctx.draft.model.trim() : "";
  const resolvedModel =
    (currentModel && (visibleIds.has(currentModel) || ctx.activeModels.some(m => m.id === currentModel || m.model === currentModel)) ? currentModel : "") ||
    opts.preferredModel.trim() ||
    (ctx.catalogDefaultModel && visibleIds.has(ctx.catalogDefaultModel) ? ctx.catalogDefaultModel : "") ||
    ctx.activeModels.find(m => m.hidden !== true)?.id ||
    "";
  const resolvedCap = ctx.activeModels.find(m => m.id === resolvedModel || m.model === resolvedModel) ?? null;
  const nextEffort = resolvePromptOptimizationEffortSelection({
    effortOptions: [],
    selectedModelCap: resolvedCap,
    backend: resolvePromptOptSelectedBackend(ctx, deps),
    allowUltra: ctx.allowUltra,
    savedEffort: opts.preferCurrent ? ctx.draft.reasoningEffort : opts.preferredEffort,
  }).value;
  ctx.draft = { ...ctx.draft, model: resolvedModel, reasoningEffort: nextEffort };
  if (opts.statusHint) setPromptOptDialogStatus(ctx, opts.statusHint, false);
  else if (ctx.activeModels.length === 0) setPromptOptDialogStatus(ctx, "所选实例未返回可用模型，可手动输入模型名称或检查该实例 CLI。", false);
  else if (ctx.statusText !== PROMPT_OPTIMIZATION_READ_ONLY_STATUS) setPromptOptDialogStatus(ctx, "", false);
}

async function loadPromptOptInstanceModels(
  ctx: PromptOptDialogCtx,
  deps: PromptOptimizationDialogEngineDeps,
  emit: () => void,
  instanceId: string,
  opts: { readonly preferredModel?: string; readonly preferredEffort?: string; readonly statusHint?: string } = {},
): Promise<void> {
  const preferredModel = opts.preferredModel ?? "";
  const preferredEffort = opts.preferredEffort ?? "medium";
  const statusHint = opts.statusHint ?? "";
  const epochNow = ++ctx.modelEpoch;
  ctx.activeModels = [];
  ctx.catalogDefaultModel = "";
  ctx.allowUltra = true;
  ctx.modelLoadFailed = false;
  const inst = filterEligiblePromptOptimizationInstances(deps.getInstances()).find(item => item.id === instanceId);
  if (!inst || inst.disabled || inst.ready === false || inst.error) {
    ctx.loadingModels = false;
    ctx.draft = { ...ctx.draft, model: "", reasoningEffort: "medium" };
    setPromptOptDialogStatus(ctx, "所选实例暂不可用，请重新选择 Codex 或 Claude 实例。", true);
    emit();
    return;
  }
  const backend: "codex" | "claude" = inst.backend === "claude" ? "claude" : "codex";
  ctx.loadingModels = true;
  if (!statusHint) setPromptOptDialogStatus(ctx, "", false);
  emit();

  // 网络请求先发出，并行读目标实例持久化缓存；提前返回时吞掉未观察拒绝避免 unhandledRejection。
  const networkReq = deps.fetchModelsFromServer(instanceId, backend);
  void networkReq.then(
    () => {},
    () => {},
  );
  let fromCache = false;
  try {
    const cached = await deps.readCachedModels(instanceId, backend);
    if (!ctx.open || epochNow !== ctx.modelEpoch || ctx.draft.instanceId !== instanceId) return;
    // 按 6072e9be6 恢复（LP-0510）：旧位置 assets/harness/features/composer/prompt-optimization.js:425；
    // 命中缓存（含空目录快照）即刻结束加载态展示并允许手填模型名称，不阻塞等待后台核对。
    if (cached && Array.isArray(cached.models)) {
      fromCache = true;
      ctx.loadingModels = false;
      applyPromptOptModelCatalog(
        ctx,
        deps,
        { models: cached.models, defaultModel: cached.defaultModel, allowUltra: true },
        { preferredModel, preferredEffort, statusHint, preferCurrent: false },
      );
      emit();
    }
    const fresh = await networkReq;
    if (!ctx.open || epochNow !== ctx.modelEpoch || ctx.draft.instanceId !== instanceId) return;
    ctx.loadingModels = false;
    applyPromptOptModelCatalog(ctx, deps, fresh, { preferredModel, preferredEffort, statusHint, preferCurrent: fromCache });
    emit();
  } catch (error) {
    if (!ctx.open || epochNow !== ctx.modelEpoch || ctx.draft.instanceId !== instanceId) return;
    ctx.loadingModels = false;
    // 已经在用缓存目录时，后台刷新失败不清空、不报错。（LP-0244 按 6072e9be6 恢复）
    if (!fromCache) {
      ctx.modelLoadFailed = true;
      ctx.draft = { ...ctx.draft, model: preferredModel, reasoningEffort: preferredEffort || "medium" };
      setPromptOptDialogStatus(ctx, error instanceof Error && error.message ? error.message : "无法读取所选实例的模型列表", true);
    }
    emit();
  }
}

async function persistPromptOptDialog(
  ctx: PromptOptDialogCtx,
  deps: PromptOptimizationDialogEngineDeps,
  emit: () => void,
  closeDialog: () => boolean,
  explicitEffort?: string,
): Promise<void> {
  if (!ctx.open || ctx.saving || ctx.reloading || ctx.loadingModels || ctx.phase !== "ready" || !ctx.base) return;
  ctx.readOnly = Boolean(deps.getReadOnly());
  if (ctx.readOnly) {
    setPromptOptDialogStatus(ctx, PROMPT_OPTIMIZATION_READ_ONLY_STATUS, true);
    emit();
    return;
  }
  const snap = deps.sharedSettings.getSnapshot();
  if (ctx.baseEpoch !== snap.epoch) {
    ctx.needsReload = true;
    setPromptOptDialogStatus(ctx, "服务已重新连接，请点击“重新读取”核对最新设置。", true);
    emit();
    return;
  }
  const viewNow = computePromptOptDialogView(ctx, deps);
  const resolvedModel = viewNow.modelSelection.value.trim();
  const resolvedEffort = (explicitEffort ?? viewNow.effortSelection.value).trim();
  const validation = validatePromptOptimizationDraft({
    selectedInstanceReady: isPromptOptSelectedInstanceReady(ctx, deps),
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
    prompts: ctx.draft.prompts,
  });
  if (!validation.ok) {
    setPromptOptDialogStatus(ctx, validation.error, true);
    emit();
    return;
  }
  const nextSettings = {
    instanceId: ctx.draft.instanceId,
    model: resolvedModel,
    reasoningEffort: resolvedEffort,
    style: ctx.draft.style,
    includeRecentContext: Boolean(ctx.draft.includeRecentContext),
    prompts: { concise: ctx.draft.prompts.concise, structured: ctx.draft.prompts.structured, coding: ctx.draft.prompts.coding },
  };
  const patch = diffPromptOptimizationPatch(nextSettings, asRecord(ctx.base.promptOptimization));
  if (Object.keys(patch).length === 0) {
    if (JSON.stringify(ctx.base.promptOptimization) !== JSON.stringify(snap.settings?.promptOptimization)) {
      ctx.needsReload = true;
      setPromptOptDialogStatus(ctx, "设置已在其他客户端更新，请点击“重新读取”核对后再修改。", true);
      emit();
      return;
    }
    closeDialog();
    deps.showNotice("提示词优化设置已保存", false);
    return;
  }
  ctx.saving = true;
  setPromptOptDialogStatus(ctx, "", false);
  emit();
  try {
    const savedSnapshot = await deps.sharedSettings.saveSharedSettings({ promptOptimization: patch }, { base: ctx.base, expectedRevision: ctx.baseRevision });
    if (!ctx.open) return;
    if (!savedSnapshot || deps.sharedSettings.getSnapshot().epoch !== ctx.baseEpoch) {
      ctx.needsReload = true;
      setPromptOptDialogStatus(ctx, "服务已重新连接，保存结果未确认，请点击“重新读取”核对最新设置。", true);
      return;
    }
    ctx.saving = false;
    closeDialog();
    deps.showNotice("提示词优化设置已保存", false);
    if (typeof deps.onSaved === "function") deps.onSaved();
  } catch (error) {
    if (!ctx.open) return;
    const errCode = error && typeof error === "object" && "code" in error ? (error as { readonly code?: unknown }).code : undefined;
    if (errCode === 409 || deps.sharedSettings.getSnapshot().epoch !== ctx.baseEpoch) ctx.needsReload = true;
    setPromptOptDialogStatus(ctx, error instanceof Error && error.message ? error.message : "保存失败，修改内容已保留", true);
  } finally {
    ctx.saving = false;
    if (ctx.open) emit();
  }
}

// 按 6072e9be6 恢复（LP-0244 / LP-0248 / LP-0508 / LP-0509 / LP-0511）：
// 旧位置 assets/harness/features/composer/prompt-optimization.js:112-868；
// 完整实现提示词优化设置弹窗的首读骨架、失败重试、OPT-001 持久化目录优先+后台核对不覆盖用户选择、
// 共享设置订阅与跨端冲突重读（含二次确认）、epoch 重连检测、运行期只读保持弹窗及表单校验/差异保存。
export function createPromptOptimizationDialogEngine(deps: PromptOptimizationDialogEngineDeps) {
  const ctx: PromptOptDialogCtx = {
    open: false,
    phase: "idle",
    loadError: "",
    saving: false,
    reloading: false,
    loadingModels: false,
    needsReload: false,
    reloadConfirmOpen: false,
    statusText: "",
    statusIsError: false,
    readOnly: Boolean(deps.getReadOnly()),
    userEdited: false,
    loadEpoch: 0,
    modelEpoch: 0,
    defaults: null,
    base: null,
    baseRevision: -1,
    baseEpoch: "",
    activeModels: [],
    catalogDefaultModel: "",
    allowUltra: true,
    modelLoadFailed: false,
    unsubscribeShared: null,
    draft: {
      instanceId: DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
      model: "",
      reasoningEffort: "medium",
      style: "concise",
      includeRecentContext: false,
      prompts: { concise: "", structured: "", coding: "" },
      systemPrompt: "",
    },
  };

  let currentView = computePromptOptDialogView(ctx, deps);
  const emit = () => {
    if (ctx.readOnly) {
      if (!ctx.statusText) setPromptOptDialogStatus(ctx, PROMPT_OPTIMIZATION_READ_ONLY_STATUS, true);
    } else if (ctx.statusText === PROMPT_OPTIMIZATION_READ_ONLY_STATUS) {
      setPromptOptDialogStatus(ctx, "", false);
    }
    currentView = computePromptOptDialogView(ctx, deps);
    if (typeof deps.onChange === "function") deps.onChange(currentView);
  };

  const clearFormRefs = () => {
    if (ctx.unsubscribeShared) {
      ctx.unsubscribeShared();
      ctx.unsubscribeShared = null;
    }
    ctx.defaults = null;
    ctx.base = null;
    ctx.baseRevision = -1;
    ctx.baseEpoch = "";
    ctx.activeModels = [];
    ctx.catalogDefaultModel = "";
    ctx.allowUltra = true;
    ctx.modelLoadFailed = false;
  };

  const applySharedUpdateFromRemote = () => {
    if (!ctx.open) return;
    ctx.readOnly = Boolean(deps.getReadOnly());
    if (ctx.saving || ctx.reloading || ctx.phase !== "ready" || !ctx.base || !ctx.defaults) {
      emit();
      return;
    }
    const snap = deps.sharedSettings.getSnapshot();
    if (ctx.baseEpoch !== snap.epoch) {
      ctx.needsReload = true;
      setPromptOptDialogStatus(ctx, "服务已重新连接，请点击“重新读取”核对最新设置。", true);
      emit();
      return;
    }
    if (JSON.stringify(ctx.base.promptOptimization) === JSON.stringify(snap.settings?.promptOptimization)) {
      emit();
      return;
    }
    if (ctx.userEdited) {
      ctx.needsReload = true;
      setPromptOptDialogStatus(ctx, "其他客户端已修改提示词优化设置，当前未保存内容已保留；保存时将核对冲突，也可点击“重新读取”。", false);
      emit();
      return;
    }
    ctx.base = structuredClone(snap.settings as Record<string, unknown>);
    ctx.baseRevision = snap.revision;
    const prevInstanceId = ctx.draft.instanceId;
    ctx.draft = mergePromptOptimizationConfig(ctx.defaults, ctx.base.promptOptimization);
    ctx.needsReload = false;
    emit();
    if (prevInstanceId !== ctx.draft.instanceId || ctx.loadingModels) {
      void loadPromptOptInstanceModels(ctx, deps, emit, ctx.draft.instanceId, { preferredModel: ctx.draft.model, preferredEffort: ctx.draft.reasoningEffort });
    }
  };

  const loadSettings = async (opts: { readonly isReload?: boolean; readonly initialStatus?: string } = {}): Promise<void> => {
    if (!ctx.open) return;
    const loadToken = ++ctx.loadEpoch;
    ctx.modelEpoch += 1;
    ctx.loadingModels = false;
    ctx.userEdited = false;
    ctx.needsReload = false;
    ctx.reloadConfirmOpen = false;
    clearFormRefs();
    ctx.phase = "loading";
    ctx.loadError = "";
    setPromptOptDialogStatus(ctx, "", false);
    emit();
    try {
      const snapBefore = deps.sharedSettings.getSnapshot();
      const [rawDefaults] = await Promise.all([deps.fetchDefaults(), !snapBefore.ready ? deps.sharedSettings.refreshSharedSettings() : Promise.resolve()]);
      if (!ctx.open || loadToken !== ctx.loadEpoch) return;
      const parsedDefaults = parsePromptOptimizationDefaults(rawDefaults);
      if (!parsedDefaults) throw new Error("提示词优化默认模板返回无效");
      const snap = deps.sharedSettings.getSnapshot();
      if (!snap.ready) throw new Error(snap.error || "共享设置尚未就绪，请重试");
      ctx.defaults = parsedDefaults;
      ctx.base = structuredClone(snap.settings as Record<string, unknown>);
      ctx.baseRevision = snap.revision;
      ctx.baseEpoch = snap.epoch;
      ctx.draft = mergePromptOptimizationConfig(ctx.defaults, ctx.base.promptOptimization);
      ctx.phase = "ready";
      ctx.readOnly = Boolean(deps.getReadOnly());
      ctx.unsubscribeShared = deps.sharedSettings.subscribe(() => applySharedUpdateFromRemote());
      emit();
      await loadPromptOptInstanceModels(ctx, deps, emit, ctx.draft.instanceId, {
        preferredModel: ctx.draft.model,
        preferredEffort: ctx.draft.reasoningEffort || "medium",
        statusHint: opts.isReload ? "" : (opts.initialStatus ?? ""),
      });
    } catch (error) {
      if (!ctx.open || loadToken !== ctx.loadEpoch) return;
      clearFormRefs();
      const reason = error instanceof Error && error.message ? error.message : "无法读取优化设置";
      ctx.phase = "error";
      ctx.loadError = reason;
      setPromptOptDialogStatus(ctx, reason, true);
      emit();
    }
  };

  const executeReload = async (): Promise<void> => {
    if (!ctx.open || ctx.saving || ctx.reloading) return;
    ctx.reloadConfirmOpen = false;
    ctx.reloading = true;
    emit();
    try {
      const refreshed = await deps.sharedSettings.refreshSharedSettings(true);
      const snap = deps.sharedSettings.getSnapshot();
      if (!refreshed && snap.error) throw new Error(snap.error);
    } catch (error) {
      ctx.reloading = false;
      if (ctx.open) {
        ctx.needsReload = true;
        setPromptOptDialogStatus(ctx, error instanceof Error && error.message ? error.message : "重新读取共享设置失败，请重试。", true);
        emit();
      }
      return;
    }
    ctx.reloading = false;
    if (!ctx.open || ctx.saving) {
      emit();
      return;
    }
    await loadSettings({ isReload: true });
  };

  const closeDialog = (): boolean => {
    if (ctx.saving) return false;
    ctx.loadEpoch += 1;
    ctx.modelEpoch += 1;
    clearFormRefs();
    ctx.open = false;
    ctx.phase = "idle";
    ctx.reloading = false;
    ctx.loadingModels = false;
    ctx.needsReload = false;
    ctx.reloadConfirmOpen = false;
    setPromptOptDialogStatus(ctx, "", false);
    setPromptOptimizationSettingsDialog(null);
    emit();
    return true;
  };

  return {
    getState: () => currentView,
    open: async (opts: { readonly initialStatus?: string; readonly pointerType?: string } = {}) => {
      if (shouldBlockPromptOptimizationSettingsOpen({ pointerType: opts.pointerType, isAndroidContainer: deps.getIsAndroidContainer() })) return;
      ctx.readOnly = Boolean(deps.getReadOnly());
      if (ctx.readOnly) {
        deps.showNotice("当前设备为只读模式", false);
        return;
      }
      if (!deps.getSettingsSupported()) {
        deps.showNotice("当前服务尚不支持提示词优化设置，请更新服务后再试", true);
        return;
      }
      if (ctx.open) {
        if (opts.initialStatus && ctx.phase === "ready") {
          setPromptOptDialogStatus(ctx, opts.initialStatus, false);
          emit();
        }
        return;
      }
      ctx.open = true;
      setPromptOptimizationSettingsDialog({ open: true });
      await loadSettings({ isReload: false, initialStatus: opts.initialStatus ?? "" });
    },
    close: closeDialog,
    retryLoad: () => loadSettings({ isReload: false }),
    requestReload: async () => {
      if (!ctx.open || ctx.saving || ctx.reloading) return;
      if (ctx.userEdited) {
        ctx.reloadConfirmOpen = true;
        emit();
        return;
      }
      await executeReload();
    },
    confirmReload: () => executeReload(),
    cancelReloadConfirm: () => {
      ctx.reloadConfirmOpen = false;
      emit();
    },
    setReadOnly: (nextReadOnly: boolean) => {
      ctx.readOnly = Boolean(nextReadOnly);
      emit();
    },
    selectInstance: async (instanceId: string) => {
      ctx.userEdited = true;
      const baseOpt = asRecord(ctx.base?.promptOptimization);
      const nextModel = instanceId === baseOpt?.instanceId && typeof baseOpt?.model === "string" ? baseOpt.model : "";
      ctx.draft = { ...ctx.draft, instanceId, model: nextModel };
      emit();
      await loadPromptOptInstanceModels(ctx, deps, emit, instanceId, { preferredModel: nextModel, preferredEffort: ctx.draft.reasoningEffort || "medium" });
    },
    selectModel: (modelId: string) => {
      ctx.userEdited = true;
      const cap = ctx.activeModels.find(m => m.id === modelId || m.model === modelId) ?? null;
      const nextEffort = resolvePromptOptimizationEffortSelection({
        effortOptions: [],
        selectedModelCap: cap,
        backend: resolvePromptOptSelectedBackend(ctx, deps),
        allowUltra: ctx.allowUltra,
        savedEffort: ctx.draft.reasoningEffort,
      }).value;
      ctx.draft = { ...ctx.draft, model: modelId, reasoningEffort: nextEffort };
      emit();
    },
    selectEffort: (effort: string) => {
      ctx.userEdited = true;
      ctx.draft = { ...ctx.draft, reasoningEffort: effort };
      emit();
    },
    selectStyle: (style: string) => {
      ctx.userEdited = true;
      const nextStyle: PromptOptimizationStyle = style === "structured" || style === "coding" ? style : "concise";
      const nextPrompt =
        ctx.draft.prompts[nextStyle] || ctx.defaults?.prompts[nextStyle] || (deps.getDefaultSystemPrompt ? deps.getDefaultSystemPrompt() : "") || "";
      ctx.draft = { ...ctx.draft, style: nextStyle, systemPrompt: nextPrompt };
      emit();
    },
    setIncludeContext: (checked: boolean) => {
      ctx.userEdited = true;
      ctx.draft = { ...ctx.draft, includeRecentContext: checked };
      emit();
    },
    setPromptText: (nextText: string) => {
      ctx.userEdited = true;
      ctx.draft = { ...ctx.draft, systemPrompt: nextText, prompts: { ...ctx.draft.prompts, [ctx.draft.style]: nextText } };
      emit();
    },
    resetDefaultPrompt: () => {
      if (ctx.readOnly || ctx.saving || ctx.reloading || !ctx.defaults) return;
      ctx.userEdited = true;
      const fallbackText = ctx.defaults.prompts[ctx.draft.style] || (deps.getDefaultSystemPrompt ? deps.getDefaultSystemPrompt() : "") || "";
      ctx.draft = { ...ctx.draft, systemPrompt: fallbackText, prompts: { ...ctx.draft.prompts, [ctx.draft.style]: fallbackText } };
      emit();
    },
    save: (explicitEffort?: string) => persistPromptOptDialog(ctx, deps, emit, closeDialog, explicitEffort),
    dispose: () => {
      ctx.loadEpoch += 1;
      ctx.modelEpoch += 1;
      clearFormRefs();
      if (ctx.open) setPromptOptimizationSettingsDialog(null);
      ctx.open = false;
    },
  };
}

// 按 6072e9be6 恢复（LP-0244 / LP-0248 / LP-0508 / LP-0509 / LP-0511）：
// React Hook 封装 createPromptOptimizationDialogEngine，托管设置弹窗生命周期与 model_required 自动弹窗请求。
export function usePromptOptimizationDialogController(params: {
  readonly state: PromptOptimizationStateWithConfig;
  readonly eligibleInstances: readonly PromptOptimizationDialogInstanceLike[];
  readonly allInstances: readonly PromptOptimizationDialogInstanceLike[];
  readonly fallbackModels: readonly ComposerModelCapability[];
  readonly defaultSystemPrompt: string;
  readonly onUpdateSettings?: (patch: Partial<PromptOptimizationSettingsWithTemplates>) => void;
  readonly onSaveSettings?: (settings: PromptOptimizationSettingsWithTemplates) => void | Promise<void>;
}) {
  const { state, allInstances, defaultSystemPrompt, onUpdateSettings, onSaveSettings } = params;
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const fallbackSharedAdapterRef = useRef<PromptOptimizationSharedSettingsAdapter | null>(null);
  if (!fallbackSharedAdapterRef.current) {
    const fallbackListeners = new Set<(change?: unknown) => void>();
    fallbackSharedAdapterRef.current = {
      getSnapshot: () => ({
        ready: true,
        error: "",
        revision: 0,
        epoch: "",
        settings: { promptOptimization: paramsRef.current.state.settings ?? {} },
      }),
      subscribe: listener => {
        fallbackListeners.add(listener);
        return () => {
          fallbackListeners.delete(listener);
        };
      },
      refreshSharedSettings: async () => {
        await paramsRef.current.state.onEnsureLoaded?.();
        return { ok: true };
      },
      saveSharedSettings: async patch => {
        const nextOpt = asRecord(patch.promptOptimization) ?? {};
        const merged = { ...(paramsRef.current.state.settings ?? {}), ...nextOpt } as PromptOptimizationSettingsWithTemplates;
        if (paramsRef.current.onSaveSettings) await paramsRef.current.onSaveSettings(merged);
        else paramsRef.current.onUpdateSettings?.(merged);
        return { ok: true };
      },
    };
  }

  const engineRef = useRef<ReturnType<typeof createPromptOptimizationDialogEngine> | null>(null);
  const [viewState, setViewState] = useState<PromptOptimizationDialogViewState>(() => {
    const engine = createPromptOptimizationDialogEngine({
      sharedSettings: state.sharedSettings ?? fallbackSharedAdapterRef.current!,
      getInstances: () => paramsRef.current.allInstances,
      getReadOnly: () => Boolean(paramsRef.current.state.readOnly),
      getSettingsSupported: () => paramsRef.current.state.settingsSupported !== false,
      getIsAndroidContainer: () => Boolean(paramsRef.current.state.isAndroidContainer),
      getDefaultSystemPrompt: () => paramsRef.current.defaultSystemPrompt,
      fetchDefaults: async () => {
        if (paramsRef.current.state.fetchDefaults) return paramsRef.current.state.fetchDefaults();
        await paramsRef.current.state.onEnsureLoaded?.();
        const defPrompts = paramsRef.current.state.defaultPrompts ?? {
          concise: paramsRef.current.defaultSystemPrompt || "默认简洁系统提示词",
          structured: paramsRef.current.defaultSystemPrompt || "默认结构化系统提示词",
          coding: paramsRef.current.defaultSystemPrompt || "默认编程系统提示词",
        };
        return {
          defaults: {
            instanceId: DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
            model: "",
            reasoningEffort: "medium",
            style: "concise",
            includeRecentContext: false,
            prompts: defPrompts,
          },
        };
      },
      readCachedModels: async (instanceId, backend) => {
        if (!paramsRef.current.state.readCachedModelsForInstance) return null;
        return paramsRef.current.state.readCachedModelsForInstance(instanceId, backend);
      },
      fetchModelsFromServer: async (instanceId, backend) => {
        if (!paramsRef.current.state.loadModelsForInstance) {
          return { models: paramsRef.current.fallbackModels, defaultModel: "", allowUltra: true };
        }
        return paramsRef.current.state.loadModelsForInstance(instanceId, backend);
      },
      showNotice: (msg, isErr) => paramsRef.current.state.onShowNotice?.(msg, isErr),
      onChange: next => setViewState(next),
    });
    engineRef.current = engine;
    return engine.getState();
  });

  useEffect(() => {
    engineRef.current?.setReadOnly(Boolean(state.readOnly));
  }, [state.readOnly]);

  const lastOpenSeqRef = useRef<number>(0);
  useEffect(() => {
    const req = state.openRequest;
    if (!req || req.seq <= lastOpenSeqRef.current) return;
    lastOpenSeqRef.current = req.seq;
    void engineRef.current?.open({ initialStatus: req.initialStatus });
  }, [state.openRequest]);

  useEffect(
    () => () => {
      engineRef.current?.dispose();
    },
    [],
  );

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const initialFocusPendingRef = useRef(false);
  useEffect(() => {
    if (!viewState.open || viewState.phase === "loading" || viewState.phase === "error") {
      initialFocusPendingRef.current = viewState.open;
      return;
    }
    if (viewState.phase === "ready" && !viewState.loadingModels && initialFocusPendingRef.current) {
      initialFocusPendingRef.current = false;
      // 按 6072e9be6 恢复（LP-0513）：旧位置 assets/harness/features/composer/prompt-optimization.js:845
      focusInitialPromptOptimizationControl();
    }
  }, [viewState.loadingModels, viewState.open, viewState.phase]);

  const openSettings = useCallback((opts?: { readonly initialStatus?: string; readonly pointerType?: string }) => {
    void engineRef.current?.open(opts);
  }, []);
  const setSettingsOpen = useCallback((nextOpen: boolean) => {
    if (nextOpen) void engineRef.current?.open();
    else engineRef.current?.close();
  }, []);
  const retryLoad = useCallback(() => {
    void engineRef.current?.retryLoad();
  }, []);
  const requestReload = useCallback(() => {
    void engineRef.current?.requestReload();
  }, []);
  const confirmReload = useCallback(() => {
    void engineRef.current?.confirmReload();
  }, []);
  const cancelReloadConfirm = useCallback(() => {
    engineRef.current?.cancelReloadConfirm();
  }, []);
  const selectInstance = useCallback((val: string) => {
    void engineRef.current?.selectInstance(val);
  }, []);
  const selectModel = useCallback((val: string) => {
    engineRef.current?.selectModel(val);
  }, []);
  const selectEffort = useCallback((val: string) => {
    engineRef.current?.selectEffort(val);
  }, []);
  const selectStyle = useCallback((val: string) => {
    engineRef.current?.selectStyle(val);
  }, []);
  const setIncludeContext = useCallback((checked: boolean) => {
    engineRef.current?.setIncludeContext(checked);
  }, []);
  const setPromptText = useCallback((nextText: string) => {
    engineRef.current?.setPromptText(nextText);
  }, []);
  const resetDefaultPrompt = useCallback(() => {
    engineRef.current?.resetDefaultPrompt();
    // 按 6072e9be6 恢复（LP-0512）：旧位置 assets/harness/features/composer/prompt-optimization.js:798
    focusPromptOptimizationTextarea(textareaRef.current);
  }, []);
  const saveDraft = useCallback(async (resolvedEffort?: string) => {
    await engineRef.current?.save(resolvedEffort);
  }, []);

  void allInstances;
  void defaultSystemPrompt;
  void onUpdateSettings;
  void onSaveSettings;

  return {
    ...viewState,
    textareaRef,
    settingsOpen: viewState.open,
    openSettings,
    setSettingsOpen,
    retryLoad,
    requestReload,
    confirmReload,
    cancelReloadConfirm,
    selectInstance,
    selectModel,
    selectEffort,
    selectStyle,
    setIncludeContext,
    setPromptText,
    resetDefaultPrompt,
    saveDraft,
  };
}

export type SessionMetricsSyncInput = Pick<
  WorkspaceRootAuxParams,
  | "authenticated"
  | "connected"
  | "metricsActive"
  | "capabilities"
  | "creating"
  | "authScope"
  | "activeBackend"
  | "activeInstanceId"
  | "selectedThreadId"
  | "threadMeta"
  | "threadTurns"
  | "isRunning"
  | "nativeConnectionVersion"
> & {
  readonly tokenUsageVersion: number;
};

export interface SessionMetricsRequestPayload {
  readonly threadId: string;
  readonly instanceId: string;
  readonly backend: ConversationBackend;
}

export interface SessionMetricsControllerOptions {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
  readonly isDocumentHidden?: () => boolean;
  readonly requestMetrics: (
    payload: SessionMetricsRequestPayload,
    options: { readonly signal: AbortSignal; readonly resourcePriority: "background" },
  ) => Promise<Record<string, unknown> | null | undefined>;
  readonly getCachedMetrics?: (threadId: string) => unknown;
  readonly onSnapshot: (value: ComposerMetricsSnapshot | null, meta?: { readonly threadId: string; readonly persist: boolean }) => void;
}

interface SessionMetricsInternalState {
  readonly key: string;
  readonly source: string;
  readonly payload: SessionMetricsRequestPayload;
  value: ComposerMetricsSnapshot | null;
  checkedAt: number;
  pending: boolean;
  controller: AbortController | null;
  timer: unknown;
  fingerprint: string;
  retryAt: number;
  usageVersion: number;
  usageSignalAt: number;
  requestTimingRetry: number;
  refreshAt: number;
  wasActive: boolean;
  settleTurnId: string;
  settleDelays: number[];
}

function resolveMetricsSource(backend: ConversationBackend, threadMeta: Readonly<Record<string, unknown>> | null | undefined): string {
  // 侧边只承认对应实例的独立统计源；Antigravity 侧边沿用 `antigravity-acp`，Codex 侧边使用 `codex-side`。
  if (backend === "claude") return "claude-native";
  if (backend === "antigravity") return "antigravity-acp";
  return threadMeta?.viewKind === "side" || threadMeta?.serviceSide === true ? "codex-side" : "codex-rollout";
}

function latestTurnIdFromList(turns: readonly Readonly<Record<string, unknown>>[] | null | undefined): string {
  if (!Array.isArray(turns) || turns.length === 0) return "";
  const last = turns[turns.length - 1];
  return typeof last?.id === "string" ? last.id : "";
}

function resolveSessionMetricsContext(
  input: SessionMetricsSyncInput,
  hidden: boolean,
): { readonly key: string; readonly source: string; readonly payload: SessionMetricsRequestPayload } | null {
  const threadId = input.selectedThreadId;
  if (
    !input.authenticated ||
    !input.metricsActive ||
    hidden ||
    input.capabilities.sessionMetrics !== true ||
    input.creating ||
    !threadId ||
    input.threadMeta?.id !== threadId ||
    input.threadMeta?.viewKind === "subagent" ||
    input.threadMeta?.sideThreadClosed ||
    !input.activeInstanceId ||
    !(input.threadMeta?.instanceId || input.threadMeta?.backend)
  ) {
    return null;
  }
  const source = resolveMetricsSource(input.activeBackend, input.threadMeta);
  const scope = input.authScope || "local";
  const connVer = typeof input.nativeConnectionVersion === "number" ? input.nativeConnectionVersion : 0;
  return {
    key: JSON.stringify([scope, input.activeInstanceId, threadId, source, connVer]),
    source,
    payload: { threadId, instanceId: input.activeInstanceId, backend: input.activeBackend },
  };
}

// 按 6072e9be6 恢复（LP-0199 / LP-0489）：旧位置 assets/harness/features/composer/composer.js:310-476
export function createSessionMetricsController(options: SessionMetricsControllerOptions) {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  const isDocumentHidden = options.isDocumentHidden ?? (() => typeof document !== "undefined" && document.hidden === true);

  let currentState: SessionMetricsInternalState | null = null;
  let lastInput: SessionMetricsSyncInput | null = null;
  let disposed = false;

  const reset = (emitNull = true) => {
    if (currentState) {
      if (currentState.timer !== null && currentState.timer !== undefined) {
        clearTimer(currentState.timer);
        currentState.timer = null;
      }
      currentState.controller?.abort();
      currentState.controller = null;
      currentState.pending = false;
      currentState = null;
    }
    if (emitNull) options.onSnapshot(null);
  };

  const sync = (input: SessionMetricsSyncInput) => {
    if (disposed) return;
    lastInput = input;
    const context = resolveSessionMetricsContext(input, isDocumentHidden());
    if (!context) {
      reset(true);
      return;
    }
    const usageVersion = Number.isFinite(input.tokenUsageVersion) ? input.tokenUsageVersion : 0;
    if (currentState?.key !== context.key) {
      reset(false);
      const saved = options.getCachedMetrics?.(context.payload.threadId) as Record<string, unknown> | null | undefined;
      const initialValue =
        saved && typeof saved === "object" && saved.source === context.source ? (normalizeComposerMetrics(saved) as ComposerMetricsSnapshot | null) : null;
      currentState = {
        key: context.key,
        source: context.source,
        payload: context.payload,
        value: initialValue,
        checkedAt: 0,
        pending: false,
        controller: null,
        timer: null,
        fingerprint: "",
        retryAt: 0,
        usageVersion,
        usageSignalAt: 0,
        requestTimingRetry: 0,
        refreshAt: 0,
        wasActive: false,
        settleTurnId: "",
        settleDelays: [],
      };
      options.onSnapshot(initialValue);
    }

    const state = currentState;
    const active = input.isRunning === true;
    const latestTurnId = latestTurnIdFromList(input.threadTurns);
    const fingerprint = JSON.stringify([latestTurnId || undefined, active]);
    const nowMs = now();

    // 用户要求按方案 A 仅优化统计拉取时机，不混用上下文占用（used/size），也不清空上一轮快照。（LP-0489 按 6072e9be6 恢复）
    // 1) 轮次从执行中转为结束时，若首次拉取早于原生转录落盘（缺少本轮步数或未反映刚到的用量事件），
    // 在进入 15 秒空闲轮询前最多短补刷 2 次（300ms、1000ms），避免落盘竞态造成 15 秒滞后。
    if (active) {
      state.settleTurnId = "";
      state.settleDelays = [];
    } else if (state.wasActive && latestTurnId) {
      state.settleTurnId = latestTurnId;
      state.settleDelays = [300, 1000];
    } else if (state.settleTurnId && state.settleTurnId !== latestTurnId) {
      state.settleTurnId = "";
      state.settleDelays = [];
    }
    state.wasActive = active;
    if (state.fingerprint !== fingerprint) {
      state.fingerprint = fingerprint;
      state.checkedAt = 0;
      state.refreshAt = 0;
    }
    // 2) 收到 thread/tokenUsage/updated（单步模型调用完成信号）时，仅防抖 120ms 提前触发 /api/read/sessionMetrics，
    // 跨过原生用量通知与本地转录落盘的毫秒级间隙，避免多步执行中空等剩余 2 秒轮询。（LP-0199 按 6072e9be6 恢复）
    if (state.usageVersion !== usageVersion) {
      state.usageVersion = usageVersion;
      state.usageSignalAt = nowMs;
      if (state.checkedAt > 0 || state.pending) state.refreshAt = nowMs + 120;
    }

    if (state.timer !== null && state.timer !== undefined) {
      clearTimer(state.timer);
      state.timer = null;
    }
    if (input.connected === false) {
      state.controller?.abort();
      return;
    }
    if (state.pending) return;

    // 统计只在可见的当前会话后台读取；执行中每 2 秒、空闲每 15 秒，发送与停止均不等待统计。
    const interval = active ? 2000 : 15000;
    const regularDue = state.checkedAt > 0 ? state.checkedAt + interval : nowMs;
    const nextDue = state.refreshAt > 0 ? Math.min(regularDue, state.refreshAt) : regularDue;
    const remaining = Math.max(state.retryAt - nowMs, nextDue - nowMs);
    if (remaining > 0) {
      state.timer = setTimer(() => {
        if (!disposed && currentState === state && lastInput) sync(lastInput);
      }, remaining);
      return;
    }

    state.pending = true;
    state.refreshAt = 0;
    const controller = new AbortController();
    state.controller = controller;
    void options
      .requestMetrics(context.payload, { signal: controller.signal, resourcePriority: "background" })
      .then(result => {
        const liveContext = lastInput ? resolveSessionMetricsContext(lastInput, isDocumentHidden()) : null;
        if (
          disposed ||
          currentState !== state ||
          state.controller !== controller ||
          controller.signal.aborted ||
          liveContext?.key !== state.key ||
          result?.ok !== true ||
          result.threadId !== context.payload.threadId ||
          result.backend !== context.payload.backend
        ) {
          return;
        }
        const previous = state.value;
        const rawMetrics = result.metrics && typeof result.metrics === "object" ? (result.metrics as Record<string, unknown>) : null;
        let value = rawMetrics?.source === context.source ? (normalizeComposerMetrics(rawMetrics, previous) as ComposerMetricsSnapshot | null) : null;
        // 按 6072e9be6 恢复（LP-0100）：使用控制器本机接收时刻（now()）折算 cacheRemainingMs 为 cacheExpiresAtMs，并锁存同观察不续期。
        if (value && rawMetrics && Object.hasOwn(rawMetrics, "cacheRemainingMs")) {
          const remaining = rawMetrics.cacheRemainingMs;
          let computedExpiry =
            typeof remaining === "number" && Number.isSafeInteger(remaining) && remaining >= 0 && remaining <= 86_400_000 ? now() + remaining : null;
          const prevRec = previous as Record<string, unknown> | null;
          const curRec = value as Record<string, unknown>;
          if (
            curRec.cacheObservedAtMs != null &&
            curRec.cacheObservedAtMs === prevRec?.cacheObservedAtMs &&
            curRec.cacheTtlMs === prevRec?.cacheTtlMs &&
            curRec.cacheExpirySource === prevRec?.cacheExpirySource &&
            typeof prevRec?.cacheExpiresAtMs === "number" &&
            Number.isSafeInteger(prevRec.cacheExpiresAtMs) &&
            computedExpiry != null
          ) {
            computedExpiry = Math.min(computedExpiry, prevRec.cacheExpiresAtMs);
          }
          value = { ...value, cacheExpiresAtMs: computedExpiry };
        }
        // 新轮次可能先只返回累计、空统计或回退水位过渡期的 totalIncomplete；这时保留上一轮快照，等本轮速度、步数或 Token 实测值到达再替换。
        // 仅当同一轮次自身出现缺口（previous.turnId === value.turnId）时才用 totalIncomplete 撤掉先前总量，避免跨轮过渡冲空底栏。
        const sameTurnAsPrevious = !previous?.turnId || !value?.turnId || previous.turnId === value.turnId;
        const currentTurnId = latestTurnIdFromList(lastInput?.threadTurns);
        if (currentTurnId && previous?.turnId === currentTurnId && value?.turnId && value.turnId !== currentTurnId) return;
        // 空轮次占位不是撤销证据：同轮读空不能把上次已确认的速度、步数和累计一起写成空值。
        if (value && ((sameTurnAsPrevious && value.totalIncomplete) || !composerMetricsHasTurn(previous) || composerMetricsHasTurn(value))) {
          state.value = value;
          options.onSnapshot(value, { threadId: context.payload.threadId, persist: !(lastInput?.isRunning ?? active) });
        }
        state.retryAt = 0;
        const advanced =
          Boolean(value) &&
          (!previous ||
            previous.turnId !== value?.turnId ||
            value?.steps !== previous.steps ||
            value?.turnTokens !== previous.turnTokens ||
            value?.totalTokens !== previous.totalTokens);
        // 原生用量可以先于请求计时入库，或单次读库因 WAL 切换瞬态不可用；每个用量信号最多再补读一次，不按输出字符或轮询时钟更新速度。
        const timingUnavailable = rawMetrics?.requestTimingUnavailable === true;
        if (
          active &&
          context.source !== "claude-native" &&
          state.usageSignalAt > 0 &&
          state.requestTimingRetry !== state.usageSignalAt &&
          value?.turnId === latestTurnId &&
          ((typeof value.steps === "number" && value.steps > (value.timedRequests || 0)) || timingUnavailable)
        ) {
          state.requestTimingRetry = state.usageSignalAt;
          state.refreshAt = now() + 300;
        }
        if (advanced) state.usageSignalAt = 0;
        if (state.fingerprint === fingerprint && !active && state.settleTurnId === latestTurnId && state.settleDelays.length > 0) {
          const waitingUsageFlush = state.usageSignalAt > 0 && now() - state.usageSignalAt < 150 && !advanced;
          const settled =
            Boolean(value) &&
            value?.turnId === latestTurnId &&
            typeof value?.steps === "number" &&
            composerMetricsHasTurn(value) &&
            !waitingUsageFlush &&
            !timingUnavailable &&
            (context.source === "claude-native" || value.steps <= (value.timedRequests || 0));
          if (settled) {
            state.settleTurnId = "";
            state.settleDelays = [];
          } else {
            const delay = state.settleDelays.shift()!;
            const retryAt = now() + delay;
            state.refreshAt = state.refreshAt > 0 ? Math.min(state.refreshAt, retryAt) : retryAt;
            if (state.settleDelays.length === 0) state.settleTurnId = "";
          }
        }
      })
      .catch(() => {
        if (!disposed && currentState === state && state.controller === controller && !controller.signal.aborted) {
          state.retryAt = now() + 15000;
          state.refreshAt = 0;
          state.settleTurnId = "";
          state.settleDelays = [];
        }
      })
      .finally(() => {
        if (disposed || currentState !== state || state.controller !== controller) return;
        state.checkedAt = !controller.signal.aborted && state.fingerprint === fingerprint ? now() : 0;
        state.pending = false;
        state.controller = null;
        if (lastInput) sync(lastInput);
      });
  };

  return {
    sync,
    reset: () => reset(true),
    dispose: () => {
      disposed = true;
      lastInput = null;
      reset(false);
    },
    getState: () => currentState,
  };
}

function useCurrentSessionMetrics(params: WorkspaceRootAuxParams) {
  const {
    authenticated,
    connected,
    metricsActive,
    capabilities,
    creating,
    authScope,
    activeBackend,
    activeInstanceId,
    selectedThreadId,
    threadMeta,
    threadTurns,
    transport,
    isRunning,
  } = params;
  const [metrics, setMetrics] = useState<ComposerMetricsSnapshot | null>(null);
  const tokenUsageVersion = useThreadLiveStore(selectThreadTokenUsageVersion(selectedThreadId));
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const cachedByScopeThreadRef = useRef<Map<string, ComposerMetricsSnapshot>>(new Map());
  const latestInputRef = useRef<SessionMetricsSyncInput | null>(null);
  const syncInput: SessionMetricsSyncInput = {
    authenticated,
    connected,
    metricsActive,
    capabilities,
    creating,
    authScope,
    activeBackend,
    activeInstanceId,
    selectedThreadId,
    threadMeta,
    threadTurns,
    isRunning,
    tokenUsageVersion,
  };
  latestInputRef.current = syncInput;

  const controllerRef = useRef<ReturnType<typeof createSessionMetricsController> | null>(null);
  const ensureController = () => {
    if (!controllerRef.current) {
      controllerRef.current = createSessionMetricsController({
        requestMetrics: (payload, { signal, resourcePriority }) =>
          transportRef.current.request<Record<string, unknown>>("/api/read/sessionMetrics", {
            method: "POST",
            body: payload,
            signal,
            resourcePriority,
          }),
        getCachedMetrics: threadId => {
          const scope = latestInputRef.current?.authScope || "local";
          return cachedByScopeThreadRef.current.get(`${scope}:${threadId}`) ?? latestInputRef.current?.threadMeta?.sessionMetrics ?? null;
        },
        onSnapshot: (value, meta) => {
          setMetrics(value);
          if (value && meta?.threadId) {
            const scope = latestInputRef.current?.authScope || "local";
            cachedByScopeThreadRef.current.set(`${scope}:${meta.threadId}`, value);
            useThreadLiveStore.getState().ingestThreadMeta(meta.threadId, { sessionMetrics: value });
          }
        },
      });
    }
    return controllerRef.current;
  };

  useEffect(() => {
    ensureController().sync(syncInput);
  }, [
    authenticated,
    connected,
    metricsActive,
    capabilities.sessionMetrics,
    creating,
    authScope,
    activeBackend,
    activeInstanceId,
    selectedThreadId,
    threadMeta,
    threadTurns,
    isRunning,
    tokenUsageVersion,
  ]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (latestInputRef.current) ensureController().sync(latestInputRef.current);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      controllerRef.current?.dispose();
      controllerRef.current = null;
    };
  }, []);

  return metrics;
}

const QUOTA_REFRESH_MS = 60_000;
const QUOTA_RESET_RETRY_MS = 15_000;
const QUOTA_FOLLOW_UP_MS = 5_000;
const QUOTA_FAST_FOLLOW_UP_MS = 1_500;
// 按 6072e9be6 恢复（LP-0102）：旧位置 assets/harness/features/composer/claude-usage.js:680,1016
// 生命周期钩子（pageshow / 切回前台 / pagehide / 切授权）通过以下事件同步或重置额度控制器。
export const ELVES_SYNC_CLAUDE_USAGE_EVENT = "elves:sync-claude-usage";
export const ELVES_RESET_CLAUDE_USAGE_EVENT = "elves:reset-claude-usage";

export interface InstanceQuotaSyncInput {
  readonly authScope?: string;
  readonly authenticated: boolean;
  readonly connected?: boolean;
  readonly instanceEnabled?: boolean;
  readonly activeBackend: ConversationBackend;
  readonly activeInstanceId: string;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
}

export interface InstanceQuotaRequestParams {
  readonly backend: "claude" | "antigravity";
  readonly instanceId: string;
  readonly threadId?: string;
  readonly includeLocal?: boolean;
  readonly manualRefresh?: boolean;
  readonly verifyAccount?: boolean;
  readonly signal: AbortSignal;
}

export interface InstanceQuotaControllerOptions {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
  readonly isDocumentHidden?: () => boolean;
  readonly requestQuota: (params: InstanceQuotaRequestParams) => Promise<Record<string, unknown> | null | undefined>;
  readonly onChange: (summary: ExternalQuotaSummary | null) => void;
}

interface QuotaFailureRecord {
  readonly kind?: string;
  readonly message: string;
}

interface QuotaInternalCacheEntry {
  readonly owner: string;
  readonly backend: "claude" | "antigravity";
  readonly instanceId: string;
  usage: Record<string, unknown> | null;
  profile: Record<string, unknown> | null;
  accountScope: string | null;
  refreshing: boolean;
  retryAfterMs: number | null;
  failure: QuotaFailureRecord | null;
  checkedAt: number;
  detailsRead: { readonly signature: string; readonly checkedAt: number } | null;
  memory: QuotaInstanceMemory;
}

interface QuotaActiveState extends QuotaInternalCacheEntry {
  readonly key: string;
  pending: boolean;
  pendingIncludedLocal: boolean;
  pendingLocalRefresh: boolean;
  controller: AbortController | null;
  detailsPending: boolean;
  detailsController: AbortController | null;
  timer: unknown;
  tipOpen: boolean;
}

function createEmptyQuotaMemory(): QuotaInstanceMemory {
  return { accountScope: null, accountEmail: null, subscriptionType: null, details: {}, lastForecasts: {} };
}

function isQuotaAuthFailure(rawError: unknown): boolean {
  if (!rawError || typeof rawError !== "object") return false;
  const rec = rawError as Record<string, unknown>;
  const code = typeof rec.code === "number" ? rec.code : typeof rec.status === "number" ? rec.status : 0;
  return code === 401 || code === 403 || code === 424 || rec.backendAuthRequired === true;
}

function quotaErrorMessage(rawError: unknown, fallback: string): string {
  if (rawError instanceof Error && rawError.message) return rawError.message;
  if (rawError && typeof rawError === "object") {
    const msg = (rawError as Record<string, unknown>).message;
    if (typeof msg === "string" && msg) return msg;
  }
  return fallback;
}

function collectSummaryWindows(summary: ExternalQuotaSummary | null): readonly ExternalQuotaWindowExtra[] {
  if (!summary) return [];
  if (summary.groups?.length) return summary.groups.flatMap(group => group.windows);
  return summary.windows ?? [];
}

function quotaResetSignature(windows: readonly ExternalQuotaWindowExtra[]): string {
  return JSON.stringify(windows.map(win => [win.key, win.resetAtMs]));
}

function markUsageHistorical(usage: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!usage) return null;
  const groups = Array.isArray(usage.groups)
    ? usage.groups.map(group => (group && typeof group === "object" ? { ...(group as Record<string, unknown>), historical: true } : group))
    : undefined;
  return {
    ...usage,
    historical: true,
    ...(groups ? { groups } : {}),
  };
}

function absorbIncomingClaudeDetailMetrics(
  incomingUsage: Record<string, unknown> | null,
  summary: ExternalQuotaSummary | null,
  memory: QuotaInstanceMemory,
  now: number,
): boolean {
  if (!incomingUsage || !summary) return false;
  const expectedSource = summary.hostLocal === true ? "claude-local-journal" : "claude-wsl-local-journal";
  let absorbed = false;
  for (const win of summary.windows ?? []) {
    const bucket = asRecord(incomingUsage[win.key]);
    if (!bucket) continue;
    const merged = mergeQuotaMetrics(asRecord(bucket.metrics), memory.details[win.key], win.key, win.resetAtMs, win.usedPercent, expectedSource, now);
    if (merged) {
      memory.details[win.key] = merged;
      absorbed = true;
    }
    resolveQuotaWindowStats(bucket, merged ?? memory.details[win.key] ?? null, win.usedPercent, expectedSource, win.key, memory, now);
  }
  return absorbed;
}

function resolveQuotaContext(input: InstanceQuotaSyncInput, hidden: boolean) {
  const isSubagent = input.threadMeta?.viewKind === "subagent";
  const allowed = input.activeBackend === "claude" ? input.capabilities.claudeSubscriptionUsage === true : input.capabilities.antigravityUsage === true;
  if (
    hidden ||
    !input.authenticated ||
    input.instanceEnabled === false ||
    (input.activeBackend !== "claude" && input.activeBackend !== "antigravity") ||
    !input.activeInstanceId ||
    !allowed ||
    isSubagent
  ) {
    return null;
  }
  const owner = input.authScope || "local";
  const threadId = !input.creating && input.selectedThreadId ? input.selectedThreadId : undefined;
  return {
    key: `${owner}:${input.activeBackend}:${input.activeInstanceId}`,
    owner,
    backend: input.activeBackend,
    instanceId: input.activeInstanceId,
    canRead: input.connected !== false,
    threadId,
  };
}

function parseActiveQuotaState(state: QuotaActiveState, nowMs: number): ExternalQuotaSummary | null {
  if (!state.usage) return null;
  return parseQuotaUsageSnapshot(
    {
      backend: state.backend,
      instanceId: state.instanceId,
      accountScope: state.accountScope,
      usage: state.usage,
      profile: state.profile,
      refreshing: state.refreshing,
      checkedAt: state.checkedAt || nowMs,
    },
    state.memory,
    nowMs,
  );
}

function rememberQuotaState(cache: Map<string, QuotaInternalCacheEntry>, state: QuotaActiveState | null): void {
  if (!state) return;
  if (state.usage || state.profile || state.failure?.message) {
    cache.set(state.key, {
      owner: state.owner,
      backend: state.backend,
      instanceId: state.instanceId,
      usage: state.usage,
      profile: state.profile,
      accountScope: state.accountScope,
      refreshing: state.refreshing,
      retryAfterMs: state.retryAfterMs,
      failure: state.failure,
      checkedAt: state.checkedAt,
      detailsRead: state.detailsRead,
      memory: state.memory,
    });
  } else {
    cache.delete(state.key);
  }
}

function pauseQuotaState(state: QuotaActiveState, clearTimer: (id: unknown) => void): void {
  if (state.timer !== null && state.timer !== undefined) {
    clearTimer(state.timer);
    state.timer = null;
  }
  state.controller?.abort();
  state.detailsController?.abort();
  state.controller = null;
  state.detailsController = null;
  state.pending = false;
  state.pendingIncludedLocal = false;
  state.pendingLocalRefresh = false;
  state.detailsPending = false;
}

function clearQuotaStateData(cache: Map<string, QuotaInternalCacheEntry>, state: QuotaActiveState): void {
  state.usage = null;
  state.profile = null;
  state.accountScope = null;
  state.detailsRead = null;
  state.memory = createEmptyQuotaMemory();
  cache.delete(state.key);
}

function receiveQuotaStatus(state: QuotaActiveState, result: Record<string, unknown> | null | undefined): void {
  const cs = asRecord(result?.cacheStatus);
  const err = asRecord(cs?.error);
  const errMsg = typeof err?.message === "string" && err.message ? err.message : "";
  state.failure = errMsg ? { kind: typeof err?.kind === "string" ? err.kind : undefined, message: errMsg } : null;
  const retryAfter = typeof cs?.retryAfterMs === "number" && Number.isFinite(cs.retryAfterMs) && cs.retryAfterMs > 0 ? cs.retryAfterMs : null;
  state.retryAfterMs = retryAfter !== null ? Math.max(1_000, Math.min(QUOTA_REFRESH_MS, Math.ceil(retryAfter))) : null;
}

function hasExpiredQuotaWindow(summary: ExternalQuotaSummary | null, nowMs: number): boolean {
  return collectSummaryWindows(summary).some(win => win.resetAtMs !== null && win.resetAtMs <= nowMs);
}

// 用户要求 5h/7d 窗口到期后保持右侧直接显示并立即强制更新数据：
// 仅当存在窗口在上次检查之后刚刚跨过重置时刻（resetAtMs <= nowMs && resetAtMs > checkedAt）时跳过 60s 冷却与旧 retryAfterMs 立即发一次请求，
// 若上游仍未翻新则回落至 15s 短重试，避免死循环请求。
function justCrossedQuotaReset(summary: ExternalQuotaSummary | null, checkedAt: number, nowMs: number): boolean {
  return collectSummaryWindows(summary).some(win => win.resetAtMs !== null && win.resetAtMs <= nowMs && win.resetAtMs > checkedAt);
}

function computeQuotaRefreshDelay(state: QuotaActiveState, summary: ExternalQuotaSummary | null, nowMs: number): number {
  if (state.refreshing) {
    const hasForecast = collectSummaryWindows(summary).some(
      win => isPositiveQuotaNumber(win.estimatedTotalCostUsd) || isPositiveQuotaNumber(win.estimatedTotalTokens),
    );
    return state.tipOpen && !hasForecast ? QUOTA_FAST_FOLLOW_UP_MS : QUOTA_FOLLOW_UP_MS;
  }
  if (typeof state.retryAfterMs === "number" && Number.isFinite(state.retryAfterMs) && state.retryAfterMs > 0) {
    return Math.max(1_000, Math.min(QUOTA_REFRESH_MS, state.retryAfterMs));
  }
  if (hasExpiredQuotaWindow(summary, nowMs)) {
    return QUOTA_RESET_RETRY_MS;
  }
  return QUOTA_REFRESH_MS;
}

function computeNextQuotaScheduleDelay(state: QuotaActiveState, canRead: boolean, nowMs: number): number | null {
  const summary = parseActiveQuotaState(state, nowMs);
  const windows = collectSummaryWindows(summary);
  const deadlines: number[] = [];
  if (canRead && !state.pending) {
    deadlines.push(state.checkedAt + computeQuotaRefreshDelay(state, summary, nowMs));
  }
  const observedAtMs = typeof state.usage?.observedAtMs === "number" ? state.usage.observedAtMs : null;
  if (observedAtMs && observedAtMs + QUOTA_MAX_AGE_MS > nowMs) {
    deadlines.push(observedAtMs + QUOTA_MAX_AGE_MS);
  }
  for (const win of windows) {
    if (win.resetAtMs !== null && win.resetAtMs > nowMs) deadlines.push(win.resetAtMs);
  }
  if (!deadlines.length) return null;
  return Math.max(250, Math.min(...deadlines) - nowMs + 5);
}

function usageHasIncomingMetrics(usage: Record<string, unknown> | null): boolean {
  if (!usage) return false;
  if (asRecord(asRecord(usage.fiveHour)?.metrics) || asRecord(asRecord(usage.sevenDay)?.metrics)) return true;
  if (Array.isArray(usage.groups)) {
    return usage.groups.some(item => {
      const rec = asRecord(item);
      return Boolean(rec && (asRecord(asRecord(rec.fiveHour)?.metrics) || asRecord(asRecord(rec.sevenDay)?.metrics)));
    });
  }
  return false;
}

function applyPrimaryQuotaResponse(
  cache: Map<string, QuotaInternalCacheEntry>,
  state: QuotaActiveState,
  context: { readonly backend: "claude" | "antigravity"; readonly instanceId: string },
  result: Record<string, unknown> | null | undefined,
  nowMs: number,
): void {
  if (result?.ok !== true || result.backend !== context.backend || result.instanceId !== context.instanceId) {
    throw new Error("额度响应无效");
  }
  const cs = asRecord(result.cacheStatus);
  state.refreshing = result.refreshing === true || cs?.refreshing === true;
  const incomingScope = typeof result.accountScope === "string" && result.accountScope.trim() ? result.accountScope.trim() : null;
  const nextUsage = asRecord(result.usage);
  const nextProfile = asRecord(result.profile);
  const nextEmail = sanitizeQuotaEmail(nextProfile?.accountEmail) ?? sanitizeQuotaEmail(nextUsage?.accountEmail);
  const prevEmail = state.memory.accountEmail;
  if (
    result.invalidate === true ||
    (incomingScope !== null && state.accountScope !== null && state.accountScope !== incomingScope) ||
    (prevEmail && nextEmail && nextEmail !== prevEmail)
  ) {
    clearQuotaStateData(cache, state);
    state.detailsController?.abort();
    state.detailsController = null;
    state.detailsPending = false;
  }
  if (result.invalidate === true || incomingScope !== null) {
    state.accountScope = incomingScope;
  }
  receiveQuotaStatus(state, result);
  if (context.backend === "antigravity") {
    const profileSource = nextProfile ?? nextUsage;
    if (profileSource) state.profile = profileSource;
  } else if (nextProfile) {
    state.profile = nextProfile;
  }

  // 按 6072e9be6 恢复（LP-0311）：旧位置 assets/harness/features/composer/claude-usage.js:1131-1188；
  // 新响应不完整（如只回 7d 缺少 5h）时只能冻结同一账号上一次完整双窗口并标记 historical=true，绝不清空或拼接两次响应；
  // 非 Antigravity 收到较旧 observedAtMs 时拒绝回退已更新的额度。
  const probeSummary = nextUsage
    ? parseQuotaUsageSnapshot(
        {
          backend: state.backend,
          instanceId: state.instanceId,
          accountScope: state.accountScope,
          usage: nextUsage,
          profile: context.backend === "claude" && !nextProfile ? null : state.profile,
          refreshing: state.refreshing,
          checkedAt: nowMs,
        },
        createEmptyQuotaMemory(),
        nowMs,
      )
    : null;
  const hasValidNextWindows = collectSummaryWindows(probeSummary).length > 0;
  if (!hasValidNextWindows) {
    if (state.usage) {
      state.usage = markUsageHistorical(state.usage);
    }
    return;
  }
  // 按 6072e9be6 恢复（LP-0350）：Claude 收到新的有效 usage 且未返回 profile 时清除旧 profile，防止旧 subscriptionType 覆盖新等级或阻止隐藏。
  if (context.backend === "claude" && !nextProfile) {
    state.profile = null;
  }
  const nextObservedAt = typeof nextUsage?.observedAtMs === "number" ? nextUsage.observedAtMs : null;
  const prevObservedAt = typeof state.usage?.observedAtMs === "number" ? state.usage.observedAtMs : null;
  if (context.backend !== "antigravity" && state.usage && nextObservedAt !== null && prevObservedAt !== null && nextObservedAt < prevObservedAt) {
    return;
  }
  if (context.backend === "antigravity" && Array.isArray(nextUsage?.groups) && Array.isArray(state.usage?.groups)) {
    const mergedGroups = [...nextUsage.groups];
    for (const oldRaw of state.usage.groups) {
      const oldGroup = asRecord(oldRaw);
      const oldId = readNonEmptyString(oldGroup?.id);
      if (!oldGroup || !oldId) continue;
      const idx = mergedGroups.findIndex(item => readNonEmptyString(asRecord(item)?.id) === oldId);
      if (idx < 0) {
        mergedGroups.push({ ...oldGroup, historical: true });
      } else {
        const nextGroup = asRecord(mergedGroups[idx]);
        const oldAt = typeof oldGroup.observedAtMs === "number" ? oldGroup.observedAtMs : (prevObservedAt ?? 0);
        const newAt = typeof nextGroup?.observedAtMs === "number" ? nextGroup.observedAtMs : (nextObservedAt ?? 0);
        if (oldAt > newAt) mergedGroups[idx] = oldGroup;
      }
    }
    state.usage = { ...nextUsage, groups: mergedGroups };
  } else {
    state.usage = nextUsage;
  }
  const receivedDetails = usageHasIncomingMetrics(nextUsage);
  const parsed = parseActiveQuotaState(state, nowMs);
  const resettable = collectSummaryWindows(parsed).filter(win => win.resetAtMs !== null);
  if (
    receivedDetails &&
    context.backend === "claude" &&
    resettable.length > 0 &&
    resettable.every(win => {
      const rec = state.memory.details[win.key];
      return rec && quotaMetricsMatchWindow(rec as unknown as Record<string, unknown>, win.key, win.resetAtMs, nowMs);
    })
  ) {
    const observed = Math.min(nowMs, ...resettable.map(win => state.memory.details[win.key]?.observedAtMs ?? nowMs));
    const sig = quotaResetSignature(resettable);
    state.detailsRead = {
      signature: sig,
      checkedAt: Math.max(observed, state.detailsRead?.signature === sig ? state.detailsRead.checkedAt : 0),
    };
  }
}

function applyPrimaryQuotaFailure(cache: Map<string, QuotaInternalCacheEntry>, state: QuotaActiveState, rawError: unknown): void {
  state.refreshing = false;
  const aborted = rawError instanceof Error && rawError.name === "AbortError";
  if (!aborted) {
    receiveQuotaStatus(state, {
      cacheStatus: { error: { kind: "request_failed", message: quotaErrorMessage(rawError, "额度请求失败") } },
    });
  }
  if (isQuotaAuthFailure(rawError)) {
    clearQuotaStateData(cache, state);
  } else if (state.usage) {
    state.usage = markUsageHistorical(state.usage);
  }
}

/**
 * 按 6072e9be6 恢复（LP-0463 / LP-0464）：旧位置 assets/harness/features/composer/claude-usage.js:604-658,980-1245。
 * - 用户要求额度按账号所属实例显示；授权或实例切换后丢弃迟到响应，后台页不轮询。（LP-0463 按 6072e9be6 恢复）
 * - 用户要求仅展开时扫描本地日志；关闭、切换授权/实例后丢弃迟到结果，详情失败不影响百分比。（LP-0464 按 6072e9be6 恢复）
 */
export function createInstanceQuotaController(options: InstanceQuotaControllerOptions) {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => globalThis.setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((id: unknown) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));
  const isDocumentHidden = options.isDocumentHidden ?? (() => typeof document !== "undefined" && document.hidden === true);

  const cache = new Map<string, QuotaInternalCacheEntry>();
  let currentState: QuotaActiveState | null = null;
  let lastInput: InstanceQuotaSyncInput | null = null;
  let disposed = false;

  const emitState = (state: QuotaActiveState | null) => {
    options.onChange(state ? parseActiveQuotaState(state, now()) : null);
  };

  const scheduleNext = () => {
    const state = currentState;
    if (!state || disposed || !lastInput) return;
    if (state.timer !== null && state.timer !== undefined) {
      clearTimer(state.timer);
      state.timer = null;
    }
    const context = resolveQuotaContext(lastInput, isDocumentHidden());
    if (!context || context.key !== state.key) return;
    const delayMs = computeNextQuotaScheduleDelay(state, context.canRead, now());
    if (delayMs === null) return;
    state.timer = setTimer(() => {
      if (disposed || currentState !== state || !lastInput) return;
      state.timer = null;
      // 按 6072e9be6 恢复（LP-0137 / C2-0255）：旧位置 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:5163；
      // 刷新在途或缓存未过期期间跨过重置时刻/72h 历史过期阈值时，定时器到期必须立即重发最新历史态快照，不并发第二请求。
      emitState(state);
      sync(lastInput);
    }, delayMs);
  };

  const loadDetailsIfNeeded = () => {
    const state = currentState;
    if (!state || disposed || !lastInput || state.backend === "antigravity") return;
    const context = resolveQuotaContext(lastInput, isDocumentHidden());
    if (!state.tipOpen || !context || context.key !== state.key || !context.canRead || state.detailsPending || state.pending) return;
    const nowMs = now();
    const allWindows = collectSummaryWindows(parseActiveQuotaState(state, nowMs));
    if (!allWindows.some(win => win.resetAtMs !== null && win.resetAtMs > nowMs)) return;
    const resettable = allWindows.filter(win => win.resetAtMs !== null);
    const signature = quotaResetSignature(resettable);
    if (!resettable.length || (state.detailsRead?.signature === signature && nowMs - state.detailsRead.checkedAt < QUOTA_REFRESH_MS)) return;

    const controller = new AbortController();
    state.detailsPending = true;
    state.detailsController = controller;
    // 用户要求仅展开时扫描本地日志；关闭、切换授权/实例后丢弃迟到结果，详情失败不影响百分比。（LP-0464 按 6072e9be6 恢复）
    void options
      .requestQuota({
        backend: context.backend,
        instanceId: context.instanceId,
        threadId: context.threadId,
        includeLocal: true,
        signal: controller.signal,
      })
      .then(result => {
        if (disposed || currentState !== state || !state.tipOpen || state.detailsController !== controller || controller.signal.aborted) return;
        if (result?.ok !== true || result.backend !== context.backend || result.instanceId !== context.instanceId) {
          throw new Error("额度详情响应无效");
        }
        const incomingScope = typeof result.accountScope === "string" && result.accountScope.trim() ? result.accountScope.trim() : null;
        if ((incomingScope !== null && state.accountScope !== null && incomingScope !== state.accountScope) || result.invalidate === true) return;
        receiveQuotaStatus(state, result);
        absorbIncomingClaudeDetailMetrics(asRecord(result.usage), parseActiveQuotaState(state, now()), state.memory, now());
      })
      .catch(rawError => {
        if (disposed || currentState !== state || !state.tipOpen || state.detailsController !== controller) return;
        if (isQuotaAuthFailure(rawError)) clearQuotaStateData(cache, state);
      })
      .finally(() => {
        if (disposed || currentState !== state || state.detailsController !== controller) return;
        state.detailsPending = false;
        state.detailsController = null;
        state.detailsRead = { signature, checkedAt: now() };
        rememberQuotaState(cache, state);
        emitState(state);
        if (state.tipOpen) {
          const nextWindows = collectSummaryWindows(parseActiveQuotaState(state, now())).filter(win => win.resetAtMs !== null);
          if (quotaResetSignature(nextWindows) !== signature) loadDetailsIfNeeded();
        }
        scheduleNext();
      });
  };

  const sync = (input: InstanceQuotaSyncInput, opts?: { readonly manual?: boolean; readonly verifyAccount?: boolean }) => {
    if (disposed) return;
    lastInput = input;
    const context = resolveQuotaContext(input, isDocumentHidden());
    if (!context) {
      if (currentState) {
        rememberQuotaState(cache, currentState);
        pauseQuotaState(currentState, clearTimer);
        currentState = null;
      }
      if (!isDocumentHidden()) emitState(null);
      return;
    }
    if (currentState?.key !== context.key) {
      if (currentState) {
        rememberQuotaState(cache, currentState);
        pauseQuotaState(currentState, clearTimer);
      }
      const cached = cache.get(context.key);
      currentState = {
        key: context.key,
        owner: context.owner,
        backend: context.backend,
        instanceId: context.instanceId,
        usage: cached?.usage ?? null,
        profile: cached?.profile ?? null,
        accountScope: cached?.accountScope ?? null,
        refreshing: cached?.refreshing === true,
        retryAfterMs: cached?.retryAfterMs ?? null,
        failure: cached?.failure ?? null,
        checkedAt: cached?.checkedAt ?? 0,
        detailsRead: cached?.detailsRead ?? null,
        memory: cached?.memory ?? createEmptyQuotaMemory(),
        pending: false,
        pendingIncludedLocal: false,
        pendingLocalRefresh: false,
        controller: null,
        detailsPending: false,
        detailsController: null,
        timer: null,
        tipOpen: false,
      };
      emitState(currentState);
    }

    const state = currentState;
    if (!context.canRead) {
      pauseQuotaState(state, clearTimer);
      scheduleNext();
      return;
    }

    const manual = opts?.manual === true;
    const antigravity = context.backend === "antigravity";
    const manualFailureRetry = manual && Boolean(state.failure);
    const nowMs = now();
    const activeSummary = parseActiveQuotaState(state, nowMs);
    const crossedReset = justCrossedQuotaReset(activeSummary, state.checkedAt, nowMs);
    const delay = computeQuotaRefreshDelay(state, activeSummary, nowMs);
    const mayRead = (antigravity && manual) || manualFailureRetry || crossedReset || nowMs - state.checkedAt >= delay;
    if (antigravity && manual && state.pending && !state.pendingIncludedLocal) {
      state.pendingLocalRefresh = true;
    }

    if (mayRead && !state.pending) {
      const includeLocal = antigravity && (manual || state.tipOpen);
      state.pending = true;
      state.pendingIncludedLocal = includeLocal;
      if (includeLocal) state.pendingLocalRefresh = false;
      const controller = new AbortController();
      state.controller = controller;
      // 用户要求额度按账号所属实例显示；授权或实例切换后丢弃迟到响应，后台页不轮询。（LP-0463 按 6072e9be6 恢复）
      void options
        .requestQuota({
          backend: context.backend,
          instanceId: context.instanceId,
          threadId: context.threadId,
          ...(includeLocal ? { includeLocal: true } : {}),
          ...(manualFailureRetry ? { manualRefresh: true } : {}),
          ...(antigravity && (manual || opts?.verifyAccount) ? { verifyAccount: true } : {}),
          signal: controller.signal,
        })
        .then(result => {
          if (disposed || currentState !== state || state.controller !== controller || controller.signal.aborted) return;
          applyPrimaryQuotaResponse(cache, state, context, result, now());
        })
        .catch(rawError => {
          if (disposed || currentState !== state || state.controller !== controller) return;
          applyPrimaryQuotaFailure(cache, state, rawError);
        })
        .finally(() => {
          if (disposed || currentState !== state || state.controller !== controller) return;
          state.checkedAt = now();
          state.pending = false;
          state.pendingIncludedLocal = false;
          state.controller = null;
          rememberQuotaState(cache, state);
          emitState(state);
          const needLocalFollowUp = antigravity && state.pendingLocalRefresh && state.tipOpen && Boolean(parseActiveQuotaState(state, now()));
          state.pendingLocalRefresh = false;
          if (needLocalFollowUp && lastInput) {
            sync(lastInput, { manual: true, verifyAccount: true });
            return;
          }
          loadDetailsIfNeeded();
          scheduleNext();
        });
    }

    loadDetailsIfNeeded();
    scheduleNext();
  };

  const refresh = (opts?: { readonly manual?: boolean; readonly verifyAccount?: boolean; readonly includeLocal?: boolean; readonly tipOpen?: boolean }) => {
    if (disposed) return;
    if (opts?.tipOpen === false) {
      if (currentState) {
        currentState.tipOpen = false;
        currentState.pendingLocalRefresh = false;
        currentState.detailsController?.abort();
        currentState.detailsController = null;
        currentState.detailsPending = false;
        // 按 6072e9be6 恢复（LP-0093 C2-0238）：旧位置 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:4360-4365
        // 关闭弹层后立即按最新 tipOpen 重排定时器，避免 refreshing=true 滞留在 1.5s 快速复查而非恢复 5s 常规复查。
        scheduleNext();
      }
      return;
    }
    if (currentState && opts?.tipOpen === true) currentState.tipOpen = true;
    if (lastInput) sync(lastInput, { manual: opts?.manual === true, verifyAccount: opts?.verifyAccount === true });
  };

  // 按 6072e9be6 恢复（LP-0102）：旧位置 assets/harness/features/composer/claude-usage.js:680-690；
  // 切后台、离页或切换授权时中止在途请求与排程定时器，按需清理缓存并隐藏触发器。
  const reset = (opts?: { readonly clearCache?: boolean; readonly hideTrigger?: boolean }) => {
    if (disposed) return;
    if (currentState) {
      pauseQuotaState(currentState, clearTimer);
      if (opts?.clearCache === true) {
        clearQuotaStateData(cache, currentState);
      } else {
        rememberQuotaState(cache, currentState);
      }
      currentState = null;
    }
    if (opts?.clearCache === true) {
      cache.clear();
    }
    if (opts?.hideTrigger !== false) {
      emitState(null);
    }
  };

  const dispose = () => {
    disposed = true;
    if (currentState) {
      pauseQuotaState(currentState, clearTimer);
      currentState = null;
    }
  };

  const getDebugState = () =>
    currentState
      ? {
          key: currentState.key,
          failure: currentState.failure,
          refreshing: currentState.refreshing,
          retryAfterMs: currentState.retryAfterMs,
          tipOpen: currentState.tipOpen,
          detailsRead: currentState.detailsRead,
        }
      : null;

  return { sync, refresh, reset, dispose, getDebugState };
}

function useInstanceQuotaSummary(params: WorkspaceRootAuxParams) {
  const {
    activeBackend,
    activeInstanceId,
    authScope = "local",
    authenticated,
    capabilities,
    connected = true,
    creating,
    selectedThreadId,
    threadMeta,
    transport,
  } = params;
  const [quotaSummary, setQuotaSummary] = useState<ExternalQuotaSummary | null>(null);
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const latestInputRef = useRef<InstanceQuotaSyncInput | null>(null);
  const syncInput: InstanceQuotaSyncInput = {
    authScope,
    authenticated,
    connected,
    activeBackend,
    activeInstanceId,
    creating,
    selectedThreadId,
    capabilities,
    threadMeta,
  };
  latestInputRef.current = syncInput;

  const controllerRef = useRef<ReturnType<typeof createInstanceQuotaController> | null>(null);
  const ensureController = useCallback(() => {
    if (!controllerRef.current) {
      controllerRef.current = createInstanceQuotaController({
        requestQuota: ({ backend, instanceId, threadId, includeLocal, manualRefresh, verifyAccount, signal }) =>
          transportRef.current.request<Record<string, unknown>>("/api/read/claudeUsage", {
            method: "POST",
            body: {
              backend,
              instanceId,
              ...(threadId ? { threadId } : {}),
              ...(includeLocal ? { includeLocal: true } : {}),
              ...(manualRefresh ? { manualRefresh: true } : {}),
              ...(verifyAccount ? { verifyAccount: true } : {}),
            },
            signal,
            resourcePriority: "background",
          }),
        onChange: summary => setQuotaSummary(summary),
      });
    }
    return controllerRef.current;
  }, []);

  const loadQuota = useCallback(
    (opts?: { readonly manual?: boolean; readonly verifyAccount?: boolean; readonly includeLocal?: boolean; readonly tipOpen?: boolean }) => {
      ensureController().refresh(opts);
    },
    [ensureController],
  );

  useEffect(() => {
    ensureController().sync(syncInput);
  }, [
    activeBackend,
    activeInstanceId,
    authScope,
    authenticated,
    capabilities.antigravityUsage,
    capabilities.claudeSubscriptionUsage,
    connected,
    creating,
    ensureController,
    selectedThreadId,
    threadMeta?.viewKind,
  ]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (latestInputRef.current) ensureController().sync(latestInputRef.current);
    };
    // 按 6072e9be6 恢复（LP-0102）：旧位置 assets/harness/features/composer/claude-usage.js:680,1016
    // 响应 session-lifecycle-hooks 派发的 syncClaudeUsage / resetClaudeUsage 生命周期事件，保证后台恢复与登出重置立即生效。
    const onLifecycleSync = () => {
      if (latestInputRef.current) ensureController().sync(latestInputRef.current);
    };
    const onLifecycleReset = (ev: Event) => {
      const detail = (ev as CustomEvent<{ readonly clearCache?: boolean; readonly hideTrigger?: boolean }>).detail;
      controllerRef.current?.reset(detail);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener(ELVES_SYNC_CLAUDE_USAGE_EVENT, onLifecycleSync);
    window.addEventListener(ELVES_RESET_CLAUDE_USAGE_EVENT, onLifecycleReset);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener(ELVES_SYNC_CLAUDE_USAGE_EVENT, onLifecycleSync);
      window.removeEventListener(ELVES_RESET_CLAUDE_USAGE_EVENT, onLifecycleReset);
      controllerRef.current?.dispose();
      controllerRef.current = null;
    };
  }, [ensureController]);

  return { quotaSummary, loadQuota };
}

// 按 6072e9be6 恢复（LP-0061 C2-0400）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:4160；
// 新会话权限草稿按「授权域 + 后端 + 实例」独立存储（等价旧版 $new:<instanceId>），切换实例再切回保留各自选择且不提前提交写请求。
export function resolveDraftPermissionChoiceKey(params: {
  readonly scope: string;
  readonly backend: ConversationBackend;
  readonly instanceId: string;
}): string {
  return `${params.scope || ""}::$new:${params.backend}:${params.instanceId || ""}`;
}

/** 后台提示词优化写回前的目标会话只读判定（主/侧边面板共用单一真源，避免切到其他只读会话误取消）。 */
export function isPromptOptimizationThreadReadOnly(threadId: string, deviceReadOnly: boolean): boolean {
  const slice = useThreadLiveStore.getState().byThreadId[threadId];
  const threadRec = slice?.thread as { readonly readOnly?: boolean; readonly ownedElsewhere?: boolean; readonly sideThreadClosed?: boolean } | undefined;
  return Boolean(
    deviceReadOnly ||
      isProtocolThreadReadOnly(threadId) === true ||
      slice?.externalWriter === true ||
      threadRec?.readOnly === true ||
      threadRec?.ownedElsewhere === true ||
      threadRec?.sideThreadClosed === true,
  );
}

export function useWorkspaceRootAux(params: WorkspaceRootAuxParams): WorkspaceRootAuxState {
  const {
    ownerKey,
    authenticated,
    connected = true,
    readOnly = false,
    creating,
    selectedThreadId,
    selectedProjectId,
    activeBackend,
    activeInstanceId,
    selectedModelId = "",
    modelCatalog = null,
    rememberedNewChat = null,
    codexCreationDefaults = null,
    onRememberNewChat,
    capabilities,
    draft,
    updateDraft,
    composer,
    approval,
    transport,
    showNotice,
    saveSharedSettings,
    refreshSharedSettings,
    sharedSettingsBridge,
    sharedSettingsReady = false,
    sharedPromptOptimization,
    isAndroidContainer = false,
    authScope = "local",
    selectionVersion = 0,
    nativeConnectionVersion = 0,
    isRunning,
    threadFastMode,
    handoverPermissionMode,
    threadMeta,
    threadTurns,
    threadMissing = false,
    threadMissingChecking = false,
    onReloadThread,
    composerEditorHandleRef,
  } = params;

  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [slashItems, setSlashItems] = useState<readonly SlashAutocompleteItem[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(false);
  const [slashErrorMessage, setSlashErrorMessage] = useState("");
  const [draftFastEnabled, setDraftFastEnabled] = useState(false);
  const [threadFastOverride, setThreadFastOverride] = useState<ScopedThreadFastOverride | null>(null);
  const [fastWriteTick, setFastWriteTick] = useState(0);
  const [optViewState, setOptViewState] = useState<PromptOptimizationRunnerViewState>({ status: "idle", canUndo: false });
  const [promptOptOpenRequest, setPromptOptOpenRequest] = useState<{ readonly seq: number; readonly initialStatus: string } | null>(null);
  const promptOptOpenSeqRef = useRef(0);
  const [promptOptDefaultsState, setPromptOptDefaultsState] = useState<{
    readonly scope: string;
    readonly defaults: PromptOptimizationDefaultsSnapshot;
  } | null>(null);
  const promptOptDefaultsInflightRef = useRef<{ scope: string; promise: Promise<PromptOptimizationDefaultsSnapshot> } | null>(null);
  const rawComposerMetrics = useCurrentSessionMetrics(params);
  const threadCompactionLocked = useThreadLiveStore(state =>
    selectedThreadId ? Boolean(state.byThreadId[selectedThreadId]?.compaction?.active && !state.byThreadId[selectedThreadId]?.compaction?.completed) : false,
  );
  // 按 v0.1.3 基线还原（UIP-0167 / baseline-src metrics.js:653-690）与 6072e9be6 恢复（LP-0320 / LP-0497）：
  // 主面板与侧边面板共用弹窗下半区指标与无障碍摘要拼接（用户要求 2026-12-10）：
  // 按 turnId 从当前会话轮次记录推导工具/压缩耗时及本轮墙钟上下文，供底栏与 Token 弹窗共用。（LP-0497 按 6072e9be6 恢复）
  const composerMetrics = useMemo<ComposerMetricsSnapshot | null>(
    () =>
      enrichComposerMetricsWithTurnTimings(rawComposerMetrics as Record<string, unknown> | null, threadTurns, {
        isRunning,
        thread: threadMeta,
        compactionLocked: threadCompactionLocked,
      }) as ComposerMetricsSnapshot | null,
    [isRunning, rawComposerMetrics, threadCompactionLocked, threadMeta, threadTurns],
  );
  // 按 6072e9be6 恢复（LP-0497）：旧位置 assets/harness/features/composer/metrics.js:631-637；
  // 轮次执行期间按活跃轮次实时驱动 activeTurnDurationMs，确保底栏 Token 弹窗打开期间「本轮耗时」持续跳秒更新。
  const [activeTurnDurationNowMs, setActiveTurnDurationNowMs] = useState(() => Date.now());
  const activeTurnDurationInfo = useMemo(
    () =>
      resolveActiveTurnDurationInfo(composerMetrics as Readonly<Record<string, unknown>> | null, threadTurns, isRunning, {
        thread: threadMeta,
        compactionLocked: threadCompactionLocked,
        now: activeTurnDurationNowMs,
      }),
    [activeTurnDurationNowMs, composerMetrics, isRunning, threadCompactionLocked, threadMeta, threadTurns],
  );
  useEffect(() => {
    if (!activeTurnDurationInfo?.live || !connected) return;
    setActiveTurnDurationNowMs(Date.now());
    const timer = globalThis.setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) {
        setActiveTurnDurationNowMs(Date.now());
      }
    }, 1000);
    return () => globalThis.clearInterval(timer);
  }, [activeTurnDurationInfo?.live, connected]);
  const activeTurnDurationMs = activeTurnDurationInfo?.durationMs ?? null;
  const { quotaSummary, loadQuota } = useInstanceQuotaSummary(params);
  const [editingQueued, setEditingQueued] = useState(false);
  const [withdrawingQueued, setWithdrawingQueued] = useState(false);
  const withdrawingQueuedRef = useRef(false);
  const selectedThreadIdRef = useRef(selectedThreadId);
  selectedThreadIdRef.current = selectedThreadId;

  // 按 6072e9be6 恢复（LP-0064）：启动恢复时自动清理历史遗留 IndexedDB queue-edit 与 queue-edit-ended 记录及 sessionStorage 旧提示。
  useEffect(() => {
    if (!authenticated || !authScope) return;
    let deviceId = "";
    try {
      const parsed = JSON.parse(authScope);
      if (Array.isArray(parsed) && typeof parsed[0] === "string") deviceId = parsed[0];
    } catch {
      deviceId = authScope;
    }
    void cleanupLegacyQueuedEditStorage({
      scope: authScope,
      deviceId,
      recoveryStore,
      sessionStorage: typeof sessionStorage !== "undefined" ? sessionStorage : null,
    }).catch(() => {});
  }, [authScope, authenticated]);
  const [queueInsertBeforeIds, setQueueInsertBeforeIds] = useState<readonly string[]>([]);
  const draftRef = useRef(params.draft);
  draftRef.current = params.draft;
  const queueInsertBeforeIdsRef = useRef(queueInsertBeforeIds);
  queueInsertBeforeIdsRef.current = queueInsertBeforeIds;
  const [permissionCatalogs, setPermissionCatalogs] = useState<Readonly<Record<string, PermissionCatalogEntry>>>({});
  const [draftPermissionChoices, setDraftPermissionChoices] = useState<Readonly<Record<string, string>>>({});
  const [threadPermissionOverride, setThreadPermissionOverride] = useState<ScopedThreadPermissionOverride | null>(null);
  const [permissionSaveTick, setPermissionSaveTick] = useState(0);
  const codexGlobalSkillsRef = useRef<{ scope: string; items: readonly SlashAutocompleteItem[] }>({ scope: "", items: [] });

  const sessionPermissionsEnabled = capabilities.sessionPermissions === true;
  const codexSessionDefaultsEnabled = capabilities.codexSessionDefaults === true;
  // 用户要求（P0-3）：新建会话刚切入、首个 /api/read/thread 尚未返回期间，临时回退使用创建交接快照的 permissionMode，
  // 避免左下角权限按钮闪回默认「询问确认」；服务端 threadMeta?.permissionMode 到达后立即以服务端真值为准。
  const threadPermissionMode = readNonEmptyString(threadMeta?.permissionMode) ?? readNonEmptyString(handoverPermissionMode);
  const threadNativeSettings = asRecord(threadMeta?.nativeSettings);
  const threadNativePermissionMode = readNonEmptyString(threadNativeSettings?.permissionMode) ?? null;

  const authScopeRef = useRef(authScope);
  authScopeRef.current = authScope;
  const composerRef = useRef(composer);
  composerRef.current = composer;
  const showNoticeRef = useRef(showNotice);
  showNoticeRef.current = showNotice;
  const permissionCatalogCtrlRef = useRef<ReturnType<typeof createPermissionCatalogController> | null>(null);
  if (!permissionCatalogCtrlRef.current) {
    permissionCatalogCtrlRef.current = createPermissionCatalogController({
      getScope: () => authScopeRef.current,
      loadPermissions: (id, signal) => composerRef.current.loadPermissions(id, signal),
      onNotice: (msg, isErr) => showNoticeRef.current(msg, isErr),
      onChange: nextCatalogs => setPermissionCatalogs(nextCatalogs),
    });
  }
  useEffect(() => {
    return () => {
      permissionCatalogCtrlRef.current?.dispose();
      permissionCatalogCtrlRef.current = null;
    };
  }, []);

  // 按 6072e9be6 恢复（LP-0171）：旧位置 assets/harness/features/composer/permissions.js:39-86,128-135；
  // 自动同步按实例读取 Claude/AGY 权限目录，回包校验不匹配则报错并缓存错误阻止循环重读，仅点击/键盘显式打开时跳过错误缓存重读。
  useEffect(() => {
    if (!authenticated || !sessionPermissionsEnabled || !activeInstanceId) return;
    if (activeBackend !== "claude" && activeBackend !== "antigravity") return;
    void permissionCatalogCtrlRef.current?.load(activeInstanceId, { explicit: false });
  }, [activeBackend, activeInstanceId, authScope, authenticated, sessionPermissionsEnabled]);

  const onPermissionOpenIntent = useCallback(() => {
    if (!authenticated || !sessionPermissionsEnabled || !activeInstanceId) return;
    if (activeBackend !== "claude" && activeBackend !== "antigravity") return;
    void permissionCatalogCtrlRef.current?.load(activeInstanceId, { explicit: true });
  }, [activeBackend, activeInstanceId, authenticated, sessionPermissionsEnabled]);

  const activePermissionCatalog = useMemo(() => {
    const entry = activeInstanceId ? permissionCatalogs[activeInstanceId] : undefined;
    return entry && entry.scope === authScope ? entry : null;
  }, [activeInstanceId, authScope, permissionCatalogs]);

  // 切换授权域清理新建草稿临时选择、会话权限/Fast 乐观覆盖与提示词优化默认模板缓存及跨会话优化注册表（不携带新凭据发取消），切换会话清理原会话临时覆盖。
  const prevAuthScopeRef = useRef(authScope);
  useEffect(() => {
    setDraftPermissionChoices({});
    setDraftFastEnabled(false);
    setThreadPermissionOverride(null);
    setThreadFastOverride(null);
    setPromptOptDefaultsState(null);
    promptOptDefaultsInflightRef.current = null;
    if (prevAuthScopeRef.current !== authScope) {
      prevAuthScopeRef.current = authScope;
      clearPromptOptimizations({ notifyServer: false });
    }
  }, [authScope]);
  useEffect(() => {
    setThreadPermissionOverride(null);
    setThreadFastOverride(null);
  }, [selectedThreadId]);
  // 按 6072e9be6 恢复（LP-0179）：旧位置 scripts/harness-ui-state/09-claude-codex-history-models.case.mjs:5568-5660；
  // 慢回执清理新建会话已提交草稿时同步清除 draftPermissionChoice，防止显式权限选择残留阻止编辑框归零。
  useEffect(() => {
    const onClearSubmitted = (ev: Event) => {
      const detail = (ev as CustomEvent<{ readonly key?: string }>).detail;
      if (!detail || detail.key === "$new") {
        setDraftPermissionChoices({});
      }
    };
    window.addEventListener("elves:clear-submitted-draft", onClearSubmitted);
    return () => {
      window.removeEventListener("elves:clear-submitted-draft", onClearSubmitted);
    };
  }, []);
  // 设置页读取或主动保存实例默认权限后同步刷新会话区权限目录缓存；主动保存（resetNewChatChoice=true）时一并移除该实例新建页临时权限覆盖。
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPermCatalogUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<InstancePermissionCatalogUpdatedDetail>).detail;
      const targetId = typeof detail?.instanceId === "string" ? detail.instanceId.trim() : "";
      if (!targetId) return;
      permissionCatalogCtrlRef.current?.remember(targetId, detail.result);
      if (detail.resetNewChatChoice === true) {
        setDraftPermissionChoices(prev => {
          const suffix = `:${targetId}`;
          const nextEntries = Object.entries(prev).filter(([k]) => !k.endsWith(suffix));
          return nextEntries.length === Object.keys(prev).length ? prev : Object.fromEntries(nextEntries);
        });
      }
    };
    window.addEventListener(ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT, onPermCatalogUpdated);
    return () => {
      window.removeEventListener(ELVES_INSTANCE_PERMISSION_CATALOG_UPDATED_EVENT, onPermCatalogUpdated);
    };
  }, []);

  const currentDraftPermissionKey = resolveDraftPermissionChoiceKey({
    scope: authScope,
    backend: activeBackend,
    instanceId: activeInstanceId,
  });
  const activeDraftPermission = creating ? (draftPermissionChoices[currentDraftPermissionKey] ?? null) : null;

  // 按 v0.1.3 基线还原（UIP-0107 / UIP-0214 / new-chat-settings.js:120-161, permissions.js:84-109）：
  // 新建 Codex 会话优先采用 /api/read/newSessionDefaults 与共享记忆（桌面“完全访问”85px、深色 rgb(227,179,94) / 浅色 rgb(157,105,10)，手机纯图标同源着色）；
  // 已有 Claude 会话未显式保存权限或值为 configured 时，优先回退读取 threadMeta.nativeSettings.permissionMode。
  const rawThreadPermRev =
    typeof threadMeta?.permissionRevision === "number" && Number.isSafeInteger(threadMeta.permissionRevision)
      ? (threadMeta.permissionRevision as number)
      : null;
  // 当服务端 threadMeta 权限已追平、revision 已被其他端/原生事件推进超越覆写基准或授权域切换时，自动让权服务端真值。
  const threadOverridePermissionMode = resolveScopedThreadPermissionOverride({
    authScope,
    selectedThreadId,
    override: threadPermissionOverride,
    serverPermissionMode: readNonEmptyString(threadMeta?.permissionMode) ?? null,
    serverPermissionRevision: rawThreadPermRev,
  });
  const permissionMode = useMemo(() => {
    if (creating) {
      return resolveNewChatPermissionMode(
        activeBackend,
        codexSessionDefaultsEnabled,
        activeDraftPermission,
        rememberedNewChat?.permissionMode,
        codexCreationDefaults,
        activePermissionCatalog?.modes ?? [],
        activePermissionCatalog?.defaultMode ?? "",
      );
    }
    return resolveExistingThreadPermissionMode({
      backend: activeBackend,
      overrideMode: threadOverridePermissionMode,
      threadPermissionMode,
      nativePermissionMode: threadNativePermissionMode,
      catalogDefaultMode: activePermissionCatalog?.defaultMode,
    });
  }, [
    activeBackend,
    activeDraftPermission,
    activePermissionCatalog?.defaultMode,
    activePermissionCatalog?.modes,
    codexCreationDefaults,
    codexSessionDefaultsEnabled,
    creating,
    rememberedNewChat?.permissionMode,
    threadNativePermissionMode,
    threadOverridePermissionMode,
    threadPermissionMode,
  ]);

  const permissionDerived = useMemo(() => {
    const runtimeModes = readStringArray(threadMeta?.permissionModes);
    const nativePermission = threadNativePermissionMode;
    const changesObj = asRecord(threadNativeSettings?.changes);
    const changeRec = asRecord(changesObj?.permissionMode);

    let supportedModes: readonly string[] | null = null;
    if (activeBackend === "codex") {
      supportedModes = creating && codexSessionDefaultsEnabled ? (codexCreationDefaults?.permissionModes ?? null) : null;
    } else if (activeBackend === "antigravity") {
      supportedModes = !creating && runtimeModes ? runtimeModes : activePermissionCatalog?.modes.length ? activePermissionCatalog.modes : null;
    } else if (activeBackend === "claude") {
      // 按 6072e9be6 恢复（LP-0171）：旧位置 assets/harness/features/composer/permissions.js:144-157；
      // Claude 权限目录未就绪或读取失败时保持空数组 []（不得退化为 null 冒充支持全部 5 项模式）。
      const catalogModes = activePermissionCatalog?.modes ?? [];
      if (!creating && catalogModes.length > 0) {
        const effectiveRuntime = runtimeModes ?? ["default", "manual", "acceptEdits", "plan"];
        const instanceAllowsBypass = activePermissionCatalog?.defaultMode === "bypassPermissions";
        supportedModes = catalogModes.filter(
          mode =>
            effectiveRuntime.includes(mode) ||
            (instanceAllowsBypass && mode === "bypassPermissions") ||
            ((mode === "default" || mode === "manual") && effectiveRuntime.some(v => v === "default" || v === "manual")),
        );
      } else {
        supportedModes = catalogModes;
      }
    }

    const allowBypass =
      activeBackend !== "claude"
        ? true
        : !supportedModes
          ? true
          : supportedModes.includes("bypassPermissions") || activePermissionCatalog?.defaultMode === "bypassPermissions";

    const requestedMode = threadOverridePermissionMode ?? threadPermissionMode ?? "";
    const desiredPermission = requestedMode === "configured" ? activePermissionCatalog?.defaultMode || null : permissionMode || null;
    // 用户要求（P1 方案 A）：Antigravity 运行中切入/切出无限制模式与 Claude 共用待生效状态机，
    // 仅在存在 pending 变更记录且当前原生权限尚未达到目标模式时判定为待生效。
    const isPending =
      !creating &&
      Boolean(requestedMode) &&
      readNonEmptyString(changeRec?.requested) === requestedMode &&
      readNonEmptyString(changeRec?.state) === "pending" &&
      (activeBackend === "claude"
        ? !sameClaudePermissionMode(nativePermission, desiredPermission)
        : activeBackend === "antigravity"
          ? Boolean(nativePermission) && nativePermission !== requestedMode
          : false);

    return {
      supportedPermissionModes: supportedModes,
      allowBypassPermission: allowBypass,
      permissionPendingMode: isPending ? requestedMode : null,
      permissionEffectiveMode: isPending ? nativePermission : null,
      permissionPendingReason: isPending ? (readNonEmptyString(changeRec?.reason) ?? null) : null,
      permissionCatalogError: activePermissionCatalog?.error ?? null,
    };
  }, [
    activeBackend,
    activePermissionCatalog,
    codexCreationDefaults?.permissionModes,
    codexSessionDefaultsEnabled,
    creating,
    permissionMode,
    threadMeta?.permissionModes,
    threadNativePermissionMode,
    threadNativeSettings?.changes,
    threadOverridePermissionMode,
    threadPermissionMode,
  ]);

  // 按 6072e9be6 恢复（LP-0177）：向主提交链路显式区分草稿显式/旧草稿权限与界面展示默认权限，避免将 Claude 实例默认展示值误传为覆盖。
  const explicitDraftPermissionMode = creating
    ? (activeDraftPermission ?? (draft.permissionMode && (!draft.permissionBackend || draft.permissionBackend === activeBackend) ? draft.permissionMode : null))
    : null;
  const hasExplicitNewChatPermissionChoice =
    Boolean(explicitDraftPermissionMode) ||
    Boolean(rememberedNewChat?.permissionMode && isKnownPermissionMode(activeBackend, rememberedNewChat.permissionMode));

  const permissionContextRef = useRef({
    authScope,
    backend: activeBackend,
    instanceId: activeInstanceId,
    creating,
    threadId: selectedThreadId,
    currentMode: permissionMode,
    threadPermissionRevision: rawThreadPermRev,
    hasExplicitNewChatChoice: hasExplicitNewChatPermissionChoice,
    draft,
    updateDraft,
    composer,
    onRememberNewChat,
    showNotice,
  });
  permissionContextRef.current = {
    authScope,
    backend: activeBackend,
    instanceId: activeInstanceId,
    creating,
    threadId: selectedThreadId,
    currentMode: permissionMode,
    threadPermissionRevision: rawThreadPermRev,
    hasExplicitNewChatChoice: hasExplicitNewChatPermissionChoice,
    draft,
    updateDraft,
    composer,
    onRememberNewChat,
    showNotice,
  };
  const permissionCtrlRef = useRef<ReturnType<typeof createPermissionModeController> | null>(null);
  if (!permissionCtrlRef.current) {
    permissionCtrlRef.current = createPermissionModeController({
      getContext: () => ({
        authScope: permissionContextRef.current.authScope,
        backend: permissionContextRef.current.backend,
        instanceId: permissionContextRef.current.instanceId,
        creating: permissionContextRef.current.creating,
        threadId: permissionContextRef.current.threadId,
        currentMode: permissionContextRef.current.currentMode,
        hasExplicitNewChatChoice: permissionContextRef.current.hasExplicitNewChatChoice,
      }),
      persistNewChatDraftPermission: patch => {
        const cur = permissionContextRef.current;
        const choiceKey = resolveDraftPermissionChoiceKey({ scope: cur.authScope, backend: cur.backend, instanceId: cur.instanceId });
        setDraftPermissionChoices(prev => ({ ...prev, [choiceKey]: patch.permissionMode }));
        cur.updateDraft(prev => ({ ...prev, permissionMode: patch.permissionMode, permissionBackend: patch.permissionBackend }));
        void cur.composer.saveDraft(null, { ...cur.draft, permissionMode: patch.permissionMode, permissionBackend: patch.permissionBackend }).catch(() => {});
      },
      rememberNewChat: patch => permissionContextRef.current.onRememberNewChat?.(patch),
      setThreadPermissionMode: (threadId, instanceId, mode) => permissionContextRef.current.composer.setThreadPermissionMode(threadId, instanceId, mode),
      onConfirmedThreadPermission: (threadId, mode, confirmedRevision) => {
        const curMetaRev =
          typeof permissionContextRef.current.threadPermissionRevision === "number" ? permissionContextRef.current.threadPermissionRevision : null;
        const baseRevision = typeof confirmedRevision === "number" && Number.isSafeInteger(confirmedRevision) ? confirmedRevision : curMetaRev;
        setThreadPermissionOverride({ scope: permissionContextRef.current.authScope, threadId, mode, baseRevision });
      },
      onSavingChange: () => setPermissionSaveTick(v => v + 1),
      showNotice: (msg, isErr) => permissionContextRef.current.showNotice(msg, isErr),
    });
  }
  const permissionSaving = useMemo(
    () => Boolean(!creating && selectedThreadId && permissionCtrlRef.current?.isSaving(selectedThreadId)),
    [creating, permissionSaveTick, selectedThreadId],
  );
  // 按 6072e9be6 恢复（LP-0178）：旧位置 assets/harness/features/session/related.js:1210；
  // 暴露在途主会话权限保存等待句柄，供新建侧边会话在权限保存完成且身份未变更后才派发创建请求。
  const awaitPermissionWrite = useCallback(
    (threadId: string | null | undefined, expectedScope?: string) => permissionCtrlRef.current?.awaitWrite(threadId, expectedScope) ?? Promise.resolve(true),
    [],
  );
  const onPermissionModeChange = useCallback((nextMode: string) => {
    if (!nextMode) return;
    void permissionCtrlRef.current?.change(nextMode);
  }, []);

  // N-06：新建会话切换项目时拉取当前项目 Git 分支（LP-0501 / LP-0172 按 6072e9be6 恢复：读取占位、15s 缓存与定时轮询、AbortController 与授权/连接代次/选择隔离）
  const branchSelectionTokenRef = useRef(0);
  const prevBranchTargetRef = useRef<{ creating: boolean; projectId: string | null }>({ creating, projectId: selectedProjectId });
  if (
    shouldBumpNewChatBranchSelectionToken({
      prevCreating: prevBranchTargetRef.current.creating,
      nextCreating: creating,
      prevProjectId: prevBranchTargetRef.current.projectId,
      nextProjectId: selectedProjectId,
    })
  ) {
    branchSelectionTokenRef.current += 1;
  }
  prevBranchTargetRef.current = { creating, projectId: selectedProjectId };
  const branchContextRef = useRef<NewChatBranchContext>({
    authenticated,
    creating,
    projectId: selectedProjectId,
    authScope,
    nativeConnectionVersion,
    selectionToken: branchSelectionTokenRef.current,
  });
  branchContextRef.current = {
    authenticated,
    creating,
    projectId: selectedProjectId,
    authScope,
    nativeConnectionVersion,
    selectionToken: branchSelectionTokenRef.current,
  };
  const branchTransportRef = useRef(transport);
  branchTransportRef.current = transport;
  const branchCtrlRef = useRef<ReturnType<typeof createNewChatBranchController> | null>(null);
  if (!branchCtrlRef.current) {
    branchCtrlRef.current = createNewChatBranchController({
      getContext: () => branchContextRef.current,
      requestWorkspaceContext: (payload, signal) =>
        branchTransportRef.current.request<Record<string, unknown>>("/api/workspace/context", { method: "POST", body: payload, signal }),
      onChange: next => setGitBranch(next.label),
    });
  }
  const branchPollerRef = useRef<ReturnType<typeof createNewChatBranchPoller> | null>(null);
  if (!branchPollerRef.current) {
    branchPollerRef.current = createNewChatBranchPoller({
      onTick: () => void branchCtrlRef.current?.refresh(),
    });
  }
  useEffect(() => {
    void branchCtrlRef.current?.refresh();
    branchPollerRef.current?.sync(Boolean(authenticated && creating && selectedProjectId));
  }, [authenticated, authScope, creating, nativeConnectionVersion, selectedProjectId]);
  // 按 6072e9be6 恢复（LP-0473）：旧位置 assets/harness/features/composer/new-chat.js:58-61；
  // 同项目重选或显式刷新新建分支时立即重读 Git 分支信息。
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onRefreshBranch = () => {
      void branchCtrlRef.current?.refresh();
    };
    window.addEventListener("elves:refresh-new-chat-branch", onRefreshBranch);
    return () => {
      window.removeEventListener("elves:refresh-new-chat-branch", onRefreshBranch);
    };
  }, []);
  useEffect(() => {
    return () => {
      branchPollerRef.current?.dispose();
      branchCtrlRef.current?.dispose();
    };
  }, []);

  // 用户要求修复 POST /api/read/skills 返回 400（UIP-0067 / UIP-0238 / UIP-0301）：
  // 仅在目标上下文满足后端契约且归属实例确认后请求 Skills 目录；Codex 无项目新建态复用同授权域已缓存全局 Skills。
  const threadMetaId = readNonEmptyString(threadMeta?.id) ?? "";
  const threadMetaInstanceId = readNonEmptyString(threadMeta?.instanceId) ?? "";
  const threadMetaCwd = readNonEmptyString(threadMeta?.cwd) ?? "";
  const threadMetaViewKind = readNonEmptyString(threadMeta?.viewKind) ?? "";
  const threadMetaSideClosed = threadMeta?.sideThreadClosed === true;
  const threadMetaSideExpired = threadMeta?.sideThreadExpired === true;
  const threadMetaSideIdleReleased = threadMeta?.sideIdleReleased === true;
  // 按 6072e9be6 恢复（LP-0162）：透传 threadMeta.ephemeral，避免持久侧边（ephemeral === false）被误判过期阻断 Skills 加载。
  const threadMetaEphemeral = typeof threadMeta?.ephemeral === "boolean" ? threadMeta.ephemeral : undefined;
  const claudeSessionsCap = capabilities.claudeSessions === true;
  const antigravitySessionsCap = capabilities.antigravitySessions === true;

  // 按 6072e9be6 恢复（LP-0006 / LP-0722）：订阅 __invalidated__ 失效通知，触发当前会话强制重拉 /api/read/skills。
  const [skillInvalidationRev, setSkillInvalidationRev] = useState(0);
  const lastLoadedInvalidationRevRef = useRef(0);
  useEffect(
    () =>
      composer.catalog.subscribeSkillCatalog(event => {
        if (event.scopeKey === "__invalidated__") {
          setSkillInvalidationRev(v => v + 1);
        }
      }),
    [composer],
  );

  useEffect(() => {
    const baseTarget = resolveWorkspaceSkillsLoadParams({
      authenticated,
      creating,
      selectedThreadId,
      selectedProjectId,
      activeBackend,
      activeInstanceId,
      capabilities: { claudeSessions: claudeSessionsCap, antigravitySessions: antigravitySessionsCap },
      // 按 6072e9be6 恢复（LP-0027）：已找不到或核查缺失中的会话禁止后台预热 Skills。
      threadMissing: threadMissing,
      threadMissingChecking: threadMissingChecking,
      threadMeta: threadMetaId
        ? {
            id: threadMetaId,
            instanceId: threadMetaInstanceId || undefined,
            viewKind: threadMetaViewKind || undefined,
            ephemeral: threadMetaEphemeral,
            sideThreadClosed: threadMetaSideClosed,
            sideThreadExpired: threadMetaSideExpired,
            sideIdleReleased: threadMetaSideIdleReleased,
          }
        : null,
    });
    if (!baseTarget) {
      setLoadingSkills(false);
      setSlashErrorMessage("");
      const isCodexProjectlessCreate = authenticated && creating && !readNonEmptyString(selectedProjectId) && activeBackend === "codex";
      if (isCodexProjectlessCreate && codexGlobalSkillsRef.current.scope === authScope) {
        setSlashItems(codexGlobalSkillsRef.current.items);
      } else {
        setSlashItems([]);
      }
      return;
    }
    const forceFromInvalidation = skillInvalidationRev !== lastLoadedInvalidationRevRef.current;
    lastLoadedInvalidationRevRef.current = skillInvalidationRev;
    const target = {
      ...baseTarget,
      ...(threadMetaCwd ? { cwd: threadMetaCwd } : {}),
      ...(forceFromInvalidation ? { forceReload: true, background: false } : {}),
    };
    let cancelled = false;
    setLoadingSkills(true);
    setSlashErrorMessage("");
    void composer
      .loadSkills(target)
      .then(snap => {
        if (cancelled) return;
        const rawSkills = snap.skills ?? [];
        if (target.backend === "codex") {
          codexGlobalSkillsRef.current = { scope: authScope, items: mapSkillCatalogToSlashItems(extractCodexGlobalSkills(rawSkills), "codex") };
        }
        setSlashItems(mapSkillCatalogToSlashItems(rawSkills, target.backend));
        setSlashErrorMessage("");
      })
      .catch(error => {
        if (!cancelled) {
          // 按 6072e9be6 恢复（LP-0210）：旧位置 session-menu-controller.js:1839，Skill 读取失败时保留错误文案供斜杠菜单顶部提示，不隐藏底部内置命令。
          setSlashItems([]);
          setSlashErrorMessage(error instanceof Error && error.message ? error.message : "读取 Skill 列表失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSkills(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeBackend,
    activeInstanceId,
    antigravitySessionsCap,
    authScope,
    authenticated,
    claudeSessionsCap,
    composer,
    creating,
    selectedProjectId,
    selectedThreadId,
    skillInvalidationRev,
    threadMetaCwd,
    threadMetaId,
    threadMetaInstanceId,
    threadMetaSideClosed,
    threadMetaSideExpired,
    threadMetaSideIdleReleased,
    threadMetaViewKind,
    threadMissing,
    threadMissingChecking,
  ]);

  // UI-026：按当前会话或新建目标键隔离读取活动态与待确认回执，防止后台其他会话在途写令牌串锁当前视图 Fast 开关。
  const auxTargetKey = useMemo(
    () =>
      buildReceiptTargetKey(
        creating ? { creating: true, backend: activeBackend, instanceId: activeInstanceId, projectId: selectedProjectId } : { threadId: selectedThreadId },
      ),
    [activeBackend, activeInstanceId, creating, selectedProjectId, selectedThreadId],
  );
  const auxTargetActivity = useReceiptStore(state => state.getActivityForTarget(ownerKey, auxTargetKey));
  const auxTargetPending = useReceiptStore(state => state.getPendingForTarget(ownerKey, auxTargetKey));
  const fastBusySending = Boolean(auxTargetActivity.sending || auxTargetActivity.busy);
  const fastHasPendingReceipt = Boolean(auxTargetPending && auxTargetPending.state !== "failed");

  const fastContextRef = useRef({
    authScope,
    backend: activeBackend,
    instanceId: activeInstanceId,
    creating,
    threadId: selectedThreadId,
    modelId: selectedModelId,
    selectionVersion,
    nativeConnectionVersion,
    busySending: fastBusySending,
    hasPendingReceipt: fastHasPendingReceipt,
    draft,
    updateDraft,
    composer,
    onReloadThread,
    showNotice,
  });
  fastContextRef.current = {
    authScope,
    backend: activeBackend,
    instanceId: activeInstanceId,
    creating,
    threadId: selectedThreadId,
    modelId: selectedModelId,
    selectionVersion,
    nativeConnectionVersion,
    busySending: fastBusySending,
    hasPendingReceipt: fastHasPendingReceipt,
    draft,
    updateDraft,
    composer,
    onReloadThread,
    showNotice,
  };
  const fastCtrlRef = useRef<ReturnType<typeof createFastModeController> | null>(null);
  if (!fastCtrlRef.current) {
    fastCtrlRef.current = createFastModeController({
      getContext: () => ({
        authScope: fastContextRef.current.authScope,
        backend: fastContextRef.current.backend,
        instanceId: fastContextRef.current.instanceId,
        creating: fastContextRef.current.creating,
        threadId: fastContextRef.current.threadId,
        modelId: fastContextRef.current.modelId,
        nativeConnectionVersion: fastContextRef.current.nativeConnectionVersion,
        busySending: fastContextRef.current.busySending,
        hasPendingReceipt: fastContextRef.current.hasPendingReceipt,
      }),
      setFastMode: (threadId, enabled, extra) => fastContextRef.current.composer.setFastMode(threadId, enabled, extra),
      onPersistDraftFast: enabled => {
        const cur = fastContextRef.current;
        setDraftFastEnabled(enabled);
        cur.updateDraft(prev => ({ ...prev, draftFastMode: enabled }));
        void cur.composer.saveDraft(null, { ...cur.draft, draftFastMode: enabled }).catch(() => {});
      },
      onApplyThreadFast: (threadId, enabled) => setThreadFastOverride({ scope: fastContextRef.current.authScope, threadId, enabled }),
      onReloadModels: async forceReload => {
        const cur = fastContextRef.current;
        await cur.composer.loadModels({
          backend: cur.backend,
          instanceId: cur.instanceId,
          threadId: cur.creating ? undefined : (cur.threadId ?? undefined),
          forceReload,
        });
      },
      onReloadThread: async threadId => {
        await fastContextRef.current.onReloadThread?.(threadId);
      },
      onWritingChange: () => setFastWriteTick(v => v + 1),
      showNotice: (msg, isErr) => fastContextRef.current.showNotice(msg, isErr),
    });
  }

  const effectiveFastPreference = creating
    ? draftFastEnabled
    : resolveScopedThreadFastOverride({
        authScope,
        selectedThreadId,
        override: threadFastOverride,
        fallback: threadFastMode,
      });

  const currentFastOwner = JSON.stringify([authScope, activeInstanceId, nativeConnectionVersion]);
  const fastLoading = useMemo(
    () => Boolean(fastCtrlRef.current?.isWritingForCurrent()),
    [activeInstanceId, authScope, creating, fastWriteTick, nativeConnectionVersion, selectedThreadId],
  );

  const fastView = useMemo(
    () =>
      resolveComposerFastModeView({
        capabilities,
        backend: activeBackend,
        creating,
        selectedThreadId,
        selectedModelId,
        modelCatalog,
        fastOwner: currentFastOwner,
        preference: effectiveFastPreference,
        writing: fastLoading,
        connected,
        readOnly,
        busySending: fastBusySending,
        hasPendingReceipt: fastHasPendingReceipt,
      }),
    [
      activeBackend,
      capabilities,
      connected,
      creating,
      currentFastOwner,
      effectiveFastPreference,
      fastBusySending,
      fastHasPendingReceipt,
      fastLoading,
      modelCatalog,
      readOnly,
      selectedModelId,
      selectedThreadId,
    ],
  );

  // 按 v0.1.3 基线还原（UIP-0109）与 6072e9be6 恢复（LP-0500 / LP-0538 / LP-0539）：
  // 经 createFastModeController 按会话 prefKey 隔离写入锁、校验上下文防串扰、新建持久化到草稿、失败后强刷模型目录与重载当前会话。
  const onToggleFastMode = useCallback(
    (nextEnabled: boolean) => {
      if (!fastView.state || fastView.state.disabled || fastLoading) return;
      void fastCtrlRef.current?.toggle({ nextEnabled, supported: fastView.supported, canDisable: fastView.canDisable });
    },
    [fastLoading, fastView.canDisable, fastView.state, fastView.supported],
  );

  const [editingQueuedId, setEditingQueuedId] = useState<string | null>(null);
  const promptOptContextRef = useRef({
    authScope,
    authenticated,
    composerEditorHandleRef,
    isDraftRebinding: params.isDraftRebinding,
    creating,
    selectedThreadId,
    editingQueuedId,
    draft,
    updateDraft,
    composer,
    readOnly,
    deviceReadOnly: params.deviceReadOnly,
    deviceId: params.deviceId,
    isThreadDeleted: params.isThreadDeleted,
    isThreadReadOnly: params.isThreadReadOnly,
    hasPendingReceiptForThread: params.hasPendingReceiptForThread,
    getActiveTargetKey: params.getActiveTargetKey,
    isAndroidContainer,
    supported: capabilities.promptOptimization === true,
    settingsSupported: capabilities.promptOptimizationSettings === true,
    showNotice,
  });
  promptOptContextRef.current = {
    authenticated,
    composerEditorHandleRef,
    isDraftRebinding: params.isDraftRebinding,
    authScope,
    creating,
    selectedThreadId,
    editingQueuedId,
    draft,
    updateDraft,
    composer,
    readOnly,
    deviceReadOnly: params.deviceReadOnly,
    deviceId: params.deviceId,
    isThreadDeleted: params.isThreadDeleted,
    isThreadReadOnly: params.isThreadReadOnly,
    hasPendingReceiptForThread: params.hasPendingReceiptForThread,
    getActiveTargetKey: params.getActiveTargetKey,
    isAndroidContainer,
    supported: capabilities.promptOptimization === true,
    settingsSupported: capabilities.promptOptimizationSettings === true,
    showNotice,
  };

  const promptOptRunnerRef = useRef<ReturnType<typeof createPromptOptimizationRunner> | null>(null);
  if (!promptOptRunnerRef.current) {
    promptOptRunnerRef.current = createPromptOptimizationRunner({
      // 按 6072e9be6 恢复（LP-0113）：旧位置 assets/harness/features/composer/session-composer.js:159 & session-send-controller.js:313-320,832-835；
      // 主面板提示词优化显式透传 paneKind/paneId 与 canTakeFocus，双面板同屏异步优化完成绝不抢走侧边输入框焦点与非折叠选区。
      paneKind: "main",
      paneId: "main-pane",
      isPaneVisible: () => promptOptContextRef.current.authenticated && isWorkspaceVisible() === true,
      isSurfaceVisible: () =>
        promptOptContextRef.current.authenticated && isWorkspaceVisible() === true && (typeof document === "undefined" || !document.hidden),
      canTakeFocus: () =>
        canMainPromptOptimizationTakeFocus({
          authenticated: promptOptContextRef.current.authenticated,
          promptElement: promptOptContextRef.current.composerEditorHandleRef?.current ?? getMainConversationPane()?.refs?.prompt ?? null,
        }),
      onAfterApplied: ({ focus }) => {
        // 按 6072e9be6 恢复（LP-0107）：应用优化或恢复原文后广播通知输入区清除旧斜杠抑制状态。
        if (typeof window !== "undefined" && typeof CustomEvent === "function") {
          window.dispatchEvent(new CustomEvent("elves:prompt-optimization-applied", { detail: { text: promptOptContextRef.current.draft.text } }));
        }
        if (!focus) return;
        const editor = promptOptContextRef.current.composerEditorHandleRef?.current;
        if (editor && typeof editor.focus === "function") {
          editor.focus();
        }
      },
      getOwnerScope: () => promptOptContextRef.current.authScope,
      getDeviceId: () => promptOptContextRef.current.deviceId ?? null,
      getActiveDraftKey: () => (promptOptContextRef.current.creating ? NEW_CHAT_DRAFT_KEY : (promptOptContextRef.current.selectedThreadId ?? null)),
      getActiveQueuedEditId: () => promptOptContextRef.current.editingQueuedId,
      isRebinding: () =>
        promptOptContextRef.current.isDraftRebinding?.() === true ||
        (typeof promptOptContextRef.current.getActiveTargetKey === "function" &&
          (promptOptContextRef.current.creating ? NEW_CHAT_DRAFT_KEY : (promptOptContextRef.current.selectedThreadId ?? null)) !==
            promptOptContextRef.current.getActiveTargetKey()),
      canOptimize: () => promptOptContextRef.current.supported && !promptOptContextRef.current.readOnly,
      // 用户要求切到只读会话不中断原可写会话的在途优化：后台结案仅检查设备级能力与设备级只读，原会话状态由下方回调独立核对。
      canOptimizeBackground: () => {
        const cur = promptOptContextRef.current;
        return cur.supported && (cur.deviceReadOnly !== undefined ? !cur.deviceReadOnly : !cur.readOnly);
      },
      isThreadDeleted: tid => Boolean(promptOptContextRef.current.isThreadDeleted?.(tid)),
      isThreadReadOnly: tid => Boolean(promptOptContextRef.current.isThreadReadOnly?.(tid)),
      hasPendingReceiptForThread: tid => Boolean(promptOptContextRef.current.hasPendingReceiptForThread?.(tid)),
      // 按 6072e9be6 恢复（LP-0246）：旧位置 assets/harness/features/composer/session-send-controller.js:906-921；
      // 发起优化时携带当前会话最近一轮完整问答作为 recentContext，新建会话传 null。
      getRecentContext: () => {
        const cur = promptOptContextRef.current;
        if (cur.creating || !cur.selectedThreadId) return null;
        const turns = useThreadLiveStore.getState().byThreadId[cur.selectedThreadId]?.turns;
        return extractRecentPromptOptimizationContext(turns);
      },
      getActiveDraft: () => {
        // 按 6072e9be6 恢复（LP-0247）：优先消费斜杠菜单移除 `/query` 后的同步剩余正文，避免旧闭包拿到含 `/optimize` 的文本；
        // 消费时同步刷新 promptOptContextRef.current.draft，防止同帧 notifyPromptOptimizationHosts() 读回含命令旧稿误触发自取消。
        const slashTextOverride = consumePendingSlashPromptOptimizationText();
        if (slashTextOverride !== null) {
          promptOptContextRef.current = {
            ...promptOptContextRef.current,
            draft: {
              ...promptOptContextRef.current.draft,
              text: slashTextOverride,
            },
          };
        }
        return {
          ...promptOptContextRef.current.draft,
          text: promptOptContextRef.current.draft.text,
          skills: promptOptContextRef.current.draft.skills,
          fileMentions: promptOptContextRef.current.draft.fileMentions,
          inlineQuotes: promptOptContextRef.current.draft.inlineQuotes,
        };
      },
      persistActiveDraft: async activeDraft => {
        const cur = promptOptContextRef.current;
        const targetId = cur.creating ? null : (cur.selectedThreadId ?? null);
        if (!cur.creating && !targetId) return;
        await cur.composer.saveDraft(targetId, {
          ...cur.draft,
          text: activeDraft.text,
          skills: activeDraft.skills,
          fileMentions: activeDraft.fileMentions,
          inlineQuotes: activeDraft.inlineQuotes,
        } as unknown as ComposerDraftPayload);
      },
      applyActiveDraft: next => {
        // 按 6072e9be6 恢复（LP-0107 / LP-0507）：同步更新 promptOptContextRef.current.draft，
        // 避免同帧紧随其后的 registry.notifyHosts() 在 React 重渲染前读到旧文本将 optimized 状态误判改稿并重置为 idle。
        const mergedDraft = {
          ...promptOptContextRef.current.draft,
          text: next.text,
          skills: next.skills,
          fileMentions: next.fileMentions,
          inlineQuotes: next.inlineQuotes,
        };
        promptOptContextRef.current = {
          ...promptOptContextRef.current,
          draft: mergedDraft,
        };
        promptOptContextRef.current.updateDraft(prev => ({
          ...prev,
          text: next.text,
          skills: next.skills,
          fileMentions: next.fileMentions,
          inlineQuotes: next.inlineQuotes,
        }));
      },
      loadBackgroundDraft: async draftKey => {
        const targetId = draftKey === NEW_CHAT_DRAFT_KEY ? null : draftKey;
        const loaded = await promptOptContextRef.current.composer.loadDraft(targetId);
        if (!loaded) return null;
        return {
          ...loaded,
          text: loaded.text ?? "",
          skills: loaded.skills ?? [],
          fileMentions: loaded.fileMentions ?? [],
          inlineQuotes: loaded.inlineQuotes ?? [],
        };
      },
      saveBackgroundDraft: async (draftKey, next) => {
        const targetId = draftKey === NEW_CHAT_DRAFT_KEY ? null : draftKey;
        await promptOptContextRef.current.composer.saveDraft(targetId, next as unknown as ComposerDraftPayload);
      },
      onApplied: info => {
        // 按 6072e9be6 恢复（LP-0246）：由单次优化结果独立携带 mode 与 totalTokens 触发通知，消除并发优化单 ref 串写。
        promptOptContextRef.current.showNotice(formatPromptOptimizationAppliedNotice(info.mode, info.totalTokens));
      },
      optimizePrompt: async ({ input, recentContext, requestId, threadId, signal }) => {
        const origin = promptOptContextRef.current;
        const originDraftKey = origin.creating ? NEW_CHAT_DRAFT_KEY : (origin.selectedThreadId ?? null);
        const originScopeKey = JSON.stringify([origin.authScope, originDraftKey ?? "", origin.editingQueuedId ?? ""]);
        const outcome = await origin.composer.optimizePrompt({
          input,
          ...(recentContext ? { recentContext } : {}),
          requestId,
          threadId,
          signal,
        });
        if (outcome.status === "failed") {
          const live = promptOptContextRef.current;
          const liveDraftKey = live.creating ? NEW_CHAT_DRAFT_KEY : (live.selectedThreadId ?? null);
          const liveScopeKey = JSON.stringify([live.authScope, liveDraftKey ?? "", live.editingQueuedId ?? ""]);
          const isForeground = liveScopeKey === originScopeKey && (typeof document === "undefined" || !document.hidden);
          return { ...outcome, message: formatPromptOptimizationFailureNotice(outcome.message, { isForeground }) };
        }
        return outcome;
      },
      cancelPromptOptimization: requestId => promptOptContextRef.current.composer.cancelPromptOptimization(requestId),
      onModelRequired: message => {
        handlePromptOptimizationModelRequired({
          isAndroidContainer: promptOptContextRef.current.isAndroidContainer,
          readOnly: promptOptContextRef.current.readOnly,
          settingsSupported: promptOptContextRef.current.settingsSupported,
          message,
          onOpenSettings: initialStatus => {
            promptOptOpenSeqRef.current += 1;
            setPromptOptOpenRequest({ seq: promptOptOpenSeqRef.current, initialStatus });
          },
          showNotice: promptOptContextRef.current.showNotice,
        });
      },
      showNotice: (msg, isErr) => promptOptContextRef.current.showNotice(msg, isErr),
      onViewChange: nextView => setOptViewState(nextView),
    });
  }

  // 按 6072e9be6 恢复（LP-0537 / LP-0246）：旧位置 session-send-controller.js:879-885；
  // 统一委托 runner.syncView 基于按作用域隔离的 record.syncedHosts 与 baseSignature 检测用户改稿并取消在途优化，支持多会话并发切回。
  useEffect(() => {
    promptOptRunnerRef.current?.syncView();
  }, [
    authScope,
    capabilities.promptOptimization,
    creating,
    draft.fileMentions,
    draft.inlineQuotes,
    draft.skills,
    draft.text,
    editingQueuedId,
    params.draftRebindSeq,
    readOnly,
    selectedThreadId,
  ]);

  useEffect(
    () => () => {
      promptOptRunnerRef.current?.dispose();
      promptOptRunnerRef.current = null;
    },
    [],
  );

  const onTriggerPromptOptimization = useCallback(() => {
    const cur = promptOptContextRef.current;
    if (!cur.supported || cur.readOnly) return;
    if (!cur.draft.text.trim()) {
      cur.showNotice("请先输入需要优化的提示词");
      return;
    }
    if (Array.from(cur.draft.text).length > 100_000) {
      cur.showNotice("提示词过长，无法优化", true);
      return;
    }
    void promptOptRunnerRef.current?.trigger();
  }, []);

  const onCancelPromptOptimization = useCallback(() => {
    promptOptRunnerRef.current?.cancel();
  }, []);

  const onUndoPromptOptimization = useCallback(() => {
    promptOptRunnerRef.current?.undo();
  }, []);

  const activePromptOptDefaults = promptOptDefaultsState?.scope === authScope ? promptOptDefaultsState.defaults : null;
  const mergedPromptOptSettings = useMemo(
    () => mergePromptOptimizationConfig(activePromptOptDefaults, sharedPromptOptimization),
    [activePromptOptDefaults, sharedPromptOptimization],
  );
  const promptOptimizationDefaultSystemPrompt =
    activePromptOptDefaults?.prompts[mergedPromptOptSettings.style] ?? mergedPromptOptSettings.prompts[mergedPromptOptSettings.style] ?? "";

  // 按 6072e9be6 恢复（LP-0248）：读取 GET /api/settings/prompt-optimization 默认模板并向上抛出真实错误供首读错误块与重试按钮处理，不再静默吞错。
  const fetchPromptOptimizationDefaults = useCallback(async (): Promise<{ readonly ok: true; readonly defaults: PromptOptimizationDefaultsSnapshot }> => {
    if (activePromptOptDefaults) return { ok: true, defaults: activePromptOptDefaults };
    const existing = promptOptDefaultsInflightRef.current;
    if (existing && existing.scope === authScope) {
      const defaults = await existing.promise;
      return { ok: true, defaults };
    }
    const reqScope = authScope;
    const promise = transport
      .request<Record<string, unknown>>("/api/settings/prompt-optimization", { method: "GET" })
      .then(res => {
        const parsed = parsePromptOptimizationDefaults(res);
        if (!parsed) throw new Error("提示词优化默认模板返回无效");
        setPromptOptDefaultsState({ scope: reqScope, defaults: parsed });
        return parsed;
      })
      .finally(() => {
        if (promptOptDefaultsInflightRef.current?.promise === promise) {
          promptOptDefaultsInflightRef.current = null;
        }
      });
    promptOptDefaultsInflightRef.current = { scope: reqScope, promise };
    const defaults = await promise;
    return { ok: true, defaults };
  }, [activePromptOptDefaults, authScope, transport]);

  const ensurePromptOptimizationLoaded = useCallback(async () => {
    if (!authenticated || capabilities.promptOptimizationSettings !== true) return;
    const tasks: Array<Promise<unknown>> = [];
    if (!sharedSettingsReady && refreshSharedSettings) {
      tasks.push(refreshSharedSettings());
    }
    if (!activePromptOptDefaults) {
      tasks.push(fetchPromptOptimizationDefaults());
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }, [
    activePromptOptDefaults,
    authenticated,
    capabilities.promptOptimizationSettings,
    fetchPromptOptimizationDefaults,
    refreshSharedSettings,
    sharedSettingsReady,
  ]);

  // 按 6072e9be6 恢复（LP-0244）：先读目标实例持久化模型目录缓存，同时向服务端 forceReload 后台核对。
  const readCachedPromptOptimizationModels = useCallback(
    async (instanceId: string, backend: "codex" | "claude"): Promise<PromptOptimizationModelCatalogResult | null> => {
      const snap = await composer.readCachedModelsForInstance(instanceId, backend);
      if (!snap) return null;
      return {
        models: snap.models,
        defaultModel: snap.defaultModel,
        allowUltra: true,
      };
    },
    [composer],
  );

  const loadPromptOptimizationModels = useCallback(
    async (instanceId: string, backend: "codex" | "claude"): Promise<PromptOptimizationModelCatalogResult> => {
      const snap = await composer.loadModels({ backend, instanceId, includeAvailable: true, forceReload: true });
      return {
        models: snap.models,
        defaultModel: snap.defaultModel,
        allowUltra: snap.ultraReasoningEnabled,
      };
    },
    [composer],
  );

  const onSavePromptOptimizationSettings = useCallback(
    async (settings: PromptOptimizationSettingsWithTemplates) => {
      if (!saveSharedSettings) return;
      const payload = buildPromptOptimizationSavePayload(settings, mergedPromptOptSettings);
      await saveSharedSettings({ promptOptimization: payload });
      showNotice("提示词优化设置已保存");
    },
    [mergedPromptOptSettings, saveSharedSettings, showNotice],
  );

  const sharedSettingsRef = useRef({
    ready: sharedSettingsReady,
    promptOptimization: sharedPromptOptimization,
    refreshSharedSettings,
    saveSharedSettings,
    mergedPromptOptSettings,
  });
  sharedSettingsRef.current = {
    ready: sharedSettingsReady,
    promptOptimization: sharedPromptOptimization,
    refreshSharedSettings,
    saveSharedSettings,
    mergedPromptOptSettings,
  };
  const fallbackSharedListenersRef = useRef<Set<(change?: unknown) => void>>(new Set());
  useEffect(() => {
    for (const listener of fallbackSharedListenersRef.current) listener({ preferences: true });
  }, [sharedPromptOptimization, sharedSettingsReady]);

  const effectiveSharedSettingsAdapter = useMemo<PromptOptimizationSharedSettingsAdapter>(() => {
    if (sharedSettingsBridge) {
      return {
        getSnapshot: () => {
          const snap = sharedSettingsBridge.getSnapshot();
          return {
            ready: snap.ready,
            error: snap.error,
            revision: snap.revision,
            epoch: snap.epoch,
            settings: snap.settings,
          };
        },
        subscribe: listener => sharedSettingsBridge.subscribe(change => listener(change)),
        refreshSharedSettings: force => sharedSettingsBridge.refreshSharedSettings(force),
        saveSharedSettings: (patch, opts) => sharedSettingsBridge.saveSharedSettings(patch, opts),
      };
    }
    return {
      getSnapshot: () => ({
        ready: sharedSettingsRef.current.ready,
        error: "",
        revision: 0,
        epoch: "",
        settings: { promptOptimization: sharedSettingsRef.current.promptOptimization ?? sharedSettingsRef.current.mergedPromptOptSettings },
      }),
      subscribe: listener => {
        fallbackSharedListenersRef.current.add(listener);
        return () => {
          fallbackSharedListenersRef.current.delete(listener);
        };
      },
      refreshSharedSettings: async force =>
        sharedSettingsRef.current.refreshSharedSettings ? sharedSettingsRef.current.refreshSharedSettings(force) : { ok: true },
      saveSharedSettings: async (patch, opts) =>
        sharedSettingsRef.current.saveSharedSettings ? sharedSettingsRef.current.saveSharedSettings(patch, opts) : null,
    };
  }, [sharedSettingsBridge]);

  const clearQueuedEditMeta = useCallback(() => {
    const cur = promptOptContextRef.current;
    // 按 6072e9be6 恢复（LP-0246 / C2-0582）：结束排队编辑时取消对应 editId 作用域的在途提示词优化。
    if (cur.selectedThreadId && cur.editingQueuedId) {
      cancelPromptOptimizationsForQueuedEdit(cur.selectedThreadId, cur.editingQueuedId, { notifyServer: true });
    }
    setEditingQueued(false);
    setEditingQueuedId(null);
    setQueueInsertBeforeIds([]);
  }, []);

  const resetNewChatDraftAux = useCallback(() => {
    setDraftPermissionChoices({});
    setDraftFastEnabled(false);
    permissionCtrlRef.current?.resetNewChatChoice();
  }, []);
  useEffect(() => {
    if (!creating) {
      permissionCtrlRef.current?.resetNewChatChoice();
    }
  }, [creating]);

  // 排队消息取回：用户要求取回排队消息后直接作为当前端的普通草稿，不做编辑态限制也不跨端自动拉回，
  // 后续在对应端发送时按普通发送流程直接发送或继续排队。（LP-0650 / LP-0064 / LP-0063 按 6072e9be6 恢复）
  const handleWithdrawQueuedToDraft = useCallback(
    async (item: QueueDisplayItem) => {
      if (!selectedThreadId || withdrawingQueuedRef.current) return;
      withdrawingQueuedRef.current = true;
      const targetThreadId = selectedThreadId;
      const liveMessages = useThreadLiveStore.getState().byThreadId[targetThreadId]?.queue.messages ?? [];
      const fullMessage = (liveMessages.find(entry => entry.id === item.id) ?? item) as unknown as Readonly<Record<string, unknown>>;
      try {
        await executeQueuedMessageWithdrawToDraft({
          threadId: targetThreadId,
          message: fullMessage,
          currentDraft: draftRef.current,
          currentQueueIds: liveMessages.map(entry => entry.id).filter((id): id is string => typeof id === "string" && id.length > 0),
          baseQueueInsertBeforeIds: queueInsertBeforeIdsRef.current,
          supportsQueuedWithdrawDraft: capabilities.queuedWithdrawDraft === true,
          withdrawFromServer: () => approval.withdrawQueuedMessageToDraft(ownerKey, targetThreadId, item.id),
          reloadQueue: id => approval.reloadQueue(id),
          isOnline: () => connected,
          hasActiveReceipt: () => false,
          isCurrentThread: () => selectedThreadIdRef.current === targetThreadId,
          showNotice,
          onStateChange: state => setWithdrawingQueued(state === "starting"),
          onApplyDraft: (nextDraft, insertBeforeIds) => {
            updateDraft(prev => ({ ...prev, ...nextDraft }));
            setEditingQueued(false);
            setEditingQueuedId(null);
            setQueueInsertBeforeIds(insertBeforeIds);
          },
        });
      } finally {
        withdrawingQueuedRef.current = false;
      }
    },
    [approval, capabilities.queuedWithdrawDraft, connected, ownerKey, selectedThreadId, showNotice, updateDraft],
  );

  // D-Quote：短正文选区路由为行内 .inline-quote 胶囊，长正文/文件/Diff 走顶部引用栏。
  // 用户要求（2026-12-09 / 2026-12-18 补充 Bug 2）：短引用经 ProseMirror 单事务原位插入光标处并回焦，
  // 杜绝退格删除后因草稿失步复活旧胶囊或整段错位，并补齐去重/上限校验与提示。
  // 按 6072e9be6 恢复（LP-0476）：旧位置 assets/harness/features/composer/composer-quotes-mentions.js:56-146；
  // 统一所有消息与 Reader 代码/Diff/文件引用经 canAddQuote + routeQuoteForComposer 校验，成功后展开折叠输入区/审批紧凑态并回焦编辑框。
  const canAddQuoteNow = canAddQuoteToComposer({
    readOnly,
    disabled: threadMetaSideClosed || threadMetaSideExpired || threadMetaSideIdleReleased,
    creating,
    threadId: selectedThreadId,
  });

  const runUnifiedQuote = useCallback(
    (raw: RawSelectionQuoteInput) => {
      const editorHandle = composerEditorHandleRef?.current;
      const liveSnapshot = editorHandle?.getSnapshot?.();
      const insertInline = editorHandle?.insertInlineQuote;
      applyComposerQuoteAction(raw, {
        canAdd: canAddQuoteNow,
        readOnly,
        creating,
        selectedProjectId,
        selectedThreadId,
        existingTopQuotes: draft.quotes,
        existingInlineQuotes: liveSnapshot ? liveSnapshot.inlineQuotes : draft.inlineQuotes,
        updateDraft,
        insertInlineQuote: insertInline ? quote => insertInline(quote) : undefined,
        expandComposer: () => params.onExpandComposerForQuote?.({ expandApproval: true }),
        focusEditor: () => {
          editorHandle?.focus?.();
          // 当审批紧凑态刚展开（is-compact-for-approval -> false）时，同步补一帧聚焦确保 React 提交后编辑框真实获得焦点。（LP-0476）
          if (typeof requestAnimationFrame === "function") {
            requestAnimationFrame(() => {
              composerEditorHandleRef?.current?.focus?.();
            });
          }
        },
        showNotice,
      });
    },
    [
      canAddQuoteNow,
      composerEditorHandleRef,
      creating,
      draft.inlineQuotes,
      draft.quotes,
      params,
      readOnly,
      selectedProjectId,
      selectedThreadId,
      showNotice,
      updateDraft,
    ],
  );

  const handleQuoteMessage = useCallback(
    (payload: MessageQuoteSelectionPayload) => {
      const card = createQuoteCardFromMessage(payload.message, payload.selectedText, selectedThreadId, payload);
      runUnifiedQuote(card);
    },
    [runUnifiedQuote, selectedThreadId],
  );

  const handleQuoteReaderCode = useCallback(
    (quote: ReaderCodeQuotePayload) => {
      runUnifiedQuote({
        kind: "file",
        text: quote.text,
        sourcePath: quote.filePath,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
        lineStart: quote.startLine,
        lineEnd: quote.endLine,
        lineRange: quote.lineRangeLabel,
      });
    },
    [creating, runUnifiedQuote, selectedProjectId, selectedThreadId],
  );

  const handleQuoteReaderDiff = useCallback(
    (quote: DiffSelectionQuotePayload | null) => {
      if (!quote?.text) return;
      runUnifiedQuote({
        kind: "diff",
        text: quote.text,
        sourcePath: quote.filePath,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
        lineStart: quote.startLine ?? undefined,
        lineEnd: quote.endLine ?? undefined,
        lineRange: quote.lineRangeLabel || undefined,
      });
    },
    [creating, runUnifiedQuote, selectedProjectId, selectedThreadId],
  );

  // 按 6072e9be6 恢复（LP-0611）：旧位置 assets/harness/features/local-files.js:730-774；
  // 2026-12-08 用户拍板：侧栏文件树/变更列表右键「引用此文件/目录到输入框」统一经 insertWorkspaceFileMentionFromMenu
  // 直接向编辑框光标处插入行内 `@path` 芯片，不再塞入顶部引用胶囊栏。
  const handleQuoteReaderFileTarget = useCallback(
    (target: ReaderFileContextTarget) => {
      insertWorkspaceFileMentionFromMenu({
        relPath: target.path,
        capabilities: target.capabilities ?? null,
        isDirectory: target.kind === "directory",
        sourceProjectId: target.sourceProjectId ?? (creating ? (selectedProjectId ?? "") : ""),
        inMobileFullScreen: target.inMobileFullScreen === true,
        showMobileSuccessNotice: true,
        readOnly,
        editorHandle: composerEditorHandleRef?.current ?? null,
        updateDraft,
        onExpandComposer: () => params.onExpandComposerForQuote?.({ expandApproval: true }),
        showNotice,
      });
    },
    [composerEditorHandleRef, creating, params, readOnly, selectedProjectId, showNotice, updateDraft],
  );

  const fastMode: PromptComposerFastModeState | null = fastView.state;

  // 按 v0.1.3 基线还原（UIP-0218）与 6072e9be6 恢复（LP-0244/LP-0248/LP-0507/LP-0508/LP-0509/LP-0511/LP-0537）：
  // 透传独立作用域优化态、能力支持状态（不支持时按钮禁用并提示「当前远程服务尚不支持提示词优化」）、共享设置适配器与持久化目录优先加载。
  const promptOptimization = useMemo<PromptOptimizationStateWithConfig>(() => {
    const supported = capabilities.promptOptimization === true;
    return {
      supported,
      status: supported ? optViewState.status : "idle",
      originalDraftText: supported ? optViewState.originalDraftText : undefined,
      optimizedText: supported ? optViewState.optimizedText : undefined,
      canUndo: supported && optViewState.canUndo,
      settings: mergedPromptOptSettings,
      defaultPrompts: activePromptOptDefaults?.prompts,
      settingsSupported: capabilities.promptOptimizationSettings === true,
      readOnly,
      isAndroidContainer,
      openRequest: promptOptOpenRequest,
      onShowNotice: showNotice,
      sharedSettings: effectiveSharedSettingsAdapter,
      fetchDefaults: fetchPromptOptimizationDefaults,
      onEnsureLoaded: ensurePromptOptimizationLoaded,
      readCachedModelsForInstance: readCachedPromptOptimizationModels,
      loadModelsForInstance: loadPromptOptimizationModels,
    };
  }, [
    activePromptOptDefaults?.prompts,
    capabilities.promptOptimization,
    capabilities.promptOptimizationSettings,
    effectiveSharedSettingsAdapter,
    ensurePromptOptimizationLoaded,
    fetchPromptOptimizationDefaults,
    isAndroidContainer,
    loadPromptOptimizationModels,
    mergedPromptOptSettings,
    optViewState.canUndo,
    optViewState.optimizedText,
    optViewState.originalDraftText,
    optViewState.status,
    promptOptOpenRequest,
    readCachedPromptOptimizationModels,
    readOnly,
    showNotice,
  ]);

  return {
    gitBranch,
    slashItems,
    loadingSkills,
    slashErrorMessage,
    fastMode,
    onToggleFastMode,
    promptOptimization,
    promptOptimizationDefaultSystemPrompt,
    onTriggerPromptOptimization,
    onCancelPromptOptimization,
    onUndoPromptOptimization,
    onSavePromptOptimizationSettings,
    composerMetrics,
    activeTurnDurationMs,
    quotaSummary,
    onQuotaRefresh: loadQuota,
    editingQueued,
    queuedEditState: withdrawingQueued ? "starting" : editingQueued ? "editing" : "",
    queueInsertBeforeIds,
    clearQueuedEditMeta,
    resetNewChatDraftAux,
    handleWithdrawQueuedToDraft,
    handleQuoteMessage,
    handleQuoteReaderCode,
    handleQuoteReaderDiff,
    handleQuoteReaderFileTarget,
    permissionMode,
    explicitDraftPermissionMode,
    supportedPermissionModes: permissionDerived.supportedPermissionModes,
    allowBypassPermission: permissionDerived.allowBypassPermission,
    permissionPendingMode: permissionDerived.permissionPendingMode,
    permissionEffectiveMode: permissionDerived.permissionEffectiveMode,
    permissionPendingReason: permissionDerived.permissionPendingReason,
    permissionCatalogError: permissionDerived.permissionCatalogError,
    permissionSaving,
    awaitPermissionWrite,
    onPermissionModeChange,
    onPermissionOpenIntent,
  };
}

/**
 * 用户要求（2026-12-18 补充 Bug 5 / 对齐 baseline session-send-controller.js:1285-1293）：
 * 外部占用横幅点击「关闭其他占用」的确认弹窗必须列出服务端核对出的进程类型与 PID（不含命令行/目录），
 * 明确提示任务会被中断且 Elves 自己的会话进程不受影响。
 */
export function buildExternalReleaseConfirmDescription(externalHolders: readonly unknown[] | null | undefined): string {
  const holders = Array.isArray(externalHolders) ? externalHolders.map(holder => String(externalHolderLabelFor(holder) ?? "")).filter(Boolean) : [];
  const scopeText = holders.length > 0 ? ` ${holders.length} 个进程：${holders.join("、")}` : "其他进程";
  return `将结束正在使用这个会话的${scopeText}。它们正在执行的任务会被中断，未保存的内容可能丢失；Elves 自己的会话进程不受影响。结束后可在这里继续使用该会话。`;
}

export interface ExternalOwnershipTargetSnapshot {
  readonly creating: boolean;
  readonly threadId: string | null;
  readonly selectionToken: string | number | null;
  readonly authScope: string;
  readonly nativeConnectionVersion: number;
}

/**
 * 按 6072e9be6 恢复（LP-0067 / LP-0198）：旧位置 assets/harness/features/composer/session-send-controller.js:1406-1467；
 * 外部占用重试与关闭其他占用必须同时校验 creating、threadId、selectionToken、authScope、nativeConnectionVersion 五维归属。
 */
export function isSameExternalOwnershipTarget(start: ExternalOwnershipTargetSnapshot, current: ExternalOwnershipTargetSnapshot): boolean {
  return (
    !current.creating &&
    Boolean(start.threadId) &&
    current.threadId === start.threadId &&
    current.selectionToken === start.selectionToken &&
    current.authScope === start.authScope &&
    current.nativeConnectionVersion === start.nativeConnectionVersion
  );
}

export function createExternalOwnershipContextKey(target: ExternalOwnershipTargetSnapshot): string {
  return JSON.stringify([target.creating, target.threadId ?? "", target.selectionToken ?? "", target.authScope, target.nativeConnectionVersion]);
}

export async function runExternalOwnershipRetry(params: {
  readonly startTarget: ExternalOwnershipTargetSnapshot;
  readonly getCurrentTarget: () => ExternalOwnershipTargetSnapshot;
  readonly connected: boolean;
  readonly reloadThread: (threadId: string) => Promise<unknown>;
  readonly getLatestThread: (threadId: string) => Readonly<Record<string, unknown>> | null;
  readonly isReadOnly: () => boolean;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onReleasedFocus: (options?: { readonly preventScroll?: boolean }) => void;
}): Promise<void> {
  const { startTarget, getCurrentTarget, connected, reloadThread, getLatestThread, isReadOnly, showNotice, onReleasedFocus } = params;
  if (startTarget.creating || !startTarget.threadId || !connected) return;
  try {
    // 用户要求这里只重新核对占用；不恢复其他客户端的会话、不创建分支，也不重发草稿或排队消息。（LP-0067 / LP-0536 按 6072e9be6 恢复）
    await reloadThread(startTarget.threadId);
    if (isSameExternalOwnershipTarget(startTarget, getCurrentTarget()) && !isThreadOwnedElsewhere(getLatestThread(startTarget.threadId)) && !isReadOnly()) {
      onReleasedFocus({ preventScroll: true });
    }
  } catch (error) {
    if (isSameExternalOwnershipTarget(startTarget, getCurrentTarget())) {
      showNotice(`检查会话占用失败：${error instanceof Error ? error.message : "未知错误"}`, true);
    }
  }
}

export async function runExternalOwnershipRelease(params: {
  readonly startTarget: ExternalOwnershipTargetSnapshot;
  readonly getCurrentTarget: () => ExternalOwnershipTargetSnapshot;
  readonly connected: boolean;
  readonly sessionSnapshot: Readonly<Record<string, unknown>> | null;
  readonly getLatestThread: (threadId: string) => Readonly<Record<string, unknown>> | null;
  readonly fallbackThread?: Readonly<Record<string, unknown>> | null;
  readonly reloadThread: (threadId: string) => Promise<unknown>;
  readonly transport: Pick<RuntimeTransport, "request">;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onReleasedFocus: (options?: { readonly preventScroll?: boolean }) => void;
}): Promise<void> {
  const { startTarget, getCurrentTarget, connected, sessionSnapshot, getLatestThread, fallbackThread, reloadThread, transport, showNotice, onReleasedFocus } =
    params;
  if (startTarget.creating || !startTarget.threadId || !connected) return;
  // 弹窗期间会话、授权或连接可能已变化；确认后重新核对，不能把旧确认用于另一个会话。（LP-0198 按 6072e9be6 恢复）
  if (!isSameExternalOwnershipTarget(startTarget, getCurrentTarget())) return;
  const currentLatest = getLatestThread(startTarget.threadId) ?? fallbackThread ?? null;
  if (!isThreadReleasableElsewhere(currentLatest, sessionSnapshot)) return;
  try {
    const envelope = await transport.request<ReceiptEnvelope<{ readonly message?: string }>>("/api/action/releaseExternalHolders", {
      method: "POST",
      body: { threadId: startTarget.threadId },
      idempotencyKey: createIdempotencyKey(),
    });
    const state = normalizeReceiptEnvelopeState(envelope);
    if (state === "failed") {
      throw new Error(readNonEmptyString(envelope?.result?.message) ?? "无法关闭其他占用");
    }
    if (state !== "completed") {
      throw new Error("未能确认关闭结果，请点“重试”核对当前占用");
    }
    try {
      await reloadThread(startTarget.threadId);
    } catch (reloadError) {
      if (isSameExternalOwnershipTarget(startTarget, getCurrentTarget())) {
        showNotice(`已关闭其他占用，但重新读取会话失败：${reloadError instanceof Error ? reloadError.message : "未知错误"}，请点“重试”核对。`, true);
      }
      return;
    }
    if (isSameExternalOwnershipTarget(startTarget, getCurrentTarget())) {
      if (isThreadOwnedElsewhere(getLatestThread(startTarget.threadId))) {
        showNotice("已结束其他进程，但这个会话仍被占用，请点“重试”再核对。", true);
      } else {
        showNotice("已关闭其他占用，可以继续使用这个会话。");
        onReleasedFocus({ preventScroll: true });
      }
    }
  } catch (error) {
    if (isSameExternalOwnershipTarget(startTarget, getCurrentTarget())) {
      showNotice(`关闭其他占用失败：${error instanceof Error ? error.message : "未知错误"}`, true);
      void reloadThread(startTarget.threadId).catch(() => {});
    }
  }
}

export interface UseExternalOwnershipActionsOptions {
  readonly creating: boolean;
  readonly threadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null;
  readonly externalWriter: boolean;
  readonly sessionSnapshot: Readonly<Record<string, unknown>> | null;
  readonly authScope: string;
  readonly selectionToken?: string | number | null;
  readonly getSelectionToken?: () => string | number | null;
  readonly nativeConnectionVersion?: number;
  readonly getNativeConnectionVersion?: () => number;
  readonly connected: boolean;
  readonly readOnly: boolean;
  readonly reloadThread: (threadId: string) => Promise<unknown>;
  readonly getLatestThread: (threadId: string) => Readonly<Record<string, unknown>> | null;
  readonly transport: RuntimeTransport;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onReleasedFocus: (options?: { readonly preventScroll?: boolean }) => void;
}

/**
 * 外部占用横幅右侧操作按钮控制钩子（对齐 baseline session-send-controller.js:1221-1339）：
 * - Codex / Antigravity 不返回 externalHolders，右侧仅展示「重试」；
 * - Claude 携带 externalHolders 且非只读、服务端支持 releaseExternalHolders 时，右侧展示「重试」+「关闭其他占用」；
 * - 核对期间与释放期间锁定会话/选择令牌/授权域/连接代次身份，防止切换会话或连接后误把旧结果回写或误报提示。
 */
export function useExternalOwnershipActions(options: UseExternalOwnershipActionsOptions) {
  const {
    creating,
    threadId,
    thread,
    externalWriter,
    sessionSnapshot,
    authScope,
    selectionToken,
    getSelectionToken,
    nativeConnectionVersion,
    getNativeConnectionVersion: getConnVersionProp,
    connected,
    readOnly,
    reloadThread,
    getLatestThread,
    transport,
    showNotice,
    onReleasedFocus,
  } = options;
  const resolveSelectionToken = useCallback((): string | number | null => {
    if (typeof getSelectionToken === "function") return getSelectionToken();
    if (selectionToken !== undefined) return selectionToken;
    const paneToken = getMainConversationPane()?.state?.bindingToken;
    return typeof paneToken === "string" || typeof paneToken === "number" ? paneToken : "";
  }, [getSelectionToken, selectionToken]);
  const resolveNativeConnectionVersion = useCallback((): number => {
    if (typeof getConnVersionProp === "function") return getConnVersionProp();
    if (typeof nativeConnectionVersion === "number") return nativeConnectionVersion;
    const ver = getProtocolNativeConnectionVersion();
    return typeof ver === "number" && Number.isFinite(ver) ? ver : 0;
  }, [getConnVersionProp, nativeConnectionVersion]);

  const [op, setOp] = useState<{ readonly action: "retry" | "release"; readonly id: string } | null>(null);
  const opRef = useRef<{ readonly action: "retry" | "release"; readonly id: string } | null>(null);
  const currentTargetSnapshot: ExternalOwnershipTargetSnapshot = {
    creating,
    threadId,
    selectionToken: resolveSelectionToken(),
    authScope,
    nativeConnectionVersion: resolveNativeConnectionVersion(),
  };
  const targetRef = useRef({ ...currentTargetSnapshot, readOnly });
  targetRef.current = { ...currentTargetSnapshot, readOnly };
  const readLiveTarget = useCallback(
    (): ExternalOwnershipTargetSnapshot => ({
      creating: targetRef.current.creating,
      threadId: targetRef.current.threadId,
      selectionToken: resolveSelectionToken(),
      authScope: targetRef.current.authScope,
      nativeConnectionVersion: resolveNativeConnectionVersion(),
    }),
    [resolveNativeConnectionVersion, resolveSelectionToken],
  );
  const contextKey = createExternalOwnershipContextKey(currentTargetSnapshot);

  const effectiveThread = useMemo<Readonly<Record<string, unknown>> | null>(
    () =>
      thread
        ? { ...thread, externalWriter: externalWriter || thread.externalWriter === true }
        : externalWriter
          ? { id: threadId ?? "", externalWriter: true }
          : null,
    [externalWriter, thread, threadId],
  );
  const canRelease = Boolean(!creating && threadId && isThreadReleasableElsewhere(effectiveThread, sessionSnapshot));
  const releaseConfirmDescription = useMemo(
    () => buildExternalReleaseConfirmDescription(Array.isArray(effectiveThread?.externalHolders) ? effectiveThread.externalHolders : null),
    [effectiveThread?.externalHolders],
  );
  const description = readNonEmptyString(effectiveThread?.readOnlyReason) ?? undefined;

  useEffect(() => {
    opRef.current = null;
    setOp(null);
  }, [authScope, contextKey, creating, threadId]);

  const handleRetry = useCallback(() => {
    const startTarget = readLiveTarget();
    if (startTarget.creating || !startTarget.threadId || !connected || opRef.current) return;
    const nextOp = { action: "retry" as const, id: startTarget.threadId };
    opRef.current = nextOp;
    setOp(nextOp);
    void runExternalOwnershipRetry({
      startTarget,
      getCurrentTarget: readLiveTarget,
      connected,
      reloadThread,
      getLatestThread,
      isReadOnly: () => targetRef.current.readOnly,
      showNotice,
      onReleasedFocus,
    }).finally(() => {
      if (opRef.current === nextOp) {
        opRef.current = null;
        setOp(null);
      }
    });
  }, [connected, getLatestThread, onReleasedFocus, readLiveTarget, reloadThread, showNotice]);

  const handleRelease = useCallback(
    (expectedStartTarget?: ExternalOwnershipTargetSnapshot) => {
      const startTarget = expectedStartTarget ?? readLiveTarget();
      if (startTarget.creating || !startTarget.threadId || !connected || opRef.current) return;
      if (!isSameExternalOwnershipTarget(startTarget, readLiveTarget())) return;
      const currentLatest = getLatestThread(startTarget.threadId) ?? effectiveThread;
      if (!isThreadReleasableElsewhere(currentLatest, sessionSnapshot)) return;
      const nextOp = { action: "release" as const, id: startTarget.threadId };
      opRef.current = nextOp;
      setOp(nextOp);
      void runExternalOwnershipRelease({
        startTarget,
        getCurrentTarget: readLiveTarget,
        connected,
        sessionSnapshot,
        getLatestThread,
        fallbackThread: effectiveThread,
        reloadThread,
        transport,
        showNotice,
        onReleasedFocus,
      }).finally(() => {
        if (opRef.current === nextOp) {
          opRef.current = null;
          setOp(null);
        }
      });
    },
    [connected, effectiveThread, getLatestThread, onReleasedFocus, readLiveTarget, reloadThread, sessionSnapshot, showNotice, transport],
  );

  return {
    contextKey,
    description,
    canRelease,
    releaseConfirmDescription,
    retrying: op?.action === "retry",
    releasing: op?.action === "release",
    onRetry: handleRetry,
    onRelease: handleRelease,
  };
}

export interface ContextUsageInteractionDeps {
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
  readonly getOpen: () => boolean;
  readonly setOpen: (next: boolean) => void;
  readonly getInputModality: () => string;
  readonly isTriggerFocused: () => boolean;
  readonly isPromptFocused: () => boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0499）：旧位置 assets/harness/features/composer/metrics.js:1098-1152，遵循 DESIGN.md 第 57 条。
 * 统一上下文占用圆环的 7 项交互：mouse-only 300ms 悬停展开、120ms 移出宽限（移入气泡取消）、键盘 Tab 聚焦即时展开、失焦关闭、点击固定与防抢输入框焦点。
 */
export function createContextUsageInteractionController(deps: ContextUsageInteractionDeps) {
  const setTimer = deps.setTimeout ?? globalThis.setTimeout;
  const clearTimer = deps.clearTimeout ?? globalThis.clearTimeout;
  let hoverTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let closeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let pinned = false;

  const clearHoverTimer = () => {
    if (hoverTimer !== null) {
      clearTimer(hoverTimer);
      hoverTimer = null;
    }
  };
  const clearCloseTimer = () => {
    if (closeTimer !== null) {
      clearTimer(closeTimer);
      closeTimer = null;
    }
  };
  const scheduleClose = () => {
    if (!deps.getOpen() || pinned) return;
    if (deps.isTriggerFocused() && deps.getInputModality() === "keyboard") return;
    clearCloseTimer();
    closeTimer = setTimer(() => {
      closeTimer = null;
      if (pinned) return;
      if (deps.isTriggerFocused() && deps.getInputModality() === "keyboard") return;
      deps.setOpen(false);
    }, 120);
  };

  return {
    onClick: () => {
      clearHoverTimer();
      clearCloseTimer();
      if (deps.getOpen() && pinned) {
        pinned = false;
        deps.setOpen(false);
      } else {
        pinned = true;
        deps.setOpen(true);
      }
    },
    onPointerEnter: (event: { readonly pointerType?: string }) => {
      if (event.pointerType !== "mouse") return;
      if (deps.getOpen()) {
        clearCloseTimer();
        return;
      }
      clearHoverTimer();
      // 用户要求 hover 触发气泡弹窗至少延迟 300ms 后再显示，避免鼠标经过上下文环时立即闪出。（LP-0499 按 6072e9be6 恢复）
      hoverTimer = setTimer(() => {
        hoverTimer = null;
        deps.setOpen(true);
      }, 300);
    },
    onPointerMove: (event: { readonly pointerType?: string }) => {
      if (event.pointerType === "mouse" && deps.getOpen()) clearCloseTimer();
    },
    onPointerLeave: () => {
      clearHoverTimer();
      scheduleClose();
    },
    onTooltipPointerEnter: () => clearCloseTimer(),
    onTooltipPointerLeave: () => scheduleClose(),
    onFocus: () => {
      if (deps.getInputModality() === "keyboard") {
        clearHoverTimer();
        clearCloseTimer();
        deps.setOpen(true);
      }
    },
    onBlur: () => {
      clearHoverTimer();
      if (!pinned) scheduleClose();
    },
    onPointerDown: (event: { readonly isPrimary?: boolean; readonly button?: number; preventDefault: () => void }) => {
      if (event.isPrimary && event.button === 0 && deps.isPromptFocused()) event.preventDefault();
    },
    onExternalOpenChange: (nextOpen: boolean) => {
      clearHoverTimer();
      clearCloseTimer();
      if (!nextOpen) pinned = false;
      deps.setOpen(nextOpen);
    },
    isPinned: () => pinned,
    dispose: () => {
      clearHoverTimer();
      clearCloseTimer();
    },
  };
}

// 按 6072e9be6 恢复（LP-0099）：旧位置 assets/harness/features/composer/model-catalog.js:143-147
export function resolveClaudePendingSetting(
  thread: Readonly<Record<string, unknown>> | null | undefined,
  name: "model" | "effort",
): Readonly<Record<string, unknown>> | null {
  if (!thread || (thread.backend && thread.backend !== "claude")) return null;
  const nativeSettings = asRecord(thread.nativeSettings);
  const changes = asRecord(nativeSettings?.changes);
  const change = asRecord(changes?.[name]);
  const state = readNonEmptyString(change?.state);
  return change && state && ["pending", "confirmation", "confirming"].includes(state) ? change : null;
}

// 按 6072e9be6 恢复（LP-0099）：旧位置 assets/harness/features/composer/session-menu-controller.js（切模型保留仍受支持深度）
export function pickEffortOnModelSwitch(targetModel: ComposerModelCapability | null | undefined, currentEffort: string, allowUltra = true): string {
  const efforts = resolveComposerReasoningEffortOptions(targetModel, { allowUltra }).map(opt => opt.value);
  if (currentEffort && efforts.includes(currentEffort)) return currentEffort;
  if (targetModel?.defaultReasoningEffort && efforts.includes(targetModel.defaultReasoningEffort)) {
    return targetModel.defaultReasoningEffort;
  }
  return efforts.includes("medium") ? "medium" : (efforts[0] ?? "");
}

function modelIdentityEquals(
  left: string | undefined,
  right: string | undefined,
  models: readonly ComposerModelCapability[],
  backend: ConversationBackend,
): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const matchedLeft = findComposerModelEntry(models, left, backend);
  return Boolean(matchedLeft && matchedLeft === findComposerModelEntry(models, right, backend));
}

// 按 6072e9be6 恢复（LP-0099）：旧位置 assets/harness/features/composer/model-choice.js:13-62
// 统一推导当前生效模型与思考深度：精确匹配优先于 Claude 别名、Codex 不扩展别名、Claude 确认期展示待切选择、
// 拒绝回退原模型且迟到原生结果不覆盖新草稿、新建记住模型/深度且目录移除旧档位或模型后自动回退合法项。
export function resolveComposerModelSelection(params: {
  readonly backend: ConversationBackend;
  readonly creating: boolean;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly models: readonly ComposerModelCapability[];
  readonly selectedModel?: string;
  readonly selectedEffort?: string;
  readonly modelDefaults?: { readonly model?: string; readonly reasoningEffort?: string } | null;
  readonly rememberedNewChat?: RememberedNewChatChoice | null;
  readonly codexCreationDefaults?: CodexCreationDefaultsSnapshot | null;
  readonly codexSessionDefaultsEnabled?: boolean;
  readonly allowUltra?: boolean;
}): { readonly modelId: string; readonly model: ComposerModelCapability | null; readonly effort: string } {
  const {
    backend,
    creating,
    thread,
    models,
    selectedModel = "",
    selectedEffort = "",
    modelDefaults,
    rememberedNewChat,
    codexCreationDefaults,
    codexSessionDefaultsEnabled = false,
    allowUltra = true,
  } = params;
  const visibleModel = (id: string | undefined) => {
    const entry = id ? findComposerModelEntry(models, id, backend) : null;
    return entry && entry.hidden !== true ? entry : null;
  };
  const threadModel = readNonEmptyString(thread?.model) ?? "";
  const threadEffort = readNonEmptyString(thread?.reasoningEffort) ?? "";
  const pendingModel = !creating && backend === "claude" ? resolveClaudePendingSetting(thread, "model") : null;
  const pendingEffort = !creating && backend === "claude" ? resolveClaudePendingSetting(thread, "effort") : null;
  const rememberedModel = creating ? visibleModel(rememberedNewChat?.model) : null;
  const modelId =
    selectedModel ||
    (!creating
      ? (readNonEmptyString(pendingModel?.requested) ?? threadModel)
      : (rememberedModel?.id ??
        (backend === "codex" ? visibleModel(codexCreationDefaults?.model)?.id : undefined) ??
        visibleModel(modelDefaults?.model)?.id ??
        models.find(m => m.hidden !== true)?.id ??
        ""));
  const model = modelId ? findComposerModelEntry(models, modelId, backend) : null;
  const supportedEfforts = model ? resolveComposerReasoningEffortOptions(model, { allowUltra }).map(opt => opt.value) : [];
  const supports = (val: string | undefined): val is string => Boolean(val && supportedEfforts.includes(val));
  const defaultEffort = pickEffortOnModelSwitch(model, "", allowUltra);

  if (selectedEffort) return { modelId, model, effort: selectedEffort };
  if (!creating) {
    if (pendingEffort && (!selectedModel || modelIdentityEquals(selectedModel, threadModel, models, backend))) {
      return { modelId, model, effort: readNonEmptyString(pendingEffort.requested) ?? "" };
    }
    return { modelId, model, effort: modelIdentityEquals(modelId, threadModel, models, backend) ? threadEffort : "" };
  }
  // 用户要求深度和模型成对记忆；旧模型失效、能力变化或切换模型后不能套用另一模型的等级。（LP-0099 按 6072e9be6 恢复）
  if (modelIdentityEquals(modelId, rememberedNewChat?.model, models, backend) && supports(rememberedNewChat?.reasoningEffort)) {
    return { modelId, model, effort: rememberedNewChat!.reasoningEffort! };
  }
  if (backend === "claude" || backend === "antigravity") {
    if (supports(modelDefaults?.reasoningEffort)) return { modelId, model, effort: modelDefaults!.reasoningEffort! };
    return { modelId, model, effort: defaultEffort };
  }
  if (codexCreationDefaults && modelIdentityEquals(modelId, codexCreationDefaults.model, models, backend)) {
    return { modelId, model, effort: supports(codexCreationDefaults.reasoningEffort) ? codexCreationDefaults.reasoningEffort : defaultEffort };
  }
  if (codexSessionDefaultsEnabled) {
    return { modelId, model, effort: codexCreationDefaults || rememberedModel ? defaultEffort : "" };
  }
  if (modelIdentityEquals(modelId, modelDefaults?.model, models, backend) && supports(modelDefaults?.reasoningEffort)) {
    return { modelId, model, effort: modelDefaults!.reasoningEffort! };
  }
  return { modelId, model, effort: !selectedModel ? defaultEffort : "" };
}

// 按 6072e9be6 恢复（LP-0099）：旧位置 assets/harness/features/composer/session-send-controller.js（发送回执按 modelChoiceVersion 释放已提交草稿）
export function clearSubmittedModelChoice(
  current: { readonly selectedModel: string; readonly selectedEffort: string; readonly modelChoiceVersion: number },
  submitted: { readonly version: number; readonly model?: string; readonly effort?: string } | null | undefined,
): { readonly selectedModel: string; readonly selectedEffort: string; readonly modelChoiceVersion: number } {
  if (!submitted || current.modelChoiceVersion !== submitted.version) return current;
  return {
    selectedModel: submitted.model && current.selectedModel === submitted.model ? "" : current.selectedModel,
    selectedEffort: submitted.effort && current.selectedEffort === submitted.effort ? "" : current.selectedEffort,
    modelChoiceVersion: current.modelChoiceVersion,
  };
}

export interface FastModeControllerDeps {
  readonly getContext: () => {
    readonly authScope: string;
    readonly backend: ConversationBackend;
    readonly instanceId: string;
    readonly creating: boolean;
    readonly threadId: string | null;
    readonly modelId: string;
    readonly nativeConnectionVersion: number;
    readonly busySending?: boolean;
    readonly hasPendingReceipt?: boolean;
  };
  readonly setFastMode: (threadId: string, enabled: boolean, extra: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly onPersistDraftFast: (enabled: boolean) => void;
  readonly onApplyThreadFast: (threadId: string, enabled: boolean) => void;
  readonly onReloadModels: (forceReload: boolean) => Promise<unknown>;
  readonly onReloadThread: (threadId: string) => Promise<unknown>;
  readonly onWritingChange?: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}

// 按 6072e9be6 恢复（LP-0500 / LP-0538 / LP-0539）：旧位置 assets/harness/features/composer/session-send-controller.js:1112-1297
// 按会话 prefKey 隔离 remoteFastWrites（切会话不互相阻塞）、校验 sameOwner 防在途切会话/重连串扰、新建持久化到草稿、
// 提交失败或回执字段未确认后强制 loadModels(true) 并对原会话触发 reloadThread() 同步真实状态。
export function createFastModeController(deps: FastModeControllerDeps) {
  const remoteFastWrites = new Map<string, { readonly key: string; readonly threadId: string }>();
  const ownerOf = (ctx: ReturnType<FastModeControllerDeps["getContext"]>) => JSON.stringify([ctx.authScope, ctx.instanceId, ctx.nativeConnectionVersion]);
  const prefKeyOf = (ctx: ReturnType<FastModeControllerDeps["getContext"]>) =>
    !ctx.creating && ctx.threadId ? JSON.stringify([ownerOf(ctx), ctx.threadId]) : "";

  return {
    isWriting: (prefKey: string) => Boolean(prefKey && remoteFastWrites.has(prefKey)),
    isWritingForCurrent: () => {
      const key = prefKeyOf(deps.getContext());
      return Boolean(key && remoteFastWrites.has(key));
    },
    toggle: async ({ nextEnabled, supported, canDisable }: { readonly nextEnabled: boolean; readonly supported: boolean; readonly canDisable: boolean }) => {
      const start = deps.getContext();
      // 按 6072e9be6 恢复（LP-0060 C2-0223 / LP-0093）：实际提交与回执待确认期间锁定 Fast 切换，不发写请求。
      if (start.busySending === true || start.hasPendingReceipt === true) return;
      if (start.creating) {
        if (!supported && !canDisable) return;
        deps.onPersistDraftFast(nextEnabled);
        return;
      }
      if (!start.threadId || !start.modelId) return;
      if (nextEnabled ? !supported : !supported && !canDisable) return;
      const startOwner = ownerOf(start);
      const prefKey = prefKeyOf(start);
      if (!prefKey || remoteFastWrites.has(prefKey)) return;
      const op = { key: prefKey, threadId: start.threadId };
      remoteFastWrites.set(prefKey, op);
      deps.onWritingChange?.();
      const sameOwner = () => ownerOf(deps.getContext()) === startOwner;
      try {
        const result = await deps.setFastMode(start.threadId, nextEnabled, {
          backend: start.backend,
          instanceId: start.instanceId,
          model: start.modelId,
          enabled: nextEnabled,
        });
        if (!sameOwner()) return;
        if (result?.threadId !== start.threadId || result?.model !== start.modelId || result?.supported !== true || result?.enabled !== nextEnabled) {
          throw new Error("Fast 设置尚未确认，请重新读取会话");
        }
        deps.onApplyThreadFast(start.threadId, nextEnabled);
      } catch (error) {
        if (sameOwner()) {
          deps.showNotice(error instanceof Error ? error.message : "Fast 设置保存失败", true);
          void deps.onReloadModels(true).catch(() => {});
          if (deps.getContext().threadId === start.threadId) {
            void deps.onReloadThread(start.threadId).catch(() => {});
          }
        }
      } finally {
        if (remoteFastWrites.get(prefKey) === op) remoteFastWrites.delete(prefKey);
        deps.onWritingChange?.();
      }
    },
  };
}

/**
 * 按 6072e9be6 恢复（LP-0063 / LP-0074）：旧位置 assets/harness/features/queue/queued-edit.js:106-136；
 * 统一复用 queuedWithdrawModel 单源实现，合并普通草稿与新取回排队项的位置锚点。
 */
export function mergeQueueInsertBeforeIds(
  baseIds: readonly string[] | null | undefined,
  incomingIds: readonly string[] | null | undefined,
  options: { readonly removedId?: string; readonly currentQueueIds?: readonly string[] | null } = {},
): string[] {
  return mergeQueueInsertBeforeIdsCore(baseIds, incomingIds, options) ?? [];
}

export interface WithdrawMergePreviewMeta {
  readonly imageCount: number;
  readonly fileCount: number;
  readonly quotes: readonly unknown[];
  readonly inlineQuoteCount: number;
  readonly fileMentionCount: number;
  readonly skillCount: number;
}

/**
 * 按 6072e9be6 恢复（LP-0063 / LP-0074）：旧位置 assets/harness/features/queue/queued-edit.js:254-283；
 * 统一复用 queuedWithdrawModel 单源上限校验（图片 8、文件 16、顶部引用 5、行内引用 10、文件提及 32、Skill 16 及目标模式引用互斥）。
 */
export function validateMergeBeforeWithdraw(base: Partial<ComposerDraftPayload> | null | undefined, incomingMeta: WithdrawMergePreviewMeta): string {
  return validateMergeBeforeWithdrawCore(base as unknown as MergeableOrdinaryDraftLike | null | undefined, {
    imageCount: incomingMeta.imageCount,
    fileCount: incomingMeta.fileCount,
    quotes: (incomingMeta.quotes ?? []) as readonly Readonly<Record<string, unknown>>[],
    inlineQuoteCount: incomingMeta.inlineQuoteCount,
    fileMentionCount: incomingMeta.fileMentionCount,
    skillCount: incomingMeta.skillCount,
  });
}

/**
 * 按 6072e9be6 恢复（LP-0063 / LP-0074）：旧位置 assets/harness/features/queue/queued-edit.js:321-410；
 * 统一复用 queuedWithdrawModel 单源合并实现，保留定时首空格、纯芯片换行、混合 _order 编排与锚点排序，消除双份实现分歧。
 */
export function mergeOrdinaryDrafts(
  base: Partial<ComposerDraftPayload> | null | undefined,
  incoming: Partial<ComposerDraftPayload> | null | undefined,
  options: { readonly removedId?: string; readonly currentQueueIds?: readonly string[] | null; readonly baseQueueInsertBeforeIds?: readonly string[] } = {},
): Partial<ComposerDraftPayload> {
  const effectiveBase =
    base && options.baseQueueInsertBeforeIds !== undefined
      ? ({ ...base, queueInsertBeforeIds: options.baseQueueInsertBeforeIds } as unknown as MergeableOrdinaryDraftLike)
      : (base as unknown as MergeableOrdinaryDraftLike | null | undefined);
  return mergeOrdinaryDraftsCore(effectiveBase, incoming as unknown as MergeableOrdinaryDraftLike | null | undefined, {
    removedId: options.removedId,
    currentQueueIds: options.currentQueueIds,
  }) as unknown as Partial<ComposerDraftPayload>;
}

export interface ExecuteQueuedWithdrawParams {
  readonly threadId: string;
  readonly message: Readonly<Record<string, unknown>>;
  readonly currentDraft?: Partial<ComposerDraftPayload> | null;
  readonly currentQueueIds?: readonly string[] | null;
  readonly baseQueueInsertBeforeIds?: readonly string[];
  readonly hasAuthoritativeAnchors?: boolean;
  readonly supportsQueuedWithdrawDraft: boolean;
  readonly withdrawFromServer: () => Promise<{
    readonly status: string;
    readonly withdrawnDraft?: Readonly<Record<string, unknown>> | null;
    readonly queueInsertBeforeIds?: readonly string[];
    readonly hasAuthoritativeAnchors?: boolean;
    readonly error?: string;
    readonly code?: number;
    readonly notSubmitted?: boolean;
  }>;
  readonly reloadQueue: (threadId: string) => Promise<unknown> | void;
  readonly isOnline: () => boolean;
  readonly hasActiveReceipt: () => boolean;
  readonly isCurrentThread: () => boolean;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onStateChange?: (state: "" | "starting") => void;
  readonly onApplyDraft: (draft: Partial<ComposerDraftPayload>, queueInsertBeforeIds: readonly string[]) => void;
}

export interface ExecuteQueuedWithdrawResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly draft?: Partial<ComposerDraftPayload>;
  readonly queueInsertBeforeIds?: readonly string[];
}

// 按 6072e9be6 恢复（LP-0064 / LP-0058 / LP-0650 / LP-0063）：旧位置 assets/harness/features/queue/queued-edit.js:531-687
// 主面板与侧边面板共用的排队取回执行器：移除前先做合并超限与目标引用互斥校验（超限绝不删原队列项）；
// 取回期间置 starting 禁发；遇 409/网络错误时保留原普通草稿、提示原因并刷新队列；
// 取回成功后与已有普通草稿安全合并并规范化 queueInsertBeforeIds 位置锚点，不进入旧受限编辑态。
export async function executeQueuedMessageWithdrawToDraft(params: ExecuteQueuedWithdrawParams): Promise<ExecuteQueuedWithdrawResult> {
  const previewInput = queuedMessageInputDraft(params.message);
  const rawContextForPreview =
    params.message.context && typeof params.message.context === "object" ? (params.message.context as Record<string, unknown>) : null;
  const previewImageCount = Math.max(
    Array.isArray(rawContextForPreview?.imageAttachments) ? rawContextForPreview.imageAttachments.length : 0,
    Array.isArray(params.message.remoteImages) ? params.message.remoteImages.length : 0,
  );
  const previewFileCount = Array.isArray(rawContextForPreview?.fileAttachments) ? rawContextForPreview.fileAttachments.length : 0;
  const previewQuotes =
    previewInput.quotes.length > 0
      ? previewInput.quotes
      : Array.isArray(params.message.quotes)
        ? (params.message.quotes as unknown[]).filter(q => q && typeof q === "object" && (q as { readonly placement?: unknown }).placement !== "inline")
        : [];
  const mergeBlocked = validateMergeBeforeWithdraw(params.currentDraft, {
    imageCount: previewImageCount,
    fileCount: previewFileCount,
    quotes: previewQuotes,
    inlineQuoteCount: previewInput.inlineQuotes.length,
    fileMentionCount: previewInput.fileMentions.length,
    skillCount: previewInput.skills.length,
  });
  if (mergeBlocked) {
    params.showNotice(mergeBlocked, true);
    return { ok: false, error: mergeBlocked };
  }

  params.onStateChange?.("starting");
  const maybeReloadQueue = (opts: { readonly notSubmitted?: boolean; readonly code?: number }) => {
    if (!opts.notSubmitted && opts.code !== 401 && params.isOnline() && !params.hasActiveReceipt() && params.isCurrentThread()) {
      void Promise.resolve(params.reloadQueue(params.threadId)).catch(() => {});
    }
  };
  try {
    let rawOutcome: {
      readonly status: string;
      readonly withdrawnDraft?: Readonly<Record<string, unknown>> | null;
      readonly queueInsertBeforeIds?: readonly string[];
      readonly hasAuthoritativeAnchors?: boolean;
      readonly error?: string;
      readonly code?: number;
      readonly notSubmitted?: boolean;
    } | null = null;
    const outcome = await withdrawQueuedMessageToOrdinaryDraft({
      supportsQueuedWithdrawDraft: params.supportsQueuedWithdrawDraft,
      message: params.message,
      withdrawFromServer: async () => {
        rawOutcome = await params.withdrawFromServer();
        return rawOutcome;
      },
      showNotice: params.showNotice,
    });
    if (!outcome.ok || !outcome.draft) {
      const failureMeta = rawOutcome as { readonly notSubmitted?: boolean; readonly code?: number } | null;
      maybeReloadQueue({
        notSubmitted: outcome.notSubmitted === true || failureMeta?.notSubmitted === true,
        code: failureMeta?.code,
      });
      return { ok: false, error: outcome.error };
    }
    const rawContext = params.message.context && typeof params.message.context === "object" ? (params.message.context as Record<string, unknown>) : null;
    const shouldRefineWithQueuedDraft =
      !params.supportsQueuedWithdrawDraft ||
      (Boolean(rawContext?.composerDraft) &&
        (!outcome.draft.fileMentions || outcome.draft.fileMentions.length === 0) &&
        (!outcome.draft.inlineQuotes || outcome.draft.inlineQuotes.length === 0));
    const refined = shouldRefineWithQueuedDraft ? queuedMessageInputDraft(params.message) : null;
    const removedId = typeof params.message.id === "string" ? params.message.id : "";
    const authoritativeAnchorsDeclared =
      params.hasAuthoritativeAnchors === true || (rawOutcome as { readonly hasAuthoritativeAnchors?: boolean } | null)?.hasAuthoritativeAnchors === true;
    const rawIncomingAnchors = authoritativeAnchorsDeclared
      ? ((rawOutcome as { readonly queueInsertBeforeIds?: readonly string[] } | null)?.queueInsertBeforeIds ?? [])
      : (outcome.queueInsertBeforeIds ?? []);
    const incomingDraft: Partial<ComposerDraftPayload> = {
      ...outcome.draft,
      ...(refined
        ? {
            text: refined.text,
            skills: refined.skills as unknown as ComposerDraftPayload["skills"],
            fileMentions: refined.fileMentions as unknown as ComposerDraftPayload["fileMentions"],
            inlineQuotes: refined.inlineQuotes as unknown as ComposerDraftPayload["inlineQuotes"],
            quotes: (refined.quotes.length > 0 ? refined.quotes : (outcome.draft.quotes ?? [])) as unknown as ComposerDraftPayload["quotes"],
          }
        : {}),
      queueInsertBeforeIds: rawIncomingAnchors,
    };
    const mergedDraft = mergeOrdinaryDrafts(params.currentDraft, incomingDraft, {
      removedId,
      currentQueueIds: params.currentQueueIds,
      baseQueueInsertBeforeIds: params.baseQueueInsertBeforeIds,
    });
    const insertBeforeIds = mergedDraft.queueInsertBeforeIds ?? [];
    params.onApplyDraft(mergedDraft, insertBeforeIds);
    return { ok: true, draft: mergedDraft, queueInsertBeforeIds: insertBeforeIds };
  } catch (rawError) {
    const err = rawError as { readonly message?: string; readonly code?: number; readonly notSubmitted?: boolean } | null;
    const message = err?.message || "取回排队消息失败";
    params.showNotice(message, true);
    maybeReloadQueue({ notSubmitted: err?.notSubmitted === true, code: err?.code });
    return { ok: false, error: message };
  } finally {
    params.onStateChange?.("");
  }
}

export const CLAUDE_GOAL_ATTACHMENTS_UNSUPPORTED_NOTICE = "Claude 原生目标暂不支持附件，请先移除附件后再开启目标模式。";
export const CLAUDE_GOAL_ADD_ATTACHMENTS_UNSUPPORTED_NOTICE = "Claude 原生目标暂不支持图片或文件附件。";

export function shouldBlockClaudeGoalToggleWithAttachments(
  backend: ConversationBackend,
  currentGoalMode: boolean,
  attachments: readonly unknown[] | null | undefined,
  notify?: (message: string, isError?: boolean) => void,
): boolean {
  if (backend === "claude" && !currentGoalMode && Array.isArray(attachments) && attachments.length > 0) {
    notify?.(CLAUDE_GOAL_ATTACHMENTS_UNSUPPORTED_NOTICE, true);
    return true;
  }
  return false;
}

export function shouldBlockClaudeGoalAddingAttachments(
  backend: ConversationBackend,
  currentGoalMode: boolean,
  incoming: readonly unknown[] | null | undefined,
  notify?: (message: string, isError?: boolean) => void,
): boolean {
  if (backend === "claude" && currentGoalMode && Array.isArray(incoming) && incoming.length > 0) {
    notify?.(CLAUDE_GOAL_ADD_ATTACHMENTS_UNSUPPORTED_NOTICE, true);
    return true;
  }
  return false;
}

export async function executeScheduledMessageWithdrawToDraft(params: {
  readonly item: Parameters<import("./runtime/scheduledMessageController").ScheduledMessageController["withdrawScheduledMessageForEdit"]>[0];
  readonly scheduledMsgCtrl: Pick<import("./runtime/scheduledMessageController").ScheduledMessageController, "withdrawScheduledMessageForEdit">;
  readonly getCurrentDraft: () => ComposerDraftPayload;
  readonly isDraftEmpty: (draft: ComposerDraftPayload) => boolean;
  readonly allowNonSelectedThread?: boolean;
  readonly onApplyDraft: (nextDraft: ComposerDraftPayload) => void | Promise<unknown>;
}): Promise<{ readonly ok: boolean }> {
  let appliedInCallback = false;
  const applyWithdrawnResult = async (
    withdrawn: NonNullable<
      Awaited<ReturnType<import("./runtime/scheduledMessageController").ScheduledMessageController["withdrawScheduledMessageForEdit"]>>["draft"]
    >,
  ) => {
    const incomingDraft: ComposerDraftPayload = {
      ...EMPTY_COMPOSER_DRAFT,
      text: withdrawn.text,
      skills: withdrawn.skills as unknown as ComposerDraftPayload["skills"],
      fileMentions: withdrawn.fileMentions as unknown as ComposerDraftPayload["fileMentions"],
      inlineQuotes: withdrawn.inlineQuotes as unknown as ComposerDraftPayload["inlineQuotes"],
      attachments: withdrawn.attachments as unknown as ComposerDraftPayload["attachments"],
      quotes: withdrawn.quotes as unknown as ComposerDraftPayload["quotes"],
      goalMode: false,
      scheduledAtMs: withdrawn.scheduledAtMs,
      ...(withdrawn.compactMode === true ? { compactMode: true } : {}),
    };
    const liveCurrent = params.getCurrentDraft();
    if (params.isDraftEmpty(liveCurrent)) {
      await params.onApplyDraft(incomingDraft);
      return;
    }
    const merged = mergeOrdinaryDrafts(liveCurrent, incomingDraft);
    const nextScheduledAtMs = withdrawn.scheduledAtMs ?? liveCurrent.scheduledAtMs ?? null;
    const nextCompactMode = Boolean(nextScheduledAtMs && (withdrawn.compactMode === true || liveCurrent.compactMode === true));
    const finalDraft: ComposerDraftPayload = {
      ...liveCurrent,
      ...merged,
      goalMode: false,
      scheduledAtMs: nextScheduledAtMs,
      ...(nextCompactMode ? { compactMode: true } : { compactMode: false }),
    };
    await params.onApplyDraft(finalDraft);
  };
  const res = await params.scheduledMsgCtrl.withdrawScheduledMessageForEdit(params.item, {
    currentDraftEmpty: params.isDraftEmpty(params.getCurrentDraft()),
    allowNonSelectedThread: params.allowNonSelectedThread,
    validateBeforeWithdraw: preview => {
      const cur = params.getCurrentDraft();
      if (params.isDraftEmpty(cur)) return "";
      if (cur.goalMode) {
        return "目标模式暂不支持合并定时消息，请先关闭目标模式或清空当前草稿。";
      }
      const imageCount = preview.attachments.filter(entry => entry.kind === "image" || entry.kind === "staged-image").length;
      const fileCount = Math.max(0, preview.attachments.length - imageCount);
      return validateMergeBeforeWithdraw(cur, {
        imageCount,
        fileCount,
        quotes: preview.quotes,
        inlineQuoteCount: preview.inlineQuotes.length,
        fileMentionCount: preview.fileMentions.length,
        skillCount: preview.skills.length,
      });
    },
    // 用户要求（AC-R2-05）：在撤回确认后先由调用方接手并落盘草稿，再由控制器清理 recoveryStore 备份。
    onDraftReady: async withdrawn => {
      appliedInCallback = true;
      await applyWithdrawnResult(withdrawn);
    },
  });
  if (!res.ok || !res.draft) return { ok: false };
  if (!appliedInCallback) {
    await applyWithdrawnResult(res.draft);
  }
  return { ok: true };
}

export interface PermissionModeControllerDeps {
  readonly getContext: () => {
    readonly authScope: string;
    readonly backend: ConversationBackend;
    readonly instanceId: string;
    readonly creating: boolean;
    readonly threadId: string | null;
    readonly currentMode?: string;
    /** 新建页是否已存在显式保存的草稿或记忆选择；为 false 时允许首次点击当前默认展示同值并落盘。 */
    readonly hasExplicitNewChatChoice?: boolean;
  };
  readonly persistNewChatDraftPermission: (patch: { readonly permissionMode: string; readonly permissionBackend: ConversationBackend }) => void;
  readonly rememberNewChat: (patch: RememberedNewChatChoice) => void;
  readonly setThreadPermissionMode: (
    threadId: string,
    instanceId: string,
    mode: string,
  ) => Promise<{
    readonly permissionRevision?: number;
    readonly appliesTo?: string;
    readonly permissionPending?: boolean;
    readonly pendingReason?: string;
    readonly nativeSettings?: Readonly<Record<string, unknown>>;
  }>;
  readonly onConfirmedThreadPermission: (threadId: string, mode: string, confirmedRevision?: number | null) => void;
  readonly onSavingChange?: () => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}

function resolveAntigravityPermissionShortLabel(mode: string): string {
  const matched = PERMISSION_MODES_BY_BACKEND.antigravity.find(opt => opt.value === mode);
  return matched?.shortLabel || matched?.label || mode;
}

// 按 6072e9be6 恢复（LP-0505 / LP-0231）：旧位置 assets/harness/features/composer/permissions.js:234-281
// 新建态同时写入草稿（permissionMode + permissionBackend）与共享记忆；已有会话禁止请求前乐观改写，
// 写入期间按 threadId 登记写入锁并暴露 awaitWrite 阻塞后续发送，返回校验 authScope，确认后再应用并提示；
// 重复选择与当前已生效值相同的权限模式直接返回 false，不触发多余保存或网络写入。
export function createPermissionModeController(deps: PermissionModeControllerDeps) {
  const permissionWrites = new Map<string, { readonly scope: string; readonly mode: string; readonly completion: Promise<boolean> }>();
  // 记录新建页在外部状态尚未刷新前刚显式落盘的权限，确保首次点击当前默认展示同值可落盘且紧接着二次点击保持幂等。
  let lastExplicitNewChat: {
    readonly scope: string;
    readonly backend: ConversationBackend;
    readonly instanceId: string;
    readonly mode: string;
  } | null = null;

  return {
    resetNewChatChoice: () => {
      lastExplicitNewChat = null;
    },
    isSaving: (threadId: string | null | undefined) => Boolean(threadId && permissionWrites.has(threadId)),
    awaitWrite: async (threadId: string | null | undefined, expectedScope?: string) => {
      const active = threadId ? permissionWrites.get(threadId) : undefined;
      if (!active) return true;
      if (expectedScope !== undefined && active.scope !== expectedScope) return true;
      return active.completion;
    },
    change: async (nextMode: string): Promise<boolean> => {
      if (!nextMode) return false;
      const start = deps.getContext();
      if (
        !start.creating ||
        start.hasExplicitNewChatChoice !== false ||
        (lastExplicitNewChat &&
          (lastExplicitNewChat.scope !== start.authScope ||
            lastExplicitNewChat.backend !== start.backend ||
            lastExplicitNewChat.instanceId !== start.instanceId))
      ) {
        lastExplicitNewChat = null;
      }
      // 按 6072e9be6 恢复（LP-0231）：重复选择同一权限值返回 false，不触发多余草稿保存或网络写入（对齐 product-behavior.md:239）。
      // 用户要求（P0-1）：新建页当前仅展示目录/实例默认值、尚未显式保存草稿或记忆时（hasExplicitNewChatChoice === false），
      // 首次点击当前默认展示同值仍需落盘草稿与共享记忆，落盘后再次选择同值保持幂等返回 false。
      const isInitialUnpersistedNewChatChoice =
        start.creating &&
        start.hasExplicitNewChatChoice === false &&
        !(
          lastExplicitNewChat &&
          lastExplicitNewChat.scope === start.authScope &&
          lastExplicitNewChat.backend === start.backend &&
          lastExplicitNewChat.instanceId === start.instanceId &&
          lastExplicitNewChat.mode === nextMode
        );
      if (
        !isInitialUnpersistedNewChatChoice &&
        start.currentMode &&
        (nextMode === start.currentMode || (start.backend === "claude" && sameClaudePermissionMode(nextMode, start.currentMode)))
      ) {
        return false;
      }
      if (start.creating) {
        deps.persistNewChatDraftPermission({ permissionMode: nextMode, permissionBackend: start.backend });
        // 用户要求两类实例都记住新建选择；按远程授权及实例保存，不修改原生全局配置。（LP-0505 按 6072e9be6 恢复）
        deps.rememberNewChat({ permissionMode: nextMode });
        lastExplicitNewChat = { scope: start.authScope, backend: start.backend, instanceId: start.instanceId, mode: nextMode };
        return true;
      }
      const id = start.threadId;
      if (!id || !start.instanceId || permissionWrites.has(id)) return false;
      let finishWrite!: (saved: boolean) => void;
      const completion = new Promise<boolean>(resolve => {
        finishWrite = resolve;
      });
      const writing = { scope: start.authScope, mode: nextMode, completion };
      permissionWrites.set(id, writing);
      deps.onSavingChange?.();
      let saved = false;
      try {
        const result = await deps.setThreadPermissionMode(id, start.instanceId, nextMode);
        if (deps.getContext().authScope !== start.authScope) return false;
        const confirmedRev =
          typeof result.permissionRevision === "number" && Number.isSafeInteger(result.permissionRevision) ? result.permissionRevision : null;
        deps.onConfirmedThreadPermission(id, nextMode, confirmedRev);
        saved = true;
        if (result.appliesTo === "immediate") {
          deps.showNotice("会话权限已生效。");
        } else if (start.backend === "antigravity" && (result.permissionPending === true || result.appliesTo === "nextTurn")) {
          // 用户要求（P1 方案 A）：Antigravity 运行中切入/切出无限制模式不中断当前轮次，
          // 提示目标短名与后端待生效原因（默认“本轮结束后自动生效。”）。
          const targetShortLabel = resolveAntigravityPermissionShortLabel(nextMode);
          const pendingReason = typeof result.pendingReason === "string" ? result.pendingReason.trim() : "";
          deps.showNotice(pendingReason ? `已保存为“${targetShortLabel}”；${pendingReason}` : `已保存为“${targetShortLabel}”；本轮结束后自动生效。`);
        } else {
          deps.showNotice(
            result.permissionPending === true ? "权限选择已保存，等待原生可安全切换时生效；当前会话可继续使用。" : "已保存，仅本会话的后续新轮次使用所选权限。",
          );
        }
      } catch (error) {
        const err = error as { readonly message?: string; readonly pendingFeedback?: boolean; readonly operationState?: string };
        if (deps.getContext().authScope === start.authScope && (!err?.pendingFeedback || err.operationState === "failed")) {
          deps.showNotice(err?.message || "保存会话权限失败", true);
        }
      } finally {
        if (permissionWrites.get(id) === writing) permissionWrites.delete(id);
        finishWrite(saved);
        deps.onSavingChange?.();
      }
      return saved;
    },
  };
}

/** 派生外置额度底栏触发器与详情弹层头部的纯文案与无障碍标签（供 ComposerFooterBar.tsx 共用）。 */
export function buildExternalQuotaHeaderMeta(
  quota: ExternalQuotaSummary,
  barGroup: ExternalQuotaGroupExtra | null,
  barWindows: readonly ExternalQuotaWindowExtra[],
  maskedEmail: string,
  emailRevealed: boolean,
) {
  const displayedEmail = quota.accountEmail ? (emailRevealed ? quota.accountEmail : maskedEmail) : "账号信息";
  const rawSubscriptionType = (quota.subscriptionType ?? quota.subscriptionLabel ?? "").trim();
  const subscriptionBadge = formatQuotaSubscriptionBadge(rawSubscriptionType, quota.backend);
  const subscriptionTitle =
    quota.backend === "antigravity"
      ? `所属 Antigravity 实例官方返回的订阅等级：${subscriptionBadge}`
      : quota.hostLocal === true
        ? `本机 Claude CLI 返回的订阅类型：${rawSubscriptionType}`
        : `所属 WSL Claude CLI 返回的订阅类型：${rawSubscriptionType}`;
  const brandName = quota.backend === "antigravity" ? "Antigravity" : "Claude";
  const localLabel =
    quota.backend === "antigravity" ? "仅此实例本地原生转录日志" : quota.hostLocal === true ? "仅此本机 Claude 原生日志" : "仅此 WSL 本地原生日志";
  const historical = quota.historical === true || barWindows[0]?.historical === true;
  // 用户要求默认脱敏同时覆盖底部按钮的读屏文本，不能只在弹层视觉上隐藏完整邮箱。（LP-0462 按 6072e9be6 恢复）
  const compactButtonAria = `${brandName} ${maskedEmail ? `登录账号 ${maskedEmail}，` : "账号信息，"}${barGroup ? `${barGroup.label} 分组，` : ""}${historical ? "上次记录，" : ""}${barWindows.map(w => `${w.short} ${Math.round(w.remainingPercent)}%`).join("，")}，查看重置时间`;
  const quotaIdentityKey = `${quota.backend}:${quota.instanceId ?? ""}:${quota.accountScope ?? ""}:${quota.accountEmail ?? ""}`;
  return { displayedEmail, subscriptionBadge, subscriptionTitle, localLabel, compactButtonAria, quotaIdentityKey };
}

/** 派生单个额度窗口的重置文案、已消耗/预测 tooltip 与剩余百分比（供 ComposerFooterBar.tsx 共用）。 */
export function buildExternalQuotaWindowMeta(quota: ExternalQuotaSummary, win: ExternalQuotaWindowExtra, localLabel: string, nowMs: number) {
  const resetStaticFull = win.resetAtMs == null ? win.usedPercent === 0 : win.resetAtMs <= nowMs;
  const resetCompact = resetStaticFull ? win.short : formatQuotaResetCompact(win.resetAtMs, nowMs, { fullWindow: win.short });
  const rawResetTitle = resetStaticFull
    ? win.key === "sevenDay"
      ? "7天"
      : "5小时"
    : formatQuotaResetHoverTitle(win.resetAtMs, win.timeZone ?? quota.timeZone, win.hostLocal ?? quota.hostLocal, nowMs);
  const resetTitle = rawResetTitle || (win.resetAtMs != null ? ((win.hostLocal ?? quota.hostLocal) ? "当前环境时区未知" : "目标 WSL 时区未知") : "");
  const hasForecast =
    (isValidNonNegativeNumber(win.estimatedTotalCostUsd) && win.estimatedTotalCostUsd > 0) ||
    (isValidNonNegativeNumber(win.estimatedTotalTokens) && win.estimatedTotalTokens > 0);
  const hasConsumed = isValidNonNegativeNumber(win.usedCostUsd) || isValidNonNegativeNumber(win.usedTokens);
  const consumedTitle = `${win.consumedPending ? "本窗口已消耗（本地统计同步中）" : "本窗口已消耗"}；${localLabel}；金额按公开模型价格估算${isValidNonNegativeNumber(win.usedTokens) ? `；精确 ${formatExactTokenCount(win.usedTokens)} Token` : ""}`;
  const forecastTitle = `${win.forecastCarriedOver ? "预估总额度（沿用上一周期预估，新周期产生有效消耗后自动更新）" : "预估总额度（已消耗 ÷ 原生已用比例）"}；${localLabel}；金额按公开模型价格估算${isValidNonNegativeNumber(win.estimatedTotalTokens) ? `；精确 ${formatExactTokenCount(win.estimatedTotalTokens)} Token` : ""}`;
  const remainingPct = Math.min(100, Math.max(0, win.remainingPercent));
  return { resetCompact, resetTitle, hasForecast, hasConsumed, consumedTitle, forecastTitle, remainingPct };
}

export function buildScheduledMessageActionSpecs(
  item: { readonly id: string; readonly canEdit?: boolean },
  opts: {
    readonly disabled: boolean;
    readonly onEdit?: () => void;
    readonly onCancel?: () => void;
  },
): Array<{
  readonly id: "edit" | "delete";
  readonly label: string;
  readonly iconName: "edit" | "trash";
  readonly danger?: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}> {
  const specs: Array<{
    readonly id: "edit" | "delete";
    readonly label: string;
    readonly iconName: "edit" | "trash";
    readonly danger?: boolean;
    readonly disabled: boolean;
    readonly onSelect: () => void;
  }> = [];
  if (opts.onEdit) {
    specs.push({ id: "edit", label: "编辑消息", iconName: "edit", disabled: opts.disabled || item.canEdit === false, onSelect: opts.onEdit });
  }
  if (opts.onCancel) {
    specs.push({ id: "delete", label: "删除消息", iconName: "trash", danger: true, disabled: opts.disabled, onSelect: opts.onCancel });
  }
  return specs;
}

/** 计算额度分组分段条的键盘导航目标索引（供 ComposerFooterBar.tsx 共用）。 */
export function resolveQuotaTabKeyIndex(key: string, index: number, count: number): number {
  if (count < 2) return -1;
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}

// 用户要求（2026-12-08）：引用信息（划词引用、右键选区引用、文件/目录提及引用及手机全屏返回会话）完成后，
// 自动展开折叠输入区（与审批紧凑态）并将焦点与可见闪烁光标同步返回编辑区。（LP-0476 按 6072e9be6 恢复）
export function applyComposerQuoteAction(
  raw: RawSelectionQuoteInput,
  deps: {
    readonly canAdd: boolean;
    readonly readOnly?: boolean;
    readonly creating: boolean;
    readonly selectedProjectId: string | null;
    readonly selectedThreadId: string | null;
    readonly existingTopQuotes: readonly TopQuoteCard[];
    readonly existingInlineQuotes: readonly InlineQuoteChip[];
    readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
    readonly insertInlineQuote?: (quote: InlineQuoteChip) => void;
    readonly expandComposer?: () => void;
    readonly focusEditor?: () => void;
    readonly focus?: boolean;
    readonly showNotice: (message: string, isError?: boolean) => void;
  },
): RoutedComposerQuoteResult {
  const routed = routeQuoteForComposer(raw, {
    canAdd: deps.canAdd,
    existingTopQuotes: deps.existingTopQuotes,
    existingInlineQuotes: deps.existingInlineQuotes,
    currentProjectId: deps.creating ? deps.selectedProjectId : null,
    currentThreadId: deps.selectedThreadId,
  });
  if (!routed.ok) {
    if (routed.error) deps.showNotice(routed.error, !routed.duplicate);
    return routed;
  }
  const shouldFocus = deps.focus !== false && !deps.readOnly;
  if (routed.placement === "inline" && routed.inlineQuote) {
    const inlineQuote = routed.inlineQuote;
    deps.expandComposer?.();
    if (deps.insertInlineQuote) {
      deps.insertInlineQuote(inlineQuote);
    } else {
      deps.updateDraft(prev => ({ ...prev, inlineQuotes: [...prev.inlineQuotes, inlineQuote] }));
    }
    if (shouldFocus) deps.focusEditor?.();
    return routed;
  }
  if (routed.topQuote) {
    const topQuote = routed.topQuote;
    deps.updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, topQuote] }));
    deps.expandComposer?.();
    if (shouldFocus) deps.focusEditor?.();
  }
  return routed;
}

export interface SideThreadCreationWaitDeps {
  readonly ownerParentId: string;
  readonly ownerAuthScope: string;
  readonly awaitPermissionWrite: (threadId: string, scope: string) => Promise<boolean>;
  readonly isStillEligible: () => boolean;
  readonly execute: () => Promise<void>;
}

/**
 * 按 6072e9be6 恢复（LP-0178）：旧位置 assets/harness/features/session/related.js:1207-1225；
 * 新建侧边会话须等待同授权域主会话权限保存完成，连点合并为单次等待与创建，保存失败或期间切会话/切授权/断线/只读时静默取消。
 */
export function createSideThreadCreationWaitQueue() {
  const pendingWaits = new Map<string, Promise<boolean>>();
  return {
    isWaiting: (parentId: string, scope: string) => pendingWaits.has(JSON.stringify([scope, parentId])),
    run: (deps: SideThreadCreationWaitDeps): Promise<boolean> => {
      const key = JSON.stringify([deps.ownerAuthScope, deps.ownerParentId]);
      const existing = pendingWaits.get(key);
      if (existing) return existing;
      let promise!: Promise<boolean>;
      promise = (async () => {
        try {
          const saved = await deps.awaitPermissionWrite(deps.ownerParentId, deps.ownerAuthScope);
          if (!saved || !deps.isStillEligible()) return false;
          await deps.execute();
          return true;
        } finally {
          if (pendingWaits.get(key) === promise) pendingWaits.delete(key);
        }
      })();
      pendingWaits.set(key, promise);
      return promise;
    },
  };
}

export interface MainThreadSentMessageEditInput {
  readonly threadId: string | null | undefined;
  readonly backend: ConversationBackend;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly relatedView?: { readonly kind?: string | null; readonly threadId?: string | null } | null;
  readonly readOnly: boolean;
  readonly hasPendingRequests: boolean;
}

/**
 * 所有实例的侧边会话均禁止编辑已发送历史消息（优先拦截，防止手机/Android 整页 AGY 侧边漏出编辑入口）。（LP-0291 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/session/action-capabilities.js:49-60
 */
export function resolveMainThreadSentMessageEditAllowed(input: MainThreadSentMessageEditInput): boolean {
  const id = typeof input.threadId === "string" ? input.threadId.trim() : "";
  if (!id) return false;
  const thread = input.thread?.id === id ? input.thread : null;
  if (
    (input.relatedView?.kind === "side" && (!input.relatedView.threadId || input.relatedView.threadId === id)) ||
    thread?.viewKind === "side" ||
    thread?.serviceSide === true
  ) {
    return false;
  }
  const caps = (thread?.capabilities as Readonly<Record<string, unknown>> | undefined) ?? undefined;
  const isStrictEngine = input.backend === "antigravity" || input.backend === "claude" || caps?.messageEditHistory === true;
  if (isStrictEngine) {
    return Boolean(thread && caps?.messageEdit === true && thread.messageEditReady === true && !input.hasPendingRequests && !input.readOnly);
  }
  return Boolean(caps?.messageEdit !== false && thread?.messageEditReady !== false && !input.hasPendingRequests && !input.readOnly);
}

export interface RelatedViewSelectionTarget {
  readonly kind: "side" | "subagent";
  readonly threadId?: string | null;
  readonly parentThreadId?: string | null;
  readonly openedFromThreadId?: string | null;
}

export interface CanSelectRelatedViewContext {
  readonly currentThread: Readonly<Record<string, unknown>> | null | undefined;
  readonly sessionCapabilities: Readonly<Record<string, unknown>> | null | undefined;
}

function isClaudeThreadIdPrefix(id: string): boolean {
  return /^claude-/i.test(id);
}

function isAntigravityThreadIdPrefix(id: string): boolean {
  return /^antigravity-/i.test(id);
}

/**
 * 用户要求（2026-12-07）：Antigravity 支持与 Codex 对齐的侧边会话；刷新恢复整页时允许放行并交由 /api/read/thread 核验，
 * 若当前已加载主会话明确声明不支持侧边（旧版 agy CLI），直接拦截避免无意义跳转。（LP-0291 按 6072e9be6 恢复）
 * 旧位置：assets/harness/features/conversation/selection.js:215-248
 */
export function canSelectRelatedView(view: RelatedViewSelectionTarget | null | undefined, id: string, ctx: CanSelectRelatedViewContext): boolean {
  if (!view) return true;
  const safeId = typeof id === "string" ? id.trim() : "";
  const isClaudeTarget = isClaudeThreadIdPrefix(safeId);
  const isAgyTarget = isAntigravityThreadIdPrefix(safeId);
  const caps = ctx.sessionCapabilities ?? {};
  const curThread = ctx.currentThread ?? null;
  const curCaps = (curThread?.capabilities as Readonly<Record<string, unknown>> | undefined) ?? undefined;

  if (view.kind === "side") {
    if (isClaudeTarget || caps.serviceSideThreads !== true) return false;
    if (isAgyTarget) {
      if (
        curThread &&
        (curThread.id === view.parentThreadId || curThread.id === view.openedFromThreadId) &&
        curThread.viewKind !== "side" &&
        curThread.serviceSide !== true &&
        typeof curCaps?.sideThreads === "boolean"
      ) {
        return curCaps.sideThreads === true;
      }
      return caps.antigravitySessions === true;
    }
    return true;
  }
  if (isClaudeTarget || isAgyTarget) {
    if (curThread && (curThread.id === safeId || curThread.id === view.parentThreadId || curThread.id === view.openedFromThreadId)) {
      return curCaps?.subagents === true;
    }
    return isClaudeTarget ? caps.claudeSessions === true : caps.antigravitySessions === true;
  }
  return caps.serviceSubagents === true;
}

function resolveActiveTurnDurationInfo(
  composerMetrics: Readonly<Record<string, unknown>> | null | undefined,
  threadTurns: readonly Readonly<Record<string, unknown>>[] | null | undefined,
  isRunning: boolean,
  opts: {
    readonly thread?: Readonly<Record<string, unknown>> | null;
    readonly compactionLocked?: boolean;
    readonly now?: number;
  } = {},
): { readonly durationMs: number; readonly live: boolean } | null {
  if (!composerMetrics) return null;
  const enriched =
    "turnDurationContext" in composerMetrics && composerMetrics.turnDurationContext
      ? composerMetrics
      : (enrichComposerMetricsWithTurnTimings(composerMetrics as Record<string, unknown>, threadTurns, {
          isRunning,
          thread: opts.thread ?? null,
          compactionLocked: opts.compactionLocked === true,
        }) as Readonly<Record<string, unknown>> | null);
  const durationCtx = (enriched?.turnDurationContext ?? null) as {
    readonly sameTurn: boolean;
    readonly matchedTurn: Readonly<Record<string, unknown>> | null;
    readonly running: boolean;
    readonly passiveActive: boolean;
    readonly passiveStartedAtMs: number | null;
  } | null;
  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const computed = durationCtx
    ? composerMetricsTurnDuration(durationCtx.matchedTurn, enriched, {
        running: durationCtx.sameTurn && durationCtx.running,
        passiveActive: durationCtx.passiveActive,
        passiveStartedAtMs: durationCtx.passiveStartedAtMs,
        now,
      })
    : composerMetricsTurnDuration(null, enriched ?? composerMetrics, { now });
  if (!computed || !isValidNonNegativeNumber(computed.durationMs)) return null;
  return { durationMs: computed.durationMs, live: Boolean(computed.live) };
}

/**
 * 按 6072e9be6 恢复（LP-0497）：旧位置 assets/harness/features/composer/metrics.js:631-637；
 * 根据当前活跃轮次与运行态计算实时本轮耗时（毫秒），供父组件透传 activeTurnDurationMs 刷新 Token 弹窗「本轮耗时」。
 */
export function resolveActiveTurnDurationMs(
  composerMetrics: Readonly<Record<string, unknown>> | null | undefined,
  threadTurns: readonly Readonly<Record<string, unknown>>[] | null | undefined,
  isRunning: boolean,
  opts: {
    readonly thread?: Readonly<Record<string, unknown>> | null;
    readonly compactionLocked?: boolean;
    readonly now?: number;
  } = {},
): number | null {
  return resolveActiveTurnDurationInfo(composerMetrics, threadTurns, isRunning, opts)?.durationMs ?? null;
}

export interface WorkspaceFileMentionInsertResult {
  readonly ok: boolean;
  readonly path?: string;
  readonly isDir?: boolean;
  readonly baseName?: string;
  readonly duplicate?: boolean;
  readonly limitReached?: boolean;
  readonly error?: string;
}

export interface WorkspaceFileMentionInsertEditorLike {
  readonly insertFileMention?: (
    payload: { readonly path: string; readonly isDir: boolean; readonly projectId?: string },
    options?: { readonly focus?: boolean; readonly expandApproval?: boolean; readonly silent?: boolean },
  ) => WorkspaceFileMentionInsertResult | void;
  readonly focus?: () => void;
}

// 用户拍板（2026-12-08）：正文文件链接与侧栏文件树/变更列表右键「引用此文件/目录到输入框」统一直接向编辑框光标处插入行内 `@path` 芯片，
// 不再塞入顶部引用胶囊栏；目录判定优先采用菜单透传的权威 capabilities.kind（兼容变更列表 target.kind 恒为 "change"），
// 移动端全屏文件/变更页插入后按需仅弹轻提示，不误记顶部引用胶囊计数。（LP-0611 按 6072e9be6 恢复）
export function insertWorkspaceFileMentionFromMenu({
  relPath,
  info = null,
  capabilities = null,
  isDirectory = false,
  sourceProjectId = "",
  inMobileFullScreen = false,
  showMobileSuccessNotice = false,
  readOnly = false,
  editorHandle = null,
  updateDraft,
  onExpandComposer,
  showNotice,
}: {
  readonly relPath: string;
  readonly info?: { readonly isDirectory?: boolean } | null;
  readonly capabilities?: Readonly<Record<string, unknown>> | null;
  readonly isDirectory?: boolean;
  readonly sourceProjectId?: string;
  readonly inMobileFullScreen?: boolean;
  readonly showMobileSuccessNotice?: boolean;
  readonly readOnly?: boolean;
  readonly editorHandle?: WorkspaceFileMentionInsertEditorLike | PromptEditorHandle | null;
  readonly updateDraft?: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly onExpandComposer?: () => void;
  readonly showNotice?: (message: string, isError?: boolean) => void;
}): WorkspaceFileMentionInsertResult | null {
  const isDir = info?.isDirectory === true || capabilities?.kind === "directory" || isDirectory === true;
  const normalizedProjectId = String(sourceProjectId || "").trim();
  const payload = {
    path: relPath,
    isDir,
    ...(normalizedProjectId ? { projectId: normalizedProjectId } : {}),
  };

  let res: WorkspaceFileMentionInsertResult | null = null;
  const insertFn = editorHandle?.insertFileMention as WorkspaceFileMentionInsertEditorLike["insertFileMention"] | undefined;
  if (insertFn) {
    const rawResult = insertFn(payload, {
      focus: !inMobileFullScreen,
      expandApproval: !inMobileFullScreen,
      silent: true,
    });
    res = rawResult && typeof rawResult === "object" ? rawResult : { ok: true, path: relPath, isDir };
  } else if (updateDraft) {
    if (readOnly) {
      // 对齐 6072e9be6 composer-quotes-mentions.js:194（LP-0475）：只读或不可编辑会话统一返回「当前会话暂不可插入文件提及」。
      res = { ok: false, error: "当前会话暂不可插入文件提及" };
    } else {
      let duplicated = false;
      updateDraft(prev => {
        if (prev.fileMentions.some(item => item.path === relPath && (item.projectId ?? "") === normalizedProjectId)) {
          duplicated = true;
          return prev;
        }
        return {
          ...prev,
          fileMentions: [...prev.fileMentions, payload],
        };
      });
      if (duplicated) {
        res = { ok: false, duplicate: true, error: "该文件已在输入框中引用" };
      } else {
        if (!inMobileFullScreen) {
          onExpandComposer?.();
          editorHandle?.focus?.();
        }
        res = { ok: true, path: relPath, isDir };
      }
    }
  } else {
    return null;
  }

  if (!res.ok) {
    if (res.error) showNotice?.(res.error, !res.duplicate);
    return res;
  }
  if (showMobileSuccessNotice && inMobileFullScreen) {
    const baseName =
      res.baseName ||
      String(relPath || "")
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .at(-1) ||
      relPath;
    showNotice?.(`已插入 @${baseName}${isDir ? "/" : ""}`, false);
  }
  return res;
}
