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
  return raw.filter(item => {
    const value = typeof item?.reasoningEffort === "string" ? item.reasoningEffort.trim().toLowerCase() : "";
    return Boolean(value) && value !== "minimal";
  });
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

// 用户要求对齐 Codex App 的 `/` 多词与连写搜索行为（UI-006）：
// - 允许单行普通空格（如 `/open item`）与连写名称（如 `/openItem`、`/openitem`）；
// - 禁止 `/` 后首字符为空白（屏蔽 `/ `、`1 / 2`）、连续双空格、额外 `/`、换行、标点及超长正文；
// - 通过 minStart 在光标前最后一个内联标签处截断，防止跨 Skill/目标/定时标签误匹配前文 `/`。
// 同步核对：session-menu-controller.js 的抑制状态与 skill-catalog.js / goal/state.js 的命令匹配。
const SLASH_QUERY_PATTERN = /(?:^|\s)\/(?:([\p{L}\p{N}\p{M}.:_\\-]+(?: [\p{L}\p{N}\p{M}.:_\\-]+)* ?))?$/u;
const SLASH_QUERY_MAX_LENGTH = 80;
const SLASH_QUERY_MAX_WORDS = 8;
const SLASH_SEPARATOR_RE = /[\s_:\-+.\/\\]+/u;
const SLASH_TOKEN_SPLIT_RE = /[\s_:\-+.\/\\]+/gu;

export function readSlashQuery(prompt, { minStart = 0 } = {}) {
  if (!prompt || prompt.selectionStart !== prompt.selectionEnd) return null;
  const cursor = Number.isInteger(prompt.selectionStart) ? prompt.selectionStart : 0;
  const value = String(prompt.value ?? "");
  const boundary = Math.min(cursor, Math.max(0, Number.isFinite(minStart) ? minStart : 0));
  const text = value.slice(boundary, cursor);
  const match = SLASH_QUERY_PATTERN.exec(text);
  if (!match) return null;
  const raw = match[1] ?? "";
  if (raw.length > SLASH_QUERY_MAX_LENGTH) return null;
  const trimmed = raw.trim();
  const words = trimmed ? trimmed.split(" ") : [];
  if (words.length > SLASH_QUERY_MAX_WORDS) return null;
  return {
    query: trimmed.toLowerCase(),
    raw,
    hasTrailingSpace: raw.length > 0 && raw.endsWith(" "),
    start: cursor - raw.length - 1,
    end: cursor
  };
}

export function tokenizeSlashText(text) {
  const source = String(text ?? "").trim();
  if (!source) return [];
  const withCamelBreaks = source
    .replace(/([\p{Ll}\p{Nd}])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2");
  return withCamelBreaks
    .toLowerCase()
    .split(SLASH_TOKEN_SPLIT_RE)
    .filter(Boolean);
}

export function compactSlashText(text) {
  return tokenizeSlashText(text).join("");
}

function isSlashWordStart(text, index) {
  if (index < 0 || index >= text.length) return false;
  const ch = text[index];
  if (SLASH_SEPARATOR_RE.test(ch)) return false;
  if (index === 0) return true;
  const prev = text[index - 1];
  if (SLASH_SEPARATOR_RE.test(prev)) return true;
  const isUpper = ch >= "A" && ch <= "Z";
  const isLower = ch >= "a" && ch <= "z";
  const isDigit = ch >= "0" && ch <= "9";
  const prevUpper = prev >= "A" && prev <= "Z";
  const prevLower = prev >= "a" && prev <= "z";
  const prevDigit = prev >= "0" && prev <= "9";
  if (isUpper) {
    if (!prevUpper) return true;
    const next = text[index + 1] || "";
    return next >= "a" && next <= "z";
  }
  if (isDigit) return !prevDigit;
  if (isLower) return prevDigit || (!prevLower && !prevUpper);
  return true;
}

function scoreOrderedTokenPrefixMatch(targetTokens, queryTokens) {
  if (!targetTokens.length || !queryTokens.length || queryTokens.length > targetTokens.length) return 0;
  let best = 0;
  const search = (qi, ti, firstIdx, skipped, exactCount) => {
    if (qi === queryTokens.length) {
      const score = 28000
        + (firstIdx === 0 ? 4000 : 0)
        - firstIdx * 100
        - skipped * 400
        + exactCount * 200;
      if (score > best) best = score;
      return;
    }
    const remaining = queryTokens.length - qi;
    const qToken = queryTokens[qi];
    for (let idx = ti; idx <= targetTokens.length - remaining; idx++) {
      const tToken = targetTokens[idx];
      if (!tToken.startsWith(qToken)) continue;
      const nextFirst = firstIdx < 0 ? idx : firstIdx;
      const nextSkipped = firstIdx < 0 ? 0 : skipped + (idx - ti);
      const nextExact = exactCount + (tToken === qToken ? 1 : 0);
      search(qi + 1, idx + 1, nextFirst, nextSkipped, nextExact);
      if (firstIdx >= 0 && idx === ti) break;
    }
  };
  search(0, 0, -1, 0, 0);
  return best;
}

function scoreAcronymTokenMatch(targetTokens, qCompact) {
  // 对齐 Codex App `MinusculeMatcher` 词首跳跃规则：只允许从每个目标词词首匹配前缀（支持 `/oi`、`/cr`、`/opit`），
  // 禁止在单词内部跨字符随意匹配造成垃圾误命中。
  if (!targetTokens.length || qCompact.length < 2 || qCompact.length > 24 || targetTokens.length < 2) return 0;
  const memo = new Map();
  const solve = (qi, ti, started) => {
    if (qi === qCompact.length) return { score: 0, fragments: 0, skipped: 0, firstIdx: -1 };
    if (ti >= targetTokens.length) return null;
    const key = `${qi}:${ti}:${started ? 1 : 0}`;
    if (memo.has(key)) return memo.get(key);
    let best = null;
    const token = targetTokens[ti];
    const skipRes = solve(qi, ti + 1, started);
    if (skipRes) {
      best = {
        score: skipRes.score - (started ? 300 : 0),
        fragments: skipRes.fragments,
        skipped: skipRes.skipped + (started ? 1 : 0),
        firstIdx: skipRes.firstIdx
      };
    }
    const maxLen = Math.min(token.length, qCompact.length - qi);
    for (let len = 1; len <= maxLen; len++) {
      if (token[len - 1] !== qCompact[qi + len - 1]) break;
      const sub = solve(qi + len, ti + 1, true);
      if (!sub) continue;
      const firstIdx = started ? sub.firstIdx : ti;
      const candScore = (len === token.length ? 150 : 0) - 50 + sub.score;
      const cand = {
        score: candScore,
        fragments: 1 + sub.fragments,
        skipped: sub.skipped,
        firstIdx
      };
      if (!best || cand.score > best.score) best = cand;
    }
    memo.set(key, best);
    return best;
  };
  const res = solve(0, 0, false);
  if (!res || res.fragments < 2) return 0;
  const firstIdx = res.firstIdx >= 0 ? res.firstIdx : 0;
  return Math.max(1, 22000 + (firstIdx === 0 ? 3000 : 0) - firstIdx * 100 + res.score);
}

export function scoreSlashField(target, rawQuery) {
  const qRaw = String(rawQuery ?? "").trim();
  if (!qRaw) return 1;
  const tRaw = String(target ?? "").trim();
  if (!tRaw) return 0;
  const tLower = tRaw.toLowerCase();
  const qLower = qRaw.toLowerCase().replace(/\s+/g, " ");
  const tTokens = tokenizeSlashText(tRaw);
  const tCompact = tTokens.join("");
  const qTokens = tokenizeSlashText(qRaw);
  const qCompact = qTokens.join("");
  const lenPenalty = Math.min(tRaw.length, 400);

  if (tLower === qLower) return 50000 - lenPenalty;
  if (qCompact && tCompact === qCompact) return 48000 - lenPenalty;
  if (tLower.startsWith(qLower)) return 45000 - lenPenalty;
  if (qCompact && tCompact.startsWith(qCompact)) return 43000 - lenPenalty;

  let best = 0;

  const literalIdx = tLower.indexOf(qLower);
  if (literalIdx >= 0) {
    best = Math.max(best, isSlashWordStart(tRaw, literalIdx)
      ? 38000 - Math.min(literalIdx * 10, 5000) - lenPenalty
      : 12000 - Math.min(literalIdx * 10, 5000) - lenPenalty);
  }
  if (qCompact) {
    const compactIdx = tCompact.indexOf(qCompact);
    if (compactIdx >= 0) {
      let pos = 0, wordIndex = -1;
      for (let i = 0; i < tTokens.length; i++) {
        if (pos === compactIdx) { wordIndex = i; break; }
        pos += tTokens[i].length;
      }
      best = Math.max(best, wordIndex >= 0
        ? 36000 - wordIndex * 50 - lenPenalty
        : 11000 - Math.min(compactIdx * 10, 5000) - lenPenalty);
    }
  }

  if (qTokens.length >= 2) {
    const tokenScore = scoreOrderedTokenPrefixMatch(tTokens, qTokens);
    if (tokenScore > 0) best = Math.max(best, tokenScore - lenPenalty);
  }

  if (qCompact && !/\s/.test(qRaw)) {
    const acronymScore = scoreAcronymTokenMatch(tTokens, qCompact);
    if (acronymScore > 0) best = Math.max(best, acronymScore - lenPenalty);
  }

  return best;
}

export function scoreSlashDescription(description, rawQuery) {
  const qLower = String(rawQuery ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!qLower) return 1;
  const dLower = String(description ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  if (!dLower) return 0;
  const idx = dLower.indexOf(qLower);
  if (idx < 0) return 0;
  // 描述仅做连续子串低分兜底（< 2000），避免长描述抢占名称匹配结果。
  return 1000 + (idx === 0 ? 200 : 0) - Math.min(idx, 500);
}

export function scoreSlashCandidate(rawQuery, { names = [], description = "" } = {}) {
  const q = String(rawQuery ?? "").trim();
  if (!q) return 1;
  let best = 0;
  for (const name of names) {
    if (!name) continue;
    const score = scoreSlashField(name, q);
    if (score > best) best = score;
  }
  if (best > 0) return best;
  return scoreSlashDescription(description, q);
}

// 对齐 Codex App `dismissedMatch`（Esc 抑制 + 退格恢复）与 Elves Claude/Antigravity 插入 `/<command> ` 防复弹保护。
export function evaluateSlashSuppression(suppressed, query, { promptText = "", scope = "" } = {}) {
  if (!suppressed) return { nextSuppressed: null, blocked: false };
  if (suppressed.scope != null && suppressed.scope !== scope) {
    return { nextSuppressed: null, blocked: false };
  }
  if (suppressed.reason === "committed") {
    const text = String(promptText ?? "");
    const prefix = String(suppressed.prefix ?? "");
    if (!prefix || !text.slice(suppressed.start).startsWith(prefix)) {
      return { nextSuppressed: null, blocked: false };
    }
    const blocked = !!query && query.start === suppressed.start;
    return { nextSuppressed: suppressed, blocked };
  }
  if (suppressed.reason === "escaped") {
    if (!query || query.start !== suppressed.start) {
      return { nextSuppressed: null, blocked: false };
    }
    const currentRaw = String(query.raw ?? query.query ?? "").toLowerCase();
    const dismissedRaw = String(suppressed.queryRaw ?? "").toLowerCase();
    if (!currentRaw.startsWith(dismissedRaw)) {
      return { nextSuppressed: null, blocked: false };
    }
    return { nextSuppressed: suppressed, blocked: true };
  }
  return { nextSuppressed: null, blocked: false };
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
