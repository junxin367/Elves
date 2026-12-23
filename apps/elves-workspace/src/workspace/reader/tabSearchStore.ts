import { create } from "zustand";
import { normalizeScopeKey } from "./readerModels";
import type { ReaderStoreHook } from "./readerTypes";

/*
 * 工作区标签页独立搜索状态仓（方案 D1 · 无框融合）：
 * - 用户要求（2026-12-23）：右侧多标签工作区与独立文件预览窗内每个标签页按 (scopeKey, tabId) 独立维护搜索词、
 *   Aa / 全字 / 正则选项、当前命中序号及视图专属范围（Diff 全部/+新增/−删除、表格 当前表/全部表）；
 * - 切换标签、折叠/展开右侧面板、切换会话或在同一文件标签内原地切换「预览 ⇄ 源码」均完整保留该标签搜索状态；
 * - 关闭标签、重置授权（authEpoch）或页面销毁时自动级联清理已移除标签的搜索状态，不污染主会话或相邻标签。
 */

export type TabSearchDiffScope = "all" | "add" | "del";
export type TabSearchSheetScope = "current" | "all";
export type TabSearchToggleOption = "caseSensitive" | "wholeWord" | "regex";

export interface TabSearchEntry {
  readonly open: boolean;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
  readonly activeIndex: number;
  readonly diffScope: TabSearchDiffScope;
  readonly sheetScope: TabSearchSheetScope;
  /** 每次显式触发 Ctrl+F 或点击打开搜索时递增，驱动搜索输入框自动聚焦与全选 */
  readonly focusSeq: number;
  /** 每次输入变更、切换选项或点击/按键上下处跳转时递增，驱动正文平滑滚动至当前命中项 */
  readonly revealSeq: number;
}

export const DEFAULT_TAB_SEARCH_ENTRY: TabSearchEntry = Object.freeze({
  open: false,
  query: "",
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  activeIndex: 0,
  diffScope: "all",
  sheetScope: "current",
  focusSeq: 0,
  revealSeq: 0,
});

export function buildTabSearchKey(scopeKey: string | null | undefined, tabId: string): string {
  const normScope = normalizeScopeKey(scopeKey) || "__default__";
  return `${normScope}::${tabId}`;
}

export function sanitizeInitialSearchSelection(rawSelection?: string | null): string {
  const trimmed = typeof rawSelection === "string" ? rawSelection.trim() : "";
  if (!trimmed || trimmed.length > 120 || /[\r\n]/.test(trimmed)) return "";
  return trimmed;
}

export interface TabSearchStoreState {
  readonly entries: Readonly<Record<string, TabSearchEntry>>;
  getEntry: (scopeKey: string | null | undefined, tabId: string) => TabSearchEntry;
  openSearch: (scopeKey: string | null | undefined, tabId: string, selectedText?: string | null) => void;
  closeSearch: (scopeKey: string | null | undefined, tabId: string) => void;
  setQuery: (scopeKey: string | null | undefined, tabId: string, query: string) => void;
  toggleOption: (scopeKey: string | null | undefined, tabId: string, option: TabSearchToggleOption) => void;
  stepMatch: (scopeKey: string | null | undefined, tabId: string, delta: 1 | -1, total: number) => void;
  setActiveIndex: (scopeKey: string | null | undefined, tabId: string, index: number, reveal?: boolean) => void;
  cycleDiffScope: (scopeKey: string | null | undefined, tabId: string) => void;
  toggleSheetScope: (scopeKey: string | null | undefined, tabId: string) => void;
  pruneToAliveKeys: (aliveKeys: ReadonlySet<string>) => void;
  clearAll: () => void;
}

export function createTabSearchStore() {
  return create<TabSearchStoreState>((set, get) => ({
    entries: {},

    getEntry(scopeKey, tabId) {
      if (!tabId) return DEFAULT_TAB_SEARCH_ENTRY;
      return get().entries[buildTabSearchKey(scopeKey, tabId)] ?? DEFAULT_TAB_SEARCH_ENTRY;
    },

    openSearch(scopeKey, tabId, selectedText) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      const picked = sanitizeInitialSearchSelection(selectedText);
      set(state => {
        const prev = state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY;
        const queryChanged = Boolean(picked && picked !== prev.query);
        const next: TabSearchEntry = {
          ...prev,
          open: true,
          query: picked || prev.query,
          activeIndex: queryChanged ? 0 : prev.activeIndex,
          focusSeq: prev.focusSeq + 1,
          revealSeq: queryChanged ? prev.revealSeq + 1 : prev.revealSeq,
        };
        return { entries: { ...state.entries, [key]: next } };
      });
    },

    closeSearch(scopeKey, tabId) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      set(state => {
        const prev = state.entries[key];
        if (!prev || !prev.open) return state;
        return { entries: { ...state.entries, [key]: { ...prev, open: false } } };
      });
    },

    setQuery(scopeKey, tabId, query) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      set(state => {
        const prev = state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY;
        if (prev.query === query && prev.open) return state;
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...prev,
              open: true,
              query,
              activeIndex: 0,
              revealSeq: prev.revealSeq + 1,
            },
          },
        };
      });
    },

    toggleOption(scopeKey, tabId, option) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      set(state => {
        const prev = state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY;
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...prev,
              [option]: !prev[option],
              activeIndex: 0,
              revealSeq: prev.revealSeq + 1,
            },
          },
        };
      });
    },

    stepMatch(scopeKey, tabId, delta, total) {
      if (!tabId || total <= 0) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      set(state => {
        const prev = state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY;
        const base = Math.max(0, Math.min(total - 1, prev.activeIndex));
        const nextIndex = (base + delta + total) % total;
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...prev,
              activeIndex: nextIndex,
              revealSeq: prev.revealSeq + 1,
            },
          },
        };
      });
    },

    setActiveIndex(scopeKey, tabId, index, reveal = false) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      set(state => {
        const prev = state.entries[key];
        if (!prev) return state;
        const safeIdx = Math.max(0, Math.trunc(index));
        if (prev.activeIndex === safeIdx && !reveal) return state;
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...prev,
              activeIndex: safeIdx,
              revealSeq: reveal ? prev.revealSeq + 1 : prev.revealSeq,
            },
          },
        };
      });
    },

    cycleDiffScope(scopeKey, tabId) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      const order: ReadonlyArray<TabSearchDiffScope> = ["all", "add", "del"];
      set(state => {
        const prev = state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY;
        const nextScope = order[(order.indexOf(prev.diffScope) + 1) % order.length] ?? "all";
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...prev,
              diffScope: nextScope,
              activeIndex: 0,
              revealSeq: prev.revealSeq + 1,
            },
          },
        };
      });
    },

    toggleSheetScope(scopeKey, tabId) {
      if (!tabId) return;
      const key = buildTabSearchKey(scopeKey, tabId);
      set(state => {
        const prev = state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY;
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...prev,
              sheetScope: prev.sheetScope === "all" ? "current" : "all",
              activeIndex: 0,
              revealSeq: prev.revealSeq + 1,
            },
          },
        };
      });
    },

    pruneToAliveKeys(aliveKeys) {
      set(state => {
        const keys = Object.keys(state.entries);
        if (keys.length === 0) return state;
        let removed = false;
        const nextEntries: Record<string, TabSearchEntry> = {};
        for (const key of keys) {
          if (aliveKeys.has(key)) {
            const entry = state.entries[key];
            if (entry) nextEntries[key] = entry;
          } else {
            removed = true;
          }
        }
        return removed ? { entries: nextEntries } : state;
      });
    },

    clearAll() {
      set(state => (Object.keys(state.entries).length === 0 ? state : { entries: {} }));
    },
  }));
}

export type TabSearchStoreHook = ReturnType<typeof createTabSearchStore>;

export const useTabSearchStore = createTabSearchStore();

export function useScopedTabSearchEntry(
  scopeKey: string | null | undefined,
  tabId: string,
  searchStore: TabSearchStoreHook = useTabSearchStore,
): TabSearchEntry {
  const key = buildTabSearchKey(scopeKey, tabId);
  return searchStore(state => (tabId ? (state.entries[key] ?? DEFAULT_TAB_SEARCH_ENTRY) : DEFAULT_TAB_SEARCH_ENTRY));
}

/**
 * 订阅 readerStore 生命周期：当标签被关闭或 authEpoch 重置时，同步回收已失效标签的搜索记录。
 */
export function bindTabSearchPruningToReaderStore(readerStore: ReaderStoreHook, searchStore: TabSearchStoreHook = useTabSearchStore): () => void {
  let prevAuthEpoch = readerStore.getState().authEpoch;
  return readerStore.subscribe(state => {
    if (state.authEpoch !== prevAuthEpoch) {
      prevAuthEpoch = state.authEpoch;
      searchStore.getState().clearAll();
      return;
    }
    const alive = new Set<string>();
    for (const session of Object.values(state.sessions)) {
      for (const tab of session.tabs) {
        alive.add(buildTabSearchKey(session.scopeKey, tab.id));
      }
    }
    searchStore.getState().pruneToAliveKeys(alive);
  });
}
