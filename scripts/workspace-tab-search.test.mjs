import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import test from "node:test";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import { loadUiStylesheet } from "./harness-css-helper.mjs";

const READER_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader");
const { createReaderStore } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
const { handleDesktopReaderEscape } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerInteractionModels.ts");
const { ELVES_PIERRE_DIFF_UNSAFE_CSS, buildPierreUnifiedDiffView, parsePierrePatchFiles } = await importWorkspaceModule(
  "apps/elves-workspace/src/engines/diff/pierreDiff.ts",
);
const { DEFAULT_TAB_SEARCH_ENTRY, bindTabSearchPruningToReaderStore, buildTabSearchKey, createTabSearchStore, sanitizeInitialSearchSelection } =
  await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/tabSearchStore.ts");
const {
  buildSpreadsheetCellSearchKey,
  compileTabSearchRegex,
  findMatchesInLineAccessor,
  findMatchesInPierreDiff,
  findMatchesInSpreadsheet,
  splitCodeTokensWithSearchHits,
} = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/tabSearchEngine.ts");
const { injectHtmlPreviewFinderIntoSrcDoc } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/tabSearchHtmlBridge.ts");

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
}

test("TAB-SEARCH-01：每个标签页按 (scopeKey, tabId) 独立维护搜索状态，同标签切源码/预览保留状态，关签与切授权自动回收", () => {
  const readerStore = createReaderStore({ storage: null });
  const searchStore = createTabSearchStore();
  const unbind = bindTabSearchPruningToReaderStore(readerStore, searchStore);

  readerStore.getState().setActiveSessionScope("thread:alpha");
  const { tabId: htmlTabId } = readerStore
    .getState()
    .openTab({ kind: "file", path: "reports/release-report.html", defaultViewMode: "preview" }, "thread:alpha");
  const { tabId: codeTabId } = readerStore.getState().openTab({ kind: "file", path: "src/readerController.ts", viewMode: "source" }, "thread:alpha");
  const { tabId: otherSessionTabId } = readerStore.getState().openTab({ kind: "file", path: "reports/release-report.html", viewMode: "source" }, "thread:beta");

  searchStore.getState().openSearch("thread:alpha", htmlTabId, "  延迟  ");
  searchStore.getState().toggleOption("thread:alpha", htmlTabId, "caseSensitive");
  searchStore.getState().stepMatch("thread:alpha", htmlTabId, 1, 4);

  searchStore.getState().openSearch("thread:alpha", codeTabId, "preview");
  searchStore.getState().toggleOption("thread:alpha", codeTabId, "wholeWord");

  // 1. 相邻标签与跨会话同名文件标签互不串扰
  const htmlEntry = searchStore.getState().getEntry("thread:alpha", htmlTabId);
  const codeEntry = searchStore.getState().getEntry("thread:alpha", codeTabId);
  const betaEntry = searchStore.getState().getEntry("thread:beta", otherSessionTabId);
  assert.equal(htmlEntry.open, true);
  assert.equal(htmlEntry.query, "延迟");
  assert.equal(htmlEntry.caseSensitive, true);
  assert.equal(htmlEntry.wholeWord, false);
  assert.equal(htmlEntry.activeIndex, 1);

  assert.equal(codeEntry.open, true);
  assert.equal(codeEntry.query, "preview");
  assert.equal(codeEntry.caseSensitive, false);
  assert.equal(codeEntry.wholeWord, true);
  assert.equal(betaEntry, DEFAULT_TAB_SEARCH_ENTRY);

  // 2. HTML / Markdown 在同一标签内原地切换「预览 ⇄ 源码」时 tabId 不变，搜索词与匹配选项完整保留
  readerStore.getState().updateTab(htmlTabId, { viewMode: "source", preferredSourceMode: true, htmlPreviewData: null }, "thread:alpha");
  const afterSwitchSource = searchStore.getState().getEntry("thread:alpha", htmlTabId);
  assert.equal(afterSwitchSource.open, true);
  assert.equal(afterSwitchSource.query, "延迟");
  assert.equal(afterSwitchSource.caseSensitive, true);

  // 3. 关闭单个标签自动清理该标签搜索状态，不影响其余已打开标签
  readerStore.getState().closeTab(codeTabId, "thread:alpha");
  assert.equal(searchStore.getState().entries[buildTabSearchKey("thread:alpha", codeTabId)], undefined);
  assert.equal(searchStore.getState().getEntry("thread:alpha", htmlTabId).query, "延迟");

  // 4. 授权代际（authEpoch）变更时清空全部残留搜索记录
  readerStore.getState().resetForAuthChange();
  assert.deepEqual(searchStore.getState().entries, {});

  // 5. 多行或超长选区不污染初始搜索框
  assert.equal(sanitizeInitialSearchSelection("line1\nline2"), "");
  assert.equal(sanitizeInitialSearchSelection("x".repeat(125)), "");
  assert.equal(sanitizeInitialSearchSelection("  useHtmlPreviewFinderBridge  "), "useHtmlPreviewFinderBridge");
  unbind();
});

test("TAB-SEARCH-02：虚拟化源码全量行索引查找、正则异常安全捕获与 Shiki 语法高亮跨 Token 无损切分", () => {
  const invalid = compileTabSearchRegex({ query: "[unclosed", caseSensitive: false, wholeWord: false, regex: true });
  assert.equal(invalid.regex, null);
  assert.equal(invalid.error, "语法无效");

  // 模拟 5,000 行虚拟滚动源码（即使屏外未挂载 DOM 也能检索全量行索引）
  const lines = Array.from({ length: 5000 }, (_, i) =>
    i === 12 || i === 2480 || i === 4998 ? `const previewToken_${i} = readPreview(preview);` : `const row_${i} = ${i};`,
  );
  const wordCompiled = compileTabSearchRegex({ query: "preview", caseSensitive: true, wholeWord: true, regex: false });
  const wordRes = findMatchesInLineAccessor(lines.length, idx => lines[idx] ?? "", wordCompiled);
  // 仅匹配全字 `preview`（每处命中行末尾 1 次，排除 previewToken_* 与 readPreview）
  assert.equal(wordRes.total, 3);
  assert.deepEqual(
    wordRes.matches.map(m => m.rowIndex),
    [12, 2480, 4998],
  );
  assert.equal(wordRes.ticks.length, 3);
  assert.ok(wordRes.ticks[2].pct > 0.99 - 0.01);

  // Shiki 跨 token 命中（例如 `readPreview` 横跨两个语法 token）必须既保留各段 className 又准确包裹命中区间
  const shikiTokens = [
    { text: "const ", className: "shiki-kw" },
    { text: "read", className: "shiki-fn-prefix" },
    { text: "Preview", className: "shiki-fn-suffix" },
    { text: "(x);", className: "shiki-punct" },
  ];
  const lineText = "const readPreview(x);";
  const lineCompiled = compileTabSearchRegex({ query: "readPreview", caseSensitive: true, wholeWord: false, regex: false });
  const lineRes = findMatchesInLineAccessor(1, () => lineText, lineCompiled);
  const segs = splitCodeTokensWithSearchHits(shikiTokens, lineText, lineRes.matchesByRow.get(0), 0);
  assert.equal(segs.map(s => s.text).join(""), lineText);
  const hitSegs = segs.filter(s => s.hitIndex === 0);
  assert.deepEqual(
    hitSegs.map(s => ({ text: s.text, className: s.className, isActive: s.isActive })),
    [
      { text: "read", className: "shiki-fn-prefix", isActive: true },
      { text: "Preview", className: "shiki-fn-suffix", isActive: true },
    ],
  );
});

test("TAB-SEARCH-03：Git Diff 支持 全部 / +新增 / −删除 范围过滤并声明 @pierre/diffs Shadow DOM ::highlight 规则", () => {
  const patch = [
    "diff --git a/src/search.ts b/src/search.ts",
    "index 1111111..2222222 100644",
    "--- a/src/search.ts",
    "+++ b/src/search.ts",
    "@@ -1,4 +1,5 @@",
    " import { search } from './core';",
    "-const legacySearch = search('old');",
    "+const activeSearch = search('new');",
    "+const extraSearch = true;",
    " export default activeSearch;",
  ].join("\n");

  const files = parsePierrePatchFiles(patch, "src/search.ts");
  assert.equal(files.length, 1);
  const view = buildPierreUnifiedDiffView(files[0]);
  const compiled = compileTabSearchRegex({ query: "search", caseSensitive: false, wholeWord: false, regex: false });

  const allRes = findMatchesInPierreDiff(view, "all", compiled);
  const addRes = findMatchesInPierreDiff(view, "add", compiled);
  const delRes = findMatchesInPierreDiff(view, "del", compiled);

  assert.equal(addRes.total, 3, "+新增范围应命中两行新增中的 activeSearch / search / extraSearch 共 3 处");
  assert.equal(delRes.total, 2, "−删除范围应命中删除行中的 legacySearch / search 共 2 处");
  assert.ok(allRes.total > addRes.total + delRes.total, "全部范围应同时包含上下文行命中");

  assert.match(ELVES_PIERRE_DIFF_UNSAFE_CSS, /::highlight\(elves-reader-find-hit\)/);
  assert.match(ELVES_PIERRE_DIFF_UNSAFE_CSS, /::highlight\(elves-reader-find-active\)/);
});

test("TAB-SEARCH-04：多工作表 CSV/XLSX 支持 当前表 / 全部表 检索并生成单元格命中索引", () => {
  const sheets = [
    {
      name: "概览",
      columnCount: 2,
      rows: [
        { number: 1, cells: ["模型", "延迟"] },
        { number: 2, cells: ["claude-sonnet", "42ms"] },
      ],
    },
    {
      name: "明细",
      columnCount: 2,
      rows: [
        { number: 1, cells: ["claude-opus", "68ms"] },
        { number: 2, cells: ["gemini-pro", "39ms"] },
      ],
    },
  ];
  const compiled = compileTabSearchRegex({ query: "claude", caseSensitive: false, wholeWord: false, regex: false });

  const currentOnly = findMatchesInSpreadsheet(sheets, 0, "current", compiled);
  assert.equal(currentOnly.total, 1);
  assert.ok(currentOnly.hitsByCellKey.has(buildSpreadsheetCellSearchKey(0, 2, 0)));
  assert.ok(!currentOnly.hitsByCellKey.has(buildSpreadsheetCellSearchKey(1, 1, 0)));

  const allSheets = findMatchesInSpreadsheet(sheets, 0, "all", compiled);
  assert.equal(allSheets.total, 2);
  assert.equal(allSheets.matches[1].sheetIdx, 1);
  assert.ok(allSheets.hitsByCellKey.has(buildSpreadsheetCellSearchKey(1, 1, 0)));
  // 右侧刻度条仅反映当前激活工作表的纵向分布
  assert.equal(allSheets.ticks.length, 1);
});

test("TAB-SEARCH-05：HTML 预览直接配合真实渲染 DOM 查找高亮，严禁出现任何“HTML受限 / 切源码 / 沙盒警告横幅”", () => {
  // 1. 静态代码与原型审计：彻底杜绝用户截图中指出的“受限 / 切源码搜 / 未注入桥接脚本”状态与沙盒警告条
  const auditedFiles = [
    path.join(READER_DIR, "HtmlPreviewView.tsx"),
    path.join(READER_DIR, "TabSearchMorphBar.tsx"),
    path.join(READER_DIR, "tabSearchHtmlBridge.ts"),
    path.join(READER_DIR, "useFileDetailTabSearch.tsx"),
    path.join(REPO_ROOT, "crates/elves-harness/src/workspace/html_preview_finder.rs"),
    path.join(REPO_ROOT, "temp/workspace-tab-search-plan-d-variants.html"),
  ];
  for (const filePath of auditedFiles) {
    const clean = stripComments(readFileSync(filePath, "utf8"));
    assert.doesNotMatch(clean, /未注入桥接脚本/, `${path.basename(filePath)} 不得出现未桥接警告文案`);
    assert.doesNotMatch(clean, /切源码搜/, `${path.basename(filePath)} 不得出现“切源码搜”降级按钮`);
    assert.doesNotMatch(clean, /HTML\s*受限|countText\s*=\s*["']受限["']/, `${path.basename(filePath)} 不得出现“HTML受限”状态`);
  }
  const variantsHtml = readFileSync(path.join(REPO_ROOT, "temp/workspace-tab-search-plan-d-variants.html"), "utf8");
  assert.doesNotMatch(variantsHtml, /<div class="html-sandbox-banner/, "原型页 HTML 预览体内不得渲染沙盒提示横幅");

  // 2. DOCTYPE 保留与桥接脚本注入验证（确保真实 HTML 预览不退化为怪异模式，并能通过 postMessage 完成实时 DOM 查找）
  const rawHtml = "<!DOCTYPE html><html><head><title>Report</title></head><body><h1>发布延迟看板</h1><p>首字响应延迟 42ms</p></body></html>";
  const injected = injectHtmlPreviewFinderIntoSrcDoc(rawHtml);
  assert.ok(injected.startsWith("<!DOCTYPE html>"), "注入查找桥接后必须保持 <!DOCTYPE html> 位于文档最前防止 Quirks Mode");
  assert.match(injected, /data-elves-preview-finder="1"/);

  // 提取内联桥接脚本并在最小 DOM 沙箱内实测 ready -> sync -> result 全链路查找计数与快捷键透传
  const scriptMatch = injected.match(/<script data-elves-preview-finder="1">([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "srcDoc 须注入可执行查找桥接脚本");

  const postedMessages = [];
  const messageListeners = [];
  const keyListeners = [];
  const textNodes = [
    { nodeValue: "发布延迟看板", parentElement: { tagName: "H1", closest: () => null } },
    { nodeValue: "首字响应延迟 42ms，较上版延迟降低 18%", parentElement: { tagName: "P", closest: () => null } },
  ];
  const fakeDoc = {
    readyState: "complete",
    body: {
      scrollHeight: 800,
      clientHeight: 400,
      appendChild() {},
    },
    documentElement: { scrollHeight: 800, clientHeight: 400 },
    createElement: () => ({ className: "", setAttribute() {}, style: {}, appendChild() {}, remove() {} }),
    createTreeWalker: () => {
      let idx = -1;
      return {
        nextNode() {
          idx += 1;
          return idx < textNodes.length ? textNodes[idx] : null;
        },
      };
    },
    createRange: () => ({
      setStart() {},
      setEnd() {},
      getClientRects: () => [{ left: 10, top: 80, width: 28, height: 18 }],
      getBoundingClientRect: () => ({ left: 10, top: 80, width: 28, height: 18 }),
    }),
  };
  const fakeParent = {
    postMessage(msg) {
      postedMessages.push(msg);
    },
  };
  const fakeWin = {
    parent: fakeParent,
    CSS: undefined,
    Highlight: undefined,
    NodeFilter: { SHOW_TEXT: 4 },
    scrollY: 0,
    pageYOffset: 0,
    scrollX: 0,
    pageXOffset: 0,
    innerHeight: 400,
    innerWidth: 640,
    scrollTo() {},
    getComputedStyle: () => ({ display: "block", visibility: "visible", overflowY: "visible", overflowX: "visible" }),
    addEventListener(type, fn) {
      if (type === "message") messageListeners.push(fn);
      if (type === "keydown") keyListeners.push(fn);
    },
  };
  fakeWin.window = fakeWin;
  fakeWin.globalThis = fakeWin;
  fakeWin.document = fakeDoc;

  vm.runInNewContext(scriptMatch[1], fakeWin);
  assert.equal(postedMessages[0]?.type, "elves-preview-finder:ready", "iframe 桥接启动后须主动通知父窗口 ready");

  for (const listener of messageListeners) {
    listener({
      source: fakeParent,
      data: {
        type: "elves-preview-finder:sync",
        open: true,
        query: "延迟",
        caseSensitive: false,
        wholeWord: false,
        regex: false,
        activeIndex: 1,
        reveal: true,
      },
    });
  }

  const lastResult = postedMessages.at(-1);
  assert.equal(lastResult?.type, "elves-preview-finder:result");
  assert.equal(lastResult?.total, 3, "HTML 预览 DOM 内“延迟”共出现 3 处，须实时精确返回 3");
  assert.equal(lastResult?.activeIndex, 1);
  assert.equal(lastResult?.error, null);
  assert.equal(lastResult?.ticks?.length, 3);

  // iframe 内部按 Ctrl+F 须拦截默认行为并向所属标签页透传 hotkey open
  let prevented = false;
  for (const onKey of keyListeners) {
    onKey({
      key: "f",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      preventDefault() {
        prevented = true;
      },
    });
  }
  assert.equal(prevented, true);
  assert.equal(postedMessages.at(-1)?.type, "elves-preview-finder:hotkey");
  assert.equal(postedMessages.at(-1)?.action, "open");
});

test("TAB-SEARCH-06：D1 无框融合样式与焦点/Esc 隔离守卫（Esc 先关标签搜索再收面板，焦点按标签容器绑定不劫持主会话 Ctrl+F）", () => {
  // 1. Esc 仲裁：标签搜索开启时首次 Esc 仅关闭该标签搜索栏，不收起右侧 WorkspaceReader 面板；再次 Esc 才收起面板
  let searchOpen = true;
  let panelHidden = false;
  const makeEscEvent = () => ({
    key: "Escape",
    defaultPrevented: false,
    isComposing: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
  });

  const firstOutcome = handleDesktopReaderEscape(makeEscEvent(), {
    activeScopeKey: "thread:1",
    sessionOpen: true,
    activeTabKind: "file",
    fileContextMenuOpen: false,
    activeTabSearchOpen: searchOpen,
    closeFileContextMenu() {},
    closeActiveTabSearch() {
      searchOpen = false;
    },
    hidePanel() {
      panelHidden = true;
    },
    focusToggle() {},
  });
  assert.equal(firstOutcome, "close-tab-search");
  assert.equal(searchOpen, false);
  assert.equal(panelHidden, false);

  const secondOutcome = handleDesktopReaderEscape(makeEscEvent(), {
    activeScopeKey: "thread:1",
    sessionOpen: true,
    activeTabKind: "file",
    fileContextMenuOpen: false,
    activeTabSearchOpen: searchOpen,
    closeFileContextMenu() {},
    closeActiveTabSearch() {},
    hidePanel() {
      panelHidden = true;
    },
    focusToggle() {},
  });
  assert.equal(secondOutcome, "hide-panel");
  assert.equal(panelHidden, true);

  // 2. 快捷键仅挂载在各标签页 host 容器上，严禁挂载 window.addEventListener('keydown') 全局抢占主会话 Ctrl+F
  const morphBarSrc = stripComments(readFileSync(path.join(READER_DIR, "TabSearchMorphBar.tsx"), "utf8"));
  assert.match(morphBarSrc, /host\.addEventListener\("keydown",\s*onKeyDown\)/);
  assert.doesNotMatch(morphBarSrc, /(?:window|document)\.addEventListener\("keydown"/);
  assert.match(morphBarSrc, /data-tab-search-variant="d1"/);

  // 3. CSS 规范校验：通过 harness-css-helper 解析工作区样式表，确认包含 D1 语义细线与高亮伪元素且零 !important
  const sheet = loadUiStylesheet("app-workspace");
  assert.ok(sheet.findRules(/\.elves-tab-search-d1\b/).length > 0, "workspace-app.css 应定义 .elves-tab-search-d1 规则");
  assert.ok(sheet.findRules(/\.elves-tab-search-morph-host\b/).length > 0, "workspace-app.css 应定义 .elves-tab-search-morph-host 规则");
  assert.ok(sheet.findRules(/::highlight\(elves-reader-find-hit\)/).length > 0, "workspace-app.css 应定义 ::highlight(elves-reader-find-hit)");
  assert.ok(sheet.findRules(/::highlight\(elves-reader-find-active\)/).length > 0, "workspace-app.css 应定义 ::highlight(elves-reader-find-active)");
  assert.equal(sheet.allRules.flatMap(rule => rule.declarations).filter(decl => decl.important).length, 0, "workspace-app.css 不得使用 !important");
});
