import type { OpenReaderTabInput, ReaderSessionState, ReaderTab } from "./readerTypes";

/*
 * 手机端阅读器整页来源栈记忆与防环辅助：
 * - null 表示从会话页直达（返回会话）；
 * - string 表示从对应列表/详情标签进入（仅回溯该来源标签，找不到回会话）；
 * - 复用已有标签时避免形成 fileA -> fileB -> fileA 循环栈。
 */

export function isMobileTabAncestor(tabs: ReadonlyArray<ReaderTab>, candidateAncestorId: string, startId: string): boolean {
  const visited = new Set<string>();
  let cursorId: string | null | undefined = startId;
  while (cursorId && !visited.has(cursorId)) {
    if (cursorId === candidateAncestorId) return true;
    visited.add(cursorId);
    const current = tabs.find(item => item.id === cursorId);
    cursorId = current?.mobileParentTabId;
  }
  return false;
}

export function resolveNextMobileParentTabId(params: {
  readonly existingSession: ReaderSessionState;
  readonly input: OpenReaderTabInput;
  readonly shouldActivate: boolean;
  readonly shouldAutoOpen: boolean;
  readonly replaceIdx: number;
  readonly targetTabId?: string;
  readonly prevTab?: ReaderTab;
}): string | null | undefined {
  const { existingSession, input, shouldActivate, shouldAutoOpen, replaceIdx, targetTabId, prevTab } = params;
  const sanitizeCandidate = (candidate: string | null | undefined): string | null | undefined => {
    if (candidate === null || candidate === undefined) return null;
    const trimmed = candidate.trim();
    if (!trimmed || (targetTabId && trimmed === targetTabId)) return null;
    if (targetTabId && isMobileTabAncestor(existingSession.tabs, targetTabId, trimmed)) {
      return prevTab ? prevTab.mobileParentTabId : null;
    }
    return trimmed;
  };
  if (input.mobileParentTabId !== undefined) {
    return sanitizeCandidate(input.mobileParentTabId);
  }
  if (!shouldActivate || !shouldAutoOpen) {
    return prevTab ? prevTab.mobileParentTabId : null;
  }
  if (!existingSession.open) return null;
  if (replaceIdx >= 0) {
    const replacedTab = existingSession.tabs[replaceIdx];
    return sanitizeCandidate(replacedTab?.mobileParentTabId ?? null);
  }
  const currentActiveId = existingSession.activeTabId;
  if (currentActiveId && currentActiveId !== targetTabId) {
    return sanitizeCandidate(currentActiveId);
  }
  return prevTab ? prevTab.mobileParentTabId : null;
}
