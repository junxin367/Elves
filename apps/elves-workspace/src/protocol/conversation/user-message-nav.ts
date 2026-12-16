import { groupNavigationEntries, textFromParts } from "./windowed-transcript";
const tooltipModule: any = null;

// OPT-012 桌面主会话左侧用户消息导航栏：
// 1. 仅桌面主会话、已确认用户消息 >= 4 条且正文相对滚动容器左侧留白 >= 48px 时显示，不足门槛彻底隐藏不占位；
// 2. 双源合并本地已加载轮次与 /api/read/turnIndex（按 scope + threadId 缓存、30s TTL、32 会话 LRU 上限），支持万级消息 64 项密度分组独立滚动；
// 3. 严格遵循 Elves DESIGN.md 第 57 条：初次鼠标悬停延迟复用 HOVER_POPUP_DELAY_MS（300ms），已开预览连续切项即时切换，键盘聚焦即显；
// 4. 支持书签持久化与跨会话/跨授权隔离、点击短距平滑/长距即时定位 + 1400ms 高亮、按住拖扫（严禁触发远程补载）及键盘导航；
// 5. 零副作用红线：浏览、书签与定位均绝不触发已读上报或强行拉回底部。

const DEFAULT_HOVER_POPUP_DELAY_MS: any = Number.isFinite(Number(tooltipModule?.HOVER_POPUP_DELAY_MS)) ? Number(tooltipModule.HOVER_POPUP_DELAY_MS) : 300;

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

const UNCONFIRMED_STATUS_SET = new Set<any>([
  "queued",
  "sending",
  "pending",
  "draft",
  "failed",
  "rejected",
  "cancelled",
  "canceled",
  "notdelivered",
  "not_delivered",
]);

const UNCONFIRMED_DELIVERY_SET = new Set<any>(["queued", "sending", "pending", "notdelivered", "not_delivered", "failed", "unknown"]);

function normalizeTextString(value?: any): any {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeTurnSeq(value?: any): any {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeScopeKey(scope?: any): any {
  const s: any = typeof scope === "string" ? scope.trim() : String(scope ?? "").trim();
  return s || "default";
}

function normalizeThreadId(threadId?: any): any {
  return typeof threadId === "string" ? threadId.trim() : "";
}

function buildScopeThreadKey(scope?: any, threadId?: any): any {
  return JSON.stringify([normalizeScopeKey(scope), normalizeThreadId(threadId)]);
}

function stripGoalSentinels(text?: any): any {
  if (!text) return "";
  return String(text)
    .replace(/<!--\s*GOAL_(?:COMPLETE|CANCELLED)\s*-->/gi, "")
    .replace(/\uE200[^\uE201]*\uE201/g, "");
}

function collapseSingleLine(text?: any, maxChars?: any): any {
  const cleaned: any = stripGoalSentinels(text).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function formatReplySnippet(text?: any, maxChars: any = USER_MSG_NAV_REPLY_MAX_CHARS): any {
  const raw: any = stripGoalSentinels(text)
    .replace(/```[^\n]*\n?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_?: any, alt?: any) => (alt ? `[图片:${alt}]` : "[图片]"))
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

function parseQuestionReplyText(raw?: any): any {
  const open = "<send_user_message_question_reply>";
  const close = "</send_user_message_question_reply>";
  const trimmed: any = String(raw || "").trim();
  if (!trimmed.startsWith(open) || !trimmed.endsWith(close)) return "";
  try {
    const parsed: any = JSON.parse(trimmed.slice(open.length, -close.length));
    const list: any = Array.isArray(parsed) ? parsed : [parsed];
    const parts: any = list
      .filter((entry: any) => entry && typeof entry === "object" && typeof entry.answer === "string")
      .map((entry: any) => {
        const q: any = normalizeTextString(entry.question);
        const a: any = normalizeTextString(entry.answer);
        return q && a ? `${q}：${a}` : a || q;
      })
      .filter(Boolean);
    return parts.join(" · ");
  } catch {
    return "";
  }
}

function extractRawItemText(item?: any): any {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  const fromContent: any = textFromParts(item.content);
  if (fromContent) return fromContent;
  const fromInput: any = textFromParts(item.input);
  if (fromInput) return fromInput;
  return "";
}

function extractUserDisplayText(item?: any): any {
  if (!item || typeof item !== "object") return "";
  if (Array.isArray(item.quotedReferences) && item.quotedReferences.length && typeof item.quotePromptText === "string") {
    const q: any = item.quotePromptText.trim();
    if (q) return q;
  }
  if (typeof item.displayText === "string" && item.displayText.trim()) {
    return item.displayText;
  }
  const raw: any = extractRawItemText(item);
  const questionReply: any = parseQuestionReplyText(raw);
  if (questionReply) return questionReply;
  if (raw.trim()) return raw;
  const content: any = Array.isArray(item.content) ? item.content : [];
  if (
    content.some((part: any) => part && (part.type === "image" || part.type === "localImage")) ||
    (Array.isArray(item.remoteImages) && item.remoteImages.length)
  ) {
    return "[图片附件]";
  }
  if (
    content.some((part: any) => part && (part.type === "video" || part.type === "localVideo")) ||
    (Array.isArray(item.remoteVideos) && item.remoteVideos.length)
  ) {
    return "[视频附件]";
  }
  if (content.some((part: any) => part && part.type === "mention") || (Array.isArray(item.fileAttachments) && item.fileAttachments.length)) {
    return "[文件附件]";
  }
  if (Array.isArray(item.quotedReferences) && item.quotedReferences.length) {
    return "[引用内容]";
  }
  return "";
}

function pathBasename(rawPath?: any): any {
  const normalized: any = String(rawPath || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  if (!normalized) return "";
  const idx: any = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function compactCommandLabel(item?: any): any {
  const raw: any =
    normalizeTextString(item?.command) ||
    (Array.isArray(item?.parsedCmd) ? item.parsedCmd.filter(Boolean).join(" ") : normalizeTextString(item?.parsedCmd)) ||
    normalizeTextString(item?.description) ||
    normalizeTextString(item?.title);
  if (!raw) return "执行命令";
  const single: any = raw.replace(/\s+/g, " ").trim();
  return single.length <= 28 ? single : `${single.slice(0, 27).trimEnd()}…`;
}

function compactWebLabel(item?: any): any {
  const raw: any =
    normalizeTextString(item?.query) || normalizeTextString(item?.url) || normalizeTextString(item?.title) || normalizeTextString(item?.description);
  if (!raw) return "网页搜索";
  const single: any = raw.replace(/\s+/g, " ").trim();
  return single.length <= 28 ? single : `${single.slice(0, 27).trimEnd()}…`;
}

/**
 * 判定单条条目是否为已确认进入正文的用户消息，严格排除排队、发送中及未确认乐观项。
 *
 * @param {unknown} item
 * @param {unknown} [turn]
 * @returns {boolean}
 */
export function isConfirmedUserMessageItem(item?: any, turn: any = null): any {
  if (!item || typeof item !== "object") return false;
  if (item.type !== "userMessage") return false;
  if (item.queued === true || item.sending === true || item.pending === true || item.optimistic === true) return false;
  if (item.confirmed === false || item.remoteCompactionInput === true) return false;
  if (item.pendingSteering === true) return false;
  if (item.remotePendingInput === true && item.remoteConfirmedInput !== true) return false;

  const itemStatus: any = normalizeTextString(item.status).toLowerCase();
  if (itemStatus && UNCONFIRMED_STATUS_SET.has(itemStatus)) return false;

  const deliveryState: any = normalizeTextString(item.deliveryState).toLowerCase();
  if (deliveryState && UNCONFIRMED_DELIVERY_SET.has(deliveryState)) return false;

  if (turn && typeof turn === "object") {
    if (
      turn.pendingUserMessageAdmission === true ||
      turn.queued === true ||
      turn.sending === true ||
      turn.pending === true ||
      turn.optimistic === true ||
      turn._localQueued === true ||
      turn._optimistic === true ||
      turn.confirmed === false
    ) {
      return false;
    }
    const turnStatus: any = normalizeTextString(turn.status).toLowerCase();
    if (turnStatus && ["queued", "sending", "pending", "draft"].includes(turnStatus)) return false;
  }

  return true;
}

function collectSegmentArtifacts(segmentItems?: any): any {
  /** @type {{ kind: "file" | "image" | "command" | "web", label: string, priority: number }[]} */
  const collected: any = [];
  const seen = new Set<any>();
  const pushArtifact = (kind?: any, label?: any, priority?: any) => {
    const clean: any = normalizeTextString(label);
    if (!clean) return;
    const dedupKey = `${kind}:${clean.toLowerCase()}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    collected.push({ kind, label: clean, priority });
  };

  for (const item of segmentItems) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "fileChange") {
      const changes: any = Array.isArray(item.changes) ? item.changes : [];
      if (changes.length) {
        for (const change of changes) {
          const filePath: any = change?.newPath || change?.path || change?.filePath || change?.oldPath || "";
          pushArtifact("file", pathBasename(filePath) || "修改文件", 1);
        }
      } else {
        const filePath: any = item.path || item.filePath || "";
        pushArtifact("file", pathBasename(filePath) || "修改文件", 1);
      }
      continue;
    }
    if (item.type === "imageGeneration" || item.type === "imageView") {
      const src: any = item.path || item.filePath || item.url || "";
      const base: any = /^(?:data|inline):/iu.test(src) ? "" : pathBasename(src);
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

  collected.sort((a?: any, b?: any) => a.priority - b.priority);
  const visible: any = collected.slice(0, 2).map(({ kind, label }: any) => ({ kind, label }));
  return {
    artifacts: visible,
    totalArtifacts: collected.length,
    overflowArtifacts: Math.max(0, collected.length - 2),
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
export function extractTurnPreview(turn?: any, options: any = {}): any {
  const opts: any = options && typeof options === "object" ? options : {};
  const maxUserChars: any = Number.isInteger(opts.maxUserChars) && opts.maxUserChars > 0 ? opts.maxUserChars : USER_MSG_NAV_PREVIEW_MAX_CHARS;
  const maxReplyChars: any = Number.isInteger(opts.maxReplyChars) && opts.maxReplyChars > 0 ? opts.maxReplyChars : USER_MSG_NAV_REPLY_MAX_CHARS;

  const items: any = Array.isArray(turn?.items) ? turn.items : [];
  let userItem: any = opts.userItem || null;
  let segmentItems: any = Array.isArray(opts.segmentItems) ? opts.segmentItems : null;

  if (!userItem || !segmentItems) {
    const userIndices: any = [];
    for (let i: any = 0; i < items.length; i++) {
      if (isConfirmedUserMessageItem(items[i], turn)) userIndices.push(i);
    }
    const chosenIdx: any = userItem ? items.indexOf(userItem) : (userIndices[0] ?? -1);
    if (!userItem && chosenIdx >= 0) userItem = items[chosenIdx];
    if (!segmentItems) {
      if (chosenIdx >= 0) {
        const nextUserIdx: any = userIndices.find((idx: any) => idx > chosenIdx);
        segmentItems = items.slice(chosenIdx + 1, nextUserIdx == null ? items.length : nextUserIdx);
      } else {
        segmentItems = items;
      }
    }
  }

  const userPreview: any = collapseSingleLine(extractUserDisplayText(userItem), maxUserChars) || "（空消息）";

  // 仅从本段（该用户消息之后、下一条用户消息之前）提取最后一段非空助手回复，优先正式回复其次 plan。
  let finalReply: any = "";
  let fallbackAgentReply: any = "";
  let fallbackPlanReply: any = "";
  for (const candidate of segmentItems) {
    if (!candidate || typeof candidate !== "object") continue;
    if (candidate.type === "agentMessage") {
      const text: any = formatReplySnippet(extractRawItemText(candidate), maxReplyChars);
      if (!text) continue;
      if (candidate.phase !== "commentary") finalReply = text;
      fallbackAgentReply = text;
    } else if (candidate.type === "plan") {
      const text: any = formatReplySnippet(extractRawItemText(candidate), maxReplyChars);
      if (text) fallbackPlanReply = text;
    }
  }

  const replyPreview: any = finalReply || fallbackAgentReply || fallbackPlanReply;
  const replyState: any = replyPreview ? "ready" : "empty";
  const { artifacts, totalArtifacts, overflowArtifacts } = collectSegmentArtifacts(segmentItems);

  return {
    userPreview,
    replyPreview,
    replyState,
    artifacts,
    totalArtifacts,
    overflowArtifacts,
  };
}

function extractEntriesFromLocalTurn(turn?: any): any {
  if (!turn || typeof turn !== "object") return [];
  const turnId: any = normalizeTextString(turn.id ?? turn.turnId) || null;
  const turnSeq: any = normalizeTurnSeq(turn.turnSeq);
  const items: any = Array.isArray(turn.items) ? turn.items : [];
  const confirmedIndices: any = [];
  for (let i: any = 0; i < items.length; i++) {
    if (isConfirmedUserMessageItem(items[i], turn)) confirmedIndices.push(i);
  }
  if (!confirmedIndices.length) return [];

  const multiUserInTurn = confirmedIndices.length > 1;
  const result: any = [];
  for (let order: any = 0; order < confirmedIndices.length; order++) {
    const startIdx: any = confirmedIndices[order];
    const endIdx: any = order + 1 < confirmedIndices.length ? confirmedIndices[order + 1] : items.length;
    const userItem: any = items[startIdx];
    const segmentItems: any = items.slice(startIdx + 1, endIdx);
    const itemId: any = normalizeTextString(userItem?.id ?? userItem?.messageId ?? userItem?.serverUserMessageId) || null;

    // 同一轮仅 1 条用户消息时以 turnId 作为主稳定键（与远端 TurnIndexEntry 键一致，保证远端收藏加载后无缝衔接）；
    // 同一轮多条已确认用户消息时使用 turnId:itemId（或顺序槽位）防键冲突。
    let entryKey: any = "";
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

    const preview: any = extractTurnPreview(turn, { userItem, segmentItems });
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
      multiUserInTurn,
    });
  }
  return result;
}

function normalizeTurnsIterable(turns?: any): any {
  if (!turns) return [];
  if (Array.isArray(turns)) return turns;
  if (turns instanceof Map) return [...turns.values()];
  if (typeof turns[Symbol.iterator] === "function") return [...turns];
  return [];
}

function isUsableRemoteIndexEntry(raw?: any): any {
  if (!raw || typeof raw !== "object") return false;
  const status: any = normalizeTextString(raw.status).toLowerCase();
  if (status && ["queued", "sending", "pending", "draft"].includes(status)) return false;
  const role: any = normalizeTextString(raw.role).toLowerCase();
  const preview: any = normalizeTextString(raw.userPreview);
  if (role && role !== "user" && !preview) return false;
  const turnId: any = normalizeTextString(raw.turnId ?? raw.id);
  const turnSeq: any = normalizeTurnSeq(raw.turnSeq);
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
export function buildMergedNavigationEntries({ turns = [], turnIndexEntries = [] }: any = {}): any {
  const localTurns: any = normalizeTurnsIterable(turns);
  const localGroups: any = [];
  const localByTurnId = new Map<any, any>();
  const localByTurnSeq = new Map<any, any>();

  for (const turn of localTurns) {
    const extracted: any = extractEntriesFromLocalTurn(turn);
    if (!extracted.length) continue;
    const turnId: any = extracted[0].turnId;
    const turnSeq: any = extracted[0].turnSeq;
    const record: any = { turnId, turnSeq, entries: extracted, consumed: false };
    localGroups.push(record);
    if (turnId && !localByTurnId.has(turnId)) localByTurnId.set(turnId, record);
    if (turnSeq !== null && !localByTurnSeq.has(turnSeq)) localByTurnSeq.set(turnSeq, record);
  }

  const remoteList: any = Array.isArray(turnIndexEntries) ? turnIndexEntries.filter(isUsableRemoteIndexEntry).slice() : [];
  // 远端轻目录按 turnSeq 升序整理（保留无 turnSeq 时的原始相对顺序）。
  remoteList.sort((a?: any, b?: any) => {
    const seqA: any = normalizeTurnSeq(a.turnSeq);
    const seqB: any = normalizeTurnSeq(b.turnSeq);
    if (seqA !== null && seqB !== null && seqA !== seqB) return seqA - seqB;
    return 0;
  });

  const merged: any = [];
  const seenKeys = new Set<any>();
  const pushEntry = (entry: any) => {
    if (entry.entryKey) {
      if (seenKeys.has(entry.entryKey)) return;
      seenKeys.add(entry.entryKey);
    }
    merged.push(entry);
  };

  for (const raw of remoteList) {
    const turnId: any = normalizeTextString(raw.turnId ?? raw.id) || null;
    const turnSeq: any = normalizeTurnSeq(raw.turnSeq);
    const localRecord: any = (turnId && localByTurnId.get(turnId)) || (turnSeq !== null && localByTurnSeq.get(turnSeq)) || null;

    if (localRecord) {
      if (!localRecord.consumed) {
        localRecord.consumed = true;
        for (const item of localRecord.entries) {
          pushEntry(turnSeq !== null && item.turnSeq === null ? { ...item, turnSeq } : item);
        }
      }
      continue;
    }

    const entryKey: any = turnId || (turnSeq !== null ? `seq:${turnSeq}` : "");
    const userPreview: any = collapseSingleLine(raw.userPreview || "", USER_MSG_NAV_PREVIEW_MAX_CHARS) || "（历史消息）";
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
      multiUserInTurn: false,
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

  for (let i: any = 0; i < merged.length; i++) {
    merged[i] = { ...merged[i], index: i, ordinal: i + 1 };
  }
  return merged;
}

/**
 * 按 `scope + threadId` 隔离的远端轻目录 LRU 缓存（默认 30s TTL、最多 32 会话）。
 *
 * @param {{ ttlMs?: number, maxThreads?: number, now?: () => number }} [options]
 */
export function createTurnIndexCache({ ttlMs = USER_MSG_NAV_INDEX_TTL_MS, maxThreads = USER_MSG_NAV_INDEX_CACHE_MAX, now = () => Date.now() }: any = {}): any {
  const safeTtl: any = Math.max(0, Number(ttlMs) || 0);
  const safeMax: any = Math.max(1, Math.floor(Number(maxThreads) || USER_MSG_NAV_INDEX_CACHE_MAX));
  /** @type {Map<string, { entries: object[], fetchedAt: number }>} */
  const cache = new Map<any, any>();

  function get(scope?: any, threadId?: any): any {
    const id: any = normalizeThreadId(threadId);
    if (!id) return null;
    const key: any = buildScopeThreadKey(scope, id);
    const hit: any = cache.get(key);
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

  function set(scope?: any, threadId?: any, entries?: any): any {
    const id: any = normalizeThreadId(threadId);
    if (!id) return;
    const key: any = buildScopeThreadKey(scope, id);
    cache.delete(key);
    cache.set(key, {
      entries: Array.isArray(entries) ? entries.slice() : [],
      fetchedAt: now(),
    });
    while (cache.size > safeMax) {
      const oldestKey: any = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  function invalidate(scope?: any, threadId?: any): any {
    const id: any = normalizeThreadId(threadId);
    if (!id) return;
    cache.delete(buildScopeThreadKey(scope, id));
  }

  function clear(): any {
    cache.clear();
  }

  function size(): any {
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
  storage = typeof globalThis !== "undefined" ? (globalThis.localStorage ?? null) : null,
  storageKey = USER_MSG_NAV_BOOKMARK_STORAGE_KEY,
  maxBuckets = USER_MSG_NAV_BOOKMARK_MAX_BUCKETS,
  maxPerThread = USER_MSG_NAV_BOOKMARK_MAX_PER_THREAD,
  now = () => Date.now(),
}: any = {}): any {
  const safeMaxBuckets: any = Math.max(1, Math.floor(Number(maxBuckets) || USER_MSG_NAV_BOOKMARK_MAX_BUCKETS));
  const safeMaxPerThread: any = Math.max(1, Math.floor(Number(maxPerThread) || USER_MSG_NAV_BOOKMARK_MAX_PER_THREAD));
  /** @type {Map<string, { updatedAt: number, keys: string[] }>} */
  let memoryBuckets: any = new Map<any, any>();
  let loadedFromStorage: any = false;

  function hydrateFromStorage(): any {
    if (!storage || typeof storage.getItem !== "function") {
      loadedFromStorage = true;
      return;
    }
    try {
      const raw: any = storage.getItem(storageKey);
      const next = new Map<any, any>();
      if (raw) {
        const parsed: any = JSON.parse(raw);
        const buckets: any = parsed && typeof parsed === "object" && parsed.buckets && typeof parsed.buckets === "object" ? parsed.buckets : {};
        for (const [bucketKey, value] of Object.entries(buckets) as any[]) {
          if (!value || typeof value !== "object" || !Array.isArray(value.keys)) continue;
          const cleanKeys: any = [...new Set<any>(value.keys.filter((k: any) => typeof k === "string" && k.trim()).map((k: any) => k.trim()))].slice(
            -safeMaxPerThread,
          );
          if (!cleanKeys.length) continue;
          const updatedAt: any = Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
          next.set(bucketKey, { updatedAt, keys: cleanKeys });
        }
      }
      memoryBuckets = next;
    } catch {
      // 损坏的持久化内容安全退回内存空态，不阻断页面交互。
    }
    loadedFromStorage = true;
  }

  function persistToStorage(): any {
    if (!storage || typeof storage.setItem !== "function") return;
    // 超出会话桶上限时按最近更新时间 LRU 裁剪。
    if (memoryBuckets.size > safeMaxBuckets) {
      const sorted: any = [...memoryBuckets.entries()].sort((a?: any, b?: any) => a[1].updatedAt - b[1].updatedAt);
      const dropCount = memoryBuckets.size - safeMaxBuckets;
      for (let i: any = 0; i < dropCount; i++) {
        memoryBuckets.delete(sorted[i][0]);
      }
    }
    const serialized: any = { version: 1, buckets: Object.fromEntries(memoryBuckets.entries()) };
    try {
      storage.setItem(storageKey, JSON.stringify(serialized));
    } catch {
      // 忽略隐私模式或配额溢出错误，保持当前会话内存可用。
    }
  }

  function ensureLoaded(): any {
    if (!loadedFromStorage) hydrateFromStorage();
  }

  function list(scope?: any, threadId?: any): any {
    ensureLoaded();
    const id: any = normalizeThreadId(threadId);
    if (!id) return [];
    const bucket: any = memoryBuckets.get(buildScopeThreadKey(scope, id));
    return bucket ? bucket.keys.slice() : [];
  }

  function has(scope?: any, threadId?: any, entryKey?: any): any {
    const key: any = normalizeTextString(entryKey);
    if (!key) return false;
    return list(scope, threadId).includes(key);
  }

  function toggle(scope?: any, threadId?: any, entryKey?: any): any {
    ensureLoaded();
    const id: any = normalizeThreadId(threadId);
    const key: any = normalizeTextString(entryKey);
    if (!id || !key) return false;
    const bucketKey: any = buildScopeThreadKey(scope, id);
    const current: any = memoryBuckets.get(bucketKey)?.keys.slice() || [];
    const idx: any = current.indexOf(key);
    let bookmarked: any;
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

  function reload(): any {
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
export function computeProximityLevels(activeIndex?: any, totalCount?: any, radius: any = PROXIMITY_RADIUS): any {
  const levels = new Map<any, any>();
  if (!Number.isInteger(activeIndex) || activeIndex < 0 || activeIndex >= totalCount) return levels;
  const maxDist: any = Math.max(0, Math.floor(Number(radius) || 0));
  const start: any = Math.max(0, activeIndex - maxDist);
  const end: any = Math.min(totalCount - 1, activeIndex + maxDist);
  for (let i: any = start; i <= end; i++) {
    levels.set(i, Math.abs(i - activeIndex));
  }
  return levels;
}
