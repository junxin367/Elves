/**
 * Elves 架构整改棘轮门禁脚本（ARCH-R00）。
 *
 * 用户与整改执行要求（见 `docs/待跟进/2026-12-11-ARCH-审核整改执行提示词.md` 第 4 节）：
 * 1. 默认执行 `node scripts/check-arch-ratchets.mjs`：逐项输出“当前值 / 基线值 / 结论”，任一项违规以非零码退出；
 * 2. 传入 `--update`：只允许将基线收紧（改小或移除已清零的白名单项）；只要任一项高于基线或新增未登记项，拒绝写入并报错退出；
 * 3. 首次基线必须取 `git archive <commit>` 干净副本的实测值，并在 `scripts/arch-ratchets.json` 中记录对应提交号；
 * 4. 统计口径零外部 npm 依赖，确保在不含 `node_modules` 的干净副本上也能得到完全一致的结果；
 * 5. `rustfmt` 与 `≥500 行生产函数` 在首次基线阶段按干净副本实测封顶并锁定既有清单（目标均为 0），
 *    待对应整改项（ARCH-R08 / ARCH-R06）清零后经 `--update` 永久锁死为 0；
 * 6. 后台调用 `cargo fmt` 严格复用 `scripts/hidden-process.mjs`（满足 `AGENTS.md` 无窗口启动与 `command_policy.rs` 门禁）。
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnHiddenSync } from "./hidden-process.mjs";
import {
  collectDirectInternalKeyAccess,
  collectExportedLetNames,
  collectImportFallbackChecks,
  collectLegacyWindowStateFields,
  collectRetirementDeadlines,
  collectRustProductionTestCfgForks,
  loadInternalKeyDefinitions,
  parseInternalKeyDefinitions,
} from "./arch-ratchets-r14.mjs";
import { DUPLICATION_SCOPES, parseJscpdScriptArgs, resolveJscpdEntry, runDuplicationCheck } from "./arch-ratchets-r23.mjs";
import {
  HEAVY_MOCK_OVERRIDE_MIN_LINES,
  HEAVY_MOCK_OVERRIDE_MIN_PROPS,
  TOP10_INLINE_MOCK_MODULES,
  countHeavyMockOverridesInSource,
  countInlineMocksInSource,
  loadModuleRegistryAliases,
  measureFrontendTestInlineMocks,
  normalizeInlineMockModuleKey,
  resolveMockOverrideModuleKey,
} from "./arch-ratchets-r30.mjs";
import { runDuplicateLockCheck } from "./arch-ratchets-r32.mjs";

export {
  collectDirectInternalKeyAccess,
  collectExportedLetNames,
  collectImportFallbackChecks,
  collectLegacyWindowStateFields,
  collectRetirementDeadlines,
  collectRustProductionTestCfgForks,
  loadInternalKeyDefinitions,
  parseInternalKeyDefinitions,
} from "./arch-ratchets-r14.mjs";
export { DUPLICATION_SCOPES, parseJscpdScriptArgs, resolveJscpdEntry, runDuplicationCheck } from "./arch-ratchets-r23.mjs";
export {
  HEAVY_MOCK_OVERRIDE_MIN_LINES,
  HEAVY_MOCK_OVERRIDE_MIN_PROPS,
  TOP10_INLINE_MOCK_MODULES,
  countHeavyMockOverridesInSource,
  countInlineMocksInSource,
  loadModuleRegistryAliases,
  measureFrontendTestInlineMocks,
  normalizeInlineMockModuleKey,
  resolveMockOverrideModuleKey,
} from "./arch-ratchets-r30.mjs";
export { parseAstGrepScanOutput, resolveAstGrepEntry, runDuplicateLockCheck } from "./arch-ratchets-r32.mjs";

export const DEFAULT_BASELINE_REL_PATH = "scripts/arch-ratchets.json";
export const MODULEPRELOAD_START_MARKER = "<!-- @harness-modulepreload:start -->";
export const MODULEPRELOAD_END_MARKER = "<!-- @harness-modulepreload:end -->";
export const RUNTIME_CONTEXTS_REL_PATH = "crates/elves-harness/src/runtime_contexts.rs";
export const ELVES_DATA_STORAGE_REL_PATH = "crates/elves-data/src/storage.rs";
export const ELVES_DATA_EXEMPT_OPEN_FNS = new Set(["open_readonly_sqlite", "open_readwrite_sqlite"]);

export const DEFAULT_LARGE_FRONTEND_FILES = Object.freeze([
  "assets/harness/core/object-capabilities.js",
  "assets/harness/features/conversation/conversation-pane.js",
  "assets/harness/features/conversation/session-reader.js",
  "assets/harness/features/conversation/user-message-nav.js",
]);

const INTERNAL_KEY_LITERAL_RE = /^_[A-Za-z][A-Za-z0-9]+$/;
const EMBEDDED_INTERNAL_KEY_RE = /"(_[A-Za-z][A-Za-z0-9]+)"/g;
const ERROR_TEXT_IDENT_RE = /^(?:(?:[A-Za-z0-9_]*_)?(?:err|error|message|msg|text|detail)|e)$/;
const ERROR_TEXT_CHAIN_METHODS = new Set(["to_string", "to_lowercase", "to_ascii_lowercase", "as_str"]);
const RUST_SKIP_STATEMENT_KEYWORDS = new Set(["let", "const", "static", "type", "use"]);

const JS_CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const JS_REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "instanceof",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "export",
  "default",
]);
const JS_REGEX_PREV_PUNCT = new Set([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "==",
  "===",
  "!",
  "!=",
  "!==",
  "&",
  "|",
  "?",
  "+",
  "-",
  "*",
  "%",
  "^",
  "~",
  "<",
  ">",
  "\n",
  "...",
  "control)",
  "=>",
]);

// ============================================================================
// 通用文件与路径工具
// ============================================================================

export function normalizeRelPath(relPath) {
  return String(relPath || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function walkFiles(dir, predicate, ignoredDirNames = new Set(["node_modules", "target", ".git", "__pycache__"])) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && ignoredDirNames.has(entry.name)) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && predicate(fullPath)) {
        out.push(fullPath);
      }
    }
  }
  return out.sort(compareAscii);
}

export function countFileLines(content) {
  const text = String(content || "");
  if (text.length === 0) return 0;
  const parts = text.split(/\r?\n/);
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

export function isRustProductionFile(relPath) {
  const rel = normalizeRelPath(relPath);
  if (!/^crates\/[^/]+\/src\/.+\.rs$/.test(rel)) return false;
  if (rel.includes("/tests/")) return false;
  const base = rel.split("/").pop();
  if (base === "tests.rs" || base.endsWith("_tests.rs") || base === "test_support.rs") {
    return false;
  }
  return true;
}

function collectRustProductionFiles(repoRoot) {
  const cratesDir = join(repoRoot, "crates");
  if (!existsSync(cratesDir)) return [];
  const files = [];
  for (const entry of readdirSync(cratesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const srcDir = join(cratesDir, entry.name, "src");
    if (!existsSync(srcDir)) continue;
    for (const absPath of walkFiles(srcDir, p => p.endsWith(".rs"))) {
      const rel = normalizeRelPath(relative(repoRoot, absPath));
      if (isRustProductionFile(rel)) {
        files.push({ absPath, relPath: rel });
      }
    }
  }
  return files.sort((a, b) => compareAscii(a.relPath, b.relPath));
}

// ============================================================================
// Rust 词法分析器与 #[cfg(test)] 生产代码提取
// ============================================================================

function isRustIdentStart(ch) {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isRustIdentCont(ch) {
  return isRustIdentStart(ch) || (ch >= "0" && ch <= "9");
}

/**
 * Rust 词法分析器：精确剥离行注释与可嵌套块注释，完整保留字符串/原始字符串/字节字符串/
 * 字符字面量/生命周期与准确 1-based 行号，避免注释或字符串内容干扰结构统计。
 */
export function tokenizeRust(source) {
  const src = String(source || "");
  const n = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let col = 1;

  function advance(count = 1) {
    for (let k = 0; k < count && i < n; k++) {
      if (src[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  }

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // 行注释 // ...
    if (ch === "/" && next === "/") {
      advance(2);
      while (i < n && src[i] !== "\n") advance();
      continue;
    }

    // 可嵌套块注释 /* ... */
    if (ch === "/" && next === "*") {
      let depth = 1;
      advance(2);
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth++;
          advance(2);
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth--;
          advance(2);
        } else {
          advance();
        }
      }
      continue;
    }

    const start = i;
    const startLine = line;
    const startCol = col;

    // 原始字符串 r"..." / r#"..."# / br#"..."# / cr#"..."#
    let rawPrefixLen = 0;
    if (ch === "r" && (next === '"' || next === "#")) {
      rawPrefixLen = 1;
    } else if ((ch === "b" || ch === "c") && next === "r" && (src[i + 2] === '"' || src[i + 2] === "#")) {
      rawPrefixLen = 2;
    }
    if (rawPrefixLen > 0) {
      let j = i + rawPrefixLen;
      let hashes = 0;
      while (j < n && src[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && src[j] === '"') {
        advance(j - i + 1);
        const contentStart = i;
        while (i < n) {
          if (src[i] === '"') {
            let matched = 0;
            while (matched < hashes && src[i + 1 + matched] === "#") matched++;
            if (matched === hashes) {
              const value = src.slice(contentStart, i);
              advance(1 + hashes);
              tokens.push({
                kind: "string",
                raw: src.slice(start, i),
                value,
                start,
                end: i,
                line: startLine,
                col: startCol,
                endLine: line,
              });
              break;
            }
          }
          advance();
        }
        continue;
      }
    }

    // 普通 / 字节 / C 字符串
    let strPrefixLen = 0;
    if (ch === '"') strPrefixLen = 1;
    else if ((ch === "b" || ch === "c") && next === '"') strPrefixLen = 2;
    if (strPrefixLen > 0) {
      advance(strPrefixLen);
      const contentStart = i;
      while (i < n) {
        if (src[i] === "\\") {
          advance(2);
          continue;
        }
        if (src[i] === '"') {
          const value = src.slice(contentStart, i);
          advance();
          tokens.push({
            kind: "string",
            raw: src.slice(start, i),
            value,
            start,
            end: i,
            line: startLine,
            col: startCol,
            endLine: line,
          });
          break;
        }
        advance();
      }
      continue;
    }

    // 字符字面量 vs 生命周期（避免误把 'static / 'a 当字符字面量）
    let charPrefixLen = 0;
    if (ch === "'") charPrefixLen = 1;
    else if (ch === "b" && next === "'") charPrefixLen = 2;
    if (charPrefixLen > 0) {
      const q = i + charPrefixLen - 1;
      if (q + 1 < n && src[q + 1] === "\\") {
        let j = q + 2;
        while (j < n && src[j] !== "'" && src[j] !== "\n") {
          j += src[j] === "\\" ? 2 : 1;
        }
        if (j < n && src[j] === "'") {
          advance(j - i + 1);
          tokens.push({ kind: "char", raw: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
          continue;
        }
      } else if (q + 1 < n && src[q + 1] !== "\n") {
        const cp = src.codePointAt(q + 1);
        const charLen = cp !== undefined && cp > 0xffff ? 2 : 1;
        if (q + 1 + charLen < n && src[q + 1 + charLen] === "'") {
          advance(charPrefixLen + charLen + 1);
          tokens.push({ kind: "char", raw: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
          continue;
        }
      }
      if (charPrefixLen === 1 && q + 1 < n && isRustIdentStart(src[q + 1])) {
        advance(2);
        while (i < n && isRustIdentCont(src[i])) advance();
        tokens.push({ kind: "lifetime", text: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
        continue;
      }
    }

    // r#raw_ident 或普通标识符
    if (ch === "r" && next === "#" && i + 2 < n && isRustIdentStart(src[i + 2])) {
      advance(3);
      while (i < n && isRustIdentCont(src[i])) advance();
      tokens.push({ kind: "ident", text: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
      continue;
    }
    if (isRustIdentStart(ch)) {
      advance();
      while (i < n && isRustIdentCont(src[i])) advance();
      tokens.push({ kind: "ident", text: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
      continue;
    }

    // 数字字面量
    if (ch >= "0" && ch <= "9") {
      advance();
      while (i < n && (isRustIdentCont(src[i]) || src[i] === ".")) advance();
      tokens.push({ kind: "number", text: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
      continue;
    }

    // 常见多字符标点（不合并 >>，确保嵌套泛型 Vec<Option<T>> 的尖括号配对正确）
    if (
      (ch === ":" && next === ":") ||
      (ch === "-" && next === ">") ||
      (ch === "=" && next === ">") ||
      (ch === "<" && next === "=") ||
      (ch === ">" && next === "=")
    ) {
      advance(2);
      tokens.push({ kind: "punct", text: src.slice(start, i), start, end: i, line: startLine, col: startCol, endLine: line });
      continue;
    }

    advance();
    tokens.push({ kind: "punct", text: ch, start, end: i, line: startLine, col: startCol, endLine: line });
  }

  return tokens;
}

function isRustOuterAttr(tokens, idx) {
  return tokens[idx]?.kind === "punct" && tokens[idx].text === "#" && tokens[idx + 1]?.kind === "punct" && tokens[idx + 1].text === "[";
}

function findMatchingToken(tokens, openIdx, openText, closeText) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct" && t.text === openText) depth++;
    else if (t.kind === "punct" && t.text === closeText) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function matchCfgTestAttribute(tokens, hashIdx) {
  if (!isRustOuterAttr(tokens, hashIdx)) return { matched: false, endIdx: hashIdx };
  const closeBracket = findMatchingToken(tokens, hashIdx + 1, "[", "]");
  const inner = tokens.slice(hashIdx + 2, closeBracket).map(t => t.text || t.raw);
  const matched = inner.length === 4 && inner[0] === "cfg" && inner[1] === "(" && inner[2] === "test" && inner[3] === ")";
  return { matched, endIdx: closeBracket };
}

function consumeRustAnnotatedConstruct(tokens, startIdx) {
  let idx = startIdx;
  while (idx < tokens.length && isRustOuterAttr(tokens, idx)) {
    idx = findMatchingToken(tokens, idx + 1, "[", "]") + 1;
  }
  if (idx >= tokens.length) return idx - 1;

  const first = tokens[idx];
  const firstText = first.kind === "ident" ? first.text : "";

  // let / const / static / type / use 语句消耗至顶层分号
  if (RUST_SKIP_STATEMENT_KEYWORDS.has(firstText)) {
    let p = 0;
    let b = 0;
    let c = 0;
    for (let i = idx; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== "punct") continue;
      if (t.text === "(") p++;
      else if (t.text === ")") p--;
      else if (t.text === "[") b++;
      else if (t.text === "]") b--;
      else if (t.text === "{") c++;
      else if (t.text === "}") c--;
      else if (t.text === ";" && p === 0 && b === 0 && c === 0) return i;
    }
    return tokens.length - 1;
  }

  // if ... { ... } (else if ... { ... })* (else { ... })?
  if (firstText === "if") {
    let i = idx;
    while (i < tokens.length) {
      let p = 0;
      let b = 0;
      while (i < tokens.length) {
        const t = tokens[i];
        if (t.kind === "punct") {
          if (t.text === "(") p++;
          else if (t.text === ")") p--;
          else if (t.text === "[") b++;
          else if (t.text === "]") b--;
          else if (t.text === "{" && p === 0 && b === 0) break;
        }
        i++;
      }
      if (i >= tokens.length) return tokens.length - 1;
      i = findMatchingToken(tokens, i, "{", "}");
      if (tokens[i + 1]?.kind === "ident" && tokens[i + 1].text === "else") {
        i += 2;
        if (tokens[i]?.kind === "ident" && tokens[i].text === "if") continue;
        if (tokens[i]?.kind === "punct" && tokens[i].text === "{") {
          return findMatchingToken(tokens, i, "{", "}");
        }
      }
      return i;
    }
  }

  // 一般项 / 结构体字段 / 块（跟踪泛型尖括号，避免 HashMap<K, V> 内的逗号提前截断字段）
  let p = 0;
  let b = 0;
  let c = 0;
  let angle = 0;
  for (let i = idx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "punct") continue;
    if (t.text === "(") p++;
    else if (t.text === ")") {
      if (p > 0) p--;
      else return i - 1;
    } else if (t.text === "[") b++;
    else if (t.text === "]") {
      if (b > 0) b--;
      else return i - 1;
    } else if (t.text === "<" && p === 0 && b === 0 && c === 0) {
      angle++;
    } else if (t.text === ">" && p === 0 && b === 0 && c === 0 && angle > 0) {
      angle--;
    } else if (t.text === "{") {
      if (p === 0 && b === 0 && c === 0) {
        return findMatchingToken(tokens, i, "{", "}");
      }
      c++;
    } else if (t.text === "}") {
      if (c > 0) c--;
      else return i - 1;
    } else if (t.text === ";" && p === 0 && b === 0 && c === 0) {
      return i;
    } else if (t.text === "," && p === 0 && b === 0 && c === 0 && angle === 0) {
      return i;
    }
  }
  return tokens.length - 1;
}

/**
 * 剥离全部 `#[cfg(test)]` 修饰的模块、函数、字段与语句，仅保留生产代码 token 流。
 */
export function filterRustCfgTestTokens(tokens) {
  const kept = [];
  for (let i = 0; i < tokens.length; i++) {
    const check = matchCfgTestAttribute(tokens, i);
    if (check.matched) {
      i = consumeRustAnnotatedConstruct(tokens, check.endIdx + 1);
      continue;
    }
    kept.push(tokens[i]);
  }
  return kept;
}

export function stripRustProductionTokens(source) {
  return filterRustCfgTestTokens(tokenizeRust(source));
}

// ============================================================================
// Rust 各项指标分析函数
// ============================================================================

/**
 * 统计每个 Rust 生产函数的起止行与行数（从 `fn` 所在行到匹配闭合 `}` 所在行，含两端）。
 * 在 rustfmt 格式下等价于“从 `fn` 所在行到同缩进的闭合 `}` 行”，且不受注释或字符串内 `}` 干扰。
 */
export function measureRustFunctions(tokens) {
  const functions = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "ident" || tok.text !== "fn") continue;
    const nameTok = tokens[i + 1];
    if (!nameTok || nameTok.kind !== "ident") continue;

    let j = i + 2;
    let paren = 0;
    let bracket = 0;
    let bodyOpen = -1;
    while (j < tokens.length) {
      const cur = tokens[j];
      if (cur.kind === "punct") {
        if (cur.text === "(") paren++;
        else if (cur.text === ")" && paren > 0) paren--;
        else if (cur.text === "[") bracket++;
        else if (cur.text === "]" && bracket > 0) bracket--;
        else if (cur.text === ";" && paren === 0 && bracket === 0) {
          bodyOpen = -1;
          break;
        } else if (cur.text === "{" && paren === 0 && bracket === 0) {
          bodyOpen = j;
          break;
        }
      }
      j++;
    }
    if (bodyOpen === -1) continue;
    const bodyClose = findMatchingToken(tokens, bodyOpen, "{", "}");
    const startLine = tok.line;
    const endLine = tokens[bodyClose].line;
    functions.push({
      name: nameTok.text,
      startLine,
      endLine,
      lines: endLine - startLine + 1,
    });
  }
  return functions;
}

/**
 * 统计 Rust 生产代码中匹配 `"_[A-Za-z][A-Za-z0-9]+"` 的内部键字面量（排除 `"_meta"`）。
 */
export function collectInternalUnderscoreKeys(tokens, fileRel = "") {
  const counts = new Map();
  const firstLocation = new Map();
  const record = (key, line) => {
    if (key === "_meta") return;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (!firstLocation.has(key)) {
      firstLocation.set(key, fileRel ? `${fileRel}:${line}` : `:${line}`);
    }
  };
  for (const tok of tokens) {
    if (tok.kind !== "string") continue;
    if (INTERNAL_KEY_LITERAL_RE.test(tok.value)) {
      record(tok.value, tok.line);
    } else {
      for (const match of tok.value.matchAll(EMBEDDED_INTERNAL_KEY_RE)) {
        record(match[1], tok.line);
      }
    }
  }
  return { counts, firstLocation };
}

/**
 * 统计 Rust 生产代码中 `as_object_mut()` / `as_array_mut()` 后接 `.unwrap(...)` / `.expect(...)`（天然支持跨行）。
 */
export function countMutUnwrapOrExpect(tokens) {
  const hits = [];
  for (let i = 0; i + 5 < tokens.length; i++) {
    if (
      tokens[i].kind === "ident" &&
      (tokens[i].text === "as_object_mut" || tokens[i].text === "as_array_mut") &&
      tokens[i + 1].kind === "punct" &&
      tokens[i + 1].text === "(" &&
      tokens[i + 2].kind === "punct" &&
      tokens[i + 2].text === ")" &&
      tokens[i + 3].kind === "punct" &&
      tokens[i + 3].text === "." &&
      tokens[i + 4].kind === "ident" &&
      (tokens[i + 4].text === "unwrap" || tokens[i + 4].text === "expect") &&
      tokens[i + 5].kind === "punct" &&
      tokens[i + 5].text === "("
    ) {
      hits.push({
        line: tokens[i].line,
        expr: `${tokens[i].text}().${tokens[i + 4].text}(...)`,
      });
    }
  }
  return hits;
}

/**
 * 统计 Rust 生产代码中错误文本子串判断：
 * `err`/`error`/`e`/`message`/`msg`/`text`/`detail`（含 `*_err`/`*_message` 等后缀形式，
 * 可选链式接 `.to_string()`/`.to_lowercase()`/`.to_ascii_lowercase()`/`.as_str()`）后接 `.contains("...")`（天然支持跨行）。
 */
export function collectErrorTextSubstringChecks(tokens) {
  const hits = [];
  for (let i = 0; i + 3 < tokens.length; i++) {
    if (tokens[i].kind !== "ident" || !ERROR_TEXT_IDENT_RE.test(tokens[i].text)) continue;
    let j = i + 1;
    while (
      j + 3 < tokens.length &&
      tokens[j].kind === "punct" &&
      tokens[j].text === "." &&
      tokens[j + 1].kind === "ident" &&
      ERROR_TEXT_CHAIN_METHODS.has(tokens[j + 1].text) &&
      tokens[j + 2].kind === "punct" &&
      tokens[j + 2].text === "(" &&
      tokens[j + 3].kind === "punct" &&
      tokens[j + 3].text === ")"
    ) {
      j += 4;
    }
    if (
      j + 3 < tokens.length &&
      tokens[j].kind === "punct" &&
      tokens[j].text === "." &&
      tokens[j + 1].kind === "ident" &&
      tokens[j + 1].text === "contains" &&
      tokens[j + 2].kind === "punct" &&
      tokens[j + 2].text === "(" &&
      tokens[j + 3].kind === "string"
    ) {
      hits.push({
        line: tokens[i].line,
        ident: tokens[i].text,
        needle: tokens[j + 3].value,
      });
    }
  }
  return hits;
}

/**
 * 统计 `crates/elves-data/src` 生产代码中的 `Connection::open*`，仅豁免 `storage.rs` 的统一封装函数。
 */
export function countElvesDataDirectSqliteOpens(tokens, fileRel) {
  const rel = normalizeRelPath(fileRel);
  if (!rel.startsWith("crates/elves-data/src/")) return [];

  const exemptRanges = [];
  if (rel === ELVES_DATA_STORAGE_REL_PATH) {
    for (const fn of measureRustFunctions(tokens)) {
      if (ELVES_DATA_EXEMPT_OPEN_FNS.has(fn.name)) {
        exemptRanges.push([fn.startLine, fn.endLine]);
      }
    }
  }

  const hits = [];
  for (let i = 0; i + 3 < tokens.length; i++) {
    if (
      tokens[i].kind === "ident" &&
      tokens[i].text === "Connection" &&
      tokens[i + 1].kind === "punct" &&
      tokens[i + 1].text === "::" &&
      tokens[i + 2].kind === "ident" &&
      tokens[i + 2].text.startsWith("open") &&
      tokens[i + 3].kind === "punct" &&
      tokens[i + 3].text === "("
    ) {
      const ln = tokens[i].line;
      const isExempt = exemptRanges.some(([start, end]) => ln >= start && ln <= end);
      if (!isExempt) {
        hits.push({ line: ln, call: `Connection::${tokens[i + 2].text}` });
      }
    }
  }
  return hits;
}

/**
 * 统计 `runtime_contexts.rs` 结构体中生产 `pub(crate)` 字段数（排除 `#[cfg(test)]` 字段、struct 声明及 impl 方法）。
 */
export function countRuntimeContextPubCrateFields(source) {
  const tokens = stripRustProductionTokens(source);
  const byStruct = {};
  let total = 0;

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== "ident" || tokens[i].text !== "struct") continue;
    const nameTok = tokens[i + 1];
    if (!nameTok || nameTok.kind !== "ident") continue;

    let j = i + 2;
    while (j < tokens.length && tokens[j].text !== "{" && tokens[j].text !== ";") j++;
    if (tokens[j]?.text !== "{") continue;

    const closeIdx = findMatchingToken(tokens, j, "{", "}");
    let count = 0;
    let braceDepth = 0;
    for (let k = j + 1; k < closeIdx; k++) {
      const t = tokens[k];
      if (t.kind === "punct" && t.text === "{") {
        braceDepth++;
        continue;
      }
      if (t.kind === "punct" && t.text === "}") {
        braceDepth--;
        continue;
      }
      if (braceDepth !== 0) continue;
      if (
        t.kind === "ident" &&
        t.text === "pub" &&
        tokens[k + 1]?.text === "(" &&
        tokens[k + 2]?.kind === "ident" &&
        tokens[k + 2].text === "crate" &&
        tokens[k + 3]?.text === ")" &&
        tokens[k + 4]?.kind === "ident" &&
        tokens[k + 5]?.text === ":"
      ) {
        count++;
      }
    }
    byStruct[nameTok.text] = count;
    total += count;
    i = closeIdx;
  }

  return { total, byStruct };
}

function normalizeCargoFmtOutputPath(rawLine, repoRoot) {
  let cleaned = String(rawLine || "").trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("Diff in ")) {
    const match = /^Diff in (.+?)(?::\d+:)?$/.exec(cleaned);
    if (match) cleaned = match[1].trim();
  }
  cleaned = cleaned.replace(/^\\\\\?\\/, "");
  const absRoot = resolve(repoRoot);
  const absFile = resolve(absRoot, cleaned);
  const relRaw =
    process.platform === "win32" && absRoot.slice(0, 2).toLowerCase() === absFile.slice(0, 2).toLowerCase()
      ? relative(absRoot, absRoot.slice(0, 2) + absFile.slice(2))
      : relative(absRoot, absFile);
  return normalizeRelPath(relRaw);
}

/**
 * 运行 `cargo fmt --all -- --check -l`（通过 hidden-process.mjs 无窗口执行）。
 */
export function runRustfmtCheck(repoRoot, options = {}) {
  if (typeof options.rustfmtRunner === "function") {
    return options.rustfmtRunner(repoRoot);
  }
  const manifestPath = join(repoRoot, "Cargo.toml");
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      toolError: `未找到 Cargo.toml：${manifestPath}`,
      unformattedFiles: [],
    };
  }
  const cargoBin = options.cargoBin || "cargo";
  const res = spawnHiddenSync(cargoBin, ["fmt", "--all", "--manifest-path", manifestPath, "--", "--check", "-l"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) {
    return {
      ok: false,
      toolError: `执行 cargo fmt 失败：${res.error.message}`,
      unformattedFiles: [],
    };
  }
  const stdout = String(res.stdout || "");
  const stderr = String(res.stderr || "");
  const fileSet = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const rel = normalizeCargoFmtOutputPath(line, repoRoot);
    if (rel && rel.endsWith(".rs")) fileSet.add(rel);
  }
  const unformattedFiles = [...fileSet].sort(compareAscii);

  if (res.status !== 0 && (unformattedFiles.length === 0 || /^\s*error(?:\[[^\]]+\])?:/im.test(stderr))) {
    return {
      ok: false,
      toolError: (stderr || stdout || `cargo fmt 异常退出（exit=${res.status}）`).trim(),
      unformattedFiles,
    };
  }

  return {
    ok: res.status === 0 && unformattedFiles.length === 0,
    toolError: null,
    unformattedFiles,
  };
}

const BIOME_PLATFORM_BINARIES = Object.freeze({
  win32: {
    x64: "@biomejs/cli-win32-x64/biome.exe",
    arm64: "@biomejs/cli-win32-arm64/biome.exe",
  },
  darwin: {
    x64: "@biomejs/cli-darwin-x64/biome",
    arm64: "@biomejs/cli-darwin-arm64/biome",
  },
  linux: {
    x64: "@biomejs/cli-linux-x64/biome",
    arm64: "@biomejs/cli-linux-arm64/biome",
  },
});

export function resolveBiomeBinary(repoRoot, options = {}) {
  if (options.biomeBin) return options.biomeBin;
  const relPkg = BIOME_PLATFORM_BINARIES[process.platform]?.[process.arch];
  const candidateRoots = [resolve(repoRoot), resolve(import.meta.dirname, "..")];
  if (relPkg) {
    for (const rootDir of candidateRoots) {
      const candidate = join(rootDir, "apps/elves-management/node_modules", relPkg);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * 运行与 `npm --prefix apps/elves-management run format:check` 相同范围的 `biome ci` 检查（ARCH-R18），
 * 直接调用平台原生 Biome 二进制并走 `spawnHiddenSync` 无窗口执行，不自写任何格式判定逻辑。
 */
export function runFrontendFormatCheck(repoRoot, options = {}) {
  if (typeof options.frontendFormatRunner === "function") {
    return options.frontendFormatRunner(repoRoot);
  }
  const biomeConfigPath = join(repoRoot, "biome.json");
  if (!existsSync(biomeConfigPath)) {
    return {
      ok: false,
      toolError: `未找到 biome.json：${biomeConfigPath}`,
      unformattedFiles: [],
    };
  }
  const biomeBin = resolveBiomeBinary(repoRoot, options);
  if (!biomeBin) {
    return {
      ok: false,
      toolError: "未找到 Biome 可执行文件（请先执行 npm --prefix apps/elves-management ci）",
      unformattedFiles: [],
    };
  }
  const res = spawnHiddenSync(
    biomeBin,
    ["ci", "--colors=off", "--reporter=json", "--max-diagnostics=none", "--no-errors-on-unmatched", "assets/harness", "scripts"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (res.error) {
    return {
      ok: false,
      toolError: `执行 biome ci 失败：${res.error.message}`,
      unformattedFiles: [],
    };
  }
  const stdout = String(res.stdout || "").trim();
  const stderr = String(res.stderr || "").trim();
  let parsed = null;
  if (stdout) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || !Array.isArray(parsed.diagnostics)) {
    if (res.status === 0) {
      return { ok: true, toolError: null, unformattedFiles: [] };
    }
    return {
      ok: false,
      toolError: (stderr || stdout || `biome ci 异常退出（exit=${res.status}）`).trim(),
      unformattedFiles: [],
    };
  }

  const fileSet = new Set();
  const toolErrors = [];
  for (const diag of parsed.diagnostics) {
    const rel = diag?.location?.path ? normalizeRelPath(diag.location.path) : "";
    if (diag?.category === "format" && rel) {
      fileSet.add(rel);
    } else if (diag?.severity === "error" || diag?.severity === "fatal") {
      toolErrors.push(`${rel ? `${rel}: ` : ""}${diag?.message || diag?.category || "biome 报错"}`);
    }
  }
  const unformattedFiles = [...fileSet].sort(compareAscii);
  if (toolErrors.length > 0) {
    return {
      ok: false,
      toolError: toolErrors.slice(0, 5).join("；"),
      unformattedFiles,
    };
  }
  if (res.status !== 0 && unformattedFiles.length === 0) {
    return {
      ok: false,
      toolError: (stderr || stdout || `biome ci 异常退出（exit=${res.status}）`).trim(),
      unformattedFiles: [],
    };
  }
  return {
    ok: res.status === 0 && unformattedFiles.length === 0,
    toolError: null,
    unformattedFiles,
  };
}

// ============================================================================
// 零依赖 JS 词法分析器（支持注释、正则、模板插值）与前端/测试指标
// ============================================================================

function hasValidJsRegexEndOnLine(src, slashIdx) {
  const n = src.length;
  let j = slashIdx + 1;
  let inClass = false;
  while (j < n) {
    const c = src[j];
    if (c === "\n" || c === "\r") return false;
    if (c === "\\" && j + 1 < n) {
      if (src[j + 1] === "\n" || src[j + 1] === "\r") return false;
      j += 2;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/" && !inClass) {
      if (src[j + 1] === "/" || src[j + 1] === "*") return false;
      return true;
    }
    j++;
  }
  return false;
}

/**
 * 零依赖 JS/ESM 词法分析器：正确剥离单行/块级注释，区分正则字面量与除法，
 * 并将模板字符串拆为 `template_head` / `template_middle` / `template_tail` 或 `template_full` token，
 * 使跨行 `export let` 与测试 AST 路径解析无需依赖外部 npm 包即可与 TypeScript AST 完全一致。
 */
export function tokenizeJs(source) {
  const src = String(source || "");
  const n = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let lastToken = "\n";
  let seenNewline = false;
  const parenStack = [];
  const templateBraceStack = [];

  function advance(count = 1) {
    for (let k = 0; k < count && i < n; k++) {
      if (src[i] === "\n") line++;
      i++;
    }
  }

  function readTemplatePart(isHead) {
    const startLine = line;
    let value = "";
    while (i < n) {
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        const nextCh = src[i + 1];
        if (nextCh === "n") value += "\n";
        else if (nextCh === "r") value += "\r";
        else if (nextCh === "t") value += "\t";
        else value += nextCh;
        advance(2);
        continue;
      }
      if (c === "`") {
        advance();
        tokens.push({
          kind: isHead ? "template_full" : "template_tail",
          value,
          line: startLine,
        });
        lastToken = "string";
        seenNewline = false;
        return;
      }
      if (c === "$" && src[i + 1] === "{") {
        advance(2);
        tokens.push({
          kind: isHead ? "template_head" : "template_middle",
          value,
          line: startLine,
        });
        templateBraceStack.push(1);
        lastToken = "{";
        seenNewline = false;
        return;
      }
      value += c;
      advance();
    }
  }

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === " " || ch === "\t" || ch === "\r") {
      advance();
      continue;
    }
    if (ch === "\n") {
      seenNewline = true;
      advance();
      continue;
    }

    // 行注释
    if (ch === "/" && next === "/") {
      advance(2);
      while (i < n && src[i] !== "\n") advance();
      continue;
    }
    // 块注释
    if (ch === "/" && next === "*") {
      advance(2);
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") seenNewline = true;
        advance();
      }
      if (i < n) advance(2);
      continue;
    }

    const startLine = line;

    // 字符串
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance();
      let value = "";
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          const esc = src[i + 1];
          if (esc === "n") value += "\n";
          else if (esc === "r") value += "\r";
          else if (esc === "t") value += "\t";
          else value += esc;
          advance(2);
          continue;
        }
        if (c === quote) {
          advance();
          break;
        }
        value += c;
        advance();
      }
      tokens.push({ kind: "string", value, line: startLine });
      lastToken = "string";
      seenNewline = false;
      continue;
    }

    // 模板字符串
    if (ch === "`") {
      advance();
      readTemplatePart(true);
      continue;
    }

    // 正则字面量
    if (ch === "/") {
      const isRegex =
        JS_REGEX_PREV_PUNCT.has(lastToken) ||
        JS_REGEX_PREV_KEYWORDS.has(lastToken) ||
        (seenNewline && lastToken !== "." && hasValidJsRegexEndOnLine(src, i)) ||
        (lastToken === "}" && hasValidJsRegexEndOnLine(src, i));
      if (isRegex) {
        advance();
        let inClass = false;
        while (i < n) {
          const c = src[i];
          if (c === "\\" && i + 1 < n) {
            advance(2);
            continue;
          }
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            advance();
            while (i < n && /[a-z]/i.test(src[i])) advance();
            break;
          } else if (c === "\n") {
            advance();
            break;
          }
          advance();
        }
        tokens.push({ kind: "regex", line: startLine });
        lastToken = "regex";
        seenNewline = false;
        continue;
      }
    }

    // 标识符 / 关键字
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      advance();
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) advance();
      const text = src.slice(start, i);
      tokens.push({ kind: "ident", text, line: startLine });
      lastToken = lastToken === "." ? "member" : text;
      seenNewline = false;
      continue;
    }

    // 数字
    if (ch >= "0" && ch <= "9") {
      const start = i;
      advance();
      while (i < n && /[0-9a-zA-Z._]/.test(src[i])) advance();
      tokens.push({ kind: "number", text: src.slice(start, i), line: startLine });
      lastToken = "number";
      seenNewline = false;
      continue;
    }

    // 括号与模板花括号配对
    if (ch === "(") {
      parenStack.push(JS_CONTROL_PAREN_KEYWORDS.has(lastToken));
      advance();
      tokens.push({ kind: "punct", text: "(", line: startLine });
      lastToken = "(";
      seenNewline = false;
      continue;
    }
    if (ch === ")") {
      const isControl = parenStack.length ? parenStack.pop() : false;
      advance();
      tokens.push({ kind: "punct", text: ")", line: startLine });
      lastToken = isControl ? "control)" : ")";
      seenNewline = false;
      continue;
    }
    if (ch === "{") {
      if (templateBraceStack.length) templateBraceStack[templateBraceStack.length - 1]++;
      advance();
      tokens.push({ kind: "punct", text: "{", line: startLine });
      lastToken = "{";
      seenNewline = false;
      continue;
    }
    if (ch === "}") {
      if (templateBraceStack.length) {
        templateBraceStack[templateBraceStack.length - 1]--;
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          advance();
          readTemplatePart(false);
          continue;
        }
      }
      advance();
      tokens.push({ kind: "punct", text: "}", line: startLine });
      lastToken = "}";
      seenNewline = false;
      continue;
    }

    if (ch === "=" && next === ">") {
      advance(2);
      tokens.push({ kind: "punct", text: "=>", line: startLine });
      lastToken = "=>";
      seenNewline = false;
      continue;
    }
    if ((ch === "=" || ch === "!") && next === "=" && src[i + 2] === "=") {
      const op = ch + "==";
      advance(3);
      tokens.push({ kind: "punct", text: op, line: startLine });
      lastToken = op;
      seenNewline = false;
      continue;
    }
    if ((ch === "=" || ch === "!") && next === "=") {
      const op = ch + "=";
      advance(2);
      tokens.push({ kind: "punct", text: op, line: startLine });
      lastToken = op;
      seenNewline = false;
      continue;
    }
    if (ch === "?" && next === "." && !(src[i + 2] >= "0" && src[i + 2] <= "9")) {
      advance(2);
      tokens.push({ kind: "punct", text: "?.", line: startLine });
      lastToken = ".";
      seenNewline = false;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      advance(2);
      tokens.push({ kind: "punct", text: ch + next, line: startLine });
      lastToken = ch + next;
      seenNewline = false;
      continue;
    }
    if (ch === "." && next === "." && src[i + 2] === ".") {
      advance(3);
      tokens.push({ kind: "punct", text: "...", line: startLine });
      lastToken = "...";
      seenNewline = false;
      continue;
    }

    advance();
    tokens.push({ kind: "punct", text: ch, line: startLine });
    lastToken = ch;
    seenNewline = false;
  }

  return tokens;
}

/**
 * 统计单个前端 JS 文件中的 `export let` 声明数（忽略注释、字符串、正则，支持跨行）。
 */
export function countFrontendExportLet(source) {
  const tokens = tokenizeJs(source);
  let count = 0;
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (
      tokens[i].kind === "ident" &&
      tokens[i].text === "export" &&
      tokens[i + 1].kind === "ident" &&
      tokens[i + 1].text === "let" &&
      tokens[i - 1]?.text !== "."
    ) {
      count++;
    }
  }
  return count;
}

/**
 * 统计 CSS 源码中有效 `!important` 数量（剥离 CSS 块注释与字符串字面量，支持 `! important` 空白）。
 */
export function countCssImportant(source) {
  const src = String(source || "");
  const n = src.length;
  let cleaned = "";
  let i = 0;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      cleaned += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        if (src[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      cleaned += " ";
      continue;
    }
    cleaned += ch;
    i++;
  }
  return (cleaned.match(/!\s*important\b/gi) || []).length;
}

function parseHtmlAttrs(rawAttrs) {
  const src = String(rawAttrs || "");
  const n = src.length;
  const attrs = new Map();
  let i = 0;
  while (i < n) {
    while (i < n && (/\s/.test(src[i]) || src[i] === "/")) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=/"'<>]/.test(src[i])) i++;
    const name = src.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < n && /\s/.test(src[i])) i++;
    let value = "";
    if (i < n && src[i] === "=") {
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      if (i < n && (src[i] === '"' || src[i] === "'")) {
        const quote = src[i++];
        const valStart = i;
        while (i < n && src[i] !== quote) i++;
        value = src.slice(valStart, i);
        if (i < n && src[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < n && !/[\s"'=<>`]/.test(src[i])) i++;
        value = src.slice(valStart, i);
        if (value.endsWith("/") && /^\s*$/.test(src.slice(i))) value = value.slice(0, -1);
      }
    }
    if (!attrs.has(name)) attrs.set(name, value.trim());
  }
  return attrs;
}

/**
 * 统计 `assets/harness/index.html` 标记区首屏 `modulepreload` 条目数及对应文件字节总和。
 */
export function measureModulepreload(repoRoot) {
  const harnessDir = join(repoRoot, "assets/harness");
  const indexPath = join(harnessDir, "index.html");
  if (!existsSync(indexPath)) {
    return { entries: 0, totalBytes: 0, missingFiles: [], error: "未找到 assets/harness/index.html" };
  }
  const html = readFileSync(indexPath, "utf8");
  const startIdx = html.indexOf(MODULEPRELOAD_START_MARKER);
  const endIdx = html.indexOf(MODULEPRELOAD_END_MARKER);
  if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
    return { entries: 0, totalBytes: 0, missingFiles: [], error: "index.html 缺少 modulepreload 标记区" };
  }

  const block = html.slice(startIdx + MODULEPRELOAD_START_MARKER.length, endIdx).replace(/<!--[\s\S]*?-->/g, "");
  const hrefs = [];
  for (const match of block.matchAll(/<link\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
    const attrs = parseHtmlAttrs(match[1]);
    const rel = attrs.get("rel") || "";
    if (!rel.toLowerCase().split(/\s+/).includes("modulepreload")) continue;
    const href = attrs.get("href") || "";
    if (href.startsWith("/") && href.length > 1) {
      hrefs.push(href.slice(1));
    }
  }

  let totalBytes = 0;
  const missingFiles = [];
  for (const relFile of hrefs) {
    const full = join(harnessDir, relFile);
    if (!existsSync(full)) {
      missingFiles.push(relFile);
    } else {
      totalBytes += statSync(full).size;
    }
  }
  return {
    entries: hrefs.length,
    totalBytes,
    missingFiles,
    error: missingFiles.length > 0 ? `modulepreload 引用缺失文件：${missingFiles.join(", ")}` : null,
  };
}

// ============================================================================
// 测试读取前端源码文本（零依赖 JS 表达式与调用追踪）
// ============================================================================

function normalizePosixRepoPath(p) {
  const norm = posix.normalize(String(p || "").replaceAll("\\", "/"));
  if (norm === ".") return "";
  return norm.replace(/^\.\//, "");
}

function isHarnessJsRepoPath(p) {
  if (!p) return false;
  const clean = normalizePosixRepoPath(p).split(/[?#]/)[0];
  return /^assets\/harness\/.+\.m?js$/i.test(clean);
}

function findMatchingJsDelim(tokens, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct" && t.text === openCh) depth++;
    else if (t.kind === "punct" && t.text === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function splitTopLevelArgs(tokens, startIdx, endIdx) {
  const args = [];
  let curStart = startIdx;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let tplDepth = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const t = tokens[i];
    if (t.kind === "template_head") tplDepth++;
    else if (t.kind === "template_tail" && tplDepth > 0) tplDepth--;
    else if (t.kind === "punct") {
      if (t.text === "(") paren++;
      else if (t.text === ")") paren--;
      else if (t.text === "[") bracket++;
      else if (t.text === "]") bracket--;
      else if (t.text === "{") brace++;
      else if (t.text === "}") brace--;
      else if (t.text === "," && paren === 0 && bracket === 0 && brace === 0 && tplDepth === 0) {
        if (i > curStart) args.push([curStart, i]);
        curStart = i + 1;
      }
    }
  }
  if (endIdx > curStart) args.push([curStart, endIdx]);
  return args;
}

/**
 * 递归解析 JS token 切片 [start, end) 对应的仓库相对 POSIX 路径。
 * 返回字符串（"" 表示仓库根）或 null（动态/临时目录/无法解析）。
 * allowDynamicTail=true 时，允许在已知仓库根/前缀之后把未知插值替换为 "__DYNAMIC__"，
 * 从而捕获 `readFile(join(repoRoot, "assets/harness", `${name}.js`))` 而不误报临时目录。
 */
function evalJsPathSlice(tokens, start, end, fileRelPath, env, paramEnv, allowDynamicTail = false) {
  let s = start;
  let e = end;
  while (s < e && tokens[s].kind === "punct" && tokens[s].text === "(") {
    const close = findMatchingJsDelim(tokens, s, "(", ")");
    if (close === e - 1) {
      s++;
      e--;
      continue;
    }
    break;
  }
  if (s >= e) return null;

  // 顶层 `+` 二元拼接
  let p = 0;
  let b = 0;
  let c = 0;
  let tpl = 0;
  const plusParts = [];
  let segStart = s;
  for (let i = s; i < e; i++) {
    const t = tokens[i];
    if (t.kind === "template_head") tpl++;
    else if (t.kind === "template_tail" && tpl > 0) tpl--;
    else if (t.kind === "punct") {
      if (t.text === "(") p++;
      else if (t.text === ")") p--;
      else if (t.text === "[") b++;
      else if (t.text === "]") b--;
      else if (t.text === "{") c++;
      else if (t.text === "}") c--;
      else if (t.text === "+" && p === 0 && b === 0 && c === 0 && tpl === 0) {
        plusParts.push([segStart, i]);
        segStart = i + 1;
      }
    }
  }
  if (plusParts.length > 0) {
    plusParts.push([segStart, e]);
    let joined = "";
    for (const [ps, pe] of plusParts) {
      const part = evalJsPathSlice(tokens, ps, pe, fileRelPath, env, paramEnv, allowDynamicTail);
      if (part === null) {
        if (allowDynamicTail && joined.length > 0) {
          joined += "__DYNAMIC__";
          continue;
        }
        return null;
      }
      joined += part;
    }
    return joined.replaceAll("\\", "/");
  }

  const len = e - s;
  const first = tokens[s];
  const fileDirRel = posix.dirname(fileRelPath);

  if (len === 1) {
    if (first.kind === "string" || first.kind === "template_full") {
      return first.value.replaceAll("\\", "/");
    }
    if (first.kind === "ident") {
      if (paramEnv.has(first.text)) return paramEnv.get(first.text);
      if (env.has(first.text)) return env.get(first.text);
    }
    return null;
  }

  // 模板字符串 `head${expr}mid${expr}tail`
  if (first.kind === "template_head") {
    let text = first.value;
    let cur = s + 1;
    let depth = 1;
    let exprStart = cur;
    while (cur < e && depth > 0) {
      const t = tokens[cur];
      if (t.kind === "template_head") {
        depth++;
      } else if ((t.kind === "template_middle" || t.kind === "template_tail") && depth === 1) {
        const inner = evalJsPathSlice(tokens, exprStart, cur, fileRelPath, env, paramEnv, allowDynamicTail);
        if (inner === null) {
          if (allowDynamicTail && text.length > 0) {
            text += "__DYNAMIC__";
          } else {
            return null;
          }
        } else {
          text += inner;
        }
        text += t.value;
        if (t.kind === "template_tail") {
          depth = 0;
          if (cur !== e - 1) return null;
          break;
        }
        exprStart = cur + 1;
      } else if (t.kind === "template_tail") {
        depth--;
      }
      cur++;
    }
    return depth === 0 ? text.replaceAll("\\", "/") : null;
  }

  // import.meta.url / import.meta.dirname / import.meta.filename
  if (
    len === 5 &&
    first.kind === "ident" &&
    first.text === "import" &&
    tokens[s + 1].text === "." &&
    tokens[s + 2].kind === "ident" &&
    tokens[s + 2].text === "meta" &&
    tokens[s + 3].text === "." &&
    tokens[s + 4].kind === "ident"
  ) {
    const prop = tokens[s + 4].text;
    if (prop === "dirname") return fileDirRel;
    if (prop === "filename" || prop === "url") return fileRelPath;
    return null;
  }

  // new URL(spec, base)
  if (first.kind === "ident" && first.text === "new") {
    let idx = s + 1;
    let ctorName = null;
    if (tokens[idx]?.kind === "ident") {
      ctorName = tokens[idx].text;
      idx++;
      while (idx + 1 < e && tokens[idx].text === "." && tokens[idx + 1].kind === "ident") {
        ctorName = tokens[idx + 1].text;
        idx += 2;
      }
    }
    if (ctorName === "URL" && tokens[idx]?.text === "(") {
      const close = findMatchingJsDelim(tokens, idx, "(", ")");
      if (close === e - 1) {
        const args = splitTopLevelArgs(tokens, idx + 1, close);
        if (args.length >= 2) {
          const isMetaUrl =
            args[1][1] - args[1][0] === 5 &&
            tokens[args[1][0]].text === "import" &&
            tokens[args[1][0] + 2].text === "meta" &&
            tokens[args[1][0] + 4].text === "url";
          const base = isMetaUrl ? fileDirRel : evalJsPathSlice(tokens, args[1][0], args[1][1], fileRelPath, env, paramEnv, false);
          if (base === null) return null;
          const spec = evalJsPathSlice(tokens, args[0][0], args[0][1], fileRelPath, env, paramEnv, true);
          if (spec === null) return null;
          const baseDir = isMetaUrl || base.endsWith("/") || base === "" || !base.includes(".") ? base : posix.dirname(base);
          return normalizePosixRepoPath(posix.join(baseDir, spec));
        }
      }
    }
    return null;
  }

  // 函数调用：fileURLToPath / dirname / process.cwd / path.join / path.resolve / join / resolve
  let callOpen = -1;
  if (tokens[e - 1]?.text === ")") {
    // 从开头走简单成员链 ident (. ident)* (
    let idx = s;
    if (tokens[idx]?.kind === "ident") {
      idx++;
      while (idx + 1 < e && tokens[idx].text === "." && tokens[idx + 1].kind === "ident") {
        idx += 2;
      }
      if (tokens[idx]?.text === "(" && findMatchingJsDelim(tokens, idx, "(", ")") === e - 1) {
        callOpen = idx;
      }
    }
  }
  if (callOpen !== -1) {
    const calleeTokens = tokens
      .slice(s, callOpen)
      .filter(t => t.kind === "ident")
      .map(t => t.text);
    const calleeName = calleeTokens[calleeTokens.length - 1];
    const args = splitTopLevelArgs(tokens, callOpen + 1, e - 1);

    if (calleeTokens.length === 2 && calleeTokens[0] === "process" && calleeTokens[1] === "cwd" && args.length === 0) {
      return "";
    }
    if (calleeName === "fileURLToPath" && args.length >= 1) {
      return evalJsPathSlice(tokens, args[0][0], args[0][1], fileRelPath, env, paramEnv, allowDynamicTail);
    }
    if (calleeName === "dirname" && args.length >= 1) {
      const inner = evalJsPathSlice(tokens, args[0][0], args[0][1], fileRelPath, env, paramEnv, false);
      return inner !== null ? normalizePosixRepoPath(posix.dirname(inner)) : null;
    }
    if ((calleeName === "join" || calleeName === "resolve") && args.length >= 1) {
      const parts = [];
      for (let idx = 0; idx < args.length; idx++) {
        const allowDynHere = idx > 0 && parts.length > 0;
        const val = evalJsPathSlice(tokens, args[idx][0], args[idx][1], fileRelPath, env, paramEnv, allowDynHere);
        if (val === null) return null;
        parts.push(val);
      }
      return normalizePosixRepoPath(posix.join(...parts));
    }
  }

  return null;
}

function evalJsStringArraySlice(tokens, start, end, fileRelPath, env) {
  if (start >= end || tokens[start].text !== "[" || tokens[end - 1].text !== "]") return null;
  if (findMatchingJsDelim(tokens, start, "[", "]") !== end - 1) return null;
  const els = splitTopLevelArgs(tokens, start + 1, end - 1);
  const items = [];
  for (const [es, ee] of els) {
    const val = evalJsPathSlice(tokens, es, ee, fileRelPath, env, new Map(), false);
    if (val !== null) items.push(val);
  }
  return items.length > 0 ? items : null;
}

function findJsDeclExprEnd(tokens, startIdx) {
  let p = 0;
  let b = 0;
  let c = 0;
  let tpl = 0;
  let i = startIdx;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.kind === "template_head") tpl++;
    else if (t.kind === "template_tail" && tpl > 0) tpl--;
    else if (t.kind === "punct") {
      if (t.text === "(") p++;
      else if (t.text === ")") {
        if (p === 0) break;
        p--;
      } else if (t.text === "[") b++;
      else if (t.text === "]") {
        if (b === 0) break;
        b--;
      } else if (t.text === "{") c++;
      else if (t.text === "}") {
        if (c === 0) break;
        c--;
      } else if ((t.text === ";" || t.text === ",") && p === 0 && b === 0 && c === 0 && tpl === 0) {
        break;
      }
    } else if (
      p === 0 &&
      b === 0 &&
      c === 0 &&
      tpl === 0 &&
      i > startIdx &&
      t.line > tokens[i - 1].line &&
      t.kind === "ident" &&
      ["const", "let", "var", "function", "async", "class", "import", "export", "for", "if", "return", "await", "test"].includes(t.text) &&
      tokens[i - 1].text !== "." &&
      tokens[i - 1].text !== "+" &&
      tokens[i - 1].text !== "="
    ) {
      break;
    }
    i++;
  }
  return i;
}

function collectJsVarAndArrayBindings(tokens, fileRelPath) {
  const env = new Map();
  const arrayEnv = new Map();
  const decls = [];
  let braceDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "punct" && t.text === "{") {
      braceDepth++;
      continue;
    }
    if (t.kind === "punct" && t.text === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (t.kind === "ident" && (t.text === "const" || t.text === "let" || t.text === "var")) {
      const nameTok = tokens[i + 1];
      if (nameTok?.kind === "ident" && tokens[i + 2]?.text === "=") {
        const exprStart = i + 3;
        const exprEnd = findJsDeclExprEnd(tokens, exprStart);
        decls.push({ name: nameTok.text, start: exprStart, end: exprEnd, isTopLevel: braceDepth === 0 });
      }
    }
  }

  for (let pass = 0; pass < 4; pass++) {
    for (const d of decls) {
      const val = evalJsPathSlice(tokens, d.start, d.end, fileRelPath, env, new Map(), false);
      if (val !== null && (d.isTopLevel || !env.has(d.name))) {
        env.set(d.name, val);
      }
      const arr = evalJsStringArraySlice(tokens, d.start, d.end, fileRelPath, env);
      if (arr !== null && (d.isTopLevel || !arrayEnv.has(d.name))) {
        arrayEnv.set(d.name, arr);
      }
    }
  }
  return { env, arrayEnv };
}

function findReadFileCalleeAt(tokens, idx) {
  const t = tokens[idx];
  if (!t || t.kind !== "ident") return null;
  // 匹配 readFile( / readFileSync( 或 obj.readFile( / obj.readFileSync(
  if ((t.text === "readFile" || t.text === "readFileSync") && tokens[idx + 1]?.text === "(") {
    if (tokens[idx - 1]?.text === ".") {
      return null; // 交给接收者侧识别，避免重复
    }
    return { name: t.text, openParen: idx + 1 };
  }
  if (
    tokens[idx + 1]?.text === "." &&
    tokens[idx + 2]?.kind === "ident" &&
    (tokens[idx + 2].text === "readFile" || tokens[idx + 2].text === "readFileSync") &&
    tokens[idx + 3]?.text === "("
  ) {
    return { name: tokens[idx + 2].text, openParen: idx + 3 };
  }
  return null;
}

function collectLocalHarnessReadHelpers(tokens, fileRelPath, env) {
  const helpers = new Map();
  for (let i = 0; i < tokens.length; i++) {
    let fnName = null;
    let paramName = null;
    let bodyStart = -1;
    let bodyEnd = -1;

    if (
      tokens[i].kind === "ident" &&
      tokens[i].text === "function" &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 2]?.text === "(" &&
      tokens[i + 3]?.kind === "ident"
    ) {
      fnName = tokens[i + 1].text;
      paramName = tokens[i + 3].text;
      const closeParen = findMatchingJsDelim(tokens, i + 2, "(", ")");
      if (tokens[closeParen + 1]?.text === "{") {
        bodyStart = closeParen + 2;
        bodyEnd = findMatchingJsDelim(tokens, closeParen + 1, "{", "}");
      }
    } else if (
      tokens[i].kind === "ident" &&
      (tokens[i].text === "const" || tokens[i].text === "let" || tokens[i].text === "var") &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 2]?.text === "="
    ) {
      let rhs = i + 3;
      if (tokens[rhs]?.kind === "ident" && tokens[rhs].text === "async") rhs++;
      let arrowIdx = -1;
      if (tokens[rhs]?.kind === "ident" && tokens[rhs + 1]?.text === "=>") {
        fnName = tokens[i + 1].text;
        paramName = tokens[rhs].text;
        arrowIdx = rhs + 1;
      } else if (tokens[rhs]?.text === "(" && tokens[rhs + 1]?.kind === "ident") {
        const closeParen = findMatchingJsDelim(tokens, rhs, "(", ")");
        if (tokens[closeParen + 1]?.text === "=>") {
          fnName = tokens[i + 1].text;
          paramName = tokens[rhs + 1].text;
          arrowIdx = closeParen + 1;
        }
      }
      if (fnName && arrowIdx >= 0) {
        if (tokens[arrowIdx + 1]?.text === "{") {
          bodyStart = arrowIdx + 2;
          bodyEnd = findMatchingJsDelim(tokens, arrowIdx + 1, "{", "}");
        } else {
          bodyStart = arrowIdx + 1;
          bodyEnd = findJsDeclExprEnd(tokens, bodyStart);
        }
      }
    }
    if (!fnName || bodyStart < 0) continue;

    for (let k = bodyStart; k < bodyEnd; k++) {
      const rf = findReadFileCalleeAt(tokens, k);
      if (!rf) continue;
      const closeCall = findMatchingJsDelim(tokens, rf.openParen, "(", ")");
      const args = splitTopLevelArgs(tokens, rf.openParen + 1, closeCall);
      if (args.length < 1) continue;
      const [as, ae] = args[0];
      const probe1 = evalJsPathSlice(tokens, as, ae, fileRelPath, env, new Map([[paramName, "__PROBE__.js"]]), false);
      const probe2 = evalJsPathSlice(tokens, as, ae, fileRelPath, env, new Map([[paramName, "../../assets/harness/__PROBE__.js"]]), false);
      if (isHarnessJsRepoPath(probe1) || isHarnessJsRepoPath(probe2)) {
        helpers.set(fnName, { paramName, argStart: as, argEnd: ae });
        break;
      }
    }
  }
  return helpers;
}

// 统计单个测试/用例文件中指向 `assets/harness/**/*.js` 的 `readFile` / `readFileSync` 调用
// （含文件内路径常量、本地薄封装如 `readHarnessAsset(...)` 及 `for (const x of [...])` / `.map(...)` 数组遍历）。
export function countTestHarnessJsSourceReads(source, fileRelPath) {
  const relPath = normalizeRelPath(fileRelPath);
  const tokens = tokenizeJs(source);
  const { env, arrayEnv } = collectJsVarAndArrayBindings(tokens, relPath);
  const helpers = collectLocalHarnessReadHelpers(tokens, relPath, env);
  const hits = [];

  function scanRange(start, end, loopEnv) {
    for (let i = start; i < end; i++) {
      const t = tokens[i];

      // 识别 for (const v of [..]) / for (const v of arrIdent)
      if (t.kind === "ident" && t.text === "for" && tokens[i + 1]?.text === "(") {
        const closeParen = findMatchingJsDelim(tokens, i + 1, "(", ")");
        let ofIdx = -1;
        for (let k = i + 2; k < closeParen; k++) {
          if (tokens[k].kind === "ident" && tokens[k].text === "of") {
            ofIdx = k;
            break;
          }
        }
        if (ofIdx > i + 2) {
          const varTok = tokens[ofIdx - 1];
          const iterableStart = ofIdx + 1;
          const iterableEnd = closeParen;
          let items = evalJsStringArraySlice(tokens, iterableStart, iterableEnd, relPath, env);
          if (!items && iterableEnd - iterableStart === 1 && tokens[iterableStart].kind === "ident") {
            items = arrayEnv.get(tokens[iterableStart].text) || null;
          }
          if (items && varTok?.kind === "ident" && tokens[closeParen + 1]?.text === "{") {
            const bodyClose = findMatchingJsDelim(tokens, closeParen + 1, "{", "}");
            for (const item of items) {
              const nextEnv = new Map(loopEnv);
              nextEnv.set(varTok.text, item);
              scanRange(closeParen + 2, bodyClose, nextEnv);
            }
            i = bodyClose;
            continue;
          }
        }
      }

      // 识别 arr.map(v => ...) / [...].map(v => ...)
      if (
        t.kind === "punct" &&
        t.text === "." &&
        tokens[i + 1]?.kind === "ident" &&
        (tokens[i + 1].text === "map" || tokens[i + 1].text === "forEach") &&
        tokens[i + 2]?.text === "("
      ) {
        let items = null;
        if (tokens[i - 1]?.kind === "ident" && arrayEnv.has(tokens[i - 1].text)) {
          items = arrayEnv.get(tokens[i - 1].text);
        } else if (tokens[i - 1]?.text === "]") {
          // 向前找匹配的 [
          let depth = 0;
          let arrStart = -1;
          for (let back = i - 1; back >= start; back--) {
            if (tokens[back].text === "]") depth++;
            else if (tokens[back].text === "[") {
              depth--;
              if (depth === 0) {
                arrStart = back;
                break;
              }
            }
          }
          if (arrStart >= 0) items = evalJsStringArraySlice(tokens, arrStart, i, relPath, env);
        }
        if (items) {
          const closeCall = findMatchingJsDelim(tokens, i + 2, "(", ")");
          let cbIdx = i + 3;
          if (tokens[cbIdx]?.kind === "ident" && tokens[cbIdx].text === "async") cbIdx++;
          let varName = null;
          let arrowIdx = -1;
          if (tokens[cbIdx]?.kind === "ident" && tokens[cbIdx + 1]?.text === "=>") {
            varName = tokens[cbIdx].text;
            arrowIdx = cbIdx + 1;
          } else if (tokens[cbIdx]?.text === "(" && tokens[cbIdx + 1]?.kind === "ident") {
            const pClose = findMatchingJsDelim(tokens, cbIdx, "(", ")");
            if (tokens[pClose + 1]?.text === "=>") {
              varName = tokens[cbIdx + 1].text;
              arrowIdx = pClose + 1;
            }
          }
          if (varName && arrowIdx >= 0) {
            for (const item of items) {
              const nextEnv = new Map(loopEnv);
              nextEnv.set(varName, item);
              scanRange(arrowIdx + 1, closeCall, nextEnv);
            }
            i = closeCall;
            continue;
          }
        }
      }

      // 直接 readFile / readFileSync 调用
      const rf = findReadFileCalleeAt(tokens, i);
      if (rf) {
        const closeCall = findMatchingJsDelim(tokens, rf.openParen, "(", ")");
        const args = splitTopLevelArgs(tokens, rf.openParen + 1, closeCall);
        if (args.length >= 1) {
          const resolved = evalJsPathSlice(tokens, args[0][0], args[0][1], relPath, env, loopEnv, false);
          if (isHarnessJsRepoPath(resolved)) {
            hits.push({ line: t.line, target: resolved, kind: rf.name });
          }
        }
        continue;
      }

      // 本地薄封装调用（如 readHarnessAsset("features/foo.js")）
      if (t.kind === "ident" && helpers.has(t.text) && tokens[i + 1]?.text === "(" && tokens[i - 1]?.text !== "." && tokens[i - 1]?.text !== "function") {
        const helper = helpers.get(t.text);
        const closeCall = findMatchingJsDelim(tokens, i + 1, "(", ")");
        const args = splitTopLevelArgs(tokens, i + 2, closeCall);
        if (args.length >= 1) {
          const argVal = evalJsPathSlice(tokens, args[0][0], args[0][1], relPath, env, loopEnv, true);
          if (argVal !== null) {
            const resolved = evalJsPathSlice(tokens, helper.argStart, helper.argEnd, relPath, env, new Map([[helper.paramName, argVal]]), false);
            if (isHarnessJsRepoPath(resolved)) {
              hits.push({ line: t.line, target: resolved, kind: `helper:${t.text}` });
            }
          }
        }
      }
    }
  }

  scanRange(0, tokens.length, new Map());
  return hits;
}

// ============================================================================
// 全仓库指标聚合
// ============================================================================

export function collectArchRatchetMetrics(repoRoot, options = {}) {
  const root = resolve(repoRoot);
  const errorAdapterAllowlist = new Set((options.errorAdapterAllowlist || []).map(normalizeRelPath));
  const largeFrontendFiles = options.largeFrontendFiles || DEFAULT_LARGE_FRONTEND_FILES;

  // 1) cargo fmt --all -- --check 与 biome ci assets/harness scripts
  const rustfmt = runRustfmtCheck(root, options);
  const frontendFormat = runFrontendFormatCheck(root, options);
  const duplicatedLines = options.collectDuplication === false ? null : runDuplicationCheck(root, options);
  // ARCH-R32：只在显式开启时运行 ast-grep，避免直接调用本函数的既有用例在缺少 sgconfig.yml 的临时目录里报错。
  const duplicateLock = options.collectDuplicateLock === true ? runDuplicateLockCheck(root, options) : null;
  // ARCH-R30：前端测试内联模拟数（TypeScript AST 扫描 scripts/*.test.mjs 与 scripts/harness-ui-state/*.mjs）。
  const frontendTestInlineMocks = options.collectInlineMocks === false ? null : measureFrontendTestInlineMocks(root, options);

  // 2~7) Rust 生产代码指标
  const rustFiles = collectRustProductionFiles(root);
  const internalKeyDefs = options.internalKeyDefs || loadInternalKeyDefinitions(root);
  const functionsGte500 = [];
  const functionsGte300 = [];
  const internalKeyCounts = new Map();
  const internalKeyFirstLoc = new Map();
  const directInternalKeyHits = [];
  const rustTestCfgForkHits = [];
  const mutUnwrapHits = [];
  const errorSubstringHits = [];
  const elvesDataOpenHits = [];

  for (const file of rustFiles) {
    const raw = readFileSync(file.absPath, "utf8");
    const tokens = stripRustProductionTokens(raw);

    for (const fn of measureRustFunctions(tokens)) {
      if (fn.lines >= 300) {
        const item = {
          file: file.relPath,
          name: fn.name,
          id: `${file.relPath}::${fn.name}`,
          startLine: fn.startLine,
          endLine: fn.endLine,
          lines: fn.lines,
        };
        functionsGte300.push(item);
        if (fn.lines >= 500) functionsGte500.push(item);
      }
    }

    const keys = collectInternalUnderscoreKeys(tokens, file.relPath);
    for (const [k, cnt] of keys.counts) {
      internalKeyCounts.set(k, (internalKeyCounts.get(k) || 0) + cnt);
      if (!internalKeyFirstLoc.has(k)) internalKeyFirstLoc.set(k, keys.firstLocation.get(k));
    }

    for (const h of collectDirectInternalKeyAccess(tokens, file.relPath, { internalKeyDefs })) {
      directInternalKeyHits.push(h);
    }

    for (const h of collectRustProductionTestCfgForks(tokens, file.relPath)) {
      rustTestCfgForkHits.push(h);
    }

    for (const h of countMutUnwrapOrExpect(tokens)) {
      mutUnwrapHits.push({ file: file.relPath, ...h });
    }

    if (!errorAdapterAllowlist.has(file.relPath)) {
      for (const h of collectErrorTextSubstringChecks(tokens)) {
        errorSubstringHits.push({ file: file.relPath, ...h });
      }
    }

    for (const h of countElvesDataDirectSqliteOpens(tokens, file.relPath)) {
      elvesDataOpenHits.push({ file: file.relPath, ...h });
    }
  }

  functionsGte500.sort((a, b) => compareAscii(a.id, b.id) || a.startLine - b.startLine);
  functionsGte300.sort((a, b) => b.lines - a.lines || compareAscii(a.id, b.id));

  const sortedInternalKeys = [...internalKeyCounts.keys()].sort(compareAscii);
  const totalInternalKeyOccurrences = [...internalKeyCounts.values()].reduce((a, b) => a + b, 0);

  // 8) 测试读取前端源码文本
  const scriptsDir = join(root, "scripts");
  const testFiles = walkFiles(scriptsDir, p => p.endsWith(".test.mjs") || p.endsWith(".case.mjs"));
  const testReadsByFile = {};
  let testReadsTotal = 0;
  for (const absPath of testFiles) {
    const rel = normalizeRelPath(relative(root, absPath));
    const hits = countTestHarnessJsSourceReads(readFileSync(absPath, "utf8"), rel);
    if (hits.length > 0) {
      testReadsByFile[rel] = hits.length;
      testReadsTotal += hits.length;
    }
  }

  // 9) export let（assets/harness/**/*.js，排除 vendor/ 与构建产物 management/，与 harness-resources.mjs 一致）
  const harnessDir = join(root, "assets/harness");
  const isHarnessSourceRel = rel => !rel.startsWith("assets/harness/management/");
  const frontendJsFiles = walkFiles(harnessDir, p => {
    if (!p.endsWith(".js")) return false;
    const rel = normalizeRelPath(relative(root, p));
    return isHarnessSourceRel(rel) && !rel.includes("/vendor/");
  });
  let frontendExportLetCount = 0;
  const legacyWindowFieldHits = [];
  const importFallbackHits = [];
  const frontendSources = frontendJsFiles.map(absPath => ({
    absPath,
    absNorm: normalizeRelPath(absPath),
    rel: normalizeRelPath(relative(root, absPath)),
    src: readFileSync(absPath, "utf8"),
  }));
  const mutableExportsByAbsPath = new Map();
  for (const item of frontendSources) {
    mutableExportsByAbsPath.set(item.absNorm, collectExportedLetNames(item.src, tokenizeJs));
  }
  for (const item of frontendSources) {
    frontendExportLetCount += countFrontendExportLet(item.src);
    for (const h of collectLegacyWindowStateFields(item.src, tokenizeJs)) {
      legacyWindowFieldHits.push({ file: item.rel, ...h });
    }
    for (const h of collectImportFallbackChecks(item.src, tokenizeJs, {
      fileAbsPath: item.absPath,
      mutableExportsByAbsPath,
    })) {
      importFallbackHits.push({ file: item.rel, ...h });
    }
  }

  // 10) 首屏 modulepreload
  const modulepreload = measureModulepreload(root);

  // 11) CSS !important（assets/harness/**/*.css，排除注释、字符串及构建产物 management/）
  const cssFiles = walkFiles(harnessDir, p => {
    if (!p.endsWith(".css")) return false;
    const rel = normalizeRelPath(relative(root, p));
    return isHarnessSourceRel(rel);
  });
  let cssImportantCount = 0;
  for (const absPath of cssFiles) {
    cssImportantCount += countCssImportant(readFileSync(absPath, "utf8"));
  }

  // 12) 前端大文件行数
  const largeFileLines = {};
  for (const rel of [...largeFrontendFiles].map(normalizeRelPath).sort(compareAscii)) {
    const absPath = join(root, rel);
    largeFileLines[rel] = existsSync(absPath) ? countFileLines(readFileSync(absPath, "utf8")) : 0;
  }

  // 13) runtime_contexts.rs pub(crate) 字段数
  const rtAbsPath = join(root, RUNTIME_CONTEXTS_REL_PATH);
  const runtimeContextsExists = existsSync(rtAbsPath);
  const runtimeContexts = runtimeContextsExists
    ? countRuntimeContextPubCrateFields(readFileSync(rtAbsPath, "utf8"))
    : { total: 0, byStruct: {}, missing: true };

  // 14~17) ARCH-R14 门禁补强：退役期限（源码注释 + 退役清理台账）
  const retirementDeadlines = collectRetirementDeadlines(root, {
    today: options.today,
    currentVersion: options.currentVersion,
    rustProductionFiles: rustFiles,
  });

  const directInternalKeyByKind = {};
  for (const h of directInternalKeyHits) {
    directInternalKeyByKind[h.kind] = (directInternalKeyByKind[h.kind] || 0) + 1;
  }

  const rustTestCfgForkByKind = {};
  for (const h of rustTestCfgForkHits) {
    rustTestCfgForkByKind[h.kind] = (rustTestCfgForkByKind[h.kind] || 0) + 1;
  }

  return {
    rustfmt,
    frontendFormat,
    rustFunctionsGte500: {
      count: functionsGte500.length,
      functions: functionsGte500,
    },
    rustFunctionsGte300: {
      count: functionsGte300.length,
      functions: functionsGte300,
    },
    internalUnderscoreKeys: {
      uniqueKeys: sortedInternalKeys.length,
      occurrences: totalInternalKeyOccurrences,
      keys: sortedInternalKeys,
      countsByKey: Object.fromEntries(sortedInternalKeys.map(k => [k, internalKeyCounts.get(k)])),
      firstLocationByKey: Object.fromEntries(sortedInternalKeys.map(k => [k, internalKeyFirstLoc.get(k)])),
    },
    directInternalKeyAccess: {
      count: directInternalKeyHits.length,
      byKind: directInternalKeyByKind,
      hits: directInternalKeyHits,
    },
    rustProductionTestCfgForks: {
      count: rustTestCfgForkHits.length,
      byKind: rustTestCfgForkByKind,
      hits: rustTestCfgForkHits,
    },
    mutUnwrapOrExpect: {
      count: mutUnwrapHits.length,
      hits: mutUnwrapHits,
    },
    errorTextSubstringChecks: {
      count: errorSubstringHits.length,
      hits: errorSubstringHits,
    },
    elvesDataDirectSqliteOpen: {
      count: elvesDataOpenHits.length,
      hits: elvesDataOpenHits,
    },
    testHarnessJsSourceReads: {
      total: testReadsTotal,
      byFile: testReadsByFile,
    },
    frontendExportLet: {
      count: frontendExportLetCount,
    },
    legacyWindowStateFields: {
      count: legacyWindowFieldHits.length,
      hits: legacyWindowFieldHits,
    },
    importFallbackChecks: {
      count: importFallbackHits.length,
      hits: importFallbackHits,
    },
    modulepreload,
    cssImportant: {
      count: cssImportantCount,
    },
    frontendLargeFileLines: {
      byFile: largeFileLines,
    },
    runtimeContextsPubCrateFields: {
      count: runtimeContexts.total,
      byStruct: runtimeContexts.byStruct,
      missing: !runtimeContextsExists,
    },
    retirementDeadlines,
    duplicatedLines,
    duplicateLock,
    frontendTestInlineMocks,
  };
}

// ============================================================================
// 基线校验与严格单调收紧（--update）
// ============================================================================

function countMultiset(list) {
  const map = new Map();
  for (const item of list || []) {
    map.set(item, (map.get(item) || 0) + 1);
  }
  return map;
}

function formatMiB(bytes) {
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

function failureLockMetric(toolError) {
  return { ok: false, toolError, violations: [], ruleTests: { ok: false, summary: "" } };
}

export function evaluateArchRatchets(metrics, baselineDoc) {
  const b = baselineDoc?.metrics;
  if (!b || typeof b !== "object") {
    throw new Error("基线文件格式无效：缺少顶层 metrics 对象");
  }

  const items = [];
  const violations = [];

  const pushItem = (id, label, currentDisplay, baselineDisplay, ok, conclusion, details = []) => {
    items.push({ id, label, current: currentDisplay, baseline: baselineDisplay, ok, conclusion, details });
    if (!ok) {
      violations.push({ id, label, conclusion, details });
    }
  };

  // 1) cargo fmt
  {
    const bm = b.rustfmt;
    const allowed = new Set((bm.allowedFiles || []).map(normalizeRelPath));
    const currentFiles = metrics.rustfmt.unformattedFiles;
    const unexpected = currentFiles.filter(f => !allowed.has(f));
    const details = [];
    if (metrics.rustfmt.toolError) {
      details.push(metrics.rustfmt.toolError);
    }
    if (unexpected.length > 0) {
      details.push(`新增未格式化文件(${unexpected.length})：${unexpected.join(", ")}`);
    }
    if (currentFiles.length > bm.maxUnformattedFiles) {
      details.push(`未格式化文件数上升：${currentFiles.length} > ${bm.maxUnformattedFiles}`);
    }
    const ok = !metrics.rustfmt.toolError && unexpected.length === 0 && currentFiles.length <= bm.maxUnformattedFiles;
    const conclusion = !ok ? "违规（出现未格式化回归或工具失败）" : currentFiles.length === 0 ? "通过" : "通过（未超基线；目标 0，待 R08 清零）";
    pushItem(
      "rustfmt",
      "cargo fmt --all -- --check",
      metrics.rustfmt.toolError ? "执行异常" : `${currentFiles.length} 个未格式化文件`,
      `≤ ${bm.maxUnformattedFiles} 个（目标 0）`,
      ok,
      conclusion,
      details,
    );
  }

  // 1b) 前端 JS 与脚本格式化（ARCH-R18，Biome ci）
  if (b.frontendFormat) {
    const bm = b.frontendFormat;
    const allowed = new Set((bm.allowedFiles || []).map(normalizeRelPath));
    const fm = metrics.frontendFormat || { ok: false, toolError: "未采集 frontendFormat 指标", unformattedFiles: [] };
    const currentFiles = fm.unformattedFiles || [];
    const unexpected = currentFiles.filter(f => !allowed.has(f));
    const details = [];
    if (fm.toolError) {
      details.push(fm.toolError);
    }
    if (unexpected.length > 0) {
      details.push(`新增未格式化文件(${unexpected.length})：${unexpected.join(", ")}（请运行 npm --prefix apps/elves-management run format:changed 修复）`);
    }
    if (currentFiles.length > bm.maxUnformattedFiles) {
      details.push(`未格式化文件数上升：${currentFiles.length} > ${bm.maxUnformattedFiles}`);
    }
    const ok = !fm.toolError && unexpected.length === 0 && currentFiles.length <= bm.maxUnformattedFiles;
    const conclusion = !ok ? "违规（出现未格式化回归或工具失败）" : currentFiles.length === 0 ? "通过" : "通过（未超基线；目标 0）";
    pushItem(
      "frontendFormat",
      "biome ci assets/harness scripts",
      fm.toolError ? "执行异常" : `${currentFiles.length} 个未格式化文件`,
      `≤ ${bm.maxUnformattedFiles} 个（目标 0）`,
      ok,
      conclusion,
      details,
    );
  }

  // 2) ≥500 行生产函数
  {
    const bm = b.rustFunctionsGte500;
    const allowedMultiset = countMultiset(bm.allowedFunctions || []);
    const currentIds = metrics.rustFunctionsGte500.functions.map(f => f.id);
    const currentMultiset = countMultiset(currentIds);
    const unexpected = [];
    for (const fn of metrics.rustFunctionsGte500.functions) {
      const allowedCnt = allowedMultiset.get(fn.id) || 0;
      const curCnt = currentMultiset.get(fn.id) || 0;
      if (curCnt > allowedCnt) {
        unexpected.push(`${fn.id}（${fn.lines} 行，第 ${fn.startLine}-${fn.endLine} 行）`);
      }
    }
    const ok = metrics.rustFunctionsGte500.count <= bm.maxCount && unexpected.length === 0;
    const details = [];
    if (unexpected.length > 0) details.push(`新增 ≥500 行生产函数：${unexpected.join("; ")}`);
    if (metrics.rustFunctionsGte500.count > bm.maxCount) {
      details.push(`数量超基线：${metrics.rustFunctionsGte500.count} > ${bm.maxCount}`);
    }
    const conclusion = !ok ? "违规（新增或超出 ≥500 行生产函数）" : metrics.rustFunctionsGte500.count === 0 ? "通过" : "通过（未超基线；目标 0，待 R06 清零）";
    pushItem("rustFunctionsGte500", "≥500 行生产函数", `${metrics.rustFunctionsGte500.count}`, `≤ ${bm.maxCount}（目标 0）`, ok, conclusion, details);
  }

  // 3) ≥300 行生产函数
  {
    const bm = b.rustFunctionsGte300;
    const ok = metrics.rustFunctionsGte300.count <= bm.maxCount;
    const details = ok ? [] : [`数量超基线：${metrics.rustFunctionsGte300.count} > ${bm.maxCount}`];
    pushItem(
      "rustFunctionsGte300",
      "≥300 行生产函数",
      `${metrics.rustFunctionsGte300.count}`,
      `≤ ${bm.maxCount}`,
      ok,
      ok ? "通过" : "违规（≥300 行生产函数数量上升）",
      details,
    );
  }

  // 4) "_" 内部键字面量
  {
    const bm = b.internalUnderscoreKeys;
    const allowedSet = new Set(bm.allowedKeys || []);
    const newKeys = metrics.internalUnderscoreKeys.keys.filter(k => !allowedSet.has(k));
    const ok = newKeys.length === 0 && metrics.internalUnderscoreKeys.occurrences <= bm.maxOccurrences;
    const details = [];
    if (newKeys.length > 0) {
      details.push(`新增未登记内部键(${newKeys.length})：${newKeys.map(k => `${k} @ ${metrics.internalUnderscoreKeys.firstLocationByKey[k]}`).join(", ")}`);
    }
    if (metrics.internalUnderscoreKeys.occurrences > bm.maxOccurrences) {
      details.push(`出现次数超基线：${metrics.internalUnderscoreKeys.occurrences} > ${bm.maxOccurrences}`);
    }
    pushItem(
      "internalUnderscoreKeys",
      "_ 内部键字面量（白名单冻结）",
      `${metrics.internalUnderscoreKeys.uniqueKeys} 键 / ${metrics.internalUnderscoreKeys.occurrences} 处`,
      `≤ ${allowedSet.size} 键 / ≤ ${bm.maxOccurrences} 处`,
      ok,
      ok ? "通过" : "违规（新增内部键或出现次数上升）",
      details,
    );
  }

  // 5) as_object_mut / as_array_mut 后接 unwrap / expect
  {
    const bm = b.mutUnwrapOrExpect;
    const ok = metrics.mutUnwrapOrExpect.count <= bm.maxCount;
    const details = ok ? [] : [`数量超基线：${metrics.mutUnwrapOrExpect.count} > ${bm.maxCount}`];
    pushItem(
      "mutUnwrapOrExpect",
      "as_object_mut/as_array_mut().unwrap/expect",
      `${metrics.mutUnwrapOrExpect.count}`,
      `≤ ${bm.maxCount}（目标 0）`,
      ok,
      ok ? "通过" : "违规（数量上升）",
      details,
    );
  }

  // 6) 错误文本子串判断
  {
    const bm = b.errorTextSubstringChecks;
    const ok = metrics.errorTextSubstringChecks.count <= bm.maxCount;
    const details = ok ? [] : [`数量超基线：${metrics.errorTextSubstringChecks.count} > ${bm.maxCount}`];
    pushItem(
      "errorTextSubstringChecks",
      "错误文本子串判断",
      `${metrics.errorTextSubstringChecks.count}`,
      `≤ ${bm.maxCount}（目标 0，白名单 ${(bm.adapterAllowlist || []).length} 个模块）`,
      ok,
      ok ? "通过" : "违规（数量上升）",
      details,
    );
  }

  // 7) elves-data 直接打开 SQLite
  {
    const bm = b.elvesDataDirectSqliteOpen;
    const ok = metrics.elvesDataDirectSqliteOpen.count <= bm.maxCount;
    const details = ok ? [] : metrics.elvesDataDirectSqliteOpen.hits.map(h => `${h.file}:${h.line} ${h.call}`);
    pushItem(
      "elvesDataDirectSqliteOpen",
      "elves-data 直接打开 SQLite",
      `${metrics.elvesDataDirectSqliteOpen.count}`,
      `≤ ${bm.maxCount}（目标 0）`,
      ok,
      ok ? "通过" : "违规（直接调用 Connection::open* 上升）",
      details,
    );
  }

  // 8) 测试读取前端源码文本（按文件封顶，新文件必须为 0）
  {
    const bm = b.testHarnessJsSourceReads;
    const maxByFile = bm.maxByFile || {};
    const details = [];
    for (const [file, cnt] of Object.entries(metrics.testHarnessJsSourceReads.byFile).sort((a, b) => compareAscii(a[0], b[0]))) {
      const cap = Object.prototype.hasOwnProperty.call(maxByFile, file) ? maxByFile[file] : 0;
      if (cnt > cap) {
        details.push(cap === 0 ? `新文件/清零文件禁止读取 assets/harness/**/*.js：${file}（${cnt} 处）` : `${file} 超过文件封顶：${cnt} > ${cap}`);
      }
    }
    if (metrics.testHarnessJsSourceReads.total > bm.maxTotal) {
      details.push(`总次数超基线：${metrics.testHarnessJsSourceReads.total} > ${bm.maxTotal}`);
    }
    const ok = details.length === 0;
    const fileCount = Object.keys(metrics.testHarnessJsSourceReads.byFile).length;
    const baseFileCount = Object.keys(maxByFile).length;
    pushItem(
      "testHarnessJsSourceReads",
      "测试读取前端 JS 源码文本",
      `${metrics.testHarnessJsSourceReads.total} 处（${fileCount} 文件）`,
      `≤ ${bm.maxTotal} 处（${baseFileCount} 文件封顶，新文件 0）`,
      ok,
      ok ? "通过" : "违规（超出按文件封顶或新文件引入源码读取）",
      details,
    );
  }

  // 9) export let
  {
    const bm = b.frontendExportLet;
    const ok = metrics.frontendExportLet.count <= bm.maxCount;
    pushItem(
      "frontendExportLet",
      "前端 export let（不含 vendor/）",
      `${metrics.frontendExportLet.count}`,
      `≤ ${bm.maxCount}`,
      ok,
      ok ? "通过" : "违规（export let 数量上升）",
      ok ? [] : [`数量超基线：${metrics.frontendExportLet.count} > ${bm.maxCount}`],
    );
  }

  // 10) 首屏 modulepreload
  {
    const bm = b.modulepreload;
    const details = [];
    if (metrics.modulepreload.error) details.push(metrics.modulepreload.error);
    if (metrics.modulepreload.entries > bm.maxEntries) {
      details.push(`条目数超基线：${metrics.modulepreload.entries} > ${bm.maxEntries}`);
    }
    if (metrics.modulepreload.totalBytes > bm.maxBytes) {
      details.push(`总字节超基线：${metrics.modulepreload.totalBytes} > ${bm.maxBytes}`);
    }
    const ok = details.length === 0;
    pushItem(
      "modulepreload",
      "首屏 modulepreload",
      `${metrics.modulepreload.entries} 条 / ${formatMiB(metrics.modulepreload.totalBytes)} (${metrics.modulepreload.totalBytes} B)`,
      `≤ ${bm.maxEntries} 条 / ≤ ${formatMiB(bm.maxBytes)} (${bm.maxBytes} B)`,
      ok,
      ok ? "通过" : "违规（预加载条目数或总字节上升）",
      details,
    );
  }

  // 11) CSS !important
  {
    const bm = b.cssImportant;
    const ok = metrics.cssImportant.count <= bm.maxCount;
    pushItem(
      "cssImportant",
      "CSS !important（排除注释）",
      `${metrics.cssImportant.count}`,
      `≤ ${bm.maxCount}`,
      ok,
      ok ? "通过" : "违规（!important 数量上升）",
      ok ? [] : [`数量超基线：${metrics.cssImportant.count} > ${bm.maxCount}`],
    );
  }

  // 12) 前端大文件行数
  {
    const bm = b.frontendLargeFileLines;
    const maxByFile = bm.maxByFile || {};
    const details = [];
    const curParts = [];
    const baseParts = [];
    for (const file of Object.keys(maxByFile).sort(compareAscii)) {
      const cur = metrics.frontendLargeFileLines.byFile[file] ?? 0;
      const cap = maxByFile[file];
      const shortName = file.split("/").pop();
      curParts.push(`${shortName}=${cur}`);
      baseParts.push(`${shortName}≤${cap}`);
      if (cur > cap) details.push(`${file} 行数超基线：${cur} > ${cap}`);
    }
    const ok = details.length === 0;
    pushItem(
      "frontendLargeFileLines",
      "前端大文件行数",
      curParts.join(", "),
      baseParts.join(", "),
      ok,
      ok ? "通过" : "违规（受监控前端大文件行数上升）",
      details,
    );
  }

  // 13) runtime_contexts.rs pub(crate) 字段数
  {
    const bm = b.runtimeContextsPubCrateFields;
    const details = [];
    if (metrics.runtimeContextsPubCrateFields.missing) {
      details.push(`未找到文件：${RUNTIME_CONTEXTS_REL_PATH}`);
    }
    if (metrics.runtimeContextsPubCrateFields.count > bm.maxCount) {
      details.push(`字段数超基线：${metrics.runtimeContextsPubCrateFields.count} > ${bm.maxCount}`);
    }
    const ok = details.length === 0;
    pushItem(
      "runtimeContextsPubCrateFields",
      "runtime_contexts.rs pub(crate) 字段数",
      `${metrics.runtimeContextsPubCrateFields.count}`,
      `≤ ${bm.maxCount}`,
      ok,
      ok ? "通过" : "违规（pub(crate) 字段数上升或文件缺失）",
      details,
    );
  }

  // 14) ARCH-R14 / ARCH-R19: 直接引用内部键常量名或键值字面量（只降不升，目标 0）
  if (b.directInternalKeyAccess) {
    const bm = b.directInternalKeyAccess;
    const cur = metrics.directInternalKeyAccess.count;
    const ok = cur <= bm.maxCount;
    const byKind = metrics.directInternalKeyAccess.byKind || {};
    const kindSummary = Object.entries(byKind)
      .sort((a, c) => compareAscii(a[0], c[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    pushItem(
      "directInternalKeyAccess",
      "Rust 生产直接读写内部键",
      kindSummary ? `${cur}（${kindSummary}）` : `${cur}`,
      `≤ ${bm.maxCount}（目标 0）`,
      ok,
      ok ? "通过" : "违规（直接读写内部键次数上升）",
      ok
        ? []
        : [`数量超基线：${cur} > ${bm.maxCount}`, ...metrics.directInternalKeyAccess.hits.slice(0, 20).map(h => `${h.file}:${h.line} [${h.kind}] ${h.key}`)],
    );
  }

  // 15) ARCH-R14: 旧窗口字段引用（只降不升，目标 0）
  if (b.legacyWindowStateFields) {
    const bm = b.legacyWindowStateFields;
    const cur = metrics.legacyWindowStateFields.count;
    const ok = cur <= bm.maxCount;
    pushItem(
      "legacyWindowStateFields",
      "旧窗口字段引用（historyCursor 等 4 字段）",
      `${cur}`,
      `≤ ${bm.maxCount}（目标 0）`,
      ok,
      ok ? "通过" : "违规（旧窗口字段引用次数上升）",
      ok ? [] : [`数量超基线：${cur} > ${bm.maxCount}`],
    );
  }

  // 16) ARCH-R14: 相对模块导入兜底（只降不升，目标 0）
  if (b.importFallbackChecks) {
    const bm = b.importFallbackChecks;
    const cur = metrics.importFallbackChecks.count;
    const ok = cur <= bm.maxCount;
    pushItem(
      "importFallbackChecks",
      "前端相对导入兜底（typeof function / ?.()）",
      `${cur}`,
      `≤ ${bm.maxCount}（目标 0）`,
      ok,
      ok ? "通过" : "违规（相对导入兜底次数上升）",
      ok ? [] : [`数量超基线：${cur} > ${bm.maxCount}`, ...metrics.importFallbackChecks.hits.slice(0, 10).map(h => `${h.file}:${h.line} ${h.expr}`)],
    );
  }

  // 17) ARCH-R14: 退役期限必须晚于当天且高于当前版本（不设豁免名单）
  if (metrics.retirementDeadlines) {
    const rd = metrics.retirementDeadlines;
    const ok = rd.count === 0;
    const details = ok ? [] : rd.violations.map(v => `${v.source}:${v.line} ${v.reason}`);
    pushItem(
      "retirementDeadlines",
      `退役期限合规（> ${rd.today} 且 > v${rd.currentVersion}）`,
      `${rd.count} 处违规`,
      "0 处违规（无豁免）",
      ok,
      ok ? "通过" : "违规（存在已过期或不高于当前版本的退役期限）",
      details,
    );
  }

  // 18) ARCH-R20: 生产 Rust 测试条件分叉数（#[cfg(not(test))] 与 cfg!(test)，只降不升）
  if (b.rustProductionTestCfgForks) {
    const bm = b.rustProductionTestCfgForks;
    const cur = metrics.rustProductionTestCfgForks.count;
    const ok = cur <= bm.maxCount;
    const byKind = metrics.rustProductionTestCfgForks.byKind || {};
    const kindSummary = Object.entries(byKind)
      .sort((a, c) => compareAscii(a[0], c[0]))
      .map(([k, v]) => `${k}=${v}`)
      .join(", ");
    pushItem(
      "rustProductionTestCfgForks",
      "Rust 生产测试条件分叉（cfg(not(test)) / cfg!(test)）",
      kindSummary ? `${cur}（${kindSummary}）` : `${cur}`,
      `≤ ${bm.maxCount}`,
      ok,
      ok ? "通过" : "违规（生产 Rust 测试条件分叉数上升）",
      ok
        ? []
        : [
            `数量超基线：${cur} > ${bm.maxCount}`,
            ...metrics.rustProductionTestCfgForks.hits.slice(0, 15).map(h => `${h.file}:${h.line} [${h.kind}] ${h.expr}`),
          ],
    );
  }

  // 19) ARCH-R23: jscpd 四范围重复行数（各自设基线，只降不升）
  if (b.duplicatedLines) {
    const maxByScope = b.duplicatedLines.maxByScope || {};
    const dup = metrics.duplicatedLines || { ok: false, toolError: "未采集 duplicatedLines 指标", byScope: {} };
    for (const scope of DUPLICATION_SCOPES) {
      const cap = maxByScope[scope.id];
      const scopeData = dup.byScope?.[scope.id] || null;
      const details = [];
      if (typeof cap !== "number" || !Number.isFinite(cap)) {
        details.push(`基线缺少 ${scope.label}（${scope.id}）重复行数上限`);
      }
      if (dup.toolError) {
        details.push(dup.toolError);
      } else if (!scopeData) {
        details.push(`缺少 ${scope.label}（${scope.id}）jscpd 统计结果`);
      } else if (typeof cap === "number" && scopeData.duplicatedLines > cap) {
        details.push(`重复行数超基线：${scopeData.duplicatedLines} > ${cap}`);
      }
      const ok = details.length === 0;
      const currentDisplay = scopeData ? `${scopeData.duplicatedLines} 行（${scopeData.clones} 处 / ${scopeData.sources} 文件）` : "执行异常";
      const baselineDisplay = typeof cap === "number" ? `≤ ${cap} 行` : "未配置";
      pushItem(
        `duplicatedLines:${scope.id}`,
        `重复行数（${scope.label}）`,
        currentDisplay,
        baselineDisplay,
        ok,
        ok ? "通过" : `违规（${scope.label}重复行数上升或 jscpd 执行异常）`,
        details,
      );
    }
  }

  // 20) ARCH-R32: ast-grep 锁定规则（已合并的共用函数不得在原位置重新定义；规则单测必须通过）
  if (b.duplicateLock) {
    const cap = b.duplicateLock.maxViolations;
    const lock = metrics.duplicateLock || failureLockMetric("未采集 duplicateLock 指标");
    const details = [];
    if (typeof cap !== "number" || !Number.isFinite(cap)) {
      details.push("基线缺少 duplicateLock.maxViolations");
    }
    if (lock.toolError) {
      details.push(lock.toolError);
    } else if (typeof cap === "number" && lock.violations.length > cap) {
      details.push(`锁定规则命中 ${lock.violations.length} 处，超过基线 ${cap}`);
      details.push(...lock.violations.slice(0, 15).map(v => `${v.file}:${v.line} [${v.ruleId}] ${v.text}`));
    }
    const lockOk = details.length === 0;
    pushItem(
      "duplicateLock:violations",
      "重复实现锁定规则命中数",
      lock.toolError ? "执行异常" : `${lock.violations.length} 处`,
      typeof cap === "number" ? `≤ ${cap} 处` : "未配置",
      lockOk,
      lockOk ? "通过" : "违规（已合并的共用函数被重新定义，或 ast-grep 执行异常）",
      details,
    );
    if (!lock.toolError) {
      pushItem(
        "duplicateLock:ruleTests",
        "重复实现锁定规则单测",
        lock.ruleTests.ok ? "全部通过" : "存在失败",
        "必须全部通过",
        lock.ruleTests.ok,
        lock.ruleTests.ok ? "通过" : "违规（锁定规则自身的 valid/invalid 用例未通过）",
        lock.ruleTests.ok ? [] : [lock.ruleTests.summary],
      );
    }
  }

  // 21) ARCH-R30: 前端测试内联模拟数（只降不升）
  if (b.frontendTestInlineMocks) {
    const bm = b.frontendTestInlineMocks;
    const cur = metrics.frontendTestInlineMocks;
    const details = [];
    if (!cur || !cur.ok) {
      details.push(cur?.toolError || "前端测试内联模拟数统计未执行");
    } else {
      if (typeof bm.maxTotal === "number" && cur.total > bm.maxTotal) {
        details.push(`内联模拟总数超基线：${cur.total} > ${bm.maxTotal}`);
      }
      if (typeof bm.maxTop10Total === "number" && cur.top10Total > bm.maxTop10Total) {
        details.push(`前 10 高频模块内联模拟合计超基线：${cur.top10Total} > ${bm.maxTop10Total}`);
      }
      if (details.length > 0) {
        const topFiles = Object.entries(cur.byFile || {})
          .sort((a, c) => c[1] - a[1] || compareAscii(a[0], c[0]))
          .slice(0, 8)
          .map(([f, n]) => `${f}=${n}`);
        if (topFiles.length > 0) details.push(`主要文件：${topFiles.join(", ")}`);
      }
    }
    const ok = details.length === 0;
    const top10Label = typeof bm.maxTop10Total === "number" ? `（前 10 模块 ${cur?.top10Total ?? "?"} 处）` : "";
    const top10Base = typeof bm.maxTop10Total === "number" ? `（前 10 模块 ≤ ${bm.maxTop10Total} 处）` : "";
    pushItem(
      "frontendTestInlineMocks",
      "前端测试内联模拟数",
      cur?.ok ? `${cur.total} 处${top10Label}` : "执行异常",
      `≤ ${bm.maxTotal} 处${top10Base}`,
      ok,
      ok ? "通过" : "违规（前端测试内联模拟数上升或解析器异常）",
      details,
    );
    const pushHeavyOverrideRatchet = ({ id, label, totalKey, top10Key, byFileKey, maxTotalKey, maxTop10Key, scopeName }) => {
      if (typeof bm[maxTotalKey] !== "number" && typeof bm[maxTop10Key] !== "number") return;
      const heavyDetails = [];
      if (!cur || !cur.ok) {
        heavyDetails.push(cur?.toolError || `${label}统计未执行`);
      } else {
        if (typeof bm[maxTotalKey] === "number" && cur[totalKey] > bm[maxTotalKey]) {
          heavyDetails.push(`${scopeName} 重度单模块覆盖总数超基线：${cur[totalKey]} > ${bm[maxTotalKey]}`);
        }
        if (typeof bm[maxTop10Key] === "number" && cur[top10Key] > bm[maxTop10Key]) {
          heavyDetails.push(`前 10 高频模块重度覆盖合计超基线：${cur[top10Key]} > ${bm[maxTop10Key]}`);
        }
        if (heavyDetails.length > 0) {
          const topHeavyFiles = Object.entries(cur[byFileKey] || {})
            .sort((a, c) => c[1] - a[1] || compareAscii(a[0], c[0]))
            .slice(0, 8)
            .map(([f, n]) => `${f}=${n}`);
          if (topHeavyFiles.length > 0) heavyDetails.push(`主要文件：${topHeavyFiles.join(", ")}`);
        }
      }
      const heavyOk = heavyDetails.length === 0;
      const heavyTop10Label = typeof bm[maxTop10Key] === "number" ? `（前 10 模块 ${cur?.[top10Key] ?? "?"} 处）` : "";
      const heavyTop10Base = typeof bm[maxTop10Key] === "number" ? `（前 10 模块 ≤ ${bm[maxTop10Key]} 处）` : "";
      const heavyBase = typeof bm[maxTotalKey] === "number" ? `≤ ${bm[maxTotalKey]} 处${heavyTop10Base}` : `未设上限${heavyTop10Base}`;
      pushItem(
        id,
        label,
        cur?.ok ? `${cur[totalKey]} 处${heavyTop10Label}` : "执行异常",
        heavyBase,
        heavyOk,
        heavyOk ? "通过" : `违规（${scopeName} 重度单模块覆盖数上升或解析器异常）`,
        heavyDetails,
      );
    };
    // ARCH-R39 S2-2: mockModules(..., overrides) 与 moduleLoader(...) 派生调用重度单模块覆盖监控（>=8 行或 >=4 属性，各自只降不升）
    pushHeavyOverrideRatchet({
      id: "frontendTestInlineMocks:heavyOverrides",
      label: "前端测试 mockModules 重度覆盖数",
      totalKey: "heavyOverrideTotal",
      top10Key: "heavyOverrideTop10Total",
      byFileKey: "heavyOverrideByFile",
      maxTotalKey: "maxHeavyOverrideTotal",
      maxTop10Key: "maxHeavyOverrideTop10Total",
      scopeName: "mockModules",
    });
    pushHeavyOverrideRatchet({
      id: "frontendTestInlineMocks:loaderHeavyOverrides",
      label: "前端测试 moduleLoader 派生重度覆盖数",
      totalKey: "loaderHeavyOverrideTotal",
      top10Key: "loaderHeavyOverrideTop10Total",
      byFileKey: "loaderHeavyOverrideByFile",
      maxTotalKey: "maxLoaderHeavyOverrideTotal",
      maxTop10Key: "maxLoaderHeavyOverrideTop10Total",
      scopeName: "moduleLoader 派生",
    });
  }

  return {
    ok: violations.length === 0,
    items,
    violations,
  };
}

/**
 * 严格单调收紧基线（`--update` 专用）：
 * 只要任一项高于基线或触发白名单违规，立即拒绝更新并返回错误；仅当全部指标未回潮时才允许将基线改小。
 */
export function buildTightenedBaseline(metrics, baselineDoc, meta = {}) {
  const evaluation = evaluateArchRatchets(metrics, baselineDoc);
  if (!evaluation.ok) {
    return {
      ok: false,
      changed: false,
      nextBaseline: null,
      evaluation,
      errors: evaluation.violations.map(v => `${v.label}: ${v.details.join("; ") || v.conclusion}`),
    };
  }

  const prev = baselineDoc.metrics;
  const nextMetrics = structuredClone(prev);
  let changed = false;

  // 1) rustfmt
  const curFmtFiles = [...metrics.rustfmt.unformattedFiles].sort(compareAscii);
  if (curFmtFiles.length < prev.rustfmt.maxUnformattedFiles || curFmtFiles.length < (prev.rustfmt.allowedFiles || []).length) {
    nextMetrics.rustfmt.maxUnformattedFiles = Math.min(prev.rustfmt.maxUnformattedFiles, curFmtFiles.length);
    nextMetrics.rustfmt.allowedFiles = curFmtFiles;
    changed = true;
  }

  // 1b) frontendFormat
  if (prev.frontendFormat && metrics.frontendFormat) {
    const curFrontendFmtFiles = [...metrics.frontendFormat.unformattedFiles].sort(compareAscii);
    if (curFrontendFmtFiles.length < prev.frontendFormat.maxUnformattedFiles || curFrontendFmtFiles.length < (prev.frontendFormat.allowedFiles || []).length) {
      nextMetrics.frontendFormat.maxUnformattedFiles = Math.min(prev.frontendFormat.maxUnformattedFiles, curFrontendFmtFiles.length);
      nextMetrics.frontendFormat.allowedFiles = curFrontendFmtFiles;
      changed = true;
    }
  }

  // 2) ≥500 行生产函数
  const cur500Ids = metrics.rustFunctionsGte500.functions.map(f => f.id).sort(compareAscii);
  if (metrics.rustFunctionsGte500.count < prev.rustFunctionsGte500.maxCount || cur500Ids.length < (prev.rustFunctionsGte500.allowedFunctions || []).length) {
    nextMetrics.rustFunctionsGte500.maxCount = Math.min(prev.rustFunctionsGte500.maxCount, metrics.rustFunctionsGte500.count);
    nextMetrics.rustFunctionsGte500.allowedFunctions = cur500Ids;
    changed = true;
  }

  // 3) ≥300 行生产函数
  if (metrics.rustFunctionsGte300.count < prev.rustFunctionsGte300.maxCount) {
    nextMetrics.rustFunctionsGte300.maxCount = metrics.rustFunctionsGte300.count;
    changed = true;
  }

  // 4) "_" 内部键字面量
  const curKeys = [...metrics.internalUnderscoreKeys.keys].sort(compareAscii);
  if (
    metrics.internalUnderscoreKeys.occurrences < prev.internalUnderscoreKeys.maxOccurrences ||
    curKeys.length < (prev.internalUnderscoreKeys.allowedKeys || []).length
  ) {
    nextMetrics.internalUnderscoreKeys.maxOccurrences = Math.min(prev.internalUnderscoreKeys.maxOccurrences, metrics.internalUnderscoreKeys.occurrences);
    nextMetrics.internalUnderscoreKeys.allowedKeys = curKeys;
    changed = true;
  }

  // 5) mut unwrap/expect
  if (metrics.mutUnwrapOrExpect.count < prev.mutUnwrapOrExpect.maxCount) {
    nextMetrics.mutUnwrapOrExpect.maxCount = metrics.mutUnwrapOrExpect.count;
    changed = true;
  }

  // 6) 错误文本子串判断（绝不自动扩大 adapterAllowlist）
  if (metrics.errorTextSubstringChecks.count < prev.errorTextSubstringChecks.maxCount) {
    nextMetrics.errorTextSubstringChecks.maxCount = metrics.errorTextSubstringChecks.count;
    changed = true;
  }

  // 7) elves-data 直接打开 SQLite
  if (metrics.elvesDataDirectSqliteOpen.count < prev.elvesDataDirectSqliteOpen.maxCount) {
    nextMetrics.elvesDataDirectSqliteOpen.maxCount = metrics.elvesDataDirectSqliteOpen.count;
    changed = true;
  }

  // 8) 测试读取前端源码文本
  const nextTestByFile = {};
  for (const file of Object.keys(prev.testHarnessJsSourceReads.maxByFile || {}).sort(compareAscii)) {
    const prevCap = prev.testHarnessJsSourceReads.maxByFile[file];
    const curVal = metrics.testHarnessJsSourceReads.byFile[file] || 0;
    const tightened = Math.min(prevCap, curVal);
    if (tightened < prevCap) changed = true;
    if (tightened > 0) nextTestByFile[file] = tightened;
  }
  if (metrics.testHarnessJsSourceReads.total < prev.testHarnessJsSourceReads.maxTotal) {
    nextMetrics.testHarnessJsSourceReads.maxTotal = metrics.testHarnessJsSourceReads.total;
    changed = true;
  }
  nextMetrics.testHarnessJsSourceReads.maxByFile = nextTestByFile;

  // 9) export let
  if (metrics.frontendExportLet.count < prev.frontendExportLet.maxCount) {
    nextMetrics.frontendExportLet.maxCount = metrics.frontendExportLet.count;
    changed = true;
  }

  // 10) modulepreload
  if (metrics.modulepreload.entries < prev.modulepreload.maxEntries) {
    nextMetrics.modulepreload.maxEntries = metrics.modulepreload.entries;
    changed = true;
  }
  if (metrics.modulepreload.totalBytes < prev.modulepreload.maxBytes) {
    nextMetrics.modulepreload.maxBytes = metrics.modulepreload.totalBytes;
    changed = true;
  }

  // 11) CSS !important
  if (metrics.cssImportant.count < prev.cssImportant.maxCount) {
    nextMetrics.cssImportant.maxCount = metrics.cssImportant.count;
    changed = true;
  }

  // 12) 前端大文件行数
  for (const file of Object.keys(prev.frontendLargeFileLines.maxByFile || {}).sort(compareAscii)) {
    const prevCap = prev.frontendLargeFileLines.maxByFile[file];
    const curVal = metrics.frontendLargeFileLines.byFile[file] ?? 0;
    if (curVal < prevCap) {
      nextMetrics.frontendLargeFileLines.maxByFile[file] = curVal;
      changed = true;
    }
  }

  // 13) runtime_contexts.rs pub(crate) 字段数
  if (metrics.runtimeContextsPubCrateFields.count < prev.runtimeContextsPubCrateFields.maxCount) {
    nextMetrics.runtimeContextsPubCrateFields.maxCount = metrics.runtimeContextsPubCrateFields.count;
    changed = true;
  }

  // 14) ARCH-R14: 直接读写内部键
  if (prev.directInternalKeyAccess && metrics.directInternalKeyAccess.count < prev.directInternalKeyAccess.maxCount) {
    nextMetrics.directInternalKeyAccess.maxCount = metrics.directInternalKeyAccess.count;
    changed = true;
  }

  // 15) ARCH-R14: 旧窗口字段引用
  if (prev.legacyWindowStateFields && metrics.legacyWindowStateFields.count < prev.legacyWindowStateFields.maxCount) {
    nextMetrics.legacyWindowStateFields.maxCount = metrics.legacyWindowStateFields.count;
    changed = true;
  }

  // 16) ARCH-R14: 相对导入兜底
  if (prev.importFallbackChecks && metrics.importFallbackChecks.count < prev.importFallbackChecks.maxCount) {
    nextMetrics.importFallbackChecks.maxCount = metrics.importFallbackChecks.count;
    changed = true;
  }

  // 18) ARCH-R20: 生产 Rust 测试条件分叉数
  if (prev.rustProductionTestCfgForks && metrics.rustProductionTestCfgForks.count < prev.rustProductionTestCfgForks.maxCount) {
    nextMetrics.rustProductionTestCfgForks.maxCount = metrics.rustProductionTestCfgForks.count;
    changed = true;
  }

  // 19) ARCH-R23: jscpd 四范围重复行数（各自严格单调收紧）
  if (prev.duplicatedLines?.maxByScope && metrics.duplicatedLines?.byScope) {
    for (const scope of DUPLICATION_SCOPES) {
      const prevCap = prev.duplicatedLines.maxByScope[scope.id];
      const curVal = metrics.duplicatedLines.byScope[scope.id]?.duplicatedLines;
      if (typeof prevCap === "number" && typeof curVal === "number" && curVal < prevCap) {
        nextMetrics.duplicatedLines.maxByScope[scope.id] = curVal;
        changed = true;
      }
    }
  }

  // 20) ARCH-R30: 前端测试内联模拟数（严格单调收紧）
  if (prev.frontendTestInlineMocks && metrics.frontendTestInlineMocks?.ok) {
    if (typeof prev.frontendTestInlineMocks.maxTotal === "number" && metrics.frontendTestInlineMocks.total < prev.frontendTestInlineMocks.maxTotal) {
      nextMetrics.frontendTestInlineMocks.maxTotal = metrics.frontendTestInlineMocks.total;
      changed = true;
    }
    if (
      typeof prev.frontendTestInlineMocks.maxTop10Total === "number" &&
      metrics.frontendTestInlineMocks.top10Total < prev.frontendTestInlineMocks.maxTop10Total
    ) {
      nextMetrics.frontendTestInlineMocks.maxTop10Total = metrics.frontendTestInlineMocks.top10Total;
      changed = true;
    }
    if (
      typeof prev.frontendTestInlineMocks.maxHeavyOverrideTotal === "number" &&
      typeof metrics.frontendTestInlineMocks.heavyOverrideTotal === "number" &&
      metrics.frontendTestInlineMocks.heavyOverrideTotal < prev.frontendTestInlineMocks.maxHeavyOverrideTotal
    ) {
      nextMetrics.frontendTestInlineMocks.maxHeavyOverrideTotal = metrics.frontendTestInlineMocks.heavyOverrideTotal;
      changed = true;
    }
    if (
      typeof prev.frontendTestInlineMocks.maxHeavyOverrideTop10Total === "number" &&
      typeof metrics.frontendTestInlineMocks.heavyOverrideTop10Total === "number" &&
      metrics.frontendTestInlineMocks.heavyOverrideTop10Total < prev.frontendTestInlineMocks.maxHeavyOverrideTop10Total
    ) {
      nextMetrics.frontendTestInlineMocks.maxHeavyOverrideTop10Total = metrics.frontendTestInlineMocks.heavyOverrideTop10Total;
      changed = true;
    }
    if (
      typeof prev.frontendTestInlineMocks.maxLoaderHeavyOverrideTotal === "number" &&
      typeof metrics.frontendTestInlineMocks.loaderHeavyOverrideTotal === "number" &&
      metrics.frontendTestInlineMocks.loaderHeavyOverrideTotal < prev.frontendTestInlineMocks.maxLoaderHeavyOverrideTotal
    ) {
      nextMetrics.frontendTestInlineMocks.maxLoaderHeavyOverrideTotal = metrics.frontendTestInlineMocks.loaderHeavyOverrideTotal;
      changed = true;
    }
    if (
      typeof prev.frontendTestInlineMocks.maxLoaderHeavyOverrideTop10Total === "number" &&
      typeof metrics.frontendTestInlineMocks.loaderHeavyOverrideTop10Total === "number" &&
      metrics.frontendTestInlineMocks.loaderHeavyOverrideTop10Total < prev.frontendTestInlineMocks.maxLoaderHeavyOverrideTop10Total
    ) {
      nextMetrics.frontendTestInlineMocks.maxLoaderHeavyOverrideTop10Total = metrics.frontendTestInlineMocks.loaderHeavyOverrideTop10Total;
      changed = true;
    }
  }

  const nextBaseline = {
    ...baselineDoc,
    ...(changed && meta.commit ? { baselineCommit: meta.commit } : {}),
    ...(changed && meta.updatedAt ? { measuredAt: meta.updatedAt } : {}),
    metrics: nextMetrics,
  };

  return {
    ok: true,
    changed,
    nextBaseline,
    evaluation,
    errors: [],
  };
}

export function formatRatchetReport(evaluation, baselineDoc) {
  const lines = [];
  const commit = baselineDoc?.baselineCommit || "unknown";
  lines.push(`Elves 架构棘轮门禁校验（基线提交：${commit}）`);
  lines.push("--------------------------------------------------------------------------------");
  for (const item of evaluation.items) {
    const tag = item.ok ? "通过" : "违规";
    lines.push(`[${tag}] ${item.label} | 当前值: ${item.current} | 基线值: ${item.baseline} | 结论: ${item.conclusion}`);
    for (const detail of item.details) {
      lines.push(`       -> ${detail}`);
    }
  }
  lines.push("--------------------------------------------------------------------------------");
  lines.push(
    evaluation.ok
      ? `总结论：通过（${evaluation.items.length}/${evaluation.items.length} 项满足基线约束）`
      : `总结论：失败（${evaluation.violations.length}/${evaluation.items.length} 项违规）`,
  );
  return lines.join("\n");
}

// ============================================================================
// CLI 入口
// ============================================================================

function parseCliArgs(argv) {
  const opts = {
    update: false,
    json: false,
    root: resolve(import.meta.dirname, ".."),
    baseline: null,
    commit: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--update") opts.update = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--root" && argv[i + 1]) opts.root = resolve(argv[++i]);
    else if (arg === "--baseline" && argv[i + 1]) opts.baseline = resolve(argv[++i]);
    else if (arg === "--commit" && argv[i + 1]) opts.commit = argv[++i];
    else {
      throw new Error(`不支持的参数：${arg}`);
    }
  }
  if (!opts.baseline) {
    opts.baseline = join(opts.root, DEFAULT_BASELINE_REL_PATH);
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2), options = {}) {
  const cli = parseCliArgs(argv);
  if (!existsSync(cli.baseline)) {
    throw new Error(`未找到基线文件：${cli.baseline}`);
  }
  const baselineDoc = JSON.parse(readFileSync(cli.baseline, "utf8"));
  const trackedLargeFiles = Object.keys(baselineDoc?.metrics?.frontendLargeFileLines?.maxByFile || {});
  const collectDuplication =
    typeof options.collectDuplication === "boolean"
      ? options.collectDuplication
      : Boolean(baselineDoc?.metrics?.duplicatedLines) || typeof options.duplicationRunner === "function";
  const collectDuplicateLock =
    typeof options.collectDuplicateLock === "boolean"
      ? options.collectDuplicateLock
      : Boolean(baselineDoc?.metrics?.duplicateLock) || typeof options.lockRunner === "function";
  const collectInlineMocks =
    typeof options.collectInlineMocks === "boolean"
      ? options.collectInlineMocks
      : Boolean(baselineDoc?.metrics?.frontendTestInlineMocks) || typeof options.inlineMockRunner === "function";
  const metrics = collectArchRatchetMetrics(cli.root, {
    ...options,
    collectDuplication,
    collectDuplicateLock,
    collectInlineMocks,
    top10Modules: baselineDoc?.metrics?.frontendTestInlineMocks?.top10Modules || TOP10_INLINE_MOCK_MODULES,
    errorAdapterAllowlist: baselineDoc?.metrics?.errorTextSubstringChecks?.adapterAllowlist || [],
    largeFrontendFiles: trackedLargeFiles.length > 0 ? trackedLargeFiles : DEFAULT_LARGE_FRONTEND_FILES,
  });

  if (cli.update) {
    const res = buildTightenedBaseline(metrics, baselineDoc, {
      commit: cli.commit,
      updatedAt: new Date().toISOString().slice(0, 10),
    });
    if (!res.ok) {
      if (cli.json) {
        console.error(JSON.stringify({ ok: false, updated: false, evaluation: res.evaluation }, null, 2));
      } else {
        console.error(formatRatchetReport(res.evaluation, baselineDoc));
        console.error("拒绝 --update：存在高于基线的指标，禁止调高任何基线值。");
      }
      return 1;
    }
    if (res.changed) {
      writeFileSync(cli.baseline, `${JSON.stringify(res.nextBaseline, null, 2)}\n`, "utf8");
    }
    if (cli.json) {
      console.log(JSON.stringify({ ok: true, updated: res.changed, evaluation: res.evaluation }, null, 2));
    } else {
      console.log(formatRatchetReport(res.evaluation, res.nextBaseline));
      console.log(res.changed ? `已收紧并写入基线：${cli.baseline}` : "基线已处于最紧状态，无需写入。");
    }
    return 0;
  }

  const evaluation = evaluateArchRatchets(metrics, baselineDoc);
  if (cli.json) {
    console.log(JSON.stringify({ ok: evaluation.ok, evaluation }, null, 2));
  } else {
    console.log(formatRatchetReport(evaluation, baselineDoc));
  }
  return evaluation.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`check-arch-ratchets 执行失败：${err?.message || err}`);
    process.exitCode = 1;
  }
}
