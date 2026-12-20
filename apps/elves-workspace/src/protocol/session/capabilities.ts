// 会话能力与访问限制：后端类型与实例能力、授权范围键、关联视图校验，以及只读/侧边/子代理等访问限制的统一查询；依赖模型目录与关联视图的动作能力在 action-capabilities.js。

import { getConversationPanesForThread, getSubscribedConversationPanes, readMainSessionState } from "../core/pane-registry";
import { getConnected, session, getTransportConnected } from "../core/state";
import { creationBackend } from "../composer/creation-state";
import {
  relatedNavigationOwner,
  relatedSessionView,
  relatedThreadViews,
  syncRelatedMenuCapabilities,
  threadSideCapabilities,
  threadSubagentCapabilities,
} from "./related-state";

export function claudeThreadId(id?: any): any {
  // 子代理 ID 绑定远程主会话及原生 agentId，仍走 Claude 读取路由，不能误投 Codex。
  return typeof id === "string" && /^claude-(?:[0-9a-f-]{36}|agent-[0-9a-f-]{36}-[A-Za-z0-9_-]{1,64})$/i.test(id);
}
export function antigravityThreadId(id?: any): any {
  // Antigravity 主会话（antigravity-<id>）与只读子智能体（antigravity-agent-<parent>__<child>）均走官方 ACP/本地只读后端路由。
  return typeof id === "string" && /^antigravity-[A-Za-z0-9_-]{1,100}$/i.test(id);
}
export function activeBackend(): any {
  return readMainSessionState().creating ? creationBackend : conversationBackend(readMainSessionState().thread || { id: readMainSessionState().selectedId });
}
export function isClaude(): any {
  return activeBackend() === "claude";
}
export function isAntigravity(): any {
  return activeBackend() === "antigravity";
}
export function claudeNativeQueue(targetThread: any = readMainSessionState().thread, backend: any = activeBackend()): any {
  return backend === "claude" && targetThread?.capabilities?.queue === true;
}
export function queueCapability(name?: any, id: any = readMainSessionState().selectedId, targetThread: any = null): any {
  const matchedThread: any = targetThread || (readMainSessionState().thread?.id === id ? readMainSessionState().thread : null);
  // Claude 与 Antigravity 队列能力由当前会话报告；Codex 桌面离线时也必须保留已支持的图片编辑与回执恢复。
  return claudeThreadId(id) || antigravityThreadId(id) || (matchedThread?.id === id && ["claude", "antigravity"].includes(matchedThread?.backend))
    ? matchedThread?.id === id && matchedThread.capabilities?.[name] === true
    : session?.capabilities?.[name] === true;
}
export function backendAvailableFor(backend?: any, value: any = session): any {
  // 用户要求 Codex 仅使用服务模式；旧桌面连接标记不能让服务离线的实例显示为可发送。
  if (backend === "claude") return value?.capabilities?.claudeSessions === true;
  if (backend === "antigravity") return value?.capabilities?.antigravitySessions === true;
  return value?.serviceConnected === true;
}
export function backendAvailable(value: any = session): any {
  return backendAvailableFor(activeBackend(), value);
}
// 传输层是否在线（与主面板当前选中后端的服务可用性解耦）；
// 独立单测未驱动 transportConnected（仍为 null）时平滑回退全局 connected。
export function isTransportConnected(): any {
  return typeof getTransportConnected() === "boolean" ? getTransportConnected() : getConnected() === true;
}
// 按目标会话/后端独立判定连接可用性，防止主面板切去离线后端时锁死或误解锁跨后端侧边面板。
export function backendConnected(target: any = null, value: any = session): any {
  if (!isTransportConnected()) return false;
  const backend: any =
    typeof target === "string" && ["codex", "claude", "antigravity"].includes(target)
      ? target
      : target
        ? conversationBackend(target, typeof target === "string" ? target : "")
        : activeBackend();
  if (typeof getTransportConnected() !== "boolean") {
    if (!target || backend === activeBackend()) return getConnected() === true;
    const hasExplicitFlag: any =
      backend === "claude"
        ? typeof value?.capabilities?.claudeSessions === "boolean"
        : backend === "antigravity"
          ? typeof value?.capabilities?.antigravitySessions === "boolean"
          : typeof value?.serviceConnected === "boolean";
    return hasExplicitFlag ? backendAvailableFor(backend, value) : getConnected() === true;
  }
  return backendAvailableFor(backend, value);
}
export function anyBackendConnected(value: any = session): any {
  if (!isTransportConnected()) return false;
  if (typeof getTransportConnected() !== "boolean") return getConnected() === true;
  return backendAvailableFor("codex", value) || backendAvailableFor("claude", value) || backendAvailableFor("antigravity", value);
}
export function approvalsAllowed(target: any = null): any {
  // 支持按目标线程或后端独立判定审批/问答权限，避免主面板与侧边面板跨后端双开时互相串用主面板权限标记。
  const backend: any =
    typeof target === "string" && ["codex", "claude", "antigravity"].includes(target)
      ? target
      : target
        ? conversationBackend(target, typeof target === "string" ? target : "")
        : activeBackend();
  if (backend === "claude") return session?.claudeAllowApprovals === true;
  if (backend === "antigravity") return session?.antigravityAllowApprovals === true;
  return session?.allowApprovals === true;
}
export function backendCapability(name?: any, backend: any = activeBackend()): any {
  if (backend === "claude" && ["imageInput", "projectlessCreation", "sendText"].includes(name)) return session?.capabilities?.claudeSessions === true;
  if (backend === "antigravity" && ["imageInput", "projectlessCreation", "sendText"].includes(name)) return session?.capabilities?.antigravitySessions === true;
  return session?.capabilities?.[name] === true;
}
export function conversationBackend(item?: any, fallbackId: any = ""): any {
  const id: any = item?.id || fallbackId;
  return item?.backend || (claudeThreadId(id) ? "claude" : antigravityThreadId(id) ? "antigravity" : "codex");
}
export function privateInputScope(value?: any): any {
  return typeof value?.device?.id === "string" ? JSON.stringify([value.device.id, value.device.createdAtMs ?? null]) : null;
}
export function validRelatedThreadId(value?: any): any {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value);
}
export function normalizeRelatedView(value?: any, id: any = value?.threadId): any {
  const scope: any = privateInputScope(session);
  const parent: any = value?.parentThreadId,
    source: any = value?.openedFromThreadId;
  return scope &&
    value?.scope === scope &&
    value.threadId === id &&
    validRelatedThreadId(id) &&
    (parent == null || (validRelatedThreadId(parent) && id !== parent)) &&
    (source == null || (validRelatedThreadId(source) && id !== source)) &&
    (parent != null || source != null) &&
    ["subagent", "side"].includes(value.kind)
    ? {
        scope,
        threadId: id,
        ...(parent != null ? { parentThreadId: parent } : {}),
        ...(source != null ? { openedFromThreadId: source } : {}),
        kind: value.kind,
        ...(typeof value.name === "string" ? { name: value.name } : {}),
        ...(typeof value.ephemeral === "boolean" ? { ephemeral: value.ephemeral } : {}),
        ...(value.expired === true ? { expired: true } : {}),
        ...(value.returnToParent === true ? { returnToParent: true } : {}),
        ...(value.owner === relatedNavigationOwner ? { owner: value.owner } : {}),
      }
    : null;
}
function resolveRelatedCapabilityTarget(id?: any): any {
  const state: any = readMainSessionState();
  const explicitId = id !== undefined;
  const targetId: any = explicitId ? (typeof id === "string" ? id : "") : state.selectedId;
  const matchedThread: any = state.thread && (!targetId || state.thread.id === targetId) ? state.thread : null;
  const fallbackBackend: any = typeof activeBackend === "function" ? activeBackend() : isClaude() ? "claude" : isAntigravity() ? "antigravity" : "codex";
  const targetBackend: any = explicitId
    ? targetId && typeof conversationBackend === "function"
      ? conversationBackend(matchedThread || { id: targetId }, targetId)
      : fallbackBackend
    : fallbackBackend;
  return { state, explicitId, targetId, matchedThread, targetBackend };
}
function readCachedThreadCapability(cacheMap?: any, targetId?: any): any {
  const scope: any = typeof privateInputScope === "function" ? privateInputScope(session) : null;
  if (scope && targetId && cacheMap) {
    return cacheMap.get(JSON.stringify([scope, targetId])) === true;
  }
  return false;
}
export function subagentsEnabled(id: any = undefined): any {
  const { state, explicitId, targetId, matchedThread, targetBackend } = resolveRelatedCapabilityTarget(id);
  if (state.creating && (!explicitId || !targetId)) return false;
  // 用户选择开放 Antigravity 本地转录只读子智能体：与 Claude 一致，仅在当前后台明确声明读取能力时复用子代理列表与只读详情。
  if (targetBackend === "claude" || targetBackend === "antigravity") {
    if (matchedThread) return matchedThread.capabilities?.subagents === true;
    // 切回已确认支持子智能体的 Claude/Antigravity 会话时，rebind 暂态下 thread 为 null；
    // 复用同授权缓存，避免等待 /api/read/thread 期间会话菜单先清空置灰再重现（UI-007 及 PC 切换稳定性）。
    return readCachedThreadCapability(typeof threadSubagentCapabilities !== "undefined" ? threadSubagentCapabilities : null, targetId);
  }
  if (explicitId && !targetId) return false;
  // 子智能体与侧边会话使用独立能力字段，兼容旧后台并分别约束只读与写入入口。
  return session?.capabilities?.serviceSubagents === true;
}
export function sideThreadsEnabled(id: any = undefined): any {
  const { state, explicitId, targetId, matchedThread, targetBackend } = resolveRelatedCapabilityTarget(id);
  if (targetBackend === "claude") return false;
  // 用户选择服务独立管理临时/持久侧边会话；只有新后台声明能力时开放，旧后台仍保持禁用。
  if (session?.capabilities?.serviceSideThreads !== true) return false;
  if (targetBackend === "antigravity") {
    if (state.creating && (!explicitId || !targetId)) return false;
    // 当前正在查看 AGY 侧边会话本身时仍须保持 sideThreadsEnabled() 为 true，使轮询、过期检测与租约同步正常运作；
    // 嵌套侧边由后端 `capabilities.sideThreads: false` 及侧边布局规则独立禁用。
    if (matchedThread) {
      if (matchedThread.viewKind === "side" || matchedThread.serviceSide === true) return true;
      return matchedThread.capabilities?.sideThreads === true;
    }
    return readCachedThreadCapability(typeof threadSideCapabilities !== "undefined" ? threadSideCapabilities : null, targetId);
  }
  return true;
}
// 面板级轮询能力判定：仅依据当前面板自身的模式、会话与服务全局能力，不耦合左侧主面板单例状态，
// 防止主面板切换至 Claude、新建会话或其它实例时误杀右侧独立侧边/子智能体面板的 2 秒只读补齐。
export function panePollingEnabled(paneMode?: any, threadId: any = "", thread: any = null, currentSession: any = session): any {
  if (!threadId || !currentSession) return false;
  const caps: any = currentSession.capabilities || {};
  const target: any = thread?.id === threadId ? thread : { id: threadId };
  const backend: any = conversationBackend(target, threadId);
  if (paneMode === "subagent") {
    if (backend === "antigravity") {
      return caps.antigravitySessions === true && target.capabilities?.subagents !== false;
    }
    if (backend === "claude") {
      return caps.claudeSessions === true && target.capabilities?.subagents !== false;
    }
    return caps.serviceSubagents === true;
  }
  if (paneMode === "side") {
    if (backend === "claude") return false;
    if (backend === "antigravity") {
      return caps.serviceSideThreads === true && caps.antigravitySessions === true;
    }
    return caps.serviceSideThreads === true;
  }
  return false;
}
export function serviceSideThread(): any {
  return readMainSessionState().thread?.id === readMainSessionState().selectedId && readMainSessionState().thread?.serviceSide === true;
}
export function temporarySideThread(): any {
  // 用户要求持久侧边支持原生目标；只有原生明确非临时的侧边解除临时限制，旧服务保持原行为。
  return serviceSideThread() && readMainSessionState().thread.ephemeral !== false;
}
export function threadForkAllowed(id: any = readMainSessionState().selectedId): any {
  // 用户要求（2026-12-07）：支持持久 Codex 与宣告了 ACP `session/fork` 能力的 Antigravity 主会话；
  // Claude、侧边会话、只读设备及子智能体仍移除分支入口。
  return (
    !!id &&
    !readMainSessionState().creating &&
    readMainSessionState().thread?.id === id &&
    !isClaude() &&
    !threadReadOnly(id) &&
    readMainSessionState().thread.capabilities?.forkThread === true &&
    readMainSessionState().thread.ephemeral !== true &&
    !["side", "subagent"].includes(readMainSessionState().thread.viewKind) &&
    !normalizeRelatedView(relatedThreadViews.get(id), id) &&
    relatedSessionView?.threadId !== id
  );
}
export function threadForkHistoryAllowed(id: any = readMainSessionState().selectedId): any {
  // Antigravity ACP 1.5.28+ 支持按轮次 `session/fork`（服务端声明 `forkHistory: true`），
  // 旧版 CLI 仍声明 `forkHistory: false` 仅开放最新轮次分支；Codex 保持支持任意已结束历史轮次分支。
  const thread: any = readMainSessionState().thread;
  return thread?.id === id && thread.capabilities?.forkHistory !== false;
}
function resolveMainAntigravityThread(instanceId?: any): any {
  const main: any = readMainSessionState();
  const thread: any = main.thread;
  if (
    !thread ||
    main.creating ||
    thread.backend !== "antigravity" ||
    thread.viewKind === "subagent" ||
    thread.viewKind === "side" ||
    thread.serviceSide === true
  ) {
    return null;
  }
  if (instanceId && thread.instanceId && thread.instanceId !== instanceId) return null;
  return thread;
}
function applyThreadCapabilityPatchToPane(pane?: any, thread?: any, patch?: any): any {
  if (typeof pane.patchThread === "function") {
    // 经统一单源 patchThread 增量写入 state.thread 与 liveStore.thread，防止后续 SSE pullStateFromLiveStore 冲掉新探测的能力。
    pane.patchThread(patch, { threadId: thread.id, syncLive: true, broadcast: false });
  } else {
    pane.state.thread = { ...thread, ...patch };
    pane.syncLiveStore?.({ broadcast: false });
  }
}
function patchMainAntigravityThread(thread?: any, patch?: any): any {
  let updated: any = false;
  for (const pane of getConversationPanesForThread(thread.id, { includeMain: true })) {
    if (pane?.mode !== "main" || pane.state?.thread?.id !== thread.id) continue;
    applyThreadCapabilityPatchToPane(pane, thread, patch);
    updated = true;
  }
  return updated;
}
export function syncAntigravityForkCapability(instanceId?: any, supported?: any, forkHistorySupported: any = undefined): any {
  const hasFork = typeof supported === "boolean";
  const hasForkHistory = typeof forkHistorySupported === "boolean";
  if (!hasFork && !hasForkHistory) return false;
  const thread: any = resolveMainAntigravityThread(instanceId);
  if (!thread) return false;
  const hasNativeId: any =
    typeof thread.nativeId === "string" ? thread.nativeId !== "" : thread.capabilities?.forkThread === true || thread.capabilities?.fork === true;
  const effectiveForkRaw: any = hasFork ? supported : thread.nativeCapabilities?.fork === true;
  const effectiveForkHistoryRaw: any = hasForkHistory
    ? forkHistorySupported
    : typeof thread.nativeCapabilities?.forkHistory === "boolean"
      ? thread.nativeCapabilities.forkHistory
      : thread.capabilities?.forkHistory === true;
  const nextFork: any = effectiveForkRaw && hasNativeId;
  const nextForkHistory: any = effectiveForkHistoryRaw && nextFork;
  const sameFork: any = !hasFork || (thread.nativeCapabilities?.fork === supported && thread.capabilities?.forkThread === nextFork);
  const sameForkHistory: any = !hasForkHistory
    ? thread.capabilities?.forkHistory === nextForkHistory
    : thread.nativeCapabilities?.forkHistory === forkHistorySupported && thread.capabilities?.forkHistory === nextForkHistory;
  if (sameFork && sameForkHistory) return false;
  return patchMainAntigravityThread(thread, {
    nativeCapabilities: {
      ...(thread.nativeCapabilities || {}),
      ...(hasFork ? { fork: supported } : {}),
      ...(hasForkHistory ? { forkHistory: forkHistorySupported } : {}),
    },
    capabilities: {
      ...(thread.capabilities || {}),
      ...(hasFork ? { forkThread: nextFork } : {}),
      forkHistory: nextForkHistory,
    },
  });
}
export function syncAntigravitySideCapability(instanceId?: any, supported?: any): any {
  if (typeof supported !== "boolean") return false;
  const thread: any = resolveMainAntigravityThread(instanceId);
  if (!thread) return false;
  const hasNativeId: any =
    typeof thread.nativeId === "string" ? thread.nativeId !== "" : thread.capabilities?.forkThread === true || thread.capabilities?.fork === true;
  const nextSide: any = supported && hasNativeId;
  if (thread.nativeCapabilities?.side === supported && thread.capabilities?.sideThreads === nextSide) return false;
  const updated: any = patchMainAntigravityThread(thread, {
    nativeCapabilities: { ...(thread.nativeCapabilities || {}), side: supported },
    capabilities: { ...(thread.capabilities || {}), sideThreads: nextSide },
  });
  const scope: any = typeof privateInputScope === "function" ? privateInputScope(session) : null;
  if (updated && scope && typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
    const key: any = JSON.stringify([scope, thread.id]);
    threadSideCapabilities.delete(key);
    threadSideCapabilities.set(key, nextSide);
    while (threadSideCapabilities.size > 64) {
      threadSideCapabilities.delete(threadSideCapabilities.keys().next().value);
    }
  }
  if (updated) {
    syncRelatedMenuCapabilities();
  }
  return updated;
}
export function syncAntigravityGoalCapability(instanceId?: any, supported?: any, { cwdKey = "", matchCwdKey = null, syncFromComposer = false }: any = {}): any {
  if (typeof supported !== "boolean") return false;
  let updated: any = false;
  const expectedCwdKey: any = typeof cwdKey === "string" ? cwdKey : "";
  for (const pane of getSubscribedConversationPanes(null, { includeMain: true })) {
    const thread: any = pane?.state?.thread;
    if (!thread || pane.state?.creating || thread.backend !== "antigravity" || thread.viewKind === "subagent" || thread.ephemeral === true) continue;
    // 严格按实例与归一化工作目录隔离（空仅匹配空，防止无项目探测与有项目会话互相串味）。
    if (instanceId && thread.instanceId !== instanceId) continue;
    if (typeof matchCwdKey === "function") {
      const targetCwdKey: any = matchCwdKey(thread.cwd) || "";
      if (expectedCwdKey !== targetCwdKey) continue;
    }
    if (thread.nativeCapabilities?.goal === supported && thread.capabilities?.goalComposer === supported) continue;
    applyThreadCapabilityPatchToPane(pane, thread, {
      nativeCapabilities: { ...(thread.nativeCapabilities || {}), goal: supported },
      capabilities: { ...(thread.capabilities || {}), goalComposer: supported },
    });
    if (!syncFromComposer && pane.mode !== "main") {
      pane.composer?.updateComposer?.();
    }
    updated = true;
  }
  return updated;
}
function resolveThreadRecordById(id?: any): any {
  if (!id) return null;
  if (readMainSessionState().thread?.id === id) return readMainSessionState().thread;
  return getConversationPanesForThread(id).find((pane: any) => pane?.state?.thread?.id === id)?.state.thread || null;
}
function isThreadReadOnlyCore(id?: any, { includeServerReadOnly = true }: any = {}): any {
  if (session?.readOnly) return true;
  if (!id) return false;
  const target: any = resolveThreadRecordById(id);
  const missingPane: any =
    (!readMainSessionState().thread || readMainSessionState().thread.id !== id) &&
    getConversationPanesForThread(id).some((pane: any) => pane?.state?.threadMissing === true || pane?.state?.threadMissingChecking === true);
  return (
    missingPane ||
    (!!target &&
      ((includeServerReadOnly && target.readOnly === true) ||
        target.viewKind === "subagent" ||
        target.sideThreadClosed === true ||
        target.sideThreadExpired === true ||
        (target.ephemeral !== false && target.sideIdleReleased === true))) ||
    normalizeRelatedView(relatedThreadViews.get(id), id)?.kind === "subagent" ||
    (relatedSessionView?.threadId === id && relatedSessionView.kind === "subagent")
  );
}
export function threadOwnedElsewhere(id: any = readMainSessionState().selectedId): any {
  // 用户要求 Claude 与 Codex 一样：会话被别的应用（终端里的 claude、旧版 Elves 的后台任务等）持有时，
  // 输入区原位提示“已在另一个应用中打开”；占用由服务端核对原生进程登记后给出，网页不自行判断。
  return !!id && resolveThreadRecordById(id)?.externalWriter === true;
}
export function threadReadOnly(id: any = readMainSessionState().selectedId): any {
  return isThreadReadOnlyCore(id, { includeServerReadOnly: true });
}
// 用户要求会话被其他应用占用只限制输入，不影响 Open in 和“关闭其他占用”：占用时服务端会把会话标为只读，
// 这里去掉“因占用而只读”这一个原因；设备只读授权、子代理等其他只读原因仍然生效。
export function threadReadOnlyApartFromOwnership(id: any = readMainSessionState().selectedId): any {
  if (!threadOwnedElsewhere(id)) return threadReadOnly(id);
  return isThreadReadOnlyCore(id, { includeServerReadOnly: false });
}
export function threadActionReadOnly(action?: any, id: any = readMainSessionState().selectedId): any {
  // “关闭其他占用”本身就是占用提示上的操作：会话因被占用而只读时仍要能提交，其他只读原因照旧拒绝。
  if (action === "releaseExternalHolders") return threadReadOnlyApartFromOwnership(id);
  // 用户要求（OPT-017）：被其他客户端占用的主会话允许继续标记未读/已读（三端后端元数据通道放行），
  // 避免打开态与非打开态行为分裂及已读死锁；设备只读授权、子代理、关闭/过期等其他只读原因仍照旧拒绝。
  if ((action === "markRead" || action === "markUnread") && threadOwnedElsewhere(id)) {
    return threadReadOnlyApartFromOwnership(id);
  }
  if (!threadReadOnly(id)) return false;
  const target: any = resolveThreadRecordById(id);
  // 用户要求过期/闲置退订临时侧边阅读后可确认已读；三个操作入口共用此判断，设备只读授权和子代理仍禁止提交。
  return !(
    action === "markRead" &&
    !session?.readOnly &&
    target?.id === id &&
    target.viewKind === "side" &&
    (target.sideThreadExpired === true || (target.ephemeral !== false && target.sideIdleReleased === true))
  );
}
export function threadReadOnlyMessage(targetThread: any = null): any {
  const resolved: any = targetThread || (readMainSessionState().thread?.id === readMainSessionState().selectedId ? readMainSessionState().thread : null);
  return session?.readOnly
    ? "当前设备为只读模式"
    : typeof resolved?.readOnlyReason === "string" && resolved.readOnlyReason.trim()
      ? resolved.readOnlyReason
      : "当前会话仅支持只读查看";
}
export function isActiveThread(): any {
  const status: any = readMainSessionState().thread?.status?.status || readMainSessionState().thread?.status;
  const statusType: any = typeof status === "string" ? status : status?.type;
  return ["active", "inProgress", "running", "pending"].includes(statusType);
}

function computerUseTool(item?: any): any {
  const surfaces: any = [item?.toolSurface, item?._meta?.["codex/toolSurface"], item?.result?._meta?.["codex/toolSurface"]];
  if (surfaces.some((surface: any) => surface?.kind === "browserUse") || item?.pluginId === "unified-computer-use@openai-bundled") return true;
  const names: any = [item?.tool, item?.name, item?.server, item?.pluginId, item?.type, item?.arguments?.name, item?.arguments?.tool, item?.result?.name]
    .filter((value: any) => typeof value === "string")
    .join(" ");
  return /(?:computer|browser)[\s_-]*use/i.test(names);
}

export function isComputerUseActive(): any {
  // Codex App 的 Escape 只中断当前 computer-use 控制层；普通执行轮次不能被这个快捷键误停止。
  for (const turn of [...readMainSessionState().turns.values()].reverse()) {
    const turnStatus: any = turn?.status?.status || turn?.status;
    if (!["active", "inProgress", "running", "pending"].includes(turnStatus)) continue;
    const items: any = Array.isArray(turn.items) ? turn.items : [];
    for (let index: any = items.length - 1; index >= 0; index--) {
      const item: any = items[index];
      if (!computerUseTool(item)) continue;
      const itemStatus: any = item?.status?.status || item?.status;
      if (["active", "inProgress", "running", "pending"].includes(itemStatus) || (!itemStatus && index === items.length - 1)) return true;
    }
  }
  return false;
}
