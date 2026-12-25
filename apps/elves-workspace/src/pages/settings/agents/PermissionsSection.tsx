import { ConfirmDialog, Icon, type IconName, Select, type SelectOption, SkeletonBox, SkeletonLine, cn } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { InstancePermissionsResult } from "../adapter/configAdapter";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import type { ExtensionBackend } from "../model/extensionTypes";
import {
  CODEX_APPROVAL_POLICY_OPTIONS,
  CODEX_SANDBOX_MODE_OPTIONS,
  type SettingsInstanceRecord,
  getPermissionModeOptions,
  resolveFallbackPermissionMode,
  sortInstancesForSettings,
} from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import type { WorkspaceSettingsAdapters } from "../settingsAdapter";
import { InstanceSelectField } from "../shared/InstanceSelectField";
import { SettingRow, SettingsCard, SettingsPageFooter } from "../shared/SettingRow";

export interface PermissionsSectionProps {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  active?: boolean;
  preferredInstanceId?: string;
}

interface PermissionRecordState {
  result: InstancePermissionsResult;
  owner: string;
  original: Record<string, string>;
  draft: Record<string, string>;
  revision: string;
  needsRead: boolean;
  message: string;
}

function readAuthScope(runtimeBridge: SettingsRuntimeBridge): string {
  return typeof runtimeBridge.platform.authorizationScope === "function" ? runtimeBridge.platform.authorizationScope() : "";
}

// 按 6072e9be6 恢复（LP-0755 / LP-0756）：旧位置 assets/harness/permissions.js:177-186,387-408
function buildPermissionOwner(runtimeBridge: SettingsRuntimeBridge, id: string, inst: SettingsInstanceRecord | undefined): string {
  if (!id) return "";
  const scope = readAuthScope(runtimeBridge);
  const epoch = typeof runtimeBridge.sharedSettings.getSnapshot === "function" ? (runtimeBridge.sharedSettings.getSnapshot().epoch ?? "") : "";
  const connVer = typeof runtimeBridge.platform.nativeConnectionVersion === "function" ? runtimeBridge.platform.nativeConnectionVersion() : 0;
  const readOnly = runtimeBridge.platform.readOnly();
  return JSON.stringify([
    scope,
    epoch,
    connVer,
    readOnly,
    id,
    inst?.backend ?? "",
    inst?.environmentId ?? "",
    inst?.distribution ?? "",
    inst?.user ?? "",
    inst?.home ?? "",
    inst?.executable ?? "",
  ]);
}

function buildOriginalMap(res: InstancePermissionsResult): Record<string, string> {
  if (res.backend === "codex") {
    return {
      approvalPolicy: res.settings.customApproval ? "__custom__" : String(res.settings.approvalPolicy || ""),
      sandboxMode: String(res.settings.sandboxMode || ""),
    };
  }
  const fallback = resolveFallbackPermissionMode(res.backend, res.supportedModes);
  return {
    permissionMode: String(res.settings.permissionMode || "") || fallback,
  };
}

function computeChanges(rec: PermissionRecordState | undefined): Record<string, string> {
  if (!rec) return {};
  const changed: Record<string, string> = {};
  for (const [key, val] of Object.entries(rec.draft)) {
    if (val !== rec.original[key]) changed[key] = val;
  }
  return changed;
}

function buildModeSelectOptions(backend: ExtensionBackend, supportedModes?: readonly string[] | null, currentValue?: string): SelectOption<string>[] {
  // 用户要求设置页「默认权限模式」去除「使用原生默认」项与顶部描述，直接对齐会话区权限菜单（下拉弹层复用 claudeManual/Edits/Plan/Auto/Bypass 图标与 --permission-elevated-color 警示色；触发器按 UIP-0263 保持纯文本）；
  // 仅在无法确认 CLI 支持模式（modes 为空且控件已禁用）时保留默认占位，避免误显示“当前自定义配置”。
  const modes = getPermissionModeOptions(backend, supportedModes);
  const fallback = resolveFallbackPermissionMode(backend, supportedModes);
  const base: SelectOption<string>[] = (fallback ? modes : [{ value: "", label: "使用原生默认" }, ...modes]).map(opt => {
    const isElevated = opt.value === "bypassPermissions";
    const iconName = opt.icon as IconName | undefined;
    return {
      value: opt.value,
      label: opt.label,
      description: opt.description,
      icon: iconName ? <Icon name={iconName} size="1em" className={isElevated ? "text-[color:var(--permission-elevated-color)]" : undefined} /> : undefined,
      labelClassName: isElevated ? "text-[color:var(--permission-elevated-color)]" : undefined,
    };
  });
  const normalizedVal =
    currentValue === "default" || currentValue === "manual"
      ? (base.find(item => item.value === "default" || item.value === "manual")?.value ?? currentValue)
      : (currentValue ?? "");
  if (normalizedVal && !base.some(item => item.value === normalizedVal)) {
    base.push({ value: normalizedVal, label: "当前自定义配置（保留）", disabled: true });
  }
  return base;
}

// 遵循 DESIGN.md 第 28/101/102 条与旧版 permissions.js:226-240：首次无缓存读取按目标后端预置等高整行纯骨架
// （Codex 2 行，其他 1 行；右侧选择框骨架 180px，窄屏 <=760px 上下堆叠对齐），顶部“会话实例”行不夹塞孤立路径骨架。
function PermissionsSkeletonRows({ backend }: { backend?: ExtensionBackend }) {
  const count = backend === "codex" ? 2 : 1;
  return (
    <div aria-hidden="true">
      {Array.from({ length: count }, (_, idx) => (
        <div
          key={idx}
          className="flex min-h-[61px] items-center justify-between gap-3.5 border-t border-line px-4 py-3 text-[1rem] leading-[1.5] last:min-h-[60px] max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2 max-[760px]:p-3"
        >
          <SkeletonLine width={idx === 0 ? 68 : 80} variant="title" />
          <SkeletonBox height={36} rounded="control" className="w-[180px] max-[760px]:w-[min(180px,100%)]" />
        </div>
      ))}
    </div>
  );
}

function mergePermissionRecord(
  existing: PermissionRecordState | undefined,
  res: InstancePermissionsResult,
  discard: boolean,
  owner: string,
): PermissionRecordState {
  const original = buildOriginalMap(res);
  const hasLocalChanges = Boolean(existing && Object.keys(computeChanges(existing)).length > 0);
  // 后台核对保留未保存权限和原编辑版本；配置已变化时显式重读后合并，不静默覆盖。
  const preserve = !discard && hasLocalChanges && existing!.owner === owner;
  const revisionChanged = preserve && existing!.revision !== res.revision;
  return {
    result: res,
    owner,
    original: preserve ? existing!.original : original,
    draft: preserve ? existing!.draft : { ...original },
    revision: preserve ? existing!.revision : res.revision,
    needsRead: revisionChanged,
    message: revisionChanged ? "实例权限已变化，未保存的修改已保留；请重新读取后合并。" : discard ? "" : existing?.message || "",
  };
}

function usePermissionsLifecycleEffects(params: {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  active: boolean;
  preferredInstanceId?: string;
  mountedRef: React.RefObject<boolean>;
  selectedIdRef: React.RefObject<string>;
  instancesRef: React.RefObject<SettingsInstanceRecord[]>;
  writingIdsRef: React.RefObject<Record<string, boolean>>;
  setInstances: (next: SettingsInstanceRecord[]) => void;
  setSelectedId: (id: string) => void;
  setReadErrors: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  loadForInstance: (id: string, force?: boolean) => Promise<void>;
}) {
  const {
    runtimeBridge,
    adapters,
    active,
    preferredInstanceId,
    mountedRef,
    selectedIdRef,
    instancesRef,
    writingIdsRef,
    setInstances,
    setSelectedId,
    setReadErrors,
    loadForInstance,
  } = params;

  useEffect(() => {
    let cancelled = false;
    const init = async () => {
      if (!runtimeBridge.platform.isConnected()) return;
      try {
        const envRes = await adapters.instance.readEnvironments(false);
        if (cancelled || !mountedRef.current) return;
        const sorted = sortInstancesForSettings(envRes.instances);
        setInstances(sorted);
        instancesRef.current = sorted;
        const cur = selectedIdRef.current;
        const validCur = cur && sorted.some(item => item.id === cur && item.installed && !item.error);
        const validPref = preferredInstanceId && sorted.some(item => item.id === preferredInstanceId && item.installed && !item.error);
        const nextId = validCur ? cur : validPref ? preferredInstanceId! : (sorted.find(item => item.installed && !item.error)?.id ?? "");
        setSelectedId(nextId);
        selectedIdRef.current = nextId;
        if (nextId) void loadForInstance(nextId);
      } catch (error) {
        if (!cancelled && mountedRef.current && !isAbortError(error) && selectedIdRef.current) {
          setReadErrors(prev => ({ ...prev, [selectedIdRef.current]: toSettingsApiError(error, "读取实例目录失败。").message }));
        }
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, [
    adapters.instance,
    instancesRef,
    loadForInstance,
    mountedRef,
    preferredInstanceId,
    runtimeBridge.platform,
    selectedIdRef,
    setInstances,
    setReadErrors,
    setSelectedId,
  ]);

  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!mountedRef.current || !active || !change.instance) return;
      const curId = selectedIdRef.current;
      if (!curId || (change.instanceId && change.instanceId !== curId) || writingIdsRef.current[curId]) return;
      adapters.config.invalidateInstance(curId);
      void loadForInstance(curId, false);
    });
  }, [active, adapters.config, loadForInstance, mountedRef, runtimeBridge.sharedSettings, selectedIdRef, writingIdsRef]);
}

function usePermissionsController(runtimeBridge: SettingsRuntimeBridge, adapters: WorkspaceSettingsAdapters, active: boolean, preferredInstanceId?: string) {
  const [instances, setInstances] = useState<SettingsInstanceRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string>(preferredInstanceId || "");
  const [records, setRecords] = useState<Record<string, PermissionRecordState>>({});
  const [readErrors, setReadErrors] = useState<Record<string, string>>({});
  const [readingIds, setReadingIds] = useState<Record<string, boolean>>({});
  const [writingIds, setWritingIds] = useState<Record<string, boolean>>({});
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);

  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const instancesRef = useRef(instances);
  const recordsRef = useRef(records);
  const writingIdsRef = useRef(writingIds);
  const readGenRef = useRef<Record<string, number>>({});

  selectedIdRef.current = selectedId;
  instancesRef.current = instances;
  recordsRef.current = records;
  writingIdsRef.current = writingIds;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const computeOwner = useCallback(
    (id: string) => {
      const inst = instancesRef.current.find(item => item.id === id);
      return buildPermissionOwner(runtimeBridge, id, inst);
    },
    [runtimeBridge],
  );

  const applyPermissionResult = useCallback(
    (id: string, res: InstancePermissionsResult, discard: boolean, owner: string) => {
      const target = instancesRef.current.find(item => item.id === id);
      if (
        res.instanceId !== id ||
        (target && res.backend !== target.backend) ||
        typeof res.revision !== "string" ||
        !res.settings ||
        typeof res.settings !== "object" ||
        Array.isArray(res.settings)
      ) {
        throw new Error("实例权限读取结果不匹配，请重新读取。");
      }
      setRecords(prev => ({ ...prev, [id]: mergePermissionRecord(prev[id], res, discard, owner) }));
      runtimeBridge.hostActions.rememberInstancePermissionCatalog(id, res.raw);
    },
    [runtimeBridge.hostActions],
  );

  const loadForInstance = useCallback(
    async (id: string, force = false) => {
      if (!id || !mountedRef.current || writingIdsRef.current[id]) return;
      const inst = instancesRef.current.find(item => item.id === id);
      if (!inst || inst.error || !inst.installed) return;

      const scope = readAuthScope(runtimeBridge);
      const identity = computeOwner(id);
      const cached = adapters.config.peekPermissions(id);
      if (cached) applyPermissionResult(id, cached.value, force, identity);
      if (!force && cached?.fresh) return;

      const nextGen = (readGenRef.current[id] ?? 0) + 1;
      readGenRef.current[id] = nextGen;
      setReadErrors(prev => {
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      setReadingIds(prev => ({ ...prev, [id]: true }));
      if (recordsRef.current[id] && (force || cached?.blocked)) {
        setRecords(prev => (prev[id] ? { ...prev, [id]: { ...prev[id], needsRead: true } } : prev));
      }
      try {
        const res = await adapters.config.readPermissions(id, { force, background: Boolean(recordsRef.current[id]) });
        if (!mountedRef.current || readAuthScope(runtimeBridge) !== scope || computeOwner(id) !== identity || readGenRef.current[id] !== nextGen) return;
        applyPermissionResult(id, res, force, identity);
      } catch (error) {
        if (
          !mountedRef.current ||
          readAuthScope(runtimeBridge) !== scope ||
          computeOwner(id) !== identity ||
          readGenRef.current[id] !== nextGen ||
          isAbortError(error)
        )
          return;
        const msg = toSettingsApiError(error, "读取实例权限失败。").message;
        if (recordsRef.current[id]) setRecords(prev => (prev[id] ? { ...prev, [id]: { ...prev[id], needsRead: true, message: msg } } : prev));
        else setReadErrors(prev => ({ ...prev, [id]: msg }));
      } finally {
        if (mountedRef.current && readGenRef.current[id] === nextGen) setReadingIds(prev => ({ ...prev, [id]: false }));
      }
    },
    [adapters.config, applyPermissionResult, computeOwner, runtimeBridge],
  );

  usePermissionsLifecycleEffects({
    runtimeBridge,
    adapters,
    active,
    preferredInstanceId,
    mountedRef,
    selectedIdRef,
    instancesRef,
    writingIdsRef,
    setInstances,
    setSelectedId,
    setReadErrors,
    loadForInstance,
  });

  // 按 6072e9be6 恢复（LP-0756）：旧位置 assets/harness/permissions.js:382-442；
  // 保存后严格校验授权 scope、ownerKey、backend 与逐字段回执，并在 finally 若缓存仍处于 blocked 时自动补读。
  const handleSave = async () => {
    const id = selectedIdRef.current;
    const rec = recordsRef.current[id];
    const diff = computeChanges(rec);
    const savedScope = readAuthScope(runtimeBridge);
    const identity = computeOwner(id);
    if (!id || !rec || !Object.keys(diff).length || writingIdsRef.current[id] || rec.owner !== identity) return;

    readGenRef.current[id] = (readGenRef.current[id] ?? 0) + 1;
    adapters.config.invalidateInstance(id);
    writingIdsRef.current = { ...writingIdsRef.current, [id]: true };
    setWritingIds(prev => ({ ...prev, [id]: true }));
    setRecords(prev => (prev[id] ? { ...prev, [id]: { ...prev[id], message: "" } } : prev));
    try {
      const saved = await adapters.config.savePermissions({
        instanceId: id,
        expectedRevision: rec.revision,
        expectedBackend: rec.result.backend,
        settings: diff,
      });
      if (readAuthScope(runtimeBridge) !== savedScope) return;
      if (computeOwner(id) !== identity) {
        adapters.config.invalidateInstance(id);
        throw new Error("实例或服务已变化，请重新读取核对权限保存结果。");
      }
      if (
        saved?.instanceId !== id ||
        typeof saved.revision !== "string" ||
        !saved.settings ||
        typeof saved.settings !== "object" ||
        Array.isArray(saved.settings) ||
        saved.backend !== rec.result.backend
      ) {
        throw new Error("保存结果尚未确认，请重新读取实例权限。");
      }
      for (const [key, value] of Object.entries(diff)) {
        const actual = typeof saved.settings[key] === "string" ? saved.settings[key] : "";
        const aliasMatch = key === "permissionMode" && (actual === "manual" || actual === "default") && (value === "manual" || value === "default");
        if (actual !== value && !aliasMatch) {
          throw new Error("权限保存回执与提交不一致，请重新读取核对。");
        }
      }
      if (!mountedRef.current) return;
      const mergedResult: InstancePermissionsResult = {
        ...saved,
        supportedModes: saved.supportedModes ?? rec.result.supportedModes,
      };
      const original = buildOriginalMap(mergedResult);
      setRecords(prev => ({
        ...prev,
        [id]: {
          result: mergedResult,
          owner: identity,
          original,
          draft: { ...original },
          revision: mergedResult.revision,
          needsRead: adapters.config.peekPermissions(id)?.blocked === true,
          message: "已保存至实例全局配置。新会话及后续按实例配置加载的操作使用新设置。",
        },
      }));
      runtimeBridge.hostActions.rememberInstancePermissionCatalog(id, mergedResult.raw, { resetNewChatChoice: true });
      // 用户在「设置 → 权限」主动保存实例全局默认权限后，同步清空该实例陈旧的 newChat.<id>.permissionMode 覆盖记忆（保留同实例已记的 model / reasoningEffort），
      // 使新建会话立即跟随新保存的实例默认权限，避免被历史单次手点记忆永久遮蔽。
      const canWriteShared =
        typeof runtimeBridge.sharedSettings.sharedSettingsWritable === "function" ? runtimeBridge.sharedSettings.sharedSettingsWritable() : true;
      if (canWriteShared && typeof runtimeBridge.sharedSettings.saveSharedSettings === "function") {
        void Promise.resolve(runtimeBridge.sharedSettings.saveSharedSettings({ newChat: { [id]: { permissionMode: null } } })).catch(() => {});
      }
      runtimeBridge.hostActions.updateComposer();
    } catch (error) {
      if (mountedRef.current && readAuthScope(runtimeBridge) === savedScope) {
        const msg = toSettingsApiError(error, "保存权限失败。").message;
        setRecords(prev => (prev[id] ? { ...prev, [id]: { ...prev[id], needsRead: true, message: `${msg} 未自动重复保存，可重新读取核对。` } } : prev));
      }
    } finally {
      writingIdsRef.current = { ...writingIdsRef.current, [id]: false };
      if (mountedRef.current) setWritingIds(prev => ({ ...prev, [id]: false }));
      if (
        mountedRef.current &&
        readAuthScope(runtimeBridge) === savedScope &&
        selectedIdRef.current === id &&
        adapters.config.peekPermissions(id)?.blocked === true
      ) {
        void loadForInstance(id);
      }
    }
  };

  return {
    instances,
    selectedId,
    setSelectedId,
    records,
    setRecords,
    readErrors,
    readingIds,
    writingIds,
    reloadConfirmOpen,
    setReloadConfirmOpen,
    computeOwner,
    loadForInstance,
    handleSave,
  };
}

function PermissionFieldsBody({
  record,
  canWrite,
  onUpdateField,
}: {
  record: PermissionRecordState;
  canWrite: boolean;
  onUpdateField: (targetInstanceId: string, targetRevision: string, field: string, value: string) => void;
}) {
  // 用户要求设置行统一使用非交互 div 容器，仅点击选择器本体展开菜单，不通过 <label> 转发点击；
  // 迟到选择仍绑定渲染时的实例 ID 与 revision，不能把旧控件的值写入刚切换或刚重载的权限配置。
  const boundInstanceId = record.result.instanceId;
  const boundRevision = record.revision;
  const codexApprovalOptions = useMemo<SelectOption<string>[]>(() => {
    const base: SelectOption<string>[] = CODEX_APPROVAL_POLICY_OPTIONS.map(opt => ({ value: opt.value, label: opt.label }));
    const curVal = record.draft.approvalPolicy ?? "";
    if (curVal && !base.some(item => item.value === curVal)) base.push({ value: curVal, label: "当前自定义配置（保留）", disabled: true });
    return base;
  }, [record.draft.approvalPolicy]);

  const codexSandboxOptions = useMemo<SelectOption<string>[]>(() => {
    const base: SelectOption<string>[] = CODEX_SANDBOX_MODE_OPTIONS.map(opt => ({ value: opt.value, label: opt.label }));
    const val = record.result.permissionProfile ? "__profile__" : (record.draft.sandboxMode ?? "");
    if (val && !base.some(item => item.value === val)) base.push({ value: val, label: "当前自定义配置（保留）", disabled: true });
    return base;
  }, [record.draft.sandboxMode, record.result.permissionProfile]);

  const modeSelectOptions = useMemo(
    () => (record.result.backend === "codex" ? [] : buildModeSelectOptions(record.result.backend, record.result.supportedModes, record.draft.permissionMode)),
    [record],
  );

  if (record.result.backend === "codex") {
    return (
      <div className="border-t border-line">
        <SettingRow
          title="批准策略"
          stackOnNarrow
          control={
            /* 用户要求（A27 / UIP-0263）：设置页 Select 对齐 v0.1.3 基线 120px 档位（dialog.js:111-145），<=760px 手机端竖排左对齐且保持 120px（受 max-w-full 约束），避免缩至 90px 截断“从不请求批准”等 6 字选项。 */
            <Select
              id="permission-global-approvalPolicy"
              ariaLabel="批准策略"
              options={codexApprovalOptions}
              value={record.draft.approvalPolicy ?? ""}
              width="auto"
              className="w-[120px]"
              disabled={!canWrite}
              onValueChange={val => onUpdateField(boundInstanceId, boundRevision, "approvalPolicy", val)}
            />
          }
        />
        <SettingRow
          title="沙盒设置"
          description={record.result.permissionProfile ? "当前访问范围包含本界面不支持的配置，请在原生 config.toml 中调整。" : undefined}
          stackOnNarrow
          control={
            /* 用户要求（A27 / UIP-0263）：与“批准策略”同步保持 120px 档位，<=760px 竖排左对齐完整展示“完全访问权限”。 */
            <Select
              id="permission-global-sandboxMode"
              ariaLabel="沙盒设置"
              options={codexSandboxOptions}
              value={record.result.permissionProfile ? "__profile__" : (record.draft.sandboxMode ?? "")}
              width="auto"
              className="w-[120px]"
              disabled={!canWrite || Boolean(record.result.permissionProfile)}
              onValueChange={val => onUpdateField(boundInstanceId, boundRevision, "sandboxMode", val)}
            />
          }
        />
      </div>
    );
  }

  return (
    <div className="border-t border-line">
      <SettingRow
        title="默认权限模式"
        description={record.result.supportedModes?.length === 0 ? "暂时无法确认该 CLI 支持的权限模式，请重新读取后再修改。" : undefined}
        stackOnNarrow
        control={
          /* 用户要求（A27 / UIP-0263）：设置页“默认权限模式”Select 触发器按 v0.1.3 基线（ui/select.js:23-25）仅显示纯文本与继承前景色的 12px 箭头、不渲染左侧权限图标（下拉弹层仍保留图标与提权警示色）；桌面与 <=760px 手机端均保持 120px 档位且窄屏竖排左对齐。 */
          <Select
            id="permission-global-permissionMode"
            ariaLabel="默认权限模式"
            options={modeSelectOptions}
            value={record.draft.permissionMode ?? ""}
            width="auto"
            className="w-[120px]"
            menuWidth={340}
            popupAutoWidth={false}
            popupMaxHeight={record.result.backend === "antigravity" ? 340 : 440}
            menuClassName={cn("composer-permissions-popup", `composer-${record.result.backend}-permissions-popup`)}
            disabled={!canWrite || record.result.supportedModes?.length === 0}
            renderValue={selected => (
              <>
                <span className={cn("min-w-0 flex-1 truncate", !selected && "text-muted")}>{selected?.label || "暂无可用选项"}</span>
                <Icon name="chevronDown" size={12} className="shrink-0" />
              </>
            )}
            onValueChange={val => onUpdateField(boundInstanceId, boundRevision, "permissionMode", val)}
          />
        }
      />
    </div>
  );
}

/**
 * 「设置 → 智能体 → 权限」独立子页（显式保存 + 重新读取）：
 * - Codex 提供批准策略与沙盒设置（含 customApproval / permissionProfile 保护）；
 * - Claude / Antigravity 提供 340px 宽带说明与警示色的默认权限模式选择，支持外部变更冲突检测。
 */
export function PermissionsSection({ runtimeBridge, adapters, active = true, preferredInstanceId }: PermissionsSectionProps) {
  const ctrl = usePermissionsController(runtimeBridge, adapters, active, preferredInstanceId);
  const currentInstance = useMemo(() => ctrl.instances.find(item => item.id === ctrl.selectedId) ?? null, [ctrl.instances, ctrl.selectedId]);
  const currentRecord = ctrl.records[ctrl.selectedId];
  const isReading = Boolean(ctrl.readingIds[ctrl.selectedId]);
  const isWriting = Boolean(ctrl.writingIds[ctrl.selectedId]);
  const isInitialReading = isReading && !currentRecord;
  const globalReadOnly = runtimeBridge.platform.readOnly();
  const cacheBlocked = ctrl.selectedId ? adapters.config.peekPermissions(ctrl.selectedId)?.blocked === true : false;
  const hasChanges = Object.keys(computeChanges(currentRecord)).length > 0;
  // 按 6072e9be6 恢复（LP-0755）：旧位置 assets/harness/permissions.js:178-199；校验 ownerKey 一致性。
  const currentOwner = ctrl.selectedId ? ctrl.computeOwner(ctrl.selectedId) : "";

  const canWrite = Boolean(
    runtimeBridge.platform.isConnected() &&
      !globalReadOnly &&
      currentRecord &&
      currentRecord.owner === currentOwner &&
      !currentRecord.result.readOnly &&
      currentInstance &&
      currentInstance.installed &&
      !currentInstance.error &&
      !currentRecord.needsRead &&
      !cacheBlocked &&
      !isWriting,
  );

  // 用户要求迟到选择仍绑定编辑时的实例与记录，不能把旧控件的值写入刚切换的权限配置。
  const updateDraftField = (targetInstanceId: string, targetRevision: string, field: string, value: string) => {
    if (!canWrite || !targetInstanceId || targetInstanceId !== ctrl.selectedId) return;
    ctrl.setRecords(prev => {
      const target = prev[targetInstanceId];
      if (!target || target.revision !== targetRevision) return prev;
      return { ...prev, [targetInstanceId]: { ...target, draft: { ...target.draft, [field]: value }, message: "尚未保存" } };
    });
  };

  const fallbackStatus = !ctrl.selectedId
    ? "尚未检测到可配置的实例"
    : currentInstance?.installed === false
      ? "所选实例尚未安装，请先在「会话实例」页完成安装。"
      : !currentInstance || currentInstance.error
        ? "所选实例暂不可用，请重新检测或明确选择其他实例。"
        : currentRecord?.result.readOnly || globalReadOnly
          ? "当前为只读访问"
          : "";

  const statusText = isInitialReading ? "" : currentRecord?.message || ctrl.readErrors[ctrl.selectedId] || fallbackStatus;
  const reloadDisabled = isReading || isWriting || !ctrl.selectedId || !currentInstance || Boolean(currentInstance.error) || !currentInstance.installed;

  return (
    <div className="flex flex-col" data-testid="settings-section-permissions">
      {/* 用户要求（A27 / UIP-0263）：对齐 v0.1.3 基线 style.css:3662（.appearance-hint），桌面与 <=760px 手机端均保持 margin-bottom 16px、line-height 1.6。 */}
      <p className="mt-0 mb-4 text-[0.85714rem] leading-[1.6] text-fg-secondary">
        修改所选实例的全局权限，与原生客户端设置共用。已有会话的单独权限选择保持不变。
      </p>

      <div className="flex flex-col gap-3.5">
        <SettingsCard>
          <div className="px-4 py-3 max-[760px]:p-3">
            <InstanceSelectField
              id="permission-instance"
              label="会话实例"
              layout="path-middle"
              instances={ctrl.instances}
              value={ctrl.selectedId}
              filePath={currentRecord?.result.path}
              allowUninstalled={false}
              allowUnavailable={false}
              ariaLabel="权限设置的会话实例"
              disabled={ctrl.instances.length === 0}
              onValueChange={nextId => {
                ctrl.setSelectedId(nextId);
                void ctrl.loadForInstance(nextId);
              }}
            />
          </div>

          {isInitialReading ? (
            <PermissionsSkeletonRows backend={currentInstance?.backend} />
          ) : currentRecord ? (
            <PermissionFieldsBody record={currentRecord} canWrite={canWrite} onUpdateField={updateDraftField} />
          ) : null}
        </SettingsCard>

        {/* 用户要求全部设置页操作栏统一移至卡片外部底部、采用“左状态 + 右按钮”同行底栏，保存按钮统一文案为「保存」并启用锁宽 Loading（避免改字变宽推挤左侧按钮），保留 aria-label="保存权限"。（LP-0183 / LP-0755 按 6072e9be6 恢复） */}
        <SettingsPageFooter
          status={statusText}
          statusTone={currentRecord?.needsRead || ctrl.readErrors[ctrl.selectedId] ? "warning" : "muted"}
          onReload={() => {
            if (hasChanges) ctrl.setReloadConfirmOpen(true);
            else void ctrl.loadForInstance(ctrl.selectedId, true);
          }}
          reloadBusyAriaLabel="正在重新读取"
          reloading={isReading && Boolean(currentRecord)}
          reloadDisabled={reloadDisabled}
          onSave={() => void ctrl.handleSave()}
          saveAriaLabel="保存权限"
          saveBusyAriaLabel="正在保存权限"
          saving={isWriting}
          saveDisabled={!canWrite || !hasChanges}
        />
      </div>

      {/* 按 6072e9be6 恢复（LP-0429）：旧位置 assets/harness/features/appearance/dialog.js:1537 */}
      <ConfirmDialog
        open={ctrl.reloadConfirmOpen}
        onOpenChange={ctrl.setReloadConfirmOpen}
        title="重新读取实例权限"
        description="当前未保存的权限修改将被原生配置替换。"
        tone="warning"
        confirmLabel="重新读取"
        cancelLabel="取消"
        onConfirm={() => {
          ctrl.setReloadConfirmOpen(false);
          void ctrl.loadForInstance(ctrl.selectedId, true);
        }}
      />
    </div>
  );
}
