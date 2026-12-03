// 主会话面板到核心只读投影的单向同步桥：
// 生产中 shell.js 挂载主会话面板实例（createSessionPanel({ mode: "main", syncMainGlobals: true })）后，
// core/state.js 中的 selectedId / thread / turns / selectionVersion / selectionToken / creating
// 仅由主面板经 syncMainSessionGlobals 单向投影供其余模块只读消费；任何功能模块均不得直接调用底层 setter。

import { getMainConversationPane } from "./pane-registry.js";
import {
  selectionToken, selectionVersion, setCreating, setSelectedId, setSelectionToken,
  setSelectionVersion, setThread, setTurns, turns
} from "./state.js";
import { randomId } from "./util.js";

export function syncMainSessionGlobals(panelState) {
  if (!panelState || typeof panelState !== "object") return;
  const nextId = typeof panelState.threadId === "string" && panelState.threadId ? panelState.threadId : null;
  setSelectedId(nextId);
  setCreating(panelState.creating === true);
  setThread(panelState.thread ?? null);
  if (panelState.turns instanceof Map && turns !== panelState.turns) setTurns(panelState.turns);
  if (Number.isInteger(panelState.bindingEpoch)) setSelectionVersion(panelState.bindingEpoch);
  if (typeof panelState.bindingToken === "string" && panelState.bindingToken) setSelectionToken(panelState.bindingToken);
}

export function rebindMainSession({
  threadId = null,
  creating = false,
  initialThread = null,
  relatedView = null,
  resetView = true
} = {}) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane && typeof mainPane.rebind === "function") {
    return mainPane.rebind({ threadId, creating, initialThread, relatedView, resetView });
  }
  const nextEpoch = typeof setSelectionVersion === "function" ? setSelectionVersion(selectionVersion + 1) : 0;
  const nextToken = typeof setSelectionToken === "function" && typeof randomId === "function"
    ? setSelectionToken(randomId()) : "";
  const normalizedId = typeof threadId === "string" && threadId ? threadId : null;
  if (typeof setSelectedId === "function") setSelectedId(normalizedId);
  if (typeof setCreating === "function") setCreating(creating === true);
  if (typeof setThread === "function") setThread(initialThread ?? null);
  if (resetView && typeof turns !== "undefined" && turns instanceof Map) turns.clear();
  return { bindingEpoch: nextEpoch, bindingToken: nextToken, threadId: normalizedId || "" };
}

export function bumpMainSessionBinding({ resetToken = true } = {}) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane && typeof mainPane.bumpBinding === "function") {
    return mainPane.bumpBinding({ resetToken });
  }
  const nextEpoch = typeof setSelectionVersion === "function" ? setSelectionVersion(selectionVersion + 1) : 0;
  const nextToken = resetToken && typeof setSelectionToken === "function" && typeof randomId === "function"
    ? setSelectionToken(randomId()) : (typeof selectionToken === "string" ? selectionToken : "");
  return { bindingEpoch: nextEpoch, bindingToken: nextToken };
}

export function updateMainSessionThread(nextThread) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane && typeof mainPane.setThread === "function") {
    return mainPane.setThread(nextThread ?? null);
  }
  return setThread(nextThread ?? null);
}

export function replaceMainSessionTurns(nextTurns) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane && typeof mainPane.setTurns === "function") {
    return mainPane.setTurns(nextTurns);
  }
  return setTurns(nextTurns);
}

export function clearMainSessionBinding({ keepVersion = false, resetToken = false } = {}) {
  const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (mainPane && typeof mainPane.clearBinding === "function") {
    return mainPane.clearBinding({ keepVersion, resetToken });
  }
  if (!keepVersion && typeof setSelectionVersion === "function") setSelectionVersion(selectionVersion + 1);
  if (resetToken && typeof setSelectionToken === "function" && typeof randomId === "function") setSelectionToken(randomId());
  if (typeof setSelectedId === "function") setSelectedId(null);
  if (typeof setCreating === "function") setCreating(false);
  if (typeof setThread === "function") setThread(null);
  if (typeof turns !== "undefined" && turns instanceof Map) turns.clear();
  return {
    bindingEpoch: typeof selectionVersion === "number" ? selectionVersion : 0,
    bindingToken: typeof selectionToken === "string" ? selectionToken : "",
    threadId: ""
  };
}
