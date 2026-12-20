import { ConfirmDialog, SkeletonBox, Textarea } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type InstructionLineEnding,
  type InstanceInstructionsResult,
  deleteInstructionDraft,
  getInstructionDraft,
  hasInstructionDraft,
  normalizeInstructionText,
  setInstructionDraft,
} from "../adapter/configAdapter";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import { type SettingsInstanceRecord, sortInstancesForSettings } from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import type { WorkspaceSettingsAdapters } from "../settingsAdapter";
import { InstanceSelectField } from "../shared/InstanceSelectField";
import { SettingsCard, SettingsPageFooter } from "../shared/SettingRow";

export interface InstructionsSectionProps {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  active?: boolean;
  preferredInstanceId?: string;
}

// 用户要求只选择会话实例，编辑其用户级全局指令；实例身份同时隔离各环境的未保存草稿。
// 用户要求正常读取后不显示“已读取”；检测、读取及撤销编辑恢复原文时显示基线默认说明文案（对齐 dialog.js:647）。
const DEFAULT_DESCRIPTION = "保存至所选实例的用户级全局指令文件，重新加载后生效。";
// 按 6072e9be6 恢复（LP-0719）：跨设置子页切走再返回时按 scope 记忆上次选中实例及已知实例指纹，确保暂不可用实例的草稿与禁选项不丢失。
const lastSelectedInstructionByScope = new Map<string, string>();
const lastKnownInstructionInstances = new Map<string, SettingsInstanceRecord>();

interface ActiveInstructionRecord {
  instanceId: string;
  fingerprint: string;
  owner: string;
  path: string;
  content: string;
  lineEnding: InstructionLineEnding;
  revision: string;
  exists: boolean;
}

function buildInstanceFingerprint(inst: SettingsInstanceRecord | undefined): string {
  if (!inst) return "";
  return JSON.stringify([inst.backend, inst.environmentId ?? "", inst.distribution ?? "", inst.user ?? "", inst.home ?? "", inst.executable ?? ""]);
}

function buildInstanceOwner(runtimeBridge: SettingsRuntimeBridge, id: string, fingerprint: string): string {
  if (!id) return "";
  const scope = runtimeBridge.platform.authorizationScope();
  const epoch = runtimeBridge.sharedSettings.getSnapshot().epoch ?? "";
  const connVer = runtimeBridge.platform.nativeConnectionVersion?.() ?? 0;
  const readOnly = runtimeBridge.platform.readOnly();
  return JSON.stringify([scope, epoch, connVer, readOnly, id, fingerprint]);
}

function resolveFallbackBackend(id: string): SettingsInstanceRecord["backend"] {
  const prefix = id.split(":")[0];
  return prefix === "claude" || prefix === "antigravity" ? prefix : "codex";
}

// 实例暂不可用时保留原目标（带「暂不可用」描述与原图标），不能把旧指令和草稿悄悄配给另一个本机/WSL 文件。（LP-0719 按 6072e9be6 恢复）
function buildDisplayInstances(
  instances: SettingsInstanceRecord[],
  selectedId: string,
  knownInstances: ReadonlyMap<string, SettingsInstanceRecord>,
): SettingsInstanceRecord[] {
  if (!selectedId || instances.some(item => item.id === selectedId)) return instances;
  const prev = knownInstances.get(selectedId) ?? lastKnownInstructionInstances.get(selectedId);
  const unavailableItem: SettingsInstanceRecord = {
    ...(prev ?? {
      id: selectedId,
      name: selectedId,
      label: selectedId,
      backend: resolveFallbackBackend(selectedId),
      environmentId: "",
      distribution: "",
      user: "",
      home: "",
      executable: "",
      installed: true,
      ready: false,
      displayed: true,
      isWsl: false,
      connectionStatus: "error",
      models: [],
      hiddenModelIds: [],
    }),
    installed: true,
    ready: false,
    error: "暂不可用",
  };
  return [...instances, unavailableItem];
}

// 按 6072e9be6 恢复（LP-0719）：旧位置 features/settings/remote-settings.js:243-301
async function executeInstructionSave(params: {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  scope: string;
  refs: {
    mountedRef: React.RefObject<boolean>;
    selectedIdRef: React.RefObject<string>;
    currentRef: React.RefObject<ActiveInstructionRecord | null>;
    editorValueRef: React.RefObject<string>;
    savingRef: React.RefObject<boolean>;
    needsReadRef: React.RefObject<boolean>;
    genRef: React.RefObject<number>;
    refreshPendingRef: React.RefObject<boolean>;
  };
  setters: {
    setReading: (v: boolean) => void;
    setSaving: (v: boolean) => void;
    setCurrent: (next: ActiveInstructionRecord | null) => void;
    setNeedsRead: (v: boolean) => void;
    setStatusMessage: (msg: string) => void;
  };
  isAvailable: (id: string) => boolean;
  resolveFingerprint: (id: string) => string;
  computeOwner: (id: string) => string;
  readForInstance: (id: string) => Promise<void>;
}): Promise<void> {
  const { runtimeBridge, adapters, scope, refs, setters, isAvailable, resolveFingerprint, computeOwner, readForInstance } = params;
  const cur = refs.currentRef.current;
  const id = refs.selectedIdRef.current;
  const curOwner = computeOwner(id);
  const curFingerprint = resolveFingerprint(id);
  const normalizedText = normalizeInstructionText(refs.editorValueRef.current);
  if (
    !refs.mountedRef.current ||
    runtimeBridge.platform.authorizationScope() !== scope ||
    !runtimeBridge.platform.isConnected() ||
    runtimeBridge.platform.readOnly() ||
    refs.savingRef.current ||
    refs.needsReadRef.current ||
    !cur ||
    cur.instanceId !== id ||
    cur.fingerprint !== curFingerprint ||
    cur.owner !== curOwner ||
    adapters.config.peekInstructions(id)?.blocked === true ||
    !isAvailable(id) ||
    normalizedText === cur.content
  ) {
    return;
  }
  refs.genRef.current += 1;
  setters.setReading(false);
  adapters.config.invalidateInstance(cur.instanceId);
  setters.setSaving(true);
  setters.setStatusMessage("");
  try {
    const saved = await adapters.config.saveInstructions({
      instanceId: id,
      content: normalizedText,
      lineEnding: cur.lineEnding,
      expectedRevision: cur.revision,
    });
    if (runtimeBridge.platform.authorizationScope() !== scope) return;
    if (computeOwner(cur.instanceId) !== curOwner) {
      adapters.config.invalidateInstance(cur.instanceId);
      throw new Error("实例或服务已变化，请重新读取核对指令保存结果。");
    }
    const latestDraft = getInstructionDraft(scope, id, cur.fingerprint);
    if (latestDraft && latestDraft.content === normalizedText && latestDraft.revision === cur.revision) {
      deleteInstructionDraft(scope, id, cur.fingerprint);
    }
    if (!refs.mountedRef.current || runtimeBridge.platform.authorizationScope() !== scope) return;
    setters.setCurrent({
      ...cur,
      owner: curOwner,
      path: saved.path,
      content: normalizedText,
      lineEnding: saved.lineEnding,
      revision: saved.revision,
      exists: true,
    });
    setters.setNeedsRead(adapters.config.peekInstructions(id)?.blocked === true);
    setters.setStatusMessage("已保存至原生指令文件。");
  } catch (error) {
    if (refs.mountedRef.current && runtimeBridge.platform.authorizationScope() === scope) {
      setters.setNeedsRead(true);
      setters.setStatusMessage(`${toSettingsApiError(error, "保存指令文件失败。").message} 未自动重复保存，请重新读取核对。`);
    }
  } finally {
    if (refs.mountedRef.current) {
      setters.setSaving(false);
      if (runtimeBridge.platform.authorizationScope() === scope && refs.refreshPendingRef.current) {
        refs.refreshPendingRef.current = false;
        void readForInstance(id);
      }
    }
  }
}

// 遵循 DESIGN.md 第 30/49 条与旧版 features.css:300-307：首读编辑区叠加 0 增高 4 行纯代码骨架覆层（36%/74%/88%/62%，首行 13px / 其余 12px，gap 10px，inset 1px，padding 14px 16px）。
function InstructionCodeSkeletonOverlay() {
  const widths = ["36%", "74%", "88%", "62%"];
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-px z-[2] flex flex-col gap-[10px] overflow-hidden rounded-[calc(var(--radius-control,8px)-1px)] bg-composer px-4 py-[14px]"
    >
      {widths.map((width, idx) => (
        <SkeletonBox key={idx} width={width} height={idx === 0 ? 13 : 12} />
      ))}
    </div>
  );
}

function useInstructionsLifecycleEffects(params: {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  scope: string;
  active: boolean;
  preferredInstanceId?: string;
  refs: {
    mountedRef: React.RefObject<boolean>;
    selectedIdRef: React.RefObject<string>;
    instancesRef: React.RefObject<SettingsInstanceRecord[]>;
    knownInstancesRef: React.RefObject<Map<string, SettingsInstanceRecord>>;
    currentRef: React.RefObject<ActiveInstructionRecord | null>;
    editorValueRef: React.RefObject<string>;
    savingRef: React.RefObject<boolean>;
    readingRef: React.RefObject<boolean>;
    refreshPendingRef: React.RefObject<boolean>;
  };
  setters: {
    setEntering: (v: boolean) => void;
    setInstances: (list: SettingsInstanceRecord[]) => void;
    setSelectedId: (id: string) => void;
    setEditorValue: (v: string) => void;
    setNeedsRead: (v: boolean) => void;
    setStatusMessage: (msg: string) => void;
  };
  isAvailable: (id: string, list?: readonly SettingsInstanceRecord[]) => boolean;
  resolveFingerprint: (id: string, list?: readonly SettingsInstanceRecord[]) => string;
  readForInstance: (id: string, opts?: { discard?: boolean; force?: boolean; listOverride?: readonly SettingsInstanceRecord[] }) => Promise<void>;
}) {
  const { runtimeBridge, adapters, scope, active, preferredInstanceId, refs, setters, isAvailable, resolveFingerprint, readForInstance } = params;

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const init = async () => {
      setters.setEntering(true);
      try {
        if (!runtimeBridge.platform.isConnected()) {
          setters.setStatusMessage("连接远程服务后可读取原生指令文件。");
          return;
        }
        const envRes = await adapters.instance.readEnvironments(false);
        if (cancelled || !refs.mountedRef.current || runtimeBridge.platform.authorizationScope() !== scope) return;
        const sorted = sortInstancesForSettings(envRes.instances);
        for (const item of sorted) {
          refs.knownInstancesRef.current.set(item.id, item);
          lastKnownInstructionInstances.set(item.id, item);
        }
        setters.setInstances(sorted);
        refs.instancesRef.current = sorted;

        const cur = refs.selectedIdRef.current || (scope ? lastSelectedInstructionByScope.get(scope) || "" : "");
        const curFingerprint = resolveFingerprint(cur, sorted);
        // 用户要求按实际实例身份控制（含不同 WSL 用户的 Claude/Codex）；保留用户选中的实例，
        // 不把失败或迟到结果套用到另一个 WSL 用户；离线但持有加载记录或未保存草稿时保留原选中项禁选态以防草稿串台。（LP-0719 按 6072e9be6 恢复）
        const curDraft = cur ? getInstructionDraft(scope, cur, curFingerprint) : null;
        const keepOld = Boolean(
          cur &&
            (isAvailable(cur, sorted) || refs.currentRef.current?.instanceId === cur || Boolean(curDraft) || hasInstructionDraft(scope, cur, curFingerprint)),
        );
        const validPref = preferredInstanceId && isAvailable(preferredInstanceId, sorted);
        const fallback = sorted.find(item => item.installed && !item.error)?.id ?? "";
        const nextId = (keepOld ? cur : "") || (validPref ? preferredInstanceId! : "") || fallback;
        setters.setSelectedId(nextId);
        refs.selectedIdRef.current = nextId;
        if (scope && nextId) lastSelectedInstructionByScope.set(scope, nextId);
        const activeRecord = refs.currentRef.current;
        const nextDraft = nextId ? getInstructionDraft(scope, nextId, resolveFingerprint(nextId, sorted)) : null;
        if (nextId && !isAvailable(nextId, sorted) && (activeRecord?.instanceId === nextId || Boolean(nextDraft))) {
          // 按 6072e9be6 恢复（LP-0719）：旧位置 features/settings/remote-settings.js:131
          if (nextDraft) setters.setEditorValue(nextDraft.content);
          setters.setNeedsRead(true);
          setters.setStatusMessage("所选实例暂不可用，草稿已保留。");
          return;
        }
        if (nextId) await readForInstance(nextId, { listOverride: sorted });
        else setters.setStatusMessage("请选择可用的会话实例。");
      } catch (error) {
        if (!cancelled && refs.mountedRef.current && !isAbortError(error)) {
          setters.setStatusMessage(toSettingsApiError(error, "读取实例目录失败。").message);
        }
      } finally {
        if (!cancelled && refs.mountedRef.current) setters.setEntering(false);
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, [active, adapters.instance, isAvailable, preferredInstanceId, readForInstance, refs, resolveFingerprint, runtimeBridge.platform, scope, setters]);

  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!refs.mountedRef.current || !active || !change.instance) return;
      const curId = refs.selectedIdRef.current;
      if (!curId || (change.instanceId && change.instanceId !== curId)) return;
      if (change.instructionsChanged === false) return;
      adapters.config.invalidateInstance(curId);
      if (refs.savingRef.current || refs.readingRef.current) {
        refs.refreshPendingRef.current = true;
        return;
      }
      const cur = refs.currentRef.current;
      if (cur && normalizeInstructionText(refs.editorValueRef.current) !== cur.content) {
        setters.setNeedsRead(true);
        setters.setStatusMessage("原生指令已在其他客户端更新，未保存的草稿已保留，请重新读取后合并。");
        return;
      }
      void readForInstance(curId);
    });
  }, [active, adapters.config, readForInstance, refs, runtimeBridge.sharedSettings, setters]);
}

function useInstructionsController(runtimeBridge: SettingsRuntimeBridge, adapters: WorkspaceSettingsAdapters, active: boolean, preferredInstanceId?: string) {
  const scope = runtimeBridge.platform.authorizationScope();
  const [instances, setInstances] = useState<SettingsInstanceRecord[]>([]);
  // 按 6072e9be6 恢复（LP-0719）：优先恢复本页按 scope 记忆的实例，避免被旧 preferredInstanceId 覆盖而丢弃暂不可用实例与草稿。
  const [selectedId, setSelectedId] = useState<string>(() => (scope ? lastSelectedInstructionByScope.get(scope) || "" : "") || preferredInstanceId || "");
  const [current, setCurrent] = useState<ActiveInstructionRecord | null>(null);
  const [editorValue, setEditorValue] = useState<string>("");
  const [reading, setReading] = useState<boolean>(false);
  const [entering, setEntering] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [needsRead, setNeedsRead] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState<boolean>(false);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const instancesRef = useRef(instances);
  const knownInstancesRef = useRef<Map<string, SettingsInstanceRecord>>(new Map(lastKnownInstructionInstances));
  const currentRef = useRef(current);
  const editorValueRef = useRef(editorValue);
  const savingRef = useRef(saving);
  const readingRef = useRef(reading);
  const needsReadRef = useRef(needsRead);
  const genRef = useRef(0);
  const refreshPendingRef = useRef(false);
  const reloadConfirmTargetRef = useRef<{ instanceId: string; owner: string; scope: string; fingerprint: string } | null>(null);

  selectedIdRef.current = selectedId;
  instancesRef.current = instances;
  currentRef.current = current;
  editorValueRef.current = editorValue;
  savingRef.current = saving;
  readingRef.current = reading;
  needsReadRef.current = needsRead;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current += 1;
    };
  }, []);

  const isAvailable = useCallback((id: string, list: readonly SettingsInstanceRecord[] = instancesRef.current) => {
    return list.some(item => item.id === id && item.installed && !item.error);
  }, []);

  const resolveFingerprint = useCallback((id: string, list: readonly SettingsInstanceRecord[] = instancesRef.current) => {
    if (!id) return "";
    const found = list.find(item => item.id === id) ?? knownInstancesRef.current.get(id) ?? lastKnownInstructionInstances.get(id);
    if (found) return buildInstanceFingerprint(found);
    if (currentRef.current?.instanceId === id) return currentRef.current.fingerprint;
    return "";
  }, []);

  const computeOwner = useCallback(
    (id: string, list: readonly SettingsInstanceRecord[] = instancesRef.current) => {
      return buildInstanceOwner(runtimeBridge, id, resolveFingerprint(id, list));
    },
    [resolveFingerprint, runtimeBridge],
  );

  const receiveResult = useCallback(
    (res: InstanceInstructionsResult, id: string, fingerprint: string, owner: string, discard: boolean) => {
      const normalizedContent = normalizeInstructionText(res.content);
      let draft = discard ? null : getInstructionDraft(scope, id, fingerprint);
      if (draft && draft.content === normalizedContent) {
        deleteInstructionDraft(scope, id, fingerprint);
        draft = null;
      }
      const conflict = Boolean(draft && draft.revision !== res.revision);
      const nextText = draft ? draft.content : normalizedContent;
      setCurrent({
        instanceId: id,
        fingerprint,
        owner,
        path: res.path,
        content: normalizedContent,
        lineEnding: res.lineEnding,
        revision: conflict && draft ? draft.revision : res.revision,
        exists: res.exists,
      });
      setEditorValue(nextText);
      setNeedsRead(conflict);
      if (conflict) setStatusMessage("有未保存的草稿，原文件也已变化。请复制草稿后重新读取并合并。");
      else if (nextText !== normalizedContent) setStatusMessage("未保存的草稿");
      else setStatusMessage(res.exists ? "" : "文件尚不存在，保存时创建。");
    },
    [scope],
  );

  const readForInstance = useCallback(
    async (id: string, options: { discard?: boolean; force?: boolean; listOverride?: readonly SettingsInstanceRecord[] } = {}) => {
      const { discard = false, force = false, listOverride } = options;
      if (!mountedRef.current || savingRef.current || runtimeBridge.platform.authorizationScope() !== scope) return;
      const list = listOverride ?? instancesRef.current;
      const fingerprint = resolveFingerprint(id, list);
      const owner = buildInstanceOwner(runtimeBridge, id, fingerprint);
      const version = ++genRef.current;

      if (!isAvailable(id, list)) {
        setNeedsRead(true);
        setReading(false);
        const savedDraft = getInstructionDraft(scope, id, fingerprint);
        if (currentRef.current?.instanceId === id || savedDraft) {
          if (savedDraft) setEditorValue(savedDraft.content);
          setStatusMessage("所选实例暂不可用，草稿已保留。");
          return;
        }
        setCurrent(null);
        setEditorValue("");
        setStatusMessage("请选择可用的会话实例。");
        return;
      }

      const cached = adapters.config.peekInstructions(id);
      if (cached) receiveResult(cached.value, id, fingerprint, owner, discard);
      else if (currentRef.current?.instanceId !== id || currentRef.current?.fingerprint !== fingerprint || currentRef.current?.owner !== owner) {
        setCurrent(null);
        setEditorValue("");
      }
      if (!force && cached?.fresh) {
        setReading(false);
        return;
      }

      setNeedsRead(prev => prev || force || Boolean(cached?.blocked));
      if (!currentRef.current) setStatusMessage("");
      setReading(true);
      try {
        const res = await adapters.config.readInstructions(id, { force, background: Boolean(currentRef.current) });
        if (
          !mountedRef.current ||
          genRef.current !== version ||
          runtimeBridge.platform.authorizationScope() !== scope ||
          selectedIdRef.current !== id ||
          computeOwner(id) !== owner
        ) {
          return;
        }
        receiveResult(res, id, fingerprint, owner, discard);
      } catch (error) {
        if (!mountedRef.current || genRef.current !== version || runtimeBridge.platform.authorizationScope() !== scope || isAbortError(error)) return;
        setNeedsRead(true);
        setStatusMessage(toSettingsApiError(error, "读取指令文件失败。").message);
      } finally {
        if (mountedRef.current && genRef.current === version) {
          setReading(false);
          if (refreshPendingRef.current) {
            refreshPendingRef.current = false;
            void readForInstance(id);
          }
        }
      }
    },
    [adapters.config, computeOwner, isAvailable, receiveResult, resolveFingerprint, runtimeBridge, scope],
  );

  const lifecycleRefs = useMemo(
    () => ({ mountedRef, selectedIdRef, instancesRef, knownInstancesRef, currentRef, editorValueRef, savingRef, readingRef, refreshPendingRef }),
    [],
  );
  const lifecycleSetters = useMemo(() => ({ setEntering, setInstances, setSelectedId, setEditorValue, setNeedsRead, setStatusMessage }), []);
  useInstructionsLifecycleEffects({
    runtimeBridge,
    adapters,
    scope,
    active,
    preferredInstanceId,
    refs: lifecycleRefs,
    setters: lifecycleSetters,
    isAvailable,
    resolveFingerprint,
    readForInstance,
  });

  // 按 6072e9be6 恢复（LP-0719）：旧位置 features/settings/remote-settings.js:235-242
  const requestReload = () => {
    const target = selectedIdRef.current;
    const cur = currentRef.current;
    const isDirtyNow = Boolean(cur && normalizeInstructionText(editorValueRef.current) !== cur.content);
    if (isDirtyNow) {
      reloadConfirmTargetRef.current = {
        instanceId: target,
        owner: computeOwner(target),
        scope: runtimeBridge.platform.authorizationScope(),
        fingerprint: cur?.fingerprint ?? resolveFingerprint(target),
      };
      setReloadConfirmOpen(true);
      return;
    }
    reloadConfirmTargetRef.current = null;
    void readForInstance(target, { discard: true, force: true });
  };

  const confirmReload = () => {
    const snapshot = reloadConfirmTargetRef.current;
    reloadConfirmTargetRef.current = null;
    setReloadConfirmOpen(false);
    if (
      !mountedRef.current ||
      !snapshot ||
      runtimeBridge.platform.authorizationScope() !== snapshot.scope ||
      selectedIdRef.current !== snapshot.instanceId ||
      computeOwner(snapshot.instanceId) !== snapshot.owner
    ) {
      return;
    }
    deleteInstructionDraft(snapshot.scope, snapshot.instanceId, snapshot.fingerprint);
    void readForInstance(snapshot.instanceId, { discard: true, force: true });
  };

  const handleSave = () =>
    executeInstructionSave({
      runtimeBridge,
      adapters,
      scope,
      refs: { mountedRef, selectedIdRef, currentRef, editorValueRef, savingRef, needsReadRef, genRef, refreshPendingRef },
      setters: { setReading, setSaving, setCurrent, setNeedsRead, setStatusMessage },
      isAvailable,
      resolveFingerprint,
      computeOwner,
      readForInstance,
    });

  const displayInstances = useMemo<SettingsInstanceRecord[]>(
    () => buildDisplayInstances(instances, selectedId, knownInstancesRef.current),
    [instances, selectedId],
  );

  return {
    scope,
    instances,
    displayInstances,
    selectedId,
    setSelectedId,
    current,
    editorValue,
    setEditorValue,
    reading,
    entering,
    saving,
    needsRead,
    statusMessage,
    setStatusMessage,
    reloadConfirmOpen,
    setReloadConfirmOpen,
    isAvailable,
    computeOwner,
    readForInstance,
    requestReload,
    confirmReload,
    handleSave,
  };
}

/**
 * 「设置 → 智能体 → 自定义指令」独立子页（显式保存 + 重新读取）：
 * - 通过 configAdapter 保持原文件 CRLF/LF 行尾无损保真与跨切页内存草稿持久化；
 * - 首读采用 0 增高代码骨架覆层，外部文件变更时锁定写入并保留未保存草稿。
 */
export function InstructionsSection({ runtimeBridge, adapters, active = true, preferredInstanceId }: InstructionsSectionProps) {
  const ctrl = useInstructionsController(runtimeBridge, adapters, active, preferredInstanceId);
  const connected = runtimeBridge.platform.isConnected();
  const readOnly = runtimeBridge.platform.readOnly();
  const available = useMemo(() => ctrl.isAvailable(ctrl.selectedId, ctrl.instances), [ctrl]);
  const cacheBlocked = ctrl.selectedId ? adapters.config.peekInstructions(ctrl.selectedId)?.blocked === true : false;
  const dirty = Boolean(ctrl.current && normalizeInstructionText(ctrl.editorValue) !== ctrl.current.content);
  const initialReading = Boolean((ctrl.reading || ctrl.entering) && !ctrl.current);
  const ownerMatches = Boolean(ctrl.current && ctrl.current.owner === ctrl.computeOwner(ctrl.selectedId));

  const saveDisabled =
    ctrl.saving ||
    !ctrl.current ||
    ctrl.current.instanceId !== ctrl.selectedId ||
    !ownerMatches ||
    !available ||
    ctrl.needsRead ||
    cacheBlocked ||
    !dirty ||
    readOnly ||
    !connected;

  const reloadDisabled = ctrl.saving || ctrl.reading || !available;

  const handleTextareaChange = (nextText: string) => {
    if (readOnly) return;
    ctrl.setEditorValue(nextText);
    const cur = ctrl.current;
    if (!cur) return;
    const normalized = normalizeInstructionText(nextText);
    if (normalized !== cur.content) {
      setInstructionDraft(ctrl.scope, cur.instanceId, normalized, cur.revision, cur.fingerprint);
      ctrl.setStatusMessage(ctrl.needsRead ? "有未保存的草稿，原文件也已变化。请复制草稿后重新读取并合并。" : "未保存的草稿");
    } else {
      deleteInstructionDraft(ctrl.scope, cur.instanceId, cur.fingerprint);
      ctrl.setStatusMessage(cur.exists ? "" : "文件尚不存在，保存时创建。");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3.5" data-testid="settings-section-instructions">
      {/* 用户要求只选择实例并编辑用户级全局指令；对齐基线 .instruction-selectors（左侧上方标签+200px Select，右侧紧邻文件路径）与满高编辑区（hover 不变底色）。 */}
      <SettingsCard padded className="flex min-h-[310px] flex-1 flex-col gap-3">
        <InstanceSelectField
          id="instruction-instance"
          label="会话实例"
          layout="stacked-left"
          instances={ctrl.displayInstances}
          value={ctrl.selectedId}
          filePath={ctrl.current?.path}
          allowUninstalled={false}
          allowUnavailable={false}
          ariaLabel="自定义指令的会话实例"
          disabled={ctrl.saving}
          onValueChange={nextId => {
            if (ctrl.scope && nextId) lastSelectedInstructionByScope.set(ctrl.scope, nextId);
            ctrl.setSelectedId(nextId);
            void ctrl.readForInstance(nextId);
          }}
        />

        {/* 用户明确要求（A27 / UIP-0264）：设置页表单控件按 v0.1.3 基线对齐（桌面与手机紧凑布局同步）；
            自定义指令等宽编辑区行高还原为 1.7（12px 下 20.4px）与 tab-size: 2，局部限定以免改动代理管理器共享 Textarea mono 外观。
            遵循 DESIGN.md 第 30/49 条与用户要求：保存与已有内容重读使用按钮锁宽 Loading；首读编辑区叠加代码骨架，避免双重转圈；只读态仅禁用保存不禁用编辑区以便阅读与复制。（LP-0719 按 6072e9be6 恢复） */}
        <div className="relative flex min-h-[220px] flex-1">
          <Textarea
            id="instruction-content"
            mono
            spellCheck={false}
            aria-label="全局自定义指令内容"
            placeholder="输入所选实例的全局自定义指令…"
            disabled={ctrl.saving || !ctrl.current}
            readOnly={readOnly}
            value={ctrl.editorValue}
            onChange={event => handleTextareaChange(event.target.value)}
            className="h-full min-h-[220px] flex-1 resize-none leading-[1.7] [tab-size:2] hover:enabled:bg-composer"
          />
          {initialReading ? <InstructionCodeSkeletonOverlay /> : null}
        </div>
      </SettingsCard>

      {/* 用户要求全部设置页操作栏统一置于卡片外部底部，与左侧状态提示同行展示；保存按钮统一文案为「保存」。 */}
      <SettingsPageFooter
        status={ctrl.statusMessage || DEFAULT_DESCRIPTION}
        statusTone={ctrl.needsRead ? "warning" : "muted"}
        onReload={ctrl.requestReload}
        reloading={ctrl.reading && Boolean(ctrl.current)}
        reloadDisabled={reloadDisabled}
        onSave={() => void ctrl.handleSave()}
        saving={ctrl.saving}
        saveDisabled={saveDisabled}
      />

      <ConfirmDialog
        open={ctrl.reloadConfirmOpen}
        onOpenChange={ctrl.setReloadConfirmOpen}
        title="重新读取指令"
        description="当前未保存的草稿将被文件内容替换。"
        tone="warning"
        confirmLabel="重新读取"
        cancelLabel="取消"
        onConfirm={ctrl.confirmReload}
      />
    </div>
  );
}
