// 用户要求仅外观按客户端保存；非外观偏好以当前服务返回的快照为准，草稿和设备授权不进入此对象。
export function defaultSharedSettings() {
  return {
    conversationWidth: 950, projectThreadLimit: 5,
    sessionTypes: { codex: true, claude: false, antigravity: false }, sessionInstances: null, sessionFilter: "all",
    sidebar: { mode: null, chats: null, projects: null, pinned: null, showPinned: false, prioritySort: "default" },
    newChat: {}, notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
    // 用户确认方案 A：命名更新由后台事件边界自动托管，移除消息数/字数双阈值，与服务端 conversation_naming.rs 同步。
    conversationNaming: { enabled: false, instanceId: "codex:local", model: "", systemPrompt: "",
      maxTitleChars: 36, refreshEnabled: true },
    // 提示词优化配置与会话命名统一归入共享设置，多端实时同步。
    promptOptimization: { instanceId: "codex:local", model: "", reasoningEffort: "medium",
      style: "concise", includeRecentContext: false, prompts: { concise: "", structured: "", coding: "" } }
  };
}
export const sharedSettingsState = {
  scope: null, ready: false, saving: false, notificationsReady: false, error: "", revision: -1, epoch: "", instanceRevision: -1,
  settings: defaultSharedSettings(), stored: {}
};
const sharedSettingsListeners = new Set();
export function subscribeSharedSettings(listener) {
  sharedSettingsListeners.add(listener);
  return () => sharedSettingsListeners.delete(listener);
}
export function notifySharedSettings(change = {}) {
  for (const listener of sharedSettingsListeners) listener(change);
}
export function sharedSettingsWritable(currentSession) {
  return sharedSettingsState.ready && !sharedSettingsState.saving && currentSession && !currentSession.readOnly;
}
