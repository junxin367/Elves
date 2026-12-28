import { create } from "zustand";
import type { SlashAutocompleteItem } from "../workspace/conversation/composerAutocompleteModel";
import type { ComposerMetricsSnapshot } from "../workspace/conversation/composerFooterHelpers";
import type { ExternalQuotaSummary } from "../workspace/useWorkspaceRootAux";
import type { SideSessionMenuSnapshot } from "../workspace/reader/changesModels";
import type { ReaderBackgroundTaskItem } from "../workspace/reader/readerTypes";
import type { WorkspaceConnectionIndicatorState } from "../workspace/shell/openInModel";

export interface MainConnectionIndicatorSlice {
  readonly connected: boolean;
  readonly connecting?: boolean;
  readonly reconnecting?: boolean;
  readonly rttMs?: number | null;
  readonly probing?: boolean;
  readonly channels?: WorkspaceConnectionIndicatorState["channels"];
}

export interface MainSkillsSlice {
  readonly items: readonly SlashAutocompleteItem[];
  readonly loading: boolean;
  readonly errorMessage: string;
}

export interface MainSideMenuSlice {
  readonly ownerThreadId: string | null;
  readonly snapshot: SideSessionMenuSnapshot | null;
  readonly prevSnapshot: SideSessionMenuSnapshot | null;
  readonly syncedBackgroundTasks: readonly ReaderBackgroundTaskItem[] | null;
  readonly backgroundListError: string;
}

export interface WorkspaceAuxStoreState {
  readonly skills: MainSkillsSlice;
  readonly sideMenu: MainSideMenuSlice;
  readonly composerMetricsByThread: Readonly<Record<string, ComposerMetricsSnapshot | null>>;
  readonly quotaSummary: ExternalQuotaSummary | null;
  readonly connectionIndicator: MainConnectionIndicatorSlice | null;
  readonly setSkills: (patch: Partial<MainSkillsSlice>) => void;
  readonly setSideMenu: (updater: Partial<MainSideMenuSlice> | ((prev: MainSideMenuSlice) => MainSideMenuSlice)) => void;
  readonly setComposerMetrics: (threadId: string | null | undefined, value: ComposerMetricsSnapshot | null) => void;
  readonly setQuotaSummary: (summary: ExternalQuotaSummary | null) => void;
  readonly setConnectionIndicator: (next: MainConnectionIndicatorSlice | null) => void;
  readonly reset: () => void;
}

const EMPTY_SLASH_ITEMS: readonly SlashAutocompleteItem[] = Object.freeze([]);

const INITIAL_SKILLS: MainSkillsSlice = Object.freeze({
  items: EMPTY_SLASH_ITEMS,
  loading: false,
  errorMessage: "",
});

const INITIAL_SIDE_MENU: MainSideMenuSlice = Object.freeze({
  ownerThreadId: null,
  snapshot: null,
  prevSnapshot: null,
  syncedBackgroundTasks: null,
  backgroundListError: "",
});

function sameSkillsSlice(a: MainSkillsSlice, b: MainSkillsSlice): boolean {
  return a.loading === b.loading && a.errorMessage === b.errorMessage && (a.items === b.items || (a.items.length === 0 && b.items.length === 0));
}

function sameSideMenuSlice(a: MainSideMenuSlice, b: MainSideMenuSlice): boolean {
  return (
    a.ownerThreadId === b.ownerThreadId &&
    a.snapshot === b.snapshot &&
    a.prevSnapshot === b.prevSnapshot &&
    a.backgroundListError === b.backgroundListError &&
    (a.syncedBackgroundTasks === b.syncedBackgroundTasks ||
      (Array.isArray(a.syncedBackgroundTasks) &&
        Array.isArray(b.syncedBackgroundTasks) &&
        a.syncedBackgroundTasks.length === 0 &&
        b.syncedBackgroundTasks.length === 0))
  );
}

/**
 * 阶段 2-3：主会话低优先级附属状态独立 Store（技能列表、关联会话与后台任务菜单、会话 Token/耗时指标、外部额度摘要）。
 * 各自独立订阅、独立更新，不再因每到一项附属数据而触发 WorkspaceRootApp 整页重算。
 */
export const useWorkspaceAuxStore = create<WorkspaceAuxStoreState>()((set, get) => ({
  skills: INITIAL_SKILLS,
  sideMenu: INITIAL_SIDE_MENU,
  composerMetricsByThread: {},
  quotaSummary: null,
  connectionIndicator: null,

  setSkills: patch => {
    const prev = get().skills;
    const next: MainSkillsSlice = {
      items: patch.items !== undefined ? (patch.items.length === 0 ? EMPTY_SLASH_ITEMS : patch.items) : prev.items,
      loading: patch.loading !== undefined ? patch.loading : prev.loading,
      errorMessage: patch.errorMessage !== undefined ? patch.errorMessage : prev.errorMessage,
    };
    if (sameSkillsSlice(prev, next)) return;
    set({ skills: next });
  },

  setSideMenu: updater => {
    const prev = get().sideMenu;
    const next = typeof updater === "function" ? updater(prev) : { ...prev, ...updater };
    if (sameSideMenuSlice(prev, next)) return;
    set({ sideMenu: next });
  },

  setComposerMetrics: (rawThreadId, value) => {
    const key = typeof rawThreadId === "string" && rawThreadId.trim() ? rawThreadId.trim() : "$new";
    const prevMap = get().composerMetricsByThread;
    if (Object.hasOwn(prevMap, key) && Object.is(prevMap[key], value)) return;
    set({ composerMetricsByThread: { ...prevMap, [key]: value } });
  },

  setQuotaSummary: summary => {
    if (Object.is(get().quotaSummary, summary)) return;
    set({ quotaSummary: summary });
  },

  setConnectionIndicator: next => {
    const prev = get().connectionIndicator;
    if (
      prev === next ||
      (prev &&
        next &&
        prev.connected === next.connected &&
        prev.connecting === next.connecting &&
        prev.reconnecting === next.reconnecting &&
        prev.rttMs === next.rttMs &&
        prev.probing === next.probing &&
        prev.channels === next.channels)
    ) {
      return;
    }
    set({ connectionIndicator: next });
  },

  reset: () => {
    set({
      skills: INITIAL_SKILLS,
      sideMenu: INITIAL_SIDE_MENU,
      composerMetricsByThread: {},
      quotaSummary: null,
      connectionIndicator: null,
    });
  },
}));

export function useMainSkillsState(enabled = true): MainSkillsSlice {
  return useWorkspaceAuxStore(state => (enabled ? state.skills : INITIAL_SKILLS));
}

export function useMainSideMenuState(enabled = true): MainSideMenuSlice {
  return useWorkspaceAuxStore(state => (enabled ? state.sideMenu : INITIAL_SIDE_MENU));
}

export function useMainComposerMetrics(threadId: string | null | undefined, enabled = true): ComposerMetricsSnapshot | null {
  const key = threadId && threadId.trim() ? threadId.trim() : "$new";
  return useWorkspaceAuxStore(state => (enabled ? (state.composerMetricsByThread[key] ?? null) : null));
}

export function useMainQuotaSummary(enabled = true): ExternalQuotaSummary | null {
  return useWorkspaceAuxStore(state => (enabled ? state.quotaSummary : null));
}

export function useMainConnectionIndicator(enabled = true): MainConnectionIndicatorSlice | null {
  return useWorkspaceAuxStore(state => (enabled ? state.connectionIndicator : null));
}
