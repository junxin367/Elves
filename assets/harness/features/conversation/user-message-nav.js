// OPT-012 桌面主会话左侧用户消息导航栏：
// 1. 仅桌面主会话、已确认用户消息 >= 4 条且正文相对滚动容器左侧留白 >= 48px 时显示，不足门槛彻底隐藏不占位；
// 2. 双源合并本地已加载轮次与 /api/read/turnIndex（按 scope + threadId 缓存、30s TTL、32 会话 LRU 上限），支持万级消息 64 项密度分组独立滚动；
// 3. 严格遵循 Elves DESIGN.md 第 57 条：初次鼠标悬停延迟复用 HOVER_POPUP_DELAY_MS（300ms），已开预览连续切项即时切换，键盘聚焦即显；
// 4. 支持书签持久化与跨会话/跨授权隔离、点击短距平滑/长距即时定位 + 1400ms 高亮、按住拖扫（严禁触发远程补载）及键盘导航；
// 5. 零副作用红线：浏览、书签与定位均绝不触发已读上报或强行拉回底部。

import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import * as motionModule from "../../ui/motion.js";
import * as noticeModule from "../../ui/notice.js";
import * as tooltipModule from "../../ui/tooltip.js";
import { SESSION_STORE_SYNCING_DEFAULT_MESSAGE, isSessionStoreSyncingError, sessionStoreSyncingMessage } from "../../core/store.js";
import { readTurnIndex as defaultReadTurnIndex } from "../api.js";
import { groupNavigationEntries } from "./windowed-transcript.js";

const DEFAULT_HOVER_POPUP_DELAY_MS = Number.isFinite(Number(tooltipModule?.HOVER_POPUP_DELAY_MS))
  ? Number(tooltipModule.HOVER_POPUP_DELAY_MS)
  : 300;

/** 显示导航栏所需的已确认用户消息最小条数（不足门槛彻底隐藏不占位）。 */
export const USER_MSG_NAV_MIN_COUNT = 4;
/** 显示导航栏所需的正文相对滚动容器最小左侧留白（像素）。 */
export const USER_MSG_NAV_MIN_GUTTER_PX = 48;
/** 万级消息稳定密度分组大小（与 windowed-transcript.js 保持一致）。 */
export const USER_MSG_NAV_GROUP_SIZE = 64;
/** 单条刻度固定步高（像素，配合 .user-msg-nav-group 确定高度与 contain:strict 防重排）。 */
export const USER_MSG_NAV_TICK_STEP_PX = 12;
/** 预览卡顶部用户消息单行摘录最大字符数。 */
export const USER_MSG_NAV_PREVIEW_MAX_CHARS = 240;
/** 预览卡助手回复摘录最大字符数（配合 CSS 3 行截断）。 */
export const USER_MSG_NAV_REPLY_MAX_CHARS = 360;
/** 定位到达后目标用户气泡高亮闪烁时长（毫秒）。 */
export const USER_MSG_NAV_FLASH_MS = 1400;
/** 远端轻目录索引缓存新鲜度 TTL（毫秒）。 */
export const USER_MSG_NAV_INDEX_TTL_MS = 30_000;
/** 远端轻目录索引 LRU 最大缓存会话数。 */
export const USER_MSG_NAV_INDEX_CACHE_MAX = 32;
/** 书签持久化存储键（按 ownerScope + threadId 隔离分桶）。 */
export const USER_MSG_NAV_BOOKMARK_STORAGE_KEY = "elves:user-msg-nav-bookmarks:v1";
/** 书签存储最大会话桶数与单会话最大收藏条数（防止 localStorage 无限膨胀）。 */
export const USER_MSG_NAV_BOOKMARK_MAX_BUCKETS = 64;
export const USER_MSG_NAV_BOOKMARK_MAX_PER_THREAD = 200;
/** 初次悬停打开预览延迟（强制复用 DESIGN.md 统一的 300ms，严禁降回 150ms）。 */
export const USER_MSG_NAV_HOVER_DELAY_MS = DEFAULT_HOVER_POPUP_DELAY_MS;
/** 预览卡允许鼠标从刻度移入操作书签时的短暂桥接宽限（毫秒）。 */
const PREVIEW_BRIDGE_CLOSE_MS = 120;
/** 空闲异步调度兜底超时（毫秒，确保零首屏渲染阻塞）。 */
const IDLE_SCHEDULE_TIMEOUT_MS = 2000;
/** 邻项波浪放大覆盖半径（上下最多各 3 项，对应 0.7 / 0.4 / 0.2 长度进度）。 */
const PROXIMITY_RADIUS = 3;
/** 拖扫判定最小位移阈值（像素）。 */
const SCRUB_DRAG_THRESHOLD_PX = 4;

const UNCONFIRMED_STATUS_SET = new Set([
  "queued", "sending", "pending", "draft", "failed", "rejected", "cancelled", "canceled", "notdelivered", "not_delivered"
]);
const NAV_JUMP_FAILURE_REASON_MESSAGES = {
  session_store_syncing: SESSION_STORE_SYNCING_DEFAULT_MESSAGE,
  not_found_or_unavailable: "目标消息已不存在或暂不可用",
  aborted_or_stale: "会话已切换，定位已取消",
  aborted: "定位已取消",
  disposed_or_unbound: "当前会话暂不可定位，请稍后重试",
  unavailable: "当前会话暂不可定位，请稍后重试",
  invalid_target: "目标消息标识无效",
  read_failed: "加载目标消息失败，请稍后重试"
};
const INTERNAL_REASON_CODE_RE = /^[a-z0-9]+(?:[_.-][a-z0-9]+)+$/i;

// ARCH-R02：导航跳转失败原因归一化，确保界面与 Toast 只显示可读中文，严禁透出 not_found_or_unavailable 等内部码。
export function formatNavJumpFailureMessage(result, fallback = "目标消息已不存在或加载失败") {
  if (isSessionStoreSyncingError(result) || isSessionStoreSyncingError(result?.error) || result?.reason === "session_store_syncing") {
    return sessionStoreSyncingMessage(result?.error || result);
  }
  const directMsg = typeof result?.message === "string" ? result.message.trim() : "";
  if (directMsg && !INTERNAL_REASON_CODE_RE.test(directMsg)) return directMsg;
  const errMsg = typeof result?.error?.message === "string" ? result.error.message.trim()
    : (typeof result?.error === "string" ? result.error.trim() : "");
  if (errMsg && !INTERNAL_REASON_CODE_RE.test(errMsg)) return errMsg;
  const reason = typeof result?.reason === "string" ? result.reason.trim() : "";
  if (reason && Object.prototype.hasOwnProperty.call(NAV_JUMP_FAILURE_REASON_MESSAGES, reason)) return NAV_JUMP_FAILURE_REASON_MESSAGES[reason];
  return fallback;
}

const UNCONFIRMED_DELIVERY_SET = new Set([
  "queued",
  "sending",
  "pending",
  "notdelivered",
  "not_delivered",
  "failed",
  "unknown"
]);

function normalizeTextString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeTurnSeq(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeScopeKey(scope) {
  const s = typeof scope === "string" ? scope.trim() : String(scope ?? "").trim();
  return s || "default";
}

function normalizeThreadId(threadId) {
  return typeof threadId === "string" ? threadId.trim() : "";
}

function buildScopeThreadKey(scope, threadId) {
  return JSON.stringify([normalizeScopeKey(scope), normalizeThreadId(threadId)]);
}

function stripGoalSentinels(text) {
  if (!text) return "";
  return String(text)
    .replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/gi, "")
    .replace(/\uE200[^\uE201]*\uE201/g, "");
}

function collapseSingleLine(text, maxChars) {
  const cleaned = stripGoalSentinels(text).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatReplySnippet(text, maxChars = USER_MSG_NAV_REPLY_MAX_CHARS) {
  const raw = stripGoalSentinels(text)
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt ? `[图片:${alt}]` : "[图片]"))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!raw) return "";
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function textFromParts(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(part => part && part.type === "text" && typeof part.text === "string")
    .map(part => part.text)
    .join("\n");
}

function parseQuestionReplyText(raw) {
  const open = "<send_user_message_question_reply>";
  const close = "</send_user_message_question_reply>";
  const trimmed = String(raw || "").trim();
  if (!trimmed.startsWith(open) || !trimmed.endsWith(close)) return "";
  try {
    const parsed = JSON.parse(trimmed.slice(open.length, -close.length));
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const parts = list
      .filter(entry => entry && typeof entry === "object" && typeof entry.answer === "string")
      .map(entry => {
        const q = normalizeTextString(entry.question);
        const a = normalizeTextString(entry.answer);
        return q && a ? `${q}：${a}` : a || q;
      })
      .filter(Boolean);
    return parts.join(" · ");
  } catch {
    return "";
  }
}

function extractRawItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  const fromContent = textFromParts(item.content);
  if (fromContent) return fromContent;
  const fromInput = textFromParts(item.input);
  if (fromInput) return fromInput;
  return "";
}

function extractUserDisplayText(item) {
  if (!item || typeof item !== "object") return "";
  if (Array.isArray(item.quotedReferences) && item.quotedReferences.length && typeof item.quotePromptText === "string") {
    const q = item.quotePromptText.trim();
    if (q) return q;
  }
  if (typeof item.displayText === "string" && item.displayText.trim()) {
    return item.displayText;
  }
  const raw = extractRawItemText(item);
  const questionReply = parseQuestionReplyText(raw);
  if (questionReply) return questionReply;
  if (raw.trim()) return raw;
  const content = Array.isArray(item.content) ? item.content : [];
  if (content.some(part => part && (part.type === "image" || part.type === "localImage"))
      || (Array.isArray(item.remoteImages) && item.remoteImages.length)) {
    return "[图片附件]";
  }
  if (content.some(part => part && (part.type === "video" || part.type === "localVideo"))
      || (Array.isArray(item.remoteVideos) && item.remoteVideos.length)) {
    return "[视频附件]";
  }
  if (content.some(part => part && part.type === "mention")
      || (Array.isArray(item.fileAttachments) && item.fileAttachments.length)) {
    return "[文件附件]";
  }
  if (Array.isArray(item.quotedReferences) && item.quotedReferences.length) {
    return "[引用内容]";
  }
  return "";
}

function pathBasename(rawPath) {
  const normalized = String(rawPath || "").trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalized) return "";
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function compactCommandLabel(item) {
  const raw = normalizeTextString(item?.command)
    || (Array.isArray(item?.parsedCmd) ? item.parsedCmd.filter(Boolean).join(" ") : normalizeTextString(item?.parsedCmd))
    || normalizeTextString(item?.description)
    || normalizeTextString(item?.title);
  if (!raw) return "执行命令";
  const single = raw.replace(/\s+/g, " ").trim();
  return single.length <= 28 ? single : `${single.slice(0, 27).trimEnd()}…`;
}

function compactWebLabel(item) {
  const raw = normalizeTextString(item?.query)
    || normalizeTextString(item?.url)
    || normalizeTextString(item?.title)
    || normalizeTextString(item?.description);
  if (!raw) return "网页搜索";
  const single = raw.replace(/\s+/g, " ").trim();
  return single.length <= 28 ? single : `${single.slice(0, 27).trimEnd()}…`;
}

/**
 * 判定单条条目是否为已确认进入正文的用户消息，严格排除排队、发送中及未确认乐观项。
 *
 * @param {unknown} item
 * @param {unknown} [turn]
 * @returns {boolean}
 */
export function isConfirmedUserMessageItem(item, turn = null) {
  if (!item || typeof item !== "object") return false;
  if (item.type !== "userMessage") return false;
  if (item.queued === true || item.sending === true || item.pending === true || item.optimistic === true) return false;
  if (item.confirmed === false || item.remoteCompactionInput === true) return false;
  if (item.pendingSteering === true) return false;
  if (item.remotePendingInput === true && item.remoteConfirmedInput !== true) return false;

  const itemStatus = normalizeTextString(item.status).toLowerCase();
  if (itemStatus && UNCONFIRMED_STATUS_SET.has(itemStatus)) return false;

  const deliveryState = normalizeTextString(item.deliveryState).toLowerCase();
  if (deliveryState && UNCONFIRMED_DELIVERY_SET.has(deliveryState)) return false;

  if (turn && typeof turn === "object") {
    if (turn.pendingUserMessageAdmission === true
        || turn.queued === true
        || turn.sending === true
        || turn.pending === true
        || turn.optimistic === true
        || turn._localQueued === true
        || turn._optimistic === true
        || turn.confirmed === false) {
      return false;
    }
    const turnStatus = normalizeTextString(turn.status).toLowerCase();
    if (turnStatus && ["queued", "sending", "pending", "draft"].includes(turnStatus)) return false;
  }

  return true;
}

function collectSegmentArtifacts(segmentItems) {
  /** @type {{ kind: "file" | "image" | "command" | "web", label: string, priority: number }[]} */
  const collected = [];
  const seen = new Set();
  const pushArtifact = (kind, label, priority) => {
    const clean = normalizeTextString(label);
    if (!clean) return;
    const dedupKey = `${kind}:${clean.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    collected.push({ kind, label: clean, priority });
  };

  for (const item of segmentItems) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "fileChange") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      if (changes.length) {
        for (const change of changes) {
          const filePath = change?.newPath || change?.path || change?.filePath || change?.oldPath || "";
          pushArtifact("file", pathBasename(filePath) || "修改文件", 1);
        }
      } else {
        const filePath = item.path || item.filePath || "";
        pushArtifact("file", pathBasename(filePath) || "修改文件", 1);
      }
      continue;
    }
    if (item.type === "imageGeneration" || item.type === "imageView") {
      const src = item.path || item.filePath || item.url || "";
      const base = /^(?:data|inline):/iu.test(src) ? "" : pathBasename(src);
      pushArtifact("image", base || (item.type === "imageGeneration" ? "生成图片" : "查看图片"), 2);
      continue;
    }
    if (item.type === "agentMessage" && Array.isArray(item.remoteImages) && item.remoteImages.length) {
      pushArtifact("image", item.remoteImages.length > 1 ? `${item.remoteImages.length} 张图片` : "图片", 2);
      continue;
    }
    if (item.type === "commandExecution") {
      pushArtifact("command", compactCommandLabel(item), 3);
      continue;
    }
    if (item.type === "webSearch") {
      pushArtifact("web", compactWebLabel(item), 4);
      continue;
    }
  }

  collected.sort((a, b) => a.priority - b.priority);
  const visible = collected.slice(0, 2).map(({ kind, label }) => ({ kind, label }));
  return {
    artifacts: visible,
    totalArtifacts: collected.length,
    overflowArtifacts: Math.max(0, collected.length - 2)
  };
}

/**
 * 从单轮（或指定用户消息起止区间）提取预览摘要：
 * - 顶部单行用户消息摘录（<= 240 字符）；
 * - 该用户消息之后、下一条用户消息之前的最后一段助手回复（仅提取已有内容，绝不调模型）；
 * - 产出摘要标签（最多 2 项 + 剩余 +N）。
 *
 * @param {object} turn
 * @param {{ userItem?: object | null, segmentItems?: object[] | null, maxUserChars?: number, maxReplyChars?: number }} [options]
 * @returns {{ userPreview: string, replyPreview: string, replyState: "ready" | "empty", artifacts: { kind: string, label: string }[], totalArtifacts: number, overflowArtifacts: number }}
 */
export function extractTurnPreview(turn, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const maxUserChars = Number.isInteger(opts.maxUserChars) && opts.maxUserChars > 0
    ? opts.maxUserChars
    : USER_MSG_NAV_PREVIEW_MAX_CHARS;
  const maxReplyChars = Number.isInteger(opts.maxReplyChars) && opts.maxReplyChars > 0
    ? opts.maxReplyChars
    : USER_MSG_NAV_REPLY_MAX_CHARS;

  const items = Array.isArray(turn?.items) ? turn.items : [];
  let userItem = opts.userItem || null;
  let segmentItems = Array.isArray(opts.segmentItems) ? opts.segmentItems : null;

  if (!userItem || !segmentItems) {
    const userIndices = [];
    for (let i = 0; i < items.length; i++) {
      if (isConfirmedUserMessageItem(items[i], turn)) userIndices.push(i);
    }
    const chosenIdx = userItem ? items.indexOf(userItem) : (userIndices[0] ?? -1);
    if (!userItem && chosenIdx >= 0) userItem = items[chosenIdx];
    if (!segmentItems) {
      if (chosenIdx >= 0) {
        const nextUserIdx = userIndices.find(idx => idx > chosenIdx);
        segmentItems = items.slice(chosenIdx + 1, nextUserIdx == null ? items.length : nextUserIdx);
      } else {
        segmentItems = items;
      }
    }
  }

  const userPreview = collapseSingleLine(extractUserDisplayText(userItem), maxUserChars) || "（空消息）";

  // 仅从本段（该用户消息之后、下一条用户消息之前）提取最后一段非空助手回复，优先正式回复其次 plan。
  let finalReply = "";
  let fallbackAgentReply = "";
  let fallbackPlanReply = "";
  for (const candidate of segmentItems) {
    if (!candidate || typeof candidate !== "object") continue;
    if (candidate.type === "agentMessage") {
      const text = formatReplySnippet(extractRawItemText(candidate), maxReplyChars);
      if (!text) continue;
      if (candidate.phase !== "commentary") finalReply = text;
      fallbackAgentReply = text;
    } else if (candidate.type === "plan") {
      const text = formatReplySnippet(extractRawItemText(candidate), maxReplyChars);
      if (text) fallbackPlanReply = text;
    }
  }

  const replyPreview = finalReply || fallbackAgentReply || fallbackPlanReply;
  const replyState = replyPreview ? "ready" : "empty";
  const { artifacts, totalArtifacts, overflowArtifacts } = collectSegmentArtifacts(segmentItems);

  return {
    userPreview,
    replyPreview,
    replyState,
    artifacts,
    totalArtifacts,
    overflowArtifacts
  };
}

function extractEntriesFromLocalTurn(turn) {
  if (!turn || typeof turn !== "object") return [];
  const turnId = normalizeTextString(turn.id ?? turn.turnId) || null;
  const turnSeq = normalizeTurnSeq(turn.turnSeq);
  const items = Array.isArray(turn.items) ? turn.items : [];
  const confirmedIndices = [];
  for (let i = 0; i < items.length; i++) {
    if (isConfirmedUserMessageItem(items[i], turn)) confirmedIndices.push(i);
  }
  if (!confirmedIndices.length) return [];

  const multiUserInTurn = confirmedIndices.length > 1;
  const result = [];
  for (let order = 0; order < confirmedIndices.length; order++) {
    const startIdx = confirmedIndices[order];
    const endIdx = order + 1 < confirmedIndices.length ? confirmedIndices[order + 1] : items.length;
    const userItem = items[startIdx];
    const segmentItems = items.slice(startIdx + 1, endIdx);
    const itemId = normalizeTextString(userItem?.id ?? userItem?.messageId ?? userItem?.serverUserMessageId) || null;

    // 同一轮仅 1 条用户消息时以 turnId 作为主稳定键（与远端 TurnIndexEntry 键一致，保证远端收藏加载后无缝衔接）；
    // 同一轮多条已确认用户消息时使用 turnId:itemId（或顺序槽位）防键冲突。
    let entryKey = "";
    if (multiUserInTurn) {
      if (turnId && itemId) entryKey = `${turnId}:${itemId}`;
      else if (turnId) entryKey = `${turnId}#${order}`;
      else if (itemId) entryKey = `item:${itemId}`;
      else if (turnSeq !== null) entryKey = `seq:${turnSeq}#${order}`;
    } else {
      if (turnId) entryKey = turnId;
      else if (itemId) entryKey = `item:${itemId}`;
      else if (turnSeq !== null) entryKey = `seq:${turnSeq}`;
    }

    const preview = extractTurnPreview(turn, { userItem, segmentItems });
    result.push({
      id: entryKey || `anon:${order}`,
      entryKey,
      turnId,
      itemId,
      turnSeq,
      source: "local",
      loaded: true,
      bookmarkable: Boolean(entryKey),
      userPreview: preview.userPreview,
      replyPreview: preview.replyPreview,
      replyState: preview.replyState,
      artifacts: preview.artifacts,
      totalArtifacts: preview.totalArtifacts,
      overflowArtifacts: preview.overflowArtifacts,
      userIndexInTurn: order,
      multiUserInTurn
    });
  }
  return result;
}

function normalizeTurnsIterable(turns) {
  if (!turns) return [];
  if (Array.isArray(turns)) return turns;
  if (turns instanceof Map) return [...turns.values()];
  if (typeof turns[Symbol.iterator] === "function") return [...turns];
  return [];
}

function isUsableRemoteIndexEntry(raw) {
  if (!raw || typeof raw !== "object") return false;
  const status = normalizeTextString(raw.status).toLowerCase();
  if (status && ["queued", "sending", "pending", "draft"].includes(status)) return false;
  const role = normalizeTextString(raw.role).toLowerCase();
  const preview = normalizeTextString(raw.userPreview);
  if (role && role !== "user" && !preview) return false;
  const turnId = normalizeTextString(raw.turnId ?? raw.id);
  const turnSeq = normalizeTurnSeq(raw.turnSeq);
  return Boolean(turnId || turnSeq !== null);
}

/**
 * 双源合并远端轻目录（`turnIndexEntries`）与本地已加载轮次（`turns`）：
 * - 排除未确认草稿（排队/发送中/乐观占位）；
 * - 已加载轮次优先保留本地完整正文、回复摘录与产出摘要，并展开同一轮内的多条已确认用户消息；
 * - 未加载远处轮次用远端 `TurnIndexEntry` 补齐；远端为空数组时无缝降级为纯本地已加载轮次。
 *
 * @param {{ turns?: Map<string, object> | object[] | null, turnIndexEntries?: object[] | null }} params
 * @returns {object[]}
 */
export function buildMergedNavigationEntries({ turns = [], turnIndexEntries = [] } = {}) {
  const localTurns = normalizeTurnsIterable(turns);
  const localGroups = [];
  const localByTurnId = new Map();
  const localByTurnSeq = new Map();

  for (const turn of localTurns) {
    const extracted = extractEntriesFromLocalTurn(turn);
    if (!extracted.length) continue;
    const turnId = extracted[0].turnId;
    const turnSeq = extracted[0].turnSeq;
    const record = { turnId, turnSeq, entries: extracted, consumed: false };
    localGroups.push(record);
    if (turnId && !localByTurnId.has(turnId)) localByTurnId.set(turnId, record);
    if (turnSeq !== null && !localByTurnSeq.has(turnSeq)) localByTurnSeq.set(turnSeq, record);
  }

  const remoteList = Array.isArray(turnIndexEntries)
    ? turnIndexEntries.filter(isUsableRemoteIndexEntry).slice()
    : [];
  // 远端轻目录按 turnSeq 升序整理（保留无 turnSeq 时的原始相对顺序）。
  remoteList.sort((a, b) => {
    const seqA = normalizeTurnSeq(a.turnSeq);
    const seqB = normalizeTurnSeq(b.turnSeq);
    if (seqA !== null && seqB !== null && seqA !== seqB) return seqA - seqB;
    return 0;
  });

  const merged = [];
  const seenKeys = new Set();
  const pushEntry = entry => {
    if (entry.entryKey) {
      if (seenKeys.has(entry.entryKey)) return;
      seenKeys.add(entry.entryKey);
    }
    merged.push(entry);
  };

  for (const raw of remoteList) {
    const turnId = normalizeTextString(raw.turnId ?? raw.id) || null;
    const turnSeq = normalizeTurnSeq(raw.turnSeq);
    const localRecord = (turnId && localByTurnId.get(turnId))
      || (turnSeq !== null && localByTurnSeq.get(turnSeq))
      || null;

    if (localRecord) {
      if (!localRecord.consumed) {
        localRecord.consumed = true;
        for (const item of localRecord.entries) {
          pushEntry(
            turnSeq !== null && item.turnSeq === null
              ? { ...item, turnSeq }
              : item
          );
        }
      }
      continue;
    }

    const entryKey = turnId || (turnSeq !== null ? `seq:${turnSeq}` : "");
    const userPreview = collapseSingleLine(raw.userPreview || "", USER_MSG_NAV_PREVIEW_MAX_CHARS) || "（历史消息）";
    pushEntry({
      id: entryKey || `remote:${merged.length}`,
      entryKey,
      turnId,
      itemId: null,
      turnSeq,
      source: "remote",
      loaded: false,
      bookmarkable: Boolean(entryKey),
      userPreview,
      replyPreview: "",
      replyState: "remote",
      artifacts: [],
      totalArtifacts: 0,
      overflowArtifacts: 0,
      userIndexInTurn: 0,
      multiUserInTurn: false
    });
  }

  // 追加远端尚未包含的新增本地轮次（或远端返回空数组时的全部本地轮次）。
  for (const record of localGroups) {
    if (record.consumed) continue;
    record.consumed = true;
    for (const item of record.entries) {
      pushEntry(item);
    }
  }

  for (let i = 0; i < merged.length; i++) {
    merged[i] = { ...merged[i], index: i, ordinal: i + 1 };
  }
  return merged;
}

/**
 * 按 `scope + threadId` 隔离的远端轻目录 LRU 缓存（默认 30s TTL、最多 32 会话）。
 *
 * @param {{ ttlMs?: number, maxThreads?: number, now?: () => number }} [options]
 */
export function createTurnIndexCache({
  ttlMs = USER_MSG_NAV_INDEX_TTL_MS,
  maxThreads = USER_MSG_NAV_INDEX_CACHE_MAX,
  now = () => Date.now()
} = {}) {
  const safeTtl = Math.max(0, Number(ttlMs) || 0);
  const safeMax = Math.max(1, Math.floor(Number(maxThreads) || USER_MSG_NAV_INDEX_CACHE_MAX));
  /** @type {Map<string, { entries: object[], fetchedAt: number }>} */
  const cache = new Map();

  function get(scope, threadId) {
    const id = normalizeThreadId(threadId);
    if (!id) return null;
    const key = buildScopeThreadKey(scope, id);
    const hit = cache.get(key);
    if (!hit) return null;
    if (safeTtl > 0 && now() - hit.fetchedAt > safeTtl) {
      cache.delete(key);
      return null;
    }
    // LRU 命中后移至末尾，保持最近访问顺序。
    cache.delete(key);
    cache.set(key, hit);
    return hit.entries;
  }

  function set(scope, threadId, entries) {
    const id = normalizeThreadId(threadId);
    if (!id) return;
    const key = buildScopeThreadKey(scope, id);
    cache.delete(key);
    cache.set(key, {
      entries: Array.isArray(entries) ? entries.slice() : [],
      fetchedAt: now()
    });
    while (cache.size > safeMax) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  function invalidate(scope, threadId) {
    const id = normalizeThreadId(threadId);
    if (!id) return;
    cache.delete(buildScopeThreadKey(scope, id));
  }

  function clear() {
    cache.clear();
  }

  function size() {
    return cache.size;
  }

  return { get, set, invalidate, clear, size };
}

/**
 * 书签持久化存储（按 `elves:user-msg-nav-bookmarks:v1` + `scope + threadId` 严格隔离，带容量上限与容错）。
 *
 * @param {{ storage?: Storage | null, storageKey?: string, maxBuckets?: number, maxPerThread?: number, now?: () => number }} [options]
 */
export function createBookmarkStore({
  storage = typeof globalThis !== "undefined" ? globalThis.localStorage ?? null : null,
  storageKey = USER_MSG_NAV_BOOKMARK_STORAGE_KEY,
  maxBuckets = USER_MSG_NAV_BOOKMARK_MAX_BUCKETS,
  maxPerThread = USER_MSG_NAV_BOOKMARK_MAX_PER_THREAD,
  now = () => Date.now()
} = {}) {
  const safeMaxBuckets = Math.max(1, Math.floor(Number(maxBuckets) || USER_MSG_NAV_BOOKMARK_MAX_BUCKETS));
  const safeMaxPerThread = Math.max(1, Math.floor(Number(maxPerThread) || USER_MSG_NAV_BOOKMARK_MAX_PER_THREAD));
  /** @type {Map<string, { updatedAt: number, keys: string[] }>} */
  let memoryBuckets = new Map();
  let loadedFromStorage = false;

  function hydrateFromStorage() {
    if (!storage || typeof storage.getItem !== "function") {
      loadedFromStorage = true;
      return;
    }
    try {
      const raw = storage.getItem(storageKey);
      const next = new Map();
      if (raw) {
        const parsed = JSON.parse(raw);
        const buckets = parsed && typeof parsed === "object" && parsed.buckets && typeof parsed.buckets === "object"
          ? parsed.buckets
          : {};
        for (const [bucketKey, value] of Object.entries(buckets)) {
          if (!value || typeof value !== "object" || !Array.isArray(value.keys)) continue;
          const cleanKeys = [...new Set(value.keys.filter(k => typeof k === "string" && k.trim()).map(k => k.trim()))]
            .slice(-safeMaxPerThread);
          if (!cleanKeys.length) continue;
          const updatedAt = Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
          next.set(bucketKey, { updatedAt, keys: cleanKeys });
        }
      }
      memoryBuckets = next;
    } catch {
      // 损坏的持久化内容安全退回内存空态，不阻断页面交互。
    }
    loadedFromStorage = true;
  }

  function persistToStorage() {
    if (!storage || typeof storage.setItem !== "function") return;
    // 超出会话桶上限时按最近更新时间 LRU 裁剪。
    if (memoryBuckets.size > safeMaxBuckets) {
      const sorted = [...memoryBuckets.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const dropCount = memoryBuckets.size - safeMaxBuckets;
      for (let i = 0; i < dropCount; i++) {
        memoryBuckets.delete(sorted[i][0]);
      }
    }
    const serialized = { version: 1, buckets: Object.fromEntries(memoryBuckets.entries()) };
    try {
      storage.setItem(storageKey, JSON.stringify(serialized));
    } catch {
      // 忽略隐私模式或配额溢出错误，保持当前会话内存可用。
    }
  }

  function ensureLoaded() {
    if (!loadedFromStorage) hydrateFromStorage();
  }

  function list(scope, threadId) {
    ensureLoaded();
    const id = normalizeThreadId(threadId);
    if (!id) return [];
    const bucket = memoryBuckets.get(buildScopeThreadKey(scope, id));
    return bucket ? bucket.keys.slice() : [];
  }

  function has(scope, threadId, entryKey) {
    const key = normalizeTextString(entryKey);
    if (!key) return false;
    return list(scope, threadId).includes(key);
  }

  function toggle(scope, threadId, entryKey) {
    ensureLoaded();
    const id = normalizeThreadId(threadId);
    const key = normalizeTextString(entryKey);
    if (!id || !key) return false;
    const bucketKey = buildScopeThreadKey(scope, id);
    const current = memoryBuckets.get(bucketKey)?.keys.slice() || [];
    const idx = current.indexOf(key);
    let bookmarked;
    if (idx >= 0) {
      current.splice(idx, 1);
      bookmarked = false;
    } else {
      current.push(key);
      while (current.length > safeMaxPerThread) current.shift();
      bookmarked = true;
    }
    if (current.length) {
      memoryBuckets.set(bucketKey, { updatedAt: now(), keys: current });
    } else {
      memoryBuckets.delete(bucketKey);
    }
    persistToStorage();
    return bookmarked;
  }

  function reload() {
    loadedFromStorage = false;
    hydrateFromStorage();
  }

  return { list, has, toggle, reload };
}

/**
 * 计算指向项与上下最多 3 个邻项的波浪距离映射（0 为指向全长 26px，1/2/3 对应 0.7 / 0.4 / 0.2 进度）。
 *
 * @param {number} activeIndex
 * @param {number} totalCount
 * @param {number} [radius]
 * @returns {Map<number, number>}
 */
export function computeProximityLevels(activeIndex, totalCount, radius = PROXIMITY_RADIUS) {
  const levels = new Map();
  if (!Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex >= totalCount) return levels;
  const maxDist = Math.max(0, Math.floor(Number(radius) || 0));
  const start = Math.max(0, activeIndex - maxDist);
  const end = Math.min(totalCount - 1, activeIndex + maxDist);
  for (let i = start; i <= end; i++) {
    levels.set(i, Math.abs(i - activeIndex));
  }
  return levels;
}

function renderArtifactIcon(kind) {
  switch (kind) {
    case "file": return icon("fileChange");
    case "image": return icon("image");
    case "command": return icon("terminal");
    case "web": return icon("globe");
    default: return icon("document");
  }
}

function escapeAttrValue(value) {
  const str = String(value ?? "");
  if (typeof globalThis.CSS?.escape === "function") return globalThis.CSS.escape(str);
  return str.replace(/["\\]/g, "\\$&");
}

function isAbortError(error) {
  return Boolean(error && (error.name === "AbortError" || error.code === "ABORT_ERR" || error.aborted === true));
}

/**
 * 创建 OPT-012 桌面主会话左侧用户消息导航栏实例。
 *
 * @param {object} options
 * @returns {{ mount: () => void, refresh: (opts?: { immediate?: boolean, forceIndex?: boolean }) => void, syncCurrentReading: () => void, onSessionChanged: () => void, dispose: () => void, getState: () => object }}
 */
export function createUserMessageNav(options = {}) {
  const hostEl = options.hostEl || null;
  const messagesEl = options.messagesEl || null;
  const getThreadId = typeof options.getThreadId === "function" ? options.getThreadId : () => "";
  const getOwnerScope = typeof options.getOwnerScope === "function" ? options.getOwnerScope : () => "default";
  const getTurns = typeof options.getTurns === "function" ? options.getTurns : () => [];
  const getTurnNode = typeof options.getTurnNode === "function" ? options.getTurnNode : null;
  const jumpToTurn = typeof options.jumpToTurn === "function" ? options.jumpToTurn : null;
  const onBeforeScrollNavigate = typeof options.onBeforeScrollNavigate === "function"
    ? options.onBeforeScrollNavigate
    : null;
  const performNavigationScroll = typeof options.performNavigationScroll === "function"
    ? options.performNavigationScroll
    : null;
  const scrollToVirtualTurn = typeof options.scrollToVirtualTurn === "function"
    ? options.scrollToVirtualTurn
    : null;
  const readTurnIndexFn = typeof options.readTurnIndex === "function" ? options.readTurnIndex : defaultReadTurnIndex;
  const notifyFn = typeof options.notice === "function"
    ? options.notice
    : noticeModule.notice;
  const isDesktopMain = typeof options.isDesktopMain === "function"
    ? options.isDesktopMain
    : () => (typeof window === "undefined" ? true : window.innerWidth > 760);
  const isReducedMotion = typeof options.isReducedMotion === "function"
    ? options.isReducedMotion
    : motionModule.prefersReducedMotion;
  const getLeftGutterPx = typeof options.getLeftGutterPx === "function" ? options.getLeftGutterPx : null;
  const nowFn = typeof options.now === "function" ? options.now : () => Date.now();
  // 强制守住 DESIGN.md 第 57 条悬停 300ms 最低延迟下限，防止业务侧误传过小值。
  const hoverDelayMs = Math.max(
    DEFAULT_HOVER_POPUP_DELAY_MS,
    Number.isFinite(Number(options.hoverDelayMs)) ? Number(options.hoverDelayMs) : DEFAULT_HOVER_POPUP_DELAY_MS
  );
  const flashDurationMs = Number.isFinite(Number(options.flashDurationMs)) && Number(options.flashDurationMs) >= 0
    ? Number(options.flashDurationMs)
    : USER_MSG_NAV_FLASH_MS;

  const scheduleIdleFn = typeof options.scheduleIdle === "function"
    ? options.scheduleIdle
    : (cb, idleOpts) => {
        if (typeof globalThis.requestIdleCallback === "function") {
          return { kind: "idle", id: globalThis.requestIdleCallback(cb, idleOpts) };
        }
        return { kind: "timeout", id: setTimeout(cb, 0) };
      };
  const cancelIdleFn = typeof options.cancelIdle === "function"
    ? options.cancelIdle
    : handle => {
        if (!handle) return;
        if (handle.kind === "idle" && typeof globalThis.cancelIdleCallback === "function") {
          globalThis.cancelIdleCallback(handle.id);
        } else if (handle.kind === "timeout") {
          clearTimeout(handle.id);
        } else {
          clearTimeout(handle);
        }
      };

  const indexCache = createTurnIndexCache({
    ttlMs: options.indexTtlMs ?? USER_MSG_NAV_INDEX_TTL_MS,
    maxThreads: options.indexCacheMax ?? USER_MSG_NAV_INDEX_CACHE_MAX,
    now: nowFn
  });

  const bookmarkStore = createBookmarkStore({
    storage: options.storage !== undefined
      ? options.storage
      : (typeof globalThis !== "undefined" ? globalThis.localStorage ?? null : null),
    storageKey: options.bookmarkStorageKey || USER_MSG_NAV_BOOKMARK_STORAGE_KEY,
    now: nowFn
  });

  let mounted = false;
  let disposed = false;
  let visible = false;
  let sessionEpoch = 0;
  let activeThreadId = "";
  let activeOwnerScope = "";

  /** @type {object[]} */
  let entries = [];
  /** @type {object[]} */
  let groups = [];
  /** @type {Map<string, { group: object, node: HTMLElement, ticks: HTMLButtonElement[] }>} */
  const renderedGroups = new Map();
  /** @type {HTMLButtonElement[]} */
  let tickNodesByIndex = [];
  /** @type {Map<string, string>} */
  const entryErrors = new Map();

  let currentEntryKey = "";
  let currentEntryIndex = -1;
  let hoveredIndex = -1;
  let previewOpen = false;
  let previewEntryKey = "";
  let previewIndex = -1;
  let loadingEntryKey = "";
  let pointerInsideRail = false;
  let pointerInsidePreview = false;
  let keyboardFocusActive = false;
  let lastInputWasPointer = false;
  let suppressFocusOpen = false;

  let idleHandle = null;
  let hoverOpenTimer = null;
  let previewCloseTimer = null;
  let scrollSyncFrame = null;
  let flashTimer = null;
  let flashTargetNode = null;
  let turnIndexController = null, turnIndexInFlightKey = "", turnIndexSyncError = "", jumpController = null, resizeObserver = null;

  // 拖扫态状态机
  let scrubPointerId = null, scrubStartY = 0, scrubMoved = false, scrubLastKey = "", suppressNextClick = false, suppressClickResetTimer = null;

  // DOM 引用
  let rootEl = null, railEl = null, previewEl = null, previewPromptEl = null, previewBookmarkBtn = null, previewReplyEl = null, previewRetryBtn = null, previewArtifactsEl = null, syncNoticeEl = null, syncNoticeTextEl = null, syncRetryBtn = null;

  function clearIdleSchedule() {
    if (idleHandle == null) return;
    const handle = idleHandle;
    idleHandle = null;
    try { cancelIdleFn(handle); } catch {}
  }

  function clearHoverOpenTimer() {
    if (hoverOpenTimer == null) return;
    clearTimeout(hoverOpenTimer);
    hoverOpenTimer = null;
  }

  function clearPreviewCloseTimer() {
    if (previewCloseTimer == null) return;
    clearTimeout(previewCloseTimer);
    previewCloseTimer = null;
  }

  function clearFlashHighlight() {
    if (flashTimer != null) {
      clearTimeout(flashTimer);
      flashTimer = null;
    }
    if (flashTargetNode) {
      flashTargetNode.classList?.remove?.("user-msg-nav-flash");
      flashTargetNode = null;
    }
  }

  function abortTurnIndexRequest() {
    if (turnIndexController) {
      try { turnIndexController.abort(); } catch {}
      turnIndexController = null;
    }
    turnIndexInFlightKey = "";
  }

  function abortJumpRequest() {
    if (jumpController) {
      try { jumpController.abort(); } catch {}
      jumpController = null;
    }
    loadingEntryKey = "";
  }

  function resetScrubState() {
    if (scrubPointerId != null && railEl && typeof railEl.releasePointerCapture === "function") {
      try { railEl.releasePointerCapture(scrubPointerId); } catch {}
    }
    scrubPointerId = null;
    scrubStartY = 0;
    scrubMoved = false;
    scrubLastKey = "";
    if (railEl?.dataset) delete railEl.dataset.scrubbing;
  }

  function armSuppressNextClick() {
    suppressNextClick = true;
    if (suppressClickResetTimer != null) clearTimeout(suppressClickResetTimer);
    suppressClickResetTimer = setTimeout(() => {
      suppressNextClick = false;
      suppressClickResetTimer = null;
    }, 50);
  }

  function measureLeftGutterPx() {
    if (getLeftGutterPx) {
      const value = Number(getLeftGutterPx());
      return Number.isFinite(value) ? value : 0;
    }
    if (!messagesEl) return 0;
    const scrollerRect = typeof messagesEl.getBoundingClientRect === "function"
      ? messagesEl.getBoundingClientRect()
      : null;

    if (scrollerRect && Number.isFinite(scrollerRect.left)) {
      const firstContent = messagesEl.querySelector?.(":scope > .turn, :scope > [data-turn-id], :scope > .message")
        || messagesEl.querySelector?.(".turn, [data-turn-id], .message")
        || null;
      if (firstContent && typeof firstContent.getBoundingClientRect === "function") {
        const contentRect = firstContent.getBoundingClientRect();
        if (contentRect && Number.isFinite(contentRect.left) && (contentRect.width > 0 || contentRect.left > scrollerRect.left)) {
          return Math.max(0, contentRect.left - scrollerRect.left);
        }
      }
    }

    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      try {
        const padLeft = parseFloat(window.getComputedStyle(messagesEl)?.paddingLeft || "0");
        if (Number.isFinite(padLeft) && padLeft > 0) return padLeft;
      } catch {}
    }
    return 0;
  }

  function syncVerticalCenterToMessages() {
    if (!rootEl || !hostEl || !messagesEl) return;
    if (typeof hostEl.getBoundingClientRect !== "function" || typeof messagesEl.getBoundingClientRect !== "function") {
      return;
    }
    const hostRect = hostEl.getBoundingClientRect();
    const msgRect = messagesEl.getBoundingClientRect();
    if (!hostRect || !msgRect || hostRect.height <= 0 || msgRect.height <= 0) return;
    const centerY = (msgRect.top - hostRect.top) + msgRect.height / 2;
    if (Number.isFinite(centerY) && centerY > 0) {
      rootEl.style?.setProperty?.("--user-msg-nav-center-y", `${Math.round(centerY)}px`);
    }
  }

  function isEntryBookmarked(entry) {
    if (!entry || !entry.bookmarkable || !activeThreadId) return false;
    return bookmarkStore.has(activeOwnerScope, activeThreadId, entry.entryKey);
  }

  function applyProximityToTicks(centerIndex) {
    hoveredIndex = centerIndex;
    const levels = computeProximityLevels(centerIndex, tickNodesByIndex.length, PROXIMITY_RADIUS);
    for (let i = 0; i < tickNodesByIndex.length; i++) {
      const tick = tickNodesByIndex[i];
      if (!tick) continue;
      const dist = levels.get(i);
      if (dist === undefined) {
        if (tick.dataset && "proximity" in tick.dataset) delete tick.dataset.proximity;
        tick.removeAttribute?.("data-proximity");
        tick.classList?.remove?.("is-active");
      } else {
        if (tick.dataset) tick.dataset.proximity = String(dist);
        tick.setAttribute?.("data-proximity", String(dist));
        tick.classList?.toggle?.("is-active", dist === 0);
      }
    }
  }

  function updateTickBookmarkVisual(entryKey, bookmarked) {
    for (const tick of tickNodesByIndex) {
      if (!tick) continue;
      const key = tick.dataset?.entryKey || tick.getAttribute?.("data-entry-key") || "";
      if (key !== entryKey) continue;
      tick.classList?.toggle?.("is-bookmarked", bookmarked);
      if (tick.dataset) {
        if (bookmarked) tick.dataset.bookmarked = "true";
        else delete tick.dataset.bookmarked;
      }
      if (bookmarked) tick.setAttribute?.("data-bookmarked", "true");
      else tick.removeAttribute?.("data-bookmarked");
    }
  }

  function positionPreviewForIndex(index) {
    if (!previewEl || !railEl || !rootEl) return;
    const tick = tickNodesByIndex[index];
    if (!tick) return;
    if (typeof tick.getBoundingClientRect === "function" && typeof rootEl.getBoundingClientRect === "function") {
      const tickRect = tick.getBoundingClientRect();
      const rootRect = rootEl.getBoundingClientRect();
      if (tickRect && rootRect && rootRect.height > 0 && (tickRect.height > 0 || tickRect.top !== 0)) {
        const rawTop = (tickRect.top - rootRect.top) + tickRect.height / 2;
        const clamped = Math.max(24, Math.min(rootRect.height - 24, rawTop));
        previewEl.style?.setProperty?.("--user-msg-nav-preview-top", `${Math.round(clamped)}px`);
        return;
      }
    }
    const offset = index * USER_MSG_NAV_TICK_STEP_PX - (Number(railEl.scrollTop) || 0) + USER_MSG_NAV_TICK_STEP_PX / 2;
    previewEl.style?.setProperty?.("--user-msg-nav-preview-top", `${Math.max(24, Math.round(offset))}px`);
  }

  function renderPreviewContent(entry) {
    if (!previewEl || !entry) return;
    previewPromptEl.textContent = entry.userPreview || "（空消息）";

    const bookmarked = isEntryBookmarked(entry);
    const canBookmark = Boolean(entry.bookmarkable && activeThreadId);
    previewBookmarkBtn.disabled = !canBookmark;
    previewBookmarkBtn.setAttribute("aria-disabled", canBookmark ? "false" : "true");
    previewBookmarkBtn.setAttribute("aria-pressed", bookmarked ? "true" : "false");
    const bookmarkTitle = !canBookmark
      ? "该消息尚无稳定标识，暂不支持书签"
      : (bookmarked ? "取消书签" : "加入书签");
    previewBookmarkBtn.setAttribute("aria-label", bookmarkTitle);
    previewBookmarkBtn.title = bookmarkTitle;
    previewBookmarkBtn.classList?.toggle?.("is-bookmarked", bookmarked);

    const errMsg = entry.entryKey ? entryErrors.get(entry.entryKey) : "";
    const isLoading = Boolean(loadingEntryKey && entry.entryKey && loadingEntryKey === entry.entryKey);
    let replyClass = "user-msg-nav-preview-reply";
    let replyText = "";
    if (isLoading) {
      replyClass += " is-loading";
      replyText = "正在加载该轮历史…";
    } else if (errMsg) {
      replyClass += " is-error";
      replyText = errMsg;
    } else if (entry.replyState === "remote" || !entry.loaded) {
      replyClass += " is-remote";
      replyText = "点击加载并定位该轮历史";
    } else if (entry.replyState === "ready" && entry.replyPreview) {
      replyClass += " is-ready";
      replyText = entry.replyPreview;
    } else {
      replyClass += " is-empty";
      replyText = "暂无回复";
    }
    previewReplyEl.className = replyClass;
    previewReplyEl.textContent = replyText;
    if (previewRetryBtn) {
      previewRetryBtn.hidden = !errMsg || isLoading;
      previewRetryBtn.disabled = isLoading;
    }

    const artifacts = Array.isArray(entry.artifacts) ? entry.artifacts : [];
    if (!artifacts.length) {
      previewArtifactsEl.hidden = true;
      previewArtifactsEl.replaceChildren();
    } else {
      const chipNodes = [];
      for (const artifact of artifacts.slice(0, 2)) {
        const chip = element("span", "user-msg-nav-artifact-chip");
        chip.dataset.artifactKind = artifact.kind;
        chip.append(renderArtifactIcon(artifact.kind), element("span", "user-msg-nav-artifact-label", artifact.label));
        chipNodes.push(chip);
      }
      if (entry.overflowArtifacts > 0) {
        chipNodes.push(element("span", "user-msg-nav-artifact-more", `+${entry.overflowArtifacts}`));
      }
      previewArtifactsEl.replaceChildren(...chipNodes);
      previewArtifactsEl.hidden = false;
    }
  }

  function showPreviewForIndex(index) {
    if (disposed || !visible || !previewEl) return;
    const entry = entries[index];
    if (!entry) return;
    clearHoverOpenTimer();
    clearPreviewCloseTimer();
    previewOpen = true;
    previewIndex = index;
    previewEntryKey = entry.entryKey || entry.id || "";
    renderPreviewContent(entry);
    positionPreviewForIndex(index);
    previewEl.hidden = false;
    previewEl.setAttribute("aria-hidden", "false");
    if (previewEl.dataset) previewEl.dataset.entryKey = previewEntryKey;
  }

  function hidePreview({ resetProximity = true } = {}) {
    clearHoverOpenTimer();
    clearPreviewCloseTimer();
    previewOpen = false;
    previewIndex = -1;
    previewEntryKey = "";
    if (previewEl) {
      const doc = hostEl?.ownerDocument || (typeof document !== "undefined" ? document : null);
      const activeEl = doc?.activeElement || null;
      if (activeEl && previewEl.contains?.(activeEl)) {
        activeEl.blur?.();
      }
      previewEl.hidden = true;
      previewEl.setAttribute("aria-hidden", "true");
      if (previewEl.dataset) delete previewEl.dataset.entryKey;
    }
    if (resetProximity) {
      applyProximityToTicks(-1);
    }
  }

  function scheduleHoverPreview(index) {
    if (disposed || !visible || scrubPointerId != null) return;
    if (index < 0 || index >= entries.length) return;
    clearPreviewCloseTimer();
    applyProximityToTicks(index);
    // 预览卡已打开后连续移动到相邻刻度时立即切换内容，无需重新等待 300ms。
    if (previewOpen) {
      showPreviewForIndex(index);
      return;
    }
    clearHoverOpenTimer();
    hoverOpenTimer = setTimeout(() => {
      hoverOpenTimer = null;
      if (disposed || !visible || scrubPointerId != null) return;
      if (hoveredIndex !== index) return;
      showPreviewForIndex(index);
    }, hoverDelayMs);
  }

  function schedulePreviewCloseIfOutside() {
    clearPreviewCloseTimer();
    if (!previewOpen) {
      // 尚未弹出预览卡时鼠标移出刻度须立即取消挂起的 300ms 计时并重置波浪放大。
      clearHoverOpenTimer();
      applyProximityToTicks(-1);
      return;
    }
    previewCloseTimer = setTimeout(() => {
      previewCloseTimer = null;
      if (pointerInsideRail || pointerInsidePreview) return;
      const activeEl = hostEl?.ownerDocument?.activeElement || (typeof document !== "undefined" ? document.activeElement : null);
      if (keyboardFocusActive && activeEl && rootEl?.contains?.(activeEl)) return;
      hidePreview({ resetProximity: true });
    }, PREVIEW_BRIDGE_CLOSE_MS);
  }

  function ensureTickVisibleInRail(index) {
    if (!railEl || index < 0 || scrubPointerId != null) return;
    const viewportH = Number(railEl.clientHeight) || 0;
    const scrollH = Number(railEl.scrollHeight) || 0;
    if (viewportH <= 0 || scrollH <= viewportH) return;
    const top = index * USER_MSG_NAV_TICK_STEP_PX;
    const bottom = top + USER_MSG_NAV_TICK_STEP_PX;
    const currentTop = Number(railEl.scrollTop) || 0;
    if (top >= currentTop && bottom <= currentTop + viewportH) return;
    const margin = USER_MSG_NAV_TICK_STEP_PX * 2;
    const maxScroll = Math.max(0, scrollH - viewportH);
    const nextTop = top < currentTop
      ? Math.max(0, top - margin)
      : Math.min(maxScroll, bottom - viewportH + margin);
    railEl.scrollTop = nextTop;
  }

  function applyCurrentReadingMarker(nextIndex, { scrollRail = true } = {}) {
    const validIndex = Number.isInteger(nextIndex) && nextIndex >= 0 && nextIndex < entries.length ? nextIndex : -1;
    const nextKey = validIndex >= 0 ? (entries[validIndex].entryKey || entries[validIndex].id || "") : "";
    currentEntryIndex = validIndex;
    currentEntryKey = nextKey;

    for (let i = 0; i < tickNodesByIndex.length; i++) {
      const tick = tickNodesByIndex[i];
      if (!tick) continue;
      const isCurrent = i === validIndex;
      tick.classList?.toggle?.("is-current", isCurrent);
      if (isCurrent) tick.setAttribute?.("aria-current", "true");
      else tick.removeAttribute?.("aria-current");
    }

    if (scrollRail && validIndex >= 0) {
      ensureTickVisibleInRail(validIndex);
    }
  }

  function resolveTargetMessageNode(entry) {
    if (!entry) return null;
    let turnNode = null;
    if (getTurnNode && entry.turnId) {
      try {
        turnNode = getTurnNode(entry.turnId, entry.itemId) || null;
      } catch {
        turnNode = null;
      }
    }
    if (turnNode) {
      if (entry.itemId && typeof turnNode.querySelector === "function") {
        const byItem = turnNode.querySelector(`[data-item-id="${escapeAttrValue(entry.itemId)}"]`);
        if (byItem) return byItem;
      }
      if (!turnNode.classList?.contains?.("user-message") && typeof turnNode.querySelector === "function") {
        const userNode = turnNode.querySelector(".user-message");
        if (userNode) return userNode;
      }
      return turnNode;
    }

    if (!messagesEl || typeof messagesEl.querySelector !== "function") return null;
    if (entry.turnId && entry.itemId) {
      const exactKey = messagesEl.querySelector(`[data-key="${escapeAttrValue(`${entry.turnId}:${entry.itemId}`)}"]`);
      if (exactKey) return exactKey;
      const nestedItem = messagesEl.querySelector(
        `[data-turn-id="${escapeAttrValue(entry.turnId)}"] [data-item-id="${escapeAttrValue(entry.itemId)}"]`
      );
      if (nestedItem) return nestedItem;
    }
    if (entry.itemId) {
      const byItemOnly = messagesEl.querySelector(`[data-item-id="${escapeAttrValue(entry.itemId)}"]`);
      if (byItemOnly) return byItemOnly;
    }
    if (entry.turnId) {
      const section = messagesEl.querySelector(`[data-turn-id="${escapeAttrValue(entry.turnId)}"]`);
      if (section) {
        return section.querySelector?.(".user-message") || section;
      }
    }
    return null;
  }

  function resolveHighlightBubble(node) {
    if (!node) return null;
    if (node.classList?.contains?.("user-bubble")) return node;
    const bubble = node.querySelector?.(".user-bubble");
    return bubble || node;
  }

  function triggerFlashHighlight(node) {
    clearFlashHighlight();
    if (!node || isReducedMotion() || flashDurationMs <= 0) return;
    const target = resolveHighlightBubble(node);
    if (!target || !target.classList) return;
    // 先移除再添加，确保重复定位同一气泡可重新触发闪烁过渡。
    target.classList.remove("user-msg-nav-flash");
    target.classList.add("user-msg-nav-flash");
    flashTargetNode = target;
    flashTimer = setTimeout(() => {
      flashTimer = null;
      if (flashTargetNode) {
        flashTargetNode.classList?.remove?.("user-msg-nav-flash");
        flashTargetNode = null;
      }
    }, flashDurationMs);
  }

  function computeTargetScrollTop(node) {
    if (!messagesEl || !node) return null;
    const currentScrollTop = Number(messagesEl.scrollTop) || 0;
    const clientHeight = Number(messagesEl.clientHeight) || 0;
    const scrollHeight = Number(messagesEl.scrollHeight) || 0;
    const maxScrollTop = scrollHeight > clientHeight ? scrollHeight - clientHeight : Number.POSITIVE_INFINITY;
    const topPadding = 24;

    if (typeof node.getBoundingClientRect === "function" && typeof messagesEl.getBoundingClientRect === "function") {
      const nodeRect = node.getBoundingClientRect();
      const scrollerRect = messagesEl.getBoundingClientRect();
      if (nodeRect && scrollerRect && Number.isFinite(nodeRect.top) && Number.isFinite(scrollerRect.top)
          && (nodeRect.height > 0 || nodeRect.top !== 0 || scrollerRect.top !== 0)) {
        const raw = currentScrollTop + (nodeRect.top - scrollerRect.top) - topPadding;
        return Math.max(0, Math.min(maxScrollTop, raw));
      }
    }
    if (typeof node.offsetTop === "number" && Number.isFinite(node.offsetTop)) {
      const raw = node.offsetTop - topPadding;
      return Math.max(0, Math.min(maxScrollTop, raw));
    }
    return null;
  }

  function scrollMessagesToNode(node, { forceInstant = false, flash = true, reason = "click", entry = null } = {}) {
    if (!messagesEl || !node) return false;
    const targetTop = computeTargetScrollTop(node);
    const currentTop = Number(messagesEl.scrollTop) || 0;
    const viewportH = Math.max(1, Number(messagesEl.clientHeight) || 0);
    const distance = targetTop == null ? 0 : Math.abs(targetTop - currentTop);
    const useSmooth = !forceInstant && !isReducedMotion() && targetTop != null && distance <= viewportH;
    const behavior = useSmooth ? "smooth" : "auto";

    // ARCH-004 Phase 4（OPT-012 导航滚动收口）：优先委托宿主受控导航滚动原语，
    // 统一在写入 scrollTop / smooth scrollTo 前后登记编程式导航保护与 widthAnchor，避免近底导航误触发 reengage 与已读上报。
    if (performNavigationScroll) {
      performNavigationScroll({
        top: targetTop,
        node,
        behavior,
        smooth: useSmooth,
        reason,
        entry
      });
    } else if (targetTop != null) {
      if (typeof messagesEl.scrollTo === "function") {
        messagesEl.scrollTo({ top: targetTop, behavior });
      } else {
        messagesEl.scrollTop = targetTop;
      }
    } else if (typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "start", behavior });
    }

    if (flash) {
      triggerFlashHighlight(node);
    }
    return true;
  }

  function syncCurrentReadingNow() {
    if (disposed || !visible || !entries.length || !messagesEl) return;
    const currentScrollTop = Number(messagesEl.scrollTop) || 0;
    const viewportH = Number(messagesEl.clientHeight) || 0;
    const scrollerRect = typeof messagesEl.getBoundingClientRect === "function"
      ? messagesEl.getBoundingClientRect()
      : null;
    const focusOffset = viewportH > 0 ? viewportH * 0.32 : 120;

    let bestIndex = -1;
    let firstLoadedIndex = -1;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry.loaded) continue;
      const node = resolveTargetMessageNode(entry);
      if (!node) continue;
      if (firstLoadedIndex < 0) firstLoadedIndex = i;

      let relativeTop = null;
      if (scrollerRect && typeof node.getBoundingClientRect === "function") {
        const rect = node.getBoundingClientRect();
        if (rect && Number.isFinite(rect.top) && (rect.height > 0 || rect.top !== 0 || scrollerRect.top !== 0)) {
          relativeTop = rect.top - scrollerRect.top;
        }
      }
      if (relativeTop == null && typeof node.offsetTop === "number" && Number.isFinite(node.offsetTop)) {
        relativeTop = node.offsetTop - currentScrollTop;
      }
      if (relativeTop == null) continue;
      if (relativeTop <= focusOffset) {
        bestIndex = i;
      } else {
        break;
      }
    }

    const resolvedIndex = bestIndex >= 0 ? bestIndex : firstLoadedIndex;
    if (resolvedIndex >= 0) {
      applyCurrentReadingMarker(resolvedIndex, { scrollRail: scrubPointerId == null });
    }
  }

  function scheduleScrollSync() {
    if (disposed || !visible || scrollSyncFrame != null) return;
    if (typeof requestAnimationFrame === "function") {
      scrollSyncFrame = requestAnimationFrame(() => {
        scrollSyncFrame = null;
        syncCurrentReadingNow();
      });
    } else {
      syncCurrentReadingNow();
    }
  }

  async function navigateToEntry(entry, { forceInstant = false, flash = true, reason = "click" } = {}) {
    if (disposed || !entry) return false;
    const localNode = entry.loaded ? resolveTargetMessageNode(entry) : null;
    if (localNode) {
      abortJumpRequest();
      if (entry.entryKey) entryErrors.delete(entry.entryKey);
      onBeforeScrollNavigate?.();
      scrollMessagesToNode(localNode, { forceInstant, flash, reason, entry });
      applyCurrentReadingMarker(entry.index, { scrollRail: scrubPointerId == null });
      if (previewOpen && previewEntryKey === (entry.entryKey || entry.id)) {
        renderPreviewContent(entry);
      }
      return true;
    }

    // 未加载远处刻度：严禁猜测或跳转到相邻错误消息；必须走 jumpToTurn 显式加载并精确校验落点。
    abortJumpRequest();
    const requestEpoch = sessionEpoch;
    const targetKey = entry.entryKey || entry.id || "";
    const controller = new AbortController();
    jumpController = controller;
    loadingEntryKey = targetKey;
    if (targetKey) entryErrors.delete(targetKey);
    if (previewOpen && previewEntryKey === targetKey) {
      renderPreviewContent(entry);
    }

    const reportFailure = (reason, activeEntry = null) => {
      const message = normalizeTextString(reason) || "定位目标历史消息失败";
      const activeKey = activeEntry?.entryKey || activeEntry?.id || "";
      if (targetKey) entryErrors.set(targetKey, message);
      if (activeKey && activeKey !== targetKey) entryErrors.set(activeKey, message);
      if (previewOpen && (previewEntryKey === targetKey || (activeKey && previewEntryKey === activeKey))) {
        const latest = (activeKey ? entries.find(item => (item.entryKey || item.id) === activeKey) : null)
          || (targetKey ? entries.find(item => (item.entryKey || item.id) === targetKey) : null)
          || activeEntry
          || entry;
        renderPreviewContent(latest);
      }
      notifyFn(message, true);
    };

    if (!jumpToTurn) {
      loadingEntryKey = "";
      jumpController = null;
      reportFailure("当前会话暂不支持加载该轮历史消息");
      return false;
    }

    try {
      // ARCH-004 Phase 4（P1-4）：传 scroll: false 交由导航栏单次完成精确顶距对齐与 1400ms 高亮，避免双次冲突滚动。
      const result = await jumpToTurn({
        turnId: entry.turnId,
        turnSeq: entry.turnSeq,
        itemId: entry.itemId,
        entryKey: entry.entryKey,
        signal: controller.signal,
        scroll: false
      });
      if (disposed || controller.signal.aborted || requestEpoch !== sessionEpoch || jumpController !== controller) {
        return false;
      }
      jumpController = null;
      loadingEntryKey = "";

      if (result === false || (result && typeof result === "object" && result.ok === false)) {
        reportFailure(formatNavJumpFailureMessage(result, "目标消息已不存在或加载失败"));
        return false;
      }

      // 重新同步本地已加载轮次后再按优先级精确匹配目标（支持 turnSeq-only 远端项凭 result.turnId 命中），
      // 目标缺失时仍严格拒绝误跳相邻消息。
      // ARCH-004 Phase 4（Round 2 P2-1）：turnSeq-only 项补载后 entryKey 会从 seq:<N> 晋升为真实 turnId，
      // 通过 promotePreviewKey 原地迁移 previewEntryKey 并保留 previewOpen 与波浪态，绝不先 hidePreview 再重开。
      const resultTurnId = typeof result?.turnId === "string" && result.turnId.trim() ? result.turnId.trim() : null;
      const resultTurnSeq = Number.isInteger(result?.turnSeq) && result.turnSeq >= 0 ? result.turnSeq : null;
      const fallbackTurnSeq = resultTurnSeq ?? (Number.isInteger(entry.turnSeq) && entry.turnSeq >= 0 ? entry.turnSeq : null);
      const promotePreviewKey = targetKey ? {
        fromKey: targetKey,
        toKey: resultTurnId || "",
        toTurnId: resultTurnId || entry.turnId || "",
        toTurnSeq: fallbackTurnSeq,
        toItemId: entry.itemId || ""
      } : null;
      rebuildAndRenderNow({ triggerIndexFetch: false, promotePreviewKey });
      const refreshedEntry = (resultTurnId && entry.itemId
        ? entries.find(item => item.turnId === resultTurnId && item.itemId === entry.itemId)
        : null)
        || (resultTurnId ? entries.find(item => item.turnId === resultTurnId) : null)
        || (targetKey ? entries.find(item => (item.entryKey || item.id) === targetKey) : null)
        || (entry.turnId ? entries.find(item => item.turnId === entry.turnId) : null)
        || (fallbackTurnSeq !== null ? entries.find(item => item.turnSeq === fallbackTurnSeq) : null)
        || entry;
      const resolvedTurnId = resultTurnId || refreshedEntry?.turnId || entry.turnId || null;
      const lookupEntry = resolvedTurnId && refreshedEntry?.turnId !== resolvedTurnId
        ? { ...refreshedEntry, turnId: resolvedTurnId }
        : refreshedEntry;
      const expectedNodeTurnId = resolvedTurnId || entry.turnId || null;
      const targetNode = (result && typeof result === "object" && result.node && typeof result.node === "object"
        && (!expectedNodeTurnId || !result.node.dataset?.turnId || result.node.dataset.turnId === expectedNodeTurnId))
        ? result.node
        : resolveTargetMessageNode(lookupEntry);

      if (!targetNode) {
        reportFailure("目标消息已被删除或回退，无法定位", refreshedEntry);
        return false;
      }

      if (targetKey) entryErrors.delete(targetKey);
      const refreshedKey = refreshedEntry?.entryKey || refreshedEntry?.id || "";
      if (refreshedKey) entryErrors.delete(refreshedKey);
      onBeforeScrollNavigate?.();
      scrollMessagesToNode(targetNode, { forceInstant: true, flash, reason: "remote-jump", entry: refreshedEntry });
      applyCurrentReadingMarker(refreshedEntry.index, { scrollRail: true });
      if (previewOpen && (previewEntryKey === targetKey || (refreshedKey && previewEntryKey === refreshedKey))) {
        if (refreshedKey) {
          previewEntryKey = refreshedKey;
          if (previewEl?.dataset) previewEl.dataset.entryKey = refreshedKey;
        }
        if (Number.isInteger(refreshedEntry?.index) && refreshedEntry.index >= 0) {
          previewIndex = refreshedEntry.index;
          renderPreviewContent(refreshedEntry);
          positionPreviewForIndex(refreshedEntry.index);
        } else {
          renderPreviewContent(refreshedEntry);
        }
      }
      return true;
    } catch (error) {
      if (disposed || controller.signal.aborted || isAbortError(error) || requestEpoch !== sessionEpoch) {
        if (jumpController === controller) {
          jumpController = null;
          loadingEntryKey = "";
        }
        return false;
      }
      if (jumpController === controller) {
        jumpController = null;
        loadingEntryKey = "";
      }
      reportFailure(formatNavJumpFailureMessage({ error }, "定位目标历史消息失败"));
      return false;
    }
  }

  function createTickButton(entry) {
    const btn = element("button", "user-msg-nav-tick");
    btn.type = "button";
    const key = entry.entryKey || entry.id || "";
    btn.dataset.entryKey = key;
    if (entry.turnId) btn.dataset.turnId = entry.turnId;
    if (entry.itemId) btn.dataset.itemId = entry.itemId;
    if (entry.turnSeq !== null) btn.dataset.turnSeq = String(entry.turnSeq);
    btn.dataset.entryIndex = String(entry.index);
    btn.dataset.loaded = entry.loaded ? "true" : "false";
    const labelPrefix = `第 ${entry.ordinal} 条用户消息：`;
    btn.setAttribute("aria-label", `${labelPrefix}${entry.userPreview}`);
    const bar = element("span", "user-msg-nav-bar");
    bar.setAttribute("aria-hidden", "true");
    btn.append(bar);
    if (isEntryBookmarked(entry)) {
      btn.classList.add("is-bookmarked");
      btn.dataset.bookmarked = "true";
    }
    return btn;
  }

  function syncExistingGroupTicks(record, group) {
    record.group = group;
    if (record.node?.dataset) {
      record.node.dataset.groupIndex = String(group.groupIndex);
      record.node.dataset.range = group.label;
    }
    for (let i = 0; i < group.entries.length; i++) {
      const entry = group.entries[i];
      const tick = record.ticks[i];
      if (!tick) continue;
      const key = entry.entryKey || entry.id || "";
      tick.dataset.entryKey = key;
      if (entry.turnId) tick.dataset.turnId = entry.turnId;
      else delete tick.dataset.turnId;
      if (entry.itemId) tick.dataset.itemId = entry.itemId;
      else delete tick.dataset.itemId;
      if (entry.turnSeq !== null && entry.turnSeq !== undefined) tick.dataset.turnSeq = String(entry.turnSeq);
      else delete tick.dataset.turnSeq;
      tick.dataset.entryIndex = String(entry.index);
      tick.dataset.loaded = entry.loaded ? "true" : "false";
      const labelPrefix = `第 ${entry.ordinal} 条用户消息：`;
      tick.setAttribute?.("aria-label", `${labelPrefix}${entry.userPreview}`);
      const bookmarked = isEntryBookmarked(entry);
      tick.classList?.toggle?.("is-bookmarked", bookmarked);
      if (bookmarked) tick.dataset.bookmarked = "true";
      else delete tick.dataset.bookmarked;
    }
  }

  function renderRailGroups() {
    if (!railEl) return;
    const nextGroups = groupNavigationEntries(entries, {
      groupSize: USER_MSG_NAV_GROUP_SIZE,
      prevGroups: groups
    });
    groups = nextGroups;

    const nextKeys = new Set(nextGroups.map(g => g.key));
    for (const [key] of renderedGroups) {
      if (!nextKeys.has(key)) renderedGroups.delete(key);
    }

    const fragmentNodes = [];
    const nextTicks = new Array(entries.length);

    for (const group of nextGroups) {
      const existing = renderedGroups.get(group.key);
      if (existing && (existing.group === group || existing.ticks.length === group.entries.length)) {
        syncExistingGroupTicks(existing, group);
        for (let i = 0; i < existing.ticks.length; i++) {
          nextTicks[group.startIndex + i] = existing.ticks[i];
        }
        fragmentNodes.push(existing.node);
        continue;
      }

      const groupEl = element("div", "user-msg-nav-group");
      groupEl.dataset.groupKey = group.key;
      groupEl.dataset.groupIndex = String(group.groupIndex);
      groupEl.dataset.range = group.label;
      const heightPx = group.count * USER_MSG_NAV_TICK_STEP_PX;
      if (groupEl.style) {
        groupEl.style.height = `${heightPx}px`;
        groupEl.style.setProperty?.("contain-intrinsic-height", `${heightPx}px`);
      }

      const ticks = [];
      for (let i = 0; i < group.entries.length; i++) {
        const entry = group.entries[i];
        const tick = createTickButton(entry);
        ticks.push(tick);
        nextTicks[group.startIndex + i] = tick;
      }
      groupEl.append(...ticks);
      renderedGroups.set(group.key, { group, node: groupEl, ticks });
      fragmentNodes.push(groupEl);
    }

    tickNodesByIndex = nextTicks;
    railEl.replaceChildren(...fragmentNodes);
  }

  function setVisibleState(nextVisible) {
    visible = Boolean(nextVisible);
    if (!rootEl) return;
    rootEl.hidden = !visible;
    if (visible) {
      rootEl.removeAttribute("aria-hidden");
    } else {
      rootEl.setAttribute("aria-hidden", "true");
      hidePreview({ resetProximity: true });
      resetScrubState();
      clearFlashHighlight();
    }
  }

  function syncTurnIndexNoticeDom() {
    if (!syncNoticeEl || !syncNoticeTextEl) return;
    syncNoticeTextEl.textContent = turnIndexSyncError;
    syncNoticeEl.hidden = !turnIndexSyncError;
    if (syncRetryBtn) syncRetryBtn.disabled = Boolean(turnIndexController);
  }

  function retryTurnIndexSync() {
    if (disposed || !activeThreadId) return;
    maybeFetchRemoteTurnIndex(activeOwnerScope, activeThreadId, { force: true });
    syncTurnIndexNoticeDom();
  }

  function handlePreviewRetryClick(event) {
    event?.stopPropagation?.();
    if (disposed || !previewEntryKey) return;
    const target = entries.find(item => (item.entryKey || item.id) === previewEntryKey);
    if (target) void navigateToEntry(target, { reason: "retry" });
  }

  function maybeFetchRemoteTurnIndex(scope, threadId, { force = false } = {}) {
    const id = normalizeThreadId(threadId);
    if (!id || typeof readTurnIndexFn !== "function") return;
    if (!force && indexCache.get(scope, id) !== null) return;
    const requestKey = buildScopeThreadKey(scope, id);
    if (turnIndexController && turnIndexInFlightKey === requestKey) return;

    abortTurnIndexRequest();
    const requestEpoch = sessionEpoch;
    const controller = new AbortController();
    turnIndexController = controller;
    turnIndexInFlightKey = requestKey;
    syncTurnIndexNoticeDom();

    Promise.resolve(readTurnIndexFn(id, { signal: controller.signal }))
      .then(result => {
        if (disposed || controller.signal.aborted || requestEpoch !== sessionEpoch || turnIndexController !== controller) return;
        turnIndexController = null;
        turnIndexInFlightKey = "";
        turnIndexSyncError = "";
        const remoteEntries = Array.isArray(result) ? result : (Array.isArray(result?.entries) ? result.entries : []);
        indexCache.set(scope, id, remoteEntries);
        syncTurnIndexNoticeDom();
        rebuildAndRenderNow({ triggerIndexFetch: false });
      })
      .catch(error => {
        if (turnIndexController === controller) {
          turnIndexController = null;
          turnIndexInFlightKey = "";
        }
        if (disposed || controller.signal.aborted || requestEpoch !== sessionEpoch) return;
        if (isSessionStoreSyncingError(error)) {
          turnIndexSyncError = sessionStoreSyncingMessage(error);
          notifyFn(turnIndexSyncError, true);
          syncTurnIndexNoticeDom();
          rebuildAndRenderNow({ triggerIndexFetch: false });
          return;
        }
        syncTurnIndexNoticeDom();
        // 普通远端轻目录失败时静默降级为纯本地已加载轮次，不阻断阅读与首屏。
      });
  }

  function syncSessionIdentityIfChanged() {
    const nextThreadId = normalizeThreadId(getThreadId());
    const nextScope = normalizeScopeKey(getOwnerScope());
    if (nextThreadId !== activeThreadId || nextScope !== activeOwnerScope) {
      sessionEpoch++;
      abortTurnIndexRequest(); abortJumpRequest(); clearHoverOpenTimer(); clearPreviewCloseTimer(); clearFlashHighlight(); resetScrubState();
      hidePreview({ resetProximity: true });
      entryErrors.clear(); turnIndexSyncError = ""; syncTurnIndexNoticeDom(); renderedGroups.clear();
      groups = []; entries = []; tickNodesByIndex = [];
      currentEntryKey = ""; currentEntryIndex = -1;
      activeThreadId = nextThreadId; activeOwnerScope = nextScope;
      return true;
    }
    return false;
  }

  function rebuildAndRenderNow({ triggerIndexFetch = true, forceIndex = false, promotePreviewKey = null } = {}) {
    if (disposed || !mounted || !rootEl) return;
    syncSessionIdentityIfChanged();

    const desktopMain = Boolean(isDesktopMain());
    const gutterPx = desktopMain && activeThreadId ? measureLeftGutterPx() : 0;
    const environmentEligible = desktopMain && Boolean(activeThreadId) && gutterPx >= USER_MSG_NAV_MIN_GUTTER_PX;

    if (!environmentEligible) {
      // 隐藏或离开桌面主会话时立即中止在途索引与定位请求，防止旧状态泄漏。
      abortTurnIndexRequest(); abortJumpRequest(); turnIndexSyncError = ""; syncTurnIndexNoticeDom();
      entries = []; groups = []; renderedGroups.clear(); tickNodesByIndex = [];
      railEl?.replaceChildren?.();
      setVisibleState(false);
      return;
    }

    const cachedRemote = indexCache.get(activeOwnerScope, activeThreadId);
    if (triggerIndexFetch && (forceIndex || cachedRemote === null)) {
      maybeFetchRemoteTurnIndex(activeOwnerScope, activeThreadId, { force: forceIndex });
    }

    const prevPreviewEntry = (previewOpen && previewEntryKey)
      ? entries.find(item => (item.entryKey || item.id) === previewEntryKey) || null
      : null;

    const merged = buildMergedNavigationEntries({ turns: getTurns(), turnIndexEntries: cachedRemote || [] });
    entries = merged;
    syncTurnIndexNoticeDom();

    if (entries.length < USER_MSG_NAV_MIN_COUNT) {
      groups = []; renderedGroups.clear(); tickNodesByIndex = [];
      railEl?.replaceChildren?.();
      setVisibleState(Boolean(turnIndexSyncError));
      return;
    }

    syncVerticalCenterToMessages();
    renderRailGroups();
    setVisibleState(true);

    // 保留或重新同步当前阅读标记
    if (currentEntryKey) {
      const idx = entries.findIndex(item => (item.entryKey || item.id) === currentEntryKey);
      if (idx >= 0) applyCurrentReadingMarker(idx, { scrollRail: false });
      else syncCurrentReadingNow();
    } else {
      syncCurrentReadingNow();
    }

    // 预览卡已打开时保持同步：
    // 若存在补载晋升（promotePreviewKey 或 turnSeq-only 项获得真实 turnId），原地迁移 previewEntryKey 并保持
    // previewOpen、hoveredIndex 与波浪 data-proximity 态，绝不先 hidePreview 再重开。
    let promotedPreviewIdx = -1;
    if (previewOpen && previewEntryKey) {
      let idx = entries.findIndex(item => (item.entryKey || item.id) === previewEntryKey);
      if (idx < 0 && promotePreviewKey && promotePreviewKey.fromKey === previewEntryKey) {
        const toKey = normalizeTextString(promotePreviewKey.toKey);
        const toTurnId = normalizeTextString(promotePreviewKey.toTurnId);
        const toItemId = normalizeTextString(promotePreviewKey.toItemId);
        const toTurnSeq = Number.isInteger(promotePreviewKey.toTurnSeq) && promotePreviewKey.toTurnSeq >= 0
          ? promotePreviewKey.toTurnSeq
          : null;
        if (toKey) idx = entries.findIndex(item => (item.entryKey || item.id) === toKey);
        if (idx < 0 && toTurnId && toItemId) {
          idx = entries.findIndex(item => item.turnId === toTurnId && item.itemId === toItemId);
        }
        if (idx < 0 && toTurnId) {
          idx = entries.findIndex(item => item.turnId === toTurnId);
        }
        if (idx < 0 && toTurnSeq !== null) {
          idx = entries.findIndex(item => item.turnSeq === toTurnSeq);
        }
      }
      if (idx < 0 && prevPreviewEntry && !prevPreviewEntry.turnId && prevPreviewEntry.turnSeq !== null) {
        idx = entries.findIndex(item =>
          item.turnSeq === prevPreviewEntry.turnSeq
          && (!prevPreviewEntry.itemId || item.itemId === prevPreviewEntry.itemId)
        );
      }
      if (idx >= 0) {
        const matchedEntry = entries[idx];
        const nextKey = matchedEntry.entryKey || matchedEntry.id || "";
        if (nextKey && nextKey !== previewEntryKey) {
          previewEntryKey = nextKey;
          if (previewEl?.dataset) previewEl.dataset.entryKey = nextKey;
          promotedPreviewIdx = idx;
        }
        previewIndex = idx;
        renderPreviewContent(matchedEntry);
        positionPreviewForIndex(idx);
        if (promotedPreviewIdx >= 0) {
          applyProximityToTicks(idx);
        } else if (hoveredIndex >= 0 && hoveredIndex < entries.length) {
          applyProximityToTicks(hoveredIndex);
        }
      } else {
        hidePreview({ resetProximity: true });
      }
    } else if (hoveredIndex >= 0 && hoveredIndex < entries.length) {
      applyProximityToTicks(hoveredIndex);
    }
  }

  function scheduleIdleRefresh({ forceIndex = false } = {}) {
    if (disposed || !mounted) return;
    if (idleHandle != null) {
      if (!forceIndex) return;
      clearIdleSchedule();
    }
    idleHandle = scheduleIdleFn(() => {
      idleHandle = null;
      if (disposed || !mounted) return;
      rebuildAndRenderNow({ triggerIndexFetch: true, forceIndex });
    }, { timeout: IDLE_SCHEDULE_TIMEOUT_MS });
  }

  function resolveTickIndexFromNode(node) {
    const tick = node?.closest?.(".user-msg-nav-tick") || (node?.classList?.contains?.("user-msg-nav-tick") ? node : null);
    if (!tick) return -1;
    const raw = Number(tick.dataset?.entryIndex ?? tick.getAttribute?.("data-entry-index"));
    return Number.isInteger(raw) && raw >= 0 && raw < entries.length ? raw : -1;
  }

  function resolveTickIndexFromPointer(event) {
    const doc = hostEl?.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (doc && typeof doc.elementFromPoint === "function" && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      const hit = doc.elementFromPoint(event.clientX, event.clientY);
      const byPoint = resolveTickIndexFromNode(hit);
      if (byPoint >= 0) return byPoint;
    }
    if (railEl && typeof railEl.getBoundingClientRect === "function" && Number.isFinite(event.clientY)) {
      const rect = railEl.getBoundingClientRect();
      if (rect && Number.isFinite(rect.top) && (rect.height > 0 || rect.top !== 0)) {
        const relY = event.clientY - rect.top + (Number(railEl.scrollTop) || 0) - 6;
        const idx = Math.floor(relY / USER_MSG_NAV_TICK_STEP_PX);
        if (entries.length > 0) return Math.max(0, Math.min(entries.length - 1, idx));
      }
    }
    return resolveTickIndexFromNode(event.target);
  }

  function handleRailPointerOver(event) {
    if (disposed || !visible || scrubPointerId != null) return;
    pointerInsideRail = true;
    const idx = resolveTickIndexFromNode(event.target);
    if (idx < 0) return;
    scheduleHoverPreview(idx);
  }

  function handleRailPointerLeave() {
    pointerInsideRail = false;
    if (scrubPointerId != null) return;
    schedulePreviewCloseIfOutside();
  }

  function handlePreviewPointerEnter() {
    pointerInsidePreview = true;
    clearPreviewCloseTimer();
  }

  function handlePreviewPointerLeave() {
    pointerInsidePreview = false;
    schedulePreviewCloseIfOutside();
  }

  function handleRailPointerDown(event) {
    if (disposed || !visible) return;
    if (typeof event.button === "number" && event.button !== 0) return;
    const idx = resolveTickIndexFromNode(event.target);
    if (idx < 0) return;
    scrubPointerId = event.pointerId ?? 1;
    scrubStartY = Number(event.clientY) || 0;
    scrubMoved = false;
    scrubLastKey = entries[idx]?.entryKey || entries[idx]?.id || "";
    railEl?.setPointerCapture?.(scrubPointerId);
  }

  function handleRailPointerMove(event) {
    if (disposed || !visible || scrubPointerId == null) return;
    if (event.pointerId != null && event.pointerId !== scrubPointerId) return;
    const idx = resolveTickIndexFromPointer(event);
    if (idx < 0) return;
    const entry = entries[idx];
    const key = entry?.entryKey || entry?.id || "";
    const deltaY = Math.abs((Number(event.clientY) || 0) - scrubStartY);
    if (!scrubMoved && (deltaY >= SCRUB_DRAG_THRESHOLD_PX || key !== scrubLastKey)) {
      scrubMoved = true;
      clearHoverOpenTimer();
      if (railEl?.dataset) railEl.dataset.scrubbing = "true";
    }
    if (!scrubMoved) return;
    applyProximityToTicks(idx);
    showPreviewForIndex(idx);
    if (key === scrubLastKey) return;
    scrubLastKey = key;

    // 按住拖扫对本地已加载项即时定位（含虚拟卸载轮次经宿主估算偏移同步滚至目标区）；扫过未加载远端项时停止即时定位，严禁触发远程补载。
    if (!entry.loaded) return;
    const node = resolveTargetMessageNode(entry);
    if (node) {
      onBeforeScrollNavigate?.();
      scrollMessagesToNode(node, { forceInstant: true, flash: false, reason: "scrub", entry });
      applyCurrentReadingMarker(idx, { scrollRail: false });
      return;
    }
    if (scrollToVirtualTurn && entry.turnId) {
      onBeforeScrollNavigate?.();
      const positioned = scrollToVirtualTurn({
        turnId: entry.turnId,
        turnSeq: entry.turnSeq,
        itemId: entry.itemId,
        entryKey: entry.entryKey,
        entry
      });
      if (positioned !== false) {
        applyCurrentReadingMarker(idx, { scrollRail: false });
      }
    }
  }

  function handleRailPointerEnd(event) {
    if (scrubPointerId == null) return;
    if (event && event.pointerId != null && event.pointerId !== scrubPointerId) return;
    const wasScrubbed = scrubMoved;
    resetScrubState();
    if (wasScrubbed) {
      armSuppressNextClick();
    }
  }

  function handleRailClick(event) {
    if (disposed || !visible) return;
    if (suppressNextClick) {
      suppressNextClick = false;
      event.preventDefault?.();
      event.stopPropagation?.();
      return;
    }
    const idx = resolveTickIndexFromNode(event.target);
    if (idx < 0) return;
    const entry = entries[idx];
    if (!entry) return;
    void navigateToEntry(entry);
  }

  function handleRootPointerDown() {
    lastInputWasPointer = true;
    keyboardFocusActive = false;
  }

  function handleRailFocusIn(event) {
    if (disposed || !visible) return;
    const idx = resolveTickIndexFromNode(event.target);
    if (idx < 0) return;
    if (lastInputWasPointer) return;
    if (suppressFocusOpen) {
      applyProximityToTicks(idx);
      return;
    }
    keyboardFocusActive = true;
    applyProximityToTicks(idx);
    showPreviewForIndex(idx);
    ensureTickVisibleInRail(idx);
  }

  function handleRootFocusOut(event) {
    if (disposed || !visible) return;
    const nextFocus = event?.relatedTarget || null;
    if (nextFocus && rootEl?.contains?.(nextFocus)) return;
    keyboardFocusActive = false;
    if (!pointerInsideRail && !pointerInsidePreview) {
      hidePreview({ resetProximity: true });
    }
  }

  function handleRootKeyDown(event) {
    if (disposed || !visible) return;
    lastInputWasPointer = false;
    keyboardFocusActive = true;
    const key = event.key;
    if (key === "Escape") {
      if (previewOpen) {
        event.preventDefault?.();
        event.stopPropagation?.();
        const returnIdx = previewIndex >= 0 ? previewIndex : hoveredIndex;
        hidePreview({ resetProximity: false });
        if (returnIdx >= 0 && tickNodesByIndex[returnIdx]) {
          // Esc 显式关闭预览并回焦原刻度时，抑制本次程序化 focusin 立即把预览重新弹开。
          suppressFocusOpen = true;
          try {
            tickNodesByIndex[returnIdx].focus?.();
          } finally {
            suppressFocusOpen = false;
          }
        }
      }
      return;
    }
    const tickIdx = resolveTickIndexFromNode(event.target);
    if (tickIdx >= 0) {
      if (key === "ArrowRight") {
        if (!previewOpen) showPreviewForIndex(tickIdx);
        if (previewBookmarkBtn && !previewBookmarkBtn.disabled) {
          event.preventDefault?.();
          previewBookmarkBtn.focus?.();
        }
        return;
      }
      if (key === "ArrowDown" && !event.altKey) {
        const nextIdx = Math.min(entries.length - 1, tickIdx + 1);
        if (nextIdx !== tickIdx && tickNodesByIndex[nextIdx]) {
          event.preventDefault?.();
          tickNodesByIndex[nextIdx].focus?.();
        }
        return;
      }
      if (key === "ArrowUp" && !event.altKey) {
        const prevIdx = Math.max(0, tickIdx - 1);
        if (prevIdx !== tickIdx && tickNodesByIndex[prevIdx]) {
          event.preventDefault?.();
          tickNodesByIndex[prevIdx].focus?.();
        }
        return;
      }
    } else if (key === "ArrowLeft" && event.target === previewBookmarkBtn) {
      const returnIdx = previewIndex >= 0 ? previewIndex : hoveredIndex;
      if (returnIdx >= 0 && tickNodesByIndex[returnIdx]) {
        event.preventDefault?.();
        tickNodesByIndex[returnIdx].focus?.();
      }
    }
  }

  function handleBookmarkClick(event) {
    event.preventDefault?.();
    event.stopPropagation?.();
    if (disposed || !visible || !previewOpen || previewIndex < 0) return;
    const entry = entries[previewIndex];
    if (!entry || !entry.bookmarkable || !activeThreadId) return;
    const bookmarked = bookmarkStore.toggle(activeOwnerScope, activeThreadId, entry.entryKey);
    updateTickBookmarkVisual(entry.entryKey, bookmarked);
    renderPreviewContent(entry);
  }

  function isEditableKeyboardTarget(target) {
    let cur = target && typeof target === "object" ? target : null;
    let guard = 0;
    while (cur && typeof cur === "object" && guard < 2048) {
      const tag = typeof cur.tagName === "string" ? cur.tagName.toUpperCase() : "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (cur.isContentEditable === true) return true;
      if (cur.classList?.contains?.("ProseMirror")) return true;
      if (typeof cur.getAttribute === "function") {
        const ce = cur.getAttribute("contenteditable");
        if (ce != null) {
          const normalized = String(ce).trim().toLowerCase();
          if (normalized === "" || normalized === "true" || normalized === "plaintext-only") return true;
          if (normalized === "false") return false;
        }
      }
      cur = cur.parentElement || cur.parentNode || null;
      if (cur && cur.nodeType !== 1) break;
      guard++;
    }
    return false;
  }

  function isHiddenOrInertContainer(node) {
    let cur = node && typeof node === "object" ? node : null;
    let guard = 0;
    while (cur && cur.nodeType === 1 && guard < 2048) {
      if (cur.hidden || cur.inert) return true;
      if (typeof cur.getAttribute === "function") {
        if (cur.getAttribute("hidden") !== null || cur.getAttribute("inert") !== null) return true;
        if (cur.getAttribute("aria-hidden") === "true") return true;
      }
      const display = cur.style?.display;
      const visibility = cur.style?.visibility;
      if (display === "none" || visibility === "hidden") return true;
      cur = cur.parentElement || cur.parentNode || null;
      guard++;
    }
    return false;
  }

  function isInsideWorkspaceReader(node) {
    let cur = node && typeof node === "object" ? node : null;
    let guard = 0;
    while (cur && typeof cur === "object" && guard < 2048) {
      if (cur.classList?.contains?.("workspace-reader")) return true;
      cur = cur.parentElement || cur.parentNode || null;
      if (cur && cur.nodeType !== 1) break;
      guard++;
    }
    return false;
  }

  function handleDocumentKeyDown(event) {
    lastInputWasPointer = false;
    // ARCH-004 Phase 4（P1-3）：仅当导航栏自身可见且满足最低条数门槛、宿主可交互、无已打开模态框、
    // 且焦点不在可编辑控件或右侧标签面板（.workspace-reader）内时，才消费 Alt+ArrowUp/Down。
    if (disposed || !visible || !rootEl || rootEl.hidden || entries.length < USER_MSG_NAV_MIN_COUNT) return;
    // 严格遵守事件避让原则：已被日期选择器等其他处理器消费的 Alt+ArrowDown/Up 不再介入。
    if (event.defaultPrevented) return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    if (!hostEl || isHiddenOrInertContainer(hostEl) || isHiddenOrInertContainer(rootEl)) return;
    const doc = hostEl.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (doc?.querySelector?.("dialog[open]") || (typeof document !== "undefined" && document !== doc && document?.querySelector?.("dialog[open]"))) {
      return;
    }
    const target = (event.target && event.target !== doc)
      ? event.target
      : (doc?.activeElement || event.target || null);
    const activeEl = doc?.activeElement || null;
    if (isEditableKeyboardTarget(target) || (activeEl && activeEl !== target && isEditableKeyboardTarget(activeEl))) return;
    if (isInsideWorkspaceReader(target) || (activeEl && activeEl !== target && isInsideWorkspaceReader(activeEl))) return;

    if (currentEntryIndex < 0) syncCurrentReadingNow();
    const baseIdx = currentEntryIndex >= 0 ? currentEntryIndex : (entries.length - 1);
    const targetIdx = event.key === "ArrowUp"
      ? Math.max(0, baseIdx - 1)
      : Math.min(entries.length - 1, baseIdx + 1);
    const targetEntry = entries[targetIdx];
    if (!targetEntry) return;
    event.preventDefault?.();
    void navigateToEntry(targetEntry, { reason: "keyboard" });
  }

  function handleViewportResize() {
    if (disposed || !mounted) return;
    scheduleIdleRefresh({ forceIndex: false });
  }

  function buildDom() {
    rootEl = element("aside", "user-msg-nav");
    rootEl.hidden = true;
    rootEl.setAttribute("aria-hidden", "true");
    rootEl.setAttribute("aria-label", "用户消息导航");

    railEl = element("nav", "user-msg-nav-rail");
    railEl.setAttribute("aria-label", "用户消息刻度列表");

    previewEl = element("div", "user-msg-nav-preview");
    previewEl.hidden = true;
    previewEl.setAttribute("role", "region");
    previewEl.setAttribute("aria-label", "用户消息预览");
    previewEl.setAttribute("aria-hidden", "true");

    const header = element("div", "user-msg-nav-preview-header");
    previewPromptEl = element("div", "user-msg-nav-preview-prompt");
    previewBookmarkBtn = element("button", "user-msg-nav-bookmark-btn");
    previewBookmarkBtn.type = "button";
    previewBookmarkBtn.setAttribute("aria-pressed", "false");
    previewBookmarkBtn.setAttribute("aria-label", "加入书签");
    previewBookmarkBtn.append(icon("pin"));
    header.append(previewPromptEl, previewBookmarkBtn);

    previewReplyEl = element("div", "user-msg-nav-preview-reply");
    previewRetryBtn = element("button", "user-msg-nav-retry-btn", "重试");
    previewRetryBtn.type = "button"; previewRetryBtn.hidden = true; previewRetryBtn.setAttribute("aria-label", "重试加载目标消息");
    previewArtifactsEl = element("div", "user-msg-nav-preview-artifacts");
    previewArtifactsEl.hidden = true;
    syncNoticeEl = element("div", "user-msg-nav-sync-notice");
    syncNoticeEl.setAttribute("role", "status"); syncNoticeEl.hidden = true;
    syncNoticeTextEl = element("span", "user-msg-nav-sync-text");
    syncRetryBtn = element("button", "user-msg-nav-retry-btn", "重试");
    syncRetryBtn.type = "button"; syncRetryBtn.setAttribute("aria-label", "重试加载消息目录");
    syncNoticeEl.append(syncNoticeTextEl, syncRetryBtn);
    previewEl.append(header, previewReplyEl, previewRetryBtn, previewArtifactsEl);
    rootEl.append(railEl, syncNoticeEl, previewEl);
  }

  function mount() {
    if (disposed || mounted || !hostEl) return;
    mounted = true;
    buildDom();
    hostEl.classList?.add?.("user-msg-nav-host");
    hostEl.append(rootEl);

    railEl.addEventListener("pointerover", handleRailPointerOver);
    railEl.addEventListener("pointerleave", handleRailPointerLeave);
    railEl.addEventListener("pointerdown", handleRailPointerDown);
    railEl.addEventListener("pointermove", handleRailPointerMove);
    railEl.addEventListener("pointerup", handleRailPointerEnd);
    railEl.addEventListener("pointercancel", handleRailPointerEnd);
    railEl.addEventListener("lostpointercapture", handleRailPointerEnd);
    railEl.addEventListener("click", handleRailClick);
    railEl.addEventListener("focusin", handleRailFocusIn);

    previewEl.addEventListener("pointerenter", handlePreviewPointerEnter);
    previewEl.addEventListener("pointerleave", handlePreviewPointerLeave);
    previewBookmarkBtn.addEventListener("click", handleBookmarkClick);
    previewRetryBtn.addEventListener("click", handlePreviewRetryClick);
    syncRetryBtn.addEventListener("click", retryTurnIndexSync);

    rootEl.addEventListener("pointerdown", handleRootPointerDown);
    rootEl.addEventListener("focusout", handleRootFocusOut);
    rootEl.addEventListener("keydown", handleRootKeyDown);

    messagesEl?.addEventListener?.("scroll", scheduleScrollSync, { passive: true });
    const doc = hostEl.ownerDocument || (typeof document !== "undefined" ? document : null);
    doc?.addEventListener?.("keydown", handleDocumentKeyDown);
    if (typeof window !== "undefined") {
      window.addEventListener?.("resize", handleViewportResize);
    }
    if (typeof globalThis.ResizeObserver === "function" && messagesEl) {
      try {
        resizeObserver = new globalThis.ResizeObserver(handleViewportResize);
        resizeObserver.observe(messagesEl);
      } catch {
        resizeObserver = null;
      }
    }

    // 初始化走空闲异步调度，绝不阻塞会话首屏渲染。
    scheduleIdleRefresh({ forceIndex: false });
  }

  function refresh(opts = {}) {
    if (disposed || !mounted) return;
    const immediate = opts && typeof opts === "object" && opts.immediate === true;
    const forceIndex = opts && typeof opts === "object" && opts.forceIndex === true;
    if (immediate) {
      clearIdleSchedule();
      rebuildAndRenderNow({ triggerIndexFetch: true, forceIndex });
      return;
    }
    scheduleIdleRefresh({ forceIndex });
  }

  function syncCurrentReading() {
    if (disposed || !mounted) return;
    syncCurrentReadingNow();
  }

  function onSessionChanged() {
    if (disposed) return;
    sessionEpoch++;
    abortTurnIndexRequest();
    abortJumpRequest();
    clearIdleSchedule();
    clearHoverOpenTimer();
    clearPreviewCloseTimer();
    clearFlashHighlight();
    resetScrubState();
    hidePreview({ resetProximity: true });
    entryErrors.clear(); turnIndexSyncError = ""; syncTurnIndexNoticeDom(); renderedGroups.clear();
    groups = [];
    entries = [];
    tickNodesByIndex = [];
    currentEntryKey = "";
    currentEntryIndex = -1;
    activeThreadId = normalizeThreadId(getThreadId());
    activeOwnerScope = normalizeScopeKey(getOwnerScope());
    railEl?.replaceChildren?.();
    setVisibleState(false);
    if (mounted) {
      scheduleIdleRefresh({ forceIndex: false });
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    sessionEpoch++;
    abortTurnIndexRequest();
    abortJumpRequest();
    clearIdleSchedule();
    clearHoverOpenTimer();
    clearPreviewCloseTimer();
    clearFlashHighlight();
    resetScrubState();
    if (suppressClickResetTimer != null) {
      clearTimeout(suppressClickResetTimer);
      suppressClickResetTimer = null;
    }
    if (scrollSyncFrame != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollSyncFrame);
      scrollSyncFrame = null;
    }

    railEl?.removeEventListener?.("pointerover", handleRailPointerOver);
    railEl?.removeEventListener?.("pointerleave", handleRailPointerLeave);
    railEl?.removeEventListener?.("pointerdown", handleRailPointerDown);
    railEl?.removeEventListener?.("pointermove", handleRailPointerMove);
    railEl?.removeEventListener?.("pointerup", handleRailPointerEnd);
    railEl?.removeEventListener?.("pointercancel", handleRailPointerEnd);
    railEl?.removeEventListener?.("lostpointercapture", handleRailPointerEnd);
    railEl?.removeEventListener?.("click", handleRailClick);
    railEl?.removeEventListener?.("focusin", handleRailFocusIn);

    previewEl?.removeEventListener?.("pointerenter", handlePreviewPointerEnter);
    previewEl?.removeEventListener?.("pointerleave", handlePreviewPointerLeave);
    previewBookmarkBtn?.removeEventListener?.("click", handleBookmarkClick);
    previewRetryBtn?.removeEventListener?.("click", handlePreviewRetryClick);
    syncRetryBtn?.removeEventListener?.("click", retryTurnIndexSync);

    rootEl?.removeEventListener?.("pointerdown", handleRootPointerDown);
    rootEl?.removeEventListener?.("focusout", handleRootFocusOut);
    rootEl?.removeEventListener?.("keydown", handleRootKeyDown);

    messagesEl?.removeEventListener?.("scroll", scheduleScrollSync);
    const doc = hostEl?.ownerDocument || (typeof document !== "undefined" ? document : null);
    doc?.removeEventListener?.("keydown", handleDocumentKeyDown);
    if (typeof window !== "undefined") window.removeEventListener?.("resize", handleViewportResize);
    try { resizeObserver?.disconnect?.(); } catch {}
    resizeObserver = null;

    rootEl?.remove?.();
    hostEl?.classList?.remove?.("user-msg-nav-host");
    renderedGroups.clear(); entryErrors.clear(); turnIndexSyncError = "";
    entries = []; groups = []; tickNodesByIndex = [];
    rootEl = railEl = previewEl = previewPromptEl = previewBookmarkBtn = previewReplyEl = previewRetryBtn = previewArtifactsEl = syncNoticeEl = syncNoticeTextEl = syncRetryBtn = null;
    mounted = false; visible = false;
  }

  function getState() {
    return {
      mounted, disposed, visible, threadId: activeThreadId, ownerScope: activeOwnerScope,
      entryCount: entries.length, groupCount: groups.length, entries: entries.slice(), groups: groups.slice(),
      currentEntryKey, currentEntryIndex, hoveredIndex, previewOpen, previewEntryKey, previewIndex, loadingEntryKey,
      scrubbing: scrubPointerId != null && scrubMoved,
      bookmarks: activeThreadId ? bookmarkStore.list(activeOwnerScope, activeThreadId) : [],
      cacheSize: indexCache.size(), turnIndexSyncError,
      rootEl, railEl, previewEl, previewBookmarkBtn, previewRetryBtn, syncNoticeEl, syncRetryBtn
    };
  }

  return { mount, refresh, syncCurrentReading, onSessionChanged, dispose, getState };
}
