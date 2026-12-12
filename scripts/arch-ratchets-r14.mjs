/**
 * ARCH-R14 门禁口径补强模块（零外部依赖）。
 *
 * 用户与复核执行要求（见 `docs/待跟进/2026-12-12-ARCH-复核整改执行提示词.md` R14）：
 * 1. directInternalKeyAccess：统计 Rust 生产代码中直接读写内部键的四种写法（排除测试、`#[cfg(test)]`、
 *    常量定义文件 `internal_keys.rs` 与访问器模块 `item_ref.rs`），目标 0；
 * 2. legacyWindowStateFields：统计 `assets/harness`（排除 `vendor/`、`management/`）中
 *    `historyCursor` / `windowHasOlder` / `windowHasNewer` / `windowTotalTurns` 引用次数，目标 0；
 * 3. importFallbackChecks：统计 `assets/harness`（排除 `vendor/`、`management/`）中对相对路径模块导入
 *    （命名导入、默认导入或 `import * as` 命名空间成员）做 `typeof … === "function"` / `!== "function"`
 *    或可选调用 `?.(` 的兜底写法，目标 0；
 * 4. retirementDeadlines：校验源码注释与 `docs/待跟进/架构优化方向索引.md` 退役清理台账中的退役期限
 *    必须同时严格晚于运行当天、严格高于根 `Cargo.toml` 的 `workspace.package.version`（不设豁免名单）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const INTERNAL_KEY_LITERAL_RE = /^_[A-Za-z][A-Za-z0-9]+$/;
const EMBEDDED_INTERNAL_KEY_OBJECT_RE = /"(_[A-Za-z][A-Za-z0-9]+)"\s*:/g;
const INTERNAL_KEY_CONST_RE = /^KEY_[A-Z0-9_]+$/;

// 外部协议或第三方 CLI 官方 schema 保留键（非 Elves 内部 JSON 键）：
// - `_meta`：MCP / ACP 公开协议字段
// - `_default`：Codex CLI 官方 `apps._default` 配置节名
const NON_ELVES_UNDERSCORE_JSON_KEYS = new Set(["_meta", "_default"]);

// Windows 注册表权限常量（windows-sys / windows crate），非 Elves JSON 内部键常量。
const NON_INTERNAL_KEY_CONSTS = new Set([
  "KEY_READ",
  "KEY_WRITE",
  "KEY_EXECUTE",
  "KEY_ALL_ACCESS",
  "KEY_SET_VALUE",
  "KEY_QUERY_VALUE",
  "KEY_CREATE_SUB_KEY",
  "KEY_ENUMERATE_SUB_KEYS",
  "KEY_NOTIFY",
  "KEY_WOW64_32KEY",
  "KEY_WOW64_64KEY",
]);

// 直接读写内部键统计中按提示词要求排除的常量定义与强类型访问器模块。
export const DIRECT_INTERNAL_KEY_EXEMPT_FILES = new Set([
  "crates/elves-protocol-types/src/internal_keys.rs",
  "crates/elves-protocol-types/src/item_ref.rs",
  "crates/elves-harness/src/item_ref.rs",
]);

// 不构成“可索引接收者”的前导关键字，用于区分 `expr[KEY_*]` 索引与 `&[KEY_*]` / `return [KEY_*]` 切片或数组字面量。
const NON_INDEXABLE_PREV_KEYWORDS = new Set([
  "as", "break", "const", "continue", "else", "enum", "extern", "fn", "for",
  "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
  "ref", "return", "static", "struct", "trait", "type", "unsafe", "use", "where", "while",
]);

const MAP_KEY_METHODS = new Set([
  "get",
  "get_mut",
  "insert",
  "remove",
  "contains_key",
  "entry",
  "pointer",
]);

const GENERIC_ACCESSOR_METHOD_RE = /^(?:(?:get|set|insert|remove|take|has|contains|read|write|delete|update|clear|mutate|patch|put|with)_(?:[a-z0-9_]*)(?:field|key|prop|attr|entry|meta|flag|value|str|bool|u64|i64|usize|array|object)|(?:set|get|get_mut|remove|take|has|insert|delete|clear)_(?:field|key|prop|attr|entry))$/;

export const LEGACY_WINDOW_STATE_FIELDS = new Set([
  "historyCursor",
  "windowHasOlder",
  "windowHasNewer",
  "windowTotalTurns",
]);

const COMPARE_EQ_OPS = new Set(["===", "!==", "==", "!="]);

const RETIREMENT_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/g;
const RETIREMENT_VERSION_RE = /\bv(\d+\.\d+(?:\.\d+)?)\b/gi;
const RETIREMENT_CLAUSE_MARKER_RE = /(?:计划退役|退役期限|退役基准|退役版本|退役日期)/;

function normalizeRelPath(relPath) {
  return String(relPath || "").replaceAll("\\", "/").replace(/^\.\//, "");
}

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isInternalKeyConstIdent(text) {
  return INTERNAL_KEY_CONST_RE.test(text) && !NON_INTERNAL_KEY_CONSTS.has(text);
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

function isIndexableReceiver(prevToken) {
  if (!prevToken) return false;
  if (prevToken.kind === "punct") {
    return prevToken.text === ")" || prevToken.text === "]" || prevToken.text === "?";
  }
  if (prevToken.kind === "ident") {
    return !NON_INDEXABLE_PREV_KEYWORDS.has(prevToken.text);
  }
  return false;
}

function isElvesInternalKeyLiteral(value) {
  return INTERNAL_KEY_LITERAL_RE.test(value) && !NON_ELVES_UNDERSCORE_JSON_KEYS.has(value);
}

/**
 * 统计 Rust 生产代码中直接读写内部键的四类写法（ARCH-R14）：
 * 1) JSON 键位置上的 `"_xxx"` 字面量（`expr["_xxx"]`、`json!({"_xxx": ...})`、Map/通用访问器参数及内嵌 JSON 对象键，
 *    排除非 Elves 外部协议键 `"_meta"`/`"_default"` 以及非 JSON 键的字符串后缀如 `strip_suffix("_tokens")`）；
 * 2) `expr[KEY_*]` 索引（兼容模块路径前缀如 `internal_keys::KEY_*`）；
 * 3) `.get`/`.get_mut`/`.insert`/`.remove`/`.contains_key`/`.entry`/`.pointer` 参数含 `KEY_*` 或 `"_xxx"`；
 * 4) 键名作参数的通用访问器（`set_field`、`remove_field` 等）传入 `KEY_*` 或 `"_xxx"`。
 *
 * 同一 token 位置按去重原则最多计入一次。
 */
export function collectDirectInternalKeyAccess(tokens, fileRel) {
  const rel = normalizeRelPath(fileRel);
  if (DIRECT_INTERNAL_KEY_EXEMPT_FILES.has(rel)) {
    return [];
  }

  const hits = [];
  const countedTokens = new Set();

  // 1a) JSON 对象字面量键（如 `json!({ "_foo": ... })` 中的 `"_foo" :`）与原始字符串内嵌 JSON 键 `r#"{"_foo": ...}"#`
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "string") continue;
    if (isElvesInternalKeyLiteral(t.value) && tokens[i + 1]?.kind === "punct" && tokens[i + 1].text === ":") {
      countedTokens.add(i);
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
      if (!isElvesInternalKeyLiteral(key)) continue;
      hits.push({
        file: rel,
        line: t.line,
        kind: "literal",
        key,
      });
    }
  }

  // 2) `expr[KEY_*]` 与 `expr["_xxx"]` 索引（允许路径前缀 `a::b::KEY_FOO`）
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "punct" || t.text !== "[") continue;
    if (!isIndexableReceiver(tokens[i - 1])) continue;
    const closeIdx = findMatchingDelim(tokens, i, "[", "]");
    if (closeIdx <= i + 1) continue;

    // 2a) `expr["_xxx"]`
    if (closeIdx === i + 2 && tokens[i + 1].kind === "string" && isElvesInternalKeyLiteral(tokens[i + 1].value)) {
      if (!countedTokens.has(i + 1)) {
        countedTokens.add(i + 1);
        hits.push({
          file: rel,
          line: tokens[i + 1].line,
          kind: "literal",
          key: tokens[i + 1].value,
        });
      }
      continue;
    }

    // 2b) 校验括号内是否为 `[path::...::KEY_*]`（捕获 `x[KEY_A]` 与 `x[foo::KEY_A]`）
    let validPath = true;
    let lastIdentIdx = -1;
    for (let k = i + 1; k < closeIdx; k++) {
      const tk = tokens[k];
      if (tk.kind === "ident") {
        lastIdentIdx = k;
      } else if (tk.kind === "punct" && tk.text === "::") {
        continue;
      } else {
        validPath = false;
        break;
      }
    }
    if (validPath && lastIdentIdx === closeIdx - 1 && isInternalKeyConstIdent(tokens[lastIdentIdx].text)) {
      if (!countedTokens.has(lastIdentIdx)) {
        countedTokens.add(lastIdentIdx);
        hits.push({
          file: rel,
          line: tokens[lastIdentIdx].line,
          kind: "index",
          key: tokens[lastIdentIdx].text,
        });
      }
    }
  }

  // 3) `.get/.get_mut/.insert/.remove/.contains_key/.entry/.pointer(...KEY_* / "_xxx"...)`
  // 4) 键名作参数的通用访问器（`set_field`/`remove_field` 等）传入 `KEY_*` 或 `"_xxx"`
  for (let i = 0; i + 2 < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== "ident") continue;

    let openParen = -1;
    let kind = null;
    if (tokens[i - 1]?.kind === "punct" && tokens[i - 1].text === ".") {
      if (MAP_KEY_METHODS.has(t.text)) {
        kind = "map_method";
      } else if (GENERIC_ACCESSOR_METHOD_RE.test(t.text)) {
        kind = "generic_accessor";
      }
    } else if (GENERIC_ACCESSOR_METHOD_RE.test(t.text)) {
      // 非方法形式的自由函数通用访问器（如 `set_field(&mut v, KEY_X, ...)`），跳过 `fn set_field` 声明本身
      if (tokens[i - 1]?.kind === "ident" && tokens[i - 1].text === "fn") continue;
      kind = "generic_accessor";
    }
    if (!kind) continue;

    // 跳过可选 turbofish `::<...>`
    let j = i + 1;
    if (tokens[j]?.kind === "punct" && tokens[j].text === "::" && tokens[j + 1]?.text === "<") {
      let angle = 0;
      j += 1;
      while (j < tokens.length) {
        if (tokens[j].text === "<") angle++;
        else if (tokens[j].text === ">") {
          angle--;
          if (angle === 0) {
            j++;
            break;
          }
        }
        j++;
      }
    }
    if (tokens[j]?.kind === "punct" && tokens[j].text === "(") {
      openParen = j;
    }
    if (openParen < 0) continue;

    const closeParen = findMatchingDelim(tokens, openParen, "(", ")");
    for (let k = openParen + 1; k < closeParen; k++) {
      const tk = tokens[k];
      if (countedTokens.has(k)) continue;
      if (tk.kind === "ident" && isInternalKeyConstIdent(tk.text)) {
        countedTokens.add(k);
        hits.push({
          file: rel,
          line: tk.line,
          kind,
          method: t.text,
          key: tk.text,
        });
      } else if (tk.kind === "string" && isElvesInternalKeyLiteral(tk.value)) {
        countedTokens.add(k);
        hits.push({
          file: rel,
          line: tk.line,
          kind: "literal",
          method: t.text,
          key: tk.value,
        });
      }
    }
  }

  return hits;
}

/**
 * 统计 `assets/harness`（排除 `vendor/`、`management/`）中的旧窗口字段引用次数（ARCH-R14）。
 * 使用 JS 词法器剥离注释与正则，同时捕获标识符与同名字符串键（防 `obj["historyCursor"]` 绕过）。
 */
export function collectLegacyWindowStateFields(source, tokenizeJs) {
  const tokens = tokenizeJs(source);
  const hits = [];
  for (const t of tokens) {
    if (t.kind === "ident" && LEGACY_WINDOW_STATE_FIELDS.has(t.text)) {
      hits.push({ line: t.line, field: t.text, kind: "ident" });
    } else if ((t.kind === "string" || t.kind === "template_full") && LEGACY_WINDOW_STATE_FIELDS.has(t.value)) {
      hits.push({ line: t.line, field: t.value, kind: "string" });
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
      tokens[i].kind === "ident" && tokens[i].text === "export"
      && tokens[i + 1].kind === "ident" && tokens[i + 1].text === "let"
      && tokens[i - 1]?.text !== "."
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
        } else if (
          paren === 0 && bracket === 0 && brace === 0
          && expectName && tk.kind === "ident"
        ) {
          names.add(tk.text);
          expectName = false;
        } else if (
          paren === 0 && bracket === 0 && brace === 0
          && j > i + 2
          && tk.line > tokens[j - 1].line
          && tk.kind === "ident"
          && ["export", "import", "function", "const", "let", "var", "class", "if", "for", "return"].includes(tk.text)
          && tokens[j - 1].text !== ","
          && tokens[j - 1].text !== "="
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
            (tokens[m].kind === "ident" || tokens[m].kind === "string")
            && tokens[m + 1]?.kind === "ident" && tokens[m + 1].text === "as"
            && tokens[m + 2]?.kind === "ident"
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
    if (lang === "rust" && ((ch === "r" && (next === "\"" || next === "#")) || ((ch === "b" || ch === "c") && next === "r" && (src[i + 2] === "\"" || src[i + 2] === "#")))) {
      const prefixLen = ch === "r" ? 1 : 2;
      let j = i + prefixLen;
      let hashes = 0;
      while (j < n && src[j] === "#") {
        hashes++;
        j++;
      }
      if (j < n && src[j] === "\"") {
        advance(j - i + 1);
        while (i < n) {
          if (src[i] === "\"") {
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
    if (ch === "\"" || (lang !== "rust" && (ch === "'" || ch === "`"))) {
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
      checkRetirementText(
        clause,
        fileRel,
        c.line,
        today,
        currentSemver,
        currentVersionRaw,
        hasMarker,
        violations
      );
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
    const cells = trimmed.slice(1, trimmed.endsWith("|") ? -1 : trimmed.length).split("|").map(s => s.trim());
    if (cells.length < 4) continue;
    // 跳过表头与分隔线
    if (cells[0] === "兼容代码落点" || /^-+$/.test(cells[0].replace(/[:\s]/g, ""))) continue;

    const statusClean = cells[3].replace(/\*/g, "").trim();
    if (statusClean !== "待退役") continue;
    checkedRows++;

    const conditionCol = cells[2];
    checkRetirementText(
      conditionCol,
      `${fileRel}（退役台账）`,
      idx + 1,
      today,
      currentSemver,
      currentVersionRaw,
      true,
      violations
    );
  }

  return { checkedRows, violations };
}

function walkSourceFiles(dir, predicate, ignored = new Set(["node_modules", "target", ".git", "dist", "vendor", "management"])) {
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

  return {
    today,
    currentVersion,
    checkedFiles,
    ledgerCheckedRows,
    count: violations.length,
    violations,
  };
}
