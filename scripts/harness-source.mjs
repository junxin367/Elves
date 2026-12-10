// Harness 工作区源码的测试辅助：按模块读取 assets/harness 中的入口与 ui/core/features 模块，
// 供“截取源码片段放进 vm 运行”的测试使用。
//
// 约定：
// - section(start, end) 只在单个模块内截取：start 标记必须且只能出现在一个模块中，end 须在同一模块的
//   start 之后；省略 end 表示截取到模块末尾。跨模块的片段需拆成多段分别截取。上层动作在 core/actions.js
//   有同名转发函数，标记同时命中实现模块时以实现模块为准。
// - 截取结果去掉 export 关键字，可直接作为普通脚本在 vm 中运行；import 语句不会出现在片段中。
// - wireVm(vm) 返回的 vm 在运行片段前补齐入口负责的模块装配：跨模块状态 setter（写入同名全局）
//   与通用弹层的 closeAppMenus 钩子（对应入口 registerAppMenuCloser(closeComposerMenus)）。
import { readFile, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

const defaultRoot = resolve(import.meta.dirname, "../assets/harness");
const moduleDirectories = ["ui", "core", "features"];

async function listModules(root) {
  const files = ["app.js", "display-labels.js", "format.js", "session-id-copy.js", "session-status.js", "background-tasks.js", "skill-path.js"];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith(".js")) files.push(relative(root, path).split(sep).join("/"));
    }
  }
  for (const directory of moduleDirectories) await walk(join(root, directory));
  return files;
}

// 去掉 import 声明（单行或多行）与纯重导出语句，并把行首的 export 声明还原为普通声明；保持行号不变以便定位。
function scriptText(source) {
  return source
    .replace(/^import\s[^;]*?from\s*["'][^"']+["'];?[ \t]*$/gms, match => match.replace(/[^\n]/g, ""))
    .replace(/^import\s*["'][^"']+["'];?[ \t]*$/gm, "")
    .replace(/^export\s*\{[^}]*\}(?:\s*from\s*["'][^"']+["'])?;?[ \t]*$/gms, match => match.replace(/[^\n]/g, ""))
    .replace(/^export (?=(?:async )?function[\s*]|const |let |var |class )/gm, "");
}

async function readBuiltinThemeAssets(root) {
  const themeDir = join(root, "themes");
  const manifest = JSON.parse(await readFile(join(themeDir, "index.json"), "utf8"));
  const themes = [];
  for (const entry of manifest.themes) {
    const doc = JSON.parse(await readFile(join(themeDir, entry.file), "utf8"));
    themes.push({ ...doc, source: "builtin", file: entry.file });
  }
  return { manifest, themes };
}

export async function loadHarnessAppSource(root = defaultRoot) {
  const modules = [];
  for (const path of await listModules(root)) {
    const original = await readFile(join(root, path), "utf8");
    modules.push({ path, original, text: scriptText(original) });
  }
  const builtinThemeAssets = await readBuiltinThemeAssets(root);
  const channelsText = scriptText(await readFile(join(root, "channels.js"), "utf8"));
  const workspaceReadEndpointsCode = (() => {
    const start = channelsText.indexOf("const WORKSPACE_READ_ENDPOINTS =");
    const end = channelsText.indexOf("let fullRequestRouting =", start);
    if (start < 0 || end <= start) {
      throw new Error("无法从 channels.js 提取 WORKSPACE_READ_ENDPOINTS，请同步更新 scripts/harness-source.mjs 切片边界");
    }
    return channelsText.slice(start, end);
  })();
  const setters = new Map();
  for (const module of modules) {
    for (const match of module.original.matchAll(/^export function (\w+)\(value\) \{\s*return (\w+) = value;\s*\}$/gm))
      setters.set(match[1], match[2]);
  }
  for (const [setter, name] of [
    ["setSession", "session"],
    ["setSidebar", "sidebar"],
    ["setConnected", "connected"],
    ["setBusy", "busy"],
    ["setNativeConnectionVersion", "nativeConnectionVersion"],
    ["setPageLeaving", "pageLeaving"],
    ["setStopping", "stopping"],
    ["setSelectedModel", "selectedModel"],
    ["setSelectedEffort", "selectedEffort"],
    ["setModelChoiceVersion", "modelChoiceVersion"],
    ["setSelectedSkills", "selectedSkills"],
    ["setSelectedFileMentions", "selectedFileMentions"],
    ["setSelectedInlineQuotes", "selectedInlineQuotes"],
    ["setSelectedScheduledAt", "selectedScheduledAt"],
    ["setSelectedGoal", "selectedGoal"],
    ["setRelatedSessionView", "relatedSessionView"],
    ["setEditingQueuedMessage", "editingQueuedMessage"],
    ["setEditingMessage", "editingMessage"]
  ]) {
    if (!setters.has(setter)) setters.set(setter, name);
  }
  const corpus = modules.map(module => module.text).join("\n");

  function locate(start) {
    let found = modules.filter(module => module.text.includes(start));
    // core/actions.js 为每个上层动作提供同名转发函数；标记同时命中实现模块时取实现模块，测试截取的是实现源码。
    if (found.length > 1) found = found.filter(module => module.path !== "core/actions.js");
    if (found.length !== 1)
      throw new Error(`源码标记${found.length ? `出现在多个模块（${found.map(module => module.path).join("、")}）` : "不存在"}：${start}`);
    return found[0];
  }
  function section(start, end) {
    const module = locate(start);
    const from = module.text.indexOf(start);
    if (end == null) return module.text.slice(from);
    const to = module.text.indexOf(end, from + start.length);
    if (to < 0) throw new Error(`结束标记不在 ${module.path} 的起始标记之后：${end}`);
    return module.text.slice(from, to);
  }
  function moduleText(path) {
    const module = modules.find(item => item.path === path);
    if (!module) throw new Error(`未找到 Harness 网页模块：${path}`);
    return module.text;
  }
  function themeFilesBootstrapCode({ registerBuiltins = true } = {}) {
    const registerCall = registerBuiltins
      ? `\nregisterAppearanceThemes(${JSON.stringify(builtinThemeAssets.themes)}, { defaultTheme: ${JSON.stringify(builtinThemeAssets.manifest.defaultTheme)}, replaceBuiltins: true, source: "builtin" });`
      : "";
    return `${moduleText("features/appearance/theme-files.js")}${registerCall}`;
  }
  function wire(code, context, runInContext) {
    if (!Object.hasOwn(context, "readMainSessionState") && !code.includes("function readMainSessionState(")) {
      const fallbackMaps = {
        turns: new Map(), transcriptEvents: new Map(), renderedItems: new Map(), renderedTurns: new Map(),
        renderedActivities: new Map(), turnVersions: new Map(), itemVersions: new Map(),
        turnFieldVersions: new Map(), partialItems: new Set()
      };
      const readPane = () => {
        if (typeof context.getMainConversationPane !== "function") return null;
        const pane = context.getMainConversationPane();
        return pane && !pane._isSandboxDefault ? pane.state : null;
      };
      const view = Object.freeze({
        get selectedId() { const s = readPane(); return s ? (s.threadId || null) : (context.selectedId ?? null); },
        get thread() { const s = readPane(); return s ? (s.thread ?? null) : (context.thread ?? null); },
        get turns() { const s = readPane(); return s ? s.turns : (context.turns || fallbackMaps.turns); },
        get creating() { const s = readPane(); return s ? s.creating === true : context.creating === true; },
        get selectionVersion() { const s = readPane(); return s ? (s.bindingEpoch ?? 0) : (context.selectionVersion ?? 0); },
        get selectionToken() { const s = readPane(); return s ? (s.bindingToken || "") : (context.selectionToken || ""); },
        get historyCursor() { const s = readPane(); return s ? (s.historyCursor ?? null) : (context.historyCursor ?? null); },
        get historyInitialized() { const s = readPane(); return s ? s.historyInitialized === true : context.historyInitialized === true; },
        get historyError() { const s = readPane(); return s ? (s.historyError || "") : (context.historyError || ""); },
        get historyLoading() { const s = readPane(); return s ? s.historyLoading === true : context.historyLoading === true; },
        get historyLoadingOlder() { const s = readPane(); return s ? s.historyLoadingOlder === true : context.historyLoadingOlder === true; },
        get historyLoadingTurnId() { const s = readPane(); return s ? (s.historyLoadingTurnId ?? null) : (context.historyLoadingTurnId ?? null); },
        get historyLoadingVersion() { const s = readPane(); return s ? (s.historyLoadingVersion ?? -1) : (context.historyLoadingVersion ?? -1); },
        get historyAutoFailed() { const s = readPane(); return s ? s.historyAutoFailed === true : context.historyAutoFailed === true; },
        get latestHistoryReadFailed() { const s = readPane(); return s ? s.latestHistoryReadFailed === true : context.latestHistoryReadFailed === true; },
        get transcriptChecking() { const s = readPane(); return s ? s.transcriptChecking === true : context.transcriptChecking === true; },
        get followMessages() { const s = readPane(); return s ? s.followMessages !== false : context.followMessages !== false; },
        get historyScrollTop() { const s = readPane(); return s ? (s.historyScrollTop ?? 0) : (context.historyScrollTop ?? 0); },
        get sessionPlan() { const s = readPane(); return s ? (s.sessionPlan ?? null) : (context.sessionPlan ?? null); },
        get messageVersion() { const s = readPane(); return s ? (s.messageVersion ?? 0) : (context.messageVersion ?? 0); },
        get claudeHistoryOrder() { const s = readPane(); return s ? (s.claudeOrder ?? null) : (context.claudeHistoryOrder?.ids ?? context.claudeHistoryOrder ?? null); },
        get claudeOrderVersion() { const s = readPane(); return s ? (s.claudeOrderVersion ?? 0) : (context.claudeOrderVersion ?? 0); },
        get threadReadVersion() { const s = readPane(); return s ? (s.threadReadVersion ?? 0) : (context.threadReadVersion ?? 0); },
        get threadReadFailed() { const s = readPane(); return s ? s.threadReadFailed === true : context.threadReadFailed === true; },
        get statusVersion() { const s = readPane(); return s ? (s.statusVersion ?? 0) : (context.statusVersion ?? 0); },
        get notifiedStatus() { const s = readPane(); return s ? (s.notifiedStatus ?? null) : (context.notifiedStatus ?? null); },
        get notifiedPassiveTurnId() { const s = readPane(); return s ? s.notifiedPassiveTurnId : context.notifiedPassiveTurnId; },
        get notifiedPassiveStartedAtMs() { const s = readPane(); return s ? (s.notifiedPassiveStartedAtMs ?? null) : (context.notifiedPassiveStartedAtMs ?? null); },
        get tokenUsageVersion() { const s = readPane(); return s ? (s.tokenUsageVersion ?? 0) : (context.tokenUsageVersion ?? 0); },
        get notifiedTokenUsage() { const s = readPane(); return s ? (s.notifiedTokenUsage ?? null) : (context.notifiedTokenUsage ?? null); },
        get goalVersion() { const s = readPane(); return s ? (s.goalVersion ?? 0) : (context.goalVersion ?? 0); },
        get notifiedGoal() { const s = readPane(); return s ? (s.notifiedGoal ?? null) : (context.notifiedGoal ?? null); },
        get queueVersion() { const s = readPane(); return s ? (s.queueVersion ?? 0) : (context.queueVersion ?? 0); },
        get notifiedQueue() { const s = readPane(); return s ? (s.notifiedQueue ?? null) : (context.notifiedQueue ?? null); },
        get notifiedQueueEdits() { const s = readPane(); return s ? (s.notifiedQueueEdits ?? null) : (context.notifiedQueueEdits ?? null); },
        get notifiedQueueRevision() { const s = readPane(); return s ? (s.notifiedQueueRevision ?? null) : (context.notifiedQueueRevision ?? null); },
        get queueSnapshotVersion() { const s = readPane(); return s ? (s.queueSnapshotVersion ?? null) : (context.queueSnapshotVersion ?? null); },
        get questionVersion() { const s = readPane(); return s ? (s.questionVersion ?? 0) : (context.questionVersion ?? 0); },
        get notifiedQuestions() { const s = readPane(); return s ? (s.notifiedQuestions ?? null) : (context.notifiedQuestions ?? null); },
        get fastModeVersion() { const s = readPane(); return s ? (s.fastModeVersion ?? 0) : (context.fastModeVersion ?? 0); },
        get notifiedFastMode() { const s = readPane(); return s ? s.notifiedFastMode : context.notifiedFastMode; },
        get transcriptEvents() { const s = readPane(); return s ? s.transcriptEvents : (context.transcriptEvents || fallbackMaps.transcriptEvents); },
        get renderedItems() { const s = readPane(); return s ? s.renderedItems : (context.renderedItems || fallbackMaps.renderedItems); },
        get renderedTurns() { const s = readPane(); return s ? s.renderedTurns : (context.renderedTurns || fallbackMaps.renderedTurns); },
        get renderedActivities() { const s = readPane(); return s ? s.renderedActivities : (context.renderedActivities || fallbackMaps.renderedActivities); },
        get turnVersions() { const s = readPane(); return s ? s.turnVersions : (context.turnVersions || fallbackMaps.turnVersions); },
        get itemVersions() { const s = readPane(); return s ? s.itemVersions : (context.itemVersions || fallbackMaps.itemVersions); },
        get turnFieldVersions() { const s = readPane(); return s ? s.turnFieldVersions : (context.turnFieldVersions || fallbackMaps.turnFieldVersions); },
        get partialItems() { const s = readPane(); return s ? s.partialItems : (context.partialItems || fallbackMaps.partialItems); }
      });
      context.readMainSessionState = () => view;
      context.__sandboxFallbackMaps = fallbackMaps;
    }
    if (!Object.hasOwn(context, "getMainConversationPane")
        && !code.includes("function getMainConversationPane(")
        && /\b(getMainConversationPane|getConversationPanesForThread|getSubscribedConversationPanes|dispatchToSubscribedPanes|dispatchReceiptEvent|selectThread|showWelcome|restoreTranscript|resetMessages|receive|reloadThread|resolvePending|applyQueueSnapshot|applyQueuedSendResult|applyBlockingRequestsSnapshot|invalidateBlockingRequests|applyQuestionReceipt|applyGoalComposerReceipt|applyGoalEditReceipt|rememberPermissionSelection|rememberRemoteFastPreference|reconcileCompaction|markVisibleThreadRead|applyAcceptedMessageEdit|prepareHistoryPageEditHandoff|finishQueuedMessageEdit|reloadScheduledMessages|syncComposerMetrics)\b/.test(code)) {
      const fb = context.__sandboxFallbackMaps || {
        turns: new Map(), transcriptEvents: new Map(), renderedItems: new Map(), renderedTurns: new Map(),
        renderedActivities: new Map(), turnVersions: new Map(), itemVersions: new Map(),
        turnFieldVersions: new Map(), partialItems: new Set()
      };
      const isMapLike = v => Boolean(v && typeof v.get === "function" && typeof v.set === "function" && typeof v.entries === "function");
      const isSetLike = v => Boolean(v && typeof v.add === "function" && typeof v.has === "function" && typeof v.values === "function" && typeof v.set !== "function");
      const ensureMap = key => (isMapLike(context[key]) ? context[key] : (context[key] = fb[key] || new Map()));
      const ensureSet = key => (isSetLike(context[key]) ? context[key] : (context[key] = fb[key] || new Set()));
      const sandboxState = {
        get threadId() { return context.selectedId || ""; },
        set threadId(v) { context.selectedId = v || null; },
        get bindingEpoch() { return context.selectionVersion ?? 0; },
        set bindingEpoch(v) { context.selectionVersion = v; },
        get bindingToken() { return context.selectionToken || ""; },
        set bindingToken(v) { context.selectionToken = v; },
        get creating() { return context.creating === true; },
        set creating(v) { context.creating = v === true; },
        get thread() { return context.thread ?? null; },
        set thread(v) { context.thread = v ?? null; },
        get turns() { return ensureMap("turns"); },
        set turns(v) { context.turns = v; },
        get transcriptEvents() { return ensureMap("transcriptEvents"); },
        get renderedItems() { return ensureMap("renderedItems"); },
        get renderedTurns() { return ensureMap("renderedTurns"); },
        get renderedActivities() { return ensureMap("renderedActivities"); },
        get turnVersions() { return ensureMap("turnVersions"); },
        get itemVersions() { return ensureMap("itemVersions"); },
        get turnFieldVersions() { return ensureMap("turnFieldVersions"); },
        get partialItems() { return ensureSet("partialItems"); },
        get sessionPlan() { return context.sessionPlan ?? null; },
        set sessionPlan(v) { context.sessionPlan = v ?? null; },
        get claudeOrder() { return context.claudeHistoryOrder ?? null; },
        set claudeOrder(v) { context.claudeHistoryOrder = v ?? null; },
        get historyCursor() { return context.historyCursor ?? null; },
        set historyCursor(v) { context.historyCursor = v ?? null; },
        get historyInitialized() { return context.historyInitialized === true; },
        set historyInitialized(v) { context.historyInitialized = v === true; },
        get historyError() { return context.historyError || ""; },
        set historyError(v) { context.historyError = v || ""; },
        get historyLoading() { return context.historyLoading === true; },
        set historyLoading(v) { context.historyLoading = v === true; },
        get historyLoadingOlder() { return context.historyLoadingOlder === true; },
        set historyLoadingOlder(v) { context.historyLoadingOlder = v === true; },
        get historyLoadingTurnId() { return context.historyLoadingTurnId ?? null; },
        set historyLoadingTurnId(v) { context.historyLoadingTurnId = v ?? null; },
        get historyLoadingVersion() { return context.historyLoadingVersion ?? -1; },
        set historyLoadingVersion(v) { context.historyLoadingVersion = v; },
        get historyAutoFailed() { return context.historyAutoFailed === true; },
        set historyAutoFailed(v) { context.historyAutoFailed = v === true; },
        get latestHistoryReadFailed() { return context.latestHistoryReadFailed === true; },
        set latestHistoryReadFailed(v) { context.latestHistoryReadFailed = v === true; },
        get transcriptChecking() { return context.transcriptChecking === true; },
        set transcriptChecking(v) { context.transcriptChecking = v === true; },
        get followMessages() { return context.followMessages !== false; },
        set followMessages(v) { context.followMessages = v !== false; },
        get historyScrollTop() { return context.historyScrollTop ?? 0; },
        set historyScrollTop(v) { context.historyScrollTop = v ?? 0; },
        get messageVersion() { return context.messageVersion ?? 0; },
        set messageVersion(v) { context.messageVersion = v; },
        get threadReadVersion() { return context.threadReadVersion ?? 0; },
        set threadReadVersion(v) { context.threadReadVersion = v; },
        get threadReadFailed() { return context.threadReadFailed === true; },
        set threadReadFailed(v) { context.threadReadFailed = v === true; },
        get sideHistoryVersion() { return context.sideHistoryVersion ?? 0; },
        set sideHistoryVersion(v) { context.sideHistoryVersion = v; },
        get statusVersion() { return context.statusVersion ?? 0; },
        set statusVersion(v) { context.statusVersion = v; },
        get notifiedStatus() { return context.notifiedStatus ?? null; },
        set notifiedStatus(v) { context.notifiedStatus = v ?? null; },
        get notifiedPassiveTurnId() { return context.notifiedPassiveTurnId; },
        set notifiedPassiveTurnId(v) { context.notifiedPassiveTurnId = v; },
        get notifiedPassiveStartedAtMs() { return context.notifiedPassiveStartedAtMs ?? null; },
        set notifiedPassiveStartedAtMs(v) { context.notifiedPassiveStartedAtMs = v ?? null; },
        get tokenUsageVersion() { return context.tokenUsageVersion ?? 0; },
        set tokenUsageVersion(v) { context.tokenUsageVersion = v; },
        get notifiedTokenUsage() { return context.notifiedTokenUsage ?? null; },
        set notifiedTokenUsage(v) { context.notifiedTokenUsage = v ?? null; },
        get goalVersion() { return context.goalVersion ?? 0; },
        set goalVersion(v) { context.goalVersion = v; },
        get notifiedGoal() { return context.notifiedGoal ?? null; },
        set notifiedGoal(v) { context.notifiedGoal = v ?? null; },
        get queueVersion() { return context.queueVersion ?? 0; },
        set queueVersion(v) { context.queueVersion = v; },
        get notifiedQueue() { return context.notifiedQueue ?? null; },
        set notifiedQueue(v) { context.notifiedQueue = v ?? null; },
        get notifiedQueueEdits() { return context.notifiedQueueEdits ?? null; },
        set notifiedQueueEdits(v) { context.notifiedQueueEdits = v ?? null; },
        get notifiedQueueRevision() { return context.notifiedQueueRevision ?? null; },
        set notifiedQueueRevision(v) { context.notifiedQueueRevision = v ?? null; },
        get queueSnapshotVersion() { return context.queueSnapshotVersion ?? null; },
        set queueSnapshotVersion(v) { context.queueSnapshotVersion = v ?? null; },
        get retiredQueueEpochs() { return ensureSet("retiredQueueEpochs"); },
        set retiredQueueEpochs(v) { context.retiredQueueEpochs = v; },
        get questionVersion() { return context.questionVersion ?? 0; },
        set questionVersion(v) { context.questionVersion = v; },
        get notifiedQuestions() { return context.notifiedQuestions ?? null; },
        set notifiedQuestions(v) { context.notifiedQuestions = v ?? null; },
        get fastModeVersion() { return context.fastModeVersion ?? 0; },
        set fastModeVersion(v) { context.fastModeVersion = v; },
        get notifiedFastMode() { return context.notifiedFastMode; },
        set notifiedFastMode(v) { context.notifiedFastMode = v; },
        get claudeOrderVersion() { return context.claudeOrderVersion ?? 0; },
        set claudeOrderVersion(v) { context.claudeOrderVersion = v; }
      };
      let inFlightReloadController = null;
      let activeReloadTask = null;
      let inSandboxRender = false;
      const sandboxPane = {
        _isSandboxDefault: true,
        id: "main-sandbox",
        mode: "main",
        primaryMain: true,
        visible: true,
        disposed: false,
        get threadId() { return context.selectedId || ""; },
        get bindingEpoch() { return context.selectionVersion ?? 0; },
        get bindingToken() { return context.selectionToken || ""; },
        streamKeyPrefix: "pane:main-sandbox:",
        state: sandboxState,
        renderMessages(keepScroll = true) {
          if (inSandboxRender || typeof context.renderMessages !== "function") return;
          inSandboxRender = true;
          try { return context.renderMessages(keepScroll); } finally { inSandboxRender = false; }
        },
        scheduleMessages(keepScroll = true) {
          if (inSandboxRender || typeof context.scheduleMessages !== "function") return;
          inSandboxRender = true;
          try { return context.scheduleMessages(keepScroll); } finally { inSandboxRender = false; }
        },
        scheduleStreamItemUpdate(turnId, item) {
          if (inSandboxRender || typeof context.scheduleStreamItemUpdate !== "function") return;
          inSandboxRender = true;
          try { return context.scheduleStreamItemUpdate(turnId, item); } finally { inSandboxRender = false; }
        },
        hydrateFromSnapshot({
          turns: nextTurns,
          thread: nextThread = undefined,
          claudeOrder = null,
          sessionPlan = undefined,
          partialItems = null,
          touchedTurns = null,
          touchedItems = null,
          touchedFields = null,
          historyCursor = null,
          knownTurnCount = null,
          sideHistoryVersion = null,
          followMessages = true,
          scrollTop = 0,
          syncState = "stale"
        } = {}) {
          if (isMapLike(nextTurns)) {
            const target = ensureMap("turns");
            const cloned = typeof context.cloneTurnsMap === "function" ? context.cloneTurnsMap(nextTurns) : nextTurns;
            if (cloned !== target) {
              target.clear();
              for (const [k, v] of cloned.entries()) target.set(k, v);
            }
          }
          if (nextThread !== undefined) context.thread = nextThread;
          if (Array.isArray(claudeOrder)) context.claudeHistoryOrder = [...claudeOrder];
          if (sessionPlan !== undefined) this.setSessionPlan(sessionPlan);
          if (partialItems) {
            const targetPartial = ensureSet("partialItems");
            for (const key of partialItems) targetPartial.add(key);
          }
          if (touchedTurns?.size || touchedItems?.size || touchedFields?.size) {
            const nextVer = this.bumpMessageVersion();
            const tv = ensureMap("turnVersions"), iv = ensureMap("itemVersions"), fv = ensureMap("turnFieldVersions");
            for (const id of touchedTurns || []) tv.set(id, nextVer);
            for (const key of touchedItems || []) iv.set(key, nextVer);
            for (const key of touchedFields || []) fv.set(key, nextVer);
          }
          context.historyCursor = historyCursor ?? null;
          context.knownTurnCount = knownTurnCount ?? null;
          context.sideHistoryVersion = sideHistoryVersion ?? null;
          context.followMessages = followMessages !== false;
          context.historyScrollTop = scrollTop || 0;
          context.historyInitialized = true;
          context.transcriptChecking = syncState !== "live";
        },
        get threadId() { return context.selectedId || ""; },
        get bindingEpoch() { return context.selectionVersion ?? 0; },
        get bindingToken() { return context.selectionToken || ""; },
        get creating() { return context.creating === true; },
        isVisible: () => true,
        hasInFlightRead: () => Boolean(activeReloadTask || context.threadRequest || context.historyRequest),
        getInFlightReadState: () => ({
          historyInFlight: Boolean(context.historyRequest || context.historyController),
          historyLatestPending: context.historyRequest?.latestPending === true,
          threadInFlight: Boolean(activeReloadTask || context.threadRequest),
          reloadTimerPending: false,
        }),
        rebind({ threadId = null, creating = false, initialThread = null, resetToken = true } = {}) {
          if (inFlightReloadController) { inFlightReloadController.abort(); inFlightReloadController = null; }
          context.selectionVersion = (context.selectionVersion || 0) + 1;
          if (resetToken) {
            context.selectionToken = typeof context.randomId === "function"
              ? context.randomId()
              : `sandbox-sel-${context.selectionVersion}`;
          }
          context.selectedId = threadId || null;
          context.creating = creating === true;
          context.thread = initialThread ?? null;
          ensureMap("turns").clear();
          ensureMap("transcriptEvents").clear();
          ensureSet("partialItems").clear();
          context.historyCursor = null;
          context.historyInitialized = false;
          context.historyError = "";
          context.transcriptChecking = false;
          context.threadReadFailed = false;
          context.latestHistoryReadFailed = false;
          context.sessionPlan = null;
          context.claudeHistoryOrder = null;
          return {
            bindingEpoch: context.selectionVersion,
            bindingToken: context.selectionToken || "",
            threadId: context.selectedId || ""
          };
        },
        bumpBinding({ resetToken = true } = {}) {
          context.selectionVersion = (context.selectionVersion || 0) + 1;
          if (resetToken) {
            context.selectionToken = typeof context.randomId === "function"
              ? context.randomId()
              : `sandbox-sel-${context.selectionVersion}`;
          }
          return { bindingEpoch: context.selectionVersion, bindingToken: context.selectionToken || "" };
        },
        clearBinding({ keepVersion = false, resetToken = false } = {}) {
          if (inFlightReloadController) { inFlightReloadController.abort(); inFlightReloadController = null; }
          if (!keepVersion) context.selectionVersion = (context.selectionVersion || 0) + 1;
          if (resetToken) {
            context.selectionToken = typeof context.randomId === "function"
              ? context.randomId()
              : `sandbox-sel-${context.selectionVersion ?? 0}-reset`;
          }
          context.selectedId = null;
          context.creating = false;
          context.thread = null;
          context.relatedSessionView = null;
          ensureMap("turns").clear();
          ensureMap("transcriptEvents").clear();
          ensureMap("renderedItems").clear();
          ensureMap("renderedTurns").clear();
          ensureMap("renderedActivities").clear();
          ensureMap("turnVersions").clear();
          ensureMap("itemVersions").clear();
          ensureMap("turnFieldVersions").clear();
          ensureSet("partialItems").clear();
          context.threadReadVersion = (context.threadReadVersion || 0) + 1;
          context.followMessages = true;
          context.historyScrollTop = 0;
          context.historyCursor = null;
          context.historyInitialized = false;
          context.historyError = "";
          context.historyLoading = false;
          context.historyLoadingOlder = false;
          context.historyLoadingTurnId = null;
          context.historyLoadingVersion = -1;
          context.historyAutoFailed = false;
          context.transcriptChecking = false;
          context.threadReadFailed = false;
          context.latestHistoryReadFailed = false;
          context.sessionPlan = null;
          context.claudeHistoryOrder = null;
          context.claudeOrderVersion = 0;
          context.notifiedStatus = null;
          context.notifiedPassiveTurnId = undefined;
          context.notifiedPassiveStartedAtMs = null;
          context.notifiedTokenUsage = null;
          context.notifiedGoal = null;
          context.notifiedQueue = null;
          context.notifiedQueueEdits = null;
          context.notifiedQueueRevision = null;
          context.notifiedQuestions = null;
          context.notifiedFastMode = undefined;
          return { bindingEpoch: context.selectionVersion ?? 0, bindingToken: context.selectionToken || "", threadId: "" };
        },
        dispose({ sync = true } = {}) {
          void sync;
          if (inFlightReloadController) { inFlightReloadController.abort(); inFlightReloadController = null; }
          sandboxPane.disposed = true;
        },
        setThread(next) { context.thread = next ?? null; return context.thread; },
        setTurns(next) {
          if (isMapLike(next)) {
            const target = ensureMap("turns");
            if (next !== target) {
              target.clear();
              for (const [k, v] of next.entries()) target.set(k, v);
            }
          }
          return ensureMap("turns");
        },
        setFollowMessages(value) { context.followMessages = value !== false; },
        setHistoryScrollTop(value) { context.historyScrollTop = Number.isFinite(value) ? value : 0; },
        setSessionPlan(next) {
          context.sessionPlan = next ?? null;
          if (typeof context.setSessionPlan === "function" && !context.__inSetSessionPlan) {
            context.__inSetSessionPlan = true;
            try { context.setSessionPlan(context.sessionPlan); } finally { context.__inSetSessionPlan = false; }
          }
        },
        setClaudeOrder(ids) { context.claudeHistoryOrder = Array.isArray(ids) ? [...ids] : null; },
        bumpMessageVersion(value = null) {
          context.messageVersion = Number.isFinite(value) ? value : (context.messageVersion || 0) + 1;
          return context.messageVersion;
        },
        setThreadReadState({ version, failed, bumpVersion = false } = {}) {
          if (bumpVersion) context.threadReadVersion = (context.threadReadVersion || 0) + 1;
          else if (Number.isFinite(version)) context.threadReadVersion = version;
          if (typeof failed === "boolean") context.threadReadFailed = failed;
        },
        resetTranscriptState() {
          this.abortReads("重置正文视图");
          ensureMap("renderedItems").clear();
          ensureMap("renderedTurns").clear();
          ensureMap("renderedActivities").clear();
          ensureMap("itemVersions").clear();
          ensureMap("turnVersions").clear();
          ensureMap("turnFieldVersions").clear();
          ensureSet("partialItems").clear();
          context.sessionPlan = null;
          context.followMessages = true;
          context.historyScrollTop = 0;
          context.historyLoading = false;
          context.historyLoadingOlder = false;
          context.historyLoadingTurnId = null;
          context.historyLoadingVersion = -1;
          context.historyAutoFailed = false;
          context.latestHistoryReadFailed = false;
          context.threadReadFailed = false;
          context.historyError = "";
          context.transcriptChecking = false;
        },
        setHistoryState(patch = {}) {
          if (typeof patch.initialized === "boolean") context.historyInitialized = patch.initialized;
          if (typeof patch.checking === "boolean") context.transcriptChecking = patch.checking;
          if (typeof patch.error === "string") context.historyError = patch.error;
          if (patch.cursor !== undefined) context.historyCursor = patch.cursor;
          if (typeof patch.loading === "boolean") context.historyLoading = patch.loading;
          if (typeof patch.loadingOlder === "boolean") context.historyLoadingOlder = patch.loadingOlder;
          if (patch.loadingTurnId !== undefined) context.historyLoadingTurnId = patch.loadingTurnId;
          if (Number.isFinite(patch.loadingVersion)) context.historyLoadingVersion = patch.loadingVersion;
          if (typeof patch.autoFailed === "boolean") context.historyAutoFailed = patch.autoFailed;
          if (typeof patch.latestReadFailed === "boolean") context.latestHistoryReadFailed = patch.latestReadFailed;
          else if (typeof patch.latestFailed === "boolean") context.latestHistoryReadFailed = patch.latestFailed;
          if (Number.isFinite(patch.knownTurnCount) || patch.knownTurnCount === null) context.knownTurnCount = patch.knownTurnCount;
        },
        syncLiveStore() {},
        patchThread(patch, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!patch || typeof patch !== "object" || !context.thread || context.thread.id !== targetId) return false;
          Object.assign(context.thread, patch);
          return true;
        },
        applyQueueSnapshot(messages, edits, snapshot = null, { authoritative = false, readVersion = null, threadId = null, render = true } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!targetId || targetId !== context.selectedId || !Array.isArray(messages)) {
            return { decision: "ignore", applied: false, needsReload: false, removedMessage: false, sentDisplayChanged: false };
          }
          const retired = ensureSet("retiredQueueEpochs");
          if (!context.queueSnapshotVersion && typeof context.isVersionedQueueSnapshot === "function" && context.isVersionedQueueSnapshot(context.thread)) {
            context.queueSnapshotVersion = { queueEpoch: context.thread.queueEpoch, queueRevision: context.thread.queueRevision };
          }
          const previousMessages = context.thread?.id === targetId && Array.isArray(context.thread.queuedMessages)
            ? context.thread.queuedMessages
            : (Array.isArray(context.notifiedQueue) ? context.notifiedQueue : []);
          const removedMessage = typeof context.queueSnapshotRemovedMessage === "function"
            ? context.queueSnapshotRemovedMessage(previousMessages, messages) : false;
          const evaluate = typeof context.evaluateQueueSnapshot === "function"
            ? context.evaluateQueueSnapshot
            : runInContext(`(() => {\n${moduleText("features/conversation/session-model.js")}\nreturn evaluateQueueSnapshot;\n})()`, context);
          const evaluation = evaluate({
            currentVersion: context.queueSnapshotVersion ?? null,
            retiredEpochs: retired,
            snapshot,
            authoritative,
            readVersion,
            currentQueueVersion: context.queueVersion ?? 0
          });
          if (evaluation.decision === "ignore") {
            return { decision: "ignore", applied: false, needsReload: false, removedMessage: false, sentDisplayChanged: false };
          }
          if (evaluation.decision === "needsReload") {
            return { decision: "needsReload", applied: false, needsReload: true, removedMessage: false, sentDisplayChanged: false };
          }
          if (evaluation.retireEpoch) retired.add(evaluation.retireEpoch);
          context.queueSnapshotVersion = evaluation.nextVersion;
          context.notifiedQueue = messages;
          context.queueVersion = (context.queueVersion || 0) + 1;
          if (Array.isArray(edits)) context.notifiedQueueEdits = edits;
          context.notifiedQueueRevision = evaluation.nextVersion ? evaluation.nextVersion.queueRevision : null;
          if (typeof context.reconcileQueuedEditRecovery === "function") context.reconcileQueuedEditRecovery(targetId, edits);
          if (context.thread?.id === targetId) {
            context.thread.queuedMessages = messages;
            if (Array.isArray(edits)) context.thread.queuedEdits = edits;
            if (evaluation.nextVersion) {
              context.thread.queueEpoch = evaluation.nextVersion.queueEpoch;
              context.thread.queueRevision = evaluation.nextVersion.queueRevision;
            }
          }
          context.rememberThreadDisplay?.({ id: targetId, queuedMessages: messages, queueSnapshotVersion: context.queueSnapshotVersion });
          const sentDisplayChanged = typeof context.reconcileSentMessageDisplays === "function"
            ? Boolean(context.reconcileSentMessageDisplays(targetId, messages)) : false;
          if (render) {
            if (typeof context.restoreUnfinishedQueuedMessageEdit === "function" && context.restoreUnfinishedQueuedMessageEdit()) {
              context.updateComposer?.();
            } else {
              context.renderQueueArea?.();
            }
            if (sentDisplayChanged || (typeof context.confirmedSendDisplayFor === "function" && messages.some(m => context.confirmedSendDisplayFor(m, targetId)))) {
              context.renderMessages?.();
            }
          }
          if (removedMessage) context.scheduleReload?.();
          return { decision: "apply", applied: true, needsReload: false, removedMessage, sentDisplayChanged, queueSnapshotVersion: context.queueSnapshotVersion };
        },
        async reloadQueue() {
          if (typeof context.reloadQueue === "function" && !context.__inSandboxReloadQueue) {
            context.__inSandboxReloadQueue = true;
            try { return await context.reloadQueue(); } finally { context.__inSandboxReloadQueue = false; }
          }
          const id = context.selectedId;
          if (!id || typeof context.api !== "function") return;
          const version = context.selectionVersion;
          let again = false;
          do {
            again = false;
            const readVersion = context.queueVersion ?? 0;
            const result = await context.api("/api/read/queue", { threadId: id });
            if (version !== context.selectionVersion || context.selectedId !== id) return;
            const isVer = typeof result?.queueEpoch === "string" && result.queueEpoch.length > 0 && Number.isSafeInteger(result?.queueRevision);
            if ((readVersion === (context.queueVersion ?? 0) || isVer) && Array.isArray(result?.queuedMessages)) {
              const out = sandboxPane.applyQueueSnapshot(result.queuedMessages, result.queuedEdits, result, {
                authoritative: true, readVersion, threadId: id
              });
              if (out.needsReload) again = true;
            }
          } while (again && version === context.selectionVersion && context.selectedId === id);
        },
        removeQueuedEditFromState(editId, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!editId || !targetId || targetId !== context.selectedId) return false;
          if (context.thread?.id === targetId) {
            context.thread.queuedEdits = (context.thread.queuedEdits || []).filter(value => value?.editId !== editId);
          }
          if (Array.isArray(context.notifiedQueueEdits)) {
            context.notifiedQueueEdits = context.notifiedQueueEdits.filter(value => value?.editId !== editId);
          }
          return true;
        },
        applyGoalUpdate(goal, { threadId = null, expectedVersion = null, matchBaseline = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!targetId || targetId !== context.selectedId || context.thread?.id !== targetId) return false;
          if (expectedVersion !== null && expectedVersion !== (context.goalVersion ?? 0)) return false;
          if (typeof matchBaseline === "function" && !matchBaseline(context.thread.goal)) return false;
          context.notifiedGoal = goal;
          context.goalVersion = (context.goalVersion || 0) + 1;
          context.thread.goal = goal;
          return true;
        },
        applyRequestsSnapshot(blockingState, { threadId = null, syncAsyncQuestions = false, bumpQuestionVersion = false } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!blockingState || !Array.isArray(blockingState.requests) || !targetId || targetId !== context.selectedId || context.thread?.id !== targetId) return false;
          const blocking = blockingState.requests.filter(r => r?.method !== "remote/requestUserInputAsync");
          const existingAsync = (context.thread.requests || []).filter(r => r?.method === "remote/requestUserInputAsync");
          context.thread.requests = blockingState.includesAsyncQuestions
            ? [...blocking, ...blockingState.requests.filter(r => r?.method === "remote/requestUserInputAsync")]
            : [...blocking, ...existingAsync];
          if (blockingState.includesAsyncQuestions && !context.thread.requests.length && context.thread.priority?.attentionState === "waiting") {
            context.thread.priority = {
              ...context.thread.priority,
              attentionState: context.thread.priority.active === true ? "active" : context.thread.hasUnreadTurn ? "unread" : "idle"
            };
          }
          if (syncAsyncQuestions && bumpQuestionVersion) {
            context.notifiedQuestions = context.thread.requests.filter(r => r?.method === "remote/requestUserInputAsync");
            context.questionVersion = (context.questionVersion || 0) + 1;
          }
          return true;
        },
        applyAsyncQuestionResolved(requestId, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!targetId || targetId !== context.selectedId) return false;
          const source = context.thread?.id === targetId ? context.thread.requests : context.notifiedQuestions;
          const nextAsync = Array.isArray(source)
            ? source.filter(r => r?.method === "remote/requestUserInputAsync" && r.id !== requestId) : null;
          context.questionVersion = (context.questionVersion || 0) + 1;
          context.notifiedQuestions = nextAsync;
          if (context.thread?.id === targetId) {
            context.thread.requests = (context.thread.requests || []).filter(r => r?.method !== "remote/requestUserInputAsync")
              .concat(nextAsync || []);
          }
          return true;
        },
        applyPermissionMode(mode, revision = 0, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!targetId || context.thread?.id !== targetId) return false;
          context.thread.permissionMode = mode;
          context.thread.permissionRevision = revision;
          return true;
        },
        applyFastMode(enabled, { threadId = null, bumpVersion = true } = {}) {
          const targetId = threadId || context.selectedId || "";
          const matchesCurrent = !threadId || context.selectedId === targetId;
          if (bumpVersion && matchesCurrent) {
            context.fastModeVersion = (context.fastModeVersion || 0) + 1;
            if (typeof enabled === "boolean") context.notifiedFastMode = enabled;
          }
          if (typeof enabled === "boolean" && targetId && context.thread?.id === targetId) {
            context.thread.fastMode = enabled;
            return true;
          }
          return bumpVersion && matchesCurrent;
        },
        applyCompaction(normalized, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!normalized || !targetId || context.thread?.id !== targetId) return false;
          context.thread.compaction = normalized;
          return true;
        },
        applyScheduledMessagesSummary(summary, revision, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!targetId || context.thread?.id !== targetId || !Number.isSafeInteger(revision)) return false;
          if (revision < (context.thread.scheduledMessageRevision ?? -1)) return false;
          context.thread.scheduledMessageSummary = summary;
          context.thread.scheduledMessageRevision = revision;
          return true;
        },
        applySessionMetrics(metrics, { threadId = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!metrics || !targetId || context.thread?.id !== targetId) return false;
          context.thread.sessionMetrics = metrics;
          return true;
        },
        markThreadReadLocally({ threadId = null, expectedMessageVersion = null } = {}) {
          const targetId = threadId || context.selectedId || "";
          if (!targetId || targetId !== context.selectedId || context.thread?.id !== targetId) return false;
          if (expectedMessageVersion !== null && expectedMessageVersion !== (context.messageVersion ?? 0)) return false;
          const hadUnread = context.thread.hasUnreadTurn === true;
          context.thread.hasUnreadTurn = false;
          return hadUnread;
        },
        resetNotifiedSnapshots({ bumpQueueVersion = false, clearQueueTracking = false } = {}) {
          context.notifiedTokenUsage = null;
          context.notifiedGoal = null;
          context.notifiedQuestions = null;
          if (clearQueueTracking) {
            context.notifiedStatus = null;
            context.notifiedPassiveTurnId = undefined;
            context.notifiedPassiveStartedAtMs = null;
            context.notifiedQueue = null;
            context.notifiedQueueEdits = null;
            context.notifiedQueueRevision = null;
            context.queueSnapshotVersion = null;
            ensureSet("retiredQueueEpochs").clear();
          }
          if (bumpQueueVersion) context.queueVersion = (context.queueVersion || 0) + 1;
        },
        abortReads() {
          if (inFlightReloadController) { inFlightReloadController.abort(); inFlightReloadController = null; }
          if (activeReloadTask) { activeReloadTask.aborted = true; activeReloadTask = null; }
        },
        scheduleReload(delay) { context.scheduleReload?.(delay); },
        loadHistory(older = false, itemsTurnId = null, options = undefined) {
          return context.loadHistory?.(older, itemsTurnId, options);
        },
        async reloadThread({ skipInitialHistoryIfFresh = false, expectedEpoch = null } = {}) {
          const id = context.selectedId;
          if (!id) return null;
          if (typeof context.threadDeleted === "function" && context.threadDeleted(id)) return null;
          const ver = expectedEpoch ?? context.selectionVersion;
          const scope = typeof context.privateInputScope === "function" ? context.privateInputScope(context.session) : null;
          if (activeReloadTask && !activeReloadTask.aborted && activeReloadTask.id === id && activeReloadTask.ver === ver && activeReloadTask.scope === scope) {
            activeReloadTask.again = true;
            return activeReloadTask.promise;
          }
          const runOnce = async () => {
            const curId = context.selectedId;
            if (!curId || (typeof context.threadDeleted === "function" && context.threadDeleted(curId))) return null;
            const curVer = expectedEpoch ?? context.selectionVersion;
            const curScope = typeof context.privateInputScope === "function" ? context.privateInputScope(context.session) : null;
            const controller = typeof AbortController === "function" ? new AbortController() : null;
            inFlightReloadController = controller;
            const reqVer = typeof context.blockingRequestState === "function" ? (context.blockingRequestState(curId)?.generation ?? 0) : 0;
            const qVer = context.queueVersion ?? 0;
            const qReadVer = context.questionVersion ?? 0;
            let histPromise = null;
            if (!skipInitialHistoryIfFresh && typeof context.loadHistory === "function") {
              histPromise = Promise.resolve(context.loadHistory(false, null, curVer)).catch(() => {});
            }
            let result = null;
            try {
              if (typeof context.api === "function") {
                result = await context.api("/api/read/thread", { threadId: curId }, undefined, controller?.signal);
              }
            } catch {
              if (curVer === context.selectionVersion && context.selectedId === curId
                  && !(typeof context.threadDeleted === "function" && context.threadDeleted(curId))) {
                context.threadReadFailed = true;
              }
              if (histPromise) await histPromise;
              return null;
            } finally {
              if (inFlightReloadController === controller) inFlightReloadController = null;
            }
            if (curVer !== context.selectionVersion || context.selectedId !== curId
                || (typeof context.threadDeleted === "function" && context.threadDeleted(curId))) {
              if (histPromise) await histPromise;
              return null;
            }
            if (result?.thread) {
              if (qReadVer !== (context.questionVersion ?? 0) && !Array.isArray(context.notifiedQuestions)) {
                task.again = true;
                if (histPromise) await histPromise;
                return null;
              }
              context.threadReadFailed = false;
              if (qReadVer !== (context.questionVersion ?? 0) && Array.isArray(context.notifiedQuestions)) {
                result.thread.requests = (result.thread.requests || [])
                  .filter(item => item?.method !== "remote/requestUserInputAsync")
                  .concat(context.notifiedQuestions);
              }
              context.mergeBlockingRequestsRead?.(curId, result.thread, reqVer);
              context.applyQueueRead?.(curId, result.thread, qVer);
              context.reconcileCompaction?.(curId, result.thread.compaction);
              context.thread = result.thread;
              context.rememberThreadDisplay?.();
              context.updateComposer?.();
              context.renderApprovals?.();
              if (skipInitialHistoryIfFresh && typeof context.getLiveThreadStore === "function" && typeof context.liveThreadMatchesFingerprint === "function") {
                const liveStore = context.getLiveThreadStore(curScope, curId);
                if (!liveStore || !context.liveThreadMatchesFingerprint(liveStore, result.thread)) {
                  context.markLiveThreadStale?.(curScope, curId);
                  if (context.historyLoadingOlder && context.historyController) context.historyController.abort();
                  context.transcriptChecking = true;
                  if (typeof context.loadHistory === "function") {
                    histPromise = Promise.resolve(context.loadHistory(false, null, curVer)).catch(() => {});
                  }
                }
              }
            }
            if (histPromise) await histPromise;
            return result;
          };
          const task = { id, ver, scope, again: false, aborted: false, promise: null };
          activeReloadTask = task;
          task.promise = (async () => {
            try {
              let out = await runOnce();
              while (task.again && !task.aborted && activeReloadTask === task) {
                task.again = false;
                out = await runOnce();
              }
              return out;
            } finally {
              if (activeReloadTask === task) activeReloadTask = null;
            }
          })();
          return task.promise;
        },
        async handleReceiptResult(packet) {
          if (!packet || typeof packet !== "object") return;
          const id = context.selectedId || "";
          const readMeta = packet.paneQueueReadMeta instanceof Map ? packet.paneQueueReadMeta.get(sandboxPane) : null;
          const sameBinding = !readMeta || readMeta.token === (context.selectionToken || "");
          const queueUnchanged = !readMeta || readMeta.version === (context.queueVersion ?? 0);
          const isVer = snap => typeof snap?.queueEpoch === "string" && snap.queueEpoch.length > 0 && Number.isSafeInteger(snap?.queueRevision) && snap.queueRevision >= 0;
          const runReloadThread = () => typeof context.reloadThread === "function" ? context.reloadThread() : sandboxPane.reloadThread();
          const runReloadQueue = () => sandboxPane.reloadQueue();
          switch (packet.kind) {
            case "queue_completed": {
              const res = packet.result;
              let needsReload = false;
              if (context.thread?.id === id && ((sameBinding && queueUnchanged) || isVer(res))) {
                const nextMessages = Array.isArray(res?.queuedMessages)
                  ? res.queuedMessages
                  : (["steerQueued", "removeQueued"].includes(packet.action) && packet.payload?.messageId
                    ? (context.thread.queuedMessages || []).filter(msg => msg?.id !== packet.payload.messageId) : null);
                if (nextMessages) {
                  if (typeof context.applyQueueSnapshot === "function") {
                    const ok = context.applyQueueSnapshot(id, nextMessages, res?.queuedEdits, res);
                    if (!ok) needsReload = true;
                  } else {
                    const out = sandboxPane.applyQueueSnapshot(nextMessages, res?.queuedEdits, res, { authoritative: false, threadId: id });
                    if (out.needsReload) needsReload = true;
                  }
                }
              }
              if (context.pendingSteer?.threadId === id && context.pendingSteer.messageId === packet.payload?.messageId) {
                context.setPendingSteer?.(null);
                context.renderMessages?.();
              }
              const refresh = packet.action === "steerQueued"
                ? (needsReload ? Promise.allSettled([runReloadQueue(), runReloadThread()]) : runReloadThread())
                : runReloadQueue();
              void Promise.resolve(refresh).catch(error => packet.onRefreshError?.(error));
              if (packet.action === "resumeQueued" && !(typeof context.isActiveThread === "function" && context.isActiveThread())) {
                context.scheduleReload?.();
              }
              break;
            }
            case "queue_failed":
              if (["pauseQueued", "resumeQueued"].includes(packet.action)) {
                void Promise.resolve(runReloadQueue()).catch(error => packet.onRefreshError?.(error));
              }
              break;
            case "send_settled":
              if (packet.action === "editMessage" && packet.completed) {
                if (!packet.editHandoff || packet.editHandoff.needsFullSelect) {
                  await context.selectThread?.(id, { closeSidebar: false, force: true });
                } else {
                  await runReloadThread();
                }
              } else if (packet.action === "editMessage" && !packet.completed && packet.editFailedAfterRevert) {
                await context.selectThread?.(id, { closeSidebar: false, force: true });
              } else if (!packet.queued) {
                const canCheckSync = packet.completed && typeof context.sendSyncSatisfied === "function";
                const syncSubmission = canCheckSync ? {
                  payload: packet.payload, phase: "syncing", threadId: id,
                  turnId: packet.result?.turnId || null,
                  clientUserMessageId: packet.payload?.clientUserMessageId || null,
                  sendDisplay: typeof context.sentMessageDisplayFor === "function"
                    ? context.sentMessageDisplayFor({ clientId: packet.payload?.clientUserMessageId }, id) : null,
                  release: null
                } : null;
                const alreadySynced = !!(syncSubmission && context.sendSyncSatisfied(syncSubmission, {
                  creating: context.creating === true, selectedId: id, thread: context.thread,
                  turns: context.turns ?? null, active: typeof context.isActiveThread === "function" && context.isActiveThread()
                }));
                if (alreadySynced) {
                  context.updateComposer?.();
                  void Promise.resolve(runReloadThread()).catch(() => {});
                } else if (syncSubmission && typeof context.beginReceiptActivity === "function") {
                  const finishSync = context.beginReceiptActivity(packet.payload, "send", syncSubmission);
                  syncSubmission.release = finishSync;
                  context.updateComposer?.();
                  try { await runReloadThread(); } finally { finishSync(); }
                } else {
                  await runReloadThread();
                }
              }
              break;
            case "steer_404_confirmed": {
              const res = packet.result;
              let needsReload = false;
              if (context.thread?.id === id) {
                if ((sameBinding && queueUnchanged) || isVer(res)) {
                  if (Array.isArray(res?.queuedMessages)) {
                    if (typeof context.applyQueueSnapshot === "function") {
                      if (!context.applyQueueSnapshot(id, res.queuedMessages, res.queuedEdits, res)) needsReload = true;
                    } else if (sandboxPane.applyQueueSnapshot(res.queuedMessages, res.queuedEdits, res, { authoritative: false, threadId: id }).needsReload) {
                      needsReload = true;
                    }
                  }
                } else {
                  needsReload = true;
                }
                context.renderMessages?.();
              }
              if (needsReload) void Promise.resolve(runReloadQueue()).catch(() => {});
              break;
            }
            case "send_404_confirmed":
              await runReloadThread();
              break;
            default:
              break;
          }
        },
        handleBusEvent(packet) {
          if (!packet || typeof packet !== "object") return;
          if (packet.kind === "reload") context.scheduleReload?.();
          else if (packet.kind === "resync") {
            if (packet.params?.threadId) context.scheduleReload?.();
          } else if (packet.kind === "scheduledMessages") {
            if (context.selectedId) void context.reloadScheduledMessages?.(context.selectedId, { force: true });
          } else if (packet.kind === "sentDisplayFinished") {
            context.renderQueueArea?.();
            context.renderMessages?.();
          }
        }
      };
      context.getMainConversationPane = () => (inSandboxRender ? null : sandboxPane);
      if (!Object.hasOwn(context, "getConversationPanesForThread") && !code.includes("function getConversationPanesForThread(")) {
        context.getConversationPanesForThread = (threadId, { includeMain = false } = {}) =>
          includeMain && threadId && threadId === context.selectedId ? [sandboxPane] : [];
      }
      if (!Object.hasOwn(context, "getSubscribedConversationPanes") && !code.includes("function getSubscribedConversationPanes(")) {
        context.getSubscribedConversationPanes = (threadId, { includeMain = true } = {}) =>
          includeMain && (!threadId || threadId === context.selectedId) ? [sandboxPane] : [];
      }
      if (!Object.hasOwn(context, "dispatchToSubscribedPanes") && !code.includes("function dispatchToSubscribedPanes(")) {
        context.dispatchToSubscribedPanes = (threadId, handler, options = {}) => {
          const delivered = [];
          if (typeof handler !== "function") return { deliveredPanes: delivered, mainDelivered: false, errors: [] };
          const panes = typeof context.getSubscribedConversationPanes === "function"
            ? context.getSubscribedConversationPanes(threadId, options) : [];
          for (const pane of panes) {
            if (!pane || pane.disposed) continue;
            if (options.dispatched instanceof Set) {
              if (options.dispatched.has(pane)) continue;
              options.dispatched.add(pane);
            }
            handler(pane);
            delivered.push(pane);
          }
          return { deliveredPanes: delivered, mainDelivered: delivered.some(p => p.mode === "main"), errors: [] };
        };
      }
    } else {
      if (!Object.hasOwn(context, "getMainConversationPane") && /\bgetMainConversationPane\b/.test(code)
          && !code.includes("function getMainConversationPane(")) {
        context.getMainConversationPane = () => null;
      }
      if (!Object.hasOwn(context, "getSubscribedConversationPanes") && /\bgetSubscribedConversationPanes\b/.test(code)
          && !code.includes("function getSubscribedConversationPanes(")) {
        context.getSubscribedConversationPanes = () => [];
      }
    }
    if (!Object.hasOwn(context, "flushStreamPacer") && /\bflushStreamPacer\(/.test(code)
        && !code.includes("function flushStreamPacer(")) {
      context.flushStreamPacer = () => false;
    }
    if (!Object.hasOwn(context, "cloneTurnsMap") && /\bcloneTurnsMap\b/.test(code)
        && !code.includes("function cloneTurnsMap(")) {
      const cloneImpl = runInContext(`(() => {\n${section("function cloneTurnShallow(", "function isEphemeralProjectionItem(")}\nreturn { cloneTurnShallow, cloneTurnsMap };\n})()`, context);
      context.cloneTurnShallow = cloneImpl.cloneTurnShallow;
      context.cloneTurnsMap = cloneImpl.cloneTurnsMap;
    }
    // 依赖主题文件注册表的片段复用真实 theme-files.js 与磁盘上的 assets/harness/themes/*.json。
    const themeFileSymbols = [
      "THEME_FILE_SCHEMA_VERSION", "THEME_MANIFEST_PATH", "THEME_FILE_BASE_PATH", "THEME_ID_PATTERN",
      "appearanceContrastMin", "appearanceContrastMax", "DEFAULT_LIGHT_CONTRAST", "DEFAULT_DARK_CONTRAST",
      "fallbackThemePalette", "cloneThemeModePalette", "cloneThemeColors", "normalizeThemeModePalette",
      "parseThemeDocument", "serializeThemeDocument", "parseThemeManifest",
      "appearanceThemes", "defaultThemePresetId", "builtinThemesLoaded",
      "registerAppearanceThemes", "upsertAppearanceTheme", "removeAppearanceTheme", "resetAppearanceThemeRegistry",
      "listAppearanceThemes", "resolveThemePalette", "loadBuiltinThemes"
    ];
    if (!code.includes("const THEME_FILE_SCHEMA_VERSION =")
        && !code.includes("const appearanceContrastMin =")
        && themeFileSymbols.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      runInContext(themeFilesBootstrapCode(), context);
    }
    if (!Object.hasOwn(context, "clearPendingThemeOverrides") && /\bclearPendingThemeOverrides\(/.test(code)
        && !code.includes("function clearPendingThemeOverrides(")) {
      context.clearPendingThemeOverrides = () => {};
    }
    // 局部函数测试补齐真实入口的目录代次初值；专门测试服务变化时仍使用用例显式提供的状态。
    if (!Object.hasOwn(context, "nativeConnectionVersion") && /\bnativeConnectionVersion\b/.test(code))
      context.nativeConnectionVersion = 0;
    if (!Object.hasOwn(context, "syncSharedSettings") && /\bsyncSharedSettings\(/.test(code))
      context.syncSharedSettings = () => {};
    if (!Object.hasOwn(context, "selectedEffort") && /\bselectedEffort\b/.test(code))
      context.selectedEffort = "";
    // 实例设置新增的模型配置版本由入口模块初始化；源码片段测试只加载函数时也从同一初值开始。
    if (!Object.hasOwn(context, "modelSettingsVersion") && /\bmodelSettingsVersion\b/.test(code))
      context.modelSettingsVersion = 0;
    if (!Object.hasOwn(context, "modelSettingsVersionByKey")
        && /\b(modelSettingsVersionByKey|getModelSettingsVersion|bumpModelSettingsVersion)\b/.test(code)) {
      const versionMap = new Map();
      const normKey = key => (typeof key === "string" && key ? (key === "codex:local" ? "codex" : key) : "");
      context.modelSettingsVersionByKey = versionMap;
      if (!Object.hasOwn(context, "getModelSettingsVersion") && !code.includes("function getModelSettingsVersion(")) {
        context.getModelSettingsVersion = (key = "") => {
          const normalized = normKey(key);
          return normalized ? (versionMap.get(normalized) || 0) : 0;
        };
      }
      if (!Object.hasOwn(context, "bumpModelSettingsVersion") && !code.includes("function bumpModelSettingsVersion(")) {
        context.bumpModelSettingsVersion = key => {
          const normalized = normKey(key);
          if (!normalized) return 0;
          const next = (versionMap.get(normalized) || 0) + 1;
          versionMap.set(normalized, next);
          return next;
        };
      }
    }
    // 旧的局部函数用例默认没有独立客户端本机附件；专门验证该能力的用例必须注入真实附件状态。
    for (const [name, value] of Object.entries({
      composerLocalInputsPayload: () => [], composerLocalInputsSupported: () => false,
      composerCanAddLocalInputs: () => false, handleComposerLocalPasteShortcut: () => {}, unsupportedFiles: false,
    })) if (!Object.hasOwn(context, name)) context[name] = value;
    // 旧的局部函数用例默认没有定时发送：不声明能力、没有选定时间；专门验证定时发送的用例装入真实模块。
    for (const [name, value] of Object.entries({
      selectedScheduledAt: null, scheduledAtDrafts: new Map(), scheduledMessageDrafts: new Map(),
      queueAnchorDrafts: new Map(),
      setSelectedScheduledAt: next => context.selectedScheduledAt = next,
      scheduledMessagesSupported: () => false, renderScheduledMessages: () => {},
      reloadScheduledMessages: async () => {}, retireScheduledMessageRead: () => {},
    })) if (!Object.hasOwn(context, name)) context[name] = value;
    const coreStateSyncedSetters = new Set([
      "setSession", "setSidebar", "setConnected", "setBusy",
      "setNativeConnectionVersion", "setPageLeaving", "setStopping"
    ]);
    // 回归防护（P2-6）：VM 切片注入的 7 个 core/state.js 遗留 setter 均同步调用 syncCoreStateStore，
    // 确保 VM 内既有切片测试调用旧 setter 后，coreStateStore 也能收到最新状态快照与 revision。
    const coreStateSetterCode = (setter, field) => {
      if (setter === "setSession") {
        return `function setSession(value) { session = value; if (typeof syncCoreStateStore === "function") { const patch = { readOnly: Boolean(value?.readOnly === true || value?.device?.readOnly === true), deviceId: typeof value?.device?.id === "string" ? value.device.id : "" }; if (typeof value?.serverVersion === "string") patch.serverVersion = value.serverVersion; else if (typeof value?.version === "string") patch.serverVersion = value.version; if (typeof value?.appVersion === "string") patch.appVersion = value.appVersion; syncCoreStateStore(patch, "setSession"); } return session; }`;
      }
      if (setter === "setSidebar") {
        return `function setSidebar(value) { sidebar = value; if (typeof syncCoreStateStore === "function") syncCoreStateStore({ sidebar: value }, "setSidebar"); return sidebar; }`;
      }
      if (setter === "setNativeConnectionVersion") {
        return `function setNativeConnectionVersion(value) { nativeConnectionVersion = value; if (typeof syncCoreStateStore === "function") syncCoreStateStore({ nativeConnectionVersion: Number.isFinite(value) ? value : 0 }, "setNativeConnectionVersion"); return nativeConnectionVersion; }`;
      }
      return `function ${setter}(value) { ${field} = value; if (typeof syncCoreStateStore === "function") syncCoreStateStore({ ${field}: Boolean(value) }, ${JSON.stringify(setter)}); return ${field}; }`;
    };
    const declaredInCode = name => new RegExp(`\\b(?:function|const|let|var|class)\\s+${name}\\b`).test(code);
    const missing = name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\(`).test(code);
    // 回执测试使用真实的按请求登记、输入锁和页面归属；同一 VM 只装配一次，两个 iframe 分属两个 VM。
    const scopeNames = ["receiptSurfaceForLocation", "receiptSurface", "receiptStorageKey", "goalReceiptStorageKey", "receiptBelongsHere", "receiptOwnerKey",
      "receiptInView", "captureReceiptOwner", "receiptNotice", "syncReceiptActivity", "syncReceiptNotices",
      "beginReceiptActivity", "clearReceiptActivity", "receiptActivityForPayload", "receiptActivityForThread", "clearStoredReceipts"];
    const recordNames = ["allReceipts", "receiptById", "receiptForPayload", "reserveReceipt", "syncReceiptView", "syncReceiptSelection",
      "installReceipt", "removeReceipt", "retryReceipt", "stopReceiptChecks", "clearReceiptRegistry"];
    if ([...scopeNames, ...recordNames].some(n => new RegExp(`\\b${n}\\b`).test(code))) {
      for (const [k, v] of Object.entries({ pending: null, busy: false, sending: false, stopping: false, selectedId: null, session: null, creating: false,
        creationProject: "", creationInstanceId: "codex:local", creationBackend: "codex",
        syncNoticeOwner() {}, privateInputScope: v => v?.device?.id ? JSON.stringify([v.device.id, v.device.createdAtMs ?? null]) : null
      })) if (!Object.hasOwn(context, k) && !declaredInCode(k)) context[k] = v;
      for (const [name, field] of [["setPending","pending"],["setBusy","busy"],["setSending","sending"],["setStopping","stopping"]]) {
        if (!Object.hasOwn(context, name) && !declaredInCode(name)) {
          runInContext(
            coreStateSyncedSetters.has(name)
              ? coreStateSetterCode(name, field)
              : `function ${name}(value) { return ${field} = value; }`,
            context
          );
        }
      }
      for (const [path, names] of [["receipt-context", scopeNames], ["receipt-registry", recordNames]]) {
        if (names.every(k => Object.hasOwn(context, k))) continue;
        const real = runInContext(`(() => {${moduleText(`features/conversation/${path}.js`)}\nreturn {${names.join(",")}};})()`, context);
        for (const k of names) if (!Object.hasOwn(context, k)) context[k] = real[k];
      }
    }
    if (!Object.hasOwn(context, "queueSnapshotRemovedMessage")
        && /\bqueueSnapshotRemovedMessage\b/.test(code)
        && !code.includes("function queueSnapshotRemovedMessage(")) {
      context.queueSnapshotRemovedMessage = runInContext(
        `(() => {\n${section("function queueMessageIdentity(", "function queueMessageText(")}\nreturn queueSnapshotRemovedMessage;\n})()`,
        context
      );
    }
    if (!Object.hasOwn(context, "setApprovalSignature")
        && /\bsetApprovalSignature\b/.test(code)
        && !code.includes("function setApprovalSignature(")) {
      context.setApprovalSignature = (value, root = null) => {
        const target = root || (typeof context.getMainPaneRef === "function" ? context.getMainPaneRef("approvalArea") : null);
        if (target) target._paneApprovalSignature = value;
        if (Object.hasOwn(context, "approvalSignature")) context.approvalSignature = value;
        return value;
      };
    }
    if (!Object.hasOwn(context, "disconnectApprovalResizeObserver")
        && /\bdisconnectApprovalResizeObserver\b/.test(code)
        && !code.includes("function disconnectApprovalResizeObserver(")) {
      context.disconnectApprovalResizeObserver = (root = null) => {
        const target = root || (typeof context.getMainPaneRef === "function" ? context.getMainPaneRef("approvalArea") : null);
        target?._approvalCommandResizeObserver?.disconnect?.();
        if (target) target._approvalCommandResizeObserver = null;
        if (context.approvalResizeObserver) {
          context.approvalResizeObserver.disconnect?.();
          context.approvalResizeObserver = null;
        }
      };
    }
    // 统一输入组件复用真实 ui/input.js（需先于 ui/menu-parts.js 注入，供 createMenuSearch 复用 createSearchInput）；显式注入的用例桩优先。
    const menuParts = ["createMenuSurface", "createMenuDescription", "createMenuTitle", "createMenuGroupLabel", "createMenuEmpty",
      "createMenuGroup", "createMenuSeparator", "createMenuItem", "createMenuSearch", "createMenuButton", "createMenuHelp",
      "shouldShowMenuSearch"];
    const needsMenuParts = menuParts.some(missing);
    const inputParts = [
      "INPUT_HEIGHTS", "INPUT_WIDTHS", "INPUT_SIZES",
      "createTextInput", "applyTextInput",
      "createActionInput", "applyActionInput",
      "createSearchInput", "applySearchInput",
      "createUnitInput", "applyUnitInput",
      "createTextarea", "applyTextarea"
    ];
    if (needsMenuParts || inputParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/input.js")}\nreturn { ${inputParts.join(", ")} };\n})()`, context);
      for (const name of inputParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    // 菜单渲染片段复用真实公共内容组件；显式注入的用例桩优先，DOM/图标依赖沿用当前 VM 的提供者。
    if (needsMenuParts) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/menu-parts.js")}\nreturn { ${menuParts.join(", ")} };\n})()`, context);
      for (const name of menuParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const switchParts = ["createSwitch", "applySwitch", "setSwitchState"];
    if (switchParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/switch.js")}\nreturn { ${switchParts.join(", ")} };\n})()`, context);
      for (const name of switchParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const checkboxParts = ["createCheckbox", "applyCheckbox", "setCheckboxState"];
    if (checkboxParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/checkbox.js")}\nreturn { ${checkboxParts.join(", ")} };\n})()`, context);
      for (const name of checkboxParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const badgeParts = ["BADGE_VARIANTS", "BADGE_SIZES", "createBadge", "applyBadge", "setBadgeVariant"];
    if (badgeParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/badge.js")}\nreturn { ${badgeParts.join(", ")} };\n})()`, context);
      for (const name of badgeParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const segmentedParts = ["SEGMENTED_SIZES", "createSegmented", "applySegmented", "setSegmentedValue"];
    if (segmentedParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/segmented.js")}\nreturn { ${segmentedParts.join(", ")} };\n})()`, context);
      for (const name of segmentedParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const overlayParts = [
      "WORKSPACE_READER_SELECTOR", "eventPathNodes", "pathContainsNode", "pathMatchesSelector",
      "resolveOverlayOwnerPaneId", "resolvePaneFromEvent", "registerOverlay", "unregisterOverlay",
      "dismissOverlaysOutside", "dismissUnfocusedOverlays", "closeOverlaysForOwner", "handleOverlayEscape", "getOpenOverlaySnapshot"
    ];
    if (overlayParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const defaults = {
        activeDateTimePicker: null, closeDateTimePicker: () => {}, isDateTimeOwnedPopup: () => false,
        activePopup: null, closePopup: () => {}, hasPendingPopup: () => false, conversationPaneFromNode: () => null,
        getFocusedConversationPane: () => null,
      };
      for (const [k, v] of Object.entries(defaults)) if (!Object.hasOwn(context, k)) context[k] = v;
      const implementations = runInContext(`(() => {\n${moduleText("core/overlay-coordinator.js")}\nreturn { ${overlayParts.join(", ")} };\n})()`, context);
      for (const name of overlayParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const sessionModelParts = [
      "createSessionLifecycleState", "isEphemeralSideSession", "resolveAvailabilityFromThread",
      "isSessionMissing", "isSessionMissingChecking", "isSessionExpired",
      "isSessionClosed", "isSessionHardEnded", "isSessionEnded", "canSessionAcceptEvents",
      "canSessionReadHistory", "isSessionReadOnlyByLifecycle", "resolveSessionBodyPlaceholder",
      "resolveSessionComposerMode", "applySideIdleReleasedToThread", "reduceSessionLifecycle",
      "acquireSessionLease", "releaseSessionLease", "getSessionLeaseCount", "getSessionLeaseOwners",
      "isMissingThreadErrorForSession", "mergeThreadMetaEvent", "isVersionedQueueSnapshot",
      "evaluateQueueSnapshot", "reconcileThreadReadSnapshot",
      "stripLiveThreadFields", "subscribeSessionStore", "publishSessionStoreUpdate"
    ];
    if (sessionModelParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("features/conversation/session-model.js")}\nreturn { ${sessionModelParts.join(", ")} };\n})()`, context);
      for (const name of sessionModelParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const displayLabelsParts = [
      "REASONING_EFFORT_FIELD_LABEL", "REASONING_EFFORT_ORDER", "effortLabels",
      "normalizeReasoningEffortValue", "canonicalizeReasoningEffortValue",
      "formatReasoningEffortLabel", "buildReasoningEffortOptions"
    ];
    if (displayLabelsParts.some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("display-labels.js")}\nreturn { ${displayLabelsParts.join(", ")} };\n})()`, context);
      const resolveRuntimeLabels = () => (context.effortLabels && typeof context.effortLabels === "object"
        ? { ...implementations.effortLabels, ...context.effortLabels }
        : implementations.effortLabels);
      for (const name of displayLabelsParts) {
        if (Object.hasOwn(context, name) || declaredInCode(name)) continue;
        if (name === "formatReasoningEffortLabel") {
          context[name] = (value, opts) => {
            const safe = opts && typeof opts === "object" ? opts : {};
            return implementations.formatReasoningEffortLabel(value, { labels: resolveRuntimeLabels(), ...safe });
          };
        } else if (name === "buildReasoningEffortOptions") {
          context[name] = (supported, opts) => {
            const safe = opts && typeof opts === "object" ? opts : {};
            return implementations.buildReasoningEffortOptions(supported, { labels: resolveRuntimeLabels(), ...safe });
          };
        } else {
          context[name] = implementations[name];
        }
      }
    }
    const skillPathParts = [
      "SKILL_MD_PATH_RE", "WINDOWS_DRIVE_PATH_RE", "WSL_UNC_PATH_RE", "POSIX_ABS_PATH_RE",
      "normalizeSkillFilePath", "canonicalSkillPathKey", "isOpenableSkillPath",
      "decodeLocalSkillUri", "resolveMessageSkillPath", "isLocalSkillReferenceHref"
    ];
    if (skillPathParts.some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("skill-path.js")}\nreturn { ${skillPathParts.join(", ")} };\n})()`, context);
      for (const name of skillPathParts) if (!Object.hasOwn(context, name) && !declaredInCode(name)) context[name] = implementations[name];
    }
    const fileMentionsParts = [
      "MAX_FILE_MENTIONS", "normalizeFileMentionPath", "parseFileMentionPath", "formatFileMentionToken",
      "extractInlineFileMentionPaths", "computeFileMentionDisplayMap", "normalizeFileMentionEntry",
      "serializeFileMentionDraftEntry", "sameFileMentionsList", "isMentionOwnedByInlineFileMentions"
    ];
    const needsFileMentions = fileMentionsParts.some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))
      || (!Object.hasOwn(context, "validOptionalFileMentions") && /\bvalidOptionalFileMentions\b/.test(code));
    if (needsFileMentions) {
      const implementations = runInContext(`(() => {\n${moduleText("features/composer/file-mentions.js")}\nreturn { ${fileMentionsParts.join(", ")} };\n})()`, context);
      for (const name of fileMentionsParts) if (!Object.hasOwn(context, name) && !declaredInCode(name)) context[name] = implementations[name];
    }
    if (!Object.hasOwn(context, "fileMentionDrafts") && !declaredInCode("fileMentionDrafts") && /\bfileMentionDrafts\b/.test(code)) {
      context.fileMentionDrafts = new Map();
    }
    if (!Object.hasOwn(context, "selectedFileMentions") && !declaredInCode("selectedFileMentions") && /\bselectedFileMentions\b/.test(code)) {
      context.selectedFileMentions = [];
    }
    if (workspaceReadEndpointsCode
        && ["WORKSPACE_READ_ENDPOINTS", "WORKSPACE_READ_ENDPOINT_BY_PATH"].some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${workspaceReadEndpointsCode}\nreturn { WORKSPACE_READ_ENDPOINTS, WORKSPACE_READ_ENDPOINT_BY_PATH };\n})()`, context);
      for (const name of ["WORKSPACE_READ_ENDPOINTS", "WORKSPACE_READ_ENDPOINT_BY_PATH"]) {
        if (!Object.hasOwn(context, name) && !declaredInCode(name)) context[name] = implementations[name];
      }
    }
    if (!Object.hasOwn(context, "validOptionalFileMentions") && !declaredInCode("validOptionalFileMentions") && /\bvalidOptionalFileMentions\b/.test(code)) {
      context.validOptionalFileMentions = value => {
        if (value == null) return true;
        if (!Array.isArray(value) || value.length > context.MAX_FILE_MENTIONS) return false;
        return value.every(entry => Boolean(context.normalizeFileMentionEntry(entry)));
      };
    }
    const quoteModelParts = [
      "MAX_QUOTES", "MAX_INLINE_QUOTES", "MAX_INLINE_QUOTE_CHARS", "MAX_SINGLE_QUOTE_CHARS", "MAX_TOTAL_QUOTE_CHARS",
      "isGoalSlashPrompt", "isLeadingSlashSkillPrompt", "isInlineQuoteCandidate", "formatInlineQuoteToken",
      "normalizeWorkspaceRelativePath", "normalizeQuoteInput", "normalizeInlineQuoteEntry",
      "serializeInlineQuoteDraftEntry", "sameInlineQuotesList", "sameQuotesList", "serializeQuotesPayload",
      "splitQuotesByPlacement", "reconcileInlineQuotesForPlainEdit", "extractEditableQuotesFromItem"
    ];
    const needsQuoteModel = quoteModelParts.some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))
      || (!Object.hasOwn(context, "validOptionalInlineQuotes") && /\bvalidOptionalInlineQuotes\b/.test(code))
      || missing("composerInputContent") || missing("queuedMessageInputDraft");
    if (needsQuoteModel) {
      const implementations = runInContext(`(() => {\n${moduleText("features/quotes/model.js")}\nreturn { ${quoteModelParts.join(", ")} };\n})()`, context);
      for (const name of quoteModelParts) if (!Object.hasOwn(context, name) && !declaredInCode(name)) context[name] = implementations[name];
    }
    if (!Object.hasOwn(context, "inlineQuoteDrafts") && !declaredInCode("inlineQuoteDrafts") && /\binlineQuoteDrafts\b/.test(code)) {
      context.inlineQuoteDrafts = new Map();
    }
    if (!Object.hasOwn(context, "selectedInlineQuotes") && !declaredInCode("selectedInlineQuotes") && /\bselectedInlineQuotes\b/.test(code)) {
      context.selectedInlineQuotes = [];
    }
    if (!Object.hasOwn(context, "validOptionalInlineQuotes") && !declaredInCode("validOptionalInlineQuotes") && /\bvalidOptionalInlineQuotes\b/.test(code)) {
      context.validOptionalInlineQuotes = value => {
        if (value == null) return true;
        if (!Array.isArray(value) || value.length > context.MAX_INLINE_QUOTES) return false;
        return value.every(entry => Boolean(context.normalizeInlineQuoteEntry(entry)));
      };
    }
    if (!Object.hasOwn(context, "validInlineQuoteSelection") && !declaredInCode("validInlineQuoteSelection") && /\bvalidInlineQuoteSelection\b/.test(code)) {
      context.validInlineQuoteSelection = value => Array.isArray(value)
        && value.length <= context.MAX_INLINE_QUOTES
        && value.every(entry => Boolean(context.normalizeInlineQuoteEntry(entry)));
    }
    if (!Object.hasOwn(context, "goalEditPendingFor") && !declaredInCode("goalEditPendingFor") && /\bgoalEditPendingFor\b/.test(code)) {
      context.goalEditPendingFor = threadId => {
        if (!threadId) return null;
        if (context.goalEditPendings instanceof Map && context.goalEditPendings.has(threadId)) return context.goalEditPendings.get(threadId);
        return context.goalEditPending?.payload?.threadId === threadId ? context.goalEditPending : null;
      };
    }
    if (!Object.hasOwn(context, "goalEditDraftFor") && !declaredInCode("goalEditDraftFor") && /\bgoalEditDraftFor\b/.test(code)) {
      context.goalEditDraftFor = threadId => {
        if (!threadId) return null;
        if (context.goalEditDrafts instanceof Map && context.goalEditDrafts.has(threadId)) return context.goalEditDrafts.get(threadId);
        return context.goalEditDraft?.threadId === threadId ? context.goalEditDraft : null;
      };
    }
    if (!Object.hasOwn(context, "goalEditReceiptRequestFor") && !declaredInCode("goalEditReceiptRequestFor") && /\bgoalEditReceiptRequestFor\b/.test(code)) {
      context.goalEditReceiptRequestFor = threadId => {
        if (!threadId) return null;
        if (context.goalEditReceiptRequests instanceof Map && context.goalEditReceiptRequests.has(threadId)) return context.goalEditReceiptRequests.get(threadId);
        return null;
      };
    }
    if (!Object.hasOwn(context, "cancelPendingOptimization") && !declaredInCode("cancelPendingOptimization") && /\bcancelPendingOptimization\b/.test(code)) {
      context.cancelPendingOptimization = () => {};
    }
    if (!Object.hasOwn(context, "currentSendShortcutMode") && !declaredInCode("currentSendShortcutMode") && /\bcurrentSendShortcutMode\b/.test(code)) {
      context.currentSendShortcutMode = () => typeof context.normalizeSendShortcut === "function"
        ? context.normalizeSendShortcut(context.sharedSettingsState?.settings?.sendShortcut)
        : (context.sharedSettingsState?.settings?.sendShortcut === "enter" ? "enter" : "ctrl_enter");
    }
    if (!Object.hasOwn(context, "currentSessionSendMode") && !declaredInCode("currentSessionSendMode") && /\bcurrentSessionSendMode\b/.test(code)) {
      context.currentSessionSendMode = () => context.sharedSettingsState?.settings?.sessionSendMode || "queue";
    }
    if (!Object.hasOwn(context, "syncProductLogos") && !declaredInCode("syncProductLogos") && /\bsyncProductLogos\b/.test(code)) {
      context.syncProductLogos = () => {};
    }
    if (!Object.hasOwn(context, "syncCurrentAndroidSystemBars") && !declaredInCode("syncCurrentAndroidSystemBars") && /\bsyncCurrentAndroidSystemBars\b/.test(code)) {
      context.syncCurrentAndroidSystemBars = () => {};
    }
    if (!Object.hasOwn(context, "isAndroidContainer") && !declaredInCode("isAndroidContainer") && /\bisAndroidContainer\b/.test(code)) {
      context.isAndroidContainer = () => false;
    }
    if (!Object.hasOwn(context, "models") && !declaredInCode("models") && /\bmodels\b/.test(code)) {
      context.models = [];
    }
    if (!Object.hasOwn(context, "modelsLoadedAt") && !declaredInCode("modelsLoadedAt") && /\bmodelsLoadedAt\b/.test(code)) {
      context.modelsLoadedAt = 0;
    }
    if (!Object.hasOwn(context, "modelsPromise") && !declaredInCode("modelsPromise") && /\bmodelsPromise\b/.test(code)) {
      context.modelsPromise = null;
    }
    if (!Object.hasOwn(context, "clearPaneEditingQueuedMessages") && !declaredInCode("clearPaneEditingQueuedMessages") && /\bclearPaneEditingQueuedMessages\b/.test(code)) {
      context.clearPaneEditingQueuedMessages = () => {};
    }
    if (!Object.hasOwn(context, "clearQueueReorders") && !declaredInCode("clearQueueReorders") && /\bclearQueueReorders\b/.test(code)) {
      context.clearQueueReorders = () => {};
    }
    if (!Object.hasOwn(context, "clearAllGoalEditState") && !declaredInCode("clearAllGoalEditState") && /\bclearAllGoalEditState\b/.test(code)) {
      context.clearAllGoalEditState = () => {};
    }
    if (!Object.hasOwn(context, "activePaneBackend") && !declaredInCode("activePaneBackend") && /\bactivePaneBackend\b/.test(code)) {
      context.activePaneBackend = () => (typeof context.activeBackend === "function" ? context.activeBackend() : "codex");
    }
    if (
      !declaredInCode("MOTION_ENTER_MS")
      && /\b(?:MOTION_EXIT_RATIO|MOTION_EXIT_MIN_MS|MOTION_ENTER_MS|MOTION_EXIT_MS|MOTION_ENTER_FALLBACK_MS|MOTION_EXIT_FALLBACK_MS|PANEL_EXIT_RATIO|PANEL_EXIT_MIN_DURATION_MS|computePanelExitDurationMs|MOBILE_SCREEN_ENTER_DURATION_MS|MOBILE_SCREEN_EXIT_DURATION_MS|MOBILE_SCREEN_DURATION_MS|MOBILE_SCREEN_FALLBACK_MS|MOBILE_SCREEN_ENTER_FALLBACK_MS|MOBILE_SCREEN_VISIBLE_CLASS|MOBILE_SCREEN_ROUTE_KEYS|prefersReducedMotion|canAnimateMotion|waitForMotionEnd|clearMobileScreenRoutes|stripRelatedReturnToParent|acquireWorkspaceInertLock|releaseWorkspaceInertLock|enterMobileScreen|exitMobileScreen|cancelMobileScreenExit|hasTopModalOrPopup|restoreMobileScreenFocus|trapMobileScreenTabFocus|bindDialogBackdropClose|createModalDialog|confirmAction|openSettingsPrompt|notice|syncNoticeOwner)\b/.test(code)
    ) {
      const stripEs = src => src
        .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
        .replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");
      const motionBody = stripEs(moduleText("ui/motion.js"));
      const mobileScreenBody = stripEs(moduleText("ui/mobile-screen.js"));
      const exported = runInContext(
        `(() => {\n${motionBody}\n${mobileScreenBody}\nreturn { MOTION_EXIT_RATIO, MOTION_EXIT_MIN_MS, MOTION_ENTER_MS, MOTION_EXIT_MS, MOTION_ENTER_FALLBACK_MS, MOTION_EXIT_FALLBACK_MS, PANEL_EXIT_RATIO, PANEL_EXIT_MIN_DURATION_MS, computePanelExitDurationMs, MOBILE_SCREEN_ENTER_DURATION_MS, MOBILE_SCREEN_EXIT_DURATION_MS, MOBILE_SCREEN_DURATION_MS, MOBILE_SCREEN_FALLBACK_MS, MOBILE_SCREEN_ENTER_FALLBACK_MS, MOBILE_SCREEN_VISIBLE_CLASS, MOBILE_SCREEN_ROUTE_KEYS, prefersReducedMotion, canAnimateMotion, waitForMotionEnd, clearMobileScreenRoutes, stripRelatedReturnToParent, acquireWorkspaceInertLock, releaseWorkspaceInertLock, enterMobileScreen, exitMobileScreen, cancelMobileScreenExit, hasTopModalOrPopup, restoreMobileScreenFocus, trapMobileScreenTabFocus };\n})()`,
        context
      );
      for (const [key, value] of Object.entries(exported)) {
        if (!Object.hasOwn(context, key) && !declaredInCode(key)) context[key] = value;
      }
    }
    if (!Object.hasOwn(context, "finishSideCreationExit") && !declaredInCode("finishSideCreationExit") && /\bfinishSideCreationExit\b/.test(code)) {
      if (!Object.hasOwn(context, "sideCreationExitHandle") && !declaredInCode("sideCreationExitHandle")) context.sideCreationExitHandle = null;
      context.finishSideCreationExit = runInContext(
        `(() => {\n${section("function finishSideCreationExit(", "function rememberRelatedView(")}\nreturn finishSideCreationExit;\n})()`,
        context
      );
    }
    if (!Object.hasOwn(context, "reconcileSelectedThread") && !declaredInCode("reconcileSelectedThread") && /\breconcileSelectedThread\b/.test(code)) {
      context.reconcileSelectedThread = () => {};
    }
    if (!Object.hasOwn(context, "cancelPendingFileContextMenu") && !declaredInCode("cancelPendingFileContextMenu") && /\bcancelPendingFileContextMenu\b/.test(code)) {
      context.cancelPendingFileContextMenu = () => {};
    }
    if (!Object.hasOwn(context, "resolveWorkspaceFileMenuMeta") && !declaredInCode("resolveWorkspaceFileMenuMeta") && /\bresolveWorkspaceFileMenuMeta\b/.test(code)) {
      context.resolveWorkspaceFileMenuMeta = runInContext(
        `(() => {\n${section("function resolveWorkspaceFileMenuMeta(", "function prefetchWorkspaceFileContextMenu(")}\nreturn resolveWorkspaceFileMenuMeta;\n})()`,
        context
      );
    }
    if (!Object.hasOwn(context, "prefetchWorkspaceFileContextMenu") && !declaredInCode("prefetchWorkspaceFileContextMenu") && /\bprefetchWorkspaceFileContextMenu\b/.test(code)) {
      context.prefetchWorkspaceFileContextMenu = () => {};
    }
    if (!Object.hasOwn(context, "cancelPopupSubmenuPreloads") && !declaredInCode("cancelPopupSubmenuPreloads") && /\bcancelPopupSubmenuPreloads\b/.test(code)) {
      context.cancelPopupSubmenuPreloads = popup => {
        if (!popup?.submenuPreloads) return;
        for (const entry of popup.submenuPreloads.values()) entry.controller?.abort?.();
        popup.submenuPreloads.clear();
      };
    }
    if (!Object.hasOwn(context, "isPointerActionClick") && !declaredInCode("isPointerActionClick") && /\bisPointerActionClick\b/.test(code)) {
      context.isPointerActionClick = event => (typeof event?.pointerType === "string" && event.pointerType !== "") || (event?.detail || 0) > 0;
    }
    if (!Object.hasOwn(context, "hasPendingPopup") && !declaredInCode("hasPendingPopup") && /\bhasPendingPopup\b/.test(code)) {
      context.hasPendingPopup = () => false;
    }
    if (!Object.hasOwn(context, "promptEditorState") && !declaredInCode("promptEditorState") && /\bpromptEditorState\b/.test(code)) {
      const impl = runInContext(`(() => {\n${section("function promptEditorState(prompt) {", "function skillToken(")}\nreturn promptEditorState;\n})()`, context);
      context.promptEditorState = impl;
    }
    const composerRulesParts = [
      "isPersistentSideThread", "supportsSessionGoalComposer", "sessionHasUnfinishedGoal",
      "isThreadOwnedElsewhere", "isThreadReleasableElsewhere", "externalHolderLabelFor",
      "isSideThreadExpired", "supportedModelEffortsFor", "resolveFastRequestModel",
      "isOpenableSkillPath", "normalizeSkillFilePath", "canonicalSkillPathKey", "parsePastedCodexSkills",
      "isFastModelSupported", "evaluateFastModePolicy", "scheduleInputValueMs",
      "minScheduledAtMs", "maxScheduledAtMs", "buildSchedulePresets",
      "SLASH_COMMAND_ALIASES", "readSlashQuery", "tokenizeSlashText", "compactSlashText", "scoreSlashField",
      "scoreSlashDescription", "scoreSlashCandidate", "recordSlashSuppression", "evaluateSlashSuppression",
      "parseGoalPrefix", "resolveTypedGoalPrefix", "resolveSessionSkillContext", "resolveSessionSkillList",
      "classifyInlineSendFailure", "fitFloatingModelMenu", "fitFloatingApprovalArea",
      "buildComposerAddMenuOptions",
      "SEND_SHORTCUT_MODES", "SESSION_SEND_MODES", "normalizeSendShortcut", "normalizeSessionSendMode",
      "formatSendShortcutLabels", "resolveSendShortcutAction", "resolveEffectiveSessionSendMode",
      "isTouchOnlyShortcutEnvironment",
      "shouldResetComposerModelChoice"
    ];
    if (composerRulesParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      if (!Object.hasOwn(context, "MODEL_MENU_MIN_WIDTH")) context.MODEL_MENU_MIN_WIDTH = 250;
      if (!Object.hasOwn(context, "MODEL_MENU_MAX_WIDTH")) context.MODEL_MENU_MAX_WIDTH = 350;
      if (!Object.hasOwn(context, "menuHorizontalLeft")) {
        const posImpl = runInContext(`(() => {\n${moduleText("ui/position.js")}\nreturn { menuHorizontalLeft };\n})()`, context);
        context.menuHorizontalLeft = posImpl.menuHorizontalLeft;
      }
      const implementations = runInContext(`(() => {\n${moduleText("skill-path.js")}\n${moduleText("features/composer/composer-rules.js")}\nreturn { ${composerRulesParts.join(", ")} };\n})()`, context);
      for (const name of composerRulesParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const elicitationParts = [
      "toggleQuestionClass",
      "splitQuestionOptionDisplay", "appendQuestionOptionLabel", "questionLeadText", "pairElicitationQuestions",
      "effectiveQuestionCount", "appendQuestionHeader", "createQuestionFieldHead",
      "syncQuestionOptionState", "createQuestionOptionRow",
      "elicitationContent", "renderElicitationForm"
    ];
    const needsElicitation = elicitationParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code));
    if (needsElicitation && inputParts.some(name => !Object.hasOwn(context, name))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/input.js")}\nreturn { ${inputParts.join(", ")} };\n})()`, context);
      for (const name of inputParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const buttonParts = ["BUTTON_HEIGHTS", "BUTTON_MIN_WIDTHS", "BUTTON_SIZES", "BUTTON_VARIANTS",
      "createButton", "applyButton", "setButtonLabel", "setButtonLoading"];
    const dialogParts = ["bindDialogBackdropClose", "createModalDialog"];
    const needsDialog = dialogParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code));
    const stateBlockParts = ["STATE_BLOCK_KINDS", "STATE_BLOCK_DENSITIES", "createStateBlock", "updateStateBlock"];
    const needsStateBlock = stateBlockParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code));
    const datetimeParts = ["DATETIME_HEIGHTS", "DATETIME_SIZES", "DATETIME_MODES", "DATETIME_TRIGGER_MODES", "activeDateTimePicker",
      "createDateTimePicker", "setDateTimeValue", "setDateTimeBounds", "setDateTimeInvalid", "setDateTimePresets",
      "openDateTimePicker", "closeDateTimePicker", "fitDateTimePicker", "isDateTimeOwnedPopup"];
    const needsDatetime = datetimeParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code));
    if (needsElicitation || needsDatetime || needsDialog || needsStateBlock || buttonParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/button.js")}\nreturn { ${buttonParts.join(", ")} };\n})()`, context);
      for (const name of buttonParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    if (needsElicitation) {
      const implementations = runInContext(`(() => {\n${moduleText("features/elicitation-form.js")}\nreturn { ${elicitationParts.join(", ")} };\n})()`, context);
      for (const name of elicitationParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const approvalDeckParts = [
      "closeApprovalDeckOverlays", "closeAllApprovalDeckOverlays", "restoreAllComposerFocusApprovalDecks",
      "expandComposerForApprovalEditing", "getApprovalPanelMode", "hasActiveApprovalRequests",
      "setApprovalPanelMode", "collectExistingApprovalCards", "resetApprovalPanelState",
      "applyCompactApprovalDeck"
    ];
    if (approvalDeckParts.some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("features/approval-deck.js")}\nreturn { ${approvalDeckParts.join(", ")} };\n})()`, context);
      for (const name of approvalDeckParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    if (needsDialog) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/dialog.js")}\nreturn { ${dialogParts.join(", ")} };\n})()`, context);
      for (const name of dialogParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    if (needsStateBlock) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/state-block.js")}\nreturn { ${stateBlockParts.join(", ")} };\n})()`, context);
      for (const name of stateBlockParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    // 统一日期时间组件复用真实 ui/datetime.js；显式注入的用例桩优先，activeDateTimePicker 以实时 getter 暴露。
    if (needsDatetime) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/datetime.js")}\nreturn { get activeDateTimePicker() { return activeDateTimePicker; }, ${datetimeParts.filter(n => n !== "activeDateTimePicker").join(", ")} };\n})()`, context);
      for (const name of datetimeParts) {
        if (Object.hasOwn(context, name)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(implementations, name);
        if (descriptor) Object.defineProperty(context, name, { ...descriptor, configurable: true, enumerable: true });
      }
    }
    // 会话切换与侧边聚焦片段共用真实的一次性末尾定位；请求状态在同一 VM 内共享，不用空桩掩盖异步焦点问题。
    const promptFocus = ["focusPromptEnd", "requestPromptEndFocus", "syncRequestedPromptEndFocus"];
    if (promptFocus.some(missing) && !code.includes("function focusPromptEnd(")) {
      const implementations = runInContext(`(() => {\n${section("function promptHasContent(", "function skillToken(")}
        return { ${promptFocus.join(", ")} };\n})()`, context);
      for (const name of promptFocus) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const promptArbitrator = ["focusPromptEditor", "blurPromptForApproval"];
    if (promptArbitrator.some(missing) && !code.includes("function focusPromptEditor(")) {
      const promptEditorText = moduleText("features/composer/prompt-editor.js");
      const startIdx = promptEditorText.indexOf("function focusPromptEditor(");
      if (startIdx >= 0) {
        const implementations = runInContext(`(() => {\n${promptEditorText.slice(startIdx)}\nreturn { ${promptArbitrator.join(", ")} };\n})()`, context);
        for (const name of promptArbitrator) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
      }
    }
    const definitions = [];
    if (missing("applySidebarThreadOwnership")) {
      if (!Object.hasOwn(context, "sidebar")) context.sidebar = null;
      if (!Object.hasOwn(context, "sidebarVersion")) context.sidebarVersion = 0;
      definitions.push(section("function forEachSidebarThread(", "function normalizeTurnOutcome("));
    }
    const formatNames = [
      "formatTokenCount", "formatExactTokenCount", "formatDuration", "formatDurationMs",
      "formatQuotaResetCompact", "formatQuotaResetDetailed", "formatDateTime", "formatDate",
      "formatTimeOnly", "formatDateTimeLocalInput", "formatResponsiveDateTimeParts",
      "formatScheduledTime", "formatMessageTimestamp"
    ];
    if (["sessionAttentionState", "sessionScheduledLabel", "sessionWaitingLabel", "sessionStatusPresentation",
      "sessionScheduledTimeLabel", "normalizeSessionStatus"].some(missing)) {
      // 状态展示复用真实后台任务规范化与统一时间格式化，片段测试也装配同一依赖，不能用空桩隐藏优先级或时间问题。
      const format = runInContext(`(() => {${moduleText("format.js")}
        return { ${formatNames.join(", ")} };})()`, context);
      for (const name of formatNames) if (!Object.hasOwn(context, name)) context[name] = format[name];
      const background = runInContext(`(() => {${moduleText("background-tasks.js")}
        return { normalizeBackgroundTasks, backgroundTaskCount };})()`, context);
      for (const name of ["normalizeBackgroundTasks", "backgroundTaskCount"])
        if (!Object.hasOwn(context, name)) context[name] = background[name];
      definitions.push(moduleText("session-status.js"));
    }
    if (missing("localAppearance")) {
      if (!Object.hasOwn(context, "builtinThemesLoaded") && !code.includes("let builtinThemesLoaded ="))
        context.builtinThemesLoaded = true;
      if (!Object.hasOwn(context, "pendingThemeHydration") && !code.includes("let pendingThemeHydration ="))
        context.pendingThemeHydration = null;
      definitions.push(section("function localAppearance(", "function legacySharedAppearance("));
    }
    if (formatNames.some(missing)) {
      const format = runInContext(`(() => {${moduleText("format.js")}
        return { ${formatNames.join(", ")} };})()`, context);
      for (const name of formatNames) if (!Object.hasOwn(context, name)) context[name] = format[name];
    }
    if (["normalizeBackgroundTasks", "backgroundTaskCount"].some(missing)) {
      const background = runInContext(`(() => {${moduleText("background-tasks.js")}
        return { normalizeBackgroundTasks, backgroundTaskCount };})()`, context);
      for (const name of ["normalizeBackgroundTasks", "backgroundTaskCount"])
        if (!Object.hasOwn(context, name)) context[name] = background[name];
    }
    const sessionIdCopyParts = ["formatSessionIdForCopy", "copySessionId"];
    if (sessionIdCopyParts.some(name => !Object.hasOwn(context, name) && !declaredInCode(name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const sessionIdCopy = runInContext(`(() => {\n${moduleText("session-id-copy.js")}\nreturn { ${sessionIdCopyParts.join(", ")} };\n})()`, context);
      for (const name of sessionIdCopyParts) {
        if (!Object.hasOwn(context, name) && !declaredInCode(name)) context[name] = sessionIdCopy[name];
      }
    }
    // 接入 Antigravity 后，被截取片段会引用下列跨区间辅助函数；默认装入真实实现，用例显式提供的同名桩优先。
    const define = (name, start, end) => {
      if (!Object.hasOwn(context, name)) definitions.push(section(start, end));
    };
    if (missing("composerInputContent") || missing("queuedMessageInputDraft")) {
      if (!Object.hasOwn(context, "composerPrompt") && !declaredInCode("composerPrompt")) {
        definitions.push(section("function composerPrompt(", "function resizeEditorInput("));
      } else if (missing("serializeComposerPromptParts")) {
        definitions.push(section("function serializeComposerPromptParts(", "function resizeEditorInput("));
      }
      if (!Object.hasOwn(context, "composerRemoteAttachmentSources")) context.composerRemoteAttachmentSources = () => [];
      if (!Object.hasOwn(context, "composerRemoteFileSources")) context.composerRemoteFileSources = () => [];
      definitions.push(moduleText("features/composer/input-content.js"));
    } else if (missing("serializeComposerPromptParts")) {
      if (!Object.hasOwn(context, "composerPrompt") && !declaredInCode("composerPrompt")) {
        definitions.push(section("function composerPrompt(", "function resizeEditorInput("));
      } else {
        definitions.push(section("function serializeComposerPromptParts(", "function resizeEditorInput("));
      }
    }
    if (missing("operationErrorState")) define("operationErrorState", "function operationErrorState(", "function receiptResultState(");
    if (missing("receiptResultState")) define("receiptResultState", "function receiptResultState(", "async function api(");
    if (missing("conversationBackend") || missing("claudeThreadId") || missing("antigravityThreadId")) {
      define("claudeThreadId", "function claudeThreadId(", "function antigravityThreadId(");
      define("antigravityThreadId", "function antigravityThreadId(", "function activeBackend(");
    }
    if (missing("conversationBackend")) define("conversationBackend", "function conversationBackend(", "function privateInputScope(");
    if (missing("isAntigravity"))
      definitions.push('function isAntigravity() { return typeof activeBackend === "function" && activeBackend() === "antigravity"; }');
    if (missing("sidebarSummaryForId")) {
      if (!Object.hasOwn(context, "sidebar")) context.sidebar = null;
      definitions.push(section("function sidebarSummaryForId(", "function availableSessionInstances("));
    }
    const catalogResourceHelpers = [
      "awaitCatalogReplacement", "createTimestampedMemoryCache",
      "createCatalogBackoff", "createSingleFlightTracker"
    ];
    if (catalogResourceHelpers.some(missing)) {
      const resourceImpl = runInContext(
        `(() => {\n${moduleText("features/composer/catalog-resource.js")}\nreturn { ${catalogResourceHelpers.join(", ")} };\n})()`,
        context
      );
      for (const name of catalogResourceHelpers) {
        if (!Object.hasOwn(context, name)) context[name] = resourceImpl[name];
      }
    }
    if (missing("deriveSlashMenuViewState")) {
      definitions.push(section("function deriveSlashMenuViewState(", "function classifyInlineSendFailure("));
    }
    if (missing("projectSkillCatalogRecord")) {
      definitions.push(section("function projectSkillCatalogRecord(", "function readSkillsForScope("));
    }
    if (missing("readSkillsForScope")) {
      definitions.push(section("function readSkillsForScope(", "function skillCatalogPending("));
    }
    const skillContextHelpers = [
      "isSkillTargetWritable", "resolveSkillTargetContext", "readSkillCatalogRecordForContext"
    ];
    if (skillContextHelpers.some(missing)) {
      if (!Object.hasOwn(context, "resolveSessionSkillContext") && !code.includes("function resolveSessionSkillContext(")) {
        definitions.push(section("function resolveSessionSkillContext(", "function resolveSessionSkillList("));
      }
      definitions.push(moduleText("features/composer/skill-context.js"));
    }
    const modelCatalogHelpers = [
      "validModelCatalogSnapshot", "normalizeCachedModelCatalog", "modelCatalogCacheKey",
      "hasPersistentModelCatalogReader", "captureModelCatalogRestoreState", "restoreCachedModelCatalogEntry",
      "applyCachedModelCatalog", "peekCachedModelCatalog", "rememberCachedModelCatalog",
      "removeCachedModelCatalog", "clearCachedModelCatalogs", "markCachedModelCatalogStale",
      "invalidateModelCatalog", "readCachedModelCatalog", "warmCachedModelCatalogs",
      "readCachedInstanceModels"
    ];
    if (modelCatalogHelpers.some(missing)) {
      if (!Object.hasOwn(context, "optionalCachedRead")) context.optionalCachedRead = task => task;
      if (!Object.hasOwn(context, "catalogFallbackMs")) context.catalogFallbackMs = 7 * 24 * 60 * 60 * 1000;
      for (const [setter, name] of [
        ["setModels", "models"], ["setModelDefaults", "modelDefaults"],
        ["setModelsLoadedAt", "modelsLoadedAt"], ["setModelsNeedsRevalidate", "modelsNeedsRevalidate"]
      ]) {
        if (!Object.hasOwn(context, setter) && !definitions.some(line => line.startsWith(`function ${setter}(`))) {
          definitions.push(`function ${setter}(value) { return ${name} = value; }`);
        }
      }
      // 不在 context 上预先挂载 readScope/readGeneration，避免拦截 threadDisplayCacheHarness 等既有夹具的 Object.hasOwn(context, "readScope") 初始化逻辑。
      const helperSource = section("function validModelCatalogSnapshot(", "async function optionalCachedRead(")
        .replace(/\breadScope\b/g, '(typeof readScope !== "undefined" ? readScope : null)')
        .replace(/\breadGeneration\b/g, '(typeof readGeneration !== "undefined" ? readGeneration : 0)');
      const helperImpl = runInContext(
        `(() => {\n${moduleText("features/composer/catalog-resource.js")}\nconst cachedModelCatalogs = typeof globalThis.cachedModelCatalogs !== "undefined" ? globalThis.cachedModelCatalogs : new Map();\nconst modelCatalogMemoryCache = createTimestampedMemoryCache({ store: cachedModelCatalogs });\nconst modelCatalogSoftStaleAll = new Map();\nconst modelCatalogSoftStaleByKey = new Map();\nconst modelCatalogSoftStaleAllAt = new Map();\nconst modelCatalogSoftStaleByKeyAt = new Map();\nconst modelCatalogWriteSeq = new Map();\n${helperSource}\nreturn { ${modelCatalogHelpers.join(", ")} };\n})()`,
        context
      );
      const customReadCached = Object.hasOwn(context, "readCachedModelCatalog");
      for (const name of modelCatalogHelpers) {
        if (name === "hasPersistentModelCatalogReader" && customReadCached) continue;
        if (!Object.hasOwn(context, name)) context[name] = helperImpl[name];
      }
    }
    if (!Object.hasOwn(context, "turnPlanNodes") && /\bturnPlanNodes\b/.test(code)) context.turnPlanNodes = new Map();
    const composerSyncedSetters = new Set([
      "setSelectedModel", "setSelectedEffort", "setModelChoiceVersion",
      "setSelectedSkills", "setSelectedFileMentions", "setSelectedInlineQuotes", "setSelectedScheduledAt", "setSelectedGoal"
    ]);
    for (const [setter, name] of setters) if (missing(setter) && !declaredInCode(setter) && !definitions.some(line => line.startsWith(`function ${setter}(`))) {
      if (coreStateSyncedSetters.has(setter)) {
        definitions.push(coreStateSetterCode(setter, name));
      } else if (composerSyncedSetters.has(setter)) {
        definitions.push(`function ${setter}(value) { ${name} = value; const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null; if (st) st.${name} = value; return ${name}; }`);
      } else if (setter === "setRelatedSessionView") {
        definitions.push(`function setRelatedSessionView(value) { relatedSessionView = value; const mp = typeof getMainConversationPane === "function" ? getMainConversationPane() : null; if (mp && !mp._isSandboxDefault && mp.state) mp.state.relatedView = value ?? null; return relatedSessionView; }`);
      } else {
        definitions.push(`function ${setter}(value) { return ${name} = value; }`);
      }
    }
    if (missing("getMainPaneRef")) {
      definitions.push(`const __sandboxMainRefToId = {
  form: "#composer", prompt: "#prompt", addBtn: "#composer-add",
  permissionsBtn: "#permission-button", optimizeBtn: "#prompt-optimize",
  contextInfoBtn: "#context-info", fastBtn: "#fast-button",
  modelBtn: "#model-button", modelMenu: "#model-settings",
  skillMenu: "#skill-menu", sendStatus: "#send-status", sendBtn: "#send",
  ownershipBanner: "#thread-ownership", ownershipIcon: "#thread-ownership-icon",
  ownershipRetryBtn: "#thread-ownership-retry", ownershipReleaseBtn: "#thread-ownership-release",
  expiredBanner: "#side-thread-expired", queuedArea: "#queued-area",
  scheduledArea: "#scheduled-area", goalArea: "#goal-area",
  pendingArea: "#pending-area", approvalArea: "#approval-area",
  metricsNode: "#session-metrics", claudeUsageBtn: "#claude-usage",
  projectSelectSlot: "#project-select-slot", projectSelect: "#project-select",
  clearProjectBtn: "#clear-new-chat-project", branchBadge: "#new-chat-branch",
  backendSelect: "#new-chat-backend", attachmentNote: "#attachment-support-note",
  attachmentsRoot: "#composer-attachments", messages: "#messages"
};
function getMainPaneRef(key) {
  const pane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (pane && !pane._isSandboxDefault && pane.refs && key in pane.refs) return pane.refs[key] || null;
  if (typeof $ === "function" && __sandboxMainRefToId[key]) return $(__sandboxMainRefToId[key]);
  return null;
}`);
    }
    if (missing("getMainPaneComposer")) {
      definitions.push(`const __sandboxComposerProxy = {
  state: {
    get selectedSkills() { return typeof selectedSkills !== "undefined" ? selectedSkills : []; },
    set selectedSkills(v) { globalThis.selectedSkills = v; },
    get selectedFileMentions() { return typeof selectedFileMentions !== "undefined" ? selectedFileMentions : []; },
    set selectedFileMentions(v) { globalThis.selectedFileMentions = v; },
    get selectedInlineQuotes() { return typeof selectedInlineQuotes !== "undefined" ? selectedInlineQuotes : []; },
    set selectedInlineQuotes(v) { globalThis.selectedInlineQuotes = v; },
    get selectedGoal() { return typeof selectedGoal !== "undefined" ? selectedGoal : null; },
    set selectedGoal(v) { globalThis.selectedGoal = v; },
    get selectedScheduledAt() { return typeof selectedScheduledAt !== "undefined" ? selectedScheduledAt : null; },
    set selectedScheduledAt(v) { globalThis.selectedScheduledAt = v; },
    get selectedModel() { return typeof selectedModel !== "undefined" ? selectedModel : ""; },
    set selectedModel(v) { globalThis.selectedModel = v; },
    get selectedEffort() { return typeof selectedEffort !== "undefined" ? selectedEffort : ""; },
    set selectedEffort(v) { globalThis.selectedEffort = v; },
    get modelChoiceVersion() { return typeof modelChoiceVersion !== "undefined" ? modelChoiceVersion : 0; },
    set modelChoiceVersion(v) { globalThis.modelChoiceVersion = v; }
  }
};
function getMainPaneComposer() {
  const pane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (pane && !pane._isSandboxDefault && pane.composer) return pane.composer;
  return __sandboxComposerProxy;
}`);
    }
    if (missing("getMainPaneAttachments")) {
      definitions.push(`function getMainPaneAttachments() {
  const pane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (pane && !pane._isSandboxDefault && pane.attachments) return pane.attachments;
  if (typeof composerAttachmentSnapshot === "function" || typeof setComposerAttachments === "function"
      || typeof clearComposerAttachments === "function" || typeof composerAttachmentsLoading === "function"
      || typeof composerAttachmentsPayload === "function" || typeof composerLocalInputsPayload === "function"
      || typeof composerRemoteAttachmentSources === "function" || typeof composerRemoteFileSources === "function"
      || typeof composerHasAttachments === "function") {
    return {
      snapshot: () => typeof composerAttachmentSnapshot === "function" ? composerAttachmentSnapshot() : [],
      setAttachments: (v, o) => typeof setComposerAttachments === "function" ? setComposerAttachments(v, o) : undefined,
      clear: o => typeof clearComposerAttachments === "function" ? clearComposerAttachments(o) : undefined,
      isLoading: () => typeof composerAttachmentsLoading === "function" ? composerAttachmentsLoading() : false,
      imagesPayload: () => typeof composerAttachmentsPayload === "function" ? composerAttachmentsPayload() : [],
      localInputsPayload: () => typeof composerLocalInputsPayload === "function" ? composerLocalInputsPayload() : [],
      remoteAttachmentSources: () => typeof composerRemoteAttachmentSources === "function" ? composerRemoteAttachmentSources() : [],
      remoteFileSources: () => typeof composerRemoteFileSources === "function" ? composerRemoteFileSources() : [],
      hasAttachments: () => typeof composerHasAttachments === "function" ? composerHasAttachments() : false
    };
  }
  return null;
}`);
    }
    if (missing("readMainComposerState")) {
      definitions.push(`function readMainComposerState() {
  const st = typeof getMainPaneComposer === "function" ? getMainPaneComposer()?.state : null;
  return {
    selectedSkills: st ? st.selectedSkills : (typeof selectedSkills !== "undefined" ? selectedSkills : []),
    selectedFileMentions: st ? (st.selectedFileMentions || []) : (typeof selectedFileMentions !== "undefined" ? selectedFileMentions : []),
    selectedInlineQuotes: st ? (st.selectedInlineQuotes || []) : (typeof selectedInlineQuotes !== "undefined" ? selectedInlineQuotes : []),
    selectedGoal: st ? st.selectedGoal : (typeof selectedGoal !== "undefined" ? selectedGoal : null),
    selectedScheduledAt: st ? st.selectedScheduledAt : (typeof selectedScheduledAt !== "undefined" ? selectedScheduledAt : null),
    selectedModel: st ? st.selectedModel : (typeof selectedModel !== "undefined" ? selectedModel : ""),
    selectedEffort: st ? st.selectedEffort : (typeof selectedEffort !== "undefined" ? selectedEffort : ""),
    modelChoiceVersion: st ? st.modelChoiceVersion : (typeof modelChoiceVersion !== "undefined" ? modelChoiceVersion : 0),
    sending: st ? st.sending === true : false,
    stopping: st ? st.stopping === true : false
  };
}`);
    }
    if (missing("canPaneTakeFocus")) {
      definitions.push(`function canPaneTakeFocus(pane, prompt = null) {
  if (!pane || pane.disposed || pane.visible === false) return false;
  const target = prompt || pane.refs?.prompt || null;
  if (!target || target.isConnected === false || target.disabled) return false;
  if (typeof document !== "undefined") {
    if (document.hidden) return false;
    if (target.closest?.("[hidden],[inert]") || document.querySelector?.("dialog[open]")) return false;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && activeEl !== document.documentElement) {
      if (pane.root?.contains?.(activeEl)) return true;
      const activeOwner = typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(activeEl) : null;
      if (activeOwner && activeOwner !== pane) return false;
      const isEditableOutside = ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)
        || activeEl.isContentEditable === true || activeEl.getAttribute?.("contenteditable") === "true";
      if (isEditableOutside) return false;
    }
  }
  const focused = typeof getFocusedConversationPane === "function" ? getFocusedConversationPane() : null;
  return !focused || focused === pane || focused.disposed || focused.visible === false;
}`);
    }
    if (missing("canMainPaneTakeFocus")) {
      definitions.push(`function canMainPaneTakeFocus(prompt = null) {
  const pane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
  if (pane && !pane._isSandboxDefault) return canPaneTakeFocus(pane, prompt);
  const target = prompt || (typeof getMainPaneRef === "function" ? getMainPaneRef("prompt") : null);
  if (!target || target.isConnected === false || target.disabled) return false;
  if (typeof document !== "undefined" && (document.hidden || target.closest?.("[hidden],[inert]") || document.querySelector?.("dialog[open]"))) return false;
  return true;
}`);
    }
    const needsRegisteredPanes = missing("getAllRegisteredConversationPanes")
      || ["clearAllPaneAttachments", "notifyAllPanesModelsUpdated", "notifyAllPanesSkillsUpdated",
        "cancelPaneOptimizationsForThread", "closeAllPaneMenus", "refitAllPaneMenus"].some(missing);
    if (needsRegisteredPanes && !Object.hasOwn(context, "getAllRegisteredConversationPanes")
        && !/\bfunction\s+getAllRegisteredConversationPanes\b/.test(code)) {
      definitions.push('function getAllRegisteredConversationPanes() { const list = []; const m = typeof getMainConversationPane === "function" ? getMainConversationPane() : null; if (m && !m._isSandboxDefault && !m.disposed) list.push(m); if (typeof getSideConversationPanes === "function") { for (const p of getSideConversationPanes()) if (p && !p.disposed) list.push(p); } return list; }');
    }
    if (missing("clearAllPaneAttachments")) {
      definitions.push('function clearAllPaneAttachments(options) { for (const p of getAllRegisteredConversationPanes()) p.clearAttachments?.(options); if (typeof clearComposerAttachments === "function") clearComposerAttachments(options); }');
    }
    if (missing("abortAllPaneReads")) {
      definitions.push('function abortAllPaneReads(reason) { if (typeof getMainConversationPane === "function") getMainConversationPane()?.abortReads?.(reason); if (typeof getSideConversationPanes === "function") { for (const p of getSideConversationPanes()) p?.abortReads?.(reason); } }');
    }
    if (missing("disposeAllConversationPanes")) {
      definitions.push('function disposeAllConversationPanes(options) { if (typeof getMainConversationPane === "function") getMainConversationPane()?.dispose?.(options); if (typeof getSideConversationPanes === "function") { for (const p of getSideConversationPanes()) p?.dispose?.(options); } }');
    }
    if (missing("notifyAllPanesModelsUpdated")) {
      definitions.push('function notifyAllPanesModelsUpdated() { for (const p of getAllRegisteredConversationPanes()) p.handleModelsUpdated?.(); if (typeof getSideConversationPanes !== "function" && typeof notifySidePanesModelsUpdated === "function") notifySidePanesModelsUpdated(); }');
    }
    if (missing("notifyAllPanesSkillsUpdated")) {
      definitions.push('function notifyAllPanesSkillsUpdated(scope) { for (const p of getAllRegisteredConversationPanes()) p.handleSkillsUpdated?.(scope); if (typeof getSideConversationPanes !== "function" && typeof notifySidePanesSkillsUpdated === "function") notifySidePanesSkillsUpdated(scope); }');
    }
    if (missing("cancelPaneOptimizationsForThread")) {
      definitions.push('function cancelPaneOptimizationsForThread(threadId) { if (!threadId) return; for (const p of getAllRegisteredConversationPanes()) if (p.threadId === threadId) p.cancelOptimization?.(); }');
    }
    if (missing("closeAllPaneMenus")) {
      definitions.push('function closeAllPaneMenus(options) { const exceptPane = options?.exceptPane || null; for (const p of getAllRegisteredConversationPanes()) if (p !== exceptPane) p.closeMenus?.(options); if (typeof getSideConversationPanes !== "function" && typeof closeAllSidePaneMenus === "function") closeAllSidePaneMenus(options); }');
    }
    if (missing("refitAllPaneMenus")) {
      definitions.push('function refitAllPaneMenus() { for (const p of getAllRegisteredConversationPanes()) p.refitMenus?.(); if (typeof getSideConversationPanes !== "function" && typeof refitAllSidePaneMenus === "function") refitAllSidePaneMenus(); }');
    }
    if (missing("targetPanesForQueue"))
      definitions.push(section("function targetPanesForQueue(", "function applyQueueSnapshot("));
    if (missing("dispatchBusEvent"))
      definitions.push(section("function dispatchBusEvent(", "function receiveClaudeHistory("));
    if (missing("dispatchReceiptEvent"))
      definitions.push(section("async function dispatchReceiptEvent(", "async function mutate("));
    if (missing("closeAppMenus") && !/\b(?:function|const|let|var)\s+closeAppMenus\b/.test(code))
      definitions.push('function closeAppMenus() { if (typeof closeComposerMenus === "function") closeComposerMenus(); }');
    if (definitions.length) runInContext(definitions.join("\n"), context);
  }
  function wireVm(vm) {
    return {
      ...vm,
      runInContext(code, context, options) {
        wire(String(code), context, (source, target) => vm.runInContext(source, target));
        return vm.runInContext(code, context, options);
      },
      runInNewContext(code, contextObject = {}, options) {
        const ctx = vm.createContext({ ...contextObject });
        wire(String(code), ctx, (source, target) => vm.runInContext(source, target));
        return vm.runInContext(code, ctx, options);
      },
    };
  }
  return { modules, corpus, setters, section, moduleText, builtinThemeAssets, themeFilesBootstrapCode, wireVm };
}
