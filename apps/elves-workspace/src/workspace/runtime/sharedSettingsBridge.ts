// 共享设置运行时桥接（sharedSettingsBridge.ts）：
// 对齐 6072e9be6 assets/harness/features/settings/shared.js 协议真源：
// - 从 /api/session 首包与 GET /api/settings/shared 同步共享设置快照（revision / epoch / instanceRevision / settings / stored）；
// - 通过串行写队列向 POST /api/settings/shared 提交 patch + expectedRevision + base，避免并发覆盖；
// - 响应服务端 settings/changed 事件定向推送（preferences / instance / mcp / skills）并通知所有订阅设置页；
// - 授权切换或断开时清空 scope 与状态，杜绝跨账号串味或落入 Noop 假桩。

import type { SettingsSharedBridge, SettingsSharedChangeEvent, SettingsSharedRuntimeState } from "../../pages/settings/runtimeBridge";
import { DEFAULT_SHARED_WORKSPACE_SETTINGS } from "../../pages/settings/model/sharedSettingsModel";
import type { RuntimeTransport } from "./runtimeTransport";

export interface SharedSettingsController extends SettingsSharedBridge {
  readonly applySessionSnapshot: (input: { readonly scope: string; readonly snapshot?: Record<string, unknown> | null; readonly supported?: boolean }) => void;
  readonly handleSettingsEvent: (params?: Record<string, unknown> | null) => void;
  readonly reset: () => void;
}

export interface CreateSharedSettingsControllerOptions {
  readonly transport: RuntimeTransport;
  readonly isConnected: () => boolean;
  readonly isReadOnly: () => boolean;
  readonly isSupported: () => boolean;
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

export function createSharedSettingsController(options: CreateSharedSettingsControllerOptions): SharedSettingsController {
  let state: SettingsSharedRuntimeState = createEmptyState();
  const listeners = new Set<(change: SettingsSharedChangeEvent) => void>();
  let inflightRefresh: { scope: string; epoch: string; promise: Promise<SettingsSharedRuntimeState | null> } | null = null;
  let writeQueue: Promise<unknown> = Promise.resolve();

  const emit = (change: SettingsSharedChangeEvent = {}) => {
    for (const listener of listeners) {
      try {
        listener(change);
      } catch {
        /* 隔离单个订阅方异常 */
      }
    }
  };

  const applyRawSnapshot = (
    rawSnapshot: unknown,
    scope: string,
    change: SettingsSharedChangeEvent = {},
    requestEpoch = "",
  ): SettingsSharedRuntimeState | null => {
    const snap = asRecord(rawSnapshot);
    if (!snap || state.scope !== scope) return null;
    const nextEpoch = typeof snap.epoch === "string" ? snap.epoch : state.epoch;
    if (requestEpoch && state.epoch && requestEpoch !== state.epoch && nextEpoch === requestEpoch) {
      return null;
    }
    const nextRev = typeof snap.revision === "number" ? snap.revision : state.revision;
    const nextInstRev = typeof snap.instanceRevision === "number" ? snap.instanceRevision : state.instanceRevision;
    const rawSettings = asRecord(snap.settings) ?? asRecord(snap.effective) ?? snap;
    const rawStored = asRecord(snap.stored) ?? state.stored;
    const baseDefaults = DEFAULT_SHARED_WORKSPACE_SETTINGS as unknown as Record<string, unknown>;
    state = {
      scope,
      ready: true,
      saving: state.saving,
      notificationsReady: true,
      error: "",
      revision: nextRev,
      epoch: nextEpoch,
      instanceRevision: nextInstRev,
      settings: deepMergeRecord(baseDefaults, rawSettings),
      stored: structuredClone(rawStored),
    };
    emit({ preferences: true, ...change, epoch: state.epoch, instanceRevision: state.instanceRevision });
    return state;
  };

  const refreshSharedSettings = async (force = false): Promise<SettingsSharedRuntimeState | null> => {
    const scope = state.scope;
    if (!scope || !options.isSupported()) return state.ready ? state : null;
    if (!force && inflightRefresh && inflightRefresh.scope === scope) {
      return inflightRefresh.promise;
    }
    const reqEpoch = state.epoch;
    const promise = options.transport
      .request<Record<string, unknown>>("/api/settings/shared", { method: "GET", resourcePriority: "background" })
      .then(result => {
        if (!result || result.ok !== true) throw new Error("共享设置读取失败。");
        return applyRawSnapshot(result.snapshot ?? result, scope, { preferences: true }, reqEpoch);
      })
      .catch(error => {
        if (state.scope === scope) {
          state = { ...state, error: error instanceof Error ? error.message : String(error) };
          emit();
        }
        return null;
      })
      .finally(() => {
        if (inflightRefresh?.promise === promise) inflightRefresh = null;
      });
    inflightRefresh = { scope, epoch: reqEpoch, promise };
    return promise;
  };

  const saveSharedSettingsNow = async (
    patch: Record<string, unknown>,
    saveOptions: { base?: Record<string, unknown>; expectedRevision?: number },
    requestedScope: string,
    requestedEpoch: string,
  ): Promise<Record<string, unknown> | void> => {
    if (!requestedScope || state.scope !== requestedScope || state.epoch !== requestedEpoch || !state.ready || options.isReadOnly() || !options.isConnected()) {
      throw new Error(state.error || "共享设置尚未就绪，或当前访问为只读、未连接。");
    }
    const base = structuredClone(saveOptions.base ?? state.settings);
    const expectedRevision = saveOptions.expectedRevision ?? state.revision;
    state = { ...state, saving: true, error: "" };
    emit();
    try {
      const result = await options.transport.request<Record<string, unknown>>("/api/settings/shared", {
        method: "POST",
        body: { operation: "save", patch, expectedRevision, base },
      });
      if (state.scope !== requestedScope) return;
      if (!result || result.ok !== true) throw new Error("共享设置保存结果未确认，请重新读取核对。");
      const nextSnap = asRecord(result.snapshot) ?? {
        ...state,
        revision: expectedRevision + 1,
        settings: deepMergeRecord(state.settings, patch),
        stored: deepMergeRecord(state.stored, patch),
      };
      applyRawSnapshot(nextSnap, requestedScope, { preferences: true }, requestedEpoch);
      return nextSnap;
    } catch (error) {
      if (state.scope === requestedScope) {
        const msg = error instanceof Error ? error.message : String(error);
        state = { ...state, error: `${msg} 未重复提交，正在核对服务端设置。` };
        emit();
        void refreshSharedSettings(true);
      }
      throw error;
    } finally {
      if (state.scope === requestedScope) {
        state = { ...state, saving: false };
        emit();
      }
    }
  };

  return {
    getSnapshot: () => state,
    subscribe: listener => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sharedSettingsWritable: () => Boolean(state.scope && state.ready && !state.saving && options.isConnected() && !options.isReadOnly()),
    refreshSharedSettings,
    saveSharedSettings: (patch, saveOptions = {}) => {
      const scope = state.scope ?? "";
      const epoch = state.epoch;
      const cloned = structuredClone(patch);
      const next = writeQueue.catch(() => {}).then(() => saveSharedSettingsNow(cloned, saveOptions, scope, epoch));
      writeQueue = next;
      return next;
    },
    applySessionSnapshot: ({ scope, snapshot, supported = true }) => {
      if (!scope) {
        state = createEmptyState();
        emit();
        return;
      }
      const scopeChanged = state.scope !== scope;
      if (scopeChanged) {
        state = { ...createEmptyState(), scope };
      }
      if (snapshot) {
        applyRawSnapshot(snapshot, scope, { preferences: true });
      } else if (supported) {
        void refreshSharedSettings(true);
      }
    },
    handleSettingsEvent: params => {
      if (!state.scope) return;
      const rec = asRecord(params) ?? {};
      const kind = typeof rec.kind === "string" ? rec.kind : "";
      const eventEpoch = typeof rec.epoch === "string" ? rec.epoch : "";
      if (eventEpoch && state.epoch && eventEpoch !== state.epoch) return;
      if (kind === "mcp") {
        emit({ mcpChanged: true, epoch: eventEpoch || state.epoch });
        return;
      }
      if (kind === "skills") {
        emit({ skillsChanged: true, epoch: eventEpoch || state.epoch });
        return;
      }
      const extra: SettingsSharedChangeEvent =
        kind === "instance"
          ? {
              instance: true,
              instanceId: typeof rec.instanceId === "string" ? rec.instanceId : undefined,
              modelCatalogChanged: typeof rec.modelCatalogChanged === "boolean" ? rec.modelCatalogChanged : undefined,
              skillCatalogChanged: typeof rec.skillCatalogChanged === "boolean" ? rec.skillCatalogChanged : undefined,
              instructionsChanged: typeof rec.instructionsChanged === "boolean" ? rec.instructionsChanged : undefined,
            }
          : { preferences: true };
      void refreshSharedSettings(true).then(() => {
        if (kind === "instance") emit(extra);
      });
    },
    reset: () => {
      inflightRefresh = null;
      state = createEmptyState();
      emit({ readOnlyChanged: true });
    },
  };
}
