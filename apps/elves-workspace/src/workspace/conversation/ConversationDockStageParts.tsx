import { cn } from "@elves/ui";
import { type ReactNode, useCallback, useMemo } from "react";
import { compactUsageDescription, contextUsage } from "../../protocol/composer/metrics";
import { handleOverlayEscape, registerOverlay } from "../../protocol/core/overlay-coordinator";
import type { RelatedOperationBannerItem, RelatedOperationRecord } from "../runtime/relatedOperationController";
import type { ClaudeGoalNoticeBannerModel } from "../workspaceViewProjectors";
import type { PairedElicitationEntry } from "./approvalElicitationModel";
import { type GoalComposerRecoveryBannerProps, ScheduledMessagesListBar } from "./ComposerAuxBars";
import { GoalBannerCard } from "./GoalBannerCard";
import { type PromptEditorApprovalElement, blurPromptForApproval } from "./ComposerBanners";
import type { ComposerMetricsSnapshot, ContextWindowUsageInput } from "./ComposerFooterBar";
import { type SlashAutocompleteItem, buildBuiltinSlashCommandItems } from "./composerAutocompleteModel";
import type { ComposerEditingQueuedRecord } from "./composerViewModel";
import type { ComposerAttachmentRef, PromptOptimizationSettings } from "./conversationModel";
import type { ConversationPaneProps } from "./conversationPaneTypes";
import { type QueueDisplayItem, QueueSection } from "./QueueSection";
import type { CompactionNativeCommandLike } from "./transcriptFeaturesModel";
import type { NavRemoteEntry, NavRemoteJumpResult, ResolvedNavEntry } from "./UserMessageNavRail";

// 按 6072e9be6 恢复（LP-0241 / LP-0243）：旧位置 assets/harness/features/composer/composer-approval-focus.js:25-26,219-254,354-394 & scripts/workspace-tabs.test.mjs:10476
// 点击输入框及其附属区/弹出菜单以外的其他区域时，若处于点击输入框进入的收起态（composer-focus），自动恢复弹窗展开与两行紧凑态。
// 外部点击豁免必须包含 #model-settings、.model-settings、.elves-menu-popup、dialog[open] 等弹出浮层；
// 正文区（.messages / .messages-shell / #messages）延后至非拖选 click 恢复，避免鼠标按下瞬间展开卡片引起跳滚打断用户划词复制代码。
export const APPROVAL_OUTSIDE_EXEMPT_SELECTOR =
  "#model-settings, .ui-popup, .elves-menu-popup, [role='menu'], [role='listbox'], [role='dialog'], .composer-popover, .model-settings, .composer-tooltip, .ui-datetime-popover, .approval-split-menu, .approval-mobile-sheet, .approval-mobile-sheet-backdrop, dialog[open], .image-preview-dialog, .video-preview-dialog, .composer-context-bar, .quote-selection-toolbar, .quote-mobile-bar, .quote-mobile-dock, .quote-preview-popover";

// OPT-042 5.7：回到底部与返回最新消息按钮已挂到停靠区 [data-role="composer-dock-stage"]（不再是 .messages 子节点），
// 点审批“点正文自动弹回”时仍须将这两个按钮算作正文区。
const APPROVAL_MESSAGES_SELECTOR = '.messages, .messages-shell, #messages, .scroll-to-bottom, [data-role="detached-return-latest-bar"]';

function escapeCssAttributeValue(value: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(value) : value.replace(/["\\]/g, "\\$&");
}

/** 按 6072e9be6 恢复（LP-0243）：判断审批紧凑态下的外部点击目标是否属于当前面板输入区或应豁免的弹出浮层。 */
export function isApprovalOutsideClickExempt(
  target: { readonly closest?: (selector: string) => unknown } | null | undefined,
  ownerPaneId?: string | null,
): boolean {
  if (!target || typeof target.closest !== "function") return false;
  if (target.closest(APPROVAL_OUTSIDE_EXEMPT_SELECTOR)) return true;
  if (ownerPaneId) {
    const escapedPaneId = escapeCssAttributeValue(ownerPaneId);
    if (target.closest(`[data-pane-id="${escapedPaneId}"] [data-role="composer-area"]`)) return true;
    const anyComposerArea = target.closest('[data-role="composer-area"]');
    if (anyComposerArea && !target.closest("[data-pane-id]")) return true;
    return false;
  }
  return Boolean(target.closest('[data-role="composer-area"]'));
}

// 用户要求问答/审核弹窗展开时输入区收紧为两行紧凑态（编辑区固定单行 24px + 下方原有按钮行）；
// 处于紧凑态时不写死内联高度，交由 CSS 精准控制并在展开恢复 80px 时保留 240ms 平滑高度过渡，同时归零滚动位置露出第一行草稿。（LP-0241 按 6072e9be6 恢复）
export function resizePromptEditorInput(
  input: PromptEditorApprovalElement | null | undefined,
  options: { readonly followEnd?: boolean; readonly minHeight?: number; readonly maxHeight?: number } = {},
): void {
  if (!input?.isConnected || !input.style) return;
  if (input.closest?.(".composer.is-compact-for-approval")) {
    input._approvalTransitioning = false;
    input.style.height = "";
    input.style.overflowY = "hidden";
    input.scrollTop = 0;
    return;
  }
  if (input._approvalTransitioning) {
    if (!options.followEnd) return;
    input._approvalTransitioning = false;
  }
  const minHeight = options.minHeight ?? 80;
  const maxHeight = options.maxHeight ?? 180;
  const contentHeight = Math.max(minHeight, Number(input.scrollHeight) || minHeight);
  const targetHeight = Math.min(maxHeight, contentHeight);
  input.style.height = `${targetHeight}px`;
  input.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
  if (contentHeight <= maxHeight) input.scrollTop = 0;
}

// 按 6072e9be6 恢复（LP-0241）：旧位置 assets/harness/features/composer/prompt-editor.js:902-974
// 紧凑编辑器只响应主动聚焦（user-edit 先解除紧凑态并写授权时间戳），passive-restore 在紧凑态直接拒焦。
export function focusPromptEditorWithGuard(
  prompt: PromptEditorApprovalElement | null | undefined,
  options: {
    readonly intent?: "user-edit" | "passive-restore";
    readonly preventScroll?: boolean;
    readonly onExpandCompact?: () => boolean | void;
    readonly getDocument?: () => { querySelector?: (selector: string) => unknown } | null;
  } = {},
): boolean {
  const intent = options.intent ?? "passive-restore";
  if (!prompt || prompt.isConnected === false || prompt.disabled) return false;
  const doc = options.getDocument ? options.getDocument() : typeof document !== "undefined" ? document : null;
  if (prompt.closest?.("[hidden],[inert]") || doc?.querySelector?.("dialog[open]")) return false;
  if (intent === "user-edit") {
    if (prompt.closest?.(".composer.is-compact-for-approval")) {
      options.onExpandCompact?.();
    }
  } else if (prompt.closest?.(".composer.is-compact-for-approval")) {
    return false;
  }
  if (prompt.closest?.(".composer.is-compact-for-approval")) return false;
  prompt._authorizedEditFocusAt = intent === "user-edit" ? Date.now() : 0;
  prompt.focus?.({ preventScroll: options.preventScroll !== false });
  return true;
}

// 用户要求当前会话存在后台任务时，编辑框显示强调色发光描边，并为编辑区内的所有提示文字添加“后台任务执行中，”前缀。（LP-0486 按 6072e9be6 恢复）
// 用户要求仅在当前对应会话存在实时后台任务时点亮编辑框发光描边；切换会话、新建会话、断线或任务归零后立即熄灭。（LP-0486 按 6072e9be6 恢复）
export function resolveDockHasBackgroundTasks(props: Pick<ConversationPaneProps, "pane" | "hasBackgroundTasks" | "creating" | "connected">): boolean {
  const paneCaps = props.pane.capabilities as ConversationPaneProps["pane"]["capabilities"] & { readonly backgroundTasksIndicator?: boolean };
  const indicatorSupported = typeof paneCaps.backgroundTasksIndicator === "boolean" ? paneCaps.backgroundTasksIndicator : props.pane.paneKind === "main";
  if (!indicatorSupported) return false;
  if (props.creating === true || props.connected === false || !props.pane.threadId) return false;
  return props.hasBackgroundTasks === true;
}

export function shouldRestoreApprovalFromMessageClick(params: {
  readonly downX: number;
  readonly downY: number;
  readonly upX: number;
  readonly upY: number;
  readonly selectionCollapsed: boolean;
}): boolean {
  if (!params.selectionCollapsed) return false;
  return Math.hypot(params.upX - params.downX, params.upY - params.downY) <= 6;
}

// 按 6072e9be6 恢复（LP-0241）：旧位置 assets/harness/features/composer/composer-approval-focus.js:219-254
// 将 composer-focus 接入统一 overlay-coordinator Esc 仲裁（escPriority: 55），拒绝 outside 与 dialog[open]。
export function createApprovalComposerFocusOverlayDescriptor(params: {
  readonly paneId: string;
  readonly isOpen: () => boolean;
  readonly getPromptElement?: () => PromptEditorApprovalElement | null;
  readonly getComposerArea?: () => HTMLElement | null;
  readonly getDocument?: () => { activeElement?: unknown; querySelector?: (selector: string) => unknown } | null;
  readonly onRestoreCard: () => void;
}) {
  const resolveDoc = () => (params.getDocument ? params.getDocument() : typeof document !== "undefined" ? document : null);
  return {
    id: `approval-composer-focus-${params.paneId}`,
    kind: "approval-composer-focus",
    escPriority: 55,
    getOwnerPaneId: () => params.paneId || null,
    isOpen: () => {
      if (!params.isOpen()) return false;
      const doc = resolveDoc();
      if (doc?.querySelector?.("dialog[open]")) return false;
      const area = params.getComposerArea?.();
      if (area?.closest?.("[hidden],[inert]")) return false;
      return true;
    },
    containsPath: (path: readonly unknown[] | null | undefined, target?: EventTarget | null) => {
      const area = params.getComposerArea?.();
      if (!area) return false;
      if (target && typeof Node === "function" && target instanceof Node && area.contains(target)) return true;
      return Array.isArray(path) && path.includes(area);
    },
    close: (
      reason = "escape",
      event?: { preventDefault?: () => void; stopPropagation?: () => void; stopImmediatePropagation?: () => void } | null,
      options?: { capture?: boolean },
    ) => {
      const ownerCleanup = reason === "owner-hidden" || reason === "owner-readonly";
      if (!params.isOpen()) return false;
      const area = params.getComposerArea?.();
      if (!ownerCleanup && area?.closest?.("[hidden],[inert]")) return false;
      if (reason === "outside") return false;
      if (reason === "escape") {
        const doc = resolveDoc();
        if (doc?.querySelector?.("dialog[open]")) return false;
        event?.preventDefault?.();
        if (options?.capture) event?.stopImmediatePropagation?.();
        else event?.stopPropagation?.();
      }
      blurPromptForApproval(params.getPromptElement?.() ?? null, resolveDoc());
      params.onRestoreCard();
      return true;
    },
  };
}

// 按 6072e9be6 恢复（LP-0241 / LP-0243）：统一挂载 approval-composer-focus 浮层注册与外部点击拖选保护监听。
export function attachApprovalComposerFocusListeners(params: {
  readonly paneId: string;
  readonly isOpen: () => boolean;
  readonly getPromptElement: () => PromptEditorApprovalElement | null;
  readonly onRestoreCard: () => void;
  readonly doc?: {
    readonly addEventListener: (type: string, listener: (event: any) => void) => void;
    readonly removeEventListener: (type: string, listener: (event: any) => void) => void;
    readonly querySelector?: (selector: string) => unknown;
    readonly activeElement?: unknown;
  } | null;
  readonly win?: { readonly getSelection?: () => { readonly isCollapsed: boolean } | null } | null;
  readonly isElement?: (value: unknown) => boolean;
}): () => void {
  const doc = params.doc !== undefined ? params.doc : typeof document !== "undefined" ? document : null;
  if (!doc) return () => {};
  const win = params.win !== undefined ? params.win : typeof window !== "undefined" ? window : null;
  const checkElement = params.isElement ?? ((value: unknown) => typeof Element === "function" && value instanceof Element);
  const escapedPaneId = escapeCssAttributeValue(params.paneId);
  const unregister = registerOverlay(
    createApprovalComposerFocusOverlayDescriptor({
      paneId: params.paneId,
      isOpen: params.isOpen,
      getPromptElement: params.getPromptElement,
      getComposerArea: () =>
        ((doc.querySelector?.(`[data-pane-id="${escapedPaneId}"] [data-role="composer-area"]`) ??
          doc.querySelector?.('[data-role="composer-area"]')) as HTMLElement | null) ?? null,
      getDocument: () => doc,
      onRestoreCard: params.onRestoreCard,
    }),
  );

  let pendingMessageClick: { x: number; y: number } | null = null;
  const restore = () => {
    blurPromptForApproval(params.getPromptElement(), doc);
    params.onRestoreCard();
  };

  const handleKeyDown = (event: globalThis.KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    handleOverlayEscape(event, { preferredOwnerPaneId: params.paneId });
  };

  const handleDocPointerDown = (event: globalThis.PointerEvent) => {
    pendingMessageClick = null;
    const target = event.target as ({ readonly closest?: (selector: string) => unknown } & EventTarget) | null;
    if (!checkElement(target)) return;
    if (isApprovalOutsideClickExempt(target, params.paneId)) return;
    if (target?.closest?.(APPROVAL_MESSAGES_SELECTOR)) {
      pendingMessageClick = { x: event.clientX, y: event.clientY };
      return;
    }
    restore();
  };

  const handleDocClick = (event: globalThis.MouseEvent) => {
    const down = pendingMessageClick;
    pendingMessageClick = null;
    if (!down) return;
    const sel = win?.getSelection?.() ?? null;
    const selectionCollapsed = !sel || sel.isCollapsed;
    if (!shouldRestoreApprovalFromMessageClick({ downX: down.x, downY: down.y, upX: event.clientX, upY: event.clientY, selectionCollapsed })) {
      return;
    }
    const target = event.target as ({ readonly closest?: (selector: string) => unknown } & EventTarget) | null;
    if (!checkElement(target)) return;
    if (isApprovalOutsideClickExempt(target, params.paneId)) return;
    restore();
  };

  doc.addEventListener("keydown", handleKeyDown);
  doc.addEventListener("pointerdown", handleDocPointerDown);
  doc.addEventListener("click", handleDocClick);
  return () => {
    unregister();
    doc.removeEventListener("keydown", handleKeyDown);
    doc.removeEventListener("pointerdown", handleDocPointerDown);
    doc.removeEventListener("click", handleDocClick);
  };
}

/**
 * 预留给协调者统一在 `conversationPaneTypes.ts` / `WorkspaceRootApp.tsx` 接入的可选扩展回调与状态字段：
 * 全部声明为可选，确保未更新 `ConversationPaneProps` 时保持 100% 编译兼容。
 */
export interface QuestionOptionDisplay {
  readonly label: string;
  readonly description: string;
  readonly recommended: boolean;
  readonly recommendedPosition: "prefix" | "suffix" | null;
}

// 用户确认三实例问答的“推荐”标记须按对应实例原文位置展示（如 AGY 前置 `(Recommended) ` 显示在文案前，
// Claude / Codex 后置 `(Recommended)` / `（推荐）` 显示在文案后），且提问卡片与已回答用户气泡共用同一规则；
// 温和拆分推荐标记与无显式说明时的 “ — ” 说明，不改动原生提交值。
export function splitQuestionOptionDisplay(rawLabel: string, explicitDescription = ""): QuestionOptionDisplay {
  const prefixRecRe = /^(?:\(Recommended\)|（推荐）|\(推荐\))\s*/i;
  const suffixRecRe = /\s*(?:\(Recommended\)|（推荐）|\(推荐\))$/i;
  const original = String(rawLabel ?? "");
  let text = original.trim();
  let recommendedPosition: "prefix" | "suffix" | null = null;
  if (prefixRecRe.test(text)) {
    recommendedPosition = "prefix";
    text = text.replace(prefixRecRe, "").trim();
  } else if (suffixRecRe.test(text)) {
    recommendedPosition = "suffix";
    text = text.replace(suffixRecRe, "").trim();
  }
  if (!text) {
    recommendedPosition = null;
    text = original;
  }
  let description = typeof explicitDescription === "string" ? explicitDescription.trim() : "";
  if (description && (description === original.trim() || description === text.trim())) description = "";
  let label = text;
  if (!description) {
    const separator = text.indexOf(" — ");
    if (separator > 0) {
      label = text.slice(0, separator).trim();
      description = text.slice(separator + 3).trim();
      if (!recommendedPosition && suffixRecRe.test(label)) {
        const stripped = label.replace(suffixRecRe, "").trim();
        if (stripped) {
          recommendedPosition = "suffix";
          label = stripped;
        }
      }
    }
  }
  if (description && description === label) description = "";
  return { label: label || original, description, recommended: recommendedPosition !== null, recommendedPosition };
}

/** 按 6072e9be6 恢复（LP-0316）：旧位置 assets/harness/features/elicitation-form.js:437-442，选项先去重拆分再生成含说明的完整 aria-label。 */
export function formatQuestionOptionAriaLabel(rawLabel: string, explicitDescription = ""): string {
  const display = splitQuestionOptionDisplay(rawLabel, explicitDescription);
  return `${display.label}${display.recommended ? "（推荐）" : ""}${display.description ? `，${display.description}` : ""}`;
}

/** 按 6072e9be6 恢复（LP-0594）：旧位置 assets/harness/features/elicitation-form.js:597-600 & approval-deck-render.js:791-803，校验失败时自动定位并聚焦出错字段。 */
export function focusInvalidElicitationField(
  cardEl: { readonly querySelector?: (selector: string) => unknown } | null,
  pairedEntries: readonly Pick<PairedElicitationEntry, "question" | "otherQuestion">[],
  firstErrorFieldId: string | null,
): boolean {
  if (!cardEl || !firstErrorFieldId || typeof cardEl.querySelector !== "function") return false;
  const matched = pairedEntries.find(entry => entry.question?.id === firstErrorFieldId || entry.otherQuestion?.id === firstErrorFieldId);
  const targetId = matched?.question?.id || firstErrorFieldId;
  const escapedId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(targetId) : targetId.replace(/["\\]/g, "\\$&");
  const fieldEl = cardEl.querySelector(`[data-elicitation-field="${escapedId}"]`) as {
    scrollIntoView?: (opts?: ScrollIntoViewOptions) => void;
    querySelectorAll?: (selector: string) => Iterable<{ disabled?: boolean; focus?: (opts?: FocusOptions) => void }>;
  } | null;
  if (!fieldEl) return false;
  fieldEl.scrollIntoView?.({ block: "nearest" });
  const candidates = fieldEl.querySelectorAll
    ? [...fieldEl.querySelectorAll("button.question-option:not(:disabled), textarea:not(:disabled), input:not(:disabled)")]
    : [];
  const focusable = candidates.find(node => !node.disabled) ?? candidates[0] ?? null;
  focusable?.focus?.({ preventScroll: true });
  return true;
}

// 按基线 6072e9be6（conversation.css:1319-1321 & docs/product-standards/sessions/messaging.md#原生问答表单与回答恢复）恢复：
// 提问卡片与已回答用户气泡共用绿色 4px 圆角行内推荐徽标，严禁改用 inline-flex flex-wrap 容器，
// 以免选项文字较长时 Flexbox 将整个文字块或后置标签挤成单独一行。
export function QuestionRecBadge({ position }: { readonly position: "prefix" | "suffix" }) {
  return (
    <span
      data-role="question-rec-badge"
      data-rec-position={position}
      className={cn(
        "question-rec-badge inline-block rounded-[4px] bg-[color-mix(in_srgb,var(--green)_14%,transparent)] px-[5px] py-0 align-[1px] text-[0.71429rem] font-semibold leading-[1.45] whitespace-nowrap text-[color:color-mix(in_srgb,var(--green)_72%,currentColor)]",
        position === "prefix" ? "question-rec-badge--prefix ml-0 mr-[5px]" : "ml-[5px]",
      )}
    >
      推荐
    </span>
  );
}

export function QuestionOptionLabelContent({ label, description = "" }: { readonly label: string; readonly description?: string }) {
  const display = splitQuestionOptionDisplay(label, description);
  const badge = display.recommended ? <QuestionRecBadge position={display.recommendedPosition === "prefix" ? "prefix" : "suffix"} /> : null;
  return (
    <span className="question-option-copy flex min-w-0 flex-1 flex-col gap-[2px] whitespace-normal leading-[1.45] [overflow-wrap:anywhere]">
      {/* 对齐基线 6072e9be6 conversation.css:1317,1520：普通行内文本流排布，确保推荐标签始终与首行/末行文字同行 */}
      <span className="question-option-label block text-[0.89286rem] font-medium leading-[1.42] text-fg">
        {display.recommendedPosition === "prefix" ? badge : null}
        <span className="question-option-label-text">{display.label}</span>
        {display.recommendedPosition === "suffix" ? badge : null}
      </span>
      {display.description ? <span className="question-option-desc text-[0.78571rem] leading-[1.45] text-muted">{display.description}</span> : null}
    </span>
  );
}

export interface ConversationDockStageOptionalExtras {
  readonly onPauseQueued?: (item: QueueDisplayItem) => void;
  readonly onResumeQueued?: (item: QueueDisplayItem) => void;
  readonly queueSendNowSupported?: boolean;
  readonly onRecallLastQueuedMessage?: () => void;
  readonly editingQueued?: boolean;
  readonly onUndoQueuedEdit?: () => void;
  readonly onPreviewAttachmentVideo?: (attachment: ComposerAttachmentRef) => void;
  readonly onCopyImageNotice?: (message: string, isError?: boolean) => void;
  readonly onClearAllQuotes?: () => void;
  readonly onOpenSkillFile?: (path: string) => void;
  readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  readonly onQuotaRefresh?: (options: { readonly manual: boolean; readonly verifyAccount: boolean }) => void;
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly composerMetrics?: ComposerMetricsSnapshot | null;
  readonly activeTurnDurationMs?: number | null;
  readonly hasBackgroundTasks?: boolean;
  readonly connected?: boolean;
  readonly deleting?: boolean;
  readonly compacting?: boolean;
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly scheduledCompactionDisabled?: boolean;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleCompactMode?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly goalDisabledReason?: string;
  readonly onPickImages?: () => void;
  readonly sendMode?: "steer" | "queue";
  readonly canSteerOnSend?: boolean;
  readonly sendStatusText?: string;
  readonly hasProject?: boolean;
  readonly loadingSkills?: boolean;
  /** 按 6072e9be6 恢复（LP-0210）：透传 Skill 目录读取失败错误文案至斜杠菜单 */
  readonly slashErrorMessage?: string;
  readonly permissionPendingMode?: string | null;
  readonly permissionEffectiveMode?: string | null;
  /** 按 6072e9be6 恢复（LP-0171 尾项）：透传权限待生效原因、目录加载错误与打开权限菜单显式重读回调 */
  readonly permissionPendingReason?: string | null;
  readonly permissionCatalogError?: string | null;
  readonly onPermissionOpenIntent?: () => void;
  readonly supportedPermissionModes?: readonly string[] | null;
  /** 按 6072e9be6 恢复（LP-0138 / LP-0518 尾项）：透传 Claude 目标暂停/未完成/异常结束折叠横幅模型与未启用实例标记 */
  readonly claudeGoalNotice?: ClaudeGoalNoticeBannerModel | null;
  /** 按 6072e9be6 恢复（LP-0598）：旧位置 assets/harness/features/goal/composer-submission.js:238-346，目标提交失败/未知恢复横幅 */
  readonly goalComposerRecovery?: GoalComposerRecoveryBannerProps | null;
  /** 按 6072e9be6 恢复（LP-0683）：旧位置 assets/harness/features/session/related.js:1265-1305，侧边会话创建/关闭待确认回执横幅 */
  readonly relatedOperationBanners?: readonly RelatedOperationBannerItem[];
  readonly onCheckRelatedOperation?: (record: RelatedOperationRecord) => void | Promise<void>;
  readonly onClearRelatedOperation?: (record: RelatedOperationRecord) => void;
  readonly instanceDisabled?: boolean;
  readonly allowBypassPermission?: boolean;
  readonly sessionPermissionsSupported?: boolean;
  readonly promptOptimizationDefaultSystemPrompt?: string;
  readonly onSavePromptOptimizationSettings?: (settings: PromptOptimizationSettings) => void | Promise<void>;
  /** 按 6072e9be6 恢复（LP-0653）：Diff 引用定位打开变更详情回调 */
  readonly onOpenChangeLink?: (
    path: string,
    options?: { readonly section?: string; readonly repository?: string; readonly line?: number; readonly projectId?: string | null },
  ) => boolean | Promise<boolean>;
  readonly onQuoteNotice?: (message: string, isError?: boolean) => void;
  /** 按 6072e9be6 恢复（LP-0306）：远端用户消息导览目录与跳转透传 */
  readonly navRemoteEntries?: readonly NavRemoteEntry[];
  readonly onJumpToRemoteTurn?: (entry: ResolvedNavEntry, options: { readonly signal: AbortSignal }) => Promise<NavRemoteJumpResult>;
  readonly onScrollToVirtualTurn?: (entry: ResolvedNavEntry) => void;
  /** 按 6072e9be6 恢复（LP-0824）：输入区折叠态触底滚动展开回调 */
  readonly onExpandComposerAtBottom?: () => void;
  /** 按 6072e9be6 恢复（LP-0235）：阻塞审批未知态「核对状态」按钮回调（侧边会话可独立重读侧边线程） */
  readonly onCheckBlockingStatus?: () => void | Promise<void>;
  /** 首读无缓存加载期间展示主会话同款居中星轨彗星 +「正在加载最新消息…」（主/侧边/子智能体统一，不用骨架屏），禁止误显空态 */
  readonly historyLoading?: boolean;
  /** 按 6072e9be6 恢复（LP-0552）：历史加载错误码（区分 SESSION_STORE_SYNCING_ERROR_CODE 同步中标题） */
  readonly historyErrorCode?: string | null;
  /** 按 6072e9be6 恢复（LP-0552）：侧边/子智能体记录缺失占位错误说明（传入空串表示使用默认缺失文案） */
  readonly missingThreadError?: string | null;
  /** 按 6072e9be6 恢复（LP-0552）：缺失会话重新检查中，保持缺失保护并展示居中加载态（不用骨架屏） */
  readonly missingThreadChecking?: boolean;
  /** 按 6072e9be6 恢复（LP-0552）：缺失会话占位「重新检查」按钮回调 */
  readonly onRecheckMissingThread?: () => void | Promise<void>;
  /** 按 6072e9be6 恢复（LP-0549）：透传压缩恢复横幅离线禁用、重读允许态、Claude 识别与原生待执行命令列表 */
  readonly compactionOnline?: boolean;
  readonly compactionCanReload?: boolean;
  readonly compactionIsClaude?: boolean;
  readonly compactionNativeCommands?: readonly CompactionNativeCommandLike[] | null;
  /** 按 6072e9be6 恢复（LP-0191）：手机全屏视图划词留页连续收集透传参数 */
  readonly inMobileFullScreen?: boolean;
  readonly collectedQuoteCount?: number;
  readonly onReturnToConversationFromMobileScreen?: () => void;
  /** 按 6072e9be6 恢复（LP-0405 / LP-0061）：透传集中式 action-guards 门禁状态与队列编辑记录至 PromptComposer */
  readonly editingMessage?: boolean;
  readonly editingQueuedRecord?: ComposerEditingQueuedRecord | null;
  readonly queuedEditState?: "starting" | "editing" | "" | null;
  readonly permissionsSaving?: boolean;
  readonly fastSaving?: boolean;
  readonly quotaLimited?: boolean;
  readonly compactionSendReason?: string;
  readonly compactionInProgress?: boolean;
  readonly activeEditId?: string | null;
  readonly pendingEditRequest?: { readonly action?: string; readonly threadId?: string | null; readonly editId?: string | null } | null;
}

// 按 6072e9be6 恢复（LP-0247 / LP-0534）：旧位置 assets/harness/features/composer/session-menu-controller.js:900-945；
// 为主/侧边输入区 `/` 补全菜单统一注入内置命令（压缩 / 目标 / 提示词优化）与默认执行分发器（桌面与手机共用）。
export function useDockSlashCommands(
  props: ConversationPaneProps & Partial<ConversationDockStageOptionalExtras>,
  isSidePane: boolean,
  composerDisabled: boolean,
  effectiveGoalDisabledReason: string,
) {
  const { pane } = props;
  const compactUsageText = useMemo(
    () => compactUsageDescription(props.contextWindowInfo ? contextUsage(props.contextWindowInfo) : null),
    [props.contextWindowInfo],
  );
  const promptOptSupported =
    Boolean(props.promptOptimization) && (props.promptOptimization as { readonly supported?: boolean } | null | undefined)?.supported !== false;
  const effectiveSlashItems = useMemo<readonly SlashAutocompleteItem[]>(() => {
    const baseItems = props.slashItems ?? [];
    const existingCommandIds = new Set(baseItems.filter(item => item.kind === "command").map(item => item.id));
    const isTemporarySidePane = isSidePane && !pane.capabilities.canUseGoalAndSchedule;
    const hasScheduled = typeof props.scheduledAtMs === "number" && Number.isFinite(props.scheduledAtMs) && props.scheduledAtMs > 0;
    const builtinCommands = buildBuiltinSlashCommandItems({
      creating: props.creating === true,
      // 按 6072e9be6 恢复（LP-0085 C2-0035）：旧位置 scripts/conversation-pane-dom.test.mjs:618-659；仅对临时侧边屏蔽目标模式，持久侧边放行。
      isSidePane: isTemporarySidePane,
      readOnly: pane.capabilities.readOnly,
      disabled: composerDisabled,
      canCompact: props.canCompact !== false,
      compactionDisabled: props.compactionDisabled === true,
      compactMode: hasScheduled && props.compactMode === true,
      scheduledCompactionDisabled: props.scheduledCompactionDisabled,
      compactUsageText,
      hasCompactHandler: Boolean(props.onTriggerCompaction),
      hasScheduledCompactHandler: Boolean(props.onToggleCompactMode),
      goalSupported: !isTemporarySidePane && pane.capabilities.canUseGoalAndSchedule,
      goalMode: props.goalMode === true,
      goalDisabledReason: effectiveGoalDisabledReason,
      scheduledAtMs: props.scheduledAtMs ?? null,
      hasGoalHandler: Boolean(props.onToggleGoalMode ?? (props.goalMode ? props.onClearGoalMode : undefined)),
      promptOptimizationSupported: promptOptSupported,
      promptOptimizationStatus: props.promptOptimization?.status ?? "idle",
      hasPromptOptimizeHandler: Boolean(props.onTriggerPromptOptimization),
    }).filter(cmd => !existingCommandIds.has(cmd.id));
    return builtinCommands.length > 0 ? [...baseItems, ...builtinCommands] : baseItems;
  }, [
    compactUsageText,
    composerDisabled,
    isSidePane,
    pane.capabilities.canUseGoalAndSchedule,
    pane.capabilities.readOnly,
    promptOptSupported,
    props.canCompact,
    props.compactMode,
    props.compactionDisabled,
    props.creating,
    effectiveGoalDisabledReason,
    props.goalMode,
    props.onClearGoalMode,
    props.onToggleCompactMode,
    props.onToggleGoalMode,
    props.onTriggerCompaction,
    props.onTriggerPromptOptimization,
    props.promptOptimization?.status,
    props.scheduledAtMs,
    props.scheduledCompactionDisabled,
    props.slashItems,
  ]);

  const handleExecuteSlashCommand = useCallback(
    (item: SlashAutocompleteItem) => {
      if (item.disabled === true) return;
      if (props.onExecuteSlashCommand) {
        props.onExecuteSlashCommand(item);
        return;
      }
      if (item.id === "compact") {
        const isScheduled = typeof props.scheduledAtMs === "number" && Number.isFinite(props.scheduledAtMs) && props.scheduledAtMs > 0;
        if (isScheduled && props.onToggleCompactMode) props.onToggleCompactMode();
        else props.onTriggerCompaction?.();
      } else if (item.id === "goal") (props.onToggleGoalMode ?? (props.goalMode ? props.onClearGoalMode : undefined))?.();
      else if (item.id === "promptOptimize") props.onTriggerPromptOptimization?.();
    },
    [
      props.goalMode,
      props.onClearGoalMode,
      props.onExecuteSlashCommand,
      props.onToggleCompactMode,
      props.onToggleGoalMode,
      props.onTriggerCompaction,
      props.onTriggerPromptOptimization,
      props.scheduledAtMs,
    ],
  );

  return { effectiveSlashItems, handleExecuteSlashCommand };
}

export function DockComposerContextBar({
  props,
  queuedItems,
  scheduledItems,
  hasQueueRegion,
  waitingForForm,
  composerDisabled,
  goalBannerSlot,
}: {
  readonly props: ConversationPaneProps & Partial<ConversationDockStageOptionalExtras>;
  readonly queuedItems: readonly QueueDisplayItem[];
  readonly scheduledItems: NonNullable<ConversationPaneProps["scheduledMessages"]>;
  readonly hasQueueRegion: boolean;
  readonly waitingForForm: boolean;
  readonly composerDisabled: boolean;
  readonly goalBannerSlot?: ReactNode;
}) {
  const { pane } = props;
  const resolvedGoalNode =
    goalBannerSlot !== undefined ? (
      goalBannerSlot
    ) : props.activeGoal && pane.paneKind !== "side" ? (
      <GoalBannerCard
        paneId={pane.paneId}
        goal={props.activeGoal}
        backend={pane.backend}
        threadCapabilities={props.threadCapabilities ?? null}
        online={props.connected !== false}
        readOnly={pane.capabilities.readOnly}
        recovery={props.goalRecovery ?? null}
        onPause={props.onPauseGoal}
        onResume={props.onResumeGoal}
        onEdit={props.onEditGoal}
        onCancel={props.onCancelGoal}
        onReload={props.onReloadGoal}
      />
    ) : null;
  return (
    /* 用户要求（OPT-042 5.6）：手机竖屏主会话叠层态由 workspace-app.css 同步调整为 mx 6px / -mb 6px / pb 5px 以齐平正文列并垫入输入卡片圆角后方；
     * 非叠层（上下排列）沿用此处 mx-[12px] -mb-[1px] max-[760px]:mx-[8px]。需与 ComposerBodyParts.tsx 同步核对。 */
    <div
      data-role="composer-context"
      className="composer-context mx-[12px] -mb-[1px] flex max-h-[min(32dvh,260px)] flex-col overflow-hidden rounded-t-[14px] rounded-b-none border border-b-0 border-line bg-control max-[760px]:mx-[8px]"
    >
      {/* 按 6072e9be6 恢复（LP-0467）：旧位置 assets/harness/features/composer/composer-dom.js:27-38，保留排队消息与会话目标无障碍区域名 */}
      {hasQueueRegion ? (
        <div role="region" aria-label="排队消息" className="w-full min-w-0">
          <QueueSection
            items={queuedItems}
            threadId={pane.threadId}
            backend={pane.backend}
            supportsRemoteQueue={props.supportsRemoteQueue}
            supportsQueueSendNow={props.queueSendNowSupported}
            active={props.confirmedRunning === true}
            compacting={props.compacting}
            waitingForForm={waitingForForm}
            readOnly={pane.capabilities.readOnly}
            busy={props.queueBusy}
            connected={props.connected}
            queuedEditRecoveryBusy={props.queuedEditRecoveryBusy}
            recovery={props.queuedEditRecovery}
            onReorderQueued={props.onReorderQueued}
            onEditQueued={props.onEditQueued}
            onSteerQueued={props.onSteerQueued}
            onPauseQueued={props.onPauseQueued}
            onResumeQueued={props.onResumeQueued}
            onDeleteQueued={props.onDeleteQueued}
            onCheckQueuedEdit={props.onCheckQueuedEdit}
            onCopyRecoveryDraft={props.onCopyRecoveryDraft}
            onResumeQueuedEdit={props.onResumeQueuedEdit}
            onDismissQueuedEdit={props.onDismissQueuedEdit}
            onManualUnlockQueuedEdit={props.onManualUnlockQueuedEdit}
          />
        </div>
      ) : null}

      <ScheduledMessagesListBar
        items={scheduledItems}
        disabled={composerDisabled}
        embedded
        onEditScheduled={props.onEditScheduledMessage}
        onCancelScheduled={props.onCancelScheduledMessage}
      />

      {/* 用户要求（UI-040）：主会话目标卡融合进单层 .composer-context，移除旧 GoalStatusBar 双层重复条 */}
      {resolvedGoalNode ? (
        <div
          role="region"
          aria-label="会话目标"
          className={cn("w-full min-w-0", (hasQueueRegion || scheduledItems.length > 0) && "shadow-[inset_0_1px_var(--line)]")}
        >
          {resolvedGoalNode}
        </div>
      ) : null}
    </div>
  );
}
