// Elves 输入区模型：$new 单草稿槽、草稿持久化抽象、/ 与 @ 补全及 Esc 抑制、定时预设、提示词优化与 Claude/AGY 额度窗口模型。
// 零 DOM、零 React 依赖，可由 Node 单测直接导入。

import {
  type ReasoningEffort,
  type ReasoningEffortInput,
  type ReasoningEffortOption,
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_ORDER,
  buildReasoningEffortOptions,
  clampReasoningEffort,
  formatReasoningEffortLabel,
  isGemini4Model,
  isGemini4XhighModel,
  resolveSupportedReasoningEfforts,
} from "../../pages/settings/settingsModel";
import { assignCreationBackend, setCreationInstanceId, setCreationProject } from "../../protocol/composer/creation-state";
import { creationLocationText, threadLocation } from "../../protocol/session/instances";
import type { ComposerAttachmentRef, ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";
import {
  type DraftPersistenceAdapter,
  type DraftPersistenceAdapterOptions,
  type DraftPersistenceBacking,
  type DraftPersistenceBaseline,
  type ExternalDraftStorageSyncResult,
  type FailedInputRecoveryRecord,
  NEW_CHAT_DRAFT_KEY,
  type PersistedDraftRecord,
  appendSmallInputRecoveryToStorage,
  buildDraftContentFingerprint,
  isDraftContentEmpty,
  normalizeDraftGoalModeValue,
  readSmallInputRecoveriesFromStorage,
  removeSmallInputRecoveryFromStorage,
} from "./composerModelHelpers";

export {
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_ORDER,
  buildReasoningEffortOptions,
  clampReasoningEffort,
  formatReasoningEffortLabel,
  isGemini4Model,
  isGemini4XhighModel,
  resolveSupportedReasoningEfforts,
  type ReasoningEffort,
  type ReasoningEffortInput,
  type ReasoningEffortOption,
};

export * from "./composerAutocompleteModel";
export * from "./composerModelHelpers";

/* ---------- 1. $new 单草稿槽、权限下拉枚举与模型/思考深度裁剪 ---------- */

// 用户要求：输入区发送/停止按钮固定 28px 圆形（w-7 h-7 rounded-full），模型菜单宽 250–350px（默认 320px）。
export const COMPOSER_SEND_BUTTON_SIZE_PX = 28;
export const MODEL_SELECT_MENU_WIDTH_PX = 320;

export interface PermissionModeOption {
  readonly value: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly icon?: string;
  readonly description: string;
  readonly elevated?: boolean;
}

// 严格对齐 6072e9be6 assets/harness/permissions.js：
// - 用户要求 Codex 菜单与 App 同名同义，只保留这四项；不新增只读、实例设置或命名配置入口；
// - Claude 菜单只提供 App 的五种模式（5 个 20px Claude 专属图标）；
// - 用户要求 Antigravity 权限菜单去除计划模式、增加无限制模式并参考 Claude 绕过权限的菜单效果与警示色。
export const PERMISSION_MODES_BY_BACKEND: Readonly<Record<ConversationBackend, readonly PermissionModeOption[]>> = Object.freeze({
  codex: Object.freeze([
    Object.freeze({
      value: "auto",
      label: "请求批准",
      icon: "permissionAsk",
      description: "编辑外部文件和使用互联网时始终询问",
    }),
    Object.freeze({
      value: "guardian-approvals",
      label: "帮我批准",
      icon: "shield",
      description: "仅对检测到的风险操作请求批准",
    }),
    Object.freeze({
      value: "full-access",
      label: "完全访问权限",
      shortLabel: "完全访问",
      icon: "permissionFull",
      description: "可不受限制地访问互联网和你电脑上的任何文件",
      elevated: true,
    }),
    Object.freeze({
      value: "configured",
      label: "自定义 (config.toml)",
      shortLabel: "自定义",
      icon: "settings",
      description: "使用 config.toml 中定义的权限",
    }),
  ]),
  claude: Object.freeze([
    Object.freeze({ value: "default", label: "手动", icon: "claudeManual", description: "每次更改前都先询问" }),
    Object.freeze({ value: "acceptEdits", label: "接受编辑", icon: "claudeEdits", description: "自动接受所有文件编辑" }),
    Object.freeze({ value: "plan", label: "计划", icon: "claudePlan", description: "更改前先制定计划" }),
    Object.freeze({ value: "auto", label: "自动", icon: "claudeAuto", description: "由 Claude 处理权限决策" }),
    Object.freeze({
      value: "bypassPermissions",
      label: "绕过权限",
      icon: "claudeBypass",
      description: "接受所有权限请求",
      elevated: true,
    }),
  ]),
  antigravity: Object.freeze([
    Object.freeze({
      value: "default",
      label: "询问确认",
      icon: "claudeManual",
      description: "按权限设置，在编辑与执行命令前询问",
    }),
    Object.freeze({
      value: "accept-edits",
      label: "自动编辑",
      icon: "claudeEdits",
      description: "自动接受工作区文件修改，命令仍需确认",
    }),
    Object.freeze({
      value: "auto",
      label: "自动执行",
      icon: "claudeAuto",
      description: "自动批准文件编辑与安全命令，不可逆操作仍询问",
    }),
    Object.freeze({
      value: "bypassPermissions",
      label: "无限制模式",
      shortLabel: "无限制",
      icon: "claudeBypass",
      description: "自动批准所有权限请求，不再询问",
      elevated: true,
    }),
  ]),
});

export interface ComposerModelCapability {
  readonly id: string;
  readonly model?: string;
  readonly displayName?: string;
  readonly supportedReasoningEfforts?: readonly ReasoningEffortInput[];
  readonly defaultReasoningEffort?: string;
  readonly hidden?: boolean;
  readonly contextWindowTokens?: number;
}

export interface ComposerInstanceCapability {
  readonly instanceId: string;
  readonly backend: ConversationBackend;
  readonly label?: string;
  readonly models: readonly ComposerModelCapability[];
  readonly defaultModelId?: string;
  readonly defaultReasoningEffort?: string;
  readonly supportedPermissionModes?: readonly string[];
  readonly defaultPermissionMode?: string;
  readonly supportsGoalMode?: boolean;
  readonly supportsScheduledSend?: boolean;
  readonly supportsSkills?: boolean;
  readonly allowUltraEffort?: boolean;
  readonly availableSkillNames?: readonly string[];
  readonly availableSkillPaths?: readonly string[];
}

export interface NewChatDraftSlot {
  readonly slotKey: typeof NEW_CHAT_DRAFT_KEY;
  readonly projectId: string | null;
  readonly instanceId: string;
  readonly backend: ConversationBackend;
  readonly text: string;
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly goalMode: boolean;
  readonly scheduledAtMs: number | null;
  readonly compactMode?: boolean;
  readonly modelId: string;
  readonly reasoningEffort: string;
  readonly permissionMode: string;
  readonly queueInsertBeforeIds?: readonly string[] | null;
}

export interface ProjectSkillCatalogSync {
  readonly availableSkillPaths?: readonly string[];
  readonly availableSkillNames?: readonly string[];
  readonly skillPathByName?: Readonly<Record<string, string>>;
}

export function createNewChatDraftSlot(initial: Partial<Omit<NewChatDraftSlot, "slotKey">> = {}): NewChatDraftSlot {
  return {
    slotKey: NEW_CHAT_DRAFT_KEY,
    projectId: initial.projectId ?? null,
    instanceId: initial.instanceId ?? "",
    backend: initial.backend ?? "codex",
    text: initial.text ?? "",
    fileMentions: initial.fileMentions ? initial.fileMentions.map(item => ({ ...item })) : [],
    skills: initial.skills ? initial.skills.map(item => ({ ...item })) : [],
    inlineQuotes: initial.inlineQuotes ? initial.inlineQuotes.map(item => ({ ...item })) : [],
    quotes: initial.quotes ? initial.quotes.map(item => ({ ...item })) : [],
    attachments: initial.attachments ? initial.attachments.map(item => ({ ...item })) : [],
    goalMode: Boolean(initial.goalMode),
    scheduledAtMs:
      typeof initial.scheduledAtMs === "number" && Number.isSafeInteger(initial.scheduledAtMs) && initial.scheduledAtMs > 0 ? initial.scheduledAtMs : null,
    compactMode: Boolean(
      typeof initial.scheduledAtMs === "number" && Number.isSafeInteger(initial.scheduledAtMs) && initial.scheduledAtMs > 0 && initial.compactMode,
    ),
    modelId: initial.modelId ?? "",
    reasoningEffort: initial.reasoningEffort ?? "",
    permissionMode: initial.permissionMode ?? "default",
    ...(initial.queueInsertBeforeIds ? { queueInsertBeforeIds: [...initial.queueInsertBeforeIds] } : {}),
  };
}

function syncSkillChipsWithCatalog(skills: readonly SkillChip[], catalog?: ProjectSkillCatalogSync): SkillChip[] {
  if (!catalog) return skills.map(item => ({ ...item }));
  if (!Array.isArray(catalog.availableSkillPaths) && !Array.isArray(catalog.availableSkillNames)) {
    return skills.map(item => ({ ...item }));
  }
  const pathSet = new Set((catalog.availableSkillPaths ?? []).map(p => p.trim().toLowerCase()).filter(Boolean));
  const nameSet = new Set((catalog.availableSkillNames ?? []).map(n => n.trim().toLowerCase()).filter(Boolean));

  return skills.map(chip => {
    const lowerPath = chip.path.trim().toLowerCase();
    const lowerName = chip.name.trim().toLowerCase();
    if ((lowerPath.length > 0 && pathSet.has(lowerPath)) || (lowerName.length > 0 && nameSet.has(lowerName))) {
      const recoveredPath = chip.path || catalog.skillPathByName?.[chip.name] || catalog.skillPathByName?.[lowerName] || "";
      return { ...chip, path: recoveredPath, unresolved: false };
    }
    return { ...chip, path: "", unresolved: true };
  });
}

export function adaptDraftForProjectSwitch(draft: NewChatDraftSlot, nextProjectId: string | null, skillCatalog?: ProjectSkillCatalogSync): NewChatDraftSlot {
  return {
    ...draft,
    slotKey: NEW_CHAT_DRAFT_KEY,
    projectId: nextProjectId,
    fileMentions: draft.fileMentions.map(item => ({ ...item })),
    skills: syncSkillChipsWithCatalog(draft.skills, skillCatalog),
    inlineQuotes: draft.inlineQuotes.map(item => ({ ...item })),
    quotes: draft.quotes.map(item => ({ ...item })),
    attachments: draft.attachments.map(item => ({ ...item })),
  };
}

// 按 v0.1.3 基线还原（UIP-0205）：会话输入区默认过滤 minimal（Codex 仅列 5 档：轻度/中/高/极高/Max），提示词优化等需沿用目录的入口可显式传 allowMinimal: true。
export function resolveComposerReasoningEffortOptions(
  model: ComposerModelCapability | null | undefined,
  options: { readonly allowUltra?: boolean; readonly allowMinimal?: boolean } = {},
): ReasoningEffortOption[] {
  const modelId = model?.id ?? "";
  const supported = resolveSupportedReasoningEfforts(modelId, model?.supportedReasoningEfforts);
  const filtered = supported.filter(level => {
    const normalized = level.trim().toLowerCase();
    if (options.allowMinimal !== true && normalized === "minimal") return false;
    if (options.allowUltra === false && normalized === "ultra") return false;
    return true;
  });
  return filtered.map(value => ({ value, label: formatReasoningEffortLabel(value) }));
}

export function adaptDraftForInstanceSwitch(draft: NewChatDraftSlot, target: ComposerInstanceCapability): NewChatDraftSlot {
  const visibleModels = target.models.filter(m => m.hidden !== true);
  const matchedModel = visibleModels.find(m => m.id === draft.modelId) ?? null;
  const defaultModel = (target.defaultModelId ? visibleModels.find(m => m.id === target.defaultModelId) : null) ?? visibleModels[0] ?? null;
  const resolvedModel = matchedModel ?? defaultModel;
  const nextModelId = resolvedModel?.id ?? "";

  const availableEfforts = resolvedModel
    ? resolveComposerReasoningEffortOptions(resolvedModel, { allowUltra: target.allowUltraEffort !== false }).map(opt => opt.value)
    : [];
  const preferredEffort = draft.reasoningEffort || resolvedModel?.defaultReasoningEffort || target.defaultReasoningEffort || "";
  const nextReasoningEffort =
    resolvedModel && availableEfforts.length > 0 ? clampReasoningEffort(resolvedModel.id, preferredEffort || availableEfforts[0] || "", availableEfforts) : "";

  const backendModes = PERMISSION_MODES_BY_BACKEND[target.backend].map(item => item.value);
  const allowedModes = target.supportedPermissionModes?.length ? target.supportedPermissionModes : backendModes;
  const nextPermissionMode = allowedModes.includes(draft.permissionMode)
    ? draft.permissionMode
    : (target.defaultPermissionMode ?? allowedModes[0] ?? "default");

  const nextSkills =
    target.supportsSkills === false
      ? []
      : syncSkillChipsWithCatalog(
          draft.skills,
          target.availableSkillPaths || target.availableSkillNames
            ? { availableSkillPaths: target.availableSkillPaths, availableSkillNames: target.availableSkillNames }
            : undefined,
        );

  return {
    ...draft,
    slotKey: NEW_CHAT_DRAFT_KEY,
    instanceId: target.instanceId,
    backend: target.backend,
    fileMentions: draft.fileMentions.map(item => ({ ...item })),
    skills: nextSkills,
    inlineQuotes: draft.inlineQuotes.map(item => ({ ...item })),
    quotes: draft.quotes.map(item => ({ ...item })),
    attachments: draft.attachments.map(item => ({ ...item })),
    goalMode: target.supportsGoalMode === false ? false : draft.goalMode,
    scheduledAtMs: target.supportsScheduledSend === false ? null : draft.scheduledAtMs,
    modelId: nextModelId,
    reasoningEffort: nextReasoningEffort,
    permissionMode: nextPermissionMode,
  };
}

export interface SessionTokenUsageMetrics {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly contextUsedTokens?: number;
  readonly contextWindowTokens?: number;
  readonly wallClockDurationMs?: number;
  readonly tokensPerSecond?: number;
}

export function formatTokenUsageSummary(metrics: SessionTokenUsageMetrics | null | undefined): {
  readonly percentUsed: number | null;
  readonly compactLabel: string;
  readonly speedLabel: string;
} {
  if (!metrics) return { percentUsed: null, compactLabel: "上下文", speedLabel: "—" };
  const used = typeof metrics.contextUsedTokens === "number" && Number.isFinite(metrics.contextUsedTokens) ? Math.max(0, metrics.contextUsedTokens) : null;
  const windowSize =
    typeof metrics.contextWindowTokens === "number" && Number.isFinite(metrics.contextWindowTokens) && metrics.contextWindowTokens > 0
      ? metrics.contextWindowTokens
      : null;
  const percentUsed = used !== null && windowSize !== null ? Math.min(100, Math.round((used / windowSize) * 100)) : null;

  let speed =
    typeof metrics.tokensPerSecond === "number" && Number.isFinite(metrics.tokensPerSecond) && metrics.tokensPerSecond > 0 ? metrics.tokensPerSecond : null;
  if (
    speed === null &&
    typeof metrics.outputTokens === "number" &&
    metrics.outputTokens > 0 &&
    typeof metrics.wallClockDurationMs === "number" &&
    metrics.wallClockDurationMs > 0
  ) {
    speed = metrics.outputTokens / (metrics.wallClockDurationMs / 1000);
  }

  return {
    percentUsed,
    compactLabel: percentUsed !== null ? `${percentUsed}%` : "上下文",
    speedLabel: speed !== null ? `${speed.toFixed(1)} tok/s` : "—",
  };
}

/* ---------- 2. 草稿与失败输入持久化适配器（IndexedDB / LocalStorage 抽象 + $new 单槽） ---------- */

/**
 * 剥离 PersistedDraftRecord 的持久化元数据（key / scope / updatedAtMs），仅保留草稿业务字段。
 * 防止 loadDraft() 返回的 key: threadId 混入 React state 或经 props 展开覆盖 ConversationPane 的 React key 导致切会话卸载丢焦点。（fix4 G1-B）
 */
export function stripPersistedDraftMeta<T extends Readonly<Record<string, unknown>>>(loaded: T): Omit<T, "key" | "scope" | "updatedAtMs"> {
  const { key: _key, scope: _scope, updatedAtMs: _updatedAtMs, ...rest } = loaded;
  return rest;
}

const EMPTY_DRAFT_PERSIST_FINGERPRINT = "__EMPTY__";

interface DraftAdapterCacheMaps {
  readonly lastPersistedByStorageKey: Map<string, { readonly fingerprint: string; readonly record: PersistedDraftRecord | null }>;
  readonly inFlightWriteByStorageKey: Map<
    string,
    { readonly opSeq: number; readonly fingerprint: string; readonly updatedAtMs: number; readonly record: PersistedDraftRecord }
  >;
  readonly nextWriteSeq: (storageKey: string) => number;
}

// 用户要求（AC-R2-09）：多窗口/多标签页共享 localStorage 草稿时，响应跨窗 storage 事件及时失效或同步内存缓存，
// 确保切入会话 peekDraftSync 绝不命中过期旧缓存，并保护本页正在执行的 inFlight 写入不被误清。
function applyExternalDraftStorageInvalidation(
  namespace: string,
  maps: DraftAdapterCacheMaps,
  changedKey: string | null,
  newValue?: string | null,
  currentScope?: string | null,
): ExternalDraftStorageSyncResult {
  if (changedKey === null) {
    for (const storageKey of [...maps.lastPersistedByStorageKey.keys()]) {
      if (!maps.inFlightWriteByStorageKey.has(storageKey)) {
        maps.lastPersistedByStorageKey.delete(storageKey);
        maps.nextWriteSeq(storageKey);
      }
    }
    return { affected: true, clearedAll: true, record: null };
  }
  const draftPrefix = `${namespace}:draft:`;
  if (typeof changedKey !== "string" || !changedKey.startsWith(draftPrefix)) {
    return { affected: false };
  }
  if (maps.inFlightWriteByStorageKey.has(changedKey)) {
    return { affected: false };
  }
  maps.nextWriteSeq(changedKey);
  let parsedRecord: PersistedDraftRecord | null = null;
  if (typeof newValue === "string" && newValue.length > 0) {
    try {
      const candidate = JSON.parse(newValue) as PersistedDraftRecord;
      if (candidate && typeof candidate.text === "string") {
        parsedRecord = candidate;
        const fp = isDraftContentEmpty(candidate) ? EMPTY_DRAFT_PERSIST_FINGERPRINT : buildDraftContentFingerprint(candidate);
        maps.lastPersistedByStorageKey.set(changedKey, { fingerprint: fp, record: candidate });
      } else {
        maps.lastPersistedByStorageKey.delete(changedKey);
      }
    } catch {
      maps.lastPersistedByStorageKey.delete(changedKey);
    }
  } else {
    maps.lastPersistedByStorageKey.delete(changedKey);
  }
  const normalizedScope = typeof currentScope === "string" && currentScope.trim() ? currentScope.trim() : "";
  if (normalizedScope) {
    const scopePrefix = `${namespace}:draft:${normalizedScope}:`;
    if (changedKey.startsWith(scopePrefix)) {
      return {
        affected: true,
        scope: normalizedScope,
        key: changedKey.slice(scopePrefix.length),
        record: parsedRecord,
      };
    }
  }
  if (parsedRecord && typeof parsedRecord.scope === "string" && typeof parsedRecord.key === "string") {
    return {
      affected: true,
      scope: parsedRecord.scope,
      key: parsedRecord.key,
      record: parsedRecord,
    };
  }
  return { affected: true, record: parsedRecord };
}

/** 判定当前窗口在收到跨窗口 storage 草稿变更后，是否应将当前展示会话输入框自动同步为最新跨窗口状态。 */
export function shouldApplyExternalDraftSync(params: {
  readonly authenticated: boolean;
  readonly currentDraftKey: string;
  readonly event: { readonly clearedAll: boolean; readonly draftKey: string | null };
  readonly isDirty: boolean;
  readonly isComposing: boolean;
  readonly isEditorFocused: boolean;
  readonly isInlineEditing: boolean;
  readonly isEditingQueued: boolean;
}): boolean {
  if (!params.authenticated) return false;
  if (!params.event.clearedAll && params.event.draftKey !== params.currentDraftKey) return false;
  if (params.isDirty || params.isComposing || params.isInlineEditing || params.isEditingQueued || params.isEditorFocused) {
    return false;
  }
  return true;
}

function createFailedRecoveryPersistenceMethods(params: {
  readonly backing: DraftPersistenceBacking;
  readonly options: DraftPersistenceAdapterOptions;
  readonly resolveDraftKey: (threadId: string | null | undefined) => string;
  readonly recoveryStorageKey: (scope: string) => string;
}): Pick<DraftPersistenceAdapter, "saveFailedRecovery" | "listFailedRecoveries" | "removeFailedRecovery"> {
  const { backing, options, resolveDraftKey, recoveryStorageKey } = params;
  const readRecoveries = async (scope: string): Promise<FailedInputRecoveryRecord[]> => {
    try {
      const raw = await backing.get(recoveryStorageKey(scope));
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  return {
    async saveFailedRecovery(input) {
      const scope = input.scope || "default";
      const list = await readRecoveries(scope);
      const record: FailedInputRecoveryRecord = {
        ...input,
        key: resolveDraftKey(input.key),
        scope,
        createdAtMs: Date.now(),
      };
      const next = [...list.filter(item => item.id !== record.id), record].slice(-20);
      try {
        await backing.set(recoveryStorageKey(scope), JSON.stringify(next));
        return record;
      } catch (error) {
        if (options.sessionStorage) {
          const fallback: FailedInputRecoveryRecord = { ...record, sessionRecovery: true };
          const saved = appendSmallInputRecoveryToStorage(options.sessionStorage, fallback, options.getDeviceId?.() ?? "");
          if (saved) return fallback;
        }
        throw error;
      }
    },
    async listFailedRecoveries(scope, threadId) {
      const normalizedScope = scope || "default";
      const list = (await readRecoveries(normalizedScope)).filter(item => item.recoveryReason !== "queue-edit-ended");
      const legacy = options.sessionStorage ? readSmallInputRecoveriesFromStorage(options.sessionStorage, normalizedScope, options.getDeviceId?.() ?? "") : [];
      const targetKey = threadId === undefined ? undefined : resolveDraftKey(threadId);
      const merged: FailedInputRecoveryRecord[] = targetKey === undefined ? [...list] : list.filter(item => item.key === targetKey);
      if (legacy.length > 0) {
        const seen = new Set(merged.map(item => item.id));
        for (const item of legacy) {
          if (seen.has(item.id) || item.recoveryReason === "queue-edit-ended") continue;
          if (targetKey !== undefined && item.key !== targetKey) continue;
          seen.add(item.id);
          merged.push(item);
        }
      }
      return merged;
    },
    async removeFailedRecovery(scope, recoveryId) {
      const normalizedScope = scope || "default";
      if (options.sessionStorage) {
        removeSmallInputRecoveryFromStorage(options.sessionStorage, recoveryId);
      }
      const list = await readRecoveries(normalizedScope);
      const next = list.filter(item => item.id !== recoveryId);
      if (next.length === 0) await backing.remove(recoveryStorageKey(normalizedScope));
      else await backing.set(recoveryStorageKey(normalizedScope), JSON.stringify(next));
    },
  };
}

/** 创建支持异步 IndexedDB / 同步 localStorage 后端的草稿与失败输入持久化适配器（新建会话强制归并至单一 $new 槽）。 */
export function createDraftPersistenceAdapter(
  backing: DraftPersistenceBacking,
  namespace = "elves:drafts:v2",
  options: DraftPersistenceAdapterOptions = {},
): DraftPersistenceAdapter {
  const resolveDraftKey = (threadId: string | null | undefined): string => {
    const trimmed = typeof threadId === "string" ? threadId.trim() : "";
    if (!trimmed || trimmed === NEW_CHAT_DRAFT_KEY || trimmed.startsWith("$new:")) {
      return NEW_CHAT_DRAFT_KEY;
    }
    return trimmed;
  };

  const draftStorageKey = (scope: string, key: string) => `${namespace}:draft:${scope || "default"}:${key}`;
  const recoveryStorageKey = (scope: string) => `${namespace}:recoveries:${scope || "default"}`;
  const lastPersistedByStorageKey = new Map<string, { readonly fingerprint: string; readonly record: PersistedDraftRecord | null }>();
  // 用户要求：点击发送后切换其他会话再返回时，已发送消息对应编辑框必须清空；
  // 记录每个存储键的写入序号与本页在途写入，用于区分“发送前 300ms 防抖残留旧快照”与“发送后的新编辑/他页写入”，
  // 同步拦截旧异步 saveDraft/loadDraft 晚于 deleteDraft 回填缓存。（同步核对 composerController.ts purgeSubmittedDraftPersistence）
  const writeSeqByStorageKey = new Map<string, number>();
  const inFlightWriteByStorageKey = new Map<
    string,
    { readonly opSeq: number; readonly fingerprint: string; readonly updatedAtMs: number; readonly record: PersistedDraftRecord }
  >();
  const getWriteSeq = (storageKey: string): number => writeSeqByStorageKey.get(storageKey) ?? 0;
  const nextWriteSeq = (storageKey: string): number => {
    const seq = getWriteSeq(storageKey) + 1;
    writeSeqByStorageKey.set(storageKey, seq);
    return seq;
  };
  const EMPTY_DRAFT_FINGERPRINT = EMPTY_DRAFT_PERSIST_FINGERPRINT;
  const recoveryMethods = createFailedRecoveryPersistenceMethods({ backing, options, resolveDraftKey, recoveryStorageKey });

  const isOwnedScope = (scope: string): boolean => {
    // 按 6072e9be6 恢复（LP-0141）：旧位置 assets/harness/features/composer/draft-restore.js:203-212
    // 若当前页 sessionStorage["elves-input-owner"] 已归属其他授权，禁止旧授权写回或删除草稿。
    if (!options.sessionStorage) return true;
    const owner = options.sessionStorage.getItem("elves-input-owner");
    return !owner || owner === (scope || "default");
  };

  return {
    resolveDraftKey,
    invalidateFromExternalStorage(changedKey, newValue, currentScope) {
      return applyExternalDraftStorageInvalidation(
        namespace,
        { lastPersistedByStorageKey, inFlightWriteByStorageKey, nextWriteSeq },
        changedKey,
        newValue,
        currentScope,
      );
    },
    peekDraftSync(scope, threadId) {
      const key = resolveDraftKey(threadId);
      const storageKey = draftStorageKey(scope, key);
      const cached = lastPersistedByStorageKey.get(storageKey);
      if (cached !== undefined) {
        return { hit: true, record: cached.record };
      }
      if (typeof backing.peekSync === "function") {
        try {
          const syncRes = backing.peekSync(storageKey);
          if (syncRes.hit) {
            if (!syncRes.value) {
              lastPersistedByStorageKey.set(storageKey, { fingerprint: EMPTY_DRAFT_FINGERPRINT, record: null });
              return { hit: true, record: null };
            }
            const parsed = JSON.parse(syncRes.value) as PersistedDraftRecord;
            if (!parsed || typeof parsed.text !== "string") return { hit: true, record: null };
            const fp = isDraftContentEmpty(parsed) ? EMPTY_DRAFT_FINGERPRINT : buildDraftContentFingerprint(parsed);
            lastPersistedByStorageKey.set(storageKey, { fingerprint: fp, record: parsed });
            return { hit: true, record: parsed };
          }
        } catch {
          return { hit: false, record: null };
        }
      }
      return { hit: false, record: null };
    },
    captureDraftBaseline(scope, threadId) {
      const normalizedScope = scope || "default";
      const key = resolveDraftKey(threadId);
      const storageKey = draftStorageKey(normalizedScope, key);
      const writeSeq = getWriteSeq(storageKey);
      const inFlight = inFlightWriteByStorageKey.get(storageKey);
      if (inFlight) {
        return {
          scope: normalizedScope,
          key,
          writeSeq,
          hasSnapshot: true,
          storedFingerprint: inFlight.fingerprint,
          storedUpdatedAtMs: inFlight.updatedAtMs,
          storedRecord: inFlight.record,
        };
      }
      const cached = lastPersistedByStorageKey.get(storageKey);
      if (cached && cached.record && cached.fingerprint !== EMPTY_DRAFT_FINGERPRINT) {
        return {
          scope: normalizedScope,
          key,
          writeSeq,
          hasSnapshot: true,
          storedFingerprint: cached.fingerprint,
          storedUpdatedAtMs: cached.record.updatedAtMs,
          storedRecord: cached.record,
        };
      }
      // 缓存未命中时同步采样底层存储，覆盖未在本页加载或写过的外部/他页旧草稿，且不写回内存缓存以保留跨标签空稿保护。
      if (cached === undefined && typeof backing.peekSync === "function") {
        try {
          const syncRes = backing.peekSync(storageKey);
          if (syncRes.hit && syncRes.value) {
            const parsed = JSON.parse(syncRes.value) as PersistedDraftRecord;
            if (parsed && typeof parsed.text === "string" && typeof parsed.updatedAtMs === "number" && Number.isFinite(parsed.updatedAtMs)) {
              const fp = isDraftContentEmpty(parsed) ? EMPTY_DRAFT_FINGERPRINT : buildDraftContentFingerprint(parsed);
              if (fp !== EMPTY_DRAFT_FINGERPRINT) {
                return {
                  scope: normalizedScope,
                  key,
                  writeSeq,
                  hasSnapshot: true,
                  storedFingerprint: fp,
                  storedUpdatedAtMs: parsed.updatedAtMs,
                  storedRecord: parsed,
                };
              }
            }
          }
        } catch {}
      }
      return {
        scope: normalizedScope,
        key,
        writeSeq,
        hasSnapshot: false,
        storedFingerprint: null,
        storedUpdatedAtMs: null,
        storedRecord: null,
      };
    },
    isDraftBaselineUntouched(scope, threadId, baseline) {
      if (!baseline || !baseline.hasSnapshot) return false;
      const normalizedScope = scope || "default";
      const key = resolveDraftKey(threadId);
      if (baseline.scope !== normalizedScope || baseline.key !== key) return false;
      return getWriteSeq(draftStorageKey(normalizedScope, key)) === baseline.writeSeq;
    },
    matchesUntouchedDraftBaseline(scope, threadId, stored, baseline) {
      if (!stored || !baseline || !baseline.hasSnapshot || !baseline.storedFingerprint || baseline.storedUpdatedAtMs === null) {
        return false;
      }
      const normalizedScope = scope || "default";
      const key = resolveDraftKey(threadId);
      if (baseline.scope !== normalizedScope || baseline.key !== key) return false;
      if (getWriteSeq(draftStorageKey(normalizedScope, key)) !== baseline.writeSeq) return false;
      return stored.updatedAtMs === baseline.storedUpdatedAtMs && buildDraftContentFingerprint(stored) === baseline.storedFingerprint;
    },
    async saveDraft(scope, threadId, draft, saveOptions) {
      if (!isOwnedScope(scope)) return null;
      const key = resolveDraftKey(threadId);
      const storageKey = draftStorageKey(scope, key);
      const empty = isDraftContentEmpty(draft);
      const nextFingerprint = empty ? EMPTY_DRAFT_FINGERPRINT : buildDraftContentFingerprint(draft);
      const cached = lastPersistedByStorageKey.get(storageKey);
      // 按 6072e9be6 恢复（LP-0127 / LP-0599）：常规自动保存按指纹未改动零写入；显式恢复草稿（force: true）须强制落盘，避免外部清理存储后被内存缓存跳过。
      // 若同键存在在途非空写入，也不得跳过本次清空或更新，防止在途写入完成后覆盖预期状态。
      if (saveOptions?.force !== true && !inFlightWriteByStorageKey.has(storageKey) && cached && cached.fingerprint === nextFingerprint) {
        return cached.record;
      }
      if (empty) {
        // 按 6072e9be6 恢复（LP-0141 C2-0742）：旧位置 assets/harness/features/composer/drafts.js:414-431
        // 切换或卸载时，本页从未加载/编辑过的空稿不得探查或删除另一同 scope 页面已持久化的新稿。
        if (!cached && !inFlightWriteByStorageKey.has(storageKey)) {
          lastPersistedByStorageKey.set(storageKey, { fingerprint: EMPTY_DRAFT_FINGERPRINT, record: null });
          return null;
        }
        const opSeq = nextWriteSeq(storageKey);
        inFlightWriteByStorageKey.delete(storageKey);
        await backing.remove(storageKey);
        if (getWriteSeq(storageKey) === opSeq) {
          lastPersistedByStorageKey.set(storageKey, { fingerprint: EMPTY_DRAFT_FINGERPRINT, record: null });
        }
        return null;
      }
      const normalizedGoalMode = normalizeDraftGoalModeValue(draft.goalMode);
      const updatedAtMs = Date.now();
      const record = {
        ...draft,
        goalMode: normalizedGoalMode,
        key,
        scope: scope || "default",
        updatedAtMs,
      } as unknown as PersistedDraftRecord;
      const opSeq = nextWriteSeq(storageKey);
      inFlightWriteByStorageKey.set(storageKey, { opSeq, fingerprint: nextFingerprint, updatedAtMs, record });
      try {
        await backing.set(storageKey, JSON.stringify(record));
      } finally {
        if (inFlightWriteByStorageKey.get(storageKey)?.opSeq === opSeq) {
          inFlightWriteByStorageKey.delete(storageKey);
        }
      }
      if (getWriteSeq(storageKey) === opSeq) {
        lastPersistedByStorageKey.set(storageKey, { fingerprint: nextFingerprint, record });
      }
      return record;
    },
    async loadDraft(scope, threadId) {
      const key = resolveDraftKey(threadId);
      const storageKey = draftStorageKey(scope, key);
      const startSeq = getWriteSeq(storageKey);
      try {
        const raw = await backing.get(storageKey);
        if (!raw) {
          if (getWriteSeq(storageKey) === startSeq) {
            lastPersistedByStorageKey.set(storageKey, { fingerprint: EMPTY_DRAFT_FINGERPRINT, record: null });
          }
          return null;
        }
        const parsed = JSON.parse(raw) as PersistedDraftRecord;
        if (!parsed || typeof parsed.text !== "string") return null;
        if (getWriteSeq(storageKey) === startSeq) {
          const fp = isDraftContentEmpty(parsed) ? EMPTY_DRAFT_FINGERPRINT : buildDraftContentFingerprint(parsed);
          lastPersistedByStorageKey.set(storageKey, { fingerprint: fp, record: parsed });
        }
        return parsed;
      } catch {
        return null;
      }
    },
    async deleteDraft(scope, threadId) {
      if (!isOwnedScope(scope)) return;
      const key = resolveDraftKey(threadId);
      const storageKey = draftStorageKey(scope, key);
      const opSeq = nextWriteSeq(storageKey);
      inFlightWriteByStorageKey.delete(storageKey);
      await backing.remove(storageKey);
      if (getWriteSeq(storageKey) === opSeq) {
        lastPersistedByStorageKey.set(storageKey, { fingerprint: EMPTY_DRAFT_FINGERPRINT, record: null });
      }
    },
    ...recoveryMethods,
  };
}

// 按 6072e9be6 恢复（LP-0324 / LP-0503）：将 React 新建会话目标实时同步至 protocol/composer/creation-state，保障慢回执 receiptInView 归属一致。
export function syncProtocolCreationTarget(input: {
  readonly projectId?: string | null;
  readonly backend?: string | null;
  readonly instanceId?: string | null;
}): void {
  setCreationProject(input.projectId ?? "");
  const hasExplicitInstance = input.instanceId !== undefined;
  const cleanInstanceId = typeof input.instanceId === "string" ? input.instanceId.trim() : "";
  const derivedBackend = cleanInstanceId.startsWith("claude:")
    ? "claude"
    : cleanInstanceId.startsWith("antigravity:")
      ? "antigravity"
      : cleanInstanceId.startsWith("codex:")
        ? "codex"
        : "";
  const nextBackend = (typeof input.backend === "string" && input.backend.trim()) || derivedBackend || "codex";
  assignCreationBackend(nextBackend);
  setCreationInstanceId(hasExplicitInstance ? cleanInstanceId : nextBackend === "codex" ? "codex:local" : "");
}

function readHeaderText(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

const CREATED_THREAD_TRANSITION_TITLE_MAX_LEN = 80;

export interface CreatedThreadHeaderHandover {
  readonly threadId: string;
  readonly title: string;
  readonly cwd?: string | null;
  readonly backend?: string | null;
  readonly instanceId?: string | null;
  readonly wslDistribution?: string | null;
}

/**
 * 新建会话已受理切入过渡标题（P2 用户确认规则）：
 * - 纯图片/文件附件无文本时统一暂显「新会话」；
 * - 有提交文本时取首个非空行的首句（保留文件名/URL 中的英文句点，仅按中文句末标点或问叹号截句），待服务端真实命名回包后原地替换。
 */
export function deriveCreatedThreadTransitionTitle(rawText: string | null | undefined): string {
  if (typeof rawText !== "string") return "新会话";
  const firstNonEmptyLine = rawText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map(line => line.trim())
    .find(line => line.length > 0);
  if (!firstNonEmptyLine) return "新会话";
  const normalized = firstNonEmptyLine
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return "新会话";
  const sentenceBreakMatch = normalized.match(/[。！？；]|[!?;](?=\s|$)/);
  const firstSentence =
    sentenceBreakMatch && typeof sentenceBreakMatch.index === "number" && sentenceBreakMatch.index > 0
      ? normalized.slice(0, sentenceBreakMatch.index).trim()
      : normalized;
  const candidate = firstSentence || normalized;
  return candidate.length > CREATED_THREAD_TRANSITION_TITLE_MAX_LEN ? `${candidate.slice(0, CREATED_THREAD_TRANSITION_TITLE_MAX_LEN).trimEnd()}…` : candidate;
}

// 按 6072e9be6 恢复（LP-0577）：旧位置 assets/harness/features/conversation/selection.js:450-456 & history.js:943-946
// 切换至无缓存与摘要的已有会话时立即展示「正在打开会话」与「正在读取会话设置…」；
// 新建会话发送已受理切入（createdHandover 命中当前会话）时首帧直显过渡标题与已知项目/WSL 路径，待真实标题返回后原地替换。
export function resolveSelectionHeaderText(input: {
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly summary: Readonly<Record<string, unknown>> | null | undefined;
  readonly activeInstanceId: string;
  readonly instances: readonly unknown[];
  readonly resolvedLocation?: string;
  readonly createdHandover?: CreatedThreadHeaderHandover | null;
}): { readonly title: string; readonly subtitle: string } {
  if (input.creating) {
    return {
      title: "新建会话",
      // 用户要求切换新建会话实例时即时更新顶部本机/WSL 创建说明，与 startNewChat 及 shell.js 保持同步。（LP-0503 按 6072e9be6 恢复）
      subtitle: creationLocationText(input.activeInstanceId, input.instances),
    };
  }
  if (!input.selectedThreadId) {
    return { title: "会话", subtitle: "" };
  }
  const matchedHandover = input.createdHandover && input.createdHandover.threadId === input.selectedThreadId ? input.createdHandover : null;
  const hasLoadedThread = Boolean(input.thread && input.thread.id === input.selectedThreadId);
  const loadedTitle =
    input.thread?.viewKind === "subagent"
      ? readHeaderText(input.thread.agentName) || readHeaderText(input.thread.title) || "子代理"
      : readHeaderText(input.thread?.title);
  const title = loadedTitle || readHeaderText(input.summary?.title) || readHeaderText(matchedHandover?.title) || (hasLoadedThread ? "会话" : "正在打开会话");

  const mergedMeta =
    input.thread || input.summary || matchedHandover
      ? {
          ...(matchedHandover ?? {}),
          ...(input.summary ?? {}),
          ...(input.thread ?? {}),
          wslDistribution:
            readHeaderText(input.thread?.wslDistribution) ||
            readHeaderText(input.summary?.wslDistribution) ||
            readHeaderText(matchedHandover?.wslDistribution) ||
            undefined,
          instanceId:
            readHeaderText(input.thread?.instanceId) || readHeaderText(input.summary?.instanceId) || readHeaderText(matchedHandover?.instanceId) || undefined,
          cwd: readHeaderText(input.thread?.cwd) || readHeaderText(input.summary?.cwd) || readHeaderText(matchedHandover?.cwd) || undefined,
        }
      : null;
  const location =
    readHeaderText(input.resolvedLocation) ||
    threadLocation(mergedMeta, input.instances) ||
    readHeaderText(input.thread?.cwd) ||
    readHeaderText(input.summary?.cwd) ||
    readHeaderText(matchedHandover?.cwd);
  const subtitle = location || (hasLoadedThread || matchedHandover ? "" : "正在读取会话设置…");
  return { title, subtitle };
}
