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

export function reportSendTiming(payload?: any): any {
  try {
    const controller: any = typeof AbortController === "function" ? new AbortController() : null;
    const timer: any = controller ? setTimeout(() => controller.abort(), 5000) : null;
    const done = () => {
      if (timer) clearTimeout(timer);
    };
    // 耗时统计走静默后台上报，绝不阻塞主发送、不触发重新登录，也不向用户报错。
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
