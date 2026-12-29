/**
 * 会话正文唯一 `scrollTop` 写入入口（阶段 3 第 4 条）。
 *
 * 约束：
 * 1. 全仓正文滚动容器（`engines/virtual`、`engines/panel`、`ConversationPane*` / `MainTranscript*`）
 *    只允许经本模块的 `writeTranscriptScrollTop` 写入 `scrollTop`；
 * 2. 每次实际写入后立即读取浏览器钳制/舍入后的真实 `scrollEl.scrollTop` 并记录为最近一次写入落点，
 *    供状态机同步与阶段 3.5 计算用户真实滚动位移使用；
 * 3. 虚拟列表 `scrollToFn`、阅读定位、消息导航、切会话恢复与推栏对齐统一经此函数执行。
 */

import { type ScrollAnchorController, shouldWriteScrollTop } from "./scrollAnchor";

export type TranscriptScrollWriteSource =
  | "follow"
  | "virtualizer"
  | "reading-anchor"
  | "layout-motion"
  | "session-restore"
  | "virtual-nav"
  | "nav-scrub"
  | "message-nav"
  | "quote-locate"
  | "mobile-touch-bottom"
  | "collapsed-restore"
  | "task-plan-handoff";

export interface TranscriptScrollWriteTarget {
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

export interface WriteTranscriptScrollTopOptions {
  readonly controller?: ScrollAnchorController | null;
  /** 跳过重复写入的最小位移阈值（px）；默认使用 `SCROLL_TOP_WRITE_EPSILON_PX`（1px），`force: true` 时默认 0 */
  readonly epsilonPx?: number;
  /** 强制写入（忽略 1px 抑制阈值，仅在目标值与当前值完全相等时跳过 DOM 写入） */
  readonly force?: boolean;
  /** 当目标位置与当前 `scrollTop` 差值小于写入阈值而跳过 DOM 赋值时，是否仍将当前真实位置刷新进最近落点记录（供阶段 3.5 计算用户位移） */
  readonly recordLandingWhenUnchanged?: boolean;
  /** 写入来源标签，用于记录诊断信息 */
  readonly source?: TranscriptScrollWriteSource;
  /** 本次写入是否源于用户手势（如 `.turn-plan` 滚轮越界交接正文）；为真时不标记程序滚动并记录供阶段 3.5 计入用户位移 */
  readonly userInitiated?: boolean;
  /** 实际写入完成后以浏览器回读的真实落点触发的同步回调（如同步虚拟器 `scrollOffset`） */
  readonly onWritten?: (actualScrollTop: number) => void;
}

export interface TranscriptScrollLandingRecord {
  readonly requestedTop: number;
  readonly clampedTop: number;
  readonly actualTop: number;
  readonly previousActualTop: number;
  readonly userInitiated: boolean;
  readonly source: TranscriptScrollWriteSource;
  readonly seq: number;
}

export interface WriteTranscriptScrollTopResult {
  readonly requestedTop: number;
  readonly clampedTop: number;
  readonly actualTop: number;
  readonly wrote: boolean;
  readonly seq: number;
}

const lastWriteByElement = new WeakMap<object, TranscriptScrollLandingRecord>();
let writeSeq = 0;

function readSafeFinite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function readMaxScrollTop(scrollEl: TranscriptScrollWriteTarget): number {
  const scrollHeight = Math.max(0, readSafeFinite(scrollEl.scrollHeight));
  const clientHeight = Math.max(0, readSafeFinite(scrollEl.clientHeight));
  return Math.max(0, scrollHeight - clientHeight);
}

/** 读取指定正文滚动容器最近一次经唯一写入函数写完后的完整落点记录（未写入过返回 null） */
export function getLastTranscriptScrollWrite(scrollEl: object | null | undefined): TranscriptScrollLandingRecord | null {
  if (!scrollEl || typeof scrollEl !== "object") return null;
  return lastWriteByElement.get(scrollEl) ?? null;
}

/** 读取指定正文滚动容器最近一次写入后的实际 `scrollTop` 落点（供阶段 3.5 计算用户位移） */
export function getLastWrittenTranscriptScrollTop(scrollEl: object | null | undefined): number | null {
  return getLastTranscriptScrollWrite(scrollEl)?.actualTop ?? null;
}

/**
 * 会话正文唯一 `scrollTop` 写入函数：
 * 统一钳制到 `[0, maxScrollTop]`、按阈值抑制同行亚像素重复写入、标记程序滚动并记录浏览器回读的实际落点。
 */
export function writeTranscriptScrollTop(
  scrollEl: TranscriptScrollWriteTarget | null | undefined,
  targetTop: number,
  options: WriteTranscriptScrollTopOptions = {},
): WriteTranscriptScrollTopResult {
  const source = options.source ?? "follow";
  if (!scrollEl || !Number.isFinite(targetTop)) {
    return { requestedTop: targetTop, clampedTop: 0, actualTop: 0, wrote: false, seq: writeSeq };
  }
  const maxScrollTop = readMaxScrollTop(scrollEl);
  const clampedTop = Math.max(0, Math.min(maxScrollTop, targetTop));
  const currentTop = Math.max(0, readSafeFinite(scrollEl.scrollTop));

  let shouldWrite: boolean;
  if (typeof options.epsilonPx === "number" && Number.isFinite(options.epsilonPx) && options.epsilonPx >= 0) {
    shouldWrite = options.epsilonPx === 0 ? clampedTop !== currentTop : Math.abs(clampedTop - currentTop) >= options.epsilonPx;
  } else if (options.force === true) {
    shouldWrite = clampedTop !== currentTop;
  } else {
    shouldWrite = options.controller ? options.controller.shouldWriteScrollTop(currentTop, clampedTop) : shouldWriteScrollTop(currentTop, clampedTop);
  }

  const userInitiated = options.userInitiated === true;
  if (!shouldWrite) {
    if (options.recordLandingWhenUnchanged || options.force === true) {
      writeSeq += 1;
      lastWriteByElement.set(scrollEl, {
        requestedTop: targetTop,
        clampedTop,
        actualTop: currentTop,
        previousActualTop: currentTop,
        userInitiated,
        source,
        seq: writeSeq,
      });
      return {
        requestedTop: targetTop,
        clampedTop,
        actualTop: currentTop,
        wrote: false,
        seq: writeSeq,
      };
    }
    const prev = lastWriteByElement.get(scrollEl);
    return {
      requestedTop: targetTop,
      clampedTop,
      actualTop: currentTop,
      wrote: false,
      seq: prev?.seq ?? writeSeq,
    };
  }

  if (!userInitiated) {
    options.controller?.markProgrammaticScroll();
  }
  scrollEl.scrollTop = clampedTop;
  const actualTop = Math.max(0, readSafeFinite(scrollEl.scrollTop));
  writeSeq += 1;
  lastWriteByElement.set(scrollEl, {
    requestedTop: targetTop,
    clampedTop,
    actualTop,
    previousActualTop: currentTop,
    userInitiated,
    source,
    seq: writeSeq,
  });
  options.controller?.syncScrollTop(actualTop);
  options.onWritten?.(actualTop);
  return {
    requestedTop: targetTop,
    clampedTop,
    actualTop,
    wrote: true,
    seq: writeSeq,
  };
}

export interface ScrollTranscriptElementIntoViewTarget {
  readonly getBoundingClientRect?: () => { readonly top: number; readonly height: number };
}

export interface ScrollTranscriptElementIntoViewContainer extends TranscriptScrollWriteTarget {
  readonly getBoundingClientRect?: () => { readonly top: number; readonly height?: number };
}

/**
 * 阶段 3 第 4 条（Carbon #2 / #4 验收修复）：
 * 将消息导航、导航拖扫与引用定位的节点对齐统一收口至唯一写入函数 `writeTranscriptScrollTop`，
 * 替代原生 `scrollIntoView`，写完（含目标已在位无需滚动时）立即记录实际落点并清理 `programmaticNavActive`。
 */
export function scrollTranscriptElementIntoView(
  scrollEl: ScrollTranscriptElementIntoViewContainer | null | undefined,
  targetEl: ScrollTranscriptElementIntoViewTarget | null | undefined,
  options: {
    readonly block?: "start" | "center";
    readonly controller?: ScrollAnchorController | null;
    readonly source?: TranscriptScrollWriteSource;
    readonly onWritten?: (actualScrollTop: number) => void;
  } = {},
): WriteTranscriptScrollTopResult {
  if (!scrollEl || !targetEl?.getBoundingClientRect || typeof scrollEl.getBoundingClientRect !== "function") {
    options.controller?.clearProgrammaticNavigation();
    return { requestedTop: 0, clampedTop: 0, actualTop: 0, wrote: false, seq: writeSeq };
  }
  const nodeRect = targetEl.getBoundingClientRect();
  const boxRect = scrollEl.getBoundingClientRect();
  if (!Number.isFinite(nodeRect.top) || !Number.isFinite(boxRect.top)) {
    options.controller?.clearProgrammaticNavigation();
    return { requestedTop: 0, clampedTop: 0, actualTop: 0, wrote: false, seq: writeSeq };
  }
  const currentTop = Math.max(0, readSafeFinite(scrollEl.scrollTop));
  const clientHeight = Math.max(0, readSafeFinite(scrollEl.clientHeight));
  const nodeHeight = Math.max(0, readSafeFinite(nodeRect.height));
  const centerPad = options.block === "start" ? 0 : Math.max(0, (clientHeight - nodeHeight) / 2);
  const targetTop = currentTop + (nodeRect.top - boxRect.top) - centerPad;
  const res = writeTranscriptScrollTop(scrollEl, targetTop, {
    controller: options.controller,
    force: true,
    recordLandingWhenUnchanged: true,
    source: options.source ?? "message-nav",
    onWritten: options.onWritten,
  });
  options.controller?.clearProgrammaticNavigation();
  return res;
}
