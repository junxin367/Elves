import { formatByteSize } from "../../../../../assets/harness/format.js";
import {
  HTML_PREVIEW_MAX_BYTES,
  READER_DEFAULT_WIDTH,
  READER_PANEL_WIDTH_STORAGE_KEY,
  buildTabDedupeKey,
  clampReaderWidth,
  deriveTabTitle,
  displayWorkspaceName,
  displayWorkspacePath,
  isHtmlFilePath,
  isHtmlPreviewTab,
  isMarkdownFilePath,
  isValidReaderThreadId,
  normalizeReaderPath,
  normalizeScopeKey,
  resolveFilePreviewKind,
  sanitizeOptionalId,
} from "./readerModels";
import type {
  OpenReaderTabInput,
  OpenReaderTabResult,
  ReaderFileContent,
  ReaderFileEntry,
  ReaderFileViewMode,
  ReaderHtmlPreviewContent,
  ReaderSessionState,
  ReaderSideSessionData,
  ReaderStoreState,
  ReaderTab,
  ReaderTabKind,
  ScopedRequestToken,
} from "./readerTypes";

export { extractLeaseDescriptor, revokeHtmlLeasesFromTabs } from "./htmlPreviewModels";

/*
 * ReaderStore 纯辅助原语与内部登记表：
 * - createScopedRequestRegistry：按 (scopeKey, authEpoch, scopeGeneration, tabId) 严格绑定在途 AbortController；
 * - upsertSessionTab：按 dedupeKey 复用/新增全 10 类标签并支持 launcher 原位替换；
 * - computeCloseTabsOutcome：单关与批量关结果计算；
 * - revokeHtmlLeasesFromTabs：HTML 预览租约安全去重撤销；
 * - widthStorage 持久化读写。
 */

export function sanitizeNonNegativeNumber(value: number | undefined, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.round(value * 100) / 100;
}

// 按 6072e9be6 恢复（LP-0764）：旧位置 assets/harness/session-files.js:1836-1840，记录用户在文件页手动切换的预览/源码偏好，避免被行号临时源码覆盖。
const manualViewModePreferences = new Map<string, ReaderFileViewMode>();

export function markTabManualViewModePreference(tabId: string, mode: ReaderFileViewMode): void {
  if (!tabId) return;
  manualViewModePreferences.set(tabId, mode);
}

export function consumeTabManualViewModePreference(tabId: string): ReaderFileViewMode | null {
  const mode = manualViewModePreferences.get(tabId) ?? null;
  if (mode !== null) manualViewModePreferences.delete(tabId);
  return mode;
}

export function sanitizeLineNumber(line: number | null | undefined): number | null {
  if (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1) return null;
  return line;
}

export function createEmptySessionState(scopeKey: string, defaultWidth: number): ReaderSessionState {
  return {
    scopeKey,
    open: false,
    width: clampReaderWidth(defaultWidth),
    tabs: [],
    activeTabId: null,
    tabBarScrollLeft: 0,
  };
}

interface InternalInFlightRequest {
  readonly requestId: number;
  readonly scopeKey: string;
  readonly authEpoch: number;
  readonly scopeGeneration: number;
  readonly tabId: string | null;
  readonly controller: AbortController;
}

export function createScopedRequestRegistry() {
  let requestSeq = 0;
  const scopeGenerations = new Map<string, number>();
  const inFlightRequests = new Map<number, InternalInFlightRequest>();

  const ensureScopeGeneration = (scopeKey: string): number => {
    let gen = scopeGenerations.get(scopeKey);
    if (gen === undefined) {
      gen = 1;
      scopeGenerations.set(scopeKey, gen);
    }
    return gen;
  };

  const createRejectedToken = (scopeKey: string, authEpoch: number, scopeGeneration: number, tabId: string | null, reason: string): ScopedRequestToken => {
    const requestId = ++requestSeq;
    const controller = new AbortController();
    controller.abort(new DOMException(reason, "AbortError"));
    return {
      requestId,
      scopeKey,
      authEpoch,
      scopeGeneration,
      tabId,
      controller,
      signal: controller.signal,
      dispose: () => {},
    };
  };

  const abortMatching = (predicate: (entry: InternalInFlightRequest) => boolean, reason: string): number => {
    const toAbort: InternalInFlightRequest[] = [];
    for (const entry of inFlightRequests.values()) {
      if (predicate(entry)) toAbort.push(entry);
    }
    for (const entry of toAbort) {
      inFlightRequests.delete(entry.requestId);
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new DOMException(reason, "AbortError"));
      }
    }
    return toAbort.length;
  };

  const begin = (
    rawScopeKey: string,
    explicitAuthEpoch: number | undefined,
    tabId: string | null,
    state: Pick<ReaderStoreState, "authEpoch" | "sessions">,
  ): ScopedRequestToken => {
    const scopeKey = normalizeScopeKey(rawScopeKey);
    const boundAuthEpoch = explicitAuthEpoch ?? state.authEpoch;

    // 严禁借用当前活动会话身份：调用方必须明确提供合法 scopeKey 且匹配当前 authEpoch
    if (!scopeKey) {
      return createRejectedToken("", boundAuthEpoch, 0, tabId, "reader-empty-scope");
    }
    const scopeGeneration = ensureScopeGeneration(scopeKey);
    if (boundAuthEpoch !== state.authEpoch) {
      return createRejectedToken(scopeKey, boundAuthEpoch, scopeGeneration, tabId, "reader-stale-auth-epoch");
    }
    if (tabId) {
      const session = state.sessions[scopeKey];
      if (!session || !session.tabs.some(tab => tab.id === tabId)) {
        return createRejectedToken(scopeKey, boundAuthEpoch, scopeGeneration, tabId, "reader-missing-tab");
      }
    }

    const requestId = ++requestSeq;
    const controller = new AbortController();
    inFlightRequests.set(requestId, {
      requestId,
      scopeKey,
      authEpoch: boundAuthEpoch,
      scopeGeneration,
      tabId,
      controller,
    });

    const dispose = () => {
      inFlightRequests.delete(requestId);
    };
    controller.signal.addEventListener("abort", dispose, { once: true });

    return {
      requestId,
      scopeKey,
      authEpoch: boundAuthEpoch,
      scopeGeneration,
      tabId,
      controller,
      signal: controller.signal,
      dispose,
    };
  };

  const isValid = (token: ScopedRequestToken | null | undefined, state: Pick<ReaderStoreState, "authEpoch" | "sessions">): boolean => {
    if (!token || token.signal.aborted) return false;
    if (token.authEpoch !== state.authEpoch || !token.scopeKey) return false;
    const currentGen = scopeGenerations.get(token.scopeKey);
    if (currentGen === undefined || currentGen !== token.scopeGeneration) return false;
    if (token.tabId) {
      const session = state.sessions[token.scopeKey];
      if (!session || !session.tabs.some(tab => tab.id === token.tabId)) return false;
    }
    return true;
  };

  const bumpScope = (scopeKey: string) => {
    scopeGenerations.set(scopeKey, (scopeGenerations.get(scopeKey) ?? 0) + 1);
  };

  const clearAll = (reason: string): number => {
    scopeGenerations.clear();
    return abortMatching(() => true, reason);
  };

  return {
    ensureScopeGeneration,
    begin,
    isValid,
    abortMatching,
    bumpScope,
    clearAll,
    getInFlightCount: () => inFlightRequests.size,
  };
}

function isPathBearingKind(kind: ReaderTabKind): boolean {
  return kind === "file" || kind === "diff" || kind === "html-preview";
}

function hasInitialTabData(input: OpenReaderTabInput, effectiveKind: ReaderTabKind, effectiveViewMode: ReaderFileViewMode): boolean {
  switch (effectiveKind) {
    case "files":
      return input.filesData !== undefined;
    case "changes":
      return input.changesData !== undefined;
    case "file":
      if (effectiveViewMode === "preview" && (input.kind === "html-preview" || isHtmlFilePath(input.path ?? ""))) {
        return input.htmlPreviewData !== undefined && input.htmlPreviewData !== null;
      }
      return input.fileData !== undefined && input.fileData !== null;
    case "diff":
      return input.diffData !== undefined && input.diffData !== null;
    case "html-preview":
      return input.htmlPreviewData !== undefined && input.htmlPreviewData !== null;
    case "side":
      return input.sideSessionData !== undefined && input.sideSessionData !== null;
    case "side-creation":
      return true;
    case "subagent":
      return input.subagentData !== undefined && input.subagentData !== null;
    case "subagents":
      return input.subagentsData !== undefined && input.subagentsData !== null;
    case "records":
      return input.taskRecordsData !== undefined && input.taskRecordsData !== null;
    case "task":
      return input.taskDetailData !== undefined && input.taskDetailData !== null;
    case "launcher":
      return true;
  }
}

export function upsertSessionTab(
  existingSession: ReaderSessionState,
  input: OpenReaderTabInput,
  scopeKey: string,
  now: number,
  allocateTabId: () => string,
  allocateLauncherNonce: () => number,
): {
  nextSession: ReaderSessionState;
  result: OpenReaderTabResult;
  replacedHtmlPreview: ReaderHtmlPreviewContent | null;
  removedLauncherId: string | null;
} | null {
  // 用户要求（2026-12-20）：HTML 预览与源码统一在同一个 file 标签内原地切换；
  // 任何传入 kind: "html-preview" 的调用一律归一化为 kind: "file" + 显式预览模式，杜绝同路径出现两个标签页。
  const requestedHtmlPreview = input.kind === "html-preview";
  const effectiveKind: ReaderTabKind = requestedHtmlPreview ? "file" : input.kind;
  const effectiveViewModeInput: ReaderFileViewMode | undefined = input.viewMode ?? (requestedHtmlPreview ? "preview" : undefined);
  const effectivePreferredSourceInput: boolean | null | undefined =
    input.preferredSourceMode !== undefined ? input.preferredSourceMode : requestedHtmlPreview ? false : undefined;
  const effectiveDefaultViewModeInput: ReaderFileViewMode | undefined = input.defaultViewMode ?? (requestedHtmlPreview ? "preview" : undefined);

  // 从正文打开子目录时，静默复核仍读该目录，不能跳回工作区根。
  const normalizedPath = isPathBearingKind(effectiveKind) || effectiveKind === "files" ? normalizeReaderPath(input.path) : "";
  // 越界路径（如 ../outside）或空白目标一律拒绝创建文件/变更/HTML 预览标签
  if (isPathBearingKind(effectiveKind) && !normalizedPath) {
    return null;
  }
  const normalizedRepo = effectiveKind === "diff" ? normalizeReaderPath(input.repository) || undefined : undefined;
  const normalizedSection = effectiveKind === "diff" ? String(input.section ?? "unstaged").trim() || "unstaged" : undefined;
  const sourceThreadId = sanitizeOptionalId(input.sourceThreadId);
  const sourceProjectId = sanitizeOptionalId(input.sourceProjectId);
  const threadId =
    effectiveKind === "side" || effectiveKind === "subagent"
      ? sanitizeOptionalId(input.threadId ?? input.sideSessionData?.threadId ?? input.subagentData?.threadId)
      : undefined;
  if (effectiveKind === "side" || effectiveKind === "subagent") {
    if (!threadId || !isValidReaderThreadId(threadId)) return null;
    // 禁止把当前主会话自身 ID 打开为右侧侧边/子智能体标签，避免同会话循环自套
    if (scopeKey === `thread:${threadId}`) return null;
  }
  const requestId =
    effectiveKind === "side-creation" ? (sanitizeOptionalId(input.requestId ?? input.sideCreationData?.requestId) ?? `side-req-${now}`) : undefined;
  const taskId = effectiveKind === "task" ? sanitizeOptionalId(input.taskId ?? input.taskDetailData?.id) : undefined;
  const launcherNonce = effectiveKind === "launcher" ? (input.launcherNonce ?? allocateLauncherNonce()) : undefined;

  const dedupeKey = buildTabDedupeKey({
    kind: effectiveKind,
    scopeKey,
    path: normalizedPath,
    repository: normalizedRepo,
    section: normalizedSection,
    sourceThreadId,
    sourceProjectId,
    threadId,
    requestId,
    taskId,
    launcherNonce,
  });

  const shouldActivate = input.activate !== false;
  const shouldAutoOpen = input.autoOpen !== false;
  const existingIndex = existingSession.tabs.findIndex(tab => tab.dedupeKey === dedupeKey);
  const replaceIdx = input.replaceTabId ? existingSession.tabs.findIndex(tab => tab.id === input.replaceTabId && tab.kind === "launcher") : -1;

  if (existingIndex >= 0) {
    const prevTab = existingSession.tabs[existingIndex] as ReaderTab;
    const nextLine = input.line !== undefined ? sanitizeLineNumber(input.line) : requestedHtmlPreview ? null : prevTab.line;
    // OPT-018：标签页/独立预览窗打开 Markdown（以及本机桌面端 HTML）默认以预览模式展示；仅显式正整数行号或用户手动切换偏好才进入源码。（LP-0764 按 6072e9be6 恢复）
    let effectivePreferred: boolean | null = prevTab.preferredSourceMode ?? null;
    let nextViewMode: ReaderFileViewMode;
    let nextPreviewScrollTop = prevTab.previewScrollTop ?? 0;
    let nextScrollTop = prevTab.scrollTop;
    const nextDefaultViewMode = effectiveDefaultViewModeInput ?? prevTab.defaultViewMode;
    if (effectiveKind === "file") {
      const manualPref = consumeTabManualViewModePreference(prevTab.id);
      if (manualPref !== null) {
        effectivePreferred = manualPref === "source";
      }
      if (effectivePreferredSourceInput !== undefined) {
        effectivePreferred = effectivePreferredSourceInput;
      } else if (effectiveViewModeInput !== undefined) {
        effectivePreferred = effectiveViewModeInput === "source";
      } else if (manualPref === null && prevTab.computedViewMode !== undefined && prevTab.viewMode !== prevTab.computedViewMode) {
        effectivePreferred = prevTab.viewMode === "source";
      }
      const effectivePath = prevTab.fileData?.path || normalizedPath;
      nextViewMode =
        effectiveViewModeInput !== undefined
          ? effectiveViewModeInput
          : nextLine !== null
            ? "source"
            : effectivePreferred !== null
              ? effectivePreferred
                ? "source"
                : "preview"
              : nextDefaultViewMode === "preview" && isHtmlFilePath(effectivePath)
                ? "preview"
                : isMarkdownFilePath(effectivePath)
                  ? "preview"
                  : "source";
      if (prevTab.viewMode === "preview" && nextLine !== null && nextViewMode === "source") {
        nextPreviewScrollTop = prevTab.scrollTop;
      } else if (prevTab.line !== null && prevTab.viewMode === "source" && nextLine === null && nextViewMode === "preview") {
        nextScrollTop = prevTab.previewScrollTop ?? 0;
      }
    } else {
      nextViewMode = effectiveViewModeInput !== undefined ? effectiveViewModeInput : prevTab.viewMode;
    }

    const wasHtmlPreview = isHtmlPreviewTab(prevTab);
    const willBeHtmlPreview = effectiveKind === "file" && nextViewMode === "preview" && isHtmlFilePath(prevTab.fileData?.path || normalizedPath);
    const leavingHtmlPreview = wasHtmlPreview && !willBeHtmlPreview;
    const enteringHtmlPreview = !wasHtmlPreview && willBeHtmlPreview;

    const nextFileData = input.fileData !== undefined ? input.fileData : prevTab.fileData;
    const nextHtmlPreviewData = leavingHtmlPreview
      ? null
      : input.htmlPreviewData !== undefined
        ? input.htmlPreviewData
        : enteringHtmlPreview
          ? null
          : prevTab.htmlPreviewData;

    const prevLease = prevTab.htmlPreviewData?.leaseId?.trim();
    const nextLease = nextHtmlPreviewData?.leaseId?.trim();
    const replacedHtmlPreview =
      prevTab.htmlPreviewData && (leavingHtmlPreview || (input.htmlPreviewData !== undefined && prevLease && prevLease !== nextLease))
        ? prevTab.htmlPreviewData
        : null;

    // 同一 HTML 标签在预览 ↔ 源码间切换时，若目标模式尚未缓存对应数据，自动重置为 idle 触发加载，避免显示空白或残留另一模式的错误态。
    let nextLoadState = input.loadState ?? prevTab.loadState;
    let nextErrorMessage = input.errorMessage !== undefined ? input.errorMessage : prevTab.errorMessage;
    if (input.loadState === undefined) {
      if (leavingHtmlPreview) {
        nextLoadState = nextFileData ? "ready" : "idle";
        if (input.errorMessage === undefined) nextErrorMessage = null;
      } else if (enteringHtmlPreview) {
        nextLoadState = nextHtmlPreviewData ? "ready" : "idle";
        if (input.errorMessage === undefined) nextErrorMessage = null;
      }
    }

    const updatedTab: ReaderTab = {
      ...prevTab,
      kind: effectiveKind,
      ...(effectiveKind === "files" && input.path !== undefined ? { path: normalizedPath } : {}),
      title: effectiveKind === "task" ? "任务详情" : input.title !== undefined ? deriveTabTitle(effectiveKind, normalizedPath, input.title) : prevTab.title,
      line: nextLine,
      scrollTop: nextScrollTop,
      viewMode: nextViewMode,
      defaultViewMode: nextDefaultViewMode,
      preferredSourceMode: effectivePreferred,
      computedViewMode: nextViewMode,
      previewScrollTop: nextPreviewScrollTop,
      wrapLines: input.wrapLines ?? prevTab.wrapLines,
      showLineNumbers: input.showLineNumbers ?? prevTab.showLineNumbers,
      spreadsheetLayout: input.spreadsheetLayout ?? prevTab.spreadsheetLayout,
      filterQuery: input.filterQuery ?? prevTab.filterQuery,
      expandedDirs: input.expandedDirs ?? prevTab.expandedDirs,
      loadState: nextLoadState,
      errorMessage: nextErrorMessage,
      filesData: input.filesData !== undefined ? input.filesData : prevTab.filesData,
      changesData: input.changesData !== undefined ? input.changesData : prevTab.changesData,
      changesMeta: input.changesMeta !== undefined ? input.changesMeta : prevTab.changesMeta,
      fileData: nextFileData,
      diffData: input.diffData !== undefined ? input.diffData : prevTab.diffData,
      htmlPreviewData: nextHtmlPreviewData,
      sideSessionData: input.sideSessionData !== undefined ? input.sideSessionData : prevTab.sideSessionData,
      sideCreationData: input.sideCreationData !== undefined ? input.sideCreationData : prevTab.sideCreationData,
      subagentData: input.subagentData !== undefined ? input.subagentData : prevTab.subagentData,
      subagentsData: input.subagentsData !== undefined ? input.subagentsData : prevTab.subagentsData,
      taskRecordsData: input.taskRecordsData !== undefined ? input.taskRecordsData : prevTab.taskRecordsData,
      taskDetailData: input.taskDetailData !== undefined ? input.taskDetailData : prevTab.taskDetailData,
      launcherData: input.launcherData !== undefined ? input.launcherData : prevTab.launcherData,
      lastActiveAt: shouldActivate ? now : prevTab.lastActiveAt,
    };

    let nextTabs = existingSession.tabs.slice();
    nextTabs[existingIndex] = updatedTab;
    let removedLauncherId: string | null = null;
    if (replaceIdx >= 0 && existingSession.tabs[replaceIdx]?.id !== updatedTab.id) {
      removedLauncherId = existingSession.tabs[replaceIdx]?.id ?? null;
      nextTabs = nextTabs.filter(t => t.id !== removedLauncherId);
    }

    return {
      nextSession: {
        ...existingSession,
        open: shouldAutoOpen ? true : existingSession.open,
        tabs: nextTabs,
        activeTabId: shouldActivate ? updatedTab.id : existingSession.activeTabId,
      },
      result: { tab: updatedTab, reused: true },
      replacedHtmlPreview,
      removedLauncherId,
    };
  }

  const sanitizedLine = sanitizeLineNumber(input.line);
  // OPT-018：标签页/独立预览窗打开 Markdown（以及本机桌面端 HTML）默认以预览模式展示；仅显式正整数行号或用户手动切换偏好才进入源码。（LP-0764 按 6072e9be6 恢复）
  const initialPreferredSourceMode: boolean | null =
    effectivePreferredSourceInput !== undefined
      ? effectivePreferredSourceInput
      : effectiveViewModeInput !== undefined
        ? effectiveViewModeInput === "source"
        : null;
  const defaultViewMode: ReaderFileViewMode =
    effectiveViewModeInput ??
    (effectiveKind === "file"
      ? sanitizedLine !== null
        ? "source"
        : initialPreferredSourceMode !== null
          ? initialPreferredSourceMode
            ? "source"
            : "preview"
          : effectiveDefaultViewModeInput === "preview" && isHtmlFilePath(normalizedPath)
            ? "preview"
            : isMarkdownFilePath(normalizedPath)
              ? "preview"
              : "source"
      : "source");

  // 用户要求 PC 只在外层标签显示“任务详情”，原生长名称保留在详情和标签提示，不挤压关闭按钮；
  // 原“任务记录”统一改名为“后台任务”，并新增“子智能体”列表标签页。
  const resolvedTitle =
    effectiveKind === "task"
      ? "任务详情"
      : deriveTabTitle(effectiveKind, normalizedPath, input.title ?? input.sideSessionData?.title ?? input.subagentData?.name);

  const newTab: ReaderTab = {
    id: allocateTabId(),
    kind: effectiveKind,
    scopeKey,
    dedupeKey,
    title: resolvedTitle,
    path: normalizedPath,
    ...(sourceThreadId ? { sourceThreadId } : {}),
    ...(sourceProjectId ? { sourceProjectId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(requestId ? { requestId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(launcherNonce !== undefined ? { launcherNonce } : {}),
    repository: normalizedRepo,
    section: normalizedSection,
    line: sanitizedLine,
    scrollTop: 0,
    viewMode: defaultViewMode,
    defaultViewMode: effectiveDefaultViewModeInput,
    preferredSourceMode: initialPreferredSourceMode,
    computedViewMode: defaultViewMode,
    previewScrollTop: 0,
    wrapLines: input.wrapLines ?? false,
    showLineNumbers: input.showLineNumbers ?? true,
    spreadsheetLayout: input.spreadsheetLayout ?? "compact",
    filterQuery: input.filterQuery ?? "",
    expandedDirs: input.expandedDirs ?? [],
    loadState: input.loadState ?? (hasInitialTabData(input, effectiveKind, defaultViewMode) ? "ready" : "idle"),
    errorMessage: input.errorMessage ?? null,
    filesData: input.filesData,
    changesData: input.changesData,
    changesMeta: input.changesMeta ?? null,
    fileData: input.fileData ?? null,
    diffData: input.diffData ?? null,
    htmlPreviewData: input.htmlPreviewData ?? null,
    sideSessionData: input.sideSessionData ?? (threadId && effectiveKind === "side" ? { threadId, title: resolvedTitle } : null),
    sideCreationData: input.sideCreationData ?? (requestId && effectiveKind === "side-creation" ? { requestId } : null),
    subagentData: input.subagentData ?? (threadId && effectiveKind === "subagent" ? { threadId, name: resolvedTitle } : null),
    subagentsData: input.subagentsData ?? null,
    taskRecordsData: input.taskRecordsData ?? null,
    taskDetailData: input.taskDetailData ?? null,
    launcherData: input.launcherData ?? null,
    createdAt: now,
    lastActiveAt: now,
  };

  let nextTabs: ReaderTab[];
  let removedLauncherId: string | null = null;
  if (replaceIdx >= 0) {
    removedLauncherId = existingSession.tabs[replaceIdx]?.id ?? null;
    nextTabs = existingSession.tabs.slice();
    nextTabs.splice(replaceIdx, 1, newTab);
  } else {
    nextTabs = [...existingSession.tabs, newTab];
  }

  return {
    nextSession: {
      ...existingSession,
      open: shouldAutoOpen ? true : existingSession.open,
      tabs: nextTabs,
      activeTabId: shouldActivate ? newTab.id : (existingSession.activeTabId ?? newTab.id),
    },
    result: { tab: newTab, reused: false },
    replacedHtmlPreview: null,
    removedLauncherId,
  };
}

export type CloseTabMode = "single" | "others" | "right" | "left";

export function computeCloseTabsOutcome(
  session: ReaderSessionState,
  tabId: string,
  mode: CloseTabMode,
): { nextTabs: ReadonlyArray<ReaderTab>; nextActiveId: string | null; removedTabs: ReadonlyArray<ReaderTab>; removedTabIds: ReadonlySet<string> } | null {
  const idx = session.tabs.findIndex(tab => tab.id === tabId);
  if (idx < 0) return null;

  if (mode === "single") {
    const target = session.tabs[idx];
    if (!target) return null;
    const nextTabs = session.tabs.filter(tab => tab.id !== tabId);
    let nextActiveId = session.activeTabId;
    if (session.activeTabId === tabId) {
      const neighbor = nextTabs[idx] ?? nextTabs[idx - 1] ?? null;
      nextActiveId = neighbor ? neighbor.id : null;
    }
    return { nextTabs, nextActiveId, removedTabs: [target], removedTabIds: new Set([tabId]) };
  }

  if (mode === "others") {
    const keep = session.tabs[idx];
    if (!keep) return null;
    const removedTabs = session.tabs.filter(tab => tab.id !== tabId);
    if (removedTabs.length === 0) return null;
    return { nextTabs: [keep], nextActiveId: keep.id, removedTabs, removedTabIds: new Set(removedTabs.map(t => t.id)) };
  }

  if (mode === "right") {
    if (idx === session.tabs.length - 1) return null;
    const nextTabs = session.tabs.slice(0, idx + 1);
    const removedTabs = session.tabs.slice(idx + 1);
    const activeAlive = session.activeTabId !== null && nextTabs.some(tab => tab.id === session.activeTabId);
    return { nextTabs, nextActiveId: activeAlive ? session.activeTabId : tabId, removedTabs, removedTabIds: new Set(removedTabs.map(t => t.id)) };
  }

  if (idx <= 0) return null;
  const nextTabs = session.tabs.slice(idx);
  const removedTabs = session.tabs.slice(0, idx);
  const activeAlive = session.activeTabId !== null && nextTabs.some(tab => tab.id === session.activeTabId);
  return { nextTabs, nextActiveId: activeAlive ? session.activeTabId : tabId, removedTabs, removedTabIds: new Set(removedTabs.map(t => t.id)) };
}

export interface ReaderWidthStorageLike {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
}

export function resolveWidthStorage(customStorage?: ReaderWidthStorageLike | null): ReaderWidthStorageLike | null {
  if (customStorage !== undefined) return customStorage;
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function readStoredPreferredWidth(storage: ReaderWidthStorageLike | null): number {
  if (!storage) return READER_DEFAULT_WIDTH;
  try {
    const raw = storage.getItem(READER_PANEL_WIDTH_STORAGE_KEY);
    if (!raw) return READER_DEFAULT_WIDTH;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampReaderWidth(parsed) : READER_DEFAULT_WIDTH;
  } catch {
    return READER_DEFAULT_WIDTH;
  }
}

export function writeStoredPreferredWidth(storage: ReaderWidthStorageLike | null, width: number): void {
  if (!storage) return;
  try {
    storage.setItem(READER_PANEL_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // 忽略无痕/受限环境配额异常
  }
}

// 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:2004，计算目录直接预览的父目录路径。
export function getParentDirectoryPath(rawPath: string | null | undefined): string {
  const normalized = String(rawPath ?? "")
    .replaceAll("\\", "/")
    .replace(/\/+$/u, "");
  if (!normalized || normalized === "/") return "";
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return "";
  return normalized.slice(0, idx);
}

// 按 6072e9be6 恢复（LP-0765）：旧位置 assets/harness/session-files.js:1997-2000，按响应真实根目录解析目录条目目标路径。
export function resolveDirectoryPreviewTarget(relativePath: string, root?: string): string {
  if (!root) return relativePath;
  return root.endsWith("/") || root.endsWith("\\") ? `${root}${relativePath}` : `${root}/${relativePath}`;
}

export function sortDirectoryPreviewEntries(entries: ReadonlyArray<ReaderFileEntry> | null | undefined): ReaderFileEntry[] {
  return [...(entries ?? [])].sort((a, b) =>
    a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }),
  );
}

// 按 6072e9be6 恢复（LP-0764）：旧位置 assets/harness/session-files.js:1864,1939，按后端规范路径推导文件详情页头与预览状态元数据。
export function deriveFileDetailViewMeta(tab: ReaderTab, fileData: ReaderFileContent | null | undefined, allowHtmlPreview: boolean) {
  const effectivePath = fileData?.path || tab.path;
  const previewKind = resolveFilePreviewKind(effectivePath, fileData);
  const isMarkdown = isMarkdownFilePath(effectivePath);
  const isHtml = allowHtmlPreview && isHtmlFilePath(effectivePath);
  const htmlSizeBytes = fileData?.totalBytes ?? fileData?.size ?? 0;
  const isOversizedHtml = isHtmlFilePath(effectivePath) && htmlSizeBytes > HTML_PREVIEW_MAX_BYTES;
  const isTextLike = previewKind === "text" || previewKind === "text-window" || previewKind === "markdown";
  const showMarkdownPreview = previewKind === "markdown" && tab.viewMode === "preview";
  const displayPath = displayWorkspacePath(tab.path || tab.title);
  const displayBaseName = displayWorkspaceName((tab.path || tab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || tab.title || "文件");
  const fileSizeBytes = typeof fileData?.totalBytes === "number" ? fileData.totalBytes : typeof fileData?.size === "number" ? fileData.size : null;
  const fileSizeLabel = fileSizeBytes !== null ? formatByteSize(fileSizeBytes) : "";
  return {
    effectivePath,
    previewKind,
    isMarkdown,
    isHtml,
    isOversizedHtml,
    isTextLike,
    showMarkdownPreview,
    displayPath,
    displayBaseName,
    fileSizeLabel,
  };
}

export interface PendingTextWindowScrollComp {
  readonly tabId: string;
  readonly prevScrollHeight: number;
  readonly prevScrollTop: number;
  readonly prevStart: number;
  readonly prevEnd: number;
  readonly direction: "prev" | "next";
}

export function computeTextWindowScrollCompensation(
  pending: PendingTextWindowScrollComp | null,
  tabId: string,
  curStart: number,
  curEnd: number,
  scrollHeight: number,
): { readonly consumed: boolean; readonly nextScrollTop: number | null } {
  if (!pending || pending.tabId !== tabId) return { consumed: false, nextScrollTop: null };
  if (curStart === pending.prevStart && curEnd === pending.prevEnd) return { consumed: false, nextScrollTop: null };
  if (curStart !== pending.prevStart) {
    const deltaHeight = scrollHeight - pending.prevScrollHeight;
    if (deltaHeight !== 0) {
      return { consumed: true, nextScrollTop: Math.max(0, pending.prevScrollTop + deltaHeight) };
    }
  }
  return { consumed: true, nextScrollTop: null };
}

export function computeTextWindowAutoLoadDirection(
  el: { readonly scrollHeight: number; readonly scrollTop: number; readonly clientHeight: number },
  windowNav: { readonly enabled: boolean; readonly canNext: boolean; readonly canPrev: boolean },
  thresholdPx: number,
): "prev" | "next" | null {
  if (!windowNav.enabled || el.scrollHeight <= el.clientHeight) return null;
  const remainingBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  if (remainingBottom <= thresholdPx && windowNav.canNext) return "next";
  if (el.scrollTop <= thresholdPx && windowNav.canPrev) return "prev";
  return null;
}

export function evaluateSecondLineCollapse(scrollTop: number, lastTop: number, thresholdPx: number): boolean | null {
  const delta = scrollTop - lastTop;
  if (delta >= thresholdPx) return true;
  if (delta <= -thresholdPx || scrollTop <= 4) return false;
  return null;
}

export function shouldAutoPositionTextWindowTail(
  visible: boolean,
  windowNav: { readonly canPrev: boolean; readonly canNext: boolean },
  tab: Pick<ReaderTab, "id" | "scrollTop" | "line">,
  el: { readonly scrollHeight: number; readonly clientHeight: number },
  positionedTabs: ReadonlySet<string>,
): boolean {
  return (
    visible && windowNav.canPrev && !windowNav.canNext && tab.scrollTop === 0 && !tab.line && !positionedTabs.has(tab.id) && el.scrollHeight > el.clientHeight
  );
}

export function advanceShortViewportAutofill(
  current: { readonly tabId: string; readonly count: number; readonly lastEnd: number },
  tabId: string,
  windowEnd: number,
  maxAutofills: number,
): { readonly tabId: string; readonly count: number; readonly lastEnd: number } | null {
  const base = current.tabId === tabId ? current : { tabId, count: 0, lastEnd: -1 };
  if (base.count >= maxAutofills || base.lastEnd === windowEnd) return null;
  return { tabId, count: base.count + 1, lastEnd: windowEnd };
}

export function createPendingWindowScrollComp(
  tabId: string,
  el: { readonly scrollHeight: number; readonly scrollTop: number } | null,
  windowNav: { readonly start: number; readonly end: number },
  direction: "prev" | "next",
): PendingTextWindowScrollComp | null {
  if (!el) return null;
  return {
    tabId,
    prevScrollHeight: el.scrollHeight,
    prevScrollTop: el.scrollTop,
    prevStart: windowNav.start,
    prevEnd: windowNav.end,
    direction,
  };
}

// 按 6072e9be6 恢复（LP-0268）：多仓库各仓库与分区折叠状态持久化（旧位置 assets/harness/session-tools/changes-protocol.js:76,206-217）。
const CHANGES_COLLAPSED_STORAGE_PREFIX = "elves_changes_collapsed:";
const changesCollapsedCache = new Map<string, Readonly<Record<string, boolean>>>();

export function buildChangesGroupKey(repository: string | undefined, section: string): string {
  const repo = normalizeReaderPath(repository);
  return repo ? JSON.stringify([repo, section]) : section;
}

function sanitizeChangesCollapsedMap(raw: unknown): Readonly<Record<string, boolean>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (count >= 768) break;
    if (k.length <= 32768 && v === true) {
      result[k] = true;
      count += 1;
    }
  }
  return result;
}

export function readChangesCollapsedState(scopeKey: string): Readonly<Record<string, boolean>> {
  const key = String(scopeKey || "").trim();
  if (!key) return {};
  const cached = changesCollapsedCache.get(key);
  if (cached) return cached;
  try {
    const raw = globalThis.localStorage?.getItem(`${CHANGES_COLLAPSED_STORAGE_PREFIX}${key}`);
    if (raw) {
      const parsed = sanitizeChangesCollapsedMap(JSON.parse(raw));
      changesCollapsedCache.set(key, parsed);
      return parsed;
    }
  } catch {
    return {};
  }
  return {};
}

export function writeChangesCollapsedState(scopeKey: string, collapsed: Readonly<Record<string, boolean>>): void {
  const key = String(scopeKey || "").trim();
  if (!key) return;
  const sanitized = sanitizeChangesCollapsedMap(collapsed);
  changesCollapsedCache.set(key, sanitized);
  try {
    globalThis.localStorage?.setItem(`${CHANGES_COLLAPSED_STORAGE_PREFIX}${key}`, JSON.stringify(sanitized));
  } catch {}
}

/** 按 6072e9be6 恢复（LP-0774）：旧位置 assets/harness/session-tools/changes-pages.js:89-96,123-130。 */
export function resolveMobileReaderBackLabel(layer: "list" | "detail", activeTabKind?: string | null): string {
  if (layer === "list") return "返回会话";
  switch (activeTabKind) {
    case "diff":
      return "返回变更列表";
    case "file":
    case "html-preview":
      return "返回文件列表";
    case "subagent":
      return "返回子智能体列表";
    case "task":
      return "返回后台任务列表";
    default:
      return "返回";
  }
}

/** 按 6072e9be6 恢复（LP-0308）：旧位置 scripts/workspace-tabs.test.mjs:7171-7195，挂起垫底态不误显移动端引用返回条。 */
export function shouldShowMobileReaderQuoteDock(options: {
  readonly open: boolean;
  readonly suspended: boolean;
  readonly collectedQuoteCount: number;
  readonly hasSelectionCandidate: boolean;
}): boolean {
  return Boolean(options.open && !options.suspended && !options.hasSelectionCandidate && options.collectedQuoteCount > 0);
}

function shallowEqualRecordValues(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) || Array.isArray(b)) return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    if (!Object.is(aRec[key], bRec[key])) return false;
  }
  return true;
}

/** 按 6072e9be6 恢复（LP-0023 / LP-0684）：比较侧边标签数据浅相等，值未变化时早退阻断 React #185 无限重渲染。 */
export function shallowEqualSideSessionData(prev: ReaderSideSessionData, next: ReaderSideSessionData): boolean {
  if (Object.is(prev, next)) return true;
  const prevRec = prev as unknown as Record<string, unknown>;
  const nextRec = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(prevRec), ...Object.keys(nextRec)]);
  for (const key of keys) {
    const a = prevRec[key];
    const b = nextRec[key];
    if (Object.is(a, b)) continue;
    if ((key === "displayStatus" || key === "scheduledMessageSummary") && shallowEqualRecordValues(a, b)) continue;
    return false;
  }
  return true;
}
