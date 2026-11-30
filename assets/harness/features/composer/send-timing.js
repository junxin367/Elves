// 前端会话发送分阶段耗时统计：记录点击发送、前置校验、本地回执写入、HTTP 往返与回执后正文同步耗时，
// 通过轻量后台请求上报到电脑端诊断日志（codex-elves.log），与后端同一 requestId 关联，不记录任何正文或敏感信息。

import { requestRemote } from "../../channels.js";
import { isAndroidContainer } from "../../platform.js";
import { currentChannelMeasurements } from "../session/connection-state.js";

const nowMs = () => globalThis.performance?.now?.() ?? Date.now();
const roundMs = value => Number.isFinite(value) && value >= 0 ? Math.min(86400000, Math.round(value)) : 0;

export function detectClientSurface() {
  if (typeof globalThis.__ELVES_CLIENT__?.open === "function") return "desktop";
  if (isAndroidContainer()) return "android";
  return "web";
}

export function beginSendTiming({ action = "send", backend = "codex", instanceId = "", threadId = "" } = {}) {
  const startedAt = nowMs();
  const state = {
    startedAt,
    requestId: "",
    action,
    backend,
    instanceId,
    threadId,
    turnId: "",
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
    stages: {},
    reported: false,
  };
  return {
    setContext(patch = {}) {
      for (const key of ["requestId", "action", "backend", "instanceId", "threadId", "turnId",
          "model", "reasoningEffort", "permissionMode", "outcome"]) {
        if (typeof patch[key] === "string" && patch[key]) state[key] = patch[key];
      }
      for (const key of ["promptChars", "imageCount", "fileCount", "errorCode"]) {
        if (Number.isSafeInteger(patch[key]) && patch[key] >= 0) state[key] = patch[key];
      }
    },
    markStage(name, durationMs) {
      if (!name || !Number.isFinite(durationMs) || durationMs < 0) return;
      state.stages[name] = (state.stages[name] || 0) + roundMs(durationMs);
    },
    markAccepted() {
      if (state.totalToAcceptedMs == null) state.totalToAcceptedMs = roundMs(nowMs() - startedAt);
    },
    markVisible() {
      if (state.totalToVisibleMs == null) state.totalToVisibleMs = roundMs(nowMs() - startedAt);
    },
    snapshot() {
      return {
        requestId: state.requestId,
        action: state.action,
        backend: state.backend,
        ...(state.instanceId ? { instanceId: state.instanceId } : {}),
        ...(state.threadId ? { threadId: state.threadId } : {}),
        ...(state.turnId ? { turnId: state.turnId } : {}),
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
        totalToVisibleMs: state.totalToVisibleMs ?? roundMs(nowMs() - startedAt),
        stages: { ...state.stages },
      };
    },
    flush() {
      if (state.reported) return;
      state.reported = true;
      if (!state.requestId || !["send", "create", "setGoal"].includes(state.action)
          || !["codex", "claude", "antigravity"].includes(state.backend)) return;
      const body = this.snapshot();
      reportSendTiming(body);
    },
    now: nowMs,
  };
}

export function reportSendTiming(payload) {
  try {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
    const done = () => { if (timer) clearTimeout(timer); };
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
      currentChannelMeasurements()
    ).catch(() => {}).finally(done);
  } catch {}
}
