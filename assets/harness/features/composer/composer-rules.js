// 主会话与多实例会话输入区共享的纯业务规则与浮层几何算法（单一权威源）：
// 仅依赖 ui/ 常量与定位辅助，不读取全局 DOM #id 或模块单例状态，
// 供 model-choice.js / scheduled-message.js / composer-menus.js 与 session-composer 系列复用。

import { MODEL_MENU_MAX_WIDTH, MODEL_MENU_MIN_WIDTH } from "../../ui/menu-parts.js";
import { menuHorizontalLeft } from "../../ui/position.js";

export function isPersistentSideThread(thread) {
  return thread?.ephemeral === false;
}

export function supportsSessionGoalComposer(thread, { creating = false, fixedThread = false } = {}) {
  if (creating) return true;
  if (!thread) return !fixedThread;
  if (fixedThread || thread.serviceSide === true || typeof thread.ephemeral === "boolean") {
    // 用户明确要求：临时侧边会话不包含目标模式，仅能力显式开启的持久侧边支持。
    return isPersistentSideThread(thread) && thread?.capabilities?.goalComposer === true;
  }
  return true;
}

export function sessionHasUnfinishedGoal(thread) {
  const goal = isPersistentSideThread(thread) ? thread?.goal : null;
  const objective = typeof goal?.objective === "string" ? goal.objective.trim() : "";
  const status = typeof goal?.status === "string" ? goal.status : "";
  return !!objective && !!status && status !== "complete";
}

export function isThreadOwnedElsewhere(thread) {
  // 与 capabilities.js 保持同一服务端字段契约：外部占用以 externalWriter / externalHolders 为准。
  return thread?.externalWriter === true;
}

// 用户要求在“已在另一个应用中打开”提示旁提供“关闭其他占用”，并且 Elves 本机客户端、网页、PWA、手机和 Android 一样显示，
// 不做设备特殊处理：条件只有服务端声明能力（让内置旧网页包连到旧后台时不显示会 404 的按钮）、会话带有服务端核对出的
// 外部持有者清单（只有 Claude 会话提供，Codex 的占用提示仍只有重试）、设备不是只读授权。
export function isThreadReleasableElsewhere(thread, currentSession) {
  return isThreadOwnedElsewhere(thread)
    && currentSession?.capabilities?.releaseExternalHolders === true
    && Array.isArray(thread?.externalHolders)
    && !currentSession?.readOnly
    && thread?.viewKind !== "subagent"
    && thread?.sideThreadClosed !== true
    && thread?.sideThreadExpired !== true;
}

// 用户要求提示里能看出是什么在占用：只按服务端核对出的进程类型和 PID 描述，不含命令行、目录或环境。
export function externalHolderLabelFor(holder) {
  const entrypoint = typeof holder?.entrypoint === "string" ? holder.entrypoint : "";
  const background = holder?.kind === "bg";
  const what = background ? "后台任务"
    : entrypoint.startsWith("sdk") ? "其他应用里的 Claude 会话"
    : holder?.kind === "interactive" && entrypoint === "cli" ? "终端里打开的 claude"
    : "其他 Claude 进程";
  const detail = [background ? "旧版 Elves 或 claude --bg 启动" : "",
    Number.isSafeInteger(holder?.pid) && holder.pid > 0 ? `PID ${holder.pid}` : ""].filter(Boolean).join("，");
  return detail ? `${what}（${detail}）` : what;
}

export function isSideThreadExpired(thread) {
  return thread?.sideThreadExpired === true || thread?.sideIdleReleased === true;
}

export function supportedModelEffortsFor(model) {
  const raw = Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
  return raw.filter(item => item && item.reasoningEffort && item.reasoningEffort !== "minimal");
}

// 用户要求服务模式与注入的 GPT 名称判定一致，不再依赖 API 模型目录声明 Fast；
// requestModel 保留别名实际目标，不能因显示名像 GPT 就为 Claude 等模型开放。
export function resolveFastRequestModel(modelId, {
  fastModelAliases = null,
  modelsList = [],
  lookupModel = null
} = {}) {
  const id = String(modelId || "").trim();
  if (!id) return "";
  const alias = Object.entries(fastModelAliases || {})
    .find(([name]) => name.trim().toLowerCase() === id.toLowerCase());
  const model = (typeof lookupModel === "function" ? lookupModel(id) : null)
    || (Array.isArray(modelsList) ? modelsList.find(item => item?.id === id || item?.requestModel === id) : null);
  return (typeof alias?.[1] === "string" ? alias[1] : null)
    ?? model?.requestModel ?? model?.request_model ?? model?.model ?? id;
}

export function isFastModelSupported(modelId, options = {}) {
  const requestModel = resolveFastRequestModel(modelId, options);
  return typeof requestModel === "string"
    && /^gpt-\d/i.test(requestModel.trim().split("/").at(-1) || "");
}

export function evaluateFastModePolicy({
  modelSupported = false,
  directoryReady = false,
  availability = null,
  preference = undefined,
  serviceFastMode = false,
  modelLoadError = ""
} = {}) {
  const preferenceKnown = typeof preference === "boolean";
  const supported = directoryReady && availability?.available === true && modelSupported && preferenceKnown;
  // 服务已保存的 Fast 在管理员随后禁用时仍允许关闭，避免后续发送因旧偏好一直受阻；不能借此开启。
  // 实际请求模型不支持（非 GPT）时必须隐藏按钮，不能借旧偏好开放入口。
  const canDisable = directoryReady && modelSupported && serviceFastMode === true && preference === true;
  const reason = !directoryReady ? (modelLoadError || "正在读取模型目录")
    : !modelSupported ? "当前请求模型不是 GPT，不能开启 Fast"
      : availability?.available !== true ? (availability?.reason || "当前实例暂未提供 Fast 配置")
        : !preferenceKnown ? "正在读取会话设置" : "";
  return {
    modelSupported,
    preferenceKnown,
    supported,
    canDisable,
    enabled: supported && preference,
    reason
  };
}

export function scheduleInputValueMs(value) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function minScheduledAtMs(now = Date.now()) {
  return Math.ceil((now + 60_000) / 60_000) * 60_000;
}

export function maxScheduledAtMs(now = Date.now()) {
  return now + 24 * 60 * 60 * 1000;
}

export function buildSchedulePresets() {
  return [
    { label: "+15 分钟", resolve: () => Math.ceil((Date.now() + 15 * 60_000) / 60_000) * 60_000 },
    { label: "+1 小时", resolve: () => Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000 },
    { label: "+3 小时", resolve: () => Math.ceil((Date.now() + 180 * 60_000) / 60_000) * 60_000 },
    {
      label: "明天 09:00",
      resolve: () => {
        const next = new Date();
        next.setDate(next.getDate() + 1);
        next.setHours(9, 0, 0, 0);
        return next.getTime();
      }
    }
  ];
}

export function readSlashQuery(prompt) {
  if (!prompt || prompt.selectionStart !== prompt.selectionEnd) return null;
  const text = prompt.value.slice(0, prompt.selectionStart);
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(text);
  return match
    ? { query: match[1].toLowerCase(), start: prompt.selectionStart - match[1].length - 1, end: prompt.selectionStart }
    : null;
}

export function parseGoalPrefix(value, backend = "codex") {
  // Antigravity 原生仅识别精确 `/goal`（允许前导空白与后端 trim 规则保持一致），不把 `/gooal` 当作目标前缀；
  // Codex/Claude 保留 `/gooal` 容错前缀。
  const pattern = backend === "antigravity" ? /^\s*(\/goal)(?=\s|$)\s*/i : /^(\/go+al)(?=\s|$)\s*/i;
  const match = pattern.exec(String(value ?? ""));
  if (!match) return null;
  const tokenEnd = match[0].indexOf(match[1]) + match[1].length;
  return { start: 0, end: match[0].length, tokenEnd };
}

export function resolveTypedGoalPrefix(text, {
  backend = "codex",
  backendGoalReady = true,
  selectedSkills = [],
  unsupportedGoalControl = null
} = {}) {
  if (!backendGoalReady) return null;
  if (backend === "antigravity" && typeof unsupportedGoalControl === "function" && unsupportedGoalControl(text)) {
    return null;
  }
  const raw = parseGoalPrefix(text, backend);
  if (!raw) return null;
  if (Array.isArray(selectedSkills) && selectedSkills.some(skill => (skill._offset ?? 0) < raw.tokenEnd)) {
    return null;
  }
  return { start: raw.start, end: raw.end, tokenEnd: raw.tokenEnd };
}

export function resolveSessionSkillContext(threadId, backend, instanceId) {
  const baseScope = `thread:${threadId}`;
  const basePayload = { threadId };
  if (backend !== "claude" && backend !== "antigravity") {
    return { scope: baseScope, payload: basePayload };
  }
  if (!instanceId) return null;
  return {
    scope: `${backend}:${instanceId}:${baseScope}`,
    payload: { ...basePayload, backend, instanceId }
  };
}

export function resolveSessionSkillList(scope, {
  skillScope = "",
  skillChoices = [],
  skillCatalogs = null,
  globalSkillChoices = [],
  skillScopeKey = value => value
} = {}) {
  if (!scope) return Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
  if (skillScope === scope && Array.isArray(skillChoices) && skillChoices.length) return skillChoices;
  const record = skillCatalogs?.get?.(skillScopeKey(scope));
  if (record && Array.isArray(record.data)) {
    if (["claude", "antigravity"].includes(record.backend)) return record.data;
    const allowedGlobals = Array.isArray(record.globalPaths) ? new Set(record.globalPaths) : null;
    const globals = Array.isArray(globalSkillChoices)
      ? (allowedGlobals ? globalSkillChoices.filter(skill => allowedGlobals.has(skill.path)) : globalSkillChoices)
      : [];
    return [...globals, ...record.data];
  }
  if (scope.startsWith("claude:") || scope.startsWith("antigravity:")) return [];
  return Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
}

export function classifyInlineSendFailure(action, threadId, error) {
  const code = Number.isSafeInteger(error?.code) ? error.code : null;
  const msg = typeof error?.message === "string" ? error.message : "";
  const isLocalPolicyReject = code === 403 && /只读|暂存|远程|未开启|已关闭|不支持|无权/u.test(msg);
  const inline = action === "send" && !!threadId && !isLocalPolicyReject && (
    [401, 402, 403, 500, 502, 503, 504].includes(code)
    || /authentication|unauthorized|forbidden|not\s+logged\s+in|subscription_required|billing|credit\s+balance|unsupported_country_region_territory|exited\s+with\s+code|未登录|登录已过期|鉴权|余额不足|订阅受限|进程已退出|启动失败|历史读取器|尚未投递/iu.test(msg)
  );
  return { inline, code, message: msg };
}

// 用户要求全部模型菜单（含主输入区、侧边会话、设置及任务）统一最小宽度 250px、最大 350px，
// 按内容自适应并保留视口两侧 8px 安全边距。
export function fitFloatingModelMenu(menu, anchor) {
  if (!anchor || !menu || menu.hidden) return;
  const viewport = window.visualViewport;
  const top = viewport?.offsetTop || 0, left = viewport?.offsetLeft || 0;
  const width = viewport?.width || window.innerWidth, height = viewport?.height || window.innerHeight;
  const box = anchor.getBoundingClientRect(), gap = 4, padding = 8;
  const above = Math.max(0, box.top - top - gap - padding);
  const below = Math.max(0, top + height - box.bottom - gap - padding);
  const limit = Math.min(560, height * .8, Math.max(above, below));
  const availableWidth = Math.max(0, width - padding * 2);
  menu.style.width = "max-content";
  menu.style.minWidth = `${Math.min(MODEL_MENU_MIN_WIDTH, availableWidth)}px`;
  menu.style.maxWidth = `${Math.min(MODEL_MENU_MAX_WIDTH, availableWidth)}px`;
  menu.style.maxHeight = `${limit}px`;
  menu.querySelector?.(".effort-options")?.style.setProperty("max-height", `${Math.max(0, (limit - 80) * .45)}px`);
  const upwards = below < menu.getBoundingClientRect().height && above > below;
  const available = Math.min(560, height * .8, upwards ? above : below);
  menu.style.maxHeight = `${available}px`;
  menu.querySelector?.(".effort-options")?.style.setProperty("max-height", `${Math.max(0, (available - 80) * .45)}px`);
  const actual = menu.getBoundingClientRect();
  menu.style.left = `${menuHorizontalLeft(box, actual.width, { left, width }, padding)}px`;
  menu.style.top = `${upwards ? box.top - gap - actual.height : box.bottom + gap}px`;
  menu.dataset.direction = upwards ? "up" : "down";
}

// 审批区与主/侧输入区共享的避让与顶部约束计算：
// 问答卡贴在输入栏上方可直接覆盖排队/目标等附属信息，普通权限审批仍避让这些内容。
export function fitFloatingApprovalArea(root, { containerTop = 0, clearWhenEmpty = false } = {}) {
  if (!root || root.isConnected === false || !root.childElementCount) {
    if (clearWhenEmpty && root) {
      root.style.removeProperty?.("--approval-available-height");
      root.style.removeProperty?.("--approval-lift");
    }
    return;
  }
  const anchor = root.parentElement;
  if (!anchor) return;
  const viewport = window.visualViewport, padding = 8, gap = 8;
  const viewportTop = viewport?.offsetTop || 0, height = viewport?.height || window.innerHeight;
  const top = Math.max(viewportTop, containerTop || 0);
  const anchorBottom = anchor.getBoundingClientRect().top - gap;
  let contentBottom = anchorBottom;
  if (!root.querySelector(".question-card")) {
    for (let previous = anchor.previousElementSibling; previous; previous = previous.previousElementSibling) {
      if (previous.hidden) continue;
      const box = previous.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) contentBottom = Math.min(contentBottom, box.top - gap);
    }
  }
  const bottom = Math.min(contentBottom, viewportTop + height - padding);
  root.style.removeProperty?.("max-height");
  root.style.setProperty("--approval-available-height", `${Math.max(0, bottom - top - padding)}px`);
  root.style.setProperty("--approval-lift", `${Math.max(0, anchorBottom - bottom)}px`);
}

export function buildComposerAddMenuOptions({
  readOnly = false,
  inlineDescriptions = false,
  scheduledSupported = false,
  scheduledDisabled = null,
  selectedScheduledAt = null,
  scheduledLabel = "",
  onOpenSchedule = null,
  compactSupported = false,
  compactUsageText = "",
  compactDisabled = false,
  onTriggerCompaction = null,
  goalSupported = false,
  selectedGoal = null,
  goalDisabled = false,
  goalDescription = "",
  renderGoalIcon = null,
  onToggleGoal = null,
  localFilesSupported = false,
  localFilesDisabled = false,
  onChooseLocalFiles = null,
  imagesDisabled = false,
  onChooseImages = null
} = {}) {
  // 用户指定左侧“+”菜单从上到下为定时发送、压缩、目标、文件和文件夹、图片；本机文件入口仍仅在支持原生选择器的独立客户端显示。
  const options = [];
  const schedDisabled = scheduledDisabled != null ? Boolean(scheduledDisabled) : readOnly;
  if (scheduledSupported) {
    options.push(inlineDescriptions ? {
      value: "scheduled",
      label: "定时发送",
      icon: "recent",
      // 用户要求定时发送的说明与“目标”一致，紧跟名称同行显示；未设置与已选时间都复用公共菜单排列。
      description: selectedScheduledAt ? scheduledLabel : "设置未来 24 小时内的发送时间",
      descriptionPlacement: "inline",
      disabled: schedDisabled,
      action: () => onOpenSchedule?.()
    } : {
      value: "schedule",
      label: selectedScheduledAt ? `修改定时发送（${scheduledLabel}）` : "定时发送",
      icon: "recent",
      disabled: schedDisabled,
      action: () => onOpenSchedule?.()
    });
  }
  if (compactSupported) {
    options.push(inlineDescriptions ? {
      value: "compact",
      label: "压缩",
      icon: "compactContext",
      // 用户要求“＋”中的压缩与目标保留同行说明，其字号和图标仍由公共菜单统一计算。
      description: compactUsageText,
      descriptionPlacement: "inline",
      disabled: readOnly || compactDisabled,
      action: () => onTriggerCompaction?.()
    } : {
      value: "compact",
      label: `压缩上下文${compactUsageText}`,
      icon: "compactContext",
      disabled: readOnly || compactDisabled,
      action: () => onTriggerCompaction?.()
    });
  }
  if (goalSupported) {
    options.push(inlineDescriptions ? {
      value: "goal",
      label: "目标",
      icon: "target",
      description: goalDescription || "设置要持续追求的目标",
      descriptionPlacement: "inline",
      disabled: readOnly || goalDisabled,
      action: () => onToggleGoal?.()
    } : {
      value: "goal",
      label: selectedGoal ? "取消目标模式" : "目标模式",
      renderIcon: () => renderGoalIcon?.(),
      disabled: readOnly || goalDisabled,
      action: () => onToggleGoal?.()
    });
  }
  if (localFilesSupported) {
    options.push(inlineDescriptions ? {
      value: "files",
      label: "文件和文件夹",
      icon: "folderClosed",
      disabled: readOnly || localFilesDisabled,
      // 用户要求点击一级菜单直接打开系统选择窗口，文件和文件夹无需先选类型。
      action: () => onChooseLocalFiles?.()
    } : {
      value: "files",
      label: "添加文件或文件夹",
      icon: "folderClosed",
      separatorBefore: options.length > 0,
      disabled: readOnly || localFilesDisabled,
      action: () => onChooseLocalFiles?.()
    });
  }
  options.push(inlineDescriptions ? {
    value: "images",
    label: "图片",
    icon: "image",
    disabled: readOnly || imagesDisabled,
    action: () => onChooseImages?.()
  } : {
    value: "images",
    label: "添加图片",
    icon: "image",
    separatorBefore: !localFilesSupported && options.length > 0,
    disabled: readOnly || imagesDisabled,
    action: () => onChooseImages?.()
  });
  return options;
}
