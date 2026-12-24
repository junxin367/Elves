import { parsePastedCodexSkills, parsePastedInlineMentionsFromHtml } from "../../protocol/composer/composer-rules";
import { evaluateSubmitInstanceGuard, resolveCompactionSubmitBlockReason } from "../runtime/composerController";
import { type PromptEditorApprovalElement, blurPromptForApproval, isUserInitiatedCompactFocus } from "./ComposerBanners";
import type { ConversationBackend, InlineQuoteChip } from "./conversationModel";
import type { PromptComposerProps, PromptEditorDocSnapshot } from "./promptComposerTypes";

export interface ProseMirrorEditorFocusContext {
  readonly editorEl: PromptEditorApprovalElement | null | undefined;
  readonly hostEl?: PromptEditorApprovalElement | null | undefined;
  readonly compactForDock?: boolean;
  readonly recentFormPointerAt?: number;
  readonly nowMs?: number;
  readonly doc?: {
    readonly activeElement?: unknown;
    readonly documentElement?: { readonly dataset?: { readonly inputModality?: string } };
  } | null;
  readonly onComposerFocusIntent?: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0466）：旧位置 assets/harness/features/composer/composer-approval-focus.js:319-334。
 * 审批紧凑态下 ProseMirror 编辑器收到未授权程序性聚焦时立即经 blurPromptForApproval 踢出，绝不误触发展开压扁审批卡。
 */
export function handleProseMirrorEditorFocus(ctx: ProseMirrorEditorFocusContext): boolean {
  const doc = ctx.doc !== undefined ? ctx.doc : typeof document !== "undefined" ? document : null;
  const editorEl = ctx.editorEl ?? ctx.hostEl ?? null;
  const isCompact =
    ctx.compactForDock === true ||
    Boolean(editorEl?.closest?.(".composer.is-compact-for-approval")) ||
    Boolean(ctx.hostEl?.closest?.(".composer.is-compact-for-approval"));
  if (isCompact) {
    const authorizedEditFocusAt = Math.max(editorEl?._authorizedEditFocusAt ?? 0, ctx.hostEl?._authorizedEditFocusAt ?? 0);
    const userInitiated = isUserInitiatedCompactFocus({
      nowMs: ctx.nowMs,
      recentFormPointerAt: ctx.recentFormPointerAt,
      authorizedEditFocusAt,
      inputModality: doc?.documentElement?.dataset?.inputModality ?? null,
    });
    if (!userInitiated) {
      blurPromptForApproval(editorEl, doc);
      return false;
    }
  }
  ctx.onComposerFocusIntent?.();
  return true;
}

export function serializePromptDocSignature(snapshot: PromptEditorDocSnapshot): string {
  const skillsSig = snapshot.skills
    .map(
      item =>
        `${item.name}\u001F${item.path}\u001F${item.displayName ?? ""}\u001F${item.backend ?? ""}\u001F${item.unresolved ? "1" : "0"}\u001F${item._offset ?? ""}\u001F${item._order ?? ""}`,
    )
    .join("\u001E");
  const filesSig = snapshot.fileMentions
    .map(
      item =>
        `${item.projectId ?? ""}\u001F${item.path}\u001F${item.isDir ? "1" : "0"}\u001F${item.unresolved ? "1" : "0"}\u001F${item._offset ?? ""}\u001F${item._order ?? ""}`,
    )
    .join("\u001E");
  const quotesSig = snapshot.inlineQuotes
    .map(
      item =>
        `${item.id}\u001F${item.kind}\u001F${item.text}\u001F${item.role ?? ""}\u001F${item.sourceMessageId ?? ""}\u001F${item.sourceThreadId ?? ""}\u001F${item.language ?? ""}\u001F${item._offset ?? ""}\u001F${item._order ?? ""}`,
    )
    .join("\u001E");
  return `${snapshot.text}\u001D${snapshot.hasGoal ? "1" : "0"}\u001D${snapshot.scheduledAtMs ?? ""}\u001D${snapshot.hasCompact ? "1" : "0"}\u001D${skillsSig}\u001D${filesSig}\u001D${quotesSig}`;
}

export function isTouchShortcutDevice(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

// 用户要求（2026-12-08）：侧边会话排队消息效果、拖拽/键盘排序、按钮/更多菜单及排队编辑全部对齐主会话逻辑，
// 并按主/侧边会话区分输入框无障碍标签与动态快捷键占位文案（LP-0550 按 6072e9be6 恢复：旧位置 assets/harness/features/conversation/conversation-pane.js:331,341-344）。
export function resolveComposerPromptAriaLabel(isSidePane = false): string {
  return isSidePane ? "发送侧边消息" : "消息输入";
}

export interface ClippedRectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/**
 * 按 6072e9be6 恢复（LP-0654）：旧位置 assets/harness/features/quotes/render.js:381-418。
 * 计算视口与所有 overflow 裁切祖先容器矩形的交集，判断触发胶囊是否仍处于可见区；滑出即关闭防止浮层悬空压盖。
 */
export function computeClippedTriggerVisibility(
  rect: ClippedRectLike,
  clipRects: readonly Pick<ClippedRectLike, "left" | "top" | "right" | "bottom">[],
  viewport: { readonly width: number; readonly height: number },
): boolean {
  let visLeft = 0;
  let visTop = 0;
  let visRight = viewport.width || 1200;
  let visBottom = viewport.height || 800;
  for (const cr of clipRects) {
    visLeft = Math.max(visLeft, cr.left);
    visRight = Math.min(visRight, cr.right);
    visTop = Math.max(visTop, cr.top);
    visBottom = Math.min(visBottom, cr.bottom);
  }
  return !(
    rect.width <= 0 ||
    rect.height <= 0 ||
    visRight <= visLeft ||
    visBottom <= visTop ||
    rect.bottom <= visTop ||
    rect.top >= visBottom ||
    rect.right <= visLeft ||
    rect.left >= visRight
  );
}

export function computeQuotePreviewPosition(
  triggerRect: Pick<ClippedRectLike, "left" | "top" | "bottom">,
  viewport: { readonly width: number; readonly height: number },
  popoverWidth = 320,
): { readonly left: number; readonly top: number; readonly placement: "top" | "bottom" } {
  const vw = viewport.width || 1200;
  const vh = viewport.height || 800;
  const left = Math.max(8, Math.min(vw - popoverWidth - 8, triggerRect.left));
  // 遵循 DESIGN.md 第 58 条：触发芯片靠近视口顶部且下方空间更充裕时自动翻转至下方，防止被顶栏或视口上缘裁切。
  const spaceAbove = triggerRect.top;
  const spaceBelow = vh - triggerRect.bottom;
  if (spaceAbove < 200 && spaceBelow > spaceAbove) {
    return {
      left: Math.round(left),
      top: Math.round(Math.min(vh - 8, triggerRect.bottom + 8)),
      placement: "bottom",
    };
  }
  const top = Math.max(8, triggerRect.top - 8);
  return { left: Math.round(left), top: Math.round(top), placement: "top" };
}

export function collectClipAncestorRects(trigger: HTMLElement): Pick<ClippedRectLike, "left" | "top" | "right" | "bottom">[] {
  const rects: Pick<ClippedRectLike, "left" | "top" | "right" | "bottom">[] = [];
  if (typeof getComputedStyle !== "function") return rects;
  let clipAncestor = trigger.parentElement;
  while (clipAncestor && clipAncestor !== document.body && clipAncestor !== document.documentElement) {
    if (typeof clipAncestor.getBoundingClientRect === "function") {
      const st = getComputedStyle(clipAncestor);
      const clipsX = Boolean(st && /(?:auto|scroll|hidden|clip)/.test(st.overflowX || st.overflow || ""));
      const clipsY = Boolean(st && /(?:auto|scroll|hidden|clip)/.test(st.overflowY || st.overflow || ""));
      if (clipsX || clipsY) {
        const cr = clipAncestor.getBoundingClientRect();
        rects.push({
          left: clipsX ? cr.left : 0,
          right: clipsX ? cr.right : window.innerWidth || 1200,
          top: clipsY ? cr.top : 0,
          bottom: clipsY ? cr.bottom : window.innerHeight || 800,
        });
      }
    }
    clipAncestor = clipAncestor.parentElement;
  }
  return rects;
}

export interface ContextMenuPasteResult {
  readonly handled?: boolean;
  readonly failed?: boolean;
  readonly attached?: boolean;
  readonly text?: string;
  readonly html?: string;
}

export interface CreatePromptContextMenuPasteHandlerParams {
  readonly isDisposed: () => boolean;
  readonly isConnectedElement: () => boolean;
  readonly isPromptDisabled: () => boolean;
  readonly isPaneConnected: () => boolean;
  readonly getVersion: () => number;
  readonly getBackend: () => ConversationBackend;
  readonly getEditingQueued?: () => unknown;
  readonly allowAbsoluteFileMentions?: boolean;
  readonly readClipboardPayload: () => Promise<ContextMenuPasteResult | null | undefined>;
  readonly onFocusEditor?: () => void;
  readonly onApplyPastedInlineMentions?: (parsed: unknown) => { readonly handled?: boolean } | null | undefined;
  readonly onApplyPastedSkills?: (parsed: unknown) => { readonly handled?: boolean } | null | undefined;
  readonly onInsertPlainText?: (text: string) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0348）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:670-727。
 * 供 TextContextMenu 右键粘贴调用：硬离线返回 { handled: false } 委托给原生纯文本剪贴板路径，在线走附件/芯片粘贴并校验跨 await 守卫。
 */
export function createPromptContextMenuPasteHandler(params: CreatePromptContextMenuPasteHandlerParams) {
  return async (_context?: { readonly snapshot?: unknown }): Promise<ContextMenuPasteResult> => {
    if (params.isDisposed() || !params.isConnectedElement() || params.isPromptDisabled()) {
      return { handled: true };
    }
    // 硬离线时附件上传已禁用，右键粘贴直接交由 TextContextMenu 原生纯文本剪贴板路径完成本地草稿粘贴，避免被静默吞掉。（LP-0348 按 6072e9be6 恢复）
    if (!params.isPaneConnected()) {
      return { handled: false };
    }
    const pasteVersion = params.getVersion();
    const pasteBackend = params.getBackend();
    const pasteQueued = params.getEditingQueued?.();
    const result = await params.readClipboardPayload();
    if (!result?.handled) {
      return result ?? { handled: false };
    }
    if (
      params.isDisposed() ||
      !params.isConnectedElement() ||
      params.isPromptDisabled() ||
      params.getVersion() !== pasteVersion ||
      params.getBackend() !== pasteBackend ||
      params.getEditingQueued?.() !== pasteQueued
    ) {
      return { handled: true };
    }
    if (result.attached === true) {
      params.onFocusEditor?.();
      return { handled: true };
    }
    const rawText = typeof result.text === "string" ? result.text.replace(/\r\n?/g, "\n") : "";
    const rawHtml = typeof result.html === "string" ? result.html : "";
    if (!rawText && !rawHtml) {
      return { handled: true };
    }
    params.onFocusEditor?.();
    const parsedInline = rawHtml
      ? parsePastedInlineMentionsFromHtml(rawHtml, {
          backend: pasteBackend,
          ...(params.allowAbsoluteFileMentions === true ? { allowAbsoluteFileMentions: true } : {}),
        })
      : null;
    if (parsedInline && params.onApplyPastedInlineMentions?.(parsedInline)?.handled) {
      return { handled: true };
    }
    const parsedSkills = parsePastedCodexSkills({ html: rawHtml, plain: rawText, backend: pasteBackend });
    if (parsedSkills?.skills?.length && params.onApplyPastedSkills?.(parsedSkills)?.handled) {
      return { handled: true };
    }
    if (!rawText) return { handled: true };
    if (params.onInsertPlainText) {
      params.onInsertPlainText(rawText);
      return { handled: true };
    }
    return { handled: true, text: rawText };
  };
}

export interface InlineQuotePreviewState {
  readonly quote: InlineQuoteChip;
  readonly left: number;
  readonly top: number;
  readonly placement?: "top" | "bottom";
  readonly chipEl: HTMLElement;
}

export interface InlineChipClickContext {
  readonly host: Pick<HTMLElement, "getAttribute">;
  readonly downX: number;
  readonly downY: number;
  readonly isDisabled: boolean;
  readonly isPromptDisabled?: boolean;
  readonly connected: boolean;
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly onOpenScheduleDialog: () => void;
  readonly onOpenSkillFile?: (path: string) => void;
  readonly onOpenFileMention?: (path: string, options?: { readonly isDir?: boolean; readonly projectId?: string }) => void;
  readonly onNotice: (message: string, isError?: boolean) => void;
  readonly onToggleQuotePreview: (quote: InlineQuoteChip, quoteChip: HTMLElement) => void;
}

/** 按 6072e9be6 恢复（LP-0188 / LP-0472 C4-0204）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:482-545。 */
export function handleProseMirrorInlineChipClick(
  event: Pick<MouseEvent, "clientX" | "clientY" | "preventDefault"> & { readonly target: EventTarget | null },
  ctx: InlineChipClickContext,
): void {
  if (Math.hypot(event.clientX - ctx.downX, event.clientY - ctx.downY) > 6) return;
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  if (sel && !sel.isCollapsed) return;
  const target = event.target as HTMLElement | null;
  if (!target || typeof target.closest !== "function") return;

  const scheduledChip = target.closest<HTMLElement>(".inline-scheduled");
  if (scheduledChip) {
    // 按 6072e9be6 恢复（LP-0188 / LP-0472 C4-0204）：旧位置 assets/harness/features/composer/composer-editor-bindings.js:483-490；
    // 禁用态/业务只读编辑框不响应点击修改定时时间且静默拦截（与 not-allowed 光标一致），非只读时硬离线才提示断线原因。
    if (ctx.isPromptDisabled || ctx.isDisabled || ctx.host.getAttribute("aria-disabled") === "true") {
      return;
    }
    event.preventDefault();
    if (!ctx.connected) {
      ctx.onNotice("连接已中断，恢复连接后可修改定时发送", true);
      return;
    }
    ctx.onOpenScheduleDialog();
    return;
  }

  // 禁用态编辑框不响应点击打开 Skill 或打开工作区文件。
  if (ctx.isDisabled || ctx.host.getAttribute("aria-disabled") === "true") return;

  const skillChip = target.closest<HTMLElement>('.inline-skill[data-skill-openable="true"]');
  if (skillChip) {
    const skillPath = skillChip.dataset?.skillPath || "";
    if (skillPath) {
      event.preventDefault();
      ctx.onOpenSkillFile?.(skillPath);
    }
    return;
  }

  const fileChip = target.closest<HTMLElement>('.inline-file:not([data-file-mention-unresolved="true"])');
  if (fileChip) {
    const filePath = fileChip.dataset?.fileMentionPath || fileChip.dataset?.path || "";
    if (filePath) {
      event.preventDefault();
      ctx.onOpenFileMention?.(filePath, {
        isDir: fileChip.dataset?.fileMentionDir === "true",
        projectId: fileChip.dataset?.fileMentionProjectId || undefined,
      });
    }
    return;
  }

  const quoteChip = target.closest<HTMLElement>(".inline-quote");
  if (quoteChip) {
    event.preventDefault();
    const quoteId = quoteChip.dataset?.quoteId || quoteChip.dataset?.inlineQuoteId || "";
    const matched =
      ctx.inlineQuotes.find(q => q.id === quoteId) ??
      (quoteChip.textContent?.trim()
        ? {
            id: quoteId || "inline-quote-preview",
            kind: (quoteChip.dataset?.kind === "code" ? "code" : "message") as InlineQuoteChip["kind"],
            text: quoteChip.dataset?.quoteText || quoteChip.textContent.trim(),
            role: quoteChip.dataset?.role || undefined,
          }
        : null);
    if (!matched) return;
    ctx.onToggleQuotePreview(matched, quoteChip);
  }
}

export interface PromptSubmissionBlockNotice {
  readonly message: string;
  readonly variant?: "error";
}

/** 校验 UI 提交入口的实例启用态、Fast/权限保存中、待确认回执、附件读取、额度受限及压缩阻断。 */
export function validatePromptComposerSubmission(props: PromptComposerProps): PromptSubmissionBlockNotice | null {
  const {
    backend,
    goalMode = false,
    scheduledAtMs = null,
    creating = false,
    compacting = false,
    editingQueued = false,
    selectedInstanceId,
    instanceDisabled = false,
  } = props;

  // 用户要求未启用类型不可发起新输入；打开旧深链仍可查看历史，不会因此停止原生正在执行的任务。（LP-0092 按 6072e9be6 恢复）
  const instanceGuard = evaluateSubmitInstanceGuard({
    creating,
    backend,
    instanceId: selectedInstanceId,
    instanceEnabled: instanceDisabled === true ? false : undefined,
    hasThread: !creating,
  });
  if (!instanceGuard.allowed) {
    return { message: instanceGuard.reason || "当前会话实例已在设置中停用", variant: "error" };
  }
  // 按 6072e9be6 恢复（LP-0540）：旧位置 assets/harness/features/composer/session-send-controller.js:1520-1543
  // Fast/权限保存中、待确认回执与附件读取中在 UI 提交入口即刻提示并拦截，与 composerController 双层对齐。
  // 按 6072e9be6 修复（LP-0207）：仅实际写入保存 Fast（saving）时拦截提交，模型目录冷启动 loading 不得阻断发送。
  if (props.fastMode?.saving === true) {
    return { message: "正在保存 Fast 设置，请稍后再发送" };
  }
  const extProps = props as PromptComposerProps & {
    readonly permissionsSaving?: boolean;
    readonly attachmentsLoading?: boolean;
    readonly quotaLimited?: boolean;
    readonly quotaLimitedReason?: string;
  };
  if (extProps.permissionsSaving === true) {
    return { message: "正在保存权限，请稍后发送" };
  }
  if ((props.pendingReceipts ?? []).some(item => item.kind !== "failed_recovery" && item.kind !== "instance_disabled")) {
    return { message: "上次操作结果尚未确认，请先核对回执后再发送。", variant: "error" };
  }
  if (extProps.attachmentsLoading === true) {
    return { message: "附件正在读取，请稍候再发送" };
  }
  if (extProps.quotaLimited === true && !(typeof scheduledAtMs === "number" && scheduledAtMs > 0)) {
    return { message: extProps.quotaLimitedReason || "当前额度受限，暂无法立即发送", variant: "error" };
  }
  // 按 6072e9be6 恢复（LP-0053）：旧位置 assets/harness/features/composer/session-send-controller.js:1805-1837
  // 压缩进行中且不支持压缩排队时拦截提交并弹出含「压缩」原因提示。
  const compactionBlockReason = resolveCompactionSubmitBlockReason({
    creating,
    backend,
    goalMode,
    scheduledAtMs,
    editingQueued,
    compacting,
  });
  if (compactionBlockReason) {
    return { message: compactionBlockReason, variant: "error" };
  }
  return null;
}
