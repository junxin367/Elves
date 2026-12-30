// 共享设置运行时桥接（sharedSettingsBridge.ts）：
// 对齐 6072e9be6 assets/harness/features/settings/shared.js 协议真源：
// - 从 /api/session 首包与 GET /api/settings/shared 同步共享设置快照（revision / epoch / instanceRevision / settings / stored）；
// - 通过串行写队列向 POST /api/settings/shared 提交 patch + expectedRevision + base，避免并发覆盖；
// - 响应服务端 settings/changed 事件定向推送（preferences / instance / mcp / skills）并通知所有订阅设置页；
// - 授权切换或断开时清空 scope 与状态，杜绝跨账号串味或落入 Noop 假桩。

import { permissionModeKnown } from "../../../../../assets/harness/permissions.js";
import {
  getAndroidNotificationSettings as defaultGetAndroidNotificationSettings,
  isAndroidContainer as defaultIsAndroidContainer,
  setAndroidNotificationSettings as defaultSetAndroidNotificationSettings,
} from "../../../../../assets/harness/platform.js";
import { createSidebarPreferenceStore } from "../../../../../assets/harness/recovery-store.js";
import type { SettingsSharedBridge, SettingsSharedChangeEvent, SettingsSharedRuntimeState } from "../../pages/settings/runtimeBridge";
import { DEFAULT_SHARED_WORKSPACE_SETTINGS } from "../../pages/settings/model/sharedSettingsModel";
import type { RuntimeTransport } from "./runtimeTransport";

// 按 6072e9be6 恢复（LP-0003）：旧位置 assets/harness/features/settings/shared.js:184-274；
// 兼容升级前 localStorage 中的新建偏好、外观与侧栏偏好迁移，完成后写入迁移完成标记避免重复提交。
export const LEGACY_NEW_CHAT_SETTINGS_PREFIX = "elves-new-chat-settings:";
export const LEGACY_NEW_CHAT_MODEL_PREFIX = "elves-new-chat-model:";
export const LEGACY_SETTINGS_MIGRATED_PREFIX = "elves-legacy-settings-migrated:";
const LEGACY_APPEARANCE_STORAGE_KEY = "elves-web-appearance";
const LEGACY_ID_PATTERN = /^[a-z][a-z0-9:_-]{0,159}$/;
const LEGACY_PROJECT_THREAD_LIMITS = new Set([5, 10, 20, 50]);

export interface LegacyLocalStorageLike {
  readonly length: number;
  readonly key: (index: number) => string | null;
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
}

export interface SharedSettingsController extends SettingsSharedBridge {
  readonly applySessionSnapshot: (input: { readonly scope: string; readonly snapshot?: Record<string, unknown> | null; readonly supported?: boolean }) => void;
  readonly handleSettingsEvent: (params?: Record<string, unknown> | null) => void;
  readonly reset: () => void;
}

export interface AndroidNotificationSettingsSnapshot {
  readonly supported?: boolean;
  readonly settings?: Readonly<Record<string, unknown>>;
}

export interface CreateSharedSettingsControllerOptions {
  readonly transport: RuntimeTransport;
  readonly isConnected: () => boolean;
  readonly isReadOnly: () => boolean;
  readonly isSupported: () => boolean;
  readonly storage?: LegacyLocalStorageLike | null;
  readonly isAndroidContainer?: () => boolean;
  readonly getAndroidNotificationSettings?: () => Promise<AndroidNotificationSettingsSnapshot | null>;
  readonly setAndroidNotificationSettings?: (settings: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

const NOTIFICATION_SETTING_KEYS = ["enabled", "approval", "question", "completed", "failed"] as const;

// 按 6072e9be6 恢复（LP-0722）：旧位置 assets/harness/features/settings/shared.js:31-61；
// 严格校验 /api/session 与 /api/settings/shared 返回的共享设置快照，结构非法时拒绝应用并置 ready=false。
function checkedSnapshot(value: unknown): Record<string, unknown> {
  const rec = asRecord(value);
  const settings = asRecord(rec?.settings);
  const notifications = asRecord(settings?.notifications);
  const promptOpt = settings?.promptOptimization === undefined ? undefined : asRecord(settings.promptOptimization);
  if (
    !rec ||
    !Number.isSafeInteger(rec.revision) ||
    (rec.revision as number) < 0 ||
    typeof rec.epoch !== "string" ||
    !rec.epoch ||
    !Number.isSafeInteger(rec.instanceRevision) ||
    (rec.instanceRevision as number) < 0 ||
    !asRecord(rec.stored) ||
    !settings ||
    !Number.isInteger(settings.conversationWidth) ||
    (settings.conversationWidth as number) < 320 ||
    (settings.conversationWidth as number) > 3840 ||
    !LEGACY_PROJECT_THREAD_LIMITS.has(settings.projectThreadLimit as number) ||
    !asRecord(settings.sessionTypes) ||
    (settings.sessionInstances !== null && !asRecord(settings.sessionInstances)) ||
    (settings.sessionFilter !== "all" &&
      (!Array.isArray(settings.sessionFilter) || settings.sessionFilter.some(id => typeof id !== "string" || !LEGACY_ID_PATTERN.test(id)))) ||
    !asRecord(settings.sidebar) ||
    !asRecord(settings.newChat) ||
    !notifications ||
    !NOTIFICATION_SETTING_KEYS.every(key => typeof notifications[key] === "boolean") ||
    notifications.failed !== false ||
    (settings.sendShortcut !== undefined && settings.sendShortcut !== "ctrl_enter" && settings.sendShortcut !== "enter") ||
    (settings.sessionSendMode !== undefined && settings.sessionSendMode !== "queue" && settings.sessionSendMode !== "steer") ||
    (settings.promptOptimization !== undefined && (!promptOpt || !asRecord(promptOpt.prompts)))
  ) {
    throw new Error("共享设置返回格式无效，请重新连接后核对。");
  }
  return rec;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function deepMergeRecord(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    const prevObj = asRecord(out[key]);
    const nextObj = asRecord(val);
    if (prevObj && nextObj) {
      out[key] = deepMergeRecord(prevObj, nextObj);
    } else {
      out[key] = val;
    }
  }
  return out;
}

function createEmptyState(): SettingsSharedRuntimeState {
  return {
    scope: null,
    ready: false,
    saving: false,
    notificationsReady: false,
    error: "",
    revision: 0,
    epoch: "",
    instanceRevision: 0,
    settings: { ...DEFAULT_SHARED_WORKSPACE_SETTINGS } as unknown as Record<string, unknown>,
    stored: {},
  };
}

function resolveLegacyLocalStorage(custom?: LegacyLocalStorageLike | null): LegacyLocalStorageLike | null {
  if (custom !== undefined) return custom;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readLegacySharedAppearance(storage: LegacyLocalStorageLike | null): Record<string, unknown> {
  if (!storage) return {};
  try {
    const saved = asRecord(JSON.parse(storage.getItem(LEGACY_APPEARANCE_STORAGE_KEY) || "null"));
    if (!saved) return {};
    const patch: Record<string, unknown> = {};
    if (
      typeof saved.conversationWidth === "number" &&
      Number.isInteger(saved.conversationWidth) &&
      saved.conversationWidth >= 320 &&
      saved.conversationWidth <= 3840
    ) {
      patch.conversationWidth = saved.conversationWidth;
    }
    if (typeof saved.projectThreadLimit === "number" && LEGACY_PROJECT_THREAD_LIMITS.has(saved.projectThreadLimit)) {
      patch.projectThreadLimit = saved.projectThreadLimit;
    }
    for (const key of ["sessionTypes", "sessionInstances"] as const) {
      const rec = asRecord(saved[key]);
      if (rec) {
        patch[key] = Object.fromEntries(Object.entries(rec).filter(([id, enabled]) => LEGACY_ID_PATTERN.test(id) && typeof enabled === "boolean"));
      }
    }
    const rawFilter = saved.sessionFilter;
    const filters = Array.isArray(rawFilter) ? rawFilter : typeof rawFilter === "string" ? [rawFilter] : [];
    const ids = [...new Set(filters.filter((id): id is string => typeof id === "string" && LEGACY_ID_PATTERN.test(id)))];
    if (filters.includes("all")) patch.sessionFilter = "all";
    else if (ids.length > 0) patch.sessionFilter = ids;
    return patch;
  } catch {
    return {};
  }
}

function readLegacyNewChatChoices(scope: string, storage: LegacyLocalStorageLike | null): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  if (!storage) return result;
  try {
    const prefix = `${LEGACY_NEW_CHAT_SETTINGS_PREFIX}${scope}`;
    const count = Math.min(storage.length, 2048);
    for (let index = 0; index < count; index++) {
      const key = storage.key(index);
      if (!key || !key.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length);
      const id = suffix ? suffix.slice(1) : "codex:local";
      if ((suffix && !suffix.startsWith(":")) || !LEGACY_ID_PATTERN.test(id)) continue;
      let saved: Record<string, unknown> | null = null;
      try {
        saved = asRecord(JSON.parse(storage.getItem(key) || "null"));
      } catch {
        continue;
      }
      if (!saved || saved.version !== 1 || typeof saved.model !== "string" || saved.model.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(saved.model)) {
        continue;
      }
      const effort =
        typeof saved.reasoningEffort === "string" && saved.reasoningEffort.length <= 32 && !/[\u0000-\u001f\u007f-\u009f]/.test(saved.reasoningEffort)
          ? saved.reasoningEffort
          : "";
      const backend = id.split(":")[0] || "";
      result[id] = {
        model: saved.model,
        reasoningEffort: effort,
        permissionMode: typeof saved.permissionMode === "string" && permissionModeKnown(backend, saved.permissionMode) ? saved.permissionMode : "",
      };
    }
    if (!result["codex:local"]) {
      const model = storage.getItem(`${LEGACY_NEW_CHAT_MODEL_PREFIX}${scope}`);
      if (model) result["codex:local"] = { model };
    }
  } catch {}
  return result;
}

interface SnapshotApplyDetail extends SettingsSharedChangeEvent {
  readonly preferenceRevision?: number;
}

interface SharedSettingsSaveOptions {
  initialize?: boolean;
  base?: Record<string, unknown>;
  expectedRevision?: number;
}

interface SharedSettingsControllerContext {
  readonly options: CreateSharedSettingsControllerOptions;
  state: SettingsSharedRuntimeState;
  readonly listeners: Set<(change: SettingsSharedChangeEvent) => void>;
  inflightRefresh: { scope: string; epoch: string; promise: Promise<SettingsSharedRuntimeState | null> } | null;
  writeQueue: Promise<unknown>;
  nativeNotifications: Promise<unknown>;
  notificationsReady: boolean;
  legacyMigrationScope: string | null;
  readonly isAndroid: () => boolean;
  readonly readAndroidNotifications: () => Promise<AndroidNotificationSettingsSnapshot | null>;
  readonly writeAndroidNotifications: (nextSettings: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly emit: (change?: SettingsSharedChangeEvent) => void;
}

// 按 6072e9be6 恢复（LP-0722）：旧位置 assets/harness/features/settings/shared.js:62-74；
// Android 容器内串行读取并比对原生通知设置，不一致时同步回原生壳。
function synchronizeSharedNativeNotifications(ctx: SharedSettingsControllerContext, scope: string): Promise<unknown> {
  if (!ctx.notificationsReady || !ctx.isAndroid()) return Promise.resolve();
  const notifications = asRecord(ctx.state.settings.notifications);
  if (!notifications) return Promise.resolve();
  const targetSettings = { ...notifications };
  const serializedTarget = JSON.stringify(targetSettings);
  ctx.nativeNotifications = ctx.nativeNotifications
    .catch(() => {})
    .then(async () => {
      if (ctx.state.scope !== scope || JSON.stringify(ctx.state.settings.notifications) !== serializedTarget) return;
      const previous = await ctx.readAndroidNotifications();
      if (ctx.state.scope !== scope || !previous?.supported || JSON.stringify(ctx.state.settings.notifications) !== serializedTarget) return;
      if (JSON.stringify(previous.settings) !== serializedTarget) {
        await ctx.writeAndroidNotifications(targetSettings);
      }
    });
  return ctx.nativeNotifications;
}

function applySharedSettingsRawSnapshot(
  ctx: SharedSettingsControllerContext,
  rawSnapshot: unknown,
  scope: string,
  detail: SnapshotApplyDetail = {},
  requestEpoch = ctx.state.epoch,
): SettingsSharedRuntimeState | null {
  const snap = checkedSnapshot(rawSnapshot);
  if (ctx.state.scope !== scope) return null;
  if (ctx.state.epoch && requestEpoch !== ctx.state.epoch) return null;
  const nextEpoch = snap.epoch as string;
  const nextRev = snap.revision as number;
  const nextInstRev = snap.instanceRevision as number;
  const initial = !ctx.state.scope || !ctx.state.epoch;
  const reset = ctx.state.scope !== scope || ctx.state.epoch !== nextEpoch;
  if (!reset && nextRev < ctx.state.revision) return null;
  const recovered = !ctx.state.ready;
  const changed = reset || nextRev !== ctx.state.revision;
  const prevInstanceRevision = ctx.state.instanceRevision;
  const nativeChanged = !initial && (reset || nextInstRev > prevInstanceRevision);
  // 用户要求普通设置操作不重复启动目录探测；只在连续事件明确声明未影响目录时跳过，漏事件仍完整刷新。（LP-0722 按 6072e9be6 恢复）
  const changedInstance =
    !reset && typeof detail.instanceRevision === "number" && detail.instanceRevision === nextInstRev && nextInstRev === prevInstanceRevision + 1
      ? detail.instanceId
      : undefined;
  const modelsChanged = nativeChanged ? !changedInstance || detail.modelCatalogChanged !== false : undefined;
  const skillsChanged = nativeChanged ? !changedInstance || detail.skillCatalogChanged !== false : undefined;
  const rawSettings = asRecord(snap.settings)!;
  const rawStored = asRecord(snap.stored)!;
  const baseDefaults = DEFAULT_SHARED_WORKSPACE_SETTINGS as unknown as Record<string, unknown>;
  const mergedSettings = deepMergeRecord(baseDefaults, rawSettings);
  mergedSettings.sendShortcut = rawSettings.sendShortcut === "ctrl_enter" || rawSettings.sendShortcut === "enter" ? rawSettings.sendShortcut : "ctrl_enter";
  mergedSettings.sessionSendMode = rawSettings.sessionSendMode === "queue" || rawSettings.sessionSendMode === "steer" ? rawSettings.sessionSendMode : "queue";
  ctx.state = {
    scope,
    ready: true,
    saving: ctx.state.saving,
    notificationsReady: ctx.notificationsReady,
    error: recovered ? "" : ctx.state.error,
    revision: nextRev,
    epoch: nextEpoch,
    instanceRevision: Math.max(reset ? -1 : prevInstanceRevision, nextInstRev),
    settings: mergedSettings,
    stored: structuredClone(rawStored),
  };
  if (changed) {
    // 用户要求：后台自动同步共享通知设置失败时静默处理，不弹强提示。
    void synchronizeSharedNativeNotifications(ctx, scope).catch(() => {});
  }
  if (changed || nativeChanged || recovered) {
    ctx.emit({
      ...detail,
      preferences: changed,
      instance: nativeChanged,
      instanceId: changedInstance,
      ...(nativeChanged ? { modelCatalogChanged: modelsChanged, skillCatalogChanged: skillsChanged } : {}),
      epoch: ctx.state.epoch,
      instanceRevision: ctx.state.instanceRevision,
    });
  }
  return ctx.state;
}

async function refreshSharedSettingsWithDetail(
  ctx: SharedSettingsControllerContext,
  detail: SnapshotApplyDetail = {},
  force = false,
): Promise<SettingsSharedRuntimeState | null> {
  const scope = ctx.state.scope;
  if (!scope || !ctx.options.isSupported()) return ctx.state.ready ? ctx.state : null;
  if (!force && ctx.inflightRefresh && ctx.inflightRefresh.scope === scope) {
    const prev = await ctx.inflightRefresh.promise;
    if (
      (typeof detail.instanceRevision === "number" && detail.instanceRevision > ctx.state.instanceRevision) ||
      (typeof detail.preferenceRevision === "number" && detail.preferenceRevision > ctx.state.revision)
    ) {
      return refreshSharedSettingsWithDetail(ctx, detail, true);
    }
    return prev;
  }
  const reqEpoch = ctx.state.epoch;
  const promise = ctx.options.transport
    .request<Record<string, unknown>>("/api/settings/shared", { method: "GET", resourcePriority: "background" })
    .then(result => {
      if (!result || result.ok !== true) throw new Error("共享设置读取失败。");
      return applySharedSettingsRawSnapshot(ctx, result.snapshot ?? result, scope, detail, reqEpoch);
    })
    .catch(error => {
      if (ctx.state.scope === scope) {
        ctx.state = { ...ctx.state, error: error instanceof Error ? error.message : String(error) };
        ctx.emit();
      }
      return null;
    })
    .finally(() => {
      if (ctx.inflightRefresh?.promise === promise) ctx.inflightRefresh = null;
    });
  ctx.inflightRefresh = { scope, epoch: reqEpoch, promise };
  return promise;
}

async function saveSharedSettingsNow(
  ctx: SharedSettingsControllerContext,
  patch: Record<string, unknown>,
  saveOptions: SharedSettingsSaveOptions,
  requestedScope: string,
  requestedEpoch: string,
): Promise<Record<string, unknown> | void> {
  const initialize = saveOptions.initialize === true;
  if (
    !requestedScope ||
    ctx.state.scope !== requestedScope ||
    ctx.state.epoch !== requestedEpoch ||
    !ctx.state.ready ||
    ctx.options.isReadOnly() ||
    (!initialize && !ctx.options.isConnected())
  ) {
    throw new Error(ctx.state.error || "共享设置尚未就绪，或当前访问为只读、未连接。");
  }
  const base = structuredClone(saveOptions.base ?? ctx.state.settings);
  const expectedRevision = saveOptions.expectedRevision ?? ctx.state.revision;
  let confirmed = false;
  ctx.state = { ...ctx.state, saving: true, error: "" };
  ctx.emit();
  try {
    const result = await ctx.options.transport.request<Record<string, unknown>>("/api/settings/shared", {
      method: "POST",
      body: { operation: initialize ? "initialize" : "save", patch, expectedRevision, base },
    });
    if (ctx.state.scope !== requestedScope) return;
    if (!result || result.ok !== true) throw new Error("共享设置保存结果未确认，请重新读取核对。");
    const nextSnap = asRecord(result.snapshot) ?? {
      revision: expectedRevision + 1,
      epoch: ctx.state.epoch,
      instanceRevision: ctx.state.instanceRevision,
      settings: deepMergeRecord(ctx.state.settings, patch),
      stored: deepMergeRecord(ctx.state.stored, patch),
    };
    applySharedSettingsRawSnapshot(ctx, nextSnap, requestedScope, {}, requestedEpoch);
    confirmed = true;
    if (patch.notifications && ctx.notificationsReady) await ctx.nativeNotifications;
    return nextSnap;
  } catch (error) {
    if (confirmed && error && typeof error === "object") {
      (error as { sharedSaved?: boolean }).sharedSaved = true;
    }
    if (ctx.state.scope === requestedScope) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.state = { ...ctx.state, error: `${msg} 未重复提交，正在核对服务端设置。` };
      ctx.emit();
      void refreshSharedSettingsWithDetail(ctx, {}, true);
    }
    throw error;
  } finally {
    if (ctx.state.scope === requestedScope) {
      ctx.state = { ...ctx.state, saving: false };
      ctx.emit();
    }
  }
}

function enqueueSharedSettingsSave(
  ctx: SharedSettingsControllerContext,
  patch: Record<string, unknown>,
  saveOptions: SharedSettingsSaveOptions = {},
): Promise<Record<string, unknown> | void> {
  const scope = ctx.state.scope ?? "";
  const epoch = ctx.state.epoch;
  const cloned = structuredClone(patch);
  const next = ctx.writeQueue.catch(() => {}).then(() => saveSharedSettingsNow(ctx, cloned, saveOptions, scope, epoch));
  ctx.writeQueue = next;
  return next;
}

// 按 6072e9be6 恢复（LP-0003 / LP-0722）：旧位置 assets/harness/features/settings/shared.js:220-274；
// 首次连接新作用域时迁移 localStorage 中的旧版外观、侧栏偏好、elves-new-chat-settings:/elves-new-chat-model: 与 Android 原生通知设置，
// 完成后写入 elves-legacy-settings-migrated:${scope}=1，并在就绪后同步 Android 原生通知配置。
async function initializeLegacySharedSettings(ctx: SharedSettingsControllerContext, scope: string): Promise<void> {
  const storage = resolveLegacyLocalStorage(ctx.options.storage);
  let alreadyMigrated = false;
  try {
    alreadyMigrated = storage?.getItem(`${LEGACY_SETTINGS_MIGRATED_PREFIX}${scope}`) === "1";
  } catch {}
  if (alreadyMigrated) {
    if (ctx.state.scope === scope) {
      ctx.notificationsReady = true;
      ctx.state = { ...ctx.state, notificationsReady: true };
      ctx.emit();
      // 用户要求：冷启动后台同步共享通知设置失败时静默处理，不弹强提示。
      void synchronizeSharedNativeNotifications(ctx, scope).catch(() => {});
    }
    return;
  }
  const patch = readLegacySharedAppearance(storage);
  try {
    if (storage) {
      const readSidebar = (
        createSidebarPreferenceStore as unknown as (opts?: { readonly storage?: LegacyLocalStorageLike; readonly prefix?: string }) => {
          readonly read: (targetScope: string) => Record<string, unknown>;
        }
      )({ storage }).read;
      const sidebar = readSidebar(scope);
      if (sidebar && Object.keys(sidebar).length > 0) patch.sidebar = sidebar;
    }
  } catch {}
  const newChat = readLegacyNewChatChoices(scope, storage);
  if (Object.keys(newChat).length > 0) patch.newChat = newChat;
  let migrationOk = true;
  if (ctx.isAndroid()) {
    try {
      const legacy = await ctx.readAndroidNotifications();
      if (legacy?.supported && legacy.settings) patch.notifications = { ...legacy.settings };
    } catch {
      // 用户要求：后台读取旧设备通知设置迁移失败时静默保留 migrationOk=false 待下次启动重试，不弹强提示。
      migrationOk = false;
    }
  }
  if (ctx.state.scope !== scope) return;
  if (Object.keys(patch).length > 0 && !ctx.options.isReadOnly()) {
    try {
      await enqueueSharedSettingsSave(ctx, patch, { initialize: true });
    } catch {
      // 用户要求：后台旧设置初始化迁移失败时静默保留 migrationOk=false 待下次启动重试，不弹强提示。
      migrationOk = false;
    }
  }
  // await saveSharedSettings 期间可能发生登出或切号，必须重检当前会话作用域后再写迁移完成标记。（LP-0003 按 6072e9be6 恢复）
  if (ctx.state.scope !== scope) return;
  // 迁移成功或确认无旧设置后记入本机完成标记，避免每次冷启动重复扫描 localStorage 与发送冗余 POST /api/settings/shared。（LP-0003 按 6072e9be6 恢复）
  if (migrationOk && !ctx.options.isReadOnly() && storage) {
    try {
      storage.setItem(`${LEGACY_SETTINGS_MIGRATED_PREFIX}${scope}`, "1");
    } catch {}
  }
  if (ctx.state.scope === scope) {
    ctx.notificationsReady = true;
    ctx.state = { ...ctx.state, notificationsReady: true };
    ctx.emit();
    // 用户要求：旧设置迁移完成后后台同步共享通知设置失败时静默处理，不弹强提示。
    void synchronizeSharedNativeNotifications(ctx, scope).catch(() => {});
  }
}

function applySharedSettingsSessionSnapshot(
  ctx: SharedSettingsControllerContext,
  input: { readonly scope: string; readonly snapshot?: Record<string, unknown> | null; readonly supported?: boolean },
): void {
  const { scope, snapshot, supported = true } = input;
  // 按 6072e9be6 恢复（LP-0722）：旧位置 assets/harness/features/settings/shared.js:275-314；
  // 后端不支持共享设置时置 ready=false、revision=-1 并给出升级提示；快照非法时拒绝进入就绪态。
  if (!scope || !supported) {
    ctx.notificationsReady = false;
    ctx.legacyMigrationScope = null;
    ctx.state = {
      ...createEmptyState(),
      scope: scope || null,
      revision: -1,
      instanceRevision: -1,
      error: scope ? "当前服务不支持共享设置，请更新服务后修改。" : "",
    };
    ctx.emit();
    return;
  }
  const scopeChanged = ctx.state.scope !== scope;
  const incomingEpoch = typeof asRecord(snapshot)?.epoch === "string" ? (asRecord(snapshot)!.epoch as string) : "";
  if (scopeChanged || (incomingEpoch && ctx.state.epoch && ctx.state.epoch !== incomingEpoch)) {
    ctx.inflightRefresh = null;
    ctx.writeQueue = Promise.resolve();
  }
  if (scopeChanged) {
    ctx.notificationsReady = false;
    ctx.legacyMigrationScope = null;
    ctx.state = { ...createEmptyState(), scope, revision: -1, instanceRevision: -1 };
  }
  if (snapshot !== undefined && snapshot !== null) {
    try {
      const applied = applySharedSettingsRawSnapshot(ctx, snapshot, scope, {}, ctx.state.epoch);
      if (applied && ctx.legacyMigrationScope !== scope) {
        ctx.legacyMigrationScope = scope;
        void initializeLegacySharedSettings(ctx, scope);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.state = { ...ctx.state, ready: false, error: msg };
      ctx.emit();
    }
  } else {
    void refreshSharedSettingsWithDetail(ctx, {}, true).then(refreshed => {
      if (refreshed && ctx.state.scope === scope && ctx.legacyMigrationScope !== scope) {
        ctx.legacyMigrationScope = scope;
        void initializeLegacySharedSettings(ctx, scope);
      }
    });
  }
}

function handleSharedSettingsEvent(ctx: SharedSettingsControllerContext, params?: Record<string, unknown> | null): void {
  if (!ctx.state.scope) return;
  const rec = asRecord(params) ?? {};
  const kind = typeof rec.kind === "string" ? rec.kind : "";
  const eventEpoch = typeof rec.epoch === "string" ? rec.epoch : "";
  if (eventEpoch && ctx.state.epoch && eventEpoch !== ctx.state.epoch) return;
  if (kind === "mcp") {
    ctx.emit({ mcpChanged: true, epoch: eventEpoch || ctx.state.epoch });
    return;
  }
  if (kind === "skills") {
    ctx.emit({ skillsChanged: true, epoch: eventEpoch || ctx.state.epoch });
    return;
  }
  // 用户要求按实际影响刷新；事件入口必须保留服务端的布尔标记，不能在转发时丢失后退回全量探测。（LP-0722 按 6072e9be6 恢复）
  const detail: SnapshotApplyDetail =
    kind === "instance"
      ? {
          instanceId: typeof rec.instanceId === "string" ? rec.instanceId : undefined,
          instanceRevision: typeof rec.instanceRevision === "number" ? rec.instanceRevision : undefined,
          epoch: eventEpoch || undefined,
          ...(typeof rec.modelCatalogChanged === "boolean" ? { modelCatalogChanged: rec.modelCatalogChanged } : {}),
          ...(typeof rec.skillCatalogChanged === "boolean" ? { skillCatalogChanged: rec.skillCatalogChanged } : {}),
          ...(typeof rec.instructionsChanged === "boolean" ? { instructionsChanged: rec.instructionsChanged } : {}),
          ...(typeof rec.runtimeChanged === "boolean" ? { runtimeChanged: rec.runtimeChanged } : {}),
        }
      : { preferenceRevision: typeof rec.revision === "number" ? rec.revision : undefined };
  void refreshSharedSettingsWithDetail(ctx, detail, false);
}

export function createSharedSettingsController(options: CreateSharedSettingsControllerOptions): SharedSettingsController {
  const listeners = new Set<(change: SettingsSharedChangeEvent) => void>();
  const ctx: SharedSettingsControllerContext = {
    options,
    state: createEmptyState(),
    listeners,
    inflightRefresh: null,
    writeQueue: Promise.resolve(),
    nativeNotifications: Promise.resolve(),
    notificationsReady: false,
    legacyMigrationScope: null,
    isAndroid: () => (typeof options.isAndroidContainer === "function" ? options.isAndroidContainer() : Boolean(defaultIsAndroidContainer())),
    readAndroidNotifications: () =>
      typeof options.getAndroidNotificationSettings === "function"
        ? options.getAndroidNotificationSettings()
        : (defaultGetAndroidNotificationSettings() as Promise<AndroidNotificationSettingsSnapshot | null>),
    writeAndroidNotifications: (nextSettings: Readonly<Record<string, unknown>>) =>
      typeof options.setAndroidNotificationSettings === "function"
        ? options.setAndroidNotificationSettings(nextSettings)
        : defaultSetAndroidNotificationSettings(nextSettings),
    emit: (change: SettingsSharedChangeEvent = {}) => {
      for (const listener of listeners) {
        try {
          listener(change);
        } catch {
          /* 隔离单个订阅方异常 */
        }
      }
    },
  };

  return {
    getSnapshot: () => ctx.state,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sharedSettingsWritable: () => Boolean(ctx.state.scope && ctx.state.ready && !ctx.state.saving && options.isConnected() && !options.isReadOnly()),
    refreshSharedSettings: (force = false) => refreshSharedSettingsWithDetail(ctx, {}, force),
    saveSharedSettings: (patch, saveOptions = {}) => enqueueSharedSettingsSave(ctx, patch, saveOptions),
    applySessionSnapshot: input => applySharedSettingsSessionSnapshot(ctx, input),
    handleSettingsEvent: params => handleSharedSettingsEvent(ctx, params),
    reset: () => {
      ctx.inflightRefresh = null;
      ctx.notificationsReady = false;
      ctx.legacyMigrationScope = null;
      ctx.state = createEmptyState();
      ctx.emit({ readOnlyChanged: true });
    },
  };
}
