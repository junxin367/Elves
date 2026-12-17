import { Button, ConfirmDialog, Select, type SelectOption, Switch, UnitInput } from "@elves/ui";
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
import { SettingRow, SettingsCard, SettingsPageFooter, SettingsSection } from "../shared/SettingRow";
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
      icon: <InstanceBrandIcon backend={inst.backend} size={14} />,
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
      icon: <InstanceBrandIcon backend={known?.backend || selectedId.split(":")[0] || "codex"} size={14} />,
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

/** 封装会话命名所选实例的真实模型目录加载（POST /api/read/models）与代次竞态保护。 */
function useNamingModelCatalog(params: {
  adapters: WorkspaceSettingsAdapters;
  mountedRef: React.RefObject<boolean>;
  instancesRef: React.RefObject<SettingsInstanceRecord[]>;
  draftRef: React.RefObject<ConversationNamingSettings>;
  onStatusMessage: (msg: string) => void;
}) {
  const { adapters, mountedRef, instancesRef, draftRef, onStatusMessage } = params;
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
          onStatusMessage("Claude 账号登录实例暂不支持用于会话命名，请改选 Codex 或 API 接入的 Claude 实例。");
        } else if (instanceId && target && target.backend !== "antigravity") {
          onStatusMessage("所选命名实例暂不可用，请重新选择命名实例。");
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
        if (!res.data.length) onStatusMessage("所选命名实例未返回可用模型，请检查该实例的原生 CLI。");
      } catch (error) {
        if (!mountedRef.current || modelGenRef.current !== gen || isAbortError(error)) return;
        onStatusMessage(toSettingsApiError(error, "读取命名模型目录失败。").message);
      } finally {
        if (mountedRef.current && modelGenRef.current === gen) setLoadingModels(false);
      }
    },
    [adapters.shared, draftRef, instancesRef, mountedRef, onStatusMessage],
  );

  return { loadedModels, catalogOwnerId, loadingModels, modelGenRef, loadModelsForInstance };
}

function useConversationNamingController(runtimeBridge: SettingsRuntimeBridge, adapters: WorkspaceSettingsAdapters, active: boolean) {
  const initialSnap = runtimeBridge.sharedSettings.getSnapshot();
  const initialNaming = readNamingFromShared(initialSnap.settings);

  const [instances, setInstances] = useState<SettingsInstanceRecord[]>([]);
  const [baseSettings, setBaseSettings] = useState<Record<string, unknown>>(() => structuredClone(initialSnap.settings));
  const [baseNaming, setBaseNaming] = useState<ConversationNamingSettings>(() => ({ ...initialNaming }));
  const [draft, setDraft] = useState<ConversationNamingSettings>(() => ({ ...initialNaming }));
  const [maxCharsInput, setMaxCharsInput] = useState<string>(() => String(initialNaming.maxTitleChars));
  const [revision, setRevision] = useState<number>(initialSnap.revision);
  const [epoch, setEpoch] = useState<string>(initialSnap.epoch);
  const [defaultPrompt, setDefaultPrompt] = useState<string>("");
  const [reloading, setReloading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const [promptAnchor, setPromptAnchor] = useState<PromptEditAnchor | null>(null);

  const mountedRef = useRef(true);
  const instancesRef = useRef(instances);
  const draftRef = useRef(draft);
  const baseNamingRef = useRef(baseNaming);
  const savingRef = useRef(saving);

  instancesRef.current = instances;
  draftRef.current = draft;
  baseNamingRef.current = baseNaming;
  savingRef.current = saving;

  const catalog = useNamingModelCatalog({ adapters, mountedRef, instancesRef, draftRef, onStatusMessage: setStatusMessage });
  const { loadModelsForInstance, modelGenRef } = catalog;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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
      const supported = runtimeBridge.platform.capabilities.conversationNamingMessages === true && runtimeBridge.sharedSettings.getSnapshot().ready;
      if (!supported) {
        setStatusMessage("当前服务尚未支持会话命名，请更新服务后设置。");
        return;
      }
      setStatusMessage("");
      if (force) {
        setReloading(true);
        await runtimeBridge.sharedSettings.refreshSharedSettings(true).catch(() => null);
      }
      const currentNaming = force || JSON.stringify(draftRef.current) === JSON.stringify(baseNamingRef.current) ? restoreFromShared() : draftRef.current;

      try {
        const [defaultsRes, envRes] = await Promise.all([
          adapters.shared.readConversationNamingDefaults(undefined, { force, background: Boolean(defaultPrompt) }),
          adapters.instance.readEnvironments(force),
        ]);
        if (!mountedRef.current) return;
        setDefaultPrompt(defaultsRes.defaults.systemPrompt || DEFAULT_CONVERSATION_NAMING_PROMPT);
        const sorted = sortInstancesForSettings(envRes.instances);
        setInstances(sorted);
        await loadModelsForInstance(currentNaming.instanceId, { force, listOverride: sorted });
      } catch (error) {
        if (!mountedRef.current || isAbortError(error)) return;
        setStatusMessage(toSettingsApiError(error, "读取会话命名设置失败。").message);
      } finally {
        if (mountedRef.current) setReloading(false);
      }
    },
    [adapters.instance, adapters.shared, defaultPrompt, loadModelsForInstance, restoreFromShared, runtimeBridge],
  );

  useEffect(() => {
    void loadPageData(false);
  }, [loadPageData]);

  useEffect(() => {
    return runtimeBridge.sharedSettings.subscribe(change => {
      if (!mountedRef.current) return;
      const latestNaming = readNamingFromShared(runtimeBridge.sharedSettings.getSnapshot().settings);
      const isDirtyNow = JSON.stringify(draftRef.current) !== JSON.stringify(baseNamingRef.current);
      if (!savingRef.current && JSON.stringify(baseNamingRef.current) !== JSON.stringify(latestNaming)) {
        if (isDirtyNow) {
          setStatusMessage("其他客户端已修改会话命名设置，当前未保存内容已保留；保存时将核对冲突。");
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
  }, [active, adapters.instance, adapters.shared, loadModelsForInstance, restoreFromShared, runtimeBridge.sharedSettings]);

  const handleSaveForm = async () => {
    if (epoch !== runtimeBridge.sharedSettings.getSnapshot().epoch) {
      setStatusMessage("服务已重新连接，请重新打开设置后核对。");
      return;
    }
    const targetInst = instances.find(item => item.id === draft.instanceId);
    if (draft.enabled) {
      if (isClaudeAccountInstance(targetInst)) {
        setStatusMessage("Claude 账号登录实例暂不支持用于会话命名，请改选 Codex 或 API 接入的 Claude 实例。");
        return;
      }
      const instanceOk = Boolean(targetInst && targetInst.ready && !targetInst.error && targetInst.backend !== "antigravity");
      if (!instanceOk || !catalog.loadedModels.some(item => item.model === draft.model)) {
        setStatusMessage("请选择可用的命名实例和命名模型后开启自动命名。");
        return;
      }
    }
    if (!validateConversationNamingDraft(draft).valid) {
      setStatusMessage("请核对标题长度上限和会话命名提示词。");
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
    setStatusMessage("");
    try {
      await runtimeBridge.sharedSettings.saveSharedSettings({ conversationNaming: patch }, { base: baseSettings, expectedRevision: revision });
      if (!mountedRef.current) return;
      restoreFromShared();
      setStatusMessage("会话命名设置已保存，同一 Harness 的各客户端共用。");
    } catch (error) {
      if (mountedRef.current) setStatusMessage(`${toSettingsApiError(error, "保存会话命名设置失败。").message} 修改内容已保留，请核对其他客户端的设置。`);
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
    reloading,
    saving,
    setSaving,
    statusMessage,
    setStatusMessage,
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
      ctrl.setStatusMessage("会话命名提示词已保存。");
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

  return (
    <div className="flex flex-col" data-testid="settings-section-conversation-naming">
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
            {/* 用户要求设置行统一使用非交互 div 容器，点击左侧标题或说明不转发触发开关或聚焦输入框；实例与模型是关联选择：同一行从左到右先实例（200px）、后模型（240px），手机端（<=760px）切为标题在上、双选择器等分并排一行，对齐 features.css:1500,1517-1519,1627-1632。 */}
            <SettingRow
              title="命名实例与模型"
              description="所有会话共用，不改变原会话的模型。"
              stackOnNarrow
              control={
                <div className="flex flex-nowrap items-center justify-end gap-2 max-[760px]:grid max-[760px]:w-full max-[760px]:grid-cols-2 max-[760px]:gap-2">
                  <Select
                    id="conversation-naming-instance"
                    ariaLabel="命名实例"
                    options={instanceOptions}
                    value={ctrl.draft.instanceId}
                    allowEmpty
                    className="w-[calc(200*var(--ui-narrow-unit,1px))] max-[760px]:w-full"
                    placeholder="请选择命名实例"
                    disabled={!canWrite}
                    onValueChange={nextId => {
                      ctrl.setDraft(prev => ({ ...prev, instanceId: nextId, model: "" }));
                      ctrl.setStatusMessage("");
                      void ctrl.loadModelsForInstance(nextId);
                    }}
                  />
                  <Select
                    id="conversation-naming-model"
                    ariaLabel="命名模型"
                    options={modelOptions}
                    value={ctrl.draft.model}
                    allowEmpty
                    className="w-[calc(240*var(--ui-narrow-unit,1px))] max-[760px]:w-full"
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

      {/* 用户要求全部设置页操作栏统一置于卡片外部底部、采用“左状态 + 右按钮”同行底栏（margin-top: 14px），「重新读取」统一使用 secondary 描边按钮；移除设置页“上次自动命名失败”提示条。 */}
      <SettingsPageFooter
        className="mt-3.5"
        status={ctrl.statusMessage}
        statusTone={ctrl.statusMessage.includes("失败") || ctrl.statusMessage.includes("不可用") || ctrl.statusMessage.includes("冲突") ? "warning" : "muted"}
        onReload={() => {
          if (dirty) ctrl.setReloadConfirmOpen(true);
          else void ctrl.loadPageData(true);
        }}
        reloading={ctrl.reloading}
        reloadDisabled={ctrl.saving || ctrl.reloading || ctrl.loadingModels}
        onSave={() => void ctrl.handleSaveForm()}
        saving={ctrl.saving}
        saveDisabled={!canWrite || lengthInvalid || (ctrl.draft.enabled && !catalogReady) || !dirty}
      />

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
