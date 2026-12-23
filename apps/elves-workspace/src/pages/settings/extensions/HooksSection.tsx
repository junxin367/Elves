// 设置 → 扩展 → 钩子管理页（对齐 instance-settings.js section="hooks"）：
// - 使用 InstanceSelectField 选择已安装实例（未安装实例禁用并提示先去「会话实例」页安装）；
// - Codex / Claude 顶部展示「钩子设置」卡片与「开启钩子」三态总开关（支持原生默认 null）；Antigravity 无总开关；
// - 钩子条目列表支持独立开关即时保存（含回执核对与失败锁写回滚）、只读原因/状态展示，复用 instanceAdapter 60s 热缓存与 60ms IDB 持久快照竞速。

import { Badge, Button, RevalidatingContainer, SkeletonBox, SkeletonLine, StateBlock, Switch, Tooltip, cn, showToast } from "@elves/ui";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { isAbortError } from "../adapter/httpClient";
import {
  type InstanceFingerprint,
  type InstanceSettingsAdapter,
  applySharedPreferencesToInstances,
  extractInstanceDisplayPreferences,
} from "../adapter/instanceAdapter";
import type { InstanceInventoryRow, InstanceSettingsPayload, SettingsInstanceRecord } from "../model/instanceSettingsModel";
import { readRememberedSettingsInstance, rememberSettingsInstance, resolveInstanceSelectionOnSync } from "../instances/InstanceRuntimeCard";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { InstanceSelectField } from "../shared/InstanceSelectField";
import { SettingReadonlyValue, SettingRow, SettingsCard, SettingsPageFooter, SettingsSection } from "../shared/SettingRow";

export interface HooksSectionProps {
  bridge: SettingsRuntimeBridge;
  adapter: InstanceSettingsAdapter;
  instances?: readonly SettingsInstanceRecord[];
  selectedInstanceId?: string;
  onSelectedInstanceChange?: (instanceId: string) => void;
  active?: boolean;
  className?: string;
}

const FS_XS = "text-[length:var(--menu-description-font-size,11px)]";

function toFingerprint(inst: SettingsInstanceRecord | undefined): InstanceFingerprint | null {
  if (!inst) return null;
  return {
    id: inst.id,
    backend: inst.backend,
    environmentId: inst.environmentId,
    distribution: inst.distribution,
    user: inst.user,
    home: inst.home,
    executable: inst.executable,
    installed: inst.installed,
    error: inst.error,
  };
}

function pickDefaultHookInstance(list: readonly SettingsInstanceRecord[]): string {
  const ready = list.find(i => i.installed && !i.error && i.ready);
  if (ready) return ready.id;
  const installed = list.find(i => i.installed && !i.error);
  return installed ? installed.id : "";
}

function TriStateSwitch({
  label,
  value,
  disabled,
  loading = false,
  onChange,
}: {
  label: string;
  value: boolean | null | undefined;
  disabled: boolean;
  loading?: boolean;
  onChange: (next: boolean) => void;
}) {
  // 缺少显式值时使用原生默认：直接交由 @elves/ui Switch 的 indeterminate 第三态输出 role="checkbox" + aria-checked="mixed" 与居中滑块，不读成“关闭”。
  const isDefault = value == null;
  const node = (
    <Switch
      checked={value === true}
      indeterminate={isDefault}
      disabled={disabled}
      loading={loading}
      aria-label={isDefault ? `${label}，使用原生默认` : label}
      onCheckedChange={next => onChange(Boolean(next))}
    />
  );
  return isDefault ? <Tooltip content="当前使用原生默认，点击切换为显式开启">{node}</Tooltip> : node;
}

function HooksSkeleton() {
  // 对齐旧版 instance-settings.js:2229（appendSkeletonCard("76px", ...)）与 .appearance-field 61px/60px 行高基线。
  const rows = [
    { t: 140, s: 208 },
    { t: 175, s: 240 },
    { t: 130, s: 198 },
    { t: 155, s: 224 },
  ];
  return (
    <div aria-hidden="true">
      <SettingsSection title={<SkeletonLine width={76} variant="sm" />}>
        <SettingsCard>
          {rows.map((r, idx) => (
            <div
              key={idx}
              className="flex min-h-[61px] items-center justify-between gap-4 border-b border-line px-4 py-3 text-[1rem] leading-[1.5] last:min-h-[60px] last:border-b-0 max-[760px]:gap-3 max-[760px]:p-3"
            >
              <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
                <SkeletonLine width={r.t} variant="title" />
                <SkeletonLine width={r.s} variant="sub" />
              </div>
              <SkeletonBox rounded="switch" />
            </div>
          ))}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}

function HooksInventoryBody({
  record,
  disabled,
  busyKey,
  onToggleGlobal,
  onToggleRow,
  onInstallRow,
  onUninstallRow,
}: {
  record: InstanceSettingsPayload;
  disabled: boolean;
  busyKey: string;
  onToggleGlobal: (next: boolean) => void;
  onToggleRow: (row: InstanceInventoryRow, next: boolean) => void;
  onInstallRow: (row: InstanceInventoryRow) => void;
  onUninstallRow: (row: InstanceInventoryRow) => void;
}) {
  const inventory = record.inventory ?? { data: [] };
  const rows = Array.isArray(inventory.data) ? inventory.data : [];
  const hasInventoryError = typeof inventory.error === "string" && inventory.error.trim().length > 0;
  // Antigravity 的 hooks.json 按具名钩子单独声明 enabled，无全局总开关。
  const showGlobalSwitch = record.backend !== "antigravity";

  return (
    <div className="flex flex-col gap-[26px] max-[760px]:gap-5">
      {showGlobalSwitch ? (
        <SettingsSection title="钩子设置">
          <SettingsCard>
            <SettingRow
              title="开启钩子"
              description="按所选实例的原生钩子配置执行。"
              control={
                <TriStateSwitch label="开启钩子" value={inventory.enabled} disabled={disabled} loading={busyKey === "__global__"} onChange={onToggleGlobal} />
              }
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {inventory.message ? <p className={cn("m-0 px-0.5 leading-[1.5] text-muted", FS_XS)}>{inventory.message}</p> : null}

      {hasInventoryError || rows.length === 0 ? (
        /* 对齐线上基线 .ui-state-block.instance-settings-inventory-empty：直接呈现在分组区域外，留 12px 边距不套多余卡片壳。 */
        <StateBlock
          kind={hasInventoryError ? "error" : "empty"}
          density="compact"
          className="m-3"
          title={hasInventoryError ? "无法读取钩子" : "暂无钩子"}
          description={inventory.error || "所选实例尚未返回钩子。"}
        />
      ) : (
        <SettingsSection title="所选实例的 钩子">
          <SettingsCard>
            {rows.map((row, index) => {
              const rowId = row.id || row.name || row.path || `hook-${index}`;
              const label = row.name || row.id || row.path || "未命名钩子";
              const desc = row.description || row.transport || undefined;
              const inherited = row.enabled == null && (row.canToggle === true || Object.prototype.hasOwnProperty.call(row, "enabled"));
              let primaryControl: ReactNode = null;
              if (row.canToggle === true) {
                primaryControl = (
                  <TriStateSwitch label={label} value={row.enabled} disabled={disabled} loading={busyKey === rowId} onChange={next => onToggleRow(row, next)} />
                );
              } else if (row.readOnlyReason) {
                primaryControl = <SettingReadonlyValue>{row.readOnlyReason}</SettingReadonlyValue>;
              } else if (typeof row.enabled === "boolean") {
                primaryControl = <SettingReadonlyValue>{row.enabled ? "已开启" : "已关闭"}</SettingReadonlyValue>;
              } else if (inherited) {
                primaryControl = <SettingReadonlyValue>使用原生默认</SettingReadonlyValue>;
              }
              let control: ReactNode = primaryControl;
              if (row.canUninstall === true && row.id) {
                // 用户要求（2026-12-23）：已安装受管钩子的「卸载」按钮置于左侧、启停开关置于右侧（仅互换二者顺序，不影响未安装占位的「安装」分支）。
                control = (
                  <div className="flex items-center gap-2.5">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={disabled}
                      loading={busyKey === `${rowId}:uninstall`}
                      aria-label={`卸载受管钩子 ${label}`}
                      onClick={() => onUninstallRow(row)}
                    >
                      卸载
                    </Button>
                    {primaryControl}
                  </div>
                );
              } else if (row.installed === false && row.canInstall === true && row.id) {
                control = (
                  <div className="flex items-center gap-2.5">
                    {primaryControl}
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={disabled}
                      loading={busyKey === `${rowId}:install`}
                      aria-label={`安装受管钩子 ${label}`}
                      onClick={() => onInstallRow(row)}
                    >
                      安装
                    </Button>
                  </div>
                );
              }
              const badge = row.managed ? <Badge variant="neutral">Elves 受管钩子</Badge> : undefined;
              return <SettingRow key={rowId} title={label} badge={badge} description={desc} control={control} />;
            })}
          </SettingsCard>
        </SettingsSection>
      )}
    </div>
  );
}

/* ---------- 钩子数据加载、60s 热缓存 + IDB 持久快照竞速与双版本锁保存引擎 ---------- */

interface HooksEngineState {
  instances: SettingsInstanceRecord[];
  selectedId: string;
  record: InstanceSettingsPayload | null;
  detecting: boolean;
  loading: boolean;
  revalidating: boolean;
  manualReloading: boolean;
  saving: boolean;
  busyKey: string;
  needsRead: boolean;
  message: string;
  error: string;
}

function assertHookSaveMatches(settings: Record<string, unknown>, res: InstanceSettingsPayload) {
  // 核对保存回执中的实际值与提交目标一致，防止外部并发覆盖导致静默漂移。
  for (const [k, v] of Object.entries(settings)) {
    if (k === "hook" && v && typeof v === "object") {
      const patch = v as { id: string; enabled?: boolean; action?: string };
      const matched = res.inventory?.data?.find(row => row.id === patch.id);
      if (patch.action === "install") {
        if (!matched || matched.installed !== true || matched.enabled !== true) {
          throw new Error("安装受管钩子结果与预期不一致，请重新读取核对。");
        }
        continue;
      }
      if (patch.action === "uninstall") {
        if (!matched || matched.installed !== false) {
          throw new Error("卸载受管钩子结果与预期不一致，请重新读取核对。");
        }
        continue;
      }
      if (matched?.enabled !== patch.enabled) {
        throw new Error("保存结果与所选设置不一致，请重新读取核对。");
      }
      continue;
    }
    const actual = k === "enabled" ? res.inventory?.enabled : undefined;
    if (actual !== v) throw new Error("保存结果与所选设置不一致，请重新读取核对。");
  }
}

interface HooksRuntimeRef {
  disposed: boolean;
  gen: number;
  abort: AbortController | null;
  saving: boolean;
  selectedId: string;
  record: InstanceSettingsPayload | null;
  instances: SettingsInstanceRecord[];
}

async function performHookSave(args: {
  rt: HooksRuntimeRef;
  bridge: SettingsRuntimeBridge;
  adapter: InstanceSettingsAdapter;
  needsRead: boolean;
  settings: Record<string, unknown>;
  busyKey: string;
  setState: (fn: (prev: HooksEngineState) => HooksEngineState) => void;
}) {
  const { rt, bridge, adapter, needsRead, settings, busyKey, setState } = args;
  const targetId = rt.selectedId;
  const expected = rt.record;
  const targetInst = rt.instances.find(i => i.id === targetId);
  const isReadOnly = !bridge.platform.isConnected() || bridge.platform.readOnly() || Boolean(expected?.readOnly);
  if (rt.disposed || rt.saving || !expected || !targetId || !targetInst || isReadOnly || needsRead) return;

  const fp = toFingerprint(targetInst);
  const expectedIdentity = adapter.getInstanceSettingsIdentity(targetId, "hooks", fp);
  rt.abort?.abort();
  rt.gen += 1;
  adapter.abortInstanceSettingsRead(targetId, "hooks", fp);
  adapter.invalidateInstanceSettings(targetId);
  rt.saving = true;
  setState(p => ({ ...p, saving: true, busyKey, message: "", error: "" }));

  try {
    const res = await adapter.saveInstanceSettings({
      instanceId: targetId,
      section: "hooks",
      settings,
      expectedRevision: expected.revision,
      expectedPreferenceRevision: expected.preferenceRevision,
      instance: fp,
    });
    if (rt.disposed || rt.selectedId !== targetId) return;
    if (expectedIdentity !== adapter.getInstanceSettingsIdentity(targetId, "hooks", fp)) {
      throw new Error("实例或服务已变化，请重新读取核对保存结果。");
    }
    assertHookSaveMatches(settings, res);
    const stored = adapter.storeInstanceSettings(targetId, "hooks", res, fp);
    const blocked = adapter.peekInstanceSettings(targetId, "hooks", fp)?.blocked === true;
    rt.record = stored;
    setState(p => ({ ...p, record: stored, saving: false, busyKey: "", needsRead: blocked }));
  } catch (err) {
    if (rt.disposed || rt.selectedId !== targetId) return;
    const msg = err instanceof Error && err.message ? err.message : "保存钩子设置失败，未自动重复保存，请重新读取核对。";
    rt.record = expected;
    setState(p => ({ ...p, record: expected, saving: false, busyKey: "", needsRead: true, message: msg }));
    showToast(msg, { variant: "danger" });
  } finally {
    rt.saving = false;
  }
}

function useHooksSettings(props: HooksSectionProps) {
  const { bridge, adapter, instances: externalInstances, selectedInstanceId, onSelectedInstanceChange, active = true } = props;
  const [state, setState] = useState<HooksEngineState>({
    instances: externalInstances ? [...externalInstances] : [],
    selectedId: selectedInstanceId ?? "",
    record: null,
    detecting: false,
    loading: false,
    revalidating: false,
    manualReloading: false,
    saving: false,
    busyKey: "",
    needsRead: false,
    message: "",
    error: "",
  });

  const rtRef = useRef<HooksRuntimeRef>({
    disposed: false,
    gen: 0,
    abort: null,
    saving: false,
    selectedId: selectedInstanceId ?? "",
    record: null,
    instances: externalInstances ? [...externalInstances] : [],
  });
  const rt = rtRef.current;

  const currentInstances = externalInstances && externalInstances.length > 0 ? externalInstances : state.instances;
  const effectiveSelectedId = selectedInstanceId !== undefined ? selectedInstanceId : state.selectedId;
  rt.instances = [...currentInstances];
  rt.selectedId = effectiveSelectedId;

  const setSelected = useCallback(
    (nextId: string) => {
      rt.selectedId = nextId;
      onSelectedInstanceChange?.(nextId);
      setState(p => (p.selectedId === nextId ? p : { ...p, selectedId: nextId }));
    },
    [onSelectedInstanceChange, rt],
  );

  const loadHooks = useCallback(
    async (
      targetId: string,
      list: readonly SettingsInstanceRecord[],
      { force = false, bypassFresh = false }: { force?: boolean; bypassFresh?: boolean } = {},
    ) => {
      if (rt.disposed || rt.saving) return;
      rt.abort?.abort();
      const ac = new AbortController();
      rt.abort = ac;
      const version = ++rt.gen;

      const target = list.find(i => i.id === targetId);
      if (!targetId || !target || target.error) {
        rt.record = null;
        setState(p => ({
          ...p,
          record: null,
          loading: false,
          revalidating: false,
          needsRead: false,
          error: "",
          message: list.length ? "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。" : "尚未检测到可配置的会话实例。",
        }));
        return;
      }
      if (target.installed === false) {
        rt.record = null;
        setState(p => ({
          ...p,
          record: null,
          loading: false,
          revalidating: false,
          needsRead: false,
          error: "",
          message: "所选实例尚未安装，请先在「会话实例」页完成安装。",
        }));
        return;
      }
      if (!bridge.platform.isConnected()) {
        rt.record = null;
        setState(p => ({ ...p, record: null, loading: false, revalidating: false, needsRead: false, error: "", message: "连接远程服务后可读取实例设置。" }));
        return;
      }

      const fp = toFingerprint(target);
      const cached = !force ? adapter.peekInstanceSettings(targetId, "hooks", fp) : null;
      const keepRec = cached?.value ?? (rt.record?.instanceId === targetId ? rt.record : null);
      if (cached?.value) rt.record = cached.value;
      const skipFresh = force || bypassFresh;
      if (!skipFresh && cached?.fresh && cached.value) {
        setState(p => ({ ...p, record: cached.value, loading: false, revalidating: false, needsRead: cached.blocked, message: "", error: "" }));
        return;
      }

      setState(p => ({
        ...p,
        record: keepRec,
        loading: !keepRec,
        revalidating: Boolean(keepRec),
        manualReloading: force && Boolean(keepRec),
        needsRead: force || cached?.blocked === true,
        message: "",
        error: "",
      }));
      try {
        const result = await adapter.readInstanceSettings(targetId, "hooks", {
          force,
          bypassFresh: skipFresh && !force,
          background: Boolean(keepRec),
          signal: ac.signal,
          instance: fp,
          onHydratedSnapshot: hit => {
            if (rt.disposed || version !== rt.gen || rt.selectedId !== targetId) return;
            rt.record = hit.value;
            // IDB 持久快照仅用于零闪现展示，后台核对完成前按 blocked=true 锁定写入。
            setState(p => ({ ...p, record: hit.value, loading: false, revalidating: true, needsRead: hit.blocked }));
          },
        });
        if (rt.disposed || version !== rt.gen || rt.selectedId !== targetId) return;
        rt.record = result;
        setState(p => ({ ...p, record: result, loading: false, revalidating: false, manualReloading: false, needsRead: false, message: "", error: "" }));
      } catch (err) {
        if (rt.disposed || version !== rt.gen || rt.selectedId !== targetId || isAbortError(err)) return;
        const msg = err instanceof Error && err.message ? err.message : "读取钩子配置失败，请重新读取核对。";
        setState(p => ({
          ...p,
          loading: false,
          revalidating: false,
          manualReloading: false,
          needsRead: true,
          error: p.record ? "" : msg,
          message: p.record ? `后台核对失败，保留上次设置；重新读取后可继续修改。${msg}` : "",
        }));
      }
    },
    [adapter, bridge, rt],
  );

  const syncCatalogAndLoad = useCallback(
    async (force = false) => {
      if (rt.disposed || rt.saving) return;
      if (!bridge.platform.isConnected()) {
        rt.record = null;
        setState(p => ({ ...p, record: null, detecting: false, loading: false, revalidating: false, message: "连接远程服务后可读取实例设置。", error: "" }));
        return;
      }
      let list = rt.instances;
      if (force || !list.length) {
        setState(p => ({ ...p, detecting: !p.record, revalidating: Boolean(p.record), error: "" }));
        try {
          const prefs = extractInstanceDisplayPreferences(bridge.sharedSettings.getSnapshot());
          const envRes = await adapter.readEnvironments(force, undefined, prefs);
          if (rt.disposed) return;
          list = applySharedPreferencesToInstances(envRes.instances, bridge.sharedSettings.getSnapshot());
          rt.instances = list;
          setState(p => ({ ...p, instances: list, detecting: false }));
        } catch (err) {
          if (rt.disposed || isAbortError(err)) return;
          const msg = err instanceof Error && err.message ? err.message : "无法读取会话实例目录。";
          setState(p => ({ ...p, detecting: false, loading: false, revalidating: false, error: p.record ? "" : msg, message: p.record ? msg : "" }));
          return;
        }
      }
      // 按 6072e9be6 恢复（LP-0711）：旧位置 features/settings/instance-settings.js:2911-2940（首次进入优先恢复上次设置页记忆实例，已显式选中目标失效时保留原目标并停止写入）
      const scope = bridge.platform.authorizationScope();
      const remembered = !rt.selectedId ? readRememberedSettingsInstance(scope) : "";
      const decision = resolveInstanceSelectionOnSync({
        sorted: list,
        explicitTarget: rt.selectedId,
        rememberedTarget: remembered,
        allowUninstalled: false,
        mode: "show",
        userSelected: Boolean(rt.selectedId),
        hasRecord: Boolean(rt.record),
      });
      const nextId = decision.kind === "empty" ? pickDefaultHookInstance(list) : decision.instanceId;
      if (nextId !== rt.selectedId) setSelected(nextId);
      await loadHooks(nextId, list, { force });
    },
    [adapter, bridge, loadHooks, rt, setSelected],
  );

  const saveHooks = useCallback(
    (settings: Record<string, unknown>, busyKey: string) => performHookSave({ rt, bridge, adapter, needsRead: state.needsRead, settings, busyKey, setState }),
    [adapter, bridge, rt, state.needsRead],
  );

  useEffect(() => {
    rt.disposed = false;
    return () => {
      rt.disposed = true;
      rt.abort?.abort();
    };
  }, [rt]);

  useEffect(() => {
    if (active) void syncCatalogAndLoad(false);
  }, [active, effectiveSelectedId, externalInstances, syncCatalogAndLoad]);

  useEffect(
    () =>
      bridge.sharedSettings.subscribe(change => {
        if (rt.disposed || !change || rt.saving) return;
        if (change.readOnlyChanged || change.instance) {
          adapter.invalidateInstanceSettings(rt.selectedId || undefined);
          if (active) void syncCatalogAndLoad(false);
        }
      }),
    [active, adapter, bridge, rt, syncCatalogAndLoad],
  );

  return { state, currentInstances, effectiveSelectedId, setSelected, syncCatalogAndLoad, saveHooks };
}

/* ---------- HooksSection 主组件 ---------- */

export function HooksSection(props: HooksSectionProps) {
  const { bridge, className } = props;
  const { state, currentInstances, effectiveSelectedId, setSelected, syncCatalogAndLoad, saveHooks } = useHooksSettings(props);
  const isReadOnly = !bridge.platform.isConnected() || bridge.platform.readOnly() || Boolean(state.record?.readOnly);
  const hasInventoryError = Boolean(state.record?.inventory?.error);
  const writeLocked = isReadOnly || hasInventoryError || state.needsRead || state.saving || state.loading || state.detecting;
  const loadingInitial = (state.detecting || state.loading) && !state.record;

  // 用户要求对齐线上基线：正常加载与空闲态底栏不显示多余常驻说明；仅输出真实状态/错误/只读提示，首读骨架期「重新读取」按钮禁用但不转圈。
  const footerStatus =
    state.message || state.error || (isReadOnly && state.record ? state.record.readOnlyReason || "当前为只读访问，仅可查看原生钩子配置。" : "");
  const showManualReloadSpinner = state.manualReloading && state.revalidating && Boolean(state.record);

  return (
    <div data-testid="settings-section-hooks" className={cn("flex flex-col", className)}>
      <header className="mb-3.5 flex flex-col max-[760px]:mb-2.5">
        <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">钩子</h2>
        <p className="mt-1 mb-0 text-[0.85714rem] leading-[1.5] text-fg-secondary">查看和管理所选实例的原生钩子。</p>
      </header>

      <SettingsCard className="mb-[26px] max-[760px]:mb-5">
        <SettingRow
          title="会话实例"
          control={
            // 按 6072e9be6 恢复（LP-0711）：旧位置 features/settings/instance-settings.js:1503,2960-2968（扩展页禁用报错及未安装项，切换实例同步写入设置页记忆）
            <InstanceSelectField
              instances={currentInstances}
              value={effectiveSelectedId}
              allowUninstalled={false}
              allowUnavailable={false}
              disabled={state.saving || state.detecting}
              placeholder={state.detecting ? "正在检测实例…" : "选择会话实例"}
              ariaLabel="选择钩子所属会话实例"
              onValueChange={nextId => {
                if (nextId !== effectiveSelectedId) {
                  rememberSettingsInstance(nextId, bridge.platform.authorizationScope());
                  setSelected(nextId);
                }
              }}
            />
          }
        />
      </SettingsCard>

      <RevalidatingContainer revalidating={state.revalidating && Boolean(state.record)}>
        {loadingInitial ? (
          <HooksSkeleton />
        ) : state.record ? (
          <HooksInventoryBody
            record={state.record}
            disabled={writeLocked}
            busyKey={state.busyKey}
            onToggleGlobal={next => void saveHooks({ enabled: next }, "__global__")}
            onToggleRow={(row, next) => {
              if (row.id) void saveHooks({ hook: { id: row.id, enabled: next } }, row.id);
            }}
            onInstallRow={row => {
              if (row.id) void saveHooks({ hook: { id: row.id, action: "install" } }, `${row.id}:install`);
            }}
            onUninstallRow={row => {
              if (row.id) void saveHooks({ hook: { id: row.id, action: "uninstall" } }, `${row.id}:uninstall`);
            }}
          />
        ) : null}
      </RevalidatingContainer>

      <SettingsPageFooter
        className="mt-3.5"
        status={footerStatus}
        statusTone="muted"
        reloading={showManualReloadSpinner}
        reloadDisabled={state.loading || state.detecting || state.saving}
        onReload={() => void syncCatalogAndLoad(true)}
      />
    </div>
  );
}
