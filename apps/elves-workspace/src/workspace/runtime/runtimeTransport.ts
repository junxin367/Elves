// 工作区运行时统一传输契约层（runtimeTransport.ts）：
// - 严禁重写底层 WebSocket / SharedWorker 传输：默认提供轻量 fetch 适配，同时通过 RuntimeTransport 契约接口
//   完整支持注入宿主 channels.js / request-scheduler.js / events-client.js / stream-pacer.js；
// - 统一封装 Idempotency-Key、超时控制、401 设备授权失效边界与 RemoteReceipt 回执状态裁决。

import { operationErrorState, receiptResultState } from "../../protocol/api";
import type { BindHostStreamPacerOptions, HostStreamPacerRegisterFn, StreamPacerExternalStore } from "../../stores/streamPacerStore";

export type RuntimeHttpMethod = "GET" | "POST" | "DELETE";
export type RuntimeResourcePriority = "foreground" | "background";
export type RuntimeOperationState = "pending" | "unknown" | "completed" | "failed";

/** 服务端实时事件信封（对齐 events-client.js / features/conversation/events.js） */
export interface RuntimeServerEvent {
  readonly method: string;
  readonly channelEpoch?: string;
  readonly channelSequence?: number;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly id?: string | number;
  readonly seq?: number;
}

export type RuntimeEventListener = (event: RuntimeServerEvent) => void;

/** 宿主 /api/action/* 与 /api/receipts/* 标准回执信封 */
export interface RuntimeReceiptEnvelope<TResult = Record<string, unknown>> {
  readonly requestId?: string;
  readonly state?: RuntimeOperationState | string;
  readonly result?: TResult;
  readonly ok?: boolean;
  readonly message?: string;
}

export interface RuntimeRequestOptions {
  readonly method?: RuntimeHttpMethod;
  readonly body?: unknown;
  readonly idempotencyKey?: string | null;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly resourcePriority?: RuntimeResourcePriority;
  readonly isSidePanel?: boolean;
  readonly keepalive?: boolean;
  /** 允许优先复用宿主 /api/events/ws 只读快车道 */
  readonly preferWsRead?: boolean;
  readonly recoveryProbe?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface RuntimeActionOptions extends Omit<RuntimeRequestOptions, "method" | "body" | "idempotencyKey"> {
  /** 显式传入持久化幂等键（用于删除、Open In 等不可重复提交操作） */
  readonly receiptId?: string | null;
  /** 强制要求回执 requestId 与本次幂等键严格一致 */
  readonly requireMatchingRequestId?: boolean;
  /** 为 true 时直接返回原始回执信封，不自动解包 result */
  readonly rawReceipt?: boolean;
}

export type HostWsReadFn = (params: {
  readonly action: string;
  readonly payload: unknown;
  readonly signal?: AbortSignal;
}) => Promise<{ readonly handled: boolean; readonly value?: unknown }>;

export type HostScheduleRequestFn = <T>(params: {
  readonly path: string;
  readonly priority: RuntimeResourcePriority;
  readonly signal?: AbortSignal;
  readonly isSidePanel?: boolean;
  readonly run: (signal: AbortSignal | undefined) => Promise<T>;
}) => Promise<T>;

export interface HostStreamPacerAdapter {
  readonly registerListener: HostStreamPacerRegisterFn;
  readonly options?: Omit<BindHostStreamPacerOptions, "store">;
}

export interface RuntimeTransportContext {
  readonly subscribeEvents?: (listener: RuntimeEventListener) => () => void;
  readonly bindStreamPacer?: (store: StreamPacerExternalStore) => () => void;
  readonly getDeviceId?: () => string;
  readonly getScope?: () => string;
  readonly getAuthEpoch?: () => number;
  readonly getRequestSignal?: () => AbortSignal | undefined;
  readonly isRenewing?: () => boolean;
  readonly getConnected?: () => boolean;
  readonly getReadOnly?: () => boolean;
  readonly getEnabledInstanceIds?: () => readonly string[];
  readonly onUnauthorized?: (error: RuntimeApiError) => void;
}

/** 工作区整壳运行时统一传输契约 */
export interface RuntimeTransport extends RuntimeTransportContext {
  readonly request: <T = unknown>(path: string, options?: RuntimeRequestOptions) => Promise<T>;
  readonly action: <T = Record<string, unknown>>(actionName: string, payload?: unknown, options?: RuntimeActionOptions) => Promise<T>;
  readonly readReceipt: <TResult = Record<string, unknown>>(
    receiptId: string,
    options?: Omit<RuntimeRequestOptions, "method" | "body" | "idempotencyKey">,
  ) => Promise<RuntimeReceiptEnvelope<TResult>>;
}

export interface RuntimeApiErrorInit {
  readonly status?: number;
  readonly errorCode?: string;
  readonly operationState?: RuntimeOperationState;
  readonly outcomeUnknown?: boolean;
  readonly notSubmitted?: boolean;
  readonly backendAuthRequired?: boolean;
  readonly secondaryChannel?: boolean;
  readonly remoteApplicationError?: boolean;
  readonly receiptId?: string;
  readonly actionTimedOut?: boolean;
  readonly responseReadFailed?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/** 统一运行时结构化异常（1:1 保留宿主 api.js / pending.js 语义字段） */
export class RuntimeApiError extends Error {
  readonly status?: number;
  /** 兼容宿主 api.js 约定：数字 HTTP 状态码同步挂在 code */
  readonly code?: number;
  readonly errorCode?: string;
  readonly operationState?: RuntimeOperationState;
  readonly outcomeUnknown: boolean;
  readonly notSubmitted: boolean;
  readonly backendAuthRequired: boolean;
  readonly secondaryChannel: boolean;
  readonly remoteApplicationError: boolean;
  readonly receiptId?: string;
  readonly actionTimedOut: boolean;
  readonly responseReadFailed: boolean;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(message: string, init: RuntimeApiErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "RuntimeApiError";
    this.status = init.status;
    this.code = init.status;
    this.errorCode = init.errorCode;
    this.operationState = init.operationState;
    this.outcomeUnknown = Boolean(init.outcomeUnknown);
    this.notSubmitted = Boolean(init.notSubmitted);
    this.backendAuthRequired = Boolean(init.backendAuthRequired);
    this.secondaryChannel = Boolean(init.secondaryChannel);
    this.remoteApplicationError = Boolean(init.remoteApplicationError);
    this.receiptId = init.receiptId;
    this.actionTimedOut = Boolean(init.actionTimedOut);
    this.responseReadFailed = Boolean(init.responseReadFailed);
    this.details = init.details;
  }
}

const VALID_RECEIPT_STATES = new Set<string>(["pending", "unknown", "failed", "completed"]);
const WS_WORKSPACE_ACTIONS = new Set<string>([
  "workspace/files",
  "workspace/file",
  "workspace/preview",
  "workspace/changes",
  "workspace/change",
  "workspace/context",
  "workspace/file-capabilities",
  "workspace/paths-exist",
  "workspace/mention-search",
  "workspace/open-in-targets",
]);

export function isRuntimeApiError(error: unknown): error is RuntimeApiError {
  return error instanceof RuntimeApiError;
}

export function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

/** 生成符合后端校验规则（^[A-Za-z0-9-]{1,100}$）的幂等键 */
export function generateIdempotencyKey(prefix = "req"): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  } catch {
    // 非安全上下文回退时间戳 + 随机串
  }
  const safePrefix = prefix.replace(/[^A-Za-z0-9-]/g, "").slice(0, 16) || "req";
  return `${safePrefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** 委托原样迁移真源 `protocol/api.ts::operationErrorState` 裁决错误归属（明确失败 vs 未知/在途）。 */
export function classifyOperationErrorState(error: unknown): "pending" | "unknown" | "failed" {
  const normalized =
    error && typeof error === "object" && !("code" in error) && typeof (error as { status?: unknown }).status === "number"
      ? { ...(error as Record<string, unknown>), code: (error as { status: number }).status }
      : error;
  return operationErrorState(normalized) as "pending" | "unknown" | "failed";
}

/** 委托原样迁移真源 `protocol/api.ts::receiptResultState` 裁决回执状态（冲突字段一律降为 unknown）。 */
export function classifyReceiptState(receipt: RuntimeReceiptEnvelope | null | undefined): RuntimeOperationState {
  if (!receipt || typeof receipt !== "object") return "unknown";
  const resolved = receiptResultState(receipt);
  return typeof resolved === "string" && VALID_RECEIPT_STATES.has(resolved) ? (resolved as RuntimeOperationState) : "unknown";
}

/** 校验回执信封结构与可选 requestId 匹配性 */
export function validateReceiptEnvelope<TResult = Record<string, unknown>>(raw: unknown, expectedRequestId?: string | null): RuntimeReceiptEnvelope<TResult> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RuntimeApiError("操作回执格式无效，请核对原请求结果，勿重复提交。", {
      outcomeUnknown: true,
      operationState: "unknown",
      receiptId: expectedRequestId ?? undefined,
    });
  }
  const record = raw as Record<string, unknown>;
  const requestId = typeof record.requestId === "string" ? record.requestId : undefined;
  if (expectedRequestId && Object.hasOwn(record, "requestId") && requestId !== expectedRequestId) {
    throw new RuntimeApiError("操作回执与原请求不匹配，请核对原请求结果，勿重复提交。", {
      outcomeUnknown: true,
      operationState: "unknown",
      receiptId: expectedRequestId,
    });
  }
  return {
    ...(record as RuntimeReceiptEnvelope<TResult>),
    requestId: requestId ?? expectedRequestId ?? undefined,
    state: classifyReceiptState(record as RuntimeReceiptEnvelope),
  };
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function asArray<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function compactRecord(obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

function defaultTimeoutForPath(path: string, bodyBytes: number): number {
  if (path === "/api/session" || path.startsWith("/api/receipts/")) return 15_000;
  if (path.startsWith("/api/read/")) return 60_000;
  if (path.startsWith("/api/action/")) return Math.min(20 * 60_000, 90_000 + Math.ceil(bodyBytes / 16_384) * 1_000);
  return 45_000;
}

/** 将任意底层异常归一化为 RuntimeApiError */
export function toRuntimeApiError(error: unknown, fallbackMessage = "请求失败，请稍后重试。"): RuntimeApiError {
  if (error instanceof RuntimeApiError) return error;
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    const rawMsg = error instanceof Error ? error.message : typeof rec.message === "string" ? rec.message : "";
    const status =
      typeof rec.status === "number" && Number.isInteger(rec.status)
        ? rec.status
        : typeof rec.code === "number" && Number.isInteger(rec.code)
          ? rec.code
          : undefined;
    const opState =
      typeof rec.operationState === "string" && VALID_RECEIPT_STATES.has(rec.operationState) ? (rec.operationState as RuntimeOperationState) : undefined;
    return new RuntimeApiError(rawMsg.trim() || fallbackMessage, {
      status,
      errorCode: typeof rec.errorCode === "string" && rec.errorCode.trim() ? rec.errorCode.trim() : undefined,
      operationState: opState,
      outcomeUnknown: rec.outcomeUnknown === true,
      notSubmitted: rec.notSubmitted === true || rec.notSent === true,
      backendAuthRequired: rec.backendAuthRequired === true || status === 424,
      secondaryChannel: rec.secondaryChannel === true,
      remoteApplicationError: rec.remoteApplicationError === true,
      receiptId: typeof rec.receiptId === "string" ? rec.receiptId : undefined,
      actionTimedOut: rec.actionTimedOut === true,
      responseReadFailed: rec.responseReadFailed === true,
      cause: error,
    });
  }
  return new RuntimeApiError(typeof error === "string" && error.trim() ? error.trim() : fallbackMessage, { cause: error });
}

function buildErrorFromResponse(path: string, status: number, payload: unknown, contentType: string): RuntimeApiError {
  const rec = asRecord(payload);
  const message = (typeof rec.message === "string" && rec.message.trim()) || (typeof rec.error === "string" && rec.error.trim()) || `HTTP ${status}`;
  const outcomeUnknown = rec.outcomeUnknown === true;
  return new RuntimeApiError(message, {
    status,
    errorCode: typeof rec.errorCode === "string" ? rec.errorCode : undefined,
    outcomeUnknown,
    notSubmitted: path.startsWith("/api/action/") && rec.notSent === true && !outcomeUnknown,
    backendAuthRequired: rec.backendAuthRequired === true || status === 424,
    remoteApplicationError: rec.ok === false && typeof rec.message === "string" && /(?:^|\/|\+)json(?:\s*;|$)/i.test(contentType),
    details: rec,
  });
}

function isDeviceUnauthorizedError(path: string, error: RuntimeApiError): boolean {
  // 仅真正的 Elves 设备/本机授权 401 触发重登；下游 CLI 424/backendAuthRequired 与次通道故障不踢出设备会话。
  return error.status === 401 && !error.backendAuthRequired && !error.secondaryChannel && !path.endsWith("/connect");
}

function resolveWsReadAction(path: string, method: RuntimeHttpMethod, idempotencyKey?: string | null): string | null {
  if (idempotencyKey) return null;
  if (method === "POST" && path.startsWith("/api/read/")) {
    const action = path.slice("/api/read/".length);
    return action && action !== "harnessDiagnostics" ? action : null;
  }
  if (method === "POST" && path.startsWith("/api/workspace/")) {
    const sub = path.slice("/api/".length);
    return WS_WORKSPACE_ACTIONS.has(sub) ? sub : null;
  }
  return method === "GET" && path === "/api/settings/shared" ? "settings/shared" : null;
}

function unwrapActionReceipt<T>(raw: unknown, receiptId: string, options: RuntimeActionOptions): T {
  if (options.rawReceipt) return validateReceiptEnvelope(raw, options.requireMatchingRequestId ? receiptId : null) as T;
  const rec = asRecord(raw);
  const looksLikeReceipt =
    typeof rec.state === "string" && VALID_RECEIPT_STATES.has(rec.state) && (Object.hasOwn(rec, "result") || Object.hasOwn(rec, "requestId"));
  if (!looksLikeReceipt) {
    if (options.requireMatchingRequestId) {
      throw new RuntimeApiError("操作回执不完整或与原请求不匹配，请核对原回执，勿重复提交。", {
        receiptId,
        operationState: "unknown",
        outcomeUnknown: true,
      });
    }
    return raw as T;
  }
  const envelope = validateReceiptEnvelope<Record<string, unknown>>(raw, options.requireMatchingRequestId ? receiptId : null);
  const result = asRecord(envelope.result);
  if (envelope.state === "completed") return (envelope.result ?? raw) as T;
  if (envelope.state === "pending" || envelope.state === "unknown") {
    const fallback = envelope.state === "pending" ? "操作仍在处理，请稍后核对回执。" : "操作结果尚未确认，请核对回执，勿重复提交。";
    throw new RuntimeApiError((typeof result.message === "string" && result.message) || fallback, {
      receiptId,
      operationState: envelope.state,
      outcomeUnknown: true,
      details: result,
    });
  }
  const failedStatus = typeof result.code === "number" && Number.isInteger(result.code) ? result.code : 422;
  throw new RuntimeApiError((typeof result.message === "string" && result.message) || "操作失败，请重试。", {
    status: failedStatus,
    receiptId,
    operationState: "failed",
    outcomeUnknown: result.outcomeUnknown === true,
    notSubmitted: result.notSent === true,
    backendAuthRequired: result.backendAuthRequired === true || failedStatus === 424,
    details: result,
  });
}

function assembleTransport(send: RuntimeTransport["request"], ctx: RuntimeTransportContext): RuntimeTransport {
  // 续签只切换请求代次，不切换草稿和回执的授权代次。即使宿主忽略 abort，迟到响应也不能写回。
  const request: RuntimeTransport["request"] = async <T>(path: string, opts: RuntimeRequestOptions = {}) => {
    if (ctx.isRenewing?.() && path !== "/api/session") throw new RuntimeApiError("本机授权恢复中", { notSubmitted: true });
    const generation = ctx.getRequestSignal?.();
    const signal = generation && opts.signal ? AbortSignal.any([generation, opts.signal]) : (generation ?? opts.signal);
    try {
      const result = await send<T>(path, { ...opts, signal });
      generation?.throwIfAborted();
      return result;
    } catch (error) {
      generation?.throwIfAborted();
      if (error instanceof RuntimeApiError && isDeviceUnauthorizedError(path, error)) ctx.onUnauthorized?.(error);
      throw error;
    }
  };
  const action: RuntimeTransport["action"] = async <T = Record<string, unknown>>(
    actionName: string,
    payload?: unknown,
    actionOpts: RuntimeActionOptions = {},
  ): Promise<T> => {
    const cleanAction = actionName.trim().replace(/^\/+/, "");
    if (!cleanAction) throw new RuntimeApiError("动作名称不能为空。", { status: 400, notSubmitted: true });
    const receiptId = actionOpts.receiptId?.trim() || generateIdempotencyKey(cleanAction);
    const raw = await request<unknown>(`/api/action/${cleanAction}`, {
      method: "POST",
      body: payload ?? {},
      idempotencyKey: receiptId,
      signal: actionOpts.signal,
      timeoutMs: actionOpts.timeoutMs,
      resourcePriority: actionOpts.resourcePriority,
      isSidePanel: actionOpts.isSidePanel,
      preferWsRead: false,
      headers: actionOpts.headers,
    });
    return unwrapActionReceipt<T>(raw, receiptId, actionOpts);
  };

  const readReceipt: RuntimeTransport["readReceipt"] = async <TResult = Record<string, unknown>>(
    receiptId: string,
    reqOpts: Omit<RuntimeRequestOptions, "method" | "body" | "idempotencyKey"> = {},
  ): Promise<RuntimeReceiptEnvelope<TResult>> => {
    const safeId = receiptId.trim();
    if (!safeId) throw new RuntimeApiError("回执 ID 无效。", { status: 400, notSubmitted: true });
    const raw = await request<unknown>(`/api/receipts/${encodeURIComponent(safeId)}`, {
      ...reqOpts,
      method: "GET",
      preferWsRead: false,
    });
    return validateReceiptEnvelope<TResult>(raw, safeId);
  };

  return {
    request,
    action,
    readReceipt,
    subscribeEvents: ctx.subscribeEvents,
    bindStreamPacer: ctx.bindStreamPacer,
    getDeviceId: ctx.getDeviceId,
    getScope: ctx.getScope,
    getAuthEpoch: ctx.getAuthEpoch,
    getConnected: ctx.getConnected,
    getReadOnly: ctx.getReadOnly,
    getEnabledInstanceIds: ctx.getEnabledInstanceIds,
    onUnauthorized: ctx.onUnauthorized,
  };
}

export interface CreateFetchRuntimeTransportOptions extends RuntimeTransportContext {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  /** 可选注入宿主 channels.js::readJsonOverWsOrFallback 实现只读 WS 快车道复用 */
  readonly readOverWs?: HostWsReadFn | null;
  /** 可选注入宿主 request-scheduler.js::runScheduledRequest 实现优先级并发调度复用 */
  readonly scheduleRequest?: HostScheduleRequestFn | null;
}

/** 创建默认 fetch 驱动（可无侵入挂接宿主 WS 快车道、请求调度器与事件流）的 RuntimeTransport 实例。 */
export function createFetchRuntimeTransport(options: CreateFetchRuntimeTransportOptions = {}): RuntimeTransport {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const request: RuntimeTransport["request"] = async <T = unknown>(path: string, reqOpts: RuntimeRequestOptions = {}): Promise<T> => {
    const method: RuntimeHttpMethod = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
    const encodedBody = method === "GET" || reqOpts.body === undefined ? undefined : JSON.stringify(reqOpts.body);
    const bodyBytes = encodedBody ? (typeof TextEncoder === "function" ? new TextEncoder().encode(encodedBody).length : encodedBody.length * 2) : 0;
    const isAction = path.startsWith("/api/action/");
    const timeoutMs = reqOpts.timeoutMs !== undefined ? reqOpts.timeoutMs : defaultTimeoutForPath(path, bodyBytes);
    const controller = timeoutMs > 0 ? new AbortController() : null;
    const callerSignal = reqOpts.signal;
    let timedOut = false;
    const onCallerAbort = () => controller?.abort(callerSignal?.reason);
    if (callerSignal?.aborted) onCallerAbort();
    else if (controller && callerSignal) callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new DOMException("远程请求超时", "TimeoutError"));
          }, timeoutMs)
        : null;

    const executeFetch = async (transportSignal: AbortSignal | undefined): Promise<T> => {
      const wsAction = reqOpts.preferWsRead !== false ? resolveWsReadAction(path, method, reqOpts.idempotencyKey) : null;
      if (wsAction && typeof options.readOverWs === "function") {
        const wsResult = await options.readOverWs({ action: wsAction, payload: reqOpts.body, signal: transportSignal });
        if (wsResult.handled) return wsResult.value as T;
      }
      const headers: Record<string, string> = { ...(reqOpts.headers ?? {}) };
      if (encodedBody !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
      if (reqOpts.idempotencyKey) headers["Idempotency-Key"] = reqOpts.idempotencyKey;

      const fetchFn = options.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== "function") throw new RuntimeApiError("当前运行环境缺少 fetch 实现。", { notSubmitted: true });
      const response = await fetchFn(`${baseUrl}${path}`, {
        method,
        credentials: "same-origin",
        redirect: "error",
        headers,
        ...(encodedBody !== undefined ? { body: encodedBody } : {}),
        ...(transportSignal ? { signal: transportSignal } : {}),
        ...(reqOpts.keepalive === true ? { keepalive: true } : {}),
      });
      const contentType = response.headers?.get?.("Content-Type") ?? "";
      let parsed: unknown = null;
      try {
        const text = await response.text();
        if (text) parsed = JSON.parse(text);
      } catch (parseErr) {
        if (transportSignal?.aborted) throw parseErr;
        if (response.ok) {
          throw new RuntimeApiError(isAction ? "未能读取操作回执，请核对原请求结果，勿重复提交。" : "响应读取失败，请检查网络后重试。", {
            status: response.status,
            responseReadFailed: true,
            outcomeUnknown: isAction,
            operationState: isAction ? "unknown" : undefined,
            cause: parseErr,
          });
        }
        parsed = { message: `HTTP ${response.status}` };
      }
      if (!response.ok) throw buildErrorFromResponse(path, response.status, parsed, contentType);
      return parsed as T;
    };

    try {
      const effectiveSignal = controller?.signal ?? callerSignal;
      if (typeof options.scheduleRequest === "function") {
        return await options.scheduleRequest({
          path,
          priority: reqOpts.resourcePriority ?? "foreground",
          signal: effectiveSignal,
          isSidePanel: reqOpts.isSidePanel,
          run: executeFetch,
        });
      }
      return await executeFetch(effectiveSignal);
    } catch (rawError) {
      if (timedOut) {
        throw new RuntimeApiError(
          isAction
            ? "等待上传或回包已超时，正在核对原请求回执；不会自动重发。"
            : path.startsWith("/api/read/")
              ? "会话数据读取超时，请检查线路状态后重试。"
              : "读取超时，请检查网络后重试。",
          { outcomeUnknown: isAction, operationState: isAction ? "unknown" : undefined, actionTimedOut: isAction, cause: rawError },
        );
      }
      if (isAbortError(rawError)) throw rawError;
      const normalized = toRuntimeApiError(rawError, `请求 ${path} 失败`);
      throw normalized;
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (controller && callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };
  return assembleTransport(request, options);
}

/** 宿主 features/api.js 原生调用函数签名 */
export type HostApiFn = (
  path: string,
  body?: unknown,
  idempotencyKey?: string | null,
  signal?: AbortSignal,
  options?: { readonly resourcePriority?: RuntimeResourcePriority; readonly isSidePanel?: boolean; readonly recoveryProbe?: boolean },
) => Promise<unknown>;

export interface HostBridgedTransportOptions extends RuntimeTransportContext {
  /** 注入宿主 assets/harness/features/api.js::api（自动复用 WS 快车道、线路测量、并发调度与 401 治理） */
  readonly hostApi: HostApiFn;
  /** 可选：DELETE / keepalive 租约撤销走同源 fetch */
  readonly fetchImpl?: typeof fetch;
}

/** 复用宿主 `features/api.js` + `events-client.js` + `stream-pacer.js` 构造 RuntimeTransport。 */
export function createHostBridgedTransport(options: HostBridgedTransportOptions): RuntimeTransport {
  const fallbackFetch = createFetchRuntimeTransport({ fetchImpl: options.fetchImpl });
  const request: RuntimeTransport["request"] = async <T = unknown>(path: string, reqOpts: RuntimeRequestOptions = {}): Promise<T> => {
    const method: RuntimeHttpMethod = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
    if (method === "DELETE" || reqOpts.keepalive === true) return fallbackFetch.request<T>(path, reqOpts);
    try {
      return (await options.hostApi(path, method === "GET" ? undefined : (reqOpts.body ?? {}), reqOpts.idempotencyKey ?? null, reqOpts.signal, {
        resourcePriority: reqOpts.resourcePriority ?? "foreground",
        isSidePanel: reqOpts.isSidePanel,
        recoveryProbe: reqOpts.recoveryProbe,
      })) as T;
    } catch (error) {
      if (isAbortError(error)) throw error;
      const normalized = toRuntimeApiError(error, `请求 ${path} 失败`);
      throw normalized;
    }
  };
  return assembleTransport(request, options);
}
