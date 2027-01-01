// 工作区运行时统一传输契约层（runtimeTransport.ts）：
// - 严禁重写底层 WebSocket / SharedWorker 传输：默认提供轻量 fetch 适配，同时通过 RuntimeTransport 契约接口
//   完整支持注入宿主 channels.js / request-scheduler.js / events-client.js / stream-pacer.js；
// - 统一封装 Idempotency-Key、超时控制、401 设备授权失效边界与 RemoteReceipt 回执状态裁决。

import {
  WORKSPACE_READ_ENDPOINT_BY_PATH,
  isNetworkFailure,
  measurementsExcludingOrigin,
  raceRemoteRead,
  requestRemote,
} from "../../../../../assets/harness/channels.js";
import { REQUEST_PRIORITY, bumpReadMutationEpoch, getReadMutationEpoch, promoteScheduledSignal } from "../../../../../assets/harness/core/request-scheduler.js";
import { receiveDiagnosticRequest as defaultReceiveDiagnosticRequest } from "../../../../../assets/harness/diagnostics.js";
import { operationErrorState, receiptResultState, resolveActionRequestTimeoutMs } from "../../protocol/api";
import { currentChannelMeasurements, markMessageChannelUnavailable } from "../../protocol/session/connection-state";
import type { BindHostStreamPacerOptions, HostStreamPacerRegisterFn, StreamPacerExternalStore } from "../../stores/streamPacerStore";

// 延迟加载 assets/harness/pwa.js：保留浏览器侧真实 beginPwaForegroundWork，避免无 document 的 Node 环境导入崩溃。（LP-0426 按 6072e9be6 恢复）
let defaultBeginPwaForegroundWork: (options?: { readonly priority?: RuntimeResourcePriority }) => () => void = () => () => {};
if (typeof document !== "undefined") {
  void import("../../../../../assets/harness/pwa.js").then(
    mod => {
      if (typeof mod?.beginPwaForegroundWork === "function") {
        defaultBeginPwaForegroundWork = mod.beginPwaForegroundWork as (options?: { readonly priority?: RuntimeResourcePriority }) => () => void;
      }
    },
    () => undefined,
  );
}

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
  readonly buildError?: (status: number, body: unknown) => RuntimeApiError;
  readonly onChannelFailure?: (origin: string) => void;
}) => Promise<{ readonly handled: boolean; readonly value?: unknown }>;

export type HostScheduleRequestFn = (<T>(params: {
  readonly path: string;
  readonly priority: RuntimeResourcePriority;
  readonly dedupeKey?: string | null;
  readonly signal?: AbortSignal;
  readonly callerSignal?: AbortSignal;
  readonly isSidePanel?: boolean;
  readonly run: (signal: AbortSignal | undefined, acquireHttpSlot?: () => Promise<(() => void) | null>) => Promise<T>;
}) => Promise<T>) & {
  /** 标注调度器已接管按 dedupeKey 的在途去重与多订阅方深拷贝隔离，允许跳过内层重复 inFlightDedupe（OPT-052） */
  readonly ownsInFlightDedupe?: boolean;
};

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
  readonly getEnabledInstanceIds?: () => readonly string[] | undefined;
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
  // 按 6072e9be6 恢复（LP-0424）：旧位置 assets/harness/features/api.js:155-158
  readonly onboardingCommand?: string;
  readonly instanceLabel?: string;
  readonly conflictInstanceId?: string;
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
  readonly onboardingCommand?: string;
  readonly instanceLabel?: string;
  readonly conflictInstanceId?: string;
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
    this.onboardingCommand = init.onboardingCommand;
    this.instanceLabel = init.instanceLabel;
    this.conflictInstanceId = init.conflictInstanceId;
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

/**
 * 提升在途后台读请求的调度优先级（P3 → P2）并开启 PWA 前台保活。
 * 按 6072e9be6 恢复（LP-0075）：旧位置 assets/harness/features/api.js:271-278
 */
export function promoteReadPriority(
  request:
    | {
        resourcePriority?: RuntimeResourcePriority;
        apiStarted?: boolean;
        controller?: AbortController | null;
        releasePriority?: (() => void) | null;
      }
    | null
    | undefined,
  resourcePriority: RuntimeResourcePriority,
): void {
  if (!request || resourcePriority === "background" || request.resourcePriority !== "background") return;
  request.resourcePriority = "foreground";
  if (request.apiStarted) request.releasePriority = defaultBeginPwaForegroundWork({ priority: "foreground" });
  if (request.controller?.signal) {
    promoteScheduledSignal(request.controller.signal, typeof REQUEST_PRIORITY === "object" ? REQUEST_PRIORITY.P2 : 2);
  }
}

function cloneSharedReadPayload<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (typeof globalThis.structuredClone === "function") {
    try {
      return globalThis.structuredClone(value);
    } catch {
      // 含不可克隆字段时回退 JSON 拷贝
    }
  }
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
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

/** 按路径与请求体解析默认超时时间（毫秒）。 */
export function resolveDefaultRequestTimeoutMs(path: string, body?: unknown, bodyBytes = 0): number {
  if (path === "/api/session" || path.startsWith("/api/receipts/")) return 15_000;
  if (path.startsWith("/api/read/")) return 60_000;
  if (path.startsWith("/api/action/")) return resolveActionRequestTimeoutMs(path, bodyBytes);
  // 手动升级与官方一键安装后端上限 10 分钟，前端超时放宽至 11 分钟，避免长下载被 45 秒设置超时误断。（LP-0200 按 6072e9be6 恢复）
  if (path === "/api/settings/instance" && body && typeof body === "object") {
    const operation = (body as { readonly operation?: unknown }).operation;
    if (operation === "upgrade" || operation === "install") return 11 * 60_000;
  }
  return 45_000;
}

function defaultTimeoutForPath(path: string, bodyBytes: number, body?: unknown): number {
  return resolveDefaultRequestTimeoutMs(path, body, bodyBytes);
}

/** 将任意底层异常归一化为 RuntimeApiError */
export function toRuntimeApiError(error: unknown, fallbackMessage = "请求失败，请稍后重试。"): RuntimeApiError {
  if (error instanceof RuntimeApiError) return error;
  // 按 6072e9be6 恢复（LP-0404）：旧位置 assets/harness/channels.js:57、session-files.js:1490，
  // 经 isNetworkFailure 拦截浏览器 fetch 网络失败（TypeError）转为中文并保留原 TypeError 为 cause，绝不透出英文 Failed to fetch。
  if (isNetworkFailure(error)) {
    return new RuntimeApiError("无法连接电脑端服务，请重试。", { cause: error });
  }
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
    const rawDetails =
      rec.details && typeof rec.details === "object" && !Array.isArray(rec.details)
        ? (rec.details as Readonly<Record<string, unknown>>)
        : rec.result && typeof rec.result === "object" && !Array.isArray(rec.result)
          ? (rec.result as Readonly<Record<string, unknown>>)
          : undefined;
    const pickStr = (key: string): string | undefined => {
      if (typeof rec[key] === "string" && (rec[key] as string).trim()) return (rec[key] as string).trim();
      if (rawDetails && typeof rawDetails[key] === "string" && (rawDetails[key] as string).trim()) return (rawDetails[key] as string).trim();
      return undefined;
    };
    // 按 6072e9be6 恢复（LP-0424）：旧位置 assets/harness/features/api.js:155-158
    return new RuntimeApiError(rawMsg.trim() || fallbackMessage, {
      status,
      errorCode: pickStr("errorCode"),
      onboardingCommand: pickStr("onboardingCommand"),
      instanceLabel: pickStr("instanceLabel"),
      conflictInstanceId: pickStr("conflictInstanceId"),
      operationState: opState,
      outcomeUnknown: rec.outcomeUnknown === true,
      notSubmitted: rec.notSubmitted === true || rec.notSent === true,
      backendAuthRequired: rec.backendAuthRequired === true || status === 424,
      secondaryChannel: rec.secondaryChannel === true,
      remoteApplicationError: rec.remoteApplicationError === true,
      receiptId: typeof rec.receiptId === "string" ? rec.receiptId : undefined,
      actionTimedOut: rec.actionTimedOut === true,
      responseReadFailed: rec.responseReadFailed === true,
      details: rawDetails,
      cause: error,
    });
  }
  return new RuntimeApiError(typeof error === "string" && error.trim() ? error.trim() : fallbackMessage, { cause: error });
}

function buildErrorFromResponse(path: string, status: number, payload: unknown, contentType: string): RuntimeApiError {
  const rec = asRecord(payload);
  // 按 6072e9be6 恢复（LP-0426）：旧位置 assets/harness/features/api.js:145（保留服务端错误原文含首尾空白与换行，仅空串时回退 error / HTTP status）
  const message = (typeof rec.message === "string" && rec.message) || (typeof rec.error === "string" && rec.error) || `HTTP ${status}`;
  const outcomeUnknown = rec.outcomeUnknown === true;
  // 按 6072e9be6 恢复（LP-0424）：旧位置 assets/harness/features/api.js:155-158
  return new RuntimeApiError(message, {
    status,
    errorCode: typeof rec.errorCode === "string" ? rec.errorCode : undefined,
    onboardingCommand: typeof rec.onboardingCommand === "string" ? rec.onboardingCommand : undefined,
    instanceLabel: typeof rec.instanceLabel === "string" ? rec.instanceLabel : undefined,
    conflictInstanceId: typeof rec.conflictInstanceId === "string" ? rec.conflictInstanceId : undefined,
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

function isReadOnlySettingsPayload(path: string, body: unknown): boolean {
  if (
    !["/api/settings/permissions", "/api/settings/instructions", "/api/settings/claude-recap", "/api/settings/instance", "/api/settings/instance-api"].includes(
      path,
    )
  ) {
    return false;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  return Object.keys(record).every(
    k => k === "instanceId" || k === "section" || k === "backend" || k === "scope" || k === "forceReload" || (k === "operation" && record.operation === "read"),
  );
}

const WORKSPACE_READ_ENDPOINTS_LOOKUP = WORKSPACE_READ_ENDPOINT_BY_PATH as ReadonlyMap<string, { readonly wsAction: string }>;

function isMutatingApiRequest(path: string, method: RuntimeHttpMethod, body: unknown): boolean {
  if (method === "GET" || body === undefined) return false;
  if (path.startsWith("/api/read/")) return false;
  if (isReadOnlySettingsPayload(path, body)) return false;
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (path === "/api/settings/mcp" && record && (record.action === "read" || record.action === "preview")) return false;
  if (path === "/api/settings/skills" && record && (record.action === "read" || record.action === "detail")) return false;
  if (WORKSPACE_READ_ENDPOINTS_LOOKUP.has(path)) return false;
  if (["/api/diagnostics", "/api/desktop/remote-access/status", "/api/desktop/remote-access/credentials"].includes(path)) return false;
  if (path === "/api/settings/environments" && record?.force !== true) return false;
  return true;
}

function resolveWsReadAction(path: string, method: RuntimeHttpMethod, idempotencyKey?: string | null, body?: unknown): string | null {
  if (idempotencyKey) return null;
  if (method === "POST" && path.startsWith("/api/read/")) {
    const action = path.slice("/api/read/".length);
    return action && action !== "harnessDiagnostics" ? action : null;
  }
  if (method === "POST" && path.startsWith("/api/workspace/")) {
    const endpoint = WORKSPACE_READ_ENDPOINTS_LOOKUP.get(path);
    if (endpoint) return endpoint.wsAction;
    const sub = path.slice("/api/".length);
    return WS_WORKSPACE_ACTIONS.has(sub) ? sub : null;
  }
  if (method === "GET" && ["/api/settings/shared", "/api/settings/conversation-naming", "/api/settings/prompt-optimization"].includes(path)) {
    return path.slice("/api/".length);
  }
  if (method === "POST" && path === "/api/settings/environments") return "settings/environments";
  if (method === "POST" && isReadOnlySettingsPayload(path, body)) return path.slice("/api/".length);
  return null;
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
    errorCode: typeof result.errorCode === "string" ? result.errorCode : undefined,
    onboardingCommand: typeof result.onboardingCommand === "string" ? result.onboardingCommand : undefined,
    instanceLabel: typeof result.instanceLabel === "string" ? result.instanceLabel : undefined,
    conflictInstanceId: typeof result.conflictInstanceId === "string" ? result.conflictInstanceId : undefined,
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
    // 按 6072e9be6 恢复（LP-0743）：旧位置 features/sidebar/thread-deletion.js:276-280；
    // 严格核对回执显式携带的 requestId 与原请求一致，缺失或不匹配一律判不匹配并保持通道健康不被误标离线。
    const record = asRecord(raw);
    const rawRequestId = typeof record.requestId === "string" ? record.requestId : "";
    if (!rawRequestId || rawRequestId !== safeId) {
      throw new RuntimeApiError("操作回执与原请求不匹配，请核对原请求结果，勿重复提交。", {
        outcomeUnknown: true,
        operationState: "unknown",
        receiptId: safeId,
      });
    }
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

export type RemoteTransportRequestFn = (
  path: string,
  options: RequestInit,
  consume: (response: Response) => Promise<unknown>,
  measurements?: unknown,
  onUnavailable?: ((origin: string) => void) | null,
) => Promise<unknown>;

export type RemoteTransportRaceReadFn = (
  path: string,
  options: RequestInit,
  consume: (response: Response) => Promise<unknown>,
  onLatency?: ((origin: string, latencyMs: number) => void) | null,
  raceOptions?: { readonly recoveryProbe?: boolean },
) => Promise<unknown>;

export interface CreateFetchRuntimeTransportOptions extends RuntimeTransportContext {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  /** 可选注入宿主 channels.js::readJsonOverWsOrFallback 实现只读 WS 快车道复用 */
  readonly readOverWs?: HostWsReadFn | null;
  /** 可选注入宿主 request-scheduler.js::runScheduledRequest 实现优先级并发调度复用 */
  readonly scheduleRequest?: HostScheduleRequestFn | null;
  /** 可选注入双通道请求/竞速函数（默认生产同源走 channels.js::requestRemote / raceRemoteRead，LP-0426） */
  readonly remoteRequestFn?: RemoteTransportRequestFn | null;
  readonly remoteRaceReadFn?: RemoteTransportRaceReadFn | null;
  readonly onChannelLatency?: ((origin: string, latencyMs: number) => void) | null;
  /** 可选注入 PWA 在途保活（默认走 assets/harness/pwa.js::beginPwaForegroundWork，LP-0426） */
  readonly beginPwaForegroundWork?: (options?: { readonly priority?: RuntimeResourcePriority }) => () => void;
  /** 可选注入诊断采样上报（默认走 assets/harness/diagnostics.js::receiveDiagnosticRequest，LP-0426） */
  readonly receiveDiagnosticRequest?: (request: unknown) => void;
}

/** 创建默认 fetch/双通道驱动（复用宿主 WS 快车道、并发去重、双通道竞速/故障切换、PWA 保活与诊断采样）的 RuntimeTransport 实例。 */
export function createFetchRuntimeTransport(options: CreateFetchRuntimeTransportOptions = {}): RuntimeTransport {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  // 按 6072e9be6 恢复（LP-0426 / fix4 G1-E）：旧位置 assets/harness/features/api.js:128-245
  // 维护带调用方引用计数的只读在途去重槽位：并发同键请求合并为单次底层传输，全部调用方都中止时立即中止底层 fetch signal。
  interface InFlightDedupeSlot {
    readonly promise: Promise<unknown>;
    readonly controller: AbortController;
    readonly callers: Set<symbol>;
    settled: boolean;
  }
  const inFlightDedupe = new Map<string, InFlightDedupeSlot>();
  const beginPwaWork = options.beginPwaForegroundWork ?? ((opts?: { readonly priority?: RuntimeResourcePriority }) => defaultBeginPwaForegroundWork(opts));
  const reportDiagnostics = options.receiveDiagnosticRequest ?? defaultReceiveDiagnosticRequest;

  const request: RuntimeTransport["request"] = async <T = unknown>(path: string, reqOpts: RuntimeRequestOptions = {}): Promise<T> => {
    const method: RuntimeHttpMethod = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
    const encodedBody = method === "GET" || reqOpts.body === undefined ? undefined : JSON.stringify(reqOpts.body);
    const bodyBytes = encodedBody ? (typeof TextEncoder === "function" ? new TextEncoder().encode(encodedBody).length : encodedBody.length * 2) : 0;
    const isAction = path.startsWith("/api/action/");
    const resourcePriority: RuntimeResourcePriority = reqOpts.resourcePriority ?? "foreground";
    const isMutating = isMutatingApiRequest(path, method, reqOpts.body);
    if (isMutating) bumpReadMutationEpoch();

    const readAction = !reqOpts.idempotencyKey && reqOpts.body !== undefined && path.startsWith("/api/read/") ? path.slice("/api/read/".length) : null;
    const deviceId = typeof options.getDeviceId === "function" ? options.getDeviceId() : "";
    const mutationEpoch = getReadMutationEpoch();
    const dedupeKey = readAction && readAction !== "sidePresence" ? JSON.stringify([deviceId || "", mutationEpoch, path, encodedBody || "{}"]) : null;
    // 按 6072e9be6 恢复（LP-0426 / LP-0075）并单层去重收口（OPT-052 / 阶段 3.9-6）：
    // 调度器标注 ownsInFlightDedupe=true（或经 runScheduledRequest 透传 acquireHttpSlot.ownsInFlightDedupe=true）时跳过内层 inFlightDedupe；
    // 无调度器或传入未标注的自定义包装时仍启用内层 inFlightDedupe 兜底，保证并发同键只读请求合并为单次底层传输并隔离副本。
    // 仅在非 keepalive 请求时启用调度器；pagehide 期间的 keepalive 租约撤销必须绕过 request-scheduler 的窗口卸载守卫。（fix4 G1-E：LP-0347）
    const hasScheduler = typeof options.scheduleRequest === "function" && reqOpts.keepalive !== true;
    const schedulerOwnsDedupe = hasScheduler && (options.scheduleRequest as { readonly ownsInFlightDedupe?: boolean }).ownsInFlightDedupe === true;
    const callerSignal = reqOpts.signal;

    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? new DOMException("Aborted", "AbortError");
    }

    const timeoutMs = reqOpts.timeoutMs !== undefined ? reqOpts.timeoutMs : defaultTimeoutForPath(path, bodyBytes, reqOpts.body);
    const controller = timeoutMs > 0 ? new AbortController() : null;
    let timedOut = false;
    // 每个调用方持有独立的 controller，始终绑定 callerSignal；并发去重由 request-scheduler 与 inFlightDedupe 按引用计数协同中止底层 fetch。（fix4 G1-E）
    const onCallerAbort = () => {
      controller?.abort(callerSignal?.reason);
    };
    if (callerSignal?.aborted) onCallerAbort();
    else if (controller && callerSignal) callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    const timer =
      controller && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new DOMException("远程请求超时", "TimeoutError"));
          }, timeoutMs)
        : null;

    const releaseForeground = !["/api/read/models", "/api/read/skills"].includes(path) ? beginPwaWork({ priority: resourcePriority }) : null;

    const consumeResponse = async (response: Response, transportSignal: AbortSignal | undefined): Promise<T> => {
      const contentType = response.headers?.get?.("Content-Type") ?? "";
      let parsed: unknown = null;
      try {
        if (typeof response.text === "function") {
          const text = await response.text();
          if (text) parsed = JSON.parse(text);
        } else {
          parsed = await response.json();
        }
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
        // 标记非 2xx 响应体无法按 JSON 解析，供变更页等按 6072e9be6 格式化「无法读取服务响应（HTTP <status>）」，同时保持 message 为 HTTP <status> 不影响既有端点（LP-0778）
        parsed = { message: `HTTP ${response.status}`, nonJsonResponse: true };
      }
      if (!response.ok) throw buildErrorFromResponse(path, response.status, parsed, contentType);
      // 按 6072e9be6 恢复（LP-0743）：/api/receipts/ 回执身份一致性由 readReceipt 校验，避免在通道 consume 阶段抛出 responseReadFailed 误把健康主线路标为离线。
      return parsed as T;
    };

    const readChannelMeasurements = () => (typeof location !== "undefined" && typeof location.origin === "string" ? currentChannelMeasurements() : []);

    const executeFetch = async (transportSignal: AbortSignal | undefined, acquireHttpSlot?: () => Promise<(() => void) | null>): Promise<T> => {
      let httpMeasurements = readChannelMeasurements();
      let wsMarkedUnavailable = false;
      const markWsOriginUnavailable = (origin: string) => {
        if (!origin) return;
        wsMarkedUnavailable = true;
        markMessageChannelUnavailable(origin, httpMeasurements);
        httpMeasurements = measurementsExcludingOrigin(origin, readChannelMeasurements());
      };

      const wsAction = reqOpts.preferWsRead !== false ? resolveWsReadAction(path, method, reqOpts.idempotencyKey, reqOpts.body) : null;
      if (wsAction && typeof options.readOverWs === "function") {
        let wsResult: { readonly handled: boolean; readonly value?: unknown } | null = null;
        try {
          wsResult = await options.readOverWs({
            action: wsAction,
            payload: reqOpts.body,
            signal: transportSignal,
            buildError: (status, rpcBody) => buildErrorFromResponse(path, status, rpcBody, "application/json"),
            onChannelFailure: markWsOriginUnavailable,
          });
        } catch (wsError) {
          // 仅当对端 WS 明确不支持 settings/* 只读动作（返回 404 Unsupported WS action）时回落原 HTTP 端点，其余业务/鉴权错误原样抛出。
          const canFallbackUnsupportedSettingsWs =
            wsAction.startsWith("settings/") && isRuntimeApiError(wsError) && wsError.status === 404 && /unsupported ws action/i.test(wsError.message);
          if (!canFallbackUnsupportedSettingsWs) throw wsError;
        }
        if (wsResult?.handled) return wsResult.value as T;
        if (!wsMarkedUnavailable) {
          httpMeasurements = readChannelMeasurements();
        }
      }

      const headers: Record<string, string> = { ...(reqOpts.headers ?? {}) };
      if (encodedBody !== undefined && !Object.keys(headers).some(k => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
      if (reqOpts.idempotencyKey) headers["Idempotency-Key"] = reqOpts.idempotencyKey;
      const fetchInit: RequestInit = {
        method,
        credentials: "same-origin",
        redirect: "error",
        headers,
        ...(encodedBody !== undefined ? { body: encodedBody } : {}),
        ...(transportSignal ? { signal: transportSignal } : {}),
        ...(reqOpts.keepalive === true ? { keepalive: true } : {}),
      };

      const releaseSlot = typeof acquireHttpSlot === "function" ? await acquireHttpSlot() : null;
      try {
        const useInjectedDualChannel = typeof options.remoteRaceReadFn === "function" || typeof options.remoteRequestFn === "function";
        const useBrowserDualChannel = !options.fetchImpl && baseUrl === "" && reqOpts.keepalive !== true && typeof window !== "undefined";
        if (useInjectedDualChannel || useBrowserDualChannel) {
          // 按 6072e9be6 恢复（LP-0671 / LP-0674）：旧位置 assets/harness/features/api.js:95-96；
          // 显式 recoveryProbe 的 GET /api/session 始终透传给 raceRemoteRead / requestRemote，避免无 onChannelLatency 时丢失恢复探测标记。
          const preferRace =
            typeof options.remoteRaceReadFn === "function"
              ? !isMutating
              : path === "/api/session" && method === "GET" && (typeof options.onChannelLatency === "function" || reqOpts.recoveryProbe === true);
          if (preferRace) {
            const raceFn = options.remoteRaceReadFn ?? (raceRemoteRead as unknown as RemoteTransportRaceReadFn);
            return (await raceFn(path, fetchInit, res => consumeResponse(res, transportSignal), options.onChannelLatency ?? null, {
              recoveryProbe: reqOpts.recoveryProbe === true,
            })) as T;
          }
          const reqFn = options.remoteRequestFn ?? (requestRemote as unknown as RemoteTransportRequestFn);
          const remoteFetchInit = reqOpts.recoveryProbe === true ? ({ ...fetchInit, recoveryProbe: true } as RequestInit) : fetchInit;
          return (await reqFn(
            path,
            remoteFetchInit,
            res => consumeResponse(res, transportSignal),
            httpMeasurements,
            origin => markMessageChannelUnavailable(origin, httpMeasurements),
          )) as T;
        }

        const fetchFn = options.fetchImpl ?? globalThis.fetch;
        if (typeof fetchFn !== "function") throw new RuntimeApiError("当前运行环境缺少 fetch 实现。", { notSubmitted: true });
        const response = await fetchFn(`${baseUrl}${path}`, fetchInit);
        return await consumeResponse(response, transportSignal);
      } finally {
        if (typeof releaseSlot === "function") releaseSlot();
      }
    };

    const attachSlotCaller = (slot: InFlightDedupeSlot, waitSignal: AbortSignal | undefined, cloneResult: boolean): Promise<T> => {
      const callerToken = Symbol("dedupe-caller");
      slot.callers.add(callerToken);
      const releaseCaller = (reason?: unknown, aborted = false) => {
        if (!slot.callers.delete(callerToken)) return;
        if (aborted && slot.callers.size === 0 && !slot.settled) {
          if (dedupeKey && inFlightDedupe.get(dedupeKey) === slot) {
            inFlightDedupe.delete(dedupeKey);
          }
          slot.controller.abort(reason);
        }
      };
      if (waitSignal?.aborted) {
        releaseCaller(waitSignal.reason, true);
        return Promise.reject(waitSignal.reason ?? new DOMException("Aborted", "AbortError"));
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          releaseCaller(waitSignal?.reason, true);
          reject(waitSignal?.reason ?? new DOMException("Aborted", "AbortError"));
        };
        waitSignal?.addEventListener("abort", onAbort, { once: true });
        slot.promise.then(
          val => {
            waitSignal?.removeEventListener("abort", onAbort);
            releaseCaller();
            resolve((cloneResult ? cloneSharedReadPayload(val) : val) as T);
          },
          err => {
            waitSignal?.removeEventListener("abort", onAbort);
            releaseCaller();
            reject(err);
          },
        );
      });
    };

    const runWithDedupe = (transportSignal: AbortSignal | undefined, acquireHttpSlot?: () => Promise<(() => void) | null>): Promise<T> => {
      if (!dedupeKey || (acquireHttpSlot as { readonly ownsInFlightDedupe?: boolean } | undefined)?.ownsInFlightDedupe === true) {
        return executeFetch(transportSignal, acquireHttpSlot);
      }
      const existing = inFlightDedupe.get(dedupeKey);
      if (existing && !existing.settled) {
        return attachSlotCaller(existing, transportSignal, true);
      }
      const sharedController = new AbortController();
      let slot!: InFlightDedupeSlot;
      const execPromise = executeFetch(sharedController.signal, acquireHttpSlot).finally(() => {
        slot.settled = true;
        if (inFlightDedupe.get(dedupeKey) === slot) {
          inFlightDedupe.delete(dedupeKey);
        }
      });
      slot = {
        promise: execPromise,
        controller: sharedController,
        callers: new Set(),
        settled: false,
      };
      inFlightDedupe.set(dedupeKey, slot);
      return attachSlotCaller(slot, transportSignal, false);
    };

    return (async (): Promise<T> => {
      try {
        const effectiveSignal = controller?.signal ?? callerSignal;
        const result = hasScheduler
          ? await options.scheduleRequest!({
              path,
              priority: resourcePriority,
              dedupeKey,
              signal: effectiveSignal,
              callerSignal,
              isSidePanel: reqOpts.isSidePanel,
              run: schedulerOwnsDedupe ? executeFetch : runWithDedupe,
            })
          : await runWithDedupe(effectiveSignal);

        const receiptState = result && typeof result === "object" ? (result as { readonly state?: unknown }).state : undefined;
        if (isMutating || (path.startsWith("/api/receipts/") && typeof receiptState === "string" && receiptState !== "pending")) {
          bumpReadMutationEpoch();
        }
        if (path === "/api/session" && !callerSignal?.aborted && result && typeof result === "object") {
          const diag = (result as { readonly diagnosticsRequest?: unknown }).diagnosticsRequest;
          if (diag) reportDiagnostics(diag);
        }
        return result;
      } catch (rawError) {
        // 按 6072e9be6 恢复（LP-0808）：底层显式抛出空 message 的 Error("")（非网络异常）时保留空文案，
        // 避免覆盖为「请求 ${path} 失败」吞掉对话框/表单自身的空错误兜底提示。
        const emptyExplicitError = rawError instanceof Error && rawError.message === "" && !isNetworkFailure(rawError);
        const normalizedForEpoch = isRuntimeApiError(rawError) ? rawError : toRuntimeApiError(rawError, emptyExplicitError ? "" : `请求 ${path} 失败`);
        if (isMutating && !normalizedForEpoch.notSubmitted) {
          bumpReadMutationEpoch();
        }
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
        throw normalizedForEpoch;
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (controller && callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
        if (typeof releaseForeground === "function") releaseForeground();
      }
    })();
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
      // 按 6072e9be6 恢复（LP-0808）：保留显式空 message Error("")，让调用方按 6072e9be6 约定回落自身兜底文案。
      const emptyExplicitError = error instanceof Error && error.message === "" && !isNetworkFailure(error);
      const normalized = toRuntimeApiError(error, emptyExplicitError ? "" : `请求 ${path} 失败`);
      throw normalized;
    }
  };
  return assembleTransport(request, options);
}
