// 跨领域共享的应用级运行状态。
// 主会话面板持有的字段（selectedId / thread / turns / creating / selectionVersion / selectionToken 等）
// 唯一归主面板实例（ConversationPane）持有，其余模块通过 core/pane-registry.js 的 readMainSessionState() 只读访问。

import { $ } from "../ui/dom.js";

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

// 保留单行 setter 签名格式，确保既有测试辅助 scripts/harness-source.mjs 的 setter 提取正则持续生效。
/**
 * @param {SessionState | null} value
 * @returns {SessionState | null}
 */
export function setSession(value) { return session = value; }

/**
 * @param {SidebarState | null} value
 * @returns {SidebarState | null}
 */
export function setSidebar(value) { return sidebar = value; }

/** @type {boolean} */
export let connected = false;

/** @type {boolean} */
export let busy = false;

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setConnected(value) { return connected = value; }

// 传输层在线（浏览器 <-> Harness WS/网络在线），独立于主面板当前所选后端的服务可用状态；
// 初始为 null，表示尚未由连接层接管（兼容仅直接设置 connected 的独立单元测试）。
/** @type {boolean | null} */
export let transportConnected = null;

/**
 * @param {boolean | null | undefined} value
 * @returns {boolean | null}
 */
export function setTransportConnected(value) { return transportConnected = value == null ? null : !!value; }

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setBusy(value) { return busy = value; }

/** @type {number} */
export let nativeConnectionVersion = 0;

/**
 * @param {number} value
 * @returns {number}
 */
export function setNativeConnectionVersion(value) { return nativeConnectionVersion = value; }

/** @type {boolean} */
export let pageLeaving = false;

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setPageLeaving(value) { return pageLeaving = value; }

/** @type {boolean} */
export let stopping = false;

/**
 * @param {boolean} value
 * @returns {boolean}
 */
export function setStopping(value) { return stopping = value; }
