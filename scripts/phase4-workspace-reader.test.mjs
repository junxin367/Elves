import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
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
  formatCompressionRatio,
  formatDurationCompact,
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
  const workspaceSource = `${sources.get("WorkspaceReader.tsx") ?? ""}\n${sources.get("useReaderHooks.ts") ?? ""}`;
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
