// 上层动作入口：刷新输入区、切换会话、重新读取、渲染侧栏与正文等跨功能调用。
// 下层模块从这里调用，实现由 app.js 启动时 registerActions 注册，避免下层 import 上层形成循环依赖；
// 未注册就调用会直接抛错，暴露装配遗漏。新增动作：在此更新 ACTION_NAMES、ActionRegistry 与同名转发函数，
// 并在 app.js 的 registerActions 中注册实现。

/**
 * @typedef {Object} CloseComposerMenusOptions
 * @property {boolean} [keepContextUsage]
 * @property {unknown} [exceptPane]
 */

/**
 * @typedef {Object} LoadModelsOptions
 * @property {boolean} [includeAvailable]
 * @property {boolean} [syncFromComposer]
 * @property {boolean} [background]
 * @property {boolean} [allowStaleCache]
 * @property {unknown} [context]
 */

/**
 * @typedef {Object} LoadSidebarOptions
 * @property {boolean} [fresh]
 * @property {string} [resourcePriority]
 * @property {boolean} [_clearableBackoff]
 */

/**
 * @typedef {Object} LoadSkillChoicesOptions
 * @property {boolean} [force]
 * @property {boolean} [background]
 * @property {((value: unknown) => boolean) | null} [forceRefreshIf]
 */

/**
 * @typedef {Object} LoadPaneSkillChoicesOptions
 * @property {boolean} [force]
 * @property {boolean} [background]
 */

/**
 * @typedef {Object} RefreshSkillCatalogOptions
 * @property {boolean} [reload]
 */

/**
 * @typedef {Object} SaveSharedSettingsOptions
 * @property {boolean} [initialize]
 * @property {unknown} [base]
 * @property {number | null} [expectedRevision]
 */

/**
 * @typedef {Object} MutateActionOptions
 * @property {boolean} [reliable]
 * @property {string | null} [receiptId]
 * @property {unknown} [recoveryData]
 * @property {unknown} [recoveryDraft]
 * @property {unknown} [timing]
 */

/**
 * @typedef {Object} RetryConnectionRecoveryOptions
 * @property {boolean} [suppressStreamErrors]
 * @property {boolean} [recoveryProbe]
 * @property {boolean} [quiet]
 * @property {boolean} [preserveGrace]
 * @property {string} [reason]
 */

/**
 * @typedef {Object} SelectThreadOptions
 * @property {boolean} [closeSidebar]
 * @property {boolean} [force]
 * @property {unknown} [relatedView]
 * @property {boolean} [replaceHistory]
 * @property {unknown} [initialThread]
 * @property {boolean} [preparedView]
 * @property {((...args: any[]) => unknown) | null} [onViewReady]
 * @property {boolean} [focusSideInput]
 */

/**
 * @typedef {Object} ShowWelcomeOptions
 * @property {boolean} [startNew]
 * @property {boolean} [clearHash]
 */

/**
 * @typedef {Object} StartNewChatOptions
 * @property {boolean} [focus]
 * @property {boolean} [closeSidebar]
 */

/**
 * @typedef {Object} ActionRegistry
 * @property {(id: string, result: unknown, readVersion?: number, payload?: unknown, pane?: unknown) => unknown} applyQueuedSendResult
 * @property {(options?: CloseComposerMenusOptions) => void} closeComposerMenus
 * @property {(force?: boolean, options?: LoadModelsOptions) => Promise<unknown>} loadModels
 * @property {(cursor?: string | null, options?: LoadSidebarOptions) => Promise<unknown>} loadSidebar
 * @property {(scope: string, payload?: unknown, options?: LoadSkillChoicesOptions) => Promise<unknown>} loadSkillChoices
 * @property {(scope: string, payload?: unknown, options?: LoadPaneSkillChoicesOptions) => Promise<unknown>} loadPaneSkillChoices
 * @property {(options?: RefreshSkillCatalogOptions) => Promise<unknown>} refreshSkillCatalog
 * @property {(detail?: { [key: string]: unknown }) => Promise<unknown>} refreshSharedSettings
 * @property {(patch: { [key: string]: unknown }, options?: SaveSharedSettingsOptions) => Promise<unknown>} saveSharedSettings
 * @property {(value?: unknown) => unknown} syncSharedSettings
 * @property {(params?: { [key: string]: unknown }) => unknown} receiveSharedSettings
 * @property {() => Element | null | void} messageEditor
 * @property {(action: string, payload?: { [key: string]: unknown }, options?: MutateActionOptions) => Promise<unknown>} mutate
 * @property {(event: unknown) => unknown} receive
 * @property {() => Promise<unknown>} reconnectChangedAuthorization
 * @property {() => Promise<unknown>} reloadThread
 * @property {() => void} renderApprovals
 * @property {(item: unknown, previous?: unknown, inActivity?: boolean, running?: boolean, itemKey?: string, ctx?: unknown) => unknown} renderItem
 * @property {(keepScroll?: boolean, paneCtx?: unknown) => void} renderMessages
 * @property {(rootOverride?: Element | null, pane?: unknown) => void} renderQueueArea
 * @property {(root: Element | null, threadId: string, editId: string, pane?: unknown) => void} renderQueuedEditRecoveryControls
 * @property {() => void} renderSidebar
 * @property {() => void} requireAuthentication
 * @property {(current?: unknown, nativeEvidence?: boolean) => Promise<unknown> | unknown} resolvePending
 * @property {(options?: RetryConnectionRecoveryOptions) => Promise<unknown> | void} retryConnectionRecovery
 * @property {() => void} scheduleMessages
 * @property {(turnId: string, item: unknown) => void} scheduleStreamItemUpdate
 * @property {(id: string, options?: SelectThreadOptions) => Promise<unknown>} selectThread
 * @property {() => unknown} shell
 * @property {(options?: ShowWelcomeOptions) => void} showWelcome
 * @property {(projectId?: string | null, options?: StartNewChatOptions) => Promise<unknown> | void} startNewChat
 * @property {(options?: { [key: string]: unknown }) => void} updateComposer
 */

/** @typedef {keyof ActionRegistry} ActionName */
/** @typedef {{ [K in ActionName]?: ActionRegistry[K] }} PartialActionRegistry */

/**
 * @template {ActionName} K
 * @typedef {ActionRegistry[K] extends (...args: infer P) => any ? P : never} ActionArgs
 */

/**
 * @template {ActionName} K
 * @typedef {ActionRegistry[K] extends (...args: any[]) => infer R ? R : never} ActionReturn
 */

// 显式收口允许注册的上层动作契约白名单，防止装配期拼错动作名静默写入幽灵键。
/** @type {readonly ActionName[]} */
export const ACTION_NAMES = Object.freeze([
  "applyQueuedSendResult",
  "closeComposerMenus",
  "loadModels",
  "loadSidebar",
  "loadSkillChoices",
  "loadPaneSkillChoices",
  "refreshSkillCatalog",
  "refreshSharedSettings",
  "saveSharedSettings",
  "syncSharedSettings",
  "receiveSharedSettings",
  "messageEditor",
  "mutate",
  "receive",
  "reconnectChangedAuthorization",
  "reloadThread",
  "renderApprovals",
  "renderItem",
  "renderMessages",
  "renderQueueArea",
  "renderQueuedEditRecoveryControls",
  "renderSidebar",
  "requireAuthentication",
  "resolvePending",
  "retryConnectionRecovery",
  "scheduleMessages",
  "scheduleStreamItemUpdate",
  "selectThread",
  "shell",
  "showWelcome",
  "startNewChat",
  "updateComposer",
]);

/** @type {Set<string>} */
const KNOWN_ACTION_NAMES = new Set<any>(ACTION_NAMES);

/** @type {Map<ActionName, (...args: any[]) => any>} */
const implementations = new Map<any, any>();

/**
 * @param {string} name
 * @returns {name is ActionName}
 */
function isKnownActionName(name?: any): any {
  return KNOWN_ACTION_NAMES.has(name);
}

/**
 * 注册上层动作实现（支持单测局部注册，但强制校验动作名归属白名单且实现为函数）。
 *
 * @param {PartialActionRegistry} entries
 * @returns {void}
 */
export function registerActions(entries?: any): any {
  if (!entries || typeof entries !== "object") {
    throw new TypeError("registerActions 需要传入动作映射对象");
  }
  for (const [name, action] of Object.entries(entries)) {
    if (!isKnownActionName(name)) {
      throw new Error(`未知的上层动作：${name}`);
    }
    if (typeof action !== "function") {
      throw new TypeError(`上层动作实现必须是函数：${name}`);
    }
    implementations.set(name, action);
  }
}

/**
 * @template {ActionName} K
 * @param {K} name
 * @param {ActionArgs<K>} args
 * @returns {ActionReturn<K>}
 */
function run(name?: any, args?: any): any {
  const action: any = implementations.get(name);
  if (!action) throw new Error(`上层动作尚未注册：${name}`);
  return action(...args);
}

/** @param {ActionArgs<"applyQueuedSendResult">} args @returns {ActionReturn<"applyQueuedSendResult">} */
export function applyQueuedSendResult(...args: any[]): any {
  return run("applyQueuedSendResult", args);
} // features/queue/queue.js
/** @param {ActionArgs<"closeComposerMenus">} args @returns {ActionReturn<"closeComposerMenus">} */
export function closeComposerMenus(...args: any[]): any {
  return run("closeComposerMenus", args);
} // features/composer/composer-menus.js
/** @param {ActionArgs<"loadModels">} args @returns {ActionReturn<"loadModels">} */
export function loadModels(...args: any[]): any {
  return run("loadModels", args);
} // features/composer/models.js
/** @param {ActionArgs<"loadSidebar">} args @returns {ActionReturn<"loadSidebar">} */
export function loadSidebar(...args: any[]): any {
  return run("loadSidebar", args);
} // features/sidebar/list.js
/** @param {ActionArgs<"loadSkillChoices">} args @returns {ActionReturn<"loadSkillChoices">} */
export function loadSkillChoices(...args: any[]): any {
  return run("loadSkillChoices", args);
} // features/composer/skills.js
/** @param {ActionArgs<"loadPaneSkillChoices">} args @returns {ActionReturn<"loadPaneSkillChoices">} */
export function loadPaneSkillChoices(...args: any[]): any {
  return run("loadPaneSkillChoices", args);
} // features/composer/skills.js
/** @param {ActionArgs<"refreshSkillCatalog">} args @returns {ActionReturn<"refreshSkillCatalog">} */
export function refreshSkillCatalog(...args: any[]): any {
  return run("refreshSkillCatalog", args);
} // features/composer/skills.js
/** @param {ActionArgs<"refreshSharedSettings">} args @returns {ActionReturn<"refreshSharedSettings">} */
export function refreshSharedSettings(...args: any[]): any {
  return run("refreshSharedSettings", args);
}
/** @param {ActionArgs<"saveSharedSettings">} args @returns {ActionReturn<"saveSharedSettings">} */
export function saveSharedSettings(...args: any[]): any {
  return run("saveSharedSettings", args);
}
/** @param {ActionArgs<"syncSharedSettings">} args @returns {ActionReturn<"syncSharedSettings">} */
export function syncSharedSettings(...args: any[]): any {
  return run("syncSharedSettings", args);
}
/** @param {ActionArgs<"receiveSharedSettings">} args @returns {ActionReturn<"receiveSharedSettings">} */
export function receiveSharedSettings(...args: any[]): any {
  return run("receiveSharedSettings", args);
}
/** @param {ActionArgs<"messageEditor">} args @returns {ActionReturn<"messageEditor">} */
export function messageEditor(...args: any[]): any {
  return run("messageEditor", args);
} // features/messages/message-edit.js
/** @param {ActionArgs<"mutate">} args @returns {ActionReturn<"mutate">} */
export function mutate(...args: any[]): any {
  return run("mutate", args);
} // features/conversation/pending.js
/** @param {ActionArgs<"receive">} args @returns {ActionReturn<"receive">} */
export function receive(...args: any[]): any {
  return run("receive", args);
} // features/conversation/events.js
/** @param {ActionArgs<"reconnectChangedAuthorization">} args @returns {ActionReturn<"reconnectChangedAuthorization">} */
export function reconnectChangedAuthorization(...args: any[]): any {
  return run("reconnectChangedAuthorization", args);
} // features/session/lifecycle.js
/** @param {ActionArgs<"reloadThread">} args @returns {ActionReturn<"reloadThread">} */
export function reloadThread(...args: any[]): any {
  return run("reloadThread", args);
} // features/conversation/history.js
/** @param {ActionArgs<"renderApprovals">} args @returns {ActionReturn<"renderApprovals">} */
export function renderApprovals(...args: any[]): any {
  return run("renderApprovals", args);
} // features/approvals.js
/** @param {ActionArgs<"renderItem">} args @returns {ActionReturn<"renderItem">} */
export function renderItem(...args: any[]): any {
  return run("renderItem", args);
} // features/messages/items.js
/** @param {ActionArgs<"renderMessages">} args @returns {ActionReturn<"renderMessages">} */
export function renderMessages(...args: any[]): any {
  return run("renderMessages", args);
} // features/conversation/history-view.js
/** @param {ActionArgs<"renderQueueArea">} args @returns {ActionReturn<"renderQueueArea">} */
export function renderQueueArea(...args: any[]): any {
  return run("renderQueueArea", args);
} // features/queue/queue.js
/** @param {ActionArgs<"renderQueuedEditRecoveryControls">} args @returns {ActionReturn<"renderQueuedEditRecoveryControls">} */
export function renderQueuedEditRecoveryControls(...args: any[]): any {
  return run("renderQueuedEditRecoveryControls", args);
} // features/queue/queued-edit-recovery.js
/** @param {ActionArgs<"renderSidebar">} args @returns {ActionReturn<"renderSidebar">} */
export function renderSidebar(...args: any[]): any {
  return run("renderSidebar", args);
} // features/sidebar/list.js
/** @param {ActionArgs<"requireAuthentication">} args @returns {ActionReturn<"requireAuthentication">} */
export function requireAuthentication(...args: any[]): any {
  return run("requireAuthentication", args);
} // features/session/login.js
/** @param {ActionArgs<"resolvePending">} args @returns {ActionReturn<"resolvePending">} */
export function resolvePending(...args: any[]): any {
  return run("resolvePending", args);
} // features/conversation/pending.js
/** @param {ActionArgs<"retryConnectionRecovery">} args @returns {ActionReturn<"retryConnectionRecovery">} */
export function retryConnectionRecovery(...args: any[]): any {
  return run("retryConnectionRecovery", args);
} // features/session/page-lifecycle.js
/** @param {ActionArgs<"scheduleMessages">} args @returns {ActionReturn<"scheduleMessages">} */
export function scheduleMessages(...args: any[]): any {
  return run("scheduleMessages", args);
} // features/conversation/history-view.js
/** @param {ActionArgs<"scheduleStreamItemUpdate">} args @returns {ActionReturn<"scheduleStreamItemUpdate">} */
export function scheduleStreamItemUpdate(...args: any[]): any {
  return run("scheduleStreamItemUpdate", args);
} // features/conversation/history-view.js
/** @param {ActionArgs<"selectThread">} args @returns {ActionReturn<"selectThread">} */
export function selectThread(...args: any[]): any {
  return run("selectThread", args);
} // features/conversation/selection.js
/** @param {ActionArgs<"shell">} args @returns {ActionReturn<"shell">} */
export function shell(...args: any[]): any {
  return run("shell", args);
} // features/shell.js
/** @param {ActionArgs<"showWelcome">} args @returns {ActionReturn<"showWelcome">} */
export function showWelcome(...args: any[]): any {
  return run("showWelcome", args);
} // features/conversation/selection.js
/** @param {ActionArgs<"startNewChat">} args @returns {ActionReturn<"startNewChat">} */
export function startNewChat(...args: any[]): any {
  return run("startNewChat", args);
}
/** @param {ActionArgs<"updateComposer">} args @returns {ActionReturn<"updateComposer">} */
export function updateComposer(...args: any[]): any {
  return run("updateComposer", args);
} // features/composer/composer.js
