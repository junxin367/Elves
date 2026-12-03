// 提示词优化：按所选 Codex / Claude 实例独立执行无工具重写，支持恢复原文与设置对话框。

import { isAndroidContainer } from "../../platform.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { createModalDialog } from "../../ui/dialog.js";
import { $, element } from "../../ui/dom.js";
import { createTextarea } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { configureModelMenuWidth } from "../../ui/menu-parts.js";
import { closePopup } from "../../ui/popup.js";
import { selectControl, setSelectOptions } from "../../ui/select.js";
import { createStateBlock } from "../../ui/state-block.js";
import { createSwitch, setSwitchState } from "../../ui/switch.js";
import { closeComposerMenus, updateComposer } from "../../core/actions.js";
import { busy, selectionVersion, session, stopping, turns } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import { draftKey, rememberDraft } from "./drafts.js";
import { tokenCount } from "./metrics.js";
import { effortLabels, setPromptSelection, writePromptContent } from "./prompt-editor.js";
import { selectedSkills, setSelectedSkills } from "./skill-catalog.js";
import { pending } from "../conversation/pending-state.js";
import { messageCopyText } from "../messages/user-content.js";
import { editingQueuedMessage } from "../queue/state.js";
import { privateInputScope, threadReadOnly } from "../session/capabilities.js";
import { availableSessionInstances } from "../session/instances.js";

export const promptOptimizations = new Map();
export let promptOptimizationSettingsDialog = null;

function promptOptimizationScope() {
  return JSON.stringify([draftKey(), editingQueuedMessage?.editId || null]);
}
// 用户要求提示词优化仅开放支持独立替换系统提示词的 Codex 与 Claude 实例（不开放 Antigravity），默认选中 codex:local。
const DEFAULT_OPTIMIZATION_INSTANCE_ID = "codex:local";
const SUPPORTED_OPTIMIZATION_BACKENDS = new Set(["codex", "claude"]);
const STYLE_DEFINITIONS = [
  { value: "concise", label: "简洁" },
  { value: "structured", label: "结构化" },
  { value: "coding", label: "编程" },
];
function promptOptimizationSignature() {
  return JSON.stringify([$("#prompt").value, selectedSkills]);
}
export function cancelPromptOptimization(record) {
  if (record.state !== "pending") return;
  record.state = "cancelled";
  if (session?.device.id === record.deviceId)
    void api("/api/action/cancelPromptOptimize", { requestId: record.id }, randomId()).catch(() => {});
}
function canOpenPromptOptimizationSettings() {
  return !isAndroidContainer() && !matchMedia("(max-width: 760px)").matches
    && !!session && !session.readOnly && session.capabilities?.promptOptimizationSettings === true;
}
export function updatePromptOptimization() {
  const control = $("#prompt-optimize");
  if (!control) return;
  // 提示词优化独立于当前会话所属实例（含 Antigravity 会话的输入区），执行时统一派发至设置中选定的 Codex 或 Claude 实例。
  control.hidden = false;
  const scope = promptOptimizationScope(), signature = promptOptimizationSignature();
  for (const record of promptOptimizations.values()) {
    if (record.state === "pending" && (record.scope !== scope || record.version !== selectionVersion
        || record.deviceId !== session?.device.id || record.signature !== signature
        || $("#prompt").disabled || busy || stopping || pending))
      cancelPromptOptimization(record);
  }
  let record = promptOptimizations.get(scope);
  if (record?.state === "optimized" && record.signature !== signature) {
    promptOptimizations.delete(scope); record = null;
  }
  const loading = record?.state === "pending", optimized = record?.state === "optimized";
  control.dataset.state = loading ? "loading" : optimized ? "optimized" : "idle";
  control.setAttribute("aria-busy", String(loading));
  control.disabled = session?.capabilities?.promptOptimization !== true || threadReadOnly()
    || $("#prompt").disabled || busy || stopping || !!pending;
  const label = loading ? "取消提示词优化" : optimized ? "恢复原提示词" : "优化提示词";
  control.setAttribute("aria-label", label);
  control.title = session?.capabilities?.promptOptimization !== true
    ? "当前远程服务尚不支持提示词优化"
    : `${label}${session?.capabilities?.promptOptimizationSettings === true
      && !isAndroidContainer() && !matchMedia("(max-width: 760px)").matches ? "（右键设置）" : ""}`;
}

function supportedInstancesFrom(list) {
  return (Array.isArray(list) ? list : [])
    .filter(item => item && typeof item.id === "string" && SUPPORTED_OPTIMIZATION_BACKENDS.has(item.backend));
}

function modelRowId(row) {
  return String(row?.model || row?.id || row?.requestModel || "").trim();
}

function modelRowLabel(row, id) {
  const display = String(row?.displayName || row?.label || "").trim();
  return display && display !== id ? `${display} · ${id}` : id;
}

function modelRowEfforts(row, backend) {
  const raw = Array.isArray(row?.supportedReasoningEfforts)
    ? row.supportedReasoningEfforts.map(item => item?.reasoningEffort || item?.effort || item?.value || item)
    : [];
  const allowed = backend === "claude"
    ? ["low", "medium", "high", "xhigh", "max"]
    : ["low", "medium", "high", "xhigh"];
  const filtered = [...new Set(raw.map(v => String(v || "").toLowerCase()).filter(v => allowed.includes(v)))];
  return filtered.length ? filtered : allowed;
}

export async function openPromptOptimizationSettings({ initialStatus = "" } = {}) {
  // 用户要求仅 PC 网页和 Windows 客户端打开设置弹窗，手机/Android 保持原行为。
  if (isAndroidContainer() || matchMedia("(max-width: 760px)").matches || !session) return;
  if (session.readOnly) { notice("当前设备为只读模式"); return; }
  if (session.capabilities?.promptOptimizationSettings !== true) {
    notice("当前服务尚不支持提示词优化设置，请更新服务后再试", true); return;
  }
  if (promptOptimizationSettingsDialog?.isConnected) { promptOptimizationSettingsDialog.focus(); return; }
  closePopup(); closeComposerMenus();
  const scope = privateInputScope(session);
  let saving = false, loadingModels = false, modelEpoch = 0;
  let draft = null, revision = "", activeStyle = "", textarea = null;
  let instances = [], modelRows = [];
  let instanceControl = null, modelControl = null, effortControl = null, styleControl = null, contextControl = null;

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
      modelEpoch++;
      if (promptOptimizationSettingsDialog === modal.dialog) promptOptimizationSettingsDialog = null;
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
  const cancel = createButton({ label: "取消", accessibleLabel: "取消修改", variant: "secondary", onClick: () => modal.requestClose("cancel") });
  const save = createButton({ label: "保存", accessibleLabel: "保存提示词优化设置", variant: "primary", supportLoading: true, disabled: true, onClick: () => void persist() });
  const footerActions = element("div", "prompt-optimization-settings-actions");
  footerActions.append(cancel, save);
  footer.append(status, footerActions);

  const current = () => dialog.isConnected && promptOptimizationSettingsDialog === dialog
    && session && privateInputScope(session) === scope && !session.readOnly;
  const setStatus = (text, isError = false) => {
    status.textContent = text;
    status.classList.toggle("error-text", Boolean(isError && text));
  };
  const selectedInstance = () => instances.find(item => item.id === instanceControl?.value) || null;
  const selectedInstanceReady = () => {
    const inst = selectedInstance();
    return Boolean(inst && inst.ready && !inst.error);
  };
  const syncInteractiveState = () => {
    const ready = selectedInstanceReady();
    if (instanceControl) instanceControl.disabled = saving;
    if (modelControl) {
      modelControl.disabled = saving || loadingModels || !ready;
      modelControl.classList?.toggle("is-loading", loadingModels);
    }
    if (effortControl) effortControl.disabled = saving || loadingModels || !ready;
    if (styleControl) styleControl.disabled = saving;
    if (contextControl) contextControl.disabled = saving;
    if (textarea) textarea.disabled = saving;
    if (!saving) {
      setButtonLoading(save, false, { disabled: !draft || loadingModels || !ready });
    }
  };

  promptOptimizationSettingsDialog = dialog;
  modal.open();

  function syncEffort(preferred) {
    if (!effortControl || !modelControl) return;
    const inst = selectedInstance();
    const backend = inst?.backend || (instanceControl?.value?.startsWith("claude:") ? "claude" : "codex");
    const row = modelRows.find(item => modelRowId(item) === modelControl.value);
    const values = modelRowEfforts(row, backend);
    const next = values.includes(preferred) ? preferred : values.includes("medium") ? "medium" : values[0];
    setSelectOptions(effortControl, values.map(value => ({ value, label: effortLabels[value] || value })), next);
  }

  async function loadModelsForInstance(instanceId, { preferredModel = "", preferredEffort = "medium", statusHint = "" } = {}) {
    const epoch = ++modelEpoch;
    modelRows = [];
    const inst = instances.find(item => item.id === instanceId);
    if (!inst || !inst.ready || inst.error) {
      loadingModels = false;
      setSelectOptions(modelControl, [{ value: "", label: "暂无可用模型", disabled: true }], "");
      setSelectOptions(effortControl, [{ value: "medium", label: effortLabels.medium || "中" }], "medium");
      setStatus("所选实例暂不可用，请重新选择 Codex 或 Claude 实例。", true);
      syncInteractiveState();
      return;
    }
    loadingModels = true;
    setSelectOptions(modelControl, [{ value: "", label: "正在读取模型…" }], "");
    if (!statusHint) setStatus("");
    syncInteractiveState();
    try {
      const result = await api("/api/read/models", {
        backend: inst.backend,
        instanceId: inst.id,
        includeAvailable: true,
      });
      if (!current() || epoch !== modelEpoch || instanceControl?.value !== instanceId) return;
      loadingModels = false;
      const rows = Array.isArray(result?.data) ? result.data.filter(row => modelRowId(row)) : [];
      modelRows = rows;
      const options = rows
        .filter(row => row.hiddenByInstance !== true)
        .map(row => {
          const id = modelRowId(row);
          return { value: id, label: modelRowLabel(row, id) };
        });
      const defaultModel = typeof result?.defaultModel === "string" && result.defaultModel.trim()
        ? result.defaultModel.trim() : "";
      const selected = preferredModel
        || (defaultModel && options.some(o => o.value === defaultModel) ? defaultModel : "")
        || options[0]?.value || "";
      if (selected && !options.some(option => option.value === selected)) {
        const hidden = rows.find(row => modelRowId(row) === selected);
        options.unshift({
          value: selected,
          label: hidden?.hiddenByInstance === true
            ? `${modelRowLabel(hidden, selected)}（已隐藏，保留当前配置）`
            : selected,
        });
      }
      if (!options.length) options.push({ value: "", label: "选择模型或输入名称" });
      setSelectOptions(modelControl, options, selected);
      syncEffort(preferredEffort);
      if (statusHint) setStatus(statusHint, false);
      else if (!rows.length) setStatus("所选实例未返回可用模型，可手动输入模型名称或检查该实例 CLI。", false);
      else setStatus("");
    } catch (error) {
      if (!current() || epoch !== modelEpoch || instanceControl?.value !== instanceId) return;
      loadingModels = false;
      const fallback = preferredModel ? [{ value: preferredModel, label: preferredModel }] : [{ value: "", label: "选择模型或输入名称" }];
      setSelectOptions(modelControl, fallback, preferredModel || "");
      syncEffort(preferredEffort);
      setStatus(error.message || "无法读取所选实例的模型列表", true);
    } finally {
      if (current() && epoch === modelEpoch) syncInteractiveState();
    }
  }

  async function persist() {
    if (!current() || saving || loadingModels || !draft || save.disabled) return;
    draft.prompts[activeStyle] = textarea.value;
    const empty = Object.entries(draft.prompts).find(([, text]) => !text.trim());
    if (!selectedInstanceReady()) {
      setStatus("所选实例暂不可用，请重新选择 Codex 或 Claude 实例。", true);
      return;
    }
    if (!modelControl.value.trim() || !effortControl.value || empty
        || Object.values(draft.prompts).some(text => Array.from(text).length > 20000)) {
      setStatus(empty ? "各风格系统提示词不能为空"
        : !modelControl.value.trim() ? "请选择模型或输入模型名称" : "请检查思考深度及模板长度（最多 20000 字）", true);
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
    saving = true; cancel.disabled = close.disabled = true;
    syncInteractiveState();
    setButtonLoading(save, true, { busyLabel: "正在保存", disabled: true });
    setStatus("");
    try {
      await api("/api/settings/prompt-optimization", { settings, expectedRevision: revision });
      if (!current()) return;
      dialog.close(); notice("提示词优化设置已保存"); updatePromptOptimization();
    } catch (error) {
      if (current()) setStatus(error.message || "保存失败，修改内容已保留", true);
    } finally {
      saving = false; cancel.disabled = close.disabled = false;
      if (current()) syncInteractiveState();
    }
  }

  async function loadSettings() {
    if (!current()) return;
    modelEpoch++;
    loadingModels = false;
    body.replaceChildren(skeleton);
    setStatus("");
    setButtonLoading(save, false, { disabled: true });
    try {
      const [data, envResult] = await Promise.all([
        api("/api/settings/prompt-optimization", {}),
        api("/api/settings/environments", {}).catch(() => null),
      ]);
      if (!current()) { dialog.close(); return; }
      revision = data.revision;
      draft = {
        ...data.defaults,
        ...data.settings,
        prompts: { ...data.defaults.prompts, ...data.settings.prompts },
      };
      if (!draft.instanceId) draft.instanceId = DEFAULT_OPTIMIZATION_INSTANCE_ID;

      const discovered = supportedInstancesFrom(envResult?.instances);
      instances = discovered.length ? discovered : supportedInstancesFrom(availableSessionInstances());
      // 若目录接口未返回且尚未发现实例，保留默认 Codex 占位以便明确展示状态。
      if (!instances.some(item => item.id === DEFAULT_OPTIMIZATION_INSTANCE_ID)) {
        const cachedCodex = availableSessionInstances().find(item => item.id === DEFAULT_OPTIMIZATION_INSTANCE_ID);
        if (cachedCodex) instances.unshift(cachedCodex);
      }

      const instanceChoices = instances.map(item => ({
        value: item.id,
        label: item.ready && !item.error ? item.label : `${item.label}（暂不可用）`,
        icon: item.backend,
        disabled: !item.ready || !!item.error,
      }));
      if (draft.instanceId && !instanceChoices.some(option => option.value === draft.instanceId)) {
        instanceChoices.unshift({
          value: draft.instanceId,
          label: `${draft.instanceId}（暂不可用）`,
          icon: draft.instanceId.startsWith("claude:") ? "claude" : "codex",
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
      modelControl = selectControl("prompt-optimization-model", "优化模型", [{ value: "", label: "正在读取模型…" }], "");
      // 用户要求模型输入同时支持搜索与手填名称，不能在目录很少或为空时隐藏搜索框。
      modelControl.searchMode = "on";
      configureModelMenuWidth(modelControl);
      modelControl.selectSearchPlaceholder = "搜索或输入模型名称";
      modelControl.selectSearchLabel = "搜索或输入优化模型";
      modelControl.selectCustomOption = value => {
        value = value.trim();
        return value && Array.from(value).length <= 256 && !value.includes("\0")
          ? { value, label: value, description: "使用此模型名称" } : null;
      };

      effortControl = selectControl("prompt-optimization-effort", "优化思考深度", [{ value: "medium", label: effortLabels.medium || "中" }], draft.reasoningEffort || "medium");
      styleControl = selectControl("prompt-optimization-style", "优化风格", STYLE_DEFINITIONS, draft.style || "concise");

      contextControl = createSwitch({
        checked: Boolean(draft.includeRecentContext),
        ariaLabel: "优化时附带最近一轮上下文",
      });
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
      const promptTitle = element("span");
      const reset = createButton({
        label: "恢复默认",
        accessibleLabel: "恢复当前风格的默认系统提示词",
        variant: "text",
        size: "sm",
        onClick: () => { textarea.value = data.defaults.prompts[activeStyle]; textarea.focus(); },
      });
      promptHeader.append(promptTitle, reset);
      textarea = createTextarea({ mono: true, spellcheck: false, maxLength: 40000 });
      const switchStyle = () => {
        if (activeStyle) draft.prompts[activeStyle] = textarea.value;
        activeStyle = styleControl.value;
        textarea.value = draft.prompts[activeStyle];
        const title = `${STYLE_DEFINITIONS.find(style => style.value === activeStyle).label}系统提示词`;
        promptTitle.textContent = title;
        textarea.setAttribute("aria-label", title);
      };
      styleControl.onchange = switchStyle;
      switchStyle();

      modelControl.onchange = () => syncEffort(effortControl.value);
      instanceControl.onchange = () => {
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

      await loadModelsForInstance(instanceControl.value, {
        preferredModel: draft.model,
        preferredEffort: draft.reasoningEffort || "medium",
        statusHint: initialStatus,
      });
      if (current()) (modelControl.disabled ? instanceControl : modelControl).focus();
    } catch (error) {
      if (current()) {
        // 读取失败时在正文区展示紧凑错误态并提供重试，避免清空 body 触发 :empty 导致弹窗骤然塌陷。
        const reason = error.message || "无法读取优化设置";
        const errorBlock = createStateBlock({
          kind: "error",
          density: "compact",
          title: "无法读取提示词优化设置",
          description: reason,
          actions: [{ label: "重试", variant: "primary", onClick: () => void loadSettings() }],
          role: "alert",
        });
        body.replaceChildren(errorBlock.root);
        setStatus(reason, true);
      }
    }
  }
  await loadSettings();
}

function promptOptimizationRecentContext() {
  for (const turn of [...turns.values()].reverse()) {
    const user = turn.items?.find(item => item.type === "userMessage");
    const assistant = [...new Set((turn.items || []).filter(item => item.type === "agentMessage")
      .map(item => messageCopyText(item).trim()).filter(Boolean))].join("\n\n");
    const text = user && messageCopyText(user).trim();
    if (text && assistant) return { user: text, assistant };
  }
  return null;
}

export async function activatePromptOptimization() {
  if (threadReadOnly() || $("#prompt-optimize").disabled) return;
  closePopup(); closeComposerMenus();
  const scope = promptOptimizationScope(), current = promptOptimizations.get(scope), prompt = $("#prompt");
  if (current?.state === "pending") {
    cancelPromptOptimization(current); updatePromptOptimization(); return;
  }
  if (current?.state === "optimized" && current.signature === promptOptimizationSignature()) {
    setSelectedSkills(current.originalSkills.map(skill => ({ ...skill })));
    writePromptContent(prompt, current.originalText);
    promptOptimizations.delete(scope);
    rememberDraft(); updateComposer();
    const doc = prompt?.ownerDocument || (typeof document !== "undefined" ? document : null);
    const activeEl = doc?.activeElement || null;
    const mainRoot = prompt.closest?.("main.conversation, .composer-area") || prompt.form;
    const canFocus = prompt.isConnected !== false && !prompt.disabled
      && !prompt.closest?.("[hidden],[inert]") && !doc?.querySelector?.("dialog[open]")
      && (!activeEl || activeEl === doc?.body || activeEl === doc?.documentElement || mainRoot?.contains?.(activeEl));
    if (canFocus) {
      prompt.focus({ preventScroll: true });
      setPromptSelection(prompt, prompt.value.length);
    } return;
  }
  const originalText = prompt.value;
  if (!originalText.trim()) { notice("请先输入要优化的提示词"); return; }
  if (Array.from(originalText).length > 100000) { notice("提示词过长，无法优化", true); return; }
  const record = {
    id: randomId(), scope, version: selectionVersion, deviceId: session.device.id,
    state: "pending", originalText, originalSkills: selectedSkills.map(skill => ({ ...skill })),
    signature: promptOptimizationSignature(),
  };
  promptOptimizations.set(scope, record); updatePromptOptimization();
  const isCurrent = () => record.state === "pending" && record.scope === promptOptimizationScope()
    && record.version === selectionVersion && session?.device.id === record.deviceId
    && record.signature === promptOptimizationSignature();
  try {
    const recentContext = promptOptimizationRecentContext();
    let receipt = await api("/api/action/optimizePrompt", {
      input: originalText, ...(recentContext ? { recentContext } : {}),
    }, record.id);
    while (receipt.state === "pending" && isCurrent()) {
      await new Promise(resolve => setTimeout(resolve, 750));
      if (isCurrent()) receipt = await api(`/api/receipts/${record.id}`);
    }
    if (!isCurrent()) return;
    if (receipt.state !== "completed") {
      // 用户要求：首次未手动选择模型时直接打开设置弹窗让用户选择实例与模型，不改动当前输入草稿。
      if (receipt.result?.errorCode === "model_required") {
        record.state = "idle";
        promptOptimizations.delete(scope);
        updatePromptOptimization();
        if (canOpenPromptOptimizationSettings()) {
          void openPromptOptimizationSettings({
            initialStatus: "请先选择提示词优化的会话实例和模型，保存后即可使用。",
          });
        } else {
          notice(receipt.result?.message || "请先在 PC 端打开提示词优化设置选择会话实例和模型", true);
        }
        return;
      }
      throw new Error(receipt.result?.message || "未能确认提示词优化请求，原输入未改动");
    }
    let result = receipt.result;
    while (result?.state === "pending" && isCurrent()) {
      await new Promise(resolve => setTimeout(resolve, 750));
      if (isCurrent()) result = await api("/api/read/promptOptimization", { requestId: record.id });
    }
    if (!isCurrent()) return;
    if (result?.state === "cancelled") { record.state = "cancelled"; return; }
    if (result?.state !== "completed" || !result.text?.trim())
      throw new Error(result?.message || "提示词优化失败，原输入未改动");
    writePromptContent(prompt, result.text);
    record.state = "optimized"; record.signature = promptOptimizationSignature();
    rememberDraft(); updateComposer();
    const doc = prompt?.ownerDocument || (typeof document !== "undefined" ? document : null);
    const activeEl = doc?.activeElement || null;
    const mainRoot = prompt.closest?.("main.conversation, .composer-area") || prompt.form;
    const canFocus = prompt.isConnected !== false && !prompt.disabled
      && !prompt.closest?.("[hidden],[inert]") && !doc?.querySelector?.("dialog[open]")
      && (!activeEl || activeEl === doc?.body || activeEl === doc?.documentElement || mainRoot?.contains?.(activeEl));
    if (canFocus) {
      prompt.focus({ preventScroll: true });
      setPromptSelection(prompt, prompt.value.length);
    }
    notice(`提示词已优化，再次点击可恢复原文${result.totalTokens > 0 ? `。当前使用 ${tokenCount(result.totalTokens)} Token` : ""}`);
  } catch (error) {
    if (isCurrent()) {
      cancelPromptOptimization(record); record.state = "failed";
      notice(error.message || "提示词优化失败，原输入未改动", true);
    }
  } finally {
    updatePromptOptimization();
  }
}
