import { type MutableRefObject, useState } from "react";
import { type StoreApi, type UseBoundStore, create } from "zustand";
import { areDraftContentsEqual } from "../workspace/conversation/composerModelHelpers";
import type { ComposerDraftPayload } from "../workspace/runtime/composerController";

export interface SetComposerDraftOptions {
  readonly bumpRebindSeq?: boolean;
}

export interface ComposerDraftStoreState {
  readonly draft: ComposerDraftPayload;
  readonly rebindSeq: number;
  readonly setDraft: (next: ComposerDraftPayload, options?: SetComposerDraftOptions) => void;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => ComposerDraftPayload;
  readonly resetDraft: (options?: SetComposerDraftOptions) => ComposerDraftPayload;
}

export type ComposerDraftStoreHook = UseBoundStore<StoreApi<ComposerDraftStoreState>>;

export function createEmptyComposerDraft(): ComposerDraftPayload {
  return {
    text: "",
    fileMentions: [],
    skills: [],
    inlineQuotes: [],
    quotes: [],
    attachments: [],
    goalMode: false,
    scheduledAtMs: null,
  };
}

export const INITIAL_MAIN_COMPOSER_DRAFT: ComposerDraftPayload = createEmptyComposerDraft();

const boundMainDraftHandleRefs = new WeakSet<object>();

/**
 * 将主会话根组件持有的编辑器 ref 标记为由 `useComposerDraftStore` 托管，
 * 使主面板 `PromptComposer` 在首帧即可直接订阅草稿 Store，而侧边会话与独立单测仍保持纯 props 受控。
 */
export function bindMainComposerDraftHandleRef(ref: object): void {
  boundMainDraftHandleRefs.add(ref);
}

export function isMainComposerDraftHandleRef(ref: unknown): boolean {
  return Boolean(ref && typeof ref === "object" && boundMainDraftHandleRefs.has(ref));
}

export function useMainComposerDraftHandleRef<T = unknown>(): MutableRefObject<T | null> {
  const [ref] = useState<MutableRefObject<T | null>>(() => {
    const handleRef: MutableRefObject<T | null> = { current: null };
    bindMainComposerDraftHandleRef(handleRef);
    return handleRef;
  });
  return ref;
}

/**
 * 创建主会话输入区草稿独立 Store：
 * - 将高频按键更新的草稿正文与行内芯片状态移出 `WorkspaceRootApp`，按键仅重算输入区；
 * - 切会话/重绑时经 `rebindSeq` 推进通知提示词优化等监听方同步视图，不触发根组件全树重渲染。
 */
export function createComposerDraftStore(initialDraft: ComposerDraftPayload = INITIAL_MAIN_COMPOSER_DRAFT): ComposerDraftStoreHook {
  return create<ComposerDraftStoreState>()((set, get) => ({
    draft: initialDraft,
    rebindSeq: 0,
    setDraft: (next, options) => {
      const bump = options?.bumpRebindSeq === true;
      const prev = get();
      if (!bump && prev.draft === next) return;
      set(bump ? { draft: next, rebindSeq: prev.rebindSeq + 1 } : { draft: next });
    },
    updateDraft: updater => {
      const prev = get().draft;
      const next = updater(prev);
      if (next === prev || areDraftContentsEqual(prev, next)) return prev;
      set({ draft: next });
      return next;
    },
    resetDraft: options => {
      const empty = createEmptyComposerDraft();
      const bump = options?.bumpRebindSeq === true;
      set(state => (bump ? { draft: empty, rebindSeq: state.rebindSeq + 1 } : { draft: empty }));
      return empty;
    },
  }));
}

export const useComposerDraftStore: ComposerDraftStoreHook = createComposerDraftStore();

export const selectMainComposerDraft = (state: ComposerDraftStoreState): ComposerDraftPayload => state.draft;
export const selectMainComposerQuoteCount = (state: ComposerDraftStoreState): number => state.draft.quotes.length + state.draft.inlineQuotes.length;
export const selectMainComposerGoalMode = (state: ComposerDraftStoreState): boolean => Boolean(state.draft.goalMode);
export const selectMainComposerScheduledAtMs = (state: ComposerDraftStoreState): number | null => state.draft.scheduledAtMs;
export const selectMainComposerCompactMode = (state: ComposerDraftStoreState): boolean => Boolean(state.draft.scheduledAtMs && state.draft.compactMode);
export const selectMainComposerPermissionMode = (state: ComposerDraftStoreState): string | undefined => state.draft.permissionMode;
export const selectMainComposerPermissionBackend = (state: ComposerDraftStoreState): ComposerDraftPayload["permissionBackend"] => state.draft.permissionBackend;
