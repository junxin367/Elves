// 设置中心统一结构化 HTTP 请求客户端（adapter/httpClient.ts）：
// - 优先走 SettingsRuntimeBridge.request（复用宿主 WS 快车道、线路测量与超时治理），回退至自定义 request 或同源 fetch；
// - 统一将非 2xx 与业务异常标准化为 SettingsApiError（完整保留 status / code / errorCode / outcomeUnknown / revisionConflict / conflictInstanceId / details）。

import type { SettingsRuntimeBridge, SettingsRuntimeRequestOptions } from "../runtimeBridge";

export interface SettingsHttpRequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  signal?: AbortSignal;
  resourcePriority?: SettingsRuntimeRequestOptions["resourcePriority"];
}

export type SettingsHttpRequestFn = (path: string, options?: SettingsHttpRequestOptions) => Promise<unknown>;

export interface SettingsApiErrorInit {
  status?: number;
  code?: string;
  outcomeUnknown?: boolean;
  revisionConflict?: boolean;
  conflictInstanceId?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class SettingsApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly errorCode?: string;
  readonly outcomeUnknown: boolean;
  readonly revisionConflict: boolean;
  readonly conflictInstanceId?: string;
  readonly details?: Record<string, unknown>;

  constructor(message: string, init: SettingsApiErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "SettingsApiError";
    this.status = init.status;
    this.code = init.code;
    this.errorCode = init.code;
    this.outcomeUnknown = Boolean(init.outcomeUnknown || init.code === "outcomeUnknown");
    this.revisionConflict = Boolean(init.revisionConflict || init.code === "revisionConflict");
    this.conflictInstanceId = init.conflictInstanceId;
    this.details = init.details;
  }
}

export function isSettingsApiError(error: unknown): error is SettingsApiError {
  return error instanceof SettingsApiError;
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (error as { name?: unknown }).name === "AbortError";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function extractDetails(record: Record<string, unknown>): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = {};
  for (const key of [
    "onboardingCommand",
    "instanceLabel",
    "backendAuthRequired",
    "notSubmitted",
    "notSent",
    "remoteApplicationError",
    "operationState",
    "actionTimedOut",
    "responseReadFailed",
    "details",
  ]) {
    if (record[key] !== undefined) {
      details[key] = record[key];
    }
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

/** 将宿主 api()、fetch 或业务层抛出的任意异常统一转换为结构化 SettingsApiError（AbortError 除外）。 */
export function toSettingsApiError(error: unknown, fallbackMessage = "请求失败，请稍后重试。"): SettingsApiError {
  if (error instanceof SettingsApiError) return error;
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    const rawMessage = error instanceof Error ? error.message : typeof rec.message === "string" ? rec.message : "";
    const message = rawMessage.trim() || fallbackMessage;
    // 宿主 api.js 将 HTTP 状态码挂在 error.code（数字），业务码挂在 error.errorCode（字符串）。
    const status =
      typeof rec.status === "number" && Number.isInteger(rec.status)
        ? rec.status
        : typeof rec.code === "number" && Number.isInteger(rec.code)
          ? rec.code
          : undefined;
    const code =
      typeof rec.errorCode === "string" && rec.errorCode.trim()
        ? rec.errorCode.trim()
        : typeof rec.code === "string" && rec.code.trim()
          ? rec.code.trim()
          : undefined;
    const outcomeUnknown = rec.outcomeUnknown === true || code === "outcomeUnknown";
    const revisionConflict = rec.revisionConflict === true || code === "revisionConflict";
    const conflictInstanceId = typeof rec.conflictInstanceId === "string" && rec.conflictInstanceId.trim() ? rec.conflictInstanceId.trim() : undefined;
    return new SettingsApiError(message, {
      status,
      code,
      outcomeUnknown,
      revisionConflict,
      conflictInstanceId,
      details: extractDetails(rec),
      cause: error,
    });
  }
  const text = typeof error === "string" && error.trim() ? error.trim() : fallbackMessage;
  return new SettingsApiError(text, { cause: error });
}

function buildErrorFromHttpResponse(status: number, parsed: unknown): SettingsApiError {
  const record = asRecord(parsed);
  const message = typeof record.message === "string" && record.message.trim() ? record.message.trim() : `请求失败（HTTP ${status}）`;
  const code =
    typeof record.errorCode === "string" && record.errorCode.trim()
      ? record.errorCode.trim()
      : typeof record.code === "string" && record.code.trim()
        ? record.code.trim()
        : undefined;
  const conflictInstanceId = typeof record.conflictInstanceId === "string" && record.conflictInstanceId.trim() ? record.conflictInstanceId.trim() : undefined;
  return new SettingsApiError(message, {
    status,
    code,
    outcomeUnknown: record.outcomeUnknown === true || code === "outcomeUnknown",
    revisionConflict: record.revisionConflict === true || code === "revisionConflict",
    conflictInstanceId,
    details: extractDetails(record),
  });
}

function createFetchRequester(fetchFn: typeof fetch): SettingsHttpRequestFn {
  return async (path, options = {}) => {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = {};
    if (method === "POST") {
      headers["content-type"] = "application/json";
    }
    try {
      const response = await fetchFn(path, {
        method,
        credentials: "same-origin",
        headers,
        signal: options.signal,
        ...(method === "POST" ? { body: JSON.stringify(options.body ?? {}) } : {}),
      });
      const text = await response.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text };
        }
      }
      if (!response.ok) {
        throw buildErrorFromHttpResponse(response.status, parsed);
      }
      return parsed;
    } catch (error) {
      if (isAbortError(error) || isSettingsApiError(error)) throw error;
      const fallback = error instanceof Error && error.message === "" ? "" : `请求 ${path} 失败`;
      throw toSettingsApiError(error, fallback);
    }
  };
}

export interface CreateSettingsHttpClientOptions {
  bridge?: Pick<SettingsRuntimeBridge, "request">;
  request?: SettingsHttpRequestFn;
  fetchImpl?: typeof fetch;
}

export interface SettingsHttpClient {
  request: SettingsHttpRequestFn;
  get: <T = unknown>(path: string, options?: Omit<SettingsHttpRequestOptions, "method" | "body">) => Promise<T>;
  post: <T = unknown>(path: string, body?: unknown, options?: Omit<SettingsHttpRequestOptions, "method" | "body">) => Promise<T>;
}

/**
 * 创建统一设置 HTTP 客户端：
 * - 若注入 bridge.request 则优先走宿主 api() 通道，并统一包装结构化 SettingsApiError；
 * - 否则使用注入的 request 函数或回退至同源 fetch。
 */
export function createSettingsHttpClient(options: CreateSettingsHttpClientOptions = {}): SettingsHttpClient {
  let rawRequest: SettingsHttpRequestFn;
  if (typeof options.bridge?.request === "function") {
    const bridgeRequest = options.bridge.request;
    rawRequest = async (path, reqOpts = {}) => {
      const method = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
      const body = method === "GET" ? undefined : (reqOpts.body ?? {});
      try {
        return await bridgeRequest(path, body, undefined, reqOpts.signal, {
          resourcePriority: reqOpts.resourcePriority ?? "foreground",
        });
      } catch (error) {
        if (isAbortError(error) || isSettingsApiError(error)) throw error;
        const fallback = error instanceof Error && error.message === "" ? "" : `请求 ${path} 失败`;
        throw toSettingsApiError(error, fallback);
      }
    };
  } else if (typeof options.request === "function") {
    const customRequest = options.request;
    rawRequest = async (path, reqOpts = {}) => {
      try {
        return await customRequest(path, reqOpts);
      } catch (error) {
        if (isAbortError(error) || isSettingsApiError(error)) throw error;
        const fallback = error instanceof Error && error.message === "" ? "" : `请求 ${path} 失败`;
        throw toSettingsApiError(error, fallback);
      }
    };
  } else {
    rawRequest = createFetchRequester(options.fetchImpl ?? globalThis.fetch);
  }

  return {
    request: rawRequest,
    get: <T = unknown>(path: string, reqOpts: Omit<SettingsHttpRequestOptions, "method" | "body"> = {}) =>
      rawRequest(path, { ...reqOpts, method: "GET" }) as Promise<T>,
    post: <T = unknown>(path: string, body?: unknown, reqOpts: Omit<SettingsHttpRequestOptions, "method" | "body"> = {}) =>
      rawRequest(path, { ...reqOpts, method: "POST", body }) as Promise<T>,
  };
}
