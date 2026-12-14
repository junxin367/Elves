// 行内 @ 工作区文件/目录提及（方案 A1 青绿无底框，编辑区与气泡 100% 同款）专项单元测试：
// 1. 纯规则模块：格式化（含空格/目录）、提取（跳过代码块/行内代码/邮箱/非法路径/32 项上限）、同名消歧、Codex Mention 去重与 4 键草稿序列化；
// 2. 触发与粘贴：readAtQuery 防邮箱误触与引号含空格支持、parsePastedFileMentionsFromHtml；
// 3. 序列化与队列展示：composerPrompt 原位混排 Skill + @文件；
// 4. 气泡渲染与 DOMPurify：三态渲染（存在/不存在/待探测）、防误伤邮箱/行内代码/代码块、安全属性过滤；
// 5. 主题对比度：--file-mention-text 在浅/深色主题下对编辑区与用户气泡均 >= 4.5:1；
// 6. 6 处 /api/workspace/mention-search 端点同步契约。

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MAX_FILE_MENTIONS,
  computeFileMentionDisplayMap,
  extractInlineFileMentionPaths,
  formatFileMentionToken,
  isMentionOwnedByInlineFileMentions,
  normalizeFileMentionPath,
  parseFileMentionPath,
  sameFileMentionsList,
  scanInlineFileMentions,
  serializeFileMentionDraftEntry,
  validFileMentionSelection,
} from "../assets/harness/features/composer/file-mentions.js";
import { parsePastedFileMentionsFromHtml, readAtQuery } from "../assets/harness/features/composer/composer-rules.js";
import { appearanceContrastRatio, appearanceThemeColors, mixColor } from "../assets/harness/features/appearance/theme.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { withHarnessMocks } from "./harness-esm-loader.mjs";
import { createFakeTimers, deferred, nextTick } from "./harness-ui-state/fixtures.mjs";
import { mockModules, stub, createPopupMock } from "./harness-ui-state/modules.mjs";
import {
  createApiOverrides,
  createComposerEditorBindingParams,
  createComposerEditorBindingsMocks,
  createDomOverrides,
  createFullCoreStateOverrides,
  createIconOverrides,
  createMiniDom,
  createMiniDomGlobals,
  createSessionFilesMocks,
  createTestMarkdown,
  registerDefaultActions,
} from "./harness-ui-state/r30-media-stream-fixture.mjs";

const noop = () => {};
const asyncNoop = async () => {};
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const assetRoot = path.join(rootDir, "assets/harness");

let cachedComposerPromptModulesPromise = null;

// 复用型 ESM 夹具：真实加载 prompt-editor.js 与 input-content.js（及其内部真实的 file-mentions / quotes/model / skill-path），
// 仅 Mock ProseMirror 与主面板/UI 边界依赖，彻底替代源码切片与 node:vm；3 处纯函数回归用例共享同一只读模块实例。
async function withComposerPromptModules(fn) {
  if (!cachedComposerPromptModulesPromise) {
    cachedComposerPromptModulesPromise = withHarnessMocks(
      mockModules(["platform", "mainNavigation", "approvalDeck", "skillCatalog", "goalState", "scheduledState", "capabilities"], {
        prosemirrorEsm: { TextSelection: {}, closeHistory: noop },
        clipboard: { serializeRichSkillSelection: () => "" },
        paneRegistry: {
          canMainPaneTakeFocus: () => false,
          conversationPaneFromNode: () => null,
          getFocusedConversationPane: () => null,
          getMainPaneAttachments: () => [],
          getMainPaneComposer: () => null,
          getMainPaneRef: () => null,
          readMainComposerState: () => ({ selectedSkills: [] }),
          readMainSessionState: () => ({}),
        },
        coreState: { getPageLeaving: () => false, session: null },
        prosemirrorPrompt: {
          extractStateFromDoc: () => ({}),
          getPromptPmView: () => null,
          plainOffsetToPmPos: (_d, p) => p,
          pmPosToPlainOffset: (_d, p) => p,
          serializePmRangeForClipboard: () => "",
        },
      }),
      async loader => {
        const [promptEditor, inputContent] = await Promise.all([
          loader.importModule("features/composer/prompt-editor.js"),
          loader.importModule("features/composer/input-content.js"),
        ]);
        return { promptEditor, inputContent };
      },
    );
  }
  return fn(await cachedComposerPromptModulesPromise);
}

function createLocalFileActionsMocks({
  dom,
  apiHandler,
  mainSessionState,
  session,
  platformOverrides = {},
  popupOverrides = null,
  openInOverrides = {},
  includeRealPopup = true,
}) {
  const plain = ["workspacePreview", "notice", "relatedState", "threadCache"];
  const overrides = {
    platform: {
      desktopWindowBridge: () => null,
      isAndroidContainer: () => false,
      openAndroidBrowser: asyncNoop,
      ...platformOverrides,
    },
    clipboard: { copyText: async () => true },
    paneRegistry: { readMainSessionState: () => mainSessionState },
    coreState: { getPageLeaving: () => false, session },
    capabilities: { privateInputScope: () => "scope-1" },
    openIn: {
      applicationIcon: name => dom.makeEl("span", `icon-${name}`),
      fileOpenInMenu: () => null,
      ...openInOverrides,
    },
    quotesSelection: {
      resolveTargetWritablePane: () => ({
        composer: { canInsertFileMention: () => true, insertFileMention: () => ({ ok: true }) },
      }),
    },
    api: { api: apiHandler },
  };
  if (includeRealPopup) {
    overrides.fileReference = {
      localFileReference: value => ({ path: value, name: value.split(/[\\/]/).at(-1) || value, line: null }),
      normalizeAbsoluteMentionPath: value => value,
      normalizeWorkspaceRelativePath: normalizeFileMentionPath,
    };
    overrides.skillPath = { isOpenableSkillPath: () => false, normalizeSkillFilePath: value => value };
    overrides.dom = createDomOverrides(dom.makeEl, dom.document);
    overrides.icons = createIconOverrides(dom.makeEl);
    overrides.input = { createSearchInput: () => dom.makeEl("input") };
    overrides.position = {
      menuHorizontalLeft: (box, w, vp, pad) => Math.max(vp.left + pad, Math.min(box.left, vp.left + vp.width - w - pad)),
    };
  }
  if (popupOverrides) overrides.popup = popupOverrides;
  return mockModules(plain, overrides);
}

function createSidebarActionsMocks() {
  return mockModules(
    [
      "platform",
      "workspacePreview",
      "button",
      "clipboard",
      "dialog",
      "dom",
      "icons",
      "notice",
      "popup",
      "coreActions",
      "paneRegistry",
      "quotesSelection",
      "relatedState",
      "deletionState",
    ],
    {
      input: { createTextInput: () => ({}) },
      coreState: { getConnected: () => true, session: null, getSidebar: () => null },
      localFiles: {
        buildFileContextMenuOptions: () => [],
        openLocalFileInBrowser: noop,
        openPopupWithFileCapabilities: noop,
        prefetchFileMenuCapabilities: noop,
        resolveFileCopyPaths: () => ({}),
      },
      drafts: { recoveryGeneration: 0 },
      capabilities: {
        anyBackendConnected: () => true,
        normalizeRelatedView: v => v,
        privateInputScope: () => "scope",
        validRelatedThreadId: () => false,
      },
      openIn: { fileOpenInMenu: () => null },
      sharedState: {
        sharedSettingsState: { ready: false, settings: { sidebar: {} } },
        subscribeSharedSettings: () => noop,
      },
    },
  );
}

function createChangesViewsFixture(dom, onFileContextMenu) {
  const fileList = dom.makeEl("div");
  const detail = dom.makeEl("div");
  dom.document.body.append(fileList, detail);
  const project = {
    number: 1,
    rendered: "",
    listView: dom.makeEl("div"),
    buttons: new Map(),
    groups: new Map(),
    repos: new Map(),
    searchCollapsed: new Set(),
    ui: { query: "", scrollTop: 0, collapsed: {}, wrap: false },
    list: {
      revision: "rev-1",
      root: "/repo",
      repositories: [{ path: "", root: "/repo" }],
      files: [{ path: "src/index.js", status: "M", section: "unstaged", repository: "" }],
    },
  };
  const store = {
    state: { project, displayedProject: null },
    ownsProject: p => p === project,
    markViewChanged: noop,
    finishDetailRequest: noop,
  };
  return {
    fileList,
    project,
    options: {
      getContext: () => ({ threadId: "t-1", contextKey: "t-1" }),
      openImagePreview: noop,
      onFileContextMenu,
      navigationOwner: "nav-1",
      store,
      dom: {
        changesStatus: dom.makeEl("p"),
        fileSearch: dom.makeEl("input"),
        fileSearchControl: { sync: noop },
        fileList,
        rootLocation: { set: noop, setPath: noop, setBranch: noop },
        detail,
        detailTitle: dom.makeEl("h2"),
        detailLocation: { set: noop, setPath: noop, setBranch: noop },
        detailControls: dom.makeEl("div"),
        diffStats: dom.makeEl("span"),
        wrapButton: dom.makeEl("button"),
        wrapButtonSkel: dom.makeEl("span"),
        detailNotice: dom.makeEl("p"),
        detailControlsScroll: { sync: noop },
      },
      hooks: { isDisposed: () => false },
    },
  };
}

async function withSessionMenuControllerFixture(
  {
    apiHandler = async () => ({ ok: true }),
    promptEditorOverrides = {},
    sessionOverrides = {},
    sidebar = { projects: [], threads: [] },
    stateOverrides = {},
    capabilities = { writable: true, fixedThread: false, fileMentions: true },
    attachments = { openFilePicker: noop },
    withForm = false,
    focusPrompt = false,
    onRememberDraft = noop,
  },
  run,
) {
  const dom = createMiniDom();
  const prompt = dom.makeEl("div", "prompt");
  const fileMentionMenu = dom.makeEl("div", "composer-popover");
  fileMentionMenu.hidden = true;
  const skillMenu = dom.makeEl("div");
  skillMenu.hidden = true;
  const modelMenu = dom.makeEl("div");
  modelMenu.hidden = true;
  dom.document.body.append(prompt, fileMentionMenu, skillMenu, modelMenu);
  if (focusPrompt) dom.document.activeElement = prompt;

  return withHarnessMocks(
    mockModules(["platform", "attachments", "fileIcons", "notice", "overlayCoordinator", "skills", "shellState"], {
      dom: createDomOverrides(dom.makeEl, dom.document),
      icons: createIconOverrides(dom.makeEl),
      popup: createPopupMock({ activePopup: null, pendingPopup: null }),
      paneRegistry: { conversationPaneFromNode: () => null },
      coreState: createFullCoreStateOverrides({
        session: {
          transport: "desktop",
          readOnly: false,
          device: { id: "dev-1" },
          capabilities: { workspaceMentionSearch: true },
          ...sessionOverrides,
        },
        sidebar,
      }),
      api: createApiOverrides(apiHandler, { operationErrorState: () => null, receiptResultState: () => null }),
      promptEditor: stub("promptEditor", {
        skillIdentity: s => s?.path || "",
        skillNodeKey: s => s?.path || "",
        resolvePromptSelectionRange: () => null,
        promptSlashSegmentStart: () => -1,
        serializeComposerPromptParts: () => ({ prompt: "", fileMentionsWithRanges: [], inlineQuotesWithRanges: [] }),
        serializePromptSelectionForClipboard: () => "",
        ...promptEditorOverrides,
      }),
    }),
    async loader => {
      await registerDefaultActions(loader);
      const { createSessionMenuController } = await loader.importModule("features/composer/session-menu-controller.js");
      const createController = () =>
        createSessionMenuController({
          pane: { id: "main", primaryMain: true, visible: true, mode: "main", refs: {}, isActiveThread: () => false },
          state: { sending: false, selectedSkills: [], selectedFileMentions: [], selectedGoal: false, selectedScheduledAt: null, ...stateOverrides },
          dom: {
            ...(withForm ? { form: dom.makeEl("form") } : {}),
            prompt,
            addBtn: dom.makeEl("button"),
            modelBtn: dom.makeEl("button"),
            modelMenu,
            skillMenu,
            skillMenuId: "sm",
            fileMentionMenu,
            fileMentionMenuId: "fm",
            contextInfoBtn: dom.makeEl("button"),
            projectSelect: null,
          },
          capabilities,
          attachments,
          lifecycleAbort: new AbortController(),
          getThreadId: () => "thread-1",
          activeThread: () => ({ id: "thread-1", cwd: "/repo" }),
          isCreating: () => false,
          getDraftKey: () => "thread-1",
          activePaneBackend: () => "codex",
          activePaneInstanceId: () => "codex:local",
          isReadOnly: () => false,
          isDisposed: () => false,
          hasPendingReceipt: () => false,
          goalComposerReason: () => "",
          rememberDraft: onRememberDraft,
          updateComposer: noop,
        });
      return run({ loader, dom, prompt, fileMentionMenu, createController });
    },
    {
      globals: {
        document: dom.document,
        window: dom.window,
        localStorage: createMiniDomGlobals(dom).localStorage,
        sessionStorage: createMiniDomGlobals(dom).sessionStorage,
        matchMedia: dom.window.matchMedia,
        requestAnimationFrame: dom.window.requestAnimationFrame,
        cancelAnimationFrame: dom.window.cancelAnimationFrame,
      },
    },
  );
}

test("[行内 @文件提及] 纯规则：格式化、提取、防误伤、同名消歧、4 键序列化与 Codex 去重", () => {
  // 1) 路径规范化与格式化
  assert.equal(normalizeFileMentionPath("crates\\elves-harness\\src\\quote_refs.rs"), "crates/elves-harness/src/quote_refs.rs");
  assert.equal(normalizeFileMentionPath("assets/harness/features/quotes/"), "assets/harness/features/quotes");
  assert.deepEqual(parseFileMentionPath("assets/harness/features/quotes/"), {
    path: "assets/harness/features/quotes",
    isDirHint: true,
  });
  assert.equal(normalizeFileMentionPath("../secret.txt"), "");
  assert.equal(normalizeFileMentionPath(".git/config"), "");
  assert.equal(normalizeFileMentionPath("C:\\Windows\\win.ini"), "");

  assert.equal(formatFileMentionToken("crates/elves-harness/src/quote_refs.rs", false), "@crates/elves-harness/src/quote_refs.rs");
  assert.equal(formatFileMentionToken("assets/harness/features/quotes", true), "@assets/harness/features/quotes/");
  assert.equal(formatFileMentionToken("docs/产品 设计/需求 评审.md", false), '@"docs/产品 设计/需求 评审.md"');

  // 2) 正文提取：跳过邮箱、行内反引号、围栏代码块与非法路径
  const mixedText = [
    "通知 user@example.com，对比 @crates/elves-harness/src/quote_refs.rs 与（@assets/harness/features/quotes/）",
    '并更新 @"docs/产品 设计/需求 评审.md"，注意 `@src/in_code.rs` 与 @../outside.txt、@.git/HEAD 均不能提取：',
    "```ts",
    '@Component("x") // @assets/harness/style.css',
    "```",
  ].join("\n");
  const extracted = extractInlineFileMentionPaths(mixedText);
  assert.deepEqual(extracted, [
    { path: "crates/elves-harness/src/quote_refs.rs", isDirHint: false },
    { path: "assets/harness/features/quotes", isDirHint: true },
    { path: "docs/产品 设计/需求 评审.md", isDirHint: false },
  ]);

  // 3) 32 条上限截断
  const manyText = Array.from({ length: 40 }, (_, i) => `@src/file_${i}.rs`).join(" ");
  assert.equal(extractInlineFileMentionPaths(manyText).length, MAX_FILE_MENTIONS);

  // 4) 同名文件动态消歧
  const map = computeFileMentionDisplayMap([
    "crates/elves-harness/src/claude_local/mod.rs",
    "crates/elves-harness/src/antigravity/mod.rs",
    "crates/elves-harness/src/quote_refs.rs",
    "assets/harness/features/quotes/",
  ]);
  assert.deepEqual(map.get("crates/elves-harness/src/claude_local/mod.rs"), {
    prefix: "claude_local/",
    base: "mod.rs",
    fullText: "claude_local/mod.rs",
  });
  assert.deepEqual(map.get("crates/elves-harness/src/antigravity/mod.rs"), {
    prefix: "antigravity/",
    base: "mod.rs",
    fullText: "antigravity/mod.rs",
  });
  assert.deepEqual(map.get("crates/elves-harness/src/quote_refs.rs"), {
    prefix: "",
    base: "quote_refs.rs",
    fullText: "quote_refs.rs",
  });
  assert.deepEqual(map.get("assets/harness/features/quotes"), {
    prefix: "",
    base: "quotes/",
    fullText: "quotes/",
  });

  // 5) 严格 4 键草稿序列化（对齐 queue_input.rs 白名单）
  const serialized = serializeFileMentionDraftEntry(
    {
      path: "crates/elves-harness/src/quote_refs.rs",
      name: "quote_refs.rs",
      isDir: false,
      unresolved: true,
      _offset: 12,
      extra: "drop-me",
    },
    100,
  );
  assert.deepEqual(Object.keys(serialized).sort(), ["_offset", "isDir", "name", "path"]);
  assert.equal(sameFileMentionsList([serialized], [{ ...serialized }]), true);

  // 6) Codex 原生 UserInput::Mention 去重（保护暂存上传目录不被误吞）
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\repo\\crates\\elves-harness\\src\\quote_refs.rs", "对比 @crates/elves-harness/src/quote_refs.rs", "E:\\repo"),
    true,
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions(
      "C:\\Users\\demo\\AppData\\Local\\Elves\\desktop-input-files\\abc\\quote_refs.rs",
      "对比 @crates/elves-harness/src/quote_refs.rs",
      "E:\\repo",
    ),
    false,
    "暂存上传目录附件绝不能被行内文件去重误吞",
  );
});

test("[行内 @文件提及] readAtQuery 防邮箱误触与引号含空格支持 + 无 DOMParser 安全降级", () => {
  assert.equal(readAtQuery({ value: "user@example.com", selectionStart: 16, selectionEnd: 16 }), null, "邮箱绝不触发 @ 菜单");
  assert.equal(readAtQuery({ value: "foo@bar", selectionStart: 7, selectionEnd: 7 }), null, "标识符中间 @ 不触发");

  const atStart = readAtQuery({ value: "@qref", selectionStart: 5, selectionEnd: 5 });
  assert.deepEqual(atStart, { query: "qref", raw: "qref", quoted: false, start: 0, end: 5 });

  const afterCn = readAtQuery({ value: "对比，@model", selectionStart: 9, selectionEnd: 9 });
  assert.deepEqual(afterCn, { query: "model", raw: "model", quoted: false, start: 3, end: 9 });

  const quoted = readAtQuery({ value: '更新 @"docs/产品 设计', selectionStart: 15, selectionEnd: 15 });
  assert.deepEqual(quoted, { query: "docs/产品 设计", raw: '"docs/产品 设计', quoted: true, start: 3, end: 15 });

  // Node 无 DOMParser 时安全返回 null 不抛异常
  assert.equal(
    parsePastedFileMentionsFromHtml(
      '<div><span data-elves-file-mention="1" data-file-mention-path="crates/elves-harness/src/quote_refs.rs">quote_refs.rs</span></div>',
    ),
    null,
  );
});

test("[行内 @文件提及] markdown-renderer：气泡三态渲染、防误伤代码/邮箱与 DOMPurify 白名单", async () => {
  const { markdown } = await createTestMarkdown();

  const verdicts = new Map([
    ["crates/elves-harness/src/quote_refs.rs", true],
    ["assets/harness/features/quotes", true],
    ["docs/产品 设计/需求 评审.md", true],
    ["crates/elves-harness/src/deleted.rs", false],
  ]);
  const html = markdown(
    '检查 @crates/elves-harness/src/quote_refs.rs、@assets/harness/features/quotes/、@"docs/产品 设计/需求 评审.md"、@crates/elves-harness/src/deleted.rs、@README.md，通知 dev@elves.app，代码 `@src/a.rs`。\n\n```ts\n@Component("x") // @assets/harness/style.css\n```',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: p => (verdicts.has(p) ? verdicts.get(p) : null),
    },
  );

  // 确认存在 -> 可点击 <a> 青绿无底框芯片（含普通路径、目录带尾 / 与含空格引号路径）
  assert.match(
    html,
    /<a class="inline-file message-file-mention" href="#project-file" data-elves-file-mention="1" data-file-mention-path="crates\/elves-harness\/src\/quote_refs\.rs"/,
  );
  assert.match(html, /data-file-mention-path="assets\/harness\/features\/quotes" data-file-mention-dir="true"/);
  assert.match(html, /data-file-mention-path="docs\/产品 设计\/需求 评审\.md" data-file-mention-dir="false"/);
  // 确认不存在 -> 灰字降级 <span>
  assert.match(
    html,
    /<span class="inline-file message-file-mention" data-elves-file-mention="1" data-file-mention-path="crates\/elves-harness\/src\/deleted\.rs"[^>]*data-file-mention-unresolved="true"/,
  );
  // 未命中缓存 -> 待探活 pending-file-mention（根目录单文件名 @README.md 也正常识别）
  assert.match(
    html,
    /<span class="inline-file message-file-mention pending-file-mention" data-elves-file-mention="1" data-file-mention-path="README\.md"[^>]*data-pending-file-mention="true"/,
  );
  // 邮箱、行内代码、代码块绝不误变芯片
  assert.doesNotMatch(html, /data-file-mention-path="(?:example|elves\.app|src\/a\.rs|assets\/harness\/style\.css)/);

  // 非用户消息（AI 回复）不触发 @ 文件提及
  const aiHtml = markdown("参考 @crates/elves-harness/src/quote_refs.rs", [], {
    userMessage: false,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => true,
  });
  assert.doesNotMatch(aiHtml, /message-file-mention/);
});

test("[行内 @文件提及] 主题对比度：--file-mention-text 浅/深色对编辑区与用户气泡均 >= 4.5:1", () => {
  for (const mode of ["light", "dark"]) {
    const background = mode === "dark" ? "#171717" : "#ffffff";
    const foreground = mode === "dark" ? "#ececec" : "#1f1f1f";
    const colors = appearanceThemeColors(mode, {
      accent: mode === "dark" ? "#7cc0ff" : "#2563a6",
      background,
      foreground,
      contrast: mode === "dark" ? 60 : 45,
    });
    assert.ok(colors["file-mention-text"], `${mode} 模式应输出 file-mention-text`);
    const composerBg = colors["composer-bg"];
    const bubbleBg = mixColor(background, foreground, 0.05);
    assert.ok(appearanceContrastRatio(colors["file-mention-text"], composerBg) >= 4.5, `${mode} 编辑区对比度须 >= 4.5`);
    assert.ok(appearanceContrastRatio(colors["file-mention-text"], bubbleBg) >= 4.5, `${mode} 用户气泡对比度须 >= 4.5`);
  }
});

test("[行内 @文件提及] 6 处 /api/workspace/mention-search 端点与样式同款契约校验", async () => {
  const [httpApiRs, channelsRs, devHarness, androidOrigin, channelsMod] = await Promise.all([
    readFile(path.join(rootDir, "crates/elves-harness/src/http_api.rs"), "utf8"),
    readFile(path.join(rootDir, "crates/elves-harness/src/channels.rs"), "utf8"),
    readFile(path.join(rootDir, "scripts/dev-harness.mjs"), "utf8"),
    readFile(path.join(rootDir, "apps/elves-android/app/src/main/java/com/junxin367/elves/ServiceOrigin.java"), "utf8"),
    import("../assets/harness/channels.js"),
  ]);
  for (const [name, content] of [
    ["http_api.rs", httpApiRs],
    ["channels.rs", channelsRs],
    ["dev-harness.mjs", devHarness],
    ["ServiceOrigin.java", androidOrigin],
  ]) {
    assert.match(content, /\/api\/workspace\/mention-search/, `${name} 必须同步登记 /api/workspace/mention-search`);
  }
  assert.ok(
    channelsMod.WORKSPACE_READ_ENDPOINTS.some(entry => entry?.path === "/api/workspace/mention-search") &&
      channelsMod.WORKSPACE_READ_ENDPOINT_BY_PATH.has("/api/workspace/mention-search"),
    "channels.js 必须同步登记 /api/workspace/mention-search 读端点",
  );
  const css = loadHarnessCss();
  assert.ok(css.getProperties("--file-mention-text").length > 0, "样式表须声明 --file-mention-text @property");
  const sharedMentionRules = css.findRules(
    (_sel, rule) => rule.normalizedSelectors.includes(".inline-file") && rule.normalizedSelectors.includes(".message-file-mention"),
    { media: null },
  );
  assert.ok(sharedMentionRules.length > 0, "编辑区与气泡文件芯片须共享同款方案 A 青绿无底框样式");
});

test("[行内 @文件提及] 第 1 轮审查回归：停顿字符、未闭合引号、4空格缩进、转义引号/星号、目录类型校正与 _order 保序", async () => {
  // 1) 逗号/分号/中文引号停顿 + 未闭合 @" 不吞同行 + 4 空格缩进不误判围栏
  const r1Extracted = extractInlineFileMentionPaths('查看“@src/a.rs”,@src/b.rs;@src/c.rs!@"unclosed @src/d.rs\n    ```\n@src/e.rs');
  assert.deepEqual(
    r1Extracted.map(x => x.path),
    ["src/a.rs", "src/b.rs", "src/c.rs", "src/d.rs", "src/e.rs"],
  );

  // 2) 气泡渲染：引号内转义引号/Markdown 星号不拆词 + 逗号分隔 + 目录真实类型校正
  const { markdown } = await createTestMarkdown();
  const kindMap = new Map([
    ['docs/a "b".md', { exists: true, kind: "file" }],
    ["docs/a *b*.md", { exists: true, kind: "file" }],
    ["crates/elves-harness", { exists: true, kind: "directory" }],
    ["src/a.rs", { exists: true, kind: "file" }],
    ["src/b.rs", { exists: true, kind: "file" }],
  ]);
  const r1Html = markdown('对比 @"docs/a \\"b\\".md"、@"docs/a *b*.md"、@crates/elves-harness、@src/a.rs,@src/b.rs', [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: (p, opts) => {
      if (!kindMap.has(p)) return null;
      const entry = kindMap.get(p);
      return opts?.includeDirectories ? entry : entry.kind === "file";
    },
  });
  assert.match(r1Html, /data-file-mention-path="docs\/a &quot;b&quot;\.md"/, "含转义引号的路径必须渲染为芯片");
  assert.match(r1Html, /data-file-mention-path="docs\/a \*b\*\.md"/, "含 Markdown 星号的路径必须不被拆词");
  assert.match(
    r1Html,
    /data-file-mention-path="crates\/elves-harness" data-file-mention-dir="true"[^>]*><span class="inline-file-name">elves-harness\/<\/span>/,
    "无尾斜杠目录按真实 kind 校正为目录并补尾 /",
  );
  assert.match(r1Html, /data-file-mention-path="src\/a\.rs"/);
  assert.match(r1Html, /data-file-mention-path="src\/b\.rs"/);

  // 3) 相同 _offset 混排 @a.js + $skill-x + @b.js 严格按 _order 保序（原生 ESM 加载 composerPrompt）
  const orderedPrompt = await withComposerPromptModules(({ promptEditor }) =>
    promptEditor.composerPrompt(" ", [{ name: "skill-x", path: "/skills/skill-x/SKILL.md", _offset: 0, _order: 1 }], "codex", [
      { path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 0 },
      { path: "src/b.js", name: "b.js", isDir: false, _offset: 0, _order: 2 },
    ]),
  );
  assert.equal(orderedPrompt, "@src/a.js [$skill-x](/skills/skill-x/SKILL.md) @src/b.js", "同 offset 混排必须按 _order 保持原始顺序");

  // 4) 第 2 轮回归：紧贴行内 token 后的 @path 不得误变芯片，加粗内部 **@src/a.rs** 正常变芯片，sameFileMentionsList 感知 _order 互换
  const boundaryHtml = markdown("合法 **@src/a.rs**；非法 `code`@src/b.rs、**bold**@src/b.rs、[link](https://example.com)@src/b.rs", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => ({ exists: true, kind: "file" }),
  });
  assert.match(
    boundaryHtml,
    /<strong><a class="inline-file message-file-mention"[^>]*data-file-mention-path="src\/a\.rs"/,
    "加粗内部 **@src/a.rs** 应渲染为芯片",
  );
  assert.doesNotMatch(boundaryHtml, /data-file-mention-path="src\/b\.rs"/, "紧贴反引号/加粗/链接后的 @path 绝不能绕过边界检查误变芯片");
  assert.equal(
    sameFileMentionsList(
      [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 0 }],
      [{ path: "src/a.js", name: "a.js", isDir: false, _offset: 0, _order: 1 }],
    ),
    false,
    "同偏移 _order 变化时 sameFileMentionsList 必须判定为已修改",
  );
});

test("[会话右键引用提速] 预热在途去重、缓存同步命中、WSL/mnt 兜底首帧即现引用项与预热事件接线", async () => {
  const dom = createMiniDom({ rect: { left: 10, top: 20, right: 170, bottom: 100, width: 160, height: 80 } });
  dom.document.activeElement = dom.document.body;
  const apiCalls = [];
  const opened = [];

  await withHarnessMocks(
    createLocalFileActionsMocks({
      dom,
      apiHandler: (endpoint, payload, _opts, signal) => {
        const def = deferred();
        apiCalls.push({ endpoint, payload, signal, def });
        return def.promise;
      },
      mainSessionState: {
        creating: false,
        selectedId: "t-quote-fast",
        thread: { id: "t-quote-fast", cwd: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo" },
      },
      session: {
        transport: "remote",
        readOnly: false,
        device: { id: "d1" },
        capabilities: { workspaceFileCapabilities: true, workspacePathsExist: true },
      },
    }),
    async loader => {
      // 真实加载 ui/popup.js + ui/menu-parts.js + features/local-files.js，完整验证预热去重、兜底首帧与同步缓存命中
      const { localFileReferenceActions } = await loader.importModule("features/local-files.js");

      // 1) 兜底阶段（capabilities 为 null）：WSL UNC cwd（无 linuxCwd）遇到 Linux 绝对路径，首帧即能算出相对路径并显示「引用此文件到输入框」
      const actions = localFileReferenceActions({ openFile: noop });
      const fallbackOptions = actions.getMenuOptions("/home/dev/repo/src/main.rs", null, null);
      const quoteOption = fallbackOptions.find(opt => opt.value === "quoteFile");
      assert.ok(quoteOption, "WSL UNC cwd 下 Linux 绝对路径在兜底首帧就应包含引用项");
      assert.equal(quoteOption.label, "引用此文件到输入框");

      // 2) 预热 + 在途去重：prefetchContextMenu 后紧跟 openContextMenu 复用同一在途请求，返回后再次右键 0ms 同步命中缓存
      const link = Object.assign(dom.makeEl("a"), { dataset: { localFilePath: "/home/dev/repo/src/main.rs" } });
      const recordOpen = trigger => {
        opened.push({
          trigger,
          values: trigger.menuOptions.map(o => o.value),
          labels: trigger.menuOptions.map(o => o.label),
        });
      };
      actions.prefetchContextMenu("/home/dev/repo/src/main.rs");
      assert.equal(apiCalls.length, 1, "预热应发起一次 file-capabilities 请求");
      actions.openContextMenu(link, "/home/dev/repo/src/main.rs", null, { x: 10, y: 20 }, recordOpen);
      assert.equal(apiCalls.length, 1, "右键紧随预热时应复用在途请求，不重复发包");
      apiCalls[0].def.resolve({
        ok: true,
        exists: true,
        kind: "file",
        outsideWorkspace: false,
        workspaceRelativePath: "src/main.rs",
        canPreview: true,
        canOpenBrowserDesktop: false,
        canOpenBrowserAndroid: false,
        canReveal: false,
        canOpenIn: false,
        openInCategory: "text",
        size: 42,
      });
      await nextTick();
      assert.equal(opened.length, 1, "在途预热返回后立即弹出完整菜单");
      assert.ok(opened[0].values.includes("quoteFile"), "弹出菜单首帧即包含 quoteFile");

      actions.openContextMenu(link, "/home/dev/repo/src/main.rs", null, { x: 12, y: 24 }, recordOpen);
      assert.equal(apiCalls.length, 1, "缓存命中后再次右键应同步弹出且不再请求后端");
      assert.equal(opened.length, 2);
      assert.ok(opened[1].values.includes("quoteFile"));
    },
    {
      globals: {
        document: dom.document,
        window: dom.window,
        location: { href: "http://127.0.0.1:45223/" },
        matchMedia: () => ({ matches: true }),
      },
    },
  );

  // 3) 真实执行 markdown.js bindLocalFileReferences 验证悬停 60ms 防抖、pointerleave 取消、右键按下（button===2）与触摸长按预热
  const mdDom = createMiniDom();
  const fakeTimers = createFakeTimers();
  const prefetched = [];
  await withHarnessMocks(
    mockModules(["notice"], {
      icons: createIconOverrides(mdDom.makeEl),
      popup: createPopupMock({ openPopup: noop, closePopup: noop }),
      clipboard: { copyText: async () => true },
    }),
    async loader => {
      const { bindLocalFileReferences } = await loader.importModule("markdown.js");
      const container = mdDom.makeEl("div");
      const link = mdDom.makeEl("a", "message-file-reference", "src/app.js");
      link.setAttribute("data-local-file-path", "src/app.js");
      container.append(link);
      mdDom.document.body.append(container);

      bindLocalFileReferences(container, {
        prefetchContextMenu: targetPath => prefetched.push(targetPath),
        openFile: noop,
      });

      // 右键按下零延迟立即预热
      link.dispatchEvent({ type: "pointerdown", button: 2, pointerType: "mouse" });
      assert.deepEqual(prefetched, ["src/app.js"], "右键按下应零延迟触发预热");

      // 鼠标悬停后快速划出（pointerleave）取消防抖预热
      link.dispatchEvent({ type: "pointerenter", pointerType: "mouse" });
      assert.equal(fakeTimers.timers.size, 1, "pointerenter 应注册 60ms 预热定时器");
      const firstTimer = [...fakeTimers.timers.values()][0];
      assert.equal(firstTimer.delay, 60);
      link.dispatchEvent({ type: "pointerleave", pointerType: "mouse" });
      assert.equal(fakeTimers.timers.size, 0, "pointerleave 应立即取消悬停预热定时器");

      // 鼠标悬停满 60ms 触发预热
      link.dispatchEvent({ type: "pointerenter", pointerType: "mouse" });
      const hoverEntry = [...fakeTimers.timers.values()][0];
      fakeTimers.timers.clear();
      hoverEntry.callback();
      assert.deepEqual(prefetched, ["src/app.js", "src/app.js"], "鼠标停留满 60ms 应触发预热");

      // 触摸长按开始立即预热，并在指针抬起时清理长按定时器
      link.dispatchEvent({
        type: "pointerdown",
        button: 0,
        isPrimary: true,
        pointerType: "touch",
        pointerId: 7,
        clientX: 10,
        clientY: 10,
      });
      assert.equal(prefetched.length, 3, "触摸长按开始时应立即触发预热");
      link.dispatchEvent({ type: "pointerup", pointerId: 7 });
    },
    {
      globals: {
        document: mdDom.document,
        window: mdDom.window,
        setTimeout: fakeTimers.setTimeout,
        clearTimeout: fakeTimers.clearTimeout,
      },
    },
  );
});

test("[全站右键菜单提速] 打开方式预热去重与文本编辑器共享缓存、侧栏懒构造与文件树/变更悬停预热", async () => {
  // 1) open-in.js: prefetchSubmenu + submenu 在途去重，且同工作区新文本文件 peekSubmenu 共享通用编辑器（不含 defaultApp）
  const calls = [];
  const item = { id: "t-openin", cwd: "E:\\repo", instanceId: "codex:local" };
  await withHarnessMocks(
    mockModules(["notice", "dialog", "popup", "paneRegistry", "util", "coreActions", "relatedState", "threadCache"], {
      dom: { element: (_tag, className) => ({ className, setAttribute: noop, append: noop }), button: () => ({}) },
      icons: { icon: name => ({ name }) },
      coreState: {
        getNativeConnectionVersion: () => 1,
        getPageLeaving: () => false,
        getSidebar: () => ({ recent: [item] }),
        session: { transport: "desktop", device: { id: "dev-1" }, capabilities: { workspaceOpenIn: true } },
      },
      channels: { validateRemoteReceipt: () => true },
      capabilities: { privateInputScope: s => s.device.id, threadReadOnlyApartFromOwnership: () => false },
      api: {
        api: (endpoint, payload, _id, signal) => {
          const def = deferred();
          calls.push({ endpoint, payload, signal, def });
          return def.promise;
        },
      },
    }),
    async loader => {
      const { fileOpenInMenu } = await loader.importModule("features/session/open-in.js");
      const menuA = fileOpenInMenu("src/a.ts", { getItem: () => item });
      menuA.prefetchSubmenu();
      assert.equal(calls.length, 1, "prefetchSubmenu 应发起一次 open-in-targets 请求");
      const submenuPromise = menuA.submenu({ signal: new AbortController().signal });
      assert.equal(calls.length, 1, "紧随预热展开二级菜单应复用同一在途请求");
      calls[0].def.resolve({
        ok: true,
        root: item.cwd,
        path: "src/a.ts",
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "defaultApp", label: "Default app", available: true },
        ],
      });
      const choicesA = await submenuPromise;
      assert.deepEqual(
        choicesA.map(c => c.value),
        ["vscode", "defaultApp"],
      );

      const menuB = fileOpenInMenu("src/b.ts", { getItem: () => item });
      const peekB = menuB.peekSubmenu();
      assert.deepEqual(
        peekB?.map(c => c.value),
        ["vscode"],
        "同工作区新文本文件应零闪现复用通用编辑器列表且排除 defaultApp",
      );
    },
  );

  // 2) setLazyRowMenuOptions 懒构造：未读取不调用 builder，首次读取缓存，重设后失效重建
  await withHarnessMocks(createSidebarActionsMocks(), async loader => {
    const { bindSidebarRowMenu, setLazyRowMenuOptions } = await loader.importModule("features/sidebar/actions.js");
    const node = {};
    let buildCount = 0;
    setLazyRowMenuOptions(node, () => [{ value: `v-${++buildCount}` }]);
    assert.equal(buildCount, 0, "挂载懒 builder 时不得提前执行");
    assert.deepEqual(node.menuOptions, [{ value: "v-1" }]);
    assert.deepEqual(node.menuOptions, [{ value: "v-1" }]);
    assert.equal(buildCount, 1, "同一渲染周期内重复读取应复用缓存");
    setLazyRowMenuOptions(node, () => [{ value: `v-${++buildCount}` }]);
    assert.equal(buildCount, 1, "刷新重设 builder 时不得提前执行");
    assert.deepEqual(node.menuOptions, [{ value: "v-2" }]);

    // 3.1) 侧栏会话行右键按下（button===2）应触发子菜单预热
    const dom = createMiniDom();
    const rowContainer = dom.makeEl("div", "sidebar-row");
    const menuBtn = dom.makeEl("button", "row-menu-button");
    menuBtn.id = "row-menu-1";
    let rowPrefetchCalls = 0;
    setLazyRowMenuOptions(menuBtn, () => [
      {
        value: "openIn",
        prefetchSubmenu: () => {
          rowPrefetchCalls += 1;
        },
      },
    ]);
    bindSidebarRowMenu(rowContainer, menuBtn);
    rowContainer.dispatchEvent({ type: "pointerdown", button: 2, pointerType: "mouse" });
    assert.equal(rowPrefetchCalls, 1, "侧栏会话行右键按下应预热子菜单");
  });

  // 3.2) 真实挂载 session-files.js 验证文件树 60ms 悬停防抖预热、pointerleave 取消与右键按下立即预热
  {
    const dom = createMiniDom();
    const fakeTimers = createFakeTimers();
    const prefetchedFiles = [];
    const onFileContextMenu = noop;
    onFileContextMenu.prefetch = (payload, ctx) => prefetchedFiles.push({ payload, ctx });
    await withHarnessMocks(
      createSessionFilesMocks(dom, {
        channels: {
          isNetworkFailure: error => error instanceof TypeError,
          measurementsExcludingOrigin: (_o, l) => l || [],
          requestReadOverWs: async () => null,
          requestRemote: async () => ({
            ok: true,
            root: "/repo",
            directory: "",
            entries: [{ name: "README.md", path: "README.md", kind: "file", size: 128 }],
          }),
        },
      }),
      async loader => {
        const { mountSessionFiles } = await loader.importModule("session-files.js");
        const workspace = dom.makeEl("div");
        const trigger = dom.makeEl("button");
        dom.document.body.append(workspace, trigger);
        const filesView = mountSessionFiles({
          workspace,
          trigger,
          getContext: () => ({ deviceId: "dev-1", cacheScope: "s1", threadId: "t-1" }),
          onFileContextMenu,
          request: async () => ({
            ok: true,
            revision: "a".repeat(64),
            root: "/repo",
            path: "",
            truncated: false,
            files: [{ name: "README.md", path: "README.md", kind: "file", size: 128 }],
          }),
        });
        await filesView.open();
        await nextTick();
        const fileBtn = workspace.querySelector(".session-tools-file");
        assert.ok(fileBtn, "session-files 应渲染文件项按钮");
        fakeTimers.timers.clear();
        fileBtn.dispatchEvent({ type: "pointerenter", pointerType: "mouse" });
        assert.equal(fakeTimers.timers.size, 1, "文件树悬停应启动 60ms 预热防抖");
        assert.equal([...fakeTimers.timers.values()][0].delay, 60);
        fileBtn.dispatchEvent({ type: "pointerleave", pointerType: "mouse" });
        assert.equal(fakeTimers.timers.size, 0, "快速划出文件树行应取消防抖预热");
        fileBtn.dispatchEvent({ type: "pointerenter", pointerType: "mouse" });
        const hoverCb = [...fakeTimers.timers.values()][0].callback;
        fakeTimers.timers.clear();
        hoverCb();
        assert.equal(prefetchedFiles.length, 1, "文件树悬停满 60ms 应触发预热");
        assert.equal(prefetchedFiles[0].payload.path, "README.md");
        fileBtn.dispatchEvent({ type: "pointerdown", button: 2, pointerType: "mouse" });
        assert.equal(prefetchedFiles.length, 2, "文件树右键按下应零延迟触发预热");
        filesView.dispose?.();
      },
      { globals: createMiniDomGlobals(dom, { setTimeout: fakeTimers.setTimeout, clearTimeout: fakeTimers.clearTimeout }) },
    );
  }

  // 3.3) 真实执行 session-tools/changes-views.js 验证变更列表 60ms 悬停防抖预热与右键按下预热
  {
    const dom = createMiniDom();
    const fakeTimers = createFakeTimers();
    const prefetchedChanges = [];
    const onFileContextMenu = noop;
    onFileContextMenu.prefetch = (payload, ctx) => prefetchedChanges.push({ payload, ctx });
    await withHarnessMocks(
      mockModules(["attachments"], {
        sessionFiles: {
          createWorkspaceBranch: () => dom.makeEl("span"),
          displayWorkspaceName: v => String(v || ""),
          displayWorkspacePath: v => String(v || ""),
          setWorkspaceBranch: noop,
        },
        button: { createButton: ({ label = "" } = {}) => dom.makeEl("button", "", label) },
      }),
      async loader => {
        const { createChangesViews } = await loader.importModule("session-tools/changes-views.js");
        const fixture = createChangesViewsFixture(dom, onFileContextMenu);
        const views = createChangesViews(fixture.options);
        views.renderFiles(fixture.project);
        const changeBtn = fixture.fileList.querySelector(".session-tools-file");
        assert.ok(changeBtn, "changes-views 应渲染变更文件按钮");
        changeBtn.dispatchEvent({ type: "pointerenter", pointerType: "mouse" });
        assert.equal(fakeTimers.timers.size, 1, "变更列表悬停应启动 60ms 防抖预热");
        assert.equal([...fakeTimers.timers.values()][0].delay, 60);
        changeBtn.dispatchEvent({ type: "pointerleave", pointerType: "mouse" });
        assert.equal(fakeTimers.timers.size, 0, "划出变更项应取消防抖预热");
        changeBtn.dispatchEvent({ type: "pointerenter", pointerType: "mouse" });
        const hoverCb = [...fakeTimers.timers.values()][0].callback;
        fakeTimers.timers.clear();
        hoverCb();
        assert.equal(prefetchedChanges.length, 1, "变更列表悬停满 60ms 应触发预热");
        assert.equal(prefetchedChanges[0].payload.path, "src/index.js");
        changeBtn.dispatchEvent({ type: "pointerdown", button: 2, pointerType: "mouse" });
        assert.equal(prefetchedChanges.length, 2, "变更列表右键按下应零延迟触发预热");
        views.dispose();
      },
      { globals: { document: dom.document, window: dom.window, setTimeout: fakeTimers.setTimeout, clearTimeout: fakeTimers.clearTimeout } },
    );
  }
});

test("[行内 @文件提及] @ 候选弹窗菜单项禁用 hover 提示（移除按钮/文件名/路径全部 title，保留 aria-label）", async () => {
  const dom = createMiniDom();
  const collectTitles = node => {
    const list = [];
    if (node.hasAttribute("title")) list.push(`${node.tag}.${node.className}=${node.getAttribute("title")}`);
    for (const child of node.children || []) list.push(...collectTitles(child));
    return list;
  };
  await withHarnessMocks(
    mockModules([], {
      dom: createDomOverrides(dom.makeEl, dom.document),
      icons: createIconOverrides(dom.makeEl),
      input: { createSearchInput: () => dom.makeEl("input") },
    }),
    async loader => {
      const { createMenuItem } = await loader.importModule("ui/menu-parts.js");

      const item = createMenuItem({
        label: "harness-source.mjs",
        accessibleLabel: "文件 scripts/harness-source.mjs（变更 M）",
        title: "scripts/harness-source.mjs",
        description: "scripts/harness-source.mjs",
        suppressTooltip: true,
        role: "option",
        showCheck: false,
        labelTag: "strong",
        className: "file-mention-option",
      });
      assert.deepEqual(collectTitles(item), [], "suppressTooltip=true 时按钮、文件名与路径描述均不得带 title 属性");
      assert.equal(item.getAttribute("aria-label"), "文件 scripts/harness-source.mjs（变更 M）", "移除 hover 提示时须保留 aria-label 无障碍朗读");

      const defaultItem = createMenuItem({
        label: "demo",
        accessibleLabel: "demo",
        title: "demo-title",
        description: "demo-desc",
      });
      assert.equal(collectTitles(defaultItem).length, 3, "未开启 suppressTooltip 时其他菜单项原有提示行为保持不变");
    },
  );

  // 真实运行 session-menu-controller.js 渲染 @ 候选弹窗，校验 .file-mention-option 不带任何 title 且保留 aria-label
  await withSessionMenuControllerFixture(
    {
      withForm: true,
      focusPrompt: true,
      sidebar: { projects: [{ id: "proj-1", name: "Repo", path: "/repo" }], threads: [] },
      apiHandler: async endpoint => {
        if (endpoint === "/api/workspace/mention-search") {
          return {
            ok: true,
            items: [{ path: "scripts/harness-source.mjs", name: "harness-source.mjs", isDir: false, changed: true, changeStatus: "M" }],
          };
        }
        return { ok: true };
      },
      promptEditorOverrides: {
        promptPlainText: () => "@harness",
        promptSelection: () => ({ start: 8, end: 8 }),
        promptSlashSnapshot: () => ({
          value: "@harness",
          selectionStart: 8,
          selectionEnd: 8,
          selection: { start: 8, end: 8 },
          collapsed: true,
          minStart: 0,
          tokenOffsets: null,
        }),
      },
    },
    async ({ fileMentionMenu, createController }) => {
      const ctrl = createController();
      ctrl.updateFileMentionMenu();
      // 等待 100ms 防抖与异步 API 回包
      await new Promise(resolve => setTimeout(resolve, 160));
      const opt = fileMentionMenu.querySelector(".file-mention-option");
      assert.ok(opt, "session-menu-controller 应渲染 .file-mention-option 菜单项");
      assert.deepEqual(collectTitles(opt), [], "@ 候选菜单项及其子节点均不得含 title 属性");
      assert.equal(opt.getAttribute("aria-label"), "文件 scripts/harness-source.mjs（变更 M）");
      ctrl.dispose();
    },
  );
});

test("[跨项目单草稿对齐 Codex App] fileMentions.projectId 与 quotes.sourceProjectId 透传及失效 Skill 提交剥离", async () => {
  const { normalizeFileMentionEntry, sameFileMentionsList, serializeFileMentionDraftEntry } = await import(
    "../assets/harness/features/composer/file-mentions.js"
  );
  const { normalizeQuoteInput, sameQuoteSignature, serializeQuotesPayload } = await import("../assets/harness/features/quotes/model.js");

  // 1) fileMention 跨项目 projectId 规整、序列化与变更比对
  const entryA = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, projectId: "proj-a", _offset: 3, _order: 1 }, 20);
  const entryB = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, projectId: "proj-b", _offset: 3, _order: 1 }, 20);
  const entryPlain = normalizeFileMentionEntry({ path: "src/main.rs", isDir: false, _offset: 3 }, 20);
  assert.equal(entryA?.projectId, "proj-a");
  assert.equal("projectId" in entryPlain, false, "无来源项目时不冗余输出 projectId");
  assert.equal(sameFileMentionsList([entryA], [entryB]), false, "不同来源项目的同名相对路径应视为变更");
  assert.deepEqual(serializeFileMentionDraftEntry(entryA, 20), {
    path: "src/main.rs",
    name: "main.rs",
    isDir: false,
    projectId: "proj-a",
    _offset: 3,
    _order: 1,
  });

  // 2) 工作区引用 sourceProjectId 规整、序列化与去重签名
  const qA = normalizeQuoteInput({ kind: "file", path: "src/app.js", sourceProjectId: "proj-a", lineStart: 1, text: "const x = 1;" });
  const qB = normalizeQuoteInput({ kind: "file", path: "src/app.js", sourceProjectId: "proj-b", lineStart: 1, text: "const x = 1;" });
  const qMsg = normalizeQuoteInput({ kind: "message", sourceProjectId: "proj-a", text: "普通消息引用" });
  assert.equal(qA?.sourceProjectId, "proj-a");
  assert.equal(qMsg?.sourceProjectId, undefined, "非工作区引用不附带 sourceProjectId");
  assert.equal(sameQuoteSignature(qA, qB), false, "跨项目同路径引用不应被去重误合并");
  const serializedQuotes = serializeQuotesPayload([qA]);
  assert.equal(serializedQuotes[0]?.sourceProjectId, "proj-a");

  // 3) 真实执行 input-content.js、prosemirror-prompt.js 与 session-menu-controller.js 校验失效灰态 Skill 处理闭环
  await withComposerPromptModules(async ({ inputContent: { composerInputContent } }) => {
    const content = composerInputContent({
      text: "执行检查",
      skills: [
        { name: "valid-skill", path: "/repo/.agents/skills/valid/SKILL.md", _offset: 0, _order: 0 },
        { name: "stale-skill", path: "", _offset: 2, _order: 1 },
        { name: "blank-skill", path: "   ", _offset: 3, _order: 2 },
      ],
    });
    assert.deepEqual(
      content.skills,
      [{ name: "valid-skill", path: "/repo/.agents/skills/valid/SKILL.md" }],
      "提交载荷 skills 必须剥离 path 为空的失效灰态 Skill",
    );
    assert.deepEqual(
      content.composerDraft.skills,
      [{ name: "valid-skill", path: "/repo/.agents/skills/valid/SKILL.md", _offset: 0, _order: 0 }],
      "composerDraft.skills 必须同步过滤 path 为空的灰态失效 Skill",
    );
  });

  {
    const dom = createMiniDom();
    await withHarnessMocks(
      mockModules(["platform", "fileIcons"], {
        icons: createIconOverrides(dom.makeEl),
        clipboard: { serializeRichSkillSelection: () => "" },
      }),
      async loader => {
        const pmMod = await loader.importModule("features/composer/prosemirror-prompt.js");
        assert.equal(typeof pmMod.syncPmSkillMentions, "function", "prosemirror-prompt.js 必须导出 syncPmSkillMentions");
        assert.equal(pmMod.syncPmSkillMentions(dom.makeEl("div"), [], { backend: "codex" }), false, "未挂载 PM 视图的节点安全返回 false");
      },
      { globals: { document: dom.document, window: dom.window } },
    );
  }

  const syncCalls = [];
  let draftSaved = 0;
  await withSessionMenuControllerFixture(
    {
      capabilities: { writable: true, fixedThread: false },
      stateOverrides: { selectedSkills: [{ name: "s1", path: "/skills/s1/SKILL.md" }] },
      attachments: {
        openFilePicker: noop,
        canAddLocalInputs: () => false,
        canAddImages: () => false,
        openImagePicker: noop,
        openLocalFilePicker: noop,
      },
      promptEditorOverrides: {
        syncPmSkillMentions: (p, skills, opts) => {
          syncCalls.push({ p, skills, opts });
          return true;
        },
      },
      onRememberDraft: () => {
        draftSaved += 1;
      },
    },
    async ({ loader, prompt, createController }) => {
      const skillCatalogMod = await loader.importModule("features/composer/skill-catalog.js");
      const skillContextMod = await loader.importModule("features/composer/skill-context.js");
      const targetCtx = skillContextMod.resolveSkillTargetContext({
        creating: false,
        threadId: "thread-1",
        thread: { id: "thread-1", cwd: "/repo" },
        backend: "codex",
        instanceId: "codex:local",
        pane: { id: "main", mode: "main" },
      });
      const realScope = targetCtx?.scope || "";
      const realScopeKey = skillCatalogMod.skillScopeKey(realScope);
      skillCatalogMod.setGlobalSkillsLoadedAt(Date.now());
      skillCatalogMod.skillCatalogs.set(realScopeKey, { loadedAt: Date.now(), data: [{ name: "s1", path: "/skills/s1/SKILL.md" }] });
      skillCatalogMod.setSkillScope(realScope);
      skillCatalogMod.setSkillChoices([{ name: "s1", path: "/skills/s1/SKILL.md" }]);
      const ctrl = createController();
      ctrl.onSkillsUpdated(realScope);
      assert.equal(syncCalls.length, 1, "目录刷新后 onSkillsUpdated 必须自动调用 syncPmSkillMentions 同步 Skill 胶囊");
      assert.equal(syncCalls[0].p, prompt);
      assert.equal(syncCalls[0].opts.backend, "codex");
      assert.equal(draftSaved, 1, "胶囊变化后必须同步保存草稿");
      ctrl.dispose();
    },
  );
});

test("[跨项目 @file 收口] 绝对路径气泡渲染与去重、跨项目重名消歧与跨项目目录打开", async () => {
  const { computeFileMentionDisplayMap, fileMentionDisplayKey, isMentionOwnedByInlineFileMentions } = await import(
    "../assets/harness/features/composer/file-mentions.js"
  );
  const { markdown } = await createTestMarkdown();

  // 1) 跨项目绝对路径（Windows / WSL / 含空格目录）在已发送用户气泡中直接渲染青绿文件芯片，不被当前工作区探活误标不存在
  const absHtml = markdown(
    '请对比 @E:/code/projA/src/main.rs、@"E:/code/my proj/docs/" 与 @/mnt/e/code/projB/README.md，忽略 @/etc/../passwd 与 @E:/repo/.git/config',
    [],
    {
      userMessage: true,
      verifyImplicitFileRefs: true,
      resolveImplicitFileRef: () => false,
    },
  );
  assert.match(absHtml, /class="inline-file message-file-mention"[^>]*data-file-mention-path="E:\/code\/projA\/src\/main\.rs"/);
  assert.match(absHtml, /data-file-mention-path="E:\/code\/my proj\/docs" data-file-mention-dir="true"/);
  assert.match(absHtml, /data-file-mention-path="\/mnt\/e\/code\/projB\/README\.md"/);
  assert.doesNotMatch(absHtml, /data-file-mention-unresolved="true"/, "服务端已核验的跨项目绝对路径不得被当前工作区探活标灰");
  assert.doesNotMatch(absHtml, /data-file-mention-path="[^"]*passwd"/, "含 .. 的越界绝对路径必须拒绝渲染为芯片");
  assert.doesNotMatch(absHtml, /data-file-mention-path="[^"]*\.git\/config"/, "含 .git 的路径必须拒绝渲染为芯片");

  // 2) Codex 原生 UserInput::Mention 去重支持跨项目绝对路径及 Windows <-> WSL 互通归一化
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projA\\src\\main.rs", "查看 @E:/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    true,
    "Windows 绝对路径跨项目 @file 应去重对应的 Codex 原生 Mention",
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projA\\src\\main.rs", "查看 @/mnt/e/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    true,
    "WSL 投影路径跨项目 @file 应与宿主机 Windows 路径互通去重",
  );
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\code\\projC\\src\\main.rs", "查看 @E:/code/projA/src/main.rs 逻辑", "E:\\code\\projB"),
    false,
    "不同项目路径的 Mention 不得误去重",
  );

  // 3) 跨项目重名消歧：编辑区同相对路径跨项目前置项目名，已发送气泡跨项目绝对路径按差异父目录消歧
  const editorMap = computeFileMentionDisplayMap([
    { path: "README.md", isDir: false, projectId: "proj-a", projectName: "Alpha" },
    { path: "README.md", isDir: false, projectId: "proj-b", projectName: "Beta" },
  ]);
  assert.equal(editorMap.get(fileMentionDisplayKey("README.md", "proj-a"))?.fullText, "Alpha/README.md");
  assert.equal(editorMap.get(fileMentionDisplayKey("README.md", "proj-b"))?.fullText, "Beta/README.md");

  const bubbleMap = computeFileMentionDisplayMap([
    { path: "E:/code/projA/README.md", isDir: false },
    { path: "E:/code/projB/README.md", isDir: false },
  ]);
  assert.equal(bubbleMap.get("E:/code/projA/README.md")?.fullText, "projA/README.md");
  assert.equal(bubbleMap.get("E:/code/projB/README.md")?.fullText, "projB/README.md");

  // 4) 真实执行 composer-editor-bindings.js 与 session-tools.js 验证跨项目目录芯片点击透传 projectId
  {
    const dom = createMiniDom();
    const prompt = dom.makeEl("div", "prompt");
    const openCalls = [];
    const notices = [];
    await withHarnessMocks(
      createComposerEditorBindingsMocks({
        attachmentsOverrides: { LONG_PASTE_TEXT_THRESHOLD: 16 * 1024 },
        shellStateOverrides: { sessionTools: { open: (name, opts) => openCalls.push({ name, opts }), openFile: noop } },
        overrides: {
          coreState: createFullCoreStateOverrides({
            session: { device: { id: "dev-1" }, readOnly: false },
            sidebar: { projects: [{ id: "proj-a", name: "Alpha" }], threads: [] },
          }),
          util: { randomId: () => "id-1" },
          notice: { notice: msg => notices.push(msg), syncNoticeOwner: noop },
          render: {
            closeQuotePreviewPopover: noop,
            locateQuoteTarget: async () => false,
            openQuotePreviewPopover: noop,
            renderComposerQuotesBar: noop,
            renderMessageQuotesBar: () => null,
          },
        },
      }),
      async loader => {
        const { bindComposerEditor } = await loader.importModule("features/composer/composer-editor-bindings.js");
        const params = createComposerEditorBindingParams(dom.makeEl, {
          capabilities: { writable: true },
          refs: {
            prompt,
            form: dom.makeEl("form"),
            sendBtn: dom.makeEl("button"),
            approvalArea: dom.makeEl("div"),
            permissionsBtn: null,
            projectSelect: null,
            backendSelect: null,
            skillMenu: dom.makeEl("div"),
            fileMentionMenu: dom.makeEl("div"),
            modelMenu: dom.makeEl("div"),
          },
          getThreadId: () => "thread-1",
          activeThread: () => ({ id: "thread-1", cwd: "/repo" }),
          getDraftKey: () => "thread-1",
          getOwnerScope: () => "scope-1",
        });
        const cleanup = bindComposerEditor(params);
        const crossDirChip = dom.makeEl("span", "inline-file");
        crossDirChip.setAttribute("data-file-mention-path", "src/utils");
        crossDirChip.setAttribute("data-file-mention-dir", "true");
        crossDirChip.setAttribute("data-file-mention-project-id", "proj-a");
        prompt.append(crossDirChip);
        prompt.dispatchEvent({ type: "click", target: crossDirChip, clientX: 5, clientY: 5 });
        assert.deepEqual(openCalls.at(-1), { name: "files", opts: { projectId: "proj-a" } }, "跨项目目录芯片点击必须透传 { projectId }");

        const localDirChip = dom.makeEl("span", "inline-file");
        localDirChip.setAttribute("data-file-mention-path", "docs");
        localDirChip.setAttribute("data-file-mention-dir", "true");
        prompt.append(localDirChip);
        prompt.dispatchEvent({ type: "click", target: localDirChip, clientX: 5, clientY: 5 });
        assert.deepEqual(openCalls.at(-1), { name: "files", opts: undefined }, "同项目目录芯片点击不附加多余 projectId");
        params.lifecycleAbort.abort();
        cleanup?.();
      },
      { globals: { document: dom.document, window: dom.window } },
    );
  }

  {
    const dom = createMiniDom();
    const openedTabs = [];
    await withHarnessMocks(
      {
        ...mockModules(["platform"], {
          sessionFiles: {
            mountSessionFiles: () => ({ open: noop, dispose: noop }),
            displayWorkspaceName: v => String(v || ""),
            displayWorkspacePath: v => String(v || ""),
            createWorkspaceBranch: () => dom.makeEl("span"),
            setWorkspaceBranch: noop,
          },
          icons: createIconOverrides(dom.makeEl),
          taskViews: { mountMobileTaskView: () => ({ dispose: noop }) },
          subagentViews: { mountMobileSubagentsView: () => ({ dispose: noop }) },
        }),
        "session-tools/changes-pages.js": { mountSessionToolPages: () => ({ open: noop, dispose: noop }) },
        "session-tools/reader-layout.js": {
          createReaderLayout: () => new Proxy({ syncVisibility: noop, applyWidth: noop, dispose: noop }, { get: (t, p) => (p in t ? t[p] : noop) }),
        },
        "session-tools/reader-tabs.js": {
          tabKey: t => `${t.kind}:${t.sourceProjectId || ""}`,
          createReaderTabs: () => new Proxy({ openTab: tab => openedTabs.push(tab) }, { get: (t, p) => (p in t ? t[p] : noop) }),
        },
      },
      async loader => {
        const { mountSessionTools } = await loader.importModule("session-tools.js");
        const workspace = dom.makeEl("div");
        const trigger = dom.makeEl("button");
        dom.document.body.append(workspace, trigger);
        const tools = mountSessionTools({
          workspace,
          trigger,
          getContext: () => ({ authorizationKey: "auth-1", contextKey: "thread-1", threadId: "thread-1", projectId: "proj-main" }),
        });
        tools.open("files", { projectId: "proj-a" });
        assert.deepEqual(openedTabs.at(-1), { kind: "files", sourceProjectId: "proj-a" }, "session-tools.open 应将跨项目 projectId 透传为 sourceProjectId");
        tools.open("files");
        assert.deepEqual(openedTabs.at(-1), { kind: "files" }, "未指定跨项目 projectId 时不附加 sourceProjectId");
        tools.dispose?.();
      },
      { globals: { document: dom.document, window: dom.window, matchMedia: dom.window.matchMedia } },
    );
  }
});

test("[第 2 轮架构收敛回归] WSL UNC 气泡属性保留与安全边界、排队取回手打同名/乱序跨项目无损恢复", async () => {
  const { normalizeWslUncFileReference } = await import(pathToFileURL(path.join(assetRoot, "file-reference.js")).href);
  // 1) normalizeWslUncFileReference 放行合法 WSL UNC，拒绝公网协议相对 URL 与越界路径
  assert.deepEqual(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/home/u/app.ts"), {
    path: "//wsl.localhost/Ubuntu/home/u/app.ts",
    name: "app.ts",
    line: null,
  });
  assert.deepEqual(normalizeWslUncFileReference("//WSL$/Ubuntu-24.04/workspace/README.md"), {
    path: "//wsl$/Ubuntu-24.04/workspace/README.md",
    name: "README.md",
    line: null,
  });
  assert.equal(normalizeWslUncFileReference("//example.com/evil.js"), null);
  assert.equal(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/../etc/passwd"), null);
  assert.equal(normalizeWslUncFileReference("//wsl.localhost/Ubuntu/repo/.git/config"), null);

  // 2) WSL UNC 芯片经 DOMPurify uponSanitizeAttribute 校验后仍保留 data-local-file-path 与 data-file-mention-path
  const hooks = [];
  const { markdown } = await createTestMarkdown({
    onAddHook: (name, fn) => hooks.push({ name, fn }),
  });
  const html = markdown("对比 @//wsl.localhost/Ubuntu/home/u/projA/app.ts", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => false,
  });
  assert.match(html, /data-file-mention-path="\/\/wsl\.localhost\/Ubuntu\/home\/u\/projA\/app\.ts"/);
  assert.match(html, /data-local-file-path="\/\/wsl\.localhost\/Ubuntu\/home\/u\/projA\/app\.ts"/);
  const attrHook = hooks.find(h => h.name === "uponSanitizeAttribute")?.fn;
  assert.equal(typeof attrHook, "function");
  const mentionNode = {
    tagName: "A",
    classList: { contains: cls => cls === "message-file-mention" },
  };
  const localPathData = {
    attrName: "data-local-file-path",
    attrValue: "//wsl.localhost/Ubuntu/home/u/projA/app.ts",
    keepAttr: true,
  };
  attrHook(mentionNode, localPathData);
  assert.equal(localPathData.keepAttr, true, "DOMPurify uponSanitizeAttribute 必须保留 WSL UNC 的 data-local-file-path");
  const evilData = {
    attrName: "data-local-file-path",
    attrValue: "//example.com/evil.js",
    keepAttr: true,
  };
  attrHook(mentionNode, evilData);
  assert.equal(evilData.keepAttr, false, "DOMPurify 必须继续拒绝公网协议相对 URL");

  // 3) WSL UNC 与 //wsl$/ 去重归一化
  assert.equal(
    isMentionOwnedByInlineFileMentions("\\\\wsl.localhost\\Ubuntu\\home\\u\\projA\\app.ts", "看下 @//wsl$/Ubuntu/home/u/projA/app.ts", "E:/code/projB"),
    true,
  );

  // 4) queuedMessageInputDraft：前文手打 @README.md + 同项目 @README.md + 乱序跨项目 fileMentions 均精确匹配恢复
  await withComposerPromptModules(({ promptEditor, inputContent }) => {
    const restored = inputContent.queuedMessageInputDraft({
      text: "手打 @README.md 和 @README.md 再看 @E:/projA/README.md 与 @E:/projA/src/b.ts",
      context: {
        skills: [],
        composerDraft: {
          text: "手打 @README.md 和  再看  与 ",
          skills: [],
          // 故意倒序传入，验证按 (_offset, _order) 分段对齐而非按数组顺序 indexOf
          fileMentions: [
            { path: "src/b.ts", projectId: "projA", _offset: 23, _order: 2 },
            { path: "README.md", projectId: "projA", _offset: 20, _order: 1 },
            { path: "README.md", _offset: 16, _order: 0 },
          ],
        },
      },
    });
    assert.equal(restored.text, "手打 @README.md 和  再看  与 ");
    assert.equal(restored.fileMentions.length, 3);
    assert.equal(restored.fileMentions.filter(item => item.projectId === "projA").length, 2);

    // 5) 方案 A 单源收敛验证：
    //    a) normalizeAbsoluteFileMentionPath 与 file-reference.js 单源一致，同步拦截 ?/#/<>"` 防去重丢卡；
    //    b) composerPrompt 产出的 fileMentionRangeSink 含精确 Unicode 码点 promptRange（含 emoji 代理对与直角引号后空格）。
    const mentionRanges = [];
    const rawBody = "🚀手打 @README.md ";
    const cpPrompt = promptEditor.composerPrompt(
      rawBody,
      [],
      false,
      [{ path: "README.md", projectId: "projA", _offset: rawBody.length, _order: 0 }],
      [],
      null,
      mentionRanges,
    );
    assert.equal(cpPrompt, "🚀手打 @README.md @README.md");
    assert.equal(mentionRanges.length, 1);
    const cps = [...cpPrompt];
    assert.equal(cps.slice(mentionRanges[0].promptRange[0], mentionRanges[0].promptRange[1]).join(""), "@README.md");
    assert.equal(mentionRanges[0].promptRange[0], 15, "emoji 代理对应按 Unicode 码点计数而非 UTF-16 长度");
  });

  const { normalizeAbsoluteFileMentionPath } = await import("../assets/harness/features/composer/file-mentions.js");
  assert.equal(normalizeAbsoluteFileMentionPath("E:/projA/docs#1/note.md"), "");
  assert.equal(normalizeAbsoluteFileMentionPath("/home/u/projA/what?.md"), "");
  assert.equal(
    isMentionOwnedByInlineFileMentions("E:\\projA\\docs#1\\note.md", '查看 @"E:/projA/docs#1/note.md"', "E:\\projB"),
    false,
    "含 # 的绝对路径未被渲染为芯片时不得被去重隐藏附件卡片",
  );
  //    c) 不配对闭合括号路径强制引号包裹，成对括号路径保持无引号
  assert.equal(formatFileMentionToken("docs/item)", false), '@"docs/item)"');
  assert.equal(formatFileMentionToken("docs/v1)", true), '@"docs/v1)/"');
  assert.equal(formatFileMentionToken("src/pages/[id].tsx", false), "@src/pages/[id].tsx");
  assert.equal(formatFileMentionToken("app/(auth)", true), "@app/(auth)/");
  //    d) 手打无引号 (@src/app)/ 保留括号与尾斜杠原文，不吞并闭合括号
  const parenHtml = markdown("看下 (@src/app)/ 吧", [], {
    userMessage: true,
    verifyImplicitFileRefs: true,
    resolveImplicitFileRef: () => true,
  });
  assert.match(parenHtml, /data-file-mention-path="src\/app" data-file-mention-dir="false"/);
  assert.match(parenHtml, /<\/a>\)\//, "闭合括号与后续斜杠必须留在原文中不被芯片吞并");
});

test("[R1-P1] ARCH-005 local-files.js：目录链接禁止误放行「打开文件」与独立文件预览窗口，普通文件正常放行", async () => {
  const dom = createMiniDom({ rect: { left: 10, top: 10, right: 90, bottom: 30, width: 80, height: 20 } });
  const capturedMenus = [];
  const mockPopupTrigger = {};

  await withHarnessMocks(
    createLocalFileActionsMocks({
      dom,
      includeRealPopup: false,
      apiHandler: async () => ({ ok: true }),
      mainSessionState: {
        selectedId: "t-dir-1",
        creating: false,
        thread: { id: "t-dir-1", cwd: "E:/repo", projectId: "p-1" },
      },
      session: { transport: "desktop", device: { id: "dev-1" }, capabilities: {} },
      platformOverrides: {
        desktopWindowBridge: () => ({ openWorkspacePreviewWindow: () => true }),
        openAndroidBrowser: () => false,
      },
      popupOverrides: {
        activePopup: null,
        cancelPendingPopup: noop,
        openDeferredPopup: ({ trigger, resolveOptions } = {}) => {
          const opts = typeof resolveOptions === "function" ? resolveOptions() : trigger?.menuOptions || [];
          capturedMenus.push(opts || []);
          mockPopupTrigger.trigger = trigger;
        },
        openPopup: trigger => {
          capturedMenus.push(trigger?.menuOptions || []);
          mockPopupTrigger.trigger = trigger;
        },
      },
      openInOverrides: {
        applicationIcon: () => null,
        fileOpenInMenu: () => ({ disabled: true, submenu: async () => [] }),
      },
    }),
    async loader => {
      const { localFileReferenceActions } = await loader.importModule("features/local-files.js");
      const actions = localFileReferenceActions({ openFile: noop });

      // 1) 目录链接（data-file-mention-dir="true"，capabilities 为 null 兜底阶段）不得放行 openFile / 独立窗口
      const dirLink = dom.makeEl("a", "local-file-link");
      dirLink.setAttribute("data-local-file-path", "src/components");
      dirLink.setAttribute("data-file-mention-dir", "true");
      actions.openContextMenu(dirLink, "src/components", null, { x: 20, y: 20 });
      const dirMenu = capturedMenus.at(-1) || [];
      assert.equal(
        dirMenu.some(item => item.label === "打开文件"),
        false,
        "目录链接严禁误放行「打开文件」",
      );
      assert.equal(
        dirMenu.some(item => item.label === "独立窗口打开"),
        false,
        "目录链接严禁误放行独立文件预览窗口",
      );
      assert.equal(
        dirMenu.some(item => item.label === "引用此目录到输入框"),
        true,
        "目录链接应保留「引用此目录到输入框」",
      );

      // 1b) 服务端 capabilities 显式声明 kind: "directory" 时同样不得放行 openFile / 独立窗口
      const serverDirMenu = actions.getMenuOptions("src/components", null, {
        kind: "directory",
        workspaceRelativePath: "src/components",
        outsideWorkspace: false,
      });
      assert.equal(
        serverDirMenu.some(item => item.label === "打开文件"),
        false,
        "服务端声明为目录时严禁放行「打开文件」",
      );
      assert.equal(
        serverDirMenu.some(item => item.label === "独立窗口打开"),
        false,
        "服务端声明为目录时严禁放行独立窗口",
      );

      // 2) 普通文件链接（data-file-mention-dir="false"）正常放行 openFile 与独立窗口打开
      const fileLink = dom.makeEl("a", "local-file-link");
      fileLink.setAttribute("data-local-file-path", "src/app.js");
      fileLink.setAttribute("data-file-mention-dir", "false");
      actions.openContextMenu(fileLink, "src/app.js", null, { x: 20, y: 20 });
      const fileMenu = capturedMenus.at(-1) || [];
      assert.equal(
        fileMenu.some(item => item.label === "打开文件"),
        true,
        "普通文件链接必须正常提供「打开文件」",
      );
      assert.equal(
        fileMenu.some(item => item.label === "独立窗口打开"),
        true,
        "普通文件链接在桌面端应提供独立窗口打开",
      );
    },
    { globals: { document: dom.document, window: dom.window } },
  );
});

test("[ARCH-R45 单元测试] validFileMentionSelection 边界与非法输入", () => {
  assert.equal(validFileMentionSelection(null), true);
  assert.equal(validFileMentionSelection(undefined), true);
  assert.equal(validFileMentionSelection([]), true);
  assert.equal(validFileMentionSelection("src/app.js"), false);
  assert.equal(validFileMentionSelection({}), false);
  assert.equal(validFileMentionSelection(123), false);

  assert.equal(
    validFileMentionSelection([
      { path: "src/app.js", name: "app.js", isDir: false, _offset: 0 },
      { path: "src/components/", isDir: true, _offset: 12 },
    ]),
    true,
  );

  // 非法条目、非对象、越权路径必须拒绝
  assert.equal(validFileMentionSelection([null]), false);
  assert.equal(validFileMentionSelection(["src/app.js"]), false);
  assert.equal(validFileMentionSelection([{ path: "" }]), false);
  assert.equal(validFileMentionSelection([{ path: "../secret.txt" }]), false);
  assert.equal(validFileMentionSelection([{ path: "C:\\Windows\\win.ini" }]), false);
  assert.equal(validFileMentionSelection([{ path: ".git/config" }]), false);
  assert.equal(validFileMentionSelection([{ path: "src/ok.js" }, { path: "/etc/passwd" }]), false);

  // 上限边界：等于 MAX_FILE_MENTIONS 放行，超过 MAX_FILE_MENTIONS 拒绝
  const atLimit = Array.from({ length: MAX_FILE_MENTIONS }, (_, idx) => ({ path: `src/f${idx}.js` }));
  assert.equal(validFileMentionSelection(atLimit), true);
  assert.equal(validFileMentionSelection([...atLimit, { path: "src/extra.js" }]), false);
});

test("[ARCH-R45 单元测试] session-files.js::isValidWorkspaceFileList 覆盖类型、长度上限与条目字段校验", async () => {
  const dom = createMiniDom();
  const globals = createMiniDomGlobals(dom);
  await withHarnessMocks(
    {},
    async loader => {
      const { isValidWorkspaceFileList } = await loader.importModule("session-files.js");
      assert.equal(isValidWorkspaceFileList(null), false);
      assert.equal(isValidWorkspaceFileList(undefined), false);
      assert.equal(isValidWorkspaceFileList({}), false);
      assert.equal(isValidWorkspaceFileList("files"), false);
      assert.equal(isValidWorkspaceFileList([]), true);
      assert.equal(
        isValidWorkspaceFileList([
          { name: "src", path: "src", kind: "directory" },
          { name: "app.js", path: "src/app.js", kind: "file" },
          { name: "link", path: "src/link", kind: "unsupported" },
        ]),
        true,
      );

      // 长度边界：2000 放行，2001 拒绝
      const exactLimit = Array.from({ length: 2000 }, (_, idx) => ({ name: `f${idx}`, path: `f${idx}`, kind: "file" }));
      assert.equal(isValidWorkspaceFileList(exactLimit), true);
      assert.equal(isValidWorkspaceFileList([...exactLimit, { name: "extra", path: "extra", kind: "file" }]), false);

      // 非法条目与缺失字段拒绝
      assert.equal(isValidWorkspaceFileList([null]), false);
      assert.equal(isValidWorkspaceFileList([{ name: 123, path: "a", kind: "file" }]), false);
      assert.equal(isValidWorkspaceFileList([{ name: "a", path: null, kind: "file" }]), false);
      assert.equal(isValidWorkspaceFileList([{ name: "a", path: "a", kind: "symlink" }]), false);
    },
    { globals },
  );
});

test("[ARCH-R45 单元测试] session-files.js::scanBlockCommentSegment 覆盖续行/新起、偏移与状态更新边界", async () => {
  const dom = createMiniDom();
  const globals = createMiniDomGlobals(dom);
  await withHarnessMocks(
    {},
    async loader => {
      const { scanBlockCommentSegment } = await loader.importModule("session-files.js");
      const cases = [
        {
          name: "续行未闭合保持 blockComment=true",
          source: "still comment",
          index: 0,
          searchFrom: 0,
          initial: true,
          expected: { text: "still comment", nextIndex: 13, closed: false },
          afterState: true,
        },
        {
          name: "续行首字符即 */ 立即闭合",
          source: "*/ const x = 1;",
          index: 0,
          searchFrom: 0,
          initial: true,
          expected: { text: "*/", nextIndex: 2, closed: true },
          afterState: false,
        },
        {
          name: "新起 /*/ 因 searchFrom=index+2 不误判闭合",
          source: "/*/ still open",
          index: 0,
          searchFrom: 2,
          initial: false,
          expected: { text: "/*/ still open", nextIndex: 14, closed: false },
          afterState: true,
        },
        {
          name: "新起单行闭合 /**/ 与行中偏移",
          source: "x + /* mid */ + y",
          index: 4,
          searchFrom: 6,
          initial: false,
          expected: { text: "/* mid */", nextIndex: 13, closed: true },
          afterState: false,
        },
        {
          name: "新起最短空块注释 /**/",
          source: "/**/z",
          index: 0,
          searchFrom: 2,
          initial: false,
          expected: { text: "/**/", nextIndex: 4, closed: true },
          afterState: false,
        },
      ];
      for (const item of cases) {
        const state = { blockComment: item.initial };
        const result = scanBlockCommentSegment(item.source, item.index, item.searchFrom, state);
        assert.deepEqual(result, item.expected, item.name);
        assert.equal(state.blockComment, item.afterState, item.name);
      }
    },
    { globals },
  );
});

test("[ARCH-R45 单元测试] approval-deck-render.js::findQuestionSubmitButton / commitApprovalQuestionStep / activateApprovalRequestIndex", async () => {
  const { activateApprovalRequestIndex, commitApprovalQuestionStep, findQuestionSubmitButton } = await import(
    "../assets/harness/features/approval-deck-render.js"
  );

  // 1) findQuestionSubmitButton：跳过 .approval-step-next-btn，命中 submit 或 primary 按钮
  assert.equal(findQuestionSubmitButton(null), null);
  assert.equal(findQuestionSubmitButton({}), null);
  const nextBtn = { type: "button", classList: new Set(["ui-button--primary", "approval-step-next-btn"]) };
  nextBtn.classList.contains = cls => nextBtn.classList.has(cls);
  const submitBtn = { type: "submit", classList: new Set(["ui-button"]) };
  submitBtn.classList.contains = cls => submitBtn.classList.has(cls);
  const primaryBtn = { type: "button", classList: new Set(["ui-button--primary"]) };
  primaryBtn.classList.contains = cls => primaryBtn.classList.has(cls);
  const plainBtn = { type: "button", classList: new Set(["ui-button"]) };
  plainBtn.classList.contains = cls => plainBtn.classList.has(cls);

  const actionsWithSubmit = {
    children: [nextBtn, plainBtn, submitBtn],
    querySelector: sel => (sel === ".approval-step-next-btn" ? nextBtn : null),
  };
  assert.equal(findQuestionSubmitButton(actionsWithSubmit), submitBtn);
  assert.equal(findQuestionSubmitButton(actionsWithSubmit, nextBtn), submitBtn);
  assert.equal(findQuestionSubmitButton({ children: [nextBtn, primaryBtn], querySelector: () => nextBtn }), primaryBtn);
  assert.equal(findQuestionSubmitButton({ children: [nextBtn, plainBtn], querySelector: () => nextBtn }), null);

  // 2) commitApprovalQuestionStep：清理自动跳题计时器、钳位步骤索引、写入 state.questionSteps 并重渲染
  let rerenderCount = 0;
  let cleanupCalled = 0;
  const stepState = {
    activeRequestKey: "req-1",
    questionSteps: new Map([["req-1", 1]]),
    autoAdvanceTimer: setTimeout(() => {}, 60_000),
    autoAdvanceRaf: null,
    autoAdvanceRequestKey: "req-1",
    autoAdvanceStepIndex: 1,
    autoAdvanceCard: null,
    autoAdvanceDeadline: Date.now() + 3000,
    autoAdvanceCleanup: () => {
      cleanupCalled += 1;
    },
  };
  assert.equal(
    commitApprovalQuestionStep(stepState, { stepIndex: 1, stepTotal: 3 }, 9, () => {
      rerenderCount += 1;
    }),
    2,
  );
  assert.equal(stepState.autoAdvanceTimer, null);
  assert.equal(cleanupCalled, 1);
  assert.equal(stepState.questionSteps.get("req-1"), 2);
  assert.equal(rerenderCount, 1);
  assert.equal(
    commitApprovalQuestionStep(stepState, { stepIndex: 2, stepTotal: 3 }, -4, () => {
      rerenderCount += 1;
    }),
    0,
  );
  assert.equal(stepState.questionSteps.get("req-1"), 0);
  assert.equal(rerenderCount, 2);

  // 3) activateApprovalRequestIndex：清理自动跳题计时器、钳位请求索引、同步 activeRequestKey 并重渲染
  const cards = [{ remoteRequestKey: "remote-a" }, { remoteRequestKey: "remote-b" }, { dataset: {} }];
  const reqState = {
    activeRequestIndex: 0,
    activeRequestKey: "remote-a",
    autoAdvanceTimer: setTimeout(() => {}, 60_000),
    autoAdvanceRaf: null,
    autoAdvanceRequestKey: "remote-a",
    autoAdvanceStepIndex: 0,
    autoAdvanceCard: null,
    autoAdvanceDeadline: 0,
    autoAdvanceCleanup: null,
  };
  let reqRerenders = 0;
  assert.equal(
    activateApprovalRequestIndex(reqState, cards, 1, () => {
      reqRerenders += 1;
    }),
    1,
  );
  assert.equal(reqState.autoAdvanceTimer, null);
  assert.equal(reqState.activeRequestIndex, 1);
  assert.equal(reqState.activeRequestKey, "remote-b");
  assert.equal(reqRerenders, 1);
  assert.equal(
    activateApprovalRequestIndex(reqState, cards, 99, () => {
      reqRerenders += 1;
    }),
    2,
  );
  assert.equal(reqState.activeRequestIndex, 2);
  assert.equal(reqState.activeRequestKey, "2");
  assert.equal(
    activateApprovalRequestIndex(reqState, cards, -5, () => {
      reqRerenders += 1;
    }),
    0,
  );
  assert.equal(reqState.activeRequestIndex, 0);
  assert.equal(reqState.activeRequestKey, "remote-a");
  assert.equal(reqRerenders, 3);
});

test("[ARCH-R45 单元测试] messages/media.js::runWithStableMessageLayout 与 applySettledPendingFileReferences", async () => {
  const dom = createMiniDom();
  const rawCreateTextNode = dom.document.createTextNode.bind(dom.document);
  dom.document.createTextNode = text => {
    const node = rawCreateTextNode(text);
    node.classList = { contains: () => false };
    return node;
  };
  dom.document.createTreeWalker = () => ({ nextNode: () => null });
  const globals = { ...createMiniDomGlobals(dom), Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 }, NodeFilter: { SHOW_TEXT: 4 } };
  await withHarnessMocks(
    {},
    async loader => {
      const { applySettledPendingFileReferences, runWithStableMessageLayout } = await loader.importModule("features/messages/media.js");

      // 1) runWithStableMessageLayout：pane 分支校验 follow、锚点回调与历史滚动同步
      const scrollRoot = dom.makeEl("div", "messages");
      scrollRoot.scrollHeight = 500;
      scrollRoot.clientHeight = 200;
      scrollRoot.scrollTop = 300;
      dom.document.body.append(scrollRoot);

      const anchorEvents = [];
      const historyTops = [];
      let scrollCtrlSyncs = 0;
      const pane = {
        state: { followMessages: true },
        composerScroll: { collapsed: false },
        widthAnchor: {
          noteProgrammaticScroll(node, beforeTop, meta) {
            anchorEvents.push({ node, beforeTop, meta });
          },
        },
        setHistoryScrollTop(top) {
          historyTops.push(top);
        },
        updateScrollControl() {
          scrollCtrlSyncs += 1;
        },
      };
      runWithStableMessageLayout(scrollRoot, pane, () => {
        scrollRoot.scrollHeight = 620;
      });
      assert.equal(scrollRoot.scrollTop, 620, "贴底态下内容增高应跟随滚到底部");
      assert.equal(anchorEvents.length, 1);
      assert.equal(anchorEvents[0].beforeTop, 300);
      assert.deepEqual(historyTops, [620]);
      assert.equal(scrollCtrlSyncs, 1);

      // composerScroll.collapsed=true 时不贴底跟随
      pane.composerScroll.collapsed = true;
      scrollRoot.scrollTop = 100;
      runWithStableMessageLayout(scrollRoot, pane, () => {
        scrollRoot.scrollHeight = 700;
      });
      assert.equal(scrollRoot.scrollTop, 100);
      assert.equal(historyTops.at(-1), 100);
      assert.equal(scrollCtrlSyncs, 2);

      // pane=null 主面板分支正常执行 change
      let mainChanged = false;
      runWithStableMessageLayout(scrollRoot, null, () => {
        mainChanged = true;
      });
      assert.equal(mainChanged, true);

      // 2) applySettledPendingFileReferences：allowDetached=false 仅定态已挂载节点；allowDetached=true 支持未挂载节点
      const connectedContainer = dom.makeEl("div", "markdown");
      const connectedPending = dom.makeEl("span", "inline-file message-file-mention");
      connectedPending.setAttribute("data-pending-file-path", "src/app.js");
      connectedPending.setAttribute("data-pending-file-mention", "true");
      connectedPending.setAttribute("data-file-mention-path", "src/app.js");
      connectedContainer.append(connectedPending);
      dom.document.body.append(connectedContainer);

      const detachedContainer = dom.makeEl("div", "markdown");
      const detachedPending = dom.makeEl("span", "inline-file message-file-mention");
      detachedPending.setAttribute("data-pending-file-path", "src/missing.js");
      detachedPending.setAttribute("data-pending-file-mention", "true");
      detachedPending.setAttribute("data-file-mention-path", "src/missing.js");
      detachedContainer.append(detachedPending);
      detachedPending.isConnected = false;

      applySettledPendingFileReferences(
        [
          { el: connectedPending, verdict: { exists: true, kind: "file" }, fileActions: { openFile: noop } },
          { el: detachedPending, verdict: { exists: false }, fileActions: { openFile: noop } },
        ],
        { allowDetached: false },
      );
      const upgradedLink = connectedContainer.querySelector("a.message-file-mention");
      assert.ok(upgradedLink, "已挂载待定提及节点在 allowDetached=false 下应升级为可点击链接");
      assert.ok(upgradedLink.querySelector(".inline-file-icon"), "应由 enhanceMessageFileMentions 注入文件图标");
      assert.ok(upgradedLink.querySelector(".inline-file-name"), "应由 enhanceMessageFileMentions 注入文件名");
      assert.equal(detachedPending.hasAttribute("data-pending-file-path"), true, "未挂载节点在 allowDetached=false 下不得定态");

      applySettledPendingFileReferences([{ el: detachedPending, verdict: { exists: false }, fileActions: { openFile: noop } }], { allowDetached: true });
      assert.equal(detachedPending.hasAttribute("data-pending-file-path"), false, "未挂载节点在 allowDetached=true 下应就地定态");
      assert.equal(detachedPending.dataset.fileMentionUnresolved, "true");
      assert.equal(detachedPending.dataset.unresolvedFileMentionBound, "true");
    },
    { globals },
  );
});

test("[ARCH-R45 单元测试] scheduled-tasks.js::renderScheduledTasksLoadError 清空节点、切换空舞台并绑定重试回调", async () => {
  const dom = createMiniDom();
  const globals = createMiniDomGlobals(dom);
  await withHarnessMocks(
    {},
    async loader => {
      const { renderScheduledTasksLoadError } = await loader.importModule("features/scheduled-tasks.js");
      const taskNodes = new Map([["task-1", dom.makeEl("div")]]);
      const emptyStages = [];
      const list = dom.makeEl("section", "scheduled-list");
      list.append(dom.makeEl("div", "stale-row"));
      let retryCalls = 0;

      renderScheduledTasksLoadError({
        taskNodes,
        setListEmptyStage: flag => emptyStages.push(flag),
        list,
        error: new Error("网络断开"),
        onRetry: () => {
          retryCalls += 1;
        },
      });

      assert.equal(taskNodes.size, 0);
      assert.deepEqual(emptyStages, [true]);
      const block = list.querySelector(".scheduled-error");
      assert.ok(block, "应渲染 scheduled-error 状态块");
      assert.ok(block.textContent.includes("无法读取定时任务"));
      assert.ok(block.textContent.includes("网络断开"));
      const retryBtn = block.querySelector("button");
      assert.ok(retryBtn, "错误状态块应包含重试按钮");
      assert.equal(retryBtn.textContent.trim(), "重试");
      retryBtn.dispatchEvent({ type: "click", preventDefault: noop, stopPropagation: noop });
      assert.equal(retryCalls, 1);
    },
    { globals },
  );
});

test("[ARCH-R45 单元测试] file-mentions.js::scanInlineFileMentions 表驱动覆盖换行归一化、代码块/行内代码跳过与双调用方差异", () => {
  const cases = [
    {
      name: "CRLF 与孤立 CR 换行归一化及围栏闭合识别",
      text: "```sh\r@ignored/in-fence.js\r```\r\n@src/app.js\r@E:/repo/abs.ts",
      expectedRaw: [
        { path: "src/app.js", isDirHint: false },
        { path: "E:/repo/abs.ts", isDirHint: false },
      ],
      expectedRel: [{ path: "src/app.js", isDirHint: false }],
      ownedAbs: "E:/repo/abs.ts",
    },
    {
      name: "闭合行内反引号与未闭合反引号及目录尾斜杠",
      text: '跳过 `@inside/code.js` 并识别 @src/dir/、@"docs/my note.md"、邮箱 foo@bar.com、孤立 ` 与 @src/tail.js。',
      expectedRaw: [
        { path: "src/dir", isDirHint: true },
        { path: "docs/my note.md", isDirHint: false },
        { path: "src/tail.js", isDirHint: false },
      ],
      expectedRel: [
        { path: "src/dir", isDirHint: true },
        { path: "docs/my note.md", isDirHint: false },
        { path: "src/tail.js", isDirHint: false },
      ],
      ownedAbs: null,
    },
    {
      name: "绝对路径提及数量不受 MAX_FILE_MENTIONS 截断而相对路径保留上限",
      text: [
        ...Array.from({ length: MAX_FILE_MENTIONS + 3 }, (_, idx) => `@src/f${idx}.js`),
        ...Array.from({ length: MAX_FILE_MENTIONS + 2 }, (_, idx) => `@E:/abs/a${idx}.js`),
      ].join(" "),
      expectedRawCount: MAX_FILE_MENTIONS * 2 + 5,
      expectedRelCount: MAX_FILE_MENTIONS,
      ownedAbs: `E:/abs/a${MAX_FILE_MENTIONS + 1}.js`,
    },
  ];

  for (const item of cases) {
    const collected = [];
    scanInlineFileMentions(item.text, (raw, isDirHint) => collected.push({ path: raw, isDirHint }));
    if (item.expectedRaw) {
      assert.deepEqual(collected, item.expectedRaw, item.name);
    }
    if (item.expectedRawCount != null) {
      assert.equal(collected.length, item.expectedRawCount, item.name);
    }
    const rel = extractInlineFileMentionPaths(item.text);
    if (item.expectedRel) {
      assert.deepEqual(rel, item.expectedRel, item.name);
    }
    if (item.expectedRelCount != null) {
      assert.equal(rel.length, item.expectedRelCount, item.name);
    }
    if (item.ownedAbs) {
      assert.equal(isMentionOwnedByInlineFileMentions(item.ownedAbs, item.text, "E:/other"), true, item.name);
    }
  }
});

test("[ARCH-R45 单元测试] local-files.js::buildWorkspaceFileMenuOptions 按参数守卫所有权、引用插入与复制回调", async () => {
  const mocks = mockModules([
    "platform",
    "workspacePreview",
    "notice",
    "clipboard",
    "popup",
    "paneRegistry",
    "coreState",
    "api",
    "capabilities",
    "openIn",
    "quotesSelection",
    "relatedState",
  ]);
  await withHarnessMocks(
    mocks,
    async loader => {
      const { buildWorkspaceFileMenuOptions } = await loader.importModule("features/local-files.js");
      const cases = [
        { name: "归属有效且可写时触发全部回调并透传 quoteOptions", owned: true, canInsert: true, quotePath: "src/app.js", expectQuote: true, expectCalls: 1 },
        { name: "归属失效后全部动作回调被守卫拦截", owned: false, canInsert: true, quotePath: "src/app.js", expectQuote: true, expectCalls: 0 },
        { name: "无 quotePath 或输入区不可插入时隐藏引用菜单项", owned: true, canInsert: false, quotePath: "src/app.js", expectQuote: false, expectCalls: 1 },
      ];
      for (const row of cases) {
        const hits = { open: 0, preview: 0, browser: 0, quote: [], copy: [] };
        let alive = true;
        const options = buildWorkspaceFileMenuOptions({
          owns: () => alive,
          path: "src/index.html",
          kind: "file",
          status: "M",
          size: 42,
          canOpenFile: true,
          onOpenFile: () => {
            hits.open += 1;
          },
          showIndependentWindow: true,
          canOpenIndependentWindow: true,
          onOpenIndependentWindow: () => {
            hits.preview += 1;
          },
          canOpenBrowser: true,
          onOpenBrowser: () => {
            hits.browser += 1;
          },
          trigger: { id: "t" },
          quotePath: row.quotePath,
          sourceThreadId: "th-1",
          sourceProjectId: "pr-1",
          quoteOptions: { showMobileSuccessNotice: true },
          resolveWritablePane: () => ({ composer: { canInsertFileMention: () => row.canInsert } }),
          insertMention: args => hits.quote.push(args),
          fullPath: "E:/repo/src/index.html",
          relativePath: "src/index.html",
          copy: value => hits.copy.push(value),
        });
        const byValue = value => options.find(item => item.value === value);
        assert.equal(Boolean(byValue("quoteFile")), row.expectQuote, row.name);
        alive = row.owned;
        byValue("openFile")?.action();
        byValue("openPreviewWindow")?.action();
        byValue("openBrowser")?.action();
        byValue("quoteFile")?.action();
        byValue("copyPath")?.action();
        byValue("copyRelativePath")?.action();
        assert.equal(hits.open, row.expectCalls, row.name);
        assert.equal(hits.preview, row.expectCalls, row.name);
        assert.equal(hits.browser, row.expectCalls, row.name);
        assert.equal(hits.copy.length, row.expectCalls * 2, row.name);
        assert.equal(hits.quote.length, row.expectQuote && row.owned ? 1 : 0, row.name);
        if (hits.quote.length) {
          assert.equal(hits.quote[0].showMobileSuccessNotice, true, row.name);
          assert.equal(hits.quote[0].sourceProjectId, "pr-1", row.name);
        }
      }
    },
    { globals: { location: new URL("http://127.0.0.1:45223/") } },
  );
});

test("[ARCH-R45 单元测试] file-reference.js::resolveActionableFileReference 表驱动优先级与安全边界", async () => {
  const { resolveActionableFileReference } = await import(pathToFileURL(path.join(assetRoot, "file-reference.js")).href);
  const cases = [
    {
      name: "默认顺序保留 ./ 前缀（localFileReference 优先）",
      rawPath: "./src/app.js",
      options: undefined,
      expected: { path: "./src/app.js", name: "app.js", line: null },
    },
    {
      name: "preferWorkspaceRelative 优先归一工作区相对路径并去掉 ./ 前缀",
      rawPath: "./src/app.js",
      options: { preferWorkspaceRelative: true },
      expected: { path: "src/app.js", name: "app.js", line: null },
    },
    {
      name: "默认顺序保留带行号的本地引用",
      rawPath: "src/app.js:42",
      options: { preferWorkspaceRelative: false },
      expected: { path: "src/app.js", name: "app.js", line: 42 },
    },
    {
      name: "preferWorkspaceRelative 遇到含冒号行号时回退到 localFileReference",
      rawPath: "src/app.js:42",
      options: { preferWorkspaceRelative: true },
      expected: { path: "src/app.js", name: "app.js", line: 42 },
    },
    {
      name: "默认顺序兜底放行工作区根目录单文件名",
      rawPath: "README.md",
      options: { preferWorkspaceRelative: false },
      expected: { path: "README.md", name: "README.md", line: null },
    },
    {
      name: "preferWorkspaceRelative 放行工作区根目录单文件名",
      rawPath: "README.md",
      options: { preferWorkspaceRelative: true },
      expected: { path: "README.md", name: "README.md", line: null },
    },
    {
      name: "默认顺序不二次解码含字面 %20 的路径",
      rawPath: "src/a%20b.js",
      options: { preferWorkspaceRelative: false },
      expected: { path: "src/a%20b.js", name: "a%20b.js", line: null },
    },
    {
      name: "受限 WSL UNC 路径在两种优先级下均归一放行",
      rawPath: "\\\\wsl.localhost\\Ubuntu\\home\\a.txt",
      options: { preferWorkspaceRelative: false },
      expected: { path: "//wsl.localhost/Ubuntu/home/a.txt", name: "a.txt", line: null },
    },
    {
      name: "preferWorkspaceRelative 放行受限 WSL UNC 路径",
      rawPath: "\\\\wsl.localhost\\Ubuntu\\home\\a.txt",
      options: { preferWorkspaceRelative: true },
      expected: { path: "//wsl.localhost/Ubuntu/home/a.txt", name: "a.txt", line: null },
    },
    {
      name: "Windows 绝对路径在 preferWorkspaceRelative 下盘符大写归一",
      rawPath: "c:\\repo\\src\\a.js",
      options: { preferWorkspaceRelative: true },
      expected: { path: "C:/repo/src/a.js", name: "a.js", line: null },
    },
    {
      name: "默认顺序保留 localFileReference 的盘符原大小写",
      rawPath: "c:\\repo\\src\\a.js",
      options: { preferWorkspaceRelative: false },
      expected: { path: "c:/repo/src/a.js", name: "a.js", line: null },
    },
    {
      name: "两种优先级均拦截普通协议相对公网 URL",
      rawPath: "//example.com/a.js",
      options: { preferWorkspaceRelative: false },
      expected: null,
    },
    {
      name: "preferWorkspaceRelative 同样拦截普通协议相对公网 URL 与 https URL",
      rawPath: "https://example.com/a.js",
      options: { preferWorkspaceRelative: true },
      expected: null,
    },
  ];
  for (const row of cases) {
    const actual = row.options === undefined ? resolveActionableFileReference(row.rawPath) : resolveActionableFileReference(row.rawPath, row.options);
    assert.deepEqual(actual, row.expected, row.name);
  }
});
