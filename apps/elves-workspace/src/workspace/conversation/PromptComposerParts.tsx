import { showToast } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { session as coreSession } from "../../protocol/core/state";
import { reportSendSubmitBlocked } from "../../protocol/composer/send-timing";
import { useSessionStore } from "../../stores/sessionStore";
import { selectThreadMeta, useThreadLiveStore } from "../../stores/threadLiveStore";
import { isThreadFastSaving, isThreadPermissionsSaving, subscribeComposerSavingState } from "../runtime/composerController";
import { type PromptEditorApprovalElement, blurPromptForApproval } from "./ComposerBanners";
import { usePromptOptimizationSlashReset } from "./PromptComposerControls";
import { buildEscapedMenuSuppressionEntry } from "./composerAutocompleteModel";
import { buildPromptComposerRuntimeView, withBackgroundTaskPlaceholder } from "./composerViewModel";
import type { SendDisposition } from "./conversationModel";
import {
  type PromptComposerSendControls,
  type PromptFocusSnapshotElement,
  createPromptFocusSnapshotController,
  evaluatePromptComposerPreSubmitGuard,
  resolvePromptComposerSendControls,
} from "./promptComposerGuards";
import {
  type ComposerApprovalFocusContext,
  type ComposerApprovalFocusPromptLike,
  type PromptComposerExtendedProps,
  readBrowserClipboardPayload,
  resolveComposerStagedCapabilities,
  resolvePromptComposerThreadId,
} from "./promptComposerModel";
import type { PromptComposerProps, PromptEditorDocSnapshot, PromptEditorHandle } from "./promptComposerTypes";
import { notifyPromptEndFocusSync } from "./prosemirrorPromptBridge";
import { applyPastedCodexSkills, applyPastedInlineMentions, indexKnownSkillsByPath, type usePromptComposerHandlers } from "./usePromptComposerHandlers";
import { createPromptContextMenuPasteHandler, isTouchShortcutDevice, useProseMirrorLifecycle } from "./usePromptComposerLifecycle";

/** 按 6072e9be6 恢复（LP-0478 / LP-0480 / LP-0481 / LP-0482 / LP-0483 / LP-0484）：结合 Store 元数据与 props 推导输入区视图快照、主按钮动作、模型按钮禁用态、动态 placeholder 与菜单门控能力。 */
export function usePromptComposerViewState(props: PromptComposerProps, hasSubmittableContent: boolean) {
  const mainSelectedThreadId = useSessionStore(state => state.selectedThreadId);
  const selectedThreadId = resolvePromptComposerThreadId(props, mainSelectedThreadId);
  const activeThreadMeta = useThreadLiveStore(selectThreadMeta(selectedThreadId));
  const sessionCaps = (coreSession?.capabilities ?? null) as Readonly<Record<string, unknown>> | null;
  const threadMeta = activeThreadMeta as Readonly<Record<string, unknown>> | null;
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of props.projects ?? []) map.set(p.id, p.name);
    return map;
  }, [props.projects]);

  const viewState = useMemo(
    () =>
      buildPromptComposerRuntimeView(props, {
        hasSubmittableContent,
        selectedThreadId,
        sessionCapabilities: sessionCaps,
        threadMeta,
      }),
    [hasSubmittableContent, props, selectedThreadId, sessionCaps, threadMeta],
  );
  // 按 6072e9be6 恢复（LP-0482）：即使显式传入 props.placeholder，活跃后台任务也统一拼接「后台任务执行中，」前缀
  const rawPlaceholder = props.placeholder?.trim() || viewState.viewModel.promptPlaceholder;
  const placeholder = withBackgroundTaskPlaceholder(rawPlaceholder, viewState.effectiveHasBackgroundTasks && !props.creating);

  return {
    ...viewState,
    selectedThreadId,
    threadMeta,
    placeholder,
    projectNameById,
    ...resolveComposerStagedCapabilities(props, sessionCaps),
  };
}

/**
 * 按 6072e9be6 恢复（LP-0348）：在编辑器 DOM 上挂载 handleContextMenuPaste 供 TextContextMenu 右键粘贴调用，
 * 硬离线返回 { handled: false } 委托原生纯文本剪贴板，在线走桌面附件桥接/HTML芯片/Codex Skill 芯片并带跨 await 守卫。
 */
export function usePromptContextMenuPasteBinding(params: {
  readonly paneId?: string;
  readonly pmMounted: boolean;
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly composerContainerRef: React.RefObject<HTMLFormElement | null>;
  readonly backend: PromptComposerProps["backend"];
  readonly isPromptDisabled: boolean;
  readonly connected: boolean;
  readonly editingQueued?: boolean;
  readonly skills: NonNullable<PromptComposerProps["skills"]>;
  readonly fileMentions: NonNullable<PromptComposerProps["fileMentions"]>;
  readonly inlineQuotes: NonNullable<PromptComposerProps["inlineQuotes"]>;
  readonly allowGoalBadge?: boolean;
  readonly allowScheduledBadge?: boolean;
  readonly allowCompactBadge?: boolean;
  readonly hasTopQuotes?: boolean;
  readonly onSetGoalMode?: (next: boolean) => void;
  readonly onSetScheduledAt?: (ms: number | null) => void;
  readonly onSetCompactMode?: (next: boolean) => void;
  readonly slashItems: NonNullable<PromptComposerProps["slashItems"]>;
  readonly onSelectSkillItem?: PromptComposerProps["onSelectSkillItem"];
  readonly onSelectFileMentionItem?: PromptComposerProps["onSelectFileMentionItem"];
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly pasteFromClipboardBridge: () => Promise<boolean>;
  readonly restoreEditorFocus: () => void;
}) {
  const versionRef = useRef(0);
  const latestRef = useRef(params);
  latestRef.current = params;

  useEffect(() => {
    versionRef.current += 1;
    const container = params.composerContainerRef.current;
    const pmHost = params.pmHostRef.current;
    const targets = new Set<HTMLElement>();
    if (pmHost) {
      targets.add(pmHost);
      const editable = pmHost.querySelector<HTMLElement>('[contenteditable="true"]');
      if (editable) targets.add(editable);
    }
    const ta = container?.querySelector<HTMLElement>('[data-role="prompt-textarea"]');
    if (ta) targets.add(ta);
    if (targets.size === 0) return;

    let disposed = false;
    const handler = createPromptContextMenuPasteHandler({
      isDisposed: () => disposed,
      isConnectedElement: () => Array.from(targets).some(el => el.isConnected !== false),
      isPromptDisabled: () => latestRef.current.isPromptDisabled,
      isPaneConnected: () => latestRef.current.connected,
      getVersion: () => versionRef.current,
      getBackend: () => latestRef.current.backend,
      getEditingQueued: () => latestRef.current.editingQueued,
      onFocusEditor: () => latestRef.current.restoreEditorFocus(),
      readClipboardPayload: async () => {
        const attached = await latestRef.current.pasteFromClipboardBridge();
        if (attached) return { handled: true, attached: true };
        return readBrowserClipboardPayload();
      },
      onApplyPastedInlineMentions: parsed => {
        const cur = latestRef.current;
        return applyPastedInlineMentions(parsed as Parameters<typeof applyPastedInlineMentions>[0], {
          pmHost: cur.pmHostRef.current,
          backend: cur.backend,
          knownSkillsById: indexKnownSkillsByPath(cur.slashItems),
          existingSkills: cur.skills,
          existingFileMentions: cur.fileMentions,
          existingInlineQuotes: cur.inlineQuotes,
          allowGoalBadge: cur.allowGoalBadge !== false,
          allowScheduledBadge: cur.allowScheduledBadge !== false,
          allowCompactBadge: cur.allowCompactBadge !== false,
          hasTopQuotes: cur.hasTopQuotes === true,
          onSelectSkillItem: cur.onSelectSkillItem,
          onSelectFileMentionItem: cur.onSelectFileMentionItem,
          onSetGoalMode: cur.onSetGoalMode,
          onSetScheduledAt: cur.onSetScheduledAt,
          onSetCompactMode: cur.onSetCompactMode,
          onNotice: cur.onNotice,
        });
      },
      onApplyPastedSkills: parsed => {
        const cur = latestRef.current;
        return applyPastedCodexSkills(parsed as Parameters<typeof applyPastedCodexSkills>[0], {
          pmHost: cur.pmHostRef.current,
          backend: cur.backend,
          knownSkillsById: indexKnownSkillsByPath(cur.slashItems),
          existingSkills: cur.skills,
          onSelectSkillItem: cur.onSelectSkillItem,
          onNotice: cur.onNotice,
        });
      },
    });
    for (const el of targets) {
      (el as HTMLElement & { handleContextMenuPaste?: typeof handler }).handleContextMenuPaste = handler;
    }
    return () => {
      disposed = true;
      versionRef.current += 1;
      for (const el of targets) {
        const rec = el as HTMLElement & { handleContextMenuPaste?: typeof handler };
        if (rec.handleContextMenuPaste === handler) delete rec.handleContextMenuPaste;
      }
    };
  }, [params.composerContainerRef, params.paneId, params.pmHostRef, params.pmMounted]);
}

/** 汇总发送按钮控制态与前置提交守卫（含 fast/permissions 保存态订阅与额度/目标/引用拦截） */
export function usePromptComposerSubmitAction(params: {
  readonly props: PromptComposerExtendedProps;
  readonly viewState: ReturnType<typeof usePromptComposerViewState>;
  readonly isDisabled: boolean;
  readonly isPromptDisabled: boolean;
  readonly hasSubmittableContent: boolean;
  readonly sendDisposition: SendDisposition;
  readonly submitCurrentPrompt: (options?: { readonly sendModeOverride?: "steer" }) => void;
}) {
  const { props, viewState, isDisabled, isPromptDisabled, hasSubmittableContent, sendDisposition, submitCurrentPrompt } = params;
  const { backend, capabilities, text, skills = [], fileMentions = [], inlineQuotes = [], sending = false } = props;

  const sessionCaps = (coreSession?.capabilities ?? null) as Readonly<Record<string, unknown>> | null;
  const [, setSavingTick] = useState(0);
  useEffect(() => subscribeComposerSavingState(() => setSavingTick(v => v + 1)), []);
  const activeSavingThreadId = props.creating ? null : viewState.selectedThreadId;
  // 按 6072e9be6 修复（LP-0207）：仅实际写入保存 Fast（saving）阻塞发送，避免模型目录冷启动 loading 态误锁发送按钮。
  const effectiveFastSaving = Boolean(props.fastSaving === true || props.fastMode?.saving === true || isThreadFastSaving(activeSavingThreadId));
  const effectivePermissionsSaving = Boolean(
    props.permissionsSaving === true || props.permissionSaving === true || isThreadPermissionsSaving(activeSavingThreadId),
  );
  // 按 6072e9be6 恢复（LP-0087 C2-0044）：effectiveGoalAllowed 仅表示能力级支持，
  // 已有目标等运行态阻断经 goalReason 单独拦截，避免手打 `/goal ...` 漏检而直接发往 /api/action/send。
  const effectiveGoalAllowed = viewState.goalSupported;
  const quoteConflictReason = viewState.viewModel.quoteConflictReason;
  const hasValidScheduled = typeof props.scheduledAtMs === "number" && Number.isFinite(props.scheduledAtMs) && props.scheduledAtMs > 0;
  const effectiveQuotaLimited =
    !props.creating &&
    !props.editingQueued &&
    !hasValidScheduled &&
    (props.quotaLimited === true || viewState.threadMeta?.quotaLimited === true || viewState.viewModel.blockedBy === "quota-limited");
  const effectiveQuotaLimitedReason = effectiveQuotaLimited ? viewState.viewModel.sendTitle || "当前额度受限，暂无法立即发送" : "";
  const hasRealPendingReceipt = (props.pendingReceipts ?? []).some(item => item.kind !== "failed_recovery" && item.kind !== "instance_disabled");

  const sendControls = resolvePromptComposerSendControls({
    isDisabled,
    isPromptDisabled,
    sending,
    showStopButton: viewState.showStopButton,
    hasSubmittableContent,
    isSteerAction: viewState.viewModel.sendIconKind === "steer",
    sendDisposition,
    sendStatusText: props.sendStatusText || viewState.viewModel.sendingLabel,
    quoteConflictReason,
    compacting: props.compacting === true,
    compactionQueueSendSupported: sessionCaps?.compactionQueueSend !== false,
    goalMode: viewState.viewModel.goalMode,
    goalAllowed: effectiveGoalAllowed,
    goalReason: props.goalDisabledReason ?? "",
    scheduledAtMs: props.scheduledAtMs,
    supportsScheduled: props.supportsScheduled,
    fastSaving: effectiveFastSaving,
    permissionsSaving: effectivePermissionsSaving,
    blockedBy: viewState.viewModel.blockedBy,
    quotaLimited: effectiveQuotaLimited,
    quotaLimitedReason: effectiveQuotaLimitedReason,
    editingMessage: props.editingMessage === true,
    editingQueued: props.editingQueued === true,
    queuedEditState: props.queuedEditState,
    activeEditId: props.activeEditId,
    pendingEditRequest: props.pendingEditRequest,
    unsupportedImages: viewState.viewModel.unsupportedImages,
    unsupportedFiles: viewState.viewModel.unsupportedFiles,
    unsupportedProjectless: viewState.viewModel.blockedBy === "project-required",
    readOnly: Boolean(capabilities.readOnly || props.readOnly === true),
    connected: props.connected ?? true,
    deleting: props.deleting === true,
    instanceDisabled: props.instanceDisabled === true,
    pendingReceipt: hasRealPendingReceipt,
  });

  const handleSubmitCurrentPrompt = useCallback(
    (submitOptions?: { readonly sendModeOverride?: "steer" }) => {
      // 按 6072e9be6 恢复（LP-0479 / LP-0081 / LP-0536 / LP-0061 / LP-0087 / LP-0405）：统一拦截集中门禁（编辑态/fast/permissions/quota/图片/文件/目标/引用/AGY控制命令）。
      const guard = evaluatePromptComposerPreSubmitGuard({
        backend,
        text,
        skills,
        fileMentions,
        inlineQuotes,
        goalMode: viewState.viewModel.goalMode,
        goalAllowed: effectiveGoalAllowed,
        goalReason: props.goalDisabledReason ?? "",
        scheduledAtMs: props.scheduledAtMs,
        supportsScheduled: props.supportsScheduled,
        quoteConflictReason,
        fastSaving: effectiveFastSaving,
        permissionsSaving: effectivePermissionsSaving,
        quotaLimited: effectiveQuotaLimited,
        quotaLimitedReason: effectiveQuotaLimitedReason,
        editingMessage: props.editingMessage === true,
        editingQueued: props.editingQueued === true,
        hasSubmittableContent,
        unsupportedImages: viewState.viewModel.unsupportedImages,
        unsupportedFiles: viewState.viewModel.unsupportedFiles,
        unsupportedProjectless: viewState.viewModel.blockedBy === "project-required",
        readOnly: Boolean(capabilities.readOnly || props.readOnly === true),
        connected: props.connected ?? true,
        deleting: props.deleting === true,
        pendingReceipt: hasRealPendingReceipt,
      });
      if (!guard.allowed) {
        reportSendSubmitBlocked({
          action: props.creating ? "create" : "send",
          backend,
          stage: "composer_submit",
          reasonCode: guard.code || "guard_blocked",
          blockedBy: sendControls.blockedBy || undefined,
          creating: Boolean(props.creating),
          instanceId: props.selectedInstanceId || undefined,
          threadId: props.creating ? null : viewState.selectedThreadId,
          hasProjectId: Boolean(props.selectedProjectId?.trim()),
          hasSubmittableContent,
          connected: props.connected ?? true,
          sending,
          disabled: isDisabled,
          isPromptDisabled,
          readOnly: Boolean(capabilities.readOnly || props.readOnly === true),
          hasPendingReceipt: hasRealPendingReceipt,
          promptChars: text.length,
          quoteCount: (props.quotes?.length ?? 0) + inlineQuotes.length,
          silent: false,
          reason: guard.reason,
        });
        showToast(guard.reason, { variant: guard.isError ? "error" : "info" });
        return;
      }
      submitCurrentPrompt(submitOptions);
    },
    [
      backend,
      capabilities.readOnly,
      effectiveFastSaving,
      effectiveGoalAllowed,
      effectivePermissionsSaving,
      effectiveQuotaLimited,
      effectiveQuotaLimitedReason,
      fileMentions,
      hasRealPendingReceipt,
      hasSubmittableContent,
      inlineQuotes,
      props.connected,
      props.deleting,
      props.editingMessage,
      props.editingQueued,
      props.goalDisabledReason,
      props.readOnly,
      props.scheduledAtMs,
      props.supportsScheduled,
      quoteConflictReason,
      skills,
      submitCurrentPrompt,
      text,
      viewState.viewModel.blockedBy,
      viewState.viewModel.goalMode,
      viewState.viewModel.unsupportedFiles,
      viewState.viewModel.unsupportedImages,
    ],
  );

  return {
    effectiveFastSaving,
    effectivePermissionsSaving,
    quoteConflictReason,
    sendControls,
    handleSubmitCurrentPrompt,
  };
}

/** 构造审批紧凑态与编辑区空白点击恢复聚焦上下文 */
export function usePromptComposerApprovalFocusContext(params: {
  readonly compactForDock: boolean;
  readonly isPromptDisabled: boolean;
  readonly onComposerFocusIntent?: () => void;
  readonly isDisposedRef: React.RefObject<boolean>;
  readonly recentFormPointerAtRef: React.RefObject<number>;
  readonly pointerExpandedCompactSummaryRef: React.RefObject<boolean>;
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly pmHandleRef: React.RefObject<PromptEditorHandle | null>;
  readonly composerContainerRef: React.RefObject<HTMLFormElement | null>;
  readonly resolvePromptEditorEl: () => (HTMLElement & ComposerApprovalFocusPromptLike) | null;
}): ComposerApprovalFocusContext {
  const {
    compactForDock,
    isPromptDisabled,
    onComposerFocusIntent,
    isDisposedRef,
    recentFormPointerAtRef,
    pointerExpandedCompactSummaryRef,
    pmHostRef,
    pmHandleRef,
    composerContainerRef,
    resolvePromptEditorEl,
  } = params;

  const latestApprovalFocusRef = useRef({
    compactForDock,
    isPromptDisabled,
    onComposerFocusIntent,
  });
  latestApprovalFocusRef.current = {
    compactForDock,
    isPromptDisabled,
    onComposerFocusIntent,
  };

  return useMemo<ComposerApprovalFocusContext>(
    () => ({
      isDisposed: () => isDisposedRef.current,
      isCompactForApproval: () => latestApprovalFocusRef.current.compactForDock,
      isPromptDisabled: () => latestApprovalFocusRef.current.isPromptDisabled,
      getPromptElement: resolvePromptEditorEl,
      getRecentFormPointerAt: () => recentFormPointerAtRef.current,
      setRecentFormPointerAt: ts => {
        recentFormPointerAtRef.current = ts;
      },
      setPointerExpandedCompactSummary: expanded => {
        pointerExpandedCompactSummaryRef.current = expanded;
      },
      consumePointerExpandedCompactSummary: () => {
        const prev = pointerExpandedCompactSummaryRef.current;
        pointerExpandedCompactSummaryRef.current = false;
        return prev;
      },
      onExpandApproval: () => {
        latestApprovalFocusRef.current.onComposerFocusIntent?.();
      },
      focusEditorUserEdit: prompt => {
        const ts = Date.now();
        prompt._authorizedEditFocusAt = ts;
        const pmHost = pmHostRef.current as (HTMLDivElement & PromptEditorApprovalElement) | null;
        if (pmHost && pmHost !== (prompt as unknown)) pmHost._authorizedEditFocusAt = ts;
        if (pmHandleRef.current?.focus) {
          pmHandleRef.current.focus();
          return true;
        }
        prompt.focus?.({ preventScroll: true });
        return true;
      },
      focusEditorPassiveRestore: prompt => {
        if (
          isDisposedRef.current ||
          latestApprovalFocusRef.current.isPromptDisabled ||
          latestApprovalFocusRef.current.compactForDock ||
          prompt.isConnected === false ||
          prompt.disabled ||
          prompt.closest?.(".composer.is-compact-for-approval") ||
          prompt.closest?.("[hidden],[inert]") ||
          (typeof document !== "undefined" && document.querySelector?.("dialog[open]"))
        ) {
          return false;
        }
        prompt._authorizedEditFocusAt = 0;
        if (pmHandleRef.current?.focus) {
          pmHandleRef.current.focus();
          return true;
        }
        prompt.focus?.({ preventScroll: true });
        return true;
      },
      findFirstEnabledQuotePill: () =>
        composerContainerRef.current?.querySelector<HTMLElement>(".composer-context-bar .quote-pill-main:not(:disabled)") ??
        composerContainerRef.current?.querySelector<HTMLElement>(".quote-pill-main:not(:disabled)") ??
        null,
    }),
    [composerContainerRef, isDisposedRef, pmHandleRef, pmHostRef, pointerExpandedCompactSummaryRef, recentFormPointerAtRef, resolvePromptEditorEl],
  );
}

/** 挂载后台焦点快照控制器、审批紧凑态主动踢焦与禁用恢复后的末尾聚焦同步 */
export function usePromptComposerFocusSnapshotEffect(params: {
  readonly isSidePane?: boolean;
  readonly connected?: boolean;
  readonly creating?: boolean;
  readonly compactForDock: boolean;
  readonly isPromptDisabled: boolean;
  readonly pmMounted: boolean;
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly composerContainerRef: React.RefObject<HTMLFormElement | null>;
}) {
  const { isSidePane, connected, creating, compactForDock, isPromptDisabled, pmMounted, pmHostRef, composerContainerRef } = params;

  // 按 6072e9be6 恢复（LP-0575）：输入框从禁用恢复或编辑器就绪时同步等待中的切会话末尾聚焦请求。
  useEffect(() => {
    if (!isPromptDisabled && pmMounted) {
      notifyPromptEndFocusSync();
    }
  }, [isPromptDisabled, pmMounted]);

  // 按 6072e9be6 恢复（LP-0241）：进入审批紧凑态时经 blurPromptForApproval 主动移出编辑器焦点，防止后台焦点快照误记录
  useEffect(() => {
    if (!compactForDock) return;
    const container = composerContainerRef.current;
    if (!container) return;
    const editorEl =
      pmHostRef.current?.querySelector<HTMLElement>('[contenteditable="true"]') ??
      pmHostRef.current ??
      container.querySelector<HTMLElement>('[data-role="prompt-textarea"]');
    blurPromptForApproval(editorEl as unknown as PromptEditorApprovalElement | null);
  }, [compactForDock, composerContainerRef, pmHostRef]);

  // 按 6072e9be6 恢复（LP-0317）：主面板挂载后台焦点快照控制器，切会话/换授权/弹窗/禁用/主动聚焦他处后立即失效，不抢焦点。
  useEffect(() => {
    if (isSidePane || typeof document === "undefined" || typeof window === "undefined") return;
    const getEditorEl = (): HTMLElement | null =>
      pmHostRef.current?.querySelector<HTMLElement>('[contenteditable="true"]') ??
      composerContainerRef.current?.querySelector<HTMLElement>('[data-role="prompt-textarea"]') ??
      null;
    const ctrl = createPromptFocusSnapshotController({
      doc: document,
      win: window,
      isAuthenticated: () => Boolean(coreSession || connected !== false),
      getPromptElement: () => getEditorEl() as PromptFocusSnapshotElement | null,
      getContextKey: () => {
        const st = useSessionStore.getState();
        const device = (coreSession as { readonly device?: { readonly id?: string; readonly createdAtMs?: number } } | null)?.device;
        return {
          threadId: st.selectedThreadId ?? null,
          selectionToken: creating ? "$new" : (st.selectedThreadId ?? ""),
          scope: `${device?.id ?? "local"}:${device?.createdAtMs ?? 0}`,
        };
      },
      readSelection: el => {
        const textarea = el as unknown as HTMLTextAreaElement;
        if (typeof textarea.selectionStart === "number" && typeof textarea.selectionEnd === "number") {
          return { start: textarea.selectionStart, end: textarea.selectionEnd };
        }
        // 按 6072e9be6 恢复（LP-0254）：contenteditable / ProseMirror 编辑器切后台前克隆 DOM Range，切回前台原样恢复。
        const domSel = window.getSelection?.();
        if (domSel && domSel.rangeCount > 0) {
          const range = domSel.getRangeAt(0);
          const node = el as unknown as Node;
          if (node.contains?.(range.startContainer) && node.contains?.(range.endContainer)) {
            return { range: range.cloneRange() };
          }
        }
        return null;
      },
      focusEditor: (el, opts) => {
        el.focus?.({ preventScroll: true });
        const active = document.activeElement;
        const node = el as unknown as Element;
        const isActiveInside = active === node || (Boolean(active) && typeof node.contains === "function" && node.contains(active));
        if (opts.requireActiveAfterFocus && !isActiveInside) return false;
        const sel = opts.selection as { readonly start?: number; readonly end?: number; readonly range?: Range } | null;
        const textarea = el as unknown as HTMLTextAreaElement;
        if (sel && typeof sel.start === "number" && typeof sel.end === "number" && typeof textarea.setSelectionRange === "function") {
          textarea.setSelectionRange(sel.start, sel.end);
        } else if (sel?.range && node.contains?.(sel.range.startContainer) && node.contains?.(sel.range.endContainer)) {
          const domSel = window.getSelection?.();
          if (domSel) {
            domSel.removeAllRanges();
            domSel.addRange(sel.range.cloneRange());
          }
        }
        return true;
      },
    });
    return () => ctrl.dispose();
  }, [composerContainerRef, connected, creating, isSidePane, pmHostRef, pmMounted]);
}

/** 编排编辑器生命周期、互斥补全关闭、焦点恢复、右键粘贴绑定与后台焦点快照 */
export function usePromptComposerEditorRuntime(params: {
  readonly props: PromptComposerExtendedProps;
  readonly placeholder: string;
  readonly projectNameById: ReadonlyMap<string, string>;
  readonly currentDocSnapshot: PromptEditorDocSnapshot;
  readonly currentDocSignature: string;
  readonly isPromptDisabled: boolean;
  readonly compactForDock: boolean;
  readonly allowGoalBadge?: boolean;
  readonly allowScheduledBadge?: boolean;
  readonly allowCompactBadge?: boolean;
  readonly hasTopQuotes?: boolean;
  readonly sendControls: PromptComposerSendControls;
  readonly handlers: ReturnType<typeof usePromptComposerHandlers>;
  readonly effectiveOnNotice?: (message: string, isError?: boolean) => void;
  readonly handleSubmitCurrentPrompt: (options?: { readonly sendModeOverride?: "steer" }) => void;
  readonly pmHostRef: React.RefObject<HTMLDivElement | null>;
  readonly composerContainerRef: React.RefObject<HTMLFormElement | null>;
  readonly isDisposedRef: React.RefObject<boolean>;
  readonly recentFormPointerAtRef: React.RefObject<number>;
  readonly pointerExpandedCompactSummaryRef: React.RefObject<boolean>;
}) {
  const {
    props,
    placeholder,
    projectNameById,
    currentDocSnapshot,
    currentDocSignature,
    isPromptDisabled,
    compactForDock,
    allowGoalBadge,
    allowScheduledBadge,
    allowCompactBadge,
    hasTopQuotes,
    sendControls,
    handlers,
    effectiveOnNotice,
    handleSubmitCurrentPrompt,
    pmHostRef,
    composerContainerRef,
    isDisposedRef,
    recentFormPointerAtRef,
    pointerExpandedCompactSummaryRef,
  } = params;
  const { paneId, backend, capabilities, text, onTextChange, skills = [], fileMentions = [], inlineQuotes = [], sendShortcut = "ctrl_enter" } = props;

  // 按 6072e9be6 恢复（LP-0532 / LP-0475）：互斥关闭当前 Slash/@ 补全浮层。
  const closeAutocompleteMenus = useCallback(() => {
    const activeQuery = handlers.activeTriggerQuery;
    if (!activeQuery) return;
    const entry = buildEscapedMenuSuppressionEntry(activeQuery, text, backend);
    if (activeQuery.trigger === "/") handlers.setEscapedSlash(entry);
    else handlers.setEscapedAt(entry);
  }, [backend, handlers.activeTriggerQuery, handlers.setEscapedAt, handlers.setEscapedSlash, text]);

  const closeFileMentionMenu = useCallback(() => {
    const activeQuery = handlers.activeTriggerQuery;
    if (!activeQuery || activeQuery.trigger !== "@") return;
    handlers.setEscapedAt(buildEscapedMenuSuppressionEntry(activeQuery, text, backend));
  }, [backend, handlers.activeTriggerQuery, handlers.setEscapedAt, text]);

  usePromptOptimizationSlashReset(props.promptOptimization, text.length, handlers.resetSlashSuppression, handlers.setCaretPos);

  // ProseMirror 在同一按键下会先随 onDocChanged 同步上报选区，随后浏览器 selectionchange 再以完全相同的选区回调一次；
  // 去重同值选区回调，避免每次按键白白触发第二次 PromptComposer 重渲染。
  const lastSelectionStateRef = useRef<{
    readonly caretOffset: number;
    readonly selectionEnd: number;
    readonly empty: boolean;
    readonly minStart: number | null;
    readonly tokenOffsetsKey: string;
  } | null>(null);
  const lastSelectionHandlerRef = useRef(handlers.handleSelectionChanged);
  useLayoutEffect(() => {
    lastSelectionHandlerRef.current = handlers.handleSelectionChanged;
    if (lastSelectionStateRef.current && lastSelectionStateRef.current.caretOffset !== handlers.caretPos) {
      lastSelectionStateRef.current = null;
    }
  });
  const handleDeduplicatedSelectionChanged = useCallback((info: Parameters<typeof handlers.handleSelectionChanged>[0]) => {
    const selectionEnd = typeof info.selectionEnd === "number" ? info.selectionEnd : info.caretOffset;
    const empty = info.empty !== false;
    const minStart = typeof info.minStart === "number" && Number.isFinite(info.minStart) ? info.minStart : null;
    const tokenOffsetsKey = info.tokenOffsets && info.tokenOffsets.size > 0 ? Array.from(info.tokenOffsets).join(",") : "";
    const prev = lastSelectionStateRef.current;
    if (
      prev &&
      prev.caretOffset === info.caretOffset &&
      prev.selectionEnd === selectionEnd &&
      prev.empty === empty &&
      prev.minStart === minStart &&
      prev.tokenOffsetsKey === tokenOffsetsKey
    ) {
      return;
    }
    lastSelectionStateRef.current = { caretOffset: info.caretOffset, selectionEnd, empty, minStart, tokenOffsetsKey };
    lastSelectionHandlerRef.current(info);
  }, []);

  // 按 6072e9be6 恢复（LP-0188 / LP-0064）：ProseMirror 生命周期受业务禁用态及队列取回 starting 约束，硬离线与压缩中队列编辑保持可编辑不踢焦。
  const { pmMounted, pmHandleRef } = useProseMirrorLifecycle({
    pmHostRef,
    externalHandleRef: props.editorHandleRef,
    createPromptEditor: props.createPromptEditor,
    backend,
    capabilities,
    placeholder,
    isDisabled: sendControls.promptDisabled,
    sendShortcut,
    currentDocSnapshot,
    currentDocSignature,
    resolveProjectName: id => projectNameById.get(id) ?? "",
    getCurrentProjectId: () => props.selectedProjectId ?? "",
    onTextChange,
    onEditorSnapshotSync: props.onEditorSnapshotSync,
    onSelectionChanged: handleDeduplicatedSelectionChanged,
    onKeydown: handlers.handleProseMirrorKeyDown,
    onCompositionStart: () => {
      handlers.handleCompositionStart();
      props.onComposerCompositionChange?.(true);
    },
    onCompositionEnd: () => {
      handlers.handleCompositionEnd();
      props.onComposerCompositionChange?.(false);
    },
    onUndoAtEmptyHistory: handlers.handleUndoAtEmptyHistory,
    compactForDock,
    getRecentFormPointerAt: () => recentFormPointerAtRef.current,
    onComposerFocusIntent: props.onComposerFocusIntent,
    onComposerBlur: props.onComposerBlur,
    onSubmit: handleSubmitCurrentPrompt,
  });

  const resolvePromptEditorEl = useCallback((): (HTMLElement & ComposerApprovalFocusPromptLike) | null => {
    const el =
      pmHostRef.current?.querySelector<HTMLElement>('[contenteditable="true"]') ??
      pmHostRef.current ??
      composerContainerRef.current?.querySelector<HTMLElement>('[data-role="prompt-textarea"]') ??
      null;
    return el as (HTMLElement & ComposerApprovalFocusPromptLike) | null;
  }, [composerContainerRef, pmHostRef]);

  const approvalFocusContext = usePromptComposerApprovalFocusContext({
    compactForDock,
    isPromptDisabled,
    onComposerFocusIntent: props.onComposerFocusIntent,
    isDisposedRef,
    recentFormPointerAtRef,
    pointerExpandedCompactSummaryRef,
    pmHostRef,
    pmHandleRef,
    composerContainerRef,
    resolvePromptEditorEl,
  });

  // 按 6072e9be6 恢复（LP-0527）：选择模型或思考深度关闭菜单后恢复编辑器焦点（触屏/存在模态弹窗/禁用态不抢焦）。
  const restoreEditorFocus = useCallback(() => {
    if (isPromptDisabled || isTouchShortcutDevice()) return;
    if (typeof document !== "undefined" && document.querySelector?.("dialog[open]")) return;
    props.onComposerFocusIntent?.();
    const editorEl = resolvePromptEditorEl();
    if (editorEl) editorEl._authorizedEditFocusAt = Date.now();
    if (pmHandleRef.current?.focus) {
      pmHandleRef.current.focus();
      return;
    }
    editorEl?.focus({ preventScroll: true });
  }, [isPromptDisabled, pmHandleRef, props, resolvePromptEditorEl]);

  usePromptContextMenuPasteBinding({
    paneId,
    pmMounted,
    pmHostRef,
    composerContainerRef,
    backend,
    isPromptDisabled,
    connected: props.connected ?? true,
    editingQueued: props.editingQueued,
    skills,
    fileMentions,
    inlineQuotes,
    allowGoalBadge,
    allowScheduledBadge,
    allowCompactBadge,
    hasTopQuotes,
    onSetGoalMode: next => {
      if (!next) props.onClearGoalMode?.();
      else if (!props.goalMode) props.onToggleGoalMode?.();
    },
    onSetScheduledAt: props.onSetScheduledAt,
    onSetCompactMode: next => {
      if (!next) props.onClearCompactMode?.();
      else if (!props.compactMode) props.onToggleCompactMode?.();
    },
    slashItems: props.slashItems ?? [],
    onSelectSkillItem: props.onSelectSkillItem,
    onSelectFileMentionItem: props.onSelectFileMentionItem,
    onNotice: effectiveOnNotice,
    pasteFromClipboardBridge: handlers.pasteFromClipboardBridge,
    restoreEditorFocus,
  });

  usePromptComposerFocusSnapshotEffect({
    isSidePane: props.isSidePane,
    connected: props.connected,
    creating: props.creating,
    compactForDock,
    isPromptDisabled,
    pmMounted,
    pmHostRef,
    composerContainerRef,
  });

  return { pmMounted, pmHandleRef, closeAutocompleteMenus, closeFileMentionMenu, resolvePromptEditorEl, approvalFocusContext, restoreEditorFocus };
}
