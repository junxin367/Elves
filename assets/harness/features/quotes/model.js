// OPT-011 多源引用数据模型与零私有标签纯净 Markdown 辅助层（纯逻辑、零 DOM 副作用）。
// 用户定稿（2026-12-08）：
// 1. 单条消息最多 5 条引用 / 单条摘录上限 4,000 字符 / 总引用上限 12,000 字符；
// 2. 组装顺序坚持「引用在前、提问在后」（对齐主流 App 与长上下文近因效应），采用极短内联来源标头与自适应反引号围栏；
// 3. 旁路仅存 0-based 行号区间与轻量预览（<1KB），前端按 lineRange 从原消息文本脱壳还原完整摘录供历史行内编辑重发；
// 4. 仅工作区内相对路径允许带路径引用与原位整文件引用；项目外路径一概拒绝或降级纯文本。

import { normalizeWorkspaceRelativePath } from "../../file-reference.js";

export const MAX_QUOTES = 5;
// 用户要求（2026-12-09）：短内容引用直接内联在编辑信息中，长内容放顶部；单条消息最多 10 处行内短引用，单条上限 60 字符。
// 同步核对：crates/elves-harness/src/quote_refs.rs（MAX_INLINE_QUOTES / MAX_INLINE_QUOTE_CHARS）。
export const MAX_INLINE_QUOTES = 10;
export const MAX_INLINE_QUOTE_CHARS = 60;
export const MAX_SINGLE_QUOTE_CHARS = 4000;
export const MAX_TOTAL_QUOTE_CHARS = 12000;
export const MAX_QUOTE_PREVIEW_CHARS = 120;

const VALID_KINDS = new Set(["message", "code", "file", "diff", "doc", "workspaceFile"]);
const VALID_ROLES = new Set(["assistant", "user", "tool", "thinking", "error"]);
const VALID_SECTIONS = new Set(["staged", "unstaged", "untracked"]);
const PATH_BLOCK_PREFIX = "\n\n附加的本地文件和文件夹：\n";

// 用户要求（2026-12-08）：去除“斜杠命令暂不支持附带引用”限制与提示，使用技能及其他句首 `/` 指令均可正常附带引用，
// 仅目标模式（`/goal`）仍与引用互斥。句首 `/` 指令发送与复制时保持「指令与提问在前、引用在后」以保留原生 CLI 句首触发。
// 同步核对：crates/elves-harness/src/quote_refs.rs（is_leading_slash_skill_prompt / is_goal_slash_prompt）。
export function isGoalSlashPrompt(promptText) {
  const trimmed = String(promptText ?? "").trimStart();
  return /^\/goal(?=\s|$)/i.test(trimmed);
}

export function isLeadingSlashSkillPrompt(promptText) {
  const trimmed = String(promptText ?? "").trimStart();
  if (!trimmed.startsWith("/")) return false;
  const match = trimmed.match(/^\/([^\s]+)/);
  if (!match) return false;
  return match[1].toLowerCase() !== "goal";
}

export function normalizeQuoteNewlines(text) {
  return String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

export function cleanQuoteBody(raw) {
  return normalizeQuoteNewlines(String(raw ?? "").replace(/\u200b/g, ""))
    .replace(/^\n+/, "")
    .replace(/\n+$/, "")
    .trimEnd();
}

export function sanitizeSingleLine(text, maxChars = MAX_QUOTE_PREVIEW_CHARS) {
  const collapsed = String(text ?? "")
    .replace(/\u200b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...collapsed].slice(0, maxChars).join("");
}

/**
 * 统一规范化工作区物理/mention 路径供前后端一致比对：
 * 先将 `\\?\UNC\` / `//?/UNC/` 归一为 `//`，再剥离 `\\?\` / `//?/`，统一 `/` 并对 Windows 盘符与 UNC 忽略大小写。
 */
export function normalizeMentionPathForCompare(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  let stripped = trimmed;
  if (/^(?:\\\\\?\\unc\\|\/\/\?\/unc\/)/i.test(stripped)) {
    stripped = `//${stripped.slice(8)}`;
  } else if (/^(?:\\\\\?\\|\/\/\?\/)/.test(stripped)) {
    stripped = stripped.slice(4);
  }
  const unified = stripped.replaceAll("\\", "/").replace(/\/+$/, "");
  return /^[a-z]:(?:\/|$)/i.test(unified) || unified.startsWith("//") ? unified.toLowerCase() : unified;
}

/**
 * 判断规范化后的原生提及路径 `normPath` 是否归属于相对路径 `cmpRel`：
 * 有 `normCwd` 时支持直接拼接及 Git 仓库子目录会话（工作区根 `rootPrefix` 可为 `normCwd` 本身或其祖先目录）；
 * 无 `normCwd` 时按完整匹配或 `/${cmpRel}` 后缀兜底。
 */
export function matchesWorkspaceRelativeMentionPath(normPath, normCwd, cmpRel) {
  if (!normPath || !cmpRel) return false;
  if (normCwd) {
    if (normPath === `${normCwd}/${cmpRel}`) return true;
    const suffix = `/${cmpRel}`;
    if (normPath.endsWith(suffix)) {
      const rootPrefix = normPath.slice(0, -suffix.length);
      // 支持 Git 仓库子目录会话：工作区根 rootPrefix 可以是当前会话目录 normCwd 本身或其祖先目录。
      if (rootPrefix && (normCwd === rootPrefix || normCwd.startsWith(`${rootPrefix}/`))) return true;
    }
  } else if (normPath === cmpRel || normPath.endsWith(`/${cmpRel}`)) {
    return true;
  }
  return false;
}

/**
 * 判断原生 `UserInput::Mention` 是否归属于当前消息的 `workspaceFile` 工作区原位引用（单一去重真源，供气泡渲染与行内编辑共用）：
 * 1. 优先命中后端随 QuoteSummary 下发的规范化 `resolvedPath`（100% 精准覆盖 Git 子目录、软链接文件本体与 WSL UNC）；
 * 2. 兼容老历史记录无 `resolvedPath` 时，排除上传暂存目录后校验 `normPath` 剥离 `/${rel}` 得到的根前缀是否为 `cwd` 自身或其祖先目录（兼容 Git 子目录会话且不误删工作区外上传附件）。
 */
export function isMentionOwnedByWorkspaceQuotes(mentionPath, quotedRefs, threadCwd = "") {
  const refs = Array.isArray(quotedRefs) ? quotedRefs : [];
  const wsRefs = refs.filter(q => q?.kind === "workspaceFile" && typeof q.path === "string" && q.path.trim());
  if (!wsRefs.length) return false;
  const normPath = normalizeMentionPathForCompare(mentionPath);
  if (!normPath) return false;
  const isCaseInsensitive = /^[a-z]:(?:\/|$)/.test(normPath) || normPath.startsWith("//");
  // 优先精确匹配后端经工作区严格校验后下发的权威 resolvedPath（必位于当前工作区内，避免误伤仓库内同名 input-files/ 目录）。
  for (const q of wsRefs) {
    if (typeof q.resolvedPath === "string" && q.resolvedPath.trim()) {
      if (normalizeMentionPathForCompare(q.resolvedPath) === normPath) return true;
    }
  }
  const isStagedUpload = /(?:^|\/)(?:staged-input-files|desktop-input-files|remote-input-files|input-files)(?:\/|$)/i.test(normPath);
  if (isStagedUpload) return false;
  const normCwd = normalizeMentionPathForCompare(threadCwd);
  for (const q of wsRefs) {
    // 已有后端权威 resolvedPath 的条目与兜底互斥（与 Rust 侧 workspace_file_targets_for_thread 一致），绝不误杀父目录同名文件或外部附件。
    if (typeof q.resolvedPath === "string" && q.resolvedPath.trim()) continue;
    const rel = q.path.trim().replaceAll("\\", "/").replace(/^\/+/, "");
    if (!rel) continue;
    const cmpRel = isCaseInsensitive ? rel.toLowerCase() : rel;
    if (matchesWorkspaceRelativeMentionPath(normPath, normCwd, cmpRel)) return true;
  }
  return false;
}

export function quoteBaseName(path) {
  const clean = String(path || "")
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  return clean.split("/").at(-1) || clean;
}

export function quoteIconName(quote) {
  switch (quote?.kind) {
    case "workspaceFile":
      return quote?.fileKind === "folder" ? "folder" : "document";
    case "file":
      return "code";
    case "diff":
      return "fileChange";
    case "doc":
      return "document";
    case "code":
      return "code";
    default:
      return "quote";
  }
}

export function quoteRoleLabel(role, kind = "message") {
  switch (role) {
    case "assistant":
      return kind === "code" ? "AI 代码" : "AI 回复";
    case "user":
      return "我的消息";
    case "thinking":
      return "思考过程";
    case "tool":
      return "命令输出";
    case "error":
      return "错误详情";
    default:
      return kind === "code" ? "代码片段" : "引用内容";
  }
}

export function quoteShortLabel(quote) {
  if (!quote || typeof quote !== "object") return "引用内容";
  if (quote.path) {
    const base = quoteBaseName(quote.path);
    const lines = quote.lineStart ? (quote.lineEnd && quote.lineEnd > quote.lineStart ? `:L${quote.lineStart}-L${quote.lineEnd}` : `:L${quote.lineStart}`) : "";
    if (quote.kind === "workspaceFile") return base;
    if (quote.kind === "diff") return `± ${base}${lines}`;
    if (quote.kind === "file") return `${base}${lines}`;
    if (quote.kind === "doc") return quote.location ? `${base} · ${quote.location}` : base;
    return `${base}${lines}`;
  }
  if (typeof quote.label === "string" && quote.label.trim()) return quote.label.trim();
  return quoteRoleLabel(quote.role, quote.kind);
}

export function quotePreviewText(quote) {
  if (!quote || typeof quote !== "object") return "";
  if (typeof quote.preview === "string" && quote.preview.trim()) return quote.preview.trim();
  if (quote.kind === "workspaceFile") return quote.path || "";
  return sanitizeSingleLine(quote.text || "", MAX_QUOTE_PREVIEW_CHARS);
}

export function normalizeQuoteInput(raw, { generateId = () => `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}` } = {}) {
  if (!raw || typeof raw !== "object") return null;
  let kind = VALID_KINDS.has(raw.kind) ? raw.kind : "message";
  // 引用卡片（输入框、已发送气泡）的路径字段叫 sourcePath；这里不认它，文件、Diff、文档引用在编辑重发时会丢路径并降级成代码片段。
  const path = normalizeWorkspaceRelativePath(raw.path || raw.sourcePath || "");
  // 项目外路径无法安全归一化时自动降级为纯文本/代码片段引用（绝不携带绝对路径）。
  if (["file", "diff", "doc"].includes(kind) && !path) {
    kind = kind === "doc" ? "message" : "code";
  }
  if (kind === "workspaceFile" && !path) return null;

  const text = cleanQuoteBody(raw.text || "");
  if (kind !== "workspaceFile" && !text) return null;

  const role = VALID_ROLES.has(raw.role) ? raw.role : undefined;
  const lineStart = Number.isInteger(raw.lineStart) && raw.lineStart >= 1 ? raw.lineStart : undefined;
  const lineEnd = Number.isInteger(raw.lineEnd) && raw.lineEnd >= (lineStart || 1) ? raw.lineEnd : lineStart;
  const language =
    typeof raw.language === "string"
      ? raw.language
          .trim()
          .replace(/[^a-zA-Z0-9_+#.-]/g, "")
          .slice(0, 48)
      : "";
  const section = VALID_SECTIONS.has(raw.section) ? raw.section : undefined;
  const repository = raw.repository ? normalizeWorkspaceRelativePath(raw.repository) : "";
  const location = typeof raw.location === "string" ? sanitizeSingleLine(raw.location, 120) : "";
  const fileKind = raw.fileKind === "folder" || raw.fileKind === "file" ? raw.fileKind : undefined;
  const id = typeof raw.id === "string" && raw.id.trim() && raw.id.length <= 120 ? raw.id.trim() : generateId();
  const sourceMessageId =
    typeof raw.sourceMessageId === "string" && raw.sourceMessageId.trim() && raw.sourceMessageId.length <= 160 ? raw.sourceMessageId.trim() : undefined;
  const sourceThreadId =
    typeof raw.sourceThreadId === "string" && raw.sourceThreadId.trim() && raw.sourceThreadId.length <= 160 ? raw.sourceThreadId.trim() : undefined;
  const sourceProjectId =
    typeof raw.sourceProjectId === "string" &&
    raw.sourceProjectId.trim() &&
    raw.sourceProjectId.trim().length <= 160 &&
    !/[\u0000-\u001f\u007f]/.test(raw.sourceProjectId)
      ? raw.sourceProjectId.trim()
      : undefined;
  const placement = raw.placement === "inline" ? "inline" : undefined;
  const promptRange =
    placement === "inline" &&
    Array.isArray(raw.promptRange) &&
    raw.promptRange.length === 2 &&
    Number.isInteger(raw.promptRange[0]) &&
    Number.isInteger(raw.promptRange[1]) &&
    raw.promptRange[0] >= 0 &&
    raw.promptRange[1] > raw.promptRange[0]
      ? [raw.promptRange[0], raw.promptRange[1]]
      : undefined;

  const normalized = {
    id,
    kind,
    ...(role ? { role } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(sourceThreadId ? { sourceThreadId } : {}),
    ...(sourceProjectId && ["file", "diff", "doc", "workspaceFile"].includes(kind) ? { sourceProjectId } : {}),
    ...(path ? { path } : {}),
    ...(lineStart ? { lineStart } : {}),
    ...(lineEnd && lineStart ? { lineEnd } : {}),
    ...(language ? { language } : {}),
    ...(section ? { section } : {}),
    ...(repository ? { repository } : {}),
    ...(location ? { location } : {}),
    ...(fileKind ? { fileKind } : {}),
    ...(placement ? { placement } : {}),
    ...(promptRange ? { promptRange } : {}),
    text,
  };
  const label = typeof raw.label === "string" && raw.label.trim() ? sanitizeSingleLine(raw.label, 120) : quoteShortLabel(normalized);
  if (label) normalized.label = label;
  normalized.preview = quotePreviewText({ ...normalized, preview: raw.preview });
  return normalized;
}

/**
 * 判断单条引用是否归入编辑信息行内（单一真源，与 Rust `quote_refs::is_inline_quote_candidate` 保持 100% 同构）：
 * 仅无工作区路径的会话正文/消息代码块单行短摘录（1..=60 Unicode 字符，无换行）进编辑框正文行内；
 * 多行、超长、或带工作区路径的源码/Diff/文档/整文件固定走顶部引用栏，确保 AI 上下文结构与定位精度最优。
 */
export function isInlineQuoteCandidate(raw) {
  if (!raw || typeof raw !== "object") return false;
  let kind = VALID_KINDS.has(raw.kind) ? raw.kind : "message";
  const path = raw.path ? normalizeWorkspaceRelativePath(raw.path) : "";
  if (["file", "diff", "doc"].includes(kind) && !path) {
    kind = kind === "doc" ? "message" : "code";
  }
  if (kind !== "message" && kind !== "code") return false;
  if (path) return false;
  const text = cleanQuoteBody(raw.text || "");
  if (!text || text.includes("\n") || text.includes("\r")) return false;
  const chars = [...text].length;
  return chars >= 1 && chars <= MAX_INLINE_QUOTE_CHARS;
}

function formatInlineCodeSpan(text) {
  let longest = 0;
  let current = 0;
  for (const ch of String(text || "")) {
    if (ch === "`") {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  const ticks = "`".repeat(longest + 1);
  if (text.startsWith("`") || text.endsWith("`") || text.startsWith(" ") || text.endsWith(" ")) {
    return `${ticks} ${text} ${ticks}`;
  }
  return `${ticks}${text}${ticks}`;
}

/**
 * 生成行内短引用发给 AI 的零私有标签纯净 Markdown 边界串（与 Rust `quote_refs::format_inline_quote_token` 保持 100% 同构）：
 * - 代码短引用统一用自适应行内反引号包裹（如 `` `handleSubmit` ``）；
 * - 普通文本短引用优先用全角直角引号 `「...」`，文本含直角引号时依次退避双引号 `"..."` 与自适应反引号。
 */
export function formatInlineQuoteToken(quote) {
  if (!quote || typeof quote !== "object") return "";
  const text = cleanQuoteBody(quote.text || "");
  if (!text) return "";
  if (quote.kind === "code") return formatInlineCodeSpan(text);
  if (!text.includes("「") && !text.includes("」")) return `「${text}」`;
  if (!text.includes('"')) return `"${text}"`;
  return formatInlineCodeSpan(text);
}

export function normalizeInlineQuoteEntry(raw, maxOffset = null, options = {}) {
  const normalized = normalizeQuoteInput(raw, options);
  if (!normalized || !isInlineQuoteCandidate(normalized)) return null;
  const rawOffset = Number.isFinite(raw?._offset) ? Math.max(0, Math.floor(raw._offset)) : 0;
  const offset = Number.isFinite(maxOffset) ? Math.min(Math.max(0, maxOffset), rawOffset) : rawOffset;
  const entry = {
    id: normalized.id,
    kind: normalized.kind,
    ...(normalized.role ? { role: normalized.role } : {}),
    ...(normalized.label ? { label: normalized.label } : {}),
    ...(normalized.sourceMessageId ? { sourceMessageId: normalized.sourceMessageId } : {}),
    ...(normalized.sourceThreadId ? { sourceThreadId: normalized.sourceThreadId } : {}),
    ...(normalized.language ? { language: normalized.language } : {}),
    placement: "inline",
    text: normalized.text,
    preview: normalized.preview,
    _offset: offset,
  };
  if (Number.isSafeInteger(raw?._order) && raw._order >= 0 && raw._order <= 100_000) {
    entry._order = raw._order;
  }
  return entry;
}

export function validOptionalInlineQuotes(value) {
  if (value == null) return true;
  if (!Array.isArray(value) || value.length > MAX_INLINE_QUOTES) return false;
  return value.every(entry => Boolean(normalizeInlineQuoteEntry(entry)));
}

/**
 * 输出提交给后端的行内引用草稿条目。
 * @param {unknown} entry
 * @param {number | null} [maxOffset]
 * @returns {Record<string, unknown> | null}
 */
export function serializeInlineQuoteDraftEntry(entry, maxOffset = null) {
  const normalized = normalizeInlineQuoteEntry(entry, maxOffset);
  if (!normalized) return null;
  const out = {
    id: normalized.id,
    kind: normalized.kind,
    ...(normalized.role ? { role: normalized.role } : {}),
    ...(normalized.label ? { label: normalized.label } : {}),
    ...(normalized.sourceMessageId ? { sourceMessageId: normalized.sourceMessageId } : {}),
    ...(normalized.sourceThreadId ? { sourceThreadId: normalized.sourceThreadId } : {}),
    ...(normalized.language ? { language: normalized.language } : {}),
    placement: "inline",
    text: normalized.text,
    _offset: normalized._offset,
  };
  if (Number.isSafeInteger(normalized._order)) out._order = normalized._order;
  return out;
}

export function sameInlineQuotesList(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const l = left[i],
      r = right[i];
    if (!l || !r) return false;
    if ((l.kind || "message") !== (r.kind || "message")) return false;
    if ((l.role || "") !== (r.role || "")) return false;
    if ((l.sourceMessageId || "") !== (r.sourceMessageId || "")) return false;
    if ((l.sourceThreadId || "") !== (r.sourceThreadId || "")) return false;
    if ((l.language || "") !== (r.language || "")) return false;
    if (cleanQuoteBody(l.text || "") !== cleanQuoteBody(r.text || "")) return false;
    if ((l._offset ?? 0) !== (r._offset ?? 0)) return false;
    const lo = Number.isSafeInteger(l._order) ? l._order : null;
    const ro = Number.isSafeInteger(r._order) ? r._order : null;
    if (lo !== null && ro !== null && lo !== ro) return false;
  }
  return true;
}

export function splitQuotesByPlacement(list) {
  const topQuotes = [];
  const inlineQuotes = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== "object") continue;
    if (item.placement === "inline") inlineQuotes.push(item);
    else topQuotes.push(item);
  }
  return { topQuotes, inlineQuotes };
}

/**
 * 历史消息纯文本 `<textarea>` 编辑对齐：
 * 在不破坏用户自由编辑的前提下，若某条原行内短引用的 token 仍在编辑后文本中且能无歧义对齐其新 Unicode 码点区间，
 * 自动保留该行内引用元数据与新 `promptRange`；若用户修改或删除了引用词本身，则平滑降级为普通正文文字不报错。
 */
export function reconcileInlineQuotesForPlainEdit(newText, origText, origInlineQuotes) {
  const list = Array.isArray(origInlineQuotes) ? origInlineQuotes : [];
  if (!list.length) return [];
  const nextTrimmed = normalizeQuoteNewlines(newText).trim();
  if (!nextTrimmed) return [];
  const nextChars = [...nextTrimmed];
  const origTrimmed = normalizeQuoteNewlines(origText).trim();
  const origChars = [...origTrimmed];
  const sorted = [...list]
    .filter(q => q?.placement === "inline" && isInlineQuoteCandidate(q))
    .sort((a, b) => (a.promptRange?.[0] ?? 0) - (b.promptRange?.[0] ?? 0));
  const result = [];
  let cursor = 0;
  for (const quote of sorted) {
    const token = formatInlineQuoteToken(quote);
    const tokenChars = [...token];
    if (!tokenChars.length) continue;
    // 先尝试直接按原区间命中（未改前文时 O(1) 精准命中）
    let matchedStart = -1;
    const origStart = Array.isArray(quote.promptRange) ? quote.promptRange[0] : -1;
    const origEnd = Array.isArray(quote.promptRange) ? quote.promptRange[1] : -1;
    const matchesAt = (arr, pos) => {
      if (pos < cursor || pos + tokenChars.length > arr.length) return false;
      for (let i = 0; i < tokenChars.length; i++) {
        if (arr[pos + i] !== tokenChars[i]) return false;
      }
      return true;
    };
    if (origStart >= cursor && matchesAt(nextChars, origStart)) {
      matchedStart = origStart;
    } else {
      // 查找 cursor 之后全部候选命中；仅当唯一命中或与原前后 4 字上下文唯一匹配时保留，防止多处同名词错绑。
      const hits = [];
      for (let pos = cursor; pos + tokenChars.length <= nextChars.length; pos++) {
        if (matchesAt(nextChars, pos)) hits.push(pos);
      }
      if (hits.length === 1) {
        matchedStart = hits[0];
      } else if (hits.length > 1 && origStart >= 0 && origEnd > origStart && origEnd <= origChars.length) {
        const prevCtx = origChars.slice(Math.max(0, origStart - 4), origStart).join("");
        const nextCtx = origChars.slice(origEnd, Math.min(origChars.length, origEnd + 4)).join("");
        const ctxHits = hits.filter(pos => {
          const leftOk = !prevCtx || nextChars.slice(Math.max(0, pos - prevCtx.length), pos).join("") === prevCtx;
          const rightOk = !nextCtx || nextChars.slice(pos + tokenChars.length, pos + tokenChars.length + nextCtx.length).join("") === nextCtx;
          return leftOk && rightOk;
        });
        if (ctxHits.length === 1) matchedStart = ctxHits[0];
      }
    }
    if (matchedStart >= 0) {
      const matchedEnd = matchedStart + tokenChars.length;
      result.push({
        ...quote,
        placement: "inline",
        promptRange: [matchedStart, matchedEnd],
      });
      cursor = matchedEnd;
    }
  }
  return result;
}

export function sameQuoteSignature(a, b) {
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if ((a.path || "") !== (b.path || "")) return false;
  if ((a.sourceProjectId || "") !== (b.sourceProjectId || "")) return false;
  if ((a.section || "") !== (b.section || "")) return false;
  if ((a.lineStart || 0) !== (b.lineStart || 0) || (a.lineEnd || 0) !== (b.lineEnd || 0)) return false;
  if ((a.sourceMessageId || "") !== (b.sourceMessageId || "")) return false;
  return cleanQuoteBody(a.text || "") === cleanQuoteBody(b.text || "");
}

export function totalQuoteChars(list) {
  let total = 0;
  for (const item of list || []) {
    total += [...String(item?.text || "")].length;
  }
  return total;
}

export function addQuoteToList(existing, raw, options = {}) {
  const list = Array.isArray(existing) ? existing.map(item => ({ ...item })) : [];
  const next = normalizeQuoteInput(raw, options);
  if (!next) return { ok: false, quotes: list, duplicate: false, error: "所选内容为空或不支持引用" };
  if (list.some(item => sameQuoteSignature(item, next))) {
    return { ok: false, quotes: list, duplicate: true, error: "已引用过相同内容" };
  }
  if (list.length >= MAX_QUOTES) {
    return { ok: false, quotes: list, duplicate: false, error: `单条消息最多引用 ${MAX_QUOTES} 处内容` };
  }
  const charCount = [...next.text].length;
  if (charCount > MAX_SINGLE_QUOTE_CHARS) {
    return { ok: false, quotes: list, duplicate: false, error: `单条引用不能超过 ${MAX_SINGLE_QUOTE_CHARS} 字符` };
  }
  const extraUsedChars = Number.isFinite(options?.extraUsedChars) ? Math.max(0, options.extraUsedChars) : 0;
  if (totalQuoteChars(list) + extraUsedChars + charCount > MAX_TOTAL_QUOTE_CHARS) {
    return { ok: false, quotes: list, duplicate: false, error: `引用内容总长度不能超过 ${MAX_TOTAL_QUOTE_CHARS} 字符` };
  }
  return { ok: true, quotes: [...list, next], quote: next, duplicate: false, error: "" };
}

export function sameQuotesList(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!sameQuoteSignature(left[i], right[i]) || (left[i].id || "") !== (right[i].id || "")) return false;
  }
  return true;
}

export function serializeQuotesPayload(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  for (const raw of list) {
    const normalized = normalizeQuoteInput(raw);
    if (!normalized) continue;
    const { preview: _preview, lineRange: _lineRange, ...payloadItem } = normalized;
    out.push(payloadItem);
  }
  return out;
}

function shortRoleTag(role) {
  switch (role) {
    case "assistant":
      return "[AI]";
    case "user":
      return "[我]";
    case "thinking":
      return "[思考]";
    case "tool":
      return "[输出]";
    case "error":
      return "[错误]";
    default:
      return "";
  }
}

function adaptiveFence(text) {
  let longest = 0,
    current = 0;
  for (const ch of String(text || "")) {
    if (ch === "`") {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(2, longest) + 1);
}

function formatBlockquote(text, tag = "") {
  return String(text || "")
    .split("\n")
    .map((line, index) => {
      if (index === 0 && tag) return line ? `> ${tag} ${line}` : `> ${tag}`;
      return line ? `> ${line}` : ">";
    })
    .join("\n");
}

function formatPathHeader(quote, isDiff) {
  const path = quote.path || "";
  const lines = quote.lineStart ? (quote.lineEnd && quote.lineEnd > quote.lineStart ? `:L${quote.lineStart}-L${quote.lineEnd}` : `:L${quote.lineStart}`) : "";
  if (isDiff) {
    return quote.section ? `\`${path}${lines} (Diff · ${quote.section})\`` : `\`${path}${lines} (Diff)\``;
  }
  return `\`${path}${lines}\``;
}

export function formatQuoteBlockMarkdown(quote) {
  if (!quote || typeof quote !== "object") return "";
  const text = cleanQuoteBody(quote.text || "");
  if (quote.kind === "workspaceFile") {
    const prefix = quote.fileKind === "folder" ? "引用目录" : "引用文件";
    return `${prefix}：\`${quote.path || ""}\``;
  }
  if (quote.kind === "file") {
    const fence = adaptiveFence(text);
    return `${formatPathHeader(quote, false)}\n${fence}${quote.language || ""}\n${text}\n${fence}`;
  }
  if (quote.kind === "diff") {
    const fence = adaptiveFence(text);
    return `${formatPathHeader(quote, true)}\n${fence}diff\n${text}\n${fence}`;
  }
  if (quote.kind === "doc") {
    const header = quote.location ? `\`${quote.path || ""} · ${quote.location}\`` : `\`${quote.path || ""}\``;
    return `${header}\n${formatBlockquote(text)}`;
  }
  if (quote.kind === "code") {
    const fence = adaptiveFence(text);
    const tag = shortRoleTag(quote.role);
    const prefix = tag ? `> ${tag} 代码片段\n` : "";
    return `${prefix}${fence}${quote.language || ""}\n${text}\n${fence}`;
  }
  return formatBlockquote(text, shortRoleTag(quote.role));
}

export function formatQuotesForCopy(quotes, promptText = "") {
  // 行内短引用（placement === "inline"）已原位内联于 promptText 中，此处仅拼装顶部块级引用避免重复。
  const blocks = (Array.isArray(quotes) ? quotes : [])
    .filter(q => q?.placement !== "inline")
    .map(formatQuoteBlockMarkdown)
    .filter(Boolean);
  const cleanPrompt = normalizeQuoteNewlines(promptText).trim();
  if (cleanPrompt) {
    // 与后端 quote_refs::assemble_message 保持同构：句首 `/skill` 置前以保留原生命令触发位置，其余消息保持引用在前、提问在后。
    if (isLeadingSlashSkillPrompt(cleanPrompt)) return [cleanPrompt, ...blocks].join("\n\n");
    blocks.push(cleanPrompt);
  }
  return blocks.join("\n\n");
}

function stripTrailingInputFiles(raw) {
  // 先归一化 \r\n 并剥离单个尾部换行，确保与 Rust `input_files::bridged_paths` 一致（防止 CRLF/单尾换行导致切行失败）。
  const text = normalizeQuoteNewlines(raw).replace(/\n$/, "");
  const index = text.lastIndexOf(PATH_BLOCK_PREFIX);
  if (index < 0) return text;
  const tail = text.slice(index + PATH_BLOCK_PREFIX.length);
  const lines = tail.split("\n");
  if (!lines.length || lines.length > 16) return text;
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed !== "string" || !parsed) return text;
    } catch {
      return text;
    }
  }
  return text.slice(0, index);
}

function unwrapBlockquoteLines(lines, role) {
  const tag = shortRoleTag(role);
  return lines
    .map((line, index) => {
      let stripped = line.startsWith("> ") ? line.slice(2) : line.startsWith(">") ? line.slice(1) : line;
      if (index === 0 && tag) {
        if (stripped === tag) return "";
        if (stripped.startsWith(`${tag} `)) stripped = stripped.slice(tag.length + 1);
      }
      return stripped;
    })
    .join("\n");
}

function unwrapFencedLines(lines) {
  if (lines.length < 2) return lines.join("\n");
  const open = lines[0].match(/^(`{3,})/);
  if (!open) return lines.join("\n");
  const fence = open[1];
  const endIndex = lines.at(-1) === fence ? lines.length - 1 : lines.length;
  return lines.slice(1, endIndex).join("\n");
}

function unwrapInlineQuoteToken(rawToken, ref) {
  if (typeof rawToken !== "string" || !rawToken) return "";
  const kind = ref?.kind === "code" ? "code" : "message";
  const verify = candidate => {
    if (typeof candidate !== "string") return "";
    const cleaned = cleanQuoteBody(candidate);
    if (!cleaned) return "";
    return formatInlineQuoteToken({ ...ref, kind, text: cleaned }) === rawToken ? cleaned : "";
  };
  if (kind !== "code" && rawToken.startsWith("「") && rawToken.endsWith("」") && rawToken.length >= 2) {
    const ok = verify(rawToken.slice(1, -1));
    if (ok) return ok;
  }
  if (kind !== "code" && rawToken.startsWith('"') && rawToken.endsWith('"') && rawToken.length >= 2) {
    const ok = verify(rawToken.slice(1, -1));
    if (ok) return ok;
  }
  const tickMatch = rawToken.match(/^(`+)/);
  if (tickMatch) {
    const tickLen = tickMatch[1].length;
    const ticks = tickMatch[1];
    if (rawToken.length > tickLen * 2 && rawToken.endsWith(ticks)) {
      const inner = rawToken.slice(tickLen, rawToken.length - tickLen);
      if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ")) {
        const unpadded = verify(inner.slice(1, -1));
        if (unpadded) return unpadded;
      }
      const direct = verify(inner);
      if (direct) return direct;
    }
  }
  return "";
}

/**
 * 零冗余还原：利用服务端旁路下发的 `quotedReferences[*].lineRange` / `promptRange` 从原消息文本中无损切片并脱壳还原完整摘录，
 * 供历史消息原地行内编辑（移除单条后重发）使用，避免旁路与内存缓存重复存储 12,000 字全文，也避免行内引用退化为空白折叠后的 `preview`。
 */
export function extractEditableQuotesFromItem(item, rawItemText = "") {
  const refs = Array.isArray(item?.quotedReferences) ? item.quotedReferences : [];
  if (!refs.length) return [];
  const body = normalizeQuoteNewlines(stripTrailingInputFiles(rawItemText)).trim();
  const hasTopRefs = refs.some(ref => ref && typeof ref === "object" && ref.placement !== "inline");
  const promptSource = typeof item?.quotePromptText === "string" ? normalizeQuoteNewlines(item.quotePromptText).trim() : !hasTopRefs ? body : "";
  const promptChars = promptSource ? [...promptSource] : [];
  let lines = body ? body.split("\n") : [];
  // 兼容 Claude 裸技能落盘重读时的单空格规整（`/fai-ops\n\n> [AI] ...` -> `/fai-ops > [AI] ...`），
  // 当 lineRange 超出当前行数且正文以 `/<skill> ` 开头时还原双换行再按行号无损切片。
  const maxEnd = refs.reduce(
    (max, ref) => (ref?.placement !== "inline" && Array.isArray(ref?.lineRange) && Number.isInteger(ref.lineRange[1]) ? Math.max(max, ref.lineRange[1]) : max),
    0,
  );
  if (maxEnd > lines.length && body.startsWith("/")) {
    const spaceIdx = body.indexOf(" ");
    if (spaceIdx > 1) {
      const head = body.slice(0, spaceIdx);
      const rest = body.slice(spaceIdx + 1).trimStart();
      if (!head.includes("\n") && isLeadingSlashSkillPrompt(head) && rest) {
        const expandedLines = `${head}\n\n${rest}`.split("\n");
        if (expandedLines.length >= maxEnd) lines = expandedLines;
      }
    }
  }
  const restored = [];
  for (const ref of refs) {
    if (!ref || typeof ref !== "object") continue;
    let text = typeof ref.text === "string" && ref.text ? ref.text : "";
    if (ref.placement === "inline") {
      if (!text && Array.isArray(ref.promptRange) && ref.promptRange.length === 2) {
        const [start, end] = ref.promptRange;
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= promptChars.length) {
          const rawToken = promptChars.slice(start, end).join("");
          text = unwrapInlineQuoteToken(rawToken, ref);
        }
      }
      if (!text) text = ref.preview || "";
      const normalized = normalizeQuoteInput({ ...ref, text, placement: "inline" });
      if (normalized) restored.push(normalized);
      continue;
    }
    if (!text && ref.kind !== "workspaceFile" && Array.isArray(ref.lineRange) && ref.lineRange.length === 2) {
      const [start, end] = ref.lineRange;
      if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= lines.length) {
        const slice = lines.slice(start, end);
        if (ref.kind === "file" || ref.kind === "diff") {
          text = unwrapFencedLines(slice.slice(1));
        } else if (ref.kind === "doc") {
          text = unwrapBlockquoteLines(slice.slice(1), "");
        } else if (ref.kind === "code") {
          const fenceStart = slice[0]?.startsWith("> ") ? 1 : 0;
          text = unwrapFencedLines(slice.slice(fenceStart));
        } else {
          text = unwrapBlockquoteLines(slice, ref.role);
        }
      }
    }
    if (!text && ref.kind !== "workspaceFile") {
      text = ref.preview || "";
    }
    const normalized = normalizeQuoteInput({ ...ref, text });
    if (normalized) restored.push(normalized);
  }
  return restored;
}

/**
 * 构造引用胶囊栏 DOM 原位复用签名所需的单条引用字段元组：
 * 消息气泡静态引用条（includeText=false）投影前 11 项，输入框可预览胶囊栏（includeText=true）额外附带第 12 项正文文本。
 */
export function quoteRenderSignatureTuple(quote, { includeText = false } = {}) {
  const tuple = [
    quote?.id || "",
    quote?.kind || "",
    quote?.role || "",
    quote?.label || "",
    quote?.path || "",
    quote?.lineStart || 0,
    quote?.lineEnd || 0,
    quote?.section || "",
    quote?.location || "",
    quote?.fileKind || "",
    quote?.preview || "",
  ];
  if (includeText) tuple.push(quote?.text || "");
  return tuple;
}
