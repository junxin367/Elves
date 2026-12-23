import { type MutableRefObject, useEffect, useMemo, useState } from "react";
import { type ActiveGoalSnapshot, type ConversationPaneProps, type PromptEditorHandle, resolveComposerHasBackgroundTasks } from "../conversation/index";
import type { AuthControllerState } from "../runtime/authController";
import { type ComposerDraftPayload, isComposerDraftEmpty } from "../runtime/composerController";
import { executeScheduledMessageWithdrawToDraft, insertWorkspaceFileMentionFromMenu, shouldBlockClaudeGoalToggleWithAttachments } from "../useWorkspaceRootAux";
import { type SideSessionViewProps, createSideQuoteMessageHandler, type useSideSessionMeta } from "./SideSessionViewParts";
import { resolveSideActiveGoalSnapshot, useSideLocalFileMenu } from "./useSideLocalFileMenu";

type SideSessionMetaLike = ReturnType<typeof useSideSessionMeta>;

export function useSideSessionOverlayState(params: {
  readonly missing: boolean;
  readonly checking: boolean;
  readonly sideExpiredMode: string | null;
  readonly paneOnline: boolean;
  readonly threadId: string;
  readonly rawThread: Record<string, unknown> | null | undefined;
  readonly sessionCapabilities: AuthControllerState["capabilities"];
}) {
  // 按 6072e9be6 恢复（LP-0122 / LP-0605）：解析侧边会话目标与线程级能力，供顶部紧凑目标条展示 AGY 只读卡与 Codex/Claude 停止按钮。
  const sideActiveGoal = useMemo<ActiveGoalSnapshot | null>(() => resolveSideActiveGoalSnapshot(params.rawThread?.goal), [params.rawThread?.goal]);
  const sideThreadCapabilities = useMemo<Readonly<Record<string, boolean | undefined>> | null>(() => {
    const caps = params.rawThread?.capabilities;
    if (!caps || typeof caps !== "object" || Array.isArray(caps)) return null;
    return caps as Readonly<Record<string, boolean | undefined>>;
  }, [params.rawThread?.capabilities]);
  const sideHasBackgroundTasks =
    !params.missing &&
    !params.checking &&
    !params.sideExpiredMode &&
    resolveComposerHasBackgroundTasks({
      creating: false,
      connected: params.paneOnline,
      selectedThreadId: params.threadId || null,
      thread: params.rawThread ?? null,
      sessionCapabilities: params.sessionCapabilities,
    });
  return { sideActiveGoal, sideThreadCapabilities, sideHasBackgroundTasks };
}

export function useSideQuoteMessageHandler(params: {
  readonly threadId: string;
  readonly isReadOnly: boolean;
  readonly canSideQuote: boolean;
  readonly sideDraftRef: MutableRefObject<ComposerDraftPayload>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
  readonly expandComposerForQuoteRef: MutableRefObject<((opts?: { readonly expandApproval?: boolean }) => void) | null>;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}) {
  const { threadId, isReadOnly, canSideQuote, sideDraftRef, editorHandleRef, expandComposerForQuoteRef, updateDraft, onNotice } = params;
  return useMemo(
    () =>
      canSideQuote
        ? createSideQuoteMessageHandler({
            threadId,
            readOnly: isReadOnly,
            canAdd: canSideQuote,
            getDraft: () => sideDraftRef.current,
            getEditorHandle: () => editorHandleRef.current,
            updateDraft,
            expandComposer: () => expandComposerForQuoteRef.current?.({ expandApproval: true }),
            onNotice,
          })
        : undefined,
    [canSideQuote, editorHandleRef, expandComposerForQuoteRef, isReadOnly, onNotice, sideDraftRef, threadId, updateDraft],
  );
}

export function useSideScheduledAndFileBindings(params: {
  readonly props: SideSessionViewProps;
  readonly threadId: string;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly meta: SideSessionMetaLike;
  readonly missing: boolean;
  readonly sideDraftRef: MutableRefObject<ComposerDraftPayload>;
  readonly editorHandleRef: MutableRefObject<PromptEditorHandle | null>;
  readonly updateDraft: (updater: (prev: ComposerDraftPayload) => ComposerDraftPayload) => void;
  readonly onOpenFile?: (path: string, line?: number | null) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}) {
  const { props, threadId, rawThread, meta, missing, sideDraftRef, editorHandleRef, updateDraft, onOpenFile, onNotice } = params;
  const sideProjectId = typeof rawThread?.projectId === "string" ? rawThread.projectId.trim() : "";
  const sideLocalFileMenu = useSideLocalFileMenu({
    props,
    threadId,
    rawThread,
    isReadOnly: meta.isReadOnly,
    onOpenFile,
    onQuoteFileMention: (quotePath, isDir, sourceProjectId) => {
      insertWorkspaceFileMentionFromMenu({
        relPath: quotePath,
        isDirectory: isDir,
        sourceProjectId: sourceProjectId ?? sideProjectId,
        inMobileFullScreen: false,
        readOnly: meta.isReadOnly,
        editorHandle: editorHandleRef.current,
        updateDraft,
        showNotice: (msg, isError) => onNotice?.(msg, isError),
      });
    },
  });
  const [, setSideScheduledTick] = useState(0);
  const scheduledMsgCtrl = props.scheduledMessages;
  const sideSupportsScheduled = !meta.isEphemeral && props.authState.capabilities.scheduledMessages === true;
  const sideSupportsScheduledWithdrawal =
    sideSupportsScheduled &&
    (props.authState.capabilities.scheduledMessageWithdrawal === true || props.authState.capabilities.scheduledMessageEditing === true);
  useEffect(() => {
    if (!scheduledMsgCtrl) return;
    return scheduledMsgCtrl.subscribe(() => setSideScheduledTick(v => v + 1));
  }, [scheduledMsgCtrl]);
  useEffect(() => {
    if (!scheduledMsgCtrl || !sideSupportsScheduled || !threadId || !meta.paneOnline) return;
    void scheduledMsgCtrl.reloadScheduledMessages(threadId, { onlyIfNeeded: true, allowNonSelectedThread: true });
  }, [meta.paneOnline, scheduledMsgCtrl, sideSupportsScheduled, threadId]);
  const sideScheduledItems = sideSupportsScheduled && threadId && !missing && scheduledMsgCtrl ? scheduledMsgCtrl.getItemsForThread(threadId) : [];

  const handleToggleGoalMode = () => {
    if (shouldBlockClaudeGoalToggleWithAttachments(meta.backend, sideDraftRef.current.goalMode === true, sideDraftRef.current.attachments, onNotice)) {
      return;
    }
    updateDraft(p => ({ ...p, goalMode: !p.goalMode }));
  };
  const handleCancelScheduledMessage =
    sideSupportsScheduled && scheduledMsgCtrl
      ? (itemId: string) => {
          const target = sideScheduledItems.find(entry => entry.id === itemId);
          void scheduledMsgCtrl.cancelScheduledMessage(target ?? { id: itemId, threadId: threadId || undefined });
        }
      : undefined;
  const handleEditScheduledMessage =
    sideSupportsScheduledWithdrawal && scheduledMsgCtrl
      ? (item: ConversationPaneProps["scheduledMessages"] extends readonly (infer T)[] | undefined ? T : never) => {
          void executeScheduledMessageWithdrawToDraft({
            item,
            scheduledMsgCtrl,
            getCurrentDraft: () => sideDraftRef.current,
            isDraftEmpty: isComposerDraftEmpty,
            allowNonSelectedThread: true,
            onApplyDraft: nextDraft => {
              updateDraft(() => nextDraft);
              editorHandleRef.current?.focus?.();
            },
          });
        }
      : undefined;

  return {
    sideLocalFileMenu,
    sideSupportsScheduled,
    sideScheduledItems,
    handleToggleGoalMode,
    handleCancelScheduledMessage,
    handleEditScheduledMessage,
  };
}
