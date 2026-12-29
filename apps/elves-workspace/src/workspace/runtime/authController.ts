// Elves 整壳运行时鉴权与授权生命周期控制器（纯 TypeScript，零 React UI 依赖）：
// 1. 会话域使用最小传输契约 ConversationTransportDeps，共用工作区回执身份校验；
// 2. 严格区分本机 Elves 免登录直连与远程设备访问密钥授权（AGENTS.md：本机客户端绝不进入远程登录页）；
// 3. 401 恢复严格区分真设备授权失效与下游 CLI 未登录（424 / backendAuthRequired 绝不踢出设备会话）；
// 4. 登出、远程 401 与授权变更统一清理 receiptStore / readerStore / threadLiveStore / sidebarStore / sessionStore 与 streamPacer，
//    并按场景执行草稿保护（本机 401 保留草稿与未知回执，远程登出/401 清理私有输入）。

import { isNetworkFailure } from "../../../../../assets/harness/channels.js";
import { operationErrorState, receiptResultState } from "../../protocol/api";
import { clearLiveThreadStores } from "../../protocol/conversation/live-store";
import { getSessionLeaseOwners, releaseSessionLease } from "../../protocol/conversation/session-model";
import { clearAllPaneAttachments, getAllRegisteredConversationPanes } from "../../protocol/core/pane-registry";
import { setConnected as setCoreConnected, setSession as setCoreSession, setTransportConnected as setCoreTransportConnected } from "../../protocol/core/state";
import {
  isValidRemoteLoginClientId,
  remoteLoginClientId,
  setAuthenticationRequired as setCoreAuthenticationRequired,
} from "../../protocol/session/connection-state";
import type { ReceiptStoreHook, SidebarStoreHook, StreamPacerExternalStore, ThreadLiveStoreHook, ThreadQueueEdit, ThreadQueueMessage } from "../../stores";
import { streamPacerExternalStore, useReceiptStore, useSessionStore, useSidebarStore, useThreadLiveStore } from "../../stores";
import { clearStoredPendingReceipts } from "../../stores/receiptStore";
import type { ReaderStoreHook } from "../reader/readerStore";
import { useReaderStore } from "../reader/readerStore";
import { clearAllWaveWatermarks } from "../waveLifecycleModel";
import { validateReceiptEnvelope } from "./runtimeTransport";

export const ACCESS_KEY_PATTERN = /^[\x21-\x7e]{8,256}$/;
export const LOGIN_TIMEOUT_MS = 20_000;
export const LOGIN_STATUS_TIMEOUT_MS = 10_000;
export const LOGOUT_TIMEOUT_MS = 2_000;

const LOCKED_MSG = "访问密钥连续输错超过3次，登录已锁定。请在本机客户端的远程会话页重新生成并保存密钥后再登录。";
// 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/features/session/connection-state.js:15-32
export const AUTH_REQUIRED_STORAGE_KEY = "elves-auth-required";
// 按 6072e9be6 恢复（LP-0003）：旧位置 assets/harness/features/composer/draft-restore.js:112,181-192,203-212
export const INPUT_OWNER_STORAGE_KEY = "elves-input-owner";
export const LEGACY_FAILED_INPUTS_STORAGE_KEY = "elves-failed-inputs";
const PRIVATE_SESSION_STORAGE_KEYS = [
  INPUT_OWNER_STORAGE_KEY,
  "elves-queue-edits",
  "elves-question-receipts",
  "elves-compact-pending",
  "elves-goal-edit-pending",
  LEGACY_FAILED_INPUTS_STORAGE_KEY,
  "elves-thread-deletions",
] as const;

export interface SimpleStorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem?: (key: string) => void;
  readonly length?: number;
  readonly key?: (index: number) => string | null;
}

export interface TransportRequestOptions {
  readonly signal?: AbortSignal;
  readonly idempotencyKey?: string;
  readonly resourcePriority?: "foreground" | "background";
  readonly isSidePanel?: boolean;
  readonly timeoutMs?: number;
  readonly recoveryProbe?: boolean;
}

export interface ApiErrorLike extends Error {
  readonly code?: number;
  readonly notSubmitted?: boolean;
  readonly notSent?: boolean;
  readonly outcomeUnknown?: boolean;
  readonly backendAuthRequired?: boolean;
  readonly secondaryChannel?: boolean;
  readonly operationState?: "pending" | "unknown" | "failed";
  readonly approvalState?: "pending" | "unknown" | "failed";
  readonly errorCode?: string;
  readonly result?: Readonly<Record<string, unknown>>;
}

export interface ReceiptResultBase {
  readonly ok?: boolean;
  readonly message?: string;
  readonly code?: number;
  readonly errorCode?: string;
  readonly notSent?: boolean;
  readonly outcomeUnknown?: boolean;
  readonly backendAuthRequired?: boolean;
}

export interface ReceiptEnvelope<T = Record<string, unknown>> {
  readonly requestId?: string;
  readonly state?: "pending" | "unknown" | "failed" | "completed" | string;
  readonly result?: T & ReceiptResultBase;
}

export interface QueueSnapshotFields {
  readonly queuedMessages?: readonly ThreadQueueMessage[];
  readonly queuedEdits?: readonly ThreadQueueEdit[];
  readonly queueEpoch?: string | null;
  readonly queueRevision?: number | null;
}

/** 会话执行域最小独立传输契约（零 Codex App 桥接，仅面向独立 Harness HTTP/WS 接口）。 */
export interface ConversationTransportDeps {
  readonly requestJson: <T = unknown>(path: string, body?: Record<string, unknown>, options?: TransportRequestOptions) => Promise<T>;
  readonly randomId?: () => string;
  readonly now?: () => number;
  readonly isElvesClient?: () => boolean;
  readonly isAndroidContainer?: () => boolean;
  readonly recoverNativeAuthentication?: () => Promise<void>;
  readonly postPlatformMessage?: (event: string) => void;
  readonly getAuthScope?: () => string;
  readonly getAuthEpoch?: () => number;
  readonly isReadOnly?: (threadId?: string | null) => boolean;
  readonly onUnauthorized?: (error: ApiErrorLike) => void;
}

export interface SessionSnapshotPayload {
  readonly device?: { readonly id: string; readonly createdAtMs?: number | null; readonly [key: string]: unknown } | null;
  readonly readOnly?: boolean;
  readonly serverVersion?: string;
  readonly appVersion?: string;
  readonly wslIcon?: string | null;
  readonly capabilities?: Readonly<Record<string, boolean | undefined>>;
  readonly sharedSettings?: Readonly<Record<string, unknown>> | null;
  readonly [key: string]: unknown;
}

export type AuthMode = "native" | "remote";
export type AuthPhase = "idle" | "checking" | "unauthenticated" | "locked" | "authenticating" | "connected" | "recovering" | "connection_error";

export interface AuthResetContext {
  readonly reason: "logout" | "unauthorized" | "auth-changed";
  readonly authEpoch: number;
  readonly previousScope: string;
  readonly preserveDrafts: boolean;
}

export interface AuthControllerState {
  readonly mode: AuthMode;
  readonly phase: AuthPhase;
  readonly authEpoch: number;
  readonly deviceId: string;
  readonly authScope: string;
  readonly readOnly: boolean;
  readonly loginLocked: boolean;
  readonly authenticated: boolean;
  // 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/features/session/connection-state.js:13-32
  readonly initialAuthenticationRequired: boolean;
  readonly clientId: string;
  readonly errorMessage: string;
  // 按 6072e9be6 恢复（LP-0673）：旧位置 assets/harness/features/session/login.js:246-248,400,424,453
  readonly statusMessage: string;
  readonly wslIcon: string | null;
  readonly capabilities: Readonly<Record<string, boolean | undefined>>;
  readonly sessionSnapshot: SessionSnapshotPayload | null;
}

export interface BaseRuntimeControllerOptions {
  readonly transport: ConversationTransportDeps;
  readonly threadLiveStore?: ThreadLiveStoreHook;
  readonly receiptStore?: ReceiptStoreHook;
  readonly sessionStore?: typeof useSessionStore;
}

export interface AuthControllerOptions extends BaseRuntimeControllerOptions {
  readonly sidebarStore?: SidebarStoreHook;
  readonly readerStore?: ReaderStoreHook;
  readonly streamPacer?: StreamPacerExternalStore;
  readonly onPreserveDrafts?: (context: AuthResetContext) => Promise<void> | void;
  readonly onClearPrivateInputs?: (options: { readonly persisted: boolean; readonly context: AuthResetContext }) => Promise<void> | void;
  readonly onNativeRenewing?: () => void;
  readonly onSessionConnected?: (session: SessionSnapshotPayload, state: AuthControllerState, sameIdentity: boolean) => Promise<void> | void;
  readonly onAfterAuthReset?: (context: AuthResetContext) => void;
  readonly clientIdStorage?: SimpleStorageLike | null;
  readonly sessionStorage?: SimpleStorageLike | null;
}

export type ResolvedRuntimeDeps = ReturnType<typeof resolveRuntimeStores>;

export function createIdempotencyKey(transport?: Pick<ConversationTransportDeps, "randomId">): string {
  const custom = transport?.randomId?.();
  if (typeof custom === "string" && custom.trim()) return custom.trim();
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `elves-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const NETWORK_CONNECTION_ERROR_MSG = "无法连接服务，请检查网络和远程访问地址后重试。";

function isAuthNetworkFailure(error: unknown): boolean {
  if (isNetworkFailure(error)) return true;
  if (error && typeof error === "object" && "cause" in error) {
    return isNetworkFailure((error as { readonly cause?: unknown }).cause);
  }
  return false;
}

export function toApiError(error: unknown, fallback = "操作失败"): ApiErrorLike {
  // 按 6072e9be6 恢复（LP-0404）：旧位置 assets/harness/channels.js:57、features/session/login.js:445 & features/session/connection-state.js:57，
  // 经 isNetworkFailure 统一判定网络失败并转为中文连接提示，绝不向登录页或连接恢复页透出英文 Failed to fetch。
  if (isAuthNetworkFailure(error)) {
    return Object.assign(new Error(NETWORK_CONNECTION_ERROR_MSG), { cause: error }) as ApiErrorLike;
  }
  if (error instanceof Error) return error as ApiErrorLike;
  return new Error(typeof error === "string" && error.trim() ? error : fallback) as ApiErrorLike;
}

export function createLocalApiError(message: string, code: number): ApiErrorLike {
  return Object.assign(new Error(message), { code, notSubmitted: true }) as ApiErrorLike;
}

/** 归一化写操作错误语义：直接委托原样迁移真源 `protocol/api.ts::operationErrorState`。 */
export function classifyOperationErrorState(error: unknown): "pending" | "unknown" | "failed" {
  return operationErrorState(error) as "pending" | "unknown" | "failed";
}

/** 归一化回执状态：直接委托原样迁移真源 `protocol/api.ts::receiptResultState`。 */
export function normalizeReceiptEnvelopeState<T>(receipt: ReceiptEnvelope<T> | null | undefined): "pending" | "unknown" | "failed" | "completed" {
  if (!receipt || typeof receipt !== "object") return "unknown";
  const resolved = receiptResultState(receipt);
  if (resolved === "pending" || resolved === "unknown" || resolved === "failed" || resolved === "completed") return resolved;
  return "unknown";
}

/** 严格区分真设备 401 与下游模型 CLI 未登录（424 / backendAuthRequired 绝不踢出设备会话）。 */
export function isDeviceUnauthorizedError(error: unknown): boolean {
  const err = error as Partial<ApiErrorLike> | null | undefined;
  return err?.code === 401 && err.backendAuthRequired !== true && err.secondaryChannel !== true;
}

export function buildSessionAuthScope(session: SessionSnapshotPayload | null | undefined): string {
  const deviceId = typeof session?.device?.id === "string" ? session.device.id.trim() : "";
  if (!deviceId) return "";
  const createdAtMs = typeof session?.device?.createdAtMs === "number" && Number.isFinite(session.device.createdAtMs) ? session.device.createdAtMs : null;
  return JSON.stringify([deviceId, createdAtMs]);
}

/** 安全读取浏览器存储（受限 WebView 抛 SecurityError 时静默降级为 null）。 */
export function resolveBrowserStorage(kind: "localStorage" | "sessionStorage", custom?: SimpleStorageLike | null): SimpleStorageLike | null {
  if (custom !== undefined) return custom;
  try {
    return globalThis[kind] ?? null;
  } catch {
    return null;
  }
}

/** 统一业务请求封装：捕获真设备 401 时自动转发 onUnauthorized，不误伤 424 下游 CLI 未登录。 */
export async function requestAuthorizedJson<T>(
  transport: ConversationTransportDeps,
  path: string,
  body?: Record<string, unknown>,
  options?: TransportRequestOptions,
): Promise<T> {
  const epoch = transport.getAuthEpoch?.();
  try {
    const result = await transport.requestJson<T>(path, body, options);
    // 写回包与恢复查询都必须对应原操作；错配的成功和失败都只能按结果未知处理。
    const expected = path.startsWith("/api/receipts/")
      ? decodeURIComponent(path.slice("/api/receipts/".length))
      : path.startsWith("/api/action/")
        ? options?.idempotencyKey
        : null;
    if (expected) validateReceiptEnvelope(result, expected);
    return result;
  } catch (error) {
    if (!options?.signal?.aborted && epoch === transport.getAuthEpoch?.() && isDeviceUnauthorizedError(error)) transport.onUnauthorized?.(toApiError(error));
    throw error;
  }
}

/** 统一可写性守卫：校验非空 threadId 与非只读态。 */
export function assertThreadWritable(
  deps: Pick<ResolvedRuntimeDeps, "transport" | "sessionStore">,
  threadId: string | null | undefined,
  message = "当前会话仅供查看，不能提交操作。",
): string {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id || deps.transport.isReadOnly?.(id) === true || deps.sessionStore.getState().readOnly === true) {
    throw createLocalApiError(message, 403);
  }
  return id;
}

/** 构造共享运行时依赖包（统一 store 默认值、时钟与 401 感知请求封装）。 */
export function resolveRuntimeStores(options: BaseRuntimeControllerOptions, defaultRequestOpts?: Partial<TransportRequestOptions>) {
  const receiptStore = options.receiptStore ?? useReceiptStore;
  return {
    transport: options.transport,
    liveStore: options.threadLiveStore ?? useThreadLiveStore,
    receiptStore,
    // 查询回执与 404 二次补证共用同一份身份，按 receiptId 精准捕获，避免同 owner 下其他会话写入导致误判 stale；
    // 若捕获时无预存 pending（如独立审批或外部恢复记录只读查回执），只要代次未变且期间未插入同 ID 条目则保持有效。
    captureReceipt(ownerKey: string, receiptId: string) {
      const { authEpoch, findPendingByReceiptId } = receiptStore.getState();
      const pending = findPendingByReceiptId(ownerKey, receiptId);
      const stale = () => {
        const current = receiptStore.getState();
        if (current.authEpoch !== authEpoch) return true;
        const active = current.findPendingByReceiptId(ownerKey, receiptId);
        if (!pending) return active !== null;
        return (
          !active ||
          (pending.receiptId != null && pending.receiptId !== receiptId) ||
          active.receiptId !== pending.receiptId ||
          active.clientMessageId !== pending.clientMessageId ||
          active.threadId !== pending.threadId
        );
      };
      return { authEpoch, pending, stale };
    },
    sessionStore: options.sessionStore ?? useSessionStore,
    now: options.transport.now ?? (() => Date.now()),
    callJson: <T>(path: string, body?: Record<string, unknown>, reqOpts?: TransportRequestOptions) =>
      requestAuthorizedJson<T>(options.transport, path, body, defaultRequestOpts ? { ...defaultRequestOpts, ...reqOpts } : reqOpts),
  };
}

/** 过滤 undefined / false / 空串 / 空数组字段，用于构建简洁的 API 请求体。 */
export function compactFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "" || value === false) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/** 统一向 threadLiveStore 写入队列快照并返回入库裁决。 */
export function syncQueueSnapshot(
  liveStore: ThreadLiveStoreHook,
  threadId: string,
  payload: QueueSnapshotFields | null | undefined,
  options: { readonly authoritative: boolean; readonly updatedAt: number; readonly fallbackMessages?: readonly ThreadQueueMessage[] },
) {
  const messages = Array.isArray(payload?.queuedMessages) ? payload.queuedMessages : options.fallbackMessages;
  if (!Array.isArray(messages) && !Array.isArray(payload?.queuedEdits)) return null;
  const outcome = liveStore.getState().ingestQueueSnapshot(threadId, {
    queuedMessages: messages,
    queuedEdits: payload?.queuedEdits,
    queueEpoch: payload?.queueEpoch ?? null,
    queueRevision: payload?.queueRevision ?? null,
    authoritative: options.authoritative,
    updatedAt: options.updatedAt,
  });
  return { messages, outcome };
}

function withTimeoutSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) controller.abort(parentSignal.reason);
  else if (parentSignal) parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException("请求超时", "TimeoutError")), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

class AuthControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly sidebarStore: SidebarStoreHook;
  private readonly readerStore: ReaderStoreHook;
  private readonly streamPacer: StreamPacerExternalStore;
  private readonly options: AuthControllerOptions;
  private readonly listeners = new Set<(state: AuthControllerState) => void>();
  private readonly activeControllers = new Set<AbortController>();
  private inFlightConnect: Promise<SessionSnapshotPayload> | null = null;
  private inFlightNativeRecovery: Promise<SessionSnapshotPayload | null> | null = null;
  private requests = new AbortController();
  private renewing = false;
  private authenticating = false;
  private state: AuthControllerState;

  constructor(options: AuthControllerOptions) {
    this.options = options;
    this.deps = resolveRuntimeStores(options);
    this.sidebarStore = options.sidebarStore ?? useSidebarStore;
    this.readerStore = options.readerStore ?? useReaderStore;
    this.streamPacer = options.streamPacer ?? streamPacerExternalStore;
    this.state = {
      mode: this.isNativeClient() ? "native" : "remote",
      phase: "idle",
      authEpoch: this.deps.receiptStore.getState().authEpoch,
      deviceId: "",
      authScope: "",
      readOnly: false,
      loginLocked: false,
      authenticated: false,
      initialAuthenticationRequired: false,
      clientId: this.isNativeClient() ? "" : remoteLoginClientId(options.clientIdStorage),
      errorMessage: "",
      statusMessage: "",
      wslIcon: null,
      capabilities: {},
      sessionSnapshot: null,
    };
  }

  private isNativeClient = (): boolean => this.deps.transport.isElvesClient?.() === true;

  private getSessionStorage(): SimpleStorageLike | null {
    return resolveBrowserStorage("sessionStorage", this.options.sessionStorage);
  }

  // 用户要求本机客户端不出现远程密码页；历史 401 标记不能覆盖原生已经建立的本机授权。（LP-0310 按 6072e9be6 恢复）
  setAuthenticationRequired = (required: boolean): boolean => {
    const effective = Boolean(required) && !this.isNativeClient();
    setCoreAuthenticationRequired(effective);
    const storage = this.getSessionStorage();
    try {
      if (effective) storage?.setItem(AUTH_REQUIRED_STORAGE_KEY, "1");
      else storage?.removeItem?.(AUTH_REQUIRED_STORAGE_KEY);
    } catch {}
    if (this.state.initialAuthenticationRequired !== effective) {
      this.emit({ initialAuthenticationRequired: effective });
    }
    return effective;
  };

  // 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/features/session/connection-state.js:15-24
  restoreAuthenticationRequirement = (): boolean => {
    // 用户要求本机客户端不出现远程密码页；历史 401 标记不能覆盖原生已经建立的本机授权。（LP-0310 按 6072e9be6 恢复）
    if (this.isNativeClient()) {
      this.setAuthenticationRequired(false);
      return false;
    }
    let required = false;
    const storage = this.getSessionStorage();
    try {
      required = storage?.getItem(AUTH_REQUIRED_STORAGE_KEY) === "1";
    } catch {}
    setCoreAuthenticationRequired(required);
    if (this.state.initialAuthenticationRequired !== required) {
      this.emit({ initialAuthenticationRequired: required });
    }
    return required;
  };

  private readInputOwner(): string {
    const storage = this.getSessionStorage();
    if (!storage) return "";
    try {
      const owner = storage.getItem(INPUT_OWNER_STORAGE_KEY);
      return typeof owner === "string" ? owner : "";
    } catch {
      return "";
    }
  }

  private writeInputOwner(scope: string): void {
    const storage = this.getSessionStorage();
    if (!storage || !scope) return;
    try {
      storage.setItem(INPUT_OWNER_STORAGE_KEY, scope);
    } catch {}
  }

  private clearPrivateSessionStorageKeys(scope?: string): void {
    const storage = this.getSessionStorage();
    if (!storage || typeof storage.removeItem !== "function") return;
    for (const key of PRIVATE_SESSION_STORAGE_KEYS) {
      try {
        storage.removeItem(key);
      } catch {}
    }
    // 按 6072e9be6 恢复（LP-0319 C2-0949）：旧位置 assets/harness/features/conversation/receipt-context.js:13-36
    // 显式登出或换授权时同步清除 elves-pending、历史 elves-pending:side:* 及 v1 待确认回执存储键。
    clearStoredPendingReceipts(scope || null, storage);
  }

  private emit(patch: Partial<AuthControllerState>): AuthControllerState {
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) {
      try {
        listener(this.state);
      } catch {}
    }
    return this.state;
  }

  private rotateRequests(): AbortSignal {
    this.requests.abort();
    this.requests = new AbortController();
    return this.requests.signal;
  }

  private abortAllInFlight(): void {
    this.rotateRequests();
    this.inFlightConnect = null;
    this.inFlightNativeRecovery = null;
    this.renewing = false;
    for (const ctrl of [...this.activeControllers]) ctrl.abort(new DOMException("鉴权状态已切换", "AbortError"));
    this.activeControllers.clear();
  }

  getState = (): AuthControllerState => this.state;
  getRequestSignal = (): AbortSignal => this.requests.signal;
  isRenewing = (): boolean => this.renewing;
  // 按 6072e9be6 恢复（LP-0712）：供设置页保存被 401/换授权中止后等待本机鉴权恢复或重连落定再核对授权归属。
  waitForRecovery = async (): Promise<void> => {
    const pending = this.inFlightNativeRecovery ?? this.inFlightConnect;
    if (pending) {
      await pending.catch(() => {});
    }
  };
  subscribe = (listener: (state: AuthControllerState) => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  resetAllStoresForAuthChange = async (
    reason: AuthResetContext["reason"],
    resetOpts: { readonly preserveDrafts?: boolean; readonly clearPersistedDrafts?: boolean } = {},
  ): Promise<number> => {
    const preserveDrafts = resetOpts.preserveDrafts === true;
    const clearPersistedDrafts = resetOpts.clearPersistedDrafts !== false && !preserveDrafts;
    const nextEpoch = Math.max(this.state.authEpoch, this.deps.receiptStore.getState().authEpoch, this.readerStore.getState().authEpoch) + 1;
    // 按 6072e9be6 恢复（LP-0003）：旧位置 assets/harness/features/composer/draft-restore.js:109-113；
    // 内存 authScope 为空时从 sessionStorage["elves-input-owner"] 回溯前一授权归属。
    const previousScope = this.state.authScope || this.readInputOwner();
    const context: AuthResetContext = { reason, authEpoch: nextEpoch, previousScope, preserveDrafts };

    // 按 6072e9be6 恢复（LP-0113）：旧位置 scripts/conversation-pane-parity-lifecycle.test.mjs:401-480 & draft-restore.js:169-177；
    // 重置前先收集全部活跃主/侧会话 threadId，确保清理阶段彻底撤销 protocol/session-model 租约且不残留 live-store。
    const leasedThreadIds = new Set<string>();
    const selectedIdBeforeReset = this.deps.sessionStore.getState().selectedThreadId;
    if (selectedIdBeforeReset) leasedThreadIds.add(selectedIdBeforeReset);
    for (const tid of Object.keys(this.deps.liveStore.getState().byThreadId)) {
      if (tid) leasedThreadIds.add(tid);
    }
    for (const readerSession of Object.values(this.readerStore.getState().sessions)) {
      for (const tab of readerSession?.tabs ?? []) {
        if ((tab.kind === "side" || tab.kind === "subagent") && tab.threadId) {
          leasedThreadIds.add(tab.threadId);
        }
      }
    }
    for (const pane of getAllRegisteredConversationPanes() as readonly { readonly threadId?: unknown }[]) {
      if (typeof pane?.threadId === "string" && pane.threadId) {
        leasedThreadIds.add(pane.threadId);
      }
    }

    if (preserveDrafts && this.options.onPreserveDrafts) {
      await Promise.resolve(this.options.onPreserveDrafts(context)).catch(() => {});
    }
    // 统一清空四组核心 Store 与流式吐字器，防止旧授权会话、审批、队列、右侧标签或 HTML 预览租约跨授权串台
    this.deps.receiptStore.getState().resetForAuthChange(nextEpoch);
    this.readerStore.getState().resetForAuthChange(nextEpoch);
    this.deps.liveStore.getState().reset();
    this.sidebarStore.getState().reset();
    this.deps.sessionStore.getState().reset();
    this.streamPacer.clearAllPacerEntries();
    clearAllWaveWatermarks();
    // 同步清理迁移协议层的 core/state 与连接鉴权标记，保持单一会话真相源一致。
    setCoreSession(null);
    setCoreConnected(false);
    setCoreTransportConnected(false);
    // 按 6072e9be6 恢复（LP-0730 / LP-0310）：旧位置 assets/harness/features/shell.js:703 & features/session/connection-state.js:25-32
    if (reason === "unauthorized" || reason === "logout") {
      this.setAuthenticationRequired(!this.isNativeClient());
    }

    this.emit({
      authEpoch: nextEpoch,
      deviceId: "",
      authScope: "",
      readOnly: false,
      authenticated: false,
      statusMessage: "",
      wslIcon: null,
      capabilities: {},
      sessionSnapshot: null,
    });

    if (!preserveDrafts) {
      // 按 6072e9be6 恢复（LP-0003 / LP-0319 / LP-0113）：旧位置 assets/harness/features/composer/draft-restore.js:169-192；
      // 切授权、登出或远程 401 时一并清除 sessionStorage 私有键、双面板内存附件、协议层 session-model 租约与 live-store。
      this.clearPrivateSessionStorageKeys(previousScope);
      if (previousScope) {
        for (const tid of leasedThreadIds) {
          for (const ownerId of getSessionLeaseOwners(previousScope, tid) as readonly string[]) {
            releaseSessionLease(previousScope, tid, ownerId);
          }
        }
      }
      clearAllPaneAttachments();
      clearLiveThreadStores();
      if (this.options.onClearPrivateInputs) {
        await Promise.resolve(this.options.onClearPrivateInputs({ persisted: clearPersistedDrafts, context }));
      }
      // 登出清理回调或销毁面板后再次确保 live-store 为空，防止敏感会话复活写回。（LP-0113 按 6072e9be6 恢复）
      clearLiveThreadStores();
    }
    this.options.onAfterAuthReset?.(context);
    return nextEpoch;
  };

  connectSession = async (signal?: AbortSignal, opts?: { readonly recoveryProbe?: boolean }): Promise<SessionSnapshotPayload> => {
    // 手动探测与原生续签并发时，不能在 Cookie 写回前用旧身份另开一轮会话。
    if (this.renewing && this.inFlightNativeRecovery) {
      const session = await this.inFlightNativeRecovery;
      signal?.throwIfAborted();
      if (!session) throw new DOMException("本机授权未恢复", "AbortError");
      return session;
    }
    // 按 6072e9be6 恢复（LP-0674）：旧位置 assets/harness/features/session/login.js:695-713；
    // 连接恢复页点击「重新连接」须作为显式恢复探测越过首屏失败留下的线路退避，真实发出新 GET /api/session 请求。
    const recoveryProbe = opts?.recoveryProbe === true || this.state.phase === "connection_error";
    return this.readSession(signal, { recoveryProbe });
  };

  private readSession = async (signal?: AbortSignal, opts?: { readonly recoveryProbe?: boolean }): Promise<SessionSnapshotPayload> => {
    if (this.inFlightConnect) return this.inFlightConnect;
    let generation = this.requests.signal;
    const run = (async () => {
      if (!this.state.authenticated) this.deps.sessionStore.getState().syncFromCoreState({ connecting: true });
      const latest = await this.deps.transport.requestJson<SessionSnapshotPayload>("/api/session", undefined, {
        signal,
        ...(opts?.recoveryProbe ? { recoveryProbe: true } : {}),
      });
      generation.throwIfAborted();
      signal?.throwIfAborted();
      const nextScope = buildSessionAuthScope(latest);
      if (!nextScope) throw new Error("服务端返回了无效的设备会话快照");
      const sameIdentity = this.state.authScope === nextScope && Number.isFinite(latest.device?.createdAtMs);
      // 按 6072e9be6 恢复（LP-0003）：旧位置 assets/harness/features/composer/draft-restore.js:201-212；
      // 刷新后若 sessionStorage["elves-input-owner"] 仍属于旧授权，必须强制隔离清理旧授权残留数据后再写入新 owner。
      const storedOwner = this.readInputOwner();
      const ownerChanged = Boolean(storedOwner && storedOwner !== nextScope);
      if ((this.state.authScope && !sameIdentity) || ownerChanged) {
        // 直接复核也可能发现换设备，必须先让前一身份的 HTTP 结果和事件监听失效。
        if (!this.renewing) generation = this.rotateRequests();
        await this.resetAllStoresForAuthChange("auth-changed", { preserveDrafts: false, clearPersistedDrafts: false });
        generation.throwIfAborted();
      }
      this.writeInputOwner(nextScope);
      const deviceId = latest.device?.id ?? "";
      this.renewing = false;
      const readOnly = latest.readOnly === true;
      setCoreSession(latest);
      this.setAuthenticationRequired(false);
      // /api/session 只确认设备身份，传输与实例在线状态由真实事件流握手后写入。
      this.deps.sessionStore.getState().syncFromCoreState({
        connecting: false,
        readOnly,
        deviceId,
        serverVersion: typeof latest.serverVersion === "string" ? latest.serverVersion : "",
        appVersion: typeof latest.appVersion === "string" ? latest.appVersion : "",
      });
      const updated = this.emit({
        phase: "connected",
        deviceId,
        authScope: nextScope,
        readOnly,
        loginLocked: false,
        authenticated: true,
        errorMessage: "",
        statusMessage: "",
        // 按 v0.1.3 基线还原（UIP-0265）：保留 /api/session 返回的原生 WSL 彩色企鹅 PNG，供桌面与手机端 MCP/Skills 环境分组复用。
        wslIcon: typeof latest.wslIcon === "string" && latest.wslIcon.trim() ? latest.wslIcon : null,
        capabilities: latest.capabilities ?? {},
        sessionSnapshot: latest,
      });
      this.deps.transport.postPlatformMessage?.("authenticated");
      await this.options.onSessionConnected?.(latest, updated, sameIdentity);
      return latest;
    })();
    this.inFlightConnect = run;
    try {
      return await run;
    } catch (error) {
      if (!generation.aborted) {
        this.deps.sessionStore.getState().syncFromCoreState({ connecting: false, connected: false });
        // 按 6072e9be6 恢复（LP-0674）：旧位置 assets/harness/features/session/login.js:704-708；
        // 连接恢复页重试若返回 401 须立即清理并返回登录页，否则更新错误文案留在连接恢复页。
        if (this.state.phase === "connection_error" && !this.isNativeClient()) {
          const apiErr = toApiError(error, "无法连接服务，请检查网络和远程访问地址后重试。");
          if (isDeviceUnauthorizedError(apiErr)) {
            await this.handleUnauthorized(apiErr);
          } else {
            this.emit({ errorMessage: apiErr.message || "无法连接服务，请检查网络和远程访问地址后重试。" });
          }
        }
      }
      throw error;
    } finally {
      if (this.inFlightConnect === run) this.inFlightConnect = null;
    }
  };

  checkLoginStatus = async (signal?: AbortSignal): Promise<{ readonly loginLocked: boolean }> => {
    if (this.isNativeClient()) return { loginLocked: false };
    const { signal: timedSignal, cleanup } = withTimeoutSignal(signal, LOGIN_STATUS_TIMEOUT_MS);
    try {
      const result = await this.deps.transport.requestJson<{ readonly loginLocked?: boolean }>("/api/login-status", undefined, { signal: timedSignal });
      const locked = result?.loginLocked === true;
      this.emit({
        loginLocked: locked,
        phase: locked ? "locked" : this.state.authenticated ? "connected" : "unauthenticated",
        errorMessage: locked ? LOCKED_MSG : this.state.loginLocked ? "" : this.state.errorMessage,
        statusMessage: locked ? "" : this.state.statusMessage,
      });
      return { loginLocked: locked };
    } catch {
      return { loginLocked: this.state.loginLocked };
    } finally {
      cleanup();
    }
  };

  // 按 6072e9be6 恢复（LP-0673）：旧位置 assets/harness/features/session/login.js:384-463
  loginWithAccessKey = async (rawKey: string, signal?: AbortSignal): Promise<SessionSnapshotPayload> => {
    if (this.isNativeClient()) return this.connectSession(signal);
    const trimmed = rawKey.trim();
    if (!this.state.authenticated && !ACCESS_KEY_PATTERN.test(trimmed)) {
      const msg = "访问密钥需为 8–256 个非空格 ASCII 字符。";
      this.emit({ phase: "unauthenticated", errorMessage: msg, statusMessage: "" });
      throw createLocalApiError(msg, 400);
    }
    if (this.state.loginLocked) {
      this.emit({ phase: "locked", errorMessage: LOCKED_MSG, statusMessage: "" });
      throw createLocalApiError(LOCKED_MSG, 423);
    }
    const ctrl = new AbortController();
    this.activeControllers.add(ctrl);
    const { signal: timedSignal, cleanup } = withTimeoutSignal(signal ?? ctrl.signal, LOGIN_TIMEOUT_MS);
    this.emit({
      phase: "authenticating",
      errorMessage: "",
      statusMessage: this.state.authenticated ? "密钥已验证，正在加载会话…" : "正在验证访问密钥…",
    });
    let authenticatedDuringLogin = this.state.authenticated;
    this.authenticating = true;
    try {
      if (!this.state.authenticated) {
        const clientKind = this.deps.transport.isAndroidContainer?.() ? "android-app" : "browser";
        const clientId = isValidRemoteLoginClientId(this.state.clientId) ? this.state.clientId.trim() : remoteLoginClientId(this.options.clientIdStorage);
        if (clientId !== this.state.clientId) this.emit({ clientId });
        await this.deps.transport.requestJson("/api/connect", { key: trimmed, clientId, clientKind }, { signal: timedSignal });
        authenticatedDuringLogin = true;
        this.emit({ authenticated: true, loginLocked: false, statusMessage: "密钥已验证，正在加载会话…" });
      }
      return await this.connectSession(timedSignal);
    } catch (rawError) {
      this.applyLoginError(toApiError(rawError, "连接失败，请稍后重试。"), timedSignal.aborted, authenticatedDuringLogin);
      throw rawError;
    } finally {
      this.authenticating = false;
      cleanup();
      this.activeControllers.delete(ctrl);
    }
  };

  private applyLoginError(error: ApiErrorLike, aborted: boolean, wasAuthenticated = this.state.authenticated): void {
    if (error.code === 423 && !wasAuthenticated) {
      this.emit({ phase: "locked", loginLocked: true, errorMessage: LOCKED_MSG, statusMessage: "" });
      return;
    }
    if (error.code === 401) {
      this.emit({
        phase: "unauthenticated",
        authenticated: false,
        errorMessage: wasAuthenticated ? "授权未生效，请重新输入访问密钥。" : "访问密钥错误，请重试。",
        statusMessage: "",
      });
      return;
    }
    // 按 6072e9be6 恢复（LP-0404）：旧位置 assets/harness/features/session/login.js:445，复用 channels.js::isNetworkFailure。
    const isNetworkError = isAuthNetworkFailure(error) || error.code === 0 || /failed to fetch|networkerror|load failed/i.test(error.message || "");
    // HTTP 400 可能来自客户端标识无效等参数校验失败，透出服务端具体提示而不强行改写为「访问密钥错误，请重试。」。
    const message = aborted ? "连接超时，请检查网络后重试。" : isNetworkError ? NETWORK_CONNECTION_ERROR_MSG : error.message || "连接失败，请稍后重试。";
    // 按 6072e9be6 恢复（LP-0673）：旧位置 assets/harness/features/session/login.js:428-453；
    // /api/connect 成功但 /api/session 失败时留在登录表单（phase 保持 unauthenticated，authenticated 保持 true），展示可重新加载提示。
    this.emit({
      phase: "unauthenticated",
      errorMessage: message,
      statusMessage: wasAuthenticated ? "密钥已验证，可重新加载，无需再次输入。" : "",
    });
  }

  recoverNativeAuth = async (): Promise<SessionSnapshotPayload | null> => {
    if (this.inFlightNativeRecovery) return this.inFlightNativeRecovery;
    const run = (async (): Promise<SessionSnapshotPayload | null> => {
      // 本机 Elves 客户端 401 只恢复本机 Cookie：严格保留草稿与未知回执，绝不清理私有输入或切入远程登录页
      this.abortAllInFlight();
      const generation = this.requests.signal;
      this.renewing = true;
      this.options.onNativeRenewing?.();
      // 已打开的工作区不能因同身份续签卸载编辑器和文件标签；首次授权仍沿用原有启动流程。
      if (!this.state.authenticated) this.emit({ phase: "recovering", errorMessage: "" });
      try {
        if (typeof this.deps.transport.recoverNativeAuthentication !== "function") {
          throw new Error("当前客户端尚不支持本机授权恢复，请重新启动或更新 Elves。");
        }
        await this.deps.transport.recoverNativeAuthentication();
        generation.throwIfAborted();
        // 按 6072e9be6 恢复（LP-0671）：旧位置 assets/harness/features/session/login.js:583-642；
        // 本机连接恢复重试须携带 recoveryProbe 真实发起新 GET /api/session 请求，避免被首屏 503 退避阻断。
        return await this.readSession(undefined, { recoveryProbe: true });
      } catch (rawError) {
        if (generation.aborted) return null;
        this.renewing = false;
        this.emit({ phase: "connection_error", errorMessage: toApiError(rawError, "本机连接恢复失败，请重试。").message });
        return null;
      }
    })();
    this.inFlightNativeRecovery = run;
    try {
      return await run;
    } finally {
      if (this.inFlightNativeRecovery === run) this.inFlightNativeRecovery = null;
    }
  };

  handleUnauthorized = async (rawError?: unknown): Promise<void> => {
    if (rawError !== undefined && !isDeviceUnauthorizedError(rawError)) return;
    // 登录提交流程（/api/connect -> /api/session）在途收到 401 时，由 loginWithAccessKey::applyLoginError 接管状态转换与「授权未生效」提示，
    // 防止生产 RuntimeTransport::onUnauthorized 重入清空 errorMessage 与 authenticatedDuringLogin 上下文。
    if (this.authenticating) return;
    if (this.isNativeClient()) {
      await this.recoverNativeAuth();
      return;
    }
    this.abortAllInFlight();
    await this.resetAllStoresForAuthChange("unauthorized", { preserveDrafts: false, clearPersistedDrafts: true });
    this.emit({ phase: "unauthenticated", authenticated: false, errorMessage: "", statusMessage: "" });
    this.deps.transport.postPlatformMessage?.("auth-required");
    await this.checkLoginStatus();
  };

  handleAuthorizationChanged = async (signal?: AbortSignal): Promise<SessionSnapshotPayload> => {
    this.abortAllInFlight();
    await this.resetAllStoresForAuthChange("auth-changed", { preserveDrafts: false, clearPersistedDrafts: false });
    return this.connectSession(signal);
  };

  // 按 6072e9be6 恢复（LP-0730 / LP-0674）：旧位置 assets/harness/features/shell.js:687-709、features/session/login.js:714-753
  logout = async (
    logoutOpts: { readonly preserveDrafts?: boolean; readonly expectedDeviceId?: string; readonly allowOfflineFallback?: boolean } = {},
  ): Promise<{ readonly revoked: boolean }> => {
    if (logoutOpts.expectedDeviceId !== undefined && this.state.deviceId !== logoutOpts.expectedDeviceId) {
      return { revoked: false };
    }
    const { signal: timedSignal, cleanup } = withTimeoutSignal(undefined, LOGOUT_TIMEOUT_MS);
    let revoked = false;
    try {
      await this.deps.transport.requestJson("/api/logout", {}, { signal: timedSignal });
      revoked = true;
    } catch (error) {
      if (!logoutOpts.allowOfflineFallback) throw error;
      // 断网连接恢复页退出时仍完成本地清理，Android 通过 logged-out 桥清除授权 Cookie。
    } finally {
      cleanup();
    }
    this.abortAllInFlight();
    const preserveDrafts = logoutOpts.preserveDrafts === true;
    await this.resetAllStoresForAuthChange("logout", { preserveDrafts, clearPersistedDrafts: !preserveDrafts });
    this.emit({ phase: "unauthenticated", authenticated: false, loginLocked: false, errorMessage: "", statusMessage: "" });
    this.deps.transport.postPlatformMessage?.("logged-out");
    return { revoked };
  };

  // 按 6072e9be6 恢复（LP-0674）：旧位置 assets/harness/features/session/login.js:664-670
  showConnectionRecovery = (rawError?: unknown): void => {
    this.abortAllInFlight();
    const error = toApiError(rawError, "无法连接服务，请检查网络后重试。");
    this.emit({ phase: "connection_error", errorMessage: error.message || "无法连接服务，请检查网络后重试。", statusMessage: "" });
  };

  bootstrap = async (signal?: AbortSignal): Promise<AuthControllerState> => {
    const generation = this.requests.signal;
    // 按 6072e9be6 恢复（LP-0310）：旧位置 assets/harness/app.js:91,121 & features/session/connection-state.js:15-32；
    // 独立桌面客户端启动忽略并清除历史 elves-auth-required 标记；网页/Android 保留密码登录要求，直接进入未认证态而不先请求 /api/session。
    if (this.restoreAuthenticationRequirement()) {
      this.emit({ phase: "unauthenticated", authenticated: false, errorMessage: "", statusMessage: "" });
      await this.checkLoginStatus(signal);
      return this.state;
    }
    this.emit({ phase: "checking", errorMessage: "" });
    try {
      await this.connectSession(signal);
      return this.state;
    } catch (rawError) {
      if (signal?.aborted || generation.aborted || this.inFlightNativeRecovery) return this.state;
      const error = toApiError(rawError, "无法连接服务，请稍后重试。");
      if (isDeviceUnauthorizedError(error)) {
        await this.handleUnauthorized(error);
        return this.state;
      }
      this.emit({ phase: "connection_error", errorMessage: error.message || "无法连接服务，请检查网络后重试。" });
      return this.state;
    }
  };

  /**
   * 同步协议连接层经 /api/session 拉回的最新同身份快照（如冷启动后 Codex app-server 连上触发 remote/reconnected），
   * 确保 React authState.capabilities（含 fastMode / serviceFastMode）实时更新，无需刷新页面。
   */
  syncSessionSnapshot = (latest: SessionSnapshotPayload | null): void => {
    if (!latest || !this.state.authenticated) return;
    const nextScope = buildSessionAuthScope(latest);
    if (!nextScope || nextScope !== this.state.authScope) return;
    if (this.state.sessionSnapshot === latest) return;
    const readOnly = latest.readOnly === true;
    this.deps.sessionStore.getState().syncFromCoreState({
      readOnly,
      serverVersion: typeof latest.serverVersion === "string" ? latest.serverVersion : "",
      appVersion: typeof latest.appVersion === "string" ? latest.appVersion : "",
    });
    this.emit({
      readOnly,
      wslIcon: typeof latest.wslIcon === "string" && latest.wslIcon.trim() ? latest.wslIcon : this.state.wslIcon,
      capabilities: latest.capabilities ?? {},
      sessionSnapshot: latest,
    });
  };

  dispose = (): void => {
    this.abortAllInFlight();
    this.listeners.clear();
  };
}

export type AuthController = AuthControllerRuntime;

export function createAuthController(options: AuthControllerOptions): AuthController {
  return new AuthControllerRuntime(options);
}
