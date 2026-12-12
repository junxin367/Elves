// 会话输入区编辑器事件与剪贴板绑定控制器：
// - 挂载 configurePromptEditor 与 ProseMirror 文档/选区/输入法/撤销钩子；
// - 绑定权限/新建实例/项目选择器、form.onsubmit、四类行内芯片点击；
// - 提供同后端 Skill/文件/短引用富文本粘贴、拖放与右键 Copy/Cut/Paste（含跨 await bindingEpoch/ownerScope/backend/queuedEdit 守卫）；
// - 统一处理发送快捷键（区分 SILENT_KEY_BLOCKED_STATES、引用冲突与前置校验放行）与方向键取回队列。

import { LONG_PASTE_TEXT_THRESHOLD } from "../../attachments.js";
import { isAndroidContainer } from "../../platform.js";
import { getSidebar } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { copyRichContent, copyText } from "../../ui/clipboard.js";
import { notice } from "../../ui/notice.js";
import { activePopup } from "../../ui/popup.js";
import { expandComposerForApprovalEditing } from "../approval-deck.js";
import { editingMessage } from "../messages/message-edit.js";
import { maybeEditLastQueuedMessageFromKeydown, undoQueuedMessageEdit } from "../queue/queued-edit.js";
import { sessionTools } from "../shell-state.js";
import {
  isAppleTouchShortcutPlatform,
  isOpenableSkillPath,
  isTouchOnlyShortcutEnvironment,
  normalizeSkillFilePath,
  parsePastedCodexSkills,
  parsePastedInlineMentionsFromHtml,
  resolveSendShortcutAction,
} from "./composer-rules.js";
import { MAX_FILE_MENTIONS, normalizeFileMentionPath } from "./file-mentions.js";
import { changeCreationBackend, changeCreationProject } from "./new-chat.js";
import { changeComposerPermissions, loadInstancePermissionCatalog } from "./permissions.js";
import { configurePromptEditor } from "./prompt-edit-history.js";
import {
  composerPrompt,
  focusPromptEditor,
  pastePmCodexSkills,
  pastePmInlineMentions,
  promptPlainText,
  promptSelection,
  removePmInlineQuoteById,
  resolvePromptSelectionRange,
  serializePromptSelectionForClipboard,
  skillIdentity,
  syncSelectedSkillsFromPrompt,
} from "./prompt-editor.js";
import { globalSkillChoices, skillCatalogs, skillChoices } from "./skill-catalog.js";
import { warmSessionOnInput } from "./warm.js";
import { MAX_INLINE_QUOTES, normalizeQuoteInput } from "../quotes/model.js";
import { openQuotePreviewPopover } from "../quotes/render.js";
import { syncMobileQuoteDock } from "../quotes/toolbar.js";
import { SILENT_KEY_BLOCKED_STATES } from "./composer-view-model.js";

export function bindComposerEditor({
  pane,
  capabilities,
  options,
  refs,
  state,
  attachments,
  lifecycleAbort,
  isDisposed,
  getThreadId,
  isCreating,
  getOwnerScope,
  getDraftKey,
  activePaneBackend,
  activePaneInstanceId,
  isPromptReadOnly,
  isPaneConnected,
  isReadOnly,
  activeEditingQueued,
  currentSendShortcutMode,
  isQuotesDisabled,
  auxController,
  sendController,
  menuController,
  updateSessionComposer,
}) {
  const { form, prompt, sendBtn, approvalArea, permissionsBtn, backendSelect, projectSelect, skillMenu, fileMentionMenu, modelMenu } = refs;

  if (permissionsBtn) {
    permissionsBtn.onchange = () => void changeComposerPermissions();
    // 权限菜单沿用 Select 自带的点击开关；这里只读取 Claude/Antigravity 模式，避免同一次点击打开后又被关闭。
    permissionsBtn.addEventListener(
      "click",
      () => {
        const backend = activePaneBackend();
        if (backend === "claude" || backend === "antigravity") void loadInstancePermissionCatalog(activePaneInstanceId());
      },
      { signal: lifecycleAbort.signal },
    );
    const permissionKeydown = permissionsBtn.onkeydown;
    permissionsBtn.onkeydown = event => {
      permissionKeydown?.(event);
      const backend = activePaneBackend();
      if ((backend === "claude" || backend === "antigravity") && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
        void loadInstancePermissionCatalog(activePaneInstanceId());
      }
    };
  }
  if (backendSelect) backendSelect.onchange = changeCreationBackend;
  if (projectSelect) projectSelect.onchange = changeCreationProject;

  function handleSessionPromptInput(event) {
    // 用户要求末尾输入仍保持光标可见；撤销/重做沿用已恢复的滚动位置，不能当作新输入跟随。
    const followEnd = !["historyUndo", "historyRedo"].includes(event?.inputType);
    if (event?.isComposing) {
      sendController.rememberDraft();
      updateSessionComposer({ followEnd });
      menuController.updateSkillMenu();
      menuController.updateFileMentionMenu();
      return;
    }
    syncSelectedSkillsFromPrompt(prompt);
    sendController.rememberDraft();
    updateSessionComposer({ followEnd });
    menuController.updateSkillMenu();
    menuController.updateFileMentionMenu();
  }

  function knownSkillsByIdentity(backend = activePaneBackend()) {
    const map = new Map();
    const isIsolated = backend === "claude" || backend === "antigravity";
    const add = list => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!item?.name || !item?.path) continue;
        if (isIsolated ? item.backend !== backend : item.backend === "claude" || item.backend === "antigravity") continue;
        const id = skillIdentity(item);
        if (!map.has(id)) map.set(id, item);
      }
    };
    add(skillChoices);
    for (const record of skillCatalogs.values()) {
      if (!record) continue;
      if (isIsolated ? record.backend === backend : !["claude", "antigravity"].includes(record.backend)) {
        add(record.data);
      }
    }
    if (!isIsolated) add(globalSkillChoices);
    return map;
  }

  function applyPastedCodexSkills(parsedSkills, rangeOverride = null) {
    if (!parsedSkills?.skills?.length) return false;
    const res = pastePmCodexSkills(prompt, parsedSkills, knownSkillsByIdentity(activePaneBackend()), { rangeOverride });
    if (!res?.handled) return false;
    if (res.skippedOnly) {
      if (res.overflowed) notice("最多选择 16 项 Skill", true);
      else if (res.duplicateCount > 0) notice("已选择该 Skill");
      return true;
    }
    if (res.overflowed) notice("最多选择 16 项 Skill", true);
    return true;
  }

  function applyPastedInlineMentions(parsedInline, rangeOverride = null) {
    if (!parsedInline?.skills?.length && !parsedInline?.fileMentions?.length && !parsedInline?.inlineQuotes?.length) return false;
    const backend = activePaneBackend();
    const res = pastePmInlineMentions(prompt, parsedInline, knownSkillsByIdentity(backend), {
      rangeOverride,
      backend,
    });
    if (!res?.handled) return false;
    if (res.skippedOnly) {
      if (res.skillOverflowed || res.overflowed) notice("最多选择 16 项 Skill", true);
      else if (res.duplicateCount > 0) notice("已选择该 Skill");
      return true;
    }
    if (res.skillOverflowed) notice("最多选择 16 项 Skill", true);
    if (res.fileOverflowed) notice(`单条消息最多提及 ${MAX_FILE_MENTIONS} 个工作区文件或目录`, true);
    if (res.quoteOverflowed) notice(`单条消息最多插入 ${MAX_INLINE_QUOTES} 处行内短引用`, true);
    return true;
  }

  let plainTextPasteUntil = 0;

  function handlePromptKeydown(event) {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && String(event.key || "").toLowerCase() === "v") {
      // 对齐 Codex App Shift+Paste 纯文本粘贴模式：短窗期内跳过 Skill Markdown/HTML 还原，按字面纯文本粘贴。
      plainTextPasteUntil = Date.now() + 250;
    }
    attachments.handleLocalPasteShortcut(event);
    if (menuController.handleSlashKeydown(event)) return true;
    if (menuController.handleAtKeydown?.(event)) return true;
    // 用户要求参考 Codex App：空输入框且无弹出菜单打开时，按上方向键快捷取回最后一条可编辑的排队消息。
    if (
      capabilities?.queuedEdit === true &&
      event.key === "ArrowUp" &&
      !event.repeat &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      !activePopup &&
      skillMenu.hidden !== false &&
      (typeof fileMentionMenu === "undefined" || fileMentionMenu?.hidden !== false) &&
      modelMenu.hidden !== false &&
      maybeEditLastQueuedMessageFromKeydown(pane)
    ) {
      event.preventDefault();
      return true;
    }
    // 用户拍板（OPT-010，2026-12-08）：按当前发送快捷键模式统一判定发送与防重；
    // 命中发送键时阻止默认插入空行，仅在当前非停止态且有可发送内容（含正文、内联 Skill/文件提及芯片、附件或 OPT-011 引用）或正在队列编辑时执行发送。
    const enterAction = resolveSendShortcutAction(event, {
      mode: currentSendShortcutMode(),
      isComposing: Boolean(prompt.editHistory?.composing),
      allowShiftEnterNewline: true,
      touchOnly: isAndroidContainer() || isTouchOnlyShortcutEnvironment(),
      isAppleTouch: isAppleTouchShortcutPlatform(),
    });
    if (enterAction === "send") {
      event.preventDefault();
      menuController.closeSkillMenu();
      menuController.closeFileMentionMenu?.();
      const effectivePromptText = composerPrompt(
        promptPlainText(prompt),
        state.selectedSkills,
        Boolean(state.selectedGoal),
        state.selectedFileMentions || [],
        state.selectedInlineQuotes || [],
      );
      const editingQueuedNow = Boolean(activeEditingQueued());
      const hasInput = Boolean(
        effectivePromptText ||
          attachments.hasAttachments() ||
          (Array.isArray(state.quotedReferences) && state.quotedReferences.length > 0) ||
          (Array.isArray(state.selectedInlineQuotes) && state.selectedInlineQuotes.length > 0) ||
          editingQueuedNow,
      );
      if (hasInput && sendBtn.dataset.action !== "stop") {
        // 用户要求（2026-12-08）：发送按钮处于禁用态时按 state.blockedBy 与 state.quoteConflictReason 分工处理快捷键：
        // 1) 引用冲突（quotes-conflict，或 goal 态同时存在 quoteConflictReason）直接弹出提示并阻断，绝不穿透提交；
        // 2) 纯锁定态（SILENT_KEY_BLOCKED_STATES，及非队列编辑下的 empty）静默阻断；
        // 3) 其余前置校验提示态（goal / project-required / images-loading / fast-saving / permissions-saving /
        //    pending-receipt / compaction-* / images-unsupported / files-unsupported / claude-running 及队列编辑下的 empty）
        //    放行执行 pane.sendMessage()，由 sendSessionMessage() / submitQueuedMessageEdit() 前置校验弹 notice(...) 且不穿透后端。
        if (sendBtn.disabled) {
          const blocked = state.blockedBy || "";
          if (blocked === "quotes-conflict" || (blocked === "goal" && state.quoteConflictReason)) {
            if (state.quoteConflictReason) notice(state.quoteConflictReason, true);
            return true;
          }
          if (SILENT_KEY_BLOCKED_STATES.has(blocked) || (blocked === "empty" && !editingQueuedNow)) {
            return true;
          }
        }
        void pane.sendMessage();
      }
      return true;
    }
    if (enterAction === "ignore" && event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
      // 长按防重（event.repeat）：拦截连发且阻止插入空行；真正 IME 组合态保持返回 false 交由输入法。
      event.preventDefault();
      return true;
    }
    return false;
  }

  function handlePromptDrop(activeView, event) {
    const dt = event?.dataTransfer;
    if (!dt) return false;
    const html = dt.getData("text/html") || "";
    const text = (dt.getData("text/plain") || "").replace(/\r\n?/g, "\n");
    if (!html && !text) return false;
    // 用户向紧凑态输入框拖入任何文本/Skill 内容时，先将 card 切至 composer-focus 恢复 80px 编辑区，
    // 防止写入后触发 onDocChanged -> syncApprovalDockState 把焦点踢出。
    if (!isPromptReadOnly() && !prompt.disabled) expandComposerForApprovalEditing(approvalArea);
    // 按当前会话后端路由到统一混合解析与去重/16 上限/32 上限/目录补全管线，严禁跨后端混入；
    // 跨后端 HTML 交由 ProseMirror transformPasted + invariantsPlugin 降级为纯文本。
    const backend = activePaneBackend();
    const parsedInline = parsePastedInlineMentionsFromHtml(html, backend);
    const parsedSkills = !parsedInline ? parsePastedCodexSkills({ html, plain: text, backend }) : null;
    if (!parsedInline && !parsedSkills?.skills?.length) return false;
    event.preventDefault();
    const coords = activeView.posAtCoords({ left: event.clientX, top: event.clientY });
    const dropRange =
      coords && Number.isInteger(coords.pos) ? { pmFrom: coords.pos, pmTo: coords.pos } : resolvePromptSelectionRange(prompt);
    if (parsedInline) applyPastedInlineMentions(parsedInline, dropRange);
    else if (parsedSkills?.skills?.length) applyPastedCodexSkills(parsedSkills, dropRange);
    // 拖放本身即显式用户编辑手势，跨面板或从外部搜索框拖入时不受旧 focusedPane 门卫拦截
    focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
    return true;
  }

  function handlePromptPaste(event) {
    // 用户要求图片、文件、目录可粘贴；独立客户端补读 CF_HDROP，网页只读取本次剪贴板授予的对象。
    if (attachments.handleLocalPaste(event)) return true;
    if (attachments.handleImagePaste(event)) return true;
    event.preventDefault();
    const text = (event.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n");
    const html = event.clipboardData?.getData("text/html") || "";
    // 连续快速粘贴超长文本时，若前序附件仍在读取中则提示等待，避免穿透折叠把巨型文本塞入编辑框。
    if (text.length >= LONG_PASTE_TEXT_THRESHOLD && attachments.isLoading()) {
      notice("附件正在读取，请稍后再粘贴长文本", true);
      return true;
    }
    const selectionBeforePaste = promptSelection(prompt);
    const pastePmRange = resolvePromptSelectionRange(prompt);
    const start = selectionBeforePaste.start,
      end = selectionBeforePaste.end;
    const beforeValue = prompt.value;
    const pasteBindingEpoch = pane.bindingEpoch;
    const pasteQueuedEdit = activeEditingQueued();
    const pasteEditingMessage = capabilities?.allowEdit === true ? editingMessage : null;
    if (attachments.shouldFoldPastedText(text)) {
      // 用户要求超长粘贴文本自动折叠为文件附件；仅未触发折叠（如被条件跳过）且会话与编辑模式均未变化时回退插入，
      // 期间若用户继续打字则按最新光标位置插入，避免过期选区覆写正文。
      void attachments.foldPastedTextToAttachment(text).then(folded => {
        if (
          folded ||
          isDisposed() ||
          pasteBindingEpoch !== pane.bindingEpoch ||
          (capabilities?.queuedEdit === true && activeEditingQueued() !== pasteQueuedEdit) ||
          (capabilities?.allowEdit === true && editingMessage !== pasteEditingMessage) ||
          isPromptReadOnly() ||
          prompt.disabled
        )
          return;
        const sameText = prompt.value === beforeValue;
        const insertStart = sameText ? start : prompt.selectionStart;
        const insertEnd = sameText ? end : prompt.selectionEnd;
        prompt.setRangeText(text, Math.min(insertStart, prompt.value.length), Math.min(insertEnd, prompt.value.length), "end", {
          pmRange: sameText && pastePmRange ? { from: pastePmRange.pmFrom, to: pastePmRange.pmTo } : null,
          separateHistory: true,
          syncSource: "user",
          inputType: "insertFromPaste",
        });
      });
      return true;
    }
    // 全部实例（非 Ctrl/Cmd+Shift+V 纯文本粘贴）支持同后端剪贴板 HTML（编辑区/气泡）无损还原内联 Skill 标签，
    // Codex 额外支持纯文本 [$name](...SKILL.md) 链接；跨后端粘贴严格降级为纯文本防串味。
    const forcePlainPaste = Date.now() <= plainTextPasteUntil;
    plainTextPasteUntil = 0;
    const pasteBackend = activePaneBackend();
    const parsedInline = !forcePlainPaste ? parsePastedInlineMentionsFromHtml(html, pasteBackend) : null;
    if (parsedInline && applyPastedInlineMentions(parsedInline, pastePmRange)) {
      return true;
    }
    const parsedSkills = !forcePlainPaste ? parsePastedCodexSkills({ html, plain: text, backend: pasteBackend }) : null;
    if (parsedSkills?.skills?.length) {
      applyPastedCodexSkills(parsedSkills, pastePmRange);
      return true;
    }
    if (!text) return true;
    prompt.setRangeText(text, start, end, "end", {
      pmRange: pastePmRange ? { from: pastePmRange.pmFrom, to: pastePmRange.pmTo } : null,
      separateHistory: true,
      syncSource: "user",
      inputType: "insertFromPaste",
    });
    return true;
  }

  configurePromptEditor(prompt, {
    getSelectedSkills: () => state.selectedSkills,
    setSelectedSkills: value => {
      state.selectedSkills = Array.isArray(value) ? value : [];
    },
    getSelectedFileMentions: () => state.selectedFileMentions,
    setSelectedFileMentions: value => {
      state.selectedFileMentions = Array.isArray(value) ? value : [];
    },
    getSelectedInlineQuotes: () => state.selectedInlineQuotes,
    setSelectedInlineQuotes: value => {
      state.selectedInlineQuotes = Array.isArray(value) ? value : [];
    },
    getSelectedGoal: () => state.selectedGoal,
    setSelectedGoal: value => {
      state.selectedGoal = value || null;
    },
    getSelectedScheduledAt: () => state.selectedScheduledAt,
    setSelectedScheduledAt: value => {
      state.selectedScheduledAt = Number.isSafeInteger(value) && value > 0 ? value : null;
    },
    getScope: () => JSON.stringify([getOwnerScope(), getDraftKey(), activeEditingQueued()?.editId || null]),
    onInput: (event, inputOptions) => handleSessionPromptInput(event, inputOptions),
    onTokenRemoved: () => {
      sendController.rememberDraft();
      updateSessionComposer();
      menuController.closeSkillMenu();
      menuController.closeFileMentionMenu();
    },
    pmHooks: {
      isReadOnly: () => isPromptReadOnly(),
      allowSkills: () => true,
      allowedSkillBackend: () => activePaneBackend(),
      resolveProjectName: pid => (pid ? (getSidebar()?.projects || []).find(p => p?.id === pid)?.name || "" : ""),
      getCurrentProjectId: () => (isCreating() ? String(projectSelect?.value || "").trim() : ""),
      onDocChanged: ({ extracted, isHistoryStep, inputType, composing, syncSource }) => {
        state.selectedSkills = extracted.skills;
        state.selectedFileMentions = Array.isArray(extracted.fileMentions) ? extracted.fileMentions : [];
        state.selectedInlineQuotes = Array.isArray(extracted.inlineQuotes) ? extracted.inlineQuotes : [];
        if (!extracted.hasGoal && state.selectedGoal) state.selectedGoal = null;
        // 撤销恢复目标标签时分配新草稿标识，不复活旧请求标识而让迟到回执清空新输入。
        else if (extracted.hasGoal && !state.selectedGoal) state.selectedGoal = randomId();
        state.selectedScheduledAt = extracted.scheduledAtMs;
        if (syncSource === "programmatic") return;
        const followEnd = !isHistoryStep && !["historyUndo", "historyRedo"].includes(inputType);
        if (composing) {
          sendController.rememberDraft();
          updateSessionComposer({ followEnd });
          // 用户要求（UI-006）：中文输入法组合字母时实时显示 / 与 @ 查询，确认键仍由 ProseMirror 的 IME 保护交给输入法。
          menuController.updateSkillMenu();
          menuController.updateFileMentionMenu();
          return;
        }
        sendController.rememberDraft();
        updateSessionComposer({ followEnd });
        menuController.updateSkillMenu();
        menuController.updateFileMentionMenu();
        if (capabilities?.warmOnInput === true) warmSessionOnInput();
      },
      onSelectionChanged: () => {
        if (!isDisposed()) {
          menuController.updateSkillMenu();
          menuController.updateFileMentionMenu();
        }
      },
      onKeydown: (_view, event) => handlePromptKeydown(event),
      resolveEnterAction: event =>
        resolveSendShortcutAction(event, {
          mode: currentSendShortcutMode(),
          isComposing: false,
          allowShiftEnterNewline: true,
          touchOnly: isAndroidContainer() || isTouchOnlyShortcutEnvironment(),
          isAppleTouch: isAppleTouchShortcutPlatform(),
        }),
      onPaste: (_view, event) => handlePromptPaste(event),
      onDrop: (activeView, event) => handlePromptDrop(activeView, event),
      onUndoAtEmptyHistory: () => {
        // 用户要求参考 Codex App：输入历史已回到取回基线时，再按 Ctrl+Z 自动将当前排队编辑放回原队列位置。
        if (capabilities?.queuedEdit === true) void undoQueuedMessageEdit(pane);
      },
      onCompositionStart: () => {
        menuController.cancelComposedSlashSelection();
        menuController.cancelComposedAtSelection();
        menuController.updateSkillMenu();
        menuController.updateFileMentionMenu();
      },
      onCompositionEnd: () => {
        sendController.rememberDraft();
        updateSessionComposer({ followEnd: true });
        if (!menuController.finishComposedSlashSelection() && !menuController.finishComposedAtSelection()) {
          menuController.updateSkillMenu();
          menuController.updateFileMentionMenu();
        }
      },
    },
  });

  form.onsubmit = async event => {
    event.preventDefault();
    if (isReadOnly()) return;
    if (sendBtn.dataset.action === "stop") await pane.stopGeneration();
    else await pane.sendMessage();
  };

  sendBtn.onpointerdown = event => {
    if (event.isPrimary && event.button === 0 && sendBtn.dataset.action !== "stop" && document.activeElement === prompt) {
      event.preventDefault();
    }
  };

  let chipClickDown = null;
  prompt.addEventListener(
    "pointerdown",
    event => {
      if (event.isPrimary === false || event.button !== 0) {
        chipClickDown = null;
        return;
      }
      const chip = event.target?.closest?.(
        ".inline-skill[data-skill-openable=true], .inline-file:not([data-file-mention-unresolved=true]), .inline-quote",
      );
      chipClickDown = chip ? { chip, x: event.clientX, y: event.clientY } : null;
    },
    { signal: lifecycleAbort.signal },
  );

  prompt.addEventListener(
    "click",
    event => {
      const down = chipClickDown;
      chipClickDown = null;
      // 禁用态编辑框不响应点击修改定时时间、打开 Skill 或打开工作区文件，与 style.css 的 not-allowed 光标及 DESIGN.md 第 46 条一致。
      if (event.target?.closest?.(".inline-scheduled") && prompt.getAttribute("aria-disabled") !== "true") {
        if (!isPaneConnected()) {
          notice("连接已中断，恢复连接后可修改定时发送", true);
          return;
        }
        auxController.openSchedulePicker();
        return;
      }
      const skillChip = event.target?.closest?.(".inline-skill[data-skill-openable=true]");
      if (skillChip && prompt.getAttribute("aria-disabled") !== "true") {
        const moved = down && down.chip === skillChip && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6;
        const sel = window.getSelection?.();
        if (!moved && (!sel || sel.isCollapsed)) {
          const targetPath = normalizeSkillFilePath(skillChip.dataset?.skillPath || "");
          if (isOpenableSkillPath(targetPath)) {
            const hasWorkspace = Boolean(getThreadId() || (isCreating() && projectSelect?.value));
            const openFile =
              typeof options?.onOpenFile === "function" ? options.onOpenFile : (path, line) => sessionTools?.openFile?.(path, line);
            menuController.closeSkillMenu();
            menuController.closeFileMentionMenu();
            if (!hasWorkspace) {
              notice("请先选择项目后再查看 Skill 文件");
            } else {
              void openFile(targetPath);
            }
            return;
          }
        }
      }
      const fileChip = event.target?.closest?.(".inline-file:not([data-file-mention-unresolved=true])");
      if (fileChip && prompt.getAttribute("aria-disabled") !== "true") {
        const moved = down && down.chip === fileChip && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6;
        const sel = window.getSelection?.();
        if (!moved && (!sel || sel.isCollapsed)) {
          const targetPath = normalizeFileMentionPath(fileChip.dataset?.fileMentionPath || "");
          if (targetPath) {
            const isDir = fileChip.dataset?.fileMentionDir === "true";
            const mentionProjectId = String(fileChip.dataset?.fileMentionProjectId || "")
              .trim()
              .slice(0, 160);
            const hasWorkspace = Boolean(getThreadId() || mentionProjectId || (isCreating() && projectSelect?.value));
            const openFile =
              typeof options?.onOpenFile === "function"
                ? options.onOpenFile
                : (path, line, openOpts) => sessionTools?.openFile?.(path, line, openOpts);
            menuController.closeSkillMenu();
            menuController.closeFileMentionMenu();
            if (!hasWorkspace) {
              notice("请先选择项目后再查看工作区文件");
            } else if (isDir) {
              sessionTools?.open?.("files", mentionProjectId ? { projectId: mentionProjectId } : undefined);
              const projName = mentionProjectId ? (getSidebar()?.projects || []).find(p => p?.id === mentionProjectId)?.name || "" : "";
              notice(`已打开工作区文件树：${projName ? `${projName} · ` : ""}${targetPath}/`);
            } else {
              void openFile(targetPath, undefined, mentionProjectId ? { projectId: mentionProjectId } : undefined);
            }
            return;
          }
        }
      }
      const quoteChip = event.target?.closest?.(".inline-quote");
      if (quoteChip && prompt.getAttribute("aria-disabled") !== "true") {
        const moved = down && down.chip === quoteChip && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 6;
        const sel = window.getSelection?.();
        if (!moved && (!sel || sel.isCollapsed)) {
          const quoteId = quoteChip.dataset?.quoteId || "";
          const matched =
            (state.selectedInlineQuotes || []).find(item => item.id === quoteId) ||
            normalizeQuoteInput({
              id: quoteId || undefined,
              kind: quoteChip.dataset?.kind === "code" ? "code" : "message",
              role: quoteChip.dataset?.role || undefined,
              sourceMessageId: quoteChip.dataset?.inlineQuoteSourceMessageId || undefined,
              sourceThreadId: quoteChip.dataset?.inlineQuoteSourceThreadId || undefined,
              language: quoteChip.dataset?.inlineQuoteLanguage || undefined,
              placement: "inline",
              text: quoteChip.dataset?.inlineQuoteText || "",
            });
          if (matched) {
            event.stopPropagation();
            menuController.closeSkillMenu();
            menuController.closeFileMentionMenu();
            openQuotePreviewPopover(matched, quoteChip, {
              ownerPaneId: pane?.id || "main",
              container: prompt,
              pane,
              onRemove: isQuotesDisabled()
                ? null
                : target => {
                    if (removePmInlineQuoteById(prompt, target?.id || quoteId)) {
                      sendController.rememberDraft();
                      updateSessionComposer();
                      syncMobileQuoteDock(pane);
                    }
                  },
            });
            return;
          }
        }
      }
      menuController.updateSkillMenu();
      menuController.updateFileMentionMenu();
    },
    { signal: lifecycleAbort.signal },
  );

  prompt.onselect = () => {
    if (prompt.editHistory?.composing) return;
    menuController.updateSkillMenu();
    menuController.updateFileMentionMenu();
  };
  prompt.oninput = event => {
    // 真实浏览器输入统一由 ProseMirror dispatchTransaction -> onDocChanged 在 domObserver 冲刷后单源驱动，
    // 此处仅接管外部合成 input 事件（如脚本设 prompt.value 后派发 input），防止打断 ProseMirror 输入观察器。
    if (event?.isTrusted) return;
    handleSessionPromptInput(event);
    // 用户要求缩短首条消息的等待：开始输入时提前启动 Claude CLI（见 composer/warm.js）。
    if (capabilities?.warmOnInput === true) warmSessionOnInput();
  };
  prompt.onblur = event => {
    if (!event.relatedTarget?.closest?.(".skill-menu")) menuController.closeSkillMenu();
    if (!event.relatedTarget?.closest?.(".file-mention-menu")) menuController.closeFileMentionMenu();
  };
  prompt.handleContextMenuCopy = async ({ snapshot } = {}) => {
    const copyRange = resolvePromptSelectionRange(prompt, snapshot?.pmRange || snapshot?.range, { requireNonCollapsed: true });
    const serialized = copyRange ? serializePromptSelectionForClipboard(prompt, copyRange, { includePlainOnly: true }) : null;
    if (!serialized) return { handled: false };
    if (serialized.plainOnly) {
      // 仅选中前置 Goal/Scheduled 徽章而无正文时不覆写用户剪贴板为空串。
      if (!serialized.plain) return { handled: true };
      // 多行纯文本直接按 ProseMirror Slice 单换行复制，避免 Chromium selection.toString() 双换行 \n\n。
      await copyText(serialized.plain);
    } else {
      await copyRichContent(serialized);
    }
    return { handled: true };
  };
  prompt.handleContextMenuCut = async ({ snapshot } = {}) => {
    if (isDisposed() || !prompt.isConnected || isPromptReadOnly() || prompt.disabled) return { handled: true };
    // 单一权威 ProseMirror 文档区间：不再依赖 DOM Selection 存活，彻底免疫 HTTP 降级 textarea 破坏选区。
    const cutRange = resolvePromptSelectionRange(prompt, snapshot?.pmRange || snapshot?.range, { requireNonCollapsed: true });
    const serialized = cutRange ? serializePromptSelectionForClipboard(prompt, cutRange, { includePlainOnly: true }) : null;
    if (!serialized) return { handled: false };
    const beforeSel = promptSelection(prompt, cutRange);
    const beforeValue = promptPlainText(prompt);
    const beforeSkillSig = JSON.stringify(state.selectedSkills.map(s => [skillIdentity(s), s._offset ?? 0]));
    const beforeFileSig = JSON.stringify((state.selectedFileMentions || []).map(m => [m.path, m.isDir === true, m._offset ?? 0]));
    const beforeQuoteSig = JSON.stringify((state.selectedInlineQuotes || []).map(q => [q.id || "", q.text || "", q._offset ?? 0]));
    const cutEpoch = pane.bindingEpoch;
    const cutOwner = getOwnerScope();
    const cutQueued = activeEditingQueued();
    const cutEditing = capabilities?.allowEdit === true ? editingMessage : null;
    const copied = serialized.plainOnly
      ? serialized.plain
        ? await copyText(serialized.plain, { silent: true })
        : true
      : await copyRichContent(serialized, { silent: true });
    if (!copied) return { handled: true };
    if (
      isDisposed() ||
      !prompt.isConnected ||
      isPromptReadOnly() ||
      prompt.disabled ||
      pane.bindingEpoch !== cutEpoch ||
      getOwnerScope() !== cutOwner ||
      (capabilities?.queuedEdit === true && activeEditingQueued() !== cutQueued) ||
      (capabilities?.allowEdit === true && editingMessage !== cutEditing)
    ) {
      return { handled: true };
    }
    syncSelectedSkillsFromPrompt(prompt);
    const afterSkillSig = JSON.stringify(state.selectedSkills.map(s => [skillIdentity(s), s._offset ?? 0]));
    const afterFileSig = JSON.stringify((state.selectedFileMentions || []).map(m => [m.path, m.isDir === true, m._offset ?? 0]));
    const afterQuoteSig = JSON.stringify((state.selectedInlineQuotes || []).map(q => [q.id || "", q.text || "", q._offset ?? 0]));
    if (
      promptPlainText(prompt) !== beforeValue ||
      afterSkillSig !== beforeSkillSig ||
      afterFileSig !== beforeFileSig ||
      afterQuoteSig !== beforeQuoteSig
    ) {
      return { handled: true };
    }
    focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
    prompt.setRangeText("", beforeSel.start, beforeSel.end, "start", {
      pmRange: { from: cutRange.pmFrom, to: cutRange.pmTo },
      separateHistory: true,
      syncSource: "user",
      inputType: "deleteByCut",
    });
    return { handled: true };
  };
  // 为 ui/text-context-menu.js 提供受控聚焦钩子，避免右键全选/复制/粘贴/剪切绕过单一焦点门面直接塞焦进 24px 紧凑框
  prompt.focusForContextMenu = ({ intent = "user-edit" } = {}) => focusPromptEditor(prompt, { intent, requireFocusGuard: false });

  prompt.handleContextMenuPaste = async ({ snapshot } = {}) => {
    if (isDisposed() || !prompt.isConnected || isPromptReadOnly() || prompt.disabled) return { handled: true };
    // 硬离线时附件上传已禁用，右键粘贴直接交由 text-context-menu.js 原生纯文本剪贴板路径完成本地草稿粘贴，避免被 attachments.pasteFromContextMenu() 静默吞掉。
    if (!isPaneConnected()) return { handled: false };
    const pasteEpoch = pane.bindingEpoch;
    const pasteOwner = getOwnerScope();
    const pasteBackend = activePaneBackend();
    const pasteQueued = activeEditingQueued();
    const pasteEditing = capabilities?.allowEdit === true ? editingMessage : null;
    const beforeValue = promptPlainText(prompt);
    const pasteRange = resolvePromptSelectionRange(prompt, snapshot?.pmRange || snapshot?.range);
    const beforeSel = promptSelection(prompt, pasteRange);
    const result = await attachments.pasteFromContextMenu();
    if (!result?.handled) return result;
    // 跨 await 守卫：会话/实例/状态失效时直接终止，绝不将 result.text 透传给外层右键菜单绕过禁用态或覆写新草稿。
    if (
      isDisposed() ||
      !prompt.isConnected ||
      isPromptReadOnly() ||
      prompt.disabled ||
      pane.bindingEpoch !== pasteEpoch ||
      getOwnerScope() !== pasteOwner ||
      activePaneBackend() !== pasteBackend ||
      (capabilities?.queuedEdit === true && activeEditingQueued() !== pasteQueued) ||
      (capabilities?.allowEdit === true && editingMessage !== pasteEditing)
    ) {
      return { handled: true };
    }
    if (result.attached === true) {
      focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
      return { handled: true };
    }
    const rawText = typeof result.text === "string" ? result.text.replace(/\r\n?/g, "\n") : "";
    const rawHtml = typeof result.html === "string" ? result.html : "";
    if (!rawText && !rawHtml) return { handled: true };
    const sameContent = promptPlainText(prompt) === beforeValue;
    const targetPmRange = sameContent && pasteRange ? { from: pasteRange.pmFrom, to: pasteRange.pmTo } : null;
    const targetSel = sameContent ? beforeSel : promptSelection(prompt);
    focusPromptEditor(prompt, { intent: "user-edit", requireFocusGuard: false });
    const ctxRange = targetPmRange ? { pmFrom: targetPmRange.from, pmTo: targetPmRange.to } : null;
    const parsedCtxInline = parsePastedInlineMentionsFromHtml(rawHtml, pasteBackend);
    if (parsedCtxInline && applyPastedInlineMentions(parsedCtxInline, ctxRange)) {
      return { handled: true };
    }
    const parsedCtxSkills = parsePastedCodexSkills({ html: rawHtml, plain: rawText, backend: pasteBackend });
    if (parsedCtxSkills?.skills?.length) {
      applyPastedCodexSkills(parsedCtxSkills, ctxRange);
      return { handled: true };
    }
    if (!rawText) return { handled: true };
    prompt.setRangeText(rawText, targetSel.start, targetSel.end, "end", {
      pmRange: targetPmRange,
      separateHistory: true,
      syncSource: "user",
      inputType: "insertFromPaste",
    });
    return { handled: true };
  };
}
