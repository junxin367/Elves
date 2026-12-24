// 发送动作在途旁路回执快探（半开死连接自适应快切）与服务端未达回执作废墓碑（Receipt Tombstone）辅助模块：
// - 独立抽离以保持 composerController.ts 函数精简，严格遵守「结果未知绝不自动重发」契约；
// - 仅在服务端显式声明 `capabilities.receiptAbandonment === true` 时启用，连接旧版后台自动回退原 5 秒只读轮询。

import { FAST_ACK_SMALL_BODY_LIMIT_BYTES } from "../../protocol/api";
import type { ReceiptEnvelope, ResolvedRuntimeDeps } from "./authController";
import { normalizeReceiptEnvelopeState } from "./authController";

/** 与后端 `crates/elves-harness/src/receipts.rs::FULL_RESULT_RETENTION_MS` 对齐：仅对 7 天保留期内的回执执行 404 作废封口。 */
export const RECEIPT_TOMBSTONE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
/** 在途写请求满 5 秒未收到 HTTP 响应时启动旁路回执快探（对齐 send-timing.ts 5 秒慢请求阈值）。 */
export const IN_FLIGHT_RECEIPT_PROBE_DELAY_MS = 5_000;
/** 旁路 `GET /api/receipts/:id` 往返耗时 <= 1.5 秒仍返回 404 时，证明当前链路畅通低延迟但原连接未送达服务端。 */
export const BLACKHOLE_FAST_404_RTT_LIMIT_MS = 1_500;

export type TombstoneCallJsonFn = ResolvedRuntimeDeps["callJson"];

export function isReceiptAbandonmentCapabilityEnabled(capabilities: unknown): boolean {
  if (!capabilities || typeof capabilities !== "object") return false;
  return (capabilities as Record<string, unknown>).receiptAbandonment === true;
}

function estimatePayloadBytes(payload: unknown): number {
  try {
    const encoded = JSON.stringify(payload ?? {});
    return typeof TextEncoder === "function" ? new TextEncoder().encode(encoded).length : encoded.length * 2;
  } catch {
    return 0;
  }
}

function isFast404Error(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { readonly code?: unknown; readonly status?: unknown };
  return rec.code === 404 || rec.status === 404;
}

/**
 * 执行写动作请求并在支持 `receiptAbandonment` 的小载荷发送上挂载 5 秒旁路回执快探：
 * 1. 若服务端早已完成但原 POST 回包丢入黑洞（旁路查到 `completed` / `failed`），立即采用权威回执结案并中止旧挂起连接；
 * 2. 若旁路查到 `pending`，证实服务端已受理慢任务，停止黑洞快切继续正常等待；
 * 3. 若连续两次旁路查询均在 `<= 1.5s` 低延迟下返回 `404`（间隔 `max(1.5s, 2*RTT)`），判定原 POST 落入半开死连接黑洞并主动超时中止，
 *    交由后续 `abandonReceipt` 原子封口解锁；高延迟弱网（`probeRtt > 1.5s`）自动退回 20 秒完整传输超时，零误杀。
 */
export async function runSubmitActionWithReceiptProbe<
  TPayload extends { readonly ok?: boolean; readonly outcomeUnknown?: boolean; readonly message?: string },
>(params: {
  readonly action: string;
  readonly payload: Record<string, unknown>;
  readonly receiptId: string;
  readonly isSidePanel?: boolean;
  readonly abandonmentEnabled: boolean;
  readonly inFlightReceiptIds: Set<string>;
  readonly callJson: TombstoneCallJsonFn;
  readonly timingNow: () => number;
  readonly setTimer: (cb: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
}): Promise<ReceiptEnvelope<TPayload>> {
  const { action, payload, receiptId, isSidePanel, abandonmentEnabled, inFlightReceiptIds, callJson, timingNow, setTimer, clearTimer } = params;
  type TEnv = ReceiptEnvelope<TPayload>;

  const eligibleForProbe =
    abandonmentEnabled &&
    (action === "send" || action === "create" || action === "editMessage") &&
    estimatePayloadBytes(payload) <= FAST_ACK_SMALL_BODY_LIMIT_BYTES &&
    typeof AbortController === "function";

  const probeAbort = eligibleForProbe ? new AbortController() : null;
  let probeTimer: unknown = null;
  let settled = false;
  let resolvedFromProbe: TEnv | null = null;
  let blackholeAborted = false;

  const clearProbeTimer = () => {
    if (probeTimer !== null) {
      clearTimer(probeTimer);
      probeTimer = null;
    }
  };

  const probeOnce = async (isSecondConfirm: boolean): Promise<void> => {
    if (settled || !probeAbort || probeAbort.signal.aborted) return;
    const probeStartedAt = timingNow();
    try {
      const env = await callJson<TEnv>(`/api/receipts/${encodeURIComponent(receiptId)}`, undefined, {
        resourcePriority: "foreground",
      });
      if (settled || probeAbort.signal.aborted) return;
      const st = normalizeReceiptEnvelopeState(env);
      if (st === "completed" || st === "failed") {
        resolvedFromProbe = env;
        probeAbort.abort(new DOMException("已由旁路权威回执提前结案", "AbortError"));
      }
      // st === "pending" 或 "unknown" 说明服务端已受理，不再安排黑洞快切。
    } catch (probeErr) {
      if (settled || probeAbort.signal.aborted || !isFast404Error(probeErr)) return;
      const probeRttMs = Math.max(0, timingNow() - probeStartedAt);
      if (probeRttMs > BLACKHOLE_FAST_404_RTT_LIMIT_MS) return;
      if (!isSecondConfirm) {
        const recheckDelay = Math.max(1_500, Math.min(3_000, Math.round(probeRttMs * 2)));
        probeTimer = setTimer(() => {
          probeTimer = null;
          void probeOnce(true);
        }, recheckDelay);
        return;
      }
      blackholeAborted = true;
      probeAbort.abort(new DOMException("发送连接无响应，正在核对原请求回执", "TimeoutError"));
    }
  };

  if (eligibleForProbe) {
    probeTimer = setTimer(() => {
      probeTimer = null;
      void probeOnce(false);
    }, IN_FLIGHT_RECEIPT_PROBE_DELAY_MS);
  }

  inFlightReceiptIds.add(receiptId);
  try {
    return await callJson<TEnv>(`/api/action/${action}`, payload, {
      idempotencyKey: receiptId,
      isSidePanel,
      ...(probeAbort ? { signal: probeAbort.signal } : {}),
    });
  } catch (err) {
    if (resolvedFromProbe) return resolvedFromProbe;
    if (blackholeAborted) {
      throw Object.assign(new Error("等待上传或回包已超时，正在核对原请求回执；不会自动重发。"), {
        outcomeUnknown: true,
        operationState: "unknown",
        actionTimedOut: true,
        cause: err,
      });
    }
    throw err;
  } finally {
    settled = true;
    clearProbeTimer();
    inFlightReceiptIds.delete(receiptId);
  }
}

export type AbandonUnadmittedReceiptOutcome<TResult extends { readonly ok?: boolean; readonly outcomeUnknown?: boolean; readonly message?: string }> =
  | { readonly kind: "abandoned"; readonly message: string; readonly resultPayload?: TResult }
  | { readonly kind: "admitted"; readonly targetReceipt: ReceiptEnvelope<TResult> }
  | { readonly kind: "unavailable" };

/**
 * 本地写请求已结束在途传输且查回执 404（及原生/队列无已送达证据）后，请求服务端原子写入未受理作废墓碑：
 * - 服务端确认未受理并落盘墓碑（`abandoned: true`）→ 返回 `kind: "abandoned"` 供前端安全解锁并保留草稿；
 * - 竞态下服务端实际已受理（`abandoned: false`）→ 返回 `kind: "admitted"` 携带真实回执无缝结案；
 * - 旧服务端、超 7 天保留期或网络不通 → 返回 `kind: "unavailable"` 保持原只读轮询兜底。
 */
export async function requestAbandonUnadmittedReceipt<
  TResult extends { readonly ok?: boolean; readonly outcomeUnknown?: boolean; readonly message?: string },
>(params: {
  readonly receiptId: string;
  readonly action: string;
  readonly createdAtMs?: number | null;
  readonly nowMs: number;
  readonly abandonmentEnabled: boolean;
  readonly inFlightReceiptIds: ReadonlySet<string>;
  readonly nextIdempotencyKey: () => string;
  readonly callJson: TombstoneCallJsonFn;
  readonly defaultNotDeliveredMessage: string;
}): Promise<AbandonUnadmittedReceiptOutcome<TResult>> {
  const { receiptId, action, createdAtMs, nowMs, abandonmentEnabled, inFlightReceiptIds, nextIdempotencyKey, callJson, defaultNotDeliveredMessage } = params;

  if (!abandonmentEnabled || !receiptId || inFlightReceiptIds.has(receiptId)) {
    return { kind: "unavailable" };
  }
  if (action !== "send" && action !== "create" && action !== "editMessage") {
    return { kind: "unavailable" };
  }
  if (typeof createdAtMs === "number" && Number.isFinite(createdAtMs) && createdAtMs > 0 && nowMs - createdAtMs >= RECEIPT_TOMBSTONE_MAX_AGE_MS) {
    return { kind: "unavailable" };
  }

  try {
    const env = await callJson<
      ReceiptEnvelope<{
        readonly ok?: boolean;
        readonly abandoned?: boolean;
        readonly targetReceipt?: ReceiptEnvelope<TResult>;
      }>
    >("/api/action/abandonReceipt", { targetRequestId: receiptId }, { idempotencyKey: nextIdempotencyKey(), resourcePriority: "foreground" });
    if (normalizeReceiptEnvelopeState(env) !== "completed" || env.result?.ok !== true) {
      return { kind: "unavailable" };
    }
    const target = env.result.targetReceipt;
    if (!target || typeof target !== "object" || target.requestId !== receiptId) {
      return { kind: "unavailable" };
    }
    if (env.result.abandoned === true) {
      const msg = typeof target.result?.message === "string" && target.result.message.trim() ? target.result.message : defaultNotDeliveredMessage;
      return { kind: "abandoned", message: msg, resultPayload: target.result };
    }
    return { kind: "admitted", targetReceipt: target };
  } catch {
    return { kind: "unavailable" };
  }
}
