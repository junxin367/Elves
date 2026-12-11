// 远程接口调用：只读/删除保护、设备授权校验、线路选择与读取优先级。

import {
  WORKSPACE_READ_ENDPOINT_BY_PATH, activateRemoteChannels, raceRemoteRead, requestReadOverWs, requestRemote,
  validateRemoteReceipt
} from "../channels.js";
import { receiveDiagnosticRequest } from "../diagnostics.js";
import { beginPwaForegroundWork } from "../pwa.js";
import { requireAuthentication } from "../core/actions.js";
import { bumpReadMutationEpoch, classifyApiPriority, getReadMutationEpoch, promoteScheduledSignal, REQUEST_PRIORITY, runScheduledRequest } from "../core/request-scheduler.js";
import { session } from "../core/state.js";
import { threadActionReadOnly } from "./session/capabilities.js";
import { currentChannelMeasurements, markMessageChannelUnavailable } from "./session/connection-state.js";
import { threadDeleted, threadDeletionLocked } from "./sidebar/deletion-state.js";

const THREAD_READ_ERROR_PATHS = new Set([
  "/api/read/thread",
  "/api/read/history",
  "/api/read/turnIndex",
  "/api/read/turnsAround",
  "/api/read/hydrateOutput",
]);

export function operationErrorState(error) {
  // 用户要求明确失败不再出现回执确认。原生明确未知优先，HTTP 状态码不能覆盖已派发的证据。
  const state = error?.operationState || error?.approvalState;
  if (error?.outcomeUnknown === true) return state === "pending" ? "pending" : "unknown";
  if (error?.notSubmitted === true || error?.notSent === true || state === "failed") return "failed";
  if (state === "pending" || state === "unknown") return state;
  return Number.isInteger(error?.code) && error.code >= 400 && error.code < 500 && error.code !== 408 ? "failed" : "unknown";
}
export function receiptResultState(receipt) {
  if (receipt?.result?.outcomeUnknown === true || receipt?.state === "failed" && receipt.result?.ok === true) return "unknown";
  return ["pending", "unknown", "failed", "completed"].includes(receipt?.state) ? receipt.state : "unknown";
}
export async function api(path, body, id, signal, { resourcePriority = "foreground", onChannelLatency = null, recoveryProbe = false, isSidePanel = false } = {}) {
  if (path.startsWith("/api/action/") && body?.threadId
      && threadActionReadOnly(path.slice("/api/action/".length), body.threadId))
    throw Object.assign(new Error("此会话仅供查看，不能提交操作。"), { code: 403, notSubmitted: true });
  if (path.startsWith("/api/action/") && path !== "/api/action/deleteThread" && body?.threadId
      && (threadDeletionLocked(body.threadId) || threadDeleted(body.threadId)))
    throw Object.assign(new Error("此会话正在删除或已删除，请先核对删除结果。"), { code: 409, notSubmitted: true });
  const deviceId = session?.device.id, deviceCreatedAtMs = session?.device.createdAtMs ?? null;
  const encodedBody = body === undefined ? undefined : JSON.stringify(body);
  // 16 KiB/s 包含 base64 上传；12 MiB 图片可等待约 18 分钟，仍有有限上限。
  const actionTimeout = path.startsWith("/api/action/")
    ? Math.min(20 * 60000, 90000 + Math.ceil(new TextEncoder().encode(encodedBody || "").length / 16384) * 1000) : 0;
  const workspaceReadEndpoint = WORKSPACE_READ_ENDPOINT_BY_PATH.get(path) || null;
  // 手动升级与官方一键安装后端上限 10 分钟，前端超时放宽至 11 分钟，避免长下载被 45 秒设置超时误断。
  const isInstanceInstall = path === "/api/settings/instance" && body?.operation === "install";
  const isInstanceUpgrade = path === "/api/settings/instance" && body?.operation === "upgrade";
  const timeout = workspaceReadEndpoint ? workspaceReadEndpoint.timeoutMs
    : (isInstanceUpgrade || isInstanceInstall) ? 11 * 60000
    : path === "/api/diagnostics" || path.startsWith("/api/settings/") ? 45000
    : path.startsWith("/api/read/") ? 60000
    : path === "/api/session" || path.startsWith("/api/receipts/") ? 15000 : actionTimeout;
  const controller = timeout ? new AbortController() : null;
  const abort = () => controller?.abort(signal?.reason);
  let timedOut = false;
  if (signal?.aborted) abort();
  else if (controller) signal?.addEventListener("abort", abort, { once: true });
  const timer = timeout ? setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("远程请求超时", "TimeoutError"));
  }, timeout) : null;
  let releaseForeground = null;
  let isMutatingRequest = false;
  try {
    if (!["/api/read/models", "/api/read/skills"].includes(path))
      releaseForeground = beginPwaForegroundWork({ priority: resourcePriority });
    const connectionProbe = path === "/api/session" && typeof onChannelLatency === "function";
    const request = connectionProbe ? raceRemoteRead : requestRemote;
    const measurements = currentChannelMeasurements();
    const effectiveSignal = controller?.signal || signal;
    const readAction = !id && body !== undefined && path.startsWith("/api/read/") ? path.slice("/api/read/".length) : null;
    const isReadOnlySettingsQuery = [
      "/api/settings/permissions",
      "/api/settings/instructions",
      "/api/settings/claude-recap",
      "/api/settings/instance",
      "/api/settings/instance-api",
    ].includes(path) && body && typeof body === "object" && !Array.isArray(body)
      && Object.keys(body).every(key =>
        key === "instanceId" || key === "section" || key === "backend" || key === "scope"
        || key === "forceReload" || (key === "operation" && body.operation === "read")
      );
    const isReadOnlyMcpQuery = path === "/api/settings/mcp"
      && body && typeof body === "object" && !Array.isArray(body)
      && (body.action === "read" || body.action === "preview");
    const isReadOnlySkillsQuery = path === "/api/settings/skills"
      && body && typeof body === "object" && !Array.isArray(body)
      && (body.action === "read" || body.action === "detail");
    isMutatingRequest = body !== undefined
      && !path.startsWith("/api/read/")
      && !isReadOnlySettingsQuery
      && !isReadOnlyMcpQuery
      && !isReadOnlySkillsQuery
      && !workspaceReadEndpoint
      && !["/api/diagnostics", "/api/desktop/remote-access/status", "/api/desktop/remote-access/credentials"].includes(path)
      && !(path === "/api/settings/environments" && body?.force !== true);
    if (isMutatingRequest && typeof bumpReadMutationEpoch === "function") bumpReadMutationEpoch();
    const mutationEpoch = typeof getReadMutationEpoch === "function" ? getReadMutationEpoch() : 0;
    const dedupeKey = readAction && readAction !== "sidePresence"
      ? JSON.stringify([deviceId || "", deviceCreatedAtMs ?? "", mutationEpoch, path, encodedBody || "{}"]) : null;
    const wsReadAction = (() => {
      if (id) return null;
      if (readAction && readAction !== "harnessDiagnostics") return readAction;
      if (body !== undefined && workspaceReadEndpoint) {
        return workspaceReadEndpoint.wsAction;
      }
      if (body === undefined && ["/api/settings/shared", "/api/settings/conversation-naming", "/api/settings/prompt-optimization"].includes(path)) {
        return path.slice("/api/".length);
      }
      if (body !== undefined && path === "/api/settings/environments") {
        return "settings/environments";
      }
      if (isReadOnlySettingsQuery) {
        return path.slice("/api/".length);
      }
      return null;
    })();
    const wsReadEligible = Boolean(wsReadAction);
    const priority = typeof classifyApiPriority === "function"
      ? classifyApiPriority(path, { resourcePriority }) : 0;
    const buildRemoteError = (status, payloadResult, contentType = "application/json") => Object.assign(
      new Error(typeof payloadResult?.message === "string" && payloadResult.message || `HTTP ${status}`), {
        code: status,
        ...(THREAD_READ_ERROR_PATHS.has(path) && typeof body?.threadId === "string"
          ? { readThreadId: body.threadId,
            readThreadScope: typeof deviceId === "string" ? JSON.stringify([deviceId, deviceCreatedAtMs]) : null } : {}),
        remoteApplicationError: payloadResult?.ok === false && typeof payloadResult.message === "string"
          && /(?:^|\/|\+)json(?:\s*;|$)/i.test(contentType || ""),
        ...(path.startsWith("/api/action/") && payloadResult?.notSent === true && payloadResult?.outcomeUnknown !== true
          ? { notSubmitted: true } : {}),
        ...(typeof payloadResult?.errorCode === "string" ? { errorCode: payloadResult.errorCode } : {}),
        ...(typeof payloadResult?.onboardingCommand === "string" ? { onboardingCommand: payloadResult.onboardingCommand } : {}),
        ...(typeof payloadResult?.instanceLabel === "string" ? { instanceLabel: payloadResult.instanceLabel } : {}),
        ...(typeof payloadResult?.conflictInstanceId === "string" ? { conflictInstanceId: payloadResult.conflictInstanceId } : {}),
        ...(payloadResult?.backendAuthRequired === true ? { backendAuthRequired: true } : {}),
        ...(payloadResult?.outcomeUnknown === true ? { outcomeUnknown: true } : {})
      }
    );
    const executeTransport = async (transportSignal, acquireHttpSlot) => {
      let httpMeasurements = measurements;
      let wsMarkedUnavailable = false;
      const markWsOriginUnavailable = origin => {
        if (!origin) return;
        wsMarkedUnavailable = true;
        if (typeof markMessageChannelUnavailable === "function") {
          markMessageChannelUnavailable(origin, measurements);
        }
        // 回落 HTTP 必须构造最新且显式标脏故障源的测量快照，避免复用调用前旧快照再次选到刚报错/断流的次通道。
        const latest = typeof currentChannelMeasurements === "function" ? currentChannelMeasurements() : measurements;
        const list = Array.isArray(latest) ? latest : [];
        let found = false;
        httpMeasurements = list.map(item => {
          if (item?.origin !== origin) return item;
          found = true;
          return { ...item, status: "unavailable" };
        });
        if (!found) httpMeasurements = [...httpMeasurements, { origin, status: "unavailable" }];
      };
      // 白名单只读 JSON 查询（/api/read/*、/api/workspace/* 及只读 /api/settings/*）优先走已连通的 /api/events/ws 快车道（不占用 HTTP/1.1 6 连接池）；
      // WS 未就绪、断连、429 并发满、413 超大载荷（改走 gzip HTTP）或第二通道鉴权/网关故障时自动回落 HTTP。
      if (wsReadEligible && typeof requestReadOverWs === "function") {
        try {
          const rpc = await requestReadOverWs(wsReadAction, body, transportSignal);
          if (rpc) {
            if (rpc.status >= 200 && rpc.status < 300) return rpc.body;
            const wsLargePayload = rpc.status === 413 && rpc.body?.wsPayloadTooLarge === true;
            // 仅第二通道鉴权失效或非结构化网关 502/503/504 才判定通道故障；
            // 后端经已连通 WS 返回的应用层结构化 502/503/504（body.ok === false）或单主通道错误必须原样抛出，避免误标脏唯一主通道锁死全站 HTTP。
            const wsChannelFailure = (rpc.status === 401 && rpc.secondaryChannel && rpc.body?.backendAuthRequired !== true)
              || ([502, 503, 504].includes(rpc.status) && rpc.secondaryChannel && rpc.body?.ok !== false);
            if (wsChannelFailure && rpc.origin) {
              markWsOriginUnavailable(rpc.origin);
            }
            if (rpc.status !== 429 && !wsLargePayload && !wsChannelFailure) {
              const rpcError = buildRemoteError(rpc.status, rpc.body, "application/json");
              if (rpc.secondaryChannel) rpcError.secondaryChannel = true;
              throw rpcError;
            }
          }
        } catch (wsError) {
          if (!wsError?.wsTransportUnavailable || transportSignal?.aborted) throw wsError;
          if (wsError.secondaryChannel && wsError.origin) {
            markWsOriginUnavailable(wsError.origin);
          }
        }
        // WS 未命中通道故障标脏而回落 HTTP（如断连/半开静默/null/429/413）时，刷新最新通道测量快照，避免沿用调用前旧 RTT 再撞已失效次通道。
        if (!wsMarkedUnavailable && typeof currentChannelMeasurements === "function") {
          httpMeasurements = currentChannelMeasurements();
        }
      }
      const releaseSlot = typeof acquireHttpSlot === "function" ? await acquireHttpSlot() : null;
      try {
        return await request(path, {
          method: body === undefined ? "GET" : "POST", credentials: "same-origin",
          headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(id ? { "Idempotency-Key": id } : {}) },
          body: encodedBody, signal: transportSignal
        }, async response => {
          const parsed = await response.json().catch(error => {
            // 在途去重期间仅检查共享 transportSignal，禁止拿单一调用方的私有 signal/controller 中断其他订阅方。
            if (transportSignal?.aborted) throw error;
            if (response.ok) throw Object.assign(new Error(actionTimeout
              ? "未能读取操作回执，请核对原请求结果，勿重复提交。"
              : "响应读取失败，请检查网络后重试"), {
              responseReadFailed: true, ...(actionTimeout ? { outcomeUnknown: true } : {})
            });
            return { message: `HTTP ${response.status}` };
          });
          if (!response.ok) {
            throw buildRemoteError(response.status, parsed, response.headers.get("Content-Type") || "");
          }
          if (path.startsWith("/api/receipts/"))
            return validateRemoteReceipt(parsed, path.slice("/api/receipts/".length));
          return parsed;
        }, connectionProbe ? onChannelLatency : httpMeasurements,
        connectionProbe ? { recoveryProbe } : origin => markMessageChannelUnavailable(origin, httpMeasurements));
      } finally {
        releaseSlot?.();
      }
    };
    const result = typeof runScheduledRequest === "function"
      ? await runScheduledRequest({
        priority,
        dedupeKey,
        signal: effectiveSignal,
        callerSignal: signal,
        isSidePanel,
        run: executeTransport,
      })
      : await executeTransport(effectiveSignal, null);
    if ((isMutatingRequest || (path.startsWith("/api/receipts/") && result?.state && result.state !== "pending"))
        && typeof bumpReadMutationEpoch === "function") {
      bumpReadMutationEpoch();
    }
    if (path === "/api/session" && result?.device?.id) {
      activateRemoteChannels(result.device.id);
      // 冷启动会建立新的事件基线，尚未完成的采集请求由原有状态轮询补达。
      if (result.diagnosticsRequest) setTimeout(() => {
        if (session?.device.id === result.device.id) receiveDiagnosticRequest(result.diagnosticsRequest);
      }, 0);
    }
    return result;
  } catch (error) {
    if (isMutatingRequest && !error?.notSubmitted && typeof bumpReadMutationEpoch === "function") {
      bumpReadMutationEpoch();
    }
    // 仅真正的 Elves 设备/本机授权 401 才触发重新登录；下游模型 CLI 未登录（424 / backendAuthRequired）绝不能踢出设备会话。
    if (error.code === 401 && !error.backendAuthRequired && !error.secondaryChannel && !path.endsWith("/connect") && session && deviceId === session.device.id)
      requireAuthentication();
    if (error.notSubmitted) throw error;
    if (timedOut && actionTimeout) throw Object.assign(
      new Error("等待上传或回包已超时，正在核对原请求回执；不会自动重发。"), { outcomeUnknown: true, actionTimedOut: true });
    if (timedOut) throw new Error(path.startsWith("/api/read/")
      ? "会话数据读取超时，请检查线路状态后重试；若刚重启 Codex，请等待主界面就绪。"
      : isInstanceInstall
        ? "实例安装超时，请稍后重新读取确认安装结果。"
      : isInstanceUpgrade
        ? "实例升级超时，请稍后重新读取确认当前版本。"
        : "读取超时，请检查网络后重试");
    throw error;
  } finally {
    clearTimeout(timer);
    if (controller) signal?.removeEventListener("abort", abort);
    releaseForeground?.();
  }
}
export function promoteReadPriority(request, resourcePriority) {
  if (resourcePriority === "background" || request.resourcePriority !== "background") return;
  request.resourcePriority = "foreground";
  if (request.apiStarted) request.releasePriority = beginPwaForegroundWork();
  if (typeof promoteScheduledSignal === "function" && request.controller?.signal) {
    promoteScheduledSignal(
      request.controller.signal,
      typeof REQUEST_PRIORITY === "object" ? REQUEST_PRIORITY.P2 : 2
    );
  }
}

/**
 * 读取指定会话的轻量化轮次目录索引（走统一 Read-Over-WS + HTTP 回退与 P0 交互读优先级）。
 *
 * @param {string} threadId
 * @param {{ signal?: AbortSignal | null, resourcePriority?: string, isSidePanel?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, threadId: string, entries: unknown[] }>}
 */
export function readTurnIndex(threadId, opts = {}) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId) {
    return Promise.reject(Object.assign(new Error("会话 ID 无效"), { code: 400, notSubmitted: true }));
  }
  const { signal = null, ...apiOpts } = opts && typeof opts === "object" ? opts : {};
  return api("/api/read/turnIndex", { threadId: normalizedThreadId }, null, signal, apiOpts);
}

/**
 * 按 `turnSeq` 或 `turnId` 双向窗口定位轻量轮次（供虚拟列表锚点跳定位与分离窗口翻页）。
 *
 * @param {string} threadId
 * @param {{ turnSeq?: number, turnId?: string, before?: number, after?: number }} [params]
 * @param {{ signal?: AbortSignal | null, resourcePriority?: string, isSidePanel?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, threadId: string, anchorTurnSeq: number | null, turns: unknown[], hasOlder: boolean, hasNewer: boolean, totalTurns: number }>}
 */
export function readTurnsAround(threadId, params = {}, opts = {}) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!normalizedThreadId) {
    return Promise.reject(Object.assign(new Error("会话 ID 无效"), { code: 400, notSubmitted: true }));
  }
  const input = params && typeof params === "object" ? params : {};
  const body = { threadId: normalizedThreadId };
  if (Number.isInteger(input.turnSeq) && input.turnSeq >= 0) body.turnSeq = input.turnSeq;
  if (typeof input.turnId === "string" && input.turnId.trim()) body.turnId = input.turnId.trim();
  if (body.turnSeq === undefined && body.turnId === undefined) {
    return Promise.reject(Object.assign(new Error("turnsAround 必须提供 turnSeq 或 turnId"), { code: 400, notSubmitted: true }));
  }
  if (Number.isInteger(input.before) && input.before >= 0) body.before = input.before;
  if (Number.isInteger(input.after) && input.after >= 0) body.after = input.after;
  const { signal = null, ...apiOpts } = opts && typeof opts === "object" ? opts : {};
  return api("/api/read/turnsAround", body, null, signal, apiOpts);
}

/**
 * 按 `(threadId, blobId)` 按需解压拉取被 `deferOutput` 拆离的完整工具输出正文。
 *
 * @param {string} threadId
 * @param {string} blobId
 * @param {{ signal?: AbortSignal | null, resourcePriority?: string, isSidePanel?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, threadId: string, blobId: string, content: string }>}
 */
export function hydrateToolOutput(threadId, blobId, opts = {}) {
  const normalizedThreadId = typeof threadId === "string" ? threadId.trim() : "";
  const normalizedBlobId = typeof blobId === "string" ? blobId.trim() : "";
  if (!normalizedThreadId) {
    return Promise.reject(Object.assign(new Error("会话 ID 无效"), { code: 400, notSubmitted: true }));
  }
  if (!normalizedBlobId) {
    return Promise.reject(Object.assign(new Error("blobId 参数无效"), { code: 400, notSubmitted: true }));
  }
  const { signal = null, ...apiOpts } = opts && typeof opts === "object" ? opts : {};
  return api("/api/read/hydrateOutput", { threadId: normalizedThreadId, blobId: normalizedBlobId }, null, signal, apiOpts);
}
