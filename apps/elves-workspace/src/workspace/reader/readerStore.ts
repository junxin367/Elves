import { create } from "zustand";
import { normalizeSessionStatus } from "../../../../../assets/harness/session-status.js";
import { workerRuntime } from "../../workers/runtime/workerRuntime";
import { clampReaderWidth, isHtmlPreviewTab, normalizeReaderPath, normalizeScopeKey, sanitizeOptionalId } from "./readerModels";
import {
  type CloseTabMode,
  type ReaderWidthStorageLike,
  computeCloseTabsOutcome,
  createEmptySessionState,
  createScopedRequestRegistry,
  extractLeaseDescriptor,
  readStoredPreferredWidth,
  resolveWidthStorage,
  revokeHtmlLeasesFromTabs,
  sanitizeLineNumber,
  sanitizeNonNegativeNumber,
  shallowEqualSideSessionData,
  upsertSessionTab,
  writeStoredPreferredWidth,
} from "./readerStoreHelpers";
import type {
  HtmlPreviewLeaseRevokeHandler,
  ReaderFileEntry,
  ReaderSessionState,
  ReaderSideSessionData,
  ReaderStoreHook,
  ReaderStoreState,
  ReaderTab,
} from "./readerTypes";

/*
 * Elves 右侧可调宽多标签工作区阅读面板 Zustand Store（严格落实 AGENTS.md「远程会话发送与显示约束」第四段）：
 * - 按会话（thread:<id>）与新建项目（new:<projectId>）独立维护全部 10 类右侧标签、选中项、显隐、宽度与滚位；
 * - 关闭 HTML 预览标签、更换授权（resetForAuthChange / resetAllSessions）或卸载页面时，显式触发 onRevokeHtmlPreviewLease；
 * - 后台异步读取经 beginScopedRequest(scopeKey, authEpoch) 严格绑定代次，杜绝借用当前活动会话身份。
 */

export * from "./changesModels";
export * from "./readerModels";
export {
  type ReaderWidthStorageLike,
  buildChangesGroupKey,
  readChangesCollapsedState,
  resolveMobileReaderBackLabel,
  shouldShowMobileReaderQuoteDock,
  writeChangesCollapsedState,
} from "./readerStoreHelpers";
export * from "./readerTypes";

const NATURAL_COLLATOR = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });

export function sortFileEntries(entries: ReadonlyArray<ReaderFileEntry>): ReadonlyArray<ReaderFileEntry> {
  return [...entries].sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    const byName = NATURAL_COLLATOR.compare(a.name, b.name);
    if (byName !== 0) return byName;
    return NATURAL_COLLATOR.compare(a.path, b.path);
  });
}

export function filterFileTree(entries: ReadonlyArray<ReaderFileEntry>, query: string): ReadonlyArray<ReaderFileEntry> {
  const needle = query.trim().toLowerCase();
  if (!needle) return sortFileEntries(entries);
  const matched: ReaderFileEntry[] = [];
  for (const entry of sortFileEntries(entries)) {
    const selfHit = entry.name.toLowerCase().includes(needle) || entry.path.toLowerCase().includes(needle);
    if (entry.isDirectory) {
      const filteredChildren = entry.children ? filterFileTree(entry.children, needle) : [];
      if (selfHit || filteredChildren.length > 0) {
        matched.push({ ...entry, children: filteredChildren });
      }
    } else if (selfHit) {
      matched.push(entry);
    }
  }
  return matched;
}

export function splitChangePathParts(filePath: string): { fileName: string; dirName: string } {
  const normalized = normalizeReaderPath(filePath);
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { fileName: normalized, dirName: "" };
  return {
    fileName: normalized.slice(idx + 1),
    dirName: normalized.slice(0, idx),
  };
}

// 按 6072e9be6 恢复（LP-0776）：旧位置 assets/harness/session-tools/changes-protocol.js:9-25,46-53。
const CHANGE_STATUS_LABEL_MAP: Readonly<
  Record<string, { readonly label: string; readonly prefix: string | null; readonly variant: "success" | "warning" | "danger" | "info" | "neutral" }>
> = {
  A: { label: "新增", prefix: "A", variant: "success" },
  M: { label: "修改", prefix: "M", variant: "warning" },
  D: { label: "删除", prefix: "D", variant: "danger" },
  R: { label: "重命名", prefix: "R", variant: "info" },
  C: { label: "复制", prefix: "C", variant: "info" },
  U: { label: "冲突", prefix: "U", variant: "danger" },
  T: { label: "类型变化", prefix: "T", variant: "info" },
  "?": { label: "新增", prefix: "?", variant: "success" },
  "??": { label: "新增", prefix: "?", variant: "success" },
  added: { label: "新增", prefix: null, variant: "success" },
  modified: { label: "修改", prefix: null, variant: "warning" },
  deleted: { label: "删除", prefix: null, variant: "danger" },
  renamed: { label: "重命名", prefix: null, variant: "info" },
  copied: { label: "复制", prefix: null, variant: "info" },
  conflicted: { label: "冲突", prefix: null, variant: "danger" },
  untracked: { label: "新增", prefix: null, variant: "success" },
};

export function formatChangeStatusMeta(status: string): { label: string; badgeText: string; variant: "success" | "warning" | "danger" | "info" | "neutral" } {
  const raw = String(status || "").trim();
  const hit = CHANGE_STATUS_LABEL_MAP[raw] ?? CHANGE_STATUS_LABEL_MAP[raw.toUpperCase()] ?? CHANGE_STATUS_LABEL_MAP[raw.toLowerCase()];
  if (hit) {
    return {
      label: hit.label,
      badgeText: hit.prefix ? `${hit.prefix} ${hit.label}` : hit.label,
      variant: hit.variant,
    };
  }
  const fallback = raw || "变更";
  return { label: fallback, badgeText: fallback, variant: "neutral" };
}

/** 按 6072e9be6 恢复（LP-0776）：旧位置 assets/harness/session-tools/changes-protocol.js:51-53。 */
export function formatChangeStatusLabel(status: string): string {
  return formatChangeStatusMeta(status).label;
}

/** 按 6072e9be6 恢复（LP-0776）：旧位置 assets/harness/session-tools/changes-protocol.js:46-49。 */
export function formatChangeByteSize(size: unknown): string {
  if (typeof size !== "number" || !Number.isFinite(size)) return "大小未知";
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

export interface CreateReaderStoreOptions {
  /** 可选自定义存储对象（默认使用 globalThis.localStorage） */
  readonly storage?: ReaderWidthStorageLike | null;
  /** 关闭 HTML 预览标签、更换授权或卸载页面时触发的租约撤销回调 */
  readonly onRevokeHtmlPreviewLease?: HtmlPreviewLeaseRevokeHandler | null;
}

/**
 * 创建独立的零 DOM Zustand ReaderStore 实例（既支持 React 组件订阅，也支持 Node 单元测试直接实例化隔离验证）。
 */
export function createReaderStore(storeOptions: CreateReaderStoreOptions = {}): ReaderStoreHook {
  let tabSeq = 0;
  let clockSeq = 0;
  let launcherSeq = 0;
  let revokeHtmlLeaseHandler: HtmlPreviewLeaseRevokeHandler | null = storeOptions.onRevokeHtmlPreviewLease ?? null;
  const registry = createScopedRequestRegistry();
  const widthStorage = resolveWidthStorage(storeOptions.storage);
  const initialPreferredWidth = readStoredPreferredWidth(widthStorage);

  const allocateTabId = () => `reader-tab-${++tabSeq}`;
  const allocateLauncherNonce = () => ++launcherSeq;
  const nextClock = () => ++clockSeq;
  /** 记录每个侧边线程最近一次已知标题来源，防止陈旧的菜单缓存把已收到的实时改名事件倒退覆盖 */
  const titleOriginByThread = new Map<string, { title: string; source: "pane" | "related" | "event"; lastRelatedTitle?: string }>();
  /** 记录每个侧边线程最近一次定时摘要版本，防止已取消定时的旧快照复活时钟图标 */
  const scheduledRevisionByThread = new Map<string, number>();
  /** 记录每个侧边线程按来源最近一次观测状态签名，防止菜单缓存重复旧状态倒退覆盖同文档面板新状态（LP-0201 按 6072e9be6 恢复） */
  const observedStateByThread = new Map<string, Map<string, string>>();

  return create<ReaderStoreState>()((set, get) => {
    const resolveScopeKey = (explicitScopeKey?: string): string | null =>
      explicitScopeKey !== undefined ? normalizeScopeKey(explicitScopeKey) : get().activeScopeKey;

    const collectAllTabs = (sessions: Readonly<Record<string, ReaderSessionState>>): ReadonlyArray<ReaderTab> =>
      Object.values(sessions).flatMap(session => session.tabs);

    const applyCloseMode = (tabId: string, mode: CloseTabMode, explicitScopeKey?: string) => {
      const scopeKey = resolveScopeKey(explicitScopeKey);
      if (!scopeKey) return;
      const session = get().sessions[scopeKey];
      if (!session) return;
      const outcome = computeCloseTabsOutcome(session, tabId, mode);
      if (!outcome) return;

      registry.abortMatching(entry => entry.scopeKey === scopeKey && entry.tabId !== null && outcome.removedTabIds.has(entry.tabId), "reader-tab-closed");
      revokeHtmlLeasesFromTabs(outcome.removedTabs, revokeHtmlLeaseHandler, mode === "single" ? "tab-closed" : "tabs-batch-closed");

      set(curr => {
        const existing = curr.sessions[scopeKey];
        if (!existing) return curr;
        return {
          sessions: {
            ...curr.sessions,
            [scopeKey]: {
              ...existing,
              tabs: outcome.nextTabs,
              activeTabId: outcome.nextTabs.length > 0 ? outcome.nextActiveId : null,
              open: outcome.nextTabs.length > 0 ? existing.open : false,
            },
          },
        };
      });
    };

    const performResetAllSessions = (nextAuthEpoch?: number) => {
      const currentState = get();
      const currentEpoch = currentState.authEpoch;
      const hasExplicitEpoch = typeof nextAuthEpoch === "number" && Number.isFinite(nextAuthEpoch);
      // 按 v0.1.3 基线还原（UIP-0003 / UIP-0237 / UIP-0299 / UIP-0305）：显式传入等于当前代次的 authEpoch 时幂等对齐，
      // 不递增为 currentEpoch + 1，阻断 pagehide / 授权重置后 WorkspaceRootApp -> WorkspaceReader -> readerStore 触发 React #185。
      if (hasExplicitEpoch && nextAuthEpoch === currentEpoch) {
        const abortedRequests = registry.clearAll("reader-auth-changed");
        const hasSessions = Object.keys(currentState.sessions).length > 0;
        const revokedLeases = hasSessions ? revokeHtmlLeasesFromTabs(collectAllTabs(currentState.sessions), revokeHtmlLeaseHandler, "auth-changed") : 0;
        if (hasSessions || abortedRequests > 0 || revokedLeases > 0) {
          workerRuntime.reset();
          titleOriginByThread.clear();
          scheduledRevisionByThread.clear();
          observedStateByThread.clear();
          if (hasSessions) set({ sessions: {} });
        }
        return { authEpoch: currentEpoch, abortedRequests, revokedLeases };
      }
      workerRuntime.reset();
      const resolvedEpoch = hasExplicitEpoch ? nextAuthEpoch : currentEpoch + 1;
      const abortedRequests = registry.clearAll("reader-auth-changed");
      const revokedLeases = revokeHtmlLeasesFromTabs(collectAllTabs(currentState.sessions), revokeHtmlLeaseHandler, "auth-changed");
      titleOriginByThread.clear();
      scheduledRevisionByThread.clear();
      observedStateByThread.clear();
      set({ authEpoch: resolvedEpoch, sessions: {} });
      return { authEpoch: resolvedEpoch, abortedRequests, revokedLeases };
    };

    const resolveEffectiveSideTitle = (threadId: string, prevTitle: string, rawTitle: unknown, source: "pane" | "related" | "event"): string => {
      const candidate = typeof rawTitle === "string" ? rawTitle.trim() : "";
      if (!candidate) return prevTitle;
      const record = titleOriginByThread.get(threadId);
      if (source === "related" && record && record.source !== "related" && candidate !== record.title) {
        // 拒绝重复旧菜单缓存回退已收到的实时事件/面板标题；若菜单随后带来了全新的真实改名则放行同步
        if (record.lastRelatedTitle === candidate || record.title === prevTitle) {
          if (record.lastRelatedTitle === candidate) return prevTitle;
          if (!record.lastRelatedTitle) {
            record.lastRelatedTitle = candidate;
            return prevTitle;
          }
        }
      }
      const nextRecord = {
        title: candidate,
        source,
        lastRelatedTitle: source === "related" ? candidate : record?.lastRelatedTitle,
      };
      titleOriginByThread.set(threadId, nextRecord);
      return candidate;
    };

    return {
      authEpoch: 1,
      activeScopeKey: null,
      preferredWidth: initialPreferredWidth,
      sessions: {},

      setActiveSessionScope: nextScopeKey => {
        const normalized = normalizeScopeKey(nextScopeKey);
        if (get().activeScopeKey === normalized) return;
        // 仅切换当前活动作用域，绝不销毁旧作用域的已打开标签、宽度、显隐与 HTML iframe 保活状态；
        // 切回已有会话且当前 activeTabId 指向 html-preview 时同步刷新 lastActiveAt，避免曾被 LRU 3 槽驱逐的标签切回后白屏。
        set(curr => {
          if (!normalized) return { activeScopeKey: null };
          const existing = curr.sessions[normalized];
          if (!existing || !existing.activeTabId) return { activeScopeKey: normalized };
          const targetIdx = existing.tabs.findIndex(tab => tab.id === existing.activeTabId && isHtmlPreviewTab(tab));
          if (targetIdx < 0) return { activeScopeKey: normalized };
          const nextTabs = existing.tabs.slice();
          const prevTab = nextTabs[targetIdx] as ReaderTab;
          nextTabs[targetIdx] = { ...prevTab, lastActiveAt: nextClock() };
          return {
            activeScopeKey: normalized,
            sessions: {
              ...curr.sessions,
              [normalized]: { ...existing, tabs: nextTabs },
            },
          };
        });
      },

      openTab: (input, targetScopeKey, requestToken) => {
        const scopeKey = resolveScopeKey(targetScopeKey);
        if (!scopeKey) return null;
        const state = get();
        if (requestToken && (!registry.isValid(requestToken, state) || requestToken.scopeKey !== scopeKey)) {
          return null;
        }

        // 用户要求 PC 子会话与侧边会话一样和主聊天并排，共用文件/变更标签栏；
        // 按会话类型和 ID 复用已有标签，不切换主会话、不重载或重发，手机和 Android 继续走整页。
        const existingSession = state.sessions[scopeKey] ?? createEmptySessionState(scopeKey, state.preferredWidth);
        registry.ensureScopeGeneration(scopeKey);
        // 按 6072e9be6 恢复（LP-0267）：PC 只隐藏等待面板时仍登记并接替创建结果，保留面板隐藏状态（旧位置 08-reconnect-side-drafts.case.mjs:4445）。
        const replaceSideWaitIdx =
          input.kind === "side" && input.replaceTabId
            ? existingSession.tabs.findIndex(tab => tab.id === input.replaceTabId && tab.kind === "side-creation")
            : -1;
        const replaceSideWaitId = replaceSideWaitIdx >= 0 ? (existingSession.tabs[replaceSideWaitIdx]?.id ?? null) : null;
        const effectiveInput = replaceSideWaitId && input.autoOpen === undefined && !existingSession.open ? { ...input, autoOpen: false } : input;
        const upserted = upsertSessionTab(existingSession, effectiveInput, scopeKey, nextClock(), allocateTabId, allocateLauncherNonce);
        if (!upserted) return null;
        let { nextSession } = upserted;
        const { result, replacedHtmlPreview, removedLauncherId } = upserted;
        if (replaceSideWaitId) {
          registry.abortMatching(entry => entry.scopeKey === scopeKey && entry.tabId === replaceSideWaitId, "reader-tab-closed");
          const replacedTabs = nextSession.tabs.filter(tab => tab.id !== replaceSideWaitId);
          if (!result.reused) {
            const createdIdx = replacedTabs.findIndex(tab => tab.id === result.tab.id);
            if (createdIdx >= 0) {
              const [createdTab] = replacedTabs.splice(createdIdx, 1);
              if (createdTab) replacedTabs.splice(Math.min(replaceSideWaitIdx, replacedTabs.length), 0, createdTab);
            }
          }
          nextSession = {
            ...nextSession,
            tabs: replacedTabs,
          };
        }
        if (result.tab.kind === "side" && result.tab.threadId && result.tab.title) {
          const prevOrigin = titleOriginByThread.get(result.tab.threadId);
          if (!prevOrigin) {
            titleOriginByThread.set(result.tab.threadId, { title: result.tab.title, source: "related", lastRelatedTitle: result.tab.title });
          }
        }

        if (removedLauncherId) {
          registry.abortMatching(entry => entry.scopeKey === scopeKey && entry.tabId === removedLauncherId, "reader-tab-closed");
        }
        if (replacedHtmlPreview && revokeHtmlLeaseHandler) {
          const desc = extractLeaseDescriptor(replacedHtmlPreview);
          if (desc) {
            try {
              revokeHtmlLeaseHandler(desc.leaseId, desc.previewUrl, "lease-replaced");
            } catch {}
          }
        }

        set(curr => ({
          sessions: {
            ...curr.sessions,
            [scopeKey]: nextSession,
          },
        }));
        return result;
      },

      selectTab: (tabId, explicitScopeKey) => {
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!scopeKey) return;
        const session = get().sessions[scopeKey];
        if (!session) return;
        const targetIdx = session.tabs.findIndex(tab => tab.id === tabId);
        if (targetIdx < 0) return;

        const now = nextClock();
        const nextTabs = session.tabs.map((tab, idx) => (idx === targetIdx ? { ...tab, lastActiveAt: now } : tab));
        set(curr => ({
          sessions: {
            ...curr.sessions,
            [scopeKey]: { ...session, tabs: nextTabs, activeTabId: tabId },
          },
        }));
      },

      activateThreadTab: (rawThreadId, explicitScopeKey) => {
        const threadId = sanitizeOptionalId(rawThreadId);
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!threadId || !scopeKey) return false;
        const session = get().sessions[scopeKey];
        if (!session) return false;
        const target = session.tabs.find(tab => (tab.kind === "side" || tab.kind === "subagent") && tab.threadId === threadId);
        if (!target) return false;
        const now = nextClock();
        const nextTabs = session.tabs.map(tab => (tab.id === target.id ? { ...tab, lastActiveAt: now } : tab));
        set(curr => ({
          sessions: {
            ...curr.sessions,
            [scopeKey]: { ...session, open: true, activeTabId: target.id, tabs: nextTabs },
          },
        }));
        return true;
      },

      updateSideTabState: (rawThreadId, patch, explicitScopeKey, source = "related") => {
        const threadId = sanitizeOptionalId(rawThreadId);
        if (!threadId) return false;
        // 按 6072e9be6 恢复（LP-0201）：非法 displayStatus 直接忽略，不污染现有侧边状态（旧位置 reader-tabs.js:520）。
        const hasDisplayStatus = patch.displayStatus !== undefined && patch.displayStatus !== null;
        const normalizedDisplay = hasDisplayStatus ? normalizeSessionStatus(patch.displayStatus) : null;
        if (hasDisplayStatus && normalizedDisplay === null) return false;
        // 仅当收到严格布尔 closed === true 时移除对应侧边标签，非布尔值不误关
        if (patch.closed === true) {
          return get().closeThreadTab(threadId, explicitScopeKey, "side") > 0;
        }
        const state = get();
        const targetScopeKeys: string[] = [];
        if (explicitScopeKey !== undefined) {
          const scopeKey = normalizeScopeKey(explicitScopeKey);
          if (!scopeKey || !state.sessions[scopeKey]) return false;
          targetScopeKeys.push(scopeKey);
        } else {
          for (const [key, session] of Object.entries(state.sessions)) {
            if (session.tabs.some(tab => tab.kind === "side" && tab.threadId === threadId)) {
              targetScopeKeys.push(key);
            }
          }
        }
        if (targetScopeKeys.length === 0) return false;

        // 定时摘要版本号保护：取消定时后的旧面板快照或旧目录不能复活时钟图标
        const incomingRev =
          typeof patch.scheduledMessageRevision === "number" && Number.isFinite(patch.scheduledMessageRevision) ? patch.scheduledMessageRevision : null;
        const prevRev = scheduledRevisionByThread.get(threadId) ?? null;
        const rejectStaleScheduled = incomingRev !== null && prevRev !== null && incomingRev < prevRev;
        if (incomingRev !== null && !rejectStaleScheduled) {
          scheduledRevisionByThread.set(threadId, incomingRev);
        }

        // 目录重复返回旧状态时不覆盖同文档侧边面板的新状态（LP-0201 按 6072e9be6 恢复：旧位置 reader-tabs.js:353-358）。
        let observed = observedStateByThread.get(threadId);
        if (!observed) {
          observed = new Map<string, string>();
          observedStateByThread.set(threadId, observed);
        }
        const incomingSignature = JSON.stringify({
          displayStatus: normalizedDisplay,
          externalWriter: typeof patch.externalWriter === "boolean" ? patch.externalWriter : null,
          running: typeof patch.running === "boolean" ? patch.running : null,
          unread: typeof patch.unread === "boolean" ? patch.unread : typeof patch.hasUnreadTurn === "boolean" ? patch.hasUnreadTurn : null,
        });
        const skipStaleRelatedState = source === "related" && observed.has("pane") && observed.get("related") === incomingSignature;
        if (source === "pane" || source === "related") {
          observed.set(source, incomingSignature);
        }

        let updatedAny = false;
        set(curr => {
          let nextSessions: Record<string, ReaderSessionState> | null = null;
          for (const scopeKey of targetScopeKeys) {
            const session = curr.sessions[scopeKey];
            if (!session) continue;
            const idx = session.tabs.findIndex(tab => tab.kind === "side" && tab.threadId === threadId);
            if (idx < 0) continue;
            const prev = session.tabs[idx] as ReaderTab;
            const prevData = prev.sideSessionData ?? { threadId };
            const sanitizedPatch: Partial<ReaderSideSessionData> = { ...patch };
            if (rejectStaleScheduled) {
              delete sanitizedPatch.scheduledMessageSummary;
              delete sanitizedPatch.scheduledMessageRevision;
            }
            if (typeof sanitizedPatch.running !== "boolean") {
              delete sanitizedPatch.running;
            }
            if (typeof sanitizedPatch.unread !== "boolean") {
              if (typeof sanitizedPatch.hasUnreadTurn === "boolean") {
                sanitizedPatch.unread = sanitizedPatch.hasUnreadTurn;
              } else {
                delete sanitizedPatch.unread;
              }
            }
            if (skipStaleRelatedState) {
              delete sanitizedPatch.displayStatus;
              delete sanitizedPatch.displayState;
              delete sanitizedPatch.displayLabel;
              delete sanitizedPatch.externalWriter;
              delete sanitizedPatch.running;
              delete sanitizedPatch.unread;
              delete sanitizedPatch.hasUnreadTurn;
            } else if (normalizedDisplay) {
              sanitizedPatch.displayStatus = normalizedDisplay;
              // 按 6072e9be6 恢复（LP-0201）：占用锁解除后收到非 occupied 权威状态时清除残留 externalWriter，恢复剩余状态展示（旧位置 reader-tabs.js:346-370）。
              if (normalizedDisplay.state !== "occupied" && sanitizedPatch.externalWriter !== true) {
                sanitizedPatch.externalWriter = false;
              } else if (normalizedDisplay.state === "occupied") {
                sanitizedPatch.externalWriter = true;
              }
              if (patch.displayState === undefined) {
                sanitizedPatch.displayState = undefined;
              }
              if (patch.displayLabel === undefined) {
                sanitizedPatch.displayLabel = undefined;
              }
            } else if (source === "related" && patch.externalWriter === false && prevData.displayStatus?.state === "occupied") {
              sanitizedPatch.displayStatus = null;
            } else if (source === "event") {
              if (sanitizedPatch.running === true) {
                sanitizedPatch.unread = false;
                sanitizedPatch.hasUnreadTurn = false;
                if (prevData.displayStatus?.state && prevData.displayStatus.state !== "active" && prevData.displayStatus.state !== "occupied") {
                  sanitizedPatch.displayStatus = null;
                }
              } else if (sanitizedPatch.running === false && prevData.displayStatus?.state === "active") {
                sanitizedPatch.displayStatus = null;
              } else if (
                typeof sanitizedPatch.unread === "boolean" &&
                ((sanitizedPatch.unread && prevData.displayStatus?.state === "idle") || (!sanitizedPatch.unread && prevData.displayStatus?.state === "unread"))
              ) {
                // 按 6072e9be6 恢复（LP-0024）：事件更新侧边未读态时清除过时的 idle/unread 静态 displayStatus，让标签图标即时切换未读蓝点。
                sanitizedPatch.displayStatus = null;
              }
            }
            const nextTitle = resolveEffectiveSideTitle(threadId, prev.title, sanitizedPatch.title, source);
            const nextSideData: ReaderSideSessionData = {
              ...prevData,
              ...sanitizedPatch,
              threadId,
              title: nextTitle,
            };
            // 按 6072e9be6 恢复（LP-0023 / LP-0684）：值未变化时浅相等早退，不创建新 sessions 引用也不触发订阅者重渲染。
            if (nextTitle === prev.title && shallowEqualSideSessionData(prevData, nextSideData)) {
              continue;
            }
            const nextTabs = session.tabs.slice();
            nextTabs[idx] = { ...prev, title: nextTitle, sideSessionData: nextSideData };
            if (!nextSessions) nextSessions = { ...curr.sessions };
            nextSessions[scopeKey] = { ...session, tabs: nextTabs };
            updatedAny = true;
          }
          return nextSessions ? { sessions: nextSessions } : curr;
        });
        return updatedAny;
      },

      updateThreadTitleAcrossSessions: (rawThreadId, rawTitle, source = "event", authEpoch) => {
        const threadId = sanitizeOptionalId(rawThreadId);
        const trimmedTitle = typeof rawTitle === "string" ? rawTitle.trim() : "";
        if (!threadId || !trimmedTitle) return 0;
        const state = get();
        if (authEpoch !== undefined && authEpoch !== state.authEpoch) return 0;

        let updatedCount = 0;
        set(curr => {
          let nextSessions: Record<string, ReaderSessionState> | null = null;
          for (const [scopeKey, session] of Object.entries(curr.sessions)) {
            let sessionChanged = false;
            const nextTabs = session.tabs.map(tab => {
              if (tab.kind !== "side" || tab.threadId !== threadId) return tab;
              const effectiveTitle = resolveEffectiveSideTitle(threadId, tab.title, trimmedTitle, source);
              if (effectiveTitle === tab.title && tab.sideSessionData?.title === effectiveTitle) return tab;
              sessionChanged = true;
              updatedCount += 1;
              return {
                ...tab,
                title: effectiveTitle,
                sideSessionData: {
                  ...(tab.sideSessionData ?? { threadId }),
                  threadId,
                  title: effectiveTitle,
                },
              };
            });
            if (sessionChanged) {
              if (!nextSessions) nextSessions = { ...curr.sessions };
              nextSessions[scopeKey] = { ...session, tabs: nextTabs };
            }
          }
          return nextSessions ? { sessions: nextSessions } : curr;
        });
        return updatedCount;
      },

      closeThreadTab: (rawThreadId, explicitScopeKey, kind = "any", authEpoch) => {
        // 用户要求侧边或子智能体确认关闭/删除后移除对应标签；后台标签也释放，保留其他会话、文件及当前焦点。
        const threadId = sanitizeOptionalId(rawThreadId);
        if (!threadId) return 0;
        const state = get();
        if (authEpoch !== undefined && authEpoch !== state.authEpoch) return 0;

        const scopeKeys =
          explicitScopeKey !== undefined
            ? (() => {
                const k = normalizeScopeKey(explicitScopeKey);
                return k && state.sessions[k] ? [k] : [];
              })()
            : Object.keys(state.sessions);

        let removedCount = 0;
        set(curr => {
          let nextSessions: Record<string, ReaderSessionState> | null = null;
          for (const scopeKey of scopeKeys) {
            const session = curr.sessions[scopeKey];
            if (!session) continue;
            const matches = session.tabs.filter(tab => {
              if (tab.threadId !== threadId) return false;
              if (kind === "side") return tab.kind === "side";
              if (kind === "subagent") return tab.kind === "subagent";
              return tab.kind === "side" || tab.kind === "subagent";
            });
            if (matches.length === 0) continue;
            const matchIds = new Set(matches.map(t => t.id));
            registry.abortMatching(entry => entry.scopeKey === scopeKey && entry.tabId !== null && matchIds.has(entry.tabId), "reader-tab-closed");
            const nextTabs = session.tabs.filter(tab => !matchIds.has(tab.id));
            let nextActiveId = session.activeTabId;
            if (nextActiveId && matchIds.has(nextActiveId)) {
              const firstRemovedIdx = session.tabs.findIndex(tab => matchIds.has(tab.id));
              const neighbor = nextTabs[firstRemovedIdx] ?? nextTabs[firstRemovedIdx - 1] ?? null;
              nextActiveId = neighbor ? neighbor.id : null;
            }
            removedCount += matches.length;
            if (!nextSessions) nextSessions = { ...curr.sessions };
            nextSessions[scopeKey] = {
              ...session,
              tabs: nextTabs,
              activeTabId: nextTabs.length > 0 ? nextActiveId : null,
              open: nextTabs.length > 0 ? session.open : false,
            };
          }
          return nextSessions ? { sessions: nextSessions } : curr;
        });
        return removedCount;
      },

      closeTab: (tabId, explicitScopeKey) => applyCloseMode(tabId, "single", explicitScopeKey),
      closeOtherTabs: (tabId, explicitScopeKey) => applyCloseMode(tabId, "others", explicitScopeKey),
      closeTabsToRight: (tabId, explicitScopeKey) => applyCloseMode(tabId, "right", explicitScopeKey),
      closeTabsToLeft: (tabId, explicitScopeKey) => applyCloseMode(tabId, "left", explicitScopeKey),

      closeAllTabs: explicitScopeKey => {
        const scopeKey = resolveScopeKey(explicitScopeKey);
        const existing = scopeKey ? get().sessions[scopeKey] : undefined;
        if (!scopeKey || !existing) return;
        registry.abortMatching(entry => entry.scopeKey === scopeKey, "reader-all-tabs-closed");
        revokeHtmlLeasesFromTabs(existing.tabs, revokeHtmlLeaseHandler, "all-tabs-closed");
        set(curr => {
          const target = curr.sessions[scopeKey];
          if (!target) return curr;
          return {
            sessions: {
              ...curr.sessions,
              [scopeKey]: { ...target, tabs: [], activeTabId: null, open: false, tabBarScrollLeft: 0 },
            },
          };
        });
      },

      setPanelOpen: (open, explicitScopeKey) => {
        // 用户要求隐藏后恢复原页面：只收起容器，保留标签 DOM、iframe、滚动和草稿，不调用 dispose 或重载。
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!scopeKey) return;
        const state = get();
        const existing = state.sessions[scopeKey] ?? createEmptySessionState(scopeKey, state.preferredWidth);
        const nextOpen = Boolean(open);
        if (existing.open === nextOpen && state.sessions[scopeKey]) return;
        set(curr => {
          const base = curr.sessions[scopeKey] ?? existing;
          let nextTabs: ReadonlyArray<ReaderTab> = base.tabs;
          if (nextOpen && base.activeTabId) {
            const targetIdx = base.tabs.findIndex(tab => tab.id === base.activeTabId && isHtmlPreviewTab(tab));
            if (targetIdx >= 0) {
              const mutableTabs = base.tabs.slice();
              const prevTab = mutableTabs[targetIdx] as ReaderTab;
              mutableTabs[targetIdx] = { ...prevTab, lastActiveAt: nextClock() };
              nextTabs = mutableTabs;
            }
          }
          return {
            sessions: {
              ...curr.sessions,
              [scopeKey]: { ...base, open: nextOpen, tabs: nextTabs },
            },
          };
        });
      },

      togglePanelOpen: explicitScopeKey => {
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!scopeKey) return;
        get().setPanelOpen(!(get().sessions[scopeKey]?.open ?? false), scopeKey);
      },

      setPanelWidth: (width, explicitScopeKey, options) => {
        const clamped = clampReaderWidth(width, options?.maxAvailableWidth);
        const scopeKey = resolveScopeKey(explicitScopeKey);
        const persistPreferred = options?.persistPreferred !== false;
        if (persistPreferred) {
          writeStoredPreferredWidth(widthStorage, clamped);
        }
        if (!scopeKey) {
          if (persistPreferred) set({ preferredWidth: clamped });
          return clamped;
        }
        const state = get();
        const existing = state.sessions[scopeKey] ?? createEmptySessionState(scopeKey, state.preferredWidth);
        set(curr => ({
          preferredWidth: persistPreferred ? clamped : curr.preferredWidth,
          sessions: {
            ...curr.sessions,
            [scopeKey]: { ...(curr.sessions[scopeKey] ?? existing), width: clamped },
          },
        }));
        return clamped;
      },

      setTabScrollTop: (tabId, scrollTop, explicitScopeKey) => {
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!scopeKey) return;
        const session = get().sessions[scopeKey];
        if (!session) return;
        const idx = session.tabs.findIndex(tab => tab.id === tabId);
        const prevTab = idx >= 0 ? session.tabs[idx] : undefined;
        const nextScrollTop = sanitizeNonNegativeNumber(scrollTop, 0);
        if (!prevTab || prevTab.scrollTop === nextScrollTop) return;

        const nextTabs = session.tabs.slice();
        nextTabs[idx] = { ...prevTab, scrollTop: nextScrollTop };
        set(curr => ({
          sessions: {
            ...curr.sessions,
            [scopeKey]: { ...session, tabs: nextTabs },
          },
        }));
      },

      setTabBarScrollLeft: (scrollLeft, explicitScopeKey) => {
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!scopeKey) return;
        const session = get().sessions[scopeKey];
        const nextScrollLeft = sanitizeNonNegativeNumber(scrollLeft, 0);
        if (!session || session.tabBarScrollLeft === nextScrollLeft) return;
        set(curr => ({
          sessions: {
            ...curr.sessions,
            [scopeKey]: { ...session, tabBarScrollLeft: nextScrollLeft },
          },
        }));
      },

      updateTab: (tabId, patch, explicitScopeKey, requestToken) => {
        const scopeKey = resolveScopeKey(explicitScopeKey);
        if (!scopeKey) return false;
        const state = get();
        if (requestToken) {
          if (!registry.isValid(requestToken, state) || requestToken.scopeKey !== scopeKey) return false;
          if (requestToken.tabId !== null && requestToken.tabId !== tabId) return false;
        }
        const session = state.sessions[scopeKey];
        if (!session) return false;
        const idx = session.tabs.findIndex(tab => tab.id === tabId);
        const prevTab = idx >= 0 ? session.tabs[idx] : undefined;
        if (!prevTab) return false;

        const switchingOutOfHtmlPreview = patch.viewMode === "source" && isHtmlPreviewTab(prevTab);
        const effectiveHtmlPreviewPatch = switchingOutOfHtmlPreview && patch.htmlPreviewData === undefined ? null : patch.htmlPreviewData;
        if (effectiveHtmlPreviewPatch !== undefined) {
          const prevDesc = extractLeaseDescriptor(prevTab.htmlPreviewData);
          const nextDesc = extractLeaseDescriptor(effectiveHtmlPreviewPatch);
          if (prevDesc && (prevDesc.leaseId !== (nextDesc?.leaseId ?? "") || prevDesc.previewUrl !== nextDesc?.previewUrl)) {
            if (revokeHtmlLeaseHandler) {
              try {
                revokeHtmlLeaseHandler(prevDesc.leaseId, prevDesc.previewUrl, "lease-replaced");
              } catch {}
            }
          }
        }

        // 按 6072e9be6 恢复（LP-0283）：旧位置 assets/harness/task-views.js:572-576，
        // 任务详情读取失败（含身份错配）时，将非终态运行中任务降级为 unknown 且 canStop=false 并同步 reason，防止停止按钮继续可点。
        let resolvedTaskDetailData = patch.taskDetailData !== undefined ? patch.taskDetailData : prevTab.taskDetailData;
        if (prevTab.kind === "task" && patch.loadState === "error" && patch.taskDetailData === undefined && prevTab.taskDetailData) {
          const prevTask = prevTab.taskDetailData;
          const isTerminal =
            prevTask.status === "completed" || prevTask.status === "failed" || prevTask.status === "stopped" || prevTask.status === "cancelled";
          const nextReason = patch.errorMessage || prevTask.reason || "后台任务读取失败";
          resolvedTaskDetailData = isTerminal
            ? { ...prevTask, reason: nextReason }
            : { ...prevTask, status: "unknown", canStop: false, outputKind: "recent", reason: nextReason };
        }

        const nextTabs = session.tabs.slice();
        nextTabs[idx] = {
          ...prevTab,
          ...patch,
          ...(effectiveHtmlPreviewPatch !== undefined ? { htmlPreviewData: effectiveHtmlPreviewPatch } : {}),
          taskDetailData: resolvedTaskDetailData,
          scrollTop: patch.scrollTop !== undefined ? sanitizeNonNegativeNumber(patch.scrollTop, prevTab.scrollTop) : prevTab.scrollTop,
          line: patch.line !== undefined ? sanitizeLineNumber(patch.line) : prevTab.line,
        };
        set(curr => ({
          sessions: {
            ...curr.sessions,
            [scopeKey]: { ...session, tabs: nextTabs },
          },
        }));
        return true;
      },

      setRevokeHtmlPreviewLeaseHandler: handler => {
        revokeHtmlLeaseHandler = handler;
      },

      beginScopedRequest: (rawScopeKey, explicitAuthEpoch, tabId = null) => registry.begin(rawScopeKey, explicitAuthEpoch, tabId, get()),
      isScopedRequestValid: token => registry.isValid(token, get()),
      completeScopedRequest: token => token?.dispose(),

      disposeSession: rawScopeKey => {
        const scopeKey = normalizeScopeKey(rawScopeKey);
        if (!scopeKey) return 0;
        const existing = get().sessions[scopeKey];
        registry.bumpScope(scopeKey);
        const aborted = registry.abortMatching(entry => entry.scopeKey === scopeKey, "reader-session-disposed");
        if (existing) {
          revokeHtmlLeasesFromTabs(existing.tabs, revokeHtmlLeaseHandler, "session-disposed");
        }
        set(curr => {
          if (!curr.sessions[scopeKey]) return curr;
          const nextSessions = { ...curr.sessions };
          delete nextSessions[scopeKey];
          return { sessions: nextSessions };
        });
        return aborted;
      },

      resetForAuthChange: nextAuthEpoch => performResetAllSessions(nextAuthEpoch),
      resetAllSessions: nextAuthEpoch => performResetAllSessions(nextAuthEpoch),

      disposeAllSessions: () => {
        workerRuntime.reset();
        const currentState = get();
        const nextEpoch = currentState.authEpoch + 1;
        const abortedRequests = registry.clearAll("reader-disposed-all");
        const revokedLeases = revokeHtmlLeasesFromTabs(collectAllTabs(currentState.sessions), revokeHtmlLeaseHandler, "page-dispose");
        titleOriginByThread.clear();
        scheduledRevisionByThread.clear();
        observedStateByThread.clear();
        set({ authEpoch: nextEpoch, activeScopeKey: null, sessions: {} });
        return { abortedRequests, revokedLeases };
      },

      getInFlightRequestCount: () => registry.getInFlightCount(),
    };
  });
}

/** 全局工作区右侧多标签阅读面板 Zustand Store 单例 */
export const useReaderStore: ReaderStoreHook = createReaderStore();

const TERMINAL_TASK_STATUSES = new Set(["completed", "failed", "stopped", "cancelled"]);

// 按 6072e9be6 恢复（LP-0283）：旧位置 assets/harness/task-views.js:476-508,760-778，
// 派发停止任务前严格校验授权代际、当前活动作用域与任务标签状态，未通知刷新前更换会话身份或身份错配时绝不派发停止请求。
export function guardTaskDetailStopDispatch(
  state: Pick<ReaderStoreState, "authEpoch" | "activeScopeKey" | "sessions">,
  params: {
    readonly ownerScopeKey: string;
    readonly tabId: string;
    readonly expectedAuthEpoch: number;
    readonly externalAuthPending?: boolean;
  },
): boolean {
  if (params.externalAuthPending) return false;
  if (state.authEpoch !== params.expectedAuthEpoch) return false;
  if (state.activeScopeKey !== params.ownerScopeKey) return false;
  const session = state.sessions[params.ownerScopeKey];
  if (!session || !session.open) return false;
  const tab = session.tabs.find(item => item.id === params.tabId);
  if (!tab || tab.kind !== "task" || tab.loadState === "error") return false;
  const data = tab.taskDetailData;
  if (!data || data.canStop === false || Boolean(data.reason)) return false;
  if (data.status && TERMINAL_TASK_STATUSES.has(data.status)) return false;
  return true;
}

const MOBILE_READER_PARENT_BY_KIND: Partial<Record<ReaderTab["kind"], ReaderTab["kind"]>> = {
  file: "files",
  "html-preview": "files",
  diff: "changes",
  subagent: "subagents",
  task: "records",
};

// 按 6072e9be6 恢复（LP-0284）：旧位置 scripts/workspace-tabs.test.mjs:5308,6104，
// 手机端子智能体详情内打开文件时优先回溯到来源 subagent 详情（再逐级退回挂起的 subagents 列表），避免丢失挂起返回栈。
export function resolveMobileReaderParentTab(effectiveIsMobile: boolean, activeTab: ReaderTab | null, sessionTabs: ReadonlyArray<ReaderTab>): ReaderTab | null {
  if (!effectiveIsMobile || !activeTab) return null;
  // 用户要求：手机端按实际打开来源返回上一页——从会话直达（null）直接回会话，
  // 从文件/变更/子智能体/任务等页面进入（string）只回溯对应来源标签；仅未走 openTab 的旧合成对象（undefined）保留静态回退。
  if (activeTab.mobileParentTabId !== undefined) {
    if (activeTab.mobileParentTabId === null) return null;
    return sessionTabs.find(item => item.id === activeTab.mobileParentTabId && item.id !== activeTab.id) ?? null;
  }
  if ((activeTab.kind === "file" || activeTab.kind === "html-preview") && activeTab.sourceThreadId) {
    const sourceSubagent = sessionTabs.find(item => item.kind === "subagent" && item.threadId === activeTab.sourceThreadId && item.id !== activeTab.id);
    if (sourceSubagent) return sourceSubagent;
  }
  const parentKind = MOBILE_READER_PARENT_BY_KIND[activeTab.kind];
  if (!parentKind) return null;
  return sessionTabs.find(item => item.kind === parentKind && item.id !== activeTab.id) ?? null;
}

export function partitionKeepAliveTabs(sessions: Readonly<Record<string, ReaderSessionState>>): {
  readonly sessionTabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab }>;
  readonly contentTabs: ReadonlyArray<{ readonly scopeKey: string; readonly tab: ReaderTab }>;
} {
  const sessionTabs: Array<{ readonly scopeKey: string; readonly tab: ReaderTab }> = [];
  const contentTabs: Array<{ readonly scopeKey: string; readonly tab: ReaderTab }> = [];
  for (const [scopeKey, session] of Object.entries(sessions)) {
    for (const tab of session.tabs) {
      if (tab.kind === "side" || tab.kind === "subagent") sessionTabs.push({ scopeKey, tab });
      else if (!isHtmlPreviewTab(tab)) contentTabs.push({ scopeKey, tab });
    }
  }
  return { sessionTabs, contentTabs };
}
