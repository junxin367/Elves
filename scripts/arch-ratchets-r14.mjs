/**
 * ARCH-R14 / ARCH-R19 门禁口径补强模块（零外部依赖）。
 *
 * 用户与复核执行要求（见 `docs/待跟进/2026-12-12-ARCH-二次复核返工执行提示词.md` R19 与 R14）：
 * 1. directInternalKeyAccess：动态解析 `crates/elves-protocol-types/src/internal_keys.rs` 中全部
 *    `pub const KEY_*: &str = "..."` 的常量名与键值，在 Rust 生产代码（排除测试、`#[cfg(test)]` 块
 *    及 5 个明确豁免模块）中统计两类出现：① 任意位置出现的常量名；② 与常量值相同的字符串字面量（含内嵌 JSON 键），目标 0；
 * 2. importFallbackChecks：统计 `assets/harness`（排除 `vendor/`、`management/`、`app/`）中对相对路径模块导入
 *    （命名导入、默认导入或 `import * as` 命名空间成员）做 `typeof … === "function"` / `!== "function"`
 *    或可选调用 `?.(` 的兜底写法，目标 0；
 * 3. retirementDeadlines：校验源码注释与 `docs/待跟进/架构优化方向索引.md` 退役清理台账中的退役期限
 *    必须同时严格晚于运行当天、严格高于根 `Cargo.toml` 的 `workspace.package.version`（不设豁免名单）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const INTERNAL_KEYS_REL_PATH = "crates/elves-protocol-types/src/internal_keys.rs";

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "..");
const EMBEDDED_INTERNAL_KEY_OBJECT_RE = /"(_[A-Za-z][A-Za-z0-9]*)"\s*:/g;
const INTERNAL_KEY_DECL_RE = /\bpub\s+const\s+(KEY_[A-Z0-9_]+)\s*:\s*&\s*str\s*=\s*"([^"]+)"\s*;/g;

// ARCH-R19：内部键门禁豁免文件仅限以下 5 个模块（常量定义、两个强类型访问器与两个出口清洗模块）。
export const DIRECT_INTERNAL_KEY_EXEMPT_FILES = new Set([
  "crates/elves-protocol-types/src/internal_keys.rs",
  "crates/elves-protocol-types/src/item_ref.rs",
  "crates/elves-harness/src/item_ref.rs",
  "crates/elves-protocol-types/src/public_sanitize.rs",
  "crates/elves-harness/src/public_sanitize.rs",
]);

const COMPARE_EQ_OPS = new Set(["===", "!==", "==", "!="]);

const RETIREMENT_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/g;
const RETIREMENT_VERSION_RE = /\bv(\d+\.\d+(?:\.\d+)?)\b/gi;
const RETIREMENT_CLAUSE_MARKER_RE = /(?:计划退役|退役期限|退役基准|退役版本|退役日期)/;

function normalizeRelPath(relPath) {
  return String(relPath || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "");
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function findMatchingDelim(tokens, openIdx, openCh, closeCh) {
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

function stripRustCommentsForConstParse(source) {
  const src = String(source || "");
  let out = "";
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (blockDepth > 0) {
      if (ch === "/" && next === "*") {
        blockDepth++;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockDepth--;
        i += 2;
      } else {
        if (ch === "\n") out += "\n";
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * 解析 `internal_keys.rs` 中全部 `pub const KEY_*: &str = "..."` 常量名与键值。
 */
export function parseInternalKeyDefinitions(source) {
  const cleaned = stripRustCommentsForConstParse(source);
  const names = new Set();
  const values = new Set();
  const nameToValue = new Map();
  INTERNAL_KEY_DECL_RE.lastIndex = 0;
  let match;
  while ((match = INTERNAL_KEY_DECL_RE.exec(cleaned)) !== null) {
    const [, name, value] = match;
    names.add(name);
    values.add(value);
    nameToValue.set(name, value);
  }
  return { names, values, nameToValue };
}

const cachedInternalKeyDefsByPath = new Map();

export function loadInternalKeyDefinitions(repoRoot = DEFAULT_REPO_ROOT) {
  const candidate = join(resolve(repoRoot), INTERNAL_KEYS_REL_PATH);
  const targetPath = existsSync(candidate) ? candidate : join(DEFAULT_REPO_ROOT, INTERNAL_KEYS_REL_PATH);
  if (!existsSync(targetPath)) {
    throw new Error(`未找到内部键常量真源文件：${targetPath}`);
  }
  const raw = readFileSync(targetPath, "utf8");
  const cached = cachedInternalKeyDefsByPath.get(targetPath);
  if (cached && cached.raw === raw) {
    return cached.defs;
  }
  const defs = parseInternalKeyDefinitions(raw);
  if (defs.names.size === 0) {
    throw new Error(`内部键常量真源文件未解析到任何 pub const KEY_* 定义：${targetPath}`);
  }
  cachedInternalKeyDefsByPath.set(targetPath, { raw, defs });
  return defs;
}

/**
 * 统计 Rust 生产代码中直接引用内部键常量名或与常量值相同字面量的全部出现（ARCH-R19）：
 * 1) 常量名出现在生产代码 token 流的任意位置（`use` 导入、`internal_keys::KEY_X` 路径、数组元素、
 *    比较、`match` 分支、任意函数实参、常量别名、索引、循环变量等）；
 * 2) 与常量值相同的字符串字面量（含原始字符串内嵌 JSON 对象键 `r#"{"_key": ...}"#`）；
 * 3) 值不在常量表里的下划线字面量（如 `"_meta"`、`"_default"`、`"_unknown"`）不计入。
 */
export function collectDirectInternalKeyAccess(tokens, fileRel, options = {}) {
  const rel = normalizeRelPath(fileRel);
  if (DIRECT_INTERNAL_KEY_EXEMPT_FILES.has(rel)) {
    return [];
  }
  const defs = options.internalKeyDefs || loadInternalKeyDefinitions(options.repoRoot || DEFAULT_REPO_ROOT);

  const hits = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === "ident" && defs.names.has(t.text)) {
      hits.push({
        file: rel,
        line: t.line,
        kind: "const_ref",
        key: t.text,
      });
      continue;
    }
    if (t.kind !== "string") continue;
    if (defs.values.has(t.value)) {
      hits.push({
        file: rel,
        line: t.line,
        kind: "literal",
        key: t.value,
      });
      continue;
    }
    EMBEDDED_INTERNAL_KEY_OBJECT_RE.lastIndex = 0;
    let m;
    while ((m = EMBEDDED_INTERNAL_KEY_OBJECT_RE.exec(t.value)) !== null) {
      const key = m[1];
      if (!defs.values.has(key)) continue;
      hits.push({
        file: rel,
        line: t.line,
        kind: "embedded_literal",
        key,
      });
    }
  }

  return hits;
}

/**
 * 收集单个 JS 模块中 `export let a = ..., b = ...` 导出的可变绑定名集合。
 * 这些绑定（如 `loginPageCleanup = null`、`syncAppearanceThemeControls = null`）在运行时合法为空，
 * 对它们做 `fn?.()` 或 `typeof fn === "function"` 属于运行时可空回调判空，不是针对静态模块导出的导入兜底。
 */
export function collectExportedLetNames(source, tokenizeJs) {
  const tokens = tokenizeJs(source);
  const names = new Set();
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (
      tokens[i].kind === "ident" &&
      tokens[i].text === "export" &&
      tokens[i + 1].kind === "ident" &&
      tokens[i + 1].text === "let" &&
      tokens[i - 1]?.text !== "."
    ) {
      let j = i + 2;
      let paren = 0;
      let bracket = 0;
      let brace = 0;
      let expectName = true;
      while (j < tokens.length) {
        const tk = tokens[j];
        if (tk.kind === "punct") {
          if (tk.text === "(") paren++;
          else if (tk.text === ")") paren = Math.max(0, paren - 1);
          else if (tk.text === "[") bracket++;
          else if (tk.text === "]") bracket = Math.max(0, bracket - 1);
          else if (tk.text === "{") brace++;
          else if (tk.text === "}") brace = Math.max(0, brace - 1);
          else if (tk.text === ";" && paren === 0 && bracket === 0 && brace === 0) break;
          else if (tk.text === "," && paren === 0 && bracket === 0 && brace === 0) {
            expectName = true;
            j++;
            continue;
          } else if (tk.text === "=" && paren === 0 && bracket === 0 && brace === 0) {
            expectName = false;
          }
        } else if (paren === 0 && bracket === 0 && brace === 0 && expectName && tk.kind === "ident") {
          names.add(tk.text);
          expectName = false;
        } else if (
          paren === 0 &&
          bracket === 0 &&
          brace === 0 &&
          j > i + 2 &&
          tk.line > tokens[j - 1].line &&
          tk.kind === "ident" &&
          ["export", "import", "function", "const", "let", "var", "class", "if", "for", "return"].includes(tk.text) &&
          tokens[j - 1].text !== "," &&
          tokens[j - 1].text !== "="
        ) {
          break;
        }
        j++;
      }
      i = j;
    }
  }
  return names;
}

function collectRelativeImports(tokens, fileAbsPath = null) {
  const directImports = new Map(); // localName -> { spec, origName, targetAbs }
  const namespaceImports = new Map(); // localName -> { spec, targetAbs }
  const baseDir = fileAbsPath ? dirname(fileAbsPath) : null;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "ident" || t.text !== "import") continue;
    // 跳过动态 import(...)、import.meta、属性访问 `.import`
    if (tokens[i - 1]?.text === "." || tokens[i - 1]?.text === "?.") continue;
    const next = tokens[i + 1];
    if (!next || next.text === "(" || next.text === "." || next.kind === "string") continue;

    // 扫描到 `from "<spec>"`
    let fromIdx = -1;
    let braceDepth = 0;
    for (let k = i + 1; k < tokens.length; k++) {
      const tk = tokens[k];
      if (tk.text === "{") braceDepth++;
      else if (tk.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tk.text === ";" && braceDepth === 0) break;
      else if (braceDepth === 0 && tk.kind === "ident" && tk.text === "from" && tokens[k + 1]?.kind === "string") {
        fromIdx = k;
        break;
      }
    }
    if (fromIdx < 0) continue;

    const spec = tokens[fromIdx + 1].value;
    if ((!spec.startsWith("./") && !spec.startsWith("../")) || spec.includes("/vendor/")) {
      i = fromIdx + 1;
      continue;
    }
    const targetAbs = baseDir ? normalizeRelPath(resolve(baseDir, spec)) : null;

    // 解析 import 子句 [i+1, fromIdx)
    let k = i + 1;
    while (k < fromIdx) {
      const tk = tokens[k];
      if (tk.text === ",") {
        k++;
        continue;
      }
      if (tk.text === "*" && tokens[k + 1]?.kind === "ident" && tokens[k + 1].text === "as" && tokens[k + 2]?.kind === "ident") {
        namespaceImports.set(tokens[k + 2].text, { spec, targetAbs });
        k += 3;
        continue;
      }
      if (tk.text === "{") {
        const closeBrace = findMatchingDelim(tokens, k, "{", "}");
        let m = k + 1;
        while (m < closeBrace) {
          if (tokens[m].text === ",") {
            m++;
            continue;
          }
          // `orig as local` 或 `name`
          if (
            (tokens[m].kind === "ident" || tokens[m].kind === "string") &&
            tokens[m + 1]?.kind === "ident" &&
            tokens[m + 1].text === "as" &&
            tokens[m + 2]?.kind === "ident"
          ) {
            const origName = tokens[m].kind === "string" ? tokens[m].value : tokens[m].text;
            directImports.set(tokens[m + 2].text, { spec, origName, targetAbs });
            m += 3;
            continue;
          }
          if (tokens[m].kind === "ident") {
            directImports.set(tokens[m].text, { spec, origName: tokens[m].text, targetAbs });
          }
          m++;
        }
        k = closeBrace + 1;
        continue;
      }
      if (tk.kind === "ident") {
        // 默认导入（跳过 `import type`）
        if (tk.text !== "type") {
          directImports.set(tk.text, { spec, origName: "default", targetAbs });
        }
      }
      k++;
    }

    i = fromIdx + 1;
  }

  return { directImports, namespaceImports };
}

function isMutableExportTarget(binding, memberName, mutableExportsByAbsPath) {
  if (!binding?.targetAbs || !mutableExportsByAbsPath) return false;
  const set = mutableExportsByAbsPath.get(binding.targetAbs);
  if (!set) return false;
  return set.has(memberName);
}

function matchImportedTargetAt(tokens, startIdx, directImports, namespaceImports, mutableExportsByAbsPath) {
  const first = tokens[startIdx];
  if (!first || first.kind !== "ident") return null;
  if (tokens[startIdx - 1]?.text === "." || tokens[startIdx - 1]?.text === "?.") return null;

  // `ns.prop` / `ns?.prop` / `ns["prop"]`
  if (namespaceImports.has(first.text)) {
    const nsBinding = namespaceImports.get(first.text);
    const op = tokens[startIdx + 1];
    if (op && (op.text === "." || op.text === "?.") && tokens[startIdx + 2]?.kind === "ident") {
      const prop = tokens[startIdx + 2].text;
      if (isMutableExportTarget(nsBinding, prop, mutableExportsByAbsPath)) return null;
      return {
        endIdx: startIdx + 3,
        expr: `${first.text}${op.text}${prop}`,
        usedOptionalMember: op.text === "?.",
      };
    }
    if (op && op.text === "[" && tokens[startIdx + 2]?.kind === "string" && tokens[startIdx + 3]?.text === "]") {
      const prop = tokens[startIdx + 2].value;
      if (isMutableExportTarget(nsBinding, prop, mutableExportsByAbsPath)) return null;
      return {
        endIdx: startIdx + 4,
        expr: `${first.text}[${JSON.stringify(prop)}]`,
        usedOptionalMember: false,
      };
    }
    return null;
  }

  if (directImports.has(first.text)) {
    const binding = directImports.get(first.text);
    if (isMutableExportTarget(binding, binding.origName, mutableExportsByAbsPath)) return null;
    // 若后面继续接 `.member`（如 `importedObj.callback`），则检查对象是属性而非导入函数本身；
    // 只有直接对导入名本身判断 `typeof imported === "function"` 或 `imported?.(` 时才命中。
    const after = tokens[startIdx + 1];
    if (after && (after.text === "." || after.text === "[")) {
      return null;
    }
    return {
      endIdx: startIdx + 1,
      expr: first.text,
      usedOptionalMember: false,
    };
  }

  return null;
}

/**
 * 统计 `assets/harness` 中对相对路径模块导入名字（命名/默认导入，或 `import * as` 成员）的兜底写法（ARCH-R14）：
 * 1) `typeof X === "function"` / `!== "function"` / `== "function"` / `!= "function"`（含反转写法）；
 * 2) `X?.(`、`ns.fn?.(`、`ns?.fn?.(`、`ns?.fn(` 可选调用兜底。
 * 目标模块以 `export let` 导出的运行时可变槽位（如可空清理回调）除外。
 */
export function collectImportFallbackChecks(source, tokenizeJs, options = {}) {
  const tokens = tokenizeJs(source);
  const { directImports, namespaceImports } = collectRelativeImports(tokens, options.fileAbsPath || null);
  if (directImports.size === 0 && namespaceImports.size === 0) {
    return [];
  }
  const mutableExportsByAbsPath = options.mutableExportsByAbsPath || null;

  const hits = [];
  const seenKey = new Set();
  const pushHit = (line, kind, expr) => {
    const key = `${line}:${kind}:${expr}`;
    if (!seenKey.has(key)) {
      seenKey.add(key);
      hits.push({ line, kind, expr });
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // 1a) `typeof <imported> === "function"`（支持 `typeof (<imported>)`）
    if (t.kind === "ident" && t.text === "typeof") {
      let targetStart = i + 1;
      let wrapped = false;
      if (tokens[targetStart]?.text === "(") {
        wrapped = true;
        targetStart++;
      }
      const target = matchImportedTargetAt(tokens, targetStart, directImports, namespaceImports, mutableExportsByAbsPath);
      if (target) {
        let afterIdx = target.endIdx;
        if (wrapped) {
          if (tokens[afterIdx]?.text !== ")") continue;
          afterIdx++;
        }
        const op = tokens[afterIdx];
        const rhs = tokens[afterIdx + 1];
        if (op?.kind === "punct" && COMPARE_EQ_OPS.has(op.text) && rhs?.kind === "string" && rhs.value === "function") {
          pushHit(t.line, "typeof", `typeof ${target.expr} ${op.text} "function"`);
          continue;
        }
        // 1b) 反转写法：`"function" === typeof <imported>`
        const prevOp = tokens[i - 1];
        const prevStr = tokens[i - 2];
        if (prevOp?.kind === "punct" && COMPARE_EQ_OPS.has(prevOp.text) && prevStr?.kind === "string" && prevStr.value === "function") {
          pushHit(t.line, "typeof", `"function" ${prevOp.text} typeof ${target.expr}`);
          continue;
        }
      }
    }

    // 2) 可选调用：`imported?.(` / `ns.fn?.(` / `ns?.fn?.(` / `ns?.fn(`
    if (t.kind === "ident") {
      const target = matchImportedTargetAt(tokens, i, directImports, namespaceImports, mutableExportsByAbsPath);
      if (!target) continue;
      const next = tokens[target.endIdx];
      const next2 = tokens[target.endIdx + 1];
      if (next?.kind === "punct" && next.text === "?." && next2?.kind === "punct" && next2.text === "(") {
        pushHit(t.line, "optional_call", `${target.expr}?.(...)`);
      } else if (target.usedOptionalMember && next?.kind === "punct" && next.text === "(") {
        pushHit(t.line, "optional_call", `${target.expr}(...)`);
      }
    }
  }

  return hits;
}

// ============================================================================
// 退役期限校验（源码注释 + 台账「向后兼容代码退役清理台账」）
// ============================================================================

export function parseSemver(versionStr) {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?$/i.exec(String(versionStr || "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] || 0)];
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function readWorkspacePackageVersion(repoRoot) {
  const cargoPath = join(repoRoot, "Cargo.toml");
  if (!existsSync(cargoPath)) return null;
  const raw = readFileSync(cargoPath, "utf8");
  const lines = raw.split(/\r?\n/);
  let inWorkspacePkg = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inWorkspacePkg = trimmed === "[workspace.package]";
      continue;
    }
    if (inWorkspacePkg) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (m) return m[1].trim();
    }
  }
  return null;
}

/**
 * 提取源码中的所有注释块（含 1-based 起始行号），不把字符串字面量或正则表达式内容误当作注释。
 */
export function extractSourceComments(source, lang) {
  const src = String(source || "");
  const n = src.length;
  const comments = [];
  let i = 0;
  let line = 1;

  function advance(count = 1) {
    for (let k = 0; k < count && i < n; k++) {
      if (src[i] === "\n") line++;
      i++;
    }
  }

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // CSS 仅有块注释和字符串
    if (lang !== "css" && ch === "/" && next === "/") {
      const startLine = line;
      advance(2);
      const start = i;
      while (i < n && src[i] !== "\n") advance();
      comments.push({ line: startLine, text: src.slice(start, i) });
      continue;
    }

    if (ch === "/" && next === "*") {
      const startLine = line;
      advance(2);
      const start = i;
      if (lang === "rust") {
        let depth = 1;
        while (i < n && depth > 0) {
          if (src[i] === "/" && src[i + 1] === "*") {
            depth++;
            advance(2);
          } else if (src[i] === "*" && src[i + 1] === "/") {
            depth--;
            if (depth === 0) break;
            advance(2);
          } else {
            advance();
          }
        }
        comments.push({ line: startLine, text: src.slice(start, i) });
        if (i < n) advance(2);
      } else {
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) advance();
        comments.push({ line: startLine, text: src.slice(start, i) });
        if (i < n) advance(2);
      }
      continue;
    }

    // 跳过 Rust 原始字符串 r#"..."#
    if (
      lang === "rust" &&
      ((ch === "r" && (next === '"' || next === "#")) || ((ch === "b" || ch === "c") && next === "r" && (src[i + 2] === '"' || src[i + 2] === "#")))
    ) {
      const prefixLen = ch === "r" ? 1 : 2;
      let j = i + prefixLen;
      let hashes = 0;
      while (j < n && src[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && src[j] === '"') {
        advance(j - i + 1);
        while (i < n) {
          if (src[i] === '"') {
            let matched = 0;
            while (matched < hashes && src[i + 1 + matched] === "#") matched++;
            if (matched === hashes) {
              advance(1 + hashes);
              break;
            }
          }
          advance();
        }
        continue;
      }
    }

    // 跳过 JS 正则字面量（粗略判定前导非标识符/非右括号字符，避免把正则里的 // 误当注释）
    if (lang === "js" && ch === "/" && next !== "/" && next !== "*") {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && (src[prevIdx] === " " || src[prevIdx] === "\t")) prevIdx--;
      const prevCh = prevIdx >= 0 ? src[prevIdx] : "\n";
      const maybeRegex = !/[A-Za-z0-9_$)\]]/.test(prevCh);
      if (maybeRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && src[j] !== "\n" && src[j] !== "\r") {
          if (src[j] === "\\" && j + 1 < n) {
            j += 2;
            continue;
          }
          if (src[j] === "[") inClass = true;
          else if (src[j] === "]") inClass = false;
          else if (src[j] === "/" && !inClass) {
            closed = true;
            j++;
            while (j < n && /[a-z]/i.test(src[j])) j++;
            break;
          }
          j++;
        }
        if (closed) {
          advance(j - i);
          continue;
        }
      }
    }

    // 跳过字符串与模板字符串（防止字符串内的 "// 退役 2020-01-01" 误报）
    if (ch === '"' || (lang !== "rust" && (ch === "'" || ch === "`"))) {
      const quote = ch;
      advance();
      while (i < n) {
        if (src[i] === "\\" && i + 1 < n) {
          advance(2);
          continue;
        }
        if (src[i] === quote) {
          advance();
          break;
        }
        advance();
      }
      continue;
    }

    advance();
  }

  return comments;
}

function checkRetirementText(text, sourceLabel, line, today, currentSemver, currentVersionRaw, requireDeadline, violations) {
  const dates = [...text.matchAll(RETIREMENT_DATE_RE)].map(m => m[1]);
  const versions = [...text.matchAll(RETIREMENT_VERSION_RE)].map(m => m[1]);

  if (requireDeadline && dates.length === 0 && versions.length === 0) {
    violations.push({
      source: sourceLabel,
      line,
      reason: "声明退役期限但缺少具体版本号或 YYYY-MM-DD 日期",
      excerpt: text.trim().slice(0, 120),
    });
    return;
  }

  for (const date of dates) {
    if (date <= today) {
      violations.push({
        source: sourceLabel,
        line,
        reason: `退役日期已过期或非未来日期：${date} <= ${today}`,
        excerpt: text.trim().slice(0, 120),
      });
    }
  }
  for (const verRaw of versions) {
    const parsed = parseSemver(verRaw);
    if (parsed && currentSemver && compareSemver(parsed, currentSemver) <= 0) {
      violations.push({
        source: sourceLabel,
        line,
        reason: `退役版本不高于当前版本：v${verRaw} <= v${currentVersionRaw}`,
        excerpt: text.trim().slice(0, 120),
      });
    }
  }
}

export function checkRetirementCommentsInSource(source, fileRel, lang, today, currentVersionRaw) {
  const currentSemver = parseSemver(currentVersionRaw);
  const comments = extractSourceComments(source, lang);
  const violations = [];

  for (const c of comments) {
    if (!c.text.includes("退役")) continue;
    // 按句拆分，仅校验含“退役”的分句（避免把同注释前一句的“自 v0.1.3 起启用”误判为退役版本）
    const clauses = c.text.split(/[。；;\n]+/);
    for (const clause of clauses) {
      if (!clause.includes("退役")) continue;
      const hasMarker = RETIREMENT_CLAUSE_MARKER_RE.test(clause);
      const hasDateOrVer = RETIREMENT_DATE_RE.test(clause) || RETIREMENT_VERSION_RE.test(clause);
      RETIREMENT_DATE_RE.lastIndex = 0;
      RETIREMENT_VERSION_RE.lastIndex = 0;
      if (!hasMarker && !hasDateOrVer) continue;
      checkRetirementText(clause, fileRel, c.line, today, currentSemver, currentVersionRaw, hasMarker, violations);
    }
  }
  return violations;
}

export function checkRetirementLedgerMarkdown(markdownText, fileRel, today, currentVersionRaw) {
  const currentSemver = parseSemver(currentVersionRaw);
  const lines = String(markdownText || "").split(/\r?\n/);
  const violations = [];
  let inSection = false;
  let checkedRows = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (/^##\s+/.test(trimmed)) {
      if (trimmed.includes("向后兼容代码退役清理台账")) {
        inSection = true;
        continue;
      }
      if (inSection) break;
    }
    if (!inSection) continue;
    if (!trimmed.startsWith("|")) continue;
    const cells = trimmed
      .slice(1, trimmed.endsWith("|") ? -1 : trimmed.length)
      .split("|")
      .map(s => s.trim());
    if (cells.length < 4) continue;
    // 跳过表头与分隔线
    if (cells[0] === "兼容代码落点" || /^-+$/.test(cells[0].replace(/[:\s]/g, ""))) continue;

    const statusClean = cells[3].replace(/\*/g, "").trim();
    if (statusClean !== "待退役") continue;
    checkedRows++;

    const conditionCol = cells[2];
    checkRetirementText(conditionCol, `${fileRel}（退役台账）`, idx + 1, today, currentSemver, currentVersionRaw, true, violations);
  }

  return { checkedRows, violations };
}

function walkSourceFiles(dir, predicate, ignored = new Set(["node_modules", "target", ".git", "dist", "vendor", "management", "app"])) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory() && ignored.has(entry.name)) continue;
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile() && predicate(fullPath)) out.push(fullPath);
    }
  }
  return out.sort(compareAscii);
}

/**
 * 全仓扫描退役期限合规性（ARCH-R14）：
 * 1) 源码注释（crates 生产 Rust、assets/harness JS/CSS、apps 源码）；
 * 2) 若存在 `docs/待跟进/架构优化方向索引.md`，检查「向后兼容代码退役清理台账」中状态为“待退役”的行。
 */
export function collectRetirementDeadlines(repoRoot, options = {}) {
  const today = options.today || new Date().toISOString().slice(0, 10);
  const currentVersion = options.currentVersion || readWorkspacePackageVersion(repoRoot) || "0.0.0";
  const violations = [];
  let checkedFiles = 0;

  // 1) crates 生产 Rust 文件
  const rustFiles = options.rustProductionFiles || [];
  for (const file of rustFiles) {
    checkedFiles++;
    const raw = readFileSync(file.absPath, "utf8");
    violations.push(...checkRetirementCommentsInSource(raw, file.relPath, "rust", today, currentVersion));
  }

  // 2) assets/harness JS / CSS
  const harnessDir = join(repoRoot, "assets/harness");
  const harnessFiles = walkSourceFiles(harnessDir, p => p.endsWith(".js") || p.endsWith(".css"));
  for (const absPath of harnessFiles) {
    const rel = normalizeRelPath(relative(repoRoot, absPath));
    checkedFiles++;
    const lang = rel.endsWith(".css") ? "css" : "js";
    violations.push(...checkRetirementCommentsInSource(readFileSync(absPath, "utf8"), rel, lang, today, currentVersion));
  }

  // 3) apps/*/src* 生产代码
  const appsDir = join(repoRoot, "apps");
  if (existsSync(appsDir)) {
    const appFiles = walkSourceFiles(appsDir, p => {
      const rel = normalizeRelPath(relative(repoRoot, p));
      if (!/^apps\/[^/]+\/(?:src|src-tauri\/src)\//.test(rel)) return false;
      if (rel.includes("/tests/") || /(?:^|\/)[^/]*\.test\.[^/]+$/.test(rel)) return false;
      return /\.(?:rs|js|mjs|ts|tsx|css|vue)$/.test(rel);
    });
    for (const absPath of appFiles) {
      const rel = normalizeRelPath(relative(repoRoot, absPath));
      checkedFiles++;
      const lang = rel.endsWith(".rs") ? "rust" : rel.endsWith(".css") ? "css" : "js";
      violations.push(...checkRetirementCommentsInSource(readFileSync(absPath, "utf8"), rel, lang, today, currentVersion));
    }
  }

  // 4) 可选台账文档检查
  let ledgerCheckedRows = 0;
  const ledgerRel = "docs/待跟进/架构优化方向索引.md";
  const ledgerAbs = join(repoRoot, ledgerRel);
  if (existsSync(ledgerAbs)) {
    const res = checkRetirementLedgerMarkdown(readFileSync(ledgerAbs, "utf8"), ledgerRel, today, currentVersion);
    ledgerCheckedRows = res.checkedRows;
    violations.push(...res.violations);
  }

  // 5) 纳入 Git 的机器可读测试与兼容代码退役注册表（补齐 CI 无 docs/待跟进/ 及未联动测试的盲区）
  let registryCheckedEntries = 0;
  const registryRel = "scripts/test-lifecycle-registry.json";
  const registryAbs = join(repoRoot, registryRel);
  if (existsSync(registryAbs)) {
    const currentSemver = parseSemver(currentVersion);
    let parsedReg = null;
    try {
      parsedReg = JSON.parse(readFileSync(registryAbs, "utf8"));
    } catch (err) {
      violations.push({
        source: registryRel,
        line: 1,
        reason: `解析退役注册表失败：${err?.message || err}`,
        excerpt: "",
      });
    }
    for (const entry of Array.isArray(parsedReg?.entries) ? parsedReg.entries : []) {
      registryCheckedEntries++;
      const trig = entry?.retireTrigger || {};
      const entryLabel = `${registryRel}#${entry?.id || "unknown"}`;
      if (trig.version) {
        const parsedVer = parseSemver(trig.version);
        if (parsedVer && currentSemver && compareSemver(parsedVer, currentSemver) <= 0) {
          violations.push({
            source: entryLabel,
            line: 1,
            reason: `退役注册项版本不高于当前版本：v${trig.version} <= v${currentVersion}`,
            excerpt: String(entry?.notes || "").slice(0, 120),
          });
        }
      }
      if (trig.orAfterDate && trig.orAfterDate <= today) {
        violations.push({
          source: entryLabel,
          line: 1,
          reason: `退役注册项日期已过期：${trig.orAfterDate} <= ${today}`,
          excerpt: String(entry?.notes || "").slice(0, 120),
        });
      }
      const removedPaths = Array.isArray(trig.orWhenRemoved) ? trig.orWhenRemoved : [];
      const anyRemoved = removedPaths.some(p => p && !existsSync(join(repoRoot, normalizeRelPath(p))));
      if (anyRemoved) {
        // 对齐 scripts/test-audit/deep-clean.mjs：旧路径下线触发退役时同步校验耦合生产/测试/夹具/门禁是否仍有残留。
        const remainingCoupled = [
          ...new Set(
            [...(entry?.productionTargets || []), ...(entry?.coupledTests || []), ...(entry?.coupledFixtures || []), ...(entry?.coupledGates || [])]
              .map(s =>
                normalizeRelPath(
                  String(s || "")
                    .split("#")[0]
                    .split("::")[0],
                ),
              )
              .filter(p => p && !p.includes("*") && existsSync(join(repoRoot, p))),
          ),
        ].sort(compareAscii);
        if (remainingCoupled.length > 0) {
          violations.push({
            source: entryLabel,
            line: 1,
            reason: `关联旧路径已下线但仍残留耦合生产/测试/夹具/门禁：${remainingCoupled.join(", ")}`,
            excerpt: String(entry?.notes || "").slice(0, 120),
          });
        }
      }
    }
  }

  return {
    today,
    currentVersion,
    checkedFiles,
    ledgerCheckedRows,
    registryCheckedEntries,
    count: violations.length,
    violations,
  };
}

/**
 * 统计 Rust 生产代码中的测试条件分叉次数（ARCH-R20，只降不升）：
 * 1) 外属性或内属性 `#[cfg(...)]` / `#![cfg(...)]`（含 `cfg(not(test))` 与 `cfg(all(..., not(test)))` 等组合）；
 * 2) 运行时条件宏 `cfg!(test)` / `cfg!(...test...)`。
 *
 * 传入的 tokens 已经过 `stripRustProductionTokens`，自动排除了注释、字符串、测试文件与 `#[cfg(test)]` 修饰块。
 */
export function collectRustProductionTestCfgForks(tokens, fileRel) {
  const rel = normalizeRelPath(fileRel);
  const hits = [];

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // 1) #[cfg(...not(test)...)] 或 #![cfg(...not(test)...)]
    if (t.kind === "punct" && t.text === "#") {
      let bracketIdx = -1;
      if (tokens[i + 1]?.kind === "punct" && tokens[i + 1].text === "[") {
        bracketIdx = i + 1;
      } else if (tokens[i + 1]?.kind === "punct" && tokens[i + 1].text === "!" && tokens[i + 2]?.kind === "punct" && tokens[i + 2].text === "[") {
        bracketIdx = i + 2;
      }
      if (bracketIdx >= 0) {
        const closeBracket = findMatchingDelim(tokens, bracketIdx, "[", "]");
        const firstInner = tokens[bracketIdx + 1];
        if (firstInner?.kind === "ident" && firstInner.text === "cfg") {
          let hasNotTest = false;
          for (let k = bracketIdx + 2; k + 3 < closeBracket; k++) {
            if (
              tokens[k].kind === "ident" &&
              tokens[k].text === "not" &&
              tokens[k + 1]?.kind === "punct" &&
              tokens[k + 1].text === "(" &&
              tokens[k + 2]?.kind === "ident" &&
              tokens[k + 2].text === "test" &&
              tokens[k + 3]?.kind === "punct" &&
              tokens[k + 3].text === ")"
            ) {
              hasNotTest = true;
              break;
            }
          }
          if (hasNotTest) {
            hits.push({
              file: rel,
              line: t.line,
              kind: "cfg_not_test",
              expr: `#[${tokens
                .slice(bracketIdx + 1, closeBracket)
                .map(tk => tk.text || tk.raw || "")
                .join("")}]`,
            });
          }
        }
        i = closeBracket;
        continue;
      }
    }

    // 2) cfg!(test) / cfg!(...test...)
    if (
      t.kind === "ident" &&
      t.text === "cfg" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1].text === "!" &&
      tokens[i + 2]?.kind === "punct" &&
      (tokens[i + 2].text === "(" || tokens[i + 2].text === "[" || tokens[i + 2].text === "{")
    ) {
      const openCh = tokens[i + 2].text;
      const closeCh = openCh === "(" ? ")" : openCh === "[" ? "]" : "}";
      const closeIdx = findMatchingDelim(tokens, i + 2, openCh, closeCh);
      let hasTestIdent = false;
      for (let k = i + 3; k < closeIdx; k++) {
        if (tokens[k].kind === "ident" && tokens[k].text === "test") {
          hasTestIdent = true;
          break;
        }
      }
      if (hasTestIdent) {
        hits.push({
          file: rel,
          line: t.line,
          kind: "cfg_macro_test",
          expr: `cfg!${openCh}${tokens
            .slice(i + 3, closeIdx)
            .map(tk => tk.text || tk.raw || "")
            .join("")}${closeCh}`,
        });
      }
      i = closeIdx;
    }
  }

  return hits;
}
