// Harness 前端测试防 OOM 安全基座（根治 Node 22 `node:assert` `myersDiff` O(N²) 堆外内存爆炸）：
// Node 22 `AssertionError` 内部调用 `util.inspect(val, { customInspect: false, depth: 1000, compact: false })`，
// 不仅忽略对象的 `[Symbol.for("nodejs.util.inspect.custom")]`，还会把带父子双链的循环模拟 DOM 树或超长多行文本
// 展开为数万行，随后 `myersDiff` 逐层分配 `new Int32Array(2*max+1)` 导致 O(N²) 堆外原生内存暴涨（40–50 GiB）
// 绕过 V8 堆上限直接打爆整机提交内存并拖垮宿主机上的 elves.exe。
//
// 本模块在加载时自动幂等安装全进程 `node:assert` / `node:assert/strict` / `assert.Assert` 安全防爆包装器：
// 1. 断言通过快路径：直接按原语义（Object.is / util.isDeepStrictEqual）返回，零额外对象遍历开销；
// 2. 普通小对象失败：按真实参数个数原样透传 Node 原生实现，100% 保留原生彩色 diff、重载语义与错误格式；
// 3. 高危对象失败（模拟 DOM、循环引用、超大对象图、超大 TypedArray、超多行长文本、内建对象挂载大属性）：
//    在构造 AssertionError 前先投影为有界可读摘要或安全 Error 镜像，彻底绕开 myersDiff 的 O(N²) 堆外爆炸，
//    并由 scripts/harness-test-hygiene.mjs 静态硬门禁强制全仓所有 node:assert 测试文件接入。

import assertLoose from "node:assert";
import assertStrict from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { inspect, isDeepStrictEqual } from "node:util";

const GUARD_INSTALLED_SYMBOL = Symbol.for("elves.harness.safeAssertGuard.installed");
const ORIGINALS_SYMBOL = Symbol.for("elves.harness.safeAssertGuard.originals");

export const SAFE_ASSERT_LIMITS = Object.freeze({
  maxNodes: 120,
  maxDepth: 6,
  maxProperties: 400,
  maxStringChars: 8000,
  maxStringLines: 120,
  maxTypedArrayLength: 256,
  summaryMaxDepth: 4,
  summaryMaxKeys: 24,
  summaryMaxItems: 24,
  summaryMaxTotalNodes: 80,
  summaryMaxStringChars: 360,
  summaryMaxStringLines: 16,
});

function countLinesUpTo(str, limit) {
  let lines = 1;
  let pos = -1;
  while ((pos = str.indexOf("\n", pos + 1)) !== -1) {
    lines++;
    if (lines > limit) return lines;
  }
  return lines;
}

function isCanonicalIndexKey(key, length) {
  if (length <= 0 || key.length === 0) return false;
  const code = key.charCodeAt(0);
  if (code < 48 || code > 57) return false;
  const idx = Number(key);
  return Number.isInteger(idx) && idx >= 0 && idx < length && String(idx) === key;
}

function isSameValueZero(a, b) {
  return Object.is(a, b) || (a === 0 && b === 0);
}

function isObjectLike(val) {
  return val !== null && (typeof val === "object" || typeof val === "function");
}

function isThenableLike(val) {
  return isObjectLike(val) && typeof val.then === "function";
}

function isClassFunction(fn) {
  if (typeof fn !== "function") return false;
  try {
    return /^\s*class[\s{]/.test(Function.prototype.toString.call(fn));
  } catch {
    return false;
  }
}

function isErrorConstructor(fn) {
  if (typeof fn !== "function") return false;
  if (fn === Error) return true;
  try {
    return fn.prototype instanceof Error;
  } catch {
    return false;
  }
}

function formatSafeSummaryText(summary) {
  if (typeof summary === "string") return summary;
  return inspect(summary, { depth: 3, breakLength: 120, compact: true });
}

function isBuiltinNonDomObject(value) {
  return Array.isArray(value)
    || value instanceof Date
    || value instanceof RegExp
    || value instanceof Map
    || value instanceof Set
    || value instanceof Error
    || value instanceof URL
    || value instanceof ArrayBuffer
    || ArrayBuffer.isView(value);
}

function getOwnExtraEnumerableKeys(obj, skipIndexLength = -1) {
  const strKeys = [];
  for (const k of Object.keys(obj)) {
    if (skipIndexLength >= 0 && isCanonicalIndexKey(k, skipIndexLength)) continue;
    strKeys.push(k);
  }
  const symKeys = [];
  for (const sym of Object.getOwnPropertySymbols(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, sym);
    if (desc?.enumerable) symKeys.push(sym);
  }
  return { strKeys, symKeys };
}

function hasOwnExtraEnumerableProps(obj, skipIndexLength = -1) {
  try {
    for (const k of Object.keys(obj)) {
      if (skipIndexLength >= 0 && isCanonicalIndexKey(k, skipIndexLength)) continue;
      return true;
    }
    for (const sym of Object.getOwnPropertySymbols(obj)) {
      const desc = Object.getOwnPropertyDescriptor(obj, sym);
      if (desc?.enumerable) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * 识别测试中构造的模拟 DOM 节点 / Document 对象（含非枚举的 parentNode / parentElement / ownerDocument）。
 * 收紧判定边界，避免将普通无循环业务 AST / 组件快照（仅含 tagName + children）误判为模拟 DOM。
 */
export function isMockDomLike(value) {
  if (!value || typeof value !== "object") return false;
  if (isBuiltinNonDomObject(value)) return false;
  try {
    if (typeof value.createElement === "function"
      && ("body" in value || "documentElement" in value || "head" in value)) {
      return true;
    }
    const hasParentLink = ("parentNode" in value && (value.parentNode === null || typeof value.parentNode === "object"))
      || ("parentElement" in value && (value.parentElement === null || typeof value.parentElement === "object"))
      || ("ownerDocument" in value && (value.ownerDocument === null || typeof value.ownerDocument === "object"));
    const hasElementShape = typeof value.tagName === "string"
      || typeof value.nodeType === "number"
      || Array.isArray(value.children)
      || Array.isArray(value.childNodes)
      || (value.classList != null && typeof value.classList === "object")
      || typeof value.appendChild === "function";
    if (hasParentLink && hasElementShape) return true;

    const isDomNodeType = value.nodeType === 1 || value.nodeType === 3 || value.nodeType === 11;
    const hasDomInterface = typeof value.appendChild === "function"
      || (value.classList != null && typeof value.classList === "object")
      || (value.dataset != null && typeof value.dataset === "object")
      || Array.isArray(value.childNodes);
    if (isDomNodeType && hasDomInterface) return true;

    return false;
  } catch {
    return false;
  }
}

/**
 * 将模拟 DOM 节点生成极简单行摘要（绝不遍历 parentNode / children / ownerDocument / listeners）。
 */
export function formatMockDomSummary(node) {
  try {
    if (typeof node.createElement === "function"
      && ("body" in node || "documentElement" in node || "head" in node)) {
      return "[MockDOM <#document>]";
    }
    const tag = typeof node.tagName === "string" && node.tagName
      ? node.tagName.toLowerCase()
      : (node.nodeType === 3 ? "#text" : node.nodeType === 11 ? "#fragment" : "node");
    const id = typeof node.id === "string" && node.id ? `#${node.id}` : "";
    const cls = typeof node.className === "string" && node.className.trim()
      ? `.${node.className.trim().split(/\s+/).slice(0, 4).join(".")}`
      : "";
    const turnId = node.dataset && typeof node.dataset.turnId === "string" && node.dataset.turnId
      ? ` data-turn-id="${node.dataset.turnId}"`
      : "";
    const key = node.dataset && typeof node.dataset.key === "string" && node.dataset.key
      ? ` data-key="${node.dataset.key}"`
      : "";
    const childCount = Array.isArray(node.children)
      ? node.children.length
      : (Array.isArray(node.childNodes) ? node.childNodes.length : 0);
    const childrenPart = childCount > 0 ? ` children=${childCount}` : "";
    return `[MockDOM <${tag}${id}${cls}${turnId}${key}${childrenPart}>]`;
  } catch {
    return "[MockDOM <node>]";
  }
}

/**
 * 将模拟 DOM 节点的反向指针属性设为不可枚举（enumerable: false），
 * 即使绕过 assert 直接调用 `util.inspect(node, { customInspect: false })` 也不会沿父链回溯引爆整棵树。
 * 对冻结/不可扩展对象或原型链上的 getter 保持无副作用不遮蔽。
 */
export function makeMockDomLinksNonEnumerable(node, linkNames = ["parentNode", "parentElement", "ownerDocument"]) {
  if (!node || typeof node !== "object") return node;
  const extensible = Object.isExtensible(node);
  for (const name of linkNames) {
    const desc = Object.getOwnPropertyDescriptor(node, name);
    if (desc) {
      if (desc.enumerable && desc.configurable) {
        Object.defineProperty(node, name, { ...desc, enumerable: false });
      }
      continue;
    }
    if (!extensible) continue;
    // 若属性已存在于原型链上（例如原型 getter），绝不新增自有 value: null 遮蔽原型链
    if (name in node) continue;
    Object.defineProperty(node, name, {
      value: null,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  return node;
}

/**
 * 判断一个值交给 Node 22 原生 `AssertionError` / `myersDiff` 是否存在堆外 OOM 或巨型展开风险。
 * 严格有界遍历，恒定在亚毫秒内返回；所有内建对象均会继续扫描挂载的自有可枚举字符串键与 Symbol 键，
 * 并通过跨字符串总行数计数器封堵多键海量换行符绕过。
 */
export function exceedsAssertDiffBudget(value, limits = SAFE_ASSERT_LIMITS) {
  if (typeof value === "string") {
    return value.length > limits.maxStringChars || countLinesUpTo(value, limits.maxStringLines) > limits.maxStringLines;
  }
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }

  const ancestors = new Set();
  let nodeCount = 0;
  let propCount = 0;
  let totalStringChars = 0;
  let totalStringLines = 0;

  function scan(cur, depth) {
    if (typeof cur === "string") {
      totalStringChars += cur.length;
      if (cur.length > limits.maxStringChars || totalStringChars > limits.maxStringChars * 2) return true;
      const lines = countLinesUpTo(cur, limits.maxStringLines);
      if (lines > limits.maxStringLines) return true;
      totalStringLines += lines;
      if (totalStringLines > limits.maxStringLines * 2) return true;
      return false;
    }
    if (cur === null || (typeof cur !== "object" && typeof cur !== "function")) {
      return false;
    }

    if (typeof cur === "function") {
      // 普通无自有可枚举属性与 Symbol 键的函数在 inspect 中仅占 1 行；挂有自定义属性/Symbol 键时纳入检查。
      let ownKeys;
      try { ownKeys = Object.keys(cur); } catch { return true; }
      if (ownKeys.length > limits.maxProperties) return true;
      let hasEnumSym = false;
      try {
        for (const sym of Object.getOwnPropertySymbols(cur)) {
          const desc = Object.getOwnPropertyDescriptor(cur, sym);
          if (desc?.enumerable) {
            hasEnumSym = true;
            break;
          }
        }
      } catch {
        return true;
      }
      if (ownKeys.length === 0 && !hasEnumSym) return false;
    }

    if (depth > limits.maxDepth) return true;
    nodeCount++;
    if (nodeCount > limits.maxNodes) return true;

    if (ancestors.has(cur)) return true;
    if (isMockDomLike(cur)) return true;

    ancestors.add(cur);
    try {
      let skipIndexLength = -1;

      if (ArrayBuffer.isView(cur)) {
        if (cur.byteLength > limits.maxTypedArrayLength) return true;
        if (!(cur instanceof DataView)) {
          skipIndexLength = cur.length;
        }
      } else if (cur instanceof ArrayBuffer) {
        if (cur.byteLength > limits.maxTypedArrayLength) return true;
      } else if (cur instanceof URL) {
        if (typeof cur.href === "string" && scan(cur.href, depth + 1)) return true;
      } else if (cur instanceof RegExp) {
        if (typeof cur.source === "string" && scan(cur.source, depth + 1)) return true;
      } else if (Array.isArray(cur)) {
        if (cur.length > limits.maxProperties) return true;
        skipIndexLength = cur.length;
        for (let i = 0; i < cur.length; i++) {
          propCount++;
          if (propCount > limits.maxProperties) return true;
          if (scan(cur[i], depth + 1)) return true;
        }
      } else if (cur instanceof Map) {
        if (cur.size > limits.maxProperties) return true;
        for (const [k, v] of cur.entries()) {
          propCount++;
          if (propCount > limits.maxProperties) return true;
          if (scan(k, depth + 1) || scan(v, depth + 1)) return true;
        }
      } else if (cur instanceof Set) {
        if (cur.size > limits.maxProperties) return true;
        for (const item of cur.values()) {
          propCount++;
          if (propCount > limits.maxProperties) return true;
          if (scan(item, depth + 1)) return true;
        }
      } else if (cur instanceof Error) {
        if (typeof cur.name === "string" && scan(cur.name, depth + 1)) return true;
        if (typeof cur.message === "string" && scan(cur.message, depth + 1)) return true;
        if (typeof cur.stack === "string" && scan(cur.stack, depth + 1)) return true;
        if ("cause" in cur && scan(cur.cause, depth + 1)) return true;
        if (typeof AggregateError === "function" && cur instanceof AggregateError && Array.isArray(cur.errors)) {
          if (scan(cur.errors, depth + 1)) return true;
        }
      }

      // 所有对象（含 Array/Map/Set/Date/RegExp/URL/TypedArray/ArrayBuffer/Error）均继续扫描自有可枚举字符串键与 Symbol 键
      let keys;
      try { keys = Object.keys(cur); } catch { return true; }
      const effectiveKeyCount = skipIndexLength >= 0 ? keys.length - Math.min(keys.length, skipIndexLength) : keys.length;
      if (effectiveKeyCount > limits.maxProperties) return true;
      for (const k of keys) {
        if (skipIndexLength >= 0 && isCanonicalIndexKey(k, skipIndexLength)) continue;
        propCount++;
        if (propCount > limits.maxProperties) return true;
        let child;
        try { child = cur[k]; } catch { return true; }
        if (scan(child, depth + 1)) return true;
      }

      let symbols;
      try { symbols = Object.getOwnPropertySymbols(cur); } catch { return true; }
      for (const sym of symbols) {
        let desc;
        try { desc = Object.getOwnPropertyDescriptor(cur, sym); } catch { return true; }
        if (!desc || !desc.enumerable) continue;
        propCount++;
        if (propCount > limits.maxProperties) return true;
        let child;
        try { child = cur[sym]; } catch { return true; }
        if (scan(child, depth + 1)) return true;
      }

      return false;
    } finally {
      ancestors.delete(cur);
    }
  }

  return scan(value, 0);
}

function truncateSafeString(str, limits = SAFE_ASSERT_LIMITS) {
  const lines = countLinesUpTo(str, limits.summaryMaxStringLines + 1);
  if (str.length <= limits.summaryMaxStringChars && lines <= limits.summaryMaxStringLines) {
    return str;
  }
  let head = str.slice(0, limits.summaryMaxStringChars);
  const split = head.split("\n");
  if (split.length > limits.summaryMaxStringLines) {
    head = split.slice(0, limits.summaryMaxStringLines).join("\n");
  }
  const totalLines = str.split("\n").length;
  return `${head} ... [truncated: ${str.length} chars, ${totalLines} lines]`;
}

/**
 * 将任意高危值投影为绝对有界、可读、不会触发 `myersDiff` O(N²) 内存爆炸的安全表示。
 */
export function summarizeSafeAssertValue(value, limits = SAFE_ASSERT_LIMITS) {
  const ancestors = new Set();
  let totalNodes = 0;

  function projectExtraPropsInto(target, cur, depth, skipIndexLength = -1) {
    let strKeys;
    let symKeys;
    try {
      ({ strKeys, symKeys } = getOwnExtraEnumerableKeys(cur, skipIndexLength));
    } catch {
      target.__uninspectable = true;
      return;
    }
    let count = 0;
    const total = strKeys.length + symKeys.length;
    for (const k of strKeys) {
      if (count >= limits.summaryMaxKeys) break;
      let val;
      try { val = cur[k]; } catch { val = "[Throws]"; }
      target[k] = project(val, depth + 1);
      count++;
    }
    for (const sym of symKeys) {
      if (count >= limits.summaryMaxKeys) break;
      let val;
      try { val = cur[sym]; } catch { val = "[Throws]"; }
      target[sym.toString()] = project(val, depth + 1);
      count++;
    }
    if (total > count) {
      target[`... +${total - count} more keys`] = "[truncated]";
    }
  }

  function project(cur, depth) {
    if (typeof cur === "string") {
      return truncateSafeString(cur, limits);
    }
    if (cur === null || (typeof cur !== "object" && typeof cur !== "function")) {
      return cur;
    }
    if (typeof cur === "function") {
      return `[Function${cur.name ? `: ${cur.name}` : " (anonymous)"}]`;
    }
    if (isMockDomLike(cur)) {
      return formatMockDomSummary(cur);
    }
    if (ancestors.has(cur)) {
      return "[Circular]";
    }

    if (cur instanceof Date) {
      if (!hasOwnExtraEnumerableProps(cur)) return cur;
      ancestors.add(cur);
      try {
        const iso = Number.isNaN(cur.getTime()) ? "Invalid Date" : cur.toISOString();
        const out = { __date: iso };
        projectExtraPropsInto(out, cur, depth);
        return out;
      } finally {
        ancestors.delete(cur);
      }
    }

    if (cur instanceof RegExp) {
      const sourceTooBig = cur.source.length > limits.summaryMaxStringChars;
      if (!sourceTooBig && !hasOwnExtraEnumerableProps(cur)) return cur;
      ancestors.add(cur);
      try {
        const out = { __regexp: truncateSafeString(String(cur), limits) };
        projectExtraPropsInto(out, cur, depth);
        return out;
      } finally {
        ancestors.delete(cur);
      }
    }

    if (cur instanceof URL) {
      const hrefTooBig = cur.href.length > limits.summaryMaxStringChars;
      if (!hrefTooBig && !hasOwnExtraEnumerableProps(cur)) return cur;
      ancestors.add(cur);
      try {
        const out = { __url: truncateSafeString(cur.href, limits) };
        projectExtraPropsInto(out, cur, depth);
        return out;
      } finally {
        ancestors.delete(cur);
      }
    }

    if (ArrayBuffer.isView(cur)) {
      const skipLen = cur instanceof DataView ? -1 : cur.length;
      const hasExtras = hasOwnExtraEnumerableProps(cur, skipLen);
      if (cur.byteLength > limits.maxTypedArrayLength || hasExtras) {
        const label = `[${cur.constructor?.name || "TypedArray"}(${cur.byteLength} bytes)${cur.byteLength > limits.maxTypedArrayLength ? " truncated" : ""}]`;
        if (!hasExtras) return label;
        ancestors.add(cur);
        try {
          const out = { __view: label };
          projectExtraPropsInto(out, cur, depth, skipLen);
          return out;
        } finally {
          ancestors.delete(cur);
        }
      }
      return cur;
    }

    if (cur instanceof ArrayBuffer) {
      const hasExtras = hasOwnExtraEnumerableProps(cur);
      if (cur.byteLength > limits.maxTypedArrayLength || hasExtras) {
        const label = `[ArrayBuffer(${cur.byteLength} bytes)${cur.byteLength > limits.maxTypedArrayLength ? " truncated" : ""}]`;
        if (!hasExtras) return label;
        ancestors.add(cur);
        try {
          const out = { __arrayBuffer: label };
          projectExtraPropsInto(out, cur, depth);
          return out;
        } finally {
          ancestors.delete(cur);
        }
      }
      return cur;
    }

    totalNodes++;
    if (totalNodes > limits.summaryMaxTotalNodes) {
      return Array.isArray(cur) ? `[Array(${cur.length}) truncated]` : "[Object truncated]";
    }
    if (depth >= limits.summaryMaxDepth) {
      if (Array.isArray(cur)) return `[Array(${cur.length})]`;
      if (cur instanceof Map) return `[Map(${cur.size})]`;
      if (cur instanceof Set) return `[Set(${cur.size})]`;
      const ctor = cur.constructor?.name;
      return ctor && ctor !== "Object" ? `[${ctor}]` : "[Object]";
    }

    ancestors.add(cur);
    try {
      if (Array.isArray(cur)) {
        const out = [];
        const take = Math.min(cur.length, limits.summaryMaxItems);
        for (let i = 0; i < take; i++) {
          out.push(project(cur[i], depth + 1));
        }
        if (cur.length > take) {
          out.push(`... +${cur.length - take} more items`);
        }
        return out;
      }

      if (cur instanceof Map) {
        const out = {};
        let idx = 0;
        for (const [k, v] of cur.entries()) {
          if (idx >= limits.summaryMaxKeys) {
            out[`... +${cur.size - idx} more entries`] = "[truncated]";
            break;
          }
          let keyLabel;
          if (typeof k === "string" || typeof k === "number" || typeof k === "boolean"
            || typeof k === "bigint" || k === null || k === undefined) {
            keyLabel = String(k);
          } else if (typeof k === "symbol") {
            keyLabel = k.toString();
          } else {
            const projectedKey = project(k, depth + 1);
            keyLabel = typeof projectedKey === "string"
              ? projectedKey
              : inspect(projectedKey, { depth: 2, breakLength: Infinity, compact: true });
          }
          if (Object.prototype.hasOwnProperty.call(out, keyLabel)) {
            keyLabel = `${keyLabel} (#${idx + 1})`;
          }
          out[keyLabel] = project(v, depth + 1);
          idx++;
        }
        return { __mapSize: cur.size, entries: out };
      }

      if (cur instanceof Set) {
        const out = [];
        let idx = 0;
        for (const item of cur.values()) {
          if (idx >= limits.summaryMaxItems) {
            out.push(`... +${cur.size - idx} more items`);
            break;
          }
          out.push(project(item, depth + 1));
          idx++;
        }
        return { __setSize: cur.size, values: out };
      }

      if (cur instanceof Error) {
        const out = {
          name: truncateSafeString(String(cur.name ?? ""), limits),
          message: truncateSafeString(String(cur.message ?? ""), limits),
        };
        if ("code" in cur) out.code = project(cur.code, depth + 1);
        if ("cause" in cur) out.cause = project(cur.cause, depth + 1);
        projectExtraPropsInto(out, cur, depth);
        return out;
      }

      const out = {};
      projectExtraPropsInto(out, cur, depth);
      return out;
    } finally {
      ancestors.delete(cur);
    }
  }

  return project(value, 0);
}

/**
 * 构造安全 Error 镜像：
 * 保留原始 Error 原型（TypeError / CustomError）、name、message（超长截断）、stack，
 * 遍历原对象全部自有属性与 cause：预算内的属性原样保留，仅将超预算的单个属性或深层超预算 cause 替换为安全摘要。
 */
export function buildSafeErrorMirror(err, depth = 0, seen = new Set()) {
  if (!exceedsAssertDiffBudget(err)) return err;
  if (!(err instanceof Error)) return summarizeSafeAssertValue(err);
  if (seen.has(err)) return "[Circular Error]";
  if (depth >= SAFE_ASSERT_LIMITS.summaryMaxDepth) return summarizeSafeAssertValue(err);

  seen.add(err);
  try {
    const proto = Object.getPrototypeOf(err);
    const safeErr = Object.create(proto);

    // 保留 name（若原型已一致且原对象无自有 name，则无需额外定义自有属性）
    const nameDesc = Object.getOwnPropertyDescriptor(err, "name");
    const rawName = typeof err.name === "string" ? err.name : String(err.name ?? "Error");
    const safeName = exceedsAssertDiffBudget(rawName) ? truncateSafeString(rawName) : rawName;
    if (nameDesc || safeErr.name !== safeName) {
      Object.defineProperty(safeErr, "name", {
        value: safeName,
        configurable: true,
        writable: true,
        enumerable: Boolean(nameDesc?.enumerable),
      });
    }

    // 保留 message（超长/超行时截断）
    const msgDesc = Object.getOwnPropertyDescriptor(err, "message");
    const rawMsg = err.message === undefined ? "" : String(err.message);
    const safeMsg = exceedsAssertDiffBudget(rawMsg) ? truncateSafeString(rawMsg) : rawMsg;
    Object.defineProperty(safeErr, "message", {
      value: safeMsg,
      configurable: true,
      writable: true,
      enumerable: Boolean(msgDesc?.enumerable),
    });

    // 保留 stack（普通堆栈完整保留，极端超长时截断）
    if (typeof err.stack === "string") {
      const stackDesc = Object.getOwnPropertyDescriptor(err, "stack");
      const safeStack = exceedsAssertDiffBudget(err.stack) ? truncateSafeString(err.stack) : err.stack;
      Object.defineProperty(safeErr, "stack", {
        value: safeStack,
        configurable: true,
        writable: true,
        enumerable: Boolean(stackDesc?.enumerable),
      });
    }

    // 保留 cause：预算内原样保留；超预算且为 Error 递归镜像，否则替换为有界摘要
    if ("cause" in err) {
      const causeDesc = Object.getOwnPropertyDescriptor(err, "cause");
      let rawCause;
      try { rawCause = err.cause; } catch { rawCause = "[Throws]"; }
      let safeCause = rawCause;
      if (exceedsAssertDiffBudget(rawCause)) {
        safeCause = rawCause instanceof Error
          ? buildSafeErrorMirror(rawCause, depth + 1, seen)
          : summarizeSafeAssertValue(rawCause);
      }
      Object.defineProperty(safeErr, "cause", {
        value: safeCause,
        configurable: true,
        writable: true,
        enumerable: Boolean(causeDesc?.enumerable),
      });
    }

    // 若为 AggregateError，保留 errors（预算内元素原样保留，超预算元素替换为镜像或摘要）
    if (typeof AggregateError === "function" && err instanceof AggregateError && Array.isArray(err.errors)) {
      const errorsDesc = Object.getOwnPropertyDescriptor(err, "errors");
      const rawErrors = err.errors;
      const safeErrors = !exceedsAssertDiffBudget(rawErrors)
        ? rawErrors
        : rawErrors.slice(0, SAFE_ASSERT_LIMITS.summaryMaxItems).map(item => (
          exceedsAssertDiffBudget(item)
            ? (item instanceof Error ? buildSafeErrorMirror(item, depth + 1, seen) : summarizeSafeAssertValue(item))
            : item
        ));
      if (rawErrors.length > SAFE_ASSERT_LIMITS.summaryMaxItems) {
        safeErrors.push(`... +${rawErrors.length - SAFE_ASSERT_LIMITS.summaryMaxItems} more errors`);
      }
      Object.defineProperty(safeErr, "errors", {
        value: safeErrors,
        configurable: true,
        writable: true,
        enumerable: Boolean(errorsDesc?.enumerable),
      });
    }

    // 遍历原对象全部自有属性与 Symbol 键：预算内的属性原样保留，仅替换超预算单属性
    const skipped = new Set(["name", "message", "stack", "cause", "errors"]);
    const ownNames = Object.getOwnPropertyNames(err).filter(k => !skipped.has(k));
    const ownSyms = Object.getOwnPropertySymbols(err);
    const maxPropsToKeep = SAFE_ASSERT_LIMITS.summaryMaxKeys;
    let keptCount = 0;

    for (const k of ownNames) {
      if (keptCount >= maxPropsToKeep) break;
      const desc = Object.getOwnPropertyDescriptor(err, k);
      if (!desc) continue;
      let val;
      try { val = "value" in desc ? desc.value : err[k]; } catch { val = "[Throws]"; }
      const safeVal = exceedsAssertDiffBudget(val) ? summarizeSafeAssertValue(val) : val;
      Object.defineProperty(safeErr, k, {
        value: safeVal,
        configurable: true,
        writable: true,
        enumerable: Boolean(desc.enumerable),
      });
      keptCount++;
    }

    for (const sym of ownSyms) {
      if (keptCount >= maxPropsToKeep) break;
      const desc = Object.getOwnPropertyDescriptor(err, sym);
      if (!desc) continue;
      let val;
      try { val = "value" in desc ? desc.value : err[sym]; } catch { val = "[Throws]"; }
      const safeVal = exceedsAssertDiffBudget(val) ? summarizeSafeAssertValue(val) : val;
      Object.defineProperty(safeErr, sym, {
        value: safeVal,
        configurable: true,
        writable: true,
        enumerable: Boolean(desc.enumerable),
      });
      keptCount++;
    }

    const totalExtra = ownNames.length + ownSyms.length;
    if (totalExtra > keptCount) {
      Object.defineProperty(safeErr, `... +${totalExtra - keptCount} more props`, {
        value: "[truncated]",
        configurable: true,
        writable: true,
        enumerable: true,
      });
    }

    // 最终预算兜底：防止多个各自合规的小属性合计后仍超预算
    if (exceedsAssertDiffBudget(safeErr)) {
      const compactErr = Object.create(proto);
      Object.defineProperty(compactErr, "name", { value: safeName, configurable: true, writable: true, enumerable: false });
      Object.defineProperty(compactErr, "message", { value: safeMsg, configurable: true, writable: true, enumerable: false });
      if (typeof err.stack === "string") {
        Object.defineProperty(compactErr, "stack", {
          value: truncateSafeString(err.stack),
          configurable: true,
          writable: true,
          enumerable: false,
        });
      }
      if ("cause" in err) {
        Object.defineProperty(compactErr, "cause", {
          value: summarizeSafeAssertValue(err.cause),
          configurable: true,
          writable: true,
          enumerable: false,
        });
      }
      return compactErr;
    }

    return safeErr;
  } finally {
    seen.delete(err);
  }
}

// ---------------------------------------------------------------------------
// 语义保真的 partialDeepStrictEqual（对齐 Node 22 原生语义）
// ---------------------------------------------------------------------------

function matchOwnExtraPropsPartial(actual, expected, seen, skipIndexLength = -1) {
  for (const key of Object.keys(expected)) {
    if (skipIndexLength >= 0 && isCanonicalIndexKey(key, skipIndexLength)) continue;
    if (!Object.prototype.propertyIsEnumerable.call(actual, key)) return false;
    if (!isPartialDeepStrictMatch(actual[key], expected[key], seen)) return false;
  }
  for (const sym of Object.getOwnPropertySymbols(expected)) {
    const desc = Object.getOwnPropertyDescriptor(expected, sym);
    if (!desc?.enumerable) continue;
    if (!Object.prototype.propertyIsEnumerable.call(actual, sym)) return false;
    if (!isPartialDeepStrictMatch(actual[sym], expected[sym], seen)) return false;
  }
  return true;
}

const BIPARTITE_DENSE_CACHE_LIMIT = 250_000;

// 通用 Kuhn 增广路二分图最大匹配（O(V * E) 多项式时间）：
// 严格等价于回溯一对一匹配，但彻底避免大集合最坏情况 O(N!) 指数卡死；
// 当 leftCount * rightCount > 250_000 时改用按需稀疏 Map 缓存（并在超过上限后停止写入直接计算），
// 并复用单份 visitedStamp 数组，消除超大集合触发 GB 级 TypedArray 分配风险。
export function hasCompleteBipartiteMatch(leftCount, rightCount, tryFastRightIndices, canMatch) {
  if (leftCount === 0) return true;
  if (rightCount < leftCount) return false;
  const matchR = new Int32Array(rightCount).fill(-1);
  const visitedStamp = new Int32Array(rightCount);
  const totalPairs = leftCount * rightCount;
  const useDenseCache = totalPairs <= BIPARTITE_DENSE_CACHE_LIMIT;
  // 稠密模式：0 = 未知，1 = 可匹配，-1 = 不可匹配；稀疏模式：Map<idx, boolean> 且限制写入条目数
  const denseCache = useDenseCache ? new Int8Array(totalPairs) : null;
  const sparseCache = useDenseCache ? null : new Map();

  function checkEdge(i, j) {
    const idx = i * rightCount + j;
    if (denseCache !== null) {
      const cached = denseCache[idx];
      if (cached !== 0) return cached === 1;
      const ok = Boolean(canMatch(i, j));
      denseCache[idx] = ok ? 1 : -1;
      return ok;
    }
    if (sparseCache.has(idx)) return sparseCache.get(idx);
    const ok = Boolean(canMatch(i, j));
    if (sparseCache.size < BIPARTITE_DENSE_CACHE_LIMIT) {
      sparseCache.set(idx, ok);
    }
    return ok;
  }

  function dfs(i, stamp) {
    const fastIndices = tryFastRightIndices ? tryFastRightIndices(i) : null;
    if (fastIndices) {
      for (const j of fastIndices) {
        if (visitedStamp[j] === stamp) continue;
        if (!checkEdge(i, j)) continue;
        visitedStamp[j] = stamp;
        if (matchR[j] === -1 || dfs(matchR[j], stamp)) {
          matchR[j] = i;
          return true;
        }
      }
    }
    for (let j = 0; j < rightCount; j++) {
      if (visitedStamp[j] === stamp) continue;
      if (!checkEdge(i, j)) continue;
      visitedStamp[j] = stamp;
      if (matchR[j] === -1 || dfs(matchR[j], stamp)) {
        matchR[j] = i;
        return true;
      }
    }
    return false;
  }

  for (let i = 0; i < leftCount; i++) {
    if (!dfs(i, i + 1)) return false;
  }
  return true;
}

function matchSetPartial(actual, expected, seen) {
  if (!(actual instanceof Set) || actual.size < expected.size) return false;
  const actualVals = [...actual.values()];
  const usedPrim = new Uint8Array(actualVals.length);
  const objectExpected = [];

  // 原始值先直接通过 actual.has(v) 一步到位校验并占位，剩余对象项进入一对一二分图匹配
  for (const expVal of expected.values()) {
    if (expVal === null || typeof expVal !== "object") {
      if (!actual.has(expVal)) return false;
      for (let j = 0; j < actualVals.length; j++) {
        if (!usedPrim[j] && isSameValueZero(actualVals[j], expVal)) {
          usedPrim[j] = 1;
          break;
        }
      }
    } else {
      objectExpected.push(expVal);
    }
  }

  if (objectExpected.length > 0) {
    const remainingActual = [];
    for (let j = 0; j < actualVals.length; j++) {
      if (!usedPrim[j]) remainingActual.push(actualVals[j]);
    }
    const ok = hasCompleteBipartiteMatch(
      objectExpected.length,
      remainingActual.length,
      i => {
        const expVal = objectExpected[i];
        const idx = remainingActual.findIndex(v => isSameValueZero(v, expVal));
        return idx >= 0 ? [idx] : null;
      },
      (i, j) => isPartialDeepStrictMatch(remainingActual[j], objectExpected[i], seen)
    );
    if (!ok) return false;
  }

  return matchOwnExtraPropsPartial(actual, expected, seen);
}

function matchMapPartial(actual, expected, seen) {
  if (!(actual instanceof Map) || actual.size < expected.size) return false;
  const actualEntries = [...actual.entries()];
  const usedPrim = new Uint8Array(actualEntries.length);
  const objectEntries = [];

  for (const [expKey, expVal] of expected.entries()) {
    if (expKey === null || typeof expKey !== "object") {
      if (!actual.has(expKey)) return false;
      if (!isPartialDeepStrictMatch(actual.get(expKey), expVal, seen)) return false;
      for (let j = 0; j < actualEntries.length; j++) {
        if (!usedPrim[j] && isSameValueZero(actualEntries[j][0], expKey)) {
          usedPrim[j] = 1;
          break;
        }
      }
    } else {
      objectEntries.push([expKey, expVal]);
    }
  }

  if (objectEntries.length > 0) {
    const remainingEntries = [];
    for (let j = 0; j < actualEntries.length; j++) {
      if (!usedPrim[j]) remainingEntries.push(actualEntries[j]);
    }
    const ok = hasCompleteBipartiteMatch(
      objectEntries.length,
      remainingEntries.length,
      i => {
        const [expKey] = objectEntries[i];
        if (!actual.has(expKey)) return null;
        const idx = remainingEntries.findIndex(([actKey]) => isSameValueZero(actKey, expKey));
        return idx >= 0 ? [idx] : null;
      },
      (i, j) => {
        const [expKey, expVal] = objectEntries[i];
        const [actKey, actVal] = remainingEntries[j];
        return isPartialDeepStrictMatch(actKey, expKey, seen) && isPartialDeepStrictMatch(actVal, expVal, seen);
      }
    );
    if (!ok) return false;
  }

  return matchOwnExtraPropsPartial(actual, expected, seen);
}

// 轻量安全的局部深比较，仅当 partialDeepStrictEqual 入参命中高危大对象/DOM 预算时替代原生入口防止失败路径爆内存。
function isPartialDeepStrictMatch(actual, expected, seen = new WeakMap()) {
  if (Object.is(actual, expected)) return true;
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") {
    return false;
  }
  if (isDeepStrictEqual(actual, expected)) return true;

  let paired = seen.get(actual);
  if (paired && paired.has(expected)) return true;
  if (!paired) {
    paired = new WeakSet();
    seen.set(actual, paired);
  }
  paired.add(expected);

  try {
    if (expected instanceof Error) {
      if (!(actual instanceof Error)) return false;
      if (expected.name && actual.name !== expected.name) return false;
      if (expected.message && actual.message !== expected.message) return false;
      if ("cause" in expected) {
        if (!("cause" in actual)) return false;
        if (!isPartialDeepStrictMatch(actual.cause, expected.cause, seen)) return false;
      }
      if (typeof AggregateError === "function" && expected instanceof AggregateError) {
        if (!(actual instanceof AggregateError)) return false;
        if (!isPartialDeepStrictMatch(actual.errors, expected.errors, seen)) return false;
      }
      return matchOwnExtraPropsPartial(actual, expected, seen);
    }

    if (Array.isArray(expected)) {
      if (!Array.isArray(actual) || actual.length < expected.length) return false;
      let searchFrom = 0;
      for (let i = 0; i < expected.length; i++) {
        let matched = false;
        for (let j = searchFrom; j < actual.length; j++) {
          if (isPartialDeepStrictMatch(actual[j], expected[i], seen)) {
            searchFrom = j + 1;
            matched = true;
            break;
          }
        }
        if (!matched) return false;
      }
      return matchOwnExtraPropsPartial(actual, expected, seen, expected.length);
    }

    if (expected instanceof Map) {
      return matchMapPartial(actual, expected, seen);
    }

    if (expected instanceof Set) {
      return matchSetPartial(actual, expected, seen);
    }

    if (expected instanceof RegExp) {
      if (!(actual instanceof RegExp)) return false;
      if (actual.source !== expected.source
        || actual.flags !== expected.flags
        || actual.lastIndex !== expected.lastIndex) {
        return false;
      }
      return matchOwnExtraPropsPartial(actual, expected, seen);
    }

    if (expected instanceof Date) {
      if (!(actual instanceof Date)) return false;
      if (!Object.is(actual.getTime(), expected.getTime())) return false;
      return matchOwnExtraPropsPartial(actual, expected, seen);
    }

    if (expected instanceof URL) {
      if (!(actual instanceof URL)) return false;
      if (actual.href !== expected.href) return false;
      return matchOwnExtraPropsPartial(actual, expected, seen);
    }

    if (ArrayBuffer.isView(expected)) {
      if (!ArrayBuffer.isView(actual)) return false;
      if (actual.constructor !== expected.constructor) return false;
      if (actual.byteLength !== expected.byteLength) return false;
      const actBytes = new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength);
      const expBytes = new Uint8Array(expected.buffer, expected.byteOffset, expected.byteLength);
      for (let i = 0; i < expBytes.length; i++) {
        if (actBytes[i] !== expBytes[i]) return false;
      }
      const skipLen = expected instanceof DataView ? -1 : expected.length;
      return matchOwnExtraPropsPartial(actual, expected, seen, skipLen);
    }

    if (expected instanceof ArrayBuffer) {
      if (!(actual instanceof ArrayBuffer)) return false;
      if (actual.constructor !== expected.constructor) return false;
      if (actual.byteLength !== expected.byteLength) return false;
      const actBytes = new Uint8Array(actual);
      const expBytes = new Uint8Array(expected);
      for (let i = 0; i < expBytes.length; i++) {
        if (actBytes[i] !== expBytes[i]) return false;
      }
      return matchOwnExtraPropsPartial(actual, expected, seen);
    }

    return matchOwnExtraPropsPartial(actual, expected, seen);
  } finally {
    paired.delete(expected);
  }
}

// ---------------------------------------------------------------------------
// 语义保真且带循环保护的宽松深比较 isDeepLooseEqual（对齐 Node 22 loose.deepEqual）
// ---------------------------------------------------------------------------

function getBoxedPrimitiveTag(obj) {
  const tag = Object.prototype.toString.call(obj);
  if (tag === "[object Number]" || tag === "[object String]"
    || tag === "[object Boolean]" || tag === "[object Symbol]" || tag === "[object BigInt]") {
    return tag;
  }
  return null;
}

function matchOwnKeysLoose(a, b, seen, skipIndexLengthA = -1, skipIndexLengthB = -1) {
  const keysA = Object.keys(a).filter(k => !(skipIndexLengthA >= 0 && isCanonicalIndexKey(k, skipIndexLengthA)));
  const keysB = Object.keys(b).filter(k => !(skipIndexLengthB >= 0 && isCanonicalIndexKey(k, skipIndexLengthB)));
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.propertyIsEnumerable.call(b, k)) return false;
    if (!isDeepLooseEqual(a[k], b[k], seen)) return false;
  }
  return true;
}

function matchSetLoose(a, b, seen) {
  if (a.size !== b.size) return false;
  const valsA = [...a.values()];
  const valsB = [...b.values()];
  const ok = hasCompleteBipartiteMatch(
    valsA.length,
    valsB.length,
    i => {
      const va = valsA[i];
      const idx = valsB.findIndex(vb => isSameValueZero(va, vb));
      return idx >= 0 ? [idx] : null;
    },
    (i, j) => isDeepLooseEqual(valsA[i], valsB[j], seen)
  );
  if (!ok) return false;
  return matchOwnKeysLoose(a, b, seen);
}

function matchMapLoose(a, b, seen) {
  if (a.size !== b.size) return false;
  const entriesA = [...a.entries()];
  const entriesB = [...b.entries()];
  const ok = hasCompleteBipartiteMatch(
    entriesA.length,
    entriesB.length,
    i => {
      const [ka] = entriesA[i];
      const idx = entriesB.findIndex(([kb]) => isSameValueZero(ka, kb));
      return idx >= 0 ? [idx] : null;
    },
    (i, j) => isDeepLooseEqual(entriesA[i][0], entriesB[j][0], seen)
      && isDeepLooseEqual(entriesA[i][1], entriesB[j][1], seen)
  );
  if (!ok) return false;
  return matchOwnKeysLoose(a, b, seen);
}

/**
 * 带循环保护的宽松深比较（对齐 Node 22 `assert.deepEqual` / `notDeepEqual` 语义，保留 `1 == "1"`、
 * `+0 == -0`、`NaN == NaN`、`null == undefined`、忽略原型与 Symbol 键等规则）。
 */
export function isDeepLooseEqual(a, b, seen = new WeakMap()) {
  if (a === b) return true;
  const aIsObj = a !== null && typeof a === "object";
  const bIsObj = b !== null && typeof b === "object";
  if (!aIsObj && !bIsObj) {
    // eslint-disable-next-line eqeqeq
    return a == b || (Number.isNaN(a) && Number.isNaN(b));
  }
  if (aIsObj !== bIsObj) {
    return false;
  }

  let paired = seen.get(a);
  if (paired && paired.has(b)) return true;
  if (!paired) {
    paired = new WeakSet();
    seen.set(a, paired);
  }
  paired.add(b);

  try {
    const aArr = Array.isArray(a);
    const bArr = Array.isArray(b);
    if (aArr !== bArr) return false;
    if (aArr) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (!isDeepLooseEqual(a[i], b[i], seen)) return false;
      }
      return matchOwnKeysLoose(a, b, seen, a.length, b.length);
    }

    const aDate = a instanceof Date;
    const bDate = b instanceof Date;
    if (aDate !== bDate) return false;
    if (aDate) {
      const ta = a.getTime();
      const tb = b.getTime();
      if (ta !== tb && !(Number.isNaN(ta) && Number.isNaN(tb))) return false;
      return matchOwnKeysLoose(a, b, seen);
    }

    const aRe = a instanceof RegExp;
    const bRe = b instanceof RegExp;
    if (aRe !== bRe) return false;
    if (aRe) {
      if (a.source !== b.source || a.flags !== b.flags || a.lastIndex !== b.lastIndex) return false;
      return matchOwnKeysLoose(a, b, seen);
    }

    const aUrl = a instanceof URL;
    const bUrl = b instanceof URL;
    if (aUrl !== bUrl) return false;
    if (aUrl) {
      if (a.href !== b.href) return false;
      return matchOwnKeysLoose(a, b, seen);
    }

    const aErr = a instanceof Error;
    const bErr = b instanceof Error;
    if (aErr !== bErr) return false;
    if (aErr) {
      if (a.name !== b.name || a.message !== b.message) return false;
      if (("cause" in a) !== ("cause" in b)) return false;
      if ("cause" in a && !isDeepLooseEqual(a.cause, b.cause, seen)) return false;
      return matchOwnKeysLoose(a, b, seen);
    }

    const aView = ArrayBuffer.isView(a);
    const bView = ArrayBuffer.isView(b);
    if (aView !== bView) return false;
    if (aView) {
      if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
      const bytesA = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const bytesB = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      for (let i = 0; i < bytesA.length; i++) {
        if (bytesA[i] !== bytesB[i]) return false;
      }
      const skipA = a instanceof DataView ? -1 : a.length;
      const skipB = b instanceof DataView ? -1 : b.length;
      return matchOwnKeysLoose(a, b, seen, skipA, skipB);
    }

    const aBuf = a instanceof ArrayBuffer;
    const bBuf = b instanceof ArrayBuffer;
    if (aBuf !== bBuf) return false;
    if (aBuf) {
      if (a.byteLength !== b.byteLength) return false;
      const bytesA = new Uint8Array(a);
      const bytesB = new Uint8Array(b);
      for (let i = 0; i < bytesA.length; i++) {
        if (bytesA[i] !== bytesB[i]) return false;
      }
      return matchOwnKeysLoose(a, b, seen);
    }

    const aBoxed = getBoxedPrimitiveTag(a);
    const bBoxed = getBoxedPrimitiveTag(b);
    if (aBoxed !== bBoxed) return false;
    if (aBoxed !== null) {
      const va = a.valueOf();
      const vb = b.valueOf();
      if (!Object.is(va, vb) && !(va === 0 && vb === 0)) return false;
      return matchOwnKeysLoose(a, b, seen);
    }

    const aSet = a instanceof Set;
    const bSet = b instanceof Set;
    if (aSet !== bSet) return false;
    if (aSet) return matchSetLoose(a, b, seen);

    const aMap = a instanceof Map;
    const bMap = b instanceof Map;
    if (aMap !== bMap) return false;
    if (aMap) return matchMapLoose(a, b, seen);

    return matchOwnKeysLoose(a, b, seen);
  } finally {
    paired.delete(b);
  }
}

// ---------------------------------------------------------------------------
// throws / doesNotThrow / rejects / doesNotReject 安全语义引擎
// ---------------------------------------------------------------------------

function getErrorRegExpTarget(actual) {
  if (typeof actual === "string") return actual;
  if (actual instanceof Error) {
    try {
      return Error.prototype.toString.call(actual);
    } catch {
      return `${actual.name ?? "Error"}: ${actual.message ?? ""}`;
    }
  }
  if (Array.isArray(actual) && exceedsAssertDiffBudget(actual)) {
    return formatSafeSummaryText(summarizeSafeAssertValue(actual));
  }
  try {
    return String(actual);
  } catch {
    return formatSafeSummaryText(summarizeSafeAssertValue(actual));
  }
}

function matchesErrorTemplate(actual, expected) {
  if (!isObjectLike(actual)) return false;
  const keys = Object.keys(expected);
  if (expected instanceof Error) {
    if (!keys.includes("name")) keys.push("name");
    if (!keys.includes("message")) keys.push("message");
  }
  for (const key of keys) {
    if (!(key in actual)) return false;
    const expVal = expected[key];
    const actVal = actual[key];
    if (expVal instanceof RegExp) {
      if (typeof actVal !== "string" || !expVal.test(actVal)) return false;
    } else if (!isDeepStrictEqual(actVal, expVal)) {
      return false;
    }
  }
  return true;
}

function makeHandledRejectedPlaceholder() {
  const p = Promise.reject(new Error("placeholder"));
  p.catch(() => {});
  return p;
}

function invokeNativeAssertCleanStack(origFn, ctx, args, callerFn) {
  try {
    return origFn.apply(ctx, args);
  } catch (err) {
    if (err instanceof Error && typeof Error.captureStackTrace === "function") {
      Error.captureStackTrace(err, callerFn);
    }
    throw err;
  }
}

function throwSafeAssertionError({ AssertionError, actual, expected, message, operator, stackStartFn }) {
  if (message instanceof Error) {
    throw exceedsAssertDiffBudget(message) ? buildSafeErrorMirror(message) : message;
  }
  let safeActual = exceedsAssertDiffBudget(actual) ? summarizeSafeAssertValue(actual) : actual;
  let safeExpected = exceedsAssertDiffBudget(expected) ? summarizeSafeAssertValue(expected) : expected;

  // 若两个不同对象（如两个同类 MockDOM 节点）投影后文本完全相同，附加引用区分标记，避免 diff 呈现“两边一模一样”。
  if (operator !== "notStrictEqual" && operator !== "notEqual"
    && operator !== "notDeepStrictEqual" && operator !== "notDeepEqual"
    && isObjectLike(actual) && isObjectLike(expected) && actual !== expected
    && isDeepStrictEqual(safeActual, safeExpected)) {
    safeActual = typeof safeActual === "string"
      ? `${safeActual} (actual ref #1)`
      : { __ref: "actual #1", summary: safeActual };
    safeExpected = typeof safeExpected === "string"
      ? `${safeExpected} (expected ref #2)`
      : { __ref: "expected #2", summary: safeExpected };
  }

  throw new AssertionError({
    actual: safeActual,
    expected: safeExpected,
    message,
    operator,
    stackStartFn,
  });
}

function validateSafeExpectedError({ origFn, ctx, actual, rest, operator, stackStartFn, AssertionError, isAsync }) {
  if (rest.length === 0) return;
  const error = rest[0];
  const message = rest.length >= 2 ? rest[1] : undefined;

  if (error === undefined || error === null) return;

  // 2 参字符串消息重载（如 assert.throws(fn, "custom msg") / assert.rejects(p, "custom msg")）：已抛错直接 PASS；
  // Node 22 原生契约：只要传 >= 3 参（rest.length >= 2）且第 2 参为 string，即使第 3 参为 undefined 也抛 ERR_INVALID_ARG_TYPE。
  if (typeof error === "string") {
    if (rest.length >= 2) {
      const placeholder = isAsync ? makeHandledRejectedPlaceholder() : () => { throw new Error("placeholder"); };
      return isAsync
        ? origFn.call(ctx, placeholder, ...rest)
        : invokeNativeAssertCleanStack(origFn, ctx, [placeholder, ...rest], stackStartFn);
    }
    return;
  }

  if (error instanceof RegExp) {
    if (error.test(getErrorRegExpTarget(actual))) return;
    const safeActual = buildSafeErrorMirror(actual);
    const defaultMsg = `The input did not match the regular expression ${error}. Input:\n\n${inspect(getErrorRegExpTarget(safeActual))}\n`;
    throwSafeAssertionError({
      AssertionError,
      actual: safeActual,
      expected: error,
      message: message !== undefined ? message : defaultMsg,
      operator,
      stackStartFn,
    });
  }

  if (typeof error === "function") {
    if (error.prototype !== undefined) {
      try {
        if (actual instanceof error) return;
      } catch {
        // 忽略自定义 Symbol.hasInstance 异常，按不匹配继续判断
      }
    }
    // 区分 Class / Error 构造器与普通 validator：严禁把 class CustomErr {} 或 Error 子类当作普通函数调用
    if (isErrorConstructor(error) || isClassFunction(error)) {
      throwSafeAssertionError({
        AssertionError,
        actual: buildSafeErrorMirror(actual),
        expected: error,
        message,
        operator,
        stackStartFn,
      });
    }
    // 非 class validator 仅调用一次，抛错直接透传
    const validationResult = error(actual);
    if (validationResult === true) return;
    const safeActual = buildSafeErrorMirror(actual);
    const safeRes = exceedsAssertDiffBudget(validationResult)
      ? summarizeSafeAssertValue(validationResult)
      : validationResult;
    const defaultMsg = `The validation function is expected to return "true". Received ${inspect(safeRes, { depth: 2, breakLength: 120, compact: true })}`;
    throwSafeAssertionError({
      AssertionError,
      actual: safeActual,
      expected: error,
      message: message !== undefined ? message : defaultMsg,
      operator,
      stackStartFn,
    });
  }

  if (typeof error === "object") {
    if (!(error instanceof Error) && Object.keys(error).length === 0) {
      const placeholder = isAsync ? makeHandledRejectedPlaceholder() : () => { throw new Error("placeholder"); };
      return isAsync
        ? origFn.call(ctx, placeholder, ...rest)
        : invokeNativeAssertCleanStack(origFn, ctx, [placeholder, ...rest], stackStartFn);
    }
    if (matchesErrorTemplate(actual, error)) return;
    const safeActual = buildSafeErrorMirror(actual);
    const safeExpected = exceedsAssertDiffBudget(error)
      ? (error instanceof Error ? buildSafeErrorMirror(error) : summarizeSafeAssertValue(error))
      : error;
    throwSafeAssertionError({
      AssertionError,
      actual: safeActual,
      expected: safeExpected,
      message,
      operator,
      stackStartFn,
    });
  }

  // 其他非法 error 参数类型（如数字/布尔），委托原生抛标准 ERR_INVALID_ARG_TYPE
  const placeholder = isAsync ? makeHandledRejectedPlaceholder() : () => { throw new Error("placeholder"); };
  return isAsync
    ? origFn.call(ctx, placeholder, ...rest)
    : invokeNativeAssertCleanStack(origFn, ctx, [placeholder, ...rest], stackStartFn);
}

function throwSafeUnwantedError({ AssertionError, actual, message, operator, stackStartFn, isAsync }) {
  const safeActual = buildSafeErrorMirror(actual);
  const actualMsg = actual && typeof actual === "object" && typeof actual.message === "string"
    ? truncateSafeString(actual.message)
    : formatSafeSummaryText(summarizeSafeAssertValue(actual));
  const noun = isAsync ? "rejection" : "exception";
  let msgText = "";
  if (message !== undefined) {
    msgText = message instanceof Error
      ? `${message.name}: ${truncateSafeString(String(message.message ?? ""))}`
      : String(message);
  }
  const fullMessage = msgText
    ? `Got unwanted ${noun}: ${msgText}\nActual message: "${actualMsg}"`
    : `Got unwanted ${noun}.\nActual message: "${actualMsg}"`;

  throw new AssertionError({
    actual: safeActual,
    expected: undefined,
    message: fullMessage,
    operator,
    stackStartFn,
  });
}

function validateSafeNoError({ origFn, ctx, actual, rest, operator, stackStartFn, AssertionError, isAsync }) {
  let error = rest.length >= 1 ? rest[0] : undefined;
  let message = rest.length >= 2 ? rest[1] : undefined;

  if (typeof error === "string") {
    message = error;
    error = undefined;
  }

  if (error === undefined || error === null) {
    throwSafeUnwantedError({ AssertionError, actual, message, operator, stackStartFn, isAsync });
  }

  if (error instanceof RegExp) {
    if (error.test(getErrorRegExpTarget(actual))) {
      throwSafeUnwantedError({ AssertionError, actual, message, operator, stackStartFn, isAsync });
    }
    // 过滤不匹配：原样重抛原始 actual（绝不重抛假壳）
    throw actual;
  }

  if (typeof error === "function") {
    if (error.prototype !== undefined) {
      try {
        if (actual instanceof error) {
          throwSafeUnwantedError({ AssertionError, actual, message, operator, stackStartFn, isAsync });
        }
      } catch (e) {
        if (e instanceof AssertionError) throw e;
      }
    }
    if (isErrorConstructor(error) || isClassFunction(error)) {
      throw actual;
    }
    // 非 class validator 仅调用一次，抛错直接透传
    if (error(actual) === true) {
      throwSafeUnwantedError({ AssertionError, actual, message, operator, stackStartFn, isAsync });
    }
    throw actual;
  }

  // 非法 expected 参数类型（例如对象模板或数字）：委托原生抛标准 ERR_INVALID_ARG_TYPE，避免大对象触发展开
  const safeBadExpected = (typeof error === "object" && error !== null && exceedsAssertDiffBudget(error)) ? {} : error;
  const placeholder = isAsync ? makeHandledRejectedPlaceholder() : () => { throw new Error("placeholder"); };
  return isAsync
    ? origFn.call(ctx, placeholder, safeBadExpected, ...rest.slice(1))
    : invokeNativeAssertCleanStack(origFn, ctx, [placeholder, safeBadExpected, ...rest.slice(1)], stackStartFn);
}

function createGuardedComparator({ origFn, AssertionError, operator, passes }) {
  return function guardedAssert(actual, expected, message) {
    if (arguments.length < 2) {
      return invokeNativeAssertCleanStack(origFn, this, arguments, guardedAssert);
    }
    if (passes(actual, expected)) return;
    if (!exceedsAssertDiffBudget(actual) && !exceedsAssertDiffBudget(expected)) {
      return invokeNativeAssertCleanStack(origFn, this, arguments, guardedAssert);
    }
    throwSafeAssertionError({
      AssertionError,
      actual,
      expected,
      message,
      operator,
      stackStartFn: guardedAssert,
    });
  };
}

function createSafeExceptionMethods(originals, AssertionError) {
  function safeThrows(block, ...rest) {
    if (typeof block !== "function") {
      return invokeNativeAssertCleanStack(originals.strict.throws, this, arguments, safeThrows);
    }
    let threw = false;
    let actual;
    try {
      block();
    } catch (err) {
      threw = true;
      actual = err;
    }
    const hasErrorArg = rest.length >= 1;
    const errorArg = hasErrorArg ? rest[0] : undefined;

    if (!threw) {
      if (!hasErrorArg || !exceedsAssertDiffBudget(errorArg)) {
        return invokeNativeAssertCleanStack(originals.strict.throws, this, [() => {}, ...rest], safeThrows);
      }
      if (typeof errorArg === "string" && rest.length >= 2) {
        return invokeNativeAssertCleanStack(
          originals.strict.throws,
          this,
          [() => {}, truncateSafeString(errorArg), ...rest.slice(1)],
          safeThrows
        );
      }
      const userMsg = typeof errorArg === "string" ? truncateSafeString(errorArg) : rest[1];
      const missingMsg = userMsg !== undefined
        ? (userMsg instanceof Error ? userMsg : `Missing expected exception: ${String(userMsg)}`)
        : "Missing expected exception.";
      throwSafeAssertionError({
        AssertionError,
        actual: undefined,
        expected: typeof errorArg === "string" ? undefined : errorArg,
        message: missingMsg,
        operator: "throws",
        stackStartFn: safeThrows,
      });
    }

    if (!exceedsAssertDiffBudget(actual) && (!hasErrorArg || !exceedsAssertDiffBudget(errorArg))) {
      return invokeNativeAssertCleanStack(
        originals.strict.throws,
        this,
        [() => { throw actual; }, ...rest],
        safeThrows
      );
    }

    return validateSafeExpectedError({
      origFn: originals.strict.throws,
      ctx: this,
      actual,
      rest,
      operator: "throws",
      stackStartFn: safeThrows,
      AssertionError,
      isAsync: false,
    });
  }

  function safeDoesNotThrow(block, ...rest) {
    if (typeof block !== "function") {
      return invokeNativeAssertCleanStack(originals.strict.doesNotThrow, this, arguments, safeDoesNotThrow);
    }
    let threw = false;
    let actual;
    try {
      block();
    } catch (err) {
      threw = true;
      actual = err;
    }
    if (!threw) return;

    const hasErrorArg = rest.length >= 1;
    const errorArg = hasErrorArg ? rest[0] : undefined;
    if (!exceedsAssertDiffBudget(actual) && (!hasErrorArg || !exceedsAssertDiffBudget(errorArg))) {
      return invokeNativeAssertCleanStack(
        originals.strict.doesNotThrow,
        this,
        [() => { throw actual; }, ...rest],
        safeDoesNotThrow
      );
    }

    return validateSafeNoError({
      origFn: originals.strict.doesNotThrow,
      ctx: this,
      actual,
      rest,
      operator: "doesNotThrow",
      stackStartFn: safeDoesNotThrow,
      AssertionError,
      isAsync: false,
    });
  }

  async function safeRejects(block, ...rest) {
    if (typeof block !== "function" && !isThenableLike(block)) {
      return await originals.strict.rejects.apply(this, arguments);
    }

    let promise;
    if (typeof block === "function") {
      // 严格遵循 Node 22 契约：先同步调用 block()，同步抛错直接以 rejected Promise 透传，不得吞掉假通过
      const result = block();
      if (!isThenableLike(result)) {
        return await originals.strict.rejects.call(this, () => result, ...rest);
      }
      promise = result;
    } else {
      promise = block;
    }

    let rejected = false;
    let actual;
    try {
      await promise;
    } catch (err) {
      rejected = true;
      actual = err;
    }

    const hasErrorArg = rest.length >= 1;
    const errorArg = hasErrorArg ? rest[0] : undefined;

    if (!rejected) {
      if (!hasErrorArg || !exceedsAssertDiffBudget(errorArg)) {
        return await originals.strict.rejects.call(this, Promise.resolve(), ...rest);
      }
      if (typeof errorArg === "string" && rest.length >= 2) {
        return await originals.strict.rejects.call(this, Promise.resolve(), truncateSafeString(errorArg), ...rest.slice(1));
      }
      const userMsg = typeof errorArg === "string" ? truncateSafeString(errorArg) : rest[1];
      const missingMsg = userMsg !== undefined
        ? (userMsg instanceof Error ? userMsg : `Missing expected rejection: ${String(userMsg)}`)
        : "Missing expected rejection.";
      throwSafeAssertionError({
        AssertionError,
        actual: undefined,
        expected: typeof errorArg === "string" ? undefined : errorArg,
        message: missingMsg,
        operator: "rejects",
        stackStartFn: safeRejects,
      });
    }

    if (!exceedsAssertDiffBudget(actual) && (!hasErrorArg || !exceedsAssertDiffBudget(errorArg))) {
      return await originals.strict.rejects.call(this, Promise.reject(actual), ...rest);
    }

    return await validateSafeExpectedError({
      origFn: originals.strict.rejects,
      ctx: this,
      actual,
      rest,
      operator: "rejects",
      stackStartFn: safeRejects,
      AssertionError,
      isAsync: true,
    });
  }

  async function safeDoesNotReject(block, ...rest) {
    if (typeof block !== "function" && !isThenableLike(block)) {
      return await originals.strict.doesNotReject.apply(this, arguments);
    }

    let promise;
    if (typeof block === "function") {
      // 严格遵循 Node 22 契约：先同步调用 block()，同步抛错直接以 rejected Promise 透传原错而非转 AssertionError
      const result = block();
      if (!isThenableLike(result)) {
        return await originals.strict.doesNotReject.call(this, () => result, ...rest);
      }
      promise = result;
    } else {
      promise = block;
    }

    let rejected = false;
    let actual;
    try {
      await promise;
    } catch (err) {
      rejected = true;
      actual = err;
    }
    if (!rejected) return;

    const hasErrorArg = rest.length >= 1;
    const errorArg = hasErrorArg ? rest[0] : undefined;
    if (!exceedsAssertDiffBudget(actual) && (!hasErrorArg || !exceedsAssertDiffBudget(errorArg))) {
      return await originals.strict.doesNotReject.call(this, Promise.reject(actual), ...rest);
    }

    return await validateSafeNoError({
      origFn: originals.strict.doesNotReject,
      ctx: this,
      actual,
      rest,
      operator: "doesNotReject",
      stackStartFn: safeDoesNotReject,
      AssertionError,
      isAsync: true,
    });
  }

  return { safeThrows, safeDoesNotThrow, safeRejects, safeDoesNotReject };
}

function createSafeComparisonMethods(originals, AssertionError) {
  const safeStrictEqual = createGuardedComparator({
    origFn: originals.strict.strictEqual,
    AssertionError,
    operator: "strictEqual",
    passes: (a, b) => Object.is(a, b),
  });
  const safeNotStrictEqual = createGuardedComparator({
    origFn: originals.strict.notStrictEqual,
    AssertionError,
    operator: "notStrictEqual",
    passes: (a, b) => !Object.is(a, b),
  });
  const safeDeepStrictEqual = createGuardedComparator({
    origFn: originals.strict.deepStrictEqual,
    AssertionError,
    operator: "deepStrictEqual",
    passes: (a, b) => isDeepStrictEqual(a, b),
  });
  const safeNotDeepStrictEqual = createGuardedComparator({
    origFn: originals.strict.notDeepStrictEqual,
    AssertionError,
    operator: "notDeepStrictEqual",
    passes: (a, b) => !isDeepStrictEqual(a, b),
  });
  const safeLooseEqual = createGuardedComparator({
    origFn: originals.loose.equal,
    AssertionError,
    operator: "==",
    // eslint-disable-next-line eqeqeq
    passes: (a, b) => a == b || (Number.isNaN(a) && Number.isNaN(b)),
  });
  const safeLooseNotEqual = createGuardedComparator({
    origFn: originals.loose.notEqual,
    AssertionError,
    operator: "!=",
    // eslint-disable-next-line eqeqeq
    passes: (a, b) => a != b && (!Number.isNaN(a) || !Number.isNaN(b)),
  });

  function safePartialDeepStrictEqual(actual, expected, message) {
    if (arguments.length < 2) {
      return invokeNativeAssertCleanStack(originals.strict.partialDeepStrictEqual, this, arguments, safePartialDeepStrictEqual);
    }
    if (!exceedsAssertDiffBudget(actual) && !exceedsAssertDiffBudget(expected)) {
      return invokeNativeAssertCleanStack(originals.strict.partialDeepStrictEqual, this, arguments, safePartialDeepStrictEqual);
    }
    if (isPartialDeepStrictMatch(actual, expected)) return;
    throwSafeAssertionError({
      AssertionError,
      actual,
      expected,
      message,
      operator: "partialDeepStrictEqual",
      stackStartFn: safePartialDeepStrictEqual,
    });
  }

  function safeLooseDeepEqual(actual, expected, message) {
    if (arguments.length < 2) {
      return invokeNativeAssertCleanStack(originals.loose.deepEqual, this, arguments, safeLooseDeepEqual);
    }
    if (!exceedsAssertDiffBudget(actual) && !exceedsAssertDiffBudget(expected)) {
      return invokeNativeAssertCleanStack(originals.loose.deepEqual, this, arguments, safeLooseDeepEqual);
    }
    if (isDeepLooseEqual(actual, expected)) return;
    throwSafeAssertionError({
      AssertionError,
      actual,
      expected,
      message,
      operator: "deepEqual",
      stackStartFn: safeLooseDeepEqual,
    });
  }

  function safeLooseNotDeepEqual(actual, expected, message) {
    if (arguments.length < 2) {
      return invokeNativeAssertCleanStack(originals.loose.notDeepEqual, this, arguments, safeLooseNotDeepEqual);
    }
    if (!exceedsAssertDiffBudget(actual) && !exceedsAssertDiffBudget(expected)) {
      return invokeNativeAssertCleanStack(originals.loose.notDeepEqual, this, arguments, safeLooseNotDeepEqual);
    }
    if (!isDeepLooseEqual(actual, expected)) return;
    throwSafeAssertionError({
      AssertionError,
      actual,
      expected,
      message,
      operator: "notDeepEqual",
      stackStartFn: safeLooseNotDeepEqual,
    });
  }

  function safeMatch(string, regexp, message) {
    if (arguments.length < 2 || typeof string !== "string" || !(regexp instanceof RegExp)) {
      return invokeNativeAssertCleanStack(originals.strict.match, this, arguments, safeMatch);
    }
    if (regexp.test(string)) return;
    if (!exceedsAssertDiffBudget(string)) {
      return invokeNativeAssertCleanStack(originals.strict.match, this, arguments, safeMatch);
    }
    throwSafeAssertionError({
      AssertionError,
      actual: string,
      expected: regexp,
      message,
      operator: "match",
      stackStartFn: safeMatch,
    });
  }

  function safeDoesNotMatch(string, regexp, message) {
    if (arguments.length < 2 || typeof string !== "string" || !(regexp instanceof RegExp)) {
      return invokeNativeAssertCleanStack(originals.strict.doesNotMatch, this, arguments, safeDoesNotMatch);
    }
    if (!regexp.test(string)) return;
    if (!exceedsAssertDiffBudget(string)) {
      return invokeNativeAssertCleanStack(originals.strict.doesNotMatch, this, arguments, safeDoesNotMatch);
    }
    throwSafeAssertionError({
      AssertionError,
      actual: string,
      expected: regexp,
      message,
      operator: "doesNotMatch",
      stackStartFn: safeDoesNotMatch,
    });
  }

  function safeIfError(value) {
    if (value === null || value === undefined) return;
    if (!exceedsAssertDiffBudget(value)) {
      return invokeNativeAssertCleanStack(originals.strict.ifError, this, [value], safeIfError);
    }
    const summary = summarizeSafeAssertValue(value);
    const formatted = formatSafeSummaryText(summary);
    throwSafeAssertionError({
      AssertionError,
      actual: value instanceof Error ? buildSafeErrorMirror(value) : value,
      expected: null,
      message: `ifError got unwanted exception: ${formatted}`,
      operator: "ifError",
      stackStartFn: safeIfError,
    });
  }

  function safeFail(actual, expected, message, operator, stackStartFn) {
    if (arguments.length <= 1) {
      if (actual instanceof Error) {
        const safeErr = exceedsAssertDiffBudget(actual) ? buildSafeErrorMirror(actual) : actual;
        return invokeNativeAssertCleanStack(originals.strict.fail, this, [safeErr], safeFail);
      }
      if (exceedsAssertDiffBudget(actual)) {
        const formatted = formatSafeSummaryText(summarizeSafeAssertValue(actual));
        return invokeNativeAssertCleanStack(originals.strict.fail, this, [formatted], safeFail);
      }
      return invokeNativeAssertCleanStack(originals.strict.fail, this, arguments, safeFail);
    }
    if (!exceedsAssertDiffBudget(actual) && !exceedsAssertDiffBudget(expected)) {
      return invokeNativeAssertCleanStack(originals.strict.fail, this, arguments, safeFail);
    }
    const resolvedOp = operator !== undefined ? operator : (arguments.length === 2 ? "!=" : "fail");
    throwSafeAssertionError({
      AssertionError,
      actual,
      expected,
      message,
      operator: resolvedOp,
      stackStartFn: stackStartFn || safeFail,
    });
  }

  return {
    safeStrictEqual,
    safeNotStrictEqual,
    safeDeepStrictEqual,
    safeNotDeepStrictEqual,
    safeLooseEqual,
    safeLooseNotEqual,
    safePartialDeepStrictEqual,
    safeLooseDeepEqual,
    safeLooseNotDeepEqual,
    safeMatch,
    safeDoesNotMatch,
    safeIfError,
    safeFail,
  };
}

/**
 * 幂等安装全进程 `node:assert` / `node:assert/strict` / `assert.Assert` 防 `myersDiff` OOM 安全包装器。
 */
export function installSafeAssertGuard() {
  if (globalThis[GUARD_INSTALLED_SYMBOL]) {
    return { installed: true, alreadyInstalled: true };
  }

  const OrigAssertionError = assertStrict.AssertionError;
  const SafeAssertionError = new Proxy(OrigAssertionError, {
    construct(target, args, newTarget) {
      if (args.length > 0 && args[0] && typeof args[0] === "object") {
        const opts = args[0];
        const actualHigh = "actual" in opts && exceedsAssertDiffBudget(opts.actual);
        const expectedHigh = "expected" in opts && exceedsAssertDiffBudget(opts.expected);
        if (actualHigh || expectedHigh) {
          const safeOpts = { ...opts };
          if (actualHigh) safeOpts.actual = summarizeSafeAssertValue(opts.actual);
          if (expectedHigh) safeOpts.expected = summarizeSafeAssertValue(opts.expected);
          return Reflect.construct(target, [safeOpts], newTarget);
        }
      }
      return Reflect.construct(target, args, newTarget);
    },
  });

  const originals = {
    strict: {
      AssertionError: OrigAssertionError,
      Assert: assertStrict.Assert,
      equal: assertStrict.equal,
      strictEqual: assertStrict.strictEqual,
      notEqual: assertStrict.notEqual,
      notStrictEqual: assertStrict.notStrictEqual,
      deepEqual: assertStrict.deepEqual,
      deepStrictEqual: assertStrict.deepStrictEqual,
      notDeepEqual: assertStrict.notDeepEqual,
      notDeepStrictEqual: assertStrict.notDeepStrictEqual,
      partialDeepStrictEqual: assertStrict.partialDeepStrictEqual,
      match: assertStrict.match,
      doesNotMatch: assertStrict.doesNotMatch,
      ifError: assertStrict.ifError,
      throws: assertStrict.throws,
      doesNotThrow: assertStrict.doesNotThrow,
      rejects: assertStrict.rejects,
      doesNotReject: assertStrict.doesNotReject,
      fail: assertStrict.fail,
    },
    loose: {
      AssertionError: assertLoose.AssertionError,
      Assert: assertLoose.Assert,
      equal: assertLoose.equal,
      strictEqual: assertLoose.strictEqual,
      notEqual: assertLoose.notEqual,
      notStrictEqual: assertLoose.notStrictEqual,
      deepEqual: assertLoose.deepEqual,
      deepStrictEqual: assertLoose.deepStrictEqual,
      notDeepEqual: assertLoose.notDeepEqual,
      notDeepStrictEqual: assertLoose.notDeepStrictEqual,
      partialDeepStrictEqual: assertLoose.partialDeepStrictEqual,
      match: assertLoose.match,
      doesNotMatch: assertLoose.doesNotMatch,
      ifError: assertLoose.ifError,
      throws: assertLoose.throws,
      doesNotThrow: assertLoose.doesNotThrow,
      rejects: assertLoose.rejects,
      doesNotReject: assertLoose.doesNotReject,
      fail: assertLoose.fail,
    },
  };
  globalThis[ORIGINALS_SYMBOL] = originals;

  const cmp = createSafeComparisonMethods(originals, SafeAssertionError);
  const exc = createSafeExceptionMethods(originals, SafeAssertionError);

  // 同步替换 node:assert/strict
  assertStrict.AssertionError = SafeAssertionError;
  assertStrict.equal = cmp.safeStrictEqual;
  assertStrict.strictEqual = cmp.safeStrictEqual;
  assertStrict.notEqual = cmp.safeNotStrictEqual;
  assertStrict.notStrictEqual = cmp.safeNotStrictEqual;
  assertStrict.deepEqual = cmp.safeDeepStrictEqual;
  assertStrict.deepStrictEqual = cmp.safeDeepStrictEqual;
  assertStrict.notDeepEqual = cmp.safeNotDeepStrictEqual;
  assertStrict.notDeepStrictEqual = cmp.safeNotDeepStrictEqual;
  if (typeof originals.strict.partialDeepStrictEqual === "function") {
    assertStrict.partialDeepStrictEqual = cmp.safePartialDeepStrictEqual;
  }
  assertStrict.match = cmp.safeMatch;
  assertStrict.doesNotMatch = cmp.safeDoesNotMatch;
  assertStrict.ifError = cmp.safeIfError;
  assertStrict.throws = exc.safeThrows;
  assertStrict.doesNotThrow = exc.safeDoesNotThrow;
  assertStrict.rejects = exc.safeRejects;
  assertStrict.doesNotReject = exc.safeDoesNotReject;
  assertStrict.fail = cmp.safeFail;

  // 同步替换 node:assert
  assertLoose.AssertionError = SafeAssertionError;
  assertLoose.equal = cmp.safeLooseEqual;
  assertLoose.strictEqual = cmp.safeStrictEqual;
  assertLoose.notEqual = cmp.safeLooseNotEqual;
  assertLoose.notStrictEqual = cmp.safeNotStrictEqual;
  assertLoose.deepEqual = cmp.safeLooseDeepEqual;
  assertLoose.deepStrictEqual = cmp.safeDeepStrictEqual;
  assertLoose.notDeepEqual = cmp.safeLooseNotDeepEqual;
  assertLoose.notDeepStrictEqual = cmp.safeNotDeepStrictEqual;
  if (typeof originals.loose.partialDeepStrictEqual === "function") {
    assertLoose.partialDeepStrictEqual = cmp.safePartialDeepStrictEqual;
  }
  assertLoose.match = cmp.safeMatch;
  assertLoose.doesNotMatch = cmp.safeDoesNotMatch;
  assertLoose.ifError = cmp.safeIfError;
  assertLoose.throws = exc.safeThrows;
  assertLoose.doesNotThrow = exc.safeDoesNotThrow;
  assertLoose.rejects = exc.safeRejects;
  assertLoose.doesNotReject = exc.safeDoesNotReject;
  assertLoose.fail = cmp.safeFail;

  // 封口 assert.Assert 类：包装 Assert.prototype 全部断言方法，并通过 Proxy 同步实例 AssertionError，
  // 保留 strict: true/false 模式、diff 选项、普通小对象原生 diff 以及 instanceof 语义。
  const assertClassMap = new Map();
  for (const OrigAssertClass of new Set([originals.strict.Assert, originals.loose.Assert])) {
    if (typeof OrigAssertClass !== "function" || !OrigAssertClass.prototype) continue;
    const proto = OrigAssertClass.prototype;
    proto.equal = cmp.safeLooseEqual;
    proto.strictEqual = cmp.safeStrictEqual;
    proto.notEqual = cmp.safeLooseNotEqual;
    proto.notStrictEqual = cmp.safeNotStrictEqual;
    proto.deepEqual = cmp.safeLooseDeepEqual;
    proto.deepStrictEqual = cmp.safeDeepStrictEqual;
    proto.notDeepEqual = cmp.safeLooseNotDeepEqual;
    proto.notDeepStrictEqual = cmp.safeNotDeepStrictEqual;
    if (typeof proto.partialDeepStrictEqual === "function") {
      proto.partialDeepStrictEqual = cmp.safePartialDeepStrictEqual;
    }
    proto.match = cmp.safeMatch;
    proto.doesNotMatch = cmp.safeDoesNotMatch;
    proto.ifError = cmp.safeIfError;
    proto.throws = exc.safeThrows;
    proto.doesNotThrow = exc.safeDoesNotThrow;
    proto.rejects = exc.safeRejects;
    proto.doesNotReject = exc.safeDoesNotReject;
    proto.fail = cmp.safeFail;

    const SafeAssertClass = new Proxy(OrigAssertClass, {
      construct(target, args, newTarget) {
        const inst = Reflect.construct(target, args, newTarget);
        inst.AssertionError = SafeAssertionError;
        return inst;
      },
    });
    assertClassMap.set(OrigAssertClass, SafeAssertClass);
  }
  if (assertClassMap.has(originals.strict.Assert)) {
    assertStrict.Assert = assertClassMap.get(originals.strict.Assert);
  }
  if (assertClassMap.has(originals.loose.Assert)) {
    assertLoose.Assert = assertClassMap.get(originals.loose.Assert);
  }

  syncBuiltinESMExports();
  globalThis[GUARD_INSTALLED_SYMBOL] = true;
  return { installed: true, alreadyInstalled: false };
}

installSafeAssertGuard();
