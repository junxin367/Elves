// 远程接口调用：只读/删除保护、设备授权校验、线路选择与读取优先级。

import {
  WORKSPACE_READ_ENDPOINT_BY_PATH,
  activateRemoteChannels,
  measurementsExcludingOrigin,
  raceRemoteRead,
  readJsonOverWsOrFallback,
  requestRemote,
  validateRemoteReceipt,
} from "../../../../assets/harness/channels.js";
import { receiveDiagnosticRequest } from "../../../../assets/harness/diagnostics.js";
import { requireAuthentication } from "./core/actions";

// 延迟加载 assets/harness/pwa.js：保留浏览器侧真实 beginPwaForegroundWork 行为，避免纯 Node 无 document 环境模块导入时崩溃。
let pwaForegroundWorkFn: any = () => () => {};
if (typeof document !== "undefined") {
  void import("../../../../assets/harness/pwa.js")
    .then(mod => {
      if (typeof mod?.beginPwaForegroundWork === "function") pwaForegroundWorkFn = mod.beginPwaForegroundWork;
    })
    .catch(() => {});
}
const beginPwaForegroundWork = (options?: any) => pwaForegroundWorkFn(options);
import {
  bumpReadMutationEpoch,
  classifyApiPriority,
  getReadMutationEpoch,
  promoteScheduledSignal,
  REQUEST_PRIORITY,
  runScheduledRequest,
} from "../../../../assets/harness/core/request-scheduler.js";
import { session } from "./core/state";
import { threadActionReadOnly } from "./session/capabilities";
import { currentChannelMeasurements, markMessageChannelUnavailable } from "./session/connection-state";
import { threadDeleted, threadDeletionLocked } from "./sidebar/deletion-state";

const THREAD_READ_ERROR_PATHS = new Set<any>([
  "/api/read/thread",
  "/api/read/history",
  "/api/read/turnIndex",
  "/api/read/turnsAround",
  "/api/read/hydrateOutput",
]);

export function operationErrorState(error?: any): any {
  // 用户要求明确失败不再出现回执确认。原生明确未知优先，HTTP 状态码不能覆盖已派发的证据。
  const state: any = error?.operationState || error?.approvalState;
  if (error?.outcomeUnknown === true) return state === "pending" ? "pending" : "unknown";
  if (error?.notSubmitted === true || error?.notSent === true || state === "failed") return "failed";
  if (state === "pending" || state === "unknown") return state;
  return Number.isInteger(error?.code) && error.code >= 400 && error.code < 500 && error.code !== 408 ? "failed" : "unknown";
}
export function receiptResultState(receipt?: any): any {
  if (receipt?.result?.outcomeUnknown === true || (receipt?.state === "failed" && receipt.result?.ok === true)) return "unknown";
  return ["pending", "unknown", "failed", "completed"].includes(receipt?.state) ? receipt.state : "unknown";
}

// 与后端 `crates/elves-harness/src/controller_dispatch/command_receipts.rs::command_sync_wait_budget`（8 秒 Fast-Ack）联动：
// 基于 20,000 条手机端上报日志标定（GET /api/session 纯网络 RTT p99=5.39s、尖峰 14.12s；405 次成功 /api/action/* p99=6.80s、最大 13.68s）：
// - 支持异步 `pending` 无感轮询及作废墓碑的输入与队列写动作，在常规纯 JSON 小载荷（<= 64 KiB）下采用 **20 秒**（8s 服务端同步窗口 + 12s 蜂窝弱网双程尾延迟裕量），
//   保证历史正常慢网请求 0 误杀，同时将半开死连接黑洞等待从 91 秒大幅收敛；> 64 KiB 内联附件回退按 16 KiB/s 追加上传预算；
// - 其余同步等待终态的动作（如 `optimizePrompt`、`forkThread`、`deleteThread` 等）保持 90 秒基线不变。
export const FAST_ACK_SMALL_BODY_LIMIT_BYTES = 64 * 1024;
export const FAST_ACK_SMALL_ACTION_TIMEOUT_MS = 20_000;
const FAST_ACK_ACTION_NAMES = new Set<string>([
  "send",
  "create",
  "editMessage",
  "setGoal",
  "steerQueued",
  "removeQueued",
  "pauseQueued",
  "resumeQueued",
  "reorderQueued",
  "beginQueuedEdit",
  "editQueued",
  "cancelQueuedEdit",
  "dismissQueuedEdit",
  "abandonReceipt",
]);

export function resolveActionRequestTimeoutMs(path: string, bodyBytes = 0): number {
  const safeBytes = Number.isFinite(bodyBytes) && bodyBytes > 0 ? bodyBytes : 0;
  const actionName = path.startsWith("/api/action/") ? path.slice("/api/action/".length) : "";
  if (FAST_ACK_ACTION_NAMES.has(actionName)) {
    if (safeBytes <= FAST_ACK_SMALL_BODY_LIMIT_BYTES) {
      return FAST_ACK_SMALL_ACTION_TIMEOUT_MS;
    }
    const extraUploadMs = Math.ceil((safeBytes - FAST_ACK_SMALL_BODY_LIMIT_BYTES) / 16_384) * 1_000;
    return Math.min(20 * 60_000, FAST_ACK_SMALL_ACTION_TIMEOUT_MS + extraUploadMs);
  }
  return Math.min(20 * 60_000, 90_000 + Math.ceil(safeBytes / 16_384) * 1_000);
}
export async function api(
  path?: any,
  body?: any,
  id?: any,
  signal?: any,
  { resourcePriority = "foreground", onChannelLatency = null, recoveryProbe = false, isSidePanel = false }: any = {},
): Promise<any> {
  if (path.startsWith("/api/action/") && body?.threadId && threadActionReadOnly(path.slice("/api/action/".length), body.threadId))
    throw Object.assign(new Error("此会话仅供查看，不能提交操作。"), { code: 403, notSubmitted: true });
  if (
    path.startsWith("/api/action/") &&
    path !== "/api/action/deleteThread" &&
    body?.threadId &&
    (threadDeletionLocked(body.threadId) || threadDeleted(body.threadId))
  )
    throw Object.assign(new Error("此会话正在删除或已删除，请先核对删除结果。"), { code: 409, notSubmitted: true });
  const deviceId: any = session?.device.id,
    deviceCreatedAtMs: any = session?.device.createdAtMs ?? null;
  const encodedBody: any = body === undefined ? undefined : JSON.stringify(body);
  const encodedBodyBytes: any = encodedBody ? new TextEncoder().encode(encodedBody).length : 0;
  // 常规 Fast-Ack 小载荷动作 20s 超时；>64 KiB 或其他动作按 16 KiB/s 包含 base64 上传，12 MiB 图片可等待约 18 分钟。
  const actionTimeout: any = path.startsWith("/api/action/") ? resolveActionRequestTimeoutMs(path, encodedBodyBytes) : 0;
  const workspaceReadEndpoint: any = WORKSPACE_READ_ENDPOINT_BY_PATH.get(path) || null;
  // 手动升级与官方一键安装后端上限 10 分钟，前端超时放宽至 11 分钟，避免长下载被 45 秒设置超时误断。
  const isInstanceInstall: any = path === "/api/settings/instance" && body?.operation === "install";
  const isInstanceUpgrade: any = path === "/api/settings/instance" && body?.operation === "upgrade";
  const timeout: any = workspaceReadEndpoint
    ? workspaceReadEndpoint.timeoutMs
    : isInstanceUpgrade || isInstanceInstall
      ? 11 * 60000
      : path === "/api/diagnostics" || path.startsWith("/api/settings/")
        ? 45000
        : path.startsWith("/api/read/")
          ? 60000
          : path === "/api/session" || path.startsWith("/api/receipts/")
            ? 15000
            : actionTimeout;
  const controller: any = timeout ? new AbortController() : null;
  const abort = () => controller?.abort(signal?.reason);
  let timedOut: any = false;
  if (signal?.aborted) abort();
  else if (controller) signal?.addEventListener("abort", abort, { once: true });
  const timer: any = timeout
    ? setTimeout(() => {
        timedOut = true;
        controller.abort(new DOMException("远程请求超时", "TimeoutError"));
      }, timeout)
    : null;
  let releaseForeground: any = null;
  let isMutatingRequest: any = false;
  try {
    if (!["/api/read/models", "/api/read/skills"].includes(path)) releaseForeground = beginPwaForegroundWork({ priority: resourcePriority });
    const connectionProbe: any = path === "/api/session" && typeof onChannelLatency === "function";
    const request: any = connectionProbe ? raceRemoteRead : requestRemote;
    const measurements: any = currentChannelMeasurements();
    const effectiveSignal: any = controller?.signal || signal;
    const readAction: any = !id && body !== undefined && path.startsWith("/api/read/") ? path.slice("/api/read/".length) : null;
    const isReadOnlySettingsQuery: any =
      [
        "/api/settings/permissions",
        "/api/settings/instructions",
        "/api/settings/claude-recap",
        "/api/settings/instance",
        "/api/settings/instance-api",
      ].includes(path) &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).every(
        (k: any) =>
          k === "instanceId" || k === "section" || k === "backend" || k === "scope" || k === "forceReload" || (k === "operation" && body.operation === "read"),
      );
    const isReadOnlyMcpQuery: any =
      path === "/api/settings/mcp" && body && typeof body === "object" && !Array.isArray(body) && (body.action === "read" || body.action === "preview");
    const isReadOnlySkillsQuery: any =
      path === "/api/settings/skills" && body && typeof body === "object" && !Array.isArray(body) && (body.action === "read" || body.action === "detail");
    isMutatingRequest =
      body !== undefined &&
      !path.startsWith("/api/read/") &&
      !isReadOnlySettingsQuery &&
      !isReadOnlyMcpQuery &&
      !isReadOnlySkillsQuery &&
      !workspaceReadEndpoint &&
      !["/api/diagnostics", "/api/desktop/remote-access/status", "/api/desktop/remote-access/credentials"].includes(path) &&
      !(path === "/api/settings/environments" && body?.force !== true);
    if (isMutatingRequest) bumpReadMutationEpoch();
    const mutationEpoch: any = getReadMutationEpoch();
    const dedupeKey: any =
      readAction && readAction !== "sidePresence" ? JSON.stringify([deviceId || "", deviceCreatedAtMs ?? "", mutationEpoch, path, encodedBody || "{}"]) : null;
    const wsReadAction: any = (() => {
      if (id) return null;
      if (readAction && readAction !== "harnessDiagnostics") return readAction;
      if (body !== undefined && workspaceReadEndpoint) return workspaceReadEndpoint.wsAction;
      if (body === undefined && ["/api/settings/shared", "/api/settings/conversation-naming", "/api/settings/prompt-optimization"].includes(path))
        return path.slice("/api/".length);
      if (body !== undefined && path === "/api/settings/environments") return "settings/environments";
      if (isReadOnlySettingsQuery) return path.slice("/api/".length);
      return null;
    })();
    const wsReadEligible: any = Boolean(wsReadAction);
    const priority: any = classifyApiPriority(path, { resourcePriority });
    const buildRemoteError = (status?: any, p?: any, ct: any = "application/json") =>
      Object.assign(new Error((typeof p?.message === "string" && p.message) || `HTTP ${status}`), {
        code: status,
        ...(THREAD_READ_ERROR_PATHS.has(path) && typeof body?.threadId === "string"
          ? {
              readThreadId: body.threadId,
              readThreadScope: typeof deviceId === "string" ? JSON.stringify([deviceId, deviceCreatedAtMs]) : null,
            }
          : {}),
        remoteApplicationError: p?.ok === false && typeof p.message === "string" && /(?:^|\/|\+)json(?:\s*;|$)/i.test(ct || ""),
        ...(path.startsWith("/api/action/") && p?.notSent === true && p?.outcomeUnknown !== true ? { notSubmitted: true } : {}),
        ...(typeof p?.errorCode === "string" ? { errorCode: p.errorCode } : {}),
        ...(typeof p?.onboardingCommand === "string" ? { onboardingCommand: p.onboardingCommand } : {}),
        ...(typeof p?.instanceLabel === "string" ? { instanceLabel: p.instanceLabel } : {}),
        ...(typeof p?.conflictInstanceId === "string" ? { conflictInstanceId: p.conflictInstanceId } : {}),
        ...(p?.backendAuthRequired === true ? { backendAuthRequired: true } : {}),
        ...(p?.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
      });
    const executeTransport = async (transportSignal?: any, acquireHttpSlot?: any) => {
      let httpMeasurements: any = measurements;
      let wsMarkedUnavailable: any = false;
      const markWsOriginUnavailable = (origin: any) => {
        if (!origin) return;
        wsMarkedUnavailable = true;
        markMessageChannelUnavailable(origin, measurements);
        // 回落 HTTP 必须构造最新且显式标脏故障源的测量快照，避免复用调用前旧快照再次选到刚报错/断流的次通道。
        httpMeasurements = measurementsExcludingOrigin(origin, currentChannelMeasurements());
      };
      // 白名单只读 JSON 查询（/api/read/*、/api/workspace/* 及只读 /api/settings/*）优先走已连通的 /api/events/ws 快车道（不占用 HTTP/1.1 6 连接池）；
      // WS 未就绪、断连、429 并发满、413 超大载荷（改走 gzip HTTP）或第二通道鉴权/网关故障时自动回落 HTTP。
      if (wsReadEligible) {
        const wsResult = await readJsonOverWsOrFallback({
          action: wsReadAction,
          payload: body,
          signal: transportSignal,
          buildError: (status?: any, rpcBody?: any) => buildRemoteError(status, rpcBody, "application/json"),
          onChannelFailure: markWsOriginUnavailable,
        } as any);
        if (wsResult.handled) return wsResult.value;
        // WS 未命中通道故障标脏而回落 HTTP（如断连/半开静默/null/429/413）时，刷新最新通道测量快照，避免沿用调用前旧 RTT 再撞已失效次通道。
        if (!wsMarkedUnavailable) {
          httpMeasurements = currentChannelMeasurements();
        }
      }
      const releaseSlot: any = typeof acquireHttpSlot === "function" ? await acquireHttpSlot() : null;
      try {
        return await request(
          path,
          {
            method: body === undefined ? "GET" : "POST",
            credentials: "same-origin",
            headers: { ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(id ? { "Idempotency-Key": id } : {}) },
            body: encodedBody,
            signal: transportSignal,
          },
          async (response: any) => {
            const parsed = await response.json().catch((error: any) => {
              // 在途去重期间仅检查共享 transportSignal，禁止拿单一调用方的私有 signal/controller 中断其他订阅方。
              if (transportSignal?.aborted) throw error;
              if (response.ok)
                throw Object.assign(new Error(actionTimeout ? "未能读取操作回执，请核对原请求结果，勿重复提交。" : "响应读取失败，请检查网络后重试"), {
                  responseReadFailed: true,
                  ...(actionTimeout ? { outcomeUnknown: true } : {}),
                });
              return { message: `HTTP ${response.status}` };
            });
            if (!response.ok) {
              throw buildRemoteError(response.status, parsed, response.headers.get("Content-Type") || "");
            }
            if (path.startsWith("/api/receipts/")) return validateRemoteReceipt(parsed, path.slice("/api/receipts/".length));
            return parsed;
          },
          connectionProbe ? onChannelLatency : httpMeasurements,
          connectionProbe ? { recoveryProbe } : (origin: any) => markMessageChannelUnavailable(origin, httpMeasurements),
        );
      } finally {
        releaseSlot?.();
      }
    };
    const result = await runScheduledRequest({
      priority,
      dedupeKey,
      signal: effectiveSignal,
      callerSignal: signal,
      isSidePanel,
      run: executeTransport,
    });
    if (isMutatingRequest || (path.startsWith("/api/receipts/") && result?.state && result.state !== "pending")) bumpReadMutationEpoch();
    if (path === "/api/session" && result?.device?.id && !signal?.aborted) {
      activateRemoteChannels(result.device.id);
      // 冷启动会建立新的事件基线，尚未完成的采集请求由原有状态轮询补达。
      if (result.diagnosticsRequest)
        setTimeout(() => {
          if (session?.device.id === result.device.id) receiveDiagnosticRequest(result.diagnosticsRequest);
        }, 0);
    }
    return result;
  } catch (error: any) {
    if (isMutatingRequest && !error?.notSubmitted) {
      bumpReadMutationEpoch();
    }
    // 仅真正的 Elves 设备/本机授权 401 才触发重新登录；下游模型 CLI 未登录（424 / backendAuthRequired）绝不能踢出设备会话。
    // 续签使旧请求失效；同名设备重新创建后，旧 401 也不能再次中断新的授权。
    if (
      error.code === 401 &&
      !signal?.aborted &&
      !error.backendAuthRequired &&
      !error.secondaryChannel &&
      !path.endsWith("/connect") &&
      session &&
      deviceId === session.device.id &&
      deviceCreatedAtMs === (session.device.createdAtMs ?? null)
    )
      requireAuthentication();
    if (error.notSubmitted) throw error;
    if (timedOut && actionTimeout)
      throw Object.assign(new Error("等待上传或回包已超时，正在核对原请求回执；不会自动重发。"), {
        outcomeUnknown: true,
        actionTimedOut: true,
      });
    if (timedOut)
      throw new Error(
        path.startsWith("/api/read/")
          ? "会话数据读取超时，请检查线路状态后重试；若刚重启 Codex，请等待主界面就绪。"
          : isInstanceInstall
            ? "实例安装超时，请稍后重新读取确认安装结果。"
            : isInstanceUpgrade
              ? "实例升级超时，请稍后重新读取确认当前版本。"
              : "读取超时，请检查网络后重试",
      );
    throw error;
  } finally {
    clearTimeout(timer);
    if (controller) signal?.removeEventListener("abort", abort);
    releaseForeground?.();
  }
}
export function promoteReadPriority(request?: any, resourcePriority?: any): any {
  if (resourcePriority === "background" || request.resourcePriority !== "background") return;
  request.resourcePriority = "foreground";
  if (request.apiStarted) request.releasePriority = beginPwaForegroundWork();
  if (request.controller?.signal) {
    promoteScheduledSignal(request.controller.signal, typeof REQUEST_PRIORITY === "object" ? REQUEST_PRIORITY.P2 : 2);
  }
}

export {
  SESSION_STORE_SYNCING_ERROR_CODE,
  SESSION_STORE_SYNCING_DEFAULT_MESSAGE,
  isSessionStoreSyncingError,
  sessionStoreSyncingMessage,
} from "./core/store";

export function readTurnIndex(threadId?: any, opts: any = {}): any {
  const id: any = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) return Promise.reject(Object.assign(new Error("会话 ID 无效"), { code: 400, notSubmitted: true }));
  const { signal = null, ...apiOpts } = opts && typeof opts === "object" ? opts : {};
  return api("/api/read/turnIndex", { threadId: id }, null, signal, apiOpts);
}
export function readTurnsAround(threadId?: any, params: any = {}, opts: any = {}): any {
  const id: any = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) return Promise.reject(Object.assign(new Error("会话 ID 无效"), { code: 400, notSubmitted: true }));
  const p: any = params && typeof params === "object" ? params : {},
    body: any = { threadId: id };
  if (Number.isInteger(p.turnSeq) && p.turnSeq >= 0) body.turnSeq = p.turnSeq;
  if (typeof p.turnId === "string" && p.turnId.trim()) body.turnId = p.turnId.trim();
  if (body.turnSeq === undefined && body.turnId === undefined)
    return Promise.reject(Object.assign(new Error("turnsAround 必须提供 turnSeq 或 turnId"), { code: 400, notSubmitted: true }));
  if (Number.isInteger(p.before) && p.before >= 0) body.before = p.before;
  if (Number.isInteger(p.after) && p.after >= 0) body.after = p.after;
  const { signal = null, ...apiOpts } = opts && typeof opts === "object" ? opts : {};
  return api("/api/read/turnsAround", body, null, signal, apiOpts);
}
export function hydrateToolOutput(threadId?: any, blobId?: any, opts: any = {}): any {
  const id: any = typeof threadId === "string" ? threadId.trim() : "",
    bid: any = typeof blobId === "string" ? blobId.trim() : "";
  if (!id) return Promise.reject(Object.assign(new Error("会话 ID 无效"), { code: 400, notSubmitted: true }));
  if (!bid) return Promise.reject(Object.assign(new Error("blobId 参数无效"), { code: 400, notSubmitted: true }));
  const { signal = null, ...apiOpts } = opts && typeof opts === "object" ? opts : {};
  return api("/api/read/hydrateOutput", { threadId: id, blobId: bid }, null, signal, apiOpts);
}
