import { ConfirmDialog, RevalidatingContainer, showToast } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import { type CachedInstanceSettingsHit, computeInstanceDisplayed, extractInstanceDisplayPreferences } from "../adapter/instanceAdapter";
import type { InstanceSettingsPayload, SettingsInstanceRecord } from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import type { WorkspaceSettingsAdapters } from "../settingsAdapter";
import { SettingsPageFooter } from "../shared/SettingRow";
import { ExtraSettingsCards, InstanceSettingsSkeleton } from "./ExtraSettingsCards";
import { InstanceApiSubpage, type InstanceApiSubpageHandle } from "./InstanceApiSubpage";
import {
  DEFAULT_LOGIN_OP,
  InstanceAuthDialogs,
  InstanceHeaderCard,
  type InstanceLoginOpState,
  isLoginOpBusyPhase,
  needsLoginWatch,
  useInstanceAuthController,
} from "./InstanceIdentityRow";
import {
  InstanceRuntimeCard,
  fetchSortedEnvironments,
  readRememberedSettingsInstance,
  rememberSettingsInstance,
  useInstanceCatalogSync,
  useInstanceRuntimeController,
} from "./InstanceRuntimeCard";
import { ModelVisibilityPicker, notifyModelCatalogHardReset, useModelVisibilityQueue } from "./ModelVisibilityPicker";

// 按 6072e9be6 恢复（LP-0665）：旧位置 assets/harness/features/session/instance-catalog.js:116-120、features/sidebar/filters.js:6-31；
// 关闭实例显示开关时，将 sessionFilter 中已关闭的实例剔除，全部关闭时收敛为 "all"，避免侧栏筛选停留在已关闭实例。
function reconcileSessionFilterOnDisplayChange(
  rawFilter: unknown,
  nextInstances: Readonly<Record<string, boolean>>,
  knownInstances: readonly SettingsInstanceRecord[],
): string | string[] | undefined {
  if (rawFilter === undefined || rawFilter === null) return undefined;
  const values = Array.isArray(rawFilter) ? rawFilter : [rawFilter];
  if (values.includes("all")) return undefined;
  const normalized: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || !/^[a-z][a-z0-9:_-]{0,255}$/.test(value)) continue;
    if (value.includes(":")) {
      normalized.push(value);
      continue;
    }
    const matching = knownInstances.filter(item => item.backend === value);
    const enabled = matching.filter(item => nextInstances[item.id] === true);
    const picked = enabled.find(item => item.legacyDefault) ?? enabled[0] ?? matching.find(item => item.legacyDefault) ?? matching[0];
    if (picked) normalized.push(picked.id);
  }
  const unique = [...new Set(normalized)];
  if (!unique.length) return undefined;
  const remaining = unique.filter(itemId => nextInstances[itemId] === true);
  return remaining.length ? remaining : "all";
}

function formatSaveSuccessMessage(patch: Record<string, unknown>, backend: InstanceSettingsPayload["backend"]): string {
  if (Object.prototype.hasOwnProperty.call(patch, "hiddenModelIds")) {
    return "模型显示设置已保存，已有会话继续使用当前模型。";
  }
  if (Object.prototype.hasOwnProperty.call(patch, "disableAutoUpdate")) {
    const disabled = Boolean(patch.disableAutoUpdate);
    if (backend === "antigravity") {
      return disabled ? "已禁用自动升级，Elves 将不再在启动与空闲时自动运行 agy update。" : "已开启自动升级，Elves 将在空闲时按计划自动更新 Antigravity CLI。";
    }
    return disabled ? "已禁用自动升级，不影响手动升级。" : "已恢复自动升级，新会话生效。";
  }
  if (["compactionModelEnabled", "compactionModel", "compactionModelMode"].some(k => Object.prototype.hasOwnProperty.call(patch, k))) {
    return "已保存，下次手动压缩时生效。";
  }
  return "已保存，新会话或重新加载后生效。";
}

export interface InstanceApiSubpageHeaderInfo {
  readonly instanceId: string;
  readonly backend: "codex" | "claude";
  readonly label: string;
}

export interface InstancesSectionProps {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  active?: boolean;
  selectedInstanceId?: string;
  onSelectedInstanceChange?: (instanceId: string) => void;
  onSubpageTitleChange?: (subpage: InstanceApiSubpageHeaderInfo | null) => void;
  apiSubpageControllerRef?: RefObject<InstanceApiSubpageHandle | null>;
}

const INITIAL_IO_STATE = {
  detecting: false,
  loading: false,
  showingSkeleton: false,
  manualReloading: false,
  saving: false,
  resettingMemories: false,
  needsRead: false,
  statusMessage: "",
};
type InstanceIoState = typeof INITIAL_IO_STATE;
type InstanceCoreContext = ReturnType<typeof useInstanceLocalState>["core"];

type RefreshOptions = {
  force?: boolean;
  bypassFresh?: boolean;
  keepRecord?: InstanceSettingsPayload | null;
  instanceOverride?: SettingsInstanceRecord | null;
  loginOp?: InstanceLoginOpState;
  onReconcileLogin?: (id: string, rec: InstanceSettingsPayload, resetExhausted: boolean) => void;
  onClearRuntimeTerminal?: (id: string, shouldClear: boolean) => void;
  onAfterSettled?: () => void;
};

/** 单实例设置 60s 热缓存 + 7 天 IDB 持久快照（60ms 竞速防闪骨架 + 核对前 blocked 锁写）读取器。 */
function useInstanceSettingsReader(runtimeBridge: SettingsRuntimeBridge, adapters: WorkspaceSettingsAdapters, active: boolean, core: InstanceCoreContext) {
  return useCallback(
    async (targetId: string, opts: RefreshOptions = {}) => {
      const {
        force = false,
        bypassFresh = false,
        keepRecord = null,
        instanceOverride = null,
        loginOp = DEFAULT_LOGIN_OP,
        onReconcileLogin,
        onClearRuntimeTerminal,
        onAfterSettled,
      } = opts;
      const { refs, patchIo, setRecord, setRecordIdentity, setInstances } = core;
      const version = ++refs.readGenRef.current;
      patchIo({ needsRead: false });

      const inst = instanceOverride ?? refs.instancesRef.current.find(item => item.id === targetId) ?? null;
      if (!targetId || !inst || inst.error || !runtimeBridge.platform.isConnected()) {
        setRecord(null);
        patchIo({
          showingSkeleton: false,
          loading: false,
          manualReloading: false,
          statusMessage: runtimeBridge.platform.isConnected() ? "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。" : "连接远程服务后可读取实例设置。",
        });
        return;
      }

      const cached = adapters.instance.peekInstanceSettings(targetId, "general", inst);
      // 遵循 DESIGN.md 第 29 条与基线 6072e9be6（instance-settings.js:2500）：同实例后台刷新或缓存瞬时缺失时保留已显示记录，
      // 禁止先 setRecord(null) 卸载主体卡片导致高度塌缩、页面滚动条被强制弹回顶部。
      const sameInstancePrev = refs.recordRef.current?.instanceId === targetId ? refs.recordRef.current : null;
      const initialRec = cached?.value ?? keepRecord ?? sameInstancePrev ?? null;
      if (initialRec !== refs.recordRef.current) setRecord(initialRec);
      setRecordIdentity(adapters.instance.getInstanceSettingsIdentity(targetId, "general", inst));

      const skipFresh = force || bypassFresh || initialRec?.runtime?.updating === true || needsLoginWatch(loginOp, initialRec);
      if (!skipFresh && cached?.fresh && initialRec) {
        patchIo({ needsRead: Boolean(cached.blocked), showingSkeleton: false, loading: false, manualReloading: false });
        onReconcileLogin?.(targetId, initialRec, false);
        return;
      }

      patchIo({
        needsRead: Boolean(force || cached?.blocked),
        loading: true,
        manualReloading: Boolean(force && initialRec),
        statusMessage: "",
        ...(force && !initialRec ? { showingSkeleton: true } : {}),
      });
      let hydrated = Boolean(initialRec);
      let skeletonTimer: ReturnType<typeof setTimeout> | null = null;
      if (!initialRec && !force) {
        skeletonTimer = setTimeout(() => {
          if (refs.mountedRef.current && refs.readGenRef.current === version && !hydrated) {
            patchIo({ showingSkeleton: true });
          }
        }, 65);
      }

      try {
        const res = await adapters.instance.readInstanceSettings(targetId, "general", {
          force,
          bypassFresh: skipFresh && !force,
          background: Boolean(initialRec) || !active,
          instance: inst,
          onHydratedSnapshot: (hit: CachedInstanceSettingsHit) => {
            if (!refs.mountedRef.current || refs.readGenRef.current !== version || refs.selectedIdRef.current !== targetId) return;
            hydrated = true;
            if (skeletonTimer !== null) clearTimeout(skeletonTimer);
            setRecord(hit.value);
            patchIo({ needsRead: hit.blocked, showingSkeleton: false });
          },
        });
        if (!refs.mountedRef.current || refs.readGenRef.current !== version || refs.selectedIdRef.current !== targetId) return;
        hydrated = true;
        const installFlipped = res.runtime != null && (inst.installed !== false) !== (res.runtime.installed !== false);
        setRecord(res);
        setRecordIdentity(adapters.instance.getInstanceSettingsIdentity(targetId, "general", inst));
        patchIo({ needsRead: false, showingSkeleton: false });
        onReconcileLogin?.(targetId, res, force);
        onClearRuntimeTerminal?.(targetId, force || installFlipped);

        if (installFlipped) {
          try {
            const sorted = await fetchSortedEnvironments(runtimeBridge, adapters.instance, true, { syncHostCatalog: true });
            if (refs.mountedRef.current && refs.readGenRef.current === version) {
              setInstances(sorted);
              setRecordIdentity(adapters.instance.getInstanceSettingsIdentity(targetId, "general", sorted.find(i => i.id === targetId) ?? inst));
            }
          } catch {
            if (refs.mountedRef.current && refs.readGenRef.current === version) {
              patchIo({ needsRead: true, statusMessage: "实例安装状态已变化，但实例目录同步失败，请点击「重新读取」重试。" });
            }
          }
        }
      } catch (error) {
        if (!refs.mountedRef.current || refs.readGenRef.current !== version || refs.selectedIdRef.current !== targetId || isAbortError(error)) return;
        const msg = toSettingsApiError(error, "读取实例设置失败。").message;
        patchIo({
          needsRead: true,
          showingSkeleton: false,
          statusMessage: refs.recordRef.current ? `后台核对失败，保留上次设置；重新读取后可继续修改。${msg}` : msg,
        });
      } finally {
        if (skeletonTimer !== null) clearTimeout(skeletonTimer);
        if (refs.mountedRef.current && refs.readGenRef.current === version && refs.selectedIdRef.current === targetId) {
          patchIo({ loading: false, manualReloading: false });
          onAfterSettled?.();
        }
      }
    },
    [active, adapters.instance, core, runtimeBridge],
  );
}

/** 封装双版本锁保存、显示模型队列回执、显示开关切换与清空本机 Codex 记忆动作。 */
function useInstanceMutations(params: {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  scope: string;
  canWrite: boolean;
  isUninstalled: boolean;
  currentInstance: SettingsInstanceRecord | null;
  core: InstanceCoreContext;
  visibilityQueue: { consumeQueued: () => string[] | null; resetQueue: () => void };
  triggerRefresh: (id: string, opts?: { force?: boolean; bypassFresh?: boolean }) => void;
}) {
  const { runtimeBridge, adapters, scope, canWrite, isUninstalled, currentInstance, core, visibilityQueue, triggerRefresh } = params;
  const { refs, patchIo, setRecord, setRecordIdentity, setDisplayOverrides } = core;
  // 按 6072e9be6 恢复（LP-0071）：旧位置 assets/harness/features/settings/instance-settings.js:2709-2746 & 11-compaction-fork-scheduled.case.mjs:5370
  // 记录同实例跨端推送的更高 instanceRevision，并在只读/跨端冲突后中止排队的旧隐藏模型保存以防覆盖他端配置。
  const externalInstanceRevRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!refs.mountedRef.current) return;
      if (change.instance && typeof change.instanceRevision === "number" && Number.isFinite(change.instanceRevision)) {
        const targetId = change.instanceId || refs.selectedIdRef.current;
        if (targetId) {
          const prev = externalInstanceRevRef.current.get(targetId) ?? 0;
          if (change.instanceRevision > prev) externalInstanceRevRef.current.set(targetId, change.instanceRevision);
          if (targetId === refs.selectedIdRef.current && refs.ioRef.current.saving) {
            refs.externalRefreshRef.current = true;
          }
        }
      }
    });
  }, [refs, runtimeBridge.sharedSettings]);

  const saveInstancePatch = useCallback(
    async (patch: Record<string, unknown>, expectedOverride?: { revision: string; preferenceRevision: string }): Promise<string> => {
      const id = refs.selectedIdRef.current;
      const before = refs.recordRef.current;
      const inst = refs.instancesRef.current.find(item => item.id === id) ?? null;
      const isHiddenOnly = Object.keys(patch).length === 1 && Object.prototype.hasOwnProperty.call(patch, "hiddenModelIds");
      if (!before || !inst) return "当前无法保存，请重新读取核对。";
      // 按 6072e9be6 恢复（LP-0712）：旧位置 assets/harness/features/settings/instance-settings.js:2692
      const savedScope = runtimeBridge.platform.authorizationScope();
      const expected = expectedOverride ?? { revision: before.revision, preferenceRevision: before.preferenceRevision };
      const identity = adapters.instance.getInstanceSettingsIdentity(id, "general", inst);

      refs.readGenRef.current += 1;
      patchIo({ saving: true, statusMessage: "" });
      let keepHiddenSaving = false;
      try {
        const updated = await adapters.instance.saveInstanceSettings({
          instanceId: id,
          section: "general",
          settings: patch,
          expectedRevision: expected.revision,
          expectedPreferenceRevision: expected.preferenceRevision,
          instance: inst,
        });
        if (!refs.mountedRef.current || refs.selectedIdRef.current !== id || runtimeBridge.platform.authorizationScope() !== savedScope) {
          // 按 6072e9be6 恢复（LP-0712）：授权 scope 变更导致弹窗随页卸载时，仍通过全局 Toast 显式告知归属不匹配。
          const mismatchMsg = "保存结果不属于当前实例或授权。";
          showToast(mismatchMsg, { variant: "error" });
          return mismatchMsg;
        }
        if (identity !== adapters.instance.getInstanceSettingsIdentity(id, "general", inst)) {
          throw new Error("实例或服务已变化，请重新读取核对保存结果。");
        }
        if (isHiddenOnly && JSON.stringify(updated.settings.hiddenModelIds) !== JSON.stringify(patch.hiddenModelIds)) {
          throw new Error("保存结果与所选设置不一致，请重新读取核对。");
        }
        setRecord(updated);
        setRecordIdentity(identity);
        const cacheBlockedAfterSave = adapters.instance.peekInstanceSettings(id, "general", inst)?.blocked === true;
        const latestExternalRev = externalInstanceRevRef.current.get(id) ?? 0;
        const staleByExternalRev = latestExternalRev > 0 && (typeof updated.instanceRevision !== "number" || updated.instanceRevision < latestExternalRev);
        if (cacheBlockedAfterSave || staleByExternalRev) {
          if (staleByExternalRev) adapters.instance.invalidateInstanceSettings(id);
          patchIo({ needsRead: true });
          refs.externalRefreshRef.current = true;
        } else {
          patchIo({ needsRead: false });
        }

        if (["ultraReasoningEnabled", "defaultServiceTier", "hiddenModelIds"].some(k => Object.prototype.hasOwnProperty.call(patch, k))) {
          notifyModelCatalogHardReset(runtimeBridge, scope, id, {
            forceModels: !Object.prototype.hasOwnProperty.call(patch, "hiddenModelIds"),
            clearUltra: updated.backend === "codex" && updated.settings.ultraReasoningEnabled === false,
          });
        }
        const canChainHiddenSave =
          !cacheBlockedAfterSave && !staleByExternalRev && !refs.externalRefreshRef.current && !runtimeBridge.platform.readOnly() && !updated.readOnly;
        if (
          isHiddenOnly &&
          canChainHiddenSave &&
          refs.mountedRef.current &&
          refs.selectedIdRef.current === id &&
          runtimeBridge.platform.authorizationScope() === savedScope
        ) {
          const followUp = visibilityQueue.consumeQueued();
          if (followUp && JSON.stringify(followUp) !== JSON.stringify(updated.settings.hiddenModelIds)) {
            keepHiddenSaving = true;
            patchIo({ saving: false });
            return await saveInstancePatch({ hiddenModelIds: followUp }, { revision: updated.revision, preferenceRevision: updated.preferenceRevision });
          }
        }
        patchIo({ statusMessage: formatSaveSuccessMessage(patch, updated.backend) });
        return "";
      } catch (error) {
        if (isAbortError(error)) {
          await runtimeBridge.platform.waitForAuthSettled?.();
        }
        if (
          runtimeBridge.platform.authorizationScope() !== savedScope ||
          (isAbortError(error) && (!refs.mountedRef.current || refs.selectedIdRef.current !== id))
        ) {
          const msg = "保存结果不属于当前实例或授权。";
          showToast(msg, { variant: "error" });
          return msg;
        }
        const failure = `${toSettingsApiError(error, "保存实例设置失败。").message} 未自动重复保存，请重新读取核对。`;
        if (refs.mountedRef.current && refs.selectedIdRef.current === id && runtimeBridge.platform.authorizationScope() === savedScope) {
          setRecord(before);
          patchIo({ needsRead: true, statusMessage: failure });
        }
        return failure;
      } finally {
        if (!keepHiddenSaving) {
          if (isHiddenOnly) visibilityQueue.resetQueue();
          if (refs.mountedRef.current && refs.selectedIdRef.current === id && runtimeBridge.platform.authorizationScope() === savedScope) {
            patchIo({ saving: false });
            if (refs.externalRefreshRef.current) {
              refs.externalRefreshRef.current = false;
              triggerRefresh(id, { bypassFresh: true });
            }
          }
        }
      }
    },
    [adapters.instance, patchIo, refs, runtimeBridge, scope, setRecord, setRecordIdentity, triggerRefresh, visibilityQueue],
  );

  // 用户要求实例显示设置跨端共享；只改显示入口，不停止任一实例的原生任务。（LP-0665 按 6072e9be6 恢复）
  const toggleDisplay = useCallback(
    async (checked: boolean) => {
      const id = refs.selectedIdRef.current;
      if (!id || !currentInstance || isUninstalled || !runtimeBridge.sharedSettings.sharedSettingsWritable()) return;
      setDisplayOverrides(prev => ({ ...prev, [id]: checked }));
      try {
        if (runtimeBridge.hostActions.setInstanceDisplay) {
          await runtimeBridge.hostActions.setInstanceDisplay(id, checked);
        } else {
          const snap = runtimeBridge.sharedSettings.getSnapshot();
          // 首次从类型默认值切换到逐实例开关时，仅固化已安装实例的当前显示态，不将尚未安装的默认槽位提前锁死为 false。
          const prevMap =
            extractInstanceDisplayPreferences(snap.settings).sessionInstances ??
            Object.fromEntries(refs.instancesRef.current.filter(item => item.installed || item.id === id).map(item => [item.id, item.displayed]));
          const nextMap = { ...prevMap, [id]: checked };
          const patch: Record<string, unknown> = { sessionInstances: nextMap };
          const nextFilter = reconcileSessionFilterOnDisplayChange(snap.settings.sessionFilter, nextMap, refs.instancesRef.current);
          if (nextFilter !== undefined) {
            patch.sessionFilter = nextFilter;
          }
          await runtimeBridge.sharedSettings.saveSharedSettings(patch, { base: snap.settings, expectedRevision: snap.revision });
          runtimeBridge.hostActions.renderSidebar();
          runtimeBridge.hostActions.updateComposer();
        }
      } catch (error) {
        setDisplayOverrides(prev => {
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
        showToast(toSettingsApiError(error, "更新显示状态失败。").message, { variant: "error" });
      }
    },
    [currentInstance, isUninstalled, refs.instancesRef, refs.selectedIdRef, runtimeBridge, setDisplayOverrides],
  );

  // 按 6072e9be6 恢复（LP-0710）：旧位置 assets/harness/features/settings/instance-settings.js:2453-2495
  const resetCodexMemories = useCallback(async () => {
    const id = refs.selectedIdRef.current;
    const before = refs.recordRef.current;
    const inst = refs.instancesRef.current.find(item => item.id === id) ?? null;
    if (!canWrite || !before || before.backend !== "codex" || id !== "codex:local") return;
    const savedScope = runtimeBridge.platform.authorizationScope();
    const identity = adapters.instance.getInstanceSettingsIdentity(id, "general", inst);
    refs.readGenRef.current += 1;
    patchIo({ resettingMemories: true, statusMessage: "" });
    try {
      const updated = await adapters.instance.resetInstanceMemories({
        instanceId: id,
        expectedRevision: before.revision,
        expectedPreferenceRevision: before.preferenceRevision,
        instance: inst,
      });
      if (!refs.mountedRef.current || refs.selectedIdRef.current !== id || runtimeBridge.platform.authorizationScope() !== savedScope) return;
      const latestInst = refs.instancesRef.current.find(item => item.id === id) ?? null;
      if (identity !== adapters.instance.getInstanceSettingsIdentity(id, "general", latestInst)) {
        throw new Error("实例或服务已变化，请重新读取核对结果。");
      }
      setRecord(updated);
      setRecordIdentity(identity);
      patchIo({ needsRead: false, statusMessage: "已删除本机上的全部 Codex 记忆。" });
      showToast("已删除本机上的全部 Codex 记忆", { variant: "success" });
    } catch (error) {
      if (refs.mountedRef.current && refs.selectedIdRef.current === id && runtimeBridge.platform.authorizationScope() === savedScope) {
        setRecord(before);
        const msg = toSettingsApiError(error, "删除 Codex 记忆失败。").message;
        patchIo({ needsRead: true, statusMessage: msg });
        showToast(msg, { variant: "error" });
      }
    } finally {
      if (refs.mountedRef.current && refs.selectedIdRef.current === id && runtimeBridge.platform.authorizationScope() === savedScope) {
        patchIo({ resettingMemories: false });
        if (refs.externalRefreshRef.current) {
          refs.externalRefreshRef.current = false;
          triggerRefresh(id, { bypassFresh: true });
        }
      }
    }
  }, [adapters.instance, canWrite, patchIo, refs, runtimeBridge, setRecord, setRecordIdentity, triggerRefresh]);

  return { saveInstancePatch, toggleDisplay, resetCodexMemories };
}

function useInstanceLocalState(scope: string, selectedInstanceId?: string, onSelectedInstanceChange?: (id: string) => void) {
  const [instances, setInstances] = useState<SettingsInstanceRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>(() => selectedInstanceId || readRememberedSettingsInstance(scope));
  const [record, setRecord] = useState<InstanceSettingsPayload | null>(null);
  const [recordIdentity, setRecordIdentity] = useState("");
  const [io, setIo] = useState<InstanceIoState>(INITIAL_IO_STATE);
  const [emailRevealed, setEmailRevealed] = useState(false);
  const [displayOverrides, setDisplayOverrides] = useState<Record<string, boolean>>({});
  const [apiSubpage, setApiSubpage] = useState<InstanceApiSubpageHeaderInfo | null>(null);
  const [resetMemoryDialogOpen, setResetMemoryDialogOpen] = useState(false);

  const patchIo = useCallback((patch: Partial<InstanceIoState>) => setIo(prev => ({ ...prev, ...patch })), []);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const instancesRef = useRef(instances);
  const recordRef = useRef(record);
  const ioRef = useRef(io);
  const apiSubpageRef = useRef(apiSubpage);
  const userSelectedRef = useRef(false);
  const readGenRef = useRef(0);
  const catalogSyncSeqRef = useRef(0);
  const externalRefreshRef = useRef(false);

  selectedIdRef.current = selectedId;
  instancesRef.current = instances;
  recordRef.current = record;
  ioRef.current = io;
  apiSubpageRef.current = apiSubpage;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      readGenRef.current += 1;
      catalogSyncSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (selectedInstanceId && selectedInstanceId !== selectedIdRef.current) {
      setSelectedId(selectedInstanceId);
      setEmailRevealed(false);
    }
  }, [selectedInstanceId]);

  const applySelectedId = useCallback(
    (nextId: string, opts: { remember?: boolean; userInitiated?: boolean } = {}) => {
      if (opts.userInitiated) userSelectedRef.current = true;
      const changed = selectedIdRef.current !== nextId;
      selectedIdRef.current = nextId;
      setSelectedId(nextId);
      if (opts.remember && nextId) rememberSettingsInstance(nextId, scope);
      if (changed) onSelectedInstanceChange?.(nextId);
    },
    [onSelectedInstanceChange, scope],
  );

  const core = useMemo(
    () => ({
      refs: { mountedRef, selectedIdRef, instancesRef, recordRef, ioRef, apiSubpageRef, userSelectedRef, readGenRef, catalogSyncSeqRef, externalRefreshRef },
      setInstances,
      setRecord,
      setRecordIdentity,
      patchIo,
      setDisplayOverrides,
    }),
    [patchIo],
  );

  return {
    instances,
    selectedId,
    record,
    recordIdentity,
    io,
    emailRevealed,
    setEmailRevealed,
    displayOverrides,
    apiSubpage,
    setApiSubpage,
    resetMemoryDialogOpen,
    setResetMemoryDialogOpen,
    core,
    applySelectedId,
  };
}

/** 组合单实例全部子控制器（读缓存、认证登录、运行时升级、目录同步、设置保存与 API 二级子页切换）。 */
function useInstancesController(props: InstancesSectionProps) {
  const { runtimeBridge, adapters, active = true, selectedInstanceId, onSelectedInstanceChange, onSubpageTitleChange } = props;
  const scope = runtimeBridge.platform.authorizationScope();
  const s = useInstanceLocalState(scope, selectedInstanceId, onSelectedInstanceChange);
  const { io, core } = s;
  const apiReturnFocusRef = useRef<HTMLButtonElement | null>(null);
  const authRef = useRef<ReturnType<typeof useInstanceAuthController> | null>(null);
  const runtimeRef = useRef<ReturnType<typeof useInstanceRuntimeController> | null>(null);
  const savePatchRef = useRef<(patch: Record<string, unknown>, exp?: { revision: string; preferenceRevision: string }) => Promise<string>>(async () => "");

  const refreshRecord = useInstanceSettingsReader(runtimeBridge, adapters, active, core);
  const triggerRefresh = useCallback(
    (targetId: string, opts: Pick<RefreshOptions, "force" | "bypassFresh" | "keepRecord" | "instanceOverride"> = {}) => {
      void refreshRecord(targetId, {
        ...opts,
        loginOp: authRef.current?.loginOpsRef.current[targetId] ?? DEFAULT_LOGIN_OP,
        onReconcileLogin: (id, rec, resetExhausted) => authRef.current?.reconcileFor(id, rec, { resetExhausted }),
        onClearRuntimeTerminal: (id, shouldClear) => {
          const cur = runtimeRef.current?.runtimeOpsRef.current[id];
          if (shouldClear && cur && (cur.phase === "error" || cur.phase === "success")) runtimeRef.current?.setRuntimeOpFor(id, null);
        },
        onAfterSettled: () => {
          if (core.refs.externalRefreshRef.current) {
            core.refs.externalRefreshRef.current = false;
            triggerRefresh(targetId);
          } else authRef.current?.flushPendingFocusRefresh();
        },
      });
    },
    [core.refs.externalRefreshRef, refreshRecord],
  );

  const currentInstance = useMemo(() => s.instances.find(item => item.id === s.selectedId) ?? null, [s.instances, s.selectedId]);
  const canOpenDesktopApi = runtimeBridge.platform.capabilities.desktopInstanceApiSettings === true;
  const connected = runtimeBridge.platform.isConnected();
  const globalReadOnly = runtimeBridge.platform.readOnly();
  const isUninstalled = currentInstance?.installed === false || s.record?.runtime?.installed === false;
  const busyFlags = useMemo(
    () => ({ loading: io.loading, detecting: io.detecting, saving: io.saving, resettingMemories: io.resettingMemories }),
    [io.detecting, io.loading, io.resettingMemories, io.saving],
  );

  // 按 6072e9be6 恢复（LP-0712）：旧位置 assets/harness/features/settings/instance-settings.js:412-419
  const flushExternalRefreshIfIdle = useCallback(() => {
    if (!core.refs.externalRefreshRef.current || !core.refs.mountedRef.current || !active || Boolean(core.refs.apiSubpageRef.current)) return;
    const curIo = core.refs.ioRef.current;
    if (curIo.saving || curIo.resettingMemories || curIo.detecting || curIo.loading) return;
    const curId = core.refs.selectedIdRef.current;
    if (!curId) return;
    const loginOp = authRef.current?.loginOpsRef.current[curId] ?? DEFAULT_LOGIN_OP;
    if (isLoginOpBusyPhase(loginOp.phase)) return;
    const runtimePhase = runtimeRef.current?.runtimeOpsRef.current[curId]?.phase ?? "idle";
    if (runtimePhase === "checking" || runtimePhase === "upgrading" || runtimePhase === "installing") return;
    core.refs.externalRefreshRef.current = false;
    triggerRefresh(curId, { force: true });
  }, [active, core.refs, triggerRefresh]);

  const auth = useInstanceAuthController({
    active,
    suspended: Boolean(s.apiSubpage),
    selectedId: s.selectedId,
    selectedLabel: currentInstance?.label || s.selectedId,
    record: s.record,
    busyFlags,
    canOpenDesktopApi,
    scope,
    instanceAdapter: adapters.instance,
    runtimeBridge,
    onRecordChange: core.setRecord,
    onStatusMessage: msg => core.patchIo({ statusMessage: msg }),
    onResetEmailReveal: () => s.setEmailRevealed(false),
    onRequestRefresh: (id, opts) => triggerRefresh(id, opts),
    onFlushExternalRefresh: flushExternalRefreshIfIdle,
    isRuntimeBusy: id => {
      const phase = runtimeRef.current?.runtimeOpsRef.current[id]?.phase ?? "idle";
      return phase === "checking" || phase === "upgrading" || phase === "installing";
    },
  });
  authRef.current = auth;

  const currentIdentity = useMemo(
    () => (s.selectedId ? adapters.instance.getInstanceSettingsIdentity(s.selectedId, "general", currentInstance) : ""),
    [adapters.instance, s.selectedId, currentInstance],
  );
  const identityActionBase = Boolean(
    connected &&
      !globalReadOnly &&
      !s.record?.readOnly &&
      !io.detecting &&
      s.record &&
      currentInstance &&
      !currentInstance.error &&
      s.record.backend === currentInstance.backend &&
      s.recordIdentity === currentIdentity,
  );
  const identityWritable = identityActionBase && !io.needsRead;
  const cacheBlocked = s.selectedId ? adapters.instance.peekInstanceSettings(s.selectedId, "general", currentInstance)?.blocked === true : false;
  const loginBusy = isLoginOpBusyPhase(auth.currentLoginOp.phase);

  const runtime = useInstanceRuntimeController({
    active,
    suspended: Boolean(s.apiSubpage),
    selectedId: s.selectedId,
    instancesRef: core.refs.instancesRef,
    record: s.record,
    canWrite: identityWritable && !cacheBlocked && !io.saving && !io.resettingMemories && !loginBusy,
    busyFlags,
    scope,
    instanceAdapter: adapters.instance,
    runtimeBridge,
    onRetireRead: () => {
      core.refs.readGenRef.current += 1;
    },
    onRecordApplied: (id, next, nextId, nextNeedsRead, msg) => {
      if (core.refs.selectedIdRef.current !== id) return;
      core.setRecord(next);
      if (nextId !== undefined) core.setRecordIdentity(nextId);
      core.patchIo({ ...(nextNeedsRead !== undefined ? { needsRead: nextNeedsRead } : {}), ...(msg !== undefined ? { statusMessage: msg } : {}) });
    },
    onInstancesUpdated: core.setInstances,
    onRequestRefresh: (id, opts) => triggerRefresh(id, opts),
  });
  runtimeRef.current = runtime;

  const canWrite = identityWritable && !cacheBlocked && !io.saving && !io.resettingMemories && !loginBusy && !(runtime.localBusy || runtime.remoteUpdating);
  const canOperateIdentity = identityActionBase && !io.saving && !io.resettingMemories && !loginBusy && !(runtime.localBusy || runtime.remoteUpdating);
  const canReadPrompt = Boolean(connected && s.record && s.recordIdentity === currentIdentity && !io.detecting && !io.saving && !io.resettingMemories);
  const visibilityQueue = useModelVisibilityQueue({ canWrite, identityWritable, onSaveHiddenIds: next => savePatchRef.current({ hiddenModelIds: next }) });
  const mutations = useInstanceMutations({ runtimeBridge, adapters, scope, canWrite, isUninstalled, currentInstance, core, visibilityQueue, triggerRefresh });
  savePatchRef.current = mutations.saveInstancePatch;

  const catalogBusyFlags = useMemo(
    () => ({
      saving: io.saving,
      resettingMemories: io.resettingMemories,
      detecting: io.detecting,
      loading: io.loading,
      loginBusy,
      localRuntimeBusy: runtime.localBusy,
    }),
    [io.detecting, io.loading, io.resettingMemories, io.saving, loginBusy, runtime.localBusy],
  );

  const handleReloadAll = useInstanceCatalogSync({
    runtimeBridge,
    instanceAdapter: adapters.instance,
    scope,
    active,
    suspended: Boolean(s.apiSubpage),
    selectedInstanceId,
    refs: core.refs,
    runtimeOpsRef: runtime.runtimeOpsRef,
    loginOpsRef: auth.loginOpsRef,
    busyFlags: catalogBusyFlags,
    setInstances: core.setInstances,
    setRecord: core.setRecord,
    setDisplayOverrides: core.setDisplayOverrides,
    patchIo: core.patchIo,
    applySelectedId: s.applySelectedId,
    triggerRefresh,
  });

  const onSubpageTitleChangeRef = useRef(onSubpageTitleChange);
  onSubpageTitleChangeRef.current = onSubpageTitleChange;
  useEffect(
    () => () => {
      // 用户要求按方案 B：从会话实例进入 API 设置子页时，外层顶部主标题原地切为「API 设置」（右侧附当前实例标识）
      // 并隐藏「按实例管理…」说明块；返回会话实例页、保存完成或销毁页面时同步还原。（LP-0072 按 6072e9be6 恢复）
      if (core.refs.apiSubpageRef.current && onSubpageTitleChangeRef.current) {
        onSubpageTitleChangeRef.current(null);
      }
    },
    [core.refs.apiSubpageRef],
  );

  const openApiSubpage = (triggerEl?: HTMLButtonElement | null) => {
    if (!s.record || s.record.backend === "antigravity" || !canOpenDesktopApi || s.record.connection?.canConfigureApi !== true) return;
    apiReturnFocusRef.current = triggerEl ?? null;
    const next: InstanceApiSubpageHeaderInfo = { instanceId: s.selectedId, backend: s.record.backend, label: currentInstance?.label || s.selectedId };
    s.setApiSubpage(next);
    onSubpageTitleChange?.(next);
  };

  const closeApiSubpage = (saved: boolean) => {
    const targetId = s.apiSubpage?.instanceId ?? s.selectedId;
    s.setApiSubpage(null);
    onSubpageTitleChange?.(null);
    if (saved) {
      adapters.instance.invalidateInstanceSettings(targetId);
      notifyModelCatalogHardReset(runtimeBridge, scope, targetId, { forceModels: true });
      void runtimeBridge.hostActions.syncInstanceCatalog(false).catch(() => {});
      triggerRefresh(targetId, { force: true });
    } else if (core.refs.externalRefreshRef.current || adapters.instance.peekInstanceSettings(s.selectedId, "general", currentInstance)?.blocked) {
      core.refs.externalRefreshRef.current = false;
      triggerRefresh(s.selectedId);
    }
    const focusEl = apiReturnFocusRef.current;
    apiReturnFocusRef.current = null;
    if (focusEl?.isConnected && !focusEl.disabled) queueMicrotask(() => focusEl.focus({ preventScroll: true }));
  };

  return {
    s,
    io,
    core,
    currentInstance,
    canOpenDesktopApi,
    connected,
    globalReadOnly,
    isUninstalled,
    auth,
    runtime,
    identityWritable,
    loginBusy,
    canWrite,
    canOperateIdentity,
    canReadPrompt,
    visibilityQueue,
    mutations,
    handleReloadAll,
    triggerRefresh,
    openApiSubpage,
    closeApiSubpage,
  };
}

export function InstanceGeneralBody({
  ctrl,
  runtimeBridge,
  effectiveHidden,
  showManualReloadSpinner,
}: {
  ctrl: ReturnType<typeof useInstancesController>;
  runtimeBridge: SettingsRuntimeBridge;
  effectiveHidden: readonly string[];
  showManualReloadSpinner: boolean;
}) {
  const { s, io, core, currentInstance, canOpenDesktopApi, globalReadOnly, canWrite, identityWritable, canReadPrompt, runtime, visibilityQueue, mutations } =
    ctrl;
  const { record } = s;
  return (
    <RevalidatingContainer revalidating={showManualReloadSpinner}>
      <div className="flex flex-col gap-5">
        {record ? (
          <>
            {record.runtime ? (
              <InstanceRuntimeCard
                instanceLabel={currentInstance?.label || s.selectedId}
                backend={record.backend}
                runtime={record.runtime}
                disableAutoUpdate={typeof record.settings.disableAutoUpdate === "boolean" ? record.settings.disableAutoUpdate : undefined}
                readOnly={Boolean(record.readOnly || globalReadOnly)}
                readOnlyReason={record.readOnlyReason}
                canWrite={canWrite}
                canManageRuntime={canOpenDesktopApi}
                runtimeOp={runtime.currentOp}
                onCheckUpdate={() => void runtime.runAction("checkUpdate")}
                onUpgrade={() => void runtime.runAction("upgrade")}
                onInstall={() => void runtime.runAction("install")}
                onToggleDisableAutoUpdate={checked => void mutations.saveInstancePatch({ disableAutoUpdate: checked })}
                onCopyText={text => runtimeBridge.hostActions.copyText(text, { silent: true })}
              />
            ) : null}
            {record.runtime?.installed === false ? (
              <p className="m-0 px-0.5 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted">
                安装完成后即可在此配置接入方式、显示模型与实例选项，并开启「显示此实例」使用。
              </p>
            ) : (
              <>
                {Array.isArray(record.settings.hiddenModelIds) ? (
                  <ModelVisibilityPicker
                    models={record.models ?? []}
                    hiddenModelIds={effectiveHidden}
                    capabilityError={record.capabilityError}
                    disabled={!(visibilityQueue.savingHiddenRef.current ? identityWritable : canWrite)}
                    onChangeHiddenModelIds={visibilityQueue.submitHiddenIds}
                  />
                ) : null}
                <ExtraSettingsCards
                  instanceId={s.selectedId}
                  record={record}
                  recordIdentity={s.recordIdentity}
                  canWrite={canWrite}
                  canReadPrompt={canReadPrompt}
                  onSaveSetting={mutations.saveInstancePatch}
                  onRequestResetMemories={() => s.setResetMemoryDialogOpen(true)}
                  onValidationError={msg => core.patchIo({ statusMessage: msg })}
                />
              </>
            )}
          </>
        ) : (io.showingSkeleton || io.detecting) && !io.statusMessage ? (
          <InstanceSettingsSkeleton />
        ) : null}
      </div>
    </RevalidatingContainer>
  );
}

/** 「设置 → 智能体 → 会话实例」8 区块主容器与本机 API 设置二级子页。 */
export function InstancesSection(props: InstancesSectionProps) {
  const { runtimeBridge, adapters, apiSubpageControllerRef } = props;
  const ctrl = useInstancesController(props);
  const {
    s,
    io,
    currentInstance,
    canOpenDesktopApi,
    connected,
    globalReadOnly,
    isUninstalled,
    auth,
    runtime,
    loginBusy,
    canOperateIdentity,
    visibilityQueue,
    mutations,
  } = ctrl;

  if (s.apiSubpage) {
    return (
      <InstanceApiSubpage
        instanceId={s.apiSubpage.instanceId}
        instanceLabel={s.apiSubpage.label}
        backend={s.apiSubpage.backend}
        instanceAdapter={adapters.instance}
        capabilities={runtimeBridge.platform.capabilities}
        readOnly={globalReadOnly}
        onBack={() => ctrl.closeApiSubpage(false)}
        onSaved={() => ctrl.closeApiSubpage(true)}
        controllerRef={apiSubpageControllerRef}
      />
    );
  }

  const displayPrefs = extractInstanceDisplayPreferences(runtimeBridge.sharedSettings.getSnapshot().settings);
  const isDisplayed =
    !isUninstalled &&
    (s.selectedId in s.displayOverrides
      ? Boolean(s.displayOverrides[s.selectedId])
      : currentInstance
        ? computeInstanceDisplayed(currentInstance, displayPrefs)
        : false);
  const effectiveHidden =
    visibilityQueue.pendingHidden ?? (Array.isArray(s.record?.settings.hiddenModelIds) ? (s.record.settings.hiddenModelIds as string[]) : []);
  // 用户要求：已有零跳动骨架、持久化缓存静默更新或锁宽重读按钮时，底栏不再重复显示“正在读取实例设置…”文案；
  // 仅保留明确的业务状态反馈（保存、删除记忆、只读提示与错误说明）。
  const footerStatus = io.resettingMemories
    ? "正在删除 Codex 记忆…"
    : io.saving
      ? "正在保存…"
      : io.statusMessage || (s.record?.readOnly || globalReadOnly ? s.record?.readOnlyReason || "当前为只读访问" : "");
  const showManualReloadSpinner = io.manualReloading && io.loading && Boolean(s.record);
  const controlsLocked = io.detecting || io.saving || io.resettingMemories || loginBusy;
  const displaySwitchDisabled =
    io.detecting ||
    io.saving ||
    io.resettingMemories ||
    !currentInstance ||
    isUninstalled ||
    !connected ||
    !runtimeBridge.sharedSettings.sharedSettingsWritable();

  return (
    <div className="flex flex-col gap-[26px] max-[760px]:gap-5" data-testid="settings-section-instances">
      <InstanceHeaderCard
        instances={s.instances}
        selectedId={s.selectedId}
        currentInstance={currentInstance}
        record={s.record}
        loadingSkeleton={!s.record && (io.showingSkeleton || io.detecting) && !io.statusMessage}
        controlsLocked={controlsLocked}
        isUninstalled={isUninstalled}
        isDisplayed={isDisplayed}
        displaySwitchDisabled={displaySwitchDisabled}
        loginOp={auth.currentLoginOp}
        canOpenDesktopApi={canOpenDesktopApi}
        canOperateIdentity={canOperateIdentity}
        emailRevealed={s.emailRevealed}
        onSelectInstance={nextId => {
          if (controlsLocked) return;
          visibilityQueue.resetQueue();
          s.setEmailRevealed(false);
          s.applySelectedId(nextId, { remember: true, userInitiated: true });
          ctrl.triggerRefresh(nextId, { instanceOverride: s.instances.find(item => item.id === nextId) ?? null });
        }}
        onToggleDisplay={checked => void mutations.toggleDisplay(checked)}
        onToggleEmailRevealed={() => s.setEmailRevealed(v => !v)}
        onOpenApiSettings={ctrl.openApiSubpage}
        onStartLogin={() => void auth.startLogin(s.selectedId, false)}
        onStartLogout={() => {
          if (canOperateIdentity && s.selectedId) {
            auth.requestLogout(s.selectedId, currentInstance?.label || s.selectedId, s.record?.backend ?? currentInstance?.backend ?? "codex");
          }
        }}
      />
      <InstanceGeneralBody ctrl={ctrl} runtimeBridge={runtimeBridge} effectiveHidden={effectiveHidden} showManualReloadSpinner={showManualReloadSpinner} />
      {/* 按 6072e9be6 恢复（LP-0704）：旧位置 assets/harness/features/settings/instance-settings.js:480-486 */}
      <SettingsPageFooter
        status={footerStatus}
        statusTone="muted"
        onReload={() => void ctrl.handleReloadAll()}
        reloadAriaLabel="重新读取当前实例设置"
        reloading={showManualReloadSpinner}
        reloadDisabled={controlsLocked || io.loading || runtime.localBusy || !connected}
      />
      <InstanceAuthDialogs {...auth.dialogProps} />
      <ConfirmDialog
        open={s.resetMemoryDialogOpen}
        onOpenChange={s.setResetMemoryDialogOpen}
        title="删除全部 Codex 记忆？"
        description="将清空本机全部 Codex 记忆，无法撤销。"
        tone="danger"
        confirmLabel="确认删除"
        cancelLabel="取消"
        onConfirm={() => {
          s.setResetMemoryDialogOpen(false);
          void mutations.resetCodexMemories();
        }}
      />
    </div>
  );
}
