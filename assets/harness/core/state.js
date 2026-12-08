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
// 传输层在线（浏览器 <-> Harness WS/网络在线），独立于主面板当前所选后端的服务可用状态；
// 初始为 null，表示尚未由连接层接管（兼容仅直接设置 connected 的独立单元测试）。
export let transportConnected = null;
export function setTransportConnected(value) { return transportConnected = value == null ? null : !!value; }
export function setBusy(value) { return busy = value; }
export let nativeConnectionVersion = 0;
export function setNativeConnectionVersion(value) { return nativeConnectionVersion = value; }
export let pageLeaving = false;
export function setPageLeaving(value) { return pageLeaving = value; }
export let stopping = false;
export function setStopping(value) { return stopping = value; }
