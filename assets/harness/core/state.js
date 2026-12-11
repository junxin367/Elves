// 跨领域共享的应用级运行状态。
// 主会话面板持有的字段（selectedId / thread / turns / creating / selectionVersion / selectionToken 等）
// 唯一归主面板实例（ConversationPane）持有，其余模块通过 core/pane-registry.js 的 readMainSessionState() 只读访问。

import { $ } from "../ui/dom.js";
import { createStore } from "./store.js";

/**
 * @typedef {Object} SessionDevice
 * @property {string} id
 * @property {string} [name]
 * @property {number} [createdAtMs]
 * @property {boolean} [readOnly]
 */

/**
 * @typedef {Object} SessionCapabilities
 * @property {boolean} [claudeSessions]
 * @property {boolean} [antigravitySessions]
 * @property {boolean} [serviceSideThreads]
 * @property {boolean} [serviceSubagents]
 * @property {boolean} [workspaceOpenIn]
 * @property {boolean} [sideIdleRelease]
 * @property {boolean} [goalComposer]
 * @property {boolean} [compact]
 * @property {boolean} [forkThread]
 * @property {boolean} [forkHistory]
 * @property {boolean} [messageEditHistory]
 * @property {boolean} [sideThreads]
 */

/**
 * @typedef {Object} ModelReasoningEffortEntry
 * @property {string} [reasoningEffort]
 * @property {string} [effort]
 * @property {string} [value]
 * @property {string} [label]
 * @property {string} [description]
 */

/**
 * 统一的模型目录选项契约（跨会话输入区、实例设置与定时任务复用）。
 *
 * @typedef {Object} ModelOption
 * @property {string} id
 * @property {string} [model]
 * @property {string} [displayName]
 * @property {string} [name]
 * @property {string} [description]
 * @property {string} [backend]
 * @property {boolean} [isDefault]
 * @property {boolean} [hidden]
 * @property {string} [defaultReasoningEffort]
 * @property {Array<string | ModelReasoningEffortEntry>} [supportedReasoningEfforts]
 * @property {number} [contextWindow]
 * @property {boolean} [supportsFastMode]
 * @property {boolean} [supportsUltra]
 */

/**
 * @typedef {Object} SessionState
 * @property {SessionDevice} [device]
 * @property {boolean} [readOnly]
 * @property {string} [transport]
 * @property {boolean} [serviceConnected]
 * @property {boolean} [allowApprovals]
 * @property {boolean} [claudeAllowApprovals]
 * @property {boolean} [antigravityAllowApprovals]
 * @property {string} [claudeInstanceId]
 * @property {string} [antigravityInstanceId]
 * @property {string} [codexInstanceId]
 * @property {SessionCapabilities & { [key: string]: boolean | undefined }} [capabilities]
 * @property {{ [key: string]: unknown } | null} [sharedSettings]
 */

/**
 * @typedef {Object} SidebarThreadSummary
 * @property {string} id
 * @property {string} [nativeId]
 * @property {string} [title]
 * @property {string} [cwd]
 * @property {string} [backend]
 * @property {string} [instanceId]
 * @property {string} [wslDistribution]
 * @property {number} [updatedAt]
 * @property {number} [updatedAtMs]
 * @property {unknown} [status]
 * @property {boolean | null} [externalWriter]
 * @property {boolean | null} [hasUnreadTurn]
 * @property {boolean} [unread]
 * @property {boolean} [pinned]
 * @property {boolean} [archived]
 */

/**
 * @typedef {Object} SidebarProjectGroup
 * @property {string} [id]
 * @property {string} [name]
 * @property {string} [path]
 * @property {string} [cwd]
 * @property {SidebarThreadSummary[]} [threads]
 */

/**
 * @typedef {Object} SidebarState
 * @property {SidebarProjectGroup[]} [projects]
 * @property {SidebarThreadSummary[]} [threads]
 * @property {SidebarThreadSummary[]} [pinned]
 * @property {string | null} [nextCursor]
 * @property {boolean} [hasMore]
 */

/** @type {Element | null} */
export const app = $("#app");

/** @type {SessionState | null} */
export let session = null;

/** @type {SidebarState | null} */
export let sidebar = null;

// 所有模块级状态 setter 均实时同步写入 coreStateStore，彻底消除旧变量与响应式 Store 之间的脏快照脱节。
/**
 * @param {SessionState | null} value
 * @returns {SessionState | null}
 */
export function setSession(value) {
  session = value;
  const sessionRecord = /** @type {(SessionState & { serverVersion?: string, appVersion?: string, version?: string }) | null} */ (value);
  // 清空会话（null）或切换到未携带版本字段的新会话时，必须显式清零旧 serverVersion/appVersion，防止跨会话残留过期版本号。
  const nextServerVersion = typeof sessionRecord?.serverVersion === "string"
    ? sessionRecord.serverVersion
    : (typeof sessionRecord?.version === "string" ? sessionRecord.version : "");
  const nextAppVersion = typeof sessionRecord?.appVersion === "string"
    ? sessionRecord.appVersion
    : "";
  /** @type {CoreRuntimeStatePatch} */
  const patch = {
    readOnly: Boolean(value?.readOnly === true || value?.device?.readOnly === true),
    deviceId: typeof value?.device?.id === "string" ? value.device.id : "",
    serverVersion: nextServerVersion,
    appVersion: nextAppVersion
  };
  coreStateStore.patchState(patch, "setSession");
  return session;
}

/**
 * @param {SidebarState | null} value
 * @returns {SidebarState | null}
 */
export function setSidebar(value) {
  sidebar = value;
  coreStateStore.patchState({ sidebar: value }, "setSidebar");
  return sidebar;
}

/** @type {boolean} */
export let connected = false;

/** @type {boolean} */
export let busy = false;

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setConnected(value) {
  connected = value;
  coreStateStore.patchState({ connected: Boolean(value) }, "setConnected");
  return connected;
}

// 传输层在线（浏览器 <-> Harness WS/网络在线），独立于主面板当前所选后端的服务可用状态；
// 初始为 null，表示尚未由连接层接管（兼容仅直接设置 connected 的独立单元测试）。
/** @type {boolean | null} */
export let transportConnected = null;

/**
 * @param {boolean | null | undefined} value
 * @returns {boolean | null}
 */
export function setTransportConnected(value) {
  transportConnected = value == null ? null : !!value;
  coreStateStore.patchState({ transportConnected }, "setTransportConnected");
  return transportConnected;
}

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setBusy(value) {
  busy = value;
  coreStateStore.patchState({ busy: Boolean(value) }, "setBusy");
  return busy;
}

/** @type {number} */
export let nativeConnectionVersion = 0;

/**
 * @param {number} value
 * @returns {number}
 */
export function setNativeConnectionVersion(value) {
  nativeConnectionVersion = value;
  coreStateStore.patchState(
    { nativeConnectionVersion: Number.isFinite(value) ? value : 0 },
    "setNativeConnectionVersion"
  );
  return nativeConnectionVersion;
}

/** @type {boolean} */
export let pageLeaving = false;

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setPageLeaving(value) {
  pageLeaving = value;
  coreStateStore.patchState({ pageLeaving: Boolean(value) }, "setPageLeaving");
  return pageLeaving;
}

/** @type {boolean} */
export let stopping = false;

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setStopping(value) {
  stopping = value;
  coreStateStore.patchState({ stopping: Boolean(value) }, "setStopping");
  return stopping;
}

/**
 * 应用级核心运行时状态快照（由 core/store.js 响应式单向写通道承载）。
 *
 * @typedef {Object} CoreRuntimeState
 * @property {boolean} connected - 主会话当前所选后端服务是否在线
 * @property {boolean | null} transportConnected - 浏览器与 Harness 传输层是否在线（null 表示尚未由连接层接管）
 * @property {boolean} connecting - 是否正处于建连/重连过渡期
 * @property {boolean} busy - 当前是否存在全局在途提交活动
 * @property {boolean} stopping - 当前是否正在停止任务
 * @property {boolean} pageLeaving - 页面是否正在离开/卸载
 * @property {boolean} pageVisible - 当前页面是否处于前台可见态
 * @property {string} activeRoute - 当前激活的主导航视图路由（如 "sessions" / "scheduled-tasks" / "remote"）
 * @property {number} nativeConnectionVersion - 原生连接代次版本号
 * @property {string} serverVersion - 服务端版本号（未上报时为空字符串）
 * @property {string} appVersion - 客户端/网页应用版本号（未上报时为空字符串）
 * @property {boolean} readOnly - 当前会话授权是否只读
 * @property {string} deviceId - 当前已授权设备 ID（未授权时为空字符串）
 * @property {SidebarState | null} sidebar - 最近同步的侧栏状态快照
 */

/**
 * @typedef {{ [K in keyof CoreRuntimeState]?: CoreRuntimeState[K] }} CoreRuntimeStatePatch
 */

/**
 * @returns {CoreRuntimeState}
 */
function createInitialCoreRuntimeState() {
  return {
    connected: false,
    transportConnected: null,
    connecting: false,
    busy: false,
    stopping: false,
    pageLeaving: false,
    pageVisible: typeof document !== "undefined" ? !document.hidden : true,
    activeRoute: "sessions",
    nativeConnectionVersion: 0,
    serverVersion: "",
    appVersion: "",
    readOnly: false,
    deviceId: "",
    sidebar: null
  };
}

// ARCH-003 响应式核心运行时状态 Store：
// 追踪连接态、传输层在线态、页面可见性、主导航路由、侧栏快照与版本信息，支持单调 revision 与细粒度切片订阅；
// 全部模块级 setter（含 7 个既有 setXxx 与 setTransportConnected）均实时同步写入本 Store，保障单真相源；
// core/ 层严守零顶层 DOM 监听副作用边界，页面可见性与导航路由分别由 features/shell.js 与 features/main-navigation.js 经显式 setter 同步。
/** @type {import("./store.js").Store<CoreRuntimeState>} */
export const coreStateStore = createStore(createInitialCoreRuntimeState());

/**
 * 显式同步页面可见性至 coreStateStore。
 *
 * @param {boolean} value
 * @param {unknown} [meta]
 * @returns {boolean}
 */
export function setPageVisible(value, meta = "setPageVisible") {
  const next = Boolean(value);
  coreStateStore.patchState({ pageVisible: next }, meta);
  return next;
}

/**
 * 显式同步当前激活的主导航视图路由至 coreStateStore。
 *
 * @param {string} value
 * @param {unknown} [meta]
 * @returns {string}
 */
export function setActiveRoute(value, meta = "setActiveRoute") {
  const next = typeof value === "string" && value.trim() ? value.trim() : "sessions";
  coreStateStore.patchState({ activeRoute: next }, meta);
  return next;
}

/**
 * 从当前模块级共享变量与 session 元信息采集核心状态镜像，确保通过旧单行 setter 写入后也能无损收敛到 Store。
 *
 * @returns {CoreRuntimeStatePatch}
 */
function readLegacyCoreStateMirror() {
  const current = coreStateStore.getState();
  const sessionRecord = /** @type {(SessionState & { serverVersion?: string, appVersion?: string, version?: string }) | null} */ (session);
  const serverVersion = typeof sessionRecord?.serverVersion === "string"
    ? sessionRecord.serverVersion
    : (typeof sessionRecord?.version === "string" ? sessionRecord.version : current.serverVersion);
  const appVersion = typeof sessionRecord?.appVersion === "string"
    ? sessionRecord.appVersion
    : current.appVersion;
  return {
    connected: Boolean(connected),
    transportConnected: transportConnected == null ? null : Boolean(transportConnected),
    busy: Boolean(busy),
    stopping: Boolean(stopping),
    pageLeaving: Boolean(pageLeaving),
    pageVisible: typeof document !== "undefined" ? !document.hidden : current.pageVisible,
    nativeConnectionVersion: Number.isFinite(nativeConnectionVersion) ? nativeConnectionVersion : 0,
    serverVersion,
    appVersion,
    readOnly: Boolean(session?.readOnly === true || session?.device?.readOnly === true),
    deviceId: typeof session?.device?.id === "string" ? session.device.id : "",
    sidebar
  };
}

/**
 * 将既有模块级状态与可选增量 patch 原子同步至 coreStateStore；
 * 当 patch 显式传入连接/任务/离开字段时反向同步模块级导出变量，保障新旧消费者口径一致。
 *
 * @param {CoreRuntimeStatePatch | null | undefined} [patch]
 * @param {unknown} [meta]
 * @returns {boolean}
 */
export function syncCoreStateStore(patch = null, meta) {
  /** @type {CoreRuntimeStatePatch} */
  const nextPatch = readLegacyCoreStateMirror();
  if (patch && typeof patch === "object") {
    if (typeof patch.connected === "boolean") {
      connected = patch.connected;
      nextPatch.connected = patch.connected;
    }
    if (patch.transportConnected !== undefined) {
      transportConnected = patch.transportConnected == null ? null : Boolean(patch.transportConnected);
      nextPatch.transportConnected = transportConnected;
    }
    if (typeof patch.connecting === "boolean") {
      nextPatch.connecting = patch.connecting;
    }
    if (typeof patch.busy === "boolean") {
      busy = patch.busy;
      nextPatch.busy = patch.busy;
    }
    if (typeof patch.stopping === "boolean") {
      stopping = patch.stopping;
      nextPatch.stopping = patch.stopping;
    }
    if (typeof patch.pageLeaving === "boolean") {
      pageLeaving = patch.pageLeaving;
      nextPatch.pageLeaving = patch.pageLeaving;
    }
    if (typeof patch.pageVisible === "boolean") {
      nextPatch.pageVisible = patch.pageVisible;
    }
    if (typeof patch.activeRoute === "string") {
      nextPatch.activeRoute = patch.activeRoute;
    }
    if (typeof patch.nativeConnectionVersion === "number" && Number.isFinite(patch.nativeConnectionVersion)) {
      nativeConnectionVersion = patch.nativeConnectionVersion;
      nextPatch.nativeConnectionVersion = patch.nativeConnectionVersion;
    }
    if (typeof patch.serverVersion === "string") {
      nextPatch.serverVersion = patch.serverVersion;
    }
    if (typeof patch.appVersion === "string") {
      nextPatch.appVersion = patch.appVersion;
    }
    if (typeof patch.readOnly === "boolean") {
      nextPatch.readOnly = patch.readOnly;
    }
    if (typeof patch.deviceId === "string") {
      nextPatch.deviceId = patch.deviceId;
    }
    if (patch.sidebar !== undefined) {
      sidebar = patch.sidebar;
      nextPatch.sidebar = patch.sidebar;
    }
  }
  return coreStateStore.patchState(nextPatch, meta);
}

/**
 * 响应式连接态写入桥接：在事务批处理内同步连接状态、传输层在线态、重连过渡态与服务端/应用版本。
 *
 * @param {{
 *   connected?: boolean,
 *   transportConnected?: boolean | null,
 *   connecting?: boolean,
 *   nativeConnectionVersion?: number,
 *   serverVersion?: string,
 *   appVersion?: string
 * }} patch
 * @param {unknown} [meta]
 * @returns {boolean}
 */
export function updateConnectionState(patch, meta = "connection") {
  return coreStateStore.batch(() => syncCoreStateStore(patch, meta));
}

/**
 * 获取当前不可变核心运行时状态快照。
 *
 * @returns {CoreRuntimeState}
 */
export function getCoreState() {
  return coreStateStore.getState();
}

/**
 * 获取核心运行时状态 Store 的单调递增版本号。
 *
 * @returns {number}
 */
export function getCoreStateRevision() {
  return coreStateStore.getRevision();
}

/**
 * 订阅核心运行时状态全量变更，返回幂等退订函数。
 *
 * @param {import("./store.js").StoreListener<CoreRuntimeState>} listener
 * @returns {() => void}
 */
export function subscribeCoreState(listener) {
  return coreStateStore.subscribe(listener);
}

/**
 * 选择性订阅核心运行时状态的派生切片，仅在切片值变化时触发通知。
 *
 * @template T
 * @param {import("./store.js").StoreSelector<CoreRuntimeState, T>} selector
 * @param {import("./store.js").SelectorListener<T>} listener
 * @param {((a: T, b: T) => boolean) | import("./store.js").SelectorSubscribeOptions<T>} [equalsOrOptions]
 * @returns {() => void}
 */
export function subscribeCoreStateSelector(selector, listener, equalsOrOptions) {
  return coreStateStore.subscribeSelector(selector, listener, equalsOrOptions);
}

/**
 * 事务批处理：合并多次核心状态更新为单次订阅派发。
 *
 * @template R
 * @param {() => R} fn
 * @returns {R}
 */
export function batchCoreState(fn) {
  return coreStateStore.batch(fn);
}

/**
 * 重置核心运行时状态 Store 至初始化基线快照，并同步归零基础状态标志。
 *
 * @param {unknown} [meta]
 * @returns {boolean}
 */
export function resetCoreStateStore(meta = "reset") {
  session = null;
  sidebar = null;
  connected = false;
  transportConnected = null;
  busy = false;
  stopping = false;
  pageLeaving = false;
  nativeConnectionVersion = 0;
  return coreStateStore.reset(meta);
}
