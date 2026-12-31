// 主会话与多实例会话输入区共享的纯业务规则与浮层几何算法（单一权威源）：
// 仅依赖 ui/ 常量与定位辅助，不读取全局 DOM #id 或模块单例状态，
// 供 model-choice.js / scheduled-message.js / composer-menus.js 与 session-composer 系列复用。

import {
  COMMAND_SKILL_NAME_RE,
  SKILL_MD_PATH_RE,
  canonicalSkillPathKey,
  commandSkillBackendFromPath,
  decodeLocalSkillUri,
  isCommandSkillPath,
  isOpenableSkillPath,
  normalizeSkillFilePath,
} from "../../../../../assets/harness/skill-path.js";
import { resolveTomorrowLocalTimeMs } from "../../../../../assets/harness/format.js";
import { canScheduleMessage, canStartGoal, canSteerRunningTurn, evaluateComposerGuards } from "../../../../../assets/harness/core/action-guards.js";
import { MODEL_MENU_MAX_WIDTH, MODEL_MENU_MIN_WIDTH } from "../ui/host-hooks";
import { menuHorizontalLeft } from "../ui/position";
import { parseEditableFileMentionPath } from "../../../../../assets/harness/features/composer/file-mentions.js";
import { isInlineQuoteCandidate, normalizeQuoteInput } from "../../../../../assets/harness/features/quotes/model.js";
import { isMobileUiSurface } from "../../../../../packages/elves-ui/src/lib/deviceSurface";

export { canonicalSkillPathKey, isOpenableSkillPath, normalizeSkillFilePath };

export function isPersistentSideThread(thread?: any): any {
  return thread?.ephemeral === false;
}

export function supportsSessionGoalComposer(thread?: any, { creating = false, fixedThread = false }: any = {}): any {
  if (creating) return true;
  if (!thread) return !fixedThread;
  if (fixedThread || thread.serviceSide === true || typeof thread.ephemeral === "boolean") {
    // 用户明确要求：临时侧边会话不包含目标模式，仅能力显式开启的持久侧边支持。
    return isPersistentSideThread(thread) && thread?.capabilities?.goalComposer === true;
  }
  return true;
}

export function isThreadOwnedElsewhere(thread?: any): any {
  // 与 capabilities.js 保持同一服务端字段契约：外部占用以 externalWriter / externalHolders 为准。
  return thread?.externalWriter === true;
}

// 用户要求在“已在另一个应用中打开”提示旁提供“关闭其他占用”，并且 Elves 本机客户端、网页、PWA、手机和 Android 一样显示，
// 不做设备特殊处理：条件只有服务端声明能力（让内置旧网页包连到旧后台时不显示会 404 的按钮）、会话带有服务端核对出的
// 外部持有者清单（只有 Claude 会话提供，Codex 的占用提示仍只有重试）、设备不是只读授权。
export function isThreadReleasableElsewhere(thread?: any, currentSession?: any): any {
  return (
    isThreadOwnedElsewhere(thread) &&
    currentSession?.capabilities?.releaseExternalHolders === true &&
    Array.isArray(thread?.externalHolders) &&
    !currentSession?.readOnly &&
    thread?.viewKind !== "subagent" &&
    thread?.sideThreadClosed !== true &&
    thread?.sideThreadExpired !== true &&
    !(thread?.ephemeral !== false && thread?.sideIdleReleased === true)
  );
}

// 用户要求提示里能看出是什么在占用：只按服务端核对出的进程类型和 PID 描述，不含命令行、目录或环境。
export function externalHolderLabelFor(holder?: any): any {
  const entrypoint: any = typeof holder?.entrypoint === "string" ? holder.entrypoint : "";
  const background = holder?.kind === "bg";
  const what: any = background
    ? "后台任务"
    : entrypoint.startsWith("sdk")
      ? "其他应用里的 Claude 会话"
      : holder?.kind === "interactive" && entrypoint === "cli"
        ? "终端里打开的 claude"
        : "其他 Claude 进程";
  const detail: any = [background ? "旧版 Elves 或 claude --bg 启动" : "", Number.isSafeInteger(holder?.pid) && holder.pid > 0 ? `PID ${holder.pid}` : ""]
    .filter(Boolean)
    .join("，");
  return detail ? `${what}（${detail}）` : what;
}

export function isSideThreadExpired(thread?: any): any {
  return thread?.sideThreadExpired === true || thread?.sideIdleReleased === true;
}

export function supportedModelEffortsFor(model?: any): any {
  const raw: any = Array.isArray(model?.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
  return raw.filter((item: any) => {
    const value: any = typeof item?.reasoningEffort === "string" ? item.reasoningEffort.trim().toLowerCase() : "";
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
export function resolveFastRequestModel(modelId?: any, { fastModelAliases = null, modelsList = [], lookupModel = null }: any = {}): any {
  const id: any = String(modelId || "").trim();
  if (!id) return "";
  const alias: any = Object.entries(fastModelAliases || {}).find(([name]: any) => name.trim().toLowerCase() === id.toLowerCase());
  const model: any =
    (typeof lookupModel === "function" ? lookupModel(id) : null) ||
    (Array.isArray(modelsList) ? modelsList.find((item: any) => item?.id === id || item?.requestModel === id) : null);
  return (typeof alias?.[1] === "string" ? alias[1] : null) ?? model?.requestModel ?? model?.request_model ?? model?.model ?? id;
}

export function isFastModelSupported(modelId?: any, options: any = {}): any {
  const requestModel: any = resolveFastRequestModel(modelId, options);
  return typeof requestModel === "string" && /^gpt-\d/i.test(requestModel.trim().split("/").at(-1) || "");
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
  modelLoadError = "",
}: any = {}): any {
  const preferenceKnown = typeof preference === "boolean";
  const supported: any = directoryReady && availability?.available === true && modelSupported && preferenceKnown;
  // 服务已保存的 Fast 在管理员随后禁用时仍允许关闭，避免后续发送因旧偏好一直受阻；不能借此开启。
  // 实际请求模型不支持（非 GPT）时必须隐藏按钮，不能借旧偏好开放入口。
  const canDisable: any = directoryReady && modelSupported && serviceFastMode === true && preference === true;
  const reason: any = !directoryReady
    ? modelLoadError || "正在读取模型目录"
    : !modelSupported
      ? "当前请求模型不是 GPT，不能开启 Fast"
      : availability?.available !== true
        ? availability?.reason || "当前实例暂未提供 Fast 配置"
        : !preferenceKnown
          ? "正在读取会话设置"
          : "";
  return {
    modelSupported,
    preferenceKnown,
    supported,
    canDisable,
    enabled: supported && preference,
    reason,
  };
}

export function minScheduledAtMs(now: any = Date.now()): any {
  return Math.ceil((now + 60_000) / 60_000) * 60_000;
}

export function maxScheduledAtMs(now: any = Date.now()): any {
  return now + 24 * 60 * 60 * 1000;
}

export function buildSchedulePresets(): any {
  return [
    { label: "+15 分钟", resolve: () => Math.ceil((Date.now() + 15 * 60_000) / 60_000) * 60_000 },
    { label: "+1 小时", resolve: () => Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000 },
    { label: "+3 小时", resolve: () => Math.ceil((Date.now() + 180 * 60_000) / 60_000) * 60_000 },
    {
      label: "明天 09:00",
      resolve: () => resolveTomorrowLocalTimeMs(9, 0),
    },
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
  promptOptimize: Object.freeze(["提示词优化", "优化提示词", "prompt-optimize", "optimize"]),
});

function normalizeSlashSpaces(text?: any): any {
  return String(text ?? "").replace(/\u00A0/g, " ");
}

export function readSlashQuery(prompt?: any, { minStart = 0 }: any = {}): any {
  if (!prompt) return null;
  const rawStart: any = prompt.selectionStart;
  const rawEnd: any = prompt.selectionEnd;
  if (rawStart !== rawEnd) return null;
  const value: any = String(prompt.value ?? "");
  const cursor: any = Math.min(value.length, Math.max(0, Number.isInteger(rawStart) ? rawStart : 0));
  const boundary: any = Math.min(cursor, Math.max(0, Number.isFinite(minStart) ? minStart : 0));
  // O(1) 扫描窗口：合法查询最长 80 字符 + `/` + 前导空白 = 82 字符；窗口截断在 boundary 之后时仅允许空白前导。
  const scanStart: any = Math.max(boundary, cursor - SLASH_QUERY_MAX_LENGTH - 2);
  const text: any = normalizeSlashSpaces(value.slice(scanStart, cursor));
  const pattern: any = scanStart === boundary ? SLASH_QUERY_PATTERN_BOUNDARY : SLASH_QUERY_PATTERN_MID;
  const match: any = pattern.exec(text);
  if (!match) return null;
  const raw: any = match[1] ?? "";
  if (raw.length > SLASH_QUERY_MAX_LENGTH) return null;
  const trimmed: any = raw.trim();
  const words: any = trimmed ? trimmed.split(" ") : [];
  if (words.length > SLASH_QUERY_MAX_WORDS) return null;
  return {
    query: trimmed.toLowerCase(),
    raw,
    hasTrailingSpace: raw.length > 0 && raw.endsWith(" "),
    start: cursor - raw.length - 1,
    end: cursor,
  };
}

export function tokenizeSlashText(text?: any): any {
  const source: any = normalizeSlashSpaces(text).normalize("NFC").trim();
  if (!source) return [];
  const withWordBreaks: any = source
    .replace(/([\p{Ll}\p{Nd}]\p{M}*)([\p{Lu}])/gu, "$1 $2")
    .replace(/((?:[\p{Lu}]\p{M}*)+)([\p{Lu}]\p{M}*[\p{Ll}])/gu, "$1 $2")
    .replace(/(\p{L}\p{M}*)(\p{Nd})/gu, "$1 $2")
    .replace(/(\p{Nd})(\p{L})/gu, "$1 $2")
    .replace(/(\p{Lo}\p{M}*)([\p{Lu}\p{Ll}])/gu, "$1 $2")
    .replace(/([\p{Lu}\p{Ll}]\p{M}*)(\p{Lo})/gu, "$1 $2");
  return withWordBreaks.toLowerCase().split(SLASH_TOKEN_SPLIT_RE).filter(Boolean);
}

export function compactSlashText(text?: any): any {
  return tokenizeSlashText(text).join("");
}

function isSlashWordStart(text?: any, index?: any): any {
  if (index < 0 || index >= text.length) return false;
  const ch: any = text[index];
  if (SLASH_SEPARATOR_RE.test(ch) || SLASH_MARK_RE.test(ch)) return false;
  if (index === 0) return true;
  const prev: any = text[index - 1];
  if (SLASH_SEPARATOR_RE.test(prev)) return true;
  const isUpper: any = SLASH_UPPER_RE.test(ch);
  const isLower: any = SLASH_LOWER_RE.test(ch);
  const isDigit: any = SLASH_DIGIT_RE.test(ch);
  const prevUpper: any = SLASH_UPPER_RE.test(prev);
  const prevLower: any = SLASH_LOWER_RE.test(prev);
  const prevDigit: any = SLASH_DIGIT_RE.test(prev);
  if (isUpper) {
    if (!prevUpper) return true;
    const next: any = text[index + 1] || "";
    return SLASH_LOWER_RE.test(next);
  }
  if (isDigit) return !prevDigit;
  if (isLower) return !prevLower && !prevUpper;
  if (SLASH_OTHER_LETTER_RE.test(ch)) return !SLASH_OTHER_LETTER_RE.test(prev);
  return true;
}

function scoreOrderedTokenPrefixMatch(targetTokens?: any, queryTokens?: any): any {
  const tLen: any = Math.min(targetTokens.length, SLASH_DP_MAX_TOKENS);
  const qLen: any = queryTokens.length;
  if (!tLen || !qLen || qLen > tLen) return 0;

  // 优先检查从首词起零跳过连续前缀命中（如 `/op it` 命中 `Open Item View`），使其高于非首词紧凑子串命中（36000）。
  let contiguousScore: any = 0;
  let contiguous: any = true;
  let contiguousExact: any = 0;
  for (let i: any = 0; i < qLen; i++) {
    if (!targetTokens[i].startsWith(queryTokens[i])) {
      contiguous = false;
      break;
    }
    if (targetTokens[i] === queryTokens[i]) contiguousExact += 1;
  }
  if (contiguous) contiguousScore = 37000 + contiguousExact * 200;

  // O(|Q| * |T|) 自底向上迭代 DP，求全局最优有序多词前缀分，彻底避免超长词列递归栈溢出与错误剪枝。
  const NEG_INF = -1e12;
  let nextRow: any = new Float64Array(tLen + 1);
  let currRow: any = new Float64Array(tLen + 1);
  for (let qi: any = qLen - 1; qi >= 0; qi--) {
    currRow.fill(NEG_INF);
    const qToken: any = queryTokens[qi];
    const maxTi = tLen - (qLen - qi);
    for (let ti: any = maxTi; ti >= 0; ti--) {
      let best: any = NEG_INF;
      const skipVal: any = ti + 1 <= tLen ? currRow[ti + 1] : NEG_INF;
      if (skipVal > NEG_INF / 2) {
        best = skipVal - (qi > 0 ? 400 : 0);
      }
      const tToken: any = targetTokens[ti];
      if (tToken.startsWith(qToken)) {
        const sub: any = nextRow[ti + 1];
        if (sub > NEG_INF / 2) {
          const startBonus: any = qi === 0 ? (ti === 0 ? 4000 : 0) - Math.min(ti * 100, 4000) : 0;
          const exactBonus: any = tToken === qToken ? 200 : 0;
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
  const dpDelta: any = nextRow[0];
  const dpScore: any = dpDelta > NEG_INF / 2 ? Math.max(SLASH_NAME_MIN_SCORE + 400, 28000 + dpDelta) : 0;
  return Math.max(contiguousScore, dpScore);
}

function scoreAcronymTokenMatch(targetTokens?: any, qCompact?: any): any {
  // 对齐 Codex App `MinusculeMatcher` 词首跳跃规则：只允许从每个目标词词首匹配前缀（支持 `/oi`、`/cr`、`/opit`），
  // 禁止在单词内部跨字符随意匹配造成垃圾误命中；使用按词列倒序迭代 DP，零递归且保证全局最优。
  const tLen: any = Math.min(targetTokens.length, SLASH_DP_MAX_TOKENS);
  const qLen: any = qCompact.length;
  if (!tLen || qLen < 2 || qLen > SLASH_ACRONYM_MAX_LENGTH || tLen < 2) return 0;
  const NEG_INF = -1e12;
  const stride = (qLen + 1) * 3;
  let nextDp: any = new Float64Array(stride).fill(NEG_INF);
  let currDp: any = new Float64Array(stride);
  nextDp[qLen * 3 + 2] = 0;

  for (let ti: any = tLen - 1; ti >= 0; ti--) {
    currDp.fill(NEG_INF);
    currDp[qLen * 3 + 2] = 0;
    const token: any = targetTokens[ti];
    for (let qi: any = 0; qi < qLen; qi++) {
      const maxLen: any = Math.min(token.length, qLen - qi);
      for (let fragState: any = 0; fragState < 3; fragState++) {
        let best: any = NEG_INF;
        const skipVal: any = nextDp[qi * 3 + fragState];
        if (skipVal > NEG_INF / 2) {
          best = skipVal - (fragState > 0 ? 300 : 0);
        }
        const startBonus: any = fragState === 0 ? (ti === 0 ? 3000 : 0) - Math.min(ti * 100, 3000) : 0;
        const nextFrag: any = fragState < 2 ? fragState + 1 : 2;
        for (let len: any = 1; len <= maxLen; len++) {
          if (token[len - 1] !== qCompact[qi + len - 1]) break;
          const sub: any = nextDp[(qi + len) * 3 + nextFrag];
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

  const res: any = nextDp[0];
  if (res <= NEG_INF / 2) return 0;
  return Math.max(SLASH_NAME_MIN_SCORE + 400, 22000 + res);
}

export function scoreSlashField(target?: any, rawQuery?: any): any {
  const qRaw: any = normalizeSlashSpaces(rawQuery).normalize("NFC").trim();
  if (!qRaw) return 1;
  const tRaw: any = normalizeSlashSpaces(target).normalize("NFC").trim();
  if (!tRaw) return 0;
  const tLower: any = tRaw.toLowerCase();
  const qLower: any = qRaw.toLowerCase().replace(/\s+/g, " ");
  const tTokens: any = tokenizeSlashText(tRaw);
  const tCompact: any = tTokens.join("");
  const qTokens: any = tokenizeSlashText(qRaw);
  const qCompact: any = qTokens.join("");
  const literalOnly: any = SLASH_LITERAL_ONLY_SYMBOL_RE.test(qRaw);
  const lenPenalty: any = Math.min(tRaw.length, 400);

  if (tLower === qLower) return 50000 - lenPenalty;
  if (!literalOnly && qCompact && tCompact === qCompact) return 48000 - lenPenalty;
  if (tLower.startsWith(qLower)) return 45000 - lenPenalty;
  if (!literalOnly && qCompact && tCompact.startsWith(qCompact)) return 43000 - lenPenalty;

  // 纯分隔符查询（不含任何字母/数字，如 `/-`、`/.`）只做精确与前缀命中，避免匹配全部含连字符或句号条目。
  if (!qCompact) return 0;

  let best: any = 0;

  // 若字符小写化导致长度变化（如土耳其字母 `İ` -> `i\u0307`），改为基于 `tLower` 判定词界，防止索引偏移错位。
  const wordStartSource: any = tLower.length === tRaw.length ? tRaw : tLower;
  let firstLiteralIdx: any = -1;
  let wordStartLiteralIdx: any = -1;
  for (let from: any = 0; from <= tLower.length - qLower.length; ) {
    const idx: any = tLower.indexOf(qLower, from);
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

  const tokenIndexByCompactPos = new Map<any, any>();
  let compactPos: any = 0;
  for (let i: any = 0; i < tTokens.length; i++) {
    tokenIndexByCompactPos.set(compactPos, i);
    compactPos += tTokens[i].length;
  }
  let firstCompactIdx: any = -1;
  let wordStartIndex: any = -1;
  for (let from: any = 0; from <= tCompact.length - qCompact.length; ) {
    const idx: any = tCompact.indexOf(qCompact, from);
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
    const tokenScore: any = scoreOrderedTokenPrefixMatch(tTokens, qTokens);
    if (tokenScore > 0) best = Math.max(best, Math.max(SLASH_NAME_MIN_SCORE, tokenScore - lenPenalty));
  }

  if (!/\s/.test(qRaw)) {
    const acronymScore: any = scoreAcronymTokenMatch(tTokens, qCompact);
    if (acronymScore > 0) best = Math.max(best, Math.max(SLASH_NAME_MIN_SCORE, acronymScore - lenPenalty));
  }

  return best > 0 ? Math.max(SLASH_NAME_MIN_SCORE, best) : 0;
}

export function scoreSlashDescription(description?: any, rawQuery?: any): any {
  const qNormalized: any = normalizeSlashSpaces(rawQuery).normalize("NFC").trim();
  const qLower: any = qNormalized.toLowerCase().replace(/\s+/g, " ");
  if (!qLower) return 1;
  if (!compactSlashText(qNormalized)) return 0;
  const dLower: any = normalizeSlashSpaces(description).normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
  if (!dLower) return 0;
  const idx: any = dLower.indexOf(qLower);
  if (idx < 0) return 0;
  // 描述仅做连续子串低分兜底（< 2000），避免长描述抢占名称匹配结果。
  return 1000 + (idx === 0 ? 200 : 0) - Math.min(idx, 500);
}

// 名称字段命中保底 >= 2000，仅当全部名称均未命中时再回落描述连续子串兜底（< 2000）。
export function scoreSlashCandidate(rawQuery?: any, { names = [], description = "" }: any = {}): any {
  const q: any = normalizeSlashSpaces(rawQuery).trim();
  if (!q) return 1;
  let best: any = 0;
  for (const name of names) {
    if (!name) continue;
    const score: any = scoreSlashField(name, q);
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
function isSlashBoundaryAt(text?: any, index?: any, boundaryOffsets: any = null): any {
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
function locateAllSlashPrefixes(text?: any, prefix?: any, boundaryOffsets: any = null): any {
  const positions: any = [];
  if (!prefix) return positions;
  for (let from: any = 0; from <= text.length - prefix.length && positions.length < SLASH_COMMITTED_MAX_POSITIONS; ) {
    const idx: any = text.indexOf(prefix, from);
    if (idx < 0) break;
    if (isSlashBoundaryAt(text, idx, boundaryOffsets)) positions.push(idx);
    from = idx + 1;
  }
  return positions;
}

function assignOrderPreservingMinCost(rows?: any, cols?: any, costFn?: any): any {
  const rLen: any = rows.length;
  const cLen: any = cols.length;
  if (!rLen || !cLen || rLen > cLen) return [];
  const INF = 1e15;
  const dp: any = Array.from({ length: rLen + 1 }, () => new Float64Array(cLen + 1).fill(INF));
  const take: any = Array.from({ length: rLen + 1 }, () => new Uint8Array(cLen + 1));
  for (let c: any = 0; c <= cLen; c++) dp[0][c] = 0;
  for (let r: any = 1; r <= rLen; r++) {
    const maxC = cLen - (rLen - r);
    for (let c: any = r; c <= maxC; c++) {
      const skipCost: any = c > r ? dp[r][c - 1] : INF;
      const matchCost = dp[r - 1][c - 1] + costFn(rows[r - 1], cols[c - 1]);
      if (matchCost < skipCost) {
        dp[r][c] = matchCost;
        take[r][c] = 1;
      } else {
        dp[r][c] = skipCost;
      }
    }
  }
  const pairs: any = [];
  let r: any = rLen;
  let c: any = cLen;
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
function evaluateCommittedList(entries?: any, query?: any, normalizedText?: any, boundaryOffsets: any = null): any {
  const groups = new Map<any, any>();
  for (const entry of entries) {
    const prefix: any = normalizeSlashSpaces(entry?.prefix ?? "");
    if (!prefix) continue;
    let bucket: any = groups.get(prefix);
    if (!bucket) {
      bucket = [];
      groups.set(prefix, bucket);
    }
    bucket.push(entry);
  }
  const nextCommitted: any = [];
  let blocked: any = false;
  for (const [prefix, rawGroup] of groups) {
    const positions: any = locateAllSlashPrefixes(normalizedText, prefix, boundaryOffsets);
    if (!positions.length) continue;
    // 同 prefix 的多条已提交命令按原 start 升序做 1-to-1 保序最小偏移配对，避免前文大段粘贴或删除时多条命令碰撞丢弃。
    const ordered: any = rawGroup
      .map((entry?: any, idx?: any) => ({ entry, idx, start: Number.isInteger(entry.start) ? entry.start : 0 }))
      .sort((a?: any, b?: any) => a.start - b.start || a.idx - b.idx);
    const deduped: any = [];
    for (const item of ordered) {
      if (deduped.length && deduped[deduped.length - 1].start === item.start) {
        deduped[deduped.length - 1] = item;
      } else {
        deduped.push(item);
      }
    }
    const matched: any = [];
    if (deduped.length <= positions.length) {
      const pairs: any = assignOrderPreservingMinCost(deduped, positions, (item?: any, pos?: any) => Math.abs(pos - item.start));
      for (const [entryIdx, posIdx] of pairs) {
        matched.push({ entry: deduped[entryIdx].entry, activeStart: positions[posIdx] });
      }
    } else {
      const pairs: any = assignOrderPreservingMinCost(positions, deduped, (pos?: any, item?: any) => Math.abs(pos - item.start));
      for (const [posIdx, entryIdx] of pairs) {
        matched.push({ entry: deduped[entryIdx].entry, activeStart: positions[posIdx] });
      }
    }
    for (const { entry, activeStart } of matched) {
      const nextEntry: any = activeStart === entry.start ? entry : { ...entry, start: activeStart };
      nextCommitted.push(nextEntry);
      // 光标位于已提交命令尾空格及之后才抑制；光标移回命令名内部（query.end < activeStart + prefix.length）时允许重新联想修改。
      if (query && query.start === activeStart && query.end >= activeStart + prefix.length) {
        blocked = true;
      }
    }
  }
  return { nextCommitted, blocked };
}

function caseInsensitivePrefixLength(text?: any, start?: any, expectedLower?: any): any {
  if (start < 0 || start > text.length) return -1;
  if (!expectedLower.length) return 0;
  let matched: any = "";
  let idx: any = start;
  while (idx < text.length && matched.length < expectedLower.length) {
    // 按完整 Unicode 码点步进，避免拆分 UTF-16 代理对（如非 BMP 大小写字母 `𐐀`）导致前缀匹配误判。
    const cp: any = text.codePointAt(idx);
    const step: any = cp > 0xffff ? 2 : 1;
    const lower: any = text.slice(idx, idx + step).toLowerCase();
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
function evaluateEscapedEntry(entry?: any, query?: any, normalizedText?: any, hasPromptText?: any, boundaryOffsets: any = null): any {
  const rawDismissed: any = normalizeSlashSpaces(entry?.queryRaw ?? "");
  const dismissedLower: any = rawDismissed.toLowerCase();
  if (hasPromptText) {
    // 在原串坐标系下做大小写无关前缀匹配并计算实际消耗码元数，
    // 兼顾前文含 `İ`（如 `İ /open`）及查询词内部含 `İ`（如 `/İopen`）两类变长小写化场景，彻底消除起点漂移。
    const expectedLower = `/${dismissedLower}`;
    const rawPrefixLen: any = Number.isInteger(entry.rawLen) && entry.rawLen >= 1 ? entry.rawLen : 1 + rawDismissed.length;
    const matchAt = (pos: any) => {
      if (pos < 0 || pos >= normalizedText.length || !isSlashBoundaryAt(normalizedText, pos, boundaryOffsets)) return -1;
      return caseInsensitivePrefixLength(normalizedText, pos, expectedLower);
    };
    let activeStart: any = -1;
    let matchedLen: any = -1;
    if (Number.isInteger(entry.start)) {
      const len: any = matchAt(entry.start);
      if (len >= 0) {
        activeStart = entry.start;
        matchedLen = len;
      }
    }
    if (activeStart < 0 && Number.isInteger(entry.tailLen) && entry.tailLen >= 0) {
      // 仅按“尾部剩余长度”精确重定位（应对前文插删字符或定时前导空格，含空 `/` 场景），
      // 禁止全文扫描重定位，避免 `/open /open` 退格删改第一条后漂移误抑制第二条。
      const candidateStart = normalizedText.length - entry.tailLen - rawPrefixLen;
      const len: any = matchAt(candidateStart);
      if (len >= 0) {
        activeStart = candidateStart;
        matchedLen = len;
      }
    }
    if (activeStart < 0) return { nextEntry: null, blocked: false };
    const nextTailLen: any = Math.max(0, normalizedText.length - (activeStart + matchedLen));
    const nextEntry: any =
      activeStart === entry.start && entry.tailLen === nextTailLen && entry.rawLen === matchedLen
        ? entry
        : { ...entry, start: activeStart, tailLen: nextTailLen, rawLen: matchedLen };
    if (!query || query.start !== activeStart) {
      // 原文仍在时，临时输入非法字符（如 `,`、`/`、双空格）、框选选区或在后方另起 `/` 均保留原 Esc 抑制。
      return { nextEntry, blocked: false };
    }
    return { nextEntry, blocked: true };
  }
  if (!query || query.start !== entry.start) return { nextEntry: null, blocked: false };
  const currentRaw: any = normalizeSlashSpaces(query.raw ?? query.query ?? "").toLowerCase();
  if (!currentRaw.startsWith(dismissedLower)) return { nextEntry: null, blocked: false };
  return { nextEntry: entry, blocked: true };
}

export function recordSlashSuppression(suppressed?: any, entry?: any): any {
  if (!entry || (entry.reason !== "escaped" && entry.reason !== "committed")) return suppressed ?? null;
  const scope: any = entry.scope ?? "";
  let state: any;
  if (suppressed && suppressed.scope === scope && !suppressed.reason) {
    state = {
      scope,
      escaped: suppressed.escaped || null,
      committed: Array.isArray(suppressed.committed) ? [...suppressed.committed] : [],
    };
  } else if (suppressed && suppressed.scope === scope && suppressed.reason) {
    state = {
      scope,
      escaped: suppressed.reason === "escaped" ? suppressed : null,
      committed: suppressed.reason === "committed" ? [suppressed] : [],
    };
  } else {
    state = { scope, escaped: null, committed: [] };
  }
  if (entry.reason === "escaped") {
    state.escaped = entry;
  } else {
    state.committed = state.committed.filter((item: any) => !(item.start === entry.start && item.prefix === entry.prefix));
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
export function evaluateSlashSuppression(suppressed?: any, query?: any, { promptText, scope = "", boundaryOffsets = null }: any = {}): any {
  if (!suppressed) return { nextSuppressed: null, blocked: false };
  if (suppressed.scope != null && suppressed.scope !== scope) {
    return { nextSuppressed: null, blocked: false };
  }
  const hasPromptText = typeof promptText === "string";
  const normalizedText: any = normalizeSlashSpaces(promptText ?? "");

  if (suppressed.reason === "committed") {
    const { nextCommitted, blocked } = evaluateCommittedList([suppressed], query, normalizedText, boundaryOffsets);
    return { nextSuppressed: nextCommitted[0] || null, blocked };
  }
  if (suppressed.reason === "escaped") {
    const { nextEntry, blocked } = evaluateEscapedEntry(suppressed, query, normalizedText, hasPromptText, boundaryOffsets);
    return { nextSuppressed: nextEntry, blocked };
  }

  let blocked: any = false;
  let nextEscaped: any = null;
  if (suppressed.escaped) {
    const res: any = evaluateEscapedEntry(suppressed.escaped, query, normalizedText, hasPromptText, boundaryOffsets);
    nextEscaped = res.nextEntry;
    if (res.blocked) blocked = true;
  }
  let nextCommitted: any = [];
  if (Array.isArray(suppressed.committed) && suppressed.committed.length) {
    const res: any = evaluateCommittedList(suppressed.committed, query, normalizedText, boundaryOffsets);
    nextCommitted = res.nextCommitted;
    if (res.blocked) blocked = true;
  }
  if (!nextEscaped && !nextCommitted.length) {
    return { nextSuppressed: null, blocked: false };
  }
  return {
    nextSuppressed: { scope: suppressed.scope ?? scope, escaped: nextEscaped, committed: nextCommitted },
    blocked,
  };
}

// 行内 `@` 工作区文件/目录提及实时触发与 Esc 抑制规则（与 file-mentions.js 保持同一分隔符口径）：
// - 严格防邮箱误触（仅允许行首、空白、原子节点边界或中英文常见分隔符 `([{\uFF08\u3010，。、；：！？,;:!?` 后触发）；
// - 同时支持普通无引号 `@query` 与含空格未闭合引号 `@"query with space`；
// - Esc 抑制按精确起点与尾部剩余长度重定位，退格修改或删除 `@` 后自动解除抑制。
const AT_QUERY_MAX_LENGTH = 160;
const AT_TRIGGER_DELIMITERS = new Set<any>([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
const AT_UNQUOTED_STOP_RE = /[\s\u00A0@"'`<>，。、；：！？（）【】《》「」『』“”‘’,;!?]/;

/**
 * @param {string} text
 * @param {number} index
 * @param {number} [boundary]
 * @param {{ has?: (value: number) => boolean } | null} [boundaryOffsets]
 * @returns {boolean}
 */
function isAtBoundaryAt(text?: any, index?: any, boundary: any = 0, boundaryOffsets: any = null): any {
  if (index === boundary || index === 0) return true;
  if (index < 0 || index > text.length) return false;
  const prev: any = text[index - 1];
  if (/\s/.test(prev) || AT_TRIGGER_DELIMITERS.has(prev)) return true;
  return typeof boundaryOffsets?.has === "function" && boundaryOffsets.has(index);
}

/**
 * @param {any} snapshot
 * @param {{ minStart?: number }} [options]
 */
export function readAtQuery(snapshot?: any, { minStart }: any = {}): any {
  if (!snapshot) return null;
  const rawStart: any = snapshot.selectionStart;
  const rawEnd: any = snapshot.selectionEnd;
  if (rawStart !== rawEnd) return null;
  if (snapshot.collapsed === false) return null;
  const value: any = String(snapshot.value ?? "");
  const cursor: any = Math.min(value.length, Math.max(0, Number.isInteger(rawStart) ? rawStart : 0));
  const effectiveMinStart: any = Number.isFinite(minStart) ? minStart : Number.isFinite(snapshot.minStart) ? snapshot.minStart : 0;
  const boundary: any = Math.min(cursor, Math.max(0, effectiveMinStart));
  const scanStart: any = Math.max(boundary, cursor - AT_QUERY_MAX_LENGTH - 3);
  const lineStart: any = Math.max(scanStart, value.lastIndexOf("\n", cursor - 1) + 1);

  // 1) 未闭合引号模式 `@"query with space`（允许含空格，行内无未转义闭合引号）
  for (let i: any = cursor - 1; i >= lineStart; i--) {
    if (value[i] === "@" && i + 1 < cursor && value[i + 1] === '"') {
      if (!isAtBoundaryAt(value, i, boundary, snapshot.tokenOffsets)) break;
      const inner: any = value.slice(i + 2, cursor);
      if (inner.length > AT_QUERY_MAX_LENGTH) break;
      let hasUnescapedQuote: any = false;
      let unescaped: any = "";
      for (let k: any = 0; k < inner.length; k++) {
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
        const raw: any = value.slice(i + 1, cursor);
        return {
          query: unescaped,
          raw,
          quoted: true,
          start: i,
          end: cursor,
        };
      }
      break;
    }
  }

  // 2) 普通无引号模式 `@query`
  let pos: any = cursor - 1;
  while (pos >= lineStart) {
    const ch: any = value[pos];
    if (ch === "@") {
      if (!isAtBoundaryAt(value, pos, boundary, snapshot.tokenOffsets)) return null;
      const raw: any = value.slice(pos + 1, cursor);
      if (raw.length > AT_QUERY_MAX_LENGTH) return null;
      return {
        query: raw,
        raw,
        quoted: false,
        start: pos,
        end: cursor,
      };
    }
    if (AT_UNQUOTED_STOP_RE.test(ch)) return null;
    pos--;
  }
  return null;
}

export function recordAtSuppression(suppressed?: any, entry?: any): any {
  if (!entry || entry.reason !== "escaped") return suppressed ?? null;
  const scope: any = entry.scope ?? "";
  return {
    scope,
    escaped: entry,
  };
}

/**
 * @param {any} suppressed
 * @param {any} query
 * @param {{ promptText?: string, scope?: string, boundaryOffsets?: { has?: (value: number) => boolean } | null }} [options]
 */
export function evaluateAtSuppression(suppressed?: any, query?: any, { promptText, scope = "", boundaryOffsets = null }: any = {}): any {
  if (!suppressed) return { nextSuppressed: null, blocked: false };
  if (suppressed.scope != null && suppressed.scope !== scope) {
    return { nextSuppressed: null, blocked: false };
  }
  const entry: any = suppressed.reason === "escaped" ? suppressed : suppressed.escaped;
  if (!entry) return { nextSuppressed: null, blocked: false };
  const hasPromptText = typeof promptText === "string";
  const rawDismissed: any = String(entry.queryRaw ?? "");
  const dismissedLower: any = rawDismissed.toLowerCase();

  if (hasPromptText) {
    const expectedLower = `@${dismissedLower}`;
    const rawPrefixLen: any = Number.isInteger(entry.rawLen) && entry.rawLen >= 1 ? entry.rawLen : 1 + rawDismissed.length;
    const matchAt = (pos: any) => {
      if (pos < 0 || pos >= promptText.length || !isAtBoundaryAt(promptText, pos, 0, boundaryOffsets)) return -1;
      return caseInsensitivePrefixLength(promptText, pos, expectedLower);
    };
    let activeStart: any = -1;
    let matchedLen: any = -1;
    if (Number.isInteger(entry.start)) {
      const len: any = matchAt(entry.start);
      if (len >= 0) {
        activeStart = entry.start;
        matchedLen = len;
      }
    }
    if (activeStart < 0 && Number.isInteger(entry.tailLen) && entry.tailLen >= 0) {
      const candidateStart = promptText.length - entry.tailLen - rawPrefixLen;
      const len: any = matchAt(candidateStart);
      if (len >= 0) {
        activeStart = candidateStart;
        matchedLen = len;
      }
    }
    if (activeStart < 0) return { nextSuppressed: null, blocked: false };
    const nextTailLen: any = Math.max(0, promptText.length - (activeStart + matchedLen));
    const nextEntry: any =
      activeStart === entry.start && entry.tailLen === nextTailLen && entry.rawLen === matchedLen
        ? entry
        : { ...entry, start: activeStart, tailLen: nextTailLen, rawLen: matchedLen };
    const nextSuppressed: any = suppressed.reason === "escaped" ? nextEntry : { scope: suppressed.scope ?? scope, escaped: nextEntry };
    if (!query || query.start !== activeStart) {
      return { nextSuppressed, blocked: false };
    }
    return { nextSuppressed, blocked: true };
  }

  if (!query || query.start !== entry.start) return { nextSuppressed: null, blocked: false };
  const currentRaw: any = String(query.raw ?? query.query ?? "").toLowerCase();
  if (!currentRaw.startsWith(dismissedLower)) return { nextSuppressed: null, blocked: false };
  return { nextSuppressed: suppressed, blocked: true };
}

// 用户要求参考 Codex App 优化 Codex 编辑区 Skill 标签体验：
// - normalizeSkillFilePath / canonicalSkillPathKey / isOpenableSkillPath：已统一收口至根目录单一真源 skill-path.js；
// - parsePastedCodexSkills：仅接受带本产品 Skill 标记且路径以 `SKILL.md` 结尾的 HTML 节点，或纯文本 `[$name](...SKILL.md)` 链接，仅用于 Codex 实例。
// 同步核对：skill-path.js、prompt-editor.js、prosemirror-prompt.js、session-composer.js、local-files.js 与 messages/media.js。
const PASTED_SKILL_NAME_RE = /^[\p{L}_][\p{L}\p{N}_.:/-]*$/u;
const PASTED_MARKDOWN_SKILL_RE = /\[(\$[\p{L}_][\p{L}\p{N}_.:/-]*)\]\((<[^>\r\n]+?>|[^)\r\n]+?)\)/gu;
const PASTED_BLOCK_TAGS = new Set<any>(["DIV", "P", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6", "PRE"]);
const PASTED_CONTAINER_BLOCKS = new Set<any>(["BODY", "UL", "OL", "TABLE", "TBODY", "THEAD", "TFOOT", "TR", "BLOCKQUOTE", "DIV", "SECTION", "ARTICLE"]);

export function sanitizeDisplayName(value?: any): any {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, 256);
}

function extractClipboardHtmlFragment(html?: any): any {
  const startMarker = "<!--StartFragment-->";
  const endMarker = "<!--EndFragment-->";
  const startIdx: any = html.indexOf(startMarker);
  if (startIdx < 0) return html;
  const bodyStart = startIdx + startMarker.length;
  const endIdx: any = html.indexOf(endMarker, bodyStart);
  return endIdx >= bodyStart ? html.slice(bodyStart, endIdx) : html.slice(bodyStart);
}

function parsePastedInlineMentionsCore(
  html?: any,
  {
    backend = "codex",
    includeSkills = true,
    includeFileMentions = true,
    includeInlineQuotes = false,
    includeLeadBadges = false,
    includeOrder = true,
    allowAbsoluteFileMentions = false,
  }: any = {},
): any {
  if (typeof html !== "string" || typeof DOMParser !== "function") return null;
  const mayHaveSkill: any = includeSkills && html.includes("data-skill-path");
  const mayHaveFile: any = includeFileMentions && html.includes("data-file-mention-path");
  const mayHaveInlineQuote: any = includeInlineQuotes && html.includes("data-inline-quote-text");
  const mayHaveGoal: any = includeLeadBadges && html.includes("data-elves-goal");
  const mayHaveScheduled: any = includeLeadBadges && html.includes("data-elves-scheduled");
  const mayHaveCompact: any = includeLeadBadges && html.includes("data-elves-compact");
  if (!mayHaveSkill && !mayHaveFile && !mayHaveInlineQuote && !mayHaveGoal && !mayHaveScheduled && !mayHaveCompact) return null;
  const targetBackend: any = backend === "claude" || backend === "antigravity" ? backend : "codex";
  let doc: any = null;
  try {
    doc = new DOMParser().parseFromString(extractClipboardHtmlFragment(html), "text/html");
  } catch {
    return null;
  }
  const root: any = doc?.body;
  if (!root) return null;
  let text: any = "";
  let hasContent: any = false;
  let pendingBlockBreak: any = false;
  let inlineOrder: any = 0;
  let hasGoal = false;
  let hasCompact = false;
  let scheduledAtMs: number | null = null;
  const skills: any = [];
  const fileMentions: any = [];
  const inlineQuotes: any = [];
  const appendBlockBreak = () => {
    if (hasContent && !text.endsWith("\n")) text += "\n";
    pendingBlockBreak = false;
  };
  const visit = (node?: any, parentTag: any = "BODY", inPre: any = false) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const data: any = String(node.data ?? "").replace(/\r\n?/g, "\n");
      if (!data) return;
      // 忽略 marked/浏览器在块级容器边界插入的纯缩进与格式化换行文本节点，防止与 appendBlockBreak() 重复叠加空行。
      if (!inPre && /^[ \t\n]+$/.test(data) && data.includes("\n") && (!hasContent || pendingBlockBreak || PASTED_CONTAINER_BLOCKS.has(parentTag))) {
        return;
      }
      if (pendingBlockBreak) appendBlockBreak();
      text += data;
      hasContent = true;
      return;
    }
    if (node.nodeType !== 1) return;
    if (node.hasAttribute?.("data-prompt-tail")) return;
    const cls: any = node.classList;
    if (cls?.contains?.("inline-goal") || cls?.contains?.("inline-scheduled") || cls?.contains?.("inline-compact")) {
      // 用户要求（2026-12-22 / 定时压缩扩展）：支持目标模式、定时发送与定时压缩标记复制粘贴还原；
      // 仅识别带 data-elves-goal="1" / data-elves-scheduled="1" / data-elves-compact="1" 且可见文字非空的本产品标记，防止外部 HTML 误注入或泄漏标签文字。
      if (includeLeadBadges) {
        if (node.getAttribute?.("data-elves-goal") === "1" && sanitizeDisplayName(node.textContent || "")) {
          hasGoal = true;
          hasContent = true;
        } else if (node.getAttribute?.("data-elves-scheduled") === "1" && sanitizeDisplayName(node.textContent || "")) {
          const parsedMs = Number(node.getAttribute?.("data-scheduled-at-ms") || "");
          if (scheduledAtMs == null && Number.isSafeInteger(parsedMs) && parsedMs > 0) {
            scheduledAtMs = parsedMs;
            hasContent = true;
          }
        } else if (node.getAttribute?.("data-elves-compact") === "1" && sanitizeDisplayName(node.textContent || "")) {
          hasCompact = true;
          hasContent = true;
        }
      }
      return;
    }
    if (includeLeadBadges && node.getAttribute?.("data-elves-goal") === "1") {
      if (sanitizeDisplayName(node.textContent || "")) {
        hasGoal = true;
        hasContent = true;
      }
      return;
    }
    if (includeLeadBadges && node.getAttribute?.("data-elves-scheduled") === "1") {
      const parsedMs = Number(node.getAttribute?.("data-scheduled-at-ms") || "");
      if (sanitizeDisplayName(node.textContent || "") && scheduledAtMs == null && Number.isSafeInteger(parsedMs) && parsedMs > 0) {
        scheduledAtMs = parsedMs;
        hasContent = true;
      }
      return;
    }
    if (includeLeadBadges && node.getAttribute?.("data-elves-compact") === "1") {
      if (sanitizeDisplayName(node.textContent || "")) {
        hasCompact = true;
        hasContent = true;
      }
      return;
    }
    if (includeInlineQuotes) {
      const hasElvesQuoteMarker: any = Boolean(
        node.getAttribute?.("data-elves-inline-quote") === "1" || cls?.contains?.("inline-quote") || cls?.contains?.("message-inline-quote"),
      );
      const rawQuoteText: any = node.getAttribute?.("data-inline-quote-text") || "";
      if (hasElvesQuoteMarker && rawQuoteText) {
        const visibleText: any = sanitizeDisplayName(node.querySelector?.(".inline-quote-label")?.textContent || node.textContent || "");
        if (!visibleText) return;
        const normalized: any = normalizeQuoteInput({
          kind: node.getAttribute?.("data-kind") === "code" ? "code" : "message",
          role: node.getAttribute?.("data-role") || undefined,
          sourceMessageId: node.getAttribute?.("data-inline-quote-source-message-id") || undefined,
          sourceThreadId: node.getAttribute?.("data-inline-quote-source-thread-id") || undefined,
          language: node.getAttribute?.("data-inline-quote-language") || undefined,
          placement: "inline",
          text: rawQuoteText,
        });
        if (normalized && isInlineQuoteCandidate(normalized)) {
          const isPartial = visibleText !== sanitizeDisplayName(normalized.text);
          if (!isPartial) {
            if (pendingBlockBreak) appendBlockBreak();
            inlineQuotes.push({
              ...normalized,
              placement: "inline",
              _offset: text.length,
              ...(includeOrder ? { _order: inlineOrder++ } : {}),
            });
            hasContent = true;
            return;
          }
        }
      }
    }
    if (includeFileMentions) {
      const hasElvesFileMarker: any = Boolean(
        node.getAttribute?.("data-elves-file-mention") === "1" || cls?.contains?.("inline-file") || cls?.contains?.("message-file-mention"),
      );
      const rawPathAttr: any = node.getAttribute?.("data-file-mention-path") || "";
      if (hasElvesFileMarker && rawPathAttr) {
        const parsed: any = parseEditableFileMentionPath(rawPathAttr, { allowAbsolute: allowAbsoluteFileMentions === true });
        const visibleText: any = sanitizeDisplayName(node.querySelector?.(".inline-file-name")?.textContent || node.textContent || "");
        if (!visibleText) return;
        if (parsed.path) {
          const dirAttr: any = node.getAttribute?.("data-file-mention-dir");
          const isDir: any = dirAttr === "true" || dirAttr === "1" || parsed.isDirHint;
          const unresolved = node.getAttribute?.("data-file-mention-unresolved") === "true";
          const rawProjectId: any = String(node.getAttribute?.("data-file-mention-project-id") || "").trim();
          const projectId: any = rawProjectId && !/[\u0000-\u001f\u007f]/u.test(rawProjectId) ? rawProjectId.slice(0, 160) : "";
          const expectedDisplay: any = sanitizeDisplayName(node.getAttribute?.("data-file-mention-display") || "");
          const base = `${parsed.path.split("/").at(-1) || parsed.path}${isDir ? "/" : ""}`;
          const isPartial: any = Boolean(expectedDisplay && visibleText !== expectedDisplay && visibleText !== base && visibleText !== parsed.path);
          if (!isPartial) {
            if (pendingBlockBreak) appendBlockBreak();
            fileMentions.push({
              path: parsed.path,
              name: parsed.path.split("/").at(-1) || parsed.path,
              isDir,
              ...(parsed.isAbsolute ? { isAbsolute: true } : {}),
              unresolved,
              ...(projectId ? { projectId } : {}),
              _offset: text.length,
              ...(includeOrder ? { _order: inlineOrder++ } : {}),
            });
            hasContent = true;
            return;
          }
        }
      }
    }
    if (includeSkills) {
      const hasElvesMarker: any = Boolean(
        cls?.contains?.("inline-skill") || cls?.contains?.("message-skill") || node.getAttribute?.("data-elves-skill") === "1",
      );
      const rawPath: any = normalizeSkillFilePath(node.getAttribute?.("data-skill-path") || "");
      const rawName: any = String(node.getAttribute?.("data-skill-name") || "").trim();
      const cmdBackend: any = commandSkillBackendFromPath(rawPath);
      const cmdNameRe: any = typeof COMMAND_SKILL_NAME_RE !== "undefined" ? COMMAND_SKILL_NAME_RE : /^[\p{L}\p{N}\p{M}_.:-]{1,256}$/u;
      const matchesTargetBackend: any =
        targetBackend === "codex"
          ? !cmdBackend && PASTED_SKILL_NAME_RE.test(rawName) && isOpenableSkillPath(rawPath)
          : cmdBackend === targetBackend && cmdNameRe.test(rawName);
      // 安全与后端隔离边界：
      // - Codex 仅还原携带本产品 Skill 标记、通过本地绝对路径白名单且以 SKILL.md 结尾的标签；
      // - Claude / Antigravity 仅还原同后端虚拟命令路径（claude-skill:* / antigravity-skill:*）标签，严禁跨后端混入。
      if (hasElvesMarker && rawPath && rawName) {
        const attrDisplay: any = sanitizeDisplayName(node.getAttribute?.("data-skill-display-name") || "");
        const textContent: any = sanitizeDisplayName(node.textContent || "");
        // 跨节点拖选仅擦到气泡 Skill 图标或前缘偏移 0 时，浏览器剪贴板会带出空文字外壳，直接跳过以防伪造整枚 Skill。
        if (!textContent) return;
        // 若用户仅在气泡中半选了标签名称的一部分文字，则回退按普通文本处理，避免误把残缺选区还原为完整 Skill。
        const isPartialSelection: any = !!attrDisplay && textContent !== attrDisplay && textContent !== rawName;
        if (matchesTargetBackend && !isPartialSelection) {
          if (pendingBlockBreak) appendBlockBreak();
          const displayName: any = attrDisplay || textContent;
          skills.push({
            name: rawName,
            path: rawPath,
            ...(cmdBackend ? { backend: cmdBackend, command: rawName } : {}),
            ...(displayName && displayName !== rawName ? { displayName } : {}),
            _offset: text.length,
            ...(includeOrder ? { _order: inlineOrder++ } : {}),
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
    const tag: any = String(node.tagName || "").toUpperCase();
    if (tag === "BR") {
      pendingBlockBreak = false;
      text += "\n";
      hasContent = true;
      return;
    }
    if (tag === "STYLE" || tag === "SCRIPT" || tag === "NOSCRIPT" || tag === "TEMPLATE") return;
    const block: any = PASTED_BLOCK_TAGS.has(tag);
    if (block && hasContent) appendBlockBreak();
    const nextInPre: any = inPre || tag === "PRE";
    for (const child of node.childNodes || []) visit(child, tag, nextInPre);
    if (block && hasContent) pendingBlockBreak = true;
  };
  for (const child of Array.from(root.childNodes || [])) visit(child, "BODY", false);
  return { text, skills, fileMentions, inlineQuotes, hasGoal: scheduledAtMs != null ? false : hasGoal, scheduledAtMs, hasCompact };
}

export function parsePastedSkillsFromHtml(html?: any, backend: any = "codex"): any {
  const parsed: any = parsePastedInlineMentionsCore(html, {
    backend,
    includeSkills: true,
    includeFileMentions: false,
    includeOrder: false,
  });
  if (!parsed?.skills?.length) return null;
  return { text: parsed.text, skills: parsed.skills };
}

function parsePastedSkillsFromPlain(plain?: any): any {
  const source: any = String(plain ?? "").replace(/\r\n?/g, "\n");
  if (!source || !source.includes("[$")) return null;
  let text: any = "";
  let cursor: any = 0;
  const skills: any = [];
  PASTED_MARKDOWN_SKILL_RE.lastIndex = 0;
  for (const match of source.matchAll(PASTED_MARKDOWN_SKILL_RE)) {
    const full: any = match[0];
    const index: any = match.index ?? 0;
    const name: any = match[1].slice(1);
    let rawPath: any = match[2].trim();
    if (rawPath.startsWith("<") && rawPath.endsWith(">")) rawPath = rawPath.slice(1, -1).trim();
    if (/^file:/i.test(rawPath)) rawPath = decodeLocalSkillUri(rawPath);
    const normalizedPath: any = normalizeSkillFilePath(rawPath);
    if (!PASTED_SKILL_NAME_RE.test(name) || !isOpenableSkillPath(normalizedPath) || !SKILL_MD_PATH_RE.test(normalizedPath)) {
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

export function parsePastedCodexSkills({ html = "", plain = "", backend = "codex" }: any = {}): any {
  const targetBackend: any = backend === "claude" || backend === "antigravity" ? backend : "codex";
  return parsePastedSkillsFromHtml(html, targetBackend) || (targetBackend === "codex" ? parsePastedSkillsFromPlain(plain) : null);
}

/**
 * 解析剪贴板 HTML 中携带 `data-elves-file-mention="1"` 的行内工作区文件/目录提及芯片，
 * 供粘贴链路还原为编辑区原子节点；半选残缺选区或空文字外壳自动回退纯文本/忽略，防止伪造芯片。
 */
export function parsePastedFileMentionsFromHtml(html?: any): any {
  const parsed: any = parsePastedInlineMentionsCore(html, {
    backend: "codex",
    includeSkills: false,
    includeFileMentions: true,
    includeOrder: false,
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
export function parsePastedInlineMentionsFromHtml(html?: any, optionsOrBackend: any = "codex"): any {
  const backend: any = typeof optionsOrBackend === "string" ? optionsOrBackend : optionsOrBackend?.backend || "codex";
  const allowAbsoluteFileMentions = typeof optionsOrBackend === "object" && optionsOrBackend?.allowAbsoluteFileMentions === true;
  const parsed: any = parsePastedInlineMentionsCore(html, {
    backend,
    includeSkills: true,
    includeFileMentions: true,
    includeInlineQuotes: true,
    includeLeadBadges: true,
    includeOrder: true,
    allowAbsoluteFileMentions,
  });
  if (
    !parsed ||
    (!parsed.skills.length &&
      !parsed.fileMentions.length &&
      !parsed.inlineQuotes.length &&
      !parsed.hasGoal &&
      !parsed.hasCompact &&
      parsed.scheduledAtMs == null)
  ) {
    return null;
  }
  return parsed;
}

export function parseGoalPrefix(value?: any, backend: any = "codex"): any {
  // 全后端均允许前导空白（与后端 quote_refs::is_goal_slash_prompt 的 trim_start 规则保持一致）；
  // Antigravity 原生仅识别精确 `/goal`，不把 `/gooal` 当作目标前缀；Codex/Claude 保留 `/gooal` 容错前缀。
  const pattern: any = backend === "antigravity" ? /^\s*(\/goal)(?=\s|$)\s*/i : /^\s*(\/go+al)(?=\s|$)\s*/i;
  const match: any = pattern.exec(String(value ?? ""));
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
export function resolveTypedGoalPrefix(
  text?: any,
  { backend = "codex", backendGoalReady = true, selectedSkills = [], unsupportedGoalControl = null }: any = {},
): any {
  if (!backendGoalReady) return null;
  if (backend === "antigravity" && typeof unsupportedGoalControl === "function" && unsupportedGoalControl(text)) {
    return null;
  }
  const raw: any = parseGoalPrefix(text, backend);
  if (!raw) return null;
  if (Array.isArray(selectedSkills) && selectedSkills.some((skill: any) => (skill._offset ?? 0) < raw.tokenEnd)) {
    return null;
  }
  return { start: raw.start, end: raw.end, tokenEnd: raw.tokenEnd };
}

export function resolveSessionSkillContext(threadId?: any, backend?: any, instanceId?: any): any {
  const baseScope = `thread:${threadId}`;
  const basePayload: any = { threadId };
  if (backend !== "claude" && backend !== "antigravity") {
    return { scope: baseScope, payload: basePayload };
  }
  if (!instanceId) return null;
  return {
    scope: `${backend}:${instanceId}:${baseScope}`,
    payload: { ...basePayload, backend, instanceId },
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
export function resolveSessionSkillList(
  scope?: any,
  { skillScope = "", skillChoices = [], skillCatalogs = null, globalSkillChoices = [], skillScopeKey = (value: any) => value }: any = {},
): any {
  if (!scope) return Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
  // 单一真相源：优先读取共享 skillCatalogs，避免主面板平行镜像 skillChoices 过时时遮挡最新目录；
  // 仅当共享目录尚无记录时，兼容回退调用方传入的 skillChoices（如未填充 skillCatalogs 的既有测试夹具）。
  const record: any = skillCatalogs?.get?.(skillScopeKey(scope));
  if (record && Array.isArray(record.data)) {
    if (typeof record.backend === "string" && ["claude", "antigravity"].includes(record.backend)) return record.data;
    const allowedGlobals: any = Array.isArray(record.globalPaths) ? new Set<any>(record.globalPaths) : null;
    const globals: any = Array.isArray(globalSkillChoices)
      ? allowedGlobals
        ? globalSkillChoices.filter((skill: any) => typeof skill?.path === "string" && allowedGlobals.has(skill.path))
        : globalSkillChoices
      : [];
    return [...globals, ...record.data];
  }
  if (skillScope === scope && Array.isArray(skillChoices) && skillChoices.length) return skillChoices;
  if (scope.startsWith("claude:") || scope.startsWith("antigravity:")) return [];
  return Array.isArray(globalSkillChoices) ? globalSkillChoices : [];
}

// 显式 `/` 菜单视图状态机（idle | loading | ready | error）：
// 统一由显式状态对象驱动渲染，不再反向读写 DOM dataset 属性或到处传递 preserveError 补丁标记。
export function deriveSlashMenuViewState(
  prev?: any,
  { queryKey = "", hasEntries = false, hasSkills = false, catalogUsable = false, catalogPending = false, explicitError = "", reason = "interactive" }: any = {},
): any {
  if (!queryKey) return { phase: "idle", queryKey: "", errorMessage: "" };
  const prevState: any = prev && typeof prev === "object" ? prev : { phase: "idle", queryKey: "", errorMessage: "" };
  const normalizedError: any = typeof explicitError === "string" ? explicitError : "";
  const isPassive = reason === "passive";
  const keepPrevError: any =
    !normalizedError && isPassive && prevState.phase === "error" && prevState.queryKey === queryKey && !catalogUsable && !catalogPending;
  const effectiveError: any = normalizedError || (keepPrevError ? prevState.errorMessage || "读取 Skill 列表失败" : "");
  if (effectiveError) {
    return { phase: "error", queryKey, errorMessage: effectiveError };
  }
  const loading: any = !catalogUsable && catalogPending;
  if (loading && !hasSkills) {
    return { phase: "loading", queryKey, errorMessage: "" };
  }
  if (!hasEntries && !loading) {
    return { phase: "idle", queryKey: "", errorMessage: "" };
  }
  return { phase: "ready", queryKey, errorMessage: "" };
}

export function classifyInlineSendFailure(action?: any, threadId?: any, error?: any): any {
  const code: any = Number.isSafeInteger(error?.code) ? error.code : null;
  const msg: any = typeof error?.message === "string" ? error.message : "";
  const backendAuthRequired: any = error?.backendAuthRequired === true || code === 424;
  const isLocalPolicyReject: any = code === 403 && /只读|暂存|远程|未开启|已关闭|不支持|无权/u.test(msg);
  // 用户要求（2026-12-09）：账号未登录（backendAuthRequired / 424）发送失败时仅通过顶部 Toast 提醒“账号未登录”，
  // 不在会话正文内渲染内联错误条（新建会话与已有会话保持一致）；其他阻断错误继续按正文内联错误展示。
  const inline: any =
    action === "send" &&
    !!threadId &&
    !isLocalPolicyReject &&
    !backendAuthRequired &&
    ([401, 402, 403, 500, 502, 503, 504].includes(code) ||
      /authentication|unauthorized|please\s+sign\s+in|forbidden|not\s+logged\s+in|subscription_required|billing|credit\s+balance|unsupported_country_region_territory|exited\s+with\s+code|未登录|登录已过期|鉴权|余额不足|订阅受限|进程已退出|启动失败|历史读取器|尚未投递/iu.test(
        msg,
      ));
  return { inline, code, message: msg, backendAuthRequired };
}

// 用户要求全部模型菜单（含主输入区、侧边会话、设置及任务）统一最小宽度 250px、最大 350px，
// 按内容自适应并保留视口两侧 8px 安全边距。
export function fitFloatingModelMenu(menu?: any, anchor?: any): any {
  if (!anchor || !menu || menu.hidden) return;
  const viewport: any = window.visualViewport;
  const top: any = viewport?.offsetTop || 0,
    left: any = viewport?.offsetLeft || 0;
  const width: any = viewport?.width || window.innerWidth,
    height: any = viewport?.height || window.innerHeight;
  const box: any = anchor.getBoundingClientRect(),
    gap = 4,
    padding = 8;
  const above: any = Math.max(0, box.top - top - gap - padding);
  const below: any = Math.max(0, top + height - box.bottom - gap - padding);
  const limit: any = Math.min(560, height * 0.8, Math.max(above, below));
  const availableWidth: any = Math.max(0, width - padding * 2);
  menu.style.width = "max-content";
  menu.style.minWidth = `${Math.min(MODEL_MENU_MIN_WIDTH, availableWidth)}px`;
  menu.style.maxWidth = `${Math.min(MODEL_MENU_MAX_WIDTH, availableWidth)}px`;
  menu.style.maxHeight = `${limit}px`;
  menu.querySelector?.(".effort-options")?.style.setProperty("max-height", `${Math.max(0, (limit - 80) * 0.45)}px`);
  const upwards: any = below < menu.getBoundingClientRect().height && above > below;
  const available: any = Math.min(560, height * 0.8, upwards ? above : below);
  menu.style.maxHeight = `${available}px`;
  menu.querySelector?.(".effort-options")?.style.setProperty("max-height", `${Math.max(0, (available - 80) * 0.45)}px`);
  const actual: any = menu.getBoundingClientRect();
  menu.style.left = `${menuHorizontalLeft(box, actual.width, { left, width }, padding)}px`;
  menu.style.top = `${upwards ? box.top - gap - actual.height : box.bottom + gap}px`;
  menu.dataset.direction = upwards ? "up" : "down";
}

// 审批区与主/侧输入区共享的避让与顶部约束计算：
// 审批/问答统一挂载在底部文档流 .composer-dock-stage（零正文遮挡），问答（展开与收起）叠在排队上方、普通审核避让排队；
// 在文档流模式下动态依据视口与输入区高度计算可用最大高度（确保软键盘弹起仍保留足够正文阅读空间）。
export function fitFloatingApprovalArea(root?: any, { containerTop = 0, clearWhenEmpty = false }: any = {}): any {
  if (!root || root.isConnected === false || !root.childElementCount) {
    if (clearWhenEmpty && root) {
      root.style.removeProperty?.("--approval-available-height");
      root.style.removeProperty?.("--approval-lift");
    }
    return;
  }
  const parent: any = root.parentElement;
  if (!parent || !parent.classList?.contains("composer-dock-stage")) return;
  // 用户要求（2026-12-07）：问答与审批弹窗距输入栏/队列固定 3px，须与 style.css .approval-expanded-wrap / .approval-pill-wrap.is-visible / .composer-anchor>.approval-area 同步。
  const viewport: any = window.visualViewport;
  const viewportTop: any = viewport?.offsetTop || 0,
    height: any = viewport?.height || window.innerHeight;
  const top: any = Math.max(viewportTop, containerTop || 0);
  const composerArea: any = parent.closest?.(".composer-area");
  const composerAnchor: any = composerArea?.querySelector?.(".composer-anchor");
  const anchorHeight: any = composerAnchor ? Math.max(0, composerAnchor.getBoundingClientRect().height) : 84;
  const isQaOverlap: any = parent.classList.contains("is-qa-overlap");
  const queueContext: any = !isQaOverlap ? parent.querySelector?.(".composer-context") : null;
  const queueHeight: any = queueContext && !queueContext.hidden ? Math.max(0, queueContext.getBoundingClientRect().height) : 0;
  // 文档流模式下至少为上方聊天正文保留 140px 或视口 30%（取较小值）的可见阅读高度，防止软键盘弹起压没会话消息。
  const visibleHeight: any = Math.max(0, viewportTop + height - top);
  const minMessagesReserve: any = Math.min(180, Math.round(visibleHeight * 0.34));
  const available: any = Math.max(120, Math.round(visibleHeight - anchorHeight - queueHeight - minMessagesReserve - 40));
  root.style.removeProperty?.("max-height");
  root.style.setProperty("--approval-available-height", `${available}px`);
  root.style.setProperty("--approval-lift", "0px");
}

/**
 * 基于 core/action-guards.js 统一评估输入区操作门禁，供发送区、+ 菜单与定时弹窗共享同一份门禁真相源。
 *
 * @param {import("../../core/action-guards.js").ActionGuardInput | null | undefined} snapshot
 * @returns {import("../../core/action-guards.js").ComposerGuardEvaluation | null}
 */
export function evaluateComposerActionGuards(snapshot?: any): any {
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
  guardSnapshot = null,
}: any = {}): any {
  // 用户指定左侧“+”菜单从上到下为定时发送、压缩、目标、文件和文件夹、图片；本机文件入口仍仅在支持原生选择器的独立客户端显示。
  const options: any = [];
  const resolvedGuards: any = guards || (guardSnapshot ? evaluateComposerActionGuards(guardSnapshot) : null);
  const guardEnvLocked: any = Boolean(
    resolvedGuards?.snapshot &&
      (resolvedGuards.snapshot.readOnly ||
        resolvedGuards.snapshot.closed ||
        resolvedGuards.snapshot.ownedElsewhere ||
        resolvedGuards.snapshot.deleting ||
        !resolvedGuards.snapshot.instanceEnabled),
  );
  const effectiveReadOnly: any = Boolean(readOnly) || guardEnvLocked;
  const fallbackScheduleGuard: any = !resolvedGuards
    ? canScheduleMessage({
        readOnly: effectiveReadOnly,
        supportsScheduled: Boolean(scheduledSupported),
        goalMode: Boolean(selectedGoal),
        hasThread: true,
      })
    : null;
  const scheduleGuard: any = resolvedGuards?.schedule || fallbackScheduleGuard;
  const schedDisabled: any =
    scheduledDisabled != null ? Boolean(scheduledDisabled) : scheduleGuard ? !scheduleGuard.allowed : effectiveReadOnly || Boolean(selectedGoal);

  const fallbackGoalGuard: any =
    !resolvedGuards && !selectedGoal
      ? canStartGoal({
          readOnly: effectiveReadOnly,
          supportsGoal: Boolean(goalSupported),
          scheduling: Boolean(selectedScheduledAt),
          hasThread: true,
        })
      : null;
  const goalGuard: any = !selectedGoal ? resolvedGuards?.startGoal || fallbackGoalGuard : null;
  const effectiveGoalDisabled: any = effectiveReadOnly || Boolean(goalDisabled) || Boolean(goalGuard && !goalGuard.allowed);
  const effectiveGoalDescription: any =
    goalDescription || (resolvedGuards && goalGuard && !goalGuard.allowed && goalGuard.reason ? goalGuard.reason : "设置要持续追求的目标");

  if (scheduledSupported) {
    const inlineScheduleDescription: any = selectedScheduledAt
      ? scheduledLabel
      : resolvedGuards && schedDisabled && scheduleGuard?.reason
        ? scheduleGuard.reason
        : "设置未来 24 小时内的发送时间";
    options.push(
      inlineDescriptions
        ? {
            value: "scheduled",
            label: "定时发送",
            icon: "recent",
            // 用户要求定时发送的说明与“目标”一致，紧跟名称同行显示；未设置与已选时间都复用公共菜单排列。
            description: inlineScheduleDescription,
            descriptionPlacement: "inline",
            disabled: schedDisabled,
            action: () => onOpenSchedule?.(),
          }
        : {
            value: "schedule",
            label: selectedScheduledAt ? `修改定时发送（${scheduledLabel}）` : "定时发送",
            icon: "recent",
            disabled: schedDisabled,
            action: () => onOpenSchedule?.(),
          },
    );
  }
  if (compactSupported) {
    options.push(
      inlineDescriptions
        ? {
            value: "compact",
            label: "压缩",
            icon: "compactContext",
            // 用户要求“＋”中的压缩与目标保留同行说明，其字号和图标仍由公共菜单统一计算。
            description: compactUsageText,
            descriptionPlacement: "inline",
            disabled: effectiveReadOnly || compactDisabled,
            action: () => onTriggerCompaction?.(),
          }
        : {
            value: "compact",
            label: `压缩上下文${compactUsageText}`,
            icon: "compactContext",
            disabled: effectiveReadOnly || compactDisabled,
            action: () => onTriggerCompaction?.(),
          },
    );
  }
  if (goalSupported) {
    options.push(
      inlineDescriptions
        ? {
            value: "goal",
            label: "目标",
            icon: "target",
            description: effectiveGoalDescription,
            descriptionPlacement: "inline",
            disabled: effectiveGoalDisabled,
            action: () => onToggleGoal?.(),
          }
        : {
            value: "goal",
            label: selectedGoal ? "取消目标模式" : "目标模式",
            renderIcon: () => renderGoalIcon?.(),
            disabled: effectiveGoalDisabled,
            action: () => onToggleGoal?.(),
          },
    );
  }
  if (localFilesSupported) {
    options.push(
      inlineDescriptions
        ? {
            value: "files",
            label: "文件和文件夹",
            icon: "folderClosed",
            disabled: effectiveReadOnly || localFilesDisabled,
            // 用户要求点击一级菜单直接打开系统选择窗口，文件和文件夹无需先选类型。
            action: () => onChooseLocalFiles?.(),
          }
        : {
            value: "files",
            label: "添加文件或文件夹",
            icon: "folderClosed",
            separatorBefore: options.length > 0,
            disabled: effectiveReadOnly || localFilesDisabled,
            action: () => onChooseLocalFiles?.(),
          },
    );
  }
  options.push(
    inlineDescriptions
      ? {
          value: "images",
          label: "图片",
          icon: "image",
          disabled: effectiveReadOnly || imagesDisabled,
          action: () => onChooseImages?.(),
        }
      : {
          value: "images",
          label: "添加图片",
          icon: "image",
          separatorBefore: !localFilesSupported && options.length > 0,
          disabled: effectiveReadOnly || imagesDisabled,
          action: () => onChooseImages?.(),
        },
  );
  return options;
}

// 用户拍板（OPT-010 + OPT-003，2026-12-08）：
// 1. 发送快捷键（sendShortcut）：合法值 "ctrl_enter"（默认）| "enter"。
//    - "enter"：纯 Enter 发送，主换行键固定为 Ctrl + Enter（macOS 兼容 ⌘ + Enter），并保留 Shift + Enter 兼容换行；
//    - "ctrl_enter"：Ctrl + Enter（macOS 兼容 ⌘ + Enter）发送，Enter / Shift + Enter 换行；
//    - 引导快捷键（Ctrl + Shift + Enter，macOS 兼容 ⌘ + Shift + Enter）：用户要求（2026-12-22）在两种发送快捷键模式下均生效，
//      仅在调用方显式传 allowSteerShortcut: true（主/侧会话输入区）时返回 "steer"；历史消息行内编辑等非引导场景返回 "none"；
//    - 发送与引导分支必须排除 Alt / event.repeat 与输入法组合态（isComposing / keyCode === 229），发送分支另须排除 Shift；
//    - 历史消息行内编辑框同步跟随，目标编辑弹窗保持独立；手机触屏软键盘经 beforeinput 保持换行、外接实体键盘跟随。
//    同步核对：prosemirror-prompt.js、session-composer.js、session-menu-controller.js、message-edit.js、dialog.js、instance-settings.js。
// 2. 执行中「发送当前」（sessionSendMode）：合法值 "queue"（默认）| "steer"。
//    - 执行中选 "steer" 且无受限态时，前端切换为引导图标与引导文案并传 sendMode: "steer"；
//    - 命中受限态（压缩中 / 审批或问答等待 / AGY 低版本或异步续跑 / 旧版 Claude print）时自动静默降级为入队，绝不弹顶部提示。
//    同步核对：session-composer.js、session-send-controller.js、shared_settings.rs、codex/commands.rs、codex/sides.rs、claude_queue.rs、antigravity/mod.rs。

export const SEND_SHORTCUT_MODES = Object.freeze(["ctrl_enter", "enter"]);
export const SESSION_SEND_MODES = Object.freeze(["queue", "steer"]);

export function normalizeSendShortcut(value?: any): any {
  return value === "enter" ? "enter" : "ctrl_enter";
}

export function normalizeSessionSendMode(value?: any): any {
  return value === "steer" ? "steer" : "queue";
}

export function isMacShortcutPlatform(nav: any = globalThis.navigator): any {
  const platform: any = String(nav?.platform || nav?.userAgent || "");
  return /Mac|iPhone|iPad/i.test(platform);
}

export function isTouchOnlyShortcutEnvironment(): any {
  // UI-045 单一真源收口：宽屏桌面与桌面客户端即使存在粗指针也不按纯触屏 Enter 换行分流，仅 mobile 表面启用触屏快捷键规则。
  return isMobileUiSurface();
}

export function isAppleTouchShortcutPlatform(nav: any = globalThis.navigator): any {
  const ua: any = String(nav?.userAgent || "");
  const platform: any = String(nav?.platform || "");
  return /iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && Number(nav?.maxTouchPoints || 0) > 1);
}

export function formatSendShortcutLabels(mode?: any, { isMac = isMacShortcutPlatform() }: any = {}): any {
  const normalized: any = normalizeSendShortcut(mode);
  const modifier: any = isMac ? "⌘" : "Ctrl";
  const modEnter = `${modifier} + Enter`;
  if (normalized === "enter") {
    return {
      mode: "enter",
      modifier,
      sendKey: "Enter",
      newlineKey: modEnter,
      settingSummary: `Enter 发送，${modEnter} 换行`,
      sidePlaceholder: "向侧边会话提问，Enter 发送，/ 使用技能或命令",
      touchSidePlaceholder: "向侧边会话提问，/ 使用技能或命令",
    };
  }
  return {
    mode: "ctrl_enter",
    modifier,
    sendKey: modEnter,
    newlineKey: "Enter",
    settingSummary: `${modEnter} 发送，Enter 换行`,
    sidePlaceholder: `向侧边会话提问，${modEnter} 发送，/ 使用技能或命令`,
    touchSidePlaceholder: "向侧边会话提问，/ 使用技能或命令",
  };
}

/**
 * 统一仲裁会话编辑区（ProseMirror 主/侧输入框）与历史消息行内编辑框（<textarea>）的 Enter 按键意图：
 * 返回值："send" | "steer" | "newline" | "ignore" | "none"。
 */
export function resolveSendShortcutAction(
  event?: any,
  { mode = "ctrl_enter", isComposing = false, allowShiftEnterNewline = true, allowSteerShortcut = false, touchOnly = false, isAppleTouch = false }: any = {},
): any {
  if (!event || event.key !== "Enter") return "none";
  if (isComposing || event.isComposing || event.keyCode === 229) return "ignore";
  if (event.altKey) return "none";
  const normalized: any = normalizeSendShortcut(mode);
  const hasPrimaryMod: any = Boolean(event.ctrlKey || event.metaKey);
  // 用户要求（2026-12-22）：Ctrl + Shift + Enter（macOS 兼容 ⌘ + Shift + Enter）作为执行中立即引导快捷键，
  // 在 ctrl_enter 与 enter 两种发送快捷键模式下均生效；仅会话输入区传 allowSteerShortcut: true，历史消息编辑返回 "none"。
  if (hasPrimaryMod && event.shiftKey) {
    if (!allowSteerShortcut) return "none";
    return event.repeat ? "ignore" : "steer";
  }
  if (normalized === "enter") {
    if (!hasPrimaryMod && !event.shiftKey) {
      if (touchOnly) {
        // 用户拍板（OPT-010，2026-12-08）：手机/PWA/Android 触屏软键盘没有 Ctrl 键，必须保底回车换行、点击按钮发送：
        // - Android 软键盘（InputConnection.sendKeyEvent）通常无物理 code（"" / "Unidentified"），统一保底换行；
        //   仅当具备物理 Enter 键码（"Enter" / "NumpadEnter"）时视为外接实体键盘并遵循 Enter 发送；
        // - iOS/iPadOS 触屏 Safari 软键盘会伪造 code="Enter" 无法区分软硬键盘，统一保底换行避免误发。
        const hasHardwareEnterCode: any = event.code === "Enter" || event.code === "NumpadEnter";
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
  serviceSupported = false,
}: any = {}): any {
  const preferred: any = normalizeSessionSendMode(preference);
  if (!active && !compacting) {
    return { preferred, effective: "idle", restricted: false, restrictedReason: "" };
  }
  if (!serviceSupported || preferred !== "steer") {
    return { preferred, effective: "queue", restricted: false, restrictedReason: "" };
  }
  const steerGuard: any = canSteerRunningTurn({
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
    requireDraftForSteer: false,
  });
  if (steerGuard.allowed) {
    return { preferred, effective: "steer", restricted: false, restrictedReason: "" };
  }
  return {
    preferred,
    effective: "queue",
    restricted: true,
    restrictedReason: steerGuard.reason,
  };
}

// 架构收敛（OPT-003 方案 B / R3-2）：主面板快/慢回执与侧边面板共用唯一权威模型重置判定函数，
// 消除 draft-restore.js 与 session-send-controller.js 双副本漂移；
// 执行中直发引导（modelApplies === false 或 sendMode === "steer" 且未附带 model/reasoningEffort）绝不清空用户预选模型与思考深度。
export function shouldResetComposerModelChoice(payload?: any, choice?: any, { allowModelReset = true, currentVersion = 0, backend = "" }: any = {}): any {
  if (!allowModelReset || !choice) return false;
  if (choice.applies === false) return false;
  if (payload?.sendMode === "steer" && !payload?.model && !payload?.reasoningEffort) return false;
  if (choice.version !== currentVersion) return false;
  return backend === "claude" || backend === "antigravity";
}

export function compareInlineAtoms(a?: any, b?: any): any {
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.order != null && b.order != null) {
    if (a.order !== b.order) return a.order - b.order;
  } else if (a.kindOrder !== b.kindOrder) {
    return a.kindOrder - b.kindOrder;
  }
  if (a.kindOrder !== b.kindOrder) return a.kindOrder - b.kindOrder;
  return a.index - b.index;
}

export interface ComposerPermissionControlStateInput {
  readonly backend: "codex" | "claude" | "antigravity";
  readonly creating?: boolean;
  readonly permissionMode?: string;
  readonly buttonLabel: string;
  readonly pendingMode?: string | null;
  readonly effectiveMode?: string | null;
  readonly effectiveLabel?: string;
  readonly pendingReason?: string | null;
  readonly catalogError?: string | null;
  readonly supportedCount?: number;
  readonly saving?: boolean;
  readonly queued?: boolean;
  readonly waiting?: boolean;
  readonly nativeDefaultsLoading?: boolean;
  readonly sessionInstanceEnabled?: boolean;
  readonly readOnly?: boolean;
  readonly connected?: boolean;
  readonly busy?: boolean;
  readonly stopping?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly deleting?: boolean;
  readonly selectedThreadId?: string | null;
  readonly disabled?: boolean;
}

export interface ComposerPermissionControlState {
  readonly showPendingNote: boolean;
  readonly pendingDescription: string | undefined;
  readonly triggerTitle: string;
  readonly saving: boolean;
  readonly disabled: boolean;
}

function samePermissionValue(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  return left === right || ((left === "default" || left === "manual") && (right === "default" || right === "manual"));
}

/**
 * 按 6072e9be6 恢复（LP-0504）：旧位置 assets/harness/features/composer/permissions.js:176-233。
 * 统一推导权限按钮的待生效说明（含原生权限未知与原生 reason）、10 条悬停 title 与保存/编辑/待回执禁用保护。
 */
export function resolveComposerPermissionControlState(input: ComposerPermissionControlStateInput): ComposerPermissionControlState {
  const backend = input.backend;
  const creating = input.creating === true;
  const saving = input.saving === true;
  const queued = input.queued === true;
  const waiting = input.waiting === true;
  const codex = backend === "codex";
  const antigravity = backend === "antigravity";
  const isClaude = backend === "claude";
  const label = input.buttonLabel || "权限";
  const pendingMode = input.pendingMode ?? null;
  const effectiveMode = input.effectiveMode ?? null;

  // 用户要求未主动切换时不显示待生效；只有对应切换仍在等待且原生值尚未达到目标才说明。（LP-0504 按 6072e9be6 恢复）
  // 用户要求（P1 方案 A）：Antigravity 运行中切入/切出无限制模式同步复用待生效说明，默认后缀统一为“本轮结束后自动生效。”，不中断当前轮次。
  const showPendingNote = (isClaude || antigravity) && !creating && Boolean(pendingMode) && !samePermissionValue(effectiveMode, pendingMode);
  const effectiveLabel = input.effectiveLabel || (effectiveMode ? effectiveMode : "");
  const pendingReason = typeof input.pendingReason === "string" ? input.pendingReason.trim() : "";
  const defaultPendingSuffix = antigravity ? "本轮结束后自动生效。" : "原生允许时自动应用，不中断任务。";
  const pendingDescription = showPendingNote
    ? `已选“${label}”，待生效；${effectiveLabel ? `当前“${effectiveLabel}”` : "当前权限未知"}。${pendingReason || defaultPendingSuffix}`
    : undefined;

  const catalogError = typeof input.catalogError === "string" ? input.catalogError.trim() : "";
  const supportedCount = typeof input.supportedCount === "number" ? input.supportedCount : 1;
  const mode = typeof input.permissionMode === "string" ? input.permissionMode : "";
  const nativeDefaultsLoading = codex && input.nativeDefaultsLoading === true && !mode;

  const triggerTitle = saving
    ? "正在保存会话权限"
    : showPendingNote && pendingDescription
      ? pendingDescription
      : queued
        ? `当前权限：${label}；已有待发消息按原选择执行，仅后续新轮次使用新选择`
        : waiting
          ? codex
            ? `当前权限：${label}；仅后续新轮次生效`
            : antigravity
              ? `当前权限：${label}；实时应用`
              : `当前权限：${label}；原生允许时切换，无法安全切换时保存待生效，不中断当前任务`
          : nativeDefaultsLoading
            ? "正在读取 Codex 服务默认权限"
            : isClaude && catalogError
              ? `实例权限读取失败：${catalogError}；点击重新读取`
              : isClaude && supportedCount === 0
                ? "暂无法确认该 Claude CLI 支持的权限模式，点击重新读取"
                : antigravity
                  ? `当前权限：${label}；实时生效`
                  : `当前权限：${label}；仅此会话的后续新轮次生效`;

  const disabled = Boolean(
    input.disabled ||
      input.sessionInstanceEnabled === false ||
      input.readOnly === true ||
      input.connected === false ||
      input.busy === true ||
      input.stopping === true ||
      input.hasPendingReceipt === true ||
      input.editingMessage === true ||
      input.editingQueued === true ||
      input.deleting === true ||
      saving ||
      (!creating && input.selectedThreadId !== undefined && !input.selectedThreadId),
  );

  return {
    showPendingNote,
    pendingDescription,
    triggerTitle,
    saving,
    disabled,
  };
}

export interface NormalizedComposerAddMenuDescriptor {
  readonly id: string;
  readonly label: string;
  readonly iconKey: "recent" | "compactContext" | "target" | "folderClosed" | "image";
  readonly description?: string;
  readonly descriptionPlacement?: "inline" | "below";
  readonly separatorBefore?: boolean;
  readonly disabled: boolean;
  readonly action?: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0478 / LP-0123 / LP-0126）：旧位置 assets/harness/features/composer/composer-rules.js:1453-1620。
 * 统一委托 buildComposerAddMenuOptions 生成有序菜单描述符，供 React ComposerToolbarMenus 直接映射图标渲染。
 */
export function resolveComposerAddMenuDescriptors(params: {
  readonly backend?: string;
  readonly capabilities: { readonly canUseGoalAndSchedule: boolean; readonly canManageAttachments: boolean };
  readonly creating?: boolean;
  readonly isSidePane?: boolean;
  readonly disabled?: boolean;
  readonly inlineDescriptions?: boolean;
  readonly scheduledSupported?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly scheduledLabel?: string;
  readonly goalSupported?: boolean;
  readonly goalMode?: boolean;
  readonly goalDisabledReason?: string;
  readonly canCompact?: boolean;
  readonly compactMode?: boolean;
  readonly compactionDisabled?: boolean;
  readonly scheduledCompactionDisabled?: boolean;
  readonly compactUsageText?: string;
  readonly localFilesSupported?: boolean;
  readonly localFilesDisabled?: boolean;
  readonly imagesDisabled?: boolean;
  readonly guards?: unknown;
  readonly guardSnapshot?: unknown;
  readonly onOpenScheduleDialog?: () => void;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleCompactMode?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly onPickFilesAndFolders?: () => void;
  readonly onPickImages?: () => void;
}): NormalizedComposerAddMenuDescriptor[] {
  const {
    backend,
    capabilities,
    creating = false,
    isSidePane = false,
    disabled = false,
    inlineDescriptions = true,
    scheduledSupported,
    scheduledAtMs = null,
    scheduledLabel = "",
    goalSupported,
    goalMode = false,
    goalDisabledReason = "",
    canCompact = true,
    compactMode = false,
    compactionDisabled = false,
    scheduledCompactionDisabled,
    compactUsageText = "",
    localFilesSupported = true,
    localFilesDisabled = false,
    imagesDisabled = false,
    guards = null,
    guardSnapshot = null,
    onOpenScheduleDialog,
    onTriggerCompaction,
    onToggleCompactMode,
    onToggleGoalMode,
    onPickFilesAndFolders,
    onPickImages,
  } = params;
  // 按 6072e9be6 恢复（LP-0123 / LP-0126 / LP-0478 / LP-0531）：当显式传入 scheduledSupported（由服务端 capabilities.scheduledMessages 决定）时严格服从，
  // 未声明该能力时不显示「定时发送」入口；持久侧边会话（canUseGoalAndSchedule === true）与主会话保持一致。
  const showSchedule = Boolean(
    (scheduledSupported !== undefined ? scheduledSupported : capabilities.canUseGoalAndSchedule) &&
      (!isSidePane || capabilities.canUseGoalAndSchedule) &&
      onOpenScheduleDialog,
  );
  // 用户明确要求：临时侧边会话不包含目标模式，仅能力显式开启的持久侧边支持。（LP-0085 / LP-0600 按 6072e9be6 恢复）
  // 主会话 Codex 始终展示「目标」项：旧服务或当前会话不支持时以禁用态呈现并给出原因文案（session-menu-controller.js:841-859）。
  const codexMainAlwaysShowGoal = !isSidePane && backend === "codex" && Boolean(goalDisabledReason);
  const showGoal = Boolean(
    (!isSidePane || capabilities.canUseGoalAndSchedule) &&
      (codexMainAlwaysShowGoal || (goalSupported !== undefined ? goalSupported : capabilities.canUseGoalAndSchedule)),
  );
  // 用户要求已选择定时发送的情况下点击压缩不直接发送，而是在编辑区切换「压缩」标签。
  const isScheduledActive = typeof scheduledAtMs === "number" && Number.isFinite(scheduledAtMs) && scheduledAtMs > 0;
  const useScheduledCompactToggle = Boolean(isScheduledActive && onToggleCompactMode);
  const effectiveCompactHandler = useScheduledCompactToggle ? onToggleCompactMode : onTriggerCompaction;
  const effectiveCompactDisabled =
    creating || (useScheduledCompactToggle ? (scheduledCompactionDisabled ?? compactionDisabled) : compactionDisabled) || !effectiveCompactHandler;
  const effectiveCompactDescription = inlineDescriptions
    ? creating
      ? "开始会话后可用"
      : useScheduledCompactToggle && compactMode
        ? "点击取消定时压缩"
        : compactUsageText || "压缩当前上下文"
    : useScheduledCompactToggle && compactMode
      ? "（点击取消定时压缩）"
      : compactUsageText;
  const rawOptions = buildComposerAddMenuOptions({
    readOnly: disabled,
    inlineDescriptions,
    scheduledSupported: showSchedule,
    selectedScheduledAt: scheduledAtMs,
    scheduledLabel: scheduledLabel || "已设置定时",
    onOpenSchedule: onOpenScheduleDialog ?? null,
    compactSupported: canCompact,
    compactUsageText: effectiveCompactDescription,
    compactDisabled: effectiveCompactDisabled,
    onTriggerCompaction: effectiveCompactHandler ?? null,
    goalSupported: showGoal,
    selectedGoal: goalMode,
    goalDisabled: Boolean(scheduledAtMs) || Boolean(goalDisabledReason) || !onToggleGoalMode,
    goalDescription: goalMode ? "点击取消目标模式" : goalDisabledReason || "",
    onToggleGoal: onToggleGoalMode ?? null,
    localFilesSupported,
    localFilesDisabled: localFilesDisabled || !capabilities.canManageAttachments || !onPickFilesAndFolders,
    onChooseLocalFiles: onPickFilesAndFolders ?? null,
    imagesDisabled: imagesDisabled || !capabilities.canManageAttachments || !(onPickImages || onPickFilesAndFolders),
    onChooseImages: onPickImages ?? onPickFilesAndFolders ?? null,
    guards,
    guardSnapshot,
  }) as Array<{
    readonly value: string;
    readonly label: string;
    readonly icon?: "recent" | "compactContext" | "target" | "folderClosed" | "image";
    readonly description?: string;
    readonly descriptionPlacement?: "inline" | "below";
    readonly separatorBefore?: boolean;
    readonly disabled?: boolean;
    readonly action?: () => void;
  }>;

  return rawOptions.map(opt => {
    const id = opt.value === "scheduled" ? "schedule" : opt.value;
    const iconKey =
      opt.icon ?? (id === "schedule" ? "recent" : id === "compact" ? "compactContext" : id === "goal" ? "target" : id === "files" ? "folderClosed" : "image");
    return {
      id,
      label: opt.label,
      iconKey,
      ...(opt.description ? { description: opt.description } : {}),
      ...(opt.descriptionPlacement ? { descriptionPlacement: opt.descriptionPlacement } : {}),
      ...(opt.separatorBefore ? { separatorBefore: true } : {}),
      disabled: Boolean(opt.disabled),
      action: opt.action,
    };
  });
}
