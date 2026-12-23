import type { VirtualizedFileDiff } from "@pierre/diffs";
import { type RefObject, useEffect, useRef } from "react";
import {
  type PierreDiffSearchMatch,
  type PierreDiffSearchResult,
  buildRangesInsideElement,
  clearDocumentReaderSearchHighlights,
  setDocumentReaderSearchHighlights,
} from "../../workspace/reader/tabSearchEngine";
import { ELVES_PIERRE_DIFF_METRICS, type PierreUnifiedDiffView } from "./pierreDiff";

interface PierreInstanceWithLinePosition {
  getLinePosition?: (lineNumber: number, side?: "additions" | "deletions") => { readonly top: number; readonly height: number } | undefined;
}

function parseShadowUnifiedLineIndex(raw: string | null): number | null {
  if (!raw) return null;
  const comma = raw.indexOf(",");
  const head = comma >= 0 ? raw.slice(0, comma) : raw;
  const num = Number(head);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

function resolvePierreMatchScrollSpan(
  instance: VirtualizedFileDiff<undefined, undefined>,
  diffView: PierreUnifiedDiffView,
  match: PierreDiffSearchMatch,
): { readonly top: number; readonly height: number } | null {
  const inst = instance as unknown as PierreInstanceWithLinePosition;
  if (typeof inst.getLinePosition !== "function") return null;

  if (match.newLine !== null) {
    return inst.getLinePosition(match.newLine, "additions") ?? null;
  }
  if (match.oldLine !== null) {
    return inst.getLinePosition(match.oldLine, "deletions") ?? null;
  }
  const nextLine = diffView.lines[match.rowIndex + 1];
  if (nextLine) {
    const basePos =
      nextLine.newLine !== null
        ? inst.getLinePosition(nextLine.newLine, "additions")
        : nextLine.oldLine !== null
          ? inst.getLinePosition(nextLine.oldLine, "deletions")
          : undefined;
    if (basePos) {
      const sepH = ELVES_PIERRE_DIFF_METRICS.hunkSeparatorHeight ?? 32;
      return { top: Math.max(0, basePos.top - sepH), height: sepH };
    }
  }
  return null;
}

/**
 * 同步 @pierre/diffs 开放 Shadow DOM 虚拟化行的搜索高亮（CSS.highlights 零 DOM 改写）与上下处平滑定位滚动。
 */
export function usePierreDiffSearchSync(params: {
  readonly hostRef: RefObject<HTMLElement | null>;
  readonly scrollerRef: RefObject<HTMLDivElement | null>;
  readonly instanceRef: RefObject<VirtualizedFileDiff<undefined, undefined> | null>;
  readonly diffView: PierreUnifiedDiffView | null;
  readonly visible: boolean;
  readonly open: boolean;
  readonly searchResult: PierreDiffSearchResult | null;
  readonly activeIndex: number;
  readonly revealSeq: number;
}): void {
  const { hostRef, scrollerRef, instanceRef, diffView, visible, open, searchResult, activeIndex, revealSeq } = params;
  const lastRevealedSeqRef = useRef(revealSeq);

  useEffect(() => {
    if (!visible || !open || !searchResult || searchResult.total === 0 || !diffView) {
      if (visible) clearDocumentReaderSearchHighlights();
      return;
    }

    const clampedActive = Math.max(0, Math.min(searchResult.total - 1, activeIndex));
    const shouldScroll = revealSeq !== lastRevealedSeqRef.current;
    if (shouldScroll) {
      lastRevealedSeqRef.current = revealSeq;
      const targetMatch = searchResult.matches[clampedActive];
      const scroller = scrollerRef.current;
      const instance = instanceRef.current;
      if (targetMatch && scroller && instance) {
        const span = resolvePierreMatchScrollSpan(instance, diffView, targetMatch);
        if (span) {
          const targetTop = Math.max(0, span.top - scroller.clientHeight * 0.36);
          if (typeof scroller.scrollTo === "function") {
            scroller.scrollTo({ top: targetTop, behavior: "smooth" });
          } else {
            scroller.scrollTop = targetTop;
          }
        }
      }
    }

    let rafId: number | null = null;
    const syncMountedHighlights = () => {
      const shadowRoot = hostRef.current?.shadowRoot;
      if (!shadowRoot) return;

      const allRanges: Range[] = [];
      let activeRangePos = -1;

      const lineEls = shadowRoot.querySelectorAll("[data-line][data-line-index]");
      for (let i = 0; i < lineEls.length; i += 1) {
        const lineEl = lineEls[i];
        if (!lineEl) continue;
        const uIdx = parseShadowUnifiedLineIndex(lineEl.getAttribute("data-line-index"));
        if (uIdx === null) continue;
        const rowHits = searchResult.matchesByUnifiedIndex.get(uIdx);
        if (!rowHits || rowHits.length === 0) continue;
        const built = buildRangesInsideElement(lineEl, rowHits);
        for (const item of built) {
          if (item.index === clampedActive) activeRangePos = allRanges.length;
          allRanges.push(item.range);
        }
      }

      if (searchResult.matchesByHunkHeader.size > 0) {
        const sepEls = shadowRoot.querySelectorAll("[data-separator]");
        for (let hIdx = 0; hIdx < sepEls.length; hIdx += 1) {
          const sepEl = sepEls[hIdx];
          const hunkHits = searchResult.matchesByHunkHeader.get(hIdx);
          if (!sepEl || !hunkHits || hunkHits.length === 0) continue;
          const built = buildRangesInsideElement(sepEl, hunkHits);
          for (const item of built) {
            if (item.index === clampedActive) activeRangePos = allRanges.length;
            allRanges.push(item.range);
          }
        }
      }

      if (allRanges.length === 0) {
        clearDocumentReaderSearchHighlights();
      } else if (activeRangePos >= 0) {
        setDocumentReaderSearchHighlights(allRanges, activeRangePos);
      } else {
        // 当前激活命中项仍在屏幕外虚拟未挂载区：仅高亮视口内普通命中项
        setDocumentReaderSearchHighlights([document.createRange(), ...allRanges], 0);
      }
    };

    syncMountedHighlights();

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncMountedHighlights();
      });
    };

    const scroller = scrollerRef.current;
    scroller?.addEventListener("scroll", scheduleSync, { passive: true });
    const shadowRoot = hostRef.current?.shadowRoot;
    const observer = shadowRoot && typeof MutationObserver === "function" ? new MutationObserver(scheduleSync) : null;
    if (shadowRoot && observer) {
      observer.observe(shadowRoot, { childList: true, subtree: true });
    }

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scroller?.removeEventListener("scroll", scheduleSync);
      observer?.disconnect();
      clearDocumentReaderSearchHighlights();
    };
  }, [activeIndex, diffView, hostRef, instanceRef, open, revealSeq, scrollerRef, searchResult, visible]);
}
