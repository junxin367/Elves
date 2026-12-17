// Diff 引擎统一出口：基于 @pierre/diffs@1.7.3（单栏 unified + shiki-js + VirtualizedFileDiff + Shadow DOM OPT-011 引用）
export {
  type DiffDomSelectionContext,
  type DiffQuoteLinesInput,
  type DiffQuoteSection,
  type DiffQuoteSide,
  type DiffSelectionAnchor,
  type DiffSelectionQuotePayload,
  type SelectionLike,
  type SelectionRangeLike,
  extractDiffQuoteFromLines,
  extractDiffSelectionQuote,
  formatDiffLineRangeLabel,
  getComposedSelectionRange,
  measureOffsetWithinLineElement,
  resolveShadowSelectionAnchor,
} from "./diffQuoteSelection";
export {
  type CreateElvesPierreDiffOptionsInput,
  ELVES_PIERRE_DIFF_METRICS,
  ELVES_PIERRE_DIFF_THEMES,
  type PierreDiffLineKind,
  type PierreDiffLineRecord,
  type PierreUnifiedDiffView,
  buildPierreUnifiedDiffView,
  countPierreDiffStats,
  createElvesPierreDiffOptions,
  parsePierreFileDiff,
  parsePierrePatchFiles,
  preparePatchTextForPierre,
  stripDiffFileHeaders,
} from "./pierreDiff";
export { VirtualizedDiffView, type VirtualizedDiffViewProps } from "./VirtualizedDiffView";
