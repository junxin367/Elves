// 提示词优化：调用设置的优化模型改写输入，支持恢复原文与设置对话框。

import { isAndroidContainer } from "../../platform.js";
import { createButton, setButtonLoading } from "../../ui/button.js";
import { createModalDialog } from "../../ui/dialog.js";
import { $, element } from "../../ui/dom.js";
import { createTextarea } from "../../ui/input.js";
import { notice } from "../../ui/notice.js";
import { configureModelMenuWidth } from "../../ui/menu-parts.js";
import { activePopup, closePopup } from "../../ui/popup.js";
import { selectControl, setSelectOptions } from "../../ui/select.js";
import { createStateBlock } from "../../ui/state-block.js";
import { createSwitch } from "../../ui/switch.js";
import { closeComposerMenus, updateComposer } from "../../core/actions.js";
import { busy, selectionVersion, session, stopping, turns } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { api } from "../api.js";
import { draftKey, rememberDraft } from "./drafts.js";
import { tokenCount } from "./metrics.js";
import { currentModelId } from "./model-choice.js";
import { effortLabels, setPromptSelection, writePromptContent } from "./prompt-editor.js";
import { selectedSkills, setSelectedSkills } from "./skill-catalog.js";
import { pending } from "../conversation/pending-state.js";
import { messageCopyText } from "../messages/user-content.js";
import { editingQueuedMessage } from "../queue/state.js";
import { privateInputScope, threadReadOnly } from "../session/capabilities.js";

export const promptOptimizations = new Map();
export let promptOptimizationSettingsDialog = null;
function promptOptimizationScope() {
  return JSON.stringify([draftKey(), editingQueuedMessage?.editId || null]);
}
function promptOptimizationSignature() {
  return JSON.stringify([$("#prompt").value, selectedSkills]);
}
export function cancelPromptOptimization(record) {
  if (record.state !== "pending") return;
  record.state = "cancelled";
  if (session?.device.id === record.deviceId)
    void api("/api/action/cancelPromptOptimize", { requestId: record.id }, randomId()).catch(() => {});
}
export function updatePromptOptimization() {
  const control = $("#prompt-optimize");
  if (!control) return;
  // 用户要求提示词优化独立于会话类型：Claude 实例也显示，复用独立优化服务和桌面设置，不依赖会话执行引擎能力。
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
    : `${label}（使用 Elves 桌面端设置${session?.capabilities?.promptOptimizationSettings === true
      && !isAndroidContainer() && !matchMedia("(max-width: 760px)").matches ? "，右键设置" : ""}）`;
}
export async function openPromptOptimizationSettings() {
  // 用户要求仅 PC 网页和 Windows 客户端右键打开，手机/Android 的点击和长按保持原行为。
  if (isAndroidContainer() || matchMedia("(max-width: 760px)").matches || !session) return;
  if (session.readOnly) { notice("当前设备为只读模式"); return; }
  if (session.capabilities?.promptOptimizationSettings !== true) {
    notice("当前服务尚不支持远程优化设置，请更新远程服务后再试", true); return;
  }
  if (promptOptimizationSettingsDialog?.isConnected) { promptOptimizationSettingsDialog.focus(); return; }
  closePopup(); closeComposerMenus();
  const scope = privateInputScope(session);
  let saving = false, draft = null, revision = "", activeStyle = "", textarea = null;
  let modelControl = null, effortControl = null, styleControl = null, contextControl = null;
  const modal = createModalDialog({
    id: "prompt-optimization-settings",
    title: "提示词优化",
    // 首读不显示重复“正在读取设置…”，通过 reserveSubtitle 显式创建空白副标题节点以预留等高槽位，
    // 防止 modal.subtitle 为 null 导致赋值崩溃或加载完成后弹窗跳高。
    subtitle: "",
    reserveSubtitle: true,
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
      if (promptOptimizationSettingsDialog === modal.dialog) promptOptimizationSettingsDialog = null;
    },
  });
  const { dialog, subtitle: supplier, closeButton: close, body, foot: footer } = modal;
  // 遵循 DESIGN.md 第 26/28/31.1/49 条与用户要求：
  // 1) 打开即展示与真实表单 1:1 等高的整块纯骨架（含标签与文本区），杜绝空 body 塌成扁框再暴涨；
  // 2) 状态提示归入底栏左侧顶对齐、保存按钮锁宽 Loading，首读与保存均不重复写“正在读取/正在保存…”。
  const skelLine = (width, kind = "sm") => {
    const node = element("span", `ui-skel-line ui-skel-line--${kind}`);
    if (node.style) node.style.width = width;
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const skelBox = (width, height, extra = "") => {
    const node = element("span", `ui-skel${extra ? ` ${extra}` : ""}`);
    if (node.style) {
      node.style.width = width;
      if (height) node.style.height = height;
    }
    node.setAttribute("aria-hidden", "true");
    return node;
  };
  const skeleton = element("div", "prompt-optimization-settings-skeleton");
  skeleton.setAttribute("aria-hidden", "true");
  const skelGrid = element("div", "prompt-optimization-settings-grid");
  for (const [w, isSwitch] of [["52px", false], ["52px", false], ["52px", false], ["84px", true]]) {
    const cell = element("div", "prompt-optimization-settings-field");
    cell.append(skelLine(w));
    if (isSwitch) {
      const swWrap = element("div", "prompt-optimization-context");
      swWrap.append(skelLine("64px"), skelBox("34px", "20px", "ui-skel--switch"));
      cell.append(swWrap);
    } else {
      cell.append(skelBox("100%", "", "ui-skel--ctrl"));
    }
    skelGrid.append(cell);
  }
  const skelPrompt = element("div", "prompt-optimization-settings-prompt");
  const skelPromptHead = element("div", "prompt-optimization-prompt-heading");
  // 右侧与真实 size="sm"（32px）的「恢复默认」按钮等高，防止骨架替换为正文时下方文本域跳动 16px。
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
  promptOptimizationSettingsDialog = dialog;
  modal.open();
  async function persist() {
    if (!current() || saving || !draft || save.disabled) return;
    draft.prompts[activeStyle] = textarea.value;
    const empty = Object.entries(draft.prompts).find(([, text]) => !text.trim());
    if (!modelControl.value.trim() || !effortControl.value || empty
        || Object.values(draft.prompts).some(text => Array.from(text).length > 20000)) {
      status.textContent = empty ? "各风格系统提示词不能为空"
        : !modelControl.value.trim() ? "请选择模型或输入模型名称" : "请检查思考深度及模板长度（最多 20000 字）";
      status.classList.add("error-text"); return;
    }
    const settings = { ...draft, model: modelControl.value, reasoningEffort: effortControl.value,
      style: styleControl.value, includeRecentContext: contextControl.checked };
    saving = true; cancel.disabled = close.disabled = true;
    setButtonLoading(save, true, { busyLabel: "正在保存", disabled: true });
    status.classList.remove("error-text"); status.textContent = "";
    try {
      await api("/api/settings/prompt-optimization", { settings, expectedRevision: revision });
      if (!current()) return;
      dialog.close(); notice("提示词优化设置已保存"); updatePromptOptimization();
    } catch (error) {
      if (current()) { status.textContent = error.message || "保存失败，修改内容已保留"; status.classList.add("error-text"); }
    } finally {
      saving = false; cancel.disabled = close.disabled = false;
      setButtonLoading(save, false, { disabled: false });
    }
  }
  async function loadSettings() {
    if (!current()) return;
    body.replaceChildren(skeleton);
    status.classList.remove("error-text");
    status.textContent = "";
    setButtonLoading(save, false, { disabled: true });
    try {
      const data = await api("/api/settings/prompt-optimization", {});
      if (!current()) { dialog.close(); return; }
      revision = data.revision;
      draft = { ...data.defaults, ...data.settings,
        prompts: { ...data.defaults.prompts, ...data.settings.prompts } };
      if (supplier) supplier.textContent = `当前供应商：${data.supplier || "当前项目供应商"}`;
      status.textContent = "";
      const definitions = [{ value: "concise", label: "简洁" }, { value: "structured", label: "结构化" },
        { value: "coding", label: "编程" }];
      const grid = element("div", "prompt-optimization-settings-grid");
      const field = (label, control) => {
        const node = element("div", "prompt-optimization-settings-field");
        node.append(element("span", "", label), control); grid.append(node);
      };
      const available = Array.isArray(data.models) ? data.models : [];
      const options = available.map(model => ({ value: model.value,
        label: model.label && model.label !== model.value ? `${model.label} · ${model.value}` : model.value }));
      const selected = draft.model || (options.some(option => option.value === currentModelId()) ? currentModelId() : "")
        || data.defaultModel || options[0]?.value || "";
      if (selected && !options.some(option => option.value === selected)) options.unshift({ value: selected, label: selected });
      if (!options.length) options.push({ value: "", label: "选择模型或输入名称" });
      modelControl = selectControl("prompt-optimization-model", "优化模型", options, selected);
      // 用户要求“显示”不受候选数量限制；此输入同时用于手填模型，不能在目录很少或为空时隐藏。
      modelControl.searchMode = "on";
      configureModelMenuWidth(modelControl);
      modelControl.selectSearchPlaceholder = "搜索或输入模型名称";
      modelControl.selectSearchLabel = "搜索或输入优化模型";
      modelControl.selectCustomOption = value => {
        value = value.trim();
        return value && Array.from(value).length <= 256 && !value.includes("\0")
          ? { value, label: value, description: "使用此模型名称" } : null;
      };
      effortControl = selectControl("prompt-optimization-effort", "优化思考深度", [], "");
      // 用户要求同一思考深度只有一个展示名称；与输入区、实例设置及模型切换提示共用同一映射，Max 保留原名。
      const syncEffort = preferred => {
        const configured = available.find(model => model.value === modelControl.value)?.efforts;
        const name = modelControl.value.toLowerCase().split("/").at(-1);
        const values = configured?.length ? configured : /^(gpt(?:-|$)|o\d)/.test(name)
          ? ["low", "medium", "high", "xhigh"] : /claude|sonnet|opus|haiku/.test(name)
            ? ["low", "medium", "high", "xhigh", "max"] : ["medium"];
        const value = values.includes(preferred) ? preferred : values.includes("medium") ? "medium" : values[0];
        setSelectOptions(effortControl, values.map(value => ({ value, label: effortLabels[value] || value })), value);
      };
      syncEffort(draft.reasoningEffort);
      modelControl.onchange = () => syncEffort(effortControl.value);
      styleControl = selectControl("prompt-optimization-style", "优化风格", definitions, draft.style);
      contextControl = createSwitch({
        checked: Boolean(draft.includeRecentContext),
        ariaLabel: "优化时附带最近一轮上下文",
      });
      const context = element("label", "prompt-optimization-context");
      context.append(element("span", "", "优化时附带"), contextControl);
      field("模型", modelControl); field("思考深度", effortControl);
      field("优化风格", styleControl); field("最近一轮上下文", context);
      const promptArea = element("div", "prompt-optimization-settings-prompt");
      const promptHeader = element("div", "prompt-optimization-prompt-heading"), promptTitle = element("span");
      const reset = createButton({
        label: "恢复默认", accessibleLabel: "恢复当前风格的默认系统提示词", variant: "text", size: "sm",
        onClick: () => { textarea.value = data.defaults.prompts[activeStyle]; textarea.focus(); },
      });
      promptHeader.append(promptTitle, reset);
      textarea = createTextarea({ mono: true, spellcheck: false, maxLength: 40000 });
      const switchStyle = () => {
        if (activeStyle) draft.prompts[activeStyle] = textarea.value;
        activeStyle = styleControl.value;
        textarea.value = draft.prompts[activeStyle];
        const title = `${definitions.find(style => style.value === activeStyle).label}系统提示词`;
        promptTitle.textContent = title; textarea.setAttribute("aria-label", title);
      };
      styleControl.onchange = switchStyle; switchStyle();
      promptArea.append(promptHeader, textarea); body.replaceChildren(grid, promptArea);
      setButtonLoading(save, false, { disabled: false }); modelControl.focus();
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
        status.textContent = reason;
        status.classList.add("error-text");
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
    rememberDraft(); updateComposer(); prompt.focus({ preventScroll: true });
    setPromptSelection(prompt, prompt.value.length); return;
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
      input: originalText, model: currentModelId(), ...(recentContext ? { recentContext } : {}),
    }, record.id);
    while (receipt.state === "pending" && isCurrent()) {
      await new Promise(resolve => setTimeout(resolve, 750));
      if (isCurrent()) receipt = await api(`/api/receipts/${record.id}`);
    }
    if (!isCurrent()) return;
    if (receipt.state !== "completed")
      throw new Error(receipt.result?.message || "未能确认提示词优化请求，原输入未改动");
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
    rememberDraft(); updateComposer(); prompt.focus({ preventScroll: true });
    setPromptSelection(prompt, prompt.value.length);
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
