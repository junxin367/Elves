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
import type { ComposerAttachmentRef, ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";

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

/* ---------- 1. $new 单草稿槽、权限下拉枚举与模型/思考深度裁剪 ---------- */

// 用户要求对齐 Codex App：新建会话使用全局单一草稿槽位 "$new"，切换项目或切换实例不拆分丢失草稿。
export const NEW_CHAT_DRAFT_KEY = "$new";

// 用户要求：输入区发送/停止按钮固定 28px 圆形（w-7 h-7 rounded-full），模型菜单宽 250–350px（默认 320px）。
export const COMPOSER_SEND_BUTTON_SIZE_PX = 28;
export const MODEL_SELECT_MENU_WIDTH_PX = 320;

export interface PermissionModeOption {
  readonly value: string;
  readonly label: string;
  readonly description: string;
  readonly elevated?: boolean;
}

export const PERMISSION_MODES_BY_BACKEND: Readonly<Record<ConversationBackend, readonly PermissionModeOption[]>> = Object.freeze({
  codex: Object.freeze([
    Object.freeze({ value: "default", label: "默认确认", description: "执行命令或修改外部状态前询问确认" }),
    Object.freeze({ value: "full-auto", label: "工作区自动", description: "工作区内编辑与常见命令自动执行" }),
    Object.freeze({ value: "read-only", label: "只读模式", description: "仅允许浏览与分析，禁止写入文件或执行变更命令" }),
  ]),
  claude: Object.freeze([
    Object.freeze({ value: "default", label: "询问确认", description: "写入文件与运行工具前请求确认" }),
    Object.freeze({ value: "acceptEdits", label: "自动编辑", description: "自动接受文件修改，命令执行仍询问确认" }),
    Object.freeze({ value: "plan", label: "计划模式", description: "先输出执行计划，批准后再实施修改" }),
    Object.freeze({ value: "bypassPermissions", label: "绕过权限", description: "跳过审批提示直接执行所有工具操作", elevated: true }),
  ]),
  antigravity: Object.freeze([
    Object.freeze({ value: "default", label: "询问确认", description: "敏感操作与文件变更前请求确认" }),
    Object.freeze({ value: "accept-edits", label: "自动编辑", description: "自动应用代码与文件编辑" }),
    Object.freeze({ value: "auto", label: "自动执行", description: "按会话策略自动推进工具调用" }),
    Object.freeze({ value: "bypassPermissions", label: "无限制模式", description: "跳过全部审批直接执行，请谨慎使用", elevated: true }),
  ]),
});

export interface ComposerModelCapability {
  readonly id: string;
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

export function resolveComposerReasoningEffortOptions(
  model: ComposerModelCapability | null | undefined,
  options: { readonly allowUltra?: boolean } = {},
): ReasoningEffortOption[] {
  const modelId = model?.id ?? "";
  const supported = resolveSupportedReasoningEfforts(modelId, model?.supportedReasoningEfforts);
  const filtered = options.allowUltra === false ? supported.filter(level => level !== "ultra") : supported;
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

export interface PersistedDraftRecord {
  readonly key: string;
  readonly scope: string;
  readonly text: string;
  readonly fileMentions: readonly FileMentionChip[];
  readonly skills: readonly SkillChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly quotes: readonly TopQuoteCard[];
  readonly attachments: readonly ComposerAttachmentRef[];
  readonly goalMode: boolean;
  readonly scheduledAtMs: number | null;
  readonly queueInsertBeforeIds?: readonly string[] | null;
  readonly updatedAtMs: number;
}

export interface FailedInputRecoveryRecord {
  readonly id: string;
  readonly key: string;
  readonly scope: string;
  readonly action: "sendMessage" | "editMessage" | "scheduleMessage" | "queuedWithdraw";
  readonly reason?: string;
  readonly draft: Omit<PersistedDraftRecord, "key" | "scope" | "updatedAtMs">;
  readonly createdAtMs: number;
}

export interface DraftPersistenceBacking {
  readonly get: (storageKey: string) => Promise<string | null> | string | null;
  readonly set: (storageKey: string, value: string) => Promise<void> | void;
  readonly remove: (storageKey: string) => Promise<void> | void;
}

export interface DraftPersistenceAdapter {
  readonly resolveDraftKey: (threadId: string | null | undefined) => string;
  readonly saveDraft: (
    scope: string,
    threadId: string | null | undefined,
    draft: Omit<PersistedDraftRecord, "key" | "scope" | "updatedAtMs">,
  ) => Promise<PersistedDraftRecord | null>;
  readonly loadDraft: (scope: string, threadId: string | null | undefined) => Promise<PersistedDraftRecord | null>;
  readonly deleteDraft: (scope: string, threadId: string | null | undefined) => Promise<void>;
  readonly saveFailedRecovery: (record: Omit<FailedInputRecoveryRecord, "createdAtMs">) => Promise<FailedInputRecoveryRecord>;
  readonly listFailedRecoveries: (scope: string, threadId?: string | null) => Promise<FailedInputRecoveryRecord[]>;
  readonly removeFailedRecovery: (scope: string, recoveryId: string) => Promise<void>;
}

export function isDraftContentEmpty(
  draft: Pick<PersistedDraftRecord, "text" | "fileMentions" | "skills" | "inlineQuotes" | "quotes" | "attachments" | "goalMode" | "scheduledAtMs">,
): boolean {
  return !(
    draft.text.trim().length > 0 ||
    draft.fileMentions.length > 0 ||
    draft.skills.length > 0 ||
    draft.inlineQuotes.length > 0 ||
    draft.quotes.length > 0 ||
    draft.attachments.length > 0 ||
    draft.goalMode === true ||
    (typeof draft.scheduledAtMs === "number" && draft.scheduledAtMs > 0)
  );
}

/** 创建支持异步 IndexedDB / 同步 localStorage 后端的草稿与失败输入持久化适配器（新建会话强制归并至单一 $new 槽）。 */
export function createDraftPersistenceAdapter(backing: DraftPersistenceBacking, namespace = "elves:drafts:v2"): DraftPersistenceAdapter {
  const resolveDraftKey = (threadId: string | null | undefined): string => {
    const trimmed = typeof threadId === "string" ? threadId.trim() : "";
    if (!trimmed || trimmed === NEW_CHAT_DRAFT_KEY || trimmed.startsWith("$new:")) {
      return NEW_CHAT_DRAFT_KEY;
    }
    return trimmed;
  };

  const draftStorageKey = (scope: string, key: string) => `${namespace}:draft:${scope || "default"}:${key}`;
  const recoveryStorageKey = (scope: string) => `${namespace}:recoveries:${scope || "default"}`;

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
    resolveDraftKey,
    async saveDraft(scope, threadId, draft) {
      const key = resolveDraftKey(threadId);
      const storageKey = draftStorageKey(scope, key);
      if (isDraftContentEmpty(draft)) {
        await backing.remove(storageKey);
        return null;
      }
      const record: PersistedDraftRecord = {
        ...draft,
        key,
        scope: scope || "default",
        updatedAtMs: Date.now(),
      };
      await backing.set(storageKey, JSON.stringify(record));
      return record;
    },
    async loadDraft(scope, threadId) {
      const key = resolveDraftKey(threadId);
      try {
        const raw = await backing.get(draftStorageKey(scope, key));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as PersistedDraftRecord;
        return parsed && typeof parsed.text === "string" ? parsed : null;
      } catch {
        return null;
      }
    },
    async deleteDraft(scope, threadId) {
      const key = resolveDraftKey(threadId);
      await backing.remove(draftStorageKey(scope, key));
    },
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
      await backing.set(recoveryStorageKey(scope), JSON.stringify(next));
      return record;
    },
    async listFailedRecoveries(scope, threadId) {
      const list = await readRecoveries(scope || "default");
      if (threadId === undefined) return list;
      const targetKey = resolveDraftKey(threadId);
      return list.filter(item => item.key === targetKey);
    },
    async removeFailedRecovery(scope, recoveryId) {
      const normalizedScope = scope || "default";
      const list = await readRecoveries(normalizedScope);
      const next = list.filter(item => item.id !== recoveryId);
      if (next.length === 0) await backing.remove(recoveryStorageKey(normalizedScope));
      else await backing.set(recoveryStorageKey(normalizedScope), JSON.stringify(next));
    },
  };
}
