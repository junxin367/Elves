// 已选 Skill 辅助：在主面板输入框重绘内联 Skill 芯片，以及按键删除相邻内联 Token。

import { updateComposer } from "../../core/actions.js";
import { getMainPaneComposer, getMainPaneRef, readMainComposerState } from "../../core/pane-registry.js";
import { rememberDraft } from "./drafts.js";
import {
  promptBoundaryOffset, promptSelection, promptSkillPlacements, promptTokenPlacements,
  promptTokensBeforeBoundary, setPromptSelection, skillNodeKey, syncPromptTrailingBreak,
  syncSelectedSkillsFromPrompt, writePromptContent
} from "./prompt-editor.js";

export function renderSelectedSkills(promptOverride = null) {
  const prompt = promptOverride || getMainPaneRef("prompt");
  if (!prompt) return;
  const skills = prompt._editorState?.getSelectedSkills?.()
    || readMainComposerState().selectedSkills;
  const selection = promptSelection(prompt), offsets = new Map(promptSkillPlacements(prompt).map(item => [item.key, item.offset]));
  for (const skill of skills) if (offsets.has(skillNodeKey(skill))) skill._offset = offsets.get(skillNodeKey(skill));
  writePromptContent(prompt, prompt.value);
  if (document.activeElement === prompt) setPromptSelection(prompt, selection.start, selection.end, selection);
  updateComposer();
}

export function removeAdjacentPromptToken(prompt, direction) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!prompt.contains(range.startContainer)) return false;
  const caret = promptBoundaryOffset(prompt, range.startContainer, range.startOffset);
  const before = promptTokensBeforeBoundary(prompt, range.startContainer, range.startOffset);
  const adjacent = promptTokenPlacements(prompt).filter(placement => placement.offset === caret
    && before.has(placement.key) === (direction < 0));
  const token = direction < 0 ? adjacent.at(-1) : adjacent[0];
  if (!token) return false;
  prompt.editHistory?.begin("token");
  const nextRange = range.cloneRange();
  token.node.remove();
  syncSelectedSkillsFromPrompt(prompt); syncPromptTrailingBreak(prompt);
  selection.removeAllRanges(); selection.addRange(nextRange);
  if (prompt._editorState?.onTokenRemoved) {
    prompt._editorState.onTokenRemoved();
  } else {
    rememberDraft(); updateComposer(); getMainPaneComposer()?.closeSkillMenu?.();
  }
  return true;
}
