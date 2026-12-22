// ARCH-004 Phase 4 / ARCH-R11 统一历史窗口模型（零 DOM 强依赖）：
// - 双模式状态机：LIVE_TAIL（实时连续尾窗口，统一承载连续尾收敛与分页游标） ↔ DETACHED（分离历史窗口，保持独立锚点与边界元数据）；
// - 累积高度二分切片 + 上下 1.5x 视口 overscan + 短会话（<= 18 轮）零虚拟化快速路径；
// - 跨轮划词选区 / 行内编辑 / 流式执行 / 定位锚点 Pin 保护，确保绝不被虚拟卸载且总高度守恒；
// - 贴底坐标系往返换算与 OPT-012 万级导航条 64 项稳定密度分组器。

/** @typedef {"live-tail" | "detached-window"} TranscriptWindowMode */
/** @typedef {"selection" | "editing" | "streaming" | "anchor" | "manual"} TranscriptPinCategory */

/**
 * 双模式窗口状态枚举。
 * @type {{ readonly LIVE_TAIL: "live-tail", readonly DETACHED: "detached-window" }}
 */
export const WINDOW_MODES = Object.freeze({
  LIVE_TAIL: "live-tail",
  DETACHED: "detached-window",
});

/** 短会话阈值：总轮次 <= 该值时全量渲染、零 spacer 开销。 */
export const DEFAULT_MIN_WINDOW_TURNS = 18;
/** 单帧连续可见窗口轮次软上限（Pinned 轮次不受此上限裁剪）。 */
export const DEFAULT_MAX_RENDER_TURNS = 80;
/** 未实测轮次的默认估算高度（px）。 */
export const DEFAULT_ESTIMATED_TURN_HEIGHT = 240;
/** 高度测量缓存 LRU 上限，避免长会话或频繁切换引起内存无限增长。 */
export const DEFAULT_MAX_HEIGHT_CACHE_SIZE = 2000;
/** 默认上下缓冲区倍率（1.5 倍视口高度）。 */
export const DEFAULT_OVERSCAN_MULTIPLIER = 1.5;
/** OPT-012 导航条默认稳定分组大小。 */
export const DEFAULT_NAV_GROUP_SIZE = 64;

/**
 * 从消息分段数组提取全部文本段并以换行拼接。
 *
 * @param {unknown} parts
 * @returns {string}
 */
export function textFromParts(parts?: any): any {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((part: any) => part && part.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

/**
 * @typedef {Object} WindowedTranscriptOptions
 * @property {TranscriptWindowMode} [mode]
 * @property {number} [estimatedTurnHeight]
 * @property {number} [maxHeightCacheSize]
 * @property {number} [minWindowTurns]
 * @property {number} [maxRenderTurns]
 * @property {number} [overscanMultiplier]
 */

/**
 * @typedef {Object} DetachedWindowParams
 * @property {string | null} [anchorTurnId]
 * @property {number | null} [anchorTurnSeq]
 * @property {string | null} [olderCursor]
 * @property {boolean} [hasOlder]
 * @property {boolean} [hasNewer]
 * @property {number | null} [totalTurns]
 */

/**
 * @typedef {Object} VisibleWindowSegmentSpacer
 * @property {"spacer"} type
 * @property {number} heightPx
 * @property {number} omittedCount
 * @property {number} startIdx
 * @property {number} endIdx
 */

/**
 * @typedef {Object} VisibleWindowSegmentTurns
 * @property {"turns"} type
 * @property {number} startIdx
 * @property {number} endIdx
 * @property {unknown[]} turns
 */

/** @typedef {VisibleWindowSegmentSpacer | VisibleWindowSegmentTurns} VisibleWindowSegment */

/**
 * @typedef {Object} VisibleWindowParams
 * @property {readonly unknown[]} turns
 * @property {number} [viewportTop]
 * @property {number} [viewportHeight]
 * @property {number | null} [overscanPx]
 * @property {number} [minWindowTurns]
 * @property {number} [maxRenderTurns]
 * @property {Array<string> | Set<string> | null} [pinnedTurnIds]
 * @property {((turn: unknown, index: number) => string) | null} [turnIdOf]
 */

/**
 * @typedef {Object} VisibleWindowResult
 * @property {boolean} virtualized
 * @property {TranscriptWindowMode} mode
 * @property {number} totalTurns
 * @property {number} startIdx
 * @property {number} endIdx
 * @property {number} topGapPx
 * @property {number} bottomGapPx
 * @property {number} renderedHeightPx
 * @property {number} totalHeightPx
 * @property {string[]} visibleTurnIds
 * @property {string[]} windowTurnIds
 * @property {string[]} pinnedRetainedIds
 * @property {unknown[]} renderedTurns
 * @property {number} omittedBefore
 * @property {number} omittedAfter
 * @property {VisibleWindowSegment[]} segments
 */

/**
 * @typedef {Object} NavigationEntryLike
 * @property {string} [turnId]
 * @property {string} [id]
 * @property {number} [turnSeq]
 */

/**
 * @typedef {Object} NavigationEntryGroup
 * @property {string} key
 * @property {number} groupIndex
 * @property {number} startIndex
 * @property {number} endIndex
 * @property {number} startOrdinal
 * @property {number} endOrdinal
 * @property {number} count
 * @property {string | null} firstTurnId
 * @property {string | null} lastTurnId
 * @property {number | null} firstTurnSeq
 * @property {number | null} lastTurnSeq
 * @property {string} label
 * @property {readonly unknown[]} entries
 */

/**
 * @typedef {Object} SelectionLike
 * @property {boolean} [isCollapsed]
 * @property {unknown} [anchorNode]
 * @property {number} [anchorOffset]
 * @property {unknown} [focusNode]
 * @property {number} [focusOffset]
 * @property {number} [rangeCount]
 * @property {((index: number) => { startContainer?: unknown, startOffset?: number, endContainer?: unknown, endOffset?: number } | null)} [getRangeAt]
 */

/**
 * 默认提取轮次唯一 ID（兼容扁平 Turn 与 StoredTurn）。
 *
 * @param {unknown} turn
 * @param {number} index
 * @returns {string}
 */
function defaultTurnIdOf(turn?: any, index?: any): any {
  if (turn && typeof turn === "object") {
    const record = /** @type {{ id?: unknown, turnId?: unknown, payload?: { id?: unknown } }} */ (turn);
    if (typeof record.id === "string" && record.id) return record.id;
    if (typeof record.turnId === "string" && record.turnId) return record.turnId;
    if (record.payload && typeof record.payload === "object" && typeof record.payload.id === "string" && record.payload.id) {
      return record.payload.id;
    }
  }
  return `__idx:${index}`;
}

/**
 * 规范化正有限数，否则回退默认值。
 *
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveNumber(value?: any, fallback?: any): any {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * 规范化非负整数，否则回退默认值。
 *
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeNonNegativeInt(value?: any, fallback?: any): any {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 规范化正整数，否则回退默认值。
 *
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveInt(value?: any, fallback?: any): any {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * 二分查找首个满足 `offsets[i + 1] > targetY` 的轮次下标。
 *
 * @param {Float64Array} offsets 长度为 count + 1 的递增前缀和数组
 * @param {number} count
 * @param {number} targetY
 * @returns {number}
 */
function lowerBoundTurnByBottom(offsets?: any, count?: any, targetY?: any): any {
  let lo: any = 0;
  let hi: any = count - 1;
  let ans: any = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] > targetY) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * 二分查找最后一个满足 `offsets[i] < targetY` 的轮次下标。
 *
 * @param {Float64Array} offsets 长度为 count + 1 的递增前缀和数组
 * @param {number} count
 * @param {number} targetY
 * @returns {number}
 */
function upperBoundTurnByTop(offsets?: any, count?: any, targetY?: any): any {
  let lo: any = 0;
  let hi: any = count - 1;
  let ans: any = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid] < targetY) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * 根据升序渲染下标列表构造精确交替的 spacer / turns 分段列表。
 *
 * @param {readonly unknown[]} list
 * @param {Float64Array} offsets
 * @param {number[]} renderedIndices
 * @returns {VisibleWindowSegment[]}
 */
function buildWindowSegments(list?: any, offsets?: any, renderedIndices?: any): any {
  const count: any = list.length;
  if (!count) return [];
  if (!renderedIndices.length) {
    return [
      {
        type: "spacer",
        heightPx: offsets[count],
        omittedCount: count,
        startIdx: 0,
        endIdx: count - 1,
      },
    ];
  }
  /** @type {VisibleWindowSegment[]} */
  const segments: any = [];
  let cursor: any = 0;
  let runStart: any = -1;
  let runEnd: any = -1;

  const flushRun = () => {
    if (runStart < 0) return;
    segments.push({
      type: "turns",
      startIdx: runStart,
      endIdx: runEnd,
      turns: list.slice(runStart, runEnd + 1),
    });
    runStart = -1;
    runEnd = -1;
  };

  for (const idx of renderedIndices) {
    if (idx > cursor) {
      flushRun();
      segments.push({
        type: "spacer",
        heightPx: offsets[idx] - offsets[cursor],
        omittedCount: idx - cursor,
        startIdx: cursor,
        endIdx: idx - 1,
      });
    }
    if (runStart < 0) {
      runStart = idx;
      runEnd = idx;
    } else if (idx === runEnd + 1) {
      runEnd = idx;
    } else {
      flushRun();
      runStart = idx;
      runEnd = idx;
    }
    cursor = idx + 1;
  }
  flushRun();
  if (cursor < count) {
    segments.push({
      type: "spacer",
      heightPx: offsets[count] - offsets[cursor],
      omittedCount: count - cursor,
      startIdx: cursor,
      endIdx: count - 1,
    });
  }
  return segments;
}

function normalizeOlderCursor(value?: any): any {
  return typeof value === "string" && value ? value : null;
}

// 计算 LIVE_TAIL 从权威轮次列表末尾向前延伸的连续已加载区间边界游标。
export function computeContiguousTailOlderCursor(order?: any, turnsMap?: any): any {
  if (!Array.isArray(order)) return undefined;
  if (!order.length) return null;
  if (!turnsMap || typeof turnsMap.has !== "function") return undefined;
  if (!order.some((id: any) => turnsMap.has(id))) return undefined;
  let first: any = order.length;
  while (first > 0 && turnsMap.has(order[first - 1])) --first;
  return first === 0 ? null : String(first);
}

// ARCH-R11：按 LIVE_TAIL 窗口不变量收敛连续尾部、清理空洞前孤立旧轮次与事件并保留末尾实时新轮。
export function reconcileLiveTailTurns(order?: any, turnsMap?: any, { transcriptEvents = null, enforceContiguousTail = true }: any = {}): any {
  if (!Array.isArray(order) || !turnsMap || typeof turnsMap.has !== "function" || Object.isFrozen(turnsMap)) {
    return { olderCursor: undefined, totalTurns: Array.isArray(order) ? order.length : 0, prunedTurnIds: [] };
  }
  const known = new Set<any>(order);
  const beforeIds: any = enforceContiguousTail ? new Set<any>(turnsMap.keys()) : null;
  let keepFrom: any = 0;
  if (enforceContiguousTail && order.length) {
    let first: any = order.length;
    while (first > 0 && turnsMap.has(order[first - 1])) --first;
    if (first < order.length) keepFrom = first;
  }
  const keptOrderIds: any = order.slice(keepFrom).filter((id: any) => turnsMap.has(id));
  const keptKnownSet = new Set<any>(keptOrderIds);
  const originalEntries: any = [...turnsMap.entries()];
  const isAnchoredVirtual = (id: any, turn: any) =>
    Boolean(turn?.remoteConfirmedDisplay === true || (typeof id === "string" && (id.startsWith("remote-confirmed-turn:") || id.startsWith("remote-sent:"))));
  // 保持已锚定在已知轮次之间的虚拟确认轮相对位置稳定，消除 SSE order 重排与 sent-display 按锚点补插之间的首尾乒乓跳变；
  // 真实未知新轮（如刚收到 turn/started 尚未进入 order 的尾部轮次）仍固定置于末尾。
  const leadingVirtual: any = [];
  const virtualAfterKnown = new Map<any, any[]>();
  const trailingUnknown: any = [];
  let lastKeptKnownId: any = null;
  for (let idx = 0; idx < originalEntries.length; idx += 1) {
    const [id, turn] = originalEntries[idx];
    if (keptKnownSet.has(id)) {
      lastKeptKnownId = id;
      continue;
    }
    if (known.has(id)) continue;
    const hasLaterKeptKnown = originalEntries.slice(idx + 1).some(([laterId]: any) => keptKnownSet.has(laterId));
    if (isAnchoredVirtual(id, turn) && hasLaterKeptKnown) {
      if (lastKeptKnownId !== null) {
        const bucket = virtualAfterKnown.get(lastKeptKnownId) ?? [];
        bucket.push([id, turn]);
        virtualAfterKnown.set(lastKeptKnownId, bucket);
      } else if (keepFrom === 0) {
        leadingVirtual.push([id, turn]);
      } else {
        trailingUnknown.push([id, turn]);
      }
    } else {
      trailingUnknown.push([id, turn]);
    }
  }
  const entries: any = [...leadingVirtual];
  for (const id of keptOrderIds) {
    entries.push([id, turnsMap.get(id)]);
    const anchored = virtualAfterKnown.get(id);
    if (anchored) entries.push(...anchored);
  }
  entries.push(...trailingUnknown);
  turnsMap.clear();
  for (const [id, turn] of entries) turnsMap.set(id, turn);
  const prunedTurnIds: any = [];
  if (beforeIds) {
    for (const prevId of beforeIds) {
      if (turnsMap.has(prevId)) continue;
      prunedTurnIds.push(prevId);
      if (transcriptEvents && typeof transcriptEvents.entries === "function") {
        for (const [key, event] of transcriptEvents) {
          if (event?.turnId === prevId) transcriptEvents.delete(key);
        }
      }
    }
  }
  return {
    olderCursor: computeContiguousTailOlderCursor(order, turnsMap),
    totalTurns: order.length,
    prunedTurnIds,
  };
}

/**
 * 创建窗口化转录双模式控制器。
 *
 * @param {WindowedTranscriptOptions} [options]
 */
export function createWindowedTranscriptController(options: any = {}): any {
  const opts: any = options && typeof options === "object" ? options : {};
  const initialEstimatedTurnHeight: any = normalizePositiveNumber(opts.estimatedTurnHeight, DEFAULT_ESTIMATED_TURN_HEIGHT);
  let estimatedTurnHeight: any = initialEstimatedTurnHeight;
  const maxHeightCacheSize: any = normalizePositiveInt(opts.maxHeightCacheSize, DEFAULT_MAX_HEIGHT_CACHE_SIZE);
  const defaultMinWindowTurns: any = normalizeNonNegativeInt(opts.minWindowTurns, DEFAULT_MIN_WINDOW_TURNS);
  const defaultMaxRenderTurns: any = normalizePositiveInt(opts.maxRenderTurns, DEFAULT_MAX_RENDER_TURNS);
  const overscanMultiplier: any =
    typeof opts.overscanMultiplier === "number" && Number.isFinite(opts.overscanMultiplier) && opts.overscanMultiplier >= 0
      ? opts.overscanMultiplier
      : DEFAULT_OVERSCAN_MULTIPLIER;

  /** @type {TranscriptWindowMode} */
  let mode: any = opts.mode === WINDOW_MODES.DETACHED ? WINDOW_MODES.DETACHED : WINDOW_MODES.LIVE_TAIL;
  /** @type {string | null} */
  let anchorTurnId: any = null;
  /** @type {number | null} */
  let anchorTurnSeq: any = null;
  /** @type {string | null} */
  let olderCursor: any = null;
  let hasOlder: any = false;
  let hasNewer: any = false;
  let totalTurns: any = 0;

  /** @type {Map<string, number>} */
  const heightByTurnId = new Map<any, any>();
  /** @type {Set<string>} */
  const pinnedTurnIds = new Set<any>();
  /** @type {Map<string, Set<string>>} */
  const pinsByCategory = new Map<any, any>();

  /**
   * 检查某 turnId 是否被指定分类外的其他分类钉住。
   *
   * @param {string} id
   * @param {string | null} ignoreCategory
   * @returns {boolean}
   */
  function isPinnedInOtherCategory(id?: any, ignoreCategory?: any): any {
    for (const [cat, set] of pinsByCategory) {
      if (cat === ignoreCategory) continue;
      if (set.has(id)) return true;
    }
    return false;
  }

  /**
   * 替换指定分类下的 Pin 轮次集合，并增量同步至聚合 `pinnedTurnIds`。
   *
   * @param {TranscriptPinCategory | string} category
   * @param {Array<string> | Set<string> | null | undefined} ids
   * @returns {Set<string>}
   */
  function setPinnedTurns(category?: any, ids?: any): any {
    const cat: any = typeof category === "string" && category ? category : "manual";
    const prev: any = pinsByCategory.get(cat) || new Set<any>();
    const next = new Set<any>();
    if (ids) {
      for (const raw of ids) {
        if (typeof raw === "string" && raw) next.add(raw);
      }
    }
    for (const id of prev) {
      if (!next.has(id) && !isPinnedInOtherCategory(id, cat)) {
        pinnedTurnIds.delete(id);
      }
    }
    for (const id of next) {
      pinnedTurnIds.add(id);
    }
    if (next.size > 0) pinsByCategory.set(cat, next);
    else pinsByCategory.delete(cat);
    return new Set<any>(pinnedTurnIds);
  }

  /**
   * 将单个轮次加入指定分类的 Pin 集合。
   *
   * @param {string} turnId
   * @param {TranscriptPinCategory | string} [category]
   */
  function pinTurn(turnId?: any, category: any = "manual"): any {
    if (typeof turnId !== "string" || !turnId) return;
    const cat: any = typeof category === "string" && category ? category : "manual";
    let set: any = pinsByCategory.get(cat);
    if (!set) {
      set = new Set<any>();
      pinsByCategory.set(cat, set);
    }
    set.add(turnId);
    pinnedTurnIds.add(turnId);
  }

  /**
   * 解除轮次 Pin（指定 category 时仅解除该分类，未指定时解除全部分类及直写 Pin）。
   *
   * @param {string} turnId
   * @param {TranscriptPinCategory | string | null} [category]
   */
  function unpinTurn(turnId?: any, category: any = null): any {
    if (typeof turnId !== "string" || !turnId) return;
    if (typeof category === "string" && category) {
      const set: any = pinsByCategory.get(category);
      if (set) {
        set.delete(turnId);
        if (set.size === 0) pinsByCategory.delete(category);
      }
      if (!isPinnedInOtherCategory(turnId, category)) {
        pinnedTurnIds.delete(turnId);
      }
      return;
    }
    for (const [cat, set] of pinsByCategory) {
      set.delete(turnId);
      if (set.size === 0) pinsByCategory.delete(cat);
    }
    pinnedTurnIds.delete(turnId);
  }

  /**
   * 清理指定分类或全部 Pin 轮次。
   *
   * @param {TranscriptPinCategory | string | null} [category]
   */
  function clearPinnedTurns(category: any = null): any {
    if (typeof category === "string" && category) {
      setPinnedTurns(category, null);
      return;
    }
    pinsByCategory.clear();
    pinnedTurnIds.clear();
  }

  /**
   * 记录单轮实测高度并维护 LRU 顺序与上限淘汰。
   *
   * @param {string} turnId
   * @param {number} heightPx
   * @returns {boolean}
   */
  function setMeasuredHeight(turnId?: any, heightPx?: any): any {
    if (typeof turnId !== "string" || !turnId) return false;
    if (typeof heightPx !== "number" || !Number.isFinite(heightPx) || heightPx <= 0) return false;
    if (heightByTurnId.has(turnId)) {
      heightByTurnId.delete(turnId);
    }
    heightByTurnId.set(turnId, heightPx);
    while (heightByTurnId.size > maxHeightCacheSize) {
      const oldestKey: any = heightByTurnId.keys().next().value;
      if (oldestKey === undefined) break;
      heightByTurnId.delete(oldestKey);
    }
    return true;
  }

  /**
   * 批量写入轮次实测高度。
   *
   * @param {Map<string, number> | Array<[string, number]> | { [key: string]: number } | null | undefined} entries
   * @returns {number} 实际写入的合法条目数
   */
  function recordMeasuredHeights(entries?: any): any {
    if (!entries) return 0;
    let updated: any = 0;
    if (entries instanceof Map || typeof (/** @type {{ [Symbol.iterator]?: unknown }} */ (entries)[Symbol.iterator]) === "function") {
      for (const pair of /** @type {Array<[string, number]>} */ (entries)) {
        if (Array.isArray(pair) && pair.length >= 2 && setMeasuredHeight(pair[0], pair[1])) {
          updated++;
        }
      }
      return updated;
    }
    if (typeof entries === "object") {
      for (const [id, height] of Object.entries(entries)) {
        if (setMeasuredHeight(id, height)) updated++;
      }
    }
    return updated;
  }

  /**
   * 依据当前已挂载轮次的实测均高动态修正未实测轮次的估算高度（钳制至 [16, 4096]），
   * 解决超高视口 + 极矮轮次场景下静态 240px 估算导致补帧过慢、顶部残留空白的问题。
   *
   * @param {number} heightPx
   * @returns {boolean}
   */
  function setEstimatedTurnHeight(heightPx?: any): any {
    if (typeof heightPx !== "number" || !Number.isFinite(heightPx) || heightPx <= 0) return false;
    const clamped: any = Math.max(16, Math.min(4096, Math.round(heightPx)));
    if (clamped === estimatedTurnHeight) return false;
    estimatedTurnHeight = clamped;
    return true;
  }

  /**
   * 读取单轮高度（命中实测返回实测值，未命中返回估算默认值）。
   *
   * @param {string} turnId
   * @returns {number}
   */
  function getTurnHeight(turnId?: any): any {
    if (typeof turnId === "string" && turnId && heightByTurnId.has(turnId)) {
      const measured: any = heightByTurnId.get(turnId);
      if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
        return measured;
      }
    }
    return estimatedTurnHeight;
  }

  function setOlderCursor(nextCursor?: any): any {
    olderCursor = normalizeOlderCursor(nextCursor);
    if (mode === WINDOW_MODES.LIVE_TAIL) hasOlder = olderCursor !== null;
    return olderCursor;
  }

  function enterDetachedWindow(params: any = {}): any {
    const input: any = params && typeof params === "object" ? params : {};
    mode = WINDOW_MODES.DETACHED;
    anchorTurnId = typeof input.anchorTurnId === "string" && input.anchorTurnId.trim() ? input.anchorTurnId.trim() : null;
    anchorTurnSeq = typeof input.anchorTurnSeq === "number" && Number.isInteger(input.anchorTurnSeq) && input.anchorTurnSeq >= 0 ? input.anchorTurnSeq : null;
    olderCursor = Object.hasOwn(input, "olderCursor") ? normalizeOlderCursor(input.olderCursor) : null;
    if (typeof input.hasOlder === "boolean") hasOlder = input.hasOlder;
    if (typeof input.hasNewer === "boolean") hasNewer = input.hasNewer;
    if (typeof input.totalTurns === "number" && Number.isInteger(input.totalTurns) && input.totalTurns >= 0) totalTurns = input.totalTurns;
    setPinnedTurns("anchor", anchorTurnId ? [anchorTurnId] : null);
  }

  function returnToLiveTail(params: any = {}): any {
    const input: any = params && typeof params === "object" ? params : {};
    mode = WINDOW_MODES.LIVE_TAIL;
    anchorTurnId = null;
    anchorTurnSeq = null;
    hasNewer = false;
    olderCursor = Object.hasOwn(input, "olderCursor") ? normalizeOlderCursor(input.olderCursor) : null;
    hasOlder = typeof input.hasOlder === "boolean" ? input.hasOlder : olderCursor !== null;
    if (typeof input.totalTurns === "number" && Number.isInteger(input.totalTurns) && input.totalTurns >= 0) totalTurns = input.totalTurns;
    else if (!Object.hasOwn(input, "totalTurns") || input.totalTurns === null) totalTurns = 0;
    setPinnedTurns("anchor", null);
  }

  function updateWindowMeta(patch: any = {}): any {
    const input: any = patch && typeof patch === "object" ? patch : {};
    if (Object.hasOwn(input, "olderCursor")) {
      olderCursor = normalizeOlderCursor(input.olderCursor);
      if (mode === WINDOW_MODES.LIVE_TAIL && !Object.hasOwn(input, "hasOlder")) hasOlder = olderCursor !== null;
    }
    if (typeof input.hasOlder === "boolean") hasOlder = input.hasOlder;
    if (typeof input.hasNewer === "boolean") hasNewer = mode === WINDOW_MODES.DETACHED ? input.hasNewer : false;
    if (typeof input.totalTurns === "number" && Number.isInteger(input.totalTurns) && input.totalTurns >= 0) totalTurns = input.totalTurns;
    else if (Object.hasOwn(input, "totalTurns") && input.totalTurns === null) totalTurns = 0;
    if (Object.hasOwn(input, "anchorTurnId")) {
      anchorTurnId = typeof input.anchorTurnId === "string" && input.anchorTurnId.trim() ? input.anchorTurnId.trim() : null;
      setPinnedTurns("anchor", mode === WINDOW_MODES.DETACHED && anchorTurnId ? [anchorTurnId] : null);
    }
    if (Object.hasOwn(input, "anchorTurnSeq")) {
      anchorTurnSeq = typeof input.anchorTurnSeq === "number" && Number.isInteger(input.anchorTurnSeq) && input.anchorTurnSeq >= 0 ? input.anchorTurnSeq : null;
    }
  }

  // LIVE_TAIL 统一连续尾收敛与游标对齐；DETACHED 仅同步总轮数。
  function reconcileLiveTail(order?: any, turnsMap?: any, { transcriptEvents = null, enforceContiguousTail = true, syncOlderCursor = true }: any = {}): any {
    if (!Array.isArray(order)) return { applied: false, mode, olderCursor, totalTurns, prunedTurnIds: [] };
    totalTurns = order.length;
    if (mode !== WINDOW_MODES.LIVE_TAIL) return { applied: false, mode, olderCursor, totalTurns, prunedTurnIds: [] };
    const reconciled: any = reconcileLiveTailTurns(order, turnsMap, { transcriptEvents, enforceContiguousTail });
    if (syncOlderCursor && reconciled.olderCursor !== undefined) setOlderCursor(reconciled.olderCursor);
    return { applied: true, mode, ...reconciled };
  }

  /**
   * 计算当前视口下的精确可见窗口切片、Pinned 保活轮次及上下 spacer 高度。
   *
   * @param {VisibleWindowParams} params
   * @returns {VisibleWindowResult}
   */
  function computeVisibleWindow(params?: any): any {
    const input: any = params && typeof params === "object" ? params : { turns: [] };
    const list: any = Array.isArray(input.turns) ? input.turns : [];
    const count: any = list.length;
    const turnIdOf: any = typeof input.turnIdOf === "function" ? input.turnIdOf : defaultTurnIdOf;
    const minWindowTurns: any = normalizeNonNegativeInt(input.minWindowTurns, defaultMinWindowTurns);
    const maxRenderTurns: any = normalizePositiveInt(input.maxRenderTurns, defaultMaxRenderTurns);

    /** @type {string[]} */
    const ids = new Array(count);
    const heights = new Float64Array(count);
    const offsets: any = new Float64Array(count + 1);
    offsets[0] = 0;
    for (let i: any = 0; i < count; i++) {
      const id: any = String(turnIdOf(list[i], i) || `__idx:${i}`);
      ids[i] = id;
      const h: any = getTurnHeight(id);
      heights[i] = h;
      offsets[i + 1] = offsets[i] + h;
    }
    const totalHeightPx: any = offsets[count];

    // 短会话快速路径（<= minWindowTurns）：零虚拟化、零 spacer、零额外分配。
    if (count === 0 || count <= minWindowTurns) {
      return {
        virtualized: false,
        mode,
        totalTurns: count,
        startIdx: count > 0 ? 0 : -1,
        endIdx: count > 0 ? count - 1 : -1,
        topGapPx: 0,
        bottomGapPx: 0,
        renderedHeightPx: totalHeightPx,
        totalHeightPx,
        visibleTurnIds: ids,
        windowTurnIds: ids.slice(),
        pinnedRetainedIds: [],
        renderedTurns: list.slice(),
        omittedBefore: 0,
        omittedAfter: 0,
        segments: count > 0 ? [{ type: "turns", startIdx: 0, endIdx: count - 1, turns: list.slice() }] : [],
      };
    }

    const viewportHeight: any = normalizePositiveNumber(input.viewportHeight, 800);
    const rawViewportTop: any = typeof input.viewportTop === "number" && Number.isFinite(input.viewportTop) ? Math.max(0, input.viewportTop) : 0;
    const overscanPx: any =
      typeof input.overscanPx === "number" && Number.isFinite(input.overscanPx) && input.overscanPx >= 0
        ? input.overscanPx
        : Math.round(viewportHeight * overscanMultiplier);

    const clampedViewportTop: any = Math.min(rawViewportTop, Math.max(0, totalHeightPx - viewportHeight));
    const windowTop: any = Math.max(0, clampedViewportTop - overscanPx);
    const windowBottom: any = Math.min(totalHeightPx, clampedViewportTop + viewportHeight + overscanPx);

    let startIdx: any = lowerBoundTurnByBottom(offsets, count, windowTop);
    let endIdx: any = upperBoundTurnByTop(offsets, count, windowBottom);
    if (endIdx < startIdx) endIdx = startIdx;

    // 防止极大视口或极矮轮次导致单帧渲染失控：围绕当前视口中心对称裁剪至 maxRenderTurns。
    if (endIdx - startIdx + 1 > maxRenderTurns) {
      const centerY: any = Math.min(totalHeightPx, clampedViewportTop + viewportHeight / 2);
      const centerIdx: any = lowerBoundTurnByBottom(offsets, count, centerY);
      const halfBefore: any = Math.floor((maxRenderTurns - 1) / 2);
      let nextStart: any = Math.max(0, centerIdx - halfBefore);
      let nextEnd: any = nextStart + maxRenderTurns - 1;
      if (nextEnd >= count) {
        nextEnd = count - 1;
        nextStart = Math.max(0, nextEnd - maxRenderTurns + 1);
      }
      startIdx = nextStart;
      endIdx = nextEnd;
    }

    // 合并控制器活跃 Pin 集合、调用方附加 Pin 与分离模式锚点轮次。
    const effectivePins = new Set<any>(pinnedTurnIds);
    if (mode === WINDOW_MODES.DETACHED && anchorTurnId) {
      effectivePins.add(anchorTurnId);
    }
    if (input.pinnedTurnIds) {
      for (const raw of input.pinnedTurnIds) {
        if (typeof raw === "string" && raw) effectivePins.add(raw);
      }
    }

    /** @type {number[]} */
    const pinnedBeforeIndices: any = [];
    /** @type {number[]} */
    const pinnedAfterIndices: any = [];
    /** @type {string[]} */
    const pinnedRetainedIds: any = [];
    let pinnedBeforeHeightPx: any = 0;
    let pinnedAfterHeightPx: any = 0;

    if (effectivePins.size > 0) {
      for (let i: any = 0; i < startIdx; i++) {
        if (effectivePins.has(ids[i])) {
          pinnedBeforeIndices.push(i);
          pinnedRetainedIds.push(ids[i]);
          pinnedBeforeHeightPx += heights[i];
        }
      }
      for (let i: any = endIdx + 1; i < count; i++) {
        if (effectivePins.has(ids[i])) {
          pinnedAfterIndices.push(i);
          pinnedRetainedIds.push(ids[i]);
          pinnedAfterHeightPx += heights[i];
        }
      }
    }

    /** @type {number[]} */
    const renderedIndices: any = [];
    for (const i of pinnedBeforeIndices) renderedIndices.push(i);
    for (let i: any = startIdx; i <= endIdx; i++) renderedIndices.push(i);
    for (const i of pinnedAfterIndices) renderedIndices.push(i);

    const renderedTurns = new Array(renderedIndices.length);
    const visibleTurnIds = new Array(renderedIndices.length);
    let renderedHeightPx: any = 0;
    for (let k: any = 0; k < renderedIndices.length; k++) {
      const idx: any = renderedIndices[k];
      renderedTurns[k] = list[idx];
      visibleTurnIds[k] = ids[idx];
      renderedHeightPx += heights[idx];
    }

    const windowTurnIds: any = ids.slice(startIdx, endIdx + 1);
    const omittedBefore = startIdx - pinnedBeforeIndices.length;
    const omittedAfter = count - 1 - endIdx - pinnedAfterIndices.length;
    const topGapPx: any = Math.max(0, offsets[startIdx] - pinnedBeforeHeightPx);
    const bottomGapPx: any = Math.max(0, totalHeightPx - offsets[endIdx + 1] - pinnedAfterHeightPx);
    const segments: any = buildWindowSegments(list, offsets, renderedIndices);

    return {
      virtualized: true,
      mode,
      totalTurns: count,
      startIdx,
      endIdx,
      topGapPx,
      bottomGapPx,
      renderedHeightPx,
      totalHeightPx,
      visibleTurnIds,
      windowTurnIds,
      pinnedRetainedIds,
      renderedTurns,
      omittedBefore,
      omittedAfter,
      segments,
    };
  }

  /**
   * 估算目标轮次在当前列表中的顶部纵向偏移（px），用于跳定位前预对齐视口窗口。
   * 未找到目标轮次时返回 `-1`。
   *
   * @param {readonly unknown[]} turns
   * @param {string} targetTurnId
   * @param {((turn: unknown, index: number) => string) | null} [turnIdOf]
   * @returns {number}
   */
  function estimateTurnOffset(turns?: any, targetTurnId?: any, turnIdOf: any = null): any {
    if (!Array.isArray(turns) || typeof targetTurnId !== "string" || !targetTurnId) return -1;
    const resolveId: any = typeof turnIdOf === "function" ? turnIdOf : defaultTurnIdOf;
    let offset: any = 0;
    for (let i: any = 0; i < turns.length; i++) {
      const id: any = String(resolveId(turns[i], i) || `__idx:${i}`);
      if (id === targetTurnId) return offset;
      offset += getTurnHeight(id);
    }
    return -1;
  }

  /**
   * 重置控制器状态（用于切换会话或彻底重置）。
   */
  function reset(): any {
    mode = WINDOW_MODES.LIVE_TAIL;
    anchorTurnId = null;
    anchorTurnSeq = null;
    olderCursor = null;
    hasOlder = false;
    hasNewer = false;
    totalTurns = 0;
    estimatedTurnHeight = initialEstimatedTurnHeight;
    heightByTurnId.clear();
    pinsByCategory.clear();
    pinnedTurnIds.clear();
  }

  return {
    get mode() {
      return mode;
    },
    get anchorTurnId() {
      return anchorTurnId;
    },
    get anchorTurnSeq() {
      return anchorTurnSeq;
    },
    get olderCursor() {
      return olderCursor;
    },
    get hasOlder() {
      return hasOlder;
    },
    get hasNewer() {
      return hasNewer;
    },
    get totalTurns() {
      return totalTurns;
    },
    get estimatedTurnHeight() {
      return estimatedTurnHeight;
    },
    get maxHeightCacheSize() {
      return maxHeightCacheSize;
    },
    get minWindowTurns() {
      return defaultMinWindowTurns;
    },
    get maxRenderTurns() {
      return defaultMaxRenderTurns;
    },
    heightByTurnId,
    pinnedTurnIds,
    isDetached: () => mode === WINDOW_MODES.DETACHED,
    isLiveTail: () => mode === WINDOW_MODES.LIVE_TAIL,
    setOlderCursor,
    enterDetachedWindow,
    returnToLiveTail,
    updateWindowMeta,
    reconcileLiveTail,
    setMeasuredHeight,
    recordTurnHeight: setMeasuredHeight,
    recordMeasuredHeights,
    setEstimatedTurnHeight,
    getTurnHeight,
    estimateTurnOffset,
    deleteMeasuredHeight: /** @param {string} turnId */ (turnId: any) => heightByTurnId.delete(turnId),
    clearMeasuredHeights: () => heightByTurnId.clear(),
    setPinnedTurns,
    setPinnedTurnIds: setPinnedTurns,
    pinTurn,
    unpinTurn,
    clearPinnedTurns,
    getPinnedTurnIds: () => new Set<any>(pinnedTurnIds),
    computeVisibleWindow,
    reset,
    getSnapshot: () => ({
      mode,
      anchorTurnId,
      anchorTurnSeq,
      olderCursor,
      hasOlder,
      hasNewer,
      totalTurns,
      minWindowTurns: defaultMinWindowTurns,
      heightCacheSize: heightByTurnId.size,
      pinnedTurnIds: [...pinnedTurnIds],
    }),
  };
}

/**
 * 计算贴底坐标系中的距底距离（px），用于在流式增高或窗口重排时稳定锚定底部视口。
 *
 * @param {number} scrollHeight
 * @param {number} scrollTop
 * @param {number} clientHeight
 * @returns {number}
 */
export function computeDistanceFromBottomPx(scrollHeight?: any, scrollTop?: any, clientHeight?: any): any {
  const sh: any = typeof scrollHeight === "number" && Number.isFinite(scrollHeight) ? scrollHeight : 0;
  const st: any = typeof scrollTop === "number" && Number.isFinite(scrollTop) ? scrollTop : 0;
  const ch: any = typeof clientHeight === "number" && Number.isFinite(clientHeight) ? clientHeight : 0;
  return Math.max(0, sh - st - ch);
}

/**
 * 由距底距离还原 `scrollTop`（自动钳位到合法 `[0, maxScrollTop]` 区间）。
 *
 * @param {number} scrollHeight
 * @param {number} clientHeight
 * @param {number} distanceFromBottomPx
 * @returns {number}
 */
export function restoreScrollTopFromBottom(scrollHeight?: any, clientHeight?: any, distanceFromBottomPx?: any): any {
  const sh: any = typeof scrollHeight === "number" && Number.isFinite(scrollHeight) ? scrollHeight : 0;
  const ch: any = typeof clientHeight === "number" && Number.isFinite(clientHeight) ? clientHeight : 0;
  const dist: any = typeof distanceFromBottomPx === "number" && Number.isFinite(distanceFromBottomPx) ? Math.max(0, distanceFromBottomPx) : 0;
  const maxScrollTop: any = Math.max(0, sh - ch);
  return Math.max(0, Math.min(maxScrollTop, sh - ch - dist));
}

/**
 * 提取导航目录项的稳定锚点标识。
 *
 * @param {unknown} entry
 * @param {number} fallbackIndex
 * @returns {{ turnId: string | null, turnSeq: number | null, anchorKey: string }}
 */
function navigationEntryAnchor(entry?: any, fallbackIndex?: any): any {
  if (entry && typeof entry === "object") {
    const item = /** @type {NavigationEntryLike} */ (entry);
    const turnId: any =
      typeof item.turnId === "string" && item.turnId.trim() ? item.turnId.trim() : typeof item.id === "string" && item.id.trim() ? item.id.trim() : null;
    const turnSeq: any = typeof item.turnSeq === "number" && Number.isInteger(item.turnSeq) && item.turnSeq >= 0 ? item.turnSeq : null;
    const anchorKey: any = turnId || (turnSeq !== null ? `seq:${turnSeq}` : `idx:${fallbackIndex}`);
    return { turnId, turnSeq, anchorKey };
  }
  return { turnId: null, turnSeq: null, anchorKey: `idx:${fallbackIndex}` };
}

/**
 * 判断两个分组的切片条目是否完全等价（用于增量追加时直接复用旧分组引用防抖动）。
 *
 * @param {readonly unknown[]} prevEntries
 * @param {readonly unknown[]} nextEntries
 * @param {number} startIndex
 * @returns {boolean}
 */
function areNavigationEntrySlicesEqual(prevEntries?: any, nextEntries?: any, startIndex?: any): any {
  if (!Array.isArray(prevEntries) || prevEntries.length !== nextEntries.length) return false;
  for (let i: any = 0; i < nextEntries.length; i++) {
    const prev: any = prevEntries[i];
    const next: any = nextEntries[i];
    if (prev === next) continue;
    const a: any = navigationEntryAnchor(prev, startIndex + i);
    const b: any = navigationEntryAnchor(next, startIndex + i);
    if (a.anchorKey !== b.anchorKey || a.turnId !== b.turnId || a.turnSeq !== b.turnSeq) return false;
    const prevObj: any = prev && typeof prev === "object" ? prev : null;
    const nextObj: any = next && typeof next === "object" ? next : null;
    if (Boolean(prevObj?.loaded) !== Boolean(nextObj?.loaded)) return false;
    if ((prevObj?.itemId ?? null) !== (nextObj?.itemId ?? null)) return false;
    if ((prevObj?.userPreview ?? "") !== (nextObj?.userPreview ?? "")) return false;
  }
  return true;
}

/**
 * OPT-012 万级会话导航条稳定密度分组器（默认每 64 项一组）：
 * - 以 `(groupIndex, 首项锚点)` 生成稳定 `key`，尾部增量追加时既有分组 key 永不漂移；
 * - 传入 `prevGroups` 时，对内容与起止未变的分组直接复用原对象引用，避免大规模 DOM 抖动。
 *
 * @param {readonly unknown[]} entries
 * @param {{ groupSize?: number, prevGroups?: readonly NavigationEntryGroup[] }} [options]
 * @returns {NavigationEntryGroup[]}
 */
export function groupNavigationEntries(entries?: any, options: any = {}): any {
  const list: any = Array.isArray(entries) ? entries : [];
  if (!list.length) return [];
  const opts: any = options && typeof options === "object" ? options : {};
  const groupSize: any = normalizePositiveInt(opts.groupSize, DEFAULT_NAV_GROUP_SIZE);
  const prevGroups: any = Array.isArray(opts.prevGroups) ? opts.prevGroups : [];

  /** @type {Map<string, NavigationEntryGroup>} */
  const prevByKey = new Map<any, any>();
  for (const prev of prevGroups) {
    if (prev && typeof prev === "object" && typeof prev.key === "string" && prev.key) {
      prevByKey.set(prev.key, prev);
    }
  }

  /** @type {NavigationEntryGroup[]} */
  const groups: any = [];
  const totalGroups: any = Math.ceil(list.length / groupSize);
  for (let groupIndex: any = 0; groupIndex < totalGroups; groupIndex++) {
    const startIndex = groupIndex * groupSize;
    const endIndex: any = Math.min(list.length - 1, startIndex + groupSize - 1);
    const slice: any = list.slice(startIndex, endIndex + 1);
    const first: any = navigationEntryAnchor(slice[0], startIndex);
    const last: any = navigationEntryAnchor(slice[slice.length - 1], endIndex);
    const key = `nav-group:${groupIndex}:${first.anchorKey}`;
    const startOrdinal = startIndex + 1;
    const endOrdinal = endIndex + 1;
    const label: any = startOrdinal === endOrdinal ? String(startOrdinal) : `${startOrdinal}–${endOrdinal}`;

    const prev: any = prevByKey.get(key);
    if (
      prev &&
      prev.groupIndex === groupIndex &&
      prev.startIndex === startIndex &&
      prev.endIndex === endIndex &&
      prev.count === slice.length &&
      prev.firstTurnId === first.turnId &&
      prev.lastTurnId === last.turnId &&
      prev.firstTurnSeq === first.turnSeq &&
      prev.lastTurnSeq === last.turnSeq &&
      prev.label === label &&
      areNavigationEntrySlicesEqual(prev.entries, slice, startIndex)
    ) {
      groups.push(prev);
      continue;
    }

    groups.push({
      key,
      groupIndex,
      startIndex,
      endIndex,
      startOrdinal,
      endOrdinal,
      count: slice.length,
      firstTurnId: first.turnId,
      lastTurnId: last.turnId,
      firstTurnSeq: first.turnSeq,
      lastTurnSeq: last.turnSeq,
      label,
      entries: slice,
    });
  }
  return groups;
}

/**
 * 读取元素节点上的 `data-turn-id` 属性（零 DOM 全局依赖，兼容测试轻量节点桩）。
 *
 * @param {unknown} node
 * @returns {string}
 */
function readTurnIdFromElement(node?: any): any {
  if (!node || typeof node !== "object") return "";
  const el = /** @type {{ dataset?: { turnId?: unknown }, getAttribute?: (name: string) => unknown }} */ (node);
  if (el.dataset && typeof el.dataset.turnId === "string" && el.dataset.turnId) {
    return el.dataset.turnId;
  }
  if (typeof el.getAttribute === "function") {
    const attr: any = el.getAttribute("data-turn-id");
    if (typeof attr === "string" && attr) return attr;
  }
  return "";
}

/**
 * 判断 `node` 是否位于 `containerEl` 子树内（包含 `node === containerEl`）。
 *
 * @param {unknown} node
 * @param {unknown} containerEl
 * @returns {boolean}
 */
function isNodeWithinContainer(node?: any, containerEl?: any): any {
  if (!node || !containerEl) return false;
  if (node === containerEl) return true;
  const container = /** @type {{ contains?: (target: unknown) => boolean }} */ (containerEl);
  if (typeof container.contains === "function") {
    try {
      return Boolean(container.contains(node));
    } catch {
      // 轻量测试节点桩可能仅支持 parentNode 链，回退手动向上遍历。
    }
  }
  let cursor: any = /** @type {{ parentElement?: unknown, parentNode?: unknown } | null} */ (node);
  let guard: any = 0;
  while (cursor && guard < 2048) {
    if (cursor === containerEl) return true;
    cursor = /** @type {{ parentElement?: unknown, parentNode?: unknown } | null} */ (cursor.parentElement ?? cursor.parentNode ?? null);
    guard++;
  }
  return false;
}

/**
 * 从容器内按文档顺序枚举全部 `[data-turn-id]` 轮次节点。
 *
 * @param {unknown} containerEl
 * @returns {Array<{ node: unknown, turnId: string }>}
 */
function listContainerTurnElements(containerEl?: any): any {
  if (!containerEl || typeof containerEl !== "object") return [];
  const container = /** @type {{ querySelectorAll?: (selector: string) => Array<unknown>, children?: Array<unknown>, childNodes?: Array<unknown> }} */ (
    containerEl
  );
  /** @type {Array<{ node: unknown, turnId: string }>} */
  const list: any = [];
  if (typeof container.querySelectorAll === "function") {
    for (const el of container.querySelectorAll("[data-turn-id]")) {
      const turnId: any = readTurnIdFromElement(el);
      if (turnId) list.push({ node: el, turnId });
    }
    return list;
  }
  const children: any = container.children || container.childNodes;
  if (children) {
    for (const child of children) {
      const turnId: any = readTurnIdFromElement(child);
      if (turnId) list.push({ node: child, turnId });
    }
  }
  return list;
}

/**
 * 从选区端点（含文本节点或容器偏移）向上查找最近的 `[data-turn-id]` 轮次节点。
 *
 * @param {unknown} node
 * @param {number | undefined} offset
 * @param {unknown} containerEl
 * @returns {{ node: unknown, turnId: string } | null}
 */
function resolveTurnElementFromEndpoint(node?: any, offset?: any, containerEl?: any): any {
  if (!node || typeof node !== "object") return null;
  if (containerEl && !isNodeWithinContainer(node, containerEl)) return null;

  // 若端点本身正好落在 containerEl 上（例如全选或拖至边界），按 childNodes/children 偏移定位相邻轮次节点。
  if (containerEl && node === containerEl) {
    const container = /** @type {{ childNodes?: { length: number, [index: number]: unknown }, children?: { length: number, [index: number]: unknown } }} */ (
      containerEl
    );
    const list: any = container.childNodes || container.children;
    if (list && list.length > 0 && typeof offset === "number" && Number.isInteger(offset)) {
      const idx: any = Math.max(0, Math.min(list.length - 1, offset >= list.length ? list.length - 1 : offset));
      const direct: any = readTurnIdFromElement(list[idx]);
      if (direct) return { node: list[idx], turnId: direct };
      // 若偏移落在 spacer 上，向两侧邻近兄弟查找最近轮次元素。
      for (let delta: any = 1; delta < list.length; delta++) {
        if (idx + delta < list.length) {
          const rightId: any = readTurnIdFromElement(list[idx + delta]);
          if (rightId) return { node: list[idx + delta], turnId: rightId };
        }
        if (idx - delta >= 0) {
          const leftId: any = readTurnIdFromElement(list[idx - delta]);
          if (leftId) return { node: list[idx - delta], turnId: leftId };
        }
      }
    }
    const selfId: any = readTurnIdFromElement(node);
    return selfId ? { node, turnId: selfId } : null;
  }

  let cursor: any = /** @type {{ nodeType?: number, parentElement?: unknown, parentNode?: unknown } | null} */ (node);
  if (cursor && cursor.nodeType === 3) {
    cursor = /** @type {{ nodeType?: number, parentElement?: unknown, parentNode?: unknown } | null} */ (cursor.parentElement ?? cursor.parentNode ?? null);
  }
  let guard: any = 0;
  while (cursor && guard < 2048) {
    const turnId: any = readTurnIdFromElement(cursor);
    if (turnId) {
      if (!containerEl || isNodeWithinContainer(cursor, containerEl)) {
        return { node: cursor, turnId };
      }
      return null;
    }
    if (cursor === containerEl) break;
    cursor = /** @type {{ nodeType?: number, parentElement?: unknown, parentNode?: unknown } | null} */ (cursor.parentElement ?? cursor.parentNode ?? null);
    guard++;
  }
  return null;
}

/**
 * 从活跃非折叠 `Selection` 采集所有受选区覆盖的 `[data-turn-id]` 轮次 ID 集合：
 * - 支持正向与反向跨多轮划词选区，自动覆盖起止轮次之间的全部中间轮次；
 * - 折叠光标、空选区或位于 `containerEl` 之外的选区返回空 `Set`。
 *
 * @param {SelectionLike | null | undefined} selection
 * @param {unknown} containerEl
 * @returns {Set<string>}
 */
export function collectSelectionPinnedTurnIds(selection?: any, containerEl?: any): any {
  /** @type {Set<string>} */
  const pinned = new Set<any>();
  if (!selection || typeof selection !== "object" || !containerEl) return pinned;
  if (selection.isCollapsed === true) return pinned;

  let startNode: any = selection.anchorNode ?? null;
  let startOffset: any = selection.anchorOffset;
  let endNode: any = selection.focusNode ?? null;
  let endOffset: any = selection.focusOffset;

  if ((!startNode || !endNode) && typeof selection.rangeCount === "number" && selection.rangeCount > 0 && typeof selection.getRangeAt === "function") {
    try {
      const range: any = selection.getRangeAt(0);
      if (range) {
        if (!startNode) {
          startNode = range.startContainer ?? null;
          startOffset = range.startOffset;
        }
        if (!endNode) {
          endNode = range.endContainer ?? null;
          endOffset = range.endOffset;
        }
      }
    } catch {
      // 忽略失效 Range 异常，安全返回已有结果。
    }
  }

  if (!startNode && !endNode) return pinned;

  const startTurn: any = resolveTurnElementFromEndpoint(startNode, startOffset, containerEl);
  const endTurn: any = resolveTurnElementFromEndpoint(endNode, endOffset, containerEl);

  if (!startTurn && !endTurn) return pinned;
  if (!startTurn || !endTurn || startTurn.turnId === endTurn.turnId) {
    if (startTurn) pinned.add(startTurn.turnId);
    if (endTurn) pinned.add(endTurn.turnId);
    return pinned;
  }

  const orderedTurns: any = listContainerTurnElements(containerEl);
  if (orderedTurns.length) {
    const idxA: any = orderedTurns.findIndex((item: any) => item.node === startTurn.node || item.turnId === startTurn.turnId);
    const idxB: any = orderedTurns.findIndex((item: any) => item.node === endTurn.node || item.turnId === endTurn.turnId);
    if (idxA >= 0 && idxB >= 0) {
      const lo: any = Math.min(idxA, idxB);
      const hi: any = Math.max(idxA, idxB);
      for (let i: any = lo; i <= hi; i++) {
        pinned.add(orderedTurns[i].turnId);
      }
      return pinned;
    }
  }

  pinned.add(startTurn.turnId);
  pinned.add(endTurn.turnId);
  return pinned;
}
