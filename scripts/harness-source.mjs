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
  const files = ["app.js", "format.js", "session-status.js", "background-tasks.js"];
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
  const setters = new Map();
  for (const module of modules) {
    for (const match of module.original.matchAll(/^export function (\w+)\(value\) \{\s*(?:return (\w+) = value;|(\w+) = value;\s*syncMainPaneField\("\3",\s*value\);\s*return \3;)\s*\}$/gm))
      setters.set(match[1], match[2] || match[3]);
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
    // 旧的局部函数用例默认没有独立客户端本机附件；专门验证该能力的用例必须注入真实附件状态。
    for (const [name, value] of Object.entries({
      composerLocalInputsPayload: () => [], composerLocalInputsSupported: () => false,
      composerCanAddLocalInputs: () => false, handleComposerLocalPasteShortcut: () => {}, unsupportedFiles: false,
    })) if (!Object.hasOwn(context, name)) context[name] = value;
    // 旧的局部函数用例默认没有定时发送：不声明能力、没有选定时间；专门验证定时发送的用例装入真实模块。
    for (const [name, value] of Object.entries({
      selectedScheduledAt: null, scheduledAtDrafts: new Map(), scheduledMessageDrafts: new Map(),
      setSelectedScheduledAt: next => context.selectedScheduledAt = next,
      scheduledMessagesSupported: () => false, renderScheduledMessages: () => {},
      reloadScheduledMessages: async () => {}, retireScheduledMessageRead: () => {},
    })) if (!Object.hasOwn(context, name)) context[name] = value;
    const missing = name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\(`).test(code);
    // 回执测试使用真实的按请求登记、输入锁和页面归属；同一 VM 只装配一次，两个 iframe 分属两个 VM。
    const scopeNames = ["receiptSurfaceForLocation", "receiptSurface", "receiptStorageKey", "goalReceiptStorageKey", "receiptBelongsHere", "receiptOwnerKey",
      "receiptInView", "captureReceiptOwner", "receiptNotice", "syncReceiptActivity", "syncReceiptNotices",
      "beginReceiptActivity", "clearReceiptActivity", "clearStoredReceipts"];
    const recordNames = ["allReceipts", "receiptById", "receiptForPayload", "reserveReceipt", "syncReceiptView", "syncReceiptSelection",
      "installReceipt", "removeReceipt", "retryReceipt", "stopReceiptChecks", "clearReceiptRegistry"];
    if ([...scopeNames, ...recordNames].some(n => new RegExp(`\\b${n}\\b`).test(code))) {
      for (const [k, v] of Object.entries({ pending: null, selectedId: null, session: null, creating: false,
        creationProject: "", creationInstanceId: "codex:local", creationBackend: "codex",
        syncNoticeOwner() {}, privateInputScope: v => v?.device?.id ? JSON.stringify([v.device.id, v.device.createdAtMs ?? null]) : null
      })) if (!Object.hasOwn(context, k)) context[k] = v;
      for (const [name, field] of [["setPending","pending"],["setBusy","busy"],["setSending","sending"],["setStopping","stopping"]]) {
        if (!Object.hasOwn(context, name)) runInContext(`function ${name}(value) { return ${field} = value; }`, context);
      }
      for (const [path, names] of [["receipt-context", scopeNames], ["receipt-registry", recordNames]]) {
        if (names.every(k => Object.hasOwn(context, k))) continue;
        const real = runInContext(`(() => {${moduleText(`features/conversation/${path}.js`)}\nreturn {${names.join(",")}};})()`, context);
        for (const k of names) if (!Object.hasOwn(context, k)) context[k] = real[k];
      }
    }
    // 菜单渲染片段复用真实公共内容组件；显式注入的用例桩优先，DOM/图标依赖沿用当前 VM 的提供者。
    const menuParts = ["createMenuSurface", "createMenuDescription", "createMenuTitle", "createMenuEmpty",
      "createMenuGroup", "createMenuSeparator", "createMenuItem", "createMenuSearch", "createMenuButton", "createMenuHelp",
      "shouldShowMenuSearch"];
    if (menuParts.some(missing)) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/menu-parts.js")}\nreturn { ${menuParts.join(", ")} };\n})()`, context);
      for (const name of menuParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    // 统一普通按钮组件复用真实 ui/button.js；显式注入的用例桩优先，DOM/图标依赖沿用当前 VM 的提供者。
    const inputParts = [
      "INPUT_HEIGHTS", "INPUT_WIDTHS", "INPUT_SIZES",
      "createTextInput", "applyTextInput",
      "createActionInput", "applyActionInput",
      "createSearchInput", "applySearchInput",
      "createUnitInput", "applyUnitInput",
      "createTextarea", "applyTextarea"
    ];
    if (inputParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("ui/input.js")}\nreturn { ${inputParts.join(", ")} };\n})()`, context);
      for (const name of inputParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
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
        activePopup: null, closePopup: () => {}, conversationPaneFromNode: () => null,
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
      "isMissingThreadErrorForSession", "mergeThreadMetaEvent", "reconcileThreadReadSnapshot",
      "stripLiveThreadFields", "subscribeSessionStore", "publishSessionStoreUpdate"
    ];
    if (sessionModelParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      const implementations = runInContext(`(() => {\n${moduleText("features/conversation/session-model.js")}\nreturn { ${sessionModelParts.join(", ")} };\n})()`, context);
      for (const name of sessionModelParts) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
    }
    const composerRulesParts = [
      "isPersistentSideThread", "supportsSessionGoalComposer", "sessionHasUnfinishedGoal",
      "isThreadOwnedElsewhere", "isThreadReleasableElsewhere", "externalHolderLabelFor",
      "isSideThreadExpired", "supportedModelEffortsFor", "resolveFastRequestModel",
      "isFastModelSupported", "evaluateFastModePolicy", "scheduleInputValueMs",
      "minScheduledAtMs", "maxScheduledAtMs", "buildSchedulePresets",
      "readSlashQuery", "parseGoalPrefix", "resolveSessionSkillContext", "resolveSessionSkillList",
      "classifyInlineSendFailure", "fitFloatingModelMenu", "fitFloatingApprovalArea",
      "buildComposerAddMenuOptions"
    ];
    if (composerRulesParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code))) {
      if (!Object.hasOwn(context, "MODEL_MENU_MIN_WIDTH")) context.MODEL_MENU_MIN_WIDTH = 250;
      if (!Object.hasOwn(context, "MODEL_MENU_MAX_WIDTH")) context.MODEL_MENU_MAX_WIDTH = 350;
      if (!Object.hasOwn(context, "menuHorizontalLeft")) {
        const posImpl = runInContext(`(() => {\n${moduleText("ui/position.js")}\nreturn { menuHorizontalLeft };\n})()`, context);
        context.menuHorizontalLeft = posImpl.menuHorizontalLeft;
      }
      const implementations = runInContext(`(() => {\n${moduleText("features/composer/composer-rules.js")}\nreturn { ${composerRulesParts.join(", ")} };\n})()`, context);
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
      const implementations = runInContext(`(() => {\n${section("function promptHasContent(", "function skillTokenIcon(")}
        return { ${promptFocus.join(", ")} };\n})()`, context);
      for (const name of promptFocus) if (!Object.hasOwn(context, name)) context[name] = implementations[name];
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
    if (["normalizeBackgroundTasks", "backgroundTaskCount", "withBackgroundTaskPlaceholder", "currentSessionHasBackgroundTasks"].some(missing)) {
      const background = runInContext(`(() => {${moduleText("background-tasks.js")}
        return { normalizeBackgroundTasks, backgroundTaskCount };})()`, context);
      for (const name of ["normalizeBackgroundTasks", "backgroundTaskCount"])
        if (!Object.hasOwn(context, name)) context[name] = background[name];
    }
    // 接入 Antigravity 后，被截取片段会引用下列跨区间辅助函数；默认装入真实实现，用例显式提供的同名桩优先。
    const define = (name, start, end) => {
      if (!Object.hasOwn(context, name)) definitions.push(section(start, end));
    };
    if ((missing("withBackgroundTaskPlaceholder") || missing("currentSessionHasBackgroundTasks"))
        && !code.includes("function withBackgroundTaskPlaceholder(")
        && !code.includes("function currentSessionHasBackgroundTasks(")) {
      if (!Object.hasOwn(context, "creating")) context.creating = false;
      if (!Object.hasOwn(context, "connected")) context.connected = false;
      if (!Object.hasOwn(context, "selectedId")) context.selectedId = null;
      if (!Object.hasOwn(context, "thread")) context.thread = null;
      if (!Object.hasOwn(context, "sessionMenu")) context.sessionMenu = null;
      define("withBackgroundTaskPlaceholder", "function currentSessionHasBackgroundTasks(", "function syncPendingFeedbackTimer(");
    }
    if (missing("composerInputContent") || missing("queuedMessageInputDraft")) {
      define("composerPrompt", "function composerPrompt(", "function resizeEditorInput(");
      if (!Object.hasOwn(context, "composerRemoteAttachmentSources")) context.composerRemoteAttachmentSources = () => [];
      if (!Object.hasOwn(context, "composerRemoteFileSources")) context.composerRemoteFileSources = () => [];
      definitions.push(moduleText("features/composer/input-content.js"));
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
    if (!Object.hasOwn(context, "turnPlanNodes") && /\bturnPlanNodes\b/.test(code)) context.turnPlanNodes = new Map();
    const mainBridgeParts = [
      "syncMainSessionGlobals", "rebindMainSession", "bumpMainSessionBinding",
      "updateMainSessionThread", "replaceMainSessionTurns", "clearMainSessionBinding"
    ];
    const needsMainBridge = mainBridgeParts.some(name => !Object.hasOwn(context, name) && new RegExp(`\\b${name}\\b`).test(code));
    if (needsMainBridge) {
      for (const [setter, name] of [
        ["setSelectedId", "selectedId"], ["setThread", "thread"], ["setTurns", "turns"],
        ["setSelectionVersion", "selectionVersion"], ["setSelectionToken", "selectionToken"],
        ["setCreating", "creating"]
      ]) {
        if (!Object.hasOwn(context, setter) && !code.includes(`function ${setter}(`)) {
          definitions.push(`function ${setter}(value) { if (typeof ${name} !== "undefined") return ${name} = value; return value; }`);
        }
      }
      definitions.push(moduleText("core/main-session-bridge.js"));
    }
    for (const [setter, name] of setters) if (missing(setter) && !definitions.some(line => line.startsWith(`function ${setter}(`))) {
      definitions.push(`function ${setter}(value) { return ${name} = value; }`);
    }
    if (missing("getMainPaneRef"))
      definitions.push("function getMainPaneRef() { return null; }");
    if (missing("dispatchBusEvent"))
      definitions.push(section("function dispatchBusEvent(", "function receiveClaudeHistory("));
    if (missing("dispatchReceiptEvent"))
      definitions.push(section("async function dispatchReceiptEvent(", "async function mutate("));
    if (missing("closeAppMenus"))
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
    };
  }
  return { modules, corpus, setters, section, moduleText, builtinThemeAssets, themeFilesBootstrapCode, wireVm };
}
