import {
  Button,
  ConfirmDialog,
  Icon,
  RevalidatingContainer,
  Select,
  type SelectOption,
  SkeletonBox,
  SkeletonLine,
  StateBlock,
  Switch,
  UnitInput,
  cn,
} from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isAbortError, toSettingsApiError } from "../adapter/httpClient";
import { type InstanceModelCatalogItem, normalizeSharedSnapshot } from "../adapter/sharedAdapter";
import type { SettingsInstanceRecord } from "../model/instanceSettingsModel";
import { isClaudeAccountInstance, sortInstancesForSettings } from "../model/instanceSettingsModel";
import {
  CONVERSATION_NAMING_BOUNDS,
  type ConversationNamingSettings,
  DEFAULT_CONVERSATION_NAMING_PROMPT,
  validateConversationNamingDraft,
} from "../model/sharedSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import type { WorkspaceSettingsAdapters } from "../settingsAdapter";
import { InstanceBrandIcon } from "../shared/InstanceSelectField";
import { SettingRow, SettingsCard, SettingsPageFooter, SettingsSection, type SettingsStatusTone } from "../shared/SettingRow";
import { SettingsPromptDialog } from "../shared/SettingsPromptDialog";

export interface ConversationNamingSectionProps {
  runtimeBridge: SettingsRuntimeBridge;
  adapters: WorkspaceSettingsAdapters;
  active?: boolean;
}

interface PromptEditAnchor {
  baseSettings: Record<string, unknown>;
  expectedRevision: number;
  epoch: string;
  initialPrompt: string;
  defaultPrompt: string;
}

function readNamingFromShared(rawSettings: Record<string, unknown>): ConversationNamingSettings {
  return normalizeSharedSnapshot({ settings: rawSettings }).settings.conversationNaming;
}

function parsePositiveInt(raw: string): number {
  const text = raw.trim();
  return /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

export function buildNamingInstanceOptions(instances: readonly SettingsInstanceRecord[], selectedId: string): SelectOption<string>[] {
  // 用户特定要求：
  // 1. Antigravity 暂不支持作为自动命名引擎；
  // 2. Claude 账号登录方式（非 API 接入模式）禁用作为会话命名实例且不在下拉选项中出现，仅保留 Codex 与 API 接入模式的 Claude 实例；
  // 3. 未安装默认槽位不在下拉中透出，历史已保存的失效/账号登录配置仅作为底部禁用项保留供用户识别并改选。
  const installed = instances.filter(item => item.installed && !isClaudeAccountInstance(item));
  const options: SelectOption<string>[] = installed.map(inst => {
    const blocked = inst.backend === "antigravity";
    const label = inst.label || inst.name || inst.id;
    return {
      value: inst.id,
      label: blocked ? `${label}（暂不可用）` : label,
      icon: <InstanceBrandIcon backend={inst.backend} instanceId={inst.id} wslDistribution={inst.distribution} size={14} />,
      disabled: blocked || !inst.ready || Boolean(inst.error),
    };
  });
  if (selectedId && !options.some(opt => opt.value === selectedId)) {
    const known = instances.find(item => item.id === selectedId);
    const knownLabel = known?.label || known?.name || selectedId;
    const fallbackLabel =
      known?.installed === false ? `${knownLabel}（未安装）` : isClaudeAccountInstance(known) ? `${knownLabel}（账号登录暂不支持）` : selectedId;
    options.push({
      value: selectedId,
      label: fallbackLabel,
      icon: (
        <InstanceBrandIcon
          backend={known?.backend || selectedId.split(":")[0] || "codex"}
          instanceId={selectedId}
          wslDistribution={known?.distribution}
          size={14}
        />
      ),
      disabled: true,
    });
  }
  return options;
}

function buildNamingModelOptions(models: readonly InstanceModelCatalogItem[], selectedModel: string): SelectOption<string>[] {
  // 模型隐藏偏好只限制选择列表；已有命名配置继续保留，不因隐藏而停用或改投其他模型。
  const options: SelectOption<string>[] = models
    .filter(item => item.hiddenByInstance !== true)
    .map(item => ({
      value: item.model,
      label: item.displayName || item.model,
      description: item.displayName && item.displayName !== item.model ? item.model : undefined,
    }));
  if (selectedModel && !options.some(opt => opt.value === selectedModel)) {
    const existing = models.find(item => item.model === selectedModel);
    options.unshift({
      value: selectedModel,
      label: existing?.hiddenByInstance === true ? `${existing.displayName || selectedModel}（已隐藏，保留当前配置）` : `${selectedModel}（请核对可用状态）`,
      disabled: true,
    });
  }
  return options;
}

// 按 v0.1.3 基线与统一加载约定还原（UIP-0262 / A27 UIP-0261）：
// 首次读取会话命名设置未就绪时呈现 1:1 等高整行纯骨架（桌面分组间距 26px、手机 <=760px 24px 且“命名实例与模型”行上下堆叠并按 200:240 基准弹性收缩），
// 禁止同行混搭实字/实控件或暴露未就绪的原始实例 ID；骨架期底栏不重复显示“正在读取…”。
function ConversationNamingSkeleton() {
  const groups: ReadonlyArray<{
    title: number;
    rows: ReadonlyArray<{ title: number; sub?: number; stackMobile?: boolean; right: React.ReactNode }>;
  }> = [
    {
      title: 58,
      rows: [
        { title: 58, sub: 220, right: <SkeletonBox rounded="switch" /> },
        {
          title: 96,
          sub: 196,
          stackMobile: true,
          right: (
            <div className="flex min-w-0 flex-nowrap items-center justify-end gap-2 max-[760px]:w-full">
              <SkeletonBox
                height={36}
                rounded="control"
                className="min-w-[60px] shrink basis-[calc(200*var(--ui-narrow-unit,1px))] w-[calc(200*var(--ui-narrow-unit,1px))]"
              />
              <SkeletonBox
                height={36}
                rounded="control"
                className="min-w-[60px] shrink basis-[calc(240*var(--ui-narrow-unit,1px))] w-[calc(240*var(--ui-narrow-unit,1px))]"
              />
            </div>
          ),
        },
        { title: 84, right: <SkeletonBox height={36} rounded="control" className="w-[calc(120*var(--ui-narrow-unit,1px))]" /> },
        { title: 96, right: <SkeletonBox width={60} height={36} rounded="control" /> },
      ],
    },
    {
      title: 58,
      rows: [{ title: 84, sub: 204, right: <SkeletonBox rounded="switch" /> }],
    },
  ];

  return (
    <div aria-hidden="true" className="flex flex-col gap-[26px] max-[760px]:gap-6">
      {groups.map((group, groupIdx) => (
        <SettingsSection key={groupIdx} title={<SkeletonLine width={group.title} variant="sm" />}>
          <SettingsCard>
            {group.rows.map((row, rowIdx) => (
              <div
                key={rowIdx}
                className={cn(
                  "flex min-h-[61px] items-center justify-between gap-4 border-b border-line px-4 py-3 text-[1rem] leading-[1.5] last:min-h-[60px] last:border-b-0 max-[760px]:gap-2.5 max-[760px]:p-3",
                  row.stackMobile && "max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2",
                )}
              >
                <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
                  <SkeletonLine width={row.title} variant="title" />
                  {row.sub ? <SkeletonLine width={row.sub} variant="sub" /> : null}
                </div>
                {row.right}
              </div>
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}
    </div>
  );
}

/** 封装会话命名所选实例的真实模型目录加载（POST /api/read/models）与代次竞态保护。 */
function useNamingModelCatalog(params: {
  adapters: WorkspaceSettingsAdapters;
  mountedRef: React.RefObject<boolean>;
  instancesRef: React.RefObject<SettingsInstanceRecord[]>;
  draftRef: React.RefObject<ConversationNamingSettings>;
  onStatusChange: (msg: string, tone: SettingsStatusTone) => void;
}) {
  const { adapters, mountedRef, instancesRef, draftRef, onStatusChange } = params;
  const [loadedModels, setLoadedModels] = useState<InstanceModelCatalogItem[]>([]);
  const [catalogOwnerId, setCatalogOwnerId] = useState<string>("");
  const [loadingModels, setLoadingModels] = useState(false);
  const modelGenRef = useRef(0);
  const loadedCountRef = useRef(0);
  loadedCountRef.current = loadedModels.length;

  const loadModelsForInstance = useCallback(
    async (instanceId: string, options: { force?: boolean; listOverride?: readonly SettingsInstanceRecord[] } = {}) => {
      const { force = false, listOverride } = options;
      const gen = ++modelGenRef.current;
      const list = listOverride ?? instancesRef.current;
      const target = list.find(item => item.id === instanceId);
      // 用户要求切回命名页先保留已有模型，只有切换实际实例时清除另一实例的目录。
      setCatalogOwnerId(prev => {
        if (prev !== instanceId) setLoadedModels([]);
        return instanceId;
      });
      if (!instanceId || !target || !target.ready || target.error || target.backend === "antigravity" || isClaudeAccountInstance(target)) {
        setLoadingModels(false);
        if (instanceId && isClaudeAccountInstance(target)) {
          onStatusChange("Claude 账号登录实例暂不支持用于会话命名，请改选 Codex 或 API 接入的 Claude 实例。", "warning");
        } else if (instanceId && target && target.backend !== "antigravity") {
          onStatusChange("所选命名实例暂不可用，请重新选择命名实例。", "warning");
        }
        return;
      }
      setLoadingModels(true);
      try {
        // 真实请求 /api/read/models 拉取所选实例完整模型目录，避免模型列表为空。
        const res = await adapters.shared.readInstanceModels({
          instanceId,
          backend: target.backend,
          includeAvailable: true,
          forceReload: force,
          background: loadedCountRef.current > 0 && !force,
        });
        if (!mountedRef.current || modelGenRef.current !== gen || draftRef.current.instanceId !== instanceId) return;
        setLoadedModels(res.data);
        setCatalogOwnerId(instanceId);
        if (!res.data.length) onStatusChange("所选命名实例未返回可用模型，请检查该实例的原生 CLI。", "warning");
      } catch (error) {
        if (!mountedRef.current || modelGenRef.current !== gen || isAbortError(error)) return;
        onStatusChange(toSettingsApiError(error, "读取命名模型目录失败。").message, "danger");
      } finally {
        if (mountedRef.current && modelGenRef.current === gen) setLoadingModels(false);
      }
    },
    [adapters.shared, draftRef, instancesRef, mountedRef, onStatusChange],
  );

  return { loadedModels, catalogOwnerId, loadingModels, modelGenRef, loadModelsForInstance };
}

function useConversationNamingController(runtimeBridge: SettingsRuntimeBridge, adapters: WorkspaceSettingsAdapters, active: boolean) {
  const initialSnap = runtimeBridge.sharedSettings.getSnapshot();
  const initialNaming = readNamingFromShared(initialSnap.settings);
  const initialSupported = runtimeBridge.platform.capabilities.conversationNamingMessages === true && initialSnap.ready;

  const [instances, setInstances] = useState<SettingsInstanceRecord[]>([]);
  const [baseSettings, setBaseSettings] = useState<Record<string, unknown>>(() => structuredClone(initialSnap.settings));
  const [baseNaming, setBaseNaming] = useState<ConversationNamingSettings>(() => ({ ...initialNaming }));
  const [draft, setDraft] = useState<ConversationNamingSettings>(() => ({ ...initialNaming }));
  const [maxCharsInput, setMaxCharsInput] = useState<string>(() => String(initialNaming.maxTitleChars));
  const [revision, setRevision] = useState<number>(initialSnap.revision);
  const [epoch, setEpoch] = useState<string>(initialSnap.epoch);
  const [defaultPrompt, setDefaultPrompt] = useState<string>("");
  // 按 v0.1.3 基线还原（UIP-0262）：拆分首次加载骨架态、首次阻断错误态与独立状态色调 statusTone（danger/warning/muted），
  // 避免首读挂起暴露半残表单，也不再依赖中文关键词子串推断 HTTP 500 等接口报错色调。
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadingPage, setLoadingPage] = useState(initialSupported);
  const [loadError, setLoadError] = useState("");
  const [reloading, setReloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusTone, setStatusTone] = useState<SettingsStatusTone>("muted");
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const [promptAnchor, setPromptAnchor] = useState<PromptEditAnchor | null>(null);

  const mountedRef = useRef(true);
  const instancesRef = useRef(instances);
  const draftRef = useRef(draft);
  const baseNamingRef = useRef(baseNaming);
  const savingRef = useRef(saving);
  const hasLoadedRef = useRef(hasLoaded);
  const loadingPageRef = useRef(loadingPage);
  const loadErrorRef = useRef(loadError);
  const defaultPromptRef = useRef(defaultPrompt);
  const pageLoadGenRef = useRef(0);

  instancesRef.current = instances;
  draftRef.current = draft;
  baseNamingRef.current = baseNaming;
  savingRef.current = saving;
  hasLoadedRef.current = hasLoaded;
  loadingPageRef.current = loadingPage;
  loadErrorRef.current = loadError;
  defaultPromptRef.current = defaultPrompt;

  const setStatus = useCallback((message: string, tone: SettingsStatusTone = "muted") => {
    setStatusMessage(message);
    setStatusTone(message ? tone : "muted");
  }, []);

  const catalog = useNamingModelCatalog({ adapters, mountedRef, instancesRef, draftRef, onStatusChange: setStatus });
  const { loadModelsForInstance, modelGenRef } = catalog;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pageLoadGenRef.current += 1;
      modelGenRef.current += 1;
    };
  }, [modelGenRef]);

  const restoreFromShared = useCallback(() => {
    const snap = runtimeBridge.sharedSettings.getSnapshot();
    const nextNaming = readNamingFromShared(snap.settings);
    setBaseSettings(structuredClone(snap.settings));
    setBaseNaming({ ...nextNaming });
    setDraft({ ...nextNaming });
    setMaxCharsInput(String(nextNaming.maxTitleChars));
    setRevision(snap.revision);
    setEpoch(snap.epoch);
    return nextNaming;
  }, [runtimeBridge.sharedSettings]);

  const loadPageData = useCallback(
    async (force = false) => {
      const gen = ++pageLoadGenRef.current;
      const supported = runtimeBridge.platform.capabilities.conversationNamingMessages === true && runtimeBridge.sharedSettings.getSnapshot().ready;
      if (!supported) {
        setLoadingPage(false);
        setReloading(false);
        setLoadError("");
        setStatus("当前服务尚未支持会话命名，请更新服务后设置。", "warning");
        return;
      }
      setStatus("", "muted");
      setLoadError("");
      if (!hasLoadedRef.current) {
        setLoadingPage(true);
      }
      if (force) {
        setReloading(true);
        await runtimeBridge.sharedSettings.refreshSharedSettings(true).catch(() => null);
        if (!mountedRef.current || pageLoadGenRef.current !== gen) return;
      }
      const currentNaming = force || JSON.stringify(draftRef.current) === JSON.stringify(baseNamingRef.current) ? restoreFromShared() : draftRef.current;

      try {
        const [defaultsRes, envRes] = await Promise.all([
          adapters.shared.readConversationNamingDefaults(undefined, { force, background: Boolean(defaultPromptRef.current) }),
          adapters.instance.readEnvironments(force),
        ]);
        if (!mountedRef.current || pageLoadGenRef.current !== gen) return;
        const nextDefaultPrompt = defaultsRes.defaults.systemPrompt || DEFAULT_CONVERSATION_NAMING_PROMPT;
        defaultPromptRef.current = nextDefaultPrompt;
        setDefaultPrompt(nextDefaultPrompt);
        const sorted = sortInstancesForSettings(envRes.instances);
        setInstances(sorted);
        hasLoadedRef.current = true;
        setHasLoaded(true);
        setLoadError("");
        setLoadingPage(false);
        await loadModelsForInstance(currentNaming.instanceId, { force, listOverride: sorted });
      } catch (error) {
        if (!mountedRef.current || pageLoadGenRef.current !== gen || isAbortError(error)) return;
        const apiErr = toSettingsApiError(error, "读取会话命名设置失败。");
        if (!hasLoadedRef.current) {
          setLoadError(apiErr.message);
        }
        setStatus(apiErr.message, "danger");
      } finally {
        if (mountedRef.current && pageLoadGenRef.current === gen) {
          setLoadingPage(false);
          setReloading(false);
        }
      }
    },
    [adapters.instance, adapters.shared, loadModelsForInstance, restoreFromShared, runtimeBridge, setStatus],
  );

  useEffect(() => {
    void loadPageData(false);
  }, [loadPageData]);

  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!mountedRef.current) return;
      const snap = runtimeBridge.sharedSettings.getSnapshot();
      const nowSupported = runtimeBridge.platform.capabilities.conversationNamingMessages === true && snap.ready;
      if (!hasLoadedRef.current) {
        if (nowSupported && !loadingPageRef.current && !loadErrorRef.current) {
          void loadPageData(false);
        }
        return;
      }
      const latestNaming = readNamingFromShared(snap.settings);
      const isDirtyNow = JSON.stringify(draftRef.current) !== JSON.stringify(baseNamingRef.current);
      if (!savingRef.current && JSON.stringify(baseNamingRef.current) !== JSON.stringify(latestNaming)) {
        if (isDirtyNow) {
          setStatus("其他客户端已修改会话命名设置，当前未保存内容已保留；保存时将核对冲突。", "warning");
        } else {
          const next = restoreFromShared();
          if (active) void loadModelsForInstance(next.instanceId);
        }
      }
      if (change.instance && active && !savingRef.current) {
        if (!change.instanceId || change.instanceId.startsWith("claude:")) {
          adapters.instance.invalidateInstanceSettings(change.instanceId || undefined);
          void adapters.instance
            .readEnvironments(false)
            .then(envRes => {
              if (!mountedRef.current) return;
              const sorted = sortInstancesForSettings(envRes.instances);
              setInstances(sorted);
              if (!change.instanceId || change.instanceId === draftRef.current.instanceId) {
                adapters.shared.clearCache(draftRef.current.instanceId);
                void loadModelsForInstance(draftRef.current.instanceId, { force: true, listOverride: sorted });
              }
            })
            .catch(() => {});
          return;
        }
        if (change.modelCatalogChanged !== false && change.instanceId === draftRef.current.instanceId) {
          adapters.shared.clearCache(draftRef.current.instanceId);
          void loadModelsForInstance(draftRef.current.instanceId, { force: true });
        }
      }
    });
  }, [active, adapters.instance, adapters.shared, loadModelsForInstance, loadPageData, restoreFromShared, runtimeBridge, setStatus]);

  const handleSaveForm = async () => {
    if (epoch !== runtimeBridge.sharedSettings.getSnapshot().epoch) {
      setStatus("服务已重新连接，请重新打开设置后核对。", "warning");
      return;
    }
    const targetInst = instances.find(item => item.id === draft.instanceId);
    if (draft.enabled) {
      if (isClaudeAccountInstance(targetInst)) {
        setStatus("Claude 账号登录实例暂不支持用于会话命名，请改选 Codex 或 API 接入的 Claude 实例。", "warning");
        return;
      }
      const instanceOk = Boolean(targetInst && targetInst.ready && !targetInst.error && targetInst.backend !== "antigravity");
      if (!instanceOk || !catalog.loadedModels.some(item => item.model === draft.model)) {
        setStatus("请选择可用的命名实例和命名模型后开启自动命名。", "warning");
        return;
      }
    }
    if (!validateConversationNamingDraft(draft).valid) {
      setStatus("请核对标题长度上限和会话命名提示词。", "warning");
      return;
    }
    const patch: Record<string, unknown> = {};
    if (draft.enabled !== baseNaming.enabled) patch.enabled = draft.enabled;
    if (draft.refreshEnabled !== baseNaming.refreshEnabled) patch.refreshEnabled = draft.refreshEnabled;
    if (draft.maxTitleChars !== baseNaming.maxTitleChars) patch.maxTitleChars = draft.maxTitleChars;
    if (draft.systemPrompt !== baseNaming.systemPrompt) patch.systemPrompt = draft.systemPrompt;
    if (draft.instanceId !== baseNaming.instanceId || draft.model !== baseNaming.model) {
      patch.instanceId = draft.instanceId;
      patch.model = draft.model;
    }
    if (!Object.keys(patch).length) return;

    setSaving(true);
    setStatus("", "muted");
    try {
      await runtimeBridge.sharedSettings.saveSharedSettings({ conversationNaming: patch }, { base: baseSettings, expectedRevision: revision });
      if (!mountedRef.current) return;
      restoreFromShared();
      setStatus("会话命名设置已保存，同一 Harness 的各客户端共用。", "muted");
    } catch (error) {
      if (mountedRef.current) {
        const apiErr = toSettingsApiError(error, "保存会话命名设置失败。");
        setStatus(`${apiErr.message} 修改内容已保留，请核对其他客户端的设置。`, apiErr.revisionConflict ? "warning" : "danger");
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return {
    instances,
    baseNaming,
    draft,
    setDraft,
    maxCharsInput,
    setMaxCharsInput,
    defaultPrompt,
    loadedModels: catalog.loadedModels,
    catalogOwnerId: catalog.catalogOwnerId,
    loadingModels: catalog.loadingModels,
    hasLoaded,
    loadingPage,
    loadError,
    reloading,
    saving,
    setSaving,
    statusMessage,
    statusTone,
    setStatus,
    reloadConfirmOpen,
    setReloadConfirmOpen,
    promptAnchor,
    setPromptAnchor,
    loadModelsForInstance,
    loadPageData,
    restoreFromShared,
    setBaseNaming,
    handleSaveForm,
  };
}

function useNamingPromptSaveAction(params: {
  runtimeBridge: SettingsRuntimeBridge;
  canWrite: boolean;
  ctrl: ReturnType<typeof useConversationNamingController>;
}) {
  const { runtimeBridge, canWrite, ctrl } = params;

  const getPromptBlock = () => {
    const anchor = ctrl.promptAnchor;
    if (!anchor) return "";
    const snap = runtimeBridge.sharedSettings.getSnapshot();
    if (anchor.epoch !== snap.epoch) return "服务或授权已变化，请重新打开设置。";
    if (readNamingFromShared(snap.settings).systemPrompt !== anchor.initialPrompt) {
      return "会话命名提示词已在其他客户端更新，请关闭后重新打开核对。";
    }
    return canWrite ? "" : "当前无法修改，请核对连接和写入权限。";
  };

  // 用户要求弹窗独立保存提示词：沿用打开时的版本，只提交 systemPrompt，不带上页面其他未保存的字段。
  const handleSavePromptOnly = async (nextValue: string | null) => {
    const anchor = ctrl.promptAnchor;
    if (!anchor) return;
    const blocked = getPromptBlock();
    if (blocked) throw new Error(blocked);
    const nextSystemPrompt = nextValue ?? anchor.defaultPrompt;
    const hadOtherDraft = JSON.stringify(ctrl.draft) !== JSON.stringify(ctrl.baseNaming);

    ctrl.setSaving(true);
    try {
      await runtimeBridge.sharedSettings.saveSharedSettings(
        { conversationNaming: { systemPrompt: nextSystemPrompt } },
        { base: anchor.baseSettings, expectedRevision: anchor.expectedRevision },
      );
      const latestSnap = runtimeBridge.sharedSettings.getSnapshot();
      if (anchor.epoch !== latestSnap.epoch || readNamingFromShared(latestSnap.settings).systemPrompt !== nextSystemPrompt) {
        throw new Error("会话命名提示词保存结果未确认，请重新读取核对。");
      }
      if (hadOtherDraft) {
        ctrl.setBaseNaming(prev => ({ ...prev, systemPrompt: nextSystemPrompt }));
        ctrl.setDraft(prev => ({ ...prev, systemPrompt: nextSystemPrompt }));
      } else {
        ctrl.restoreFromShared();
      }
      ctrl.setStatus("会话命名提示词已保存。", "muted");
    } finally {
      ctrl.setSaving(false);
    }
  };

  return { getPromptBlock, handleSavePromptOnly };
}

/**
 * 「设置 → 智能体 → 会话命名」独立子页（显式保存 + 重新读取）：
 * - 用户要求所有实例共用一组命名实例与模型；配置由服务保存，页面草稿按授权隔离；
 * - 用户要求可见名称与无障碍名称共用，提示词统一称为“会话命名提示词”；
 *   方案 A：命名更新由后台事件边界自动托管，移除消息数/字数双阈值，仅保留“自动更新命名”开关与精简说明；
 * - 用户要求自动命名应静默更新，后台自动命名出错或待核对时不再向用户弹出提醒，
 *   同时移除设置页中的“上次自动命名失败”提示条（仅重命名弹窗主动触发首次失败 manual: true 保留全局 Toast）；
 * - 真实拉取所选命名实例完整模型目录，禁用不支持的 Antigravity 实例；
 * - 提示词弹窗独立提交 systemPrompt 并独立校验冲突，不夹带页面其他未保存字段。
 */
export function ConversationNamingSection({ runtimeBridge, adapters, active = true }: ConversationNamingSectionProps) {
  const ctrl = useConversationNamingController(runtimeBridge, adapters, active);
  const sharedSnap = runtimeBridge.sharedSettings.getSnapshot();
  const connected = runtimeBridge.platform.isConnected();
  const supported = runtimeBridge.platform.capabilities.conversationNamingMessages === true && sharedSnap.ready;
  const canWrite = connected && supported && runtimeBridge.sharedSettings.sharedSettingsWritable() && !ctrl.saving;
  const dirty = JSON.stringify(ctrl.draft) !== JSON.stringify(ctrl.baseNaming);
  const catalogReady = ctrl.catalogOwnerId === ctrl.draft.instanceId && ctrl.loadedModels.length > 0 && !ctrl.loadingModels;
  const lengthInvalid =
    !Number.isInteger(ctrl.draft.maxTitleChars) ||
    ctrl.draft.maxTitleChars < CONVERSATION_NAMING_BOUNDS.maxTitleChars.min ||
    ctrl.draft.maxTitleChars > CONVERSATION_NAMING_BOUNDS.maxTitleChars.max;

  const instanceOptions = useMemo(() => buildNamingInstanceOptions(ctrl.instances, ctrl.draft.instanceId), [ctrl.instances, ctrl.draft.instanceId]);
  const modelOptions = useMemo(() => buildNamingModelOptions(ctrl.loadedModels, ctrl.draft.model), [ctrl.loadedModels, ctrl.draft.model]);
  const { getPromptBlock, handleSavePromptOnly } = useNamingPromptSaveAction({ runtimeBridge, canWrite, ctrl });

  const openPromptDialog = () => {
    if (!connected || !supported || !ctrl.defaultPrompt || ctrl.saving) return;
    const snap = runtimeBridge.sharedSettings.getSnapshot();
    ctrl.setPromptAnchor({
      baseSettings: structuredClone(snap.settings),
      expectedRevision: snap.revision,
      epoch: snap.epoch,
      initialPrompt: readNamingFromShared(snap.settings).systemPrompt,
      defaultPrompt: ctrl.defaultPrompt,
    });
  };

  const promptValueForDialog =
    ctrl.promptAnchor && ctrl.promptAnchor.initialPrompt && ctrl.promptAnchor.initialPrompt !== ctrl.promptAnchor.defaultPrompt
      ? ctrl.promptAnchor.initialPrompt
      : null;

  const showInitialSkeleton = !ctrl.hasLoaded && ctrl.loadingPage;
  const showInitialError = !ctrl.hasLoaded && !ctrl.loadingPage && Boolean(ctrl.loadError);

  return (
    <div className="flex flex-col" data-testid="settings-section-conversation-naming">
      {/* 按 v0.1.3 基线还原（UIP-0262）：首次读取未完成呈现等高骨架屏，首次接口报错呈现统一错误状态块（data-kind="error" / role="alert"），已加载态报错透传独立 danger/warning 语义色。 */}
      {showInitialError ? (
        <StateBlock
          kind="error"
          title="无法读取会话命名设置"
          description={ctrl.loadError}
          actions={
            <Button variant="secondary" size="sm" leadingIcon={<Icon name="refresh" size="1em" />} onClick={() => void ctrl.loadPageData(true)}>
              重新读取
            </Button>
          }
        />
      ) : (
        <>
          <RevalidatingContainer revalidating={ctrl.reloading && ctrl.hasLoaded}>
            {showInitialSkeleton ? (
              <ConversationNamingSkeleton />
            ) : (
              <div className="flex flex-col gap-[26px] max-[760px]:gap-6">
                <SettingsSection title="自动命名">
                  <SettingsCard>
                    <SettingRow
                      title="自动命名"
                      description="首个明确任务自动生成标题，首条过短时待首轮回复后补齐。"
                      control={
                        <Switch
                          id="conversation-naming-enabled"
                          aria-label="自动命名"
                          checked={ctrl.draft.enabled}
                          disabled={!canWrite}
                          onCheckedChange={checked => ctrl.setDraft(prev => ({ ...prev, enabled: Boolean(checked) }))}
                        />
                      }
                    />
                    {/* 用户要求设置行统一使用非交互 div 容器，点击左侧标题或说明不转发触发开关或聚焦输入框；
                     * 用户明确要求（A27 / UIP-0261，baseline-src style.css:4061,4076-4078,4189-4204）：设置页 Select 与手机端紧凑布局按旧版对齐，
                     * 命名实例（200px）与命名模型（240px）显式传 width={200}/width={240} 接入 --ui-narrow-unit，桌面严格保持 200px/240px，
                     * 手机端（<=760px）切为标题在上、下方 flex 不换行按 200:240 基准等比收缩占满容器宽度。 */}
                    <SettingRow
                      title="命名实例与模型"
                      description="所有会话共用，不改变原会话的模型。"
                      stackOnNarrow
                      control={
                        <div className="flex min-w-0 flex-nowrap items-center justify-end gap-2 max-[760px]:w-full">
                          <Select
                            id="conversation-naming-instance"
                            ariaLabel="命名实例"
                            options={instanceOptions}
                            value={ctrl.draft.instanceId}
                            width={200}
                            allowEmpty
                            className="shrink basis-[calc(200*var(--ui-narrow-unit,1px))]"
                            placeholder="请选择命名实例"
                            disabled={!canWrite}
                            onValueChange={nextId => {
                              ctrl.setDraft(prev => ({ ...prev, instanceId: nextId, model: "" }));
                              ctrl.setStatus("", "muted");
                              void ctrl.loadModelsForInstance(nextId);
                            }}
                          />
                          <Select
                            id="conversation-naming-model"
                            ariaLabel="命名模型"
                            options={modelOptions}
                            value={ctrl.draft.model}
                            width={240}
                            allowEmpty
                            className="shrink basis-[calc(240*var(--ui-narrow-unit,1px))]"
                            menuWidth="model"
                            searchMode="auto"
                            searchLabel="搜索命名模型"
                            searchPlaceholder="搜索命名模型"
                            placeholder={ctrl.loadingModels ? "正在读取模型…" : "请选择命名模型"}
                            disabled={!canWrite || !catalogReady}
                            onValueChange={nextModel => ctrl.setDraft(prev => ({ ...prev, model: nextModel }))}
                          />
                        </div>
                      }
                    />
                    {/* 用户要求设置页全部定宽表单 Input 桌面端统一为 120px，并按 360px～760px 视口连续线性收缩（120px→90px）。 */}
                    <SettingRow
                      title="标题长度上限"
                      reserveErrorSlot
                      error={canWrite && lengthInvalid ? "标题长度上限需为 10～120 的整数。" : null}
                      control={
                        <UnitInput
                          id="conversation-naming-max-title-chars"
                          aria-label="标题长度上限"
                          unit="字符"
                          width={120}
                          min={CONVERSATION_NAMING_BOUNDS.maxTitleChars.min}
                          max={CONVERSATION_NAMING_BOUNDS.maxTitleChars.max}
                          step={1}
                          invalid={canWrite && lengthInvalid}
                          disabled={!canWrite}
                          value={ctrl.maxCharsInput}
                          onChange={event => {
                            const raw = event.target.value;
                            ctrl.setMaxCharsInput(raw);
                            ctrl.setDraft(prev => ({ ...prev, maxTitleChars: parsePositiveInt(raw) }));
                          }}
                        />
                      }
                    />
                    <SettingRow
                      title="会话命名提示词"
                      control={
                        <Button
                          id="conversation-naming-prompt-btn"
                          variant="secondary"
                          size="md"
                          aria-label="设置会话命名提示词"
                          aria-haspopup="dialog"
                          disabled={!connected || !supported || !ctrl.defaultPrompt || ctrl.saving}
                          onClick={openPromptDialog}
                        >
                          设置
                        </Button>
                      }
                    />
                  </SettingsCard>
                </SettingsSection>

                <SettingsSection title="命名更新">
                  <SettingsCard>
                    <SettingRow
                      title="自动更新命名"
                      description="主任务切换后自动更新，手动命名保持原名。"
                      control={
                        <Switch
                          id="conversation-naming-refresh"
                          aria-label="自动更新命名"
                          checked={ctrl.draft.refreshEnabled}
                          disabled={!canWrite || !ctrl.draft.enabled}
                          onCheckedChange={checked => ctrl.setDraft(prev => ({ ...prev, refreshEnabled: Boolean(checked) }))}
                        />
                      }
                    />
                  </SettingsCard>
                </SettingsSection>
              </div>
            )}
          </RevalidatingContainer>

          {/* 用户要求全部设置页操作栏统一置于卡片外部底部、采用“左状态 + 右按钮”同行底栏（margin-top: 14px），「重新读取」统一使用 secondary 描边按钮；移除设置页“上次自动命名失败”提示条。 */}
          {/* 按 6072e9be6 恢复（LP-0686）：补齐底栏重新读取与保存按钮空闲/忙碌态无障碍名称。 */}
          <SettingsPageFooter
            className="mt-3.5"
            status={showInitialSkeleton ? "" : ctrl.statusMessage}
            statusTone={showInitialSkeleton ? "muted" : ctrl.statusTone}
            reloadAriaLabel="重新读取会话命名设置"
            reloadBusyAriaLabel="正在重新读取"
            saveAriaLabel="保存会话命名设置"
            saveBusyAriaLabel="正在保存会话命名设置"
            onReload={() => {
              if (dirty) ctrl.setReloadConfirmOpen(true);
              else void ctrl.loadPageData(true);
            }}
            reloading={ctrl.reloading && ctrl.hasLoaded}
            reloadDisabled={ctrl.saving || ctrl.reloading || ctrl.loadingModels || showInitialSkeleton}
            onSave={() => void ctrl.handleSaveForm()}
            saving={ctrl.saving}
            saveDisabled={!canWrite || showInitialSkeleton || lengthInvalid || (ctrl.draft.enabled && !catalogReady) || !dirty}
          />
        </>
      )}

      <SettingsPromptDialog
        open={Boolean(ctrl.promptAnchor)}
        onOpenChange={open => {
          if (!open) ctrl.setPromptAnchor(null);
        }}
        title="会话命名提示词"
        value={promptValueForDialog}
        defaultValue={ctrl.promptAnchor?.defaultPrompt}
        maxLength={CONVERSATION_NAMING_BOUNDS.maxSystemPromptChars}
        getBlock={getPromptBlock}
        onSave={handleSavePromptOnly}
      />
      <ConfirmDialog
        open={ctrl.reloadConfirmOpen}
        onOpenChange={ctrl.setReloadConfirmOpen}
        title="重新读取会话命名设置"
        description="当前未保存的修改将被服务端设置替换。"
        tone="warning"
        confirmLabel="重新读取"
        cancelLabel="取消"
        onConfirm={() => {
          ctrl.setReloadConfirmOpen(false);
          void ctrl.loadPageData(true);
        }}
      />
    </div>
  );
}
