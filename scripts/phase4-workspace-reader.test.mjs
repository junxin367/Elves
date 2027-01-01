import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  classTokensFromText as classTokensArrayFromText,
  collectStaticStrings,
  findAstNodes,
  getExportedNames,
  getImportSources as getImportSourcesArray,
  getJsxAttr as getJsxOpeningAttr,
  getJsxClassTokens as getJsxOpeningClassTokens,
  getJsxStaticAttrText as getJsxOpeningStaticAttrText,
  getMemberPath,
  getObjProp as getObjectProp,
  hasAstNode,
  jsxNameOf as jsxNameOfNode,
  parseTsxFile,
  stripModuleSyntaxWithAst as stripModuleSyntaxAst,
  unwrapTsExpr,
  walkAst,
} from "./harness-ast.mjs";
import { loadHarnessCss, loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const READER_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader");
const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
const pierreDiffMod = await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreDiff.ts");
const { createReaderController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
const mediaRegistryMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/media/activeMediaRegistry.ts");
const { buildWorkspaceTargetMenuDescriptors } = await importWorkspaceModule("assets/harness/core/object-capabilities.js");

const _compiledTsxCache = new Map();

function parseSourceAst(absPath) {
  const parsed = parseTsxFile(absPath);
  return { source: parsed.sourceText, program: parsed.program, comments: parsed.comments, lineCount: parsed.lineStarts.length };
}

function astNodeText(source, node) {
  return node ? source.slice(node.start, node.end) : "";
}

const openingOf = node => (node?.type === "JSXElement" ? node.openingElement : node?.type === "JSXOpeningElement" ? node : null);
const jsxNameOf = node => jsxNameOfNode(openingOf(node)?.name);
const getJsxAttr = (openingOrEl, attrName) => getJsxOpeningAttr(openingOf(openingOrEl), attrName);
const getJsxClassTokens = openingOrEl => getJsxOpeningClassTokens(openingOf(openingOrEl));
const classTokensFromText = text => new Set(classTokensArrayFromText(text));
const hasAllTokens = (tokenSet, expected) => expected.every(tok => tokenSet.has(tok));
const getImportSources = program => new Set(getImportSourcesArray(program));
const stripModuleSyntaxWithAst = (code, filePath) => stripModuleSyntaxAst(code, filePath).code;

function getJsxStaticAttrString(openingOrEl, attrName) {
  const opening = openingOf(openingOrEl);
  const attr = getJsxOpeningAttr(opening, attrName);
  return attr?.value ? getJsxOpeningStaticAttrText(opening, attrName) : null;
}

function findNamedFnOrVar(program, name) {
  let found = null;
  walkAst(program, node => {
    if (found) return false;
    if (node.type === "FunctionDeclaration" && node.id?.name === name) {
      found = node;
      return false;
    }
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && node.id.name === name) {
      found = node.init;
      return false;
    }
  });
  return found;
}

async function compileTsxBodyCached(absPath, { pragma = "__h", pragmaFrag = "__Frag" } = {}) {
  const mtimeMs = statSync(absPath).mtimeMs;
  const cacheKey = `${absPath}::${pragma}::${pragmaFrag}`;
  const cached = _compiledTsxCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs) return cached.bodyCode;
  const { transformWithOxc } = await import("vite");
  const src = readFileSync(absPath, "utf8");
  const transformed = await transformWithOxc(src, absPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma, pragmaFrag },
  });
  const bodyCode = stripModuleSyntaxWithAst(transformed.code, absPath);
  _compiledTsxCache.set(cacheKey, { mtimeMs, bodyCode });
  return bodyCode;
}

function createStubComponents(names) {
  const result = {};
  for (const name of names) {
    result[name] = Object.assign(props => ({ type: name, props }), { displayName: name });
  }
  return result;
}

function createReaderListStubGlobals(fileIconStub = Object.assign(props => ({ type: "FileIcon", props }), { displayName: "FileIcon" })) {
  return {
    SearchInput: Object.assign(props => ({ type: "SearchInput", props }), { displayName: "SearchInput" }),
    FileIcon: fileIconStub,
    useVirtualizer: ({ count }) => ({
      getTotalSize: () => count * 30,
      getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: `r-${index}`, start: index * 30 })),
      measureElement: () => {},
    }),
    createVisibleVirtualizerGuards: h => ({ measureElement: () => h, observeElementRect: () => {}, observeElementOffset: () => {} }),
    useDeferredOverscan: (_active, _resetKey, _initial, expanded) => expanded,
  };
}

function createReaderHooksHarness(exportsList) {
  return createTsxHarness("useReaderHooks.ts", exportsList, {
    useLayoutEffect: () => {},
    createPanelPushController: () => ({}),
    createReaderResizeSessionController: () => ({}),
    useMobileReaderHistoryBack: () => ({ backPending: false, requestBack() {} }),
    ...readerStoreMod,
  });
}

async function createFileDetailViewHarness(extraScope = {}) {
  const [readerHelpersMod, readerCtrlMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts"),
  ]);
  return createTsxHarness("ReaderContentViews.tsx", ["FileDetailView"], {
    ...readerStoreMod,
    ...readerHelpersMod,
    ...readerCtrlMod,
    ...createStubComponents([
      "Segmented",
      "FileIcon",
      "MarkdownView",
      "FileEntryTrailingMeta",
      "ArchiveHeaderActions",
      "ArchiveHeaderMeta",
      "ArchiveTreePreviewer",
      "ImageFilePreviewer",
      "MediaFilePreviewer",
      "RichDocumentHeaderActions",
      "RichDocumentHeaderMeta",
      "RichDocumentPreviewer",
      "SpreadsheetPreviewer",
      "DirectoryPreviewBody",
      "TabSearchD1Layer",
      "MatchTickRail",
      "SharedImageLightbox",
    ]),
    ...createNoopFunctions([
      "useLayoutEffect",
      "applyTextWindowLayoutSync",
      "maybeAutofillShortTextViewport",
      "observeVisibleVirtualRect",
      "observeVisibleVirtualOffset",
    ]),
    measureVisibleCodeRowElement: (_el, h) => h,
    createVisibleVirtualizerGuards: h => ({ measureElement: () => h, observeElementRect: () => {}, observeElementOffset: () => {} }),
    createCappedVisibleVirtualOffsetObserver: () => () => {},
    useDeferredOverscan: (_active, _resetKey, _initial, expanded) => expanded,
    copyClipboardText: () => Promise.resolve(),
    useVirtualizer: () => ({ getTotalSize: () => 0, getVirtualItems: () => [], measure() {}, measureElement() {}, scrollToIndex() {} }),
    buildFileCodeHighlightKey: () => "",
    createFileCodeHighlightDriver: () => ({ subscribe: () => () => {}, sync() {} }),
    getHighlightedLineTokens: () => null,
    useTextIndex: () => ({ length: 0, widest: 0, pending: false, get: () => "" }),
    extractCodeSelectionQuote: () => null,
    TEXT_WINDOW_AUTOLOAD_THRESHOLD_PX: 240,
    executeTextWindowAutoLoad: () => false,
    useRestoredScrollTop: () => ({ ref: { current: null }, handleScroll() {} }),
    computeArchiveHeaderState: () => null,
    computeRichDocumentHeaderState: () => null,
    createPreviewControlsScrollController: () => ({ reset() {}, dispose() {} }),
    useFileLineHeight: () => 20,
    computeVirtualSourceHeightPx: h => h + 16,
    computeVirtualSourceRowTranslateY: ({ rowStart }) => rowStart,
    isVirtualSourceHeightCapped: () => false,
    mapDomScrollTopToVirtual: top => top,
    useTabSearchStore: { getState: () => ({ stepMatch: () => {} }) },
    useFileDetailTabSearch: () => ({
      isSearching: false,
      canSearch: false,
      entry: { open: false, query: "", revealSeq: 0 },
      total: 0,
      error: null,
      placeholder: "",
      scopeAction: null,
      ticks: [],
      clampedActiveIndex: 0,
      spreadsheetSearchResult: null,
      lineSearchResult: null,
      onClose: () => {},
    }),
    renderSourceLineWithSearchHits: ({ line, lineText }) => line ?? lineText,
    ...extraScope,
  });
}

function assertVideoErrorHidden(harness, tree, message) {
  assert.equal(
    String(harness.find(tree, n => String(n.props?.className ?? "").includes("file-video-error")).props.className).includes("is-visible"),
    false,
    message,
  );
}

function buildReaderTabBarBaseProps(overrides = {}) {
  return {
    tabBarScrollLeft: 0,
    panelOpen: true,
    onSelectTab: () => {},
    onCloseTab: () => {},
    onCloseOtherTabs: () => {},
    onCloseTabsToLeft: () => {},
    onCloseTabsToRight: () => {},
    onCloseAllTabs: () => {},
    onHidePanel: () => {},
    onScrollLeftChange: () => {},
    ...overrides,
  };
}

function createNoopFunctions(names) {
  const result = {};
  for (const name of names) {
    result[name] = () => {};
  }
  return result;
}
const {
  CHANGES_CACHE_MEMORY_LIMIT_BYTES,
  HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX,
  HTML_PREVIEW_MAX_KEPT_ALIVE,
  HTML_PREVIEW_SANDBOX,
  READER_DEFAULT_WIDTH,
  READER_MAX_WIDTH,
  READER_MIN_WIDTH,
  READER_MOBILE_BREAKPOINT_PX,
  READER_PANEL_WIDTH_STORAGE_KEY,
  TEXT_WINDOW_MAX_RETAINED_BYTES,
  buildArchiveTree,
  buildSessionScopeKey,
  buildTabDedupeKey,
  clampReaderWidth,
  collectKeptAliveHtmlPreviewTabs,
  computeLiveElapsedMs,
  computeTextWindowNavigation,
  createChangesLruCache,
  createReaderStore,
  deriveTabTitle,
  formatChangesSummaryLine,
  formatCompressionRatio,
  formatDurationCompact,
  formatGitBranchLabel,
  formatMissingChangeMessage,
  formatSubagentStatusText,
  groupChangesByRepository,
  isHtmlFilePath,
  isMarkdownFilePath,
  isSafeHtmlPreviewUrl,
  isSafeImageSourceUrl,
  isSafeMediaStreamUrl,
  mergeSideSessionMenuSnapshot,
  mergeTextWindowSegment,
  normalizeReaderPath,
  resolveFilePreviewKind,
  resolveSideThreadStatusBadge,
  sortSubagentsByRecent,
} = readerStoreMod;

function liveFixture(t, request) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10000 });
  const store = createReaderStore({ storage: null });
  const calls = [];
  const reader = createReaderController({
    readerStore: store,
    getCapabilities: () => ({ workspaceChangesLive: true, workspaceFilesLive: true }),
    transport: {
      request: async (path, opts) => {
        calls.push({ path, ...opts });
        return request(path, opts.body, calls.length);
      },
    },
  });
  const api = store.getState();
  api.setActiveSessionScope("thread:a");
  const stop = reader.startLiveRefresh();
  t.after(() => {
    stop();
    reader.dispose();
  });
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const notify = watchId => reader.handleReaderEvent({ method: "workspace/changed", params: { watchId } });
  const tab = id => store.getState().sessions["thread:a"].tabs.find(item => item.id === id);
  return { reader, api, calls, tick, notify, tab };
}

test("阅读器静默复核：按目录过滤通知、续订超过 45 秒、隐藏停读和切回补读", async t => {
  const { reader, api, calls, tick, notify, tab } = liveFixture(t, (_path, _body, n) => ({
    watchId: "root",
    watchIntervalMs: 15000,
    revision: "v1",
    files: [{ path: "foo" }],
    notModified: n !== 1,
  }));
  const id = await reader.openChangesTab({ threadId: "a" });
  const initial = tab(id);
  notify("other");
  await tick(1000);
  assert.equal(calls.length, 1);
  for (let i = 0; i < 4; i++) await tick(15000);
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1).body.ifRevision, "v1");
  assert.strictEqual(tab(id), initial);
  api.setPanelOpen(false);
  notify("root");
  await tick(60000);
  assert.equal(calls.length, 5);
  api.setPanelOpen(true);
  await tick(500);
  assert.equal(calls.length, 6);
  assert.equal(calls.at(-1).body.fresh, true);
  notify("root");
  notify("root");
  await tick(500);
  assert.equal(calls.length, 7);
});

test("阅读器静默复核：文件按原始来源读取，切走中止，迟到响应不能回写", async t => {
  let finish;
  const { api, reader, notify, tick, calls, tab } = liveFixture(t, (_path, _body, n) =>
    n === 2
      ? new Promise(resolve => {
          finish = resolve;
        })
      : { watchId: "dir", watchIntervalMs: 5000, path: "a.txt", text: String(n), kind: "text", fileVersion: "version" },
  );
  const id = await reader.openFileTab({ threadId: "a", sourceThreadId: "child" }, "a.txt");
  await tick(5000);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.threadId, "child");
  assert.equal(calls[1].body.ifFileVersion, "version");
  assert.equal(tab(id).loadState, "ready");
  api.openTab({ kind: "launcher" });
  assert.equal(calls[1].signal.aborted, true);
  finish({ kind: "text", text: "late" });
  notify("dir");
  await tick(500);
  assert.equal(tab(id).fileData.text, "1");
  api.selectTab(id);
  await tick(500);
  assert.equal(tab(id).fileData.text, "3");
  reader.handleReaderEvent({ method: "turn/completed", params: { threadId: "other" } });
  await tick(500);
  assert.equal(calls.length, 3);
  reader.handleReaderEvent({ method: "item/completed", params: { threadId: "child", item: { type: "commandExecution" } } });
  await tick(500);
  assert.equal(tab(id).fileData.text, "4");
});

test("阅读器静默复核：展开目录独立核对，收起后停止，跨项目不借用主会话", async t => {
  const { api, reader, tick, tab, notify, calls } = liveFixture(t, (_, body, n) => {
    if (!body.path && body.ifRevision === "root") return { watchId: "dir", notModified: true, revision: "root" };
    const item = body.path ? { path: `src/${n}.ts`, name: `${n}.ts`, kind: "file" } : { path: "src", name: "src", kind: "directory" };
    return { watchId: "dir", revision: body.path ? String(n) : "root", files: [item] };
  });
  const id = await reader.openFilesTab({ threadId: "a", sourceProjectId: "project-x" });
  api.updateTab(id, { expandedDirs: ["src"], scrollTop: 100, filterQuery: "ts" });
  await tick(500);
  assert.deepEqual(
    calls.map(call => call.body.path),
    ["", "", "src"],
  );
  assert.ok(calls.every(call => call.body.projectId === "project-x" && !call.body.threadId));
  assert.equal(tab(id).filesData[0].children[0].path, "src/3.ts");
  notify("dir");
  await tick(500);
  assert.equal(tab(id).filesData[0].children[0].path, "src/5.ts");
  assert.equal(tab(id).scrollTop, 100);
  assert.equal(tab(id).filterQuery, "ts");
  api.updateTab(id, { expandedDirs: [] });
  notify("dir");
  await tick(500);
  assert.equal(calls.filter(call => call.body.path === "src").length, 2);
});

test("阅读器静默复核：只刷新当前 Diff，在途事件只追加一次核对，换授权释放", async t => {
  let finish;
  const { reader, api, calls, tick, notify, tab } = liveFixture(t, (_, body, n) => {
    if (n === 3)
      return new Promise(resolve => {
        finish = resolve;
      });
    return { watchId: "git", watchIntervalMs: 15000, revision: `v${n}`, diff: `line-${n}`, path: body.path, files: [] };
  });
  const list = await reader.openChangesTab({ threadId: "a" });
  const diff = await reader.openDiffTab({ threadId: "a" }, { path: "test.ts", section: "staged", repository: "lib" });
  notify("git");
  await tick(500);
  notify("git");
  notify("git");
  await tick(500);
  assert.equal(calls.length, 3);
  finish({ watchId: "git", watchDirty: true, revision: "v3", diff: "before" });
  await tick(0);
  await tick(500);
  assert.equal(calls.length, 4);
  assert.equal(calls[3].body.repository, "lib");
  assert.equal(calls[3].body.section, "staged");
  assert.equal(tab(diff).diffData.diffText, "line-4");
  assert.equal(tab(list).changesMeta.revision, "v1");
  api.selectTab(list);
  await tick(500);
  assert.equal(tab(list).changesMeta.revision, "v5");
  reader.handleAuthChanged(10);
  await tick(60000);
  assert.equal(calls.length, 5);
});

test("阅读器静默复核：关联通知更新子智能体，任务详情跟进原生输出，结束后降频", async t => {
  const { reader, api, calls, tick, tab } = liveFixture(t, (url, body, n) => {
    if (url.endsWith("relatedThreads")) return { threadId: body.threadId, subagents: [], completedSubagents: [{ id: "child", status: "completed" }] };
    if (url.endsWith("backgroundTaskRecords")) return { threadId: "a", records: [{ id: "cmd", status: "completed" }] };
    return { threadId: body.threadId, task: { id: body.taskId, status: n === 4 ? "completed" : "running", output: `result-${n}` } };
  });
  const agents = api.openTab({
    kind: "subagents",
    subagentsData: { threadId: "a", subagents: [{ id: "child", status: "active" }], completedSubagents: [], loadedAtMs: 0 },
  });
  reader.handleReaderEvent({ method: "remote/relatedThreadsChanged", params: { threadId: "a" } });
  await tick(500);
  assert.equal(tab(agents.tab.id).subagentsData.completedSubagents[0].id, "child");
  const records = api.openTab({ kind: "records", taskRecordsData: { threadId: "a", records: [] } });
  await tick(500);
  assert.equal(tab(records.tab.id).taskRecordsData.records[0].id, "cmd");
  const detail = api.openTab({ kind: "task", taskId: "cmd", taskDetailData: { id: "cmd", status: "running" } });
  await tick(500);
  assert.equal(tab(detail.tab.id).taskDetailData.output, "result-3");
  await tick(2000);
  assert.equal(tab(detail.tab.id).taskDetailData.status, "completed");
  await tick(3000);
  assert.equal(calls.length, 4);
});

test("测试 1：按会话与新建项目独立保留标签、选中项、显隐、宽度、标签栏滚动及阅读位置", () => {
  const store = createReaderStore();
  const scopeA = buildSessionScopeKey({ threadId: "thread-a" });
  const scopeB = buildSessionScopeKey({ threadId: "thread-b" });
  const proj1 = buildSessionScopeKey({ projectId: "proj-1", creating: true });
  const proj2 = buildSessionScopeKey({ projectId: "proj-2", creating: true });

  assert.equal(scopeA, "thread:thread-a");
  assert.equal(scopeB, "thread:thread-b");
  assert.equal(proj1, "new:proj-1");
  assert.equal(proj2, "new:proj-2");
  assert.equal(buildSessionScopeKey({}), null);

  // 会话 A：打开 2 个文件，选中第 1 个，调宽到 640px，记录阅读位置与标签栏滚动，然后主动隐藏面板
  store.getState().setActiveSessionScope(scopeA);
  const a1 = store.getState().openTab({ kind: "file", path: "src/one.ts" });
  const a2 = store.getState().openTab({ kind: "file", path: "src/two.ts" });
  assert.ok(a1 && a2);
  store.getState().selectTab(a1.tab.id);
  store.getState().setPanelWidth(640);
  store.getState().setTabScrollTop(a1.tab.id, 312);
  store.getState().setTabScrollTop(a2.tab.id, 88);
  store.getState().setTabBarScrollLeft(120);
  store.getState().setPanelOpen(false);

  // 切到会话 B：独立展开、独立宽度 420px、独立阅读位置，绝不覆写会话 A
  store.getState().setActiveSessionScope(scopeB);
  const b1 = store.getState().openTab({ kind: "file", path: "src/other.ts" });
  assert.ok(b1);
  store.getState().setPanelWidth(420);
  store.getState().setTabScrollTop(b1.tab.id, 95);
  store.getState().setTabBarScrollLeft(30);

  // 切到新建项目 1 与新建项目 2：各自完全隔离
  store.getState().setActiveSessionScope(proj1);
  const p1 = store.getState().openTab({ kind: "files" });
  assert.ok(p1);
  store.getState().setTabScrollTop(p1.tab.id, 210);

  store.getState().setActiveSessionScope(proj2);
  assert.equal(store.getState().sessions[proj2], undefined, "新切换的新建项目不应串用其他项目标签");
  const p2 = store.getState().openTab({ kind: "changes" });
  assert.ok(p2);

  // 切回会话 A：完整恢复关闭态、2 个标签、选中第 1 个、宽度 640px、各标签 scrollTop 与标签栏滚动位置
  store.getState().setActiveSessionScope(scopeA);
  const restoredA = store.getState().sessions[scopeA];
  assert.ok(restoredA);
  assert.equal(restoredA.open, false, "会话 A 原先关闭态必须保留，不能被会话 B 的展开态覆盖");
  assert.equal(restoredA.tabs.length, 2);
  assert.equal(restoredA.activeTabId, a1.tab.id);
  assert.equal(restoredA.width, 640);
  assert.equal(restoredA.tabBarScrollLeft, 120);
  assert.equal(restoredA.tabs[0].scrollTop, 312);
  assert.equal(restoredA.tabs[1].scrollTop, 88);

  // 切回会话 B 与新建项目 1：全部原地恢复
  store.getState().setActiveSessionScope(scopeB);
  assert.equal(store.getState().sessions[scopeB].open, true);
  assert.equal(store.getState().sessions[scopeB].width, 420);
  assert.equal(store.getState().sessions[scopeB].tabs[0].scrollTop, 95);
  assert.equal(store.getState().sessions[scopeB].tabBarScrollLeft, 30);

  store.getState().setActiveSessionScope(proj1);
  assert.equal(store.getState().sessions[proj1].tabs.length, 1);
  assert.equal(store.getState().sessions[proj1].tabs[0].kind, "files");
  assert.equal(store.getState().sessions[proj1].tabs[0].scrollTop, 210);
});

test("测试 2：5 类标签共存、重复目标 dedupeKey 复用、Diff 仓库分区隔离与批量关闭行为", () => {
  const store = createReaderStore();
  store.getState().setActiveSessionScope("thread:main");

  const filesRes = store.getState().openTab({ kind: "files" });
  const changesRes = store.getState().openTab({ kind: "changes" });
  const fileRes = store.getState().openTab({ kind: "file", path: "src/app.ts" });
  const mdRes = store.getState().openTab({ kind: "file", path: "docs/guide.md" });
  const diffUnstaged = store.getState().openTab({ kind: "diff", path: "src/app.ts", repository: "web", section: "unstaged" });
  const diffStaged = store.getState().openTab({ kind: "diff", path: "src/app.ts", repository: "web", section: "staged" });
  const diffOtherRepo = store.getState().openTab({ kind: "diff", path: "src/app.ts", repository: "api", section: "unstaged" });
  const htmlRes = store.getState().openTab({
    kind: "html-preview",
    path: "temp/demo.html",
    htmlPreviewData: { path: "temp/demo.html", html: "<h1>Hello</h1>" },
  });
  const htmlSourceRes = store.getState().openTab({ kind: "file", path: "temp/demo.html", viewMode: "source", preferredSourceMode: true });

  assert.equal(filesRes.reused, false);
  assert.equal(changesRes.reused, false);
  assert.equal(mdRes.tab.viewMode, "preview", "无行号打开 Markdown 默认进入预览模式");
  assert.equal(htmlRes.tab.kind, "file", "HTML 预览与源码统一使用 file 标签");
  assert.equal(htmlRes.tab.viewMode, "preview", "HTML 预览模式打开时 viewMode 应为 preview");

  // 列表与所有详情同时共存（HTML 预览与源码复用同一标签，共 8 个独立标签）
  assert.equal(store.getState().sessions["thread:main"].tabs.length, 8);
  assert.ok(
    store.getState().sessions["thread:main"].tabs.some(t => t.kind === "files"),
    "打开详情不得关闭 files 列表",
  );
  assert.ok(
    store.getState().sessions["thread:main"].tabs.some(t => t.kind === "changes"),
    "打开详情不得关闭 changes 列表",
  );
  assert.equal(htmlSourceRes.reused, true, "同路径 HTML 切到源码必须复用原标签而非新开标签页");
  assert.equal(htmlSourceRes.tab.id, htmlRes.tab.id, "同路径 HTML 预览与源码必须在同一个标签内原地切换");
  assert.equal(htmlSourceRes.tab.viewMode, "source");
  assert.equal(htmlSourceRes.tab.htmlPreviewData, null, "同标签从 HTML 预览切到源码必须清空旧预览数据");
  assert.notEqual(diffUnstaged.tab.id, diffStaged.tab.id, "不同暂存分区 Diff 必须独立");
  assert.notEqual(diffUnstaged.tab.id, diffOtherRepo.tab.id, "不同仓库同名 Diff 必须独立");

  // 重复目标复用：不同斜杠/前导 ./ 归一化命中同一 dedupeKey，保留原 id 与原 scrollTop 并激活
  store.getState().setTabScrollTop(fileRes.tab.id, 420);
  const dupFile = store.getState().openTab({ kind: "file", path: "./src\\app.ts" });
  assert.equal(dupFile.reused, true);
  assert.equal(dupFile.tab.id, fileRes.tab.id);
  assert.equal(dupFile.tab.scrollTop, 420, "复用标签不得清空原阅读位置");
  assert.equal(store.getState().sessions["thread:main"].activeTabId, fileRes.tab.id);
  assert.equal(store.getState().sessions["thread:main"].tabs.length, 8);

  // Markdown 指定正整数行号重新打开时临时切入源码并记录行号
  const mdWithLine = store.getState().openTab({ kind: "file", path: "docs/guide.md", line: 24 });
  assert.equal(mdWithLine.reused, true);
  assert.equal(mdWithLine.tab.id, mdRes.tab.id);
  assert.equal(mdWithLine.tab.line, 24);
  assert.equal(mdWithLine.tab.viewMode, "source");

  // 重复打开同仓库同分区 Diff 复用
  const dupDiff = store.getState().openTab({ kind: "diff", path: "./src\\app.ts", repository: "web", section: "staged" });
  assert.equal(dupDiff.reused, true);
  assert.equal(dupDiff.tab.id, diffStaged.tab.id);

  // 验证关闭当前标签优先选中右侧相邻项
  store.getState().selectTab(mdRes.tab.id);
  store.getState().closeTab(mdRes.tab.id);
  assert.equal(store.getState().sessions["thread:main"].activeTabId, diffUnstaged.tab.id);

  // 验证右键批量关闭：关闭右侧
  store.getState().closeTabsToRight(diffUnstaged.tab.id);
  const afterCloseRight = store.getState().sessions["thread:main"].tabs.map(t => t.id);
  assert.deepEqual(afterCloseRight, [filesRes.tab.id, changesRes.tab.id, fileRes.tab.id, diffUnstaged.tab.id]);

  // 关闭其他
  store.getState().closeOtherTabs(fileRes.tab.id);
  assert.deepEqual(
    store.getState().sessions["thread:main"].tabs.map(t => t.id),
    [fileRes.tab.id],
  );
  assert.equal(store.getState().sessions["thread:main"].activeTabId, fileRes.tab.id);

  // 关闭全部后自动收起面板
  store.getState().closeAllTabs();
  assert.equal(store.getState().sessions["thread:main"].tabs.length, 0);
  assert.equal(store.getState().sessions["thread:main"].activeTabId, null);
  assert.equal(store.getState().sessions["thread:main"].open, false);
});

test("测试 3：切换会话与切换标签隐藏保活 HTML iframe（不卸载、不重建、不重载）", () => {
  const store = createReaderStore();

  // 会话 A 打开 HTML 预览与普通文件
  store.getState().setActiveSessionScope("thread:a");
  const htmlA = store.getState().openTab({
    kind: "html-preview",
    path: "demo/app.html",
    htmlPreviewData: { path: "demo/app.html", html: "<!doctype html><div id='state'>A</div>" },
  });
  const fileA = store.getState().openTab({ kind: "file", path: "README.md" });
  assert.ok(htmlA && fileA);

  // 在会话 A 切换到普通文件标签 + 隐藏面板：HTML 预览仍须留在保活集合且对象标识不变
  store.getState().selectTab(fileA.tab.id);
  store.getState().setPanelOpen(false);
  let kept = collectKeptAliveHtmlPreviewTabs(store.getState().sessions);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].scopeKey, "thread:a");
  assert.equal(kept[0].tab.id, htmlA.tab.id);
  assert.equal(kept[0].tab.createdAt, htmlA.tab.createdAt);

  // 切换到会话 B 并打开第二个 HTML 预览：两个会话的 iframe 均留在保活集合且顺序稳定
  store.getState().setActiveSessionScope("thread:b");
  const htmlB = store.getState().openTab({
    kind: "html-preview",
    path: "preview/report.html",
    htmlPreviewData: { path: "preview/report.html", html: "<!doctype html><div>B</div>" },
  });
  assert.ok(htmlB);

  kept = collectKeptAliveHtmlPreviewTabs(store.getState().sessions);
  assert.deepEqual(
    kept.map(item => `${item.scopeKey}::${item.tab.id}`),
    [`thread:a::${htmlA.tab.id}`, `thread:b::${htmlB.tab.id}`],
    "切换会话后旧会话的 HTML iframe 必须保持稳定 key 留在保活层，不卸载不重载",
  );

  // 切回会话 A 并切回 HTML 标签：同一标签实例原地恢复，绝不重新生成 id 或 reloadSeq
  store.getState().setActiveSessionScope("thread:a");
  store.getState().setPanelOpen(true);
  store.getState().selectTab(htmlA.tab.id);
  const recoveredA = store.getState().sessions["thread:a"].tabs.find(t => t.id === htmlA.tab.id);
  assert.ok(recoveredA);
  assert.equal(recoveredA.id, htmlA.tab.id);
  assert.equal(recoveredA.htmlPreviewData?.html, "<!doctype html><div id='state'>A</div>");
  assert.equal(recoveredA.htmlPreviewData?.reloadSeq, undefined);

  // 关闭会话 A 的 HTML 标签仅卸载会话 A，会话 B 的 HTML 预览不受影响
  store.getState().closeTab(htmlA.tab.id, "thread:a");
  kept = collectKeptAliveHtmlPreviewTabs(store.getState().sessions);
  assert.deepEqual(
    kept.map(item => `${item.scopeKey}::${item.tab.id}`),
    [`thread:b::${htmlB.tab.id}`],
  );
});

test("测试 4：更换授权与关闭页面彻底释放全部标签并中止全部在途 AbortController", () => {
  const store = createReaderStore();
  store.getState().setActiveSessionScope("thread:a");
  const tabA = store.getState().openTab({
    kind: "html-preview",
    path: "a.html",
    htmlPreviewData: { path: "a.html", html: "<p>A</p>" },
  });
  store.getState().setActiveSessionScope("thread:b");
  const tabB = store.getState().openTab({ kind: "file", path: "b.ts" });
  store.getState().setActiveSessionScope("new:proj-x");
  const tabP = store.getState().openTab({ kind: "files" });

  const reqA = store.getState().beginScopedRequest("thread:a", 1, tabA.tab.id);
  const reqB = store.getState().beginScopedRequest("thread:b", 1, tabB.tab.id);
  const reqP = store.getState().beginScopedRequest("new:proj-x", 1, tabP.tab.id);
  assert.equal(store.getState().getInFlightRequestCount(), 3);
  assert.equal(store.getState().isScopedRequestValid(reqA), true);
  assert.equal(store.getState().isScopedRequestValid(reqB), true);
  assert.equal(store.getState().isScopedRequestValid(reqP), true);

  // 4a. 更换授权：立即清空全部会话标签、清空保活 iframe 并中止全部在途请求
  const resetInfo = store.getState().resetForAuthChange(2);
  assert.equal(resetInfo.authEpoch, 2);
  assert.equal(resetInfo.abortedRequests, 3);
  assert.equal(store.getState().authEpoch, 2);
  assert.equal(Object.keys(store.getState().sessions).length, 0);
  assert.equal(collectKeptAliveHtmlPreviewTabs(store.getState().sessions).length, 0);
  assert.equal(store.getState().getInFlightRequestCount(), 0);
  assert.equal(reqA.signal.aborted, true);
  assert.equal(reqB.signal.aborted, true);
  assert.equal(reqP.signal.aborted, true);
  assert.equal(store.getState().isScopedRequestValid(reqA), false);
  assert.equal(store.getState().isScopedRequestValid(reqB), false);
  assert.equal(store.getState().isScopedRequestValid(reqP), false);

  // 4b. 重新打开多会话与在途请求后模拟关闭页面（disposeAllSessions）
  store.getState().setActiveSessionScope("thread:c");
  const tabC = store.getState().openTab({ kind: "changes" });
  const reqC1 = store.getState().beginScopedRequest("thread:c", 2, tabC.tab.id);
  const reqC2 = store.getState().beginScopedRequest("thread:c", 2);
  assert.equal(store.getState().getInFlightRequestCount(), 2);

  const disposeInfo = store.getState().disposeAllSessions();
  assert.equal(disposeInfo.abortedRequests, 2);
  assert.equal(store.getState().activeScopeKey, null);
  assert.equal(Object.keys(store.getState().sessions).length, 0);
  assert.equal(store.getState().getInFlightRequestCount(), 0);
  assert.equal(reqC1.signal.aborted, true);
  assert.equal(reqC2.signal.aborted, true);
  assert.equal(store.getState().isScopedRequestValid(reqC1), false);
  assert.equal(store.getState().isScopedRequestValid(reqC2), false);
});

test("测试 5：后台读取严格绑定原始 (scopeKey, authEpoch)，防借用当前活动会话身份并拦截过期回写", () => {
  const store = createReaderStore();
  store.getState().setActiveSessionScope("thread:a");
  const tabA = store.getState().openTab({ kind: "file", path: "README.md", loadState: "loading" });
  const tokenA = store.getState().beginScopedRequest("thread:a", store.getState().authEpoch, tabA.tab.id);

  // 异步请求在途期间切换到会话 B 并打开同名文件
  store.getState().setActiveSessionScope("thread:b");
  const tabB = store.getState().openTab({ kind: "file", path: "README.md", loadState: "ready", fileData: { path: "README.md", text: "B-DATA" } });

  // 令牌绑定身份始终固定为发起时的 (thread:a, epoch=1)，绝不随当前活动会话漂移
  assert.equal(tokenA.scopeKey, "thread:a");
  assert.equal(tokenA.authEpoch, 1);
  assert.equal(store.getState().isScopedRequestValid(tokenA), true);

  // 严禁借用当前活动会话身份：用 tokenA 试图写入当前活动会话 thread:b 或省略 scopeKey（默认落到当前 activeScopeKey=thread:b）均须被拒绝
  const crossWriteExplicit = store.getState().updateTab(tabB.tab.id, { fileData: { path: "README.md", text: "POISONED" } }, "thread:b", tokenA);
  const crossWriteImplicit = store.getState().updateTab(tabB.tab.id, { fileData: { path: "README.md", text: "POISONED" } }, undefined, tokenA);
  const crossOpen = store.getState().openTab({ kind: "file", path: "late.ts" }, "thread:b", tokenA);
  assert.equal(crossWriteExplicit, false, "源会话 A 的请求令牌不得写入会话 B");
  assert.equal(crossWriteImplicit, false, "不得借用当前活动会话身份写入");
  assert.equal(crossOpen, null, "源会话 A 的后台回调不得在会话 B 打开新标签");
  assert.equal(store.getState().sessions["thread:b"].tabs[0].fileData?.text, "B-DATA");
  assert.equal(store.getState().sessions["thread:b"].tabs.length, 1);

  // 写回其原始绑定作用域 thread:a（隐藏保活中）合法成功，切回后可见
  const okWrite = store.getState().updateTab(tabA.tab.id, { loadState: "ready", fileData: { path: "README.md", text: "A-DATA" } }, tokenA.scopeKey, tokenA);
  assert.equal(okWrite, true);
  assert.equal(store.getState().sessions["thread:a"].tabs[0].fileData?.text, "A-DATA");
  tokenA.dispose();
  assert.equal(store.getState().getInFlightRequestCount(), 0);

  // 关闭单个标签自动中止绑定该标签的在途请求并拒绝迟到回写
  const tabA2 = store.getState().openTab({ kind: "file", path: "late.ts", loadState: "loading" }, "thread:a");
  const tokenTabClose = store.getState().beginScopedRequest("thread:a", 1, tabA2.tab.id);
  store.getState().closeTab(tabA2.tab.id, "thread:a");
  assert.equal(tokenTabClose.signal.aborted, true);
  assert.equal(store.getState().isScopedRequestValid(tokenTabClose), false);
  assert.equal(store.getState().updateTab(tabA2.tab.id, { loadState: "ready" }, "thread:a", tokenTabClose), false);

  // 销毁单个会话作用域自动中止该作用域全部在途请求并令令牌失效
  const tokenDisposeScope = store.getState().beginScopedRequest("thread:a", 1);
  assert.equal(store.getState().disposeSession("thread:a"), 1);
  assert.equal(tokenDisposeScope.signal.aborted, true);
  assert.equal(store.getState().isScopedRequestValid(tokenDisposeScope), false);
  assert.equal(store.getState().openTab({ kind: "file", path: "after-dispose.ts" }, "thread:a", tokenDisposeScope), null);

  // 过期 authEpoch 或空 scopeKey 发起的请求立即被中止且标记无效
  const staleEpochToken = store.getState().beginScopedRequest("thread:b", 999);
  const emptyScopeToken = store.getState().beginScopedRequest("   ", 1);
  assert.equal(staleEpochToken.signal.aborted, true);
  assert.equal(store.getState().isScopedRequestValid(staleEpochToken), false);
  assert.equal(emptyScopeToken.signal.aborted, true);
  assert.equal(store.getState().isScopedRequestValid(emptyScopeToken), false);
  assert.equal(store.getState().getInFlightRequestCount(), 0);
});

test("测试 6：宽度钳位（320–960px，默认 480px 与持久化）、路径标准化、LRU 3 槽保活上限与安全 HTML 预览 URL 校验", () => {
  assert.equal(READER_MIN_WIDTH, 320);
  assert.equal(READER_MAX_WIDTH, 960);
  assert.equal(READER_DEFAULT_WIDTH, 480);
  assert.equal(READER_PANEL_WIDTH_STORAGE_KEY, "elvesWorkspacePanelWidth");
  assert.equal(HTML_PREVIEW_MAX_KEPT_ALIVE, 3);
  assert.equal(READER_MOBILE_BREAKPOINT_PX, 760);
  assert.equal(HTML_PREVIEW_SANDBOX, "allow-scripts");
  assert.equal(HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX, "allow-scripts allow-same-origin allow-forms");

  assert.equal(clampReaderWidth(100), 320);
  assert.equal(clampReaderWidth(320), 320);
  assert.equal(clampReaderWidth(580.4), 580);
  assert.equal(clampReaderWidth(960), 960);
  assert.equal(clampReaderWidth(1600), 1600, "未传动态可用上限时不强截断至 960（对齐 T-07 大屏自由拖宽）");
  assert.equal(clampReaderWidth(1600, 960), 960, "传入动态可用上限时仍按 maxAvailableWidth 钳位");
  assert.equal(clampReaderWidth(Number.NaN), 480);
  assert.equal(clampReaderWidth(Number.POSITIVE_INFINITY), 480);
  assert.equal(clampReaderWidth(700, 600), 600);
  assert.equal(clampReaderWidth(500, 200), 320, "可用上限过窄时仍受最小宽度 320px 兜底");

  // 宽度持久化到 localStorage（键 elvesWorkspacePanelWidth）并在新建 store 时恢复
  const backingMap = new Map();
  const mockStorage = {
    getItem: key => (backingMap.has(key) ? backingMap.get(key) : null),
    setItem: (key, val) => backingMap.set(key, String(val)),
  };
  const store = createReaderStore({ storage: mockStorage });
  assert.equal(store.getState().preferredWidth, 480);
  store.getState().setActiveSessionScope("thread:w");
  assert.equal(store.getState().setPanelWidth(120), 320);
  assert.equal(store.getState().sessions["thread:w"].width, 320);
  assert.equal(store.getState().preferredWidth, 320);
  assert.equal(backingMap.get(READER_PANEL_WIDTH_STORAGE_KEY), "320");
  assert.equal(store.getState().setPanelWidth(1800), 1800);
  assert.equal(store.getState().sessions["thread:w"].width, 1800);
  assert.equal(store.getState().preferredWidth, 1800);
  assert.equal(backingMap.get(READER_PANEL_WIDTH_STORAGE_KEY), "1800");
  // 临时缩放传入 persistPreferred: false 不覆盖用户已选偏好与持久化存储
  assert.equal(store.getState().setPanelWidth(400, "thread:w", { persistPreferred: false }), 400);
  assert.equal(store.getState().preferredWidth, 1800);
  assert.equal(backingMap.get(READER_PANEL_WIDTH_STORAGE_KEY), "1800");

  // 新建 store 实例从 storage 恢复上次持久化宽度
  const restoredStore = createReaderStore({ storage: mockStorage });
  assert.equal(restoredStore.getState().preferredWidth, 1800);

  // 跨会话全局 LRU 3 槽 HTML 预览保活上限：打开第 4 个自动淘汰最久未活跃项，切回被淘汰项可重新入槽
  const lruStore = createReaderStore({ storage: null });
  const h1 = lruStore.getState().openTab({ kind: "html-preview", path: "p1.html", htmlPreviewData: { path: "p1.html", html: "1" } }, "thread:s1");
  const h2 = lruStore.getState().openTab({ kind: "html-preview", path: "p2.html", htmlPreviewData: { path: "p2.html", html: "2" } }, "thread:s2");
  const h3 = lruStore.getState().openTab({ kind: "html-preview", path: "p3.html", htmlPreviewData: { path: "p3.html", html: "3" } }, "thread:s3");
  // 刷新 h1 活跃时间，使 h2 成为最久未活跃
  lruStore.getState().selectTab(h1.tab.id, "thread:s1");
  const h4 = lruStore.getState().openTab({ kind: "html-preview", path: "p4.html", htmlPreviewData: { path: "p4.html", html: "4" } }, "thread:s4");
  const keptAfter4 = collectKeptAliveHtmlPreviewTabs(lruStore.getState().sessions);
  assert.equal(keptAfter4.length, 3, "跨会话 HTML 预览保活上限必须严格为 3 槽");
  assert.deepEqual(
    keptAfter4.map(item => item.tab.id),
    [h1.tab.id, h3.tab.id, h4.tab.id],
    "超出 3 槽时必须淘汰最久未活跃的 h2 并保留稳定创建序",
  );
  // 切回被淘汰的 h2 后自动重新进入 3 槽保活集合（淘汰此时最久未活跃的 h3）
  lruStore.getState().selectTab(h2.tab.id, "thread:s2");
  const keptAfterRevisit = collectKeptAliveHtmlPreviewTabs(lruStore.getState().sessions);
  assert.deepEqual(
    keptAfterRevisit.map(item => item.tab.id),
    [h1.tab.id, h2.tab.id, h4.tab.id],
  );

  // [R2-A P1-1] 切回已被 LRU 驱逐的会话（h3 在 thread:s3，面板保持 open，仅调 setActiveSessionScope 而不调 selectTab）必须刷新 lastActiveAt 且绝不白屏
  const h3BeforeSwitch = lruStore.getState().sessions["thread:s3"].tabs[0].lastActiveAt;
  lruStore.getState().setActiveSessionScope("thread:s3");
  const h3AfterSwitch = lruStore.getState().sessions["thread:s3"].tabs[0].lastActiveAt;
  assert.ok(h3AfterSwitch > h3BeforeSwitch, "setActiveSessionScope 切回激活 html-preview 会话时必须刷新 lastActiveAt");
  const keptAfterScopeSwitch = collectKeptAliveHtmlPreviewTabs(lruStore.getState().sessions, { activeScopeKey: "thread:s3" });
  assert.ok(
    keptAfterScopeSwitch.some(item => item.scopeKey === "thread:s3" && item.tab.id === h3.tab.id),
    "切回曾被驱逐的 HTML 预览会话后必须立刻回归保活槽位，绝不白屏",
  );

  // [R2-A P1-1] 隐藏后又被驱逐的会话（先关闭 thread:s1 并切走，待 h1 成为最久未活跃后再 setPanelOpen(true)）必须刷新 lastActiveAt 并回归保活槽位
  lruStore.getState().setPanelOpen(false, "thread:s1");
  lruStore.getState().selectTab(h2.tab.id, "thread:s2");
  lruStore.getState().selectTab(h4.tab.id, "thread:s4");
  const h1BeforeReopen = lruStore.getState().sessions["thread:s1"].tabs[0].lastActiveAt;
  lruStore.getState().setPanelOpen(true, "thread:s1");
  assert.ok(
    lruStore.getState().sessions["thread:s1"].tabs[0].lastActiveAt > h1BeforeReopen,
    "setPanelOpen(true) 展开激活 html-preview 会话时必须刷新 lastActiveAt",
  );

  // [R2-A P1-1] 即使未刷新 lastActiveAt，collectKeptAliveHtmlPreviewTabs 传入 activeScopeKey 时当前打开且激活的 html-preview 也必须无条件优先保留
  const staleActiveSessions = {
    "thread:old-active": {
      scopeKey: "thread:old-active",
      open: true,
      width: 480,
      activeTabId: "tab-old",
      tabBarScrollLeft: 0,
      tabs: [
        {
          id: "tab-old",
          kind: "html-preview",
          scopeKey: "thread:old-active",
          dedupeKey: "html-preview::thread:old-active::old.html",
          title: "old.html",
          path: "old.html",
          scrollTop: 0,
          viewMode: "source",
          wrapLines: false,
          filterQuery: "",
          expandedDirs: [],
          loadState: "ready",
          errorMessage: null,
          htmlPreviewData: { path: "old.html", html: "<p>old</p>" },
          createdAt: 1,
          lastActiveAt: 1,
        },
      ],
    },
    ...Object.fromEntries(
      [10, 20, 30].map(ts => [
        `thread:newer-${ts}`,
        {
          scopeKey: `thread:newer-${ts}`,
          open: true,
          width: 480,
          activeTabId: `tab-${ts}`,
          tabBarScrollLeft: 0,
          tabs: [
            {
              id: `tab-${ts}`,
              kind: "html-preview",
              scopeKey: `thread:newer-${ts}`,
              dedupeKey: `html-preview::thread:newer-${ts}::n${ts}.html`,
              title: `n${ts}.html`,
              path: `n${ts}.html`,
              scrollTop: 0,
              viewMode: "source",
              wrapLines: false,
              filterQuery: "",
              expandedDirs: [],
              loadState: "ready",
              errorMessage: null,
              htmlPreviewData: { path: `n${ts}.html`, html: `<p>${ts}</p>` },
              createdAt: ts,
              lastActiveAt: ts,
            },
          ],
        },
      ]),
    ),
  };
  const pinnedResult = collectKeptAliveHtmlPreviewTabs(staleActiveSessions, { activeScopeKey: "thread:old-active" });
  assert.equal(pinnedResult.length, 3);
  assert.deepEqual(
    pinnedResult.map(item => item.tab.id),
    ["tab-old", "tab-20", "tab-30"],
    "当前活动会话且面板打开的 html-preview 标签必须无条件优先保留在 3 槽内",
  );

  // 路径标准化与类型识别
  assert.equal(normalizeReaderPath("./src\\ui//Panel.tsx"), "src/ui/Panel.tsx");
  assert.equal(normalizeReaderPath("E:\\outside\\demo.html"), "E:/outside/demo.html");
  assert.equal(buildTabDedupeKey({ kind: "file", scopeKey: "thread:1", path: "./a\\b.ts" }), "file::thread:1::a/b.ts");
  assert.equal(isMarkdownFilePath("docs/README.MD"), true);
  assert.equal(isMarkdownFilePath("docs/spec.mdx"), true);
  assert.equal(isMarkdownFilePath("docs/index.html"), false);
  assert.equal(isHtmlFilePath("temp/demo.HTML"), true);
  assert.equal(isHtmlFilePath("temp/page.xhtml"), true);
  assert.equal(isHtmlFilePath("temp/app.tsx"), false);

  // HTML 安全预览 URL 白名单校验
  const validHex40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  assert.equal(isSafeHtmlPreviewUrl(`http://elves-preview-${validHex40}.localhost:45223/preview/lease-1/demo.html`), true);
  for (const badUrl of [
    "",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "http://127.0.0.1:45223/preview/lease-1/demo.html",
    `https://elves-preview-${validHex40}.localhost:45223/preview/lease-1/demo.html`,
    `http://elves-preview-${validHex40}.localhost:45223/api/session`,
    "http://elves-preview-short.localhost:45223/preview/lease-1/demo.html",
    "https://example.com/demo.html",
  ]) {
    assert.equal(isSafeHtmlPreviewUrl(badUrl), false, `必须拒绝非受控预览地址: ${badUrl}`);
  }
});

test("测试 7：源码架构与安全合规守卫（VirtualizedDiffView / panelPushController / MobileScreen / 严格沙盒 / 零危险渲染）", () => {
  const files = readdirSync(READER_DIR).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
  assert.ok(files.length >= 5, "reader 目录须按职责拆分为 store / tabbar / views / workspace / index");

  const asts = new Map(files.map(name => [name, parseSourceAst(path.join(READER_DIR, name))]));

  // 1. 严禁 dangerouslySetInnerHTML JSX 属性、严禁实现 OPT-016 与 OPT-020
  for (const [name, { source, program }] of asts) {
    assert.equal(
      hasAstNode(program, n => n.type === "JSXAttribute" && n.name?.name === "dangerouslySetInnerHTML"),
      false,
      `${name} 严禁使用 dangerouslySetInnerHTML`,
    );
    assert.doesNotMatch(source, /OPT-016|OPT-020/, `${name} 严禁实现 OPT-016 或 OPT-020`);
  }

  // 2. HTML 预览严格区分内联 srcDoc（仅 allow-scripts，严禁 allow-same-origin）与经 isSafeHtmlPreviewUrl 校验的本机隔离子域 src
  const htmlViewAst = asts.get("HtmlPreviewView.tsx").program;
  const htmlIframes = findAstNodes(htmlViewAst, n => n.type === "JSXElement" && jsxNameOf(n) === "iframe");
  assert.ok(htmlIframes.length >= 2, "HtmlPreviewView 必须区分内联 srcDoc 与隔离子域 src 两个 iframe 分支");
  const inlineIframe = htmlIframes.find(el => getJsxAttr(el, "srcDoc"));
  const remoteIframe = htmlIframes.find(el => getJsxAttr(el, "src"));
  assert.ok(inlineIframe, "内联 HTML 预览必须渲染 srcDoc iframe");
  assert.equal(
    getMemberPath(unwrapTsExpr(getJsxAttr(inlineIframe, "sandbox")?.value?.expression)),
    "HTML_PREVIEW_SANDBOX",
    "内联 srcDoc 必须严格使用 HTML_PREVIEW_SANDBOX (allow-scripts) 且绝不允许 allow-same-origin",
  );
  assert.equal(getJsxStaticAttrString(inlineIframe, "referrerPolicy"), "no-referrer", "内联 HTML iframe 必须设置 referrerPolicy=no-referrer");
  assert.ok(
    hasAstNode(
      htmlViewAst,
      n =>
        n.type === "ConditionalExpression" &&
        unwrapTsExpr(n.test)?.type === "Identifier" &&
        unwrapTsExpr(n.test).name === "hasInlineHtml" &&
        hasAstNode(n.consequent, c => c === inlineIframe),
    ),
    "内联 srcDoc iframe 必须处于 hasInlineHtml 条件分支守卫内",
  );
  assert.ok(remoteIframe, "受控本机隔离子域 HTML 预览必须渲染 src iframe");
  assert.equal(
    getMemberPath(unwrapTsExpr(getJsxAttr(remoteIframe, "sandbox")?.value?.expression)),
    "HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX",
    "经 isSafeHtmlPreviewUrl 校验的本机隔离子域 src 应使用 allow-scripts allow-same-origin allow-forms",
  );
  const remoteSrcExpr = unwrapTsExpr(getJsxAttr(remoteIframe, "src")?.value?.expression);
  assert.ok(
    remoteSrcExpr?.type === "Identifier" && remoteSrcExpr.name === "safeUrl",
    "隔离子域 HTML iframe 的 src 必须精确绑定经 isSafeHtmlPreviewUrl 净化的 safeUrl",
  );
  assert.equal(getJsxStaticAttrString(remoteIframe, "referrerPolicy"), "no-referrer", "隔离子域 HTML iframe 必须设置 referrerPolicy=no-referrer");
  assert.ok(
    hasAstNode(
      htmlViewAst,
      n =>
        n.type === "ConditionalExpression" &&
        unwrapTsExpr(n.test)?.type === "Identifier" &&
        unwrapTsExpr(n.test).name === "safeUrl" &&
        hasAstNode(n.consequent, c => c === remoteIframe),
    ),
    "remote iframe 必须受 safeUrl 条件守卫保护",
  );

  // 虚拟滚动接入（FilesTreeView 与 FileDetailView 均调用 useVirtualizer，文件树逻辑调用 flattenVisibleFileTree）
  const listViewsAst = asts.get("ReaderListViews.tsx").program;
  const listViewsPartsAst = asts.get("ReaderListViewsParts.tsx").program;
  const contentViewsAst = asts.get("ReaderContentViews.tsx").program;
  assert.ok(
    hasAstNode(listViewsAst, n => n.type === "CallExpression" && n.callee?.name === "useVirtualizer"),
    "FilesTreeView 必须接入 @tanstack/react-virtual 虚拟化",
  );
  assert.ok(
    hasAstNode(listViewsAst, n => n.type === "CallExpression" && n.callee?.name === "flattenVisibleFileTree") ||
      hasAstNode(listViewsPartsAst, n => n.type === "CallExpression" && n.callee?.name === "flattenVisibleFileTree"),
    "FilesTreeView 必须展平文件树供虚拟滚动",
  );
  assert.ok(
    hasAstNode(contentViewsAst, n => n.type === "CallExpression" && n.callee?.name === "useVirtualizer"),
    "FileDetailView 代码行必须虚拟化渲染",
  );

  // 3. 复用 Phase 1 VirtualizedDiffView（并透传 OPT-011 onQuoteSelection）与 MarkdownView
  const diffViewAst = asts.get("DiffDetailView.tsx").program;
  assert.ok(getImportSources(diffViewAst).has("../../engines/diff"), "DiffDetailView 必须从 ../../engines/diff 导入 VirtualizedDiffView");
  const diffOpening = findAstNodes(diffViewAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "VirtualizedDiffView")[0];
  assert.ok(diffOpening && getJsxAttr(diffOpening, "onQuoteSelection"), "Diff 视图必须透传 OPT-011 onQuoteSelection");
  assert.ok(getImportSources(contentViewsAst).has("../../engines/markdown"), "ReaderContentViews 必须从 ../../engines/markdown 导入 MarkdownView");
  const mdOpening = findAstNodes(contentViewsAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "MarkdownView")[0];
  assert.ok(mdOpening && getJsxAttr(mdOpening, "fileDocument"), "Markdown 文件详情必须复用 Phase 1 MarkdownView 并传入 fileDocument");

  // 4. WorkspaceReader 接入 Phase 1 OPT-025 panelPushController、桌面专属隐藏保活 HTML iframe、以及移动端 @elves/ui MobileScreen
  const readerFile = asts.get("WorkspaceReader.tsx");
  const hooksAst = asts.get("useReaderHooks.ts").program;
  const dispatcherAst = asts.get("ReaderTabContentDispatcher.tsx").program;
  const mobileOverlayAst = asts.get("MobileReaderOverlay.tsx").program;
  assert.ok(
    hasAstNode(hooksAst, n => n.type === "CallExpression" && n.callee?.name === "createPanelPushController"),
    "useReaderHooks 必须接入 Phase 1 panelPushController",
  );
  assert.ok(
    hasAstNode(hooksAst, n => n.type === "CallExpression" && n.callee?.property?.name === "acquireAnchorToken"),
    "拖拽调宽必须经 panelPushController 申请独立 anchorToken",
  );
  assert.ok(
    hasAstNode(hooksAst, n => n.type === "CallExpression" && n.callee?.property?.name === "releaseAnchorToken"),
    "拖拽结束/取消必须释放 anchorToken",
  );
  assert.ok(
    hasAstNode(hooksAst, n => n.type === "Identifier" && n.name === "activeTransitionTokenRef"),
    "useReaderPanelPush 清理时必须安全释放进行中的过渡 anchorToken",
  );
  assert.ok(
    hasAstNode(readerFile.program, n => {
      if (n.type !== "CallExpression" || n.callee?.name !== "collectKeptAliveHtmlPreviewTabs") return false;
      const optArg = n.arguments[1];
      return optArg?.type === "ObjectExpression" && Boolean(getObjectProp(optArg, "activeScopeKey"));
    }),
    "WorkspaceReader 必须向 collectKeptAliveHtmlPreviewTabs 透传 activeScopeKey",
  );
  assert.ok(
    hasAstNode(
      readerFile.program,
      n =>
        n.type === "ConditionalExpression" &&
        astNodeText(readerFile.source, n.test) === "!effectiveIsMobile" &&
        hasAstNode(n.consequent, c => c.type === "JSXOpeningElement" && jsxNameOf(c) === "HtmlPreviewKeepAliveLayer"),
    ),
    "移动端时严禁在桌面 <aside> 同时挂载保活 HTML iframe",
  );
  const keepAliveSlots = findAstNodes(dispatcherAst, n => n.type === "JSXOpeningElement" && getJsxAttr(n, "hidden") && getJsxAttr(n, "data-keepalive-visible"));
  assert.ok(keepAliveSlots.length > 0, "非激活会话或标签的 HTML iframe 必须以 hidden 保活而不卸载");
  assert.ok(
    hasAstNode(mobileOverlayAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "MobileScreen"),
    "移动端必须使用 @elves/ui MobileScreen 整页导航",
  );
  assert.ok(
    hasAstNode(readerFile.program, n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "role") === "separator"),
    "桌面端必须提供可键盘访问与拖拽的调宽分隔线",
  );

  // 5. ReaderTabBar 接入 @elves/ui ContextMenu 且严格提供 4 个关闭项（无「关闭当前」，对齐 6072e9be6 T-05）
  const tabBarAst = asts.get("ReaderTabBar.tsx").program;
  assert.ok(
    hasAstNode(tabBarAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "ContextMenu"),
    "标签栏必须接入 @elves/ui ContextMenu",
  );
  const menuLabels = findAstNodes(tabBarAst, n => n.type === "Property" && !n.computed && n.key?.name === "label" && n.value?.type === "Literal").map(
    n => n.value.value,
  );
  assert.equal(menuLabels.includes("关闭当前"), false, "对齐基线：标签右键菜单不得包含「关闭当前」");
  for (const requiredLabel of ["关闭其他", "关闭左侧标签页", "关闭右侧", "关闭全部"]) {
    assert.ok(
      menuLabels.some(label => typeof label === "string" && label.includes(requiredLabel)),
      `标签右键菜单必须包含「${requiredLabel}」`,
    );
  }

  // 6. index.ts 统一导出核心接口
  const indexExports = getExportedNames(asts.get("index.ts").program);
  for (const symbol of ["WorkspaceReader", "useReaderStore", "createReaderStore", "ReaderTabBar"]) {
    assert.ok(indexExports.has(symbol), `reader/index.ts 必须导出 ${symbol}`);
  }
});

test("测试 8：全部 10 类右侧标签槽位（12 种 kind）共存、launcher 原位替换、side presence 与 activateThreadTab", () => {
  const store = createReaderStore({ storage: null });
  store.getState().setActiveSessionScope("thread:main");

  const tFiles = store.getState().openTab({ kind: "files" });
  const tChanges = store.getState().openTab({ kind: "changes" });
  const tFile = store.getState().openTab({ kind: "file", path: "src/index.ts" });
  const tDiff = store.getState().openTab({ kind: "diff", path: "src/index.ts", section: "unstaged" });
  const tHtml = store.getState().openTab({ kind: "html-preview", path: "demo.html", htmlPreviewData: { path: "demo.html", html: "<p>ok</p>" } });
  const tSide = store.getState().openTab({
    kind: "side",
    threadId: "side-101",
    title: "重构方案讨论",
    sideSessionData: {
      threadId: "side-101",
      title: "重构方案讨论",
      running: true,
      presence: { leaseId: "presence-lease-1", holder: "desktop-win" },
    },
  });
  const tSideCreation = store.getState().openTab({
    kind: "side-creation",
    requestId: "req-side-1",
    sideCreationData: { requestId: "req-side-1", unknown: false },
  });
  const tSubagent = store.getState().openTab({
    kind: "subagent",
    threadId: "agent-202",
    title: "代码审计子代理",
    subagentData: { threadId: "agent-202", name: "代码审计子代理", status: "active", elapsedMs: 4200 },
  });
  const tSubagents = store.getState().openTab({ kind: "subagents" });
  const tLauncher1 = store.getState().openTab({ kind: "launcher" });
  const tLauncher2 = store.getState().openTab({ kind: "launcher" });
  const tRecords = store.getState().openTab({ kind: "records" });
  const tTask = store.getState().openTab({
    kind: "task",
    taskId: "bg-task-9",
    taskDetailData: { id: "bg-task-9", name: "cargo test", status: "running", canStop: true },
  });

  const tabs = store.getState().sessions["thread:main"].tabs;
  assert.equal(tabs.length, 13, "全部 12 种标签（含 2 个独立 launcher）必须共存不覆盖");
  assert.notEqual(tLauncher1.tab.id, tLauncher2.tab.id, "多次打开 launcher 必须分配独立 nonce");
  assert.equal(tSide.tab.sideSessionData?.presence?.leaseId, "presence-lease-1");
  assert.equal(tSubagents.tab.title, "子智能体");
  assert.equal(tRecords.tab.title, "后台任务");
  assert.equal(tLauncher1.tab.title, "新标签页");
  assert.equal(deriveTabTitle("task"), "任务详情");

  // 重复打开同 threadId 的 side / subagent、同 taskId 的 task 必须按 dedupeKey 复用
  assert.equal(store.getState().openTab({ kind: "side", threadId: "side-101" }).reused, true);
  assert.equal(store.getState().openTab({ kind: "subagent", threadId: "agent-202" }).reused, true);
  assert.equal(store.getState().openTab({ kind: "task", taskId: "bg-task-9" }).reused, true);
  assert.equal(store.getState().openTab({ kind: "side-creation", requestId: "req-side-1" }).reused, true);

  // 从 launcher1 原位替换为 task-2（应留在 launcher1 原索引位置并移除 launcher1）
  const launcher1Idx = store.getState().sessions["thread:main"].tabs.findIndex(t => t.id === tLauncher1.tab.id);
  const replacedRes = store.getState().openTab({ kind: "task", taskId: "bg-task-10", replaceTabId: tLauncher1.tab.id });
  assert.equal(replacedRes.reused, false);
  const afterReplaceTabs = store.getState().sessions["thread:main"].tabs;
  assert.equal(afterReplaceTabs[launcher1Idx].id, replacedRes.tab.id, "从 launcher 打开目标必须在原位置替换");
  assert.equal(
    afterReplaceTabs.some(t => t.id === tLauncher1.tab.id),
    false,
    "被替换的 launcher 必须已移除",
  );

  // updateSideTabState 更新状态与标题而不重建标签 ID 与滚动位置
  store.getState().setTabScrollTop(tSide.tab.id, 180);
  assert.equal(store.getState().updateSideTabState("side-101", { title: "新侧边标题", running: false, unread: true }), true);
  const updatedSide = store.getState().sessions["thread:main"].tabs.find(t => t.id === tSide.tab.id);
  assert.equal(updatedSide.title, "新侧边标题");
  assert.equal(updatedSide.scrollTop, 180);
  assert.equal(updatedSide.sideSessionData?.unread, true);

  // 面板隐藏且当前激活非 side 标签时，activateThreadTab 必须展开面板并定位激活对应 side/subagent 标签
  store.getState().selectTab(tFile.tab.id);
  store.getState().setPanelOpen(false);
  assert.equal(store.getState().activateThreadTab("side-101"), true);
  assert.equal(store.getState().sessions["thread:main"].open, true);
  assert.equal(store.getState().sessions["thread:main"].activeTabId, tSide.tab.id);
  assert.equal(store.getState().activateThreadTab("agent-202"), true);
  assert.equal(store.getState().sessions["thread:main"].activeTabId, tSubagent.tab.id);
  assert.equal(store.getState().activateThreadTab("missing-thread"), false);
  assert.ok(tFiles && tChanges && tDiff && tHtml && tSideCreation && tTask);
});

test("测试 9：sourceThreadId / sourceProjectId 作用域归属隔离（侧边会话与跨项目引用不串用主会话身份）", () => {
  const store = createReaderStore({ storage: null });
  store.getState().setActiveSessionScope("thread:main");

  const mainFile = store.getState().openTab({ kind: "file", path: "src/app.ts" });
  const sideFile = store.getState().openTab({ kind: "file", path: "src/app.ts", sourceThreadId: "side-42" });
  const crossProjFile = store.getState().openTab({ kind: "file", path: "src/app.ts", sourceProjectId: "proj-ext" });
  const mainDiff = store.getState().openTab({ kind: "diff", path: "src/app.ts", section: "unstaged" });
  const crossProjDiff = store.getState().openTab({ kind: "diff", path: "src/app.ts", section: "unstaged", sourceProjectId: "proj-ext" });
  const mainFilesList = store.getState().openTab({ kind: "files" });
  const crossProjFilesList = store.getState().openTab({ kind: "files", sourceProjectId: "proj-ext" });
  const childFilesList = store.getState().openTab({ kind: "files", sourceThreadId: "child" });

  assert.equal(store.getState().sessions["thread:main"].tabs.length, 8, "不同来源归属的同名文件/Diff/列表必须严格隔离");
  assert.notEqual(mainFile.tab.id, sideFile.tab.id);
  assert.notEqual(mainFile.tab.id, crossProjFile.tab.id);
  assert.notEqual(sideFile.tab.id, crossProjFile.tab.id);
  assert.notEqual(mainDiff.tab.id, crossProjDiff.tab.id);
  assert.notEqual(mainFilesList.tab.id, crossProjFilesList.tab.id);
  assert.notEqual(mainFilesList.tab.id, childFilesList.tab.id);

  assert.equal(mainFile.tab.sourceThreadId, undefined);
  assert.equal(sideFile.tab.sourceThreadId, "side-42");
  assert.equal(crossProjFile.tab.sourceProjectId, "proj-ext");

  // 相同来源再次打开同一路径必须复用对应来源标签，而不是误命中主会话标签
  const dupSide = store.getState().openTab({ kind: "file", path: "./src\\app.ts", sourceThreadId: "side-42" });
  assert.equal(dupSide.reused, true);
  assert.equal(dupSide.tab.id, sideFile.tab.id);
  assert.notEqual(dupSide.tab.id, mainFile.tab.id);
});

test("测试 10：HTML 隔离预览租约撤销回调（单关 / 批量关 / 租约替换 / resetAllSessions / disposeAllSessions）", () => {
  const revoked = [];
  const validHex40 = "b2c3d4e5f60718293a4b5c6d7e8f901234567890";
  const url = id => `http://elves-preview-${validHex40}.localhost:45223/preview/${id}/index.html`;

  const store = createReaderStore({
    storage: null,
    onRevokeHtmlPreviewLease: (leaseId, previewUrl, reason) => {
      revoked.push({ leaseId, previewUrl, reason });
    },
  });

  store.getState().setActiveSessionScope("thread:a");
  const h1 = store
    .getState()
    .openTab({ kind: "html-preview", path: "a1.html", htmlPreviewData: { path: "a1.html", leaseId: "lease-1", previewUrl: url("lease-1") } });
  const h2 = store
    .getState()
    .openTab({ kind: "html-preview", path: "a2.html", htmlPreviewData: { path: "a2.html", leaseId: "lease-2", previewUrl: url("lease-2") } });
  const h3 = store
    .getState()
    .openTab({ kind: "html-preview", path: "a3.html", htmlPreviewData: { path: "a3.html", leaseId: "lease-3", previewUrl: url("lease-3") } });

  // 1) 单关触发 tab-closed
  store.getState().closeTab(h1.tab.id);
  assert.deepEqual(revoked, [{ leaseId: "lease-1", previewUrl: url("lease-1"), reason: "tab-closed" }]);

  // 2) updateTab 替换 leaseId 触发 lease-replaced 撤销旧租约
  store.getState().updateTab(h2.tab.id, { htmlPreviewData: { path: "a2.html", leaseId: "lease-2-v2", previewUrl: url("lease-2-v2") } });
  assert.equal(revoked.length, 2);
  assert.deepEqual(revoked[1], { leaseId: "lease-2", previewUrl: url("lease-2"), reason: "lease-replaced" });

  // 3) 批量关（closeTabsToRight）精准撤销右侧租约
  store.getState().closeTabsToRight(h2.tab.id);
  assert.equal(revoked.length, 3);
  assert.deepEqual(revoked[2], { leaseId: "lease-3", previewUrl: url("lease-3"), reason: "tabs-batch-closed" });

  // 4) 跨会话打开多个预览后调用 resetAllSessions（更换授权），全部租约一次性撤销
  store.getState().setActiveSessionScope("thread:b");
  store.getState().openTab({ kind: "html-preview", path: "b1.html", htmlPreviewData: { path: "b1.html", leaseId: "lease-b1", previewUrl: url("lease-b1") } });
  const resetRes = store.getState().resetAllSessions(9);
  assert.equal(resetRes.authEpoch, 9);
  assert.equal(resetRes.revokedLeases, 2, "必须同时撤销 thread:a 的 lease-2-v2 与 thread:b 的 lease-b1");
  assert.deepEqual(
    revoked.slice(3).map(r => [r.leaseId, r.reason]),
    [
      ["lease-2-v2", "auth-changed"],
      ["lease-b1", "auth-changed"],
    ],
  );

  // 5) 动态替换撤销处理器并验证 disposeAllSessions（页面卸载）触发 page-dispose
  const disposeRevoked = [];
  store.getState().setRevokeHtmlPreviewLeaseHandler((leaseId, previewUrl, reason) => {
    disposeRevoked.push({ leaseId, previewUrl, reason });
  });
  store.getState().setActiveSessionScope("thread:c");
  store.getState().openTab({ kind: "html-preview", path: "c1.html", htmlPreviewData: { path: "c1.html", leaseId: "lease-c1", previewUrl: url("lease-c1") } });
  const disposeRes = store.getState().disposeAllSessions();
  assert.equal(disposeRes.revokedLeases, 1);
  assert.deepEqual(disposeRevoked, [{ leaseId: "lease-c1", previewUrl: url("lease-c1"), reason: "page-dispose" }]);
  assert.ok(h3);
});

test("测试 11：多仓库变更分组 + Git 分支头 + 16 MiB 缓存上限 LRU 淘汰与 missingChangeMessage 兜底", () => {
  assert.equal(CHANGES_CACHE_MEMORY_LIMIT_BYTES, 16 * 1024 * 1024);

  const meta = {
    root: "/workspace",
    truncated: false,
    repositories: [
      { path: "", root: "/workspace", git: { branch: "main" }, truncated: false },
      { path: "packages/sub", root: "/workspace/packages/sub", git: { detached: true, head: "abcdef1234567890" }, truncated: true },
      { path: "packages/broken", root: "/workspace/packages/broken", error: "git status 失败：权限不足", truncated: false },
    ],
  };
  const files = [
    { path: "src/a.ts", repository: "", section: "staged", status: "M", additions: 12, deletions: 3 },
    { path: "src/b.ts", repository: "", section: "unstaged", status: "A", additions: 40, deletions: 0 },
    { path: "lib/c.ts", repository: "packages/sub", section: "unstaged", status: "D", additions: 0, deletions: 8 },
  ];

  const groups = groupChangesByRepository(files, meta);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].useRepoHeader, true);
  assert.equal(groups[0].branchLabel, "main");
  assert.equal(groups[0].additions, 52);
  assert.equal(groups[0].deletions, 3);
  assert.equal(groups[0].sections.map(s => s.section).join(","), "staged,unstaged");
  assert.equal(groups[1].branchLabel, "detached@abcdef1");
  assert.equal(groups[1].truncated, true);
  assert.equal(groups[2].error, "git status 失败：权限不足");

  // missingChangeMessage 覆盖全部 6 种友好兜底提示
  assert.match(formatMissingChangeMessage(null, { path: "x.ts" }), /未能核对变更列表/);
  assert.equal(formatMissingChangeMessage(meta, { path: "x.ts", repository: "packages/broken" }), "git status 失败：权限不足");
  assert.match(formatMissingChangeMessage(meta, { path: "x.ts", repository: "packages/sub" }), /尚未完整读取/);
  assert.match(formatMissingChangeMessage({ truncated: true }, { path: "x.ts" }), /尚未完整读取/);
  assert.match(formatMissingChangeMessage(meta, { path: "x.ts", repository: "packages/gone" }), /所属仓库已不在当前工作目录/);
  assert.match(formatMissingChangeMessage(meta, { path: "x.ts", repository: "" }), /当前范围已无差异/);

  // 16 MiB 缓存上限与 pinned 保护 LRU 淘汰
  const cache = createChangesLruCache({ maxBytes: 1024, maxDetails: 10 });
  cache.pinActiveDetail("proj:1", "d1");
  cache.setDetail("proj:1", "d1", { path: "1.ts", section: "unstaged", diffText: "A".repeat(400) });
  cache.setDetail("proj:1", "d2", { path: "2.ts", section: "unstaged", diffText: "B".repeat(400) });
  // 写入第 3 份大 diff 触发超限：d1 被 pin 保护，最久未用的 d2 必须被淘汰
  cache.setDetail("proj:1", "d3", { path: "3.ts", section: "unstaged", diffText: "C".repeat(400) });
  assert.ok(cache.getDetail("proj:1", "d1"), "pinned 当前活跃详情不得被 LRU 淘汰");
  assert.equal(cache.getDetail("proj:1", "d2"), null, "超出字节上限时最久未用非 pinned 详情必须被淘汰");
  assert.ok(cache.getDetail("proj:1", "d3"));
  assert.ok(cache.getStats().evictedCount >= 1);
  assert.ok(cache.getStats().totalBytes <= 1024);
});

test("测试 12：全格式文件预览分派、大文件分窗边界、媒体/图片安全 URL 校验与压缩包目录树", () => {
  // 全格式分派
  assert.equal(resolveFilePreviewKind("a.ts", { path: "a.ts", text: "const x = 1;" }), "text");
  assert.equal(resolveFilePreviewKind("big.log", { path: "big.log", text: "line", windowStart: 0, windowEnd: 4096, totalBytes: 999999 }), "text-window");
  assert.equal(resolveFilePreviewKind("README.md", { path: "README.md", text: "# Hi" }), "markdown");
  assert.equal(resolveFilePreviewKind("logo.png", { path: "logo.png", text: "", imageUrl: "/api/workspace/media/abc" }), "image");
  assert.equal(resolveFilePreviewKind("bgm.mp3", { path: "bgm.mp3", text: "", mediaUrl: "/api/workspace/media/1", mime: "audio/mpeg" }), "audio");
  assert.equal(resolveFilePreviewKind("clip.mp4", { path: "clip.mp4", text: "", mediaUrl: "/api/workspace/media/2", mime: "video/mp4" }), "video");
  assert.equal(resolveFilePreviewKind("spec.pdf", { path: "spec.pdf", text: "", document: { format: "pdf", sections: [] } }), "pdf");
  assert.equal(resolveFilePreviewKind("report.docx", { path: "report.docx", text: "", document: { format: "docx", sections: [] } }), "document");
  assert.equal(resolveFilePreviewKind("data.xlsx", { path: "data.xlsx", text: "", spreadsheet: { sheets: [] } }), "spreadsheet");
  assert.equal(resolveFilePreviewKind("bundle.zip", { path: "bundle.zip", text: "", archive: { items: [], count: 0 } }), "archive");
  assert.equal(resolveFilePreviewKind("app.exe", { path: "app.exe", text: "", binary: true }), "unavailable");

  // 大文件分窗边界（开头 / 中间 / 末尾 / 越界钳位）
  const navHead = computeTextWindowNavigation({ path: "big.log", text: "x", windowStart: 0, windowEnd: 65536, totalBytes: 200000 });
  assert.equal(navHead.enabled, true);
  assert.equal(navHead.canHead, false);
  assert.equal(navHead.canPrev, false);
  assert.equal(navHead.canNext, true);
  assert.equal(navHead.canTail, true);
  assert.equal(navHead.isAtStart, true);

  const navMid = computeTextWindowNavigation({ path: "big.log", text: "x", windowStart: 65536, windowEnd: 131072, totalBytes: 200000 });
  assert.equal(navMid.canPrev, true);
  assert.equal(navMid.canNext, true);
  assert.equal(navMid.isAtStart, false);

  const navTail = computeTextWindowNavigation({ path: "big.log", text: "x", windowStart: 150000, windowEnd: 999999, totalBytes: 200000 });
  assert.equal(navTail.end, 200000, "越界 windowEnd 必须钳位至 totalBytes");
  assert.equal(navTail.canPrev, true);
  assert.equal(navTail.canNext, false);
  assert.equal(navTail.canTail, false);
  assert.equal(navTail.progressPercent, 100);

  // 音视频与图片 URL 安全校验（仅允许同源或安全相对路径，严禁 javascript:/data:text/html）
  assert.equal(isSafeMediaStreamUrl("/api/workspace/media/0123456789abcdef"), true);
  assert.equal(isSafeMediaStreamUrl("./media/clip.mp4"), true);
  assert.equal(isSafeMediaStreamUrl("http://127.0.0.1:45223/api/workspace/media/1", "http://127.0.0.1:45223"), true);
  for (const badMedia of [
    "",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "data:audio/mpeg;base64,AAA",
    "//evil.com/video.mp4",
    "https://evil.com/video.mp4",
    "/api/media/\nheader-inject",
  ]) {
    assert.equal(isSafeMediaStreamUrl(badMedia, "http://127.0.0.1:45223"), false, `必须拦截不安全媒体地址: ${badMedia}`);
  }
  assert.equal(isSafeImageSourceUrl("data:image/png;base64,iVBORw0KGgo="), true);
  assert.equal(isSafeImageSourceUrl("data:image/x-icon;base64,AAABAAE="), true);
  assert.equal(isSafeImageSourceUrl("data:text/html;base64,PHNjcmlwdD4="), false);
  assert.equal(isSafeImageSourceUrl("javascript:alert(1)"), false);

  // 压缩包目录树与压缩比
  const tree = buildArchiveTree([
    { name: "src/app.ts", size: 1000, compressedSize: 400, directory: false },
    { name: "src/utils/helper.ts", size: 2000, compressedSize: 600, directory: false },
    { name: "README.md", size: 500, compressedSize: 250, directory: false },
  ]);
  assert.equal(tree[0].name, "src", "目录必须排在文件之前");
  assert.equal(tree[0].isDirectory, true);
  assert.equal(tree[0].size, 3000);
  assert.equal(tree[0].compressedSize, 1000);
  assert.equal(tree[1].name, "README.md");
  assert.equal(formatCompressionRatio(1000, 400), "节省 60%");
});

test("测试 13：关联会话菜单快照降级保护、实时耗时与状态映射模型", () => {
  const prev = {
    threadId: "t-1",
    subagents: [{ id: "ag-1", name: "代码审查", status: "active", elapsedMs: 10000 }],
    completedSubagents: [{ id: "ag-0", name: "初始化", status: "completed", outcome: "completed" }],
    completedSubagentCount: 1,
    sideThreads: [
      { threadId: "s-persist", title: "持久侧边", ephemeral: false, running: false },
      { threadId: "s-temp", title: "临时侧边", ephemeral: true, running: false },
    ],
    loadedAtMs: 1000,
  };

  // 部分读取失败：保留持久侧边与旧子智能体快照（且保留旧 loadedAtMs 防止计时倒退），并标记 subagentsStale=true
  const merged = mergeSideSessionMenuSnapshot(prev, {
    threadId: "t-1",
    subagents: [],
    completedSubagents: [],
    completedSubagentCount: 0,
    sideThreads: [],
    subagentsError: "上游超时",
    sideThreadsComplete: false,
    sideThreadsError: "磁盘忙",
    loadedAtMs: 9000,
  });
  assert.equal(merged.subagents.length, 1);
  assert.equal(merged.completedSubagentCount, 1);
  assert.equal(merged.subagentsStale, true);
  assert.equal(merged.loadedAtMs, 1000, "降级回退旧快照时必须保留原 loadedAtMs");
  assert.deepEqual(
    merged.sideThreads.map(s => s.threadId),
    ["s-persist"],
    "仅保留持久侧边，不得误留临时侧边",
  );

  // 实时耗时与状态格式化（复用 assets/harness/format.js::formatDurationMs 单一真源，紧凑英文无空格）
  assert.equal(computeLiveElapsedMs({ elapsedMs: 5000 }, 8000, 5000), 8000);
  assert.equal(formatDurationCompact(65000), "1m5s");
  assert.equal(formatSubagentStatusText({ id: "a", status: "active", elapsedMs: 3000 }, false, 5000, 5000).label, "执行中 · 3s");
  assert.equal(formatSubagentStatusText({ id: "a", status: "active", elapsedMs: 209000 }, false, 5000, 5000, { includeActivePrefix: false }).label, "3m29s");
  assert.equal(formatSubagentStatusText({ id: "a", status: "waiting", elapsedMs: 3000 }, false, 5000, 5000).label, "等待 · 3s");
  assert.equal(formatSubagentStatusText({ id: "a", status: "waiting", elapsedMs: 3000 }, false, 5000, 5000, { includeActivePrefix: false }).label, "等待 · 3s");
  assert.equal(formatSubagentStatusText({ id: "a", status: "unknown" }, false, 5000, 5000, { includeActivePrefix: false }).label, "状态暂不可用");
  assert.equal(formatSubagentStatusText({ id: "b", outcome: "failed" }, true, 5000, 5000).label, "执行失败");
  assert.equal(resolveSideThreadStatusBadge({ threadId: "s1", running: true }).state, "active");
  assert.equal(resolveSideThreadStatusBadge({ threadId: "s2", displayState: "approval" }).label, "待审批");
});

test("测试 14：全量补齐代码质量与架构守卫（单文件 <= 900 行 / Tailwind v4 规范 / 新子模块与插槽完整接入）", () => {
  const files = readdirSync(READER_DIR).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
  const asts = new Map(files.map(name => [name, parseSourceAst(path.join(READER_DIR, name))]));

  // 1. 每个文件严格 <= 900 行，且字符串字面量中零 text-[var(--...)] 误用（忽略注释）
  for (const [name, { program, lineCount }] of asts) {
    assert.ok(lineCount <= 900, `${name} 行数为 ${lineCount}，超出单文件 900 行上限`);
    const badClass = collectStaticStrings(program).find(s => s.includes("text-[var("));
    assert.equal(badClass, undefined, `${name} 严禁使用 Tailwind v4 歧义写法 text-[var(--...)]，须使用 text-[length:var(...)]`);
  }

  // 2. 新建核心子模块齐全并复用了 @elves/ui 原语
  for (const requiredFile of ["RichFilePreviewers.tsx", "ReaderFileContextMenu.tsx", "SideSessionMenu.tsx", "ReaderExtensionViews.tsx"]) {
    assert.ok(asts.has(requiredFile), `必须包含 ${requiredFile}`);
  }

  const mediaAsts = [asts.get("RichFilePreviewers.tsx").program, asts.get("MediaAndImagePreviewers.tsx").program];
  assert.ok(
    mediaAsts.some(prog => hasAstNode(prog, n => n.type === "Identifier" && n.name === "ContainerDialog")),
    "图片/文档预览必须复用 @elves/ui ContainerDialog",
  );
  assert.ok(
    mediaAsts.some(prog => hasAstNode(prog, n => n.type === "CallExpression" && n.callee?.name === "isSafeMediaStreamUrl")),
    "音视频流式播放必须经过安全 URL 校验",
  );
  assert.ok(
    mediaAsts.some(prog => getExportedNames(prog).has("ImageDiffPreviewer")),
    "必须导出 ImageDiffPreviewer 图片 Diff 并排对比视图",
  );

  // 文件右键菜单委托 object-capabilities.js 统一构建描述符，并直接验证运行时描述符标准文案（LP-0411）
  const ctxMenuAst = asts.get("ReaderFileContextMenu.tsx").program;
  assert.ok(
    hasAstNode(ctxMenuAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "ContextMenu"),
    "文件右键菜单必须基于 @elves/ui ContextMenu",
  );
  assert.ok(
    hasAstNode(ctxMenuAst, n => n.type === "CallExpression" && n.callee?.name === "buildWorkspaceTargetMenuDescriptors"),
    "文件右键菜单必须委托 object-capabilities.js 统一构建描述符",
  );
  const switchCases = new Set(findAstNodes(ctxMenuAst, n => n.type === "SwitchCase" && n.test?.type === "Literal").map(n => n.test.value));
  for (const caseKey of ["copyPath", "copyRelativePath", "revealFile"]) {
    assert.ok(switchCases.has(caseKey), `ReaderFileContextMenu 必须处理 ${caseKey} 描述符`);
  }
  assert.ok(getExportedNames(ctxMenuAst).has("useOpenInAppsPrefetch"), "ReaderFileContextMenu 须导出 useOpenInAppsPrefetch");
  const sampleDescriptors = buildWorkspaceTargetMenuDescriptors(
    { path: "src/demo.ts", fullPath: "E:/repo/src/demo.ts", relativePath: "src/demo.ts", kind: "file" },
    { valid: true, isDesktop: true, isRemote: false, supportsRevealInExplorer: true },
    { onCopyPath: () => {}, onCopyRelativePath: () => {}, onRevealInExplorer: () => {} },
  );
  const descLabelByValue = new Map(sampleDescriptors.map(d => [d.value, d.label]));
  assert.equal(descLabelByValue.get("copyPath"), "复制路径");
  assert.equal(descLabelByValue.get("copyRelativePath"), "复制相对路径");
  assert.equal(descLabelByValue.get("revealFile"), "在 File Explorer 打开");

  const sideMenuAst = asts.get("SideSessionMenu.tsx").program;
  assert.ok(
    hasAstNode(sideMenuAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "PopoverRoot"),
    "关联会话菜单必须基于 @elves/ui PopoverRoot",
  );
  assert.ok(
    hasAstNode(sideMenuAst, n => n.type === "CallExpression" && n.callee?.name === "mergeSideSessionMenuSnapshot"),
    "关联会话菜单须接入 mergeSideSessionMenuSnapshot",
  );

  const diffAst = asts.get("DiffDetailView.tsx").program;
  const diffOpening = findAstNodes(diffAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "VirtualizedDiffView")[0];
  const diffFilePathAttr = diffOpening ? getJsxAttr(diffOpening, "filePath") : null;
  assert.equal(
    diffFilePathAttr?.value?.type === "JSXExpressionContainer" ? getMemberPath(unwrapTsExpr(diffFilePathAttr.value.expression)) : null,
    "effectiveFilePath",
    "Diff 视图必须透传完整文件路径 effectiveFilePath 给 VirtualizedDiffView",
  );
  assert.ok(
    hasAstNode(diffAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "ImageDiffPreviewer"),
    "Diff 视图必须接入图片并排对比",
  );

  const dispatcherAst = asts.get("ReaderTabContentDispatcher.tsx").program;
  for (const slotProp of ["renderSideSession", "renderSubagent"]) {
    assert.ok(
      hasAstNode(dispatcherAst, n => n.type === "Identifier" && n.name === slotProp),
      `ReaderTabContentDispatcher 须支持 ${slotProp} 插槽`,
    );
  }
});

test("测试 15：Reader 域收口守卫（清理 diffMode / 单一真源导入 / W-29 / T-D7 / W-16 / W-03 / 独立预览 / 路径与 SVG 安全校验）", async () => {
  const files = readdirSync(READER_DIR).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
  const asts = new Map(files.map(name => [name, parseSourceAst(path.join(READER_DIR, name))]));
  const standaloneAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx"));

  // 1. 彻底清除已废止的 ReaderDiffDisplayMode / diffMode 标识，且零 dangerouslySetInnerHTML JSX 属性
  for (const [name, { program }] of [...asts.entries(), ["FilePreviewStandaloneApp.tsx", standaloneAst]]) {
    assert.equal(
      hasAstNode(
        program,
        n =>
          ((n.type === "Identifier" || n.type === "TSTypeReference") &&
            (n.name === "ReaderDiffDisplayMode" || n.name === "diffMode" || n.typeName?.name === "ReaderDiffDisplayMode")) ||
          (n.type === "JSXAttribute" && n.name?.name === "dangerouslySetInnerHTML"),
      ),
      false,
      `${name} 不得残留已废止的 ReaderDiffDisplayMode / diffMode 或 dangerouslySetInnerHTML`,
    );
  }

  // 2. 单一真源去重：不得在 readerModels / changesModels / index 内留存或 value 重导出 formatByteSize / measureUtf8Bytes
  const modelsAst = asts.get("readerModels.ts").program;
  const changesAst = asts.get("changesModels.ts").program;
  const indexAst = asts.get("index.ts").program;
  assert.equal(findNamedFnOrVar(modelsAst, "formatByteSize"), null, "readerModels.ts 不得保留 formatByteSize 副本");
  assert.equal(getExportedNames(indexAst).has("formatByteSize"), false, "reader/index.ts 不得值重导出 formatByteSize");
  const modelImports = [...getImportSources(modelsAst)];
  assert.ok(
    modelImports.some(src => src.endsWith("assets/harness/file-reference.js")),
    "readerModels.ts 必须直接导入 file-reference.js 单一真源",
  );
  assert.ok(
    modelImports.some(src => src.endsWith("assets/harness/format.js")),
    "readerModels.ts 必须直接导入 format.js 单一真源",
  );
  assert.ok(
    modelImports.some(src => src.endsWith("assets/harness/core/object-capabilities.js")),
    "readerModels.ts 必须直接导入 object-capabilities.js 单一真源",
  );
  const changesImports = [...getImportSources(changesAst)];
  assert.ok(
    changesImports.some(src => src.endsWith("assets/harness/core/object-capabilities.js")),
    "changesModels.ts 必须直接导入 object-capabilities.js 单一真源",
  );
  assert.ok(
    changesImports.some(src => src.endsWith("assets/harness/session-status.js")),
    "changesModels.ts 必须直接导入 session-status.js 单一真源",
  );
  assert.equal(findNamedFnOrVar(changesAst, "measureUtf8Bytes"), null, "changesModels.ts 不得保留 measureUtf8Bytes 副本");

  // 3. W-29 与 T-D7：SideSessionMenu 复用 --menu-* 变量，服务模式置灰不加提示
  const sideMenuFile = asts.get("SideSessionMenu.tsx");
  const sideMenuStrings = collectStaticStrings(sideMenuFile.program).join("\n");
  for (const token of ["--menu-padding", "--menu-item-height", "--menu-item-padding-block", "--menu-item-padding-inline", "--menu-item-gap"]) {
    assert.ok(sideMenuStrings.includes(token), `SideSessionMenu.tsx 必须复用 CSS 变量 ${token}`);
  }
  assert.ok(
    sideMenuFile.comments.some(c => c.value.includes("用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示")),
    "SideSessionMenu.tsx 须保留服务模式只置灰不增加提示的原需求注释",
  );
  const sideSection = findAstNodes(
    sideMenuFile.program,
    n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "section" && getJsxStaticAttrString(n, "aria-label") === "侧边会话",
  )[0];
  assert.ok(sideSection, "SideSessionMenu.tsx 必须包含 aria-label='侧边会话' 分组");
  const ariaDisabledExpr = astNodeText(sideMenuFile.source, getJsxAttr(sideSection, "aria-disabled")?.value?.expression);
  assert.match(ariaDisabledExpr, /^!(?:effectiveSideThreadsEnabled|sideThreadsEnabled)\s*\?\s*"true"\s*:\s*undefined$/);

  // 4. W-16：FileIcon 接入标签栏、文件树、变更列表与详情页
  for (const iconHost of ["ReaderTabBar.tsx", "ReaderListViews.tsx", "ReaderContentViews.tsx", "RichFilePreviewers.tsx"]) {
    assert.ok(
      hasAstNode(asts.get(iconHost).program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "FileIcon"),
      `${iconHost} 必须接入 <FileIcon>`,
    );
  }

  // 5. W-03/W-04：SessionSlotView 去除开发占位提示并在 WorkspaceReader 桌面保活层同步 visible
  const extStrings = collectStaticStrings(asts.get("ReaderExtensionViews.tsx").program);
  assert.ok(extStrings.length > 0, "ReaderExtensionViews.tsx 须采集到静态字符串与 JSXText");
  assert.equal(
    extStrings.some(s => s.includes("请通过 renderSideSession 插槽挂载") || s.includes("请通过 renderSubagent 插槽挂载")),
    false,
    "SessionSlotView 不得展示开发态占位提示",
  );
  assert.ok(
    hasAstNode(asts.get("WorkspaceReaderFileMenu.tsx").program, n => n.type === "JSXAttribute" && n.name?.name === "data-session-keepalive-tab") ||
      hasAstNode(asts.get("WorkspaceReader.tsx").program, n => n.type === "JSXAttribute" && n.name?.name === "data-session-keepalive-tab"),
    "WorkspaceReader 桌面端必须保活 side/subagent 会话面板",
  );

  // 6. 独立预览窗口：GlobalTextContextMenu、createWorkspaceCopyCommands、closeActiveMediaPreviews 与事件监听
  for (const sym of ["GlobalTextContextMenu", "createWorkspaceCopyCommands", "closeActiveMediaPreviews"]) {
    assert.ok(
      hasAstNode(standaloneAst.program, n => (n.type === "Identifier" && n.name === sym) || (n.type === "JSXIdentifier" && n.name === sym)),
      `FilePreviewStandaloneApp.tsx 必须接入 ${sym}`,
    );
  }
  const standaloneStrings = new Set(collectStaticStrings(standaloneAst.program));
  assert.ok(standaloneStrings.has("elves-native-back"), "FilePreviewStandaloneApp.tsx 必须监听 elves-native-back");
  assert.ok(standaloneStrings.has("pagehide"), "FilePreviewStandaloneApp.tsx 必须监听 pagehide");

  // 7. 纯函数安全与新导出能力实测
  const {
    displayWorkspaceName,
    displayWorkspacePath,
    resolveRelativeFileLink,
    validRichFilePreview,
    validWorkspaceMediaPath,
    validWorkspaceMediaPosterPath,
    isValidReaderThreadId,
  } = readerStoreMod;
  assert.equal(displayWorkspacePath("\\\\?\\E:\\code\\demo.ts"), "E:\\code\\demo.ts");
  assert.equal(displayWorkspaceName("foo\uF03Abar.txt"), "foo:bar.txt");
  assert.equal(resolveRelativeFileLink("../shared/util.ts", "src/a/index.ts", "/harness"), "/harness/src/shared/util.ts");
  assert.equal(resolveRelativeFileLink("../../../../escape.ts", "src/index.ts"), null);
  assert.equal(validWorkspaceMediaPath(`/api/workspace/media/${"a".repeat(64)}`), true);
  assert.equal(validWorkspaceMediaPath("/api/workspace/media/short"), false);
  assert.equal(validWorkspaceMediaPosterPath(`/api/workspace/media/${"b".repeat(64)}/poster`), true);
  assert.equal(isValidReaderThreadId("side-123_ok"), true);
  assert.equal(isValidReaderThreadId("../bad"), false);

  // 主动 SVG 必须被 isSafeImageSourceUrl 拦截，静态安全 SVG 仅在 allowSvg=true 时放行
  const maliciousSvg = `data:image/svg+xml;base64,${Buffer.from('<svg onload="alert(1)"><script>alert(1)</script></svg>').toString("base64")}`;
  const benignSvg = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>').toString("base64")}`;
  assert.equal(isSafeImageSourceUrl(maliciousSvg), false);
  assert.equal(isSafeImageSourceUrl(maliciousSvg, undefined, { allowSvg: true }), false);
  assert.equal(isSafeImageSourceUrl(benignSvg), false);
  assert.equal(isSafeImageSourceUrl(benignSvg, undefined, { allowSvg: true }), true);

  // Store 越界路径、自套主会话 ID 与跨会话标题/关闭同步
  const store = createReaderStore();
  store.getState().setActiveSessionScope("thread:main-1");
  assert.equal(store.getState().openTab({ kind: "file", path: "../outside" }), null, "越界路径不得创建标签");
  assert.equal(store.getState().openTab({ kind: "side", threadId: "main-1" }), null, "不得把主会话自身 ID 打开为侧边标签");
  const openedSide = store.getState().openTab({ kind: "side", threadId: "side-77", title: "初始名" });
  assert.ok(openedSide);
  store.getState().setActiveSessionScope("thread:main-2");
  assert.equal(store.getState().updateThreadTitleAcrossSessions("side-77", "事件改名", "event"), 1);
  assert.equal(store.getState().sessions["thread:main-1"].tabs[0].title, "事件改名");
  assert.equal(store.getState().updateThreadTitleAcrossSessions("side-77", "初始名", "related"), 0, "旧菜单缓存不得覆盖较新事件名");
  assert.equal(store.getState().closeThreadTab("side-77"), 1);
  assert.equal(store.getState().sessions["thread:main-1"].tabs.length, 0);

  // validRichFilePreview 协议校验
  assert.equal(
    validRichFilePreview({
      kind: "spreadsheet",
      sheets: [{ name: "Sheet1", columnCount: 2, rows: [{ number: 1, cells: ["A", "B"] }], columnWidths: [80, 120] }],
    }),
    true,
  );
  assert.equal(
    validRichFilePreview({
      kind: "spreadsheet",
      sheets: [{ name: "Bad", columnCount: 2, rows: [{ number: 0, cells: ["A", "B"] }] }],
    }),
    false,
  );
});

test("文件页与目录预览右侧元信息：文件夹、大小（KiB 一位小数）、不支持预览与仓库分支", () => {
  const { formatFileEntryMetaLabel, resolveFileEntryRepositoryBranch } = readerStoreMod;
  assert.equal(formatFileEntryMetaLabel({ isDirectory: true }), "文件夹");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false, kind: "unsupported", size: 2048 }), "不支持预览");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false, size: 351 }), "351 B");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false, size: 1741 }), "1.7 KiB");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false, size: 22016 }), "21.5 KiB");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false, size: 173670 }), "169.6 KiB");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false, size: 1572864 }), "1.5 MiB");
  assert.equal(formatFileEntryMetaLabel({ isDirectory: false }), "");

  assert.equal(resolveFileEntryRepositoryBranch({ isDirectory: true, repository: { name: "sub-repo", git: { branch: "main" } } }), "main");
  assert.equal(
    resolveFileEntryRepositoryBranch({ isDirectory: true, repository: { name: "sub-repo", git: { detached: true, head: "abcdef012345" } } }),
    "detached@abcdef0",
  );
  assert.equal(resolveFileEntryRepositoryBranch({ isDirectory: true, repository: { name: "sub-repo", git: null } }), "分支不可用");
  assert.equal(resolveFileEntryRepositoryBranch({ isDirectory: false, repository: { name: "sub-repo", git: { branch: "main" } } }), null);

  const listViewsAst = parseSourceAst(path.join(READER_DIR, "ReaderListViews.tsx")).program;
  const contentViewAsts = [
    parseSourceAst(path.join(READER_DIR, "ReaderContentViews.tsx")).program,
    parseSourceAst(path.join(READER_DIR, "ReaderContentViewsParts.tsx")).program,
  ];
  assert.ok(getExportedNames(listViewsAst).has("FileEntryTrailingMeta"), "ReaderListViews 必须导出共享的 FileEntryTrailingMeta");
  assert.ok(
    hasAstNode(listViewsAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "FileEntryTrailingMeta"),
    "FilesTreeView 文件夹与文件行必须渲染右侧元信息",
  );
  assert.ok(
    contentViewAsts.some(prog => hasAstNode(prog, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "FileEntryTrailingMeta")),
    "FileDetailView 目录预览行必须复用右侧元信息",
  );

  const rootAppAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx")).program;
  const subagentViewAst = parseSourceAst(path.join(READER_DIR, "SubagentSessionView.tsx")).program;
  const workspaceReaderFile = parseSourceAst(path.join(READER_DIR, "WorkspaceReader.tsx"));
  assert.ok(
    hasAstNode(rootAppAst, n => {
      const prop = getObjectProp(n, "renderSubagent");
      return prop?.value?.type === "ArrowFunctionExpression" || prop?.value?.type === "FunctionExpression";
    }),
    "WorkspaceRootApp 必须传入 renderSubagent 插槽以渲染只读子智能体会话",
  );
  assert.ok(
    hasAstNode(subagentViewAst, n => {
      const prop = getObjectProp(n, "paneKind");
      return prop?.value?.type === "Literal" && prop.value.value === "subagent";
    }),
    "SubagentSessionView 必须以 paneKind='subagent' 实例化 ConversationPane",
  );
  assert.ok(
    hasAstNode(subagentViewAst, n => {
      const prop = getObjectProp(n, "readOnly");
      return prop?.value?.type === "Literal" && prop.value.value === true;
    }),
    "SubagentSessionView 必须锁定只读模式",
  );
  assert.ok(
    hasAstNode(subagentViewAst, n => n.type === "JSXAttribute" && n.name?.name === "subagentDurationLabel"),
    "SubagentSessionView 必须透传 subagentDurationLabel 给 ConversationPane 元信息条",
  );
  for (const [label, prog] of [
    ["WorkspaceReader", workspaceReaderFile.program],
    ["WorkspaceRootApp", rootAppAst],
  ]) {
    for (const field of ["updatedAtMs", "completedAtMs"]) {
      assert.ok(
        hasAstNode(prog, n => {
          const prop = getObjectProp(n, field);
          return prop?.value?.type === "MemberExpression" && prop.value.property?.name === field;
        }),
        `${label} 打开子智能体标签时须保留 ${field}`,
      );
    }
  }
  const mobileOpenInit = findNamedFnOrVar(workspaceReaderFile.program, "isMobileScreenOpen");
  assert.ok(mobileOpenInit, "WorkspaceReader 须声明 isMobileScreenOpen");
  assert.equal(
    hasAstNode(
      mobileOpenInit,
      n =>
        n.type === "BinaryExpression" &&
        n.operator === "!==" &&
        astNodeText(workspaceReaderFile.source, n.left) === "activeTab.kind" &&
        n.right?.value === "subagent",
    ),
    false,
    "手机端独立整页不得排除 subagent 只读子智能体详情",
  );
});

test("子智能体排序：分组内按最近执行时间倒序排列（updatedAtMs / completedAtMs / startedAtMs）并接入控制器、列表页与会话菜单", () => {
  const input = [
    { id: "no-ts", name: "无时间" },
    { id: "early-start-late-update", name: "早启动晚更新", startedAtMs: 1_000, updatedAtMs: 5_000 },
    { id: "late-start-only", name: "仅启动时间", startedAtMs: 4_000 },
    { id: "completed-latest", name: "最近完成", startedAtMs: 2_000, completedAtMs: 6_000 },
    { id: "tie-b", name: "同时间 B", startedAtMs: 3_000, updatedAtMs: 5_000 },
    { id: "tie-a", name: "同时间 A", startedAtMs: 3_000, updatedAtMs: 5_000 },
  ];
  const snapshotBefore = input.map(item => item.id);
  const sorted = sortSubagentsByRecent(input);
  assert.deepEqual(
    sorted.map(item => item.id),
    ["completed-latest", "tie-a", "tie-b", "early-start-late-update", "late-start-only", "no-ts"],
  );
  assert.deepEqual(
    input.map(item => item.id),
    snapshotBefore,
    "sortSubagentsByRecent 不得原地修改入参数组",
  );

  const controllerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/readerController.ts"), "utf8");
  const extensionViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderExtensionViews.tsx"), "utf8");
  const sideMenuSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SideSessionMenu.tsx"), "utf8");
  assert.match(controllerSrc, /sortSubagentsByRecent\(asArray<ReaderSubagentItem>\(raw\.subagents\)\)/);
  assert.match(controllerSrc, /sortSubagentsByRecent\(asArray<ReaderSubagentItem>\(raw\.completedSubagents\)\)/);
  assert.match(extensionViewsSrc, /sortSubagentsByRecent\(snapshot\?\.subagents \?\? \[\]\)/);
  assert.match(extensionViewsSrc, /sortSubagentsByRecent\(snapshot\?\.completedSubagents \?\? \[\]\)/);
  assert.match(sideMenuSrc, /sortSubagentsByRecent\(effectiveSnapshot\?\.subagents \?\? \[\]\)/);
});

test("变更详情页正文容器不保留四周外边距，文本 Diff 平铺贴边且不叠加重复上下边线", () => {
  const diffViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/DiffDetailView.tsx"), "utf8");
  const pierreCss = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/engines/diff/pierreDiff.css"), "utf8");
  assert.doesNotMatch(diffViewSrc, /<div className="flex min-h-0 flex-1 flex-col p-2">/, "DiffDetailView 正文外层容器不得带有 p-2 四周内边距");
  assert.match(diffViewSrc, /<div className="flex min-h-0 flex-1 flex-col">/);
  const scrollerBlock = pierreCss.match(/\.elves-pierre-diff-scroller\s*\{[\s\S]*?\}/)?.[0] ?? "";
  assert.ok(scrollerBlock.length > 0, "应存在 .elves-pierre-diff-scroller 样式块");
  assert.doesNotMatch(scrollerBlock, /border-top:|border-bottom:/, "变更详情控制栏已有底边框，Diff 滚动容器不得叠加多余上下边框");
  assert.doesNotMatch(
    diffViewSrc,
    /\(isImageDiff \|\| isBinaryOrUnsupported\)\s*&&\s*\(diffData\?\.truncated \|\| diffData\?\.message\)/,
    "二进制/不支持类型的原因已在下方 StateBlock 展示，顶部不得渲染重复描述横幅",
  );
  assert.match(diffViewSrc, /guardedText\?\.noticeMessage \|\| \(isImageDiff && \(diffData\?\.truncated \|\| diffData\?\.message\)\)/);
  const diffViewCodeOnly = diffViewSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.doesNotMatch(diffViewCodeOnly, /复制路径/, "DiffDetailView 不得保留复制路径按钮");
  assert.match(diffViewCodeOnly, />\s*换行\s*<\/Button>/, "DiffDetailView 换行按钮文案应统一为「换行」");
  // 方案 A Diff 骨架回归：移除失效 .ui-skel 与控制栏骨架，正文复用 .elves-skeleton-shimmer + 单列 44px 行号槽 + Hunk/增删微色带
  assert.doesNotMatch(diffViewCodeOnly, /ui-skel|session-tools-diff-skeleton-stat|session-tools-diff-skeleton-action/);
  assert.match(diffViewCodeOnly, /session-tools-detail-controls flex min-h-\[37px\]/);
  assert.match(diffViewCodeOnly, /<DiffDetailSkeleton \/>/);
  assert.match(diffViewCodeOnly, /elves-skeleton-shimmer/);
  assert.match(pierreCss, /\.session-tools-diff-skeleton-gutter\s*\{[\s\S]*?width:\s*44px;/);
  assert.match(pierreCss, /\.session-tools-diff-skeleton-hunk\s*\{[\s\S]*?height:\s*26px;/);
});

test("方案 B 轻柔半透阅读纸：背景图态统一文件/变更/查看文件/Diff 透明度且不涉及侧边会话与子会话", () => {
  const sheet = loadHarnessCss();
  const declOf = (rule, prop) => rule?.declarations.findLast(d => d.prop === prop)?.value;
  const hasDecl = (rule, prop) => Boolean(rule?.declarations.some(d => d.prop === prop));
  const hasRule = (selMatcher, prop, valMatcher) =>
    sheet.allRules.some(
      rule =>
        selMatcher(rule.selectorText) &&
        rule.declarations.some(d => d.prop === prop && (typeof valMatcher === "function" ? valMatcher(d.value) : d.value === valMatcher)),
    );

  // 1) 浅色 / 系统深色 / 手动深色三处核心 --reader-* 令牌
  const lightRoot = sheet.findRules(":root", { media: null }).find(r => hasDecl(r, "--reader-header-bg"));
  assert.equal(declOf(lightRoot, "--reader-header-bg"), "color-mix(in srgb, var(--bg) 36%, transparent)");
  assert.equal(declOf(lightRoot, "--reader-tab-selected-mist"), "color-mix(in srgb, var(--text) 3%, transparent)");
  assert.equal(declOf(lightRoot, "--reader-search-bg"), "color-mix(in srgb, var(--bg) 54%, transparent)");
  assert.equal(declOf(lightRoot, "--reader-list-bg"), "var(--reader-header-bg)");
  assert.equal(declOf(lightRoot, "--reader-bar-bg"), "var(--reader-header-bg)");
  assert.equal(declOf(lightRoot, "--reader-section-bg"), "transparent");
  assert.equal(declOf(lightRoot, "--reader-detail-bg"), "color-mix(in srgb, var(--bg) 44%, transparent)");
  assert.equal(declOf(lightRoot, "--reader-gutter-bg"), "color-mix(in srgb, var(--side) 46%, transparent)");
  assert.equal(declOf(lightRoot, "--reader-diff-add-bg"), "color-mix(in srgb, #daf3df 62%, transparent)");

  const darkOsRoot = sheet.findRules(':root:not([data-theme="light"])', { media: /prefers-color-scheme:\s*dark/ }).find(r => hasDecl(r, "--reader-detail-bg"));
  const manualDarkRoot = sheet.findRules(':root[data-theme="dark"]', { media: null }).find(r => hasDecl(r, "--reader-detail-bg"));
  for (const rule of [darkOsRoot, manualDarkRoot]) {
    assert.equal(declOf(rule, "--reader-tab-selected-mist"), "color-mix(in srgb, var(--text) 5%, transparent)");
    assert.equal(declOf(rule, "--reader-search-bg"), "color-mix(in srgb, var(--text) 6%, transparent)");
    assert.equal(declOf(rule, "--reader-detail-bg"), "color-mix(in srgb, var(--bg) 46%, transparent)");
    assert.equal(declOf(rule, "--reader-gutter-bg"), "color-mix(in srgb, var(--side) 50%, transparent)");
    assert.equal(declOf(rule, "--reader-diff-add-bg"), "color-mix(in srgb, #163f2b 58%, transparent)");
  }

  // 2) 严格作用域隔离：仅覆盖 files / changes / file / diff，不包含 side / subagent
  const tabRule = sheet.allRules.find(r => r.selectorText.includes("data-has-background") && r.selectorText.includes(".workspace-reader-tab.selected"));
  assert.ok(tabRule, "背景图态下文件/变更相关 4 类选中标签必须对齐页头底色");
  assert.match(tabRule.selectorText, /data-reader-tab-kind="?files"?/);
  assert.match(tabRule.selectorText, /data-reader-tab-kind="?diff"?/);
  assert.doesNotMatch(tabRule.selectorText, /side|subagent|records|task/);
  assert.equal(declOf(tabRule, "background-color"), "var(--reader-tab-selected-mist)");

  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".session-tools-heading") && !sel.includes("side") && !sel.includes("subagent"),
      "background",
      "var(--reader-header-bg)",
    ),
    true,
    "4 类视图页头应统一使用 --reader-header-bg",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".session-tools-file-search-control"), "background", "var(--reader-search-bg)"),
    true,
    "文件与变更搜索框应使用 --reader-search-bg 告别实心 bg-side",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".session-tools-repo-header"), "background", "var(--reader-repo-bg)"),
    true,
    "变更仓库头应使用 --reader-repo-bg",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".session-tools-page") && !sel.includes("overflow"),
      "background",
      "var(--reader-list-bg)",
    ),
    true,
    "文件与变更页整块 .session-tools-page 应统一承接 --reader-list-bg，消除搜索框/汇总行与页头、列表间的横带割裂",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".session-tools-files-meta"),
      "background",
      val => val === "transparent" || val === "0 0",
    ),
    true,
    "文件页元信息条应保持透明融入统一列表底面，不再单独叠涂色带",
  );
  // 对齐守卫：文件页「当前工作区」元信息栏高度、行高与间距须与变更页汇总行一致（按无序类名集合校验，解耦类顺序）
  const listViewsAst = parseSourceAst(path.join(READER_DIR, "ReaderListViews.tsx")).program;
  const filesMetaEl = findAstNodes(listViewsAst, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("session-tools-files-meta"))[0];
  assert.ok(filesMetaEl, "ReaderListViews 必须渲染 .session-tools-files-meta 元信息栏");
  assert.ok(
    hasAllTokens(getJsxClassTokens(filesMetaEl), [
      "flex",
      "min-h-[calc(1rem*0.78571*1.7+16px)]",
      "shrink-0",
      "items-center",
      "justify-between",
      "gap-2",
      "border-b",
      "border-line",
      "bg-side/40",
      "px-[14px]",
      "pt-2",
      "pb-[7px]",
      "text-[0.78571rem]",
      "leading-[1.7]",
      "text-muted",
    ]),
    "文件页「当前工作区」元信息栏必须与变更页汇总行保持一致的高度、行高与 14px/8px 间距（pb-[7px] 扣抵 1px 底边线）",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".session-tools-section-header"), "background", "var(--reader-section-bg)"),
    true,
    "变更分区头应使用 --reader-section-bg",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".session-tools-line-gutter-track"), "background", "var(--reader-gutter-bg)"),
    true,
    "源码行号槽应统一使用 --reader-gutter-bg",
  );

  // 3) Diff 滚动容器、宿主透明防双重叠底与骨架屏同源
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".elves-pierre-diff-scroller"), "background-color", "var(--reader-detail-bg)"),
    true,
    "Diff 滚动容器应使用 --reader-detail-bg",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".elves-pierre-diff-host"),
      "--diffs-bg",
      val => val === "transparent" || val === "0 0",
    ),
    true,
    "Diff 宿主 --diffs-bg 必须置透明防止与滚动容器双重叠底",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".elves-pierre-diff-host"), "--diffs-bg-addition-override", "var(--reader-diff-add-bg)"),
    true,
    "Diff 新增行背景应映射 --reader-diff-add-bg 半透语义令牌",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes(".session-tools-diff-skeleton"), "background-color", "var(--reader-detail-bg)"),
    true,
    "Diff 骨架屏应与真实 Diff 容器共用 --reader-detail-bg 消除加载闪烁",
  );
  assert.equal(
    hasRule(
      sel => sel === ".elves-pierre-diff-scroller",
      "background-color",
      val => val.replace(/\s+/g, "") === "var(--code,#f7f7f7)",
    ),
    true,
    "无背景图时 Diff 容器应保留原有 var(--code)",
  );
});

test("文件查看精简工具栏（无复制/复制路径/行号/沙盒预览/浏览器打开）且行号列自适应等宽并对齐 v0.1.3 配色", () => {
  const fileView = parseSourceAst(path.join(READER_DIR, "ReaderContentViews.tsx"));
  const htmlView = parseSourceAst(path.join(READER_DIR, "HtmlPreviewView.tsx"));
  const richPreview = parseSourceAst(path.join(READER_DIR, "RichFilePreviewers.tsx"));
  const dialogPreview = parseSourceAst(path.join(READER_DIR, "MediaLightboxDialogs.tsx"));

  const fileViewTextNodes = collectStaticStrings(fileView.program);
  assert.ok(fileViewTextNodes.length > 0, "ReaderContentViews.tsx 须采集到静态字符串与 JSXText");
  const jsxButtonText = el =>
    (el.children ?? [])
      .map(ch => (ch.type === "JSXText" ? ch.value.trim() : ch.type === "JSXExpressionContainer" ? collectStaticStrings(ch.expression).join("") : ""))
      .join("")
      .trim();

  for (const forbidden of ["沙盒预览", "浏览器打开", "复制路径", "已复制正文"]) {
    assert.equal(
      fileViewTextNodes.some(s => s.includes(forbidden)),
      false,
      `FileDetailView 不得保留「${forbidden}」`,
    );
  }
  const fileButtons = findAstNodes(fileView.program, n => n.type === "JSXElement" && jsxNameOf(n) === "Button");
  assert.equal(
    fileButtons.some(el => jsxButtonText(el) === "自动换行"),
    false,
    "FileDetailView 不得保留旧「自动换行」按钮文案",
  );
  assert.equal(
    fileButtons.some(el => jsxButtonText(el) === "行号" || getJsxAttr(el.openingElement, "aria-pressed")?.value?.expression?.name === "showLineNumbers"),
    false,
    "FileDetailView 不得渲染行号开关按钮",
  );
  const wrapBtn = fileButtons.find(el => jsxButtonText(el) === "换行");
  const modeSegmented = findAstNodes(fileView.program, n => n.type === "JSXElement" && jsxNameOf(n) === "Segmented")[0];
  assert.ok(wrapBtn && modeSegmented && wrapBtn.start < modeSegmented.start, "文件查看「换行」按钮必须位于「预览 / 源码」分段切换左侧");

  // 默认始终显示行号，并使用固定 gutterWidthCss 等宽列与 v0.1.3 对齐配色
  const showLineNumbersInit = findNamedFnOrVar(fileView.program, "showLineNumbers");
  assert.equal(showLineNumbersInit?.type === "Literal" && showLineNumbersInit.value === true, true, "源码视图默认始终显示行号");
  const maxLineLabelLenInit = unwrapTsExpr(findNamedFnOrVar(fileView.program, "maxLineLabelLen"));
  assert.ok(
    maxLineLabelLenInit?.type === "BinaryExpression" &&
      maxLineLabelLenInit.operator === "+" &&
      hasAstNode(
        maxLineLabelLenInit.right,
        n =>
          n.type === "ConditionalExpression" &&
          hasAstNode(n.test, t => getMemberPath(t) === "windowNav.enabled") &&
          hasAstNode(n.test, t => t.type === "UnaryExpression" && t.operator === "!" && getMemberPath(t.argument) === "windowNav.isAtStart") &&
          unwrapTsExpr(n.consequent)?.type === "Literal" &&
          unwrapTsExpr(n.consequent).value === 1 &&
          unwrapTsExpr(n.alternate)?.type === "Literal" &&
          unwrapTsExpr(n.alternate).value === 0,
      ),
    "FileDetailView 须按最大行号长度并在分窗非起始段（windowNav.enabled && !windowNav.isAtStart）补偿 +1 槽宽",
  );
  const fileViewParts = parseSourceAst(path.join(READER_DIR, "ReaderContentViewsParts.tsx"));
  const gutterTrackEl =
    findAstNodes(fileView.program, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("session-tools-line-gutter-track"))[0] ??
    findAstNodes(fileViewParts.program, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("session-tools-line-gutter-track"))[0];
  assert.ok(gutterTrackEl, "FileDetailView 须渲染 .session-tools-line-gutter-track 全高贯通行号背景轨");
  assert.ok(
    hasAllTokens(getJsxClassTokens(gutterTrackEl), ["border-r", "border-line", "bg-[color-mix(in_srgb,var(--side)_70%,transparent)]"]),
    "行号列配色与右边框必须对齐 v0.1.3 基线并全高贯通",
  );
  const lineNumberSpan =
    findAstNodes(fileView.program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "span" && Boolean(getJsxAttr(n, "data-file-line-number")))[0] ??
    findAstNodes(fileViewParts.program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "span" && Boolean(getJsxAttr(n, "data-file-line-number")))[0];
  assert.ok(lineNumberSpan && getJsxAttr(lineNumberSpan, "style"), "行号列必须绑定固定 width/flex style 避免 +9/+10 错位");
  const lineStyleObj = unwrapTsExpr(getJsxAttr(lineNumberSpan, "style").value?.expression);
  assert.ok(getObjectProp(lineStyleObj, "width") && getObjectProp(lineStyleObj, "flex"), "行号列 style 必须同时锁定 width 与 flex");

  // HtmlPreviewView（LP-0187 用户裁决）：去除安全沙盒徽章，降级态改「浏览器打开」调用 onOpenExternal，并保留预览/源码切换
  const htmlStrings = collectStaticStrings(htmlView.program);
  assert.ok(htmlStrings.length > 0, "HtmlPreviewView.tsx 须采集到静态字符串与 JSXText");
  assert.equal(
    htmlStrings.some(s => s.includes("安全沙盒")),
    false,
    "HtmlPreviewView 不得显示安全沙盒徽章",
  );
  const htmlButtons = findAstNodes(htmlView.program, n => n.type === "JSXElement" && jsxNameOf(n) === "Button");
  assert.equal(
    htmlButtons.some(el => jsxButtonText(el) === "查看源码"),
    false,
    "HtmlPreviewView 降级态不得保留「查看源码」按钮（LP-0187）",
  );
  const openExternalBtn = htmlButtons.find(el => jsxButtonText(el) === "浏览器打开");
  assert.ok(
    openExternalBtn && hasAstNode(getJsxAttr(openExternalBtn, "onClick"), n => n.type === "CallExpression" && n.callee?.name === "onOpenExternal"),
    "HtmlPreviewView 降级态必须提供「浏览器打开」按钮并调用 onOpenExternal",
  );
  const htmlSeg = findAstNodes(htmlView.program, n => n.type === "JSXElement" && jsxNameOf(n) === "Segmented")[0];
  const htmlSegLabels = findAstNodes(htmlSeg, n => n.type === "Property" && !n.computed && n.key?.name === "label" && n.value?.type === "Literal").map(
    n => n.value.value,
  );
  assert.deepEqual(htmlSegLabels, ["预览", "源码"], "HTML 预览与 MD 保持统一预览/源码分段切换");

  assert.equal(
    hasAstNode(
      fileView.program,
      n =>
        (n.type === "JSXIdentifier" && n.name === "TextWindowToolbar") ||
        (n.type === "JSXAttribute" && n.name?.name === "data-reader-text-window-bar") ||
        (n.type === "Literal" && typeof n.value === "string" && n.value.includes("文件超过 4 MiB 内联预览上限")),
    ),
    false,
    "FileDetailView 不得保留手动分窗按钮条或 4 MiB 提示条",
  );
  for (const [name, prog] of [
    ["RichFilePreviewers", richPreview.program],
    ["MediaLightboxDialogs", dialogPreview.program],
  ]) {
    assert.equal(
      hasAstNode(
        prog,
        n =>
          (n.type === "Identifier" && n.name === "tableTextAvailable") ||
          (n.type === "Literal" && typeof n.value === "string" && n.value.includes("按文本查看")) ||
          (n.type === "JSXText" && n.value.includes("按文本查看")),
      ),
      false,
      `${name} 不得保留「按文本查看」按钮或 tableTextAvailable`,
    );
  }
  assert.ok(
    collectStaticStrings(dialogPreview.program).some(s => s.includes("提取文字")),
    "UnavailableFileCard 应保留 PDF「提取文字」入口",
  );
  for (const slotName of ["RichDocumentHeaderMeta", "ArchiveHeaderMeta", "RichDocumentHeaderActions", "ArchiveHeaderActions"]) {
    assert.ok(
      hasAstNode(fileView.program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === slotName),
      `FileDetailView 须在第 2 层复用 <${slotName}>`,
    );
  }
  for (const previewerName of ["RichDocumentPreviewer", "ArchiveTreePreviewer"]) {
    const opening = findAstNodes(fileView.program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === previewerName)[0];
    assert.ok(opening && getJsxAttr(opening, "hideHeader"), `FileDetailView 挂载 ${previewerName} 时必须传入 hideHeader 隐藏独立第 3 层栏`);
  }
});

test("mergeTextWindowSegment 支持双向无缝拼接、2 MiB 滑动窗口淘汰、版本切换重置与双层调用幂等", () => {
  const CHUNK = 256 * 1024;
  const TOTAL = 6 * 1024 * 1024;
  assert.equal(TEXT_WINDOW_MAX_RETAINED_BYTES, 2 * 1024 * 1024);

  // 1. 向下顺向拼接与超过 2 MiB 自动淘汰最早头部段
  let cur = {
    path: "logs/huge.log",
    text: "chunk-0|",
    size: TOTAL,
    totalBytes: TOTAL,
    windowStart: 0,
    windowEnd: CHUNK,
    windowFirst: 0,
    fileVersion: "v1",
    truncated: true,
    windowChunks: [{ start: 0, end: CHUNK, text: "chunk-0|" }],
  };
  for (let i = 1; i <= 9; i += 1) {
    cur = mergeTextWindowSegment(
      cur,
      {
        path: "logs/huge.log",
        text: `chunk-${i}|`,
        size: TOTAL,
        totalBytes: TOTAL,
        windowStart: i * CHUNK,
        windowEnd: (i + 1) * CHUNK,
        windowFirst: 0,
        fileVersion: "v1",
        truncated: true,
      },
      "next",
    );
  }
  // 10 段共 2.5 MiB -> 淘汰前 2 段，保留 chunk-2..chunk-9（正好 2 MiB = 8 段）
  assert.equal(cur.windowChunks.length, 8);
  assert.equal(cur.windowStart, 2 * CHUNK);
  assert.equal(cur.windowEnd, 10 * CHUNK);
  assert.equal(cur.text.startsWith("chunk-2|"), true);
  assert.equal(cur.text.endsWith("chunk-9|"), true);
  assert.equal(cur.truncated, true);

  // 2. 幂等保护：controller 已合并并淘汰后，hook 再次用旧 prev 调用不会重复拼接或压扁 windowChunks
  const stalePrev = {
    path: "logs/huge.log",
    text: "chunk-0|chunk-1|",
    size: TOTAL,
    totalBytes: TOTAL,
    windowStart: 0,
    windowEnd: 2 * CHUNK,
    windowFirst: 0,
    fileVersion: "v1",
    truncated: true,
  };
  const idempotent = mergeTextWindowSegment(stalePrev, cur, "next");
  assert.equal(idempotent, cur);
  assert.equal(idempotent.windowChunks.length, 8);

  // 3. 向上前置拼接与超过 maxRetainedBytes 自动淘汰最远尾部段
  let up = {
    path: "logs/huge.log",
    text: "tail-3",
    size: TOTAL,
    totalBytes: TOTAL,
    windowStart: 3 * CHUNK,
    windowEnd: 4 * CHUNK,
    windowFirst: 0,
    fileVersion: "v1",
    truncated: true,
    windowChunks: [{ start: 3 * CHUNK, end: 4 * CHUNK, text: "tail-3" }],
  };
  up = mergeTextWindowSegment(
    up,
    {
      path: "logs/huge.log",
      text: "tail-2|",
      size: TOTAL,
      totalBytes: TOTAL,
      windowStart: 2 * CHUNK,
      windowEnd: 3 * CHUNK,
      windowFirst: 0,
      fileVersion: "v1",
      truncated: true,
    },
    "prev",
    2 * CHUNK,
  );
  up = mergeTextWindowSegment(
    up,
    {
      path: "logs/huge.log",
      text: "tail-1|",
      size: TOTAL,
      totalBytes: TOTAL,
      windowStart: CHUNK,
      windowEnd: 2 * CHUNK,
      windowFirst: 0,
      fileVersion: "v1",
      truncated: true,
    },
    "prev",
    2 * CHUNK,
  );
  assert.equal(up.windowChunks.length, 2);
  assert.equal(up.windowStart, CHUNK);
  assert.equal(up.windowEnd, 3 * CHUNK);
  assert.equal(up.text, "tail-1|tail-2|");

  // 4. 文件版本变化或偏移不连续时回退整窗替换，防止跨字符拼接错位
  const versionReset = mergeTextWindowSegment(
    up,
    {
      path: "logs/huge.log",
      text: "new-version",
      size: TOTAL,
      totalBytes: TOTAL,
      windowStart: 3 * CHUNK,
      windowEnd: 4 * CHUNK,
      windowFirst: 0,
      fileVersion: "v2",
      truncated: true,
    },
    "next",
  );
  assert.equal(versionReset.text, "new-version");
  assert.equal(versionReset.windowChunks.length, 1);

  const nonAdjacentReset = mergeTextWindowSegment(
    up,
    {
      path: "logs/huge.log",
      text: "jumped",
      size: TOTAL,
      totalBytes: TOTAL,
      windowStart: 5 * CHUNK,
      windowEnd: 6 * CHUNK,
      windowFirst: 0,
      fileVersion: "v1",
      truncated: true,
    },
    "next",
  );
  assert.equal(nonAdjacentReset.text, "jumped");
  assert.equal(nonAdjacentReset.windowChunks.length, 1);
});

test("Diff 内容去除头信息显示：stripDiffFileHeaders 与主 Diff 引擎均不渲染 diff --git / index / --- / +++ 头行", async () => {
  const { stripDiffFileHeaders, createElvesPierreDiffOptions, parsePierreFileDiff, countPierreDiffStats } = pierreDiffMod;
  const { DiffHunksRenderer } = await import("@pierre/diffs");

  const sampleGitDiff = [
    "diff --git a/apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts b/apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts",
    "index e84c263cd..37cdcd658 100644",
    "--- a/apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts",
    "+++ b/apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts",
    "@@ -214,3 +214,4 @@ export function normalizeEnvironmentInstances(",
    "       const linkedError = directError;",
    "       const legacyDefault = false;",
    "+      const connectionMode = obj.connectionMode;",
    "       const record = {};",
  ].join("\n");

  // 1. stripDiffFileHeaders 剥离标准 git diff 文件头并保留 @@ 块头与缩进上下文行
  const stripped = stripDiffFileHeaders(sampleGitDiff);
  assert.equal(stripped.startsWith("@@ -214,3 +214,4 @@ export function normalizeEnvironmentInstances("), true);
  assert.doesNotMatch(stripped, /^diff --git /m);
  assert.doesNotMatch(stripped, /^index e84c263cd/m);
  assert.doesNotMatch(stripped, /^--- a\//m);
  assert.doesNotMatch(stripped, /^\+\+\+ b\//m);
  assert.match(stripped, /^       const linkedError = directError;$/m, "上下文行首空格不得被 trim 误删");

  // 2. 覆盖新增/重命名扩展头、多文件 patch、CRLF 换行，且不误删 hunk 正文内以 --- / +++ 开头的变更行
  const trickyDiff = [
    "diff --git a/docs/a.md b/docs/b.md",
    "old mode 100644",
    "new mode 100755",
    "similarity index 85%",
    "rename from docs/a.md",
    "rename to docs/b.md",
    "index 1111111..2222222",
    "--- a/docs/a.md",
    "+++ b/docs/b.md",
    "@@ -1,3 +1,3 @@",
    " # Title",
    "--- old hr",
    "+++ new hr",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "index 0000000..abcdef1",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,1 @@",
    "+export const ok = true;",
  ].join("\r\n");
  const strippedTricky = stripDiffFileHeaders(trickyDiff);
  assert.equal(
    strippedTricky,
    ["@@ -1,3 +1,3 @@", " # Title", "--- old hr", "+++ new hr", "@@ -0,0 +1,1 @@", "+export const ok = true;"].join("\n"),
    "必须跳过所有扩展文件头并完整保留 hunk 正文内的 --- / +++ 代码变更行",
  );

  // 3. 裸 --- / +++ 头剥离；纯正文无头信息保持原样
  assert.equal(stripDiffFileHeaders("--- a/x.ts\n+++ b/x.ts\n@@ -1,1 +1,1 @@\n-old\n+new"), "@@ -1,1 +1,1 @@\n-old\n+new");
  assert.equal(stripDiffFileHeaders("--- standalone\nkeep"), "--- standalone\nkeep");

  // 4. 主 Diff 详情引擎（@pierre/diffs）在 disableFileHeader: true 下渲染标准 git diff 也不输出文件头
  const options = createElvesPierreDiffOptions({ wrapLines: false, themeType: "dark" });
  assert.equal(options.disableFileHeader, true);
  const fileDiff = parsePierreFileDiff(sampleGitDiff, "apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts");
  assert.ok(fileDiff);
  const stats = countPierreDiffStats([fileDiff]);
  assert.deepEqual(stats, { additions: 1, deletions: 0 });
  const renderer = new DiffHunksRenderer(options);
  const rendered = await renderer.asyncRender(fileDiff);
  const html = renderer.renderFullHTML(rendered);
  assert.equal(html.includes("diff --git"), false, "主 Diff 渲染不得包含 diff --git 头");
  assert.equal(html.includes("index e84c263cd"), false, "主 Diff 渲染不得包含 index 头");
  assert.equal(html.includes("--- a/"), false, "主 Diff 渲染不得包含 --- 文件头");
  assert.equal(html.includes("+++ b/"), false, "主 Diff 渲染不得包含 +++ 文件头");
  assert.equal(html.includes("data-diffs-header"), false, "主 Diff 渲染不得包含库内置文件头节点");
  assert.equal(html.includes("@@ -214,3 +214,4 @@"), true, "主 Diff 渲染必须保留 @@ 差异块头");

  // 5. 会话内联编辑差异回退路径经 B.6 恢复的 formatEditedFileRecordsText 调用 stripDiffFileHeaders
  const msgViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx"), "utf8");
  const projectorsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/workspaceViewProjectors.ts"), "utf8");
  assert.match(msgViewsSrc, /formatEditedFileRecordsText\(file\)/, "EditedFilesSummaryCard 内联 diff 必须通过 formatEditedFileRecordsText 渲染");
  assert.match(
    projectorsSrc,
    /export function formatEditedFileRecordsText[\s\S]*?stripDiffFileHeaders\(record\.diff\)/,
    "formatEditedFileRecordsText 内联 diff 必须调用 stripDiffFileHeaders 剥离文件头信息",
  );
});

test("UIP-0324 / UIP-0346 / UIP-0347：文件树与变更列表 52px 页头元数据透传、汇总行、Windows 长路径前缀兼容与移动端去重", async t => {
  // 1. UIP-0347：normalizeReaderPath 剥离 Windows \\?\ / //?/ 前缀且不放行越界遍历
  assert.equal(normalizeReaderPath("\\\\?\\E:\\code\\junes\\github\\CodexPlusPlus\\"), "E:/code/junes/github/CodexPlusPlus");
  assert.equal(normalizeReaderPath("//?/E:/code/junes/github/CodexPlusPlus/"), "E:/code/junes/github/CodexPlusPlus");
  assert.equal(normalizeReaderPath("\\\\?\\E:\\code\\..\\escape"), "");

  // 2. UIP-0347 & UIP-0346：多仓库分组从 Windows verbatim root 正确提取真实目录名，并支持后端 unavailable / detachedHead 分支状态
  const changesMeta = {
    root: "\\\\?\\E:\\code\\junes\\github\\CodexPlusPlus",
    truncated: true,
    message: "部分仓库或文件未能完整读取，请查看仓库状态后刷新。",
    git: { branch: "main", detachedHead: null },
    repositories: [
      { path: "", root: "\\\\?\\E:\\code\\junes\\github\\CodexPlusPlus\\", git: { branch: "main", detachedHead: null } },
      {
        path: ".dev-tools/uv-cache/sdists-v9",
        root: "\\\\?\\E:\\code\\junes\\github\\CodexPlusPlus\\.dev-tools\\uv-cache\\sdists-v9",
        git: { unavailable: true },
        error: "当前会话的工作目录不在 Git 仓库中",
      },
    ],
  };
  const changeFiles = [{ path: "crates/elves-core/src/debug_baseline.rs", repository: "", section: "unstaged", status: "M" }];
  const repoGroups = groupChangesByRepository(changeFiles, changesMeta);
  assert.equal(repoGroups.length, 2);
  assert.equal(repoGroups[0].label, "CodexPlusPlus", "根仓库目录名不得因 \\\\?\\ 前缀退化为「当前仓库」");
  assert.equal(repoGroups[0].fileCount, 1);
  assert.equal(repoGroups[0].branchLabel, "main");
  assert.equal(repoGroups[1].label, ".dev-tools/uv-cache/sdists-v9");
  assert.equal(repoGroups[1].branchLabel, "分支不可用");
  assert.equal(formatGitBranchLabel({ branch: null, detachedHead: "0123456789abcdef0123456789abcdef01234567" }), "分离 HEAD · 01234567");
  assert.equal(formatGitBranchLabel({ branch: null, detachedHead: null }), "无 Git 分支");
  assert.equal(formatGitBranchLabel(null), "");
  assert.equal(formatChangesSummaryLine(changeFiles, changesMeta), "2 个仓库 · 1 项变更");
  assert.equal(formatChangesSummaryLine(changeFiles, { ...changesMeta, truncated: false }), "2 个仓库 · 1 项变更");
  assert.equal(formatChangesSummaryLine([], { ...changesMeta, repositories: [] }), "");
  assert.equal(formatChangesSummaryLine(changeFiles, { root: "/repo" }), "1 项变更");

  // 3. UIP-0324：readerController.loadDirectory 透传 /api/workspace/files 的 root 与 git 元数据，并在 notModified 静默复核后保持不丢失
  const { reader, tab, notify, tick } = liveFixture(t, (_, body) => {
    if (body.ifRevision === "rev-files-1") return { watchId: "files-meta", notModified: true, revision: "rev-files-1" };
    return {
      watchId: "files-meta",
      revision: "rev-files-1",
      root: "E:/code/junes/github/CodexPlusPlus",
      path: "",
      git: { branch: "main", detachedHead: null },
      files: [{ path: "Cargo.toml", name: "Cargo.toml", kind: "file", size: 4200 }],
    };
  });
  const filesTabId = await reader.openFilesTab({ threadId: "a" });
  assert.ok(filesTabId);
  assert.equal(tab(filesTabId).filesMeta?.root, "E:/code/junes/github/CodexPlusPlus");
  assert.equal(tab(filesTabId).filesMeta?.git?.branch, "main");
  notify("files-meta");
  await tick(500);
  assert.equal(tab(filesTabId).filesMeta?.root, "E:/code/junes/github/CodexPlusPlus", "notModified 静默复核不得丢弃 filesMeta.root");
  assert.equal(tab(filesTabId).filesMeta?.git?.branch, "main");

  // 4. 源码结构守卫：桌面 52px 页头、变更汇总行、title 去 \\?\ 与移动端 hideDetailHeader 透传防双页头
  const listViewsSrc = [
    readFileSync(path.join(READER_DIR, "ReaderListViews.tsx"), "utf8"),
    readFileSync(path.join(READER_DIR, "ReaderListViewsParts.tsx"), "utf8"),
  ].join("\n");
  const dispatcherSrc = readFileSync(path.join(READER_DIR, "ReaderTabContentDispatcher.tsx"), "utf8");
  assert.match(listViewsSrc, /className="session-tools-heading flex min-h-\[52px\]/, "文件树与变更列表必须恢复 52px .session-tools-heading 页头");
  assert.match(listViewsSrc, /title=\{displayWorkspacePath\(repo\.root\) \|\| repo\.label\}/, "仓库分组头 title 必须经 displayWorkspacePath 剥离 \\\\?\\ 前缀");
  assert.match(listViewsSrc, /\$\{repo\.label\} · \$\{repo\.fileCount\}/, "仓库分组头必须按「<目录名> · <数量>」格式显示");
  assert.match(listViewsSrc, /formatChangesSummaryLine\(/, "变更列表必须展示仓库变更汇总行");
  assert.doesNotMatch(listViewsSrc, /meta\?\.truncated \|\| meta\?\.message/, "变更列表不得再渲染全局 meta.truncated / meta.message 强告警横条");
  assert.match(dispatcherSrc, /<FilesTreeView[\s\S]*?hideDetailHeader=\{hideDetailHeader\}/, "FilesTreeView 必须透传 hideDetailHeader 防止移动端双页头");
  assert.match(dispatcherSrc, /<ChangesListView[\s\S]*?hideDetailHeader=\{hideDetailHeader\}/, "ChangesListView 必须透传 hideDetailHeader 防止移动端双页头");
});

test("UIP-0296 / UIP-0297：全屏视频灯箱居中布局与 760px 手机收紧规则、稳定 dimensions 引用与 reset 后起播顺序", () => {
  const appCss = loadUiStylesheet("app-workspace");
  assert.equal(
    appCss.getDeclarationValue(".video-preview-dialog", "--preview-min-width", { media: null }),
    "280px",
    "全屏视频灯箱须定义 --preview-min-width: 280px（UIP-0296）",
  );
  assert.equal(appCss.getDeclarationValue(".video-preview-panel", "display", { media: null }), "flex", ".video-preview-panel 须启用 flex 布局（UIP-0296）");
  assert.equal(appCss.getDeclarationValue(".video-preview-panel", "flex-direction", { media: null }), "column", ".video-preview-panel 须纵向排列（UIP-0296）");
  assert.equal(appCss.getDeclarationValue(".video-preview-panel", "align-items", { media: null }), "center", ".video-preview-panel 须水平居中（UIP-0296）");
  assert.equal(
    appCss.getDeclarationValue(".video-preview-panel", "padding", { media: null }),
    "8px 12px 10px",
    ".video-preview-panel 内边距须对齐基线 8px 12px 10px（UIP-0296）",
  );
  assert.equal(
    appCss.getDeclarationValue(".video-preview-panel", "padding", { media: /max-width:\s*760px/ }),
    "6px 8px 8px",
    "<=760px 手机断点 .video-preview-panel 内边距须收紧为 6px 8px 8px（UIP-0296 手机连带）",
  );
  assert.equal(
    appCss.getDeclarationValue(".video-preview-controls", "column-gap", { media: /max-width:\s*760px/ }),
    "8px",
    "<=760px 手机断点 .video-preview-controls 列间距须收紧为 8px（UIP-0296 手机连带）",
  );

  // AST 核验 SharedVideoLightbox Hook 调用顺序与稳定 dimensions 引用（不耦合缩进/换行）
  const lightboxFile = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/media/SharedVideoLightbox.tsx"));
  const stableDimsInit = findNamedFnOrVar(lightboxFile.program, "stableDimensions");
  assert.ok(
    stableDimsInit?.type === "CallExpression" && stableDimsInit.callee?.name === "useMemo",
    "SharedVideoLightbox 须用 useMemo 记忆化 stableDimensions 防止重渲染误触发 releaseVideoElement（UIP-0297）",
  );
  const stableDeps = stableDimsInit.arguments[1]?.elements?.map(el => el.name) ?? [];
  assert.deepEqual(stableDeps, ["dimWidth", "dimHeight"], "stableDimensions 依赖须仅为标量 [dimWidth, dimHeight]");

  const ctrlCall = findAstNodes(lightboxFile.program, n => n.type === "CallExpression" && n.callee?.name === "useSharedVideoController")[0];
  assert.ok(ctrlCall, "SharedVideoLightbox 须调用 useSharedVideoController");
  assert.equal(getObjectProp(ctrlCall.arguments[0], "dimensions")?.value?.name, "stableDimensions", "useSharedVideoController 须接收稳定的 stableDimensions");
  const controlsBarEl = findAstNodes(lightboxFile.program, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("max-[760px]:gap-x-2"))[0];
  assert.ok(controlsBarEl, "控制栏须对齐 760px 手机端 8px 列间距（UIP-0296 手机连带）");

  const layoutEffectCall = findAstNodes(lightboxFile.program, n => n.type === "CallExpression" && n.callee?.name === "useLayoutEffect")[0];
  const autoplayEffectCall = findAstNodes(
    lightboxFile.program,
    n =>
      n.type === "CallExpression" &&
      n.callee?.name === "useEffect" &&
      hasAstNode(
        n.arguments[0],
        inner =>
          inner.type === "IfStatement" &&
          inner.test?.name === "autoplay" &&
          hasAstNode(inner.consequent, c => c.type === "CallExpression" && c.callee?.property?.name === "startPlayback"),
      ),
  )[0];
  assert.ok(layoutEffectCall && ctrlCall.start < layoutEffectCall.start, "useSharedVideoController 须声明在布局 effect 之前");
  assert.ok(
    autoplayEffectCall && autoplayEffectCall.start > layoutEffectCall.start,
    "autoplay 起播须位于 useSharedVideoController 之后的 useEffect，确保在 handleResetState 与 closedRef 复位后执行（UIP-0297）",
  );

  const previewerFile = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/FileVideoPreviewer.tsx"));
  const lightboxDimsInit = findNamedFnOrVar(previewerFile.program, "lightboxDimensions");
  assert.ok(
    lightboxDimsInit?.type === "CallExpression" && lightboxDimsInit.callee?.name === "useMemo",
    "FileVideoPreviewer 须记忆化 lightboxDimensions 传入 SharedVideoLightbox（UIP-0297）",
  );
  const lightboxOpening = findAstNodes(previewerFile.program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "SharedVideoLightbox")[0];
  assert.equal(
    getJsxAttr(lightboxOpening, "dimensions")?.value?.expression?.name,
    "lightboxDimensions",
    "SharedVideoLightbox 须消费记忆化后的 lightboxDimensions",
  );
  assert.ok(
    hasAstNode(
      previewerFile.program,
      n =>
        n.type === "LogicalExpression" &&
        n.operator === "||" &&
        n.left?.name === "wasPlaying" &&
        n.right?.type === "BinaryExpression" &&
        n.right.operator === "===" &&
        n.right.left?.name === "currentPos" &&
        n.right.right?.value === 0,
    ),
    "文件预览从 0:00 打开全屏视频灯箱须默认 autoplay=true（UIP-0297）",
  );
});

function createMiniHooksRuntime() {
  const states = [];
  const refs = [];
  const memos = [];
  const effects = [];
  const pendingEffects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let dirtyState = false;
  const memoize = (fn, deps, invoke) => {
    const i = memoIdx++;
    const prev = memos[i];
    const changed = !prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
    if (changed) memos[i] = { deps: deps ? [...deps] : [], value: invoke ? fn() : fn };
    return memos[i].value;
  };
  const hooks = {
    useState(initial) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      const setState = next => {
        const resolved = typeof next === "function" ? next(states[i]) : next;
        if (!Object.is(states[i], resolved)) {
          states[i] = resolved;
          dirtyState = true;
        }
      };
      return [states[i], setState];
    },
    useRef(initial) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
    useMemo: (fn, deps) => memoize(fn, deps, true),
    useCallback: (fn, deps) => memoize(fn, deps, false),
    useEffect(fn, deps) {
      const i = effectIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]));
      if (changed) {
        effects[i] = { deps: deps ? [...deps] : [], cleanup: prev?.cleanup ?? null };
        pendingEffects.push({ idx: i, fn });
      }
    },
  };
  return {
    hooks,
    resetIndices() {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      dirtyState = false;
    },
    isDirty: () => dirtyState,
    flushEffects() {
      while (pendingEffects.length > 0) {
        const { idx, fn } = pendingEffects.shift();
        effects[idx].cleanup?.();
        const cleanup = fn();
        effects[idx].cleanup = typeof cleanup === "function" ? cleanup : null;
      }
    },
    unmount() {
      for (const eff of effects) eff?.cleanup?.();
    },
  };
}

function createMiniEventTarget(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev);
    },
  };
}

test("UIP-0308：图片预览加载态 .file-image-viewport 互斥隐藏不与 flex 共存、就绪态切回 flex 且源切换无重置竞态", async () => {
  const imgHarness = await createTsxHarness("MediaAndImagePreviewers.tsx", ["ImageFilePreviewer"]);
  const { render, flushEffects, unmount, find, isDirty } = imgHarness;
  const classTokens = node =>
    String(node?.props?.className ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);

  try {
    const imgA = "/api/workspace/media/82851f113c67420cbebdc9acea0704c7c2a2ee76196a48a89e438ad0e8eae059";
    const imgB = "/api/workspace/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const propsA = {
      filePath: "docs/architecture/elves-system-architecture.drawio.png",
      fileData: { path: "docs/architecture/elves-system-architecture.drawio.png", text: "", imageUrl: imgA, width: 2400, height: 1900 },
    };

    // 1. 加载态：展示居中状态文案，.file-image-viewport 必须隐藏且不与 Tailwind flex 共存（防止覆盖 [hidden]）
    const loadingTree = render("ImageFilePreviewer", propsA);
    const statusEl = find(loadingTree, n => n.type === "p" && n.props?.role === "status");
    const loadingViewport = find(loadingTree, n => classTokens(n).includes("file-image-viewport"));
    const loadingImg = find(loadingTree, n => n.type === "img");
    assert.ok(statusEl, "图片加载态必须显示 role=status 占位文案");
    assert.equal(loadingViewport?.props?.hidden, true, "图片加载态 .file-image-viewport 必须保留 hidden 属性");
    assert.equal(classTokens(loadingViewport).includes("hidden"), true, "图片加载态 .file-image-viewport 必须使用 hidden（display: none）");
    assert.equal(classTokens(loadingViewport).includes("flex"), false, "图片加载态 .file-image-viewport 禁止同时挂载 flex 覆盖原生 hidden");

    // 2. 首次挂载 onLoad 先于首轮 useEffect 到达后冲刷 effect：不得被无条件重置回 loading
    loadingImg.props.onLoad({ currentTarget: { naturalWidth: 2400, naturalHeight: 1900 } });
    flushEffects();
    const readyTree = render("ImageFilePreviewer", propsA);
    flushEffects();
    const readyViewport = find(readyTree, n => classTokens(n).includes("file-image-viewport"));
    const readyTrigger = find(readyTree, n => classTokens(n).includes("file-image-trigger"));
    const readyImg = find(readyTree, n => n.type === "img");
    assert.equal(isDirty(), false, "就绪态重渲染不得产生多余状态回退");
    assert.equal(
      find(readyTree, n => n.type === "p" && n.props?.role === "status"),
      null,
      "就绪态必须卸载加载中占位文案",
    );
    assert.equal(readyViewport?.props?.hidden, false, "就绪态 .file-image-viewport 必须移除 hidden");
    assert.equal(classTokens(readyViewport).includes("flex"), true, "就绪态 .file-image-viewport 必须切回 flex 居中布局");
    assert.equal(classTokens(readyViewport).includes("hidden"), false, "就绪态 .file-image-viewport 不得残留 hidden 类");
    assert.equal(classTokens(readyTrigger).includes("cursor-zoom-in"), true, "须保留 UIP-0342 图片放大光标 cursor-zoom-in");
    assert.equal(classTokens(readyImg).includes("max-w-full") && classTokens(readyImg).includes("max-h-full"), true, "须保留 UIP-0342 100% 自适应上限");

    // 3. 切换图片源（sourceResetKey 变化）：首帧无需等待 effect 即同步回退加载态并隐藏视口，加载后再次切回 flex
    const propsB = {
      filePath: "docs/architecture/next.png",
      fileData: { path: "docs/architecture/next.png", text: "", imageUrl: imgB, width: 1200, height: 800 },
    };
    const switchedLoadingTree = render("ImageFilePreviewer", propsB);
    const switchedViewport = find(switchedLoadingTree, n => classTokens(n).includes("file-image-viewport"));
    assert.ok(
      find(switchedLoadingTree, n => n.type === "p" && n.props?.role === "status"),
      "切换图片源首帧须立即显示加载文案",
    );
    assert.equal(switchedViewport?.props?.hidden, true, "切换图片源首帧 .file-image-viewport 须立即隐藏");
    assert.equal(classTokens(switchedViewport).includes("hidden") && !classTokens(switchedViewport).includes("flex"), true, "切换图片源首帧须互斥切回 hidden");

    find(switchedLoadingTree, n => n.type === "img").props.onLoad({ currentTarget: { naturalWidth: 1200, naturalHeight: 800 } });
    flushEffects();
    const switchedReadyTree = render("ImageFilePreviewer", propsB);
    const switchedReadyViewport = find(switchedReadyTree, n => classTokens(n).includes("file-image-viewport"));
    assert.equal(
      find(switchedReadyTree, n => n.type === "p" && n.props?.role === "status"),
      null,
      "新图片就绪后须移除加载文案",
    );
    assert.equal(switchedReadyViewport?.props?.hidden, false, "新图片就绪后须恢复显示视口");
    assert.equal(
      classTokens(switchedReadyViewport).includes("flex") && !classTokens(switchedReadyViewport).includes("hidden"),
      true,
      "新图片就绪后须切回 flex",
    );
  } finally {
    unmount();
  }
});

test("PKG-S1-READER-01：React #185 同代次重置幂等、Cargo.lock Shiki 增量高亮、标签行高、根目录去重与独立预览重试", async () => {
  // 1. UIP-0003 / 0237 / 0299 / 0305：pagehide/授权重置后传入同代次 authEpoch 必须幂等不递增且零多余通知
  const store = createReaderStore({ storage: null });
  let notifyCount = 0;
  store.subscribe(() => {
    notifyCount++;
  });
  store.getState().setActiveSessionScope("thread:react185");
  store.getState().openTab({ kind: "file", path: "Cargo.lock" }, "thread:react185");
  notifyCount = 0;
  store.getState().disposeAllSessions();
  assert.equal(store.getState().authEpoch, 2);
  assert.equal(notifyCount, 1);
  const dupReset = store.getState().resetForAuthChange(2);
  assert.equal(dupReset.authEpoch, 2, "同代次 resetForAuthChange 不得自增为 currentEpoch + 1");
  assert.equal(store.getState().authEpoch, 2);
  assert.equal(notifyCount, 1, "空会话同代次幂等重置不得触发订阅者重复渲染");
  assert.equal(store.getState().resetForAuthChange(5).authEpoch, 5);
  assert.equal(store.getState().resetForAuthChange().authEpoch, 6);

  const readerFile = parseSourceAst(path.join(READER_DIR, "WorkspaceReader.tsx"));
  const ctxMenuFile = parseSourceAst(path.join(READER_DIR, "ReaderFileContextMenu.tsx"));
  assert.ok(
    hasAstNode(
      readerFile.program,
      n =>
        n.type === "IfStatement" &&
        astNodeText(readerFile.source, n.test).replace(/\s+/g, " ") === "store.getState().authEpoch !== authEpoch" &&
        hasAstNode(n.consequent, c => c.type === "CallExpression" && c.callee?.property?.name === "resetForAuthChange"),
    ),
    "WorkspaceReader 仅在 store 尚未同步目标代次时回写 resetForAuthChange",
  );
  assert.ok(
    hasAstNode(ctxMenuFile.program, n => n.type === "IfStatement" && astNodeText(ctxMenuFile.source, n.test) === "prevAuthEpochRef.current === authEpoch"),
    "useOpenInAppsPrefetch 须跳过首次挂载与同代次空重置",
  );
  assert.ok(
    hasAstNode(
      ctxMenuFile.program,
      n =>
        n.type === "ConditionalExpression" &&
        astNodeText(ctxMenuFile.source, n.test) === "Object.keys(prev).length === 0" &&
        n.consequent?.name === "prev" &&
        n.alternate?.type === "ObjectExpression" &&
        n.alternate.properties.length === 0,
    ),
    "useOpenInAppsPrefetch 空缓存不得写入新对象引用",
  );

  // 2. UIP-0332：Cargo.lock 与 .cargo/config.toml 经共享 Shiki 增量高亮产出彩色 elves-hl-* 类名
  const hl = await importWorkspaceModule("apps/elves-workspace/src/engines/highlight/sharedHighlighter.ts");
  assert.equal(hl.resolveShikiLanguageFromFilePath("Cargo.lock"), "toml");
  assert.equal(hl.resolveShikiLanguageFromFilePath(".cargo/config.toml"), "toml");
  assert.equal(hl.resolveShikiLanguageFromFilePath("README.txt"), null);
  assert.equal(hl.resolveShikiLanguageFromFilePath("runtime.log"), null);

  const sampleText = ["# This file is automatically @generated by Cargo.", "version = 4", "", "[[package]]", 'name = "adler2"'].join("\n");
  const sampleLines = sampleText.split("\n");
  const sourceKey = hl.buildFileCodeHighlightKey(true, "tab-hl", "Cargo.lock", undefined, sampleText);
  const driver = hl.createFileCodeHighlightDriver();
  let emitCount = 0;
  const syncHighlight = lastVisibleRowIndex =>
    driver.sync({
      enabled: true,
      visible: true,
      tabId: "tab-hl",
      filePath: "Cargo.lock",
      sourceText: sampleText,
      linesPending: false,
      lineCount: sampleLines.length,
      getLine: idx => sampleLines[idx] ?? "",
      lastVisibleRowIndex,
      targetLine: null,
    });
  const doneSnap = await new Promise(resolve => {
    driver.subscribe(snap => {
      emitCount++;
      if (snap && snap.lines.length === sampleLines.length) resolve(snap);
    });
    syncHighlight(4);
  });
  const commentTokens = hl.getHighlightedLineTokens(doneSnap, sourceKey, 0, sampleLines[0]);
  const headerTokens = hl.getHighlightedLineTokens(doneSnap, sourceKey, 3, sampleLines[3]);
  const stringTokens = hl.getHighlightedLineTokens(doneSnap, sourceKey, 4, sampleLines[4]);
  assert.ok(
    commentTokens?.some(tok => tok.className.includes("elves-hl-")),
    "Cargo.lock 注释须产出 Shiki 类名",
  );
  assert.ok(
    headerTokens?.some(tok => tok.className.includes("elves-hl-d-ffb757")),
    "TOML 表头须产出高亮类名",
  );
  assert.ok(
    stringTokens?.some(tok => tok.className.includes("elves-hl-d-addcff")),
    "TOML 字符串须产出高亮类名",
  );
  assert.equal(stringTokens.map(tok => tok.text).join(""), sampleLines[4], "Shiki token 拼接须精确还原原文");
  const emitsBeforeScroll = emitCount;
  syncHighlight(2);
  assert.equal(emitCount, emitsBeforeScroll, "已覆盖行范围内滚动不得重复触发高亮推送");
  driver.dispose();

  // 3. UIP-0309 / UIP-0333 / UIP-0344 与手机连带页头守卫（AST 校验无序类名与分支逻辑）
  const tabBarFile = parseSourceAst(path.join(READER_DIR, "ReaderTabBar.tsx"));
  const contentViewsAst = parseSourceAst(path.join(READER_DIR, "ReaderContentViews.tsx")).program;
  const standaloneFile = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx"));
  const mobileOverlayFile = parseSourceAst(path.join(READER_DIR, "MobileReaderOverlay.tsx"));

  const tabSelectEl = findAstNodes(tabBarFile.program, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("workspace-reader-tab-select"))[0];
  assert.ok(tabSelectEl, "ReaderTabBar 须渲染 .workspace-reader-tab-select");
  assert.ok(getJsxClassTokens(tabSelectEl).has("leading-[normal]"), "UIP-0309：标签按钮须恢复 leading-[normal] 防止下伸字符裁切");

  const subtitleInit = findNamedFnOrVar(contentViewsAst, "showDetailPathSubtitle");
  assert.ok(
    subtitleInit && hasAstNode(subtitleInit, n => n.type === "Identifier" && n.name === "displayBaseName"),
    "UIP-0333：根目录文件详情页头须基于 displayBaseName 去重路径",
  );
  // UIP-0344：独立预览参数无效错误态在两处（初始化 state 回调 & 渲染分支）均须保留重试按钮
  assert.ok(
    hasAstNode(standaloneFile.program, n => {
      const errProp = getObjectProp(n, "bootError");
      const retryProp = getObjectProp(n, "retryable");
      return errProp?.value?.value === "文件预览参数无效，请从文件或变更列表重新打开。" && retryProp?.value?.value === true;
    }),
    "UIP-0344：独立预览参数无效状态对象须保留 retryable: true",
  );
  assert.ok(
    hasAstNode(
      standaloneFile.program,
      n =>
        n.type === "BlockStatement" &&
        hasAstNode(
          n,
          s =>
            s.type === "ExpressionStatement" &&
            s.expression?.callee?.name === "setBootError" &&
            s.expression.arguments[0]?.value === "文件预览参数无效，请从文件或变更列表重新打开。",
        ) &&
        hasAstNode(n, s => s.type === "ExpressionStatement" && s.expression?.callee?.name === "setRetryable" && s.expression.arguments[0]?.value === true),
    ),
    "UIP-0344：独立预览参数无效态须调用 setRetryable(true) 保留重试按钮",
  );
  assert.ok(
    hasAstNode(
      mobileOverlayFile.program,
      n =>
        n.type === "ConditionalExpression" && astNodeText(mobileOverlayFile.source, n.test) === 'activeTab?.kind === "files"' && n.consequent?.value === "文件",
    ),
    "手机端文件树顶栏标题须还原为「文件」",
  );
  assert.equal(
    hasAstNode(
      readerFile.program,
      n => n.type === "LogicalExpression" && n.operator === "&&" && astNodeText(readerFile.source, n).includes('activeTab.kind === "files" && onLoadFiles'),
    ),
    false,
    "手机端文件树顶栏不得渲染刷新按钮",
  );

  // 4. UIP-0014 / UIP-0310 / UIP-0311 / UIP-0312 / UIP-0315 / UIP-0316 基线回归守卫
  const buttonStrings = collectStaticStrings(parseSourceAst(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Button.tsx")).program);
  const mobileNavStrings = collectStaticStrings(parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/MobileBottomNav.tsx")).program);
  assert.equal(
    buttonStrings.some(s => s.includes("transition-[background-color,border-color,color,opacity]")),
    false,
    "UIP-0014：Button 须沿用 motion-overlays.css @layer base 的 0.15s ease 过渡",
  );
  assert.equal(
    mobileNavStrings.some(s => s.includes("transition-[background-color,color,opacity]")),
    false,
    "UIP-0014 手机连带：MobileBottomNav 底栏按钮须沿用基线 0.15s ease 过渡",
  );

  const asideEl = findAstNodes(
    readerFile.program,
    n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "aside" && getJsxClassTokens(n).has("workspace-reader"),
  )[0];
  assert.ok(
    asideEl && getJsxStaticAttrString(asideEl, "aria-label") === "工作区标签面板" && getJsxClassTokens(asideEl).has("flex-col"),
    "UIP-0310：阅读面板容器 aria-label 须为「工作区标签面板」且 flex-col",
  );
  const tabListEl = findAstNodes(tabBarFile.program, n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "role") === "tablist")[0];
  assert.ok(
    tabListEl &&
      getJsxStaticAttrString(tabListEl, "aria-label") === "工作区标签页" &&
      hasAllTokens(getJsxClassTokens(tabListEl), ["workspace-reader-tabs", "items-center"]),
    "UIP-0311：tablist aria-label 须为「工作区标签页」且配合悬浮圆角标签垂直居中（items-center）",
  );
  assert.ok(
    hasAllTokens(getJsxClassTokens(tabSelectEl), ["rounded-[7px]", "py-[5px]", "pr-[9px]", "pl-[9px]"]),
    "2026-12-29 方案 A：桌面端标签按钮须使用对称 5px 9px 5px 9px 内边距与 7px 圆角",
  );
  assert.equal(getJsxClassTokens(tabSelectEl).has("max-w-[185px]"), false, "2026-12-24：主按钮须移除 max-w-[185px] 使标签放满外框 220px");

  const tabTitleEl = findAstNodes(tabBarFile.program, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("workspace-reader-tab-title"))[0];
  assert.ok(
    tabTitleEl && hasAllTokens(getJsxClassTokens(tabTitleEl), ["min-w-0", "flex-1", "overflow-hidden", "whitespace-nowrap"]),
    "2026-12-24：标签标题须取消 truncate 改为尾部线性渐隐",
  );
  assert.equal(getJsxClassTokens(tabTitleEl).has("truncate"), false, "2026-12-24：标签标题不得保留 ... truncate");
  assert.ok(
    hasAstNode(tabBarFile.program, n => n.type === "CallExpression" && n.callee?.name === "syncQuoteOverflowInRoot"),
    "2026-12-24：ReaderTabBar 须复用 syncQuoteOverflowInRoot 同步溢出渐隐标记",
  );

  const tabCloseEl = findAstNodes(tabBarFile.program, n => n.type === "JSXElement" && getJsxClassTokens(n.openingElement).has("workspace-reader-tab-close"))[0];
  assert.ok(
    tabCloseEl &&
      hasAllTokens(getJsxClassTokens(tabCloseEl.openingElement), ["inline-flex", "h-6", "w-6", "items-center", "justify-center"]) &&
      hasAstNode(
        tabCloseEl,
        n =>
          n.type === "JSXOpeningElement" &&
          jsxNameOf(n) === "Icon" &&
          getJsxStaticAttrString(n, "name") === "close" &&
          getJsxAttr(n, "size")?.value?.expression?.value === 14,
      ),
    '2026-12-29：标签关闭按钮须改用 inline-flex 居中的矢量 <Icon name="close" size={14} /> 替代偏心字符 ×',
  );
  assert.equal(
    hasAstNode(tabCloseEl, n => n.type === "JSXText" && n.value.trim() === "×"),
    false,
    "2026-12-29：标签关闭按钮不得残留受字体基线影响偏下的字符 ×",
  );

  const appSheet = loadUiStylesheet("app-workspace");
  const tabTitleBaseDecls = appSheet.getDeclarationEntries(".workspace-reader-tab-title");
  assert.ok(
    tabTitleBaseDecls.some(d => d.prop === "text-overflow" && d.value === "clip"),
    ".workspace-reader-tab-title 须设置 text-overflow: clip",
  );
  const tabTitleFadeDecls = appSheet.getDeclarationEntries('.workspace-reader-tab-title[data-quote-overflow="true"]');
  assert.ok(
    tabTitleFadeDecls.some(d => d.prop === "mask-image" && d.value.includes("calc(100% - 16px)") && d.value.includes("transparent 100%")),
    '.workspace-reader-tab-title[data-quote-overflow="true"] 须应用 16px → transparent 右侧线性渐隐',
  );
  // 2026-12-29 方案 A（UI-045 单一真源收口）：移动端回退占位（pr 6px / mr 4px），桌面表面（:root:not([data-ui-surface="mobile"])）不占位绝对定位浮层 + 标题右缘渐隐让位（36px → 19px）
  const isDesktopSurfaceSel = sel => typeof sel === "string" && sel.includes(':root:not([data-ui-surface="mobile"])');
  const tabSelectFallback = appSheet.findRules(".workspace-reader-tab-select", { media: null })[0];
  const tabCloseFallback = appSheet.findRules(".workspace-reader-tab-close", { media: null })[0];
  assert.ok(
    tabSelectFallback && tabSelectFallback.declarations.some(d => d.prop === "padding-right" && d.value === "6px"),
    "移动端回退态须保留 .workspace-reader-tab-select padding-right: 6px",
  );
  assert.ok(
    tabCloseFallback && tabCloseFallback.declarations.some(d => d.prop === "margin-right" && d.value === "4px"),
    "移动端回退态须保留 .workspace-reader-tab-close margin-right: 4px",
  );
  const tabCloseDesktop = appSheet.allRules.find(r => r.selectorText === ':root:not([data-ui-surface="mobile"]) .workspace-reader-tab-close');
  assert.ok(tabCloseDesktop, '桌面表面须在 :root:not([data-ui-surface="mobile"]) 定义 .workspace-reader-tab-close 浮层规则');
  for (const [prop, expected] of [
    ["position", "absolute"],
    ["top", "0"],
    ["right", "4px"],
    ["bottom", "0"],
    ["margin-block", "auto"],
    ["opacity", "0"],
    ["pointer-events", "none"],
  ]) {
    assert.ok(
      tabCloseDesktop.declarations.some(d => d.prop === prop && d.value === expected),
      `桌面端浮层关闭按钮须声明 ${prop}: ${expected}`,
    );
  }
  const tabSelectDesktop = appSheet.allRules.find(r => r.selectorText === ':root:not([data-ui-surface="mobile"]) .workspace-reader-tab-select');
  assert.ok(
    tabSelectDesktop && tabSelectDesktop.declarations.some(d => d.prop === "padding-right" && d.value === "9px"),
    "桌面端 .workspace-reader-tab-select 须对称使用 padding-right: 9px",
  );
  const tabCloseHover = appSheet.allRules.find(
    r =>
      isDesktopSurfaceSel(r.selectorText) &&
      r.selectorText.includes(".workspace-reader-tab:hover .workspace-reader-tab-close") &&
      r.selectorText.includes(":has(:focus-visible)"),
  );
  assert.ok(
    tabCloseHover &&
      tabCloseHover.declarations.some(d => d.prop === "opacity" && d.value === "1") &&
      tabCloseHover.declarations.some(d => d.prop === "pointer-events" && d.value === "auto"),
    "桌面端 Hover / :has(:focus-visible) 须显现关闭按钮并恢复 pointer-events（避免指针点击激活后常显）",
  );
  const tabTitleHoverMask = appSheet.allRules.find(
    r =>
      isDesktopSurfaceSel(r.selectorText) &&
      r.selectorText.includes(".workspace-reader-tab:hover .workspace-reader-tab-title") &&
      r.selectorText.includes(":has(:focus-visible)"),
  );
  assert.ok(
    tabTitleHoverMask &&
      tabTitleHoverMask.declarations.some(d => d.prop === "mask-image" && d.value.includes("calc(100% - 36px)") && d.value.includes("calc(100% - 19px)")),
    "桌面端 Hover / :has(:focus-visible) 须对标题右缘应用 36px → 19px mask-image 渐隐让位（对齐 24×24 悬停底框左缘）",
  );
  const toggleBtn = findAstNodes(tabBarFile.program, n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "aria-label") === "隐藏标签页")[0];
  assert.ok(
    toggleBtn && getJsxAttr(toggleBtn, "aria-expanded")?.value?.expression?.name === "panelOpen",
    "UIP-0043 / UIP-0315：展开态显隐开关按钮须声明 aria-expanded={panelOpen}",
  );
  const newTabBtn = findAstNodes(tabBarFile.program, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("workspace-reader-new-tab"))[0];
  assert.equal(getJsxClassTokens(newTabBtn).has("transition-colors"), false, "UIP-0316：新建标签（+）按钮须沿用基线 0.15s ease 过渡");
  assert.equal(getJsxClassTokens(toggleBtn).has("transition-colors"), false, "UIP-0316：显隐开关按钮须沿用基线 0.15s ease 过渡");
});

test("PKG-S2-TABS-01：标签栏新标签图标/配色、新建与关闭按钮文案对齐及会话菜单分组头部按钮基线回归", async () => {
  // 真实渲染 ReaderTabBar 断言新标签 SVG 图标、配色、悬浮圆角标签（用户要求（2026-12-22）：34px 高、10px 四角全圆角闭合，52px 顶栏垂直居中）与无障碍名称
  const tabBarH = await createTsxHarness("ReaderTabBar.tsx", ["ReaderTabBar"], {
    document: { documentElement: { dataset: {} }, addEventListener() {}, removeEventListener() {} },
    ...createStubComponents(["ContextMenu", "FileIcon"]),
    useLayoutEffect: () => {},
    pulseEnteringAttribute: () => {},
    syncQuoteOverflowInRoot: () => {},
    resolveReaderTabKeyAction: readerStoreMod.resolveReaderTabKeyAction,
    resolveSideThreadStatusBadge,
  });
  try {
    const tokensOf = node => classTokensFromText(node?.props?.className);
    const tree = tabBarH.render(
      "ReaderTabBar",
      buildReaderTabBarBaseProps({
        scopeKey: "thread:tabs-s2",
        tabs: [{ id: "tab-launch", kind: "launcher", title: "新标签页" }],
        activeTabId: "tab-launch",
        onOpenLauncher: () => {},
      }),
    );

    // UIP-0040 / UIP-0066：新标签页前置图标 14×14px viewBox="0 0 20 20"、text-muted 不随激活态加深
    const iconWrap = tabBarH.find(tree, n => tokensOf(n).has("workspace-reader-tab-icon"));
    assert.ok(iconWrap && tokensOf(iconWrap).has("text-muted"), "UIP-0066：新标签页前置图标须使用 text-muted，不随激活态加深");
    const svg = tabBarH.find(iconWrap, n => n.type === "svg");
    assert.equal(svg?.props?.viewBox, "0 0 20 20", "UIP-0040：新标签页前置图标须使用 viewBox 0 0 20 20");
    assert.equal(svg?.props?.width, 14);
    assert.equal(svg?.props?.height, 14);
    assert.equal(svg?.props?.strokeWidth, 1.3);
    assert.equal(tabBarH.find(svg, n => n.type === "path")?.props?.d, "M5 10h10M10 5v10");

    // 悬浮圆角标签（52px 顶栏、34px 高、10px 四角全圆角闭合）与无障碍名称
    const toolbar = tabBarH.find(tree, n => tokensOf(n).has("workspace-reader-toolbar"));
    assert.ok(
      hasAllTokens(tokensOf(toolbar), [
        "flex",
        "min-h-[52px]",
        "min-w-0",
        "shrink-0",
        "items-center",
        "gap-[4px]",
        "border-b",
        "border-line",
        "bg-[color-mix(in_srgb,var(--bg)_72%,transparent)]",
        "py-0",
        "pr-[24px]",
        "pl-[8px]",
      ]),
      "悬浮圆角标签：标签栏须维持 52px 高与 72% 背景透明度并垂直居中",
    );
    const tabList = tabBarH.find(tree, n => n.props?.role === "tablist");
    assert.equal(tabList?.props?.["aria-label"], "工作区标签页", "UIP-0045：tablist aria-label 须为「工作区标签页」");
    assert.ok(hasAllTokens(tokensOf(tabList), ["workspace-reader-tabs", "items-center", "gap-[4px]"]));
    assert.equal(tokensOf(tabList).has("mb-[-1px]"), false, "悬浮圆角标签：tablist 不得再压住顶栏底线");

    const tabItem = tabBarH.find(tree, n => tokensOf(n).has("workspace-reader-tab"));
    assert.ok(
      hasAllTokens(tokensOf(tabItem), ["h-[34px]", "min-w-[100px]", "max-w-[220px]", "rounded-[10px]", "border", "items-center"]),
      "悬浮圆角标签：标签须为 34px 高、四角 10px 圆角且四边闭合",
    );
    assert.equal(tokensOf(tabItem).has("border-b-0"), false, "悬浮圆角标签：标签不得去掉底边框");
    const tabSelect = tabBarH.find(tree, n => tokensOf(n).has("workspace-reader-tab-select"));
    assert.ok(hasAllTokens(tokensOf(tabSelect), ["flex", "h-full", "min-w-0"]));
    const closeBtn = tabBarH.find(tree, n => tokensOf(n).has("workspace-reader-tab-close"));
    const closeIcon = tabBarH.find(closeBtn, n => n.type === "Icon");
    assert.equal(closeIcon?.props?.name, "close", "2026-12-29：标签关闭按钮须使用居中矢量 close 图标");
    assert.equal(closeIcon?.props?.size, 14);

    // UIP-0041 / UIP-0043 / UIP-0046 / UIP-0313 / UIP-0314：新建 + 与显隐开关齐平及语义标签
    const newTabBtn = tabBarH.find(tree, n => tokensOf(n).has("workspace-reader-new-tab"));
    assert.equal(newTabBtn?.props?.["aria-label"], "新建标签页");
    assert.equal(newTabBtn?.props?.title, "新建标签页");
    assert.equal(tokensOf(newTabBtn).has("mb-[3px]"), false);
    assert.equal(tokensOf(newTabBtn).has("mb-[9.5px]"), false);
    const toggleBtn = tabBarH.find(tree, n => n.props?.["aria-label"] === "隐藏标签页");
    assert.equal(toggleBtn?.props?.["aria-expanded"], true, "UIP-0043：展开态显隐开关须声明 aria-expanded={panelOpen}");
    assert.equal(tokensOf(toggleBtn).has("mb-[9.5px]"), false);
  } finally {
    tabBarH.unmount();
  }

  // UIP-0066 / UIP-0044 / UIP-0322：AST 核验 renderTabLeadingIcon 签名、aside aria-label 及会话菜单分组头部按钮基线
  const tabBarAst = parseSourceAst(path.join(READER_DIR, "ReaderTabBar.tsx")).program;
  const leadingIconFn = findNamedFnOrVar(tabBarAst, "renderTabLeadingIcon");
  assert.ok(leadingIconFn);
  assert.equal(
    (leadingIconFn.params ?? []).some(p => p.name === "isActive"),
    false,
    "UIP-0066：标签前置图标不得按 isActive 切换为 text-fg / text-fg-secondary",
  );
  const readerAst = parseSourceAst(path.join(READER_DIR, "WorkspaceReader.tsx")).program;
  assert.ok(
    hasAstNode(readerAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "aside" && getJsxStaticAttrString(n, "aria-label") === "工作区标签面板"),
    "UIP-0044：右侧多标签面板容器 aria-label 须为「工作区标签面板」",
  );

  const sideMenuAst = parseSourceAst(path.join(READER_DIR, "SideSessionMenu.tsx")).program;
  const subToggleBtn = findAstNodes(
    sideMenuAst,
    n =>
      n.type === "JSXElement" &&
      jsxNameOf(n.openingElement) === "button" &&
      getJsxAttr(n.openingElement, "aria-expanded")?.value?.expression?.name === "subagentsExpanded",
  )[0];
  assert.ok(
    subToggleBtn &&
      hasAllTokens(getJsxClassTokens(subToggleBtn.openingElement), ["elves-focus-ring", "flex", "size-[1.25em]", "leading-none"]) &&
      hasAstNode(
        subToggleBtn,
        n =>
          n.type === "JSXOpeningElement" &&
          jsxNameOf(n) === "Icon" &&
          getJsxStaticAttrString(n, "name") === "chevronDown" &&
          getJsxStaticAttrString(n, "size") === "100%",
      ),
    "UIP-0322：子智能体折叠箭头按钮须为 flex + leading-none（11px）与 100% SVG",
  );
  const createBtn = findAstNodes(
    sideMenuAst,
    n => n.type === "JSXElement" && jsxNameOf(n.openingElement) === "button" && getJsxStaticAttrString(n.openingElement, "data-menu-key") === "create",
  )[0];
  assert.ok(
    createBtn &&
      hasAllTokens(getJsxClassTokens(createBtn.openingElement), ["elves-focus-ring", "flex", "size-[1.25em]", "leading-none"]) &&
      hasAstNode(
        createBtn,
        n =>
          n.type === "JSXOpeningElement" &&
          jsxNameOf(n) === "Icon" &&
          getJsxStaticAttrString(n, "name") === "plus" &&
          getJsxStaticAttrString(n, "size") === "100%",
      ),
    "UIP-0322：新建侧边会话「+」按钮须为 flex + leading-none（11px）与 100% SVG",
  );
  assert.equal(
    collectStaticStrings(sideMenuAst).some(s => s.includes("inline-grid size-[1.25em]")),
    false,
    "UIP-0322：会话菜单分组头部操作按钮不得使用 inline-grid",
  );
});

test("PKG-S3-READER-02（UIP-0359 / UIP-0363）：子智能体与后台任务列表页头对齐文件/变更样式、无框刷新按钮及手机单页头防叠加", () => {
  const extAst = parseSourceAst(path.join(READER_DIR, "ReaderExtensionViews.tsx")).program;
  const listViewsAst = parseSourceAst(path.join(READER_DIR, "ReaderListViews.tsx")).program;
  const dispatcherAst = parseSourceAst(path.join(READER_DIR, "ReaderTabContentDispatcher.tsx")).program;
  const mobileOverlayFile = parseSourceAst(path.join(READER_DIR, "MobileReaderOverlay.tsx"));

  // 1. UIP-0359 / UIP-0363：页头样式类集合与文件/变更页头逐项一致（解耦顺序）
  const listHeaderEl = findAstNodes(
    listViewsAst,
    n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "header" && getJsxClassTokens(n).has("session-tools-heading"),
  )[0];
  const extHeaderInit = findNamedFnOrVar(extAst, "READER_EXTENSION_LIST_HEADER_CLASS");
  assert.ok(listHeaderEl && extHeaderInit?.type === "Literal", "须存在文件/变更页头与扩展列表页头常量");
  assert.deepEqual(
    [...classTokensFromText(extHeaderInit.value)].sort(),
    [...getJsxClassTokens(listHeaderEl)].sort(),
    "UIP-0359 / UIP-0363：子智能体与后台任务列表页头样式须与文件/变更页头完全一致",
  );

  // 2. 刷新按钮采用无框透明 32×32 图标按钮，两列表均保留标题、计数与无框刷新入口
  const extRefreshInit = findNamedFnOrVar(extAst, "READER_EXTENSION_REFRESH_BUTTON_CLASS");
  assert.ok(
    extRefreshInit?.type === "Literal" &&
      hasAllTokens(classTokensFromText(extRefreshInit.value), [
        "session-tools-refresh",
        "h-8",
        "w-8",
        "min-h-8",
        "min-w-8",
        "shrink-0",
        "border-0",
        "bg-transparent",
        "text-fg",
      ]),
    "UIP-0359 / UIP-0363：列表页头刷新按钮须为 32×32 border-0 bg-transparent 无框样式",
  );
  for (const [fnName, ariaLabel] of [
    ["SubagentsListView", "刷新子智能体列表"],
    ["TaskRecordsListView", "刷新后台任务记录"],
  ]) {
    const fnNode = findNamedFnOrVar(extAst, fnName);
    assert.ok(fnNode, `ReaderExtensionViews 须定义 ${fnName}`);
    const refreshBtn = findAstNodes(
      fnNode,
      n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "Button" && getJsxStaticAttrString(n, "aria-label") === ariaLabel,
    )[0];
    assert.ok(refreshBtn, `${fnName} 须渲染 aria-label="${ariaLabel}" 的刷新按钮`);
    assert.equal(getJsxStaticAttrString(refreshBtn, "variant"), "plain", `${fnName} 刷新按钮须为 variant="plain" 无框样式`);
    assert.equal(getJsxAttr(refreshBtn, "className")?.value?.expression?.name, "READER_EXTENSION_REFRESH_BUTTON_CLASS");
  }

  // 3. 手机连带修复：透传 hideDetailHeader 消除双页头/双刷新按钮，并在 MobileReaderOverlay 顶栏补回子智能体计数摘要
  for (const viewName of ["SubagentsListView", "TaskRecordsListView"]) {
    const opening = findAstNodes(dispatcherAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === viewName)[0];
    assert.ok(
      opening && getJsxAttr(opening, "hideDetailHeader")?.value?.expression?.name === "hideDetailHeader",
      `${viewName} 必须透传 hideDetailHeader 防止移动端双页头`,
    );
  }
  assert.ok(
    hasAstNode(
      mobileOverlayFile.program,
      n =>
        n.type === "IfStatement" &&
        astNodeText(mobileOverlayFile.source, n.test) === 'activeTab.kind === "subagents"' &&
        hasAstNode(n.consequent, c => c.type === "CallExpression" && c.callee?.name === "formatSubagentsSummaryLabel"),
    ),
    "UIP-0359 手机连带：MobileReaderOverlay 顶栏副标题须展示子智能体计数摘要",
  );
  assert.ok(
    hasAstNode(
      mobileOverlayFile.program,
      n =>
        n.type === "ConditionalExpression" &&
        astNodeText(mobileOverlayFile.source, n.test) === 'activeTab?.kind === "subagents"' &&
        n.consequent?.value === "刷新子智能体列表",
    ),
    "UIP-0359 手机连带：MobileReaderOverlay 须为 subagents 刷新按钮声明语义 aria-label",
  );
  assert.ok(
    hasAstNode(
      mobileOverlayFile.program,
      n =>
        n.type === "ConditionalExpression" &&
        astNodeText(mobileOverlayFile.source, n.test) === 'activeTab?.kind === "records"' &&
        n.consequent?.value === "刷新后台任务记录",
    ),
    "UIP-0363 手机连带：MobileReaderOverlay 须为 records 刷新按钮声明语义 aria-label",
  );
});

test("目录项禁止触发文件级 open-in-targets 预热与打开方式子菜单（防目录悬停 422 回归）", () => {
  const ctxMenuSrc = readFileSync(path.join(READER_DIR, "ReaderFileContextMenu.tsx"), "utf8");
  const listViewsSrc = readFileSync(path.join(READER_DIR, "ReaderListViews.tsx"), "utf8");

  assert.match(
    ctxMenuSrc,
    /const loadNow = useCallback\([\s\S]{0,280}target\.kind === "directory"\)\s*return;/,
    "useOpenInAppsPrefetch.loadNow 必须跳过 directory，避免向只接受常规文件的 /api/workspace/open-in-targets 发送目录返回 422",
  );
  assert.match(
    ctxMenuSrc,
    /const scheduleHoverPrefetch = useCallback\([\s\S]{0,180}target\.kind === "directory"\)\s*return;/,
    "useOpenInAppsPrefetch.scheduleHoverPrefetch 必须跳过 directory",
  );
  assert.match(ctxMenuSrc, /if \(!isDir && allowDesktopHostActions && onOpenInApp\)/, "目录右键菜单不得展示只面向常规文件的打开方式子菜单");
  assert.match(
    listViewsSrc,
    /if \(!node\.isDirectory\)\s*actions\.onItemHoverPrefetch\?\.\(ctxTarget\)/,
    "文件树目录行悬停不得触发文件级 open-in-targets 预热",
  );
});

test("2026-12-18 回归：手机端会话菜单子页面动画对准基线（100% 右侧推入推出 + 双层独立 MobileScreen 栈）", () => {
  const uiSheet = loadUiStylesheet("ui-workspace");
  const mobileScreenSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/MobileScreen.tsx"), "utf8");
  const mobileOverlaySrc = readFileSync(path.join(READER_DIR, "MobileReaderOverlay.tsx"), "utf8");

  // 1) .elves-mobile-screen 必须使用基线 translate3d(100%, 0, 0) scale(0.96) 全屏右侧推入/推出，禁止退化为 14px 微位移
  const enteringEntries = uiSheet.getDeclarationEntries('.elves-mobile-screen[data-state="entering"]');
  assert.ok(
    enteringEntries.some(e => e.prop === "transform" && e.value.includes("translate3d(100%, 0, 0)") && e.value.includes("scale(")),
    "手机整页入场初态须锁定右侧 100% 与 0.96 缩放",
  );
  assert.ok(
    enteringEntries.some(e => e.prop === "transition" && e.value === "none"),
    "手机整页入场初态须置 transition: none 防止重入时反向倒滑",
  );
  assert.equal(
    enteringEntries.some(e => e.prop === "translate" && e.value.includes("--motion-shift-panel")),
    false,
    "手机整页入场严禁使用 14px 微位移 --motion-shift-panel",
  );
  const exitingEntries = uiSheet.getDeclarationEntries('.elves-mobile-screen[data-state="exiting"]');
  assert.ok(
    exitingEntries.some(e => e.prop === "transform" && e.value.includes("translate3d(100%, 0, 0)") && e.value.includes("scale(")),
    "手机整页退场终态须向右侧 100% 推出",
  );
  assert.match(mobileScreenSrc, /phase === "visible" && "session-tools-visible"/, "MobileScreen 稳态须附带基线 .session-tools-visible 类名");
  assert.match(mobileScreenSrc, /screenRef\.current\?\.getBoundingClientRect\?\.\(\)/, "MobileScreen 入场前须强制回流锁住 translate3d(100%,0,0) 初态");

  // 2) MobileReaderOverlay 须以双层独立 MobileScreen 承载一级列表与二级详情（变更->Diff、文件->预览、任务->详情、子智能体列表->详情）
  assert.match(mobileOverlaySrc, /function MobileReaderScreenPane\(/, "MobileReaderOverlay 须拆出独立的 MobileReaderScreenPane 双层整页组件");
  assert.match(mobileOverlaySrc, /session-tools-file-screen z-\[calc\(var\(--z-modal,500\)\+1\)\]/, "二级详情页须使用独立高一层级的 MobileScreen");
  assert.match(mobileOverlaySrc, /closeOnEscape=\{!suspended\}/, "一级列表被二级详情覆盖垫底时须禁用 Esc 防止单次按键双层同关");
  assert.match(mobileOverlaySrc, /lastSnapshotRef/, "退场 165ms 期间须保留最后有效页面快照防止空壳白屏滑出");
});

test("2026-12-18 & 2026-12-20 回归：全入口 HTML 默认预览且与源码在同一个标签页内原地切换（带行号临时源码/超 4 MiB 413 原地降级/非桌面保持源码）", async () => {
  const { shouldOpenHtmlAsPreview, isOversizedHtmlPreviewError, isHtmlPreviewTab } = await importWorkspaceModule(
    "apps/elves-workspace/src/workspace/reader/readerModels.ts",
  );
  const { createReaderController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");

  // 1) 纯判定函数全分支
  assert.equal(shouldOpenHtmlAsPreview("temp/report.html", { allowHtmlPreview: true }), true);
  assert.equal(shouldOpenHtmlAsPreview("docs/demo.HTM", { allowHtmlPreview: true }), true);
  assert.equal(shouldOpenHtmlAsPreview("docs/demo.xhtml", { allowHtmlPreview: true }), true);
  assert.equal(shouldOpenHtmlAsPreview("docs/README.md", { allowHtmlPreview: true }), false);
  assert.equal(shouldOpenHtmlAsPreview("temp/report.html", { allowHtmlPreview: false }), false, "非桌面端不得默认进 HTML 预览");
  assert.equal(shouldOpenHtmlAsPreview("temp/report.html", { allowHtmlPreview: true, line: 12 }), false, "指定正整数行号时须临时切入源码");
  assert.equal(shouldOpenHtmlAsPreview("temp/report.html", { allowHtmlPreview: true, preferSource: true }), false, "用户主动切源码不得弹回预览");
  assert.equal(isOversizedHtmlPreviewError({ status: 413 }), true);
  assert.equal(isOversizedHtmlPreviewError({ status: 500 }), false);

  // 2) ReaderController.openFileTab 协议流：默认 HTML 预览 / 带行号同标签临时切源码 / 无行号恢复预览 / preferSource 进源码 / 413 同标签原地降级 / 非桌面进源码
  const validHex40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const calls = [];
  const store = createReaderStore({ storage: null });
  let htmlCapable = true;
  let leaseSeq = 0;
  const controller = createReaderController({
    readerStore: store,
    getCapabilities: () => ({ workspaceFilePreview: true, workspaceHtmlPreview: htmlCapable, workspaceChangesLive: false }),
    transport: {
      request: async (endpoint, options = {}) => {
        calls.push({ method: options.method || "GET", endpoint, path: options.body?.path });
        if (endpoint === "/api/workspace/html-preview-session") {
          if (options.body?.path === "huge.html") {
            const err = new Error("HTML 文件超过 4 MiB");
            err.status = 413;
            throw err;
          }
          leaseSeq += 1;
          return {
            ok: true,
            leaseId: `lease-default-${leaseSeq}`,
            url: `http://elves-preview-${validHex40}.localhost:45223/preview/lease-default-${leaseSeq}/${encodeURIComponent(options.body?.path || "demo.html")}`,
          };
        }
        return { ok: true, path: options.body?.path, text: "<html><body>ok</body></html>", size: 28 };
      },
    },
  });

  const identity = { scopeKey: "thread:html-def-1", threadId: "html-def-1" };
  store.getState().setActiveSessionScope(identity.scopeKey);

  // 默认打开普通 HTML -> 在 file 标签内进入 preview 模式
  const previewId = await controller.openFileTab(identity, "temp/compare.html");
  const previewTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === previewId);
  assert.equal(previewTab?.kind, "file", "HTML 预览与源码统一使用 file 标签");
  assert.equal(previewTab?.viewMode, "preview", "桌面端打开 HTML 文件默认须进入 preview 预览模式");
  assert.equal(isHtmlPreviewTab(previewTab), true);

  // 带正整数行号打开同一文件 -> 复用同一个标签原地临时切入源码并撤销旧预览租约
  const lineSourceId = await controller.openFileTab(identity, "temp/compare.html", { line: 8 });
  const lineSourceTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === lineSourceId);
  assert.equal(lineSourceId, previewId, "带行号打开已预览 HTML 必须复用同一个标签页，不得新开第二个标签");
  assert.equal(store.getState().sessions[identity.scopeKey].tabs.filter(t => t.path === "temp/compare.html").length, 1, "同路径 HTML 只能存在 1 个标签页");
  assert.equal(lineSourceTab?.kind, "file");
  assert.equal(lineSourceTab?.viewMode, "source");
  assert.equal(lineSourceTab?.line, 8);
  assert.ok(
    calls.some(c => c.method === "DELETE" && c.endpoint === "/api/workspace/html-preview-session/lease-default-1"),
    "带行号临时切入源码时必须立即撤销原 HTML 预览租约",
  );

  // 再次无行号打开同一文件 -> 未污染偏好，自动在同一标签内恢复预览模式
  const restoredPreviewId = await controller.openFileTab(identity, "temp/compare.html");
  const restoredPreviewTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === restoredPreviewId);
  assert.equal(restoredPreviewId, previewId);
  assert.equal(restoredPreviewTab?.viewMode, "preview", "行号临时切源码不得污染后续无行号默认预览偏好");

  // 显式 preferSource -> 进入源码且后续无行号打开不弹回预览
  const explicitSourceId = await controller.openFileTab(identity, "temp/other.html", { preferSource: true });
  const explicitSourceTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === explicitSourceId);
  assert.equal(explicitSourceTab?.kind, "file");
  assert.equal(explicitSourceTab?.viewMode, "source");
  assert.equal(explicitSourceTab?.preferredSourceMode, true);
  const reopenManualSourceId = await controller.openFileTab(identity, "temp/other.html");
  assert.equal(reopenManualSourceId, explicitSourceId);
  assert.equal(
    store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === reopenManualSourceId)?.viewMode,
    "source",
    "用户手动选择源码的 HTML 再次无行号打开应保持源码模式",
  );

  // 超 4 MiB HTML（后端返回 413）-> 在同一个标签内原地降级为源码视图
  const hugeId = await controller.openFileTab(identity, "huge.html");
  const hugeTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === hugeId);
  assert.equal(hugeTab?.kind, "file", "HTTP 413 超大 HTML 必须原地降级为源码视图");
  assert.equal(hugeTab?.viewMode, "source");
  assert.equal(store.getState().sessions[identity.scopeKey].tabs.filter(t => t.path === "huge.html").length, 1, "降级后同路径只应保留 1 个源码标签");
  assert.equal(isHtmlPreviewTab(hugeTab), false, "降级后不得保持 HTML 预览态");

  // 非桌面端（workspaceHtmlPreview=false）-> 保持源码且不请求预览租约
  const prevLeaseCalls = calls.filter(c => c.endpoint === "/api/workspace/html-preview-session").length;
  htmlCapable = false;
  const remoteId = await controller.openFileTab(identity, "remote.html");
  const remoteTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === remoteId);
  assert.equal(remoteTab?.kind, "file", "非桌面端打开 HTML 须保持源码模式");
  assert.equal(remoteTab?.viewMode, "source");
  assert.equal(calls.filter(c => c.endpoint === "/api/workspace/html-preview-session").length, prevLeaseCalls, "非桌面端绝不能请求预览租约");
  controller.dispose();

  // 3) WorkspaceReader 与 FilePreviewStandaloneApp 接线核对
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");
  const standaloneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx"), "utf8");
  assert.match(readerSrc, /shouldOpenHtmlAsPreview\(path, \{ allowHtmlPreview: canPreviewHtml, line, preferSource \}\)/);
  assert.match(standaloneSrc, /if \(isHtmlPreviewTab\(activeTab\)\)/, "独立预览窗打开 HTML 同样须通过 isHtmlPreviewTab 挂载 HtmlPreviewView");
});

test("2026-12-18 回归：文件树目录展开箭头使用几何对称 SVG chevronRight，避免文本字符旋转后垂直偏移", () => {
  const listViewsSrc = readFileSync(path.join(READER_DIR, "ReaderListViews.tsx"), "utf8");
  assert.match(
    listViewsSrc,
    /<Icon[\s\S]{0,120}name="chevronRight"[\s\S]{0,80}size=\{12\}[\s\S]{0,220}session-files-folder-chevron/,
    "文件树目录箭头须使用 @elves/ui SVG chevronRight 图标（24×24 内严格以 12,12 对称）",
  );
  assert.equal(listViewsSrc.includes(">›<"), false, "文件树目录箭头不得回退为偏心文本字符「›」");
});

test("2026-12-18 回归：阅读器头栏、会话菜单与各子页刷新纯图标按钮悬停保持透明无灰底", () => {
  const tabBarSrc = readFileSync(path.join(READER_DIR, "ReaderTabBar.tsx"), "utf8");
  const sideMenuSrc = readFileSync(path.join(READER_DIR, "SideSessionMenu.tsx"), "utf8");
  assert.doesNotMatch(tabBarSrc, /workspace-reader-new-tab[^"]*hover:bg-hover/, "阅读器新建标签「+」按钮悬停不得叠加灰底");
  assert.doesNotMatch(tabBarSrc, /workspace-reader-toggle[^"]*hover:bg-hover/, "阅读器展开态隐藏开关按钮悬停不得叠加灰底");
  assert.doesNotMatch(sideMenuSrc, /session-tools-trigger[^"]*hover:bg-hover/, "会话菜单四宫格触发按钮悬停不得叠加灰底（仅保留展开态底色）");
  for (const [file, label] of [
    ["ReaderListViews.tsx", "刷新变更"],
    ["DiffDetailView.tsx", "刷新变更差异"],
    ["HtmlPreviewView.tsx", "刷新预览"],
    ["ReaderContentViews.tsx", "刷新文件"],
    ["MobileReaderOverlay.tsx", "session-tools-refresh"],
  ]) {
    const src = readFileSync(path.join(READER_DIR, file), "utf8");
    assert.match(src, new RegExp(`variant="plain"[\\s\\S]{0,260}${label}`), `${file} 刷新纯图标按钮须使用 variant="plain"`);
  }
});

// ============================================================================
// LPK-reader-02 逻辑对齐恢复回归用例（LP-0308 / LP-0336 / LP-0769 / LP-0770 /
// LP-0774 / LP-0775 / LP-0776 / LP-0778）
// ============================================================================

function createDeferredChangesTransport({
  revision,
  defaultFiles,
  holdList = false,
  ignoreAbort = false,
  diffVarName = "opened",
  diffValue = body => `${body.section}:${body.path}`,
}) {
  let currentFiles = defaultFiles;
  let currentRevision = revision;
  let shouldHoldList = holdList;
  let shouldIgnoreAbort = ignoreAbort;
  const deferredLists = [];
  const changeRequests = [];
  const listRequests = [];

  const transport = {
    request: async (endpoint, options = {}) => {
      const body = options.body || {};
      const signal = options.signal;
      if (endpoint === "/api/workspace/changes") {
        listRequests.push({ body, signal });
        const buildPayload = () => ({
          ok: true,
          root: "D:/workspace",
          revision: currentRevision,
          truncated: false,
          files: currentFiles.map(item => ({ ...item })),
        });
        if (!shouldHoldList) return buildPayload();
        return new Promise((resolve, reject) => {
          const entry = {
            body,
            signal,
            resolve: () => resolve(buildPayload()),
            reject,
          };
          const onAbort = () => {
            if (!shouldIgnoreAbort) {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            }
          };
          if (signal?.aborted) {
            onAbort();
          } else {
            signal?.addEventListener("abort", onAbort, { once: true });
          }
          deferredLists.push(entry);
        });
      }
      if (endpoint === "/api/workspace/change") {
        changeRequests.push({ ...body });
        return {
          ok: true,
          root: "D:/workspace",
          revision: currentRevision,
          path: body.path,
          section: body.section,
          repository: body.repository,
          kind: "text",
          truncated: false,
          diff: `@@ -1 +1 @@\n-const ${diffVarName} = "old";\n+const ${diffVarName} = "${diffValue(body)}";\n`,
        };
      }
      throw new Error(`unexpected endpoint: ${endpoint}`);
    },
    action: async () => ({}),
  };

  return {
    transport,
    deferredLists,
    changeRequests,
    listRequests,
    setDefaultFiles(next) {
      currentFiles = next;
    },
    setRevision(next) {
      currentRevision = next;
    },
    setHoldList(next) {
      shouldHoldList = next;
    },
    setIgnoreAbort(next) {
      shouldIgnoreAbort = next;
    },
  };
}

async function waitForCount(list, count, message) {
  const deadline = Date.now() + 2000;
  while (list.length < count) {
    if (Date.now() > deadline) throw new Error(`${message} (actual=${list.length})`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test("[LP-0308] openChange 跨分区回退（含旧缓存清理）、无差异关闭临时空标签返 false、异步竞态中止与移动端挂起不误显引用返回条", async () => {
  // 旧用例来源：temp/logic-parity/ref/scripts/workspace-tabs.test.mjs:9580
  // 「[W5-4 回归] api.openChange 列表新对象引用直接命中、跨分区回退（含旧缓存清理）及异步切换中止竞态」
  // 与 scripts/workspace-tabs.test.mjs:7171 「UI-007/UI-008 全链路协同顺序回归（下）」
  const revA = "1".repeat(64);
  const revB = "2".repeat(64);
  const desktopRemote = createDeferredChangesTransport({
    revision: revA,
    defaultFiles: [
      { path: "src/app.js", section: "unstaged", status: "M" },
      { path: "src/staged-only.js", section: "staged", status: "M" },
    ],
    holdList: false,
    diffVarName: "opened",
    diffValue: reqBody => `${reqBody.section}:${reqBody.path}`,
  });
  const dStore = createReaderStore({ storage: null });
  const dScope = "thread:lp-0308-desktop";
  dStore.getState().setActiveSessionScope(dScope);
  const dCtrl = createReaderController({ readerStore: dStore, transport: desktopRemote.transport });

  // 1) 列表同 key 新对象引用直接命中
  const directOk = await dCtrl.openChange({ scopeKey: dScope, threadId: "lp-0308-desktop" }, { path: "src/app.js", section: "unstaged" });
  assert.equal(directOk, true, "同 key 列表新对象引用命中时 openChange 须返回 true");
  assert.equal(dStore.getState().sessions[dScope].tabs.length, 1, "命中变更后标签应保留，不得误判失败并关闭");
  assert.equal(desktopRemote.changeRequests.length, 1);
  assert.equal(desktopRemote.changeRequests[0].path, "src/app.js");
  assert.equal(desktopRemote.changeRequests[0].section, "unstaged");
  const directTab = dStore.getState().sessions[dScope].tabs[0];
  assert.equal(directTab.path, "src/app.js");
  assert.equal(directTab.section, "unstaged");
  assert.match(directTab.diffData?.diffText || "", /const opened = "unstaged:src\/app\.js"/);

  // 2) 跨分区回退命中：请求默认 unstaged 分区但变更实际在 staged
  const fallbackOk = await dCtrl.openChange({ scopeKey: dScope, threadId: "lp-0308-desktop" }, { path: "src/staged-only.js", section: "unstaged" });
  assert.equal(fallbackOk, true, "跨分区回退命中 staged 变更时 openChange 须返回 true");
  assert.equal(dStore.getState().sessions[dScope].tabs.length, 2, "跨分区命中后应保留新打开的变更标签");
  assert.equal(desktopRemote.changeRequests.length, 2);
  assert.equal(desktopRemote.changeRequests[1].path, "src/staged-only.js");
  assert.equal(desktopRemote.changeRequests[1].section, "staged");
  const fallbackTab = dStore.getState().sessions[dScope].tabs[1];
  assert.equal(fallbackTab.path, "src/staged-only.js");
  assert.equal(fallbackTab.section, "staged");
  assert.match(fallbackTab.diffData?.diffText || "", /const opened = "staged:src\/staged-only\.js"/);

  // 3) 所有分区均无差异的文件：返回 false，不请求详情且自动关闭临时空标签
  const missingOk = await dCtrl.openChange({ scopeKey: dScope, threadId: "lp-0308-desktop" }, { path: "src/no-diff.js", section: "unstaged" });
  assert.equal(missingOk, false, "全部分区均无差异时 openChange 须返回 false 供降级打开文件");
  assert.equal(dStore.getState().sessions[dScope].tabs.length, 2, "无差异文件的临时空标签应自动关闭");
  assert.equal(desktopRemote.changeRequests.length, 2, "无差异文件不得发起 /api/workspace/change 请求");
  dCtrl.dispose();

  // 4) 移动端共享单实例：旧分区缓存失效时的跨分区回退 + 异步切换/关闭竞态
  const mobileRemote = createDeferredChangesTransport({
    revision: revA,
    defaultFiles: [{ path: "src/moved.js", section: "unstaged", status: "M" }],
    holdList: false,
    ignoreAbort: false,
    diffVarName: "mobile",
    diffValue: reqBody => `${reqBody.section}:${reqBody.path}`,
  });
  const mStore = createReaderStore({ storage: null });
  const mScope = "thread:lp-0308-mobile";
  mStore.getState().setActiveSessionScope(mScope);
  const mCtrl = createReaderController({ readerStore: mStore, transport: mobileRemote.transport });
  const mTarget = { scopeKey: mScope, threadId: "lp-0308-mobile" };

  // 4a) 先打开 src/moved.js (unstaged) 写详情缓存，随后移至 staged，再以 unstaged 打开须成功跨分区回退返回 true
  assert.equal(await mCtrl.openChange(mTarget, { path: "src/moved.js", section: "unstaged" }, { singleInstance: true }), true);
  mobileRemote.setDefaultFiles([{ path: "src/moved.js", section: "staged", status: "M" }]);
  mobileRemote.setRevision(revB);
  const movedFallbackOk = await mCtrl.openChange(mTarget, { path: "src/moved.js", section: "unstaged" }, { singleInstance: true });
  assert.equal(movedFallbackOk, true, "旧分区缓存失效但目标仍在另一分区时，清理旧缓存不得误杀跨分区回退");
  assert.equal(mobileRemote.changeRequests.at(-1).section, "staged");
  const movedActive = mStore.getState().sessions[mScope].tabs.find(t => t.id === mStore.getState().sessions[mScope].activeTabId);
  assert.match(movedActive?.diffData?.diffText || "", /mobile = "staged:src\/moved\.js"/);

  // 4b) 异步刷新期间用户真正切换到另一文件：旧 openChange 必须中止返回 false、不请求旧文件 diff、不误关新目标
  mobileRemote.setDefaultFiles([
    { path: "src/first.js", section: "unstaged", status: "M" },
    { path: "src/second.js", section: "unstaged", status: "M" },
  ]);
  mobileRemote.setRevision("3".repeat(64));
  mobileRemote.setHoldList(true);
  const beforeRaceRequests = mobileRemote.changeRequests.length;
  const firstPromise = mCtrl.openChange(mTarget, { path: "src/first.js", section: "unstaged" }, { singleInstance: true });
  await waitForCount(mobileRemote.deferredLists, 1, "应捕获第 1 次挂起列表请求");
  const secondPromise = mCtrl.openChange(mTarget, { path: "src/second.js", section: "unstaged" }, { singleInstance: true });
  await waitForCount(mobileRemote.deferredLists, 2, "应捕获第 2 次挂起列表请求");
  assert.equal(mobileRemote.deferredLists[0].signal?.aborted, true, "切换到新文件时应中止前一次挂起的列表请求");
  assert.equal(await firstPromise, false, "异步刷新期间切换到另一文件时旧 openChange 须返回 false");
  mobileRemote.deferredLists[1].resolve();
  assert.equal(await secondPromise, true, "新目标 openChange 不得被旧请求返 false 误关");
  assert.deepEqual(
    mobileRemote.changeRequests.slice(beforeRaceRequests).map(item => item.path),
    ["src/second.js"],
    "竞态中止的旧目标绝不能再发 /api/workspace/change 请求",
  );
  const activeRaceTab = mStore.getState().sessions[mScope].tabs.find(t => t.id === mStore.getState().sessions[mScope].activeTabId);
  assert.equal(activeRaceTab?.path, "src/second.js");
  assert.match(activeRaceTab?.diffData?.diffText || "", /mobile = "unstaged:src\/second\.js"/);

  // 4c) 忽略 AbortError 迟到回包：语义主键与代次守卫拦截返回 false
  mobileRemote.setIgnoreAbort(true);
  const beforeLateRequests = mobileRemote.changeRequests.length;
  const lateFirstPromise = mCtrl.openChange(mTarget, { path: "src/first.js", section: "unstaged" }, { singleInstance: true });
  await waitForCount(mobileRemote.deferredLists, 3, "应捕获第 3 次挂起列表请求");
  const lateSecondPromise = mCtrl.openChange(mTarget, { path: "src/second.js", section: "unstaged" }, { singleInstance: true });
  await waitForCount(mobileRemote.deferredLists, 4, "应捕获第 4 次挂起列表请求");
  mobileRemote.deferredLists[2].resolve();
  assert.equal(await lateFirstPromise, false, "切走目标后旧列表迟到回包须由守卫拦截返回 false");
  mobileRemote.deferredLists[3].resolve();
  assert.equal(await lateSecondPromise, true);
  assert.deepEqual(
    mobileRemote.changeRequests.slice(beforeLateRequests).map(item => item.path),
    ["src/second.js"],
    "迟到回包的旧目标绝不能发起 /api/workspace/change",
  );

  // 4d) 异步刷新期间关闭移动端面板：须中止返回 false 且不拉取详情
  mobileRemote.setIgnoreAbort(false);
  const beforeCloseRequests = mobileRemote.changeRequests.length;
  const closingPromise = mCtrl.openChange(mTarget, { path: "src/first.js", section: "unstaged" }, { singleInstance: true });
  await waitForCount(mobileRemote.deferredLists, 5, "应捕获第 5 次挂起列表请求");
  mStore.getState().setPanelOpen(false, mScope);
  mobileRemote.deferredLists[4].resolve();
  assert.equal(await closingPromise, false, "异步刷新期间退出全屏页时 openChange 须中止返回 false");
  assert.equal(mobileRemote.changeRequests.length, beforeCloseRequests, "退出页面后不得继续拉取差异详情");
  mCtrl.dispose();

  // 5) 移动端全屏工具页引用返回条（.quote-mobile-dock）与挂起垫底态保护（C2-1518）
  const mobileOverlaySrc = readFileSync(path.join(READER_DIR, "MobileReaderOverlay.tsx"), "utf8");
  assert.match(mobileOverlaySrc, /QuoteSelectionToolbar/, "MobileReaderOverlay 必须接入 QuoteSelectionToolbar 承载移动端全屏引用返回条");
  assert.match(mobileOverlaySrc, /inMobileFullScreen=\{open && !suspended\}/, "挂起垫底态 .subagents-mobile-suspended 不得激活移动端引用返回条");
  assert.equal(typeof readerStoreMod.shouldShowMobileReaderQuoteDock, "function", "readerStore 须导出 shouldShowMobileReaderQuoteDock");
  assert.equal(
    readerStoreMod.shouldShowMobileReaderQuoteDock({ open: true, suspended: true, collectedQuoteCount: 1, hasSelectionCandidate: false }),
    false,
    "挂起垫底态不得误触发移动端全屏引用返回条",
  );
  assert.equal(
    readerStoreMod.shouldShowMobileReaderQuoteDock({ open: true, suspended: false, collectedQuoteCount: 1, hasSelectionCandidate: false }),
    true,
    "真实覆盖中的非挂起全屏工具页应正常展示移动端全屏引用返回条",
  );
  assert.equal(
    readerStoreMod.shouldShowMobileReaderQuoteDock({ open: true, suspended: false, collectedQuoteCount: 1, hasSelectionCandidate: true }),
    false,
    "划词确认条展示期间须隐藏返回条防遮挡",
  );
});

test("[LP-0336] 会话菜单 12px 定位、PC 短窗口 300px / 手机 65% / 偏移视口 / 底边 maxHeight 0px 钳位与挂起/后台停帧重对齐", async () => {
  // 旧用例来源：temp/logic-parity/ref/scripts/harness-ui-state/03-files-subagents-filters.case.mjs:5495,5544,5591
  const hooksMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts");
  const hooksSrc = readFileSync(path.join(READER_DIR, "sideSessionMenuHooks.ts"), "utf8");

  // 1) computeSideMenuBounds 底边空间不足时安全钳位至 0px（不得硬编码 Math.max(120, ...) 溢出视口）
  const tight = hooksMod.computeSideMenuBounds({ right: 800, bottom: 440 }, { bottom: 430 }, 800, 440);
  assert.equal(tight.top, 442);
  assert.equal(tight.maxHeight, 0, "底边空间不足时 maxHeight 必须安全钳位至 0px 不溢出视口");

  // 2) computeSideMenuLayout：PC 短窗口、手机 65%、偏移 visualViewport、窄区缩小、底边 0px
  assert.equal(typeof hooksMod.computeSideMenuLayout, "function", "必须导出 computeSideMenuLayout");
  const desktopShort = hooksMod.computeSideMenuLayout({
    mainRect: { left: 0, right: 1200, bottom: 500 },
    headerRect: { bottom: 64 },
    view: { left: 0, top: 0, width: 1200, height: 500 },
    isDesktopClient: false,
    isNarrowViewport: false,
  });
  assert.equal(desktopShort.width, 300, "PC 短窗口（高 500px）必须保持 300px 宽度");

  const phone = hooksMod.computeSideMenuLayout({
    mainRect: { left: 0, right: 390, bottom: 844 },
    headerRect: { bottom: 64 },
    view: { left: 0, top: 0, width: 390, height: 844 },
    isDesktopClient: false,
    isNarrowViewport: true,
  });
  assert.equal(phone.width, 253.5, "手机端须按 65% 视口宽度计算为 253.5px");
  assert.equal(phone.left, 124.5, "手机端距主会话右缘 12px 时 left 须为 124.5px");

  const layoutAt = mainLeft =>
    hooksMod.computeSideMenuLayout({
      mainRect: { left: mainLeft, right: 1200, bottom: 800 },
      headerRect: { bottom: 64 },
      view: { left: 100, top: 40, width: 700, height: 400 },
      isDesktopClient: false,
      isNarrowViewport: false,
    });
  const offsetView = layoutAt(0);
  assert.equal(offsetView.left, 488, "偏移视口下可见主会话右侧保留 12px");
  assert.equal(offsetView.top, 76);
  assert.equal(offsetView.maxHeight, 320);

  const narrowed = layoutAt(650);
  assert.equal(narrowed.width, 126, "区域变窄时缩小菜单，左右各保留 12px");
  assert.equal(narrowed.left, 662);

  const zeroBottom = hooksMod.computeSideMenuLayout({
    mainRect: { left: 650, right: 1200, bottom: 800 },
    headerRect: { bottom: 430 },
    view: { left: 100, top: 40, width: 700, height: 400 },
    isDesktopClient: false,
    isNarrowViewport: false,
  });
  assert.equal(zeroBottom.top, 442);
  assert.equal(zeroBottom.maxHeight, 0, "底边空间不足时不溢出视口");

  // 3) createSideMenuPositionTracker：无 resize 跟踪、静止不写、挂起/后台停帧、恢复可见重对齐
  assert.equal(typeof hooksMod.createSideMenuPositionTracker, "function", "必须导出 createSideMenuPositionTracker");
  const frames = new Map();
  let nextFrameId = 1;
  const writes = [];
  let hidden = false;
  let mainRect = { left: 0, right: 1200, bottom: 800 };
  let headerRect = { top: 0, bottom: 64 };
  let triggerRect = { left: 1100, top: 20, right: 1132, bottom: 52, width: 32, height: 32 };
  const docListeners = new Map();
  const fakeDoc = {
    get hidden() {
      return hidden;
    },
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    },
  };
  const tracker = hooksMod.createSideMenuPositionTracker({
    doc: fakeDoc,
    requestFrame: fn => {
      const id = nextFrameId++;
      frames.set(id, fn);
      return id;
    },
    cancelFrame: id => {
      frames.delete(id);
    },
    readMetrics: () => ({
      triggerRect,
      mainRect,
      headerRect,
      view: { left: 0, top: 0, width: 1200, height: 800 },
      isDesktopClient: false,
      isNarrowViewport: false,
    }),
    onApply: layout => writes.push(layout),
  });
  const stepFrame = () => {
    const entries = [...frames.entries()];
    frames.clear();
    for (const [, fn] of entries) fn();
  };

  tracker.start();
  tracker.start();
  assert.equal(frames.size, 0, "阶段 1-7：会话菜单不再每帧 rAF 轮询测量");
  assert.equal(writes.at(-1).left, 888);
  assert.equal(writes.at(-1).top, 76);
  const initialWrites = writes.length;
  tracker.syncNow();
  assert.equal(writes.length, initialWrites, "布局不变时调用 syncNow 不反复写样式");

  // 分栏边界变化由 ResizeObserver / 事件触发 syncNow 时精准跟随
  for (const [left, width, expectedLeft] of [
    [280, 440, 408],
    [0, 720, 408],
    [280, 680, 648],
    [0, 1200, 888],
  ]) {
    mainRect = { left, right: left + width, bottom: 800 };
    tracker.syncNow();
    assert.equal(writes.at(-1).left, expectedLeft, "只改变主会话边界、按钮不动时经 syncNow 也必须跟随");
    assert.equal(writes.at(-1).top, 76);
  }
  headerRect = { top: 0, bottom: 80 };
  tracker.syncNow();
  assert.equal(writes.at(-1).top, 92);
  headerRect = { top: 10, bottom: 90 };
  tracker.syncNow();
  assert.equal(writes.at(-1).top, 102, "标题栏移动与高度变化均保持底部 12px");

  // 挂起期间不写入，恢复后立即按新布局重对齐
  const beforeSuspendWrites = writes.length;
  tracker.setSuspended(true);
  mainRect = { left: 0, right: 700, bottom: 800 };
  tracker.syncNow();
  assert.equal(writes.length, beforeSuspendWrites, "挂起期间 syncNow 不应写样式");
  tracker.setSuspended(false);
  assert.equal(writes.at(-1).left, 388, "恢复挂起后必须立即按新布局重对齐");
  assert.equal(frames.size, 0, "恢复挂起后也不应开启每帧 rAF 轮询");

  // 切后台（visibilitychange -> hidden）跳过写入，切回可见立即重对齐
  const beforeHiddenWrites = writes.length;
  hidden = true;
  docListeners.get("visibilitychange")?.();
  mainRect = { left: 0, right: 600, bottom: 800 };
  tracker.syncNow();
  assert.equal(writes.length, beforeHiddenWrites, "页面切后台时不应写样式");
  hidden = false;
  docListeners.get("visibilitychange")?.();
  assert.equal(writes.at(-1).left, 288, "页面恢复可见后必须立即重新对齐");
  assert.equal(frames.size, 0, "页面恢复可见后也不应开启每帧 rAF 轮询");

  tracker.dispose();
  const afterDisposeWrites = writes.length;
  mainRect = { left: 0, right: 500, bottom: 800 };
  tracker.syncNow();
  assert.equal(writes.length, afterDisposeWrites, "关闭后不应再响应 syncNow");
  assert.match(hooksSrc, /visibilitychange/, "useSideMenuBoundsPosition 必须监听 document.visibilitychange");

  // 阶段 1 返工 F11：验证 useSideMenuBoundsPosition 挂载后由 ResizeObserver 自动触发跟位，不依赖手动调用 syncNow()
  const roInstances = [];
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      roInstances.push(this);
    }
    observe(target) {
      this.observed.push(target);
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      this.cb([], this);
    }
  }
  let roMainRect = { left: 0, right: 1200, bottom: 800 };
  let roHeaderRect = { top: 0, bottom: 64 };
  const roTriggerRect = { left: 1100, top: 20, right: 1132, bottom: 52, width: 32, height: 32 };
  const fakeMainEl = { getBoundingClientRect: () => roMainRect };
  const fakeHeaderEl = { getBoundingClientRect: () => roHeaderRect };
  const fakeTriggerEl = {
    getBoundingClientRect: () => roTriggerRect,
    closest(sel) {
      if (sel.includes(".conversation")) return fakeMainEl;
      if (sel.includes("header")) return fakeHeaderEl;
      return null;
    },
  };
  const fakePositioner = { style: { position: "fixed", transform: "translate3d(0px, 0px, 0px)" } };
  const fakePanelProps = new Map();
  const fakePanel = {
    style: { setProperty: (k, v) => fakePanelProps.set(k, v) },
    closest: sel => (sel.includes(".session-related-menu-positioner") ? fakePositioner : null),
  };
  const fakeScrollEl = { closest: sel => (sel.includes("[data-side-session-menu-panel]") ? fakePanel : null) };
  const boundsCalls = [];
  const virtualAnchorRef = { current: null };
  const roWindow = {
    innerWidth: 1200,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    visualViewport: { offsetLeft: 0, offsetTop: 0, width: 1200, height: 800, addEventListener() {}, removeEventListener() {} },
    addEventListener() {},
    removeEventListener() {},
  };
  const roHarness = await createTsxHarness("sideSessionMenuHooks.ts", ["useSideMenuBoundsPosition"], {
    window: roWindow,
    ResizeObserver: FakeResizeObserver,
    DOMRect: class FakeDOMRect {
      constructor(x = 0, y = 0, width = 0, height = 0) {
        this.x = x;
        this.y = y;
        this.left = x;
        this.top = y;
        this.width = width;
        this.height = height;
      }
    },
    computeLiveElapsedMs: () => null,
    READER_MOBILE_BREAKPOINT_PX: 760,
    formatDurationCompact: () => "",
  });
  roHarness.render("useSideMenuBoundsPosition", {
    isOpen: true,
    covered: false,
    isDesktopClient: false,
    isNarrowViewport: false,
    triggerRef: { current: fakeTriggerEl },
    scrollContainerRef: { current: fakeScrollEl },
    virtualAnchorRef,
    onBoundsChange: b => boundsCalls.push(b),
  });
  roHarness.flushEffects();
  assert.equal(roInstances.length, 1, "useSideMenuBoundsPosition 必须注册 1 个 ResizeObserver");
  assert.deepEqual(roInstances[0].observed, [fakeMainEl, fakeHeaderEl], "ResizeObserver 必须同时观察主会话容器与标题栏");
  assert.equal(boundsCalls.at(-1)?.left, 888, "首次打开应立即对齐到主会话右缘 12px");
  assert.equal(fakePositioner.style.transform, "translate3d(888px, 76px, 0px)");

  roMainRect = { left: 280, right: 720, bottom: 800 };
  roInstances[0].trigger();
  assert.equal(virtualAnchorRef.current.getBoundingClientRect().left, 408, "触发 ResizeObserver 后 virtualAnchorRef 必须自动跟到 408");
  assert.equal(fakePositioner.style.transform, "translate3d(408px, 76px, 0px)", "触发 ResizeObserver 后浮层 transform 必须自动跟过去");

  roHeaderRect = { top: 0, bottom: 84 };
  roInstances[0].trigger();
  assert.equal(virtualAnchorRef.current.getBoundingClientRect().top, 84, "标题栏变化触发 ResizeObserver 后纵向锚点必须自动跟随");
  assert.equal(fakePositioner.style.transform, "translate3d(408px, 96px, 0px)", "标题栏变化触发 ResizeObserver 后浮层 top 必须自动跟到 96px");

  roMainRect = { left: 280, right: 520, bottom: 800 };
  roInstances[0].trigger();
  assert.equal(boundsCalls.at(-1)?.width, 216, "宽度缩小触发 ResizeObserver 后必须通知 onBoundsChange 更新菜单宽度");
  assert.equal(fakePositioner.style.transform, "translate3d(292px, 96px, 0px)");

  roHarness.unmount();
  assert.equal(roInstances[0].disconnected, true, "卸载时必须断开 ResizeObserver");
});

test("[LP-0769] 会话菜单后台任务图标与耗时提示、子智能体按会话记忆折叠与回焦、sideThreadView 禁用完成项及当前授权不可用", async () => {
  const sideMenuSrc = readFileSync(path.join(READER_DIR, "SideSessionMenu.tsx"), "utf8");
  const sideMenuMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts");

  // 1) 后台任务左侧图标映射与耗时展示/title
  assert.equal(typeof sideMenuMod.resolveBackgroundTaskIconName, "function", "须导出 resolveBackgroundTaskIconName");
  assert.equal(sideMenuMod.resolveBackgroundTaskIconName("shell"), "terminal");
  assert.equal(sideMenuMod.resolveBackgroundTaskIconName("bash"), "terminal");
  assert.equal(sideMenuMod.resolveBackgroundTaskIconName("monitor"), "eye");
  assert.equal(sideMenuMod.resolveBackgroundTaskIconName("agent"), "model");
  assert.equal(sideMenuMod.resolveBackgroundTaskIconName("task"), "queue");
  assert.equal(sideMenuMod.resolveBackgroundTaskIconName(undefined), "queue");

  assert.equal(typeof sideMenuMod.formatBackgroundTaskElapsedDisplay, "function", "须导出 formatBackgroundTaskElapsedDisplay");
  const knownElapsed = sideMenuMod.formatBackgroundTaskElapsedDisplay({ id: "t1", status: "running", elapsedMs: 65000 }, 1000, 1000);
  assert.equal(knownElapsed.title, "执行时间");
  assert.match(knownElapsed.text, /1m5s/);
  const unknownElapsed = sideMenuMod.formatBackgroundTaskElapsedDisplay({ id: "t2", status: "running" }, 1000, 1000);
  assert.equal(unknownElapsed.text, "—", "未知开始时间时后台任务耗时须显示 —");
  assert.equal(unknownElapsed.title, "未获取到任务开始时间", "未知开始时间时 title 须为「未获取到任务开始时间」");

  // 2) 已移除底部授权不可用与离线提示条，静默保留缓存或留空等待恢复
  const sideMenuFile = parseSourceAst(path.join(READER_DIR, "SideSessionMenu.tsx"));
  const sideMenuStrings = collectStaticStrings(sideMenuFile.program);
  assert.ok(sideMenuStrings.length > 0, "SideSessionMenu.tsx 须采集到静态字符串与 JSXText");
  assert.equal("resolveSideMenuFooterStatus" in sideMenuMod, false, "已移除底部异常提示，不应再导出 resolveSideMenuFooterStatus");
  for (const bannedText of ["当前授权不可用", "当前离线，显示上次记录", "当前离线，连接后读取相关会话"]) {
    assert.equal(
      sideMenuStrings.some(s => s.includes(bannedText)),
      false,
      `SideSessionMenu 不得再包含底部异常提示文案「${bannedText}」`,
    );
  }
  assert.equal(
    hasAstNode(sideMenuFile.program, n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "role") === "status"),
    false,
    'SideSessionMenu 不得再渲染底部 role="status" 提示条',
  );

  // 3) AST 结构契约：后台任务图标、时间 title、子智能体按会话记忆折叠+回焦、sideThreadView 禁用“N 完成”、保留 C3-0258/C3-0259 注释
  assert.ok(
    sideMenuFile.comments.some(c => c.value.includes("用户要求 PC 布局（宽于 760px）不显示浏览器")),
    "须保留 C3-0258 用户注释原文",
  );
  assert.ok(
    sideMenuFile.comments.some(c => c.value.includes("用户要求在会话菜单运行中子智能体行前显示与正文同源的彩色图标")),
    "须保留 C3-0259 用户注释原文",
  );
  assert.ok(
    hasAstNode(sideMenuFile.program, n => n.type === "CallExpression" && n.callee?.name === "resolveBackgroundTaskIconName"),
    "后台任务行须渲染左侧任务图标",
  );
  assert.ok(
    hasAstNode(sideMenuFile.program, n => n.type === "CallExpression" && n.callee?.name === "formatBackgroundTaskElapsedDisplay"),
    "后台任务行须使用 formatBackgroundTaskElapsedDisplay 展示耗时与 title",
  );
  assert.ok(
    hasAstNode(sideMenuFile.program, n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "title") === "执行时间"),
    '运行中子智能体时间节点须设置 title="执行时间"',
  );
  assert.ok(
    hasAstNode(sideMenuFile.program, n => n.type === "MemberExpression" && n.computed && n.property?.name === "snapshotThreadId"),
    "子智能体折叠态须按会话 ID（snapshotThreadId）索引记忆而非单份全局 state",
  );
  assert.ok(
    hasAstNode(
      sideMenuFile.program,
      n =>
        n.type === "IfStatement" &&
        hasAstNode(
          n.test,
          t =>
            t.type === "CallExpression" &&
            t.callee?.property?.name === "contains" &&
            astNodeText(sideMenuFile.source, t.arguments[0]) === "document.activeElement",
        ),
    ),
    "收起子智能体分组时若焦点在子项内须回焦切换按钮",
  );
  const completedBtn = findAstNodes(
    sideMenuFile.program,
    n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "data-menu-key") === "open-subagents-list",
  )[0];
  assert.ok(completedBtn, "须渲染 data-menu-key='open-subagents-list' 入口");
  const disabledExpr = getJsxAttr(completedBtn, "disabled")?.value?.expression;
  assert.ok(
    disabledExpr?.type === "LogicalExpression" &&
      disabledExpr.operator === "||" &&
      hasAstNode(disabledExpr, x => x.type === "Identifier" && x.name === "sideThreadView") &&
      hasAstNode(disabledExpr, x => x.type === "UnaryExpression" && x.operator === "!" && x.argument?.name === "onOpenSubagentsList"),
    "手机侧边整页（sideThreadView）须禁用「N 完成」入口",
  );
});

test("[LP-0770] 侧边会话 500ms 长按操作菜单、2000ms suppressedClick 防误开、移动/多指/滚动取消与键盘 ContextMenu/Shift+F10", async () => {
  const hooksMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts");
  const sideMenuSrc = readFileSync(path.join(READER_DIR, "SideSessionMenu.tsx"), "utf8");
  const hooksSrc = readFileSync(path.join(READER_DIR, "sideSessionMenuHooks.ts"), "utf8");

  assert.equal(typeof hooksMod.createSideThreadLongPressController, "function", "必须导出 createSideThreadLongPressController");

  let fakeNow = 10_000;
  let timerSeq = 1;
  const timers = new Map();
  const openedContexts = [];
  let canMutate = true;

  const ctrl = hooksMod.createSideThreadLongPressController({
    now: () => fakeNow,
    setTimer: (fn, delay) => {
      const id = timerSeq++;
      timers.set(id, { fn, at: fakeNow + delay, delay });
      return id;
    },
    clearTimer: id => {
      timers.delete(id);
    },
    canMutate: () => canMutate,
    onOpenContext: payload => openedContexts.push(payload),
  });
  const advanceTimers = ms => {
    fakeNow += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= fakeNow) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  // 1) 长按 500ms 触发操作菜单 + 2000ms suppressedClick 防松手误开侧边会话
  ctrl.handlePointerDown({ pointerId: 1, isPrimary: true, button: 0, clientX: 80, clientY: 120 }, { threadId: "s-1" });
  advanceTimers(499);
  assert.equal(openedContexts.length, 0, "未满 500ms 不得提前打开操作菜单");
  advanceTimers(1);
  assert.equal(openedContexts.length, 1, "满 500ms 须触发侧边会话操作菜单");
  assert.deepEqual(openedContexts[0], { item: { threadId: "s-1" }, point: { x: 80, y: 120 } });
  const finishRes = ctrl.handlePointerEnd({ type: "pointerup", pointerId: 1 });
  assert.equal(finishRes.prevented, true, "长按已触发菜单后的 pointerup 须拦截默认点击");
  assert.equal(ctrl.shouldSuppressClick("s-1"), true, "长按触发后 2000ms 内同按钮 click 须被 suppressedClick 拦截");
  assert.equal(ctrl.shouldSuppressClick("s-1"), false, "suppressedClick 消费后自动清空");

  // 2) 按下期间移动 >10px 取消长按并设置 suppressedClick 与 blockedContext
  ctrl.handlePointerDown({ pointerId: 2, isPrimary: true, button: 0, clientX: 50, clientY: 50 }, { threadId: "s-2" });
  ctrl.handlePointerMove({ pointerId: 2, clientX: 65, clientY: 50 });
  advanceTimers(600);
  assert.equal(openedContexts.length, 1, "移动超过 10px 须取消长按不弹出操作菜单");
  assert.equal(
    ctrl.handleContextMenu(
      { clientX: 65, clientY: 50, button: 2, pointerType: "touch", pointerId: 2 },
      { threadId: "s-2" },
      { left: 10, right: 200, top: 40, bottom: 72 },
    ),
    false,
    "移动取消后 2000ms 内 blockedContext 须拦截冗余 contextmenu",
  );
  assert.equal(ctrl.shouldSuppressClick("s-2"), true, "移动取消后应抑制随后的误点 click");

  // 3) 键盘 ContextMenu 与 Shift+F10 打开菜单
  fakeNow += 2500;
  assert.equal(
    ctrl.handleKeyDown({ key: "ContextMenu", shiftKey: false }, { threadId: "s-1" }, { left: 10, right: 200, top: 40, bottom: 72 }),
    true,
    "ContextMenu 键须打开侧边会话操作菜单",
  );
  assert.equal(
    ctrl.handleKeyDown({ key: "F10", shiftKey: true }, { threadId: "s-1" }, { left: 10, right: 200, top: 40, bottom: 72 }),
    true,
    "Shift+F10 须打开侧边会话操作菜单",
  );
  assert.equal(openedContexts.length, 3);

  // 4) 只读时禁止触发长按与键盘菜单
  canMutate = false;
  ctrl.handlePointerDown({ pointerId: 3, isPrimary: true, button: 0, clientX: 30, clientY: 30 }, { threadId: "s-3" });
  advanceTimers(600);
  assert.equal(openedContexts.length, 3, "只读或离线时不得触发长按操作菜单");
  assert.equal(ctrl.handleKeyDown({ key: "ContextMenu", shiftKey: false }, { threadId: "s-3" }, { left: 10, right: 200, top: 40, bottom: 72 }), false);
  ctrl.dispose();

  // 5) 组件接线与 C3-0260 用户注释
  assert.match(sideMenuSrc, /createSideThreadLongPressController/, "SideSessionMenu 必须接入侧边会话长按与键盘菜单控制器");
  assert.match(sideMenuSrc, /onPointerDown=\{/, "侧边会话按钮须绑定 onPointerDown");
  assert.match(sideMenuSrc, /onKeyDown=\{/, "侧边会话按钮须绑定 onKeyDown 支持 ContextMenu / Shift+F10");
  assert.match(sideMenuSrc, /aria-haspopup="menu"/, '侧边会话按钮须声明 aria-haspopup="menu"');
  assert.match(
    hooksSrc,
    /用户要求（2026-12-09）：手机端打开会话菜单后，点击、滑动或滚动主会话区域中菜单以外的位置均关闭会话菜单/,
    "sideSessionMenuHooks.ts 须保留 C3-0260 用户注释原文",
  );
});

test("[LP-0774] 移动端变更/详情返回按钮无障碍名、DiffDetailView 文件差异容器与自动换行无障碍名及滚动收起控制栏", async () => {
  const mobileOverlaySrc = readFileSync(path.join(READER_DIR, "MobileReaderOverlay.tsx"), "utf8");
  const diffViewSrc = readFileSync(path.join(READER_DIR, "DiffDetailView.tsx"), "utf8");

  // 1) MobileReaderOverlay 返回按钮区分 aria-label
  assert.equal(typeof readerStoreMod.resolveMobileReaderBackLabel, "function", "readerStore 须导出 resolveMobileReaderBackLabel");
  assert.equal(readerStoreMod.resolveMobileReaderBackLabel("list", "changes"), "返回会话");
  assert.equal(readerStoreMod.resolveMobileReaderBackLabel("detail", "diff"), "返回变更列表");
  assert.equal(readerStoreMod.resolveMobileReaderBackLabel("detail", "file"), "返回文件列表");
  assert.equal(readerStoreMod.resolveMobileReaderBackLabel("detail", "subagent"), "返回子智能体列表");
  assert.equal(readerStoreMod.resolveMobileReaderBackLabel("detail", "task"), "返回后台任务列表");
  assert.match(mobileOverlaySrc, /aria-label=\{backAriaLabel\}/, "MobileReaderOverlay 返回按钮须绑定区分层级的 aria-label");

  // 2) DiffDetailView 无障碍容器名与换行按钮无障碍名/title（保留 UIP-0335 新版可见文案「换行」）
  assert.match(diffViewSrc, /aria-label="文件差异"/, 'DiffDetailView 差异详情正文区须声明 aria-label="文件差异"');
  assert.match(diffViewSrc, /aria-label="切换差异自动换行"/, 'DiffDetailView 自动换行按钮须声明 aria-label="切换差异自动换行"');
  assert.match(diffViewSrc, /title="切换差异自动换行"/, 'DiffDetailView 自动换行按钮须声明 title="切换差异自动换行"');

  // 3) 滚动收起控制栏控制器（对齐 6072e9be6 session-files.js:829-902 mountPreviewControlsScroll）
  const hooksMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/sideSessionMenuHooks.ts");
  assert.equal(typeof hooksMod.createPreviewControlsScrollController, "function", "sideSessionMenuHooks 须导出 createPreviewControlsScrollController");
  const styleMap = new Map();
  const shell = {
    inert: false,
    style: {
      pointerEvents: "",
      setProperty: (k, v) => styleMap.set(k, v),
      removeProperty: k => styleMap.delete(k),
    },
  };
  const bodyListeners = new Map();
  const controlsListeners = new Map();
  const body = {
    scrollHeight: 1000,
    clientHeight: 400,
    scrollTop: 50,
    addEventListener: (t, fn) => bodyListeners.set(t, fn),
    removeEventListener: (t, fn) => {
      if (bodyListeners.get(t) === fn) bodyListeners.delete(t);
    },
  };
  const controls = {
    hidden: false,
    scrollHeight: 40,
    addEventListener: (t, fn) => controlsListeners.set(t, fn),
    removeEventListener: (t, fn) => {
      if (controlsListeners.get(t) === fn) controlsListeners.delete(t);
    },
  };
  const ctrl = hooksMod.createPreviewControlsScrollController({ shell, body, controls, isActive: () => true });
  // 上滑 40px（distance = max(80, 40) = 80）→ reveal = 0.5
  bodyListeners.get("wheel")({ deltaY: 40, deltaX: 0, deltaMode: 0, ctrlKey: false, defaultPrevented: false, target: body });
  assert.equal(styleMap.get("--preview-controls-reveal"), "0.5");
  assert.equal(styleMap.get("--preview-controls-rows"), "0.5fr");
  assert.equal(shell.inert, false);
  // 继续上滑 40px → reveal = 0，置 inert 与 pointerEvents: none
  bodyListeners.get("wheel")({ deltaY: 40, deltaX: 0, deltaMode: 0, ctrlKey: false, defaultPrevented: false, target: body });
  assert.equal(styleMap.get("--preview-controls-reveal"), "0");
  assert.equal(shell.inert, true, "完全收起时须置 inert=true");
  assert.equal(shell.style.pointerEvents, "none", "完全收起时须禁用 pointerEvents");
  // focusin 立即展开
  controlsListeners.get("focusin")();
  assert.equal(styleMap.get("--preview-controls-reveal"), "1");
  assert.equal(styleMap.has("--preview-controls-rows"), false);
  assert.equal(shell.inert, false);
  // 短文件上滑不收起
  body.scrollHeight = 400;
  bodyListeners.get("wheel")({ deltaY: 80, deltaX: 0, deltaMode: 0, ctrlKey: false, defaultPrevented: false, target: body });
  assert.equal(styleMap.get("--preview-controls-reveal"), "1", "短文件上滑不得收起控制栏");
  // Ctrl 缩放不收起
  body.scrollHeight = 1000;
  bodyListeners.get("wheel")({ deltaY: 80, deltaX: 0, deltaMode: 0, ctrlKey: true, defaultPrevented: false, target: body });
  assert.equal(styleMap.get("--preview-controls-reveal"), "1", "Ctrl 缩放不得收起控制栏");
  ctrl.dispose();
  assert.equal(bodyListeners.size, 0, "dispose 须移除全部滚动监听");
});

test("[LP-0775] openChange 外部直达跨分区回退（含多仓库隔离）与全分区无差异降级提示", async () => {
  const rev = "4".repeat(64);
  const diffCalls = [];
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0775";
  store.getState().setActiveSessionScope(scope);
  const ctrl = createReaderController({
    readerStore: store,
    transport: {
      request: async (endpoint, options = {}) => {
        const body = options.body || {};
        if (endpoint === "/api/workspace/changes") {
          return {
            ok: true,
            root: "D:/repo",
            revision: rev,
            truncated: false,
            repositories: [
              { path: "pkg-a", root: "D:/repo/pkg-a", fileCount: 1, truncated: false, error: null },
              { path: "pkg-b", root: "D:/repo/pkg-b", fileCount: 1, truncated: false, error: null },
            ],
            files: [
              { path: "index.ts", repository: "pkg-a", section: "staged", status: "M" },
              { path: "index.ts", repository: "pkg-b", section: "unstaged", status: "M" },
            ],
          };
        }
        if (endpoint === "/api/workspace/change") {
          diffCalls.push(body);
          return {
            ok: true,
            root: "D:/repo",
            revision: rev,
            path: body.path,
            repository: body.repository,
            section: body.section,
            kind: "text",
            truncated: false,
            diff: `+${body.repository}:${body.section}`,
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });

  // 1) 请求 pkg-a 的 unstaged，列表仅存在 pkg-a 的 staged -> 仅回退到 pkg-a 的 staged，不误串到 pkg-b
  const hitA = await ctrl.openChange({ scopeKey: scope, threadId: "lp-0775" }, { path: "index.ts", repository: "pkg-a", section: "unstaged" });
  assert.equal(hitA, true);
  assert.equal(diffCalls.length, 1);
  assert.equal(diffCalls[0].repository, "pkg-a");
  assert.equal(diffCalls[0].section, "staged");
  const tabA = store.getState().sessions[scope].tabs[0];
  assert.equal(tabA.repository, "pkg-a");
  assert.equal(tabA.section, "staged");
  assert.equal(tabA.diffData?.diffText, "+pkg-a:staged");

  // 2) 全部分区均无差异 -> 返回 false，不发 /api/workspace/change，临时空标签自动关闭
  const miss = await ctrl.openChange({ scopeKey: scope, threadId: "lp-0775" }, { path: "gone.ts", repository: "pkg-a", section: "unstaged" });
  assert.equal(miss, false);
  assert.equal(diffCalls.length, 1, "全分区无差异时不得发 /api/workspace/change");
  assert.equal(store.getState().sessions[scope].tabs.length, 1, "临时空标签须自动关闭");
  ctrl.dispose();
});

test("[LP-0776] Git 变更状态映射（含 T 类型变化、? 新增与英文状态名）及非有限字节数展示「大小未知」", async () => {
  // 旧源码来源：assets/harness/session-tools/changes-protocol.js:9-25,46-53
  const { formatChangeStatusMeta, formatChangeStatusLabel, formatChangeByteSize } = readerStoreMod;
  assert.equal(typeof formatChangeStatusLabel, "function", "readerStore 须导出 formatChangeStatusLabel");
  assert.equal(typeof formatChangeByteSize, "function", "readerStore 须导出 formatChangeByteSize");

  const expectedLabels = [
    ["A", "新增"],
    ["M", "修改"],
    ["D", "删除"],
    ["R", "重命名"],
    ["C", "复制"],
    ["U", "冲突"],
    ["T", "类型变化"],
    ["?", "新增"],
    ["??", "新增"],
    ["added", "新增"],
    ["modified", "修改"],
    ["deleted", "删除"],
    ["renamed", "重命名"],
    ["copied", "复制"],
    ["conflicted", "冲突"],
    ["untracked", "新增"],
  ];
  for (const [input, expected] of expectedLabels) {
    assert.equal(formatChangeStatusMeta(input).label, expected, `formatChangeStatusMeta("${input}").label 须为「${expected}」`);
    assert.equal(formatChangeStatusLabel(input), expected, `formatChangeStatusLabel("${input}") 须为「${expected}」`);
  }
  assert.equal(formatChangeStatusMeta("T").badgeText, "T 类型变化");
  assert.equal(formatChangeStatusMeta("?").badgeText, "? 新增");

  assert.equal(formatChangeByteSize(undefined), "大小未知");
  assert.equal(formatChangeByteSize(null), "大小未知");
  assert.equal(formatChangeByteSize(Number.NaN), "大小未知");
  assert.equal(formatChangeByteSize(Number.POSITIVE_INFINITY), "大小未知");
  assert.equal(formatChangeByteSize(512), "512 B");
  assert.equal(formatChangeByteSize(1536), "1.5 KiB");
  assert.equal(formatChangeByteSize(2 * 1024 * 1024), "2.0 MiB");

  const diffViewSrc = readFileSync(path.join(READER_DIR, "DiffDetailView.tsx"), "utf8");
  assert.match(diffViewSrc, /formatChangeByteSize\(value\?\.size\)/, "DiffDetailView 非文本元信息须使用 formatChangeByteSize 展示大小及「大小未知」");

  // LP-0776 补全：ImageDiffPreviewer 对存在但 size 非有限的图片边须渲染「大小未知」，有限值按 formatChangeByteSize 展示
  const mediaHarness = await createTsxHarness("MediaAndImagePreviewers.tsx", ["ImageDiffPreviewer"]);
  const pngData = "data:image/png;base64,iVBORw0KGgo=";
  const diffTree = mediaHarness.render("ImageDiffPreviewer", {
    filePath: "assets/icon.png",
    diffData: {
      path: "assets/icon.png",
      section: "unstaged",
      diffText: "",
      kind: "image",
      before: { exists: true, mime: "image/png", size: undefined, dataUrl: pngData },
      after: { exists: true, mime: "image/png", size: 1536, dataUrl: pngData },
    },
  });
  const beforeCard = mediaHarness.find(diffTree, n => n.props?.["data-image-diff-side"] === "before");
  const afterCard = mediaHarness.find(diffTree, n => n.props?.["data-image-diff-side"] === "after");
  assert.ok(beforeCard && afterCard, "ImageDiffPreviewer 须渲染修改前与修改后两张图片卡片");
  const beforeSmall = mediaHarness.find(beforeCard, n => n.type === "small");
  const afterSmall = mediaHarness.find(afterCard, n => n.type === "small");
  assert.equal(mediaHarness.textOf(beforeSmall), "image/png · 大小未知", "ImageDiffPreviewer 缺失或非有限 size 时须展示「大小未知」");
  assert.equal(mediaHarness.textOf(afterSmall), "image/png · 1.5 KiB", "ImageDiffPreviewer 有限 size 须经 formatChangeByteSize 格式化");
});

test("[LP-0778] 变更请求 45s 超时/取消/非 JSON/断网文案、有缓存降级显示上次缓存、工作目录变化清缓存与划词选区暂缓重绘", async () => {
  // 旧源码来源：assets/harness/session-tools/changes-store.js:316-400,745-773,828-858
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  assert.equal(controllerMod.CHANGES_REQUEST_TIMEOUT_MS, 45_000, "变更请求默认超时须为 45000ms");
  assert.equal(typeof controllerMod.formatChangesRequestError, "function", "须导出 formatChangesRequestError");

  // 1) 超时 / 非 JSON / 网络失败文案映射
  assert.equal(controllerMod.formatChangesRequestError(new Error("timeout"), { timedOut: true }), "服务响应超时，请检查电脑端服务后重试。");
  assert.equal(
    controllerMod.formatChangesRequestError(Object.assign(new Error("响应读取失败"), { status: 502, responseReadFailed: true })),
    "无法读取服务响应（HTTP 502）",
  );
  assert.equal(controllerMod.formatChangesRequestError(new TypeError("Failed to fetch")), "无法连接电脑端服务，请检查远程连接后重试。");

  // 2) 有缓存失败保留旧数据并设置「正在显示上次缓存：...」；超时真实触发；root 变化清空旧详情缓存并提示；划词选区暂缓重绘
  const rev1 = "5".repeat(64);
  const rev2 = "6".repeat(64);
  const rev3 = "7".repeat(64);
  let mode = "ok-root-1";
  let readingChanges = false;
  let readingDiff = false;
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0778";
  store.getState().setActiveSessionScope(scope);
  const ctrl = createReaderController({
    readerStore: store,
    changesTimeoutMs: 25,
    isReadingSelection: kind => (kind === "changes" ? readingChanges : readingDiff),
    transport: {
      request: async (endpoint, options = {}) => {
        const signal = options.signal;
        if (mode === "timeout") {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              },
              { once: true },
            );
          });
        }
        if (mode === "network-error") {
          throw new TypeError("Failed to fetch");
        }
        if (mode === "bad-json") {
          throw Object.assign(new Error("响应读取失败，请检查网络后重试。"), { status: 503, responseReadFailed: true });
        }
        if (endpoint === "/api/workspace/changes") {
          if (mode === "ok-root-1") {
            return {
              ok: true,
              root: "D:/root-a",
              revision: rev1,
              truncated: false,
              files: [{ path: "a.ts", section: "unstaged", status: "M" }],
            };
          }
          if (mode === "ok-root-1-v2") {
            return {
              ok: true,
              root: "D:/root-a",
              revision: rev2,
              truncated: false,
              files: [
                { path: "a.ts", section: "unstaged", status: "M" },
                { path: "b.ts", section: "unstaged", status: "A" },
              ],
            };
          }
          if (mode === "ok-root-2") {
            return {
              ok: true,
              root: "D:/root-b",
              revision: rev3,
              truncated: false,
              files: [{ path: "c.ts", section: "unstaged", status: "M" }],
            };
          }
        }
        if (endpoint === "/api/workspace/change") {
          return {
            ok: true,
            root: mode === "ok-root-2" ? "D:/root-b" : "D:/root-a",
            revision: mode === "ok-root-1-v2" ? rev2 : rev1,
            path: options.body?.path || "a.ts",
            section: options.body?.section || "unstaged",
            kind: "text",
            truncated: false,
            diff: mode === "ok-root-1-v2" ? "+v2" : "+v1",
          };
        }
        throw new Error(`unexpected ${endpoint}`);
      },
      action: async () => ({}),
    },
  });

  const target = { scopeKey: scope, threadId: "lp-0778" };
  const listTabId = await ctrl.openChangesTab(target);
  const diffTabId = await ctrl.openDiffTab(target, { path: "a.ts", section: "unstaged" });
  const getTab = id => store.getState().sessions[scope].tabs.find(t => t.id === id);
  assert.equal(getTab(listTabId).changesData.length, 1);
  assert.equal(getTab(diffTabId).diffData.diffText, "+v1");

  // 2a) 有缓存遇 45s 超时：保留旧列表并明确提示「正在显示上次缓存：服务响应超时，请检查电脑端服务后重试。」
  mode = "timeout";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.equal(getTab(listTabId).loadState, "ready");
  assert.equal(getTab(listTabId).changesData.length, 1, "超时失败后须保留旧列表");
  assert.equal(getTab(listTabId).errorMessage, "正在显示上次缓存：服务响应超时，请检查电脑端服务后重试。");

  // 2b) 有缓存遇断网：Diff 保留旧内容并提示「正在显示上次缓存：无法连接电脑端服务，请检查远程连接后重试。」
  mode = "network-error";
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" }, { fresh: true });
  assert.equal(getTab(diffTabId).loadState, "ready");
  assert.equal(getTab(diffTabId).diffData.diffText, "+v1");
  assert.equal(getTab(diffTabId).errorMessage, "正在显示上次缓存：无法连接电脑端服务，请检查远程连接后重试。");

  // 2c) 有缓存遇非 JSON 503：提示「正在显示上次缓存：无法读取服务响应（HTTP 503）」
  mode = "bad-json";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.equal(getTab(listTabId).errorMessage, "正在显示上次缓存：无法读取服务响应（HTTP 503）");

  // 3) 划词选区期间暂缓覆盖重绘，选区结束后自动回放
  mode = "ok-root-1-v2";
  readingChanges = true;
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.equal(getTab(listTabId).changesData.length, 1, "划词选区期间列表刷新须暂缓覆盖 DOM 数据");
  readingChanges = false;
  assert.equal(typeof ctrl.flushDeferredChangesUpdates, "function", "须导出 flushDeferredChangesUpdates");
  ctrl.flushDeferredChangesUpdates();
  assert.equal(getTab(listTabId).changesData.length, 2, "选区结束后须回放暂缓的列表更新");

  readingDiff = true;
  await ctrl.loadDiff(target, diffTabId, { path: "a.ts", section: "unstaged" }, { fresh: true });
  assert.equal(getTab(diffTabId).diffData.diffText, "+v1", "划词选区期间差异刷新须暂缓覆盖 DOM 数据");
  readingDiff = false;
  ctrl.flushDeferredChangesUpdates();
  assert.equal(getTab(diffTabId).diffData.diffText, "+v2", "选区结束后须回放暂缓的差异更新");

  // 4) 刷新列表发现工作目录 root 变化：清空旧详情缓存并向已打开 Diff 标签提示「工作目录已变化，请返回列表后重新打开文件。」
  mode = "ok-root-2";
  await ctrl.loadChanges(target, listTabId, { fresh: true });
  assert.equal(getTab(listTabId).changesMeta.root, "D:/root-b");
  assert.equal(getTab(diffTabId).diffData, null, "工作目录变化后必须清空旧详情数据");
  assert.equal(getTab(diffTabId).errorMessage, "工作目录已变化，请返回列表后重新打开文件。");
  ctrl.dispose();

  // 5) 2026-12-20 用户要求：变更列表彻底移除顶部红框告警区（刷新失败静默保留旧列表，无缓存失败由正文居中错误卡片兜底）；DiffDetailView 仍保留缓存降级/目录变化告警条
  const listViewsSrc = readFileSync(path.join(READER_DIR, "ReaderListViews.tsx"), "utf8");
  const diffViewSrc = readFileSync(path.join(READER_DIR, "DiffDetailView.tsx"), "utf8");
  assert.doesNotMatch(listViewsSrc, /data-changes-cache-notice="true"/, "ChangesListView 已彻底移除顶部红框告警横条");
  assert.match(diffViewSrc, /data-diff-cache-notice="true"/, "DiffDetailView 须在已有差异数据时渲染缓存降级/目录变化告警条");
});

let _cachedMediaLightboxExports = null;
let _cachedMediaLightboxMtime = -1;

// 共享 TSX 轻量渲染测试夹具（供 LP-0745 / LP-0746 / LP-0747 / LP-0749 / LP-0750 / LP-0751 / LP-0776 / UIP-0308 等共用）
// 改用 oxc-parser AST 精准剥离 import/export、按 mtime 缓存转译产物并直接引用 activeMediaRegistry 真实常量（消除硬编码漂移）。
async function createTsxHarness(fileName, exportNames, extraScope = {}) {
  const filePath = path.join(READER_DIR, fileName);
  const bodyCode = await compileTsxBodyCached(filePath);

  const runtime = createMiniHooksRuntime();
  const { hooks, flushEffects, unmount, isDirty } = runtime;
  const Frag = Symbol("Fragment");
  const stub = name => {
    const fn = props => ({ type: name, props });
    fn.displayName = name;
    return fn;
  };
  const createEl = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
  const fakeWindow = createMiniEventTarget();
  const fakeDocument = createMiniEventTarget({
    hidden: false,
    fullscreenElement: null,
    activeElement: null,
    exitFullscreen: () => Promise.resolve(),
  });
  const { formatChangeByteSize } = readerStoreMod;
  const formatMod = await importWorkspaceModule("assets/harness/format.js");
  let sharedMediaDialogs = null;
  if (fileName !== "MediaLightboxDialogs.tsx") {
    const dialogsPath = path.join(READER_DIR, "MediaLightboxDialogs.tsx");
    const dialogsMtime = statSync(dialogsPath).mtimeMs;
    if (!_cachedMediaLightboxExports || _cachedMediaLightboxMtime !== dialogsMtime) {
      _cachedMediaLightboxExports = (
        await createTsxHarness("MediaLightboxDialogs.tsx", ["FileVideoControlsBar", "probeWorkspaceMediaHead", "startMediaPlayback", "UnavailableFileCard"])
      ).exports;
      _cachedMediaLightboxMtime = dialogsMtime;
    }
    sharedMediaDialogs = _cachedMediaLightboxExports;
  }
  const baseScope = {
    window: fakeWindow,
    document: fakeDocument,
    Badge: stub("Badge"),
    Button: stub("Button"),
    Icon: stub("Icon"),
    Spinner: stub("Spinner"),
    StateBlock: stub("StateBlock"),
    StateStage: stub("StateStage"),
    cn: (...parts) => parts.filter(Boolean).join(" "),
    memo: fn => fn,
    useState: hooks.useState,
    useRef: hooks.useRef,
    useCallback: hooks.useCallback,
    useMemo: hooks.useMemo,
    useEffect: hooks.useEffect,
    useLayoutEffect: hooks.useEffect,
    formatByteSize: formatMod.formatByteSize,
    formatMediaTime: formatMod.formatMediaTime,
    formatDiffLineRangeLabel: (start, end) => (start === end ? `L${start}` : `L${start}-L${end}`),
    formatChangeByteSize,
    IMAGE_PREVIEW_LOAD_DELAY_MS: mediaRegistryMod.IMAGE_PREVIEW_LOAD_DELAY_MS,
    MEDIA_LOAD_TIMEOUT_MS: mediaRegistryMod.MEDIA_LOAD_TIMEOUT_MS,
    VIDEO_PREVIEW_LOADING_DELAY_MS: mediaRegistryMod.VIDEO_PREVIEW_LOADING_DELAY_MS,
    activeMediaDialogClosers: new Set(),
    closeActiveMediaPreviews: () => {},
    releaseVideoElement: el => {
      if (!el) return;
      el.pause?.();
      el.removeAttribute?.("src");
      el.load?.();
    },
    useImageContextMenu: () => ({ close() {}, openForImage() {}, contextMenuNode: null }),
    SharedImageLightbox: stub("SharedImageLightbox"),
    SharedVideoLightbox: stub("SharedVideoLightbox"),
    FileVideoPreviewer: stub("FileVideoPreviewer"),
    UnavailableFileCard: sharedMediaDialogs?.UnavailableFileCard ?? stub("UnavailableFileCard"),
    ...(sharedMediaDialogs
      ? {
          FileVideoControlsBar: sharedMediaDialogs.FileVideoControlsBar,
          probeWorkspaceMediaHead: sharedMediaDialogs.probeWorkspaceMediaHead,
          startMediaPlayback: sharedMediaDialogs.startMediaPlayback,
        }
      : {}),
    isHtmlPreviewTab: readerStoreMod.isHtmlPreviewTab,
    isSafeImageSourceUrl,
    isSafeMediaStreamUrl,
    __h: createEl,
    __Frag: Frag,
    ...extraScope,
  };
  const scopeKeys = Object.keys(baseScope);
  const scopeVals = scopeKeys.map(k => baseScope[k]);
  const returnObj = `{ ${exportNames.map(n => `${n}: typeof ${n} !== "undefined" ? ${n} : undefined`).join(", ")} }`;
  const loaded = new Function(...scopeKeys, `${bodyCode}\nreturn ${returnObj};`)(...scopeVals);

  const find = (node, predicate) => {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    const list = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of list.flat(Infinity)) {
      const hit = find(child, predicate);
      if (hit) return hit;
    }
    return null;
  };
  const findAll = (node, predicate, acc = []) => {
    if (!node || typeof node !== "object") return acc;
    if (predicate(node)) acc.push(node);
    const list = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of list.flat(Infinity)) findAll(child, predicate, acc);
    return acc;
  };
  const textOf = node => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(textOf).join("");
    if (typeof node === "object" && node.props) return textOf(node.props.children);
    return "";
  };
  const expand = node => {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === "function") return expand(node.type(node.props || {}));
    if (node.props && "children" in node.props) {
      return { ...node, props: { ...node.props, children: expand(node.props.children) } };
    }
    return node;
  };
  const render = (name, props) => {
    runtime.resetIndices();
    return expand(loaded[name](props));
  };
  return { exports: loaded, render, flushEffects, unmount, find, findAll, textOf, isDirty };
}

function makeFakeMediaElement(tagName = "video") {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    paused: true,
    ended: false,
    muted: false,
    volume: 1,
    currentTime: 0,
    duration: 30,
    readyState: 0,
    videoWidth: 1080,
    videoHeight: 1920,
    preload: "none",
    error: null,
    pauseCalls: 0,
    loadCalls: 0,
    playCalls: 0,
    focusCalls: 0,
    playImpl: () => {
      el.paused = false;
      return Promise.resolve();
    },
    get src() {
      return attrs.get("src") ?? "";
    },
    set src(value) {
      attrs.set("src", String(value));
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    pause() {
      el.pauseCalls += 1;
      el.paused = true;
    },
    load() {
      el.loadCalls += 1;
    },
    play() {
      el.playCalls += 1;
      return el.playImpl();
    },
    focus() {
      el.focusCalls += 1;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  return el;
}

test("[LP-0745] 不可预览降级卡通用原因归一化、保留真实原因与旧服务大文件/PDF提取文字/通用格式引导", async () => {
  // 旧源码来源：assets/harness/file-preview.js:203-244, session-files.js:1990-1993
  const harness = await createTsxHarness("MediaLightboxDialogs.tsx", ["UnavailableFileCard", "resolveUnavailableFileCopy"]);
  const { resolveUnavailableFileCopy } = harness.exports;
  assert.equal(typeof resolveUnavailableFileCopy, "function", "MediaLightboxDialogs 须导出 resolveUnavailableFileCopy");

  // 1) 三句通用服务端原因与空原因归一化为「当前不支持 {FORMAT} 格式的内容预览。」并追加通用应用引导
  for (const rawMsg of ["仅提供文件信息，不展开或执行此类型的文件。", "此文件类型暂不支持内容预览", "此文件为二进制格式，暂不支持内容预览。", ""]) {
    const tree = harness.render("UnavailableFileCard", {
      filePath: "design/banner.psd",
      fileData: { path: "design/banner.psd", text: "", binary: true, unavailableReason: rawMsg },
    });
    const text = harness.textOf(harness.find(tree, n => n.type === "p"));
    assert.ok(text.includes("当前不支持 PSD 格式的内容预览。"), `通用原因 "${rawMsg}" 须归一化为「当前不支持 PSD 格式的内容预览。」，实际: ${text}`);
    assert.ok(text.includes("可使用支持该格式的应用打开。"), `通用不支持格式须追加「可使用支持该格式的应用打开。」，实际: ${text}`);
  }

  // 2) 无有效短扩展名时归一化为「当前暂不支持此文件的内容预览。」
  const noExtTree = harness.render("UnavailableFileCard", {
    filePath: "Makefile",
    fileData: { path: "Makefile", text: "", unavailableReason: "此文件类型暂不支持内容预览" },
  });
  assert.ok(
    harness.textOf(harness.find(noExtTree, n => n.type === "p")).includes("当前暂不支持此文件的内容预览。"),
    "无有效扩展名时须归一化为「当前暂不支持此文件的内容预览。」",
  );

  // 3) 超限/加密/损坏等服务端真实原因原样保留，不改写也不追加「可使用支持该格式的应用打开。」
  const realErrTree = harness.render("UnavailableFileCard", {
    filePath: "secret/contract.pdf",
    fileData: { path: "secret/contract.pdf", text: "", unavailableReason: "文档已加密，需要密码解锁。" },
  });
  const realText = harness.textOf(harness.find(realErrTree, n => n.type === "p"));
  assert.equal(realText, "文档已加密，需要密码解锁。");

  // 4) legacyLargeFile 追加「更新 Harness 后可使用分块预览。」；pdfTextAvailable 追加「可尝试上方的“提取文字”。」
  const legacyTree = harness.render("UnavailableFileCard", {
    filePath: "logs/huge.bin",
    fileData: { path: "logs/huge.bin", text: "", unavailableReason: "文件过大，暂不支持预览。", legacyLargeFile: true },
  });
  assert.ok(
    harness.textOf(harness.find(legacyTree, n => n.type === "p")).includes("更新 Harness 后可使用分块预览。"),
    "legacyLargeFile 须追加「更新 Harness 后可使用分块预览。」",
  );

  const pdfRequests = [];
  const pdfTree = harness.render("UnavailableFileCard", {
    filePath: "docs/scan.pdf",
    fileData: { path: "docs/scan.pdf", text: "", unavailableReason: "PDF 渲染受限。", pdfTextAvailable: true },
    onRequestFormat: req => pdfRequests.push(req),
  });
  assert.ok(
    harness.textOf(harness.find(pdfTree, n => n.type === "p")).includes("可尝试上方的“提取文字”。"),
    "pdfTextAvailable 须追加「可尝试上方的“提取文字”。」",
  );
  const extractBtn = harness.find(pdfTree, n => n.type === "Button" && harness.textOf(n).includes("提取文字"));
  assert.ok(extractBtn, "pdfTextAvailable 时须提供「提取文字」按钮");
  extractBtn.props.onClick();
  assert.deepEqual(pdfRequests, [{ representation: "text" }]);

  // 5) readerController 在旧服务 (!workspaceFilePreview) 遇超 4MiB 截断不可预览文件时标记 legacyLargeFile 且不篡改空原因
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0745";
  store.getState().setActiveSessionScope(scope);
  const ctrl = createReaderController({
    readerStore: store,
    getCapabilities: () => ({ workspaceFilePreview: false }),
    transport: {
      request: async () => ({
        ok: true,
        kind: "unsupported",
        path: "logs/big.dat",
        format: "dat",
        size: 5 * 1024 * 1024,
        truncated: true,
      }),
      action: async () => ({}),
    },
  });
  const tabId = await ctrl.openFileTab({ scopeKey: scope, threadId: "lp-0745" }, "logs/big.dat");
  const fileData = store.getState().sessions[scope].tabs.find(t => t.id === tabId)?.fileData;
  assert.equal(fileData?.legacyLargeFile, true, "旧服务超 4MiB 截断文件须标记 legacyLargeFile");
  assert.equal(fileData?.unavailableReason, undefined, "服务端未返回具体原因时不得伪造非通用文案阻断归一化");
  ctrl.dispose();
});

test("[LP-0746] 文件图片 0x0 尺寸拦截、onerror 401/404 通知外层失效与 startMediaPlayback 自动播放拦截提示", async t => {
  // 旧用例来源：scripts/harness-ui-state/13-context-menu-live-store.case.mjs:2098-2140、scripts/workspace-tabs.test.mjs:4212-4262
  const origFetch = globalThis.fetch;
  let headStatus = 401;
  const headCalls = [];
  globalThis.fetch = async (url, init) => {
    headCalls.push({ url, method: init?.method });
    return { status: headStatus, ok: headStatus >= 200 && headStatus < 300 };
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const mediaUrl = `/api/workspace/media/${"c".repeat(64)}`;
  const invalidated = [];
  const imgHarness = await createTsxHarness("MediaAndImagePreviewers.tsx", ["ImageFilePreviewer"]);
  const props = {
    filePath: "docs/wide.png",
    fileData: { path: "docs/wide.png", text: "", imageUrl: mediaUrl },
    onInvalidate: status => invalidated.push(status),
  };

  // 1) onload 但 naturalWidth/naturalHeight 为 0：保持隐藏视口并提示「无法确认图片尺寸，请重新打开文件。」
  let tree = imgHarness.render("ImageFilePreviewer", props);
  let img = imgHarness.find(tree, n => n.type === "img");
  img.props.onLoad({ currentTarget: { naturalWidth: 0, naturalHeight: 0 } });
  tree = imgHarness.render("ImageFilePreviewer", props);
  const zeroViewport = imgHarness.find(tree, n => String(n.props?.className ?? "").includes("file-image-viewport"));
  const zeroStatus = imgHarness.find(tree, n => n.type === "p" && n.props?.role === "status");
  assert.equal(zeroViewport?.props?.hidden, true, "0x0 图片不得标记 ready 展示破损框");
  assert.equal(imgHarness.textOf(zeroStatus), "无法确认图片尺寸，请重新打开文件。");

  // 2) onerror 且 HEAD 返回 401 / 404：调用 onInvalidate 通知外层失效
  img = imgHarness.find(tree, n => n.type === "img");
  headStatus = 401;
  await img.props.onError();
  await Promise.resolve();
  assert.deepEqual(invalidated, [401], "HEAD 401 须调用 onInvalidate(401)");

  headStatus = 404;
  await img.props.onError();
  await Promise.resolve();
  assert.deepEqual(invalidated, [401, 404], "HEAD 404 须调用 onInvalidate(404)");

  // 3) readerController.invalidateWorkspaceFilePreview：401 清缓存、置错「文件访问授权已失效」并触发 onUnauthorized；404 清缓存不触发 onUnauthorized
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  assert.equal(typeof controllerMod.invalidateWorkspaceFilePreview, "function", "readerController 须导出 invalidateWorkspaceFilePreview");
  const store = createReaderStore({ storage: null });
  const scope = "thread:lp-0746";
  store.getState().setActiveSessionScope(scope);
  const unauthErrors = [];
  let previewCalls = 0;
  const ctrl = controllerMod.createReaderController({
    readerStore: store,
    transport: {
      onUnauthorized: err => unauthErrors.push(err),
      request: async () => {
        previewCalls += 1;
        return { ok: true, kind: "picture", path: "docs/wide.png", resource: mediaUrl, mime: "image/png", width: 200, height: 100 };
      },
      action: async () => ({}),
    },
  });
  const tabId = await ctrl.openFileTab({ scopeKey: scope, threadId: "lp-0746" }, "docs/wide.png");
  const snap1 = store.getState().sessions[scope].tabs.find(tab => tab.id === tabId)?.fileData;
  assert.equal(controllerMod.invalidateWorkspaceFilePreview(scope, tabId, 401, snap1), true);
  assert.equal(store.getState().sessions[scope].tabs.find(tab => tab.id === tabId)?.fileData, null);
  assert.equal(store.getState().sessions[scope].tabs.find(tab => tab.id === tabId)?.errorMessage, "文件访问授权已失效");
  assert.equal(unauthErrors.length, 1, "401 失效须触发 onUnauthorized");

  await ctrl.loadFile({ scopeKey: scope, threadId: "lp-0746" }, tabId, "docs/wide.png");
  assert.equal(previewCalls, 2, "401 失效后必须清空外层文件缓存重新拉取");
  const snap2 = store.getState().sessions[scope].tabs.find(tab => tab.id === tabId)?.fileData;
  assert.equal(controllerMod.invalidateWorkspaceFilePreview(scope, tabId, 404, snap2), true);
  assert.equal(store.getState().sessions[scope].tabs.find(tab => tab.id === tabId)?.errorMessage, "文件已变化或不可用，请重新打开");
  assert.equal(unauthErrors.length, 1, "404 失效不得误触发 onUnauthorized");
  ctrl.dispose();

  // 4) startMediaPlayback 与 FileVideoPreviewer：自动播放被策略拒绝（非 AbortError 且 !media.error）直接提示「请点击播放器中的播放按钮继续。」
  const videoHarness = await createTsxHarness("FileVideoPreviewer.tsx", ["FileVideoPreviewer", "startMediaPlayback"]);
  const { startMediaPlayback } = videoHarness.exports;
  assert.equal(typeof startMediaPlayback, "function", "FileVideoPreviewer 须导出 startMediaPlayback");
  const failures = [];
  await startMediaPlayback(
    { error: null, play: () => Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" })) },
    { isRetired: () => false, isSuspended: () => false, onFailure: msg => failures.push(msg) },
  );
  assert.deepEqual(failures, ["请点击播放器中的播放按钮继续。"]);

  await startMediaPlayback(
    { error: null, play: () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })) },
    { isRetired: () => false, isSuspended: () => false, onFailure: msg => failures.push(msg) },
  );
  assert.equal(failures.length, 1, "AbortError 不得触发自动播放失败提示");

  const fakeVideo = makeFakeMediaElement("video");
  fakeVideo.playImpl = () => Promise.reject(Object.assign(new Error("blocked"), { name: "NotAllowedError" }));
  const vProps = { filePath: "demos/clip.mp4", mediaUrl, visible: true };
  let vTree = videoHarness.render("FileVideoPreviewer", vProps);
  videoHarness.find(vTree, n => n.type === "video").props.ref.current = fakeVideo;
  videoHarness.flushEffects();
  const headCountBefore = headCalls.length;
  const playBtn = videoHarness.find(vTree, n => String(n.props?.className ?? "").includes("file-video-overlay-play"));
  playBtn.props.onClick({ preventDefault() {}, stopPropagation() {} });
  await new Promise(resolve => setImmediate(resolve));
  vTree = videoHarness.render("FileVideoPreviewer", vProps);
  const errOverlay = videoHarness.find(vTree, n => String(n.props?.className ?? "").includes("file-video-error"));
  assert.ok(
    videoHarness.textOf(errOverlay).includes("请点击播放器中的播放按钮继续。"),
    `自动播放拦截须显示「请点击播放器中的播放按钮继续。」，实际: ${videoHarness.textOf(errOverlay)}`,
  );
  assert.equal(headCalls.length, headCountBefore, "自动播放被策略拦截且无 media.error 时不得误发起 HEAD 探活");
  videoHarness.unmount();
});

test("[LP-0747] 音视频禁止右键下载菜单、全屏按钮 aria-haspopup/路径标签与音频 HEAD 探活/进度记忆/stalled 监听", async t => {
  // 旧用例来源：scripts/workspace-tabs.test.mjs:4550-4700, 5016-5051
  const origFetch = globalThis.fetch;
  let headStatus = 429;
  globalThis.fetch = async () => ({ status: headStatus, ok: headStatus >= 200 && headStatus < 300 });
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const resource = `/api/workspace/media/${"d".repeat(64)}`;
  const videoHarness = await createTsxHarness("FileVideoPreviewer.tsx", ["FileVideoPreviewer", "probeWorkspaceMediaHead", "startMediaPlayback"]);
  const vTree = videoHarness.render("FileVideoPreviewer", { filePath: "demos/vertical.mp4", mediaUrl: resource, visible: true });
  const videoNode = videoHarness.find(vTree, n => n.type === "video");
  assert.equal(videoNode.props["aria-label"], "视频：demos/vertical.mp4", "video aria-label 须与基线「视频：{path}」一致");
  let vPrevented = false;
  assert.equal(typeof videoNode.props.onContextMenu, "function", "<video> 须绑定 onContextMenu 阻止原生菜单");
  videoNode.props.onContextMenu({
    preventDefault: () => {
      vPrevented = true;
    },
  });
  assert.equal(vPrevented, true);

  const fsBtn = videoHarness.find(vTree, n => n.type === "button" && n.props?.title === "全屏查看");
  assert.ok(fsBtn, "全屏按钮 title 须为「全屏查看」");
  assert.equal(fsBtn.props["aria-haspopup"], "dialog", "全屏按钮须带 aria-haspopup=dialog");
  assert.equal(fsBtn.props["aria-label"], "在弹窗中全屏查看视频：demos/vertical.mp4");

  // 音频播放器：aria-label、contextmenu、进度记忆恢复、HEAD 探活（429 / 401 invalidate）
  const audioInvalidated = [];
  const audioHarness = await createTsxHarness("MediaAndImagePreviewers.tsx", ["MediaFilePreviewer"], {
    probeWorkspaceMediaHead: videoHarness.exports.probeWorkspaceMediaHead,
    startMediaPlayback: videoHarness.exports.startMediaPlayback,
  });
  const fakeAudio = makeFakeMediaElement("audio");
  const aProps = {
    filePath: "demos/voice.mp3",
    kind: "audio",
    fileData: { path: "demos/voice.mp3", text: "", mediaUrl: resource, mime: "audio/mpeg", fileVersion: "v1" },
    visible: true,
    onInvalidate: status => audioInvalidated.push(status),
  };
  let aTree = audioHarness.render("MediaFilePreviewer", aProps);
  let audioNode = audioHarness.find(aTree, n => n.type === "audio");
  audioNode.props.ref.current = fakeAudio;
  audioHarness.flushEffects();
  assert.equal(audioNode.props["aria-label"], "音频：demos/voice.mp3");
  let aPrevented = false;
  assert.equal(typeof audioNode.props.onContextMenu, "function", "<audio> 须绑定 onContextMenu 阻止原生菜单");
  audioNode.props.onContextMenu({
    preventDefault: () => {
      aPrevented = true;
    },
  });
  assert.equal(aPrevented, true);
  assert.equal(typeof audioNode.props.onStalled, "function", "<audio> 须绑定 onStalled 监听");

  // 记住播放进度并在切走隐藏再切回 loadedmetadata 时恢复
  fakeAudio.readyState = 2;
  fakeAudio.currentTime = 14.5;
  fakeAudio.duration = 60;
  audioNode.props.onTimeUpdate?.({ currentTarget: fakeAudio });
  audioNode.props.onPause?.({ currentTarget: fakeAudio });
  aTree = audioHarness.render("MediaFilePreviewer", { ...aProps, visible: false });
  audioHarness.flushEffects();
  fakeAudio.currentTime = 0;
  aTree = audioHarness.render("MediaFilePreviewer", { ...aProps, visible: true });
  audioNode = audioHarness.find(aTree, n => n.type === "audio");
  audioNode.props.ref.current = fakeAudio;
  audioHarness.flushEffects();
  audioNode.props.onLoadedMetadata?.({ currentTarget: fakeAudio });
  assert.equal(fakeAudio.currentTime, 14.5, "音频切走返回后须按记忆进度恢复 currentTime");

  // onError HEAD 探活：429 展示限流提示；401 触发 onInvalidate
  fakeAudio.src = resource;
  headStatus = 429;
  audioNode.props.onError({ currentTarget: fakeAudio });
  await new Promise(resolve => setImmediate(resolve));
  aTree = audioHarness.render("MediaFilePreviewer", aProps);
  assert.ok(
    audioHarness.textOf(aTree).includes("当前设备的播放请求过多，请暂停其他媒体后重试。"),
    `音频 429 须显示限流提示，实际: ${audioHarness.textOf(aTree)}`,
  );

  headStatus = 401;
  audioNode = audioHarness.find(aTree, n => n.type === "audio");
  audioNode.props.onError({ currentTarget: fakeAudio });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(audioInvalidated, [401], "音频 HEAD 401 须通知外层 onInvalidate(401)");
  audioHarness.unmount();
});

test("[LP-0749] 视频进度条 pointercancel/blur 复位 seeking、原生 play 不可见卸载与 stalled 守卫", async t => {
  // 旧用例来源：scripts/workspace-tabs.test.mjs:4965-4990、assets/harness/file-preview.js:985-1087
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const resource = `/api/workspace/media/${"e".repeat(64)}`;
  const harness = await createTsxHarness("FileVideoPreviewer.tsx", ["FileVideoPreviewer"]);
  const fakeVideo = makeFakeMediaElement("video");
  const props = { filePath: "demos/video.mp4", mediaUrl: resource, durationHint: 60, visible: true };
  let tree = harness.render("FileVideoPreviewer", props);
  harness.find(tree, n => n.type === "video").props.ref.current = fakeVideo;
  harness.flushEffects();

  // 1) pointercancel 与 blur 立即复位 seeking，后续 timeupdate 正常推进进度条
  let slider = harness.find(tree, n => n.type === "input" && n.props?.type === "range");
  assert.equal(typeof slider.props.onPointerCancel, "function", "进度条须绑定 onPointerCancel");
  assert.equal(typeof slider.props.onBlur, "function", "进度条须绑定 onBlur");
  slider.props.onInput({ currentTarget: { value: "12" } });
  slider.props.onPointerCancel();
  fakeVideo.currentTime = 25;
  fakeVideo.readyState = 3;
  harness.find(tree, n => n.type === "video").props.onTimeUpdate({ currentTarget: fakeVideo });
  tree = harness.render("FileVideoPreviewer", props);
  slider = harness.find(tree, n => n.type === "input" && n.props?.type === "range");
  assert.equal(slider.props.value, 25, "pointercancel 后 seeking 须复位并允许 timeupdate 更新进度");

  slider.props.onInput({ currentTarget: { value: "5" } });
  slider.props.onBlur();
  fakeVideo.currentTime = 30;
  harness.find(tree, n => n.type === "video").props.onTimeUpdate({ currentTarget: fakeVideo });
  tree = harness.render("FileVideoPreviewer", props);
  assert.equal(harness.find(tree, n => n.type === "input" && n.props?.type === "range").props.value, 30, "blur 后 seeking 须复位");

  // 2) video 原生 onPlay：不可见时立即卸载释放连接
  const hiddenProps = { ...props, visible: false };
  let hiddenTree = harness.render("FileVideoPreviewer", hiddenProps);
  const hiddenVideo = harness.find(hiddenTree, n => n.type === "video");
  assert.equal(typeof hiddenVideo.props.onPlay, "function", "<video> 须绑定 onPlay 拦截不可见态原生播放");
  fakeVideo.src = resource;
  fakeVideo.paused = false;
  hiddenVideo.props.onPlay({ currentTarget: fakeVideo });
  assert.equal(fakeVideo.getAttribute("src"), null, "不可见态触发原生 play 必须立即 unload 释放媒体源");
  assert.equal(fakeVideo.paused, true);

  // 3) stalled 在 readyState >= 3 或 paused 态不触发加载或 15s 超时
  tree = harness.render("FileVideoPreviewer", props);
  harness.flushEffects();
  const vNode = harness.find(tree, n => n.type === "video");
  fakeVideo.paused = false;
  fakeVideo.readyState = 3;
  vNode.props.onStalled({ currentTarget: fakeVideo });
  t.mock.timers.tick(16_000);
  tree = harness.render("FileVideoPreviewer", props);
  assertVideoErrorHidden(harness, tree, "readyState >= 3 时 stalled 不得触发 15s 超时报错");

  fakeVideo.paused = true;
  fakeVideo.readyState = 1;
  harness.find(tree, n => n.type === "video").props.onWaiting({ currentTarget: fakeVideo });
  harness.find(tree, n => n.type === "video").props.onStalled({ currentTarget: fakeVideo });
  t.mock.timers.tick(16_000);
  tree = harness.render("FileVideoPreviewer", props);
  assertVideoErrorHidden(harness, tree, "暂停态触发 waiting/stalled 不得在 15s 后误报超时");
  harness.unmount();
});

test("[LP-0750] 视频 pause 记进度、timeupdate(readyState>=3) 清残留缓冲定时器与 error 记进度/401 失效", async t => {
  // 旧用例来源：scripts/workspace-tabs.test.mjs:4951-5015、assets/harness/file-preview.js:1100-1128
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const origFetch = globalThis.fetch;
  let headStatus = 500;
  globalThis.fetch = async () => ({ status: headStatus, ok: false });
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const resource = `/api/workspace/media/${"f".repeat(64)}`;
  const invalidated = [];
  const harness = await createTsxHarness("FileVideoPreviewer.tsx", ["FileVideoPreviewer"]);
  const fakeVideo = makeFakeMediaElement("video");
  const props = { filePath: "demos/video.mp4", mediaUrl: resource, durationHint: 60, visible: true, onInvalidate: s => invalidated.push(s) };
  let tree = harness.render("FileVideoPreviewer", props);
  harness.find(tree, n => n.type === "video").props.ref.current = fakeVideo;
  harness.flushEffects();

  // 1) waiting 后 100ms 内 timeupdate(readyState>=3) 必须同时清除 180ms 加载与 15s 超时定时器
  fakeVideo.paused = false;
  fakeVideo.readyState = 1;
  harness.find(tree, n => n.type === "video").props.onWaiting({ currentTarget: fakeVideo });
  t.mock.timers.tick(100);
  fakeVideo.readyState = 3;
  fakeVideo.currentTime = 8.5;
  harness.find(tree, n => n.type === "video").props.onTimeUpdate({ currentTarget: fakeVideo });
  t.mock.timers.tick(15_500);
  tree = harness.render("FileVideoPreviewer", props);
  assertVideoErrorHidden(harness, tree, "timeupdate(readyState>=3) 清除缓冲定时器后不得遗留 15s 超时报错");

  // 2) onPause 保存当前播放进度（即使未再次触发 timeupdate）
  fakeVideo.currentTime = 19.2;
  fakeVideo.readyState = 3;
  fakeVideo.paused = true;
  harness.find(tree, n => n.type === "video").props.onPause({ currentTarget: fakeVideo });
  const remountVideoAndLoadMetadata = () => {
    fakeVideo.readyState = 0;
    fakeVideo.currentTime = 0;
    tree = harness.render("FileVideoPreviewer", { ...props, visible: false });
    harness.flushEffects();
    tree = harness.render("FileVideoPreviewer", props);
    harness.find(tree, n => n.type === "video").props.ref.current = fakeVideo;
    harness.flushEffects();
    fakeVideo.duration = 60;
    harness.find(tree, n => n.type === "video").props.onLoadedMetadata({ currentTarget: fakeVideo });
  };
  // 模拟隐藏重挂：suspendSource 时若 currentTime 已归零，之前 onPause 记住的 19.2 仍须保留并在 loadedmetadata 恢复
  remountVideoAndLoadMetadata();
  assert.equal(fakeVideo.currentTime, 19.2, "onPause 必须记录 currentTime 以便恢复播放位置");

  // 3) onError 记进度（非 401 探活失败后隐藏重挂恢复 22.4s）+ HEAD 401 通知外层 onInvalidate(401) 并卸载媒体源
  fakeVideo.src = resource;
  fakeVideo.readyState = 2;
  fakeVideo.currentTime = 22.4;
  fakeVideo.error = { code: 2 };
  harness.find(tree, n => n.type === "video").props.onError({ currentTarget: fakeVideo });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(invalidated, [], "非 401 错误不得误触发 onInvalidate");
  remountVideoAndLoadMetadata();
  assert.equal(fakeVideo.currentTime, 22.4, "onError 必须先记录 currentTime 以便重挂恢复播放位置");

  headStatus = 401;
  fakeVideo.src = resource;
  fakeVideo.readyState = 2;
  fakeVideo.currentTime = 25.6;
  fakeVideo.error = { code: 2 };
  harness.find(tree, n => n.type === "video").props.onError({ currentTarget: fakeVideo });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(invalidated, [401], "视频 onError HEAD 401 须通知外层 onInvalidate(401)");
  assert.equal(fakeVideo.getAttribute("src"), null, "视频 401 失效时须卸载媒体源");
  harness.unmount();
});

test("[LP-0751] 音视频缓冲 15s 不因重复 waiting/stalled 重置起点且超时提示「播放暂时中断，请检查线路后重试。」", async t => {
  // 旧用例来源：scripts/workspace-tabs.test.mjs:4990-5050、assets/harness/file-preview.js:1072-1082
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const resource = `/api/workspace/media/${"1".repeat(64)}`;

  // 1) 视频：t=0 waiting -> t=10s 再次 stalled/waiting（不重置起点）-> 再过 5s 即触发「播放暂时中断，请检查线路后重试。」
  const vHarness = await createTsxHarness("FileVideoPreviewer.tsx", ["FileVideoPreviewer", "probeWorkspaceMediaHead", "startMediaPlayback"]);
  const fakeVideo = makeFakeMediaElement("video");
  const vProps = { filePath: "demos/net.mp4", mediaUrl: resource, visible: true };
  let vTree = vHarness.render("FileVideoPreviewer", vProps);
  vHarness.find(vTree, n => n.type === "video").props.ref.current = fakeVideo;
  vHarness.flushEffects();
  fakeVideo.paused = false;
  fakeVideo.readyState = 1;
  vHarness.find(vTree, n => n.type === "video").props.onWaiting({ currentTarget: fakeVideo });
  t.mock.timers.tick(10_000);
  vHarness.find(vTree, n => n.type === "video").props.onStalled({ currentTarget: fakeVideo });
  vHarness.find(vTree, n => n.type === "video").props.onWaiting({ currentTarget: fakeVideo });
  t.mock.timers.tick(5_000);
  vTree = vHarness.render("FileVideoPreviewer", vProps);
  const vErr = vHarness.find(vTree, n => String(n.props?.className ?? "").includes("file-video-error"));
  assert.equal(String(vErr.props.className).includes("is-visible"), true, "视频重复 stalled 不得重置 15s 超时起点");
  assert.ok(
    vHarness.textOf(vErr).includes("播放暂时中断，请检查线路后重试。"),
    `视频 15s 超时文案须为「播放暂时中断，请检查线路后重试。」，实际: ${vHarness.textOf(vErr)}`,
  );
  assert.equal(fakeVideo.paused, true);
  vHarness.unmount();

  // 2) 音频：t=0 waiting -> t=10s 再次 waiting/stalled（不重置起点）-> 再过 5s 即触发「播放暂时中断，请检查线路后重试。」
  const aHarness = await createTsxHarness("MediaAndImagePreviewers.tsx", ["MediaFilePreviewer"], {
    probeWorkspaceMediaHead: vHarness.exports.probeWorkspaceMediaHead,
    startMediaPlayback: vHarness.exports.startMediaPlayback,
  });
  const fakeAudio = makeFakeMediaElement("audio");
  const aProps = {
    filePath: "demos/net.mp3",
    kind: "audio",
    fileData: { path: "demos/net.mp3", text: "", mediaUrl: resource, mime: "audio/mpeg" },
    visible: true,
  };
  let aTree = aHarness.render("MediaFilePreviewer", aProps);
  aHarness.find(aTree, n => n.type === "audio").props.ref.current = fakeAudio;
  aHarness.flushEffects();
  fakeAudio.paused = false;
  fakeAudio.readyState = 1;
  aHarness.find(aTree, n => n.type === "audio").props.onWaiting({ currentTarget: fakeAudio });
  t.mock.timers.tick(10_000);
  aHarness.find(aTree, n => n.type === "audio").props.onWaiting({ currentTarget: fakeAudio });
  aHarness.find(aTree, n => n.type === "audio").props.onStalled?.({ currentTarget: fakeAudio });
  t.mock.timers.tick(5_000);
  aTree = aHarness.render("MediaFilePreviewer", aProps);
  assert.ok(
    aHarness.textOf(aTree).includes("播放暂时中断，请检查线路后重试。"),
    `音频重复 waiting 不得重置 15s 起点且须使用基线文案，实际: ${aHarness.textOf(aTree)}`,
  );
  assert.equal(fakeAudio.paused, true);
  aHarness.unmount();
});

test("[LP-0332] spreadsheetLayout.ts 拆分保持纯表格列宽/行高布局行为一致并由 RichFilePreviewers.tsx re-export", async () => {
  const layoutMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/spreadsheetLayout.ts");
  assert.equal(typeof layoutMod.compactSpreadsheetWidths, "function", "spreadsheetLayout.ts 必须导出 compactSpreadsheetWidths");
  assert.equal(typeof layoutMod.resolveOriginalCellHeightStyle, "function", "spreadsheetLayout.ts 必须导出 resolveOriginalCellHeightStyle");
  assert.equal(typeof layoutMod.spreadsheetColumnLabel, "function", "spreadsheetLayout.ts 必须导出 spreadsheetColumnLabel");
  assert.equal(typeof layoutMod.resolveSafeCellStyle, "function", "spreadsheetLayout.ts 必须导出 resolveSafeCellStyle");
  assert.equal(typeof layoutMod.buildSpreadsheetMergeState, "function", "spreadsheetLayout.ts 必须导出 buildSpreadsheetMergeState");

  // 列标第 1 列 A、第 27 列 AA（03-files-subagents-filters.case.mjs:294）
  assert.equal(layoutMod.spreadsheetColumnLabel(0), "A");
  assert.equal(layoutMod.spreadsheetColumnLabel(26), "AA");

  // 原始布局文件行高（wrap=false 使用 height，wrap=true 使用 minHeight 允许增高，compact 解除固定高度）
  assert.deepEqual(layoutMod.resolveOriginalCellHeightStyle("original", false, 80), { height: "79px" });
  assert.deepEqual(layoutMod.resolveOriginalCellHeightStyle("original", true, 80), { minHeight: "79px" });
  assert.equal(layoutMod.resolveOriginalCellHeightStyle("compact", true, 80), undefined);

  // 合并标题等宽分摊与 480px 封顶（03-files-subagents-filters.case.mjs:534）
  const measure = text => text.length * 10;
  const rows = [
    { number: 1, cells: ["合并标题".repeat(10), "", "短"] },
    { number: 2, cells: ["A", "B", "多".repeat(100)] },
  ];
  const widths = layoutMod.compactSpreadsheetWidths(rows, 3, [], [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }], measure);
  assert.equal(widths[0], widths[1], "合并标题不能只撑宽 A 列");
  assert.match(widths[0], /^clamp\(48px,calc\(/);
  assert.match(widths[2], /,480px\)$/);

  // 单元格安全样式与 wrap 控制
  const styled = layoutMod.resolveSafeCellStyle({ bold: true, color: "#FFFFFF", background: "#17365D", fontSize: 18 }, false);
  assert.equal(styled.whiteSpace, "pre");
  assert.equal(styled.color, "#FFFFFF");
  assert.equal(styled.backgroundColor, "#17365D");
  assert.equal(styled.fontWeight, 700);
  assert.equal(layoutMod.resolveSafeCellStyle(undefined, true).whiteSpace, "pre-wrap");

  // RichFilePreviewers.tsx 必须 <= 900 行并从 ./spreadsheetLayout re-export compactSpreadsheetWidths
  const richSrc = readFileSync(path.join(READER_DIR, "RichFilePreviewers.tsx"), "utf8");
  assert.ok(richSrc.split("\n").length <= 900, `RichFilePreviewers.tsx 行数必须 <= 900，实际 ${richSrc.split("\n").length}`);
  assert.match(richSrc, /export\s*\{[^}]*\bcompactSpreadsheetWidths\b[^}]*\}\s*from\s*["']\.\/spreadsheetLayout["']/);
});

// 共享 FilesTreeView 轻量测试夹具（供 LP-0762 / LP-0767 共用）
async function createFilesTreeTestHarness(controllerMod) {
  const helpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts");
  const listPartsHarness = await createTsxHarness(
    "ReaderListViewsParts.tsx",
    [
      "ChangesListEmptyOrErrorState",
      "ChangesRepoGroupSection",
      "ChangesSectionItemButton",
      "FilesSearchIgnoredToggle",
      "FilesTreeCacheErrorBanner",
      "FilesTreeEmptyOrErrorState",
      "FilesTreeHtmlQuickActions",
      "useFilesTreeSearchController",
      "useRestoredScrollTop",
      "useWorkspaceRowGesture",
    ],
    { ...readerStoreMod, ...helpersMod, ...controllerMod },
  );
  return createTsxHarness("ReaderListViews.tsx", ["FilesTreeView"], {
    ...readerStoreMod,
    ...helpersMod,
    ...controllerMod,
    ...listPartsHarness.exports,
    ...createReaderListStubGlobals(),
  });
}

test("[LP-0762] 上级目录导航、目录截断与空目录元信息、表格布局无障碍标签、HTML 降级态浏览器打开与错误映射", async () => {
  // 旧代码来源：assets/harness/session-files.js:1096,1132,1152-1185,1204-1234,1252-1256
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const listHarness = await createFilesTreeTestHarness(controllerMod);

  const makeFilesTab = (overrides = {}) => ({
    id: "tab-files-lp-0762",
    kind: "files",
    scopeKey: "thread:lp-0762",
    dedupeKey: "files::thread:lp-0762",
    title: "文件",
    path: "",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    filesData: [],
    filesMeta: { root: "D:/repo", path: "", truncated: false },
    createdAt: 1,
    lastActiveAt: 1,
    ...overrides,
  });

  // 1) 非根子目录视图提供「上级目录」按钮并可返回父目录；根目录不显示
  const parentTargets = [];
  const subDirTree = listHarness.render("FilesTreeView", {
    tab: makeFilesTab({
      path: "src/components",
      filesMeta: { root: "D:/repo", path: "src/components", truncated: false },
      filesData: [{ path: "src/components/App.tsx", name: "App.tsx", isDirectory: false, kind: "file", size: 128 }],
    }),
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onNavigateParent: p => parentTargets.push(p),
    onScrollTopChange() {},
  });
  const parentBtn = listHarness.find(subDirTree, n => n.type === "Button" && listHarness.textOf(n).includes("上级目录"));
  assert.ok(parentBtn, "非根子目录视图必须渲染「上级目录」按钮");
  parentBtn.props.onClick();
  assert.deepEqual(parentTargets, ["src"], "点击「上级目录」必须导航到父目录 src");

  const rootTree = listHarness.render("FilesTreeView", {
    tab: makeFilesTab({
      path: "",
      filesMeta: { root: "D:/repo", path: "", truncated: false },
      filesData: [{ path: "README.md", name: "README.md", isDirectory: false, kind: "file", size: 64 }],
    }),
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onScrollTopChange() {},
  });
  assert.equal(
    listHarness.find(rootTree, n => n.type === "Button" && listHarness.textOf(n).includes("上级目录")),
    null,
    "工作区根目录视图不应显示「上级目录」按钮",
  );

  // 2) 目录 2000 项截断与空目录元信息文案
  const truncatedTree = listHarness.render("FilesTreeView", {
    tab: makeFilesTab({
      filesMeta: { root: "D:/repo", path: "", truncated: true },
      filesData: [{ path: "a.ts", name: "a.ts", isDirectory: false, kind: "file", size: 10 }],
    }),
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onScrollTopChange() {},
  });
  assert.equal(
    listHarness.textOf(truncatedTree).includes("目录较大，仅显示前 2000 项。"),
    true,
    "truncated 目录须在元信息栏提示「目录较大，仅显示前 2000 项。」",
  );

  const emptyDirTree = listHarness.render("FilesTreeView", {
    tab: makeFilesTab({
      filesMeta: { root: "D:/repo", path: "empty", truncated: false },
      filesData: [],
      loadState: "ready",
    }),
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onScrollTopChange() {},
  });
  assert.equal(listHarness.textOf(emptyDirTree).includes("此目录为空。"), true, "空目录须在元信息栏提示「此目录为空。」");
  listHarness.unmount();

  // 3) 表格布局切换按钮补齐 aria-label="切换原始布局和紧凑布局"，同时保持 UIP-0335「换行」文案
  const contentSrc = readFileSync(path.join(READER_DIR, "ReaderContentViews.tsx"), "utf8");
  assert.ok(contentSrc.split("\n").length <= 900, `ReaderContentViews.tsx 行数必须 <= 900，实际 ${contentSrc.split("\n").length}`);
  assert.match(contentSrc, /aria-label="切换原始布局和紧凑布局"/, '表格布局切换按钮须声明 aria-label="切换原始布局和紧凑布局"');

  // 4) HTML 预览保留新版顶栏与分段切换（严格遵守 LP-0187），降级态「浏览器打开」按钮补齐 aria-label
  const htmlHarness = await createTsxHarness("HtmlPreviewView.tsx", ["HtmlPreviewView"], {
    ...readerStoreMod,
    FileIcon: Object.assign(props => ({ type: "FileIcon", props }), { displayName: "FileIcon" }),
    Segmented: Object.assign(props => ({ type: "Segmented", props }), { displayName: "Segmented" }),
  });
  const openedExternal = [];
  const htmlErrTree = htmlHarness.render("HtmlPreviewView", {
    tab: {
      id: "tab-html-lp-0762",
      kind: "html-preview",
      scopeKey: "thread:lp-0762",
      dedupeKey: "html-preview::thread:lp-0762::demo.html",
      title: "demo.html",
      path: "demo.html",
      scrollTop: 0,
      viewMode: "preview",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: [],
      loadState: "error",
      errorMessage: "预览加载失败",
      htmlPreviewData: null,
      createdAt: 1,
      lastActiveAt: 1,
    },
    onOpenSource() {},
    onOpenExternal: (p, url) => openedExternal.push({ p, url }),
  });
  const isBtn = n => n.type === "Button" || n.type?.displayName === "Button";
  const htmlStateBlock = htmlHarness.find(htmlErrTree, n => n.type === "StateBlock");
  const browserActionBtn = htmlHarness.find(htmlStateBlock?.props?.actions, n => isBtn(n) && htmlHarness.textOf(n).includes("浏览器打开"));
  assert.ok(browserActionBtn, "HTML 降级态必须保持「浏览器打开」按钮（LP-0187）");
  assert.equal(browserActionBtn.props["aria-label"], "在系统默认浏览器中打开当前 HTML 文件", "降级态「浏览器打开」按钮须声明无障碍标签");
  assert.equal(
    htmlHarness.find(htmlStateBlock?.props?.actions, n => isBtn(n) && htmlHarness.textOf(n).includes("查看源码")),
    null,
    "HTML 降级态不得回退为「查看源码」（LP-0187）",
  );
  browserActionBtn.props.onClick();
  assert.deepEqual(openedExternal, [{ p: "demo.html", url: undefined }]);
  const htmlReadyTree = htmlHarness.render("HtmlPreviewView", {
    tab: {
      id: "tab-html-lp-0762-ready",
      kind: "html-preview",
      scopeKey: "thread:lp-0762",
      dedupeKey: "html-preview::thread:lp-0762::ok.html",
      title: "ok.html",
      path: "ok.html",
      scrollTop: 0,
      viewMode: "preview",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: [],
      loadState: "ready",
      errorMessage: null,
      htmlPreviewData: { path: "ok.html", html: "<h1>ok</h1>" },
      createdAt: 1,
      lastActiveAt: 1,
    },
    onOpenSource() {},
    onOpenExternal() {},
  });
  assert.equal(
    htmlHarness.find(htmlReadyTree, n => isBtn(n) && htmlHarness.textOf(n).includes("浏览器打开")),
    null,
    "正常预览顶栏必须保持 LP-0187 裁决不添加「浏览器打开」按钮",
  );
  htmlHarness.unmount();

  // 5) readerController.openFileInBrowser 与 navigateFilesDirectory 逻辑
  const store = readerStoreMod.createReaderStore();
  const requests = [];
  const notices = [];
  const unauthorizedCalls = [];
  let mode = "ok";
  const controller = controllerMod.createReaderController({
    readerStore: store,
    transport: {
      async request(endpoint, init) {
        requests.push({ endpoint, body: init?.body });
        if (endpoint === "/api/workspace/files") {
          return {
            ok: true,
            root: "D:/repo",
            path: init?.body?.path ?? "",
            revision: `rev-${init?.body?.path ?? "root"}`,
            files: [{ path: `${init?.body?.path ? `${init.body.path}/` : ""}index.ts`, name: "index.ts", kind: "file", size: 12 }],
          };
        }
        if (endpoint === "/api/workspace/open-browser") {
          if (mode === "http500") {
            throw Object.assign(new Error(""), { status: 500 });
          }
          if (mode === "http401") {
            throw Object.assign(new Error(""), { status: 401 });
          }
          if (mode === "unknown") {
            throw new Error("");
          }
          return { ok: true };
        }
        return { ok: true };
      },
      onUnauthorized(err) {
        unauthorizedCalls.push(err);
      },
    },
    onNotice(msg, isError) {
      notices.push({ msg, isError });
    },
  });

  try {
    assert.equal(typeof controller.openFileInBrowser, "function", "readerController 必须提供 openFileInBrowser");
    assert.equal(typeof controller.navigateFilesDirectory, "function", "readerController 必须提供 navigateFilesDirectory");

    // 缺少目标或路径提示「当前会话没有可用的工作区文件」
    const missingRes = await controller.openFileInBrowser({}, "");
    assert.equal(missingRes.ok, false);
    assert.equal(notices.at(-1)?.msg, "当前会话没有可用的工作区文件");

    // 正常打开（含 outsideWorkspace 路径拼接）
    const okRes = await controller.openFileInBrowser({ scopeKey: "thread:t1", threadId: "t1" }, "", {
      fileData: { outsideWorkspace: true, root: "C:/harness", path: "docs/a.html" },
    });
    assert.equal(okRes.ok, true);
    assert.deepEqual(requests.at(-1), {
      endpoint: "/api/workspace/open-browser",
      body: { threadId: "t1", path: "C:/harness/docs/a.html" },
    });

    // HTTP 500 空消息 -> 浏览器打开失败（HTTP 500）
    mode = "http500";
    const err500 = await controller.openFileInBrowser({ scopeKey: "thread:t1", threadId: "t1" }, "demo.html");
    assert.equal(err500.ok, false);
    assert.equal(notices.at(-1)?.msg, "浏览器打开失败（HTTP 500）");

    // HTTP 401 -> 触发 onUnauthorized 并提示错误
    mode = "http401";
    const err401 = await controller.openFileInBrowser({ scopeKey: "thread:t1", threadId: "t1" }, "demo.html");
    assert.equal(err401.ok, false);
    assert.equal(unauthorizedCalls.length, 1, "401 必须调用 transport.onUnauthorized");
    assert.equal(notices.at(-1)?.msg, "浏览器打开失败（HTTP 401）");

    // 未知异常无消息 -> 回落「无法在浏览器中打开该文件」
    mode = "unknown";
    const errUnknown = await controller.openFileInBrowser({ scopeKey: "thread:t1", threadId: "t1" }, "demo.html");
    assert.equal(errUnknown.ok, false);
    assert.equal(notices.at(-1)?.msg, "无法在浏览器中打开该文件");

    // navigateFilesDirectory 更新子目录路径并重新请求父目录
    const tabId = await controller.openFilesTab({ scopeKey: "thread:t1", threadId: "t1" }, { path: "src/components" });
    assert.ok(tabId);
    await controller.navigateFilesDirectory({ scopeKey: "thread:t1", threadId: "t1" }, tabId, "src");
    const updatedTab = store.getState().sessions["thread:t1"].tabs.find(t => t.id === tabId);
    assert.equal(updatedTab?.filesMeta?.path, "src", "navigateFilesDirectory 须更新 filesMeta.path 为目标父目录");
    assert.equal(
      requests.some(r => r.endpoint === "/api/workspace/files" && r.body?.path === "src"),
      true,
      "navigateFilesDirectory 须向后端请求父目录 src",
    );
  } finally {
    controller.dispose();
  }
});

test("[LP-0767] 文件树 unsupported 项不绑上下文菜单及展开未加载目录懒加载与状态行", async () => {
  // 旧代码来源：assets/harness/session-files.js:636-638,1678-1696,1730-1765
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");

  // 1) OPT-018 5 种 Markdown 扩展名统一识别
  for (const ext of [".md", ".mdx", ".markdown", ".mdown", ".mkd"]) {
    assert.equal(readerStoreMod.isMarkdownFilePath(`docs/guide${ext}`), true, `${ext} 应识别为 Markdown`);
  }
  assert.equal(readerStoreMod.isMarkdownFilePath("docs/guide.txt"), false);

  // 2) flattenVisibleFileTree 对展开且未加载 children 的目录输出「正在读取目录…」/失败状态行
  const unloadedTree = [{ path: "src", name: "src", isDirectory: true, kind: "directory" }];
  const loadingRows = controllerMod.flattenVisibleFileTree(unloadedTree, new Set(["src"]), false, {
    pendingDirs: new Set(["src"]),
  });
  assert.equal(loadingRows.length, 2, "展开未加载目录须附加状态行");
  assert.equal(loadingRows[1].rowKind, "status");
  assert.equal(loadingRows[1].statusKind, "loading");
  assert.equal(loadingRows[1].statusText, "正在读取目录…");
  assert.equal(loadingRows[1].depth, 1);

  const errorRows = controllerMod.flattenVisibleFileTree(unloadedTree, new Set(["src"]), false, {
    dirErrors: { src: "权限不足" },
  });
  assert.equal(errorRows.length, 2);
  assert.equal(errorRows[1].rowKind, "status");
  assert.equal(errorRows[1].statusKind, "error");
  assert.equal(errorRows[1].statusText, "权限不足");

  const filteringRows = controllerMod.flattenVisibleFileTree(unloadedTree, new Set(["src"]), true, {
    showUnloadedPlaceholder: true,
  });
  assert.equal(filteringRows.length, 1, "搜索态不得插入「正在读取目录…」状态行");

  const loadedEmptyTree = [{ path: "empty", name: "empty", isDirectory: true, kind: "directory", children: [] }];
  const loadedEmptyRows = controllerMod.flattenVisibleFileTree(loadedEmptyTree, new Set(["empty"]), false, {
    showUnloadedPlaceholder: true,
  });
  assert.equal(loadedEmptyRows.length, 1, "已加载的空目录（children=[]）不得再显示「正在读取目录…」");

  // 3) FilesTreeView：unsupported 行不绑定上下文菜单/长按/悬停预热；普通文件与目录正常绑定；展开未加载目录渲染「正在读取目录…」
  const listHarness = await createFilesTreeTestHarness(controllerMod);

  const ctxEvents = [];
  const tree = listHarness.render("FilesTreeView", {
    tab: {
      id: "tab-files-lp-0767",
      kind: "files",
      scopeKey: "thread:lp-0767",
      dedupeKey: "files::thread:lp-0767",
      title: "文件",
      path: "",
      scrollTop: 0,
      viewMode: "preview",
      wrapLines: false,
      filterQuery: "",
      expandedDirs: ["src"],
      loadState: "ready",
      errorMessage: null,
      filesMeta: { root: "D:/repo", path: "", truncated: false },
      filesData: [
        { path: "src", name: "src", isDirectory: true, kind: "directory" },
        { path: "README.md", name: "README.md", isDirectory: false, kind: "file", size: 64 },
        { path: "blob.bin", name: "blob.bin", isDirectory: false, kind: "unsupported", size: 2048 },
      ],
      createdAt: 1,
      lastActiveAt: 1,
    },
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onItemContextMenu: (_ev, target) => ctxEvents.push(target),
    onScrollTopChange() {},
  });

  const unsupportedBtn = listHarness.find(tree, n => n.type === "button" && n.props?.["data-path"] === "blob.bin");
  const dirBtn = listHarness.find(tree, n => n.type === "button" && n.props?.["data-path"] === "src");
  const fileBtn = listHarness.find(tree, n => n.type === "button" && n.props?.["data-path"] === "README.md");
  assert.ok(unsupportedBtn && dirBtn && fileBtn);
  assert.equal(unsupportedBtn.props.disabled, true);
  assert.equal(unsupportedBtn.props.onContextMenu, undefined, "unsupported 文件项不得绑定 onContextMenu");
  assert.equal(unsupportedBtn.props.onPointerDown, undefined, "unsupported 文件项不得绑定长按 onPointerDown");
  assert.equal(unsupportedBtn.props.onKeyDown, undefined, "unsupported 文件项不得绑定键盘上下文菜单 onKeyDown");
  assert.equal(typeof dirBtn.props.onContextMenu, "function", "目录项必须绑定 onContextMenu");
  assert.equal(typeof fileBtn.props.onContextMenu, "function", "普通文件项必须绑定 onContextMenu");
  dirBtn.props.onContextMenu({ preventDefault() {}, stopPropagation() {} });
  fileBtn.props.onContextMenu({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(
    ctxEvents.map(item => ({ kind: item.kind, path: item.path })),
    [
      { kind: "directory", path: "src" },
      { kind: "file", path: "README.md" },
    ],
  );

  const loadingStatusNode = listHarness.find(tree, n => String(n.props?.className ?? "").includes("session-files-tree-status"));
  assert.ok(loadingStatusNode, "展开未加载目录必须在子层级渲染 session-files-tree-status 状态行");
  assert.equal(listHarness.textOf(loadingStatusNode).includes("正在读取目录…"), true);
  listHarness.unmount();

  // 4) readerController.loadDirectoryChildren 懒加载、并发去重、结果合并及失败状态记录
  const store = readerStoreMod.createReaderStore();
  let resolveSrc;
  const srcRequests = [];
  const controller = controllerMod.createReaderController({
    readerStore: store,
    transport: {
      async request(endpoint, init) {
        if (endpoint === "/api/workspace/files") {
          const dir = init?.body?.path ?? "";
          if (dir === "") {
            return {
              ok: true,
              root: "D:/repo",
              path: "",
              revision: "r1",
              files: [
                { path: "src", name: "src", kind: "directory" },
                { path: "broken", name: "broken", kind: "directory" },
              ],
            };
          }
          if (dir === "src") {
            srcRequests.push(dir);
            return await new Promise(resolve => {
              resolveSrc = () =>
                resolve({
                  ok: true,
                  root: "D:/repo",
                  path: "src",
                  revision: "r-src",
                  files: [{ path: "src/main.ts", name: "main.ts", kind: "file", size: 42 }],
                });
            });
          }
          if (dir === "broken") {
            throw Object.assign(new Error("目录拒绝访问"), { status: 403 });
          }
        }
        return { ok: true };
      },
    },
  });

  try {
    assert.equal(typeof controller.loadDirectoryChildren, "function", "readerController 必须提供 loadDirectoryChildren");
    const target = { scopeKey: "thread:lazy-1", threadId: "lazy-1" };
    const tabId = await controller.openFilesTab(target);
    assert.ok(tabId);

    const p1 = controller.loadDirectoryChildren(target, tabId, "src");
    const p2 = controller.loadDirectoryChildren(target, tabId, "src");
    assert.equal(srcRequests.length, 1, "同一目录并发懒加载必须去重");
    const inflightState = controllerMod.getWorkspaceDirectoryLoadState("thread:lazy-1", tabId);
    assert.equal(inflightState.pending.has("src"), true, "加载期间 pending 集合应包含 src");

    resolveSrc();
    await Promise.all([p1, p2]);
    const doneTab = store.getState().sessions["thread:lazy-1"].tabs.find(t => t.id === tabId);
    const srcNode = doneTab?.filesData?.find(item => item.path === "src");
    assert.deepEqual(
      srcNode?.children?.map(item => item.path),
      ["src/main.ts"],
      "懒加载完成后必须将子项合并回对应目录节点",
    );
    assert.equal(controllerMod.getWorkspaceDirectoryLoadState("thread:lazy-1", tabId).pending.has("src"), false);

    // 失败时记录该目录错误消息供状态行展示
    await controller.loadDirectoryChildren(target, tabId, "broken");
    const failedState = controllerMod.getWorkspaceDirectoryLoadState("thread:lazy-1", tabId);
    assert.equal(failedState.errors.broken, "目录拒绝访问", "懒加载失败须记录目录错误文案");

    // WorkspaceReader.tsx 展开目录必须触发 loadWorkspaceDirectoryChildren 且单文件 <= 900 行
    const readerFile = parseSourceAst(path.join(READER_DIR, "WorkspaceReader.tsx"));
    assert.ok(readerFile.lineCount <= 900, `WorkspaceReader.tsx 行数必须 <= 900，实际 ${readerFile.lineCount}`);
    const toggleDirInit = findNamedFnOrVar(readerFile.program, "toggleDirInScope");
    assert.ok(
      toggleDirInit && hasAstNode(toggleDirInit, n => n.type === "CallExpression" && n.callee?.name === "loadWorkspaceDirectoryChildren"),
      "WorkspaceReader.toggleDirInScope 展开目录须触发子目录懒加载",
    );
  } finally {
    controller.dispose();
  }
});

// ============================================================================
// LPK-task-views-p1-01：LP-0676 / LP-0677 / LP-0794 / LP-0798 行为回归测试
// ============================================================================

async function createHeaderControlsHarness(extraScope = {}) {
  const openInModelMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/shell/openInModel.ts");
  const connectionStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/session/connection-state.ts");
  const stubComp = name => {
    const fn = props => ({ type: name, props });
    fn.displayName = name;
    return fn;
  };
  return createTsxHarness("../shell/WorkspaceHeaderControls.tsx", ["WorkspaceOpenInControl", "persistWorkspaceOpenInPreference"], {
    ConfirmDialog: stubComp("ConfirmDialog"),
    PopoverMenu: stubComp("PopoverMenu"),
    Tooltip: stubComp("Tooltip"),
    InstanceBackendIcon: stubComp("InstanceBackendIcon"),
    connectionRttDescription: connectionStateMod.connectionRttDescription,
    OPEN_IN_INSTANCE_CLI_IDS: openInModelMod.OPEN_IN_INSTANCE_CLI_IDS,
    OPEN_IN_SUBMENU_WIDTH: openInModelMod.OPEN_IN_SUBMENU_WIDTH,
    canShowWorkspaceOpenIn: openInModelMod.canShowWorkspaceOpenIn,
    computeOpenInMenuPosition: openInModelMod.computeOpenInMenuPosition,
    filterOpenInTargetsForInstance: openInModelMod.filterOpenInTargetsForInstance,
    formatConnectionIndicatorText: openInModelMod.formatConnectionIndicatorText,
    normalizeOpenInLaunchResult: openInModelMod.normalizeOpenInLaunchResult,
    resolveOpenInCliOccupancyDecision: openInModelMod.resolveOpenInCliOccupancyDecision,
    resolveOpenInFallbackIconKind: openInModelMod.resolveOpenInFallbackIconKind,
    resolveOpenInNativeIcon: openInModelMod.resolveOpenInNativeIcon,
    ...extraScope,
  });
}

async function createReaderExtHarness(extraScope = {}) {
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const projectorMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const formatMod = await importWorkspaceModule("assets/harness/format.js");
  const stubComp = name => {
    const fn = props => ({ type: name, props });
    fn.displayName = name;
    return fn;
  };
  return createTsxHarness("ReaderExtensionViews.tsx", ["SubagentsListView", "TaskRecordsListView", "TaskDetailView", "resolveInitialTaskDetailSubTab"], {
    Segmented: stubComp("Segmented"),
    SkeletonBox: stubComp("SkeletonBox"),
    SkeletonLine: stubComp("SkeletonLine"),
    SubagentAvatarIcon: stubComp("SubagentAvatarIcon"),
    copyClipboardText: async () => true,
    formatDateTime: formatMod.formatDateTime,
    formatResponsiveDateTimeParts: formatMod.formatResponsiveDateTimeParts,
    formatDurationCompact,
    computeLiveElapsedMs,
    formatSubagentStatusText,
    resolveInitialTaskDetailSubTab: readerStoreMod.resolveInitialTaskDetailSubTab,
    resolveSideThreadStatusBadge,
    sortSubagentsByRecent,
    applyTaskDetailScrollSync: controllerMod.applyTaskDetailScrollSync,
    buildReaderLauncherActions: controllerMod.buildReaderLauncherActions,
    buildTaskDetailTabOptions: controllerMod.buildTaskDetailTabOptions,
    createTaskDetailScrollMemory: controllerMod.createTaskDetailScrollMemory,
    formatSubagentsSummaryLabel: controllerMod.formatSubagentsSummaryLabel,
    isOwnedVisibleRowEvent: controllerMod.isOwnedVisibleRowEvent,
    resolveSubagentsViewState: controllerMod.resolveSubagentsViewState,
    resolveTaskDetailOutputCaption: controllerMod.resolveTaskDetailOutputCaption,
    resolveTaskDetailPollDelayMs: controllerMod.resolveTaskDetailPollDelayMs,
    resolveTaskDetailViewState: controllerMod.resolveTaskDetailViewState,
    resolveTaskRecordsViewState: controllerMod.resolveTaskRecordsViewState,
    resolveTaskStatusBadgeVariant: controllerMod.resolveTaskStatusBadgeVariant,
    scheduleTaskDetailPoll: controllerMod.scheduleTaskDetailPoll,
    resolveReaderTaskViewActions: projectorMod.resolveReaderTaskViewActions,
    ...extraScope,
  });
}

// 搬运旧用例：03-files-subagents-filters.case.mjs:5133-5207 + assets/harness/features/session/open-in.js:173-340
test("[LP-0676] open-in 目标严格校验、存储禁用报错、45s 超时与首选写入失败提示", async () => {
  const store = createReaderStore({ storage: null });
  const requestOpts = [];
  const controller = createReaderController({
    readerStore: store,
    sessionStorage: null,
    getAuthScope: () => "scope-1",
    transport: {
      request: async (endpoint, opts) => {
        requestOpts.push({ endpoint, opts });
        if (endpoint === "/api/workspace/open-in-targets") {
          if (opts.body?.path === "mismatch.ts") {
            return { ok: true, root: "E:/repo", path: "other.ts", targets: [] };
          }
          return {
            ok: true,
            root: "E:/repo",
            ...(opts.body?.path ? { path: opts.body.path } : {}),
            targets: [
              { target: "vscode", label: "VS Code", available: true },
              { target: "vscode", label: "VS Code Dup", available: true },
              { target: "rider", label: "Rider Without AvailableFlag" },
              { target: "sublimeText", label: "Sublime", available: false },
              { target: "powershell", label: "x".repeat(81), available: true },
              { target: "defaultApp", label: "Default app", available: true },
            ],
          };
        }
        return { state: "completed", result: { target: opts.body.target, root: "E:/repo" } };
      },
    },
  });

  try {
    // 1) normalizeTargets 严格过滤 available === true、去重、label <= 80、非文件场景过滤 defaultApp、文件路径不一致拒绝
    const res = await controller.loadOpenInTargets({ threadId: "t-1" });
    assert.deepEqual(
      res.targets.map(item => item.target),
      ["vscode"],
      "loadOpenInTargets 必须严格仅放行 available === true、label<=80、去重且非文件不含 defaultApp 的项",
    );
    await assert.rejects(
      controller.loadOpenInTargets({ threadId: "t-1" }, "mismatch.ts"),
      /应用列表与所选文件不一致，请重新打开文件菜单。/,
      "文件菜单返回路径与所选文件不一致时必须抛错",
    );

    // 2) 客户端存储不可用（sessionStorage: null）时必须抛错，不得静默跳过持久回执保护
    await assert.rejects(
      controller.openInApplication({ threadId: "t-1" }, "vscode"),
      /无法保留工作区打开请求，请允许客户端存储后重试。/,
      "sessionStorage 不可用时必须抛出存储保留失败提示",
    );
  } finally {
    controller.dispose();
  }

  // 3) 正常 sessionStorage 下发起 /api/workspace/open-in 须携带 45000ms 超时
  const memMap = new Map();
  const memStorage = {
    getItem: k => (memMap.has(k) ? memMap.get(k) : null),
    setItem: (k, v) => memMap.set(k, String(v)),
    removeItem: k => memMap.delete(k),
  };
  const openOpts = [];
  const ctrl2 = createReaderController({
    readerStore: createReaderStore({ storage: null }),
    sessionStorage: memStorage,
    getAuthScope: () => "scope-1",
    randomId: () => "req-45s",
    transport: {
      request: async (endpoint, opts) => {
        openOpts.push({ endpoint, opts });
        return { state: "completed", result: { target: opts.body.target, root: "E:/real-root" } };
      },
    },
  });
  try {
    await ctrl2.openInApplication({ threadId: "t-1" }, "vscode");
    assert.equal(openOpts[0].opts.timeoutMs, 45_000, "/api/workspace/open-in 必须设置 45000ms 超时");
  } finally {
    ctrl2.dispose();
  }

  // 4) 首选打开方式写入 localStorage 失败不得用空 catch 吞错，必须提示「应用启动请求已提交，但首选打开方式未能保存。」
  const notices = [];
  const throwingLocalStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
  const headerHarness = await createHeaderControlsHarness({
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      localStorage: throwingLocalStorage,
      addEventListener() {},
      removeEventListener() {},
    },
  });
  try {
    const props = {
      state: {
        workspaceOpenIn: true,
        isDesktopClient: true,
        authScope: "scope-1",
        thread: { id: "t-1", cwd: "E:/fallback-root", backend: "codex", instanceId: "codex:local" },
        targets: [{ target: "vscode", label: "VS Code", available: true }],
        onOpenTarget: async () => ({ ok: true, target: "vscode", root: "E:/opened-root" }),
        onNoticeError: msg => notices.push(msg),
      },
    };
    const tree = headerHarness.render("WorkspaceOpenInControl", props);
    headerHarness.flushEffects();
    const primaryBtn = headerHarness.find(tree, n => n.props?.["data-action"] === "open-in-primary");
    assert.ok(primaryBtn, "必须渲染主按钮");
    await primaryBtn.props.onClick();
    assert.ok(
      notices.includes("应用启动请求已提交，但首选打开方式未能保存。"),
      `localStorage.setItem 失败必须提示首选未能保存，实际 notices=${JSON.stringify(notices)}`,
    );
  } finally {
    headerHarness.unmount();
  }
});

// 搬运旧用例：assets/harness/features/session/open-in.js:342-555,797-808
test("[LP-0677] 顶栏 Open in 主按钮文案、菜单加载失败提示、启动前全目标强刷校验、防连点及失焦/隐藏自动取消", async () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) ?? []) fn(ev);
    },
  };
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev) {
      for (const fn of docListeners.get(ev.type) ?? []) fn(ev);
    },
  };

  const notices = [];
  const fetchCalls = [];
  const openCalls = [];
  let fetchMode = "initial";
  let pendingFetchSignal = null;
  let resolveSlowOpen = null;

  const h = await createHeaderControlsHarness({ window: fakeWin, document: fakeDoc });
  const baseState = () => ({
    workspaceOpenIn: true,
    isDesktopClient: true,
    authScope: "scope-1",
    thread: { id: "t-open", cwd: "E:/repo", backend: "codex", instanceId: "codex:local" },
    onFetchTargets: async (signal, opts) => {
      fetchCalls.push({ force: Boolean(opts?.force), signal });
      if (fetchMode === "fail") throw new Error("");
      if (fetchMode === "hang") {
        pendingFetchSignal = signal;
        return await new Promise(() => {});
      }
      if (fetchMode === "empty") return { root: "E:/repo", targets: [] };
      if (fetchMode === "only-explorer") return { root: "E:/repo", targets: [{ target: "fileManager", label: "File Explorer", available: true }] };
      return {
        root: "E:/repo",
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "fileManager", label: "File Explorer", available: true },
        ],
      };
    },
    onOpenTarget: async target => {
      openCalls.push(target.target);
      if (resolveSlowOpen === "hold") {
        return await new Promise(resolve => {
          resolveSlowOpen = () => resolve({ ok: true, target: target.target, root: "E:/repo" });
        });
      }
      return { ok: true, target: target.target, root: "E:/repo" };
    },
    onNoticeError: msg => notices.push(msg),
  });

  try {
    // 1) 首帧无 targets 加载中时主按钮无障碍文案须为「用首选应用打开工作区」
    let tree = h.render("WorkspaceOpenInControl", { state: { ...baseState(), targets: undefined } });
    h.flushEffects();
    await new Promise(r => setImmediate(r));
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    const primaryAfterLoad = h.find(tree, n => n.props?.["data-action"] === "open-in-primary");
    assert.equal(primaryAfterLoad.props["aria-label"], "用 VS Code 打开工作区", "有首选时主按钮 aria-label 须为「用 <label> 打开工作区」");
    assert.equal(primaryAfterLoad.props.title, "用 VS Code 打开工作区", "有首选时主按钮 title 须同步为「用 <label> 打开工作区」");

    // 无首选态检查默认文案
    const emptyH = await createHeaderControlsHarness({ window: fakeWin, document: fakeDoc });
    try {
      const emptyTree = emptyH.render("WorkspaceOpenInControl", {
        state: {
          ...baseState(),
          onFetchTargets: () => new Promise(() => {}),
        },
      });
      emptyH.flushEffects();
      const emptyTree2 = emptyH.render("WorkspaceOpenInControl", {
        state: {
          ...baseState(),
          onFetchTargets: () => new Promise(() => {}),
        },
      });
      const defaultPrimary = emptyH.find(emptyTree2, n => n.props?.["data-action"] === "open-in-primary");
      assert.equal(defaultPrimary?.props?.["aria-label"], "用首选应用打开工作区", "默认主按钮 aria-label 须为「用首选应用打开工作区」");
      assert.equal(emptyTree === null || Boolean(defaultPrimary), true);
    } finally {
      emptyH.unmount();
    }

    // 2) 打开下拉菜单加载失败时，必须清空旧列表、提供「重新加载应用列表」并弹出 toast「无法读取工作区应用」
    fetchMode = "fail";
    const popMenu = h.find(tree, n => n.type === "PopoverMenu");
    assert.ok(popMenu, "必须渲染 PopoverMenu");
    popMenu.props.onOpenChange(true);
    await new Promise(r => setImmediate(r));
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    const failItems = h.find(tree, n => n.type === "PopoverMenu")?.props?.items ?? [];
    assert.equal(
      failItems.some(item => item.id === "open-in-retry" && item.label === "重新加载应用列表"),
      true,
      `LP-0677：加载失败后下拉菜单必须提供「重新加载应用列表」，实际=${JSON.stringify(failItems.map(i => i.label))}`,
    );
    assert.ok(notices.includes("无法读取工作区应用"), `下拉菜单加载失败必须 toast「无法读取工作区应用」，实际=${JSON.stringify(notices)}`);

    // 3) 点击「重新加载应用列表」恢复后，点击首选主按钮（非 CLI 目标 vscode）也必须先强制刷新再启动，且启动期间禁用 primary/arrow 防连点
    fetchMode = "initial";
    await failItems.find(item => item.id === "open-in-retry").onSelect();
    await new Promise(r => setImmediate(r));
    notices.length = 0;
    fetchCalls.length = 0;
    resolveSlowOpen = "hold";
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    const primaryClickPromise = h.find(tree, n => n.props?.["data-action"] === "open-in-primary").props.onClick();
    await new Promise(r => setImmediate(r));
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    const busyPrimary = h.find(tree, n => n.props?.["data-action"] === "open-in-primary");
    const busyArrow = h.find(tree, n => n.type === "PopoverMenu").props.trigger;
    assert.equal(busyPrimary.props.disabled, true, "启动进行中主按钮必须禁用防连点");
    assert.equal(busyArrow.props.disabled, true, "启动进行中箭头按钮必须禁用防连点");
    assert.equal(busyPrimary.props["aria-busy"], "true", "启动进行中主按钮必须设置 aria-busy=true");
    assert.equal(
      fetchCalls.some(c => c.force === true),
      true,
      "点击非 CLI 主按钮启动前也必须 force:true 强刷最新列表",
    );
    resolveSlowOpen();
    await primaryClickPromise;

    // 4) 菜单选中项在强刷后已消失须提示「该应用已不可用，请重新选择打开方式。」且不得启动（期间父级新 state 重渲染不得中止强刷）
    fetchMode = "initial";
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    h.find(tree, n => n.type === "PopoverMenu").props.onOpenChange(true);
    await new Promise(r => setImmediate(r));
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    const vscodeMenuItem = h.find(tree, n => n.type === "PopoverMenu").props.items.find(i => i.id === "open-in-vscode");
    assert.ok(vscodeMenuItem);
    fetchMode = "only-explorer";
    notices.length = 0;
    openCalls.length = 0;
    const selectPromise = vscodeMenuItem.onSelect();
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    h.flushEffects();
    await selectPromise;
    assert.ok(
      notices.includes("该应用已不可用，请重新选择打开方式。"),
      `选中项消失时必须提示「该应用已不可用，请重新选择打开方式。」，实际=${JSON.stringify(notices)}`,
    );
    assert.equal(openCalls.length, 0);

    // 5) window.blur 自动关菜单；document.hidden 自动关菜单并中止在途读取
    fetchMode = "hang";
    pendingFetchSignal = null;
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    h.find(tree, n => n.type === "PopoverMenu").props.onOpenChange(true);
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    h.flushEffects();
    assert.equal(h.find(tree, n => n.type === "PopoverMenu").props.open, true);
    fakeWin.dispatchEvent({ type: "blur" });
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    assert.equal(h.find(tree, n => n.type === "PopoverMenu").props.open, false, "window.blur 必须自动关闭 Open in 菜单");

    h.find(tree, n => n.type === "PopoverMenu").props.onOpenChange(true);
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    h.flushEffects();
    fakeDoc.hidden = true;
    fakeDoc.dispatchEvent({ type: "visibilitychange" });
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    assert.equal(h.find(tree, n => n.type === "PopoverMenu").props.open, false, "document.hidden 必须自动关闭 Open in 菜单");
    assert.equal(pendingFetchSignal?.aborted, true, "document.hidden 必须取消在途 open-in-targets 读取");

    // 6) 主按钮强刷后列表为空须提示「未找到可用的打开方式，请重新选择应用。」且不得启动
    fakeDoc.hidden = false;
    fetchMode = "empty";
    notices.length = 0;
    openCalls.length = 0;
    tree = h.render("WorkspaceOpenInControl", { state: baseState() });
    await h.find(tree, n => n.props?.["data-action"] === "open-in-primary").props.onClick();
    assert.ok(
      notices.includes("未找到可用的打开方式，请重新选择应用。"),
      `无可用首选时必须提示「未找到可用的打开方式，请重新选择应用。」，实际=${JSON.stringify(notices)}`,
    );
    assert.equal(openCalls.length, 0);
  } finally {
    h.unmount();
  }

  // 7) 右键菜单 executeThreadContextOpenIn：强刷后所选应用已消失时必须拦截并提示「该应用已不可用，请重新选择打开方式。」
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const ctxNotices = [];
  let ctxOpens = 0;
  const ctxRes = await controllerMod.executeThreadContextOpenIn({
    thread: { id: "t-ctx", instanceId: "codex:local" },
    target: { target: "vscode", label: "VS Code" },
    getContextSnapshot: () => ({
      authScope: "scope-1",
      transport: "desktop",
      workspaceOpenIn: true,
      isThreadAvailable: () => true,
      currentInstanceId: "codex:local",
    }),
    loadFreshTargets: async () => [{ target: "fileManager", label: "File Explorer", available: true }],
    confirmRelease: async () => true,
    openInApplication: async () => {
      ctxOpens += 1;
    },
    onNotice: msg => ctxNotices.push(msg),
  });
  assert.equal(ctxRes.ok, false);
  assert.equal(ctxOpens, 0, "强刷后应用已不可用时右键菜单不得派发启动");
  assert.ok(ctxNotices.includes("该应用已不可用，请重新选择打开方式。"));
});

// 搬运旧用例：workspace-tabs.test.mjs:5894-6077 + assets/harness/subagent-views.js:21-40,248-251,404-490
test("[LP-0794] 子智能体列表响应身份校验、离线/能力未知冻结耗时与降级提示、不支持/无会话/失败文案及 owned 点击防护", async () => {
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  assert.equal(typeof controllerMod.normalizeSubagentsSnapshot, "function", "必须导出 normalizeSubagentsSnapshot");

  // 1) normalizeSubagentsSnapshot 严格校验 ok/threadId/数组元素 id
  for (const bad of [
    null,
    { ok: false, threadId: "t-1", subagents: [] },
    { ok: true, threadId: "other", subagents: [] },
    { ok: true, threadId: "t-1", subagents: null },
    { ok: true, threadId: "t-1", subagents: [{ id: "" }] },
    { ok: true, threadId: "t-1", subagents: [], completedSubagents: [{ name: "missing-id" }] },
  ]) {
    assert.throws(
      () => controllerMod.normalizeSubagentsSnapshot(bad, "t-1"),
      /子智能体列表响应身份或内容无效/,
      `畸形响应 ${JSON.stringify(bad)} 必须抛出「子智能体列表响应身份或内容无效」`,
    );
  }
  const validSnap = controllerMod.normalizeSubagentsSnapshot(
    { ok: true, threadId: "t-1", subagents: [{ id: "sa-1", name: "Worker" }], completedSubagents: [{ id: "sa-2", name: "Done" }] },
    "t-1",
  );
  assert.equal(validSnap.completedSubagentCount, 1);

  // 2) refreshRelatedSnapshot 无缓存失败时必须同步把已打开的 subagents 标签置为 error 并写入默认文案「子智能体列表读取失败」
  const store = createReaderStore({ storage: null });
  store.getState().setActiveSessionScope("thread:t-sub");
  const openedSub = store.getState().openTab({ kind: "subagents" }, "thread:t-sub");
  const failCtrl = createReaderController({
    readerStore: store,
    transport: {
      request: async () => {
        throw new Error("");
      },
    },
  });
  try {
    await failCtrl.refreshRelatedSnapshot("t-sub", { scopeKey: "thread:t-sub", tabId: openedSub.tab.id, quiet: true });
    const subTabAfter = store.getState().sessions["thread:t-sub"].tabs.find(t => t.id === openedSub.tab.id);
    assert.equal(subTabAfter.loadState, "error", "无缓存刷新失败时 subagents 标签必须置为 error");
    assert.equal(subTabAfter.errorMessage, "子智能体列表读取失败", "无自定义错误文案时须回落「子智能体列表读取失败」");
  } finally {
    failCtrl.dispose();
  }

  // 3) SubagentsListView 离线冻结耗时、4 条离线/能力未知文案、不支持/无会话/失败文案及 owned 点击防护
  let fakeNow = 1_000_000;
  const fakeDoc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const h = await createReaderExtHarness({ document: fakeDoc });
  const baseSnap = {
    threadId: "t-sub",
    subagents: [{ id: "sa-run", name: "Alpha", status: "active", elapsedMs: 5000 }],
    completedSubagents: [{ id: "sa-done", name: "Beta", status: "completed", outcome: "completed" }],
    completedSubagentCount: 1,
    loadedAtMs: 1_000_000,
  };
  const makeTab = (overrides = {}) => ({
    id: "tab-sub",
    kind: "subagents",
    scopeKey: "thread:t-sub",
    dedupeKey: "subagents",
    title: "子智能体",
    path: "",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: true,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    subagentsData: baseSnap,
    createdAt: 1,
    lastActiveAt: 1,
    ...overrides,
  });

  try {
    const opened = [];
    // 在线推进 3s -> 8s
    fakeNow = 1_003_000;
    let tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: true,
      visible: true,
      now: () => fakeNow,
      onOpenSubagent: a => opened.push(a.id),
    });
    assert.match(h.textOf(tree), /执行中 · 8s/);

    // 离线态（有缓存）：冻结在 1_003_000，显示「连接已断开，当前显示上次记录」，再推进 5s 耗时不变
    tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: false,
      visible: true,
      now: () => fakeNow,
      onOpenSubagent: a => opened.push(a.id),
    });
    const statusTextOffline = h.textOf(h.find(tree, n => n.props?.role === "status"));
    assert.match(statusTextOffline, /连接已断开，当前显示上次记录/);
    const frozenRowLabel = h.find(tree, n => n.props?.["data-subagent-id"] === "sa-run")?.props?.["aria-label"];
    fakeNow = 1_008_000;
    tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: false,
      visible: true,
      now: () => fakeNow,
      onOpenSubagent: a => opened.push(a.id),
    });
    assert.equal(h.find(tree, n => n.props?.["data-subagent-id"] === "sa-run")?.props?.["aria-label"], frozenRowLabel, "离线冻结期间重渲染不得继续叠加耗时");

    // 离线态（无缓存）：提示「连接已断开，子智能体状态待核对」且不显示「暂无子智能体」
    const hOffEmpty = await createReaderExtHarness({ document: fakeDoc });
    try {
      const offEmptyTree = hOffEmpty.render("SubagentsListView", {
        tab: makeTab({ subagentsData: null }),
        connected: false,
        now: () => fakeNow,
      });
      assert.match(hOffEmpty.textOf(offEmptyTree), /连接已断开，子智能体状态待核对/);
      assert.equal(hOffEmpty.textOf(offEmptyTree).includes("暂无子智能体"), false);
    } finally {
      hOffEmpty.unmount();
    }

    // 能力未知（有缓存 & 无缓存）
    tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: true,
      subagentsCapabilityUnknown: true,
      now: () => fakeNow,
    });
    assert.match(h.textOf(tree), /会话读取失败，当前显示上次记录/);

    const hUnkEmpty = await createReaderExtHarness({ document: fakeDoc });
    try {
      const unkEmptyTree = hUnkEmpty.render("SubagentsListView", {
        tab: makeTab({ subagentsData: null }),
        connected: true,
        subagentsCapabilityUnknown: true,
        now: () => fakeNow,
      });
      assert.match(hUnkEmpty.textOf(unkEmptyTree), /会话读取失败，子智能体能力待核对/);
      assert.equal(hUnkEmpty.textOf(unkEmptyTree).includes("暂无子智能体"), false);
    } finally {
      hUnkEmpty.unmount();
    }

    // 不支持子智能体
    tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: true,
      subagentsEnabled: false,
      now: () => fakeNow,
    });
    assert.match(h.textOf(tree), /当前会话不支持子智能体/);
    assert.equal(
      h.find(tree, n => n.props?.["data-subagent-id"] === "sa-run"),
      null,
      "不支持子智能体时必须清空列表",
    );

    // 无 threadId
    tree = h.render("SubagentsListView", {
      tab: makeTab({ scopeKey: "new:proj-1", subagentsData: null }),
      connected: true,
      now: () => fakeNow,
    });
    assert.match(h.textOf(tree), /当前会话无法读取子智能体/);
    assert.equal(h.textOf(tree).includes("暂无子智能体"), false);

    // 刷新失败无缓存默认文案「子智能体列表读取失败」
    tree = h.render("SubagentsListView", {
      tab: makeTab({ subagentsData: null, loadState: "error", errorMessage: null }),
      connected: true,
      now: () => fakeNow,
    });
    assert.match(h.textOf(tree), /子智能体列表读取失败/);

    // 行点击 owned() 守卫：visible=false 或祖先 hidden/inert 时不得触发 onOpenSubagent
    opened.length = 0;
    tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: true,
      visible: false,
      now: () => fakeNow,
      onOpenSubagent: a => opened.push(a.id),
    });
    const rowHidden = h.find(tree, n => n.props?.["data-subagent-id"] === "sa-run");
    rowHidden.props.onClick({ currentTarget: { closest: () => null } });
    assert.equal(opened.length, 0, "visible=false 时点击行不得触发 onOpenSubagent");

    tree = h.render("SubagentsListView", {
      tab: makeTab(),
      connected: true,
      visible: true,
      now: () => fakeNow,
      onOpenSubagent: a => opened.push(a.id),
    });
    const rowVis = h.find(tree, n => n.props?.["data-subagent-id"] === "sa-run");
    rowVis.props.onClick({ currentTarget: { closest: () => ({ hidden: true }) } });
    assert.equal(opened.length, 0, "祖先 hidden/inert 时点击行不得触发 onOpenSubagent");
    rowVis.props.onClick({ currentTarget: { closest: () => null } });
    assert.deepEqual(opened, ["sa-run"]);
  } finally {
    h.unmount();
  }
});

// 搬运旧用例：workspace-tabs.test.mjs:2941-2976 + assets/harness/task-views.js:352,567-642,663-791
test("[LP-0798] 后台任务记录校验与空态、详情截断 aria-label、断线降级、r.task 为空与停止后自动刷新", async () => {
  const store = createReaderStore({ storage: null });
  store.getState().setActiveSessionScope("thread:t-task");
  let detailCalls = 0;
  let recordsResponse = { ok: true, threadId: "t-task", records: [{ id: "r1", status: "running" }] };
  let detailResponse = { ok: true, threadId: "t-task", taskId: "task-1", task: null };
  const ctrl = createReaderController({
    readerStore: store,
    transport: {
      request: async endpoint => {
        if (endpoint === "/api/read/backgroundTaskRecords") return recordsResponse;
        if (endpoint === "/api/read/backgroundTaskDetail") {
          detailCalls += 1;
          return detailResponse;
        }
        return { ok: true };
      },
      action: async () => ({ ok: true, threadId: "t-task", taskId: "task-1", status: "requested" }),
    },
  });

  try {
    // 1) readTaskRecords 拒绝无 threadId、ok=false、threadId 不匹配、非数组或含未结束记录
    await assert.rejects(ctrl.readTaskRecords("", new AbortController().signal), /当前会话无法读取后台任务/);
    await assert.rejects(ctrl.readTaskRecords("t-task", new AbortController().signal), /后台任务响应身份或内容无效/, "含未结束状态记录必须被拒绝");
    recordsResponse = { ok: false, threadId: "t-task", records: [] };
    await assert.rejects(ctrl.readTaskRecords("t-task", new AbortController().signal), /后台任务响应身份或内容无效/);
    recordsResponse = { ok: true, threadId: "wrong", records: [] };
    await assert.rejects(ctrl.readTaskRecords("t-task", new AbortController().signal), /后台任务响应身份或内容无效/);

    // 2) readTaskDetail 当 r.task === null 时必须抛「未取得此任务的原生状态」（而非响应身份无效）
    await assert.rejects(ctrl.readTaskDetail("t-task", "task-1", new AbortController().signal), /未取得此任务的原生状态/);

    // 3) stopBackgroundTask 完成后必须立即触发详情刷新
    detailResponse = {
      ok: true,
      threadId: "t-task",
      taskId: "task-1",
      task: { id: "task-1", status: "running", canStop: true, token: "tok-1", output: "line1\n", outputKind: "live" },
    };
    store.getState().openTab(
      {
        kind: "task",
        taskId: "task-1",
        title: "任务详情",
        loadState: "ready",
        taskDetailData: detailResponse.task,
      },
      "thread:t-task",
    );
    detailCalls = 0;
    await ctrl.stopBackgroundTask("t-task", "task-1", { token: "tok-1" });
    await new Promise(r => setImmediate(r));
    assert.equal(detailCalls >= 1, true, "stopBackgroundTask 完成后必须立即触发详情刷新");
  } finally {
    ctrl.dispose();
  }

  // 4) TaskRecordsListView 与 TaskDetailView 渲染行为核对
  const h = await createReaderExtHarness({ document: { hidden: false, addEventListener() {}, removeEventListener() {} } });
  const makeRecordsTab = (overrides = {}) => ({
    id: "tab-rec",
    kind: "records",
    scopeKey: "thread:t-task",
    dedupeKey: "records",
    title: "后台任务",
    path: "",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: true,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    taskRecordsData: { threadId: "t-task", records: [], supported: true, reason: null },
    createdAt: 1,
    lastActiveAt: 1,
    ...overrides,
  });
  const makeDetailTab = (overrides = {}) => ({
    id: "tab-det",
    kind: "task",
    taskId: "task-1",
    scopeKey: "thread:t-task",
    dedupeKey: "task:task-1",
    title: "任务详情",
    path: "",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: true,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    taskDetailData: {
      id: "task-1",
      name: "build",
      status: "running",
      canStop: true,
      token: "tok-1",
      output: "hello\n",
      outputKind: "live",
      outputTruncated: true,
    },
    createdAt: 1,
    lastActiveAt: 1,
    ...overrides,
  });

  try {
    // 记录列表空态文案「暂无已确认的结束记录」（不重复渲染 description），有 reason 时不显示空态
    const emptyRecTree = h.render("TaskRecordsListView", { tab: makeRecordsTab(), connected: true });
    assert.match(h.textOf(emptyRecTree), /暂无已确认的结束记录/);
    const emptyRecBlock = h.find(emptyRecTree, n => n.type === "StateBlock");
    assert.equal(emptyRecBlock?.props?.description, undefined, "后台任务空态不得重复渲染与标题相同的 description");

    const reasonRecTree = h.render("TaskRecordsListView", {
      tab: makeRecordsTab({ taskRecordsData: { threadId: "t-task", records: [], supported: true, reason: "上游暂不可读" } }),
      connected: true,
    });
    assert.equal(h.textOf(reasonRecTree).includes("暂无已确认的结束记录"), false, "存在异常 reason 时不得伪装为空列表");

    // 断线与无会话文案
    const offlineRecTree = h.render("TaskRecordsListView", { tab: makeRecordsTab(), connected: false });
    assert.match(h.textOf(offlineRecTree), /连接已断开，任务状态待核对/);

    const noThreadRecTree = h.render("TaskRecordsListView", {
      tab: makeRecordsTab({ scopeKey: "new:p1", taskRecordsData: null }),
      connected: true,
    });
    assert.match(h.textOf(noThreadRecTree), /当前会话无法读取后台任务/);

    // 详情输出截取：Segmented output 选项必须带 ariaLabel="实时输出（已截取）"
    const detailTree = h.render("TaskDetailView", { tab: makeDetailTab(), connected: true, onStopTask: () => {} });
    const segmented = h.find(detailTree, n => n.type === "Segmented");
    assert.ok(segmented, "必须渲染 Segmented 切换器");
    const outputOpt = segmented.props.options.find(opt => opt.value === "output");
    assert.equal(outputOpt.ariaLabel, "实时输出（已截取）", "输出截取时 output 标签 ariaLabel 须为「实时输出（已截取）」");

    // 断线查看运行中详情：提示「连接已断开，任务状态待核对」，状态降级 unknown（状态待核对），隐藏停止按钮，输出标题降级为「最近输出」
    const offlineDetailTree = h.render("TaskDetailView", { tab: makeDetailTab(), connected: false, onStopTask: () => {} });
    assert.match(h.textOf(offlineDetailTree), /连接已断开，任务状态待核对/);
    assert.match(h.textOf(offlineDetailTree), /状态待核对/);
    const offlineSeg = h.find(offlineDetailTree, n => n.type === "Segmented");
    assert.equal(offlineSeg.props.options.find(opt => opt.value === "output").label, "最近输出");
    assert.equal(offlineSeg.props.options.find(opt => opt.value === "output").ariaLabel, "最近输出（已截取）");
    assert.equal(
      h.find(offlineDetailTree, n => n.type === "Button" && n.props?.variant === "danger"),
      null,
      "断线降级为 unknown 后必须隐藏停止按钮",
    );

    // 详情无 task 时显示「未取得此任务的原生状态」
    const missingDetailTree = h.render("TaskDetailView", { tab: makeDetailTab({ taskDetailData: null }), connected: true });
    assert.match(h.textOf(missingDetailTree), /未取得此任务的原生状态/);
  } finally {
    h.unmount();
  }
});

// LPK-reader-shell-p1-01：LP-0330 / LP-0609 / LP-0798 行为回归测试
async function createMobileOverlayHarness(extraScope = {}) {
  const { displayWorkspaceName, displayWorkspacePath, formatGitBranchLabel, resolveMobileReaderBackLabel, shouldShowMobileReaderQuoteDock } = readerStoreMod;
  const stub = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  return createTsxHarness("MobileReaderOverlay.tsx", ["MobileReaderOverlay"], {
    MOBILE_SCREEN_EXIT_MS: 165,
    MobileScreen: stub("MobileScreen"),
    QuoteSelectionToolbar: stub("QuoteSelectionToolbar"),
    RemoteBackgroundMirrorLayer: stub("RemoteBackgroundMirrorLayer"),
    copyText: () => Promise.resolve(),
    getActiveMobileOverlayCoordinator: () => null,
    formatSubagentsSummaryLabel: (a, c) => (a ? `${a} 运行中` : c ? `${c} 已完成` : ""),
    displayWorkspaceName,
    displayWorkspacePath,
    formatGitBranchLabel,
    resolveMobileReaderBackLabel,
    shouldShowMobileReaderQuoteDock,
    ...extraScope,
  });
}

// 搬运旧用例：ref/scripts/conversation-pane-parity-subagents.test.mjs:544-1080 (Suite-13)
test("[LP-0330] 手机端子智能体 H1→H2→H3 多层栈回退/前进、退场期 elvesSubagentsView 重进与窄转宽卸载释放覆盖锁", async () => {
  const modelsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerInteractionModels.ts");
  const hooksH = await createReaderHooksHarness(["resolveMobileReaderStack", "resolveMobileReaderBackTargetTab", "resolveMobileReaderRootRouteKind"]);
  const hooksMod = hooksH.exports;
  assert.equal(typeof hooksMod.resolveMobileReaderStack, "function", "useReaderHooks 须导出 resolveMobileReaderStack");
  assert.equal(typeof hooksMod.resolveMobileReaderBackTargetTab, "function", "useReaderHooks 须导出 resolveMobileReaderBackTargetTab");
  assert.equal(typeof hooksMod.resolveMobileReaderRootRouteKind, "function", "useReaderHooks 须导出 resolveMobileReaderRootRouteKind");

  const listTab = { id: "tab-subagents", kind: "subagents", scopeKey: "thread:p1", title: "子智能体", path: "" };
  const subTab = { id: "tab-sub-1", kind: "subagent", threadId: "sub-1", scopeKey: "thread:p1", title: "子代理 1", path: "" };
  const fileTab = { id: "tab-file-1", kind: "file", path: "src/demo.js", sourceThreadId: "sub-1", scopeKey: "thread:p1", title: "demo.js" };
  const allTabs = [listTab, subTab, fileTab];

  // 1) H1 -> H2 -> H3 完整 3 层栈解析与稳定根 routeKind（避免 H2->H3 切 routeKey 销毁控制器）
  const stack3 = hooksMod.resolveMobileReaderStack(true, fileTab, allTabs);
  assert.deepEqual(
    stack3.map(t => t.id),
    ["tab-subagents", "tab-sub-1", "tab-file-1"],
    "H1->H2->H3 须解析为 3 层完整栈",
  );
  assert.equal(hooksMod.resolveMobileReaderRootRouteKind(stack3, fileTab), "subagents", "H3 须沿用栈底根类型 subagents 保持 elvesSubagentsView");
  assert.equal(modelsMod.resolveMobileReaderRouteKey(hooksMod.resolveMobileReaderRootRouteKind(stack3, fileTab)), "elvesSubagentsView");
  assert.equal(hooksMod.resolveMobileReaderBackTargetTab(stack3, 2)?.id, "tab-sub-1", "H3 退回 depth=2 须落到 H2 子智能体详情");
  assert.equal(hooksMod.resolveMobileReaderBackTargetTab(stack3, 1)?.id, "tab-subagents", "H3 跳层退回 depth=1 须落到 H1 列表页");
  assert.equal(hooksMod.resolveMobileReaderBackTargetTab(stack3, 0), null, "退回 depth=0 须返回主会话");

  // 2) 驱动 history 状态机完成 H1->H2->H3 -> native-back(H2) -> native-back(H1) -> forward(H2) -> forward(H3) -> native-back 到 H0
  const entries = [{ state: null }];
  let idx = 0;
  const popListeners = [];
  const fakeHistory = {
    get state() {
      return entries[idx]?.state ?? null;
    },
    pushState(data) {
      entries.splice(idx + 1);
      entries.push({ state: data });
      idx = entries.length - 1;
    },
    replaceState(data) {
      entries[idx] = { state: data };
    },
    back() {
      if (idx > 0) {
        idx -= 1;
        const ev = { state: entries[idx].state };
        for (const fn of popListeners) fn(ev);
      }
    },
    forward() {
      if (idx + 1 < entries.length) {
        idx += 1;
        const ev = { state: entries[idx].state };
        for (const fn of popListeners) fn(ev);
      }
    },
  };
  let active = listTab;
  const ctrl = modelsMod.createMobileReaderHistoryController({
    routeKey: modelsMod.resolveMobileReaderRouteKey(hooksMod.resolveMobileReaderRootRouteKind([listTab], listTab)),
    parentThreadId: "p1",
    history: fakeHistory,
    getHref: () => "http://127.0.0.1/#thread=p1",
    getCurrentDepth: () => hooksMod.resolveMobileReaderStack(true, active, allTabs).length,
    onPopToDepth: targetDepth => {
      active = hooksMod.resolveMobileReaderBackTargetTab(hooksMod.resolveMobileReaderStack(true, active, allTabs), targetDepth);
    },
    onForwardToItem: item => {
      active = allTabs.find(t => t.id === item.tabId) ?? active;
    },
  });
  popListeners.push(ev => ctrl.handlePopState(ev));
  ctrl.syncDepth(1, { kind: "subagents", tabId: listTab.id });
  active = subTab;
  ctrl.syncDepth(2, { kind: "subagent", tabId: subTab.id, threadId: "sub-1" });
  active = fileTab;
  ctrl.syncDepth(3, { kind: "file", tabId: fileTab.id, path: "src/demo.js" });
  assert.equal(fakeHistory.state.elvesSubagentsView.depth, 3);
  ctrl.handleNativeBack({ defaultPrevented: false, preventDefault() {} });
  assert.equal(active?.id, "tab-sub-1", "H3 原生返回须回到 H2 子智能体详情");
  ctrl.handleNativeBack({ defaultPrevented: false, preventDefault() {} });
  assert.equal(active?.id, "tab-subagents", "H2 原生返回须回到 H1 子智能体列表");
  fakeHistory.forward();
  assert.equal(active?.id, "tab-sub-1", "H1 history.forward() 须回到 H2 子智能体详情");
  fakeHistory.forward();
  assert.equal(active?.id, "tab-file-1", "H2 history.forward() 须回到 H3 文件详情");
  ctrl.dispose();

  // 3) MobileReaderOverlay：垫底 aria-hidden/inert、H3 父层为 subagent 的返回标签、退场期 elvesSubagentsView popstate 重进、flushSignal 与窄转宽卸载释放覆盖锁
  const overlayEvents = [];
  const reenterCalls = [];
  let flushCb = null;
  const mockCoord = {
    onOverlayChange: flag => overlayEvents.push(flag),
    onOverlayExitStart: () => overlayEvents.push("exit-start"),
    onOverlayReenter: matcher => {
      reenterCalls.push(matcher({ threadId: "p1", projectId: "" }));
      return "cleared";
    },
    subscribeFlushExit: fn => {
      flushCb = fn;
      return () => {
        flushCb = null;
      };
    },
  };
  const winPopListeners = new Set();
  const h = await createMobileOverlayHarness({
    window: {
      addEventListener(type, fn) {
        if (type === "popstate") winPopListeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === "popstate") winPopListeners.delete(fn);
      },
    },
  });
  try {
    // H2：列表垫底 suspended（inert + aria-hidden + subagents-mobile-suspended），详情返回按钮为「返回子智能体列表」
    const h2Tree = h.render("MobileReaderOverlay", {
      open: true,
      scopeKey: "thread:p1",
      activeTab: subTab,
      parentListTab: listTab,
      coordinator: mockCoord,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    h.flushEffects();
    const screensH2 = h.findAll(h2Tree, n => n.type === "MobileScreen");
    assert.equal(screensH2.length, 2);
    assert.match(screensH2[0].props.className, /subagents-mobile-suspended/, "垫底层须挂载 subagents-mobile-suspended 类");
    const listContentLayer = h.find(h2Tree, n => n.props?.["data-mobile-stack-layer"] === "list");
    assert.equal(listContentLayer?.props?.inert, true, "垫底层内容须置 inert");
    assert.equal(listContentLayer?.props?.["aria-hidden"], "true", "垫底层须置 aria-hidden='true'");
    const detailBackBtnH2 = h.findAll(h2Tree, n => n.type === "Button" && n.props?.className?.includes("session-tools-back"))[1];
    assert.equal(detailBackBtnH2?.props?.["aria-label"], "返回子智能体列表");

    // H3：子智能体详情打开文件时，返回按钮不得误标为「返回文件列表」
    const h3Tree = h.render("MobileReaderOverlay", {
      open: true,
      scopeKey: "thread:p1",
      activeTab: fileTab,
      parentListTab: subTab,
      coordinator: mockCoord,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    const detailBackBtnH3 = h.findAll(h3Tree, n => n.type === "Button" && n.props?.className?.includes("session-tools-back"))[1];
    assert.equal(detailBackBtnH3?.props?.["aria-label"], "返回会话", "H3 文件层父层为 subagent 时返回按钮须为「返回会话」而非「返回文件列表」");

    // 退场期内收到 elvesSubagentsView popstate 须命中 onOverlayReenter 并取消退场
    h.render("MobileReaderOverlay", {
      open: false,
      scopeKey: "thread:p1",
      activeTab: listTab,
      parentListTab: null,
      coordinator: mockCoord,
      exitDurationMs: 500,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    for (const fn of winPopListeners) {
      fn({ state: { elvesSubagentsView: { owner: "o1", depth: 1, parentThreadId: "p1" } } });
    }
    assert.deepEqual(reenterCalls, [true], "165ms 退场期内 popstate 携带 elvesSubagentsView 须触发 onOverlayReenter 裁决");

    // subscribeFlushExit 触发时须递增 flushSignal 透传给 MobileScreen
    assert.equal(typeof flushCb, "function", "MobileReaderOverlay 须订阅 subscribeFlushExit");
    flushCb();
    const afterFlushTree = h.render("MobileReaderOverlay", {
      open: true,
      scopeKey: "thread:p1",
      activeTab: listTab,
      parentListTab: null,
      coordinator: mockCoord,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    const screensAfterFlush = h.findAll(afterFlushTree, n => n.type === "MobileScreen");
    assert.ok((screensAfterFlush[0]?.props?.flushSignal ?? 0) > 0, "subscribeFlushExit 须递增 flushSignal 透传给 MobileScreen");

    // 窄转宽直接卸载 MobileReaderOverlay：必须释放覆盖锁（触发 onOverlayChange(false)）防主会话/菜单永久 inert
    overlayEvents.length = 0;
    h.unmount();
    assert.equal(overlayEvents.includes(false), true, "MobileReaderOverlay 卸载（窄转宽）时必须触发 onOverlayChange(false) 解锁下层主会话与菜单");
  } finally {
    h.unmount();
  }
});

// 覆盖旧逻辑：ref/assets/harness/features/local-files.js:60-64 & session-files.js:2105-2119
test("[LP-0609] 文件预览 Markdown 链接浏览器打开解析 new: 新建项目与侧边/跨项目来源并派发 elves-open-local-file", async () => {
  const readerHelpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts");
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const dispatched = [];
  const fakeWin = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent(ev) {
      dispatched.push(ev);
      return true;
    },
  };
  const h = await createFileDetailViewHarness({ window: fakeWin });
  const baseTab = {
    id: "tab-md-lp0609",
    kind: "file",
    scopeKey: "new:proj-new-1",
    dedupeKey: "file::docs/readme.md",
    title: "readme.md",
    path: "docs/readme.md",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    fileData: { path: "docs/readme.md", root: "D:/repo", text: "[文档](./guide.html)", size: 24 },
    createdAt: 1,
    lastActiveAt: 1,
  };
  try {
    // 1) 新建项目作用域 new:<projectId> 须在 elves-open-local-file 事件中准确携带 projectId
    const newProjTree = h.render("FileDetailView", {
      tab: baseTab,
      isDesktopClient: true,
      onChangeViewMode() {},
      onToggleWrapLines() {},
      onOpenFileLink() {},
      onScrollTopChange() {},
    });
    const mdNewProj = h.find(newProjTree, n => n.type === "MarkdownView");
    mdNewProj.props.onOpenBrowser("./guide.html");
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, "elves-open-local-file");
    assert.deepEqual(dispatched[0].detail, { path: "D:/repo/docs/guide.html", threadId: null, projectId: "proj-new-1" });

    // 2) 侧边会话来源（sourceThreadId）即使传入 onOpenExternalHtml，也不得借用当前主会话，须派发带 sourceThreadId 的 elves-open-local-file
    dispatched.length = 0;
    const externalCalls = [];
    const sideTree = h.render("FileDetailView", {
      tab: { ...baseTab, scopeKey: "thread:main-1", sourceThreadId: "side-9" },
      isDesktopClient: true,
      onChangeViewMode() {},
      onToggleWrapLines() {},
      onOpenFileLink() {},
      onOpenExternalHtml: p => externalCalls.push(p),
      onScrollTopChange() {},
    });
    h.find(sideTree, n => n.type === "MarkdownView").props.onOpenBrowser("./guide.html");
    assert.equal(externalCalls.length, 0, "侧边会话 Markdown 链接不得走无来源的 onOpenExternalHtml 借用主会话");
    assert.deepEqual(dispatched[0]?.detail, { path: "D:/repo/docs/guide.html", threadId: "side-9", projectId: null });

    // 3) 跨项目来源（sourceProjectId）同样派发带 sourceProjectId 的 elves-open-local-file
    dispatched.length = 0;
    const crossProjTree = h.render("FileDetailView", {
      tab: { ...baseTab, scopeKey: "thread:main-1", sourceProjectId: "proj-ext-7" },
      isDesktopClient: true,
      onChangeViewMode() {},
      onToggleWrapLines() {},
      onOpenFileLink() {},
      onOpenExternalHtml: p => externalCalls.push(p),
      onScrollTopChange() {},
    });
    h.find(crossProjTree, n => n.type === "MarkdownView").props.onOpenBrowser("./guide.html");
    assert.equal(externalCalls.length, 0, "跨项目来源 Markdown 链接不得走无来源的 onOpenExternalHtml 借用主会话");
    assert.deepEqual(dispatched[0]?.detail, { path: "D:/repo/docs/guide.html", threadId: null, projectId: "proj-ext-7" });

    // 4) 端到端验证 installLocalFileOpenListener 接收上述事件后按原 projectId 请求 /api/workspace/open-browser
    const listeners = new Map();
    const apiCalls = [];
    const listenerH = await createTsxHarness("../localFileMenuController.tsx", ["installLocalFileOpenListener"], {
      window: {
        addEventListener(type, fn) {
          listeners.set(type, fn);
        },
        removeEventListener(type) {
          listeners.delete(type);
        },
        location: { href: "http://127.0.0.1:45223/" },
      },
      localFileBrowserUrl: p => p,
      openAndroidBrowser: () => Promise.resolve(),
      createDeferredFileMenuController: () => ({}),
      createPortal: n => n,
    });
    const dispose = listenerH.exports.installLocalFileOpenListener({
      isAndroidContainer: () => false,
      getSelectedThreadId: () => "main-1",
      getSelectedProjectId: () => null,
      isCreating: () => false,
      request: async (endpoint, init) => {
        apiCalls.push({ endpoint, body: init?.body });
        return { ok: true };
      },
      onNotice() {},
    });
    listeners.get("elves-open-local-file")({ detail: dispatched[0].detail });
    await new Promise(r => setImmediate(r));
    assert.equal(apiCalls.length, 1);
    assert.equal(apiCalls[0].endpoint, "/api/workspace/open-browser");
    assert.deepEqual(apiCalls[0].body, { projectId: "proj-ext-7", path: "D:/repo/docs/guide.html" });
    dispose();
  } finally {
    h.unmount();
  }
});

// 补齐 LP-0798 收尾：ReaderTabContentDispatcher 透传 records 的 connected/visible 与 MobileReaderOverlay 后台任务 elvesTaskView 双层返回
test("[LP-0798] ReaderTabContentDispatcher 透传 records 的 connected/visible 与移动端 elvesTaskView 退场重进收尾", async () => {
  const stub = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const dispatcherH = await createTsxHarness("ReaderTabContentDispatcher.tsx", ["ReaderTabContentDispatcher"], {
    FilesTreeView: stub("FilesTreeView"),
    ChangesListView: stub("ChangesListView"),
    FileDetailView: stub("FileDetailView"),
    DiffDetailView: stub("DiffDetailView"),
    LauncherTabView: stub("LauncherTabView"),
    SubagentsListView: stub("SubagentsListView"),
    TaskRecordsListView: stub("TaskRecordsListView"),
    TaskDetailView: stub("TaskDetailView"),
    SideCreationStatusView: stub("SideCreationStatusView"),
    SessionSlotView: stub("SessionSlotView"),
    peekWorkspaceProjectSearchCache: () => null,
    searchWorkspaceProjectFiles: () => Promise.resolve([]),
    hasDiffWrapPreference: () => false,
    readDiffWrapPreference: () => false,
    writeDiffWrapPreference: () => {},
  });
  const recordsTab = { id: "tab-rec-1", kind: "records", scopeKey: "thread:t-1", title: "后台任务", path: "" };
  const taskTab = { id: "tab-task-1", kind: "task", taskId: "tk-1", scopeKey: "thread:t-1", title: "任务详情", path: "" };
  try {
    const store = createReaderStore({ storage: null });
    const tree = dispatcherH.render("ReaderTabContentDispatcher", {
      store,
      scopeKey: "thread:t-1",
      tab: recordsTab,
      visible: false,
      connected: false,
      allowHtmlPreview: true,
      hasFilesLoader: false,
      hasChangesLoader: false,
      hasFileLoader: false,
      hasDiffLoader: false,
      hasSubagentsLoader: false,
      hasTaskRecordsLoader: true,
      hasTaskDetailLoader: true,
      onReloadTab() {},
      onOpenFile() {},
      onOpenHtmlPreview() {},
      onOpenDiff() {},
      onOpenSubagent() {},
      onOpenTask() {},
      onLauncherAction() {},
      onToggleDir() {},
      onItemContextMenu() {},
      onItemHoverPrefetch() {},
      onItemHoverCancel() {},
    });
    const recNode = dispatcherH.find(tree, n => n.type === "TaskRecordsListView");
    assert.ok(recNode, "records 标签须渲染 TaskRecordsListView");
    assert.equal(recNode.props.connected, false, "ReaderTabContentDispatcher 须向 TaskRecordsListView 透传 connected");
    assert.equal(recNode.props.visible, false, "ReaderTabContentDispatcher 须向 TaskRecordsListView 透传 visible");
  } finally {
    dispatcherH.unmount();
  }

  // MobileReaderOverlay：records -> task 双层整页与 elvesTaskView 退场期 popstate 重进裁决
  const reenterHits = [];
  const winPops = new Set();
  const mockCoord = {
    onOverlayChange() {},
    onOverlayExitStart() {},
    onOverlayReenter: matcher => {
      reenterHits.push(matcher({ threadId: "t-1", projectId: "" }));
      return "cleared";
    },
    subscribeFlushExit: () => () => {},
  };
  const overlayH = await createMobileOverlayHarness({
    window: {
      addEventListener(type, fn) {
        if (type === "popstate") winPops.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === "popstate") winPops.delete(fn);
      },
    },
  });
  try {
    const tree = overlayH.render("MobileReaderOverlay", {
      open: true,
      scopeKey: "thread:t-1",
      activeTab: taskTab,
      parentListTab: recordsTab,
      coordinator: mockCoord,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    overlayH.flushEffects();
    const backBtns = overlayH.findAll(tree, n => n.type === "Button" && n.props?.className?.includes("session-tools-back"));
    assert.equal(backBtns[1]?.props?.["aria-label"], "返回后台任务列表", "手机端后台任务详情层返回按钮须为「返回后台任务列表」");

    overlayH.render("MobileReaderOverlay", {
      open: false,
      scopeKey: "thread:t-1",
      activeTab: recordsTab,
      parentListTab: null,
      coordinator: mockCoord,
      exitDurationMs: 500,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    for (const fn of winPops) {
      fn({ state: { elvesTaskView: { owner: "o-task", depth: 1, parentThreadId: "t-1" } } });
    }
    assert.deepEqual(reenterHits, [true], "后台任务整页 165ms 退场期内 popstate 携带 elvesTaskView 须命中 onOverlayReenter");
  } finally {
    overlayH.unmount();
  }
});

// LPK-ui-shell-p1-01：LP-0340 / LP-0726 / LP-0830 回归测试（搬运旧用例与分支覆盖）
test("[LP-0340] 后台任务图标仅接受原生明细/摘要、能力失效清除旧详情并停轮询、手机任务详情页头与骨架、inert 锁及跨后端 subagentsEnabled", async t => {
  // 1) 搬运旧用例：ref/scripts/workspace-tabs.test.mjs:2461-2484（后台图标只接受原生任务明细或摘要，空明细撤下旧摘要且不会覆盖未读）
  const { sessionStatusPresentation } = await importWorkspaceModule("assets/harness/session-status.js");
  for (const item of [
    { queuedMessages: [{ id: "queued" }], turns: [{ status: "completed" }] },
    { backgroundTaskItems: [], backgroundTasks: "3 shells" },
    { backgroundTaskItems: [{ id: "done", status: "completed" }] },
    { backgroundTaskItems: [{ id: "ambient", status: "running", ambient: true }] },
    { backgroundTasks: "0 shells" },
  ]) {
    assert.equal(sessionStatusPresentation(item).state, "idle");
  }
  assert.equal(sessionStatusPresentation({ backgroundTasks: "2 shells, 1 monitor" }).label, "后台任务运行中 · 3 项");
  assert.equal(sessionStatusPresentation({ hasUnreadTurn: true, backgroundTasks: "1 shell" }).state, "unread");

  const snapshot = { backgroundTaskItems: [{ id: "task", status: "running" }] };
  const sideStore = createReaderStore({ storage: null });
  sideStore.getState().setActiveSessionScope("thread:main-bg");
  const openedSide = sideStore.getState().openTab(
    {
      kind: "side",
      threadId: "background-side",
      title: "后台侧边",
      sideSessionData: { threadId: "background-side", ...snapshot, hasUnreadTurn: true },
    },
    "thread:main-bg",
  ).tab;
  assert.equal(resolveSideThreadStatusBadge(openedSide.sideSessionData).state, "unread");
  sideStore.getState().updateSideTabState("background-side", { ...snapshot, hasUnreadTurn: false });
  const sideAfterRead = sideStore.getState().sessions["thread:main-bg"].tabs.find(tab => tab.id === openedSide.id);
  assert.equal(resolveSideThreadStatusBadge(sideAfterRead.sideSessionData).state, "background");
  sideStore.getState().updateSideTabState("background-side", { backgroundTaskItems: [] });
  const sideAfterClear = sideStore.getState().sessions["thread:main-bg"].tabs.find(tab => tab.id === openedSide.id);
  assert.equal(resolveSideThreadStatusBadge(sideAfterClear.sideSessionData).state, "idle");

  // 2) 搬运旧用例：ref/scripts/workspace-tabs.test.mjs:2779-2803（后台任务能力失效清除旧记录、名称与详情内容，不再展示停止按钮或轮询）
  const scheduledPolls = [];
  const extH = await createReaderExtHarness({
    scheduleTaskDetailPoll: (delayMs, onTick) => {
      scheduledPolls.push(delayMs);
      if (delayMs === null || !onTick) return () => {};
      return () => {};
    },
  });
  try {
    const runningTask = {
      id: "task-a",
      name: "npm run watch",
      command: "npm run watch",
      status: "running",
      canStop: true,
      token: "tok-1",
      output: "listening on 45223",
      outputKind: "live",
    };
    // 2a) 列表：从有记录切到 supported:false 后清除旧记录并提示「普通命令」
    const recTabOk = {
      id: "t-rec",
      kind: "records",
      scopeKey: "thread:t-1",
      title: "后台任务",
      path: "",
      loadState: "ready",
      taskRecordsData: { threadId: "t-1", supported: true, records: [{ ...runningTask, status: "completed", exitCode: 0 }], loadedAtMs: 1000 },
    };
    const recBefore = extH.render("TaskRecordsListView", { tab: recTabOk, connected: true });
    assert.equal(extH.findAll(recBefore, n => n.type === "button" && String(n.props?.className ?? "").includes("task-record")).length, 1);
    const recAfter = extH.render("TaskRecordsListView", {
      tab: {
        ...recTabOk,
        taskRecordsData: { threadId: "t-1", supported: false, reason: "无法区分后台任务与普通命令", records: [], loadedAtMs: 2000 },
      },
      connected: true,
    });
    assert.equal(extH.findAll(recAfter, n => n.type === "button" && String(n.props?.className ?? "").includes("task-record")).length, 0);
    assert.match(extH.textOf(recAfter), /普通命令/);

    // 2b) 详情：运行中展示名称、正文、停止按钮与 2000ms 轮询；能力失效（supported:false）后清空旧名称与正文、隐藏停止按钮并停止轮询
    const detailTabRunning = {
      id: "t-det",
      kind: "task",
      taskId: "task-a",
      scopeKey: "thread:t-1",
      title: "任务详情",
      path: "",
      loadState: "ready",
      taskDetailData: runningTask,
    };
    let stopClicks = 0;
    const detBefore = extH.render("TaskDetailView", {
      tab: detailTabRunning,
      connected: true,
      onStopTask: () => {
        stopClicks += 1;
      },
      onRefresh: () => {},
    });
    extH.flushEffects();
    assert.ok(extH.textOf(detBefore).includes("listening on 45223"), "运行中详情应显示正文内容");
    assert.ok(
      extH.find(detBefore, n => n.type === "Button" && n.props?.variant === "danger"),
      "运行中详情应显示停止按钮",
    );
    assert.equal(scheduledPolls.at(-1), 2000, "运行中详情应调度 2000ms 轮询");

    scheduledPolls.length = 0;
    const detAfter = extH.render("TaskDetailView", {
      tab: {
        ...detailTabRunning,
        taskDetailData: { ...runningTask, supported: false, reason: "无法区分后台任务与普通命令" },
      },
      connected: true,
      onStopTask: () => {
        stopClicks += 1;
      },
      onRefresh: () => {},
    });
    extH.flushEffects();
    assert.equal(extH.textOf(detAfter).includes("npm run watch"), false, "能力失效后必须清除旧任务名称");
    assert.equal(extH.textOf(detAfter).includes("listening on 45223"), false, "能力失效后必须清除旧详情输出");
    assert.equal(
      extH.find(detAfter, n => n.type === "Button" && n.props?.variant === "danger"),
      null,
      "能力失效后不得再展示停止按钮",
    );
    assert.equal(
      extH.find(detAfter, n => n.type === "pre"),
      null,
      "能力失效后必须隐藏详情内容区",
    );
    assert.match(extH.textOf(detAfter), /普通命令/, "能力失效后须展示不支持原因提示");
    assert.equal(scheduledPolls.at(-1), null, "能力失效后必须停止任务详情轮询（delayMs === null）");
    assert.equal(stopClicks, 0);

    // 3) 搬运旧用例：ref/scripts/workspace-tabs.test.mjs:5235-5306（任务记录与详情首次纯骨架无“正在读取…”，静默刷新亮标题微旋转环）
    const recColdTree = extH.render("TaskRecordsListView", {
      tab: { id: "t-cold", kind: "records", scopeKey: "thread:t-1", title: "后台任务", path: "", loadState: "loading", taskRecordsData: null },
      connected: true,
    });
    assert.equal(extH.findAll(recColdTree, n => String(n.props?.className ?? "").includes("task-record-skeleton")).length, 4);
    assert.equal(extH.textOf(recColdTree).includes("正在读取"), false);
    const recSilentTree = extH.render("TaskRecordsListView", { tab: { ...recTabOk, loadState: "loading" }, connected: true });
    assert.equal(extH.findAll(recSilentTree, n => n.type === "button" && String(n.props?.className ?? "").includes("task-record")).length, 1);
    assert.ok(
      extH.find(recSilentTree, n => n.type === "Spinner"),
      "已有记录静默刷新仅亮标题微旋转环",
    );

    const detColdTree = extH.render("TaskDetailView", {
      tab: {
        id: "t-det-cold",
        kind: "task",
        taskId: "task-a",
        scopeKey: "thread:t-1",
        title: "任务详情",
        path: "",
        loadState: "loading",
        taskDetailData: null,
      },
      connected: true,
    });
    assert.equal(detColdTree.props?.["data-task-detail-skeleton"], "true");
    assert.equal(extH.textOf(detColdTree).includes("正在读取"), false);

    // 已有任务详情刷新时不得在标题右侧展示加载中旋转圆环，也不得退回骨架屏（保留原内容静默更新）
    const detSilentTree = extH.render("TaskDetailView", {
      tab: { ...detailTabRunning, loadState: "loading" },
      connected: true,
      onRefresh: () => {},
    });
    assert.equal(
      extH.find(detSilentTree, n => n.type === "Spinner"),
      null,
      "已有任务详情刷新时不得渲染标题右侧加载中 Spinner",
    );
    assert.notEqual(detSilentTree.props?.["data-task-detail-skeleton"], "true", "已有任务详情刷新时不得退回骨架屏");
    assert.ok(extH.textOf(detSilentTree).includes("npm run watch"), "已有任务详情刷新时须保留标题");
    assert.ok(extH.textOf(detSilentTree).includes("listening on 45223"), "已有任务详情刷新时须保留输出内容");
  } finally {
    extH.unmount();
  }

  // 4) 搬运旧用例：ref/scripts/workspace-tabs.test.mjs:3119-3149（手机任务详情页头固定「任务详情」与「返回」，不带原生长名称，返回播 165ms 退场且不停止任务）
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const overlayEvents = [];
  let mobileBackClicks = 0;
  const mobileH = await createMobileOverlayHarness();
  try {
    const longName = "很长的原生命令".repeat(40);
    const taskTab = {
      id: "m-task",
      kind: "task",
      taskId: "task-a",
      scopeKey: "thread:t-1",
      title: "任务详情",
      path: "",
      taskDetailData: { id: "task-a", name: longName, status: "running" },
    };
    const recTab = { id: "m-rec", kind: "records", scopeKey: "thread:t-1", title: "后台任务", path: "" };
    const mTree = mobileH.render("MobileReaderOverlay", {
      open: true,
      scopeKey: "thread:t-1",
      activeTab: taskTab,
      parentListTab: recTab,
      onOverlayChange: active => overlayEvents.push(active),
      onBack: () => {
        mobileBackClicks += 1;
      },
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    mobileH.flushEffects();
    const headers = mobileH.findAll(mTree, n => n.type === "header" && n.props?.["data-slot"] === "mobile-reader-header");
    assert.equal(mobileH.textOf(headers[0]).includes("后台任务"), true);
    assert.equal(mobileH.textOf(headers[1]).includes("任务详情"), true);
    assert.equal(mobileH.textOf(headers[1]).includes("返回"), true);
    assert.equal(mobileH.textOf(headers[1]).includes(longName), false, "手机任务详情页头不得带原生长名称");
    const backBtns = mobileH.findAll(mTree, n => n.type === "Button" && String(n.props?.className ?? "").includes("session-tools-back"));
    backBtns[1].props.onClick();
    assert.equal(mobileBackClicks, 1);
    assert.deepEqual(overlayEvents, [true]);
    mobileH.render("MobileReaderOverlay", {
      open: false,
      scopeKey: "thread:t-1",
      activeTab: recTab,
      parentListTab: null,
      onOverlayChange: active => overlayEvents.push(active),
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    assert.deepEqual(overlayEvents, [true], "退场 165ms 结束前不得提前通知 onOverlayChange(false)");
    t.mock.timers.tick(165);
    assert.deepEqual(overlayEvents, [true, false], "165ms 退场完成后须通知 onOverlayChange(false)");
  } finally {
    mobileH.unmount();
  }

  // 5) 搬运旧用例：ref/scripts/workspace-tabs.test.mjs:3253-3289（新标签原位替换、记录按会话复用、切会话隔离）
  const tabStore = createReaderStore({ storage: null });
  tabStore.getState().setActiveSessionScope("thread:a");
  const fileTab = tabStore.getState().openTab({ kind: "file", path: "README.md" }, "thread:a").tab;
  tabStore.getState().setTabScrollTop(fileTab.id, 47, "thread:a");
  const l1 = tabStore.getState().openTab({ kind: "launcher" }, "thread:a").tab;
  const l2 = tabStore.getState().openTab({ kind: "launcher" }, "thread:a").tab;
  const recOpened = tabStore.getState().openTab({ kind: "records", replaceTabId: l1.id }, "thread:a").tab;
  assert.equal(tabStore.getState().sessions["thread:a"].tabs[0].id, fileTab.id);
  assert.equal(tabStore.getState().sessions["thread:a"].tabs[1].id, recOpened.id);
  assert.equal(tabStore.getState().sessions["thread:a"].tabs[1].title, "后台任务");
  const recReuse = tabStore.getState().openTab({ kind: "records", replaceTabId: l2.id }, "thread:a").tab;
  assert.equal(recReuse.id, recOpened.id);
  assert.equal(tabStore.getState().sessions["thread:a"].tabs.length, 2);
  assert.equal(tabStore.getState().sessions["thread:a"].tabs[0].scrollTop, 47);
  tabStore.getState().setActiveSessionScope("thread:b");
  assert.equal(tabStore.getState().sessions["thread:b"]?.tabs?.length ?? 0, 0);
  tabStore.getState().setActiveSessionScope("thread:a");
  assert.equal(tabStore.getState().sessions["thread:a"].tabs.length, 2);

  // 6) 搬运旧用例：ref/scripts/workspace-tabs.test.mjs:6685-6754（MobileScreen inert 锁排除 .workspace-reader 并锁 .main-navigation）
  class FakeHtmlElement {
    constructor(cls = "") {
      this.classList = {
        _set: new Set(cls.split(/\s+/).filter(Boolean)),
        contains(name) {
          return this._set.has(name);
        },
      };
      this.inert = false;
      this.children = [];
      this.parentElement = null;
    }
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = this;
        this.children.push(n);
      }
    }
    querySelector(sel) {
      if (sel === ":scope > .main-navigation") return this.children.find(c => c.classList.contains("main-navigation")) ?? null;
      return null;
    }
  }
  const origHTMLElement = globalThis.HTMLElement;
  globalThis.HTMLElement = FakeHtmlElement;
  try {
    const mobileScreenH = await createTsxHarness(
      "../../../../../packages/elves-ui/src/primitives/MobileScreen.tsx",
      ["acquireWorkspaceInertLock", "releaseWorkspaceInertLock"],
      {
        createPortal: n => n,
        MOTION_ENTER_MS: 220,
        MOTION_EXIT_MS: 165,
        MOTION_EXIT_FALLBACK_MS: 205,
        prefersReducedMotion: () => false,
        OverlayLayerProvider: ({ children }) => children,
        useOverlayRegistration: () => {},
        useId: () => "ms-id",
      },
    );
    const shell = new FakeHtmlElement("remote-shell");
    const mainNav = new FakeHtmlElement("main-navigation");
    const ws = new FakeHtmlElement("workspace");
    const conv = new FakeHtmlElement("conversation");
    const reader = new FakeHtmlElement("workspace-reader");
    reader.inert = true;
    ws.append(conv, reader);
    shell.append(mainNav, ws);
    const owner = Symbol("task-screen");
    mobileScreenH.exports.acquireWorkspaceInertLock(ws, owner);
    assert.equal(conv.inert, true);
    assert.equal(mainNav.inert, true, "移动端后台任务整页须锁定同级 .main-navigation");
    reader.inert = false;
    mobileScreenH.exports.releaseWorkspaceInertLock(owner);
    assert.equal(conv.inert, false);
    assert.equal(mainNav.inert, false);
    assert.equal(reader.inert, false, "销毁不得把 .workspace-reader 回写为旧 inert=true");
  } finally {
    globalThis.HTMLElement = origHTMLElement;
  }
});

test("[LP-0726] WorkspaceApp 渲染 relatedHeader 关联会话顶栏返回按钮并捕获异步返回错误弹 toast", async () => {
  // 旧代码来源：ref/assets/harness/features/shell.js:161,166,171,181
  const stub = name => Object.assign(props => ({ type: name, props }), { displayName: name });
  const toasts = [];
  const idleSide = { open: false, isPreparing: false, isTransitioning: false, isEntering: false, isClosing: false, anchorToken: 0 };
  const mockReaderStore = Object.assign(selector => selector({ sessions: {}, activeScopeKey: null, preferredWidth: 480 }), {
    getState: () => ({ sessions: {}, activeScopeKey: null, preferredWidth: 480 }),
    subscribe: () => () => {},
  });
  const wsH = await createTsxHarness("../WorkspaceApp.tsx", ["WorkspaceApp"], {
    useLayoutEffect: () => {},
    GlobalTextContextMenu: stub("GlobalTextContextMenu"),
    SkeletonLine: stub("SkeletonLine"),
    Tooltip: stub("Tooltip"),
    copyText: () => Promise.resolve(true),
    showToast: (message, opts) => toasts.push({ message, opts }),
    DEFAULT_LEFT_PANEL_WIDTH_PX: 272,
    createPanelMotionAnchorOrchestrator: () => ({ capture: () => {}, dispose: () => {} }),
    createPanelPushController: () => ({
      getState: () => ({ left: idleSide, right: idleSide }),
      getSideState: () => idleSide,
      subscribe: () => () => {},
      completeTransition: () => {},
      dispose: () => {},
    }),
    setCoreActiveRoute: () => {},
    resolveContextMenuQuoteAction: () => null,
    ConversationPane: stub("ConversationPane"),
    notifyQuoteAdded: () => {},
    installQuoteOverflowObserver: () => () => {},
    focusWorkspaceReaderToggle: () => {},
    READER_DEFAULT_WIDTH: 480,
    SideSessionMenu: stub("SideSessionMenu"),
    WorkspaceReader: stub("WorkspaceReader"),
    resolveEffectiveReaderWidth: () => 480,
    useReaderStore: mockReaderStore,
    ConnectedHeaderSessionToolsTrigger: stub("WorkspaceSessionToolsTrigger"),
    ConnectedPinnedReaderToggle: stub("ConnectedPinnedReaderToggle"),
    WorkspaceStageMotionSync: stub("WorkspaceStageMotionSync"),
    selectWorkspaceAppMobileReaderOpen: () => false,
    selectSuspendedSubagentsTab: () => false,
    computeWorkspaceStageMotionAttrs: () => ({
      isLeftVisuallyCollapsed: false,
      isLeftEntering: false,
      isLeftClosing: false,
      isRightVisuallyOpen: false,
      isRightEntering: false,
      isRightClosingActive: false,
      dataReaderOpen: "false",
      dataReaderResizing: "false",
      effectiveReaderWidth: 480,
    }),
    ConnectionStateButton: stub("ConnectionStateButton"),
    InstanceBackendIcon: stub("InstanceBackendIcon"),
    MOBILE_NAV_BREAKPOINT_PX: 760,
    useDeviceSurface: () => ({
      hostPlatform: "desktop-web",
      uiSurface: "desktop",
      isDesktopClient: false,
      isAndroidContainer: false,
      isMobileOs: false,
      isNarrowViewport: false,
      isTouchDevice: false,
      useMobileBottomNav: false,
      useSidebarDrawer: false,
      viewportWidth: 1440,
    }),
    MainNavigation: stub("MainNavigation"),
    RelatedSessionHeaderExtras: stub("RelatedSessionHeaderExtras"),
    WorkspaceOpenInControl: stub("WorkspaceOpenInControl"),
    WorkspaceSessionToolsTrigger: stub("WorkspaceSessionToolsTrigger"),
    WorkspaceSidebar: stub("WorkspaceSidebar"),
    getMainNavigationPlan: () => ({ useMobileBottomNav: false, allowedRoutes: ["sessions"] }),
    resolveSafeNavRoute: r => r,
    useShellGlobalInput: () => {},
    DeferredPageHost: stub("DeferredPageHost"),
    loadDeferredModule: () => Promise.resolve({}),
    peekDeferredModule: () => undefined,
    RemoteBackgroundMirrorLayer: stub("RemoteBackgroundMirrorLayer"),
    SettingsStage: stub("SettingsStage"),
    useSettingsStageTransition: () => ({ mounted: false, phase: "closed" }),
  });
  try {
    const baseProps = {
      activeRoute: "sessions",
      navigation: { platform: "web", osPlatform: "windows", isSessionWindow: false },
      sidebar: { items: [] },
      conversation: { pane: { capabilities: { canQuote: true }, threadId: "side-1" }, items: [] },
      sessionTools: { hidden: false },
      relatedHeader: {
        kind: "side",
        onBack: () => Promise.reject(new Error("返回父会话失败")),
      },
    };
    const tree = wsH.render("WorkspaceApp", baseProps);
    const extras = wsH.find(tree, n => n.type === "RelatedSessionHeaderExtras");
    assert.ok(extras, "传入 relatedHeader 时必须渲染 RelatedSessionHeaderExtras");
    const toolsTrigger = wsH.find(tree, n => n.type === "WorkspaceSessionToolsTrigger");
    assert.equal(toolsTrigger.props.state.hidden, true, "关联会话整页须隐藏 #open-session-tools");
    assert.equal(toolsTrigger.props.showEmptyTrigger, false, "关联会话整页须关闭空触发占位");
    await extras.props.state.onBack();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(toasts.length, 1, "点击关联会话返回异步失败须弹出 toast 提示");
    assert.equal(toasts[0].message, "返回父会话失败");
    assert.equal(toasts[0].opts?.variant, "danger");
  } finally {
    wsH.unmount();
  }
});

test("[LP-0830] MobileScreen 标注 data-mobile-fullscreen、WorkspaceApp 全屏阅读器选区右键引用与 TextContextMenu 自定义引用图标", async () => {
  // 旧代码来源：ref/assets/harness/ui/text-context-menu.js:500-511,537-543 & ref/assets/harness/app.js:106
  // 1) MobileScreen 非退出态挂 data-mobile-fullscreen="true"，退出态撤下
  const mobileScreenH = await createTsxHarness("../../../../../packages/elves-ui/src/primitives/MobileScreen.tsx", ["MobileScreen"], {
    createPortal: n => n,
    MOTION_ENTER_MS: 220,
    MOTION_EXIT_MS: 165,
    MOTION_EXIT_FALLBACK_MS: 205,
    prefersReducedMotion: () => true,
    OverlayLayerProvider: ({ children }) => children,
    useOverlayRegistration: () => {},
    useId: () => "ms-lp-0830",
  });
  try {
    const openNode = mobileScreenH.render("MobileScreen", { open: true, portal: false, ariaLabel: "文件预览", children: "内容" });
    assert.equal(openNode.props?.["data-mobile-fullscreen"], "true", "MobileScreen 打开态须声明 data-mobile-fullscreen=true");
  } finally {
    mobileScreenH.unmount();
  }

  // 2) WorkspaceApp.createWorkspaceContextMenuQuoteResolver 扫描 Portal 中的 .session-tools-screen 全屏阅读器选区
  const composerMentionsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  try {
    const queriedSelectors = [];
    const portalScreen = {
      nodeType: 1,
      tagName: "DIV",
      dataset: { mobileFullscreen: "true", quoteFilePath: "src/app.ts", lineNumber: "12" },
      className: "session-tools-screen elves-mobile-screen",
      parentElement: null,
      getAttribute: k => (k === "data-quote-file-path" ? "src/app.ts" : k === "data-mobile-fullscreen" ? "true" : null),
      contains(node) {
        return node === this || node === textNode;
      },
      closest(sel) {
        if (sel.includes("data-quote-file-path") || sel.includes("data-mobile-fullscreen") || sel.includes("data-line-number")) return this;
        return null;
      },
    };
    const textNode = { nodeType: 3, parentElement: portalScreen };
    const fakeRange = {
      collapsed: false,
      commonAncestorContainer: textNode,
      startContainer: textNode,
      endContainer: textNode,
      toString: () => "const ok = true;",
    };
    let removedRanges = 0;
    const mockWin = {
      getSelection: () => ({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => "const ok = true;",
        getRangeAt: () => fakeRange,
        removeAllRanges: () => {
          removedRanges += 1;
        },
      }),
    };
    const mockDoc = {
      querySelectorAll(sel) {
        queriedSelectors.push(sel);
        if (sel.includes(".session-tools-screen")) return [portalScreen];
        return [];
      },
    };
    globalThis.window = mockWin;
    globalThis.document = mockDoc;
    const wsH = await createTsxHarness("../WorkspaceApp.tsx", ["createWorkspaceContextMenuQuoteResolver"], {
      useLayoutEffect: () => {},
      window: mockWin,
      document: mockDoc,
      resolveContextMenuQuoteAction: composerMentionsMod.resolveContextMenuQuoteAction,
      notifyQuoteAdded: () => {},
    });
    const quotedFiles = [];
    const resolver = wsH.exports.createWorkspaceContextMenuQuoteResolver({
      getContainer: () => ({ contains: () => false }),
      isSessionsActive: () => true,
      canQuote: () => true,
      getVisibleItems: () => [],
      getThreadId: () => "t-1",
      onQuoteFileCode: payload => quotedFiles.push(payload),
    });
    const action = resolver();
    assert.ok(
      queriedSelectors.some(s => s.includes(".session-tools-screen")),
      "须扫描 .session-tools-screen Portal 全屏阅读器容器",
    );
    assert.ok(action, "Portal .session-tools-screen 内文件选区右键必须解析出「引用到输入框」动作");
    action.action();
    assert.equal(removedRanges, 1, "执行引用后须清空原选区");
    assert.equal(quotedFiles.length, 1);
    assert.equal(quotedFiles[0].filePath, "src/app.ts");
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }

  // 3) TextContextMenu.installTextContextMenu 透传 getQuoteAction 返回的自定义 icon（对齐 ref/assets/harness/ui/text-context-menu.js:507）
  const ctxUtilsMod = await importWorkspaceModule("packages/elves-ui/src/components/contextMenuUtils.ts");
  const openedMenus = [];
  const ctxListeners = new Map();
  const origWin2 = globalThis.window;
  try {
    const fakeRange = {
      collapsed: false,
      getClientRects: () => [{ left: 0, right: 200, top: 0, bottom: 40, width: 200, height: 40 }],
    };
    const mockWin2 = {
      matchMedia: () => ({ matches: false }),
      getSelection: () => ({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => "引用正文",
        getRangeAt: () => fakeRange,
      }),
    };
    globalThis.window = mockWin2;
    const textMenuH = await createTsxHarness("../../../../../packages/elves-ui/src/components/TextContextMenu.tsx", ["installTextContextMenu"], {
      window: mockWin2,
      createRoot: () => ({ render() {}, unmount() {} }),
      copyImage: async () => true,
      copyRichContent: async () => true,
      copyText: async () => true,
      readClipboardText: async () => ({ ok: true, text: "" }),
      serializeRichSkillSelection: () => null,
      showToast: () => {},
      ContextMenu: () => null,
      COMPACT_CONTEXT_MENU_MIN_WIDTH: ctxUtilsMod.COMPACT_CONTEXT_MENU_MIN_WIDTH,
      platformContextShortcuts: ctxUtilsMod.platformContextShortcuts,
      shouldYieldToNativeTouchMenu: ctxUtilsMod.shouldYieldToNativeTouchMenu,
    });
    const root = {
      addEventListener: (type, fn) => ctxListeners.set(type, fn),
      removeEventListener: type => ctxListeners.delete(type),
    };
    const dispose = textMenuH.exports.installTextContextMenu({
      root,
      isDesktopClient: () => true,
      isAndroidContainer: () => false,
      getQuoteAction: () => ({ label: "引用到输入框", icon: "code", action: () => {} }),
      onOpenMenu: req => openedMenus.push(req),
      onCloseMenu: () => {},
    });
    let prevented = false;
    ctxListeners.get("contextmenu")({
      defaultPrevented: false,
      pointerType: "mouse",
      button: 2,
      clientX: 40,
      clientY: 20,
      target: { nodeType: 1, closest: () => null },
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(openedMenus.length, 1);
    const quoteItem = openedMenus[0].items.find(i => i.id === "quote");
    assert.ok(quoteItem, "右键菜单须包含引用项");
    assert.equal(quoteItem.icon?.props?.name, "code", "TextContextMenu 须采用 getQuoteAction 返回的自定义 icon");
    dispose();
  } finally {
    globalThis.window = origWin2;
  }
});

test("[LP-0797] TaskDetailView 执行信息栏、响应式开始时间、右侧退出码槽位、子标签初始优先级、自动换行图标与停止回执无障碍态", async () => {
  // 旧代码来源：ref/assets/harness/task-views.js:53-60,102-267,297-357
  const h = await createReaderExtHarness();
  try {
    const startedAtMs = Date.UTC(2026, 11, 18, 10, 20, 30);
    // 1) 运行中任务：aria-label="执行信息"、耗时 aria-label/title、响应式开始时间 + "开始"、停止按钮 stop 图标与停止结果待核对无障碍名、初始选中 summary
    const unknownStopTab = {
      id: "tab-task-lp0797",
      kind: "task",
      taskId: "task-1",
      scopeKey: "thread:t-1",
      title: "构建任务",
      path: "",
      loadState: "ready",
      taskDetailData: {
        id: "task-1",
        name: "运行构建",
        status: "running",
        elapsedMs: 12_000,
        startedAtMs,
        output: "",
        summary: "阶段性结果摘要",
        command: "npm run build",
        canStop: false,
        stopRequested: true,
        stopState: "unknown",
        token: "tok-1",
      },
    };
    const tree1 = h.render("TaskDetailView", { tab: unknownStopTab, connected: true, onStopTask: () => {} });
    assert.ok(String(tree1.props?.className ?? "").includes("@container"), "TaskDetailView 根节点须开启 @container 容器查询");
    const factsEl = h.find(tree1, n => n.props?.["aria-label"] === "执行信息");
    assert.ok(factsEl, '执行信息栏须声明 aria-label="执行信息"');
    assert.match(String(factsEl.props?.title ?? ""), /开始/, "执行信息栏 title 须包含完整开始时间与「开始」");
    const durationEl = h.find(factsEl, n => n.props?.["aria-label"] === "耗时");
    assert.ok(durationEl, '耗时节点须声明 aria-label="耗时"');
    assert.match(String(durationEl.props?.title ?? ""), /^耗时 /, "耗时节点 title 须以「耗时 」开头");
    const timeEl = h.find(factsEl, n => n.type === "time");
    assert.ok(timeEl?.props?.dateTime && timeEl?.props?.["aria-label"], "开始时间须使用 <time dateTime aria-label>");
    assert.ok(
      h.find(timeEl, n => String(n.props?.className ?? "").includes("task-detail-date")),
      "须含完整日期响应式片段",
    );
    assert.ok(
      h.find(timeEl, n => String(n.props?.className ?? "").includes("task-detail-short-date")),
      "须含短日期响应式片段",
    );
    assert.ok(h.textOf(factsEl).includes("开始"), "开始时间旁须附「开始」后缀");

    const actionSlot = h.find(tree1, n => String(n.props?.className ?? "").includes("task-detail-action"));
    assert.ok(actionSlot, "须存在右侧固定动作槽 .task-detail-action");
    const stopBtn = h.find(actionSlot, n => n.type === "Button" && n.props?.variant === "danger");
    assert.ok(stopBtn, "已请求/未知停止态下即使 canStop=false 仍须保留状态按钮");
    assert.equal(stopBtn.props?.leadingIcon?.props?.name, "stop", "停止按钮须携带 stop 图标");
    assert.equal(stopBtn.props?.["aria-label"], "停止结果待核对", "未知停止回执态须声明 aria-label=停止结果待核对");
    assert.equal(h.textOf(stopBtn).trim(), "结果待确认", "未知停止回执态可见文案须为「结果待确认」");

    const segmented1 = h.find(tree1, n => n.type === "Segmented");
    assert.equal(segmented1?.props?.value, "summary", "无输出有结果摘要时初始子标签须自动选中 summary");
    const wrapBtn = h.find(tree1, n => n.type === "Button" && n.props?.["aria-label"] === "自动换行");
    assert.ok(wrapBtn, '自动换行按钮须声明 aria-label="自动换行"');
    assert.equal(wrapBtn.props?.title, "自动换行");
    assert.equal(wrapBtn.props?.["aria-pressed"], false, "后台任务详情默认关闭自动换行");
    assert.equal(wrapBtn.props?.variant, "secondary", "自动换行关闭态须使用 secondary 样式");
    assert.equal(wrapBtn.props?.leadingIcon?.props?.name, "wrapText", "自动换行图标须通过 leadingIcon 传入，避免 block SVG 与文字错位换行");
    assert.equal(wrapBtn.props?.leadingIcon?.props?.size, "1em", "自动换行图标尺寸须为 1em 与按钮文字等大");
    assert.equal(h.textOf(wrapBtn).trim(), "换行", "自动换行按钮可见文案须仅保留「换行」");
    assert.equal(
      h.find(wrapBtn, n => n.type === "Icon"),
      null,
      "自动换行图标不得放在 children 内，以免与文字错位换行",
    );
    const preDefault = h.find(tree1, n => n.type === "pre");
    assert.ok(
      String(preDefault?.props?.className ?? "")
        .split(/\s+/)
        .includes("whitespace-pre"),
      "默认不换行时输出区须使用 whitespace-pre",
    );
    assert.equal(String(preDefault?.props?.className ?? "").includes("whitespace-pre-wrap"), false, "默认不换行时输出区不得包含 whitespace-pre-wrap");
    assert.equal(String(preDefault?.props?.className ?? "").includes("break-all"), false, "默认不换行时输出区不得包含 break-all");
    // 点击切换自动换行：开启后变为 accent / aria-pressed=true / whitespace-pre-wrap break-all，再点恢复关闭
    wrapBtn.props.onClick();
    const tree1Wrapped = h.render("TaskDetailView", { tab: unknownStopTab, connected: true, onStopTask: () => {} });
    const wrapBtnOn = h.find(tree1Wrapped, n => n.type === "Button" && n.props?.["aria-label"] === "自动换行");
    assert.equal(wrapBtnOn?.props?.["aria-pressed"], true);
    assert.equal(wrapBtnOn?.props?.variant, "accent");
    const preWrapped = h.find(tree1Wrapped, n => n.type === "pre");
    assert.match(String(preWrapped?.props?.className ?? ""), /\bwhitespace-pre-wrap\b/);
    assert.match(String(preWrapped?.props?.className ?? ""), /\bbreak-all\b/);
    wrapBtnOn.props.onClick();
    const tree1Restored = h.render("TaskDetailView", { tab: unknownStopTab, connected: true, onStopTask: () => {} });
    const wrapBtnOff = h.find(tree1Restored, n => n.type === "Button" && n.props?.["aria-label"] === "自动换行");
    assert.equal(wrapBtnOff?.props?.["aria-pressed"], false);
    assert.equal(wrapBtnOff?.props?.variant, "secondary");
    const copyBtn = h.find(tree1, n => n.type === "Button" && String(n.props?.["aria-label"] ?? "").startsWith("复制"));
    assert.equal(copyBtn?.props?.["aria-label"], "复制结果摘要", "复制按钮须随当前子标签动态更新无障碍名");

    // 2) 终态任务：退出码移入右侧槽位（不混排在左侧执行信息栏），超 6 位隐藏「退出码」文字前缀，代次变化后按 command 自动切签
    const endedTab = {
      ...unknownStopTab,
      taskDetailData: {
        id: "task-1",
        name: "运行构建",
        status: "failed",
        elapsedMs: 15_000,
        startedAtMs,
        exitCode: 137,
        output: "",
        summary: "",
        command: "npm run build",
        token: "tok-2",
      },
    };
    const tree2 = h.render("TaskDetailView", { tab: endedTab, connected: true, onStopTask: () => {} });
    const facts2 = h.find(tree2, n => n.props?.["aria-label"] === "执行信息");
    const actionSlot2 = h.find(tree2, n => String(n.props?.className ?? "").includes("task-detail-action"));
    assert.equal(h.textOf(facts2).includes("退出码"), false, "退出码不得混排在左侧执行信息栏");
    const exitEl = h.find(actionSlot2, n => String(n.props?.className ?? "").includes("task-detail-exit"));
    assert.ok(exitEl, "终态退出码须与停止按钮共用右侧固定槽位 .task-detail-action");
    assert.equal(exitEl.props?.title, "退出码 137");
    assert.equal(exitEl.props?.["aria-label"], "退出码 137");
    assert.ok(
      h.find(exitEl, n => String(n.props?.className ?? "").includes("task-detail-exit-label")),
      "短退出码须显示「退出码」标签",
    );
    assert.equal(h.find(tree2, n => n.type === "Segmented")?.props?.value, "command", "token 变更后无输出无摘要有命令须自动选中 command");

    const longExitTab = {
      ...endedTab,
      taskDetailData: { ...endedTab.taskDetailData, exitCode: 1234567 },
    };
    const tree3 = h.render("TaskDetailView", { tab: longExitTab, connected: true });
    const longExitEl = h.find(tree3, n => String(n.props?.className ?? "").includes("task-detail-exit"));
    assert.equal(longExitEl?.props?.title, "退出码 1234567");
    assert.equal(
      h.find(longExitEl, n => String(n.props?.className ?? "").includes("task-detail-exit-label")),
      null,
      "退出码超过 6 位时须隐藏「退出码」前缀标签",
    );

    // 3) 纯函数 resolveInitialTaskDetailSubTab 优先级核对（output -> summary -> command -> output）
    assert.equal(typeof h.exports.resolveInitialTaskDetailSubTab, "function", "ReaderExtensionViews 须导出 resolveInitialTaskDetailSubTab");
    assert.equal(h.exports.resolveInitialTaskDetailSubTab({ output: "line1", summary: "sum", command: "echo 1" }), "output");
    assert.equal(h.exports.resolveInitialTaskDetailSubTab({ output: "", summary: "构建摘要", command: "npm run build" }), "summary");
    assert.equal(h.exports.resolveInitialTaskDetailSubTab({ output: "", summary: "", command: "npm run build" }), "command");
    assert.equal(h.exports.resolveInitialTaskDetailSubTab({ output: "", summary: "", command: "" }), "output");
  } finally {
    h.unmount();
  }
});

test("[LP-0536] composerViewModel 透传真实 thread.quotaLimited 门禁原因并统一评估发送/引导/排队/编辑/分支能力", async () => {
  // 旧代码来源：ref/assets/harness/features/composer/session-send-controller.js:233-286 (commit 19f0b7025)
  const vmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerViewModel.ts");

  // 1) buildPromptComposerRuntimeView 遇到 threadMeta.quotaLimited=true 须同时给出 blockedBy="quota-limited" 与真实额度受限 sendTitle
  const runtimeView = vmMod.buildPromptComposerRuntimeView(
    {
      paneId: "main",
      backend: "codex",
      capabilities: { readOnly: false, canSend: true, canApprove: true, canUseGoalAndSchedule: true, canManageAttachments: true, canEditMessages: true },
      text: "hello",
      connected: true,
      creating: false,
      confirmedRunning: false,
      models: [],
    },
    {
      selectedThreadId: "t-quota",
      sessionCapabilities: { sessionSendMode: true },
      threadMeta: { id: "t-quota", quotaLimited: true },
    },
  );
  assert.equal(runtimeView.viewModel.blockedBy, "quota-limited");
  assert.match(runtimeView.viewModel.sendTitle, /当前额度受限/, "quotaLimited=true 时 sendTitle 须展示真实额度受限原因");

  // 2) evaluateComposerThreadActionGuards 移除硬编码 quotaLimited: false，统一经 action-guards 评估 send/steer/queue/editLastMessage/forkOrRewind
  assert.equal(typeof vmMod.evaluateComposerThreadActionGuards, "function", "composerViewModel 须导出 evaluateComposerThreadActionGuards");
  const limitedGuards = vmMod.evaluateComposerThreadActionGuards({
    thread: { id: "t-quota", quotaLimited: true, editableMessage: { turnId: "u1" }, capabilities: { queue: true, forkThread: true } },
    threadId: "t-quota",
    backend: "codex",
    connected: true,
    hasThread: true,
    hasDraft: true,
    running: true,
    supportsSteer: true,
    supportsQueue: true,
    supportsEdit: true,
    supportsFork: true,
    hasForkTarget: true,
  });
  assert.equal(limitedGuards.snapshot.quotaLimited, true, "必须透传真实 thread.quotaLimited，不得硬编码 false");
  assert.equal(limitedGuards.send.allowed, false);
  assert.equal(limitedGuards.send.code, "quota_limited");
  assert.equal(limitedGuards.steer.allowed, false);
  assert.equal(limitedGuards.steer.code, "quota_limited");
  assert.equal(limitedGuards.queue.allowed, true, "运行中排队门禁由 canQueueMessage 独立裁决");
  assert.equal(limitedGuards.editLastMessage.allowed, false, "运行中由 canEditLastMessage 拦截编辑末条");
  assert.equal(limitedGuards.forkOrRewind.allowed, false, "运行中由 canForkOrRewind 拦截分支");

  const normalGuards = vmMod.evaluateComposerThreadActionGuards({
    thread: { id: "t-ok", quotaLimited: false, editableMessage: { turnId: "u1" }, capabilities: { queue: true, forkThread: true } },
    threadId: "t-ok",
    backend: "codex",
    connected: true,
    hasThread: true,
    hasDraft: true,
    running: false,
    supportsEdit: true,
    supportsFork: true,
    hasForkTarget: true,
  });
  assert.equal(normalGuards.snapshot.quotaLimited, false);
  assert.equal(normalGuards.send.allowed, true);
  assert.equal(normalGuards.editLastMessage.allowed, true);
  assert.equal(normalGuards.forkOrRewind.allowed, true);
});

test("[LP-0068] 审批无变化去重与侧边隔离、侧边九状态原生执行判断、文档流审批避让队列高度及目标队列缓存隔离", async () => {
  // 搬运旧用例：ref/scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:4929,4989,5214,5222,5254,5411,5431,5459,5923
  const receiptMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
  const changesMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/changesModels.ts");
  const composerRulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const dockH = await createTsxHarness("../conversation/ConversationDockStage.tsx", ["syncApprovalAreaViewportFit"], {
    fitFloatingApprovalArea: composerRulesMod.fitFloatingApprovalArea,
  });

  // 1) 旧用例 4929：setApprovalsAndQuestions 无变化时跳过提交（返回 false），且按 ownerKey 隔离 main 与 side:<threadId>
  const rStore = receiptMod.createReceiptStore({ storage: null });
  let notifyCount = 0;
  const unsub = rStore.subscribe(() => {
    notifyCount += 1;
  });
  try {
    const first = rStore.getState().setApprovalsAndQuestions("main", { approvals: [], questions: [] });
    assert.equal(first, false, "初始空态再次写入相同空审批列表须跳过重绘（返回 false）");
    assert.equal(notifyCount, 0);
    const req = {
      id: "form-1",
      method: "item/tool/requestUserInput",
      kind: "elicitation",
      threadId: "main",
      isAsync: false,
      isElicitation: true,
      mode: "form",
      status: "pending",
      params: { nativeForm: true },
    };
    assert.equal(rStore.getState().setApprovalsAndQuestions("main", { approvals: [], questions: [req] }), true);
    assert.equal(notifyCount, 1);
    assert.equal(rStore.getState().setApprovalsAndQuestions("main", { approvals: [], questions: [req] }), false, "审批内容未变化时不得重复触发订阅通知");
    assert.equal(notifyCount, 1);
    assert.equal(
      rStore.getState().setApprovalsAndQuestions(receiptMod.sideReceiptOwnerKey("side-a"), {
        approvals: [
          {
            id: "side-app",
            method: "item/commandExecution/requestApproval",
            kind: "command",
            threadId: "side-a",
            isElicitation: false,
            status: "pending",
            params: {},
          },
        ],
        questions: [],
      }),
      true,
    );
    assert.equal(rStore.getState().owners.main.questions.length, 1, "侧边面板审批变化不得污染主会话审批区");
    assert.equal(rStore.getState().owners["side:side-a"].approvals.length, 1);
  } finally {
    unsub();
  }

  // 2) 旧用例 4989：同文档侧边九状态与原生执行判断（排除排队占位与等待用户，明确已读覆盖旧 priority，审批优先未读）
  assert.equal(typeof changesMod.isSideThreadNativeRunning, "function", "changesModels 须导出 isSideThreadNativeRunning");
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: { type: "active" } }), true);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: { type: "idle" }, queuedMessages: [{ text: "尚未执行" }] }), false);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: { type: "pending" } }), false);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: { type: "running" } }), true);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: { type: "active", activeFlags: ["waitingOnApproval"] } }), false);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: "active" }), true);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: "active" }, false), false);
  assert.equal(changesMod.isSideThreadNativeRunning({ id: "side-a", status: "active", sideThreadClosed: true }), false);
  assert.equal(
    changesMod.resolveSideThreadStatusBadge({ threadId: "side-a", hasUnreadTurn: false, priority: { attentionState: "unread" } }).state,
    "idle",
    "明确的已读状态优先于尚未更新的 priority",
  );
  assert.equal(changesMod.resolveSideThreadStatusBadge({ threadId: "side-a", hasUnreadTurn: true }).state, "unread");
  assert.equal(
    changesMod.resolveSideThreadStatusBadge({
      threadId: "side-a",
      hasUnreadTurn: true,
      requests: [{ method: "item/commandExecution/requestApproval" }],
    }).state,
    "approval",
  );

  // 3) 旧用例 5214 / 5222 / 5254：文档流 .composer-dock-stage 问答覆盖态忽略队列高度，普通审批动态扣减可见队列高度
  const prevWin = globalThis.window;
  try {
    globalThis.window = { innerHeight: 900, visualViewport: { offsetTop: 0, height: 900 } };
    const makeDockDom = ({ queueHeight, queueHidden = false, qaOverlap }) => {
      const styles = new Map();
      const stageClasses = new Set(["composer-dock-stage", ...(qaOverlap ? ["is-qa-overlap"] : [])]);
      const queueBox = { height: queueHeight };
      const queueEl = { hidden: queueHidden, getBoundingClientRect: () => queueBox };
      const anchorEl = { getBoundingClientRect: () => ({ height: 84 }) };
      const composerArea = { querySelector: sel => (sel === ".composer-anchor" ? anchorEl : null) };
      const stage = {
        classList: { contains: c => stageClasses.has(c), add: c => stageClasses.add(c), remove: c => stageClasses.delete(c) },
        closest: sel => (sel === ".composer-area" ? composerArea : null),
        querySelector: sel => (sel === ".composer-context" ? queueEl : null),
      };
      const root = {
        isConnected: true,
        childElementCount: 1,
        parentElement: stage,
        style: { setProperty: (k, v) => styles.set(k, v), removeProperty: k => styles.delete(k) },
      };
      return { root, stage, queueEl, queueBox, styles };
    };
    const hQa = makeDockDom({ queueHeight: 36, qaOverlap: true });
    dockH.exports.syncApprovalAreaViewportFit(hQa.root, { containerTop: 0 });
    assert.equal(hQa.styles.get("--approval-lift"), "0px");
    assert.equal(hQa.styles.get("--approval-available-height"), "596px");

    const hOrd = makeDockDom({ queueHeight: 60, qaOverlap: false });
    dockH.exports.syncApprovalAreaViewportFit(hOrd.root, { containerTop: 0 });
    assert.equal(hOrd.styles.get("--approval-lift"), "0px");
    assert.equal(hOrd.styles.get("--approval-available-height"), "536px");
    hOrd.queueEl.hidden = true;
    dockH.exports.syncApprovalAreaViewportFit(hOrd.root, { containerTop: 0 });
    assert.equal(hOrd.styles.get("--approval-available-height"), "596px");
    hOrd.queueEl.hidden = false;
    hOrd.queueBox.height = 0;
    dockH.exports.syncApprovalAreaViewportFit(hOrd.root, { containerTop: 0 });
    assert.equal(hOrd.styles.get("--approval-available-height"), "596px");

    const hDyn = makeDockDom({ queueHeight: 36, qaOverlap: false });
    dockH.exports.syncApprovalAreaViewportFit(hDyn.root, { containerTop: 0 });
    assert.equal(hDyn.styles.get("--approval-available-height"), "560px");
    hDyn.queueBox.height = 177;
    dockH.exports.syncApprovalAreaViewportFit(hDyn.root, { containerTop: 0 });
    assert.equal(hDyn.styles.get("--approval-available-height"), "419px");
    hDyn.stage.classList.add("is-qa-overlap");
    dockH.exports.syncApprovalAreaViewportFit(hDyn.root, { containerTop: 0 });
    assert.equal(hDyn.styles.get("--approval-lift"), "0px");
    assert.equal(hDyn.styles.get("--approval-available-height"), "596px");
  } finally {
    globalThis.window = prevWin;
    dockH.unmount();
  }
});

test("[LP-0186/0304/0767/0821/0187/0676/0268/0404/0763/0764/0364/0753/0194] Wave4 G4-A 租约撤销、错误透传、白名单、图标盒与断线联动", async () => {
  const rootAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx")).program;
  const readerFile = parseSourceAst(path.join(READER_DIR, "WorkspaceReader.tsx"));
  const contentAst = parseSourceAst(path.join(READER_DIR, "ReaderContentViews.tsx")).program;

  // 1) LP-0186 / LP-0304 / LP-0767: WorkspaceReader 与 WorkspaceRootApp 透传 onOpenBrowser / onRevealInFolder / resolveAbsolutePath
  assert.ok(
    hasAstNode(readerFile.program, n => n.type === "JSXAttribute" && n.name?.name === "onOpenBrowser" && n.value?.expression?.name === "onOpenBrowser"),
    "WorkspaceReader 须向 ReaderFileContextMenu 透传 onOpenBrowser",
  );
  const openBrowserProp = findAstNodes(rootAst, n => {
    const p = getObjectProp(n, "onOpenBrowser");
    return p?.value?.type === "ConditionalExpression";
  }).map(n => getObjectProp(n, "onOpenBrowser"))[0];
  assert.ok(
    openBrowserProp &&
      hasAstNode(openBrowserProp.value.test, x => x.type === "Identifier" && x.name === "isDesktopClient") &&
      hasAstNode(openBrowserProp.value.test, x => x.type === "Identifier" && x.name === "isAndroidContainer"),
    "WorkspaceRootApp 须仅在桌面端或 Android 容器下向 WorkspaceReader 透传 onOpenBrowser",
  );
  for (const propName of ["onRevealInFolder", "resolveAbsolutePath"]) {
    assert.ok(
      hasAstNode(rootAst, n => {
        const p = getObjectProp(n, propName);
        return p?.value?.type === "ArrowFunctionExpression" || p?.value?.type === "FunctionExpression";
      }),
      `WorkspaceRootApp 须向 WorkspaceReader 透传 ${propName}`,
    );
  }

  // 2) LP-0187 & 2026-12-20: HtmlPreviewView 切换「源码」时须在同一个标签内原地切换并清空 htmlPreviewData 触发撤销预览租约
  const switchFn = findNamedFnOrVar(readerFile.program, "switchHtmlTabToSource");
  assert.ok(
    switchFn &&
      hasAstNode(switchFn, n => {
        const p = getObjectProp(n, "htmlPreviewData");
        return p?.value?.type === "Literal" && p.value.value === null;
      }),
    "WorkspaceReader switchHtmlTabToSource 须清空 htmlPreviewData 触发撤销预览租约",
  );
  assert.ok(
    hasAstNode(
      readerFile.program,
      n => n.type === "JSXAttribute" && n.name?.name === "onSwitchToSource" && n.value?.expression?.name === "switchHtmlTabToSource",
    ),
    "WorkspaceReader 须将 switchHtmlTabToSource 传给桌面 HTML 保活层",
  );

  // 4) LP-0676: loadOpenInTargets 须按 applicationIds 白名单过滤未知目标并去重
  const store676 = createReaderStore({ storage: null });
  const ctrl676 = createReaderController({
    readerStore: store676,
    transport: {
      request: async () => ({
        ok: true,
        root: "E:\\code\\junes\\test",
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "evilUnknownApp", label: "Evil App", available: true },
          { target: "vscode", label: "VS Code Dup", available: true },
        ],
      }),
    },
  });
  const res676 = await ctrl676.loadOpenInTargets({ scopeKey: "thread:t1", threadId: "t1" });
  assert.deepEqual(
    res676.targets.map(t => t.target),
    ["vscode"],
  );

  // 5) LP-0268 / LP-0404 / LP-0763 / LP-0764: createWorkspaceReaderLoaders 失败返回 null 时不得用 requireLoaded 覆盖 readerController 已写入的精确错误与缓存提示
  const projMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const { isControllerHandledLoadResult } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerTypes.ts");
  const fakeReader = {
    loadDirectory: async () => null,
    loadChanges: async () => null,
    loadFile: async () => null,
    loadDiff: async () => null,
  };
  const loaders = projMod.createWorkspaceReaderLoaders(fakeReader);
  const ctxBase = { scopeKey: "thread:t1", tab: { id: "tab-1", path: "a.txt" }, signal: new AbortController().signal, path: "a.txt", section: "unstaged" };
  assert.equal(isControllerHandledLoadResult(await loaders.onLoadFiles(ctxBase)), true);
  assert.equal(isControllerHandledLoadResult(await loaders.onLoadChanges(ctxBase)), true);
  assert.equal(isControllerHandledLoadResult(await loaders.onLoadFile(ctxBase)), true);
  assert.equal(isControllerHandledLoadResult(await loaders.onLoadDiff(ctxBase)), true);

  // 6) LP-0364: UnavailableFileCard 渲染 48x56 图标盒与短格式名
  const dialogH = await createTsxHarness("MediaLightboxDialogs.tsx", ["UnavailableFileCard"]);
  const unavailTree = dialogH.render("UnavailableFileCard", {
    filePath: "report.bin",
    fileData: { path: "report.bin", text: "", format: "BIN", unavailableReason: "不支持预览 BIN 文件" },
  });
  const svgNode = dialogH.find(unavailTree, n => n.type === "svg");
  assert.equal(svgNode?.props?.viewBox, "0 0 48 56");
  const textNode = dialogH.find(unavailTree, n => n.type === "text");
  assert.equal(dialogH.textOf(textNode), "BIN");

  // 7) LP-0753: FileDetailView Markdown 灯箱须透传 returnFocusTo={markdownLightbox.trigger}
  assert.ok(
    hasAstNode(
      contentAst,
      n =>
        n.type === "JSXOpeningElement" &&
        jsxNameOf(n) === "SharedImageLightbox" &&
        getJsxAttr(n, "returnFocusTo")?.value?.expression?.property?.name === "trigger",
    ),
    "FileDetailView SharedImageLightbox 须透传 returnFocusTo 归还焦点",
  );

  // 8) LP-0194: WorkspaceRootApp 须向 WorkspaceReader 透传 sideMenuConnected: transportConnected
  assert.ok(
    hasAstNode(rootAst, n => {
      const p = getObjectProp(n, "sideMenuConnected");
      return p?.value?.type === "Identifier" && p.value.name === "transportConnected";
    }),
    "WorkspaceRootApp 须透传 sideMenuConnected 以在断线时隐藏停止按钮并切换最近输出",
  );
});

test("[LP-0763/0284/0653/0773/0774/0778/0779/0788/0789/0260] Wave4 G4-B 变更差异、标签栏、引用定位与日期选择器边界", async () => {
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const interactionMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerInteractionModels.ts");
  const projMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts");
  const tabBarFile = parseSourceAst(path.join(READER_DIR, "ReaderTabBar.tsx"));
  const diffViewAst = parseSourceAst(path.join(READER_DIR, "DiffDetailView.tsx")).program;
  const dtFile = parseSourceAst(path.join(REPO_ROOT, "packages/elves-ui/src/components/DateTimePicker.tsx"));
  const actAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ActivityGroup.tsx")).program;
  const rootAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx")).program;

  // 1) LP-0763: formatWorkspaceFileRequestError 将裸 HTTP 500 / 409 映射为旧版中文契约文案
  assert.equal(readerCtrlMod.formatWorkspaceFileRequestError(Object.assign(new Error("HTTP 500"), { status: 500 })), "读取失败（HTTP 500）");
  assert.equal(readerCtrlMod.formatWorkspaceFileRequestError(Object.assign(new Error("HTTP 409"), { status: 409 })), "文件缓存已失效，请重新打开");

  // 2) LP-0284: 首次新开临时变更标签遇 409 自动关闭不残留，已确认差异标签遇 409 保留不误关
  const store284 = createReaderStore({ storage: null });
  store284.getState().setActiveSessionScope("thread:t284");
  const ctrl284 = createReaderController({
    readerStore: store284,
    transport: {
      request: async () => {
        throw Object.assign(new Error("当前范围已无差异。"), { status: 409 });
      },
    },
  });
  const tmpOpened = store284.getState().openTab({ kind: "diff", path: "src/new-temp.ts", section: "unstaged" }, "thread:t284");
  await ctrl284.loadDiff({ scopeKey: "thread:t284", threadId: "t284" }, tmpOpened.tab.id, { path: "src/new-temp.ts", section: "unstaged" });
  assert.equal(
    store284.getState().sessions["thread:t284"].tabs.some(t => t.id === tmpOpened.tab.id),
    false,
    "首次新开的临时变更标签遇 409 须自动关闭",
  );

  // 3) LP-0773: projectUserQuotes 保留 section / repository / sourceProjectId；退场期内主会话 popstate 重进放行；跨项目 openChange 丢弃 threadId
  const projected = projMod.projectTurnsToTranscript(
    [
      {
        id: "t-773",
        status: "completed",
        items: [
          {
            id: "u-773",
            type: "userMessage",
            text: "hi",
            quotedReferences: [
              { id: "q1", kind: "diff", path: "packages/sub/src/app.js", section: "staged", repository: "packages/sub/", sourceProjectId: "proj-x" },
            ],
          },
        ],
      },
    ],
    {},
  );
  const userItem = projected.find(it => it?.role === "user");
  const q1 = userItem?.quotes?.[0];
  assert.equal(q1?.section, "staged");
  assert.equal(q1?.repository, "packages/sub/");
  assert.equal(q1?.sourceProjectId, "proj-x");

  const coord = readerCtrlMod.createMobileOverlayCoordinator();
  coord.setBaseContext({ threadId: "t-main" });
  coord.onOverlayChange(true);
  coord.onOverlayExitStart();
  assert.equal(
    coord.onOverlayReenter(base => base.threadId === "t-main"),
    "cleared",
    "主会话退场期内 popstate 重进即使无 mobileOverride 也须返回 cleared",
  );

  // 4) LP-0774: DiffDetailView 绑定内层实际滚动容器而非外层 section
  assert.ok(
    hasAstNode(diffViewAst, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "VirtualizedDiffView" && Boolean(getJsxAttr(n, "onScrollerRef"))),
    "DiffDetailView 须将 VirtualizedDiffView 内层滚动容器接入控制栏收起控制器",
  );

  // 5) LP-0778/0779: WorkspaceRootApp 透传 reader.changesCache 共享同一缓存实例
  assert.ok(
    hasAstNode(rootAst, n => {
      const p = getObjectProp(n, "changesCache");
      return p?.value?.type === "MemberExpression" && p.value.property?.name === "changesCache";
    }),
    "WorkspaceRootApp 须向 WorkspaceReader 透传共享 changesCache",
  );

  // 6) LP-0788: ReaderTabBar 右键菜单 aria-label 为 `<文件名>标签页操作`
  const tabMenuOpening = findAstNodes(tabBarFile.program, n => n.type === "JSXOpeningElement" && jsxNameOf(n) === "ContextMenu")[0];
  const tabMenuAriaExpr = getJsxAttr(tabMenuOpening, "ariaLabel")?.value?.expression;
  assert.ok(
    tabMenuOpening &&
      hasAstNode(
        tabMenuAriaExpr,
        n =>
          n.type === "TemplateLiteral" &&
          (n.quasis ?? []).some(q => (q.value?.cooked ?? q.value?.raw ?? "").includes("标签页操作")) &&
          (n.expressions ?? []).some(expr => getMemberPath(unwrapTsExpr(expr)) === "contextTabLabel"),
      ),
    "ReaderTabBar 右键菜单 ariaLabel 须按目标标签名生成「<标签名>标签页操作」",
  );

  // 7) LP-0789: focusWorkspaceReaderToggle 跳过过渡期临时 pinned 按钮，避免退场后焦点落回 BODY
  const focused = [];
  const fakeDoc = {
    querySelectorAll: () => [
      {
        hidden: false,
        getAttribute: k => (k === "data-slot" ? "workspace-reader-toggle-pinned" : null),
        closest: () => null,
        focus: () => focused.push("pinned"),
      },
      {
        hidden: false,
        getAttribute: () => null,
        closest: () => null,
        focus: () => focused.push("permanent"),
      },
    ],
  };
  interactionMod.focusWorkspaceReaderToggle(fakeDoc);
  assert.deepEqual(focused, ["permanent"]);

  // 8) LP-0653: ActivityGroup 标注 data-activity-item-ids 供折叠命令引用展开定位
  assert.ok(
    hasAstNode(actAst, n => n.type === "JSXAttribute" && n.name?.name === "data-activity-item-ids"),
    "ActivityGroup/CommandGroupBlock 须标注 data-activity-item-ids",
  );

  // 9) LP-0260: DateTimePicker 展开浮层时若存在 preserveInvalidInputRef 且值为空则保留用户原文
  const preserveInvalidInit = findNamedFnOrVar(dtFile.program, "preserveInvalid");
  assert.ok(
    preserveInvalidInit?.type === "LogicalExpression" &&
      preserveInvalidInit.operator === "&&" &&
      astNodeText(dtFile.source, preserveInvalidInit.left) === "preserveInvalidInputRef.current" &&
      astNodeText(dtFile.source, preserveInvalidInit.right) === "currentValueMs === null",
    "DateTimePicker 打开浮层须以 preserveInvalidInputRef && currentValueMs === null 保留非法原文",
  );
  const syncedTextInit = findNamedFnOrVar(dtFile.program, "syncedInputText");
  assert.ok(
    syncedTextInit?.type === "ConditionalExpression" &&
      hasAstNode(syncedTextInit.test, n => n.type === "Identifier" && n.name === "preserveInvalid") &&
      syncedTextInit.consequent?.name === "inputText",
    "DateTimePicker syncedInputText 须在 preserveInvalid 为真时保留 inputText",
  );

  // 10) LP-0778 补强: 非 2xx 非 JSON 响应映射为「无法读取服务响应（HTTP 502）」
  assert.equal(
    readerCtrlMod.formatChangesRequestError(Object.assign(new Error("HTTP 502"), { status: 502, details: { nonJsonResponse: true } })),
    "无法读取服务响应（HTTP 502）",
  );
});

test("[LP-0021/0024/0027/0029/0135/0339/0340/0682/0683/0794/0800] Wave4 G4-C 侧边会话、子代理与手机端阅读器导航层级", async () => {
  const convMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/conversationController.ts");
  const relMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/relatedOperationController.ts");
  const readerCtrlMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const sideMenuAst = parseSourceAst(path.join(READER_DIR, "SideSessionMenu.tsx")).program;
  const runtimeAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/useWorkspaceRuntime.ts")).program;
  const rootAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx")).program;
  const sideViewAst = parseSourceAst(path.join(READER_DIR, "SideSessionView.tsx")).program;
  const sideBindingsAst = parseSourceAst(path.join(READER_DIR, "useSideSessionBindings.ts")).program;
  const sidebarCtrlAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/sidebarController.ts")).program;
  const mobileScreenAst = parseSourceAst(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/MobileScreen.tsx")).program;
  const overlayAst = parseSourceAst(path.join(READER_DIR, "MobileReaderOverlay.tsx")).program;

  // 1) LP-0021: SideSessionMenu 后台任务轮询返回同任务签名新数组时不得重置 sampledAtMs
  assert.ok(
    hasAstNode(sideMenuAst, n => n.type === "Identifier" && n.name === "runningSig") &&
      hasAstNode(
        sideMenuAst,
        n =>
          n.type === "IfStatement" &&
          n.test?.name === "bgBasisChanged" &&
          hasAstNode(n.consequent, c => c.type === "MemberExpression" && c.property?.name === "sampledAtMs"),
      ),
    "SideSessionMenu 须仅在 bgBasisChanged（含运行任务签名变化）时重置 sampledAtMs",
  );

  // 2) LP-0024: 可见跟底侧边会话完成时强制提交 markRead（force: true）
  assert.ok(
    hasAstNode(runtimeAst, n => {
      if (n.type !== "CallExpression" || n.callee?.property?.name !== "reportRead") return false;
      const forceProp = getObjectProp(n.arguments[0], "force");
      return forceProp?.value?.type === "Literal" && forceProp.value.value === true;
    }),
    "useWorkspaceRuntime onMarkVisibleThreadRead 须传 force: true",
  );

  // 3) LP-0027: WorkspaceRootApp 透传 threadMissingChecking 阻断缺失会话后台预热 Skills
  assert.ok(
    hasAstNode(rootAst, n => Boolean(getObjectProp(n, "threadMissingChecking"))),
    "WorkspaceRootApp 须向 useWorkspaceRootAux 透传 threadMissingChecking",
  );

  // 4) LP-0029: relatedOperationController 2s 轮询 pending 创建完成时若等待标签存在须允许 allowSelection 原位替换
  let openedPayload = null;
  let scheduledFn = null;
  const relCtrl = relMod.createRelatedOperationController({
    randomId: () => "req-0029",
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    isEnabled: () => true,
    isConnected: () => true,
    isReadOnly: () => false,
    getScope: () => "scope-29",
    getMainSession: () => ({ selectedId: "m-29", threadId: "m-29", selectionToken: 1 }),
    getRelatedSessionView: () => null,
    getRelatedView: () => null,
    confirmAction: async () => true,
    mutate: async () => {
      throw Object.assign(new Error("pending"), { operationState: "pending", outcomeUnknown: true });
    },
    fetchReceipt: async () => ({
      state: "completed",
      result: { ok: true, status: "created", parentThreadId: "m-29", threadId: "s-29", thread: { id: "s-29", title: "新建侧边B", ephemeral: true } },
    }),
    isSideCreationShowingRecord: () => true,
    isSideCreationVisible: () => false,
    onOpenSideThread: payload => {
      openedPayload = payload;
    },
    scheduleTimer: fn => {
      scheduledFn = fn;
      return 1;
    },
    clearTimer: () => {},
  });
  await relCtrl.runRelatedOperation("createSideThread");
  assert.equal(typeof scheduledFn, "function");
  await scheduledFn();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(openedPayload?.threadId, "s-29", "隐藏面板等待创建完成须静默替换标签");
  assert.equal(openedPayload?.revealSidePanel, false, "隐藏面板等待创建完成不得自动强弹面板");

  // 5) LP-0135: SideSessionView 经 useSideSessionBindings 接入父会话身份本地文件右键菜单
  assert.ok(
    hasAstNode(sideBindingsAst, n => n.type === "CallExpression" && n.callee?.name === "useSideLocalFileMenu") ||
      hasAstNode(sideViewAst, n => n.type === "CallExpression" && n.callee?.name === "useSideLocalFileMenu"),
    "SideSessionView/useSideSessionBindings 须接入父会话身份本地文件右键菜单",
  );

  // 6) LP-0339: 冷却期 inProgress 短快照合并不得截断本地更长的流式内容
  const merged339 = convMod.mergeHistoryItemsWithLive(
    { id: "t339", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "初始正文-流式更长内容ABC" }] },
    { id: "t339", status: "inProgress", items: [{ id: "a1", type: "agentMessage", status: "inProgress", text: "初始" }] },
    new Set(),
    {},
  );
  assert.equal(merged339.items[0].text, "初始正文-流式更长内容ABC", "inProgress 短快照不得截断本地流式正文");

  // 7) LP-0340 / LP-0800: 空明细 [] 清空旧 backgroundTasks 摘要；MobileScreen inert 覆盖 [data-slot="main-navigation"]；详情退回列表归还焦点
  assert.ok(
    hasAstNode(sidebarCtrlAst, n => {
      if (n.type !== "ConditionalExpression" && n.type !== "IfStatement") return false;
      const cond = n.test;
      if (cond?.type !== "BinaryExpression" || cond.operator !== "===" || cond.right?.value !== 0) return false;
      if (cond.left?.type !== "MemberExpression" || cond.left.property?.name !== "length") return false;
      return hasAstNode(n, inner => {
        const p = getObjectProp(inner, "backgroundTasks");
        return p?.value?.type === "Identifier" && p.value.name === "undefined";
      });
    }),
    "applyThreadBackgroundTasks 空明细须清空旧 backgroundTasks 摘要",
  );
  assert.ok(
    collectStaticStrings(mobileScreenAst).some(s => s.includes('[data-slot="main-navigation"]')),
    'MobileScreen inert 锁须匹配 [data-slot="main-navigation"]',
  );
  assert.ok(
    hasAstNode(overlayAst, n => n.type === "Identifier" && n.name === "listBackButtonRef"),
    "MobileReaderOverlay 详情层退回列表层须归还焦点到列表返回按钮",
  );

  // 8) LP-0682: relatedThreads 缺失 threadId 须提示「关联会话返回内容无效」
  const store682 = createReaderStore({ storage: null });
  store682.getState().setActiveSessionScope("thread:t682");
  const notices682 = [];
  const ctrl682 = createReaderController({
    readerStore: store682,
    onNotice: msg => notices682.push(msg),
    transport: {
      request: async () => ({ ok: true, subagents: [], sideThreads: [] }),
    },
  });
  await ctrl682.refreshRelatedSnapshot("t682", { scopeKey: "thread:t682" });
  assert.ok(
    notices682.some(m => m.includes("关联会话返回内容无效")),
    `缺失 threadId 须提示无效：${JSON.stringify(notices682)}`,
  );

  // 9) LP-0683: 关闭等待标签须从 sideCreationHandlesRef 移除并刷新关联操作横幅状态
  const closeCreationFn = findNamedFnOrVar(rootAst, "handleSideCreationTabClose");
  assert.ok(
    closeCreationFn &&
      hasAstNode(
        closeCreationFn,
        n =>
          n.type === "CallExpression" &&
          n.callee?.property?.name === "delete" &&
          n.callee.object?.property?.name === "current" &&
          n.callee.object.object?.name === "sideCreationHandlesRef",
      ),
    "关闭等待标签须从 sideCreationHandlesRef 删除句柄以放行主会话横幅",
  );

  // 10) LP-0794: 离线态有缓存/无缓存均产出精确文案
  const offCached = readerCtrlMod.resolveSubagentsViewState({
    tab: {
      id: "t1",
      kind: "subagents",
      title: "子智能体",
      scopeKey: "thread:t794",
      loadState: "ready",
      subagentsData: { threadId: "t794", subagents: [{ id: "s1", name: "a", status: "active" }], completedSubagents: [], completedSubagentCount: 0 },
    },
    connected: false,
    visible: true,
    sortedActiveItems: [{ id: "s1", name: "a", status: "active" }],
    sortedCompletedItems: [],
    liveNowMs: 1000,
    frozenNowRef: { current: null },
    hadSnapshotRef: { current: true },
  });
  assert.ok(offCached.statusNotes.some(n => n.includes("连接已断开，当前显示上次记录")));
});

test("[LP-0150] 切主会话 B 时立即中止主会话 A 在途 relatedThreads 请求，切回 A 重新发起拉取", async () => {
  const store150 = createReaderStore({ storage: null });
  const calls = [];
  const ctrl150 = createReaderController({
    readerStore: store150,
    transport: {
      request: (_path, opts) => {
        const tid = opts?.body?.threadId;
        const entry = { tid, aborted: false };
        calls.push(entry);
        return new Promise((resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => {
            entry.aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
          if (tid === "t-b") resolve({ ok: true, threadId: "t-b", subagents: [], sideThreads: [], subagentsComplete: true, sideThreadsComplete: true });
        });
      },
    },
  });
  const pA1 = ctrl150.refreshRelatedSnapshot("t-a", { scopeKey: "thread:t-a" });
  await ctrl150.refreshRelatedSnapshot("t-b", { scopeKey: "thread:t-b" });
  await pA1.catch(() => null);
  assert.equal(calls[0].aborted, true, "LP-0150：切到主会话 B 必须立即中止主会话 A 的在途 relatedThreads");
  const pA2 = ctrl150.refreshRelatedSnapshot("t-a", { scopeKey: "thread:t-a" });
  assert.equal(calls.filter(c => c.tid === "t-a").length, 2, "LP-0150：切回主会话 A 必须重新发起 relatedThreads");
  ctrl150.dispose();
  await pA2.catch(() => null);
});

test("[LP-0726] 手机端关联会话返回父主会话失败时向上抛错并保留关联视图供顶栏弹出错误 Toast", () => {
  const rootAst = parseSourceAst(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx")).program;
  const returnFn = findNamedFnOrVar(rootAst, "handleReturnToParentSession");
  assert.ok(returnFn, "WorkspaceRootApp 须定义 handleReturnToParentSession");
  const switchCalls = findAstNodes(returnFn, n => n.type === "CallExpression" && n.callee?.name === "switchSessionView");
  assert.ok(switchCalls.length > 0, "handleReturnToParentSession 须调用 switchSessionView");
  assert.ok(
    switchCalls.every(call => {
      const prop = getObjectProp(call.arguments[0], "throwOnLoadError");
      return prop?.value?.type === "Literal" && prop.value.value === true;
    }),
    "LP-0726：返回父主会话所有 switchSessionView 分支均须启用 throwOnLoadError: true 向 WorkspaceApp 抛错弹 Toast",
  );
  const guardedFn = findNamedFnOrVar(rootAst, "runGuardedSessionSwitch");
  assert.ok(
    guardedFn &&
      hasAstNode(
        guardedFn,
        n =>
          n.type === "IfStatement" &&
          n.test?.type === "BinaryExpression" &&
          n.test.operator === "===" &&
          n.test.left?.property?.name === "throwOnLoadError" &&
          n.test.right?.value === true &&
          hasAstNode(n.consequent, c => c.type === "ThrowStatement"),
      ),
    "LP-0726：runGuardedSessionSwitch 开启 throwOnLoadError 时须重新抛错",
  );
});

test("[LP-0772] 展开已有侧边会话聚焦宿主自身 contenteditable 且空面板打开 launcher 后聚焦常驻显隐开关而非临时 pinned 按钮", async () => {
  const appSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"), "utf8");
  assert.equal(
    appSrc.includes('\'[data-role="prosemirror-host"][contenteditable="true"]\''),
    true,
    "LP-0772：focusActiveSideTabComposer 须匹配宿主自身 contenteditable=true",
  );
  assert.match(appSrc, /const scheduleToggleFocus\s*=\s*\(\)/, "LP-0772：空面板打开 launcher 后须经下一帧补聚焦开关按钮");
  const { focusWorkspaceReaderToggle } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerInteractionModels.ts");
  let focused = "";
  const makeBtn = (id, { pinned = false, inReader = false, hidden = false } = {}) => ({
    hidden,
    closest: sel => (sel === ".workspace-reader" ? (inReader ? {} : null) : null),
    getAttribute: name => (name === "data-slot" && pinned ? "workspace-reader-toggle-pinned" : null),
    focus: () => {
      focused = id;
    },
  });
  const ok = focusWorkspaceReaderToggle({
    querySelectorAll: () => [
      makeBtn("outside-hidden", { hidden: true }),
      makeBtn("outside-pinned", { pinned: true }),
      makeBtn("reader-permanent", { inReader: true }),
    ],
  });
  assert.equal(ok, true);
  assert.equal(focused, "reader-permanent", "LP-0772：空面板打开过渡期须优先聚焦面板内常驻开关，严禁聚焦即将卸载的 pinned 按钮");
});

test("[LP-0781] Diff 有缓存遇 500 保留缓存并标「正在显示上次缓存：」，遇任意 409 冲突均 350ms 自动刷新变更列表", async () => {
  const store781 = createReaderStore({ storage: null });
  let phase = "ok";
  let listCalls = 0;
  const ctrl781 = createReaderController({
    readerStore: store781,
    changesConflictRefreshDelayMs: 5,
    transport: {
      request: async apiPath => {
        if (apiPath === "/api/workspace/changes") {
          listCalls += 1;
          return { ok: true, root: "E:\\code\\junes\\test", files: [{ path: "a.txt", section: "unstaged", status: "M" }] };
        }
        if (phase === "ok") return { ok: true, root: "E:\\code\\junes\\test", path: "a.txt", section: "unstaged", kind: "text", revision: "r1", diff: "+x" };
        if (phase === "500") throw Object.assign(new Error("boom500"), { status: 500 });
        throw Object.assign(new Error("自定义冲突提示"), { status: 409 });
      },
    },
  });
  store781.getState().openTab({ kind: "changes", title: "变更" }, "thread:t781");
  const opened = store781.getState().openTab({ kind: "diff", title: "a.txt", path: "a.txt", diffSection: "unstaged" }, "thread:t781");
  const tabId = typeof opened === "string" ? opened : opened.tab.id;
  await ctrl781.loadDiff({ scopeKey: "thread:t781", threadId: "t781" }, tabId, { path: "a.txt", section: "unstaged" });
  phase = "500";
  await ctrl781.loadDiff({ scopeKey: "thread:t781", threadId: "t781" }, tabId, { path: "a.txt", section: "unstaged" }, { fresh: true });
  const after500 = store781.getState().sessions["thread:t781"].tabs.find(t => t.id === tabId);
  assert.match(after500.errorMessage || "", /正在显示上次缓存：/);
  assert.ok(after500.diffData, "500 时须保留旧 diffData");
  phase = "409";
  await ctrl781.loadDiff({ scopeKey: "thread:t781", threadId: "t781" }, tabId, { path: "a.txt", section: "unstaged" }, { fresh: true });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(listCalls >= 1, "LP-0781：409 冲突后须自动刷新变更列表");
  ctrl781.dispose();
});

test("文件页、变更页及默认 SearchInput 均关闭未聚焦悬停高亮", async () => {
  const controllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
  const helpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts");
  const changesModelsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/changesModels.ts");
  const fileIconStub = Object.assign(props => ({ type: "FileIcon", props }), { displayName: "FileIcon" });
  const listPartsHarness = await createTsxHarness(
    "ReaderListViewsParts.tsx",
    [
      "ChangesListEmptyOrErrorState",
      "ChangesRepoGroupSection",
      "ChangesSectionItemButton",
      "FilesSearchIgnoredToggle",
      "FilesTreeCacheErrorBanner",
      "FilesTreeEmptyOrErrorState",
      "FilesTreeHtmlQuickActions",
      "useFilesTreeSearchController",
      "useRestoredScrollTop",
      "useWorkspaceRowGesture",
    ],
    { ...readerStoreMod, ...helpersMod, ...controllerMod, FileIcon: fileIconStub },
  );
  const harness = await createTsxHarness("ReaderListViews.tsx", ["FilesTreeView", "ChangesListView"], {
    ...readerStoreMod,
    ...helpersMod,
    ...controllerMod,
    ...changesModelsMod,
    ...listPartsHarness.exports,
    ...createReaderListStubGlobals(fileIconStub),
  });

  const baseTab = {
    id: "tab-hover-check",
    scopeKey: "thread:hover-check",
    dedupeKey: "files::thread:hover-check",
    title: "文件",
    path: "",
    scrollTop: 0,
    viewMode: "preview",
    wrapLines: false,
    filterQuery: "",
    expandedDirs: [],
    loadState: "ready",
    errorMessage: null,
    createdAt: 1,
    lastActiveAt: 1,
  };

  const filesTree = harness.render("FilesTreeView", {
    tab: {
      ...baseTab,
      kind: "files",
      filesData: [{ path: "README.md", name: "README.md", isDirectory: false, kind: "file", size: 64 }],
      filesMeta: { root: "D:/repo", path: "" },
    },
    onFilterChange() {},
    onToggleDir() {},
    onOpenFile() {},
    onOpenHtmlPreview() {},
    onScrollTopChange() {},
  });
  const filesSearch = harness.find(filesTree, n => n.type === "SearchInput");
  assert.ok(filesSearch, "文件页须渲染 SearchInput");
  assert.equal(filesSearch.props.hoverHighlight, false, "文件页搜索框须传入 hoverHighlight={false}");

  const changesTree = harness.render("ChangesListView", {
    tab: {
      ...baseTab,
      id: "tab-changes-hover-check",
      kind: "changes",
      dedupeKey: "changes::thread:hover-check",
      title: "变更",
      changesData: [{ path: "src/index.ts", section: "unstaged", status: "M" }],
      changesMeta: { root: "D:/repo" },
    },
    onFilterChange() {},
    onOpenDiff() {},
    onScrollTopChange() {},
  });
  const changesSearch = harness.find(changesTree, n => n.type === "SearchInput");
  assert.ok(changesSearch, "变更页须渲染 SearchInput");
  assert.equal(changesSearch.props.hoverHighlight, false, "变更页搜索框须传入 hoverHighlight={false}");

  const { createElement, useRef, useState } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { cva } = await import("class-variance-authority");
  const { clsx } = await import("clsx");
  const { twMerge } = await import("tailwind-merge");
  const inputPath = path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Input.tsx");
  const inputCode = await compileTsxBodyCached(inputPath, { pragma: "createElement", pragmaFrag: "Fragment" });
  const { SearchInput } = new Function("createElement", "Fragment", "useRef", "useState", "cva", "cn", `${inputCode}\nreturn { SearchInput };`)(
    createElement,
    Symbol.for("react.fragment"),
    useRef,
    useState,
    cva,
    (...args) => twMerge(clsx(args)),
  );
  const defaultHtml = renderToStaticMarkup(createElement(SearchInput, { "aria-label": "默认搜索" }));
  assert.doesNotMatch(defaultHtml, /hover:not-focus-within:bg-composer-hover/, "用户要求（2026-12-21）SearchInput 不得输出悬停高亮类名");
  const flatHtml = renderToStaticMarkup(createElement(SearchInput, { "aria-label": "文件搜索", hoverHighlight: false, className: "bg-side" }));
  assert.doesNotMatch(flatHtml, /hover:not-focus-within:bg-composer-hover/, "hoverHighlight={false} 时不得输出悬停高亮类名");
  assert.match(flatHtml, /\bbg-side\b/, "hoverHighlight={false} 时须保留传入的常态 bg-side");
});

test("手机端阅读器返回路径严格记忆真实打开来源：会话直达覆盖残留旧列表与复用文件、列表进入回对应列表、防环及父标签失效回会话", async () => {
  const hooksH = await createReaderHooksHarness(["resolveMobileReaderStack", "resolveMobileReaderBackTargetTab"]);
  const { resolveMobileReaderStack } = hooksH.exports;
  const scopeKey = "thread:mobile-origin";
  const store = readerStoreMod.createReaderStore();
  store.getState().setActiveSessionScope(scopeKey);

  // 1) 从文件页打开 fileA，再收起阅读器返回会话（残留 files 与 fileA 标签）
  const filesTab = store.getState().openTab({ kind: "files", title: "打开文件", mobileParentTabId: null }, scopeKey).tab;
  const fileFromList = store.getState().openTab({ kind: "file", path: "src/a.ts", mobileParentTabId: filesTab.id }, scopeKey).tab;
  assert.equal(fileFromList.mobileParentTabId, filesTab.id, "从文件页打开文件须记住文件页标签 ID");
  assert.deepEqual(
    resolveMobileReaderStack(true, fileFromList, store.getState().sessions[scopeKey].tabs).map(t => t.id),
    [filesTab.id, fileFromList.id],
    "从文件页进入的文件须形成 [files, file] 返回栈",
  );
  store.getState().setPanelOpen(false, scopeKey);

  // 2) 残留旧 files 标签时，从会话直达新文件 fileNew（显式 null）须仅 1 层直接返回会话页
  const fileDirectNew = store.getState().openTab({ kind: "file", path: "src/new.ts", mobileParentTabId: null }, scopeKey).tab;
  assert.equal(fileDirectNew.mobileParentTabId, null, "从会话直达新文件须记录 mobileParentTabId = null");
  assert.equal(readerStoreMod.resolveMobileReaderParentTab(true, fileDirectNew, store.getState().sessions[scopeKey].tabs), null);
  assert.deepEqual(
    resolveMobileReaderStack(true, fileDirectNew, store.getState().sessions[scopeKey].tabs).map(t => t.id),
    [fileDirectNew.id],
  );
  store.getState().setPanelOpen(false, scopeKey);

  // 3) 复用此前从文件页打开的同一 fileA，但本次从会话直达（mobileParentTabId: null）须覆盖为返回会话
  const fileDirectReused = store.getState().openTab({ kind: "file", path: "src/a.ts", mobileParentTabId: null }, scopeKey).tab;
  assert.equal(fileDirectReused.id, fileFromList.id, "同路径文件应复用原标签");
  assert.equal(fileDirectReused.mobileParentTabId, null, "会话直达复用旧文件标签须覆盖来源为 null");
  assert.deepEqual(
    resolveMobileReaderStack(true, fileDirectReused, store.getState().sessions[scopeKey].tabs).map(t => t.id),
    [fileDirectReused.id],
  );
  store.getState().setPanelOpen(false, scopeKey);

  // 4) 再次从文件页打开 fileA（不传 mobileParentTabId 时先激活 filesTab 再打开）须自动推导并恢复回文件页
  store.getState().selectTab(filesTab.id, scopeKey);
  store.getState().setPanelOpen(true, scopeKey);
  const fileReopenedFromFiles = store.getState().openTab({ kind: "file", path: "src/a.ts" }, scopeKey).tab;
  assert.equal(fileReopenedFromFiles.mobileParentTabId, filesTab.id, "在文件页展开态打开文件须自动推导父标签为 filesTab");
  assert.deepEqual(
    resolveMobileReaderStack(true, fileReopenedFromFiles, store.getState().sessions[scopeKey].tabs).map(t => t.id),
    [filesTab.id, fileReopenedFromFiles.id],
  );

  // 5) 在变更页展开态进入 diff / 右键打开文件须回溯变更页，且 MobileReaderOverlay 文案准确为「返回变更列表」
  store.getState().setPanelOpen(false, scopeKey);
  const changesTab = store.getState().openTab({ kind: "changes", title: "变更", mobileParentTabId: null }, scopeKey).tab;
  const diffFromChanges = store.getState().openTab({ kind: "diff", path: "src/a.ts", section: "unstaged", mobileParentTabId: changesTab.id }, scopeKey).tab;
  const fileFromChanges = store.getState().openTab({ kind: "file", path: "src/from-changes.ts", mobileParentTabId: changesTab.id }, scopeKey).tab;
  assert.equal(readerStoreMod.resolveMobileReaderParentTab(true, diffFromChanges, store.getState().sessions[scopeKey].tabs)?.id, changesTab.id);
  assert.equal(readerStoreMod.resolveMobileReaderParentTab(true, fileFromChanges, store.getState().sessions[scopeKey].tabs)?.id, changesTab.id);

  const overlayH = await createMobileOverlayHarness();
  try {
    const fileFromChangesTree = overlayH.render("MobileReaderOverlay", {
      open: true,
      scopeKey,
      activeTab: fileFromChanges,
      parentListTab: changesTab,
      onBack: () => {},
      renderTab: () => null,
      renderHtmlPreview: () => null,
    });
    const detailBackBtn = overlayH.findAll(fileFromChangesTree, n => n.type === "Button" && n.props?.className?.includes("session-tools-back"))[1];
    assert.equal(detailBackBtn?.props?.["aria-label"], "返回变更列表", "从变更页右键打开文件时返回按钮须标为「返回变更列表」");
  } finally {
    overlayH.unmount();
  }

  // 6) fileA -> fileB -> fileA 复用防环保护，不形成死环
  store.getState().setPanelOpen(false, scopeKey);
  const cycleA = store.getState().openTab({ kind: "file", path: "src/cycle-a.ts", mobileParentTabId: null }, scopeKey).tab;
  const cycleB = store.getState().openTab({ kind: "file", path: "src/cycle-b.ts", mobileParentTabId: cycleA.id }, scopeKey).tab;
  const cycleAReused = store.getState().openTab({ kind: "file", path: "src/cycle-a.ts", mobileParentTabId: cycleB.id }, scopeKey).tab;
  assert.equal(cycleAReused.mobileParentTabId, null, "cycleA 被 cycleB 反向跳回复用时须保留原来源，避免形成环");
  assert.deepEqual(
    resolveMobileReaderStack(true, cycleAReused, store.getState().sessions[scopeKey].tabs).map(t => t.id),
    [cycleA.id],
  );

  // 7) 父标签已关闭时须退回会话页（null），不得误跳至其他残留列表标签
  const subagentsTab = store.getState().openTab({ kind: "subagents", title: "子智能体", mobileParentTabId: null }, scopeKey).tab;
  const subTab = store.getState().openTab({ kind: "subagent", threadId: "sub-origin-1", mobileParentTabId: subagentsTab.id }, scopeKey).tab;
  const fileUnderSub = store.getState().openTab({ kind: "file", path: "src/under-sub.ts", mobileParentTabId: subTab.id }, scopeKey).tab;
  assert.deepEqual(
    resolveMobileReaderStack(true, fileUnderSub, store.getState().sessions[scopeKey].tabs).map(t => t.id),
    [subagentsTab.id, subTab.id, fileUnderSub.id],
    "从 subagents 列表进入 subagent 再进 file 须维持 3 层栈",
  );
  store.getState().closeTab(subTab.id, scopeKey);
  assert.equal(
    readerStoreMod.resolveMobileReaderParentTab(true, fileUnderSub, store.getState().sessions[scopeKey].tabs),
    null,
    "来源 subagent 标签已关闭时须回退会话页，不得误跳到残留 files 标签",
  );

  // 8) 残留 subagents / records 列表时，从会话直达 subagent / task（null）返回会话页
  const recordsTab = store.getState().openTab({ kind: "records", title: "后台任务", mobileParentTabId: null }, scopeKey).tab;
  const directSub = store.getState().openTab({ kind: "subagent", threadId: "sub-direct-1", mobileParentTabId: null }, scopeKey).tab;
  const directTask = store.getState().openTab({ kind: "task", taskId: "task-direct-1", mobileParentTabId: null }, scopeKey).tab;
  const tabsNow = store.getState().sessions[scopeKey].tabs;
  assert.ok(tabsNow.some(t => t.id === subagentsTab.id) && tabsNow.some(t => t.id === recordsTab.id));
  assert.equal(readerStoreMod.resolveMobileReaderParentTab(true, directSub, tabsNow), null);
  assert.equal(readerStoreMod.resolveMobileReaderParentTab(true, directTask, tabsNow), null);

  // 9) WorkspaceRootApp 会话直达入口源码守卫
  const rootSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  assert.match(rootSrc, /reader\.openFileTab\(readerIdentity,\s*path,\s*\{\s*line,\s*mobileParentTabId:\s*null\s*\}\)/, "会话正文文件直达须显式传 null");
  assert.match(rootSrc, /reader\.openFileTab\(targetId,\s*path,\s*\{\s*mobileParentTabId:\s*null\s*\}\)/, "输入框 @file 直达须显式传 null");
  assert.match(rootSrc, /singleInstance:\s*params\.isMobile,\s*mobileParentTabId:\s*null/, "会话引用 Diff 直达须显式传 null");
  assert.match(rootSrc, /store\.openTab\(\{\s*kind,\s*title:\s*titleMap\[kind\],\s*mobileParentTabId:\s*null\s*\}/, "主导航打开一级工具列表须显式传 null");
});

test("回归：后台任务详情页运行耗时按采样锚点每秒平滑推进，不再被 loadedAtMs=nowMs 锁死在 2s 轮询值", async () => {
  const baseNow = 1_700_000_000_000;
  let fakeNow = baseNow;
  const origNow = Date.now;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let nextTimerId = 1;
  const timers = new Map();
  Date.now = () => fakeNow;
  globalThis.setTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, { fn, delay });
    return id;
  };
  globalThis.clearTimeout = id => {
    timers.delete(id);
  };
  const h = await createReaderExtHarness();
  try {
    // 1) readTaskDetail 须记录当前客户端本地采样时间 loadedAtMs
    const controller = createReaderController({
      now: () => fakeNow,
      transport: {
        request: async reqPath => {
          assert.equal(reqPath, "/api/read/backgroundTaskDetail");
          return {
            ok: true,
            threadId: "t-live-timer",
            taskId: "bg-timer-1",
            task: {
              id: "bg-timer-1",
              name: "长耗时命令",
              status: "running",
              elapsedMs: 99_200,
              startedAtMs: baseNow - 99_200,
              output: "running...",
              outputKind: "live",
            },
          };
        },
      },
      store: createReaderStore({ storage: null }),
    });
    const fetched = await controller.readTaskDetail("t-live-timer", "bg-timer-1", new AbortController().signal, {
      scopeKey: "thread:t-live-timer",
    });
    assert.equal(fetched.loadedAtMs, baseNow, "readTaskDetail 须记录本地采样时间 loadedAtMs");
    controller.dispose();

    // 2) TaskDetailView 渲染期间，在后端未返回新快照时按整秒边界推进 800ms -> 1m40s，再推进 1000ms -> 1m41s
    const tab = {
      id: "tab-timer-1",
      kind: "task",
      title: "长耗时命令",
      taskId: "bg-timer-1",
      loadState: "ready",
      errorMessage: null,
      taskDetailData: fetched,
    };
    const renderDuration = () => {
      const tree = h.render("TaskDetailView", { tab, connected: true });
      h.flushEffects();
      const durationNode = h.find(tree, n => String(n.props?.className ?? "").includes("task-detail-duration"));
      return durationNode ? h.textOf(durationNode) : "";
    };
    assert.equal(renderDuration(), "1m39s");
    const firstTick = [...timers.entries()].find(([, entry]) => entry.delay === 800);
    assert.ok(firstTick, "首帧应按 99.2s 对齐到 800ms 后翻整秒");
    timers.delete(firstTick[0]);
    fakeNow = baseNow + 800;
    firstTick[1].fn();
    assert.equal(renderDuration(), "1m40s", "推进 800ms 至整秒后耗时应实时变为 1m40s");

    const secondTick = [...timers.entries()].find(([, entry]) => entry.delay === 1000);
    assert.ok(secondTick, "后续应按整秒 1000ms 持续调度");
    timers.delete(secondTick[0]);
    fakeNow = baseNow + 1_800;
    secondTick[1].fn();
    assert.equal(renderDuration(), "1m41s", "再推进 1000ms 后耗时应实时变为 1m41s");

    // 3) 终态任务耗时应冻结在快照值，不随时钟继续增长
    const endedTab = {
      ...tab,
      taskDetailData: { ...fetched, status: "completed", elapsedMs: 101_000, loadedAtMs: baseNow + 2_000 },
    };
    fakeNow = baseNow + 12_000;
    const endedTree = h.render("TaskDetailView", { tab: endedTab, connected: true });
    h.flushEffects();
    const endedDuration = h.find(endedTree, n => String(n.props?.className ?? "").includes("task-detail-duration"));
    assert.equal(endedDuration ? h.textOf(endedDuration) : "", "1m41s", "终态任务耗时须冻结");
  } finally {
    h.unmount?.();
    Date.now = origNow;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test("后台任务详情静默刷新：已有 taskDetailData 刷新时不切 loading 态，首次无数据仍切 loading 显骨架屏，列表刷新不受影响", async () => {
  const hooksH = await createTsxHarness("useReaderHooks.ts", ["useScopedTabLoader"], {
    useLayoutEffect: () => {},
    createPanelPushController: () => ({}),
    createReaderResizeSessionController: () => ({}),
    useMobileReaderHistoryBack: () => ({ backPending: false, requestBack() {} }),
    isControllerHandledLoadResult: () => false,
    ...readerStoreMod,
  });
  const scopeKey = "thread:task-silent-refresh";
  const store = readerStoreMod.createReaderStore({ storage: null });
  store.getState().setActiveSessionScope(scopeKey);
  const coldTaskTab = store.getState().openTab({ kind: "task", taskId: "bg-1", title: "任务详情", taskDetailData: null, loadState: "idle" }, scopeKey).tab;
  const recordsTab = store.getState().openTab({ kind: "records", title: "后台任务", taskRecordsData: null, loadState: "idle" }, scopeKey).tab;

  const observedStates = [];
  const origUpdateTab = store.getState().updateTab;
  store.setState({
    updateTab: (tabId, patch, targetScope, token) => {
      observedStates.push({ tabId, loadState: patch.loadState, hasData: patch.taskDetailData !== undefined });
      return origUpdateTab(tabId, patch, targetScope, token);
    },
  });

  let resolveTask;
  let resolveRecords;
  const loaderRef = { current: null };
  function LoaderProbe(props) {
    loaderRef.current = hooksH.exports.useScopedTabLoader(props).loadTabData;
    return null;
  }
  const probeH = {
    store,
    authEpoch: 1,
    onLoadTaskDetail: () =>
      new Promise(resolve => {
        resolveTask = resolve;
      }),
    onLoadTaskRecords: () =>
      new Promise(resolve => {
        resolveRecords = resolve;
      }),
  };
  hooksH.exports.__Probe = LoaderProbe;
  hooksH.render("__Probe", probeH);
  try {
    // 1) 首次无数据打开任务详情：必须切 loading 以便展示骨架屏
    const coldPromise = loaderRef.current(scopeKey, coldTaskTab);
    assert.deepEqual(observedStates, [{ tabId: coldTaskTab.id, loadState: "loading", hasData: false }], "首次无数据加载任务详情须切 loading");
    resolveTask({ id: "bg-1", name: "npm run dev", status: "running", output: "line-1" });
    await coldPromise;
    assert.equal(store.getState().sessions[scopeKey].tabs.find(t => t.id === coldTaskTab.id)?.loadState, "ready");

    // 2) 已有 taskDetailData 后手动/轮询刷新：不得切为 loading 态，直接静默更新内容
    observedStates.length = 0;
    const readyTaskTab = store.getState().sessions[scopeKey].tabs.find(t => t.id === coldTaskTab.id);
    const refreshPromise = loaderRef.current(scopeKey, readyTaskTab, { force: true });
    assert.deepEqual(observedStates, [], "已有任务详情刷新期间不得调用 updateTab 切换为 loading");
    assert.equal(store.getState().sessions[scopeKey].tabs.find(t => t.id === coldTaskTab.id)?.loadState, "ready");
    resolveTask({ id: "bg-1", name: "npm run dev", status: "running", output: "line-2" });
    await refreshPromise;
    const updatedTab = store.getState().sessions[scopeKey].tabs.find(t => t.id === coldTaskTab.id);
    assert.equal(updatedTab?.loadState, "ready");
    assert.equal(updatedTab?.taskDetailData?.output, "line-2");

    // 3) 后台任务列表刷新仍切 loading（不影响列表标题微旋转环）
    observedStates.length = 0;
    const recordsPromise = loaderRef.current(scopeKey, recordsTab, { force: true });
    assert.deepEqual(observedStates, [{ tabId: recordsTab.id, loadState: "loading", hasData: false }], "任务列表仍须保留 loading 态");
    resolveRecords({ threadId: "task-silent-refresh", supported: true, records: [], loadedAtMs: Date.now() });
    await recordsPromise;
  } finally {
    hooksH.unmount?.();
  }
});

test("侧边会话“转为持久侧边”：会话菜单右键与右侧标签栏右键均按 canPersist 能力位动态显隐并同步状态", async () => {
  const ContextMenu = props => ({ type: "ContextMenu", props });
  const FileIcon = props => ({ type: "FileIcon", props });
  const menuPartsH = await createTsxHarness("SideSessionMenuParts.tsx", ["SideSessionMenuSideContext"], {
    ContextMenu,
  });
  const persistedCalls = [];
  const renderMenuItems = item => {
    const tree = menuPartsH.render("SideSessionMenuSideContext", {
      item,
      point: { x: 20, y: 30 },
      isDesktopClient: true,
      isAndroidContainer: false,
      onRenameSideThread: () => {},
      onPersistSideThread: side => persistedCalls.push(side.threadId),
      onCloseSideThread: () => {},
      onClose: () => {},
    });
    return tree.props.items;
  };

  // 1) AGY 未失效临时侧边（canPersist: true）：在「重命名」后、「关闭会话」前展示「转为持久侧边」
  const agyItems = renderMenuItems({ threadId: "antigravity-side-1", parentThreadId: "antigravity-main", ephemeral: true, canPersist: true });
  assert.deepEqual(
    agyItems.map(i => i.label),
    ["重命名", "转为持久侧边", "关闭会话"],
  );
  agyItems[1].onSelect();
  assert.deepEqual(persistedCalls, ["antigravity-side-1"]);

  // 2) Codex 临时侧边（canPersist: false）与已持久侧边（ephemeral: false）：均隐藏「转为持久侧边」
  assert.deepEqual(
    renderMenuItems({ threadId: "codex-side-1", ephemeral: true, canPersist: false }).map(i => i.label),
    ["重命名", "关闭会话"],
  );
  assert.deepEqual(
    renderMenuItems({ threadId: "antigravity-side-2", ephemeral: false, canPersist: false }).map(i => i.label),
    ["重命名", "关闭会话"],
  );

  // 3) 右侧标签栏 ReaderTabBar：仅对 canPersist === true 的临时侧边标签在「关闭全部标签页」下方追加分隔线与「转为持久侧边」，其余保持 4 项
  const tabBarH = await createTsxHarness("ReaderTabBar.tsx", ["ReaderTabBar"], {
    document: { documentElement: { dataset: {} }, addEventListener() {}, removeEventListener() {} },
    ContextMenu,
    FileIcon,
    useLayoutEffect: () => {},
    pulseEnteringAttribute: () => {},
    resolveReaderTabKeyAction: readerStoreMod.resolveReaderTabKeyAction,
    resolveSideThreadStatusBadge,
  });
  const tabPersistCalls = [];
  const tabs = [
    {
      id: "tab-agy-temp",
      kind: "side",
      threadId: "antigravity-side-1",
      title: "AGY 临时侧边",
      sideSessionData: { threadId: "antigravity-side-1", parentThreadId: "antigravity-main", ephemeral: true, canPersist: true },
    },
    {
      id: "tab-codex-temp",
      kind: "side",
      threadId: "codex-side-1",
      title: "Codex 临时侧边",
      sideSessionData: { threadId: "codex-side-1", parentThreadId: "codex-main", ephemeral: true, canPersist: false },
    },
    { id: "tab-files", kind: "files", title: "文件" },
  ];
  const renderTabBar = () =>
    tabBarH.render(
      "ReaderTabBar",
      buildReaderTabBarBaseProps({
        scopeKey: "thread:antigravity-main",
        tabs,
        activeTabId: "tab-agy-temp",
        onPersistSideThread: side => tabPersistCalls.push(side.threadId),
      }),
    );

  let barTree = renderTabBar();
  const tabContainers = tabBarH.findAll(barTree, n => typeof n.props?.onContextMenu === "function");
  tabContainers[0].props.onContextMenu(
    {
      clientX: 40,
      clientY: 20,
      currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 30 }) },
      preventDefault() {},
      stopPropagation() {},
    },
    "tab-agy-temp",
    0,
  );
  barTree = renderTabBar();
  const agyTabMenu = tabBarH.find(barTree, n => n.type === "ContextMenu");
  assert.deepEqual(
    agyTabMenu.props.items.map(i => i.label),
    ["关闭其他标签页", "关闭左侧标签页", "关闭右侧标签页", "关闭全部标签页", "转为持久侧边"],
  );
  assert.equal(Boolean(agyTabMenu.props.items[0].separatorBefore), false);
  assert.equal(agyTabMenu.props.items[3].separatorBefore, true);
  assert.equal(agyTabMenu.props.items[4].separatorBefore, true);
  agyTabMenu.props.items[4].onSelect();
  assert.deepEqual(tabPersistCalls, ["antigravity-side-1"]);

  tabContainers[1].props.onContextMenu(
    {
      clientX: 80,
      clientY: 20,
      currentTarget: { getBoundingClientRect: () => ({ left: 40, bottom: 30 }) },
      preventDefault() {},
      stopPropagation() {},
    },
    "tab-codex-temp",
    1,
  );
  barTree = renderTabBar();
  const codexTabMenu = tabBarH.find(barTree, n => n.type === "ContextMenu");
  assert.deepEqual(
    codexTabMenu.props.items.map(i => i.label),
    ["关闭其他标签页", "关闭左侧标签页", "关闭右侧标签页", "关闭全部标签页"],
  );
  assert.equal(Boolean(codexTabMenu.props.items[0].separatorBefore), false);
  assert.equal(codexTabMenu.props.items[3].separatorBefore, true);

  // 4) readerController.persistSideThreadRaw 调用 /api/action/persistSideThread 并同步更新标签 sideSessionData
  const store = createReaderStore({ storage: null });
  store.getState().setActiveSessionScope("thread:antigravity-main");
  store.getState().openTab({
    kind: "side",
    threadId: "antigravity-side-1",
    title: "AGY 临时侧边",
    sideSessionData: { threadId: "antigravity-side-1", parentThreadId: "antigravity-main", ephemeral: true, canPersist: true },
  });
  const actionCalls = [];
  const controller = createReaderController({
    readerStore: store,
    transport: {
      request: async () => ({}),
      action: async (name, payload) => {
        actionCalls.push({ name, payload });
        return { ok: true, threadId: payload.threadId, parentThreadId: payload.parentThreadId, persisted: true, ephemeral: false, canPersist: false };
      },
    },
  });
  try {
    const res = await controller.persistSideThreadRaw("antigravity-side-1", "antigravity-main");
    assert.equal(res.ephemeral, false);
    assert.deepEqual(actionCalls, [{ name: "persistSideThread", payload: { threadId: "antigravity-side-1", parentThreadId: "antigravity-main" } }]);
    const sideTab = store.getState().sessions["thread:antigravity-main"].tabs[0];
    assert.equal(sideTab.sideSessionData.ephemeral, false);
    assert.equal(sideTab.sideSessionData.canPersist, false);
  } finally {
    controller.dispose();
    menuPartsH.unmount?.();
    tabBarH.unmount?.();
  }
});

test("S2 handover seedCreatedThreadRelatedSnapshot 命中当前 relatedScope、代次切换自动失效，并被 refreshRelatedSnapshot 权威结果覆盖", async () => {
  const store = createReaderStore({ storage: null });
  let requestCalls = 0;
  const nextResponse = {
    ok: true,
    threadId: "t-seed",
    subagents: [{ id: "sub-1", name: "子任务", status: "active", startedAtMs: 1000, updatedAtMs: 1200 }],
    completedSubagents: [],
    completedSubagentCount: 0,
    sideThreads: [{ id: "side-1", title: "侧边讨论", createdAtMs: 1100, ephemeral: true, running: false, hasUnreadTurn: false }],
    subagentsComplete: true,
    subagentsLoading: false,
    sideThreadsComplete: true,
    sideThreadsError: null,
    // 模拟 Antigravity 旧版引擎权威返回 false，校验预置 true 能被首轮静默刷新覆盖。
    canCreateSideThread: false,
  };
  const controller = createReaderController({
    readerStore: store,
    transport: {
      request: async pathName => {
        assert.equal(pathName, "/api/read/relatedThreads");
        requestCalls += 1;
        return nextResponse;
      },
    },
  });
  try {
    // 1) 同代次首次 seed 写入空关联快照，getCachedRelatedSnapshot 立即可命中。
    const seeded = controller.seedCreatedThreadRelatedSnapshot("t-seed", {
      canCreateSideThread: true,
      relatedScope: "local:gen1:1:1",
    });
    assert.ok(seeded);
    assert.equal(seeded.threadId, "t-seed");
    assert.deepEqual(seeded.subagents, []);
    assert.deepEqual(seeded.sideThreads, []);
    assert.equal(seeded.canCreateSideThread, true);
    assert.deepEqual(seeded.backgroundTasks, []);

    const cachedSameScope = controller.getCachedRelatedSnapshot("t-seed", { relatedScope: "local:gen1:1:1" });
    assert.equal(cachedSameScope, seeded);

    // 2) 同代次已存在快照时再次 seed 保留现有快照，不覆写。
    const kept = controller.seedCreatedThreadRelatedSnapshot("t-seed", {
      canCreateSideThread: false,
      relatedScope: "local:gen1:1:1",
    });
    assert.equal(kept, seeded);
    assert.equal(kept.canCreateSideThread, true);

    // 3) connectionGeneration / relatedScope 切换后旧缓存自动失效，可为新代次重新 seed。
    assert.equal(controller.getCachedRelatedSnapshot("t-seed", { relatedScope: "local:gen2:1:1" }), null);
    const reseeded = controller.seedCreatedThreadRelatedSnapshot("t-seed", {
      canCreateSideThread: true,
      relatedScope: "local:gen2:1:1",
    });
    assert.ok(reseeded);
    assert.notEqual(reseeded, seeded);

    // 4) 首轮静默刷新（不传 force）不得因 seed 的 loadedAtMs 跳过请求，须以权威结果合并覆盖。
    const refreshed = await controller.refreshRelatedSnapshot("t-seed", {
      scopeKey: "thread:t-seed",
      relatedScope: "local:gen2:1:1",
      quiet: true,
    });
    assert.equal(requestCalls, 1);
    assert.ok(refreshed);
    assert.equal(refreshed.canCreateSideThread, false, "旧版引擎权威 canCreateSideThread=false 须覆盖首帧预置 true");
    assert.equal(refreshed.subagents.length, 1);
    assert.equal(refreshed.subagents[0].id, "sub-1");
    assert.equal(refreshed.sideThreads.length, 1);
    assert.equal(refreshed.sideThreads[0].threadId, "side-1");

    const cachedAfterRefresh = controller.getCachedRelatedSnapshot("t-seed", { relatedScope: "local:gen2:1:1" });
    assert.equal(cachedAfterRefresh?.canCreateSideThread, false);
    assert.equal(cachedAfterRefresh?.sideThreads.length, 1);
  } finally {
    controller.dispose();
  }
});

test("侧边会话 hover 高亮零闪烁守卫：移除菜单条目与状态徽章原生 title、增量局部元数据保活能力位、虚拟锚点幂等复用", async () => {
  const sideMenuAst = parseSourceAst(path.join(READER_DIR, "SideSessionMenu.tsx")).program;
  const sideMenuBgAst = parseSourceAst(path.join(READER_DIR, "SideSessionMenuBackgroundSection.tsx")).program;
  const sideMenuHooksFile = parseSourceAst(path.join(READER_DIR, "sideSessionMenuHooks.ts"));

  // 1) 侧边会话行与运行中子智能体/后台任务名称不得向 DOM 渲染原生 title（杜绝 WebView2 原生 Tooltip 弹窗打断 hover 高亮），保留无障碍 aria-label
  const sideThreadMap = findAstNodes(
    sideMenuAst,
    n => n.type === "CallExpression" && n.callee?.property?.name === "map" && n.callee?.object?.name === "sideThreads",
  )[0];
  assert.ok(sideThreadMap, "须定位到 sideThreads.map 渲染块");
  assert.ok(
    hasAstNode(sideThreadMap, n => n.type === "JSXAttribute" && n.name?.name === "aria-label"),
    "侧边会话菜单行必须保留 aria-label 无障碍名称",
  );
  assert.equal(
    hasAstNode(sideThreadMap, n => n.type === "JSXAttribute" && n.name?.name === "title"),
    false,
    "侧边会话菜单行严禁设置原生 title 悬停提示，防止 WebView2 原生气泡打断 hover 高亮造成双闪",
  );

  // 真实渲染 SideSessionStatusMark 4 条分支（unread / active / icon / dot fallback），验证零 title 且统一 14×14px 居中槽位
  const partsH = await createTsxHarness("SideSessionMenuParts.tsx", ["SideSessionStatusMark"], {
    ...createStubComponents(["ContextMenu"]),
  });
  try {
    const badges = [
      { state: "unread", label: "有未读回复", icon: null, tone: "info" },
      { state: "active", label: "执行中", icon: null, tone: "accent" },
      { state: "error", label: "出错", icon: "alertTriangle", tone: "danger" },
      { state: "reply", label: "等待回复", icon: null, tone: "info" },
    ];
    for (const badge of badges) {
      const node = partsH.render("SideSessionStatusMark", { badge });
      assert.ok(node, `SideSessionStatusMark 必须渲染 ${badge.state} 分支`);
      assert.equal(node.props?.role, "img");
      assert.equal(node.props?.["aria-label"], badge.label);
      assert.equal(node.props?.title, undefined, `${badge.state} 状态徽章严禁设置原生 title`);
      assert.ok(
        hasAllTokens(classTokensFromText(node.props?.className), ["inline-flex", "h-[14px]", "w-[14px]", "shrink-0", "items-center", "justify-center"]),
        `${badge.state} 状态徽章必须复用 14×14px 居中槽位`,
      );
    }
  } finally {
    partsH.unmount();
  }

  // 运行中子智能体名称与后台任务名称同步移除原生 title（保留 LP-0769 时间节点 title="执行时间"）
  const activeSubMap = findAstNodes(
    sideMenuAst,
    n => n.type === "CallExpression" && n.callee?.property?.name === "map" && n.callee?.object?.name === "activeSubagents",
  )[0];
  assert.ok(activeSubMap, "须定位到 activeSubagents.map 渲染块");
  assert.equal(
    hasAstNode(activeSubMap, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("truncate") && Boolean(getJsxAttr(n, "title"))),
    false,
    "运行中子智能体名称节点不得设置原生 title",
  );
  assert.ok(
    hasAstNode(activeSubMap, n => n.type === "JSXOpeningElement" && getJsxStaticAttrString(n, "title") === "执行时间"),
    "运行中子智能体耗时节点继续保留 LP-0769 执行时间提示",
  );
  assert.equal(
    hasAstNode(sideMenuBgAst, n => n.type === "JSXOpeningElement" && getJsxClassTokens(n).has("truncate") && Boolean(getJsxAttr(n, "title"))),
    false,
    "后台任务名称节点不得设置原生 title",
  );

  // 2) Antigravity / Claude 增量元数据补丁（尚无 capabilities 布尔字段）到达时，须回退已确认同会话缓存，禁止短暂失能卸载重建按钮节点
  const coreHelpersMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModelHelpers.ts");
  const agyId = "antigravity-hover-stable-1";
  const claudeId = "claude-hover-stable-1";
  const sessionCaps = { serviceSideThreads: true, serviceSubagents: true, antigravitySessions: true, claudeSessions: true };
  assert.equal(
    coreHelpersMod.resolveMainSideThreadsEnabled({
      creating: false,
      selectedThreadId: agyId,
      backend: "antigravity",
      thread: { id: agyId, backgroundTaskItems: [] },
      sessionCapabilities: sessionCaps,
      cachedEnabled: true,
    }),
    true,
    "局部元数据尚未携带 capabilities 时，AGY 侧边会话能力须回退 cachedEnabled=true 防止菜单按钮卸载重挂闪烁",
  );
  assert.equal(
    coreHelpersMod.resolveMainSideThreadsEnabled({
      creating: false,
      selectedThreadId: agyId,
      backend: "antigravity",
      thread: { id: agyId, capabilities: { sideThreads: false } },
      sessionCapabilities: sessionCaps,
      cachedEnabled: true,
    }),
    false,
    "权威 capabilities.sideThreads=false 时必须严格禁用，不得被旧缓存覆盖",
  );
  assert.equal(
    coreHelpersMod.resolveMainSubagentsEnabled({
      creating: false,
      selectedThreadId: claudeId,
      backend: "claude",
      thread: { id: claudeId, backgroundTaskItems: [] },
      sessionCapabilities: sessionCaps,
      cachedEnabled: true,
    }),
    true,
    "局部元数据尚未携带 capabilities 时，子智能体能力须回退 cachedEnabled=true",
  );

  // 3) 虚拟定位锚点首帧同步采用 computeSideMenuLayout 且相同坐标幂等保持同一引用，避免触发器微移造成 Positioner 反复重绑
  assert.ok(
    hasAstNode(sideMenuAst, n => n.type === "CallExpression" && n.callee?.name === "computeSideMenuLayout"),
    "SideSessionMenu 首帧虚拟锚点须同步使用 computeSideMenuLayout 计算坐标",
  );
  const boundsHookFn = findNamedFnOrVar(sideMenuHooksFile.program, "useSideMenuBoundsPosition");
  assert.ok(
    boundsHookFn &&
      hasAstNode(
        boundsHookFn,
        n =>
          n.type === "IfStatement" &&
          n.test?.type === "BinaryExpression" &&
          n.test.operator === "!==" &&
          n.test.left?.name === "nextAnchorKey" &&
          n.test.right?.name === "lastAnchorKey" &&
          hasAstNode(n.consequent, c => c.type === "MemberExpression" && c.object?.name === "virtualAnchorRef"),
      ),
    "useSideMenuBoundsPosition 须仅在锚点坐标变化时更新 virtualAnchorRef 引用",
  );
});

test("阶段 1 返工 F9：关闭最后一个标签滑出期间 mergeClosingSnapshotEntries 按关闭前原顺序放回原位，禁止追加到末尾重排节点", async () => {
  const h = await createTsxHarness("WorkspaceReader.tsx", ["mergeClosingSnapshotEntries"]);
  const { mergeClosingSnapshotEntries } = h.exports;
  assert.equal(typeof mergeClosingSnapshotEntries, "function", "须能提取 WorkspaceReader.tsx 的 mergeClosingSnapshotEntries");

  const mk = (scopeKey, id, extra = {}) => ({ scopeKey, tab: { id, kind: "file", ...extra } });
  const keyOf = list => list.map(entry => `${entry.scopeKey}::${entry.tab.id}`);

  // 1) F9 核心场景：会话 A 在前、会话 B 在后，关闭 A 的最后一个标签后，A 必须留在索引 0，绝不能排到 B 后面
  const a1 = mk("thread:a", "file-a");
  const b1 = mk("thread:b", "file-b");
  const b1Fresh = mk("thread:b", "file-b", { title: "updated" });
  const mergedFirst = mergeClosingSnapshotEntries([b1Fresh], [a1], true, ["thread:a::file-a", "thread:b::file-b"]);
  assert.deepEqual(keyOf(mergedFirst), ["thread:a::file-a", "thread:b::file-b"], "关闭排在前面的会话标签时必须放回索引 0，不得追加到末尾");
  assert.strictEqual(mergedFirst[1], b1Fresh, "仍在活跃态的其他会话条目必须保留最新对象引用");

  // 2) 中间位置：B、A、C 顺序下关闭 A，A 放回索引 1
  const c1 = mk("thread:c", "file-c");
  const mergedMid = mergeClosingSnapshotEntries([b1, c1], [a1], true, ["thread:b::file-b", "thread:a::file-a", "thread:c::file-c"]);
  assert.deepEqual(keyOf(mergedMid), ["thread:b::file-b", "thread:a::file-a", "thread:c::file-c"], "中间会话关闭标签须保持在原位");

  // 3) 交错顺序（模拟 htmlTabs 按 createdAt 交错）：一次性关闭 A 全部标签，两个快照各自回到原位
  const a2 = mk("thread:a", "html-a2");
  const mergedInterleaved = mergeClosingSnapshotEntries([b1, c1], [a1, a2], true, [
    "thread:a::file-a",
    "thread:b::file-b",
    "thread:a::html-a2",
    "thread:c::file-c",
  ]);
  assert.deepEqual(
    keyOf(mergedInterleaved),
    ["thread:a::file-a", "thread:b::file-b", "thread:a::html-a2", "thread:c::file-c"],
    "交错顺序的多个关闭快照条目须各自回到关闭前原位",
  );

  // 4) 关闭期间其他会话新增条目时，不丢失新条目且不移动关闭快照原位
  const b2 = mk("thread:b", "file-b2");
  const mergedWithNew = mergeClosingSnapshotEntries([b1, b2, c1], [a1], true, ["thread:a::file-a", "thread:b::file-b", "thread:c::file-c"]);
  assert.deepEqual(keyOf(mergedWithNew), ["thread:a::file-a", "thread:b::file-b", "thread:b::file-b2", "thread:c::file-c"]);

  // 5) 非关闭态直接原样返回 current 引用
  const currentOnly = [b1];
  assert.strictEqual(mergeClosingSnapshotEntries(currentOnly, [a1], false, ["thread:a::file-a", "thread:b::file-b"]), currentOnly);

  // 6) 三类保活列表（contentTabs / sessionTabs / htmlTabs）调用点均须传入关闭前顺序键
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");
  assert.match(
    readerSrc,
    /mergeClosingSnapshotEntries\(keptAliveContentTabs,\s*closingSnapshot\?\.contentTabs,\s*isClosingLastTab,\s*closingSnapshot\?\.contentOrderKeys\)/,
  );
  assert.match(
    readerSrc,
    /mergeClosingSnapshotEntries\(keptAliveSessionTabs,\s*closingSnapshot\?\.sessionTabs,\s*isClosingLastTab,\s*closingSnapshot\?\.sessionOrderKeys\)/,
  );
  assert.match(
    readerSrc,
    /mergeClosingSnapshotEntries\(allHtmlPreviewTabs,\s*closingSnapshot\?\.htmlTabs,\s*isClosingLastTab,\s*closingSnapshot\?\.htmlOrderKeys\)/,
  );
});

test("阶段 1 返工 F10：侧边会话与子智能体滑开期间即发起读历史预取、正文延后挂载，滑到位后零二次请求直出", async () => {
  const preloadMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/sessionSlidePreload.ts");
  const { createSessionSlidePreloadHandle } = preloadMod;

  // 1) 滑开期无订阅者时完成预取，滑到位后订阅瞬间读到已加载态，且不重复发起请求
  const handle = createSessionSlidePreloadHandle();
  let notifications = 0;
  handle.syncThreadId("side-1");
  const seq1 = handle.beginLoad("side-1", { force: false, hasTurns: false });
  assert.ok(seq1 > 0, "首次进入必须允许发起预取请求");
  assert.equal(handle.beginLoad("side-1", { force: false, hasTurns: false }), 0, "在途期间必须拦截重复读历史请求");
  handle.markLoaded(seq1, "side-1");
  handle.finishLoad(seq1);

  const unsub = handle.subscribe(() => {
    notifications += 1;
  });
  const snapAfterSlide = handle.getSnapshot();
  assert.equal(snapAfterSlide.loading, false);
  assert.equal(snapAfterSlide.loadedThreadId, "side-1");
  assert.equal(snapAfterSlide.inFlightThreadId, "");
  assert.equal(handle.beginLoad("side-1", { force: false, hasTurns: true }), 0, "已有轮次且预取完成后不得二次发请求");

  // 2) 切换线程后旧请求的延迟返回必须按代次丢弃，不得污染新线程状态
  const seq2 = handle.beginLoad("sub-2", { force: false, hasTurns: false });
  assert.ok(seq2 > seq1);
  handle.syncThreadId("sub-3");
  handle.markError(seq2, "sub-2", "旧请求失败", null);
  handle.finishLoad(seq2);
  assert.equal(handle.getSnapshot().threadId, "sub-3");
  assert.equal(handle.getSnapshot().errorMessage, null, "旧线程过期报错不得污染新线程快照");

  // 3) 滑开期缺失/报错结果必须完整同步给随后挂载的正文
  const seq3 = handle.beginLoad("sub-3", { force: false, hasTurns: false });
  handle.markMissing(seq3, "sub-3", "会话不存在", { markLoaded: true });
  handle.finishLoad(seq3);
  assert.equal(handle.getSnapshot().missingState.missing, true);
  assert.equal(handle.getSnapshot().missingState.reason, "会话不存在");
  assert.equal(handle.getSnapshot().loadedThreadId, "sub-3");
  assert.ok(notifications > 0, "已订阅正文后状态变化须触发通知");
  unsub();

  // 4) 核对 WorkspaceReader / KeepAliveSessionTabLayer / SessionSlotView / SideSessionView / SubagentSessionView 接线契约
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");
  const fileMenuSrc = readFileSync(path.join(READER_DIR, "WorkspaceReaderFileMenu.tsx"), "utf8");
  const extSrc = readFileSync(path.join(READER_DIR, "ReaderExtensionViews.tsx"), "utf8");
  const sideSrc = readFileSync(path.join(READER_DIR, "SideSessionView.tsx"), "utf8");
  const subSrc = readFileSync(path.join(READER_DIR, "SubagentSessionView.tsx"), "utf8");

  assert.match(readerSrc, /deferContentMount:\s*true/, "WorkspaceReader 滑开期间须对首次打开的会话标签标记 deferContentMount: true");
  assert.match(fileMenuSrc, /!deferContentMount\s*&&\s*props\.isDesktopVisible/, "KeepAliveSessionTabLayer 滑开预取期须隐藏外层槽位，只露加载占位");
  assert.match(extSrc, /deferContentMount\??\s*:\s*boolean/, "SessionSlotView 与 ReaderSessionSlotContext 须透传 deferContentMount");
  assert.match(sideSrc, /if\s*\(deferContentMount\)\s*\{\s*return null;/, "SideSessionView 滑开预取期发起请求后须跳过正文挂载");
  assert.match(subSrc, /if\s*\(deferContentMount\)\s*\{\s*return null;/, "SubagentSessionView 滑开预取期发起请求后须跳过正文挂载");
});

async function createSideHooksHarness(exportNames, extraScope = {}) {
  const [optStateMod, catalogMod, auxMod, catalogHelpersMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationState.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/useWorkspaceRootAux.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerCatalogHelpers.ts"),
  ]);
  const harness = await createTsxHarness("SideSessionViewHooks.tsx", exportNames, {
    resolveSkillCatalogCacheKey: catalogMod.resolveSkillCatalogCacheKey,
    resolveWorkspaceSkillsLoadParams: catalogMod.resolveWorkspaceSkillsLoadParams,
    readNonEmptyString: value => (typeof value === "string" && value.trim() ? value.trim() : undefined),
    buildPanePromptOptimizationViewProps: optStateMod.buildPanePromptOptimizationViewProps,
    createPanePromptOptimizationRunner: optStateMod.createPanePromptOptimizationRunner,
    EMPTY_SLASH_AUTOCOMPLETE_ITEMS: catalogHelpersMod.EMPTY_SLASH_AUTOCOMPLETE_ITEMS,
    buildComposerModelCatalogMeta: catalogHelpersMod.buildComposerModelCatalogMeta,
    buildFastModeControllerDeps: catalogHelpersMod.buildFastModeControllerDeps,
    formatSkillCatalogLoadError: catalogHelpersMod.formatSkillCatalogLoadError,
    isFastModeCapabilitiesEnabled: catalogHelpersMod.isFastModeCapabilitiesEnabled,
    makeSkillCatalogUiState: catalogHelpersMod.makeSkillCatalogUiState,
    mapSkillCatalogEntriesToSlashItems: catalogHelpersMod.mapSkillCatalogEntriesToSlashItems,
    peekInstanceModelCatalog: catalogHelpersMod.peekInstanceModelCatalog,
    peekMappedSkillCatalogItems: catalogHelpersMod.peekMappedSkillCatalogItems,
    resolveSideSkillsScope: catalogHelpersMod.resolveSideSkillsScope,
    runInstanceFastCatalogLoad: catalogHelpersMod.runInstanceFastCatalogLoad,
    runSideSkillsLoad: catalogHelpersMod.runSideSkillsLoad,
    subscribeInstanceModelCatalog: catalogHelpersMod.subscribeInstanceModelCatalog,
    subscribeSkillCatalogScopeUpdates: catalogHelpersMod.subscribeSkillCatalogScopeUpdates,
    mapSkillCatalogToSlashItems: auxMod.mapSkillCatalogToSlashItems,
    createFastModeController: auxMod.createFastModeController,
    resolveComposerFastModeView: auxMod.resolveComposerFastModeView,
    resolveScopedThreadFastOverride: auxMod.resolveScopedThreadFastOverride,
    coreStateStore: { subscribe: () => () => {} },
    getNativeConnectionVersion: () => 0,
    workspaceStores: {},
    useReceiptStore: () => null,
    buildReceiptTargetKey: () => "",
    buildReceiptTargetViewSlice: () => undefined,
    isReceiptSending: () => false,
    sideReceiptOwnerKey: id => `side:${id}`,
    resolveThreadCompactionControlState: () => ({}),
    areDraftContentsEqual: () => false,
    canRestoreFailedRecovery: () => false,
    isComposerDraftEmpty: () => true,
    isMatchingSubmittedPendingDraft: () => false,
    buildSideSessionMetricsInput: () => null,
    createSessionMetricsController: () => ({ sync() {}, dispose() {} }),
    formatPromptOptimizationAppliedNotice: () => "",
    formatPromptOptimizationFailureNotice: () => "",
    isPromptOptimizationThreadReadOnly: () => false,
    useExternalOwnershipActions: () => ({}),
    EMPTY_COMPOSER_DRAFT: { text: "", skills: [], fileMentions: [], inlineQuotes: [], quotes: [], attachments: [] },
    createSideCompactionHandlers: () => ({}),
    projectSideCompactionState: () => ({ compacting: false, compactionState: null }),
    ...extraScope,
  });
  const invokeHook = (name, params) => {
    let out = harness.render(name, params);
    harness.flushEffects();
    for (let i = 0; i < 4 && harness.isDirty(); i += 1) {
      out = harness.render(name, params);
      harness.flushEffects();
    }
    return out;
  };
  return { harness, invokeHook };
}

test("[UI-042②③] 侧边会话 `/` Skill 目录按 (backend, instanceId, cwd) 订阅预热透传，且 `/` 提示词优化消费待优化正文不自取消", async () => {
  const [optStateMod, autoModelMod, catalogMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/promptOptimizationState.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/composerCatalogController.ts"),
  ]);

  // 1) 核对 SideSessionView.tsx 向 SideConversationPane 透传 slashItems / loadingSkills / slashErrorMessage / onRefreshAntigravityCatalog
  const sideAst = parseSourceAst(path.join(READER_DIR, "SideSessionView.tsx"));
  const sidePaneEl = findAstNodes(sideAst.program, n => n.type === "JSXOpeningElement" && jsxNameOfNode(n.name) === "SideConversationPane")[0];
  assert.ok(sidePaneEl, "SideSessionView 必须渲染 SideConversationPane");
  for (const propName of ["slashItems", "loadingSkills", "slashErrorMessage", "onRefreshAntigravityCatalog"]) {
    assert.ok(getJsxOpeningAttr(sidePaneEl, propName), `SideSessionView 必须向 SideConversationPane 透传 ${propName}`);
  }

  // 2) 运行时验证 useSideSkillsCatalog（缓存优先、paneScope 预热、__invalidated__ 保留旧列表强刷、AGY 刷新与跨目录隔离）
  const { harness: hooksHarness, invokeHook: invokeSkillsHook } = await createSideHooksHarness(["useSideSkillsCatalog"]);
  assert.equal(typeof hooksHarness.exports.useSideSkillsCatalog, "function", "SideSessionViewHooks 必须导出 useSideSkillsCatalog");

  const skillListeners = new Set();
  const cachedByScope = new Map();
  const loadCalls = [];
  let resolveNextLoad = null;
  let rejectNextLoad = null;
  const mockComposer = {
    catalog: {
      subscribeSkillCatalog: fn => {
        skillListeners.add(fn);
        return () => skillListeners.delete(fn);
      },
      peekCachedSkillCatalog: key => cachedByScope.get(key) ?? null,
    },
    loadSkills: params => {
      loadCalls.push(params);
      return new Promise((resolve, reject) => {
        resolveNextLoad = resolve;
        rejectNextLoad = reject;
      });
    },
  };

  const baseSkillParams = {
    composer: mockComposer,
    authenticated: true,
    authScope: "scope-ui042",
    capabilities: { claudeSessions: true, antigravitySessions: true },
    backend: "antigravity",
    instanceId: "agy:local",
    threadId: "side-agy-1",
    cwd: "E:/repo-a",
    visible: true,
    paneOnline: true,
    isReadOnly: false,
    isEphemeral: true,
    isClosed: false,
    sideExpiredMode: null,
    missing: false,
    missingChecking: false,
    rawThread: { id: "side-agy-1", instanceId: "agy:local", cwd: "E:/repo-a", ephemeral: true },
  };
  const renderSkillsHook = params => invokeSkillsHook("useSideSkillsCatalog", params);

  // 2a) 首次冷加载进入 loadingSkills=true，回包后填充 slashItems 并关闭 loadingSkills
  let skillView = renderSkillsHook(baseSkillParams);
  assert.equal(skillView.loadingSkills, true, "无缓存首次冷加载时 loadingSkills 必须为 true");
  assert.equal(loadCalls.length, 1);
  assert.equal(loadCalls[0].paneScope, true, "侧边 Skill 预热必须标记 paneScope: true 防止主会话切项目误中止");
  assert.equal(loadCalls[0].cwd, "E:/repo-a");
  const initialSkills = [
    { name: "grill-me", displayName: "Grill Me", description: "质询方案", path: "E:/repo-a/.agents/skills/grill-me/SKILL.md", backend: "antigravity" },
  ];
  const agyKey = catalogMod.resolveSkillCatalogCacheKey({ backend: "antigravity", instanceId: "agy:local", threadId: "side-agy-1", cwd: "E:/repo-a" });
  cachedByScope.set(agyKey, { scopeKey: agyKey, skills: initialSkills, loadedAt: Date.now(), cwd: "E:/repo-a" });
  resolveNextLoad({ scopeKey: agyKey, skills: initialSkills, loadedAt: Date.now(), cwd: "E:/repo-a" });
  await Promise.resolve();
  await Promise.resolve();
  skillView = renderSkillsHook(baseSkillParams);
  assert.equal(skillView.loadingSkills, false);
  assert.equal(skillView.slashErrorMessage, "");
  assert.equal(skillView.slashItems.length, 1);
  assert.equal(skillView.slashItems[0].name, "grill-me");

  // 2b) skills/changed 发出 __invalidated__：保留旧列表不清空，以 forceReload=true 刷新
  for (const fn of skillListeners) fn({ scopeKey: "__invalidated__", snapshot: { scopeKey: "__invalidated__", skills: [], loadedAt: 0 }, paneScope: false });
  skillView = renderSkillsHook(baseSkillParams);
  assert.equal(skillView.slashItems.length, 1, "失效刷新期间必须保留旧 Skill 列表");
  assert.equal(skillView.loadingSkills, false, "已有缓存目录的后台/失效刷新不得闪现加载态");
  assert.equal(loadCalls.length, 2);
  assert.equal(loadCalls[1].forceReload, true);
  rejectNextLoad(new Error("临时刷新失败"));
  await Promise.resolve();
  await Promise.resolve();
  skillView = renderSkillsHook(baseSkillParams);
  assert.equal(skillView.slashItems.length, 1, "已有缓存目录刷新失败后必须保留上次成功列表");

  // 2c) 点击刷新 Antigravity 目录回调
  skillView.onRefreshAntigravityCatalog();
  assert.equal(loadCalls.length, 3);
  assert.equal(loadCalls[2].interactive, true);
  assert.equal(loadCalls[2].forceReload, true);
  assert.equal(loadCalls[2].paneScope, true);
  resolveNextLoad({
    scopeKey: agyKey,
    skills: [...initialSkills, { name: "plan", description: "制定计划", path: "E:/repo-a/.agents/skills/plan/SKILL.md", backend: "antigravity" }],
    loadedAt: Date.now(),
    cwd: "E:/repo-a",
  });
  await Promise.resolve();
  await Promise.resolve();
  skillView = renderSkillsHook(baseSkillParams);
  assert.equal(skillView.slashItems.length, 2);

  // 2d) 切换到另一目录/实例时严格隔离，不泄漏上一目录列表
  const otherParams = {
    ...baseSkillParams,
    threadId: "side-agy-2",
    cwd: "E:/repo-b",
    rawThread: { id: "side-agy-2", instanceId: "agy:local", cwd: "E:/repo-b", ephemeral: true },
  };
  skillView = renderSkillsHook(otherParams);
  assert.equal(skillView.slashItems.length, 0, "切换目录后不得残留旧目录 Skill");
  resolveNextLoad({ scopeKey: "other", skills: [], loadedAt: Date.now(), cwd: "E:/repo-b" });
  await Promise.resolve();
  hooksHarness.unmount();

  // 3) 运行时验证侧边 `/` 提示词优化消费 PendingSlashPromptOptimizationText 且不自取消，结案后保留恢复原提示词态
  optStateMod.clearPromptOptimizations({ notifyServer: false });
  autoModelMod.setPendingSlashPromptOptimizationText(null);
  const optRequests = [];
  const cancelCalls = [];
  const savedDrafts = [];
  const notices = [];
  let resolveOpt = null;
  let sideDraft = { text: "帮我优化这段话 /optimize", skills: [], fileMentions: [], inlineQuotes: [] };

  const { harness: optHarness, invokeHook: invokeOptHook } = await createSideHooksHarness(["useSidePromptOptimization"]);

  const makeOptCtx = () => ({
    paneKind: "side",
    paneId: "side-pane-ui042",
    ownerScope: "scope-ui042",
    deviceId: "dev-ui042",
    draftKey: "side-opt-1",
    supported: true,
    settingsSupported: true,
    readOnly: false,
    blocked: false,
    visible: true,
    draft: sideDraft,
    applyDraft: next => {
      // 故意不在此处同步重渲染 React，模拟真实 React 异步批处理：验证 useSidePromptOptimization 内部已同步刷新 ctxRef.current.draft
      sideDraft = { ...sideDraft, text: next.text, skills: next.skills, fileMentions: next.fileMentions, inlineQuotes: next.inlineQuotes };
    },
    loadDraft: async () => sideDraft,
    saveDraft: async (_tid, next) => {
      savedDrafts.push(next.text);
    },
    optimizePrompt: params => {
      optRequests.push(params);
      return new Promise(resolve => {
        resolveOpt = resolve;
      });
    },
    cancelPromptOptimization: async id => {
      cancelCalls.push(id);
    },
    showNotice: (msg, isErr) => notices.push({ msg, isErr }),
  });

  const renderOptHook = () => invokeOptHook("useSidePromptOptimization", makeOptCtx());

  // 3a) 仅输入 `/optimize` 移除后为空：应提示先输入，不得发起优化请求
  sideDraft = { text: "/optimize", skills: [], fileMentions: [], inlineQuotes: [] };
  let optView = renderOptHook();
  autoModelMod.setPendingSlashPromptOptimizationText("");
  optView.onTriggerPromptOptimization();
  await Promise.resolve();
  assert.equal(optRequests.length, 0, "移除 /optimize 后正文为空不得发送优化请求");
  assert.ok(
    notices.some(n => n.msg.includes("请先输入需要优化的提示词")),
    "空正文应提示先输入需要优化的提示词",
  );

  // 3b) 正文含 `/optimize`：消费待优化正文，触发后下一帧 draft 提交为移除后的文本不得自取消
  sideDraft = { text: "帮我优化这段话 /optimize", skills: [], fileMentions: [], inlineQuotes: [] };
  optView = renderOptHook();
  autoModelMod.setPendingSlashPromptOptimizationText("帮我优化这段话");
  optView.onTriggerPromptOptimization();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(optRequests.length, 1, "应立即发起提示词优化请求");
  assert.equal(optRequests[0].input, "帮我优化这段话", "发送到服务端的正文必须已移除 /optimize");
  assert.equal(savedDrafts.at(-1), "帮我优化这段话", "落盘草稿必须为移除 /optimize 后的正文");
  assert.equal(cancelCalls.length, 0, "同帧不得误触发自取消");

  // 模拟下一帧 React 提交新 draft（已移除 /optimize），触发 syncView()
  sideDraft = { ...sideDraft, text: "帮我优化这段话" };
  optView = renderOptHook();
  assert.equal(cancelCalls.length, 0, "下一帧 syncView 不得因旧签名残留误取消在途优化");
  assert.equal(optView.promptOptimization.status, "loading", "在途优化状态必须保持 loading");

  // 3c) 优化完成：applyDraft 同步刷新 ctxRef.current.draft，在 React 重渲染前 notifyHosts 不得误判改稿清空 applied/canUndo 态
  resolveOpt({ status: "completed", text: "请优化这段话并补充示例", totalTokens: 36 });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sideDraft.text, "请优化这段话并补充示例");
  optView = renderOptHook();
  assert.equal(optView.promptOptimization.status, "applied", "优化完成后必须保留 applied 态");
  assert.equal(optView.promptOptimization.canUndo, true, "优化完成后必须保留可恢复原提示词态");

  optHarness.unmount();
  optStateMod.clearPromptOptimizations({ notifyServer: false });
  autoModelMod.setPendingSlashPromptOptimizationText(null);
});

test("[UI-017] 侧边会话接入 fastMode 与 onToggleFastMode：Codex GPT 模型可切换、失败核对重载、非 Codex 或不支持模型隐藏", async () => {
  // 1) 核对 SideSessionView.tsx 向 SideConversationPane 透传 fastMode 与 onToggleFastMode
  const sideAst = parseSourceAst(path.join(READER_DIR, "SideSessionView.tsx"));
  const sidePaneEl = findAstNodes(sideAst.program, n => n.type === "JSXOpeningElement" && jsxNameOfNode(n.name) === "SideConversationPane")[0];
  assert.ok(sidePaneEl, "SideSessionView 必须渲染 SideConversationPane");
  for (const propName of ["fastMode", "onToggleFastMode"]) {
    assert.ok(getJsxOpeningAttr(sidePaneEl, propName), `SideSessionView 必须向 SideConversationPane 透传 ${propName}`);
  }

  // 2) 运行时验证 useSideFastMode
  const ingestedMeta = [];
  let mockNativeConnectionVersion = 0;
  const connListeners = new Set();
  const { harness: fastHarness, invokeHook: invokeFastHook } = await createSideHooksHarness(["useSideFastMode"], {
    coreStateStore: {
      subscribe: fn => {
        connListeners.add(fn);
        return () => connListeners.delete(fn);
      },
    },
    getNativeConnectionVersion: () => mockNativeConnectionVersion,
    workspaceStores: {
      threadLive: {
        getState: () => ({
          ingestThreadMeta: (tid, patch) => ingestedMeta.push({ tid, patch }),
        }),
      },
    },
  });
  assert.equal(typeof fastHarness.exports.useSideFastMode, "function", "SideSessionViewHooks 必须导出 useSideFastMode");

  const gptModels = [{ id: "gpt-5.4", model: "gpt-5.4", displayName: "GPT-5.4", supportsFastMode: true }];
  const makeCodexSnap = (overrides = {}) => ({
    instanceId: "codex:local",
    backend: "codex",
    models: gptModels,
    defaultModel: "gpt-5.4",
    defaultReasoningEffort: "medium",
    ultraReasoningEnabled: true,
    fastModeAvailability: { available: true, reason: "" },
    fastModelAliases: null,
    loadedAt: Date.now(),
    ...overrides,
  });
  let cachedSnap = makeCodexSnap();
  const modelListeners = new Set();
  const loadModelsCalls = [];
  const setFastCalls = [];
  const reloadThreadCalls = [];
  const notices = [];
  let resolveSetFast = null;
  let rejectSetFast = null;
  let resolveLoadModels = null;

  const mockComposer = {
    catalog: {
      peekCachedModels: () => cachedSnap,
      subscribeModelHydrated: () => () => {},
    },
    subscribeModelCatalog: fn => {
      modelListeners.add(fn);
      return () => modelListeners.delete(fn);
    },
    getModelLoadError: () => "",
    loadModels: params => {
      loadModelsCalls.push(params);
      return new Promise(resolve => {
        resolveLoadModels = resolve;
      });
    },
    setFastMode: (tid, enabled, extra) => {
      setFastCalls.push({ tid, enabled, extra });
      return new Promise((resolve, reject) => {
        resolveSetFast = resolve;
        rejectSetFast = reject;
      });
    },
  };

  const baseParams = {
    composer: mockComposer,
    authScope: "scope-ui017",
    capabilities: { fastMode: true, serviceFastMode: true },
    backend: "codex",
    instanceId: "codex:local",
    threadId: "side-codex-1",
    selectedModelId: "gpt-5.4",
    models: gptModels,
    threadFastMode: false,
    visible: true,
    connected: true,
    readOnly: false,
    busySending: false,
    hasPendingReceipt: false,
    onReloadThread: async tid => {
      reloadThreadCalls.push(tid);
    },
    onNotice: (msg, isErr) => notices.push({ msg, isErr }),
  };

  // 2a) Codex GPT 模型就绪态：可见、未开启、可切换，提交中置 saving/loading/disabled，成功后写回状态与 threadLiveStore
  let view = invokeFastHook("useSideFastMode", baseParams);
  assert.ok(view.fastMode, "Codex GPT 侧边会话必须展示 Fast 开关");
  assert.equal(view.fastMode.visible, true);
  assert.equal(view.fastMode.enabled, false);
  assert.equal(view.fastMode.disabled, false);

  view.onToggleFastMode(true);
  assert.equal(setFastCalls.length, 1);
  assert.deepEqual(setFastCalls[0], {
    tid: "side-codex-1",
    enabled: true,
    extra: { backend: "codex", instanceId: "codex:local", model: "gpt-5.4", enabled: true },
  });
  view = invokeFastHook("useSideFastMode", baseParams);
  assert.equal(view.fastMode.saving, true, "写入期间 fastMode.saving 必须为 true");
  assert.equal(view.fastMode.disabled, true, "写入期间按钮必须禁用防连点");

  resolveSetFast({ threadId: "side-codex-1", model: "gpt-5.4", supported: true, enabled: true });
  await Promise.resolve();
  await Promise.resolve();
  view = invokeFastHook("useSideFastMode", baseParams);
  assert.equal(view.fastMode.enabled, true, "保存成功后侧边 Fast 状态必须切换为开启");
  assert.equal(view.fastMode.saving, false);
  assert.equal(view.fastMode.disabled, false);
  assert.deepEqual(ingestedMeta.at(-1), { tid: "side-codex-1", patch: { fastMode: true } });

  // 2b) 切换失败：提示错误原因，强刷模型目录并重载当前侧边会话，不假切状态
  view.onToggleFastMode(false);
  rejectSetFast(new Error("当前账号不支持 Fast"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  view = invokeFastHook("useSideFastMode", baseParams);
  assert.equal(view.fastMode.enabled, true, "切换失败后不得假切换为关闭");
  assert.ok(notices.some(n => n.isErr && n.msg.includes("当前账号不支持 Fast")));
  assert.equal(
    loadModelsCalls.some(c => c.forceReload === true),
    true,
    "切换失败后须强刷模型目录",
  );
  assert.deepEqual(reloadThreadCalls, ["side-codex-1"], "切换失败后须重载当前侧边会话");
  resolveLoadModels?.(cachedSnap);
  await Promise.resolve();

  // 2c) 目录声明不可用时：已开启态仍允许关闭（canDisable），未开启态禁用并展示原因且点击不发请求
  cachedSnap = { ...cachedSnap, fastModeAvailability: { available: false, reason: "仅限受支持订阅账号" } };
  for (const fn of modelListeners) fn("codex:local", false);
  view = invokeFastHook("useSideFastMode", baseParams);
  assert.equal(view.fastMode.disabled, false, "Fast 已开启但账号不可用时仍应允许点击关闭");
  assert.ok(view.fastMode.reason.includes("仅限受支持订阅账号"));
  const unavailOffView = invokeFastHook("useSideFastMode", { ...baseParams, threadId: "side-codex-unavail", threadFastMode: false });
  assert.equal(unavailOffView.fastMode.disabled, true, "未开启且目录不可用时按钮必须禁用");
  assert.ok(unavailOffView.fastMode.reason.includes("仅限受支持订阅账号"));
  const beforeCount = setFastCalls.length;
  unavailOffView.onToggleFastMode(true);
  assert.equal(setFastCalls.length, beforeCount, "不可用禁用态点击不得发出 setFastMode");

  // 2d) 非 Codex 或不支持模型隐藏 Fast
  const claudeView = invokeFastHook("useSideFastMode", { ...baseParams, backend: "claude", instanceId: "claude:local" });
  assert.equal(claudeView.fastMode, null, "Claude 侧边会话必须隐藏 Fast");

  // 2e) 冷缓存（peekCachedModels 为 null）时触发 loadModels 补拉并水合
  cachedSnap = null;
  const coldLoadStart = loadModelsCalls.length;
  const coldParams = { ...baseParams, threadId: "side-codex-2", threadFastMode: false };
  view = invokeFastHook("useSideFastMode", coldParams);
  assert.equal(loadModelsCalls.length, coldLoadStart + 1, "侧边 Codex 冷缓存须主动拉取模型目录以确定 Fast 可用性");
  assert.equal(view.fastMode.loading, true);
  const loadedSnap = makeCodexSnap();
  cachedSnap = loadedSnap;
  resolveLoadModels(loadedSnap);
  await Promise.resolve();
  await Promise.resolve();
  view = invokeFastHook("useSideFastMode", coldParams);
  assert.equal(view.fastMode.loading, false);
  assert.equal(view.fastMode.disabled, false);

  // 2f) 验收回归（C-P6）：连接重连后 nativeConnectionVersion > 0 且快照带新连接代次 fastModeOwner 时，侧边 Fast 不得因硬编码 0 卡死加载态
  mockNativeConnectionVersion = 3;
  cachedSnap = makeCodexSnap({
    fastModeOwner: JSON.stringify(["scope-ui017", "codex:local", 3]),
  });
  for (const fn of connListeners) fn();
  for (const fn of modelListeners) fn("codex:local", false);
  view = invokeFastHook("useSideFastMode", baseParams);
  assert.equal(view.fastMode.loading, false, "C-P6：连接重连代次非 0 且快照 owner 匹配时，不得卡在加载禁用态");
  assert.equal(view.fastMode.disabled, false, "C-P6：连接重连代次匹配时侧边 Fast 必须可点击");

  fastHarness.unmount();
});

test("[UI-041 / UI-009] MD/Diff 顶栏父级 inert 检查防自锁，目录标签页透传右键/菜单键/长按菜单且排除上级目录", async () => {
  // 1) 核对 ReaderContentViews / DiffDetailView 使用 !shell.parentElement?.closest("[inert]")，不得命中自身 inert
  const contentSrc = readFileSync(path.join(READER_DIR, "ReaderContentViews.tsx"), "utf8");
  const diffSrc = readFileSync(path.join(READER_DIR, "DiffDetailView.tsx"), "utf8");
  assert.match(contentSrc, /!shell\.parentElement\?\.closest\("\[inert\]"\)/);
  assert.doesNotMatch(contentSrc, /!shell\.closest\("\[inert\]"\)/);
  assert.match(diffSrc, /!shell\.parentElement\?\.closest\("\[inert\]"\)/);
  assert.doesNotMatch(diffSrc, /!shell\.closest\("\[inert\]"\)/);

  // 2) 核对 ReaderTabContentDispatcher -> FileDetailView -> DirectoryPreviewBody 全链路透传右键与预取回调
  const dispatcherAst = parseSourceAst(path.join(READER_DIR, "ReaderTabContentDispatcher.tsx"));
  const fileDetailEl = findAstNodes(dispatcherAst.program, n => n.type === "JSXOpeningElement" && jsxNameOfNode(n.name) === "FileDetailView")[0];
  assert.ok(fileDetailEl, "ReaderTabContentDispatcher 必须渲染 FileDetailView");
  for (const propName of ["onItemContextMenu", "onItemHoverPrefetch", "onItemImmediatePrefetch", "onItemHoverCancel"]) {
    assert.ok(getJsxOpeningAttr(fileDetailEl, propName), `ReaderTabContentDispatcher 必须向 FileDetailView 透传 ${propName}`);
  }
  const contentAst = parseSourceAst(path.join(READER_DIR, "ReaderContentViews.tsx"));
  const dirBodyEl = findAstNodes(contentAst.program, n => n.type === "JSXOpeningElement" && jsxNameOfNode(n.name) === "DirectoryPreviewBody")[0];
  assert.ok(dirBodyEl, "FileDetailView 必须渲染 DirectoryPreviewBody");
  for (const propName of ["onItemContextMenu", "onItemHoverPrefetch", "onItemImmediatePrefetch", "onItemHoverCancel", "sourceThreadId", "sourceProjectId"]) {
    assert.ok(getJsxOpeningAttr(dirBodyEl, propName), `FileDetailView 必须向 DirectoryPreviewBody 透传 ${propName}`);
  }

  // 3) 渲染真实 DirectoryPreviewBody + createWorkspaceRowContextGesture 验证右键/菜单键/长按/悬停预取，并排除 `..` 与 unsupported
  const [readerCtrlMod, storeHelpersMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStoreHelpers.ts"),
  ]);
  const dirHarness = await createTsxHarness("ReaderContentViewsParts.tsx", ["DirectoryPreviewBody"], {
    ...readerStoreMod,
    ...storeHelpersMod,
    parseFileWindowRequestError: readerCtrlMod.parseFileWindowRequestError,
    FileIcon: Object.assign(props => ({ type: "FileIcon", props }), { displayName: "FileIcon" }),
    FileEntryTrailingMeta: Object.assign(props => ({ type: "FileEntryTrailingMeta", props }), { displayName: "FileEntryTrailingMeta" }),
    useWorkspaceRowGesture: callbacks => readerCtrlMod.createWorkspaceRowContextGesture(callbacks),
  });

  const contextMenus = [];
  const hoverPrefetches = [];
  const immediatePrefetches = [];
  let hoverCancels = 0;
  const openedLinks = [];
  const tree = dirHarness.render("DirectoryPreviewBody", {
    fileData: {
      path: "dist/release",
      root: "E:/workspace/external-repo",
      previewKind: "directory",
      directoryEntries: [
        { path: "dist/release/win-unpacked", name: "win-unpacked", isDirectory: true, kind: "directory" },
        { path: "dist/release/setup.exe", name: "setup.exe", isDirectory: false, kind: "file", size: 4096 },
        { path: "dist/release/pipe.sock", name: "pipe.sock", isDirectory: false, kind: "unsupported" },
      ],
    },
    tabPath: "E:/workspace/external-repo/dist/release",
    sourceThreadId: "t-ui009",
    sourceProjectId: "p-ui009",
    onOpenFileLink: p => openedLinks.push(p),
    onItemContextMenu: (_ev, target) => contextMenus.push(target),
    onItemHoverPrefetch: target => hoverPrefetches.push(target),
    onItemImmediatePrefetch: target => immediatePrefetches.push(target),
    onItemHoverCancel: () => {
      hoverCancels += 1;
    },
  });
  dirHarness.flushEffects();

  const buttons = dirHarness.findAll(tree, n => n.type === "button");
  const parentBtn = buttons.find(b => dirHarness.textOf(b).includes(".."));
  const subDirBtn = buttons.find(b => dirHarness.textOf(b).includes("win-unpacked"));
  const fileBtn = buttons.find(b => dirHarness.textOf(b).includes("setup.exe"));
  const unsupportedBtn = buttons.find(b => dirHarness.textOf(b).includes("pipe.sock"));
  assert.ok(parentBtn && subDirBtn && fileBtn && unsupportedBtn, "应渲染上级目录、子目录、文件与不支持项");

  // `..` 与 unsupported 不绑上下文菜单与手势
  assert.equal(parentBtn.props.onContextMenu, undefined, "上级目录 `..` 不得绑定右键菜单");
  assert.equal(parentBtn.props.onKeyDown, undefined, "上级目录 `..` 不得绑定菜单键手势");
  assert.equal(parentBtn.props.onPointerDown, undefined, "上级目录 `..` 不得绑定长按手势");
  assert.equal(unsupportedBtn.props.onContextMenu, undefined, "unsupported 条目不得绑定右键菜单");

  // 右键子目录与文件（R36-4：外部 fileData.root 下 ctxTarget.path 必须与左键 targetPath 同源，不丢 root）
  let prevented = 0;
  const fakeEvent = extra => ({
    clientX: 120,
    clientY: 220,
    button: 2,
    pointerType: "mouse",
    currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) },
    preventDefault: () => {
      prevented += 1;
    },
    stopPropagation: () => {},
    ...extra,
  });
  subDirBtn.props.onContextMenu(fakeEvent());
  fileBtn.props.onContextMenu(fakeEvent());
  assert.equal(contextMenus.length, 2, "子目录与文件右键均必须触发 onItemContextMenu");
  assert.deepEqual(contextMenus[0], {
    kind: "directory",
    path: "E:/workspace/external-repo/dist/release/win-unpacked",
    absolutePath: "E:/workspace/external-repo/dist/release/win-unpacked",
    sourceThreadId: "t-ui009",
    sourceProjectId: "p-ui009",
  });
  assert.deepEqual(contextMenus[1], {
    kind: "file",
    path: "E:/workspace/external-repo/dist/release/setup.exe",
    absolutePath: "E:/workspace/external-repo/dist/release/setup.exe",
    sourceThreadId: "t-ui009",
    sourceProjectId: "p-ui009",
    size: 4096,
  });

  // 键盘菜单键（ContextMenu / Shift+F10）
  fileBtn.props.onKeyDown(fakeEvent({ key: "ContextMenu" }));
  subDirBtn.props.onKeyDown(fakeEvent({ key: "F10", shiftKey: true }));
  assert.equal(contextMenus.length, 4, "ContextMenu 与 Shift+F10 必须触发目录项上下文菜单");
  assert.ok(prevented >= 2);

  // 悬停预取与右键按下即时预取（仅文件，不对目录发文件应用预取，且路径携带外部 root）
  hoverCancels = 0;
  fileBtn.props.onPointerEnter(fakeEvent({ pointerType: "mouse" }));
  subDirBtn.props.onPointerEnter(fakeEvent({ pointerType: "mouse" }));
  fileBtn.props.onPointerLeave();
  assert.equal(hoverPrefetches.length, 1);
  assert.equal(hoverPrefetches[0].path, "E:/workspace/external-repo/dist/release/setup.exe");
  assert.equal(hoverCancels, 1);
  fileBtn.props.onPointerDown(fakeEvent({ pointerType: "mouse", button: 2 }));
  subDirBtn.props.onPointerDown(fakeEvent({ pointerType: "mouse", button: 2 }));
  assert.equal(immediatePrefetches.length, 1);
  assert.equal(immediatePrefetches[0].path, "E:/workspace/external-repo/dist/release/setup.exe");

  // 正常点击仍按真实根目录路径打开文件与子目录
  fileBtn.props.onClick(fakeEvent({ button: 0 }));
  assert.deepEqual(openedLinks, ["E:/workspace/external-repo/dist/release/setup.exe"]);

  dirHarness.unmount();
});

test("阶段 3.7（3.7-1）：readerStageMachine 解耦外壳挂载与非空重载荷分帧，修复异步到达/缓存回填旁路失效并支持关签与减动效清理", async () => {
  const stageModPath = path.join(READER_DIR, "readerStageMachine.ts");
  const stageSrc = readFileSync(stageModPath, "utf8");
  assert.ok(stageSrc.split("\n").length < 300, `readerStageMachine.ts 必须严格 < 300 行，实际 ${stageSrc.split("\n").length}`);

  const stageMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStageMachine.ts");
  const { createReaderStageMachine, pruneStageTokenSet, resolveHeavyPayloadSignature } = stageMod;

  const heavyText = "const x = 1;\n".repeat(1800);
  const heavyDiff = "+const a = 1;\n-const a = 0;\n".repeat(700);
  const heavyChanges = Array.from({ length: 150 }, (_, i) => ({
    path: `src/f-${i}.ts`,
    section: "unstaged",
    status: "M",
  }));
  const makeFileTab = (id, fileData, loadState = fileData ? "ready" : "loading") => ({
    id,
    kind: "file",
    scopeKey: "thread:s37",
    path: "src/heavy.ts",
    title: "heavy.ts",
    loadState,
    fileData,
  });
  const makeDiffTab = (id, diffData) => ({
    id,
    kind: "diff",
    scopeKey: "thread:s37",
    path: "src/heavy.ts",
    section: "unstaged",
    title: "heavy.ts",
    loadState: diffData ? "ready" : "loading",
    diffData,
  });
  const makeChangesTab = (id, changesData) => ({
    id,
    kind: "changes",
    scopeKey: "thread:s37",
    path: "",
    title: "变更",
    loadState: changesData ? "ready" : "loading",
    changesData,
  });

  const machine = createReaderStageMachine();
  let committed = new Set();
  const runPlan = (tabs, activeTabId, { slide = false, reducedMotion = false } = {}) =>
    machine.planDesktopContent({
      entries: tabs.map(tab => ({ scopeKey: "thread:s37", tab })),
      activeScopeKey: "thread:s37",
      activeTabId,
      isDesktopOpeningSlide: slide,
      reducedMotion,
      canUseRaf: true,
      committedStageTokens: committed,
    });

  // 1) 面板已开（非滑入）：首帧 fileData=null 只挂外壳，不得标为已挂载重载荷；异步 20 KiB 数据到达时首帧走骨架、次帧走全量
  const f1Empty = makeFileTab("tab-f1", null, "loading");
  const p0 = runPlan([f1Empty], "tab-f1");
  assert.equal(p0.entries.length, 1);
  assert.equal(p0.entries[0].staged, false);
  assert.equal(p0.pendingStageTokens.length, 0);

  const f1Ready = makeFileTab("tab-f1", { path: "src/heavy.ts", text: heavyText, revision: "rev-1" });
  assert.ok(resolveHeavyPayloadSignature(f1Ready), "≥16 KiB 文件必须返回非空重载荷签名");
  const p1 = runPlan([f1Ready], "tab-f1");
  assert.equal(p1.entries[0].staged, true, "异步重载荷首次到达必须先进入第 1 帧骨架态");
  assert.equal(p1.entries[0].tab.fileData, null, "第 1 帧骨架态不得挂载重型 fileData");
  assert.equal(p1.entries[0].tab.loadState, "loading");
  assert.equal(p1.pendingStageTokens.length, 1);

  // 模拟次帧 rAF 提交令牌
  committed = new Set([...committed, ...p1.pendingStageTokens]);
  const p2 = runPlan([f1Ready], "tab-f1");
  assert.equal(p2.entries[0].staged, false, "次帧 rAF 到达后必须直出完整载荷");
  assert.equal(p2.entries[0].tab.fileData?.text.length, heavyText.length);

  // 已挂载重载荷后的静默更新/增量分页不得退回骨架闪烁
  const f1Updated = makeFileTab("tab-f1", { path: "src/heavy.ts", text: `${heavyText}// extra\n`, revision: "rev-2" });
  const p3 = runPlan([f1Updated], "tab-f1");
  assert.equal(p3.entries[0].staged, false, "已挂载重载荷后的增量/静默更新不得退回骨架");
  assert.equal(p3.entries[0].tab.fileData?.revision, "rev-2");

  // 2) 桌面滑入期间新标签不挂内容，仅显加载占位；已保活的 tab-f1 面板重开滑入时不卸载
  const c1Ready = makeChangesTab("tab-c1", heavyChanges);
  const pSlide = runPlan([f1Updated, c1Ready], "tab-c1", { slide: true });
  assert.equal(pSlide.showSlideLoadingPlaceholder, true, "滑入期间新标签必须仅展示加载占位");
  assert.deepEqual(
    pSlide.entries.map(e => e.tab.id),
    ["tab-f1"],
    "滑入期间已保活标签保留、未挂新标签延后",
  );

  // 滑入落地后，150 项变更首帧挂页头/控制栏/骨架（changesData=undefined），次帧挂全量
  const pLand = runPlan([f1Updated, c1Ready], "tab-c1");
  const c1Land = pLand.entries.find(e => e.tab.id === "tab-c1");
  assert.equal(c1Land?.staged, true);
  assert.equal(c1Land?.tab.changesData, undefined, "重型变更列表第 1 帧须先挂骨架不挂 150 项");
  assert.equal(c1Land?.tab.loadState, "loading");

  // 3) 关签清理后，即使同 ID 或缓存同步回填（如 ChangesLruCache 命中 Diff）重开，仍走两帧分帧
  const d1 = makeDiffTab("tab-d1", { path: "src/heavy.ts", section: "unstaged", diffText: heavyDiff, revision: "rev-d1" });
  const pD1 = runPlan([d1], "tab-d1");
  assert.equal(pD1.entries[0].staged, true);
  committed = new Set([...committed, ...pD1.pendingStageTokens]);
  const pD2 = runPlan([d1], "tab-d1");
  assert.equal(pD2.entries[0].staged, false);

  // 关签：liveKeys 不含 tab-d1
  const liveAfterClose = new Set(["thread:s37::tab-f1"]);
  machine.pruneContentKeys(liveAfterClose);
  committed = pruneStageTokenSet(committed, liveAfterClose, false);
  const pDReopen = runPlan([d1], "tab-d1");
  assert.equal(pDReopen.entries[0].staged, true, "关签清理后缓存同步回填重开必须重新分帧");

  // 4) prefers-reduced-motion: reduce 立即直出且清空待提交令牌；authEpoch 变化清空状态机
  const pReduced = runPlan([d1], "tab-d1", { reducedMotion: true });
  assert.equal(pReduced.entries[0].staged, false, "减动效模式下必须直接挂载完整载荷");
  assert.equal(pruneStageTokenSet(new Set(["thread:s37::tab-f1\0sig"]), liveAfterClose, true).size, 0, "减动效须同步清空阶段令牌");
  assert.equal(machine.syncAuthEpoch(2), true);
  assert.equal(machine.syncAuthEpoch(2), false);

  // 5) 核对 WorkspaceReader.tsx 已接入 createReaderStageMachine、推栏展开前延迟显隐防强排，且行数不升（<= 1226）
  assert.equal(
    typeof stageMod.shouldDeferDesktopVisibleBeforeLayoutTransition,
    "function",
    "readerStageMachine 须导出 shouldDeferDesktopVisibleBeforeLayoutTransition",
  );
  assert.equal(
    stageMod.shouldDeferDesktopVisibleBeforeLayoutTransition({
      hasWindow: true,
      effectiveIsMobile: false,
      isScopeSwitching: false,
      sessionOpen: true,
      prevSessionOpen: false,
      panelOpen: false,
      panelTransitioning: false,
    }),
    true,
    "浏览器桌面端同会话展开（false -> true）在 useLayoutEffect 写入过渡前须延迟显隐避免触发 onLockAnchor 同步重排",
  );
  assert.equal(
    stageMod.shouldDeferDesktopVisibleBeforeLayoutTransition({
      hasWindow: false,
      effectiveIsMobile: false,
      isScopeSwitching: false,
      sessionOpen: true,
      prevSessionOpen: false,
      panelOpen: false,
      panelTransitioning: false,
    }),
    false,
    "SSR/无 window 环境不得延迟显隐",
  );
  assert.equal(
    stageMod.shouldDeferDesktopVisibleBeforeLayoutTransition({
      hasWindow: true,
      effectiveIsMobile: false,
      isScopeSwitching: false,
      sessionOpen: true,
      prevSessionOpen: false,
      panelOpen: true,
      panelTransitioning: true,
    }),
    false,
    "useLayoutEffect 提交 panelSnapshot 后必须立即显隐",
  );
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");
  assert.match(readerSrc, /\bcreateReaderStageMachine\b/, "WorkspaceReader.tsx 必须接入 createReaderStageMachine");
  assert.doesNotMatch(readerSrc, /\bmountedContentKeysRef\b/, "WorkspaceReader.tsx 须删除旧合并式 mountedContentKeysRef 旁路");
  assert.ok(readerSrc.split("\n").length <= 1226, `WorkspaceReader.tsx 行数只降不升（<= 1226），实际 ${readerSrc.split("\n").length}`);
});

test("阶段 3.7（3.7-4）：KeepAliveContentTabSlot 真 display:none 与恢复滚动、FileDetailView useLayoutEffect 同步上色与隐藏态防 0 回写、readerLiveRefresh 260ms 推栏避让与 claude/history/updated 过滤", async t => {
  // 1) KeepAliveContentTabSlot：!visible 去掉 .flex 与 absolute inset-0 改为 hidden contain-layout，切回恢复包含 .elves-pierre-diff-scroller 在内的滚动容器
  const dispatcherSrc = readFileSync(path.join(READER_DIR, "ReaderTabContentDispatcher.tsx"), "utf8");
  assert.ok(dispatcherSrc.split("\n").length <= 900, `ReaderTabContentDispatcher.tsx 须 <= 900 行，实际 ${dispatcherSrc.split("\n").length}`);
  const layoutEffects = [];
  const slotRefObj = { current: null };
  let refIdx = 0;
  const refs = [slotRefObj, { current: false }];
  const slotH = await createTsxHarness("ReaderTabContentDispatcher.tsx", ["KeepAliveContentTabSlot", "areKeepAliveContentEntryPropsEqual"], {
    cn: (...args) => args.filter(Boolean).join(" "),
    memo: fn => fn,
    useRef: init => {
      const r = refs[refIdx] ?? { current: init };
      refs[refIdx] = r;
      refIdx += 1;
      return r;
    },
    useLayoutEffect: fn => {
      layoutEffects.push(fn);
    },
  });
  const { KeepAliveContentTabSlot, areKeepAliveContentEntryPropsEqual } = slotH.exports;
  const baseEntry = { entryKey: "k1", scopeKey: "thread:s37", tab: { id: "t1" }, visible: false, active: false, onCloseTab: () => {} };
  assert.equal(areKeepAliveContentEntryPropsEqual(baseEntry, { ...baseEntry, onCloseTab: () => {} }), true, "隐藏态保活标签回调引用变动时仍须跳过重渲染");
  assert.equal(
    areKeepAliveContentEntryPropsEqual({ ...baseEntry, visible: true, active: true }, { ...baseEntry, visible: true, active: true }),
    true,
    "可见且属性与回调稳定时过渡结束须跳过重渲染",
  );
  assert.equal(areKeepAliveContentEntryPropsEqual(baseEntry, { ...baseEntry, visible: true }), false, "可见性变化时必须触发重渲染");
  refIdx = 0;
  const hiddenTree = KeepAliveContentTabSlot({ scopeKey: "thread:s37", tabId: "t-diff", scrollTop: 240, visible: false, children: null });
  const hiddenTokens = classTokensFromText(hiddenTree.props.className);
  assert.equal(hiddenTree.props.hidden, true);
  assert.equal(hiddenTokens.has("hidden"), true, "隐藏保活槽必须带 hidden 类（display:none）");
  assert.equal(hiddenTokens.has("contain-layout"), true, "隐藏保活槽必须带 contain-layout");
  assert.equal(hiddenTokens.has("flex"), false, "隐藏保活槽不得保留 .flex 覆盖 hidden");
  assert.equal(hiddenTokens.has("absolute"), false, "隐藏保活槽不得保留 absolute");
  assert.equal(hiddenTokens.has("inset-0"), false, "隐藏保活槽不得保留 inset-0");

  // 模拟 visible: false -> true，验证恢复选择器覆盖 .elves-pierre-diff-scroller
  const fakeDiffScroller = { scrollTop: 0 };
  let queriedSelector = "";
  slotRefObj.current = {
    querySelector: sel => {
      queriedSelector = sel;
      return sel.includes(".elves-pierre-diff-scroller") ? fakeDiffScroller : null;
    },
  };
  layoutEffects.length = 0;
  refIdx = 0;
  KeepAliveContentTabSlot({ scopeKey: "thread:s37", tabId: "t-diff", scrollTop: 240, visible: true, children: null });
  for (const fn of layoutEffects) fn();
  assert.ok(queriedSelector.includes(".elves-pierre-diff-scroller"), "恢复滚动选择器必须包含 .elves-pierre-diff-scroller");
  assert.equal(fakeDiffScroller.scrollTop, 240, "visible: false -> true 时必须精准恢复 scrollTop");

  // 1b) workspace-app.css：推栏控制变量须声明 @property { inherits: false } 防止加减过渡类时全树重算样式
  const workspaceSheet = loadHarnessCss();
  for (const prop of ["--workspace-reader-width", "--reader-track-duration", "--reader-track-ease", "--sidebar-track-duration", "--sidebar-track-ease"]) {
    assert.ok(
      workspaceSheet.getProperties(prop).some(entry => entry.declarations.get("inherits") === "false"),
      `${prop} 须注册为 inherits: false`,
    );
  }

  // 2) ReaderContentViews.tsx：highlightDriver.subscribe 与 highlightDriver.sync 必须改用 useLayoutEffect；隐藏态滚动忽略 0 回写；行数 <= 899
  const contentParsed = parseSourceAst(path.join(READER_DIR, "ReaderContentViews.tsx"));
  assert.ok(contentParsed.lineCount <= 899, `ReaderContentViews.tsx 行数必须 <= 899，实际 ${contentParsed.lineCount}`);
  const highlightSyncHooks = findAstNodes(
    contentParsed.program,
    n =>
      n.type === "CallExpression" &&
      n.callee?.type === "Identifier" &&
      (n.callee.name === "useEffect" || n.callee.name === "useLayoutEffect") &&
      hasAstNode(
        n,
        c =>
          c.type === "CallExpression" &&
          c.callee?.type === "MemberExpression" &&
          c.callee.object?.name === "highlightDriver" &&
          (c.callee.property?.name === "subscribe" || c.callee.property?.name === "sync"),
      ),
  );
  assert.equal(highlightSyncHooks.length, 2, "ReaderContentViews.tsx 须包含 subscribe 与 sync 两处 highlightDriver 钩子");
  assert.ok(
    highlightSyncHooks.every(n => n.callee.name === "useLayoutEffect"),
    "highlightDriver.subscribe 与 highlightDriver.sync 必须使用 useLayoutEffect 在首帧绘制前同步上色",
  );

  // 验证 FileDetailView 隐藏态滚动（clientHeight === 0 或 closest('[hidden]')）绝不回写 0
  const scrollWrites = [];
  const fakeScrollEl = { scrollTop: 0, clientHeight: 0, scrollHeight: 1200, closest: () => null };
  const fileViewH = await createFileDetailViewHarness({
    useVirtualizer: () => ({ getTotalSize: () => 200, getVirtualItems: () => [], measure() {}, measureElement() {}, scrollToIndex() {} }),
    useTextIndex: () => ({ length: 10, widest: 0, pending: false, get: () => "line" }),
    useRestoredScrollTop: (_id, _top, onChange) => ({ ref: { current: fakeScrollEl }, handleScroll: () => onChange(fakeScrollEl.scrollTop) }),
    renderVirtualSourceCodeView: () => ({ type: "div", props: {} }),
  });
  const tree = fileViewH.render("FileDetailView", {
    tab: {
      id: "tab-file-s37",
      kind: "file",
      scopeKey: "thread:s37",
      path: "src/app.ts",
      title: "app.ts",
      loadState: "ready",
      scrollTop: 320,
      viewMode: "source",
      wrapLines: false,
      fileData: { path: "src/app.ts", text: "const a = 1;\n".repeat(10) },
    },
    visible: false,
    onChangeViewMode: () => {},
    onToggleWrapLines: () => {},
    onScrollTopChange: top => scrollWrites.push(top),
  });
  const scrollContainer = fileViewH.find(tree, n => typeof n?.props?.onScroll === "function");
  assert.ok(scrollContainer, "FileDetailView 必须渲染带 onScroll 的滚动容器");
  // clientHeight === 0 时忽略 0 回写
  fakeScrollEl.scrollTop = 0;
  fakeScrollEl.clientHeight = 0;
  scrollContainer.props.onScroll();
  assert.deepEqual(scrollWrites, [], "隐藏态 clientHeight === 0 时不得回写 scrollTop=0");
  // closest('[hidden]') 非空时同样忽略
  fakeScrollEl.clientHeight = 500;
  fakeScrollEl.closest = sel => (sel === "[hidden]" ? {} : null);
  scrollContainer.props.onScroll();
  assert.deepEqual(scrollWrites, [], "处于 [hidden] 祖先下时不得回写 scrollTop");
  // 可见态正常回写
  fakeScrollEl.closest = () => null;
  fakeScrollEl.scrollTop = 320;
  scrollContainer.props.onScroll();
  assert.deepEqual(scrollWrites, [320], "可见态滚动必须正常回写 scrollTop");
  fileViewH.unmount();

  // 3) readerLiveRefresh.ts：< 300 行、展开推栏 260ms 窗口避让 + claude/history/updated 载荷精准过滤
  const liveRefreshPath = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/runtime/readerLiveRefresh.ts");
  const liveRefreshSrc = readFileSync(liveRefreshPath, "utf8");
  assert.ok(liveRefreshSrc.split("\n").length < 300, `readerLiveRefresh.ts 必须严格 < 300 行，实际 ${liveRefreshSrc.split("\n").length}`);
  const { createReaderLiveRefresh } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerLiveRefresh.ts");

  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const store = readerStoreMod.createReaderStore({ storage: null });
    store.getState().setActiveSessionScope("thread:cl-1");
    const { tab } = store.getState().openTab({
      kind: "changes",
      loadState: "ready",
      changesData: [{ path: "src/a.ts", section: "unstaged", status: "M" }],
    });
    store.getState().setPanelOpen(false, "thread:cl-1");

    const readCalls = [];
    const flushMicrotasks = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    const live = createReaderLiveRefresh(store, async (_scope, targetTab, _signal, fresh) => {
      readCalls.push({ tabId: targetTab.id, fresh, at: Date.now() });
    });
    live.start();
    try {
      // A) 展开面板：260ms 推栏窗口内（含原 250ms 处）不得触发静默核对，窗口结束后合并核对 1 次
      store.getState().setPanelOpen(true, "thread:cl-1");
      t.mock.timers.tick(255);
      await flushMicrotasks();
      assert.equal(readCalls.length, 0, "展开推栏 260ms 窗口内（255ms 处）不得触发静默核对");
      t.mock.timers.tick(300);
      await flushMicrotasks();
      assert.equal(readCalls.length, 1, "展开推栏窗口结束后必须补齐 1 次静默核对");
      assert.equal(readCalls[0].tabId, tab.id);

      // B) claude/history/updated 过滤：metadataOnly=true 跳过、纯文本流式不刷、mutatingItems 指纹变化/状态变化/completed 必刷
      const pushClaude = async (items, { statusType = "active", metadataOnly = false, completed = false, tickMs = 260 } = {}) => {
        live.notify({
          method: "claude/history/updated",
          params: { threadId: "cl-1", metadataOnly, completed, thread: { status: { type: statusType } }, turns: items ? [{ id: "turn-1", items }] : [] },
        });
        t.mock.timers.tick(tickMs);
        await flushMicrotasks();
      };
      readCalls.length = 0;
      await pushClaude(null, { statusType: "idle", metadataOnly: true, completed: true, tickMs: 300 });
      assert.equal(readCalls.length, 0, "metadataOnly: true 的 claude/history/updated 必须跳过");

      for (const text of ["你", "你好", "你好世界"]) {
        live.notify({
          method: "claude/history/updated",
          params: {
            threadId: "cl-1",
            metadataOnly: false,
            completed: false,
            thread: { status: { type: "active" } },
            turns: [{ id: "turn-1", items: [{ id: "m1", type: "agentMessage", status: "inProgress", text }] }],
          },
        });
      }
      t.mock.timers.tick(300);
      await flushMicrotasks();
      assert.equal(readCalls.length, 0, "纯文本流式 claude/history/updated 不得触发变更列表重读");

      await pushClaude([
        { id: "c1", type: "commandExecution", status: "inProgress" },
        { id: "m1", type: "agentMessage", status: "inProgress", text: "执行中" },
      ]);
      assert.equal(readCalls.length, 1, "turns 内 mutatingItems 新增时必须触发静默核对");

      await pushClaude(
        [
          { id: "c1", type: "commandExecution", status: "inProgress" },
          { id: "m1", type: "agentMessage", status: "inProgress", text: "执行中续写" },
        ],
        { tickMs: 300 },
      );
      assert.equal(readCalls.length, 1, "mutatingItems 指纹未变化时不得重复刷新");

      await pushClaude([{ id: "c1", type: "commandExecution", status: "completed" }]);
      assert.equal(readCalls.length, 2, "mutatingItems 状态变化时必须触发静默核对");

      await pushClaude([{ id: "c1", type: "commandExecution", status: "completed" }], { statusType: "idle" });
      assert.equal(readCalls.length, 3, "thread.status.type 变化时必须触发静默核对");

      await pushClaude([{ id: "c1", type: "commandExecution", status: "completed" }], { statusType: "idle", completed: true });
      assert.equal(readCalls.length, 4, "completed: true 时必须触发静默核对");

      // C) 其余事件（如 workspace/changed、turn/diff/updated、turn/completed）保持 250ms 原实时性
      live.notify({ method: "workspace/changed", params: {} });
      t.mock.timers.tick(260);
      await flushMicrotasks();
      assert.equal(readCalls.length, 5, "workspace/changed 必须保持原实时性");

      // D) 阶段 3.7 [MUST-5]：含历史已完成工具轮次的 Claude 会话切签后首帧收到纯文本 claude/history/updated，绝不误触发变更列表重读
      store.getState().setActiveSessionScope("thread:cl-hist");
      store.getState().openTab({ kind: "changes", loadState: "ready", changesData: [{ path: "src/b.ts", section: "unstaged", status: "M" }] });
      t.mock.timers.tick(300);
      await flushMicrotasks();
      readCalls.length = 0;
      const oldCompletedTurn = {
        id: "turn-old-cmd",
        status: "completed",
        items: [{ id: "cmd-old", type: "commandExecution", status: "completed" }],
      };
      live.notify({
        method: "claude/history/updated",
        params: {
          threadId: "cl-hist",
          metadataOnly: false,
          completed: false,
          thread: { status: { type: "active" } },
          turns: [
            oldCompletedTurn,
            { id: "turn-live", status: "inProgress", items: [{ id: "msg-1", type: "agentMessage", status: "inProgress", text: "你好" }] },
          ],
        },
      });
      t.mock.timers.tick(300);
      await flushMicrotasks();
      assert.equal(readCalls.length, 0, "[MUST-5] 含历史已完成工具轮次的 Claude 会话首帧纯文本不得误触发重读");

      // E) 阶段 3.7 [MUST-5]：后端增量 changed_turns 分片交替推送（纯文本轮次与历史已完成轮次交替），不得因指纹翻转连续误刷
      for (const deltaTurns of [
        [{ id: "turn-live", status: "inProgress", items: [{ id: "msg-1", type: "agentMessage", status: "inProgress", text: "你好，继续" }] }],
        [oldCompletedTurn],
        [{ id: "turn-live", status: "inProgress", items: [{ id: "msg-1", type: "agentMessage", status: "inProgress", text: "你好，继续输出" }] }],
        [oldCompletedTurn],
      ]) {
        live.notify({
          method: "claude/history/updated",
          params: { threadId: "cl-hist", metadataOnly: false, completed: false, thread: { status: { type: "active" } }, turns: deltaTurns },
        });
        t.mock.timers.tick(260);
        await flushMicrotasks();
      }
      assert.equal(readCalls.length, 0, "[MUST-5] 增量 changed_turns 交替分片不得引发指纹翻转误触发重读");

      // 只有新活跃轮次真实新增 mutatingItems 时才触发核对
      live.notify({
        method: "claude/history/updated",
        params: {
          threadId: "cl-hist",
          metadataOnly: false,
          completed: false,
          thread: { status: { type: "active" } },
          turns: [{ id: "turn-live", status: "inProgress", items: [{ id: "fc-new", type: "fileChange", status: "inProgress" }] }],
        },
      });
      t.mock.timers.tick(260);
      await flushMicrotasks();
      assert.equal(readCalls.length, 1, "[MUST-5] 新活跃轮次新增 fileChange 时必须触发静默核对");
    } finally {
      live.stop();
    }
  } finally {
    t.mock.timers.reset();
  }
});

test("阶段 3.7（3.7-5）：E32 共享重负载夹具规格与 mock-harness-server workspaceChanges/workspaceDiffs 扩展验证", async () => {
  const e32Mod = await import("./experience/scenarios/e32.mjs");
  const { buildHeavyChangesFixture, buildHeavyCodeFileFixture, buildHeavyDiffFixture, buildHeavyMarkdownFixture, runE32 } = e32Mod;
  const { startMockHarnessServer } = await import("./parity/mock-harness-server.mjs");

  const changes = buildHeavyChangesFixture();
  assert.equal(changes.files.length, 150, "buildHeavyChangesFixture 必须返回 150 项变更");
  const sections = new Set(changes.files.map(f => f.section));
  assert.ok(sections.has("unstaged") && sections.has("staged") && sections.has("untracked"), "变更夹具须覆盖多分区的 unstaged/staged/untracked");

  const diffText = buildHeavyDiffFixture();
  const diffLines = diffText.split("\n");
  assert.ok(diffLines.length >= 1500, `buildHeavyDiffFixture 须至少 1,500 行，实际 ${diffLines.length}`);
  assert.ok((diffText.match(/^@@ /gm) || []).length >= 10, "Diff 夹具须包含多 Hunk");
  const parsedDiff = pierreDiffMod.parsePierreFileDiff(diffText, "src/heavy/engine-001.ts");
  assert.ok(parsedDiff && parsedDiff.hunks.length >= 10, "Diff 夹具必须能被 parsePierreFileDiff 完整解析");

  const codeText = buildHeavyCodeFileFixture();
  assert.equal(codeText.split("\n").length, 2000, "buildHeavyCodeFileFixture 须为 2,000 行 TS 代码");
  assert.ok(Buffer.byteLength(codeText, "utf8") >= 16 * 1024);

  const mdText = buildHeavyMarkdownFixture();
  assert.ok(Buffer.byteLength(mdText, "utf8") >= 40 * 1024, "buildHeavyMarkdownFixture 须 >= 40 KiB");

  // forceUnmeasured=true 必须返回 status=unmeasured（退出码 2 契约）
  const unmeasuredRes = await runE32({ assetRoot: path.join(REPO_ROOT, "assets/harness"), forceUnmeasured: true });
  assert.equal(unmeasuredRes.length, 1);
  assert.equal(unmeasuredRes[0].id, "E32");
  assert.equal(unmeasuredRes[0].status, "unmeasured");

  // 阶段 3.7 三模型复验（A-02）：measureWindowFrameGap 须识别 <2 帧采样失灵且不得遗漏跨 startT 边界的首个长帧间隔
  assert.equal(typeof e32Mod.measureWindowFrameGap, "function", "e32.mjs 须导出 measureWindowFrameGap");
  const missingGap = e32Mod.measureWindowFrameGap([{ t: 10 }, { t: 26 }, { t: 42 }], 200, 400);
  assert.equal(missingGap.frameCount, 0, "窗口外帧不得计入当前阶段帧数");
  assert.equal(missingGap.maxGapMs, null, "采样帧数 < 2 时必须返回 null 触发 unmeasured，严禁静默返 0 假通过");
  const crossBoundaryGap = e32Mod.measureWindowFrameGap([{ t: 100 }, { t: 190 }, { t: 206 }], 120, 220);
  assert.equal(crossBoundaryGap.frameCount, 2);
  assert.equal(crossBoundaryGap.maxGapMs, 90, "跨越 startT 边界的首个 90ms 长帧间隔必须计入 maxGapMs");

  // 阶段 3.7 三模型复验（A-05）：resolveWatchLoopText 仅对 antigravity 推栏场景启用循环续流，Codex/Claude 返 null 防崩溃与收尾掉字
  assert.equal(e32Mod.resolveWatchLoopText("toggle-diff", "antigravity", "AB"), "ABAB");
  assert.equal(e32Mod.resolveWatchLoopText("toggle-file", "antigravity", "AB"), "ABAB");
  assert.equal(e32Mod.resolveWatchLoopText("toggle-diff", "codex", "AB"), null, "Codex 不得启用 AGY 专属 loopText 派生");
  assert.equal(e32Mod.resolveWatchLoopText("toggle-diff", "claude", "AB"), null, "Claude 不得启用 AGY 专属 loopText 派生");
  assert.equal(e32Mod.resolveWatchLoopText("toggle-file", "codex", "AB"), null);
  assert.equal(e32Mod.resolveWatchLoopText("toggle-file", "claude", "AB"), null);
  assert.equal(e32Mod.resolveWatchLoopText("plain", "antigravity", "AB"), null);

  // mock-harness-server：支持 workspaceChanges / workspaceDiffs，缺省回退默认 2 条
  const mock = await startMockHarnessServer({ assetRoot: path.join(REPO_ROOT, "assets/harness") });
  const postJson = (apiPath, payload) =>
    fetch(`${mock.baseUrl}${apiPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }).then(r => r.json());
  try {
    const defaultChangesRes = await postJson("/api/workspace/changes", { threadId: "th-conv-rich" });
    assert.equal(defaultChangesRes.files.length, 2, "缺省 workspaceChanges 须回退默认 2 条");

    mock.setState({
      workspaceChanges: changes,
      workspaceDiffs: { "src/heavy/engine-001.ts": diffText },
    });
    const heavyChangesRes = await postJson("/api/workspace/changes", { threadId: "th-conv-rich" });
    assert.equal(heavyChangesRes.files.length, 150, "注入 workspaceChanges 后须返回 150 项");

    const heavyDiffRes = await postJson("/api/workspace/change", {
      threadId: "th-conv-rich",
      path: "src/heavy/engine-001.ts",
      section: "unstaged",
    });
    assert.equal(heavyDiffRes.diff, diffText, "注入 workspaceDiffs 后须返回 1,500 行自定义 Diff");
  } finally {
    await mock.close();
  }
});

test("阶段 3.7（空载热点 #4）：ReaderTabBar 按标签头元数据 memo 化，推栏滑入期间 loadTabData 更新载荷不触发 E9 中间帧 30 组件重算", async () => {
  const { createWorkspaceSsrLoader } = await import("./fixtures/logic-parity-test-helpers.mjs");
  const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
  let tabBarMod;
  try {
    const ssr = await getSsr();
    tabBarMod = await ssr.ssrLoadModule("/src/workspace/reader/ReaderTabBar.tsx");
  } finally {
    await closeSsr();
  }
  assert.equal(typeof tabBarMod.areReaderTabBarPropsEqual, "function", "ReaderTabBar.tsx 必须导出 areReaderTabBarPropsEqual 比较器");
  assert.equal(
    tabBarMod.ReaderTabBar?.$$typeof,
    Symbol.for("react.memo"),
    "ReaderTabBar 必须经 React.memo 包装以阻断推栏滑入期 loadState/filesData 回写引发的 15×2=30 组件重渲染",
  );

  const baseTab = {
    id: "tab-files-1",
    scopeKey: "thread:1",
    kind: "files",
    title: "文件",
    path: "",
    loadState: "idle",
    filesData: undefined,
    changesData: undefined,
    fileData: null,
    diffData: null,
    scrollTop: 0,
  };
  const noop = () => {};
  const propsIdle = {
    scopeKey: "thread:1",
    tabs: [baseTab],
    activeTabId: "tab-files-1",
    tabBarScrollLeft: 0,
    isDesktopClient: true,
    isAndroidContainer: false,
    toggleDetached: true,
    panelOpen: true,
    onSelectTab: noop,
    onCloseTab: noop,
    onCloseOtherTabs: noop,
    onCloseTabsToLeft: noop,
    onCloseTabsToRight: noop,
    onCloseAllTabs: noop,
    onHidePanel: noop,
    onScrollLeftChange: noop,
    onOpenLauncher: noop,
  };
  const propsLoading = {
    ...propsIdle,
    tabs: [{ ...baseTab, loadState: "loading" }],
  };
  const propsReady = {
    ...propsIdle,
    tabs: [{ ...baseTab, loadState: "ready", filesData: [{ name: "a.ts", path: "a.ts", kind: "file", size: 120 }] }],
  };
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(propsIdle, propsLoading),
    true,
    "loadState 从 idle 切至 loading 时标签头视觉不变，areReaderTabBarPropsEqual 必须返回 true 跳过重渲染",
  );
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(propsLoading, propsReady),
    true,
    "filesData 异步返回写入 ready 时标签头视觉不变，areReaderTabBarPropsEqual 必须返回 true 跳过重渲染",
  );
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(propsReady, { ...propsReady, tabs: [{ ...baseTab, title: "新标题" }] }),
    false,
    "标签标题变化时必须返回 false 触发更新",
  );
  assert.equal(tabBarMod.areReaderTabBarPropsEqual(propsReady, { ...propsReady, activeTabId: "tab-other" }), false, "激活标签切换时必须返回 false 触发更新");
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(propsReady, { ...propsReady, toggleDetached: false }),
    false,
    "toggleDetached 变化时必须返回 false 触发更新",
  );
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(propsReady, {
      ...propsReady,
      tabs: [{ ...baseTab, kind: "side", sideSessionData: { status: "running", waiting: false } }],
    }),
    false,
    "侧边会话状态徽标变化时必须返回 false 触发更新",
  );
});

test("阶段 3.7（MUST-R2-1）：areReaderTabBarPropsEqual 感知 task/subagent/side 标签头状态跳变，同时继续忽略正文载荷与 scrollTop 变化", async () => {
  const { createWorkspaceSsrLoader } = await import("./fixtures/logic-parity-test-helpers.mjs");
  const { getSsr, closeSsr } = createWorkspaceSsrLoader(REPO_ROOT);
  let tabBarMod;
  try {
    const ssr = await getSsr();
    tabBarMod = await ssr.ssrLoadModule("/src/workspace/reader/ReaderTabBar.tsx");
  } finally {
    await closeSsr();
  }

  const noop = () => {};
  const makeProps = tabs => ({
    scopeKey: "thread:1",
    tabs,
    activeTabId: tabs[0]?.id ?? null,
    tabBarScrollLeft: 0,
    isDesktopClient: true,
    isAndroidContainer: false,
    toggleDetached: false,
    panelOpen: true,
    onSelectTab: noop,
    onCloseTab: noop,
    onCloseOtherTabs: noop,
    onCloseTabsToLeft: noop,
    onCloseTabsToRight: noop,
    onCloseAllTabs: noop,
    onHidePanel: noop,
    onScrollLeftChange: noop,
    onPersistSideThread: noop,
    onOpenLauncher: noop,
  });

  // 1) 后台任务详情标签：taskDetailData.status running -> completed 须触发重渲染，避免顶栏图标永久卡在旋转 Spinner
  const taskRunningTab = {
    id: "tab-task-1",
    scopeKey: "thread:1",
    kind: "task",
    title: "任务详情",
    path: "",
    loadState: "ready",
    taskDetailData: { id: "tk-1", name: "cargo check", command: "cargo check", status: "running" },
    scrollTop: 0,
  };
  const taskCompletedTab = {
    ...taskRunningTab,
    taskDetailData: { ...taskRunningTab.taskDetailData, status: "completed" },
  };
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(makeProps([taskRunningTab]), makeProps([taskCompletedTab])),
    false,
    "taskDetailData.status 从 running 变为 completed 时必须返回 false 更新标签图标",
  );

  // 2) 子智能体标签：subagentData.status active -> completed 与 colorToken 变化均须触发重渲染
  const subagentActiveTab = {
    id: "tab-subagent-1",
    scopeKey: "thread:1",
    kind: "subagent",
    title: "Code Auditor",
    path: "",
    loadState: "ready",
    subagentData: { id: "sa-1", status: "active", colorToken: "#3b82f6" },
    scrollTop: 0,
  };
  const subagentCompletedTab = {
    ...subagentActiveTab,
    subagentData: { ...subagentActiveTab.subagentData, status: "completed" },
  };
  const subagentRecoloredTab = {
    ...subagentCompletedTab,
    subagentData: { ...subagentCompletedTab.subagentData, colorToken: "#10b981" },
  };
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(makeProps([subagentActiveTab]), makeProps([subagentCompletedTab])),
    false,
    "subagentData.status 从 active 变为 completed 时必须返回 false 更新子智能体图标",
  );
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(makeProps([subagentCompletedTab]), makeProps([subagentRecoloredTab])),
    false,
    "subagentData.colorToken 变化时必须返回 false 更新子智能体图标颜色",
  );

  // 3) 侧边会话标签：临时侧边升级持久侧边（ephemeral: true -> false）与关闭（closed: false -> true）均须刷新右键菜单
  const sideEphemeralTab = {
    id: "tab-side-1",
    scopeKey: "thread:1",
    kind: "side",
    title: "侧边排查",
    path: "",
    loadState: "ready",
    sideSessionData: {
      threadId: "side-1",
      status: "idle",
      waiting: false,
      canPersist: true,
      ephemeral: true,
      closed: false,
    },
    scrollTop: 0,
  };
  const sidePersistedTab = {
    ...sideEphemeralTab,
    sideSessionData: { ...sideEphemeralTab.sideSessionData, ephemeral: false },
  };
  const sideClosedTab = {
    ...sideEphemeralTab,
    sideSessionData: { ...sideEphemeralTab.sideSessionData, closed: true },
  };
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(makeProps([sideEphemeralTab]), makeProps([sidePersistedTab])),
    false,
    "sideSessionData.ephemeral 从 true 变为 false 后必须返回 false，清除右键菜单过期「转为持久侧边」项",
  );
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(makeProps([sideEphemeralTab]), makeProps([sideClosedTab])),
    false,
    "sideSessionData.closed 从 false 变为 true 后必须返回 false，避免右键菜单持有过期项",
  );

  // 4) 仅正文载荷（loadState/filesData/changesData/fileData/diffData/scrollTop）变化仍须返回 true，零损 E9 推栏帧预算
  const payloadBefore = {
    id: "tab-file-1",
    scopeKey: "thread:1",
    kind: "file",
    title: "app.ts",
    path: "src/app.ts",
    loadState: "loading",
    filesData: undefined,
    changesData: undefined,
    fileData: null,
    diffData: null,
    scrollTop: 0,
  };
  const payloadAfter = {
    ...payloadBefore,
    loadState: "ready",
    filesData: [{ name: "app.ts", path: "src/app.ts", kind: "file", size: 1024 }],
    changesData: { repos: [{ path: "", files: [] }] },
    fileData: { path: "src/app.ts", content: "export const x = 1;" },
    diffData: { path: "src/app.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" },
    scrollTop: 480,
  };
  assert.equal(
    tabBarMod.areReaderTabBarPropsEqual(makeProps([payloadBefore]), makeProps([payloadAfter])),
    true,
    "正文载荷与 scrollTop 变化不影响标签头，areReaderTabBarPropsEqual 仍必须返回 true",
  );
});

test("OPT-052（阶段 3.9-2）：SideSessionView 与 SubagentSessionView 接入容量 4 投影缓存且 tokenUsage/queue 刷新零重投影", async () => {
  const sideSrc = readFileSync(path.join(READER_DIR, "SideSessionView.tsx"), "utf8");
  const subSrc = readFileSync(path.join(READER_DIR, "SubagentSessionView.tsx"), "utf8");
  const cachePath = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/transcriptProjectionCache.ts");
  const cacheSrc = readFileSync(cachePath, "utf8");
  const cacheAst = parseSourceAst(cachePath).program;
  const sideAst = parseSourceAst(path.join(READER_DIR, "SideSessionView.tsx")).program;
  const subAst = parseSourceAst(path.join(READER_DIR, "SubagentSessionView.tsx")).program;

  // 1) SideSessionView 与 SubagentSessionView 经共享 useTranscriptProjectionCache(4)（内部 useRef + createTranscriptProjectionCache + 卸载 clear()/dispose()）接入缓存
  assert.match(cacheSrc, /useRef<TranscriptProjectionCache>\(cache\)/, "useTranscriptProjectionCache 必须经 useRef 持有缓存实例");
  assert.match(cacheSrc, /cacheRef\.current\.clear\(\)/, "useTranscriptProjectionCache 卸载清理必须调用 clear()");
  assert.match(sideSrc, /useSideTranscriptProjection\(/, "SideSessionView 必须经 useSideTranscriptProjection 接入容量 4 缓存");
  const hasCapacity4CacheCall = ast =>
    findAstNodes(
      ast,
      n =>
        n.type === "CallExpression" &&
        n.callee?.type === "Identifier" &&
        n.callee.name === "useTranscriptProjectionCache" &&
        n.arguments?.[0]?.type === "Literal" &&
        n.arguments[0].value === 4,
    ).length >= 1;
  assert.equal(hasCapacity4CacheCall(subAst), true, "SubagentSessionView 必须接入容量 4 的 useTranscriptProjectionCache(4)");
  assert.equal(hasCapacity4CacheCall(cacheAst), true, "useSideTranscriptProjection 必须接入容量 4 的 useTranscriptProjectionCache(4)");

  // 2) useSideTranscriptProjection 的 useMemo 依赖须从粗粒度 threadSlice 收窄为 turns/sessionPlan/order/hasOlder/windowMode(scopedConfirmed)/passiveActiveTurnId/passiveStartedAtMs
  const sideProjFn = findNamedFnOrVar(cacheAst, "useSideTranscriptProjection");
  assert.ok(sideProjFn, "transcriptProjectionCache 须导出 useSideTranscriptProjection");
  const sideMemoCall = findAstNodes(sideProjFn, n => n.type === "CallExpression" && n.callee?.name === "useMemo")[0];
  assert.ok(sideMemoCall, "useSideTranscriptProjection 须由 useMemo 计算");
  const depsArg = sideMemoCall.arguments?.[1];
  assert.equal(depsArg?.type, "ArrayExpression", "useSideTranscriptProjection useMemo 须带依赖数组");
  const depNames = depsArg.elements.map(el => (el?.type === "Identifier" ? el.name : null)).filter(Boolean);
  assert.equal(depNames.includes("threadSlice"), false, "侧边投影 useMemo 依赖禁止包含粗粒度 threadSlice");
  for (const field of ["turns", "sessionPlan", "order", "hasOlder", "passiveActiveTurnId", "passiveStartedAtMs", "scopedConfirmed"]) {
    assert.equal(depNames.includes(field), true, `侧边投影 useMemo 依赖须包含细粒度字段 ${field}`);
  }
  const sideViewLines = sideSrc.split(/\r?\n/).length;
  assert.ok(sideViewLines <= 900, `SideSessionView.tsx 行数须保持 <= 900，当前 ${sideViewLines}`);
  assert.equal(
    findAstNodes(sideAst, n => n.type === "CallExpression" && n.callee?.name === "projectSideTranscriptItems").length,
    0,
    "SideSessionView 不得再直接调用无缓存 projectSideTranscriptItems",
  );

  // 3) 行为级验证：已删除旧无缓存 projectSideTranscriptItems，侧边会话仅刷新 tokenUsage / queue 时容量 4 投影缓存 O(1) 返回同一 items 引用
  const [liveMod, projCacheMod, viewProjMod] = await Promise.all([
    importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/transcriptProjectionCache.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/workspaceViewProjectors.ts"),
  ]);
  assert.equal(
    viewProjMod.projectSideTranscriptItems,
    undefined,
    "已替换的旧无缓存函数 projectSideTranscriptItems 必须删除，侧边投影统一走 transcriptProjectionCache",
  );
  assert.equal(
    typeof projCacheMod.projectSideTranscriptWithCache,
    "function",
    "transcriptProjectionCache 须导出统一侧边投影纯入口 projectSideTranscriptWithCache",
  );
  const liveStore = liveMod.createThreadLiveStore();
  const sideCache = projCacheMod.createTranscriptProjectionCache(4, {
    subscribeEviction: listener => liveStore.getState().subscribeThreadEviction(listener),
  });
  const sideTid = "side-opt052-cache-1";
  const sideTurn = {
    id: "side-turn-1",
    status: "completed",
    items: [
      { id: "su-1", type: "userMessage", content: [{ type: "text", text: "侧边问题" }] },
      { id: "sa-1", type: "agentMessage", status: "completed", text: "侧边回复" },
    ],
  };
  try {
    liveStore.getState().ingestTurnsPatch(sideTid, { mode: "replace", turns: [sideTurn], order: ["side-turn-1"], hasOlder: false });
    const projectSideSlice = slice =>
      sideCache.project({
        authEpoch: 1,
        threadId: sideTid,
        creating: false,
        turns: slice?.turns,
        inlineError: null,
        projectOptions: {
          backend: "codex",
          threadId: sideTid,
          cwd: "E:\\repo",
          threadRunning: false,
          viewKind: "side",
          paneMode: "side",
          passiveActiveTurnId: slice?.thread?.passiveActiveTurnId ?? null,
          passiveStartedAtMs: slice?.thread?.passiveStartedAtMs ?? null,
          sessionPlan: slice?.sessionPlan,
          knownTurnIds: slice?.order ?? undefined,
          hasOlder: slice?.hasOlder === true,
        },
      });
    const slice1 = liveStore.getState().byThreadId[sideTid];
    const items1 = projectSideSlice(slice1);
    assert.equal(items1.length, 2);

    // 刷新 tokenUsage：threadSlice 换新引用但投影字段不变 -> O(1) 命中返回原 items 引用
    liveStore.getState().ingestThreadMeta(sideTid, { tokenUsage: { inputTokens: 2048, outputTokens: 512 }, bumpTokenUsageVersion: true });
    const slice2 = liveStore.getState().byThreadId[sideTid];
    assert.notEqual(slice2, slice1, "前置：tokenUsage 刷新会生成新 threadSlice 引用");
    const items2 = projectSideSlice(slice2);
    assert.equal(Object.is(items2, items1), true, "tokenUsage 刷新后侧边投影缓存必须 O(1) 返回原 items 引用");

    // 刷新 queue：threadSlice 再次换新引用 -> 依然 O(1) 命中返回原 items 引用
    liveStore.getState().ingestQueueSnapshot(sideTid, {
      messages: [{ id: "sq-1", prompt: "排队消息" }],
      version: { queueEpoch: "qe-1", queueRevision: 1 },
    });
    const slice3 = liveStore.getState().byThreadId[sideTid];
    assert.notEqual(slice3, slice2, "前置：queue 刷新会生成新 threadSlice 引用");
    const items3 = projectSideSlice(slice3);
    assert.equal(Object.is(items3, items1), true, "queue 刷新后侧边投影缓存必须 O(1) 返回原 items 引用");

    // 容量 4 淘汰与卸载 clear()
    for (let i = 2; i <= 5; i += 1) {
      sideCache.project({
        authEpoch: 1,
        threadId: `sub-opt052-${i}`,
        creating: false,
        turns: [{ ...sideTurn, id: `sub-turn-${i}` }],
        inlineError: null,
        projectOptions: { backend: "codex", threadId: `sub-opt052-${i}`, viewKind: "subagent", threadRunning: false, cwd: "E:\\repo" },
      });
    }
    assert.equal(sideCache.size(), 4, "容量 4 投影缓存最多保留 4 个会话");
    sideCache.clear();
    assert.equal(sideCache.size(), 0, "卸载 clear() 后投影缓存须归零");
  } finally {
    sideCache.dispose();
  }
});
