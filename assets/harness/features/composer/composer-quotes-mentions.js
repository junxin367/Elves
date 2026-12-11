// 会话输入区引用胶囊与工作区文件/目录提及控制器：
// - 自动分流顶部引用胶囊（.composer-context-bar）与 <=60 字符无路径单行短引用（行内芯片）；
// - 新建会话切项目时保留来源项目 sourceProjectId，供跨项目预览与服务端安全解析；
// - clearQuotes 与 .composer-attachments 外部上传附件保持物理隔离；
// - insertFileMention 经安全归一化后通过单事务插入编辑框并按需展开聚焦。

import { setFocusedConversationPane } from "../../core/pane-registry.js";
import { expandComposerForApprovalEditing, hasActiveApprovalRequests } from "../approval-deck.js";
import { MAX_FILE_MENTIONS, normalizeFileMentionPath, parseFileMentionPath } from "./file-mentions.js";
import {
  focusPromptEditor, insertPmFileMentionAtCaret, insertPmInlineQuoteAtCaret,
  promptPlainText, promptSelection, writePromptContent
} from "./prompt-editor.js";
import {
  MAX_INLINE_QUOTES, MAX_TOTAL_QUOTE_CHARS, addQuoteToList,
  isInlineQuoteCandidate, normalizeQuoteInput, totalQuoteChars
} from "../quotes/model.js";
import { renderComposerQuotesBar } from "../quotes/render.js";
import { syncMobileQuoteDock } from "../quotes/toolbar.js";

export function createComposerQuotesMentionsController({
  pane,
  refs,
  state,
  composerScroll,
  isDisposed,
  isCreating,
  getThreadId,
  isPromptReadOnly,
  expandComposerFromApproval,
  closeFileMentionMenu,
  rememberDraft,
  updateSessionComposer
}) {
  const { form, prompt, quotesBar, approvalArea, projectSelect } = refs;

  let lastQuotesDisabled = false;

  function syncQuotesBar(disabled = lastQuotesDisabled) {
    lastQuotesDisabled = Boolean(disabled);
    if (typeof renderComposerQuotesBar !== "function") return;
    const isCompactForApproval = form.classList?.contains?.("is-compact-for-approval") === true;
    renderComposerQuotesBar(quotesBar, state.quotedReferences, {
      disabled: lastQuotesDisabled,
      compactSummary: isCompactForApproval,
      ownerPaneId: pane.id || "main",
      pane,
      onExpandFromCompact: () => expandComposerFromApproval(quotesBar, { focusPrompt: true }),
      onRemove: quote => removeQuote(quote),
      onClearAll: () => clearQuotes()
    });
  }

  // 用户要求（2026-12-08）：引用信息（划词引用、右键选区引用、文件/目录提及引用及手机全屏返回会话）完成后，
  // 自动展开折叠输入区（与审批紧凑态）并将焦点与可见闪烁光标同步返回编辑区。
  function focusAfterQuote({ expandApproval = true } = {}) {
    if (isDisposed() || !pane.visible || isPromptReadOnly()) return false;
    composerScroll?.expand?.();
    if (expandApproval && hasActiveApprovalRequests(approvalArea)) {
      expandComposerForApprovalEditing(approvalArea);
    }
    if (prompt.disabled) return false;
    const ok = focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false, syncPmSelection: true });
    if (ok && typeof setFocusedConversationPane === "function") setFocusedConversationPane(pane);
    return ok;
  }

  function canAddQuote() {
    return !isDisposed() && !isPromptReadOnly() && !lastQuotesDisabled && (isCreating() || !!getThreadId());
  }

  function addQuote(raw, { focus = true, expandApproval = true, remember = true } = {}) {
    if (!canAddQuote()) {
      return { ok: false, quotes: state.quotedReferences, duplicate: false, error: "当前会话暂不可添加引用" };
    }
    const normalized = typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(raw) : null;
    if (!normalized) {
      return { ok: false, quotes: state.quotedReferences, duplicate: false, error: "所选内容为空或不支持引用" };
    }
    // 用户要求对齐 Codex App：新建会话切项目保留工作区引用且不错指，插入时记录来源项目 ID 供跨项目预览与服务端安全解析。
    if (isCreating() && !normalized.sourceProjectId
        && ["file", "diff", "doc", "workspaceFile"].includes(normalized.kind)) {
      const currentProjectId = String(projectSelect?.value || "").trim().slice(0, 160);
      if (currentProjectId) normalized.sourceProjectId = currentProjectId;
    }
    const usedTopChars = totalQuoteChars(state.quotedReferences || []);
    const usedInlineChars = totalQuoteChars(state.selectedInlineQuotes || []);
    const incomingChars = [...String(normalized.text || "")].length;
    // 用户要求（2026-12-09）：短内容引用（无路径、单行、<=60 字符）直接内联到编辑信息正文中，
    // 长内容、多行及带工作区路径的文件/Diff/文档引用保留在顶部 .composer-context-bar。
    if (isInlineQuoteCandidate(normalized)) {
      if (usedTopChars + usedInlineChars + incomingChars > MAX_TOTAL_QUOTE_CHARS) {
        return { ok: false, quotes: state.quotedReferences, duplicate: false, error: `引用内容总长度不能超过 ${MAX_TOTAL_QUOTE_CHARS} 字符` };
      }
      if (expandApproval && hasActiveApprovalRequests(approvalArea)) {
        expandComposerForApprovalEditing(approvalArea);
      }
      composerScroll?.expand?.();
      const inserted = typeof insertPmInlineQuoteAtCaret === "function"
        ? insertPmInlineQuoteAtCaret(prompt, normalized)
        : null;
      if (inserted?.limitReached) {
        return { ok: false, quotes: state.quotedReferences, duplicate: false, error: `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用` };
      }
      if (!inserted) {
        if ((state.selectedInlineQuotes || []).length >= MAX_INLINE_QUOTES) {
          return { ok: false, quotes: state.quotedReferences, duplicate: false, error: `单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用` };
        }
        const sel = promptSelection(prompt);
        const nextInline = [
          ...(state.selectedInlineQuotes || []),
          { ...normalized, placement: "inline", _offset: sel.start }
        ];
        state.selectedInlineQuotes = nextInline;
        writePromptContent(prompt, promptPlainText(prompt), state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt, {
          fileMentions: state.selectedFileMentions,
          inlineQuotes: nextInline
        });
      }
      if (remember) rememberDraft();
      updateSessionComposer({ followEnd: true });
      if (focus) focusAfterQuote({ expandApproval });
      return {
        ok: true,
        placement: "inline",
        quote: inserted?.quote || { ...normalized, placement: "inline" },
        quotes: state.quotedReferences,
        duplicate: false,
        error: ""
      };
    }

    const result = typeof addQuoteToList === "function"
      ? addQuoteToList(state.quotedReferences, normalized, { extraUsedChars: usedInlineChars })
      : { ok: false, quotes: state.quotedReferences, duplicate: false, error: "引用模块未就绪" };
    if (!result.ok) return result;
    state.quotedReferences = result.quotes;
    if (remember) rememberDraft();
    updateSessionComposer();
    if (focus) focusAfterQuote({ expandApproval });
    else if (expandApproval && hasActiveApprovalRequests(approvalArea)) expandComposerForApprovalEditing(approvalArea);
    return { ...result, placement: "top" };
  }

  function removeQuote(quoteOrId, { remember = true, force = false } = {}) {
    if (!force && remember !== false && lastQuotesDisabled) return false;
    const targetId = typeof quoteOrId === "string" ? quoteOrId : quoteOrId?.id;
    const next = targetId
      ? state.quotedReferences.filter(entry => entry.id !== targetId)
      : state.quotedReferences.filter(entry => entry !== quoteOrId);
    if (next.length === state.quotedReferences.length) return false;
    state.quotedReferences = next;
    if (remember) rememberDraft();
    updateSessionComposer();
    if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
    return true;
  }

  function clearQuotes({ remember = true, force = false } = {}) {
    // 「清空引用」严格只清引用胶囊栏，绝不联动删除 .composer-attachments 外部上传附件。
    if (!force && remember !== false && lastQuotesDisabled) return false;
    if (!state.quotedReferences.length) return false;
    state.quotedReferences = [];
    if (remember) rememberDraft();
    updateSessionComposer();
    if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
    return true;
  }

  function setQuotes(list, { remember = false } = {}) {
    state.quotedReferences = Array.isArray(list)
      ? list.map(entry => (typeof normalizeQuoteInput === "function" ? normalizeQuoteInput(entry) : entry)).filter(Boolean)
      : [];
    if (remember) rememberDraft();
    updateSessionComposer();
    if (typeof syncMobileQuoteDock === "function") syncMobileQuoteDock(pane);
  }

  function setSelectedFileMentions(value) {
    state.selectedFileMentions = Array.isArray(value) ? value.map(item => ({ ...item })) : [];
  }

  function setSelectedInlineQuotes(value) {
    state.selectedInlineQuotes = Array.isArray(value) ? value.map(item => ({ ...item })) : [];
  }

  function canInsertFileMention() {
    return !isDisposed() && !isPromptReadOnly() && !prompt.disabled && (isCreating() || !!getThreadId());
  }

  // 用户选择方案 A：暴露统一工作区文件/目录提及插入入口（供文件树/变更列表右键及外部触发复用），
  // 经 normalizeFileMentionPath 安全校验 + insertPmFileMentionAtCaret 单事务插入，按需展开审批/折叠输入区与聚焦。
  function insertFileMention(raw, { focus = true, expandApproval = true, remember = true } = {}) {
    if (!canInsertFileMention()) {
      return { ok: false, error: "当前会话暂不可插入文件提及" };
    }
    const rawPath = typeof raw === "string" ? raw : raw?.path;
    const parsed = parseFileMentionPath(rawPath || "");
    const normalizedPath = normalizeFileMentionPath(parsed.path);
    if (!normalizedPath) {
      return { ok: false, error: "文件路径无效，无法插入" };
    }
    const isDir = typeof raw === "object" && raw !== null
      ? Boolean(raw.isDir === true || raw.isDirHint === true || raw.kind === "directory" || raw.kind === "dir" || parsed.isDirHint)
      : parsed.isDirHint;
    const explicitProjectId = typeof raw === "object" && raw !== null && typeof raw.projectId === "string"
      ? raw.projectId.trim().slice(0, 160) : "";
    const mentionProjectId = explicitProjectId || (isCreating() ? String(projectSelect?.value || "").trim().slice(0, 160) : "");
    if (expandApproval && hasActiveApprovalRequests(approvalArea)) {
      expandComposerForApprovalEditing(approvalArea);
    }
    composerScroll?.expand?.();
    const inserted = typeof insertPmFileMentionAtCaret === "function"
      ? insertPmFileMentionAtCaret(prompt, { path: normalizedPath, isDir, ...(mentionProjectId ? { projectId: mentionProjectId } : {}) })
      : null;
    if (inserted?.limitReached) {
      return { ok: false, limitReached: true, error: `单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录` };
    }
    if (!inserted) {
      if ((state.selectedFileMentions || []).length >= MAX_FILE_MENTIONS) {
        return { ok: false, limitReached: true, error: `单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录` };
      }
      const sel = promptSelection(prompt);
      const nextList = [
        ...(state.selectedFileMentions || []),
        {
          path: normalizedPath,
          name: normalizedPath.split("/").at(-1) || normalizedPath,
          isDir,
          unresolved: false,
          ...(mentionProjectId ? { projectId: mentionProjectId } : {}),
          _offset: sel.start
        }
      ];
      state.selectedFileMentions = nextList;
      writePromptContent(prompt, promptPlainText(prompt), state.selectedSkills, !!state.selectedGoal, state.selectedScheduledAt, {
        fileMentions: nextList
      });
    }
    closeFileMentionMenu();
    if (remember) rememberDraft();
    updateSessionComposer({ followEnd: true });
    if (focus) focusAfterQuote({ expandApproval });
    const baseName = normalizedPath.split("/").at(-1) || normalizedPath;
    return { ok: true, path: normalizedPath, isDir, baseName };
  }

  return {
    syncQuotesBar,
    focusAfterQuote,
    canAddQuote,
    addQuote,
    removeQuote,
    clearQuotes,
    setQuotes,
    setSelectedFileMentions,
    setSelectedInlineQuotes,
    canInsertFileMention,
    insertFileMention,
    isQuotesDisabled: () => lastQuotesDisabled
  };
}
