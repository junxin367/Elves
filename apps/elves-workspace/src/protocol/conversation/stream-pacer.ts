// 流式文本自适应平滑吐字调度器（参考 Codex App pD 帧队列 + i12N.G EWMA 自适应平滑器）：
// 1. 严格分离“真源文本”与“展示游标”：绝不改写 turns / live-store 里的服务端累计原文，
//    仅在渲染层维护 (itemKey -> displayedLength) 游标，不破坏 sendSyncSatisfied 与 historyFingerprint；
// 2. 仅作用于当前前台可见会话的流式正文与展开态思考；后台会话（live-store）零定时器、零 DOM 运算；
// 3. 切回已在流式输出的后台会话或初次加载运行中历史时，直接从已有全文起步（seedIfNew），绝不重演历史打字机；
// 4. 结束时在 <= 8 帧（~133ms）内平滑快排收尾；切后台、停止、报错、重同步或开启减少动态效果时立即 flushNow()，绝不吞尾字。

import { nowMs, prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";

const MAX_DRAIN_FRAMES = 8;
// 用户要求（阶段 1 第 2 节）：文字是一批一批到的（AGY 约 0.16 秒一批，gpt 6.1 sol 的 Claude 约 0.33 秒一批）；
// 按最近到达间隔匀速摊开，不设每秒最低字数且不向上取整，每帧上限随模型到达速度放宽，结束后仍在 8 帧内补完尾字。
const INITIAL_ARRIVAL_GAP_MS = 160; // 还没有第二批时用的初值
const ARRIVAL_GAP_STRETCH = 1.4; // 比估计的间隔多摊一点，下一批晚到也接得上
const MAX_SPREAD_MS = 500; // 一批最多摊这么久
const BASE_MAX_CHARS_PER_MS = 0.6; // 平时每帧最多约 10 字
const FAST_ARRIVAL_FACTOR = 1.5; // 模型本身更快时（实测有每秒 700 字的），上限放宽到平均到达速度的 1.5 倍，不越积越多
const ARRIVAL_RATE_WINDOW_MS = 1000; // 平均到达速度大约看最近 1 秒，不被开头的一大批带偏
const MAX_LAG_MS = 650; // 保底：积压不超过这个时长能放完的量
const FIRST_FRAME_STEP_MS = 16.67;
// 阶段 4（4-2）：弱网断线恢复 / remote/resync 积压补齐进入 1000ms 受控补出窗口，
// 单帧按剩余窗口动态均摊且不超过本次补出总量的 10%，越过 1000ms 截止时刻立即放出剩余全文。
const CATCHUP_DEADLINE_MS = 1000;
const CATCHUP_MAX_FRAME_SHARE = 0.1;
const CATCHUP_MAX_EXTENDED_WINDOW_MS = 1400;
const CATCHUP_PRESERVE_TTL_MS = 20000;

const entries = new Map<any, any>();
const armedCatchupScopes = new Map<string, { readonly armedAt: number; readonly consumedKeys: Set<string> }>();
const preservedReconnectEntries = new Map<
  string,
  {
    readonly prefix: string;
    readonly displayedLength: number;
    readonly gapMs?: number;
    readonly arrivalCharsPerMs?: number;
    readonly armedAt: number;
  }
>();
const mainTickListeners = new Map<any, any>();
const tickListeners = new Map<any, any>();
let tickCallback: any = null;
let frameId: any = null;
let lastFrameAt: any = 0;
let listenersInstalled: any = false;
// 更新一次画面的耗时随设备和正文长短变化：电脑 2～4 毫秒，手机级 30～70 毫秒。更新后看下一帧隔了多久，
// 超过一帧就按这个间隔的 4 倍拉开更新，把更新占用控制在四分之一以内；中间由 350 毫秒渐显衔接。
const SLOW_UPDATE_MS = 24;
const UPDATE_SPACING_FACTOR = 4;
const MAX_UPDATE_SPACING_MS = 160;
// 单帧测量截断在 80ms：完整保留慢设备真实 33~75ms 帧耗时以维持 4 倍隔开保护，同时拦截页面重载/GC 的 150~200ms 离群尖峰，避免锁死 160ms 间隔。
const MAX_MEASURED_UPDATE_GAP_MS = 80;
// 非对称 EWMA 滞回权重：上升 0.3（从 16.67ms 基线起步，单次偶发 <=40ms 抖动平滑 <=24ms，电脑与并发冷启动不误触）；
// 下降 0.09（兼顾慢设备保护稳态不震荡与偶发重载尖峰快速退回 60fps）。
const UPDATE_GAP_ATTACK_ALPHA = 0.3;
const UPDATE_GAP_DECAY_ALPHA = 0.09;
let updateGapMs = 0;
let measureNextFrame = false;

const PANE_KEY_PREFIX = "pane:";

function keyBelongsToScope(key?: any, keyPrefix: any = ""): any {
  if (!keyPrefix) return !String(key || "").startsWith(PANE_KEY_PREFIX);
  return String(key || "").startsWith(keyPrefix);
}

function keyMatchesThreadId(key: string, threadId: string): boolean {
  if (!threadId) return false;
  if (threadId === "*") return true;
  return key.startsWith(`${threadId}:`) || key.includes(`:${threadId}:`);
}

function pruneExpiredReconnectState(now: number): void {
  for (const [scope, record] of armedCatchupScopes) {
    if (now - record.armedAt > CATCHUP_PRESERVE_TTL_MS) armedCatchupScopes.delete(scope);
  }
  for (const [k, snap] of preservedReconnectEntries) {
    if (now - snap.armedAt > CATCHUP_PRESERVE_TTL_MS) preservedReconnectEntries.delete(k);
  }
}

function snapshotEntryForReconnect(key: string, entry: any, now: number): void {
  if (!key || !entry || typeof entry.targetText !== "string") return;
  const len = Math.max(0, Math.min(entry.targetText.length, Number(entry.displayedLength) || 0));
  if (len <= 0) return;
  preservedReconnectEntries.set(key, {
    prefix: entry.targetText.slice(0, len),
    displayedLength: len,
    gapMs: entry.gapMs,
    arrivalCharsPerMs: entry.arrivalCharsPerMs,
    armedAt: now,
  });
}

/**
 * 阶段 4（4-2）：在检测到弱网断流、重连握手或流式会话 `remote/resync` / `recovery` 补读前武装 1 秒平滑补出保护，
 * 冻结并保留当前已渲染流式前缀基准，防止后续 `reloadThread` 清空游标引发整段瞬间直灌或闪白重绘。
 */
export function armStreamPacerReconnectCatchup(threadId?: string | null): void {
  const now = nowMs();
  pruneExpiredReconnectState(now);
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  const scope = normalized || "*";
  armedCatchupScopes.set(scope, { armedAt: now, consumedKeys: new Set() });
  for (const [rawKey, entry] of entries) {
    const k = String(rawKey || "");
    if (scope === "*" || keyMatchesThreadId(k, scope)) {
      snapshotEntryForReconnect(k, entry, now);
    }
  }
}

/** 阶段 4（4-2）：在用户主动停止、报错终态、编辑回退或删除会话时解除重连补出保护，确保游标可立即强制清空。 */
export function disarmStreamPacerReconnectCatchup(threadId?: string | null): void {
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalized || normalized === "*") {
    armedCatchupScopes.clear();
    preservedReconnectEntries.clear();
    return;
  }
  armedCatchupScopes.delete(normalized);
  for (const k of [...preservedReconnectEntries.keys()]) {
    if (keyMatchesThreadId(k, normalized)) {
      preservedReconnectEntries.delete(k);
    }
  }
}

export function isStreamPacerReconnectArmed(threadIdOrKey?: string | null): boolean {
  const now = nowMs();
  pruneExpiredReconnectState(now);
  if (armedCatchupScopes.has("*")) return true;
  const target = typeof threadIdOrKey === "string" ? threadIdOrKey.trim() : "";
  if (!target) return armedCatchupScopes.size > 0;
  if (armedCatchupScopes.has(target)) return true;
  if (preservedReconnectEntries.has(target)) return true;
  for (const scope of armedCatchupScopes.keys()) {
    if (keyMatchesThreadId(target, scope)) return true;
  }
  return false;
}

export function hasPreservedStreamPacerCatchup(key?: string | null, fullText?: string): boolean {
  const k = typeof key === "string" ? key.trim() : "";
  if (!k) return false;
  const now = nowMs();
  pruneExpiredReconnectState(now);
  const snap = preservedReconnectEntries.get(k);
  if (!snap) return false;
  if (typeof fullText === "string") {
    return fullText.length >= snap.displayedLength && fullText.startsWith(snap.prefix);
  }
  return true;
}

export function peekPreservedStreamPacerPrefix(key?: string | null, fullText?: string): string | null {
  const k = typeof key === "string" ? key.trim() : "";
  if (!k) return null;
  const now = nowMs();
  pruneExpiredReconnectState(now);
  const snap = preservedReconnectEntries.get(k);
  if (!snap) return null;
  if (typeof fullText === "string" && !fullText.startsWith(snap.prefix)) return null;
  return snap.prefix;
}

function consumeArmedCatchupForKey(key: string, now: number): boolean {
  pruneExpiredReconnectState(now);
  let matched = false;
  const wildcard = armedCatchupScopes.get("*");
  if (wildcard && !wildcard.consumedKeys.has(key)) {
    matched = true;
    wildcard.consumedKeys.add(key);
    // 通配符一次性武装在首次消费后清除，避免 20s 内误拦截后续正常增量或全站清理。
    armedCatchupScopes.delete("*");
  }
  for (const [scope, record] of [...armedCatchupScopes.entries()]) {
    if (scope !== "*" && keyMatchesThreadId(key, scope) && !record.consumedKeys.has(key)) {
      matched = true;
      record.consumedKeys.add(key);
    }
  }
  if (preservedReconnectEntries.has(key)) {
    matched = true;
    preservedReconnectEntries.delete(key);
  }
  return matched;
}

function consumePreservedReconnectEntry(key: string, source: string, now: number) {
  pruneExpiredReconnectState(now);
  const snap = preservedReconnectEntries.get(key);
  if (!snap) return null;
  preservedReconnectEntries.delete(key);
  const wildcard = armedCatchupScopes.get("*");
  if (wildcard) {
    wildcard.consumedKeys.add(key);
    armedCatchupScopes.delete("*");
  }
  for (const [scope, record] of [...armedCatchupScopes.entries()]) {
    if (scope !== "*" && keyMatchesThreadId(key, scope)) {
      record.consumedKeys.add(key);
    }
  }
  if (!source.startsWith(snap.prefix)) return null;
  return snap;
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

const TABLE_LINE_RE = /^ *\|/u;
const TABLE_DELIMITER_LINE_RE = /^ *\|[\s:|-]*-[\s:|-]*$/u;
const HEADING_LINE_RE = /^ *#{1,6}\s/u;

/**
 * 阶段 1-13（第 2.1 节第 4 条）：表格的分隔行（| --- | --- |）写出来时画面没有变化，
 * 已经到达的部分一次放出，不占出字时间，否则表头后面会停顿约 0.35 秒。
 */
function skipTableDelimiterLine(text: string, next: number): number {
  const lineStart = text.lastIndexOf("\n", next - 1) + 1;
  const lineEnd = text.indexOf("\n", next);
  const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
  if (!lineStart || !TABLE_DELIMITER_LINE_RE.test(line)) return next;
  return lineEnd < 0 ? text.length : lineEnd + 1;
}

/**
 * 防止单帧推进同时跨越“前一行正文/列表 → 标题（~28px + 52px = 80px）”、“表前正文/标题 → 表头”（~72px）、
 * “表头 → 表体行 / 多行表体”（~70~87px），或“表格最后一行 → 表后新段落”（~35px + ~45px = 80px）：
 * 若本帧在跨入标题行、非分隔表格行或刚离开表格进入非空新段落前已输出前一行内容，则截断在新行行首留给下一帧；
 * 收尾第 8 帧（allowTableSplit=false）不做截断，确保严格在 8 帧内补完尾字。
 */
function clampTableLineBoundary(text: string, current: number, rawNext: number): number {
  let searchFrom = current;
  let sawTableBefore = false;
  const curLineStart = text.lastIndexOf("\n", Math.max(0, current - 1)) + 1;
  const curLineEnd = text.indexOf("\n", curLineStart);
  const curLine = text.slice(curLineStart, curLineEnd < 0 ? text.length : curLineEnd);
  if (TABLE_LINE_RE.test(curLine)) sawTableBefore = true;
  while (searchFrom < rawNext) {
    const nlIdx = text.indexOf("\n", searchFrom);
    if (nlIdx < 0 || nlIdx + 1 >= rawNext) break;
    const nextLineStart = nlIdx + 1;
    const nextLineEnd = text.indexOf("\n", nextLineStart);
    const nextLine = text.slice(nextLineStart, nextLineEnd < 0 ? text.length : nextLineEnd);
    const isTableLine = TABLE_LINE_RE.test(nextLine);
    const isTableContent = isTableLine && !TABLE_DELIMITER_LINE_RE.test(nextLine);
    const isHeadingLine = HEADING_LINE_RE.test(nextLine);
    const isPostTableBlock = sawTableBefore && !isTableLine && nextLine.trim().length > 0;
    if (isTableContent || isHeadingLine || isPostTableBlock) {
      if (text.slice(current, nextLineStart).trim().length > 0) {
        return nextLineStart;
      }
    }
    if (isTableLine) sawTableBefore = true;
    searchFrom = nextLineStart;
  }
  return rawNext;
}

function safeAdvanceLength(text?: any, current?: any, step?: any, { allowTableSplit = true, maxAdvance = 0 }: any = {}): any {
  const cappedStep = maxAdvance > 0 ? Math.min(Math.max(1, step), Math.max(1, maxAdvance)) : Math.max(1, step);
  const rawNext = Math.min(text.length, current + cappedStep);
  const boundedNext = allowTableSplit ? clampTableLineBoundary(text, current, rawNext) : rawNext;
  let next: any = skipTableDelimiterLine(text, boundedNext);
  if (maxAdvance > 0 && next - current > maxAdvance) {
    next = boundedNext;
  }
  // 绝不在 UTF-16 代理对（Emoji 等增补平面字符）中间切分，避免单帧闪现乱码替换符。
  if (next < text.length && next > 0) {
    const code: any = text.charCodeAt(next - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (maxAdvance > 0 && next + 1 - current > maxAdvance && next - 1 > current) {
        next -= 1;
      } else {
        next += 1;
      }
    }
  }
  return Math.min(text.length, next);
}

function spreadRate(backlog: number, gapMs: number = INITIAL_ARRIVAL_GAP_MS, arrivalCharsPerMs: number = 0): number {
  const limit = Math.max(BASE_MAX_CHARS_PER_MS, arrivalCharsPerMs * FAST_ARRIVAL_FACTOR);
  return Math.min(limit, backlog / Math.min(MAX_SPREAD_MS, gapMs * ARRIVAL_GAP_STRETCH));
}

function clearEntryCatchup(entry: any): void {
  if (!entry) return;
  entry.catchupActive = false;
  entry.catchupExplicit = false;
}

function startOrExtendEntryCatchup(entry: any, source: string, now: number, explicitCatchup: boolean): void {
  if (entry.catchupActive && now < entry.catchupDeadlineAt) {
    const prevTotal = entry.catchupTotalChars || 1;
    entry.targetText = source;
    entry.lastArrivalAt = now;
    if (explicitCatchup) entry.catchupExplicit = true;
    const nextTotal = Math.max(1, source.length - entry.catchupBaseLength);
    entry.catchupTotalChars = Math.max(prevTotal, nextTotal);
    // 重连后首包（如 Codex 逐词小包）与稍晚到达的 /api/read/history 大包合并到同一受控补出窗口时，
    // 同步按最新累计补出量更新 10% 单帧预算基准，防止被首小包锁死在 1~2 字/帧并在 1000ms 截止帧一次性砸出大尾包。
    entry.catchupCapBasis = Math.max(entry.catchupCapBasis || 1, entry.catchupTotalChars);
    const remainingMs = entry.catchupDeadlineAt - now;
    const maxCapWindowEnd = entry.catchupStartAt + CATCHUP_MAX_EXTENDED_WINDOW_MS;
    if (nextTotal > prevTotal * 1.25 && remainingMs < 400 && entry.catchupDeadlineAt < maxCapWindowEnd) {
      entry.catchupDeadlineAt = Math.min(maxCapWindowEnd, now + 500);
    }
    return;
  }
  const delta = source.length - entry.displayedLength;
  entry.targetText = source;
  entry.lastArrivalAt = now;
  entry.carry = 0;
  if (delta <= 0) {
    clearEntryCatchup(entry);
    return;
  }
  entry.catchupActive = true;
  entry.catchupExplicit = Boolean(explicitCatchup);
  entry.catchupStartAt = now;
  entry.catchupDeadlineAt = now + CATCHUP_DEADLINE_MS;
  entry.catchupBaseLength = entry.displayedLength;
  entry.catchupTotalChars = delta;
  entry.catchupCapBasis = delta;
}

function computeCatchupStep(
  entry: any,
  dtMs: number,
  now: number,
): { readonly step: number; readonly maxAdvance: number; readonly deadlineFlushed: boolean } | null {
  const backlog = entry.targetText.length - entry.displayedLength;
  if (backlog <= 0) {
    clearEntryCatchup(entry);
    return { step: 0, maxAdvance: 0, deadlineFlushed: false };
  }
  if (now >= entry.catchupDeadlineAt) {
    const wasExplicit = Boolean(entry.catchupExplicit);
    clearEntryCatchup(entry);
    // 显式重连补出或常规 60Hz/30Hz 帧率下满 1000ms 立即一次性直显剩余全文；
    // 未武装的纯静默间隔叠加慢设备超大隔开步进（dtMs > 80ms，如 A1-0 130ms）退回常规隔开限幅。
    if (wasExplicit || dtMs <= 80) {
      entry.carry = 0;
      return { step: backlog, maxAdvance: 0, deadlineFlushed: true };
    }
    return null;
  }
  const basis = Math.max(1, Number(entry.catchupCapBasis) || Number(entry.catchupTotalChars) || backlog);
  const maxShareStep = Math.max(1, Math.floor(basis * CATCHUP_MAX_FRAME_SHARE));
  const frameStart = Math.max(entry.catchupStartAt, now - dtMs);
  // 留 1 帧收口余量，保证 60Hz 下在截止时刻前平滑归零，避免末帧攒出大尾包。
  const remainingMs = Math.max(dtMs, entry.catchupDeadlineAt - frameStart - FIRST_FRAME_STEP_MS);
  entry.carry = (entry.carry ?? 0) + (backlog * dtMs) / remainingMs;
  let rawStep = Math.min(backlog, Math.floor(entry.carry));
  if (!entry.catchupExplicit && dtMs > 32) {
    const maxSpacedStep = Math.max(36, Math.ceil((entry.arrivalCharsPerMs ?? 0) * FAST_ARRIVAL_FACTOR * dtMs));
    rawStep = Math.min(rawStep, maxSpacedStep);
  }
  const step = Math.min(rawStep, maxShareStep);
  entry.carry = step < rawStep ? 0 : entry.carry - step;
  return { step, maxAdvance: maxShareStep, deadlineFlushed: false };
}

/** 统计 text[current..] 中首个大块行（标题或非分隔表格行）位置及剩余大块行（含表后非空段落）的逐帧预算。 */
function inspectRemainingBlockStarts(text: string, current: number): { firstBlockStart: number; count: number } {
  let firstBlockStart = -1;
  let lastTableEnd = -1;
  let count = 0;
  let pos = current;
  const lineStart0 = text.lastIndexOf("\n", Math.max(0, current - 1)) + 1;
  if (current === lineStart0) pos = current;
  else {
    const nl = text.indexOf("\n", current);
    pos = nl < 0 ? text.length : nl + 1;
  }
  while (pos < text.length) {
    const end = text.indexOf("\n", pos);
    const line = text.slice(pos, end < 0 ? text.length : end);
    const isTableContent = TABLE_LINE_RE.test(line) && !TABLE_DELIMITER_LINE_RE.test(line);
    const isHeading = HEADING_LINE_RE.test(line);
    if (isTableContent || isHeading) {
      if (firstBlockStart < 0) firstBlockStart = pos;
      if (isTableContent) lastTableEnd = end < 0 ? text.length : end + 1;
      count += 1;
    }
    if (end < 0) break;
    pos = end + 1;
  }
  if (lastTableEnd > 0 && text.slice(lastTableEnd).trim().length > 0) {
    count += 1;
  }
  return { firstBlockStart, count };
}

function computeStep(entry?: any, dtMs?: any): any {
  const backlog = entry.targetText.length - entry.displayedLength;
  if (backlog <= 0) return 0;
  if (entry.draining) {
    const frames: any = Math.max(1, entry.drainFramesLeft);
    entry.drainFramesLeft = Math.max(0, entry.drainFramesLeft - 1);
    if (frames > 1) {
      const { firstBlockStart, count } = inspectRemainingBlockStarts(entry.targetText, entry.displayedLength);
      if (count > 0 && firstBlockStart > entry.displayedLength) {
        // 标题/表格前正文先在前 (frames - count) 帧吐完，为后续每个标题与表格行预留独立渲染帧，防止同帧叠加 >60px
        const reserveFrames = Math.min(count, frames - 1);
        const prefixFrames = Math.max(1, frames - reserveFrames);
        return Math.ceil((firstBlockStart - entry.displayedLength) / prefixFrames);
      }
    }
    return Math.ceil(backlog / frames);
  }
  // 小数部分留到下一帧。慢速时这一帧可以是 0 字，不能向上取整，否则又变成放得太快、放完就停。
  entry.carry = (entry.carry ?? 0) + Math.max(entry.charsPerMs, backlog / MAX_LAG_MS) * dtMs;
  const rawStep = Math.min(backlog, Math.floor(entry.carry));
  // 2 秒网络延迟/刷新重同步一次性回放数百字积压并恰逢隔开更新（dtMs > 32ms）时，
  // 按条目自身真实到达速度限制单拍追赶上限（保底 36 字），避免慢速流单拍跳出 >40 字，同时绝不限制高速模型（agy-plain / 60 项列表）。
  const maxSpacedStep = dtMs > 32 ? Math.max(36, Math.ceil((entry.arrivalCharsPerMs ?? 0) * FAST_ARRIVAL_FACTOR * dtMs)) : rawStep;
  const step = Math.min(rawStep, maxSpacedStep);
  entry.carry = step < rawStep ? 0 : entry.carry - step;
  return step;
}

function cancelLoop(): any {
  if (frameId != null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(frameId);
  }
  frameId = null;
  lastFrameAt = 0;
  measureNextFrame = false;
  // 仅当全部流式条目均已结束移除时重置慢设备耗时统计；单批吐完暂待下一批时 entries 仍有运行中条目，绝不清零
  if (!entries.size) {
    updateGapMs = 0;
  }
}

function stepFrame(timestamp?: any): any {
  frameId = null;
  if (!entries.size) {
    lastFrameAt = 0;
    updateGapMs = 0;
    measureNextFrame = false;
    return;
  }
  if (bypassPacing()) {
    flushStreamPacer();
    return;
  }
  const now: any = Number.isFinite(timestamp) ? timestamp : nowMs();
  if (measureNextFrame && lastFrameAt) {
    const gap = Math.max(0, Math.min(MAX_MEASURED_UPDATE_GAP_MS, now - lastFrameAt));
    // 阶段 1 返工 F1-3：以 16.67ms 正常帧间隔为初值做非对称滞回 EWMA：
    // 1) 单帧测量截断在 80ms，保留慢设备真实 33~75ms 耗时，同时防止重载 200ms 离群尖峰锁死 160ms 间隔；
    // 2) 手机慢设备反复跨过 24ms 后以 0.09 慢衰减稳态保持 4 倍隔开更新，避免保护生效后单帧回落 16.7ms 立刻关闭震荡。
    const base = updateGapMs || FIRST_FRAME_STEP_MS;
    const alpha = gap > SLOW_UPDATE_MS ? UPDATE_GAP_ATTACK_ALPHA : UPDATE_GAP_DECAY_ALPHA;
    updateGapMs = base * (1 - alpha) + gap * alpha;
  }
  measureNextFrame = false;
  // 收尾与 1 秒重连补出期间不隔开：按真实 rAF 帧率均匀释放，避免跳帧堆积到单拍超 10%。
  const bypassSpacing = [...entries.values()].some(entry => entry.draining || entry.catchupActive);
  const spacing = !bypassSpacing && updateGapMs > SLOW_UPDATE_MS ? Math.min(MAX_UPDATE_SPACING_MS, updateGapMs * UPDATE_SPACING_FACTOR) : 0;
  if (lastFrameAt && now - lastFrameAt < spacing - 4) {
    scheduleLoop();
    return;
  }
  const dt: any = lastFrameAt ? Math.max(8, Math.min(MAX_UPDATE_SPACING_MS + 40, now - lastFrameAt)) : FIRST_FRAME_STEP_MS;
  lastFrameAt = now;

  const dirtyKeys: any = [];
  let hasPending: any = false;
  for (const [key, entry] of entries) {
    let keyDirty: any = false;
    const backlog = entry.targetText.length - entry.displayedLength;
    if (backlog > 0) {
      const catchupPlan = entry.catchupActive ? computeCatchupStep(entry, dt, now) : null;
      const step: any = catchupPlan ? catchupPlan.step : computeStep(entry, dt);
      const allowTableSplit = catchupPlan?.deadlineFlushed ? false : !entry.draining || entry.drainFramesLeft > 0;
      const maxAdvance = catchupPlan ? catchupPlan.maxAdvance : 0;
      const next: any = step > 0 ? safeAdvanceLength(entry.targetText, entry.displayedLength, step, { allowTableSplit, maxAdvance }) : entry.displayedLength;
      if (next !== entry.displayedLength) {
        entry.displayedLength = next;
        keyDirty = true;
      }
    }
    if (entry.displayedLength >= entry.targetText.length) {
      clearEntryCatchup(entry);
      preservedReconnectEntries.delete(String(key));
      if (!entry.running) {
        entries.delete(key);
        keyDirty = true;
      }
    } else {
      hasPending = true;
    }
    if (keyDirty) dirtyKeys.push(key);
  }
  if (dirtyKeys.length) {
    measureNextFrame = true;
    notifyTickListeners(dirtyKeys);
  }
  if (hasPending) scheduleLoop();
  else {
    lastFrameAt = 0;
    measureNextFrame = false;
    // 仅在全部条目均已排空移除（整轮结束）时重置慢设备间隔统计；
    // AGY / Claude 流式中途单批吐完等待下一批到达时 entries 仍有 running 条目，必须保留 updateGapMs 以免每批重热掉帧。
    if (!entries.size) {
      updateGapMs = 0;
    }
  }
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
        charsPerMs: 0,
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
    const elapsed: any = Math.max(16, now - entry.lastArrivalAt);
    const gap: any = Math.min(1000, elapsed);
    const weight = 1 - Math.exp(-gap / ARRIVAL_RATE_WINDOW_MS);
    entry.arrivalCharsPerMs = (1 - weight) * (entry.arrivalCharsPerMs ?? 0) + weight * ((source.length - entry.targetText.length) / elapsed);
    entry.gapMs = 0.3 * gap + 0.7 * (entry.gapMs ?? INITIAL_ARRIVAL_GAP_MS);
    entry.lastArrivalAt = now;
    entry.targetText = source;
    entry.charsPerMs = spreadRate(source.length - entry.displayedLength, entry.gapMs, entry.arrivalCharsPerMs);
  } else if (source !== entry.targetText) {
    entry.targetText = source;
    entry.displayedLength = Math.min(entry.displayedLength, source.length);
  }
}

export function syncStreamText(key?: any, fullText?: any, { running = false, seedIfNew = false, catchup = false }: any = {}): any {
  const source: any = String(fullText ?? "");
  if (!key) return { text: source, streaming: running, active: false };
  const keyStr = String(key);
  const now: any = nowMs();
  if (bypassPacing()) {
    preservedReconnectEntries.delete(keyStr);
    // 切后台标签页或开启减少动态效果期间：运行中条目保留并同步推进游标（绝不 delete），
    // 避免切回前台后因条目丢失而把已输出正文从第 0 字重播打字机；已结束条目直接清理。
    if (running) {
      entries.set(key, {
        targetText: source,
        displayedLength: source.length,
        gapMs: entries.get(key)?.gapMs,
        charsPerMs: 0,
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
    // 阶段 4（4-2）：若条目在断线重同步/组件重挂前已拍下已渲染前缀快照，优先从原前缀基准恢复并在 1 秒内平滑补齐增量。
    const preserved = consumePreservedReconnectEntry(keyStr, source, now);
    if (preserved) {
      if (source.length > preserved.displayedLength) {
        entry = {
          targetText: preserved.prefix,
          displayedLength: preserved.displayedLength,
          gapMs: preserved.gapMs,
          arrivalCharsPerMs: preserved.arrivalCharsPerMs,
          charsPerMs: 0,
          lastArrivalAt: now,
          draining: false,
          drainFramesLeft: MAX_DRAIN_FRAMES,
          running: Boolean(running),
        };
        startOrExtendEntryCatchup(entry, source, now, true);
        entries.set(key, entry);
        scheduleLoop();
        return {
          text: source.slice(0, entry.displayedLength),
          streaming: true,
          active: true,
        };
      }
      if (running) {
        entries.set(key, {
          targetText: source,
          displayedLength: source.length,
          gapMs: preserved.gapMs,
          arrivalCharsPerMs: preserved.arrivalCharsPerMs,
          charsPerMs: 0,
          lastArrivalAt: now,
          draining: false,
          drainFramesLeft: MAX_DRAIN_FRAMES,
          running: true,
        });
      }
      return { text: source, streaming: Boolean(running), active: false };
    }
    if (!running) return { text: source, streaming: false, active: false };
    if (seedIfNew) {
      entries.set(key, {
        targetText: source,
        displayedLength: source.length,
        charsPerMs: 0,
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
      charsPerMs: spreadRate(source.length),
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

  // 活跃条目已在 entries 中存在：立即消费/清理可能残留的旧重连前缀快照，严禁 catchup === true 短路跳过清理导致 turn/completed 后倒带回旧前缀。
  const consumedArmed = consumeArmedCatchupForKey(keyStr, now);
  preservedReconnectEntries.delete(keyStr);

  const shownPrefix: any = entry.targetText.slice(0, entry.displayedLength);
  if (!source.startsWith(shownPrefix)) {
    // 文本被编辑、回退或权威快照修订：直接对齐最新原文，不制造错位切片。
    clearEntryCatchup(entry);
    entry.targetText = source;
    entry.displayedLength = source.length;
    entry.draining = false;
    entry.drainFramesLeft = MAX_DRAIN_FRAMES;
  } else {
    const armed = catchup === true || consumedArmed;
    const incomingDelta = source.length - entry.targetText.length;
    // 仅在显式断线/重连武装或已处于 catchup 窗口内时走 1 秒受控补出；
    // 正常未断线会话的思考/工具停顿 >=1s 或 turn/completed 单包收尾走常规平滑与 8 帧收尾，避免误拖 1 秒。
    const shouldCatchup = (incomingDelta > 0 && (entry.catchupActive || armed)) || (armed && source.length > entry.displayedLength);
    if (shouldCatchup) {
      startOrExtendEntryCatchup(entry, source, now, armed || Boolean(entry.catchupExplicit));
    } else {
      updateStreamArrivalEwma(entry, source, now);
    }
  }

  entry.running = running;
  if (!running) {
    if (entry.displayedLength >= source.length) {
      clearEntryCatchup(entry);
      preservedReconnectEntries.delete(keyStr);
      entries.delete(key);
      return { text: source, streaming: false, active: false };
    }
    // 阶段 4（4-2）：若断线期服务端已完成轮次，重连补齐的积压仍须走满 1000ms 受控补出（单帧 <=10%），不切入 8 帧（12.5%/帧）快排。
    if (entry.catchupActive) {
      entry.draining = false;
      entry.drainFramesLeft = MAX_DRAIN_FRAMES;
      scheduleLoop();
      return {
        text: source.slice(0, entry.displayedLength),
        streaming: true,
        active: true,
      };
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

export function feedStreamText(key?: any, fullText?: any, { catchup = false }: any = {}): any {
  if (!key || bypassPacing()) return false;
  const entry: any = entries.get(key);
  if (!entry || !entry.running) return false;
  const keyStr = String(key);
  const source: any = String(fullText ?? "");
  const now: any = nowMs();
  const consumedArmed = consumeArmedCatchupForKey(keyStr, now);
  preservedReconnectEntries.delete(keyStr);
  const shownPrefix: any = entry.targetText.slice(0, entry.displayedLength);
  if (!source.startsWith(shownPrefix)) {
    clearEntryCatchup(entry);
    entry.targetText = source;
    entry.displayedLength = source.length;
    entry.draining = false;
    entry.drainFramesLeft = MAX_DRAIN_FRAMES;
    return false;
  }
  const armed = catchup === true || consumedArmed;
  const incomingDelta = source.length - entry.targetText.length;
  if ((incomingDelta > 0 && (entry.catchupActive || armed)) || (armed && source.length > entry.displayedLength)) {
    startOrExtendEntryCatchup(entry, source, now, armed || Boolean(entry.catchupExplicit));
  } else {
    updateStreamArrivalEwma(entry, source, now);
  }
  entry.draining = false;
  entry.drainFramesLeft = MAX_DRAIN_FRAMES;
  if (entry.displayedLength < source.length) scheduleLoop();
  return true;
}

function flushEntryToTarget(entryKey: any, entry: any, flushedKeys: any[]): boolean {
  let didFlush = false;
  clearEntryCatchup(entry);
  preservedReconnectEntries.delete(String(entryKey));
  if (entry.displayedLength < entry.targetText.length || entry.draining) {
    entry.displayedLength = entry.targetText.length;
    entry.draining = false;
    didFlush = true;
    flushedKeys.push(entryKey);
  }
  if (!entry.running) entries.delete(entryKey);
  return didFlush;
}

export function flushStreamPacer(key: any = null): any {
  let flushed: any = false;
  const flushedKeys: any[] = [];
  if (key != null && key !== "" && !String(key).endsWith(":")) {
    const entry: any = entries.get(key);
    if (!entry) return false;
    flushed = flushEntryToTarget(key, entry, flushedKeys);
  } else if (typeof key === "string" && key.endsWith(":")) {
    for (const [entryKey, entry] of entries) {
      if (!entryKey.startsWith(key)) continue;
      if (flushEntryToTarget(entryKey, entry, flushedKeys)) flushed = true;
    }
  } else {
    for (const [entryKey, entry] of entries) {
      if (flushEntryToTarget(entryKey, entry, flushedKeys)) flushed = true;
    }
    cancelLoop();
  }
  if (!hasAnyPendingEntry()) cancelLoop();
  if (flushed) notifyTickListeners(flushedKeys.length ? flushedKeys : undefined);
  return flushed;
}

// 仅冲刷主会话流式条目（排除 "pane:" 前缀的侧边/子智能体面板），供主会话停止/终态/单会话重同步使用，
// 避免打断正在独立平滑输出的侧边面板吐字节奏。
export function flushMainStreamPacer(): any {
  let flushed: any = false;
  const flushedKeys: any[] = [];
  for (const [entryKey, entry] of entries) {
    if (String(entryKey).startsWith(PANE_KEY_PREFIX)) continue;
    if (flushEntryToTarget(entryKey, entry, flushedKeys)) flushed = true;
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
    armedCatchupScopes.clear();
    preservedReconnectEntries.clear();
    updateGapMs = 0;
    measureNextFrame = false;
  } else if (typeof resolvedPrefix === "string") {
    for (const key of [...entries.keys()]) {
      if (keyBelongsToScope(key, resolvedPrefix)) entries.delete(key);
    }
  }
  if (!hasAnyPendingEntry()) cancelLoop();
}

export function clearStreamPacerForThread(threadId?: any, options: { readonly force?: boolean; readonly preserveReconnectCatchup?: boolean } = {}): number {
  const normalized = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalized) return 0;
  // 默认一律彻底清理并解除重连武装（保障换授权/登出/编辑回退/切会话/重置视图零残留）；
  // 仅当调用方显式传 preserveReconnectCatchup: true 且处于重连武装态时保留已展示前缀基准。
  if (options?.preserveReconnectCatchup === true && options?.force !== true && isStreamPacerReconnectArmed(normalized)) {
    const now = nowMs();
    for (const [rawKey, entry] of entries) {
      const k = String(rawKey);
      if (keyMatchesThreadId(k, normalized)) {
        snapshotEntryForReconnect(k, entry, now);
      }
    }
    return 0;
  }
  disarmStreamPacerReconnectCatchup(normalized);
  if (!entries.size) return 0;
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
  if (!key) return false;
  const k = String(key);
  const existing = entries.get(key);
  if (existing && isStreamPacerReconnectArmed(k)) {
    snapshotEntryForReconnect(k, existing, nowMs());
  }
  if (!entries.delete(key)) return false;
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
    if (entry.displayedLength < entry.targetText.length || entry.draining || entry.catchupActive) return true;
  }
  return false;
}

export function getActiveStreamPacerCount(): number {
  return entries.size;
}

export function streamPacerRenderState(key?: any): any {
  const entry: any = key ? entries.get(key) : null;
  if (!entry) return { displayedLength: -1, active: false };
  return {
    displayedLength: entry.displayedLength,
    active: entry.displayedLength < entry.targetText.length || entry.draining || Boolean(entry.catchupActive),
  };
}

// 供自动化测试确定性推进一帧，不依赖真实浏览器时钟。
export function stepStreamPacerForTest(dtMs: any = FIRST_FRAME_STEP_MS): any {
  if (!entries.size) return false;
  const now = (lastFrameAt || nowMs()) + dtMs;
  stepFrame(now);
  return hasAnyPendingEntry();
}
