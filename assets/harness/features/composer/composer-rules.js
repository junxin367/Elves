// 主会话与多实例会话输入区共享的纯业务规则与浮层几何算法（单一权威源）：
// 仅依赖 ui/ 常量与定位辅助，不读取全局 DOM #id 或模块单例状态，
// 供 model-choice.js / scheduled-message.js / composer-menus.js 与 session-composer 系列复用。

import {
  COMMAND_SKILL_NAME_RE, SKILL_MD_PATH_RE, canonicalSkillPathKey, commandSkillBackendFromPath,
  decodeLocalSkillUri, isCommandSkillPath, isOpenableSkillPath, normalizeSkillFilePath
} from "../../skill-path.js";
import {
  canScheduleMessage,
  canStartGoal,
  canSteerRunningTurn,
  evaluateComposerGuards
} from "../../core/action-guards.js";
import { MODEL_MENU_MAX_WIDTH, MODEL_MENU_MIN_WIDTH } from "../../ui/menu-parts.js";
import { menuHorizontalLeft } from "../../ui/position.js";
import { parseFileMentionPath } from "./file-mentions.js";
import { isInlineQuoteCandidate, normalizeQuoteInput } from "../quotes/model.js";

export { canonicalSkillPathKey, isOpenableSkillPath, normalizeSkillFilePath };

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
  return !!objective && !!status && status !== "complete" && status !== "completed";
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
    && thread?.sideThreadExpired !== true
    && !(thread?.ephemeral !== false && thread?.sideIdleReleased === true);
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
/**
 * @param {string} modelId
 * @param {{
 *   fastModelAliases?: { [key: string]: string } | null,
 *   modelsList?: Array<{ id?: string, requestModel?: string, request_model?: string, model?: string }>,
 *   lookupModel?: ((id: string) => { id?: string, requestModel?: string, request_model?: string, model?: string } | null | undefined) | null
 * }} [options]
 * @returns {string}
 */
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

/**
 * @param {{
 *   modelSupported?: boolean,
 *   directoryReady?: boolean,
 *   availability?: { available?: boolean, reason?: string } | null,
 *   preference?: boolean,
 *   serviceFastMode?: boolean,
 *   modelLoadError?: string
 * }} [options]
 */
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
// - 允许单行普通空格（含 contenteditable 可能生成的 NBSP `\u00A0`）实现多词搜索（如 `/open item`）与连写搜索（如 `/openItem`、`/openitem`）；
// - 禁止 `/` 后首字符为空白（屏蔽 `/ `、`1 / 2`）、连续双空格、额外 `/`、换行、标点及超长正文；
// - 固定上限：查询长度 ≤ 80 字符（覆盖长命名空间技能名，屏蔽普通正文）、词数 ≤ 8 词、词首缩写 DP 长度 ≤ 24 字符；
// - 名称命中最低分 ≥ 2000，描述连续子串兜底分 < 2000，保证描述绝不抢占名称命中排名；
// - 通过 minStart 在光标前最后一个内联标签处截断，防止跨 Skill/目标/定时标签误匹配前文 `/`。
// 同步核对：prompt-editor.js（promptSlashSegmentStart / promptSlashSnapshot）、session-menu-controller.js（抑制状态与渲染）、skill-catalog.js 与 goal/state.js（共享内置命令别名）。
const SLASH_QUERY_BODY_SOURCE = "\\/(?:([\\p{L}\\p{N}\\p{M}.:_\\\\+-]+(?: [\\p{L}\\p{N}\\p{M}.:_\\\\+-]+)* ?))?$";
const SLASH_QUERY_PATTERN_BOUNDARY = new RegExp(`(?:^|\\s)${SLASH_QUERY_BODY_SOURCE}`, "u");
const SLASH_QUERY_PATTERN_MID = new RegExp(`\\s${SLASH_QUERY_BODY_SOURCE}`, "u");
const SLASH_QUERY_MAX_LENGTH = 80;
const SLASH_QUERY_MAX_WORDS = 8;
const SLASH_ACRONYM_MAX_LENGTH = 24;
const SLASH_DP_MAX_TOKENS = 128;
const SLASH_NAME_MIN_SCORE = 2000;
const SLASH_COMMITTED_LIMIT = 16;
const SLASH_COMMITTED_MAX_POSITIONS = 256;
const SLASH_SEPARATOR_RE = /[\s_:\-+.\/\\]+/u;
const SLASH_TOKEN_SPLIT_RE = /[\s_:\-+.\/\\]+/gu;
// 前导符号、连续多符号或尾部 `+`（如 `/c++`、`/-o`、`/o---`、`/open...`、`/+open`）必须走字面匹配，
// 防止符号剥离后退化为单字母进而经紧凑/词首规则误命中无关 Skill；单次词间分隔符与输入中途的单尾连字符/冒号不受影响。
const SLASH_LITERAL_ONLY_SYMBOL_RE = /^[_:\-+.\/\\]|[_:\-+.\/\\]{2}|\+$/u;
const SLASH_UPPER_RE = /\p{Lu}/u;
const SLASH_LOWER_RE = /\p{Ll}/u;
const SLASH_DIGIT_RE = /\p{Nd}/u;
const SLASH_OTHER_LETTER_RE = /\p{Lo}/u;
const SLASH_MARK_RE = /\p{M}/u;

// 用户要求（2026-12-07）：统一去除输入区 `/fork` 分支到新聊天命令，各实例仅保留回复下方 `⋯ → 分支到新聊天` 入口。
export const SLASH_COMMAND_ALIASES = Object.freeze({
  compact: Object.freeze(["压缩", "compact", "context", "上下文"]),
  goal: Object.freeze(["目标", "goal", "持续追求"]),
  promptOptimize: Object.freeze(["提示词优化", "优化提示词", "prompt-optimize", "optimize"])
});

function normalizeSlashSpaces(text) {
  return String(text ?? "").replace(/\u00A0/g, " ");
}

export function readSlashQuery(prompt, { minStart = 0 } = {}) {
  if (!prompt) return null;
  const rawStart = prompt.selectionStart;
  const rawEnd = prompt.selectionEnd;
  if (rawStart !== rawEnd) return null;
  const value = String(prompt.value ?? "");
  const cursor = Math.min(value.length, Math.max(0, Number.isInteger(rawStart) ? rawStart : 0));
  const boundary = Math.min(cursor, Math.max(0, Number.isFinite(minStart) ? minStart : 0));
  // O(1) 扫描窗口：合法查询最长 80 字符 + `/` + 前导空白 = 82 字符；窗口截断在 boundary 之后时仅允许空白前导。
  const scanStart = Math.max(boundary, cursor - SLASH_QUERY_MAX_LENGTH - 2);
  const text = normalizeSlashSpaces(value.slice(scanStart, cursor));
  const pattern = scanStart === boundary ? SLASH_QUERY_PATTERN_BOUNDARY : SLASH_QUERY_PATTERN_MID;
  const match = pattern.exec(text);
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
  const source = normalizeSlashSpaces(text).normalize("NFC").trim();
  if (!source) return [];
  const withWordBreaks = source
    .replace(/([\p{Ll}\p{Nd}]\p{M}*)([\p{Lu}])/gu, "$1 $2")
    .replace(/((?:[\p{Lu}]\p{M}*)+)([\p{Lu}]\p{M}*[\p{Ll}])/gu, "$1 $2")
    .replace(/(\p{L}\p{M}*)(\p{Nd})/gu, "$1 $2")
    .replace(/(\p{Nd})(\p{L})/gu, "$1 $2")
    .replace(/(\p{Lo}\p{M}*)([\p{Lu}\p{Ll}])/gu, "$1 $2")
    .replace(/([\p{Lu}\p{Ll}]\p{M}*)(\p{Lo})/gu, "$1 $2");
  return withWordBreaks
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
  if (SLASH_SEPARATOR_RE.test(ch) || SLASH_MARK_RE.test(ch)) return false;
  if (index === 0) return true;
  const prev = text[index - 1];
  if (SLASH_SEPARATOR_RE.test(prev)) return true;
  const isUpper = SLASH_UPPER_RE.test(ch);
  const isLower = SLASH_LOWER_RE.test(ch);
  const isDigit = SLASH_DIGIT_RE.test(ch);
  const prevUpper = SLASH_UPPER_RE.test(prev);
  const prevLower = SLASH_LOWER_RE.test(prev);
  const prevDigit = SLASH_DIGIT_RE.test(prev);
  if (isUpper) {
    if (!prevUpper) return true;
    const next = text[index + 1] || "";
    return SLASH_LOWER_RE.test(next);
  }
  if (isDigit) return !prevDigit;
  if (isLower) return !prevLower && !prevUpper;
  if (SLASH_OTHER_LETTER_RE.test(ch)) return !SLASH_OTHER_LETTER_RE.test(prev);
  return true;
}

function scoreOrderedTokenPrefixMatch(targetTokens, queryTokens) {
  const tLen = Math.min(targetTokens.length, SLASH_DP_MAX_TOKENS);
  const qLen = queryTokens.length;
  if (!tLen || !qLen || qLen > tLen) return 0;

  // 优先检查从首词起零跳过连续前缀命中（如 `/op it` 命中 `Open Item View`），使其高于非首词紧凑子串命中（36000）。
  let contiguousScore = 0;
  let contiguous = true;
  let contiguousExact = 0;
  for (let i = 0; i < qLen; i++) {
    if (!targetTokens[i].startsWith(queryTokens[i])) {
      contiguous = false;
      break;
    }
    if (targetTokens[i] === queryTokens[i]) contiguousExact += 1;
  }
  if (contiguous) contiguousScore = 37000 + contiguousExact * 200;

  // O(|Q| * |T|) 自底向上迭代 DP，求全局最优有序多词前缀分，彻底避免超长词列递归栈溢出与错误剪枝。
  const NEG_INF = -1e12;
  let nextRow = new Float64Array(tLen + 1);
  let currRow = new Float64Array(tLen + 1);
  for (let qi = qLen - 1; qi >= 0; qi--) {
    currRow.fill(NEG_INF);
    const qToken = queryTokens[qi];
    const maxTi = tLen - (qLen - qi);
    for (let ti = maxTi; ti >= 0; ti--) {
      let best = NEG_INF;
      const skipVal = ti + 1 <= tLen ? currRow[ti + 1] : NEG_INF;
      if (skipVal > NEG_INF / 2) {
        best = skipVal - (qi > 0 ? 400 : 0);
      }
      const tToken = targetTokens[ti];
      if (tToken.startsWith(qToken)) {
        const sub = nextRow[ti + 1];
        if (sub > NEG_INF / 2) {
          const startBonus = qi === 0 ? ((ti === 0 ? 4000 : 0) - Math.min(ti * 100, 4000)) : 0;
          const exactBonus = tToken === qToken ? 200 : 0;
          const cand = startBonus + exactBonus + sub;
          if (cand >= best) best = cand;
        }
      }
      currRow[ti] = best;
    }
    const swap = nextRow;
    nextRow = currRow;
    currRow = swap;
  }
  const dpDelta = nextRow[0];
  const dpScore = dpDelta > NEG_INF / 2 ? Math.max(SLASH_NAME_MIN_SCORE + 400, 28000 + dpDelta) : 0;
  return Math.max(contiguousScore, dpScore);
}

function scoreAcronymTokenMatch(targetTokens, qCompact) {
  // 对齐 Codex App `MinusculeMatcher` 词首跳跃规则：只允许从每个目标词词首匹配前缀（支持 `/oi`、`/cr`、`/opit`），
  // 禁止在单词内部跨字符随意匹配造成垃圾误命中；使用按词列倒序迭代 DP，零递归且保证全局最优。
  const tLen = Math.min(targetTokens.length, SLASH_DP_MAX_TOKENS);
  const qLen = qCompact.length;
  if (!tLen || qLen < 2 || qLen > SLASH_ACRONYM_MAX_LENGTH || tLen < 2) return 0;
  const NEG_INF = -1e12;
  const stride = (qLen + 1) * 3;
  let nextDp = new Float64Array(stride).fill(NEG_INF);
  let currDp = new Float64Array(stride);
  nextDp[qLen * 3 + 2] = 0;

  for (let ti = tLen - 1; ti >= 0; ti--) {
    currDp.fill(NEG_INF);
    currDp[qLen * 3 + 2] = 0;
    const token = targetTokens[ti];
    for (let qi = 0; qi < qLen; qi++) {
      const maxLen = Math.min(token.length, qLen - qi);
      for (let fragState = 0; fragState < 3; fragState++) {
        let best = NEG_INF;
        const skipVal = nextDp[qi * 3 + fragState];
        if (skipVal > NEG_INF / 2) {
          best = skipVal - (fragState > 0 ? 300 : 0);
        }
        const startBonus = fragState === 0 ? ((ti === 0 ? 3000 : 0) - Math.min(ti * 100, 3000)) : 0;
        const nextFrag = fragState < 2 ? fragState + 1 : 2;
        for (let len = 1; len <= maxLen; len++) {
          if (token[len - 1] !== qCompact[qi + len - 1]) break;
          const sub = nextDp[(qi + len) * 3 + nextFrag];
          if (sub <= NEG_INF / 2) continue;
          const cand = startBonus + (len === token.length ? 150 : 0) - 50 + sub;
          // 平局时优先选择更靠前词首（>= 覆盖后方 skip 分支）
          if (cand >= best) best = cand;
        }
        currDp[qi * 3 + fragState] = best;
      }
    }
    const swap = nextDp;
    nextDp = currDp;
    currDp = swap;
  }

  const res = nextDp[0];
  if (res <= NEG_INF / 2) return 0;
  return Math.max(SLASH_NAME_MIN_SCORE + 400, 22000 + res);
}

export function scoreSlashField(target, rawQuery) {
  const qRaw = normalizeSlashSpaces(rawQuery).normalize("NFC").trim();
  if (!qRaw) return 1;
  const tRaw = normalizeSlashSpaces(target).normalize("NFC").trim();
  if (!tRaw) return 0;
  const tLower = tRaw.toLowerCase();
  const qLower = qRaw.toLowerCase().replace(/\s+/g, " ");
  const tTokens = tokenizeSlashText(tRaw);
  const tCompact = tTokens.join("");
  const qTokens = tokenizeSlashText(qRaw);
  const qCompact = qTokens.join("");
  const literalOnly = SLASH_LITERAL_ONLY_SYMBOL_RE.test(qRaw);
  const lenPenalty = Math.min(tRaw.length, 400);

  if (tLower === qLower) return 50000 - lenPenalty;
  if (!literalOnly && qCompact && tCompact === qCompact) return 48000 - lenPenalty;
  if (tLower.startsWith(qLower)) return 45000 - lenPenalty;
  if (!literalOnly && qCompact && tCompact.startsWith(qCompact)) return 43000 - lenPenalty;

  // 纯分隔符查询（不含任何字母/数字，如 `/-`、`/.`）只做精确与前缀命中，避免匹配全部含连字符或句号条目。
  if (!qCompact) return 0;

  let best = 0;

  // 若字符小写化导致长度变化（如土耳其字母 `İ` -> `i\u0307`），改为基于 `tLower` 判定词界，防止索引偏移错位。
  const wordStartSource = tLower.length === tRaw.length ? tRaw : tLower;
  let firstLiteralIdx = -1;
  let wordStartLiteralIdx = -1;
  for (let from = 0; from <= tLower.length - qLower.length;) {
    const idx = tLower.indexOf(qLower, from);
    if (idx < 0) break;
    if (firstLiteralIdx < 0) firstLiteralIdx = idx;
    if (isSlashWordStart(wordStartSource, idx)) {
      wordStartLiteralIdx = idx;
      break;
    }
    from = idx + 1;
  }
  if (wordStartLiteralIdx >= 0) {
    best = Math.max(best, 38000 - Math.min(wordStartLiteralIdx * 10, 5000) - lenPenalty);
  } else if (firstLiteralIdx >= 0) {
    best = Math.max(best, 12000 - Math.min(firstLiteralIdx * 10, 5000) - lenPenalty);
  }

  if (literalOnly) {
    return best > 0 ? Math.max(SLASH_NAME_MIN_SCORE, best) : 0;
  }

  const tokenIndexByCompactPos = new Map();
  let compactPos = 0;
  for (let i = 0; i < tTokens.length; i++) {
    tokenIndexByCompactPos.set(compactPos, i);
    compactPos += tTokens[i].length;
  }
  let firstCompactIdx = -1;
  let wordStartIndex = -1;
  for (let from = 0; from <= tCompact.length - qCompact.length;) {
    const idx = tCompact.indexOf(qCompact, from);
    if (idx < 0) break;
    if (firstCompactIdx < 0) firstCompactIdx = idx;
    if (tokenIndexByCompactPos.has(idx)) {
      wordStartIndex = tokenIndexByCompactPos.get(idx);
      break;
    }
    from = idx + 1;
  }
  if (wordStartIndex >= 0) {
    best = Math.max(best, 36000 - Math.min(wordStartIndex * 50, 5000) - lenPenalty);
  } else if (firstCompactIdx >= 0) {
    best = Math.max(best, 11000 - Math.min(firstCompactIdx * 10, 5000) - lenPenalty);
  }

  if (qTokens.length >= 2) {
    const tokenScore = scoreOrderedTokenPrefixMatch(tTokens, qTokens);
    if (tokenScore > 0) best = Math.max(best, Math.max(SLASH_NAME_MIN_SCORE, tokenScore - lenPenalty));
  }

  if (!/\s/.test(qRaw)) {
    const acronymScore = scoreAcronymTokenMatch(tTokens, qCompact);
    if (acronymScore > 0) best = Math.max(best, Math.max(SLASH_NAME_MIN_SCORE, acronymScore - lenPenalty));
  }

  return best > 0 ? Math.max(SLASH_NAME_MIN_SCORE, best) : 0;
}

export function scoreSlashDescription(description, rawQuery) {
  const qNormalized = normalizeSlashSpaces(rawQuery).normalize("NFC").trim();
  const qLower = qNormalized.toLowerCase().replace(/\s+/g, " ");
  if (!qLower) return 1;
  if (!compactSlashText(qNormalized)) return 0;
  const dLower = normalizeSlashSpaces(description).normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
  if (!dLower) return 0;
  const idx = dLower.indexOf(qLower);
  if (idx < 0) return 0;
  // 描述仅做连续子串低分兜底（< 2000），避免长描述抢占名称匹配结果。
  return 1000 + (idx === 0 ? 200 : 0) - Math.min(idx, 500);
}

// 名称字段命中保底 >= 2000，仅当全部名称均未命中时再回落描述连续子串兜底（< 2000）。
export function scoreSlashCandidate(rawQuery, { names = [], description = "" } = {}) {
  const q = normalizeSlashSpaces(rawQuery).trim();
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

/**
 * @param {string} text
 * @param {number} index
 * @param {{ has?: (value: number) => boolean } | null} [boundaryOffsets]
 * @returns {boolean}
 */
function isSlashBoundaryAt(text, index, boundaryOffsets = null) {
  if (index === 0) return true;
  if (index < 0 || index > text.length) return false;
  if (/\s/.test(text[index - 1])) return true;
  // 非空白正文紧接内联标签（Skill/目标/定时）后起 `/` 时，DOM 文本中标签宽度为 0，由 boundaryOffsets 补足真实起界。
  return typeof boundaryOffsets?.has === "function" && boundaryOffsets.has(index);
}

/**
 * @param {string} text
 * @param {string} prefix
 * @param {{ has?: (value: number) => boolean } | null} [boundaryOffsets]
 * @returns {number[]}
 */
function locateAllSlashPrefixes(text, prefix, boundaryOffsets = null) {
  const positions = [];
  if (!prefix) return positions;
  for (let from = 0; from <= text.length - prefix.length && positions.length < SLASH_COMMITTED_MAX_POSITIONS;) {
    const idx = text.indexOf(prefix, from);
    if (idx < 0) break;
    if (isSlashBoundaryAt(text, idx, boundaryOffsets)) positions.push(idx);
    from = idx + 1;
  }
  return positions;
}

function assignOrderPreservingMinCost(rows, cols, costFn) {
  const rLen = rows.length;
  const cLen = cols.length;
  if (!rLen || !cLen || rLen > cLen) return [];
  const INF = 1e15;
  const dp = Array.from({ length: rLen + 1 }, () => new Float64Array(cLen + 1).fill(INF));
  const take = Array.from({ length: rLen + 1 }, () => new Uint8Array(cLen + 1));
  for (let c = 0; c <= cLen; c++) dp[0][c] = 0;
  for (let r = 1; r <= rLen; r++) {
    const maxC = cLen - (rLen - r);
    for (let c = r; c <= maxC; c++) {
      const skipCost = c > r ? dp[r][c - 1] : INF;
      const matchCost = dp[r - 1][c - 1] + costFn(rows[r - 1], cols[c - 1]);
      if (matchCost < skipCost) {
        dp[r][c] = matchCost;
        take[r][c] = 1;
      } else {
        dp[r][c] = skipCost;
      }
    }
  }
  const pairs = [];
  let r = rLen;
  let c = cLen;
  while (r > 0 && c > 0) {
    if (take[r][c]) {
      pairs.push([r - 1, c - 1]);
      r -= 1;
      c -= 1;
    } else {
      c -= 1;
    }
  }
  pairs.reverse();
  return pairs;
}

/**
 * @param {any[]} entries
 * @param {any} query
 * @param {string} normalizedText
 * @param {{ has?: (value: number) => boolean } | null} [boundaryOffsets]
 */
function evaluateCommittedList(entries, query, normalizedText, boundaryOffsets = null) {
  const groups = new Map();
  for (const entry of entries) {
    const prefix = normalizeSlashSpaces(entry?.prefix ?? "");
    if (!prefix) continue;
    let bucket = groups.get(prefix);
    if (!bucket) {
      bucket = [];
      groups.set(prefix, bucket);
    }
    bucket.push(entry);
  }
  const nextCommitted = [];
  let blocked = false;
  for (const [prefix, rawGroup] of groups) {
    const positions = locateAllSlashPrefixes(normalizedText, prefix, boundaryOffsets);
    if (!positions.length) continue;
    // 同 prefix 的多条已提交命令按原 start 升序做 1-to-1 保序最小偏移配对，避免前文大段粘贴或删除时多条命令碰撞丢弃。
    const ordered = rawGroup
      .map((entry, idx) => ({ entry, idx, start: Number.isInteger(entry.start) ? entry.start : 0 }))
      .sort((a, b) => a.start - b.start || a.idx - b.idx);
    const deduped = [];
    for (const item of ordered) {
      if (deduped.length && deduped[deduped.length - 1].start === item.start) {
        deduped[deduped.length - 1] = item;
      } else {
        deduped.push(item);
      }
    }
    const matched = [];
    if (deduped.length <= positions.length) {
      const pairs = assignOrderPreservingMinCost(deduped, positions, (item, pos) => Math.abs(pos - item.start));
      for (const [entryIdx, posIdx] of pairs) {
        matched.push({ entry: deduped[entryIdx].entry, activeStart: positions[posIdx] });
      }
    } else {
      const pairs = assignOrderPreservingMinCost(positions, deduped, (pos, item) => Math.abs(pos - item.start));
      for (const [posIdx, entryIdx] of pairs) {
        matched.push({ entry: deduped[entryIdx].entry, activeStart: positions[posIdx] });
      }
    }
    for (const { entry, activeStart } of matched) {
      const nextEntry = activeStart === entry.start ? entry : { ...entry, start: activeStart };
      nextCommitted.push(nextEntry);
      // 光标位于已提交命令尾空格及之后才抑制；光标移回命令名内部（query.end < activeStart + prefix.length）时允许重新联想修改。
      if (query && query.start === activeStart && query.end >= activeStart + prefix.length) {
        blocked = true;
      }
    }
  }
  return { nextCommitted, blocked };
}

function caseInsensitivePrefixLength(text, start, expectedLower) {
  if (start < 0 || start > text.length) return -1;
  if (!expectedLower.length) return 0;
  let matched = "";
  let idx = start;
  while (idx < text.length && matched.length < expectedLower.length) {
    // 按完整 Unicode 码点步进，避免拆分 UTF-16 代理对（如非 BMP 大小写字母 `𐐀`）导致前缀匹配误判。
    const cp = text.codePointAt(idx);
    const step = cp > 0xffff ? 2 : 1;
    const lower = text.slice(idx, idx + step).toLowerCase();
    if (!expectedLower.startsWith(matched + lower)) return -1;
    matched += lower;
    idx += step;
  }
  return matched === expectedLower ? idx - start : -1;
}

/**
 * @param {any} entry
 * @param {any} query
 * @param {string} normalizedText
 * @param {boolean} hasPromptText
 * @param {{ has?: (value: number) => boolean } | null} [boundaryOffsets]
 */
function evaluateEscapedEntry(entry, query, normalizedText, hasPromptText, boundaryOffsets = null) {
  const rawDismissed = normalizeSlashSpaces(entry?.queryRaw ?? "");
  const dismissedLower = rawDismissed.toLowerCase();
  if (hasPromptText) {
    // 在原串坐标系下做大小写无关前缀匹配并计算实际消耗码元数，
    // 兼顾前文含 `İ`（如 `İ /open`）及查询词内部含 `İ`（如 `/İopen`）两类变长小写化场景，彻底消除起点漂移。
    const expectedLower = `/${dismissedLower}`;
    const rawPrefixLen = Number.isInteger(entry.rawLen) && entry.rawLen >= 1 ? entry.rawLen : (1 + rawDismissed.length);
    const matchAt = pos => {
      if (pos < 0 || pos >= normalizedText.length || !isSlashBoundaryAt(normalizedText, pos, boundaryOffsets)) return -1;
      return caseInsensitivePrefixLength(normalizedText, pos, expectedLower);
    };
    let activeStart = -1;
    let matchedLen = -1;
    if (Number.isInteger(entry.start)) {
      const len = matchAt(entry.start);
      if (len >= 0) {
        activeStart = entry.start;
        matchedLen = len;
      }
    }
    if (activeStart < 0 && Number.isInteger(entry.tailLen) && entry.tailLen >= 0) {
      // 仅按“尾部剩余长度”精确重定位（应对前文插删字符或定时前导空格，含空 `/` 场景），
      // 禁止全文扫描重定位，避免 `/open /open` 退格删改第一条后漂移误抑制第二条。
      const candidateStart = normalizedText.length - entry.tailLen - rawPrefixLen;
      const len = matchAt(candidateStart);
      if (len >= 0) {
        activeStart = candidateStart;
        matchedLen = len;
      }
    }
    if (activeStart < 0) return { nextEntry: null, blocked: false };
    const nextTailLen = Math.max(0, normalizedText.length - (activeStart + matchedLen));
    const nextEntry = activeStart === entry.start && entry.tailLen === nextTailLen && entry.rawLen === matchedLen
      ? entry
      : { ...entry, start: activeStart, tailLen: nextTailLen, rawLen: matchedLen };
    if (!query || query.start !== activeStart) {
      // 原文仍在时，临时输入非法字符（如 `,`、`/`、双空格）、框选选区或在后方另起 `/` 均保留原 Esc 抑制。
      return { nextEntry, blocked: false };
    }
    return { nextEntry, blocked: true };
  }
  if (!query || query.start !== entry.start) return { nextEntry: null, blocked: false };
  const currentRaw = normalizeSlashSpaces(query.raw ?? query.query ?? "").toLowerCase();
  if (!currentRaw.startsWith(dismissedLower)) return { nextEntry: null, blocked: false };
  return { nextEntry: entry, blocked: true };
}

export function recordSlashSuppression(suppressed, entry) {
  if (!entry || (entry.reason !== "escaped" && entry.reason !== "committed")) return suppressed ?? null;
  const scope = entry.scope ?? "";
  let state;
  if (suppressed && suppressed.scope === scope && !suppressed.reason) {
    state = {
      scope,
      escaped: suppressed.escaped || null,
      committed: Array.isArray(suppressed.committed) ? [...suppressed.committed] : []
    };
  } else if (suppressed && suppressed.scope === scope && suppressed.reason) {
    state = {
      scope,
      escaped: suppressed.reason === "escaped" ? suppressed : null,
      committed: suppressed.reason === "committed" ? [suppressed] : []
    };
  } else {
    state = { scope, escaped: null, committed: [] };
  }
  if (entry.reason === "escaped") {
    state.escaped = entry;
  } else {
    state.committed = state.committed.filter(item => !(item.start === entry.start && item.prefix === entry.prefix));
    state.committed.push(entry);
    if (state.committed.length > SLASH_COMMITTED_LIMIT) {
      state.committed = state.committed.slice(-SLASH_COMMITTED_LIMIT);
    }
  }
  return state;
}

// 对齐 Codex App `dismissedMatch`（Esc 抑制 + 退格恢复）与 Elves Claude/Antigravity 插入 `/<command> ` 防复弹保护；
// 兼容单条状态对象及复合多命令容器 `{ scope, escaped, committed: [...] }`。
// 同步核对：session-menu-controller.js（pane-skill Esc 回调、recordCommittedSlash、resolveUnsuppressedSlashQuery、resetSlashSuppression）。
/**
 * @param {any} suppressed
 * @param {any} query
 * @param {{ promptText?: string, scope?: string, boundaryOffsets?: { has?: (value: number) => boolean } | null }} [options]
 */
export function evaluateSlashSuppression(suppressed, query, { promptText, scope = "", boundaryOffsets = null } = {}) {
  if (!suppressed) return { nextSuppressed: null, blocked: false };
  if (suppressed.scope != null && suppressed.scope !== scope) {
    return { nextSuppressed: null, blocked: false };
  }
  const hasPromptText = typeof promptText === "string";
  const normalizedText = normalizeSlashSpaces(promptText ?? "");

  if (suppressed.reason === "committed") {
    const { nextCommitted, blocked } = evaluateCommittedList([suppressed], query, normalizedText, boundaryOffsets);
    return { nextSuppressed: nextCommitted[0] || null, blocked };
  }
  if (suppressed.reason === "escaped") {
    const { nextEntry, blocked } = evaluateEscapedEntry(suppressed, query, normalizedText, hasPromptText, boundaryOffsets);
    return { nextSuppressed: nextEntry, blocked };
  }

  let blocked = false;
  let nextEscaped = null;
  if (suppressed.escaped) {
    const res = evaluateEscapedEntry(suppressed.escaped, query, normalizedText, hasPromptText, boundaryOffsets);
    nextEscaped = res.nextEntry;
    if (res.blocked) blocked = true;
  }
  let nextCommitted = [];
  if (Array.isArray(suppressed.committed) && suppressed.committed.length) {
    const res = evaluateCommittedList(suppressed.committed, query, normalizedText, boundaryOffsets);
    nextCommitted = res.nextCommitted;
    if (res.blocked) blocked = true;
  }
  if (!nextEscaped && !nextCommitted.length) {
    return { nextSuppressed: null, blocked: false };
  }
  return {
    nextSuppressed: { scope: suppressed.scope ?? scope, escaped: nextEscaped, committed: nextCommitted },
    blocked
  };
}

// 行内 `@` 工作区文件/目录提及实时触发与 Esc 抑制规则（与 file-mentions.js 保持同一分隔符口径）：
// - 严格防邮箱误触（仅允许行首、空白、原子节点边界或中英文常见分隔符 `([{\uFF08\u3010，。、；：！？,;:!?` 后触发）；
// - 同时支持普通无引号 `@query` 与含空格未闭合引号 `@"query with space`；
// - Esc 抑制按精确起点与尾部剩余长度重定位，退格修改或删除 `@` 后自动解除抑制。
const AT_QUERY_MAX_LENGTH = 160;
const AT_TRIGGER_DELIMITERS = new Set([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
const AT_UNQUOTED_STOP_RE = /[\s\u00A0@"'`<>，。、；：！？（）【】《》「」『』“”‘’,;!?]/;

/**
 * @param {string} text
 * @param {number} index
 * @param {number} [boundary]
 * @param {{ has?: (value: number) => boolean } | null} [boundaryOffsets]
 * @returns {boolean}
 */
function isAtBoundaryAt(text, index, boundary = 0, boundaryOffsets = null) {
  if (index === boundary || index === 0) return true;
  if (index < 0 || index > text.length) return false;
  const prev = text[index - 1];
  if (/\s/.test(prev) || AT_TRIGGER_DELIMITERS.has(prev)) return true;
  return typeof boundaryOffsets?.has === "function" && boundaryOffsets.has(index);
}

/**
 * @param {any} snapshot
 * @param {{ minStart?: number }} [options]
 */
export function readAtQuery(snapshot, { minStart } = {}) {
  if (!snapshot) return null;
  const rawStart = snapshot.selectionStart;
  const rawEnd = snapshot.selectionEnd;
  if (rawStart !== rawEnd) return null;
  if (snapshot.collapsed === false) return null;
  const value = String(snapshot.value ?? "");
  const cursor = Math.min(value.length, Math.max(0, Number.isInteger(rawStart) ? rawStart : 0));
  const effectiveMinStart = Number.isFinite(minStart)
    ? minStart
    : (Number.isFinite(snapshot.minStart) ? snapshot.minStart : 0);
  const boundary = Math.min(cursor, Math.max(0, effectiveMinStart));
  const scanStart = Math.max(boundary, cursor - AT_QUERY_MAX_LENGTH - 3);
  const lineStart = Math.max(scanStart, value.lastIndexOf("\n", cursor - 1) + 1);

  // 1) 未闭合引号模式 `@"query with space`（允许含空格，行内无未转义闭合引号）
  for (let i = cursor - 1; i >= lineStart; i--) {
    if (value[i] === "@" && i + 1 < cursor && value[i + 1] === '"') {
      if (!isAtBoundaryAt(value, i, boundary, snapshot.tokenOffsets)) break;
      const inner = value.slice(i + 2, cursor);
      if (inner.length > AT_QUERY_MAX_LENGTH) break;
      let hasUnescapedQuote = false;
      let unescaped = "";
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === "\\" && k + 1 < inner.length && (inner[k + 1] === '"' || inner[k + 1] === "\\")) {
          unescaped += inner[k + 1];
          k++;
          continue;
        }
        if (inner[k] === '"') {
          hasUnescapedQuote = true;
          break;
        }
        unescaped += inner[k];
      }
      if (!hasUnescapedQuote) {
        const raw = value.slice(i + 1, cursor);
        return {
          query: unescaped,
          raw,
          quoted: true,
          start: i,
          end: cursor
        };
      }
      break;
    }
  }

  // 2) 普通无引号模式 `@query`
  let pos = cursor - 1;
  while (pos >= lineStart) {
    const ch = value[pos];
    if (ch === "@") {
      if (!isAtBoundaryAt(value, pos, boundary, snapshot.tokenOffsets)) return null;
      const raw = value.slice(pos + 1, cursor);
      if (raw.length > AT_QUERY_MAX_LENGTH) return null;
      return {
        query: raw,
        raw,
        quoted: false,
        start: pos,
        end: cursor
      };
    }
    if (AT_UNQUOTED_STOP_RE.test(ch)) return null;
    pos--;
  }
  return null;
}

export function recordAtSuppression(suppressed, entry) {
  if (!entry || entry.reason !== "escaped") return suppressed ?? null;
  const scope = entry.scope ?? "";
  return {
    scope,
    escaped: entry
  };
}

/**
 * @param {any} suppressed
 * @param {any} query
 * @param {{ promptText?: string, scope?: string, boundaryOffsets?: { has?: (value: number) => boolean } | null }} [options]
 */
export function evaluateAtSuppression(suppressed, query, { promptText, scope = "", boundaryOffsets = null } = {}) {
  if (!suppressed) return { nextSuppressed: null, blocked: false };
  if (suppressed.scope != null && suppressed.scope !== scope) {
    return { nextSuppressed: null, blocked: false };
  }
  const entry = suppressed.reason === "escaped" ? suppressed : suppressed.escaped;
  if (!entry) return { nextSuppressed: null, blocked: false };
  const hasPromptText = typeof promptText === "string";
  const rawDismissed = String(entry.queryRaw ?? "");
  const dismissedLower = rawDismissed.toLowerCase();

  if (hasPromptText) {
    const expectedLower = `@${dismissedLower}`;
    const rawPrefixLen = Number.isInteger(entry.rawLen) && entry.rawLen >= 1 ? entry.rawLen : (1 + rawDismissed.length);
    const matchAt = pos => {
      if (pos < 0 || pos >= promptText.length || !isAtBoundaryAt(promptText, pos, 0, boundaryOffsets)) return -1;
      return caseInsensitivePrefixLength(promptText, pos, expectedLower);
    };
    let activeStart = -1;
    let matchedLen = -1;
    if (Number.isInteger(entry.start)) {
      const len = matchAt(entry.start);
      if (len >= 0) {
        activeStart = entry.start;
        matchedLen = len;
      }
    }
    if (activeStart < 0 && Number.isInteger(entry.tailLen) && entry.tailLen >= 0) {
      const candidateStart = promptText.length - entry.tailLen - rawPrefixLen;
      const len = matchAt(candidateStart);
      if (len >= 0) {
        activeStart = candidateStart;
        matchedLen = len;
      }
    }
    if (activeStart < 0) return { nextSuppressed: null, blocked: false };
    const nextTailLen = Math.max(0, promptText.length - (activeStart + matchedLen));
    const nextEntry = activeStart === entry.start && entry.tailLen === nextTailLen && entry.rawLen === matchedLen
      ? entry
      : { ...entry, start: activeStart, tailLen: nextTailLen, rawLen: matchedLen };
    const nextSuppressed = suppressed.reason === "escaped"
      ? nextEntry
      : { scope: suppressed.scope ?? scope, escaped: nextEntry };
    if (!query || query.start !== activeStart) {
      return { nextSuppressed, blocked: false };
    }
    return { nextSuppressed, blocked: true };
  }

  if (!query || query.start !== entry.start) return { nextSuppressed: null, blocked: false };
  const currentRaw = String(query.raw ?? query.query ?? "").toLowerCase();
  if (!currentRaw.startsWith(dismissedLower)) return { nextSuppressed: null, blocked: false };
  return { nextSuppressed: suppressed, blocked: true };
}

// 用户要求参考 Codex App 优化 Codex 编辑区 Skill 标签体验：
// - normalizeSkillFilePath / canonicalSkillPathKey / isOpenableSkillPath：已统一收口至根目录单一真源 skill-path.js；
// - parsePastedCodexSkills：仅接受带本产品 Skill 标记且路径以 `SKILL.md` 结尾的 HTML 节点，或纯文本 `[$name](...SKILL.md)` 链接，仅用于 Codex 实例。
// 同步核对：skill-path.js、prompt-editor.js、prosemirror-prompt.js、session-composer.js、local-files.js 与 messages/media.js。
const PASTED_SKILL_NAME_RE = /^[\p{L}_][\p{L}\p{N}_.:/-]*$/u;
const PASTED_MARKDOWN_SKILL_RE = /\[(\$[\p{L}_][\p{L}\p{N}_.:/-]*)\]\((<[^>\r\n]+?>|[^)\r\n]+?)\)/gu;
const PASTED_BLOCK_TAGS = new Set(["DIV", "P", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "PRE"]);
const PASTED_CONTAINER_BLOCKS = new Set(["BODY", "UL", "OL", "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "BLOCKQUOTE", "DIV", "SECTION", "ARTICLE"]);

function sanitizePastedDisplayName(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 256);
}

function extractClipboardHtmlFragment(html) {
  const startMarker = "<!--StartFragment-->";
  const endMarker = "<!--EndFragment-->";
  const startIdx = html.indexOf(startMarker);
  if (startIdx < 0) return html;
  const bodyStart = startIdx + startMarker.length;
  const endIdx = html.indexOf(endMarker, bodyStart);
  return endIdx >= bodyStart ? html.slice(bodyStart, endIdx) : html.slice(bodyStart);
}

function parsePastedInlineMentionsCore(html, {
  backend = "codex",
  includeSkills = true,
  includeFileMentions = true,
  includeInlineQuotes = false,
  includeOrder = true
} = {}) {
  if (typeof html !== "string" || typeof DOMParser !== "function") return null;
  const mayHaveSkill = includeSkills && html.includes("data-skill-path");
  const mayHaveFile = includeFileMentions && html.includes("data-file-mention-path");
  const mayHaveInlineQuote = includeInlineQuotes && html.includes("data-inline-quote-text");
  if (!mayHaveSkill && !mayHaveFile && !mayHaveInlineQuote) return null;
  const targetBackend = backend === "claude" || backend === "antigravity" ? backend : "codex";
  let doc = null;
  try {
    doc = new DOMParser().parseFromString(extractClipboardHtmlFragment(html), "text/html");
  } catch {
    return null;
  }
  const root = doc?.body;
  if (!root) return null;
  let text = "";
  let hasContent = false;
  let pendingBlockBreak = false;
  let inlineOrder = 0;
  const skills = [];
  const fileMentions = [];
  const inlineQuotes = [];
  const appendBlockBreak = () => {
    if (hasContent && !text.endsWith("\n")) text += "\n";
    pendingBlockBreak = false;
  };
  const visit = (node, parentTag = "BODY", inPre = false) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const data = String(node.data ?? "").replace(/\r\n?/g, "\n");
      if (!data) return;
      // 忽略 marked/浏览器在块级容器边界插入的纯缩进与格式化换行文本节点，防止与 appendBlockBreak() 重复叠加空行。
      if (!inPre && /^[ \t\n]+$/.test(data) && data.includes("\n")
          && (!hasContent || pendingBlockBreak || PASTED_CONTAINER_BLOCKS.has(parentTag))) {
        return;
      }
      if (pendingBlockBreak) appendBlockBreak();
      text += data;
      hasContent = true;
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.hasAttribute?.("data-prompt-tail")) return;
    const cls = node.classList;
    if (cls?.contains?.("inline-goal") || cls?.contains?.("inline-scheduled")) return;
    if (includeInlineQuotes) {
      const hasElvesQuoteMarker = Boolean(
        node.getAttribute?.("data-elves-inline-quote") === "1"
        || cls?.contains?.("inline-quote")
        || cls?.contains?.("message-inline-quote")
      );
      const rawQuoteText = node.getAttribute?.("data-inline-quote-text") || "";
      if (hasElvesQuoteMarker && rawQuoteText) {
        const visibleText = sanitizePastedDisplayName(
          node.querySelector?.(".inline-quote-label")?.textContent || node.textContent || ""
        );
        if (!visibleText) return;
        const normalized = normalizeQuoteInput({
          kind: node.getAttribute?.("data-kind") === "code" ? "code" : "message",
          role: node.getAttribute?.("data-role") || undefined,
          sourceMessageId: node.getAttribute?.("data-inline-quote-source-message-id") || undefined,
          sourceThreadId: node.getAttribute?.("data-inline-quote-source-thread-id") || undefined,
          language: node.getAttribute?.("data-inline-quote-language") || undefined,
          placement: "inline",
          text: rawQuoteText
        });
        if (normalized && isInlineQuoteCandidate(normalized)) {
          const isPartial = visibleText !== sanitizePastedDisplayName(normalized.text);
          if (!isPartial) {
            if (pendingBlockBreak) appendBlockBreak();
            inlineQuotes.push({
              ...normalized,
              placement: "inline",
              _offset: text.length,
              ...(includeOrder ? { _order: inlineOrder++ } : {})
            });
            hasContent = true;
            return;
          }
        }
      }
    }
    if (includeFileMentions) {
      const hasElvesFileMarker = Boolean(
        node.getAttribute?.("data-elves-file-mention") === "1"
        || cls?.contains?.("inline-file")
        || cls?.contains?.("message-file-mention")
      );
      const rawPathAttr = node.getAttribute?.("data-file-mention-path") || "";
      if (hasElvesFileMarker && rawPathAttr) {
        const parsed = typeof parseFileMentionPath === "function"
          ? parseFileMentionPath(rawPathAttr)
          : { path: "", isDirHint: false };
        const visibleText = sanitizePastedDisplayName(
          node.querySelector?.(".inline-file-name")?.textContent || node.textContent || ""
        );
        if (!visibleText) return;
        if (parsed.path) {
          const dirAttr = node.getAttribute?.("data-file-mention-dir");
          const isDir = dirAttr === "true" || dirAttr === "1" || parsed.isDirHint;
          const unresolved = node.getAttribute?.("data-file-mention-unresolved") === "true";
          const rawProjectId = String(node.getAttribute?.("data-file-mention-project-id") || "").trim();
          const projectId = rawProjectId && !/[\u0000-\u001f\u007f]/u.test(rawProjectId) ? rawProjectId.slice(0, 160) : "";
          const expectedDisplay = sanitizePastedDisplayName(node.getAttribute?.("data-file-mention-display") || "");
          const base = `${parsed.path.split("/").at(-1) || parsed.path}${isDir ? "/" : ""}`;
          const isPartial = Boolean(expectedDisplay && visibleText !== expectedDisplay && visibleText !== base && visibleText !== parsed.path);
          if (!isPartial) {
            if (pendingBlockBreak) appendBlockBreak();
            fileMentions.push({
              path: parsed.path,
              name: parsed.path.split("/").at(-1) || parsed.path,
              isDir,
              unresolved,
              ...(projectId ? { projectId } : {}),
              _offset: text.length,
              ...(includeOrder ? { _order: inlineOrder++ } : {})
            });
            hasContent = true;
            return;
          }
        }
      }
    }
    if (includeSkills) {
      const hasElvesMarker = Boolean(
        cls?.contains?.("inline-skill")
        || cls?.contains?.("message-skill")
        || node.getAttribute?.("data-elves-skill") === "1"
      );
      const rawPath = normalizeSkillFilePath(node.getAttribute?.("data-skill-path") || "");
      const rawName = String(node.getAttribute?.("data-skill-name") || "").trim();
      const cmdBackend = typeof commandSkillBackendFromPath === "function"
        ? commandSkillBackendFromPath(rawPath)
        : (rawPath.startsWith("claude-skill:") ? "claude" : rawPath.startsWith("antigravity-skill:") ? "antigravity" : "");
      const cmdNameRe = typeof COMMAND_SKILL_NAME_RE !== "undefined"
        ? COMMAND_SKILL_NAME_RE
        : /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u;
      const matchesTargetBackend = targetBackend === "codex"
        ? (!cmdBackend && PASTED_SKILL_NAME_RE.test(rawName) && isOpenableSkillPath(rawPath))
        : (cmdBackend === targetBackend && cmdNameRe.test(rawName));
      // 安全与后端隔离边界：
      // - Codex 仅还原携带本产品 Skill 标记、通过本地绝对路径白名单且以 SKILL.md 结尾的标签；
      // - Claude / Antigravity 仅还原同后端虚拟命令路径（claude-skill:* / antigravity-skill:*）标签，严禁跨后端混入。
      if (hasElvesMarker && rawPath && rawName) {
        const attrDisplay = sanitizePastedDisplayName(node.getAttribute?.("data-skill-display-name") || "");
        const textContent = sanitizePastedDisplayName(node.textContent || "");
        // 跨节点拖选仅擦到气泡 Skill 图标或前缘偏移 0 时，浏览器剪贴板会带出空文字外壳，直接跳过以防伪造整枚 Skill。
        if (!textContent) return;
        // 若用户仅在气泡中半选了标签名称的一部分文字，则回退按普通文本处理，避免误把残缺选区还原为完整 Skill。
        const isPartialSelection = !!attrDisplay && textContent !== attrDisplay && textContent !== rawName;
        if (matchesTargetBackend && !isPartialSelection) {
          if (pendingBlockBreak) appendBlockBreak();
          const displayName = attrDisplay || textContent;
          skills.push({
            name: rawName,
            path: rawPath,
            ...(cmdBackend ? { backend: cmdBackend, command: rawName } : {}),
            ...(displayName && displayName !== rawName ? { displayName } : {}),
            _offset: text.length,
            ...(includeOrder ? { _order: inlineOrder++ } : {})
          });
          hasContent = true;
          return;
        }
        // 跨后端粘贴/拖放命令型 Skill（如将 Claude / Antigravity 的 `/review` 连同 `@file` 粘贴到 Codex）时，
        // 整枚降级为带前导 `/` 的命令纯文本，与 degradedSkillText / leafText 保持完全一致；半选或非命令型 Skill 继续走子节点文本降级。
        if (!matchesTargetBackend && !isPartialSelection && isCommandSkillPath(rawPath)) {
          if (pendingBlockBreak) appendBlockBreak();
          text += `/${rawName}`;
          hasContent = true;
          return;
        }
      }
    }
    const tag = String(node.tagName || "").toUpperCase();
    if (tag === "BR") {
      pendingBlockBreak = false;
      text += "\n";
      hasContent = true;
      return;
    }
    if (tag === "STYLE" || tag === "SCRIPT" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
    const block = PASTED_BLOCK_TAGS.has(tag);
    if (block && hasContent) appendBlockBreak();
    const nextInPre = inPre || tag === "PRE";
    for (const child of node.childNodes || []) visit(child, tag, nextInPre);
    if (block && hasContent) pendingBlockBreak = true;
  };
  for (const child of Array.from(root.childNodes || [])) visit(child, "BODY", false);
  return { text, skills, fileMentions, inlineQuotes };
}

export function parsePastedSkillsFromHtml(html, backend = "codex") {
  const parsed = parsePastedInlineMentionsCore(html, {
    backend,
    includeSkills: true,
    includeFileMentions: false,
    includeOrder: false
  });
  if (!parsed?.skills?.length) return null;
  return { text: parsed.text, skills: parsed.skills };
}

function parsePastedSkillsFromPlain(plain) {
  const source = String(plain ?? "").replace(/\r\n?/g, "\n");
  if (!source || !source.includes("[$")) return null;
  let text = "";
  let cursor = 0;
  const skills = [];
  PASTED_MARKDOWN_SKILL_RE.lastIndex = 0;
  for (const match of source.matchAll(PASTED_MARKDOWN_SKILL_RE)) {
    const full = match[0];
    const index = match.index ?? 0;
    const name = match[1].slice(1);
    let rawPath = match[2].trim();
    if (rawPath.startsWith("<") && rawPath.endsWith(">")) rawPath = rawPath.slice(1, -1).trim();
    if (/^file:/i.test(rawPath)) rawPath = decodeLocalSkillUri(rawPath);
    const normalizedPath = normalizeSkillFilePath(rawPath);
    if (!PASTED_SKILL_NAME_RE.test(name) || !isOpenableSkillPath(normalizedPath)
        || !SKILL_MD_PATH_RE.test(normalizedPath)) {
      continue;
    }
    text += source.slice(cursor, index);
    skills.push({ name, path: normalizedPath, _offset: text.length });
    cursor = index + full.length;
  }
  if (!skills.length) return null;
  text += source.slice(cursor);
  return { text, skills };
}

export function parsePastedCodexSkills({ html = "", plain = "", backend = "codex" } = {}) {
  const targetBackend = backend === "claude" || backend === "antigravity" ? backend : "codex";
  return parsePastedSkillsFromHtml(html, targetBackend)
    || (targetBackend === "codex" ? parsePastedSkillsFromPlain(plain) : null);
}

/**
 * 解析剪贴板 HTML 中携带 `data-elves-file-mention="1"` 的行内工作区文件/目录提及芯片，
 * 供粘贴链路还原为编辑区原子节点；半选残缺选区或空文字外壳自动回退纯文本/忽略，防止伪造芯片。
 */
export function parsePastedFileMentionsFromHtml(html) {
  const parsed = parsePastedInlineMentionsCore(html, {
    backend: "codex",
    includeSkills: false,
    includeFileMentions: true,
    includeOrder: false
  });
  if (!parsed?.fileMentions?.length) return null;
  return { text: parsed.text, fileMentions: parsed.fileMentions };
}

/**
 * 单次 DOM 遍历统一解析剪贴板 HTML 中的行内 Skill 与 @文件提及芯片，
 * 同时提取同序 `_offset` 与 `_order`，避免混合复制/拖放时先命中 Skill 而丢失 `@file` 芯片。
 *
 * @param {string} html
 * @param {string | { backend?: string } | null} [optionsOrBackend]
 */
export function parsePastedInlineMentionsFromHtml(html, optionsOrBackend = "codex") {
  const backend = typeof optionsOrBackend === "string"
    ? optionsOrBackend
    : (optionsOrBackend?.backend || "codex");
  const parsed = parsePastedInlineMentionsCore(html, {
    backend,
    includeSkills: true,
    includeFileMentions: true,
    includeInlineQuotes: true,
    includeOrder: true
  });
  if (!parsed || (!parsed.skills.length && !parsed.fileMentions.length && !parsed.inlineQuotes.length)) return null;
  return parsed;
}

export function parseGoalPrefix(value, backend = "codex") {
  // 全后端均允许前导空白（与后端 quote_refs::is_goal_slash_prompt 的 trim_start 规则保持一致）；
  // Antigravity 原生仅识别精确 `/goal`，不把 `/gooal` 当作目标前缀；Codex/Claude 保留 `/gooal` 容错前缀。
  const pattern = backend === "antigravity" ? /^\s*(\/goal)(?=\s|$)\s*/i : /^\s*(\/go+al)(?=\s|$)\s*/i;
  const match = pattern.exec(String(value ?? ""));
  if (!match) return null;
  const tokenEnd = match[0].indexOf(match[1]) + match[1].length;
  return { start: 0, end: match[0].length, tokenEnd };
}

/**
 * @param {string} text
 * @param {{
 *   backend?: string,
 *   backendGoalReady?: boolean,
 *   selectedSkills?: Array<{ _offset?: number }>,
 *   unsupportedGoalControl?: ((value: string) => unknown) | null
 * }} [options]
 */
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

/**
 * @param {string} scope
 * @param {{
 *   skillScope?: string,
 *   skillChoices?: unknown[],
 *   skillCatalogs?: { get?: (key: string) => { backend?: string, data?: unknown[], globalPaths?: string[] } | undefined } | null,
 *   globalSkillChoices?: Array<{ path?: string }>,
 *   skillScopeKey?: (value: string) => string
 * }} [options]
 */
export function resolveSessionSkillList(scope, {
  skillScope = "",
  skillChoices = [],
  skillCatalogs = null,
  globalSkillChoices = [],
  skillScopeKey = value => value
} = {}) {
  if (!scope) return Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
  // 单一真相源：优先读取共享 skillCatalogs，避免主面板平行镜像 skillChoices 过时时遮挡最新目录；
  // 仅当共享目录尚无记录时，兼容回退调用方传入的 skillChoices（如未填充 skillCatalogs 的既有测试夹具）。
  const record = skillCatalogs?.get?.(skillScopeKey(scope));
  if (record && Array.isArray(record.data)) {
    if (typeof record.backend === "string" && ["claude", "antigravity"].includes(record.backend)) return record.data;
    const allowedGlobals = Array.isArray(record.globalPaths) ? new Set(record.globalPaths) : null;
    const globals = Array.isArray(globalSkillChoices)
      ? (allowedGlobals ? globalSkillChoices.filter(skill => typeof skill?.path === "string" && allowedGlobals.has(skill.path)) : globalSkillChoices)
      : [];
    return [...globals, ...record.data];
  }
  if (skillScope === scope && Array.isArray(skillChoices) && skillChoices.length) return skillChoices;
  if (scope.startsWith("claude:") || scope.startsWith("antigravity:")) return [];
  return Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
}

// 显式 `/` 菜单视图状态机（idle | loading | ready | error）：
// 统一由显式状态对象驱动渲染，不再反向读写 DOM dataset 属性或到处传递 preserveError 补丁标记。
export function deriveSlashMenuViewState(prev, {
  queryKey = "",
  hasEntries = false,
  hasSkills = false,
  catalogUsable = false,
  catalogPending = false,
  explicitError = "",
  reason = "interactive"
} = {}) {
  if (!queryKey) return { phase: "idle", queryKey: "", errorMessage: "" };
  const prevState = prev && typeof prev === "object" ? prev : { phase: "idle", queryKey: "", errorMessage: "" };
  const normalizedError = typeof explicitError === "string" ? explicitError : "";
  const isPassive = reason === "passive";
  const keepPrevError = !normalizedError && isPassive
    && prevState.phase === "error" && prevState.queryKey === queryKey
    && !catalogUsable && !catalogPending;
  const effectiveError = normalizedError || (keepPrevError ? (prevState.errorMessage || "读取 Skill 列表失败") : "");
  if (effectiveError) {
    return { phase: "error", queryKey, errorMessage: effectiveError };
  }
  const loading = !catalogUsable && catalogPending;
  if (loading && !hasSkills) {
    return { phase: "loading", queryKey, errorMessage: "" };
  }
  if (!hasEntries && !loading) {
    return { phase: "idle", queryKey: "", errorMessage: "" };
  }
  return { phase: "ready", queryKey, errorMessage: "" };
}

export function classifyInlineSendFailure(action, threadId, error) {
  const code = Number.isSafeInteger(error?.code) ? error.code : null;
  const msg = typeof error?.message === "string" ? error.message : "";
  const backendAuthRequired = error?.backendAuthRequired === true || code === 424;
  const isLocalPolicyReject = code === 403 && /只读|暂存|远程|未开启|已关闭|不支持|无权/u.test(msg);
  // 用户要求（2026-12-09）：账号未登录（backendAuthRequired / 424）发送失败时仅通过顶部 Toast 提醒“账号未登录”，
  // 不在会话正文内渲染内联错误条（新建会话与已有会话保持一致）；其他阻断错误继续按正文内联错误展示。
  const inline = action === "send" && !!threadId && !isLocalPolicyReject && !backendAuthRequired && (
    [401, 402, 403, 500, 502, 503, 504].includes(code)
    || /authentication|unauthorized|please\s+sign\s+in|forbidden|not\s+logged\s+in|subscription_required|billing|credit\s+balance|unsupported_country_region_territory|exited\s+with\s+code|未登录|登录已过期|鉴权|余额不足|订阅受限|进程已退出|启动失败|历史读取器|尚未投递/iu.test(msg)
  );
  return { inline, code, message: msg, backendAuthRequired };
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
// 新版审批/问答已迁移至底部文档流 .composer-dock-stage（零正文遮挡），问答（展开与收起）叠在排队上方、普通审核避让排队；
// 在文档流模式下动态依据视口与输入区高度计算可用最大高度（确保软键盘弹起仍保留足够正文阅读空间），
// 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前随审批区单测迁移至 .composer-dock-stage 后移除，已在架构优化方向索引退役清理台账登记）】
// 同时保留旧悬浮宿主（非 .composer-dock-stage）的既有计算契约以兼容单元测试。
export function fitFloatingApprovalArea(root, { containerTop = 0, clearWhenEmpty = false } = {}) {
  if (!root || root.isConnected === false || !root.childElementCount) {
    if (clearWhenEmpty && root) {
      root.style.removeProperty?.("--approval-available-height");
      root.style.removeProperty?.("--approval-lift");
    }
    return;
  }
  const parent = root.parentElement;
  if (!parent) return;
  // 用户要求（2026-12-07）：问答与审批弹窗距输入栏/队列固定 3px，须与 style.css .approval-expanded-wrap / .approval-pill-wrap.is-visible / .composer-anchor>.approval-area 同步。
  const viewport = window.visualViewport, padding = 8, gap = 3;
  const viewportTop = viewport?.offsetTop || 0, height = viewport?.height || window.innerHeight;
  const top = Math.max(viewportTop, containerTop || 0);
  if (parent.classList?.contains("composer-dock-stage")) {
    const composerArea = parent.closest?.(".composer-area");
    const composerAnchor = composerArea?.querySelector?.(".composer-anchor");
    const anchorHeight = composerAnchor ? Math.max(0, composerAnchor.getBoundingClientRect().height) : 84;
    const isQaOverlap = parent.classList.contains("is-qa-overlap");
    const queueContext = !isQaOverlap ? parent.querySelector?.(".composer-context") : null;
    const queueHeight = queueContext && !queueContext.hidden ? Math.max(0, queueContext.getBoundingClientRect().height) : 0;
    // 文档流模式下至少为上方聊天正文保留 140px 或视口 30%（取较小值）的可见阅读高度，防止软键盘弹起压没会话消息。
    const visibleHeight = Math.max(0, viewportTop + height - top);
    const minMessagesReserve = Math.min(180, Math.round(visibleHeight * 0.34));
    const available = Math.max(120, Math.round(visibleHeight - anchorHeight - queueHeight - minMessagesReserve - 40));
    root.style.removeProperty?.("max-height");
    root.style.setProperty("--approval-available-height", `${available}px`);
    root.style.setProperty("--approval-lift", "0px");
    return;
  }
  const anchor = parent;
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

/**
 * 基于 core/action-guards.js 统一评估输入区操作门禁，供发送区、+ 菜单与定时弹窗共享同一份门禁真相源。
 * 保留 typeof 探测作为局部 mock 或未注入 core/action-guards.js 时的防御性降级兜底（计划退役：v0.3.0 或 2026-06-30 前随局部 mock 测试收口后移除）。
 *
 * @param {import("../../core/action-guards.js").ActionGuardInput | null | undefined} snapshot
 * @returns {import("../../core/action-guards.js").ComposerGuardEvaluation | null}
 */
export function evaluateComposerActionGuards(snapshot) {
  if (typeof evaluateComposerGuards !== "function") return null;
  return evaluateComposerGuards(snapshot);
}

/**
 * 构建输入区左侧“+”添加菜单项；支持直接传入集中式 Action Guards 评估结果（guards / guardSnapshot）
 * 统一驱动定时发送、目标模式与附件入口的禁用态与说明，同时完全向后兼容既有离散布尔参数。
 *
 * @param {{
 *   readOnly?: boolean,
 *   inlineDescriptions?: boolean,
 *   scheduledSupported?: boolean,
 *   scheduledDisabled?: boolean | null,
 *   selectedScheduledAt?: number | null,
 *   scheduledLabel?: string,
 *   onOpenSchedule?: (() => void) | null,
 *   compactSupported?: boolean,
 *   compactUsageText?: string,
 *   compactDisabled?: boolean,
 *   onTriggerCompaction?: (() => void) | null,
 *   goalSupported?: boolean,
 *   selectedGoal?: string | boolean | null,
 *   goalDisabled?: boolean,
 *   goalDescription?: string,
 *   renderGoalIcon?: (() => unknown) | null,
 *   onToggleGoal?: (() => void) | null,
 *   localFilesSupported?: boolean,
 *   localFilesDisabled?: boolean,
 *   onChooseLocalFiles?: (() => void) | null,
 *   imagesDisabled?: boolean,
 *   onChooseImages?: (() => void) | null,
 *   guards?: import("../../core/action-guards.js").ComposerGuardEvaluation | null,
 *   guardSnapshot?: import("../../core/action-guards.js").ActionGuardInput | null
 * }} [options]
 */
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
  onChooseImages = null,
  guards = null,
  guardSnapshot = null
} = {}) {
  // 用户指定左侧“+”菜单从上到下为定时发送、压缩、目标、文件和文件夹、图片；本机文件入口仍仅在支持原生选择器的独立客户端显示。
  const options = [];
  const resolvedGuards = guards || (guardSnapshot ? evaluateComposerActionGuards(guardSnapshot) : null);
  const guardEnvLocked = Boolean(
    resolvedGuards?.snapshot && (
      resolvedGuards.snapshot.readOnly
      || resolvedGuards.snapshot.closed
      || resolvedGuards.snapshot.ownedElsewhere
      || resolvedGuards.snapshot.deleting
      || !resolvedGuards.snapshot.instanceEnabled
    )
  );
  const effectiveReadOnly = Boolean(readOnly) || guardEnvLocked;
  const fallbackScheduleGuard = !resolvedGuards && typeof canScheduleMessage === "function"
    ? canScheduleMessage({
        readOnly: effectiveReadOnly,
        supportsScheduled: Boolean(scheduledSupported),
        goalMode: Boolean(selectedGoal),
        hasThread: true
      })
    : null;
  const scheduleGuard = resolvedGuards?.schedule || fallbackScheduleGuard;
  const schedDisabled = scheduledDisabled != null
    ? Boolean(scheduledDisabled)
    : (scheduleGuard ? !scheduleGuard.allowed : (effectiveReadOnly || Boolean(selectedGoal)));

  const fallbackGoalGuard = !resolvedGuards && !selectedGoal && typeof canStartGoal === "function"
    ? canStartGoal({
        readOnly: effectiveReadOnly,
        supportsGoal: Boolean(goalSupported),
        scheduling: Boolean(selectedScheduledAt),
        hasThread: true
      })
    : null;
  const goalGuard = !selectedGoal ? (resolvedGuards?.startGoal || fallbackGoalGuard) : null;
  const effectiveGoalDisabled = effectiveReadOnly || Boolean(goalDisabled) || Boolean(goalGuard && !goalGuard.allowed);
  const effectiveGoalDescription = goalDescription
    || (resolvedGuards && goalGuard && !goalGuard.allowed && goalGuard.reason ? goalGuard.reason : "设置要持续追求的目标");

  if (scheduledSupported) {
    const inlineScheduleDescription = selectedScheduledAt
      ? scheduledLabel
      : (resolvedGuards && schedDisabled && scheduleGuard?.reason ? scheduleGuard.reason : "设置未来 24 小时内的发送时间");
    options.push(inlineDescriptions ? {
      value: "scheduled",
      label: "定时发送",
      icon: "recent",
      // 用户要求定时发送的说明与“目标”一致，紧跟名称同行显示；未设置与已选时间都复用公共菜单排列。
      description: inlineScheduleDescription,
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
      disabled: effectiveReadOnly || compactDisabled,
      action: () => onTriggerCompaction?.()
    } : {
      value: "compact",
      label: `压缩上下文${compactUsageText}`,
      icon: "compactContext",
      disabled: effectiveReadOnly || compactDisabled,
      action: () => onTriggerCompaction?.()
    });
  }
  if (goalSupported) {
    options.push(inlineDescriptions ? {
      value: "goal",
      label: "目标",
      icon: "target",
      description: effectiveGoalDescription,
      descriptionPlacement: "inline",
      disabled: effectiveGoalDisabled,
      action: () => onToggleGoal?.()
    } : {
      value: "goal",
      label: selectedGoal ? "取消目标模式" : "目标模式",
      renderIcon: () => renderGoalIcon?.(),
      disabled: effectiveGoalDisabled,
      action: () => onToggleGoal?.()
    });
  }
  if (localFilesSupported) {
    options.push(inlineDescriptions ? {
      value: "files",
      label: "文件和文件夹",
      icon: "folderClosed",
      disabled: effectiveReadOnly || localFilesDisabled,
      // 用户要求点击一级菜单直接打开系统选择窗口，文件和文件夹无需先选类型。
      action: () => onChooseLocalFiles?.()
    } : {
      value: "files",
      label: "添加文件或文件夹",
      icon: "folderClosed",
      separatorBefore: options.length > 0,
      disabled: effectiveReadOnly || localFilesDisabled,
      action: () => onChooseLocalFiles?.()
    });
  }
  options.push(inlineDescriptions ? {
    value: "images",
    label: "图片",
    icon: "image",
    disabled: effectiveReadOnly || imagesDisabled,
    action: () => onChooseImages?.()
  } : {
    value: "images",
    label: "添加图片",
    icon: "image",
    separatorBefore: !localFilesSupported && options.length > 0,
    disabled: effectiveReadOnly || imagesDisabled,
    action: () => onChooseImages?.()
  });
  return options;
}

// 用户拍板（OPT-010 + OPT-003，2026-12-08）：
// 1. 发送快捷键（sendShortcut）：合法值 "ctrl_enter"（默认）| "enter"。
//    - "enter"：纯 Enter 发送，主换行键固定为 Ctrl + Enter（macOS 兼容 ⌘ + Enter），并保留 Shift + Enter 兼容换行；
//    - "ctrl_enter"：Ctrl + Enter（macOS 兼容 ⌘ + Enter）发送，Enter / Shift + Enter 换行；
//    - 发送分支必须排除 Alt / Shift / event.repeat 与输入法组合态（isComposing / keyCode === 229）；
//    - 历史消息行内编辑框同步跟随，目标编辑弹窗保持独立；手机触屏软键盘经 beforeinput 保持换行、外接实体键盘跟随。
//    同步核对：prosemirror-prompt.js、session-composer.js、session-menu-controller.js、message-edit.js、dialog.js、instance-settings.js。
// 2. 执行中「发送当前」（sessionSendMode）：合法值 "queue"（默认）| "steer"。
//    - 执行中选 "steer" 且无受限态时，前端切换为引导图标与引导文案并传 sendMode: "steer"；
//    - 命中受限态（压缩中 / 审批或问答等待 / AGY 低版本或异步续跑 / 旧版 Claude print）时自动静默降级为入队，绝不弹顶部提示。
//    同步核对：session-composer.js、session-send-controller.js、shared_settings.rs、codex/commands.rs、codex/sides.rs、claude_queue.rs、antigravity/mod.rs。

export const SEND_SHORTCUT_MODES = Object.freeze(["ctrl_enter", "enter"]);
export const SESSION_SEND_MODES = Object.freeze(["queue", "steer"]);

export function normalizeSendShortcut(value) {
  return value === "enter" ? "enter" : "ctrl_enter";
}

export function normalizeSessionSendMode(value) {
  return value === "steer" ? "steer" : "queue";
}

export function isMacShortcutPlatform(nav = globalThis.navigator) {
  const platform = String(nav?.platform || nav?.userAgent || "");
  return /Mac|iPhone|iPad/i.test(platform);
}

export function isTouchOnlyShortcutEnvironment() {
  if (typeof globalThis.matchMedia !== "function") return false;
  try {
    return globalThis.matchMedia("(hover: none) and (pointer: coarse)").matches;
  } catch {
    return false;
  }
}

export function isAppleTouchShortcutPlatform(nav = globalThis.navigator) {
  const ua = String(nav?.userAgent || "");
  const platform = String(nav?.platform || "");
  return /iPhone|iPad|iPod/i.test(ua)
    || (platform === "MacIntel" && Number(nav?.maxTouchPoints || 0) > 1);
}

export function formatSendShortcutLabels(mode, { isMac = isMacShortcutPlatform() } = {}) {
  const normalized = normalizeSendShortcut(mode);
  const modifier = isMac ? "⌘" : "Ctrl";
  const modEnter = `${modifier} + Enter`;
  if (normalized === "enter") {
    return {
      mode: "enter",
      modifier,
      sendKey: "Enter",
      newlineKey: modEnter,
      settingSummary: `Enter 发送，${modEnter} 换行`,
      sidePlaceholder: "向侧边会话提问，Enter 发送，/ 使用技能或命令",
      touchSidePlaceholder: "向侧边会话提问，/ 使用技能或命令"
    };
  }
  return {
    mode: "ctrl_enter",
    modifier,
    sendKey: modEnter,
    newlineKey: "Enter",
    settingSummary: `${modEnter} 发送，Enter 换行`,
    sidePlaceholder: `向侧边会话提问，${modEnter} 发送，/ 使用技能或命令`,
    touchSidePlaceholder: "向侧边会话提问，/ 使用技能或命令"
  };
}

/**
 * 统一仲裁会话编辑区（ProseMirror 主/侧输入框）与历史消息行内编辑框（<textarea>）的 Enter 按键意图：
 * 返回值："send" | "newline" | "ignore" | "none"。
 */
export function resolveSendShortcutAction(event, {
  mode = "ctrl_enter",
  isComposing = false,
  allowShiftEnterNewline = true,
  touchOnly = false,
  isAppleTouch = false
} = {}) {
  if (!event || event.key !== "Enter") return "none";
  if (isComposing || event.isComposing || event.keyCode === 229) return "ignore";
  if (event.altKey) return "none";
  const normalized = normalizeSendShortcut(mode);
  const hasPrimaryMod = Boolean(event.ctrlKey || event.metaKey);
  if (normalized === "enter") {
    if (!hasPrimaryMod && !event.shiftKey) {
      if (touchOnly) {
        // 用户拍板（OPT-010，2026-12-08）：手机/PWA/Android 触屏软键盘没有 Ctrl 键，必须保底回车换行、点击按钮发送：
        // - Android 软键盘（InputConnection.sendKeyEvent）通常无物理 code（"" / "Unidentified"），统一保底换行；
        //   仅当具备物理 Enter 键码（"Enter" / "NumpadEnter"）时视为外接实体键盘并遵循 Enter 发送；
        // - iOS/iPadOS 触屏 Safari 软键盘会伪造 code="Enter" 无法区分软硬键盘，统一保底换行避免误发。
        const hasHardwareEnterCode = event.code === "Enter" || event.code === "NumpadEnter";
        if (isAppleTouch || !hasHardwareEnterCode) {
          return "newline";
        }
      }
      return event.repeat ? "ignore" : "send";
    }
    if (hasPrimaryMod && !event.shiftKey) {
      return "newline";
    }
    if (allowShiftEnterNewline && !hasPrimaryMod && event.shiftKey) {
      return "newline";
    }
    return "none";
  }
  // ctrl_enter 模式：Ctrl/⌘ + Enter 发送（禁止 Shift/Alt/repeat），Enter 或 Shift + Enter 换行。
  if (hasPrimaryMod && !event.shiftKey) {
    return event.repeat ? "ignore" : "send";
  }
  if (!hasPrimaryMod) {
    return "newline";
  }
  return "none";
}

/**
 * 计算当前会话在执行态下的有效发送方式（OPT-003 单一前端权威源）：
 * 仅在会话明确处于执行中且服务端宣告支持 sessionSendMode 且无已知受限态时返回 effective: "steer"；
 * 命中已知前端受限态（压缩中、审批/问答等待、旧版 Claude print、已知低版本 AGY 或 AGY 被动续跑）时静默回退为 "queue" 并附简短前置占位说明。
 * 底层受限态判定统一委托给 core/action-guards.js 的 canSteerRunningTurn，避免门禁规则多处漂移。
 *
 * @param {{
 *   preference?: string,
 *   backend?: string,
 *   thread?: {
 *     capabilities?: { supportsSteering?: boolean } | null,
 *     passiveActiveTurnId?: string | null,
 *     activeTurnId?: string | null
 *   } | null,
 *   active?: boolean,
 *   compacting?: boolean,
 *   claudeNativeQueue?: boolean,
 *   hasPendingRequests?: boolean,
 *   serviceSupported?: boolean
 * }} [options]
 * @returns {{ preferred: "queue" | "steer", effective: "idle" | "queue" | "steer", restricted: boolean, restrictedReason: string }}
 */
export function resolveEffectiveSessionSendMode({
  preference = "queue",
  backend = "codex",
  thread = null,
  active = false,
  compacting = false,
  claudeNativeQueue = true,
  hasPendingRequests = false,
  serviceSupported = false
} = {}) {
  const preferred = normalizeSessionSendMode(preference);
  if (!active && !compacting) {
    return { preferred, effective: "idle", restricted: false, restrictedReason: "" };
  }
  if (!serviceSupported || preferred !== "steer") {
    return { preferred, effective: "queue", restricted: false, restrictedReason: "" };
  }
  if (typeof canSteerRunningTurn === "function") {
    const steerGuard = canSteerRunningTurn({
      connected: true,
      instanceEnabled: true,
      readOnly: false,
      deleting: false,
      creating: false,
      hasThread: true,
      backend,
      running: Boolean(active),
      compacting: Boolean(compacting),
      supportsSendMode: Boolean(serviceSupported),
      supportsSteer: !(backend === "antigravity" && thread?.capabilities?.supportsSteering === false),
      supportsQueue: backend === "claude" ? Boolean(claudeNativeQueue) : true,
      hasPendingRequests: Boolean(hasPendingRequests),
      passiveActiveTurn: Boolean(backend === "antigravity" && thread?.passiveActiveTurnId && !thread?.activeTurnId),
      requireDraftForSteer: false
    });
    if (steerGuard.allowed) {
      return { preferred, effective: "steer", restricted: false, restrictedReason: "" };
    }
    return {
      preferred,
      effective: "queue",
      restricted: true,
      restrictedReason: steerGuard.reason
    };
  }
  // 【向后兼容过渡（计划退役：v0.3.0 或 2026-06-30 前随局部 mock 测试收口后移除）】局部 mock 或未注入 core/action-guards.js 时的防御性降级兜底：保留等价受限降级规则。
  if (compacting) {
    return {
      preferred,
      effective: "queue",
      restricted: true,
      restrictedReason: "压缩期间暂不支持引导，发送后会先加入排队"
    };
  }
  if (backend === "claude" && !claudeNativeQueue) {
    return {
      preferred,
      effective: "queue",
      restricted: true,
      restrictedReason: "当前 Claude 模式暂不支持运行中引导"
    };
  }
  if (hasPendingRequests) {
    return {
      preferred,
      effective: "queue",
      restricted: true,
      restrictedReason: "等待回答或审批期间，发送后会先加入排队"
    };
  }
  if (backend === "antigravity" && thread?.capabilities?.supportsSteering === false) {
    return {
      preferred,
      effective: "queue",
      restricted: true,
      restrictedReason: "当前 Antigravity 版本暂不支持运行中引导，发送后会先加入排队"
    };
  }
  if (backend === "antigravity" && thread?.passiveActiveTurnId && !thread?.activeTurnId) {
    return {
      preferred,
      effective: "queue",
      restricted: true,
      restrictedReason: "当前处于异步续跑中，发送后会先加入排队"
    };
  }
  return { preferred, effective: "steer", restricted: false, restrictedReason: "" };
}

// 架构收敛（OPT-003 方案 B / R3-2）：主面板快/慢回执与侧边面板共用唯一权威模型重置判定函数，
// 消除 draft-restore.js 与 session-send-controller.js 双副本漂移；
// 执行中直发引导（modelApplies === false 或 sendMode === "steer" 且未附带 model/reasoningEffort）绝不清空用户预选模型与思考深度。
export function shouldResetComposerModelChoice(payload, choice, {
  allowModelReset = true,
  currentVersion = 0,
  backend = ""
} = {}) {
  if (!allowModelReset || !choice) return false;
  if (choice.applies === false) return false;
  if (payload?.sendMode === "steer" && !payload?.model && !payload?.reasoningEffort) return false;
  if (choice.version !== currentVersion) return false;
  return backend === "claude" || backend === "antigravity";
}
