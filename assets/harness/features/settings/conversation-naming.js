// 用户要求所有实例共用一组命名实例与模型；配置由服务保存，页面草稿按授权隔离。
import { createButton, setButtonLoading } from "../../ui/button.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { createUnitInput } from "../../ui/input.js";
import { configureModelMenuWidth } from "../../ui/menu-parts.js";
import { selectControl, setSelectOptions } from "../../ui/select.js";
import { createSwitch, setSwitchState } from "../../ui/switch.js";
import { notice } from "../../ui/notice.js";
import { confirmAction, openSettingsPrompt } from "../../ui/dialog.js";
import { saveSharedSettings } from "../../core/actions.js";
import { connected, session } from "../../core/state.js";
import { privateInputScope } from "../session/capabilities.js";
import { availableSessionInstances, installedSessionInstances } from "../session/instances.js";
import { sharedSettingsState, sharedSettingsWritable, subscribeSharedSettings } from "./shared-state.js";
import { settingsEnvironments, settingsPageCache } from "./instance-settings-cache.js";

const namingModelCache = settingsPageCache("naming-models"), namingInfoCache = settingsPageCache("naming-info");
// 用户要求可见名称与无障碍名称共用，提示词统一称为“会话命名提示词”；
// “后续标题更新”统一更名为“命名更新”，“自动更新标题”更名为“自动更新命名”，仍为自动命名的子设置；
// 下方双条件合并为“触发阈值”单行，去除原“检查条件”分组头，右侧两项采用方案 A 命名为“消息数 / 或 / 字数”。
const namingLabels = {
  enabled: "自动命名", refresh: "自动更新命名", instance: "命名实例", model: "命名模型",
  maxTitleChars: "标题长度上限", thresholds: "触发阈值",
  refreshEveryMessages: "消息数", refreshAfterChars: "字数",
  systemPrompt: "会话命名提示词"
};
// 用户要求自动命名应静默更新，后台自动命名出错或待核对时不再向用户弹出提醒；
// 仅当用户从重命名弹窗主动触发“重新生成标题 / 恢复自动命名”并首次立即失败（manual: true）时保留全局 Toast 反馈。
export function receiveConversationNaming(value) {
  if (value?.manual === true && ["failed", "unknown"].includes(value?.state)) {
    notice(value.message || "重新生成标题未完成，请检查会话命名设置。", true);
  }
}

export function mountConversationNaming(page) {
  page.classList.add("instance-settings-content");
  const scope = privateInputScope(session);
  let disposed = false, loading = false, manualReloading = false, saving = false, defaults = null, base = null, draft = null;
  let defaultsOwner = "", promptEditor = null;
  let revision = -1, epoch = "", generation = 0, loadedModels = [], catalogOwner = "", showing = null, modelReading = null;
  const alive = () => !disposed && page.isConnected && privateInputScope(session) === scope;
  const supported = () => session?.capabilities?.conversationNamingMessages === true && sharedSettingsState.ready;
  const dirty = () => draft && base && JSON.stringify(draft) !== JSON.stringify(base.conversationNaming);
  const writable = () => alive() && connected && supported() && sharedSettingsWritable(session) && !saving;
  const catalogReady = () => !!draft && catalogOwner === namingModelCache.identity(draft.instanceId)
    && !namingModelCache.peek(draft.instanceId)?.blocked && loadedModels.length > 0;
  const card = element("div", "appearance-card");
  const refreshCard = element("div", "appearance-card");
  const section = (label, content) => {
    const node = element("section", "appearance-section");
    node.append(element("h4", "", label), content); return node;
  };
  const switchControl = label => createSwitch({ ariaLabel: label });
  const enabled = switchControl(namingLabels.enabled), refresh = switchControl(namingLabels.refresh);
  const instances = selectControl("conversation-naming-instance", namingLabels.instance, [], "", "instance-settings-select",
    option => {
      const glyph = icon(option?.icon || "allSessions");
      glyph.classList.add("instance-settings-brand"); glyph.dataset.backend = option?.icon || "";
      return [glyph, element("span", "select-label", option?.label || "请选择命名实例"), icon("chevron")];
    });
  const models = selectControl("conversation-naming-model", namingLabels.model, [], "", "instance-settings-select");
  models.searchMode = "auto"; configureModelMenuWidth(models); models.selectSearchPlaceholder = "搜索命名模型";
  const numberControl = (label, min, max) => {
    const input = element("input"); input.type = "number"; input.min = String(min);
    input.max = String(max); input.step = "1"; input.setAttribute("aria-label", label); return input;
  };
  const length = numberControl(namingLabels.maxTitleChars, 10, 120);
  // 用户确认两个可编辑触发阈值，默认 10 条或 200 个 Unicode 字符满足任一项检查；与服务端 Settings 及 shared-state.js 同步。
  const interval = numberControl(namingLabels.refreshEveryMessages, 1, 1000);
  const characters = numberControl(namingLabels.refreshAfterChars, 1, 1000000);
  // 用户要求设置行统一使用非交互 div 容器，点击左侧标题或说明不转发触发开关或聚焦输入框；无障碍名称由各控件 aria-label 提供。
  const row = (label, description, control, tag = "div", parent = card) => {
    const field = element(tag, "appearance-field"), copy = element("span", "appearance-field-copy");
    copy.append(element("span", "", label));
    if (description) copy.append(element("small", "", description));
    field.append(copy, control); parent.append(field);
    return field;
  };
  row(namingLabels.enabled, "首条文字消息成功接收后生成标题。", enabled);
  // 用户要求实例与模型是关联选择：同一行从左到右先实例、后模型；切换实例后清空旧模型并重新读取目录。
  const targetSelectors = element("div", "conversation-naming-target-selectors");
  targetSelectors.append(instances, models);
  row("命名实例与模型", "所有会话共用，不改变原会话的模型。",
    targetSelectors, "div").classList.add("conversation-naming-target-row");
  // 用户要求设置页全部定宽表单 Input 桌面端统一为 120px，并按 360px～760px 视口连续线性收缩（120px→90px）。
  const unitControl = (input, unit) => createUnitInput({
    input,
    unit,
    width: 120,
    className: "conversation-naming-number",
  }).wrap;
  const parsePositiveInt = raw => {
    const text = String(raw ?? "").trim();
    return /^\d+$/.test(text) ? Number(text) : Number.NaN;
  };
  const validIntInRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  const lengthRow = row(namingLabels.maxTitleChars, "", unitControl(length, "字符"));
  const lengthCopy = lengthRow.children[0];
  lengthCopy.classList.add("appearance-field-copy--compact");
  lengthCopy.children[0].classList.add("appearance-field-title");
  const lengthError = element("small", "settings-input-error");
  lengthError.id = "conversation-naming-length-error";
  lengthError.hidden = true;
  lengthError.setAttribute("aria-live", "polite");
  length.setAttribute("aria-describedby", lengthError.id);
  lengthCopy.append(lengthError);
  const promptSettings = createButton({
    label: "设置", accessibleLabel: `设置${namingLabels.systemPrompt}`, variant: "secondary", onClick: openNamingPrompt,
  });
  promptSettings.setAttribute("aria-haspopup", "dialog");
  row(namingLabels.systemPrompt, "", promptSettings, "div");
  row(namingLabels.refresh, "手动命名的会话不自动更新。", refresh, "div", refreshCard);
  // 用户确认“命名更新”卡片去除原“检查条件 / 满足任一条件时检查”独立头部，将双门槛合并为单行“触发阈值”；
  // 右侧采用方案 A（消息数 [条] 或 字数 [字符]），“或”与第二项绑定避免折行孤字；报错原位替换副标题确保 0px 行高跳动。
  const thresholdsDefaultHint = "仅统计用户文字消息，满足任一条件时检查。";
  const thresholdItem = (labelText, control) => {
    const item = element("div", "conversation-naming-threshold-item");
    item.append(element("span", "conversation-naming-threshold-label", labelText), control);
    return item;
  };
  const thresholdOr = element("span", "conversation-naming-threshold-sep", "或");
  thresholdOr.setAttribute("aria-hidden", "true");
  const thresholdTail = element("span", "conversation-naming-threshold-tail");
  thresholdTail.append(thresholdOr, thresholdItem(namingLabels.refreshAfterChars, unitControl(characters, "字符")));
  const thresholdControls = element("div", "conversation-naming-thresholds-controls");
  thresholdControls.setAttribute("role", "group");
  thresholdControls.setAttribute("aria-labelledby", "conversation-naming-thresholds-title");
  thresholdControls.append(
    thresholdItem(namingLabels.refreshEveryMessages, unitControl(interval, "条")),
    thresholdTail,
  );
  const thresholdsRow = row(
    namingLabels.thresholds,
    thresholdsDefaultHint,
    thresholdControls,
    "div",
    refreshCard,
  );
  thresholdsRow.classList.add("conversation-naming-thresholds-row");
  const thresholdsTitle = thresholdsRow.children[0].children[0];
  const thresholdsHint = thresholdsRow.children[0].children[1];
  thresholdsTitle.id = "conversation-naming-thresholds-title";
  thresholdsHint.id = "conversation-naming-thresholds-hint";
  thresholdsHint.setAttribute("aria-live", "polite");
  interval.setAttribute("aria-describedby", thresholdsHint.id);
  characters.setAttribute("aria-describedby", thresholdsHint.id);
  const status = element("p", "appearance-hint");
  status.setAttribute("role", "status"); status.setAttribute("aria-live", "polite");
  // 用户要求全部设置页操作栏统一置于卡片外部底部、采用“左状态 + 右按钮”同行底栏，「重新读取」统一使用 secondary 描边按钮；
  // 同时移除设置页中的“上次自动命名失败”提示条（后台自动命名静默处理，仅重命名弹窗主动触发首次失败保留全局 Toast）。
  const actions = element("div", "appearance-action-buttons");
  const reload = createButton({ label: "重新读取", accessibleLabel: "重新读取会话命名设置", variant: "secondary", supportLoading: true, onClick: () => void show(true) });
  const save = createButton({ label: "保存", accessibleLabel: "保存会话命名设置", variant: "primary", supportLoading: true, onClick: () => void persist() });
  actions.append(reload, save);
  const footer = element("div", "settings-page-footer conversation-naming-footer");
  footer.append(status, actions);
  page.append(section("自动命名", card), section("命名更新", refreshCard), footer);

  function restoreInvalidThresholds() {
    // 禁用触发阈值前：合法修改值按规范保留，未完成或超范围的非法草稿回退至上次已保存基线，避免置灰后卡死保存。
    if (!draft || !base?.conversationNaming) return;
    if (!validIntInRange(draft.refreshEveryMessages, 1, 1000)) {
      draft.refreshEveryMessages = base.conversationNaming.refreshEveryMessages;
      interval.value = String(draft.refreshEveryMessages);
    }
    if (!validIntInRange(draft.refreshAfterChars, 1, 1000000)) {
      draft.refreshAfterChars = base.conversationNaming.refreshAfterChars;
      characters.value = String(draft.refreshAfterChars);
    }
  }
  function sync() {
    const canWrite = writable();
    for (const control of [enabled, instances, models, length, refresh, interval, characters])
      control.disabled = !canWrite || !draft;
    models.disabled ||= !catalogReady();
    promptSettings.disabled = !alive() || !connected || !supported() || !defaults?.systemPrompt
      || defaultsOwner !== namingInfoCache.identity("") || saving;
    // 主开关关闭时子设置不生效，禁用控件并保留原选择，避免呈现为两个互相独立的命名开关。
    refresh.disabled ||= !draft?.enabled;
    interval.disabled ||= !draft?.enabled || !draft?.refreshEnabled;
    characters.disabled ||= !draft?.enabled || !draft?.refreshEnabled;
    const thresholdsDisabled = !draft?.enabled || !draft?.refreshEnabled;
    thresholdsRow.classList.toggle?.("is-disabled", thresholdsDisabled);
    // 遵循 DESIGN.md 第 31.1 / 42.1 / 52 / 82 条：错误态单圈内描边并原位提示（0px 跳动），非法时同步禁用保存。
    const lengthInvalid = Boolean(draft && !length.disabled && !validIntInRange(draft.maxTitleChars, 10, 120));
    length.setAttribute("aria-invalid", String(lengthInvalid));
    lengthError.hidden = !lengthInvalid;
    lengthError.textContent = lengthInvalid ? "标题长度上限需为 10～120 的整数。" : "";
    const msgInvalid = Boolean(draft && !interval.disabled && !validIntInRange(draft.refreshEveryMessages, 1, 1000));
    const charInvalid = Boolean(draft && !characters.disabled && !validIntInRange(draft.refreshAfterChars, 1, 1000000));
    interval.setAttribute("aria-invalid", String(msgInvalid));
    characters.setAttribute("aria-invalid", String(charInvalid));
    const thresholdsInvalid = msgInvalid || charInvalid;
    thresholdsHint.classList.toggle?.("is-error", thresholdsInvalid);
    thresholdsHint.textContent = msgInvalid && charInvalid
      ? "消息数需 1～1000，字数需 1～1000000。"
      : msgInvalid ? "消息数需为 1～1000 的整数。"
      : charInvalid ? "字数需为 1～1000000 的整数。"
      : thresholdsDefaultHint;
    const saveDisabled = !canWrite || lengthInvalid || thresholdsInvalid || (draft?.enabled && !catalogReady()) || !dirty();
    setButtonLoading(save, saving, { busyLabel: "正在保存会话命名设置", disabled: saveDisabled });
    const reloading = Boolean(loading || manualReloading);
    setButtonLoading(reload, reloading && !!draft, { busyLabel: "正在重新读取", disabled: saving || reloading || Boolean(showing) || !alive() });
    if (promptEditor) alive() ? promptEditor.sync() : promptEditor.close();
  }
  function restore() {
    base = structuredClone(sharedSettingsState.settings); draft = structuredClone(base.conversationNaming);
    revision = sharedSettingsState.revision; epoch = sharedSettingsState.epoch;
    setSwitchState(enabled, { checked: Boolean(draft.enabled) });
    setSwitchState(refresh, { checked: Boolean(draft.refreshEnabled) });
    length.value = String(draft.maxTitleChars); interval.value = String(draft.refreshEveryMessages);
    characters.value = String(draft.refreshAfterChars);
    renderInstances(); renderModels(); sync();
  }
  function openNamingPrompt() {
    if (promptSettings.disabled || !alive() || !supported() || !defaults?.systemPrompt || promptEditor) return;
    const editBase = structuredClone(sharedSettingsState.settings);
    const editRevision = sharedSettingsState.revision, editEpoch = sharedSettingsState.epoch;
    const initial = editBase.conversationNaming.systemPrompt, defaultValue = defaults.systemPrompt;
    const getBlock = () => {
      if (!alive() || editEpoch !== sharedSettingsState.epoch)
        return "服务或授权已变化，请重新打开设置。";
      if (sharedSettingsState.settings.conversationNaming.systemPrompt !== initial)
        return "会话命名提示词已在其他客户端更新，请关闭后重新打开核对。";
      return writable() ? "" : "当前无法修改，请核对连接和写入权限。";
    };
    // 用户要求弹窗独立保存提示词：沿用打开时的版本，只提交 systemPrompt，不带上页面其他未保存的字段。
    promptEditor = openSettingsPrompt({ title: namingLabels.systemPrompt,
      value: !initial || initial === defaultValue ? null : initial, defaultValue, max: 10000, getBlock,
      returnFocus: () => promptSettings,
      onClose() { promptEditor = null; },
      async onSave(value) {
        const blocked = getBlock();
        if (blocked) throw new Error(blocked);
        const systemPrompt = value ?? defaultValue, hadDraft = dirty();
        saving = true; sync();
        try {
          const snapshot = await saveSharedSettings({ conversationNaming: { systemPrompt } },
            { base: editBase, expectedRevision: editRevision });
          if (!alive() || editEpoch !== sharedSettingsState.epoch
              || snapshot?.settings?.conversationNaming?.systemPrompt !== systemPrompt)
            throw new Error("会话命名提示词保存结果未确认，请重新读取核对。");
          if (hadDraft) {
            // 保留其他字段的草稿和基线；不能借此吸收另一个客户端的改动。
            base.conversationNaming.systemPrompt = draft.systemPrompt = systemPrompt;
          } else restore();
          status.textContent = "会话命名提示词已保存。";
        } finally { saving = false; if (alive()) sync(); }
      }
    });
  }
  function renderInstances() {
    // Antigravity 实例暂不支持作为自动命名引擎（后端 conversation_naming.rs 同步拒绝 antigravity:*）；
    // 未安装的本机默认槽位不在「会话命名」下拉中透出，已保存的旧配置单独保留为禁用项供用户核对。
    const allInstances = availableSessionInstances();
    const installed = typeof installedSessionInstances === "function"
      ? installedSessionInstances(allInstances)
      : allInstances.filter(instance => instance && instance.installed !== false);
    const choices = installed.map(instance => {
      const blocked = instance.backend === "antigravity";
      return { value: instance.id, label: blocked ? `${instance.label}（暂不可用）` : instance.label,
        icon: instance.backend, disabled: blocked || !instance.ready || !!instance.error };
    });
    if (draft?.instanceId && !choices.some(option => option.value === draft.instanceId)) {
      const known = allInstances.find(instance => instance.id === draft.instanceId);
      const previous = instances.selectOptions.find(option => option.value === draft.instanceId);
      const fallbackLabel = known?.installed === false
        ? `${known.label}（未安装）`
        : previous?.label || draft.instanceId;
      choices.push({ value: draft.instanceId, label: fallbackLabel,
        icon: known?.backend || previous?.icon || draft.instanceId.split(":")[0], disabled: true });
    }
    setSelectOptions(instances, choices, draft?.instanceId || "");
  }
  function renderModels() {
    // 模型隐藏偏好只限制选择列表；已有命名配置继续保留，不因隐藏而停用或改投其他模型。
    const available = catalogOwner === namingModelCache.identity(draft?.instanceId) ? loadedModels : [];
    const choices = available.filter(model => model.hiddenByInstance !== true)
      .map(model => ({ value: model.model, label: model.displayName || model.model }));
    if (draft?.model && !choices.some(option => option.value === draft.model)) {
      const current = available.find(model => model.model === draft.model);
      choices.unshift({ value: draft.model, label: current?.hiddenByInstance === true
        ? `${current.displayName || draft.model}（已隐藏，保留当前配置）`
        : `${draft.model}（请核对可用状态）`, disabled: true });
    }
    if (!draft?.model || !choices.length) choices.unshift({ value: "", label: "请选择命名模型" });
    setSelectOptions(models, choices, draft?.model || "");
  }
  async function readNamingModels(force = false) {
    const id = draft?.instanceId, owner = namingModelCache.identity(id);
    if (modelReading?.owner === owner && modelReading.version === generation && !force) return modelReading.promise;
    const version = ++generation, cached = namingModelCache.peek(id);
    modelReading = null;
    const changed = catalogOwner !== owner || cached && loadedModels !== cached.value.data;
    // 用户要求切回命名页先保留已有模型，只有切换实际实例时清除另一实例的目录。
    if (catalogOwner !== owner) loadedModels = cached?.value.data || [];
    else if (cached) loadedModels = cached.value.data;
    catalogOwner = owner;
    if (changed) renderModels();
    if (!force && cached?.fresh) { loading = false; sync(); return; }
    loading = true; sync();
    const request = { owner, version, promise: null };
    modelReading = request;
    request.promise = (async () => {
      try {
        const instance = availableSessionInstances().find(instance => instance.id === id);
        if (!instance?.ready || instance.error) throw new Error("所选命名实例暂不可用，请重新选择命名实例。");
        const result = await namingModelCache.read(id, { force, background: loadedModels.length > 0 });
        if (!alive() || generation !== version || draft.instanceId !== id) return;
        if (!Array.isArray(result.data) || result.data.some(model => typeof model.model !== "string"))
          throw new Error("命名模型目录返回无效。");
        const changed = JSON.stringify(loadedModels) !== JSON.stringify(result.data);
        loadedModels = result.data;
        if (changed) renderModels();
        if (!loadedModels.length) status.textContent = "所选命名实例未返回可用模型，请检查该实例的原生 CLI。";
      } catch (error) {
        if (alive() && generation === version && error.name !== "AbortError") status.textContent = error.message;
      } finally {
        if (modelReading === request) modelReading = null;
        if (alive() && generation === version) { loading = false; sync(); }
      }
    })();
    return request.promise;
  }
  async function show(force = false) {
    if (!alive() || saving) return;
    if (showing) {
      if (!force) return showing;
      if (manualReloading) return showing;
    }
    if (force && dirty() && !await confirmAction("重新读取会话命名设置", "当前未保存的修改将被服务端设置替换。", "重新读取")) return;
    if (!alive() || (force && manualReloading)) return;
    if (!supported()) { status.textContent = "当前服务尚未支持会话命名，请更新服务后设置。"; sync(); return; }
    status.textContent = "";
    // 共享配置已经就绪即可显示表单；默认提示词和目录并行准备，重复进入复用同一份请求。
    if (!draft || force || !dirty()) restore();
    if (force) { manualReloading = true; sync(); }
    const operation = (async () => {
      try {
        const preloaded = availableSessionInstances().some(instance => instance.id === draft.instanceId && instance.ready && !instance.error)
          ? readNamingModels(force) : null;
        const infoOwner = namingInfoCache.identity("");
        const readInfo = namingInfoCache.read("", { force, background: !!defaults }).then(data => {
          if (!alive() || infoOwner !== namingInfoCache.identity("")) return;
          defaults = data.defaults; defaultsOwner = infoOwner;
          sync();
        });
        await Promise.all([readInfo, settingsEnvironments(force), preloaded]);
        if (!alive()) return;
        renderInstances();
        if (!preloaded) await readNamingModels(force);
        sync();
      } catch (error) { if (alive() && error.name !== "AbortError") { status.textContent = error.message; sync(); } }
      finally {
        if (showing === operation) {
          showing = null;
          manualReloading = false;
          if (alive()) sync();
        }
      }
    })();
    showing = operation;
    sync();
    return operation;
  }
  async function persist() {
    if (!writable() || save.disabled || !draft || !base) return;
    if (epoch !== sharedSettingsState.epoch) { status.textContent = "服务已重新连接，请重新打开设置后核对。"; return; }
    if (draft.enabled && (!availableSessionInstances().some(instance => instance.id === draft.instanceId && instance.ready)
        || !loadedModels.some(model => model.model === draft.model))) {
      status.textContent = "请选择可用的命名实例和命名模型后开启自动命名。"; return;
    }
    if (!Number.isInteger(draft.maxTitleChars) || draft.maxTitleChars < 10 || draft.maxTitleChars > 120
        || !Number.isInteger(draft.refreshEveryMessages) || draft.refreshEveryMessages < 1 || draft.refreshEveryMessages > 1000
        || !Number.isInteger(draft.refreshAfterChars) || draft.refreshAfterChars < 1 || draft.refreshAfterChars > 1000000
        || !draft.systemPrompt.trim() || Array.from(draft.systemPrompt).length > 10000) {
      status.textContent = `请核对标题长度上限、${namingLabels.thresholds}和${namingLabels.systemPrompt}。`; return;
    }
    const patch = Object.fromEntries(Object.entries(draft).filter(([key, value]) => value !== base.conversationNaming[key]));
    saving = true; status.textContent = ""; sync();
    try {
      await saveSharedSettings({ conversationNaming: patch }, { base, expectedRevision: revision });
      if (!alive()) return;
      restore(); status.textContent = "会话命名设置已保存，同一 Harness的各客户端共用。";
    } catch (error) {
      if (alive()) status.textContent = `${error.message} 修改内容已保留，请核对其他客户端的设置。`;
    } finally { if (alive()) { saving = false; sync(); } }
  }
  enabled.onchange = () => {
    setSwitchState(enabled, { checked: Boolean(enabled.checked) });
    draft.enabled = enabled.checked;
    if (!draft.enabled) restoreInvalidThresholds();
    sync();
  };
  refresh.onchange = () => {
    setSwitchState(refresh, { checked: Boolean(refresh.checked) });
    draft.refreshEnabled = refresh.checked;
    if (!draft.refreshEnabled) restoreInvalidThresholds();
    sync();
  };
  instances.onchange = () => {
    draft.instanceId = instances.value; draft.model = ""; status.textContent = ""; void readNamingModels(); sync();
  };
  models.onchange = () => { draft.model = models.value; sync(); };
  length.oninput = () => { draft.maxTitleChars = parsePositiveInt(length.value); sync(); };
  interval.oninput = () => { draft.refreshEveryMessages = parsePositiveInt(interval.value); sync(); };
  characters.oninput = () => { draft.refreshAfterChars = parsePositiveInt(characters.value); sync(); };
  const unsubscribe = subscribeSharedSettings(change => {
    if (!alive() || !supported()) { sync(); return; }
    if (draft && !saving) {
      const changed = JSON.stringify(base?.conversationNaming) !== JSON.stringify(sharedSettingsState.settings.conversationNaming);
      if (dirty() && changed) status.textContent = "其他客户端已修改会话命名设置，当前未保存内容已保留；保存时将核对冲突。";
      else if (!dirty() && changed) { restore(); if (!page.closest(".appearance-settings-page")?.hidden) void readNamingModels(); }
    }
    if (change.instance && change.modelCatalogChanged !== false && (!change.instanceId || change.instanceId === draft?.instanceId)
        && !page.closest(".appearance-settings-page")?.hidden && !saving) void readNamingModels();
    sync();
  });
  sync();
  return { show, dispose() {
    disposed = true; promptEditor?.close(); generation++; unsubscribe();
  } };
}
