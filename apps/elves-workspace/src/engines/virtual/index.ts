export {
  COMPOSER_DOCK_RESERVE_CSS_VAR,
  type DockReserveStyleTarget,
  readDockReservePx,
  reconcileTranscriptDockChange,
  registerDockReserveSync,
  registerTranscriptDockReconciler,
  syncDockReserveForScrollElement,
  writeDockReservePx,
} from "./dockReserve";

export {
  BOTTOM_SNAP_THRESHOLD_PX,
  canNestedVerticalScrollConsume,
  computeShrinkBufferCapPx,
  createScrollAnchorController,
  createWheelScrollLayerTracker,
  MAX_SCROLL_SHRINK_BUFFER_PX,
  MAX_SCROLL_SHRINK_BUFFER_VIEWPORT_RATIO,
  SCROLL_BUTTON_SHOW_THRESHOLD_PX,
  SCROLL_TOP_WRITE_EPSILON_PX,
  shouldWriteScrollTop,
  WHEEL_CONTINUITY_WINDOW_MS,
  type ComputedScrollStyleLike,
  type ScrollableNodeLike,
  type ScrollAnchorContentResizeInput,
  type ScrollAnchorContentResizeResult,
  type ScrollAnchorController,
  type ScrollAnchorControllerOptions,
  type ScrollAnchorLayoutMotionBridge,
  type ScrollAnchorListener,
  type ScrollAnchorScrollInput,
  type ScrollAnchorScrollResult,
  type ScrollAnchorState,
  type UserScrollDirection,
  type WheelScrollLayer,
  type WheelScrollLayerTracker,
} from "./scrollAnchor";

export {
  buildTranscriptFollowOptions,
  createTranscriptFollowController,
  createTranscriptVirtualizerScrollToFn,
  type TranscriptFollowAnchorGuard,
  type TranscriptFollowController,
  type TranscriptFollowVirtualizerLike,
  type TranscriptFollowVirtualizerOptions,
} from "./transcriptFollowVirtualizer";

export {
  getLastTranscriptScrollWrite,
  getLastWrittenTranscriptScrollTop,
  measureUserScrollDelta,
  scrollTranscriptElementIntoView,
  writeTranscriptScrollTop,
  type MeasureUserScrollDeltaInput,
  type ScrollTranscriptElementIntoViewContainer,
  type ScrollTranscriptElementIntoViewTarget,
  type TranscriptScrollLandingRecord,
  type TranscriptScrollWriteSource,
  type TranscriptScrollWriteTarget,
  type WriteTranscriptScrollTopOptions,
  type WriteTranscriptScrollTopResult,
} from "./transcriptScrollWriter";

export {
  captureFirstVisibleRowAnchor,
  createTranscriptAnchorExecutor,
  decideShrinkBufferPolicy,
  type ReadingRowAnchor,
  type ShrinkBufferPolicy,
  type ShrinkBufferPolicyInput,
  type TranscriptAnchorExecutor,
  type TranscriptAnchorExecutorOptions,
  type TranscriptAnchorMode,
  type TranscriptLayoutMotionHandle,
} from "./transcriptAnchorExecutor";

export {
  createTranscriptFollowGlide,
  type TranscriptFollowGlide,
  type TranscriptFollowGlideUpdateOptions,
} from "./transcriptFollowGlide";

export {
  VirtualizedTranscript,
  type TranscriptRowItem,
  type VirtualizedTranscriptProps,
} from "./VirtualizedTranscript";

export {
  flattenSidebarTree,
  SIDEBAR_PROJECT_ROW_HEIGHT_PX,
  SIDEBAR_SECTION_ROW_HEIGHT_PX,
  SIDEBAR_THREAD_ROW_HEIGHT_PX,
  VirtualizedSidebarList,
  type FlattenedSidebarItem,
  type FlattenedSidebarProjectRow,
  type FlattenedSidebarSectionRow,
  type FlattenedSidebarThreadRow,
  type FlattenSidebarTreeOptions,
  type SidebarRowRenderContext,
  type SidebarTreeFilter,
  type VirtualizedSidebarListProps,
  type VirtualSidebarProjectGroup,
  type VirtualSidebarThread,
} from "./VirtualizedSidebarList";
