// 本地恢复存储实例：草稿/回执恢复、会话正文缓存与只读结果缓存，全页面共用同一实例。

import { createReadCache, createRecoveryStore, createTranscriptCache } from "../../../../../assets/harness/recovery-store.js";

/**
 * @typedef {Object} RecoveryOwnerSnapshot
 * @property {string | null} owner
 * @property {string | null} generation
 */

/**
 * @typedef {Object} RecoveryRecordWrite
 * @property {string} kind
 * @property {string} id
 * @property {unknown} value
 */

/**
 * @typedef {Object} RecoveryRecordEntry
 * @property {string} id
 * @property {unknown} value
 */

/**
 * @typedef {Object} RecoveryActivateOptions
 * @property {boolean} [replace]
 * @property {RecoveryOwnerSnapshot | null} [expected]
 */

/**
 * @typedef {Object} RecoveryStore
 * @property {() => Promise<RecoveryOwnerSnapshot>} observe
 * @property {(scope: string, options?: RecoveryActivateOptions) => Promise<RecoveryOwnerSnapshot>} activate
 * @property {(scope: string, values: RecoveryRecordWrite[], removals?: Array<[string, string]>) => Promise<void>} put
 * @property {(scope: string, kind: string, id: string) => Promise<void>} remove
 * @property {(scope: string, kind: string) => Promise<RecoveryRecordEntry[]>} list
 * @property {(scope: string, kinds: string[]) => Promise<RecoveryRecordEntry[][]>} listMany
 * @property {(expectedScope?: string | null) => Promise<void>} clear
 */

/**
 * @typedef {Object} TranscriptCache
 * @property {(deviceId: string, threadId: string, value: { [key: string]: unknown }, view?: unknown) => void} [stage]
 * @property {(deviceId: string, threadId: string, value: { [key: string]: unknown }, view?: unknown) => ({ [key: string]: unknown } | undefined)} put
 * @property {(deviceId: string, threadId: string) => ({ [key: string]: unknown } | null)} get
 * @property {(deviceId: string, threadId: string) => unknown} takeView
 * @property {(deviceId: string, threadId: string) => void} remove
 * @property {() => void} clear
 */

/**
 * @typedef {"sidebar" | "view" | "thread" | "transcript" | "models" | "skills" | "workspace-list" | "workspace-detail" | "session-menu" | "instance-settings"} ReadCacheKind
 */

/**
 * @typedef {Object} ReadCacheEntry
 * @property {string} id
 * @property {unknown} value
 */

/**
 * @typedef {Object} ReadCachePutOptions
 * @property {number} [maxAge]
 */

/**
 * @typedef {Object} ReadCache
 * @property {() => Promise<boolean>} [warmOpen]
 * @property {(scope: string) => Promise<void>} activate
 * @property {(scope: string, kind: ReadCacheKind, id: string, valueOrResolver: unknown, options?: ReadCachePutOptions) => number} [stagePending]
 * @property {(scope: string, kind: ReadCacheKind, id: string, opId: number) => boolean} [cancelPending]
 * @property {(scope: string, kind: ReadCacheKind, id: string) => Promise<unknown>} get
 * @property {(scope: string, kind: ReadCacheKind) => Promise<ReadCacheEntry[]>} list
 * @property {(scope: string, kind: ReadCacheKind, id: string, value: unknown, options?: ReadCachePutOptions) => Promise<boolean>} put
 * @property {(scope: string, kind: ReadCacheKind, id: string) => Promise<void>} remove
 * @property {(scope: string, kind: ReadCacheKind) => Promise<void>} invalidate
 * @property {(scope?: string | null) => Promise<void>} clear
 */

export interface RecoveryOwnerSnapshot {
  readonly owner: string | null;
  readonly generation: string | null;
}

export interface RecoveryActivateOptions {
  readonly replace?: boolean;
  readonly expected?: RecoveryOwnerSnapshot | null;
}

export interface RecoveryRecordWrite {
  readonly kind: string;
  readonly id: string;
  readonly value: unknown;
}

export interface RecoveryRecordEntry {
  readonly id: string;
  readonly value: unknown;
}

export interface RecoveryStore {
  readonly observe: () => Promise<RecoveryOwnerSnapshot>;
  readonly activate: (scope: string, options?: RecoveryActivateOptions) => Promise<RecoveryOwnerSnapshot>;
  readonly put: (scope: string, values: readonly RecoveryRecordWrite[], removals?: readonly (readonly [string, string])[]) => Promise<void>;
  readonly remove: (scope: string, kind: string, id: string) => Promise<void>;
  readonly list: (scope: string, kind: string) => Promise<RecoveryRecordEntry[]>;
  readonly listMany: (scope: string, kinds: readonly string[]) => Promise<RecoveryRecordEntry[][]>;
  readonly clear: (expectedScope?: string | null) => Promise<void>;
}

// 阶段 1 中 recovery-store.js 尚未纳入 checkJs（其内部 transaction 泛型未标注而被推断为 Promise<void>），
// 在此于 core/stores.ts 契约边界显式收口单例类型。
export const recoveryStore: RecoveryStore = createRecoveryStore() as unknown as RecoveryStore;

/** @type {TranscriptCache} */
export const transcriptCache = /** @type {TranscriptCache} */ (/** @type {unknown} */ (createTranscriptCache()));

const BIND_READ_CACHE = Symbol.for("elves.bindReadCache");
const defaultReadCache = /** @type {ReadCache} */ (/** @type {unknown} */ (createReadCache()));
let activeReadCacheTarget: any = defaultReadCache;
const readCacheOverrides = new Map<PropertyKey, unknown>();

function bindSharedReadCacheTarget(nextCache?: any): any {
  readCacheOverrides.clear();
  activeReadCacheTarget = nextCache && nextCache !== readCache ? nextCache : defaultReadCache;
  return activeReadCacheTarget;
}

// 统一宿主与协议层 readCache 委托代理：宿主绑定后，所有直接引用 core/stores::readCache 的协议模块
// 自动复用同一实例与同一条 IndexedDB 连接，不再并发打开第二条连接造成冷启动锁竞争。
/** @type {ReadCache} */
export const readCache: any = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === BIND_READ_CACHE) return bindSharedReadCacheTarget;
      if (readCacheOverrides.has(prop)) return readCacheOverrides.get(prop);
      const value = activeReadCacheTarget?.[prop];
      return typeof value === "function" ? value.bind(activeReadCacheTarget) : value;
    },
    set(_target, prop, value) {
      readCacheOverrides.set(prop, value);
      return true;
    },
    deleteProperty(_target, prop) {
      readCacheOverrides.delete(prop);
      return true;
    },
  },
);
