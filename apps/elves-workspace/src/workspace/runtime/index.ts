// 工作区整壳运行时统一出口：
// 聚合导出传输契约、事件投影桥、侧栏/阅读器/鉴权/会话/输入/目录/审批全部 10 大纯 TS 控制器及总装 Hook。

export * from "./coreRuntimeIndex";

export {
  ACCESS_KEY_PATTERN,
  LOGIN_STATUS_TIMEOUT_MS,
  LOGIN_TIMEOUT_MS,
  LOGOUT_TIMEOUT_MS,
  type ApiErrorLike,
  type AuthController,
  type AuthControllerOptions,
  type AuthControllerState,
  type AuthMode,
  type AuthPhase,
  type AuthResetContext,
  type BaseRuntimeControllerOptions,
  type ConversationTransportDeps,
  type QueueSnapshotFields,
  type ReceiptEnvelope,
  type ReceiptResultBase,
  type ResolvedRuntimeDeps,
  type SessionSnapshotPayload,
  type SimpleStorageLike,
  type TransportRequestOptions,
  assertThreadWritable,
  buildSessionAuthScope,
  classifyOperationErrorState as classifyConversationOperationErrorState,
  compactFields,
  createAuthController,
  createIdempotencyKey,
  createLocalApiError,
  isDeviceUnauthorizedError,
  normalizeReceiptEnvelopeState,
  requestAuthorizedJson,
  resolveBrowserStorage,
  resolveRuntimeStores,
  syncQueueSnapshot,
  toApiError,
} from "./authController";

export * from "./conversationController";
export * from "./composerController";
export * from "./approvalController";
export {
  type ConversationRuntimeBundle,
  type ConversationRuntimeBundleOptions,
  createConversationRuntimeBundle,
} from "./conversationRuntimeIndex";

export {
  type DesktopClientBridge,
  type DesktopPreviewTarget,
  type DesktopUnreadBadgeBridge,
  type DesktopUpdateBridge,
  type HostPlatformDeps,
  type NativeProjectNavigationPayload,
  type UseWorkspaceRuntimeResult,
  type WorkspaceHostDeps,
  type WorkspaceInputGuardOptions,
  type WorkspaceRuntimeControllers,
  detectOsPlatform,
  detectShellPlatform,
  installWorkspaceInputGuards,
  isBlockedF5Shortcut,
  isKeyboardNavigationKey,
  isNativeAndroidContainer,
  isNativeDesktopClient,
  readDesktopClientBridge,
  readDesktopUpdateBridge,
  useWorkspaceRuntime,
} from "./useWorkspaceRuntime";
