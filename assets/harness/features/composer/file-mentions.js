// 行内 `@` 工作区文件/目录提及的共享纯规则单源模块（零 DOM 副作用）：
// 1. 解析、规范化与序列化规则与后端 `crates/elves-harness/src/quote_refs.rs::extract_inline_workspace_mentions`
//    及 `crates/elves-harness/src/queue_input.rs` 保持严格同构；
// 2. 负责工作区相对路径规范化、Token 格式化、正文行内提取（跳过围栏代码块与行内反引号）、
//    同消息最短唯一展示名消歧、草稿条目规整（含后端严格 4 键序列化）以及 Codex 原生 Mention 去重判定。

import {
  normalizeMentionPathForCompare,
  normalizeWorkspaceRelativePath
} from "../quotes/model.js";

export const MAX_FILE_MENTIONS = 32;

const ALLOWED_AT_DELIMITERS = new Set([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
// 与后端 quote_refs::is_inline_mention_unquoted_stop 保持 1:1 同构
const UNQUOTED_TOKEN_STOP_RE = /[\s`<>'",;!?\uFF08\uFF09\u3010\u3011，。、；：！？《》「」『』“”‘’]/;
const TRAILING_PUNCT_RE = /[.,;:!?]$/;
const STAGED_UPLOAD_PATH_RE = /(?:^|\/)(?:staged-input-files|desktop-input-files|remote-input-files|input-files)(?:\/|$)/i;

/**
 * 规范化工作区文件/目录提及相对路径：
 * 复用 `normalizeWorkspaceRelativePath` 安全口径，剥离尾随 `/` 或 `\`，统一 `/` 分隔，
 * 拦截 `..`、盘符/冒号、绝对路径、`.git`、控制字符与非法首尾空白。
 */
export function normalizeFileMentionPath(raw) {
  const value = String(raw ?? "");
  if (!value) return "";
  const stripped = value.replace(/[\\/]+$/, "");
  if (!stripped) return "";
  return normalizeWorkspaceRelativePath(stripped);
}

/**
 * 解析并规范化路径，同时保留尾随 `/` 带来的目录提示标记 `isDirHint`。
 */
export function parseFileMentionPath(raw) {
  const value = String(raw ?? "");
  const isDirHint = /[\\/]+$/.test(value);
  const path = normalizeFileMentionPath(value);
  return { path, isDirHint: Boolean(path && isDirHint) };
}

/**
 * 将规范化路径格式化为纯文本行内提及 Token：
 * 目录末尾附加 `/`，含空白或双引号时使用 `@"..."` 并转义内部双引号。
 */
export function formatFileMentionToken(path, isDir = false) {
  const parsed = parseFileMentionPath(path);
  if (!parsed.path) return "";
  const effectiveDir = Boolean(isDir || parsed.isDirHint);
  const displayPath = effectiveDir ? `${parsed.path}/` : parsed.path;
  if (/[\s"]/.test(displayPath)) {
    return `@"${displayPath.replaceAll('"', '\\"')}"`;
  }
  return `@${displayPath}`;
}

function parseFenceOpen(source, lineStart) {
  let idx = lineStart;
  let leadSpaces = 0;
  // 对齐 CommonMark 与后端 quote_refs.rs：围栏前最多允许 3 个半角空格，不跳过 Tab 或第 4 个空格。
  while (idx < source.length && source[idx] === " " && leadSpaces < 3) {
    idx++;
    leadSpaces++;
  }
  if (idx >= source.length || source[idx] !== "`") return 0;
  let ticks = 0;
  while (idx < source.length && source[idx] === "`") {
    idx++;
    ticks++;
  }
  if (ticks < 3) return 0;
  // CommonMark 围栏信息串中不得包含反引号（避免将行内三反引号误判为围栏）。
  let infoIdx = idx;
  while (infoIdx < source.length && source[infoIdx] !== "\n") {
    if (source[infoIdx] === "`") return 0;
    infoIdx++;
  }
  return ticks;
}

function isFenceClose(source, lineStart, fenceLen) {
  let idx = lineStart;
  let leadSpaces = 0;
  // 对齐 CommonMark 与后端 quote_refs.rs：闭合围栏前最多允许 3 个半角空格。
  while (idx < source.length && source[idx] === " " && leadSpaces < 3) {
    idx++;
    leadSpaces++;
  }
  let ticks = 0;
  while (idx < source.length && source[idx] === "`") {
    idx++;
    ticks++;
  }
  if (ticks < fenceLen) return false;
  while (idx < source.length && source[idx] !== "\n") {
    if (source[idx] !== " " && source[idx] !== "\t") return false;
    idx++;
  }
  return true;
}

function findInlineCodeClose(source, startAfterOpen, tickCount) {
  let i = startAfterOpen;
  while (i < source.length) {
    if (source[i] === "`") {
      let run = 0;
      while (i + run < source.length && source[i + run] === "`") run++;
      if (run === tickCount) return i + run;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function countChar(text, target) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count++;
  }
  return count;
}

function stripTrailingMentionPunctuation(token) {
  let result = token;
  let sawTrailingSlash = false;
  while (result.length > 0) {
    if (result.endsWith("/") || result.endsWith("\\")) {
      sawTrailingSlash = true;
      result = result.slice(0, -1);
      continue;
    }
    if (TRAILING_PUNCT_RE.test(result)) {
      result = result.slice(0, -1);
      continue;
    }
    const last = result[result.length - 1];
    if (last === ")" && countChar(result, ")") > countChar(result, "(")) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(result, "]") > countChar(result, "[")) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(result, "}") > countChar(result, "{")) {
      result = result.slice(0, -1);
      continue;
    }
    break;
  }
  return { cleaned: result, isDirHint: Boolean(result && sawTrailingSlash) };
}

/**
 * 从正文中提取行内工作区文件/目录提及（与后端 `quote_refs::extract_inline_workspace_mentions` 100% 同构）：
 * - 跳过 Markdown 围栏代码块（```...```）与闭合的行内反引号（`...`）；
 * - 仅识别位于文本开头、空白或允许分隔符（`([{\uFF08\u3010，。、；：！？,;:!?`）之后的 `@`，自然排除邮箱；
 * - 支持 `@"path with spaces"` 与 `@relative/path`（剥离末尾句末标点与不配对闭合括号，识别目录尾 `/`）；
 * - 返回按首次出现顺序去重的规范化列表 `[{ path, isDirHint }]`（上限 32）。
 */
export function extractInlineFileMentionPaths(text) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!source || !source.includes("@")) return [];

  const results = [];
  const seenIndex = new Map();
  const record = (rawCandidate, explicitDirHint = false) => {
    const parsed = parseFileMentionPath(rawCandidate);
    if (!parsed.path) return;
    const isDirHint = Boolean(explicitDirHint || parsed.isDirHint);
    if (seenIndex.has(parsed.path)) {
      if (isDirHint) {
        results[seenIndex.get(parsed.path)].isDirHint = true;
      }
      return;
    }
    if (results.length >= MAX_FILE_MENTIONS) return;
    seenIndex.set(parsed.path, results.length);
    results.push({ path: parsed.path, isDirHint });
  };

  let i = 0;
  let atLineStart = true;
  let activeFenceLen = 0;

  while (i < source.length) {
    if (activeFenceLen > 0) {
      if (atLineStart && isFenceClose(source, i, activeFenceLen)) {
        activeFenceLen = 0;
      }
      const nextNl = source.indexOf("\n", i);
      if (nextNl < 0) break;
      i = nextNl + 1;
      atLineStart = true;
      continue;
    }

    if (atLineStart) {
      const fenceLen = parseFenceOpen(source, i);
      if (fenceLen >= 3) {
        activeFenceLen = fenceLen;
        const nextNl = source.indexOf("\n", i);
        if (nextNl < 0) break;
        i = nextNl + 1;
        atLineStart = true;
        continue;
      }
    }

    const ch = source[i];
    if (ch === "\n") {
      i++;
      atLineStart = true;
      continue;
    }
    atLineStart = false;

    if (ch === "`") {
      let tickCount = 0;
      while (i + tickCount < source.length && source[i + tickCount] === "`") tickCount++;
      const closeAfter = findInlineCodeClose(source, i + tickCount, tickCount);
      if (closeAfter > 0) {
        // 检查跳过区间末尾是否刚好结束于换行之后
        atLineStart = source[closeAfter - 1] === "\n";
        i = closeAfter;
        continue;
      }
      i += tickCount;
      continue;
    }

    if (ch === "@") {
      const prevOk = i === 0
        || /\s/.test(source[i - 1])
        || ALLOWED_AT_DELIMITERS.has(source[i - 1]);
      if (!prevOk) {
        i++;
        continue;
      }

      if (i + 1 < source.length && source[i + 1] === '"') {
        let j = i + 2;
        let buf = "";
        let closed = false;
        while (j < source.length && source[j] !== "\n") {
          if (source[j] === "\\" && j + 1 < source.length && (source[j + 1] === '"' || source[j + 1] === "\\")) {
            buf += source[j + 1];
            j += 2;
            continue;
          }
          if (source[j] === '"') {
            closed = true;
            j++;
            break;
          }
          buf += source[j];
          j++;
        }
        if (closed) {
          record(buf);
          i = j;
        } else {
          // 未闭合引号不吞掉同行或下一行合法提及，与后端 quote_refs::extract_inline_workspace_mentions 一致仅跳过当前 `@` 继续扫描。
          i += 1;
        }
        continue;
      }

      let j = i + 1;
      while (j < source.length && !UNQUOTED_TOKEN_STOP_RE.test(source[j])) {
        j++;
      }
      const rawToken = source.slice(i + 1, j);
      const { cleaned, isDirHint } = stripTrailingMentionPunctuation(rawToken);
      if (cleaned) record(cleaned, isDirHint);
      i = j;
      continue;
    }

    i++;
  }

  return results;
}

/**
 * 对同一消息或草稿内的全部文件路径计算最短唯一展示标签（重名消歧）：
 * - 无重名时 `prefix: ""`，仅展示文件名（目录 `base` 末尾带 `/`）；
 * - 存在重名时向左逐级补齐最小差异父目录 `prefix`（如 `"claude_local/"`）。
 * 返回 `Map<path, { prefix, base, fullText }>`。
 */
export function computeFileMentionDisplayMap(paths) {
  const displayMap = new Map();
  if (!Array.isArray(paths) || !paths.length) return displayMap;

  const uniqueByPath = new Map();
  for (const item of paths) {
    const rawPath = typeof item === "string" ? item : item?.path;
    const parsed = parseFileMentionPath(rawPath);
    if (!parsed.path) continue;
    const isDir = typeof item === "object" && item !== null
      ? Boolean(item.isDir === true || item.isDirHint === true || item.kind === "dir" || item.fileKind === "folder" || parsed.isDirHint)
      : parsed.isDirHint;
    const existing = uniqueByPath.get(parsed.path);
    if (existing) {
      existing.isDir = existing.isDir || isDir;
    } else {
      uniqueByPath.set(parsed.path, { path: parsed.path, isDir });
    }
  }

  const items = [...uniqueByPath.values()].map(entry => {
    const parts = entry.path.split("/");
    const rawBase = parts[parts.length - 1] || entry.path;
    const base = entry.isDir ? `${rawBase}/` : rawBase;
    return { path: entry.path, parts, base, depth: 0 };
  });

  const labelFor = item => {
    if (item.depth <= 0) return item.base;
    const start = Math.max(0, item.parts.length - 1 - item.depth);
    const parent = item.parts.slice(start, item.parts.length - 1).join("/");
    return parent ? `${parent}/${item.base}` : item.base;
  };

  // 迭代为仍碰撞且尚有祖先目录段的条目增加 1 级父目录，保证唯一且最小。
  while (true) {
    const groups = new Map();
    for (const item of items) {
      const label = labelFor(item);
      let list = groups.get(label);
      if (!list) {
        list = [];
        groups.set(label, list);
      }
      list.push(item);
    }
    let progressed = false;
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      for (const item of group) {
        if (item.depth < item.parts.length - 1) {
          item.depth += 1;
          progressed = true;
        }
      }
    }
    if (!progressed) break;
  }

  for (const item of items) {
    const start = Math.max(0, item.parts.length - 1 - item.depth);
    const parent = item.depth > 0 ? item.parts.slice(start, item.parts.length - 1).join("/") : "";
    const prefix = parent ? `${parent}/` : "";
    displayMap.set(item.path, {
      prefix,
      base: item.base,
      fullText: `${prefix}${item.base}`
    });
  }
  return displayMap;
}

/**
 * 规整单个文件提及条目（编辑态/草稿态统一结构）。
 */
export function normalizeFileMentionEntry(entry, textLength = null) {
  if (!entry || typeof entry !== "object") return null;
  const parsed = parseFileMentionPath(entry.path);
  if (!parsed.path) return null;
  const isDir = Boolean(
    entry.isDir === true
    || entry.isDirHint === true
    || entry.kind === "dir"
    || entry.fileKind === "folder"
    || parsed.isDirHint
  );
  const basename = parsed.path.split("/").at(-1) || parsed.path;
  const rawName = typeof entry.name === "string"
    ? entry.name.replace(/[\u0000-\u001f\u007f\u200b]+/g, " ").trim().slice(0, 256)
    : "";
  const name = rawName || basename;
  let offset = Number.isFinite(entry._offset) ? Math.floor(entry._offset) : 0;
  if (offset < 0) offset = 0;
  if (Number.isFinite(textLength) && textLength >= 0) {
    offset = Math.min(Math.floor(textLength), offset);
  }
  const hasOrder = Number.isSafeInteger(entry._order) && entry._order >= 0;
  return {
    path: parsed.path,
    name,
    isDir,
    unresolved: entry.unresolved === true,
    _offset: offset,
    ...(hasOrder ? { _order: entry._order } : {})
  };
}

/**
 * 输出提交给后端的严格草稿条目（默认 4 键，含有效非负整数 `_order` 时透传，不含 `unresolved`，避免触发 `queue_input.rs` 白名单校验拒绝）。
 */
export function serializeFileMentionDraftEntry(entry, textLength = null) {
  const normalized = normalizeFileMentionEntry(entry, textLength);
  if (!normalized) return null;
  const hasOrder = Number.isSafeInteger(normalized._order) && normalized._order >= 0;
  return {
    path: normalized.path,
    name: normalized.name,
    isDir: normalized.isDir,
    _offset: normalized._offset,
    ...(hasOrder ? { _order: normalized._order } : {})
  };
}

/**
 * 比较两份文件提及列表是否一致（用于草稿与队列编辑变更检测，忽略瞬态 `unresolved` 字段）。
 */
export function sameFileMentionsList(left, right) {
  const a = Array.isArray(left) ? left : [];
  const b = Array.isArray(right) ? right : [];
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const na = normalizeFileMentionEntry(a[i]);
    const nb = normalizeFileMentionEntry(b[i]);
    if (!na && !nb) continue;
    if (!na || !nb) return false;
    if (na.path !== nb.path || na.name !== nb.name || na.isDir !== nb.isDir || na._offset !== nb._offset) {
      return false;
    }
    if (Number.isSafeInteger(na._order) && Number.isSafeInteger(nb._order) && na._order !== nb._order) {
      return false;
    }
  }
  return true;
}

/**
 * 判断 Codex 原生 `UserInput::Mention` 是否已由消息正文行内 `@path` 呈现（用于气泡与历史编辑去重）：
 * 复用 `normalizeMentionPathForCompare` 统一跨平台与 UNC/盘符大小写，
 * 并显式排除 `desktop-input-files` 等上传暂存目录以防误吞外部上传附件。
 */
export function isMentionOwnedByInlineFileMentions(mentionPath, text, threadCwd = "") {
  const inlineMentions = typeof text === "string"
    ? extractInlineFileMentionPaths(text)
    : (Array.isArray(text)
      ? text.map(item => parseFileMentionPath(typeof item === "string" ? item : item?.path)).filter(item => item.path)
      : []);
  if (!inlineMentions.length) return false;
  const normPath = normalizeMentionPathForCompare(mentionPath);
  if (!normPath) return false;
  if (STAGED_UPLOAD_PATH_RE.test(normPath)) return false;
  const isCaseInsensitive = /^[a-z]:(?:\/|$)/.test(normPath) || normPath.startsWith("//");
  const normCwd = normalizeMentionPathForCompare(threadCwd);
  for (const item of inlineMentions) {
    const rel = item.path;
    if (!rel) continue;
    const cmpRel = isCaseInsensitive ? rel.toLowerCase() : rel;
    if (normCwd) {
      if (normPath === `${normCwd}/${cmpRel}`) return true;
      const suffix = `/${cmpRel}`;
      if (normPath.endsWith(suffix)) {
        const rootPrefix = normPath.slice(0, -suffix.length);
        // 兼容 Git 仓库子目录会话：工作区根可以是当前 cwd 本身或其祖先目录。
        if (rootPrefix && (normCwd === rootPrefix || normCwd.startsWith(`${rootPrefix}/`))) return true;
      }
    } else if (normPath === cmpRel || normPath.endsWith(`/${cmpRel}`)) {
      return true;
    }
  }
  return false;
}
