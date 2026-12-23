// ARCH-006 P0-A 基础设施与防回归静态门禁单测：
// 覆盖 scripts/harness-esm-loader.mjs、scripts/harness-css-helper.mjs 与 scripts/harness-test-hygiene.mjs。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inspect } from "node:util";

import {
  collectIconExtensionClasses,
  EXPECTED_STYLE_LAYERS,
  validateLayeredCssRules,
  validateNoDuplicatedHostRuntimeModules,
  validateSingleSourceMainSessionBoundary,
  validateStaticArchitectureContracts,
  validateStyleEntryLayerPrelude,
} from "./check-harness-assets.mjs";
import { createHarnessModuleLoader, withHarnessMocks } from "./harness-esm-loader.mjs";
import { missingTypeScriptPackage } from "./workspace-ts-test-loader.mjs";
import {
  buildSafeErrorMirror,
  exceedsAssertDiffBudget,
  isMockDomLike,
  makeMockDomLinksNonEnumerable,
  summarizeSafeAssertValue,
} from "./harness-test-safety.mjs";
import { execFileHidden } from "./hidden-process.mjs";
import {
  buildHeadlessBrowserArgs,
  buildSafeLocalState,
  findHeadlessBrowserExecutable,
  isHeadlessShellExecutable,
  LOCAL_STATE_FUTURE_SKEW_MS,
  NO_REDUCED_MOTION_BLINK_ARG,
  prepareIsolatedUserDataDir,
  WINDOWS_EPOCH_OFFSET_MS,
} from "./harness-browser-launcher.mjs";
import { loadHarnessCss, normalizePrelude, normalizeSelector, parseCss, stripCssComments } from "./harness-css-helper.mjs";
import {
  BROWSER_LAUNCHER_GUARD_EXEMPT_PATHS,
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
const PROTOCOL_ROOT = resolve(REPO_ROOT, "apps/elves-workspace/src/protocol");

const TS_EXT_HOOK_SYMBOL = Symbol.for("elves.test.tsFileExtResolveHook");
if (!globalThis[TS_EXT_HOOK_SYMBOL]) {
  globalThis[TS_EXT_HOOK_SYMBOL] = registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        if (specifier.startsWith("file:") && !/\.(?:m?js|cjs|ts|tsx|json)(?:[?#]|$)/.test(specifier)) {
          const parsed = new URL(specifier);
          const fsPath = fileURLToPath(parsed);
          for (const candidate of [`${fsPath}.ts`, `${fsPath}/index.ts`]) {
            if (existsSync(candidate)) {
              const nextUrl = pathToFileURL(candidate);
              nextUrl.search = parsed.search;
              nextUrl.hash = parsed.hash;
              return nextResolve(nextUrl.href, context);
            }
          }
        }
        throw error;
      }
    },
  });
}

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(String(key), String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. harness-esm-loader.mjs 测试
// ---------------------------------------------------------------------------

test("harness-esm-loader：真实导入核心存活模块与迁移后 protocol/sidebar/deletion-state.ts + protocol/api.ts，支持多形态 Mock 键名与零序列化透传", async () => {
  let activeErrorText = "alpha-abort";
  const recordedDiags = [];
  const dynamicChannels = {
    ...(await import("../assets/harness/channels.js")),
    get abortError() {
      return () => Object.assign(new Error(activeErrorText), { name: "AbortError" });
    },
    createChannelEventStream: () => ({ readyState: 1, hasContinuousCursor: false, close() {} }),
    notifyStreamOnlineIfNotGuarded() {},
    observeChannelConfiguration() {},
    setReadOverWsBridge: () => () => {},
  };

  await withHarnessMocks(
    {
      // 验证四种键名写法：无前缀相对路径、./ 前缀、/ 根前缀、绝对路径
      "channels.js": dynamicChannels,
      "./diagnostics.js": {
        newDiagnosticRequestId: () => "diag-loader-1",
        recordDiagnostic: (name, fields) => recordedDiags.push({ name, fields }),
      },
      "/platform.js": {
        getAndroidAppInfo: async () => ({ diagnosticsVersion: "1" }),
        isAndroidContainer: () => false,
      },
      [resolve(ASSET_ROOT, "core/object-capabilities.js")]: {
        __probeToken: "abs-path-ok",
      },
    },
    async loader => {
      const [schedulerMod, eventsClientMod, capMod] = await Promise.all([
        loader.importModule("core/request-scheduler.js"),
        loader.importModule("events-client.js"),
        loader.importModule("core/object-capabilities.js"),
      ]);

      assert.equal(capMod.__probeToken, "abs-path-ok");
      assert.equal(typeof eventsClientMod.createRemoteEventStream, "function");

      // 带 getter 的 Mock 对象零序列化透传：切换 activeErrorText 实时反映在被导入模块中
      const ac1 = new AbortController();
      ac1.abort();
      await assert.rejects(
        () => schedulerMod.runScheduledRequest({ priority: schedulerMod.REQUEST_PRIORITY.P0, signal: ac1.signal, run: async () => "never" }),
        err => err.name === "AbortError" && err.message === "alpha-abort",
      );

      activeErrorText = "beta-abort";
      const ac2 = new AbortController();
      ac2.abort();
      await assert.rejects(
        () => schedulerMod.runScheduledRequest({ priority: schedulerMod.REQUEST_PRIORITY.P0, signal: ac2.signal, run: async () => "never" }),
        err => err.name === "AbortError" && err.message === "beta-abort",
      );
    },
  );

  // 完整恢复基线：同 loader 跨模块共享 protocol/sidebar/deletion-state.ts 与 protocol/api.ts 删除锁定状态、
  // api() 409/403 notSubmitted 拦截、动态 getter 切换设备视角与 sessionStorage 持久化校验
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
      // 同样验证四种键名写法：无前缀相对路径、./ 前缀、/ 根前缀、绝对路径
      "core/state": { session: fakeSession },
      "./core/pane-registry": {
        readMainSessionState: () => {
          readMainCalls.push(activeDeviceId);
          return { selectedId: "thread-101" };
        },
      },
      "/core/actions": { requireAuthentication() {} },
      [resolve(PROTOCOL_ROOT, "session/capabilities")]: {
        threadActionReadOnly: (_action, threadId) => threadId === "thread-readonly",
      },
      "session/connection-state": {
        currentChannelMeasurements: () => ({}),
        markMessageChannelUnavailable() {},
      },
      [resolve(ASSET_ROOT, "channels.js")]: {
        WORKSPACE_READ_ENDPOINT_BY_PATH: new Map(),
        activateRemoteChannels() {},
        measurementsExcludingOrigin: (_origin, base = []) => base,
        raceRemoteRead: async () => ({ status: 200, ok: true }),
        readJsonOverWsOrFallback: async () => ({ handled: false, value: undefined }),
        requestReadOverWs: async () => null,
        requestRemote: async () => ({ status: 200, ok: true }),
        validateRemoteReceipt: () => true,
      },
      [resolve(ASSET_ROOT, "diagnostics.js")]: { receiveDiagnosticRequest() {} },
      [resolve(ASSET_ROOT, "core/request-scheduler.js")]: {
        bumpReadMutationEpoch() {},
        classifyApiPriority: () => 0,
        getReadMutationEpoch: () => 0,
        promoteScheduledSignal() {},
        REQUEST_PRIORITY: { foreground: 0 },
        runScheduledRequest: fn => fn(),
      },
    },
    async loader => {
      const deletionMod = await loader.importModule("sidebar/deletion-state.ts");
      const apiMod = await loader.importModule("api.ts");

      // 带 getter 的 session 对象零序列化透传：切换 activeDeviceId 实时反映
      const keyAlpha = deletionMod.threadDeletionKey("thread-101");
      assert.equal(keyAlpha, JSON.stringify(["dev-alpha", "thread-101"]));

      deletionMod.setThreadDeletion(keyAlpha, { id: "rcpt-1", deviceId: "dev-alpha", threadId: "thread-101", state: "pending" });
      assert.equal(deletionMod.threadDeletionLocked(), true, "未传参时应通过 Mock 的 readMainSessionState 锁定 selectedId");
      assert.ok(readMainCalls.length >= 1);

      // 同一 loader 实例内的 protocol/api.ts 与 deletion-state.ts 共享该实例的模块状态，拦截删除中会话写操作
      await assert.rejects(
        () => apiMod.api("/api/action/sendMessage", { threadId: "thread-101" }),
        err => err.code === 409 && err.notSubmitted === true,
      );

      // Mock 的 capabilities.threadActionReadOnly 生效，拦截只读会话写操作
      await assert.rejects(
        () => apiMod.api("/api/action/sendMessage", { threadId: "thread-readonly" }),
        err => err.code === 403 && err.notSubmitted === true,
      );

      // 动态 getter 切换后，新设备视角下 thread-101 不受 dev-alpha 删除记录影响
      activeDeviceId = "dev-beta";
      assert.equal(deletionMod.threadDeletionLocked("thread-101"), false);
      assert.ok(fakeStorage.getItem(deletionMod.threadDeletionStorageKey)?.includes("thread-101"));
    },
    { assetRoot: PROTOCOL_ROOT, globals: { sessionStorage: fakeStorage } },
  );
});

test("harness-esm-loader：两次独立 loader 实例之间模块级状态完全隔离，支持函数与 default 导出 Mock", async () => {
  const mkMocks = () => ({
    "channels.js": {
      abortError: () => Object.assign(new Error("aborted"), { name: "AbortError" }),
    },
    "platform.js": {
      getAndroidAppInfo: async () => ({}),
      isAndroidContainer: () => false,
    },
    // 验证纯函数 default 导出及自定义具名属性透传
    "__virtual__/fn-mock.js": Object.assign(
      function customDefault(x) {
        return x * 2;
      },
      { factor: 2 },
    ),
    "__virtual__/explicit-default.js": { default: "explicit-default-value", helper: () => "ok" },
  });

  const loaderA = createHarnessModuleLoader({ mocks: mkMocks() });
  const loaderB = createHarnessModuleLoader({ mocks: mkMocks() });
  try {
    const [schedA, schedB, diagA, diagB, fnMod, defMod] = await Promise.all([
      loaderA.importModule("core/request-scheduler.js"),
      loaderB.importModule("core/request-scheduler.js"),
      loaderA.importModule("diagnostics.js"),
      loaderB.importModule("diagnostics.js"),
      loaderA.importModule("__virtual__/fn-mock.js"),
      loaderA.importModule("__virtual__/explicit-default.js"),
    ]);

    assert.equal(fnMod.default(21), 42, "函数作为 Mock 值时应直接透传为 default 导出");
    assert.equal(fnMod.factor, 2, "函数附加具名属性也应一并导出");
    assert.equal(defMod.default, "explicit-default-value");
    assert.equal(defMod.helper(), "ok");

    // 1) core/request-scheduler.js 模块级 readMutationEpoch 在 loaderA / loaderB 间完全隔离
    assert.equal(schedA.getReadMutationEpoch(), 0);
    assert.equal(schedB.getReadMutationEpoch(), 0);
    schedA.bumpReadMutationEpoch();
    schedA.bumpReadMutationEpoch();
    assert.equal(schedA.getReadMutationEpoch(), 2);
    assert.equal(schedB.getReadMutationEpoch(), 0, "loaderB 不得受到 loaderA 模块级 epoch 变更污染");

    // 2) diagnostics.js 模块级事件缓存亦完全隔离
    diagA.recordDiagnostic("loader.a.event", { status: 200 });
    assert.notEqual(diagA, diagB, "两次独立 loader 导入的同一模块必须拥有独立模块实例");
  } finally {
    loaderA.dispose();
    loaderB.dispose();
  }

  // 3) 迁移后的 protocol/core/actions.ts 内部 implementations Map 在独立 loader 间同样完全隔离
  const protoLoaderA = createHarnessModuleLoader({ assetRoot: PROTOCOL_ROOT });
  const protoLoaderB = createHarnessModuleLoader({ assetRoot: PROTOCOL_ROOT });
  try {
    const [actionsA, actionsB] = await Promise.all([protoLoaderA.importModule("core/actions.ts"), protoLoaderB.importModule("core/actions.ts")]);
    actionsA.registerActions({ shell: () => "from-A" });
    assert.equal(actionsA.shell(), "from-A");
    assert.throws(() => actionsB.shell(), /上层动作尚未注册：shell/, "loaderB 不得看到 loaderA 注册的动作");
  } finally {
    protoLoaderA.dispose();
    protoLoaderB.dispose();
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
        { globals: { [existingKey]: "overridden-val", [transientKey]: "injected-val" } },
      ),
      /intentional-failure/,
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
  assert.equal(sheet.findRules(sel => sel.includes(":has(")).length, 1);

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
      </head></html>`,
    );
    writeFileSync(
      join(dir, "styles/tokens.css"),
      `@import "./shared-base.css" layer(base);
       :root { --split-color: #111111; }`,
    );
    writeFileSync(
      join(dir, "styles/shared-base.css"),
      `@import "./cycle-a.css";
       .split-box { padding: 4px; color: var(--split-color); }`,
    );
    writeFileSync(
      join(dir, "styles/cycle-a.css"),
      `@import url("./shared-base.css");
       .cycle-ok { display: block; }`,
    );
    writeFileSync(
      join(dir, "styles/components.css"),
      `@layer components {
         .split-box { padding: 12px; border-radius: 8px; }
       }`,
    );

    const sheet = loadHarnessCss(dir);
    assert.deepEqual(sheet.files, ["styles/tokens.css", "styles/shared-base.css", "styles/cycle-a.css", "styles/components.css"]);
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

test("harness-css-helper：真实解析 assets/harness 入口样式表零畸形且可精准查询真实规则", () => {
  const sheet = loadHarnessCss(ASSET_ROOT);
  assert.ok(sheet.files.includes("style.css"));
  assert.ok(sheet.files.includes("styles/tokens.css"));
  assert.ok(sheet.files.includes("styles/boot.css"));
  assert.ok(sheet.files.includes("app/workspace-islands.css"));
  // 当前样式架构由 style.css（tokens + boot）与 Tailwind v4 产出的 app/workspace-islands.css 组成（约 1515 条规则）
  assert.ok(sheet.allRules.length > 1400, `真实入口样式表规则数应大于 1400，实得 ${sheet.allRules.length}`);

  const rootTokens = sheet.getCustomProperties(":root", { media: null });
  assert.ok(rootTokens.size > 100, `应解析出大量 :root tokens，实得 ${rootTokens.size}`);
  assert.ok(rootTokens.has("--bg") && rootTokens.has("--file-mention-text"));

  const fileMentionProp = sheet.getProperties("--file-mention-text");
  assert.equal(fileMentionProp.length, 1, "应解析出 @property --file-mention-text");
  assert.equal(fileMentionProp[0].declarations.get("syntax"), '"<color>"');
  assert.equal(fileMentionProp[0].declarations.get("inherits"), "true");
  assert.ok(fileMentionProp[0].declarations.get("initial-value"));

  // 恢复基线 > 10 门槛：覆盖 style.css 与 workspace-islands.css 全部减动效规则
  const reducedRules = sheet.findRules(null, { media: "prefers-reduced-motion: reduce" });
  assert.ok(reducedRules.length > 10, `应解析出 @media (prefers-reduced-motion: reduce) 规则，实得 ${reducedRules.length}`);

  // 移动端 760px 断点规则：同时覆盖传统 max-width: 760px 与 Tailwind v4 range 写法（width<=760px / not all and (width>=760px)）
  const legacyMobileRules = sheet.findRules(null, { media: "max-width: 760px" });
  const tailwindMobileRules = sheet.allRules.filter(rule => (rule.media || []).some(m => /760px/.test(m)));
  assert.ok(legacyMobileRules.length >= 1, `应解析出 tokens.css max-width: 760px 规则，实得 ${legacyMobileRules.length}`);
  assert.ok(tailwindMobileRules.length >= 40, `应解析出全部 760px 移动端断点规则，实得 ${tailwindMobileRules.length}`);

  const keyframes = sheet.getKeyframes();
  assert.ok(keyframes.length >= 7, `应解析出核心 @keyframes 动画，实得 ${keyframes.length}`);
  const keyframeNames = new Set(keyframes.map(item => item.name));
  for (const requiredKf of ["elves-spinner-orbit", "elves-shimmer", "elves-scanbar"]) {
    assert.ok(keyframeNames.has(requiredKf), `真实样式表必须保留核心动画 @keyframes ${requiredKf}`);
  }

  // 规则顺序号、同名属性回退链、@harness-shared-ui 多区块解析与去注释文本校验
  const shared = sheet.listSharedUiBlocks();
  assert.deepEqual(shared.errors, [], "真实样式表的 @harness-shared-ui 标记必须成对闭合");
  const syntheticSharedSheet = parseCss(`
    /* @harness-shared-ui:start notice */
    #notice { opacity: 0; }
    /* @harness-shared-ui:end notice */
    /* @harness-shared-ui:start button */
    .ui-button { display: inline-flex; }
    /* @harness-shared-ui:end button */
    /* @harness-shared-ui:start dialog */
    .ui-dialog { border-radius: 14px; }
    /* @harness-shared-ui:end dialog */
    /* @harness-shared-ui:start menu */
    .ui-menu { min-width: 180px; }
    /* @harness-shared-ui:end menu */
    /* @harness-shared-ui:start select */
    .ui-select { height: 32px; }
    /* @harness-shared-ui:end select */
    /* @harness-shared-ui:start tooltip */
    .ui-tooltip { z-index: 300; }
    /* @harness-shared-ui:end tooltip */
  `);
  const syntheticShared = syntheticSharedSheet.listSharedUiBlocks();
  assert.deepEqual(syntheticShared.errors, []);
  assert.ok(syntheticShared.blocks.length >= 6, `应解析出全部 6 个 @harness-shared-ui 区块，实得 ${syntheticShared.blocks.length}`);
  const noticeBlock = syntheticSharedSheet.getSharedUiBlock("notice");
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
  for (const retiredRelPath of ["scripts/harness-source.mjs", "scripts/harness-ui-state/shared-core.mjs", "scripts/harness-ui-state/shared-harnesses.mjs"]) {
    assert.equal(existsSync(resolve(REPO_ROOT, retiredRelPath)), false, `已退役的遗留 VM 切片文件 ${retiredRelPath} 不得重新出现在磁盘`);
  }
});

test("harness-test-hygiene：拦截新增 harness-source.mjs / vm.runInContext / vm.createContext 与直接读取 style.css，放行合法夹具与渐进清零", () => {
  // 1) 内存级验证：未登记文件新增 VM/harness-source 债务或 style.css 源码读取必须明确报错
  const violations = checkTestHygieneEntries([
    [
      "scripts/new-bad-vm.test.mjs",
      `
      import { loadHarnessAppSource } from "./harness-source.mjs";
      const ctx = vm.createContext({});
      rawVm.runInContext("1 + 1", ctx);
    `,
    ],
    [
      "scripts/new-bad-css.test.mjs",
      `
      const css = await readFile(new URL("../assets/harness/style.css", import.meta.url), "utf8");
      const css2 = fs.readFileSync(path.join(root, "assets/harness/style.css"), "utf8");
    `,
    ],
    ["scripts/harness-source.mjs", 'vm.runInContext("1 + 1", ctx);'],
    // 合法文件：浏览器夹具 <link rel="stylesheet" href="/style.css">、DOM style.cssText、纯注释提及不得误报
    [
      "scripts/new-clean-browser.test.mjs",
      `
      // 注释说明：禁止再使用 harness-source.mjs、vm.runInContext() 或 readFile("style.css")
      /* 块注释：vm.createContext() 与 readFileSync("assets/harness/style.css") */
      const html = '<link rel="stylesheet" href="/style.css">';
      el.style.cssText = "display:flex";
      const sampleLabel = "文件 scripts/harness-source.mjs（变更 M）";
      const regex = /\\/\\*[\\s\\S]*?\\*\\//g;
    `,
    ],
  ]);

  assert.equal(violations.length, 3, `应精确报告 3 个违规文件，实得：${violations.join(" | ")}`);
  assert.match(violations[0], /scripts\/new-bad-vm\.test\.mjs.*harness-esm-loader\.mjs/);
  assert.match(violations[1], /scripts\/new-bad-css\.test\.mjs.*harness-css-helper\.mjs/);
  assert.match(violations[2], /scripts\/harness-source\.mjs.*harness-esm-loader\.mjs/);

  // 2) 棘轮规则验证：登记文件低于上限通过，超过上限拦截
  const ratchetCheckPass = checkTestHygieneEntries([["scripts/legacy.test.mjs", `vm.runInContext("a", ctx);`]], {
    vmCeilings: { "scripts/legacy.test.mjs": 2 },
    cssReadCeilings: {},
  });
  assert.deepEqual(ratchetCheckPass, [], "债务计数低于基线上限时应允许渐进清零通过");

  const ratchetCheckFail = checkTestHygieneEntries(
    [["scripts/legacy.test.mjs", `vm.createContext({}); vm.runInContext("a", ctx); vm.runInContext("b", ctx);`]],
    { vmCeilings: { "scripts/legacy.test.mjs": 2 }, cssReadCeilings: {} },
  );
  assert.equal(ratchetCheckFail.length, 1);
  assert.match(ratchetCheckFail[0], /超过棘轮上限（当前 3 > 上限 2）/);

  // 3) 真实临时目录验证 checkTestHygiene(tempRoot)
  const tempRoot = mkdtempSync(join(tmpdir(), "elves-hygiene-"));
  try {
    mkdirSync(join(tempRoot, "scripts/sub"), { recursive: true });
    writeFileSync(
      join(tempRoot, "scripts/sub/regression.test.mjs"),
      `import vm from "node:vm";\nconst p = path.join(root, "assets/harness/style.css");\nvm.createContext({});\n`,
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

test("harness-test-hygiene：拦截直接读取分层样式表，放行浏览器样式链接", () => {
  const violations = checkTestHygieneEntries([
    [
      "scripts/bad-layered-css-read.test.mjs",
      `
      const featuresCss = await readFile(new URL("../assets/harness/styles/features.css", import.meta.url), "utf8");
      const layoutCss = fs.readFileSync(path.join(root, "assets/harness/styles/layout.css"), "utf8");
      const tokenPath = path.resolve(root, "assets/harness/styles/tokens.css");
    `,
    ],
    // 合法夹具：HTML <link rel="stylesheet" href="/styles/features.css">、DOM .style.cssText、纯注释提及必须放行
    [
      "scripts/clean-layered-browser.test.mjs",
      `
      // 注释说明：禁止直接 readFile("assets/harness/styles/features.css")
      /* 块注释：readFileSync(path.join(root, "assets/harness/styles/layout.css")) */
      const html = '<link rel="stylesheet" href="/styles/features.css"><link href="/styles/tokens.css" rel="stylesheet">';
      el.style.cssText = "display:block";
    `,
    ],
  ]);

  assert.equal(violations.length, 1, `应仅拦截 bad-layered-css-read.test.mjs，实得：${violations.join(" | ")}`);
  assert.match(violations[0], /scripts\/bad-layered-css-read\.test\.mjs.*检测到 3 处.*harness-css-helper\.mjs/);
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

  const multiErrors = checkTestHygieneEntries([["scripts/bypass-multi-arg.test.mjs", multiArgSource]]);
  assert.equal(multiErrors.length, 1);
  assert.match(multiErrors[0], /检测到 4 处.*harness-css-helper\.mjs/);

  // 2) 共享样式和其他分层样式适用同一规则。
  const sharedErrors = checkTestHygieneEntries([
    [
      "scripts/conversation-pane-dom.test.mjs",
      `
      const s1 = await readFile(path.join(repoRoot, "assets", "harness", "styles", "shared-ui.css"), "utf8");
      const s2 = await readFile(resolve(repoRoot, "assets/harness/styles", "shared-ui.css"), "utf8");
    `,
    ],
  ]);
  assert.equal(sharedErrors.length, 1);
  assert.match(sharedErrors[0], /检测到 2 处.*harness-css-helper\.mjs/);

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

test("harness-test-hygiene（TS AST）：免疫正则字面量引号/反引号失明、排除非路径 resolve/join 误报且不吞嵌套 readFile", t => {
  // 1) 单引号/双引号/反引号正则字面量后紧跟 readFile 必须精准检出 1（修复手写扫描器末尾失明根因）
  const afterSingleQuoteRegex = ["const re1 = /closeOthers:\\s*'<path /;", 'const css = await readFile("assets/harness/styles/features.css", "utf8");'].join(
    "\n",
  );
  assert.equal(
    countTestHygieneDebt(afterSingleQuoteRegex).directStyleCssReadCount,
    1,
    "单引号正则字面量 /closeOthers:\\s*'<path / 之后的 readFile 必须精准检出 1",
  );

  const afterMultiQuoteAndBacktickRegex = [
    "const re1 = /closeOthers:\\s*'<path /;",
    "const re2 = /[\\s\"'=<>`]/;",
    'const css = await readFile("assets/harness/styles/features.css", "utf8");',
  ].join("\n");
  assert.equal(
    countTestHygieneDebt(afterMultiQuoteAndBacktickRegex).directStyleCssReadCount,
    1,
    "含单引号/双引号/反引号正则字面量（/closeOthers:\\s*'<path /、/[\\s\"'=<>`]/）后的 readFile 必须精准检出 1",
  );

  // 2) 单引号正则后紧跟普通字符串提及 readFile 必须为 0（不反相误报）
  const stringAfterSingleQuoteRegex = ["const re = /closeOthers:\\s*'<path /;", "const hint = 'do not call readFile(\"assets/harness/style.css\") here';"].join(
    "\n",
  );
  assert.equal(countTestHygieneDebt(stringAfterSingleQuoteRegex).directStyleCssReadCount, 0, "单引号正则后的普通字符串字面量不得反相误报");

  // 3) 参数内伴随含引号正则字面量的调用必须精准检出 1
  const regexInsideReadFileArgs = ['const css = await readFile(p.replace(/["\']/g, ""), "assets/harness/style.css");'].join("\n");
  assert.equal(
    countTestHygieneDebt(regexInsideReadFileArgs).directStyleCssReadCount,
    1,
    '参数内含正则 await readFile(p.replace(/["\']/g, ""), "assets/harness/style.css") 必须精准检出 1',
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
    "Promise.resolve / deferredLists[1].resolve / deferred.resolve / arr.join / 裸对象或数组 resolve 不得误报",
  );
  assert.deepEqual(checkTestHygieneEntries([["scripts/clean-non-path-resolve.test.mjs", nonPathResolveAndJoin]]), []);

  // 5) 非路径外层调用包裹多个嵌套 readFile 时必须正常递归并精准计为 2（绝不吞掉子节点）
  const nestedReadFilesInPromiseResolve = [
    "const [a, b] = await Promise.resolve([",
    '  readFile("assets/harness/style.css", "utf8"),',
    '  readFile("assets/harness/styles/tokens.css", "utf8"),',
    "]);",
  ].join("\n");
  assert.equal(countTestHygieneDebt(nestedReadFilesInPromiseResolve).directStyleCssReadCount, 2, "Promise.resolve([...]) 内嵌两个 readFile 必须精准计为 2");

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
    "7 处不同路径模块接收者/读取调用/模板与拼接形式应精准计 7 处（外层 readFile 包裹 path.posix.join 不重复计数）",
  );

  // 7) 环境中缺少 TypeScript 时必须明确抛错，严禁静默返回 0 放行
  const missingPkg = missingTypeScriptPackage(t);
  assert.throws(
    () => countTestHygieneDebt("const ok = 1;", { tsPackageJson: missingPkg }),
    /未找到 TypeScript/,
    "缺少 TypeScript 时 countTestHygieneDebt 必须显式抛错",
  );
  assert.throws(
    () => checkTestHygieneEntries([], { tsPackageJson: missingPkg }),
    /未找到 TypeScript/,
    "缺少 TypeScript 时 checkTestHygieneEntries 必须显式抛错",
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
  const badSheet = parseCss(
    `
    @layer { .anon { color: red; } }
    @layer feature { .typo { color: blue; } }
    .unlayered { color: green; }
  `,
    { source: "bad.css" },
  );
  const ruleErrors = validateLayeredCssRules(badSheet.allRules, EXPECTED_STYLE_LAYERS);
  assert.equal(ruleErrors.length, 2, `应同时报告未分层规则与匿名/未知层名规则，实得：${ruleErrors.join(" | ")}`);
  assert.match(ruleErrors[0], /未分层/);
  assert.match(ruleErrors[1], /匿名 @layer \{\}|未知顶层层名/);
  assert.match(ruleErrors[1], /\.anon/);
  assert.match(ruleErrors[1], /\.typo/);

  // 正向：真实全量样式表 + 合法嵌套子层均通过
  const goodSubLayerSheet = parseCss(
    `
    @layer features { @layer sub { .ok { color: green; } } }
    @layer features.sub { .ok2 { color: green; } }
  `,
    { source: "good.css" },
  );
  assert.deepEqual(validateLayeredCssRules(goodSubLayerSheet.allRules), []);
  // 1) 手写入口 style.css（含递归 @import 的 styles/tokens.css 与 styles/boot.css）严格满足 7 层白名单零违规
  assert.deepEqual(validateLayeredCssRules(loadHarnessCss(resolve(ASSET_ROOT, "style.css")).allRules), []);
  // 2) 全量入口样式表（含 Tailwind v4 产物 app/workspace-islands.css）：
  //    app/workspace-islands.css 内所有带 @layer 声明的规则均须属于 Tailwind v4 合法顶层白名单，不得存在匿名空层名或未知拼写错误层名
  const fullHarnessSheet = loadHarnessCss(ASSET_ROOT);
  const islandLayeredRules = fullHarnessSheet.allRules.filter(rule => rule.source === "app/workspace-islands.css" && rule.layer.length > 0);
  assert.ok(islandLayeredRules.length > 500, `app/workspace-islands.css 应包含 Tailwind v4 分层规则，实得 ${islandLayeredRules.length}`);
  const tailwindAllowedLayers = ["reset", "properties", "tokens", "theme", "base", "components", "features", "utilities", "overrides"];
  assert.deepEqual(validateLayeredCssRules(islandLayeredRules, tailwindAllowedLayers), []);
});

// ---------------------------------------------------------------------------
// 4. Node 22 myersDiff 防 48 GiB 堆外 OOM 安全守卫与单进程泄漏防线回归测试
// ---------------------------------------------------------------------------

function buildCyclicMockDomTree(turnCount = 250) {
  const doc = { createElement: () => null, body: null, documentElement: null };
  const root = {
    nodeType: 1,
    tagName: "DIV",
    id: "messages",
    className: "messages",
    parentNode: null,
    parentElement: null,
    ownerDocument: doc,
    children: [],
    childNodes: [],
    dataset: {},
  };
  doc.body = root;
  for (let i = 0; i < turnCount; i++) {
    const turn = {
      nodeType: 1,
      tagName: "DIV",
      className: "turn user",
      parentNode: root,
      parentElement: root,
      ownerDocument: doc,
      children: [],
      childNodes: [],
      dataset: { turnId: `t-${i}` },
      listeners: new Map([["click", () => root]]),
    };
    for (let j = 0; j < 4; j++) {
      const child = {
        nodeType: 1,
        tagName: "SPAN",
        className: "msg-part",
        parentNode: turn,
        parentElement: turn,
        ownerDocument: doc,
        children: [],
        childNodes: [],
        dataset: { key: `k-${i}-${j}` },
      };
      turn.children.push(child);
      turn.childNodes.push(child);
    }
    root.children.push(turn);
    root.childNodes.push(turn);
  }
  return { doc, root };
}

test("harness-test-safety：250 轮循环模拟 DOM 与 50k 行文本断言失败瞬间返回且不触发 myersDiff 堆外 OOM", () => {
  const { root } = buildCyclicMockDomTree(250);
  const firstTurn = root.children[0];
  assert.equal(isMockDomLike(firstTurn), true);
  assert.equal(exceedsAssertDiffBudget(firstTurn), true);
  assert.equal(exceedsAssertDiffBudget({ ok: true, count: 3, list: [1, 2, 3] }), false);

  const rssBefore = process.memoryUsage().rss;
  const t0 = performance.now();

  let errEqual = null;
  try {
    assert.equal(firstTurn, null, "旧轮次应已卸载");
  } catch (err) {
    errEqual = err;
  }
  assert.ok(errEqual instanceof assert.AssertionError);
  assert.match(errEqual.message, /旧轮次应已卸载/);
  assert.match(errEqual.message, /MockDOM <div\.turn\.user data-turn-id="t-0" children=4>/);

  let errDeep = null;
  try {
    assert.deepEqual({ node: firstTurn }, { node: null });
  } catch (err) {
    errDeep = err;
  }
  assert.ok(errDeep instanceof assert.AssertionError);
  assert.match(errDeep.message, /MockDOM <div\.turn\.user data-turn-id="t-0" children=4>/);

  if (typeof assert.partialDeepStrictEqual === "function") {
    assert.partialDeepStrictEqual({ node: firstTurn, ok: true }, { ok: true });
    let errPartial = null;
    try {
      assert.partialDeepStrictEqual({ node: firstTurn, ok: false }, { ok: true });
    } catch (err) {
      errPartial = err;
    }
    assert.ok(errPartial instanceof assert.AssertionError);
  }

  // 同类不同引用的两个模拟 DOM 节点对比必须带引用区分标记，避免 diff 上下两行完全一样。
  const sameA = { tagName: "DIV", className: "turn", parentNode: root, children: [] };
  const sameB = { tagName: "DIV", className: "turn", parentNode: root, children: [] };
  let errSameShape = null;
  try {
    assert.equal(sameA, sameB);
  } catch (err) {
    errSameShape = err;
  }
  assert.ok(errSameShape instanceof assert.AssertionError);
  assert.match(errSameShape.message, /actual ref #1/);
  assert.match(errSameShape.message, /expected ref #2/);

  // 两个 50,000 行无公共行超长文本与循环普通对象同样必须瞬间截断报错。
  const bigA = Array.from({ length: 50000 }, (_, i) => `a-${i}`).join("\n");
  const bigB = Array.from({ length: 50000 }, (_, i) => `b-${i}`).join("\n");
  let errBigStr = null;
  try {
    assert.equal(bigA, bigB);
  } catch (err) {
    errBigStr = err;
  }
  assert.ok(errBigStr instanceof assert.AssertionError);
  assert.match(errBigStr.message, /truncated:/);

  const cyclicPlain = { name: "loop" };
  cyclicPlain.self = cyclicPlain;
  let errCyclic = null;
  try {
    assert.deepEqual(cyclicPlain, { name: "other" });
  } catch (err) {
    errCyclic = err;
  }
  assert.ok(errCyclic instanceof assert.AssertionError);
  assert.match(errCyclic.message, /\[Circular\]/);

  const elapsedMs = performance.now() - t0;
  const rssDeltaMiB = (process.memoryUsage().rss - rssBefore) / 1024 / 1024;
  assert.ok(elapsedMs < 500, `全套高危断言失败应在 500ms 内完成，实际 ${elapsedMs.toFixed(1)}ms`);
  assert.ok(rssDeltaMiB < 64, `RSS 增量不得暴涨，实际 ${rssDeltaMiB.toFixed(1)} MiB`);

  // 普通小对象失败继续透传 Node 原生 diff，不丢失字段细节。
  let errNormal = null;
  try {
    assert.deepEqual({ a: 1, nested: [2, 3] }, { a: 1, nested: [2, 4] });
  } catch (err) {
    errNormal = err;
  }
  assert.ok(errNormal instanceof assert.AssertionError);
  assert.match(errNormal.message, /\+\s+3/);
  assert.match(errNormal.message, /-\s+4/);
  assert.equal(summarizeSafeAssertValue(null), null);
});

test("harness-test-safety：makeMockDomLinksNonEnumerable 阻止 customInspect:false 沿父链回溯整树", () => {
  const parent = makeMockDomLinksNonEnumerable({
    tagName: "DIV",
    className: "messages",
    parentNode: null,
    parentElement: null,
    children: [],
  });
  for (let i = 0; i < 200; i++) {
    const child = makeMockDomLinksNonEnumerable({
      tagName: "DIV",
      dataset: { turnId: `t-${i}` },
      parentNode: parent,
      parentElement: parent,
      children: [],
    });
    parent.children.push(child);
  }
  const inspected = inspect(parent.children[0], { customInspect: false, depth: 1000, compact: false });
  assert.equal(inspected.includes("t-199"), false, "非枚举反向链不应回溯展开兄弟节点与整棵树");
  assert.equal(parent.children[0].parentNode, parent, "运行时 parentNode 语义必须完整保留");
});

test("harness-test-hygiene：全 AST 门禁拦截静态/动态/require/getBuiltinModule/伪路径/辅助模块漏接守卫，且不因白名单豁免", () => {
  const errors = checkTestHygieneEntries([
    [
      "scripts/unsafe-new.test.mjs",
      `
      import test from "node:test";
      import assert from "node:assert/strict";
      test("boom", () => { assert.equal(1, 1); });
    `,
    ],
    [
      "scripts/unsafe-dynamic.mjs",
      `
      export async function run() {
        const a = await import("node:assert/strict");
        a.equal(1, 1);
      }
    `,
    ],
    [
      "scripts/unsafe-require.mjs",
      `
      import { createRequire } from "node:module";
      const req = createRequire(import.meta.url);
      const a = req("node:assert");
      export { a };
    `,
    ],
    [
      "scripts/unsafe-builtin.mjs",
      `
      const a = process.getBuiltinModule("node:assert/strict");
      export { a };
    `,
    ],
    [
      "scripts/unsafe-fake-guard.test.mjs",
      `
      import assert from "node:assert/strict";
      import "./fake/harness-test-safety.mjs";
      export { assert };
    `,
    ],
    [
      "scripts/harness-test-infra.test.mjs",
      `
      import assert from "node:assert/strict";
      export { assert };
    `,
    ],
    [
      "scripts/safe-direct.test.mjs",
      `
      import test from "node:test";
      import assert from "node:assert/strict";
      import "./harness-test-safety.mjs?v=1";
      test("ok", () => { assert.equal(1, 1); });
    `,
    ],
    [
      "scripts/harness-ui-state/99-safe-via-loader.case.mjs",
      `
      import test from "node:test";
      import assert from "node:assert/strict";
      import { withHarnessMocks } from "../harness-esm-loader.mjs";
      test("ok", () => { assert.ok(withHarnessMocks); });
    `,
    ],
  ]);
  assert.equal(errors.length, 6, `应精确拦截 6 个违规文件，实得：${errors.join(" | ")}`);
  assert.ok(errors.some(e => e.includes("scripts/unsafe-new.test.mjs")));
  assert.ok(errors.some(e => e.includes("scripts/unsafe-dynamic.mjs")));
  assert.ok(errors.some(e => e.includes("scripts/unsafe-require.mjs")));
  assert.ok(errors.some(e => e.includes("scripts/unsafe-builtin.mjs")));
  assert.ok(errors.some(e => e.includes("scripts/unsafe-fake-guard.test.mjs")));
  assert.ok(errors.some(e => e.includes("scripts/harness-test-infra.test.mjs")));
});

test("harness-esm-loader：单例路由、非 LIFO 并发 globals 栈恢复、释放墓碑防逃逸与 ?retry= 保留", async () => {
  const reg = globalThis[Symbol.for("elves.harness.esmLoader.registry")];
  const cfg = globalThis[Symbol.for("elves.harness.esmLoader.configs")];
  const regBefore = reg instanceof Map ? reg.size : 0;
  const cfgBefore = cfg instanceof Map ? cfg.size : 0;

  // 1) 非 LIFO 三层并发 globals 栈恢复
  const key = "__elves_non_lifo_test_global__";
  delete globalThis[key];
  const loaderA = createHarnessModuleLoader({ globals: { [key]: "A" }, mocks: { "core/state.js": { sample: 1 } } });
  const loaderB = createHarnessModuleLoader({ globals: { [key]: "B" } });
  const loaderC = createHarnessModuleLoader({ globals: { [key]: "C" } });
  assert.equal(globalThis[key], "C");
  loaderA.dispose(); // 非栈顶释放不得破坏当前栈顶 C
  assert.equal(globalThis[key], "C");
  loaderC.dispose(); // 栈顶释放自动回退到 B
  assert.equal(globalThis[key], "B");
  loaderB.dispose(); // 最后一层释放彻底删除临时 global
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, key), false);
  assert.equal(globalThis[Symbol.for("elves.harness.esmLoader.registry")].size, regBefore);
  assert.equal(globalThis[Symbol.for("elves.harness.esmLoader.configs")].size, cfgBefore);

  // 2) 释放墓碑阻止延迟动态 import 逃逸，同时保留 ?retry= 查询串
  const tmpDir = mkdtempSync(join(tmpdir(), "elves-loader-tombstone-"));
  try {
    writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      join(tmpDir, "counter.js"),
      "let n = 0; globalThis.__elvesRetryLoads = (globalThis.__elvesRetryLoads || 0) + 1; export const id = globalThis.__elvesRetryLoads;\n",
    );
    writeFileSync(join(tmpDir, "host.js"), "export function loadLater(q = '') { return import('./counter.js' + q); }\n");
    globalThis.__elvesRetryLoads = 0;
    const loader = createHarnessModuleLoader({ assetRoot: tmpDir });
    const host = await loader.importModule("host.js");
    const first = await host.loadLater("?retry=1");
    const second = await host.loadLater("?retry=2");
    assert.notEqual(first.id, second.id, "?retry=1 与 ?retry=2 查询参数必须保留以击穿缓存");
    loader.dispose();
    await assert.rejects(() => host.loadLater("?retry=3"), /已释放，禁止继续解析或加载模块/);
  } finally {
    delete globalThis.__elvesRetryLoads;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("phase4-shell-sidebar.test.mjs：兼容 --test-name-pattern 单条定向筛选执行", async () => {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const { stdout } = await execFileHidden(
    process.execPath,
    [
      "--test",
      "--test-name-pattern=桌面未读角标汇总、5s 已读刷新抑制与 OPT-017 对称未读/已读保护",
      resolve(REPO_ROOT, "scripts/phase4-shell-sidebar.test.mjs"),
    ],
    { cwd: REPO_ROOT, env: childEnv, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.match(stdout, /# tests 1\b/, `应精确命中 1 条筛选用例，实际输出：\n${stdout.slice(-1000)}`);
  assert.match(stdout, /# pass 1\b/);
  assert.match(stdout, /# fail 0\b/);
});

test("harness-test-safety：全量封口 AssertionError / Assert 类 / match / ifError / throws / rejects 与语义保真", async () => {
  const assertLoose = (await import("node:assert")).default;
  const { root } = buildCyclicMockDomTree(250);
  const firstTurn = root.children[0];
  const bigStr = Array.from({ length: 50000 }, (_, i) => `row-${i}`).join("\n");

  const t0 = performance.now();
  // 1) 直接 new assert.AssertionError 与 new assert.Assert()
  const directErr = new assert.AssertionError({ actual: firstTurn, expected: null, operator: "strictEqual" });
  assert.ok(directErr instanceof assert.AssertionError);
  assert.match(directErr.message, /MockDOM <div\.turn\.user/);

  const customAssert = new assert.Assert();
  let customErr = null;
  try {
    customAssert.equal(firstTurn, null);
  } catch (e) {
    customErr = e;
  }
  assert.ok(customErr instanceof assert.AssertionError);
  assert.match(customErr.message, /MockDOM/);

  // 2) 内建容器挂载循环 DOM 属性与跨字符串总行数预算检测
  const arrWithDom = [1, 2];
  arrWithDom.dom = firstTurn;
  assert.equal(exceedsAssertDiffBudget(arrWithDom), true);
  const dateWithDom = new Date();
  dateWithDom.dom = firstTurn;
  assert.equal(exceedsAssertDiffBudget(dateWithDom), true);
  const multiLineBomb = Object.fromEntries(Array.from({ length: 140 }, (_, i) => [`k${i}`, "\n".repeat(110)]));
  assert.equal(exceedsAssertDiffBudget(multiLineBomb), true);
  // 普通无循环业务 AST 对象不得被 isMockDomLike 误判
  assert.equal(isMockDomLike({ tagName: "div", children: [{ text: "a" }] }), false);

  // 3) makeMockDomLinksNonEnumerable 不破坏冻结对象且不遮蔽原型 getter
  const frozenObj = Object.freeze({ tagName: "DIV", children: [] });
  assert.equal(makeMockDomLinksNonEnumerable(frozenObj), frozenObj);
  const protoWithGetter = {
    get parentNode() {
      return "from-proto";
    },
  };
  const inheritedNode = Object.create(protoWithGetter);
  makeMockDomLinksNonEnumerable(inheritedNode);
  assert.equal(inheritedNode.parentNode, "from-proto");

  // 4) match / doesNotMatch / ifError
  let matchErr = null;
  try {
    assert.match(bigStr, /never-found-sentinel/);
  } catch (e) {
    matchErr = e;
  }
  assert.ok(matchErr instanceof assert.AssertionError);
  assert.match(matchErr.message, /truncated:/);

  let doesNotMatchErr = null;
  try {
    assert.doesNotMatch(bigStr, /row-0/);
  } catch (e) {
    doesNotMatchErr = e;
  }
  assert.ok(doesNotMatchErr instanceof assert.AssertionError);

  let ifErr = null;
  try {
    assert.ifError(firstTurn);
  } catch (e) {
    ifErr = e;
  }
  assert.ok(ifErr instanceof assert.AssertionError);
  assert.match(ifErr.message, /MockDOM/);

  // 5) throws / rejects / doesNotThrow / doesNotReject 全语义保真
  assert.throws(() => {
    throw new Error("a");
  }, "2-arg custom message must pass");
  await assert.rejects(Promise.reject(new Error("a")), "2-arg custom message must pass");
  // rejects 不得吞掉同步抛错
  let syncRejCaught = null;
  try {
    await assert.rejects(() => {
      throw new Error("sync-boom");
    });
  } catch (e) {
    syncRejCaught = e;
  }
  assert.equal(syncRejCaught?.message, "sync-boom");
  // 非 Error 子类 ES6 class 构造器匹配不得误调无 new
  class CustomNonError {}
  assert.throws(() => {
    throw new CustomNonError();
  }, CustomNonError);

  const domTypeErr = new TypeError("dom failure", { cause: { code: "E_CAUSE" } });
  domTypeErr.node = firstTurn;
  domTypeErr.custom = "keep";
  assert.equal(buildSafeErrorMirror(domTypeErr).custom, "keep");
  assert.throws(() => {
    throw domTypeErr;
  }, TypeError);
  assert.throws(
    () => {
      throw domTypeErr;
    },
    { custom: "keep", cause: { code: "E_CAUSE" } },
  );
  assert.throws(
    () => {
      throw domTypeErr;
    },
    err => err.node === firstTurn,
  );
  let throwsFail = null;
  try {
    assert.throws(() => {
      throw domTypeErr;
    }, RangeError);
  } catch (e) {
    throwsFail = e;
  }
  assert.ok(throwsFail instanceof assert.AssertionError);
  // doesNotThrow 过滤不匹配时必须原样重抛原始错误对象
  let rethrown = null;
  try {
    assert.doesNotThrow(() => {
      throw domTypeErr;
    }, RangeError);
  } catch (e) {
    rethrown = e;
  }
  assert.equal(rethrown, domTypeErr);

  await assert.rejects(async () => {
    throw domTypeErr;
  }, TypeError);
  let rejectsFail = null;
  try {
    await assert.rejects(async () => {
      throw domTypeErr;
    }, RangeError);
  } catch (e) {
    rejectsFail = e;
  }
  assert.ok(rejectsFail instanceof assert.AssertionError);

  // 6) loose deepEqual 与 partialDeepStrictEqual 交由 Node 原生判定且在大对象失败时保持有界报错
  const bigBuf = new Uint8Array(300);
  assertLoose.deepEqual({ a: 1, bigBuf }, { a: "1", bigBuf });
  let looseBigFail = null;
  try {
    assertLoose.deepEqual({ a: 1, bigBuf }, { a: 2, bigBuf });
  } catch (e) {
    looseBigFail = e;
  }
  assert.ok(looseBigFail instanceof assert.AssertionError);
  assert.match(looseBigFail.message, /Uint8Array\(300 bytes\) truncated/);
  if (typeof assert.partialDeepStrictEqual === "function") {
    let setDupFail = null;
    try {
      assert.partialDeepStrictEqual(new Set([{ a: 1, b: 2, dom: firstTurn }, { c: 3 }]), new Set([{ a: 1 }, { b: 2 }]));
    } catch (e) {
      setDupFail = e;
    }
    assert.ok(setDupFail instanceof assert.AssertionError, "Set 部分匹配必须严格一对一");
    const errWithDom = Object.assign(new Error("actual-msg"), { dom: firstTurn });
    let errMsgFail = null;
    try {
      assert.partialDeepStrictEqual(errWithDom, new Error("expected-msg"));
    } catch (e) {
      errMsgFail = e;
    }
    assert.ok(errMsgFail instanceof assert.AssertionError, "Error 部分匹配必须校验 message");
  }

  assert.ok(performance.now() - t0 < 500, "全量封口与语义保真测试必须在 500ms 内完成");
});

test("harness-test-safety：拦截 5,000 行 Error.stack 与超长 Error.name", () => {
  // 1) 普通短 Error 保持未超预算，不干扰原生 diff
  assert.equal(exceedsAssertDiffBudget(new Error("plain")), false);

  // 2) 5,000 行超长 Error.stack 必须被预算门禁拦截并安全截断
  const bigStackErr = new Error("stack-bomb");
  bigStackErr.stack = Array.from({ length: 5000 }, (_, i) => `    at frame${i} (file:///app.js:${i + 1}:1)`).join("\n");
  assert.equal(exceedsAssertDiffBudget(bigStackErr), true);
  const stackMirror = buildSafeErrorMirror(bigStackErr);
  assert.ok(stackMirror instanceof Error);
  assert.equal(exceedsAssertDiffBudget(stackMirror), false);
  assert.match(stackMirror.stack, /truncated:/);
  let stackAssertErr = null;
  try {
    assert.equal(bigStackErr, null);
  } catch (e) {
    stackAssertErr = e;
  }
  assert.ok(stackAssertErr instanceof assert.AssertionError);

  // 3) 超长 Error.name 必须被预算门禁拦截，且 summarizeSafeAssertValue 与 buildSafeErrorMirror 均安全截断
  const bigNameErr = new Error("name-bomb");
  bigNameErr.name = `HugeError_${"X".repeat(10000)}`;
  assert.equal(exceedsAssertDiffBudget(bigNameErr), true);
  const nameSummary = summarizeSafeAssertValue(bigNameErr);
  assert.match(nameSummary.name, /truncated:/);
  assert.ok(nameSummary.name.length < 500);
  const nameMirror = buildSafeErrorMirror(bigNameErr);
  assert.equal(exceedsAssertDiffBudget(nameMirror), false);
  assert.match(nameMirror.name, /truncated:/);
  let nameAssertErr = null;
  try {
    assert.equal(bigNameErr, null);
  } catch (e) {
    nameAssertErr = e;
  }
  assert.ok(nameAssertErr instanceof assert.AssertionError);
  assert.match(nameAssertErr.message, /truncated:/);
});

test("harness-test-safety（ARCH-R08 门禁）：NaN/-0/Set/Map/原型/Symbol/Date/RegExp/TypedArray/循环引用与 Node 原生判定逐项一致", async () => {
  const assertLoose = (await import("node:assert")).default;
  const originals = globalThis[Symbol.for("elves.harness.safeAssertGuard.originals")];
  assert.ok(originals?.strict && originals?.loose, "应保留安装前捕获的 Node 原生断言函数以便逐项对照");

  const symA = Symbol("symA");
  const symB = Symbol("symB");
  const symHidden = Symbol("symHidden");
  class ProtoA {
    constructor(v) {
      this.v = v;
    }
  }
  class ProtoB {
    constructor(v) {
      this.v = v;
    }
  }

  function makeCycle(tag) {
    const o = { tag };
    o.self = o;
    return o;
  }
  function makeMutualCycle(v) {
    const x = { v };
    const y = { ref: x };
    x.other = y;
    return x;
  }

  const reLastIdx1 = /abc/g;
  reLastIdx1.lastIndex = 2;
  const reLastIdx2 = /abc/g;
  reLastIdx2.lastIndex = 5;

  const objWithNonEnumSym1 = { k: 1 };
  Object.defineProperty(objWithNonEnumSym1, symHidden, { value: "a", enumerable: false });
  const objWithNonEnumSym2 = { k: 1 };
  Object.defineProperty(objWithNonEnumSym2, symHidden, { value: "b", enumerable: false });

  const dateWithProp1 = Object.assign(new Date(1700000000000), { extra: 1 });
  const dateWithProp2 = Object.assign(new Date(1700000000000), { extra: "1" });

  // 构造共享大载荷以强制覆盖包装层超预算分支（>256 字节 TypedArray 与 250 节点循环 MockDOM）
  const sharedBigBuf = new Uint8Array(300).fill(7);
  const diffBigBuf = new Uint8Array(300).fill(7);
  diffBigBuf[299] = 8;
  const { root: domTreeA } = buildCyclicMockDomTree(250);
  const { root: domTreeB } = buildCyclicMockDomTree(250);
  domTreeB.children[249].textContent = "mutated-tail";

  const pairs = [
    // NaN
    ["NaN vs NaN", NaN, NaN],
    ["NaN vs 0", NaN, 0],
    ["obj{NaN} vs obj{NaN}", { x: NaN }, { x: NaN }],
    // -0 / +0
    ["+0 vs -0", +0, -0],
    ["obj{+0} vs obj{-0}", { z: +0 }, { z: -0 }],
    ["Set(+0) vs Set(-0)", new Set([+0]), new Set([-0])],
    // 宽松类型转换边界
    ["1 vs '1'", 1, "1"],
    ["null vs undefined", null, undefined],
    ["{a:1} vs {a:'1'}", { a: 1 }, { a: "1" }],
    // Set / Map
    ["Set 无序相等", new Set([1, { k: "a" }]), new Set([{ k: "a" }, 1])],
    ["Set 宽松元素差异", new Set([{ a: 1 }]), new Set([{ a: "1" }])],
    ["Set 重复匹配陷阱", new Set([{ a: 1, b: 2 }, { c: 3 }]), new Set([{ a: 1 }, { b: 2 }])],
    [
      "Map 同键值不同顺序",
      new Map([
        ["a", 1],
        [{ k: 2 }, "x"],
      ]),
      new Map([
        [{ k: 2 }, "x"],
        ["a", 1],
      ]),
    ],
    ["Map 宽松值差异", new Map([["a", 1]]), new Map([["a", "1"]])],
    [
      "Map NaN 与 -0 键",
      new Map([
        [NaN, 1],
        [+0, 2],
      ]),
      new Map([
        [NaN, 1],
        [-0, 2],
      ]),
    ],
    // 原型差异
    ["Object.create(null) vs {}", Object.assign(Object.create(null), { a: 1 }), { a: 1 }],
    ["ProtoA vs ProtoB", new ProtoA(1), new ProtoB(1)],
    ["ProtoA(1) vs ProtoA('1')", new ProtoA(1), new ProtoA("1")],
    // Symbol 键
    ["可枚举 Symbol 键相同", { a: 1, [symA]: 10 }, { a: 1, [symA]: 10 }],
    ["可枚举 Symbol 键不同值", { a: 1, [symA]: 10 }, { a: 1, [symA]: 20 }],
    ["可枚举 Symbol 键名不同", { a: 1, [symA]: 10 }, { a: 1, [symB]: 10 }],
    ["不可枚举 Symbol 键不同", objWithNonEnumSym1, objWithNonEnumSym2],
    // Date
    ["Date 相等", new Date(1700000000000), new Date(1700000000000)],
    ["Date 不等", new Date(1700000000000), new Date(1700000000001)],
    ["Invalid Date vs Invalid Date", new Date("invalid"), new Date("invalid")],
    ["Date 挂额外属性宽松差异", dateWithProp1, dateWithProp2],
    // RegExp
    ["RegExp 相等", /foo\d+/gi, /foo\d+/gi],
    ["RegExp flags 不同", /foo/g, /foo/i],
    ["RegExp lastIndex 不同", reLastIdx1, reLastIdx2],
    // TypedArray / ArrayBuffer
    ["Uint8Array vs Int8Array 同字节", new Uint8Array([1, 2, 3]), new Int8Array([1, 2, 3])],
    ["Uint8Array 同字节", new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])],
    ["Uint8Array 超预算同字节", sharedBigBuf, new Uint8Array(sharedBigBuf)],
    ["Uint8Array 超预算尾字节不同", sharedBigBuf, diffBigBuf],
    ["ArrayBuffer 同字节", new Uint8Array([9, 8]).buffer, new Uint8Array([9, 8]).buffer],
    // 循环引用（普通 + 超预算大循环对象 + 复合宽松/原型/Symbol 超预算对象）
    ["循环引用同构", makeCycle("same"), makeCycle("same")],
    ["循环引用异构", makeCycle("a"), makeCycle("b")],
    ["互引用循环同构", makeMutualCycle(1), makeMutualCycle(1)],
    ["互引用循环宽松值差异", makeMutualCycle(1), makeMutualCycle("1")],
    ["超预算 250 节点循环 DOM 同构", domTreeA, buildCyclicMockDomTree(250).root],
    ["超预算 250 节点循环 DOM 尾部差异", domTreeA, domTreeB],
    ["超预算对象+原型差异", Object.assign(new ProtoA(1), { buf: sharedBigBuf }), Object.assign(new ProtoB(1), { buf: sharedBigBuf })],
    ["超预算对象+Symbol 键差异", { buf: sharedBigBuf, [symA]: 1 }, { buf: sharedBigBuf, [symA]: 2 }],
    ["超预算对象+NaN/-0 嵌套", { buf: sharedBigBuf, n: NaN, z: +0 }, { buf: sharedBigBuf, n: NaN, z: -0 }],
  ];

  // 原生参照组通过传入哨兵 Error 跳过 myersDiff，确保超预算对象也可安全直接调用 Node 原生判定
  const NATIVE_SENTINEL = new Error("__native_parity_sentinel__");
  const operators = [
    ["strict.strictEqual", (a, b) => assert.strictEqual(a, b), (a, b) => originals.strict.strictEqual(a, b, NATIVE_SENTINEL)],
    ["strict.notStrictEqual", (a, b) => assert.notStrictEqual(a, b), (a, b) => originals.strict.notStrictEqual(a, b, NATIVE_SENTINEL)],
    ["strict.deepStrictEqual", (a, b) => assert.deepStrictEqual(a, b), (a, b) => originals.strict.deepStrictEqual(a, b, NATIVE_SENTINEL)],
    ["strict.notDeepStrictEqual", (a, b) => assert.notDeepStrictEqual(a, b), (a, b) => originals.strict.notDeepStrictEqual(a, b, NATIVE_SENTINEL)],
    ["loose.equal", (a, b) => assertLoose.equal(a, b), (a, b) => originals.loose.equal(a, b, "__probe__")],
    ["loose.notEqual", (a, b) => assertLoose.notEqual(a, b), (a, b) => originals.loose.notEqual(a, b, "__probe__")],
    ["loose.deepEqual", (a, b) => assertLoose.deepEqual(a, b), (a, b) => originals.loose.deepEqual(a, b, "__probe__")],
    ["loose.notDeepEqual", (a, b) => assertLoose.notDeepEqual(a, b), (a, b) => originals.loose.notDeepEqual(a, b, "__probe__")],
  ];
  if (typeof assert.partialDeepStrictEqual === "function") {
    operators.push([
      "strict.partialDeepStrictEqual",
      (a, b) => assert.partialDeepStrictEqual(a, b),
      (a, b) => originals.strict.partialDeepStrictEqual(a, b, NATIVE_SENTINEL),
    ]);
  }

  function evalPass(fn) {
    try {
      fn();
      return true;
    } catch (err) {
      if (err === NATIVE_SENTINEL || err instanceof assert.AssertionError || err instanceof originals.strict.AssertionError || err?.code === "ERR_ASSERTION") {
        return false;
      }
      throw err;
    }
  }

  const t0 = performance.now();
  let checkedCount = 0;
  for (const [label, a, b] of pairs) {
    for (const [opName, wrappedFn, nativeFn] of operators) {
      const wrappedPass = evalPass(() => wrappedFn(a, b));
      const nativePass = evalPass(() => nativeFn(a, b));
      assert.equal(wrappedPass, nativePass, `[${opName}] 用例「${label}」包装层判定(${wrappedPass})与 Node 原生(${nativePass})不一致`);
      checkedCount++;
    }
  }
  assert.ok(checkedCount >= 350, `应覆盖全部对照组合，实际 ${checkedCount}`);
  assert.ok(performance.now() - t0 < 2000, `全量原生对照测试应在 2s 内完成，实际 ${(performance.now() - t0).toFixed(1)}ms`);

  // 额外在未安装任何包装器的纯净子进程验证普通对照矩阵，排除全局安装污染
  const { stdout } = await execFileHidden(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import assertLoose from "node:assert";
      import assertStrict from "node:assert/strict";
      const ok = fn => { try { fn(); return true; } catch { return false; } };
      const sym = Symbol("s");
      const c1 = { v: 1 }; c1.self = c1;
      const c2 = { v: 1 }; c2.self = c2;
      console.log(JSON.stringify({
        strictNaN: ok(() => assertStrict.strictEqual(NaN, NaN)),
        strictZero: ok(() => assertStrict.strictEqual(+0, -0)),
        looseZero: ok(() => assertLoose.deepEqual({ z: +0 }, { z: -0 })),
        looseProto: ok(() => assertLoose.deepEqual(Object.create(null), {})),
        strictProto: ok(() => assertStrict.deepStrictEqual(Object.create(null), {})),
        looseSym: ok(() => assertLoose.deepEqual({ [sym]: 1 }, { [sym]: 2 })),
        strictSym: ok(() => assertStrict.deepStrictEqual({ [sym]: 1 }, { [sym]: 2 })),
        looseCycle: ok(() => assertLoose.deepEqual(c1, c2)),
        strictTyped: ok(() => assertStrict.deepStrictEqual(new Uint8Array([1]), new Int8Array([1]))),
      }));
      `,
    ],
    { encoding: "utf8" },
  );
  const cleanChild = JSON.parse(stdout.trim());
  const ok = fn => {
    try {
      fn();
      return true;
    } catch {
      return false;
    }
  };
  const c1 = { v: 1 };
  c1.self = c1;
  const c2 = { v: 1 };
  c2.self = c2;
  assert.deepEqual(
    {
      strictNaN: ok(() => assert.strictEqual(NaN, NaN)),
      strictZero: ok(() => assert.strictEqual(+0, -0)),
      looseZero: ok(() => assertLoose.deepEqual({ z: +0 }, { z: -0 })),
      looseProto: ok(() => assertLoose.deepEqual(Object.create(null), {})),
      strictProto: ok(() => assert.deepStrictEqual(Object.create(null), {})),
      looseSym: ok(() => assertLoose.deepEqual({ [symA]: 1 }, { [symA]: 2 })),
      strictSym: ok(() => assert.deepStrictEqual({ [symA]: 1 }, { [symA]: 2 })),
      looseCycle: ok(() => assertLoose.deepEqual(c1, c2)),
      strictTyped: ok(() => assert.deepStrictEqual(new Uint8Array([1]), new Int8Array([1]))),
    },
    cleanChild,
    "包装层判定必须与未安装包装器的纯净 Node 子进程完全一致",
  );
});

test("harness-esm-loader：vendor 有状态第三方库严格按 loader 实例隔离（防跨测试污染）", async () => {
  const loaderA = createHarnessModuleLoader();
  const loaderB = createHarnessModuleLoader();
  const loaderMock = createHarnessModuleLoader({
    mocks: { "vendor/prosemirror.esm.js": { EditorState: { create: () => "<mocked>" } } },
  });
  try {
    const [modA, modB, modMock] = await Promise.all([
      loaderA.importModule("vendor/prosemirror.esm.js"),
      loaderB.importModule("vendor/prosemirror.esm.js"),
      loaderMock.importModule("vendor/prosemirror.esm.js"),
    ]);
    assert.notEqual(modA, modB, "vendor 库含模块顶层状态/全局快照，必须跨 loader 严格隔离");
    assert.equal(typeof modA.EditorState, "function", "真实 vendor/prosemirror.esm.js 应正常导出 EditorState");
    assert.equal(modMock.EditorState.create(), "<mocked>", "显式 mock vendor 库时仍须按实例完全隔离");
  } finally {
    loaderA.dispose();
    loaderB.dispose();
    loaderMock.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. TEST-001 统一无头浏览器启动原语与防绕过门禁单测
// ---------------------------------------------------------------------------

test("harness-browser-launcher：Local State 预置格式与 Chromium ValueToInt64/Windows 纪元微秒严格对齐", async () => {
  const fixedNowMs = 1796992500000;
  const state = buildSafeLocalState(fixedNowMs);
  assert.equal(state.password_manager.os_password_blank, false, "生产预置必须标记 os_password_blank=false");
  assert.equal(typeof state.password_manager.os_password_last_changed, "string", "Chromium PrefService::GetInt64 经由 base::ValueToInt64 要求十进制字符串");
  assert.match(state.password_manager.os_password_last_changed, /^\d+$/);

  const expectedMicros = (BigInt(fixedNowMs) + WINDOWS_EPOCH_OFFSET_MS + LOCAL_STATE_FUTURE_SKEW_MS) * 1000n;
  const nowWinMicros = (BigInt(fixedNowMs) + WINDOWS_EPOCH_OFFSET_MS) * 1000n;
  const seededMicros = BigInt(state.password_manager.os_password_last_changed);
  assert.equal(seededMicros, expectedMicros);
  assert.ok(seededMicros > nowWinMicros, "预置时间戳必须严格大于当前系统时间，保证 last_changed <= pref_last_changed 恒成立");

  const tempRoot = mkdtempSync(join(tmpdir(), "elves-launcher-unit-"));
  try {
    const profileDir = await prepareIsolatedUserDataDir("case-", { baseTmpDir: tempRoot, nowMs: fixedNowMs });
    assert.ok(existsSync(profileDir));
    const parsed = JSON.parse(readFileSync(join(profileDir, "Local State"), "utf8"));
    assert.deepEqual(parsed, state, "隔离临时配置目录在启动浏览器前必须已写入干净 Local State");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("harness-browser-launcher：优先 Playwright chrome-headless-shell 且按数字版本倒序，其次 Playwright Chromium，最后系统浏览器兜底", async () => {
  const pwRoot = join("C:\\Users\\demo\\AppData\\Local", "ms-playwright");
  const hsOld = join(pwRoot, "chromium_headless_shell-999", "chrome-headless-shell-win64", "chrome-headless-shell.exe");
  const hsNew = join(pwRoot, "chromium_headless_shell-1234", "chrome-headless-shell-win64", "chrome-headless-shell.exe");
  const pwChrome = join(pwRoot, "chromium-1234", "chrome-win64", "chrome.exe");
  const sysChrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  const sysEdge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const customExe = "D:\\tools\\custom-chromium\\chrome.exe";

  const makeMockFs = existingList => {
    const existing = new Set(existingList);
    return {
      pathExists: p => existing.has(p),
      readDirEntries: async dir => (dir === pwRoot ? ["chromium_headless_shell-999", "chromium_headless_shell-1234", "chromium-1234"] : []),
    };
  };

  // 1) 显式环境变量覆盖最高优先
  assert.equal(
    await findHeadlessBrowserExecutable({
      env: { ELVES_TEST_BROWSER: customExe, LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      platform: "win32",
      ...makeMockFs([customExe, pwRoot, hsNew, hsOld, pwChrome, sysChrome, sysEdge]),
    }),
    customExe,
  );

  // 2) 未覆盖时首选 chrome-headless-shell，且按数字版本号 1234 > 999 而非字典序 "999" > "1234"
  assert.equal(
    await findHeadlessBrowserExecutable({
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      platform: "win32",
      ...makeMockFs([pwRoot, hsNew, hsOld, pwChrome, sysChrome, sysEdge]),
    }),
    hsNew,
  );

  // 3) 无 headless-shell 时次选 Playwright 隔离完整 Chromium，而非直接拉起系统 Chrome
  assert.equal(
    await findHeadlessBrowserExecutable({
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      platform: "win32",
      ...makeMockFs([pwRoot, pwChrome, sysChrome, sysEdge]),
    }),
    pwChrome,
  );

  // 4) 无 Playwright 缓存时（例如 CI windows-latest）回退系统浏览器
  assert.equal(
    await findHeadlessBrowserExecutable({
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
      platform: "win32",
      ...makeMockFs([sysChrome, sysEdge]),
    }),
    sysChrome,
  );
});

test("harness-browser-launcher：自动区分 chrome-headless-shell 与完整 Chrome/Edge 启动参数，并固定 prefers-reduced-motion 为 no-preference", () => {
  const hsPath = "C:\\ms-playwright\\chromium_headless_shell-1234\\chrome-headless-shell-win64\\chrome-headless-shell.exe";
  const chromePath = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  assert.equal(isHeadlessShellExecutable(hsPath), true);
  assert.equal(isHeadlessShellExecutable(chromePath), false);

  const hsArgs = buildHeadlessBrowserArgs({
    executablePath: hsPath,
    userDataDir: "C:\\tmp\\u1",
    windowSize: "1280,860",
  });
  assert.equal(hsArgs.includes("--headless=new"), false, "chrome-headless-shell 本身即无头壳，不得传 --headless=new");
  assert.ok(hsArgs.includes("--remote-debugging-port=0"));
  assert.ok(hsArgs.includes("--window-size=1280,860"));
  assert.ok(hsArgs.includes("--user-data-dir=C:\\tmp\\u1"));

  const fullArgs = buildHeadlessBrowserArgs({
    executablePath: chromePath,
    userDataDir: "C:\\tmp\\u2",
    windowSize: "1280,900",
  });
  assert.ok(fullArgs.includes("--headless=new"));
  assert.ok(fullArgs.includes("--no-first-run"));
  assert.ok(fullArgs.includes("--disable-sync"));
  assert.ok(fullArgs.includes("--password-store=basic"));
  assert.ok(fullArgs.includes("--use-mock-keychain"));
  assert.ok(fullArgs.includes("--window-size=1280,900"));
  assert.ok(fullArgs.includes("--user-data-dir=C:\\tmp\\u2"));

  // 两类浏览器都必须且仅传一次固定动效偏好的 Blink 设置（CI 修复；Chromium 只认最后一个 --blink-settings，重复或追加会互相覆盖）。
  for (const args of [hsArgs, fullArgs]) {
    assert.equal(args.filter(item => item === NO_REDUCED_MOTION_BLINK_ARG).length, 1);
    assert.equal(args.filter(item => item.startsWith("--blink-settings=")).length, 1);
  }
});

test("harness-test-hygiene：TEST-001 浏览器启动收口门禁拦截绕过启动并放行统一原语与注释说明", () => {
  assert.ok(HYGIENE_INFRA_WHITELIST.has("scripts/harness-browser-launcher.mjs"));
  assert.ok(BROWSER_LAUNCHER_GUARD_EXEMPT_PATHS.has("scripts/harness-browser-launcher.mjs"));

  const bypassErrors = checkTestHygieneEntries([
    [
      "scripts/bad-browser.test.mjs",
      [
        'import assert from "node:assert/strict";',
        'import "./harness-test-safety.mjs";',
        'const exe = "C:\\\\Program Files\\\\Google\\\\Chrome\\\\Application\\\\chrome.exe";',
        'const args = ["--headless=new", `--user-data-dir=${dir}`, "--remote-debugging-port=0"];',
        "assert.ok(exe && args.length);",
      ].join("\n"),
    ],
  ]);
  assert.equal(bypassErrors.length, 1);
  assert.match(bypassErrors[0], /harness-browser-launcher\.mjs/);
  assert.match(bypassErrors[0], /TEST-001/);

  // 即使文件在 HYGIENE_INFRA_WHITELIST 内，只要不在 BROWSER_LAUNCHER_GUARD_EXEMPT_PATHS，也必须被拦截
  const infraBypassErrors = checkTestHygieneEntries([["scripts/harness-resources.mjs", 'const flag = "--user-data-dir=/tmp/bad";']]);
  assert.equal(infraBypassErrors.length, 1);
  assert.match(infraBypassErrors[0], /TEST-001/);

  // 注释提及旧参数且代码走统一启动原语应零误报通过
  const safeErrors = checkTestHygieneEntries([
    [
      "scripts/good-browser.test.mjs",
      [
        "// 禁止手写 --user-data-dir 或 chrome.exe，统一走 harness-browser-launcher.mjs",
        'import assert from "node:assert/strict";',
        'import "./harness-test-safety.mjs";',
        'import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";',
        "assert.ok(findHeadlessBrowserExecutable && launchHeadlessBrowserProcess);",
      ].join("\n"),
    ],
  ]);
  assert.deepEqual(safeErrors, []);
});

test("check-harness-assets（ARCH-R18 AST 门禁）：Biome 多行折行、尾逗号与超长对象展开后 8 条规则全部精准拦截且零误报", () => {
  // 1) collectIconExtensionClasses：超 4 行间隔、折行 classList.add（含尾逗号）与折行三元 className +=，且不误收内层遮蔽变量
  const iconClasses = collectIconExtensionClasses({
    "features/sample.js": `
      function buildIcon(cond) {
        const veryLongIconEl = icon(
          "spark",
        );
        const pad1 = a();
        const pad2 = b();
        const pad3 = c();
        const pad4 = d();
        veryLongIconEl.classList.add(
          "ext-multiline-a",
          "ext-multiline-b",
        );
        veryLongIconEl.className += cond
          ? " ext-ternary-true"
          : " ext-ternary-false";
        {
          const veryLongIconEl = document.createElement("div");
          veryLongIconEl.classList.add("shadowed-not-icon");
        }
        return veryLongIconEl;
      }
    `,
  });
  assert.ok(iconClasses.has("ext-multiline-a"));
  assert.ok(iconClasses.has("ext-multiline-b"));
  assert.ok(iconClasses.has("ext-ternary-true"));
  assert.ok(iconClasses.has("ext-ternary-false"));
  assert.equal(iconClasses.has("shadowed-not-icon"), false);

  // 2) validateSingleSourceMainSessionBoundary：跨行/注释/链式 readMainSessionState() 写入 + 折行多变量 export let
  const boundaryFindings = validateSingleSourceMainSessionBoundary({
    "features/bad-boundary.js": `
      export let alphaLongVar = 1,
        betaLongVar = fn(1, 2),
        queueVersion = 0;
      function mutateState() {
        readMainSessionState()
          // 注释保留换行
          .nestedState
          .flag = true;
      }
    `,
    "features/bad-chain.js": `
      function mutateViaMethod() {
        readMainSessionState().getSub().count++;
      }
    `,
    "features/safe-boundary.js": `
      export let regularExportA = 1,
        regularExportB = 2;
      export function readOnlyUse() {
        return readMainSessionState().nestedState.flag;
      }
    `,
  });
  assert.ok(boundaryFindings.some(msg => msg.includes("bad-boundary.js") && msg.includes("readMainSessionState()")));
  assert.ok(boundaryFindings.some(msg => msg.includes("bad-boundary.js") && msg.includes("重新导出")));
  assert.ok(boundaryFindings.some(msg => msg.includes("bad-chain.js") && msg.includes("readMainSessionState()")));
  assert.equal(
    boundaryFindings.some(msg => msg.includes("safe-boundary.js")),
    false,
  );

  // 3) validateStaticArchitectureContracts：icon() 尾逗号折行、>400 字符 createMenuItem、超长多行英文选项表、>300 字符重复字典、带注释折行裸 .focus()
  const contractFindings = validateStaticArchitectureContracts(
    {
      "features/bad-contracts.js": `
        function render() {
          const el = icon(
            "unknown_multiline_icon",
          );
          const item = createMenuItem({
            label: "Very long menu item label for UI display",
            description: "Detailed description explaining what this menu item does when clicked by user",
            shortcut: "Ctrl+Shift+Alt+K",
            disabled: false,
            active: true,
            onSelect: () => {
              doFirstActionWithLongName();
              doSecondActionWithLongName();
              doThirdActionWithLongName();
              doFourthActionWithLongName();
              doFifthActionWithLongName();
            },
            icon: "unknown_menu_icon",
          });
          const opts = [
            {
              value: "high",
              description: "Long description text pushing label well past 80 characters after Biome wrapping",
              disabled: false,
              label: "High",
            },
          ];
          const effortMap = {
            minimal: "Long explanation one two three four five six seven eight nine ten eleven twelve",
            extraA: "Extra padding one two three four five six seven eight nine ten eleven twelve",
            extraB: "Extra padding two one two three four five six seven eight nine ten eleven twelve",
            low: "低",
            xhigh: "超高",
          };
          getMainPaneRef(
            // 注释换行与 Biome 尾逗号
            "prompt",
          )?.focus();
          return { el, item, opts, effortMap };
        }
      `,
      "features/safe-contracts.js": `
        function renderSafe() {
          const el = icon(
            "spark",
          );
          const item = createMenuItem({
            label: "Valid",
            icon: "spark",
          });
          focusPromptEditor(getMainPaneRef("prompt"), { intent: "user" });
          return { el, item };
        }
      `,
    },
    {
      registeredIcons: new Set(["spark"]),
      allowedActions: new Set(["sendMessage"]),
    },
  );
  assert.ok(contractFindings.some(msg => msg.includes("bad-contracts.js") && msg.includes('icon("unknown_multiline_icon")')));
  assert.ok(contractFindings.some(msg => msg.includes("bad-contracts.js") && msg.includes('未注册图标名 "unknown_menu_icon"')));
  assert.ok(contractFindings.some(msg => msg.includes("bad-contracts.js") && msg.includes("英文思考深度选项表")));
  assert.ok(contractFindings.some(msg => msg.includes("bad-contracts.js") && msg.includes("思考深度映射字典")));
  assert.ok(contractFindings.some(msg => msg.includes("bad-contracts.js") && msg.includes("裸调编辑器 .focus()")));
  assert.equal(
    contractFindings.some(msg => msg.includes("safe-contracts.js")),
    false,
  );
});

test("check-harness-assets 宿主共享运行时单例门禁：拦截 app/ 产物内联双份 channels/diagnostics 并放行外部相对引用", () => {
  const findings = validateNoDuplicatedHostRuntimeModules({
    "app/chunks/bad-inline.js": `const err = new Error("第二通道发现暂不可用"); const req = "diagnostics-snapshot";`,
    "app/chunks/safe-external.js": `import { requestRemote } from "../../channels.js"; import { recordDiagnostic } from "../../diagnostics.js"; export { requestRemote, recordDiagnostic };`,
    "channels.js": `export const msg = "第二通道发现暂不可用";`,
  });
  assert.ok(findings.some(msg => msg.includes("app/chunks/bad-inline.js") && msg.includes("channels.js")));
  assert.ok(findings.some(msg => msg.includes("app/chunks/bad-inline.js") && msg.includes("diagnostics.js")));
  assert.equal(
    findings.some(msg => msg.includes("safe-external.js") || msg.includes("assets/harness/channels.js")),
    false,
  );
});
