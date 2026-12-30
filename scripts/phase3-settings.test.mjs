import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { maskAccountEmail } from "../assets/harness/format.js";
import * as harnessBgPresets from "../assets/harness/features/appearance/background-presets.js";
import { loadHarnessCss, loadUiStylesheet } from "./harness-css-helper.mjs";
import {
  createCodexPermissionRecordFixture,
  createCodexPermissionsSectionProps,
  createDeferredEnvReadPromise,
  createIdleModelVisibilityQueueStub,
  createInstancesSectionHarnessGlobals,
  createInstructionsDeferredRequest,
  createMemoryStorageStub,
  createMinimalReactHookRunner,
  createModelVisibilityPickerGlobals,
  createPermissionsSectionHarnessGlobals,
  createSettingsPageHarnessGlobals,
  createSharedSettingsSnapshotFixture,
  evaluateVirtualModuleCode,
  transformTsxFileClassic,
  triggerOnboardingDialog,
} from "./fixtures/logic-parity-test-helpers.mjs";
import {
  collectTopLevelConstStrings,
  findAstNodes,
  findCalls,
  getImportSources,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  hasAstNode,
  jsxNameOf,
  parseTsxFile,
  stripModuleSyntaxWithAst,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const settingsModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/settingsModel.ts");
const settingsAdapter = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/settingsAdapter.ts");
const navMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/navigation.ts");
const colorFontMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/appearanceColorFont.ts");
const apiModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/instanceApiModel.ts");
const permModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/permissionsModel.ts");
const instModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/instanceSettingsModel.ts");
const sharedModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/sharedSettingsModel.ts");
const appearanceModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/appearanceModel.ts");
const configAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/configAdapter.ts");
const httpClientMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/httpClient.ts");
const sharedAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/sharedAdapter.ts");
const instAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts");
const extAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/extensionAdapter.ts");
const catalogCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts");
const threadLiveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
const composerModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerModel.ts");
const composerAutocompleteModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
const composerFileMentionsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");

const stripImportsExportsAst = (code, filename = "virtual-module.js") => {
  const { code: out, exported } = stripModuleSyntaxWithAst(code, filename);
  return { code: out, exportedSymbolMap: exported };
};

const parseSourceAst = relPath => {
  const parsed = parseTsxFile(path.join(REPO_ROOT, relPath));
  return { src: parsed.sourceText, program: parsed.program };
};

function getStaticJsxAttrText(attr) {
  if (!attr) return undefined;
  if (!attr.value) return true;
  const text = getJsxStaticAttrText({ attributes: [attr] }, jsxNameOf(attr.name));
  return text === null ? undefined : text;
}

const collectJsxElements = (program, tagName) => findAstNodes(program, node => node.type === "JSXElement" && jsxNameOf(node.openingElement?.name) === tagName);
const containsJsxElementNamed = (node, tagName) => hasAstNode(node, child => child.type === "JSXElement" && jsxNameOf(child.openingElement?.name) === tagName);
const collectImportedSources = program => new Set(getImportSources(program));

function getNumericAttrValue(attr) {
  if (attr?.value?.type !== "JSXExpressionContainer") return null;
  const expr = attr.value.expression;
  return expr?.type === "Literal" && typeof expr.value === "number" ? expr.value : null;
}

function collectCodeTexts(program) {
  const texts = [];
  walkAst(program, node => {
    if (node.type === "Literal" && typeof node.value === "string") texts.push(node.value);
    else if (node.type === "JSXText") texts.push(node.value);
    else if (node.type === "TemplateElement") texts.push(node.value?.cooked ?? node.value?.raw ?? "");
  });
  return texts;
}

function getJsxAttrRawSource(src, attr) {
  return attr ? src.slice(attr.start, attr.end) : "";
}

function saveGlobalProps(...keys) {
  const saved = keys.map(key => ({
    key,
    hadOwn: Object.prototype.hasOwnProperty.call(globalThis, key),
    desc: Object.getOwnPropertyDescriptor(globalThis, key),
  }));
  return () => {
    for (const { key, hadOwn, desc } of saved) {
      if (!hadOwn) delete globalThis[key];
      else if (desc) Object.defineProperty(globalThis, key, desc);
    }
  };
}

function getAttrTemplateSkeleton(attr) {
  if (!attr?.value) return "";
  if (attr.value.type === "Literal" && typeof attr.value.value === "string") return attr.value.value;
  if (attr.value.type !== "JSXExpressionContainer") return "";
  const expr = attr.value.expression;
  if (expr?.type === "Literal" && typeof expr.value === "string") return expr.value;
  if (expr?.type === "TemplateLiteral") return expr.quasis.map(q => q.value?.raw ?? "").join("${}");
  return "";
}

function collectDeclaredTopAndLocalNames(program) {
  const names = new Set();
  walkAst(program, node => {
    if (node.type === "FunctionDeclaration" && node.id?.name) names.add(node.id.name);
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier") names.add(node.id.name);
  });
  return names;
}

function createStatefulHookRunner() {
  const states = [];
  const setters = [];
  const memos = [];
  const refs = [];
  const effects = [];
  let sIdx = 0;
  let mIdx = 0;
  let rIdx = 0;
  let eIdx = 0;
  let dirty = false;
  let pendingEffects = [];
  const depsChanged = (prev, next) => !prev || !next || prev.length !== next.length || next.some((v, i) => !Object.is(v, prev[i]));
  const hooks = {
    useState(initial) {
      const i = sIdx++;
      if (!(i in states)) {
        states[i] = typeof initial === "function" ? initial() : initial;
        setters[i] = next => {
          const val = typeof next === "function" ? next(states[i]) : next;
          if (!Object.is(states[i], val)) {
            states[i] = val;
            dirty = true;
          }
        };
      }
      return [states[i], setters[i]];
    },
    useMemo(factory, deps) {
      const i = mIdx++;
      if (depsChanged(memos[i]?.deps, deps)) memos[i] = { deps: deps ? [...deps] : null, value: factory() };
      return memos[i].value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
    useRef(initial) {
      const i = rIdx++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useEffect(fn, deps) {
      const i = eIdx++;
      if (depsChanged(effects[i]?.deps, deps)) pendingEffects.push({ i, fn, deps: deps ? [...deps] : null });
    },
  };
  const flushEffects = () => {
    const queue = pendingEffects;
    pendingEffects = [];
    for (const item of queue) {
      effects[item.i]?.cleanup?.();
      const cleanup = item.fn();
      effects[item.i] = { deps: item.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
    }
  };
  const render = (Comp, props) => {
    let tree = null;
    for (let pass = 0; pass < 12; pass += 1) {
      sIdx = 0;
      mIdx = 0;
      rIdx = 0;
      eIdx = 0;
      dirty = false;
      tree = Comp(props);
      flushEffects();
      if (!dirty) return tree;
    }
    return tree;
  };
  const unmount = () => {
    for (const item of effects) item?.cleanup?.();
    effects.length = 0;
  };
  return { hooks, render, unmount };
}

function createMemoryWindowDocumentEnv(options = {}) {
  const winListeners = new Map();
  const docListeners = new Map();
  const makeTarget = store => ({
    addEventListener(type, fn) {
      let set = store.get(type);
      if (!set) {
        set = new Set();
        store.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      store.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(store.get(type) ?? [])]) fn({ type, preventDefault() {}, stopPropagation() {}, ...event });
    },
  });
  const mockWindow = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: () => ({ matches: false }),
    ...makeTarget(winListeners),
    ...(options.window ?? {}),
  };
  const mockDocument = {
    body: {},
    documentElement: { dataset: {} },
    activeElement: null,
    querySelector: () => null,
    querySelectorAll: () => [],
    ...makeTarget(docListeners),
    ...(options.document ?? {}),
  };
  return { mockWindow, mockDocument, winListeners, docListeners };
}

async function loadTsxModuleExports(relPath, exportNames, extraGlobals = {}) {
  const transformed = await transformTsxFileClassic(REPO_ROOT, relPath);
  const { code: bodyCode, exportedSymbolMap } = stripImportsExportsAst(transformed.code, relPath);
  const stubNs = () => new Proxy({}, { get: () => () => null });
  const env = {
    __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    __Frag: Symbol("Fragment"),
    cn: (...parts) => parts.filter(Boolean).join(" "),
    BaseMenu: stubNs(),
    BasePopover: stubNs(),
    BaseTooltip: stubNs(),
    useState: init => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: init => ({ current: init }),
    useId: () => "test-id",
    createContext: init => ({ Provider: ({ children }) => children, _currentValue: init }),
    useContext: ctx => ctx?._currentValue,
    isValidElement: node => Boolean(node && typeof node === "object" && "type" in node && "props" in node),
    cloneElement: (el, patch = {}) => ({ ...el, props: { ...(el.props || {}), ...patch } }),
    MENU_EXIT_DURATION_MS: 120,
    PROMPT_OPTIMIZATION_EMOJI: "✨️",
    prefersReducedMotion: () => false,
    ...extraGlobals,
  };
  const exportExpr = exportNames
    .map(n => {
      const localName = exportedSymbolMap.get(n);
      return localName ? `${n}: typeof ${localName} !== "undefined" ? ${localName} : undefined` : `${n}: undefined`;
    })
    .join(", ");
  return evaluateVirtualModuleCode(path.join(REPO_ROOT, relPath), env, bodyCode, `{ ${exportExpr} }`);
}

function createAndroidNotifBridge({ permission = "granted", delivery = "connected", read, subscribe } = {}) {
  const payload = async () => ({ supported: true, permission, delivery, message: "" });
  return {
    platform: {
      isAndroidContainer: true,
      isConnected: () => true,
      readOnly: () => false,
      androidNotifications: {
        read: read || payload,
        subscribe: subscribe || (() => () => {}),
        requestPermission: payload,
        openSystemSettings: payload,
      },
    },
    sharedSettings: {
      getSnapshot: () => ({
        ready: true,
        notificationsReady: true,
        settings: { notifications: { enabled: true, approval: true, question: true, completed: true, failed: false } },
      }),
      subscribe: () => () => {},
      sharedSettingsWritable: () => true,
      saveSharedSettings: async () => {},
    },
  };
}

function createSettingsPageMockEnv({
  isAndroidContainer = false,
  scope = "scope-preload",
  readInstanceSettings = async () => ({}),
  readEnvironments = async () => ({ environments: [], types: [], instances: [] }),
} = {}) {
  return {
    mockBridge: {
      platform: { isAndroidContainer, isConnected: () => true, readOnly: () => false, authorizationScope: () => scope, capabilities: {} },
      sharedSettings: { getSnapshot: () => ({ epoch: "e1", settings: {} }), subscribe: () => () => {} },
      hostActions: {},
    },
    mockAdapters: {
      instance: { readInstanceSettings, readEnvironments },
      config: { readPermissions: async () => ({}), readInstructions: async () => ({}), handleSharedSettingsChange: () => {} },
      extension: { preloadMcpMatrix: async () => {}, preloadSkillsMatrix: async () => {} },
      shared: { readConversationNamingDefaults: async () => ({}) },
    },
  };
}

function createInstructionsSectionHarness(TextareaSym = Symbol.for("elves.test.Textarea")) {
  return createNodeTsxHarness("apps/elves-workspace/src/pages/settings/agents/InstructionsSection.tsx", {
    __exports: ["InstructionsSection"],
    Textarea: TextareaSym,
    deleteInstructionDraft: configAdapterMod.deleteInstructionDraft,
    getInstructionDraft: configAdapterMod.getInstructionDraft,
    hasInstructionDraft: configAdapterMod.hasInstructionDraft,
    normalizeInstructionText: configAdapterMod.normalizeInstructionText,
    setInstructionDraft: configAdapterMod.setInstructionDraft,
    isAbortError: httpClientMod.isAbortError,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    sortInstancesForSettings: instModelMod.sortInstancesForSettings,
  });
}

async function loadStatefulTsxModule(relPath, exportNames, extraGlobals = {}) {
  const transformed = await transformTsxFileClassic(REPO_ROOT, relPath);
  const { code: bodyCode } = stripImportsExportsAst(transformed.code, relPath);
  let activeRunner = createStatefulHookRunner();
  const sym = name => Symbol.for(`elves.test.${name}`);
  const env = {
    useState: (...a) => activeRunner.hooks.useState(...a),
    useMemo: (...a) => activeRunner.hooks.useMemo(...a),
    useCallback: (...a) => activeRunner.hooks.useCallback(...a),
    useRef: (...a) => activeRunner.hooks.useRef(...a),
    useEffect: (...a) => activeRunner.hooks.useEffect(...a),
    cn: (...parts) => parts.filter(Boolean).join(" "),
    __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    __Frag: Symbol("Fragment"),
    Badge: sym("Badge"),
    Button: sym("Button"),
    ConfirmDialog: sym("ConfirmDialog"),
    ContainerDialog: sym("ContainerDialog"),
    Icon: sym("Icon"),
    Input: sym("Input"),
    SkeletonBox: sym("SkeletonBox"),
    SkeletonLine: sym("SkeletonLine"),
    Spinner: sym("Spinner"),
    StateBlock: sym("StateBlock"),
    Switch: sym("Switch"),
    Textarea: sym("Textarea"),
    InstanceSelectField: sym("InstanceSelectField"),
    SettingRow: sym("SettingRow"),
    SettingsCard: sym("SettingsCard"),
    SettingsPageFooter: sym("SettingsPageFooter"),
    SettingsSection: sym("SettingsSection"),
    ...extraGlobals,
  };
  const mod = evaluateVirtualModuleCode(path.join(REPO_ROOT, relPath), env, bodyCode, `{ ${exportNames.join(", ")} }`);
  return {
    mod,
    env,
    sym,
    mountNew() {
      activeRunner = createStatefulHookRunner();
      return activeRunner;
    },
    current: () => activeRunner,
  };
}

const lazyTsxModuleCache = new Map();
function getLazyTsxModule(cacheKey, loader) {
  if (!lazyTsxModuleCache.has(cacheKey)) {
    lazyTsxModuleCache.set(cacheKey, loader());
  }
  return lazyTsxModuleCache.get(cacheKey);
}

const getSelectMod = () =>
  getLazyTsxModule("select", () =>
    loadTsxModuleExports("packages/elves-ui/src/primitives/Select.tsx", ["resolveSelectFilteredOptions", "resolveSelectTriggerOpenEdge", "Select"]),
  );
const getPopoverMenuMod = () =>
  getLazyTsxModule("popoverMenu", () =>
    loadTsxModuleExports("packages/elves-ui/src/primitives/PopoverMenu.tsx", ["resolvePopoverMenuFilteredItems", "shouldShowMenuSearch", "PopoverMenu"]),
  );
const getTooltipMod = () =>
  getLazyTsxModule("tooltip", () =>
    loadTsxModuleExports("packages/elves-ui/src/primitives/Tooltip.tsx", [
      "HOVER_POPUP_DELAY_MS",
      "resolveSideTooltipPoint",
      "canOpenHoverTooltip",
      "registerPinnedTooltipId",
      "TooltipProvider",
      "Tooltip",
    ]),
  );
const getAutocompleteMod = () =>
  getLazyTsxModule("autocomplete", () =>
    loadTsxModuleExports(
      "apps/elves-workspace/src/workspace/conversation/ComposerAutocompleteMenu.tsx",
      [
        "resolveSlashMenuDisplayState",
        "buildAutocompleteQuerySegmentKey",
        "shouldAcceptAsyncSkillError",
        "syncAutocompleteMenuScroll",
        "buildFlattenedAutocompleteEntries",
        "ComposerAutocompleteMenu",
      ],
      {
        getAutocompleteOptionId: composerFileMentionsMod.getAutocompleteOptionId,
        filterFileMentionCandidates: composerModelMod.filterFileMentionCandidates,
        filterSlashAutocompleteItems: composerModelMod.filterSlashAutocompleteItems,
        resolveSlashMenuDisplayState: composerAutocompleteModelMod.resolveSlashMenuDisplayState,
        buildAutocompleteQuerySegmentKey: composerAutocompleteModelMod.buildAutocompleteQuerySegmentKey,
        shouldAcceptAsyncSkillError: composerAutocompleteModelMod.shouldAcceptAsyncSkillError,
        syncAutocompleteMenuScroll: composerAutocompleteModelMod.syncAutocompleteMenuScroll,
      },
    ),
  );
const getExtraCardsMod = () =>
  getLazyTsxModule("extraCards", () =>
    loadTsxModuleExports("apps/elves-workspace/src/pages/settings/instances/ExtraSettingsCards.tsx", ["createClaudeRecapController", "ExtraSettingsCards"]),
  );

const {
  applySharedPreferencesToInstances,
  buildMcpServerPayload,
  buildSharedSettingsPatch,
  computeInstanceDisplayed,
  createDefaultSettingsApiAdapter,
  normalizeEnvironmentInstances,
} = settingsAdapter;

const {
  APPEARANCE_BOUNDS,
  BUILTIN_THEME_PRESETS,
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_CONVERSATION_NAMING_PROMPT,
  MATRIX_ICON_ONLY_THRESHOLD,
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_LABELS,
  buildExtensionMatrixRows,
  buildReasoningEffortOptions,
  canManageExtensionOnDesktop,
  canOpenInstanceApiSettings,
  clampAppearanceSettings,
  clampReasoningEffort,
  computeControlFontSizes,
  detectSharedSettingsConflict,
  formatReasoningEffortLabel,
  formatSendShortcutLabels,
  groupInstancesByEnvironment,
  isGemini4Model,
  isGemini4XhighModel,
  isIconOnlyMatrixHeader,
  mergeSharedSettingsDraft,
  resolveSupportedReasoningEfforts,
  validateConversationNamingDraft,
  validateMcpEntryDraft,
} = settingsModel;

/* ---------- 1. 外观默认值与钳位校验 ---------- */

test("clampAppearanceSettings：默认字号与外观边界严格对齐产品规范（14px / 12px / 13px）", () => {
  const defaults = clampAppearanceSettings();
  assert.equal(defaults.fontSize, 14);
  assert.equal(defaults.codeFontSize, 12);
  assert.equal(defaults.fileReadingFontSize, 13);
  assert.equal(defaults.contrast, 45);
  assert.equal(defaults.backgroundPreset, "parity-mist");
  assert.equal(defaults.backgroundPresetCustomized, false);
  assert.equal(defaults.backgroundOpacity, 30);
  assert.equal(defaults.backgroundFit, "cover");
  assert.equal(defaults.conversationWidth, 950);
  assert.equal(defaults.liveThreadCacheLimit, 4);
  assert.equal(defaults.themePreset, "elver");
  assert.equal(defaults.themeMode, "manual");
  assert.deepEqual(defaults, DEFAULT_APPEARANCE_SETTINGS);

  // 确认内置预设包含 Elver / ChatGPT / VS Code Plus
  assert.deepEqual(
    BUILTIN_THEME_PRESETS.map(p => p.id),
    ["elver", "chatgpt", "vscode-plus"],
  );

  // 派生控件字号换算（14px -> 14 / 13 / 12 / 11；16px -> 16 / 15 / 14 / 13；18px -> 18 / 17 / 15 / 14）
  assert.deepEqual(computeControlFontSizes(14), { lg: 14, md: 13, sm: 12, description: 11 });
  assert.deepEqual(computeControlFontSizes(16), { lg: 16, md: 15, sm: 14, description: 13 });
  assert.deepEqual(computeControlFontSizes(18), { lg: 18, md: 17, sm: 15, description: 14 });
});

test("clampAppearanceSettings：上下越界、小数、字符串与非法输入均正确钳位或回退", () => {
  // 下界钳位
  const belowMin = clampAppearanceSettings({
    fontSize: 4,
    codeFontSize: 2,
    fileReadingFontSize: 1,
    contrast: -20,
    backgroundOpacity: 0,
    conversationWidth: 100,
    liveThreadCacheLimit: 0,
  });
  assert.equal(belowMin.fontSize, APPEARANCE_BOUNDS.fontSize.min); // 10
  assert.equal(belowMin.codeFontSize, APPEARANCE_BOUNDS.codeFontSize.min); // 8
  assert.equal(belowMin.fileReadingFontSize, APPEARANCE_BOUNDS.fileReadingFontSize.min); // 6
  assert.equal(belowMin.contrast, APPEARANCE_BOUNDS.contrast.min); // 0
  assert.equal(belowMin.backgroundOpacity, APPEARANCE_BOUNDS.backgroundOpacity.min); // 1
  assert.equal(belowMin.conversationWidth, APPEARANCE_BOUNDS.conversationWidth.min); // 320
  assert.equal(belowMin.liveThreadCacheLimit, APPEARANCE_BOUNDS.liveThreadCacheLimit.min); // 1

  // 上界钳位（三项字号上限统一 32px）
  const aboveMax = clampAppearanceSettings({
    fontSize: 99,
    codeFontSize: 64,
    fileReadingFontSize: 48,
    contrast: 150,
    backgroundOpacity: 180,
    conversationWidth: 9999,
    liveThreadCacheLimit: 100,
  });
  assert.equal(aboveMax.fontSize, 32);
  assert.equal(aboveMax.codeFontSize, 32);
  assert.equal(aboveMax.fileReadingFontSize, 32);
  assert.equal(aboveMax.contrast, 100);
  assert.equal(aboveMax.backgroundOpacity, 100);
  assert.equal(aboveMax.conversationWidth, 3840);
  assert.equal(aboveMax.liveThreadCacheLimit, 20);

  // 小数取整、数字字符串、manual/auto 主题模式单一口径与无效字段回退基线
  const base = clampAppearanceSettings({
    themeMode: "dark",
    themePreset: "chatgpt",
    fontSize: 16,
    conversationWidth: 1100,
    backgroundFit: "contain",
  });
  assert.equal(base.themeMode, "manual");
  const patched = clampAppearanceSettings(
    {
      themeMode: "auto",
      themePreset: "INVALID PRESET!",
      fontSize: "17.6",
      codeFontSize: Number.NaN,
      fileReadingFontSize: Number.POSITIVE_INFINITY,
      contrast: "62.4",
      backgroundOpacity: "not-a-number",
      backgroundFit: "stretch",
      conversationWidth: null,
      liveThreadCacheLimit: "9",
      uiFont: "Inter;bad{}",
      codeFont: "JetBrains Mono",
    },
    base,
  );
  assert.equal(patched.themeMode, "auto");
  assert.equal(clampAppearanceSettings({ themeMode: "system" }, patched).themeMode, "auto");
  assert.equal(clampAppearanceSettings({ themeMode: "manual" }, patched).themeMode, "manual");
  assert.equal(patched.themePreset, "chatgpt");
  assert.equal(patched.fontSize, 18);
  assert.equal(patched.codeFontSize, 12);
  assert.equal(patched.fileReadingFontSize, 13);
  assert.equal(patched.contrast, 62);
  assert.equal(patched.backgroundPreset, "parity-mist");
  assert.equal(patched.backgroundOpacity, 30);
  assert.equal(patched.backgroundFit, "contain");
  assert.equal(patched.conversationWidth, 1100);
  assert.equal(patched.liveThreadCacheLimit, 9);
  assert.equal(patched.uiFont, "");
  assert.equal(patched.codeFont, "JetBrains Mono");
});

// 搬自 6072e9be6 scripts/harness-ui-state/03-files-subagents-filters.case.mjs:2145-2233（LP-0332）
test("LP-0332：appearanceModel 统一 manual/auto 单一口径并对齐 03-files-subagents-filters.case.mjs:2145-2233 默认配置、阅读字号与多主题色板隔离", async () => {
  // 1) appearanceModel.ts：DEFAULT_APPEARANCE_SETTINGS.themeMode 与 clampAppearanceSettings 统一 manual/auto 单一口径
  assert.equal(DEFAULT_APPEARANCE_SETTINGS.themeMode, "manual");
  assert.equal(clampAppearanceSettings().themeMode, "manual");
  assert.equal(clampAppearanceSettings({ themeMode: "auto" }).themeMode, "auto");
  assert.equal(clampAppearanceSettings({ themeMode: "manual" }).themeMode, "manual");
  assert.equal(clampAppearanceSettings({ themeMode: "system" }).themeMode, "manual");
  assert.equal(clampAppearanceSettings({ themeMode: "dark" }, { themeMode: "auto" }).themeMode, "auto");
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("auto", "dark"), { themeMode: "auto", theme: "dark" });
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("system", "light"), { themeMode: "auto", theme: "light" });
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("dark", "light"), { themeMode: "manual", theme: "dark" });
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("light", "dark"), { themeMode: "manual", theme: "light" });

  // 2) 搬运 03-files-subagents-filters.case.mjs:2145-2233：真实 theme.js 读取默认配置、阅读字号钳位、旧颜色兼容与多主题色板隔离
  const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
  const restoreThemeStorage = saveGlobalProps("localStorage");
  const origAppearance = themeMod.appearance;
  const disk = new Map();
  globalThis.localStorage = {
    getItem: key => (disk.has(key) ? disk.get(key) : null),
    setItem: (key, value) => disk.set(key, String(value)),
    removeItem: key => disk.delete(key),
    clear: () => disk.clear(),
  };
  try {
    const loaded = await themeMod.loadBuiltinThemes({
      force: true,
      fetchImpl: async url => {
        const fileName = String(url).split("/").pop();
        const body = readFileSync(path.join(REPO_ROOT, "assets/harness/themes", fileName), "utf8");
        return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
      },
    });
    assert.equal(loaded.ok, true);

    // 2a) 文件阅读字号默认 13，旧配置和新设置都限制在 6 至 32 且独立于全局字号（原 case:2145-2168）
    for (const [saved, expected] of [
      [undefined, 13],
      [null, 13],
      [6, 6],
      [12, 12],
      [13, 13],
      [14, 14],
      [16, 16],
      [32, 32],
      [40, 32],
      [5, 6],
      ["8", 13],
    ]) {
      globalThis.localStorage.setItem("elves-web-appearance", JSON.stringify({ fontSize: 20, fileReadingFontSize: saved }));
      const next = themeMod.readAppearance();
      themeMod.setAppearance(next);
      assert.equal(themeMod.currentFileReadingFontSize(), expected);
      assert.equal(next.fontSize, 20);
    }
    assert.equal(themeMod.defaultAppearance().fileReadingFontSize, 13);

    // 2b) 新会话设置默认仅 Codex、正文 950、界面 14/代码 12/文件阅读 13px、themeMode=manual，兼容旧颜色及隔离主题（原 case:2170-2233）
    disk.clear();
    const defaults = themeMod.readAppearance();
    assert.equal(defaults.themeMode, "manual");
    assert.equal(defaults.themeMode, DEFAULT_APPEARANCE_SETTINGS.themeMode);
    assert.deepEqual(JSON.parse(JSON.stringify(defaults.sessionTypes)), {
      codex: true,
      claude: false,
      antigravity: false,
    });
    assert.equal(defaults.conversationWidth, 950);
    assert.equal(defaults.fontSize, 14);
    assert.equal(defaults.codeFontSize, 12);
    assert.equal(defaults.fileReadingFontSize, 13);
    assert.equal(defaults.uiFont, "");
    assert.equal(defaults.codeFont, "");
    assert.equal(defaults.themePreset, "elver");
    assert.deepEqual(JSON.parse(JSON.stringify(defaults.colors)), {
      light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
      dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 },
    });
    // 2026-12-17 用户要求默认内置背景透明度由旧 5 调整为 30%，与 DEFAULT_APPEARANCE_SETTINGS 一致
    assert.equal(defaults.backgroundOpacity, 30);
    assert.equal(defaults.backgroundOpacity, DEFAULT_APPEARANCE_SETTINGS.backgroundOpacity);

    // 核对 appearanceModel BUILTIN_THEME_PRESETS 与 theme.js 默认色板同源
    const elverPreset = BUILTIN_THEME_PRESETS.find(item => item.id === "elver");
    assert.deepEqual(elverPreset?.colors, defaults.colors);

    globalThis.localStorage.setItem(
      "elves-web-appearance",
      JSON.stringify({
        fontSize: 17,
        codeFontSize: 18,
        fileReadingFontSize: 15,
        conversationWidth: 100000,
        uiFont: "Consolas;url(invalid)",
        colors: { dark: { background: "#232323" } },
      }),
    );
    const migrated = themeMod.readAppearance();
    assert.equal(migrated.fontSize, 17);
    assert.equal(migrated.conversationWidth, 950);
    assert.equal(migrated.codeFontSize, 18);
    assert.equal(migrated.fileReadingFontSize, 15);
    assert.equal(migrated.uiFont, "");
    assert.equal(migrated.colors.dark.background, "#232323");
    assert.equal(migrated.palettes["vscode-plus"].dark.background, "#1f1f1f");
    migrated.palettes["vscode-plus"].dark.background = "#123456";
    assert.equal(migrated.palettes.chatgpt.dark.background, "#232323");

    globalThis.localStorage.setItem(
      "elves-web-appearance",
      JSON.stringify({
        theme: "dark",
        themePreset: "vscode-plus",
        palettes: {
          elver: { light: { button: "#123456", contrast: 0 } },
          "vscode-plus": { dark: { button: "#abcdef", contrast: 100 } },
        },
        backgroundOpacity: 1,
      }),
    );
    const configured = themeMod.readAppearance();
    assert.equal(configured.themePreset, "vscode-plus");
    assert.equal(configured.colors.dark.button, "#abcdef");
    assert.equal(configured.colors.dark.contrast, 100);
    assert.equal(configured.palettes.elver.light.button, "#123456");
    assert.equal(configured.palettes.elver.light.contrast, 0);
    assert.equal(configured.palettes.elver.dark.button, "#16a34a");
    assert.equal(configured.palettes.elver.dark.contrast, 60);
    assert.equal(configured.backgroundOpacity, 1);
  } finally {
    themeMod.setAppearance(origAppearance);
    restoreThemeStorage();
  }
});

/* ---------- 2. Gemini 4 与通用思考深度能力表 ---------- */

test("resolveSupportedReasoningEfforts：Gemini 4 Neon / Hydrogen 开放 xhigh 且全系不暴露 minimal", () => {
  const xhighModels = [
    "gemini-4-neon",
    "google/gemini-4-neon",
    "models/gemini-4-neon-xhigh",
    "gemini/gemini-4-neon-20260501",
    "Gemini 4 Neon",
    "gemini-4-hydrogen",
    "google/gemini-4-hydrogen-tiered-high",
    "team/gemini-4-hydrogen-xhigh",
    "Gemini 4 Hydrogen",
  ];

  for (const modelId of xhighModels) {
    assert.equal(isGemini4Model(modelId), true, `${modelId} 应识别为 Gemini 4`);
    assert.equal(isGemini4XhighModel(modelId), true, `${modelId} 应支持 xhigh`);
    const resolved = resolveSupportedReasoningEfforts(modelId);
    assert.deepEqual(resolved, ["low", "medium", "high", "xhigh"], `${modelId} 默认思考深度表不匹配`);
    assert.equal(resolved.includes("minimal"), false, `${modelId} 严禁暴露 minimal`);

    // 即使上游目录传入 minimal 或 max/ultra，也必须过滤 minimal 并保持 Neon/Hydrogen 支持上限 xhigh
    const withExplicit = resolveSupportedReasoningEfforts(modelId, ["minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(withExplicit, ["low", "medium", "high", "xhigh"]);
    assert.equal(withExplicit.includes("minimal"), false);

    // 钳位校验：选择 xhigh 必须保留 xhigh，绝不降成 high；过低 minimal 抬升至 low
    assert.equal(clampReasoningEffort(modelId, "xhigh"), "xhigh");
    assert.equal(clampReasoningEffort(modelId, "minimal"), "low");
  }
});

test("resolveSupportedReasoningEfforts：Gemini 4 Carbon / Argon 及未确认 4 代截断为 high 且不暴露 minimal", () => {
  const highCappedModels = [
    "gemini-4-carbon",
    "google/gemini-4-carbon-xhigh",
    "Gemini 4 Carbon",
    "gemini-4-argon",
    "models/gemini-4-argon-preview",
    "gemini-4-argon-xhigh",
    "Gemini 4 Argon",
    "gemini-4-pro",
    "gemini-4",
  ];

  for (const modelId of highCappedModels) {
    assert.equal(isGemini4Model(modelId), true, `${modelId} 应识别为 Gemini 4`);
    assert.equal(isGemini4XhighModel(modelId), false, `${modelId} 禁止开放 xhigh`);
    const resolved = resolveSupportedReasoningEfforts(modelId);
    assert.deepEqual(resolved, ["low", "medium", "high"], `${modelId} 最高应截断为 high`);
    assert.equal(resolved.includes("xhigh"), false, `${modelId} 不得暴露 xhigh`);
    assert.equal(resolved.includes("minimal"), false, `${modelId} 严禁暴露 minimal`);

    // 上游若误报 minimal / xhigh，必须剥离 minimal 并将 xhigh 截断为 high
    const withExplicit = resolveSupportedReasoningEfforts(modelId, ["minimal", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(withExplicit, ["low", "medium", "high"]);

    // 仅传 ["low", "xhigh"] 时 xhigh 截断归并到 high
    const xhighOnly = resolveSupportedReasoningEfforts(modelId, ["low", "xhigh"]);
    assert.deepEqual(xhighOnly, ["low", "high"]);

    // 钳位校验：xhigh 必须截断为 high，minimal 抬升为 low
    assert.equal(clampReasoningEffort(modelId, "xhigh"), "high");
    assert.equal(clampReasoningEffort(modelId, "minimal"), "low");
  }
});

test("resolveSupportedReasoningEfforts：其他模型家族与标准中文「思考深度」标签严格对齐", () => {
  assert.equal(REASONING_EFFORT_FIELD_LABEL, "思考深度");
  assert.deepEqual(REASONING_EFFORT_LABELS, {
    none: "无",
    minimal: "最低",
    low: "轻度",
    medium: "中",
    high: "高",
    xhigh: "极高",
    max: "Max",
    ultra: "Ultra",
  });
  assert.equal(formatReasoningEffortLabel("xhigh"), "极高");
  assert.equal(formatReasoningEffortLabel("max"), "Max");
  assert.equal(formatReasoningEffortLabel("ultra"), "Ultra");

  // Gemini 3 系列沿用各自能力
  assert.deepEqual(resolveSupportedReasoningEfforts("gemini-3.0-pro"), ["low", "high"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("gemini-3.1-pro"), ["low", "medium", "high"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("gemini-3-flash"), ["minimal", "low", "medium", "high"]);

  // Claude / GPT / DeepSeek
  assert.deepEqual(resolveSupportedReasoningEfforts("claude-opus-4-7"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("claude-sonnet-4-6"), ["low", "medium", "high", "max"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("gpt-6.1-sol"), ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("deepseek-r1"), ["high", "max"]);

  // 非 Gemini 4 模型透传显式目录并按标准顺序排序
  assert.deepEqual(resolveSupportedReasoningEfforts("custom-model", [{ reasoningEffort: "high" }, "low", { effort: "xhigh" }, "low"]), [
    "low",
    "high",
    "xhigh",
  ]);

  // buildReasoningEffortOptions 返回标准中文标签选项
  const neonOptions = buildReasoningEffortOptions("gemini-4-neon");
  assert.deepEqual(neonOptions, [
    { value: "low", label: "轻度" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
  ]);
});

/* ---------- 3. 跨实例 MCP / Skills 扩展矩阵过滤与归并 ---------- */

test("buildExtensionMatrixRows：跨实例同名条目自动归并并生成完整 (entryId × instanceId) 矩阵", () => {
  const instances = [
    { id: "codex:local", name: "Codex", backend: "codex", available: true, isWsl: false },
    { id: "claude:wsl-us", name: "Claude", backend: "claude", available: true, isWsl: true, distribution: "wsl-elves-us" },
    { id: "antigravity:local", name: "Antigravity", backend: "antigravity", available: false, isWsl: false, error: "CLI 未启动" },
  ];

  // 同名 context7 拆分成两条按实例上报的记录，应自动归并为单行矩阵
  const entries = [
    {
      id: "context7",
      kind: "mcp",
      scope: "user",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      instanceId: "codex:local",
      enabled: true,
    },
    {
      id: "context7",
      kind: "mcp",
      description: "文档检索 MCP",
      enabled: { "claude:wsl-us": true, "antigravity:local": true },
    },
    {
      id: "internal-sse",
      kind: "mcp",
      scope: "project",
      transport: "sse",
      url: "https://mcp.internal.example/sse?token=secret123&env=dev",
      enabled: { "codex:local": false, "claude:wsl-us": false },
    },
  ];

  const rows = buildExtensionMatrixRows(instances, entries);
  assert.equal(rows.length, 2, "重复 id 应归并为 1 行，总计 2 行");

  const ctxRow = rows[0];
  assert.equal(ctxRow.id, "context7");
  assert.equal(ctxRow.description, "文档检索 MCP");
  assert.equal(ctxRow.targetPreview, "npx -y @upstash/context7-mcp");
  assert.equal(ctxRow.cells.length, 3);
  assert.equal(ctxRow.cellsByInstance["codex:local"].enabled, true);
  assert.equal(ctxRow.cellsByInstance["claude:wsl-us"].enabled, true);
  // 不可用实例即便原映射为 true，单元格也必须标为 available=false / enabled=false，并保留原因
  assert.equal(ctxRow.cellsByInstance["antigravity:local"].available, false);
  assert.equal(ctxRow.cellsByInstance["antigravity:local"].enabled, false);
  assert.equal(ctxRow.cellsByInstance["antigravity:local"].disabledReason, "CLI 未启动");
  assert.equal(ctxRow.enabledCount, 2);
  assert.equal(ctxRow.availableCount, 2);
  assert.equal(ctxRow.allEnabled, true);
  assert.deepEqual(ctxRow.bulkEnableTargets, []);
  assert.deepEqual(ctxRow.bulkDisableTargets, ["codex:local", "claude:wsl-us"]);

  // URL 查询参数自动脱敏
  const sseRow = rows[1];
  assert.equal(sseRow.targetPreview, "mcp.internal.example/sse?token=•••&env=•••");
  assert.equal(sseRow.enabledCount, 0);
  assert.deepEqual(sseRow.bulkEnableTargets, ["codex:local", "claude:wsl-us"]);
});

test("buildExtensionMatrixRows：支持 query / scopeFilter / backendFilter 过滤与远程脱敏隔离", () => {
  const instances = [
    { id: "codex:local", name: "Codex", backend: "codex", available: true, isWsl: false, readsAgentsSkills: true },
    { id: "claude:local", name: "Claude", backend: "claude", available: true, isWsl: false },
    { id: "antigravity:local", name: "Antigravity", backend: "antigravity", available: true, isWsl: false, readsAgentsSkills: true },
    { id: "codex:wsl-ubuntu", name: "Codex WSL", backend: "codex", available: true, isWsl: true, distribution: "Ubuntu" },
  ];

  // >=4 实例切换纯图标表头，环境分组正确合并相邻同环境
  assert.equal(MATRIX_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyMatrixHeader(instances), true);
  assert.equal(isIconOnlyMatrixHeader(instances.slice(0, 3)), false);
  assert.equal(isIconOnlyMatrixHeader(instances.slice(0, 2), true), true);
  const envGroups = groupInstancesByEnvironment(instances);
  assert.deepEqual(
    envGroups.map(g => ({ key: g.key, count: g.items.length })),
    [
      { key: "local", count: 3 },
      { key: "wsl:Ubuntu", count: 1 },
    ],
  );

  const skills = [
    {
      id: "root-cause-analysis",
      name: "根因分析",
      kind: "skill",
      scope: "user",
      description: "系统性定位软件缺陷根因",
      path: "C:/Users/demo/.agents/skills/root-cause-analysis/SKILL.md",
      content: "# Secret local workflow",
      enabled: { "codex:local": true, "claude:local": false, "antigravity:local": true },
    },
    {
      id: "project-lint",
      name: "项目规范检查",
      kind: "skill",
      scope: "project",
      description: "仓库内项目级检查脚本",
      path: "E:/repo/.claude/skills/project-lint/SKILL.md",
      enabled: { "codex:local": false, "claude:local": false },
    },
  ];

  // scopeFilter: enabled / disabled / project
  assert.deepEqual(
    buildExtensionMatrixRows(instances, skills, { scopeFilter: "enabled" }).map(r => r.id),
    ["root-cause-analysis"],
  );
  assert.deepEqual(
    buildExtensionMatrixRows(instances, skills, { scopeFilter: "disabled" }).map(r => r.id),
    ["project-lint"],
  );
  assert.deepEqual(
    buildExtensionMatrixRows(instances, skills, { scopeFilter: "project" }).map(r => r.id),
    ["project-lint"],
  );

  // backendFilter 仅保留 claude 实例列，并按可见实例重算 enabledCount
  const claudeOnly = buildExtensionMatrixRows(instances, skills, { backendFilter: "claude", scopeFilter: "enabled" });
  assert.equal(claudeOnly.length, 0, "root-cause-analysis 在 claude:local 未启用，过滤后应为 0 行");

  const codexOnly = buildExtensionMatrixRows(instances, skills, { backendFilter: "codex" });
  assert.equal(codexOnly[0].cells.length, 2);
  assert.deepEqual(
    codexOnly[0].cells.map(c => c.instanceId),
    ["codex:local", "codex:wsl-ubuntu"],
  );

  // 远程脱敏（remoteMasked: true）：隐藏 path / content，且路径关键字不得被搜索命中
  const localPathSearch = buildExtensionMatrixRows(instances, skills, { query: "Users/demo", remoteMasked: false });
  assert.equal(localPathSearch.length, 1);
  assert.equal(localPathSearch[0].path, "C:/Users/demo/.agents/skills/root-cause-analysis/SKILL.md");

  const remotePathSearch = buildExtensionMatrixRows(instances, skills, { query: "Users/demo", remoteMasked: true });
  assert.equal(remotePathSearch.length, 0, "远程脱敏态不得泄露或匹配本机路径");
  const remoteRows = buildExtensionMatrixRows(instances, skills, { remoteMasked: true });
  assert.equal(remoteRows[0].path, "");
  assert.equal(remoteRows[0].content, "");

  // MCP 表单校验
  assert.equal(validateMcpEntryDraft({ id: "", transport: "stdio", command: "" }).valid, false);
  assert.equal(
    validateMcpEntryDraft({ id: "context7", transport: "stdio", command: "npx" }, { mode: "create", existingIds: new Set(["context7"]) }).valid,
    false,
  );
  assert.equal(validateMcpEntryDraft({ id: "remote-mcp", transport: "http", url: "ftp://invalid" }).valid, false);
  assert.equal(validateMcpEntryDraft({ id: "remote-mcp", transport: "http", url: "https://mcp.example.com" }).valid, true);
});

/* ---------- 4. 共享设置 revision 冲突防覆盖逻辑 ---------- */

test("detectSharedSettingsConflict：存在未保存本地草稿且版本不一致时返回冲突态，严禁静默覆盖", () => {
  // 核心冲突场景：服务端版本前进 + 存在未保存本地草稿
  const forwardConflict = detectSharedSettingsConflict({
    localRevision: 5,
    serverRevision: 6,
    hasLocalDraft: true,
  });
  assert.equal(forwardConflict.hasConflict, true);
  assert.equal(forwardConflict.canAutoApplyServer, false);
  assert.equal(forwardConflict.revisionMismatch, true);
  assert.equal(forwardConflict.action, "prompt-merge");
  assert.match(forwardConflict.message, /v5\s*→\s*v6/);

  // 反向/异常版本不一致 + 存在本地草稿：仍返回冲突态，严禁静默丢弃草稿
  const reverseConflict = detectSharedSettingsConflict({
    localRevision: 8,
    serverRevision: 7,
    hasLocalDraft: true,
  });
  assert.equal(reverseConflict.hasConflict, true);
  assert.equal(reverseConflict.canAutoApplyServer, false);
  assert.equal(reverseConflict.action, "prompt-merge");

  // 服务重启 epoch 变更 + 存在本地草稿：即使数字版本相同也必须返回冲突态
  const epochConflict = detectSharedSettingsConflict({
    localRevision: 3,
    serverRevision: 3,
    localEpoch: "epoch-a",
    serverEpoch: "epoch-b",
    hasLocalDraft: true,
  });
  assert.equal(epochConflict.hasConflict, true);
  assert.equal(epochConflict.epochChanged, true);
  assert.equal(epochConflict.canAutoApplyServer, false);
  assert.equal(epochConflict.action, "prompt-merge");

  // 版本一致 + 存在本地草稿：无冲突，正常编辑
  const sameRevision = detectSharedSettingsConflict({
    localRevision: 5,
    serverRevision: 5,
    hasLocalDraft: true,
  });
  assert.equal(sameRevision.hasConflict, false);
  assert.equal(sameRevision.canAutoApplyServer, false);
  assert.equal(sameRevision.action, "none");

  // 无本地草稿 + 服务端版本前进：允许安全自动刷新
  const autoRefresh = detectSharedSettingsConflict({
    localRevision: 5,
    serverRevision: 7,
    hasLocalDraft: false,
  });
  assert.equal(autoRefresh.hasConflict, false);
  assert.equal(autoRefresh.canAutoApplyServer, true);
  assert.equal(autoRefresh.action, "auto-refresh");

  // 无本地草稿 + 同 epoch 迟到旧快照：忽略防止状态回滚
  const staleSnapshot = detectSharedSettingsConflict({
    localRevision: 7,
    serverRevision: 6,
    localEpoch: "epoch-a",
    serverEpoch: "epoch-a",
    hasLocalDraft: false,
  });
  assert.equal(staleSnapshot.hasConflict, false);
  assert.equal(staleSnapshot.canAutoApplyServer, false);
  assert.equal(staleSnapshot.shouldIgnoreStale, true);
  assert.equal(staleSnapshot.action, "ignore-stale");
});

test("mergeSharedSettingsDraft：三方合并采纳服务端无冲突改动并完整保留本地编辑字段", () => {
  const base = {
    conversationWidth: 950,
    sendShortcut: "ctrl_enter",
    sessionSendMode: "queue",
  };
  const server = {
    conversationWidth: 1120, // 服务端改了宽度
    sendShortcut: "enter", // 服务端和本地都改了，但方向不同
    sessionSendMode: "queue",
  };
  const localDraft = {
    conversationWidth: 950, // 本地未改
    sendShortcut: "ctrl_enter", // 未改？改为不同值模拟冲突
    sessionSendMode: "steer", // 仅本地修改
  };

  // 先测无重叠冲突：width 采纳服务端 1120，sendShortcut 采纳服务端 enter，sessionSendMode 保留本地 steer
  const cleanMerge = mergeSharedSettingsDraft(server, localDraft, base);
  assert.deepEqual(cleanMerge.merged, {
    conversationWidth: 1120,
    sendShortcut: "enter",
    sessionSendMode: "steer",
  });
  assert.deepEqual(cleanMerge.adoptedFromServer.sort(), ["conversationWidth", "sendShortcut"]);
  assert.deepEqual(cleanMerge.preservedFromLocal, ["sessionSendMode"]);
  assert.deepEqual(cleanMerge.conflictedFields, []);

  // 再测同字段双端冲突：双方均修改 conversationWidth，保留本地草稿 1280 并显式标出 conflictedFields
  const conflictedMerge = mergeSharedSettingsDraft({ ...base, conversationWidth: 1120 }, { ...base, conversationWidth: 1280 }, base);
  assert.equal(conflictedMerge.merged.conversationWidth, 1280);
  assert.deepEqual(conflictedMerge.conflictedFields, ["conversationWidth"]);
});

/* ---------- 5. 平台快捷键、能力边界与命名校验 ---------- */

test("平台快捷键与能力边界：macOS/Win 快捷键区分、Antigravity 与远程网页禁用桌面 API 入口", () => {
  const macLabels = formatSendShortcutLabels("ctrl_enter", { isMac: true });
  assert.equal(macLabels.ctrlEnterOptionLabel, "⌘ + Enter");
  assert.equal(macLabels.settingSummary, "⌘ + Enter 发送，Enter 换行");

  const winLabels = formatSendShortcutLabels("enter", { isMac: false });
  assert.equal(winLabels.ctrlEnterOptionLabel, "Ctrl + Enter");
  assert.equal(winLabels.settingSummary, "Enter 发送，Ctrl + Enter 换行");

  const desktopCaps = { desktopInstanceApiSettings: true, desktopMcpManagement: true, desktopSkillsManagement: true };
  const webCaps = { desktopInstanceApiSettings: false, desktopMcpManagement: false, desktopSkillsManagement: false };

  // 桌面端仅 Codex / Claude 允许单实例 API 设置，Antigravity 严格禁用
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, desktopCaps, false), true);
  assert.equal(canOpenInstanceApiSettings({ backend: "claude", installed: true, canConfigureApi: true }, desktopCaps, false), true);
  assert.equal(canOpenInstanceApiSettings({ backend: "antigravity", installed: true, canConfigureApi: true }, desktopCaps, false), false);
  // 网页 / PWA / Android 与只读态一律禁止
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, webCaps, false), false);
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, desktopCaps, true), false);

  assert.equal(canManageExtensionOnDesktop("mcp", desktopCaps, false), true);
  assert.equal(canManageExtensionOnDesktop("mcp", webCaps, false), false);
  assert.equal(canManageExtensionOnDesktop("skill", desktopCaps, true), false);

  // 会话命名校验：标题长度（10～120）与提示词非空强校验（严格对齐 Rust conversation_naming.rs:200）
  assert.ok(DEFAULT_CONVERSATION_NAMING_PROMPT.trim().length > 20, "内置默认会话命名提示词必须非空");
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
      maxTitleChars: 36,
      refreshEnabled: true,
    }).valid,
    true,
  );
  // 留空或纯空白提示词必须拒绝，避免提交后端触发 400
  const emptyPromptCheck = validateConversationNamingDraft({
    enabled: true,
    instanceId: "codex:local",
    model: "gpt-5",
    systemPrompt: "",
    maxTitleChars: 36,
    refreshEnabled: true,
  });
  assert.equal(emptyPromptCheck.valid, false);
  assert.ok(emptyPromptCheck.promptError);
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: "   \n\t  ",
      maxTitleChars: 36,
      refreshEnabled: true,
    }).valid,
    false,
  );
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: "bad\u0007control",
      maxTitleChars: 36,
      refreshEnabled: true,
    }).valid,
    false,
  );
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
      maxTitleChars: 9,
      refreshEnabled: true,
    }).valid,
    false,
  );
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
      maxTitleChars: 121,
      refreshEnabled: true,
    }).valid,
    false,
  );
});

test("R1-B P0-3：SettingsApiAdapter 真实对接后端 5 组设置端点、回填服务端 revision 并按需拉取 Skill 详情", async () => {
  const requests = [];
  const adapter = createDefaultSettingsApiAdapter({
    request: async (apiPath, options = {}) => {
      requests.push({ apiPath, method: options.method, body: options.body });
      if (apiPath === "/api/settings/shared" && options.method === "GET") {
        return createSharedSettingsSnapshotFixture({ revision: 7, conversationWidth: 1080, systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT });
      }
      if (apiPath === "/api/settings/shared" && options.method === "POST") {
        // 模拟后端跳号返回权威 revision=12（而非盲猜 prev+1=8）
        return createSharedSettingsSnapshotFixture({ revision: 12, conversationWidth: 1200, systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT });
      }
      if (apiPath === "/api/settings/conversation-naming") {
        return {
          ok: true,
          defaults: {
            enabled: false,
            instanceId: "codex:local",
            model: "",
            systemPrompt: "SERVER_DEFAULT_NAMING_PROMPT",
            maxTitleChars: 36,
            refreshEnabled: true,
          },
          status: {},
        };
      }
      if (apiPath === "/api/settings/environments") {
        return {
          ok: true,
          environments: [],
          types: [],
          instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
        };
      }
      if (apiPath === "/api/settings/mcp") {
        return {
          ok: true,
          registryRevision: "mcp-rev-2",
          desktopManagement: true,
          remoteMasked: false,
          readOnly: false,
          instances: [{ id: "codex:local", name: "Codex", backend: "codex", available: true, revision: "inst-rev-1" }],
          servers: [{ id: "context7", transport: "stdio", command: "npx", args: ["-y", "ctx7"], enabled: { "codex:local": true } }],
          discovered: [],
        };
      }
      if (apiPath === "/api/settings/skills") {
        if (options.body?.action === "detail") {
          return {
            ok: true,
            id: "rca",
            name: "根因分析",
            description: "分析缺陷根因",
            body: "# Body",
            skillMd: "---\nname: rca\n---\n# Body",
            files: [{ path: "SKILL.md", bytes: 24 }],
            fileCount: 1,
            totalBytes: 24,
            canonicalPath: "C:/Users/demo/.agents/skills/rca",
            isExternalLink: false,
            targetPaths: [],
          };
        }
        return {
          ok: true,
          registryRevision: "skill-rev-1",
          canonicalDirPath: "C:/Users/demo/.agents/skills",
          desktopManagement: true,
          remoteMasked: false,
          readOnly: false,
          instances: [{ id: "codex:local", name: "Codex", backend: "codex", available: true, revision: "s-inst-1" }],
          skills: [{ id: "rca", name: "根因分析", description: "分析缺陷根因", fileCount: 1, totalBytes: 24, enabled: { "codex:local": true } }],
          discovered: [],
        };
      }
      throw new Error(`未预期请求: ${apiPath}`);
    },
  });

  const snap = await adapter.readSharedSettings();
  assert.equal(snap.revision, 7);
  assert.equal(snap.settings.projectThreadLimit, 20);

  const patch = buildSharedSettingsPatch(snap.settings, { ...snap.settings, conversationWidth: 1200 });
  assert.deepEqual(patch, { conversationWidth: 1200 });

  const saved = await adapter.saveSharedSettings({
    patch,
    expectedRevision: snap.revision,
    base: snap.rawSettings,
  });
  assert.equal(saved.revision, 12, "必须回填服务端返回的权威 revision，绝不盲猜 prev + 1");
  const saveReq = requests.find(r => r.apiPath === "/api/settings/shared" && r.method === "POST");
  assert.equal(saveReq.body.operation, "save");
  assert.equal(saveReq.body.expectedRevision, 7);
  assert.deepEqual(saveReq.body.patch, { conversationWidth: 1200 });

  const namingDefaults = await adapter.readConversationNamingDefaults();
  assert.equal(namingDefaults.defaults.systemPrompt, "SERVER_DEFAULT_NAMING_PROMPT");

  const envs = await adapter.readEnvironments(true);
  assert.equal(envs.instances.length, 1);
  assert.deepEqual(requests.find(r => r.apiPath === "/api/settings/environments")?.body, { force: true });

  await adapter.upsertMcp({
    mode: "edit",
    draft: { id: "context7", transport: "stdio", command: "npx", argsText: "-y ctx7" },
    expectedRegistryRevision: "mcp-rev-1",
    expectedInstanceRevisions: { "codex:local": "inst-rev-1" },
  });
  const upsertReq = requests.find(r => r.apiPath === "/api/settings/mcp");
  assert.equal(upsertReq.body.action, "upsert");
  assert.equal(upsertReq.body.mode, "update", "编辑模式必须映射为 Rust 协议要求的 mode='update'");

  const detail = await adapter.readSkillDetail("rca");
  assert.equal(detail.skillMd, "---\nname: rca\n---\n# Body");
  const detailReq = requests.find(r => r.apiPath === "/api/settings/skills" && r.body?.action === "detail");
  assert.deepEqual(detailReq?.body, { action: "detail", id: "rca" });
});

/* ---------- 6. 源码边界与产品规范守卫（4 组 12 子页架构） ---------- */

function collectTsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
    else if (name.endsWith(".ts") || name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

test("源码守卫：SettingsPage 满足 4 组 12 子页架构、1000px 上限、核心原语复用，且严禁泄露代理管理器 / OPT-016 / OPT-020 与禁用术语", () => {
  const settingsDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings");
  const allFiles = collectTsFiles(settingsDir);
  const relFiles = allFiles.map(f => path.relative(settingsDir, f).replace(/\\/g, "/"));
  assert.ok(relFiles.includes("SettingsPage.tsx"));
  assert.ok(relFiles.includes("runtimeBridge.ts"));
  assert.ok(relFiles.includes("index.ts"));

  // 确认已删除旧顶层 5 扁平组件文件
  for (const removed of ["AppearanceSection.tsx", "InstancesSection.tsx", "McpSection.tsx", "SkillsSection.tsx", "NamingShortcutsSection.tsx"]) {
    assert.equal(relFiles.includes(removed), false, `已退役旧扁平组件不应残留：${removed}`);
  }

  // 确认固定 4 组 12 子页主导航，并已彻底删除旧兼容别名 SETTINGS_NAV_GROUPS / SettingsSectionId / initialSection
  assert.equal("SETTINGS_NAV_GROUPS" in navMod, false, "旧兼容别名 SETTINGS_NAV_GROUPS 必须已删除");
  assert.equal("SETTINGS_NAV_GROUPS" in settingsModel, false, "settingsModel 不得再导出 SETTINGS_NAV_GROUPS");
  const pageIds = navMod.SETTINGS_PAGE_NAV_GROUPS.flatMap(group => group.items.map(item => item.id));
  assert.deepEqual(pageIds, [
    "general",
    "appearance",
    "shortcuts",
    "instances",
    "naming",
    "permissions",
    "instructions",
    "skills",
    "mcp",
    "hooks",
    "notifications",
    "diagnostics",
  ]);

  const parsedSettingsFiles = new Map(
    allFiles.map(file => {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
      return [path.relative(settingsDir, file).replace(/\\/g, "/"), parseSourceAst(rel)];
    }),
  );

  // 1. 严禁暴露代理管理器业务页面与接口；2. 严禁包含 OPT-016 / OPT-020（仅检查 AST 字符串/模板/JSX 文本，自动排除注释）
  const forbiddenCodeTexts = ["渠道管理", "本地代理", "上下文压缩", "/api/management/", "/management/", "OPT-016", "OPT-020", "会话搜索", "权限弹窗"];
  // 3. UI-004 术语守卫：全文件严禁使用旧称
  const forbiddenTerms = ["推理等级", "思考等级", "思路深度"];
  let blindRevisionIncrement = null;
  for (const [rel, { src, program }] of parsedSettingsFiles.entries()) {
    const codeTexts = collectCodeTexts(program);
    for (const forbidden of forbiddenCodeTexts) {
      assert.equal(
        codeTexts.some(t => t.includes(forbidden)),
        false,
        `${rel} 业务代码严禁包含范围外/代理管理器内容：${forbidden}`,
      );
    }
    for (const term of forbiddenTerms) {
      assert.equal(src.includes(term), false, `${rel} 严禁使用已废止术语：${term}`);
    }
    walkAst(program, node => {
      if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "setRevision") {
        const arg0 = node.arguments?.[0];
        const hasPlusOne = arg => arg?.type === "BinaryExpression" && arg.operator === "+" && arg.right?.type === "Literal" && arg.right.value === 1;
        if (hasPlusOne(arg0) || (arg0?.type === "ArrowFunctionExpression" && hasPlusOne(arg0.body))) {
          blindRevisionIncrement = rel;
        }
      }
    });
  }
  assert.equal(blindRevisionIncrement, null, `禁止盲猜 prev + 1 递增 revision（命中 ${blindRevisionIncrement}）`);

  // 4. 关键布局、表面透传与 12 子页核心契约（AST 精确核对，不绑死空格/变量名）
  const pageAst = parsedSettingsFiles.get("SettingsPage.tsx");
  const generalAst = parsedSettingsFiles.get("general/GeneralSection.tsx");
  const appearanceAst = parsedSettingsFiles.get("appearance/AppearanceSection.tsx");
  const colorOverrideAst = parsedSettingsFiles.get("appearance/ColorOverrideList.tsx");
  const namingAst = parsedSettingsFiles.get("agents/ConversationNamingSection.tsx");
  const mcpModalsAst = parsedSettingsFiles.get("extensions/McpModals.tsx");
  const extShellAst = parsedSettingsFiles.get("extensions/ExtensionMatrixShell.tsx");
  const skillsAst = parsedSettingsFiles.get("extensions/SkillsSection.tsx");
  const promptDialogAst = parsedSettingsFiles.get("shared/SettingsPromptDialog.tsx");
  const navSidebarAst = parsedSettingsFiles.get("shared/SettingsNavSidebar.tsx");
  const settingRowAst = parsedSettingsFiles.get("shared/SettingRow.tsx");
  const extraCardsAst = parsedSettingsFiles.get("instances/ExtraSettingsCards.tsx");
  const permAst = parsedSettingsFiles.get("agents/PermissionsSection.tsx");
  const skillsModalsAst = parsedSettingsFiles.get("extensions/SkillsModals.tsx");
  const mcpSectionAst = parsedSettingsFiles.get("extensions/McpSection.tsx");
  const identityRowAst = parsedSettingsFiles.get("instances/InstanceIdentityRow.tsx");
  const instModelAst = parsedSettingsFiles.get("model/instanceSettingsModel.ts");
  const reasoningModelAst = parsedSettingsFiles.get("model/reasoningEffortModel.ts");

  const pageTexts = collectCodeTexts(pageAst.program);
  assert.ok(
    pageTexts.some(t => t.includes("max-w-[1000px]")),
    "右侧滚动内容区必须约束最大宽度 1000px",
  );
  assert.ok(
    collectJsxElements(pageAst.program, "div").some(el => getStaticJsxAttrText(getJsxAttr(el.openingElement, "data-workspace-surface")) === "page"),
    "设置页根节点必须声明 data-workspace-surface='page' 以支持透明背景图",
  );
  let callsHasOpenOverlay = false;
  let checksInstancesPreload = false;
  const isInstancesEq = expr => {
    const cur = unwrapTsExpr(expr);
    if (cur?.type !== "BinaryExpression" || cur.operator !== "===") return false;
    const left = unwrapTsExpr(cur.left);
    const right = unwrapTsExpr(cur.right);
    const leftIsLit = left?.type === "Literal" && left.value === "instances";
    const rightIsLit = right?.type === "Literal" && right.value === "instances";
    if (!leftIsLit && !rightIsLit) return false;
    const other = leftIsLit ? right : left;
    return other?.type === "Identifier" || other?.type === "MemberExpression";
  };
  const refsTargetInstance = expr => hasAstNode(expr, inner => inner.type === "Identifier" && inner.name === "targetInstance");
  const flattenLogicalAnd = (expr, out = []) => {
    const cur = unwrapTsExpr(expr);
    if (cur?.type === "LogicalExpression" && cur.operator === "&&") {
      flattenLogicalAnd(cur.left, out);
      flattenLogicalAnd(cur.right, out);
    } else if (cur) {
      out.push(cur);
    }
    return out;
  };
  walkAst(pageAst.program, node => {
    if (
      node.type === "CallExpression" &&
      ((node.callee?.type === "Identifier" && node.callee.name === "hasOpenOverlay") ||
        (node.callee?.type === "MemberExpression" && node.callee.property?.name === "hasOpenOverlay"))
    ) {
      callsHasOpenOverlay = true;
    }
    if (node.type === "LogicalExpression" && node.operator === "&&") {
      const parts = flattenLogicalAnd(node);
      if (parts.some(isInstancesEq) && parts.some(refsTargetInstance)) {
        checksInstancesPreload = true;
      }
    } else if (node.type === "IfStatement") {
      const testHasInstances = hasAstNode(node.test, isInstancesEq);
      const testHasTarget = refsTargetInstance(node.test);
      if (testHasInstances && hasAstNode(node.consequent, child => child.type === "IfStatement" && refsTargetInstance(child.test))) {
        checksInstancesPreload = true;
      }
      if (testHasTarget && hasAstNode(node.consequent, child => child.type === "IfStatement" && hasAstNode(child.test, isInstancesEq))) {
        checksInstancesPreload = true;
      }
    }
  });
  assert.ok(callsHasOpenOverlay, "Esc 仲裁必须优先交由统一浮层栈 hasOpenOverlay() 消费");
  assert.ok(
    pageTexts.some(t => t.includes(":not([data-ending-style])")),
    "Esc 弹层判定必须排除退场中的 [data-ending-style] 节点",
  );
  assert.ok(checksInstancesPreload, "悬停/聚焦会话实例导航应仅预读当前记住的单个实例（同时校验 instances 与 targetInstance）");
  assert.ok(generalAst.src.includes("projectThreadLimit"), "GeneralSection 必须包含 projectThreadLimit 控制项");
  assert.ok(containsJsxElementNamed(generalAst.program, "Segmented"), "GeneralSection 必须复用 Segmented");
  assert.ok(containsJsxElementNamed(appearanceAst.program, "ColorOverrideList"), "AppearanceSection 必须装配 ColorOverrideList");
  assert.ok(containsJsxElementNamed(colorOverrideAst.program, "ColorPickerPopover"), "ColorOverrideList 必须复用 ColorPickerPopover");
  assert.ok(
    collectCodeTexts(appearanceAst.program).some(t => t.includes("背景图片")),
    "AppearanceSection 必须包含背景图片设置",
  );
  assert.ok(containsJsxElementNamed(extShellAst.program, "SearchInput"), "ExtensionMatrixShell 必须复用 SearchInput");
  assert.ok(containsJsxElementNamed(extShellAst.program, "ConfirmDialog"), "ExtensionMatrixShell 必须复用 ConfirmDialog");
  assert.ok(containsJsxElementNamed(mcpModalsAst.program, "ContainerDialog"), "McpModals 必须复用 ContainerDialog");
  const mcpModalTexts = collectCodeTexts(mcpModalsAst.program);
  assert.ok(
    mcpModalTexts.some(t => t.includes("环境变量（env）")),
    "McpModals 必须包含环境变量（env）配置",
  );
  assert.ok(
    mcpModalTexts.some(t => t.includes("请求头（headers）")),
    "McpModals 必须包含请求头（headers）配置",
  );
  let readsSkillDetail = false;
  walkAst(skillsAst.program, node => {
    if ((node.type === "Identifier" && node.name === "readSkillDetail") || (node.type === "MemberExpression" && node.property?.name === "readSkillDetail")) {
      readsSkillDetail = true;
    }
  });
  assert.ok(readsSkillDetail, "SkillsSection 必须接入 readSkillDetail");

  const namingTexts = collectCodeTexts(namingAst.program);
  assert.equal(
    namingTexts.some(t => t.includes("留空则使用内置默认")),
    false,
    "必须移除与后端冲突的「留空则使用内置默认」误导文案",
  );
  assert.ok(containsJsxElementNamed(namingAst.program, "SettingsPromptDialog"), "ConversationNamingSection 必须复用 SettingsPromptDialog");
  assert.ok(
    collectCodeTexts(promptDialogAst.program).some(t => t.includes("恢复默认")),
    "SettingsPromptDialog 必须包含「恢复默认」动作",
  );

  // 5. D 组收尾纠偏守卫：旧别名删除、5 处 DraftInput 统一复用、format.js/display-labels.js 去重、W-27 delay={350} 与手机关闭按钮
  const pageDeclNames = collectDeclaredTopAndLocalNames(pageAst.program);
  for (const legacyProp of ["initialSection", "activeSection", "onSectionChange"]) {
    assert.equal(pageDeclNames.has(legacyProp), false, `SettingsPage.tsx 不得保留旧别名 ${legacyProp}`);
    assert.equal(pageAst.src.includes(legacyProp), false, `SettingsPage.tsx 不得保留旧别名 ${legacyProp}`);
  }

  const uiIndexAst = parseSourceAst("packages/elves-ui/src/index.ts");
  const draftInputAst = parseSourceAst("packages/elves-ui/src/primitives/DraftInput.tsx");
  let exportsDraftInput = false;
  for (const stmt of uiIndexAst.program.body) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.specifiers?.some(s => (s.exported?.name ?? s.exported?.value) === "DraftInput")) {
      exportsDraftInput = true;
    }
  }
  assert.ok(exportsDraftInput, "@elves/ui 必须导出 DraftInput");
  assert.ok(collectDeclaredTopAndLocalNames(draftInputAst.program).has("focusedRef"), "DraftInput 须统一收敛 focusedRef 与草稿同步逻辑");
  for (const relConsumer of [
    "appearance/BackgroundImageCard.tsx",
    "appearance/ColorPickerPopover.tsx",
    "appearance/TypographyAdvancedCard.tsx",
    "appearance/ColorOverrideList.tsx",
    "general/GeneralSection.tsx",
  ]) {
    const ast = parsedSettingsFiles.get(relConsumer);
    assert.ok(containsJsxElementNamed(ast.program, "DraftInput"), `${relConsumer} 必须切换为复用 @elves/ui DraftInput`);
    const names = collectDeclaredTopAndLocalNames(ast.program);
    assert.equal(names.has("skipNextBlurCommitRef"), false, `${relConsumer} 不得保留重复草稿输入状态机`);
    assert.equal(names.has("focusedRef"), false, `${relConsumer} 不得保留重复 focusedRef`);
  }

  assert.equal(collectDeclaredTopAndLocalNames(skillsModalsAst.program).has("formatByteSize"), false, "SkillsModals.tsx 不得重定义 formatByteSize");
  assert.ok(
    [...collectImportedSources(skillsModalsAst.program)].some(s => s.endsWith("assets/harness/format.js")),
    "SkillsModals.tsx 必须直接从 format.js 导入 formatByteSize",
  );
  assert.ok(
    [...collectImportedSources(skillsAst.program)].some(s => s.endsWith("assets/harness/format.js")),
    "SkillsSection.tsx 必须直接从 format.js 导入 formatByteSize",
  );
  assert.equal(collectDeclaredTopAndLocalNames(instModelAst.program).has("maskAccountEmail"), false, "instanceSettingsModel.ts 不得重定义 maskAccountEmail");
  assert.ok(
    [...collectImportedSources(identityRowAst.program)].some(s => s.endsWith("assets/harness/format.js")),
    "InstanceIdentityRow.tsx 必须直接从 format.js 导入 maskAccountEmail",
  );
  const formatImportDecl = extShellAst.program.body.find(
    stmt => stmt?.type === "ImportDeclaration" && typeof stmt.source?.value === "string" && stmt.source.value.endsWith("assets/harness/format.js"),
  );
  const nativePngImportSpec = formatImportDecl?.specifiers?.find(
    spec => spec?.type === "ImportSpecifier" && (spec.imported?.name ?? spec.imported?.value) === "nativePngIconData",
  );
  assert.ok(nativePngImportSpec, "ExtensionMatrixShell.tsx 必须从 assets/harness/format.js 具名导入 nativePngIconData");
  const nativePngLocalName = nativePngImportSpec.local?.name || "nativePngIconData";
  assert.ok(findCalls(extShellAst.program, nativePngLocalName).length >= 1, "ExtensionMatrixShell.tsx 必须实际调用导入的 nativePngIconData");
  assert.ok(
    [...collectImportedSources(reasoningModelAst.program)].some(s => s.endsWith("assets/harness/display-labels.js")),
    "reasoningEffortModel.ts 必须复用 display-labels.js 真源",
  );

  // W-27：AST 遍历全部 <Tooltip>，无论 delay 属性在 content 前还是后，凡 content 含 <RichTooltipContent> 必须显式传 delay={350}
  for (const [label, ast] of [
    ["ExtensionMatrixShell.tsx", extShellAst],
    ["McpSection.tsx", mcpSectionAst],
    ["SkillsSection.tsx", skillsAst],
    ["McpModals.tsx", mcpModalsAst],
  ]) {
    const richTooltips = collectJsxElements(ast.program, "Tooltip").filter(el => {
      const contentAttr = getJsxAttr(el.openingElement, "content");
      return contentAttr && containsJsxElementNamed(contentAttr, "RichTooltipContent");
    });
    assert.ok(richTooltips.length > 0, `${label} 应包含富文本 Tooltip`);
    for (const el of richTooltips) {
      assert.equal(getNumericAttrValue(getJsxAttr(el.openingElement, "delay")), 350, `${label} 中的富文本 Tooltip 必须显式使用 delay={350}（W-27）`);
    }
  }

  // 手机端保留顶部关闭按钮 .appearance-close 与安全区，分组内不得追加 gap-
  const navTexts = collectCodeTexts(navSidebarAst.program);
  assert.ok(
    navTexts.some(t => t.includes("appearance-close")),
    "手机端顶部必须保留 .appearance-close 关闭按钮",
  );
  assert.ok(
    collectJsxElements(navSidebarAst.program, "Button").some(el => getStaticJsxAttrText(getJsxAttr(el.openingElement, "aria-label")) === "关闭"),
    "关闭按钮无障碍名称须对齐基线「关闭」",
  );
  assert.equal(
    navTexts.some(t => t.includes("settings-back-button")),
    false,
    "手机端设置页不得提供返回箭头按钮",
  );
  const navSidebarConstMap = collectTopLevelConstStrings(navSidebarAst.program);
  const navGroups = collectJsxElements(navSidebarAst.program, "div").filter(el => getJsxAttr(el.openingElement, "data-nav-group"));
  assert.ok(navGroups.length >= 1, "SettingsNavSidebar 应渲染 data-nav-group 分组容器");
  for (const group of navGroups) {
    const tokens = [...getJsxClassTokens(group.openingElement, navSidebarConstMap)];
    assert.equal(
      tokens.some(tok => /^(?:.*:)?gap-/.test(tok)),
      false,
      "导航分组内不得追加 gap，避免行距比基线多 2px",
    );
  }
  assert.equal(
    navTexts.some(t => t.includes("max-[760px]:leading-[28px]")),
    false,
    "手机端标题行高须保持基线 32px",
  );
  let hasShowCloseCond = false;
  let hasFromLoginCond = false;
  walkAst(navSidebarAst.program, node => {
    if (node.type === "ConditionalExpression" && node.test?.type === "LogicalExpression" && node.test.operator === "&&") {
      const testSrc = navSidebarAst.src.slice(node.test.start, node.test.end);
      if (testSrc.includes("showBackAction") && testSrc.includes("mobileOverlay")) hasShowCloseCond = true;
      if (testSrc.includes("fromLogin") && testSrc.includes("!mobileOverlay")) hasFromLoginCond = true;
    }
  });
  assert.ok(hasShowCloseCond, "关闭按钮须仅在手机覆盖层显示，不得依赖无人写入的祖先选择器");
  assert.ok(hasFromLoginCond, "手机覆盖层从登录进入时须显示「设置」标题与关闭按钮，不显示「返回登录」");
  assert.ok(
    pageTexts.some(t => t.includes('[data-settings-overlay][data-settings-mobile="true"]')),
    "手机返回滑出须作用于宿主 SettingsStage 覆盖层节点",
  );
  for (const token of ["--safe-area-top", "--safe-area-bottom", "--safe-area-left"]) {
    assert.ok(
      navTexts.some(t => t.includes(token)),
      `设置页左侧导航栏必须预留 ${token}`,
    );
  }
  for (const token of ["--safe-area-top", "--safe-area-bottom"]) {
    assert.ok(
      pageTexts.some(t => t.includes(token)),
      `设置页右侧滚动区必须预留 ${token}`,
    );
  }

  // SettingReadonlyValue 36px 等高、自动压缩阈值隐藏左侧 cliPreview、权限迟到选择绑定 revision
  assert.ok(
    collectCodeTexts(settingRowAst.program).some(t => t.includes("min-h-9")),
    "SettingReadonlyValue 须对齐 36px 控件高度防止切换实例跳动",
  );
  let checksAutoCompactPreview = false;
  walkAst(extraCardsAst.program, node => {
    if (
      node.type === "BinaryExpression" &&
      node.operator === "!==" &&
      (node.left?.value === "autoCompactThreshold" || node.right?.value === "autoCompactThreshold")
    ) {
      checksAutoCompactPreview = true;
    }
  });
  assert.ok(checksAutoCompactPreview, "自动压缩阈值不得展示输入框左侧 cliPreview");
  const checksPermRevision = hasAstNode(permAst.program, node => {
    if (node.type !== "BinaryExpression" || node.operator !== "!==") return false;
    const leftPath = getMemberPath(node.left);
    const rightPath = getMemberPath(node.right);
    return (leftPath === "target.revision" && rightPath === "targetRevision") || (leftPath === "targetRevision" && rightPath === "target.revision");
  });
  assert.ok(checksPermRevision, "权限选择器迟到选择必须核对 target.revision !== targetRevision 防止写入刚切换的记录");

  // 会话命名方案 A：仅保留自动更新命名开关与精简说明，渲染代码无消息数/字数阈值及上次失败提示条
  assert.ok(namingTexts.some(t => t.includes("主任务切换后自动更新，手动命名保持原名")));
  assert.equal(
    namingTexts.some(t => t.includes("触发阈值")),
    false,
  );
  assert.equal(
    namingTexts.some(t => t.includes("上次自动命名失败")),
    false,
  );
});

test("Stage 2 全 12 子页核心模型与适配器：导航门控、四色 HSV、单实例 API、权限、指令 CRLF/草稿与扩展全协议", async () => {
  // 1. 导航可见性：非 Android 隐藏设备工具组，fromLogin 禁用需联网子页并默认落到 appearance
  const desktopGroups = navMod.getVisibleSettingsNavGroups({ isAndroidContainer: false, connected: true, fromLogin: false, capabilities: {} });
  assert.equal(
    desktopGroups.some(g => g.id === "device"),
    false,
  );
  const androidGroups = navMod.getVisibleSettingsNavGroups({ isAndroidContainer: true, connected: true, fromLogin: false, capabilities: {} });
  assert.equal(
    androidGroups.some(g => g.id === "device"),
    true,
  );
  assert.equal(navMod.resolveInitialSettingsPage("customization", { fromLogin: true }), "appearance");
  assert.equal(navMod.resolveInitialSettingsPage("types", {}), "instances");
  assert.equal(navMod.resolveInitialSettingsPage("unknown-page", {}), "general");

  // 2. 外观四色 HEX <-> HSV、12 预设色块、38 常用字体与背景图校验
  assert.equal(colorFontMod.APPEARANCE_COLOR_PRESETS.length, 12);
  assert.equal(colorFontMod.APPEARANCE_FONT_FAMILIES.length, 38);
  const hsv = colorFontMod.hexToHsv("#2563eb");
  assert.ok(hsv && hsv.h > 210 && hsv.h < 230);
  assert.equal(colorFontMod.hsvToHex(hsv), "#2563eb");
  assert.equal(colorFontMod.validateBackgroundFileMeta({ type: "image/svg+xml", size: 100 }).valid, false);
  assert.equal(colorFontMod.validateBackgroundFileMeta({ type: "image/png", size: 16 * 1024 * 1024 }).valid, false);
  assert.equal(colorFontMod.validateBackgroundFileMeta({ type: "image/png", size: 1024 }).valid, true);

  // 3. 单实例 API 表单校验与序列化（Codex 模型表 + Claude 4 角色映射 + [1m] 剥离）
  const codexBad = apiModelMod.validateInstanceApiDraft(
    { name: "relay", url: "ftp://bad", key: "", authMode: "auth_token", models: [], mappings: [] },
    "codex",
  );
  assert.equal(codexBad.valid, false);
  assert.ok(codexBad.errors.url && codexBad.errors.key && codexBad.errors.model);
  const codexOk = apiModelMod.validateInstanceApiDraft(
    {
      name: "My Relay",
      url: "https://relay.example.com/v1",
      key: "sk-test",
      authMode: "auth_token",
      models: [{ request: "gpt-5.4", alias: "GPT 5.4", context: "1000000" }],
      mappings: [],
    },
    "codex",
  );
  assert.equal(codexOk.valid, true);
  assert.equal(codexOk.payload.models[0].context, 1000000);

  const claudeNorm = apiModelMod.normalizeClaudeMappings([
    { role: "sonnet", alias: "Sonnet 4.6", request: "claude-sonnet-4-6[1m]", supports1m: false },
    { role: "custom", alias: "Extra", request: "claude-custom", supports1m: true },
  ]);
  assert.equal(claudeNorm.length, 5);
  assert.equal(claudeNorm[0].request, "claude-sonnet-4-6");
  assert.equal(claudeNorm[0].supports1m, true);

  // 4. 权限模式回退：Claude/Antigravity 去除使用原生默认并准确解析兜底模式
  assert.equal(permModelMod.resolveFallbackPermissionMode("claude", ["manual", "acceptEdits"]), "manual");
  assert.equal(permModelMod.resolveFallbackPermissionMode("antigravity"), "default");
  assert.equal(
    permModelMod.getPermissionModeOptions("antigravity").some(o => o.value === "plan"),
    false,
  );

  // 5. 自定义指令 CRLF 无损保留、内存草稿跨切页隔离与命名 /api/read/models 目录拉取
  assert.equal(configAdapterMod.detectInstructionLineEnding("line1\r\nline2"), "\r\n");
  assert.equal(configAdapterMod.restoreInstructionLineEnding("a\nb", "\r\n"), "a\r\nb");
  configAdapterMod.clearAllInstructionDrafts();
  configAdapterMod.setInstructionDraft("scope-a", "codex:local", "draft-a", "rev-1");
  assert.equal(configAdapterMod.getInstructionDraft("scope-a", "codex:local")?.content, "draft-a");
  assert.equal(configAdapterMod.getInstructionDraft("scope-b", "codex:local"), null);
  configAdapterMod.clearInstructionDraftsForScope("scope-a");
  assert.equal(configAdapterMod.hasInstructionDraft("scope-a", "codex:local"), false);

  const calls = [];
  const client = httpClientMod.createSettingsHttpClient({
    request: async (apiPath, options = {}) => {
      const body = options?.body;
      calls.push({ apiPath, body });
      if (apiPath === "/api/read/models") {
        return { ok: true, data: [{ model: "gpt-5.4", displayName: "GPT 5.4" }], catalogComplete: true };
      }
      if (apiPath === "/api/settings/instructions") {
        if (typeof body?.content === "string") {
          return { ok: true, instanceId: "codex:local", path: "C:/AGENTS.md", revision: "i-rev-3", exists: true, content: body.content };
        }
        return { ok: true, instanceId: "codex:local", path: "C:/AGENTS.md", revision: "i-rev-2", exists: true, content: "line1\r\nline2" };
      }
      if (apiPath === "/api/settings/mcp") {
        if (body?.action === "preview") return { ok: true, previews: { codexToml: "[mcp]", claudeJson: "{}", antigravityJson: "{}" } };
        return { ok: true, registryRevision: "m-1", desktopManagement: true, remoteMasked: false, readOnly: false, instances: [], servers: [], discovered: [] };
      }
      if (apiPath === "/api/settings/skills") {
        if (body?.action === "detail")
          return {
            ok: true,
            id: "s1",
            name: "S1",
            description: "",
            body: "# B",
            skillMd: "# B",
            files: [],
            fileCount: 1,
            totalBytes: 3,
            canonicalPath: "",
            isExternalLink: false,
            targetPaths: [],
          };
        return { ok: true, registryRevision: "s-1", desktopManagement: true, remoteMasked: false, readOnly: false, instances: [], skills: [], discovered: [] };
      }
      return { ok: true };
    },
  });
  const sharedAd = sharedAdapterMod.createSharedSettingsAdapter(client);
  const modelsRes = await sharedAd.readInstanceModels({ instanceId: "codex:local", backend: "codex", includeAvailable: true });
  assert.equal(modelsRes.data[0].model, "gpt-5.4");
  const cfgAd = configAdapterMod.createSettingsConfigAdapter(client);
  const instDoc = await cfgAd.readInstructions("codex:local");
  assert.equal(instDoc.lineEnding, "\r\n");
  await cfgAd.saveInstructions({ instanceId: "codex:local", content: "x\ny", lineEnding: "\r\n", expectedRevision: "i-rev-2" });
  const saveInstReq = calls.find(c => c.apiPath === "/api/settings/instructions" && typeof c.body?.content === "string");
  assert.equal(saveInstReq.body.content, "x\r\ny", "保存指令必须还原原始 CRLF 行尾");

  // 6. MCP 8 actions 与 Skills 7 actions 全覆盖验证
  const extAd = extAdapterMod.createExtensionAdapter(client, { getScopeKey: () => "scope-full" });
  await extAd.readMcpMatrix(true);
  await extAd.toggleMcp({ id: "c7", instanceId: "codex:local", enabled: true, expectedRegistryRevision: "m-1", expectedInstanceRevision: "r-1" });
  await extAd.toggleMcpBatch({
    id: "c7",
    enabled: true,
    targets: [{ instanceId: "codex:local", expectedInstanceRevision: "r-1" }],
    expectedRegistryRevision: "m-1",
  });
  await extAd.upsertMcp({ mode: "create", draft: { id: "c7", transport: "stdio", command: "npx" }, expectedRegistryRevision: "m-1" });
  await extAd.deleteMcp({ id: "c7", expectedRegistryRevision: "m-1" });
  await extAd.importMcp({ items: [{ id: "c7", sourceInstanceId: "codex:local" }], expectedRegistryRevision: "m-1" });
  await extAd.previewMcp("c7", false);
  await extAd.syncMcp({ id: "c7", expectedRegistryRevision: "m-1" });
  const mcpActions = new Set(calls.filter(c => c.apiPath === "/api/settings/mcp").map(c => c.body?.action));
  assert.deepEqual([...mcpActions].sort(), ["delete", "import", "preview", "read", "sync", "toggle", "toggleBatch", "upsert"]);

  await extAd.readSkillsMatrix(true);
  await extAd.toggleSkill({ id: "s1", instanceId: "codex:local", enabled: true, expectedRegistryRevision: "s-1", expectedInstanceRevision: "r-1" });
  await extAd.toggleSkillBatch({
    id: "s1",
    enabled: true,
    targets: [{ instanceId: "codex:local", expectedInstanceRevision: "r-1" }],
    expectedRegistryRevision: "s-1",
  });
  await extAd.upsertSkill({ mode: "create", draft: { id: "s1", body: "# B" }, expectedRegistryRevision: "s-1" });
  await extAd.deleteSkill({ id: "s1", expectedRegistryRevision: "s-1" });
  await extAd.importSkills({ items: [{ id: "s1", sourceInstanceId: "codex:local" }], expectedRegistryRevision: "s-1" });
  await extAd.readSkillDetail("s1");
  const skillActions = new Set(calls.filter(c => c.apiPath === "/api/settings/skills").map(c => c.body?.action));
  assert.deepEqual([...skillActions].sort(), ["delete", "detail", "import", "read", "toggle", "toggleBatch", "upsert"]);
});

test("R2-A P1-2 / P1-3 回归：MCP 无损保留 env/cwd/headers/driftedInstances 与环境实例 error 关联和真实 displayed 计算", async () => {
  const requests = [];
  const adapter = createDefaultSettingsApiAdapter({
    request: async (apiPath, options = {}) => {
      requests.push({ apiPath, method: options.method, body: options.body });
      if (apiPath === "/api/settings/mcp") {
        return {
          ok: true,
          registryRevision: "mcp-r3",
          desktopManagement: true,
          remoteMasked: false,
          readOnly: false,
          instances: [{ id: "codex:local", name: "Codex", backend: "codex", available: true, revision: "i-r1" }],
          servers: [
            {
              id: "fs-stdio",
              transport: "stdio",
              command: "npx",
              args: ["-y", "mcp-fs"],
              cwd: "E:/workspace/demo",
              env: { API_TOKEN: "sec-123", DEBUG: "1" },
              driftedInstances: ["codex:local"],
              enabled: { "codex:local": true },
            },
            {
              id: "remote-http",
              transport: "http",
              url: "https://mcp.example.com/v1",
              headers: { Authorization: "Bearer tok-xyz", "X-Team": "elves" },
              enabled: { "codex:local": false },
            },
          ],
          discovered: [],
        };
      }
      if (apiPath === "/api/settings/environments") {
        return {
          ok: true,
          environments: [
            { id: "local", distribution: "", error: null },
            { id: "wsl:Ubuntu", distribution: "Ubuntu", error: "WSL 实例连接超时" },
          ],
          types: [],
          instances: [
            { id: "codex:local", backend: "codex", environmentId: "local", label: "Codex", installed: true, ready: true, legacyDefault: true },
            { id: "claude:local", backend: "claude", environmentId: "local", label: "Claude", installed: true, ready: true, legacyDefault: false },
            {
              id: "claude:wsl:abc",
              backend: "claude",
              environmentId: "wsl:Ubuntu",
              distribution: "Ubuntu",
              label: "Claude · Ubuntu",
              installed: true,
              ready: false,
              legacyDefault: false,
            },
            {
              id: "antigravity:local",
              backend: "antigravity",
              environmentId: "local",
              label: "Antigravity",
              installed: false,
              ready: false,
              legacyDefault: false,
            },
          ],
        };
      }
      throw new Error(`未预期路径: ${apiPath}`);
    },
  });

  // 1. normalizeMcpMatrixResponse 完整保留 env / cwd / headers / driftedInstances
  const mcpRes = await adapter.readMcpMatrix(false);
  const stdioEntry = mcpRes.entries.find(e => e.id === "fs-stdio");
  const httpEntry = mcpRes.entries.find(e => e.id === "remote-http");
  assert.ok(stdioEntry && httpEntry);
  assert.equal(stdioEntry.cwd, "E:/workspace/demo");
  assert.deepEqual(stdioEntry.env, { API_TOKEN: "sec-123", DEBUG: "1" });
  assert.deepEqual(stdioEntry.driftedInstances, ["codex:local"]);
  assert.deepEqual(httpEntry.headers, { Authorization: "Bearer tok-xyz", "X-Team": "elves" });

  // buildExtensionMatrixRows 非脱敏模式必须保留 env/cwd/headers/driftedInstances，远程脱敏模式则彻底隐藏
  const localRows = buildExtensionMatrixRows(mcpRes.instances, mcpRes.entries, { remoteMasked: false });
  assert.equal(localRows[0].entry.cwd, "E:/workspace/demo");
  assert.deepEqual(localRows[0].entry.env, { API_TOKEN: "sec-123", DEBUG: "1" });
  assert.deepEqual(localRows[1].entry.headers, { Authorization: "Bearer tok-xyz", "X-Team": "elves" });
  const maskedRows = buildExtensionMatrixRows(mcpRes.instances, mcpRes.entries, { remoteMasked: true });
  assert.equal(maskedRows[0].entry.env, undefined);
  assert.equal(maskedRows[0].entry.cwd, undefined);
  assert.equal(maskedRows[1].entry.headers, undefined);

  // 2. buildMcpServerPayload & upsertMcp 完整序列化 env / cwd / headers
  assert.deepEqual(
    buildMcpServerPayload({
      id: "fs-stdio",
      transport: "stdio",
      command: "npx",
      argsText: "-y mcp-fs",
      cwd: "E:/workspace/demo",
      env: { API_TOKEN: "sec-123" },
    }),
    {
      id: "fs-stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-fs"],
      env: { API_TOKEN: "sec-123" },
      cwd: "E:/workspace/demo",
    },
  );
  await adapter.upsertMcp({
    mode: "edit",
    draft: {
      id: "remote-http",
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer tok-xyz" },
    },
    expectedRegistryRevision: "mcp-r3",
    expectedInstanceRevisions: { "codex:local": "i-r1" },
  });
  const upsertReq = requests.find(r => r.body?.action === "upsert");
  assert.deepEqual(upsertReq?.body?.server?.headers, { Authorization: "Bearer tok-xyz" });

  // 3. normalizeEnvironmentInstances 关联 root.environments[].error 并按 sessionInstances/sessionTypes 计算真实 displayed
  const envRes = await adapter.readEnvironments(false, undefined, {
    sessionInstances: null,
    sessionTypes: { codex: true, claude: false, antigravity: false },
  });
  const byId = Object.fromEntries(envRes.instances.map(i => [i.id, i]));
  assert.equal(byId["codex:local"].displayed, true);
  assert.equal(byId["claude:local"].displayed, false, "默认 sessionInstances=null 时非 legacyDefault 实例不得硬编码 displayed=true");
  assert.equal(byId["antigravity:local"].displayed, false, "未安装实例 displayed 必须为 false");
  assert.equal(byId["claude:wsl:abc"].error, "WSL 实例连接超时", "必须按 environmentId 关联 root.environments[].error");
  assert.equal(byId["claude:wsl:abc"].connectionStatus, "error");

  // 显式 sessionInstances 覆盖：切换 claude:local=true、codex:local=false，未安装 antigravity:local 即使配置 true 仍为 false
  const applied = applySharedPreferencesToInstances(envRes.instances, {
    sessionInstances: { "codex:local": false, "claude:local": true, "antigravity:local": true },
  });
  const appliedById = Object.fromEntries(applied.map(i => [i.id, i]));
  assert.equal(appliedById["codex:local"].displayed, false);
  assert.equal(appliedById["claude:local"].displayed, true);
  assert.equal(appliedById["antigravity:local"].displayed, false);
  assert.equal(
    computeInstanceDisplayed(
      { id: "codex:local", backend: "codex", installed: true, legacyDefault: true },
      { sessionInstances: null, sessionTypes: { codex: false } },
    ),
    false,
  );
  assert.equal(normalizeEnvironmentInstances([], []).length, 0);
});

/* ---------- 7. 基线 01 / 04 / 11 / 12 / 14 / 20 设置与外观域行为断言补齐 ---------- */

test("基线 01/04/11/12/14/20 补齐：实例 8 区块响应校验、额外数值/压缩模型边界、光照阈值、快捷键、邮箱脱敏与持久化缓存竞速", async () => {
  // 1) 自动主题光照阈值（04-permissions-composer-theme）：默认 10，钳位 5～40
  assert.equal(appearanceModelMod.APPEARANCE_BOUNDS.automaticThemeLightLux.default, 10);
  assert.equal(appearanceModelMod.APPEARANCE_BOUNDS.automaticThemeLightLux.min, 5);
  assert.equal(appearanceModelMod.APPEARANCE_BOUNDS.automaticThemeLightLux.max, 40);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(1), 5);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(99), 40);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(24), 24);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(Number.NaN), 10);

  // 2) 字号数字解析（01-navigation-settings / dialog.js:318）：超 32 按 32 填入，低于下限/空值/小数拒收
  assert.deepEqual(appearanceModelMod.parseAppearanceNumberInput("48", { min: 10, max: 32, clampToMax: true }), { valid: true, value: 32 });
  assert.equal(appearanceModelMod.parseAppearanceNumberInput("8", { min: 10, max: 32, clampToMax: true }).valid, false);
  assert.equal(appearanceModelMod.parseAppearanceNumberInput("14.5", { min: 10, max: 32, clampToMax: true }).valid, false);
  assert.equal(appearanceModelMod.parseAppearanceNumberInput("", { min: 10, max: 32, clampToMax: true }).valid, false);

  // 3) 快捷键动态联动（OPT-010 + 引导快捷键 + 侧边会话快捷键）：编辑区 8 条随发送快捷键与平台实时联动，侧边会话 1 条对应 Ctrl+Alt+S / ⌘+Option+S
  const winCtrlEnter = sharedModelMod.buildEditorShortcutEntries("ctrl_enter", { isMac: false });
  assert.equal(winCtrlEnter.length, 8);
  assert.equal(winCtrlEnter[0].keys, "Ctrl + Enter");
  assert.equal(winCtrlEnter[1].keys, "Enter");
  assert.deepEqual(winCtrlEnter[2], { id: "steer", label: "引导当前任务", keys: "Ctrl + Shift + Enter" });
  const macEnter = sharedModelMod.buildEditorShortcutEntries("enter", { isMac: true });
  assert.equal(macEnter.length, 8);
  assert.equal(macEnter[0].keys, "Enter");
  assert.equal(macEnter[1].keys, "⌘ + Enter / Shift + Enter");
  assert.deepEqual(macEnter[2], { id: "steer", label: "引导当前任务", keys: "⌘ + Shift + Enter" });
  assert.deepEqual(sharedModelMod.buildSideSessionShortcutEntries({ isMac: false }), [
    { id: "create-side-session", label: "新建侧边会话", keys: "Ctrl + Alt + S" },
  ]);
  assert.deepEqual(sharedModelMod.buildSideSessionShortcutEntries({ isMac: true }), [
    { id: "create-side-session", label: "新建侧边会话", keys: "⌘ + Option + S" },
  ]);

  // 4) 账号邮箱脱敏（真源 format.js）与程序路径保尾截断（11/12）
  assert.equal(maskAccountEmail("alice.smith@example.com"), "ali***@example.com");
  assert.equal(maskAccountEmail("ab@example.com"), "ab***@example.com");
  assert.equal(maskAccountEmail("plain-user"), "plain-user");
  assert.equal(maskAccountEmail(null), "");
  assert.deepEqual(instModelMod.splitExecutablePath("C:\\Users\\demo\\bin\\codex.exe"), {
    prefix: "C:\\Users\\demo\\bin",
    tail: "\\codex.exe",
  });
  const tailPreview = instModelMod.formatPathTailPreview("C:\\Users\\very-long-directory-name\\subfolder\\another-folder\\codex.exe", 32);
  assert.ok(tailPreview.endsWith("\\codex.exe") && tailPreview.includes("…"));

  // 5) 实例 8 区块响应校验与额外设置拒绝非法类型（01-navigation-settings）
  const validClaudeGeneral = instModelMod.validateInstanceSettingsResponse(
    {
      ok: true,
      instanceId: "claude:local",
      backend: "claude",
      readOnly: false,
      revision: "r-1",
      preferenceRevision: "p-1",
      settings: {
        awaySummaryEnabled: false,
        promptSuggestionEnabled: null,
        contextWindow: 200000,
        autoCompactThreshold: 80,
        compactionModelEnabled: true,
        compactionModel: "claude-haiku-4-5",
        compactionModelMode: "cache_miss",
      },
      extraSettings: [
        {
          id: "contextWindow",
          label: "上下文大小",
          group: "缓存与压缩",
          description: "Token 上限",
          kind: "integer",
          min: 100000,
          max: 1000000,
          unit: "TK",
          readOnly: false,
          options: [],
        },
        {
          id: "autoCompactThreshold",
          label: "自动压缩阈值",
          group: "缓存与压缩",
          description: "触发百分比",
          kind: "integer",
          min: 50,
          max: 98,
          unit: "%",
          readOnly: false,
          options: [],
        },
        {
          id: "compactionModel",
          label: "手动压缩模型",
          group: "缓存与压缩",
          description: "用于手动压缩",
          kind: "enum",
          readOnly: false,
          enabledKey: "compactionModelEnabled",
          modeKey: "compactionModelMode",
          modeOptions: [
            { value: "cache_miss", label: "缓存失效使用" },
            { value: "default", label: "默认使用" },
          ],
          options: [{ value: "claude-haiku-4-5", label: "Haiku 4.5" }],
        },
      ],
    },
    "claude:local",
    "claude",
    "general",
  );
  assert.equal(validClaudeGeneral.instanceId, "claude:local");
  // 兼容未返回 extraSettings 的旧服务端
  assert.equal(
    instModelMod.validateInstanceSettingsResponse(
      {
        ok: true,
        instanceId: "codex:local",
        backend: "codex",
        readOnly: false,
        revision: "r-2",
        preferenceRevision: "p-2",
        settings: { todo: true, memories: true, multiAgent: false, goals: true },
      },
      "codex:local",
      "codex",
      "general",
    ).backend,
    "codex",
  );
  // 拒绝非法 extraSettings 类型与越界整数
  assert.throws(
    () =>
      instModelMod.validateInstanceSettingsResponse(
        {
          ok: true,
          instanceId: "claude:local",
          backend: "claude",
          readOnly: false,
          revision: "r-3",
          preferenceRevision: "p-3",
          settings: { awaySummaryEnabled: false, promptSuggestionEnabled: null, badField: 1 },
          extraSettings: [{ id: "badField", label: "坏字段", group: "高级选项", description: "", kind: "unknown_kind", readOnly: false, options: [] }],
        },
        "claude:local",
        "claude",
        "general",
      ),
    /无法确认/,
  );

  // 6) 权限选项（04-permissions-composer-theme）：Codex 3 档批准策略 + 4 档沙盒模式、Claude 5 项去重 manual/default、Antigravity 4 项无 plan
  assert.equal(permModelMod.CODEX_APPROVAL_POLICY_OPTIONS.length, 3);
  assert.equal(permModelMod.CODEX_SANDBOX_MODE_OPTIONS.length, 4);
  const claudeModes = permModelMod.getPermissionModeOptions("claude", ["default", "manual", "acceptEdits", "plan", "bypassPermissions"]);
  assert.equal(claudeModes.filter(m => m.value === "default" || m.value === "manual").length, 1, "Claude 手动别名 manual/default 仅保留一项");
  const agyModes = permModelMod.getPermissionModeOptions("antigravity");
  assert.equal(agyModes.length, 4);
  assert.equal(
    agyModes.some(m => m.value === "plan"),
    false,
  );

  // 7) Codex API 模型列表拖拽/键盘重排 moveListItem（12-instances-ui-components）
  assert.deepEqual(instModelMod.moveListItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
  assert.deepEqual(instModelMod.moveListItem(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(instModelMod.moveListItem(["a", "b"], 0, 99), ["a", "b"]);

  // 8) 实例设置持久快照竞速（blocked 锁写 → 实时核对解锁）与 15s 后台强扫防抖（14 & 20）
  const persistedMap = new Map();
  let envCalls = 0;
  let instCalls = 0;
  const mockReadCache = {
    get: async (scope, kind, key) => persistedMap.get(`${scope}:${kind}:${key}`) ?? null,
    put: async (scope, kind, key, value) => {
      persistedMap.set(`${scope}:${kind}:${key}`, structuredClone(value));
      return true;
    },
    remove: async (scope, kind, key) => {
      persistedMap.delete(`${scope}:${kind}:${key}`);
    },
  };
  let releaseLiveInst = null;
  let markLiveInstStarted = null;
  const liveInstStarted = new Promise(resolve => {
    markLiveInstStarted = resolve;
  });
  const instHttp = httpClientMod.createSettingsHttpClient({
    request: async (apiPath, options = {}) => {
      if (apiPath === "/api/settings/environments") {
        envCalls += 1;
        return {
          ok: true,
          environments: [],
          types: [],
          instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
        };
      }
      if (apiPath === "/api/settings/instance") {
        instCalls += 1;
        const payload = {
          ok: true,
          instanceId: "codex:local",
          backend: "codex",
          readOnly: false,
          revision: `rev-${instCalls}`,
          preferenceRevision: `pref-${instCalls}`,
          settings: { todo: true, memories: true, multiAgent: true, goals: false },
          runtime: { installed: true, path: "C:\\codex.exe", version: "1.0.0", updateStrategy: "two-step", updating: false },
        };
        if (instCalls === 2) {
          return new Promise(resolve => {
            releaseLiveInst = () => resolve(payload);
            markLiveInstStarted?.();
          });
        }
        return payload;
      }
      return { ok: true };
    },
  });
  let scopeVal = "scope-inst-cache";
  const instAdapter1 = instAdapterMod.createInstanceSettingsAdapter(instHttp, {
    getScope: () => scopeVal,
    readCache: mockReadCache,
  });
  await instAdapter1.readEnvironments(true);
  assert.equal(envCalls, 1);
  // 15 秒内再次带 quietMaxAgeMs=15000 后台强扫被防抖跳过
  await instAdapter1.readEnvironments(true, undefined, undefined, { quietMaxAgeMs: 15_000 });
  assert.equal(envCalls, 1, "15s 防抖窗口内后台强扫不得重复请求");
  // 手动强制重读（无 quietMaxAgeMs）绕过冷却立即强扫
  await instAdapter1.readEnvironments(true);
  assert.equal(envCalls, 2, "手动点击重新读取应绕过 15s 防抖立即强扫");

  const fp = { id: "codex:local", backend: "codex", installed: true };
  await instAdapter1.readInstanceSettings("codex:local", "general", { instance: fp });
  assert.equal(persistedMap.size, 1, "首次确认读取后应写入非敏感持久快照");

  // 模拟页面重启（新建适配器实例，内存为空但持久缓存命中）→ 先秒回 blocked:true，实时核对后解除锁定
  const instAdapter2 = instAdapterMod.createInstanceSettingsAdapter(instHttp, {
    getScope: () => scopeVal,
    readCache: mockReadCache,
  });
  const hydratedHits = [];
  let markHydratedReady = null;
  const hydratedReady = new Promise(resolve => {
    markHydratedReady = resolve;
  });
  const livePromise = instAdapter2.readInstanceSettings("codex:local", "general", {
    instance: fp,
    onHydratedSnapshot: hit => {
      hydratedHits.push(hit);
      markHydratedReady?.();
    },
  });
  await Promise.all([hydratedReady, liveInstStarted]);
  assert.equal(hydratedHits.length, 1, "冷启动命中持久快照应通过 onHydratedSnapshot 立即回填");
  assert.equal(hydratedHits[0].blocked, true, "持久快照在实时核对前必须保持 blocked=true 锁写");
  assert.equal(instAdapter2.peekInstanceSettings("codex:local", "general", fp)?.blocked, true);
  releaseLiveInst();
  const confirmed = await livePromise;
  assert.equal(confirmed.revision, "rev-2");
  assert.equal(instAdapter2.peekInstanceSettings("codex:local", "general", fp)?.blocked, false, "实时核对完成后应解除锁写");

  // 切换授权 scope 后原热缓存自动失效
  scopeVal = "scope-inst-other";
  assert.equal(instAdapter2.peekInstanceSettings("codex:local", "general", fp), null);
});

test("会话实例账号行退出登录：三端（Codex / Claude / Antigravity）统一在账号右侧展示退出按钮并匹配各自官方 CLI 确认文案", async () => {
  const identityHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx", {
    __exports: ["InstanceIdentityRow", "InstanceAuthDialogs", "resolveInstanceLogoutDialogCopy"],
    maskAccountEmail,
    toSettingsApiError: httpClientMod.toSettingsApiError,
  });
  const ButtonSym = identityHarness.env.Button;
  const ConfirmDialogSym = identityHarness.env.ConfirmDialog;
  const idleOp = { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false };

  // 1. 三端已登录态：退出按钮统一渲染于账号/订阅徽章右侧，点击触发 onStartLogout，按钮尺寸 30px
  for (const [backend, expectedTitle, expectedCmd] of [
    ["codex", "退出 Codex 账号", "codex logout"],
    ["claude", "退出 Claude 账号", "claude auth logout"],
    ["antigravity", "退出 Antigravity 账号", "agy logout"],
  ]) {
    let logoutClicks = 0;
    const tree = expandTree(
      identityHarness.render(identityHarness.mod.InstanceIdentityRow, {
        backend,
        connection: {
          mode: "account",
          authenticated: true,
          email: `${backend}@example.com`,
          plan: "Pro",
          canLogout: true,
          canLogin: false,
          canConfigureApi: false,
        },
        loginOp: idleOp,
        canOpenDesktopApi: true,
        canOperateIdentity: true,
        emailRevealed: false,
        onToggleEmailRevealed: () => {},
        onOpenApiSettings: () => {},
        onStartLogin: () => {},
        onStartLogout: () => {
          logoutClicks += 1;
        },
      }),
    );
    const buttons = findTreeNodes(tree, n => n.type === ButtonSym);
    const logoutBtn = buttons.find(b => b.props.id === "settings-general-logout-entry");
    assert.ok(logoutBtn, `${backend} 已登录态须展示退出登录按钮`);
    assert.match(logoutBtn.props.className ?? "", /\bh-\[30px\]\b.*\bmin-h-\[30px\]\b/, "退出登录按钮必须显式覆写为 30px 高度");
    const emailEyeBtn = buttons.find(b => b.props.iconOnly && b.props["aria-label"] === "显示完整邮箱");
    assert.ok(emailEyeBtn, `${backend} 应展示邮箱显隐图标按钮`);
    assert.match(emailEyeBtn.props.className ?? "", /\bh-\[30px\]\b.*\bmin-h-\[30px\]\b.*\bw-\[30px\]\b.*\bmin-w-\[30px\]\b/, "邮箱显隐按钮必须为 30×30px");

    const rightGroup = findTreeNodes(
      tree,
      n => Array.isArray(n.props?.children) && n.props.children.some(c => c?.props?.id === "settings-general-logout-entry"),
    )[0];
    const planIdx = rightGroup.props.children.findIndex(c => collectTreeText(c) === "Pro");
    const logoutIdx = rightGroup.props.children.findIndex(c => c?.props?.id === "settings-general-logout-entry");
    assert.ok(planIdx >= 0 && logoutIdx > planIdx, `${backend} 退出按钮须位于订阅徽章右侧`);

    logoutBtn.props.onClick();
    assert.equal(logoutClicks, 1, `${backend} 点击退出按钮须触发 onStartLogout`);

    const remoteTree = expandTree(
      identityHarness.render(identityHarness.mod.InstanceIdentityRow, {
        backend,
        connection: {
          mode: "account",
          authenticated: true,
          email: `${backend}@example.com`,
          plan: "Pro",
          canLogout: true,
          canLogin: false,
          canConfigureApi: false,
        },
        loginOp: idleOp,
        canOpenDesktopApi: false,
        canOperateIdentity: true,
        emailRevealed: false,
        onToggleEmailRevealed: () => {},
        onOpenApiSettings: () => {},
        onStartLogin: () => {},
        onStartLogout: () => {},
      }),
    );
    assert.equal(
      findTreeNodes(remoteTree, n => n.type === ButtonSym && n.props.id === "settings-general-logout-entry").length,
      0,
      `${backend} 远程网页端不得暴露退出登录按钮`,
    );

    const dialogTree = expandTree(
      identityHarness.render(identityHarness.mod.InstanceAuthDialogs, {
        onboardingDialog: null,
        logoutDialog: { instanceId: `${backend}:local`, label: backend, backend },
        onConfirmOnboarding: () => {},
        onCancelOnboarding: () => {},
        onConfirmLogout: () => {},
        onCancelLogout: () => {},
      }),
    );
    const logoutDialog = findTreeNodes(dialogTree, n => n.type === ConfirmDialogSym && n.props.open === true)[0];
    assert.ok(logoutDialog, `${backend} 须渲染打开态退出确认弹窗`);
    assert.equal(logoutDialog.props.title, expectedTitle);
    assert.ok(logoutDialog.props.description.includes(expectedCmd), `${backend} 确认文案须包含官方命令 ${expectedCmd}`);
  }

  // 2. API 已接入态与未登录态操作按钮均保持 30px 高度
  const renderIdentity = (connection, backend = "codex") =>
    expandTree(
      identityHarness.render(identityHarness.mod.InstanceIdentityRow, {
        backend,
        connection,
        loginOp: idleOp,
        canOpenDesktopApi: true,
        canOperateIdentity: true,
        emailRevealed: false,
        onToggleEmailRevealed: () => {},
        onOpenApiSettings: () => {},
        onStartLogin: () => {},
        onStartLogout: () => {},
      }),
    );
  const apiTree = renderIdentity({ mode: "api", authenticated: true, apiName: "My API", canLogout: false, canLogin: false, canConfigureApi: true });
  const openApiBtn = findTreeNodes(apiTree, n => n.type === ButtonSym && n.props.id === "settings-general-api-entry")[0];
  assert.equal(openApiBtn?.props["aria-label"], "打开 API 设置");
  assert.match(openApiBtn.props.className ?? "", /\bh-\[30px\]\b.*\bmin-h-\[30px\]\b/);

  const unauthTree = renderIdentity({ mode: "account", authenticated: false, canLogout: false, canLogin: true, canConfigureApi: true }, "claude");
  const configApiBtn = findTreeNodes(unauthTree, n => n.type === ButtonSym && n.props.id === "settings-general-api-entry")[0];
  const loginBtn = findTreeNodes(unauthTree, n => n.type === ButtonSym && n.props.id === "settings-general-login-entry")[0];
  assert.equal(configApiBtn?.props["aria-label"], "配置 API 接入");
  assert.match(configApiBtn.props.className ?? "", /\bh-\[30px\]\b.*\bmin-h-\[30px\]\b/);
  assert.match(loginBtn?.props.className ?? "", /\bh-\[30px\]\b.*\bmin-h-\[30px\]\b/);

  // 3. InstancesSection 调用 auth.requestLogout 时透传当前实例 backend
  const instSectionAst = parseSourceAst("apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx");
  let logoutCallArgs = 0;
  let forwardsBackend = false;
  walkAst(instSectionAst.program, node => {
    if (node.type === "CallExpression" && node.callee?.type === "MemberExpression" && node.callee.property?.name === "requestLogout") {
      logoutCallArgs = node.arguments.length;
      forwardsBackend = instSectionAst.src.slice(node.arguments[2]?.start ?? 0, node.arguments[2]?.end ?? 0).includes("backend");
    }
  });
  assert.equal(logoutCallArgs, 3, "InstancesSection 须向 auth.requestLogout 传入 (id, label, backend)");
  assert.ok(forwardsBackend, "InstancesSection 须向 auth.requestLogout 透传实例 backend");
});

test("会话命名实例过滤：Claude 账号登录方式禁用且不出现在下拉选择中，仅保留 Codex 与 API 接入模式的 Claude", () => {
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "claude", connectionMode: "account" }), true);
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "claude" }), true);
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "claude", connectionMode: "api" }), false);
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "codex", connectionMode: "account" }), false);

  const normalized = normalizeEnvironmentInstances(
    [
      { id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true },
      { id: "claude:local", backend: "claude", label: "Claude", installed: true, ready: true, connectionMode: "account" },
      { id: "claude:wsl:api", backend: "claude", label: "Claude · API", installed: true, ready: true, connectionMode: "api" },
    ],
    [],
  );
  const byId = Object.fromEntries(normalized.map(item => [item.id, item]));
  assert.equal(byId["claude:local"].connectionMode, "account");
  assert.equal(byId["claude:wsl:api"].connectionMode, "api");

  const namingSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/agents/ConversationNamingSection.tsx"), "utf8");
  assert.match(namingSource, /item\.installed && !isClaudeAccountInstance\(item\)/, "会话命名实例列表必须过滤掉 Claude 账号登录方式");
  assert.match(namingSource, /isClaudeAccountInstance\(known\)\s*\?\s*`\$\{knownLabel\}（账号登录暂不支持）`/);
  assert.match(namingSource, /Claude 账号登录实例暂不支持用于会话命名/);
});

test("内置背景图片预设与方案 A 融合卡片：浅色默认晴雾波纹/深色默认远山层岚 + 30% 透明度、自动跟随与自定义上传删除链路", async () => {
  const {
    BUILTIN_BACKGROUND_PRESETS,
    DEFAULT_BACKGROUND_PRESET_ID,
    DEFAULT_DARK_BACKGROUND_PRESET_ID,
    DEFAULT_LIGHT_BACKGROUND_PRESET_ID,
    defaultBackgroundPresetForTheme,
    normalizeBackgroundPreset,
    resolveActiveBackground,
  } = appearanceModelMod;
  const runtimeBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/runtimeBridge.ts");

  // 1. 前后端内置背景预设清单严格同构，浅色默认「晴雾波纹」、深色默认「远山层岚」与 30% 默认透明度，且静态资源文件真实存在于 assets/harness/backgrounds/
  const harnessThemeSource = readFileSync(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js"), "utf8");
  assert.match(harnessThemeSource, /export const backgroundOpacityDefault = 30;/);
  assert.equal(DEFAULT_BACKGROUND_PRESET_ID, "parity-mist");
  assert.equal(DEFAULT_LIGHT_BACKGROUND_PRESET_ID, "parity-mist");
  assert.equal(DEFAULT_DARK_BACKGROUND_PRESET_ID, "misty-peaks");
  assert.equal(harnessBgPresets.DEFAULT_BACKGROUND_PRESET_ID, "parity-mist");
  assert.equal(harnessBgPresets.DEFAULT_LIGHT_BACKGROUND_PRESET_ID, "parity-mist");
  assert.equal(harnessBgPresets.DEFAULT_DARK_BACKGROUND_PRESET_ID, "misty-peaks");
  assert.equal(defaultBackgroundPresetForTheme("light"), "parity-mist");
  assert.equal(defaultBackgroundPresetForTheme("dark"), "misty-peaks");
  assert.equal(harnessBgPresets.defaultBackgroundPresetForTheme("light"), "parity-mist");
  assert.equal(harnessBgPresets.defaultBackgroundPresetForTheme("dark"), "misty-peaks");
  assert.deepEqual(
    BUILTIN_BACKGROUND_PRESETS.map(item => ({ id: item.id, label: item.label, src: item.src })),
    harnessBgPresets.BUILTIN_BACKGROUND_PRESETS.map(item => ({ id: item.id, label: item.label, src: item.src })),
  );
  assert.equal(BUILTIN_BACKGROUND_PRESETS[0].id, "parity-mist");
  assert.equal(BUILTIN_BACKGROUND_PRESETS[0].label, "晴雾波纹");
  for (const preset of BUILTIN_BACKGROUND_PRESETS) {
    const assetFile = path.join(REPO_ROOT, "assets/harness", preset.src.replace(/^\//, ""));
    assert.ok(statSync(assetFile).size > 0, `内置背景资源文件必须存在且非空: ${preset.src}`);
  }

  // 2. normalizeBackgroundPreset 与 resolveActiveBackground 边界覆盖
  assert.equal(normalizeBackgroundPreset("none"), "none");
  assert.equal(normalizeBackgroundPreset("custom"), "custom");
  assert.equal(normalizeBackgroundPreset("aurora-mist"), "aurora-mist");
  assert.equal(normalizeBackgroundPreset("non-existent-id"), "parity-mist");
  assert.equal(normalizeBackgroundPreset("non-existent-id", defaultBackgroundPresetForTheme("dark")), "misty-peaks");
  assert.equal(resolveActiveBackground("none", { dataUrl: "data:image/png;base64,AA==", name: "a.png" }), null);
  assert.deepEqual(resolveActiveBackground("parity-mist", { dataUrl: "", name: "" }), {
    kind: "preset",
    id: "parity-mist",
    src: "/backgrounds/parity-mist.png",
    name: "晴雾波纹",
  });
  assert.equal(resolveActiveBackground("custom", { dataUrl: "", name: "" }), null);
  assert.deepEqual(resolveActiveBackground("custom", { dataUrl: "data:image/png;base64,AA==", name: "my.png" }), {
    kind: "custom",
    id: "custom",
    src: "data:image/png;base64,AA==",
    name: "my.png",
  });

  // 3. 运行时桥接状态联动：未手动选择时随浅/深色切换；手动选择/上传/删除后锁定；恢复默认按当前主题回归并重新允许自动跟随
  const bridge = runtimeBridgeMod.createNoopSettingsRuntimeBridge();
  assert.equal(bridge.appearance.getState().backgroundPreset, "parity-mist");
  assert.equal(bridge.appearance.getState().backgroundPresetCustomized, false);
  assert.equal(bridge.appearance.getState().backgroundOpacity, 30);

  bridge.appearance.setAppearanceThemeMode("manual", { theme: "dark" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "misty-peaks");
  bridge.appearance.setAppearanceThemeMode("manual", { theme: "light" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "parity-mist");

  await bridge.appearance.saveRemoteBackground({ dataUrl: "data:image/png;base64,AA==", name: "custom.png" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "custom");
  assert.equal(bridge.appearance.getState().backgroundPresetCustomized, true);
  assert.equal(bridge.appearance.getState().remoteBackground.name, "custom.png");

  // 手动切换后，再切深/浅色不再覆盖当前背景
  bridge.appearance.setAppearanceThemeMode("manual", { theme: "dark" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "custom");

  // 切到自带预设后删除自定义图，不打断当前自带预设
  bridge.appearance.updateState({ backgroundPreset: "aurora-mist", backgroundPresetCustomized: true });
  await bridge.appearance.clearRemoteBackground();
  assert.equal(bridge.appearance.getState().backgroundPreset, "aurora-mist");
  assert.equal(bridge.appearance.getState().remoteBackground.dataUrl, "");

  // 当前正使用自定义图时删除，自动切回「无背景」并保持锁定，切主题不冒出默认图
  await bridge.appearance.saveRemoteBackground({ dataUrl: "data:image/png;base64,BB==", name: "custom2.png" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "custom");
  await bridge.appearance.clearRemoteBackground();
  assert.equal(bridge.appearance.getState().backgroundPreset, "none");
  assert.equal(bridge.appearance.getState().backgroundPresetCustomized, true);
  bridge.appearance.setAppearanceThemeMode("manual", { theme: "light" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "none");

  // 深色下恢复默认外观回到「远山层岚」与 30% 透明度，并解除锁定重新跟随明暗切换
  bridge.appearance.setAppearanceThemeMode("manual", { theme: "dark" });
  bridge.appearance.updateState({ backgroundOpacity: 18 });
  await bridge.appearance.resetAppearanceToDefaults();
  assert.equal(bridge.appearance.getState().backgroundPreset, "misty-peaks");
  assert.equal(bridge.appearance.getState().backgroundPresetCustomized, false);
  assert.equal(bridge.appearance.getState().backgroundOpacity, 30);
  bridge.appearance.setAppearanceThemeMode("manual", { theme: "light" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "parity-mist");

  // 4. BackgroundImageCard 方案 A 融合结构核对（无重复独立移除按钮行、包含画廊网格与独立兄弟删除按钮）
  const bgCardSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/appearance/BackgroundImageCard.tsx"), "utf8");
  assert.match(bgCardSource, /id="appearance-background-gallery"/);
  assert.match(bgCardSource, /data-background-preset=\{BACKGROUND_PRESET_NONE\}/);
  assert.match(bgCardSource, /id="appearance-background-delete"/);
  assert.match(bgCardSource, /data-background-upload="true"/);

  // 5. MCP/Skills 扩展矩阵表格背景透出与桌面切页隐藏优先级回归门禁（经 harness-css-helper 解析实际产出 CSS）
  const matrixSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx"), "utf8");
  assert.match(matrixSource, /data-extension-matrix-scroll="true"/);
  assert.match(matrixSource, /data-scroll-left-stuck=/);
  assert.match(matrixSource, /data-scroll-right-stuck=/);
  assert.match(matrixSource, /data-matrix-cell="header"/);
  assert.match(matrixSource, /data-matrix-sticky="left"/);
  assert.match(matrixSource, /data-matrix-sticky="right"/);

  const sheet = loadHarnessCss();
  const hasRule = (selMatcher, prop, valMatcher) =>
    sheet.allRules.some(
      rule =>
        selMatcher(rule.selectorText) &&
        rule.declarations.some(d => d.prop === prop && (typeof valMatcher === "function" ? valMatcher(d.value) : d.value === valMatcher)),
    );
  assert.equal(
    hasRule(sel => sel.includes(".workspace.workspace-desktop-grid:not([hidden])"), "display", "grid"),
    true,
    "桌面三列网格必须限定 :not([hidden])，避免切往设置/定时任务/远程会话时会话层未隐藏",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes("th[data-matrix-cell"), "background", "var(--side-tint)"),
    true,
    "开启背景图时扩展矩阵表头应采用 --side-tint 微透层",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("td[data-matrix-sticky]"),
      "background",
      val => val === "transparent" || val === "0 0",
    ),
    true,
    "开启背景图且未横向遮挡时，扩展矩阵首末列应保持透明与卡片统一透出",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-scroll-left-stuck") && sel.includes("td[data-matrix-sticky="), "background", "var(--appearance-card-bg)"),
    true,
    "横向滚动发生遮挡时，对应侧固定列必须恢复实底防止文字穿透",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("edited-files-summary-card") && !sel.includes("edited-files-icon"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--side)") && val.includes("78%"),
    ),
    true,
    "开启背景图时，已编辑文件汇总卡应应用 78% 高不透明轻透底色",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("subagent-meta-bar"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--side)") && val.includes("78%"),
    ),
    true,
    "开启背景图时，子智能体详情 36px 元信息条应应用 78% 高不透明轻透底色",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("new-chat-creation-bar") && !sel.includes("new-chat-git-branch"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--side)") && val.includes("78%"),
    ),
    true,
    "开启背景图时，新建会话项目与实例选择条应应用 78% 高不透明轻透底色",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("new-chat-git-branch"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--text)") && val.includes("5%"),
    ),
    true,
    "开启背景图时，新建会话栏内嵌 Git 分支徽章应改用 5% 前景色薄雾底色避免露出实心块",
  );
  const readerExtSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderExtensionViews.tsx"), "utf8");
  assert.match(readerExtSource, /data-workspace-surface="card"[\s\S]*?className="task-record-skeleton/);
  assert.match(readerExtSource, /data-workspace-surface="card"[\s\S]*?className="task-record /);
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".task-record") && sel.includes(":hover"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--appearance-card-translucent)"),
    ),
    true,
    "开启背景图时，后台任务卡片悬停应保留基于半透明卡片层的抬升反馈",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes("mobile-sidebar-drawer"), "background", "var(--bg)"),
    true,
    "开启背景图时，移动端侧栏抽屉外层须保留不透明 var(--bg) 阻隔底层聊天正文",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes("mobile-reader-header"), "background", "var(--side-tint)"),
    true,
    "开启背景图时，移动端全屏阅读器顶栏应采用 --side-tint 保持底图连续性",
  );
  // 方案 A 回归：右侧标签页顶栏与主会话顶栏透明度及毛玻璃完全一致，消除左右交界色差断层。
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".workspace-reader-toolbar"), "background", "var(--side-tint)"),
    false,
    "开启背景图时，右侧标签页顶栏不得再归入 --side-tint 组",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".workspace-reader-toolbar"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--bg)") && val.includes("36%"),
    ),
    true,
    "开启背景图时，右侧标签页顶栏应与主会话顶栏一致使用 36% sRGB 半透明 --bg",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".workspace-reader-toolbar"), "backdrop-filter", "blur(10px)"),
    true,
    "开启背景图时，右侧标签页顶栏应与主会话顶栏一致使用 blur(10px) 毛玻璃",
  );
  const readerTabBarSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderTabBar.tsx"), "utf8");
  assert.match(
    readerTabBarSource,
    /workspace-reader-toolbar[^\n"]*bg-\[color-mix\(in_srgb,var\(--bg\)_72%,transparent\)\]/,
    "无背景图时，右侧标签页顶栏应与主会话顶栏一致使用 72% sRGB 半透明 --bg",
  );
  // 方案 A（前景色薄雾）回归：开启背景图时行内代码使用 --inline-code-bg（浅 6% / 深 10% --text），并排除 <pre><code>。
  const declOf = (rule, prop) => rule?.declarations.findLast(d => d.prop === prop)?.value;
  const hasDecl = (rule, prop) => Boolean(rule?.declarations.some(d => d.prop === prop));
  const lightInlineCodeRule = sheet.findRules(":root", { media: null }).find(r => hasDecl(r, "--inline-code-bg"));
  assert.equal(
    declOf(lightInlineCodeRule, "--inline-code-bg"),
    "color-mix(in srgb, var(--text) 6%, transparent)",
    "浅色 :root 必须声明 6% 前景色薄雾 --inline-code-bg",
  );
  const darkOsInlineCodeRule = sheet
    .findRules(':root:not([data-theme="light"])', { media: /prefers-color-scheme:\s*dark/ })
    .find(r => hasDecl(r, "--inline-code-bg"));
  assert.equal(
    declOf(darkOsInlineCodeRule, "--inline-code-bg"),
    "color-mix(in srgb, var(--text) 10%, transparent)",
    '系统深色模式下 :root:not([data-theme="light"]) 必须覆写 10% 前景色薄雾 --inline-code-bg',
  );
  const manualDarkInlineCodeRule = sheet.findRules(':root[data-theme="dark"]', { media: null }).find(r => hasDecl(r, "--inline-code-bg"));
  assert.equal(
    declOf(manualDarkInlineCodeRule, "--inline-code-bg"),
    "color-mix(in srgb, var(--text) 10%, transparent)",
    '手动深色模式 :root[data-theme="dark"] 必须声明 10% 前景色薄雾 --inline-code-bg',
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".markdown") && /:not\(pre\)\s*>\s*code/.test(sel),
      "background",
      "var(--inline-code-bg)",
    ),
    true,
    "开启背景图时，行内代码（:not(pre) > code）应改用 --inline-code-bg 避免白块突兀并排除代码块",
  );
  assert.equal(
    hasRule(sel => sel === ".markdown code", "background", "var(--code)"),
    true,
    "无背景图时，.markdown code 应保留原有 var(--code)",
  );
  assert.equal(
    hasRule(
      sel => sel === ".code-block pre code",
      "background",
      val => val === "none" || val === "0 0",
    ),
    true,
    "代码块内部 pre code 应保持 background: none / 0 0 不叠加第二层底色",
  );
  // Markdown 表格表头与单元格：无背景图保持不透明 var(--side)/透明，开启背景图分别使用 --side-tint 与 28% --bg 轻透底色
  assert.equal(
    hasRule(sel => sel === ".markdown th", "background", "var(--side)"),
    true,
    "无背景图时，.markdown th 应保留原有 var(--side)",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".markdown th"), "background", "var(--side-tint)"),
    true,
    "开启背景图时，.markdown th 应改用 --side-tint 轻度透明色罩",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".markdown td"), "background", "color-mix(in srgb, var(--bg) 28%, transparent)"),
    true,
    "开启背景图时，.markdown td 应叠加 28% --bg 轻透底色以柔和区分底图",
  );
  assert.equal(
    hasRule(
      sel => sel.includes(".session-files-markdown") && /\b(?:th|td)\b/.test(sel),
      "background",
      () => true,
    ),
    false,
    "文件查看器 .session-files-markdown 不得另行覆写 th/td 背景，须与会话正文共用同一套表格透明规则",
  );
});

test("Phase 3 外观背景同步：syncRemoteBackground 仅维护 #remote-background，严禁向 React 容器注入 .remote-background-layer", async () => {
  const restoreSyncBgGlobals = saveGlobalProps("document", "window", "localStorage", "MutationObserver");

  const createStubNode = (tagName, id = "", className = "") => {
    const attrs = new Map();
    const children = [];
    const node = {
      tagName: tagName.toUpperCase(),
      nodeType: 1,
      id,
      className,
      hidden: true,
      style: {},
      dataset: {},
      children,
      firstChild: null,
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      set src(value) {
        attrs.set("src", String(value));
      },
      get src() {
        return attrs.get("src") || "";
      },
      prepend(child) {
        children.unshift(child);
        node.firstChild = children[0] || null;
      },
      insertBefore(child) {
        children.unshift(child);
        node.firstChild = children[0] || null;
      },
      append(child) {
        children.push(child);
        node.firstChild = children[0] || null;
      },
      addEventListener() {},
    };
    return node;
  };

  const remoteBg = createStubNode("img", "remote-background");
  const sidebar = createStubNode("aside", "session-sidebar", "sidebar");
  const conversation = createStubNode("div", "", "conversation");
  const docEl = createStubNode("html");
  let createdOverlayImgs = 0;

  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }), localStorage: globalThis.localStorage };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.document = {
    documentElement: docEl,
    querySelector(sel) {
      if (sel === "#remote-background") return remoteBg;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes("#session-sidebar")) return [sidebar, conversation];
      return [];
    },
    getElementById(id) {
      if (id === "remote-background") return remoteBg;
      return null;
    },
    createElement(tag) {
      createdOverlayImgs += 1;
      return createStubNode(tag);
    },
  };

  try {
    const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
    const applyMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js")).href);
    const prevPreset = themeMod.appearance.backgroundPreset;
    const prevOpacity = themeMod.appearance.backgroundOpacity;
    try {
      themeMod.appearance.backgroundPreset = "misty-peaks";
      themeMod.appearance.backgroundOpacity = 30;
      applyMod.syncRemoteBackground();
      assert.equal(docEl.dataset.hasBackground, "true");
      assert.equal(remoteBg.hidden, false);
      assert.equal(remoteBg.getAttribute("src"), "/backgrounds/misty-peaks.svg");
      assert.equal(sidebar.children.length, 0, "桌面/侧栏容器不得被命令式插入 .remote-background-layer");
      assert.equal(conversation.children.length, 0, "主会话容器不得被命令式插入 .remote-background-layer");
      assert.equal(createdOverlayImgs, 0, "syncRemoteBackground 不应创建任何遗留镜像 <img>");

      themeMod.appearance.backgroundPreset = "none";
      applyMod.syncRemoteBackground();
      assert.equal(docEl.dataset.hasBackground, "false");
      assert.equal(remoteBg.hidden, true);
      assert.equal(remoteBg.getAttribute("src"), null);
    } finally {
      themeMod.appearance.backgroundPreset = prevPreset;
      themeMod.appearance.backgroundOpacity = prevOpacity;
    }
  } finally {
    restoreSyncBgGlobals();
  }
});

test("Phase 3 外观冷启动回归（UIP-0002、UIP-0245）：老版本自定义背景存档模块初始化不受 TDZ 影响回落 parity-mist", async () => {
  const restoreColdStorage = saveGlobalProps("localStorage");
  const themeUrl = pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href;
  const runColdImport = async (tag, entries) => {
    const store = new Map(Object.entries(entries));
    globalThis.localStorage = {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    };
    // 通过独立查询参数强制 ES 模块冷启动求值顶层 export const appearance = readAppearance()，复现原 TDZ 缺陷路径。
    return import(`${themeUrl}?uip0002-cold=${tag}`);
  };

  try {
    // 1. v0.1.3 实机升级场景：无 backgroundPreset、保留 3% 透明度与自定义背景标记 elves-has-remote-background-v1="1"
    const legacyCustom = await runColdImport("legacy-custom-3", {
      "elves-web-appearance": JSON.stringify({
        theme: "dark",
        themeMode: "auto",
        backgroundOpacity: 3,
        backgroundFit: "cover",
      }),
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(legacyCustom.appearance.backgroundPreset, "custom", "老版本自定义背景存档冷启动必须继承 custom，不得因 TDZ 回落 parity-mist");
    assert.equal(legacyCustom.appearance.backgroundPresetCustomized, true);
    assert.equal(legacyCustom.appearance.backgroundOpacity, 3, "老版本自定义背景存档须保留原有透明度");
    assert.equal(legacyCustom.appearance.backgroundFit, "cover");

    // 2. 老版本自定义背景若原透明度为旧默认值 5%，也必须保留为 custom 与 5%
    const legacyCustomFive = await runColdImport("legacy-custom-5", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundOpacity: 5, backgroundFit: "contain" }),
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(legacyCustomFive.appearance.backgroundPreset, "custom");
    assert.equal(legacyCustomFive.appearance.backgroundPresetCustomized, true);
    assert.equal(legacyCustomFive.appearance.backgroundOpacity, 5);
    assert.equal(legacyCustomFive.appearance.backgroundFit, "contain");

    // 3. 仅有 elves-has-remote-background-v1="1" 而无 elves-web-appearance 存档时同样继承 custom
    const presenceOnly = await runColdImport("presence-only", {
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(presenceOnly.appearance.backgroundPreset, "custom");
    assert.equal(presenceOnly.appearance.backgroundPresetCustomized, true);

    // 4. 老版本无自定义背景（标记为 "0" 且旧透明度 5%）：深色升级为 misty-peaks + 30%，浅色升级为 parity-mist + 30%
    const legacyNoneDark = await runColdImport("legacy-no-bg-dark", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundOpacity: 5, backgroundFit: "cover" }),
      "elves-has-remote-background-v1": "0",
    });
    assert.equal(legacyNoneDark.appearance.backgroundPreset, "misty-peaks");
    assert.equal(legacyNoneDark.appearance.backgroundPresetCustomized, false);
    assert.equal(legacyNoneDark.appearance.backgroundOpacity, 30);

    const legacyNoneLight = await runColdImport("legacy-no-bg-light", {
      "elves-web-appearance": JSON.stringify({ theme: "light", backgroundOpacity: 5, backgroundFit: "cover" }),
      "elves-has-remote-background-v1": "0",
    });
    assert.equal(legacyNoneLight.appearance.backgroundPreset, "parity-mist");
    assert.equal(legacyNoneLight.appearance.backgroundPresetCustomized, false);
    assert.equal(legacyNoneLight.appearance.backgroundOpacity, 30);

    // 5. 旧版深色存档带旧统一默认 parity-mist 且无手动标记时自动升级为 misty-peaks；带显式手动标记时保留 parity-mist
    const legacyDefaultDark = await runColdImport("legacy-default-dark-parity-mist", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundPreset: "parity-mist", backgroundOpacity: 30 }),
      "elves-has-remote-background-v1": "0",
    });
    assert.equal(legacyDefaultDark.appearance.backgroundPreset, "misty-peaks");
    assert.equal(legacyDefaultDark.appearance.backgroundPresetCustomized, false);

    const explicitDarkParityMist = await runColdImport("explicit-dark-parity-mist", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundPreset: "parity-mist", backgroundPresetCustomized: true, backgroundOpacity: 25 }),
      "elves-has-remote-background-v1": "0",
    });
    assert.equal(explicitDarkParityMist.appearance.backgroundPreset, "parity-mist");
    assert.equal(explicitDarkParityMist.appearance.backgroundPresetCustomized, true);
    assert.equal(explicitDarkParityMist.appearance.backgroundOpacity, 25);

    const invalidPresetDark = await runColdImport("invalid-preset-dark", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundPreset: "unknown-preset", backgroundOpacity: 20 }),
      "elves-has-remote-background-v1": "0",
    });
    assert.equal(invalidPresetDark.appearance.backgroundPreset, "misty-peaks");
    assert.equal(invalidPresetDark.appearance.backgroundPresetCustomized, false);

    // 6. 新版已显式保存 backgroundPreset（如 none）时优先遵守显式选择，不被 presence="1" 覆写
    const explicitNone = await runColdImport("explicit-none", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundPreset: "none", backgroundOpacity: 15, backgroundFit: "cover" }),
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(explicitNone.appearance.backgroundPreset, "none");
    assert.equal(explicitNone.appearance.backgroundPresetCustomized, true);
    assert.equal(explicitNone.appearance.backgroundOpacity, 15);
  } finally {
    restoreColdStorage();
  }
});

test("默认背景跟随主题明暗切换（apply.js）：未手动锁定随浅/深/自动切换，手动选择后锁定并随 localAppearance 持久化", async () => {
  const restoreDefaultBgGlobals = saveGlobalProps("document", "localStorage", "matchMedia", "window");
  const prevWindow = globalThis.window;

  const storageMap = new Map();
  const attrs = new Map();
  const remoteBg = {
    hidden: true,
    style: { opacity: "", objectFit: "" },
    getAttribute: name => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: name => attrs.delete(name),
    addEventListener() {},
    get src() {
      return attrs.get("src") ?? "";
    },
    set src(value) {
      attrs.set("src", String(value));
    },
  };
  const docEl = {
    dataset: {},
    classList: { add() {}, remove() {} },
    style: { colorScheme: "", setProperty() {}, removeProperty() {}, getPropertyValue: () => "" },
    getAnimations: () => [],
  };
  globalThis.document = {
    documentElement: docEl,
    querySelector: sel => (sel === "#remote-background" ? remoteBg : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = createMemoryStorageStub(storageMap);
  globalThis.window = { ...prevWindow, __ELVES_CLIENT__: null };
  let prefersDark = true;
  globalThis.matchMedia = query => ({
    matches: query === "(prefers-color-scheme: dark)" ? prefersDark : false,
    addEventListener() {},
    removeEventListener() {},
  });

  const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
  const applyMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js")).href);
  const prevAppearanceSnapshot = { ...themeMod.appearance };
  try {
    themeMod.setAppearance({
      ...themeMod.defaultAppearance("light"),
      theme: "light",
      themeMode: "manual",
    });
    assert.equal(themeMod.appearance.backgroundPreset, "parity-mist");
    assert.equal(themeMod.appearance.backgroundPresetCustomized, false);

    // 1. 未手动选背景时：浅色 → 深色 → 自动（系统浅色）均自动同步对应默认背景并写入 localStorage
    applyMod.setAppearanceThemeMode("manual", { theme: "dark" });
    assert.equal(themeMod.appearance.backgroundPreset, "misty-peaks");
    assert.equal(remoteBg.getAttribute("src"), "/backgrounds/misty-peaks.svg");
    const savedDark = JSON.parse(storageMap.get("elves-web-appearance") || "{}");
    assert.equal(savedDark.backgroundPreset, "misty-peaks");
    assert.equal(savedDark.backgroundPresetCustomized, false);

    prefersDark = false;
    applyMod.setAppearanceThemeMode("auto");
    assert.equal(themeMod.appearance.theme, "light");
    assert.equal(themeMod.appearance.backgroundPreset, "parity-mist");
    assert.equal(remoteBg.getAttribute("src"), "/backgrounds/parity-mist.png");

    // 2. 用户手动锁定「晴雾波纹」后，切到深色不再自动覆写，且 localAppearance 保留 backgroundPresetCustomized: true
    themeMod.appearance.backgroundPreset = "parity-mist";
    themeMod.appearance.backgroundPresetCustomized = true;
    applyMod.setAppearanceThemeMode("manual", { theme: "dark" });
    assert.equal(themeMod.appearance.theme, "dark");
    assert.equal(themeMod.appearance.backgroundPreset, "parity-mist");
    assert.equal(remoteBg.getAttribute("src"), "/backgrounds/parity-mist.png");
    const savedLocked = JSON.parse(storageMap.get("elves-web-appearance") || "{}");
    assert.equal(savedLocked.backgroundPreset, "parity-mist");
    assert.equal(savedLocked.backgroundPresetCustomized, true);

    // 3. BackgroundImageCard 手动切换预设时同步传入 backgroundPresetCustomized: true
    const bgCardSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/appearance/BackgroundImageCard.tsx"), "utf8");
    assert.match(bgCardSource, /applySetting\(\{\s*backgroundPreset:\s*presetId,\s*backgroundPresetCustomized:\s*true\s*\}\)/);
  } finally {
    themeMod.setAppearance(prevAppearanceSnapshot);
    restoreDefaultBgGlobals();
  }
});

test("提示词弹窗 165ms 退场回归（UIP-0256）：关闭置 open=false 且父级清空会话/defaultValue 时保留正文且不闪现占位文案", async () => {
  // 1. 行为校验：真实驱动 ExtraSettingsCards 打开并关闭提示词弹窗，确认关闭时仅置 open=false 而保留标题与 defaultValue 供 165ms 退场渲染
  const extraHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/ExtraSettingsCards.tsx", {
    __exports: ["ExtraSettingsCards"],
    SectionFootHint: ({ children }) => ({ type: "div", props: { children } }),
  });
  const defaultPrompt = "You are writing a continuation checkpoint for an agent task that is still in progress.";
  const extraProps = {
    instanceId: "codex:local",
    recordIdentity: "id-1",
    readOnly: false,
    canWrite: true,
    canReadPrompt: true,
    record: {
      instanceId: "codex:local",
      backend: "codex",
      readOnly: false,
      revision: "r1",
      preferenceRevision: "p1",
      settings: { compactionPrompt: null },
      extraSettings: [
        {
          id: "compactionPrompt",
          kind: "text",
          group: "缓存与压缩",
          label: "自定义压缩提示词",
          description: "",
          defaultValue: defaultPrompt,
          max: 5000,
          readOnly: false,
        },
      ],
    },
    onSaveSetting: async () => "",
    onRequestResetMemories: () => {},
  };
  let extraTree = expandTree(extraHarness.render(extraHarness.mod.ExtraSettingsCards, extraProps));
  const openBtn = findTreeNodes(extraTree, n => n.type === extraHarness.env.Button && n.props.id === "settings-general-compactionPrompt-prompt")[0];
  assert.ok(openBtn, "ExtraSettingsCards 须渲染提示词弹窗打开按钮");
  openBtn.props.onClick();
  extraTree = expandTree(extraHarness.render(extraHarness.mod.ExtraSettingsCards, extraProps));
  const openedDlg = findTreeNodes(extraTree, n => n.type === extraHarness.env.SettingsPromptDialog)[0];
  assert.equal(openedDlg?.props.open, true);
  assert.equal(openedDlg?.props.defaultValue, defaultPrompt);

  openedDlg.props.onOpenChange(false);
  extraTree = expandTree(extraHarness.render(extraHarness.mod.ExtraSettingsCards, extraProps));
  const closingDlg = findTreeNodes(extraTree, n => n.type === extraHarness.env.SettingsPromptDialog)[0];
  assert.equal(closingDlg?.props.open, false, "关闭弹窗时须置 open=false");
  assert.equal(closingDlg?.props.defaultValue, defaultPrompt, "165ms 退场起点不得立即清空 promptSession.defaultValue");
  assert.equal(closingDlg?.props.title, "自定义压缩提示词", "165ms 退场起点不得重置弹窗标题");

  // 2. 复用 createNodeTsxHarness 驱动真实 SettingsPromptDialog 组件跨 open=true -> open=false -> open=true 多轮渲染
  const Textarea = Symbol.for("elves.test.Textarea");
  const dlgHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx", {
    __exports: ["SettingsPromptDialog"],
    Textarea,
  });
  const renderTree = props => dlgHarness.render(dlgHarness.mod.SettingsPromptDialog, props);
  const { ContainerDialog } = dlgHarness.env;
  const baseProps = {
    onOpenChange() {},
    onSave() {},
  };

  const openDefaultTree = renderTree({
    ...baseProps,
    open: true,
    title: "压缩提示词",
    value: null,
    defaultValue: defaultPrompt,
  });
  const openTextarea = findTreeNodes(openDefaultTree, n => n.type === Textarea)[0];
  assert.equal(openTextarea?.props.value, defaultPrompt, "打开内置默认态时应展示完整默认提示词正文");
  assert.equal(openTextarea?.props.readOnly, false);

  const closingDefaultTree = renderTree({
    ...baseProps,
    open: false,
    title: "压缩提示词",
    value: null,
    defaultValue: undefined,
  });
  const closingTextarea = findTreeNodes(closingDefaultTree, n => n.type === Textarea)[0];
  assert.equal(closingTextarea?.props.value, defaultPrompt, "165ms 退场期父级清空 defaultValue 后，textarea 必须保持完整提示词正文而非退回空串闪现占位文案");
  assert.equal(closingTextarea?.props.readOnly, true, "退场期间必须禁止二次输入编辑");

  closingTextarea.props.onChange({ target: { value: "should-ignore" } });
  const stillClosingTree = renderTree({
    ...baseProps,
    open: false,
    title: "压缩提示词",
    value: null,
    defaultValue: undefined,
  });
  assert.equal(findTreeNodes(stillClosingTree, n => n.type === Textarea)[0]?.props.value, defaultPrompt);

  const customPrompt = "Custom compaction prompt body";
  const openCustomTree = renderTree({
    ...baseProps,
    open: true,
    title: "自定义提示词标题",
    value: customPrompt,
    defaultValue: defaultPrompt,
    maxLength: 5000,
    getBlock: () => "实例设置已更新，请关闭后重新打开核对。",
  });
  assert.equal(findTreeNodes(openCustomTree, n => n.type === Textarea)[0]?.props.value, customPrompt);
  assert.ok(findTreeNodes(openCustomTree, n => n.type === "details")[0], "自定义正文与默认模板不同时应显示内置默认模板折叠预览");

  const closingCustomTree = renderTree({
    ...baseProps,
    open: false,
    title: "压缩提示词",
    value: null,
    defaultValue: undefined,
    maxLength: 10000,
    getBlock: () => "",
  });
  assert.equal(findTreeNodes(closingCustomTree, n => n.type === ContainerDialog)[0]?.props.title, "自定义提示词标题");
  assert.equal(findTreeNodes(closingCustomTree, n => n.type === Textarea)[0]?.props.value, customPrompt);
  assert.ok(findTreeNodes(closingCustomTree, n => n.type === "details")[0], "退场期不得因 defaultValue 变 undefined 而卸载默认模板折叠预览造成高度跳动");
  assert.equal(findTreeNodes(closingCustomTree, n => n.props?.role === "alert")[0]?.props.children.join(""), "实例设置已更新，请关闭后重新打开核对。");

  const reopenTree = renderTree({
    ...baseProps,
    open: true,
    title: "压缩提示词",
    value: null,
    defaultValue: "Fresh default prompt on reopen",
  });
  assert.equal(findTreeNodes(reopenTree, n => n.type === Textarea)[0]?.props.value, "Fresh default prompt on reopen");
});

test("UIP-0264 / A27 回归守卫：自定义指令等宽编辑区行高 1.7、标签行高 normal 与手机端路径自动换行，且不影响代理管理器共享 Textarea", async () => {
  const inputMod = await loadTsxModuleExports("packages/elves-ui/src/primitives/Input.tsx", ["Textarea"], {
    cva: () => () => "",
  });
  const monoTextarea = inputMod.Textarea({ mono: true });
  assert.match(monoTextarea.props.className ?? "", /\bfont-mono\b.*\bleading-\[1\.6\]\b/, "共享 Textarea mono 默认保持 leading-[1.6]");

  const selectFieldMod = await loadTsxModuleExports("apps/elves-workspace/src/pages/settings/shared/InstanceSelectField.tsx", ["InstanceSelectField"], {
    Select: "Select",
    InstanceBrandIcon: "InstanceBrandIcon",
    InstanceBackendIcon: "InstanceBackendIcon",
    formatPathTailPreview: instModelMod.formatPathTailPreview,
  });
  const stackedTree = selectFieldMod.InstanceSelectField({
    label: "会话实例",
    layout: "stacked-left",
    instances: [{ id: "codex:local", name: "Codex", backend: "codex", installed: true }],
    value: "codex:local",
    filePath: "C:/Users/demo/.codex/AGENTS.md",
    onValueChange: () => {},
  });
  const labelNode = findTreeNodes(stackedTree, n => n.type === "span" && collectTreeText(n) === "会话实例")[0];
  const pathNode = findTreeNodes(stackedTree, n => n.type === "span" && n.props?.title === "C:/Users/demo/.codex/AGENTS.md")[0];
  assert.match(labelNode?.props.className ?? "", /\bleading-\[normal\]\b/, "stacked-left 标签须使用 leading-[normal] 对齐 702.83px 高度");
  assert.match(pathNode?.props.className ?? "", /\bmax-\[760px\]:whitespace-normal\b/, "手机端路径须正常折行不截断");

  const TextareaSym = Symbol.for("elves.test.Textarea");
  const instrHarness = await createInstructionsSectionHarness(TextareaSym);
  const instrTree = expandTree(
    instrHarness.render(instrHarness.mod.InstructionsSection, {
      active: false,
      runtimeBridge: {
        platform: {
          isConnected: () => false,
          readOnly: () => false,
          authorizationScope: () => "scope-uip-0264",
          nativeConnectionVersion: () => 1,
          capabilities: {},
        },
        sharedSettings: { getSnapshot: () => ({ epoch: "e1", settings: {} }), subscribe: () => () => {} },
      },
      adapters: {
        instance: { readEnvironments: async () => ({ instances: [] }) },
        config: { invalidateInstance: () => {} },
      },
    }),
  );
  const instrTextarea = findTreeNodes(instrTree, n => n.type === TextareaSym && n.props.id === "instruction-content")[0];
  assert.equal(instrTextarea?.props.mono, true, "自定义指令编辑区必须启用 mono");
  assert.match(
    instrTextarea?.props.className ?? "",
    /\bleading-\[1\.7\]\b.*\[tab-size:2\]/,
    "UIP-0264：自定义指令 textarea 须还原 line-height 1.7 与 tab-size 2",
  );
});

test("UIP-0292 回归守卫：SettingsPromptDialog（桌面与手机共用）启用 baseline 24×24 关闭图标，且不波及 UIP-0225 提示词优化弹窗", async () => {
  const dlgHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx", {
    __exports: ["SettingsPromptDialog"],
    Textarea: Symbol.for("elves.test.Textarea"),
  });
  const dlgTree = dlgHarness.render(dlgHarness.mod.SettingsPromptDialog, {
    open: true,
    title: "压缩提示词",
    value: null,
    defaultValue: "default prompt",
    onOpenChange: () => {},
    onSave: () => {},
  });
  const dlgNode = findTreeNodes(dlgTree, n => n.type === dlgHarness.env.ContainerDialog)[0];
  assert.equal(dlgNode?.props.closeIconVariant, "baseline", 'UIP-0292：SettingsPromptDialog 必须传入 closeIconVariant="baseline"');

  const composerAuxAst = parseSourceAst("apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx");
  const optDialog = collectJsxElements(composerAuxAst.program, "ContainerDialog").find(
    el => getStaticJsxAttrText(getJsxAttr(el.openingElement, "title")) === "提示词优化设置",
  );
  assert.ok(optDialog, "ComposerAuxBars.tsx 中必须定位到 title='提示词优化设置' 的 ContainerDialog");
  assert.equal(
    getJsxAttr(optDialog.openingElement, "closeIconVariant"),
    null,
    "UIP-0225（用户亲手保留新版）：提示词优化设置弹窗不得传入 closeIconVariant 属性，继续沿用默认 0 0 16 16",
  );
});

test("2026-12-18 回归：远程会话与扩展/MCP 设置纯图标按钮统一使用无悬停灰底的 variant='plain'", () => {
  const assertPlainButtonByLabel = (relPath, matcher, desc) => {
    const ast = parseSourceAst(relPath);
    const matched = collectJsxElements(ast.program, "Button").filter(el => {
      const skel = getAttrTemplateSkeleton(getJsxAttr(el.openingElement, "aria-label"));
      return matcher(skel, getJsxAttrRawSource(ast.src, getJsxAttr(el.openingElement, "aria-label")));
    });
    assert.ok(matched.length > 0, `${relPath} 未命中目标 Button（${desc}）`);
    for (const btn of matched) {
      assert.equal(getStaticJsxAttrText(getJsxAttr(btn.openingElement, "variant")), "plain", desc);
    }
  };

  assertPlainButtonByLabel(
    "apps/elves-workspace/src/pages/remote-access/RemoteAccessPage.tsx",
    s => s === "刷新远程会话状态",
    "远程会话刷新按钮须使用 variant='plain'",
  );
  assertPlainButtonByLabel(
    "apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx",
    s => s === "编辑 ${}",
    "扩展矩阵编辑图标按钮须使用 variant='plain'",
  );
  assertPlainButtonByLabel(
    "apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx",
    s => s === "${} 更多操作",
    "扩展矩阵更多操作图标按钮须使用 variant='plain'",
  );
  assertPlainButtonByLabel(
    "apps/elves-workspace/src/pages/settings/extensions/McpModals.tsx",
    (_s, raw) => raw.includes("隐藏值") && raw.includes("显示值"),
    "MCP 键值对显隐图标按钮须使用 variant='plain'",
  );
  assertPlainButtonByLabel(
    "apps/elves-workspace/src/pages/settings/extensions/McpModals.tsx",
    s => s === "移除此行",
    "MCP 键值对删除行图标按钮须使用 variant='plain'",
  );
});

/* ---------- 逻辑对齐回归（LPK-settings-01：LP-0072 / LP-0165 / LP-0183 / LP-0429 / LP-0200） ---------- */

const SETTING_ROW_REL_PATH = "apps/elves-workspace/src/pages/settings/shared/SettingRow.tsx";
let cachedSettingRowBodyCode = null;

async function getRealSettingsPageFooter(env) {
  if (!cachedSettingRowBodyCode) {
    const transformed = await transformTsxFileClassic(REPO_ROOT, SETTING_ROW_REL_PATH);
    cachedSettingRowBodyCode = stripImportsExportsAst(transformed.code, SETTING_ROW_REL_PATH).code;
  }
  const footerScope = {
    cn: env.cn,
    __h: env.__h,
    __Frag: env.__Frag,
    Button: env.Button,
    Icon: env.Icon,
    Spinner: env.Spinner,
  };
  // 复用 evaluateVirtualModuleCode 注入 file:// sourceURL 尾标，确保归因回 SettingRow.tsx 不落入匿名 eval
  return evaluateVirtualModuleCode(path.join(REPO_ROOT, SETTING_ROW_REL_PATH), footerScope, cachedSettingRowBodyCode, "SettingsPageFooter");
}

async function createNodeTsxHarness(relPath, extraGlobals = {}) {
  const transformed = await transformTsxFileClassic(REPO_ROOT, relPath);
  const { code: bodyCode } = stripImportsExportsAst(transformed.code, relPath);
  const { hooks, render, unmount } = createStatefulHookRunner();

  const Frag = Symbol("Fragment");
  const createEl = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
  const sym = name => Symbol.for(`elves.test.${name}`);
  const env = {
    ...hooks,
    cn: (...parts) => parts.filter(Boolean).join(" "),
    __h: createEl,
    __Frag: Frag,
    Badge: sym("Badge"),
    Button: sym("Button"),
    ConfirmDialog: sym("ConfirmDialog"),
    ContainerDialog: sym("ContainerDialog"),
    Icon: sym("Icon"),
    Input: sym("Input"),
    RevalidatingContainer: sym("RevalidatingContainer"),
    Select: sym("Select"),
    SkeletonBox: sym("SkeletonBox"),
    SkeletonLine: sym("SkeletonLine"),
    Spinner: sym("Spinner"),
    StateBlock: sym("StateBlock"),
    Switch: sym("Switch"),
    UnitInput: sym("UnitInput"),
    showToast: () => {},
    SettingRow: sym("SettingRow"),
    SettingReadonlyValue: sym("SettingReadonlyValue"),
    SettingsCard: sym("SettingsCard"),
    SettingsSection: sym("SettingsSection"),
    SettingsPageFooter: null,
    SettingsPromptDialog: sym("SettingsPromptDialog"),
    InstanceSelectField: sym("InstanceSelectField"),
    InstanceBrandIcon: sym("InstanceBrandIcon"),
    ...extraGlobals,
  };
  // 真实加载生产 SettingRow.tsx::SettingsPageFooter（保留 sym("SettingsPageFooter") 包裹节点供断言定位，按钮属性 100% 由生产组件渲染）
  if (!Object.prototype.hasOwnProperty.call(extraGlobals, "SettingsPageFooter")) {
    const realSettingsPageFooter = await getRealSettingsPageFooter(env);
    env.SettingsPageFooter = props => createEl(sym("SettingsPageFooter"), props, realSettingsPageFooter(props));
  }
  const exportsList = extraGlobals.__exports || [];
  const mod = evaluateVirtualModuleCode(path.join(REPO_ROOT, relPath), env, bodyCode, `{ ${exportsList.join(", ")} }`);
  return { mod, env, render, unmount };
}

function expandTree(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandTree);
  if (typeof node.type === "function") return expandTree(node.type(node.props || {}));
  const props = { ...(node.props || {}) };
  for (const key of ["control", "actions", "leading", "badge", "title", "description", "status"]) {
    if (props[key] && typeof props[key] === "object") props[key] = expandTree(props[key]);
  }
  const rawChildren = Array.isArray(props.children) ? props.children : props.children !== undefined ? [props.children] : [];
  props.children = rawChildren.flat(Infinity).map(expandTree);
  return { ...node, props };
}

function findTreeNodes(root, pred, out = []) {
  if (!root || typeof root !== "object") return out;
  if (pred(root)) out.push(root);
  const props = root.props || {};
  const extraSlots = [props.control, props.actions, props.leading, props.badge, props.title, props.description, props.status];
  const children = Array.isArray(props.children) ? props.children : props.children !== undefined ? [props.children] : [];
  for (const item of [...children, ...extraSlots].flat(Infinity)) findTreeNodes(item, pred, out);
  return out;
}

function collectTreeText(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectTreeText).join("");
  if (typeof node === "object") {
    const p = node.props || {};
    return [p.title, p.description, p.status, p.children, p.control, p.actions].map(collectTreeText).join("");
  }
  return "";
}

test("LP-0072：会话实例 API 子页进入/返回/保存及直接卸载组件时均同步还原外层标题状态（搬自 12-instances-ui-components.case.mjs:1217）", async () => {
  const titleEvents = [];
  const InstanceHeaderCard = Symbol("InstanceHeaderCard");
  const InstanceApiSubpage = Symbol("InstanceApiSubpage");
  const InstanceRuntimeCard = Symbol("InstanceRuntimeCard");
  const ExtraSettingsCards = Symbol("ExtraSettingsCards");
  const ModelVisibilityPicker = Symbol("ModelVisibilityPicker");
  const InstanceAuthDialogs = Symbol("InstanceAuthDialogs");
  const InstanceSettingsSkeleton = Symbol("InstanceSettingsSkeleton");

  const codexRecord = {
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    readOnly: false,
    revision: "r1",
    preferenceRevision: "p1",
    settings: { todo: true, memories: true, multiAgent: false, goals: true, hiddenModelIds: [] },
    connection: { mode: "api", apiName: "", apiUrl: "https://api.example.com/v1", canConfigureApi: true },
    websocket: { state: "custom", enabled: false, canToggle: true, message: "" },
    runtime: { installed: true, path: "C:\\codex.exe", version: "0.170.0", updateStrategy: "two-step", updating: false },
  };
  const codexInstance = { id: "codex:local", backend: "codex", label: "Codex", name: "Codex", installed: true, ready: true, displayed: true };

  const harness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx", {
    __exports: ["InstancesSection"],
    isAbortError: () => false,
    toSettingsApiError: (e, fb) => ({ message: e?.message || fb }),
    computeInstanceDisplayed: () => true,
    extractInstanceDisplayPreferences: () => ({}),
    DEFAULT_LOGIN_OP: { phase: "idle", message: "", output: "" },
    isLoginOpBusyPhase: () => false,
    needsLoginWatch: () => false,
    useInstanceAuthController: () => ({
      currentLoginOp: { phase: "idle", message: "", output: "" },
      loginOpsRef: { current: {} },
      reconcileFor: () => {},
      flushPendingFocusRefresh: () => {},
      requestLogin: () => {},
      requestLogout: () => {},
      confirmOnboarding: () => {},
      cancelOnboarding: () => {},
      confirmLogout: () => {},
      cancelLogout: () => {},
      onboardingDialog: null,
      logoutDialog: null,
    }),
    fetchSortedEnvironments: async () => [codexInstance],
    readRememberedSettingsInstance: () => "codex:local",
    rememberSettingsInstance: () => {},
    useInstanceCatalogSync: ({ setInstances, setRecord }) => {
      // 在初始化后立即装载实例与记录
      if (!harness._seeded) {
        harness._seeded = true;
        setInstances([codexInstance]);
        setRecord(codexRecord);
      }
      return async () => {};
    },
    useInstanceRuntimeController: () => ({
      runtimeOpsRef: { current: {} },
      currentOp: { phase: "idle", message: "", output: "", failedAction: "" },
      localBusy: false,
      remoteUpdating: false,
      setRuntimeOpFor: () => {},
      runAction: async () => {},
    }),
    notifyModelCatalogHardReset: () => {},
    useModelVisibilityQueue: createIdleModelVisibilityQueueStub,
    InstanceHeaderCard,
    InstanceApiSubpage,
    InstanceRuntimeCard,
    ExtraSettingsCards,
    ModelVisibilityPicker,
    InstanceAuthDialogs,
    InstanceSettingsSkeleton,
  });

  const props = {
    runtimeBridge: {
      platform: {
        isConnected: () => true,
        readOnly: () => false,
        authorizationScope: () => "scope-lp0072",
        capabilities: { desktopInstanceApiSettings: true },
      },
      sharedSettings: {
        getSnapshot: () => ({ settings: {}, revision: "s1", ready: true, notificationsReady: true }),
        subscribe: () => () => {},
        sharedSettingsWritable: () => true,
        saveSharedSettings: async () => {},
      },
      hostActions: {
        syncInstanceCatalog: async () => {},
        copyText: async () => true,
      },
    },
    adapters: {
      instance: {
        readEnvironments: async () => ({ environments: [], types: [], instances: [codexInstance] }),
        peekInstanceSettings: () => ({ value: codexRecord, blocked: false, fresh: true }),
        getInstanceSettingsIdentity: () => "id-codex-local",
        readInstanceSettings: async () => codexRecord,
        saveInstanceSettings: async () => codexRecord,
        resetInstanceMemories: async () => codexRecord,
        invalidateInstanceSettings: () => {},
      },
    },
    selectedInstanceId: "codex:local",
    onSubpageTitleChange: info => titleEvents.push(info),
  };

  let tree = harness.render(harness.mod.InstancesSection, props);
  const headerNode = findTreeNodes(tree, n => n.type === InstanceHeaderCard)[0];
  assert.ok(headerNode, "主视图应渲染 InstanceHeaderCard");

  // 1) 进入 API 设置子页 -> 同步外层标题
  headerNode.props.onOpenApiSettings(null);
  tree = harness.render(harness.mod.InstancesSection, props);
  assert.deepEqual(titleEvents, [{ instanceId: "codex:local", backend: "codex", label: "Codex" }]);
  let apiNode = findTreeNodes(tree, n => n.type === InstanceApiSubpage)[0];
  assert.ok(apiNode, "进入 API 子页后应挂载 InstanceApiSubpage");

  // 2) 点击返回 -> 还原外层标题为 null
  apiNode.props.onBack();
  tree = harness.render(harness.mod.InstancesSection, props);
  assert.deepEqual(titleEvents.at(-1), null);

  // 3) 再次进入并保存 -> 还原外层标题为 null
  findTreeNodes(tree, n => n.type === InstanceHeaderCard)[0].props.onOpenApiSettings(null);
  tree = harness.render(harness.mod.InstancesSection, props);
  assert.deepEqual(titleEvents.at(-1), { instanceId: "codex:local", backend: "codex", label: "Codex" });
  findTreeNodes(tree, n => n.type === InstanceApiSubpage)[0].props.onSaved();
  tree = harness.render(harness.mod.InstancesSection, props);
  assert.equal(titleEvents.at(-1), null);

  // 4) 再次进入 API 子页后直接卸载 InstancesSection -> unmount cleanup 必须通知外层标题还原为 null
  findTreeNodes(tree, n => n.type === InstanceHeaderCard)[0].props.onOpenApiSettings(null);
  harness.render(harness.mod.InstancesSection, props);
  assert.deepEqual(titleEvents.at(-1), { instanceId: "codex:local", backend: "codex", label: "Codex" });
  harness.unmount();
  assert.equal(titleEvents.at(-1), null, "进入独立 API 设置子页后直接卸载 InstancesSection 时必须同步调用 onSubpageTitleChange(null)");

  // 5) 边界复核：远程端与 Antigravity 永不放行 API 设置入口，邮箱脱敏一致
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, { desktopInstanceApiSettings: false }, false), false);
  assert.equal(
    canOpenInstanceApiSettings({ backend: "antigravity", installed: true, canConfigureApi: true }, { desktopInstanceApiSettings: true }, false),
    false,
  );
  assert.equal(maskAccountEmail("user@example.com"), "use***@example.com");
});

test("LP-0165：实例额外设置原生默认、只读诊断、严检、autoCompactPercent 隐藏左侧预览与 badInput 防误清空（搬自 01-navigation-settings.case.mjs:1189,1345,1603）", async () => {
  // 1) validateInstanceSettingsResponse 严检：兼容旧服务，拒绝非法 boolean 类型与缺少 readOnlyReason
  const baseClaude = () => ({
    ok: true,
    instanceId: "claude-fixture",
    backend: "claude",
    revision: "r",
    preferenceRevision: "p",
    readOnly: false,
    settings: { awaySummaryEnabled: null, promptSuggestionEnabled: null, autoCompactPercent: 85, syncClaudeAiSkills: true },
  });
  assert.equal(instModelMod.validateInstanceSettingsResponse(baseClaude(), "claude-fixture", "claude", "general").instanceId, "claude-fixture");
  const validPayload = {
    ...baseClaude(),
    extraSettings: [
      {
        id: "autoCompactPercent",
        kind: "integer",
        label: "自动压缩阈值",
        description: "50～98%",
        group: "缓存与压缩",
        readOnly: false,
        min: 50,
        max: 98,
        unit: "%",
        cliPreview: "85%",
        defaultLabel: "95%",
        options: [],
      },
      {
        id: "syncClaudeAiSkills",
        kind: "boolean",
        label: "同步 Skills",
        description: "测试",
        group: "同步",
        readOnly: false,
        options: [],
      },
    ],
  };
  assert.equal(instModelMod.validateInstanceSettingsResponse(validPayload, "claude-fixture", "claude", "general").extraSettings.length, 2);

  const invalidBool = structuredClone(validPayload);
  invalidBool.settings.syncClaudeAiSkills = "true";
  assert.throws(() => instModelMod.validateInstanceSettingsResponse(invalidBool, "claude-fixture", "claude", "general"), /额外设置字段无法确认/);

  const invalidReadonly = structuredClone(validPayload);
  invalidReadonly.extraSettings[1].readOnly = true;
  assert.throws(() => instModelMod.validateInstanceSettingsResponse(invalidReadonly, "claude-fixture", "claude", "general"), /额外设置字段无法确认/);

  // 2) 编译并运行 ExtraSettingsCards 验证 Claude capabilityError、原生默认首项、只读诊断、autoCompactPercent 隐藏左侧预览与 badInput 拒存
  const saved = [];
  const validationErrors = [];
  const harness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/ExtraSettingsCards.tsx", {
    __exports: ["ExtraSettingsCards"],
  });

  const claudeTree = expandTree(
    harness.render(harness.mod.ExtraSettingsCards, {
      instanceId: "claude:local",
      record: {
        instanceId: "claude:local",
        backend: "claude",
        readOnly: false,
        revision: "r1",
        preferenceRevision: "p1",
        capabilityError: "配置字段校验超时",
        settings: {
          awaySummaryEnabled: null,
          promptSuggestionEnabled: null,
          generateMemories: null,
          reasoningSummary: "detailed",
          legacyJsRepl: true,
          invalidValue: null,
          autoCompactPercent: 85,
          contextWindow: 600000,
          promptCacheTtl: "1h",
        },
        extraSettings: [
          {
            id: "autoCompactPercent",
            kind: "integer",
            group: "缓存与压缩",
            label: "自动压缩阈值",
            description: "50～98%",
            readOnly: false,
            min: 50,
            max: 98,
            unit: "%",
            cliPreview: "85%",
            defaultLabel: "95%",
            options: [],
          },
          {
            id: "contextWindow",
            kind: "integer",
            group: "缓存与压缩",
            label: "上下文大小",
            description: "最低 100,000。",
            readOnly: false,
            min: 100000,
            max: 10000000,
            unit: "TK",
            cliPreview: "600,000",
            defaultLabel: "原生默认",
            options: [],
          },
          {
            id: "promptCacheTtl",
            kind: "enum",
            group: "缓存与压缩",
            label: "缓存时间",
            description: "",
            readOnly: false,
            options: [
              { value: "5m", label: "5 分钟" },
              { value: "1h", label: "1 小时" },
            ],
          },
          { id: "generateMemories", kind: "boolean", group: "记忆", label: "生成记忆", description: "测试", readOnly: false, options: [] },
          {
            id: "reasoningSummary",
            kind: "enum",
            group: "输出",
            label: "思考摘要",
            description: "测试",
            readOnly: false,
            options: [{ value: "detailed", label: "详细" }],
          },
          { id: "legacyJsRepl", kind: "boolean", group: "诊断", label: "旧开关", description: "", readOnly: true, readOnlyReason: "原生已移除", options: [] },
          {
            id: "invalidValue",
            kind: "enum",
            group: "诊断",
            label: "无效配置",
            description: "",
            readOnly: true,
            valueInvalid: true,
            readOnlyReason: "配置值无效",
            options: [],
          },
        ],
      },
      recordIdentity: "id-claude",
      canWrite: true,
      canReadPrompt: true,
      onSaveSetting: async patch => {
        saved.push(patch);
        return "";
      },
      onRequestResetMemories: () => {},
      onValidationError: msg => validationErrors.push(msg),
    }),
  );

  // Claude 无高级选项时仍必须显示 capabilityError
  assert.ok(collectTreeText(claudeTree).includes("配置字段校验超时"), "Claude 无高级选项时仍须显示 capabilityError");

  // 枚举/布尔默认首项「使用原生默认」及提交 "" 归一为 null
  const selects = findTreeNodes(claudeTree, n => n.type === harness.env.Select);
  const memSel = selects.find(n => n.props.id === "settings-general-generateMemories");
  const reasoningSel = selects.find(n => n.props.id === "settings-general-reasoningSummary");
  const ttlSel = selects.find(n => n.props.id === "settings-general-promptCacheTtl");
  assert.equal(memSel?.props.options[0].label, "使用原生默认");
  assert.equal(reasoningSel?.props.options[0].label, "使用原生默认");
  assert.equal(ttlSel?.props.options[0].label, "使用原生默认");
  reasoningSel.props.onValueChange("");
  reasoningSel.props.onValueChange("detailed");
  ttlSel.props.onValueChange("");
  ttlSel.props.onValueChange("5m");
  assert.deepEqual(saved.slice(0, 4), [{ reasoningSummary: null }, { reasoningSummary: "detailed" }, { promptCacheTtl: null }, { promptCacheTtl: "5m" }]);

  // 只读诊断分组不渲染任何可写控件，文本与原因准确
  const diagSection = findTreeNodes(claudeTree, n => n.type === harness.env.SettingsSection && n.props.title === "诊断")[0];
  assert.ok(diagSection);
  assert.equal(
    findTreeNodes(diagSection, n => [harness.env.Input, harness.env.UnitInput, harness.env.Select, harness.env.Switch, harness.env.Button].includes(n.type))
      .length,
    0,
    "只读诊断项不得创建任何可写控件",
  );
  const diagRows = findTreeNodes(diagSection, n => n.type === harness.env.SettingRow);
  assert.equal(collectTreeText(diagRows[0].props.control), "配置值：true");
  assert.equal(diagRows[0].props.description, "原生已移除");
  assert.equal(collectTreeText(diagRows[1].props.control), "配置值无效");

  // 自动压缩阈值（autoCompactPercent）即使带 cliPreview 也不得展示左侧预览；上下文大小（contextWindow）展示左侧预览与 TK 单位
  const cacheSection = findTreeNodes(claudeTree, n => n.type === harness.env.SettingsSection && n.props.title === "缓存与压缩")[0];
  const cacheRows = findTreeNodes(cacheSection, n => n.type === harness.env.SettingRow);
  const autoCompactRow = cacheRows.find(r => r.props.title === "自动压缩阈值");
  const ctxRow = cacheRows.find(r => r.props.title === "上下文大小");
  assert.equal(
    findTreeNodes(autoCompactRow.props.control, n => n.type === "span" && n.props.title === "85%").length,
    0,
    "autoCompactPercent 不得展示左侧 cliPreview",
  );
  assert.equal(findTreeNodes(ctxRow.props.control, n => n.type === "span" && n.props.title === "600,000").length, 1, "contextWindow 应展示左侧 cliPreview");

  // 浏览器 badInput 时（input.value 为空但 validity.badInput=true）必须拒存，不能清空已有配置提交 null
  const ctxUnitInput = findTreeNodes(ctxRow.props.control, n => n.type === harness.env.UnitInput)[0];
  assert.equal(ctxUnitInput.props.unit, "TK");
  const savedBeforeBadInput = saved.length;
  ctxUnitInput.props.onChange({ target: { value: "" } });
  ctxUnitInput.props.onBlur({ currentTarget: { value: "", validity: { badInput: true } } });
  assert.equal(saved.length, savedBeforeBadInput, "浏览器 badInput 时绝不能提交 null 清空已有配置");
  assert.ok(validationErrors.some(m => m.includes("上下文大小")));

  // AGY 不支持上下文大小与缓存时间时渲染只读纯文本「不支持」且无交互控件
  const agyHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/ExtraSettingsCards.tsx", {
    __exports: ["ExtraSettingsCards"],
  });
  const agyTree = expandTree(
    agyHarness.render(agyHarness.mod.ExtraSettingsCards, {
      instanceId: "antigravity:local",
      record: {
        instanceId: "antigravity:local",
        backend: "antigravity",
        readOnly: false,
        revision: "r1",
        preferenceRevision: "p1",
        settings: { contextWindow: null, promptCacheTtl: null },
        extraSettings: [
          {
            id: "contextWindow",
            kind: "integer",
            group: "缓存与压缩",
            label: "上下文大小",
            description: "",
            readOnly: true,
            readOnlyReason: "建议调小下方“自动压缩阈值”。",
            cliPreview: "不支持",
            options: [],
          },
          {
            id: "promptCacheTtl",
            kind: "enum",
            group: "缓存与压缩",
            label: "缓存时间",
            description: "",
            readOnly: true,
            readOnlyReason: "",
            cliPreview: "不支持",
            options: [],
          },
        ],
      },
      recordIdentity: "id-agy",
      canWrite: true,
      canReadPrompt: true,
      onSaveSetting: async () => "",
      onRequestResetMemories: () => {},
    }),
  );
  const agyCache = findTreeNodes(agyTree, n => n.type === agyHarness.env.SettingsSection && n.props.title === "缓存与压缩")[0];
  const agyRows = findTreeNodes(agyCache, n => n.type === agyHarness.env.SettingRow);
  assert.equal(collectTreeText(agyRows[0].props.control), "不支持");
  assert.equal(agyRows[0].props.description, "建议调小下方“自动压缩阈值”。");
  assert.equal(collectTreeText(agyRows[1].props.control), "不支持");
  assert.equal(Boolean(agyRows[1].props.description), false);
  assert.equal(
    findTreeNodes(agyCache, n =>
      [agyHarness.env.Input, agyHarness.env.UnitInput, agyHarness.env.Select, agyHarness.env.Switch, agyHarness.env.Button].includes(n.type),
    ).length,
    0,
  );
});

test("会话实例：持久侧边会话开关描述对齐开启后创建持久化侧边逻辑（Codex / Antigravity）", async () => {
  const expectedDesc = "开启后创建的侧边会话为持久化侧边，关闭标签或重启后保留历史。";
  const harness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/ExtraSettingsCards.tsx", {
    __exports: ["ExtraSettingsCards"],
  });
  const renderSection = (backend, settings, capabilities) =>
    expandTree(
      harness.render(harness.mod.ExtraSettingsCards, {
        instanceId: `${backend}:local`,
        record: {
          instanceId: `${backend}:local`,
          backend,
          readOnly: false,
          revision: "r1",
          preferenceRevision: "p1",
          capabilities,
          settings,
          extraSettings: [],
        },
        recordIdentity: `id-${backend}`,
        canWrite: true,
        canReadPrompt: true,
        onSaveSetting: async () => "",
        onRequestResetMemories: () => {},
      }),
    );

  const codexTree = renderSection("codex", { todo: true, memories: false, multiAgent: true, goals: true, persistentSideThreads: false });
  const codexSideRow = findTreeNodes(codexTree, n => n.type === harness.env.SettingRow && n.props.title === "持久侧边会话")[0];
  assert.ok(codexSideRow, "Codex 高级选项应包含持久侧边会话");
  assert.equal(codexSideRow.props.description, expectedDesc);

  const agySupportedTree = renderSection("antigravity", { persistentSideThreads: false }, { sideThreads: true });
  const agySideRow = findTreeNodes(agySupportedTree, n => n.type === harness.env.SettingRow && n.props.title === "持久侧边会话")[0];
  assert.ok(agySideRow, "Antigravity 高级选项应包含持久侧边会话");
  assert.equal(agySideRow.props.description, expectedDesc);

  const agyUnsupportedTree = renderSection("antigravity", { persistentSideThreads: false }, { sideThreads: false });
  const agyUnsupportedRow = findTreeNodes(agyUnsupportedTree, n => n.type === harness.env.SettingRow && n.props.title === "持久侧边会话")[0];
  assert.equal(agyUnsupportedRow.props.description, "当前 Antigravity CLI 版本不支持侧边会话，升级 agy CLI 后可开启。");
});

async function createPermissionsTestDriver(initialInstances, readHandler, saveHandler) {
  let envInstances = initialInstances;
  const permHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/agents/PermissionsSection.tsx", {
    __exports: ["PermissionsSection"],
    isAbortError: () => false,
    toSettingsApiError: (e, fb) => ({ message: e?.message || fb }),
    CODEX_APPROVAL_POLICY_OPTIONS: permModelMod.CODEX_APPROVAL_POLICY_OPTIONS,
    CODEX_SANDBOX_MODE_OPTIONS: permModelMod.CODEX_SANDBOX_MODE_OPTIONS,
    getPermissionModeOptions: permModelMod.getPermissionModeOptions,
    resolveFallbackPermissionMode: permModelMod.resolveFallbackPermissionMode,
    sortInstancesForSettings: instModelMod.sortInstancesForSettings,
  });
  const props = {
    runtimeBridge: {
      platform: { isConnected: () => true, readOnly: () => false },
      sharedSettings: { subscribe: () => () => {} },
      hostActions: { rememberInstancePermissionCatalog: () => {}, updateComposer: () => {} },
    },
    adapters: {
      instance: { readEnvironments: async () => ({ environments: [], types: [], instances: envInstances }) },
      config: {
        peekPermissions: () => null,
        readPermissions: readHandler,
        savePermissions: saveHandler,
        invalidateInstance: () => {},
      },
    },
  };
  return {
    harness: permHarness,
    render: () => expandTree(permHarness.render(permHarness.mod.PermissionsSection, props)),
    setInstances: next => {
      envInstances = next;
    },
  };
}

test("LP-0183：权限页首读纯骨架、无可用实例禁用重读、保存按钮保留 aria-label=保存权限与锁宽 Loading 切换恢复（搬自 14-skeleton-scheduled-redesign.case.mjs:1132,2433）", async () => {
  let resolveRead = null;
  let resolveSave = null;
  const codexPermRes = createCodexPermissionRecordFixture();
  const driver = await createPermissionsTestDriver(
    [{ id: "codex:local", backend: "codex", label: "Codex", name: "Codex", installed: true, ready: true, displayed: true }],
    () =>
      new Promise(resolve => {
        resolveRead = resolve;
      }),
    () =>
      new Promise(resolve => {
        resolveSave = resolve;
      }),
  );

  driver.render();
  await new Promise(r => setImmediate(r));
  let tree = driver.render();

  // 1) 首读期间：卡片内渲染纯骨架且底栏状态为空（不重复显示“正在读取实例权限…”）
  const skeletons = findTreeNodes(tree, n => n.type === driver.harness.env.SkeletonBox || n.type === driver.harness.env.SkeletonLine);
  assert.ok(skeletons.length >= 4, "权限页首读应渲染纯骨架行");
  const footerSym = Symbol.for("elves.test.SettingsPageFooter");
  const footerDuringRead = findTreeNodes(tree, n => n.type === footerSym)[0];
  assert.equal(footerDuringRead.props.status, "", "首读骨架期间底栏状态须为空");

  // 2) 首读完成后：保存按钮位于卡片外底栏，保留文案「保存」且必须带 aria-label="保存权限"
  resolveRead(codexPermRes);
  await new Promise(r => setImmediate(r));
  tree = driver.render();
  const footer = findTreeNodes(tree, n => n.type === footerSym)[0];
  const footerButtons = findTreeNodes(footer, n => n.type === driver.harness.env.Button);
  const reloadBtn = footerButtons.find(b => collectTreeText(b) === "重新读取");
  const saveBtn = footerButtons.find(b => collectTreeText(b) === "保存");
  assert.ok(reloadBtn && saveBtn, "底栏应直接提供「重新读取」(secondary) 与「保存」(primary) 按钮");
  assert.equal(reloadBtn.props.variant, "secondary");
  assert.equal(saveBtn.props.variant, "primary");
  assert.equal(saveBtn.props["aria-label"], "保存权限", "权限页保存按钮必须保留 aria-label=保存权限");

  // 3) 点击保存进入 Loading 态：保持「保存」文案 + loading=true + aria-label="正在保存权限"，结束后恢复 aria-label="保存权限"
  findTreeNodes(tree, n => n.type === driver.harness.env.Select && n.props.id === "permission-global-approvalPolicy")[0].props.onValueChange("never");
  tree = driver.render();
  findTreeNodes(tree, n => n.type === driver.harness.env.Button && collectTreeText(n) === "保存")[0].props.onClick();
  tree = driver.render();
  const savingBtn = findTreeNodes(tree, n => n.type === driver.harness.env.Button && collectTreeText(n) === "保存")[0];
  assert.equal(savingBtn.props.loading, true);
  assert.equal(savingBtn.props["aria-label"], "正在保存权限");
  resolveSave({ ...codexPermRes, revision: "r2", settings: { approvalPolicy: "never", sandboxMode: "workspace-write" } });
  await new Promise(r => setImmediate(r));
  tree = driver.render();
  const savedBtn = findTreeNodes(tree, n => n.type === driver.harness.env.Button && collectTreeText(n) === "保存")[0];
  assert.equal(savedBtn.props.loading, false);
  assert.equal(savedBtn.props["aria-label"], "保存权限", "退出 Loading 后保存按钮须恢复 aria-label=保存权限");

  // 4) 无可用实例时禁用「重新读取」
  const emptyDriver = await createPermissionsTestDriver(
    [],
    async () => codexPermRes,
    async () => codexPermRes,
  );
  emptyDriver.render();
  await new Promise(r => setImmediate(r));
  const emptyTree = emptyDriver.render();
  const emptyReloadBtn = findTreeNodes(emptyTree, n => n.type === emptyDriver.harness.env.Button && collectTreeText(n) === "重新读取")[0];
  assert.equal(emptyReloadBtn.props.disabled, true, "无可用实例时权限页「重新读取」必须禁用");
});

test("LP-0429：权限重读确认弹窗原准确文案与 Android 通知权限 denied 引导句恢复（对应 features/appearance/dialog.js:1017,1537）", async () => {
  const codexPermRes = createCodexPermissionRecordFixture();
  const driver = await createPermissionsTestDriver(
    [{ id: "codex:local", backend: "codex", label: "Codex", name: "Codex", installed: true, ready: true, displayed: true }],
    async () => codexPermRes,
    async () => codexPermRes,
  );
  driver.render();
  await new Promise(r => setImmediate(r));
  let tree = driver.render();

  // 1) 修改权限产生未保存修改后，点击「重新读取」弹出原准确确认文案
  findTreeNodes(tree, n => n.type === driver.harness.env.Select && n.props.id === "permission-global-approvalPolicy")[0].props.onValueChange("never");
  tree = driver.render();
  const footer = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
  const reloadBtn = findTreeNodes(footer, n => n.type === driver.harness.env.Button && collectTreeText(n) === "重新读取")[0];
  reloadBtn.props.onClick();
  tree = driver.render();
  const confirmDialog = findTreeNodes(tree, n => n.type === driver.harness.env.ConfirmDialog)[0];
  assert.equal(confirmDialog.props.open, true);
  assert.equal(confirmDialog.props.title, "重新读取实例权限", "重读确认弹窗标题须恢复为「重新读取实例权限」");
  assert.equal(confirmDialog.props.description, "当前未保存的权限修改将被原生配置替换。", "重读确认弹窗说明须恢复为「当前未保存的权限修改将被原生配置替换。」");
  assert.equal(confirmDialog.props.confirmLabel, "重新读取");

  // 2) Android 通知权限 denied 引导文案恢复
  const androidHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/android/AndroidNotificationsSection.tsx", {
    __exports: ["AndroidNotificationsSection"],
    normalizeSharedNotifications: sharedModelMod.normalizeSharedNotifications,
  });
  const androidBridge = createAndroidNotifBridge({ permission: "denied", delivery: "permission-required" });
  androidHarness.render(androidHarness.mod.AndroidNotificationsSection, { bridge: androidBridge });
  await new Promise(r => setImmediate(r));
  const androidTree = expandTree(androidHarness.render(androidHarness.mod.AndroidNotificationsSection, { bridge: androidBridge }));
  const statusNode = findTreeNodes(androidTree, n => n.type === "p" && n.props.role === "status")[0];
  assert.equal(
    collectTreeText(statusNode),
    "接收通知已开启；系统通知权限未开启；通知连接等待系统通知权限。当前设备暂不接收通知，请开启系统通知权限。",
    "Android 通知权限为 denied 时必须完整包含「当前设备暂不接收通知，请开启系统通知权限。」",
  );

  // 3) 字体检测选项保持一致（首项「系统」+ 保留合法自定义字体）
  const fontOpts = colorFontMod.detectAvailableFontOptions("JetBrains Mono");
  assert.equal(fontOpts[0].label, "系统");
  assert.ok(fontOpts.some(opt => opt.value === "JetBrains Mono"));
});

test("LP-0200：版本与升级卡片 28px 红色重试标签（重试升级/重试安装）与手机端 <=760px >=32px 触控热区伪元素（搬自 19-scroll-install-focus-catalog.case.mjs:912）", async () => {
  const runtimeHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceRuntimeCard.tsx", {
    __exports: ["InstanceRuntimeCard"],
    isAbortError: () => false,
    toSettingsApiError: (e, fb) => ({ message: e?.message || fb }),
    applySharedPreferencesToInstances: instAdapterMod.applySharedPreferencesToInstances,
    extractInstanceDisplayPreferences: instAdapterMod.extractInstanceDisplayPreferences,
    formatRelativeCheckTime: instModelMod.formatRelativeCheckTime,
    formatVersionText: instModelMod.formatVersionText,
    sortInstancesForSettings: instModelMod.sortInstancesForSettings,
    splitExecutablePath: instModelMod.splitExecutablePath,
    DEFAULT_LOGIN_OP: { phase: "idle", message: "", output: "" },
    isLoginOpBusyPhase: () => false,
  });

  const baseProps = {
    instanceLabel: "Codex",
    backend: "codex",
    runtime: {
      installed: true,
      version: "0.170.0",
      latestVersion: "0.172.0",
      hasUpdate: true,
      updating: false,
      updateStrategy: "two-step",
      path: "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
    },
    disableAutoUpdate: false,
    readOnly: false,
    canWrite: true,
    runtimeOp: { phase: "error", message: "升级失败", output: "EACCES: permission denied", failedAction: "upgrade" },
    onCheckUpdate: () => {},
    onUpgrade: () => {},
    onInstall: () => {},
    onToggleDisableAutoUpdate: () => {},
    onCopyText: async () => true,
  };

  // 1) 升级失败态：重试升级按钮必须是 28px 红色 .instance-version-tag.instance-version-tag--retry 标签
  const upgradeErrTree = expandTree(runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, baseProps));
  const retryUpgradeBtn = findTreeNodes(upgradeErrTree, n => n.type === runtimeHarness.env.Button && n.props.id === "settings-general-version-action")[0];
  assert.ok(retryUpgradeBtn, "升级失败态须渲染 #settings-general-version-action");
  assert.equal(collectTreeText(retryUpgradeBtn), "重试升级");
  assert.equal(typeof retryUpgradeBtn.props.className, "string", `重试升级按钮缺少 className（当前=${JSON.stringify(retryUpgradeBtn.props.className)}）`);
  assert.match(retryUpgradeBtn.props.className, /\binstance-version-tag\b/, "重试升级按钮须带 instance-version-tag 28px 标签类");
  assert.match(retryUpgradeBtn.props.className, /\binstance-version-tag--retry\b/, "重试升级按钮须带 instance-version-tag--retry 红色标签类");

  // 2) 未安装安装失败态：重试安装按钮必须是 28px 红色 .instance-version-tag.instance-version-tag--retry 标签
  const installErrTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      runtime: { installed: false, version: null, latestVersion: null, hasUpdate: false, updating: false, updateStrategy: "installable", path: "" },
      runtimeOp: { phase: "error", message: "安装失败", output: "network error", failedAction: "install" },
    }),
  );
  const retryInstallBtn = findTreeNodes(installErrTree, n => n.type === runtimeHarness.env.Button && n.props.id === "settings-general-version-action")[0];
  assert.equal(collectTreeText(retryInstallBtn), "重试安装");
  assert.equal(typeof retryInstallBtn.props.className, "string", `重试安装按钮缺少 className（当前=${JSON.stringify(retryInstallBtn.props.className)}）`);
  assert.match(retryInstallBtn.props.className, /\binstance-version-tag\b/, "重试安装按钮须带 instance-version-tag 28px 标签类");
  assert.match(retryInstallBtn.props.className, /\binstance-version-tag--retry\b/, "重试安装按钮须带 instance-version-tag--retry 红色标签类");

  // 3) 外部托管 / Claude 一步升级 / Antigravity 会话占用
  const externalTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      runtime: { ...baseProps.runtime, hasUpdate: false, updateStrategy: "external" },
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
    }),
  );
  assert.equal(findTreeNodes(externalTree, n => n.type === runtimeHarness.env.Badge && collectTreeText(n) === "外部托管").length, 1);

  const claudeTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      backend: "claude",
      runtime: { ...baseProps.runtime, hasUpdate: false, updateStrategy: "one-step" },
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
    }),
  );
  assert.equal(
    collectTreeText(findTreeNodes(claudeTree, n => n.type === runtimeHarness.env.Button && n.props.id === "settings-general-version-action")[0]),
    "检查并升级",
  );

  const agyBlockedTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      backend: "antigravity",
      runtime: { ...baseProps.runtime, hasUpdate: false, blockedReason: "当前存在运行中的会话" },
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
    }),
  );
  assert.equal(findTreeNodes(agyBlockedTree, n => n.type === runtimeHarness.env.Badge && collectTreeText(n) === "会话占用").length, 1);

  // 3b) 远程端（canManageRuntime: false，P0-4）：隐藏宿主机 CLI 安装与升级按钮，保留静态状态徽章与 Codex 两步只读检查更新
  const remoteUninstalledTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      canManageRuntime: false,
      runtime: { installed: false, version: null, latestVersion: null, hasUpdate: false, updating: false, updateStrategy: "installable", path: "" },
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
    }),
  );
  assert.equal(findTreeNodes(remoteUninstalledTree, n => n.type === runtimeHarness.env.Button && n.props.id === "settings-general-version-action").length, 0);
  assert.equal(findTreeNodes(remoteUninstalledTree, n => n.type === runtimeHarness.env.Badge && collectTreeText(n) === "未安装").length, 1);

  const remoteHasUpdateTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      canManageRuntime: false,
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
    }),
  );
  assert.equal(findTreeNodes(remoteHasUpdateTree, n => n.type === runtimeHarness.env.Button && n.props.id === "settings-general-version-action").length, 0);
  assert.equal(findTreeNodes(remoteHasUpdateTree, n => n.type === runtimeHarness.env.Badge && collectTreeText(n) === "仅本机可升级").length, 1);

  const remoteTwoStepIdleTree = expandTree(
    runtimeHarness.render(runtimeHarness.mod.InstanceRuntimeCard, {
      ...baseProps,
      canManageRuntime: false,
      runtime: { ...baseProps.runtime, hasUpdate: false, updateStrategy: "two-step" },
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
    }),
  );
  assert.equal(
    collectTreeText(findTreeNodes(remoteTwoStepIdleTree, n => n.type === runtimeHarness.env.Button && n.props.id === "settings-general-version-action")[0]),
    "检查更新",
  );

  // 4) CSS 结构化契约（同旧用例 19-scroll-install-focus-catalog.case.mjs:928-939）：.instance-version-tag position:relative、.instance-version-tag--retry 与手机端 <=760px ::before >=32px 触控热区
  const appCss = loadUiStylesheet("app-workspace");
  assert.equal(
    appCss.hasDeclaration(".instance-version-tag", "position", "relative"),
    true,
    ".instance-version-tag 必须声明 position: relative 以锚定手机端触控热区伪元素",
  );
  assert.equal(appCss.hasDeclaration(".instance-version-tag", "height", "28px"), true, ".instance-version-tag 必须保持 28px 高度");
  assert.equal(appCss.hasDeclaration(".instance-version-tag--retry", "color", "var(--danger)"), true, "必须恢复 .instance-version-tag--retry 红色语义标签样式");
  const versionTagTouchBefore = appCss.findRules((_raw, _rule, sel) => sel.endsWith(".instance-version-tag::before"), {
    media: "max-width: 760px",
  });
  assert.ok(
    versionTagTouchBefore.some(
      rule =>
        rule.declarations.some(d => d.prop === "content" && d.value === '""') &&
        rule.declarations.some(d => d.prop === "position" && d.value === "absolute") &&
        rule.declarations.some(d => d.prop === "inset" && d.value === "-2px 0"),
    ),
    "手机端 <=760px 28px 操作标签必须通过透明伪元素满足 >=32px 触控热区",
  );
});

/* ---------- 逻辑对齐回归（LPK-settings-02：LP-0719 / LP-0700 / LP-0438 / LP-0436 / LP-0704 / LP-0697） ---------- */

test("LP-0719：自定义指令只读态可读复制、离线实例保留草稿、重读弹窗目标守卫与跨授权/跨实例保存防串写（搬自 04-permissions-composer-theme.case.mjs:4536,4593）", async () => {
  configAdapterMod.clearAllInstructionDrafts();
  const makeInstructionsHarness = () => createInstructionsSectionHarness();

  const makeBridgeAndAdapters = ({
    readOnlyFn = () => false,
    scopeFn = () => "scope-1",
    epochFn = () => "e1",
    connVerFn = () => 1,
    connectedFn = () => true,
    request,
  }) => {
    const subs = new Set();
    const bridge = {
      platform: {
        isConnected: connectedFn,
        readOnly: readOnlyFn,
        authorizationScope: scopeFn,
        nativeConnectionVersion: connVerFn,
        capabilities: {},
      },
      sharedSettings: {
        getSnapshot: () => ({ epoch: epochFn(), settings: {} }),
        subscribe: fn => {
          subs.add(fn);
          return () => subs.delete(fn);
        },
      },
    };
    let requestCount = 0;
    const inFlight = new Set();
    const requestWaiters = [];
    const notifyRequestWaiters = () => {
      for (let i = requestWaiters.length - 1; i >= 0; i -= 1) {
        if (requestCount >= requestWaiters[i].target) {
          const waiter = requestWaiters.splice(i, 1)[0];
          waiter.resolve();
        }
      }
    };
    const flushMicrotasks = async (rounds = 8) => {
      for (let i = 0; i < rounds; i += 1) await Promise.resolve();
    };
    const waitRequestsSettled = async ({ minCount = requestCount } = {}) => {
      if (requestCount < minCount) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`等待请求计数达到 ${minCount} 超时（当前 ${requestCount}）`)), 2000);
          requestWaiters.push({
            target: minCount,
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
          });
        });
      }
      while (true) {
        if (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
        }
        await flushMicrotasks();
        if (inFlight.size === 0) break;
      }
      await new Promise(r => setImmediate(r));
      await flushMicrotasks();
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
        await flushMicrotasks();
      }
    };
    const http = httpClientMod.createSettingsHttpClient({
      request: (apiPath, reqOpts = {}) => {
        requestCount += 1;
        notifyRequestWaiters();
        let raw;
        try {
          raw = request(apiPath, reqOpts.body ?? {}, reqOpts);
        } catch (err) {
          return Promise.reject(err);
        }
        const pending = Promise.resolve(raw);
        inFlight.add(pending);
        pending.finally(() => inFlight.delete(pending));
        return pending;
      },
    });
    const instance = instAdapterMod.createInstanceSettingsAdapter(http, {
      getScope: scopeFn,
      getEpoch: epochFn,
      getNativeConnectionVersion: connVerFn,
      getReadOnly: readOnlyFn,
    });
    const config = configAdapterMod.createSettingsConfigAdapter(http, { getScopeKey: scopeFn });
    return { bridge, adapters: { instance, config }, emitShared: change => subs.forEach(fn => fn(change)), waitRequestsSettled };
  };

  // 1) 只读态：编辑器必须保持 disabled=false 允许阅读/选中/复制，同时保存按钮禁用
  {
    const h = await makeInstructionsHarness();
    try {
      const { bridge, adapters, waitRequestsSettled } = makeBridgeAndAdapters({
        readOnlyFn: () => true,
        request: async apiPath => {
          if (apiPath === "/api/settings/environments") {
            return {
              environments: [{ id: "local", label: "本机" }],
              instances: [{ id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", installed: true }],
            };
          }
          return { instanceId: "codex:local", content: "# 只读指令\n", revision: "r1", exists: true, path: "/fixture/AGENTS.md" };
        },
      });
      h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true });
      await waitRequestsSettled({ minCount: 2 });
      const tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true }));
      const textarea = findTreeNodes(tree, n => n.type === h.env.Textarea)[0];
      const saveBtn = findTreeNodes(tree, n => n.type === h.env.Button && collectTreeText(n) === "保存")[0];
      assert.ok(textarea, "应渲染自定义指令编辑区");
      assert.equal(textarea.props.disabled, false, "只读态不得禁用指令编辑器，须允许阅读与复制");
      assert.equal(saveBtn.props.disabled, true, "只读态保存按钮必须禁用");
    } finally {
      h.unmount();
      configAdapterMod.clearAllInstructionDrafts();
    }
  }

  // 2) 编辑草稿后所选实例在环境检测中消失变为不可用：保留原目标与草稿、标记暂不可用、禁用保存且写入 0 次（同旧用例 4593）
  {
    configAdapterMod.clearAllInstructionDrafts();
    let wslAvailable = true;
    let writes = 0;
    const h = await makeInstructionsHarness();
    try {
      const { bridge, adapters, waitRequestsSettled } = makeBridgeAndAdapters({
        request: async (apiPath, body) => {
          if (apiPath === "/api/settings/environments") {
            return {
              environments: wslAvailable
                ? [
                    { id: "wsl:test", label: "测试 WSL", executables: { claude: "/fixture/bin/claude" } },
                    { id: "local", label: "本机" },
                  ]
                : [{ id: "local", label: "本机" }],
              instances: [
                ...(wslAvailable ? [{ id: "claude:wsl:test", backend: "claude", label: "Claude · 测试 WSL", environmentId: "wsl:test", installed: true }] : []),
                { id: "codex:local", backend: "codex", label: "Codex · 本机", environmentId: "local", installed: true },
              ],
            };
          }
          if (body && Object.hasOwn(body, "content")) {
            writes += 1;
          }
          return { instanceId: body.instanceId, content: "WSL 指令", revision: "r1", exists: true, path: "/test/CLAUDE.md" };
        },
      });
      h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "claude:wsl:test" });
      await waitRequestsSettled({ minCount: 2 });
      let tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "claude:wsl:test" }));
      const textarea = findTreeNodes(tree, n => n.type === h.env.Textarea)[0];
      textarea.props.onChange({ target: { value: "保留 WSL 草稿" } });
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "claude:wsl:test" }));

      // 模拟所选 WSL 实例下线，切出再切回指令页触发目录刷新
      wslAvailable = false;
      adapters.instance.clearAllCaches();
      h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: false, preferredInstanceId: "claude:wsl:test" });
      h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "claude:wsl:test" });
      await waitRequestsSettled({ minCount: 3 });
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "claude:wsl:test" }));

      const selectField = findTreeNodes(tree, n => n.type === h.env.InstanceSelectField)[0];
      const textareaAfter = findTreeNodes(tree, n => n.type === h.env.Textarea)[0];
      const footerAfter = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
      const saveBtnAfter = findTreeNodes(tree, n => n.type === h.env.Button && collectTreeText(n) === "保存")[0];
      assert.equal(selectField.props.value, "claude:wsl:test", "实例消失后不能自动跳成本机");
      const offlineEntry = selectField.props.instances.find(item => item.id === "claude:wsl:test");
      assert.ok(offlineEntry, "下拉选项列表须保留已消失的原实例条目");
      assert.equal(offlineEntry.ready, false, "保留的原实例须标记为不可用");
      assert.equal(offlineEntry.error, "暂不可用", "保留的原实例说明须为「暂不可用」");
      assert.equal(textareaAfter.props.value, "保留 WSL 草稿", "原草稿内容不得被清空");
      assert.equal(footerAfter.props.status, "所选实例暂不可用，草稿已保留。");
      assert.equal(saveBtnAfter.props.disabled, true);
      await footerAfter.props.onSave();
      assert.equal(writes, 0, "不可用实例禁止提交保存");
    } finally {
      h.unmount();
      configAdapterMod.clearAllInstructionDrafts();
    }
  }

  // 3) 重读确认弹窗期间切换实例：确认回调不得删掉他人草稿或发起错误重读
  {
    configAdapterMod.clearAllInstructionDrafts();
    let forceReadCount = 0;
    const h = await makeInstructionsHarness();
    try {
      const { bridge, adapters, waitRequestsSettled } = makeBridgeAndAdapters({
        request: async (apiPath, body) => {
          if (apiPath === "/api/settings/environments") {
            return {
              environments: [
                { id: "local", label: "本机" },
                { id: "wsl:a", label: "WSL A", executables: { claude: "/bin/claude" } },
              ],
              instances: [
                { id: "codex:local", backend: "codex", label: "Codex", environmentId: "local", installed: true },
                { id: "claude:wsl:a", backend: "claude", label: "Claude", environmentId: "wsl:a", installed: true },
              ],
            };
          }
          if (body.instanceId === "codex:local") {
            forceReadCount += 1;
            return { instanceId: "codex:local", content: "Codex 原文", revision: "c1", exists: true, path: "/codex/AGENTS.md" };
          }
          return { instanceId: "claude:wsl:a", content: "Claude 原文", revision: "a1", exists: true, path: "/claude/CLAUDE.md" };
        },
      });
      h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" });
      await waitRequestsSettled({ minCount: 2 });
      let tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" }));
      findTreeNodes(tree, n => n.type === h.env.Textarea)[0].props.onChange({ target: { value: "Codex 草稿" } });
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" }));
      // 点重读触发确认弹窗（快照 target=codex:local）
      findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0].props.onReload();
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" }));
      const confirmDialog = findTreeNodes(tree, n => n.type === h.env.ConfirmDialog)[0];
      assert.equal(confirmDialog.props.open, true);

      // 弹窗打开期间切换到 claude:wsl:a 并编辑草稿，然后误点旧确认回调
      findTreeNodes(tree, n => n.type === h.env.InstanceSelectField)[0].props.onValueChange("claude:wsl:a");
      await waitRequestsSettled({ minCount: 3 });
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" }));
      findTreeNodes(tree, n => n.type === h.env.Textarea)[0].props.onChange({ target: { value: "Claude 宝贵草稿" } });
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" }));
      const readsBeforeConfirm = forceReadCount;
      const staleConfirm = findTreeNodes(tree, n => n.type === h.env.ConfirmDialog)[0];
      staleConfirm.props.onConfirm();
      await waitRequestsSettled();
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true, preferredInstanceId: "codex:local" }));
      assert.equal(findTreeNodes(tree, n => n.type === h.env.Textarea)[0].props.value, "Claude 宝贵草稿", "弹窗期间切换实例后确认不得覆盖新实例草稿");
      assert.equal(forceReadCount, readsBeforeConfirm, "目标已变时确认重读不得触发读取");
    } finally {
      h.unmount();
      configAdapterMod.clearAllInstructionDrafts();
    }
  }

  // 4) 保存异步返回时 owner（epoch/连接版本）变更须抛错提示“实例或服务已变化，请重新读取核对指令保存结果。”且不删草稿；scope 变更则静默丢弃
  {
    configAdapterMod.clearAllInstructionDrafts();
    let scope = "scope-save-a";
    let epoch = "ep-1";
    let releaseSave = null;
    const fp = JSON.stringify(["codex", "local", "", "", "", ""]);
    const h = await makeInstructionsHarness();
    try {
      const { bridge, adapters, waitRequestsSettled } = makeBridgeAndAdapters({
        scopeFn: () => scope,
        epochFn: () => epoch,
        request: createInstructionsDeferredRequest({
          initialContent: "原文",
          onSetRelease: fn => {
            releaseSave = fn;
          },
        }),
      });
      h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true });
      await waitRequestsSettled({ minCount: 2 });
      let tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true }));
      findTreeNodes(tree, n => n.type === h.env.Textarea)[0].props.onChange({ target: { value: "新内容" } });
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true }));
      const savePromise = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0].props.onSave();
      // 保存请求在途期间服务 epoch 变化（模拟服务重启/切实例身份）
      epoch = "ep-2";
      releaseSave();
      await savePromise;
      tree = expandTree(h.render(h.mod.InstructionsSection, { runtimeBridge: bridge, adapters, active: true }));
      const footer = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
      assert.match(footer.props.status, /实例或服务已变化，请重新读取核对指令保存结果。/, "owner 变更时必须按旧版抛错提示用户核对");
      assert.ok(configAdapterMod.hasInstructionDraft(scope, "codex:local", fp), "owner 变更抛错时不得删除未确认草稿");
    } finally {
      h.unmount();
      configAdapterMod.clearAllInstructionDrafts();
    }

    // scope 变更场景：静默退出，不更新状态也不清草稿
    scope = "scope-save-b";
    epoch = "ep-1";
    releaseSave = null;
    const h2 = await makeInstructionsHarness();
    try {
      const ctx2 = makeBridgeAndAdapters({
        scopeFn: () => scope,
        epochFn: () => epoch,
        request: createInstructionsDeferredRequest({
          initialContent: "原文B",
          onSetRelease: fn => {
            releaseSave = fn;
          },
        }),
      });
      h2.render(h2.mod.InstructionsSection, { runtimeBridge: ctx2.bridge, adapters: ctx2.adapters, active: true });
      await ctx2.waitRequestsSettled({ minCount: 2 });
      let t2 = expandTree(h2.render(h2.mod.InstructionsSection, { runtimeBridge: ctx2.bridge, adapters: ctx2.adapters, active: true }));
      findTreeNodes(t2, n => n.type === h2.env.Textarea)[0].props.onChange({ target: { value: "新内容B" } });
      t2 = expandTree(h2.render(h2.mod.InstructionsSection, { runtimeBridge: ctx2.bridge, adapters: ctx2.adapters, active: true }));
      const p2 = findTreeNodes(t2, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0].props.onSave();
      scope = "scope-save-c";
      releaseSave();
      await p2;
      t2 = expandTree(h2.render(h2.mod.InstructionsSection, { runtimeBridge: ctx2.bridge, adapters: ctx2.adapters, active: true }));
      const f2 = findTreeNodes(t2, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
      assert.notEqual(f2.props.status, "已保存至原生指令文件。", "授权 scope 变更后不得更新状态为已保存");
      assert.ok(configAdapterMod.hasInstructionDraft("scope-save-b", "codex:local", fp), "授权 scope 变更后不得清理原 scope 草稿");
    } finally {
      h2.unmount();
      configAdapterMod.clearAllInstructionDrafts();
    }
  }
});

test("LP-0700：readEnvironments 排队等待非 force 请求与 owner 变更抛 AbortError，及 configAdapter 授权切换/外部变更中止与分类校验", async () => {
  // 1) readEnvironments(true) 遇到同 owner 非 force 在途请求须先等待结束再发 force，且 owner 变更抛 AbortError
  let envScope = "env-scope-1";
  const envOrder = [];
  let releaseFirst = null;
  let releaseSecond = null;
  let markSecondStarted = null;
  const secondStarted = new Promise(resolve => {
    markSecondStarted = resolve;
  });
  const envHttp = httpClientMod.createSettingsHttpClient({
    request: async (_apiPath, reqOpts = {}) => {
      const body = reqOpts.body ?? {};
      envOrder.push({ force: Boolean(body?.force), phase: "start" });
      if (envOrder.length === 1) {
        return createDeferredEnvReadPromise(envOrder, body, fn => {
          releaseFirst = fn;
        });
      }
      markSecondStarted?.();
      return createDeferredEnvReadPromise(envOrder, body, fn => {
        releaseSecond = fn;
      });
    },
  });
  const instAdapter = instAdapterMod.createInstanceSettingsAdapter(envHttp, { getScope: () => envScope });
  const nonForceP = instAdapter.readEnvironments(false);
  const forceP = instAdapter.readEnvironments(true);
  // 保持 nonForceP 挂起并排空微任务与当前事件循环轮次，确认 force 请求不会并发抢发
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  await new Promise(r => setImmediate(r));
  assert.equal(envOrder.length, 1, "同 owner 已有非 force 在途请求时，force 请求须先等待其结束而不能立即并发覆盖");
  releaseFirst();
  await nonForceP;
  await secondStarted;
  assert.equal(envOrder.length, 3, "旧非 force 结束后应顺序启动新的 force 请求");
  assert.equal(envOrder[2].force, true);
  // 第二个请求返回前切换 owner -> 必须抛 AbortError('实例检测结果已失效')
  envScope = "env-scope-2";
  releaseSecond();
  await assert.rejects(forceP, err => err?.name === "AbortError" && /实例检测结果已失效/.test(err.message));

  // 2) 非法设置缓存分类抛 Error('设置缓存分类无效')
  assert.equal(typeof configAdapterMod.assertValidSettingsCacheCategory, "function", "应导出 assertValidSettingsCacheCategory");
  assert.doesNotThrow(() => configAdapterMod.assertValidSettingsCacheCategory("instructions"));
  assert.throws(() => configAdapterMod.assertValidSettingsCacheCategory("invalid-cat"), /设置缓存分类无效/);

  // 3) configAdapter 授权 scope 切换时中止在途请求并抛 AbortError；handleSharedSettingsChange 自动标 blocked 并 abort 在途
  let cfgScope = "cfg-1";
  const cfgSignals = [];
  let releaseCfg = null;
  const cfgHttp = httpClientMod.createSettingsHttpClient({
    request: async (_apiPath, reqOpts = {}) => {
      cfgSignals.push(reqOpts.signal);
      return new Promise(resolve => {
        releaseCfg = () =>
          resolve({
            instanceId: "codex:local",
            backend: "codex",
            path: "/AGENTS.md",
            revision: "r1",
            exists: true,
            content: "hello",
            readOnly: false,
            settings: {},
          });
      });
    },
  });
  const cfgAdapter = configAdapterMod.createSettingsConfigAdapter(cfgHttp, { getScopeKey: () => cfgScope });
  const readP = cfgAdapter.readInstructions("codex:local");
  cfgScope = "cfg-2";
  // 触发 scope 变化检查或直接响应返回
  releaseCfg();
  await assert.rejects(readP, err => err?.name === "AbortError");
  assert.equal(cfgAdapter.peekInstructions("codex:local"), null, "过期 scope 响应不得写入缓存");

  // 订阅变更自动标 blocked 并 abort 在途请求
  const readP2 = cfgAdapter.readInstructions("codex:local");
  const activeSignal = cfgSignals.at(-1);
  assert.ok(activeSignal, "readInstructions 必须传入内部 AbortSignal");
  assert.equal(activeSignal.aborted, false);
  cfgAdapter.handleSharedSettingsChange({ instance: true, instanceId: "codex:local", instructionsChanged: false });
  assert.equal(activeSignal.aborted, false, "instructionsChanged=false 时不得误中止指令读取");
  cfgAdapter.handleSharedSettingsChange({ instance: true, instanceId: "codex:local", instructionsChanged: true });
  assert.equal(activeSignal.aborted, true, "外部实例指令变更必须立即 abort 在途请求");
  releaseCfg();
  await assert.rejects(readP2, err => err?.name === "AbortError");
});

test("LP-0438：恢复默认外观保留共享与本地非外观设置、清空 pending 主题覆盖且不吞 IDB 错误，且打开设置页预读当前实例（搬自 03-files-subagents-filters.case.mjs:2589,2633）", async () => {
  // 1) apply.js resetAppearanceToDefaults 行为验证
  const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
  const applyMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js")).href);
  const bridge = applyMod.createAppearanceRuntimeBridge();

  const restoreBridgeGlobals = saveGlobalProps("indexedDB", "localStorage", "document");
  const storageMap = new Map();
  const styleProps = new Map();
  globalThis.document = {
    documentElement: {
      dataset: {},
      classList: { add() {}, remove() {} },
      style: {
        colorScheme: "",
        setProperty: (k, v) => styleProps.set(k, v),
        removeProperty: k => styleProps.delete(k),
      },
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = createMemoryStorageStub(storageMap);
  let idbDeleteShouldFail = true;
  globalThis.indexedDB = {
    open: () => {
      const req = {};
      queueMicrotask(() => {
        if (idbDeleteShouldFail) {
          req.error = new Error("无法删除背景图片");
          req.onerror?.();
          return;
        }
        const tx = {
          objectStore: () => ({
            delete: () => ({
              set onsuccess(fn) {
                queueMicrotask(() => fn?.());
              },
              onerror: null,
            }),
          }),
          set oncomplete(fn) {
            queueMicrotask(() => fn?.());
          },
          onerror: null,
          onabort: null,
        };
        req.result = {
          objectStoreNames: { contains: () => true },
          transaction: () => tx,
          close: () => {},
        };
        req.onsuccess?.();
      });
      return req;
    },
  };
  try {
    const customState = {
      ...themeMod.defaultAppearance("dark"),
      theme: "dark",
      themePreset: "chatgpt",
      fontSize: 18,
      codeFontSize: 15,
      conversationWidth: 1180,
      projectThreadLimit: 12,
      liveThreadCacheLimit: 9,
      sessionTypes: { codex: true, claude: true, antigravity: false },
      sessionInstances: ["codex:local"],
      sessionFilter: "active",
      backgroundOpacity: 75,
    };
    themeMod.setAppearance(customState);
    themeMod.setRemoteBackground({ dataUrl: "data:image/png;base64,AA==", name: "bg.png" });
    themeMod.recordAppearanceColorOverride("chatgpt", "dark", "accent", "#ff0000");

    // 1a) IDB 删除失败时必须 reject 并保留原外观与背景，严禁吞错覆盖
    await assert.rejects(() => bridge.resetAppearanceToDefaults(), /无法删除背景图片/);
    assert.equal(themeMod.appearance.fontSize, 18, "背景删除失败不得覆盖原字号");
    assert.equal(themeMod.appearance.themePreset, "chatgpt", "背景删除失败不得覆盖原主题预设");
    assert.equal(themeMod.remoteBackground.name, "bg.png", "背景删除失败不得清空原背景状态");

    // 1b) IDB 删除成功后保留非外观共享/本地字段与当前明暗 theme，并清空 pending 覆盖
    idbDeleteShouldFail = false;
    await bridge.resetAppearanceToDefaults();
    assert.equal(themeMod.appearance.theme, "dark", "恢复默认外观须保留当前明暗 theme");
    assert.equal(themeMod.appearance.backgroundPreset, "misty-peaks", "深色主题恢复默认外观须选中远山层岚");
    assert.equal(themeMod.appearance.backgroundPresetCustomized, false, "恢复默认外观须重置手动背景锁定态");
    assert.equal(themeMod.appearance.fontSize, 14, "字号应恢复默认 14px");
    assert.equal(themeMod.appearance.themePreset, "elver", "主题预设应恢复默认 elver");
    assert.equal(themeMod.appearance.conversationWidth, 1180, "不得清空 conversationWidth");
    assert.equal(themeMod.appearance.projectThreadLimit, 12, "不得清空 projectThreadLimit");
    assert.equal(themeMod.appearance.liveThreadCacheLimit, 9, "不得清空 liveThreadCacheLimit");
    assert.deepEqual(themeMod.appearance.sessionTypes, { codex: true, claude: true, antigravity: false }, "不得清空 sessionTypes");
    assert.deepEqual(themeMod.appearance.sessionInstances, ["codex:local"], "不得清空 sessionInstances");
    assert.equal(themeMod.appearance.sessionFilter, "active", "不得清空 sessionFilter");
    assert.equal(themeMod.remoteBackground.dataUrl, "");
    assert.equal(themeMod.hasSavedAppearancePalette(), false, "恢复默认外观须调用 clearPendingThemeOverrides()");
  } finally {
    restoreBridgeGlobals();
  }

  // 2) SettingsPage 打开挂载时按需预读当前记住的单个实例设置（不扫描其他 CLI）
  const preloadedCalls = [];
  let envScanned = 0;
  const settingsHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/SettingsPage.tsx", createSettingsPageHarnessGlobals(navMod));
  const { mockBridge, mockAdapters } = createSettingsPageMockEnv({
    readInstanceSettings: async (id, section, opts) => {
      preloadedCalls.push({ id, section, opts });
      return {};
    },
    readEnvironments: async () => {
      envScanned += 1;
      return { environments: [], types: [], instances: [] };
    },
  });
  settingsHarness.render(settingsHarness.mod.SettingsPage, {
    initialPage: "general",
    runtimeBridge: mockBridge,
    adapters: mockAdapters,
  });
  assert.deepEqual(preloadedCalls, [{ id: "codex:local", section: "general", opts: { background: true } }], "打开设置页挂载时须预读当前记住的单个实例");
  assert.equal(envScanned, 0, "打开设置页不得主动扫描全部 CLI 环境");
  settingsHarness.unmount();
});

test("LP-0436：连接缺少 capabilities.sendShortcut / sessionSendMode 的旧版服务时禁用分段器并提示更新服务（搬自 send-preferences.test.mjs:918）", async () => {
  const generalHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/general/GeneralSection.tsx", {
    __exports: ["GeneralSection"],
    DraftInput: Symbol.for("elves.test.DraftInput"),
    Segmented: Symbol.for("elves.test.Segmented"),
    APPEARANCE_BOUNDS: appearanceModelMod.APPEARANCE_BOUNDS,
    PROJECT_THREAD_LIMITS: appearanceModelMod.PROJECT_THREAD_LIMITS,
    parseAppearanceNumberInput: appearanceModelMod.parseAppearanceNumberInput,
    formatSendShortcutLabels: sharedModelMod.formatSendShortcutLabels,
    formatSessionSendModeLabels: sharedModelMod.formatSessionSendModeLabels,
    isMacShortcutPlatform: () => false,
    normalizeGeneralDisplaySettings: sharedModelMod.normalizeGeneralDisplaySettings,
    normalizeGeneralSendSettings: sharedModelMod.normalizeGeneralSendSettings,
    normalizeSendShortcut: sharedModelMod.normalizeSendShortcut,
    normalizeSessionSendMode: sharedModelMod.normalizeSessionSendMode,
  });

  const renderWithCaps = (capabilities, connected = true) => {
    const bridge = {
      appearance: {
        getState: () => ({ conversationWidth: 950, projectThreadLimit: 5, liveThreadCacheLimit: 4 }),
        updateState: () => {},
        applyAppearance: () => {},
      },
      sharedSettings: {
        getSnapshot: () => ({ ready: true, settings: { sendShortcut: "ctrl_enter", sessionSendMode: "queue" } }),
        subscribe: () => () => {},
        saveSharedSettings: async () => ({}),
        sharedSettingsWritable: () => true,
      },
      platform: {
        isConnected: () => connected,
        readOnly: () => false,
        authorizationScope: () => "local",
        capabilities,
        pwaState: () => ({ status: "ready", message: "", retryable: false }),
        subscribePwaState: () => () => {},
        retryPwaCache: async () => {},
      },
      hostActions: { updateComposer: () => {}, renderSidebar: () => {}, pruneLiveThreadStores: () => {} },
    };
    return expandTree(generalHarness.render(generalHarness.mod.GeneralSection, { bridge, isMacPlatform: false }));
  };

  // 1) 旧服务端未声明 sendShortcut / sessionSendMode（undefined）
  const legacyTree = renderWithCaps({});
  const legacyRows = findTreeNodes(legacyTree, n => n.type === generalHarness.env.SettingRow);
  const shortcutRow = legacyRows.find(r => r.props.title === "发送快捷键");
  const modeRow = legacyRows.find(r => r.props.title === "发送当前");
  assert.ok(shortcutRow && modeRow, "常规页应渲染「发送快捷键」与「发送当前」行");
  assert.equal(shortcutRow.props.disabled, true, "缺少 sendShortcut 能力时发送快捷键行必须禁用");
  assert.equal(modeRow.props.disabled, true, "缺少 sessionSendMode 能力时发送当前行必须禁用");
  assert.equal(shortcutRow.props.description, "当前服务版本暂不支持切换，请更新服务。");
  assert.equal(modeRow.props.description, "当前服务版本暂不支持切换，请更新服务。");
  const legacySegs = findTreeNodes(legacyTree, n => n.type === generalHarness.env.Segmented);
  assert.equal(
    legacySegs.every(s => s.props.disabled === true),
    true,
    "旧服务端两项分段器均须禁用",
  );

  // 2) 新服务端显式声明 true 时恢复启用与正常副标题
  const modernTree = renderWithCaps({ sendShortcut: true, sessionSendMode: true });
  const modernRows = findTreeNodes(modernTree, n => n.type === generalHarness.env.SettingRow);
  assert.equal(modernRows.find(r => r.props.title === "发送快捷键").props.disabled, false);
  assert.equal(modernRows.find(r => r.props.title === "发送当前").props.disabled, false);
  assert.equal(modernRows.find(r => r.props.title === "发送当前").props.description, "执行中默认排队，Ctrl + Shift + Enter 立即引导");

  // 3) 离线态禁用分段器但保留正常副标题说明
  const offlineTree = renderWithCaps({}, false);
  const offlineRows = findTreeNodes(offlineTree, n => n.type === generalHarness.env.SettingRow);
  assert.equal(offlineRows.find(r => r.props.title === "发送当前").props.disabled, true);
  assert.equal(offlineRows.find(r => r.props.title === "发送当前").props.description, "执行中默认排队，Ctrl + Shift + Enter 立即引导");
  generalHarness.unmount();
});

test("LP-0704：ModelVisibilityPicker 触发器响应 ArrowDown/ArrowUp/Home/End 阻止默认滚动、打开菜单并定位首末项", async () => {
  const pickerHarness = await createNodeTsxHarness(
    "apps/elves-workspace/src/pages/settings/instances/ModelVisibilityPicker.tsx",
    createModelVisibilityPickerGlobals(instModelMod, "ModelVisibilityPicker", { shouldShowMenuSearch: (_mode, count) => count >= 6 }),
  );

  const models = Array.from({ length: 7 }, (_, i) => ({ model: `model-${i}`, displayName: `Model ${i}` }));
  const props = {
    models,
    hiddenModelIds: [],
    onChangeHiddenModelIds: () => {},
  };

  for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    let tree = expandTree(pickerHarness.render(pickerHarness.mod.ModelVisibilityPicker, props));
    const trigger = findTreeNodes(tree, n => n.type === "button" && n.props?.["aria-label"] === "显示模型")[0];
    assert.equal(typeof trigger.props.onKeyDown, "function", "显示模型触发器必须绑定 onKeyDown");

    // 组合输入态不触发
    let preventedComposing = false;
    trigger.props.onKeyDown({
      key,
      nativeEvent: { isComposing: true },
      preventDefault: () => {
        preventedComposing = true;
      },
    });
    assert.equal(preventedComposing, false, "输入法组合态按方向键不得触发打开");

    let prevented = false;
    trigger.props.onKeyDown({
      key,
      nativeEvent: { isComposing: false },
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true, `按 ${key} 必须阻止默认滚动`);
    tree = expandTree(pickerHarness.render(pickerHarness.mod.ModelVisibilityPicker, props));
    const popoverMenu = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.PopoverMenu"))[0];
    assert.ok(popoverMenu, "显示模型必须复用统一 PopoverMenu");
    assert.equal(popoverMenu.props.open, true, `按 ${key} 后须打开多选菜单`);
    assert.equal(popoverMenu.props.showCheck, true, "多选菜单须显示右侧勾选标记");
    assert.equal(popoverMenu.props.searchMode, "auto", "多选菜单须启用 auto 搜索模式");
    // 关闭供下一键测试
    popoverMenu.props.onOpenChange(false);
    pickerHarness.render(pickerHarness.mod.ModelVisibilityPicker, props);
  }
  pickerHarness.unmount();
});

test("LP-0697：ModelRequestCombobox 经 Portal 挂载到 body、支持底部不足自动上翻与滚动重定位、并同步 aria-controls 与 aria-activedescendant（搬自 12-instances-ui-components.case.mjs:1724）", async () => {
  const portals = [];
  const winListeners = [];
  const removedListeners = [];
  const restoreComboGlobals = saveGlobalProps("window", "document");
  const fakeBody = { nodeType: 1, tagName: "BODY" };
  globalThis.document = { body: fakeBody };
  globalThis.window = {
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener: (type, fn, capture) => winListeners.push({ type, fn, capture: Boolean(capture) }),
    removeEventListener: (type, fn, capture) => removedListeners.push({ type, fn, capture: Boolean(capture) }),
  };

  try {
    const comboHarness = await createNodeTsxHarness(
      "apps/elves-workspace/src/pages/settings/instances/ModelVisibilityPicker.tsx",
      createModelVisibilityPickerGlobals(instModelMod, "ModelRequestCombobox", {
        createPortal: (node, container) => {
          portals.push({ node, container });
          return { type: Symbol.for("elves.test.Portal"), props: { container, children: [node] } };
        },
      }),
    );

    // 1) ModelRequestCombobox 渲染、Portal 到 body、底部空间不足自动上翻、滚动重定位、aria-controls / aria-activedescendant 与 Esc 清理（同旧用例 1724-1738）
    let openState = true;
    const picked = [];
    let currentRect = { top: 120, bottom: 152, left: 200, width: 140 };
    const fakeInputNode = { isConnected: true, getBoundingClientRect: () => currentRect };
    const baseProps = () => ({
      value: "",
      placeholder: "输入或选择",
      ariaLabel: "实际请求模型",
      invalid: false,
      disabled: false,
      choices: [{ model: "deepseek-reasoner" }, { model: "claude-sonnet-4-6" }],
      isOpen: openState,
      onOpenChange: next => {
        openState = next;
      },
      onInputChange: () => {},
      onPickModel: model => picked.push(model),
    });

    let tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, baseProps()));
    const input = findTreeNodes(tree, n => n.type === comboHarness.env.Input)[0];
    // 绑定模拟 DOM input 节点用于计算定位与上翻
    if (typeof input.props.ref === "function") input.props.ref(fakeInputNode);
    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, baseProps()));
    assert.equal(input.props["aria-controls"], "instance-api-model-listbox", "组合框输入框必须设置 aria-controls='instance-api-model-listbox'");
    assert.ok(
      portals.some(p => p.container === fakeBody),
      "展开时下拉菜单必须通过 createPortal 挂载到 document.body，避免被表格 overflow-x-auto 裁切",
    );
    let listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.ok(listbox, "应渲染 role='listbox'");
    assert.equal(listbox.props.id, "instance-api-model-listbox");
    assert.match(String(listbox.props.className || ""), /\bfixed\b/, "下拉菜单须使用 fixed 定位脱离表壳裁切");
    assert.equal(listbox.props["data-direction"], "down", "视口底部充足时应向下展开");
    assert.equal(listbox.props.style?.width, "160px", "宽度下限应为 160px");
    assert.ok(
      winListeners.some(l => l.type === "resize") && winListeners.some(l => l.type === "scroll" && l.capture === true),
      "展开时须监听 window resize 与捕获阶段 scroll 重定位",
    );

    // 模拟滚到表格底部行（底部空间 <140 且上方 >180）触发 scroll 重定位自动向上翻转
    currentRect = { top: 650, bottom: 682, left: 200, width: 240 };
    const scrollListener = winListeners.find(l => l.type === "scroll" && l.capture === true);
    scrollListener.fn();
    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, baseProps()));
    listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.equal(listbox.props["data-direction"], "up", "底部空间 <140 且上方 >180 时必须自动向上翻转");
    assert.equal(listbox.props.style?.bottom, `${768 - 650 + 4}px`);
    assert.equal(listbox.props.style?.maxHeight, "220px");

    // 按 ArrowDown 高亮第 0 项，同步 aria-activedescendant="instance-api-model-opt-0"
    input.props.onKeyDown({ key: "ArrowDown", nativeEvent: { isComposing: false }, preventDefault: () => {}, stopPropagation: () => {} });
    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, baseProps()));
    const inputAfterDown = findTreeNodes(tree, n => n.type === comboHarness.env.Input)[0];
    assert.equal(inputAfterDown.props["aria-activedescendant"], "instance-api-model-opt-0");
    const opt0 = findTreeNodes(tree, n => n.props?.role === "option")[0];
    assert.equal(opt0.props.id, "instance-api-model-opt-0");

    // 按 Escape 关闭并清除 aria-activedescendant
    inputAfterDown.props.onKeyDown({ key: "Escape", nativeEvent: { isComposing: false }, preventDefault: () => {}, stopPropagation: () => {} });
    assert.equal(openState, false);
    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, baseProps()));
    const inputAfterEsc = findTreeNodes(tree, n => n.type === comboHarness.env.Input)[0];
    assert.equal(inputAfterEsc.props["aria-activedescendant"], undefined);

    // 重新打开后 onMouseDown 选值
    openState = true;
    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, baseProps()));
    const dsOpt = findTreeNodes(tree, n => n.props?.role === "option" && collectTreeText(n).includes("deepseek-reasoner"))[0];
    let mdPrevented = false;
    dsOpt.props.onMouseDown({
      preventDefault: () => {
        mdPrevented = true;
      },
    });
    assert.equal(mdPrevented, true);
    assert.deepEqual(picked, ["deepseek-reasoner"]);
    assert.equal(openState, false);

    // 2) 远端模型拉取五态：加载中、未填凭证、拉取失败（带阻止失焦的重试按钮）、上游空列表、搜索无匹配
    openState = true;
    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, { ...baseProps(), loading: true }));
    listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.match(collectTreeText(listbox), /正在从 API 地址拉取模型/);
    assert.equal(findTreeNodes(listbox, n => n.props?.role === "option").length, 0, "加载中不得展示旧选项");

    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, { ...baseProps(), choices: [], unconfigured: true }));
    listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.match(collectTreeText(listbox), /请先填写有效的 API 请求地址和 API Key/);

    let retried = 0;
    tree = expandTree(
      comboHarness.render(comboHarness.mod.ModelRequestCombobox, {
        ...baseProps(),
        choices: [],
        loadError: "上游接口鉴权失败（HTTP 401）",
        onRetryFetch: () => {
          retried += 1;
        },
      }),
    );
    listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.match(collectTreeText(listbox), /拉取模型失败：上游接口鉴权失败（HTTP 401）/);
    const retryBtn = findTreeNodes(listbox, n => n.type === "button" && collectTreeText(n).includes("重试"))[0];
    assert.ok(retryBtn, "拉取失败时下拉内应提供重试按钮");
    let retryPrevented = false;
    retryBtn.props.onMouseDown({
      preventDefault: () => {
        retryPrevented = true;
      },
    });
    assert.equal(retryPrevented, true, "重试按钮 mousedown 须阻止默认行为避免触发输入框失焦关闭下拉");
    assert.equal(retried, 1);

    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, { ...baseProps(), choices: [] }));
    listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.match(collectTreeText(listbox), /该 API 地址未返回模型，可直接手动输入/);

    tree = expandTree(comboHarness.render(comboHarness.mod.ModelRequestCombobox, { ...baseProps(), value: "no-such-model" }));
    listbox = findTreeNodes(tree, n => n.props?.role === "listbox")[0];
    assert.match(collectTreeText(listbox), /无匹配模型，可直接使用当前输入值/);

    comboHarness.unmount();
    assert.ok(removedListeners.some(l => l.type === "resize") && removedListeners.some(l => l.type === "scroll" && l.capture === true));

    // 3) 校验 canFetchInstanceApiModels 与 instanceAdapter.fetchInstanceApiModels 契约
    assert.equal(apiModelMod.canFetchInstanceApiModels("https://api.deepseek.com/anthropic", "sk-test"), true);
    assert.equal(apiModelMod.canFetchInstanceApiModels("ftp://invalid", "sk-test"), false);
    assert.equal(apiModelMod.canFetchInstanceApiModels("https://api.deepseek.com/anthropic", "   "), false);

    const fetchCalls = [];
    const instAdapter = instAdapterMod.createInstanceSettingsAdapter(
      httpClientMod.createSettingsHttpClient({
        request: async (apiPath, options) => {
          fetchCalls.push({ apiPath, body: options?.body });
          return {
            ok: true,
            endpoint: "https://api.deepseek.com/models",
            models: [
              { model: "deepseek-v4-pro", context: 1000000 },
              { model: "deepseek-v4-pro", context: 1000000 },
              { model: "deepseek-v4-flash", context: 1000000 },
            ],
          };
        },
      }),
    );
    const fetched = await instAdapter.fetchInstanceApiModels({
      instanceId: "claude:local",
      url: "https://api.deepseek.com/anthropic",
      key: "sk-ds-key",
      authMode: "auth_token",
    });
    assert.deepEqual(fetchCalls, [
      {
        apiPath: "/api/settings/instance-api",
        body: {
          instanceId: "claude:local",
          operation: "fetchModels",
          url: "https://api.deepseek.com/anthropic",
          key: "sk-ds-key",
          authMode: "auth_token",
        },
      },
    ]);
    assert.equal(fetched.endpoint, "https://api.deepseek.com/models");
    assert.deepEqual(fetched.models, [
      { model: "deepseek-v4-pro", context: 1000000 },
      { model: "deepseek-v4-flash", context: 1000000 },
    ]);
  } finally {
    restoreComboGlobals();
  }
});

/* ---------- 逻辑对齐回归（LPK-settings-perm-01：LP-0755 / LP-0756 / LP-0702 / LP-0665 / LP-0437） ---------- */

test("LP-0755：SettingsPageFooter 透传保存/重读 busyLabel 且后台重读不阻塞保存，PermissionsSection 校验 ownerKey 一致性", async () => {
  // 1) SettingsPageFooter 内置按钮支持 saveAriaLabel / saveBusyAriaLabel / reloadBusyAriaLabel，且 reloading 不强制禁用保存按钮
  const footerHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/shared/SettingRow.tsx", {
    __exports: ["SettingsPageFooter"],
  });
  const renderFooter = props => expandTree(footerHarness.render(footerHarness.mod.SettingsPageFooter, props));
  const reloadingTree = renderFooter({
    status: "尚未保存",
    onReload: () => {},
    reloadAriaLabel: "重新读取实例权限",
    reloadBusyAriaLabel: "正在重新读取",
    reloading: true,
    onSave: () => {},
    saveAriaLabel: "保存权限",
    saveBusyAriaLabel: "正在保存权限",
    saving: false,
    saveDisabled: false,
  });
  const reloadBtn1 = findTreeNodes(reloadingTree, n => n.type === footerHarness.env.Button && collectTreeText(n) === "重新读取")[0];
  const saveBtn1 = findTreeNodes(reloadingTree, n => n.type === footerHarness.env.Button && collectTreeText(n) === "保存")[0];
  assert.equal(reloadBtn1.props["aria-label"], "正在重新读取", "reloading=true 时重读按钮须切为 busyLabel");
  assert.equal(saveBtn1.props["aria-label"], "保存权限", "空闲时保存按钮须具备 aria-label=保存权限");
  assert.equal(saveBtn1.props.disabled, false, "后台重读期间 SettingsPageFooter 不得强制禁用保存按钮");

  const savingTree = renderFooter({
    status: "",
    onReload: () => {},
    onSave: () => {},
    saveAriaLabel: "保存权限",
    saveBusyAriaLabel: "正在保存权限",
    saving: true,
    saveDisabled: true,
  });
  const saveBtn2 = findTreeNodes(savingTree, n => n.type === footerHarness.env.Button && collectTreeText(n) === "保存")[0];
  assert.equal(saveBtn2.props["aria-label"], "正在保存权限", "saving=true 时保存按钮须切为 busyLabel=正在保存权限");

  // 2) PermissionsSection：后台重读不阻塞保存，且 ownerKey（epoch）变更后禁用字段与保存按钮并拒收迟到编辑
  let epoch = "e1";
  let resolveBgRead = null;
  let readCount = 0;
  const baseRes = createCodexPermissionRecordFixture({ path: "/codex/config.toml" });
  const permHarness = await createNodeTsxHarness(
    "apps/elves-workspace/src/pages/settings/agents/PermissionsSection.tsx",
    createPermissionsSectionHarnessGlobals(httpClientMod, permModelMod, instModelMod),
  );
  let subCb = null;
  const props = createCodexPermissionsSectionProps({
    scopeFn: () => "scope-perm",
    epochFn: () => epoch,
    subscribeFn: fn => {
      subCb = fn;
      return () => {};
    },
    hostActions: { rememberInstancePermissionCatalog: () => {}, updateComposer: () => {} },
    configAdapter: {
      peekPermissions: () => null,
      readPermissions: () => {
        readCount += 1;
        if (readCount === 1) return Promise.resolve(baseRes);
        return new Promise(resolve => {
          resolveBgRead = resolve;
        });
      },
      savePermissions: async () => baseRes,
      invalidateInstance: () => {},
    },
  });
  permHarness.render(permHarness.mod.PermissionsSection, props);
  await new Promise(r => setImmediate(r));
  let tree = expandTree(permHarness.render(permHarness.mod.PermissionsSection, props));
  const approvalSelect = findTreeNodes(tree, n => n.type === permHarness.env.Select && n.props.id === "permission-global-approvalPolicy")[0];
  approvalSelect.props.onValueChange("never");
  tree = expandTree(permHarness.render(permHarness.mod.PermissionsSection, props));

  // 触发非 force 后台重读：保存按钮仍须保持可用（不被后台重读阻塞）
  subCb({ instance: true, instanceId: "codex:local" });
  tree = expandTree(permHarness.render(permHarness.mod.PermissionsSection, props));
  assert.equal(readCount, 2, "订阅事件必须触发第 2 次后台重读 readPermissions");
  assert.equal(typeof resolveBgRead, "function", "第 2 次后台重读必须处于在途挂起态");
  const saveDuringBg = findTreeNodes(tree, n => n.type === permHarness.env.Button && collectTreeText(n) === "保存")[0];
  assert.equal(saveDuringBg.props.disabled, false, "非 force 后台重读期间不得禁用保存按钮");
  resolveBgRead(baseRes);
  await new Promise(r => setImmediate(r));

  // ownerKey（epoch）变化后：allowed() 失效，禁用保存按钮和字段选择器，且迟到修改不得写入
  epoch = "e2";
  tree = expandTree(permHarness.render(permHarness.mod.PermissionsSection, props));
  const saveAfterEpoch = findTreeNodes(tree, n => n.type === permHarness.env.Button && collectTreeText(n) === "保存")[0];
  const selectAfterEpoch = findTreeNodes(tree, n => n.type === permHarness.env.Select && n.props.id === "permission-global-approvalPolicy")[0];
  assert.equal(saveAfterEpoch.props.disabled, true, "ownerKey 与已加载记录不一致时必须禁用保存按钮");
  assert.equal(selectAfterEpoch.props.disabled, true, "ownerKey 不一致时必须禁用权限字段控件");
  selectAfterEpoch.props.onValueChange("on-request");
  tree = expandTree(permHarness.render(permHarness.mod.PermissionsSection, props));
  assert.equal(
    findTreeNodes(tree, n => n.type === permHarness.env.Select && n.props.id === "permission-global-approvalPolicy")[0].props.value,
    "never",
    "ownerKey 不一致时迟到选择不得覆写草稿",
  );
  permHarness.unmount();
});

test("LP-0756：权限保存校验授权 scope、ownerKey、backend 非静默兜底与 blocked 自动补读", async () => {
  // 1) configAdapter：parsePermissionsResponse 不静默兜底未知 backend，savePermissions 校验 expectedBackend 并抛准确文案
  let nextResponse = null;
  const cfgHttp = httpClientMod.createSettingsHttpClient({
    request: async () => nextResponse,
  });
  const cfgAdapter = configAdapterMod.createSettingsConfigAdapter(cfgHttp, { getScopeKey: () => "scope-perm-cfg" });

  nextResponse = {
    instanceId: "claude:local",
    backend: "invalid-backend",
    path: "/claude/settings.json",
    revision: "r1",
    settings: { permissionMode: "plan" },
  };
  await assert.rejects(() => cfgAdapter.readPermissions("claude:local"), /实例权限读取结果不匹配，请重新读取。/, "读取权限时未知 backend 不得静默兜底为 codex");

  nextResponse = { instanceId: "claude:local", backend: "codex", path: "/claude/settings.json", revision: "r2", settings: { permissionMode: "plan" } };
  await assert.rejects(
    () =>
      cfgAdapter.savePermissions({
        instanceId: "claude:local",
        expectedRevision: "r1",
        expectedBackend: "claude",
        settings: { permissionMode: "plan" },
      }),
    /保存结果尚未确认，请重新读取实例权限。/,
    "保存回执 backend 与目标实例不符时必须抛出「保存结果尚未确认，请重新读取实例权限。」",
  );

  // 2) PermissionsSection handleSave：4 项保护（scope 切换静默丢弃、ownerKey 变化抛错、backend 错配抛错、blocked 自动补读）
  const mountPermCase = async ({ saveFn, peekFn, readFn, scopeRef, epochRef }) => {
    const remembered = [];
    const sharedPatches = [];
    let composerUpdated = 0;
    const h = await createNodeTsxHarness(
      "apps/elves-workspace/src/pages/settings/agents/PermissionsSection.tsx",
      createPermissionsSectionHarnessGlobals(httpClientMod, permModelMod, instModelMod),
    );
    const baseRes = createCodexPermissionRecordFixture({ path: "/codex/config.toml" });
    const props = createCodexPermissionsSectionProps({
      scopeFn: () => scopeRef.current,
      epochFn: () => epochRef.current,
      hostActions: {
        rememberInstancePermissionCatalog: (...args) => remembered.push({ id: args[0], raw: args[1], options: args[2] }),
        updateComposer: () => {
          composerUpdated += 1;
        },
      },
      configAdapter: {
        peekPermissions: id => (peekFn ? peekFn(id) : null),
        readPermissions: id => (readFn ? readFn(id) : Promise.resolve(baseRes)),
        savePermissions: input => saveFn(input, baseRes),
        invalidateInstance: () => {},
      },
    });
    props.runtimeBridge.sharedSettings.sharedSettingsWritable = () => true;
    props.runtimeBridge.sharedSettings.saveSharedSettings = async patch => {
      sharedPatches.push(patch);
      return {};
    };
    h.render(h.mod.PermissionsSection, props);
    await new Promise(r => setImmediate(r));
    let tree = expandTree(h.render(h.mod.PermissionsSection, props));
    findTreeNodes(tree, n => n.type === h.env.Select && n.props.id === "permission-global-approvalPolicy")[0].props.onValueChange("never");
    tree = expandTree(h.render(h.mod.PermissionsSection, props));
    return {
      h,
      props,
      render: () => expandTree(h.render(h.mod.PermissionsSection, props)),
      clickSave: () => {
        const t = expandTree(h.render(h.mod.PermissionsSection, props));
        const btn = findTreeNodes(t, n => n.type === h.env.Button && collectTreeText(n) === "保存")[0];
        return btn.props.onClick();
      },
      getStats: () => ({ remembered, sharedPatches, composerUpdated }),
    };
  };

  const mountDeferredPermSaveCase = async () => {
    const scopeRef = { current: "scope-1" };
    const epochRef = { current: "e1" };
    let resolveSave = null;
    const c = await mountPermCase({
      scopeRef,
      epochRef,
      saveFn: (_input, base) =>
        new Promise(resolve => {
          resolveSave = () => resolve({ ...base, revision: "r2", settings: { approvalPolicy: "never", sandboxMode: "workspace-write" } });
        }),
    });
    const saveP = c.clickSave();
    return { scopeRef, epochRef, c, saveP, resolveSave: () => resolveSave() };
  };

  // 2a) 授权 scope 切换 -> 静默丢弃，不更新 React 状态、不回调 rememberInstancePermissionCatalog/updateComposer
  {
    const { scopeRef, c, saveP, resolveSave } = await mountDeferredPermSaveCase();
    scopeRef.current = "scope-2";
    resolveSave();
    await saveP;
    const tree = c.render();
    const footer = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
    assert.notEqual(footer.props.status, "已保存至实例全局配置。新会话及后续按实例配置加载的操作使用新设置。", "切授权后不得把旧响应写入当前页面状态");
    assert.equal(c.getStats().composerUpdated, 0, "切授权后不得回调 updateComposer");
    assert.equal(c.getStats().remembered.length, 1, "切授权后不得再次回调 rememberInstancePermissionCatalog（仅有首读 1 次）");
    c.h.unmount();
  }

  // 2b) 同 scope 但 ownerKey（epoch）变化 -> 抛「实例或服务已变化，请重新读取核对权限保存结果。」
  {
    const { epochRef, c, saveP, resolveSave } = await mountDeferredPermSaveCase();
    epochRef.current = "e2";
    resolveSave();
    await saveP;
    const tree = c.render();
    const footer = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
    assert.match(footer.props.status, /实例或服务已变化，请重新读取核对权限保存结果。/, "ownerKey 变化时必须提示核对权限保存结果");
    assert.equal(c.getStats().composerUpdated, 0);
    c.h.unmount();
  }

  // 2c) 保存回执 backend 不匹配 -> 抛「保存结果尚未确认，请重新读取实例权限。」
  {
    const scopeRef = { current: "scope-1" };
    const epochRef = { current: "e1" };
    const c = await mountPermCase({
      scopeRef,
      epochRef,
      saveFn: async (_input, base) => ({ ...base, backend: "claude", revision: "r2", settings: { approvalPolicy: "never", sandboxMode: "workspace-write" } }),
    });
    await c.clickSave();
    const tree = c.render();
    const footer = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsPageFooter"))[0];
    assert.match(footer.props.status, /保存结果尚未确认，请重新读取实例权限。/);
    c.h.unmount();
  }

  // 2d) finally 若 cache blocked 自动补读
  {
    const scopeRef = { current: "scope-1" };
    const epochRef = { current: "e1" };
    let readCalls = 0;
    let blocked = false;
    const baseRes = {
      instanceId: "codex:local",
      backend: "codex",
      readOnly: false,
      revision: "r1",
      path: "/codex/config.toml",
      settings: { approvalPolicy: "on-request", sandboxMode: "workspace-write" },
      raw: {},
    };
    const c = await mountPermCase({
      scopeRef,
      epochRef,
      readFn: async () => {
        readCalls += 1;
        return baseRes;
      },
      peekFn: () => (blocked ? { value: baseRes, fresh: false, blocked: true } : null),
      saveFn: async (_input, base) => {
        blocked = true;
        return { ...base, revision: "r2", settings: { approvalPolicy: "never", sandboxMode: "workspace-write" } };
      },
    });
    assert.equal(readCalls, 1);
    await c.clickSave();
    await new Promise(r => setImmediate(r));
    assert.equal(readCalls, 2, "保存结束时若缓存仍处于 blocked 必须自动触发补读");
    // 用户要求：保存默认权限仅刷新目录缓存，不清空已选择的 newChat.<id>.permissionMode 记忆，也不传 resetNewChatChoice。
    assert.deepEqual(c.getStats().sharedPatches, [], "保存默认权限不得调用 saveSharedSettings 清空 newChat 权限记忆");
    assert.equal(c.getStats().remembered.length, 4, "首读 + 保存 + blocked 补读缓存与回包均须刷新权限目录缓存");
    assert.equal(
      c.getStats().remembered.every(item => item.options === undefined),
      true,
      "所有 rememberInstancePermissionCatalog 调用均不得携带 resetNewChatChoice 重置参数",
    );
    c.h.unmount();
  }
});

test("LP-0702：Antigravity onboardingRequired 确认弹窗切换实例竞态、外部已登录守卫与取消 reconcileFor 结算（搬自 12-instances-ui-components.case.mjs:1001）", async () => {
  const restoreLp0702Globals = saveGlobalProps("window", "document");
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };
  try {
    const toasts = [];
    const authHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx", {
      __exports: ["useInstanceAuthController", "InstanceAuthDialogs", "InstanceIdentityRow", "DEFAULT_LOGIN_OP"],
      maskAccountEmail,
      toSettingsApiError: httpClientMod.toSettingsApiError,
      showToast: (msg, opts) => toasts.push({ msg, opts }),
    });

    const makeAuthDriver = ({ loginInstance, initialSelectedId = "antigravity:wsl", initialRecord }) => {
      let selectedId = initialSelectedId;
      let record = initialRecord;
      let flushCount = 0;
      const statusMsgs = [];
      const Host = () => {
        const auth = authHarness.mod.useInstanceAuthController({
          active: true,
          suspended: false,
          selectedId,
          selectedLabel: selectedId === "antigravity:wsl" ? "WSL wsl-elves-us" : "Codex",
          record,
          busyFlags: { loading: false, detecting: false, saving: false, resettingMemories: false },
          canOpenDesktopApi: true,
          scope: "scope-agy",
          instanceAdapter: { loginInstance, logoutInstance: async () => ({ ok: true }) },
          runtimeBridge: { hostActions: { invalidateModelCatalog: async () => {} } },
          onRecordChange: next => {
            record = next;
          },
          onStatusMessage: msg => statusMsgs.push(msg),
          onResetEmailReveal: () => {},
          onRequestRefresh: () => {},
          onFlushExternalRefresh: () => {
            flushCount += 1;
          },
        });
        return {
          type: Symbol.for("elves.test.AuthHost"),
          props: {
            auth,
            children: [
              authHarness.mod.InstanceIdentityRow({
                backend: record?.backend,
                connection: record?.connection,
                loginOp: auth.currentLoginOp,
                canOpenDesktopApi: true,
                canOperateIdentity: true,
                emailRevealed: false,
                onToggleEmailRevealed: () => {},
                onOpenApiSettings: () => {},
                onStartLogin: () => void auth.startLogin(selectedId, false),
                onStartLogout: () => {},
              }),
              authHarness.mod.InstanceAuthDialogs(auth.dialogProps),
            ],
          },
        };
      };
      const render = () => expandTree(authHarness.render(Host, {}));
      return {
        render,
        setSelectedId: next => {
          selectedId = next;
        },
        setRecord: next => {
          record = next;
        },
        getFlushCount: () => flushCount,
        unmount: () => authHarness.unmount(),
      };
    };

    const unauthRecord = {
      instanceId: "antigravity:wsl",
      backend: "antigravity",
      connection: { mode: "account", authenticated: false, canLogin: true, canLogout: false, canConfigureApi: false },
    };

    // 1) 取消弹窗：确认中禁用登录按钮；弹窗文案准确；取消后不再请求且调用 reconcileFor + flushExternalRefresh
    {
      const loginCalls = [];
      const drv = makeAuthDriver({
        initialRecord: unauthRecord,
        loginInstance: async (id, opts) => {
          loginCalls.push({ id, opts });
          return {
            ok: true,
            launched: false,
            onboardingRequired: true,
            instanceLabel: "WSL wsl-elves-us",
            command: "wsl.exe -d wsl-elves-us -u elves-test -- agy",
          };
        },
      });
      let tree = await triggerOnboardingDialog(drv, authHarness, findTreeNodes);
      const loginBtnDuring = findTreeNodes(tree, n => n.type === authHarness.env.Button && n.props.id === "settings-general-login-entry")[0];
      assert.equal(loginBtnDuring.props.disabled, true, "引导确认弹窗打开期间登录按钮应保持禁用");
      const dialog = findTreeNodes(tree, n => n.type === authHarness.env.ConfirmDialog && n.props.title === "需要先完成 Antigravity 首次引导")[0];
      assert.equal(dialog.props.open, true);
      assert.match(dialog.props.description, /WSL wsl-elves-us/);
      assert.equal(dialog.props.confirmLabel, "打开终端完成登录与引导");
      assert.equal(dialog.props.cancelLabel, "取消");
      assert.equal(dialog.props.tone, "info");

      // 模拟弹窗打开期间外部已变为已登录且后台正在补邮箱 -> 取消后 reconcileFor 应跃迁为 hydrating_email 而不是直接清成 idle
      drv.setRecord({
        instanceId: "antigravity:wsl",
        backend: "antigravity",
        connection: { mode: "account", authenticated: true, plan: "Pro", email: null, emailProbing: true, canLogin: false, canLogout: true },
      });
      tree = drv.render();
      const dialogBeforeCancel = findTreeNodes(tree, n => n.type === authHarness.env.ConfirmDialog && n.props.title === "需要先完成 Antigravity 首次引导")[0];
      dialogBeforeCancel.props.onCancel();
      tree = drv.render();
      const hostAfterCancel = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.AuthHost"))[0];
      assert.equal(loginCalls.length, 1, "取消弹窗后不得发起第二次登录启动请求");
      assert.equal(hostAfterCancel.props.auth.currentLoginOp.phase, "hydrating_email", "取消后必须调用 reconcileFor 恢复真实连接态");
      assert.equal(drv.getFlushCount(), 1);
      drv.unmount();
    }

    // 2) 弹窗打开期间外部已登录 -> 即使点击「打开终端完成登录与引导」也不得二次拉起终端（同旧用例 12-instances-ui-components.case.mjs:1100-1129）
    {
      const loginCalls = [];
      const drv = makeAuthDriver({
        initialRecord: unauthRecord,
        loginInstance: async (id, opts) => {
          loginCalls.push({ id, opts });
          return { ok: true, launched: false, onboardingRequired: true, instanceLabel: "WSL wsl-elves-us", command: "agy" };
        },
      });
      await triggerOnboardingDialog(drv, authHarness, findTreeNodes);
      drv.setRecord({
        instanceId: "antigravity:wsl",
        backend: "antigravity",
        connection: { mode: "account", authenticated: true, canLogin: false, email: "done@example.com", plan: "Pro" },
      });
      const tree = drv.render();
      const dialog = findTreeNodes(tree, n => n.type === authHarness.env.ConfirmDialog && n.props.title === "需要先完成 Antigravity 首次引导")[0];
      dialog.props.onConfirm();
      await new Promise(r => setImmediate(r));
      assert.equal(loginCalls.length, 1, "弹窗期间外部已登录时点击确认不得再二次拉起终端");
      assert.equal(drv.getFlushCount(), 1);
      drv.unmount();
    }

    // 3) 请求返回 onboardingRequired=true 前用户切换选中实例 -> 不弹出旧实例确认窗且将原实例重置为 idle
    {
      let releaseLogin = null;
      const drv = makeAuthDriver({
        initialRecord: unauthRecord,
        loginInstance: () =>
          new Promise(resolve => {
            releaseLogin = () => resolve({ ok: true, launched: false, onboardingRequired: true, instanceLabel: "WSL wsl-elves-us", command: "agy" });
          }),
      });
      let tree = drv.render();
      findTreeNodes(tree, n => n.type === authHarness.env.Button && n.props.id === "settings-general-login-entry")[0].props.onClick();
      drv.setSelectedId("codex:local");
      drv.render();
      releaseLogin();
      await new Promise(r => setImmediate(r));
      tree = drv.render();
      const host = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.AuthHost"))[0];
      const dialog = findTreeNodes(tree, n => n.type === authHarness.env.ConfirmDialog && n.props.title === "需要先完成 Antigravity 首次引导")[0];
      assert.equal(dialog.props.open, false, "切走选中实例后不得弹出旧实例的 onboarding 确认弹窗");
      assert.equal(host.props.auth.loginOps["antigravity:wsl"], undefined, "切走后原实例须重置为 idle");
      drv.unmount();
    }

    // 4) 正常确认引导：以 confirmOnboarding=true 发起第二次登录请求并进入 waiting 态
    {
      const loginCalls = [];
      const drv = makeAuthDriver({
        initialRecord: unauthRecord,
        loginInstance: async (id, opts) => {
          loginCalls.push({ id, opts });
          if (!opts?.confirmOnboarding) {
            return { ok: true, launched: false, onboardingRequired: true, instanceLabel: "WSL wsl-elves-us", command: "agy" };
          }
          return { ok: true, launched: true, onboarding: true, command: "agy", message: "已在终端启动 agy，请依次完成登录与首次引导。" };
        },
      });
      let tree = await triggerOnboardingDialog(drv, authHarness, findTreeNodes);
      findTreeNodes(tree, n => n.type === authHarness.env.ConfirmDialog && n.props.title === "需要先完成 Antigravity 首次引导")[0].props.onConfirm();
      await new Promise(r => setImmediate(r));
      tree = drv.render();
      assert.equal(loginCalls.length, 2);
      assert.equal(loginCalls[0].opts?.confirmOnboarding, false);
      assert.equal(loginCalls[1].opts?.confirmOnboarding, true);
      assert.ok(collectTreeText(tree).includes("已在终端启动 agy，完成登录与引导后将自动刷新，也可点击重新读取。"));
      drv.unmount();
    }
  } finally {
    restoreLp0702Globals();
  }
});

test("LP-0665：readEnvironments 携带 displayPrefs 时并发 force=true 仍须排队并按 owner 抛 AbortError，关闭实例同步收敛 sessionFilter", async () => {
  // 1) instanceAdapter.readEnvironments：传 displayPrefs 时并发 force=true 仍须等待普通在途结束并检查 owner
  let epoch = "ep-a";
  let releaseFirst = null;
  let calls = 0;
  const http = httpClientMod.createSettingsHttpClient({
    request: async () => {
      calls += 1;
      if (calls === 1) {
        return new Promise(resolve => {
          releaseFirst = () =>
            resolve({
              environments: [{ id: "local" }],
              instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
            });
        });
      }
      return {
        environments: [{ id: "local" }],
        instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
      };
    },
  });
  const adapter = instAdapterMod.createInstanceSettingsAdapter(http, { getScope: () => "scope-env", getEpoch: () => epoch });
  const prefs = { sessionInstances: { "codex:local": true } };
  const p1 = adapter.readEnvironments(false, undefined, prefs);
  const p2 = adapter.readEnvironments(true, undefined, prefs);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls, 1, "携带 displayPrefs 时同 owner 已有普通在途探测，force=true 必须先等待而非并发覆盖");
  epoch = "ep-b";
  releaseFirst();
  await p1.catch(() => {});
  await assert.rejects(
    p2,
    err => err?.name === "AbortError" && err?.message === "实例检测已失效",
    "等待结束后 owner 已变更必须抛 AbortError('实例检测已失效')",
  );

  // 2) InstancesSection.toggleDisplay：关闭实例时同步剔除 sessionFilter 中已关闭实例（全部关闭收敛为 'all'）
  const savedPatches = [];
  let sidebarRenders = 0;
  let composerUpdates = 0;
  let currentFilter = ["codex:local", "claude:wsl"];
  const instHarness = await createNodeTsxHarness(
    "apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx",
    createInstancesSectionHarnessGlobals(httpClientMod, instAdapterMod, {
      useInstanceCatalogSync: params => {
        if (!params.refs.instancesRef.current.length) {
          const list = [
            { id: "codex:local", name: "Codex", label: "Codex", backend: "codex", installed: true, ready: true, displayed: true },
            { id: "claude:wsl", name: "Claude", label: "Claude", backend: "claude", installed: true, ready: true, displayed: true },
          ];
          params.refs.instancesRef.current = list;
          params.setInstances(list);
        }
        return async () => {};
      },
    }),
  );

  const makeProps = () => ({
    runtimeBridge: {
      platform: { isConnected: () => true, readOnly: () => false, authorizationScope: () => "scope-inst", capabilities: {} },
      sharedSettings: {
        getSnapshot: () => ({
          revision: 3,
          epoch: "e1",
          settings: { sessionInstances: { "codex:local": true, "claude:wsl": true }, sessionFilter: currentFilter },
        }),
        subscribe: () => () => {},
        sharedSettingsWritable: () => true,
        saveSharedSettings: async patch => {
          savedPatches.push(patch);
        },
      },
      hostActions: {
        renderSidebar: () => {
          sidebarRenders += 1;
        },
        updateComposer: () => {
          composerUpdates += 1;
        },
        syncInstanceCatalog: async () => null,
        copyText: async () => true,
      },
    },
    adapters: {
      instance: {
        getInstanceSettingsIdentity: id => id,
        peekInstanceSettings: () => null,
        readInstanceSettings: async () => ({ instanceId: "codex:local", backend: "codex", revision: "r1", preferenceRevision: "p1", settings: {} }),
      },
    },
    selectedInstanceId: "codex:local",
  });

  let tree = expandTree(instHarness.render(instHarness.mod.InstancesSection, makeProps()));
  tree = expandTree(instHarness.render(instHarness.mod.InstancesSection, makeProps()));
  const header = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.InstanceHeaderCard"))[0];
  // 2a) sessionFilter 包含两个实例，关闭 codex:local 后收敛为 ["claude:wsl"]
  await header.props.onToggleDisplay(false);
  assert.deepEqual(savedPatches[0].sessionInstances, { "codex:local": false, "claude:wsl": true });
  assert.deepEqual(savedPatches[0].sessionFilter, ["claude:wsl"], "关闭实例时须同步剔除 sessionFilter 中已关闭的实例");
  assert.equal(sidebarRenders, 1);
  assert.equal(composerUpdates, 1);

  // 2b) sessionFilter 仅含 codex:local，关闭后收敛为 "all"
  currentFilter = ["codex:local"];
  tree = expandTree(instHarness.render(instHarness.mod.InstancesSection, makeProps()));
  await findTreeNodes(tree, n => n.type === Symbol.for("elves.test.InstanceHeaderCard"))[0].props.onToggleDisplay(false);
  assert.equal(savedPatches[1].sessionFilter, "all", "被筛选的唯一实例关闭后 sessionFilter 必须收敛为 all");
  instHarness.unmount();
});

test("LP-0437：设置侧栏悬停/聚焦预读校验 sharedSettings scope 一致性，且 naming 分支并行预读已配置命名实例模型目录", async () => {
  const calls = [];
  let authScope = "scope-nav-1";
  let sharedScope = "other-scope";
  let namingInstanceId = "codex:local";
  let envInstances = [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true, error: undefined }];

  const settingsHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/SettingsPage.tsx", createSettingsPageHarnessGlobals(navMod));

  const bridge = {
    platform: {
      isAndroidContainer: false,
      isConnected: () => true,
      readOnly: () => false,
      authorizationScope: () => authScope,
      capabilities: { conversationNamingMessages: true, unifiedMcp: true, unifiedSkills: true },
    },
    sharedSettings: {
      getSnapshot: () => ({ scope: sharedScope, epoch: "e1", settings: { conversationNaming: { instanceId: namingInstanceId } } }),
      subscribe: () => () => {},
    },
    hostActions: {},
  };
  const adapters = {
    instance: {
      readInstanceSettings: async () => ({}),
      peekEnvironments: () => ({ environments: [], types: [], instances: envInstances }),
    },
    config: {
      readPermissions: async id => {
        calls.push({ type: "permissions", id });
        return {};
      },
      readInstructions: async id => {
        calls.push({ type: "instructions", id });
        return {};
      },
      handleSharedSettingsChange: () => {},
    },
    extension: {
      preloadMcpMatrix: async () => {
        calls.push({ type: "mcp" });
      },
      preloadSkillsMatrix: async () => {
        calls.push({ type: "skills" });
      },
    },
    shared: {
      readConversationNamingDefaults: async (_sig, opts) => {
        calls.push({ type: "naming-info", opts });
        return {};
      },
      readInstanceModels: async input => {
        calls.push({ type: "naming-models", input });
        return { data: [], catalogComplete: true, raw: {} };
      },
    },
  };

  const renderPage = () => expandTree(settingsHarness.render(settingsHarness.mod.SettingsPage, { initialPage: "general", runtimeBridge: bridge, adapters }));
  let tree = renderPage();
  const nav = findTreeNodes(tree, n => n.type === Symbol.for("elves.test.SettingsNavSidebar"))[0];

  // 1) sharedSettings scope 与授权 scope 不一致 -> 全部悬停/聚焦预读均不触发
  nav.props.onPreloadPage("permissions");
  nav.props.onPreloadPage("naming");
  nav.props.onPreloadPage("mcp");
  assert.equal(calls.length, 0, "sharedSettings scope 与当前授权 scope 不一致时不得触发预读");

  // 2) scope 一致且命名实例就绪 -> naming 同时并行预读 naming-info 与 naming-models
  sharedScope = "scope-nav-1";
  nav.props.onPreloadPage("naming");
  assert.deepEqual(calls, [
    { type: "naming-info", opts: { background: true } },
    { type: "naming-models", input: { instanceId: "codex:local", backend: "codex", includeAvailable: true, background: true } },
  ]);

  // 3) 命名实例未就绪（ready=false）-> 仅预读 naming-info，不预读 naming-models
  calls.length = 0;
  envInstances = [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: false }];
  nav.props.onPreloadPage("naming");
  assert.deepEqual(calls, [{ type: "naming-info", opts: { background: true } }]);

  settingsHarness.unmount();
});

/* ---------- LPK-catalog-select-01：目录、斜杠菜单、Select/PopoverMenu、Tooltip 与 Claude 回顾行为回归 ---------- */

function createDeferredBox() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settleMacro = () => new Promise(resolve => setImmediate(resolve));

function createCatalogTestController({ nowBox, callJson, skillStore, isOnline, isInstanceEnabled, promotePriority, resolveProjectCwd, authEpochBox } = {}) {
  const liveStore = threadLiveStoreMod.createThreadLiveStore();
  let reqSeq = 0;
  const transport = {
    requestJson: async (url, body, opts) => callJson(url, body, opts),
    createIdempotencyKey: () => `idem-${++reqSeq}`,
    getAuthEpoch: () => authEpochBox?.value ?? 1,
  };
  const controller = catalogCtrlMod.createComposerCatalogController({
    transport,
    threadLiveStore: liveStore,
    now: () => nowBox.value,
    skillStore,
    isOnline,
    isInstanceEnabled,
    promotePriority,
    resolveProjectCwd,
  });
  return { controller, liveStore };
}

function createMemorySkillStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  const writes = [];
  return {
    data,
    writes,
    get: async (owner, key) => data.get(`${owner}|${key}`) ?? null,
    set: async (owner, key, value) => {
      writes.push([owner, key, value]);
      data.set(`${owner}|${key}`, value);
    },
    delete: async (owner, key) => {
      data.delete(`${owner}|${key}`);
    },
  };
}

// 搬自 04-permissions-composer-theme.case.mjs:2632,2653,2675,2699,3074
test("LP-0169：Claude 回顾状态机按实例/授权隔离与未知结果锁定，及编辑区权限保存 permissionRevision 单调递增守卫", async () => {
  const extraCardsMod = await getExtraCardsMod();
  assert.equal(typeof extraCardsMod.createClaudeRecapController, "function", "ExtraSettingsCards 须导出 createClaudeRecapController");

  // 1) 确认回执后才变更开关状态，等待期间禁用防连点并保持原值
  const requests = [];
  const saveGate = createDeferredBox();
  let scope = "auth-a";
  let readOnly = false;
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", ready: true },
    { id: "claude-a", backend: "claude", label: "Claude A", ready: true },
    { id: "claude-b", backend: "claude", label: "Claude B", ready: true },
  ];
  const makeRecap = (id, enabled = true, revision = "r1") => ({ instanceId: id, backend: "claude", enabled, revision, readOnly: false });
  const ctrl = extraCardsMod.createClaudeRecapController({
    api: async (url, body) => {
      assert.equal(url, "/api/settings/claude-recap");
      requests.push(JSON.parse(JSON.stringify(body)));
      return body.operation === "save" ? saveGate.promise : makeRecap(body.instanceId);
    },
    getInstances: () => instances,
    loadInstances: async () => ({ instances }),
    readOnly: () => readOnly,
    authorizationScope: () => scope,
  });
  await ctrl.show("claude-b");
  assert.equal(ctrl.getState().checked, true);
  assert.equal(ctrl.getState().disabled, false);
  const saving = ctrl.toggle(false);
  assert.equal(ctrl.getState().disabled, true);
  assert.equal(ctrl.getState().checked, true, "等待保存期间须保持最后确认的原生状态");
  assert.deepEqual(requests, [{ instanceId: "claude-b" }, { instanceId: "claude-b", operation: "save", enabled: false, expectedRevision: "r1" }]);
  saveGate.resolve(makeRecap("claude-b", false, "r2"));
  await saving;
  assert.equal(ctrl.getState().checked, false);
  assert.equal(ctrl.getState().disabled, false);
  assert.match(ctrl.getState().statusText, /已关闭/);

  // 2) 读取按实例与授权隔离，迟到回包不能覆盖另一实例或已销毁控制器
  const lateA = createDeferredBox();
  const isoCtrl = extraCardsMod.createClaudeRecapController({
    api: async (_url, body) => (body.instanceId === "claude-a" ? lateA.promise : makeRecap("claude-b", false)),
    getInstances: () => instances,
    loadInstances: async () => ({ instances }),
    readOnly: () => false,
    authorizationScope: () => scope,
  });
  const pendingA = isoCtrl.show("claude-a");
  await Promise.resolve();
  await isoCtrl.show("claude-b");
  lateA.resolve(makeRecap("claude-a", true));
  await pendingA;
  assert.equal(isoCtrl.getState().checked, false, "迟到 claude-a 回包不得覆盖当前 claude-b");
  isoCtrl.dispose();
  await isoCtrl.toggle(true);
  assert.equal(isoCtrl.getState().disabled, true);

  // 3) 保存结果未知时禁止重复写入，重新读取后恢复；只读访问禁用
  let saves = 0;
  const lockCtrl = extraCardsMod.createClaudeRecapController({
    api: async (_url, body) => {
      if (body.operation === "save") {
        saves += 1;
        throw new Error("结果未知");
      }
      return makeRecap(body.instanceId, false, "r2");
    },
    getInstances: () => instances,
    loadInstances: async () => ({ instances }),
    readOnly: () => readOnly,
    authorizationScope: () => scope,
  });
  await lockCtrl.show("claude-a");
  await lockCtrl.toggle(true);
  assert.equal(lockCtrl.getState().checked, false);
  assert.equal(lockCtrl.getState().disabled, true);
  assert.match(lockCtrl.getState().statusText, /重新读取核对/);
  await lockCtrl.toggle(true);
  assert.equal(saves, 1, "保存结果未知锁定期间不得重复写入");
  await lockCtrl.show();
  assert.equal(lockCtrl.getState().disabled, false, "重新读取后解锁");
  readOnly = true;
  await lockCtrl.toggle(true);
  assert.equal(saves, 1, "只读访问禁止保存");
  assert.equal(lockCtrl.getState().disabled, true);

  // 4) 读取失败、实例不可用或无 Claude 实例时保持未知（indeterminate=true），绝不冒用 Codex
  readOnly = false;
  let failReads = 0;
  const failInstances = [...instances];
  const failCtrl = extraCardsMod.createClaudeRecapController({
    api: async () => {
      failReads += 1;
      throw new Error("配置格式无效");
    },
    getInstances: () => failInstances,
    loadInstances: async () => ({ instances: failInstances }),
    readOnly: () => false,
    authorizationScope: () => scope,
  });
  await failCtrl.show("claude-a");
  assert.equal(failCtrl.getState().disabled, true);
  assert.equal(failCtrl.getState().indeterminate, true);
  assert.match(failCtrl.getState().statusText, /配置格式无效/);
  failInstances.splice(1);
  await failCtrl.show();
  assert.equal(failReads, 1);
  assert.match(failCtrl.getState().statusText, /所选 Claude 实例暂不可用/);
  const noClaudeCtrl = extraCardsMod.createClaudeRecapController({
    api: async () => {
      throw new Error("不应读取 Codex 配置");
    },
    getInstances: () => [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }],
    loadInstances: async () => ({ instances: [{ id: "codex:local", backend: "codex", label: "Codex", ready: true }] }),
    readOnly: () => false,
    authorizationScope: () => scope,
  });
  await noClaudeCtrl.show("codex:local");
  assert.match(noClaudeCtrl.getState().statusText, /尚未检测到 Claude/);

  // 5) 编辑区权限保存：permissionRevision 单调递增守卫，迟到低版本绝不覆写高版本选择
  const nowBox = { value: 10_000 };
  const revQueue = [
    { threadId: "thread-a", instanceId: "codex:local", permissionMode: "full-access", permissionRevision: 3 },
    { threadId: "thread-a", instanceId: "codex:local", permissionMode: "read-only", permissionRevision: 1 },
  ];
  const { controller, liveStore } = createCatalogTestController({
    nowBox,
    callJson: async () => ({ state: "completed", result: revQueue.shift() }),
  });
  await controller.setThreadPermissionMode("thread-a", "codex:local", "full-access");
  assert.equal(liveStore.getState().byThreadId["thread-a"]?.thread?.permissionMode, "full-access");
  assert.equal(liveStore.getState().byThreadId["thread-a"]?.thread?.permissionRevision, 3);
  await controller.setThreadPermissionMode("thread-a", "codex:local", "read-only");
  assert.equal(
    liveStore.getState().byThreadId["thread-a"]?.thread?.permissionMode,
    "full-access",
    "迟到旧版本 permissionRevision=1 不得覆写 permissionRevision=3",
  );
  assert.equal(liveStore.getState().byThreadId["thread-a"]?.thread?.permissionRevision, 3);
});

// 搬自 04-permissions-composer-theme.case.mjs:3253-3296
test("LP-0170：Select 与 PopoverMenu 强制搜索支持空目录自定义输入提交，关闭搜索清隐藏查询并恢复焦点", async () => {
  const [selectMod, popoverMenuMod] = await Promise.all([getSelectMod(), getPopoverMenuMod()]);
  assert.equal(typeof selectMod.resolveSelectFilteredOptions, "function", "Select 须导出 resolveSelectFilteredOptions");
  assert.equal(typeof popoverMenuMod.resolvePopoverMenuFilteredItems, "function", "PopoverMenu 须导出 resolvePopoverMenuFilteredItems");

  // 1) Select 空目录 + searchMode="on" + selectCustomOption -> 生成并允许提交 custom-model
  const emptyFiltered = selectMod.resolveSelectFilteredOptions({
    options: [],
    appliedQuery: "custom-model",
    searchLabelOnly: false,
    selectCustomOption: q => (q ? { value: q, label: q } : null),
  });
  assert.deepEqual(
    emptyFiltered.filteredRegularOptions.map(o => o.value),
    ["custom-model"],
    "空目录在显示搜索模式下应返回 selectCustomOption 构造的自定义选项",
  );
  // 已有同名项时不重复追加
  const deduped = selectMod.resolveSelectFilteredOptions({
    options: [{ value: "custom-model", label: "custom-model" }],
    appliedQuery: "custom-model",
    searchLabelOnly: false,
    selectCustomOption: q => (q ? { value: q, label: q } : null),
  });
  assert.equal(deduped.filteredRegularOptions.length, 1, "已存在同 value 选项时不得重复追加自定义项");

  // 2) PopoverMenu 空目录 + selectCustomOption -> 生成自定义菜单项
  const menuItems = popoverMenuMod.resolvePopoverMenuFilteredItems({
    items: [],
    appliedQuery: "custom-model",
    searchLabelOnly: false,
    selectCustomOption: q => (q ? { id: q, label: q } : null),
  });
  assert.deepEqual(
    menuItems.map(i => i.id),
    ["custom-model"],
  );

  // 3) 校验 Select / PopoverMenu 源码在 searchMode 切回 "off" 时恢复焦点到选项并拦截旧 input 节点迟到事件
  const selectSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Select.tsx"), "utf8");
  const popoverSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/PopoverMenu.tsx"), "utf8");
  assert.match(selectSrc, /selectCustomOption/, "Select.tsx 须支持 selectCustomOption 属性");
  assert.match(selectSrc, /restoreFocus|searchFocusRemoved/, "Select.tsx 切回 searchMode=off 时须恢复选项焦点");
  assert.match(popoverSrc, /selectCustomOption/, "PopoverMenu.tsx 须支持 selectCustomOption 属性");
  assert.match(popoverSrc, /restoreFocus|searchFocusRemoved/, "PopoverMenu.tsx 切回 searchMode=off 时须恢复选项焦点");
});

// 搬自 10-workspace-metrics-prosemirror.case.mjs:1682,4569,4646,4714,4769,4788
test("LP-0210：固定 Tooltip 不被其他悬停抢占、Slash 菜单错误态保底栏与查词重置滚动、Skill 目录隔离与指数退避", async () => {
  const [tooltipMod, autocompleteMod] = await Promise.all([getTooltipMod(), getAutocompleteMod()]);
  // 1) Tooltip 固定态防其他悬停抢占
  assert.equal(typeof tooltipMod.canOpenHoverTooltip, "function", "Tooltip 须导出 canOpenHoverTooltip 守卫");
  assert.equal(typeof tooltipMod.registerPinnedTooltipId, "function", "Tooltip 须导出 registerPinnedTooltipId");
  const releasePin = tooltipMod.registerPinnedTooltipId("pin-compaction-1");
  try {
    assert.equal(tooltipMod.canOpenHoverTooltip("other-hover-tip"), false, "固定详情展开期间经过其他提示不得抢占打开");
    assert.equal(tooltipMod.canOpenHoverTooltip("pin-compaction-1"), true, "同一固定详情自身仍可保持可见");
  } finally {
    releasePin();
  }
  assert.equal(tooltipMod.canOpenHoverTooltip("other-hover-tip"), true, "固定详情关闭后恢复其他悬停提示");

  // 2) Slash 菜单：Skill 读取失败且有底部命令时仍展示顶部错误态并不隐藏底部命令
  assert.equal(typeof autocompleteMod.resolveSlashMenuDisplayState, "function", "ComposerAutocompleteMenu 须导出 resolveSlashMenuDisplayState");
  const errWithFooter = autocompleteMod.resolveSlashMenuDisplayState({
    isSlash: true,
    slashErrorMessage: "Skill 暂不可用",
    loadingSkills: false,
    skillCount: 0,
    commandCount: 3,
  });
  assert.equal(errWithFooter.phase, "error");
  assert.equal(errWithFooter.showTopError, true, "有底部命令时 Skill 读取失败仍须展示顶部错误提示");
  assert.equal(errWithFooter.showFooter, true, "Skill 读取失败不得隐藏底部命令");

  // 2b) 第二轮回归（LP-0210）：核对生产链路 useWorkspaceRootAux -> useWorkspaceAuxStore -> ConversationDockStage -> PromptComposerControls -> ComposerAutocompleteMenu 传递 slashErrorMessage
  const { readFileSync } = await import("node:fs");
  const auxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"), "utf8");
  const dockSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ConversationDockStage.tsx"), "utf8");
  const ctrlSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx"), "utf8");
  assert.match(
    auxSrc,
    /useWorkspaceAuxStore\.getState\(\)\.setSkills\(\{[\s\S]*?errorMessage:/,
    "useWorkspaceRootAux.loadSkills 失败时必须经 useWorkspaceAuxStore.setSkills 写入 errorMessage，不得静默吞错",
  );
  assert.match(
    dockSrc,
    /slashErrorMessage:\s*useMainAux\s*\?\s*skillsState\.errorMessage\s*:\s*props\.slashErrorMessage/,
    "ConversationDockStage 必须将主会话 skillsState.errorMessage 透传为 slashErrorMessage",
  );
  assert.match(ctrlSrc, /slashErrorMessage:\s*props\.slashErrorMessage/, "PromptComposerControls 必须向 ComposerAutocompleteMenu 透传 slashErrorMessage");

  // 3) Claude Skill 目录按同实例同目录共用缓存、与 Codex 隔离、无项目刷新保持同键，连续失败 [60..1800]s 指数退避
  const nowBox = { value: 1_000_000 };
  const calls = [];
  let shouldFail = false;
  let nextSkills = [{ name: "review", path: "claude-skill:review", command: "review", backend: "claude" }];
  const { controller } = createCatalogTestController({
    nowBox,
    callJson: async (url, body) => {
      assert.equal(url, "/api/read/skills");
      calls.push(body);
      if (shouldFail) throw new Error("thread/read failed");
      return { backend: body.backend, data: nextSkills, cwd: body.projectId ? "E:\\repo\\demo" : "" };
    },
    resolveProjectCwd: projectId => (projectId === "p1" ? "E:\\repo\\demo" : ""),
  });

  // 同实例同项目：不同会话共享同一缓存键，第二次不发网络请求
  const s1 = await controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", projectId: "p1" });
  assert.equal(calls.length, 1);
  assert.deepEqual(
    s1.skills.map(s => s.name),
    ["review"],
  );
  const s2 = await controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", threadId: "t-other", cwd: "e:/repo/demo/" });
  assert.equal(calls.length, 1, "同实例同归一化目录应复用 Skill 缓存");
  assert.equal(s2.scopeKey, s1.scopeKey);

  // 与 Codex 缓存键隔离
  const codexKey = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "codex", instanceId: "codex:local", cwd: "e:/repo/demo" });
  assert.notEqual(codexKey, s1.scopeKey, "Claude 与 Codex 缓存键必须隔离");

  // Claude 无项目刷新保持同一缓存键
  const pl1 = await controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test" });
  nextSkills = [{ name: "simplify", path: "claude-skill:simplify", command: "simplify", backend: "claude" }];
  const pl2 = await controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", forceReload: true });
  assert.equal(pl2.scopeKey, pl1.scopeKey, "Claude 无项目刷新须保持同一缓存键");
  assert.equal(pl2.skills[0].name, "simplify");

  // 连续失败指数退避 [60, 120, 240, 480, 960, 1800]s 且 1800s 封顶，显式读取绕过退避并成功后归零
  shouldFail = true;
  const delays = [];
  for (let i = 0; i < 6; i += 1) {
    const t0 = nowBox.value;
    await assert.rejects(
      () => controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", projectId: "p1", forceReload: true }),
      /thread\/read failed/,
    );
    delays.push(Math.round((controller.getSkillRetryAt(s1.scopeKey) - t0) / 1000));
  }
  assert.deepEqual(delays, [60, 120, 240, 480, 960, 1800]);
  const tCap = nowBox.value;
  await assert.rejects(() => controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", projectId: "p1", forceReload: true }));
  assert.equal(Math.round((controller.getSkillRetryAt(s1.scopeKey) - tCap) / 1000), 1800, "封顶后不再增长");

  // 显式读取绕过退避并成功后归零
  shouldFail = false;
  nextSkills = [{ name: "review", path: "claude-skill:review", command: "review", backend: "claude" }];
  const beforeExplicit = calls.length;
  await controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", projectId: "p1", forceReload: true });
  assert.equal(calls.length, beforeExplicit + 1, "显式读取不受退避限制");
  assert.equal(controller.getSkillRetryAt(s1.scopeKey), 0, "成功后须归零退避");
  shouldFail = true;
  const tReset = nowBox.value;
  await assert.rejects(() => controller.loadSkills({ backend: "claude", instanceId: "claude:wsl:test", projectId: "p1", forceReload: true }));
  assert.equal(Math.round((controller.getSkillRetryAt(s1.scopeKey) - tReset) / 1000), 60, "成功后再次失败重新从 60s 开始");
});

// 搬自 17-history-edit-handoff.case.mjs:3763,3982-4069
test("LP-0217：冷启动命中新鲜 Skill 磁盘缓存通知已打开菜单，光标跨两处相同 /open 跳转重置索引及异步错误守卫", async () => {
  // 1) 冷启动读盘命中新鲜缓存：不发远端请求，并通知 subscribeSkillCatalog 监听者
  const nowBox = { value: 5_000_000 };
  const cwdKey = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "codex", instanceId: "codex:local", cwd: "/repo/app" });
  const store = createMemorySkillStore({
    [`auth-1|${cwdKey}`]: {
      data: [{ name: "open-item", path: "/s/open-item" }],
      loadedAt: nowBox.value - 10_000,
      epoch: "",
      backend: "codex",
      cwd: "/repo/app",
    },
  });
  let netCalls = 0;
  const { controller } = createCatalogTestController({
    nowBox,
    authEpochBox: { value: "auth-1" },
    skillStore: store,
    callJson: async () => {
      netCalls += 1;
      throw new Error("新鲜缓存命中时不应发远端请求");
    },
  });
  assert.equal(typeof controller.subscribeSkillCatalog, "function", "composerCatalogController 须导出 subscribeSkillCatalog");
  const notified = [];
  controller.subscribeSkillCatalog(event => notified.push(event));
  const snap = await controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t1", cwd: "/repo/app" });
  assert.equal(netCalls, 0, "新鲜本地缓存命中不得发起远端请求");
  assert.deepEqual(
    snap.skills.map(s => s.name),
    ["open-item"],
  );
  assert.equal(notified.length, 1, "冷启动读到新鲜 Skill 缓存后必须通知已打开的斜杠菜单");
  assert.equal(notified[0].scopeKey, cwdKey);

  // 2) 光标在两处相同 /open 之间跳转（start 改变）重置高亮索引为 0
  const autocompleteMod = await getAutocompleteMod();
  assert.equal(typeof autocompleteMod.buildAutocompleteQuerySegmentKey, "function", "ComposerAutocompleteMenu 须导出 buildAutocompleteQuerySegmentKey");
  const seg1 = autocompleteMod.buildAutocompleteQuerySegmentKey({ trigger: "/", query: "open", raw: "/open", start: 0, end: 5 });
  const seg2 = autocompleteMod.buildAutocompleteQuerySegmentKey({ trigger: "/", query: "open", raw: "/open", start: 6, end: 11 });
  assert.notEqual(seg1, seg2, "正文中两处相同 /open 起点不同，查询区段键必须不同以触发索引归零");

  // 3) 异步 Skill 失败回调守卫（valid / ownerChanged / epochChanged / becameUsable）
  assert.equal(typeof autocompleteMod.shouldAcceptAsyncSkillError, "function", "ComposerAutocompleteMenu 须导出 shouldAcceptAsyncSkillError");
  assert.equal(
    autocompleteMod.shouldAcceptAsyncSkillError({ startOwner: "a", currentOwner: "a", startEpoch: 1, currentEpoch: 1, catalogUsableNow: false }),
    true,
  );
  assert.equal(
    autocompleteMod.shouldAcceptAsyncSkillError({ startOwner: "a", currentOwner: "b", startEpoch: 1, currentEpoch: 1, catalogUsableNow: false }),
    false,
  );
  assert.equal(
    autocompleteMod.shouldAcceptAsyncSkillError({ startOwner: "a", currentOwner: "a", startEpoch: 1, currentEpoch: 2, catalogUsableNow: false }),
    false,
  );
  assert.equal(
    autocompleteMod.shouldAcceptAsyncSkillError({ startOwner: "a", currentOwner: "a", startEpoch: 1, currentEpoch: 1, catalogUsableNow: true }),
    false,
  );
  // fix4 G1-C：useWorkspaceRuntime 必须向 createConversationRuntimeBundle 注入持久化 skillStore
  const runtimeSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts"), "utf8");
  assert.match(runtimeSrc, /composer:\s*\{[\s\S]*?\bskillStore\b/, "useWorkspaceRuntime 必须向 composer 注入真实 skillStore 以持久化 Skill 目录至 IDB");
});

// 搬自 19-scroll-install-focus-catalog.case.mjs:4569,4644,4672,4719,4742,4793,4816,4916,4927,4976
test("LP-0219：Skill 持久化缓存 SWR、盘符归一化、projectless 别名、旧 context 校验、离线续热、侧边隔离、冷加载保底栏与多实例保护", async () => {
  const nowBox = { value: 10_000_000 };
  const store = createMemorySkillStore();
  let online = true;
  const netReqs = [];
  const { controller } = createCatalogTestController({
    nowBox,
    authEpochBox: { value: "auth-1" },
    skillStore: store,
    isOnline: () => online,
    callJson: async (_url, body) => {
      const gate = createDeferredBox();
      netReqs.push({ body, gate });
      return gate.promise;
    },
  });

  // 1) Windows 盘符大小写与斜杠归一化同键
  const kWin1 = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "codex", instanceId: "codex:local", cwd: "C:\\Work\\Proj\\" });
  const kWin2 = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "codex", instanceId: "codex:local", cwd: "c:/work/proj" });
  assert.equal(kWin1, kWin2, "Windows 盘符与分隔符须归一化为同一缓存键");

  // 2) 首次读取落盘，55 分钟后过期命中旧缓存并在后台静默更新，刷新在途保留旧目录
  const p1 = controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t1", cwd: "C:\\Work\\Proj" });
  await settleMacro();
  assert.equal(netReqs.length, 1);
  netReqs[0].gate.resolve({ data: [{ name: "v1", path: "/s/v1" }], cwd: "C:\\Work\\Proj" });
  const r1 = await p1;
  assert.equal(r1.skills[0].name, "v1");

  // 56 分钟后触发 SWR：立即返回旧目录 v1，后台发起刷新，新结果 v2 到达后替换
  nowBox.value += 56 * 60 * 1000;
  const rStale = await controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t1", cwd: "c:/work/proj" });
  assert.equal(rStale.skills[0].name, "v1", "55 分钟后 SWR 应立即返回可用旧目录");
  await settleMacro();
  assert.equal(netReqs.length, 2, "SWR 应在后台触发静默刷新");
  netReqs[1].gate.resolve({ data: [{ name: "v2", path: "/s/v2" }], cwd: "C:\\Work\\Proj" });
  await settleMacro();
  const rFresh = await controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t1", cwd: "c:/work/proj" });
  assert.equal(rFresh.skills[0].name, "v2", "后台刷新完成后须替换为新目录");

  // 3) 旧 context: 键持久化缓存仅在目录匹配时可复用
  const mismatchKey = "context:codex:codex:local:thread:t-old";
  store.data.set(`auth-1|${mismatchKey}`, {
    data: [{ name: "wrong-dir-skill", path: "/s/wrong" }],
    loadedAt: nowBox.value - 1000,
    epoch: "",
    backend: "codex",
    cwd: "D:\\Other\\Repo",
  });
  const okMatch = catalogCtrlMod.isCachedSkillRecordValidForCwd(store.data.get(`auth-1|${mismatchKey}`), "C:\\Work\\Proj");
  assert.equal(okMatch, false, "旧 context 键记录目录与目标目录不匹配时禁止复用");
  assert.equal(catalogCtrlMod.isCachedSkillRecordValidForCwd(store.data.get(`auth-1|${mismatchKey}`), "d:/other/repo"), true);

  // 4) 多实例 Claude 未知归属（threadMeta 无 instanceId 且存在多个启用 Claude 实例）不猜测默认实例
  const ambiguous = catalogCtrlMod.resolveWorkspaceSkillsLoadParams({
    authenticated: true,
    creating: false,
    selectedThreadId: "t-claude-unknown",
    selectedProjectId: null,
    activeBackend: "claude",
    activeInstanceId: "claude:local",
    capabilities: { claudeSessions: true },
    threadMeta: { id: "t-claude-unknown" },
    enabledClaudeInstanceCount: 2,
  });
  assert.equal(ambiguous, null, "多实例 Claude 未知会话归属时不得猜测默认实例");

  // 5) 冷加载时即使底部有命令仍显示「正在读取 Skill…」，有 Skill 缓存时零加载占位
  const autocompleteMod = await getAutocompleteMod();
  const coldWithFooter = autocompleteMod.resolveSlashMenuDisplayState({
    isSlash: true,
    slashErrorMessage: "",
    loadingSkills: true,
    skillCount: 0,
    commandCount: 3,
  });
  assert.equal(coldWithFooter.phase, "loading");
  assert.equal(coldWithFooter.showColdLoading, true, "冷加载有底部命令时仍须展示顶部「正在读取 Skill…」");
  assert.equal(coldWithFooter.showFooter, true);
  const warmWithSkills = autocompleteMod.resolveSlashMenuDisplayState({
    isSlash: true,
    slashErrorMessage: "",
    loadingSkills: true,
    skillCount: 2,
    commandCount: 3,
  });
  assert.equal(warmWithSkills.showColdLoading, false, "已有 Skill 缓存时静默更新不得显示加载占位");
  // fix4 G1-C：composerCatalogController 的 skillStore owner 须优先读取 transport.getAuthScope() 并支持 resolveThreadCwd 回退侧栏目录
  const catalogSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts"), "utf8");
  assert.match(catalogSrc, /getAuthScope/, "composerCatalogController.authOwnerKey 须优先读取 transport.getAuthScope() 对齐 readCache 授权域");
  assert.match(catalogSrc, /resolveThreadCwd/, "composerCatalogController 须支持 resolveThreadCwd 以在切会话首帧命中盘符归一化缓存");
});

// 搬自 19-scroll-install-focus-catalog.case.mjs:5019,5033,5081,5131,5190,5251,5270,5326,5373,5402,5457
test("LP-0220：前景提权、纯 Claude 失效代次落盘、慢盘防覆写、多键退避、侧边共享与强刷继承、AGY forkProbed 守卫与错误态方向键", async () => {
  const nowBox = { value: 20_000_000 };
  const store = createMemorySkillStore();
  const promoted = [];
  const netCalls = [];
  const enabledInstances = new Set(["claude:a", "codex:local"]);
  const { controller } = createCatalogTestController({
    nowBox,
    authEpochBox: { value: "auth-1" },
    skillStore: store,
    isInstanceEnabled: id => enabledInstances.has(id),
    promotePriority: (req, priority) => promoted.push({ req, priority }),
    callJson: async (_url, body, opts) => {
      const gate = createDeferredBox();
      netCalls.push({ body, opts, gate });
      return gate.promise;
    },
  });

  // 1) 后台预热在途时前景调用复用请求并提权至 foreground
  const bg = controller.loadSkills({ backend: "claude", instanceId: "claude:a", projectId: "p1", cwd: "/repo/a", background: true });
  await settleMacro();
  assert.equal(netCalls.length, 1);
  assert.equal(netCalls[0].opts.resourcePriority, "background");
  const fg = controller.loadSkills({ backend: "claude", instanceId: "claude:a", projectId: "p1", cwd: "/repo/a", background: false });
  await settleMacro();
  assert.equal(netCalls.length, 1, "前景打开斜杠菜单应复用在途后台预热");
  assert.equal(promoted.length, 1, "前景复用后台预热须触发 promotePriority");
  assert.equal(promoted[0].priority, "foreground");
  netCalls[0].gate.resolve({ backend: "claude", data: [{ name: "s1", path: "claude-skill:s1", command: "s1", backend: "claude" }], cwd: "/repo/a" });
  const [bgRes, fgRes] = await Promise.all([bg, fg]);
  assert.equal(bgRes.skills[0].name, "s1");
  assert.equal(fgRes.skills[0].name, "s1");

  // 2) 纯 Claude 失效代次落盘 -> 再次读取先展示旧值并后台强刷
  await controller.invalidateSkillCatalog();
  const afterInv = await controller.loadSkills({ backend: "claude", instanceId: "claude:a", projectId: "p1", cwd: "/repo/a" });
  assert.equal(afterInv.skills[0].name, "s1", "失效代次后先展示旧值不闪烁");
  await settleMacro();
  assert.equal(netCalls.length, 2, "失效代次后须后台强刷");
  netCalls[1].gate.resolve({ backend: "claude", data: [{ name: "s2", path: "claude-skill:s2", command: "s2", backend: "claude" }], cwd: "/repo/a" });
  await settleMacro();

  // 3) 侧边与主面板共享在途请求：主面板切项目不误 abort 侧边请求，强刷替换继承 paneScope 并经 replacedBy 返回新目录
  const sideReq = controller.loadSkills({
    backend: "codex",
    instanceId: "codex:local",
    threadId: "t-side",
    cwd: "/repo/shared",
    paneScope: true,
    background: true,
  });
  await settleMacro();
  const sideIdx = netCalls.length - 1;
  controller.abortStaleMainSkillRequests(["other-key"]);
  assert.equal(netCalls[sideIdx].opts.signal?.aborted, false, "主面板切项目不得误中止侧边共享请求");
  const forceReq = controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t-main", cwd: "/repo/shared", forceReload: true });
  await settleMacro();
  const forceIdx = netCalls.length - 1;
  assert.equal(netCalls[sideIdx].opts.signal?.aborted, true, "同键强刷应中止旧请求");
  controller.abortStaleMainSkillRequests(["other-key"]);
  assert.equal(netCalls[forceIdx].opts.signal?.aborted, false, "主面板强刷继承侧边 paneScope 标记后，切走不得误中止替代请求");
  netCalls[forceIdx].gate.resolve({ data: [{ name: "fresh-shared", path: "/s/fresh-shared" }], cwd: "/repo/shared" });
  const [sideOut, forceOut] = await Promise.all([sideReq, forceReq]);
  assert.equal(sideOut.skills[0].name, "fresh-shared", "旧请求等待方须经 replacedBy 链拿到新目录");
  assert.equal(forceOut.skills[0].name, "fresh-shared");

  // 4) 停用的 Antigravity 不探测；启用后旧缓存缺 fork 后台补齐；旧服务端返回仍缺 fork 标 forkProbed=true 停止反复强刷
  const agyKey = catalogCtrlMod.resolveSkillCatalogCacheKey({ backend: "antigravity", instanceId: "agy:1", cwd: "/repo/agy" });
  store.data.set(`auth-1|${agyKey}`, {
    data: [{ name: "wf", path: "antigravity-skill:wf", command: "wf", backend: "antigravity" }],
    loadedAt: nowBox.value - 1000,
    epoch: "",
    backend: "antigravity",
    cwd: "/repo/agy",
    nativeCapabilities: {},
  });
  const countBeforeDisabledAgy = netCalls.length;
  const agyDisabled = await controller.loadSkills({ backend: "antigravity", instanceId: "agy:1", projectId: "p-agy", cwd: "/repo/agy" });
  assert.equal(agyDisabled.skills[0].name, "wf");
  await settleMacro();
  assert.equal(netCalls.length, countBeforeDisabledAgy, "停用的 Antigravity 实例不得触发探测");

  enabledInstances.add("agy:1");
  await controller.loadSkills({ backend: "antigravity", instanceId: "agy:1", projectId: "p-agy", cwd: "/repo/agy" });
  await settleMacro();
  assert.equal(netCalls.length, countBeforeDisabledAgy + 1, "启用后缺布尔 fork 的旧缓存应触发一次后台补齐强刷");
  // 旧服务端成功返回但仍缺 fork 字段 -> 记录 forkProbed=true，下一次不再反复强刷
  netCalls.at(-1).gate.resolve({
    backend: "antigravity",
    data: [{ name: "wf", path: "antigravity-skill:wf", command: "wf", backend: "antigravity" }],
    cwd: "/repo/agy",
    nativeCapabilities: {},
  });
  await settleMacro();
  const countAfterProbe = netCalls.length;
  await controller.loadSkills({ backend: "antigravity", instanceId: "agy:1", projectId: "p-agy", cwd: "/repo/agy" });
  await settleMacro();
  assert.equal(netCalls.length, countAfterProbe, "旧服务端缺 fork 时标记 forkProbed=true 后不得反复强刷");

  // fix4 G1-C：/api/read/skills 失败记录退避时同步落盘退避元数据到 skillStore
  const failStore = createMemorySkillStore();
  const failCtrl = catalogCtrlMod.createComposerCatalogController({
    transport: {
      getAuthScope: () => "scope-fail-220",
      getAuthEpoch: () => 1,
      randomId: () => "r-fail",
      requestJson: async () => {
        throw new Error("模拟 500");
      },
    },
    skillStore: failStore,
    now: () => nowBox.value,
    isOnline: () => true,
  });
  await assert.rejects(() => failCtrl.loadSkills({ backend: "codex", threadId: "t-fail", cwd: "E:\\repo", interactive: true }));
  const backoffKeys = [...failStore.data.keys()].filter(k => k.includes("__meta__:backoff:"));
  assert.ok(backoffKeys.length > 0, "Skill 拉取失败记录退避时须向 skillStore 持久化退避元数据");
  failCtrl.dispose();
});

// 搬自 20-theme-session-isolation-mobile.case.mjs:938-949
test("LP-0221：目录资源内存缓存防慢盘回滚、驱逐代次拦截迟到读盘、停用/断线防 0ms 刷新与 clearCaches 清理读视图", async () => {
  const nowBox = { value: 30_000_000 };
  const slowDiskGate = createDeferredBox();
  const netGate = createDeferredBox();
  let diskReads = 0;
  const store = {
    get: async () => {
      diskReads += 1;
      return slowDiskGate.promise;
    },
    set: async () => {},
  };
  let online = true;
  const { controller } = createCatalogTestController({
    nowBox,
    authEpochBox: { value: "auth-1" },
    skillStore: store,
    isOnline: () => online,
    callJson: async () => netGate.promise,
  });

  // 1) 慢盘读回较旧 loadedAt 不覆写更新的网络结果
  const pSlow = controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t-race", cwd: "/repo/race" });
  await Promise.resolve();
  assert.equal(diskReads, 1);
  // 同时发起强刷拿到最新网络结果（loadedAt = 30_000_500）
  nowBox.value = 30_000_500;
  const pNet = controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t-race", cwd: "/repo/race", forceReload: true });
  netGate.resolve({ data: [{ name: "newer-net", path: "/s/newer-net" }], cwd: "/repo/race" });
  const netSnap = await pNet;
  assert.equal(netSnap.skills[0].name, "newer-net");
  // 此时慢盘才返回较旧快照（loadedAt = 29_999_000）
  slowDiskGate.resolve({ data: [{ name: "older-disk", path: "/s/older-disk" }], loadedAt: 29_999_000, epoch: "", backend: "codex", cwd: "/repo/race" });
  await pSlow;
  const finalSnap = await controller.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t-race", cwd: "/repo/race" });
  assert.equal(finalSnap.skills[0].name, "newer-net", "慢盘读回较旧 loadedAt 绝不得覆写更新的网络目录");

  // 2) clearCaches 清理读视图并递增驱逐代次，之后不再命中旧内存快照
  controller.clearCaches();
  assert.equal(controller.peekCachedSkillCatalog(netSnap.scopeKey), null, "clearCaches 必须清空 Skill 读视图");

  // 3) 断线态不发起新的远端探测
  online = false;
  let offlineNetCalls = 0;
  const { controller: offlineCtrl } = createCatalogTestController({
    nowBox,
    authEpochBox: { value: "auth-1" },
    isOnline: () => false,
    callJson: async () => {
      offlineNetCalls += 1;
      return { data: [] };
    },
  });
  const offSnap = await offlineCtrl.loadSkills({ backend: "codex", instanceId: "codex:local", threadId: "t-off", cwd: "/repo/off", background: true });
  assert.equal(offlineNetCalls, 0, "断线态后台刷新不得触发远端请求循环");
  assert.deepEqual(offSnap.skills, []);
});

// 对应 C7-0066 & C7-0078 规范回归
test("LP-0369：Tooltip 侧边 6px 定位与固定防抢占、Slash 菜单冷加载/错误态顶部展示且底部命令不收缩", async () => {
  const [tooltipMod, autocompleteMod] = await Promise.all([getTooltipMod(), getAutocompleteMod()]);
  assert.equal(tooltipMod.HOVER_POPUP_DELAY_MS, 300);
  const pt = tooltipMod.resolveSideTooltipPoint(
    { pointerType: "mouse", clientX: 204, clientY: 226 },
    { closest: sel => (sel.includes(".conversation-pane--side") ? {} : null) },
  );
  assert.deepEqual(pt, { x: 204, y: 226 }, "非统计侧边鼠标悬停须返回鼠标点供上方 6px 定位");

  const loadingState = autocompleteMod.resolveSlashMenuDisplayState({
    isSlash: true,
    slashErrorMessage: "",
    loadingSkills: true,
    skillCount: 0,
    commandCount: 2,
  });
  assert.equal(loadingState.showColdLoading, true);
  assert.equal(loadingState.showFooter, true);

  const errorState = autocompleteMod.resolveSlashMenuDisplayState({
    isSlash: true,
    slashErrorMessage: "读取失败",
    loadingSkills: false,
    skillCount: 0,
    commandCount: 2,
  });
  assert.equal(errorState.showTopError, true);
  assert.equal(errorState.showFooter, true);

  // 同查询保留 scrollTop，改查词归零
  const listEl = { scrollTop: 80 };
  const footerEl = { scrollTop: 120 };
  autocompleteMod.syncAutocompleteMenuScroll({ queryChanged: false, activeChanged: false, listEl, footerEl, prevListScrollTop: 80, prevFooterScrollTop: 120 });
  assert.equal(listEl.scrollTop, 80);
  assert.equal(footerEl.scrollTop, 120);
  autocompleteMod.syncAutocompleteMenuScroll({ queryChanged: true, activeChanged: false, listEl, footerEl, prevListScrollTop: 80, prevFooterScrollTop: 120 });
  assert.equal(listEl.scrollTop, 0);
  assert.equal(footerEl.scrollTop, 0);
});

test("[LP-0071] 实例设置连续勾选显示模型串行保存、切只读打断后重读并拦截跨端更高 instanceRevision 冲突（搬自 11-compaction-fork-scheduled.case.mjs:5370）", async () => {
  const pickerHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/ModelVisibilityPicker.tsx", {
    __exports: ["useModelVisibilityQueue"],
  });
  const useModelVisibilityQueue = params => pickerHarness.render(pickerHarness.mod.useModelVisibilityQueue, params);
  const sharedListeners = new Set();
  const pendingSaves = [];
  let readOnlyFlag = false;
  let serverHidden = ["m2"];
  let serverPrefRev = 1;
  let serverInstRev = 1;
  const makeSnap = () => ({
    instanceId: "codex:local",
    backend: "codex",
    revision: "rev-1",
    preferenceRevision: `pref-${serverPrefRev}`,
    instanceRevision: serverInstRev,
    settingsEpoch: "ep-1",
    readOnly: readOnlyFlag,
    models: [
      { id: "m1", model: "m1", displayName: "Model One", hiddenByInstance: serverHidden.includes("m1") },
      { id: "m2", model: "m2", displayName: "Model Two", hiddenByInstance: serverHidden.includes("m2") },
      { id: "m3", model: "m3", displayName: "Model Three", hiddenByInstance: serverHidden.includes("m3") },
    ],
    settings: { todo: true, memories: false, multiAgent: true, goals: false, ultraReasoningEnabled: false, hiddenModelIds: [...serverHidden] },
  });

  let readCalls = 0;
  const http = httpClientMod.createSettingsHttpClient({
    request: async (url, reqOpts = {}) => {
      const payload = reqOpts.body ?? {};
      if (url === "/api/settings/instance" && (!payload.operation || payload.operation === "read")) {
        readCalls += 1;
        return makeSnap();
      }
      if (url === "/api/settings/instance" && payload.operation === "save") {
        return await new Promise((resolve, reject) => {
          pendingSaves.push({ payload, resolve, reject });
        });
      }
      return { instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }] };
    },
  });
  const instanceAdapter = instAdapterMod.createInstanceSettingsAdapter(http, {
    getScope: () => "scope-vis",
    getEpoch: () => "ep-1",
    getReadOnly: () => readOnlyFlag,
  });

  const ModelVisibilityPickerSym = Symbol.for("elves.test.VisPickerLP0071");
  const ExtraSettingsSym = Symbol.for("elves.test.ExtraSettingsLP0071");
  let externalRefreshRefExposed = null;
  let triggerRefreshExposed = null;
  const instHarness = await createNodeTsxHarness(
    "apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx",
    createInstancesSectionHarnessGlobals(httpClientMod, instAdapterMod, {
      ExtraSettingsCards: ExtraSettingsSym,
      fetchSortedEnvironments: async () => [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
      useInstanceCatalogSync: params => {
        externalRefreshRefExposed = params.refs.externalRefreshRef;
        triggerRefreshExposed = params.triggerRefresh;
        if (!params.refs.instancesRef.current.length) {
          const list = [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }];
          params.refs.instancesRef.current = list;
          params.setInstances(list);
          params.triggerRefresh("codex:local");
        }
        return async () => {};
      },
      ModelVisibilityPicker: ModelVisibilityPickerSym,
      useModelVisibilityQueue,
    }),
  );

  const makeProps = () => ({
    active: true,
    runtimeBridge: {
      platform: { isConnected: () => true, readOnly: () => readOnlyFlag, authorizationScope: () => "scope-vis", capabilities: {} },
      sharedSettings: {
        getSnapshot: () => ({ revision: 1, epoch: "ep-1", settings: {} }),
        subscribe: fn => {
          sharedListeners.add(fn);
          return () => sharedListeners.delete(fn);
        },
        sharedSettingsWritable: () => !readOnlyFlag,
        saveSharedSettings: async () => {},
      },
      hostActions: { renderSidebar: () => {}, updateComposer: () => {}, syncInstanceCatalog: async () => null, copyText: async () => true },
    },
    adapters: { instance: instanceAdapter },
    selectedInstanceId: "codex:local",
  });

  const flush = async () => {
    await new Promise(r => setTimeout(r, 10));
    return expandTree(instHarness.render(instHarness.mod.InstancesSection, makeProps()));
  };
  let tree = await flush();
  tree = await flush();

  const getPicker = t => findTreeNodes(t, n => n.type === ModelVisibilityPickerSym)[0];
  const getExtra = t => findTreeNodes(t, n => n.type === ExtraSettingsSym)[0];
  const confirmSave = async (hidden, rev) => {
    serverHidden = hidden;
    serverPrefRev = rev;
    serverInstRev = rev;
    const req = pendingSaves.shift();
    if (readOnlyFlag) req.reject(new Error("只读访问不可保存"));
    else req.resolve(makeSnap());
    tree = await flush();
  };

  // 1) 首次勾选立即发出保存，其他控件禁用但多选触发器保持可用
  getPicker(tree).props.onChangeHiddenModelIds(["m2", "m1"]);
  tree = await flush();
  assert.equal(pendingSaves.length, 1, "首次勾选应立即发出保存请求");
  assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1"] });
  assert.equal(pendingSaves[0].payload.expectedPreferenceRevision, "pref-1");
  assert.equal(instanceAdapter.peekInstanceSettings("codex:local", "general", { id: "codex:local", backend: "codex", installed: true })?.blocked, true);
  assert.equal(getExtra(tree).props.canWrite, false, "保存期间其他控件仍应保持禁用");
  assert.equal(getPicker(tree).props.disabled, false, "本次显示模型保存期间多选触发器不能因自身缓存失效被禁用");

  // 2) 保存飞行中二次勾选合并排队，不并发请求
  getPicker(tree).props.onChangeHiddenModelIds(["m2", "m1", "m3"]);
  tree = await flush();
  assert.equal(pendingSaves.length, 1, "保存飞行中第二次勾选不能并发重复请求");
  assert.deepEqual(getPicker(tree).props.hiddenModelIds, ["m2", "m1", "m3"]);

  // 3) 首条保存回执带新 preferenceRevision=pref-2，自动串行发出第二次保存
  await confirmSave(["m2", "m1"], 2);
  assert.equal(pendingSaves.length, 1, "第一次保存完成后应自动用新版本发出排队中的第二次保存");
  assert.deepEqual(pendingSaves[0].payload.settings, { hiddenModelIds: ["m2", "m1", "m3"] });
  assert.equal(pendingSaves[0].payload.expectedPreferenceRevision, "pref-2");
  assert.equal(getPicker(tree).props.disabled, false);

  // 4) 第二条完成，其他控件恢复可用
  await confirmSave(["m2", "m1", "m3"], 3);
  assert.equal(pendingSaves.length, 0);
  assert.equal(getPicker(tree).props.disabled, false);
  assert.equal(getExtra(tree).props.canWrite, true);

  // 5) 切只读时即使处于保存飞行中也立即禁用触发器；只读打断保存后保持禁用直至恢复可写重新读取
  getPicker(tree).props.onChangeHiddenModelIds(["m2", "m3"]);
  tree = await flush();
  assert.equal(pendingSaves.length, 1);
  readOnlyFlag = true;
  for (const fn of sharedListeners) fn({ instance: false });
  tree = await flush();
  assert.equal(getPicker(tree).props.disabled, true, "只读切换后必须立即禁用多选触发器");
  await confirmSave(["m2", "m3"], 4);
  assert.equal(getPicker(tree).props.disabled, true, "只读打断保存后须保持禁用直至重新读取核对");

  // 6) 恢复可写并重读后：连续勾选两项期间收到他端更高 instanceRevision=10 -> 首条回执(rev=5)不得继续发出旧排队保存覆盖他端
  readOnlyFlag = false;
  triggerRefreshExposed("codex:local", { force: true });
  tree = await flush();
  assert.equal(getPicker(tree).props.disabled, false);
  getPicker(tree).props.onChangeHiddenModelIds(["m3"]);
  tree = await flush();
  assert.equal(pendingSaves.length, 1);
  getPicker(tree).props.onChangeHiddenModelIds([]);
  tree = await flush();
  assert.equal(pendingSaves.length, 1);
  const readsBeforeConflict = readCalls;
  for (const fn of sharedListeners) fn({ instance: true, instanceId: "codex:local", epoch: "ep-1", instanceRevision: 10 });
  if (externalRefreshRefExposed) externalRefreshRefExposed.current = true;
  await confirmSave(["m3"], 5);
  assert.equal(pendingSaves.length, 0, "发现他端更晚变更（instanceRevision=10 > 5）时不能继续发出旧的排队保存覆盖他端配置");
  assert.ok(readCalls > readsBeforeConflict, "拦截跨端冲突后须触发重读对齐他端最新配置");
  instHarness.unmount();
});

/* ==================== LPK-catalog-appear-p1-01：LP-0213 & LP-0257 ==================== */

test("LP-0213：Antigravity 原生目标能力按会话和项目隔离、设置事件同步原生能力与常规设置会话缓存数（搬自 13-context-menu-live-store.case.mjs:2676,2911,3901）", async () => {
  // 1) C2-1043：antigravityCommandSupported("goal") 严格按当前会话/项目工作区 skillCatalogs 隔离，不从跨项目共享 modelCache 泄漏，且 modelCatalogCacheVersion >= 8
  assert.equal(typeof catalogCtrlMod.resolveAntigravityCommandSupported, "function", "composerCatalogController 必须导出 resolveAntigravityCommandSupported");
  assert.ok(catalogCtrlMod.modelCatalogCacheVersion >= 8, "AGY 动态能力变更后须递增 modelCatalogCacheVersion 清理旧硬编码缓存");

  let skillGoalA = true;
  const liveStore = threadLiveStoreMod.createThreadLiveStore();
  liveStore.getState().ingestThreadMeta("antigravity-1", {
    id: "antigravity-1",
    backend: "antigravity",
    instanceId: "antigravity:local",
    cwd: "E:/repo-a",
    capabilities: { goalComposer: false },
  });
  liveStore.getState().ingestThreadMeta("antigravity-2", {
    id: "antigravity-2",
    backend: "antigravity",
    instanceId: "antigravity:local",
    cwd: "E:/repo-unprobed",
    capabilities: { goalComposer: true },
  });
  const controller = catalogCtrlMod.createComposerCatalogController({
    transport: {
      getAuthEpoch: () => 1,
      requestJson: async (endpoint, body) => {
        if (endpoint === "/api/read/models") {
          return {
            ok: true,
            catalogComplete: true,
            defaultModel: "gemini-4-neon",
            defaultReasoningEffort: "high",
            nativeCapabilities: { goal: true },
            data: [{ id: "gemini-4-neon", model: "gemini-4-neon", displayName: "Gemini 4 Neon" }],
          };
        }
        if (endpoint === "/api/read/skills") {
          if (body.threadId === "antigravity-1") {
            return { backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/repo-a", data: [], nativeCapabilities: { goal: skillGoalA } };
          }
          if (body.projectId === "proj-a") {
            return { backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/repo-a", data: [], nativeCapabilities: { goal: true } };
          }
          if (body.projectId === "proj-b") {
            return { backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/repo-b", data: [], nativeCapabilities: { goal: false } };
          }
        }
        return { ok: true, data: [] };
      },
    },
    threadLiveStore: liveStore,
    resolveProjectCwd: projectId => ({ "proj-a": "E:/repo-a", "proj-b": "E:/repo-b", "proj-unprobed": "E:/repo-c" })[projectId],
  });
  await controller.loadModels({ backend: "antigravity", instanceId: "antigravity:local" });
  await controller.loadSkills({ backend: "antigravity", instanceId: "antigravity:local", threadId: "antigravity-1", forceReload: true });
  await controller.loadSkills({ backend: "antigravity", instanceId: "antigravity:local", projectId: "proj-a", forceReload: true });
  await controller.loadSkills({ backend: "antigravity", instanceId: "antigravity:local", projectId: "proj-b", forceReload: true });

  const thread1 = { id: "antigravity-1", backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/repo-a", capabilities: { goalComposer: false } };
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: false, threadId: "antigravity-1", thread: thread1, instanceId: "antigravity:local" }),
    true,
    "会话未明确探测时沿用当前会话作用域 skillCatalogs 能力",
  );
  thread1.nativeCapabilities = { goal: false };
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: false, threadId: "antigravity-1", thread: thread1, instanceId: "antigravity:local" }),
    false,
    "当前会话工作区已确认不支持时，不得被目录能力覆盖",
  );
  thread1.nativeCapabilities = { goal: null };
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: false, threadId: "antigravity-1", thread: thread1, instanceId: "antigravity:local" }),
    true,
    "当前会话能力为 null（尚未探测）时允许回退当前会话工作区目录",
  );
  skillGoalA = false;
  await controller.loadSkills({ backend: "antigravity", instanceId: "antigravity:local", threadId: "antigravity-1", forceReload: true });
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: false, threadId: "antigravity-1", thread: thread1, instanceId: "antigravity:local" }),
    false,
    "工作区目录明确不支持时不得借共享 modelDefaults 或旧能力开放",
  );
  assert.equal(
    controller.antigravityCommandSupported("goal", {
      creating: false,
      threadId: "antigravity-2",
      thread: { id: "antigravity-2", backend: "antigravity", instanceId: "antigravity:local", cwd: "E:/repo-unprobed", capabilities: { goalComposer: true } },
      instanceId: "antigravity:local",
    }),
    true,
    "无工作区目录记录时可回退当前会话 capabilities",
  );
  assert.equal(
    controller.antigravityCommandSupported("goal", {
      creating: false,
      threadId: "antigravity-side",
      thread: { id: "antigravity-side", backend: "antigravity", instanceId: "antigravity:local", ephemeral: true, capabilities: { goalComposer: true } },
      instanceId: "antigravity:local",
    }),
    false,
    "临时侧边禁用原生目标模式，不得借工作区目录误判开放",
  );
  skillGoalA = true;
  await controller.loadSkills({ backend: "antigravity", instanceId: "antigravity:local", projectId: "proj-a", forceReload: true });
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: true, instanceId: "antigravity:local", projectId: "proj-a", cwd: "E:/repo-a" }),
    true,
    "新建会话命中项目 A 的工作区目录时开放",
  );
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: true, instanceId: "antigravity:local", projectId: "proj-b", cwd: "E:/repo-b" }),
    false,
    "切到项目 B 不得被项目 A 或共享 modelDefaults 污染",
  );
  assert.equal(
    controller.antigravityCommandSupported("goal", { creating: true, instanceId: "antigravity:local", projectId: "proj-unprobed", cwd: "E:/repo-c" }),
    false,
    "未探测项目即使 modelDefaults.nativeCapabilities.goal=true 也必须保持关闭",
  );
  controller.dispose();

  // 2) C2-1046：thread/settings/updated 同步更新 store.thread.nativeCapabilities.goal
  const eventsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/eventsBridge.ts");
  const { createReceiptStore, createSidebarStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/index.ts");
  const eventLive = threadLiveStoreMod.createThreadLiveStore();
  eventLive.getState().ingestThreadMeta("antigravity:t-cap-1", { id: "antigravity:t-cap-1", nativeCapabilities: { goal: false } });
  const evBridge = eventsBridgeMod.createWorkspaceEventsBridge({
    threadLiveStore: eventLive,
    receiptStore: createReceiptStore(),
    sidebarStore: createSidebarStore(),
  });
  evBridge.receive({ method: "thread/settings/updated", params: { threadId: "antigravity:t-cap-1", nativeCapabilities: { goal: true } } });
  assert.equal(
    eventLive.getState().byThreadId["antigravity:t-cap-1"]?.thread?.nativeCapabilities?.goal,
    true,
    "eventsBridge 须同步 thread/settings/updated 中的 nativeCapabilities.goal",
  );

  // 3) C2-1052：常规设置「会话缓存数」默认 4、1～20 钳位、非法值回退 4、本端持久化且恢复默认外观不重置
  const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
  const restoreCacheLimitStorage = saveGlobalProps("localStorage");
  const disk = new Map();
  globalThis.localStorage = {
    getItem: k => (disk.has(k) ? disk.get(k) : null),
    setItem: (k, v) => disk.set(k, String(v)),
    removeItem: k => disk.delete(k),
  };
  try {
    assert.equal(themeMod.liveThreadCacheDefault, 4);
    assert.equal(themeMod.liveThreadCacheMin, 1);
    assert.equal(themeMod.liveThreadCacheMax, 20);
    assert.equal(themeMod.defaultAppearance().liveThreadCacheLimit, 4);
    assert.equal(themeMod.readAppearance().liveThreadCacheLimit, 4, "无本地记录时默认保留 4 个会话");
    disk.set("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 0 }));
    assert.equal(themeMod.readAppearance().liveThreadCacheLimit, 1, "下限钳位到 1");
    disk.set("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 99 }));
    assert.equal(themeMod.readAppearance().liveThreadCacheLimit, 20, "上限钳位到 20");
    disk.set("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: "abc" }));
    assert.equal(themeMod.readAppearance().liveThreadCacheLimit, 4, "非法值回退默认 4");
    disk.set("elves-web-appearance", JSON.stringify({ liveThreadCacheLimit: 8 }));
    const parsed = themeMod.readAppearance();
    assert.equal(parsed.liveThreadCacheLimit, 8);
    assert.equal(themeMod.localAppearance(parsed).liveThreadCacheLimit, 8, "应写入本端持久化外观对象");
    assert.equal(themeMod.defaultAppearance().liveThreadCacheLimit, 4, "默认外观配置应与默认会话缓存数一致");
  } finally {
    restoreCacheLimitStorage();
  }
});

test("LP-0257：OPT-001 回归：新建会话切换实例优先同步命中内存热缓存，未命中时同步登记在途占位绝不显示「模型信息暂不可用」（搬自 19-scroll-install-focus-catalog.case.mjs:3666）", async () => {
  const flushMicrotasks = async (count = 32) => {
    for (let i = 0; i < count; i += 1) await Promise.resolve();
  };
  const diskStore = new Map();
  const memoryHotCache = new Map();
  let resolveApi = null;
  let apiCalls = 0;
  const rendered = [];

  const buildCtx = () => {
    rendered.length = 0;
    apiCalls = 0;
    resolveApi = null;
    let activeSnap = null;
    let sideNotifies = 0;
    const instanceId = "antigravity:local";
    const ctrl = catalogCtrlMod.createComposerCatalogController({
      transport: {
        getAuthEpoch: () => 1,
        requestJson: async endpoint => {
          if (endpoint === "/api/read/models") {
            apiCalls += 1;
            return await new Promise(resolve => {
              resolveApi = resolve;
            });
          }
          return { ok: true, data: [] };
        },
      },
      modelCatalogCache: {
        peek: key => memoryHotCache.get(key) ?? null,
        read: async key => {
          await Promise.resolve();
          const hit = diskStore.get(key) ?? null;
          if (hit) memoryHotCache.set(key, hit);
          return hit;
        },
        remember: (key, snapshot) => {
          memoryHotCache.set(key, snapshot);
          diskStore.set(key, snapshot);
        },
      },
    });
    const labelOf = () => {
      const matched = activeSnap?.models?.find(m => m.id === "gemini-4-neon" || m.model === "gemini-4-neon");
      return matched?.displayName || (ctrl.isModelsLoading(instanceId) ? "正在读取模型…" : "模型信息暂不可用");
    };
    ctrl.subscribeModelHydrated?.(event => {
      if (event.instanceId === instanceId) {
        activeSnap = event.snapshot;
        sideNotifies += 1;
      }
    });
    const updateComposer = () => {
      const syncResult = ctrl.syncBackendModels({ backend: "antigravity", instanceId, creating: true });
      if (syncResult.snapshot) activeSnap = syncResult.snapshot;
      rendered.push(labelOf());
      if (syncResult.promise) {
        void syncResult.promise.then(snap => {
          activeSnap = snap;
          rendered.push(labelOf());
        });
      }
    };
    return {
      ctrl,
      updateComposer,
      resetViewState: () => {
        activeSnap = null;
        rendered.length = 0;
        sideNotifies = 0;
      },
      getSideNotifies: () => sideNotifies,
    };
  };

  // 场景 A：无任何缓存（首次使用），同步帧立即显示「正在读取模型…」，整个网络探测期间不得显示「模型信息暂不可用」
  diskStore.clear();
  memoryHotCache.clear();
  const ctxMiss = buildCtx();
  ctxMiss.updateComposer();
  assert.equal(rendered[0], "正在读取模型…", "同步首帧应为「正在读取模型…」，不得闪出「模型信息暂不可用」");
  await flushMicrotasks(32);
  assert.equal(apiCalls, 1);
  assert.equal(rendered.at(-1), "正在读取模型…", "网络探测在途期间不得停在「模型信息暂不可用」");
  resolveApi({
    ok: true,
    catalogComplete: true,
    defaultModel: "gemini-4-neon",
    defaultReasoningEffort: "xhigh",
    data: [
      {
        id: "gemini-4-neon",
        model: "gemini-4-neon",
        displayName: "Gemini 4 Neon",
        supportedReasoningEfforts: [{ reasoningEffort: "xhigh" }],
      },
    ],
  });
  await flushMicrotasks(32);
  assert.equal(rendered.at(-1), "Gemini 4 Neon");
  assert.ok(!rendered.includes("模型信息暂不可用"));
  ctxMiss.ctrl.dispose();

  // 场景 B：仅存在持久化磁盘缓存（模拟刚重启未预热内存），同步帧显示「正在读取模型…」随后直接从磁盘恢复且不发网络
  memoryHotCache.clear();
  const ctxDisk = buildCtx();
  ctxDisk.updateComposer();
  assert.equal(rendered[0], "正在读取模型…");
  await flushMicrotasks(32);
  assert.equal(apiCalls, 0, "磁盘缓存新鲜时不应发起网络请求");
  assert.equal(rendered.at(-1), "Gemini 4 Neon");
  assert.ok(!rendered.includes("模型信息暂不可用"));

  // 场景 C：已预热内存热缓存，切回实例首帧 0ms 直接显示「Gemini 4 Neon」，连「正在读取模型…」都不闪，且通知侧边面板同步刷新
  ctxDisk.ctrl.clearCaches();
  ctxDisk.resetViewState();
  ctxDisk.updateComposer();
  assert.deepEqual(rendered, ["Gemini 4 Neon"], "命中内存热缓存时同步首帧应直接展示模型名");
  assert.equal(ctxDisk.getSideNotifies(), 1, "同步命中内存热缓存也应通知侧边会话面板刷新");
  assert.equal(apiCalls, 0);
  ctxDisk.ctrl.dispose();
});

/* ---------- LPK-p0-consistent-tests-02：LP-0211 / LP-0701 ---------- */

test("LP-0211：手机端显示模型多选触发器全宽覆盖（C2-0976）与官方账号身份行眼睛图标明文/脱敏切换（C2-0978）（搬自 11-compaction-fork-scheduled.case.mjs:5309,5354）", async () => {
  // 1) C2-0976：ModelVisibilityPicker 手机端（<=760px）纵向堆叠行且触发器 w-full 覆盖基础 240px 宽度
  const pickerHarness = await createNodeTsxHarness(
    "apps/elves-workspace/src/pages/settings/instances/ModelVisibilityPicker.tsx",
    createModelVisibilityPickerGlobals(instModelMod, "ModelVisibilityPicker", { shouldShowMenuSearch: (_mode, count) => count >= 6 }),
  );
  try {
    const pickerTree = expandTree(
      pickerHarness.render(pickerHarness.mod.ModelVisibilityPicker, {
        id: "settings-model-visibility-lp0211",
        models: [
          { model: "gpt-5", displayName: "GPT-5" },
          { model: "gpt-5-mini", displayName: "GPT-5 Mini" },
          { model: "o3", displayName: "o3" },
        ],
        hiddenModelIds: ["gpt-5-mini"],
        disabled: false,
        onChangeHiddenModelIds: () => {},
      }),
    );
    const rowNode = findTreeNodes(pickerTree, n => n.props?.title === "可选模型")[0];
    assert.ok(rowNode, "必须渲染「可选模型」设置行");
    assert.equal(rowNode.props.stackOnNarrow, true, "手机端显示模型行必须启用 stackOnNarrow 纵向排列");

    const triggerNode = findTreeNodes(pickerTree, n => n.props?.["aria-label"] === "显示模型")[0];
    assert.ok(triggerNode, "必须渲染显示模型多选触发器");
    assert.equal(triggerNode.props.disabled, false);
    const triggerCls = String(triggerNode.props.className || "");
    const baseWidthIdx = triggerCls.indexOf("w-[calc(240*var(--ui-narrow-unit,1px))]");
    const mobileFullIdx = triggerCls.indexOf("max-[760px]:w-full");
    assert.ok(baseWidthIdx >= 0, "桌面端显示模型触发器必须保留基础 240px 宽度类");
    assert.ok(mobileFullIdx > baseWidthIdx, "手机端 max-[760px]:w-full 必须位于基础 240px 规则之后以覆盖窄屏宽度");
    assert.equal(triggerNode.props["aria-description"], "当前状态：已显示 2/3 个模型");
    assert.equal(triggerNode.props.title, "显示模型：已显示 2/3 个模型");
  } finally {
    pickerHarness.unmount();
  }

  // 2) C2-0978：官方账号默认脱敏（ali***@example.com）与 Pro 标签、账号模式不渲染 API 入口、点击眼睛往返切换明文/脱敏
  const rowHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx", {
    __exports: ["InstanceIdentityRow", "DEFAULT_LOGIN_OP"],
    maskAccountEmail,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    showToast: () => {},
  });
  try {
    let emailRevealed = false;
    const renderIdentity = (overrides = {}) =>
      expandTree(
        rowHarness.render(rowHarness.mod.InstanceIdentityRow, {
          backend: "codex",
          connection: {
            mode: "account",
            authenticated: true,
            email: "alice@example.com",
            plan: "Pro",
            canConfigureApi: true,
            canLogin: true,
            canLogout: true,
          },
          loginOp: rowHarness.mod.DEFAULT_LOGIN_OP,
          canOpenDesktopApi: true,
          canOperateIdentity: true,
          emailRevealed,
          onToggleEmailRevealed: () => {
            emailRevealed = !emailRevealed;
          },
          onOpenApiSettings: () => {},
          onStartLogin: () => {},
          onStartLogout: () => {},
          ...overrides,
        }),
      );

    const spanText = node =>
      Array.isArray(node?.props?.children) ? node.props.children.filter(c => typeof c === "string").join("") : String(node?.props?.children ?? "");
    const findEmailText = tree => findTreeNodes(tree, n => n.type === "span" && spanText(n).includes("@example.com") && n.props?.title)[0];
    const findEyeButton = tree => findTreeNodes(tree, n => n.props?.["aria-label"] === "显示完整邮箱" || n.props?.["aria-label"] === "隐藏邮箱")[0];

    let tree = renderIdentity();
    assert.equal(spanText(findEmailText(tree)), "ali***@example.com", "官方账号默认必须脱敏展示邮箱");
    const planNode = findTreeNodes(tree, n => n.type === "span" && spanText(n) === "Pro")[0];
    assert.equal(spanText(planNode), "Pro", "官方账号必须渲染订阅计划标签 Pro");
    assert.equal(findTreeNodes(tree, n => n.props?.id === "settings-general-api-entry").length, 0, "账号模式下不得渲染 API 设置入口按钮");

    const eyeBtn1 = findEyeButton(tree);
    assert.ok(eyeBtn1, "官方账号邮箱旁必须渲染眼睛图标切换按钮");
    assert.equal(eyeBtn1.props["aria-label"], "显示完整邮箱");
    assert.equal(eyeBtn1.props["aria-pressed"], false);
    assert.equal(findTreeNodes(eyeBtn1, n => n.props?.name === "eye").length, 1);

    // 首次点击眼睛按钮 -> 展开完整明文邮箱并切换为 eyeOff
    eyeBtn1.props.onClick();
    tree = renderIdentity();
    assert.equal(spanText(findEmailText(tree)), "alice@example.com", "点击眼睛图标后必须显示完整明文邮箱");
    const eyeBtn2 = findEyeButton(tree);
    assert.equal(eyeBtn2?.props?.["aria-label"], "隐藏邮箱");
    assert.equal(eyeBtn2?.props?.["aria-pressed"], true);
    assert.equal(findTreeNodes(eyeBtn2, n => n.props?.name === "eyeOff").length, 1);

    // 再次点击眼睛按钮 -> 恢复脱敏邮箱并切回 eye
    eyeBtn2.props.onClick();
    tree = renderIdentity();
    assert.equal(spanText(findEmailText(tree)), "ali***@example.com", "再次点击眼睛图标后必须恢复脱敏邮箱");
    assert.equal(findEyeButton(tree)?.props?.["aria-pressed"], false);

    // 对照校验：Codex API 模式展示 API 设置入口，Antigravity 绝不展示 API 设置入口
    const apiTree = renderIdentity({
      backend: "codex",
      connection: { mode: "api", authenticated: true, apiName: "MyGateway", apiUrl: "https://api.example.com", canConfigureApi: true },
    });
    assert.equal(findTreeNodes(apiTree, n => n.props?.id === "settings-general-api-entry").length, 1, "Codex API 模式应渲染 API 设置入口");
    const agyApiTree = renderIdentity({
      backend: "antigravity",
      connection: { mode: "api", authenticated: true, email: "alice@example.com", canConfigureApi: true, canLogout: true },
    });
    assert.equal(findTreeNodes(agyApiTree, n => n.props?.id === "settings-general-api-entry").length, 0, "Antigravity 不得渲染 API 设置入口");
  } finally {
    rowHarness.unmount();
  }
});

test("LP-0701：Antigravity 退出登录（含退出期间切换其他实例）无条件清除内存热缓存与 IDB 持久快照防旧邮箱闪现（对照 instance-settings-cache.js:190-225）", async () => {
  const restoreLp0701Globals = saveGlobalProps("window", "document");
  globalThis.window = { addEventListener: () => {}, removeEventListener: () => {} };
  globalThis.document = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };

  const persistedStore = new Map();
  const removeCalls = [];
  const readCache = {
    get: async (scope, kind, key) => persistedStore.get(`${scope}\0${kind}\0${key}`) ?? null,
    put: async (scope, kind, key, value) => {
      persistedStore.set(`${scope}\0${kind}\0${key}`, value);
      return true;
    },
    remove: async (scope, kind, key) => {
      removeCalls.push({ scope, kind, key });
      persistedStore.delete(`${scope}\0${kind}\0${key}`);
    },
  };

  const fingerprints = {
    "antigravity:local": { id: "antigravity:local", backend: "antigravity", environmentId: "local", executable: "agy.exe", installed: true },
    "codex:local": { id: "codex:local", backend: "codex", environmentId: "local", executable: "codex.exe", installed: true },
  };
  const makeLoggedInAgy = () => ({
    ok: true,
    instanceId: "antigravity:local",
    backend: "antigravity",
    section: "general",
    installed: true,
    readOnly: false,
    revision: "rev-agy-1",
    preferenceRevision: "pref-agy-1",
    connection: {
      mode: "account",
      authenticated: true,
      email: "old-agy@example.com",
      plan: "Pro",
      canConfigureApi: false,
      canLogin: true,
      canLogout: true,
    },
    settings: {},
  });
  const makeCodexRecord = () => ({
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    section: "general",
    installed: true,
    readOnly: false,
    revision: "rev-codex-1",
    preferenceRevision: "pref-codex-1",
    connection: { mode: "account", authenticated: true, email: "codex@example.com", plan: "Plus", canLogout: true },
    settings: {},
  });

  let releaseLogout = null;
  let blockAgyRead = false;
  let agyReadStartedResolve = null;
  let abortedInflightRead = false;
  let logoutRequests = 0;
  let nextAgyReadPayload = makeLoggedInAgy();

  const adapter = instAdapterMod.createInstanceSettingsAdapter(
    {
      get: async () => {
        throw new Error("unexpected GET");
      },
      post: async (apiPath, body, opts) => {
        assert.equal(apiPath, "/api/settings/instance");
        if (body.operation === "logout") {
          logoutRequests += 1;
          if (releaseLogout === "defer") {
            return await new Promise(resolve => {
              releaseLogout = resolve;
            });
          }
          return { ok: true, message: "已退出 Antigravity 账号登录。" };
        }
        if (!body.operation || body.operation === "read") {
          if (body.instanceId === "antigravity:local" && blockAgyRead && opts?.signal) {
            agyReadStartedResolve?.();
            agyReadStartedResolve = null;
            return await new Promise((_resolve, reject) => {
              opts.signal.addEventListener("abort", () => {
                abortedInflightRead = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              });
            });
          }
          return body.instanceId === "codex:local" ? makeCodexRecord() : nextAgyReadPayload;
        }
        throw new Error(`unexpected op ${body.operation}`);
      },
    },
    {
      getScope: () => "scope-lp0701",
      getEpoch: () => "epoch-1",
      resolveInstance: id => fingerprints[id] ?? null,
      readCache,
    },
  );

  // 1) 适配器层：预热 Antigravity 与 Codex 的内存热缓存和 IDB 持久快照，并启动一笔在途读取
  adapter.storeInstanceSettings("antigravity:local", "general", makeLoggedInAgy(), fingerprints["antigravity:local"]);
  adapter.storeInstanceSettings("codex:local", "general", makeCodexRecord(), fingerprints["codex:local"]);
  await new Promise(r => setImmediate(r));
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.value?.connection?.email, "old-agy@example.com");
  assert.equal(persistedStore.size, 2, "退出前内存与持久化缓存均应存有两台实例快照");

  blockAgyRead = true;
  const agyReadStarted = new Promise(resolve => {
    agyReadStartedResolve = resolve;
  });
  const inflightRead = adapter.readInstanceSettings("antigravity:local", "general", { force: true }).catch(err => err);
  await agyReadStarted;
  blockAgyRead = false;

  await adapter.logoutInstance("antigravity:local");
  const inflightErr = await inflightRead;
  assert.equal(logoutRequests, 1);
  assert.equal(abortedInflightRead, true, "logoutInstance 调用 purgeInstanceSettings 必须中止在途读取，防止迟到旧快照复活");
  assert.equal(inflightErr?.name, "AbortError");
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general"), null, "退出登录后 Antigravity 内存热缓存必须立即清空");
  assert.equal(removeCalls.length, 1, "退出登录后必须调用持久缓存 remove 清除 Antigravity IDB 快照");
  assert.equal(
    [...persistedStore.keys()].some(k => k.includes("antigravity:local")),
    false,
    "IDB 持久缓存中不得残留已退出 Antigravity 实例的旧邮箱快照",
  );
  assert.equal(
    adapter.peekInstanceSettings("codex:local", "general")?.value?.connection?.email,
    "codex@example.com",
    "清除 Antigravity 缓存不得误伤其他实例缓存",
  );

  // 切回 Antigravity 读取时不得再从 IDB 预水合旧邮箱
  const hydratedHits = [];
  nextAgyReadPayload = {
    ...makeLoggedInAgy(),
    connection: { mode: "account", authenticated: false, email: null, plan: null, canConfigureApi: false, canLogin: true, canLogout: false },
  };
  const freshAfterLogout = await adapter.readInstanceSettings("antigravity:local", "general", {
    onHydratedSnapshot: hit => hydratedHits.push(hit),
  });
  assert.equal(hydratedHits.length, 0, "退出后切回 Antigravity 不得水合旧邮箱快照");
  assert.equal(freshAfterLogout.connection?.authenticated, false);
  assert.equal(freshAfterLogout.connection?.email, null);

  // 2) UI 控制器层（useInstanceAuthController -> runInstanceLogoutFlow）：
  //    场景 A：退出期间用户切换至 codex:local，仍须无条件清理缓存并硬失效模型目录，不污染新实例 UI；
  //    场景 B：退出期间停留在当前 Antigravity 实例，立即落位未登录 signedOut 记录、重置明文态并强制刷新。
  const authHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx", {
    __exports: ["useInstanceAuthController", "DEFAULT_LOGIN_OP"],
    maskAccountEmail,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    showToast: () => {},
  });
  try {
    const invalidatedCatalogs = [];
    const recordChanges = [];
    const refreshCalls = [];
    let resetEmailRevealCount = 0;
    let selectedId = "antigravity:local";
    let record = makeLoggedInAgy();

    const Host = () => {
      const auth = authHarness.mod.useInstanceAuthController({
        active: true,
        suspended: false,
        selectedId,
        selectedLabel: selectedId === "antigravity:local" ? "Antigravity" : "Codex",
        record,
        busyFlags: { loading: false, detecting: false, saving: false, resettingMemories: false },
        canOpenDesktopApi: true,
        scope: "scope-lp0701",
        instanceAdapter: adapter,
        runtimeBridge: {
          hostActions: {
            invalidateModelCatalog: async (scope, opts) => {
              invalidatedCatalogs.push({ scope, opts });
            },
          },
        },
        onRecordChange: next => {
          record = next;
          recordChanges.push(next);
        },
        onStatusMessage: () => {},
        onResetEmailReveal: () => {
          resetEmailRevealCount += 1;
        },
        onRequestRefresh: (id, opts) => {
          refreshCalls.push({ id, opts });
        },
      });
      return { type: Symbol.for("elves.test.LogoutHostLP0701"), props: { auth } };
    };

    // 场景 A：退出期间切到 codex:local
    adapter.storeInstanceSettings("antigravity:local", "general", makeLoggedInAgy(), fingerprints["antigravity:local"]);
    await new Promise(r => setImmediate(r));
    assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.value?.connection?.email, "old-agy@example.com");

    let node = authHarness.render(Host, {});
    node.props.auth.requestLogout("antigravity:local", "Antigravity", "antigravity");
    node = authHarness.render(Host, {});
    releaseLogout = "defer";
    node.props.auth.dialogProps.onConfirmLogout();
    await new Promise(r => setImmediate(r));

    // 用户在退出请求飞行中切换到了其他实例 codex:local
    selectedId = "codex:local";
    record = makeCodexRecord();
    authHarness.render(Host, {});

    assert.equal(typeof releaseLogout, "function");
    releaseLogout({ ok: true, message: "已退出 Antigravity 账号登录。" });
    releaseLogout = null;
    for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r));

    assert.equal(adapter.peekInstanceSettings("antigravity:local", "general"), null, "切换其他实例后退出完成仍须无条件清除内存缓存");
    assert.equal(
      [...persistedStore.keys()].some(k => k.includes("antigravity:local")),
      false,
      "切换其他实例后退出完成仍须无条件清除 IDB 持久快照",
    );
    assert.deepEqual(
      invalidatedCatalogs,
      [{ scope: "scope-lp0701", opts: { mode: "hard", instanceId: "antigravity:local", notifySidePanes: true } }],
      "切换其他实例后仍须按 scope + instanceId 硬失效模型目录并通知侧边窗格",
    );
    assert.equal(recordChanges.length, 0, "已切走实例时不得向当前新实例覆写未登录记录");
    assert.equal(refreshCalls.length, 0, "已切走实例时不得误触发当前新实例刷新");
    assert.equal(resetEmailRevealCount, 0);

    // 场景 B：退出期间停留在 Antigravity 实例 -> 立即落位未登录记录防旧邮箱闪现并强制刷新
    selectedId = "antigravity:local";
    record = makeLoggedInAgy();
    adapter.storeInstanceSettings("antigravity:local", "general", makeLoggedInAgy(), fingerprints["antigravity:local"]);
    node = authHarness.render(Host, {});
    node.props.auth.requestLogout("antigravity:local", "Antigravity", "antigravity");
    node = authHarness.render(Host, {});
    node.props.auth.dialogProps.onConfirmLogout();
    for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r));

    assert.equal(resetEmailRevealCount, 1, "当前实例退出成功后必须重置邮箱明文态");
    assert.equal(recordChanges.length, 1, "当前实例退出成功后必须立即落位未登录记录");
    assert.equal(recordChanges[0].connection.authenticated, false);
    assert.equal(recordChanges[0].connection.email, null);
    assert.equal(recordChanges[0].connection.plan, null);
    assert.equal(recordChanges[0].connection.canLogout, false);
    assert.equal(recordChanges[0].connection.canLogin, true);
    assert.equal(recordChanges[0].connection.canConfigureApi, false);
    assert.equal(refreshCalls.length, 1);
    assert.equal(refreshCalls[0].id, "antigravity:local");
    assert.equal(refreshCalls[0].opts.force, true);
    assert.equal(refreshCalls[0].opts.keepRecord?.connection?.email, null);
  } finally {
    authHarness.unmount();
    restoreLp0701Globals();
  }
});

test("[LP-0434] Android 通知操作在途时禁用左侧通知导航入口并拦截切走重入并发读取", async () => {
  let resolveRead;
  let readCalls = 0;
  // 复用同一模块实例验证模块级 activeAndroidNotificationOps 在途防重入
  const stateful = await loadStatefulTsxModule(
    "apps/elves-workspace/src/pages/settings/android/AndroidNotificationsSection.tsx",
    ["AndroidNotificationsSection", "getAndroidNotificationOpsCount", "subscribeAndroidNotificationBusy"],
    { normalizeSharedNotifications: sharedModelMod.normalizeSharedNotifications },
  );
  const busySnapshots = [];
  const unsubBusy = stateful.mod.subscribeAndroidNotificationBusy(() => {
    busySnapshots.push(stateful.mod.getAndroidNotificationOpsCount());
  });
  const bridge = createAndroidNotifBridge({
    read: () => {
      readCalls += 1;
      return new Promise(resolve => {
        resolveRead = resolve;
      });
    },
  });
  let runner1 = null;
  let runner2 = null;
  try {
    runner1 = stateful.current();
    runner1.render(stateful.mod.AndroidNotificationsSection, { bridge });
    assert.equal(readCalls, 1, "首次进入通知页须发起 1 次读取");
    assert.equal(stateful.mod.getAndroidNotificationOpsCount(), 1, "读取在途时模块级操作计数须为 1");
    assert.ok(busySnapshots.includes(1), "在途计数变更须通知 subscribeAndroidNotificationBusy 订阅方");

    // 模拟切走卸载后立即重入挂载（共享同一模块级 activeAndroidNotificationOps）
    runner1.unmount();
    runner2 = stateful.mountNew();
    runner2.render(stateful.mod.AndroidNotificationsSection, { bridge });
    assert.equal(readCalls, 1, "LP-0434：在途通知操作期间切走重入不得发起并发 read()");

    const navModUi = await loadTsxModuleExports("apps/elves-workspace/src/pages/settings/shared/SettingsNavSidebar.tsx", ["SettingsNavSidebar"], {
      Button: "Button",
      Icon: "Icon",
      getSettingsPageAvailability: navMod.getSettingsPageAvailability,
    });
    const navContext = { isAndroidContainer: true, connected: true, fromLogin: false, capabilities: {} };
    const groups = navMod.getVisibleSettingsNavGroups(navContext);
    const busyNavTree = navModUi.SettingsNavSidebar({
      groups,
      currentPage: "general",
      navContext,
      fromLogin: false,
      showBackAction: false,
      mobileOverlay: false,
      notificationsBusy: true,
      onSelectPage: () => {},
      onPreloadPage: () => {},
      onRequestBack: () => {},
    });
    const idleNavTree = navModUi.SettingsNavSidebar({
      groups,
      currentPage: "general",
      navContext,
      fromLogin: false,
      showBackAction: false,
      mobileOverlay: false,
      notificationsBusy: false,
      onSelectPage: () => {},
      onPreloadPage: () => {},
      onRequestBack: () => {},
    });
    assert.equal(findTreeNodes(busyNavTree, n => n.type === "button" && n.props?.["data-settings-page"] === "notifications")[0]?.props.disabled, true);
    assert.equal(findTreeNodes(idleNavTree, n => n.type === "button" && n.props?.["data-settings-page"] === "notifications")[0]?.props.disabled, false);

    resolveRead({ supported: true, permission: "granted", delivery: "connected", message: "" });
    await new Promise(r => setImmediate(r));
    assert.equal(stateful.mod.getAndroidNotificationOpsCount(), 0, "请求完成后操作计数须归零");
  } finally {
    unsubBusy();
    runner2?.unmount();
    runner1?.unmount();
  }
});

test("[LP-0435] 通知未知错误统一回退「请稍后重试。」不透传原 message，推送摘要覆盖陈旧错误态", async () => {
  let pushNative = null;
  const androidHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/android/AndroidNotificationsSection.tsx", {
    __exports: ["AndroidNotificationsSection"],
    normalizeSharedNotifications: sharedModelMod.normalizeSharedNotifications,
  });
  let readImpl = async () => {
    throw new Error("INTERNAL_SECRET_STACK_DETAIL_123");
  };
  const bridge = createAndroidNotifBridge({
    read: () => readImpl(),
    subscribe: fn => {
      pushNative = fn;
      return () => {
        pushNative = null;
      };
    },
  });
  try {
    androidHarness.render(androidHarness.mod.AndroidNotificationsSection, { bridge });
    await new Promise(r => setImmediate(r));
    const errTree = expandTree(androidHarness.render(androidHarness.mod.AndroidNotificationsSection, { bridge }));
    const errText = collectTreeText(errTree);
    assert.ok(errText.includes("请稍后重试。"), "未知错误须回退「请稍后重试。」");
    assert.equal(errText.includes("INTERNAL_SECRET_STACK_DETAIL_123"), false, "LP-0435：未知错误不得透传原始 error.message");

    assert.equal(typeof pushNative, "function", "应订阅 androidNotifications.subscribe");
    pushNative({
      supported: true,
      permission: "granted",
      delivery: "connected",
      message: "",
      settings: { enabled: true, approval: true, question: true, completed: true, failed: false },
    });
    const recoveredTree = expandTree(androidHarness.render(androidHarness.mod.AndroidNotificationsSection, { bridge }));
    assert.equal(findTreeNodes(recoveredTree, n => n.props?.role === "alert").length, 0, "LP-0435：收到原生推送摘要须清空陈旧错误反馈");
    const statusText = collectTreeText(findTreeNodes(recoveredTree, n => n.type === "p" && n.props?.role === "status")[0]);
    assert.ok(statusText.includes("系统通知权限已开启") && statusText.includes("通知连接已建立"), "推送摘要应覆盖错误态并展示最新状态");
  } finally {
    androidHarness.unmount();
  }

  const codeHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/android/AndroidNotificationsSection.tsx", {
    __exports: ["AndroidNotificationsSection"],
    normalizeSharedNotifications: sharedModelMod.normalizeSharedNotifications,
  });
  try {
    readImpl = async () => {
      throw Object.assign(new Error("raw-timeout"), { code: "timeout" });
    };
    codeHarness.render(codeHarness.mod.AndroidNotificationsSection, { bridge });
    await new Promise(r => setImmediate(r));
    const timeoutText = collectTreeText(expandTree(codeHarness.render(codeHarness.mod.AndroidNotificationsSection, { bridge })));
    assert.ok(timeoutText.includes("请更新 App 后重试。"), "timeout 错误码应提示更新 App");
    assert.equal(timeoutText.includes("raw-timeout"), false);
  } finally {
    codeHarness.unmount();
  }
});

test("[LP-0665] 「显示此实例」开关 aria-label 有当前实例时包含实例名", async () => {
  const headerHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx", {
    __exports: ["InstanceHeaderCard"],
    maskAccountEmail,
    toSettingsApiError: httpClientMod.toSettingsApiError,
  });
  const baseProps = {
    instances: [{ id: "codex:wsl-us", label: "Codex · WSL", backend: "codex", installed: true }],
    selectedId: "codex:wsl-us",
    record: null,
    loadingSkeleton: false,
    controlsLocked: false,
    isUninstalled: false,
    isDisplayed: true,
    displaySwitchDisabled: false,
    loginOp: { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false },
    canOpenDesktopApi: true,
    canOperateIdentity: true,
    emailRevealed: false,
    onSelectInstance: () => {},
    onToggleDisplay: () => {},
    onToggleEmailRevealed: () => {},
    onOpenApiSettings: () => {},
    onStartLogin: () => {},
    onStartLogout: () => {},
  };
  const withInstTree = expandTree(
    headerHarness.render(headerHarness.mod.InstanceHeaderCard, {
      ...baseProps,
      currentInstance: { id: "codex:wsl-us", label: "Codex · WSL", backend: "codex", installed: true },
    }),
  );
  const withInstSwitch = findTreeNodes(withInstTree, n => n.type === headerHarness.env.Switch && n.props.id === "settings-general-display")[0];
  assert.equal(withInstSwitch?.props["aria-label"], "显示此实例：Codex · WSL");

  const withoutInstTree = expandTree(
    headerHarness.render(headerHarness.mod.InstanceHeaderCard, {
      ...baseProps,
      currentInstance: null,
    }),
  );
  const withoutInstSwitch = findTreeNodes(withoutInstTree, n => n.type === headerHarness.env.Switch && n.props.id === "settings-general-display")[0];
  assert.equal(withoutInstSwitch?.props["aria-label"], "显示此实例");
});

test("[LP-0686] ConversationNamingSection 底栏按钮补传空闲与忙碌态 aria-label", () => {
  const namingSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/agents/ConversationNamingSection.tsx"), "utf8");
  assert.match(namingSrc, /reloadAriaLabel="重新读取会话命名设置"/);
  assert.match(namingSrc, /reloadBusyAriaLabel="正在重新读取"/);
  assert.match(namingSrc, /saveAriaLabel="保存会话命名设置"/);
  assert.match(namingSrc, /saveBusyAriaLabel="正在保存会话命名设置"/);
});

test("[LP-0711] InstanceSelectField 不可用占位选项描述须包含「暂不可用」", () => {
  const fieldSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/shared/InstanceSelectField.tsx"), "utf8");
  assert.match(
    fieldSrc,
    /description:\s*instances\.length === 0 \? "正在检测实例环境" : "当前实例暂不可用"/,
    "LP-0711/UI-023：冷启动空目录显示「正在检测实例环境」，目录就绪后不可用占位项须含「当前实例暂不可用」描述",
  );
});

test("[LP-0719] InstructionsSection 切页重进后保留含草稿的不可用原实例并恢复草稿与提示", async () => {
  configAdapterMod.clearAllInstructionDrafts();
  const scope = "scope-lp0719-reenter";
  const stateful = await loadStatefulTsxModule("apps/elves-workspace/src/pages/settings/agents/InstructionsSection.tsx", ["InstructionsSection"], {
    deleteInstructionDraft: configAdapterMod.deleteInstructionDraft,
    getInstructionDraft: configAdapterMod.getInstructionDraft,
    hasInstructionDraft: configAdapterMod.hasInstructionDraft,
    normalizeInstructionText: configAdapterMod.normalizeInstructionText,
    setInstructionDraft: configAdapterMod.setInstructionDraft,
    isAbortError: httpClientMod.isAbortError,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    sortInstancesForSettings: instModelMod.sortInstancesForSettings,
  });
  const makeBridge = () => ({
    platform: {
      isConnected: () => true,
      readOnly: () => false,
      authorizationScope: () => scope,
      nativeConnectionVersion: () => 1,
      capabilities: {},
    },
    sharedSettings: { getSnapshot: () => ({ epoch: "e1", settings: {} }), subscribe: () => () => {} },
  });
  let envList = [
    { id: "codex:wsl-draft", backend: "codex", label: "Codex WSL", environmentId: "wsl:u1", installed: true },
    { id: "codex:local", backend: "codex", label: "Codex 本机", environmentId: "local", installed: true },
  ];
  const makeAdapters = () => ({
    instance: { readEnvironments: async () => ({ environments: [], instances: envList }) },
    config: {
      invalidateInstance: () => {},
      peekInstructions: () => null,
      readInstructions: async id => ({
        instanceId: id,
        path: "~/.codex/AGENTS.md",
        content: "server baseline",
        lineEnding: "lf",
        revision: "rev-1",
        readOnly: false,
      }),
    },
  });
  const props = { runtimeBridge: makeBridge(), adapters: makeAdapters(), active: true, preferredInstanceId: "codex:wsl-draft" };
  let runner = stateful.current();
  try {
    runner.render(stateful.mod.InstructionsSection, props);
    await new Promise(r => setImmediate(r));
    let tree = expandTree(runner.render(stateful.mod.InstructionsSection, props));
    const select1 = findTreeNodes(tree, n => n.type === stateful.env.InstanceSelectField)[0];
    assert.equal(select1?.props.value, "codex:wsl-draft", "首轮应先选中 codex:wsl-draft");
    const ta1 = findTreeNodes(tree, n => n.type === stateful.env.Textarea && n.props.id === "instruction-content")[0];
    ta1.props.onChange({ target: { value: "unsaved wsl draft" } });
    runner.render(stateful.mod.InstructionsSection, props);
    runner.unmount();

    envList = [{ id: "codex:local", backend: "codex", label: "Codex 本机", environmentId: "local", installed: true }];
    runner = stateful.mountNew();
    const props2 = { runtimeBridge: makeBridge(), adapters: makeAdapters(), active: true, preferredInstanceId: "codex:local" };
    runner.render(stateful.mod.InstructionsSection, props2);
    await new Promise(r => setImmediate(r));
    tree = expandTree(runner.render(stateful.mod.InstructionsSection, props2));
    const selectNode = findTreeNodes(tree, n => n.type === stateful.env.InstanceSelectField)[0];
    const ta2 = findTreeNodes(tree, n => n.type === stateful.env.Textarea && n.props.id === "instruction-content")[0];
    assert.equal(selectNode?.props.value, "codex:wsl-draft", "LP-0719：切页重进后必须保留含草稿的不可用原实例");
    assert.equal(ta2?.props.value, "unsaved wsl draft", "LP-0719：切页重进后必须恢复未保存草稿正文");
    assert.ok(collectTreeText(tree).includes("所选实例暂不可用，草稿已保留。"), "LP-0719：切页重进后须提示草稿已保留");
  } finally {
    runner.unmount();
    configAdapterMod.clearAllInstructionDrafts();
  }
});

test("[LP-0809] SettingsPromptDialog 校验文案、常态空状态行与 saving 态「正在保存…」对齐旧版", () => {
  const dlgSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx"), "utf8");
  assert.match(dlgSrc, /请输入 1～\$\{displaySnapshot\.maxLength\} 个字符，不包含控制字符。/);
  assert.match(dlgSrc, /正在保存…/);
  assert.doesNotMatch(dlgSrc, /支持多行纯文本，保存后立即写入/);
});

test("[LP-0725] normalizeSkillsMatrixResponse 收到 HTTP 200 { ok: false } 时抛错并包含「读取统一 Skills 配置失败」", async () => {
  const mod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/extensionAdapter.ts");
  assert.throws(
    () => mod.normalizeSkillsMatrixResponse({ ok: false }),
    /读取统一 Skills 配置失败/,
    "LP-0725：HTTP 200 返回 ok:false 必须抛错进入错误态而非空实例态",
  );
  assert.throws(() => mod.normalizeSkillsMatrixResponse({ ok: false, error: "磁盘不可读" }), /读取统一 Skills 配置失败|磁盘不可读/);
});

test("[LP-0833] TooltipProvider 默认 timeout=0 防止相邻按钮跳过 300ms 延迟，且 Tooltip.tsx 保持稳定 ref 与 Hook 顺序", async () => {
  const providerSentinel = Symbol("BaseTooltip.Provider");
  const tipMod = await loadTsxModuleExports("packages/elves-ui/src/primitives/Tooltip.tsx", ["TooltipProvider"], {
    BaseTooltip: { Provider: providerSentinel },
  });
  const defaultEl = tipMod.TooltipProvider({ children: null });
  assert.equal(defaultEl?.type, providerSentinel, "TooltipProvider 须渲染 BaseTooltip.Provider");
  assert.equal(defaultEl?.props?.timeout, 0, "LP-0833：TooltipProvider 默认 timeout 须为 0 以防相邻按钮跳过 300ms 延迟");
  assert.equal(defaultEl?.props?.delay, 300, "默认悬停延迟须为 300ms");
  const clampedEl = tipMod.TooltipProvider({ children: null, delay: 50 });
  assert.equal(clampedEl?.props?.delay, 300, "低于 300ms 的悬停延迟须被钳位为 300ms");

  const tipAst = parseSourceAst("packages/elves-ui/src/primitives/Tooltip.tsx");
  let usesStableCallback = false;
  walkAst(tipAst.program, node => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.id.name === "assignTooltipTriggerRef" &&
      node.init?.type === "CallExpression" &&
      node.init.callee?.type === "Identifier" &&
      node.init.callee.name === "useCallback"
    ) {
      usesStableCallback = true;
    }
  });
  assert.ok(usesStableCallback, "红线保护：必须保留 useCallback 稳定 trigger ref");
});

test("[LP-0834] 富文本固定说明在 scroll/resize/blur 无条件关闭且编辑 Skill 按钮 Tooltip 延迟 >= 350ms", async () => {
  const restoreLp0834Globals = saveGlobalProps("window", "document");
  const { mockWindow, mockDocument } = createMemoryWindowDocumentEnv();
  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  try {
    const baseTooltipStub = {
      Root: props => ({ type: "Root", props }),
      Trigger: props => ({ type: "Trigger", props }),
      Portal: props => ({ type: "Portal", props }),
      Positioner: props => ({ type: "Positioner", props }),
      Popup: props => ({ type: "Popup", props }),
    };
    const tipHarness = await createNodeTsxHarness("packages/elves-ui/src/primitives/Tooltip.tsx", {
      __exports: ["Tooltip"],
      BaseTooltip: baseTooltipStub,
      BasePopover: baseTooltipStub,
      useId: () => "pin-tip-1",
      useOverlayZIndex: () => ({ tooltip: "z-50" }),
      useOverlayRegistration: () => {},
      isValidElement: node => Boolean(node && typeof node === "object" && "type" in node && "props" in node),
      cloneElement: (el, patch = {}) => ({ ...el, props: { ...(el.props || {}), ...patch } }),
    });
    const events = [];
    const baseProps = {
      content: "rich content",
      pinOnClick: true,
      dismissOnViewportChange: true,
      onOpenChange: next => events.push(next),
      children: { type: "button", props: {} },
    };
    for (const triggerDismiss of [
      () => mockDocument.dispatch("scroll", { target: {} }),
      () => mockWindow.dispatch("resize"),
      () => mockWindow.dispatch("blur"),
    ]) {
      events.length = 0;
      const tree = tipHarness.render(tipHarness.mod.Tooltip, baseProps);
      tree.props.children[0].props.render.props.onClick({});
      tipHarness.render(tipHarness.mod.Tooltip, baseProps);
      triggerDismiss();
      tipHarness.render(tipHarness.mod.Tooltip, baseProps);
      assert.equal(events.at(-1), false, "LP-0834：dismissOnViewportChange=true 时视口变化/失焦必须关闭固定说明");
    }

    const defaultProps = { ...baseProps, dismissOnViewportChange: false };
    events.length = 0;
    const defaultTree = tipHarness.render(tipHarness.mod.Tooltip, defaultProps);
    defaultTree.props.children[0].props.render.props.onClick({});
    tipHarness.render(tipHarness.mod.Tooltip, defaultProps);
    mockWindow.dispatch("blur");
    tipHarness.render(tipHarness.mod.Tooltip, defaultProps);
    assert.notEqual(events.at(-1), false, "默认 dismissOnViewportChange=false 时 window blur 不得误关事件行固定提示");
    tipHarness.unmount();
  } finally {
    restoreLp0834Globals();
  }

  const matrixAst = parseSourceAst("apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx");
  const tooltips = collectJsxElements(matrixAst.program, "Tooltip");
  assert.ok(
    tooltips.some(el => getJsxAttr(el.openingElement, "pinOnClick") && getJsxAttr(el.openingElement, "dismissOnViewportChange")),
    "LP-0834：ExtensionMatrixShell 富文本说明须开启 pinOnClick 与 dismissOnViewportChange",
  );
  const editTip = tooltips.find(el => {
    const contentAttr = getJsxAttr(el.openingElement, "content");
    return (
      contentAttr?.value?.type === "JSXExpressionContainer" &&
      contentAttr.value.expression?.type === "Identifier" &&
      contentAttr.value.expression.name === "tip"
    );
  });
  assert.ok(editTip, "应定位到编辑 Skill 按钮所在 Tooltip");
  assert.ok((getNumericAttrValue(getJsxAttr(editTip.openingElement, "delay")) ?? 0) >= 350, "LP-0834：编辑 Skill 按钮 Tooltip 延迟必须 >= 350ms");
});

test("Android 设备工具：app.js 诊断会话契约匹配 diagnostics.js，诊断日志/通知事件窄屏堆叠且设置滚动区安全区置外边界", async () => {
  const appAst = parseSourceAst("assets/harness/app.js");
  let configArg = null;
  walkAst(appAst.program, node => {
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression" &&
      node.callee.property?.name === "configureAndroidDiagnostics" &&
      node.arguments?.[0]?.type === "ObjectExpression"
    ) {
      configArg = node.arguments[0];
    }
  });
  assert.ok(configArg, "assets/harness/app.js 应调用 configureAndroidDiagnostics({...})");
  const getSessionProp = configArg.properties.find(p => p.key?.name === "getSession");
  const uploadProp = configArg.properties.find(p => p.key?.name === "upload");
  assert.ok(getSessionProp && uploadProp, "configureAndroidDiagnostics 必须提供 getSession 与 upload");
  let hasDeviceIdShape = false;
  let hasFlatDeviceId = false;
  walkAst(getSessionProp.value, node => {
    if (node.type === "ObjectExpression") {
      if (node.properties.some(p => p.key?.name === "deviceId")) hasFlatDeviceId = true;
      const devProp = node.properties.find(p => p.key?.name === "device");
      if (devProp?.value?.type === "ObjectExpression" && devProp.value.properties.some(p => p.key?.name === "id")) hasDeviceIdShape = true;
    }
  });
  assert.ok(hasDeviceIdShape, "getSession 必须返回 { device: { id } }");
  assert.equal(hasFlatDeviceId, false, "不得再使用错误的 deviceId 扁平字段");
  assert.ok(appAst.src.slice(uploadProp.start, uploadProp.end).includes("payload?.message"), "诊断上传失败时应透出服务端 ApiError.message");

  const diagHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/android/AndroidDiagnosticsSection.tsx", {
    __exports: ["AndroidDiagnosticsSection"],
  });
  const diagBridge = {
    platform: {
      isAndroidContainer: true,
      isConnected: () => true,
      readOnly: () => false,
      androidDiagnostics: { diagnosticsVersion: async () => 1, sendDiagnostics: async () => {}, exportDiagnostics: async () => {} },
    },
  };
  diagHarness.render(diagHarness.mod.AndroidDiagnosticsSection, { bridge: diagBridge });
  await new Promise(r => setImmediate(r));
  const diagTree = expandTree(diagHarness.render(diagHarness.mod.AndroidDiagnosticsSection, { bridge: diagBridge }));
  const diagRoot = findTreeNodes(diagTree, n => n.props?.["data-testid"] === "settings-section-android-diagnostics")[0];
  const diagRow = findTreeNodes(diagTree, n => n.type === diagHarness.env.SettingRow && n.props?.title === "运行日志")[0];
  assert.equal(diagRow?.props.stackOnNarrow, true, "诊断日志双按钮行在窄屏须上下堆叠");
  assert.match(diagRow?.props.controlClassName ?? "", /\bmax-\[760px\]:justify-end\b/, "诊断日志双按钮行在窄屏须右对齐");
  assert.doesNotMatch(diagRoot?.props.className ?? "", /\bgap-6\b/, "诊断日志根节点不得叠加 gap-6");
  diagHarness.unmount();

  const notifHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/android/AndroidNotificationsSection.tsx", {
    __exports: ["AndroidNotificationsSection"],
    normalizeSharedNotifications: sharedModelMod.normalizeSharedNotifications,
  });
  const notifBridge = createAndroidNotifBridge();
  notifHarness.render(notifHarness.mod.AndroidNotificationsSection, { bridge: notifBridge });
  await new Promise(r => setImmediate(r));
  const notifTree = expandTree(notifHarness.render(notifHarness.mod.AndroidNotificationsSection, { bridge: notifBridge }));
  const notifRoot = findTreeNodes(notifTree, n => n.props?.["data-testid"] === "settings-section-android-notifications")[0];
  const notifRow = findTreeNodes(notifTree, n => n.type === notifHarness.env.SettingRow && n.props?.title === "系统通知权限")[0];
  assert.equal(notifRow?.props.stackOnNarrow, true, "通知事件系统通知权限双按钮行在窄屏须上下堆叠");
  assert.match(notifRow?.props.controlClassName ?? "", /\bmax-\[760px\]:justify-end\b/, "通知事件系统通知权限双按钮行在窄屏须右对齐");
  assert.doesNotMatch(notifRoot?.props.className ?? "", /\bgap-6\b/, "通知事件根节点不得叠加 gap-6");
  notifHarness.unmount();

  const pageHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/SettingsPage.tsx", createSettingsPageHarnessGlobals(navMod));
  const pageTree = pageHarness.render(pageHarness.mod.SettingsPage, {
    initialPage: "general",
    runtimeBridge: {
      platform: { isAndroidContainer: true, isConnected: () => true, readOnly: () => false, authorizationScope: () => "scope-safe-area", capabilities: {} },
      sharedSettings: { getSnapshot: () => ({ epoch: "e1", settings: {} }), subscribe: () => () => {} },
      hostActions: {},
    },
    adapters: {
      instance: { readInstanceSettings: async () => ({}), readEnvironments: async () => ({ environments: [], types: [], instances: [] }) },
      config: { readPermissions: async () => ({}), readInstructions: async () => ({}), handleSharedSettingsChange: () => {} },
      extension: { preloadMcpMatrix: async () => {}, preloadSkillsMatrix: async () => {} },
      shared: { readConversationNamingDefaults: async () => ({}) },
    },
  });
  const scrollNode = findTreeNodes(pageTree, n => n.props?.["data-testid"] === "settings-content-scroll")[0];
  assert.match(scrollNode?.props.className ?? "", /\bmt-\[var\(--safe-area-top,0px\)\]\b/, "滚动容器顶部安全区须为外边界 mt");
  assert.match(scrollNode?.props.className ?? "", /\bmb-\[var\(--safe-area-bottom,0px\)\]\b/, "滚动容器底部安全区须为外边界 mb");
  pageHarness.unmount();
});

test("会话实例设置页稳定性：目录初始化不随 selectedInstanceId 重跑、同实例刷新保留原记录、settingsRuntimeBridge 不随无关 authState 重建", async () => {
  let nonForceEnvReads = 0;
  const runtimeHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/instances/InstanceRuntimeCard.tsx", {
    __exports: ["useInstanceCatalogSync"],
    isAbortError: httpClientMod.isAbortError,
    toSettingsApiError: httpClientMod.toSettingsApiError,
    applySharedPreferencesToInstances: instAdapterMod.applySharedPreferencesToInstances,
    extractInstanceDisplayPreferences: instAdapterMod.extractInstanceDisplayPreferences,
    formatRelativeCheckTime: instModelMod.formatRelativeCheckTime,
    formatVersionText: instModelMod.formatVersionText,
    sortInstancesForSettings: instModelMod.sortInstancesForSettings,
    splitExecutablePath: instModelMod.splitExecutablePath,
    DEFAULT_LOGIN_OP: { phase: "idle", command: "", onboarding: false, attempts: 0, emailWatchExhausted: false },
    isLoginOpBusyPhase: () => false,
  });
  const refs = {
    catalogSyncSeqRef: { current: 0 },
    instancesRef: { current: [] },
    mountedRef: { current: true },
    selectedIdRef: { current: "" },
    userSelectedRef: { current: false },
    recordRef: { current: null },
  };
  const sharedBridge = {
    platform: { isConnected: () => true, authorizationScope: () => "scope-cat-sync" },
    sharedSettings: { getSnapshot: () => ({ settings: {} }), subscribe: () => () => {} },
  };
  const sharedAdapter = {
    readEnvironments: async force => {
      if (!force) nonForceEnvReads += 1;
      return { instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true }] };
    },
  };
  const noop = () => {};
  const busyFlags = { saving: false, loading: false, detecting: false, resettingMemories: false };
  const Host = ({ selectedInstanceId }) => {
    runtimeHarness.mod.useInstanceCatalogSync({
      runtimeBridge: sharedBridge,
      instanceAdapter: sharedAdapter,
      scope: "scope-cat-sync",
      active: true,
      suspended: false,
      selectedInstanceId,
      refs,
      runtimeOpsRef: { current: {} },
      loginOpsRef: { current: {} },
      busyFlags,
      setInstances: noop,
      setRecord: noop,
      setDisplayOverrides: noop,
      patchIo: noop,
      applySelectedId: noop,
      triggerRefresh: noop,
    });
    return null;
  };
  try {
    runtimeHarness.render(Host, { selectedInstanceId: "" });
    await new Promise(r => setImmediate(r));
    assert.equal(nonForceEnvReads, 1, "首次挂载应执行 1 次初始化 readEnvironments(false)");
    runtimeHarness.render(Host, { selectedInstanceId: "codex:local" });
    await new Promise(r => setImmediate(r));
    assert.equal(nonForceEnvReads, 1, "变更 selectedInstanceId 重渲染不得重跑 init() 触发二次 readEnvironments(false)");
  } finally {
    runtimeHarness.unmount();
  }

  const sectionAst = parseSourceAst("apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx");
  let hasCatalogBusyMemo = false;
  let hasSameInstanceFallback = false;
  let hasChangedGuard = false;
  walkAst(sectionAst.program, node => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.id.name === "catalogBusyFlags" &&
      node.init?.type === "CallExpression" &&
      node.init.callee?.name === "useMemo"
    ) {
      hasCatalogBusyMemo = true;
    }
    if (node.type === "VariableDeclarator" && node.id?.name === "sameInstancePrev") {
      hasSameInstanceFallback = true;
    }
    if (
      node.type === "IfStatement" &&
      sectionAst.src.slice(node.test.start, node.test.end) === "changed" &&
      sectionAst.src.slice(node.consequent.start, node.consequent.end).includes("onSelectedInstanceChange")
    ) {
      hasChangedGuard = true;
    }
  });
  assert.ok(hasSameInstanceFallback, "同实例刷新缓存瞬时缺失时须经 sameInstancePrev 保留已显示记录");
  assert.ok(hasChangedGuard, "applySelectedId 仅在选中实例真实变化时通知父组件");
  assert.ok(hasCatalogBusyMemo, "传入 useInstanceCatalogSync 的 busyFlags 须经 useMemo 稳定");

  const runtimeAst = parseSourceAst("apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts");
  let bridgeDeps = null;
  walkAst(runtimeAst.program, node => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.name === "settingsRuntimeBridge" &&
      node.init?.type === "CallExpression" &&
      node.init.callee?.name === "useMemo"
    ) {
      bridgeDeps = node.init.arguments?.[1];
    }
  });
  assert.equal(bridgeDeps?.type, "ArrayExpression", "应定位到 settingsRuntimeBridge useMemo 依赖数组");
  const depNames = bridgeDeps.elements.map(el => el?.name).filter(Boolean);
  assert.equal(depNames.includes("authState"), false, "settingsRuntimeBridge useMemo 不得直接依赖整个 authState 对象");
  assert.ok(depNames.includes("bridgeWslIcon"), "settingsRuntimeBridge 须在 wslIcon 标量变化时重建");
  assert.ok(depNames.includes("stableCapabilities"), "settingsRuntimeBridge 须在 capabilities 内容变化时重建");
});

test("SettingsPromptDialog 对齐基线 6072e9be6：700px 宽度、透明底栏、文字取消按钮、等宽不可拖拽编辑框与无框默认预览", async () => {
  const TextareaSym = Symbol.for("elves.test.Textarea");
  const dlgHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx", {
    __exports: ["SettingsPromptDialog"],
    Textarea: TextareaSym,
  });
  const tree = dlgHarness.render(dlgHarness.mod.SettingsPromptDialog, {
    open: true,
    title: "压缩提示词",
    value: "custom body",
    defaultValue: "default body",
    onOpenChange: () => {},
    onSave: () => {},
  });
  const dlg = findTreeNodes(tree, n => n.type === dlgHarness.env.ContainerDialog)[0];
  assert.equal(dlg?.props.viewportClassName, "p-3", "弹窗视口须保留 12px 外边距以对齐基线");
  assert.match(dlg?.props.className ?? "", /w-\[min\(700px,100%\)\]/, "弹窗宽度须对齐基线 min(700px, calc(100% - 24px))");
  assert.equal(dlg?.props.headerClassName, "px-4 py-3", "弹窗头部内边距须对齐基线 12px 16px");
  assert.equal(dlg?.props.bodyClassName, "gap-2 px-4 py-3", "弹窗正文内边距须对齐基线 12px 16px");
  assert.equal(dlg?.props.footerClassName, "gap-3 bg-transparent px-4 pt-3 pb-4", "弹窗底栏须对齐基线透明背景与 12px 16px 16px 内边距");

  const cancelBtn = findTreeNodes(dlg?.props.footer, n => n.type === dlgHarness.env.Button && n.props?.["aria-label"] === "取消编辑")[0];
  assert.equal(cancelBtn?.props.variant, "text", "取消按钮须对齐基线 text 变体");
  assert.equal(cancelBtn?.props.size, "md", "取消按钮须对齐 md 尺寸");

  const ta = findTreeNodes(tree, n => n.type === TextareaSym)[0];
  assert.equal(ta?.props.mono, true, "编辑框须使用等宽字体");
  assert.equal(ta?.props.spellCheck, false, "编辑框须关闭拼写检查");
  assert.match(ta?.props.className ?? "", /h-\[clamp\(140px,40dvh,360px\)\].*\bmin-h-0\b.*\bresize-none\b/, "编辑框须限定 clamp 高度并禁止拖拽缩放");

  const details = findTreeNodes(tree, n => n.type === "details")[0];
  assert.match(details?.props.className ?? "", /\bmt-2\b.*\btext-\[0\.85714rem\]\b/, "默认模板折叠区须对齐基线无外框布局");
  const summary = findTreeNodes(details, n => n.type === "summary")[0];
  assert.equal(collectTreeText(summary), "默认提示词", "默认预览摘要须对齐基线「默认提示词」");
});

test("SettingsPage 返回键仲裁：后台 hidden/inert 工作区与侧栏裸 listbox 不拦截 elves-native-back 与 Escape，真实可见浮层仍拦截", async () => {
  const restoreBackGlobals = saveGlobalProps("window", "document", "useOverlayStore");
  const winListeners = new Map();
  let queryNodes = [];
  const lastSelectors = [];

  const mockWindow = {
    matchMedia: () => ({ matches: false }),
    addEventListener(type, fn) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  const mockDocument = {
    activeElement: null,
    querySelector: () => null,
    querySelectorAll(selector) {
      lastSelectors.push(selector);
      return queryNodes;
    },
  };

  globalThis.window = mockWindow;
  globalThis.document = mockDocument;
  const dispatchCaptured = (type, extra = {}) => {
    const event = {
      type,
      defaultPrevented: false,
      isComposing: false,
      stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopImmediatePropagation() {
        this.stopped = true;
      },
      ...extra,
    };
    for (const fn of [...(winListeners.get(type) ?? [])]) {
      fn(event);
    }
    return event;
  };

  const makeEl = ({ selectorHits = [], closestHit = null } = {}) => ({
    selectorHits,
    closest(sel) {
      return closestHit && sel.includes(closestHit) ? {} : null;
    },
  });

  const globals = {
    ...createSettingsPageHarnessGlobals(navMod),
    useOverlayStore: {
      getState: () => ({ hasOpenOverlay: () => false }),
    },
  };
  const settingsHarness = await createNodeTsxHarness("apps/elves-workspace/src/pages/settings/SettingsPage.tsx", globals);
  let backCalls = 0;
  try {
    const { mockBridge, mockAdapters } = createSettingsPageMockEnv({ isAndroidContainer: true, scope: "scope-back" });
    settingsHarness.render(settingsHarness.mod.SettingsPage, {
      initialPage: "general",
      mobileOverlay: true,
      runtimeBridge: mockBridge,
      adapters: mockAdapters,
      onBack: () => {
        backCalls += 1;
      },
    });
    assert.ok((winListeners.get("elves-native-back")?.size ?? 0) > 0, "SettingsPage 须在 window 捕获阶段监听 elves-native-back");

    // 1) 后台 [hidden]/[inert]/[aria-hidden="true"] 祖先内的元素不拦截返回键
    queryNodes = [makeEl({ closestHit: "[hidden]" }), makeEl({ closestHit: "[inert]" }), makeEl({ closestHit: '[aria-hidden="true"]' })];
    const backEv1 = dispatchCaptured("elves-native-back");
    assert.equal(backEv1.defaultPrevented, true, "后台 hidden/inert/aria-hidden 元素不得拦截 elves-native-back");
    assert.equal(backEv1.stopped, true);
    assert.equal(backCalls, 1, "首次按返回键须立即触发 onBack");
    assert.ok(lastSelectors.length > 0, "hasActiveDomOverlay 须使用 querySelectorAll 查询候选浮层");
    assert.doesNotMatch(lastSelectors[0], /(?:^|,\s*)\[role="listbox"\]/, "选择器不得直接匹配常驻侧栏裸 [role='listbox']");
    assert.match(lastSelectors[0], /\[data-base-ui-portal\] \[role="listbox"\]/, "选择器须继续匹配 Portal 内的下拉 listbox");
    assert.match(lastSelectors[0], /\.elves-menu-popup \[role="listbox"\]/, "选择器须继续匹配 .elves-menu-popup 内的下拉 listbox");

    // 2) 桌面端 Escape 同样不被后台隐藏/inert 工作区拦截
    const escEv1 = dispatchCaptured("keydown", { key: "Escape" });
    assert.equal(escEv1.defaultPrevented, true, "后台 hidden/inert 元素不得拦截 Escape");
    assert.equal(backCalls, 2);

    // 3) 真实可见浮层仍拦截返回键与 Escape
    queryNodes = [makeEl({ closestHit: null })];
    const backEv2 = dispatchCaptured("elves-native-back");
    assert.equal(backEv2.defaultPrevented, false, "真实可见浮层打开时 elves-native-back 须礼让浮层");
    const escEv2 = dispatchCaptured("keydown", { key: "Escape" });
    assert.equal(escEv2.defaultPrevented, false, "真实可见浮层打开时 Escape 须礼让浮层");
    assert.equal(backCalls, 2);

    // 4) WorkspaceApp 仅在会话页激活时向 useShellGlobalInput 传入 mobileSidebarOpen，且切进设置页仍保留 mobileDrawerOpen
    const workspaceAppSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
    assert.match(
      workspaceAppSrc,
      /mobileSidebarOpen:\s*isSessionsActive\s*&&\s*useSidebarDrawer\s*&&\s*mobileDrawerOpen/,
      "WorkspaceApp 传入 useShellGlobalInput 的 mobileSidebarOpen 须限定 isSessionsActive",
    );
    assert.match(
      workspaceAppSrc,
      /if\s*\(\s*resolved\s*!==\s*"settings"\s*&&\s*resolved\s*!==\s*"sessions"\s*\)\s*\{\s*setMobileDrawerOpen\(false\);\s*\}/,
      "切进设置页时仍须保留 mobileDrawerOpen，避免滑入及返回会话期间露出正文",
    );
  } finally {
    settingsHarness.unmount();
    restoreBackGlobals();
  }
});

test("设置导航：未选中项悬停用底色标出当前项且限可用项，选中项只保留选中底色（DESIGN.md 第 43.1 条）", async () => {
  const { SettingsNavSidebar } = await loadTsxModuleExports("apps/elves-workspace/src/pages/settings/shared/SettingsNavSidebar.tsx", ["SettingsNavSidebar"], {
    Button: "Button",
    Icon: "Icon",
    getSettingsPageAvailability: navMod.getSettingsPageAvailability,
  });
  const navContext = { isAndroidContainer: false, connected: true, fromLogin: false, capabilities: {} };
  const tree = SettingsNavSidebar({
    groups: navMod.getVisibleSettingsNavGroups(navContext),
    currentPage: "appearance",
    navContext,
    fromLogin: false,
    showBackAction: false,
    mobileOverlay: false,
    onSelectPage() {},
    onPreloadPage() {},
    onRequestBack() {},
  });
  const items = findTreeNodes(tree, n => n.type === "button" && Boolean(n.props?.["data-settings-page"]));
  const selected = items.filter(n => n.props["aria-current"] === "page");
  const others = items.filter(n => n.props["aria-current"] !== "page");
  assert.equal(selected.length, 1);
  assert.ok(others.length > 1, `应渲染多个未选中导航项，实得 ${others.length}`);
  for (const item of others) {
    assert.match(item.props.className, /(?:^|\s)hover:enabled:bg-hover(?:\s|$)/, `${item.props["data-settings-page"]} 未选中时悬停须显示底色，且只限可用项`);
  }
  assert.doesNotMatch(selected[0].props.className, /(?:^|\s)hover:/, "选中项不得被悬停底色覆盖");
});

test("SettingsNavSidebar 手机端分组间距 12px 且导航按钮右侧内边距 0px，不影响桌面端布局", () => {
  const navSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/shared/SettingsNavSidebar.tsx"), "utf8");
  assert.match(navSrc, /gap-\[28px\]/, "桌面端分组间距须保持 28px");
  assert.match(navSrc, /max-\[760px\]:gap-3\b/, "手机端分组间距须为 12px（gap-3）");
  assert.match(navSrc, /max-\[760px\]:px-1\b/, "手机端外层导航容器水平内边距须保持 4px（px-1）");
  assert.doesNotMatch(navSrc, /max-\[760px\]:gap-6\b/, "手机端不得保留旧的 24px 分组间距");
  assert.match(navSrc, /px-2\.5 py-\[7px\]/, "桌面端导航按钮内边距须保持不变");
  assert.match(navSrc, /max-\[760px\]:py-2 max-\[760px\]:pr-0 max-\[760px\]:pl-1\.5\b/, "手机端导航按钮须保留左 6px 与上下 8px，右侧内边距为 0px");
});

test("会话实例设置缓存失效：remote/settingsChanged 更高版本须穿透 60s 热缓存并中止在途旧读取，同版本回显不误删缓存", async () => {
  const fingerprints = {
    "antigravity:local": { id: "antigravity:local", backend: "antigravity", environmentId: "local", executable: "agy.exe", installed: true },
    "codex:local": { id: "codex:local", backend: "codex", environmentId: "local", executable: "codex.exe", installed: true },
  };
  let readCount = 0;
  let blockRead = false;
  let startedResolve = null;
  let abortedInflight = false;
  let nextAgyPayload = {
    ok: true,
    instanceId: "antigravity:local",
    backend: "antigravity",
    section: "general",
    installed: true,
    readOnly: false,
    settingsEpoch: "ep-1",
    instanceRevision: 10,
    revision: "rev-1",
    preferenceRevision: "pref-1",
    connection: { mode: "account", authenticated: true, email: "junes@example.com", plan: null, canConfigureApi: false, canLogin: false, canLogout: true },
    settings: {},
  };

  const adapter = instAdapterMod.createInstanceSettingsAdapter(
    {
      get: async () => {
        throw new Error("unexpected GET");
      },
      post: async (apiPath, body, opts) => {
        assert.equal(apiPath, "/api/settings/instance");
        readCount += 1;
        if (body.instanceId === "codex:local") {
          return {
            ok: true,
            instanceId: "codex:local",
            backend: "codex",
            section: "general",
            installed: true,
            readOnly: false,
            settingsEpoch: "ep-1",
            instanceRevision: 10,
            revision: "rev-codex-1",
            preferenceRevision: "pref-codex-1",
            connection: {
              mode: "account",
              authenticated: true,
              email: "codex@example.com",
              plan: "Plus",
              canConfigureApi: false,
              canLogin: false,
              canLogout: true,
            },
            settings: { todo: true, memories: true, multiAgent: false, goals: false },
          };
        }
        if (blockRead && opts?.signal) {
          startedResolve?.();
          startedResolve = null;
          return await new Promise((_resolve, reject) => {
            opts.signal.addEventListener("abort", () => {
              abortedInflight = true;
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          });
        }
        return nextAgyPayload;
      },
    },
    {
      getScope: () => "scope-sub-badge",
      getEpoch: () => "ep-1",
      resolveInstance: id => fingerprints[id] ?? null,
    },
  );

  // 1) 预热缓存：Antigravity 暂缺订阅等级，Codex 正常缓存
  const initialAgy = await adapter.readInstanceSettings("antigravity:local", "general");
  assert.equal(initialAgy.connection.plan, null);
  await adapter.readInstanceSettings("codex:local", "general");
  assert.equal(readCount, 2);

  // 2) 同 epoch 且 instanceRevision <= 缓存版本（保存回显）不得误标脏
  adapter.handleSharedSettingsChange({ instance: true, instanceId: "antigravity:local", epoch: "ep-1", instanceRevision: 10 });
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.fresh, true);
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.blocked, false);
  await adapter.readInstanceSettings("antigravity:local", "general");
  assert.equal(readCount, 2, "同版本事件回显不得触发冗余重读");

  // 3) 其他实例的更高版本事件不影响 Antigravity 缓存
  adapter.handleSharedSettingsChange({ instance: true, instanceId: "codex:local", epoch: "ep-1", instanceRevision: 11 });
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.fresh, true);
  assert.equal(adapter.peekInstanceSettings("codex:local", "general")?.fresh, false);

  // 4) Antigravity 在 60s 窗口内收到更高 instanceRevision 事件：立即标脏、中止在途旧读取，并拉到最新 Ultra
  blockRead = true;
  const inflightStarted = new Promise(resolve => {
    startedResolve = resolve;
  });
  const staleInflight = adapter.readInstanceSettings("antigravity:local", "general", { bypassFresh: true }).catch(err => err);
  await inflightStarted;
  blockRead = false;
  nextAgyPayload = {
    ...nextAgyPayload,
    instanceRevision: 12,
    connection: { ...nextAgyPayload.connection, plan: "Ultra" },
  };
  adapter.handleSharedSettingsChange({ instance: true, instanceId: "antigravity:local", epoch: "ep-1", instanceRevision: 12 });
  const staleErr = await staleInflight;
  assert.equal(abortedInflight, true, "收到更高版本实例变更事件须中止在途旧请求");
  assert.equal(staleErr?.name, "AbortError");
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.fresh, false);
  assert.equal(adapter.peekInstanceSettings("antigravity:local", "general")?.blocked, true);

  const refreshed = await adapter.readInstanceSettings("antigravity:local", "general");
  assert.equal(refreshed.connection.plan, "Ultra", "失效后下次读取须绕过 60s 热缓存拿到补齐后的订阅等级");
  assert.equal(refreshed.instanceRevision, 12);

  // 5) 接线守卫：SettingsPage 与 InstanceRuntimeCard 均须转发变更并跳过已覆盖版本的冗余刷新
  const settingsPageSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/SettingsPage.tsx"), "utf8");
  const cardSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/instances/InstanceRuntimeCard.tsx"), "utf8");
  assert.match(settingsPageSrc, /adapters\.instance\.handleSharedSettingsChange\?\.\(change\);/, "SettingsPage 须在共享设置订阅中转发实例变更以失效后台缓存");
  assert.match(cardSrc, /instanceAdapter\.handleSharedSettingsChange\?\.\(change\);/, "InstanceRuntimeCard 须幂等调用 handleSharedSettingsChange");
  assert.match(cardSrc, /if\s*\(cached\?\.fresh\s*&&\s*!cached\.blocked\)\s*return;/, "InstanceRuntimeCard 在缓存已覆盖当前版本时须跳过冗余重读");
});
