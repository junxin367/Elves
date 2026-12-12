// ARCH-003 核心状态原语：零依赖、零 DOM 耦合的响应式不可变 Store。
// 特点：单向写通道、浅比较/自定义 equals 变更去重、单调递增 revision 版本号（防竞态回写与盲目重绘）、
// 细粒度选择器订阅与异常安全的事务批处理（batch）。
// 模块分层约束：纯 core 层基础设施，严禁反向导入 features/ 或 ui/。

/**
 * 判断值是否为普通键值对象（字面量对象或无原型对象）。
 *
 * @param {unknown} value
 * @returns {value is { [key: string]: unknown }}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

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
export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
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
function toSnapshot(value, shouldFreeze) {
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
 * 创建轻量零依赖响应式 Store。
 *
 * @template S
 * @param {S} initialState - 初始状态（普通对象与数组默认生成顶层冻结快照）
 * @param {StoreOptions<S>} [options]
 * @returns {Store<S>}
 */
export function createStore(initialState, options = {}) {
  const equals = typeof options?.equals === "function" ? options.equals : shallowEqual;
  const shouldFreeze = options?.freeze !== false;
  const onNotificationError = typeof options?.onNotificationError === "function"
    ? options.onNotificationError
    : null;

  /** @type {S} */
  const initialSnapshot = toSnapshot(initialState, shouldFreeze);
  /** @type {S} */
  let currentState = initialSnapshot;
  /** @type {number} */
  let revision = 0;

  /** @type {Set<{ listener: StoreListener<S>, active: boolean, minRevision: number }>} */
  const subscribers = new Set();

  /** @type {number} */
  let batchDepth = 0;
  /** @type {boolean} */
  let batchDirty = false;
  /** @type {S} */
  let batchStartState = currentState;
  /** @type {number} */
  let batchStartRevision = revision;
  /** @type {unknown} */
  let batchLastMeta = undefined;

  /** @type {Array<{ nextState: S, prevState: S, context: StoreChangeContext }>} */
  const pendingNotifications = [];
  /** @type {boolean} */
  let notifying = false;

  /**
   * 按注册快照安全分发变更事件（trampoline 队列）：
   * 遍历中若订阅者重入 setState / patchState / reset，状态与 revision 立即同步提交，
   * 但后续通知压入 FIFO 队列，待当前轮次结束后按严格递增 revision 顺序依次派发，
   * 杜绝后续监听器「先收到 rev 2 再收到过时 rev 1」的乱序现象，同时允许回调内退订其他订阅者。
   *
   * @param {S} nextState
   * @param {S} prevState
   * @param {StoreChangeContext} context
   */
  function notify(nextState, prevState, context) {
    if (!subscribers.size && !notifying) return;
    pendingNotifications.push({ nextState, prevState, context });
    if (notifying) return;
    notifying = true;
    let head = 0;
    /** @type {unknown[]} */
    const listenerErrors = [];
    try {
      while (head < pendingNotifications.length) {
        const item = pendingNotifications[head];
        head += 1;
        if (!subscribers.size) continue;
        const entries = [...subscribers];
        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          if (!entry.active) continue;
          // 回归防护（P1-1）：订阅代次门禁，确保在回调重入 setState 后动态注册的新订阅者
          // 绝不会收到注册前或注册当下已提交的旧版本事件，消除跨版本倒退抖动。
          if (item.context.revision <= entry.minRevision) continue;
          try {
            entry.listener(item.nextState, item.prevState, item.context);
          } catch (error) {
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
      throw new AggregateError(
        listenerErrors,
        `Store 通知期间有 ${listenerErrors.length} 个订阅者抛出异常`
      );
    }
  }

  /**
   * 统一提交已解析的新状态：执行等价性去重、冻结快照、单调推进 revision 并派发或记账批通知。
   *
   * @param {S} candidate
   * @param {unknown} meta
   * @returns {boolean}
   */
  function commit(candidate, meta) {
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
      meta
    });
    return true;
  }

  /**
   * @returns {S}
   */
  function getState() {
    return currentState;
  }

  /**
   * @returns {number}
   */
  function getRevision() {
    return revision;
  }

  /**
   * @param {S | StatePatch<S> | StateUpdater<S>} nextOrUpdater
   * @param {unknown} [meta]
   * @returns {boolean}
   */
  function setState(nextOrUpdater, meta) {
    if (typeof nextOrUpdater === "function") {
      const updater = /** @type {StateUpdater<S>} */ (nextOrUpdater);
      const nextValue = updater(currentState);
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
  function patchState(partial, meta) {
    if (!isPlainObject(partial)) return false;
    if (!isPlainObject(currentState)) {
      throw new TypeError("patchState 仅支持普通对象类型的 Store 状态");
    }
    const keys = Object.keys(partial);
    if (!keys.length) return false;
    const merged = /** @type {S} */ (/** @type {unknown} */ ({ ...currentState, ...partial }));
    return commit(merged, meta);
  }

  /**
   * @param {unknown} [meta]
   * @returns {boolean}
   */
  function reset(meta) {
    return commit(initialSnapshot, meta);
  }

  /**
   * @param {StoreListener<S>} listener
   * @returns {() => void}
   */
  function subscribe(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("subscribe 需要传入监听函数");
    }
    // 记录注册瞬间的 revision 作为订阅代次下界，仅接收严格晚于该版本的后续变更。
    const entry = { listener, active: true, minRevision: revision };
    subscribers.add(entry);
    return function unsubscribe() {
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
  function subscribeSelector(selector, listener, equalsOrOptions) {
    if (typeof selector !== "function") {
      throw new TypeError("subscribeSelector 需要传入 selector 函数");
    }
    if (typeof listener !== "function") {
      throw new TypeError("subscribeSelector 需要传入 listener 函数");
    }
    const sliceEquals = typeof equalsOrOptions === "function"
      ? equalsOrOptions
      : (typeof equalsOrOptions?.equals === "function" ? equalsOrOptions.equals : Object.is);
    const fireImmediately = typeof equalsOrOptions === "object" && equalsOrOptions !== null
      && equalsOrOptions.fireImmediately === true;

    /** @type {T} */
    let prevSlice = selector(currentState);
    if (fireImmediately) {
      const initialRevision = revision;
      listener(prevSlice, prevSlice, {
        revision: initialRevision,
        prevRevision: initialRevision,
        meta: undefined
      });
      // 若 fireImmediately 回调内部重入 setState，必须将基线 prevSlice 同步至最新状态，
      // 避免过时 prevSlice 在后续回切时误判等价而吞掉真实变更。
      prevSlice = selector(currentState);
    }

    return subscribe((nextState, _prevState, context) => {
      const nextSlice = selector(nextState);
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
  function batch(fn) {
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
    let threw = false;
    /** @type {unknown} */
    let batchError = undefined;
    try {
      return fn();
    } catch (error) {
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
          const context = {
            revision,
            prevRevision: startRevision,
            meta: lastMeta
          };
          if (threw) {
            // 事务抛错前已提交的状态变更仍需同步订阅者；既不得覆盖事务体原始异常，也不得静默吞掉订阅者异常。
            try {
              notify(currentState, startState, context);
            } catch (notifyError) {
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
  function getSubscriberCount() {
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
    getSubscriberCount
  });
}

// ARCH-R02：只读会话存储同步中（HTTP 503）统一错误码与服务端中文文案辅助。
export const SESSION_STORE_SYNCING_ERROR_CODE = "sessionStoreSyncing";
export const SESSION_STORE_SYNCING_DEFAULT_MESSAGE = "会话记录正在同步中，请稍后重试";
/** @param {any} e */
export const isSessionStoreSyncingError = e => Boolean(e && e.errorCode === SESSION_STORE_SYNCING_ERROR_CODE);
/** @param {any} e */
export const sessionStoreSyncingMessage = e => (typeof e?.message === "string" && e.message.trim() ? e.message.trim() : SESSION_STORE_SYNCING_DEFAULT_MESSAGE);
