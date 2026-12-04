// 跨领域共享的应用级运行状态。
// 主会话面板持有的字段（selectedId / thread / turns / creating / selectionVersion / selectionToken 等）
// 唯一归主面板实例（ConversationPane）持有，其余模块通过 core/pane-registry.js 的 readMainSessionState() 只读访问。

import { $ } from "../ui/dom.js";

export const app = $("#app");
export let session = null, sidebar = null;
export function setSession(value) { return session = value; }
export function setSidebar(value) { return sidebar = value; }
export let connected = false, busy = false;
export function setConnected(value) { return connected = value; }
export function setBusy(value) { return busy = value; }
export let nativeConnectionVersion = 0;
export function setNativeConnectionVersion(value) { return nativeConnectionVersion = value; }
export let pageLeaving = false;
export function setPageLeaving(value) { return pageLeaving = value; }
export let stopping = false;
export function setStopping(value) { return stopping = value; }
