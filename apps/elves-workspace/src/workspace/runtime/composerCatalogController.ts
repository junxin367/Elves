// Elves 输入区目录、定时消息、目标模式、提示词优化与 Claude/AGY 额度控制器（纯 TypeScript，零 React UI 依赖）：
// 从 composerController.ts 拆出独立职责，保证单文件规模紧凑并保持完整向后兼容导出。

import {
  awaitCatalogReplacement,
  createCatalogBackoff,
  createSingleFlightTracker,
  createTimestampedMemoryCache,
  filterModelUltraReasoningEfforts,
} from "../../protocol/composer/catalog-resource";
import {
  clearModelCatalogEntries,
  ensureModelCatalogEntry,
  markModelCatalogEntriesStale,
  modelCatalogCacheVersion,
  modelsScope,
  removeModelCatalogEntry,
  setModelDefaults,
  setModelLoadError,
  setModels,
  setModelsLoadedAt,
  setModelsNeedsRevalidate,
  setModelsPromise,
  setModelsRetryAt,
} from "../../protocol/composer/options-state";
import {
  catalogCacheMs,
  catalogFallbackMs,
  catalogRefreshAheadMs,
  catalogRetryMs,
  catalogWithinMaxAge,
  setSkillCatalogRevision,
  skillCatalogRevision,
  skillCatalogs as protocolSkillCatalogs,
  skillCwdKey,
  skillScopeAliases as protocolSkillScopeAliases,
  validCachedSkill,
} from "../../protocol/composer/skill-catalog";
import { awaitWithAbort } from "../../protocol/core/util";
import {
  hasPersistentModelCatalogReader,
  peekCachedModelCatalog,
  readCachedInstanceModels,
  readCachedModelCatalog,
  rememberCachedModelCatalog,
} from "../../protocol/session/thread-cache";
import { MAIN_RECEIPT_OWNER_KEY } from "../../stores/receiptStore";
import type { ComposerModelCapability, ConversationBackend } from "../conversation/conversationModel";
import { resolveComposerReasoningEffortOptions } from "../conversation/conversationModel";
import { computeAntigravityForkCapabilityPatch } from "../workspaceViewProjectors";
import type { BaseRuntimeControllerOptions, ReceiptEnvelope, ResolvedRuntimeDeps } from "./authController";
import {
  classifyOperationErrorState,
  compactFields,
  createIdempotencyKey,
  normalizeReceiptEnvelopeState,
  resolveRuntimeStores,
  toApiError,
} from "./authController";

export interface ModelCatalogSnapshot {
  readonly instanceId: string;
  readonly backend: ConversationBackend;
  readonly models: readonly ComposerModelCapability[];
  readonly defaultModel: string;
  readonly defaultReasoningEffort: string;
  readonly ultraReasoningEnabled: boolean;
  readonly fastModeAvailability?: unknown;
  readonly fastModelAliases?: Readonly<Record<string, string>> | null;
  readonly fastModeOwner?: string;
  readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
  readonly loadedAt: number;
  readonly needsRevalidate?: boolean;
}

export interface ModelCatalogCacheAdapter {
  readonly peek?: (contextKey: string) => unknown | null;
  readonly read?: (contextKey: string) => Promise<unknown | null>;
  readonly remember?: (contextKey: string, snapshot: Record<string, unknown>) => void;
}

export interface ModelCatalogHydratedEvent {
  readonly instanceId: string;
  readonly backend: ConversationBackend;
  readonly snapshot: ModelCatalogSnapshot;
  readonly source: "memory" | "disk" | "network";
}

export interface SyncBackendModelsResult {
  readonly snapshot: ModelCatalogSnapshot | null;
  readonly promise: Promise<ModelCatalogSnapshot> | null;
  readonly hydratedFromMemory: boolean;
}

export interface AntigravityCommandCapabilityContext {
  readonly creating?: boolean;
  readonly instanceId?: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly cwd?: string;
  readonly thread?: {
    readonly id?: string;
    readonly ephemeral?: boolean;
    readonly cwd?: string;
    readonly nativeCapabilities?: Readonly<Record<string, unknown>> | null;
    readonly capabilities?: Readonly<Record<string, unknown>> | null;
  } | null;
  readonly skillRecord?: {
    readonly nativeCapabilities?: Readonly<Record<string, unknown>> | null;
  } | null;
}

export { modelCatalogCacheVersion };

export interface SkillCatalogEntry {
  readonly name: string;
  readonly path: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly argumentHint?: string;
  readonly backend?: string;
  readonly scope?: string;
  readonly command?: string;
  readonly [key: string]: unknown;
}

export interface SkillCatalogSnapshot {
  readonly scopeKey: string;
  readonly skills: readonly SkillCatalogEntry[];
  readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
  readonly loadedAt: number;
  readonly cwd?: string;
  readonly epoch?: string;
  readonly forkProbed?: boolean;
  readonly forkHistoryProbed?: boolean;
}

export interface CachedSkillCatalogRecord {
  readonly data: readonly SkillCatalogEntry[];
  readonly loadedAt: number;
  readonly epoch?: string;
  readonly backend?: ConversationBackend;
  readonly cwd?: string;
  readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
  readonly forkProbed?: boolean;
  readonly forkHistoryProbed?: boolean;
}

export interface SkillCatalogStore {
  readonly get: (
    owner: string,
    key: string,
  ) => Promise<CachedSkillCatalogRecord | { readonly epoch?: string; readonly retryAt?: number; readonly failedAt?: number } | null>;
  readonly set: (
    owner: string,
    key: string,
    value: CachedSkillCatalogRecord | { readonly epoch: string } | { readonly retryAt: number; readonly failedAt: number },
  ) => Promise<void>;
  readonly delete?: (owner: string, key: string) => Promise<void>;
}

export interface SkillCatalogUpdateEvent {
  readonly scopeKey: string;
  readonly snapshot: SkillCatalogSnapshot;
  readonly paneScope: boolean;
}

export interface FileMentionCandidate {
  readonly path: string;
  readonly name: string;
  readonly isDir: boolean;
  readonly changed?: boolean;
  readonly changeStatus?: string;
}

export interface ScheduledMessageItem {
  readonly id: string;
  readonly threadId: string;
  readonly sendAtMs: number;
  readonly updatedAtMs?: number;
  readonly prompt?: string;
  readonly [key: string]: unknown;
}

export interface PromptOptimizationOutcome {
  readonly status: "completed" | "cancelled" | "model_required" | "failed";
  readonly requestId: string;
  readonly text?: string;
  readonly totalTokens?: number;
  readonly message?: string;
}

export interface QuotaUsageSnapshot {
  readonly backend: "claude" | "antigravity";
  readonly instanceId: string;
  readonly accountScope: string | null;
  readonly usage: Readonly<Record<string, unknown>> | null;
  readonly profile: Readonly<Record<string, unknown>> | null;
  readonly refreshing: boolean;
  readonly retryAfterMs: number | null;
  readonly checkedAt: number;
  readonly historical?: boolean;
  readonly failure?: { readonly kind?: string; readonly message: string } | null;
}

export interface PermissionUpdateResult {
  readonly threadId?: string;
  readonly instanceId?: string;
  readonly permissionMode?: string;
  readonly permissionRevision?: number;
  readonly appliesTo?: string;
  readonly permissionPending?: boolean;
  readonly pendingReason?: string;
  readonly nativeSettings?: Readonly<Record<string, unknown>>;
  readonly message?: string;
}

export interface LoadModelsParams {
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly forceReload?: boolean;
  readonly includeAvailable?: boolean;
  readonly allowStaleCache?: boolean;
  readonly background?: boolean;
  readonly syncFromComposer?: boolean;
  readonly signal?: AbortSignal;
}

export interface LoadSkillsParams {
  readonly backend: ConversationBackend;
  readonly instanceId?: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly cwd?: string;
  readonly forceReload?: boolean;
  readonly background?: boolean;
  readonly paneScope?: boolean;
  readonly interactive?: boolean;
  readonly signal?: AbortSignal;
}

export interface LoadQuotaParams {
  readonly backend: "claude" | "antigravity";
  readonly instanceId: string;
  readonly threadId?: string;
  readonly includeLocal?: boolean;
  readonly manualRefresh?: boolean;
  readonly verifyAccount?: boolean;
  readonly signal?: AbortSignal;
}

export interface ComposerCatalogControllerOptions extends BaseRuntimeControllerOptions {
  readonly modelCacheTtlMs?: number;
  readonly skillCacheTtlMs?: number;
  readonly pollDelayMs?: number;
  readonly now?: () => number;
  readonly skillStore?: SkillCatalogStore;
  readonly modelCatalogCache?: ModelCatalogCacheAdapter;
  readonly isOnline?: () => boolean;
  readonly isInstanceEnabled?: (instanceId: string) => boolean;
  readonly promotePriority?: (request: unknown, priority: string) => void;
  readonly resolveProjectCwd?: (projectId: string) => string | undefined;
  readonly resolveThreadCwd?: (threadId: string) => string | undefined;
}

export interface WorkspaceSkillsLoadTarget {
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId?: string;
  readonly projectId?: string;
}

export interface WorkspaceSkillsLoadContext {
  readonly authenticated: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly activeBackend: ConversationBackend;
  readonly activeInstanceId: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly threadMeta?: Readonly<Record<string, unknown>> | null;
  readonly enabledClaudeInstanceCount?: number;
  readonly threadMissing?: boolean;
  readonly threadMissingChecking?: boolean;
}

const CODEX_GLOBAL_SKILL_SCOPES = new Set(["user", "system", "admin"]);

function normalizeOptionalToken(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 用户要求修复 POST /api/read/skills 返回 HTTP 400（UIP-0067 / UIP-0238 / UIP-0301）：
 * 对齐 v0.1.3 基线 skill-context.js 权威目标解析与后端契约（codex/reads.rs 要求 Codex 必须携带非空 threadId 或 projectId）：
 * 1. 未鉴权、或非新建态尚未写入 selectedThreadId 的切会话过渡帧（!creating && !threadId）返回 null，避免向后端发无目标请求；
 * 2. 只读子代理与已关闭/已过期/已空闲释放侧边会话不发起 Skills 读取；
 * 3. Claude / Antigravity 已有会话须待 threadMeta.id 与 selectedThreadId 匹配确认归属实例后再查，防止多实例猜测触发 409；
 * 4. 新建无项目态下 Codex 不发起缺少 projectId 的请求（由上层复用同授权域已缓存全局 Skills），Claude / Antigravity 仅在对应能力开启且具备 instanceId 时请求。
 */
export function resolveWorkspaceSkillsLoadParams(input: WorkspaceSkillsLoadContext): WorkspaceSkillsLoadTarget | null {
  if (!input.authenticated) return null;
  const instanceId = normalizeOptionalToken(input.activeInstanceId);
  const projectId = normalizeOptionalToken(input.selectedProjectId);
  const threadId = normalizeOptionalToken(input.selectedThreadId);

  if (input.creating) {
    if (!instanceId) return null;
    if (projectId) return { backend: input.activeBackend, instanceId, projectId };
    if (input.activeBackend === "claude") {
      return input.capabilities.claudeSessions === true ? { backend: "claude", instanceId } : null;
    }
    if (input.activeBackend === "antigravity") {
      return input.capabilities.antigravitySessions === true ? { backend: "antigravity", instanceId } : null;
    }
    return null;
  }

  if (!threadId) return null;
  // 按 6072e9be6 恢复（LP-0027）：旧位置 assets/harness/features/composer/skill-context.js & 19-scroll-install-focus-catalog.case.mjs:4959-4974；
  // 已找不到或正在核查缺失的会话不发起后台 Skill 预热请求。
  if (input.threadMissing === true || input.threadMissingChecking === true) return null;
  const metaMatches = input.threadMeta?.id === threadId;
  // 按 6072e9be6 恢复（LP-0162）：旧位置 assets/harness/features/conversation/session-model.js:424；
  // 持久侧边（ephemeral === false）收到 remote/sideIdleReleased 保持可写，不得被 sideIdleReleased/sideThreadExpired 阻断 Skills 加载。
  const isEphemeralSide = input.threadMeta?.ephemeral !== false;
  if (
    metaMatches &&
    (input.threadMeta?.viewKind === "subagent" ||
      input.threadMeta?.sideThreadClosed === true ||
      (isEphemeralSide && (input.threadMeta?.sideThreadExpired === true || input.threadMeta?.sideIdleReleased === true)))
  ) {
    return null;
  }

  if (input.activeBackend === "claude" || input.activeBackend === "antigravity") {
    if (!metaMatches) return null;
    const metaInstanceId = normalizeOptionalToken(input.threadMeta?.instanceId);
    // 按 6072e9be6 恢复（LP-0219）：旧位置 scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:4976；
    // 多实例 Claude 未知会话归属时不猜测默认实例，避免跨实例错查或触发 409。
    if (!metaInstanceId && input.activeBackend === "claude" && (input.enabledClaudeInstanceCount ?? 0) > 1) {
      return null;
    }
    const confirmedInstanceId = metaInstanceId || instanceId;
    if (!confirmedInstanceId) return null;
    return { backend: input.activeBackend, instanceId: confirmedInstanceId, threadId };
  }

  if (!instanceId) return null;
  // 按 6072e9be6 恢复（LP-0027）：Codex 已有会话须等 /api/read/thread 确认归属元数据（metaMatches）后再预热 Skills，防止冷启动缺失/410 会话抢先发 /api/read/skills。
  if (!metaMatches) return null;
  return { backend: "codex", instanceId, threadId };
}

/**
 * 用户要求修复 POST /api/read/skills 返回 HTTP 400（UIP-0067 / UIP-0238 / UIP-0301）：
 * 对齐后端契约（codex/reads.rs 经 workspace_context 要求 Codex 必传非空 threadId 或 projectId）与 v0.1.3 基线 skill-context.js：
 * - Codex 既无有效 threadId 又无有效 projectId 时返回 null，绝不发起必返 400 的网络请求；
 * - Claude / Antigravity 已有会话走 threadId，新建态须具备非空 instanceId（允许无 projectId 查询实例全局 Skills）。
 */
export function resolveSkillsRequestBody(
  params: Pick<LoadSkillsParams, "backend" | "instanceId" | "threadId" | "projectId" | "forceReload">,
): Record<string, unknown> | null {
  const { backend, forceReload = false } = params;
  const instanceId = normalizeOptionalToken(params.instanceId);
  const threadId = normalizeOptionalToken(params.threadId);
  const projectId = normalizeOptionalToken(params.projectId);

  if (backend === "codex") {
    if (threadId) return { backend, forceReload, ...compactFields({ instanceId, threadId }) };
    if (projectId) return { backend, forceReload, ...compactFields({ instanceId, projectId }) };
    return null;
  }

  if (threadId) return { backend, forceReload, ...compactFields({ instanceId, threadId }) };
  if (!instanceId) return null;
  return { backend, forceReload, ...compactFields({ instanceId, projectId }) };
}

export function extractCodexGlobalSkills(skills: readonly SkillCatalogEntry[]): readonly SkillCatalogEntry[] {
  return skills
    .filter(skill => typeof skill?.name === "string" && typeof skill?.scope === "string" && CODEX_GLOBAL_SKILL_SCOPES.has(skill.scope))
    .slice()
    .sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * 按 6072e9be6 恢复（LP-0210 / LP-0219）：旧位置 assets/harness/features/composer/skill-catalog.js:155-171。
 * 用户要求 Skill 目录优先复用缓存并静默更新：三端统一按工作目录（Windows 盘符与斜杠归一化，Claude/Antigravity 附加 backend 与 instanceId）计算缓存键，
 * 使同实例同项目的历史会话、新建会话和侧边面板共享内存与持久化目录，同时严守跨实例与跨项目隔离。（LP-0219 按 6072e9be6 恢复）
 */
export function resolveSkillCatalogCacheKey(params: {
  readonly backend: ConversationBackend;
  readonly instanceId?: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly cwd?: string;
}): string {
  const backend = params.backend;
  const instanceId = normalizeOptionalToken(params.instanceId);
  const threadId = normalizeOptionalToken(params.threadId);
  const projectId = normalizeOptionalToken(params.projectId);
  const normalizedCwdKey = skillCwdKey(normalizeOptionalToken(params.cwd));
  if (backend === "claude" || backend === "antigravity") {
    if (instanceId && normalizedCwdKey) {
      return JSON.stringify([backend, instanceId, normalizedCwdKey]);
    }
    if (!threadId && !projectId) {
      return `context:${backend}:${instanceId}:projectless`;
    }
    return `context:${backend}:${instanceId}:${threadId ? `thread:${threadId}` : `project:${projectId}`}`;
  }
  if (normalizedCwdKey) return normalizedCwdKey;
  if (!threadId && !projectId) {
    return `context:codex:${instanceId || "local"}:projectless`;
  }
  return `context:codex:${instanceId || "local"}:${threadId ? `thread:${threadId}` : `project:${projectId}`}`;
}

/**
 * 按 6072e9be6 恢复（LP-0219）：旧位置 scripts/harness-ui-state/19-scroll-install-focus-catalog.case.mjs:4672；
 * 旧 `context:` 键落盘记录仅在记录目录与当前目标目录归一化后一致（或任一方缺失目录）时允许复用。
 */
export function isCachedSkillRecordValidForCwd(record: { readonly cwd?: string } | null | undefined, expectedCwd?: string): boolean {
  if (!record) return false;
  const recordKey = skillCwdKey(normalizeOptionalToken(record.cwd));
  const targetKey = skillCwdKey(normalizeOptionalToken(expectedCwd));
  if (recordKey && targetKey) return recordKey === targetKey;
  return true;
}

/**
 * 用户确认方案 A（2026-12-01）：Antigravity 原生 /goal 能力须由 ACP available_commands_update 动态探测确认，
 * 严格按当前会话/项目工作区隔离（thread.nativeCapabilities -> 当前工作区 skillCatalogs 记录 -> 当前会话 capabilities），
 * 不读取同实例跨项目共享的 modelDefaults.nativeCapabilities，避免项目 A 的探测结果污染项目 B。
 * 临时侧边禁用原生目标模式，严禁经工作区 skillCatalogs 绕过隔离误判为支持 /goal。（LP-0213 按 6072e9be6 恢复）
 * 按 6072e9be6 恢复（LP-0213）：旧位置 assets/harness/features/session/action-capabilities.js:24-39
 */
export function resolveAntigravityCommandSupported(name: string, context: AntigravityCommandCapabilityContext): boolean {
  const creating = context.creating === true;
  const threadId = normalizeOptionalToken(context.threadId);
  const thread = context.thread ?? null;
  const threadMatches = !creating && Boolean(threadId) && thread?.id === threadId;
  if (name === "goal" && threadMatches && thread?.ephemeral === true) return false;
  if (threadMatches && typeof thread?.nativeCapabilities?.[name] === "boolean") {
    return thread.nativeCapabilities[name] as boolean;
  }
  if (typeof context.skillRecord?.nativeCapabilities?.[name] === "boolean") {
    return context.skillRecord.nativeCapabilities[name] as boolean;
  }
  return threadMatches && thread?.capabilities?.[name === "goal" ? "goalComposer" : name] === true;
}

function normalizeMentionRow(raw: unknown): FileMentionCandidate | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const path = typeof o.path === "string" ? o.path.trim() : "";
  if (!path) return null;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : (path.split(/[\\/]/).filter(Boolean).pop() ?? path);
  const changeStatus = typeof o.changeStatus === "string" ? o.changeStatus.trim() : "";
  const changed = o.changed === true || Boolean(changeStatus);
  return {
    path,
    name,
    isDir: o.isDir === true || o.kind === "directory" || o.kind === "dir",
    ...(changed ? { changed: true } : {}),
    ...(changeStatus ? { changeStatus } : {}),
  };
}

function waitPollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return awaitWithAbort(
    new Promise<void>(resolve => {
      setTimeout(resolve, ms);
    }),
    signal,
  );
}

interface InFlightModelRequest {
  readonly promise: Promise<ModelCatalogSnapshot>;
  readonly controller: AbortController;
  readonly force: boolean;
  readonly includeAvailable: boolean;
  readonly threadId: string;
  readonly background: boolean;
  replacedBy: InFlightModelRequest | null;
}

class ComposerCatalogControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly opts: ComposerCatalogControllerOptions;
  private readonly modelCache = new Map<string, ModelCatalogSnapshot>();
  private readonly inFlightModels = new Map<string, InFlightModelRequest>();
  private readonly modelLoadErrors = new Map<string, string>();
  private readonly modelRetryAt = new Map<string, number>();
  private readonly dirtyModels = new Set<string>();
  private readonly modelListeners = new Set<(instanceId: string | null, hard: boolean) => void>();
  private readonly modelHydratedListeners = new Set<(event: ModelCatalogHydratedEvent) => void>();
  private readonly skillCacheStore = new Map<string, CachedSkillCatalogRecord>();
  private readonly skillMemoryCache: ReturnType<typeof createTimestampedMemoryCache>;
  private readonly skillBackoff: ReturnType<typeof createCatalogBackoff>;
  private readonly skillFlight: ReturnType<typeof createSingleFlightTracker>;
  private readonly skillScopeAliases = new Map<string, string>();
  private readonly skillListeners = new Set<(event: SkillCatalogUpdateEvent) => void>();
  private globalSkillEpoch = "";
  private codexGlobalSkills: readonly SkillCatalogEntry[] = [];
  private readonly quotaCache = new Map<string, QuotaUsageSnapshot>();
  private disposed = false;

  constructor(options: ComposerCatalogControllerOptions) {
    this.opts = options;
    this.deps = resolveRuntimeStores(options);
    // 按 6072e9be6 恢复（LP-0210 / LP-0219 / LP-0220 / LP-0221）：旧位置 assets/harness/features/composer/skills.js:78-92
    this.skillMemoryCache = createTimestampedMemoryCache({ store: this.skillCacheStore, maxEntries: 64 });
    this.skillBackoff = createCatalogBackoff({ baseMs: catalogRetryMs, maxMs: 30 * 60 * 1000 });
    this.skillFlight = createSingleFlightTracker({
      promotePriority: (req: { resourcePriority?: string }, priority: string) => {
        req.resourcePriority = priority;
        this.opts.promotePriority?.(req, priority);
      },
    });
  }

  private now(): number {
    return (this.opts.now ?? this.deps.now)();
  }

  private authOwnerKey(): string {
    // 优先使用授权域 scope（JSON.stringify([deviceId, createdAtMs])）对齐 elves-read-cache-v1 的 owner 校验，缺省回退 authEpoch。（fix4 G1-C）
    const transportLike = this.deps.transport as { readonly getAuthScope?: () => string; readonly getScope?: () => string };
    const scope = transportLike.getAuthScope?.() || transportLike.getScope?.();
    if (typeof scope === "string" && scope.trim()) return scope.trim();
    const epoch = this.deps.transport.getAuthEpoch?.();
    return epoch !== undefined && epoch !== null ? String(epoch) : "default";
  }

  private isOnlineNow(): boolean {
    if (typeof this.opts.isOnline === "function") return this.opts.isOnline();
    if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
    return true;
  }

  private isInstanceEnabledNow(instanceId: string): boolean {
    if (!instanceId) return true;
    if (typeof this.opts.isInstanceEnabled === "function") return this.opts.isInstanceEnabled(instanceId);
    return true;
  }

  subscribeSkillCatalog = (listener: (event: SkillCatalogUpdateEvent) => void): (() => void) => {
    this.skillListeners.add(listener);
    return () => {
      this.skillListeners.delete(listener);
    };
  };

  private syncProtocolSkillCatalog(
    cacheKey: string,
    record: CachedSkillCatalogRecord,
    ctx: { readonly backend: ConversationBackend; readonly instanceId: string; readonly fallbackInstanceId?: string; readonly threadId?: string },
  ): void {
    // 按 6072e9be6 恢复（LP-0639）：将已加载或磁盘水合的实例 Skill 目录镜像写入共享 protocolSkillCatalogs 并推进版本号，
    // 确保 Claude / Antigravity / Codex 用户气泡正文渲染行内 Skill 标签实时感知目录且按后端严格隔离不串味。
    protocolSkillCatalogs.set(cacheKey, {
      backend: ctx.backend,
      data: [...record.data],
      loadedAt: record.loadedAt,
      cwd: record.cwd,
      epoch: record.epoch,
      nativeCapabilities: record.nativeCapabilities,
    });
    if (ctx.threadId) {
      const registerAlias = (instId: string) => {
        const alias = ctx.backend === "claude" || ctx.backend === "antigravity" ? `${ctx.backend}:${instId}:thread:${ctx.threadId}` : `thread:${ctx.threadId}`;
        protocolSkillScopeAliases.set(alias, cacheKey);
      };
      registerAlias(ctx.instanceId);
      if (ctx.fallbackInstanceId && ctx.fallbackInstanceId !== ctx.instanceId) {
        registerAlias(ctx.fallbackInstanceId);
      }
    }
    setSkillCatalogRevision((Number(skillCatalogRevision) || 0) + 1);
  }

  private notifySkillListeners(scopeKey: string, snapshot: SkillCatalogSnapshot, paneScope: boolean): void {
    for (const listener of this.skillListeners) {
      listener({ scopeKey, snapshot, paneScope });
    }
  }

  peekCachedSkillCatalog = (scopeKey: string): SkillCatalogSnapshot | null => {
    const resolvedKey = this.skillScopeAliases.get(scopeKey) ?? scopeKey;
    const rec = this.skillMemoryCache.peek(resolvedKey) as CachedSkillCatalogRecord | null;
    if (!rec) return null;
    return {
      scopeKey: resolvedKey,
      skills: rec.data,
      nativeCapabilities: rec.nativeCapabilities,
      loadedAt: rec.loadedAt,
      cwd: rec.cwd,
      epoch: rec.epoch,
      forkProbed: rec.forkProbed,
      forkHistoryProbed: rec.forkHistoryProbed,
    };
  };

  // 按 6072e9be6 恢复（LP-0213）：旧位置 assets/harness/features/composer/skill-context.js & action-capabilities.js:24-39；
  // 严格按当前会话/项目工作区隔离查找技能目录缓存并判定 Antigravity 原生命令能力，绝不从跨项目共享的 modelCache 泄漏。
  peekSkillCatalogForContext = (context: Omit<AntigravityCommandCapabilityContext, "skillRecord">): SkillCatalogSnapshot | null => {
    const instanceId = normalizeOptionalToken(context.instanceId);
    const creating = context.creating === true;
    const threadId = creating ? "" : normalizeOptionalToken(context.threadId);
    const projectId = creating ? normalizeOptionalToken(context.projectId) : "";
    const resolvedCwd =
      normalizeOptionalToken(context.cwd) ||
      normalizeOptionalToken(context.thread?.cwd) ||
      (threadId ? normalizeOptionalToken(this.deps.liveStore.getState().byThreadId[threadId]?.thread?.cwd) : "") ||
      (projectId && typeof this.opts.resolveProjectCwd === "function" ? normalizeOptionalToken(this.opts.resolveProjectCwd(projectId)) : "");
    const primaryKey = resolveSkillCatalogCacheKey({
      backend: "antigravity",
      instanceId,
      threadId: threadId || undefined,
      projectId: projectId || undefined,
      cwd: resolvedCwd || undefined,
    });
    const direct = this.peekCachedSkillCatalog(primaryKey);
    if (direct) return direct;
    if (resolvedCwd) {
      const fallbackKey = resolveSkillCatalogCacheKey({
        backend: "antigravity",
        instanceId,
        threadId: threadId || undefined,
        projectId: projectId || undefined,
      });
      return this.peekCachedSkillCatalog(fallbackKey);
    }
    return null;
  };

  antigravityCommandSupported = (name: string, context: Omit<AntigravityCommandCapabilityContext, "skillRecord">): boolean => {
    const skillRecord = this.peekSkillCatalogForContext(context);
    return resolveAntigravityCommandSupported(name, { ...context, skillRecord });
  };

  getSkillRetryAt = (scopeKey: string): number => this.skillBackoff.nextRetryAt(scopeKey);

  abortStaleMainSkillRequests = (keepKeys: readonly string[] = []): void => {
    this.skillFlight.abortStaleMainRequests(keepKeys);
  };

  invalidateSkillCatalog = async (): Promise<void> => {
    this.globalSkillEpoch = `ep-${this.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.skillBackoff.clearAll();
    if (this.opts.skillStore) {
      await this.opts.skillStore.set(this.authOwnerKey(), "__meta__:epoch", { epoch: this.globalSkillEpoch }).catch(() => {});
    }
    this.notifySkillListeners("__invalidated__", { scopeKey: "__invalidated__", skills: [], loadedAt: 0, epoch: this.globalSkillEpoch }, false);
  };

  subscribeModelCatalog = (listener: (instanceId: string | null, hard: boolean) => void) => {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  };

  subscribeModelHydrated = (listener: (event: ModelCatalogHydratedEvent) => void): (() => void) => {
    this.modelHydratedListeners.add(listener);
    return () => {
      this.modelHydratedListeners.delete(listener);
    };
  };

  private notifyModelHydrated(event: ModelCatalogHydratedEvent): void {
    for (const listener of this.modelHydratedListeners) {
      listener(event);
    }
  }

  private modelContextKeyOf(instanceId: string): string {
    return instanceId === "codex:local" ? "codex" : instanceId;
  }

  // 按 6072e9be6 恢复（LP-0085 C2-0016/C2-0017）：旧位置 assets/harness/features/composer/models.js:261-385 & options-state.js:72-144；
  // 同步运行态模型目录、在途 promise 与错误到 protocol/composer/options-state 注册表及主镜像，
  // 确保 PromptComposer 经 readModelCatalogForInstance 实时感知 modelsLoading / modelLoadError，冷实例加载期不闪“模型信息暂不可用”。
  private syncProtocolCatalogEntry(instanceId: string): void {
    const trimmed = normalizeOptionalToken(instanceId);
    if (!trimmed) return;
    const contextKey = this.modelContextKeyOf(trimmed);
    const entry = ensureModelCatalogEntry(contextKey);
    const snap = this.modelCache.get(trimmed) ?? null;
    const slot = this.inFlightModels.get(trimmed) ?? null;
    const errorMsg = this.modelLoadErrors.get(trimmed) ?? "";
    const retryAt = this.modelRetryAt.get(trimmed) ?? 0;
    if (snap) {
      entry.models = snap.models;
      entry.defaults = {
        model: snap.defaultModel,
        reasoningEffort: snap.defaultReasoningEffort,
        nativeCapabilities: snap.nativeCapabilities,
        fastModeAvailability: snap.fastModeAvailability,
        fastModelAliases: snap.fastModelAliases,
        fastModeOwner: snap.fastModeOwner,
      };
      entry.loadedAt = snap.loadedAt;
      entry.needsRevalidate = snap.needsRevalidate === true;
    }
    entry.promise = slot?.promise ?? null;
    entry.error = errorMsg;
    entry.retryAt = retryAt;
    if (modelsScope === contextKey) {
      if (snap) {
        setModels(entry.models);
        setModelDefaults(entry.defaults);
        setModelsLoadedAt(entry.loadedAt);
        setModelsNeedsRevalidate(entry.needsRevalidate);
      }
      setModelsPromise(entry.promise);
      setModelLoadError(entry.error);
      setModelsRetryAt(entry.retryAt);
    }
  }

  private normalizeCachedModelSnapshot(raw: unknown, backend: ConversationBackend, instanceId: string): ModelCatalogSnapshot | null {
    if (!raw || typeof raw !== "object") return null;
    const saved = raw as {
      readonly models?: readonly Record<string, unknown>[];
      readonly defaults?: {
        readonly model?: string;
        readonly reasoningEffort?: string;
        readonly fastModeAvailability?: unknown;
        readonly fastModelAliases?: Readonly<Record<string, string>> | null;
        readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
      };
      readonly loadedAt?: number;
      readonly needsRevalidate?: boolean;
    };
    if (!Array.isArray(saved.models) || saved.models.length === 0) return null;
    const loadedAt = Number(saved.loadedAt) || 0;
    const ageMs = this.now() - loadedAt;
    if (!Number.isFinite(loadedAt) || loadedAt <= 0 || ageMs < 0 || ageMs >= catalogFallbackMs) return null;
    const normalized = saved.models.map(item => {
      const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : typeof item.model === "string" ? item.model.trim() : "";
      const rawModel = typeof item.model === "string" && item.model.trim() ? item.model.trim() : rawId;
      return {
        ...item,
        id: rawId,
        model: rawModel,
        hidden: item.hidden === true || item.hiddenByInstance === true,
        contextWindowTokens: item.contextWindowTokens ?? item.contextWindow,
      } as unknown as ComposerModelCapability;
    });
    return {
      instanceId,
      backend,
      models: normalized,
      defaultModel: typeof saved.defaults?.model === "string" ? saved.defaults.model : "",
      defaultReasoningEffort: typeof saved.defaults?.reasoningEffort === "string" ? saved.defaults.reasoningEffort : "",
      ultraReasoningEnabled: true,
      fastModeAvailability: saved.defaults?.fastModeAvailability,
      fastModelAliases: saved.defaults?.fastModelAliases ?? null,
      nativeCapabilities: saved.defaults?.nativeCapabilities,
      loadedAt,
      needsRevalidate: saved.needsRevalidate === true,
    };
  }

  isModelsLoading = (instanceId: string): boolean => this.inFlightModels.has(instanceId);

  getInFlightModelsPromise = (instanceId: string): Promise<ModelCatalogSnapshot> | null => this.inFlightModels.get(instanceId)?.promise ?? null;

  // 用户要求（OPT-001）：新建会话与切换实例优先同步命中内存热缓存，更新在后台静默完成，不闪加载占位也不卡住选择和发送。（LP-0257 按 6072e9be6 恢复）
  // 按 6072e9be6 恢复（LP-0257）：旧位置 assets/harness/features/composer/model-catalog.js:96-105 & models.js:189-215
  peekCachedModels = (instanceId: string, backend: ConversationBackend, opts: { readonly notifyHydrated?: boolean } = {}): ModelCatalogSnapshot | null => {
    const trimmed = normalizeOptionalToken(instanceId);
    if (!trimmed || this.dirtyModels.has(trimmed)) return null;
    const mem = this.modelCache.get(trimmed);
    if (mem && mem.loadedAt > 0) {
      const ageMs = this.now() - mem.loadedAt;
      if (ageMs >= 0 && ageMs < catalogFallbackMs) return mem;
    }
    const contextKey = this.modelContextKeyOf(trimmed);
    const peekFn = this.opts.modelCatalogCache?.peek ?? peekCachedModelCatalog;
    const hot = this.normalizeCachedModelSnapshot(peekFn(contextKey), backend, trimmed);
    if (!hot) return null;
    this.modelCache.set(trimmed, hot);
    this.modelLoadErrors.delete(trimmed);
    this.syncProtocolCatalogEntry(trimmed);
    if (opts.notifyHydrated !== false) {
      this.notifyModelHydrated({ instanceId: trimmed, backend, snapshot: hot, source: "memory" });
    }
    return hot;
  };

  // 用户要求（OPT-001）：切换实例或进入新建会话时先同步命中内存热缓存，未命中时同步登记在途占位，避免首帧闪现“模型信息暂不可用”。（LP-0257 按 6072e9be6 恢复）
  // 按 6072e9be6 恢复（LP-0257）：旧位置 assets/harness/features/composer/model-catalog.js:55-105
  syncBackendModels = (params: LoadModelsParams & { readonly creating?: boolean }): SyncBackendModelsResult => {
    const hot = this.peekCachedModels(params.instanceId, params.backend, { notifyHydrated: true });
    if (hot) {
      const nowMs = this.now();
      const freshTtlMs = this.opts.modelCacheTtlMs ?? catalogCacheMs - catalogRefreshAheadMs;
      const retryAt = this.modelRetryAt.get(params.instanceId) ?? 0;
      const ageMs = nowMs - hot.loadedAt;
      const needsBgRefresh = hot.needsRevalidate === true || ageMs >= freshTtlMs;
      const fastAvailNull = (hot.fastModeAvailability as { readonly available?: unknown } | null | undefined)?.available === null && nowMs >= retryAt;
      if ((needsBgRefresh || fastAvailNull) && nowMs >= retryAt) {
        void this.loadModels({
          ...params,
          forceReload: true,
          background: true,
          syncFromComposer: true,
        }).catch(() => {});
      }
      return { snapshot: hot, promise: null, hydratedFromMemory: true };
    }
    const promise = this.loadModels({ ...params, syncFromComposer: true });
    return { snapshot: null, promise, hydratedFromMemory: false };
  };

  invalidateModelCatalog = (instanceId: string | null = null, hard = true) => {
    // 按 6072e9be6 恢复（LP-0085 C2-0017）：旧位置 assets/harness/features/composer/options-state.js:131-144 & thread-cache.js:463-485；
    // 软失效（hard === false，如服务重启 sharedSettings epoch 换代）保留现有模型目录供界面立即可用，仅标记 needsRevalidate=true 后台静默核对；
    // 仅硬失效（hard === true，如修改 API 设置/隐藏模型）才驱逐缓存、中止在途请求并标 dirty。
    if (!hard) {
      const targetIds = instanceId ? [instanceId] : [...this.modelCache.keys()];
      for (const id of targetIds) {
        const snap = this.modelCache.get(id);
        if (snap && snap.loadedAt > 0) {
          this.modelCache.set(id, { ...snap, needsRevalidate: true });
        }
        this.modelRetryAt.delete(id);
        this.syncProtocolCatalogEntry(id);
      }
      markModelCatalogEntriesStale(instanceId ? this.modelContextKeyOf(instanceId) : null);
      for (const listener of this.modelListeners) listener(instanceId, false);
      return;
    }
    // API 设置和可见性按实例生效：只刷新正在展示的目标，其余实例下次打开时再强读。
    const ids = instanceId ? [instanceId] : new Set([...this.modelCache.keys(), ...this.inFlightModels.keys(), ...this.modelRetryAt.keys()]);
    for (const id of ids) {
      this.modelCache.delete(id);
      const slot = this.inFlightModels.get(id);
      if (slot) {
        slot.controller.abort();
        this.inFlightModels.delete(id);
      }
      this.modelLoadErrors.delete(id);
      this.modelRetryAt.delete(id);
      this.dirtyModels.add(id);
      removeModelCatalogEntry(this.modelContextKeyOf(id));
    }
    if (!instanceId) clearModelCatalogEntries();
    for (const listener of this.modelListeners) listener(instanceId, true);
  };

  // 按 6072e9be6 恢复（LP-0099 / LP-0109）：暴露实例级目录读取错误与退避清理，供菜单展示重试与 startNewChat() 清退避。
  getModelLoadError = (instanceId: string): string => this.modelLoadErrors.get(instanceId) ?? "";

  clearModelCatalogBackoff = (instanceId: string | null = null): void => {
    if (instanceId) {
      this.modelRetryAt.delete(instanceId);
      this.modelLoadErrors.delete(instanceId);
      this.syncProtocolCatalogEntry(instanceId);
      return;
    }
    const touched = new Set([...this.modelRetryAt.keys(), ...this.modelLoadErrors.keys()]);
    this.modelRetryAt.clear();
    this.modelLoadErrors.clear();
    for (const id of touched) this.syncProtocolCatalogEntry(id);
  };

  private buildEmptyModelSnapshot(backend: ConversationBackend, instanceId: string): ModelCatalogSnapshot {
    return {
      instanceId,
      backend,
      models: [],
      defaultModel: "",
      defaultReasoningEffort: "",
      ultraReasoningEnabled: true,
      fastModeAvailability: undefined,
      fastModelAliases: null,
      loadedAt: 0,
    };
  }

  private normalizeModelResponse(res: Record<string, unknown>, backend: ConversationBackend, instanceId: string, loadedAt: number): ModelCatalogSnapshot {
    const rawList = Array.isArray(res?.data) ? res.data : Array.isArray(res?.models) ? res.models : null;
    if (!rawList) throw new Error("模型列表返回格式无效");
    const allowUltra = res.ultraReasoningEnabled !== false;
    const normalizedRaw = (rawList as readonly Record<string, unknown>[]).map(item => {
      const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : typeof item.model === "string" ? item.model.trim() : "";
      const rawModel = typeof item.model === "string" && item.model.trim() ? item.model.trim() : rawId;
      return {
        ...item,
        id: rawId,
        model: rawModel,
        hidden: item.hidden === true || item.hiddenByInstance === true,
        contextWindowTokens: item.contextWindowTokens ?? item.contextWindow,
      } as unknown as ComposerModelCapability;
    });
    return {
      instanceId,
      backend,
      models: filterModelUltraReasoningEfforts(normalizedRaw, { allowUltra }) as readonly ComposerModelCapability[],
      defaultModel: typeof res.defaultModel === "string" ? res.defaultModel : "",
      defaultReasoningEffort: typeof res.defaultReasoningEffort === "string" ? res.defaultReasoningEffort : "",
      ultraReasoningEnabled: allowUltra,
      fastModeAvailability: res.fastModeAvailability,
      fastModelAliases:
        res.fastModelAliases && typeof res.fastModelAliases === "object" && !Array.isArray(res.fastModelAliases)
          ? (res.fastModelAliases as Readonly<Record<string, string>>)
          : null,
      nativeCapabilities: res.nativeCapabilities as Readonly<Record<string, unknown>> | undefined,
      loadedAt,
    };
  }

  private async followModelReplacement(initial: InFlightModelRequest, fallback: ModelCatalogSnapshot): Promise<ModelCatalogSnapshot> {
    type ReplacementHandle = Promise<ModelCatalogSnapshot> & {
      readonly controller: AbortController;
      readonly replacedBy: ReplacementHandle | null;
    };
    const adapter = (slot: InFlightModelRequest): ReplacementHandle =>
      Object.assign(slot.promise, {
        controller: slot.controller,
        get replacedBy(): ReplacementHandle | null {
          return slot.replacedBy ? adapter(slot.replacedBy) : null;
        },
      });
    return (await awaitCatalogReplacement(adapter(initial), {
      isCurrent: () => !this.disposed,
      fallbackValue: fallback,
    })) as ModelCatalogSnapshot;
  }

  // 按 6072e9be6 恢复（LP-0099 / LP-0109）：旧位置 assets/harness/features/composer/models.js:53-395
  // 统一 OPT-001 模型目录单飞：55 分钟新鲜窗口 + 7 天兜底复用（allowStaleCache 后台静默核对不阻塞且失败不污染错误）、
  // 同上下文强刷/新建升级中止旧请求并跟随替代链透传真实异常、历史不完整回包不污染共用目录并记录 60s 退避、历史在途点菜单补读合并且切会话防错探。
  loadModels = async (params: LoadModelsParams): Promise<ModelCatalogSnapshot> => {
    const { backend, instanceId, threadId, projectId, allowStaleCache = false, background = false, syncFromComposer = false, signal } = params;
    const dirty = this.dirtyModels.has(instanceId);
    const existing = this.inFlightModels.get(instanceId) ?? null;
    const forceReload = params.forceReload === true || (dirty && !existing);
    let includeAvailable = dirty || params.includeAvailable === true;
    const nowMs = this.now();
    const freshTtlMs = this.opts.modelCacheTtlMs ?? catalogCacheMs - catalogRefreshAheadMs;
    let cached = this.modelCache.get(instanceId) ?? null;
    if (!forceReload && !dirty && (!cached || cached.loadedAt <= 0) && !existing) {
      cached = this.peekCachedModels(instanceId, backend, { notifyHydrated: true });
    }
    const retryAt = this.modelRetryAt.get(instanceId) ?? 0;
    const ageMs = cached ? nowMs - cached.loadedAt : Number.POSITIVE_INFINITY;
    const withinFallback = Boolean(cached && cached.loadedAt > 0 && ageMs >= 0 && ageMs < catalogFallbackMs);
    const needsBgRefresh = !withinFallback || cached?.needsRevalidate === true || ageMs >= freshTtlMs;
    const fastAvailNull = (cached?.fastModeAvailability as { readonly available?: unknown } | null | undefined)?.available === null && nowMs >= retryAt;
    const canReuseLoaded = !forceReload && withinFallback && (!includeAvailable || allowStaleCache || !needsBgRefresh) && !fastAvailNull;

    if (canReuseLoaded && cached) {
      if (needsBgRefresh && nowMs >= retryAt) {
        const bgIncludeAvailable = includeAvailable || backend === "claude";
        void this.loadModels({
          backend,
          instanceId,
          threadId,
          projectId,
          forceReload: true,
          includeAvailable: bgIncludeAvailable,
          background: true,
        }).catch(() => {});
      }
      return cached;
    }

    let replacedSlot: InFlightModelRequest | null = null;
    if (existing) {
      const upgradingForce = forceReload && !existing.force;
      const upgradingToNewChat = !threadId && Boolean(existing.threadId);
      if (!upgradingForce && !upgradingToNewChat) {
        if (!includeAvailable || existing.includeAvailable) {
          return this.followModelReplacement(existing, cached ?? this.buildEmptyModelSnapshot(backend, instanceId));
        }
        // 自动历史读取尚未结束时补读完整目录；调用方中止或切走会话后绝不替新实例发起探测。
        await existing.promise.catch(() => undefined);
        if (signal?.aborted || this.disposed) {
          return this.modelCache.get(instanceId) ?? this.buildEmptyModelSnapshot(backend, instanceId);
        }
        return this.loadModels({
          backend,
          instanceId,
          threadId,
          projectId,
          forceReload,
          includeAvailable: true,
          allowStaleCache,
          signal,
        });
      }
      replacedSlot = existing;
      includeAvailable = includeAvailable || existing.includeAvailable;
      existing.controller.abort();
      this.inFlightModels.delete(instanceId);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const effectiveForce = forceReload || (withinFallback && needsBgRefresh);
    let slot!: InFlightModelRequest;
    let triggerDiskBgRefresh = false;
    const contextKey = this.modelContextKeyOf(instanceId);
    const canReadPersistent = typeof this.opts.modelCatalogCache?.read === "function" || hasPersistentModelCatalogReader();
    const requestPromise = (async (): Promise<ModelCatalogSnapshot> => {
      // 按 6072e9be6 恢复（LP-0257）：旧位置 assets/harness/features/composer/models.js:261-290；
      // 同步登记 slot 后再异步查持久化磁盘缓存：磁盘缓存新鲜时直接水合并返回，绝不发起多余网络请求。
      if (!forceReload && !dirty && !this.modelCache.get(instanceId)?.loadedAt && canReadPersistent) {
        const readFn = this.opts.modelCatalogCache?.read ?? readCachedModelCatalog;
        const diskRaw = await readFn(contextKey);
        if (this.inFlightModels.get(instanceId) !== slot || controller.signal.aborted) {
          return this.modelCache.get(instanceId) ?? this.buildEmptyModelSnapshot(backend, instanceId);
        }
        const diskSnap = this.normalizeCachedModelSnapshot(diskRaw, backend, instanceId);
        if (diskSnap && !this.modelCache.get(instanceId)?.loadedAt) {
          this.modelCache.set(instanceId, diskSnap);
          this.dirtyModels.delete(instanceId);
          this.modelLoadErrors.delete(instanceId);
          this.syncProtocolCatalogEntry(instanceId);
          const diskNow = this.now();
          const diskAge = diskNow - diskSnap.loadedAt;
          const diskNeedsBg = diskSnap.needsRevalidate === true || diskAge >= freshTtlMs;
          const diskFastNull =
            (diskSnap.fastModeAvailability as { readonly available?: unknown } | null | undefined)?.available === null &&
            diskNow >= (this.modelRetryAt.get(instanceId) ?? 0);
          const canReuseDisk = (!includeAvailable || allowStaleCache || !diskNeedsBg) && !diskFastNull;
          if (canReuseDisk) {
            triggerDiskBgRefresh = diskNeedsBg && diskNow >= (this.modelRetryAt.get(instanceId) ?? 0);
            this.notifyModelHydrated({ instanceId, backend, snapshot: diskSnap, source: "disk" });
            return diskSnap;
          }
          this.notifyModelHydrated({ instanceId, backend, snapshot: diskSnap, source: "disk" });
        }
      }
      const latestLoaded = this.modelCache.get(instanceId);
      const requestForce = effectiveForce || Boolean(latestLoaded && latestLoaded.loadedAt > 0);
      const body = {
        backend,
        instanceId,
        forceReload: requestForce,
        includeAvailable,
        ...compactFields(threadId ? { threadId } : { projectId }),
      };
      const res = await this.deps.callJson<Record<string, unknown>>("/api/read/models", body, { signal: controller.signal });
      const loadedAt = this.now();
      const value = this.normalizeModelResponse(res, backend, instanceId, loadedAt);
      const cacheable = res.catalogComplete !== false;
      if (this.inFlightModels.get(instanceId) !== slot || controller.signal.aborted) {
        return value;
      }
      if (!cacheable) {
        // 历史当前模型属于会话展示，不是可用模型目录；不能缓存它或覆盖实例默认值，仅记录 60s 退避。
        this.modelRetryAt.set(instanceId, loadedAt + catalogRetryMs);
        return value;
      }
      this.modelCache.set(instanceId, value);
      this.dirtyModels.delete(instanceId);
      this.modelLoadErrors.delete(instanceId);
      const avail = (value.fastModeAvailability as { readonly available?: unknown } | null | undefined)?.available;
      if (avail === null) this.modelRetryAt.set(instanceId, loadedAt + catalogRetryMs);
      else this.modelRetryAt.delete(instanceId);
      this.syncProtocolCatalogEntry(instanceId);
      // 按 6072e9be6 恢复（LP-0244 / LP-0257）：旧位置 assets/harness/features/composer/models.js:339；
      // 同步写入按实例持久化目录缓存，供提示词优化设置及新建会话切换实例先用已有模型目录再后台核对（OPT-001）。
      const persistRecord = {
        version: modelCatalogCacheVersion,
        loadedAt: value.loadedAt,
        models: value.models,
        defaults: {
          model: value.defaultModel,
          reasoningEffort: value.defaultReasoningEffort,
          nativeCapabilities: value.nativeCapabilities,
          fastModeAvailability: value.fastModeAvailability,
          fastModelAliases: value.fastModelAliases,
        },
      };
      if (typeof this.opts.modelCatalogCache?.remember === "function") {
        this.opts.modelCatalogCache.remember(contextKey, persistRecord);
      } else {
        rememberCachedModelCatalog(contextKey, persistRecord);
      }
      this.notifyModelHydrated({ instanceId, backend, snapshot: value, source: "network" });
      return value;
    })();

    slot = {
      promise: requestPromise,
      controller,
      force: effectiveForce,
      includeAvailable,
      threadId: threadId ?? "",
      background,
      replacedBy: null,
    };
    if (replacedSlot) replacedSlot.replacedBy = slot;
    this.inFlightModels.set(instanceId, slot);
    this.syncProtocolCatalogEntry(instanceId);

    let replacement: InFlightModelRequest | null = null;
    let loadedValue: ModelCatalogSnapshot | null = null;
    try {
      const loaded = await requestPromise;
      if (controller.signal.aborted && slot.replacedBy) replacement = slot.replacedBy;
      else loadedValue = loaded;
    } catch (error) {
      const isAbort = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
      if (isAbort) {
        if (slot.replacedBy) replacement = slot.replacedBy;
        else loadedValue = this.modelCache.get(instanceId) ?? this.buildEmptyModelSnapshot(backend, instanceId);
      } else {
        if (this.inFlightModels.get(instanceId) === slot) {
          this.modelRetryAt.set(instanceId, this.now() + catalogRetryMs);
          // 用户要求（OPT-001）：已有可用目录时后台静默核对或输入区同步失败不清空、不报错，不污染按钮提示。（LP-0109 按 6072e9be6 恢复）
          const hasExistingCatalog = Boolean(this.modelCache.get(instanceId)?.loadedAt);
          if (!((background || syncFromComposer) && hasExistingCatalog)) {
            this.modelLoadErrors.set(instanceId, toApiError(error, "读取模型目录失败").message);
          }
          this.syncProtocolCatalogEntry(instanceId);
        }
        throw error;
      }
    } finally {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (this.inFlightModels.get(instanceId) === slot) {
        this.inFlightModels.delete(instanceId);
        this.syncProtocolCatalogEntry(instanceId);
      }
    }
    if (triggerDiskBgRefresh && !replacement && !this.disposed) {
      const bgIncludeAvailable = includeAvailable || backend === "claude";
      void this.loadModels({
        backend,
        instanceId,
        threadId,
        projectId,
        forceReload: true,
        includeAvailable: bgIncludeAvailable,
        background: true,
      }).catch(() => {});
    }
    if (!replacement) {
      return loadedValue ?? this.modelCache.get(instanceId) ?? this.buildEmptyModelSnapshot(backend, instanceId);
    }
    return this.followModelReplacement(replacement, cached ?? this.buildEmptyModelSnapshot(backend, instanceId));
  };

  // 按 6072e9be6 恢复（LP-0244）：旧位置 assets/harness/features/composer/prompt-optimization.js:419；
  // 优先读取目标实例的持久化模型目录缓存（readCachedInstanceModels），未命中时回退同实例内存缓存。
  readCachedModelsForInstance = async (instanceId: string, backend: ConversationBackend): Promise<ModelCatalogSnapshot | null> => {
    const trimmed = typeof instanceId === "string" ? instanceId.trim() : "";
    if (!trimmed) return null;
    const persistent = (await readCachedInstanceModels(trimmed)) as {
      readonly models?: readonly Record<string, unknown>[];
      readonly defaults?: {
        readonly model?: string;
        readonly reasoningEffort?: string;
        readonly fastModeAvailability?: unknown;
        readonly fastModelAliases?: Readonly<Record<string, string>> | null;
        readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
      };
      readonly loadedAt?: number;
    } | null;
    if (persistent && Array.isArray(persistent.models) && persistent.models.length > 0) {
      const normalized = persistent.models.map(item => {
        const rawId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : typeof item.model === "string" ? item.model.trim() : "";
        const rawModel = typeof item.model === "string" && item.model.trim() ? item.model.trim() : rawId;
        return {
          ...item,
          id: rawId,
          model: rawModel,
          hidden: item.hidden === true || item.hiddenByInstance === true,
          contextWindowTokens: item.contextWindowTokens ?? item.contextWindow,
        } as unknown as ComposerModelCapability;
      });
      return {
        instanceId: trimmed,
        backend,
        models: normalized,
        defaultModel: typeof persistent.defaults?.model === "string" ? persistent.defaults.model : "",
        defaultReasoningEffort: typeof persistent.defaults?.reasoningEffort === "string" ? persistent.defaults.reasoningEffort : "",
        ultraReasoningEnabled: true,
        fastModeAvailability: persistent.defaults?.fastModeAvailability,
        fastModelAliases: persistent.defaults?.fastModelAliases ?? null,
        nativeCapabilities: persistent.defaults?.nativeCapabilities,
        loadedAt: typeof persistent.loadedAt === "number" ? persistent.loadedAt : this.deps.now(),
      };
    }
    if (!this.dirtyModels.has(trimmed)) {
      const mem = this.modelCache.get(trimmed);
      if (mem && mem.models.length > 0) return mem;
    }
    return null;
  };

  resolveReasoningEfforts = (model: ComposerModelCapability | null, allowUltra = true) => resolveComposerReasoningEffortOptions(model, { allowUltra });

  loadPermissions = (instanceId: string, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    this.deps.callJson("/api/settings/permissions", { instanceId }, { signal });

  // 按 6072e9be6 恢复（LP-0505 / LP-0176）：旧位置 assets/harness/features/composer/permissions.js:259-265 & features/conversation/pending.js:931-1018
  // 权限保存断线时保留原回执并阻止后续发送，避免界面仍显示旧权限却按新权限执行；
  // 明确 409 等失败直接释放原回执，不留查回执横幅且不查询原回执。（LP-0176 按 6072e9be6 恢复）
  setThreadPermissionMode = async (threadId: string, instanceId: string, permissionMode: string): Promise<PermissionUpdateResult> => {
    const key = createIdempotencyKey(this.deps.transport);
    const body = { threadId, instanceId, permissionMode };
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    const clientMessageId = `setPermissions:${key}`;
    const targetThreadId = threadId.trim();
    this.deps.receiptStore.getState().setPending(MAIN_RECEIPT_OWNER_KEY, {
      clientMessageId,
      receiptId: key,
      threadId: targetThreadId,
      instanceId,
      action: "setPermissions",
      state: "sending",
      abandonableAfterMs: null,
      error: null,
      createdAt: this.deps.now(),
      authEpoch,
    });
    let env: ReceiptEnvelope<PermissionUpdateResult>;
    try {
      env = await this.deps.callJson<ReceiptEnvelope<PermissionUpdateResult>>("/api/action/setPermissions", body, { idempotencyKey: key });
    } catch (rawError) {
      const apiErr = toApiError(rawError, "保存会话权限失败");
      const opState = classifyOperationErrorState(apiErr);
      if (opState === "failed") {
        if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
          this.deps.receiptStore.getState().clearPending(MAIN_RECEIPT_OWNER_KEY, clientMessageId);
        }
        throw Object.assign(apiErr, { receiptId: key, operationState: "failed" as const });
      }
      if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
        this.deps.receiptStore.getState().updatePendingState(MAIN_RECEIPT_OWNER_KEY, clientMessageId, { state: "unknown", error: apiErr.message }, authEpoch);
      }
      throw Object.assign(apiErr, { receiptId: key, operationState: "unknown" as const, pendingFeedback: true, outcomeUnknown: true });
    }
    const receiptState = normalizeReceiptEnvelopeState(env);
    if (receiptState === "failed") {
      if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
        this.deps.receiptStore.getState().clearPending(MAIN_RECEIPT_OWNER_KEY, clientMessageId);
      }
      throw Object.assign(new Error(env?.result?.message || "保存会话权限失败"), { receiptId: key, operationState: "failed" as const });
    }
    if (receiptState !== "completed") {
      if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
        this.deps.receiptStore
          .getState()
          .updatePendingState(
            MAIN_RECEIPT_OWNER_KEY,
            clientMessageId,
            { state: receiptState === "pending" ? "sending" : "unknown", error: env?.result?.message ?? null },
            authEpoch,
          );
      }
      throw Object.assign(new Error("会话权限保存结果尚未确认，请重新读取会话后核对。"), {
        receiptId: key,
        pendingFeedback: true,
        operationState: receiptState,
      });
    }
    if (this.deps.receiptStore.getState().authEpoch === authEpoch) {
      this.deps.receiptStore.getState().clearPending(MAIN_RECEIPT_OWNER_KEY, clientMessageId);
    }
    const result = env.result ?? {};
    if (result.threadId !== threadId || result.permissionMode !== permissionMode || result.instanceId !== instanceId) {
      throw new Error("会话权限保存结果尚未确认，请重新读取会话后核对。");
    }
    // 按 6072e9be6 恢复（LP-0169）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:3074；
    // 校验 permissionRevision 单调递增，迟到旧版本不得覆写更新的权限选择。
    const existingThread = this.deps.liveStore.getState().byThreadId[threadId]?.thread;
    const currentRev =
      typeof existingThread?.permissionRevision === "number" && Number.isSafeInteger(existingThread.permissionRevision)
        ? existingThread.permissionRevision
        : -1;
    const incomingRev = typeof result.permissionRevision === "number" && Number.isSafeInteger(result.permissionRevision) ? result.permissionRevision : null;
    if (incomingRev === null || incomingRev >= currentRev) {
      const rev = incomingRev !== null ? { permissionRevision: incomingRev } : {};
      // 用户要求（P1 方案 A）：同步落盘 setPermissions 回包中的 nativeSettings，使按钮待生效态零延迟更新且不依赖实时推送竞态。
      const nativeSettingsPatch = result.nativeSettings && typeof result.nativeSettings === "object" ? { nativeSettings: result.nativeSettings } : {};
      this.deps.liveStore.getState().ingestThreadMeta(threadId, { permissionMode, ...rev, ...nativeSettingsPatch, updatedAt: this.deps.now() });
    }
    return result;
  };

  private resolveEffectiveCwd(params: LoadSkillsParams): string {
    const direct = normalizeOptionalToken(params.cwd);
    if (direct) return direct;
    const threadId = normalizeOptionalToken(params.threadId);
    if (threadId) {
      const threadCwd = normalizeOptionalToken(this.deps.liveStore.getState().byThreadId[threadId]?.thread?.cwd);
      if (threadCwd) return threadCwd;
      if (typeof this.opts.resolveThreadCwd === "function") {
        const resolved = normalizeOptionalToken(this.opts.resolveThreadCwd(threadId));
        if (resolved) return resolved;
      }
    }
    const projectId = normalizeOptionalToken(params.projectId);
    if (projectId && typeof this.opts.resolveProjectCwd === "function") {
      return normalizeOptionalToken(this.opts.resolveProjectCwd(projectId));
    }
    return "";
  }

  private toSkillSnapshot(scopeKey: string, rec: CachedSkillCatalogRecord): SkillCatalogSnapshot {
    return {
      scopeKey,
      skills: rec.data,
      nativeCapabilities: rec.nativeCapabilities,
      loadedAt: rec.loadedAt,
      cwd: rec.cwd,
      epoch: rec.epoch,
      forkProbed: rec.forkProbed,
      forkHistoryProbed: rec.forkHistoryProbed,
    };
  }

  private needsAntigravityCapabilityProbe(backend: ConversationBackend, instanceId: string, rec: CachedSkillCatalogRecord): boolean {
    if (backend !== "antigravity") return false;
    if (!this.isInstanceEnabledNow(instanceId)) return false;
    const caps = rec.nativeCapabilities as { readonly fork?: unknown; readonly side?: unknown; readonly forkHistory?: unknown } | undefined;
    const missingForkOrSide = (typeof caps?.fork !== "boolean" || typeof caps?.side !== "boolean") && rec.forkProbed !== true;
    const missingForkHistory = typeof caps?.forkHistory !== "boolean" && rec.forkHistoryProbed !== true;
    return missingForkOrSide || missingForkHistory;
  }

  // 按 6072e9be6 恢复（LP-0664）：旧位置 assets/harness/features/composer/skills.js:213-229 & session/capabilities.js:274-306；
  // 技能目录缓存命中或拉取返回 Antigravity nativeCapabilities.fork/forkHistory 时，按实例隔离同步到当前主会话（兼容分批乱序到达）。
  private syncAntigravitySkillCapabilities(
    backend: ConversationBackend,
    instanceId: string,
    nativeCapabilities: Readonly<Record<string, unknown>> | undefined,
    fallbackThreadId = "",
  ): void {
    if (backend !== "antigravity" || !nativeCapabilities || typeof nativeCapabilities !== "object") return;
    const sessionState = this.deps.sessionStore.getState();
    const targetThreadId = normalizeOptionalToken(sessionState.selectedThreadId) || fallbackThreadId;
    if (!targetThreadId) return;
    const currentThread = this.deps.liveStore.getState().byThreadId[targetThreadId]?.thread as Readonly<Record<string, unknown>> | null | undefined;
    const patch = computeAntigravityForkCapabilityPatch(
      currentThread,
      instanceId,
      typeof nativeCapabilities.fork === "boolean" ? nativeCapabilities.fork : undefined,
      typeof nativeCapabilities.forkHistory === "boolean" ? nativeCapabilities.forkHistory : undefined,
    );
    if (patch) {
      this.deps.liveStore.getState().ingestThreadMeta(targetThreadId, patch);
    }
  }

  // 按 6072e9be6 恢复（LP-0210 / LP-0217 / LP-0219 / LP-0220 / LP-0221）：旧位置 assets/harness/features/composer/skills.js:230-776；
  // 统一基于 catalog-resource.ts 原语的 Skill 二级缓存、55 分钟 SWR + 7 天兜底、60..1800s 多键指数退避、
  // 单飞提权（background->foreground）、侧边共享（paneScope）与强刷替换链（replacedBy）、以及 AGY forkProbed 守卫。
  loadSkills = async (params: LoadSkillsParams): Promise<SkillCatalogSnapshot> => {
    const { backend, forceReload = false, background = true, paneScope = false, interactive = false, signal } = params;
    const instanceId = normalizeOptionalToken(params.instanceId);
    const threadId = normalizeOptionalToken(params.threadId);
    const projectId = normalizeOptionalToken(params.projectId);
    const resolvedCwd = this.resolveEffectiveCwd(params);
    const rawKey = resolveSkillCatalogCacheKey({ backend, instanceId, threadId, projectId, cwd: resolvedCwd });
    const cacheKey = this.skillScopeAliases.get(rawKey) ?? rawKey;
    const freshTtlMs = this.opts.skillCacheTtlMs ?? catalogCacheMs - catalogRefreshAheadMs;
    const startOwner = this.authOwnerKey();

    // 用户要求修复 POST /api/read/skills 返回 400（UIP-0067 / UIP-0238 / UIP-0301）：参数不满足后端契约时禁止发请求，Codex 无项目新建态复用已缓存全局 Skills。
    const body = resolveSkillsRequestBody({ backend, instanceId, threadId, projectId, forceReload });
    if (!body) {
      return {
        scopeKey: cacheKey,
        skills: backend === "codex" ? this.codexGlobalSkills : [],
        loadedAt: this.now(),
      };
    }

    const emptySnap = (): SkillCatalogSnapshot => ({ scopeKey: cacheKey, skills: [], loadedAt: 0 });
    const nowMs = this.now();
    let cached = this.skillMemoryCache.peek(cacheKey) as CachedSkillCatalogRecord | null;
    let hydratedFromDisk = false;

    if (!cached && !forceReload && this.opts.skillStore) {
      const store = this.opts.skillStore;
      const releaseHydrating = this.skillFlight.beginHydrating(cacheKey);
      try {
        cached = (await this.skillMemoryCache.readThroughDisk(
          cacheKey,
          async () => {
            const raw = (await store.get(startOwner, cacheKey)) as CachedSkillCatalogRecord | null;
            if (!raw || !Array.isArray(raw.data)) return null;
            if (!isCachedSkillRecordValidForCwd(raw, resolvedCwd)) return null;
            const filtered = raw.data.filter(skill => validCachedSkill(skill));
            return { ...raw, data: filtered };
          },
          {
            isCurrent: () => !this.disposed && this.authOwnerKey() === startOwner,
          },
        )) as CachedSkillCatalogRecord | null;
        hydratedFromDisk = Boolean(cached);
      } finally {
        releaseHydrating();
      }
    }

    if (cached && !forceReload) {
      const ageMs = nowMs - cached.loadedAt;
      const withinFallback = Number.isFinite(cached.loadedAt) && cached.loadedAt > 0 && ageMs >= 0 && ageMs < catalogFallbackMs;
      if (withinFallback) {
        const snap = this.toSkillSnapshot(cacheKey, cached);
        this.syncProtocolSkillCatalog(cacheKey, cached, { backend, instanceId, threadId });
        this.syncAntigravitySkillCapabilities(backend, instanceId, cached.nativeCapabilities, threadId);
        const epochMatches = (cached.epoch || "") === this.globalSkillEpoch;
        const isFresh = ageMs < freshTtlMs && epochMatches;
        const needsAgyProbe = this.needsAntigravityCapabilityProbe(backend, instanceId, cached);
        if (hydratedFromDisk && isFresh) {
          this.notifySkillListeners(cacheKey, snap, paneScope);
        }
        if (
          (!isFresh || needsAgyProbe) &&
          this.isOnlineNow() &&
          this.isInstanceEnabledNow(instanceId) &&
          !this.skillFlight.get(cacheKey) &&
          this.skillBackoff.canAutoRetry([cacheKey, rawKey], nowMs)
        ) {
          void this.loadSkills({
            ...params,
            cwd: resolvedCwd || params.cwd,
            forceReload: true,
            background: true,
            paneScope,
            interactive: false,
          }).catch(() => {});
        }
        return snap;
      }
    }

    if (!forceReload && !interactive) {
      if (!this.isOnlineNow() || !this.isInstanceEnabledNow(instanceId) || !this.skillBackoff.canAutoRetry([cacheKey, rawKey], nowMs)) {
        return cached ? this.toSkillSnapshot(cacheKey, cached) : emptySnap();
      }
    }

    const existing = this.skillFlight.get(cacheKey);
    let replacedRequest: Record<string, unknown> | null = null;
    if (existing) {
      const upgradingForce = forceReload && !existing.force;
      if (!upgradingForce) {
        this.skillFlight.attachConsumer(existing, { paneScope, foreground: !background });
        return (await awaitCatalogReplacement(existing, {
          isCurrent: () => !this.disposed && this.authOwnerKey() === startOwner,
          fallbackValue: cached ? this.toSkillSnapshot(cacheKey, cached) : emptySnap(),
        })) as SkillCatalogSnapshot;
      }
      replacedRequest = existing;
      existing.controller?.abort();
      this.skillFlight.settle(cacheKey, existing);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const effectiveBackground = this.skillFlight.resolveEffectiveBackground([cacheKey, rawKey], { background, replacedRequest });
    const priority = effectiveBackground ? "background" : "foreground";
    let requestPromise!: Promise<SkillCatalogSnapshot> & Record<string, unknown>;
    requestPromise = (async (): Promise<SkillCatalogSnapshot> => {
      type SkillsResp = {
        readonly backend?: string;
        readonly instanceId?: string;
        readonly data?: readonly SkillCatalogEntry[];
        readonly cwd?: string;
        readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
      };
      let latestKey = cacheKey;
      try {
        const res = await awaitWithAbort(
          this.deps.callJson<SkillsResp>("/api/read/skills", body, {
            signal: controller.signal,
            resourcePriority: priority,
          }),
          controller.signal,
        );
        if ((backend === "claude" || backend === "antigravity") && typeof res?.backend === "string" && res.backend !== backend) {
          throw new Error(`${backend === "claude" ? "Claude" : "Antigravity"} Skill 目录与当前实例不匹配`);
        }
        const loadedAt = this.now();
        const skills = Array.isArray(res?.data) ? res.data : [];
        const responseCwd = normalizeOptionalToken(res?.cwd) || resolvedCwd;
        if (responseCwd) {
          latestKey = resolveSkillCatalogCacheKey({ backend, instanceId, threadId, projectId, cwd: responseCwd });
          if (latestKey !== rawKey) this.skillScopeAliases.set(rawKey, latestKey);
          if (latestKey !== cacheKey) this.skillScopeAliases.set(cacheKey, latestKey);
        }
        const effectiveInstanceId = normalizeOptionalToken(res?.instanceId) || instanceId;
        // 按 6072e9be6 恢复（LP-0664）：旧位置 assets/harness/features/composer/skills.js:481；
        // AGY 技能目录成功拉取后标记 forkProbed 与 forkHistoryProbed，防止旧服务端缺字段时反复补探。
        const record: CachedSkillCatalogRecord = {
          data: skills,
          loadedAt,
          epoch: this.globalSkillEpoch,
          backend,
          cwd: responseCwd || undefined,
          nativeCapabilities: res?.nativeCapabilities,
          ...(backend === "antigravity" ? { forkProbed: true, forkHistoryProbed: true } : {}),
        };
        const snap = this.toSkillSnapshot(latestKey, record);
        if (this.disposed || this.authOwnerKey() !== startOwner || controller.signal.aborted) {
          return snap;
        }
        this.skillBackoff.clear([cacheKey, rawKey, latestKey]);
        this.skillMemoryCache.put(latestKey, record, { force: true });
        this.syncProtocolSkillCatalog(latestKey, record, { backend, instanceId: effectiveInstanceId, fallbackInstanceId: instanceId, threadId });
        if (backend === "codex") {
          this.codexGlobalSkills = extractCodexGlobalSkills(skills);
        }
        if (this.opts.skillStore) {
          void this.opts.skillStore.set(startOwner, latestKey, record).catch(() => {});
        }
        this.syncAntigravitySkillCapabilities(backend, effectiveInstanceId, res?.nativeCapabilities, threadId);
        this.notifySkillListeners(latestKey, snap, paneScope);
        return snap;
      } catch (error) {
        const isAbort = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
        if (!isAbort && !this.disposed && this.authOwnerKey() === startOwner) {
          const currentCwd = this.resolveEffectiveCwd(params);
          if (currentCwd) {
            latestKey = resolveSkillCatalogCacheKey({ backend, instanceId, threadId, projectId, cwd: currentCwd });
          }
          const failedAt = this.now();
          this.skillBackoff.recordFailure([cacheKey, rawKey, latestKey], failedAt);
          if (this.opts.skillStore) {
            const retryAt = this.skillBackoff.nextRetryAt(latestKey);
            void this.opts.skillStore.set(startOwner, `__meta__:backoff:${latestKey}`, { retryAt, failedAt }).catch(() => {});
          }
        }
        throw error;
      } finally {
        if (signal) signal.removeEventListener("abort", onExternalAbort);
        this.skillFlight.settle(cacheKey, requestPromise);
      }
    })() as Promise<SkillCatalogSnapshot> & Record<string, unknown>;

    this.skillFlight.register(cacheKey, requestPromise, {
      controller,
      force: forceReload,
      paneScope,
      background: effectiveBackground,
      replacedRequest,
    });

    return (await awaitCatalogReplacement(requestPromise, {
      isCurrent: () => !this.disposed && this.authOwnerKey() === startOwner,
      fallbackValue: cached ? this.toSkillSnapshot(cacheKey, cached) : emptySnap(),
    })) as SkillCatalogSnapshot;
  };

  searchFileMentions = async (
    target: { readonly threadId?: string; readonly projectId?: string },
    query: string,
    opts: { readonly supportsMentionSearch?: boolean; readonly limit?: number; readonly signal?: AbortSignal } = {},
  ): Promise<FileMentionCandidate[]> => {
    const limit = opts.limit ?? 60;
    const toList = (rows: readonly unknown[] | undefined) =>
      (Array.isArray(rows) ? rows : []).map(normalizeMentionRow).filter((x): x is FileMentionCandidate => x !== null);
    if (opts.supportsMentionSearch !== false) {
      const body = { ...target, query, limit };
      const res = await this.deps.callJson<{ readonly items?: readonly unknown[] }>("/api/workspace/mention-search", body, { signal: opts.signal });
      return toList(res?.items);
    }
    const fallback = await this.deps.callJson<{ readonly files?: readonly unknown[] }>("/api/workspace/files", { ...target }, { signal: opts.signal });
    const q = query.trim().toLowerCase();
    const mapped = toList(fallback?.files);
    return (q ? mapped.filter(item => item.name.toLowerCase().includes(q) || item.path.toLowerCase().includes(q)) : mapped).slice(0, limit);
  };

  loadScheduledMessages = async (threadId: string, signal?: AbortSignal) => {
    type ListResp = { readonly messages?: readonly ScheduledMessageItem[]; readonly revision?: number; readonly summary?: unknown };
    const res = await this.deps.callJson<ListResp>("/api/read/scheduledMessages", { threadId }, { signal });
    const revision = typeof res?.revision === "number" && Number.isSafeInteger(res.revision) ? res.revision : null;
    if (revision !== null) {
      const patch = { scheduledMessageSummary: res?.summary ?? null, scheduledMessageRevision: revision, updatedAt: this.deps.now() };
      this.deps.liveStore.getState().ingestThreadMeta(threadId, patch);
    }
    return { messages: Array.isArray(res?.messages) ? res.messages : [], revision, summary: res?.summary ?? null };
  };

  cancelScheduledMessage = async (threadId: string, messageId: string) => {
    const key = createIdempotencyKey(this.deps.transport);
    const body = { threadId, messageId };
    const receipt = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/cancelScheduledMessage", body, { idempotencyKey: key });
    return { ok: normalizeReceiptEnvelopeState(receipt) !== "failed", message: receipt.result?.message };
  };

  withdrawScheduledMessage = async (threadId: string, messageId: string, expectedUpdatedAtMs?: number) => {
    const payload = { threadId, messageId, ...(expectedUpdatedAtMs !== undefined ? { expectedUpdatedAtMs } : {}) };
    type DraftResp = { readonly ok?: boolean; readonly draft?: Record<string, unknown>; readonly sendAtMs?: number };
    const orig = await this.deps.callJson<DraftResp>("/api/read/scheduledMessage", payload);
    if (orig?.ok !== true || !orig.draft) throw new Error("定时消息原数据不完整，尚未撤回");
    const key = createIdempotencyKey(this.deps.transport);
    const receipt = await this.deps.callJson<ReceiptEnvelope<DraftResp>>("/api/action/withdrawScheduledMessage", payload, { idempotencyKey: key });
    if (normalizeReceiptEnvelopeState(receipt) !== "completed") return { ok: false };
    return { ok: true, draft: receipt.result?.draft ?? orig.draft, sendAtMs: receipt.result?.sendAtMs ?? orig.sendAtMs };
  };

  updateGoal = (payload: Record<string, unknown>) => {
    const key = createIdempotencyKey(this.deps.transport);
    return this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/updateGoal", payload, { idempotencyKey: key });
  };

  private async pollWhilePending<T extends { readonly state?: string }>(initial: T, fetcher: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let current = initial;
    while (current?.state === "pending" && !this.disposed && !signal?.aborted) {
      await waitPollDelay(this.opts.pollDelayMs ?? 750, signal);
      current = await fetcher();
    }
    return current;
  }

  optimizePrompt = async (params: {
    readonly input: string;
    readonly recentContext?: unknown;
    readonly requestId?: string;
    readonly signal?: AbortSignal;
  }): Promise<PromptOptimizationOutcome> => {
    const requestId = typeof params.requestId === "string" && params.requestId.trim() ? params.requestId.trim() : createIdempotencyKey(this.deps.transport);
    type Opt = { readonly state?: string; readonly text?: string; readonly totalTokens?: number; readonly message?: string; readonly errorCode?: string };
    try {
      const body = { input: params.input, ...(params.recentContext !== undefined ? { recentContext: params.recentContext } : {}) };
      const firstEnv = await this.deps.callJson<ReceiptEnvelope<Opt>>("/api/action/optimizePrompt", body, { idempotencyKey: requestId, signal: params.signal });
      const pollEnv = () => this.deps.callJson<ReceiptEnvelope<Opt>>(`/api/receipts/${encodeURIComponent(requestId)}`, undefined, { signal: params.signal });
      const env = await this.pollWhilePending(firstEnv, pollEnv, params.signal);
      if (env?.state !== "completed") {
        if (env?.result?.errorCode === "model_required") return { status: "model_required", requestId, message: env.result.message };
        // 按 6072e9be6 恢复（LP-0544）：旧位置 assets/harness/features/composer/session-send-controller.js:1054
        return { status: "failed", requestId, message: env?.result?.message || "未能确认提示词优化请求，原输入未改动" };
      }
      const readOpt = () => this.deps.callJson<Opt>("/api/read/promptOptimization", { requestId }, { signal: params.signal });
      const result = env.result ? await this.pollWhilePending(env.result, readOpt, params.signal) : undefined;
      if (result?.state === "cancelled") return { status: "cancelled", requestId };
      const text = typeof result?.text === "string" ? result.text.trim() : "";
      if (result?.state === "completed" && text) {
        const totalTokens =
          typeof result.totalTokens === "number" && Number.isFinite(result.totalTokens) && result.totalTokens > 0 ? result.totalTokens : undefined;
        return { status: "completed", requestId, text, ...(totalTokens !== undefined ? { totalTokens } : {}) };
      }
      return { status: "failed", requestId, message: result?.message || "提示词优化失败，原输入未改动" };
    } catch (error) {
      return params.signal?.aborted
        ? { status: "cancelled", requestId }
        : { status: "failed", requestId, message: toApiError(error, "提示词优化失败，原输入未改动").message };
    }
  };

  cancelPromptOptimization = async (requestId: string): Promise<void> => {
    if (!requestId) return;
    const key = createIdempotencyKey(this.deps.transport);
    await this.deps.transport.requestJson("/api/action/cancelPromptOptimize", { requestId }, { idempotencyKey: key }).catch(() => {});
  };

  // 按 6072e9be6 恢复（LP-0463 / LP-0464）：旧位置 assets/harness/features/composer/claude-usage.js:622-644,1086-1224
  // 原始读取接口：严格校验 ok/backend/instanceId，响应无效分别抛出「额度详情响应无效」或「额度响应无效」，鉴权失效清除缓存并向上透传错误，不吞错。
  fetchQuotaUsageRaw = async (params: LoadQuotaParams): Promise<Record<string, unknown>> => {
    const { backend, instanceId, threadId, includeLocal, manualRefresh, verifyAccount, signal } = params;
    const cacheKey = `${backend}:${instanceId}`;
    const body = { backend, instanceId, ...compactFields({ threadId, includeLocal, manualRefresh, verifyAccount }) };
    try {
      const res = await this.deps.transport.requestJson<Record<string, unknown>>("/api/read/claudeUsage", body, {
        signal,
        resourcePriority: "background",
      });
      if (res?.ok !== true || res.backend !== backend || res.instanceId !== instanceId) {
        throw new Error(backend === "claude" && includeLocal ? "额度详情响应无效" : "额度响应无效");
      }
      return res;
    } catch (rawError) {
      const err = toApiError(rawError, "额度请求失败");
      if (err.code === 401 || err.code === 403 || err.code === 424 || err.backendAuthRequired === true) {
        this.quotaCache.delete(cacheKey);
      }
      throw rawError;
    }
  };

  // 按 6072e9be6 恢复（LP-0350）：旧位置 assets/harness/features/composer/claude-usage.js:141-147,230-240,1175；
  // 60 秒新鲜期内同实例缓存直接复用不重复发 /api/read/claudeUsage；Claude 收到新有效 usage 且未返回 profile 时不沿用旧 profile.subscriptionType。
  loadQuotaUsage = async (params: LoadQuotaParams): Promise<QuotaUsageSnapshot | null> => {
    const { backend, instanceId } = params;
    const cacheKey = `${backend}:${instanceId}`;
    const existing = this.quotaCache.get(cacheKey) ?? null;
    if (
      !params.manualRefresh &&
      !params.includeLocal &&
      !params.verifyAccount &&
      existing &&
      !existing.refreshing &&
      !existing.failure &&
      existing.usage &&
      this.now() - existing.checkedAt < 60_000
    ) {
      return existing;
    }
    try {
      const res = await this.fetchQuotaUsageRaw(params);
      const prev = this.quotaCache.get(cacheKey) ?? null;
      const incomingScope = typeof res.accountScope === "string" && res.accountScope.trim() ? res.accountScope.trim() : null;
      const changed = res.invalidate === true || (incomingScope !== null && prev?.accountScope !== null && prev?.accountScope !== incomingScope);
      const cs = (res.cacheStatus ?? null) as {
        readonly refreshing?: boolean;
        readonly retryAfterMs?: number | null;
        readonly error?: { readonly kind?: string; readonly message?: string } | null;
      } | null;
      const keep = <T>(v: T | null | undefined, p: T | null): T | null => v ?? (changed ? null : p);
      const incomingUsage = (res.usage as Readonly<Record<string, unknown>> | null) ?? null;
      const incomingProfile = (res.profile as Readonly<Record<string, unknown>> | null) ?? null;
      const resolvedProfile = incomingProfile ?? (backend === "claude" && incomingUsage ? null : keep(incomingProfile, prev?.profile ?? null));
      const failure = typeof cs?.error?.message === "string" && cs.error.message ? { kind: cs.error.kind, message: cs.error.message } : null;
      const rawRetryAfter = cs?.retryAfterMs;
      // 按 6072e9be6 恢复（LP-0251）：旧位置 assets/harness/features/composer/claude-usage.js:134-138
      // 服务端退避时长统一按 [1000, 60000] 向上取整规整，与 useWorkspaceRootAux 调度口径保持一致。
      const retryAfterMs =
        typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
          ? Math.max(1_000, Math.min(60_000, Math.ceil(rawRetryAfter)))
          : null;
      const next: QuotaUsageSnapshot = {
        backend,
        instanceId,
        accountScope: keep(incomingScope, prev?.accountScope ?? null),
        usage: keep(incomingUsage, prev?.usage ?? null),
        profile: resolvedProfile,
        refreshing: res.refreshing === true || cs?.refreshing === true,
        retryAfterMs,
        checkedAt: this.now(),
        historical: false,
        failure,
      };
      this.quotaCache.set(cacheKey, next);
      return next;
    } catch (rawError) {
      const err = toApiError(rawError, "额度请求失败");
      if (err.code === 401 || err.code === 403 || err.code === 424 || err.backendAuthRequired === true) {
        this.quotaCache.delete(cacheKey);
        return null;
      }
      const prev = this.quotaCache.get(cacheKey) ?? null;
      if (!prev) return null;
      const degraded: QuotaUsageSnapshot = {
        ...prev,
        refreshing: false,
        historical: true,
        failure: { kind: "request_failed", message: err.message || "额度请求失败" },
      };
      this.quotaCache.set(cacheKey, degraded);
      return degraded;
    }
  };

  getCachedQuotaUsage = (backend: "claude" | "antigravity", instanceId: string): QuotaUsageSnapshot | null =>
    this.quotaCache.get(`${backend}:${instanceId}`) ?? null;

  clearCaches = (): void => {
    const touched = new Set([...this.modelCache.keys(), ...this.inFlightModels.keys(), ...this.modelLoadErrors.keys(), ...this.modelRetryAt.keys()]);
    this.modelCache.clear();
    for (const slot of this.inFlightModels.values()) slot.controller.abort();
    this.inFlightModels.clear();
    this.modelLoadErrors.clear();
    this.modelRetryAt.clear();
    this.dirtyModels.clear();
    for (const id of touched) removeModelCatalogEntry(this.modelContextKeyOf(id));
    this.skillMemoryCache.clear();
    this.skillFlight.abortAll({ clearHydrating: true });
    this.skillBackoff.clearAll();
    this.skillScopeAliases.clear();
    this.codexGlobalSkills = [];
    this.quotaCache.clear();
  };

  dispose = (): void => {
    this.disposed = true;
    const touched = new Set([...this.modelCache.keys(), ...this.inFlightModels.keys()]);
    this.modelListeners.clear();
    this.modelHydratedListeners.clear();
    this.skillListeners.clear();
    for (const slot of this.inFlightModels.values()) slot.controller.abort();
    this.inFlightModels.clear();
    for (const id of touched) removeModelCatalogEntry(this.modelContextKeyOf(id));
    this.skillFlight.abortAll({ clearHydrating: true });
  };
}

export type ComposerCatalogController = ComposerCatalogControllerRuntime;

export function createComposerCatalogController(options: ComposerCatalogControllerOptions): ComposerCatalogController {
  return new ComposerCatalogControllerRuntime(options);
}
