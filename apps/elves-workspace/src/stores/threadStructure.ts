import { useCallback, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";
import { type ThreadLiveSlice, useThreadLiveStore } from "./threadLiveStore";
import { readLiveTurnItemDisplayText } from "./threadStructureModel";

const NOOP_UNSUBSCRIBE = () => {};
const NOOP_SUBSCRIBE = () => NOOP_UNSUBSCRIBE;

/**
 * 阶段 2-1：订阅会话结构切片（轮次列表、条目列表、元数据、队列与运行状态），
 * 流式输出的正文纯文本增量不触发订阅者重渲，由正在输出的条目组件经 `useLiveItemText` 独立更新。
 */
export function useThreadStructure(threadId: string | null | undefined): ThreadLiveSlice | undefined {
  return useThreadLiveStore(state => (threadId ? state.structureByThreadId[threadId] : undefined));
}

/**
 * 非订阅实时读取指定条目的最新展示文本（含 Goal 哨兵剥离），供流式途中点击复制/引用或首字绘制核对使用。
 */
export function getLiveItemDisplayText(
  threadId: string | null | undefined,
  itemId: string | null | undefined,
  fallbackText: string,
  streaming = false,
  turnId?: string | null,
): string {
  if (!threadId || !itemId) return fallbackText;
  return readLiveTurnItemDisplayText(useThreadLiveStore.getState().byThreadId[threadId], itemId, fallbackText, streaming, turnId);
}

/**
 * 阶段 2-1：正在流式输出的正文条目独立订阅自身文本；
 * 非流式条目（enabled=false）走常量空订阅，零监听、零重渲。
 */
export function useLiveItemText(
  threadId: string | null | undefined,
  itemId: string | null | undefined,
  fallbackText: string,
  enabled: boolean,
  turnId?: string | null,
): string {
  const activeThreadId = enabled && threadId ? threadId : "";
  const activeItemId = enabled && itemId ? itemId : "";
  const activeTurnId = typeof turnId === "string" && turnId.trim() ? turnId.trim() : null;
  const subscribe = useCallback(
    (listener: () => void) =>
      activeThreadId && activeItemId ? useThreadLiveStore.getState().subscribeLiveItemText(activeThreadId, activeItemId, listener) : NOOP_UNSUBSCRIBE,
    [activeItemId, activeThreadId],
  );
  const getSnapshot = useCallback(
    () => (activeThreadId && activeItemId ? getLiveItemDisplayText(activeThreadId, activeItemId, fallbackText, true, activeTurnId) : fallbackText),
    [activeItemId, activeThreadId, activeTurnId, fallbackText],
  );
  return useSyncExternalStore(activeThreadId && activeItemId ? subscribe : NOOP_SUBSCRIBE, getSnapshot, () => fallbackText);
}

/**
 * 阶段 2-1：消息气泡仅在用户消息需要解析行内 Skill 时订阅线程所属 instanceId，避免助手消息及历史气泡随整个 thread 变化全量重渲。
 */
export function useThreadSkillInstanceId(threadId: string | null | undefined, enabled: boolean): string | null {
  return useThreadLiveStore(state => {
    if (!enabled || !threadId) return null;
    const raw = state.byThreadId[threadId]?.thread?.instanceId;
    return typeof raw === "string" && raw.trim() ? raw : null;
  });
}

export interface ThreadEditMetaSnapshot {
  readonly id: string;
  readonly backend: string | null;
  readonly instanceId: string | null;
  readonly cwd: string;
  readonly model: string | undefined;
  readonly reasoningEffort: string | undefined;
  readonly supportsHistoryEdit: boolean;
  readonly revertsFiles: boolean | undefined;
  readonly supportsMessageEditModelSettings: boolean;
}

const EMPTY_THREAD_EDIT_META: ThreadEditMetaSnapshot = Object.freeze({
  id: "",
  backend: null,
  instanceId: null,
  cwd: "",
  model: undefined,
  reasoningEffort: undefined,
  supportsHistoryEdit: false,
  revertsFiles: undefined,
  supportsMessageEditModelSettings: false,
});

/**
 * 阶段 2-1：行内消息编辑器仅订阅编辑能力与上下文相关的稳定字段，隔离无关线程元数据（tokenUsage/readState/priority 等）抖动。
 */
export function useThreadEditMeta(threadId: string | null | undefined): ThreadEditMetaSnapshot {
  return useThreadLiveStore(
    useShallow(state => {
      const thread = threadId ? state.byThreadId[threadId]?.thread : null;
      if (!thread) return EMPTY_THREAD_EDIT_META;
      const caps = thread.capabilities;
      return {
        id: thread.id,
        backend: typeof thread.backend === "string" ? thread.backend : null,
        instanceId: typeof thread.instanceId === "string" && thread.instanceId.trim() ? thread.instanceId : null,
        cwd: typeof thread.cwd === "string" ? thread.cwd : "",
        model: typeof thread.model === "string" ? thread.model : undefined,
        reasoningEffort: typeof thread.reasoningEffort === "string" ? thread.reasoningEffort : undefined,
        supportsHistoryEdit: caps?.messageEditHistory === true,
        revertsFiles: typeof caps?.messageEditRevertsFiles === "boolean" ? caps.messageEditRevertsFiles : undefined,
        supportsMessageEditModelSettings: caps?.messageEditModelSettings === true,
      };
    }),
  );
}
