import {
  READER_DEFAULT_WIDTH,
  READER_PANEL_WIDTH_STORAGE_KEY,
  buildTabDedupeKey,
  clampReaderWidth,
  deriveTabTitle,
  isMarkdownFilePath,
  isValidReaderThreadId,
  normalizeReaderPath,
  normalizeScopeKey,
  sanitizeOptionalId,
} from "./readerModels";
import type {
  HtmlPreviewLeaseRevokeHandler,
  HtmlPreviewLeaseRevokeReason,
  OpenReaderTabInput,
  OpenReaderTabResult,
  ReaderFileViewMode,
  ReaderHtmlPreviewContent,
  ReaderSessionState,
  ReaderStoreState,
  ReaderTab,
  ReaderTabKind,
  ScopedRequestToken,
} from "./readerTypes";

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

export function sanitizeLineNumber(line: number | null | undefined): number | null {
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return null;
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

export function extractLeaseDescriptor(preview: ReaderHtmlPreviewContent | null | undefined): { leaseId: string; previewUrl?: string } | null {
  if (!preview) return null;
  const leaseId = String(preview.leaseId ?? "").trim();
  const previewUrl = String(preview.previewUrl ?? "").trim() || undefined;
  if (!leaseId && !previewUrl) return null;
  return { leaseId, previewUrl };
}

export function revokeHtmlLeasesFromTabs(
  tabs: ReadonlyArray<ReaderTab>,
  handler: HtmlPreviewLeaseRevokeHandler | null,
  reason: HtmlPreviewLeaseRevokeReason,
): number {
  let count = 0;
  const seen = new Set<string>();
  for (const tab of tabs) {
    if (tab.kind !== "html-preview") continue;
    const desc = extractLeaseDescriptor(tab.htmlPreviewData);
    if (!desc) continue;
    const key = `${desc.leaseId}\u0000${desc.previewUrl ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    count += 1;
    if (handler) {
      try {
        handler(desc.leaseId, desc.previewUrl, reason);
      } catch {
        // 租约撤销回调异常不得阻断标签清理与授权重置流程
      }
    }
  }
  return count;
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

function hasInitialTabData(input: OpenReaderTabInput): boolean {
  switch (input.kind) {
    case "files":
      return input.filesData !== undefined;
    case "changes":
      return input.changesData !== undefined;
    case "file":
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
  // 从正文打开子目录时，静默复核仍读该目录，不能跳回工作区根。
  const normalizedPath = isPathBearingKind(input.kind) || input.kind === "files" ? normalizeReaderPath(input.path) : "";
  // 越界路径（如 ../outside）或空白目标一律拒绝创建文件/变更/HTML 预览标签
  if (isPathBearingKind(input.kind) && !normalizedPath) {
    return null;
  }
  const normalizedRepo = input.kind === "diff" ? normalizeReaderPath(input.repository) || undefined : undefined;
  const normalizedSection = input.kind === "diff" ? String(input.section ?? "unstaged").trim() || "unstaged" : undefined;
  const sourceThreadId = sanitizeOptionalId(input.sourceThreadId);
  const sourceProjectId = sanitizeOptionalId(input.sourceProjectId);
  const threadId =
    input.kind === "side" || input.kind === "subagent"
      ? sanitizeOptionalId(input.threadId ?? input.sideSessionData?.threadId ?? input.subagentData?.threadId)
      : undefined;
  if (input.kind === "side" || input.kind === "subagent") {
    if (!threadId || !isValidReaderThreadId(threadId)) return null;
    // 禁止把当前主会话自身 ID 打开为右侧侧边/子智能体标签，避免同会话循环自套
    if (scopeKey === `thread:${threadId}`) return null;
  }
  const requestId =
    input.kind === "side-creation" ? (sanitizeOptionalId(input.requestId ?? input.sideCreationData?.requestId) ?? `side-req-${now}`) : undefined;
  const taskId = input.kind === "task" ? sanitizeOptionalId(input.taskId ?? input.taskDetailData?.id) : undefined;
  const launcherNonce = input.kind === "launcher" ? (input.launcherNonce ?? allocateLauncherNonce()) : undefined;

  const dedupeKey = buildTabDedupeKey({
    kind: input.kind,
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
    const nextLine = input.line !== undefined ? sanitizeLineNumber(input.line) : prevTab.line;
    const nextViewMode: ReaderFileViewMode =
      input.viewMode !== undefined ? input.viewMode : nextLine !== null && isMarkdownFilePath(normalizedPath) ? "source" : prevTab.viewMode;
    const prevLease = prevTab.htmlPreviewData?.leaseId?.trim();
    const nextLease = input.htmlPreviewData?.leaseId?.trim();
    const replacedHtmlPreview =
      prevTab.kind === "html-preview" && input.htmlPreviewData !== undefined && prevLease && prevLease !== nextLease ? (prevTab.htmlPreviewData ?? null) : null;

    const updatedTab: ReaderTab = {
      ...prevTab,
      ...(input.kind === "files" && input.path !== undefined ? { path: normalizedPath } : {}),
      title: input.kind === "task" ? "任务详情" : input.title !== undefined ? deriveTabTitle(input.kind, normalizedPath, input.title) : prevTab.title,
      line: nextLine,
      viewMode: nextViewMode,
      wrapLines: input.wrapLines ?? prevTab.wrapLines,
      showLineNumbers: input.showLineNumbers ?? prevTab.showLineNumbers,
      spreadsheetLayout: input.spreadsheetLayout ?? prevTab.spreadsheetLayout,
      filterQuery: input.filterQuery ?? prevTab.filterQuery,
      expandedDirs: input.expandedDirs ?? prevTab.expandedDirs,
      loadState: input.loadState ?? prevTab.loadState,
      errorMessage: input.errorMessage !== undefined ? input.errorMessage : prevTab.errorMessage,
      filesData: input.filesData !== undefined ? input.filesData : prevTab.filesData,
      changesData: input.changesData !== undefined ? input.changesData : prevTab.changesData,
      changesMeta: input.changesMeta !== undefined ? input.changesMeta : prevTab.changesMeta,
      fileData: input.fileData !== undefined ? input.fileData : prevTab.fileData,
      diffData: input.diffData !== undefined ? input.diffData : prevTab.diffData,
      htmlPreviewData: input.htmlPreviewData !== undefined ? input.htmlPreviewData : prevTab.htmlPreviewData,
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
  const defaultViewMode: ReaderFileViewMode =
    input.viewMode ?? (input.kind === "file" && isMarkdownFilePath(normalizedPath) && sanitizedLine === null ? "preview" : "source");

  // 用户要求 PC 只在外层标签显示“任务详情”，原生长名称保留在详情和标签提示，不挤压关闭按钮；
  // 原“任务记录”统一改名为“后台任务”，并新增“子智能体”列表标签页。
  const resolvedTitle =
    input.kind === "task" ? "任务详情" : deriveTabTitle(input.kind, normalizedPath, input.title ?? input.sideSessionData?.title ?? input.subagentData?.name);

  const newTab: ReaderTab = {
    id: allocateTabId(),
    kind: input.kind,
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
    wrapLines: input.wrapLines ?? false,
    showLineNumbers: input.showLineNumbers ?? true,
    spreadsheetLayout: input.spreadsheetLayout ?? "compact",
    filterQuery: input.filterQuery ?? "",
    expandedDirs: input.expandedDirs ?? [],
    loadState: input.loadState ?? (hasInitialTabData(input) ? "ready" : "idle"),
    errorMessage: input.errorMessage ?? null,
    filesData: input.filesData,
    changesData: input.changesData,
    changesMeta: input.changesMeta ?? null,
    fileData: input.fileData ?? null,
    diffData: input.diffData ?? null,
    htmlPreviewData: input.htmlPreviewData ?? null,
    sideSessionData: input.sideSessionData ?? (threadId && input.kind === "side" ? { threadId, title: resolvedTitle } : null),
    sideCreationData: input.sideCreationData ?? (requestId && input.kind === "side-creation" ? { requestId } : null),
    subagentData: input.subagentData ?? (threadId && input.kind === "subagent" ? { threadId, name: resolvedTitle } : null),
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
