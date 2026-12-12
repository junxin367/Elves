// 当前模型选择：推导当前模型与思考深度，提供会话 Fast 键与上下文；按钮渲染与切换已统一由 session-send-controller.js 承担，目录查询在 model-catalog.js。

import { readMainComposerState, readMainSessionState } from "../../core/pane-registry.js";
import { getNativeConnectionVersion, session } from "../../core/state.js";
import { draftKey } from "./drafts.js";
import { claudePendingSetting, modelForId, modelIdentityMatches } from "./model-catalog.js";
import { codexCreationDefaults, rememberedNewChatModel, rememberedNewChatSettings } from "./new-chat-settings.js";
import { defaultModelEffort, modelDefaults } from "./options-state.js";
import { isAntigravity, isClaude, privateInputScope } from "../session/capabilities.js";
import { activeInstanceId } from "../session/instances.js";
import { currentThreadDisplay } from "../session/thread-cache.js";

export function currentModelId() {
  const chosenModel = readMainComposerState().selectedModel;
  return (
    chosenModel ||
    (readMainSessionState().selectedId
      ? claudePendingSetting("model")?.requested || currentThreadDisplay()?.model
      : (readMainSessionState().creating && rememberedNewChatModel()?.model) || codexCreationDefaults()?.model || modelDefaults.model) ||
    ""
  );
}
export function currentModel() {
  return modelForId(currentModelId());
}
export function currentEffort() {
  const chosenEffort = readMainComposerState().selectedEffort;
  if (chosenEffort) return chosenEffort;
  const chosenModel = readMainComposerState().selectedModel;
  const model = currentModelId();
  const display = currentThreadDisplay();
  if (readMainSessionState().selectedId) {
    const pending = claudePendingSetting("effort");
    if (pending && (!chosenModel || modelIdentityMatches(chosenModel, display?.model))) return pending.requested || "";
    return modelIdentityMatches(model, display?.model) ? display.reasoningEffort || "" : "";
  }
  if (readMainSessionState().creating) {
    const remembered = rememberedNewChatSettings(),
      catalog = currentModel();
    // 用户要求深度和模型成对记忆；旧模型失效、能力变化或切换模型后不能套用另一模型的等级。
    if (
      modelIdentityMatches(model, remembered.model) &&
      (catalog?.supportedReasoningEfforts || []).some(effort => effort.reasoningEffort === remembered.reasoningEffort)
    )
      return remembered.reasoningEffort;
    if (isClaude() || isAntigravity()) {
      // 未记住有效选择时回退到引擎原生目录报告的默认思考深度（须受当前模型支持）。
      if (
        modelDefaults.reasoningEffort &&
        (catalog?.supportedReasoningEfforts || []).some(effort => effort.reasoningEffort === modelDefaults.reasoningEffort)
      )
        return modelDefaults.reasoningEffort;
      if (remembered.reasoningEffort && modelIdentityMatches(model, remembered.model)) return defaultModelEffort(catalog);
    } else {
      const defaults = codexCreationDefaults();
      if (defaults && modelIdentityMatches(model, defaults.model)) return defaults.reasoningEffort || defaultModelEffort(catalog);
      if (session?.capabilities?.codexSessionDefaults === true)
        return defaults || rememberedNewChatModel() ? defaultModelEffort(catalog) : "";
    }
  }
  return modelIdentityMatches(model, modelDefaults.model)
    ? modelDefaults.reasoningEffort
    : readMainSessionState().creating && !chosenModel
      ? defaultModelEffort(currentModel())
      : "";
}
export function remoteFastKey() {
  // 用户要求 Codex 仅使用服务模式；Fast 必须由当前服务明确声明能力，并按会话保存。
  if (
    !session?.capabilities?.fastMode ||
    session.capabilities.serviceFastMode !== true ||
    isClaude() ||
    isAntigravity() ||
    !currentModelId() ||
    (!readMainSessionState().creating && !readMainSessionState().selectedId)
  )
    return "";
  return JSON.stringify([
    privateInputScope(session),
    activeInstanceId(),
    draftKey(),
    currentModelId(),
    readMainSessionState().selectionVersion,
    getNativeConnectionVersion(),
  ]);
}
