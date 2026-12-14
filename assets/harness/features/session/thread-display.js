// 会话显示快照：记录当前与后台会话的显示数据，恢复读取视图，同步关联会话的模型显示；缓存结构在 thread-cache.js。

import { $, element } from "../../ui/dom.js";
import { formatReasoningEffortLabel } from "../../display-labels.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { session, setSidebar, getSidebar } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { contextUsage, normalizeComposerMetrics } from "../composer/metrics.js";
import { modelsLoadedAt, modelsScope } from "../composer/options-state.js";
import {
  catalogFallbackMs,
  catalogWithinMaxAge,
  setGlobalSkillChoices,
  setGlobalSkillEpoch,
  setGlobalSkillsInvalidated,
  setGlobalSkillsLoadedAt,
  validCachedSkill,
} from "../composer/skill-catalog.js";
import { transcriptModelName } from "../messages/item-presentation.js";
import { evaluateQueueSnapshot } from "../conversation/session-model.js";
import { reconcileSentMessageDisplays } from "../queue/sent-display.js";
import { conversationBackend, normalizeRelatedView, privateInputScope, validRelatedThreadId } from "./capabilities.js";
import { relatedHistoryKey, relatedSessionView, threadSideCapabilities, threadSubagentCapabilities } from "./related-state.js";
import {
  applyCachedModelCatalog,
  cacheDisplayData,
  captureModelCatalogRestoreState,
  currentThreadDisplay,
  discardPersistentThreadDisplay,
  optionalCachedRead,
  persistentThreadDisplayAllowed,
  readGeneration,
  readScope,
  rememberCachedModelCatalog,
  restoreCachedModelCatalogEntry,
  setReadGeneration,
  setReadScope,
  sidebarSnapshot,
  threadDisplayKey,
  threadDisplays,
  threadEphemeralState,
  validModelCatalogSnapshot,
} from "./thread-cache.js";
import { threadDeleted } from "../sidebar/deletion-state.js";

export function syncRelatedModelDisplay(value = currentThreadDisplay()) {
  const node = $("#related-session-model");
  if (!node) return;
  const view = normalizeRelatedView(relatedSessionView, readMainSessionState().selectedId);
  const subagent = view?.kind === "subagent" || value?.viewKind === "subagent";
  const model = subagent && typeof value?.model === "string" ? value.model.trim() : "";
  const effort = subagent && typeof value?.reasoningEffort === "string" ? value.reasoningEffort.trim() : "";
  node.hidden = !model;
  if (!model) {
    if (node.dataset?.relatedModelSig !== "") {
      if (node.dataset) node.dataset.relatedModelSig = "";
      node.replaceChildren();
      node.removeAttribute("title");
      node.removeAttribute("aria-label");
    }
    return;
  }
  const name = transcriptModelName(model),
    effortLabel = formatReasoningEffortLabel(effort);
  // 用户要求（UI-004）：可见名称与无障碍/悬停文案统一称“思考深度”，不混用旧称“推理等级”。
  const description = `模型：${model}${name === model ? "" : `（${name}）`}` + `${effortLabel ? ` · 思考深度：${effortLabel}` : ""}`;
  const sig = JSON.stringify([name, effortLabel, description]);
  // 流式 updateComposer 期间顶栏关联模型未变化时不重建子节点，避免干扰原生悬停提示。
  if (node.dataset?.relatedModelSig === sig) return;
  if (node.dataset) node.dataset.relatedModelSig = sig;
  node.replaceChildren(element("span", "related-session-model-name", name));
  if (effortLabel) node.append(element("span", "related-session-model-effort", effortLabel));
  node.title = description;
  node.setAttribute("aria-label", description);
}
export function rememberThreadDisplay(value = readMainSessionState().thread, { persist = true } = {}) {
  if (
    !session ||
    !validRelatedThreadId(value?.id) ||
    threadDeleted(value.id) ||
    value.sideThreadClosed ||
    (value.model != null && typeof value.model !== "string") ||
    (value.reasoningEffort != null && typeof value.reasoningEffort !== "string")
  )
    return null;
  const key = threadDisplayKey(value.id);
  value = { ...threadDisplays.get(key), ...value };
  const usage = contextUsage(value.tokenUsage),
    ephemeral = threadEphemeralState(value.id, value);
  // 缓存目标和队列的展示数据；审批、权限及写操作仍使用重新读取的会话。
  const display = {
    id: value.id,
    backend: conversationBackend(value),
    ...(value.instanceId
      ? { instanceId: value.instanceId, instanceLabel: value.instanceLabel, wslDistribution: value.wslDistribution, wslUser: value.wslUser }
      : {}),
    model: value.model || "",
    reasoningEffort: value.reasoningEffort || "",
    ...(typeof value.fastMode === "boolean" ? { fastMode: value.fastMode } : {}),
    ...(normalizeComposerMetrics(value.sessionMetrics) ? { sessionMetrics: normalizeComposerMetrics(value.sessionMetrics) } : {}),
    // 用户要求缺容量时仍保留真实最后请求用量；缓存不能把已知 Token 一并丢掉，也不能伪造百分比。
    tokenUsage:
      usage ||
      (typeof value.tokenUsage?.last?.totalTokens === "number" && Number.isFinite(value.tokenUsage.last.totalTokens) && value.tokenUsage.last.totalTokens >= 0)
        ? {
            modelContextWindow: usage?.total ?? null,
            // 用户要求模型容量缺失时使用配置压缩窗口；缓存所用分母和用量，百分比统一按 Codex 原有规则重算。
            ...(typeof value.tokenUsage.model === "string" ? { model: value.tokenUsage.model } : {}),
            ...(value.tokenUsage.modelContextWindowSource ? { modelContextWindowSource: value.tokenUsage.modelContextWindowSource } : {}),
            ...(value.tokenUsage.compaction && typeof value.tokenUsage.compaction === "object"
              ? {
                  compaction: {
                    windowTokens: value.tokenUsage.compaction.windowTokens,
                    triggerPercent: value.tokenUsage.compaction.triggerPercent,
                  },
                }
              : {}),
            last: { totalTokens: value.tokenUsage.last.totalTokens },
          }
        : null,
    ...(Object.hasOwn(value, "goal") ? { goal: value.goal } : {}),
    ...(Object.hasOwn(value, "lastTurnOutcome") ? { lastTurnOutcome: value.lastTurnOutcome } : {}),
    ...(Array.isArray(value.queuedMessages) ? { queuedMessages: value.queuedMessages } : {}),
    ...(Object.hasOwn(value, "queueSnapshotVersion") ? { queueSnapshotVersion: value.queueSnapshotVersion } : {}),
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...(typeof value.capabilities?.subagents === "boolean" || typeof value.capabilities?.sideThreads === "boolean"
      ? {
          capabilities: {
            ...(typeof value.capabilities?.subagents === "boolean" ? { subagents: value.capabilities.subagents } : {}),
            ...(typeof value.capabilities?.sideThreads === "boolean" ? { sideThreads: value.capabilities.sideThreads } : {}),
          },
        }
      : {}),
    ...(["side", "subagent"].includes(value.viewKind) ? { viewKind: value.viewKind } : {}),
  };
  threadDisplays.delete(key);
  threadDisplays.set(key, display);
  while (threadDisplays.size > 32) threadDisplays.delete(threadDisplays.keys().next().value);
  if (typeof display.capabilities?.subagents === "boolean") {
    threadSubagentCapabilities.delete(key);
    threadSubagentCapabilities.set(key, display.capabilities.subagents);
    while (threadSubagentCapabilities.size > 64) {
      threadSubagentCapabilities.delete(threadSubagentCapabilities.keys().next().value);
    }
  } else if (value.capabilities && typeof value.capabilities === "object") {
    // 若后端最新返回的 capabilities 对象不再声明布尔 subagents，显式清掉旧缓存防止残留 true。
    threadSubagentCapabilities.delete(key);
  }
  if (typeof threadSideCapabilities !== "undefined" && threadSideCapabilities) {
    if (typeof display.capabilities?.sideThreads === "boolean") {
      threadSideCapabilities.delete(key);
      threadSideCapabilities.set(key, display.capabilities.sideThreads);
      while (threadSideCapabilities.size > 64) {
        threadSideCapabilities.delete(threadSideCapabilities.keys().next().value);
      }
    } else if (value.capabilities && typeof value.capabilities === "object") {
      threadSideCapabilities.delete(key);
    }
  }
  if (value.id === readMainSessionState().selectedId) syncRelatedModelDisplay(display);
  if (persist) cacheDisplayData("thread", value.id, display);
  return display;
}
export function rememberBackgroundThreadDisplay(event, params) {
  const queueChanged = event.method === "thread/queue/changed";
  const goalChanged = ["thread/goal/updated", "thread/goal/cleared"].includes(event.method);
  const usageChanged = event.method === "thread/tokenUsage/updated";
  const id = params.threadId;
  if (
    (!queueChanged && !goalChanged && !usageChanged) ||
    id === readMainSessionState().selectedId ||
    !validRelatedThreadId(id) ||
    !threadDisplays.has(threadDisplayKey(id))
  )
    return;
  if (queueChanged && Array.isArray(params.queuedMessages)) {
    const previous = threadDisplays.get(threadDisplayKey(id)).queueSnapshotVersion || null;
    const evaluation = evaluateQueueSnapshot({
      currentVersion: previous,
      snapshot: params,
      authoritative: false,
    });
    if (evaluation.decision !== "apply") return;
    rememberThreadDisplay({ id, queuedMessages: params.queuedMessages, queueSnapshotVersion: evaluation.nextVersion });
    reconcileSentMessageDisplays(id, params.queuedMessages);
  }
  if (goalChanged) rememberThreadDisplay({ id, goal: event.method === "thread/goal/cleared" ? null : params.goal });
  // 后台会话收到实时上下文用量时同步刷新展示缓存，切回该会话立即显示最新上下文环。
  if (usageChanged && Object.hasOwn(params, "tokenUsage") && (params.tokenUsage === null || typeof params.tokenUsage === "object"))
    rememberThreadDisplay({ id, tokenUsage: params.tokenUsage });
}
// 只读预取阶段：仅从独立 readCache IDB 拉取原始快照，不修改 sidebar / history / 模型 / 技能等全局内存状态，
// 供 connectPage 在草稿 listMany 重试循环内安全并行预热，避免中途 RecoveryAuthorizationError 或取消引发跨授权串台。
export async function prefetchReadViews(value) {
  const scope = privateInputScope(value);
  if (!scope) return null;
  // 读盘前采样 L1 驱逐代次与软失效水印，防止异步读盘窗口内发生硬驱逐/软失效后旧磁盘记录复活或吞掉待核对标记。
  const modelRestoreState = captureModelCatalogRestoreState(scope);
  const load = (async () => {
    await readCache.activate(scope);
    const [savedSidebar, view, modelCatalogEntries, globalSkills] = await Promise.all([
      readCache.get(scope, "sidebar", "main"),
      readCache.get(scope, "view", "last"),
      // 架构优化：单次只读事务批量恢复当前授权下全部实例的模型目录（Codex + Claude + Antigravity），
      // 消除重启后首帧切入非 Codex 实例因异步预热尚未完成或 50ms 读盘竞态导致的“正在读取模型…”。
      typeof readCache.list === "function"
        ? readCache.list(scope, "models")
        : readCache.get(scope, "models", "global").then(entry => (entry ? [{ id: "global", value: entry }] : [])),
      readCache.get(scope, "skills", "global"),
    ]);
    const requested = new URLSearchParams(location.hash.slice(1)).get("thread");
    const id = requested || view?.threadId;
    // 用户明确要求：重启或刷新后的在线首读直接从「加载中」过渡到服务端最新内容，
    // 此处仅恢复会话选择与展示元数据（thread），不再将旧 IndexedDB transcript 预灌进内存缓存。
    const display = typeof id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? await readCache.get(scope, "thread", id) : null;
    return { savedSidebar, view, modelCatalogEntries, globalSkills, id, display, requested };
  })().catch(() => null);
  // 缓存损坏、空间不足或旧标签页锁住数据库时，首屏直接走网络，不等待缓存修复。
  const saved = await optionalCachedRead(load);
  return saved ? { scope, modelRestoreState, saved } : null;
}
export async function restoreReadViews(value, { prefetched = null } = {}) {
  const scope = privateInputScope(value);
  if (readScope === scope && getSidebar()) return;
  setReadScope(scope);
  const revision = setReadGeneration(readGeneration + 1);
  const fetched = prefetched && prefetched.scope === scope ? prefetched : await prefetchReadViews(value);
  const saved = fetched?.saved || null;
  const modelRestoreState = fetched?.modelRestoreState || null;
  if (!saved || revision !== readGeneration || scope !== readScope || scope !== privateInputScope(session)) return;
  const validSummary = item => item && typeof item.id === "string";
  if (
    saved.savedSidebar?.preferences &&
    Array.isArray(saved.savedSidebar.recent) &&
    Array.isArray(saved.savedSidebar.pinnedThreads) &&
    Array.isArray(saved.savedSidebar.projects) &&
    Array.isArray(saved.savedSidebar.sideThreadIds) &&
    saved.savedSidebar.recent.every(validSummary) &&
    saved.savedSidebar.pinnedThreads.every(validSummary) &&
    saved.savedSidebar.projects.every(project => validSummary(project) && Array.isArray(project.threads) && project.threads.every(validSummary))
  )
    setSidebar(sidebarSnapshot(saved.savedSidebar));
  // 模型目录校验与恢复和切换实例时共用（thread-cache.js 的 validModelCatalogSnapshot / applyCachedModelCatalog）。
  for (const entry of Array.isArray(saved.modelCatalogEntries) ? saved.modelCatalogEntries : []) {
    if (!entry || typeof entry.id !== "string" || !validModelCatalogSnapshot(entry.value)) continue;
    const contextKey = entry.id === "global" ? "codex" : entry.id;
    let restored = entry.value;
    if (modelRestoreState) {
      restored = restoreCachedModelCatalogEntry(scope, contextKey, entry.value, modelRestoreState);
      if (!restored) continue;
    } else {
      rememberCachedModelCatalog(contextKey, entry.value, { persist: false });
    }
    const currentScope = typeof modelsScope === "string" && modelsScope ? modelsScope : "codex";
    const currentLoadedAt = typeof modelsLoadedAt === "number" ? modelsLoadedAt : 0;
    if (contextKey === "codex" && currentScope === "codex" && (!currentLoadedAt || Number(restored.loadedAt) > currentLoadedAt)) {
      applyCachedModelCatalog(restored);
    }
  }
  if (
    saved.globalSkills &&
    Array.isArray(saved.globalSkills.data) &&
    saved.globalSkills.data.every(validCachedSkill) &&
    catalogWithinMaxAge(saved.globalSkills, catalogFallbackMs)
  ) {
    setGlobalSkillChoices(saved.globalSkills.data);
    setGlobalSkillsLoadedAt(saved.globalSkills.loadedAt);
    setGlobalSkillEpoch(typeof saved.globalSkills.epoch === "string" ? saved.globalSkills.epoch : "");
    setGlobalSkillsInvalidated(saved.globalSkills.invalidated === true);
  } else if (typeof saved.globalSkills?.epoch === "string" && saved.globalSkills.epoch) {
    // 纯 Claude / Antigravity 用户无 Codex 全局目录时，也要恢复失效代次，避免重启后已作废的项目缓存重新被判为新鲜。
    setGlobalSkillEpoch(saved.globalSkills.epoch);
    setGlobalSkillsInvalidated(saved.globalSkills.invalidated === true);
  }
  if (typeof saved.id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(saved.id) && !threadDeleted(saved.id)) {
    if (
      !persistentThreadDisplayAllowed(saved.id, saved.display) ||
      !persistentThreadDisplayAllowed(saved.id, saved.view?.threadId === saved.id ? saved.view : null)
    ) {
      discardPersistentThreadDisplay(saved.id);
      return;
    }
    if (saved.display?.id === saved.id) rememberThreadDisplay(saved.display, { persist: false });
    // 提交前重读实时 hash：避免并行预取窗口内 URL 已切到新 #thread=... 时仍被旧缓存 view.last 覆盖。
    const currentRequested = new URLSearchParams(location.hash.slice(1)).get("thread");
    if (!saved.requested && !currentRequested) {
      const state = { ...(history.state || {}) };
      const view = normalizeRelatedView(saved.view?.relatedView, saved.id);
      if (view) state[relatedHistoryKey] = view;
      else delete state[relatedHistoryKey];
      history.replaceState(state, "", `${location.pathname}${location.search}#thread=${encodeURIComponent(saved.id)}`);
    }
  }
}
