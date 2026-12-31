import { isHtmlPreviewTab } from "../reader/readerModels";
import type { ReaderStoreHook, ReaderTab } from "../reader/readerTypes";
import { createClaudeHistoryMutatingTracker } from "./claudeHistoryMutatingTracker";
import type { RuntimeServerEvent } from "./runtimeTransport";

// 与 workspace/live.rs 的正常/降级复核周期对应，均短于 45 秒监听租期。仅可见的运行中任务需要跟进输出。
const CHECK_MS = 15_000;
const FALLBACK_MS = 5_000;
const ACTIVE_TASK_MS = 2_000;
const COALESCE_MS = 250;
// 阶段 3.7（3.7-4）：桌面推栏展开动画 220ms + 双 rAF 准备帧约 253ms，设 260ms 推栏避让窗，避免展开尾帧与静默核对撞车。
const PANEL_OPEN_DEFER_MS = 260;
const fileViews = new Set(["changes", "diff", "files", "file", "html-preview"]);
const mutatingItems = new Set(["fileChange", "commandExecution", "mcpToolCall", "dynamicToolCall", "toolCall", "collabAgentToolCall"]);

function intervalFor(tab: ReaderTab, watchInterval: number) {
  if (tab.kind === "task") return tab.taskDetailData?.status === "running" || tab.taskDetailData?.outputPending ? ACTIVE_TASK_MS : CHECK_MS;
  if (tab.kind === "records") return tab.taskRecordsData?.records.some(t => t.status === "running") ? ACTIVE_TASK_MS : CHECK_MS;
  if (tab.kind === "subagents") return tab.subagentsData?.subagents.length ? FALLBACK_MS : CHECK_MS;
  return watchInterval;
}

function selectedReaderText() {
  if (typeof document === "undefined") return false;
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return false;
  const node = selection.anchorNode;
  const root = node?.getRootNode();
  const element = root instanceof ShadowRoot ? root.host : node instanceof Element ? node : node?.parentElement;
  return Boolean(element?.closest("[data-reader-view], [data-workspace-reader], [data-slot=elves-file-preview-standalone]"));
}

type ReadVisibleTab = (scopeKey: string, tab: ReaderTab, signal: AbortSignal, fresh: boolean) => Promise<unknown>;

/** 一个阅读面板只有一个可见目标。切走即停止读取，原标签保留快照，选回时按原身份核对。 */
export function createReaderLiveRefresh(store: ReaderStoreHook, read: ReadVisibleTab) {
  let started = false;
  let suspended = false;
  let current: ReaderTab | undefined;
  let scope = "";
  let epoch = -1;
  let watchId = "";
  let interval = FALLBACK_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending = false;
  let active: AbortController | undefined;
  let detach: (() => void) | undefined;
  let wasPanelOpen = false;
  let openDeferStartedAt = 0;
  let openDeferUntil = 0;
  const claudeTracker = createClaudeHistoryMutatingTracker();

  function readOpenDeferRemainingMs(): number {
    if (openDeferUntil <= 0) return 0;
    const now = Date.now();
    // 防止系统墙钟大幅回拨导致推栏避让窗冻结（同时兼容测试环境的 Date mock）
    if (now < openDeferStartedAt || now >= openDeferUntil) {
      openDeferStartedAt = 0;
      openDeferUntil = 0;
      return 0;
    }
    return openDeferUntil - now;
  }

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    active?.abort();
    active = undefined;
  }

  function isInvalidatedDiffError(tab: ReaderTab | undefined): boolean {
    // 按 6072e9be6 恢复（LP-0778）：工作目录变化或列表失效清空 diffData 后，切回该 Diff 标签不得由后台静默复核自动重读覆写失效提示。
    return Boolean(tab && tab.kind === "diff" && tab.loadState === "error" && !tab.diffData);
  }

  function schedule() {
    if (!current || active || timer !== undefined || current.loadState === "loading" || current.loadState === "idle" || isInvalidatedDiffError(current)) return;
    const baseDelay = pending ? COALESCE_MS : intervalFor(current, interval);
    const deferRemaining = readOpenDeferRemainingMs();
    const delay = Math.max(baseDelay, deferRemaining);
    timer = setTimeout(() => {
      timer = undefined;
      if (readOpenDeferRemainingMs() > 0) {
        schedule();
        return;
      }
      const tab = current;
      if (!tab || selectedReaderText()) {
        pending = true;
        return;
      }
      const request = new AbortController();
      active = request;
      const fresh = pending;
      pending = false;
      void read(scope, tab, request.signal, fresh).finally(() => {
        if (active !== request) return;
        active = undefined;
        schedule();
      });
    }, delay);
  }

  // 同一批工具/磁盘通知只读一次；读取中收到的新通知合并为一次后续核对，不打断进行中的请求。
  function invalidate() {
    if (!current || pending) return;
    pending = true;
    clearTimeout(timer);
    timer = undefined;
    schedule();
  }

  function sync() {
    const state = store.getState();
    const key = state.activeScopeKey;
    const session = key && started && !suspended && !globalThis.document?.hidden ? state.sessions[key] : null;
    const panelOpen = Boolean(session?.open);
    const tab = panelOpen ? session?.tabs.find(item => item.id === session.activeTabId) : undefined;
    const next = tab && (fileViews.has(tab.kind) || tab.kind === "subagents" || tab.kind === "records" || tab.kind === "task") ? tab : undefined;
    const panelJustOpened = panelOpen && !wasPanelOpen;
    wasPanelOpen = panelOpen;
    if (panelJustOpened) {
      openDeferStartedAt = Date.now();
      openDeferUntil = openDeferStartedAt + PANEL_OPEN_DEFER_MS;
    } else if (!panelOpen) {
      openDeferStartedAt = 0;
      openDeferUntil = 0;
    }
    const epochChanged = epoch !== -1 && epoch !== state.authEpoch;
    const changed = current?.id !== next?.id || scope !== key || epoch !== state.authEpoch || isHtmlPreviewTab(current) !== isHtmlPreviewTab(next);
    const expanded = next?.kind === "files" && current?.expandedDirs !== next.expandedDirs;
    if (epochChanged) claudeTracker.clear();
    if (changed || (next?.loadState === "loading" && current?.loadState !== "loading")) {
      cancel();
      pending = changed && (next?.loadState === "ready" || (next?.loadState === "error" && !isInvalidatedDiffError(next)));
      watchId = "";
      interval = FALLBACK_MS;
    }
    current = next;
    scope = key ?? "";
    epoch = state.authEpoch;
    if (!changed && expanded) invalidate();
    schedule();
  }

  function observe(tabId: string, raw: Record<string, unknown>) {
    if (current?.id !== tabId) return;
    watchId = typeof raw.watchId === "string" ? raw.watchId : "";
    interval = raw.watchIntervalMs === CHECK_MS ? CHECK_MS : FALLBACK_MS;
    if (raw.watchDirty === true) invalidate();
  }

  function notify({ method, params = {} }: RuntimeServerEvent) {
    if (!current) return;
    const files = fileViews.has(current.kind);
    if (method === "workspace/changed") {
      if (files && (!watchId || !params.watchId || watchId === params.watchId)) invalidate();
      return;
    }
    if (method === "remote/reconnected" && !params.initial) return invalidate();
    const owner = current.sourceThreadId || (!current.sourceProjectId && scope.startsWith("thread:") ? scope.slice(7) : "");
    if (params.threadId && owner !== params.threadId && owner !== params.parentThreadId) return;
    if (method === "remote/resync") return invalidate();
    if (!owner || (!params.threadId && !params.parentThreadId)) return;
    if (method === "remote/relatedThreadsChanged" && !files) return invalidate();
    if (method === "claude/history/updated") {
      if (claudeTracker.shouldInvalidate(owner, files, params)) invalidate();
      return;
    }
    if (method === "turn/completed" || method === "thread/reverted") return invalidate();
    if (method === "turn/diff/updated" && files) return invalidate();
    if (method === "item/completed" || (!files && (method === "item/started" || method === "item/updated"))) {
      const item = params.item as { type?: string } | undefined;
      if (item?.type && (mutatingItems.has(item.type) || (!files && item.type === "backgroundTaskContinuation"))) invalidate();
    }
  }

  function start() {
    detach?.();
    started = true;
    suspended = false;
    const unsubscribe = store.subscribe(sync);
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const resume = () => {
      suspended = false;
      sync();
      invalidate();
    };
    globalThis.document?.addEventListener("visibilitychange", sync, options);
    globalThis.document?.addEventListener(
      "selectionchange",
      () => {
        if (!current) return;
        if (selectedReaderText()) {
          if (active) {
            cancel();
            pending = true;
          }
        } else if (pending) schedule();
      },
      options,
    );
    globalThis.window?.addEventListener("focus", resume, options);
    globalThis.window?.addEventListener("pageshow", resume, options);
    globalThis.window?.addEventListener(
      "pagehide",
      () => {
        suspended = true;
        sync();
      },
      options,
    );
    sync();
    const stop = () => {
      if (detach !== stop) return;
      detach = undefined;
      listeners.abort();
      unsubscribe();
      started = false;
      claudeTracker.clear();
      sync();
    };
    detach = stop;
    return stop;
  }
  return { start, notify, observe, stop: () => detach?.() };
}
