// 消息输入编辑器：Skill/目标标记、选区与纯文本换算、输入框尺寸；撤销历史与输入框装配在 prompt-edit-history.js，输入区滚动挂载在 composer.js。

import { isAndroidContainer } from "../../platform.js";
import { element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import {
  canMainPaneTakeFocus, conversationPaneFromNode, getFocusedConversationPane,
  getMainPaneRef, readMainComposerState, readMainSessionState
} from "../../core/pane-registry.js";
import { pageLeaving, session } from "../../core/state.js";
import { isElvesClient } from "../main-navigation.js";
import { goalComposerIcon, setSelectedSkills } from "./skill-catalog.js";
import { setSelectedGoal } from "../goal/state.js";
import { scheduledTimeLabel, setSelectedScheduledAt } from "./scheduled-state.js";
import { privateInputScope } from "../session/capabilities.js";

// 用户要求统一称“思考深度”；设置、输入区、提示词优化与模型切换提示共用此选项名称映射。
export const effortLabels = { none: "无", minimal: "最低", low: "轻度", medium: "中", high: "高", xhigh: "极高", max: "Max", ultra: "Ultra" };
export const skillIdentity = skill => `${skill.name}\0${skill.path}`;
export const sameSkills = (left, right) => JSON.stringify(left.map(skillIdentity)) === JSON.stringify(right.map(skillIdentity));
export const skillNodeKey = skill => encodeURIComponent(skillIdentity(skill));
export function skillVisibleName(skill) {
  const name = String(skill?.name || "").trim();
  const displayName = typeof skill?.displayName === "string" ? skill.displayName.trim() : "";
  if (displayName && displayName !== name) return displayName;
  return name.split(":").map(part => part.split("-").filter(Boolean)
    .map(word => word[0].toLocaleUpperCase() + word.slice(1)).join(" ")).join(": ");
}
const goalPromptTokenKey = "composer-goal";
const scheduledPromptTokenKey = "composer-scheduled";
const promptCanonicalText = new WeakMap();
function promptEditorState(prompt) {
  if (prompt?._editorState) return prompt._editorState;
  return {
    getSelectedSkills: () => readMainComposerState().selectedSkills,
    setSelectedSkills: value => setSelectedSkills(value),
    getSelectedGoal: () => readMainComposerState().selectedGoal,
    setSelectedGoal: value => setSelectedGoal(value),
    getSelectedScheduledAt: () => readMainComposerState().selectedScheduledAt,
    setSelectedScheduledAt: value => setSelectedScheduledAt(value)
  };
}
function promptTokenKey(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  if (node.classList.contains("inline-goal")) return goalPromptTokenKey;
  if (node.classList.contains("inline-scheduled")) return scheduledPromptTokenKey;
  return node.classList.contains("inline-skill") ? node.dataset.skillKey : null;
}
function promptNodeLength(node) {
  if (node.nodeType === Node.TEXT_NODE) return node.data.length;
  if (node.nodeType !== Node.ELEMENT_NODE || promptTokenKey(node) || node.hasAttribute("data-prompt-tail")) return 0;
  if (node.tagName === "BR") return 1;
  return [...node.childNodes].reduce((total, child) => total + promptNodeLength(child), 0);
}
const promptLineBlocks = new Set(["DIV", "P"]);
export function promptDomText(prompt) {
  if (!prompt) return "";
  let text = "", pendingBlockBreak = false;
  const appendBlockBreak = () => {
    if (text && !text.endsWith("\n")) text += "\n";
    pendingBlockBreak = false;
  };
  const visit = node => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (pendingBlockBreak) appendBlockBreak();
      text += node.data;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || promptTokenKey(node) || node.hasAttribute("data-prompt-tail")) return;
    if (node.tagName === "BR") { pendingBlockBreak = false; text += "\n"; return; }
    const block = promptLineBlocks.has(node.tagName);
    if (block && text) appendBlockBreak();
    for (const child of node.childNodes) visit(child);
    if (block) pendingBlockBreak = true;
  };
  for (const child of prompt.childNodes) visit(child);
  return text;
}
export function promptPlainText(prompt = getMainPaneRef("prompt")) {
  if (!prompt) return "";
  return promptCanonicalText.has(prompt) ? promptCanonicalText.get(prompt) : promptDomText(prompt);
}
export function forgetPromptCanonicalText(prompt = getMainPaneRef("prompt")) {
  if (prompt) promptCanonicalText.delete(prompt);
}
export function restorePromptCanonicalContent(prompt = getMainPaneRef("prompt")) {
  const canonicalText = promptCanonicalText.get(prompt);
  if (!prompt || canonicalText == null || promptDomText(prompt) === canonicalText) return;
  const selection = promptSelection(prompt);
  writePromptContent(prompt, canonicalText);
  setPromptSelection(prompt, selection.start, selection.end, selection);
}
export function syncPromptTrailingBreak(prompt) {
  if (prompt.childNodes.length === 1 && prompt.firstChild.nodeName === "BR"
      && !prompt.firstChild.hasAttribute("data-prompt-line-break")) prompt.replaceChildren();
  const tail = prompt.querySelector("br[data-prompt-tail]");
  if (!promptPlainText(prompt).endsWith("\n")) tail?.remove();
  else if (tail !== prompt.lastChild) {
    const next = tail || document.createElement("br");
    next.dataset.promptTail = "";
    prompt.append(next);
  }
  // 只有目标或定时标记、还没有正文时继续显示占位文字。
  prompt.classList.toggle("goal-only", !!prompt.querySelector(".inline-goal, .inline-scheduled")
    && !promptPlainText(prompt).trim() && !prompt.querySelector(".inline-skill"));
}
export function promptBoundaryOffset(prompt, container, boundary) {
  const range = document.createRange();
  range.selectNodeContents(prompt);
  range.setEnd(container, boundary);
  return promptDomText(range.cloneContents()).length;
}
export function promptSelection(prompt = getMainPaneRef("prompt")) {
  const length = promptPlainText(prompt).length, selection = window.getSelection();
  if (!prompt || !selection?.rangeCount) return { start: length, end: length };
  const range = selection.getRangeAt(0);
  if (!prompt.contains(range.startContainer) || !prompt.contains(range.endContainer))
    return { start: length, end: length };
  return {
    start: promptBoundaryOffset(prompt, range.startContainer, range.startOffset),
    end: promptBoundaryOffset(prompt, range.endContainer, range.endOffset),
    startTokens: promptTokensBeforeBoundary(prompt, range.startContainer, range.startOffset),
    endTokens: promptTokensBeforeBoundary(prompt, range.endContainer, range.endOffset)
  };
}
function promptPoint(prompt, target, afterSkills) {
  let remaining = Math.min(Math.max(0, target), promptPlainText(prompt).length);
  const find = parent => {
    for (let index = 0; index < parent.childNodes.length; index++) {
      const child = parent.childNodes[index];
      // 目标始终位于正文之前，数值正文位置 0 也落在目标之后。
      if (child.nodeType === Node.ELEMENT_NODE
          && (child.classList.contains("inline-goal") || child.classList.contains("inline-scheduled"))) continue;
      if (child.nodeType === Node.ELEMENT_NODE && child.classList.contains("inline-skill")) {
        if (remaining === 0 && (afterSkills instanceof Set ? !afterSkills.has(child.dataset.skillKey) : !afterSkills))
          return { node: parent, offset: index };
        continue;
      }
      const length = promptNodeLength(child);
      if (child.nodeType === Node.TEXT_NODE && (remaining < length || remaining === length && !afterSkills))
        return { node: child, offset: remaining };
      if (child.nodeType === Node.ELEMENT_NODE && child.tagName !== "BR" && remaining <= length) {
        const point = find(child);
        if (point) return point;
      }
      if (remaining < length || child.nodeType === Node.ELEMENT_NODE && child.tagName === "BR" && remaining === 0)
        return { node: parent, offset: index };
      remaining -= length;
    }
    return { node: parent, offset: parent.childNodes.length };
  };
  return find(prompt);
}
export function promptTokensBeforeBoundary(prompt, container, boundary) {
  const keys = new Set();
  let found = false;
  const collect = node => {
    const key = promptTokenKey(node);
    if (key) {
      keys.add(key);
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) for (const child of node.childNodes) collect(child);
  };
  const visit = node => {
    if (found) return;
    if (node === container) {
      if (node.nodeType === Node.ELEMENT_NODE)
        for (let index = 0; index < Math.min(Math.max(0, boundary), node.childNodes.length); index++)
          collect(node.childNodes[index]);
      found = true;
      return;
    }
    const key = promptTokenKey(node);
    if (key) {
      keys.add(key);
      return;
    }
    if (node.nodeType === Node.ELEMENT_NODE) for (const child of node.childNodes) visit(child);
  };
  visit(prompt);
  return keys;
}
export function setPromptSelection(prompt, start, end = start, afterSkills = true) {
  if (!prompt?.isConnected) return;
  // 多面板焦点与选区隔离：若文档焦点处于其他控件、聚焦面板归属另一面板，或当前 window.getSelection()
  // 存在位于另一面板内的非折叠选区，禁止当前面板改写全局选区，防止篡改用户正在查看或编辑的另一面板。
  const doc = prompt.ownerDocument || (typeof document !== "undefined" ? document : null);
  const active = doc?.activeElement || null;
  if (active && active !== doc?.body && active !== doc?.documentElement
      && active !== prompt && !prompt.contains?.(active)) {
    return;
  }
  const promptOwner = typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(prompt) : null;
  if (promptOwner && typeof getFocusedConversationPane === "function") {
    const focused = getFocusedConversationPane();
    if (focused && focused !== promptOwner && !focused.disposed && focused.visible && active !== prompt) {
      return;
    }
  }
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && selection.rangeCount && typeof conversationPaneFromNode === "function") {
    const selOwner = conversationPaneFromNode(selection.anchorNode);
    if (selOwner && selOwner !== promptOwner && active !== prompt) {
      return;
    }
  }
  const range = document.createRange();
  const first = promptPoint(prompt, start, afterSkills?.startTokens ?? afterSkills);
  const last = promptPoint(prompt, end, afterSkills?.endTokens ?? afterSkills);
  range.setStart(first.node, first.offset); range.setEnd(last.node, last.offset);
  selection.removeAllRanges(); selection.addRange(range);
}
function promptHasContent(prompt) {
  return !!prompt && (!!prompt.value || !!prompt.querySelector?.(".inline-skill,.inline-goal,.inline-scheduled"));
}
function shouldAutoFocusEmptyPrompt() {
  // 用户要求切换会话时即使编辑区无内容也将光标焦点放入编辑区；
  // 遵循项目跨端焦点规范：PC 端（Elves 客户端与 PC 网页含窄窗）自动聚焦，Android App 与纯触屏移动网页不因空输入框自动唤起软键盘；
  // 右侧同文档侧边会话面板拥有独立的编辑器实例与焦点调度，此处只控制主会话编辑区。
  if (typeof isAndroidContainer === "function" && isAndroidContainer()) return false;
  if (typeof isElvesClient === "function" && isElvesClient()) return true;
  if (typeof matchMedia !== "function") return true;
  return !matchMedia("(hover: none) and (pointer: coarse)")?.matches;
}
function canAutoFocusPrompt(prompt, { allowEmpty = false } = {}) {
  return !!prompt && (promptHasContent(prompt) || allowEmpty && shouldAutoFocusEmptyPrompt());
}
export function focusPromptEnd(prompt = getMainPaneRef("prompt"), { allowEmpty = false } = {}) {
  if (!prompt?.isConnected || prompt.disabled || !canAutoFocusPrompt(prompt, { allowEmpty })
      || prompt.closest("[hidden],[inert]") || document.querySelector("dialog[open]")) return false;
  // 用户要求切换会话后有内容从末尾续写、无内容在 PC 端也将光标放入编辑区；数值末尾还须越过尾部 Skill/目标/定时标签，不改写草稿。
  prompt.focus({ preventScroll: true });
  if (document.activeElement !== prompt) return false;
  setPromptSelection(prompt, String(prompt.value ?? "").length);
  resizeEditorInput(prompt, { followEnd: true });
  return true;
}
let requestedPromptEndFocus = null;
export function requestPromptEndFocus() {
  requestedPromptEndFocus?.cancel();
  const prompt = getMainPaneRef("prompt");
  if (!prompt?.isConnected || !canAutoFocusPrompt(prompt, { allowEmpty: true })) return;
  const scope = privateInputScope(session);
  if (!scope || !readMainSessionState().selectedId) return;
  const request = { prompt, scope, threadId: readMainSessionState().selectedId, version: readMainSessionState().selectionVersion, cancel: null };
  const cancel = () => {
    if (requestedPromptEndFocus === request) requestedPromptEndFocus = null;
    for (const name of ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"])
      document.removeEventListener(name, cancel, true);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("pagehide", cancel);
  };
  request.cancel = cancel;
  requestedPromptEndFocus = request;
  // 会话或实例补读可能晚于草稿恢复；等待可编辑时的新点击、键盘操作或离开页面优先，不能迟到抢回光标。
  for (const name of ["pointerdown", "keydown", "beforeinput", "compositionstart", "visibilitychange"])
    document.addEventListener(name, cancel, true);
  window.addEventListener("blur", cancel);
  window.addEventListener("pagehide", cancel);
  syncRequestedPromptEndFocus();
}
export function syncRequestedPromptEndFocus() {
  const request = requestedPromptEndFocus;
  if (!request) return;
  const prompt = getMainPaneRef("prompt");
  if (request.prompt !== prompt || !prompt?.isConnected || request.threadId !== readMainSessionState().selectedId
      || request.version !== readMainSessionState().selectionVersion || request.scope !== privateInputScope(session)
      || pageLeaving || document.hidden || document.hasFocus?.() === false
      || prompt.closest?.("[hidden],[inert]")
      || document.querySelector("dialog[open]") || !canAutoFocusPrompt(prompt, { allowEmpty: true })) {
    request.cancel();
    return;
  }
  // 会话加载或队列编辑补全期间输入框短暂 disabled：保留聚焦请求等待解禁，不能提前 cancel 吞掉自动聚焦。
  if (prompt.disabled) return;
  if (typeof canMainPaneTakeFocus === "function" && !canMainPaneTakeFocus(prompt)) {
    request.cancel();
    return;
  }
  if (focusPromptEnd(prompt, { allowEmpty: true })) request.cancel();
}
function skillTokenIcon() {
  const node = element("span", "inline-skill-icon");
  node.setAttribute("aria-hidden", "true");
  node.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"><path d="m8 1.75 5.5 3.18v6.14L8 14.25l-5.5-3.18V4.93Z"/><path d="m2.5 4.93 5.5 3.2 5.5-3.2M8 8.13v6.12"/></svg>';
  return node;
}
export function skillToken(skill) {
  const node = element("span", "inline-skill");
  const label = skillVisibleName(skill);
  node.contentEditable = "false";
  node.dataset.skillKey = skillNodeKey(skill);
  node.setAttribute("aria-label", `Skill：${label}`);
  node.title = label;
  node.append(skillTokenIcon(), element("span", "inline-skill-name", label));
  return node;
}
function goalToken() {
  const node = element("span", "inline-goal"), glyph = goalComposerIcon();
  node.contentEditable = "false";
  node.setAttribute("aria-label", "目标模式");
  node.title = "目标模式：删除此标签可取消，保留正文、Skill 和图片";
  glyph.className = "inline-skill-icon";
  node.append(glyph, element("span", "inline-skill-name", "目标"));
  return node;
}
// 用户确认编辑框标记为“时钟图标 + 定时发送 · 今天 HH:mm”，渲染方式与“目标”一致（样式在 style.css 同一规则）；
// 用户要求该标签可点击修改时间且鼠标 hover 显示手型光标与悬停反馈（cursor: pointer 及禁用态 not-allowed 见 style.css）。
function scheduledToken(sendAtMs) {
  const node = element("span", "inline-scheduled"), glyph = icon("recent");
  const label = `定时发送 · ${scheduledTimeLabel(sendAtMs)}`;
  node.contentEditable = "false";
  node.setAttribute("role", "button");
  node.setAttribute("aria-label", label);
  node.title = `${label}：点击修改时间，删除此标记可取消`;
  // 用户要求设置及修改定时时间保留原光标；标签点击仅打开时间选择，不能先把编辑器选区移到标签前。
  node.onpointerdown = event => { if (event.isPrimary && event.button === 0) event.preventDefault(); };
  glyph.className = "inline-skill-icon";
  node.append(glyph, element("span", "inline-skill-name", label));
  return node;
}
export function promptTokenPlacements(prompt = getMainPaneRef("prompt")) {
  const placements = [];
  let offset = 0;
  const visit = node => {
    const key = promptTokenKey(node);
    if (key) {
      placements.push({ key, node, offset });
      return;
    }
    if (node.nodeType === Node.TEXT_NODE || node.nodeType !== Node.ELEMENT_NODE || node.tagName === "BR") {
      offset += promptNodeLength(node);
      return;
    }
    for (const child of node.childNodes) visit(child);
  };
  if (prompt) for (const child of prompt.childNodes) visit(child);
  return placements;
}
export function promptSkillPlacements(prompt = getMainPaneRef("prompt")) {
  return promptTokenPlacements(prompt).filter(placement => placement.key !== goalPromptTokenKey);
}
// 用户要求对齐 Codex App：Slash 触发仅在光标前最后一个内联标签（Skill/目标/定时）之后解析，
// 避免放开多词空格查询后跨已有内联标签误匹配前文 `/`；纯文本测试对象无 childNodes 时返回 0。
export function promptSlashSegmentStart(prompt = getMainPaneRef("prompt")) {
  if (!prompt?.childNodes?.length) return 0;
  const selection = promptSelection(prompt);
  const cursor = selection.start;
  let boundary = 0;
  for (const placement of promptTokenPlacements(prompt)) {
    if (placement.offset < cursor
        || (placement.offset === cursor && selection.startTokens?.has?.(placement.key))) {
      if (placement.offset > boundary) boundary = placement.offset;
    }
  }
  return boundary;
}
function appendPromptText(nodes, text) {
  const parts = String(text ?? "").split("\n");
  for (let index = 0; index < parts.length; index++) {
    if (parts[index]) nodes.push(document.createTextNode(parts[index]));
    if (index < parts.length - 1) {
      const lineBreak = document.createElement("br");
      lineBreak.dataset.promptLineBreak = "";
      nodes.push(lineBreak);
    }
  }
}
export function writePromptContent(prompt, text, skills, goalMode, scheduledAt) {
  const state = prompt?._editorState || null;
  const effectiveSkills = skills !== undefined ? skills : (state ? state.getSelectedSkills() : readMainComposerState().selectedSkills);
  const effectiveGoalMode = goalMode !== undefined ? goalMode : !!(state ? state.getSelectedGoal() : readMainComposerState().selectedGoal);
  const effectiveScheduledAt = scheduledAt !== undefined ? scheduledAt : (state ? state.getSelectedScheduledAt() : readMainComposerState().selectedScheduledAt);
  prompt.editHistory?.begin("replace");
  const canonicalText = String(text ?? "");
  promptCanonicalText.set(prompt, canonicalText);
  const ordered = effectiveSkills.map((skill, index) => ({
    skill, index, offset: Math.min(canonicalText.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
  })).sort((left, right) => left.offset - right.offset || left.index - right.index);
  const nodes = !effectiveGoalMode && effectiveScheduledAt ? [scheduledToken(effectiveScheduledAt)] : effectiveGoalMode ? [goalToken()] : [];
  let cursor = 0;
  for (const entry of ordered) {
    if (entry.offset > cursor) appendPromptText(nodes, canonicalText.slice(cursor, entry.offset));
    entry.skill._offset = entry.offset;
    nodes.push(skillToken(entry.skill));
    cursor = entry.offset;
  }
  if (cursor < canonicalText.length) appendPromptText(nodes, canonicalText.slice(cursor));
  prompt.replaceChildren(...nodes);
  syncPromptTrailingBreak(prompt);
}
export function ensureScheduledPromptSpacing(prompt = getMainPaneRef("prompt")) {
  const state = prompt?._editorState || null;
  const scheduled = state ? state.getSelectedScheduledAt() : readMainComposerState().selectedScheduledAt;
  const goal = state ? state.getSelectedGoal() : readMainComposerState().selectedGoal;
  if (!prompt || !scheduled || goal) return 0;
  const text = promptPlainText(prompt);
  const currentSkills = state ? state.getSelectedSkills() : readMainComposerState().selectedSkills;
  if (text.startsWith(" ") && !currentSkills.some(skill => (skill._offset || 0) === 0)) return 0;
  // 用户要求定时标签与光标间自动留一个实际空格；只补缺失的首空格，正文及 Skill 的原位置同步后移。
  const shifted = currentSkills.map(skill => ({ ...skill, _offset: (skill._offset || 0) + 1 }));
  if (state) state.setSelectedSkills(shifted);
  else setSelectedSkills(shifted);
  writePromptContent(prompt, ` ${text}`);
  return 1;
}
export function syncSelectedSkillsFromPrompt(prompt = getMainPaneRef("prompt")) {
  if (!prompt) return;
  const state = prompt?._editorState || null;
  // 原生删除、选区替换和输入法结束后，以实际节点为准；不要重绘已被删除的目标。
  const goals = [...prompt.querySelectorAll(".inline-goal")];
  const schedules = [...prompt.querySelectorAll(".inline-scheduled")];
  if (!goals.length) { if (state) state.setSelectedGoal(null); else setSelectedGoal(null); }
  if (!schedules.length) { if (state) state.setSelectedScheduledAt(null); else setSelectedScheduledAt(null); }
  const curGoal = state ? state.getSelectedGoal() : readMainComposerState().selectedGoal;
  const curScheduled = state ? state.getSelectedScheduledAt() : readMainComposerState().selectedScheduledAt;
  const goal = curGoal ? goals.shift() : null;
  const schedule = curScheduled ? schedules.shift() : null;
  for (const duplicate of goals) duplicate.remove();
  for (const duplicate of schedules) duplicate.remove();
  if (goal && goal !== prompt.firstChild) prompt.prepend(goal);
  if (schedule && !goal && schedule !== prompt.firstChild) prompt.prepend(schedule);
  const currentSkills = state ? state.getSelectedSkills() : readMainComposerState().selectedSkills;
  const available = new Map(currentSkills.map(skill => [skillNodeKey(skill), skill]));
  const next = [];
  for (const placement of promptSkillPlacements(prompt)) {
    const skill = available.get(placement.key);
    if (!skill || next.some(item => skillIdentity(item) === skillIdentity(skill))) continue;
    skill._offset = placement.offset;
    next.push(skill);
  }
  if (state) state.setSelectedSkills(next);
  else setSelectedSkills(next);
}
export function replacePromptRange(prompt, replacement, start, end, selectionMode = "preserve") {
  const state = prompt?._editorState || null;
  prompt.editHistory?.begin("replace");
  const text = promptPlainText(prompt), selection = promptSelection(prompt);
  const first = Math.min(Math.max(0, start), text.length), last = Math.min(Math.max(first, end), text.length);
  const insert = String(replacement), delta = insert.length - (last - first);
  const currentOffsets = new Map(promptSkillPlacements(prompt).map(item => [item.key, item.offset]));
  const range = window.getSelection()?.rangeCount ? window.getSelection().getRangeAt(0) : null;
  const exactSelection = range && selection.start === first && selection.end === last
    && prompt.contains(range.startContainer) && prompt.contains(range.endContainer);
  const beforeStart = exactSelection ? promptTokensBeforeBoundary(prompt, range.startContainer, range.startOffset) : null;
  const beforeEnd = exactSelection ? promptTokensBeforeBoundary(prompt, range.endContainer, range.endOffset) : null;
  if (exactSelection && !beforeStart.has(goalPromptTokenKey) && beforeEnd.has(goalPromptTokenKey)) {
    if (state) state.setSelectedGoal(null); else setSelectedGoal(null);
  }
  if (exactSelection && !beforeStart.has(scheduledPromptTokenKey) && beforeEnd.has(scheduledPromptTokenKey)) {
    if (state) state.setSelectedScheduledAt(null); else setSelectedScheduledAt(null);
  }
  const currentSkills = state ? state.getSelectedSkills() : readMainComposerState().selectedSkills;
  const nextSkills = currentSkills.filter(skill => {
    const key = skillNodeKey(skill);
    return !exactSelection || beforeStart.has(key) || !beforeEnd.has(key);
  });
  if (state) state.setSelectedSkills(nextSkills); else setSelectedSkills(nextSkills);
  for (const skill of nextSkills) {
    const key = skillNodeKey(skill);
    const offset = currentOffsets.get(skillNodeKey(skill)) ?? skill._offset ?? 0;
    if (exactSelection && beforeStart.has(key)) skill._offset = offset;
    else skill._offset = offset >= last ? offset + delta : offset > first ? first + insert.length : offset;
  }
  writePromptContent(prompt, text.slice(0, first) + insert + text.slice(last));
  const next = selectionMode === "select" ? { start: first, end: first + insert.length }
    : selectionMode === "start" ? { start: first, end: first }
      : selectionMode === "end" ? { start: first + insert.length, end: first + insert.length }
        : {
            start: selection.start > last ? selection.start + delta : selection.start > first ? first + insert.length : selection.start,
            end: selection.end > last ? selection.end + delta : selection.end > first ? first + insert.length : selection.end
          };
  setPromptSelection(prompt, next.start, next.end);
}
export function composerPrompt(text = getMainPaneRef("prompt")?.value || "", skills = readMainComposerState().selectedSkills, goalMode = false) {
  const body = String(text ?? "");
  // 每个内联 Skill 对应一个标记，正文中手写的同名标记仍保留原位。
  const ordered = (skills || []).map((skill, index) => ({
    skill, index, offset: Math.min(body.length, Math.max(0, Number.isFinite(skill._offset) ? skill._offset : 0))
  })).sort((left, right) => left.offset - right.offset || left.index - right.index);
  let result = "", cursor = 0;
  for (const { skill, offset } of ordered) {
    result += body.slice(cursor, offset);
    if (result && !/\s$/.test(result)) result += " ";
    result += goalMode ? `[$${skill.name}](${skill.path})` : `$${skill.name}`;
    if (offset < body.length && !/\s/.test(body[offset])) result += " ";
    cursor = offset;
  }
  return (result + body.slice(cursor)).trim();
}
export function resizeEditorInput(input, { followEnd = false } = {}) {
  if (!input?.isConnected) return;
  const scrollTop = input.scrollTop;
  const followCaret = followEnd && document.activeElement === input && input.selectionStart === input.selectionEnd
    && input.selectionEnd === String(input.value ?? "").length;
  input.style.height = "auto";
  const style = getComputedStyle(input);
  const contentHeight = Math.max(parseFloat(style.minHeight), input.scrollHeight);
  const maxHeight = parseFloat(style.maxHeight);
  input.style.height = `${Math.min(maxHeight, contentHeight)}px`;
  input.style.overflowY = contentHeight > maxHeight ? "auto" : "hidden";
  if (contentHeight <= maxHeight) input.scrollTop = 0;
  // 用户要求手动滚动不被末尾光标拉回；仅实际输入或切换会话后的一次末尾定位请求跟随，普通刷新、撤销及其他草稿恢复保留阅读位置。
  // height=auto 的测量可能重置滚动位置，主输入框与历史消息编辑框都须在重算后恢复。
  else input.scrollTop = followCaret ? input.scrollHeight : scrollTop;
}
export function resizeComposerInput(options) {
  resizeEditorInput(getMainPaneRef("prompt"), options);
}
