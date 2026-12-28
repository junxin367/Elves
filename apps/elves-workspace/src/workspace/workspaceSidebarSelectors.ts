import { useShallow } from "zustand/react/shallow";
import { type SessionStoreState, type SidebarState, useSessionStore } from "../stores/sessionStore";
import type { NewChatProjectOption } from "./conversation/ComposerBanners";
import { projectSidebarData } from "./workspaceViewProjectors";

export interface SelectedSidebarThreadMeta {
  readonly id: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly backend?: string;
  readonly instanceId?: string;
  readonly wslDistribution?: string;
  readonly projectId?: string;
  readonly forkedFromThreadId?: string;
  readonly forkedFromTitle?: string;
}

export type SidebarProjectOption = NewChatProjectOption;

const EMPTY_PROJECTS: readonly SidebarProjectOption[] = Object.freeze([]);

function findRawSidebarThread(
  sidebar: SidebarState | null,
  threadId: string,
): { readonly thread: Record<string, unknown>; readonly projectId?: string } | null {
  if (!sidebar || !threadId) return null;
  for (const item of sidebar.threads ?? []) {
    if (item.id === threadId) return { thread: item as unknown as Record<string, unknown> };
  }
  for (const item of sidebar.pinned ?? []) {
    if (item.id === threadId) return { thread: item as unknown as Record<string, unknown> };
  }
  for (const project of sidebar.projects ?? []) {
    for (const item of project.threads ?? []) {
      if (item.id === threadId) {
        return { thread: item as unknown as Record<string, unknown>, projectId: project.id };
      }
    }
  }
  return null;
}

/**
 * 阶段 2-3 / 2-1：仅订阅当前选中会话在侧栏中的稳定展示摘要（不含 updatedAt/status/unread 等高频抖动字段），
 * 避免后台或流式期间的 remote/sidebarChanged 触发根组件整页重算。
 */
export function useSelectedSidebarThreadMeta(creating: boolean, selectedThreadId: string | null): SelectedSidebarThreadMeta | null {
  return useSessionStore(
    useShallow(state => {
      if (creating || !selectedThreadId) return null;
      const hit = findRawSidebarThread(state.sidebar, selectedThreadId);
      if (!hit) return null;
      const t = hit.thread;
      const directProjectId = typeof t.projectId === "string" && t.projectId ? t.projectId : undefined;
      return {
        id: selectedThreadId,
        ...(typeof t.title === "string" ? { title: t.title } : {}),
        ...(typeof t.cwd === "string" ? { cwd: t.cwd } : {}),
        ...(typeof t.backend === "string" ? { backend: t.backend } : {}),
        ...(typeof t.instanceId === "string" ? { instanceId: t.instanceId } : {}),
        ...(typeof t.wslDistribution === "string" ? { wslDistribution: t.wslDistribution } : {}),
        ...(directProjectId || hit.projectId ? { projectId: directProjectId || hit.projectId } : {}),
        ...(typeof t.forkedFromThreadId === "string" ? { forkedFromThreadId: t.forkedFromThreadId } : {}),
        ...(typeof t.forkedFromTitle === "string" ? { forkedFromTitle: t.forkedFromTitle } : {}),
      };
    }),
  );
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSidebarProjects(prev: readonly SidebarProjectOption[], next: readonly SidebarProjectOption[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a.id !== b.id || a.name !== b.name || a.path !== b.path || a.cwd !== b.cwd || a.synthetic !== b.synthetic || !sameStringArray(a.roots, b.roots)) {
      return false;
    }
  }
  return true;
}

let cachedSidebarRef: SidebarState | null = null;
let cachedProjectsList: readonly SidebarProjectOption[] = EMPTY_PROJECTS;

/**
 * 阶段 2-3 / 2-1 + 验收修复（Carbon C3）：纯函数缓存选择器，不经渲染期 ref 读写（兼容 React Compiler 优化）；
 * 仅在项目列表本身（增删、改名、path/cwd/roots/synthetic）变化时更新引用，普通会话刷新或流式更新零重渲染。
 */
export function selectSidebarProjectsList(state: Pick<SessionStoreState, "sidebar">): readonly SidebarProjectOption[] {
  const sidebar = state.sidebar;
  if (sidebar === cachedSidebarRef) return cachedProjectsList;
  cachedSidebarRef = sidebar;
  const rawProjects = sidebar?.projects;
  if (!rawProjects || rawProjects.length === 0) {
    cachedProjectsList = EMPTY_PROJECTS;
    return EMPTY_PROJECTS;
  }
  const next: SidebarProjectOption[] = projectSidebarData(sidebar).projects;
  if (sameSidebarProjects(cachedProjectsList, next)) return cachedProjectsList;
  cachedProjectsList = next;
  return next;
}

export function useSidebarProjectsList(): readonly SidebarProjectOption[] {
  return useSessionStore(selectSidebarProjectsList);
}

export function readLiveProjectedSidebarData() {
  return projectSidebarData(useSessionStore.getState().sidebar);
}
