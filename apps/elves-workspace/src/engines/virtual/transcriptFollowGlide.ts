/**
 * 跟随最新内容时的合成层平滑上移与过程步骤收起平滑过渡（阶段 3 第 5、6 条）。
 *
 * 用户要求与设计约束（2026-12-26 确认，参见 docs/architecture/transcript-layout-and-scroll-anchor.md）：
 * 1. 滚动位置照常由唯一写入函数一次写到底，仅用合成层 WAAPI `translateY` 把画面带到位（约 0.2s），
 *    不使用定时器、逐帧追赶或时间窗口，连续增长时从当前合成层位置无缝续接；
 * 2. 列表外层必须包一层 `overflow-y: clip` 容器，否则合成层位移会撑高 `scrollHeight` 导致写底冲过头；
 * 3. 只有内容变高引起的上移才播放；正文区自身变矮（输入框换行、排队条/审批出现、开关标签页）、
 *    宽度变化、向下移动、超过一屏、切会话或开启 `prefers-reduced-motion: reduce` 时当帧直接到位不播放；
 * 4. 过程步骤自动收起时保持下方正文不动，对收起活动组及其上方已挂载行施加约 0.2s 合成层 `translateY` 过渡；
 * 5. 用户一旦开始滚动、按下正文划词、触发导航或进入推栏动画，立即取消全部过渡，不影响划词、搜索定位与行高测量。
 * 6. 每个会话画面独立实例化，禁止模块级共享状态，防止保活池多个会话互相干扰。
 */

import { readDockReservePx } from "./dockReserve";

const GLIDE_EASING = "cubic-bezier(0.25, 0.6, 0.35, 1)";
const GLIDE_DURATION_BASE = 140;
const GLIDE_DURATION_CAP = 320;
const COLLAPSE_DURATION_BASE = 150;
const COLLAPSE_DURATION_CAP = 260;
const COLLAPSE_MIN_SHRINK_PX = 40;

export interface TranscriptFollowGlideUpdateOptions {
  readonly following: boolean;
  readonly reducedMotion: boolean;
  readonly inLayoutMotion?: boolean;
  /** 用户手动点击折叠/展开活动组等非吸收变化时置 true，当帧直出不播放自动收起过渡 */
  readonly skipCollapseTransition?: boolean;
  /** 本帧由底部收缩缓冲吸收流式减高（如 4-9 P-1 多波次说明收编）时置 true，更新基线但不把缓冲回垫后的尾行上移误播为整表下滑过渡 */
  readonly skipListGlide?: boolean;
}

export interface TranscriptFollowGlide {
  readonly update: (scrollEl: HTMLElement | null, listEl: HTMLElement | null, options: TranscriptFollowGlideUpdateOptions) => void;
  readonly pause: (listEl: HTMLElement | null) => void;
  readonly isPaused: () => boolean;
  readonly releasePaused: () => number;
  readonly cancel: () => void;
  readonly reset: () => void;
}

interface RowMetric {
  readonly top: number;
  readonly height: number;
  readonly isActivity: boolean;
}

interface TailSnapshot {
  readonly key: string;
  readonly top: number;
  readonly width: number;
  readonly clientHeight: number;
  readonly dockReserve: number;
  readonly dockOverlay: string;
}

interface FrameBaseline {
  readonly time: number;
  readonly from: TailSnapshot | null;
  readonly fromRows: ReadonlyMap<string, RowMetric>;
  readonly offset: number;
  readonly collapseOffset: number;
  viewportResized: boolean;
  skipCollapseTransition: boolean;
  skipListGlide: boolean;
  collapseApplied: { readonly idx: number; readonly startY: number } | null;
}

function readRowKey(row: HTMLElement): string {
  return row.getAttribute("data-row-key") || row.getAttribute("data-row-id") || row.getAttribute("data-index") || "";
}

function isActivityRowElement(row: HTMLElement): boolean {
  const role = row.getAttribute("data-row-role");
  if (role === "activity") return true;
  if (role !== null && role !== "") return false;
  return typeof row.querySelector === "function" && row.querySelector(".activity-group") !== null;
}

function readTranslateY(el: HTMLElement): number {
  if (typeof getComputedStyle !== "function") return 0;
  const transform = getComputedStyle(el).transform;
  if (!transform || transform === "none") return 0;
  if (typeof DOMMatrixReadOnly === "function") {
    const m42 = new DOMMatrixReadOnly(transform).m42;
    return Number.isFinite(m42) ? m42 : 0;
  }
  const match = /matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*([^)]+)\)/.exec(transform);
  return match ? Number(match[1]) || 0 : 0;
}

function collectMountedRows(listEl: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  const children = listEl.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child instanceof HTMLElement && child.hasAttribute("data-index")) {
      out.push(child);
    }
  }
  return out;
}

function snapshotMountedRows(
  rows: readonly HTMLElement[],
  measureRow: (row: HTMLElement) => { readonly top: number; readonly height: number },
): Map<string, RowMetric> {
  const map = new Map<string, RowMetric>();
  for (const row of rows) {
    const key = readRowKey(row);
    if (!key) continue;
    const { top, height } = measureRow(row);
    map.set(key, {
      top,
      height,
      isActivity: isActivityRowElement(row),
    });
  }
  return map;
}

/** 识别收起活动组（下方至少还有一条正文行且高度缩减 >= 40px），返回行下标与上方总下移量 */
function detectCollapsedActivityRow(
  rows: readonly HTMLElement[],
  fromRows: ReadonlyMap<string, RowMetric>,
  nextRows: ReadonlyMap<string, RowMetric>,
  clientHeight: number,
): { readonly idx: number; readonly drop: number } | null {
  if (fromRows.size === 0 || rows.length < 2) return null;
  for (let i = rows.length - 2; i >= 0; i -= 1) {
    const key = readRowKey(rows[i]!);
    const prevMetric = fromRows.get(key);
    const curMetric = nextRows.get(key);
    if (!prevMetric || !curMetric || !(prevMetric.isActivity || curMetric.isActivity)) continue;
    if (prevMetric.height - curMetric.height >= COLLAPSE_MIN_SHRINK_PX) {
      const drop = curMetric.top - prevMetric.top;
      if (drop > 1 && drop <= clientHeight) {
        return { idx: i, drop };
      }
    }
  }
  return null;
}

/** 计算因内容变高引起的上移量：优先按帧起始尾行对齐，尾行被替换时回退至帧前后共有且未缩矮的最后一行 */
function resolveGlideUpDistance(
  from: TailSnapshot | null,
  rows: readonly HTMLElement[],
  fromRows: ReadonlyMap<string, RowMetric>,
  nextRows: ReadonlyMap<string, RowMetric>,
  topOf: (row: HTMLElement) => number,
): number {
  if (!from) return 0;
  const fromRow = rows.find(el => readRowKey(el) === from.key);
  if (fromRow) {
    return from.top - (nextRows.get(from.key)?.top ?? topOf(fromRow));
  }
  if (fromRows.size === 0) return 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const key = readRowKey(rows[i]!);
    const prevMetric = fromRows.get(key);
    const curMetric = nextRows.get(key);
    if (prevMetric && curMetric && prevMetric.height - curMetric.height < 10) {
      return prevMetric.top - curMetric.top;
    }
  }
  return 0;
}

function startTranslateYGlide(
  el: HTMLElement,
  fromPx: number,
  duration: number,
  onSettled: (anim: Animation) => void,
  anchorStartTime: number | null = null,
): Animation | null {
  if (typeof el.animate !== "function") return null;
  const anim = el.animate([{ transform: `translateY(${fromPx}px)` }, { transform: "translateY(0)" }], {
    duration,
    easing: GLIDE_EASING,
  });
  // 连续多帧内容增高时若保留 WAAPI 默认待定 startTime（null），每帧重建都会把新动画重置在 currentTime=0，
  // 导致画面在连续增高期间停滞并把未释放位移滚雪球积压至数百像素，停更首帧瞬间弹射（A3-1 E2b③ 实测 75.3px 根因）。
  // 将列表上移动画的 startTime 立即锚定到当前帧 document.timeline.currentTime，使每一帧都能按真实时间平滑消化位移。
  if (anchorStartTime !== null && Number.isFinite(anchorStartTime)) {
    anim.startTime = anchorStartTime;
  }
  const clear = () => onSettled(anim);
  anim.onfinish = clear;
  anim.oncancel = clear;
  return anim;
}

/** 创建会话级平滑上移与步骤收起过渡控制器（每实例独立状态） */
export function createTranscriptFollowGlide(): TranscriptFollowGlide {
  let listAnimation: Animation | null = null;
  const collapseAnims = new Map<HTMLElement, Animation>();
  let collapseAnchorEl: HTMLElement | null = null;
  let pausedForPress = false;
  let frozenListEl: HTMLElement | null = null;
  let frozenListOffset = 0;
  const frozenCollapseEls = new Set<HTMLElement>();
  let current: TailSnapshot | null = null;
  let prevRows: Map<string, RowMetric> = new Map();
  let frame: FrameBaseline | null = null;

  const clearFrozenStyles = () => {
    if (frozenListEl) {
      frozenListEl.style.transform = "";
      frozenListEl = null;
    }
    frozenListOffset = 0;
    if (frozenCollapseEls.size > 0) {
      for (const el of frozenCollapseEls) {
        el.style.transform = "";
      }
      frozenCollapseEls.clear();
    }
  };

  const cancelListAnimation = () => {
    if (!listAnimation) return;
    const anim = listAnimation;
    listAnimation = null;
    anim.cancel();
  };

  const cancelCollapseAnimations = () => {
    if (collapseAnims.size === 0) {
      collapseAnchorEl = null;
      return;
    }
    const entries = [...collapseAnims.values()];
    collapseAnims.clear();
    collapseAnchorEl = null;
    for (const anim of entries) {
      anim.cancel();
    }
  };

  // 左键按下正文准备划词时，WAAPI Animation.pause() 需等下一帧就绪会产生数像素异步滑行，进而触发阅读锚点修改 scrollTop 导致拖选作废或误判上翻；
  // 改为同步读取当前合成层 translateY、立即取消 WAAPI 并以行内 style.transform 零漂移定格，松手或取消时统一清除。
  const pause = (listEl: HTMLElement | null) => {
    clearFrozenStyles();
    pausedForPress = true;
    if (listEl && listAnimation && listAnimation.playState === "running") {
      const currentY = readTranslateY(listEl);
      cancelListAnimation();
      if (Math.abs(currentY) > 0.5) {
        listEl.style.transform = `translateY(${currentY}px)`;
        frozenListEl = listEl;
        frozenListOffset = currentY;
      }
    } else {
      cancelListAnimation();
    }
    if (collapseAnims.size > 0) {
      const frozenRows: Array<[HTMLElement, number]> = [];
      for (const [rowEl, anim] of collapseAnims.entries()) {
        if (anim.playState === "running") {
          const rowY = readTranslateY(rowEl);
          if (Math.abs(rowY) > 0.5) {
            frozenRows.push([rowEl, rowY]);
          }
        }
      }
      cancelCollapseAnimations();
      for (const [rowEl, rowY] of frozenRows) {
        rowEl.style.transform = `translateY(${rowY}px)`;
        frozenCollapseEls.add(rowEl);
      }
    }
  };

  const isPaused = () => pausedForPress;

  const releasePaused = (): number => {
    const offset = pausedForPress ? frozenListOffset : 0;
    pausedForPress = false;
    clearFrozenStyles();
    cancelListAnimation();
    cancelCollapseAnimations();
    current = null;
    prevRows = new Map();
    frame = null;
    return offset;
  };

  const cancel = () => {
    pausedForPress = false;
    clearFrozenStyles();
    cancelListAnimation();
    cancelCollapseAnimations();
  };

  const reset = () => {
    cancel();
    current = null;
    prevRows = new Map();
    frame = null;
  };

  const update = (scrollEl: HTMLElement | null, listEl: HTMLElement | null, options: TranscriptFollowGlideUpdateOptions) => {
    if (pausedForPress) return;
    if (!scrollEl || !listEl || !scrollEl.isConnected || !listEl.isConnected || scrollEl.clientHeight <= 0 || scrollEl.clientWidth <= 0) {
      reset();
      return;
    }

    const width = scrollEl.clientWidth;
    const clientHeight = scrollEl.clientHeight;
    const dockReserve = readDockReservePx(scrollEl);
    const dockOverlay = typeof scrollEl.closest === "function" ? (scrollEl.closest(".conversation-pane")?.getAttribute("data-dock-overlay") ?? "") : "";
    const rows = collectMountedRows(listEl);
    const scrollViewportTop = typeof scrollEl.getBoundingClientRect === "function" ? scrollEl.getBoundingClientRect().top : 0;
    const listOwnY = listAnimation?.playState === "running" ? readTranslateY(listEl) : 0;

    // 避坑 4（平滑上移示例.ts）+ Carbon 存疑 #1：不依赖 listEl.offsetTop/offsetParent，直接以相对滚动视口顶边的屏幕坐标
    // 扣除列表与行自身当前合成层 translateY 还原真实排版坐标（避免顶部 header 显隐混入 offsetTop 差值）；单次 getBoundingClientRect 同时取 top 与 height。
    const measureRow = (row: HTMLElement): { readonly top: number; readonly height: number } => {
      const collapseAnim = collapseAnims.get(row);
      const ownY = collapseAnim?.playState === "running" ? readTranslateY(row) : 0;
      const rect = row.getBoundingClientRect();
      return { top: rect.top - ownY - listOwnY - scrollViewportTop, height: rect.height };
    };
    const topOf = (row: HTMLElement): number => measureRow(row).top;

    const last = rows.length > 0 ? rows[rows.length - 1]! : null;
    const buildTail = (nextRowsMap: ReadonlyMap<string, RowMetric>): TailSnapshot | null => {
      if (!last) return null;
      const key = readRowKey(last);
      const top = nextRowsMap.get(key)?.top ?? topOf(last);
      return { key, top, width, clientHeight, dockReserve, dockOverlay };
    };

    // 阶段 3 第 5 条：非跟随态（阅读/按住）、减少动态效果或推栏运动期间清空基线，
    // 确保点击「回到底部」、发消息、滑回底边或推栏结束恢复跟底的首帧当帧直接到位建立新基线，绝不把回底跳转当成内容变高播放平滑上移。
    if (!options.following || options.reducedMotion || options.inLayoutMotion) {
      reset();
      return;
    }

    // 避坑 3（平滑上移示例.ts）：同一帧里 RO 与虚拟器可能排版多次，仅在帧起始时间推进时采样上一帧真正画出的画面基线。
    const rawTimelineNow = typeof document !== "undefined" && document.timeline ? document.timeline.currentTime : null;
    const timelineNow = typeof rawTimelineNow === "number" && Number.isFinite(rawTimelineNow) ? rawTimelineNow : null;
    const time = timelineNow ?? 0;
    if (!frame || frame.time !== time) {
      const anchorAnim = collapseAnchorEl ? collapseAnims.get(collapseAnchorEl) : undefined;
      const collapseOffset = collapseAnchorEl && anchorAnim?.playState === "running" ? readTranslateY(collapseAnchorEl) : 0;
      frame = {
        time,
        from: current,
        fromRows: prevRows,
        offset: listOwnY,
        collapseOffset,
        viewportResized: false,
        skipCollapseTransition: false,
        skipListGlide: false,
        collapseApplied: null,
      };
    }

    const from = frame.from;
    const widthChanged = Boolean(from && Math.abs(from.width - width) >= 1);
    const heightChanged = Boolean(from && Math.abs(from.clientHeight - clientHeight) >= 1);
    // 阶段 3.5 第 1 节：留白变化、收放输入框、叠层和上下排列互相切换，都当帧到位，不播放平滑上移；只有内容变高才播放。
    const dockChanged = Boolean(from && (Math.abs(from.dockReserve - dockReserve) >= 0.5 || from.dockOverlay !== dockOverlay));
    if (widthChanged || heightChanged || dockChanged) {
      frame.viewportResized = true;
    }
    // Carbon #5 验收修复：同帧任一回调标记手动非吸收折叠（skipCollapseTransition=true）时锁存整帧，防止同帧二次回调击穿。
    if (options.skipCollapseTransition) {
      frame.skipCollapseTransition = true;
    }
    if (options.skipListGlide) {
      frame.skipListGlide = true;
    }

    const nextRows = snapshotMountedRows(rows, measureRow);
    const nextTail = buildTail(nextRows);

    // 阶段 3 第 5 条：正文区自身变窄/变宽或变矮/变高（输入框换行、排队条、弹审批、开关标签页）当帧直接到位，绝不播放平滑上移。
    if (frame.viewportResized) {
      cancel();
      current = nextTail;
      prevRows = nextRows;
      return;
    }
    // 4-9（OPT-049 P-1）：本帧由底部收缩缓冲吸收流式减高时，立即取消同帧写底回调（onFollowScrollWritten）可能抢跑创建的下滑动画并静默刷新基线。
    if (frame.skipListGlide) {
      cancelListAnimation();
      current = nextTail;
      prevRows = nextRows;
      return;
    }

    const collapsed = frame.skipCollapseTransition ? null : detectCollapsedActivityRow(rows, frame.fromRows, nextRows, clientHeight);
    if (collapsed) {
      // Neon P2 验收修复：活动组自动收起若恰逢列表正在播放平滑上移（listAnimation 运行中），严禁取消 listAnimation 令下方正文猛跳；
      // 保留在途 listAnimation（若正文同帧也增长 up > 0.5px 则无缝续接至 up + frame.offset），并按 startY = -(drop + splicedUp) + collapseOffset 叠加在上方行上。
      const tailUp = Math.max(0, resolveGlideUpDistance(from, rows, frame.fromRows, nextRows, topOf));
      let splicedUp = 0;
      if (tailUp > 0.5) {
        const nextDist = tailUp + frame.offset;
        if (nextDist > 1 && nextDist <= clientHeight) {
          cancelListAnimation();
          listAnimation = startTranslateYGlide(
            listEl,
            nextDist,
            Math.min(GLIDE_DURATION_CAP, Math.round(GLIDE_DURATION_BASE + nextDist)),
            a => {
              if (listAnimation === a) listAnimation = null;
            },
            timelineNow,
          );
          splicedUp = tailUp;
        }
      }
      const startY = -(collapsed.drop + splicedUp) + frame.collapseOffset;
      const alreadyApplied = frame.collapseApplied;
      const sameCollapse = alreadyApplied && alreadyApplied.idx === collapsed.idx && Math.abs(alreadyApplied.startY - startY) < 0.5;
      if (!sameCollapse && startY < -1) {
        cancelCollapseAnimations();
        const duration = Math.min(COLLAPSE_DURATION_CAP, Math.round(COLLAPSE_DURATION_BASE + Math.abs(startY) * 0.45));
        const aboveRows = rows.slice(0, collapsed.idx + 1);
        for (const el of aboveRows) {
          const anim = startTranslateYGlide(el, startY, duration, a => {
            if (collapseAnims.get(el) === a) collapseAnims.delete(el);
            if (collapseAnchorEl === el && !collapseAnims.has(el)) {
              collapseAnchorEl = collapseAnims.keys().next().value ?? null;
            }
          });
          if (anim) collapseAnims.set(el, anim);
        }
        collapseAnchorEl = aboveRows[aboveRows.length - 1] ?? null;
        frame.collapseApplied = { idx: collapsed.idx, startY };
      }
      current = nextTail;
      prevRows = nextRows;
      return;
    }

    const still =
      current !== null &&
      nextTail !== null &&
      current.key === nextTail.key &&
      Math.abs(current.top - nextTail.top) < 0.5 &&
      current.width === width &&
      current.clientHeight === clientHeight &&
      current.dockReserve === dockReserve &&
      current.dockOverlay === dockOverlay;
    if (still) {
      prevRows = nextRows;
      return;
    }

    const up = resolveGlideUpDistance(from, rows, frame.fromRows, nextRows, topOf);

    const distance = up + frame.offset;
    cancelListAnimation();
    current = nextTail;
    prevRows = nextRows;

    if (frame.skipListGlide || !from || up < 0 || distance <= 1 || distance > clientHeight) {
      return;
    }

    listAnimation = startTranslateYGlide(
      listEl,
      distance,
      Math.min(GLIDE_DURATION_CAP, Math.round(GLIDE_DURATION_BASE + distance)),
      a => {
        if (listAnimation === a) listAnimation = null;
      },
      timelineNow,
    );
  };

  return { update, pause, isPaused, releasePaused, cancel, reset };
}
