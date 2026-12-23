import { showToast } from "@elves/ui";
import { isOpenableSkillPath, normalizeSkillFilePath } from "../../protocol/composer/composer-rules";
import { type PromptEditorApprovalElement, blurPromptForApproval, isUserInitiatedCompactFocus } from "./ComposerBanners";
import { normalizeFileMentionPath } from "./composerFileMentions";
import type { ComposerEditingQueuedRecord } from "./composerViewModel";
import type { PromptComposerProps, PromptEditorHandle } from "./promptComposerTypes";
import { getMountedProseMirrorRuntime } from "./prosemirrorPromptBridge";

export interface PromptComposerExtendedProps extends PromptComposerProps {
  readonly permissionPendingReason?: string | null;
  readonly permissionCatalogError?: string | null;
  readonly onPermissionOpenIntent?: () => void;
  readonly queuedEditState?: "starting" | "editing" | "" | null;
  readonly activeEditId?: string | null;
  readonly pendingEditRequest?: { readonly action?: string; readonly threadId?: string | null; readonly editId?: string | null } | null;
  readonly sendingPhase?: "sending" | "syncing" | "";
  readonly busyStopping?: boolean;
  readonly receiptSending?: boolean;
  readonly editingQueuedRecord?: ComposerEditingQueuedRecord | null;
  readonly sessionTypeEnabled?: boolean;
  readonly convertingStagedImages?: boolean;
  readonly fastSaving?: boolean;
  readonly permissionsSaving?: boolean;
  readonly permissionSaving?: boolean;
  readonly guards?: unknown;
  readonly guardSnapshot?: unknown;
  readonly quotaLimited?: boolean;
  readonly queuedCount?: number;
  readonly queuePaused?: boolean;
  readonly nativeDefaultsLoading?: boolean;
  readonly readOnly?: boolean;
  readonly editingMessage?: boolean;
  readonly isStreaming?: boolean;
  readonly compactionInProgress?: boolean;
  readonly compactionSendReason?: string;
  // 按 6072e9be6 恢复（LP-0474）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:142-172，支持粘贴 Skill 16 项上限与去重提示。
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0474）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:142-172。
 * 解析输入区统一提示回调：优先使用显式 onNotice，未单独传入时复用主会话透传的 onCopyImageNotice（指向全局 showNotice）。
 */
export function resolvePromptComposerNoticeHandler(
  props: Pick<PromptComposerExtendedProps, "onNotice" | "onCopyImageNotice">,
): ((message: string, isError?: boolean) => void) | undefined {
  return props.onNotice ?? props.onCopyImageNotice;
}

function readThreadQueuedMessages(threadMeta: Readonly<Record<string, unknown>> | null | undefined): readonly Readonly<Record<string, unknown>>[] {
  const list = threadMeta?.queuedMessages;
  return Array.isArray(list) ? (list as readonly Readonly<Record<string, unknown>>[]) : [];
}

/**
 * 按 6072e9be6 恢复（LP-0123）：旧位置 assets/harness/features/composer/session-menu-controller.js:1950-1988。
 * 构造传给左侧 `+` 菜单的统一 UI-010 操作门禁快照，保持与定时发送弹窗、发送提交逻辑完全同源；
 * 若调用方已显式传入 guardSnapshot 则优先原样透传。
 */
export function buildPromptComposerAddMenuGuardSnapshot(
  props: PromptComposerExtendedProps,
  ctx: {
    readonly selectedThreadId?: string | null;
    readonly threadMeta?: Readonly<Record<string, unknown>> | null;
    readonly goalSupported: boolean;
    readonly sending: boolean;
    readonly queuedEditState: "" | "starting" | "editing";
    readonly permissionsSaving: boolean;
    readonly fastSaving: boolean;
  },
): unknown {
  if (props.guardSnapshot !== undefined && props.guardSnapshot !== null) return props.guardSnapshot;
  const queuedList = readThreadQueuedMessages(ctx.threadMeta);
  const queuedCount = typeof props.queuedCount === "number" ? props.queuedCount : queuedList.length;
  const hasQueuedMessages = queuedCount > 0;
  const queuePaused = props.queuePaused ?? queuedList.some(item => item?.paused === true || item?.manualPaused === true);
  const running = props.isStreaming === true || props.confirmedRunning === true;
  const creating = props.creating === true;
  const isSidePane = props.isSidePane === true;
  const scheduledSupported = Boolean(
    props.capabilities.canUseGoalAndSchedule && (props.supportsScheduled !== undefined ? props.supportsScheduled === true : true) && props.onSetScheduledAt,
  );
  // 用户明确要求：临时侧边会话不包含目标模式，仅能力显式开启的持久侧边支持。（LP-0085 按 6072e9be6 恢复）
  const goalVisible = Boolean(ctx.goalSupported && (!isSidePane || props.capabilities.canUseGoalAndSchedule));
  const instanceEnabled = props.instanceDisabled === true ? false : (props.sessionTypeEnabled ?? true);
  return {
    thread: ctx.threadMeta ?? null,
    threadId: ctx.selectedThreadId ?? null,
    connected: props.connected ?? true,
    instanceEnabled,
    readOnly: Boolean(props.capabilities.readOnly || props.readOnly === true),
    ownedElsewhere: props.externalWriter === true,
    closed: Boolean(props.sideExpiredMode),
    deleting: props.deleting === true,
    creating,
    hasThread: Boolean(ctx.selectedThreadId),
    backend: props.backend,
    running,
    compacting: props.compacting === true,
    busySending: ctx.sending,
    busyStopping: props.busyStopping === true,
    pendingReceipt: Boolean((props.pendingReceipts ?? []).some(item => item.kind !== "failed_recovery" && item.kind !== "instance_disabled")),
    quotaLimited: props.quotaLimited ?? Boolean(ctx.threadMeta?.quotaLimited),
    hasQueuedMessages,
    queuePaused,
    queuedCount,
    goalMode: props.goalMode === true,
    scheduling: props.scheduledAtMs !== undefined && props.scheduledAtMs !== null,
    scheduledAtMs: null,
    editingMessage: props.editingMessage === true,
    editingQueued: props.editingQueued === true,
    editingQueuedLoading: ctx.queuedEditState === "starting",
    isTemporarySideThread: isSidePane && !props.capabilities.canUseGoalAndSchedule,
    supportsScheduled: scheduledSupported,
    supportsGoal: goalVisible,
    permissionsSaving: ctx.permissionsSaving,
    fastSaving: ctx.fastSaving,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0504）：旧位置 assets/harness/features/composer/permissions.js:176-233。
 * 推导透传给 ComposerPermissionSelect 的完整状态参数，覆盖保存态、队列/运行等待、编辑态、待回执与全量禁用矩阵。
 */
export function resolvePromptComposerPermissionSelectProps(
  props: PromptComposerExtendedProps,
  ctx: {
    readonly selectedThreadId?: string | null;
    readonly threadMeta?: Readonly<Record<string, unknown>> | null;
    readonly isDisabled: boolean;
    readonly sending: boolean;
    readonly permissionsSaving: boolean;
  },
) {
  const queuedList = readThreadQueuedMessages(ctx.threadMeta);
  const queued = typeof props.queuedCount === "number" ? props.queuedCount > 0 : queuedList.length > 0;
  const waiting = props.isStreaming === true || props.confirmedRunning === true;
  const sessionInstanceEnabled = props.instanceDisabled === true ? false : props.sessionTypeEnabled;
  return {
    creating: props.creating === true,
    saving: ctx.permissionsSaving,
    queued,
    waiting,
    nativeDefaultsLoading: props.nativeDefaultsLoading === true,
    sessionInstanceEnabled,
    readOnly: Boolean(props.capabilities.readOnly || props.readOnly === true),
    connected: props.connected ?? true,
    busy: ctx.sending,
    stopping: props.busyStopping === true,
    hasPendingReceipt: Boolean((props.pendingReceipts ?? []).some(item => item.kind !== "failed_recovery" && item.kind !== "instance_disabled")),
    editingMessage: props.editingMessage === true,
    editingQueued: props.editingQueued === true,
    deleting: props.deleting === true,
    selectedThreadId: ctx.selectedThreadId ?? null,
    disabled: ctx.isDisabled,
  };
}

/**
 * 按 6072e9be6 恢复（LP-0536）：侧边面板按自身 threadId / paneId 解析线程 ID，避免错读主会话 threadMeta 导致 quotaLimited 串扰。
 */
export function resolvePromptComposerThreadId(
  props: Pick<PromptComposerProps, "isSidePane" | "threadId" | "paneId" | "creating">,
  selectedThreadId: string | null,
): string | null {
  if (props.creating) return null;
  if (typeof props.threadId === "string" && props.threadId.trim()) return props.threadId.trim();
  if (props.isSidePane) {
    if (typeof props.paneId === "string" && props.paneId.startsWith("side-pane-")) {
      const parsed = props.paneId.slice("side-pane-".length).trim();
      return parsed || null;
    }
    return null;
  }
  return selectedThreadId;
}

/**
 * 按 6072e9be6 恢复（LP-0472）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:451-456；
 * 表单提交在只读态静默返回，主按钮处于 stop 态时调用 stopGeneration，否则走普通发送。
 */
export function handlePromptComposerFormSubmit(
  event: { preventDefault(): void },
  opts: {
    readonly readOnly: boolean;
    readonly primaryButtonAction: "sending" | "stop" | "send";
    readonly onStop?: () => void;
    readonly onSubmit: () => void;
  },
): void {
  event.preventDefault();
  if (opts.readOnly) return;
  if (opts.primaryButtonAction === "stop") opts.onStop?.();
  else opts.onSubmit();
}

/**
 * 按 6072e9be6 恢复（LP-0472）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:458-462；
 * 主键左键按下发送按钮（非停止态）且焦点仍在编辑框内时阻止默认失焦，防止桌面/手机端在触发点击前先收起键盘或丢失选区。
 */
export function handleComposerSendButtonPointerDown(
  event: { readonly isPrimary?: boolean; readonly button?: number; preventDefault(): void },
  opts: { readonly primaryButtonAction: "sending" | "stop" | "send"; readonly isEditorFocused: boolean },
): boolean {
  if (event.isPrimary !== false && event.button === 0 && opts.primaryButtonAction !== "stop" && opts.isEditorFocused) {
    event.preventDefault();
    return true;
  }
  return false;
}

/**
 * 按 6072e9be6 恢复（LP-0472）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:492-511；
 * 点击编辑框行内 Skill 芯片前互斥关闭补全菜单、归一化校验路径，无工作区提示「请先选择项目后再查看 Skill 文件」，
 * 否则调用 onOpenSkillFile（未单独传入时回退至 onOpenFileMention 打开 SKILL.md）。
 */
export function handleComposerSkillChipOpen(
  rawPath: string,
  opts: {
    readonly hasWorkspace: boolean;
    readonly closeAutocompleteMenus?: () => void;
    readonly onNotice?: (message: string, isError?: boolean) => void;
    readonly onOpenSkillFile?: (path: string) => void;
    readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  },
): boolean {
  const targetPath = normalizeSkillFilePath(rawPath);
  if (!isOpenableSkillPath(targetPath)) return false;
  opts.closeAutocompleteMenus?.();
  const notify = (msg: string) => {
    if (opts.onNotice) opts.onNotice(msg, false);
    else showToast(msg, { variant: "info" });
  };
  if (!opts.hasWorkspace) {
    notify("请先选择项目后再查看 Skill 文件");
    return false;
  }
  if (opts.onOpenSkillFile) opts.onOpenSkillFile(targetPath);
  else opts.onOpenFileMention?.(targetPath);
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0472）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:512-540；
 * 点击编辑框行内 @file 芯片前互斥关闭补全菜单、归一化路径，无工作区提示「请先选择项目后再查看工作区文件」，
 * 点击目录打开文件树并提示「已打开工作区文件树：...」，点击普通文件直接打开详情。
 */
export function handleComposerFileMentionChipOpen(
  rawPath: string,
  chipOpts: { readonly isDir?: boolean; readonly projectId?: string } | undefined,
  opts: {
    readonly hasThread: boolean;
    readonly creating: boolean;
    readonly selectedProjectId?: string | null;
    readonly resolveProjectName?: (projectId: string) => string;
    readonly closeAutocompleteMenus?: () => void;
    readonly onNotice?: (message: string, isError?: boolean) => void;
    readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  },
): boolean {
  const targetPath = normalizeFileMentionPath(rawPath);
  if (!targetPath) return false;
  const isDir = chipOpts?.isDir === true;
  const mentionProjectId = String(chipOpts?.projectId ?? "")
    .trim()
    .slice(0, 160);
  const hasWorkspace = Boolean(opts.hasThread || mentionProjectId || (opts.creating && opts.selectedProjectId));
  opts.closeAutocompleteMenus?.();
  const notify = (msg: string) => {
    if (opts.onNotice) opts.onNotice(msg, false);
    else showToast(msg, { variant: "info" });
  };
  if (!hasWorkspace) {
    notify("请先选择项目后再查看工作区文件");
    return false;
  }
  opts.onOpenFileMention?.(targetPath, { isDir, ...(mentionProjectId ? { projectId: mentionProjectId } : {}) });
  if (isDir) {
    const projName = mentionProjectId ? (opts.resolveProjectName?.(mentionProjectId) ?? "") : "";
    notify(`已打开工作区文件树：${projName ? `${projName} · ` : ""}${targetPath}/`);
  }
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0473）：旧位置 assets/harness/features/composer/new-chat.js:72；
 * 切换新建项目时原地刷新 ProseMirror 编辑器中已插入的行内 `@file` 项目归属显示。
 */
export function refreshMountedPromptFileMentionDisplays(host: HTMLElement | null, handle?: PromptEditorHandle | null): boolean {
  const controller = getMountedProseMirrorRuntime(host)?.getController() as { readonly refreshFileMentionDisplays?: () => void } | null | undefined;
  if (typeof controller?.refreshFileMentionDisplays === "function") {
    controller.refreshFileMentionDisplays();
    return true;
  }
  const viewWithRefresh = handle?.view as { readonly refreshFileMentionDisplays?: () => void } | null | undefined;
  if (typeof viewWithRefresh?.refreshFileMentionDisplays === "function") {
    viewWithRefresh.refreshFileMentionDisplays();
    return true;
  }
  if (typeof handle?.refreshFileMentionDisplays === "function") {
    handle.refreshFileMentionDisplays();
    return true;
  }
  return false;
}

/**
 * 按 6072e9be6 恢复（LP-0473）：旧位置 assets/harness/features/composer/new-chat.js:55-75；
 * 同项目重选或非新建态时仍触发刷新 Git 分支，切项目时先关闭行内引用预览再透传 onProjectChange。
 */
export function handleComposerProjectSelection(
  nextProjectId: string | null,
  opts: {
    readonly creating: boolean;
    readonly currentProjectId?: string | null;
    readonly onProjectChange?: (projectId: string | null) => void;
    readonly onRefreshBranch?: () => void;
    readonly onCloseQuotePreview?: () => void;
  },
): void {
  const current = opts.currentProjectId ?? null;
  const next = nextProjectId ?? null;
  if (!opts.creating || next === current) {
    opts.onRefreshBranch?.();
    return;
  }
  opts.onCloseQuotePreview?.();
  opts.onProjectChange?.(next);
}

// 按 6072e9be6 恢复（LP-0466）：旧位置 assets/harness/features/composer/composer-approval-focus.js:256-352
export const COMPOSER_APPROVAL_EXEMPT_SELECTOR = ".context-info, .fast-button, .send-button[data-action=stop]";
export const COMPOSER_APPROVAL_CONTROL_BTN_SELECTOR =
  ".composer-add-button, .permission-button, .prompt-optimize-button, .context-info, .fast-button, .model-button, .send-button, .composer-popover, .composer-attachments, .composer-context-bar";
export const COMPOSER_BLANK_SURFACE_EXCLUDE_SELECTOR =
  "button, a, input, select, textarea, [role='button'], [role='menuitem'], [role='option'], .composer-toolbar";

export interface ComposerApprovalFocusTargetLike {
  readonly _authorizedEditFocusAt?: number;
  readonly closest?: (selector: string) => unknown;
  readonly matches?: (selector: string) => boolean;
}

export interface ComposerApprovalFocusPromptLike extends PromptEditorApprovalElement {
  readonly contains?: (node: unknown) => boolean;
  readonly matches?: (selector: string) => boolean;
}

export interface ComposerApprovalFocusContext {
  readonly isDisposed: () => boolean;
  readonly isCompactForApproval: () => boolean;
  readonly isPromptDisabled: () => boolean;
  readonly getPromptElement: () => ComposerApprovalFocusPromptLike | null;
  readonly getDocument?: () => {
    readonly activeElement?: unknown;
    readonly documentElement?: { readonly dataset?: { readonly inputModality?: string } };
    readonly querySelector?: (selector: string) => unknown;
  } | null;
  readonly getWindow?: () => {
    readonly getSelection?: () => { readonly rangeCount: number; readonly anchorNode: unknown } | null;
  } | null;
  readonly now?: () => number;
  readonly scheduleRaf?: (callback: () => void) => void;
  readonly getRecentFormPointerAt: () => number;
  readonly setRecentFormPointerAt: (ts: number) => void;
  readonly setPointerExpandedCompactSummary?: (expanded: boolean) => void;
  readonly consumePointerExpandedCompactSummary?: () => boolean;
  readonly onExpandApproval?: () => void;
  readonly focusEditorUserEdit: (prompt: ComposerApprovalFocusPromptLike) => boolean | void;
  readonly focusEditorPassiveRestore: (prompt: ComposerApprovalFocusPromptLike) => boolean | void;
  readonly findFirstEnabledQuotePill?: () => {
    readonly isConnected?: boolean;
    readonly focus?: (options?: { readonly preventScroll?: boolean }) => void;
  } | null;
}

function scheduleComposerApprovalRaf(ctx: ComposerApprovalFocusContext, fn: () => void): void {
  if (ctx.scheduleRaf) {
    ctx.scheduleRaf(fn);
    return;
  }
  if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(fn);
  }
}

// 点击或用户主动键盘导航聚焦输入框时，若当前有展开的问答/审核弹窗（card），自动恢复编辑区高度并收起弹窗（composer-focus）；
// 手动收起态（manual-collapse）保持手动锁定，不改为自动弹回态；程序性自动聚焦不误收起弹窗。（LP-0466 按 6072e9be6 恢复）
export function expandComposerFromApprovalTarget(
  target: ComposerApprovalFocusTargetLike | null | undefined,
  ctx: ComposerApprovalFocusContext,
  options: { readonly focusPrompt?: boolean } = {},
): boolean {
  if (ctx.isDisposed() || !ctx.isCompactForApproval()) return false;
  if (target?.closest?.(COMPOSER_APPROVAL_EXEMPT_SELECTOR)) return false;
  ctx.onExpandApproval?.();
  const prompt = ctx.getPromptElement();
  const doc = ctx.getDocument ? ctx.getDocument() : typeof document !== "undefined" ? document : null;
  if (options.focusPrompt && prompt && !ctx.isPromptDisabled() && !prompt.disabled && doc?.activeElement !== prompt) {
    scheduleComposerApprovalRaf(ctx, () => {
      const livePrompt = ctx.getPromptElement();
      if (!ctx.isDisposed() && !ctx.isPromptDisabled() && livePrompt && !livePrompt.disabled) {
        // 同步步骤已将 card -> composer-focus；延迟帧用 passive-restore，防止中途新到审批被二次压扁
        ctx.focusEditorPassiveRestore(livePrompt);
      }
    });
  }
  return true;
}

// 按 6072e9be6 恢复（LP-0466）：旧位置 assets/harness/features/composer/composer-approval-focus.js:274-317
export function handleComposerFormPointerDown(
  event: {
    readonly isPrimary?: boolean;
    readonly button?: number;
    readonly target?: unknown;
    readonly preventDefault?: () => void;
  },
  ctx: ComposerApprovalFocusContext,
): void {
  if (event.isPrimary === false || event.button !== 0) return;
  const now = ctx.now ? ctx.now() : Date.now();
  ctx.setRecentFormPointerAt(now);
  const target = event.target as ComposerApprovalFocusTargetLike | null;
  // 审批紧凑态点击摘要引用胶囊（.quote-compact-summary-pill）须立即展开编辑框并聚焦输入框，
  // 其余工具按钮与正常态引用胶囊继续维持原行为不抢焦。（LP-0466 按 6072e9be6 恢复）
  const isCompactQuoteSummary = Boolean(target?.closest?.(".quote-compact-summary-pill"));
  ctx.setPointerExpandedCompactSummary?.(isCompactQuoteSummary);
  const isControlBtn = !isCompactQuoteSummary && Boolean(target?.closest?.(COMPOSER_APPROVAL_CONTROL_BTN_SELECTOR));
  expandComposerFromApprovalTarget(target, ctx, { focusPrompt: !isControlBtn });

  const prompt = ctx.getPromptElement();
  // 用户要求（2026-12-08）：点击编辑区卡片非控件空白留白处直接恢复编辑框焦点与可见光标，
  // 点击编辑框自身时若浏览器处于“activeElement 已在编辑框但 rangeCount === 0”的异常无光标态，下一帧兜底同步 ProseMirror 光标。（LP-0466 按 6072e9be6 恢复）
  if (!ctx.isPromptDisabled() && prompt && !prompt.disabled && !isControlBtn) {
    const clickedInsidePrompt = target === prompt || Boolean(prompt.contains?.(target));
    const doc = ctx.getDocument ? ctx.getDocument() : typeof document !== "undefined" ? document : null;
    if (!clickedInsidePrompt && !target?.closest?.(COMPOSER_BLANK_SURFACE_EXCLUDE_SELECTOR)) {
      event.preventDefault?.();
      ctx.focusEditorUserEdit(prompt);
    } else if (clickedInsidePrompt && doc?.activeElement === prompt) {
      const win = ctx.getWindow ? ctx.getWindow() : typeof window !== "undefined" ? window : null;
      const sel = win?.getSelection?.() ?? null;
      if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !prompt.contains?.(sel.anchorNode)) {
        scheduleComposerApprovalRaf(ctx, () => {
          const livePrompt = ctx.getPromptElement();
          const liveDoc = ctx.getDocument ? ctx.getDocument() : typeof document !== "undefined" ? document : null;
          if (ctx.isDisposed() || ctx.isPromptDisabled() || !livePrompt || livePrompt.disabled || liveDoc?.activeElement !== livePrompt) return;
          const liveWin = ctx.getWindow ? ctx.getWindow() : typeof window !== "undefined" ? window : null;
          const liveSel = liveWin?.getSelection?.() ?? null;
          if (!liveSel || liveSel.rangeCount === 0 || !liveSel.anchorNode || !livePrompt.contains?.(liveSel.anchorNode)) {
            ctx.focusEditorUserEdit(livePrompt);
          }
        });
      }
    }
  }
}

// 按 6072e9be6 恢复（LP-0466）：旧位置 assets/harness/features/composer/composer-approval-focus.js:319-352
export function handleComposerFormFocusIn(event: { readonly target?: unknown }, ctx: ComposerApprovalFocusContext): boolean {
  const target = event.target as (ComposerApprovalFocusTargetLike & PromptEditorApprovalElement) | null;
  if (!target) return false;
  const prompt = ctx.getPromptElement();
  const doc = ctx.getDocument ? ctx.getDocument() : typeof document !== "undefined" ? document : null;
  const now = ctx.now ? ctx.now() : Date.now();
  // 仅允许用户主动指针点击、单一门面显式 user-edit 授权或键盘导航聚焦触发 card -> composer-focus，
  // 拦截右键/中键/切会话/侧边打开/后台切回等未授权聚焦；若原生焦点已落入 24px 紧凑框，立即兜底踢出防止首字踢焦。（LP-0466 按 6072e9be6 恢复）
  const authorizedEditFocusAt = Math.max(target._authorizedEditFocusAt ?? 0, prompt?._authorizedEditFocusAt ?? 0);
  const userInitiated = isUserInitiatedCompactFocus({
    nowMs: now,
    recentFormPointerAt: ctx.getRecentFormPointerAt(),
    authorizedEditFocusAt,
    inputModality: doc?.documentElement?.dataset?.inputModality ?? null,
  });
  if (!userInitiated) {
    const isDirectPromptTarget = target === prompt || Boolean(target.matches?.('.prompt-editor, [contenteditable="true"], [data-role="prompt-textarea"]'));
    const isPromptTarget = isDirectPromptTarget || Boolean(prompt?.contains?.(target));
    if (ctx.isCompactForApproval() && isPromptTarget) {
      blurPromptForApproval(isDirectPromptTarget ? target : prompt, doc);
    }
    return false;
  }
  const focusedCompactSummary = Boolean(target.closest?.(".quote-compact-summary-pill"));
  const expanded = expandComposerFromApprovalTarget(target, ctx, { focusPrompt: false });
  // 审批紧凑态键盘聚焦摘要引用胶囊并触发展开后，原摘要按钮会被替换为常规胶囊列表，
  // 显式将焦点移交至首枚胶囊主按钮或输入框，避免焦点跌回 document.body。（LP-0466 按 6072e9be6 恢复）
  if (focusedCompactSummary && !ctx.consumePointerExpandedCompactSummary?.()) {
    scheduleComposerApprovalRaf(ctx, () => {
      if (ctx.isDisposed()) return;
      const firstPill = ctx.findFirstEnabledQuotePill?.() ?? null;
      if (firstPill && firstPill.isConnected !== false && typeof firstPill.focus === "function") {
        firstPill.focus({ preventScroll: true });
      } else {
        const livePrompt = ctx.getPromptElement();
        if (!ctx.isPromptDisabled() && livePrompt && !livePrompt.disabled) {
          ctx.focusEditorPassiveRestore(livePrompt);
        }
      }
    });
  }
  return expanded;
}

export function resolveComposerStagedCapabilities(
  props: Pick<PromptComposerExtendedProps, "backend" | "unifiedStagedInputs">,
  sessionCaps: Readonly<Record<string, unknown>> | null,
) {
  // 按 6072e9be6 恢复（LP-0524 / LP-0114）：旧位置 assets/harness/features/composer/session-composer.js:170-175
  return {
    allowStagedVideoPreview: sessionCaps?.stagedVideoPreview === true,
    effectiveUnifiedStagedInputs: props.unifiedStagedInputs ?? sessionCaps?.unifiedStagedInputs === true,
    allowDesktopImages: sessionCaps?.desktopCodexImageInput === true && props.backend === "codex",
    canReadDesktopImages: sessionCaps?.desktopCodexImageInput === true,
    allowFileInputs: sessionCaps && "localFileInput" in sessionCaps ? sessionCaps.localFileInput === true : true,
  };
}

export function createWrappedProjectChangeHandler(
  props: Pick<PromptComposerExtendedProps, "creating" | "selectedProjectId" | "onProjectChange">,
  closeInlineQuotePreview: () => void,
) {
  return (nextProjectId: string | null) => {
    handleComposerProjectSelection(nextProjectId, {
      creating: props.creating === true,
      currentProjectId: props.selectedProjectId,
      onProjectChange: props.onProjectChange,
      onRefreshBranch: () => {
        if (typeof window !== "undefined" && typeof CustomEvent === "function") {
          window.dispatchEvent(new CustomEvent("elves:refresh-new-chat-branch"));
        }
      },
      onCloseQuotePreview: closeInlineQuotePreview,
    });
  };
}

export function readBrowserClipboardPayload(): Promise<{ readonly handled?: boolean; readonly text?: string; readonly html?: string }> {
  return (async () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      if (typeof navigator.clipboard.read === "function") {
        try {
          const items = await navigator.clipboard.read();
          let text = "";
          let html = "";
          for (const item of items) {
            if (!html && item.types.includes("text/html")) {
              html = await (await item.getType("text/html")).text();
            }
            if (!text && item.types.includes("text/plain")) {
              text = await (await item.getType("text/plain")).text();
            }
          }
          if (text || html) return { handled: true, text, html };
        } catch {
          // WebView2 / 远端非安全上下文读取富剪贴板受限时平滑降级至 readText()，避免未捕获拒绝吞掉右键粘贴。
        }
      }
      if (typeof navigator.clipboard.readText === "function") {
        try {
          const text = await navigator.clipboard.readText();
          if (text) return { handled: true, text };
        } catch {
          return { handled: false };
        }
      }
    }
    return { handled: false };
  })();
}
