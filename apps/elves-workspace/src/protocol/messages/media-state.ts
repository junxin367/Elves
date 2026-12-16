// 消息媒体的底层状态部分（原样迁移自 features/messages/media-state.js 非视图状态部分）。

import { getMainConversationPane } from "../core/pane-registry";

export const messageImageMediaReads = new WeakMap<any, any>(),
  messageImageRefreshes = new Map<any, any>();
export function abortMessageImageRefreshes({ pane = null, mainOnly = false }: any = {}) {
  const mainPane = mainOnly ? getMainConversationPane() : null;
  for (const [key, request] of [...messageImageRefreshes.entries()]) {
    const matches = pane ? request.pane === pane : mainOnly ? !request.pane || request.pane === mainPane : true;
    if (!matches) continue;
    request.controller?.abort?.();
    messageImageRefreshes.delete(key);
  }
}
export let messageImageReadSequence = 0;
export function setMessageImageReadSequence(value: any) {
  return (messageImageReadSequence = value);
}
export let markdownRenderVersion = 0;
export function setMarkdownRenderVersion(value: any) {
  return (markdownRenderVersion = value);
}
export function matchesRenderedMessageItem(entry: any, renderedItemId: any, turnId: any, messageKey: any) {
  return entry?.id === renderedItemId && messageKey === `${turnId}:${entry?.id}`;
}
