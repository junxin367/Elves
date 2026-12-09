// 新建会话的选择操作：切换项目、后端与实例，并重置输入区选项；选择状态在 creation-state.js，记忆设置与 Codex 默认项在 new-chat-settings.js。

import { $ } from "../../ui/dom.js";
import { closePopup } from "../../ui/popup.js";
import { setSelectOptions } from "../../ui/select.js";
import { closeComposerMenus, renderApprovals, renderMessages, updateComposer } from "../../core/actions.js";
import { getMainConversationPane, getMainPaneRef, readMainComposerState, readMainSessionState } from "../../core/pane-registry.js";
import {
  assignCreationBackend, creationBackend, creationInstanceId, creationProject, setCodexCreationDefaultsState,
  setCreationInstanceId, setCreationProject, syncNewChatProjectPicker
} from "./creation-state.js";
import { restoreDraft } from "./draft-restore.js";
import {
  deleteDraft, draftKey, inputDraftEmpty, rememberDraft, snapshotDraft, storeDraft
} from "./drafts.js";
import { refreshNewChatBranch } from "./new-chat-settings.js";
import { getPromptPmView } from "./prompt-editor.js";
import {
  draftPermissionBackends, draftPermissionChoices, setModelChoiceVersion, setRemoteFastState,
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
  // 用户要求对齐 Codex App（方案 B）：新建会话全局单一草稿 `$new`，切项目时不切草稿槽位、不清空正文、图片、附件、`@file` 与工作区引用；
  // 同实例内保留当前模型选择，仅刷新项目分支、Codex 项目默认值与 Skill 目录（目录就绪后由 syncPmSkillMentions 原地同步有效/灰态降级）。
  setCreationProject(project);
  getMainConversationPane()?.bumpBinding?.({ resetToken: true, expectDraftRestore: false });
  syncReceiptSelection();
  void refreshNewChatBranch();
  sessionTools?.updateContext();
  if (typeof getPromptPmView === "function") getPromptPmView(getMainPaneRef("prompt"))?.refreshFileMentionDisplays?.();
  resetComposerOptions({ preserveModelChoice: true });
  updateComposer();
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
  const previousBackend = creationBackend;
  const backendChanged = previousBackend !== instance.backend;
  const draft = snapshotDraft();
  rememberDraft(); closePopup(); closeComposerMenus();
  if (typeof closeQuotePreviewPopover === "function") closeQuotePreviewPopover({ immediate: true });
  if (typeof dismissQuoteSelectionOverlays === "function") dismissQuoteSelectionOverlays();
  assignCreationBackend(instance.backend); setCreationInstanceId(instance.id);
  getMainConversationPane()?.bumpBinding?.();
  syncReceiptSelection();
  // 用户要求对齐 Codex App（方案 B）：新建会话共用单一草稿 `$new`，切换实例时保留正文、图片/外部文件附件、`@file` 文件提及与工作区引用，
  // 清理原实例专属的权限模式、目标模式与定时字段；跨后端（Codex/Claude/Antigravity）因 Skill 体系不互通直接清理原 Skill，
  // 同后端切换不同实例（如本机/WSL）则保留 Skill 胶囊交由新实例目录刷新后同步匹配或灰态降级；本机 Codex 暂存原图切到 Claude/Antigravity 后自动转内联图。
  const targetKey = draftKey();
  draftPermissionChoices.delete(targetKey);
  draftPermissionBackends.delete(targetKey);
  if (backendChanged) setSelectedSkills([]);
  setSelectedGoal(null);
  const { permissionMode: _sourcePermission, permissionBackend: _sourcePermissionBackend,
    scheduledAtMs: _sourceScheduledAt, scheduledMessage: _sourceScheduledMessage, ...carried } = draft;
  const nextDraft = {
    ...carried,
    skills: backendChanged ? [] : (Array.isArray(carried.skills) ? carried.skills : []),
    goalMode: null
  };
  if (inputDraftEmpty(nextDraft)) deleteDraft(targetKey);
  else storeDraft(targetKey, nextDraft);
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

export function resetComposerOptions({ preserveModelChoice = false } = {}) {
  if (!preserveModelChoice) {
    setSelectedModel(setSelectedEffort(""));
    setModelChoiceVersion((readMainComposerState().modelChoiceVersion || 0) + 1);
    setSelectedDraftFast(false);
    setRemoteFastState(null);
  }
  setCodexCreationDefaultsState(null);
  setSkillChoices(isClaude() || isAntigravity() ? [] : [...globalSkillChoices]); setSkillScope(""); setSkillLoading(null); setSkillLoadVersion(skillLoadVersion + 1);
  setMessageSkillLoadScope(""); setSkillRenderVersion(skillRenderVersion + 1);
  setAppliedSkillCatalog(setAppliedGlobalSkills(null));
  closeComposerMenus();
  scheduleCatalogRefresh();
  if (readMainSessionState().creating && isAntigravity() && typeof ensureAntigravityCommandCatalog === "function")
    ensureAntigravityCommandCatalog();
}
