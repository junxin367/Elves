// 用户要求仅外观按客户端保存；非外观偏好以当前服务返回的快照为准，草稿和设备授权不进入此对象。
export function defaultSharedSettings() {
  return {
    conversationWidth: 950,
    projectThreadLimit: 5,
    // 用户拍板（OPT-010 + OPT-003，2026-12-08）：两项会话发送偏好与服务端 shared_settings.rs 保持同源默认与跨端同步：
    // sendShortcut 默认 "ctrl_enter"（Ctrl/⌘+Enter 发送、Enter 换行），sessionSendMode 默认 "queue"（排队方式）。
    sendShortcut: "ctrl_enter",
    sessionSendMode: "queue",
    sessionTypes: { codex: true, claude: false, antigravity: false },
    sessionInstances: null as any,
    sessionFilter: "all",
    // 用户要求最近会话“优先事项”默认使用状态优先（status），保留加入顺序（default）兼容枚举。
    sidebar: { mode: null as any, chats: null as any, projects: null as any, pinned: null as any, showPinned: false, prioritySort: "status" },
    newChat: {} as Record<string, any>,
    notifications: { enabled: false, approval: true, question: true, completed: true, failed: false },
    // 用户确认方案 A：命名更新由后台事件边界自动托管，移除消息数/字数双阈值，与服务端 conversation_naming.rs 同步。
    conversationNaming: { enabled: false, instanceId: "codex:local", model: "", systemPrompt: "", maxTitleChars: 36, refreshEnabled: true },
    // 提示词优化配置与会话命名统一归入共享设置，多端实时同步。
    promptOptimization: {
      instanceId: "codex:local",
      model: "",
      reasoningEffort: "medium",
      style: "concise",
      includeRecentContext: false,
      prompts: { concise: "", structured: "", coding: "" },
    },
  };
}
export const sharedSettingsState: Record<string, any> = {
  scope: null,
  ready: false,
  saving: false,
  notificationsReady: false,
  error: "",
  revision: -1,
  epoch: "",
  instanceRevision: -1,
  settings: defaultSharedSettings(),
  stored: {},
};
const sharedSettingsListeners = new Set<any>();
export function subscribeSharedSettings(listener: any) {
  sharedSettingsListeners.add(listener);
  return () => sharedSettingsListeners.delete(listener);
}
export function notifySharedSettings(change: any = {}) {
  for (const listener of sharedSettingsListeners) listener(change);
}
export function sharedSettingsWritable(currentSession: any) {
  return sharedSettingsState.ready && !sharedSettingsState.saving && currentSession && !currentSession.readOnly;
}
