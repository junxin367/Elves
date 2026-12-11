// ARCH-006 P0-A 基础设施与防回归静态门禁单测：
// 覆盖 scripts/harness-esm-loader.mjs、scripts/harness-css-helper.mjs 与 scripts/harness-test-hygiene.mjs。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  EXPECTED_STYLE_LAYERS,
  validateLayeredCssRules,
  validateStyleEntryLayerPrelude,
} from "./check-harness-assets.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "./harness-esm-loader.mjs";
import { loadHarnessCss, normalizePrelude, normalizeSelector, parseCss, stripCssComments } from "./harness-css-helper.mjs";
import {
  BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS,
  checkTestHygiene,
  checkTestHygieneEntries,
  countTestHygieneDebt,
  HYGIENE_INFRA_WHITELIST,
  LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS,
  LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS,
  stripJsComments,
} from "./harness-test-hygiene.mjs";
import { extractLocalImports } from "./sync-harness-preloads.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ASSET_ROOT = resolve(REPO_ROOT, "assets/harness");

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(String(key), String(value)); },
    removeItem(key) { store.delete(key); },
    clear() { store.clear(); },
  };
}

function createMiniElement(tag, className = "", text = "") {
  return {
    tag,
    className,
    text,
    open: false,
    isConnected: true,
    children: [],
    append(...items) { this.children.push(...items); },
  };
}

// ---------------------------------------------------------------------------
// 1. harness-esm-loader.mjs 测试
// ---------------------------------------------------------------------------

test("harness-esm-loader：真实导入 features/sidebar/deletion-state.js 与 features/api.js，支持多形态 Mock 键名与零序列化透传", async () => {
  let activeDeviceId = "dev-alpha";
  const fakeSession = {
    get device() {
      return { id: activeDeviceId, createdAtMs: 123456 };
    },
  };
  const fakeStorage = createMemoryStorage();
  const readMainCalls = [];

  await withHarnessMocks(
    {
      // 验证四种键名写法：无前缀相对路径、./ 前缀、/ 根前缀、绝对路径
      "core/state.js": { session: fakeSession },
      "./core/pane-registry.js": {
        readMainSessionState: () => {
          readMainCalls.push(activeDeviceId);
          return { selectedId: "thread-101" };
        },
      },
      "/channels.js": {
        WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
        activateRemoteChannels() {},
        raceRemoteRead: async () => ({ status: 200, ok: true }),
        requestReadOverWs: async () => null,
        requestRemote: async () => ({ status: 200, ok: true }),
        validateRemoteReceipt: () => true,
      },
      [resolve(ASSET_ROOT, "features/session/capabilities.js")]: {
        threadActionReadOnly: (_action, threadId) => threadId === "thread-readonly",
      },
      "pwa.js": { beginPwaForegroundWork: () => () => {} },
      "diagnostics.js": { receiveDiagnosticRequest() {} },
      "core/actions.js": { requireAuthentication() {} },
      "core/request-scheduler.js": {
        bumpReadMutationEpoch() {},
        classifyApiPriority: () => 0,
        getReadMutationEpoch: () => 0,
        promoteScheduledSignal() {},
        REQUEST_PRIORITY: { foreground: 0 },
        runScheduledRequest: fn => fn(),
      },
      "features/session/connection-state.js": {
        currentChannelMeasurements: () => ({}),
        markMessageChannelUnavailable() {},
      },
    },
    async loader => {
      const deletionMod = await loader.importModule("features/sidebar/deletion-state.js");
      const apiMod = await loader.importModule("features/api.js");

      // 带 getter 的 session 对象零序列化透传：切换 activeDeviceId 实时反映
      const keyAlpha = deletionMod.threadDeletionKey("thread-101");
      assert.equal(keyAlpha, JSON.stringify(["dev-alpha", "thread-101"]));

      deletionMod.setThreadDeletion(keyAlpha, { id: "rcpt-1", deviceId: "dev-alpha", threadId: "thread-101", state: "pending" });
      assert.equal(deletionMod.threadDeletionLocked(), true, "未传参时应通过 Mock 的 readMainSessionState 锁定 selectedId");
      assert.ok(readMainCalls.length >= 1);

      // 同一 loader 实例内的 features/api.js 与 deletion-state.js 共享该实例的模块状态，拦截删除中会话写操作
      await assert.rejects(
        () => apiMod.api("/api/action/sendMessage", { threadId: "thread-101" }),
        err => err.code === 409 && err.notSubmitted === true
      );

      // Mock 的 capabilities.threadActionReadOnly 生效，拦截只读会话写操作
      await assert.rejects(
        () => apiMod.api("/api/action/sendMessage", { threadId: "thread-readonly" }),
        err => err.code === 403 && err.notSubmitted === true
      );

      // 动态 getter 切换后，新设备视角下 thread-101 不受 dev-alpha 删除记录影响
      activeDeviceId = "dev-beta";
      assert.equal(deletionMod.threadDeletionLocked("thread-101"), false);
      assert.ok(fakeStorage.getItem(deletionMod.threadDeletionStorageKey)?.includes("thread-101"));
    },
    { globals: { sessionStorage: fakeStorage } }
  );
});

test("harness-esm-loader：两次独立 loader 实例之间模块级状态完全隔离，支持函数与 default 导出 Mock", async () => {
  const mkMocks = noticeText => ({
    "ui/dom.js": { element: createMiniElement },
    "core/pane-registry.js": {
      readMainSessionState: () => ({ selectedId: "t-iso", thread: { goalNotice: noticeText } }),
    },
    "core/state.js": { session: { device: { id: "dev-iso" } } },
    "features/session/capabilities.js": {
      isClaude: () => true,
      privateInputScope: () => "scope-iso",
    },
    // 验证纯函数 default 导出及自定义具名属性透传
    "__virtual__/fn-mock.js": Object.assign(function customDefault(x) { return x * 2; }, { factor: 2 }),
    "__virtual__/explicit-default.js": { default: "explicit-default-value", helper: () => "ok" },
  });

  const loaderA = createHarnessModuleLoader({ mocks: mkMocks("Goal paused: waiting") });
  const loaderB = createHarnessModuleLoader({ mocks: mkMocks("Goal paused: waiting") });
  try {
    const [modA, modB, actionsA, actionsB, fnMod, defMod] = await Promise.all([
      loaderA.importModule("features/claude-notices.js"),
      loaderB.importModule("features/claude-notices.js"),
      loaderA.importModule("core/actions.js"),
      loaderB.importModule("core/actions.js"),
      loaderA.importModule("__virtual__/fn-mock.js"),
      loaderA.importModule("__virtual__/explicit-default.js"),
    ]);

    assert.equal(fnMod.default(21), 42, "函数作为 Mock 值时应直接透传为 default 导出");
    assert.equal(fnMod.factor, 2, "函数附加具名属性也应一并导出");
    assert.equal(defMod.default, "explicit-default-value");
    assert.equal(defMod.helper(), "ok");

    // 1) core/actions.js 内部 implementations Map 在 loaderA / loaderB 间完全隔离
    actionsA.registerActions({ shell: () => "from-A" });
    assert.equal(actionsA.shell(), "from-A");
    assert.throws(() => actionsB.shell(), /上层动作尚未注册：shell/, "loaderB 不得看到 loaderA 注册的动作");

    // 2) features/claude-notices.js 模块级 expandedClaudeGoalNotice 变量完全隔离
    const rootA1 = createMiniElement("div");
    modA.renderClaudeControlNotices(rootA1);
    assert.equal(rootA1.children[0].open, false);
    rootA1.children[0].open = true;
    rootA1.children[0].ontoggle();

    const rootA2 = createMiniElement("div");
    modA.renderClaudeControlNotices(rootA2);
    assert.equal(rootA2.children[0].open, true, "loaderA 内部重渲染应记住展开状态");

    const rootB = createMiniElement("div");
    modB.renderClaudeControlNotices(rootB);
    assert.equal(rootB.children[0].open, false, "loaderB 不得受到 loaderA 模块级展开状态污染");
  } finally {
    loaderA.dispose();
    loaderB.dispose();
  }
});

test("harness-esm-loader：dispose() 精确恢复/删除全局对象、注销钩子并拒绝继续使用", async () => {
  const existingKey = "__elvesTestExistingGlobal";
  const transientKey = "__elvesTestTransientGlobal";
  const originalDescriptor = { value: "original-val", writable: true, enumerable: true, configurable: true };
  Object.defineProperty(globalThis, existingKey, originalDescriptor);
  delete globalThis[transientKey];

  let capturedInstanceId = null;
  try {
    await assert.rejects(
      withHarnessMocks(
        { "core/state.js": { session: null } },
        async loader => {
          capturedInstanceId = loader.instanceId;
          assert.equal(globalThis[existingKey], "overridden-val");
          assert.equal(globalThis[transientKey], "injected-val");
          throw new Error("intentional-failure");
        },
        { globals: { [existingKey]: "overridden-val", [transientKey]: "injected-val" } }
      ),
      /intentional-failure/
    );

    assert.equal(globalThis[existingKey], "original-val", "已有全局对象在异常退出后必须精确恢复");
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, transientKey), false, "临时注入的全局对象必须被彻底 delete");
    const registry = globalThis[Symbol.for("elves.harness.esmLoader.registry")];
    assert.equal(registry.has(capturedInstanceId), false, "注册表中的实例条目必须已被清理");

    const loader = createHarnessModuleLoader();
    loader.dispose();
    loader.dispose(); // 幂等
    await assert.rejects(() => loader.importModule("display-labels.js"), /已释放/);
  } finally {
    delete globalThis[existingKey];
    delete globalThis[transientKey];
  }
});

// ---------------------------------------------------------------------------
// 2. harness-css-helper.mjs 测试
// ---------------------------------------------------------------------------

test("harness-css-helper：合成 CSS 覆盖 @layer/@media/@supports/@container/@keyframes/@property/多选择器/url(data:)/注释与后定义覆盖", () => {
  const sampleCss = `
    /* 顶层注释不应影响解析 */
    @layer reset, tokens, components, overrides;

    @property --demo-accent {
      syntax: "<color>";
      inherits: true;
      initial-value: #2563eb;
    }

    @layer tokens {
      :root {
        --demo-accent: #2563eb;
        --demo-gap: 8px;
      }
    }

    @layer components {
      /* 引号与未加引号 url(data:...) 中的 /* 和分号不得误切 */
      .btn, .card > .btn-alt, :is(.a, .b):not(.c):has(> .icon) {
        display: inline-flex;
        color: red;
        content: "keep /* not comment */ ; ok";
        background-image: url("data:image/svg+xml,%3Csvg%3E/*not-comment*/;x=1%3C/svg%3E");
        mask-image: url(data:image/svg+xml;utf8,<svg>/*raw*/</svg>);
      }

      @layer sub {
        @media (max-width:760px) {
          .btn {
            color: green !important;
            padding: 4px 8px;
          }
        }
      }

      @supports (color: color-mix(in srgb, red, blue)) {
        .btn {
          border-color: color-mix(in srgb, var(--demo-accent) 40%, transparent);
        }
      }

      @container panel (min-width: 480px) {
        .btn {
          min-width: 96px;
        }
      }

      @keyframes pulse-demo {
        0%, 100% { opacity: 0.4; }
        50% { opacity: 1; }
      }
    }

    @layer overrides {
      .btn {
        color: blue;
      }
    }
  `;

  const stripped = stripCssComments(sampleCss);
  assert.ok(stripped.includes("keep /* not comment */ ; ok"), "引号内 /* 不得被当成注释剥离");
  assert.ok(stripped.includes("url(data:image/svg+xml;utf8,<svg>/*raw*/</svg>)"), "未加引号 url() 内 /* 不得被误剥离");

  const sheet = parseCss(sampleCss, { source: "synthetic.css" });

  // ARCH-007 免疫：即使所有规则被包在 @layer 内，默认查询仍可直接命中
  assert.equal(sheet.findRules(".btn").length, 5);
  assert.equal(sheet.findRules(".btn", { media: null, supports: null, container: null }).length, 2);
  assert.equal(sheet.findRules(".btn", { layer: "components" }).length, 4);
  assert.equal(sheet.findRules(".btn", { layer: "components.sub", media: "max-width: 760px" }).length, 1);
  assert.equal(sheet.findRules(".btn", { supports: "color-mix" }).length, 1);
  assert.equal(sheet.findRules(".btn", { container: "min-width: 480px" }).length, 1);

  // 多选择器 & 组合器标准化 & :is/:not/:has 内逗号不被误拆
  assert.equal(sheet.findRules(".card>.btn-alt").length, 1);
  assert.equal(sheet.findRules(":is(.a,.b):not(.c):has(> .icon)").length, 1);
  assert.equal(sheet.findRules(".card > .btn-alt", { exact: true }).length, 0, "exact:true 时逗号组合规则不等于其中单个选择器");
  assert.equal(sheet.findRules(".btn", { exact: true, layer: "overrides" }).length, 1);
  assert.equal(sheet.findRules(/btn-alt/).length, 1);
  assert.equal(sheet.findRules((sel) => sel.includes(":has(")).length, 1);

  // 声明后定义覆盖 vs 保留全部原始条目含 important 与上下文
  const merged = sheet.getDeclarations(".btn", { media: null, supports: null, container: null });
  assert.equal(merged.get("color"), "blue", "overrides 层的后定义应覆盖 components 层的先定义");
  assert.equal(merged.get("display"), "inline-flex");
  assert.ok(merged.get("background-image").includes("/*not-comment*/;x=1"));
  assert.ok(merged.get("mask-image").includes("data:image/svg+xml;utf8,<svg>/*raw*/</svg>"));

  const entries = sheet.getDeclarationEntries(".btn");
  const importantEntry = entries.find(e => e.prop === "color" && e.important);
  assert.ok(importantEntry, "getDeclarationEntries 必须保留 important 标记与媒体查询上下文");
  assert.equal(importantEntry.value, "green");
  assert.deepEqual(importantEntry.layer, ["components", "sub"]);

  // hasDeclaration 各种断言形式
  assert.equal(sheet.hasDeclaration(".btn", "display"), true);
  assert.equal(sheet.hasDeclaration(".btn", "display", "inline-flex"), true);
  assert.equal(sheet.hasDeclaration(".btn", "color", /^blue$/, { media: null, supports: null, container: null }), true);
  assert.equal(sheet.hasDeclaration(".btn", "padding", { media: "max-width: 760px" }), true);
  assert.equal(sheet.hasDeclaration(".btn", "non-existent"), false);

  // Tokens / @property / @keyframes / @layer 声明语句
  const tokens = sheet.getCustomProperties(":root");
  assert.equal(tokens.get("--demo-accent"), "#2563eb");
  assert.equal(tokens.get("--demo-gap"), "8px");

  const props = sheet.getProperties("--demo-accent");
  assert.equal(props.length, 1);
  assert.equal(props[0].declarations.get("syntax"), '"<color>"');
  assert.equal(props[0].declarations.get("inherits"), "true");
  assert.equal(props[0].declarations.get("initial-value"), "#2563eb");

  const kfs = sheet.getKeyframes("pulse-demo");
  assert.equal(kfs.length, 1);
  assert.equal(kfs[0].steps.length, 2);
  assert.deepEqual(kfs[0].steps[0].keys, ["0%", "100%"]);
  assert.equal(kfs[0].steps[1].declarations[0].value, "1");

  const layerAtRules = sheet.getAtRules("@layer");
  assert.ok(layerAtRules.some(r => r.statement && r.layers.includes("overrides")));
  assert.equal(normalizeSelector(".a >  .b,.c+.d"), ".a > .b, .c + .d");
  assert.equal(normalizePrelude("(max-width:760px),(pointer:coarse)"), "(max-width: 760px), (pointer: coarse)");
});

test("harness-css-helper：支持 index.html 多 <link> 顺序加载、@import 递归展开（含 layer）与循环 @import 防护", () => {
  const dir = mkdtempSync(join(tmpdir(), "elves-css-helper-"));
  try {
    mkdirSync(join(dir, "styles"), { recursive: true });
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head>
        <!-- <link rel="stylesheet" href="/ignored-comment.css"> -->
        <link rel="stylesheet" href="https://example.com/external.css">
        <link rel="stylesheet" href="/styles/tokens.css">
        <link href="./styles/components.css" rel="stylesheet">
      </head></html>`
    );
    writeFileSync(
      join(dir, "styles/tokens.css"),
      `@import "./shared-base.css" layer(base);
       :root { --split-color: #111111; }`
    );
    writeFileSync(
      join(dir, "styles/shared-base.css"),
      `@import "./cycle-a.css";
       .split-box { padding: 4px; color: var(--split-color); }`
    );
    writeFileSync(
      join(dir, "styles/cycle-a.css"),
      `@import url("./shared-base.css");
       .cycle-ok { display: block; }`
    );
    writeFileSync(
      join(dir, "styles/components.css"),
      `@layer components {
         .split-box { padding: 12px; border-radius: 8px; }
       }`
    );

    const sheet = loadHarnessCss(dir);
    assert.deepEqual(sheet.files, [
      "styles/tokens.css",
      "styles/shared-base.css",
      "styles/cycle-a.css",
      "styles/components.css",
    ]);
    assert.equal(sheet.getCustomProperties(":root").get("--split-color"), "#111111");
    assert.equal(sheet.hasDeclaration(".cycle-ok", "display", "block"), true, "循环 @import 防护不应丢弃合法规则");
    const boxDecls = sheet.getDeclarations(".split-box");
    assert.equal(boxDecls.get("padding"), "12px", "按 index.html 顺序，后加载的 components.css 应覆盖先加载的 base");
    assert.equal(boxDecls.get("color"), "var(--split-color)");
    assert.equal(sheet.findRules(".split-box", { layer: "base" }).length, 1, "@import ... layer(base) 应传承层上下文");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("harness-css-helper：真实解析 assets/harness/style.css（5000+ 行）零畸形且可精准查询真实规则", () => {
  const sheet = loadHarnessCss(ASSET_ROOT);
  assert.ok(sheet.files.includes("style.css"));
  assert.ok(sheet.allRules.length > 3000, `真实 style.css 规则数应大于 3000，实得 ${sheet.allRules.length}`);

  const rootTokens = sheet.getCustomProperties(":root", { media: null });
  assert.ok(rootTokens.size > 50, `应解析出大量 :root tokens，实得 ${rootTokens.size}`);
  assert.ok(rootTokens.has("--bg") && rootTokens.has("--file-mention-text"));

  const fileMentionProp = sheet.getProperties("--file-mention-text");
  assert.equal(fileMentionProp.length, 1, "应解析出 @property --file-mention-text");
  assert.equal(fileMentionProp[0].declarations.get("syntax"), '"<color>"');
  assert.equal(fileMentionProp[0].declarations.get("inherits"), "true");
  assert.ok(fileMentionProp[0].declarations.get("initial-value"));

  const reducedRules = sheet.findRules(null, { media: "prefers-reduced-motion: reduce" });
  assert.ok(reducedRules.length > 10, `应解析出 @media (prefers-reduced-motion: reduce) 规则，实得 ${reducedRules.length}`);

  const mobileRules = sheet.findRules(null, { media: "max-width: 760px" });
  assert.ok(mobileRules.length > 50, `应解析出移动端断点规则，实得 ${mobileRules.length}`);

  assert.ok(sheet.getKeyframes().length >= 30, `应解析出多个 @keyframes，实得 ${sheet.getKeyframes().length}`);
  assert.equal(sheet.hasDeclaration(".ui-button", "display"), true, "应查到常见组件 .ui-button 规则");
  assert.equal(
    sheet.hasDeclaration(".fast-button[aria-pressed=true] .fast-bolt::after", "mask", /data:image\/svg\+xml/),
    true,
    "应正确解析含 data:image/svg+xml 的声明"
  );

  // 规则顺序号、同名属性回退链、@harness-shared-ui 区块与去注释文本校验
  const shared = sheet.listSharedUiBlocks();
  assert.deepEqual(shared.errors, [], "真实 style.css 的 @harness-shared-ui 标记必须成对闭合");
  assert.ok(shared.blocks.length >= 6, `应解析出全部 @harness-shared-ui 区块，实得 ${shared.blocks.length}`);
  const noticeBlock = sheet.getSharedUiBlock("notice");
  assert.ok(noticeBlock && noticeBlock.findRules("#notice").length >= 1, "getSharedUiBlock('notice') 应返回可查询的 CssSheet");
  const fallbackSheet = parseCss(`
    .first { color: red; }
    .second { height: 1.65em; height: 1lh; color: green !important; }
  `);
  assert.ok(fallbackSheet.findRules(".second")[0].order > fallbackSheet.findRules(".first")[0].order);
  assert.deepEqual(fallbackSheet.getDeclarationValues(".second", "height"), ["1.65em", "1lh"]);
  assert.equal(fallbackSheet.getDeclarationValue(".second", "height"), "1lh");
  assert.equal(fallbackSheet.hasAnyDeclaration(".second", "height", "1.65em"), true);
  assert.equal(fallbackSheet.hasDeclaration(".second", "color", "green", { important: true }), true);
  assert.equal(fallbackSheet.hasDeclaration(".second", "color", "green", { important: false }), false);
  assert.ok(fallbackSheet.strippedCss.includes(".second"));
});

// ---------------------------------------------------------------------------
// 3. harness-test-hygiene.mjs 防回归门禁测试
// ---------------------------------------------------------------------------

test("harness-test-hygiene：当前仓库基线零错误，VM/harness-source 与 CSS 源码直接读取基线均已清零", () => {
  const errors = checkTestHygiene(REPO_ROOT);
  assert.deepEqual(errors, [], `当前仓库应当通过测试卫生门禁，实得错误：\n${errors.join("\n")}`);
  assert.equal(Object.keys(LEGACY_VM_AND_HARNESS_SOURCE_CEILINGS).length, 0, "全仓 harness-source.mjs 与 VM 测试棘轮基线必须保持清零");
  assert.equal(Object.keys(LEGACY_DIRECT_STYLE_CSS_READ_CEILINGS).length, 0, "全仓 style.css 直接读取棘轮基线必须保持清零");
  assert.equal(HYGIENE_INFRA_WHITELIST.has("scripts/harness-source.mjs"), false, "已退役的 scripts/harness-source.mjs 不得继续留在门禁白名单");
  for (const retiredRelPath of [
    "scripts/harness-source.mjs",
    "scripts/harness-ui-state/shared-core.mjs",
    "scripts/harness-ui-state/shared-harnesses.mjs",
  ]) {
    assert.equal(
      existsSync(resolve(REPO_ROOT, retiredRelPath)),
      false,
      `已退役的遗留 VM 切片文件 ${retiredRelPath} 不得重新出现在磁盘`
    );
  }
});

test("harness-test-hygiene：拦截新增 harness-source.mjs / vm.runInContext / vm.createContext 与直接读取 style.css，放行合法夹具与渐进清零", () => {
  // 1) 内存级验证：未登记文件新增 VM/harness-source 债务或 style.css 源码读取必须明确报错
  const violations = checkTestHygieneEntries([
    ["scripts/new-bad-vm.test.mjs", `
      import { loadHarnessAppSource } from "./harness-source.mjs";
      const ctx = vm.createContext({});
      rawVm.runInContext("1 + 1", ctx);
    `],
    ["scripts/new-bad-css.test.mjs", `
      const css = await readFile(new URL("../assets/harness/style.css", import.meta.url), "utf8");
      const css2 = fs.readFileSync(path.join(root, "assets/harness/style.css"), "utf8");
    `],
    ["scripts/harness-source.mjs", 'vm.runInContext("1 + 1", ctx);'],
    // 合法文件：浏览器夹具 <link rel="stylesheet" href="/style.css">、DOM style.cssText、纯注释提及不得误报
    ["scripts/new-clean-browser.test.mjs", `
      // 注释说明：禁止再使用 harness-source.mjs、vm.runInContext() 或 readFile("style.css")
      /* 块注释：vm.createContext() 与 readFileSync("assets/harness/style.css") */
      const html = '<link rel="stylesheet" href="/style.css">';
      el.style.cssText = "display:flex";
      const sampleLabel = "文件 scripts/harness-source.mjs（变更 M）";
      const regex = /\\/\\*[\\s\\S]*?\\*\\//g;
    `],
  ]);

  assert.equal(violations.length, 3, `应精确报告 3 个违规文件，实得：${violations.join(" | ")}`);
  assert.match(violations[0], /scripts\/new-bad-vm\.test\.mjs.*harness-esm-loader\.mjs/);
  assert.match(violations[1], /scripts\/new-bad-css\.test\.mjs.*harness-css-helper\.mjs/);
  assert.match(violations[2], /scripts\/harness-source\.mjs.*harness-esm-loader\.mjs/);

  // 2) 棘轮规则验证：登记文件低于上限通过，超过上限拦截
  const ratchetCheckPass = checkTestHygieneEntries(
    [["scripts/legacy.test.mjs", `vm.runInContext("a", ctx);`]],
    { vmCeilings: { "scripts/legacy.test.mjs": 2 }, cssReadCeilings: {} }
  );
  assert.deepEqual(ratchetCheckPass, [], "债务计数低于基线上限时应允许渐进清零通过");

  const ratchetCheckFail = checkTestHygieneEntries(
    [["scripts/legacy.test.mjs", `vm.createContext({}); vm.runInContext("a", ctx); vm.runInContext("b", ctx);`]],
    { vmCeilings: { "scripts/legacy.test.mjs": 2 }, cssReadCeilings: {} }
  );
  assert.equal(ratchetCheckFail.length, 1);
  assert.match(ratchetCheckFail[0], /超过棘轮上限（当前 3 > 上限 2）/);

  // 3) 真实临时目录验证 checkTestHygiene(tempRoot)
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-hygiene-"));
  try {
    mkdirSync(join(tempRoot, "scripts/sub"), { recursive: true });
    writeFileSync(
      join(tempRoot, "scripts/sub/regression.test.mjs"),
      `import vm from "node:vm";\nconst p = path.join(root, "assets/harness/style.css");\nvm.createContext({});\n`
    );
    const fsErrors = checkTestHygiene(tempRoot);
    assert.equal(fsErrors.length, 2, `临时目录应同时拦截 VM 与 style.css 路径读取，实得：${fsErrors.join(" | ")}`);
    assert.match(fsErrors[0], /scripts\/sub\/regression\.test\.mjs.*harness-esm-loader\.mjs/);
    assert.match(fsErrors[1], /scripts\/sub\/regression\.test\.mjs.*harness-css-helper\.mjs/);

    const debt = countTestHygieneDebt(`readFile("assets/harness/style.css", "utf8");`);
    assert.equal(debt.directStyleCssReadCount, 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("harness-test-hygiene：同样拦截直接读取 assets/harness/styles/*.css（如 features.css），精准校验真实浏览器 shared-ui.css 伺服白名单", () => {
  const violations = checkTestHygieneEntries([
    ["scripts/bad-layered-css-read.test.mjs", `
      const featuresCss = await readFile(new URL("../assets/harness/styles/features.css", import.meta.url), "utf8");
      const layoutCss = fs.readFileSync(path.join(root, "assets/harness/styles/layout.css"), "utf8");
      const tokenPath = path.resolve(root, "assets/harness/styles/tokens.css");
    `],
    // 合法夹具：HTML <link rel="stylesheet" href="/styles/features.css">、DOM .style.cssText、纯注释提及必须放行
    ["scripts/clean-layered-browser.test.mjs", `
      // 注释说明：禁止直接 readFile("assets/harness/styles/features.css")
      /* 块注释：readFileSync(path.join(root, "assets/harness/styles/layout.css")) */
      const html = '<link rel="stylesheet" href="/styles/features.css"><link href="/styles/tokens.css" rel="stylesheet">';
      el.style.cssText = "display:block";
    `],
    // 真实无头浏览器代理管理器夹具仅允许在白名单上限内伺服 styles/shared-ui.css
    ["scripts/conversation-pane-dom.test.mjs", `
      const sharedA = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");
      const sharedB = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");
    `],
  ]);

  assert.equal(violations.length, 1, `应仅拦截 bad-layered-css-read.test.mjs，实得：${violations.join(" | ")}`);
  assert.match(violations[0], /scripts\/bad-layered-css-read\.test\.mjs.*检测到 3 处.*harness-css-helper\.mjs/);

  // 即便在 shared-ui 白名单文件中，读取 styles/features.css 或超出 shared-ui 上限也必须立即拦截
  assert.equal(BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS["scripts/conversation-pane-dom.test.mjs"], 2);
  const bypassErrors = checkTestHygieneEntries([
    ["scripts/conversation-pane-dom.test.mjs", `
      const sharedA = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");
      const features = await readFile(path.join(repoRoot, "assets/harness/styles/features.css"), "utf8");
    `],
  ]);
  assert.equal(bypassErrors.length, 1, "shared-ui 白名单不得放行 styles/features.css 直接读取");
  assert.match(bypassErrors[0], /检测到 1 处.*harness-css-helper\.mjs/);

  const overflowErrors = checkTestHygieneEntries([
    ["scripts/conversation-pane-dom.test.mjs", `
      const a = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");
      const b = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");
      const c = await readFile(path.join(repoRoot, "assets/harness/styles/shared-ui.css"), "utf8");
    `],
  ]);
  assert.equal(overflowErrors.length, 1, "shared-ui 白名单超出上限时必须拦截");
  assert.match(overflowErrors[0], /检测到 1 处.*harness-css-helper\.mjs/);
});

test("harness-test-hygiene：拦截多参数 join/resolve 拆段绕过，按括号平衡区间扫描防止跨括号误报 HTML 夹具", () => {
  // 1) 多参数拆段拼接（不含连续 styles/xxx.css 字面量时 QUICK_DEBT_HINT_RE 也不得漏检）
  const multiArgSource = `
    const p1 = path.join(root, "assets", "harness", "styles", "features.css");
    const p2 = resolve(root, "assets/harness/styles", "features.css");
    const css = await readFile(path.join(root, "assets", "harness", "styles", "layout.css"), "utf8");
    const css2 = fs.readFileSync(resolve(root, "assets", "harness", "style.css"), "utf8");
  `;
  const multiDebt = countTestHygieneDebt(multiArgSource);
  assert.equal(multiDebt.directStyleCssReadCount, 4, "4 处多参数拼接/嵌套读取应精确计 4 处，不漏检也不重复计数");
  assert.equal(multiDebt.directNonSharedStyleCssReadCount, 4);

  const multiErrors = checkTestHygieneEntries([["scripts/bypass-multi-arg.test.mjs", multiArgSource]]);
  assert.equal(multiErrors.length, 1);
  assert.match(multiErrors[0], /检测到 4 处.*harness-css-helper\.mjs/);

  // 2) 多参数拼接 shared-ui.css 仍受 BROWSER_FIXTURE_SHARED_UI_SERVE_CEILINGS 精准约束
  const multiSharedAllowed = checkTestHygieneEntries([
    ["scripts/conversation-pane-dom.test.mjs", `
      const s1 = await readFile(path.join(repoRoot, "assets", "harness", "styles", "shared-ui.css"), "utf8");
      const s2 = await readFile(resolve(repoRoot, "assets/harness/styles", "shared-ui.css"), "utf8");
    `],
  ]);
  assert.deepEqual(multiSharedAllowed, [], "白名单上限内的多参数 shared-ui.css 伺服应精准放行");

  // 3) 跨括号防误报：readFile/readFileSync 括号闭合后紧跟 HTML <link rel="stylesheet" href="/styles/features.css"> 夹具必须 0 误报
  const crossParenClean = `
    const tpl = await readFile(getFixtureHtmlPath(), "utf8");
    const html = '<link rel="stylesheet" href="/styles/features.css">';
    const inlineJoin = readFileSync(fixturePath, "utf8") + '<link rel="stylesheet" href="/styles/tokens.css">';
    const mgmtCss = await readFile(path.join(root, "apps", "elves-management", "src", "styles.css"), "utf8");
  `;
  const cleanDebt = countTestHygieneDebt(crossParenClean);
  assert.equal(cleanDebt.directStyleCssReadCount, 0, "不得跨过 readFile/readFileSync 的 ')' 吞掉后续 HTML 夹具或误报管理端 styles.css");
  assert.deepEqual(checkTestHygieneEntries([["scripts/clean-cross-paren.test.mjs", crossParenClean]]), []);
});

test("harness-test-hygiene（TS AST）：免疫正则字面量引号/反引号失明、排除非路径 resolve/join 误报且不吞嵌套 readFile", () => {
  // 1) 单引号/双引号/反引号正则字面量后紧跟 readFile 必须精准检出 1（修复手写扫描器末尾失明根因）
  const afterSingleQuoteRegex = [
    "const re1 = /closeOthers:\\s*'<path /;",
    'const css = await readFile("assets/harness/styles/features.css", "utf8");',
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(afterSingleQuoteRegex).directStyleCssReadCount,
    1,
    "单引号正则字面量 /closeOthers:\\s*'<path / 之后的 readFile 必须精准检出 1"
  );

  const afterMultiQuoteAndBacktickRegex = [
    "const re1 = /closeOthers:\\s*'<path /;",
    "const re2 = /[\\s\"'=<>`]/;",
    'const css = await readFile("assets/harness/styles/features.css", "utf8");',
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(afterMultiQuoteAndBacktickRegex).directStyleCssReadCount,
    1,
    "含单引号/双引号/反引号正则字面量（/closeOthers:\\s*'<path /、/[\\s\"'=<>`]/）后的 readFile 必须精准检出 1"
  );

  // 2) 单引号正则后紧跟普通字符串提及 readFile 必须为 0（不反相误报）
  const stringAfterSingleQuoteRegex = [
    "const re = /closeOthers:\\s*'<path /;",
    "const hint = 'do not call readFile(\"assets/harness/style.css\") here';",
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(stringAfterSingleQuoteRegex).directStyleCssReadCount,
    0,
    "单引号正则后的普通字符串字面量不得反相误报"
  );

  // 3) 参数内伴随含引号正则字面量的调用必须精准检出 1
  const regexInsideReadFileArgs = [
    'const css = await readFile(p.replace(/["\']/g, ""), "assets/harness/style.css");',
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(regexInsideReadFileArgs).directStyleCssReadCount,
    1,
    '参数内含正则 await readFile(p.replace(/["\']/g, ""), "assets/harness/style.css") 必须精准检出 1'
  );

  // 4) Promise.resolve / deferred.resolve / deferredLists[1].resolve / arr.join / 裸 resolve({...}) 必须为 0
  const nonPathResolveAndJoin = [
    'const a = Promise.resolve({ path: "assets/harness/styles/features.css", status: "M" });',
    'const b = deferredLists[1].resolve([{ path: "assets/harness/styles/features.css", section: "unstaged" }]);',
    'const c = deferred.resolve("assets/harness/styles/features.css");',
    'const d = arr.join("assets/harness/styles/features.css");',
    'const e = new Promise(resolve => resolve({ path: "assets/harness/styles/features.css" }));',
    'const f = new Promise(resolve => resolve(["assets/harness/styles/features.css"]));',
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(nonPathResolveAndJoin).directStyleCssReadCount,
    0,
    "Promise.resolve / deferredLists[1].resolve / deferred.resolve / arr.join / 裸对象或数组 resolve 不得误报"
  );
  assert.deepEqual(
    checkTestHygieneEntries([["scripts/clean-non-path-resolve.test.mjs", nonPathResolveAndJoin]]),
    []
  );

  // 5) 非路径外层调用包裹多个嵌套 readFile 时必须正常递归并精准计为 2（绝不吞掉子节点）
  const nestedReadFilesInPromiseResolve = [
    'const [a, b] = await Promise.resolve([',
    '  readFile("assets/harness/style.css", "utf8"),',
    '  readFile("assets/harness/styles/tokens.css", "utf8"),',
    "]);",
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(nestedReadFilesInPromiseResolve).directStyleCssReadCount,
    2,
    "Promise.resolve([...]) 内嵌两个 readFile 必须精准计为 2"
  );

  // 6) 路径模块变体、文件读取属性调用、模板字面量与 `+` 拼接均须精准识别且不重复计数
  const pathVariantsAndConcat = [
    'const p1 = path.posix.join(root, "assets", "harness", "styles", "features.css");',
    'const p2 = path.win32.resolve(root, "assets/harness/style.css");',
    'const p3 = nodePath.join(root, "assets", "harness", "styles", "layout.css");',
    'const p4 = filePath.resolve(root, "assets/harness/styles/tokens.css");',
    'const c1 = await fsPromises.readFile(`${root}/assets/harness/styles/conversation.css`, "utf8");',
    'const c2 = await promises.readFile(root + "/assets/harness/" + "style.css", "utf8");',
    'const c3 = await fs.readFileSync(path.posix.join(root, "assets/harness/styles/features.css"), "utf8");',
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(pathVariantsAndConcat).directStyleCssReadCount,
    7,
    "7 处不同路径模块接收者/读取调用/模板与拼接形式应精准计 7 处（外层 readFile 包裹 path.posix.join 不重复计数）"
  );

  // 7) 环境中缺少 TypeScript 时必须明确抛错，严禁静默返回 0 放行
  const missingPkg = resolve(import.meta.dirname, "__missing_ts_hygiene__/package.json");
  assert.throws(
    () => countTestHygieneDebt("const ok = 1;", { tsPackageJson: missingPkg }),
    /未找到 TypeScript/,
    "缺少 TypeScript 时 countTestHygieneDebt 必须显式抛错"
  );
  assert.throws(
    () => checkTestHygieneEntries([], { tsPackageJson: missingPkg }),
    /未找到 TypeScript/,
    "缺少 TypeScript 时 checkTestHygieneEntries 必须显式抛错"
  );
});

test("stripJsComments：正确处理 ++/--、成员属性 .return、换行 ASI 与条件 ) 后正则上下文", () => {
  // 1) ++ / -- 后紧跟除法与行尾注释，不得把 `/ 2; //` 误判为正则导致注释残留
  const incDecSample = `
    const a = count++ / 2; // import "./fake-inc.js";
    const b = count-- / 2; // from "./fake-dec.js";
    import { realInc } from "./real-inc.js";
  `;
  assert.deepEqual([...extractLocalImports(incDecSample)], ["./real-inc.js"]);

  // 2) 成员访问 `.` / `?.` 后的关键字属性名（如 obj.return / 2）不得命中 REGEX_PREV_KEYWORDS
  const memberSample = `
    const r1 = obj.return / 2; // import "./fake-member-return.js";
    const r2 = obj?.in / 2; // import "./fake-member-in.js";
    const r3 = obj.delete / 2; /* import { x } from "./fake-member-delete.js"; */
    import { realMember } from "./real-member.js";
  `;
  assert.deepEqual([...extractLocalImports(memberSample)], ["./real-member.js"]);

  // 3) 换行 ASI 与 if/while/for 条件 `)` 后的正则字面量（含引号 `"`），不得破坏状态机吞掉后续代码/注释；
  //    同时跨行除法 `total\n  / count; // ...` 仍须正确剥离行尾注释
  const asiAndControlSample = `
    const ok = true
    /"/.test(s)
    // import "./fake-after-asi-regex.js";
    if (ok) /"/.test(s); // import "./fake-after-if-regex.js";
    while (ok) /"/.test(s); // import "./fake-after-while-regex.js";
    for (let i = 0; i < 1; i++) /"/.test(s); // import "./fake-after-for-regex.js";
    const ratio = total
      / count; // import "./fake-after-multiline-div.js";
    import { realOk } from "./real-ok.js";
  `;
  const stripped = stripJsComments(asiAndControlSample);
  assert.doesNotMatch(stripped, /fake-after-/);
  assert.deepEqual([...extractLocalImports(asiAndControlSample)], ["./real-ok.js"]);
});

test("check-harness-assets CSS 分层门禁：严格校验 style.css 前导层序与全量规则 7 层白名单", () => {
  const validEntry = `
    @charset "utf-8";
    /* 注释放行 */
    @layer reset, tokens, base, components, layout, features, overrides;
    @import "./styles/tokens.css";
    @import "./styles/shared-ui.css" layer(components);
  `;
  assert.deepEqual(validateStyleEntryLayerPrelude(validEntry), [], "合法 @charset + 唯一 7 层 @layer 前导应通过");

  // 负向 1：首个 @import 之前存在多余 @layer 声明或重复声明
  const extraLayerStmt = `
    @layer extra;
    @layer reset, tokens, base, components, layout, features, overrides;
    @import "./styles/tokens.css";
  `;
  assert.ok(validateStyleEntryLayerPrelude(extraLayerStmt).length >= 1, "应拦截多余 @layer 声明");

  const dupLayerStmt = `
    @layer reset, tokens, base, components, layout, features, overrides;
    @layer reset, tokens, base, components, layout, features, overrides;
    @import "./styles/tokens.css";
  `;
  assert.ok(validateStyleEntryLayerPrelude(dupLayerStmt).length >= 1, "应拦截重复 @layer 顺序声明");

  // 负向 2：首个 @import 之前出现带 {} 的 @layer 块
  const layerBlockBeforeImport = `
    @layer reset, tokens, base, components, layout, features, overrides;
    @layer base { .bad { color: red; } }
    @import "./styles/tokens.css";
  `;
  assert.ok(validateStyleEntryLayerPrelude(layerBlockBeforeImport).length >= 1, "应拦截首个 @import 之前的 @layer {} 块");

  // 负向 3：首个 @import 之前出现普通样式规则
  const ruleBeforeImport = `
    @layer reset, tokens, base, components, layout, features, overrides;
    body { margin: 0; }
    @import "./styles/tokens.css";
  `;
  assert.ok(validateStyleEntryLayerPrelude(ruleBeforeImport).length >= 1, "应拦截首个 @import 之前的普通样式规则");

  // 负向 4：@layer 放在 @import 之后
  const layerAfterImport = `
    @import "./styles/tokens.css";
    @layer reset, tokens, base, components, layout, features, overrides;
  `;
  assert.ok(validateStyleEntryLayerPrelude(layerAfterImport).length >= 1, "应拦截位于 @import 之后的 @layer 声明");

  // 负向 5 & 6：全量规则拦截匿名 @layer {}（顶层层名 ""）、拼错层名 feature 与未分层规则
  const badSheet = parseCss(`
    @layer { .anon { color: red; } }
    @layer feature { .typo { color: blue; } }
    .unlayered { color: green; }
  `, { source: "bad.css" });
  const ruleErrors = validateLayeredCssRules(badSheet.allRules, EXPECTED_STYLE_LAYERS);
  assert.equal(ruleErrors.length, 2, `应同时报告未分层规则与匿名/未知层名规则，实得：${ruleErrors.join(" | ")}`);
  assert.match(ruleErrors[0], /未分层/);
  assert.match(ruleErrors[1], /匿名 @layer \{\}|未知顶层层名/);
  assert.match(ruleErrors[1], /\.anon/);
  assert.match(ruleErrors[1], /\.typo/);

  // 正向：真实全量样式表 + 合法嵌套子层均通过
  const goodSubLayerSheet = parseCss(`
    @layer features { @layer sub { .ok { color: green; } } }
    @layer features.sub { .ok2 { color: green; } }
  `, { source: "good.css" });
  assert.deepEqual(validateLayeredCssRules(goodSubLayerSheet.allRules), []);
  assert.deepEqual(validateLayeredCssRules(loadHarnessCss(ASSET_ROOT).allRules), []);
});
