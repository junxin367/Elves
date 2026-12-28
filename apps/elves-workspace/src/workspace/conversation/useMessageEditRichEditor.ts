// 行内历史消息富文本编辑 Hook：
// 复用主输入区同一套 ProseMirror 内核（prosemirror-prompt.js / prosemirrorPromptBridge.ts），
// 为 MessageEditInline 提供行内引用（.inline-quote）、工作区/跨项目文件（.inline-file）、三后端 Skill（.inline-skill）
// 的原位标签渲染、单步退格/撤销、点击预览/打开文件/移除引用、富文本复制粘贴与 `/`（仅 Skill）/`@` 文件补全。

import { showToast } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  isAppleTouchShortcutPlatform,
  isTouchOnlyShortcutEnvironment,
  parsePastedCodexSkills,
  parsePastedInlineMentionsFromHtml,
  resolveSendShortcutAction,
} from "../../protocol/composer/composer-rules";
import { resolveMessageEditKeyAction } from "../../protocol/messages/message-edit";
import { type PromptEditorSizingElement, shouldFollowEndForPromptInput, syncPromptEditorHeight } from "./ComposerBodyParts";
import {
  type EscapedMenuSuppressionEntry,
  type SlashAutocompleteItem,
  type WorkspaceFileCandidate,
  buildEscapedMenuSuppressionEntry,
} from "./composerAutocompleteModel";
import type { ConversationBackend, FileMentionChip, InlineQuoteChip, SkillChip, TopQuoteCard } from "./conversationCoreModel";
import type { EditableMessageDraft } from "./messageEditDraftModel";
import { readBrowserClipboardPayload } from "./promptComposerModel";
import type { PromptEditorBridge, PromptEditorDocSnapshot, PromptEditorHandle } from "./promptComposerTypes";
import {
  consumePromptInputMeta,
  focusPromptEditorAtEnd,
  markPromptInputMetaHeightSynced,
  peekPromptInputMeta,
  registerPromptFileMentionHostContext,
  registerProseMirrorPasteHandler,
  syncComposerAutocompleteAria,
} from "./prosemirrorPromptBridge";
import { applyPastedCodexSkills, applyPastedInlineMentions, handleAutocompleteMenuKey, indexKnownSkillsByPath } from "./usePromptComposerHandlers";
import { type EditableProseMirrorPasteHost, insertPlainTextIntoProseMirrorHost } from "./usePromptComposerInputHelpers";
import { useComposerAutocomplete } from "./usePromptComposerKeyHandlers";
import { useProseMirrorInlineChipClicks } from "./usePromptComposerLifecycle";
import {
  collectClipAncestorRects,
  computeClippedTriggerVisibility,
  createPromptContextMenuPasteHandler,
  serializePromptDocSignature,
} from "./usePromptComposerLifecycleHelpers";

export interface MessageEditRichDocState {
  readonly text: string;
  readonly skills: readonly SkillChip[];
  readonly fileMentions: readonly FileMentionChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
}

export interface MessageEditAutocompleteAnchor {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly placement: "top" | "bottom";
}

export interface UseMessageEditRichEditorParams {
  readonly itemId: string;
  readonly backend?: ConversationBackend;
  readonly formRef?: RefObject<HTMLFormElement | null>;
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly extracted: EditableMessageDraft;
  readonly docState: MessageEditRichDocState;
  readonly hasTopQuotes: boolean;
  readonly inputReadOnly: boolean;
  readonly locked: boolean;
  readonly sendShortcut: "enter" | "ctrl_enter";
  readonly isAndroidContainer: boolean;
  readonly slashItems?: readonly SlashAutocompleteItem[];
  readonly workspaceFiles?: readonly WorkspaceFileCandidate[];
  readonly onSearchWorkspaceFiles?: (query: string) => void;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void | Promise<void>;
  readonly onJumpToQuoteSource?: (quote: TopQuoteCard) => void;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly onDocStateChange: (next: MessageEditRichDocState, opts?: { readonly fromUser?: boolean }) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
  readonly userDirtyRef: { current: boolean };
  readonly lastEditItemIdRef: { readonly current: string };
}

function toDocSnapshot(state: MessageEditRichDocState): PromptEditorDocSnapshot {
  return {
    text: state.text,
    skills: state.skills,
    fileMentions: state.fileMentions,
    inlineQuotes: state.inlineQuotes,
    hasGoal: false,
    scheduledAtMs: null,
    hasCompact: false,
  };
}

export function useMessageEditRichEditor(params: UseMessageEditRichEditorParams) {
  const {
    itemId,
    backend,
    formRef,
    createPromptEditor,
    extracted,
    docState,
    hasTopQuotes,
    inputReadOnly,
    locked,
    sendShortcut,
    isAndroidContainer,
    slashItems,
    workspaceFiles,
    onSearchWorkspaceFiles,
    onOpenFileLink,
    onJumpToQuoteSource,
    onNotice,
    onDocStateChange,
    onCancel,
    onSubmit,
    userDirtyRef,
    lastEditItemIdRef,
  } = params;

  const effectiveBackend: ConversationBackend = backend ?? "codex";
  const pmHostRef = useRef<HTMLDivElement | null>(null);
  const pmHandleRef = useRef<PromptEditorHandle | null>(null);
  const latestDocSignatureFromPmRef = useRef<string | null>(null);
  const composingRef = useRef(false);
  const [isComposing, setIsComposing] = useState(false);
  const forcePlainPasteRef = useRef(false);
  const [pmMounted, setPmMounted] = useState(false);
  const [autocompleteAnchor, setAutocompleteAnchor] = useState<MessageEditAutocompleteAnchor | null>(null);

  // 历史消息行内编辑的 `/` 补全仅开放 Skill 条目，屏蔽 `/compact`、`/goal`、`/new`、`/schedule` 等会话级控制命令。
  const editSlashItems = useMemo(() => (slashItems ?? []).filter(entry => entry.kind === "skill"), [slashItems]);
  const knownSkillsById = useMemo(() => indexKnownSkillsByPath(editSlashItems), [editSlashItems]);

  const notify = useCallback(
    (message: string, isError?: boolean) => {
      if (onNotice) onNotice(message, isError);
      else showToast(message, { variant: isError ? "error" : "info" });
    },
    [onNotice],
  );

  const currentDocSnapshot = useMemo(() => toDocSnapshot(docState), [docState]);
  const currentDocSignature = useMemo(() => serializePromptDocSignature(currentDocSnapshot), [currentDocSnapshot]);
  const extractedSnapshot = useMemo<PromptEditorDocSnapshot>(
    () => ({
      text: extracted.docText,
      skills: extracted.skills,
      fileMentions: extracted.fileMentions,
      inlineQuotes: extracted.inlineQuotes,
      hasGoal: false,
      scheduledAtMs: null,
      hasCompact: false,
    }),
    [extracted.docText, extracted.fileMentions, extracted.inlineQuotes, extracted.skills],
  );
  const extractedSignature = useMemo(() => serializePromptDocSignature(extractedSnapshot), [extractedSnapshot]);

  const autocomplete = useComposerAutocomplete({
    paneId: `msg-edit-${itemId}`,
    backend: effectiveBackend,
    text: docState.text,
    isDisabled: inputReadOnly,
    isPromptDisabled: inputReadOnly,
    isComposing,
    pmHostRef,
    skills: docState.skills,
    fileMentions: docState.fileMentions,
    inlineQuotes: docState.inlineQuotes,
    slashItems: editSlashItems,
    workspaceFiles: workspaceFiles ?? [],
    onSearchWorkspaceFiles,
    onTextChange: (nextText: string) => {
      onDocStateChange({ ...docState, text: nextText }, { fromUser: true });
    },
    onNotice: notify,
  });

  const closeFileMentionMenu = useCallback(() => {
    const q = autocomplete.activeTriggerQuery;
    if (q?.trigger === "@") {
      autocomplete.setEscapedAt(buildEscapedMenuSuppressionEntry(q, docState.text, effectiveBackend));
    }
  }, [autocomplete, docState.text, effectiveBackend]);

  const closeAutocompleteMenus = useCallback(() => {
    const q = autocomplete.activeTriggerQuery;
    if (!q) return;
    const entry = buildEscapedMenuSuppressionEntry(q, docState.text, effectiveBackend);
    if (q.trigger === "/") autocomplete.setEscapedSlash(entry);
    else autocomplete.setEscapedAt(entry);
  }, [autocomplete, docState.text, effectiveBackend]);

  const handleEscapeTrigger = useCallback(
    (entry: EscapedMenuSuppressionEntry | null, trigger: "/" | "@") => {
      if (trigger === "/") autocomplete.setEscapedSlash(entry);
      else autocomplete.setEscapedAt(entry);
    },
    [autocomplete],
  );

  const handleSkillChipOpen = useCallback(
    (rawPath: string) => {
      closeAutocompleteMenus();
      if (!rawPath) return;
      if (onOpenFileLink) {
        void onOpenFileLink(rawPath);
      }
    },
    [closeAutocompleteMenus, onOpenFileLink],
  );

  const handleFileMentionChipOpen = useCallback(
    (rawPath: string, chipOpts?: { readonly isDir?: boolean; readonly projectId?: string }) => {
      closeAutocompleteMenus();
      if (!rawPath) return;
      if (chipOpts?.isDir) {
        notify("目录暂不支持直接打开预览，可在文件面板查看", false);
        return;
      }
      if (onOpenFileLink) {
        void onOpenFileLink(rawPath);
      }
    },
    [closeAutocompleteMenus, notify, onOpenFileLink],
  );

  const { inlineQuotePreview, closeInlineQuotePreview } = useProseMirrorInlineChipClicks({
    pmHostRef,
    pmMounted,
    isDisabled: inputReadOnly,
    connected: true,
    inlineQuotes: docState.inlineQuotes,
    onOpenScheduleDialog: () => {},
    onOpenSkillFile: handleSkillChipOpen,
    onOpenFileMention: handleFileMentionChipOpen,
    onNotice: notify,
  });

  const handleRemoveInlineQuote = useCallback(
    (quoteId: string) => {
      if (inputReadOnly || !quoteId) return;
      closeInlineQuotePreview();
      const removed = pmHandleRef.current?.removeInlineQuoteById?.(quoteId);
      if (!removed) {
        onDocStateChange(
          {
            ...docState,
            inlineQuotes: docState.inlineQuotes.filter(q => q.id !== quoteId),
          },
          { fromUser: true },
        );
      }
    },
    [closeInlineQuotePreview, docState, inputReadOnly, onDocStateChange],
  );

  const handleLocateInlineQuote = useCallback(
    (quote: InlineQuoteChip) => {
      onJumpToQuoteSource?.({
        id: quote.id,
        kind: quote.kind === "code" ? "code" : "message",
        role: quote.role,
        text: quote.text,
        sourceMessageId: quote.sourceMessageId,
        sourceThreadId: quote.sourceThreadId,
        language: quote.language,
      });
    },
    [onJumpToQuoteSource],
  );

  const latestRef = useRef({
    sendShortcut,
    locked,
    inputReadOnly,
    isAndroidContainer,
    effectiveBackend,
    hasTopQuotes,
    docState,
    knownSkillsById,
    inlineQuotePreview,
    closeInlineQuotePreview,
    autocomplete,
    closeAutocompleteMenus,
    closeFileMentionMenu,
    handleEscapeTrigger,
    notify,
    onDocStateChange,
    onCancel,
    onSubmit,
    initialSnapshot: currentDocSnapshot,
  });
  latestRef.current = {
    sendShortcut,
    locked,
    inputReadOnly,
    isAndroidContainer,
    effectiveBackend,
    hasTopQuotes,
    docState,
    knownSkillsById,
    inlineQuotePreview,
    closeInlineQuotePreview,
    autocomplete,
    closeAutocompleteMenus,
    closeFileMentionMenu,
    handleEscapeTrigger,
    notify,
    onDocStateChange,
    onCancel,
    onSubmit,
    initialSnapshot: currentDocSnapshot,
  };

  // 挂载 ProseMirror 实例：不把 itemId / text 放入依赖，切换消息仅通过 setDoc 同步避免销毁重建闪烁。
  useEffect(() => {
    const host = pmHostRef.current;
    if (!createPromptEditor || !host) {
      setPmMounted(false);
      return;
    }
    const handle = createPromptEditor({
      element: host,
      placeholder: "",
      readOnly: false,
      disabled: latestRef.current.inputReadOnly,
      allowSkills: true,
      allowedSkillBackend: effectiveBackend,
      allowGoal: false,
      allowScheduled: false,
      allowCompact: false,
      allowAbsoluteFileMentions: true,
      allowSteerShortcut: false,
      isAndroidContainer: latestRef.current.isAndroidContainer,
      sendShortcut: latestRef.current.sendShortcut,
      getSendShortcut: () => latestRef.current.sendShortcut,
      initialSnapshot: latestRef.current.initialSnapshot,
      onDocChanged: snapshot => {
        latestDocSignatureFromPmRef.current = serializePromptDocSignature(snapshot);
        const pmMeta = peekPromptInputMeta(host);
        syncPromptEditorHeight(host as unknown as PromptEditorSizingElement, false, {
          followEnd: pmMeta ? shouldFollowEndForPromptInput(pmMeta) : true,
          text: snapshot.text,
          selectionAtEnd: pmMeta?.caretAtEnd,
        });
        markPromptInputMetaHeightSynced(host, snapshot.text);
        latestRef.current.onDocStateChange(
          {
            text: snapshot.text,
            skills: snapshot.skills,
            fileMentions: snapshot.fileMentions,
            inlineQuotes: snapshot.inlineQuotes,
          },
          { fromUser: true },
        );
      },
      onSelectionChanged: info => {
        const nextComposing = Boolean(info.composing);
        composingRef.current = nextComposing;
        setIsComposing(prev => (prev === nextComposing ? prev : nextComposing));
        latestRef.current.autocomplete.handleSelectionChanged(info);
      },
      onCompositionStart: () => {
        composingRef.current = true;
        setIsComposing(true);
      },
      onCompositionEnd: () => {
        composingRef.current = false;
        setIsComposing(false);
      },
      onKeydown: event => {
        const cur = latestRef.current;
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && String(event.key || "").toLowerCase() === "v") {
          forcePlainPasteRef.current = true;
          setTimeout(() => {
            forcePlainPasteRef.current = false;
          }, 0);
          return false;
        }
        if (event.isComposing || event.keyCode === 229 || composingRef.current) return false;
        if (event.key === "Escape" && cur.inlineQuotePreview) {
          event.preventDefault();
          cur.closeInlineQuotePreview();
          return true;
        }
        if (cur.autocomplete.activeTriggerQuery) {
          const menuHandled = handleAutocompleteMenuKey(event, {
            activeTriggerQuery: cur.autocomplete.activeTriggerQuery,
            flatEntries: cur.autocomplete.autocompleteEntries.flat,
            autocompleteIndex: cur.autocomplete.autocompleteIndex,
            text: cur.docState.text,
            backend: cur.effectiveBackend,
            setAutocompleteIndex: cur.autocomplete.setAutocompleteIndex,
            onSelectSlashItem: cur.autocomplete.handleSelectSlashItem,
            onSelectFileMention: cur.autocomplete.handleSelectFileMention,
            onEscapeTrigger: cur.handleEscapeTrigger,
          });
          if (menuHandled) return true;
        }
        const action = resolveMessageEditKeyAction(
          {
            key: event.key,
            keyCode: event.keyCode,
            isComposing: event.isComposing,
            shiftKey: event.shiftKey,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            altKey: event.altKey,
          },
          {
            sendShortcut: cur.sendShortcut,
            locked: cur.locked,
            isAndroidContainer: cur.isAndroidContainer,
            touchOnly: isTouchOnlyShortcutEnvironment(),
            isAppleTouch: isAppleTouchShortcutPlatform(),
            inputReadOnly: cur.inputReadOnly,
            inputDisabled: cur.inputReadOnly,
            resolveSendShortcut: resolveSendShortcutAction,
          },
        );
        if (action === "cancel") {
          event.preventDefault();
          cur.onCancel();
          return true;
        }
        if (action === "send") {
          event.preventDefault();
          cur.closeAutocompleteMenus();
          cur.onSubmit();
          return true;
        }
        if (action === "ignore" || action === "newline-blocked") {
          event.preventDefault();
          return true;
        }
        return false;
      },
    });
    pmHandleRef.current = handle;
    setPmMounted(true);
    focusPromptEditorAtEnd(handle);
    return () => {
      handle.destroy();
      if (pmHandleRef.current === handle) pmHandleRef.current = null;
      setPmMounted(false);
    };
  }, [createPromptEditor, effectiveBackend]);

  // 注册 `@` 文件提及宿主上下文与富文本剪贴板粘贴还原处理器（行内引用/文件/Skill，禁用目标/定时）。
  useEffect(() => {
    const host = pmHostRef.current;
    if (!host || !pmMounted) return;
    const unregisterFileCtx = registerPromptFileMentionHostContext(host, {
      hasTarget: () => true,
      isCreating: () => false,
      getCurrentProjectId: () => "",
      closeFileMentionMenu: () => latestRef.current.closeFileMentionMenu(),
      notify: (msg, isErr) => latestRef.current.notify(msg, isErr),
    });
    const unregisterPaste = registerProseMirrorPasteHandler(host, event => {
      const cur = latestRef.current;
      if (cur.inputReadOnly) return false;
      const forcePlain = forcePlainPasteRef.current;
      forcePlainPasteRef.current = false;
      const dt = event.clipboardData;
      if (!dt) return false;
      const html = dt.getData("text/html") || "";
      const plain = (dt.getData("text/plain") || "").replace(/\r\n?/g, "\n");
      if (!forcePlain) {
        const pasteOpts = {
          pmHost: host,
          backend: cur.effectiveBackend,
          knownSkillsById: cur.knownSkillsById,
          existingSkills: cur.docState.skills,
          existingFileMentions: cur.docState.fileMentions,
          existingInlineQuotes: cur.docState.inlineQuotes,
          allowGoalBadge: false,
          allowScheduledBadge: false,
          allowCompactBadge: false,
          hasTopQuotes: cur.hasTopQuotes,
          onNotice: cur.notify,
        };
        const parsedInline = html ? parsePastedInlineMentionsFromHtml(html, { backend: cur.effectiveBackend, allowAbsoluteFileMentions: true }) : null;
        if (parsedInline && applyPastedInlineMentions(parsedInline, pasteOpts).handled) {
          event.preventDefault();
          return true;
        }
        const parsedSkills = parsePastedCodexSkills({ html, plain, backend: cur.effectiveBackend });
        if (parsedSkills?.skills?.length && applyPastedCodexSkills(parsedSkills, pasteOpts).handled) {
          event.preventDefault();
          return true;
        }
      }
      // 用户要求（UI-038 + Elves Debug 实机空行闭环修复）：行内编辑框同步第 ⑤ 级粘贴纯文本保真兜底——
      // 拦截 forcePlain、非芯片 HTML（含 text/plain 为空串的前置徽章 HTML）及多行纯文本（plain.includes("\n")），
      // 禁止穿透进 ProseMirror DOMParser 或默认 clipboardTextParser（/(?:\r\n?|\n)+/）吞并连续空行、还原芯片或插入被禁用的原子节点。
      const editableHost = host as EditableProseMirrorPasteHost;
      if ((Boolean(html) || forcePlain || plain.includes("\n")) && typeof editableHost.setRangeText === "function") {
        event.preventDefault();
        if (plain.length > 0) {
          return insertPlainTextIntoProseMirrorHost(editableHost, plain);
        }
        return true;
      }
      return false;
    });
    // 同步挂载 handleContextMenuPaste 供 GlobalTextContextMenu 右键「粘贴」还原行内引用/文件/Skill 芯片（与主输入框一致）。
    let pasteDisposed = false;
    let pasteVersion = 1;
    const pasteTargets = new Set<HTMLElement>([host]);
    const editableChild = host.querySelector<HTMLElement>('[contenteditable="true"]');
    if (editableChild) pasteTargets.add(editableChild);
    const contextMenuPaste = createPromptContextMenuPasteHandler({
      isDisposed: () => pasteDisposed,
      isConnectedElement: () => Array.from(pasteTargets).some(el => el.isConnected !== false),
      isPromptDisabled: () => latestRef.current.inputReadOnly,
      isPaneConnected: () => true,
      getVersion: () => pasteVersion,
      getBackend: () => latestRef.current.effectiveBackend,
      allowAbsoluteFileMentions: true,
      onFocusEditor: () => pmHandleRef.current?.focus?.(),
      readClipboardPayload: () => readBrowserClipboardPayload(),
      onApplyPastedInlineMentions: parsed => {
        const cur = latestRef.current;
        return applyPastedInlineMentions(parsed as Parameters<typeof applyPastedInlineMentions>[0], {
          pmHost: host,
          backend: cur.effectiveBackend,
          knownSkillsById: cur.knownSkillsById,
          existingSkills: cur.docState.skills,
          existingFileMentions: cur.docState.fileMentions,
          existingInlineQuotes: cur.docState.inlineQuotes,
          allowGoalBadge: false,
          allowScheduledBadge: false,
          allowCompactBadge: false,
          hasTopQuotes: cur.hasTopQuotes,
          onNotice: cur.notify,
        });
      },
      onApplyPastedSkills: parsed => {
        const cur = latestRef.current;
        return applyPastedCodexSkills(parsed as Parameters<typeof applyPastedCodexSkills>[0], {
          pmHost: host,
          backend: cur.effectiveBackend,
          knownSkillsById: cur.knownSkillsById,
          existingSkills: cur.docState.skills,
          onNotice: cur.notify,
        });
      },
    });
    for (const el of pasteTargets) {
      (el as HTMLElement & { handleContextMenuPaste?: typeof contextMenuPaste }).handleContextMenuPaste = contextMenuPaste;
    }
    return () => {
      pasteDisposed = true;
      pasteVersion += 1;
      for (const el of pasteTargets) {
        const rec = el as HTMLElement & { handleContextMenuPaste?: typeof contextMenuPaste };
        if (rec.handleContextMenuPaste === contextMenuPaste) delete rec.handleContextMenuPaste;
      }
      unregisterFileCtx();
      unregisterPaste();
    };
  }, [pmMounted]);

  // 同步锁定/不可用禁用态；进入禁用态时收起行内引用预览浮层。
  useEffect(() => {
    pmHandleRef.current?.setDisabled?.(inputReadOnly);
    pmHandleRef.current?.syncEditable?.();
    if (inputReadOnly) {
      closeInlineQuotePreview();
    }
  }, [closeInlineQuotePreview, inputReadOnly, pmMounted]);

  // 切换编辑目标条目时关闭残留预览与自动补全抑制态。
  useEffect(() => {
    closeInlineQuotePreview();
    autocomplete.resetSlashSuppression();
    autocomplete.setEscapedAt(null);
  }, [itemId]);

  // 补全菜单 Portal 视口锚点：脱离 .message-turn-item 的 contain: layout style 遮挡与 .messages 滚动裁切，
  // 顶部空间不足 260px 自动下翻，表单滚出可视交集时自动收起。
  const hasActiveAutocomplete = Boolean(createPromptEditor && autocomplete.activeTriggerQuery && !inputReadOnly);
  useLayoutEffect(() => {
    if (!hasActiveAutocomplete || typeof window === "undefined") {
      setAutocompleteAnchor(null);
      return;
    }
    const anchorEl = formRef?.current ?? pmHostRef.current;
    if (!anchorEl || !anchorEl.isConnected) {
      setAutocompleteAnchor(null);
      return;
    }
    let rafId = 0;
    const syncAnchor = () => {
      rafId = 0;
      const el = formRef?.current ?? pmHostRef.current;
      if (!el || !el.isConnected) {
        setAutocompleteAnchor(null);
        return;
      }
      const rect = el.getBoundingClientRect();
      const viewport = { width: window.innerWidth || 1200, height: window.innerHeight || 800 };
      const clipRects = collectClipAncestorRects(el);
      if (!computeClippedTriggerVisibility(rect, clipRects, viewport)) {
        latestRef.current.closeAutocompleteMenus();
        setAutocompleteAnchor(null);
        return;
      }
      const width = Math.max(200, Math.min(380, Math.round(rect.width)));
      const left = Math.max(8, Math.min(viewport.width - width - 8, Math.round(rect.left)));
      const flipBelow = rect.top < 260 && viewport.height - rect.bottom > rect.top;
      const top = flipBelow ? Math.min(viewport.height - 8, Math.round(rect.bottom + 6)) : Math.max(8, Math.round(rect.top - 6));
      setAutocompleteAnchor({ left, top, width, placement: flipBelow ? "bottom" : "top" });
    };
    syncAnchor();
    const onScrollOrResize = (event: Event) => {
      if (event.type === "scroll" && typeof Node === "function" && event.target instanceof Node) {
        const menuEl = document.getElementById(latestRef.current.autocomplete.autocompleteMenuId);
        if (menuEl && menuEl.contains(event.target)) return;
      }
      if (rafId) return;
      rafId = requestAnimationFrame(syncAnchor);
    };
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    document.addEventListener("scroll", onScrollOrResize, { capture: true, passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener("resize", onScrollOrResize);
      document.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [createPromptEditor, formRef, hasActiveAutocomplete]);

  // Skill 目录异步就绪后，仅在用户尚未开始编辑时静默升级正文内的 Skill 标签，绝不覆盖用户已输入的修改（对齐 LP-0001）。
  useEffect(() => {
    if (!createPromptEditor) return;
    if (lastEditItemIdRef.current !== itemId || userDirtyRef.current) return;
    if (extractedSignature === currentDocSignature) return;
    onDocStateChange(
      {
        text: extracted.docText,
        skills: extracted.skills,
        fileMentions: extracted.fileMentions,
        inlineQuotes: extracted.inlineQuotes,
      },
      { fromUser: false },
    );
  }, [
    createPromptEditor,
    currentDocSignature,
    extracted.docText,
    extracted.fileMentions,
    extracted.inlineQuotes,
    extracted.skills,
    extractedSignature,
    itemId,
    lastEditItemIdRef,
    onDocStateChange,
    userDirtyRef,
  ]);

  // 外部变更（切换编辑目标、版本切换或 Skill 目录异步升级）同步写回 ProseMirror 并自适应高度
  useLayoutEffect(() => {
    const host = pmHostRef.current;
    const handle = pmHandleRef.current;
    if (!createPromptEditor || !host || !handle?.setDoc) return;
    if (latestDocSignatureFromPmRef.current === currentDocSignature) {
      latestDocSignatureFromPmRef.current = null;
      const pmMeta = consumePromptInputMeta(host);
      if (!pmMeta || pmMeta.heightSyncedText !== docState.text) {
        syncPromptEditorHeight(host as unknown as PromptEditorSizingElement, false, {
          followEnd: pmMeta ? shouldFollowEndForPromptInput(pmMeta) : false,
          text: docState.text,
          selectionAtEnd: pmMeta?.caretAtEnd,
        });
      }
      return;
    }
    latestDocSignatureFromPmRef.current = null;
    handle.setDoc(currentDocSnapshot, { silent: true });
    syncPromptEditorHeight(host as unknown as PromptEditorSizingElement, false, {
      followEnd: false,
      text: docState.text,
    });
  }, [createPromptEditor, currentDocSignature, currentDocSnapshot, docState.text, pmMounted]);

  // 切换编辑条目时重新聚焦到文档末尾
  useEffect(() => {
    if (!createPromptEditor || !pmMounted || !pmHandleRef.current) return;
    focusPromptEditorAtEnd(pmHandleRef.current);
  }, [createPromptEditor, itemId, pmMounted]);

  // 维护自动补全组合框 ARIA 属性
  useEffect(() => {
    const host = pmHostRef.current;
    if (!host || !pmMounted) return;
    syncComposerAutocompleteAria(host, {
      expanded: Boolean(autocomplete.activeTriggerQuery),
      menuId: autocomplete.autocompleteMenuId,
      activeOptionId: autocomplete.activeAutocompleteOptionId,
    });
  }, [autocomplete.activeAutocompleteOptionId, autocomplete.activeTriggerQuery, autocomplete.autocompleteMenuId, pmMounted]);

  return {
    pmHostRef,
    pmMounted,
    editSlashItems,
    autocomplete,
    autocompleteAnchor,
    closeAutocompleteMenus,
    inlineQuotePreview,
    closeInlineQuotePreview,
    handleRemoveInlineQuote,
    handleLocateInlineQuote,
  };
}
