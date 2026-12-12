// Harness 零依赖结构化 CSS 解析与断言助手（面向 ARCH-007 样式拆分与 @layer 免疫设计）：
// 无论 assets/harness/style.css 保持单文件、按 index.html 拆成多份 <link rel="stylesheet">、
// 通过 @import 递归组织，或整体包裹进 @layer，业务与视觉契约测试均无需改动断言代码。

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";

const DEFAULT_ASSET_ROOT = resolve(import.meta.dirname, "../assets/harness");
const NESTED_GROUP_AT_RULES = new Set(["media", "supports", "container", "scope", "layer"]);
const EXTERNAL_URL_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function isIdentChar(ch) {
  return /[A-Za-z0-9_-]/.test(ch);
}

// 词法级剥离 CSS /* ... */ 注释：保留单/双引号字符串与未加引号 url(...) 内部文本（含 data:image/svg+xml）。
export function stripCssComments(cssText) {
  const src = String(cssText || "");
  if (!src.includes("/*")) return src;
  const n = src.length;
  const parts = [];
  let segStart = 0;
  let i = 0;

  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];

    // 字符串字面量
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        const c = src[i];
        if (c === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }

    // 块注释：替换为单空格防止相邻 token 粘连
    if (ch === "/" && next === "*") {
      if (i > segStart) parts.push(src.slice(segStart, i));
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      parts.push(" ");
      segStart = i;
      continue;
    }

    // 未加引号 url(...)：如 url(data:image/svg+xml;utf8,<svg>.../*...*/)
    if ((ch === "u" || ch === "U") && src.slice(i, i + 4).toLowerCase() === "url(" && (i === 0 || !isIdentChar(src[i - 1]))) {
      i += 4;
      while (i < n && /\s/.test(src[i])) i++;
      if (i < n && src[i] !== '"' && src[i] !== "'") {
        while (i < n) {
          const c = src[i];
          if (c === "\\" && i + 1 < n) {
            i += 2;
            continue;
          }
          i++;
          if (c === ")") break;
        }
      }
      continue;
    }

    i++;
  }

  if (segStart < n) parts.push(src.slice(segStart));
  return parts.join("");
}

// 标准化单个或列表选择器：折叠空白、统一顶层组合器（> + ~）与逗号间距，不破坏引号或 :nth-child(...) 括号内表达式。
export function normalizeSelector(selector) {
  const src = String(selector || "").trim();
  const n = src.length;
  let out = "";
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      out += ch + src[i + 1];
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < n && /\s/.test(src[i])) i++;
      if (out.length && !out.endsWith(" ") && !out.endsWith("(") && !out.endsWith("[")) {
        out += " ";
      }
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      out += "(";
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      out = out.trimEnd() + ")";
      i++;
      continue;
    }
    if (ch === "[") {
      bracketDepth++;
      out += "[";
      i++;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth--;
      out = out.trimEnd() + "]";
      i++;
      continue;
    }
    if (ch === "," && bracketDepth === 0) {
      out = out.trimEnd() + ", ";
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      continue;
    }
    if ((ch === ">" || ch === "+" || ch === "~") && parenDepth === 0 && bracketDepth === 0) {
      out = out.trimEnd() + ` ${ch} `;
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      continue;
    }
    out += ch;
    i++;
  }

  return out.trim();
}

// 标准化 @media / @supports / @container / @scope prelude，消除压缩风格与格式化风格差异。
export function normalizePrelude(prelude) {
  const src = String(prelude || "").trim();
  const n = src.length;
  let out = "";
  let i = 0;

  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < n && /\s/.test(src[i])) i++;
      if (out.length && !out.endsWith(" ") && !out.endsWith("(")) out += " ";
      continue;
    }
    if (ch === "(") {
      out += "(";
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      continue;
    }
    if (ch === ")") {
      out = out.trimEnd() + ")";
      i++;
      continue;
    }
    if (ch === ":") {
      out = out.trimEnd() + ": ";
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      continue;
    }
    if (ch === ",") {
      out = out.trimEnd() + ", ";
      i++;
      while (i < n && /\s/.test(src[i])) i++;
      continue;
    }
    out += ch;
    i++;
  }

  return out.trim();
}

function normalizeValueForComparison(value) {
  const src = String(value || "").trim();
  const n = src.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = src[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      while (i < n && /\s/.test(src[i])) i++;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

// 按顶层逗号拆分选择器列表（忽略括号 :is(...) / :not(...) / :has(...)、方括号及引号内部逗号）。
function splitTopLevel(text, delimiter) {
  const parts = [];
  const n = text.length;
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = 0;

  while (i < n) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < n) {
        if (text[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === delimiter && parenDepth === 0 && bracketDepth === 0) {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
    i++;
  }

  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

// 从 openBraceIndex（指向 '{'）找到配对的 '}' 下标，跳过字符串、未加引号 url(...) 与嵌套大括号。
function findMatchingBrace(input, openBraceIndex, end) {
  let depth = 0;
  let i = openBraceIndex;

  while (i < end) {
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < end) {
        if (input[i] === "\\" && i + 1 < end) {
          i += 2;
          continue;
        }
        if (input[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < end) {
      i += 2;
      continue;
    }
    if ((ch === "u" || ch === "U") && input.slice(i, i + 4).toLowerCase() === "url(" && (i === 0 || !isIdentChar(input[i - 1]))) {
      i += 4;
      while (i < end && /\s/.test(input[i])) i++;
      if (i < end && input[i] !== '"' && input[i] !== "'") {
        while (i < end) {
          if (input[i] === "\\" && i + 1 < end) {
            i += 2;
            continue;
          }
          if (input[i] === ")") {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return end;
}

function findTopLevelTerminator(input, start, end) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let i = start;

  while (i < end) {
    const ch = input[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < end) {
        if (input[i] === "\\" && i + 1 < end) {
          i += 2;
          continue;
        }
        if (input[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < end) {
      i += 2;
      continue;
    }
    if ((ch === "u" || ch === "U") && input.slice(i, i + 4).toLowerCase() === "url(" && (i === 0 || !isIdentChar(input[i - 1]))) {
      i += 4;
      while (i < end && /\s/.test(input[i])) i++;
      if (i < end && input[i] !== '"' && input[i] !== "'") {
        while (i < end) {
          if (input[i] === "\\" && i + 1 < end) {
            i += 2;
            continue;
          }
          if (input[i] === ")") {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (parenDepth === 0 && bracketDepth === 0 && (ch === "{" || ch === ";")) {
      return { index: i, char: ch };
    }
    i++;
  }
  return { index: end, char: "" };
}

function parseDeclaration(rawDecl) {
  const trimmed = rawDecl.trim();
  if (!trimmed) return null;

  let parenDepth = 0;
  let bracketDepth = 0;
  let colonIdx = -1;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < trimmed.length) {
        if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (trimmed[i] === quote) break;
        i++;
      }
      continue;
    }
    if (ch === "(") parenDepth++;
    else if (ch === ")" && parenDepth > 0) parenDepth--;
    else if (ch === "[") bracketDepth++;
    else if (ch === "]" && bracketDepth > 0) bracketDepth--;
    else if (ch === ":" && parenDepth === 0 && bracketDepth === 0) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) return null;

  const rawProp = trimmed.slice(0, colonIdx).trim();
  if (!rawProp) return null;
  const prop = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();

  let value = trimmed.slice(colonIdx + 1).trim();
  let important = false;
  if (/\s*!important\s*$/i.test(value)) {
    important = true;
    value = value.replace(/\s*!important\s*$/i, "").trim();
  }
  return { prop, value, important };
}

function parseDeclarationList(input, start, end) {
  const declarations = [];
  let cursor = start;

  while (cursor < end) {
    while (cursor < end && (/\s/.test(input[cursor]) || input[cursor] === ";")) cursor++;
    if (cursor >= end) break;
    const term = findTopLevelTerminator(input, cursor, end);
    if (term.char === "{") {
      // 声明块内意外嵌套块：跳过以防污染声明列表
      const closeBrace = findMatchingBrace(input, term.index, end);
      cursor = closeBrace + 1;
      continue;
    }
    const decl = parseDeclaration(input.slice(cursor, term.index));
    if (decl) declarations.push(decl);
    cursor = term.index + (term.char === ";" ? 1 : 0);
  }

  return declarations;
}

function unquoteCssString(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && ((trimmed[0] === '"' && trimmed.endsWith('"')) || (trimmed[0] === "'" && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return trimmed;
}

// 解析 @import prelude：提取 URL 以及可选 layer(...) / supports(...) / media 条件。
function parseImportPrelude(prelude) {
  let rest = prelude.trim();
  let href = "";

  if (rest.startsWith('"') || rest.startsWith("'")) {
    const quote = rest[0];
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "\\" && i + 1 < rest.length) {
        i += 2;
        continue;
      }
      if (rest[i] === quote) {
        i++;
        break;
      }
      i++;
    }
    href = unquoteCssString(rest.slice(0, i));
    rest = rest.slice(i).trim();
  } else if (/^url\s*\(/i.test(rest)) {
    const open = rest.indexOf("(");
    let i = open + 1;
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (rest[i] === '"' || rest[i] === "'") {
      const quote = rest[i];
      const strStart = i;
      i++;
      while (i < rest.length) {
        if (rest[i] === "\\" && i + 1 < rest.length) {
          i += 2;
          continue;
        }
        if (rest[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      href = unquoteCssString(rest.slice(strStart, i));
      const close = rest.indexOf(")", i);
      rest = close >= 0 ? rest.slice(close + 1).trim() : "";
    } else {
      const close = rest.indexOf(")", i);
      href = close >= 0 ? rest.slice(i, close).trim() : rest.slice(i).trim();
      rest = close >= 0 ? rest.slice(close + 1).trim() : "";
    }
  } else {
    return null;
  }

  const conditions = { layer: null, supports: null, media: null };

  // 提取可选 layer / layer(name)
  const layerFnMatch = rest.match(/^layer\s*\(([^)]*)\)/i);
  if (layerFnMatch) {
    conditions.layer = layerFnMatch[1].trim();
    rest = rest.slice(layerFnMatch[0].length).trim();
  } else if (/^layer(?:\s|$)/i.test(rest)) {
    conditions.layer = "";
    rest = rest.replace(/^layer\b/i, "").trim();
  }

  // 提取可选 supports(...)
  if (/^supports\s*\(/i.test(rest)) {
    const open = rest.indexOf("(");
    let depth = 0;
    let i = open;
    for (; i < rest.length; i++) {
      if (rest[i] === "(") depth++;
      else if (rest[i] === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    conditions.supports = normalizePrelude(rest.slice(open + 1, i));
    rest = rest.slice(i + 1).trim();
  }

  if (rest) {
    conditions.media = normalizePrelude(rest);
  }

  return { href, conditions };
}

function parseKeyframesBlock(input, start, end) {
  const steps = [];
  let cursor = start;

  while (cursor < end) {
    while (cursor < end && (/\s/.test(input[cursor]) || input[cursor] === ";")) cursor++;
    if (cursor >= end) break;
    const term = findTopLevelTerminator(input, cursor, end);
    if (term.char !== "{") {
      cursor = term.index + 1;
      continue;
    }
    const closeBrace = findMatchingBrace(input, term.index, end);
    const keyText = normalizePrelude(input.slice(cursor, term.index));
    const keys = splitTopLevel(keyText, ",").map(k => k.trim().toLowerCase());
    const declarations = parseDeclarationList(input, term.index + 1, closeBrace);
    steps.push({ keyText, keys, declarations });
    cursor = closeBrace + 1;
  }

  return steps;
}

function expandNestedSelectors(parentSelectors, childSelectors) {
  const expanded = [];
  for (const parent of parentSelectors) {
    for (const child of childSelectors) {
      if (child.includes("&")) {
        expanded.push(child.replace(/&/g, parent));
      } else {
        expanded.push(`${parent} ${child}`);
      }
    }
  }
  return expanded;
}

function cloneContext(ctx) {
  return {
    media: [...ctx.media],
    supports: [...ctx.supports],
    container: [...ctx.container],
    scope: [...ctx.scope],
    layer: [...ctx.layer],
  };
}

function createEmptyContext(inherited = null) {
  return {
    media: inherited?.media ? [...inherited.media] : [],
    supports: inherited?.supports ? [...inherited.supports] : [],
    container: inherited?.container ? [...inherited.container] : [],
    scope: inherited?.scope ? [...inherited.scope] : [],
    layer: inherited?.layer ? [...inherited.layer] : [],
  };
}

function parseQualifiedRuleBody(input, start, end, rawSelectors, ctx, out, source, resolveImport) {
  const declarations = [];
  const nestedItems = [];
  let cursor = start;

  while (cursor < end) {
    while (cursor < end && (/\s/.test(input[cursor]) || input[cursor] === ";")) cursor++;
    if (cursor >= end) break;
    const term = findTopLevelTerminator(input, cursor, end);
    if (term.char === "{") {
      const closeBrace = findMatchingBrace(input, term.index, end);
      nestedItems.push({
        header: input.slice(cursor, term.index).trim(),
        bodyStart: term.index + 1,
        bodyEnd: closeBrace,
      });
      cursor = closeBrace + 1;
    } else {
      const decl = parseDeclaration(input.slice(cursor, term.index));
      if (decl) declarations.push(decl);
      cursor = term.index + (term.char === ";" ? 1 : 0);
    }
  }

  const selectors = rawSelectors.map(s => s.trim()).filter(Boolean);
  const normalizedSelectors = selectors.map(normalizeSelector);
  const normalizedSelectorText = normalizedSelectors.join(", ");

  if (declarations.length > 0 || nestedItems.length === 0) {
    out.rules.push({
      order: out.rules.length,
      selectors,
      normalizedSelectors,
      selectorText: selectors.join(", "),
      normalizedSelectorText,
      declarations,
      media: [...ctx.media],
      supports: [...ctx.supports],
      container: [...ctx.container],
      scope: [...ctx.scope],
      layer: [...ctx.layer],
      source,
    });
  }

  // 兼容原生 CSS Nesting（规则内嵌套 @media/@supports/@layer 或嵌套子选择器）
  for (const nested of nestedItems) {
    if (nested.header.startsWith("@")) {
      const match = nested.header.match(/^@([A-Za-z0-9_-]+)([\s\S]*)$/);
      if (!match) continue;
      const atName = match[1].toLowerCase();
      const rawPrelude = match[2].trim();
      if (NESTED_GROUP_AT_RULES.has(atName)) {
        const childCtx = cloneContext(ctx);
        const norm = atName === "layer" ? rawPrelude.replace(/\s+/g, "") : normalizePrelude(rawPrelude);
        childCtx[atName].push(norm);
        out.atRules.push({ name: atName, prelude: rawPrelude, normalizedPrelude: norm, statement: false, source });
        parseQualifiedRuleBody(input, nested.bodyStart, nested.bodyEnd, selectors, childCtx, out, source, resolveImport);
      }
    } else {
      const childSelectors = splitTopLevel(nested.header, ",");
      const combined = expandNestedSelectors(selectors, childSelectors);
      parseQualifiedRuleBody(input, nested.bodyStart, nested.bodyEnd, combined, ctx, out, source, resolveImport);
    }
  }
}

function parseBlock(input, start, end, ctx, out, source, resolveImport) {
  let cursor = start;

  while (cursor < end) {
    while (cursor < end && (/\s/.test(input[cursor]) || input[cursor] === ";")) cursor++;
    if (cursor >= end) break;

    if (input[cursor] === "@") {
      let nameEnd = cursor + 1;
      while (nameEnd < end && isIdentChar(input[nameEnd])) nameEnd++;
      const atName = input.slice(cursor + 1, nameEnd).toLowerCase();
      const term = findTopLevelTerminator(input, nameEnd, end);
      const rawPrelude = input.slice(nameEnd, term.index).trim();

      if (term.char === ";") {
        if (atName === "import") {
          const parsedImport = parseImportPrelude(rawPrelude);
          out.atRules.push({
            name: "import",
            prelude: rawPrelude,
            normalizedPrelude: normalizePrelude(rawPrelude),
            href: parsedImport?.href || "",
            statement: true,
            source,
          });
          if (parsedImport?.href && typeof resolveImport === "function") {
            const childCtx = cloneContext(ctx);
            if (parsedImport.conditions.layer !== null) childCtx.layer.push(parsedImport.conditions.layer);
            if (parsedImport.conditions.supports) childCtx.supports.push(parsedImport.conditions.supports);
            if (parsedImport.conditions.media) childCtx.media.push(parsedImport.conditions.media);
            resolveImport(parsedImport.href, childCtx, out);
          }
        } else if (atName === "layer") {
          const layers = splitTopLevel(rawPrelude, ",").map(s => s.replace(/\s+/g, ""));
          out.atRules.push({
            name: "layer",
            prelude: rawPrelude,
            normalizedPrelude: layers.join(", "),
            layers,
            statement: true,
            source,
          });
        } else {
          out.atRules.push({
            name: atName,
            prelude: rawPrelude,
            normalizedPrelude: normalizePrelude(rawPrelude),
            statement: true,
            source,
          });
        }
        cursor = term.index + 1;
        continue;
      }

      if (term.char === "{") {
        const closeBrace = findMatchingBrace(input, term.index, end);
        const bodyStart = term.index + 1;

        if (NESTED_GROUP_AT_RULES.has(atName)) {
          const childCtx = cloneContext(ctx);
          const norm = atName === "layer" ? rawPrelude.replace(/\s+/g, "") : normalizePrelude(rawPrelude);
          childCtx[atName].push(norm);
          out.atRules.push({ name: atName, prelude: rawPrelude, normalizedPrelude: norm, statement: false, source });
          parseBlock(input, bodyStart, closeBrace, childCtx, out, source, resolveImport);
        } else if (atName === "keyframes" || atName === "-webkit-keyframes") {
          const name = unquoteCssString(rawPrelude);
          const steps = parseKeyframesBlock(input, bodyStart, closeBrace);
          const kf = {
            name,
            rawName: atName,
            steps,
            media: [...ctx.media],
            supports: [...ctx.supports],
            layer: [...ctx.layer],
            source,
          };
          out.keyframes.push(kf);
          out.atRules.push({ name: "keyframes", rawName: atName, prelude: name, normalizedPrelude: name, statement: false, source });
        } else if (atName === "property") {
          const name = rawPrelude.trim();
          const declarationList = parseDeclarationList(input, bodyStart, closeBrace);
          const declarations = new Map();
          for (const decl of declarationList) declarations.set(decl.prop, decl.value);
          const propRecord = {
            name,
            declarations,
            declarationList,
            media: [...ctx.media],
            supports: [...ctx.supports],
            layer: [...ctx.layer],
            source,
          };
          out.properties.push(propRecord);
          out.atRules.push({ name: "property", prelude: name, normalizedPrelude: name, statement: false, source });
        } else {
          const declarations = parseDeclarationList(input, bodyStart, closeBrace);
          out.atRules.push({
            name: atName,
            prelude: rawPrelude,
            normalizedPrelude: normalizePrelude(rawPrelude),
            declarations,
            statement: false,
            source,
          });
        }

        cursor = closeBrace + 1;
        continue;
      }

      // 缺少分号/大括号的尾部容错
      cursor = term.index;
      continue;
    }

    // 普通样式规则
    const term = findTopLevelTerminator(input, cursor, end);
    if (term.char === "{") {
      const closeBrace = findMatchingBrace(input, term.index, end);
      const rawSelectorText = input.slice(cursor, term.index).trim();
      if (rawSelectorText) {
        const rawSelectors = splitTopLevel(rawSelectorText, ",");
        parseQualifiedRuleBody(input, term.index + 1, closeBrace, rawSelectors, ctx, out, source, resolveImport);
      }
      cursor = closeBrace + 1;
    } else {
      cursor = term.index + (term.char === ";" ? 1 : 0);
    }
  }
}

function matchContextDimension(ruleList, matcher, { isLayer = false } = {}) {
  if (matcher === undefined) return true;
  if (matcher === null) return ruleList.length === 0;
  if (ruleList.length === 0) return false;

  const joinedLayer = isLayer ? ruleList.filter(Boolean).join(".") : "";
  if (matcher instanceof RegExp) {
    return ruleList.some(item => matcher.test(item)) || (isLayer && matcher.test(joinedLayer));
  }
  const needle = isLayer ? String(matcher).trim().replace(/\s+/g, "") : normalizePrelude(String(matcher));
  if (!needle) return true;
  if (isLayer) {
    return ruleList.some(item => item === needle || item.includes(needle)) || joinedLayer === needle || joinedLayer.includes(needle);
  }
  return ruleList.some(item => item.includes(needle));
}

function matchRuleSelector(rule, selectorMatcher, exact) {
  if (selectorMatcher === undefined || selectorMatcher === null) return true;
  if (typeof selectorMatcher === "function") {
    return rule.selectors.some((sel, idx) => selectorMatcher(sel, rule, rule.normalizedSelectors[idx]));
  }
  if (selectorMatcher instanceof RegExp) {
    return (
      rule.selectors.some(sel => selectorMatcher.test(sel)) ||
      rule.normalizedSelectors.some(sel => selectorMatcher.test(sel)) ||
      selectorMatcher.test(rule.selectorText)
    );
  }
  const rawNeedle = String(selectorMatcher).trim();
  const needle = normalizeSelector(rawNeedle);
  const needleParts = splitTopLevel(rawNeedle, ",");
  if (exact) {
    return rule.normalizedSelectorText === needle;
  }
  if (needleParts.length > 1) {
    return rule.normalizedSelectorText === needle;
  }
  return rule.normalizedSelectors.includes(needle);
}

// 提取 /* @harness-shared-ui:start <name> */ ... /* @harness-shared-ui:end <name> */ 区块与配对诊断。
// 后续 ARCH-007 废除注释切片改为独立共享文件（tokens.css / shared-ui.css）时，仅需在此处调整来源即可保持全部测试兼容。
function extractSharedUiBlocks(cssText, source) {
  const src = String(cssText || "");
  const markerRe = /\/\*\s*@harness-shared-ui:(start|end)(?:\s+([A-Za-z0-9_-]+))?\s*\*\//g;
  const blocks = [];
  const errors = [];
  let open = null;

  for (const match of src.matchAll(markerRe)) {
    const kind = match[1];
    const name = match[2] || "";
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + match[0].length;
    if (kind === "start") {
      if (open) {
        errors.push(`${source}: @harness-shared-ui:start ${open.name || "(未命名)"} 尚未结束即嵌套遇到 start ${name || "(未命名)"}`);
      }
      open = { name, contentStart: matchEnd, markerStart: matchStart };
    } else if (kind === "end") {
      if (!open) {
        errors.push(`${source}: 遇到多余的 @harness-shared-ui:end ${name || "(未命名)"}`);
        continue;
      }
      if (name && open.name && name !== open.name) {
        errors.push(`${source}: @harness-shared-ui 起止名称不匹配（start=${open.name}, end=${name}）`);
      }
      blocks.push({
        name: open.name || name,
        startName: open.name,
        endName: name,
        source,
        rawText: src.slice(open.contentStart, matchStart),
      });
      open = null;
    }
  }
  if (open) {
    errors.push(`${source}: @harness-shared-ui:start ${open.name || "(未命名)"} 缺少配对 end 标记`);
  }
  return { blocks, errors };
}

function matchDeclarationValue(actual, expected) {
  if (expected === undefined) return true;
  if (expected instanceof RegExp) return expected.test(actual);
  if (typeof expected === "function") return Boolean(expected(actual));
  return actual === String(expected) || normalizeValueForComparison(actual) === normalizeValueForComparison(expected);
}

export class CssSheet {
  constructor({
    rules = [],
    keyframes = [],
    properties = [],
    atRules = [],
    files = [],
    strippedChunks = [],
    sharedUiBlocks = [],
    sharedUiBlockErrors = [],
  } = {}) {
    this._rules = rules;
    this._keyframes = keyframes;
    this._properties = properties;
    this._atRules = atRules;
    this.files = [...files];
    this._strippedCss = strippedChunks.join("\n");
    this._sharedUiBlocks = sharedUiBlocks;
    this._sharedUiBlockErrors = sharedUiBlockErrors;
    this._sharedUiSheetCache = new Map();
  }

  get allRules() {
    return this._rules;
  }

  get strippedCss() {
    return this._strippedCss;
  }

  listSharedUiBlocks() {
    return {
      blocks: this._sharedUiBlocks.map(({ name, startName, endName, source }) => ({ name, startName, endName, source })),
      errors: [...this._sharedUiBlockErrors],
    };
  }

  getSharedUiBlock(name) {
    const key = String(name || "").trim();
    if (!key) return null;
    if (this._sharedUiSheetCache.has(key)) return this._sharedUiSheetCache.get(key);
    const matched = this._sharedUiBlocks.filter(block => block.name === key);
    if (matched.length === 0) return null;
    const combined = matched.map(block => block.rawText).join("\n");
    const sheet = parseCss(combined, { source: `${matched[0].source}#shared-ui:${key}` });
    this._sharedUiSheetCache.set(key, sheet);
    return sheet;
  }

  findRules(selectorMatcher, { media, supports, layer, container, scope, exact = false } = {}) {
    return this._rules.filter(
      rule =>
        matchContextDimension(rule.media, media) &&
        matchContextDimension(rule.supports, supports) &&
        matchContextDimension(rule.layer, layer, { isLayer: true }) &&
        matchContextDimension(rule.container, container) &&
        matchContextDimension(rule.scope, scope) &&
        matchRuleSelector(rule, selectorMatcher, exact),
    );
  }

  getDeclarationEntries(selector, opts = {}) {
    const entries = [];
    const filterImportant = opts && typeof opts.important === "boolean" ? opts.important : undefined;
    for (const rule of this.findRules(selector, opts)) {
      for (const decl of rule.declarations) {
        if (filterImportant !== undefined && decl.important !== filterImportant) continue;
        entries.push({
          prop: decl.prop,
          value: decl.value,
          important: decl.important,
          order: rule.order,
          selectorText: rule.selectorText,
          selectors: rule.selectors,
          normalizedSelectors: rule.normalizedSelectors,
          media: rule.media,
          supports: rule.supports,
          layer: rule.layer,
          source: rule.source,
        });
      }
    }
    return entries;
  }

  getDeclarations(selector, opts = {}) {
    const map = new Map();
    for (const rule of this.findRules(selector, opts)) {
      for (const decl of rule.declarations) {
        if (opts && typeof opts.important === "boolean" && decl.important !== opts.important) continue;
        map.set(decl.prop, decl.value);
      }
    }
    return map;
  }

  getDeclarationValue(selector, prop, opts = {}) {
    const rawProp = String(prop || "").trim();
    const normProp = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
    return this.getDeclarations(selector, opts).get(normProp);
  }

  getDeclarationValues(selector, prop, opts = {}) {
    const rawProp = String(prop || "").trim();
    const normProp = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
    return this.getDeclarationEntries(selector, opts)
      .filter(entry => entry.prop === normProp)
      .map(entry => entry.value);
  }

  hasDeclaration(selector, prop, expectedValueOrRegExp, opts) {
    let expected = expectedValueOrRegExp;
    let queryOpts = opts;
    if (queryOpts === undefined && expected && typeof expected === "object" && !(expected instanceof RegExp)) {
      queryOpts = expected;
      expected = undefined;
    }

    const rawProp = String(prop || "").trim();
    const normProp = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
    const decls = this.getDeclarations(selector, queryOpts);
    if (!decls.has(normProp)) return false;
    return matchDeclarationValue(decls.get(normProp), expected);
  }

  // 与 hasDeclaration 的“后定义覆盖”语义互补：检查全部匹配声明条目（覆盖 overflow:hidden/clip、1.65em/1lh 等回退链）。
  hasAnyDeclaration(selector, prop, expectedValueOrRegExp, opts) {
    let expected = expectedValueOrRegExp;
    let queryOpts = opts;
    if (queryOpts === undefined && expected && typeof expected === "object" && !(expected instanceof RegExp)) {
      queryOpts = expected;
      expected = undefined;
    }

    const rawProp = String(prop || "").trim();
    const normProp = rawProp.startsWith("--") ? rawProp : rawProp.toLowerCase();
    const entries = this.getDeclarationEntries(selector, queryOpts).filter(entry => entry.prop === normProp);
    if (entries.length === 0) return false;
    if (expected === undefined) return true;
    return entries.some(entry => matchDeclarationValue(entry.value, expected));
  }

  getCustomProperties(selector = ":root", opts = {}) {
    const tokens = new Map();
    for (const [prop, value] of this.getDeclarations(selector, opts)) {
      if (prop.startsWith("--")) tokens.set(prop, value);
    }
    return tokens;
  }

  getKeyframes(name) {
    if (name === undefined || name === null) return [...this._keyframes];
    if (name instanceof RegExp) return this._keyframes.filter(kf => name.test(kf.name));
    const needle = String(name).trim();
    return this._keyframes.filter(kf => kf.name === needle);
  }

  getProperties(name) {
    if (name === undefined || name === null) return [...this._properties];
    if (name instanceof RegExp) return this._properties.filter(p => name.test(p.name));
    const needle = String(name).trim();
    return this._properties.filter(p => p.name === needle);
  }

  getAtRules(name) {
    if (name === undefined || name === null) return [...this._atRules];
    const needle = String(name).trim().replace(/^@/, "").toLowerCase();
    return this._atRules.filter(rule => rule.name === needle);
  }

  allSelectors(opts = {}) {
    const seen = new Set();
    const list = [];
    for (const rule of this.findRules(null, opts)) {
      for (const sel of rule.normalizedSelectors) {
        if (!seen.has(sel)) {
          seen.add(sel);
          list.push(sel);
        }
      }
    }
    return list;
  }
}

export function parseCss(cssText, { source = "<inline>", resolveImport = null, inheritedContext = null } = {}) {
  const shared = extractSharedUiBlocks(cssText, source);
  const stripped = stripCssComments(cssText);
  const out = {
    rules: [],
    keyframes: [],
    properties: [],
    atRules: [],
    files: [source],
    strippedChunks: [stripped],
    sharedUiBlocks: [...shared.blocks],
    sharedUiBlockErrors: [...shared.errors],
  };
  parseBlock(stripped, 0, stripped.length, createEmptyContext(inheritedContext), out, source, resolveImport);
  return new CssSheet(out);
}

// 从 index.html 提取全部本地 <link rel="stylesheet" href="...">，保留声明顺序，忽略 HTML 注释与外部链接。
function extractStylesheetLinksFromHtml(htmlText) {
  const withoutComments = String(htmlText || "").replace(/<!--[\s\S]*?-->/g, "");
  const hrefs = [];
  for (const match of withoutComments.matchAll(/<link\b([^>]*?)>/gi)) {
    const attrs = match[1];
    const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    if (!relMatch) continue;
    const relTokens = (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? "").toLowerCase().split(/\s+/);
    if (!relTokens.includes("stylesheet")) continue;

    const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i);
    if (!hrefMatch) continue;
    const href = (hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim();
    if (!href || EXTERNAL_URL_RE.test(href)) continue;
    hrefs.push(href);
  }
  return hrefs;
}

function resolveLocalCssPath(href, baseDir, rootDir) {
  const clean = href.split(/[?#]/)[0].trim();
  if (!clean || EXTERNAL_URL_RE.test(clean)) return null;
  if (clean.startsWith("/")) {
    return resolve(rootDir, clean.replace(/^\/+/, ""));
  }
  return resolve(baseDir, clean);
}

function formatSourceLabel(filePath, rootDir) {
  const rel = relative(rootDir, filePath).split("\\").join("/");
  if (rel && !rel.startsWith("..")) return posix.normalize(rel);
  return filePath.split("\\").join("/");
}

let defaultSheetCache = null;

export function clearHarnessCssCache() {
  defaultSheetCache = null;
}

export function loadHarnessCss(assetRoot = DEFAULT_ASSET_ROOT) {
  const target = resolve(assetRoot);
  const useDefaultCache = target === DEFAULT_ASSET_ROOT;
  if (useDefaultCache && defaultSheetCache) return defaultSheetCache;

  let rootDir = target;
  let entryFiles = [];

  if (existsSync(target) && statSync(target).isFile()) {
    rootDir = dirname(target);
    entryFiles = [target];
  } else {
    const indexHtmlPath = resolve(rootDir, "index.html");
    if (existsSync(indexHtmlPath)) {
      const html = readFileSync(indexHtmlPath, "utf8");
      const hrefs = extractStylesheetLinksFromHtml(html);
      for (const href of hrefs) {
        const resolved = resolveLocalCssPath(href, rootDir, rootDir);
        if (resolved && existsSync(resolved)) entryFiles.push(resolved);
      }
    }
    if (entryFiles.length === 0) {
      const fallbackStyle = resolve(rootDir, "style.css");
      if (existsSync(fallbackStyle)) entryFiles.push(fallbackStyle);
    }
  }

  const out = {
    rules: [],
    keyframes: [],
    properties: [],
    atRules: [],
    files: [],
    strippedChunks: [],
    sharedUiBlocks: [],
    sharedUiBlockErrors: [],
  };
  const fileSet = new Set();
  const visiting = new Set();

  function loadFile(filePath, ctx) {
    const canonical = process.platform === "win32" ? resolve(filePath).toLowerCase() : resolve(filePath);
    if (visiting.has(canonical)) return; // 防循环 @import 死循环
    if (!existsSync(filePath)) return;

    visiting.add(canonical);
    const label = formatSourceLabel(filePath, rootDir);
    if (!fileSet.has(label)) {
      fileSet.add(label);
      out.files.push(label);
    }

    const cssText = readFileSync(filePath, "utf8");
    const shared = extractSharedUiBlocks(cssText, label);
    out.sharedUiBlocks.push(...shared.blocks);
    out.sharedUiBlockErrors.push(...shared.errors);

    const stripped = stripCssComments(cssText);
    out.strippedChunks.push(stripped);
    const currentDir = dirname(filePath);

    parseBlock(stripped, 0, stripped.length, ctx, out, label, (importHref, childCtx) => {
      const targetImport = resolveLocalCssPath(importHref, currentDir, rootDir);
      if (targetImport) loadFile(targetImport, childCtx);
    });

    visiting.delete(canonical);
  }

  for (const entry of entryFiles) {
    loadFile(entry, createEmptyContext());
  }

  const sheet = new CssSheet(out);
  if (useDefaultCache) defaultSheetCache = sheet;
  return sheet;
}
