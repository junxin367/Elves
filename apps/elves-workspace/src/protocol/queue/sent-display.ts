// 已发送消息的展示接替：发送回执确认后在正文中展示，并按原生消息身份去重接替。

import { dispatchToSubscribedPanes, readMainSessionState } from "../core/pane-registry";
import { session } from "../core/state";
import { stagedImageUrl } from "../../../../../assets/harness/local-inputs.js";
import { visibleQueueMessageKey } from "../conversation/session-model";
import { queueMessageDisplayPrompt, queueMessageQuotes } from "./state";
import { normalizeQuoteInput } from "../../../../../assets/harness/features/quotes/model.js";
import { privateInputScope } from "../session/capabilities";

function extractPositiveSentAtMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export const sentMessageDisplays = new Map<any, any>();
export const retiredSendPayloads = new WeakSet<any>();
export function rememberSendDisplay(payload?: any): any {
  // 用户要求发送和引导成功后才进入正文；这里只保存原输入，不据此展示、确认送达或重发。
  // 阶段 0.6-4：前端不再用轮次数、index、previousTurnId 推算位置，只按后端给出的 turnId 与第 2.2 节两种规则落位。
  if (!payload?.threadId || !payload.clientUserMessageId || !session || retiredSendPayloads.has(payload)) return null;
  const key: any = JSON.stringify([payload.threadId, payload.clientUserMessageId]);
  const existing: any = sentMessageDisplays.get(key);
  if (existing?.scope === privateInputScope(session)) return existing;
  const record: any = {
    payload,
    threadId: payload.threadId,
    clientId: payload.clientUserMessageId,
    scope: privateInputScope(session),
    confirmed: false,
  };
  sentMessageDisplays.set(key, record);
  // 与会话展示缓存一样保留最近 32 个会话；同一会话已显示的成功消息不按条数淘汰。
  const ids: any = [...new Set<any>([...sentMessageDisplays.values()].map((value: any) => value.threadId))];
  for (const id of ids.filter((id: any) => id !== readMainSessionState().selectedId && id !== payload.threadId).slice(0, Math.max(0, ids.length - 32)))
    clearSentMessageDisplays(id);
  return record;
}
export function clearReturnedSentMessageDisplays(id?: any, identities?: readonly string[]): number {
  if (!id || !Array.isArray(identities) || identities.length === 0) return 0;
  const idSet = new Set(identities.filter((entry): entry is string => typeof entry === "string" && entry.length > 0));
  if (idSet.size === 0) return 0;
  let removed = 0;
  for (const [key, record] of sentMessageDisplays) {
    if (record.threadId !== id) continue;
    const isUnpromoted = record.item?.pendingSteering === true || !record.nativeItem || record.nativeItem?.pendingSteering === true;
    if (!isUnpromoted) continue;
    const recIds = [record.clientId, record.messageId, ...sentMessageIdentities(record.item)];
    if (recIds.some((identity: any) => typeof identity === "string" && idSet.has(identity))) {
      sentMessageDisplays.delete(key);
      removed += 1;
    }
  }
  return removed;
}
export function clearSentMessageDisplays(id?: any, { retire = false, keepClientId = null }: any = {}): any {
  for (const [key, record] of sentMessageDisplays)
    if (record.threadId === id && (!keepClientId || record.clientId !== keepClientId)) {
      // 显式历史回退使旧派发失效；迟到成功回执不能重新创建该输入的成功展示，弱引用不额外保留正文。
      // 本页编辑确认后若对应的 remote/threadReverted 回声晚到，经 keepClientId 保留刚确认的新消息气泡。
      if (retire) retiredSendPayloads.add(record.payload);
      sentMessageDisplays.delete(key);
    }
}
export function settleSentMessageDisplays(id?: any): any {
  // 用户反馈切换会话后，旧消息只剩提问并被补到正文末尾或执行中轮次之前，看起来时序错乱、回复丢失。
  // 进入新视图时，此前已被原生正文接替的成功记录改以本次读取的历史为准：所在轮次已加载时照常留在原位，
  // 位于未加载的更早历史时不再按旧窗口位置补插。仍未见原生正文的成功投影不受影响，继续遵守
  // “空队列、迟到快照或历史暂未同步时不消失”。须与 selectThread 清空轮次处及 withSentMessageDisplays 一并核对。
  for (const record of sentMessageDisplays.values()) if (record.threadId === id && record.nativeItem) record.settled = true;
}
// 用户要求：对齐线上效果，协议规则以旧模块为准；导出 sentMessageIdentities 供 receiptStore 委托复用同一份稳定身份识别规则。
export function sentMessageIdentities(item?: any): any {
  return [
    item?.clientId,
    item?.clientUserMessageId,
    item?.serverClientUserMessageId,
    item?.submissionOptions?.clientUserMessageId,
    item?.restoreMessage?.clientUserMessageId,
    item?.restoreMessage?.id,
    item?.id,
  ].filter((value: any) => typeof value === "string" && value);
}
export function sentMessageDisplayFor(item?: any, id: any = readMainSessionState().selectedId): any {
  const identities: any = sentMessageIdentities(item);
  return (
    [...sentMessageDisplays.values()].find(
      (record: any) =>
        record.threadId === id &&
        record.scope === privateInputScope(session) &&
        [record.clientId, record.messageId, ...sentMessageIdentities(record.item)].some((identity: any) => identities.includes(identity)),
    ) || null
  );
}
// 发送载荷转已确认的正文条目：直发、引导、编辑回执与队列受理证据共用；是否送达由调用方判断。
export function confirmedInputItem(payload?: any): any {
  // 用户要求历史消息编辑确认后原位展示已发送内容：若原消息带图片/文件/视频等非文本内容，
  // 在原生 userMessage 到达前随成功投影一并保留，避免确认瞬间附件闪烁消失。
  const preservedContent: any = Array.isArray(payload.preservedContent) ? payload.preservedContent : [];
  const fileAttachments: any = Array.isArray(payload.fileAttachments) && payload.fileAttachments.length ? payload.fileAttachments : null;
  const remoteImages: any = Array.isArray(payload.remoteImages) && payload.remoteImages.length ? payload.remoteImages : null;
  const remoteVideos: any = Array.isArray(payload.remoteVideos) && payload.remoteVideos.length ? payload.remoteVideos : null;
  const quotedReferences: any =
    Array.isArray(payload.quotes) && payload.quotes.length ? payload.quotes.map((entry: any) => normalizeQuoteInput(entry)).filter(Boolean) : null;
  const sentAtMs = extractPositiveSentAtMs(payload.sentAtMs);
  return {
    id: `remote-confirmed-input:${payload.clientUserMessageId}`,
    type: "userMessage",
    clientId: payload.clientUserMessageId,
    // 成功回执可展示正文，但该投影仍不能作为原生回执核对或已发送消息编辑的依据。
    remotePendingInput: true,
    remoteConfirmedInput: true,
    remoteDirectSend: true,
    ...(payload.pendingSteering === true ? { pendingSteering: true } : {}),
    ...(sentAtMs !== undefined ? { sentAtMs } : {}),
    ...(quotedReferences?.length ? { quotedReferences, quotePromptText: payload.prompt || "" } : {}),
    content: [
      ...(payload.prompt ? [{ type: "text", text: payload.prompt }] : []),
      ...preservedContent,
      // 用户要求可只发送本机文件/文件夹；成功回执到原生正文补齐前也应保留独立附件节点。
      ...(payload.files || []).map((file: any) => ({
        type: "mention",
        kind: file.kind,
        name: file.name,
        path: file.path || file.name,
      })),
      ...(payload.images || []).map((image: any) => ({
        type: "image",
        url: image.staged ? stagedImageUrl(image) : (image.dataUrl ?? image.url ?? image.src),
      })),
      ...(payload.skills || []).map((skill: any) => ({ type: "skill", name: skill.name, path: skill.path })),
    ],
    ...(fileAttachments ? { fileAttachments } : {}),
    ...(remoteImages ? { remoteImages } : {}),
    ...(remoteVideos ? { remoteVideos } : {}),
  };
}
// 排队消息转发送载荷：点击引导、引导回执恢复与队列快照接替共用同一份取值规则。
export function queuedMessageSendPayload(message?: any, threadId?: any): any {
  // Claude 已受理行没有 context，只带交给 CLI 的原生 content；把其中的内联图片换成可预览地址，避免只发图片的引导显示成空气泡。
  const inlineImages: any = (Array.isArray(message?.content) ? message.content : [])
    .filter((part: any) => part?.type === "image" && part.source?.type === "base64" && part.source.data)
    .map((part: any) => ({ url: `data:${part.source.media_type || "image/png"};base64,${part.source.data}` }));
  const images: any = message?.context?.imageAttachments?.length ? message.context.imageAttachments : message?.images?.length ? message.images : inlineImages;
  const remoteImages: any = message?.remoteImages?.length
    ? message.remoteImages
    : images
        .map((image: any) => {
          const url: any = image?.staged ? stagedImageUrl(image) : (image?.dataUrl ?? image?.url ?? image?.src);
          return url ? { ...image, url } : null;
        })
        .filter(Boolean);
  const sentAtMs = extractPositiveSentAtMs(message?.sentAtMs);
  return {
    threadId,
    clientUserMessageId: visibleQueueMessageKey(message) || message?.id,
    prompt: queueMessageDisplayPrompt(message),
    images,
    remoteImages,
    files: message?.context?.fileAttachments?.length ? message.context.fileAttachments : message?.files || [],
    skills: message?.context?.skills?.length ? message.context.skills : message?.skills || [],
    quotes: queueMessageQuotes(message),
    ...(sentAtMs !== undefined ? { sentAtMs } : {}),
    ...(message?.pendingSteering === true ? { pendingSteering: true } : {}),
  };
}
// 排队消息的已确认正文条目；没有任何可展示内容时返回 null，调用方不得据此隐藏排队行。
export function queuedMessageConfirmedItem(message?: any, threadId?: any): any {
  const item: any = confirmedInputItem(queuedMessageSendPayload(message, threadId));
  return item.content.length || item.quotedReferences?.length ? item : null;
}
export function confirmSendDisplay(payload?: any, result?: any, { steering = false }: any = {}): any {
  const resultThreadId: any = result?.threadId ?? result?.conversationId;
  if (
    !payload?.threadId ||
    (resultThreadId && resultThreadId !== payload.threadId) ||
    (!steering && result?.clientUserMessageId && result.clientUserMessageId !== payload.clientUserMessageId) ||
    result?.ok === false ||
    result?.outcomeUnknown === true ||
    (!steering &&
      result?.deliveryState !== "accepted" &&
      result?.result?.status !== "sent" &&
      !(
        result?.ok === true &&
        result.queued !== true &&
        result.deliveryState !== "queued" &&
        (result.queued === false || !Array.isArray(result.queuedMessages)) &&
        !result.queueSyncPending
      ))
  )
    return false;
  const record: any = rememberSendDisplay(payload);
  if (!record) return false;
  const changed = !record.confirmed;
  record.confirmed = true;
  if (changed) {
    let order: any = 0;
    for (const value of sentMessageDisplays.values()) order = Math.max(order, value.confirmationOrder || 0);
    record.confirmationOrder = order + 1;
  }
  record.turnId ||= result?.turnId || result?.result?.turnId || null;
  record.messageId ||= result?.messageId || null;
  const sentAtMs = extractPositiveSentAtMs(result?.sentAtMs ?? result?.result?.sentAtMs ?? payload?.sentAtMs);
  const pendingSteering = result?.pendingSteering === true || result?.result?.pendingSteering === true || payload?.pendingSteering === true;
  if (!record.item) {
    record.item = {
      ...confirmedInputItem(payload),
      // 若后端按双层引导模型返回待生效态（pendingSteering），临时投影同步带上该标记与 sentAtMs，
      // 避免 HTTP 回执早于 SSE item/updated 到达时气泡闪烁跳位或缺失发送时间（阶段 0.6 第 2.2 节、P10）。
      ...(pendingSteering ? { pendingSteering: true } : {}),
      ...(sentAtMs !== undefined ? { sentAtMs } : {}),
    };
  } else {
    const needPatchPending = pendingSteering && record.item.pendingSteering !== true;
    const needPatchSentAt = sentAtMs !== undefined && extractPositiveSentAtMs(record.item.sentAtMs) === undefined;
    if (needPatchPending || needPatchSentAt) {
      record.item = {
        ...record.item,
        ...(needPatchPending ? { pendingSteering: true } : {}),
        ...(needPatchSentAt ? { sentAtMs } : {}),
      };
    }
  }
  return changed;
}
export function confirmedSendDisplayFor(message?: any, id: any = readMainSessionState().selectedId): any {
  const record: any = sentMessageDisplayFor(message, id);
  return record?.confirmed ? record : null;
}
export function reconcileSentMessageDisplays(id?: any, messages?: any): any {
  if (!Array.isArray(messages)) return false;
  let changed: any = false;
  for (const message of messages) {
    const record: any = sentMessageDisplayFor(message, id) || rememberSendDisplay(queuedMessageSendPayload(message, id));
    if (record && message.remoteDeliveryState === "accepted")
      changed =
        confirmSendDisplay(record.payload, {
          threadId: id,
          turnId: message.turnId ?? null,
          messageId: message.id,
          deliveryState: "accepted",
          ...(extractPositiveSentAtMs(message.sentAtMs) !== undefined ? { sentAtMs: message.sentAtMs } : {}),
          ...(message.pendingSteering === true ? { pendingSteering: true } : {}),
        }) || changed;
  }
  return changed;
}
export function reconcileConfirmedInputOrder(turn?: any, orderedItems?: any, threadId: any = readMainSessionState().selectedId): any {
  if (!turn || !Array.isArray(turn.items) || !Array.isArray(orderedItems)) return false;
  let changed: any = false;
  // 从后向前归位，确保连续多条引导使用的后续锚点已经处于原生位置。
  for (let index: any = orderedItems.length - 1; index >= 0; index--) {
    const nativeItem: any = orderedItems[index];
    // 用户要求参考 Codex App 按原生位置接替引导；仅身份匹配的已确认输入可移动，成功标记本身不是排序依据。
    if (nativeItem?.type !== "userMessage" || typeof nativeItem.id !== "string" || !sentMessageDisplayFor(nativeItem, threadId)?.confirmed) continue;
    const currentIndex: any = turn.items.findIndex((item: any) => item.id === nativeItem.id);
    if (currentIndex < 0) continue;
    let nextId: any = null;
    for (let next: any = index + 1; next < orderedItems.length; next++) {
      const id: any = orderedItems[next]?.id;
      if (typeof id === "string" && turn.items.some((item: any) => item.id === id)) {
        nextId = id;
        break;
      }
    }
    // 没有后续原生锚点时不猜测位置；跨页缺项和普通实时消息仍由原合并规则处理。
    if (!nextId) continue;
    const nextIndex: any = turn.items.findIndex((item: any) => item.id === nextId);
    if (currentIndex < nextIndex) continue;
    const [current] = turn.items.splice(currentIndex, 1);
    turn.items.splice(
      turn.items.findIndex((item: any) => item.id === nextId),
      0,
      current,
    );
    changed = true;
  }
  return changed;
}

export function isPartialTurnSummary(turn?: any): boolean {
  // 排除 Codex 执行中由 codex/steering.rs 合成的占位轮（itemsPageComplete === false）：连单页原生条目都未加载，不得当成已加载尾页的分页空洞。
  if (!turn || turn.itemsPageComplete === false) return false;
  return turn.itemsComplete === false || turn.itemsView === "summary" || turn.itemsView === "notLoaded";
}

export function withSentMessageDisplays(
  source: any = [...readMainSessionState().turns.values()],
  targetThreadId: any = readMainSessionState().selectedId,
  { knownTurnIds, hasOlder = false }: any = {},
): any {
  if (!targetThreadId || !session) return source;
  // 用户要求（AGY-010，2026-12-06）：持续上翻后返回底部，不能出现一批只有提问、没有 AI 回复的旧消息。
  // 后端给出权威全量轮次顺序（AGY、Claude）时，已被原生正文接替的发送副本只负责“原生尚未同步”的桥接；
  // 它所属的原生轮次若在权威顺序里、只是没在当前历史窗口内（例如最新页刷新按连续后缀把空洞前的旧轮次移出窗口），
  // 就不再单独补回提问，上翻重新加载该轮次时再整轮显示。没有权威顺序（Codex）、窗口里没有任何已知轮次（迟到空快照）、
  // 或原生正文尚未到达时仍保持桥接，继续遵守“已确认的消息不因空快照或历史暂未同步而消失”。
  const mainState: any = readMainSessionState();
  const authoritativeOrder: any = Array.isArray(knownTurnIds)
    ? knownTurnIds
    : targetThreadId === mainState.selectedId && Array.isArray(mainState.claudeHistoryOrder)
      ? mainState.claudeHistoryOrder
      : null;
  const knownTurnIdSet: any = authoritativeOrder ? new Set<any>(authoritativeOrder) : null;
  const windowIsKnown: any = Boolean(knownTurnIdSet) && source.some((turn: any) => knownTurnIdSet.has(turn.id));
  const nativeIds = new Set<any>(
    source.flatMap((turn: any) =>
      (turn.items || []).filter((item: any) => item.type === "userMessage" && !item.remotePendingInput).flatMap(sentMessageIdentities),
    ),
  );
  // 重进缓存时先恢复成功身份；真实消息即使在另一轮到达，也应优先接替旧成功投影。
  for (const turn of source)
    for (const item of turn.items || []) {
      if (!item.remoteConfirmedInput || item.type !== "userMessage") continue;
      const record: any =
        sentMessageDisplayFor(item, targetThreadId) ||
        rememberSendDisplay({
          threadId: targetThreadId,
          clientUserMessageId: item.clientId ?? item.clientUserMessageId ?? item.id,
        });
      if (record && !record.item) {
        record.item = item;
        record.confirmed = true;
        record.turnId = turn.id;
        // 缓存里的原生正文副本来自此前视图，同样以本次读取的历史为准；未见原生正文的成功投影仍需桥接显示。
        if (!item.remotePendingInput && item.pendingSteering !== true) record.settled = true;
      }
    }
  const displayed: any = source.map((turn: any) => ({
    ...turn,
    items: (turn.items || []).filter(
      (item: any) =>
        !item.remotePendingInput ||
        item.remoteCompactionInput ||
        (item.remoteConfirmedInput && !sentMessageIdentities(item).some((identity: any) => nativeIds.has(identity))),
    ),
  }));
  const byIdentity = new Map<any, any>();
  const indexRecord = (record: any) => {
    for (const identity of [record.clientId, record.messageId, ...sentMessageIdentities(record.item)]) if (identity) byIdentity.set(identity, record);
  };
  for (const record of sentMessageDisplays.values()) if (record.threadId === targetThreadId && record.scope === privateInputScope(session)) indexRecord(record);
  const received = new Set<any>();
  for (const turn of displayed) {
    for (let itemIndex = 0; itemIndex < turn.items.length; itemIndex += 1) {
      const item: any = turn.items[itemIndex];
      // 用户要求主会话和侧边会话的已发送输入只显示一次。remoteHistoryContext 是分页补回的真实消息，
      // 仅不能作为分页游标，仍须按原生身份接替成功副本；跳过会在最终回复后再次补插文字和附件。
      // 保留该标记，分页锚点继续由 history.js 的 mergeHistoryTurn 单独处理。
      if (item.type !== "userMessage" || !item.id || item.remoteCompactionInput || (item.remotePendingInput && !item.remoteConfirmedInput)) continue;
      let record: any = sentMessageIdentities(item)
        .map((identity: any) => byIdentity.get(identity))
        .find(Boolean);
      // 只保留本次发送/引导及缓存中已有成功标记的输入；原生显式退役的内部摘要继续按原规则清理。
      if (!record && item.remoteConfirmedInput)
        record = rememberSendDisplay({
          threadId: targetThreadId,
          clientUserMessageId: item.clientId ?? item.clientUserMessageId ?? item.id,
        });
      if (!record) continue;
      if (received.has(record)) {
        turn.items.splice(itemIndex, 1);
        itemIndex -= 1;
        continue;
      }
      received.add(record);
      record.confirmed = true;
      // 原生正文接替成功投影；保留其稳定身份，迟到/缺项快照不能让已显示消息消失。
      if (!item.remotePendingInput || !record.item) {
        const previous: any = record.item;
        const previousSentAtMs = extractPositiveSentAtMs(previous?.sentAtMs);
        const itemSentAtMs = extractPositiveSentAtMs(item?.sentAtMs);
        const { remoteConfirmedBridgeItem: _dropBridgeFlag, ...cleanNativeItem } = item;
        record.item =
          record.nativeItem === item
            ? record.item
            : {
                ...cleanNativeItem,
                remoteConfirmedInput: true,
                ...(itemSentAtMs === undefined && previousSentAtMs !== undefined ? { sentAtMs: previousSentAtMs } : {}),
                ...(previous?.content?.length && !item.content?.length ? { content: previous.content } : {}),
                ...(!item.remoteImages?.length && previous?.remoteImages?.length ? { remoteImages: previous.remoteImages } : {}),
                ...(!item.remoteVideos?.length && previous?.remoteVideos?.length ? { remoteVideos: previous.remoteVideos } : {}),
                ...(!Object.hasOwn(item, "fileAttachments") && previous?.fileAttachments?.length ? { fileAttachments: previous.fileAttachments } : {}),
                ...(!item.quotedReferences?.length && previous?.quotedReferences?.length
                  ? { quotedReferences: previous.quotedReferences, quotePromptText: previous.quotePromptText ?? "" }
                  : {}),
                ...(!item.quotes?.length && previous?.quotes?.length ? { quotes: previous.quotes } : {}),
                ...(!item.skills?.length && previous?.skills?.length ? { skills: previous.skills } : {}),
              };
        // 仅非待生效（已真正生效）的原生 userMessage 才记录为正式 nativeItem；待生效推送仍属于未生效阶段，允许后续核实退回排队区。
        if (item.pendingSteering !== true) {
          record.nativeItem = item;
          record.nativeTurnTerminal = turn.status !== "inProgress";
          if (typeof turn.turnSeq === "number" && Number.isInteger(turn.turnSeq)) record.nativeTurnSeq = turn.turnSeq;
        }
        turn.items[itemIndex] = record.item;
      }
      indexRecord(record);
      record.turnId = turn.id;
    }
  }
  const firstSourceSeq = typeof source[0]?.turnSeq === "number" && Number.isInteger(source[0].turnSeq) ? source[0].turnSeq : null;
  for (const record of [...sentMessageDisplays.values()].sort(
    (left?: any, right?: any) => (left.confirmationOrder ?? Infinity) - (right.confirmationOrder ?? Infinity),
  )) {
    if (!record.confirmed || !record.item || received.has(record) || record.threadId !== targetThreadId || record.scope !== privateInputScope(session))
      continue;
    let turn: any = displayed.find((turn: any) => turn.id === record.turnId);
    // 用户要求（UI-046 / 阶段 3.8-4）：单轮未完整分页摘要（如 Codex >40 步截断为首尾 40 条）存在中间分页空洞；
    // 已被原生正式消息接替（record.nativeItem 存在或 settled=true）且非 pendingSteering 的中间引导不再尾插到 final_answer 下方；
    // 未见原生正文的在途新确认输入（!record.nativeItem && !record.settled）仍继续桥接可见，不削弱防消失保护。
    if (turn && isPartialTurnSummary(turn) && (Boolean(record.nativeItem) || record.settled === true) && record.item?.pendingSteering !== true) {
      // 同步回写该终态截断轮的终态标记与 turnSeq，防止断网错过实时 turn/completed 后继续跨轮滑出窗口时旧引导重新沉底。
      if (turn.status !== "inProgress") record.nativeTurnTerminal = true;
      if (typeof turn.turnSeq === "number" && Number.isInteger(turn.turnSeq)) record.nativeTurnSeq = turn.turnSeq;
      continue;
    }
    // 此前视图已接替的记录只在所在轮次已加载时补回缺项；轮次属于未加载的更早历史时不再按旧位置补插，
    // 避免切换会话后旧消息出现在正文末尾或执行中轮次之前。本视图内接替或刚确认的消息仍按下方原规则保持可见。
    if (!turn && record.settled) continue;
    // 原生正文已接替、所属轮次在权威顺序里却不在当前窗口：属于窗口退出，不是原生未同步，不补插孤立提问。
    if (!turn && record.nativeItem && windowIsKnown && knownTurnIdSet.has(record.turnId)) continue;
    // 无全量 knownTurnIds 的分页后端（如 Codex）：当记录已被真实已完结原生轮次接替、当前为非空局部尾窗口（hasOlder=true）
    // 且所属轮次已滑出窗口上方时，不再补回孤立提问；仍在执行中的新轮（nativeTurnTerminal !== true）保持桥接不消失。
    const rolledOutBySeq = typeof record.nativeTurnSeq === "number" && firstSourceSeq !== null && record.nativeTurnSeq < firstSourceSeq;
    if (
      !turn &&
      record.nativeItem &&
      record.item?.pendingSteering !== true &&
      hasOlder === true &&
      source.length > 0 &&
      typeof record.turnId === "string" &&
      record.turnId.length > 0 &&
      !record.turnId.startsWith("remote-confirmed-turn:") &&
      (rolledOutBySeq || record.nativeTurnTerminal === true)
    ) {
      continue;
    }
    if (!turn) {
      // 阶段 0.6 第 2.2 节：所属轮次不在列表里，一律作为新的一轮放到列表最后（不再按轮次数/index/previousTurnId/nextTurnId 推算位置）。
      // OPT-052（MUST-1）：标注 remoteConfirmedTurn 供重对账幂等清洗识别纯合成桥接轮，避免 knownTurnIds / hasOlder 更新后被误判为当前窗口已接收消息。
      turn = { id: record.turnId || `remote-confirmed-turn:${record.clientId}`, status: "completed", remoteConfirmedTurn: true, items: [] };
      displayed.push(turn);
    }
    // OPT-052（MUST-R2-2）：主动补插进真实轮或合成轮的桥接项统一标注 remoteConfirmedBridgeItem 并同步更新沙箱内 record.item 引用，
    // 确保 receiptStore::displayedItemSet.has(entry.item) 严格 === 命中不丢 preservedClientMessageIds，且重对账可幂等剥离。
    const bridgedItem = record.item.remoteConfirmedBridgeItem === true ? record.item : { ...record.item, remoteConfirmedBridgeItem: true };
    record.item = bridgedItem;
    // 阶段 0.6 第 2.2 节：所属轮次在列表里——待生效放这一轮最底部；首条提问放这一轮最前；其余正式输入放正式条目末尾、待生效引导之前。
    if (bridgedItem?.pendingSteering === true) {
      turn.items.push(bridgedItem);
    } else {
      const hasFormalUserMessage = turn.items.some((item: any) => item?.type === "userMessage" && item?.pendingSteering !== true);
      if (!hasFormalUserMessage && bridgedItem?.type === "userMessage") {
        turn.items.unshift(bridgedItem);
      } else {
        let insertAt = turn.items.length;
        while (insertAt > 0 && turn.items[insertAt - 1]?.pendingSteering === true) insertAt -= 1;
        turn.items.splice(insertAt, 0, bridgedItem);
      }
    }
  }
  return displayed;
}
export function finishSendDisplay(record?: any, failed: any = false): any {
  if (!record) return;
  const key: any = JSON.stringify([record.threadId, record.clientId]);
  if (sentMessageDisplays.get(key) !== record) return;
  if (failed && !record.confirmed) sentMessageDisplays.delete(key);
  if (record.scope === privateInputScope(session)) {
    const packet: any = { kind: "sentDisplayFinished" };
    dispatchToSubscribedPanes(record.threadId, (pane: any) => pane.handleBusEvent?.(packet), {
      includeMain: true,
      eventName: "sentDisplay.finished",
    });
  }
}
