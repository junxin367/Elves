// WorkspaceRootApp 辅助状态与副作用封装：
// 将 Fast 模式、提示词优化、会话 Token 统计、Claude/AGY 额度、Skill 目录、新建会话项目分支、
// 排队撤回编辑与多源引用路由收口到独立模块，避免 WorkspaceRootApp 单函数持续膨胀。

import { type MutableRefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatDateTime, formatQuotaResetDetailed } from "../../../../assets/harness/format.js";
import {
  evaluateFastModePolicy,
  externalHolderLabelFor,
  isFastModelSupported,
  isThreadOwnedElsewhere,
  isThreadReleasableElsewhere,
} from "../protocol/composer/composer-rules";
import { enrichComposerMetricsWithTurnTimings } from "../protocol/composer/metrics";
import type { ComposerMetricsSnapshot, ExternalQuotaGroupExtra, ExternalQuotaSummary, ExternalQuotaWindowExtra } from "./conversation/ComposerFooterBar";
import type { MessageQuoteSelectionPayload } from "./conversation/ConversationPane";
import type { PromptComposerFastModeState, PromptEditorHandle } from "./conversation/PromptComposer";
import type { QueueDisplayItem } from "./conversation/QueueSection";
import {
  type ComposerAttachmentRef,
  type ComposerModelCapability,
  type ConversationBackend,
  type FileMentionChip,
  type InlineQuoteChip,
  PERMISSION_MODES_BY_BACKEND,
  type PromptOptimizationSettings,
  type PromptOptimizationState,
  type PromptOptimizationStyle,
  type ReasoningEffortOption,
  type SkillChip,
  type SlashAutocompleteItem,
  type TopQuoteCard,
  formatReasoningEffortLabel,
  routeQuoteForComposer,
} from "./conversation/conversationModel";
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
import { createQuoteCardFromMessage, readNonEmptyString } from "./workspaceViewProjectors";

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
  readonly error?: string;
}

export interface WorkspaceRootAuxParams {
  readonly ownerKey: string;
  readonly authenticated: boolean;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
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
  readonly saveSharedSettings?: (patch: Record<string, unknown>) => Promise<unknown>;
  readonly refreshSharedSettings?: (force?: boolean) => Promise<unknown>;
  readonly sharedSettingsReady?: boolean;
  readonly sharedPromptOptimization?: unknown;
  readonly isAndroidContainer?: boolean;
  readonly authScope?: string;
  readonly threadFastMode?: boolean;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
  readonly threadTurns?: readonly Readonly<Record<string, unknown>>[] | null;
  readonly composerEditorHandleRef?: MutableRefObject<PromptEditorHandle | null>;
}

export interface WorkspaceRootAuxState {
  readonly gitBranch: string | null;
  readonly slashItems: readonly SlashAutocompleteItem[];
  readonly loadingSkills: boolean;
  readonly fastMode: PromptComposerFastModeState | null;
  readonly onToggleFastMode: (nextEnabled: boolean) => void;
  readonly promptOptimization: PromptOptimizationStateWithConfig | null;
  readonly promptOptimizationDefaultSystemPrompt: string;
  readonly onTriggerPromptOptimization: () => void;
  readonly onCancelPromptOptimization: () => void;
  readonly onUndoPromptOptimization: () => void;
  readonly onSavePromptOptimizationSettings: (settings: PromptOptimizationSettingsWithTemplates) => Promise<void>;
  readonly composerMetrics: ComposerMetricsSnapshot | null;
  readonly quotaSummary: ExternalQuotaSummary | null;
  readonly onQuotaRefresh: (opts: { readonly manual: boolean; readonly verifyAccount: boolean; readonly includeLocal?: boolean }) => void;
  readonly editingQueued: boolean;
  readonly queueInsertBeforeIds: readonly string[];
  readonly clearQueuedEditMeta: () => void;
  readonly resetNewChatDraftAux: () => void;
  readonly handleWithdrawQueuedToDraft: (item: QueueDisplayItem) => Promise<void>;
  readonly handleQuoteMessage: (payload: MessageQuoteSelectionPayload) => void;
  readonly handleQuoteReaderCode: (quote: ReaderCodeQuotePayload) => void;
  readonly handleQuoteReaderDiff: (quote: DiffSelectionQuotePayload | null) => void;
  readonly handleQuoteReaderFileTarget: (target: ReaderFileContextTarget) => void;
  readonly permissionMode: string;
  readonly supportedPermissionModes: readonly string[] | null;
  readonly allowBypassPermission: boolean;
  readonly permissionPendingMode: string | null;
  readonly permissionEffectiveMode: string | null;
  readonly onPermissionModeChange: (mode: string) => void;
}

interface PermissionCatalogEntry {
  readonly scope: string;
  readonly modes: readonly string[];
  readonly defaultMode: string;
  readonly loadedAt: number;
  readonly error?: string;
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

export function formatQuotaResetHoverTitle(
  resetAtMs: number | null,
  timeZone: string | null | undefined,
  hostLocal: boolean | undefined,
  nowMs: number,
): string {
  if (!resetAtMs || !Number.isFinite(resetAtMs) || resetAtMs <= nowMs) return "";
  const detailed = formatQuotaResetDetailed(resetAtMs, nowMs);
  let envTz = "";
  try {
    envTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    envTz = "";
  }
  const wslTz = typeof timeZone === "string" ? timeZone.trim() : "";
  if (!wslTz && !(hostLocal && envTz)) return "";
  const fmt = (tz: string) => formatDateTime(resetAtMs, { includeSeconds: false, timeZone: tz, includeTimeZoneName: true });
  if (!wslTz) return `${detailed}\n${fmt(envTz)}（${envTz}）`;
  const wslLine = `${fmt(wslTz)}（${wslTz}）`;
  const envLine = envTz ? `${fmt(envTz)}（${envTz}）` : "";
  return `${detailed}\n${wslLine}${envLine && envLine !== wslLine ? `\n${envLine}` : ""}`;
}

/** 按 v0.1.3 基线还原（UIP-0181～UIP-0186）：解析 Claude / Antigravity 原生额度字段（usedPercentage / resetsAt / subscriptionType / groups / metrics / lastForecast）。 */
export function parseQuotaUsageSnapshot(
  snap: Pick<QuotaUsageSnapshot, "backend" | "accountScope" | "usage" | "profile" | "refreshing" | "checkedAt"> | null,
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
  const subscriptionType =
    sanitizeQuotaSubscription(profile.subscriptionType) ??
    sanitizeQuotaSubscription(usage.subscriptionType) ??
    sanitizeQuotaSubscription(profile.plan) ??
    sanitizeQuotaSubscription(usage.subscriptionLabel);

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
  if (subscriptionType) memory.subscriptionType = subscriptionType;

  const hostLocal = usage.hostLocal === true;
  const timeZone = sanitizeQuotaTimeZone(usage.timeZone);
  const base = {
    accountEmail,
    subscriptionType: subscriptionType ?? null,
    subscriptionLabel: subscriptionType,
    timeZone,
    hostLocal,
    observedAtMs: snap.checkedAt,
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

// 按 v0.1.3 基线还原（UIP-0107 / new-chat-settings.js:139-161, permissions.js:84-104）：
// 新建权限优先级：草稿显式选择 > 共享记忆（受目录/newSessionDefaults 允许）> Codex /api/read/newSessionDefaults（默认 full-access "完全访问"）或实例默认权限。
export function resolveNewChatPermissionMode(
  backend: ConversationBackend,
  codexSessionDefaultsEnabled: boolean,
  draftChoice: string | null,
  rememberedMode: string | undefined,
  codexDefaults: CodexCreationDefaultsSnapshot | null,
  catalogModes: readonly string[],
  catalogDefaultMode: string,
): string {
  if (draftChoice && isKnownPermissionMode(backend, draftChoice)) return draftChoice;
  if (backend === "codex") {
    if (!codexSessionDefaultsEnabled) return rememberedMode && isKnownPermissionMode("codex", rememberedMode) ? rememberedMode : "configured";
    return rememberedMode && codexDefaults?.permissionModes.includes(rememberedMode) ? rememberedMode : codexDefaults?.permissionMode || "";
  }
  if (backend === "antigravity") {
    const opts = PERMISSION_MODES_BY_BACKEND.antigravity;
    return opts.find(opt => opt.value === rememberedMode)?.value || opts.find(opt => opt.value === catalogDefaultMode)?.value || "default";
  }
  const matched = rememberedMode ? catalogModes.find(mode => mode === rememberedMode || sameClaudePermissionMode(mode, rememberedMode)) : undefined;
  return matched || catalogDefaultMode || "";
}

// 按 v0.1.3 基线还原（UIP-0214 / baseline-src permissions.js:103-104）：
// 已有 Claude 会话未显式设置 permissionMode 或值为 "configured" 时，优先回退读取 threadMeta.nativeSettings.permissionMode，
// 再回退实例默认权限，避免命中空值导致权限按钮退化为“权限”且菜单无选中勾号（桌面与手机共用）。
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
    return readNonEmptyString(nativePermissionMode) || readNonEmptyString(catalogDefaultMode) || "";
  }
  return chosen;
}

// 按 v0.1.3 基线还原（UIP-0109 / session-send-controller.js:992-1088, composer-rules.js:104-129）：
// 复用 evaluateFastModePolicy 与 isFastModelSupported：非 GPT 隐藏；目录未就绪或 Fast 不可用时禁用（opacity 0.45 / cursor not-allowed）。
export function resolveComposerFastModeView(input: {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly backend: ConversationBackend;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedModelId: string;
  readonly modelCatalog: ComposerModelCatalogMeta | null | undefined;
  readonly preference: boolean | undefined;
  readonly writing: boolean;
  readonly connected: boolean;
  readonly readOnly: boolean;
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
  const modelSupported = isFastModelSupported(input.selectedModelId, {
    fastModelAliases: input.modelCatalog?.fastModelAliases ?? null,
    modelsList: input.modelCatalog?.models ?? [],
  });
  if (!modelSupported) return { state: null, supported: false, canDisable: false };
  const directoryReady = Boolean(input.modelCatalog?.ready && input.modelCatalog.loadedAt > 0);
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
  const disabled = (!policy.supported && !policy.canDisable) || busy || !input.connected || input.readOnly;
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
    state: { visible: true, enabled: pressed, loading: busy, disabled, reason },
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

function hydrateWithdrawnDraft(raw: Readonly<Record<string, unknown>>): Partial<ComposerDraftPayload> {
  const prompt = readNonEmptyString(raw.prompt) ?? readNonEmptyString(raw.text) ?? "";
  const fileMentions = Array.isArray(raw.fileMentions) ? (raw.fileMentions as FileMentionChip[]) : [];
  const skills = Array.isArray(raw.skills) ? (raw.skills as SkillChip[]) : [];
  const rawQuotes = Array.isArray(raw.quotedReferences) ? raw.quotedReferences : Array.isArray(raw.quotes) ? raw.quotes : [];
  const quotes: TopQuoteCard[] = [];
  const inlineQuotes: InlineQuoteChip[] = [];
  for (let i = 0; i < rawQuotes.length; i++) {
    const q = rawQuotes[i] as Record<string, unknown> | null;
    if (!q || typeof q !== "object") continue;
    const id = readNonEmptyString(q.id) ?? `withdrawn-q-${i}`;
    const text = readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "";
    if (q.placement === "inline") {
      inlineQuotes.push({ id, kind: q.kind === "code" ? "code" : "message", text, role: readNonEmptyString(q.role) });
    } else {
      const kind: TopQuoteCard["kind"] =
        q.kind === "diff" || q.kind === "file" || q.kind === "code" || q.kind === "doc" || q.kind === "workspaceFile" ? q.kind : "message";
      quotes.push({
        id,
        kind,
        text,
        title: readNonEmptyString(q.title),
        sourcePath: readNonEmptyString(q.sourcePath) ?? readNonEmptyString(q.path),
        lineRange: readNonEmptyString(q.lineRange),
      });
    }
  }
  const attachments: ComposerAttachmentRef[] = [];
  const rawFiles = Array.isArray(raw.attachments) ? raw.attachments : Array.isArray(raw.fileAttachments) ? raw.fileAttachments : [];
  for (let i = 0; i < rawFiles.length; i++) {
    const f = rawFiles[i] as Record<string, unknown> | null;
    if (!f || typeof f !== "object") continue;
    const kind = f.kind === "image" || f.kind === "video" || f.kind === "folder" ? f.kind : "file";
    attachments.push({
      id: readNonEmptyString(f.id) ?? `withdrawn-att-${i}`,
      kind,
      name: readNonEmptyString(f.name) ?? "附件",
      path: readNonEmptyString(f.path),
      previewUrl: readNonEmptyString(f.previewUrl) ?? readNonEmptyString(f.url),
      mime: readNonEmptyString(f.mime),
    });
  }
  return { text: prompt, fileMentions, skills, quotes, inlineQuotes, attachments };
}

export interface PromptOptimizationPromptTemplates {
  readonly concise: string;
  readonly structured: string;
  readonly coding: string;
}

export interface PromptOptimizationSettingsWithTemplates extends PromptOptimizationSettings {
  readonly prompts?: PromptOptimizationPromptTemplates;
}

export interface PromptOptimizationModelCatalogResult {
  readonly models: readonly ComposerModelCapability[];
  readonly defaultModel?: string;
  readonly allowUltra?: boolean;
}

export interface PromptOptimizationStateWithConfig extends PromptOptimizationState {
  readonly settings?: PromptOptimizationSettingsWithTemplates;
  readonly defaultPrompts?: PromptOptimizationPromptTemplates;
  readonly settingsSupported?: boolean;
  readonly readOnly?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly onEnsureLoaded?: () => void | Promise<void>;
  readonly loadModelsForInstance?: (instanceId: string, backend: "codex" | "claude") => Promise<PromptOptimizationModelCatalogResult>;
}

export interface PromptOptimizationDefaultsSnapshot {
  readonly instanceId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly style: PromptOptimizationStyle;
  readonly includeRecentContext: boolean;
  readonly prompts: PromptOptimizationPromptTemplates;
}

const DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID = "codex:local";
const CLAUDE_PROMPT_OPT_EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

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

// 按 v0.1.3 基线还原（UIP-0218 / prompt-optimization.js:354-376）：保留已保存/隐藏/目录外模型选项，防止 Select 回退首项。
export function resolvePromptOptimizationModelSelection(
  activeModels: readonly ComposerModelCapability[],
  savedModel: string,
  catalogDefaultModel?: string,
): {
  readonly value: string;
  readonly options: Array<{ readonly value: string; readonly label: string; readonly description?: string }>;
} {
  const matched = activeModels.find(m => m.id === savedModel || m.model === savedModel) ?? null;
  const visibleModels = activeModels.filter(m => m.hidden !== true);
  const catalogDefault = catalogDefaultModel ? visibleModels.find(m => m.id === catalogDefaultModel || m.model === catalogDefaultModel) : null;
  const value = savedModel ? (matched?.id ?? savedModel) : (catalogDefault?.id ?? visibleModels[0]?.id ?? "");
  const options: Array<{ readonly value: string; readonly label: string; readonly description?: string }> = visibleModels.map(m => ({
    value: m.id,
    label: m.displayName || m.id,
    description: m.displayName && m.displayName !== m.id ? m.id : undefined,
  }));
  if (value && !options.some(opt => opt.value === value)) {
    const hiddenMatch = activeModels.find(m => m.id === value || m.model === value);
    options.unshift({
      value,
      label: hiddenMatch?.hidden === true ? `${hiddenMatch.displayName || value}（已隐藏，保留当前配置）` : value,
    });
  }
  if (options.length === 0) options.push({ value: value || "", label: value || "沿用默认模型" });
  return { value, options };
}

// 按 v0.1.3 基线还原（UIP-0218 / prompt-optimization.js:59-81,296-311）：
// 依据所选实例后端与 Ultra 开关过滤思考深度，目录外或加载中保留已保存档位不静默改写。
export function resolvePromptOptimizationEffortSelection(params: {
  readonly effortOptions: readonly ReasoningEffortOption[];
  readonly selectedModelCap: ComposerModelCapability | null;
  readonly backend: "codex" | "claude";
  readonly allowUltra: boolean;
  readonly savedEffort: string;
}): { readonly value: string; readonly options: readonly ReasoningEffortOption[] } {
  const { effortOptions, selectedModelCap, backend, allowUltra, savedEffort } = params;
  let filtered = effortOptions.filter(opt => (allowUltra || opt.value !== "ultra") && (backend !== "claude" || CLAUDE_PROMPT_OPT_EFFORTS.includes(opt.value)));
  if (filtered.length === 0 && backend === "claude") {
    filtered = CLAUDE_PROMPT_OPT_EFFORTS.map(value => ({ value, label: formatReasoningEffortLabel(value) }));
  }
  const normalizedSaved = (savedEffort || "").trim().toLowerCase();
  const canPreserveSaved =
    Boolean(normalizedSaved) &&
    (!selectedModelCap || effortOptions.length === 0) &&
    (allowUltra || normalizedSaved !== "ultra") &&
    (backend !== "claude" || CLAUDE_PROMPT_OPT_EFFORTS.includes(normalizedSaved));
  if (canPreserveSaved && !filtered.some(opt => opt.value === normalizedSaved)) {
    filtered = [...filtered, { value: normalizedSaved, label: formatReasoningEffortLabel(normalizedSaved) }];
  }
  const value =
    normalizedSaved && filtered.some(opt => opt.value === normalizedSaved)
      ? normalizedSaved
      : filtered.some(opt => opt.value === "medium")
        ? "medium"
        : (filtered[0]?.value ?? normalizedSaved);
  return { value, options: filtered };
}

// 按 v0.1.3 基线还原手机/Android 分支（UIP-0218 连带，prompt-optimization.js:121-122, session-send-controller.js:975）：
// 仅 PC 网页与 Windows 客户端响应非触摸右键打开提示词优化设置弹窗，手机窄屏（<=760px）、触摸长按及 Android 容器保持原行为不弹出设置窗。
export function shouldBlockPromptOptimizationSettingsOpen(params: { readonly pointerType?: string; readonly isAndroidContainer?: boolean }): boolean {
  if (params.pointerType === "touch" || params.isAndroidContainer === true) return true;
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px)").matches;
}

export interface PromptOptimizationDialogInstanceLike {
  readonly id: string;
  readonly backend: ConversationBackend;
  readonly label: string;
  readonly ready?: boolean;
  readonly disabled?: boolean;
  readonly connectionMode?: string;
}

// 按 v0.1.3 基线还原（UIP-0218）：集中托管提示词优化设置弹窗的草稿回显、按实例加载模型目录、三风格模板切换与保存状态，
// 保持 ComposerAuxBars.tsx 聚焦纯展示渲染并控制单文件规模。
export function usePromptOptimizationDialogController(params: {
  readonly state: PromptOptimizationStateWithConfig;
  readonly eligibleInstances: readonly PromptOptimizationDialogInstanceLike[];
  readonly allInstances: readonly PromptOptimizationDialogInstanceLike[];
  readonly fallbackModels: readonly ComposerModelCapability[];
  readonly defaultSystemPrompt: string;
  readonly onUpdateSettings?: (patch: Partial<PromptOptimizationSettingsWithTemplates>) => void;
  readonly onSaveSettings?: (settings: PromptOptimizationSettingsWithTemplates) => void | Promise<void>;
}) {
  const { state, eligibleInstances, allInstances, fallbackModels, defaultSystemPrompt, onUpdateSettings, onSaveSettings } = params;
  const firstEligibleInstanceId = eligibleInstances[0]?.id ?? "";
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [instanceModelCatalogs, setInstanceModelCatalogs] = useState<Readonly<Record<string, PromptOptimizationModelCatalogResult>>>({});
  const userEditedRef = useRef(false);
  const wasOpenRef = useRef(false);
  const [draft, setDraft] = useState<PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates }>(() =>
    resolvePromptOptimizationDraft(state, firstEligibleInstanceId, defaultSystemPrompt),
  );

  // 打开弹窗或后台默认模板/共享配置到达时（用户尚未编辑前）同步草稿，避免旧空值或硬编码初值覆盖已保存配置（UIP-0218）。
  useEffect(() => {
    const justOpened = settingsOpen && !wasOpenRef.current;
    wasOpenRef.current = settingsOpen;
    if (!settingsOpen) return;
    if (justOpened) {
      userEditedRef.current = false;
      void state.onEnsureLoaded?.();
    }
    if (justOpened || !userEditedRef.current) setDraft(resolvePromptOptimizationDraft(state, firstEligibleInstanceId, defaultSystemPrompt));
  }, [defaultSystemPrompt, firstEligibleInstanceId, settingsOpen, state.defaultPrompts, state.onEnsureLoaded, state.settings]);

  const selectedInstanceEntry = useMemo(() => eligibleInstances.find(inst => inst.id === draft.instanceId) ?? null, [draft.instanceId, eligibleInstances]);
  const selectedInstanceBackend: "codex" | "claude" =
    selectedInstanceEntry?.backend === "claude" || selectedInstanceEntry?.backend === "codex"
      ? selectedInstanceEntry.backend
      : draft.instanceId.startsWith("claude:")
        ? "claude"
        : "codex";
  const loadModelsForInstance = state.loadModelsForInstance;

  // 按 v0.1.3 基线还原（UIP-0218 / prompt-optimization.js:383-442）：弹窗按所选优化实例异步拉取对应模型目录。
  useEffect(() => {
    if (
      !settingsOpen ||
      !draft.instanceId ||
      !loadModelsForInstance ||
      !selectedInstanceEntry ||
      selectedInstanceEntry.disabled ||
      selectedInstanceEntry.ready === false
    ) {
      return;
    }
    let cancelled = false;
    void loadModelsForInstance(draft.instanceId, selectedInstanceBackend)
      .then(catalog => {
        if (!cancelled) setInstanceModelCatalogs(prev => ({ ...prev, [draft.instanceId]: catalog }));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [draft.instanceId, loadModelsForInstance, selectedInstanceBackend, selectedInstanceEntry, settingsOpen]);

  const activeCatalog = draft.instanceId ? instanceModelCatalogs[draft.instanceId] : undefined;
  const activeModels = activeCatalog?.models ?? fallbackModels;
  const selectedModelCap = useMemo(() => activeModels.find(m => m.id === draft.model || m.model === draft.model) ?? null, [activeModels, draft.model]);
  const modelSelection = useMemo(
    () => resolvePromptOptimizationModelSelection(activeModels, draft.model, activeCatalog?.defaultModel),
    [activeCatalog?.defaultModel, activeModels, draft.model],
  );
  const instanceOptionSpecs = useMemo(() => {
    const opts: Array<{ readonly value: string; readonly label: string; readonly iconBackend?: ConversationBackend; readonly disabled?: boolean }> =
      eligibleInstances.map(inst => ({
        value: inst.id,
        label: inst.label,
        iconBackend: inst.backend,
        disabled: inst.disabled || inst.ready === false,
      }));
    if (draft.instanceId && !opts.some(opt => opt.value === draft.instanceId)) {
      const known = allInstances.find(inst => inst.id === draft.instanceId);
      const isClaudeAccount = known?.backend === "claude" && known.connectionMode !== "api";
      const label = known ? (isClaudeAccount ? `${known.label}（账号登录暂不支持）` : `${known.label}（暂不可用）`) : `${draft.instanceId}（暂不可用）`;
      opts.push({ value: draft.instanceId, label, iconBackend: known?.backend, disabled: true });
    } else if (opts.length === 0) {
      opts.push({ value: "", label: "暂无可用实例", disabled: true });
    }
    return opts;
  }, [allInstances, draft.instanceId, eligibleInstances]);

  const activeSystemPrompt = draft.prompts[draft.style] ?? draft.systemPrompt ?? "";
  const activeDefaultPrompt = state.defaultPrompts?.[draft.style] || defaultSystemPrompt || "";
  const selectedInstanceEligible = Boolean(selectedInstanceEntry && !selectedInstanceEntry.disabled && selectedInstanceEntry.ready !== false);

  const selectInstance = useCallback(
    (val: string) => {
      userEditedRef.current = true;
      const nextModel = val === state.settings?.instanceId ? (state.settings?.model ?? "") : "";
      setDraft(prev => ({ ...prev, instanceId: val, model: nextModel }));
    },
    [state.settings?.instanceId, state.settings?.model],
  );
  const selectModel = useCallback((val: string) => {
    userEditedRef.current = true;
    setDraft(prev => ({ ...prev, model: val }));
  }, []);
  const selectEffort = useCallback((val: string) => {
    userEditedRef.current = true;
    setDraft(prev => ({ ...prev, reasoningEffort: val }));
  }, []);
  const selectStyle = useCallback(
    (val: string) => {
      userEditedRef.current = true;
      const nextStyle = val as PromptOptimizationStyle;
      setDraft(prev => ({
        ...prev,
        style: nextStyle,
        systemPrompt: prev.prompts[nextStyle] || state.defaultPrompts?.[nextStyle] || defaultSystemPrompt || "",
      }));
    },
    [defaultSystemPrompt, state.defaultPrompts],
  );
  const setIncludeContext = useCallback((checked: boolean) => {
    userEditedRef.current = true;
    setDraft(prev => ({ ...prev, includeRecentContext: checked }));
  }, []);
  const setPromptText = useCallback((nextText: string) => {
    userEditedRef.current = true;
    setDraft(prev => ({ ...prev, systemPrompt: nextText, prompts: { ...prev.prompts, [prev.style]: nextText } }));
  }, []);
  const resetDefaultPrompt = useCallback(() => {
    userEditedRef.current = true;
    setDraft(prev => ({ ...prev, systemPrompt: activeDefaultPrompt, prompts: { ...prev.prompts, [prev.style]: activeDefaultPrompt } }));
  }, [activeDefaultPrompt]);
  const saveDraft = useCallback(
    async (resolvedEffort: string) => {
      if (!selectedInstanceEligible) return;
      const payload: PromptOptimizationSettingsWithTemplates = {
        ...draft,
        model: modelSelection.value.trim(),
        reasoningEffort: resolvedEffort || "medium",
        systemPrompt: activeSystemPrompt,
      };
      setSaving(true);
      try {
        if (onSaveSettings) await onSaveSettings(payload);
        else onUpdateSettings?.(payload);
        setSettingsOpen(false);
      } finally {
        setSaving(false);
      }
    },
    [activeSystemPrompt, draft, modelSelection.value, onSaveSettings, onUpdateSettings, selectedInstanceEligible],
  );

  return {
    settingsOpen,
    setSettingsOpen,
    saving,
    draft,
    selectedInstanceBackend,
    selectedInstanceEligible,
    allowUltra: activeCatalog?.allowUltra !== false,
    selectedModelCap,
    modelSelection,
    instanceOptionSpecs,
    activeSystemPrompt,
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

// 按 v0.1.3 基线还原（UIP-0218 / baseline-src prompt-optimization.js:616-631）：
// 校验并解析 GET /api/settings/prompt-optimization 返回的默认配置与三套风格默认系统提示词。
export function parsePromptOptimizationDefaults(raw: unknown): PromptOptimizationDefaultsSnapshot | null {
  const rec = asRecord(raw);
  const defaults = asRecord(rec?.defaults);
  const prompts = asRecord(defaults?.prompts);
  if (!defaults || !prompts) return null;
  const concise = typeof prompts.concise === "string" ? prompts.concise : "";
  const structured = typeof prompts.structured === "string" ? prompts.structured : "";
  const coding = typeof prompts.coding === "string" ? prompts.coding : "";
  if (!concise && !structured && !coding) return null;
  const styleRaw = readNonEmptyString(defaults.style);
  const style: PromptOptimizationStyle = styleRaw === "structured" || styleRaw === "coding" ? styleRaw : "concise";
  return {
    instanceId: readNonEmptyString(defaults.instanceId) ?? DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
    model: typeof defaults.model === "string" ? defaults.model : "",
    reasoningEffort: readNonEmptyString(defaults.reasoningEffort) ?? "medium",
    style,
    includeRecentContext: Boolean(defaults.includeRecentContext),
    prompts: { concise, structured, coding },
  };
}

// 按 v0.1.3 基线还原（UIP-0218 / baseline-src prompt-optimization.js:83-103）：
// 将共享设置已保存的 promptOptimization 与服务端 defaults 合并，补齐模型、思考深度、上下文开关及各风格系统提示词。
export function mergePromptOptimizationConfig(
  defaults: PromptOptimizationDefaultsSnapshot | null | undefined,
  stored: unknown,
): PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates; readonly systemPrompt: string } {
  const src = asRecord(stored) ?? {};
  const defPrompts = defaults?.prompts;
  const srcPrompts = asRecord(src.prompts) ?? {};
  const styleRaw = readNonEmptyString(src.style) ?? defaults?.style ?? "concise";
  const style: PromptOptimizationStyle = styleRaw === "structured" || styleRaw === "coding" ? styleRaw : "concise";
  const prompts: PromptOptimizationPromptTemplates = {
    concise: readNonEmptyString(srcPrompts.concise) ?? defPrompts?.concise ?? "",
    structured: readNonEmptyString(srcPrompts.structured) ?? defPrompts?.structured ?? "",
    coding: readNonEmptyString(srcPrompts.coding) ?? defPrompts?.coding ?? "",
  };
  return {
    instanceId: readNonEmptyString(src.instanceId) ?? defaults?.instanceId ?? DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
    model: typeof src.model === "string" ? src.model : (defaults?.model ?? ""),
    reasoningEffort: readNonEmptyString(src.reasoningEffort) ?? defaults?.reasoningEffort ?? "medium",
    style,
    includeRecentContext: typeof src.includeRecentContext === "boolean" ? src.includeRecentContext : Boolean(defaults?.includeRecentContext),
    prompts,
    systemPrompt: prompts[style],
  };
}

// 按 v0.1.3 基线还原（UIP-0218 / crates/elves-harness/src/prompt_optimization/mod.rs:97-106）：
// 序列化为 Rust shared_settings 严格契约（deny_unknown_fields），携带三风格 prompts 并剥离仅前端草稿字段 systemPrompt。
export function buildPromptOptimizationSavePayload(
  draft: PromptOptimizationSettingsWithTemplates,
  fallback: PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates },
): Record<string, unknown> {
  const style: PromptOptimizationStyle = draft.style === "structured" || draft.style === "coding" ? draft.style : "concise";
  const activePrompt =
    typeof draft.prompts?.[style] === "string" ? draft.prompts[style] : typeof draft.systemPrompt === "string" ? draft.systemPrompt : fallback.prompts[style];
  const prompts: PromptOptimizationPromptTemplates = {
    concise: style === "concise" ? activePrompt : (draft.prompts?.concise ?? fallback.prompts.concise),
    structured: style === "structured" ? activePrompt : (draft.prompts?.structured ?? fallback.prompts.structured),
    coding: style === "coding" ? activePrompt : (draft.prompts?.coding ?? fallback.prompts.coding),
  };
  return {
    instanceId: (draft.instanceId || fallback.instanceId || DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID).trim(),
    model: (draft.model ?? "").trim(),
    reasoningEffort: (draft.reasoningEffort || fallback.reasoningEffort || "medium").trim().toLowerCase(),
    style,
    includeRecentContext: Boolean(draft.includeRecentContext),
    prompts,
  };
}

function useCurrentSessionMetrics(params: WorkspaceRootAuxParams) {
  const { activeBackend, activeInstanceId, authScope, selectedThreadId, threadMeta, transport, isRunning, metricsActive } = params;
  const [metrics, setMetrics] = useState<ComposerMetricsSnapshot | null>(null);
  const threadId =
    params.authenticated &&
    params.capabilities.sessionMetrics === true &&
    !params.creating &&
    threadMeta?.id === selectedThreadId &&
    threadMeta?.viewKind !== "subagent" &&
    !threadMeta?.sideThreadClosed &&
    activeInstanceId &&
    (threadMeta?.instanceId || threadMeta?.backend)
      ? selectedThreadId
      : null;
  useEffect(() => setMetrics(null), [activeBackend, activeInstanceId, authScope, threadId]);

  useEffect(() => {
    if (!metricsActive || !threadId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    // AGY 的自动压缩由当前会话增量统计发现并推送 tokenUsage；累计统计本身不能用作圆环占用。
    // 仅前台串行读取，执行中 2 秒、空闲 15 秒。轮次结束切换间隔时立即补读。
    const refresh = async () => {
      clearTimeout(timer);
      pending?.abort();
      if (document.hidden) return;
      const controller = new AbortController();
      pending = controller;
      try {
        const res = await transport.request<Record<string, unknown>>("/api/read/sessionMetrics", {
          method: "POST",
          body: { threadId, backend: activeBackend, instanceId: activeInstanceId },
          signal: controller.signal,
        });
        if (controller.signal.aborted || !res || (res.threadId && res.threadId !== threadId)) return;
        if (res.metrics && typeof res.metrics === "object") setMetrics(res.metrics as ComposerMetricsSnapshot);
        else if (typeof res.totalTokens === "number" && res.totalTokens > 0) setMetrics({ totalTokens: res.totalTokens });
      } catch {
        // 统计暂不可用时保留同会话上次实测值，不阻塞正文。
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, isRunning ? 2_000 : 15_000);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      clearTimeout(timer);
      pending?.abort();
    };
  }, [activeBackend, activeInstanceId, authScope, isRunning, metricsActive, threadId, transport]);
  return metrics;
}

function useInstanceQuotaSummary(params: WorkspaceRootAuxParams) {
  const { activeBackend, activeInstanceId, authScope = "local", authenticated, capabilities, composer, creating, selectedThreadId, threadMeta } = params;
  const [quotaSummary, setQuotaSummary] = useState<ExternalQuotaSummary | null>(null);
  const memoryMapRef = useRef<Map<string, QuotaInstanceMemory>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);
  const visibleRef = useRef(false);
  visibleRef.current = quotaSummary !== null;

  const isSubagent = threadMeta?.viewKind === "subagent";
  const allowed = activeBackend === "claude" ? capabilities.claudeSubscriptionUsage === true : capabilities.antigravityUsage === true;
  const eligible = authenticated && (activeBackend === "claude" || activeBackend === "antigravity") && Boolean(activeInstanceId) && allowed && !isSubagent;

  const getMemory = useCallback((key: string) => {
    let mem = memoryMapRef.current.get(key);
    if (!mem) {
      mem = { accountScope: null, accountEmail: null, subscriptionType: null, details: {}, lastForecasts: {} };
      memoryMapRef.current.set(key, mem);
    }
    return mem;
  }, []);

  // 读取 Claude / Antigravity 订阅额度（C-15）；按 v0.1.3 基线还原（UIP-0181～UIP-0186）透传 threadId 与 includeLocal 并按真实原生字段解析。
  const loadQuota = useCallback(
    (opts?: { readonly manual?: boolean; readonly verifyAccount?: boolean; readonly includeLocal?: boolean }) => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
      if (!eligible || (activeBackend !== "claude" && activeBackend !== "antigravity")) {
        setQuotaSummary(null);
        return;
      }
      const seq = ++seqRef.current;
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      abortRef.current = controller;
      const memKey = `${authScope}:${activeBackend}:${activeInstanceId}`;
      const memory = getMemory(memKey);
      const requestLocal = opts?.includeLocal === true || opts?.manual === true;
      void composer
        .loadQuotaUsage({
          backend: activeBackend,
          instanceId: activeInstanceId,
          threadId: !creating && selectedThreadId ? selectedThreadId : undefined,
          includeLocal: requestLocal,
          manualRefresh: opts?.manual === true && !visibleRef.current,
          verifyAccount: opts?.verifyAccount === true,
          signal: controller?.signal,
        })
        .then(snap => {
          if (seqRef.current !== seq || controller?.signal.aborted) return;
          if (!snap) {
            memoryMapRef.current.delete(memKey);
            setQuotaSummary(null);
            return;
          }
          setQuotaSummary(parseQuotaUsageSnapshot(snap, memory, Date.now()));
          if (snap.refreshing && typeof document !== "undefined" && !document.hidden) {
            timerRef.current = setTimeout(
              () => {
                timerRef.current = null;
                if (seqRef.current === seq) loadQuota({ includeLocal: requestLocal });
              },
              requestLocal ? 1_500 : 5_000,
            );
          }
        })
        .catch(() => {});
    },
    [activeBackend, activeInstanceId, authScope, composer, creating, eligible, getMemory, selectedThreadId],
  );

  useEffect(() => {
    if (eligible && (activeBackend === "claude" || activeBackend === "antigravity")) {
      const cached = composer.getCachedQuotaUsage(activeBackend, activeInstanceId);
      setQuotaSummary(cached ? parseQuotaUsageSnapshot(cached, getMemory(`${authScope}:${activeBackend}:${activeInstanceId}`), Date.now()) : null);
    } else {
      setQuotaSummary(null);
    }
    loadQuota();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [activeBackend, activeInstanceId, authScope, composer, eligible, getMemory, loadQuota]);

  return { quotaSummary, loadQuota };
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
    sharedSettingsReady = false,
    sharedPromptOptimization,
    isAndroidContainer = false,
    authScope = "local",
    threadFastMode,
    threadMeta,
    threadTurns,
    composerEditorHandleRef,
  } = params;

  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [slashItems, setSlashItems] = useState<readonly SlashAutocompleteItem[]>([]);
  const [loadingSkills, setLoadingSkills] = useState(false);
  const [draftFastEnabled, setDraftFastEnabled] = useState(false);
  const [threadFastOverride, setThreadFastOverride] = useState<{ readonly threadId: string; readonly enabled: boolean } | null>(null);
  const [fastLoading, setFastLoading] = useState(false);
  const [optState, setOptState] = useState<{
    status: "idle" | "loading" | "optimized";
    requestId: string | null;
    originalText: string | null;
    optimizedText: string | null;
  }>({ status: "idle", requestId: null, originalText: null, optimizedText: null });
  const [promptOptDefaultsState, setPromptOptDefaultsState] = useState<{
    readonly scope: string;
    readonly defaults: PromptOptimizationDefaultsSnapshot;
  } | null>(null);
  const promptOptDefaultsInflightRef = useRef<{ scope: string; promise: Promise<void> } | null>(null);
  const rawComposerMetrics = useCurrentSessionMetrics(params);
  // 按 v0.1.3 基线还原（UIP-0167 / baseline-src metrics.js:653-690）：按 turnId 从当前会话轮次记录推导工具耗时与压缩耗时，
  // 补齐 /api/read/sessionMetrics 未返回的 toolDurationMs / compactionDurationMs（桌面与手机共用）。
  const composerMetrics = useMemo<ComposerMetricsSnapshot | null>(
    () => enrichComposerMetricsWithTurnTimings(rawComposerMetrics as Record<string, unknown> | null, threadTurns) as ComposerMetricsSnapshot | null,
    [rawComposerMetrics, threadTurns],
  );
  const { quotaSummary, loadQuota } = useInstanceQuotaSummary(params);
  const [editingQueued, setEditingQueued] = useState(false);
  const [queueInsertBeforeIds, setQueueInsertBeforeIds] = useState<readonly string[]>([]);
  const [permissionCatalogs, setPermissionCatalogs] = useState<Readonly<Record<string, PermissionCatalogEntry>>>({});
  const [draftPermissionChoice, setDraftPermissionChoice] = useState<{
    readonly scope: string;
    readonly backend: ConversationBackend;
    readonly instanceId: string;
    readonly mode: string;
  } | null>(null);
  const [threadPermissionOverride, setThreadPermissionOverride] = useState<{ readonly threadId: string; readonly mode: string } | null>(null);
  const permissionCatalogsRef = useRef(permissionCatalogs);
  permissionCatalogsRef.current = permissionCatalogs;
  const permissionSavingRef = useRef<Set<string>>(new Set());
  const codexGlobalSkillsRef = useRef<{ scope: string; items: readonly SlashAutocompleteItem[] }>({ scope: "", items: [] });

  const sessionPermissionsEnabled = capabilities.sessionPermissions === true;
  const codexSessionDefaultsEnabled = capabilities.codexSessionDefaults === true;
  const threadPermissionMode = readNonEmptyString(threadMeta?.permissionMode);
  const threadNativeSettings = asRecord(threadMeta?.nativeSettings);
  const threadNativePermissionMode = readNonEmptyString(threadNativeSettings?.permissionMode) ?? null;

  // 对齐 6072e9be6 features/composer/permissions.js：按实例读取 Claude/AGY 权限目录（60 秒缓存，授权变更不复用旧能力）。
  useEffect(() => {
    if (!authenticated || !sessionPermissionsEnabled || !activeInstanceId) return;
    if (activeBackend !== "claude" && activeBackend !== "antigravity") return;
    const cached = permissionCatalogsRef.current[activeInstanceId];
    if (cached && cached.scope === authScope && !cached.error && Date.now() - cached.loadedAt < PERMISSION_CATALOG_TTL_MS) return;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let cancelled = false;
    void composer
      .loadPermissions(activeInstanceId, controller?.signal)
      .then(result => {
        if (cancelled) return;
        const modes = readStringArray(result?.supportedModes) ?? [];
        const settings =
          result?.settings && typeof result.settings === "object" && !Array.isArray(result.settings) ? (result.settings as Record<string, unknown>) : null;
        // 按 v0.1.3 基线还原（UIP-0214 / options-state.js:27）：/api/settings/permissions 将实例默认权限返回在 settings.permissionMode（兼容旧 mock 的 defaultMode）。
        const defaultMode =
          readNonEmptyString(settings?.permissionMode) ?? readNonEmptyString(settings?.defaultMode) ?? readNonEmptyString(result?.defaultMode) ?? "";
        setPermissionCatalogs(prev => ({
          ...prev,
          [activeInstanceId]: { scope: authScope, modes, defaultMode, loadedAt: Date.now() },
        }));
      })
      .catch(error => {
        if (cancelled || (error instanceof Error && error.name === "AbortError")) return;
        const message = error instanceof Error ? error.message : "读取实例权限失败";
        setPermissionCatalogs(prev => ({
          ...prev,
          [activeInstanceId]: { scope: authScope, modes: [], defaultMode: "", loadedAt: Date.now(), error: message },
        }));
      });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [activeBackend, activeInstanceId, authScope, authenticated, composer, sessionPermissionsEnabled]);

  const activePermissionCatalog = useMemo(() => {
    const entry = activeInstanceId ? permissionCatalogs[activeInstanceId] : undefined;
    return entry && entry.scope === authScope ? entry : null;
  }, [activeInstanceId, authScope, permissionCatalogs]);

  // 切换授权域清理新建草稿临时选择与提示词优化默认模板缓存，切换会话清理原会话临时覆盖。
  useEffect(() => {
    setDraftPermissionChoice(null);
    setDraftFastEnabled(false);
    setPromptOptDefaultsState(null);
    promptOptDefaultsInflightRef.current = null;
  }, [authScope]);
  useEffect(() => {
    setThreadPermissionOverride(null);
    setThreadFastOverride(null);
  }, [selectedThreadId]);

  const activeDraftPermission =
    creating &&
    draftPermissionChoice?.scope === authScope &&
    draftPermissionChoice.backend === activeBackend &&
    draftPermissionChoice.instanceId === activeInstanceId
      ? draftPermissionChoice.mode
      : null;

  // 按 v0.1.3 基线还原（UIP-0107 / UIP-0214 / new-chat-settings.js:120-161, permissions.js:84-109）：
  // 新建 Codex 会话优先采用 /api/read/newSessionDefaults 与共享记忆（桌面“完全访问”85px、深色 rgb(227,179,94) / 浅色 rgb(157,105,10)，手机纯图标同源着色）；
  // 已有 Claude 会话未显式保存权限或值为 configured 时，优先回退读取 threadMeta.nativeSettings.permissionMode。
  const threadOverridePermissionMode = selectedThreadId && threadPermissionOverride?.threadId === selectedThreadId ? threadPermissionOverride.mode : null;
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
      const catalogModes = activePermissionCatalog?.modes.length ? activePermissionCatalog.modes : null;
      if (!creating && catalogModes) {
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
    const isPending =
      activeBackend === "claude" &&
      !creating &&
      Boolean(requestedMode) &&
      readNonEmptyString(changeRec?.requested) === requestedMode &&
      readNonEmptyString(changeRec?.state) === "pending" &&
      !sameClaudePermissionMode(nativePermission, desiredPermission);

    return {
      supportedPermissionModes: supportedModes,
      allowBypassPermission: allowBypass,
      permissionPendingMode: isPending ? requestedMode : null,
      permissionEffectiveMode: isPending ? nativePermission : null,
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

  const onPermissionModeChange = useCallback(
    (nextMode: string) => {
      if (!nextMode) return;
      if (creating) {
        setDraftPermissionChoice({ scope: authScope, backend: activeBackend, instanceId: activeInstanceId, mode: nextMode });
        // 用户要求多端共用新建权限记忆：写入共享设置 newChat[instanceId]，不修改原生全局配置（UIP-0107 / permissions.js:182）。
        onRememberNewChat?.({ permissionMode: nextMode });
        return;
      }
      if (!selectedThreadId || !activeInstanceId) return;
      if (permissionSavingRef.current.has(selectedThreadId)) return;
      const previousOverride = threadPermissionOverride;
      permissionSavingRef.current.add(selectedThreadId);
      setThreadPermissionOverride({ threadId: selectedThreadId, mode: nextMode });
      void composer
        .setThreadPermissionMode(selectedThreadId, activeInstanceId, nextMode)
        .then(result => {
          showNotice(
            result.appliesTo === "immediate"
              ? "会话权限已生效。"
              : result.permissionPending === true
                ? "权限选择已保存，等待原生可安全切换时生效；当前会话可继续使用。"
                : "已保存，仅本会话的后续新轮次使用所选权限。",
          );
        })
        .catch(error => {
          setThreadPermissionOverride(previousOverride);
          showNotice(error instanceof Error ? error.message : "保存会话权限失败", true);
        })
        .finally(() => {
          permissionSavingRef.current.delete(selectedThreadId);
        });
    },
    [activeBackend, activeInstanceId, authScope, composer, creating, onRememberNewChat, selectedThreadId, showNotice, threadPermissionOverride],
  );

  // N-06：新建会话切换项目时拉取当前项目 Git 分支
  useEffect(() => {
    if (!authenticated || !creating || !selectedProjectId) {
      setGitBranch(null);
      return;
    }
    let cancelled = false;
    void transport
      .request<Record<string, unknown>>("/api/workspace/context", { method: "POST", body: { projectId: selectedProjectId } })
      .then(res => {
        if (cancelled) return;
        const git = res?.git as Record<string, unknown> | undefined;
        const branch = readNonEmptyString(git?.branch) ?? readNonEmptyString(res?.branch) ?? null;
        setGitBranch(branch);
      })
      .catch(() => {
        if (!cancelled) setGitBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [authenticated, creating, selectedProjectId, transport]);

  // 用户要求修复 POST /api/read/skills 返回 400（UIP-0067 / UIP-0238 / UIP-0301）：
  // 仅在目标上下文满足后端契约且归属实例确认后请求 Skills 目录；Codex 无项目新建态复用同授权域已缓存全局 Skills。
  const threadMetaId = readNonEmptyString(threadMeta?.id) ?? "";
  const threadMetaInstanceId = readNonEmptyString(threadMeta?.instanceId) ?? "";
  const threadMetaViewKind = readNonEmptyString(threadMeta?.viewKind) ?? "";
  const threadMetaSideClosed = threadMeta?.sideThreadClosed === true;
  const threadMetaSideExpired = threadMeta?.sideThreadExpired === true;
  const threadMetaSideIdleReleased = threadMeta?.sideIdleReleased === true;
  const claudeSessionsCap = capabilities.claudeSessions === true;
  const antigravitySessionsCap = capabilities.antigravitySessions === true;

  useEffect(() => {
    const target = resolveWorkspaceSkillsLoadParams({
      authenticated,
      creating,
      selectedThreadId,
      selectedProjectId,
      activeBackend,
      activeInstanceId,
      capabilities: { claudeSessions: claudeSessionsCap, antigravitySessions: antigravitySessionsCap },
      threadMeta: threadMetaId
        ? {
            id: threadMetaId,
            instanceId: threadMetaInstanceId || undefined,
            viewKind: threadMetaViewKind || undefined,
            sideThreadClosed: threadMetaSideClosed,
            sideThreadExpired: threadMetaSideExpired,
            sideIdleReleased: threadMetaSideIdleReleased,
          }
        : null,
    });
    if (!target) {
      setLoadingSkills(false);
      const isCodexProjectlessCreate = authenticated && creating && !readNonEmptyString(selectedProjectId) && activeBackend === "codex";
      if (isCodexProjectlessCreate && codexGlobalSkillsRef.current.scope === authScope) {
        setSlashItems(codexGlobalSkillsRef.current.items);
      } else {
        setSlashItems([]);
      }
      return;
    }
    let cancelled = false;
    setLoadingSkills(true);
    void composer
      .loadSkills(target)
      .then(snap => {
        if (cancelled) return;
        const rawSkills = snap.skills ?? [];
        if (target.backend === "codex") {
          codexGlobalSkillsRef.current = { scope: authScope, items: mapSkillCatalogToSlashItems(extractCodexGlobalSkills(rawSkills), "codex") };
        }
        setSlashItems(mapSkillCatalogToSlashItems(rawSkills, target.backend));
      })
      .catch(() => {
        if (!cancelled) setSlashItems([]);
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
    threadMetaId,
    threadMetaInstanceId,
    threadMetaSideClosed,
    threadMetaSideExpired,
    threadMetaSideIdleReleased,
    threadMetaViewKind,
  ]);

  const effectiveFastPreference = creating
    ? draftFastEnabled
    : selectedThreadId && threadFastOverride?.threadId === selectedThreadId
      ? threadFastOverride.enabled
      : threadFastMode;

  const fastView = useMemo(
    () =>
      resolveComposerFastModeView({
        capabilities,
        backend: activeBackend,
        creating,
        selectedThreadId,
        selectedModelId,
        modelCatalog,
        preference: effectiveFastPreference,
        writing: fastLoading,
        connected,
        readOnly,
      }),
    [activeBackend, capabilities, connected, creating, effectiveFastPreference, fastLoading, modelCatalog, readOnly, selectedModelId, selectedThreadId],
  );

  // 按 v0.1.3 基线还原（UIP-0109 / session-send-controller.js:1090-1152）：遵循 evaluateFastModePolicy 门控，已有会话调用 /api/action/setFast 并校验确认字段。
  const onToggleFastMode = useCallback(
    (nextEnabled: boolean) => {
      if (!fastView.state || fastView.state.disabled || fastLoading) return;
      if (creating) {
        if (!fastView.supported && !fastView.canDisable) return;
        setDraftFastEnabled(nextEnabled);
        return;
      }
      if (!selectedThreadId || !selectedModelId) return;
      if (nextEnabled ? !fastView.supported : !fastView.supported && !fastView.canDisable) return;
      const previousOverride = threadFastOverride;
      setThreadFastOverride({ threadId: selectedThreadId, enabled: nextEnabled });
      setFastLoading(true);
      void composer
        .setFastMode(selectedThreadId, nextEnabled, {
          backend: activeBackend,
          instanceId: activeInstanceId,
          model: selectedModelId,
          enabled: nextEnabled,
        })
        .then(result => {
          if (result?.threadId !== selectedThreadId || result?.model !== selectedModelId || result?.supported !== true || result?.enabled !== nextEnabled) {
            throw new Error("Fast 设置尚未确认，请重新读取会话");
          }
        })
        .catch(err => {
          setThreadFastOverride(previousOverride);
          showNotice(err instanceof Error ? err.message : "Fast 设置保存失败", true);
        })
        .finally(() => setFastLoading(false));
    },
    [
      activeBackend,
      activeInstanceId,
      composer,
      creating,
      fastLoading,
      fastView.canDisable,
      fastView.state,
      fastView.supported,
      selectedModelId,
      selectedThreadId,
      showNotice,
      threadFastOverride,
    ],
  );

  const onTriggerPromptOptimization = useCallback(() => {
    const raw = draft.text.trim();
    if (!raw || optState.status === "loading") return;
    setOptState({ status: "loading", requestId: null, originalText: draft.text, optimizedText: null });
    void composer
      .optimizePrompt({ input: raw })
      .then(res => {
        if (res.status === "completed" && res.text) {
          setOptState({ status: "optimized", requestId: res.requestId || null, originalText: draft.text, optimizedText: res.text });
          updateDraft(prev => ({ ...prev, text: res.text! }));
        } else {
          setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
          if (res.message) showNotice(res.message, true);
        }
      })
      .catch(err => {
        setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
        showNotice(err instanceof Error ? err.message : "提示词优化失败", true);
      });
  }, [composer, draft.text, optState.status, showNotice, updateDraft]);

  const onCancelPromptOptimization = useCallback(() => {
    if (optState.requestId) void composer.cancelPromptOptimization(optState.requestId).catch(() => {});
    setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
  }, [composer, optState.requestId]);

  const onUndoPromptOptimization = useCallback(() => {
    if (optState.originalText !== null) updateDraft(prev => ({ ...prev, text: optState.originalText! }));
    setOptState({ status: "idle", requestId: null, originalText: null, optimizedText: null });
  }, [optState.originalText, updateDraft]);

  const activePromptOptDefaults = promptOptDefaultsState?.scope === authScope ? promptOptDefaultsState.defaults : null;
  const mergedPromptOptSettings = useMemo(
    () => mergePromptOptimizationConfig(activePromptOptDefaults, sharedPromptOptimization),
    [activePromptOptDefaults, sharedPromptOptimization],
  );
  const promptOptimizationDefaultSystemPrompt =
    activePromptOptDefaults?.prompts[mergedPromptOptSettings.style] ?? mergedPromptOptSettings.prompts[mergedPromptOptSettings.style] ?? "";

  // 按 v0.1.3 基线还原（UIP-0218 / baseline-src prompt-optimization.js:616-627）：
  // 打开设置弹窗时按需拉取 GET /api/settings/prompt-optimization 默认模板并确保共享设置已就绪，同授权域内单飞缓存。
  const ensurePromptOptimizationLoaded = useCallback(async () => {
    if (!authenticated || capabilities.promptOptimizationSettings !== true) return;
    const tasks: Array<Promise<unknown>> = [];
    if (!sharedSettingsReady && refreshSharedSettings) {
      tasks.push(refreshSharedSettings().catch(() => null));
    }
    if (!activePromptOptDefaults) {
      const existing = promptOptDefaultsInflightRef.current;
      if (existing && existing.scope === authScope) {
        tasks.push(existing.promise);
      } else {
        const reqScope = authScope;
        const promise = transport
          .request<Record<string, unknown>>("/api/settings/prompt-optimization", { method: "GET" })
          .then(res => {
            const parsed = parsePromptOptimizationDefaults(res);
            if (parsed) setPromptOptDefaultsState({ scope: reqScope, defaults: parsed });
          })
          .catch(() => {})
          .finally(() => {
            if (promptOptDefaultsInflightRef.current?.promise === promise) {
              promptOptDefaultsInflightRef.current = null;
            }
          });
        promptOptDefaultsInflightRef.current = { scope: reqScope, promise };
        tasks.push(promise);
      }
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }, [activePromptOptDefaults, authScope, authenticated, capabilities.promptOptimizationSettings, refreshSharedSettings, sharedSettingsReady, transport]);

  const loadPromptOptimizationModels = useCallback(
    async (instanceId: string, backend: "codex" | "claude"): Promise<PromptOptimizationModelCatalogResult> => {
      const snap = await composer.loadModels({ backend, instanceId, includeAvailable: true });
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
      showNotice("已保存提示词优化设置。");
    },
    [mergedPromptOptSettings, saveSharedSettings, showNotice],
  );

  const clearQueuedEditMeta = useCallback(() => {
    setEditingQueued(false);
    setQueueInsertBeforeIds([]);
  }, []);

  const resetNewChatDraftAux = useCallback(() => {
    setDraftPermissionChoice(null);
    setDraftFastEnabled(false);
  }, []);

  const handleWithdrawQueuedToDraft = useCallback(
    async (item: QueueDisplayItem) => {
      if (!selectedThreadId) return;
      const res = await approval.withdrawQueuedMessageToDraft(ownerKey, selectedThreadId, item.id);
      if (res.status !== "completed") {
        if (res.error) showNotice(res.error, true);
        return;
      }
      const hydrated = res.withdrawnDraft ? hydrateWithdrawnDraft(res.withdrawnDraft) : { text: item.prompt };
      updateDraft(prev => ({ ...prev, ...hydrated }));
      setEditingQueued(true);
      setQueueInsertBeforeIds(res.queueInsertBeforeIds ?? []);
    },
    [approval, ownerKey, selectedThreadId, showNotice, updateDraft],
  );

  // D-Quote：短正文选区路由为行内 .inline-quote 胶囊，长正文/文件/Diff 走顶部引用栏。
  // 用户要求（2026-12-09 / 2026-12-18 补充 Bug 2）：短引用经 ProseMirror 单事务原位插入光标处并回焦，
  // 杜绝退格删除后因草稿失步复活旧胶囊或整段错位，并补齐去重/上限校验与提示。
  const handleQuoteMessage = useCallback(
    (payload: MessageQuoteSelectionPayload) => {
      const card = createQuoteCardFromMessage(payload.message, payload.selectedText, selectedThreadId, payload);
      const liveSnapshot = composerEditorHandleRef?.current?.getSnapshot?.();
      const existingInlineQuotes = liveSnapshot ? liveSnapshot.inlineQuotes : draft.inlineQuotes;
      const routed = routeQuoteForComposer(card, {
        existingTopQuotes: draft.quotes,
        existingInlineQuotes,
        currentProjectId: creating ? selectedProjectId : null,
        currentThreadId: selectedThreadId,
      });
      if (!routed.ok) {
        if (routed.error) showNotice(routed.error, !routed.duplicate);
        return;
      }
      if (routed.placement === "inline" && routed.inlineQuote) {
        const inlineQuote = routed.inlineQuote;
        const editorHandle = composerEditorHandleRef?.current;
        if (editorHandle?.insertInlineQuote) {
          editorHandle.insertInlineQuote(inlineQuote);
          return;
        }
        updateDraft(prev => ({ ...prev, inlineQuotes: [...prev.inlineQuotes, inlineQuote] }));
      } else {
        const topQuote = routed.topQuote ?? card;
        updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, topQuote] }));
        composerEditorHandleRef?.current?.focus?.();
      }
    },
    [composerEditorHandleRef, creating, draft.inlineQuotes, draft.quotes, selectedProjectId, selectedThreadId, showNotice, updateDraft],
  );

  const handleQuoteReaderCode = useCallback(
    (quote: ReaderCodeQuotePayload) => {
      const card: TopQuoteCard = {
        id: `q-file-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "file",
        text: quote.text,
        sourcePath: quote.filePath,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
        lineStart: quote.startLine,
        lineEnd: quote.endLine,
        lineRange: quote.lineRangeLabel,
      };
      updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, card] }));
    },
    [creating, selectedProjectId, selectedThreadId, updateDraft],
  );

  const handleQuoteReaderDiff = useCallback(
    (quote: DiffSelectionQuotePayload | null) => {
      if (!quote?.text) return;
      const card: TopQuoteCard = {
        id: `q-diff-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "diff",
        text: quote.text,
        sourcePath: quote.filePath,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
        lineStart: quote.startLine ?? undefined,
        lineEnd: quote.endLine ?? undefined,
        lineRange: quote.lineRangeLabel || undefined,
      };
      updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, card] }));
    },
    [creating, selectedProjectId, selectedThreadId, updateDraft],
  );

  const handleQuoteReaderFileTarget = useCallback(
    (target: ReaderFileContextTarget) => {
      const baseName = target.path.split(/[\\/]/).filter(Boolean).at(-1) || target.path;
      const card: TopQuoteCard = {
        id: `q-path-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "workspaceFile",
        text: target.path,
        title: baseName,
        sourcePath: target.path,
        sourceThreadId: selectedThreadId ?? undefined,
        sourceProjectId: creating ? (selectedProjectId ?? undefined) : undefined,
      };
      updateDraft(prev => ({ ...prev, quotes: [...prev.quotes, card] }));
    },
    [creating, selectedProjectId, selectedThreadId, updateDraft],
  );

  const fastMode: PromptComposerFastModeState | null = fastView.state;

  // 按 v0.1.3 基线还原（UIP-0218）：向提示词优化设置弹窗透传已保存共享配置、默认系统提示词与跨实例模型加载能力（桌面开启、手机/Android 透传禁用标记）。
  const promptOptimization = useMemo<PromptOptimizationStateWithConfig | null>(() => {
    if (capabilities.promptOptimization !== true) return null;
    return {
      status: optState.status === "optimized" ? "applied" : optState.status,
      originalDraftText: optState.originalText ?? undefined,
      optimizedText: optState.optimizedText ?? undefined,
      canUndo: optState.status === "optimized" && optState.originalText !== null,
      settings: mergedPromptOptSettings,
      defaultPrompts: activePromptOptDefaults?.prompts,
      settingsSupported: capabilities.promptOptimizationSettings === true,
      readOnly,
      isAndroidContainer,
      onEnsureLoaded: ensurePromptOptimizationLoaded,
      loadModelsForInstance: loadPromptOptimizationModels,
    };
  }, [
    activePromptOptDefaults?.prompts,
    capabilities.promptOptimization,
    capabilities.promptOptimizationSettings,
    ensurePromptOptimizationLoaded,
    isAndroidContainer,
    loadPromptOptimizationModels,
    mergedPromptOptSettings,
    optState.optimizedText,
    optState.originalText,
    optState.status,
    readOnly,
  ]);

  return {
    gitBranch,
    slashItems,
    loadingSkills,
    fastMode,
    onToggleFastMode,
    promptOptimization,
    promptOptimizationDefaultSystemPrompt,
    onTriggerPromptOptimization,
    onCancelPromptOptimization,
    onUndoPromptOptimization,
    onSavePromptOptimizationSettings,
    composerMetrics,
    quotaSummary,
    onQuotaRefresh: loadQuota,
    editingQueued,
    queueInsertBeforeIds,
    clearQueuedEditMeta,
    resetNewChatDraftAux,
    handleWithdrawQueuedToDraft,
    handleQuoteMessage,
    handleQuoteReaderCode,
    handleQuoteReaderDiff,
    handleQuoteReaderFileTarget,
    permissionMode,
    supportedPermissionModes: permissionDerived.supportedPermissionModes,
    allowBypassPermission: permissionDerived.allowBypassPermission,
    permissionPendingMode: permissionDerived.permissionPendingMode,
    permissionEffectiveMode: permissionDerived.permissionEffectiveMode,
    onPermissionModeChange,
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

export interface UseExternalOwnershipActionsOptions {
  readonly creating: boolean;
  readonly threadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null;
  readonly externalWriter: boolean;
  readonly sessionSnapshot: Readonly<Record<string, unknown>> | null;
  readonly authScope: string;
  readonly connected: boolean;
  readonly readOnly: boolean;
  readonly reloadThread: (threadId: string) => Promise<unknown>;
  readonly getLatestThread: (threadId: string) => Readonly<Record<string, unknown>> | null;
  readonly transport: RuntimeTransport;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onReleasedFocus: () => void;
}

/**
 * 外部占用横幅右侧操作按钮控制钩子（对齐 baseline session-send-controller.js:1221-1339）：
 * - Codex / Antigravity 不返回 externalHolders，右侧仅展示「重试」；
 * - Claude 携带 externalHolders 且非只读、服务端支持 releaseExternalHolders 时，右侧展示「重试」+「关闭其他占用」；
 * - 核对期间与释放期间锁定会话/授权域身份，防止切换会话后误把旧结果回写或误报提示。
 */
export function useExternalOwnershipActions(options: UseExternalOwnershipActionsOptions) {
  const {
    creating,
    threadId,
    thread,
    externalWriter,
    sessionSnapshot,
    authScope,
    connected,
    readOnly,
    reloadThread,
    getLatestThread,
    transport,
    showNotice,
    onReleasedFocus,
  } = options;
  const [op, setOp] = useState<{ readonly action: "retry" | "release"; readonly id: string } | null>(null);
  const opRef = useRef<{ readonly action: "retry" | "release"; readonly id: string } | null>(null);
  const targetRef = useRef({ creating, threadId, authScope, readOnly });
  targetRef.current = { creating, threadId, authScope, readOnly };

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
  }, [authScope, creating, threadId]);

  const handleRetry = useCallback(() => {
    const startId = threadId;
    const startScope = authScope;
    if (creating || !startId || !connected || opRef.current) return;
    const nextOp = { action: "retry" as const, id: startId };
    opRef.current = nextOp;
    setOp(nextOp);
    const sameTarget = () => !targetRef.current.creating && targetRef.current.threadId === startId && targetRef.current.authScope === startScope;
    void reloadThread(startId)
      .then(() => {
        if (sameTarget() && !isThreadOwnedElsewhere(getLatestThread(startId)) && !targetRef.current.readOnly) {
          onReleasedFocus();
        }
      })
      .catch(error => {
        if (sameTarget()) showNotice(`检查会话占用失败：${error instanceof Error ? error.message : "未知错误"}`, true);
      })
      .finally(() => {
        if (opRef.current === nextOp) {
          opRef.current = null;
          setOp(null);
        }
      });
  }, [authScope, connected, creating, getLatestThread, onReleasedFocus, reloadThread, showNotice, threadId]);

  const handleRelease = useCallback(() => {
    const startId = threadId;
    const startScope = authScope;
    if (creating || !startId || !connected || opRef.current) return;
    const currentLatest = getLatestThread(startId) ?? effectiveThread;
    if (!isThreadReleasableElsewhere(currentLatest, sessionSnapshot)) return;
    const nextOp = { action: "release" as const, id: startId };
    opRef.current = nextOp;
    setOp(nextOp);
    const sameTarget = () => !targetRef.current.creating && targetRef.current.threadId === startId && targetRef.current.authScope === startScope;
    void (async () => {
      try {
        const envelope = await transport.request<ReceiptEnvelope<{ readonly message?: string }>>("/api/action/releaseExternalHolders", {
          method: "POST",
          body: { threadId: startId },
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
          await reloadThread(startId);
        } catch (reloadError) {
          if (sameTarget()) {
            showNotice(`已关闭其他占用，但重新读取会话失败：${reloadError instanceof Error ? reloadError.message : "未知错误"}，请点“重试”核对。`, true);
          }
          return;
        }
        if (sameTarget()) {
          if (isThreadOwnedElsewhere(getLatestThread(startId))) {
            showNotice("已结束其他进程，但这个会话仍被占用，请点“重试”再核对。", true);
          } else {
            showNotice("已关闭其他占用，可以继续使用这个会话。");
            onReleasedFocus();
          }
        }
      } catch (error) {
        if (sameTarget()) {
          showNotice(`关闭其他占用失败：${error instanceof Error ? error.message : "未知错误"}`, true);
          void reloadThread(startId).catch(() => {});
        }
      } finally {
        if (opRef.current === nextOp) {
          opRef.current = null;
          setOp(null);
        }
      }
    })();
  }, [authScope, connected, creating, effectiveThread, getLatestThread, onReleasedFocus, reloadThread, sessionSnapshot, showNotice, threadId, transport]);

  return {
    description,
    canRelease,
    releaseConfirmDescription,
    retrying: op?.action === "retry",
    releasing: op?.action === "release",
    onRetry: handleRetry,
    onRelease: handleRelease,
  };
}
