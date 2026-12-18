// Elves 输入区目录、定时消息、目标模式、提示词优化与 Claude/AGY 额度控制器（纯 TypeScript，零 React UI 依赖）：
// 从 composerController.ts 拆出独立职责，保证单文件规模紧凑并保持完整向后兼容导出。

import { filterModelUltraReasoningEfforts } from "../../protocol/composer/catalog-resource";
import { catalogWithinMaxAge } from "../../protocol/composer/skill-catalog";
import { awaitWithAbort } from "../../protocol/core/util";
import type { ComposerModelCapability, ConversationBackend } from "../conversation/conversationModel";
import { resolveComposerReasoningEffortOptions } from "../conversation/conversationModel";
import type { BaseRuntimeControllerOptions, ReceiptEnvelope, ResolvedRuntimeDeps } from "./authController";
import { compactFields, createIdempotencyKey, normalizeReceiptEnvelopeState, resolveRuntimeStores, toApiError } from "./authController";

export interface ModelCatalogSnapshot {
  readonly instanceId: string;
  readonly backend: ConversationBackend;
  readonly models: readonly ComposerModelCapability[];
  readonly defaultModel: string;
  readonly defaultReasoningEffort: string;
  readonly ultraReasoningEnabled: boolean;
  readonly fastModeAvailability?: unknown;
  readonly fastModelAliases?: Readonly<Record<string, string>> | null;
  readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
  readonly loadedAt: number;
}

export interface SkillCatalogEntry {
  readonly name: string;
  readonly path: string;
  readonly displayName?: string;
  readonly description?: string;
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
}

export interface FileMentionCandidate {
  readonly path: string;
  readonly name: string;
  readonly isDir: boolean;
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
}

export interface PermissionUpdateResult {
  readonly threadId?: string;
  readonly permissionMode?: string;
  readonly permissionRevision?: number;
  readonly appliesTo?: string;
  readonly permissionPending?: boolean;
  readonly message?: string;
}

export interface LoadModelsParams {
  readonly backend: ConversationBackend;
  readonly instanceId: string;
  readonly threadId?: string;
  readonly forceReload?: boolean;
  readonly includeAvailable?: boolean;
  readonly signal?: AbortSignal;
}

export interface LoadSkillsParams {
  readonly backend: ConversationBackend;
  readonly instanceId?: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly forceReload?: boolean;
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
  const metaMatches = input.threadMeta?.id === threadId;
  if (
    metaMatches &&
    (input.threadMeta?.viewKind === "subagent" ||
      input.threadMeta?.sideThreadClosed === true ||
      input.threadMeta?.sideThreadExpired === true ||
      input.threadMeta?.sideIdleReleased === true)
  ) {
    return null;
  }

  if (input.activeBackend === "claude" || input.activeBackend === "antigravity") {
    if (!metaMatches) return null;
    const confirmedInstanceId = normalizeOptionalToken(input.threadMeta?.instanceId) || instanceId;
    if (!confirmedInstanceId) return null;
    return { backend: input.activeBackend, instanceId: confirmedInstanceId, threadId };
  }

  if (!instanceId) return null;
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

function normalizeMentionRow(raw: unknown): FileMentionCandidate | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const path = typeof o.path === "string" ? o.path.trim() : "";
  if (!path) return null;
  const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : (path.split(/[\\/]/).filter(Boolean).pop() ?? path);
  return { path, name, isDir: o.isDir === true || o.kind === "directory" || o.kind === "dir" };
}

function waitPollDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return awaitWithAbort(
    new Promise<void>(resolve => {
      setTimeout(resolve, ms);
    }),
    signal,
  );
}

class ComposerCatalogControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly opts: ComposerCatalogControllerOptions;
  private readonly modelCache = new Map<string, ModelCatalogSnapshot>();
  private readonly inFlightModels = new Map<string, Promise<ModelCatalogSnapshot>>();
  private readonly dirtyModels = new Set<string>();
  private readonly modelListeners = new Set<(instanceId: string | null, hard: boolean) => void>();
  private readonly skillCache = new Map<string, SkillCatalogSnapshot>();
  private readonly inFlightSkills = new Map<string, Promise<SkillCatalogSnapshot>>();
  private codexGlobalSkills: readonly SkillCatalogEntry[] = [];
  private readonly quotaCache = new Map<string, QuotaUsageSnapshot>();
  private disposed = false;

  constructor(options: ComposerCatalogControllerOptions) {
    this.opts = options;
    this.deps = resolveRuntimeStores(options);
  }

  private async singleFlightCached<T extends { readonly loadedAt: number }>(
    cache: Map<string, T>,
    inflight: Map<string, Promise<T>>,
    key: string,
    ttlMs: number,
    forceReload: boolean,
    fetcher: () => Promise<{ readonly value: T; readonly cacheable: boolean }>,
  ): Promise<T> {
    const cached = cache.get(key);
    const cacheFresh = cached && catalogWithinMaxAge({ loadedAt: Date.now() - Math.max(0, this.deps.now() - cached.loadedAt) }, ttlMs);
    if (!forceReload && cached && cacheFresh) return cached;
    const existing = inflight.get(key);
    if (existing && !forceReload) return existing;
    const req = fetcher().then(({ value, cacheable }) => {
      // 刷新或切换授权后，旧请求即便最后返回也不能重新填充已失效的目录。
      if (cacheable && inflight.get(key) === req) cache.set(key, value);
      return value;
    });
    inflight.set(key, req);
    try {
      return await req;
    } finally {
      if (inflight.get(key) === req) inflight.delete(key);
    }
  }

  subscribeModelCatalog = (listener: (instanceId: string | null, hard: boolean) => void) => {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  };

  invalidateModelCatalog = (instanceId: string | null = null, hard = true) => {
    // API 设置和可见性按实例生效：只刷新正在展示的目标，其余实例下次打开时再强读。
    const ids = instanceId ? [instanceId] : new Set([...this.modelCache.keys(), ...this.inFlightModels.keys()]);
    for (const id of ids) {
      this.modelCache.delete(id);
      this.inFlightModels.delete(id);
      this.dirtyModels.add(id);
    }
    for (const listener of this.modelListeners) listener(instanceId, hard);
  };

  loadModels = (params: LoadModelsParams): Promise<ModelCatalogSnapshot> => {
    const { backend, instanceId, threadId, signal } = params;
    const dirty = this.dirtyModels.has(instanceId);
    const forceReload = params.forceReload === true || (dirty && !this.inFlightModels.has(instanceId));
    const includeAvailable = dirty || params.includeAvailable === true;
    const ttl = this.opts.modelCacheTtlMs ?? 300_000;
    return this.singleFlightCached(this.modelCache, this.inFlightModels, instanceId, ttl, forceReload, async () => {
      const body = { backend, instanceId, forceReload, includeAvailable, ...compactFields({ threadId }) };
      const res = await this.deps.callJson<Record<string, unknown>>("/api/read/models", body, { signal });
      if (!Array.isArray(res?.data)) throw new Error("模型列表返回格式无效");
      const allowUltra = res.ultraReasoningEnabled !== false;
      const normalizedRaw = (res.data as readonly Record<string, unknown>[]).map(item => {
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
      const value: ModelCatalogSnapshot = {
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
        loadedAt: this.deps.now(),
      };
      return { value, cacheable: res.catalogComplete !== false };
    }).then(snapshot => {
      if (this.modelCache.get(instanceId) === snapshot) this.dirtyModels.delete(instanceId);
      return snapshot;
    });
  };

  resolveReasoningEfforts = (model: ComposerModelCapability | null, allowUltra = true) => resolveComposerReasoningEffortOptions(model, { allowUltra });

  loadPermissions = (instanceId: string, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    this.deps.callJson("/api/settings/permissions", { instanceId }, { signal });

  setThreadPermissionMode = async (threadId: string, instanceId: string, permissionMode: string): Promise<PermissionUpdateResult> => {
    const key = createIdempotencyKey(this.deps.transport);
    const body = { threadId, instanceId, permissionMode };
    const env = await this.deps.callJson<ReceiptEnvelope<PermissionUpdateResult>>("/api/action/setPermissions", body, { idempotencyKey: key });
    const result = env.result ?? {};
    if (result.threadId === threadId && result.permissionMode === permissionMode) {
      const rev = typeof result.permissionRevision === "number" ? { permissionRevision: result.permissionRevision } : {};
      this.deps.liveStore.getState().ingestThreadMeta(threadId, { permissionMode, ...rev, updatedAt: this.deps.now() });
    }
    return result;
  };

  loadSkills = (params: LoadSkillsParams): Promise<SkillCatalogSnapshot> => {
    const { backend, forceReload = false, signal } = params;
    const instanceId = normalizeOptionalToken(params.instanceId);
    const threadId = normalizeOptionalToken(params.threadId);
    const projectId = normalizeOptionalToken(params.projectId);
    const scopeKey = JSON.stringify([backend, instanceId, threadId, projectId]);
    // 用户要求修复 POST /api/read/skills 返回 400（UIP-0067 / UIP-0238 / UIP-0301）：参数不满足后端契约时禁止发请求，Codex 无项目新建态复用已缓存全局 Skills。
    const body = resolveSkillsRequestBody({ backend, instanceId, threadId, projectId, forceReload });
    if (!body) {
      return Promise.resolve({
        scopeKey,
        skills: backend === "codex" ? this.codexGlobalSkills : [],
        loadedAt: this.deps.now(),
      });
    }
    return this.singleFlightCached(this.skillCache, this.inFlightSkills, scopeKey, this.opts.skillCacheTtlMs ?? 300_000, forceReload, async () => {
      type SkillsResp = {
        readonly backend?: string;
        readonly data?: readonly SkillCatalogEntry[];
        readonly nativeCapabilities?: Readonly<Record<string, unknown>>;
      };
      const res = await this.deps.callJson<SkillsResp>("/api/read/skills", body, { signal, resourcePriority: "background" });
      if ((backend === "claude" || backend === "antigravity") && typeof res?.backend === "string" && res.backend !== backend) {
        throw new Error(`${backend === "claude" ? "Claude" : "Antigravity"} Skill 目录与当前实例不匹配`);
      }
      const skills = Array.isArray(res?.data) ? res.data : [];
      if (backend === "codex") {
        this.codexGlobalSkills = extractCodexGlobalSkills(skills);
      }
      const value = { scopeKey, skills, nativeCapabilities: res?.nativeCapabilities, loadedAt: this.deps.now() };
      return { value, cacheable: true };
    });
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
    readonly signal?: AbortSignal;
  }): Promise<PromptOptimizationOutcome> => {
    const requestId = createIdempotencyKey(this.deps.transport);
    type Opt = { readonly state?: string; readonly text?: string; readonly message?: string; readonly errorCode?: string };
    try {
      const body = { input: params.input, ...(params.recentContext !== undefined ? { recentContext: params.recentContext } : {}) };
      const firstEnv = await this.deps.callJson<ReceiptEnvelope<Opt>>("/api/action/optimizePrompt", body, { idempotencyKey: requestId, signal: params.signal });
      const pollEnv = () => this.deps.callJson<ReceiptEnvelope<Opt>>(`/api/receipts/${encodeURIComponent(requestId)}`, undefined, { signal: params.signal });
      const env = await this.pollWhilePending(firstEnv, pollEnv, params.signal);
      if (env?.state !== "completed") {
        if (env?.result?.errorCode === "model_required") return { status: "model_required", requestId, message: env.result.message };
        return { status: "failed", requestId, message: env?.result?.message ?? "提示词优化请求未确认" };
      }
      const readOpt = () => this.deps.callJson<Opt>("/api/read/promptOptimization", { requestId }, { signal: params.signal });
      const result = env.result ? await this.pollWhilePending(env.result, readOpt, params.signal) : undefined;
      if (result?.state === "cancelled") return { status: "cancelled", requestId };
      const text = typeof result?.text === "string" ? result.text.trim() : "";
      if (result?.state === "completed" && text) return { status: "completed", requestId, text };
      return { status: "failed", requestId, message: result?.message ?? "提示词优化失败，原输入未改动" };
    } catch (error) {
      return params.signal?.aborted
        ? { status: "cancelled", requestId }
        : { status: "failed", requestId, message: toApiError(error, "提示词优化失败").message };
    }
  };

  cancelPromptOptimization = async (requestId: string): Promise<void> => {
    if (!requestId) return;
    const key = createIdempotencyKey(this.deps.transport);
    await this.deps.transport.requestJson("/api/action/cancelPromptOptimize", { requestId }, { idempotencyKey: key }).catch(() => {});
  };

  loadQuotaUsage = async (params: LoadQuotaParams): Promise<QuotaUsageSnapshot | null> => {
    const { backend, instanceId, threadId, includeLocal, manualRefresh, verifyAccount, signal } = params;
    const cacheKey = `${backend}:${instanceId}`;
    try {
      const body = { backend, instanceId, ...compactFields({ threadId, includeLocal, manualRefresh, verifyAccount }) };
      const res = await this.deps.transport.requestJson<Record<string, unknown>>("/api/read/claudeUsage", body, { signal, resourcePriority: "background" });
      if (res?.ok !== true || res.backend !== backend || res.instanceId !== instanceId) return this.quotaCache.get(cacheKey) ?? null;
      const prev = this.quotaCache.get(cacheKey) ?? null;
      const incomingScope = typeof res.accountScope === "string" && res.accountScope.trim() ? res.accountScope.trim() : null;
      const changed = res.invalidate === true || (incomingScope !== null && prev?.accountScope !== null && prev?.accountScope !== incomingScope);
      const cs = (res.cacheStatus ?? null) as { readonly refreshing?: boolean; readonly retryAfterMs?: number | null } | null;
      const keep = <T>(v: T | null | undefined, p: T | null): T | null => v ?? (changed ? null : p);
      const next: QuotaUsageSnapshot = {
        backend,
        instanceId,
        accountScope: keep(incomingScope, prev?.accountScope ?? null),
        usage: keep(res.usage as Readonly<Record<string, unknown>> | null, prev?.usage ?? null),
        profile: keep(res.profile as Readonly<Record<string, unknown>> | null, prev?.profile ?? null),
        refreshing: res.refreshing === true || cs?.refreshing === true,
        retryAfterMs: typeof cs?.retryAfterMs === "number" ? cs.retryAfterMs : null,
        checkedAt: this.deps.now(),
      };
      this.quotaCache.set(cacheKey, next);
      return next;
    } catch (rawError) {
      const err = toApiError(rawError);
      if (err.code === 401 || err.code === 403 || err.code === 424 || err.backendAuthRequired === true) {
        this.quotaCache.delete(cacheKey);
        return null;
      }
      return this.quotaCache.get(cacheKey) ?? null;
    }
  };

  getCachedQuotaUsage = (backend: "claude" | "antigravity", instanceId: string): QuotaUsageSnapshot | null =>
    this.quotaCache.get(`${backend}:${instanceId}`) ?? null;

  clearCaches = (): void => {
    this.modelCache.clear();
    this.inFlightModels.clear();
    this.dirtyModels.clear();
    this.skillCache.clear();
    this.codexGlobalSkills = [];
    this.quotaCache.clear();
  };

  dispose = (): void => {
    this.disposed = true;
    this.modelListeners.clear();
    this.inFlightModels.clear();
    this.inFlightSkills.clear();
  };
}

export type ComposerCatalogController = ComposerCatalogControllerRuntime;

export function createComposerCatalogController(options: ComposerCatalogControllerOptions): ComposerCatalogController {
  return new ComposerCatalogControllerRuntime(options);
}
