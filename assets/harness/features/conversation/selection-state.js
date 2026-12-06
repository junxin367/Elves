// 会话选择状态：读取版本与失败标记、关联会话返回、自动新建抑制，以及地址栏同步与欢迎页节点。

import { element } from "../../ui/dom.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { sidebar } from "../../core/state.js";
import { isAntigravity, isClaude, normalizeRelatedView } from "../session/capabilities.js";
import {
  conversationHistoryKey, conversationHistoryPosition, relatedExitTransition, relatedHistoryKey,
  relatedSessionView
} from "../session/related-state.js";

export let selectionController = null;
export function setSelectionController(value) { return selectionController = value; }
export let suppressAutomaticNewChat = false;
export function setSuppressAutomaticNewChat(value) { return suppressAutomaticNewChat = value; }
export let relatedReturnTranscript = null;
export function setRelatedReturnTranscript(value) { return relatedReturnTranscript = value; }
export let relatedSelectionVersion = 0;
export function setRelatedSelectionVersion(value) { return relatedSelectionVersion = value; }
export function selectedThreadProjectId() {
  const { selectedId } = readMainSessionState();
  if (!selectedId || !sidebar) return "";
  const projects = sidebar.projects || [];
  const summary = [...(sidebar.recent || []), ...(sidebar.pinnedThreads || [])]
    .find(item => item.id === selectedId);
  const projectId = summary?.projectId !== undefined ? summary.projectId
    : projects.find(project => project.threads?.some(item => item.id === selectedId))?.id;
  return projects.some(project => project.id === projectId) ? projectId : "";
}
export function syncThreadHash(id, { replace = false } = {}) {
  if (relatedExitTransition && id === readMainSessionState().selectedId) return;
  const hash = new URLSearchParams(location.hash.slice(1));
  const previousId = hash.get("thread");
  hash.set("thread", id);
  const state = { ...(history.state || {}) };
  state[conversationHistoryKey] = conversationHistoryPosition(state) + (previousId !== id && !replace ? 1 : 0);
  if (relatedSessionView?.threadId === id) {
    const nextView = normalizeRelatedView(relatedSessionView, id);
    // 同历史条目 replaceState 写回时，若该条目此前因 H3 嵌套工具路由被跨断点/被动清理而显式失效 returnToParent，
    // 不得由 2s 轮询 reloadThread 重新复活 returnToParent: true，避免后续点击返回退回 H2 造成 relatedBackPending 永久死锁。
    const existingHistoryView = previousId === id ? history.state?.[relatedHistoryKey] : null;
    if (nextView && existingHistoryView?.threadId === id && existingHistoryView.returnToParent !== true) {
      delete nextView.returnToParent;
    }
    state[relatedHistoryKey] = nextView;
  } else delete state[relatedHistoryKey];
  // 只在新会话条目中清除旧工具与子智能体列表路由，保留此前工具页的历史条目。
  if (previousId !== id) {
    delete state.codexElvesTools;
    delete state.codexElvesFiles;
    delete state.elvesTaskView;
    delete state.elvesSubagentsView;
  }
  const url = `${location.pathname}${location.search}#${hash}`;
  if (!replace && previousId !== id) history.pushState(state, "", url);
  else history.replaceState(state, "", url);
}
export function syncNewChatHash() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (!hash.has("thread")) return;
  hash.delete("thread");
  const state = { ...(history.state || {}) };
  state[conversationHistoryKey] = conversationHistoryPosition(state) + 1;
  delete state[relatedHistoryKey]; delete state.codexElvesTools; delete state.elvesSubagentsView;
  // 新建会话是独立历史条目，工具页返回时不能再命中上一条会话。
  history.pushState(state, "", `${location.pathname}${location.search}${hash.size ? `#${hash}` : ""}`);
}
export function welcomeNode() {
  const node = element("div", "welcome");
  // 用户要求说明所选实例的职责，不引用默认 WSL 名称，避免与当前选择的实例不一致。
  const claude = isClaude(), antigravity = isAntigravity();
  node.append(element("h1", "", claude ? "开始 Claude 会话" : antigravity ? "开始 Antigravity 会话" : "继续本机的工作"),
    element("p", "", claude || antigravity ? "选择项目，输入消息开始工作。" : "选择左侧会话，发送会话。"),
    element("small", "", claude
      ? "消息、工具和上下文由所选 Claude 实例处理。"
      : antigravity
        ? "消息、工具和上下文经官方 ACP 协议由所选 Antigravity 实例处理。"
        : "消息、审批和执行状态与 Codex 桌面共享。"));
  return node;
}
