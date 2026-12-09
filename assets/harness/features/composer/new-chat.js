// 新建会话的选择操作：切换项目、后端与实例，并重置输入区选项；选择状态在 creation-state.js，记忆设置与 Codex 默认项在 new-chat-settings.js。

import { $ } from "../../ui/dom.js";
import { closePopup } from "../../ui/popup.js";
import { setSelectOptions } from "../../ui/select.js";
import { closeComposerMenus, renderApprovals, renderMessages, updateComposer } from "../../core/actions.js";
import { getMainConversationPane, getMainPaneRef, readMainComposerState, readMainSessionState } from "../../core/pane-registry.js";
import {
  assignCreationBackend, creationInstanceId, creationProject, setCodexCreationDefaultsState,
  setCreationInstanceId, setCreationProject, syncNewChatProjectPicker
} from "./creation-state.js";
import { restoreDraft } from "./draft-restore.js";
import {
  attachmentDrafts, draftKey, drafts, fileMentionDrafts, goalDrafts, inlineQuoteDrafts,
  quoteDrafts, rememberDraft, skillDrafts, snapshotDraft, storeDraft
} from "./drafts.js";
import { refreshNewChatBranch } from "./new-chat-settings.js";
import {
  setModelChoiceVersion, setRemoteFastState,
  setSelectedDraftFast, setSelectedEffort, setSelectedModel
} from "./options-state.js";
import {
  globalSkillChoices, setAppliedGlobalSkills, setAppliedSkillCatalog, setMessageSkillLoadScope,
  setSelectedSkills, setSkillChoices, setSkillLoadVersion, setSkillLoading, setSkillRenderVersion,
  setSkillScope, skillLoadVersion, skillRenderVersion
} from "./skill-catalog.js";
import { ensureAntigravityCommandCatalog, scheduleCatalogRefresh } from "./skills.js";
import { syncReceiptSelection } from "../conversation/receipt-registry.js";
import { setSelectedGoal } from "../goal/state.js";
import { closeQuotePreviewPopover } from "../quotes/render.js";
import { dismissQuoteSelectionOverlays } from "../quotes/toolbar.js";
import { backendAvailable, isAntigravity, isClaude } from "../session/capabilities.js";
import { stream } from "../session/connection-state.js";
import { setConnection, syncConnectionForActiveBackend } from "../session/connection.js";
import { availableSessionInstances, creationLocationText, newChatBackendOptions, sessionInstanceEnabled } from "../session/instances.js";
import { sessionTools } from "../shell-state.js";

export function changeCreationProject() {
  syncNewChatProjectPicker();
  const project = getMainPaneRef("projectSelect")?.value || "";
  if (!readMainSessionState().creating || project === creationProject) { void refreshNewChatBranch(); return; }
  rememberDraft();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  // 切换不同项目时按新 projectId 切换独立草稿键，原项目的 fileMentions 留在原项目草稿中，绝不跨项目带入造成路径错指。
  setCreationProject(project); getMainConversationPane()?.bumpBinding?.();
  syncReceiptSelection();
  void refreshNewChatBranch();
  sessionTools?.updateContext();
  restoreDraft(draftKey()); resetComposerOptions(); updateComposer();
}
export function changeCreationBackend() {
  const select = getMainPaneRef("backendSelect");
  if (!select || select.disabled) return;
  setCreationBackend(select.value);
}
export function setCreationBackend(instanceId) {
  const instance = availableSessionInstances().find(value => value.id === instanceId
    || value.backend === instanceId && value.legacyDefault);
  if (!readMainSessionState().creating || !instance?.ready || !sessionInstanceEnabled(instance.id) || instance.id === creationInstanceId) return;
  const draft = snapshotDraft();
  rememberDraft(); closePopup(); closeComposerMenus();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  assignCreationBackend(instance.backend); setCreationInstanceId(instance.id);
  getMainConversationPane()?.bumpBinding?.();
  syncReceiptSelection();
  // 用户要求切换实例不影响正常发送图片和内容：目标实例已有实际草稿内容时保留目标草稿；
  // 否则只要当前输入有文字或附件，就带入文字与附件（不能把旧的空草稿键当成已有草稿），
  // 同时清理原实例专属的 Skill、目标、权限模式与定时字段；本机 Codex 暂存原图在切到 Claude/Antigravity 后由 updateComposer 自动转为内联图。
  setSelectedSkills([]); setSelectedGoal(null);
  const targetKey = draftKey();
  const targetHasContent = !!(drafts.get(targetKey) || (attachmentDrafts.get(targetKey) || []).length
    || (typeof quoteDrafts !== "undefined" && (quoteDrafts.get(targetKey) || []).length)
    || (typeof fileMentionDrafts !== "undefined" && (fileMentionDrafts.get(targetKey) || []).length)
    || (typeof inlineQuoteDrafts !== "undefined" && (inlineQuoteDrafts.get(targetKey) || []).length)
    || (typeof skillDrafts !== "undefined" && (skillDrafts.get(targetKey) || []).length)
    || (typeof goalDrafts !== "undefined" && goalDrafts.get(targetKey)));
  const { permissionMode: _sourcePermission, scheduledAtMs: _sourceScheduledAt,
    scheduledMessage: _sourceScheduledMessage, ...carried } = draft;
  // 同项目内切换实例时保留工作区行内文件提及与行内短引用（物理项目根未变），仅清理原实例专属的 Skill 与目标模式。
  if (!targetHasContent && (carried.text || (carried.attachments || []).length
      || (carried.quotes || []).length || (carried.fileMentions || []).length || (carried.inlineQuotes || []).length))
    storeDraft(targetKey, { ...carried, skills: [], goalMode: null });
  restoreDraft(targetKey); resetComposerOptions();
  const select = getMainPaneRef("backendSelect");
  if (select) setSelectOptions(select, newChatBackendOptions(), instance.id);
  // 用户要求切换新建会话实例时即时更新顶部本机/WSL 创建说明，与 startNewChat 及 shell.js 保持同步。
  const pathNode = $("#thread-path");
  if (pathNode && typeof creationLocationText === "function") pathNode.textContent = creationLocationText(instance.id);
  renderMessages();
  if (typeof syncConnectionForActiveBackend === "function") syncConnectionForActiveBackend();
  else setConnection(backendAvailable() && stream?.readyState === EventSource.OPEN);
  updateComposer(); renderApprovals();
  if (typeof ensureAntigravityCommandCatalog === "function") ensureAntigravityCommandCatalog();
}

export function resetComposerOptions() {
  setSelectedModel(setSelectedEffort(""));
  setCodexCreationDefaultsState(null);
  setModelChoiceVersion((readMainComposerState().modelChoiceVersion || 0) + 1);
  setSelectedDraftFast(false);
  setRemoteFastState(null);
  setSkillChoices(isClaude() || isAntigravity() ? [] : [...globalSkillChoices]); setSkillScope(""); setSkillLoading(null); setSkillLoadVersion(skillLoadVersion + 1);
  setMessageSkillLoadScope(""); setSkillRenderVersion(skillRenderVersion + 1);
  setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  closeComposerMenus();
  scheduleCatalogRefresh();
  if (readMainSessionState().creating && isAntigravity() && typeof ensureAntigravityCommandCatalog === "function")
    ensureAntigravityCommandCatalog();
}
