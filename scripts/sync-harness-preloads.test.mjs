import test from "node:test";
import assert from "node:assert/strict";
import "./harness-test-safety.mjs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listHarnessUiResources } from "./harness-resources.mjs";
import { spawnHiddenSync } from "./hidden-process.mjs";
import {
  MODULEPRELOAD_END_MARKER,
  MODULEPRELOAD_START_MARKER,
  computeFirstScreenPreloads,
  extractLocalImports,
  syncHarnessPreloads,
} from "./sync-harness-preloads.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const syncScriptPath = resolve(import.meta.dirname, "sync-harness-preloads.mjs");

async function writeFixtureFile(root, relPath, content) {
  const fullPath = join(root, relPath);
  await mkdir(resolve(fullPath, ".."), { recursive: true });
  await writeFile(fullPath, content, "utf8");
}

test("当前仓库执行 sync-harness-preloads --check 返回 0 差异且排除入口与延迟模块", async () => {
  const result = await syncHarnessPreloads(repoRoot, { write: false });
  assert.equal(result.ok, true, `当前仓库 modulepreload 应完全同步，实际错误：${result.errors.join("; ")}`);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.extra, []);
  assert.deepEqual(result.duplicates, []);
  assert.deepEqual(result.stray, []);
  assert.equal(result.orderOrFormatMismatch, false);
  assert.ok(result.closureCount > 0 && result.closureCount <= 30, `切流后首屏核心闭包应大幅精简，实际 ${result.closureCount}`);
  assert.equal(result.preloadCount, result.closureCount - result.scripts.length);
  assert.ok(result.closureBytes > result.preloadBytes && result.preloadBytes > 0);
  assert.equal(result.preloads.includes("app.js"), false, "入口 app.js 自身不应出现在 modulepreload 中");
  assert.equal(result.preloads.includes("pwa.js"), false, '已由 <script type="module"> 加载的 pwa.js 不应重复预加载');
  assert.equal(result.preloads.includes("vendor/mermaid.esm.js"), false, "按需动态加载的 Mermaid 引擎不应进入首屏 modulepreload");
  assert.equal(result.preloads.includes("vendor/prosemirror.esm.js"), false, "按需动态加载的 ProseMirror 运行时不应进入首屏 modulepreload");
  assert.equal(result.preloads.includes("features/composer/prosemirror-prompt.js"), false, "按需加载的 ProseMirror 输入框模块不应进入首屏 modulepreload");

  const cli = spawnHiddenSync(process.execPath, [syncScriptPath, "--check"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, `CLI --check 应返回 0，stderr=${cli.stderr}`);
  assert.match(cli.stdout, /Harness modulepreload 检查通过/);
  assert.match(cli.stdout, /KiB/);
});

test("临时目录迷你项目：--check 捕获缺失/陈旧/游离 preload，--write 幂等重写且不误预加载动态 import() 模块", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-sync-preloads-"));
  try {
    const assetRoot = join(tempRoot, "assets/harness");
    await writeFixtureFile(assetRoot, "pwa.js", "export const pwaReady = true;\n");
    await writeFixtureFile(assetRoot, "ui/btn.js", "export const makeBtn = () => 'btn';\n");
    await writeFixtureFile(assetRoot, "core/state.js", 'import { makeBtn } from "../ui/btn.js";\nexport const state = { btn: makeBtn() };\n');
    await writeFixtureFile(assetRoot, "features/lazy-only-dep.js", "export const lazyHelper = () => 'lazy';\n");
    await writeFixtureFile(
      assetRoot,
      "features/lazy-dialog.js",
      'import { lazyHelper } from "./lazy-only-dep.js";\nexport const openDialog = () => lazyHelper();\n',
    );
    await writeFixtureFile(
      assetRoot,
      "features/main.js",
      'import { state } from "../core/state.js";\nexport function boot() { return [state, () => import("./lazy-dialog.js")]; }\n',
    );
    await writeFixtureFile(
      assetRoot,
      "app.js",
      'import { pwaReady } from "./pwa.js";\nimport { boot } from "./features/main.js";\nexport const started = [pwaReady, boot()];\n',
    );
    await writeFixtureFile(assetRoot, "stale.js", "export const unused = 1;\n");

    const dirtyHtml = [
      "<!doctype html>",
      "<html>",
      "<head>",
      '  <link rel="modulepreload" href="/ui/btn.js">',
      `  ${MODULEPRELOAD_START_MARKER}`,
      '  <link rel="modulepreload" href="/app.js">',
      '  <link rel="modulepreload" href="/stale.js">',
      '  <link rel="modulepreload" href="/features/lazy-dialog.js">',
      `  ${MODULEPRELOAD_END_MARKER}`,
      '  <script type="module" src="/pwa.js"></script>',
      '  <script type="module" src="/app.js"></script>',
      "</head>",
      "<body></body>",
      "</html>",
      "",
    ].join("\n");
    await writeFixtureFile(assetRoot, "index.html", dirtyHtml);

    // 1. computeFirstScreenPreloads 统计校验：排除 app.js、pwa.js 及动态 import() 闭包
    const computed = await computeFirstScreenPreloads(assetRoot);
    assert.deepEqual(computed.preloads, ["ui/btn.js", "core/state.js", "features/main.js"]);
    assert.equal(computed.closureCount, 5);
    assert.equal(computed.preloadCount, 3);
    assert.ok(computed.closureBytes > computed.preloadBytes);

    // 2. --check 精确捕获缺失、多余、游离条目
    const checkBefore = await syncHarnessPreloads(tempRoot, { write: false });
    assert.equal(checkBefore.ok, false);
    assert.deepEqual(checkBefore.missing, ["ui/btn.js", "core/state.js", "features/main.js"]);
    assert.deepEqual(checkBefore.extra, ["app.js", "stale.js", "features/lazy-dialog.js"]);
    assert.deepEqual(checkBefore.stray, ["ui/btn.js"]);

    const cliCheckFail = spawnHiddenSync(process.execPath, [syncScriptPath, "--check", "--root", tempRoot], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(cliCheckFail.status, 1, "存在失配时 CLI --check 应返回非零退出码");
    assert.match(cliCheckFail.stderr, /\/core\/state\.js/);
    assert.match(cliCheckFail.stderr, /\/stale\.js/);
    assert.match(cliCheckFail.stderr, /sync-harness-preloads\.mjs --write/);

    // 3. --write 重写后内容规范且不包含入口/陈旧/动态模块
    const writeFirst = await syncHarnessPreloads(tempRoot, { write: true });
    assert.equal(writeFirst.ok, true);
    assert.equal(writeFirst.changed, true);

    const htmlAfterFirstWrite = await readFile(join(assetRoot, "index.html"), "utf8");
    assert.match(
      htmlAfterFirstWrite,
      /<!-- @harness-modulepreload:start -->\n  <link rel="modulepreload" href="\/ui\/btn\.js">\n  <link rel="modulepreload" href="\/core\/state\.js">\n  <link rel="modulepreload" href="\/features\/main\.js">\n  <!-- @harness-modulepreload:end -->/,
    );
    assert.doesNotMatch(htmlAfterFirstWrite, /href="\/app\.js"/);
    assert.doesNotMatch(htmlAfterFirstWrite, /href="\/pwa\.js"/);
    assert.doesNotMatch(htmlAfterFirstWrite, /href="\/stale\.js"/);
    assert.doesNotMatch(htmlAfterFirstWrite, /href="\/features\/lazy-dialog\.js"/);
    assert.doesNotMatch(htmlAfterFirstWrite, /href="\/features\/lazy-only-dep\.js"/);

    // 4. 再次 --write 严格幂等（无改写），且 --check（API 与 CLI）均通过
    const writeSecond = await syncHarnessPreloads(tempRoot, { write: true });
    assert.equal(writeSecond.ok, true);
    assert.equal(writeSecond.changed, false);
    assert.equal(await readFile(join(assetRoot, "index.html"), "utf8"), htmlAfterFirstWrite);

    const checkAfter = await syncHarnessPreloads(tempRoot, { write: false });
    assert.equal(checkAfter.ok, true);
    assert.deepEqual(checkAfter.errors, []);

    const cliCheckPass = spawnHiddenSync(process.execPath, [syncScriptPath, "--check", "--root", tempRoot], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    assert.equal(cliCheckPass.status, 0, `重写后 CLI --check 应通过，stderr=${cliCheckPass.stderr}`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("缺少起止注释标记时 --check 与 --write 均安全报错且不改写 index.html", async () => {
  const tempAssetRoot = await mkdtemp(join(tmpdir(), "elves-sync-preloads-nomarker-"));
  try {
    const rawHtml = '<!doctype html><html><head><script type="module" src="/app.js"></script></head></html>\n';
    await writeFixtureFile(tempAssetRoot, "app.js", "export const ok = true;\n");
    await writeFixtureFile(tempAssetRoot, "index.html", rawHtml);

    const checkResult = await syncHarnessPreloads(tempAssetRoot, { write: false });
    assert.equal(checkResult.ok, false);
    assert.match(checkResult.errors[0], /@harness-modulepreload:start/);

    const writeResult = await syncHarnessPreloads(tempAssetRoot, { write: true });
    assert.equal(writeResult.ok, false);
    assert.equal(writeResult.changed, false);
    assert.equal(await readFile(join(tempAssetRoot, "index.html"), "utf8"), rawHtml);
  } finally {
    await rm(tempAssetRoot, { recursive: true, force: true });
  }
});

test("extractLocalImports 忽略 JS 单行与块级注释中的伪 from/import，且保留真实静态与动态导入", () => {
  const sample = `
    // 注释里的伪导入：import { fake1 } from "./comment-line.js";
    // import "./comment-bare.js";
    /* 块注释里的伪导入：
       import { fake2 } from "./comment-block.js";
       const x = () => import("./comment-dynamic.js");
    */
    import { realA } from "./real-a.js";
    import "./real-side-effect.js";
    const url = "https://example.com/not-a-comment"; // 紧随字符串后的单行注释 from "./after-string.js"
    export const loadLazy = () => import("./real-lazy.js");
    export { realA, url };
  `;

  const staticOnly = [...extractLocalImports(sample, { dynamic: false })].sort();
  assert.deepEqual(staticOnly, ["./real-a.js", "./real-side-effect.js"]);

  const withDynamic = [...extractLocalImports(sample, { dynamic: true })].sort();
  assert.deepEqual(withDynamic, ["./real-a.js", "./real-lazy.js", "./real-side-effect.js"]);
});

test("HTML 扫描忽略注释中的 modulepreload，支持反转属性顺序并在 --write 时保留注释、收拢游离标签", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-sync-preloads-html-"));
  try {
    const assetRoot = join(tempRoot, "assets/harness");
    await writeFixtureFile(assetRoot, "ui/btn.js", "export const btn = 1;\n");
    await writeFixtureFile(assetRoot, "ui/ghost.js", "export const ghost = 0;\n");
    await writeFixtureFile(
      assetRoot,
      "app.js",
      [
        '// import { ghost } from "./ui/ghost.js";',
        '/* export * from "./ui/ghost.js"; */',
        'import { btn } from "./ui/btn.js";',
        "export const ready = btn;",
        "",
      ].join("\n"),
    );

    const htmlWithCommentAndReversedAttrs = [
      "<!doctype html>",
      "<html>",
      "<head>",
      '  <!-- 历史保留注释不应触发游离报警：<link rel="modulepreload" href="/ui/ghost.js"> -->',
      '  <link href="/ui/btn.js" rel="modulepreload">',
      `  ${MODULEPRELOAD_START_MARKER}`,
      '  <!-- 区块内注释：<link rel="modulepreload" href="/ui/ghost.js"> -->',
      '  <link href="/ui/btn.js" rel="modulepreload">',
      `  ${MODULEPRELOAD_END_MARKER}`,
      '  <script src="/app.js" type="module"></script>',
      "</head>",
      "<body></body>",
      "</html>",
      "",
    ].join("\n");
    await writeFixtureFile(assetRoot, "index.html", htmlWithCommentAndReversedAttrs);

    // 1. JS 注释中的 ui/ghost.js 不进入静态闭包；反转属性的 <script src="/app.js" type="module"> 正确识别为入口脚本
    const computed = await computeFirstScreenPreloads(assetRoot);
    assert.deepEqual(computed.preloads, ["ui/btn.js"]);
    assert.deepEqual(computed.scripts, ["app.js"]);

    // 2. --check 必须忽略注释中的 /ui/ghost.js，同时捕获标记块外反转属性顺序的游离 /ui/btn.js
    const checked = await syncHarnessPreloads(tempRoot, { write: false });
    assert.equal(checked.ok, false);
    assert.deepEqual(checked.missing, []);
    assert.deepEqual(checked.extra, []);
    assert.deepEqual(checked.stray, ["ui/btn.js"], "应捕获块外反转属性顺序的游离 modulepreload，且忽略 HTML 注释");

    // 3. --write 清理块外反转属性顺序的游离标签、规范化块内格式，且完整保留 HTML 注释
    const written = await syncHarnessPreloads(tempRoot, { write: true });
    assert.equal(written.ok, true);
    assert.equal(written.changed, true);

    const nextHtml = await readFile(join(assetRoot, "index.html"), "utf8");
    assert.ok(
      nextHtml.includes('<!-- 历史保留注释不应触发游离报警：<link rel="modulepreload" href="/ui/ghost.js"> -->'),
      "--write 不得误删 HTML 注释内的历史记录",
    );
    assert.doesNotMatch(nextHtml, /<link\s+href="\/ui\/btn\.js"\s+rel="modulepreload">/);
    assert.match(nextHtml, /<!-- @harness-modulepreload:start -->\n  <link rel="modulepreload" href="\/ui\/btn\.js">\n  <!-- @harness-modulepreload:end -->/);

    const rechecked = await syncHarnessPreloads(tempRoot, { write: false });
    assert.equal(rechecked.ok, true, `重写后应完全通过校验，实际错误：${rechecked.errors.join("; ")}`);
    assert.deepEqual(rechecked.stray, []);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("HTML 词法属性解析与同行游离清理：排除 data-rel/data-href/引号子串、支持自闭合尾部 /、保留同行合法缩进且不留空行", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "elves-sync-preloads-edges-"));
  try {
    const assetRoot = join(tempRoot, "assets/harness");
    await writeFixtureFile(assetRoot, "ui/a.js", "export const a = 1;\n");
    await writeFixtureFile(assetRoot, "ui/b.js", "export const b = 2;\n");
    await writeFixtureFile(assetRoot, "ui/fake.js", "export const fake = 0;\n");
    await writeFixtureFile(assetRoot, "app.js", 'import { a } from "./ui/a.js";\nimport { b } from "./ui/b.js";\nexport const ready = a + b;\n');

    const trickyHtml = [
      "<!doctype html>",
      "<html>",
      "<head>",
      '  <link data-rel="modulepreload" data-href="/ui/fake.js" rel="stylesheet" href="/style.css">',
      '  <link title=\'rel="modulepreload" href="/ui/fake.js"\' rel="icon" href="/favicon.ico">',
      '  <link rel="modulepreload" href="/ui/a.js"/><link rel="stylesheet" href="/keep-indent.css">',
      '  <link rel=modulepreload href=/ui/a.js/> <link rel="modulepreload" href="/ui/b.js">',
      '  <link rel="stylesheet" href="/tail-keep.css"> <link rel="modulepreload" href="/ui/b.js"/>',
      `  ${MODULEPRELOAD_START_MARKER}`,
      `  ${MODULEPRELOAD_END_MARKER}`,
      '  <script data-type="module" data-src="/ui/fake.js" type="module" src="/app.js"></script>',
      "</head>",
      "<body></body>",
      "</html>",
      "",
    ].join("\n");
    await writeFixtureFile(assetRoot, "index.html", trickyHtml);

    // 1. 词法解析不得把 data-rel / data-href / title 引号内子串误识别为 modulepreload 或入口脚本
    const computed = await computeFirstScreenPreloads(assetRoot);
    assert.deepEqual(computed.scripts, ["app.js"]);
    assert.deepEqual(computed.preloads, ["ui/a.js", "ui/b.js"]);

    // 2. --check 精确捕获 4 处真实游离标签（含带引号/无引号自闭合尾部 `/`），绝不含 /ui/fake.js
    const checked = await syncHarnessPreloads(tempRoot, { write: false });
    assert.equal(checked.ok, false);
    assert.deepEqual(checked.stray, ["ui/a.js", "ui/a.js", "ui/b.js", "ui/b.js"]);

    // 3. --write 清理游离标签并重写规范区块
    const written = await syncHarnessPreloads(tempRoot, { write: true });
    assert.equal(written.ok, true);
    assert.equal(written.changed, true);

    const nextHtml = await readFile(join(assetRoot, "index.html"), "utf8");
    const expectedHtml = [
      "<!doctype html>",
      "<html>",
      "<head>",
      '  <link data-rel="modulepreload" data-href="/ui/fake.js" rel="stylesheet" href="/style.css">',
      '  <link title=\'rel="modulepreload" href="/ui/fake.js"\' rel="icon" href="/favicon.ico">',
      '  <link rel="stylesheet" href="/keep-indent.css">',
      '  <link rel="stylesheet" href="/tail-keep.css">',
      `  ${MODULEPRELOAD_START_MARKER}`,
      '  <link rel="modulepreload" href="/ui/a.js">',
      '  <link rel="modulepreload" href="/ui/b.js">',
      `  ${MODULEPRELOAD_END_MARKER}`,
      '  <script data-type="module" data-src="/ui/fake.js" type="module" src="/app.js"></script>',
      "</head>",
      "<body></body>",
      "</html>",
      "",
    ].join("\n");
    assert.equal(nextHtml, expectedHtml, "清理后应保留合法缩进与 data-*/引号属性，且同行连续游离标签不残留空行");

    const rechecked = await syncHarnessPreloads(tempRoot, { write: false });
    assert.equal(rechecked.ok, true, `重写后应零错误通过，实得：${rechecked.errors.join("; ")}`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

// 按 v0.1.3 基线还原（UIP-0306）：防止独立文件预览页与主入口遗漏 SVG favicon 声明导致浏览器回退请求 /favicon.ico 触发 404。
test("UIP-0306：index.html 与 file-preview.html 均在 <head> 显式声明品牌 SVG favicon 且对应资源已发布", async () => {
  const resources = await listHarnessUiResources();
  const faviconResource = resources.find(item => item.route === "/icons/elves-logo.svg");
  assert.ok(faviconResource, "公开网页资源清单必须包含 /icons/elves-logo.svg");
  assert.equal(faviconResource.contentType, "image/svg+xml");

  const faviconLinkTag = '<link id="app-favicon" rel="icon" type="image/svg+xml" href="/icons/elves-logo.svg">';
  for (const pageFile of ["index.html", "file-preview.html"]) {
    const rawHtml = await readFile(join(repoRoot, "assets/harness", pageFile), "utf8");
    const headMatch = rawHtml.replace(/<!--[\s\S]*?-->/g, "").match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
    assert.ok(headMatch, `${pageFile} 必须包含合法的 <head> 区块`);
    assert.ok(headMatch[1].includes(faviconLinkTag), `${pageFile} 的 <head> 必须显式声明 ${faviconLinkTag}，避免浏览器回退请求 /favicon.ico 触发 404`);
  }
});
