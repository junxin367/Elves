// 前端会话发送分阶段耗时统计：记录点击发送、前置校验、本地回执写入、HTTP 往返与回执后正文同步耗时，
// 通过轻量后台请求上报到电脑端诊断日志（elves.log），与后端同一 requestId 关联，不记录任何正文或敏感信息。

import { requestRemote } from "../../../../../assets/harness/channels.js";
import { isAndroidContainer } from "../../../../../assets/harness/platform.js";
import { nowMs } from "../../../../../packages/elves-ui/src/lib/motion";
import { currentChannelMeasurements } from "../session/connection-state";

const roundMs = (value: any) => (Number.isFinite(value) && value >= 0 ? Math.min(86400000, Math.round(value)) : 0);
const activeTimings = new Map<any, any>();
const trackedActions = new Set<any>(["send", "create", "setGoal", "steerQueued"]);
const identities = (item: any) =>
  [item?.id, item?.clientId, item?.clientUserMessageId, item?.serverClientUserMessageId, item?.submissionOptions?.clientUserMessageId].filter(Boolean);

export function detectClientSurface(): any {
  if (typeof globalThis.__ELVES_CLIENT__?.open === "function") return "desktop";
  if (isAndroidContainer()) return "android";
  return "web";
}

export function beginSendTiming({
  action = "send",
  backend = "codex",
  instanceId = "",
  threadId = "",
  isCurrent = () => true,
  viewRoot = null,
}: any = {}): any {
  const startedAt: any = nowMs();
  const state: any = {
    startedAt,
    requestId: "",
    action,
    backend,
    instanceId,
    threadId,
    turnId: "",
    messageId: "",
    clientUserMessageId: "",
    model: "",
    reasoningEffort: "",
    permissionMode: "",
    promptChars: 0,
    imageCount: 0,
    fileCount: 0,
    outcome: "",
    errorCode: null,
    totalToAcceptedMs: null,
    totalToVisibleMs: null,
    totalToRenderedMs: null,
    totalToQueueRemovedMs: null,
    visualTarget: "",
    stages: {},
    reported: false,
  };
  let expiryTimer: any = null,
    slowTimer: any = null,
    framePending: any = null,
    finished: any = false;
  const current = () => {
    try {
      return isCurrent();
    } catch {
      return false;
    }
  };
  const cleanup = () => {
    finished = true;
    framePending = null;
    clearTimeout(expiryTimer);
    clearTimeout(slowTimer);
    if (activeTimings.get(state.requestId) === timer) activeTimings.delete(state.requestId);
  };
  const publish = (phase: any) => {
    if (state.requestId && trackedActions.has(state.action) && ["codex", "claude", "antigravity"].includes(state.backend) && current())
      reportSendTiming({ ...timer.snapshot(), reportPhase: phase });
  };
  const complete = () => {
    if (state.reported && state.totalToVisibleMs != null && (state.action !== "steerQueued" || state.totalToQueueRemovedMs != null)) {
      publish("rendered");
      cleanup();
    }
  };
  const timer: any = {
    setContext(patch: any = {}): any {
      if (finished) return;
      const prevRequestId = state.requestId;
      for (const key of [
        "requestId",
        "action",
        "backend",
        "instanceId",
        "threadId",
        "turnId",
        "messageId",
        "clientUserMessageId",
        "model",
        "reasoningEffort",
        "permissionMode",
        "outcome",
      ]) {
        if (typeof patch[key] === "string" && patch[key]) state[key] = patch[key];
      }
      for (const key of ["promptChars", "imageCount", "fileCount", "errorCode"]) {
        if (Number.isSafeInteger(patch[key]) && patch[key] >= 0) state[key] = patch[key];
      }
      if (prevRequestId && prevRequestId !== state.requestId && activeTimings.get(prevRequestId) === timer) {
        activeTimings.delete(prevRequestId);
        if (state.requestId && trackedActions.has(state.action)) activeTimings.set(state.requestId, timer);
      }
      if (state.requestId && trackedActions.has(state.action) && !expiryTimer) {
        // 用户要求慢发送、慢引导也有现场日志；最多保留 128 条、10 分钟，只保存消息身份与计时。
        if (activeTimings.size >= 128) activeTimings.values().next().value?.expire();
        activeTimings.set(state.requestId, timer);
        expiryTimer = setTimeout(() => timer.expire(), 600000);
        expiryTimer?.unref?.();
        // 用户要求日志只做观察：5 秒仍无回执才补一次慢请求记录，不给每次正常发送增加 started。
        slowTimer = setTimeout(() => {
          if (!finished && !state.reported && state.totalToAcceptedMs == null) publish("started");
        }, 5000);
        slowTimer?.unref?.();
      }
    },
    cancel(): any {
      cleanup();
    },
    markStage(name?: any, durationMs?: any): any {
      if (!name || !Number.isFinite(durationMs) || durationMs < 0) return;
      state.stages[name] = (state.stages[name] || 0) + roundMs(durationMs);
    },
    markAccepted(): any {
      if (state.totalToAcceptedMs == null) state.totalToAcceptedMs = roundMs(nowMs() - startedAt);
      clearTimeout(slowTimer);
    },
    snapshot(): any {
      return {
        requestId: state.requestId,
        action: state.action,
        backend: state.backend,
        ...(state.instanceId ? { instanceId: state.instanceId } : {}),
        ...(state.threadId ? { threadId: state.threadId } : {}),
        ...(state.turnId ? { turnId: state.turnId } : {}),
        ...(state.messageId ? { messageId: state.messageId } : {}),
        ...(state.clientUserMessageId ? { clientUserMessageId: state.clientUserMessageId } : {}),
        ...(state.model ? { model: state.model } : {}),
        ...(state.reasoningEffort ? { reasoningEffort: state.reasoningEffort } : {}),
        ...(state.permissionMode ? { permissionMode: state.permissionMode } : {}),
        outcome: state.outcome || "unknown",
        clientSurface: detectClientSurface(),
        promptChars: state.promptChars,
        imageCount: state.imageCount,
        fileCount: state.fileCount,
        ...(Number.isSafeInteger(state.errorCode) ? { errorCode: state.errorCode } : {}),
        ...(state.totalToAcceptedMs != null ? { totalToAcceptedMs: state.totalToAcceptedMs } : {}),
        ...(state.totalToVisibleMs != null ? { totalToVisibleMs: state.totalToVisibleMs } : {}),
        ...(state.totalToRenderedMs != null ? { totalToRenderedMs: state.totalToRenderedMs } : {}),
        ...(state.totalToQueueRemovedMs != null ? { totalToQueueRemovedMs: state.totalToQueueRemovedMs } : {}),
        ...(state.visualTarget ? { visualTarget: state.visualTarget } : {}),
        elapsedMs: roundMs(nowMs() - startedAt),
        stages: { ...state.stages },
      };
    },
    flush(): any {
      if (finished || state.reported) return;
      state.reported = true;
      clearTimeout(slowTimer);
      // 回执时渲染若已齐备，合为一条；否则最多再记一次最终渲染或 10 分钟过期快照。
      publish("receipt");
      if (["failed", "aborted"].includes(state.outcome) || !current()) cleanup();
      else if (state.totalToVisibleMs != null && (state.action !== "steerQueued" || state.totalToQueueRemovedMs != null)) cleanup();
    },
    expire(): any {
      if (!finished) {
        publish("expired");
        cleanup();
      }
    },
    matches(threadId?: any, item?: any, turnId: any = ""): any {
      if (!current()) {
        cleanup();
        return false;
      }
      if (state.threadId && state.threadId !== threadId) return false;
      const ids: any = identities(item);
      return (
        [state.clientUserMessageId, state.messageId].some((id: any) => id && ids.includes(id)) ||
        (state.action !== "steerQueued" && state.turnId && state.turnId === turnId)
      );
    },
    observeQueue(threadId?: any, root?: any, messageNodes?: any, durationMs?: any): any {
      if (!current()) {
        cleanup();
        return;
      }
      if (viewRoot && !viewRoot.contains(root)) return;
      if (!state.threadId || state.threadId !== threadId) return;
      const messageIds: any = messageNodes.map((node: any) => node.dataset.messageId);
      if (state.action === "steerQueued" && state.messageId && !messageIds.includes(state.messageId) && state.totalToQueueRemovedMs == null) {
        state.totalToQueueRemovedMs = roundMs(nowMs() - startedAt);
        timer.markStage("queueRenderMs", durationMs);
        complete();
      } else if (state.action !== "steerQueued") {
        // 普通排队发送也要记录队列实际显示；Codex 主/侧队列使用服务端 ID，不能只按客户端消息 ID 匹配。
        const node: any = messageNodes.find((node: any) => [state.messageId, state.clientUserMessageId].some((id: any) => id && node.dataset.messageId === id));
        // 绘制观察必须绑定本条行节点；自动派发移除它后，仍可见的兄弟队列不能替它确认显示。
        if (node) timer.observeRendered(threadId, root, node, durationMs, "queue");
      }
    },
    observeRendered(threadId?: any, root?: any, node?: any, durationMs?: any, target: any = "message"): any {
      if (!current() || !root?.isConnected || !node?.isConnected || !root.contains(node)) return;
      // 同一会话可同时打开多个面板；只统计发起操作的面板，不能借兄弟面板更早的绘制代替。
      if (viewRoot && !viewRoot.contains(root)) return;
      state.threadId ||= threadId;
      if (state.totalToRenderedMs == null) {
        state.totalToRenderedMs = roundMs(nowMs() - startedAt);
        state.visualTarget = target;
        timer.markStage("renderMs", durationMs);
      }
      if (
        state.totalToVisibleMs != null ||
        (framePending?.node === node && framePending?.root === root) ||
        typeof requestAnimationFrame !== "function" ||
        globalThis.document?.visibilityState !== "visible" ||
        !root.getClientRects?.().length
      )
        return;
      // 队列转正文或 DOM 被替换时，新的节点重新观察两帧，旧回调不能结束或阻止新节点计时。
      const frame: any = { root, node };
      framePending = frame;
      // 用户要求记录真实渲染阶段：仅在对应 DOM 已挂载且前台面板仍可见时记录下一绘制机会；
      // 两次 RAF 不等同于屏幕像素验收，隐藏面板、切页、失败和未知结果均不补造可见耗时。
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (framePending !== frame) return;
          framePending = null;
          if (
            activeTimings.get(state.requestId) !== timer ||
            !current() ||
            !node.isConnected ||
            !root.contains(node) ||
            globalThis.document?.visibilityState !== "visible" ||
            !root.getClientRects?.().length
          )
            return;
          state.totalToVisibleMs = roundMs(nowMs() - startedAt);
          state.visualTarget = target;
          complete();
        }),
      );
    },
    now: nowMs,
  };
  return timer;
}

export function observeSendTimingMessages(threadId?: any, root?: any, renderedItems?: any, durationMs?: any): any {
  if (!activeTimings.size) return;
  try {
    for (const { item, node } of renderedItems.values()) {
      if (item?.type !== "userMessage" || !node?.isConnected || !root.contains(node)) continue;
      const turnId: any = node.closest?.("[data-turn-id]")?.dataset?.turnId || "";
      for (const timing of activeTimings.values()) if (timing.matches(threadId, item, turnId)) timing.observeRendered(threadId, root, node, durationMs);
    }
  } catch {
    /* 诊断不能影响正文渲染。 */
  }
}

export function observeSendTimingQueue(threadId?: any, root?: any, durationMs: any = 0): any {
  if (!activeTimings.size || !root?.isConnected) return;
  try {
    const messageNodes: any = [...root.querySelectorAll("[data-message-id]")];
    for (const timing of activeTimings.values()) timing.observeQueue(threadId, root, messageNodes, durationMs);
  } catch {
    /* 诊断不能影响队列渲染。 */
  }
}

export interface SendSubmitBlockedReport {
  readonly action?: string;
  readonly backend?: string;
  readonly stage: "toolbar_click" | "form_submit" | "composer_submit" | "root_submit" | "submit_controller";
  readonly reasonCode: string;
  readonly requestId?: string;
  readonly instanceId?: string;
  readonly threadId?: string | null;
  readonly blockedBy?: string;
  readonly creating?: boolean;
  readonly hasProjectId?: boolean;
  readonly hasSubmittableContent?: boolean;
  readonly connected?: boolean;
  readonly activeConnected?: boolean;
  readonly backendConnected?: boolean;
  readonly transportConnected?: boolean;
  readonly sending?: boolean;
  readonly submittingSync?: boolean;
  readonly disabled?: boolean;
  readonly isPromptDisabled?: boolean;
  readonly readOnly?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly hasInFlightOwner?: boolean;
  readonly activityBusy?: boolean;
  readonly activityStopping?: boolean;
  readonly targetChanged?: boolean;
  readonly silent?: boolean;
  readonly promptChars?: number;
  readonly imageCount?: number;
  readonly fileCount?: number;
  readonly quoteCount?: number;
  readonly reason?: string;
}

const blockedReportCooldownMs = 1000;
const lastBlockedReportAt = new Map<string, number>();
const diagnosticSubmitActions = new Set(["send", "create", "setGoal", "createScheduledMessage", "steerQueued"]);

/** 重置发前拦截上报节流状态（仅测试或切换会话作用域辅助使用）。 */
export function resetSendSubmitBlockedThrottle(): void {
  lastBlockedReportAt.clear();
}

/**
 * 构建发送拦截安全元数据并做 1 秒同键节流后静默上报至 elves.log（event: send_timing.client_blocked）。
 * 用户要求增加日志便于排查“新建会话/发送点击无效果”，严禁传入正文、草稿内容、文件路径或凭据。
 */
export function reportSendSubmitBlocked(input: SendSubmitBlockedReport): void {
  try {
    const rawAction = typeof input.action === "string" && diagnosticSubmitActions.has(input.action) ? input.action : input.creating ? "create" : "send";
    const backend = input.backend === "codex" || input.backend === "claude" || input.backend === "antigravity" ? input.backend : "unknown";
    const reasonCode = typeof input.reasonCode === "string" && input.reasonCode.trim() ? input.reasonCode.trim().slice(0, 80) : "unknown";
    const now = nowMs();
    const dedupeKey = `${input.stage}|${rawAction}|${input.creating ? "1" : "0"}|${backend}|${input.instanceId ?? ""}|${reasonCode}`;
    const prevAt = lastBlockedReportAt.get(dedupeKey);
    if (prevAt !== undefined && now >= prevAt && now - prevAt < blockedReportCooldownMs) return;
    if (lastBlockedReportAt.size >= 64) {
      for (const [k, ts] of lastBlockedReportAt) {
        if (now - ts >= blockedReportCooldownMs || now < ts) lastBlockedReportAt.delete(k);
      }
      if (lastBlockedReportAt.size >= 64) lastBlockedReportAt.clear();
    }
    lastBlockedReportAt.set(dedupeKey, now);

    const payload: Record<string, unknown> = {
      event: "client_blocked",
      action: rawAction,
      backend,
      stage: input.stage,
      reasonCode,
      clientSurface: detectClientSurface(),
    };
    if (typeof input.requestId === "string" && input.requestId.trim()) payload.requestId = input.requestId.trim().slice(0, 100);
    if (typeof input.instanceId === "string" && input.instanceId.trim()) payload.instanceId = input.instanceId.trim().slice(0, 160);
    if (typeof input.threadId === "string" && input.threadId.trim()) payload.threadId = input.threadId.trim().slice(0, 160);
    if (typeof input.blockedBy === "string" && input.blockedBy.trim()) payload.blockedBy = input.blockedBy.trim().slice(0, 64);
    for (const key of [
      "creating",
      "hasProjectId",
      "hasSubmittableContent",
      "connected",
      "activeConnected",
      "backendConnected",
      "transportConnected",
      "sending",
      "submittingSync",
      "disabled",
      "isPromptDisabled",
      "readOnly",
      "hasPendingReceipt",
      "hasInFlightOwner",
      "activityBusy",
      "activityStopping",
      "targetChanged",
      "silent",
    ] as const) {
      if (typeof input[key] === "boolean") payload[key] = input[key];
    }
    for (const key of ["promptChars", "imageCount", "fileCount", "quoteCount"] as const) {
      const value = input[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) payload[key] = value;
    }
    if (typeof input.reason === "string" && input.reason.trim()) payload.reason = input.reason.trim().slice(0, 240);
    reportSendTiming(payload);
  } catch {}
}

/** 上报禁用的发送按钮被点击或只读表单提交的诊断事件（禁用 button 不触发 click，由外层 pointerdown 捕获）。 */
export function reportComposerSendEventBlocked(
  props: {
    readonly creating?: boolean;
    readonly backend?: string;
    readonly selectedInstanceId?: string;
    readonly selectedProjectId?: string | null;
    readonly connected?: boolean;
    readonly text?: string;
    readonly capabilities?: { readonly readOnly?: boolean };
    readonly readOnly?: boolean;
    readonly attachments?: readonly { readonly kind?: string }[];
    readonly quotes?: readonly unknown[];
    readonly inlineQuotes?: readonly unknown[];
  },
  context: {
    readonly stage: "toolbar_click" | "form_submit";
    readonly reasonCode: string;
    readonly blockedBy?: string;
    readonly threadId?: string | null;
    readonly sending?: boolean;
    readonly disabled?: boolean;
  },
): void {
  const attachments = props.attachments ?? [];
  const quoteCount = (props.quotes?.length ?? 0) + (props.inlineQuotes?.length ?? 0);
  reportSendSubmitBlocked({
    action: props.creating ? "create" : "send",
    backend: props.backend,
    stage: context.stage,
    reasonCode: context.reasonCode,
    blockedBy: context.blockedBy || undefined,
    creating: Boolean(props.creating),
    instanceId: props.selectedInstanceId || undefined,
    threadId: props.creating ? null : (context.threadId ?? null),
    hasProjectId: Boolean(props.selectedProjectId?.trim()),
    connected: props.connected ?? true,
    sending: context.sending,
    disabled: context.disabled,
    readOnly: Boolean(props.capabilities?.readOnly || props.readOnly === true),
    promptChars: props.text?.length ?? 0,
    imageCount: attachments.filter(a => a.kind === "image" || a.kind === "staged-image").length,
    fileCount: attachments.filter(a => a.kind === "file" || a.kind === "folder" || a.kind === "video").length,
    quoteCount,
    silent: true,
  });
}

export function reportSendTiming(payload?: any): any {
  try {
    const controller: any = typeof AbortController === "function" ? new AbortController() : null;
    const timer: any = controller ? setTimeout(() => controller.abort(), 5000) : null;
    timer?.unref?.();
    const done = () => {
      if (timer) clearTimeout(timer);
    };
    // 耗时统计与发前拦截诊断走静默后台上报，绝不阻塞主发送、不触发重新登录，也不向用户报错。
    void requestRemote(
      "/api/diagnostics/send-timing",
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        ...(controller ? { signal: controller.signal } : {}),
      },
      async () => ({ ok: true }),
      currentChannelMeasurements(),
    )
      .catch(() => {})
      .finally(done);
  } catch {}
}

export type FrameMetricsClient = "desktop" | "web" | "pwa" | "android";
export type FrameMetricsScene = "stream" | "switch_thread" | "toggle_panel";

export interface FrameMetricsReportInput {
  readonly version?: string;
  readonly client?: FrameMetricsClient;
  readonly scene: FrameMetricsScene;
  readonly backend?: string;
  readonly totalFrames: number;
  readonly droppedFrames: number;
  readonly droppedRatio: number;
  readonly maxPauseMs: number;
}

export const FRAME_METRICS_MAX_PER_HOUR = 200;
export const FRAME_METRICS_WINDOW_MS = 3_600_000;
export const FRAME_METRICS_ALLOWED_FIELDS = Object.freeze([
  "version",
  "client",
  "scene",
  "backend",
  "totalFrames",
  "droppedFrames",
  "droppedRatio",
  "maxPauseMs",
] as const);

const VALID_FRAME_CLIENTS = new Set<string>(["desktop", "web", "pwa", "android"]);
const VALID_FRAME_SCENES = new Set<string>(["stream", "switch_thread", "toggle_panel"]);
const SAFE_VERSION_RE = /^[A-Za-z0-9._:+/-]{1,64}$/;
const SAFE_BACKEND_RE = /^[A-Za-z0-9_:-]{1,32}$/;

const frameMetricsWindowTimestamps: number[] = [];

export function detectFrameMetricsClient(): FrameMetricsClient {
  const g = globalThis as {
    readonly __ELVES_CLIENT__?: { readonly open?: unknown };
    readonly navigator?: { readonly standalone?: boolean };
    readonly matchMedia?: (query: string) => { readonly matches?: boolean } | null;
  };
  if (typeof g.__ELVES_CLIENT__?.open === "function") return "desktop";
  if (isAndroidContainer()) return "android";
  if (g.navigator?.standalone === true || g.matchMedia?.("(display-mode: standalone)")?.matches === true) {
    return "pwa";
  }
  return "web";
}

export function resolveFrameMetricsVersion(explicitVersion?: unknown): string {
  if (typeof explicitVersion === "string" && SAFE_VERSION_RE.test(explicitVersion.trim())) {
    return explicitVersion.trim();
  }
  const g = globalThis as {
    readonly __ELVES_APP_VERSION__?: unknown;
    readonly document?: { readonly documentElement?: { readonly dataset?: { readonly appVersion?: string } } };
  };
  const candidate =
    typeof g.__ELVES_APP_VERSION__ === "string"
      ? g.__ELVES_APP_VERSION__.trim()
      : typeof g.document?.documentElement?.dataset?.appVersion === "string"
        ? g.document.documentElement.dataset.appVersion.trim()
        : "";
  // 禁止硬编码伪造版本号：客户端未获取到运行时版本时上报 "unknown"，由后端以真实 CARGO_PKG_VERSION 补全。
  return SAFE_VERSION_RE.test(candidate) ? candidate : "unknown";
}

export function resetFrameMetricsRateLimit(): void {
  frameMetricsWindowTimestamps.length = 0;
}

/**
 * 阶段 4 · 4-5：前端真机帧率只读诊断白名单上报（走 `/api/diagnostics/send-timing`）。
 * - 严格前端白名单：除路由标记 `event: "frame_metrics"` 外，仅构造 `FRAME_METRICS_ALLOWED_FIELDS` 8 个聚合字段，
 *   严禁附带任何消息文本、会话标题、`threadId`、工作区路径或用户身份字段；
 * - 内置每小时 `<= 200` 条滑动窗口硬限流，超出直接静默丢弃。
 */
export function reportFrameMetrics(rawInput: FrameMetricsReportInput & Readonly<Record<string, unknown>>): boolean {
  try {
    if (!rawInput || typeof rawInput !== "object") return false;
    const client = rawInput.client !== undefined ? String(rawInput.client) : detectFrameMetricsClient();
    const scene = String(rawInput.scene ?? "");
    if (!VALID_FRAME_CLIENTS.has(client) || !VALID_FRAME_SCENES.has(scene)) return false;

    const version = resolveFrameMetricsVersion(rawInput.version);
    const rawBackend = typeof rawInput.backend === "string" && rawInput.backend.trim() ? rawInput.backend.trim() : "unknown";
    const backend = SAFE_BACKEND_RE.test(rawBackend) ? rawBackend : "unknown";

    const totalFrames = Number(rawInput.totalFrames);
    const droppedFrames = Number(rawInput.droppedFrames);
    const droppedRatio = Number(rawInput.droppedRatio);
    const maxPauseMs = Number(rawInput.maxPauseMs);

    if (!Number.isSafeInteger(totalFrames) || totalFrames < 0 || totalFrames > 10_000_000) return false;
    if (!Number.isSafeInteger(droppedFrames) || droppedFrames < 0 || droppedFrames > totalFrames) return false;
    if (!Number.isFinite(droppedRatio) || droppedRatio < 0 || droppedRatio > 1) return false;
    if (!Number.isFinite(maxPauseMs) || maxPauseMs < 0) return false;

    const currentMs = Number(nowMs());
    const cutoff = currentMs - FRAME_METRICS_WINDOW_MS;
    while (frameMetricsWindowTimestamps.length > 0 && frameMetricsWindowTimestamps[0]! <= cutoff) {
      frameMetricsWindowTimestamps.shift();
    }
    if (frameMetricsWindowTimestamps.length >= FRAME_METRICS_MAX_PER_HOUR) {
      return false;
    }
    frameMetricsWindowTimestamps.push(currentMs);

    const sanitizedPayload = {
      event: "frame_metrics" as const,
      version,
      client: client as FrameMetricsClient,
      scene: scene as FrameMetricsScene,
      backend,
      totalFrames,
      droppedFrames,
      droppedRatio: Math.round(droppedRatio * 10_000) / 10_000,
      maxPauseMs: Math.round(Math.min(86_400_000, maxPauseMs) * 100) / 100,
    };
    reportSendTiming(sanitizedPayload);
    return true;
  } catch {
    return false;
  }
}
