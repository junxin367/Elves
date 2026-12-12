// 已选 Skill 辅助：同步主/侧输入框内联 Skill 芯片，以及通过 ProseMirror 原子事务删除相邻内联 Token。

import { closeHistory } from "../../vendor/prosemirror.esm.js";
import { updateComposer } from "../../core/actions.js";
import { getMainPaneComposer, getMainPaneRef, readMainComposerState } from "../../core/pane-registry.js";
import { rememberDraft } from "./drafts.js";
import {
  getPromptPmView,
  promptSelection,
  promptSkillPlacements,
  setPromptSelection,
  skillNodeKey,
  writePromptContent,
} from "./prompt-editor.js";

export function renderSelectedSkills(promptOverride = null, options = {}) {
  const prompt = promptOverride || getMainPaneRef("prompt");
  if (!prompt) return;
  const skills = prompt._editorState?.getSelectedSkills?.() || readMainComposerState().selectedSkills;
  const selection = promptSelection(prompt);
  const offsets = new Map(promptSkillPlacements(prompt).map(item => [item.key, item.offset]));
  for (const skill of skills) if (offsets.has(skillNodeKey(skill))) skill._offset = offsets.get(skillNodeKey(skill));
  // 对齐 Codex App 后台同步原则：同步刷新芯片不写入撤销栈（草稿/队列恢复显式 resetHistory:true 建立干净基线）。
  writePromptContent(prompt, prompt.value, undefined, undefined, undefined, {
    addToHistory: false,
    resetHistory: options?.resetHistory === true,
  });
  if (document.activeElement === prompt) setPromptSelection(prompt, selection.start, selection.end, selection);
  updateComposer();
}

export function removeAdjacentPromptToken(prompt, direction) {
  const ctrl = getPromptPmView(prompt);
  if (!ctrl || ctrl.view.isDestroyed) return false;
  const view = ctrl.view;
  const { selection } = view.state;
  if (!selection.empty) return false;
  const $from = selection.$from;
  const target = direction < 0 ? $from.nodeBefore : $from.nodeAfter;
  if (!target || !["skillMention", "fileMention", "goalBadge", "scheduledBadge"].includes(target.type.name)) {
    return false;
  }
  const from = direction < 0 ? $from.pos - target.nodeSize : $from.pos;
  const to = direction < 0 ? $from.pos : $from.pos + target.nodeSize;
  view.dispatch(closeHistory(view.state.tr).delete(from, to));
  if (prompt._editorState?.onTokenRemoved) {
    prompt._editorState.onTokenRemoved();
  } else {
    rememberDraft();
    updateComposer();
    getMainPaneComposer()?.closeSkillMenu?.();
  }
  return true;
}
