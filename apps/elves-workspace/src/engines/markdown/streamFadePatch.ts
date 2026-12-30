// 流式正文增量 DOM 补丁与词元渐显（阶段 1-9 & 阶段 1 返工 F1 / F2）：
// 1. 尾部只追加新增的字：已上屏节点原样保留、外层属性就地同步（如 mb-0 -> my-0），正在播的渐显不被打断；
// 2. 一批新字只包一层 .stream-token-fade，监听 animationend / animationcancel 播完即拆回裸文本，
//    避免残留已结束动画拖慢长列表/手机帧率，以及切走再切回（display: none -> 显示）时整段重播渐显；
// 3. 跳过代码块与按钮，在 prefers-reduced-motion、页面切后台或保活槽隐藏时立即拆包直出。

import { nowMs, prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";

export const STREAM_FADE_DURATION_MS = 350;
const STREAM_FADE_ANIMATION_NAME = "stream-token-fade-in";
const STREAM_FADE_CLASS = "stream-token-fade";
const STREAM_FADE_SKIP_SELECTOR = "pre, button, .copy-code, .code-wrap-toggle, .code-header-actions, .code-block, .code-header";
const STREAM_ATOMIC_CLASS_RE = /(?:^|\s)(?:message-|local-file)/u;
const WHITESPACE_CHAR_RE = /\s/u;

/** 会被后续增强改写的节点（链接、文件提及、技能标签）按渲染器给的原始 HTML 比较，没变就原样留着，变了就整个换掉 */
const streamRawHtml = new WeakMap<Element, string>();
/** 每个在播渐显包裹层的有效出生时刻（ms），用于在 DOM 卸载断开或首帧 pending 时精准还原已播进度、防不透明度回退 */
const streamFadeBornAt = new WeakMap<HTMLElement, number>();

interface ActiveFadeRange {
  readonly start: number;
  readonly end: number;
  readonly elapsedMs: number;
}

export interface RetiredStreamFade {
  readonly text: string;
  readonly fadingRanges: readonly ActiveFadeRange[];
}

export interface StreamFadeLedger {
  /** 最近卸载的流式块或表格整块快照，供同帧换组件/换 id 重挂（如 TableBlockView -> HtmlBlockView）继承已出现字与在播渐显，防止已全显文字再变淡 */
  readonly retired: RetiredStreamFade[];
  /** 当前 React 提交是否因从后台保活槽或隐藏标签页切回而抑制渐显（切回第一帧已有积压文字直接全显，下一帧新字恢复渐显） */
  suppressFadeThisCommit: boolean;
  /** 所属会话槽或页面当前是否处于隐藏态 */
  hostHidden: boolean;
  /** 已通过 bindStreamFadeHostVisibility 绑定的保活槽引用缓存，避免每次流式吐字重复沿 DOM 树调用 closest() */
  slotEl: Element | null;
  hostBound: boolean;
}

export function createStreamFadeLedger(): StreamFadeLedger {
  return { retired: [], suppressFadeThisCommit: false, hostHidden: false, slotEl: null, hostBound: false };
}

/** 绑定保活槽与页面可见性监听：隐藏时立即拆掉残留渐显包裹层并抑制切回首帧重淡，恢复可见时放开渐显。 */
export function bindStreamFadeHostVisibility(root: HTMLElement | null, ledger: StreamFadeLedger): (() => void) | undefined {
  if (!root) return undefined;
  const slotEl = root.closest?.("[data-keepalive-active]") ?? null;
  ledger.slotEl = slotEl;
  ledger.hostBound = true;
  const syncHidden = (hidden: boolean) => {
    if (hidden) {
      ledger.hostHidden = true;
      ledger.suppressFadeThisCommit = true;
      unwrapStreamFadeSpans(root);
    } else {
      ledger.hostHidden = false;
      ledger.suppressFadeThisCommit = false;
    }
  };
  if (slotEl?.getAttribute("data-keepalive-active") === "false" || (typeof document !== "undefined" && document.hidden === true)) {
    syncHidden(true);
  }
  let observer: MutationObserver | null = null;
  if (slotEl && typeof MutationObserver === "function") {
    observer = new MutationObserver(() => {
      syncHidden(slotEl.getAttribute("data-keepalive-active") === "false" || (typeof document !== "undefined" && document.hidden === true));
    });
    observer.observe(slotEl, { attributes: true, attributeFilter: ["data-keepalive-active"] });
  }
  const onVisibilityChange = () => {
    syncHidden((typeof document !== "undefined" && document.hidden === true) || slotEl?.getAttribute("data-keepalive-active") === "false");
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  return () => {
    observer?.disconnect();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    ledger.hostBound = false;
    ledger.slotEl = null;
  };
}

/** 每次流式提交同步恢复可见态标记并在清空文本时重置接力记录。 */
export function syncStreamFadeCommitState(root: HTMLElement | null, ledger: StreamFadeLedger, textLength: number): void {
  if (textLength === 0) {
    ledger.retired.length = 0;
  }
  const slotHidden = ledger.hostBound ? ledger.slotEl?.getAttribute("data-keepalive-active") === "false" : isKeepAliveSlotHidden(root);
  if (root && !slotHidden && (typeof document === "undefined" || document.hidden !== true)) {
    ledger.hostHidden = false;
    ledger.suppressFadeThisCommit = false;
  }
}

let cachedReducedMotionMatcher: typeof globalThis.matchMedia | null = null;
let cachedReducedMotionMql: MediaQueryList | null = null;

function isReducedMotionCached(): boolean {
  const matcher = typeof matchMedia === "function" ? matchMedia : globalThis.matchMedia;
  if (typeof matcher !== "function") return prefersReducedMotion();
  if (cachedReducedMotionMatcher !== matcher) {
    cachedReducedMotionMatcher = matcher;
    cachedReducedMotionMql = matcher("(prefers-reduced-motion: reduce)") ?? null;
  }
  return cachedReducedMotionMql?.matches === true;
}

export function canAnimateStreamFade(): boolean {
  if (typeof document === "undefined") return false;
  return !isReducedMotionCached() && document.hidden !== true;
}

export function isKeepAliveSlotHidden(el: Element | null): boolean {
  return Boolean(el?.closest?.('[data-keepalive-active="false"]'));
}

export function isStreamFadeSuppressed(el: Element | null, ledger?: StreamFadeLedger): boolean {
  if (ledger?.suppressFadeThisCommit || ledger?.hostHidden) return true;
  if (ledger?.hostBound) return ledger.slotEl?.getAttribute("data-keepalive-active") === "false";
  return isKeepAliveSlotHidden(el);
}

function isFadeSpan(node: Node | null): node is HTMLElement {
  return Boolean(node && node.nodeType === 1 && (node as Element).classList?.contains(STREAM_FADE_CLASS));
}

function isStreamAtomic(el: Element): boolean {
  return el.nodeName === "A" || el.nodeName === "BUTTON" || STREAM_ATOMIC_CLASS_RE.test(el.getAttribute("class") ?? "");
}

function isFadeSkippedElement(el: Element): boolean {
  return (
    el.nodeName === "PRE" ||
    el.nodeName === "BUTTON" ||
    el.classList.contains("copy-code") ||
    el.classList.contains("code-wrap-toggle") ||
    el.classList.contains("code-header-actions") ||
    el.classList.contains("code-block") ||
    el.classList.contains("code-header")
  );
}

function isInsideFadeSkippedElement(node: Node): boolean {
  return Boolean(node.parentElement?.closest?.(STREAM_FADE_SKIP_SELECTOR));
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i > 0 && i < b.length && a.charCodeAt(i - 1) >= 0xd800 && a.charCodeAt(i - 1) <= 0xdbff ? i - 1 : i;
}

function safeSurrogateCut(text: string, cut: number): number {
  if (cut > 0 && cut < text.length && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) {
    return cut - 1;
  }
  return cut;
}

function matchedPrefixLength(oldText: string, nextText: string): number {
  const direct = commonPrefixLength(oldText, nextText);
  if (direct > 0 || !oldText || !nextText) return direct;
  const stripped = oldText.replace(/^[\s*_~`[!]+/u, "");
  return stripped.length < oldText.length ? commonPrefixLength(stripped, nextText) : 0;
}

function createFadeSpan(text: string, elapsedMs = 0): HTMLSpanElement {
  const span = document.createElement("span");
  span.className = STREAM_FADE_CLASS;
  const clamped = elapsedMs > 0 ? Math.min(STREAM_FADE_DURATION_MS - 1, Math.round(elapsedMs)) : 0;
  if (clamped > 0) {
    span.style.setProperty("--stream-fade-delay", `-${clamped}ms`);
  }
  streamFadeBornAt.set(span, nowMs() - clamped);
  span.textContent = text;
  return span;
}

function readFadeSpanElapsedMs(span: HTMLElement): number {
  const born = streamFadeBornAt.get(span);
  const clockElapsed = born !== undefined ? Math.max(0, nowMs() - born) : null;
  const animations = typeof span.getAnimations === "function" ? span.getAnimations() : [];
  const anim = animations.find(item => (item as CSSAnimation).animationName === STREAM_FADE_ANIMATION_NAME) ?? animations[0] ?? null;
  if (anim) {
    if (anim.playState === "finished") return STREAM_FADE_DURATION_MS;
    const progress = anim.effect?.getComputedTiming?.().progress;
    if (typeof progress === "number" && Number.isFinite(progress)) {
      const animElapsed = Math.max(0, progress * STREAM_FADE_DURATION_MS);
      return clockElapsed !== null ? Math.max(animElapsed, clockElapsed) : animElapsed;
    }
    const currentTime = anim.currentTime;
    if (typeof currentTime === "number" && Number.isFinite(currentTime)) {
      const animElapsed = Math.max(0, currentTime);
      return clockElapsed !== null ? Math.max(animElapsed, clockElapsed) : animElapsed;
    }
  }
  return clockElapsed !== null ? clockElapsed : STREAM_FADE_DURATION_MS;
}

function fadeTextNode(text: string, fade: boolean): Node {
  if (!fade || !text.trim()) return document.createTextNode(text);
  return createFadeSpan(text);
}

let isPrimaryPointerDown = false;
let hasActiveRangeSelection = false;
const deferredFinishedFadeSpans = new Set<HTMLElement>();

function syncActiveRangeSelection(): void {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    hasActiveRangeSelection = false;
    return;
  }
  const sel = window.getSelection();
  hasActiveRangeSelection = Boolean(sel && sel.rangeCount > 0 && !sel.isCollapsed);
}

function selectionTouchesNode(node: Node): boolean {
  // 阶段 1 返工 W7 手机级帧率保护：
  // 绝不能在每次 animationend 刚改完 DOM 后无条件读 window.getSelection().isCollapsed，
  // 否则 Chromium/Blink 每次拆包都会触发全页同步 UpdateLayoutTree + Layout（275 次强制重排累计 ~1.15s）。
  // 仅当 selectionchange（或主按键松手前同步）观测到页面确实存在非折叠选区时才核对 containsNode。
  if (!hasActiveRangeSelection) return false;
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    hasActiveRangeSelection = false;
    return false;
  }
  if (typeof sel.containsNode === "function") {
    try {
      return sel.containsNode(node, true);
    } catch {
      return false;
    }
  }
  return false;
}

function safeNormalizeParent(parent: Node | null): void {
  if (!parent || !("normalize" in parent) || typeof parent.normalize !== "function") return;
  if (selectionTouchesNode(parent)) return;
  parent.normalize();
}

function unwrapSingleFadeSpan(span: HTMLElement): Node | null {
  deferredFinishedFadeSpans.delete(span);
  if (!span.isConnected || !span.classList.contains(STREAM_FADE_CLASS)) return null;
  const parent = span.parentNode;
  span.replaceWith(...span.childNodes);
  return parent;
}

export function flushDeferredFadeSpans(): void {
  if (deferredFinishedFadeSpans.size === 0) return;
  const spans = [...deferredFinishedFadeSpans];
  deferredFinishedFadeSpans.clear();
  const parents = new Set<Node>();
  for (const span of spans) {
    const parent = unwrapSingleFadeSpan(span);
    if (parent) parents.add(parent);
  }
  for (const parent of parents) {
    safeNormalizeParent(parent);
  }
}

/**
 * 渐显播完就把包裹层拆掉。留着的话，每一层都挂着一段已结束的动画：越写越慢，切走再切回时整段还会重新淡一次。
 * animationcancel 发生在会话被隐藏（display: none）时，同样要拆。
 * 跨组联调保护：用户按住鼠标左键在流式正文里划词拖动时，若 animationend 立刻 replaceWith + normalize()，
 * 会销毁刚落下的拖拽起点文本节点、打断浏览器划词和上边缘自动滚屏；因此在主按键按住期间把已播完包裹层暂存，
 * 松手（pointerup / pointercancel / window blur）那一刻立即拆净，零时间窗口且零残留包裹层。
 */
export function releaseFinishedFadeSpan(event: AnimationEvent): void {
  const span = event.target;
  if (event.animationName !== STREAM_FADE_ANIMATION_NAME || !(span instanceof HTMLElement) || !span.classList.contains(STREAM_FADE_CLASS)) {
    return;
  }
  if (event.type === "animationend" && isPrimaryPointerDown) {
    deferredFinishedFadeSpans.add(span);
    return;
  }
  const parent = unwrapSingleFadeSpan(span);
  safeNormalizeParent(parent);
}

export function unwrapStreamFadeSpans(root: ParentNode | null | undefined): void {
  if (!root?.querySelectorAll) return;
  const spans = [...root.querySelectorAll<HTMLElement>(`.${STREAM_FADE_CLASS}`)];
  if (spans.length === 0) return;
  const parents = new Set<Node>();
  for (const span of spans) {
    deferredFinishedFadeSpans.delete(span);
    if (span.parentNode) parents.add(span.parentNode);
    span.replaceWith(...span.childNodes);
  }
  for (const parent of parents) {
    safeNormalizeParent(parent);
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("animationend", releaseFinishedFadeSpan, true);
  document.addEventListener("animationcancel", releaseFinishedFadeSpan, true);
  document.addEventListener("selectionchange", syncActiveRangeSelection, { passive: true });
  document.addEventListener(
    "pointerdown",
    event => {
      if (event.button === 0 && event.pointerType !== "touch") {
        isPrimaryPointerDown = true;
      }
    },
    { capture: true, passive: true },
  );
  const endPrimaryPointer = () => {
    if (!isPrimaryPointerDown && deferredFinishedFadeSpans.size === 0) return;
    isPrimaryPointerDown = false;
    // 在拆包改脏 DOM 之前先同步当前选区状态，既避免松手时 selectionchange 尚未派发而漏护选区，又避免脏 DOM 强制重排。
    syncActiveRangeSelection();
    flushDeferredFadeSpans();
  };
  document.addEventListener("pointerup", endPrimaryPointer, { capture: true, passive: true });
  document.addEventListener("pointercancel", endPrimaryPointer, { capture: true, passive: true });
  if (typeof window !== "undefined") {
    window.addEventListener("blur", endPrimaryPointer, { passive: true });
  }
  // 页面切到后台时 Chromium 可能暂停而非立即 cancel CSS 动画，同步拆掉在播包裹层避免切回前台时重淡或残留。
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      isPrimaryPointerDown = false;
      deferredFinishedFadeSpans.clear();
      unwrapStreamFadeSpans(document);
    }
  });
}

/**
 * 在首次 DOM 增强（文件图标注入、事件绑定）执行前登记原子节点的原始 outerHTML，
 * 避免下一次 patchStreamingHtml 因 WeakMap 缺失而误拆首帧已增强的链接或按钮。
 */
export function seedStreamAtomicRawHtml(root: Element | null): void {
  if (!root?.querySelectorAll) return;
  for (const el of root.querySelectorAll("*")) {
    if (isStreamAtomic(el) && !streamRawHtml.has(el)) {
      streamRawHtml.set(el, el.outerHTML);
    }
  }
}

/** 新插入的元素：前 skip 个字是原来就有的，直接显示；其余的按文本节点整批包一层渐显，跳过代码块与按钮 */
export function fadeNewElementText(el: Element, skip: number, fade: boolean): void {
  if (!fade || typeof document === "undefined" || typeof document.createTreeWalker !== "function") return;
  if (isFadeSkippedElement(el)) return;
  const walker = document.createTreeWalker(el, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const textNode = walker.currentNode as Text;
    if (!textNode.data || isInsideFadeSkippedElement(textNode)) continue;
    texts.push(textNode);
  }
  let left = Math.max(0, skip);
  for (const node of texts) {
    const keep = safeSurrogateCut(node.data, Math.min(left, node.data.length));
    left -= keep;
    if (keep === node.data.length) continue;
    const added = keep > 0 ? node.splitText(keep) : node;
    if (added.data.trim()) {
      added.replaceWith(createFadeSpan(added.data));
    }
  }
}

/** 写完一段或列表项位置变化时外层标签的 class 会变（mb-0 → my-0），就地改属性、不换元素，里面正在播的渐显才不会断 */
function syncAttributes(a: Element, b: Element): void {
  for (const { name } of [...a.attributes]) {
    if (!b.hasAttribute(name)) a.removeAttribute(name);
  }
  for (const { name, value } of b.attributes) {
    if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  }
}

function patchStreamChildren(cur: Node, next: Node, fade: boolean): void {
  let a: ChildNode | null = cur.firstChild;
  let b: ChildNode | null = next.firstChild;
  while (b) {
    const after: ChildNode | null = b.nextSibling;
    if (b.nodeType === 8) {
      // 验收修复（Carbon #2）：对齐并保留普通 HTML 注释节点，避免跳过 b 不推进 a 导致注释后的已显示正文每帧失配重淡
      const wantData = (b as Comment).data;
      if (a && a.nodeType === 8) {
        if ((a as Comment).data !== wantData) (a as Comment).data = wantData;
        a = a.nextSibling;
      } else {
        cur.insertBefore(b, a);
      }
      b = after;
      continue;
    }
    if (b.nodeType === 3) {
      const run: ChildNode[] = [];
      let have = "";
      while (a && (a.nodeType === 3 || isFadeSpan(a))) {
        run.push(a);
        have += a.textContent ?? "";
        a = a.nextSibling;
      }
      const want = (b as Text).data;
      if (have !== want) {
        const keep = commonPrefixLength(have, want);
        // 句尾先露出一个 `*`，下一批才知道是加粗标记：只从末尾裁掉多余的字，前面正在播的渐显不能断
        for (let i = run.length - 1, end = have.length; i >= 0 && end > keep; i -= 1) {
          const node = run[i]!;
          const old = node.textContent ?? "";
          const start = end - old.length;
          if (start >= keep) node.remove();
          else node.textContent = old.slice(0, keep - start);
          end = start;
        }
        if (keep < want.length) cur.insertBefore(fadeTextNode(want.slice(keep), fade), a);
      }
    } else if (b.nodeType === 1) {
      const bEl = b as Element;
      let oldText = "";
      while (a && (a.nodeType === 3 || isFadeSpan(a))) {
        const drop: ChildNode = a;
        oldText += a.textContent ?? "";
        a = a.nextSibling;
        drop.remove();
      }
      const atomic = isStreamAtomic(bEl);
      const raw = atomic ? bEl.outerHTML : "";
      const aEl = a && a.nodeType === 1 ? (a as Element) : null;
      if (aEl && (atomic ? streamRawHtml.get(aEl) === raw : aEl.nodeName === bEl.nodeName && !isStreamAtomic(aEl))) {
        if (!atomic) {
          syncAttributes(aEl, bEl);
          patchStreamChildren(aEl, bEl, fade && !isFadeSkippedElement(bEl));
        }
        a = aEl.nextSibling;
      } else {
        const bText = bEl.textContent ?? "";
        const upgradedFromPrecedingText = oldText.length > 0 && matchedPrefixLength(oldText, bText) > 0;
        const removedOldNodes: ChildNode[] = [];
        if (!upgradedFromPrecedingText && a) {
          removedOldNodes.push(a);
          oldText += a.textContent ?? "";
          a = a.nextSibling;
          // 验收修复（Carbon #7）：紧列表项含行内元素转松散列表包 <p> 时（如 <li><code>a</code> tail</li> -> <li><p><code>a</code> tail</p></li>），
          // 合并收集同样归入新容器的后续旧节点文本，防止已全显后半截文字被 fadeNewElementText 重新包裹淡入。
          if (!after && oldText.length < bText.length) {
            while (a && bText.startsWith(oldText + (a.textContent ?? ""))) {
              removedOldNodes.push(a);
              oldText += a.textContent ?? "";
              a = a.nextSibling;
            }
          }
        }
        if (atomic) streamRawHtml.set(bEl, raw);
        else seedStreamAtomicRawHtml(bEl);
        const skip = matchedPrefixLength(oldText, bText);
        cur.insertBefore(bEl, removedOldNodes[0] ?? a);
        for (const node of removedOldNodes) node.remove();
        fadeNewElementText(bEl, skip, fade);
      }
    }
    b = after;
  }
  while (a) {
    const drop: ChildNode = a;
    a = a.nextSibling;
    drop.remove();
  }
}

/**
 * 流式块只追加新增的字：已经在页面上的节点原样留着，正在播的渐显不打断，也不用整块重写。
 * 整块重写时，尾部有多少节点，每次出字就要重建多少，长列表和手机端撑不住。
 */
export function patchStreamingHtml(root: HTMLElement, html: string, fade: boolean): void {
  const bypass = !canAnimateStreamFade();
  if (bypass) unwrapStreamFadeSpans(root);
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  patchStreamChildren(root, tpl.content, fade && !bypass);
}

/**
 * 组件卸载换接（如 HtmlBlockView <-> TableBlockView）时，按非空白字符坐标记录当前文本与仍在播放中的极少数渐显区间，
 * 屏蔽不同容器标签间的换行/缩进空白差异，确保已全显文字不再变淡、在播字按已播进度单调续播。
 */
export function captureRetiredStreamFade(root: HTMLElement | null): RetiredStreamFade | null {
  if (!root || typeof document === "undefined" || typeof document.createTreeWalker !== "function") return null;
  const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const compactParts: string[] = [];
  const fadingRanges: ActiveFadeRange[] = [];
  let compactOffset = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const data = node.data;
    if (!data || isInsideFadeSkippedElement(node)) continue;
    const compact = data.replace(/\s+/gu, "");
    if (!compact) continue;
    const start = compactOffset;
    const end = start + compact.length;
    compactParts.push(compact);
    compactOffset = end;
    const span = node.parentElement?.closest?.(`.${STREAM_FADE_CLASS}`) as HTMLElement | null;
    if (span) {
      const elapsedMs = readFadeSpanElapsedMs(span);
      if (elapsedMs >= 0 && elapsedMs < STREAM_FADE_DURATION_MS) {
        const prev = fadingRanges.at(-1);
        if (prev && prev.end === start && Math.abs(prev.elapsedMs - elapsedMs) < 16) {
          fadingRanges[fadingRanges.length - 1] = { start: prev.start, end, elapsedMs: prev.elapsedMs };
        } else {
          fadingRanges.push({ start, end, elapsedMs });
        }
      }
    }
  }
  const text = compactParts.join("");
  return text ? { text, fadingRanges } : null;
}

export function recordRetiredStreamFade(ledger: StreamFadeLedger | undefined, snapshot: RetiredStreamFade | null | undefined): void {
  if (!ledger || !snapshot || !snapshot.text) return;
  ledger.retired.push(snapshot);
  if (ledger.retired.length > 16) ledger.retired.shift();
}

function claimMatchingRetiredStreamFade(ledger: StreamFadeLedger | undefined, targetCompact: string): RetiredStreamFade | null {
  if (!ledger || !targetCompact || ledger.retired.length === 0) return null;
  for (let idx = ledger.retired.length - 1; idx >= 0; idx -= 1) {
    const candidate = ledger.retired[idx]!;
    const candCompact = candidate.text;
    if (!candCompact) continue;
    if (
      candCompact === targetCompact ||
      targetCompact.startsWith(candCompact) ||
      candCompact.startsWith(targetCompact) ||
      (candCompact.length >= 6 && targetCompact.includes(candCompact))
    ) {
      ledger.retired.splice(idx, 1);
      return candidate;
    }
  }
  return null;
}

/**
 * 新挂载流式块的首次渐显入口：
 * - 若从 fadeLedger 匹配到同帧刚卸载的前任块，则按非空白字符坐标精准对齐，仅续播前任仍在播的区间与末尾新增文字，
 *   避免不同容器（HtmlBlockView <-> TableBlockView）之间换行空白差异导致已淡入字符归 0 重播；
 * - 否则按 fadeOnMount 对新块整批淡入（复用 fadeNewElementText）。
 * 返回是否消费了前任接力快照。
 */
export function applyStreamMountFade(root: HTMLElement | null, fadeOnMount: boolean, ledger?: StreamFadeLedger): boolean {
  if (!root || !fadeOnMount || !canAnimateStreamFade() || isStreamFadeSuppressed(root, ledger)) return false;
  if (typeof document === "undefined" || typeof document.createTreeWalker !== "function") return false;
  const walker = document.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const entries: Array<{ readonly node: Text; readonly compactStart: number; readonly compactEnd: number; readonly data: string }> = [];
  const compactParts: string[] = [];
  let compactOffset = 0;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.data || isInsideFadeSkippedElement(node)) continue;
    const compact = node.data.replace(/\s+/gu, "");
    if (!compact) continue;
    const compactStart = compactOffset;
    const compactEnd = compactStart + compact.length;
    entries.push({ node, compactStart, compactEnd, data: node.data });
    compactParts.push(compact);
    compactOffset = compactEnd;
  }
  const fullCompact = compactParts.join("");
  if (!fullCompact) return false;

  const retired = claimMatchingRetiredStreamFade(ledger, fullCompact);
  if (!retired) {
    fadeNewElementText(root, 0, true);
    return false;
  }

  const prefixLen = commonPrefixLength(retired.text, fullCompact);
  const ranges: ActiveFadeRange[] = [];
  for (const r of retired.fadingRanges) {
    const end = Math.min(r.end, prefixLen);
    if (r.start < end) ranges.push({ start: r.start, end, elapsedMs: r.elapsedMs });
  }
  if (prefixLen < fullCompact.length) {
    ranges.push({ start: prefixLen, end: fullCompact.length, elapsedMs: 0 });
  }
  if (ranges.length === 0) return true;

  let rangeIdx = 0;
  for (const entry of entries) {
    while (rangeIdx < ranges.length && ranges[rangeIdx]!.end <= entry.compactStart) rangeIdx += 1;
    if (rangeIdx >= ranges.length || ranges[rangeIdx]!.start >= entry.compactEnd) continue;

    const frag = document.createDocumentFragment();
    let probe = rangeIdx;
    let cPos = entry.compactStart;
    let segStart = 0;
    let segElapsed: number | null = null;
    let hasSegment = false;

    const flushSegment = (endIdx: number) => {
      if (endIdx <= segStart) return;
      const piece = entry.data.slice(segStart, endIdx);
      if (segElapsed !== null && piece.trim()) {
        frag.appendChild(createFadeSpan(piece, segElapsed));
      } else {
        frag.appendChild(document.createTextNode(piece));
      }
      segStart = endIdx;
    };

    for (let i = 0; i < entry.data.length; i += 1) {
      const ch = entry.data[i]!;
      if (WHITESPACE_CHAR_RE.test(ch)) continue;
      while (probe < ranges.length && ranges[probe]!.end <= cPos) probe += 1;
      const activeRange = probe < ranges.length && ranges[probe]!.start <= cPos ? ranges[probe]! : null;
      const nextElapsed = activeRange ? activeRange.elapsedMs : null;
      if (!hasSegment) {
        hasSegment = true;
        segElapsed = nextElapsed;
      } else if (nextElapsed !== segElapsed) {
        flushSegment(i);
        segElapsed = nextElapsed;
      }
      cPos += 1;
    }
    flushSegment(entry.data.length);
    entry.node.replaceWith(frag);
  }
  return true;
}
