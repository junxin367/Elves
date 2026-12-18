// 跨领域共享的应用级运行状态。
// 主会话面板持有的字段（selectedId / thread / turns / creating / selectionVersion / selectionToken 等）
// 唯一归主面板实例（ConversationPane）持有，其余模块通过 core/pane-registry.js 的 readMainSessionState() 只读访问。
// ARCH-R09：所有已纳入 coreStateStore 的 14 个核心运行态字段均以 coreStateStore 为唯一真相源，
// 不再保留同名模块级 export let 副本或双向同步镜像，读取统一通过导出读取函数或 getCoreState() 完成。

import { $ } from "../ui/host-hooks";
import { createStore } from "./store";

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
 * 统一的模型目录选项契约（跨会话输入区与实例设置复用）。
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
export let session: any = null;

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
 * @property {string} activeRoute - 当前激活的主导航视图路由（如 "sessions" / "remote-access" / "settings"）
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
function createInitialCoreRuntimeState(): any {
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
    sidebar: null,
  };
}

// ARCH-003 / ARCH-R09 响应式核心运行时状态 Store（唯一真相源）：
// 追踪连接态、传输层在线态、页面可见性、主导航路由、侧栏快照与版本信息，支持单调 revision 与细粒度切片订阅；
// 全部 setter 仅写入本 Store，全部读取统一通过 getXxx() / getCoreState() 从本 Store 获取，彻底消除模块变量双写；
// core/ 层严守零顶层 DOM 监听副作用边界，页面可见性与导航路由分别由 features/shell.js 与 features/main-navigation.js 经显式 setter 同步。
/** @type {import("./store.js").Store<CoreRuntimeState>} */
export const coreStateStore = createStore(createInitialCoreRuntimeState());

/**
 * @param {SessionState | null} value
 * @returns {{ readOnly: boolean, deviceId: string, serverVersion: string, appVersion: string }}
 */
function deriveSessionMetaPatch(value?: any): any {
  const s = /** @type {(SessionState & { serverVersion?: string, appVersion?: string, version?: string }) | null} */ (value);
  // 清空会话或切换无版本字段会话时显式清零旧版本号，防跨会话残留。
  return {
    readOnly: Boolean(value?.readOnly === true || value?.device?.readOnly === true),
    deviceId: typeof value?.device?.id === "string" ? value.device.id : "",
    serverVersion: typeof s?.serverVersion === "string" ? s.serverVersion : typeof s?.version === "string" ? s.version : "",
    appVersion: typeof s?.appVersion === "string" ? s.appVersion : "",
  };
}

const sessionSnapshotListeners = new Set<(value: any) => void>();

/**
 * 订阅 /api/session 快照更新（如冷启动后后端连上触发的 syncConnectionState），
 * 让 React 侧 authController 实时同步 capabilities（含 fastMode / serviceFastMode）。
 */
export function subscribeSessionSnapshot(listener: (value: any) => void): () => void {
  sessionSnapshotListeners.add(listener);
  return () => {
    sessionSnapshotListeners.delete(listener);
  };
}

/** @param {SessionState | null} value @returns {SessionState | null} */
export function setSession(value?: any): any {
  session = value;
  coreStateStore.patchState(deriveSessionMetaPatch(value), "setSession");
  for (const listener of sessionSnapshotListeners) listener(value);
  return session;
}

/** @returns {SidebarState | null} */
export function getSidebar(): any {
  return coreStateStore.getState().sidebar;
}
/** @param {SidebarState | null} value @returns {SidebarState | null} */
export function setSidebar(value?: any): any {
  coreStateStore.patchState({ sidebar: value }, "setSidebar");
  return coreStateStore.getState().sidebar;
}

/** @returns {boolean} */
export function getConnected(): any {
  return coreStateStore.getState().connected;
}
/** @param {boolean} value @returns {boolean} */
export function setConnected(value?: any): any {
  const v: any = Boolean(value);
  coreStateStore.patchState({ connected: v }, "setConnected");
  return v;
}

// 传输层在线（浏览器 <-> Harness WS/网络在线），独立于主面板当前所选后端的服务可用状态；初始 null 表示尚未接管。
/** @returns {boolean | null} */
export function getTransportConnected(): any {
  return coreStateStore.getState().transportConnected;
}
/** @param {boolean | null | undefined} value @returns {boolean | null} */
export function setTransportConnected(value?: any): any {
  const v: any = value == null ? null : !!value;
  coreStateStore.patchState({ transportConnected: v }, "setTransportConnected");
  return v;
}

/** @returns {boolean} */
export function getBusy(): any {
  return coreStateStore.getState().busy;
}
/** @param {boolean} value @returns {boolean} */
export function setBusy(value?: any): any {
  const v: any = Boolean(value);
  coreStateStore.patchState({ busy: v }, "setBusy");
  return v;
}

/** @returns {number} */
export function getNativeConnectionVersion(): any {
  return coreStateStore.getState().nativeConnectionVersion;
}

// Codex 健康事件只更新本实例，并让事件前发出的旧会话快照失效，不修改 Harness 传输状态。
export function noteCodexAvailability(available: boolean) {
  if (session) session.serviceConnected = available;
  setNativeConnectionVersion(getNativeConnectionVersion() + 1);
}
/** @param {number} value @returns {number} */
export function setNativeConnectionVersion(value?: any): any {
  const v: any = Number.isFinite(value) ? value : 0;
  coreStateStore.patchState({ nativeConnectionVersion: v }, "setNativeConnectionVersion");
  return v;
}

/** @returns {boolean} */
export function getPageLeaving(): any {
  return coreStateStore.getState().pageLeaving;
}
/** @param {boolean} value @returns {boolean} */
export function setPageLeaving(value?: any): any {
  const v: any = Boolean(value);
  coreStateStore.patchState({ pageLeaving: v }, "setPageLeaving");
  return v;
}

/** @returns {boolean} */
export function getStopping(): any {
  return coreStateStore.getState().stopping;
}
/** @param {boolean} value @returns {boolean} */
export function setStopping(value?: any): any {
  const v: any = Boolean(value);
  coreStateStore.patchState({ stopping: v }, "setStopping");
  return v;
}

/** @param {boolean} value @param {unknown} [meta] @returns {boolean} */
export function setPageVisible(value?: any, meta: any = "setPageVisible"): any {
  const v: any = Boolean(value);
  coreStateStore.patchState({ pageVisible: v }, meta);
  return v;
}

/** @param {string} value @param {unknown} [meta] @returns {string} */
export function setActiveRoute(value?: any, meta: any = "setActiveRoute"): any {
  const next: any = typeof value === "string" && value.trim() ? value.trim() : "sessions";
  coreStateStore.patchState({ activeRoute: next }, meta);
  return next;
}

/**
 * 将 session 派生元信息与可选增量 patch 原子同步至 coreStateStore。
 *
 * @param {CoreRuntimeStatePatch | null | undefined} [patch]
 * @param {unknown} [meta]
 * @returns {boolean}
 */
export function syncCoreStateStore(patch: any = null, meta?: any): any {
  const current: any = coreStateStore.getState();
  const s = /** @type {(SessionState & { serverVersion?: string, appVersion?: string, version?: string }) | null} */ (session);
  /** @type {CoreRuntimeStatePatch} */
  const next: any = {
    pageVisible: typeof document !== "undefined" ? !document.hidden : current.pageVisible,
    serverVersion: typeof s?.serverVersion === "string" ? s.serverVersion : typeof s?.version === "string" ? s.version : current.serverVersion,
    appVersion: typeof s?.appVersion === "string" ? s.appVersion : current.appVersion,
    readOnly: Boolean(session?.readOnly === true || session?.device?.readOnly === true),
    deviceId: typeof session?.device?.id === "string" ? session.device.id : "",
  };
  if (patch && typeof patch === "object") {
    for (const k of /** @type {const} */ (["connected", "connecting", "busy", "stopping", "pageLeaving", "pageVisible", "readOnly"])) {
      if (typeof patch[k] === "boolean") next[k] = patch[k];
    }
    for (const k of /** @type {const} */ (["activeRoute", "serverVersion", "appVersion", "deviceId"])) {
      if (typeof patch[k] === "string") next[k] = patch[k];
    }
    if (patch.transportConnected !== undefined) {
      next.transportConnected = patch.transportConnected == null ? null : Boolean(patch.transportConnected);
    }
    if (typeof patch.nativeConnectionVersion === "number" && Number.isFinite(patch.nativeConnectionVersion)) {
      next.nativeConnectionVersion = patch.nativeConnectionVersion;
    }
    if (patch.sidebar !== undefined) next.sidebar = patch.sidebar;
  }
  return coreStateStore.patchState(next, meta);
}

/**
 * @param {{ connected?: boolean, transportConnected?: boolean | null, connecting?: boolean, nativeConnectionVersion?: number, serverVersion?: string, appVersion?: string }} patch
 * @param {unknown} [meta]
 * @returns {boolean}
 */
export function updateConnectionState(patch?: any, meta: any = "connection"): any {
  return coreStateStore.batch(() => syncCoreStateStore(patch, meta));
}

/** @returns {CoreRuntimeState} */
export function getCoreState(): any {
  return coreStateStore.getState();
}
/** @returns {number} */
export function getCoreStateRevision(): any {
  return coreStateStore.getRevision();
}
/** @param {import("./store.js").StoreListener<CoreRuntimeState>} listener @returns {() => void} */
export function subscribeCoreState(listener?: any): any {
  return coreStateStore.subscribe(listener);
}
/**
 * @template T
 * @param {import("./store.js").StoreSelector<CoreRuntimeState, T>} selector
 * @param {import("./store.js").SelectorListener<T>} listener
 * @param {((a: T, b: T) => boolean) | import("./store.js").SelectorSubscribeOptions<T>} [equalsOrOptions]
 * @returns {() => void}
 */
export function subscribeCoreStateSelector(selector?: any, listener?: any, equalsOrOptions?: any): any {
  return coreStateStore.subscribeSelector(selector, listener, equalsOrOptions);
}
/** @template R @param {() => R} fn @returns {R} */
export function batchCoreState(fn?: any): any {
  return coreStateStore.batch(fn);
}
/** @param {unknown} [meta] @returns {boolean} */
export function resetCoreStateStore(meta: any = "reset"): any {
  session = null;
  return coreStateStore.reset(meta);
}
