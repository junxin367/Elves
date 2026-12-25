// Elves 输入区纯草稿/指纹/序列化与会话切换决策辅助函数（由 composerModel.ts 按职责拆分并全量 re-export）。
// 零 DOM、零 React、零协议副作用依赖，可由 Node 单测直接导入。

import type { ComposerAttachmentRef, ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";

// 用户要求对齐 Codex App（方案 B）：新建会话使用全局单一草稿槽位 `$new`，
// 切换项目或切换会话实例时不再按 (实例, 项目) 拆分隔离草稿导致已填写正文与附件消失。（LP-0494 按 6072e9be6 恢复）
export const NEW_CHAT_DRAFT_KEY = "$new";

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
  readonly compactMode?: boolean;
  readonly queueInsertBeforeIds?: readonly string[] | null;
  readonly permissionMode?: string;
  readonly permissionBackend?: ConversationBackend;
  readonly draftFastMode?: boolean;
  readonly updatedAtMs: number;
}

export interface FailedInputRecoveryRecord {
  readonly id: string;
  readonly key: string;
  readonly scope: string;
  readonly action: "sendMessage" | "editMessage" | "scheduleMessage" | "queuedWithdraw";
  readonly reason?: string;
  readonly recoveryReason?: string;
  readonly sessionRecovery?: boolean;
  readonly draft: Omit<PersistedDraftRecord, "key" | "scope" | "updatedAtMs">;
  readonly createdAtMs: number;
}

export interface SmallInputSessionStorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
}

export interface DraftPersistenceAdapterOptions {
  readonly sessionStorage?: SmallInputSessionStorageLike | null;
  readonly getDeviceId?: () => string;
}

// 按 6072e9be6 恢复（LP-0494 / LP-0003）：旧位置 assets/harness/features/composer/drafts.js:339-379 & draft-restore.js:431-442；
// 统一真源：小体量失败恢复记录单条 128 KiB、会话存储总量 256 KiB 上限保护，及旧键 "elves-failed-inputs" 兼容读写与清理。
export const LEGACY_FAILED_INPUTS_KEY = "elves-failed-inputs" as const;
export const SMALL_INPUT_RECORD_LIMIT = 128 * 1024;
export const SMALL_INPUT_TOTAL_LIMIT = 256 * 1024;

export interface LegacyFailedInputEntry {
  readonly id?: string;
  readonly key?: string;
  readonly action?: string;
  readonly reason?: string;
  readonly recoveryReason?: string;
  readonly deviceId?: string;
  readonly recoveryScope?: string;
  readonly scope?: string;
  readonly sessionRecovery?: boolean;
  readonly createdAtMs?: number;
  readonly payload?: { readonly threadId?: string; readonly projectId?: string; readonly backend?: string };
  readonly draft?: {
    readonly text?: unknown;
    readonly skills?: unknown;
    readonly fileMentions?: unknown;
    readonly inlineQuotes?: unknown;
    readonly quotes?: unknown;
    readonly attachments?: unknown;
    readonly goalMode?: unknown;
    readonly scheduledAtMs?: unknown;
    readonly compactMode?: unknown;
    readonly queueInsertBeforeIds?: unknown;
  };
}

export function smallInputStorageRecord(record: unknown): string | null {
  const serialized = JSON.stringify(record);
  return typeof serialized === "string" && serialized.length <= SMALL_INPUT_RECORD_LIMIT ? serialized : null;
}

function isValidOptionalRecoveryList(value: unknown): boolean {
  return value === undefined || Array.isArray(value);
}

function validRecoveryScheduledAt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}

function normalizeLegacyFailedRecoveryAction(action: unknown): FailedInputRecoveryRecord["action"] {
  if (action === "editMessage" || action === "queuedWithdraw" || action === "scheduleMessage") return action;
  if (action === "createScheduledMessage") return "scheduleMessage";
  return "sendMessage";
}

export function readRawLegacyFailedInputsFromStorage(storage: SmallInputSessionStorageLike | null | undefined): LegacyFailedInputEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LEGACY_FAILED_INPUTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as LegacyFailedInputEntry[]) : [];
  } catch {
    return [];
  }
}

export function persistSmallInputRecoveriesToStorage(
  storage: SmallInputSessionStorageLike | null | undefined,
  entries: readonly LegacyFailedInputEntry[],
): void {
  if (!storage) return;
  if (entries.length === 0) {
    storage.removeItem?.(LEGACY_FAILED_INPUTS_KEY);
    return;
  }
  const serialized = JSON.stringify(entries);
  if (serialized.length > SMALL_INPUT_TOTAL_LIMIT) {
    throw Object.assign(new Error("小文字恢复记录已达到会话存储上限。"), { name: "QuotaExceededError" });
  }
  storage.setItem(LEGACY_FAILED_INPUTS_KEY, serialized);
}

function normalizeLegacyFailedRecoveryEntry(entry: LegacyFailedInputEntry, scope: string, deviceId: string): FailedInputRecoveryRecord | null {
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) return null;
  const entryScope = typeof entry.recoveryScope === "string" ? entry.recoveryScope : typeof entry.scope === "string" ? entry.scope : "";
  if (entryScope !== scope) return null;
  if (deviceId && typeof entry.deviceId === "string" && entry.deviceId && entry.deviceId !== deviceId) return null;
  const draft = entry.draft;
  if (
    !draft ||
    typeof draft.text !== "string" ||
    !isValidOptionalRecoveryList(draft.skills) ||
    !isValidOptionalRecoveryList(draft.fileMentions) ||
    !isValidOptionalRecoveryList(draft.inlineQuotes)
  ) {
    return null;
  }
  const resolvedKey =
    (typeof entry.key === "string" && entry.key.trim()) || (typeof entry.payload?.threadId === "string" && entry.payload.threadId.trim()) || NEW_CHAT_DRAFT_KEY;
  return {
    id: entry.id,
    key: resolvedKey,
    scope,
    action: normalizeLegacyFailedRecoveryAction(entry.action),
    reason: typeof entry.reason === "string" ? entry.reason : undefined,
    recoveryReason: typeof entry.recoveryReason === "string" ? entry.recoveryReason : undefined,
    sessionRecovery: entry.sessionRecovery !== false,
    createdAtMs: typeof entry.createdAtMs === "number" && Number.isFinite(entry.createdAtMs) ? entry.createdAtMs : Date.now(),
    draft: {
      text: draft.text,
      fileMentions: Array.isArray(draft.fileMentions) ? ([...draft.fileMentions] as FileMentionChip[]) : [],
      skills: Array.isArray(draft.skills) ? ([...draft.skills] as SkillChip[]) : [],
      inlineQuotes: Array.isArray(draft.inlineQuotes) ? ([...draft.inlineQuotes] as InlineQuoteChip[]) : [],
      quotes: Array.isArray(draft.quotes) ? ([...draft.quotes] as TopQuoteCard[]) : [],
      attachments: Array.isArray(draft.attachments) ? ([...draft.attachments] as ComposerAttachmentRef[]) : [],
      goalMode: draft.goalMode === true,
      scheduledAtMs: validRecoveryScheduledAt(draft.scheduledAtMs),
      ...(draft.compactMode === true && validRecoveryScheduledAt(draft.scheduledAtMs) !== null ? { compactMode: true } : {}),
      ...(Array.isArray(draft.queueInsertBeforeIds) ? { queueInsertBeforeIds: [...(draft.queueInsertBeforeIds as string[])] } : {}),
    },
  };
}

export function readSmallInputRecoveriesFromStorage(
  storage: SmallInputSessionStorageLike | null | undefined,
  scope: string,
  deviceId = "",
): FailedInputRecoveryRecord[] {
  const entries = readRawLegacyFailedInputsFromStorage(storage);
  if (entries.length === 0) return [];
  let droppedLegacy = false;
  const retained: LegacyFailedInputEntry[] = [];
  const matched: FailedInputRecoveryRecord[] = [];
  for (const record of entries) {
    // 用户已明确移除“排队消息已在其他操作中完成”提示，恢复会话存储时只剔除该类历史记录，保留其他作用域的有效记录。（LP-0003 / LP-0494 按 6072e9be6 恢复）
    if (record?.recoveryReason === "queue-edit-ended") {
      droppedLegacy = true;
      continue;
    }
    retained.push(record);
    const normalized = normalizeLegacyFailedRecoveryEntry(record, scope, deviceId);
    if (normalized) matched.push(normalized);
  }
  if (droppedLegacy && storage) {
    try {
      persistSmallInputRecoveriesToStorage(storage, retained);
    } catch {}
  }
  return matched;
}

export function appendSmallInputRecoveryToStorage(
  storage: SmallInputSessionStorageLike | null | undefined,
  record: FailedInputRecoveryRecord,
  deviceId = "",
): boolean {
  if (!storage) return false;
  const entry: LegacyFailedInputEntry = {
    id: record.id,
    key: record.key,
    action: record.action === "editMessage" ? "editMessage" : record.action === "scheduleMessage" ? "createScheduledMessage" : "send",
    reason: record.reason,
    ...(deviceId ? { deviceId } : {}),
    recoveryScope: record.scope,
    scope: record.scope,
    sessionRecovery: true,
    createdAtMs: record.createdAtMs,
    payload: record.key !== NEW_CHAT_DRAFT_KEY ? { threadId: record.key } : {},
    draft: record.draft,
  };
  if (!smallInputStorageRecord(entry)) return false;
  const existing = readRawLegacyFailedInputsFromStorage(storage).filter(item => item?.id !== record.id);
  existing.push(entry);
  persistSmallInputRecoveriesToStorage(storage, existing);
  return true;
}

export function removeSmallInputRecoveryFromStorage(storage: SmallInputSessionStorageLike | null | undefined, recoveryId: string): void {
  if (!storage) return;
  const existing = readRawLegacyFailedInputsFromStorage(storage);
  if (existing.length === 0) return;
  const next = existing.filter(item => item?.id !== recoveryId);
  if (next.length === existing.length) return;
  try {
    persistSmallInputRecoveriesToStorage(storage, next);
  } catch {}
}

export interface DraftPersistenceBacking {
  readonly get: (storageKey: string) => Promise<string | null> | string | null;
  readonly peekSync?: (storageKey: string) => { readonly hit: boolean; readonly value: string | null };
  readonly set: (storageKey: string, value: string) => Promise<void> | void;
  readonly remove: (storageKey: string) => Promise<void> | void;
}

export type DraftGoalModeValue = boolean | string | null;

export type DraftPersistenceSaveInput = Omit<PersistedDraftRecord, "key" | "scope" | "updatedAtMs" | "goalMode"> & {
  readonly goalMode: DraftGoalModeValue;
};

export interface DraftPersistenceBaseline {
  readonly scope: string;
  readonly key: string;
  readonly writeSeq: number;
  readonly hasSnapshot: boolean;
  readonly storedFingerprint: string | null;
  readonly storedUpdatedAtMs: number | null;
  readonly storedRecord: PersistedDraftRecord | null;
}

/** 可随 pending 回执跨页面刷新持久化的轻量基线元数据（不含附件正文等大字段）。 */
export interface PersistedDraftBaselineMeta {
  readonly scope: string;
  readonly key: string;
  readonly hasSnapshot: true;
  readonly storedFingerprint: string;
  readonly storedUpdatedAtMs: number;
}

export function toPersistedDraftBaselineMeta(baseline: DraftPersistenceBaseline | null | undefined): PersistedDraftBaselineMeta | null {
  if (!baseline || !baseline.hasSnapshot || !baseline.storedFingerprint || baseline.storedUpdatedAtMs === null) {
    return null;
  }
  if (!baseline.scope || !baseline.key || !Number.isFinite(baseline.storedUpdatedAtMs)) {
    return null;
  }
  return Object.freeze({
    scope: baseline.scope,
    key: baseline.key,
    hasSnapshot: true,
    storedFingerprint: baseline.storedFingerprint,
    storedUpdatedAtMs: baseline.storedUpdatedAtMs,
  });
}

export function normalizePersistedDraftBaselineMeta(raw: unknown): PersistedDraftBaselineMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.hasSnapshot !== true) return null;
  if (typeof rec.scope !== "string" || !rec.scope.trim()) return null;
  if (typeof rec.key !== "string" || !rec.key.trim()) return null;
  if (typeof rec.storedFingerprint !== "string" || !rec.storedFingerprint) return null;
  if (typeof rec.storedUpdatedAtMs !== "number" || !Number.isFinite(rec.storedUpdatedAtMs)) return null;
  return Object.freeze({
    scope: rec.scope,
    key: rec.key,
    hasSnapshot: true,
    storedFingerprint: rec.storedFingerprint,
    storedUpdatedAtMs: rec.storedUpdatedAtMs,
  });
}

export function persistedDraftBaselineMetaEqual(
  left: PersistedDraftBaselineMeta | null | undefined,
  right: PersistedDraftBaselineMeta | null | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.scope === right.scope &&
    left.key === right.key &&
    left.hasSnapshot === right.hasSnapshot &&
    left.storedFingerprint === right.storedFingerprint &&
    left.storedUpdatedAtMs === right.storedUpdatedAtMs
  );
}

/** 刷新后恢复的基线以 writeSeq=0 为起点；重载后任何新保存都会递增 writeSeq 与 updatedAtMs，避免误删新草稿。 */
export function hydrateDraftBaselineMeta(raw: unknown): DraftPersistenceBaseline | null {
  const meta = normalizePersistedDraftBaselineMeta(raw);
  if (!meta) return null;
  return {
    scope: meta.scope,
    key: meta.key,
    writeSeq: 0,
    hasSnapshot: true,
    storedFingerprint: meta.storedFingerprint,
    storedUpdatedAtMs: meta.storedUpdatedAtMs,
    storedRecord: null,
  };
}

// 用户要求：草稿自动保存须避开输入法组词中间态，并在持续高速输入时按 maxWait 兜底落盘，避免仅靠 300ms 纯防抖全程不保存。
// 同步核对 WorkspaceRootApp.tsx 主面板自动保存与 SideSessionViewParts.tsx useSideSessionDraft。
export const DRAFT_AUTOSAVE_DEBOUNCE_MS = 300;
export const DRAFT_AUTOSAVE_MAX_WAIT_MS = 1000;

export interface DebouncedDraftSaverOptions {
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly isDirty: () => boolean;
  readonly onFlush: () => void;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (timerId: unknown) => void;
}

export interface DebouncedDraftSaver {
  readonly schedule: () => void;
  readonly setComposing: (composing: boolean) => void;
  readonly flush: (options?: { readonly resetComposing?: boolean }) => void;
  readonly cancel: (options?: { readonly resetComposing?: boolean }) => void;
  readonly hasPending: () => boolean;
  readonly isComposing: () => boolean;
}

export function createDebouncedDraftSaver(options: DebouncedDraftSaverOptions): DebouncedDraftSaver {
  const debounceMs = options.debounceMs ?? DRAFT_AUTOSAVE_DEBOUNCE_MS;
  const maxWaitMs = options.maxWaitMs ?? DRAFT_AUTOSAVE_MAX_WAIT_MS;
  const setTimerFn = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimerFn = options.clearTimer ?? (id => clearTimeout(id as ReturnType<typeof setTimeout>));
  let debounceTimer: unknown = null;
  let maxWaitTimer: unknown = null;
  let composing = false;

  const clearTimers = () => {
    if (debounceTimer !== null) {
      clearTimerFn(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimerFn(maxWaitTimer);
      maxWaitTimer = null;
    }
  };

  const runFlush = () => {
    clearTimers();
    options.onFlush();
  };

  const schedule = () => {
    if (composing) {
      clearTimers();
      return;
    }
    if (debounceTimer !== null) {
      clearTimerFn(debounceTimer);
      debounceTimer = null;
    }
    debounceTimer = setTimerFn(() => {
      runFlush();
    }, debounceMs);
    if (maxWaitTimer === null) {
      maxWaitTimer = setTimerFn(() => {
        runFlush();
      }, maxWaitMs);
    }
  };

  return {
    schedule,
    setComposing(next) {
      if (composing === next) return;
      composing = next;
      if (next) {
        clearTimers();
        return;
      }
      if (options.isDirty()) {
        schedule();
      }
    },
    flush(flushOptions) {
      clearTimers();
      if (flushOptions?.resetComposing) {
        composing = false;
      }
      options.onFlush();
    },
    cancel(cancelOptions) {
      clearTimers();
      if (cancelOptions?.resetComposing) {
        composing = false;
      }
    },
    hasPending: () => debounceTimer !== null || maxWaitTimer !== null,
    isComposing: () => composing,
  };
}

export interface ExternalDraftStorageSyncResult {
  readonly affected: boolean;
  readonly clearedAll?: boolean;
  readonly scope?: string;
  readonly key?: string;
  readonly record?: PersistedDraftRecord | null;
}

export interface DraftPersistenceAdapter {
  readonly resolveDraftKey: (threadId: string | null | undefined) => string;
  readonly peekDraftSync?: (scope: string, threadId: string | null | undefined) => { readonly hit: boolean; readonly record: PersistedDraftRecord | null };
  readonly invalidateFromExternalStorage?: (
    changedKey: string | null,
    newValue?: string | null,
    currentScope?: string | null,
  ) => ExternalDraftStorageSyncResult;
  readonly captureDraftBaseline?: (scope: string, threadId: string | null | undefined) => DraftPersistenceBaseline;
  readonly isDraftBaselineUntouched?: (scope: string, threadId: string | null | undefined, baseline: DraftPersistenceBaseline | null | undefined) => boolean;
  readonly matchesUntouchedDraftBaseline?: (
    scope: string,
    threadId: string | null | undefined,
    stored: PersistedDraftRecord | null | undefined,
    baseline: DraftPersistenceBaseline | null | undefined,
  ) => boolean;
  readonly saveDraft: (
    scope: string,
    threadId: string | null | undefined,
    draft: DraftPersistenceSaveInput,
    options?: { readonly force?: boolean },
  ) => Promise<PersistedDraftRecord | null>;
  readonly loadDraft: (scope: string, threadId: string | null | undefined) => Promise<PersistedDraftRecord | null>;
  readonly deleteDraft: (scope: string, threadId: string | null | undefined) => Promise<void>;
  readonly saveFailedRecovery: (record: Omit<FailedInputRecoveryRecord, "createdAtMs">) => Promise<FailedInputRecoveryRecord>;
  readonly listFailedRecoveries: (scope: string, threadId?: string | null) => Promise<FailedInputRecoveryRecord[]>;
  readonly removeFailedRecovery: (scope: string, recoveryId: string) => Promise<void>;
}

export function normalizeDraftGoalModeValue(value: unknown): DraftGoalModeValue {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : false;
  }
  return value === true;
}

// 按 6072e9be6 恢复（LP-0127）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5339-5364 & features/composer/drafts.js:468-482；
// 生成草稿内容稳定指纹，涵盖普通文本、Skill 位置（_offset）、文件提及、行内/块级引用、附件与目标模式（含字符串标识），用于变更判定与未改动零写入保护。
export function buildDraftContentFingerprint(
  draft: Pick<
    DraftPersistenceSaveInput,
    | "text"
    | "fileMentions"
    | "skills"
    | "inlineQuotes"
    | "quotes"
    | "attachments"
    | "goalMode"
    | "scheduledAtMs"
    | "compactMode"
    | "queueInsertBeforeIds"
    | "permissionMode"
    | "permissionBackend"
    | "draftFastMode"
  >,
): string {
  return JSON.stringify({
    text: draft.text,
    fileMentions: draft.fileMentions,
    skills: draft.skills,
    inlineQuotes: draft.inlineQuotes,
    quotes: draft.quotes,
    attachments: draft.attachments,
    goalMode: normalizeDraftGoalModeValue(draft.goalMode),
    scheduledAtMs: typeof draft.scheduledAtMs === "number" && draft.scheduledAtMs > 0 ? draft.scheduledAtMs : null,
    compactMode: Boolean(typeof draft.scheduledAtMs === "number" && draft.scheduledAtMs > 0 && draft.compactMode === true),
    queueInsertBeforeIds: Array.isArray(draft.queueInsertBeforeIds) ? draft.queueInsertBeforeIds : null,
    permissionMode: typeof draft.permissionMode === "string" && draft.permissionMode ? draft.permissionMode : null,
    permissionBackend: draft.permissionBackend ?? null,
    draftFastMode: typeof draft.draftFastMode === "boolean" ? draft.draftFastMode : null,
  });
}

function stripQuoteTransientIds(quotes: readonly TopQuoteCard[] | undefined): readonly Record<string, unknown>[] {
  if (!Array.isArray(quotes)) return [];
  return quotes.map(q => {
    const rec = q as unknown as Record<string, unknown>;
    const { id: _ignoredId, ...rest } = rec;
    return rest;
  });
}

// 按 6072e9be6 恢复（LP-0599）：语义判等忽略 quotes[].id 临时随机标识，且将 goalMode（如 "auto" 与 true）按布尔语义归一化，避免恢复目标草稿误报冲突。
export function areDraftContentsEqual(
  a: Pick<
    DraftPersistenceSaveInput,
    | "text"
    | "fileMentions"
    | "skills"
    | "inlineQuotes"
    | "quotes"
    | "attachments"
    | "goalMode"
    | "scheduledAtMs"
    | "compactMode"
    | "queueInsertBeforeIds"
    | "permissionMode"
    | "permissionBackend"
    | "draftFastMode"
  >,
  b: Pick<
    DraftPersistenceSaveInput,
    | "text"
    | "fileMentions"
    | "skills"
    | "inlineQuotes"
    | "quotes"
    | "attachments"
    | "goalMode"
    | "scheduledAtMs"
    | "compactMode"
    | "queueInsertBeforeIds"
    | "permissionMode"
    | "permissionBackend"
    | "draftFastMode"
  >,
): boolean {
  const norm = (
    draft: Pick<
      DraftPersistenceSaveInput,
      | "text"
      | "fileMentions"
      | "skills"
      | "inlineQuotes"
      | "quotes"
      | "attachments"
      | "goalMode"
      | "scheduledAtMs"
      | "compactMode"
      | "queueInsertBeforeIds"
      | "permissionMode"
      | "permissionBackend"
      | "draftFastMode"
    >,
  ) =>
    JSON.stringify({
      text: draft.text,
      fileMentions: draft.fileMentions,
      skills: draft.skills,
      inlineQuotes: draft.inlineQuotes,
      quotes: stripQuoteTransientIds(draft.quotes),
      attachments: draft.attachments,
      goalMode: Boolean(normalizeDraftGoalModeValue(draft.goalMode)),
      scheduledAtMs: typeof draft.scheduledAtMs === "number" && draft.scheduledAtMs > 0 ? draft.scheduledAtMs : null,
      compactMode: Boolean(typeof draft.scheduledAtMs === "number" && draft.scheduledAtMs > 0 && draft.compactMode === true),
      queueInsertBeforeIds: Array.isArray(draft.queueInsertBeforeIds) ? draft.queueInsertBeforeIds : null,
      permissionMode: typeof draft.permissionMode === "string" && draft.permissionMode ? draft.permissionMode : null,
      permissionBackend: draft.permissionBackend ?? null,
      draftFastMode: typeof draft.draftFastMode === "boolean" ? draft.draftFastMode : null,
    });
  return norm(a) === norm(b);
}

export function isDraftContentEmpty(
  draft: Pick<DraftPersistenceSaveInput, "text" | "fileMentions" | "skills" | "inlineQuotes" | "quotes" | "attachments" | "goalMode" | "scheduledAtMs">,
): boolean {
  const goalActive = typeof draft.goalMode === "string" ? draft.goalMode.trim().length > 0 : draft.goalMode === true;
  return !(
    draft.text.trim().length > 0 ||
    draft.fileMentions.length > 0 ||
    draft.skills.length > 0 ||
    draft.inlineQuotes.length > 0 ||
    draft.quotes.length > 0 ||
    draft.attachments.length > 0 ||
    goalActive ||
    (typeof draft.scheduledAtMs === "number" && draft.scheduledAtMs > 0)
  );
}

// 按 6072e9be6 恢复（LP-0208）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:5106
// 同一会话仅有缓存历史但缺少设置时再次点击补读，不得从磁盘重读并覆写编辑器中未落盘的当前草稿。
export function shouldReloadDraftOnSessionSwitch(isReclickingActiveThread: boolean): boolean {
  return !isReclickingActiveThread;
}

export interface ComposerSendTarget {
  readonly creating: boolean;
  readonly threadId: string | null;
  readonly authEpoch: number;
  readonly authScope: string;
  readonly projectId?: string | null;
  readonly backend?: ConversationBackend;
  readonly instanceId?: string;
}

// 按 6072e9be6 恢复（LP-0314 / LP-0324）：旧位置 scripts/harness-ui-state/07-ownership-deletion-send-recovery.case.mjs:4703-4718 & 20-theme-session-isolation-mobile.case.mjs:3624
// 仅当发送返回时当前授权与编辑器所属目标（新建页含项目/后端/实例）仍与发起发送时完全一致，才清空当前编辑器草稿或自动切入新建会话。
export function isSameComposerSendTarget(sent: ComposerSendTarget, current: ComposerSendTarget): boolean {
  if (
    sent.authEpoch !== current.authEpoch ||
    sent.authScope !== current.authScope ||
    sent.creating !== current.creating ||
    sent.threadId !== current.threadId
  ) {
    return false;
  }
  if (!sent.creating) return true;
  if ((sent.projectId !== undefined || current.projectId !== undefined) && (sent.projectId ?? "") !== (current.projectId ?? "")) {
    return false;
  }
  if ((sent.backend !== undefined || current.backend !== undefined) && sent.backend !== current.backend) {
    return false;
  }
  if ((sent.instanceId !== undefined || current.instanceId !== undefined) && (sent.instanceId ?? "") !== (current.instanceId ?? "")) {
    return false;
  }
  return true;
}

// 按 6072e9be6 恢复（LP-0324）：旧位置 scripts/harness-ui-state/20-theme-session-isolation-mobile.case.mjs:3624 & features/conversation/pending.js
// 慢回执新建完成或首轮失败但已建出 threadId 返回时，若用户切走后又切回原新建页（同项目/同实例），仍自动切入新建会话；停留在其他项目新建页或其它会话时不误强切。
export function shouldAutoSelectCreatedThread(
  sent: ComposerSendTarget,
  current: ComposerSendTarget,
  outcome: { readonly status: string; readonly threadId?: string | null },
): boolean {
  if (!sent.creating || !outcome.threadId) return false;
  if (outcome.status !== "completed" && outcome.status !== "queued" && outcome.status !== "failed") return false;
  return isSameComposerSendTarget(sent, current);
}

export interface RememberedNewChatChoiceResult {
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly permissionMode?: string;
}

export interface SharedSettingsNewChatSnapshot {
  readonly ready: boolean;
  readonly scope: string | null;
  readonly settings: Readonly<Record<string, unknown>> | null | undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function resolveRememberedNewChatChoice(
  sharedSettingsSnap: SharedSettingsNewChatSnapshot | null | undefined,
  authScopeKey: string,
  instanceId: string,
): RememberedNewChatChoiceResult {
  if (!authScopeKey || !instanceId) return {};
  // 用户要求多端共用模型、思考与权限记忆；仅使用当前授权服务的快照，旧本地值由首次迁移单独处理。（LP-0502 按 6072e9be6 恢复）
  if (!sharedSettingsSnap?.ready || sharedSettingsSnap.scope !== authScopeKey) return {};
  const newChat = sharedSettingsSnap.settings?.newChat;
  if (!newChat || typeof newChat !== "object" || Array.isArray(newChat)) return {};
  const entry = (newChat as Readonly<Record<string, unknown>>)[instanceId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return {};
  const rec = entry as Readonly<Record<string, unknown>>;
  return {
    model: readTrimmedString(rec.model),
    reasoningEffort: readTrimmedString(rec.reasoningEffort),
    permissionMode: readTrimmedString(rec.permissionMode),
  };
}

// 用户要求对齐 Codex App（方案 B）：新建会话全局单一草稿 `$new`，切项目时不切草稿槽位、不清空正文、图片、附件、`@file` 与工作区引用；（LP-0503 按 6072e9be6 恢复）
export function planNewChatProjectSwitch(input: {
  readonly creating: boolean;
  readonly currentProjectId: string | null;
  readonly nextProjectId: string | null;
}) {
  const nextNormalized = input.nextProjectId ?? null;
  const curNormalized = input.currentProjectId ?? null;
  if (!input.creating || nextNormalized === curNormalized) {
    return {
      shouldSwitch: false,
      nextProjectId: curNormalized,
      dismissQuoteOverlays: false,
      refreshFileMentions: false,
      preserveModelChoice: true,
    };
  }
  return {
    shouldSwitch: true,
    nextProjectId: nextNormalized,
    dismissQuoteOverlays: true,
    refreshFileMentions: true,
    preserveModelChoice: true,
  };
}

// 用户要求对齐 Codex App（方案 B）：新建会话共用单一草稿 `$new`，切换实例时保留正文、图片/外部文件附件、`@file` 文件提及与工作区引用，（LP-0503 按 6072e9be6 恢复）
// 清理原实例专属的权限模式、目标模式与定时字段；跨后端直接清理原 Skill，同后端切换不同实例保留 Skill 交由新目录刷新核对。
export function buildNewChatInstanceSwitchDraftPatch<TSkill>(
  draft: { readonly skills: readonly TSkill[]; readonly goalMode?: boolean; readonly scheduledAtMs?: number | null; readonly compactMode?: boolean },
  options: { readonly previousBackend: ConversationBackend; readonly nextBackend: ConversationBackend },
): {
  readonly skills: readonly TSkill[];
  readonly goalMode: false;
  readonly scheduledAtMs: null;
  readonly compactMode: false;
  readonly permissionMode: undefined;
  readonly permissionBackend: undefined;
  readonly draftFastMode: undefined;
} {
  const backendChanged = options.previousBackend !== options.nextBackend;
  return {
    skills: backendChanged ? [] : [...draft.skills],
    goalMode: false,
    scheduledAtMs: null,
    compactMode: false,
    permissionMode: undefined,
    permissionBackend: undefined,
    draftFastMode: undefined,
  };
}

export function planNewChatInstanceSwitch(input: {
  readonly creating: boolean;
  readonly currentInstanceId: string;
  readonly currentBackend: ConversationBackend;
  readonly nextInstanceId: string;
  readonly instances: readonly { readonly id: string; readonly backend: ConversationBackend; readonly ready?: boolean; readonly enabled?: boolean }[];
}) {
  const target = input.instances.find(item => item.id === input.nextInstanceId);
  if (!input.creating || !target || target.ready === false || target.enabled === false || target.id === input.currentInstanceId) {
    return {
      shouldSwitch: false,
      target: null,
      backendChanged: false,
      resetPermissionAndFast: false,
      resetModelChoice: false,
      closeOverlays: false,
    };
  }
  return {
    shouldSwitch: true,
    target,
    backendChanged: input.currentBackend !== target.backend,
    resetPermissionAndFast: true,
    resetModelChoice: true,
    closeOverlays: true,
  };
}

export interface QuotaWindowMetric {
  readonly key: "fiveHour" | "sevenDay";
  readonly short: "5h" | "7d";
  readonly label: "5 小时" | "7 天";
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetAtMs: number | null;
  readonly historical?: boolean;
}

export interface QuotaGroupSummary {
  readonly id: "gemini" | "thirdParty" | string;
  readonly label: string;
  readonly windows: readonly QuotaWindowMetric[];
}

export interface InstanceQuotaSummary {
  readonly backend: "claude" | "antigravity";
  readonly accountEmail?: string;
  readonly subscriptionLabel?: string;
  readonly windows?: readonly QuotaWindowMetric[];
  readonly groups?: readonly QuotaGroupSummary[];
  readonly observedAtMs?: number;
  readonly refreshing?: boolean;
}

/** 排序并解析 AGY 额度分组（固定左 Gemini、右 Claude · GPT，对齐 claude-usage.js）。 */
export function sortAntigravityQuotaGroups(groups: readonly QuotaGroupSummary[] | undefined): QuotaGroupSummary[] {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const rank = (id: string) => (id === "gemini" ? 0 : id === "thirdParty" ? 1 : 2);
  return [...groups].sort((a, b) => rank(a.id) - rank(b.id));
}
