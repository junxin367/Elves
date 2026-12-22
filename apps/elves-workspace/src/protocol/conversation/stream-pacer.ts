// 流式文本自适应平滑吐字调度器（参考 Codex App pD 帧队列 + i12N.G EWMA 自适应平滑器）：
// 1. 严格分离“真源文本”与“展示游标”：绝不改写 turns / live-store 里的服务端累计原文，
//    仅在渲染层维护 (itemKey -> displayedLength) 游标，不破坏 sendSyncSatisfied 与 historyFingerprint；
// 2. 仅作用于当前前台可见会话的流式正文与展开态思考；后台会话（live-store）零定时器、零 DOM 运算；
// 3. 切回已在流式输出的后台会话或初次加载运行中历史时，直接从已有全文起步（seedIfNew），绝不重演历史打字机；
// 4. 结束时在 <= 8 帧（~133ms）内平滑快排收尾；切后台、停止、报错、重同步或开启减少动态效果时立即 flushNow()，绝不吞尾字。

import { nowMs, prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";

const MAX_DRAIN_FRAMES = 8;
const INITIAL_EWMA_CHARS_PER_MS = 0.24;
const MIN_CHARS_PER_MS = 0.12;
const MAX_CHARS_PER_MS = 0.95;
const BACKLOG_CATCHUP_THRESHOLD = 36;
const BACKLOG_CATCHUP_FACTOR = 0.12;
const FIRST_FRAME_STEP_MS = 16.67;

const entries = new Map<any, any>();
const mainTickListeners = new Map<any, any>();
const tickListeners = new Map<any, any>();
let tickCallback: any = null;
let frameId: any = null;
let lastFrameAt: any = 0;
let listenersInstalled: any = false;

const PANE_KEY_PREFIX = "pane:";

function keyBelongsToScope(key?: any, keyPrefix: any = ""): any {
  if (!keyPrefix) return !String(key || "").startsWith(PANE_KEY_PREFIX);
  return String(key || "").startsWith(keyPrefix);
}

function notifyTickListeners(dirtyKeys?: any): any {
  if (!dirtyKeys) {
    tickCallback?.();
    const seen = new Set<any>();
    for (const listener of mainTickListeners.values()) {
      if (!seen.has(listener)) {
        seen.add(listener);
        listener();
      }
    }
    for (const listener of tickListeners.values()) {
      if (!seen.has(listener)) {
        seen.add(listener);
        listener();
      }
    }
    return;
  }
  const mainKeys: any = dirtyKeys.filter((key: any) => !String(key).startsWith(PANE_KEY_PREFIX));
  if (mainKeys.length) {
    tickCallback?.(mainKeys);
    for (const listener of mainTickListeners.values()) listener(mainKeys);
  }
  if (tickListeners.size) {
    const paneKeys: any = dirtyKeys.filter((key: any) => String(key).startsWith(PANE_KEY_PREFIX));
    if (paneKeys.length) {
      for (const listener of tickListeners.values()) listener(paneKeys);
    }
  }
}

function pageHidden(): any {
  return typeof document !== "undefined" && document.hidden === true;
}

// 用户确认（D4）：不新增独立流式平滑开关，自动严格响应系统 prefers-reduced-motion: reduce。
function bypassPacing(): any {
  return prefersReducedMotion() || pageHidden();
}

function safeAdvanceLength(text?: any, current?: any, step?: any): any {
  let next: any = Math.min(text.length, current + Math.max(1, step));
  // 绝不在 UTF-16 代理对（Emoji 等增补平面字符）中间切分，避免单帧闪现乱码替换符。
  if (next < text.length && next > 0) {
    const code: any = text.charCodeAt(next - 1);
    if (code >= 0xd800 && code <= 0xdbff) next += 1;
  }
  return Math.min(text.length, next);
}

function computeStep(entry?: any, dtMs?: any): any {
  const backlog = entry.targetText.length - entry.displayedLength;
  if (backlog <= 0) return 0;
  if (entry.draining) {
    const frames: any = Math.max(1, entry.drainFramesLeft);
    entry.drainFramesLeft = Math.max(0, entry.drainFramesLeft - 1);
    return Math.ceil(backlog / frames);
  }
  const rate: any = Math.max(MIN_CHARS_PER_MS, Math.min(MAX_CHARS_PER_MS, entry.ewmaCharsPerMs));
  const catchup: any = backlog > BACKLOG_CATCHUP_THRESHOLD ? (backlog - BACKLOG_CATCHUP_THRESHOLD) * BACKLOG_CATCHUP_FACTOR : 0;
  return Math.max(1, Math.min(backlog, Math.ceil(rate * dtMs + catchup)));
}

function cancelLoop(): any {
  if (frameId != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frameId);
  }
  frameId = null;
  lastFrameAt = 0;
}

function stepFrame(timestamp?: any): any {
  frameId = null;
  if (!entries.size) {
    lastFrameAt = 0;
    return;
  }
  if (bypassPacing()) {
    flushStreamPacer();
    return;
  }
  const now: any = Number.isFinite(timestamp) ? timestamp : nowMs();
  const dt: any = lastFrameAt ? Math.max(8, Math.min(80, now - lastFrameAt)) : FIRST_FRAME_STEP_MS;
  lastFrameAt = now;

  const dirtyKeys: any = [];
  let hasPending: any = false;
  for (const [key, entry] of entries) {
    let keyDirty: any = false;
    const backlog = entry.targetText.length - entry.displayedLength;
    if (backlog > 0) {
      const step: any = computeStep(entry, dt);
      const next: any = safeAdvanceLength(entry.targetText, entry.displayedLength, step);
      if (next !== entry.displayedLength) {
        entry.displayedLength = next;
        keyDirty = true;
      }
    }
    if (entry.displayedLength >= entry.targetText.length) {
      if (!entry.running) {
        entries.delete(key);
        keyDirty = true;
      }
    } else {
      hasPending = true;
    }
    if (keyDirty) dirtyKeys.push(key);
  }
  if (dirtyKeys.length) notifyTickListeners(dirtyKeys);
  if (hasPending) scheduleLoop();
  else lastFrameAt = 0;
}

function scheduleLoop(): any {
  if (frameId != null || typeof requestAnimationFrame !== "function") return;
  frameId = requestAnimationFrame(stepFrame);
}

function itemTextForSeed(item?: any): any {
  if (!item || typeof item !== "object") return null;
  if (item.type === "agentMessage" || item.type === "plan") {
    if (typeof item.text === "string") return item.text;
    if (Array.isArray(item.content)) {
      return item.content.map((part: any) => (typeof part === "string" ? part : part?.text || "")).join("");
    }
    return "";
  }
  // 思考过程默认折叠在 .command-group 内，不在此预种入游标（避免折叠期间滞留旧长度导致展开时误播打字机）；
  // 展开态思考由 tool-output.js 的 seedIfNew: !existingBody 直接以当前全文起步。
  return null;
}

export function installStreamPacer({ onTick }: any = {}): any {
  if (typeof onTick === "function") tickCallback = onTick;
  if (listenersInstalled) return;
  listenersInstalled = true;
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) flushStreamPacer();
    });
  }
  if (typeof globalThis.matchMedia === "function") {
    const query: any = globalThis.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotionChange = () => {
      if (query.matches) flushStreamPacer();
    };
    if (typeof query.addEventListener === "function") query.addEventListener("change", onMotionChange);
    else if (typeof query.addListener === "function") query.addListener(onMotionChange);
  }
}

export function setStreamPacerTickHandler(onTick?: any): any {
  tickCallback = typeof onTick === "function" ? onTick : null;
}

export function registerMainStreamPacerListener(id?: any, onTick?: any): any {
  if (!id || typeof onTick !== "function") return;
  mainTickListeners.set(id, onTick);
}

export function unregisterMainStreamPacerListener(id?: any): any {
  if (!id) return;
  mainTickListeners.delete(id);
}

export function registerStreamPacerListener(id?: any, onTick?: any): any {
  if (!id || typeof onTick !== "function") return;
  tickListeners.set(id, onTick);
}

export function unregisterStreamPacerListener(id?: any): any {
  if (!id) return;
  tickListeners.delete(id);
}

export function hasStreamPacerListeners(): boolean {
  return tickListeners.size > 0 || mainTickListeners.size > 0 || tickCallback != null;
}

export function extractReasoningText(item?: any): any {
  return [item.summary, item.content]
    .flatMap((value: any) => (Array.isArray(value) ? value.map((entry: any) => entry?.text || entry) : [value || ""]))
    .join("\n\n");
}

// 切回多会话实时状态池中的活跃会话或初次加载运行中历史时调用：
// 仅对尚未进入调度器的条目以当前全文长度打底，确保切回后不从第 0 字重播打字机，且不打扰已在平稳推进的条目。
export function seedStreamPacerFromTurns(turnsCollection?: any, keyPrefix: any = "", renderedItems: any = null): any {
  if (!turnsCollection) return;
  const list: any = turnsCollection instanceof Map ? turnsCollection.values() : Array.isArray(turnsCollection) ? turnsCollection : [];
  const now: any = nowMs();
  for (const turn of list) {
    if (!turn?.id || !Array.isArray(turn.items)) continue;
    // 兼容 Antigravity 原生异步唤醒：末轮虽保持原 completed 终态，但若含 inProgress 流式条目同样以当前全文打底，避免切回重播。
    if (turn.status !== "inProgress" && !turn.items.some((item: any) => item?.status === "inProgress")) continue;
    for (const item of turn.items) {
      if (!item?.id) continue;
      if (item.remoteItemCompleted === true || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(item.status)) continue;
      let text: any = itemTextForSeed(item);
      if (text == null && item.type === "reasoning" && renderedItems instanceof Map) {
        // 切回已展开 <details> 思考区时以当前全文打底，避免恢复既有 .tool-body 触发 seedIfNew=false 从第 0 字重播。
        const cached: any = renderedItems.get(`${turn.id}:${item.id}`);
        if (cached?.node?.tagName === "DETAILS" && cached.node.open) {
          text = extractReasoningText(item);
        }
      }
      if (text == null) continue;
      const key = `${keyPrefix}${turn.id}:${item.id}`;
      if (entries.has(key)) continue;
      entries.set(key, {
        targetText: text,
        displayedLength: text.length,
        ewmaCharsPerMs: INITIAL_EWMA_CHARS_PER_MS,
        lastArrivalAt: now,
        draining: false,
        drainFramesLeft: MAX_DRAIN_FRAMES,
        running: true,
      });
    }
  }
}

export function updateStreamArrivalEwma(entry?: any, source?: any, now?: any): any {
  if (source.length > entry.targetText.length) {
    const deltaLen = source.length - entry.targetText.length;
    const dt: any = Math.max(20, Math.min(1500, now - entry.lastArrivalAt));
    const instantRate = deltaLen / dt;
    entry.ewmaCharsPerMs = 0.15 * instantRate + 0.85 * entry.ewmaCharsPerMs;
    entry.lastArrivalAt = now;
    entry.targetText = source;
  } else if (source !== entry.targetText) {
    entry.targetText = source;
    entry.displayedLength = Math.min(entry.displayedLength, source.length);
  }
}

export function syncStreamText(key?: any, fullText?: any, { running = false, seedIfNew = false }: any = {}): any {
  const source: any = String(fullText ?? "");
  if (!key) return { text: source, streaming: running, active: false };
  const now: any = nowMs();
  if (bypassPacing()) {
    // 切后台标签页或开启减少动态效果期间：运行中条目保留并同步推进游标（绝不 delete），
    // 避免切回前台后因条目丢失而把已输出正文从第 0 字重播打字机；已结束条目直接清理。
    if (running) {
      entries.set(key, {
        targetText: source,
        displayedLength: source.length,
        ewmaCharsPerMs: entries.get(key)?.ewmaCharsPerMs ?? INITIAL_EWMA_CHARS_PER_MS,
        lastArrivalAt: now,
        draining: false,
        drainFramesLeft: MAX_DRAIN_FRAMES,
        running: true,
      });
    } else {
      entries.delete(key);
    }
    if (!hasAnyPendingEntry()) cancelLoop();
    return { text: source, streaming: running, active: false };
  }
  let entry: any = entries.get(key);
  if (!entry) {
    if (!running) return { text: source, streaming: false, active: false };
    if (seedIfNew) {
      entries.set(key, {
        targetText: source,
        displayedLength: source.length,
        ewmaCharsPerMs: INITIAL_EWMA_CHARS_PER_MS,
        lastArrivalAt: now,
        draining: false,
        drainFramesLeft: MAX_DRAIN_FRAMES,
        running: true,
      });
      return { text: source, streaming: true, active: false };
    }
    entry = {
      targetText: source,
      displayedLength: 0,
      ewmaCharsPerMs: INITIAL_EWMA_CHARS_PER_MS,
      lastArrivalAt: now,
      draining: false,
      drainFramesLeft: MAX_DRAIN_FRAMES,
      running: true,
    };
    if (source.length > 0) {
      // 首帧立即吐出第一拍，保证首字零额外等待，同时把超大首发块拆分到后续帧平滑展现。
      const firstStep: any = computeStep(entry, FIRST_FRAME_STEP_MS);
      entry.displayedLength = safeAdvanceLength(source, 0, firstStep);
    }
    entries.set(key, entry);
    if (entry.displayedLength < source.length) scheduleLoop();
    return {
      text: source.slice(0, entry.displayedLength),
      streaming: true,
      active: entry.displayedLength < source.length,
    };
  }

  const shownPrefix: any = entry.targetText.slice(0, entry.displayedLength);
  if (!source.startsWith(shownPrefix)) {
    // 文本被编辑、回退或权威快照修订：直接对齐最新原文，不制造错位切片。
    entry.targetText = source;
    entry.displayedLength = source.length;
    entry.draining = false;
    entry.drainFramesLeft = MAX_DRAIN_FRAMES;
  } else {
    updateStreamArrivalEwma(entry, source, now);
  }

  entry.running = running;
  if (!running) {
    if (entry.displayedLength >= source.length) {
      entries.delete(key);
      return { text: source, streaming: false, active: false };
    }
    if (!entry.draining) {
      entry.draining = true;
      entry.drainFramesLeft = MAX_DRAIN_FRAMES;
    }
    scheduleLoop();
    return {
      text: source.slice(0, entry.displayedLength),
      streaming: true,
      active: true,
    };
  }

  entry.draining = false;
  entry.drainFramesLeft = MAX_DRAIN_FRAMES;
  if (entry.displayedLength < source.length) scheduleLoop();
  return {
    text: source.slice(0, entry.displayedLength),
    streaming: true,
    active: entry.displayedLength < source.length,
  };
}

export function feedStreamText(key?: any, fullText?: any): any {
  if (!key || bypassPacing()) return false;
  const entry: any = entries.get(key);
  if (!entry || !entry.running) return false;
  const source: any = String(fullText ?? "");
  const now: any = nowMs();
  const shownPrefix: any = entry.targetText.slice(0, entry.displayedLength);
  if (!source.startsWith(shownPrefix)) {
    entry.targetText = source;
    entry.displayedLength = source.length;
    entry.draining = false;
    entry.drainFramesLeft = MAX_DRAIN_FRAMES;
    return false;
  }
  updateStreamArrivalEwma(entry, source, now);
  entry.draining = false;
  entry.drainFramesLeft = MAX_DRAIN_FRAMES;
  if (entry.displayedLength < source.length) scheduleLoop();
  return true;
}

export function flushStreamPacer(key: any = null): any {
  let flushed: any = false;
  let flushedKeys: any = null;
  if (key != null && key !== "" && !String(key).endsWith(":")) {
    const entry: any = entries.get(key);
    if (!entry) return false;
    if (entry.displayedLength < entry.targetText.length || entry.draining) {
      entry.displayedLength = entry.targetText.length;
      entry.draining = false;
      flushed = true;
      flushedKeys = [key];
    }
    if (!entry.running) entries.delete(key);
  } else if (typeof key === "string" && key.endsWith(":")) {
    flushedKeys = [];
    for (const [entryKey, entry] of entries) {
      if (!entryKey.startsWith(key)) continue;
      if (entry.displayedLength < entry.targetText.length || entry.draining) {
        entry.displayedLength = entry.targetText.length;
        entry.draining = false;
        flushed = true;
        flushedKeys.push(entryKey);
      }
      if (!entry.running) entries.delete(entryKey);
    }
  } else {
    flushedKeys = [];
    for (const [entryKey, entry] of entries) {
      if (entry.displayedLength < entry.targetText.length || entry.draining) {
        entry.displayedLength = entry.targetText.length;
        entry.draining = false;
        flushed = true;
        flushedKeys.push(entryKey);
      }
      if (!entry.running) entries.delete(entryKey);
    }
    cancelLoop();
  }
  if (!hasAnyPendingEntry()) cancelLoop();
  if (flushed) notifyTickListeners(flushedKeys?.length ? flushedKeys : undefined);
  return flushed;
}

// 仅冲刷主会话流式条目（排除 "pane:" 前缀的侧边/子智能体面板），供主会话停止/终态/单会话重同步使用，
// 避免打断正在独立平滑输出的侧边面板吐字节奏。
export function flushMainStreamPacer(): any {
  let flushed: any = false;
  const flushedKeys: any = [];
  for (const [entryKey, entry] of entries) {
    if (String(entryKey).startsWith(PANE_KEY_PREFIX)) continue;
    if (entry.displayedLength < entry.targetText.length || entry.draining) {
      entry.displayedLength = entry.targetText.length;
      entry.draining = false;
      flushed = true;
      flushedKeys.push(entryKey);
    }
    if (!entry.running) entries.delete(entryKey);
  }
  if (!hasAnyPendingEntry()) cancelLoop();
  if (flushed) notifyTickListeners(flushedKeys);
  return flushed;
}

export function clearStreamPacer(keyPrefix: any = null): any {
  const resolvedPrefix = keyPrefix && typeof keyPrefix === "object" && typeof keyPrefix.keyPrefix === "string" ? keyPrefix.keyPrefix : keyPrefix;
  if (resolvedPrefix == null) {
    // 保持对既有单面板清空语义的兼容：未传前缀时仅清理主面板条目，不干扰独立挂载的右侧面板。
    for (const key of [...entries.keys()]) {
      if (keyBelongsToScope(key, "")) entries.delete(key);
    }
  } else if (resolvedPrefix === "*") {
    entries.clear();
  } else if (typeof resolvedPrefix === "string") {
    for (const key of [...entries.keys()]) {
      if (keyBelongsToScope(key, resolvedPrefix)) entries.delete(key);
    }
  }
  if (!hasAnyPendingEntry()) cancelLoop();
}

export function clearStreamPacerForThread(threadId?: any): number {
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalized || !entries.size) return 0;
  const directPrefix = `${normalized}:`;
  const scopedInfix = `:${normalized}:`;
  let removed = 0;
  for (const key of [...entries.keys()]) {
    const k = String(key);
    if (k.startsWith(directPrefix) || k.includes(scopedInfix)) {
      entries.delete(key);
      removed += 1;
    }
  }
  if (removed > 0 && !hasAnyPendingEntry()) cancelLoop();
  return removed;
}

export function dropStreamPacerKey(key?: any): any {
  if (!key || !entries.delete(key)) return false;
  if (!hasAnyPendingEntry()) cancelLoop();
  return true;
}

// 清理已脱离当前面板（如被替换的临时预览 ID 或已卸载轮次）的僵尸条目，防止 entries 持续累积；
// 按 keyPrefix 隔离主面板与各个右侧面板，避免一个面板重绘误清其他面板正在平滑吐字的条目。
export function pruneStreamPacer(validKeys?: any, keyPrefix: any = ""): any {
  if (!(validKeys instanceof Set) || !entries.size) return;
  let removed: any = false;
  for (const key of entries.keys()) {
    if (!keyBelongsToScope(key, keyPrefix)) continue;
    if (!validKeys.has(key)) {
      entries.delete(key);
      removed = true;
    }
  }
  if (removed && !hasAnyPendingEntry()) cancelLoop();
}

function hasAnyPendingEntry(): any {
  for (const entry of entries.values()) {
    if (entry.displayedLength < entry.targetText.length || entry.draining) return true;
  }
  return false;
}

export function streamPacerRenderState(key?: any): any {
  const entry: any = key ? entries.get(key) : null;
  if (!entry) return { displayedLength: -1, active: false };
  return {
    displayedLength: entry.displayedLength,
    active: entry.displayedLength < entry.targetText.length || entry.draining,
  };
}

// 供自动化测试确定性推进一帧，不依赖真实浏览器时钟。
export function stepStreamPacerForTest(dtMs: any = FIRST_FRAME_STEP_MS): any {
  if (!entries.size) return false;
  const now = (lastFrameAt || nowMs()) + dtMs;
  stepFrame(now);
  return hasAnyPendingEntry();
}
