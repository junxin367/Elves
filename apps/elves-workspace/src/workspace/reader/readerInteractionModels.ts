import { displayWorkspacePath } from "./readerModels";
import type { ReaderBackgroundTaskItem } from "./readerTypes";

/*
 * 工作区阅读面板交互纯逻辑与状态机模型（零 React / DOM 依赖）：
 * - LP-0771：会话菜单后台任务归一化、旧 Claude 纯摘要解析、计数与点击前二次核对；
 * - LP-0782：变更列表重命名副行格式化（「目录 · 原路径：…」）；
 * - LP-0785 / LP-0786：右侧分隔线无障碍朗读值与拖拽/lostpointercapture/键盘调宽会话控制器；
 * - LP-0789：标签栏键盘修饰键守卫与 dock Escape 浮层仲裁/显隐开关回焦；
 * - LP-0795 / LP-0800：手机端整页历史路由状态机（防连点锁、depth 退栈/前进、窄转宽清理与剥离 returnToParent）。
 */

/**
 * 按 6072e9be6 恢复（LP-0782）：旧位置 assets/harness/session-tools/changes-views.js:296-298 与 changes-protocol.js:78-82，
 * 先按真实分隔符拆分目录再还原 WSL/DrvFS 展示字符，重命名文件保留「{directory} · 原路径：{displayWorkspacePath(oldPath)}」格式。
 */
export function formatChangeDirectoryLine(filePath: string, oldPath?: string | null): string {
  const parts = String(filePath).split(/[\\/]/);
  parts.pop();
  const directory = displayWorkspacePath(parts.join("/")) || "项目根目录";
  if (oldPath) {
    return `${directory} · 原路径：${displayWorkspacePath(oldPath)}`;
  }
  return parts.length > 0 ? directory : "";
}

// ---------- LP-0771: 会话菜单后台任务归一化、摘要解析、计数与点击前二次核对 ----------
// 按 6072e9be6 恢复（LP-0771）：旧位置 assets/harness/background-tasks.js:3-81 与 assets/harness/session-menu.js:576-635。

export type NormalizedBackgroundTaskKind = "shell" | "monitor" | "agent" | "task";
export type NormalizedBackgroundTaskIcon = "terminal" | "eye" | "model" | "queue";

const BACKGROUND_TASK_KIND_META: Record<NormalizedBackgroundTaskKind, { readonly label: string; readonly icon: NormalizedBackgroundTaskIcon }> = {
  shell: { label: "后台命令", icon: "terminal" },
  monitor: { label: "监控", icon: "eye" },
  agent: { label: "后台子代理", icon: "model" },
  task: { label: "后台任务", icon: "queue" },
};

export interface NormalizedSideMenuBackgroundTask {
  readonly id: string;
  readonly kind: NormalizedBackgroundTaskKind;
  readonly icon: NormalizedBackgroundTaskIcon;
  readonly count: number | null;
  readonly name: string;
  readonly elapsedMs: number | null;
  readonly raw?: ReaderBackgroundTaskItem;
}

export interface SideMenuBackgroundTasksModel {
  readonly interactive: boolean;
  readonly items: ReadonlyArray<NormalizedSideMenuBackgroundTask>;
  readonly count: number | null;
}

function normalizeBackgroundKind(value: unknown): NormalizedBackgroundTaskKind {
  const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (/bash|shell/.test(kind)) return "shell";
  if (/monitor/.test(kind)) return "monitor";
  if (/agent/.test(kind)) return "agent";
  return "task";
}

export function computeBackgroundTaskCount(items: ReadonlyArray<{ readonly count: number | null }>): number | null {
  if (items.length === 0) return null;
  if (!items.every(item => typeof item.count === "number" && Number.isSafeInteger(item.count) && item.count > 0)) {
    return null;
  }
  const total = items.reduce((sum, item) => sum + (item.count ?? 0), 0);
  return Number.isSafeInteger(total) ? total : null;
}

export function normalizeSideMenuBackgroundTasks(
  items: ReadonlyArray<ReaderBackgroundTaskItem & { readonly ambient?: boolean }> | null | undefined,
  summary: string | null | undefined = "",
): SideMenuBackgroundTasksModel {
  if (Array.isArray(items)) {
    const seen = new Set<string>();
    const normalized: NormalizedSideMenuBackgroundTask[] = [];
    for (const item of items) {
      if (
        !item ||
        typeof item.id !== "string" ||
        !item.id.trim() ||
        seen.has(item.id) ||
        (item.status != null && item.status !== "running") ||
        item.ambient === true
      ) {
        continue;
      }
      seen.add(item.id);
      const kind = normalizeBackgroundKind(item.kind);
      const meta = BACKGROUND_TASK_KIND_META[kind];
      const displayName =
        typeof item.name === "string" && item.name.trim() ? item.name : typeof item.command === "string" && item.command.trim() ? item.command : meta.label;
      const elapsedMs = typeof item.elapsedMs === "number" && Number.isFinite(item.elapsedMs) && item.elapsedMs >= 0 ? item.elapsedMs : null;
      normalized.push({
        id: item.id,
        kind,
        icon: meta.icon,
        count: 1,
        name: displayName,
        elapsedMs,
        raw: item,
      });
    }
    return {
      interactive: true,
      items: normalized,
      count: computeBackgroundTaskCount(normalized),
    };
  }

  // 仍在运行的旧 Claude 宿主可能只有数量摘要；保留已知数量与类型，不编造逐项名称或执行时间。
  const text = typeof summary === "string" ? summary.trim() : "";
  if (!text) {
    return { interactive: false, items: [], count: null };
  }
  const matches = text.split(/\s*,\s*/).map(part => /^(\d+)\s+(?:local\s+|background\s+)?(shell|monitor|agent|task)s?$/i.exec(part));
  if (!matches.every((match): match is RegExpExecArray => Boolean(match))) {
    const fallbackItem: NormalizedSideMenuBackgroundTask = {
      id: "summary",
      name: text === "background" ? "后台任务" : text,
      kind: "task",
      icon: "queue",
      count: null,
      elapsedMs: null,
    };
    return { interactive: false, items: [fallbackItem], count: null };
  }
  const parsed: NormalizedSideMenuBackgroundTask[] = [];
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const rawCount = match?.[1];
    const rawKind = match?.[2];
    if (!rawCount || !rawKind) continue;
    const count = Number(rawCount);
    const kind = rawKind.toLowerCase() as NormalizedBackgroundTaskKind;
    if (!Number.isSafeInteger(count) || count <= 0) continue;
    parsed.push({
      id: `summary:${index}:${kind}`,
      name: `${count} 个${BACKGROUND_TASK_KIND_META[kind].label}`,
      kind,
      icon: BACKGROUND_TASK_KIND_META[kind].icon,
      count,
      elapsedMs: null,
    });
  }
  return {
    interactive: false,
    items: parsed,
    count: computeBackgroundTaskCount(parsed),
  };
}

export function shouldOpenBackgroundTaskRow(input: {
  readonly isConnected: boolean;
  readonly expectedScope: string;
  readonly currentScope: string;
  readonly taskId: string;
  readonly currentTasks: ReadonlyArray<{ readonly id: string; readonly status?: string }>;
}): boolean {
  if (!input.isConnected) return false;
  if (input.expectedScope !== input.currentScope) return false;
  return input.currentTasks.some(item => item.id === input.taskId && (item.status == null || item.status === "running"));
}

// ---------- LP-0785 & LP-0786: 右侧面板分隔线无障碍朗读值与调宽会话控制器 ----------

/** 按 6072e9be6 恢复（LP-0785）：旧位置 assets/harness/session-tools/reader-layout.js:126,159。 */
export function formatReaderSeparatorValueText(widthPx: number): string {
  return `${Math.round(widthPx)} 像素`;
}

export interface ReaderResizePointerDownLike {
  readonly button: number;
  readonly isPrimary: boolean;
  readonly pointerId: number;
  readonly clientX: number;
  readonly currentTarget?: {
    setPointerCapture?: (pointerId: number) => void;
    releasePointerCapture?: (pointerId: number) => void;
  } | null;
  preventDefault: () => void;
}

export interface ReaderResizePointerMoveLike {
  readonly pointerId: number;
  readonly clientX: number;
}

export interface ReaderResizePointerUpLike {
  readonly pointerId: number;
  readonly currentTarget?: {
    releasePointerCapture?: (pointerId: number) => void;
  } | null;
}

export interface ReaderResizeKeyDownLike {
  readonly key: string;
  preventDefault: () => void;
}

export interface ReaderResizeSessionControllerOptions {
  readonly minWidth?: number;
  readonly defaultWidth?: number;
  readonly fallbackMaxWidth?: number;
  readonly keyboardStepPx?: number;
  readonly getCurrentWidth: () => number;
  readonly getMaxAvailableWidth: () => number | undefined;
  readonly settleActiveTransition: () => void;
  readonly acquireAnchorToken: () => number;
  readonly releaseAnchorToken: (token: number) => void;
  readonly applyWidth: (targetWidth: number, options: { readonly persistPreferred: boolean; readonly source: "drag" | "resize" }) => number;
  readonly onResizingChange: (resizing: boolean) => void;
  readonly requestFrame?: (cb: () => void) => number;
  readonly cancelFrame?: (id: number) => void;
}

export interface ReaderResizeSessionController {
  readonly isDragging: () => boolean;
  readonly onPointerDown: (event: ReaderResizePointerDownLike) => void;
  readonly onPointerMove: (event: ReaderResizePointerMoveLike) => void;
  readonly onPointerUp: (event: ReaderResizePointerUpLike) => void;
  readonly onPointerCancel: () => void;
  readonly onLostPointerCapture: () => void;
  readonly onDoubleClick: () => void;
  readonly onKeyDown: (event: ReaderResizeKeyDownLike) => void;
  readonly dispose: () => void;
}

// 按 6072e9be6 恢复（LP-0786）：旧位置 assets/harness/session-tools/reader-layout.js:556-600，
// 统一管理拖拽捕获、lostpointercapture 回滚释放，以及 pointerdown / dblclick / keydown 调宽前收敛在途推栏动画。
export function createReaderResizeSessionController(options: ReaderResizeSessionControllerOptions): ReaderResizeSessionController {
  const minWidth = options.minWidth ?? 320;
  const defaultWidth = options.defaultWidth ?? 480;
  const fallbackMaxWidth = options.fallbackMaxWidth ?? 960;
  const keyboardStepPx = options.keyboardStepPx ?? 20;
  const requestFrame = options.requestFrame ?? (cb => globalThis.requestAnimationFrame(cb));
  const cancelFrame = options.cancelFrame ?? (id => globalThis.cancelAnimationFrame(id));

  let drag: {
    readonly pointerId: number;
    readonly startX: number;
    readonly startWidth: number;
    readonly anchorToken: number;
    rafId: number | null;
    pendingWidth: number | null;
  } | null = null;

  const clampTarget = (raw: number): number => {
    const maxAvail = options.getMaxAvailableWidth();
    const hasMax = typeof maxAvail === "number" && Number.isFinite(maxAvail) && maxAvail > 0;
    const effectiveMax = hasMax ? Math.max(minWidth, Math.floor(maxAvail)) : Number.POSITIVE_INFINITY;
    return Math.max(minWidth, Math.min(effectiveMax, Math.round(raw)));
  };

  const finishDrag = (restoreOriginal: boolean) => {
    const current = drag;
    if (!current) return;
    if (current.rafId !== null) {
      cancelFrame(current.rafId);
    }
    drag = null;
    options.onResizingChange(false);

    const targetWidth = restoreOriginal ? current.startWidth : current.pendingWidth;
    if (targetWidth !== null) {
      options.applyWidth(targetWidth, { persistPreferred: !restoreOriginal, source: "drag" });
    }
    options.releaseAnchorToken(current.anchorToken);
  };

  return {
    isDragging: () => drag !== null,
    onPointerDown(event) {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      options.settleActiveTransition();
      if (drag) finishDrag(true);
      const anchorToken = options.acquireAnchorToken();
      const startWidth = options.getCurrentWidth();
      drag = { pointerId: event.pointerId, startX: event.clientX, startWidth, anchorToken, rafId: null, pendingWidth: null };
      event.currentTarget?.setPointerCapture?.(event.pointerId);
      options.onResizingChange(true);
    },
    onPointerMove(event) {
      if (!drag || drag.pointerId !== event.pointerId) return;
      drag.pendingWidth = clampTarget(drag.startWidth + (drag.startX - event.clientX));
      if (drag.rafId === null) {
        drag.rafId = requestFrame(() => {
          const live = drag;
          if (!live || live.pendingWidth === null) return;
          live.rafId = null;
          options.applyWidth(live.pendingWidth, { persistPreferred: false, source: "drag" });
        });
      }
    },
    onPointerUp(event) {
      if (!drag || drag.pointerId !== event.pointerId) return;
      // 先完成提交并清空 drag，再释放指针捕获，防止同步触发的 lostpointercapture 误回滚已提交宽度。
      finishDrag(false);
      event.currentTarget?.releasePointerCapture?.(event.pointerId);
    },
    onPointerCancel() {
      finishDrag(true);
    },
    onLostPointerCapture() {
      finishDrag(true);
    },
    onDoubleClick() {
      options.settleActiveTransition();
      if (drag) finishDrag(true);
      options.applyWidth(defaultWidth, { persistPreferred: true, source: "resize" });
    },
    onKeyDown(event) {
      if (event.key === "Escape" && drag) {
        event.preventDefault();
        finishDrag(true);
        return;
      }
      const currentWidth = options.getCurrentWidth();
      const maxAvail = options.getMaxAvailableWidth();
      const endWidth = typeof maxAvail === "number" && Number.isFinite(maxAvail) && maxAvail > 0 ? Math.max(minWidth, Math.floor(maxAvail)) : fallbackMaxWidth;
      let targetWidth: number | null = null;
      if (event.key === "ArrowLeft") targetWidth = currentWidth + keyboardStepPx;
      else if (event.key === "ArrowRight") targetWidth = currentWidth - keyboardStepPx;
      else if (event.key === "Home") targetWidth = minWidth;
      else if (event.key === "End") targetWidth = endWidth;
      else return;

      event.preventDefault();
      options.settleActiveTransition();
      if (drag) finishDrag(true);
      options.applyWidth(targetWidth, { persistPreferred: true, source: "drag" });
    },
    dispose() {
      if (drag) finishDrag(true);
    },
  };
}

// ---------- LP-0789: 标签栏键盘修饰键守卫与 dock Escape 仲裁/回焦 ----------

export type ReaderTabKeyAction = { readonly type: "select"; readonly nextIndex: number } | { readonly type: "close" } | { readonly type: "context-menu" };

/**
 * 按 6072e9be6 恢复（LP-0789）：旧位置 assets/harness/session-tools/reader-tabs.js:700-720，
 * 拦截 altKey / ctrlKey / metaKey 修饰键组合不抢浏览器/应用快捷键。
 */
export function resolveReaderTabKeyAction(
  event: { readonly key: string; readonly altKey?: boolean; readonly ctrlKey?: boolean; readonly metaKey?: boolean; readonly shiftKey?: boolean },
  index: number,
  tabCount: number,
): ReaderTabKeyAction | null {
  if (tabCount <= 0 || index < 0 || index >= tabCount) return null;
  if (event.altKey || event.ctrlKey || event.metaKey) return null;
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
    return { type: "context-menu" };
  }
  if (event.key === "ArrowRight") {
    return { type: "select", nextIndex: (index + 1) % tabCount };
  }
  if (event.key === "ArrowLeft") {
    return { type: "select", nextIndex: (index - 1 + tabCount) % tabCount };
  }
  if (event.key === "Home") {
    return { type: "select", nextIndex: 0 };
  }
  if (event.key === "End") {
    return { type: "select", nextIndex: tabCount - 1 };
  }
  if (event.key === "Delete") {
    return { type: "close" };
  }
  return null;
}

export type DesktopReaderEscapeOutcome = "ignored" | "popup" | "overlay" | "passthrough" | "close-tab-search" | "keep-session-tab" | "hide-panel";

export interface DesktopReaderEscapeEventLike {
  readonly key: string;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface DesktopReaderEscapeOptions {
  readonly activeScopeKey: string | null;
  readonly sessionOpen: boolean;
  readonly activeTabKind: string | null | undefined;
  readonly preferredOwnerPaneId?: string | null;
  readonly fileContextMenuOpen: boolean;
  readonly activeTabSearchOpen?: boolean;
  readonly doc?: { querySelector?: (selector: string) => unknown } | null;
  readonly hasActiveDateTimePicker?: () => boolean;
  readonly closeFileContextMenu: () => void;
  readonly closeActiveTabSearch?: () => void;
  readonly handleOverlayEscape?: (event: DesktopReaderEscapeEventLike, options?: { readonly preferredOwnerPaneId?: string | null }) => boolean;
  readonly hidePanel: () => void;
  readonly focusToggle: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0789）：旧位置 assets/harness/session-tools/reader-tabs.js:722-749,125-132，
 * 完整对齐 dock Escape 仲裁顺序（忽略修饰/弹窗 -> 关面板内菜单 -> overlay-coordinator -> 外层日期/用量浮层放行 -> 会话标签保持展开 -> 普通标签收起并回焦显隐开关）。
 */
export function handleDesktopReaderEscape(event: DesktopReaderEscapeEventLike, options: DesktopReaderEscapeOptions): DesktopReaderEscapeOutcome {
  if (
    event.key !== "Escape" ||
    event.defaultPrevented ||
    event.isComposing ||
    !options.activeScopeKey ||
    !options.sessionOpen ||
    Boolean(options.doc?.querySelector?.("dialog[open]"))
  ) {
    return "ignored";
  }
  if (options.fileContextMenuOpen) {
    event.preventDefault();
    event.stopPropagation();
    options.closeFileContextMenu();
    return "popup";
  }
  if (options.handleOverlayEscape && options.handleOverlayEscape(event, { preferredOwnerPaneId: options.preferredOwnerPaneId ?? null })) {
    event.stopPropagation();
    return "overlay";
  }
  if (options.hasActiveDateTimePicker?.() || Boolean(options.doc?.querySelector?.(".context-usage-tooltip, .claude-usage-tooltip"))) {
    return "passthrough";
  }
  if (options.activeTabSearchOpen && options.closeActiveTabSearch) {
    event.preventDefault();
    event.stopPropagation();
    options.closeActiveTabSearch();
    return "close-tab-search";
  }
  if (options.activeTabKind === "side" || options.activeTabKind === "subagent" || options.activeTabKind === "side-creation") {
    event.stopPropagation();
    return "keep-session-tab";
  }
  event.preventDefault();
  event.stopPropagation();
  options.hidePanel();
  options.focusToggle();
  return "hide-panel";
}

export function focusWorkspaceReaderToggle(doc?: Document | null): boolean {
  const targetDoc = doc ?? (typeof document !== "undefined" ? document : null);
  if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return false;
  const candidates = Array.from(targetDoc.querySelectorAll<HTMLElement>("button.workspace-reader-toggle"));
  const isUsable = (el: HTMLElement) => !el.hidden && !el.closest("[hidden],[inert]");
  const isPinned = (el: HTMLElement) => el.getAttribute?.("data-slot") === "workspace-reader-toggle-pinned";
  // 按 6072e9be6 恢复（LP-0789 / LP-0772）：优先聚焦常驻主会话顶栏显隐开关，其次聚焦面板内常驻显隐开关，
  // 跳过过渡期临时 pinned 按钮，防止 165ms 退场结束卸载 pinned 按钮导致焦点跌回 BODY。
  const outsidePermanent = candidates.find(el => !el.closest(".workspace-reader") && !isPinned(el) && isUsable(el));
  const anyPermanent = outsidePermanent ?? candidates.find(el => !isPinned(el) && isUsable(el));
  const chosen = anyPermanent ?? candidates.find(el => !el.closest(".workspace-reader") && isUsable(el)) ?? candidates.find(isUsable) ?? candidates[0] ?? null;
  if (!chosen || typeof chosen.focus !== "function") return false;
  if (targetDoc.activeElement === chosen) return true;
  chosen.focus({ preventScroll: true });
  return true;
}

// ---------- LP-0795 & LP-0800: 手机端整页历史路由状态机（防重入、depth 退栈/前进、剥离 returnToParent 与焦点恢复判定） ----------

export type MobileReaderHistoryRouteKey = "elvesTools" | "elvesFiles" | "elvesTaskView" | "elvesSubagentsView" | "elvesSideCreation";

const MOBILE_HISTORY_ROUTE_KEYS: ReadonlyArray<MobileReaderHistoryRouteKey> = [
  "elvesTools",
  "elvesFiles",
  "elvesTaskView",
  "elvesSubagentsView",
  "elvesSideCreation",
];

/** 按 6072e9be6 恢复（LP-0795 / LP-0800）：映射移动端整页类型到对应的互斥 history.state 路由键。 */
export function resolveMobileReaderRouteKey(tabKind?: string | null): MobileReaderHistoryRouteKey {
  if (tabKind === "subagents" || tabKind === "subagent") return "elvesSubagentsView";
  if (tabKind === "records" || tabKind === "task") return "elvesTaskView";
  if (tabKind === "files" || tabKind === "file" || tabKind === "html-preview") return "elvesFiles";
  if (tabKind === "side-creation") return "elvesSideCreation";
  return "elvesTools";
}

function clearOtherMobileRouteKeys(state: unknown, except: MobileReaderHistoryRouteKey | null = null): Record<string, unknown> {
  const next: Record<string, unknown> = state && typeof state === "object" ? { ...(state as Record<string, unknown>) } : {};
  for (const key of MOBILE_HISTORY_ROUTE_KEYS) {
    if (key !== except) delete next[key];
  }
  return next;
}

function stripReturnToParentFromState(state: Record<string, unknown>): Record<string, unknown> {
  const related = state.elvesRelatedSession;
  if (related && typeof related === "object") {
    const { returnToParent: _drop, ...rest } = related as Record<string, unknown>;
    state.elvesRelatedSession = rest;
  }
  return state;
}

export interface MobileReaderRouteItemPayload {
  readonly kind: string;
  readonly tabId?: string;
  readonly taskId?: string;
  readonly threadId?: string;
  readonly path?: string;
  readonly title?: string;
}

export interface MobileReaderRelatedSubagentState {
  readonly kind?: string;
  readonly threadId?: string;
  readonly openedFromThreadId?: string;
  readonly parentThreadId?: string;
}

export interface MobileReaderHistoryLike {
  readonly state: Record<string, unknown> | null;
  pushState: (data: unknown, unused: string, url?: string | URL | null) => void;
  replaceState: (data: unknown, unused: string, url?: string | URL | null) => void;
  back: () => void;
}

export interface MobileReaderHistoryControllerOptions {
  readonly routeKey: MobileReaderHistoryRouteKey;
  readonly owner?: string;
  readonly parentThreadId?: string;
  readonly history: MobileReaderHistoryLike;
  readonly getHref?: () => string;
  readonly getHashThreadId?: () => string;
  readonly getCurrentDepth: () => number;
  readonly isSuspended?: () => boolean;
  readonly canResume?: () => boolean;
  readonly hasTopOverlay?: () => boolean;
  readonly hasMediaLightbox?: () => boolean;
  readonly closeMediaLightbox?: () => void;
  readonly onBackPendingChange?: (pending: boolean) => void;
  readonly onPopToDepth: (targetDepth: number, options: { readonly restoreFocus: boolean }) => void;
  readonly onForwardToItem?: (item: MobileReaderRouteItemPayload) => void;
  readonly onForwardToRelatedSubagent?: (related: MobileReaderRelatedSubagentState) => void;
  readonly onResumeSubagentList?: () => void;
  readonly isRelatedSubagentActive?: (threadId: string) => boolean;
}

export interface MobileReaderHistoryController {
  readonly owner: string;
  readonly routeKey: MobileReaderHistoryRouteKey;
  readonly isBackPending: () => boolean;
  readonly syncDepth: (depth: number, item?: MobileReaderRouteItemPayload | null) => void;
  readonly requestBack: () => void;
  readonly handlePopState: (event: { readonly state?: Record<string, unknown> | null }) => void;
  readonly handleNativeBack: (event: { readonly defaultPrevented?: boolean; preventDefault: () => void }) => void;
  readonly clearRoute: () => void;
  readonly dispose: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0795 / LP-0800）：旧位置 assets/harness/subagent-views.js:863-956 与 task-views.js:906-1097，
 * 统一实现移动端整页 history.pushState / history.back 同步、backPending 防连点锁、popstate 按 depth 退栈/前进/窄转宽清理与 clearOwnedMobileHistoryRoute 剥离 returnToParent。
 */
export function createMobileReaderHistoryController(options: MobileReaderHistoryControllerOptions): MobileReaderHistoryController {
  const owner = options.owner || globalThis.crypto?.randomUUID?.() || `mobile-reader-${Math.random().toString(36).slice(2)}`;
  const routeKey = options.routeKey;
  const parentThreadId = options.parentThreadId ?? "";
  let pushedDepth = 0;
  let backPending = false;
  let disposed = false;
  const handledPopEvents = new WeakSet<object>();

  const setBackPending = (next: boolean) => {
    if (backPending === next) return;
    backPending = next;
    options.onBackPendingChange?.(next);
  };

  const getCurrentOwnedRoute = (): { owner?: unknown; depth?: unknown; parentThreadId?: unknown; item?: MobileReaderRouteItemPayload } | null => {
    const raw = options.history.state?.[routeKey];
    if (!raw || typeof raw !== "object") return null;
    const record = raw as { owner?: unknown; depth?: unknown; parentThreadId?: unknown; item?: MobileReaderRouteItemPayload };
    return record.owner === owner ? record : null;
  };

  const clearRoute = () => {
    const currentState = options.history.state;
    const record = currentState?.[routeKey] as { owner?: unknown } | undefined;
    if (record?.owner !== owner || !currentState) return;
    const nextState = stripReturnToParentFromState({ ...currentState });
    delete nextState[routeKey];
    const href = options.getHref?.();
    if (href) options.history.replaceState(nextState, "", href);
    else options.history.replaceState(nextState, "");
  };

  return {
    owner,
    routeKey,
    isBackPending: () => backPending,
    syncDepth(depth, item = null) {
      if (disposed) return;
      if (depth <= 0) {
        pushedDepth = 0;
        setBackPending(false);
        return;
      }
      while (pushedDepth < depth) {
        const nextDepth = pushedDepth + 1;
        const nextState = clearOtherMobileRouteKeys(options.history.state);
        const routeEntry: Record<string, unknown> = {
          owner,
          depth: nextDepth,
          ...(parentThreadId ? { parentThreadId } : {}),
          ...(item && nextDepth === depth ? { item } : {}),
        };
        nextState[routeKey] = routeEntry;
        const href = options.getHref?.();
        if (href) options.history.pushState(nextState, "", href);
        else options.history.pushState(nextState, "");
        pushedDepth = nextDepth;
      }
      if (pushedDepth > depth) {
        pushedDepth = depth;
      }
    },
    requestBack() {
      if (disposed || backPending || options.hasTopOverlay?.()) return;
      if (options.hasMediaLightbox?.()) {
        options.closeMediaLightbox?.();
        return;
      }
      const depth = options.getCurrentDepth();
      if (depth <= 0) return;
      if (getCurrentOwnedRoute()) {
        // 同步防重入锁：异步 popstate 未到达前阻止快速连点返回/连按 Esc 多次 history.back() 穿透主会话。
        setBackPending(true);
        options.history.back();
        return;
      }
      const nextDepth = Math.max(0, depth - 1);
      pushedDepth = nextDepth;
      options.onPopToDepth(nextDepth, { restoreFocus: nextDepth <= 0 });
    },
    handlePopState(event) {
      if (disposed) return;
      if (event && typeof event === "object") {
        if (handledPopEvents.has(event)) return;
        handledPopEvents.add(event);
      }
      if (options.hasMediaLightbox?.()) {
        options.closeMediaLightbox?.();
        return;
      }
      setBackPending(false);
      const currentDepth = options.getCurrentDepth();
      const targetRaw = event?.state?.[routeKey];
      const target =
        targetRaw && typeof targetRaw === "object"
          ? (targetRaw as { owner?: unknown; depth?: unknown; parentThreadId?: unknown; item?: MobileReaderRouteItemPayload })
          : null;

      if (target?.owner === owner && (!parentThreadId || !target.parentThreadId || target.parentThreadId === parentThreadId)) {
        if (options.canResume?.() === false) {
          pushedDepth = 0;
          clearRoute();
          options.onPopToDepth(0, { restoreFocus: false });
          return;
        }
        const targetDepth = Math.max(0, Number(target.depth) || 0);
        if (targetDepth > currentDepth) {
          if (target.item && options.onForwardToItem) {
            pushedDepth = targetDepth;
            options.onForwardToItem(target.item);
          } else {
            const nextState: Record<string, unknown> = { ...(options.history.state ?? {}) };
            nextState[routeKey] = { ...target, depth: currentDepth };
            const href = options.getHref?.();
            if (href) options.history.replaceState(nextState, "", href);
            else options.history.replaceState(nextState, "");
          }
          return;
        }
        if (targetDepth < currentDepth) {
          pushedDepth = targetDepth;
          options.onPopToDepth(targetDepth, { restoreFocus: targetDepth <= 0 });
          return;
        }
        if (options.isSuspended?.()) {
          options.onResumeSubagentList?.();
        }
        return;
      }

      if (routeKey === "elvesSubagentsView" && parentThreadId) {
        const related = event?.state?.elvesRelatedSession as MobileReaderRelatedSubagentState | undefined;
        const hashThreadId = options.getHashThreadId?.() ?? "";
        const relatedThreadId = typeof related?.threadId === "string" ? related.threadId.trim() : "";
        if (
          related?.kind === "subagent" &&
          relatedThreadId &&
          (!hashThreadId || hashThreadId === relatedThreadId) &&
          (related.openedFromThreadId === parentThreadId || related.parentThreadId === parentThreadId)
        ) {
          options.onForwardToRelatedSubagent?.(related);
          queueMicrotask(() => {
            if (disposed || !options.isSuspended?.()) return;
            if (options.isRelatedSubagentActive?.(relatedThreadId)) return;
            if (getCurrentOwnedRoute()) {
              options.onResumeSubagentList?.();
            } else {
              pushedDepth = 0;
              clearRoute();
              options.onPopToDepth(0, { restoreFocus: false });
            }
          });
          return;
        }
      }

      pushedDepth = 0;
      const wasSuspended = options.isSuspended?.() === true;
      options.onPopToDepth(0, { restoreFocus: !wasSuspended });
    },
    handleNativeBack(event) {
      if (disposed || backPending || event.defaultPrevented || options.hasTopOverlay?.()) return;
      if (options.hasMediaLightbox?.()) {
        event.preventDefault();
        options.closeMediaLightbox?.();
        return;
      }
      event.preventDefault();
      this.requestBack();
    },
    clearRoute,
    dispose() {
      if (disposed) return;
      disposed = true;
      pushedDepth = 0;
      setBackPending(false);
      clearRoute();
    },
  };
}

/** 阶段 3.7（A-06）：调度待挂载重型载荷令牌的次帧提交；含重型 Diff 时经独立宏任务预热补丁解析缓存后再进次帧 rAF。 */
export function scheduleStagedTokensCommit(params: {
  readonly tokensToCommit: ReadonlyArray<string>;
  readonly hasDiffPrewarm: boolean;
  readonly onPrewarmDiffs: () => void;
  readonly onCommit: (updater: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void;
}): () => void {
  const { tokensToCommit, hasDiffPrewarm, onPrewarmDiffs, onCommit } = params;
  let rafId: number | null = null;
  let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
  const commitTokens = () => {
    rafId = requestAnimationFrame(() => {
      rafId = null;
      onCommit(prev => {
        let changed = false;
        const next = new Set(prev);
        for (const token of tokensToCommit) {
          if (!next.has(token)) {
            next.add(token);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });
  };
  if (hasDiffPrewarm) {
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      onPrewarmDiffs();
      commitTokens();
    }, 0);
  } else {
    commitTokens();
  }
  return () => {
    if (prewarmTimer !== null) clearTimeout(prewarmTimer);
    if (rafId !== null) cancelAnimationFrame(rafId);
  };
}

export interface ReaderTabBarHandlerStoreLike<TLauncher = never> {
  getState: () => {
    selectTab: (tabId: string, scopeKey?: string) => void;
    closeTab: (tabId: string, scopeKey?: string) => void;
    closeOtherTabs: (tabId: string, scopeKey?: string) => void;
    closeTabsToLeft: (tabId: string, scopeKey?: string) => void;
    closeTabsToRight: (tabId: string, scopeKey?: string) => void;
    closeAllTabs: (scopeKey?: string) => void;
    setPanelOpen: (open: boolean, scopeKey?: string) => void;
    setTabBarScrollLeft: (scrollLeft: number, scopeKey?: string) => void;
    openTab: (input: { kind: "launcher"; launcherData?: TLauncher | null }, scopeKey?: string) => unknown;
  };
}

/** 构造稳定引用的 ReaderTabBar 事件处理器集合，配合 ReaderTabBar memo 防止推栏滑入期载荷更新重算标签栏。 */
export function createReaderTabBarHandlers<TLauncher>(params: {
  readonly activeScopeKey: string | null;
  readonly store: ReaderTabBarHandlerStoreLike<TLauncher>;
  readonly runTabBarClose: (scopeKey: string, action: () => void) => void;
  readonly showLauncherButton: boolean;
  readonly launcherCapabilities?: TLauncher | null;
}) {
  const { activeScopeKey, store, runTabBarClose, showLauncherButton, launcherCapabilities } = params;
  return {
    onSelectTab: (tabId: string) => {
      if (activeScopeKey) store.getState().selectTab(tabId, activeScopeKey);
    },
    onCloseTab: (tabId: string) => {
      if (activeScopeKey) runTabBarClose(activeScopeKey, () => store.getState().closeTab(tabId, activeScopeKey));
    },
    onCloseOtherTabs: (tabId: string) => {
      if (activeScopeKey) runTabBarClose(activeScopeKey, () => store.getState().closeOtherTabs(tabId, activeScopeKey));
    },
    onCloseTabsToLeft: (tabId: string) => {
      if (activeScopeKey) runTabBarClose(activeScopeKey, () => store.getState().closeTabsToLeft(tabId, activeScopeKey));
    },
    onCloseTabsToRight: (tabId: string) => {
      if (activeScopeKey) runTabBarClose(activeScopeKey, () => store.getState().closeTabsToRight(tabId, activeScopeKey));
    },
    onCloseAllTabs: () => {
      if (activeScopeKey) runTabBarClose(activeScopeKey, () => store.getState().closeAllTabs(activeScopeKey));
    },
    onHidePanel: () => {
      if (activeScopeKey) store.getState().setPanelOpen(false, activeScopeKey);
    },
    onScrollLeftChange: (scrollLeft: number) => {
      if (activeScopeKey) store.getState().setTabBarScrollLeft(scrollLeft, activeScopeKey);
    },
    onOpenLauncher:
      showLauncherButton && activeScopeKey
        ? () => store.getState().openTab({ kind: "launcher", launcherData: launcherCapabilities ?? null }, activeScopeKey)
        : undefined,
  };
}
