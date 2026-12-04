// 会话显示快照：记录当前与后台会话的显示数据，恢复读取视图，同步关联会话的模型显示；缓存结构在 thread-cache.js。

import { $, element } from "../../ui/dom.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { session, setSidebar, sidebar } from "../../core/state.js";
import { readCache } from "../../core/stores.js";
import { contextUsage, normalizeComposerMetrics } from "../composer/metrics.js";
import { modelCatalogCacheVersion, setModelDefaults, setModels, setModelsLoadedAt } from "../composer/options-state.js";
import { effortLabels } from "../composer/prompt-editor.js";
import {
  catalogUsable, setGlobalSkillChoices, setGlobalSkillEpoch, setGlobalSkillsInvalidated,
  setGlobalSkillsLoadedAt, validCachedSkill
} from "../composer/skill-catalog.js";
import { transcriptModelName } from "../messages/item-presentation.js";
import { evaluateQueueSnapshot } from "../conversation/session-model.js";
import { reconcileSentMessageDisplays } from "../queue/sent-display.js";
import { conversationBackend, normalizeRelatedView, privateInputScope, validRelatedThreadId } from "./capabilities.js";
import { relatedHistoryKey, relatedSessionView } from "./related-state.js";
import {
  cacheDisplayData, currentThreadDisplay, discardPersistentThreadDisplay,
  optionalCachedRead, persistentThreadDisplayAllowed, readGeneration, readScope, setReadGeneration,
  setReadScope, sidebarSnapshot, threadDisplayKey, threadDisplays, threadEphemeralState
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
      node.replaceChildren(); node.removeAttribute("title"); node.removeAttribute("aria-label");
    }
    return;
  }
  const name = transcriptModelName(model), effortLabel = effortLabels[effort] || effort;
  const description = `模型：${model}${name === model ? "" : `（${name}）`}`
    + `${effortLabel ? ` · 推理等级：${effortLabel}` : ""}`;
  const sig = JSON.stringify([name, effortLabel, description]);
  // 流式 updateComposer 期间顶栏关联模型未变化时不重建子节点，避免干扰原生悬停提示。
  if (node.dataset?.relatedModelSig === sig) return;
  if (node.dataset) node.dataset.relatedModelSig = sig;
  node.replaceChildren(element("span", "related-session-model-name", name));
  if (effortLabel) node.append(element("span", "related-session-model-effort", effortLabel));
  node.title = description; node.setAttribute("aria-label", description);
}
export function renderOutcomeMarker(value = readMainSessionState().thread) {
  if (typeof document === "undefined") return;
  const node = $("#thread-state");
  if (!node) return;
  const rawStatus = value?.status?.status || value?.status;
  const statusType = typeof rawStatus === "string" ? rawStatus : rawStatus?.type;
  // 会话处于活跃态（含 Antigravity 被动唤醒续跑失败末轮）时与后端 latest_turn_outcome 保持一致隐藏红三角，
  // 退出回空闲后再按保留的 lastTurnOutcome 恢复展示。
  const active = value?.priority?.active === true
    || ["active", "inProgress", "running"].includes(statusType);
  const outcome = value?.lastTurnOutcome;
  const failed = !active
    && (outcome?.status === "failed" || ["failed", "rateLimit"].includes(outcome?.kind));
  node.hidden = !failed;
  if (!failed) {
    node.removeAttribute("title"); node.removeAttribute("aria-label"); return;
  }
  const label = outcome?.kind === "rateLimit" ? "会话触发流量限制" : "会话执行失败";
  node.title = label; node.setAttribute("aria-label", label);
}
export function rememberThreadDisplay(value = readMainSessionState().thread, { persist = true } = {}) {
  if (!session || !validRelatedThreadId(value?.id) || threadDeleted(value.id) || value.sideThreadClosed
      || value.model != null && typeof value.model !== "string"
      || value.reasoningEffort != null && typeof value.reasoningEffort !== "string") return null;
  const key = threadDisplayKey(value.id);
  value = { ...threadDisplays.get(key), ...value };
  const usage = contextUsage(value.tokenUsage), ephemeral = threadEphemeralState(value.id, value);
  // 缓存目标和队列的展示数据；审批、权限及写操作仍使用重新读取的会话。
  const display = {
    id: value.id, backend: conversationBackend(value),
    ...(value.instanceId ? { instanceId: value.instanceId, instanceLabel: value.instanceLabel,
      wslDistribution: value.wslDistribution, wslUser: value.wslUser } : {}),
    model: value.model || "", reasoningEffort: value.reasoningEffort || "",
    ...(typeof value.fastMode === "boolean" ? { fastMode: value.fastMode } : {}),
    ...(normalizeComposerMetrics(value.sessionMetrics) ? { sessionMetrics: normalizeComposerMetrics(value.sessionMetrics) } : {}),
    // 用户要求缺容量时仍保留真实最后请求用量；缓存不能把已知 Token 一并丢掉，也不能伪造百分比。
    tokenUsage: usage || typeof value.tokenUsage?.last?.totalTokens === "number"
      && Number.isFinite(value.tokenUsage.last.totalTokens) && value.tokenUsage.last.totalTokens >= 0
      ? { modelContextWindow: usage?.total ?? null,
        // 用户要求模型容量缺失时使用配置压缩窗口；缓存所用分母和用量，百分比统一按 Codex 原有规则重算。
        ...(typeof value.tokenUsage.model === "string" ? { model: value.tokenUsage.model } : {}),
        ...(value.tokenUsage.modelContextWindowSource ? { modelContextWindowSource: value.tokenUsage.modelContextWindowSource } : {}),
        ...(value.tokenUsage.compaction && typeof value.tokenUsage.compaction === "object"
          ? { compaction: { windowTokens: value.tokenUsage.compaction.windowTokens,
            triggerPercent: value.tokenUsage.compaction.triggerPercent } } : {}),
        last: { totalTokens: value.tokenUsage.last.totalTokens } } : null,
    ...(Object.hasOwn(value, "goal") ? { goal: value.goal } : {}),
    ...(Object.hasOwn(value, "lastTurnOutcome") ? { lastTurnOutcome: value.lastTurnOutcome } : {}),
    ...(Array.isArray(value.queuedMessages) ? { queuedMessages: value.queuedMessages } : {}),
    ...(Object.hasOwn(value, "queueSnapshotVersion") ? { queueSnapshotVersion: value.queueSnapshotVersion } : {}),
    ...(typeof ephemeral === "boolean" ? { ephemeral } : {}),
    ...(["side", "subagent"].includes(value.viewKind) ? { viewKind: value.viewKind } : {})
  };
  threadDisplays.delete(key); threadDisplays.set(key, display);
  while (threadDisplays.size > 32) threadDisplays.delete(threadDisplays.keys().next().value);
  if (value.id === readMainSessionState().selectedId) syncRelatedModelDisplay(display);
  if (persist) cacheDisplayData("thread", value.id, display);
  return display;
}
export function rememberBackgroundThreadDisplay(event, params) {
  const queueChanged = event.method === "thread/queue/changed";
  const goalChanged = ["thread/goal/updated", "thread/goal/cleared"].includes(event.method);
  const usageChanged = event.method === "thread/tokenUsage/updated";
  const id = params.threadId;
  if ((!queueChanged && !goalChanged && !usageChanged) || id === readMainSessionState().selectedId || !validRelatedThreadId(id)
      || !threadDisplays.has(threadDisplayKey(id))) return;
  if (queueChanged && Array.isArray(params.queuedMessages)) {
    const previous = threadDisplays.get(threadDisplayKey(id)).queueSnapshotVersion || null;
    const evaluation = evaluateQueueSnapshot({
      currentVersion: previous,
      snapshot: params,
      authoritative: false
    });
    if (evaluation.decision !== "apply") return;
    rememberThreadDisplay({ id, queuedMessages: params.queuedMessages,
      queueSnapshotVersion: evaluation.nextVersion });
    reconcileSentMessageDisplays(id, params.queuedMessages);
  }
  if (goalChanged)
    rememberThreadDisplay({ id, goal: event.method === "thread/goal/cleared" ? null : params.goal });
  // 后台会话收到实时上下文用量时同步刷新展示缓存，切回该会话立即显示最新上下文环。
  if (usageChanged && Object.hasOwn(params, "tokenUsage")
      && (params.tokenUsage === null || typeof params.tokenUsage === "object"))
    rememberThreadDisplay({ id, tokenUsage: params.tokenUsage });
}
export async function restoreReadViews(value) {
  const scope = privateInputScope(value);
  if (readScope === scope && sidebar) return;
  setReadScope(scope);
  const revision = setReadGeneration(readGeneration + 1);
  const load = (async () => {
    await readCache.activate(scope);
    const [savedSidebar, view, modelCatalog, globalSkills] = await Promise.all([
      readCache.get(scope, "sidebar", "main"), readCache.get(scope, "view", "last"),
      readCache.get(scope, "models", "global"), readCache.get(scope, "skills", "global")
    ]);
    const requested = new URLSearchParams(location.hash.slice(1)).get("thread");
    const id = requested || view?.threadId;
    // 用户明确要求：重启或刷新后的在线首读直接从「加载中」过渡到服务端最新内容，
    // 此处仅恢复会话选择与展示元数据（thread），不再将旧 IndexedDB transcript 预灌进内存缓存。
    const display = typeof id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(id)
      ? await readCache.get(scope, "thread", id) : null;
    return { savedSidebar, view, modelCatalog, globalSkills, id, display, requested };
  })().catch(() => null);
  // 缓存损坏、空间不足或旧标签页锁住数据库时，首屏直接走网络，不等待缓存修复。
  const saved = await optionalCachedRead(load);
  if (!saved || revision !== readGeneration || scope !== readScope || scope !== privateInputScope(session)) return;
  const validSummary = item => item && typeof item.id === "string";
  if (saved.savedSidebar?.preferences && Array.isArray(saved.savedSidebar.recent)
      && Array.isArray(saved.savedSidebar.pinnedThreads) && Array.isArray(saved.savedSidebar.projects)
      && Array.isArray(saved.savedSidebar.sideThreadIds)
      && saved.savedSidebar.recent.every(validSummary) && saved.savedSidebar.pinnedThreads.every(validSummary)
      && saved.savedSidebar.projects.every(project => validSummary(project) && Array.isArray(project.threads)
        && project.threads.every(validSummary)))
    setSidebar(sidebarSnapshot(saved.savedSidebar));
  // 用户要求模型能力共用目录；缺失 Fast 元数据或未过滤 Ultra 的旧缓存必须重新读取。
  if (saved.modelCatalog?.version === modelCatalogCacheVersion && Array.isArray(saved.modelCatalog.models)
      && saved.modelCatalog.models.every(model => model && typeof model.model === "string"
        && (model.hiddenByInstance == null || typeof model.hiddenByInstance === "boolean")
        && (model.supportedReasoningEfforts == null || Array.isArray(model.supportedReasoningEfforts)))
      && catalogUsable(saved.modelCatalog)) {
    setModels(saved.modelCatalog.models);
    setModelDefaults({ model: saved.modelCatalog.defaults?.model || "",
      reasoningEffort: saved.modelCatalog.defaults?.reasoningEffort || "",
      nativeCapabilities: saved.modelCatalog.defaults?.nativeCapabilities,
      fastModeAvailability: saved.modelCatalog.defaults?.fastModeAvailability,
      fastModeOwner: saved.modelCatalog.defaults?.fastModeOwner,
      fastModelAliases: saved.modelCatalog.defaults?.fastModelAliases });
    setModelsLoadedAt(saved.modelCatalog.loadedAt);
  }
  if (saved.globalSkills && Array.isArray(saved.globalSkills.data)
      && saved.globalSkills.data.every(validCachedSkill)
      && catalogUsable(saved.globalSkills)) {
    setGlobalSkillChoices(saved.globalSkills.data); setGlobalSkillsLoadedAt(saved.globalSkills.loadedAt);
    setGlobalSkillEpoch(typeof saved.globalSkills.epoch === "string" ? saved.globalSkills.epoch : "");
    setGlobalSkillsInvalidated(saved.globalSkills.invalidated === true);
  }
  if (typeof saved.id === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(saved.id) && !threadDeleted(saved.id)) {
    if (!persistentThreadDisplayAllowed(saved.id, saved.display)
        || !persistentThreadDisplayAllowed(saved.id, saved.view?.threadId === saved.id ? saved.view : null)) {
      discardPersistentThreadDisplay(saved.id);
      return;
    }
    if (saved.display?.id === saved.id) rememberThreadDisplay(saved.display, { persist: false });
    if (!saved.requested) {
      const state = { ...(history.state || {}) };
      const view = normalizeRelatedView(saved.view?.relatedView, saved.id);
      if (view) state[relatedHistoryKey] = view;
      else delete state[relatedHistoryKey];
      history.replaceState(state, "", `${location.pathname}${location.search}#thread=${encodeURIComponent(saved.id)}`);
    }
  }
}
