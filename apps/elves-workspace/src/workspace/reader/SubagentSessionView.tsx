import { StateBlock, StateStage } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isThreadSliceActive, workspaceStores } from "../../stores";
import { type ComposerModelCapability, type ConversationBackend, ConversationPane, createConversationPaneIdentity } from "../conversation/index";
import { createConversationController } from "../runtime/conversationController";
import type { RuntimeTransport } from "../runtime/runtimeTransport";
import { inferConversationBackend, projectTurnsToTranscript, readNonEmptyString } from "../workspaceViewProjectors";
import type { ReaderSessionSlotContext } from "./ReaderExtensionViews";

export interface SubagentSessionViewProps {
  readonly context: ReaderSessionSlotContext;
  readonly transport: RuntimeTransport;
  readonly fallbackBackend: ConversationBackend;
  readonly fallbackInstanceId: string;
  readonly fallbackInstanceLabel: string;
  readonly fallbackModelId: string;
  readonly fallbackReasoningEffort: string;
  readonly models: ReadonlyArray<ComposerModelCapability>;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly onCopyText?: (value: string) => void;
}

/**
 * 右侧多标签面板与手机整页共用的只读子智能体详情视图（同文档 ConversationPane 内核）：
 * - 独立通过 conversation.reloadThread(threadId) 拉取子智能体历史并订阅共享 liveStore，不切换主会话选中态或改写主草稿；
 * - 强制以 paneKind="subagent" + readOnly=true 实例化 ConversationPane，自动展示 36px SubagentMetaHeader 与只读正文，隐藏输入框、编辑与 Fork；
 * - 兼容 PC 右侧标签页与手机独立整页，点击文件引用交由所属子智能体上下文打开。
 */
export function SubagentSessionView({
  context,
  transport,
  fallbackBackend,
  fallbackInstanceId,
  fallbackInstanceLabel,
  fallbackModelId,
  fallbackReasoningEffort,
  models,
  isDesktopClient = false,
  isAndroidContainer = false,
  onCopyText,
}: SubagentSessionViewProps) {
  const { threadId, visible, tab, onOpenFile } = context;
  const threadSlice = workspaceStores.threadLive(state => (threadId ? state.byThreadId[threadId] : undefined));
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const loadedThreadRef = useRef<string>("");

  // 为当前只读子智能体标签实例化独立 paneKind="subagent" 的 ConversationController：
  // 独立维护 bindingEpoch / activeReads，绝不与主会话抢占读槽位、不触发主会话 stale 丢弃，也不改动主会话选中态。
  const subagentController = useMemo(
    () =>
      createConversationController({
        transport: {
          requestJson: (path, body, opts) =>
            transport.request(path, {
              method: body === undefined ? "GET" : "POST",
              body,
              signal: opts?.signal,
              idempotencyKey: opts?.idempotencyKey,
            }),
          isReadOnly: () => true,
        },
        paneKind: "subagent",
        paneId: `subagent-pane-${threadId || tab.id}`,
        initialThreadId: threadId || null,
      }),
    [tab.id, threadId, transport],
  );

  useEffect(() => {
    return () => {
      subagentController.dispose();
    };
  }, [subagentController]);

  const loadSubagentThread = useCallback(
    async (force = false) => {
      if (!threadId) return;
      if (!force && loadedThreadRef.current === threadId && threadSlice?.turns && threadSlice.turns.length > 0) return;
      setLoading(true);
      setErrorMessage(null);
      try {
        await subagentController.reloadThread(threadId);
        loadedThreadRef.current = threadId;
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "读取子智能体会话失败");
      } finally {
        setLoading(false);
      }
    },
    [subagentController, threadId, threadSlice?.turns],
  );

  useEffect(() => {
    if (!visible || !threadId) return;
    if (loadedThreadRef.current === threadId) return;
    void loadSubagentThread(false);
  }, [loadSubagentThread, threadId, visible]);

  const rawThread = threadSlice?.thread as Record<string, unknown> | undefined;
  const backend = useMemo<ConversationBackend>(() => {
    const rawKind = readNonEmptyString(rawThread?.backend) ?? readNonEmptyString(rawThread?.sessionType);
    return rawKind ? inferConversationBackend(rawKind) : fallbackBackend;
  }, [fallbackBackend, rawThread?.backend, rawThread?.sessionType]);

  const instanceId = readNonEmptyString(rawThread?.instanceId) ?? fallbackInstanceId;
  const instanceDisplayName = readNonEmptyString(rawThread?.instanceName) ?? fallbackInstanceLabel;
  const selectedModelId = readNonEmptyString(rawThread?.model) ?? fallbackModelId;
  const reasoningEffort = readNonEmptyString(rawThread?.reasoningEffort) ?? fallbackReasoningEffort;

  const pane = useMemo(
    () =>
      createConversationPaneIdentity({
        paneId: `subagent-pane-${threadId || tab.id}`,
        paneKind: "subagent",
        threadId: threadId || null,
        backend,
        instanceId,
        capabilityOverrides: { readOnly: true },
      }),
    [backend, instanceId, tab.id, threadId],
  );

  const items = useMemo(
    () => projectTurnsToTranscript(threadSlice?.turns, { backend, sessionPlan: threadSlice?.sessionPlan }),
    [backend, threadSlice?.sessionPlan, threadSlice?.turns],
  );
  const isRunning = isThreadSliceActive(threadSlice) || tab.subagentData?.status === "active";

  if (loading && items.length === 0) {
    return (
      <StateStage className="px-4">
        <StateBlock kind="loading" title={`正在读取子智能体：${tab.title}`} description="正在同步只读会话记录…" />
      </StateStage>
    );
  }

  return (
    <ConversationPane
      pane={pane}
      items={items}
      confirmedRunning={isRunning}
      isStreaming={isRunning}
      historyError={items.length === 0 ? errorMessage : null}
      onRetryHistory={() => void loadSubagentThread(true)}
      instanceDisplayName={instanceDisplayName}
      models={models}
      selectedModelId={selectedModelId}
      reasoningEffort={reasoningEffort}
      showUserMessageNavRail={false}
      onCopyMessageText={text => onCopyText?.(text)}
      onCopyCode={code => onCopyText?.(code)}
      onOpenFileLink={onOpenFile ? (path, line) => onOpenFile(path, line) : undefined}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      className="min-h-0 min-w-0 flex-1"
    />
  );
}
