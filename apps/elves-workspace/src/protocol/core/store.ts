// ARCH-003 核心状态原语：零依赖、零 DOM 耦合的响应式不可变 Store。
// 特点：单向写通道、浅比较/自定义 equals 变更去重、单调递增 revision 版本号（防竞态回写与盲目重绘）、
// 细粒度选择器订阅与异常安全的事务批处理（batch）。
// 模块分层约束：纯 core 层基础设施，严禁反向导入 features/ 或 ui/。

import { isPlainObject } from "../../../../../assets/harness/format.js";

/**
 * 浅比较两个快照或切片值是否等价：
 * - 原始值与同引用按 Object.is 比较（兼容 NaN 与 +0/-0）；
 * - 数组按长度与逐项 Object.is 比较；
 * - 普通对象按自有可枚举键集合与逐键 Object.is 比较；
 * - 其余内建对象/类实例（如 Date/Map/Set）仅在同引用时视为相等，避免误判。
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function shallowEqual(a?: any, b?: any): any {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i: any = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA: any = Object.keys(a);
  const keysB: any = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i: any = 0; i < keysA.length; i += 1) {
    const key: any = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, key) || !Object.is(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

/**
 * 为普通对象或数组生成顶层不可变浅快照，避免调用方持有旧引用后原地篡改 Store 内部状态。
 *
 * @template S
 * @param {S} value
 * @param {boolean} shouldFreeze
 * @returns {S}
 */
function toSnapshot(value?: any, shouldFreeze?: any): any {
  if (!shouldFreeze) return value;
  if (Array.isArray(value)) {
    return /** @type {S} */ (/** @type {unknown} */ (Object.freeze([...value])));
  }
  if (isPlainObject(value)) {
    return /** @type {S} */ (/** @type {unknown} */ (Object.freeze({ ...value })));
  }
  return value;
}

/**
 * @typedef {Object} StoreChangeContext
 * @property {number} revision - 本次变更后的单调递增版本号
 * @property {number} prevRevision - 变更前（或批处理开始前）的版本号
 * @property {unknown} meta - 调用方附带的变更元信息（如来源、动作名）
 */

/**
 * @template S
 * @typedef {(nextState: S, prevState: S, context: StoreChangeContext) => void} StoreListener
 */

/**
 * @template S
 * @template T
 * @typedef {(state: S) => T} StoreSelector
 */

/**
 * @template T
 * @typedef {(nextValue: T, prevValue: T, context: StoreChangeContext) => void} SelectorListener
 */

/**
 * @template S
 * @typedef {{
 *   equals?: (a: S, b: S) => boolean,
 *   freeze?: boolean,
 *   onNotificationError?: (error: unknown, originalError: unknown) => void
 * }} StoreOptions
 */

/**
 * @template T
 * @typedef {{ equals?: (a: T, b: T) => boolean, fireImmediately?: boolean }} SelectorSubscribeOptions
 */

/**
 * @template S
 * @typedef {{ [K in keyof S]?: S[K] }} StatePatch
 */

/**
 * @template S
 * @typedef {(prevState: S) => S | undefined} StateUpdater
 */

/**
 * @template S
 * @typedef {Object} Store
 * @property {() => S} getState - 获取当前只读状态快照引用
 * @property {() => number} getRevision - 获取单调递增的状态版本号（初始为 0，无变更不递增）
 * @property {(nextOrUpdater: S | StatePatch<S> | StateUpdater<S>, meta?: unknown) => boolean} setState - 单向写入口，支持对象 patch、完整新值或函数 updater；返回是否真实发生状态变更
 * @property {(partial: StatePatch<S>, meta?: unknown) => boolean} patchState - 对普通对象状态做浅合并补丁更新；无变化时不递增 revision 也不通知
 * @property {(meta?: unknown) => boolean} reset - 重置为初始化基线快照；若当前已与基线等价则无操作
 * @property {(listener: StoreListener<S>) => () => void} subscribe - 订阅全部状态变更，返回幂等退订函数
 * @property {<T>(selector: StoreSelector<S, T>, listener: SelectorListener<T>, equalsOrOptions?: ((a: T, b: T) => boolean) | SelectorSubscribeOptions<T>) => () => void} subscribeSelector - 选择性订阅派生切片，仅在切片值变化时通知，返回幂等退订函数
 * @property {<R>(fn: () => R) => R} batch - 事务批处理，将多次 setState 合并为单次通知并保证异常安全释放批状态
 * @property {() => number} getSubscriberCount - 返回当前活跃订阅者数量（便于诊断与泄漏检测）
 */

/**
 * 按注册快照安全分发变更事件（trampoline 队列）：
 * 遍历中若订阅者重入 setState / patchState / reset，状态与 revision 立即同步提交，
 * 但后续通知压入 FIFO 队列，待当前轮次结束后按严格递增 revision 顺序依次派发，
 * 杜绝后续监听器「先收到 rev 2 再收到过时 rev 1」的乱序现象，同时允许回调内退订其他订阅者。
 *
 * @template S
 * @param {Set<{ listener: StoreListener<S>, active: boolean, minRevision: number }>} subscribers
 */
function createStoreNotifier(subscribers: Set<any>): (nextState?: any, prevState?: any, context?: any) => void {
  /** @type {Array<{ nextState: S, prevState: S, context: StoreChangeContext }>} */
  const pendingNotifications: any = [];
  /** @type {boolean} */
  let notifying: any = false;

  return function notify(nextState?: any, prevState?: any, context?: any): any {
    if (!subscribers.size && !notifying) return;
    pendingNotifications.push({ nextState, prevState, context });
    if (notifying) return;
    notifying = true;
    let head: any = 0;
    /** @type {unknown[]} */
    const listenerErrors: any = [];
    try {
      while (head < pendingNotifications.length) {
        const item: any = pendingNotifications[head];
        head += 1;
        if (!subscribers.size) continue;
        const entries: any = [...subscribers];
        for (let i: any = 0; i < entries.length; i += 1) {
          const entry: any = entries[i];
          if (!entry.active) continue;
          // 回归防护（P1-1）：订阅代次门禁，确保在回调重入 setState 后动态注册的新订阅者
          // 绝不会收到注册前或注册当下已提交的旧版本事件，消除跨版本倒退抖动。
          if (item.context.revision <= entry.minRevision) continue;
          try {
            entry.listener(item.nextState, item.prevState, item.context);
          } catch (error: any) {
            // 受控异常隔离：单个订阅者抛错不中断同轮剩余订阅者，也不丢弃 pendingNotifications 中已提交的后续版本，
            // 全部派发结束后统一上报首个或聚合异常。
            listenerErrors.push(error);
          }
        }
      }
    } finally {
      pendingNotifications.length = 0;
      notifying = false;
    }
    if (listenerErrors.length === 1) {
      throw listenerErrors[0];
    }
    if (listenerErrors.length > 1) {
      throw new AggregateError(listenerErrors, `Store 通知期间有 ${listenerErrors.length} 个订阅者抛出异常`);
    }
  };
}

function reportBatchNotificationError(notifyError: any, batchError: any, onNotificationError: any): void {
  if (onNotificationError) {
    try {
      onNotificationError(notifyError, batchError);
    } catch {
      // 防止诊断回调本身二次抛错覆写事务体原始异常
    }
  } else if (typeof console !== "undefined" && typeof console.error === "function") {
    console.error("[core/store] batch 事务抛错后派发订阅通知失败：", notifyError);
  }
}

/**
 * 创建轻量零依赖响应式 Store。
 *
 * @template S
 * @param {S} initialState - 初始状态（普通对象与数组默认生成顶层冻结快照）
 * @param {StoreOptions<S>} [options]
 * @returns {Store<S>}
 */
export function createStore(initialState?: any, options: any = {}): any {
  const equals: any = typeof options?.equals === "function" ? options.equals : shallowEqual;
  const shouldFreeze = options?.freeze !== false;
  const onNotificationError: any = typeof options?.onNotificationError === "function" ? options.onNotificationError : null;

  /** @type {S} */
  const initialSnapshot: any = toSnapshot(initialState, shouldFreeze);
  /** @type {S} */
  let currentState: any = initialSnapshot;
  /** @type {number} */
  let revision: any = 0;

  /** @type {Set<{ listener: StoreListener<S>, active: boolean, minRevision: number }>} */
  const subscribers = new Set<any>();

  /** @type {number} */
  let batchDepth: any = 0;
  /** @type {boolean} */
  let batchDirty: any = false;
  /** @type {S} */
  let batchStartState: any = currentState;
  /** @type {number} */
  let batchStartRevision: any = revision;
  /** @type {unknown} */
  let batchLastMeta: any = undefined;

  const notify = createStoreNotifier(subscribers);

  /**
   * 统一提交已解析的新状态：执行等价性去重、冻结快照、单调推进 revision 并派发或记账批通知。
   *
   * @param {S} candidate
   * @param {unknown} meta
   * @returns {boolean}
   */
  function commit(candidate?: any, meta?: any): any {
    if (equals(currentState, candidate)) return false;
    const prevState = currentState;
    const prevRevision = revision;
    currentState = toSnapshot(candidate, shouldFreeze);
    revision = prevRevision + 1;

    if (batchDepth > 0) {
      batchDirty = true;
      batchLastMeta = meta;
      return true;
    }

    notify(currentState, prevState, {
      revision,
      prevRevision,
      meta,
    });
    return true;
  }

  /**
   * @returns {S}
   */
  function getState(): any {
    return currentState;
  }

  /**
   * @returns {number}
   */
  function getRevision(): any {
    return revision;
  }

  /**
   * @param {S | StatePatch<S> | StateUpdater<S>} nextOrUpdater
   * @param {unknown} [meta]
   * @returns {boolean}
   */
  function setState(nextOrUpdater?: any, meta?: any): any {
    if (typeof nextOrUpdater === "function") {
      const updater = /** @type {StateUpdater<S>} */ (nextOrUpdater);
      const nextValue: any = updater(currentState);
      if (nextValue === undefined) return false;
      return commit(nextValue, meta);
    }
    if (isPlainObject(currentState) && isPlainObject(nextOrUpdater)) {
      const merged = /** @type {S} */ (/** @type {unknown} */ ({ ...currentState, ...nextOrUpdater }));
      return commit(merged, meta);
    }
    return commit(/** @type {S} */ (nextOrUpdater), meta);
  }

  /**
   * @param {StatePatch<S>} partial
   * @param {unknown} [meta]
   * @returns {boolean}
   */
  function patchState(partial?: any, meta?: any): any {
    if (!isPlainObject(partial)) return false;
    if (!isPlainObject(currentState)) {
      throw new TypeError("patchState 仅支持普通对象类型的 Store 状态");
    }
    const keys: any = Object.keys(partial);
    if (!keys.length) return false;
    const merged = /** @type {S} */ (/** @type {unknown} */ ({ ...currentState, ...partial }));
    return commit(merged, meta);
  }

  /**
   * @param {unknown} [meta]
   * @returns {boolean}
   */
  function reset(meta?: any): any {
    return commit(initialSnapshot, meta);
  }

  /**
   * @param {StoreListener<S>} listener
   * @returns {() => void}
   */
  function subscribe(listener?: any): any {
    if (typeof listener !== "function") {
      throw new TypeError("subscribe 需要传入监听函数");
    }
    // 记录注册瞬间的 revision 作为订阅代次下界，仅接收严格晚于该版本的后续变更。
    const entry: any = { listener, active: true, minRevision: revision };
    subscribers.add(entry);
    return function unsubscribe(): any {
      if (!entry.active) return;
      entry.active = false;
      subscribers.delete(entry);
    };
  }

  /**
   * @template T
   * @param {StoreSelector<S, T>} selector
   * @param {SelectorListener<T>} listener
   * @param {((a: T, b: T) => boolean) | SelectorSubscribeOptions<T>} [equalsOrOptions]
   * @returns {() => void}
   */
  function subscribeSelector(selector?: any, listener?: any, equalsOrOptions?: any): any {
    if (typeof selector !== "function") {
      throw new TypeError("subscribeSelector 需要传入 selector 函数");
    }
    if (typeof listener !== "function") {
      throw new TypeError("subscribeSelector 需要传入 listener 函数");
    }
    const sliceEquals: any =
      typeof equalsOrOptions === "function" ? equalsOrOptions : typeof equalsOrOptions?.equals === "function" ? equalsOrOptions.equals : Object.is;
    const fireImmediately: any = typeof equalsOrOptions === "object" && equalsOrOptions !== null && equalsOrOptions.fireImmediately === true;

    /** @type {T} */
    let prevSlice: any = selector(currentState);
    if (fireImmediately) {
      const initialRevision = revision;
      listener(prevSlice, prevSlice, {
        revision: initialRevision,
        prevRevision: initialRevision,
        meta: undefined,
      });
      // 若 fireImmediately 回调内部重入 setState，必须将基线 prevSlice 同步至最新状态，
      // 避免过时 prevSlice 在后续回切时误判等价而吞掉真实变更。
      prevSlice = selector(currentState);
    }

    return subscribe((nextState?: any, _prevState?: any, context?: any) => {
      const nextSlice: any = selector(nextState);
      if (sliceEquals(prevSlice, nextSlice)) return;
      const oldSlice = prevSlice;
      prevSlice = nextSlice;
      listener(nextSlice, oldSlice, context);
    });
  }

  /**
   * 合并同一事务块内的多次状态写入为单次通知；
   * 无论 fn 正常返回还是抛出异常，最外层退出时都会优先释放批状态，防止 Store 永久卡死在静默态。
   *
   * @template R
   * @param {() => R} fn
   * @returns {R}
   */
  function batch(fn?: any): any {
    if (typeof fn !== "function") {
      throw new TypeError("batch 需要传入事务回调函数");
    }
    const isOutermost = batchDepth === 0;
    if (isOutermost) {
      batchDirty = false;
      batchStartState = currentState;
      batchStartRevision = revision;
      batchLastMeta = undefined;
    }
    batchDepth += 1;
    let threw: any = false;
    /** @type {unknown} */
    let batchError: any = undefined;
    try {
      return fn();
    } catch (error: any) {
      threw = true;
      batchError = error;
      throw error;
    } finally {
      batchDepth -= 1;
      if (batchDepth <= 0) {
        batchDepth = 0;
        const shouldFlush = batchDirty;
        const startState = batchStartState;
        const startRevision = batchStartRevision;
        const lastMeta = batchLastMeta;
        batchDirty = false;
        batchStartState = currentState;
        batchStartRevision = revision;
        batchLastMeta = undefined;

        if (shouldFlush && !equals(currentState, startState)) {
          const context: any = {
            revision,
            prevRevision: startRevision,
            meta: lastMeta,
          };
          if (threw) {
            // 事务抛错前已提交的状态变更仍需同步订阅者；既不得覆盖事务体原始异常，也不得静默吞掉订阅者异常。
            try {
              notify(currentState, startState, context);
            } catch (notifyError: any) {
              reportBatchNotificationError(notifyError, batchError, onNotificationError);
            }
          } else {
            notify(currentState, startState, context);
          }
        }
      }
    }
  }

  /**
   * @returns {number}
   */
  function getSubscriberCount(): any {
    return subscribers.size;
  }

  return Object.freeze({
    getState,
    getRevision,
    setState,
    patchState,
    reset,
    subscribe,
    subscribeSelector,
    batch,
    getSubscriberCount,
  });
}

// ARCH-R02：只读会话存储同步中（HTTP 503）统一错误码与服务端中文文案辅助。
export const SESSION_STORE_SYNCING_ERROR_CODE = "sessionStoreSyncing";
export const SESSION_STORE_SYNCING_DEFAULT_MESSAGE = "会话记录正在同步中，请稍后重试";
/** @param {any} e */
export const isSessionStoreSyncingError = (e: any) => Boolean(e && e.errorCode === SESSION_STORE_SYNCING_ERROR_CODE);
/** @param {any} e */
export const sessionStoreSyncingMessage = (e: any) =>
  typeof e?.message === "string" && e.message.trim() ? e.message.trim() : SESSION_STORE_SYNCING_DEFAULT_MESSAGE;
