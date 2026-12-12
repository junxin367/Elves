// 提示词优化设置：按所选 Codex / Claude 实例独立配置模型、思考深度、风格与系统提示词；
// 配置统一由服务端 shared_settings（promptOptimization 字段）持久化并在多端实时同步，
// 运行期优化与撤销/恢复统一由 session-send-controller.js 承担。

import { isAndroidContainer } from "../../platform.js";
import { buildReasoningEffortOptions, canonicalizeReasoningEffortValue, formatReasoningEffortLabel } from "../../display-labels.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { confirmAction, createModalDialog } from "../../ui/dialog.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createTextarea } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { configureModelMenuWidth } from "../../ui/menu-parts.js";
import { closePopup } from "../../ui/popup.js";
import { selectControl, setSelectOptions, setSelectValue } from "../../ui/select.js";
import { createStateBlock } from "../../ui/state-block.js";
import { createSwitch, setSwitchState } from "../../ui/switch.js";
import { closeComposerMenus, refreshSharedSettings, saveSharedSettings } from "../../core/actions.js";
import { getAllRegisteredConversationPanes } from "../../core/pane-registry.js";
import { session } from "../../core/state.js";
import { api } from "../api.js";
import { privateInputScope } from "../session/capabilities.js";
import { availableSessionInstances, installedSessionInstances } from "../session/instances.js";
import { readCachedInstanceModels } from "../session/thread-cache.js";
import { sharedSettingsState, subscribeSharedSettings } from "../settings/shared-state.js";

import { setPromptOptimizationSettingsDialog } from "./prompt-optimization-state.js";

export let promptOptimizationSettingsDialog = null;

// 用户要求提示词优化仅开放支持独立替换系统提示词的 Codex 与 Claude 实例（不开放 Antigravity），默认选中 codex:local。
const DEFAULT_OPTIMIZATION_INSTANCE_ID = "codex:local";
const SUPPORTED_OPTIMIZATION_BACKENDS = new Set(["codex", "claude"]);
const READ_ONLY_STATUS = "当前设备为只读模式，无法保存修改。";
const STYLE_DEFINITIONS = [
  { value: "concise", label: "简洁" },
  { value: "structured", label: "结构化" },
  { value: "coding", label: "编程" },
];

function supportedInstancesFrom(list) {
  const installed = installedSessionInstances(list);
  return installed.filter(item => SUPPORTED_OPTIMIZATION_BACKENDS.has(item.backend));
}

function modelRowId(row) {
  return String(row?.model || row?.id || row?.requestModel || "").trim();
}

function modelRowLabel(row, id) {
  const display = String(row?.displayName || row?.label || "").trim();
  return display && display !== id ? `${display} · ${id}` : id;
}

const CLAUDE_OPTIMIZATION_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CODEX_FALLBACK_OPTIMIZATION_EFFORTS = ["low", "medium", "high", "xhigh"];

function modelRowEffortOptions(row, backend, { allowUltra = true, preserveEffort = "" } = {}) {
  const raw = Array.isArray(row?.supportedReasoningEfforts) ? row.supportedReasoningEfforts : [];
  const fallback = backend === "claude" ? CLAUDE_OPTIMIZATION_EFFORTS : CODEX_FALLBACK_OPTIMIZATION_EFFORTS;
  // 用户要求 Codex 优化沿用模型目录返回的思考深度并遵循实例 Ultra 开关防御；Claude 仍受 Claude 支持集合约束。
  const fromCatalog = buildReasoningEffortOptions(raw, { allowUltra }).filter(
    option => backend !== "claude" || CLAUDE_OPTIMIZATION_EFFORTS.includes(option.value),
  );
  const options = fromCatalog.length ? fromCatalog : buildReasoningEffortOptions(fallback, { allowUltra });
  // 当用户手填目录外模型或目录读取失败/未命中时，保留已保存的非空思考深度而不静默改写为 medium。
  const preserved = canonicalizeReasoningEffortValue(preserveEffort);
  const preservedAllowed =
    Boolean(preserved) &&
    (!row || !fromCatalog.length) &&
    (allowUltra !== false || preserved !== "ultra") &&
    (backend !== "claude" || CLAUDE_OPTIMIZATION_EFFORTS.includes(preserved));
  if (preservedAllowed && !options.some(option => option.value === preserved)) {
    return buildReasoningEffortOptions([...options.map(option => option.value), preserved], { allowUltra });
  }
  return options;
}

function mergePromptOptimizationSettings(defaults, stored) {
  const src = stored && typeof stored === "object" ? stored : {};
  const defPrompts = defaults?.prompts || {};
  const srcPrompts = src.prompts && typeof src.prompts === "object" ? src.prompts : {};
  return {
    instanceId: src.instanceId || defaults?.instanceId || DEFAULT_OPTIMIZATION_INSTANCE_ID,
    model: typeof src.model === "string" ? src.model : defaults?.model || "",
    reasoningEffort:
      typeof src.reasoningEffort === "string" && src.reasoningEffort ? src.reasoningEffort : defaults?.reasoningEffort || "medium",
    style: typeof src.style === "string" && src.style ? src.style : defaults?.style || "concise",
    includeRecentContext:
      typeof src.includeRecentContext === "boolean" ? src.includeRecentContext : Boolean(defaults?.includeRecentContext),
    prompts: {
      concise: srcPrompts.concise || defPrompts.concise || "",
      structured: srcPrompts.structured || defPrompts.structured || "",
      coding: srcPrompts.coding || defPrompts.coding || "",
    },
  };
}

function diffPromptOptimizationPatch(nextSettings, baseOpt) {
  const patch = {};
  for (const key of ["instanceId", "model", "reasoningEffort", "style", "includeRecentContext"]) {
    if (nextSettings[key] !== baseOpt?.[key]) patch[key] = nextSettings[key];
  }
  const promptsPatch = {};
  for (const style of ["concise", "structured", "coding"]) {
    if (nextSettings.prompts[style] !== baseOpt?.prompts?.[style]) {
      promptsPatch[style] = nextSettings.prompts[style];
    }
  }
  if (Object.keys(promptsPatch).length) patch.prompts = promptsPatch;
  return patch;
}

export async function openPromptOptimizationSettings({ initialStatus = "" } = {}) {
  // 用户要求仅 PC 网页和 Windows 客户端打开设置弹窗，手机/Android 保持原行为。
  if (isAndroidContainer() || matchMedia("(max-width: 760px)").matches || !session) return;
  if (session.readOnly) {
    notice("当前设备为只读模式");
    return;
  }
  if (session.capabilities?.promptOptimizationSettings !== true) {
    notice("当前服务尚不支持提示词优化设置，请更新服务后再试", true);
    return;
  }
  if (promptOptimizationSettingsDialog?.isConnected) {
    promptOptimizationSettingsDialog.focus();
    return;
  }
  closePopup();
  closeComposerMenus();
  const scope = privateInputScope(session);
  let saving = false,
    reloading = false,
    loadingModels = false,
    modelEpoch = 0,
    loadEpoch = 0;
  let userEdited = false,
    needsReload = false;
  let defaults = null,
    base = null,
    draft = null,
    revision = -1,
    epoch = "",
    activeStyle = "";
  let textarea = null,
    promptTitle = null,
    resetBtn = null;
  let instances = [],
    modelRows = [],
    modelUltraEnabled = true;
  let instanceControl = null,
    modelControl = null,
    effortControl = null,
    styleControl = null,
    contextControl = null;
  let unsubscribeShared = null;

  const modal = createModalDialog({
    id: "prompt-optimization-settings",
    title: "提示词优化",
    ariaLabel: "提示词优化设置",
    className: "prompt-optimization-settings",
    headClassName: "prompt-optimization-settings-header",
    bodyClassName: "prompt-optimization-settings-body",
    footClassName: "prompt-optimization-settings-footer",
    closeLabel: "关闭提示词优化设置",
    // 遵循 DESIGN.md 第 87 条：表单类弹窗禁止点击遮罩直接关闭，避免误触丢失提示词编辑草稿。
    closeOnBackdrop: false,
    closeMenusOnOpen: false,
    canClose: () => !saving,
    onClose: () => {
      loadEpoch++;
      modelEpoch++;
      unsubscribeShared?.();
      unsubscribeShared = null;
      if (promptOptimizationSettingsDialog === modal.dialog) {
        promptOptimizationSettingsDialog = null;
        setPromptOptimizationSettingsDialog(null);
      }
    },
  });
  const { dialog, closeButton: close, body, foot: footer } = modal;

  // 遵循 DESIGN.md 第 26/28/31.1/49 条与用户确认效果稿：
  // 1) 首读即展示与最终表单 1:1 等高的纯骨架（2×2 四个 240px Select 骨架 + 跨整行上下文开关骨架 + 提示词区骨架）；
  // 2) 状态提示归入底栏左侧顶对齐、保存按钮锁宽 Loading，不重复写“正在读取/正在保存…”。
  const skelLine = (width, kind = "sm") => {
    const node = element("span", `ui-skel-line ui-skel-line--${kind}`);
    if (node.style) node.style.width = width;
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const skelBox = (width, height, extra = "") => {
    const node = element("span", `ui-skel${extra ? ` ${extra}` : ""}`);
    if (node.style) {
      if (width) node.style.width = width;
      if (height) node.style.height = height;
    }
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const skeleton = element("div", "prompt-optimization-settings-skeleton");
  skeleton.setAttribute("aria-hidden", "true");
  const skelGrid = element("div", "prompt-optimization-settings-grid");
  for (const w of ["52px", "34px", "52px", "52px"]) {
    const cell = element("div", "prompt-optimization-settings-field");
    // 与 style.css 中提示词优化弹窗 4 个 Select 的 240px（--settings-model-width）特殊宽度共用规则，不写行内 100%。
    cell.append(skelLine(w), skelBox("", "", "ui-skel--ctrl"));
    skelGrid.append(cell);
  }
  const skelContextRow = element("div", "prompt-optimization-context-row");
  skelContextRow.append(skelLine("156px"), skelBox("34px", "20px", "ui-skel--switch"));
  skelGrid.append(skelContextRow);
  const skelPrompt = element("div", "prompt-optimization-settings-prompt");
  const skelPromptHead = element("div", "prompt-optimization-prompt-heading");
  // 右侧与真实 size="sm"（32px）的「恢复默认」按钮等高，防止骨架替换为正文时下方文本域跳动。
  skelPromptHead.append(skelLine("96px"), skelBox("64px", "32px"));
  const skelArea = element("div", "prompt-optimization-settings-skeleton-textarea");
  for (const w of ["88%", "76%", "62%", "70%"]) skelArea.append(skelBox(w, "12px"));
  skelPrompt.append(skelPromptHead, skelArea);
  skeleton.append(skelGrid, skelPrompt);
  body.append(skeleton);

  const status = element("p", "prompt-optimization-settings-status muted");
  status.setAttribute("role", "status");
  // 发生多端 409 冲突或服务重连 epoch 变化时按需显示「重新读取」，打破冲突死锁而不破坏常态 2 按钮布局。
  const reloadBtn = createButton({
    label: "重新读取",
    accessibleLabel: "重新读取提示词优化设置",
    variant: "secondary",
    supportLoading: true,
    onClick: () => void reloadFromServer(),
  });
  reloadBtn.hidden = true;
  const cancel = createButton({
    label: "取消",
    accessibleLabel: "取消修改",
    variant: "secondary",
    onClick: () => modal.requestClose("cancel"),
  });
  const save = createButton({
    label: "保存",
    accessibleLabel: "保存提示词优化设置",
    variant: "primary",
    supportLoading: true,
    disabled: true,
    onClick: () => void persist(),
  });
  const footerActions = element("div", "prompt-optimization-settings-actions");
  footerActions.append(reloadBtn, cancel, save);
  footer.append(status, footerActions);

  // 将「弹窗与当前授权仍存活（alive）」与「当前可写（writable）」分离：
  // 避免运行期桌面端开启只读模式时误判弹窗已销毁，导致加载态/保存 Loading 永久卡死。
  const alive = () => dialog.isConnected && promptOptimizationSettingsDialog === dialog && session && privateInputScope(session) === scope;
  const writable = () => alive() && !session.readOnly;
  const closeIfDead = () => {
    if (!alive() && dialog.isConnected) dialog.close();
  };
  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle("error-text", Boolean(isError && text));
  };
  const selectedInstance = () => instances.find(item => item.id === instanceControl?.value) || null;
  const selectedInstanceReady = () => {
    const inst = selectedInstance();
    return Boolean(inst && inst.ready && !inst.error);
  };
  const updatePromptHeading = () => {
    if (!promptTitle || !textarea || !activeStyle) return;
    const styleLabel = STYLE_DEFINITIONS.find(style => style.value === activeStyle)?.label || activeStyle;
    const title = `${styleLabel}系统提示词`;
    promptTitle.textContent = title;
    textarea.setAttribute("aria-label", title);
  };
  const clearFormRefs = () => {
    unsubscribeShared?.();
    unsubscribeShared = null;
    defaults = null;
    base = null;
    draft = null;
    revision = -1;
    epoch = "";
    activeStyle = "";
    instanceControl = null;
    modelControl = null;
    effortControl = null;
    styleControl = null;
    contextControl = null;
    textarea = null;
    promptTitle = null;
    resetBtn = null;
    modelRows = [];
  };
  const syncInteractiveState = () => {
    const readOnly = Boolean(session?.readOnly);
    const busy = saving || reloading;
    const ready = selectedInstanceReady();
    if (instanceControl) instanceControl.disabled = busy || readOnly;
    if (modelControl) {
      modelControl.disabled = busy || readOnly || loadingModels || !ready;
      const wasLoading = Boolean(modelControl.classList?.contains?.("is-loading"));
      modelControl.classList?.toggle("is-loading", loadingModels);
      if (wasLoading !== loadingModels) setSelectValue(modelControl, modelControl.value);
    }
    if (effortControl) effortControl.disabled = busy || readOnly || loadingModels || !ready;
    if (styleControl) styleControl.disabled = busy || readOnly;
    if (contextControl) contextControl.disabled = busy || readOnly;
    if (textarea) textarea.disabled = busy || readOnly;
    if (resetBtn) resetBtn.disabled = busy || readOnly || !draft;
    reloadBtn.hidden = !needsReload && !reloading;
    setButtonLoading(reloadBtn, reloading, { busyLabel: "正在读取", disabled: saving || reloading });
    if (!saving) {
      setButtonLoading(save, false, { disabled: !draft || busy || loadingModels || !ready || readOnly });
    }
    if (readOnly) {
      if (!status.textContent) setStatus(READ_ONLY_STATUS, true);
    } else if (status.textContent === READ_ONLY_STATUS) {
      setStatus("");
    }
  };

  promptOptimizationSettingsDialog = dialog;
  setPromptOptimizationSettingsDialog(dialog);
  modal.open();

  function syncEffort(preferred) {
    if (!effortControl || !modelControl) return;
    const inst = selectedInstance();
    const backend = inst?.backend || (instanceControl?.value?.startsWith("claude:") ? "claude" : "codex");
    const row = modelRows.find(item => modelRowId(item) === modelControl.value);
    const normalizedPreferred = canonicalizeReasoningEffortValue(preferred);
    const options = modelRowEffortOptions(row, backend, {
      allowUltra: modelUltraEnabled,
      preserveEffort: normalizedPreferred,
    });
    const values = options.map(option => option.value);
    const next = values.includes(normalizedPreferred) ? normalizedPreferred : values.includes("medium") ? "medium" : values[0] || "medium";
    setSelectOptions(effortControl, options, next);
  }

  function applyInstanceSelection(instanceId) {
    if (!instanceControl) return;
    const currentOptions = Array.isArray(instanceControl.selectOptions) ? [...instanceControl.selectOptions] : [];
    if (instanceId && !currentOptions.some(option => option.value === instanceId)) {
      currentOptions.unshift({
        value: instanceId,
        label: `${instanceId}（暂不可用）`,
        icon: instanceId.startsWith("claude:") ? "claude" : "codex",
        disabled: true,
      });
      setSelectOptions(instanceControl, currentOptions, instanceId);
      return;
    }
    setSelectValue(instanceControl, instanceId);
  }

  function applyModelSelection(modelId) {
    if (!modelControl) return;
    const currentOptions = Array.isArray(modelControl.selectOptions) ? [...modelControl.selectOptions] : [];
    if (modelId && !currentOptions.some(option => option.value === modelId)) {
      const hidden = modelRows.find(row => modelRowId(row) === modelId);
      currentOptions.unshift({
        value: modelId,
        label: hidden?.hiddenByInstance === true ? `${modelRowLabel(hidden, modelId)}（已隐藏，保留当前配置）` : modelId,
      });
      setSelectOptions(modelControl, currentOptions, modelId);
      return;
    }
    if (modelId) setSelectValue(modelControl, modelId);
  }

  // 用户要求（OPT-001）：已有模型目录优先展示，更新在后台静默完成，不打断选择。
  // 与会话输入区共用同一份按实例保存的目录缓存：有缓存时模型与思考深度立即可选、保存按钮不因读取而禁用，
  // 随后仍向服务端核对，回包只替换选项并保留用户此刻选择的模型与思考深度；所选模型已不在目录里才按原规则回退。
  // 没有缓存（该实例从未读过目录）时保持原先的“正在读取模型…”并禁用；已有缓存时刷新失败不清空、不弹错误。
  function applyModelCatalog(rows, { ultraEnabled, defaultModel, preferredModel, preferredEffort, statusHint, preferCurrent }) {
    modelUltraEnabled = ultraEnabled;
    rows = Array.isArray(rows) ? rows.filter(row => modelRowId(row)) : [];
    modelRows = rows;
    const options = rows
      .filter(row => row.hiddenByInstance !== true)
      .map(row => {
        const id = modelRowId(row);
        return { value: id, label: modelRowLabel(row, id) };
      });
    const defaultId = typeof defaultModel === "string" && defaultModel.trim() ? defaultModel.trim() : "";
    const current = preferCurrent ? modelControl.value : "";
    const selected =
      (current && options.some(option => option.value === current) ? current : "") ||
      preferredModel ||
      (defaultId && options.some(o => o.value === defaultId) ? defaultId : "") ||
      options[0]?.value ||
      "";
    if (selected && !options.some(option => option.value === selected)) {
      const hidden = rows.find(row => modelRowId(row) === selected);
      options.unshift({
        value: selected,
        label: hidden?.hiddenByInstance === true ? `${modelRowLabel(hidden, selected)}（已隐藏，保留当前配置）` : selected,
      });
    }
    if (!options.length) options.push({ value: "", label: "选择模型或输入名称" });
    setSelectOptions(modelControl, options, selected);
    syncEffort(preferCurrent ? effortControl.value : preferredEffort);
    if (statusHint) setStatus(statusHint, false);
    else if (!rows.length) setStatus("所选实例未返回可用模型，可手动输入模型名称或检查该实例 CLI。", false);
    else setStatus("");
  }

  async function loadModelsForInstance(instanceId, { preferredModel = "", preferredEffort = "medium", statusHint = "" } = {}) {
    const epochNow = ++modelEpoch;
    modelRows = [];
    modelUltraEnabled = true;
    const inst = instances.find(item => item.id === instanceId);
    if (!inst || !inst.ready || inst.error) {
      loadingModels = false;
      setSelectOptions(modelControl, [{ value: "", label: "暂无可用模型", disabled: true }], "");
      setSelectOptions(effortControl, [{ value: "medium", label: formatReasoningEffortLabel("medium") }], "medium");
      setStatus("所选实例暂不可用，请重新选择 Codex 或 Claude 实例。", true);
      syncInteractiveState();
      return;
    }
    loadingModels = true;
    setSelectOptions(modelControl, [{ value: "", label: "正在读取模型…" }], "");
    if (!statusHint) setStatus("");
    syncInteractiveState();
    // 网络请求先发出，读本机缓存最多再等 50ms，两者并行；提前返回时也不能留下未处理的拒绝。
    const request = api("/api/read/models", {
      backend: inst.backend,
      instanceId: inst.id,
      includeAvailable: true,
    });
    request.catch(() => {});
    let fromCache = false;
    try {
      const cached = await readCachedInstanceModels(instanceId);
      if (!alive()) {
        closeIfDead();
        return;
      }
      if (epochNow !== modelEpoch || instanceControl?.value !== instanceId) return;
      if (cached) {
        fromCache = true;
        loadingModels = false;
        applyModelCatalog(cached.models, {
          ultraEnabled: true,
          defaultModel: cached.defaults?.model,
          preferredModel,
          preferredEffort,
          statusHint,
          preferCurrent: false,
        });
        syncInteractiveState();
      }
      const result = await request;
      if (!alive()) {
        closeIfDead();
        return;
      }
      if (epochNow !== modelEpoch || instanceControl?.value !== instanceId) return;
      loadingModels = false;
      applyModelCatalog(result?.data, {
        ultraEnabled: result?.ultraReasoningEnabled !== false,
        defaultModel: result?.defaultModel,
        preferredModel,
        preferredEffort,
        statusHint,
        preferCurrent: fromCache,
      });
    } catch (error) {
      if (!alive()) {
        closeIfDead();
        return;
      }
      if (epochNow !== modelEpoch || instanceControl?.value !== instanceId) return;
      loadingModels = false;
      // 已经在用缓存目录时，后台刷新失败不清空、不报错。
      if (!fromCache) {
        const fallback = preferredModel ? [{ value: preferredModel, label: preferredModel }] : [{ value: "", label: "选择模型或输入名称" }];
        setSelectOptions(modelControl, fallback, preferredModel || "");
        syncEffort(preferredEffort);
        setStatus(error.message || "无法读取所选实例的模型列表", true);
      }
    } finally {
      if (alive() && epochNow === modelEpoch) syncInteractiveState();
    }
  }

  async function reloadFromServer() {
    if (!alive() || saving || reloading) return;
    if (userEdited && !(await confirmAction("重新读取提示词优化设置", "当前未保存的修改将被服务端设置替换。", "重新读取"))) {
      return;
    }
    if (!alive()) {
      closeIfDead();
      return;
    }
    if (saving || reloading) return;
    reloading = true;
    syncInteractiveState();
    try {
      await refreshSharedSettings();
    } catch (error) {
      // 不静默吞掉刷新错误：防止继续拿旧快照重载后再次保存撞 409。
      reloading = false;
      if (alive()) {
        needsReload = true;
        setStatus(error?.message || "重新读取共享设置失败，请重试。", true);
        syncInteractiveState();
      } else {
        closeIfDead();
      }
      return;
    }
    reloading = false;
    if (!alive()) {
      closeIfDead();
      return;
    }
    if (saving) {
      syncInteractiveState();
      return;
    }
    await loadSettings({ isReload: true });
  }

  function applySharedUpdateFromRemote() {
    if (!alive()) {
      closeIfDead();
      return;
    }
    if (saving || reloading || !draft || !base || !defaults) {
      syncInteractiveState();
      return;
    }
    if (epoch !== sharedSettingsState.epoch) {
      needsReload = true;
      setStatus("服务已重新连接，请点击“重新读取”核对最新设置。", true);
      syncInteractiveState();
      return;
    }
    const nextRemote = sharedSettingsState.settings?.promptOptimization;
    if (JSON.stringify(base.promptOptimization) === JSON.stringify(nextRemote)) {
      syncInteractiveState();
      return;
    }
    if (userEdited) {
      needsReload = true;
      setStatus("其他客户端已修改提示词优化设置，当前未保存内容已保留；保存时将核对冲突，也可点击“重新读取”。", false);
      syncInteractiveState();
      return;
    }
    base = structuredClone(sharedSettingsState.settings);
    revision = sharedSettingsState.revision;
    draft = mergePromptOptimizationSettings(defaults, base.promptOptimization);
    needsReload = false;
    const instanceChanged = instanceControl && instanceControl.value !== draft.instanceId;
    if (instanceChanged || loadingModels) {
      // 同实例尚在异步拉取模型目录时也须递增 modelEpoch 重新绑定最新远端偏好，防止旧回调回滚新值。
      applyInstanceSelection(draft.instanceId);
      void loadModelsForInstance(draft.instanceId, {
        preferredModel: draft.model,
        preferredEffort: draft.reasoningEffort,
      });
    } else if (modelControl) {
      applyModelSelection(draft.model);
      syncEffort(draft.reasoningEffort);
    }
    if (styleControl) {
      setSelectValue(styleControl, draft.style);
      activeStyle = draft.style;
    }
    if (textarea && activeStyle) {
      textarea.value = draft.prompts[activeStyle];
      updatePromptHeading();
    }
    if (contextControl) setSwitchState(contextControl, { checked: Boolean(draft.includeRecentContext) });
    syncInteractiveState();
  }

  async function persist() {
    if (!alive() || saving || reloading || loadingModels || !draft || !base || save.disabled) return;
    if (!writable()) {
      setStatus(READ_ONLY_STATUS, true);
      syncInteractiveState();
      return;
    }
    if (epoch !== sharedSettingsState.epoch) {
      needsReload = true;
      setStatus("服务已重新连接，请点击“重新读取”核对最新设置。", true);
      syncInteractiveState();
      return;
    }
    draft.prompts[activeStyle] = textarea.value;
    const empty = Object.entries(draft.prompts).find(([, text]) => !text.trim());
    if (!selectedInstanceReady()) {
      setStatus("所选实例暂不可用，请重新选择 Codex 或 Claude 实例。", true);
      return;
    }
    if (
      !modelControl.value.trim() ||
      !effortControl.value ||
      empty ||
      Object.values(draft.prompts).some(text => Array.from(text).length > 20000)
    ) {
      setStatus(
        empty
          ? "各风格系统提示词不能为空"
          : !modelControl.value.trim()
            ? "请选择模型或输入模型名称"
            : "请检查思考深度及模板长度（最多 20000 字）",
        true,
      );
      return;
    }
    const settings = {
      instanceId: instanceControl.value,
      model: modelControl.value.trim(),
      reasoningEffort: effortControl.value,
      style: styleControl.value,
      includeRecentContext: contextControl.checked,
      prompts: {
        concise: draft.prompts.concise,
        structured: draft.prompts.structured,
        coding: draft.prompts.coding,
      },
    };
    const patch = diffPromptOptimizationPatch(settings, base.promptOptimization);
    if (!Object.keys(patch).length) {
      const remoteDiverged = JSON.stringify(base.promptOptimization) !== JSON.stringify(sharedSettingsState.settings?.promptOptimization);
      if (remoteDiverged) {
        needsReload = true;
        setStatus("设置已在其他客户端更新，请点击“重新读取”核对后再修改。", true);
        syncInteractiveState();
        return;
      }
      dialog.close();
      notice("提示词优化设置已保存");
      return;
    }
    saving = true;
    cancel.disabled = close.disabled = true;
    syncInteractiveState();
    setButtonLoading(save, true, { busyLabel: "正在保存", disabled: true });
    setStatus("");
    try {
      // 经统一 shared_settings 写入 promptOptimization，并携带打开时的基线与修订号以检测多端冲突；
      // 必须核验回执快照与 epoch 未变化，避免服务重启导致写回被丢弃时误报假成功。
      const savedSnapshot = await saveSharedSettings({ promptOptimization: patch }, { base, expectedRevision: revision });
      if (!alive()) {
        closeIfDead();
        return;
      }
      if (!savedSnapshot || sharedSettingsState.epoch !== epoch) {
        needsReload = true;
        setStatus("服务已重新连接，保存结果未确认，请点击“重新读取”核对最新设置。", true);
        return;
      }
      dialog.close();
      notice("提示词优化设置已保存");
      for (const pane of getAllRegisteredConversationPanes()) pane.updateComposer?.();
    } catch (error) {
      if (!alive()) {
        closeIfDead();
        return;
      }
      if (error?.code === 409 || sharedSettingsState.epoch !== epoch) {
        needsReload = true;
      }
      setStatus(error.message || "保存失败，修改内容已保留", true);
    } finally {
      saving = false;
      cancel.disabled = close.disabled = false;
      if (alive()) syncInteractiveState();
      else closeIfDead();
    }
  }

  async function loadSettings({ isReload = false } = {}) {
    if (!alive()) {
      closeIfDead();
      return;
    }
    const loadToken = ++loadEpoch;
    modelEpoch++;
    loadingModels = false;
    userEdited = false;
    needsReload = false;
    // 重载前先注销旧订阅并清空旧基线、activeStyle 与脱离 DOM 的旧控件引用：
    // 1) 杜绝 switchStyle(false) 把新建空文本框写进 draft.prompts[旧activeStyle] 清空模板；
    // 2) 杜绝骨架屏/错误块展示期间收到订阅通知时误重新点亮保存按钮。
    clearFormRefs();
    reloadBtn.hidden = true;
    body.replaceChildren(skeleton);
    setStatus("");
    setButtonLoading(save, false, { disabled: true });
    try {
      const [data, envResult] = await Promise.all([
        api("/api/settings/prompt-optimization"),
        api("/api/settings/environments", {}).catch(() => null),
        !sharedSettingsState.ready ? refreshSharedSettings() : Promise.resolve(),
      ]);
      if (!alive()) {
        closeIfDead();
        return;
      }
      if (loadToken !== loadEpoch) return;
      if (!data?.defaults?.prompts) throw new Error("提示词优化默认模板返回无效");
      if (!sharedSettingsState.ready) {
        throw new Error(sharedSettingsState.error || "共享设置尚未就绪，请重试");
      }
      defaults = data.defaults;
      base = structuredClone(sharedSettingsState.settings);
      revision = sharedSettingsState.revision;
      epoch = sharedSettingsState.epoch;
      draft = mergePromptOptimizationSettings(defaults, base.promptOptimization);

      const hasEnvCatalog = Array.isArray(envResult?.instances);
      const discovered = supportedInstancesFrom(envResult?.instances);
      instances = hasEnvCatalog ? discovered : supportedInstancesFrom(availableSessionInstances());
      // 仅在目录接口未返回实例数组时，才允许从本地已安装缓存补充默认 Codex 占位，避免覆盖后端返回的 installed: false。
      if (!hasEnvCatalog && !instances.some(item => item.id === DEFAULT_OPTIMIZATION_INSTANCE_ID)) {
        const installedCached = installedSessionInstances();
        const cachedCodex = installedCached.find(item => item.id === DEFAULT_OPTIMIZATION_INSTANCE_ID);
        if (cachedCodex) instances.unshift(cachedCodex);
      }

      const instanceChoices = instances.map(item => ({
        value: item.id,
        label: item.ready && !item.error ? item.label : `${item.label}（暂不可用）`,
        icon: item.backend,
        disabled: !item.ready || !!item.error,
      }));
      if (draft.instanceId && !instanceChoices.some(option => option.value === draft.instanceId)) {
        const allCatalog = hasEnvCatalog ? envResult.instances : availableSessionInstances();
        const known = allCatalog.find(item => item && item.id === draft.instanceId);
        const fallbackLabel =
          known?.installed === false ? `${known.label || draft.instanceId}（未安装）` : `${known?.label || draft.instanceId}（暂不可用）`;
        instanceChoices.unshift({
          value: draft.instanceId,
          label: fallbackLabel,
          icon: known?.backend || (draft.instanceId.startsWith("claude:") ? "claude" : "codex"),
          disabled: true,
        });
      }
      if (!instanceChoices.length) {
        instanceChoices.push({ value: DEFAULT_OPTIMIZATION_INSTANCE_ID, label: "Codex（暂不可用）", icon: "codex", disabled: true });
      }

      const grid = element("div", "prompt-optimization-settings-grid");
      const field = (label, control) => {
        const node = element("div", "prompt-optimization-settings-field");
        node.append(element("span", "", label), control);
        grid.append(node);
      };

      instanceControl = selectControl("prompt-optimization-instance", "会话实例", instanceChoices, draft.instanceId);
      const renderModelSelectValue = selected => {
        const label = selected?.label || "正在读取模型…";
        const items = [];
        if (loadingModels) {
          const loadingSpinner = element("span", "ui-mini-spinner");
          loadingSpinner.setAttribute("aria-hidden", "true");
          loadingSpinner.append(icon("sessionActive"));
          items.push(loadingSpinner);
        }
        items.push(element("span", "select-label", label));
        items.push(icon("chevron"));
        return items;
      };
      modelControl = selectControl(
        "prompt-optimization-model",
        "优化模型",
        [{ value: "", label: "正在读取模型…" }],
        "",
        "",
        renderModelSelectValue,
      );
      // 用户要求模型输入同时支持搜索与手填名称，不能在目录很少或为空时隐藏搜索框。
      modelControl.searchMode = "on";
      configureModelMenuWidth(modelControl);
      modelControl.selectSearchPlaceholder = "搜索或输入模型名称";
      modelControl.selectSearchLabel = "搜索或输入优化模型";
      modelControl.selectCustomOption = value => {
        value = value.trim();
        return value && Array.from(value).length <= 256 && !value.includes("\0")
          ? { value, label: value, description: "使用此模型名称" }
          : null;
      };

      effortControl = selectControl(
        "prompt-optimization-effort",
        "优化思考深度",
        [{ value: "medium", label: formatReasoningEffortLabel("medium") }],
        draft.reasoningEffort || "medium",
      );
      styleControl = selectControl("prompt-optimization-style", "优化风格", STYLE_DEFINITIONS, draft.style || "concise");

      contextControl = createSwitch({
        checked: Boolean(draft.includeRecentContext),
        ariaLabel: "优化时附带最近一轮上下文",
      });
      contextControl.onchange = () => {
        userEdited = true;
        setSwitchState(contextControl, { checked: Boolean(contextControl.checked) });
      };
      // 用户要求跨整行开关行使用非交互 div，点击标题与说明文字不误触右侧开关。
      const contextRow = element("div", "prompt-optimization-context-row");
      const contextCopy = element("div", "prompt-optimization-context-copy");
      contextCopy.append(
        element("span", "prompt-optimization-context-title", "最近一轮上下文"),
        element("span", "prompt-optimization-context-hint", "优化时附带当前会话上一轮问答作为参考背景"),
      );
      contextRow.append(contextCopy, contextControl);

      field("会话实例", instanceControl);
      field("模型", modelControl);
      field("思考深度", effortControl);
      field("优化风格", styleControl);
      grid.append(contextRow);

      const promptArea = element("div", "prompt-optimization-settings-prompt");
      const promptHeader = element("div", "prompt-optimization-prompt-heading");
      promptTitle = element("span");
      resetBtn = createButton({
        label: "恢复默认",
        accessibleLabel: "恢复当前风格的默认系统提示词",
        variant: "text",
        size: "sm",
        onClick: () => {
          if (!writable() || saving || reloading || !defaults || !textarea) return;
          userEdited = true;
          textarea.value = defaults.prompts[activeStyle];
          textarea.focus();
        },
      });
      promptHeader.append(promptTitle, resetBtn);
      textarea = createTextarea({ mono: true, spellcheck: false, maxLength: 40000 });
      textarea.oninput = () => {
        userEdited = true;
      };
      const switchStyle = (fromUser = false) => {
        if (fromUser) userEdited = true;
        if (activeStyle) draft.prompts[activeStyle] = textarea.value;
        activeStyle = styleControl.value;
        textarea.value = draft.prompts[activeStyle];
        updatePromptHeading();
      };
      styleControl.onchange = () => switchStyle(true);
      switchStyle(false);

      effortControl.onchange = () => {
        userEdited = true;
      };
      modelControl.onchange = () => {
        userEdited = true;
        syncEffort(effortControl.value);
      };
      instanceControl.onchange = () => {
        userEdited = true;
        const nextId = instanceControl.value;
        const nextPreferredModel = nextId === draft.instanceId ? draft.model : "";
        void loadModelsForInstance(nextId, {
          preferredModel: nextPreferredModel,
          preferredEffort: effortControl.value || draft.reasoningEffort || "medium",
        });
      };

      setSwitchState(contextControl, { checked: Boolean(draft.includeRecentContext) });
      promptArea.append(promptHeader, textarea);
      body.replaceChildren(grid, promptArea);

      unsubscribeShared?.();
      unsubscribeShared = subscribeSharedSettings(() => applySharedUpdateFromRemote());

      await loadModelsForInstance(instanceControl.value, {
        preferredModel: draft.model,
        preferredEffort: draft.reasoningEffort || "medium",
        statusHint: isReload ? "" : initialStatus,
      });
      if (alive() && loadToken === loadEpoch) (modelControl.disabled ? instanceControl : modelControl).focus();
    } catch (error) {
      if (alive() && loadToken === loadEpoch) {
        clearFormRefs();
        // 读取失败时在正文区展示紧凑错误态并提供重试，避免清空 body 触发 :empty 导致弹窗骤然塌陷。
        const reason = error.message || "无法读取优化设置";
        const errorBlock = createStateBlock({
          kind: "error",
          density: "compact",
          title: "无法读取提示词优化设置",
          description: reason,
          actions: [{ label: "重试", variant: "primary", onClick: () => void loadSettings({ isReload }) }],
          role: "alert",
        });
        body.replaceChildren(errorBlock.root);
        setStatus(reason, true);
        syncInteractiveState();
      } else if (!alive()) {
        closeIfDead();
      }
    }
  }
  await loadSettings({ isReload: false });
}
