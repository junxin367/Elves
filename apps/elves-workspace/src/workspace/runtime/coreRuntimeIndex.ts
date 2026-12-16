// 整壳运行时核心控制器统一导出入口（传输契约 / 实时事件投影桥 / 侧栏控制器 / 阅读器控制器）

export {
  type CreateFetchRuntimeTransportOptions,
  type HostApiFn,
  type HostBridgedTransportOptions,
  type HostScheduleRequestFn,
  type HostStreamPacerAdapter,
  type HostWsReadFn,
  type RuntimeActionOptions,
  RuntimeApiError,
  type RuntimeApiErrorInit,
  type RuntimeEventListener,
  type RuntimeHttpMethod,
  type RuntimeOperationState,
  type RuntimeReceiptEnvelope,
  type RuntimeRequestOptions,
  type RuntimeResourcePriority,
  type RuntimeServerEvent,
  type RuntimeTransport,
  type RuntimeTransportContext,
  classifyOperationErrorState,
  classifyReceiptState,
  createFetchRuntimeTransport,
  createHostBridgedTransport,
  generateIdempotencyKey,
  isAbortError,
  isRuntimeApiError,
  toRuntimeApiError,
  validateReceiptEnvelope,
} from "./runtimeTransport";

export {
  type EventsBridgeDispatchResult,
  type WorkspaceEventsBridge,
  type WorkspaceEventsBridgeOptions,
  createWorkspaceEventsBridge,
} from "./eventsBridge";

export {
  type ActiveThreadReconcileContext,
  type LoadSidebarOptions,
  type RawSidebarResponse,
  type SidebarController,
  type SidebarControllerOptions,
  createSidebarController,
} from "./sidebarController";

export {
  type OpenInTargetsResult,
  type ReaderCapabilities,
  type ReaderController,
  type ReaderControllerOptions,
  type ReaderTargetIdentity,
  createReaderController,
} from "./readerController";
