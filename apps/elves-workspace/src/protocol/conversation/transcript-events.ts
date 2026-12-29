// 会话正文事件：Claude 事件与压缩完成等正文事件的合并与刷新，以及历史条目与远程图片投影的合并。

import { getMainConversationPane, readMainSessionState } from "../core/pane-registry";
import { completedItem, storedTranscriptEventTypes, transcriptEventTypes } from "./history-state";
import { messageImageMediaReads } from "../messages/media-state";

// 后台任务的原生续跑由所属适配器确认；旧 Claude 原始通知不是续跑凭证，两者只随所属轮次恢复。
export { storedTranscriptEventTypes, transcriptEventTypes };
export function replaceTranscriptEvents(
  entries?: any,
  readVersion: any = null,
  { targetMap = readMainSessionState().transcriptEvents, versionsMap = readMainSessionState().itemVersions }: any = {},
): any {
  if (!targetMap || Object.isFrozen(targetMap)) return;
  // 用户要求切回/刷新不丢压缩记录；读取开始后收到的事件比这次快照新，不能被空列表清掉。
  const live: any = Number.isFinite(readVersion)
    ? [...targetMap.entries()].filter(([key]: any) => (versionsMap?.get(key) || 0) > readVersion).map(([, entry]: any) => entry)
    : [];
  const retained = new Map<any, any>(targetMap);
  targetMap.clear();
  for (const entry of entries || []) {
    const item: any = entry?.item;
    if (
      typeof entry?.turnId !== "string" ||
      typeof item?.id !== "string" ||
      !transcriptEventTypes.has(item.type) ||
      item.type === "claudeTaskNotification" ||
      item.type === "backgroundTaskContinuation"
    )
      continue;
    const key = `${entry.turnId}:${item.id}`;
    targetMap.set(key, {
      turnId: entry.turnId,
      // 切换会话已清空映射；这里只升级新快照中仍存在的同一条目，不复活已回退的压缩。
      item:
        (item.type === "contextCompaction" || item.type === "goalCompleted") && retained.has(key) ? mergeItemProjection(retained.get(key).item, item) : item,
      beforeItemId: typeof entry.beforeItemId === "string" ? entry.beforeItemId : null,
    });
  }
  mergeTranscriptEvents(live, targetMap);
}
export function mergeTranscriptEventEntry(targetMap?: any, entry?: any): any {
  const item: any = entry?.item;
  if (
    !targetMap ||
    typeof entry?.turnId !== "string" ||
    typeof item?.id !== "string" ||
    !transcriptEventTypes.has(item.type) ||
    item.type === "claudeTaskNotification" ||
    item.type === "backgroundTaskContinuation"
  )
    return false;
  const key = `${entry.turnId}:${item.id}`,
    previous: any = targetMap.get(key);
  // 已收到的完成证据不能被迟到的进行中历史覆盖；失败和中断状态也随完成记录一起保留。
  const merged: any = item.type === "contextCompaction" || item.type === "goalCompleted" ? mergeItemProjection(previous?.item, item) : item;
  targetMap.set(key, {
    turnId: entry.turnId,
    item: merged,
    beforeItemId: typeof entry.beforeItemId === "string" ? entry.beforeItemId : (previous?.beforeItemId ?? null),
  });
  return true;
}
export function mergeTranscriptEvents(entries?: any, targetMap: any = readMainSessionState().transcriptEvents): any {
  if (!targetMap || Object.isFrozen(targetMap)) return;
  for (const entry of entries || []) mergeTranscriptEventEntry(targetMap, entry);
}
export function compactionAfterTurn(item?: any, items?: any, index?: any): any {
  // 用户要求（2026-12-24 统一压缩位置规则）：
  // 1. 位置仅由触发/启动时刻的轮次闭合锚点决定，压缩中（inProgress/running）、未知（unknown）与终态（completed/failed/interrupted）
  //    全程共享同一槽位，彻底废除 completedItem(item) 终态跳动条件；
  // 2. 带有显式 compactionAnchor 时，三端统一按 afterTurn === true 且锚点后无新增实质正文/工具项判定；
  // 3. 缺少显式锚点的历史冷读：Claude 保留 compact_boundary 原生顺序（false），其余实例的手动压缩（仅在轮间或排队至轮末启动）
  //    只要其后无新的普通 userMessage 即归入轮末闭合区（afterTurnEvents）。
  if (item?.type !== "contextCompaction") return false;
  if (Number.isSafeInteger(item.nativeCheckpointStep) || (typeof item.beforeItemId === "string" && item.beforeItemId.length > 0)) {
    return false;
  }
  const hasBodyAfter = (fromIdx: number): boolean =>
    items.slice(fromIdx + 1).some((candidate: any) => !transcriptEventTypes.has(candidate.type) && !candidate.remoteHistoryContext);
  const anchor: any = item.compactionAnchor;
  if (anchor && typeof anchor === "object") {
    if (anchor.afterTurn !== true) return false;
    if (typeof anchor.afterItemId === "string" && anchor.afterItemId.length > 0) {
      const after: any = items.findIndex((candidate: any) => candidate.id === anchor.afterItemId);
      if (after >= 0) return !hasBodyAfter(after);
      if (item.backend === "claude") return false;
    }
    return Number.isInteger(index) && index >= 0 ? !hasBodyAfter(index) : !hasBodyAfter(-1);
  }
  if (item.backend === "claude") return false;
  return (
    item.source === "manual" &&
    !items.some(
      (candidate?: any, candidateIndex?: any) =>
        candidateIndex > index && candidate.type === "userMessage" && !candidate.remoteCompactionInput && !candidate.remoteHistoryContext,
    )
  );
}
export function enrichTurnTranscriptEvents(turn?: any, eventsMap: any = readMainSessionState().transcriptEvents): any {
  const items: any = [...(turn.items || [])];
  const turnStatus: any = typeof turn.status === "string" ? turn.status : turn.status?.type;
  // 切回时可能只读到压缩开始记录；终态轮次不能继续显示压缩中，已有条目完成证据仍优先。
  const settledItems = (values: any) =>
    values.map((item: any) =>
      item.type === "contextCompaction" &&
      !item.remoteCompactionLifecycle &&
      !completedItem(item) &&
      ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(turnStatus)
        ? { ...item, completed: true, status: turnStatus }
        : item,
    );
  const pending: any = [];
  let initialCompaction: any = null;
  const isAfterPostTurnCompaction = (list: readonly any[], index: number): boolean =>
    index > 0 && list.slice(0, index).some((candidate: any, candidateIndex: number) => compactionAfterTurn(candidate, list, candidateIndex));
  const events: any = [...(eventsMap?.values?.() || [])].filter((entry: any) => entry.turnId === turn.id);
  const eventIds = new Set<any>(events.map((entry: any) => entry.item.id));
  for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
    const item = items[itemIndex];
    // 位于轮末 afterTurn 压缩之后的无 beforeItemId modelChanged 属于空闲期压缩后续接事件（三端统一），不得重排至 userMessage 之前。
    if (item.type === "modelChanged" && !eventIds.has(item.id) && (item.beforeItemId || !isAfterPostTurnCompaction(items, itemIndex))) {
      events.push({ item, beforeItemId: item.beforeItemId || null });
    }
  }
  const beforeInput = () => {
    let index: any = items.findIndex((item: any) => item.type === "userMessage");
    if (index < 0) index = items.findIndex((item: any) => !["modelChanged", "modelRerouted"].includes(item.type));
    return index < 0 ? items.length : index;
  };
  for (const entry of events) {
    if (!initialCompaction && entry.item.type === "contextCompaction" && entry.item.source !== "manual") initialCompaction = entry;
    const existing: any = items.findIndex((item: any) => item.id === entry.item.id);
    if (existing >= 0) {
      const item: any =
        entry.item.type === "contextCompaction" || entry.item.type === "goalCompleted"
          ? mergeItemProjection(items[existing], entry.item)
          : { ...items[existing], ...entry.item };
      // 同一轮中途换配置或位于 afterTurn 压缩之后的无锚点变更保留原生位置，不能把后半轮/压缩后的变化提前到用户问题之前。
      if (item.type !== "modelChanged" || item.remoteInlineEvent || (!entry.beforeItemId && isAfterPostTurnCompaction(items, existing))) {
        items[existing] = item;
        continue;
      }
      items.splice(existing, 1);
      pending.push({ ...entry, item });
    } else pending.push(entry);
  }
  while (pending.length) {
    let inserted: any = false;
    for (let index: any = 0; index < pending.length; ) {
      const entry: any = pending[index];
      const insertion: any = entry.beforeItemId
        ? items.findIndex((item: any) => item.id === entry.beforeItemId)
        : entry.item.type === "modelChanged" && !entry.item.remoteInlineEvent && !isAfterPostTurnCompaction(items, items.length)
          ? beforeInput()
          : items.length;
      if (insertion < 0) {
        index++;
        continue;
      }
      items.splice(insertion, 0, entry.item);
      pending.splice(index, 1);
      inserted = true;
    }
    if (inserted) continue;
    for (const entry of pending.splice(0)) {
      const insertion: any =
        ["modelChanged", "modelRerouted"].includes(entry.item.type) && !entry.item.remoteInlineEvent && !isAfterPostTurnCompaction(items, items.length)
          ? beforeInput()
          : items.length;
      items.splice(insertion, 0, entry.item);
    }
  }
  // 显式携带 compactionAnchor.afterItemId 的压缩项（三端共用）严格锚定在目标消息之后；完成只改状态不改位置。
  // 反向插入使同一锚点后的多次压缩保持原顺序；找不到锚点时保留权威历史位置，实时缺锚仍由事件入口补读。
  const anchoredCompactions: any = items.filter(
    (item: any) =>
      item.type === "contextCompaction" &&
      typeof item.compactionAnchor?.afterItemId === "string" &&
      item.compactionAnchor.afterItemId !== item.id &&
      items.some((candidate: any) => candidate.id === item.compactionAnchor?.afterItemId),
  );
  const placement: any = anchoredCompactions.map((item: any) => ({ item, index: items.indexOf(item) })).reverse();
  for (const { item } of placement) items.splice(items.indexOf(item), 1);
  while (placement.length) {
    let inserted: any = false;
    for (let i: any = 0; i < placement.length; ) {
      const { item } = placement[i],
        after: any = items.findIndex((candidate: any) => candidate.id === item.compactionAnchor.afterItemId);
      if (after < 0) {
        i++;
        continue;
      }
      items.splice(after + 1, 0, item);
      placement.splice(i, 1);
      inserted = true;
    }
    if (inserted) continue;
    // 无法解析的循环锚点保留原历史位置，不把条目追加到尾部。
    for (const { item, index } of placement.sort((a?: any, b?: any) => a.index - b.index)) items.splice(Math.min(index, items.length), 0, item);
    break;
  }
  // 无显式 afterItemId 的非 Claude 轮末压缩：仅当其后仍存在非事件实质项（如 Codex 历史列表把 manual 放在 reply 前）时移至实质项末尾，
  // 保留与尾部其他 transcriptEvent（如 goalCompleted、压缩后 modelChanged）的既有先后顺序。
  const unanchoredPostTurnCompactions: any = items.filter(
    (item?: any, index?: any) =>
      item.backend !== "claude" &&
      !(typeof item.compactionAnchor?.afterItemId === "string" && items.some((candidate: any) => candidate.id === item.compactionAnchor.afterItemId)) &&
      compactionAfterTurn(item, items, index) &&
      items.slice(index + 1).some((candidate: any) => !transcriptEventTypes.has(candidate.type) && !candidate.remoteHistoryContext),
  );
  if (unanchoredPostTurnCompactions.length) {
    const moving = new Set<any>(unanchoredPostTurnCompactions);
    const remaining: any = items.filter((item: any) => !moving.has(item));
    let lastBodyIdx = -1;
    for (let i = remaining.length - 1; i >= 0; i--) {
      if (!transcriptEventTypes.has(remaining[i].type) && !remaining[i].remoteHistoryContext) {
        lastBodyIdx = i;
        break;
      }
    }
    remaining.splice(lastBodyIdx + 1, 0, ...unanchoredPostTurnCompactions);
    items.splice(0, items.length, ...remaining);
  }
  // AGY 的完成快照可能晚于后半段流式回复；以所属原生检查点的后项为锚，不能将提示追加到轮末。
  const anchored: any = items
    .filter((item: any) => Number.isSafeInteger(item.nativeCheckpointStep) && item.beforeItemId)
    .sort((a?: any, b?: any) => a.nativeCheckpointStep - b.nativeCheckpointStep);
  for (const item of anchored) {
    if (!items.some((other: any) => other.id === item.beforeItemId)) continue;
    items.splice(items.indexOf(item), 1);
    items.splice(
      items.findIndex((other: any) => other.id === item.beforeItemId),
      0,
      item,
    );
  }
  const projected: any = items.find((item: any) => item.type === "userMessage" && item.remoteCompactionInput === true);
  if (projected) {
    const delivered: any = items.find((item: any) => item.type === "userMessage" && !item.remotePendingInput && item.clientId === projected.clientId);
    const input: any = delivered && !delivered.remoteCompactionInput ? { ...delivered, remoteCompactionInput: true } : delivered || projected;
    const index: any = initialCompaction
      ? items.findIndex((item: any) => item.id === initialCompaction.item.id)
      : items.findIndex((item: any) => item.type === "contextCompaction" && item.source !== "manual");
    if (index >= 0) {
      const compaction: any = items[index];
      const missingAnchor: any = initialCompaction?.beforeItemId && !items.some((item: any) => item.id === initialCompaction.beforeItemId);
      const rest: any = items.filter(
        (item: any) =>
          item !== projected &&
          item !== delivered &&
          !(item.remotePendingInput && item.clientId === projected.clientId) &&
          (!missingAnchor || item !== compaction),
      );
      if (missingAnchor) {
        const before: any = rest.findIndex((item: any) => !["modelChanged", "modelRerouted"].includes(item.type));
        rest.splice(before < 0 ? rest.length : before, 0, input, compaction);
      } else {
        const before: any = rest.findIndex((item: any) => item.id === compaction.id);
        rest.splice(before, 0, input);
      }
      return { ...turn, items: settledItems(rest) };
    }
  }
  return { ...turn, items: settledItems(items) };
}
export function refreshTranscriptEvents(pane: any = null): any {
  const targetPane: any = pane || getMainConversationPane();
  const turns: any = targetPane?.state?.turns || readMainSessionState().turns;
  const transcriptEvents: any = targetPane?.state?.transcriptEvents || readMainSessionState().transcriptEvents;
  if (!turns || Object.isFrozen(turns)) return;
  let changed: any = false;
  for (const [id, turn] of turns) {
    const nextTurn: any = enrichTurnTranscriptEvents(turn, transcriptEvents);
    if (nextTurn !== turn) {
      turns.set(id, nextTurn);
      changed = true;
    }
  }
  if (changed) targetPane?.syncLiveStore?.({ broadcast: false });
}

export function mergeRemoteImageProjection(previous?: any, snapshot?: any, item?: any, mediaReadVersion: any = 0): any {
  const prior: any = previous && (messageImageMediaReads.get(previous) || messageImageMediaReads.get(previous.remoteImages)),
    retained: any = messageImageMediaReads.get(item) || messageImageMediaReads.get(item.remoteImages);
  if (!prior && !retained && !(mediaReadVersion > 0 && Array.isArray(snapshot?.remoteImages))) return item;
  const assets = new Map<any, any>((item.remoteImages || []).map((asset: any) => [asset.source, asset]));
  if (!assets.size) return item;
  const reads = new Map<any, any>(prior || []);
  for (const [source, read] of retained || []) if (!reads.has(source) || reads.get(source).version < read.version) reads.set(source, read);
  // 用户要求已完成正文仍可恢复图片；媒体映射独立按读取发起序号更新，旧缓存/迟到历史不能撤回新 URL。
  // 序号只保存在 WeakMap 中，不进入会话正文缓存，页面重载后首次真实读取仍能恢复服务重启后的注册。
  if (mediaReadVersion > 0)
    for (const asset of snapshot?.remoteImages || []) {
      if (
        !assets.has(asset?.source) ||
        !/^\/api\/images\/[A-Za-z0-9_-]{20,128}$/.test(asset?.url || "") ||
        (reads.get(asset.source)?.version || 0) > mediaReadVersion
      )
        continue;
      reads.set(asset.source, { version: mediaReadVersion, asset });
    }
  for (const [source, read] of reads) if (assets.has(source)) assets.set(source, read.asset);
  const images: any = [...assets.values()];
  const projected: any = JSON.stringify(images) === JSON.stringify(item.remoteImages) ? item : { ...item, remoteImages: images };
  if (reads.size) {
    messageImageMediaReads.set(projected, reads);
    // 流式正文会浅拷贝条目；共享媒体数组也保留读取序号，复制正文不能丢失图片的新旧关系。
    messageImageMediaReads.set(projected.remoteImages, reads);
    // 内联图片重启后按内容 SHA-256 仍映射为同一 URL；同步在具体 asset 对象登记最新读取序号，
    // 让 messageImage 能识别服务端已重新注册并自动替换先前 404 留下的“重试图片”占位按钮。
    for (const asset of projected.remoteImages || []) {
      const read: any = reads.get(asset?.source);
      if (read && asset && typeof asset === "object") messageImageMediaReads.set(asset, read.version);
    }
  }
  return projected;
}
export function mergeItemProjection(previous?: any, item?: any, options: any = null): any {
  if (previous?.id === item.id && item.type === "contextCompaction" && previous.type === item.type) {
    // 原生检查点替换旧的 AGY 手动标签；只有步骤和原生时间都相同才合并迟到的型号。
    const cp: any = Number.isSafeInteger(item.nativeCheckpointStep),
      oldCp: any = Number.isSafeInteger(previous.nativeCheckpointStep);
    if (cp !== oldCp || (cp && (item.nativeCheckpointStep !== previous.nativeCheckpointStep || item.recordedAtMs !== previous.recordedAtMs)))
      return cp ? { ...item, beforeItemId: item.beforeItemId || previous.beforeItemId } : previous;
    const merged: any = { ...previous, ...item };
    // 同一压缩在启动时已冻结的位置锚点（三端统一）不被终态事件或迟到快照改写；仅旧记录缺锚时才接收新投影。
    if (
      previous.compactionAnchor &&
      typeof previous.compactionAnchor === "object" &&
      (typeof previous.compactionAnchor.afterItemId === "string" || typeof previous.compactionAnchor.afterTurn === "boolean")
    ) {
      merged.compactionAnchor =
        !previous.compactionAnchor.afterItemId && typeof item.compactionAnchor?.afterItemId === "string"
          ? { ...previous.compactionAnchor, afterItemId: item.compactionAnchor.afterItemId }
          : previous.compactionAnchor;
    }
    const evidence = (v: any) => {
      const model: any = [v.compactionModel, v.model].find(
        (s: any) =>
          typeof s === "string" && s.trim() && s.length <= 200 && !["<synthetic>", "unknown"].includes(s.trim()) && !/[\u0000-\u001f\u007f-\u009f]/u.test(s),
      );
      const source: any = v.compactionModelSource || (v.backend === "antigravity" && v.source === "manual" ? "inferred" : "native");
      return { model, source, rank: model ? ({ native: 3, specified: 2, inferred: 1 } as any)[source] || 0 : 0 };
    };
    // 型号和来源成对比较；旧快照不能把同一条目的原生型号降为推定，也不能给推定型号换上原生标签。
    const old: any = evidence(previous),
      fresh: any = evidence(item),
      best: any = old.rank >= fresh.rank ? old : fresh;
    if (best.rank) {
      merged.compactionModel = best.model;
      merged.compactionModelSource = best.source;
    }
    // 耗时证据优先级：原生明确时长 > 实测计时 > 同轮推算耗时；旧版 AGY 缺少来源标记的脏数据仍过滤。
    const durationRank = (v: any) =>
      !Number.isSafeInteger(v.durationMs) || v.durationMs < 0
        ? 0
        : v.compactionDurationSource === "native"
          ? 3
          : v.compactionDurationSource === "observed"
            ? v.durationMs > 0
              ? 2
              : 0
            : v.compactionDurationSource === "calculated"
              ? v.durationMs > 0
                ? 1
                : 0
              : Number(v.backend !== "antigravity") * 3;
    const duration: any = durationRank(previous) >= durationRank(item) ? previous : item;
    if (durationRank(duration)) {
      merged.durationMs = duration.durationMs;
      merged.compactionDurationSource = duration.compactionDurationSource || "native";
    } else {
      delete merged.durationMs;
      delete merged.compactionDurationSource;
    }
    for (const k of [
      "preTokens",
      "postTokens",
      "summaryInputTokens",
      "summaryOutputTokens",
      "startedAtMs",
      "completedAtMs",
      "hoverObservedStartedAtMs",
      "hoverObservedCompletedAtMs",
      "recordedAtMs",
    ])
      if (merged[k] == null && Number.isSafeInteger(previous[k])) merged[k] = previous[k];
    if (completedItem(previous) && !completedItem(item)) {
      for (const k of ["completed", "status", "phase", "outcome", "recordedAtMs"]) if (previous[k] != null) merged[k] = previous[k];
    }
    const timeRanks: any = { nativeEnd: 5, record: 4, observedEnd: 3, nativeStart: 2, observedStart: 1 };
    if (Number.isSafeInteger(previous.recordedAtMs) && timeRanks[previous.recordedAtSource] > (timeRanks[item.recordedAtSource] || 0)) {
      merged.recordedAtMs = previous.recordedAtMs;
      merged.recordedAtSource = previous.recordedAtSource;
    }
    return JSON.stringify(previous) === JSON.stringify(merged) ? previous : merged;
  }
  if (previous?.id === item.id && item.type === "goalCompleted" && previous.type === item.type) {
    // 目标完成事件耗时证据优先级：原生明确时长 > Elves 实测计时 > 历史起止推算；避免刷新近似值覆盖实测毫秒耗时。
    const merged: any = { ...previous, ...item };
    const rank = (v: any) =>
      !Number.isSafeInteger(v.durationMs) || v.durationMs < 0
        ? 0
        : v.durationSource === "native"
          ? 3
          : v.durationSource === "observed"
            ? v.durationMs > 0
              ? 2
              : 0
            : v.durationSource === "calculated"
              ? v.durationMs > 0
                ? 1
                : 0
              : Number(v.durationMs > 0);
    const best: any = rank(previous) >= rank(item) ? previous : item;
    if (rank(best)) {
      merged.durationMs = best.durationMs;
      if (best.durationSource) merged.durationSource = best.durationSource;
    } else {
      delete merged.durationMs;
      delete merged.durationSource;
    }
    for (const k of ["objective", "reason", "completedAtMs", "tokensUsed", "iterations", "outcome"]) {
      if (merged[k] == null && previous[k] != null) merged[k] = previous[k];
    }
    return JSON.stringify(previous) === JSON.stringify(merged) ? previous : merged;
  }
  // 单条状态事件也可能晚于正文到达，不能用同 ID 的 steered 把已接受的引导内容改回空状态。
  if (previous?.id === item.id && previous.type === "userMessage" && item.type === "steered") return previous;
  const projection: any = {};
  const sameFileInput: any =
    typeof item.id === "string" &&
    item.id.length > 0 &&
    item.type === "userMessage" &&
    previous?.id === item.id &&
    previous.type === "userMessage" &&
    (item.content == null || (Array.isArray(item.content) && (!item.content.length || JSON.stringify(previous.content) === JSON.stringify(item.content))));
  // 附件展示原文只能跟随同一条未改变正文的消息，不能让旧缓存遮住编辑后的新内容。
  if (!Object.hasOwn(item, "displayText") && typeof previous?.displayText === "string" && sameFileInput) projection.displayText = previous.displayText;
  // OPT-011：后续轻量状态更新或不含旁路投影字段的事件不能抹除同一条用户消息已解析的 quotedReferences / quotePromptText。
  if (sameFileInput) {
    if (!Object.hasOwn(item, "quotedReferences") && Array.isArray(previous?.quotedReferences) && previous.quotedReferences.length) {
      projection.quotedReferences = previous.quotedReferences;
    }
    if (!Object.hasOwn(item, "quotePromptText") && typeof previous?.quotePromptText === "string") {
      projection.quotePromptText = previous.quotePromptText;
    }
  }
  // ACP 的“工具已返回”可能晚于后台终态到达。仅同一命令保留已核对的终态，不覆盖新错误或不同任务。
  if (
    previous?.type === "commandExecution" &&
    item.type === previous.type &&
    previous.id === item.id &&
    previous.backgroundTaskId &&
    (!item.backgroundTaskId || item.backgroundTaskId === previous.backgroundTaskId) &&
    ["completed", "failed", "stopped", "killed", "canceled", "cancelled"].includes(previous.backgroundStatus) &&
    [undefined, null, "running", "unknown"].includes(item.backgroundStatus) &&
    (!["failed", "interrupted"].includes(item.status) || item.status === previous.status)
  ) {
    item = {
      ...item,
      backgroundTaskId: previous.backgroundTaskId,
      backgroundStatus: previous.backgroundStatus,
      backgroundSummary: previous.backgroundSummary,
      exitCode: previous.exitCode ?? item.exitCode,
      status: previous.status,
    };
  }
  if (
    previous?.type === "commandExecution" &&
    item.type === previous.type &&
    previous.id === item.id &&
    previous.backgroundTaskId &&
    previous.backgroundTaskId === item.backgroundTaskId &&
    previous.backgroundStatus === item.backgroundStatus &&
    item.backgroundOutput == null &&
    typeof previous.backgroundOutput === "string"
  ) {
    projection.backgroundOutput = previous.backgroundOutput;
    projection.backgroundOutputTruncated = previous.backgroundOutputTruncated;
  }
  const isAgyCollab: any = item.type === "collabAgentToolCall" && item.source === "antigravity";
  // 用户要求 AGY 实时与历史子代理卡片保持可点击与真实状态：同一 collabAgentToolCall 合并时，
  // 即使新快照显式携带 agentThreadId: null/"" 也必须保留已绑定 ID；
  // 无 ID 快照或父轮次结束回执（fromTurnCompleted / remoteItemCompleted）不能把已核对的终态退回“开始工作”；
  // 若后端通过实时 item/updated 携带同一 agentThreadId 主动续跑唤醒，则允许切回 active 且不继承旧 completedAtMs。
  if (previous?.type === "collabAgentToolCall" && item.type === previous.type && previous.id === item.id) {
    const incomingId: any = typeof item.agentThreadId === "string" ? item.agentThreadId.trim() : "";
    const previousId: any = typeof previous.agentThreadId === "string" ? previous.agentThreadId.trim() : "";
    if (!incomingId && previousId) {
      item = { ...item, agentThreadId: previousId };
    }
    const sameAgent: any = !incomingId || !previousId || incomingId === previousId;
    const staleActiveOverride: any = !incomingId || options?.fromTurnCompleted === true || item.remoteItemCompleted === true;
    if (
      isAgyCollab &&
      previous.source === "antigravity" &&
      sameAgent &&
      staleActiveOverride &&
      ["completed", "failed", "interrupted", "closed"].includes(previous.displayStatus) &&
      [undefined, null, "active", "started", "running"].includes(item.displayStatus)
    ) {
      item = {
        ...item,
        displayStatus: previous.displayStatus,
        status: previous.status,
        ...(Number.isFinite(previous.completedAtMs) ? { completedAtMs: previous.completedAtMs } : {}),
      };
    }
  }
  const agyCollabActive: any =
    isAgyCollab &&
    (typeof item.displayStatus === "string" && item.displayStatus
      ? ["active", "started", "running"].includes(item.displayStatus)
      : ["inProgress", "running", "pending"].includes(item.status));
  for (const field of [
    "messageMetadata",
    "sentAtMs",
    "startedAtMs",
    "completedAtMs",
    "completed",
    "remoteImages",
    "remoteVideos",
    "fileAttachments",
    "clientId",
    "remoteCompactionInput",
    "remoteHistoryContext",
    "remoteItemCompleted",
    "phase",
    "waveCompleted",
    "waveDurationMs",
  ])
    if (
      !Object.hasOwn(item, field) &&
      Object.hasOwn(previous || {}, field) &&
      (field !== "fileAttachments" || sameFileInput) &&
      !(isAgyCollab && field === "remoteItemCompleted") &&
      !(agyCollabActive && (field === "completedAtMs" || field === "completed")) &&
      !((field === "waveCompleted" || field === "waveDurationMs") && item.phase === "commentary")
    )
      projection[field] = previous[field];
  // Token hover 的观测时间只随同一原生条目合并，历史快照缺失时不能撤回已记录的时间边界。
  const hoverTiming: any = {};
  if (previous?.id === item.id)
    for (const field of ["hoverObservedStartedAtMs", "hoverObservedCompletedAtMs", "toolCallAtMs", "toolResultAtMs"])
      if (item[field] == null && Number.isSafeInteger(previous?.[field])) hoverTiming[field] = previous[field];
  const merged: any = mergeRemoteImageProjection(previous, null, { ...projection, ...item, ...hoverTiming });
  return previous && JSON.stringify(previous) === JSON.stringify(merged) ? previous : merged;
}
