import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const READER_DIR = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader");
const readerStoreMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts");
const pierreDiffMod = await importWorkspaceModule("apps/elves-workspace/src/engines/diff/pierreDiff.ts");
const { createReaderController } = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/readerController.ts");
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
    if (url.endsWith("relatedThreads")) return { subagents: [], completedSubagents: [{ id: "child", status: "completed" }] };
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
  const htmlSourceRes = store.getState().openTab({ kind: "file", path: "temp/demo.html" });

  assert.equal(filesRes.reused, false);
  assert.equal(changesRes.reused, false);
  assert.equal(mdRes.tab.viewMode, "preview", "无行号打开 Markdown 默认进入预览模式");

  // 列表与所有详情同时共存（共 9 个独立标签）
  assert.equal(store.getState().sessions["thread:main"].tabs.length, 9);
  assert.ok(
    store.getState().sessions["thread:main"].tabs.some(t => t.kind === "files"),
    "打开详情不得关闭 files 列表",
  );
  assert.ok(
    store.getState().sessions["thread:main"].tabs.some(t => t.kind === "changes"),
    "打开详情不得关闭 changes 列表",
  );
  assert.notEqual(htmlRes.tab.id, htmlSourceRes.tab.id, "同路径 HTML 源码与沙盒预览应独立共存");
  assert.notEqual(diffUnstaged.tab.id, diffStaged.tab.id, "不同暂存分区 Diff 必须独立");
  assert.notEqual(diffUnstaged.tab.id, diffOtherRepo.tab.id, "不同仓库同名 Diff 必须独立");

  // 重复目标复用：不同斜杠/前导 ./ 归一化命中同一 dedupeKey，保留原 id 与原 scrollTop 并激活
  store.getState().setTabScrollTop(fileRes.tab.id, 420);
  const dupFile = store.getState().openTab({ kind: "file", path: "./src\\app.ts" });
  assert.equal(dupFile.reused, true);
  assert.equal(dupFile.tab.id, fileRes.tab.id);
  assert.equal(dupFile.tab.scrollTop, 420, "复用标签不得清空原阅读位置");
  assert.equal(store.getState().sessions["thread:main"].activeTabId, fileRes.tab.id);
  assert.equal(store.getState().sessions["thread:main"].tabs.length, 9);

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

  const sources = new Map(files.map(name => [name, readFileSync(path.join(READER_DIR, name), "utf8")]));
  const combinedSource = [...sources.values()].join("\n");

  // 1. 严禁 dangerouslySetInnerHTML、严禁实现 OPT-016 与 OPT-020
  assert.doesNotMatch(combinedSource, /dangerouslySetInnerHTML/, "reader 目录严禁使用 dangerouslySetInnerHTML");
  assert.doesNotMatch(combinedSource, /OPT-016|OPT-020/, "严禁实现 OPT-016 或 OPT-020");

  // 2. HTML 预览严格区分内联 srcDoc（仅 allow-scripts，严禁 allow-same-origin）与经 isSafeHtmlPreviewUrl 校验的本机隔离子域 src
  const viewsSource = `${sources.get("ReaderContentViews.tsx") ?? ""}\n${sources.get("DiffDetailView.tsx") ?? ""}\n${sources.get("HtmlPreviewView.tsx") ?? ""}`;
  assert.match(
    viewsSource,
    /hasInlineHtml\s*\?\s*\(\s*<iframe[\s\S]*?sandbox=\{HTML_PREVIEW_SANDBOX\}[\s\S]*?srcDoc=\{previewData\?\.html\}/,
    "内联 srcDoc 必须严格使用 HTML_PREVIEW_SANDBOX (allow-scripts) 且绝不允许 allow-same-origin",
  );
  assert.match(
    viewsSource,
    /safeUrl\s*\?\s*\(\s*<iframe[\s\S]*?sandbox=\{HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX\}[\s\S]*?src=\{safeUrl\}/,
    "经 isSafeHtmlPreviewUrl 校验的本机隔离子域 src 应使用 allow-scripts allow-same-origin allow-forms",
  );
  assert.match(viewsSource, /referrerPolicy="no-referrer"/, "HTML 预览 iframe 必须设置 referrerPolicy=no-referrer");
  assert.match(viewsSource, /useVirtualizer/, "FilesTreeView 与 FileDetailView 必须接入 @tanstack/react-virtual 虚拟化");
  assert.match(viewsSource, /flattenVisibleFileTree/, "FilesTreeView 必须展平文件树供虚拟滚动");
  assert.match(viewsSource, /codeLineVirtualizer/, "FileDetailView 代码行必须虚拟化渲染");

  // 3. 复用 Phase 1 VirtualizedDiffView（并透传 OPT-011 onQuoteSelection）与 MarkdownView
  assert.match(viewsSource, /import\s+\{[^}]*VirtualizedDiffView[^}]*\}\s+from\s+"\.\.\/\.\.\/engines\/diff"/);
  assert.match(viewsSource, /<VirtualizedDiffView[\s\S]*onQuoteSelection=\{onQuoteSelection\}/, "Diff 视图必须透传 OPT-011 onQuoteSelection");
  assert.match(viewsSource, /import\s+\{[^}]*MarkdownView[^}]*\}\s+from\s+"\.\.\/\.\.\/engines\/markdown"/);
  assert.match(viewsSource, /<MarkdownView[\s\S]*fileDocument/, "Markdown 文件详情必须复用 Phase 1 MarkdownView");

  // 4. WorkspaceReader 接入 Phase 1 OPT-025 panelPushController、桌面专属隐藏保活 HTML iframe、以及移动端 @elves/ui MobileScreen
  const workspaceSource = `${sources.get("WorkspaceReader.tsx") ?? ""}\n${sources.get("MobileReaderOverlay.tsx") ?? ""}\n${sources.get("useReaderHooks.ts") ?? ""}`;
  assert.match(workspaceSource, /createPanelPushController/, "WorkspaceReader 必须接入 Phase 1 panelPushController");
  assert.match(workspaceSource, /acquireAnchorToken/, "拖拽调宽必须经 panelPushController 申请独立 anchorToken");
  assert.match(workspaceSource, /releaseAnchorToken/, "拖拽结束/取消必须释放 anchorToken");
  assert.match(workspaceSource, /activeTransitionTokenRef/, "useReaderPanelPush 清理时必须安全释放进行中的过渡 anchorToken");
  assert.match(
    workspaceSource,
    /collectKeptAliveHtmlPreviewTabs\(sessions,\s*\{\s*activeScopeKey\s*\}\)/,
    "WorkspaceReader 必须向 collectKeptAliveHtmlPreviewTabs 透传 activeScopeKey",
  );
  assert.match(workspaceSource, /!effectiveIsMobile[\s\S]*keptAliveHtmlTabs\.map/, "移动端时严禁在桌面 <aside> 同时挂载保活 HTML iframe");
  assert.match(workspaceSource, /hidden=\{!isCurrentHtmlVisible\}/, "非激活会话或标签的 HTML iframe 必须以 hidden 保活而不卸载");
  assert.match(workspaceSource, /<MobileScreen/, "移动端必须使用 @elves/ui MobileScreen 整页导航");
  assert.match(workspaceSource, /role="separator"/, "桌面端必须提供可键盘访问与拖拽的调宽分隔线");

  // 5. ReaderTabBar 接入 @elves/ui ContextMenu 且严格提供 4 个关闭项（无「关闭当前」，对齐 6072e9be6 T-05）
  const tabBarSource = sources.get("ReaderTabBar.tsx") ?? "";
  assert.match(tabBarSource, /<ContextMenu/, "标签栏必须接入 @elves/ui ContextMenu");
  assert.doesNotMatch(tabBarSource, /label:\s*"关闭当前"/, "对齐基线：标签右键菜单不得包含「关闭当前」");
  assert.match(tabBarSource, /关闭其他/);
  assert.match(tabBarSource, /关闭左侧标签页/);
  assert.match(tabBarSource, /关闭右侧/);
  assert.match(tabBarSource, /关闭全部/);

  // 6. index.ts 统一导出核心接口
  const indexSource = sources.get("index.ts") ?? "";
  assert.match(indexSource, /WorkspaceReader/);
  assert.match(indexSource, /useReaderStore/);
  assert.match(indexSource, /createReaderStore/);
  assert.match(indexSource, /ReaderTabBar/);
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
  assert.equal(formatSubagentStatusText({ id: "a", status: "waiting", elapsedMs: 3000 }, false, 5000, 5000).label, "等待 · 3s");
  assert.equal(formatSubagentStatusText({ id: "b", outcome: "failed" }, true, 5000, 5000).label, "执行失败");
  assert.equal(resolveSideThreadStatusBadge({ threadId: "s1", running: true }).state, "active");
  assert.equal(resolveSideThreadStatusBadge({ threadId: "s2", displayState: "approval" }).label, "待审批");
});

test("测试 14：全量补齐代码质量与架构守卫（单文件 <= 900 行 / Tailwind v4 规范 / 新子模块与插槽完整接入）", () => {
  const files = readdirSync(READER_DIR).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
  const sources = new Map(files.map(name => [name, readFileSync(path.join(READER_DIR, name), "utf8")]));

  // 1. 每个文件严格 <= 900 行，且零 text-[var(--...)] 误用
  for (const [name, src] of sources) {
    const lineCount = src.split("\n").length;
    assert.ok(lineCount <= 900, `${name} 行数为 ${lineCount}，超出单文件 900 行上限`);
    assert.doesNotMatch(src, /text-\[var\(/, `${name} 严禁使用 Tailwind v4 歧义写法 text-[var(--...)]，须使用 text-[length:var(...)]`);
  }

  // 2. 新建核心子模块齐全并复用了 @elves/ui 原语
  assert.ok(sources.has("RichFilePreviewers.tsx"), "必须包含 RichFilePreviewers.tsx");
  assert.ok(sources.has("ReaderFileContextMenu.tsx"), "必须包含 ReaderFileContextMenu.tsx");
  assert.ok(sources.has("SideSessionMenu.tsx"), "必须包含 SideSessionMenu.tsx");
  assert.ok(sources.has("ReaderExtensionViews.tsx"), "必须包含 ReaderExtensionViews.tsx");

  const mediaPreviewSrc = `${sources.get("RichFilePreviewers.tsx") ?? ""}\n${sources.get("MediaAndImagePreviewers.tsx") ?? ""}`;
  assert.match(mediaPreviewSrc, /ContainerDialog/, "图片全屏灯箱必须复用 @elves/ui Dialog");
  assert.match(mediaPreviewSrc, /isSafeMediaStreamUrl/, "音视频流式播放必须经过安全 URL 校验");
  assert.match(mediaPreviewSrc, /ImageDiffPreviewer/, "必须提供图片 Diff 并排对比视图");

  const ctxMenuSrc = sources.get("ReaderFileContextMenu.tsx") ?? "";
  assert.match(ctxMenuSrc, /<ContextMenu/, "文件右键菜单必须基于 @elves/ui ContextMenu");
  assert.match(ctxMenuSrc, /复制相对路径/);
  assert.match(ctxMenuSrc, /复制绝对路径/);
  assert.match(ctxMenuSrc, /定位所在文件夹/);
  assert.match(ctxMenuSrc, /useOpenInAppsPrefetch/);

  const sideMenuSrc = sources.get("SideSessionMenu.tsx") ?? "";
  assert.match(sideMenuSrc, /PopoverRoot/, "关联会话菜单必须基于 @elves/ui Popover");
  assert.match(sideMenuSrc, /mergeSideSessionMenuSnapshot/);

  const viewsSrc = `${sources.get("ReaderContentViews.tsx") ?? ""}\n${sources.get("DiffDetailView.tsx") ?? ""}`;
  assert.match(viewsSrc, /<VirtualizedDiffView[\s\S]*filePath=\{effectiveFilePath\}/, "Diff 视图必须透传完整文件路径给 VirtualizedDiffView");
  assert.match(viewsSrc, /<ImageDiffPreviewer/, "Diff 视图必须接入图片并排对比");

  const dispatcherSrc = sources.get("ReaderTabContentDispatcher.tsx") ?? "";
  assert.match(dispatcherSrc, /renderSideSession/);
  assert.match(dispatcherSrc, /renderSubagent/);
});

test("测试 15：Reader 域收口守卫（清理 diffMode / 单一真源导入 / W-29 / T-D7 / W-16 / W-03 / 独立预览 / 路径与 SVG 安全校验）", async () => {
  const files = readdirSync(READER_DIR).filter(name => name.endsWith(".ts") || name.endsWith(".tsx"));
  const sources = new Map(files.map(name => [name, readFileSync(path.join(READER_DIR, name), "utf8")]));
  const standalonePath = path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx");
  const standaloneSrc = readFileSync(standalonePath, "utf8");

  // 1. 彻底清除已废止的 ReaderDiffDisplayMode / diffMode，且零 dangerouslySetInnerHTML 赋值
  for (const [name, src] of [...sources.entries(), ["FilePreviewStandaloneApp.tsx", standaloneSrc]]) {
    assert.doesNotMatch(src, /\bReaderDiffDisplayMode\b/, `${name} 不得残留已废止的 ReaderDiffDisplayMode`);
    assert.doesNotMatch(src, /\bdiffMode\b/, `${name} 不得残留已废止的 diffMode`);
    assert.doesNotMatch(src, /dangerouslySetInnerHTML\s*=/, `${name} 不得使用 dangerouslySetInnerHTML`);
  }

  // 2. 单一真源去重：不得在 readerModels / changesModels / index 内留存或 value 重导出 formatByteSize / measureUtf8Bytes
  const modelsSrc = sources.get("readerModels.ts") ?? "";
  const changesSrc = sources.get("changesModels.ts") ?? "";
  const indexSrc = sources.get("index.ts") ?? "";
  assert.doesNotMatch(modelsSrc, /export function formatByteSize\b/, "readerModels.ts 不得保留 formatByteSize 副本");
  assert.doesNotMatch(indexSrc, /\bformatByteSize\b/, "reader/index.ts 不得值重导出 formatByteSize");
  assert.match(modelsSrc, /assets\/harness\/file-reference\.js/, "readerModels.ts 必须直接导入 file-reference.js 单一真源");
  assert.match(modelsSrc, /assets\/harness\/format\.js/, "readerModels.ts 必须直接导入 format.js 单一真源");
  assert.match(modelsSrc, /assets\/harness\/core\/object-capabilities\.js/, "readerModels.ts 必须直接导入 object-capabilities.js 单一真源");
  assert.match(changesSrc, /assets\/harness\/core\/object-capabilities\.js/, "changesModels.ts 必须直接导入 object-capabilities.js 单一真源");
  assert.match(changesSrc, /assets\/harness\/session-status\.js/, "changesModels.ts 必须直接导入 session-status.js 单一真源");
  assert.doesNotMatch(changesSrc, /function measureUtf8Bytes\b/, "changesModels.ts 不得保留 measureUtf8Bytes 副本");

  // 3. W-29 与 T-D7：SideSessionMenu 复用 --menu-* 变量，服务模式置灰不加提示
  const sideMenuSrc = sources.get("SideSessionMenu.tsx") ?? "";
  for (const token of ["--menu-padding", "--menu-item-height", "--menu-item-padding-block", "--menu-item-padding-inline", "--menu-item-gap"]) {
    assert.ok(sideMenuSrc.includes(token), `SideSessionMenu.tsx 必须复用 CSS 变量 ${token}`);
  }
  assert.match(sideMenuSrc, /用户要求服务模式中的侧边会话和子智能体只置灰，不增加提示/);
  assert.match(sideMenuSrc, /aria-disabled=\{!sideThreadsEnabled \? "true" : undefined\}/);

  // 4. W-16：FileIcon 接入标签栏、文件树、变更列表与详情页
  assert.match(sources.get("ReaderTabBar.tsx") ?? "", /<FileIcon\b/);
  assert.match(sources.get("ReaderListViews.tsx") ?? "", /<FileIcon\b/);
  assert.match(sources.get("ReaderContentViews.tsx") ?? "", /<FileIcon\b/);
  assert.match(sources.get("RichFilePreviewers.tsx") ?? "", /<FileIcon\b/);

  // 5. W-03/W-04：SessionSlotView 去除开发占位提示并在 WorkspaceReader 桌面保活层同步 visible
  const extSrc = sources.get("ReaderExtensionViews.tsx") ?? "";
  const readerSrc = sources.get("WorkspaceReader.tsx") ?? "";
  assert.doesNotMatch(extSrc, /请通过 renderSideSession 插槽挂载/, "SessionSlotView 不得展示开发态占位提示");
  assert.doesNotMatch(extSrc, /请通过 renderSubagent 插槽挂载/, "SessionSlotView 不得展示开发态占位提示");
  assert.match(readerSrc, /data-session-keepalive-tab/, "WorkspaceReader 桌面端必须保活 side/subagent 会话面板");

  // 6. 独立预览窗口：33 个外观 Token、GlobalTextContextMenu、@elves/ui copyText 与媒体白名单
  assert.match(standaloneSrc, /GlobalTextContextMenu/);
  assert.match(standaloneSrc, /copyText as copyClipboardText/);
  assert.match(standaloneSrc, /closeActiveMediaPreviews/);
  assert.match(standaloneSrc, /elves-native-back/);
  assert.match(standaloneSrc, /pagehide/);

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

  const listViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderListViews.tsx"), "utf8");
  const contentViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderContentViews.tsx"), "utf8");
  assert.match(listViewsSrc, /export function FileEntryTrailingMeta/, "ReaderListViews 必须导出共享的 FileEntryTrailingMeta");
  assert.match(listViewsSrc, /<FileEntryTrailingMeta\b/, "FilesTreeView 文件夹与文件行必须渲染右侧元信息");
  assert.match(contentViewsSrc, /<FileEntryTrailingMeta\b/, "FileDetailView 目录预览行必须复用右侧元信息");

  const rootAppSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceRootApp.tsx"), "utf8");
  const subagentViewSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/SubagentSessionView.tsx"), "utf8");
  const workspaceReaderSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/WorkspaceReader.tsx"), "utf8");
  assert.match(rootAppSrc, /renderSubagent:\s*ctx\s*=>/, "WorkspaceRootApp 必须传入 renderSubagent 插槽以渲染只读子智能体会话");
  assert.match(subagentViewSrc, /paneKind:\s*"subagent"/, "SubagentSessionView 必须以 paneKind='subagent' 实例化 ConversationPane");
  assert.match(subagentViewSrc, /readOnly:\s*true/, "SubagentSessionView 必须锁定只读模式");
  assert.doesNotMatch(
    workspaceReaderSrc,
    /const isMobileScreenOpen = Boolean\([^;]*?activeTab\.kind !== "subagent"/,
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

test("文件查看精简工具栏（无复制/复制路径/行号/沙盒预览/浏览器打开）且行号列自适应等宽并对齐 v0.1.3 配色", () => {
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const fileViewSrc = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderContentViews.tsx"), "utf8"));
  const htmlViewSrc = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/HtmlPreviewView.tsx"), "utf8"));
  assert.doesNotMatch(
    fileViewSrc,
    /沙盒预览|浏览器打开|复制路径|已复制正文|>\s*自动换行\s*<\/Button>/,
    "FileDetailView 不得保留沙盒预览/浏览器打开/复制/复制路径/旧自动换行文案",
  );
  assert.match(fileViewSrc, />\s*换行\s*<\/Button>[\s\S]*?<Segmented<ReaderFileViewMode>/, "文件查看「换行」按钮必须位于「预览 / 源码」分段切换左侧");
  assert.doesNotMatch(fileViewSrc, /aria-pressed=\{showLineNumbers\}|>\s*行号\s*<\/Button>/, "FileDetailView 不得渲染行号开关按钮");
  assert.match(fileViewSrc, /const showLineNumbers = true;/, "源码视图默认始终显示行号");
  assert.match(
    fileViewSrc,
    /const maxLineLabelLen = String\(Math\.max\(1, lines\.length\)\)\.length \+ \(windowNav\.enabled && !windowNav\.isAtStart \? 1 : 0\);/,
  );
  assert.match(fileViewSrc, /style=\{\{ width: gutterWidthCss, flex: `0 0 \$\{gutterWidthCss\}` \}\}/, "行号列必须锁定统一固定宽度避免 +9/+10 错位");
  assert.match(
    fileViewSrc,
    /session-tools-line-gutter-track.*border-r border-line bg-\[color-mix\(in_srgb,var\(--side\)_70%,transparent\)\]/,
    "行号列配色与右边框必须对齐 v0.1.3 基线并全高贯通",
  );
  assert.doesNotMatch(htmlViewSrc, /安全沙盒|浏览器打开/, "HtmlPreviewView 不得显示安全沙盒徽章与浏览器打开按钮");
  assert.match(htmlViewSrc, /<Segmented<ReaderFileViewMode>[\s\S]*?label:\s*"预览"[\s\S]*?label:\s*"源码"/, "HTML 预览与 MD 保持统一预览/源码分段切换");
  assert.doesNotMatch(
    fileViewSrc,
    /TextWindowToolbar|data-reader-text-window-bar|文件超过 4 MiB 内联预览上限/,
    "FileDetailView 不得保留手动分窗按钮条或 4 MiB 提示条",
  );
  const richPreviewSrc = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/RichFilePreviewers.tsx"), "utf8"));
  const dialogPreviewSrc = stripComments(readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/MediaLightboxDialogs.tsx"), "utf8"));
  assert.doesNotMatch(richPreviewSrc, /按文本查看|tableTextAvailable/, "SpreadsheetPreviewer 不得保留「按文本查看」按钮或 tableTextAvailable");
  assert.doesNotMatch(dialogPreviewSrc, /按文本查看|tableTextAvailable/, "UnavailableFileCard 不得保留表格「按文本查看」按钮或 tableTextAvailable");
  assert.match(dialogPreviewSrc, /提取文字/, "UnavailableFileCard 应保留 PDF「提取文字」入口");
  assert.match(fileViewSrc, /<RichDocumentHeaderMeta\b[\s\S]*?<ArchiveHeaderMeta\b/, "PDF、文档与归档统计信息必须合并进第 2 层文件大小行");
  assert.match(fileViewSrc, /<RichDocumentHeaderActions\b[\s\S]*?<ArchiveHeaderActions\b/, "PDF、文档与归档翻页/提取文字操作必须合并进第 2 层右侧");
  assert.match(fileViewSrc, /<RichDocumentPreviewer[\s\S]*?hideHeader/, "FileDetailView 挂载 RichDocumentPreviewer 时必须隐藏独立第 3 层栏");
  assert.match(fileViewSrc, /<ArchiveTreePreviewer[\s\S]*?hideHeader/, "FileDetailView 挂载 ArchiveTreePreviewer 时必须隐藏独立第 3 层栏");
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

  // 5. 会话内联编辑差异回退路径必须调用 stripDiffFileHeaders
  const msgViewsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/MessageItemViews.tsx"), "utf8");
  assert.match(msgViewsSrc, /stripDiffFileHeaders\(file\.diff\)/, "EditedFilesSummaryCard 内联 diff 必须剥离文件头信息");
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
  const listViewsSrc = readFileSync(path.join(READER_DIR, "ReaderListViews.tsx"), "utf8");
  const dispatcherSrc = readFileSync(path.join(READER_DIR, "ReaderTabContentDispatcher.tsx"), "utf8");
  assert.match(listViewsSrc, /className="session-tools-heading flex min-h-\[52px\]/, "文件树与变更列表必须恢复 52px .session-tools-heading 页头");
  assert.match(listViewsSrc, /title=\{displayWorkspacePath\(repo\.root\) \|\| repo\.label\}/, "仓库分组头 title 必须经 displayWorkspacePath 剥离 \\\\?\\ 前缀");
  assert.match(listViewsSrc, /\$\{repo\.label\} · \$\{repo\.fileCount\}/, "仓库分组头必须按「<目录名> · <数量>」格式显示");
  assert.match(listViewsSrc, /formatChangesSummaryLine\(/, "变更列表必须展示仓库变更汇总行");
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

  const lightboxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/media/SharedVideoLightbox.tsx"), "utf8");
  assert.match(
    lightboxSrc,
    /const stableDimensions = useMemo<MediaPreviewDimensions \| null>\([\s\S]*?\[dimWidth,\s*dimHeight\]/,
    "SharedVideoLightbox 须按宽高标量记忆化 stableDimensions 防止重渲染误触发 releaseVideoElement（UIP-0297）",
  );
  assert.match(lightboxSrc, /dimensions:\s*stableDimensions/, "useSharedVideoController 须接收稳定的 stableDimensions");
  assert.match(lightboxSrc, /max-\[760px\]:gap-x-2/, "控制栏须对齐 760px 手机端 8px 列间距（UIP-0296 手机连带）");
  const ctrlCallIdx = lightboxSrc.indexOf("const ctrl = useSharedVideoController(");
  const layoutIdx = lightboxSrc.indexOf("useLayoutEffect(() => {");
  const autoplayEffectIdx = lightboxSrc.indexOf("if (autoplay) {\n      ctrl.startPlayback();");
  const effectBeforeAutoplayIdx = lightboxSrc.lastIndexOf("useEffect(() => {", autoplayEffectIdx);
  assert.ok(ctrlCallIdx > 0 && layoutIdx > ctrlCallIdx, "useSharedVideoController 须声明在布局 effect 之前");
  assert.ok(
    effectBeforeAutoplayIdx > layoutIdx && autoplayEffectIdx > effectBeforeAutoplayIdx,
    "autoplay 起播须位于 useSharedVideoController 之后的 useEffect，确保在 handleResetState 与 closedRef 复位后执行（UIP-0297）",
  );

  const previewerSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/FileVideoPreviewer.tsx"), "utf8");
  assert.match(previewerSrc, /const lightboxDimensions = useMemo\(/, "FileVideoPreviewer 须记忆化 lightboxDimensions 传入 SharedVideoLightbox（UIP-0297）");
  assert.match(previewerSrc, /dimensions=\{lightboxDimensions\}/, "SharedVideoLightbox 须消费记忆化后的 lightboxDimensions");
  assert.match(previewerSrc, /wasPlaying \|\| currentPos === 0/, "文件预览从 0:00 打开全屏视频灯箱须默认 autoplay=true（UIP-0297）");
});

test("UIP-0308：图片预览加载态 .file-image-viewport 互斥隐藏不与 flex 共存、就绪态切回 flex 且源切换无重置竞态", async () => {
  const { transformWithOxc } = await import("vite");
  const mediaPath = path.join(READER_DIR, "MediaAndImagePreviewers.tsx");
  const mediaSrc = readFileSync(mediaPath, "utf8");
  const transformed = await transformWithOxc(mediaSrc, mediaPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma: "__h", pragmaFrag: "__Frag" },
  });
  const bodyCode = transformed.code
    .replace(/^\s*import\s+[\s\S]*?;\s*$/gm, "")
    .replace(/^\s*export\s*\{[\s\S]*?\};\s*$/gm, "")
    .replace(/\bexport\s+(?=function|const)\b/g, "");

  const states = [];
  const refs = [];
  const effects = [];
  const pendingEffects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let dirtyState = false;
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
    useCallback(fn) {
      return fn;
    },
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
  const flushEffects = () => {
    while (pendingEffects.length > 0) {
      const { idx, fn } = pendingEffects.shift();
      effects[idx].cleanup?.();
      const cleanup = fn();
      effects[idx].cleanup = typeof cleanup === "function" ? cleanup : null;
    }
  };

  const Frag = Symbol("Fragment");
  const stub = name => Symbol(name);
  const createEl = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
  const loadPreviewer = new Function(
    "Button",
    "Icon",
    "Spinner",
    "StateBlock",
    "StateStage",
    "cn",
    "useCallback",
    "useEffect",
    "useRef",
    "useState",
    "formatByteSize",
    "IMAGE_PREVIEW_LOAD_DELAY_MS",
    "MEDIA_LOAD_TIMEOUT_MS",
    "SharedImageLightbox",
    "SharedVideoLightbox",
    "VIDEO_PREVIEW_LOADING_DELAY_MS",
    "closeActiveMediaPreviews",
    "releaseVideoElement",
    "useImageContextMenu",
    "FileVideoPreviewer",
    "UnavailableFileCard",
    "isSafeImageSourceUrl",
    "isSafeMediaStreamUrl",
    "__h",
    "__Frag",
    `${bodyCode}\nreturn ImageFilePreviewer;`,
  );
  const ImageFilePreviewer = loadPreviewer(
    stub("Button"),
    stub("Icon"),
    stub("Spinner"),
    stub("StateBlock"),
    stub("StateStage"),
    (...parts) => parts.filter(Boolean).join(" "),
    hooks.useCallback,
    hooks.useEffect,
    hooks.useRef,
    hooks.useState,
    n => `${n} B`,
    200,
    15000,
    stub("SharedImageLightbox"),
    stub("SharedVideoLightbox"),
    200,
    () => {},
    () => {},
    () => ({ close() {}, openForImage() {}, contextMenuNode: null }),
    stub("FileVideoPreviewer"),
    stub("UnavailableFileCard"),
    isSafeImageSourceUrl,
    isSafeMediaStreamUrl,
    createEl,
    Frag,
  );

  const renderOnce = props => {
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    dirtyState = false;
    return ImageFilePreviewer(props);
  };
  const findNode = (node, predicate) => {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    const list = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of list.flat(Infinity)) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
    return null;
  };
  const classTokens = node =>
    String(node?.props?.className ?? "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);

  const imgA = "/api/workspace/media/82851f113c67420cbebdc9acea0704c7c2a2ee76196a48a89e438ad0e8eae059";
  const imgB = "/api/workspace/media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const propsA = {
    filePath: "docs/architecture/elves-system-architecture.drawio.png",
    fileData: { path: "docs/architecture/elves-system-architecture.drawio.png", text: "", imageUrl: imgA, width: 2400, height: 1900 },
  };

  // 1. 加载态：展示居中状态文案，.file-image-viewport 必须隐藏且不与 Tailwind flex 共存（防止覆盖 [hidden]）
  const loadingTree = renderOnce(propsA);
  const statusEl = findNode(loadingTree, n => n.type === "p" && n.props?.role === "status");
  const loadingViewport = findNode(loadingTree, n => classTokens(n).includes("file-image-viewport"));
  const loadingImg = findNode(loadingTree, n => n.type === "img");
  assert.ok(statusEl, "图片加载态必须显示 role=status 占位文案");
  assert.equal(loadingViewport?.props?.hidden, true, "图片加载态 .file-image-viewport 必须保留 hidden 属性");
  assert.equal(classTokens(loadingViewport).includes("hidden"), true, "图片加载态 .file-image-viewport 必须使用 hidden（display: none）");
  assert.equal(classTokens(loadingViewport).includes("flex"), false, "图片加载态 .file-image-viewport 禁止同时挂载 flex 覆盖原生 hidden");

  // 2. 首次挂载 onLoad 先于首轮 useEffect 到达后冲刷 effect：不得被无条件重置回 loading
  loadingImg.props.onLoad({ currentTarget: { naturalWidth: 2400, naturalHeight: 1900 } });
  flushEffects();
  const readyTree = renderOnce(propsA);
  flushEffects();
  const readyViewport = findNode(readyTree, n => classTokens(n).includes("file-image-viewport"));
  const readyTrigger = findNode(readyTree, n => classTokens(n).includes("file-image-trigger"));
  const readyImg = findNode(readyTree, n => n.type === "img");
  assert.equal(dirtyState, false, "就绪态重渲染不得产生多余状态回退");
  assert.equal(
    findNode(readyTree, n => n.type === "p" && n.props?.role === "status"),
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
  const switchedLoadingTree = renderOnce(propsB);
  const switchedViewport = findNode(switchedLoadingTree, n => classTokens(n).includes("file-image-viewport"));
  assert.ok(
    findNode(switchedLoadingTree, n => n.type === "p" && n.props?.role === "status"),
    "切换图片源首帧须立即显示加载文案",
  );
  assert.equal(switchedViewport?.props?.hidden, true, "切换图片源首帧 .file-image-viewport 须立即隐藏");
  assert.equal(classTokens(switchedViewport).includes("hidden") && !classTokens(switchedViewport).includes("flex"), true, "切换图片源首帧须互斥切回 hidden");

  findNode(switchedLoadingTree, n => n.type === "img").props.onLoad({ currentTarget: { naturalWidth: 1200, naturalHeight: 800 } });
  flushEffects();
  const switchedReadyTree = renderOnce(propsB);
  const switchedReadyViewport = findNode(switchedReadyTree, n => classTokens(n).includes("file-image-viewport"));
  assert.equal(
    findNode(switchedReadyTree, n => n.type === "p" && n.props?.role === "status"),
    null,
    "新图片就绪后须移除加载文案",
  );
  assert.equal(switchedReadyViewport?.props?.hidden, false, "新图片就绪后须恢复显示视口");
  assert.equal(classTokens(switchedReadyViewport).includes("flex") && !classTokens(switchedReadyViewport).includes("hidden"), true, "新图片就绪后须切回 flex");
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

  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");
  const ctxMenuSrc = readFileSync(path.join(READER_DIR, "ReaderFileContextMenu.tsx"), "utf8");
  assert.match(readerSrc, /store\.getState\(\)\.authEpoch !== authEpoch/, "WorkspaceReader 仅在 store 尚未同步目标代次时回写 resetForAuthChange");
  assert.match(ctxMenuSrc, /prevAuthEpochRef\.current === authEpoch/, "useOpenInAppsPrefetch 须跳过首次挂载与同代次空重置");
  assert.match(ctxMenuSrc, /Object\.keys\(prev\)\.length === 0 \? prev : \{\}/, "useOpenInAppsPrefetch 空缓存不得写入新对象引用");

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
  const doneSnap = await new Promise(resolve => {
    driver.subscribe(snap => {
      emitCount++;
      if (snap && snap.lines.length === sampleLines.length) resolve(snap);
    });
    driver.sync({
      enabled: true,
      visible: true,
      tabId: "tab-hl",
      filePath: "Cargo.lock",
      sourceText: sampleText,
      linesPending: false,
      lineCount: sampleLines.length,
      getLine: idx => sampleLines[idx] ?? "",
      lastVisibleRowIndex: 4,
      targetLine: null,
    });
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
  driver.sync({
    enabled: true,
    visible: true,
    tabId: "tab-hl",
    filePath: "Cargo.lock",
    sourceText: sampleText,
    linesPending: false,
    lineCount: sampleLines.length,
    getLine: idx => sampleLines[idx] ?? "",
    lastVisibleRowIndex: 2,
    targetLine: null,
  });
  assert.equal(emitCount, emitsBeforeScroll, "已覆盖行范围内滚动不得重复触发高亮推送");
  driver.dispose();

  // 3. UIP-0309 / UIP-0333 / UIP-0344 与手机连带页头守卫
  const tabBarSrc = readFileSync(path.join(READER_DIR, "ReaderTabBar.tsx"), "utf8");
  const contentViewsSrc = readFileSync(path.join(READER_DIR, "ReaderContentViews.tsx"), "utf8");
  const standaloneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx"), "utf8");
  const mobileOverlaySrc = readFileSync(path.join(READER_DIR, "MobileReaderOverlay.tsx"), "utf8");
  assert.match(tabBarSrc, /workspace-reader-tab-select[^"]*leading-\[normal\]/, "UIP-0309：标签按钮须恢复 leading-[normal] 防止下伸字符裁切");
  assert.match(contentViewsSrc, /showDetailPathSubtitle = Boolean\([\s\S]*?displayBaseName\)/, "UIP-0333：根目录文件详情页头须去重路径");
  assert.match(standaloneSrc, /文件预览参数无效，请从文件或变更列表重新打开。[\s\S]{0,200}setRetryable\(true\)/, "UIP-0344：独立预览参数无效态须保留重试按钮");
  assert.match(mobileOverlaySrc, /activeTab\?\.kind === "files"\s*\?\s*"文件"/, "手机端文件树顶栏标题须还原为「文件」");
  assert.doesNotMatch(readerSrc, /activeTab\.kind === "files" && onLoadFiles/, "手机端文件树顶栏不得渲染刷新按钮");

  // 4. UIP-0014 / UIP-0310 / UIP-0311 / UIP-0312 / UIP-0315 / UIP-0316 基线回归守卫
  const buttonSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Button.tsx"), "utf8");
  const mobileNavSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/MobileBottomNav.tsx"), "utf8");
  assert.doesNotMatch(
    buttonSrc,
    /transition-\[background-color,border-color,color,opacity\]/,
    "UIP-0014：Button 须沿用 motion-overlays.css @layer base 的 0.15s ease 过渡",
  );
  assert.doesNotMatch(mobileNavSrc, /transition-\[background-color,color,opacity\]/, "UIP-0014 手机连带：MobileBottomNav 底栏按钮须沿用基线 0.15s ease 过渡");
  assert.match(
    readerSrc,
    /<aside[\s\S]*?aria-label="工作区标签面板"[\s\S]*?workspace-reader[^"]*flex-col/,
    "UIP-0310：阅读面板容器 aria-label 须为「工作区标签面板」且 flex-col",
  );
  assert.match(
    tabBarSrc,
    /role="tablist"\s+aria-label="工作区标签页"[\s\S]*?workspace-reader-tabs[^"]*items-stretch/,
    "UIP-0311：tablist aria-label 须为「工作区标签页」且 items-stretch",
  );
  assert.match(
    tabBarSrc,
    /workspace-reader-tab-select[^"]*rounded-\[7px\][^"]*py-\[5px\] pr-\[5px\] pl-\[9px\]/,
    "UIP-0312：标签按钮须恢复 5px 5px 5px 9px 内边距与 7px 圆角",
  );
  assert.match(tabBarSrc, /workspace-reader-tab-close[^"]*mr-\[3px\]/, "UIP-0312：标签关闭按钮 mr-[3px] 使最小宽标签按钮宽 71px");
  assert.match(tabBarSrc, /aria-label="隐藏标签页"\s+aria-expanded=\{panelOpen\}/, "UIP-0043 / UIP-0315：展开态显隐开关按钮须声明 aria-expanded={panelOpen}");
  assert.doesNotMatch(tabBarSrc, /workspace-reader-new-tab[^"]*transition-colors/, "UIP-0316：新建标签（+）按钮须沿用基线 0.15s ease 过渡");
  assert.doesNotMatch(tabBarSrc, /workspace-reader-toggle[^"]*transition-colors/, "UIP-0316：显隐开关按钮须沿用基线 0.15s ease 过渡");
});

test("PKG-S2-TABS-01：标签栏新标签图标/配色、新建与关闭按钮文案对齐及会话菜单分组头部按钮基线回归", () => {
  const tabBarSrc = readFileSync(path.join(READER_DIR, "ReaderTabBar.tsx"), "utf8");
  const sideMenuSrc = readFileSync(path.join(READER_DIR, "SideSessionMenu.tsx"), "utf8");
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");

  // UIP-0040 / UIP-0066：新标签页前置图标采用 14×14px、viewBox="0 0 20 20"（M5 10h10M10 5v10、strokeWidth 1.3），常规标签前置图标统一使用 var(--muted)
  assert.match(
    tabBarSrc,
    /if \(tab\.kind === "launcher"\)[\s\S]{0,420}viewBox="0 0 20 20"[\s\S]{0,160}width=\{14\}[\s\S]{0,60}height=\{14\}[\s\S]{0,160}strokeWidth=\{1\.3\}[\s\S]{0,160}<path d="M5 10h10M10 5v10" \/>/,
    "UIP-0040：新标签页前置图标须还原为 14×14px viewBox 0 0 20 20 自定义十字路径",
  );
  assert.match(
    tabBarSrc,
    /if \(tab\.kind === "launcher"\)[\s\S]{0,200}workspace-reader-tab-icon[^"]*text-muted/,
    "UIP-0066：新标签页前置图标须使用 text-muted（var(--muted)），不随激活态加深",
  );
  assert.doesNotMatch(tabBarSrc, /function renderTabLeadingIcon\([^)]*isActive/, "UIP-0066：标签前置图标不得按 isActive 切换为 text-fg / text-fg-secondary");

  // UIP-0041 / UIP-0046 / UIP-0313 / UIP-0314：新建标签「+」按钮无 mb-[3px]（top=9.5px / svgY=17.5px），aria-label 与 title 均为「新建标签页」
  assert.match(
    tabBarSrc,
    /aria-label="新建标签页"\s+title="新建标签页"[\s\S]{0,180}workspace-reader-new-tab/,
    "UIP-0046 / UIP-0314：新建标签「+」按钮 aria-label 与 title 须均为「新建标签页」",
  );
  assert.doesNotMatch(tabBarSrc, /workspace-reader-new-tab[^"]*mb-\[3px\]/, "UIP-0041 / UIP-0313：新建标签「+」按钮须移除 mb-[3px] 使垂直坐标与显隐开关齐平");

  // UIP-0042 / UIP-0043 / UIP-0044 / UIP-0045 / UIP-0047：关闭按钮文案与边距、容器与 tablist 无障碍名称
  assert.match(
    tabBarSrc,
    /aria-label=\{`关闭\$\{displayTitle\}`\}\s+title=\{`关闭\$\{displayTitle\}`\}/,
    "UIP-0047：标签关闭按钮 aria-label 与 title 须还原为基线「关闭<标题>」",
  );
  assert.match(tabBarSrc, /workspace-reader-tab-close[^"]*mr-\[3px\]/, "UIP-0042：标签关闭按钮须保持 mr-[3px]");
  assert.match(tabBarSrc, /aria-label="隐藏标签页"\s+aria-expanded=\{panelOpen\}/, "UIP-0043：展开态显隐开关须声明 aria-expanded={panelOpen}");
  assert.match(readerSrc, /<aside[\s\S]{0,120}aria-label="工作区标签面板"/, "UIP-0044：右侧多标签面板容器 aria-label 须为「工作区标签面板」");
  assert.match(tabBarSrc, /role="tablist"\s+aria-label="工作区标签页"/, "UIP-0045：tablist 容器 aria-label 须为「工作区标签页」");

  // UIP-0322（桌面与手机共用）：会话菜单分组头部操作按钮（子智能体展开箭头与新建侧边会话 +）须为 display: flex、line-height: 11px 与 13.75×13.75px（100%）SVG
  assert.match(
    sideMenuSrc,
    /aria-expanded=\{subagentsExpanded\}[\s\S]{0,360}className="elves-focus-ring flex size-\[1\.25em\][^"]*leading-none[^"]*"[\s\S]{0,220}<Icon[\s\S]{0,120}name="chevronDown"[\s\S]{0,80}size="100%"[\s\S]{0,80}strokeWidth=\{1\.8\}/,
    "UIP-0322：子智能体折叠箭头按钮须为 flex + leading-none（11px）与 100%（13.75×13.75px）SVG",
  );
  assert.match(
    sideMenuSrc,
    /data-menu-key="create"[\s\S]{0,420}className="elves-focus-ring flex size-\[1\.25em\][^"]*leading-none[^"]*"[\s\S]{0,160}<Icon name="plus" size="100%" strokeWidth=\{1\.8\} className="h-full w-full" \/>/,
    "UIP-0322：新建侧边会话「+」按钮须为 flex + leading-none（11px）与 100%（13.75×13.75px）SVG",
  );
  assert.doesNotMatch(sideMenuSrc, /inline-grid size-\[1\.25em\]/, "UIP-0322：会话菜单分组头部操作按钮不得使用 inline-grid");
});

test("PKG-S3-READER-02（UIP-0359 / UIP-0363）：子智能体与后台任务列表页头对齐文件/变更样式、无框刷新按钮及手机单页头防叠加", () => {
  const extSrc = readFileSync(path.join(READER_DIR, "ReaderExtensionViews.tsx"), "utf8");
  const listViewsSrc = readFileSync(path.join(READER_DIR, "ReaderListViews.tsx"), "utf8");
  const dispatcherSrc = readFileSync(path.join(READER_DIR, "ReaderTabContentDispatcher.tsx"), "utf8");
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");

  // 1. UIP-0359 / UIP-0363：页头样式类与还原后的文件/变更页头（UIP-0324 / UIP-0346）逐项一致
  const listHeaderClass = listViewsSrc.match(/<header className="([^"]*session-tools-heading[^"]*)"/)?.[1] ?? "";
  const extHeaderClass = extSrc.match(/const READER_EXTENSION_LIST_HEADER_CLASS =\s*"([^"]+)"/)?.[1] ?? "";
  assert.ok(listHeaderClass.length > 0, "ReaderListViews.tsx 须包含 .session-tools-heading 页头样式");
  assert.equal(extHeaderClass, listHeaderClass, "UIP-0359 / UIP-0363：子智能体与后台任务列表页头底色、底边框与高度须与文件/变更页头完全一致");

  // 2. 刷新按钮采用无框透明 32×32 图标按钮（border-width 0px），且两列表均保留名称、计数（子智能体）与刷新入口
  assert.match(
    extSrc,
    /const READER_EXTENSION_REFRESH_BUTTON_CLASS =\s*"session-tools-refresh h-8 w-8 min-h-8 min-w-8 shrink-0 border-0 bg-transparent text-fg"/,
    "UIP-0359 / UIP-0363：列表页头刷新按钮须为 32×32 border-0 bg-transparent 无框样式",
  );
  assert.match(
    extSrc,
    /data-reader-view="subagents"[\s\S]{0,650}<header className=\{READER_EXTENSION_LIST_HEADER_CLASS\}>[\s\S]{0,420}>子智能体<\/h2>[\s\S]{0,360}summaryLabel[\s\S]{0,420}variant="plain"[\s\S]{0,180}aria-label="刷新子智能体列表"[\s\S]{0,180}className=\{READER_EXTENSION_REFRESH_BUTTON_CLASS\}/,
    "UIP-0359：SubagentsListView 须保留页头名称、计数与无框无悬停背景刷新按钮",
  );
  assert.match(
    extSrc,
    /data-reader-view="records"[\s\S]{0,650}<header className=\{READER_EXTENSION_LIST_HEADER_CLASS\}>[\s\S]{0,360}>后台任务<\/h2>[\s\S]{0,420}variant="plain"[\s\S]{0,180}aria-label="刷新后台任务记录"[\s\S]{0,180}className=\{READER_EXTENSION_REFRESH_BUTTON_CLASS\}/,
    "UIP-0363：TaskRecordsListView 须保留页头名称与无框无悬停背景刷新按钮",
  );
  assert.doesNotMatch(
    extSrc,
    /variant="secondary"[^>]*aria-label="刷新(?:子智能体列表|后台任务记录)"/,
    'UIP-0359 / UIP-0363：子智能体与后台任务列表刷新按钮不得保留带外框的 variant="secondary"',
  );

  // 3. 手机连带修复：透传 hideDetailHeader 消除双页头/双刷新按钮，并在 MobileReaderOverlay 顶栏补回子智能体计数摘要
  assert.match(
    dispatcherSrc,
    /<SubagentsListView[\s\S]{0,260}hideDetailHeader=\{hideDetailHeader\}/,
    "UIP-0359 手机连带：SubagentsListView 必须透传 hideDetailHeader 防止移动端双页头",
  );
  assert.match(
    dispatcherSrc,
    /<TaskRecordsListView[\s\S]{0,260}hideDetailHeader=\{hideDetailHeader\}/,
    "UIP-0363 手机连带：TaskRecordsListView 必须透传 hideDetailHeader 防止移动端双页头",
  );
  const mobileOverlaySrc = readFileSync(path.join(READER_DIR, "MobileReaderOverlay.tsx"), "utf8");
  assert.match(
    mobileOverlaySrc,
    /if \(activeTab\.kind === "subagents"\)[\s\S]{0,260}formatSubagentsSummaryLabel\(/,
    "UIP-0359 手机连带：MobileReaderOverlay 顶栏副标题须展示子智能体计数摘要（如「55 已完成」）",
  );
  assert.match(
    mobileOverlaySrc,
    /activeTab\?\.kind === "subagents"\s*\?\s*"刷新子智能体列表"/,
    "UIP-0359 手机连带：MobileReaderOverlay 须为 subagents 刷新按钮声明语义 aria-label",
  );
  assert.match(
    mobileOverlaySrc,
    /activeTab\?\.kind === "records"\s*\?\s*"刷新后台任务记录"/,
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

test("2026-12-18 回归：全入口 HTML 文件默认预览显示（带行号/切源码/非桌面保持源码，超 4 MiB HTTP 413 自动降级源码）", async () => {
  const { shouldOpenHtmlAsPreview, isOversizedHtmlPreviewError } = await importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerModels.ts");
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

  // 2) ReaderController.openFileTab 协议流：默认 HTML 预览 / 带行号进源码 / preferSource 进源码 / 413 自动无缝降级源码 / 非桌面进源码
  const validHex40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
  const calls = [];
  const store = createReaderStore({ storage: null });
  let htmlCapable = true;
  const controller = createReaderController({
    readerStore: store,
    getCapabilities: () => ({ workspaceFilePreview: true, workspaceHtmlPreview: htmlCapable, workspaceChangesLive: false }),
    transport: {
      request: async (endpoint, options = {}) => {
        calls.push({ endpoint, path: options.body?.path });
        if (endpoint === "/api/workspace/html-preview-session") {
          if (options.body?.path === "huge.html") {
            const err = new Error("HTML 文件超过 4 MiB");
            err.status = 413;
            throw err;
          }
          return {
            ok: true,
            leaseId: "lease-default-1",
            url: `http://elves-preview-${validHex40}.localhost:45223/preview/lease-default-1/${encodeURIComponent(options.body?.path || "demo.html")}`,
          };
        }
        return { ok: true, path: options.body?.path, text: "<html><body>ok</body></html>", size: 28 };
      },
    },
  });

  const identity = { scopeKey: "thread:html-def-1", threadId: "html-def-1" };
  store.getState().setActiveSessionScope(identity.scopeKey);

  // 默认打开普通 HTML -> 进入 html-preview
  const previewId = await controller.openFileTab(identity, "temp/compare.html");
  const previewTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === previewId);
  assert.equal(previewTab?.kind, "html-preview", "桌面端打开 HTML 文件默认须进入 html-preview 预览模式");

  // 带正整数行号 -> 临时进入源码
  const lineSourceId = await controller.openFileTab(identity, "temp/compare.html", { line: 8 });
  const lineSourceTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === lineSourceId);
  assert.equal(lineSourceTab?.kind, "file");
  assert.equal(lineSourceTab?.line, 8);

  // 显式 preferSource -> 进入源码不回弹
  const explicitSourceId = await controller.openFileTab(identity, "temp/other.html", { preferSource: true });
  const explicitSourceTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === explicitSourceId);
  assert.equal(explicitSourceTab?.kind, "file");

  // 超 4 MiB HTML（后端返回 413）-> 自动移除预览标签并无缝降级打开源码
  const hugeId = await controller.openFileTab(identity, "huge.html");
  const hugeTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === hugeId);
  assert.equal(hugeTab?.kind, "file", "HTTP 413 超大 HTML 必须自动降级为源码视图");
  assert.equal(
    store.getState().sessions[identity.scopeKey].tabs.some(t => t.path === "huge.html" && t.kind === "html-preview"),
    false,
    "降级后不得残留失败的 huge.html 预览标签",
  );

  // 非桌面端（workspaceHtmlPreview=false）-> 保持源码且不请求预览租约
  const prevLeaseCalls = calls.filter(c => c.endpoint === "/api/workspace/html-preview-session").length;
  htmlCapable = false;
  const remoteId = await controller.openFileTab(identity, "remote.html");
  const remoteTab = store.getState().sessions[identity.scopeKey].tabs.find(t => t.id === remoteId);
  assert.equal(remoteTab?.kind, "file", "非桌面端打开 HTML 须保持源码模式");
  assert.equal(calls.filter(c => c.endpoint === "/api/workspace/html-preview-session").length, prevLeaseCalls, "非桌面端绝不能请求预览租约");
  controller.dispose();

  // 3) WorkspaceReader 与 FilePreviewStandaloneApp 接线核对
  const readerSrc = readFileSync(path.join(READER_DIR, "WorkspaceReader.tsx"), "utf8");
  const standaloneSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/FilePreviewStandaloneApp.tsx"), "utf8");
  assert.match(readerSrc, /shouldOpenHtmlAsPreview\(path, \{ allowHtmlPreview: allowHtmlPreview && Boolean\(onLoadHtmlPreview\), line, preferSource \}\)/);
  assert.match(standaloneSrc, /if \(openedTab\?\.kind === "html-preview"\)/, "独立预览窗打开 HTML 同样须默认挂载 HtmlPreviewView");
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
