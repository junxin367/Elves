import { Badge, Button, ContainerDialog, Icon, RevalidatingContainer, Spinner, Switch, cn, showToast } from "@elves/ui";
import { type Dispatch, type RefObject, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import { type InstanceSettingsAdapter, applySharedPreferencesToInstances, extractInstanceDisplayPreferences } from "../adapter/instanceAdapter";
import type { ExtensionBackend } from "../model/extensionTypes";
import {
  type InstanceRuntimeInfo,
  type InstanceSettingsPayload,
  type SettingsInstanceRecord,
  formatRelativeCheckTime,
  formatVersionText,
  sortInstancesForSettings,
  splitExecutablePath,
} from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";
import { DEFAULT_LOGIN_OP, type InstanceLoginOpState, isLoginOpBusyPhase } from "./InstanceIdentityRow";

const SETTINGS_INSTANCE_ID_PATTERN = /^[a-z][a-z0-9:_-]{0,159}$/;
const rememberedSettingsInstances = new Map<string, string>();

// 用户要求进入设置页「会话实例」不再跟随当前选中会话所属实例，而是按上一次在设置页选择的实例展示；
// 按授权 scope 隔离内存与 localStorage 记忆，退出重进设置页及刷新/重启后均恢复上次选择；
// 页面内已显式选中的目标在目录刷新中失效时仍保留原目标并停止写入，不悄悄改投其他实例，首次无记忆或不可用时回退列表首个可用实例。
export function readRememberedSettingsInstance(scope: string): string {
  if (!scope) return "";
  const cached = rememberedSettingsInstances.get(scope);
  if (cached && SETTINGS_INSTANCE_ID_PATTERN.test(cached)) return cached;
  if (typeof localStorage !== "undefined") {
    try {
      const saved = String(localStorage.getItem(`elves-settings-instance:${scope}`) || "").trim();
      if (SETTINGS_INSTANCE_ID_PATTERN.test(saved)) {
        rememberedSettingsInstances.set(scope, saved);
        return saved;
      }
    } catch {
      // 忽略存储受限错误
    }
  }
  return "";
}

export function rememberSettingsInstance(value: string, scope: string): void {
  if (!scope || !SETTINGS_INSTANCE_ID_PATTERN.test(value)) return;
  rememberedSettingsInstances.set(scope, value);
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(`elves-settings-instance:${scope}`, value);
    } catch {
      // 忽略存储受限错误
    }
  }
}

export function pickFallbackInstanceId(instances: readonly SettingsInstanceRecord[]): string {
  return instances.find(item => !item.error && item.installed)?.id ?? instances.find(item => !item.error)?.id ?? "";
}

export async function fetchSortedEnvironments(
  runtimeBridge: SettingsRuntimeBridge,
  instanceAdapter: InstanceSettingsAdapter,
  force: boolean,
  options?: { quietMaxAgeMs?: number; syncHostCatalog?: boolean },
): Promise<SettingsInstanceRecord[]> {
  const prefs = extractInstanceDisplayPreferences(runtimeBridge.sharedSettings.getSnapshot().settings);
  const envRes = await instanceAdapter.readEnvironments(force, undefined, prefs, options?.quietMaxAgeMs ? { quietMaxAgeMs: options.quietMaxAgeMs } : undefined);
  if (options?.syncHostCatalog) {
    void runtimeBridge.hostActions.syncInstanceCatalog(true).catch(() => {});
  }
  return sortInstancesForSettings(envRes.instances);
}

export type InstanceRuntimeOpPhase = "idle" | "checking" | "upgrading" | "installing" | "success" | "error";

export interface InstanceRuntimeOpState {
  phase: InstanceRuntimeOpPhase;
  message: string;
  output: string;
  failedAction: "" | "check" | "upgrade" | "install";
}

export const DEFAULT_RUNTIME_OP: Readonly<InstanceRuntimeOpState> = Object.freeze({
  phase: "idle",
  message: "",
  output: "",
  failedAction: "",
});

export function isRuntimeOpBusyPhase(phase: InstanceRuntimeOpPhase): boolean {
  return phase === "checking" || phase === "upgrading" || phase === "installing";
}

/** 封装实例 checkUpdate / upgrade / install 操作及跨页 updating 4s 轮询状态钩子。 */
export function useInstanceRuntimeController(params: {
  active: boolean;
  suspended: boolean;
  selectedId: string;
  instancesRef: React.RefObject<SettingsInstanceRecord[]>;
  record: InstanceSettingsPayload | null;
  canWrite: boolean;
  busyFlags: { loading: boolean; detecting: boolean; saving: boolean; resettingMemories: boolean };
  scope: string;
  instanceAdapter: InstanceSettingsAdapter;
  runtimeBridge: SettingsRuntimeBridge;
  onRetireRead: () => void;
  onRecordApplied: (id: string, next: InstanceSettingsPayload, nextIdentity?: string, needsRead?: boolean, status?: string) => void;
  onInstancesUpdated: (next: SettingsInstanceRecord[]) => void;
  onRequestRefresh: (id: string, opts: { bypassFresh?: boolean }) => void;
}) {
  const {
    active,
    suspended,
    selectedId,
    instancesRef,
    record,
    canWrite,
    busyFlags,
    scope,
    instanceAdapter,
    runtimeBridge,
    onRetireRead,
    onRecordApplied,
    onInstancesUpdated,
    onRequestRefresh,
  } = params;

  const [runtimeOps, setRuntimeOps] = useState<Record<string, InstanceRuntimeOpState>>({});
  const mountedRef = useRef(true);
  const selectedIdRef = useRef(selectedId);
  const runtimeOpsRef = useRef(runtimeOps);
  selectedIdRef.current = selectedId;
  runtimeOpsRef.current = runtimeOps;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const setRuntimeOpFor = useCallback((id: string, next: InstanceRuntimeOpState | null) => {
    if (!id) return;
    setRuntimeOps(prev => {
      const updated = { ...prev };
      if (!next || next.phase === "idle") delete updated[id];
      else updated[id] = next;
      return updated;
    });
  }, []);

  const currentOp = runtimeOps[selectedId] ?? DEFAULT_RUNTIME_OP;
  const localBusy = isRuntimeOpBusyPhase(currentOp.phase);
  const remoteUpdating = !localBusy && record?.runtime?.updating === true;

  // 跨页 runtime.updating 4s 轮询
  useEffect(() => {
    if (!active || suspended || !remoteUpdating || !selectedId) return;
    const timer = setTimeout(() => {
      if (!mountedRef.current || busyFlags.loading || busyFlags.detecting || busyFlags.saving || busyFlags.resettingMemories) return;
      onRequestRefresh(selectedId, { bypassFresh: true });
    }, 4000);
    return () => clearTimeout(timer);
  }, [active, suspended, remoteUpdating, selectedId, busyFlags, onRequestRefresh]);

  const handleInstallResult = useCallback(
    async (id: string, inst: SettingsInstanceRecord | null, res: InstanceSettingsPayload) => {
      const ins = res.installResult;
      const becameInstalled = ins?.installed === true || res.runtime?.installed === true;
      if (!becameInstalled) {
        if (ins && ins.ok === false) {
          const msg = ins.message || "安装失败，请查看详情后重试。";
          setRuntimeOpFor(id, { phase: "error", message: msg, output: ins.output || "", failedAction: "install" });
          if (selectedIdRef.current === id) showToast(msg, { variant: "error" });
        } else {
          onRecordApplied(id, res);
          setRuntimeOpFor(id, null);
        }
        return;
      }
      try {
        const sorted = await fetchSortedEnvironments(runtimeBridge, instanceAdapter, true, { syncHostCatalog: true });
        if (mountedRef.current) {
          onInstancesUpdated(sorted);
          const nextInst = sorted.find(item => item.id === id) ?? inst;
          onRecordApplied(id, res, instanceAdapter.getInstanceSettingsIdentity(id, "general", nextInst), false, "");
        }
      } catch {
        if (mountedRef.current) {
          onRecordApplied(id, res, undefined, true, "安装已完成，但实例目录同步失败，请点击「重新读取」重试。");
        }
      }
      if (ins && ins.ok === false) {
        const msg = ins.message || "安装脚本退出异常，但已检测到可执行文件，请查看详情确认。";
        setRuntimeOpFor(id, { phase: "error", message: msg, output: ins.output || "", failedAction: "install" });
        if (selectedIdRef.current === id) showToast(msg, { variant: "error" });
      } else {
        const okMsg = ins?.message || (res.runtime?.version ? `已安装 ${formatVersionText(res.runtime.version)}。` : "安装已完成。");
        setRuntimeOpFor(id, { phase: "success", message: okMsg, output: "", failedAction: "" });
        if (selectedIdRef.current === id) showToast(okMsg, { variant: "success" });
      }
    },
    [instanceAdapter, onInstancesUpdated, onRecordApplied, runtimeBridge, setRuntimeOpFor],
  );

  const runAction = useCallback(
    async (kind: "checkUpdate" | "upgrade" | "install") => {
      const id = selectedIdRef.current;
      const inst = instancesRef.current.find(item => item.id === id) ?? null;
      if (!canWrite || !record?.runtime || isRuntimeOpBusyPhase((runtimeOpsRef.current[id] ?? DEFAULT_RUNTIME_OP).phase)) return;
      const phase = kind === "checkUpdate" ? "checking" : kind === "upgrade" ? "upgrading" : "installing";
      const failedAction = kind === "checkUpdate" ? "check" : kind;
      onRetireRead();
      setRuntimeOpFor(id, { phase, message: "", output: "", failedAction: "" });
      try {
        const res =
          kind === "checkUpdate"
            ? await instanceAdapter.checkInstanceUpdate(id, undefined, inst)
            : kind === "upgrade"
              ? await instanceAdapter.upgradeInstance(id, undefined, inst)
              : await instanceAdapter.installInstance(id, undefined, inst);
        if (!mountedRef.current) return;
        if (kind === "checkUpdate") {
          onRecordApplied(id, res, undefined, false, "");
          setRuntimeOpFor(id, null);
          if (selectedIdRef.current === id) {
            const rt = res.runtime;
            showToast(
              rt?.hasUpdate && rt.latestVersion
                ? `发现新版本 ${formatVersionText(rt.latestVersion)}`
                : rt?.version
                  ? `已是最新版本 ${formatVersionText(rt.version)}`
                  : "已是最新版本",
              { variant: "info" },
            );
          }
        } else if (kind === "upgrade") {
          onRecordApplied(id, res, undefined, false, "");
          const upg = res.upgradeResult;
          if (upg && upg.ok === false) {
            const msg = upg.message || "升级失败，请查看详情后重试。";
            setRuntimeOpFor(id, { phase: "error", message: msg, output: upg.output || "", failedAction: "upgrade" });
            if (selectedIdRef.current === id) showToast(msg, { variant: "error" });
          } else {
            const okMsg = upg?.message || (res.runtime?.version ? `当前版本 ${formatVersionText(res.runtime.version)}。` : "升级已完成。");
            setRuntimeOpFor(id, { phase: "success", message: okMsg, output: "", failedAction: "" });
            if (selectedIdRef.current === id) showToast(okMsg, { variant: "success" });
            if (upg?.upgraded) {
              // 升级成功软失效模型目录，不清空当前模型列表避免闪回加载态。
              void runtimeBridge.hostActions.invalidateModelCatalog(scope, { mode: "soft", instanceId: id, notifySidePanes: true }).catch(() => {});
              if (id === runtimeBridge.hostActions.getActiveInstanceId?.()) {
                void runtimeBridge.hostActions.loadModels(true, { background: true, includeAvailable: true }).catch(() => {});
                runtimeBridge.hostActions.updateComposer();
              }
            }
          }
        } else {
          await handleInstallResult(id, inst, res);
        }
      } catch (error) {
        if (!mountedRef.current || isAbortError(error)) return;
        const fallback = kind === "checkUpdate" ? "检查新版本失败，请稍后重试。" : kind === "upgrade" ? "升级失败，请稍后重试。" : "安装失败，请稍后重试。";
        const msg = toSettingsApiError(error, fallback).message;
        setRuntimeOpFor(id, { phase: "error", message: msg, output: "", failedAction });
        if (selectedIdRef.current === id) showToast(msg, { variant: "error" });
      }
    },
    [
      canWrite,
      handleInstallResult,
      instanceAdapter,
      instancesRef,
      onRecordApplied,
      onRetireRead,
      record?.runtime,
      runtimeBridge.hostActions,
      scope,
      setRuntimeOpFor,
    ],
  );

  return { runtimeOpsRef, currentOp, localBusy, remoteUpdating, setRuntimeOpFor, runAction };
}

export interface InstanceCatalogSyncParams {
  runtimeBridge: SettingsRuntimeBridge;
  instanceAdapter: InstanceSettingsAdapter;
  scope: string;
  active: boolean;
  suspended: boolean;
  selectedInstanceId?: string;
  refs: {
    mountedRef: RefObject<boolean>;
    selectedIdRef: RefObject<string>;
    instancesRef: RefObject<SettingsInstanceRecord[]>;
    recordRef: RefObject<InstanceSettingsPayload | null>;
    userSelectedRef: RefObject<boolean>;
    readGenRef: RefObject<number>;
    catalogSyncSeqRef: RefObject<number>;
    externalRefreshRef: RefObject<boolean>;
  };
  runtimeOpsRef: RefObject<Record<string, InstanceRuntimeOpState>>;
  loginOpsRef: RefObject<Record<string, InstanceLoginOpState>>;
  busyFlags: { saving: boolean; resettingMemories: boolean; detecting: boolean; loading: boolean; loginBusy: boolean; localRuntimeBusy: boolean };
  setInstances: Dispatch<SetStateAction<SettingsInstanceRecord[]>>;
  setRecord: (next: InstanceSettingsPayload | null) => void;
  setDisplayOverrides: Dispatch<SetStateAction<Record<string, boolean>>>;
  patchIo: (patch: { detecting?: boolean; loading?: boolean; manualReloading?: boolean; statusMessage?: string }) => void;
  applySelectedId: (id: string, opts?: { remember?: boolean; userInitiated?: boolean }) => void;
  triggerRefresh: (id: string, opts?: { force?: boolean; instanceOverride?: SettingsInstanceRecord | null }) => void;
}

/** 实例目录初始化、后台 15s 防抖强扫（发现改名 WSL）、跨端订阅与手动重新读取同步。 */
export function useInstanceCatalogSync(params: InstanceCatalogSyncParams) {
  const {
    runtimeBridge,
    instanceAdapter,
    scope,
    active,
    suspended,
    selectedInstanceId,
    refs,
    runtimeOpsRef,
    loginOpsRef,
    busyFlags,
    setInstances,
    setRecord,
    setDisplayOverrides,
    patchIo,
    applySelectedId,
    triggerRefresh,
  } = params;

  const selectAndRefresh = useCallback(
    (sorted: SettingsInstanceRecord[], candidateId: string, force: boolean, allowRemembered: boolean) => {
      const remembered = allowRemembered && !candidateId ? readRememberedSettingsInstance(scope) : "";
      const hasCandidate = Boolean(candidateId && sorted.some(item => item.id === candidateId && !item.error));
      const hasRemembered = Boolean(remembered && sorted.some(item => item.id === remembered && !item.error));
      if (hasCandidate) {
        applySelectedId(candidateId);
        triggerRefresh(candidateId, { force, instanceOverride: sorted.find(i => i.id === candidateId) ?? null });
      } else if (!allowRemembered && candidateId && refs.userSelectedRef.current && refs.recordRef.current) {
        setRecord(null);
        patchIo({ statusMessage: "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。" });
      } else {
        const target =
          allowRemembered && candidateId && refs.userSelectedRef.current ? candidateId : hasRemembered ? remembered : pickFallbackInstanceId(sorted);
        applySelectedId(target);
        if (target) triggerRefresh(target, { force, instanceOverride: sorted.find(i => i.id === target) ?? null });
        else {
          setRecord(null);
          patchIo({ statusMessage: "尚未检测到可配置的会话实例。" });
        }
      }
    },
    [applySelectedId, patchIo, refs.recordRef, refs.userSelectedRef, scope, setRecord, triggerRefresh],
  );

  useEffect(() => {
    let cancelled = false;
    const syncSeq = ++refs.catalogSyncSeqRef.current;
    const init = async () => {
      if (!runtimeBridge.platform.isConnected()) {
        patchIo({ statusMessage: "连接远程服务后可读取实例设置。" });
        return;
      }
      if (!refs.instancesRef.current.length) patchIo({ detecting: true });
      try {
        const sorted = await fetchSortedEnvironments(runtimeBridge, instanceAdapter, false);
        if (cancelled || !refs.mountedRef.current || syncSeq !== refs.catalogSyncSeqRef.current) return;
        setInstances(sorted);
        patchIo({ detecting: false });
        selectAndRefresh(sorted, selectedInstanceId || refs.selectedIdRef.current, false, true);

        // 用户要求设置页移除独立“重新检测实例”按钮，且 WSL 改名后能识别新实例并隐藏旧实例：
        // 进入「会话实例」页时在后台静默执行 15s 防抖强扫实例目录，点击「重新读取」时同步强扫目录后再重读当前实例设置。
        void fetchSortedEnvironments(runtimeBridge, instanceAdapter, true, { quietMaxAgeMs: 15_000 })
          .then(nextSorted => {
            if (cancelled || !refs.mountedRef.current || syncSeq !== refs.catalogSyncSeqRef.current) return;
            setInstances(nextSorted);
            const cur = refs.selectedIdRef.current;
            if ((!cur || !nextSorted.some(i => i.id === cur && !i.error)) && (!cur || !refs.userSelectedRef.current)) {
              const fb = pickFallbackInstanceId(nextSorted);
              applySelectedId(fb);
              if (fb) triggerRefresh(fb, { instanceOverride: nextSorted.find(i => i.id === fb) ?? null });
            }
          })
          .catch(() => {});
      } catch (error) {
        if (!cancelled && refs.mountedRef.current && !isAbortError(error)) {
          setRecord(null);
          patchIo({ detecting: false, statusMessage: toSettingsApiError(error, "读取实例目录失败。").message });
        }
      }
    };
    void init();
    return () => {
      cancelled = true;
    };
  }, [applySelectedId, instanceAdapter, patchIo, refs, runtimeBridge, selectAndRefresh, selectedInstanceId, setInstances, setRecord, triggerRefresh]);

  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!refs.mountedRef.current) return;
      setInstances(prev => applySharedPreferencesToInstances(prev, runtimeBridge.sharedSettings.getSnapshot().settings));
      setDisplayOverrides({});
      if (!change.instance || suspended || !active) return;
      const curId = refs.selectedIdRef.current;
      if (change.instanceId && change.instanceId !== curId) return;
      const rtBusy = isRuntimeOpBusyPhase((runtimeOpsRef.current[curId] ?? DEFAULT_RUNTIME_OP).phase);
      const authBusy = isLoginOpBusyPhase((loginOpsRef.current[curId] ?? DEFAULT_LOGIN_OP).phase);
      if (busyFlags.saving || busyFlags.resettingMemories || busyFlags.detecting || busyFlags.loading || rtBusy || authBusy) {
        refs.externalRefreshRef.current = true;
      } else if (curId) {
        triggerRefresh(curId);
      }
    });
  }, [active, busyFlags, loginOpsRef, refs, runtimeBridge.sharedSettings, runtimeOpsRef, setDisplayOverrides, setInstances, suspended, triggerRefresh]);

  return useCallback(async () => {
    if (busyFlags.saving || busyFlags.resettingMemories || busyFlags.detecting || busyFlags.loading || busyFlags.loginBusy || busyFlags.localRuntimeBusy)
      return;
    if (!runtimeBridge.platform.isConnected()) {
      triggerRefresh(refs.selectedIdRef.current, { force: true });
      return;
    }
    const syncSeq = ++refs.catalogSyncSeqRef.current;
    refs.readGenRef.current += 1;
    patchIo({ loading: true, manualReloading: Boolean(refs.recordRef.current), statusMessage: "" });
    try {
      const sorted = await fetchSortedEnvironments(runtimeBridge, instanceAdapter, true, { syncHostCatalog: true });
      if (!refs.mountedRef.current || syncSeq !== refs.catalogSyncSeqRef.current) return;
      setInstances(sorted);
      patchIo({ loading: false, manualReloading: false });
      selectAndRefresh(sorted, refs.selectedIdRef.current, true, false);
    } catch (error) {
      if (refs.mountedRef.current && !isAbortError(error)) {
        patchIo({ loading: false, manualReloading: false, statusMessage: toSettingsApiError(error, "重新检测会话实例失败。").message });
      }
    }
  }, [busyFlags, instanceAdapter, patchIo, refs, runtimeBridge, selectAndRefresh, setInstances, triggerRefresh]);
}

function ArrowUpGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="block shrink-0 p-0 m-0"
    >
      <path d="M12 19V5M6 11l6-6 6 6" />
    </svg>
  );
}

function DownloadGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="block shrink-0 p-0 m-0"
    >
      <path d="M12 4v11m0 0-4-4m4 4 4-4M4 18v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1" />
    </svg>
  );
}

export interface InstanceRuntimeCardProps {
  instanceLabel: string;
  backend: ExtensionBackend;
  runtime: InstanceRuntimeInfo;
  disableAutoUpdate?: boolean;
  readOnly: boolean;
  readOnlyReason?: string;
  canWrite: boolean;
  runtimeOp: InstanceRuntimeOpState;
  onCheckUpdate: () => void;
  onUpgrade: () => void;
  onInstall: () => void;
  onToggleDisableAutoUpdate: (checked: boolean) => void;
  onCopyText: (text: string) => Promise<boolean>;
}

interface VersionDescriptionMeta {
  text: string;
  tone: "muted" | "info" | "success" | "warning" | "danger";
  showLogDetail: boolean;
}

interface RuntimeDerivedFlags {
  isUninstalled: boolean;
  isChecking: boolean;
  isInstalling: boolean;
  isUpgrading: boolean;
  isInstallable: boolean;
  isExternal: boolean;
  isMissing: boolean;
  isBlocked: boolean;
  hasUpdate: boolean;
  hasMatchingRetryError: boolean;
}

const DESC_TONE_CLASS: Record<VersionDescriptionMeta["tone"], string> = {
  muted: "text-muted",
  info: "text-info",
  success: "text-success-text",
  warning: "text-warning-text",
  danger: "text-danger-text",
};

function resolveVersionDescription(
  backend: ExtensionBackend,
  runtime: InstanceRuntimeInfo,
  op: InstanceRuntimeOpState,
  isReadOnly: boolean,
  readOnlyReason: string | undefined,
  f: RuntimeDerivedFlags,
): VersionDescriptionMeta {
  if (f.isChecking) return { text: "正在查询新版本…", tone: "info", showLogDetail: false };
  if (f.isInstalling) {
    const text =
      backend === "claude"
        ? "正在经 Anthropic 官方脚本下载并安装 Claude CLI…"
        : backend === "antigravity"
          ? "正在经 Google 官方脚本下载并安装 Antigravity CLI…"
          : "正在经 OpenAI 官方脚本下载并安装 Codex CLI…";
    return { text, tone: "info", showLogDetail: false };
  }
  if (f.isUpgrading) {
    const text =
      backend === "claude"
        ? "正在运行官方 claude update 检查并升级…"
        : backend === "antigravity"
          ? "正在运行官方 agy update 检查并升级…"
          : "正在升级，完成后新会话将使用新版本…";
    return { text, tone: "info", showLogDetail: false };
  }
  if (op.phase === "error") return { text: op.message || "操作失败，请稍后重试。", tone: "danger", showLogDetail: Boolean(op.output) };
  if (f.isUninstalled) {
    return {
      text: isReadOnly ? readOnlyReason || "当前为只读访问，无法执行安装。" : runtime.installDescription || "本机尚未安装此 CLI，点击右侧一键安装。",
      tone: "muted",
      showLogDetail: false,
    };
  }
  if (f.isExternal) return { text: runtime.externalReason || "当前路径由外部托管，请通过原安装方式更新。", tone: "muted", showLogDetail: false };
  if (f.isMissing) return { text: runtime.versionError || "未检测到可用的 CLI 可执行文件，请先安装对应 CLI。", tone: "warning", showLogDetail: false };
  if (f.isBlocked) return { text: runtime.blockedReason || "当前存在运行中的会话，请稍后再升级。", tone: "warning", showLogDetail: false };
  if (isReadOnly) return { text: readOnlyReason || "当前为只读访问，仅支持查看版本信息。", tone: "muted", showLogDetail: false };
  if (f.hasUpdate) return { text: `发现新版本 ${formatVersionText(runtime.latestVersion)}，点击右侧标签开始升级。`, tone: "success", showLogDetail: false };
  if (runtime.versionError) return { text: runtime.versionError, tone: "warning", showLogDetail: false };
  if (op.phase === "success" && op.message) return { text: op.message, tone: "success", showLogDetail: false };
  if (runtime.updateStrategy === "two-step") {
    const rel = formatRelativeCheckTime(runtime.lastCheckedAtMs);
    return { text: rel ? `已是最新版本 · ${rel}` : "点击右侧检查新版本并手动升级。", tone: "muted", showLogDetail: false };
  }
  return { text: "点击右侧经官方 CLI 直接检查并升级。", tone: "muted", showLogDetail: false };
}

function RuntimeActionTag(props: {
  instanceLabel: string;
  runtime: InstanceRuntimeInfo;
  runtimeOp: InstanceRuntimeOpState;
  readOnly: boolean;
  canWrite: boolean;
  flags: RuntimeDerivedFlags;
  onCheckUpdate: () => void;
  onUpgrade: () => void;
  onInstall: () => void;
}) {
  const { instanceLabel, runtime, runtimeOp, readOnly, canWrite, flags, onCheckUpdate, onUpgrade, onInstall } = props;
  if (flags.isChecking || flags.isUpgrading || flags.isInstalling) {
    const busyText = flags.isChecking ? "检查中…" : flags.isInstalling ? "安装中…" : "升级中…";
    return (
      <Button
        id="settings-general-version-action"
        variant="secondary"
        size="sm"
        disabled
        aria-busy="true"
        leadingIcon={<Spinner size={12} />}
        className="instance-version-tag instance-version-tag--busy"
      >
        {busyText}
      </Button>
    );
  }
  if (flags.isUninstalled) {
    if (readOnly)
      return (
        <Badge size="sm" variant="neutral">
          只读
        </Badge>
      );
    if (flags.isInstallable && flags.hasMatchingRetryError) {
      return (
        <Button
          id="settings-general-version-action"
          variant="danger-soft"
          size="sm"
          disabled={!canWrite}
          leadingIcon={<Icon name="refresh" size="1em" />}
          onClick={onInstall}
        >
          重试安装
        </Button>
      );
    }
    if (flags.isInstallable) {
      return (
        <Button
          id="settings-general-version-action"
          variant="secondary"
          size="sm"
          aria-label={`安装 ${instanceLabel}`}
          disabled={!canWrite}
          leadingIcon={<DownloadGlyph />}
          onClick={onInstall}
          className="instance-version-tag instance-version-tag--upgrade"
        >
          安装
        </Button>
      );
    }
    return (
      <Badge size="sm" variant="warning">
        未安装
      </Badge>
    );
  }
  if (flags.isExternal)
    return (
      <Badge size="sm" variant="neutral">
        外部托管
      </Badge>
    );
  if (flags.isMissing)
    return (
      <Badge size="sm" variant="warning">
        未就绪
      </Badge>
    );
  if (flags.isBlocked)
    return (
      <Badge size="sm" variant="warning">
        会话占用
      </Badge>
    );
  if (readOnly)
    return (
      <Badge size="sm" variant="neutral">
        只读
      </Badge>
    );
  if (flags.hasMatchingRetryError) {
    const isCheckRetry = runtimeOp.failedAction === "check";
    return (
      <Button
        id="settings-general-version-action"
        variant="danger-soft"
        size="sm"
        disabled={!canWrite}
        leadingIcon={<Icon name="refresh" size="1em" />}
        onClick={isCheckRetry ? onCheckUpdate : onUpgrade}
      >
        {isCheckRetry ? "重试检查" : "重试升级"}
      </Button>
    );
  }
  if (flags.hasUpdate) {
    const targetVer = formatVersionText(runtime.latestVersion);
    return (
      <Button
        id="settings-general-version-action"
        variant="secondary"
        size="sm"
        aria-label={`升级至 ${targetVer}`}
        disabled={!canWrite}
        leadingIcon={<ArrowUpGlyph />}
        onClick={onUpgrade}
        className="instance-version-tag instance-version-tag--upgrade"
      >
        升级 {targetVer}
      </Button>
    );
  }
  if (runtime.updateStrategy === "two-step") {
    return (
      <Button
        id="settings-general-version-action"
        variant="secondary"
        size="sm"
        aria-label="检查当前实例的新版本"
        disabled={!canWrite}
        onClick={onCheckUpdate}
        className="instance-version-tag"
      >
        检查更新
      </Button>
    );
  }
  return (
    <Button
      id="settings-general-version-action"
      variant="secondary"
      size="sm"
      aria-label="经官方 CLI 检查并升级当前实例"
      disabled={!canWrite}
      onClick={onUpgrade}
      className="instance-version-tag"
    >
      检查并升级
    </Button>
  );
}

/**
 * 用户要求（2026-12-06）：在「设置 → 会话实例」顶部实例栏下方展示「版本与升级」卡片，包含：
 * 1) 当前版本：版本号（未安装显示“未安装”）+ 单个合并后的 28px 紧凑操作标签（安装/检查更新/升级/检查并升级）或 20px 静态只读状态徽章；
 * 2) 程序路径：桌面端双段保尾截断（完整可选中复制）+ 32×32 复制按钮；
 * 3) 禁用自动升级：已安装时展示，按三端实际配置/调度分别持久化与说明，不影响手动升级。
 */
export function InstanceRuntimeCard(props: InstanceRuntimeCardProps) {
  const {
    instanceLabel,
    backend,
    runtime,
    disableAutoUpdate,
    readOnly,
    readOnlyReason,
    canWrite,
    runtimeOp,
    onCheckUpdate,
    onUpgrade,
    onInstall,
    onToggleDisableAutoUpdate,
    onCopyText,
  } = props;
  const [logDialogOpen, setLogDialogOpen] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const isUninstalled = runtime.installed === false || runtime.updateStrategy === "installable";
  const isChecking = runtimeOp.phase === "checking";
  const isInstalling = runtimeOp.phase === "installing" || (isUninstalled && runtime.updating === true);
  const isUpgrading = runtimeOp.phase === "upgrading" || (!isUninstalled && !isInstalling && runtime.updating === true);
  const isBusy = isChecking || isUpgrading || isInstalling;
  const isInstallable = isUninstalled && runtime.updateStrategy === "installable";
  const isExternal = !isUninstalled && runtime.updateStrategy === "external";
  const isMissing = !isUninstalled && (!runtime.path || runtime.updateStrategy === "unsupported");
  const isBlocked = !isUninstalled && !isExternal && !isMissing && Boolean(runtime.blockedReason);
  const hasUpdate = !isUninstalled && !isExternal && !isMissing && !isBlocked && !readOnly && runtime.hasUpdate === true && Boolean(runtime.latestVersion);
  const hasMatchingRetryError =
    runtimeOp.phase === "error" &&
    (isUninstalled ? runtimeOp.failedAction === "install" : runtimeOp.failedAction === "check" || runtimeOp.failedAction === "upgrade");
  const flags: RuntimeDerivedFlags = {
    isUninstalled,
    isChecking,
    isInstalling,
    isUpgrading,
    isInstallable,
    isExternal,
    isMissing,
    isBlocked,
    hasUpdate,
    hasMatchingRetryError,
  };

  const descMeta = resolveVersionDescription(backend, runtime, runtimeOp, readOnly, readOnlyReason, flags);

  const handleCopyPath = async () => {
    if (!runtime.path) return;
    if (!(await onCopyText(runtime.path))) return;
    showToast("已复制程序路径", { variant: "success" });
    setCopiedPath(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedPath(false);
    }, 1500);
  };

  const pathParts = runtime.path ? splitExecutablePath(runtime.path) : null;
  const failTitle = runtimeOp.failedAction === "install" ? "安装失败" : "升级失败";

  return (
    <SettingsSection title="版本与升级">
      <RevalidatingContainer revalidating={isBusy} className="rounded-[12px] overflow-hidden">
        <SettingsCard>
          <SettingRow
            title="当前版本"
            stackOnNarrow
            description={
              <span className={cn("inline-flex flex-wrap items-center gap-x-2 gap-y-0.5", DESC_TONE_CLASS[descMeta.tone])}>
                <span>{descMeta.text}</span>
                {descMeta.showLogDetail ? (
                  <button
                    type="button"
                    onClick={() => setLogDialogOpen(true)}
                    className="elves-focus-ring inline-flex items-center border-0 bg-transparent p-0 font-medium text-accent-text underline underline-offset-2 cursor-pointer"
                  >
                    查看详情
                  </button>
                ) : null}
              </span>
            }
            control={
              <div className="flex flex-wrap items-center justify-end gap-2.5 max-[760px]:w-full max-[760px]:justify-between">
                <span
                  className={cn(
                    "font-mono text-[length:var(--control-font-size-md,13px)] tabular-nums select-text",
                    !isUninstalled && runtime.version ? "text-fg" : "text-muted",
                  )}
                >
                  {isUninstalled ? "未安装" : formatVersionText(runtime.version)}
                </span>
                <RuntimeActionTag
                  instanceLabel={instanceLabel}
                  runtime={runtime}
                  runtimeOp={runtimeOp}
                  readOnly={readOnly}
                  canWrite={canWrite}
                  flags={flags}
                  onCheckUpdate={onCheckUpdate}
                  onUpgrade={onUpgrade}
                  onInstall={onInstall}
                />
              </div>
            }
          />

          <SettingRow
            title="程序路径"
            stackOnNarrow
            description={runtime.installSource || undefined}
            control={
              pathParts ? (
                <div className="flex min-w-0 max-w-[min(360px,100%)] items-center gap-1.5 max-[760px]:w-full max-[760px]:max-w-full max-[760px]:items-start max-[760px]:justify-between max-[760px]:gap-2">
                  <span
                    title={runtime.path}
                    className="inline-flex min-w-0 max-w-full items-center rounded-[6px] border border-[color-mix(in_srgb,var(--line)_70%,transparent)] bg-[color-mix(in_srgb,var(--code)_65%,transparent)] px-2 py-1 font-mono text-[length:var(--code-font-size,12px)] leading-[1.5] text-fg-secondary select-text max-[760px]:block max-[760px]:flex-1 max-[760px]:whitespace-normal max-[760px]:break-all"
                  >
                    {pathParts.prefix ? <span className="min-w-0 truncate max-[760px]:inline max-[760px]:whitespace-normal">{pathParts.prefix}</span> : null}
                    <span className="shrink-0 whitespace-nowrap max-[760px]:inline max-[760px]:whitespace-normal">{pathParts.tail}</span>
                  </span>
                  <Button
                    id="settings-general-copy-path"
                    variant="ghost"
                    size="sm"
                    iconOnly
                    aria-label="复制程序路径"
                    title="复制程序路径"
                    onClick={() => void handleCopyPath()}
                  >
                    <Icon name={copiedPath ? "check" : "copy"} size={16} className={copiedPath ? "text-success-text" : undefined} />
                  </Button>
                </div>
              ) : (
                <span className="text-[length:var(--control-font-size-md,13px)] text-muted">未检测到可执行文件</span>
              )
            }
          />

          {!isUninstalled && typeof disableAutoUpdate === "boolean" ? (
            <SettingRow
              title="禁用自动升级"
              description={runtime.autoUpdateDescription || "开启后停止自动升级，仅保留手动升级。"}
              control={
                <Switch
                  id="settings-general-disableAutoUpdate"
                  aria-label="禁用自动升级"
                  checked={disableAutoUpdate}
                  disabled={!canWrite || isBusy}
                  onCheckedChange={checked => onToggleDisableAutoUpdate(Boolean(checked))}
                />
              }
            />
          ) : null}
        </SettingsCard>
      </RevalidatingContainer>

      <ContainerDialog
        open={logDialogOpen}
        onOpenChange={setLogDialogOpen}
        title={`${instanceLabel} ${failTitle}`}
        description={runtimeOp.message || `${failTitle}，请查看下方命令输出`}
        className="w-[min(640px,calc(100vw-32px))]"
        footer={
          <>
            <Button
              variant="secondary"
              size="md"
              onClick={() =>
                void onCopyText(runtimeOp.output || runtimeOp.message || "").then(ok => {
                  if (ok) showToast("已复制升级日志", { variant: "success" });
                })
              }
            >
              复制日志
            </Button>
            <Button variant="primary" size="md" onClick={() => setLogDialogOpen(false)}>
              关闭
            </Button>
          </>
        }
      >
        <pre className="m-0 max-h-[360px] overflow-auto whitespace-pre-wrap break-words rounded-[8px] border border-line bg-side p-3 font-mono text-[length:var(--code-font-size,12px)] leading-[1.55] text-fg-secondary select-text">
          {runtimeOp.output || runtimeOp.message || "无详细输出"}
        </pre>
      </ContainerDialog>
    </SettingsSection>
  );
}
