// 行内 `@` 工作区文件/目录提及的共享纯规则单源模块（零 DOM 副作用）：
// 1. 解析、规范化与序列化规则与后端 `crates/elves-harness/src/quote_refs.rs::extract_inline_workspace_mentions`
//    及 `crates/elves-harness/src/queue_input.rs` 保持严格同构；
// 2. 负责工作区相对路径规范化、Token 格式化、正文行内提取（跳过围栏代码块与行内反引号）、
//    同消息最短唯一展示名消歧、草稿条目规整（含后端严格 4 键序列化）以及 Codex 原生 Mention 去重判定。

import { normalizeAbsoluteMentionPath } from "../../file-reference.js";
import { normalizeMentionPathForCompare, normalizeWorkspaceRelativePath } from "../quotes/model.js";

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
 * 规整跨项目已发送气泡中的绝对文件路径（仅用于气泡芯片重名消歧与 Codex 原生 Mention 去重，绝不用于编辑区提交草稿）。
 * 直接复用 `file-reference.js::normalizeAbsoluteMentionPath` 单源校验，保证与渲染、DOMPurify 和点击绑定口径 100% 一致。
 */
export function normalizeAbsoluteFileMentionPath(raw) {
  return normalizeAbsoluteMentionPath(raw);
}

export function fileMentionDisplayKey(path, projectId = "") {
  const pid = typeof projectId === "string" ? projectId.trim() : "";
  return pid ? `${pid}\0${path}` : path;
}

/**
 * 将规范化路径格式化为纯文本行内提及 Token：
 * 目录末尾附加 `/`，含任意无引号停止符（空白、引号、标点等）时使用 `@"..."` 并转义内部双引号，
 * 与后端 `is_inline_mention_unquoted_stop` / `format_at_token_for_resolved_path` 保持严格同构。
 */
export function formatFileMentionToken(path, isDir = false) {
  const parsed = parseFileMentionPath(path);
  if (!parsed.path) return "";
  const effectiveDir = Boolean(isDir || parsed.isDirHint);
  const displayPath = effectiveDir ? `${parsed.path}/` : parsed.path;
  const stopRe =
    typeof UNQUOTED_TOKEN_STOP_RE !== "undefined"
      ? UNQUOTED_TOKEN_STOP_RE
      : /[\s`<>'",;!?\uFF08\uFF09\u3010\u3011，。、；：！？《》「」『』“”‘’]/;
  // 若规范路径末尾会被无引号尾标点/不配对闭合括号剥离规则改写（如 `docs/item)`、`docs/v1)/`），
  // 强制走 `@"..."` 引号输出，避免成对括号受影响的同时确保前后端扫描跨度 100% 一致。
  const basePath = parsed.path;
  const lastCh = basePath[basePath.length - 1];
  const countOf = ch => basePath.split(ch).length - 1;
  const trimmedByTailRule =
    /[.,;:!?]$/.test(basePath) ||
    (lastCh === ")" && countOf(")") > countOf("(")) ||
    (lastCh === "]" && countOf("]") > countOf("[")) ||
    (lastCh === "}" && countOf("}") > countOf("{"));
  if (stopRe.test(displayPath) || trimmedByTailRule) {
    return `@"${displayPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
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
      const prevOk = i === 0 || /\s/.test(source[i - 1]) || ALLOWED_AT_DELIMITERS.has(source[i - 1]);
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
 * - 同时支持工作区相对路径、跨项目绝对路径（已发送气泡）与带 `projectId`/`projectName` 的跨项目条目（编辑区）；
 * - 无重名时 `prefix: ""`，仅展示文件名（目录 `base` 末尾带 `/`）；
 * - 存在重名时向左逐级补齐最小差异父目录 `prefix`（如 `"claude_local/"`），同相对路径跨不同项目碰撞时前置项目名消歧。
 * 返回 `Map<key, { prefix, base, fullText }>`（同时兼容 `displayMap.get(path)` 与 `displayMap.get(fileMentionDisplayKey(path, projectId))`）。
 */
export function computeFileMentionDisplayMap(paths) {
  const displayMap = new Map();
  if (!Array.isArray(paths) || !paths.length) return displayMap;

  const uniqueByKey = new Map();
  for (const item of paths) {
    const rawPath = typeof item === "string" ? item : item?.path;
    const isDirTail = /[\\/]+$/.test(String(rawPath ?? ""));
    const relParsed = parseFileMentionPath(rawPath);
    const absPath = relParsed.path ? "" : normalizeAbsoluteFileMentionPath(rawPath);
    const normalizedPath = relParsed.path || absPath;
    if (!normalizedPath) continue;
    const isDir =
      typeof item === "object" && item !== null
        ? Boolean(
            item.isDir === true ||
              item.isDirHint === true ||
              item.kind === "dir" ||
              item.fileKind === "folder" ||
              relParsed.isDirHint ||
              isDirTail,
          )
        : Boolean(relParsed.isDirHint || isDirTail);
    const projectId = typeof item === "object" && item !== null && typeof item.projectId === "string" ? item.projectId.trim() : "";
    const projectName = typeof item === "object" && item !== null && typeof item.projectName === "string" ? item.projectName.trim() : "";
    const key = fileMentionDisplayKey(normalizedPath, projectId);
    const existing = uniqueByKey.get(key);
    if (existing) {
      existing.isDir = existing.isDir || isDir;
      if (!existing.projectName && projectName) existing.projectName = projectName;
    } else {
      uniqueByKey.set(key, { key, path: normalizedPath, isDir, projectId, projectName });
    }
  }

  const items = [...uniqueByKey.values()].map(entry => {
    const parts = entry.path.split("/").filter(Boolean);
    const rawBase = parts[parts.length - 1] || entry.path;
    const base = entry.isDir ? `${rawBase}/` : rawBase;
    return { ...entry, parts, base, depth: 0, useProjectPrefix: false };
  });

  const labelFor = item => {
    const start = Math.max(0, item.parts.length - 1 - item.depth);
    const parent = item.depth > 0 ? item.parts.slice(start, item.parts.length - 1).join("/") : "";
    const projLabel = item.useProjectPrefix ? item.projectName || item.projectId : "";
    const prefix = [projLabel, parent].filter(Boolean).join("/");
    return prefix ? `${prefix}/${item.base}` : item.base;
  };

  // 迭代为仍碰撞的条目先补齐祖先目录段，耗尽仍碰撞（如不同项目下同名同相对路径）时启用项目名前缀消歧。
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
      let expandedDir = false;
      for (const item of group) {
        if (item.depth < item.parts.length - 1) {
          item.depth += 1;
          expandedDir = true;
          progressed = true;
        }
      }
      if (!expandedDir) {
        const distinctProjects = new Set(group.map(item => item.projectId || ""));
        if (distinctProjects.size > 1) {
          for (const item of group) {
            if (!item.useProjectPrefix && (item.projectName || item.projectId)) {
              item.useProjectPrefix = true;
              progressed = true;
            }
          }
        }
      }
    }
    if (!progressed) break;
  }

  const pathCounts = new Map();
  for (const item of items) pathCounts.set(item.path, (pathCounts.get(item.path) || 0) + 1);

  for (const item of items) {
    const start = Math.max(0, item.parts.length - 1 - item.depth);
    const parent = item.depth > 0 ? item.parts.slice(start, item.parts.length - 1).join("/") : "";
    const projLabel = item.useProjectPrefix ? item.projectName || item.projectId : "";
    const prefixCore = [projLabel, parent].filter(Boolean).join("/");
    const prefix = prefixCore ? `${prefixCore}/` : "";
    const value = {
      prefix,
      base: item.base,
      fullText: `${prefix}${item.base}`,
    };
    displayMap.set(item.key, value);
    // 兼容按纯 path 查询的既有调用：同一 path 仅出现一次时同时建立 path 索引。
    if (item.key !== item.path && pathCounts.get(item.path) === 1 && !displayMap.has(item.path)) {
      displayMap.set(item.path, value);
    }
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
    entry.isDir === true || entry.isDirHint === true || entry.kind === "dir" || entry.fileKind === "folder" || parsed.isDirHint,
  );
  const basename = parsed.path.split("/").at(-1) || parsed.path;
  const rawName =
    typeof entry.name === "string"
      ? entry.name
          .replace(/[\u0000-\u001f\u007f\u200b]+/g, " ")
          .trim()
          .slice(0, 256)
      : "";
  const name = rawName || basename;
  let offset = Number.isFinite(entry._offset) ? Math.floor(entry._offset) : 0;
  if (offset < 0) offset = 0;
  if (Number.isFinite(textLength) && textLength >= 0) {
    offset = Math.min(Math.floor(textLength), offset);
  }
  const hasOrder = Number.isSafeInteger(entry._order) && entry._order >= 0;
  const rawProjectId = typeof entry.projectId === "string" ? entry.projectId.replace(/[\u0000-\u001f\u007f]+/g, "").trim() : "";
  const projectId = rawProjectId && rawProjectId.length <= 160 ? rawProjectId : "";
  return {
    path: parsed.path,
    name,
    isDir,
    unresolved: entry.unresolved === true,
    ...(projectId ? { projectId } : {}),
    _offset: offset,
    ...(hasOrder ? { _order: entry._order } : {}),
  };
}

/**
 * 输出提交给后端的严格草稿条目（基础 4 键，含有效 `_order` / 来源 `projectId` 时透传，不含 `unresolved`，与 `queue_input.rs` 白名单严格对齐）。
 */
export function serializeFileMentionDraftEntry(entry, textLength = null) {
  const normalized = normalizeFileMentionEntry(entry, textLength);
  if (!normalized) return null;
  const hasOrder = Number.isSafeInteger(normalized._order) && normalized._order >= 0;
  return {
    path: normalized.path,
    name: normalized.name,
    isDir: normalized.isDir,
    ...(normalized.projectId ? { projectId: normalized.projectId } : {}),
    _offset: normalized._offset,
    ...(hasOrder ? { _order: normalized._order } : {}),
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
    if (
      na.path !== nb.path ||
      na.name !== nb.name ||
      na.isDir !== nb.isDir ||
      (na.projectId || "") !== (nb.projectId || "") ||
      na._offset !== nb._offset
    ) {
      return false;
    }
    if (Number.isSafeInteger(na._order) && Number.isSafeInteger(nb._order) && na._order !== nb._order) {
      return false;
    }
  }
  return true;
}

function extractInlineAbsoluteFileMentionPaths(text) {
  const source = String(text ?? "");
  if (!source || !source.includes("@")) return [];
  const results = [];
  const seen = new Set();
  const record = raw => {
    const abs = normalizeAbsoluteFileMentionPath(raw);
    if (!abs || seen.has(abs)) return;
    seen.add(abs);
    results.push(abs);
  };
  let i = 0;
  let inFence = false;
  let fenceLen = 0;
  let atLineStart = true;
  while (i < source.length) {
    if (atLineStart) {
      if (!inFence) {
        const opened = parseFenceOpen(source, i);
        if (opened >= 3) {
          inFence = true;
          fenceLen = opened;
          const nl = source.indexOf("\n", i);
          if (nl < 0) break;
          i = nl + 1;
          atLineStart = true;
          continue;
        }
      } else if (isFenceClose(source, i, fenceLen)) {
        inFence = false;
        fenceLen = 0;
        const nl = source.indexOf("\n", i);
        if (nl < 0) break;
        i = nl + 1;
        atLineStart = true;
        continue;
      }
      if (inFence) {
        const nl = source.indexOf("\n", i);
        if (nl < 0) break;
        i = nl + 1;
        atLineStart = true;
        continue;
      }
    }
    const ch = source[i];
    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }
    atLineStart = false;
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < source.length && source[i + ticks] === "`") ticks++;
      const closeEnd = findInlineCodeClose(source, i + ticks, ticks);
      if (closeEnd > 0) {
        i = closeEnd;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "@" && (i === 0 || /\s/.test(source[i - 1]) || ALLOWED_AT_DELIMITERS.has(source[i - 1]))) {
      if (i + 1 < source.length && source[i + 1] === '"') {
        let j = i + 2,
          buf = "",
          closed = false;
        while (j < source.length && source[j] !== "\n" && source[j] !== "\r") {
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
          i += 1;
        }
        continue;
      }
      let j = i + 1;
      while (j < source.length && !UNQUOTED_TOKEN_STOP_RE.test(source[j])) j++;
      const { cleaned } = stripTrailingMentionPunctuation(source.slice(i + 1, j));
      if (cleaned) record(cleaned);
      i = j;
      continue;
    }
    i++;
  }
  return results;
}

function canonicalAbsoluteMentionCmpKey(path) {
  const norm = normalizeMentionPathForCompare(path);
  if (!norm) return "";
  const wslMnt = /^\/mnt\/([a-z])\/(.*)$/i.exec(norm);
  if (wslMnt) return `${wslMnt[1].toLowerCase()}:/${wslMnt[2].toLowerCase()}`;
  const wslUnc = /^\/\/(?:wsl\.localhost|wsl\$)\/([^/]+)\/(.+)$/i.exec(norm);
  if (wslUnc) return `//wsl/${wslUnc[1].toLowerCase()}/${wslUnc[2]}`;
  return /^[a-z]:\//i.test(norm) || norm.startsWith("//") ? norm.toLowerCase() : norm;
}

/**
 * 判断 Codex 原生 `UserInput::Mention` 是否已由消息正文行内 `@path` 呈现（用于气泡与历史编辑去重）：
 * 同时匹配当前工作区相对路径 `@rel` 与跨项目绝对路径 `@E:/...` / `@/mnt/e/...`（含 Windows 与 WSL 互通归一化），
 * 并显式排除 `desktop-input-files` 等上传暂存目录以防误吞外部上传附件。
 */
export function isMentionOwnedByInlineFileMentions(mentionPath, text, threadCwd = "") {
  const inlineMentions =
    typeof text === "string"
      ? extractInlineFileMentionPaths(text)
      : Array.isArray(text)
        ? text.map(item => parseFileMentionPath(typeof item === "string" ? item : item?.path)).filter(item => item.path)
        : [];
  const inlineAbsoluteMentions = typeof text === "string" ? extractInlineAbsoluteFileMentionPaths(text) : [];
  if (!inlineMentions.length && !inlineAbsoluteMentions.length) return false;
  const normPath = normalizeMentionPathForCompare(mentionPath);
  if (!normPath) return false;
  if (STAGED_UPLOAD_PATH_RE.test(normPath)) return false;
  const mentionAbsKey = canonicalAbsoluteMentionCmpKey(mentionPath);
  if (mentionAbsKey && inlineAbsoluteMentions.some(abs => canonicalAbsoluteMentionCmpKey(abs) === mentionAbsKey)) {
    return true;
  }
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
