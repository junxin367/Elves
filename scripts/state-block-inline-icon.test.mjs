import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { REPO_ROOT } from "./workspace-ts-test-loader.mjs";

const readRepoFile = relPath => readFileSync(path.join(REPO_ROOT, relPath), "utf8");

test("StateBlock default 密度将无底框图标与标题同行排布，compact 保持横向图标盒", () => {
  const source = readRepoFile("packages/elves-ui/src/primitives/StateBlock.tsx");

  // 1. default 密度不再使用旧的 40x40 独立图标盒
  assert.doesNotMatch(source, /\bh-10 w-10 rounded-\[10px\]/, "StateBlock default 不得保留顶部独占一行的 40x40 图标盒");
  // 2. default 密度使用 inline-flex 同行容器包裹图标与标题，支持无 title 时与正文首行同行
  assert.match(source, /data-slot="state-block-head" className="inline-flex min-w-0 items-center justify-center gap-\[7px\]"/);
  assert.match(source, /data-slot="state-block-head" className="inline-flex max-w-\[380px\] min-w-0 items-start justify-center gap-\[7px\] text-left"/);
  assert.match(source, /\{defaultInlineIcon\}[\s\S]*?\{title\}/);
  // 3. compact 密度保持原有 30x30 横向图标盒与 flex-row 结构
  assert.match(source, /h-\[30px\] w-\[30px\] shrink-0 place-items-center rounded-\[8px\]/);
  // 4. 外层容器极简无框：无点阵、无外层边框/虚线框、无卡片底色与模糊光晕，背景图下也不铺矩形底
  assert.doesNotMatch(source, /elves-state-block-dots/, "StateBlock 不得挂载点阵底纹类名");
  assert.doesNotMatch(source, /relative isolate overflow-hidden border border-line/, "StateBlock 外层不得保留边框容器");
  assert.doesNotMatch(source, /border-dashed/, "StateBlock loading 态不得保留虚线框");
  assert.doesNotMatch(source, /blur-\[24px\]/, "StateBlock 不得保留模糊光晕云块");
  assert.match(source, /"relative bg-transparent"/, "StateBlock 外层必须保持透明无框背景");

  const uiCss = readRepoFile("packages/elves-ui/src/styles/workspace.css");
  assert.doesNotMatch(uiCss, /\.elves-state-block-dots/, "workspace.css 应清理无用的点阵底纹规则");
  const appCssNoComments = readRepoFile("apps/elves-workspace/src/styles/workspace-app.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(appCssNoComments, /\[data-kind\]\[data-density\]/, "自定义背景图下不得再给 StateBlock 铺设半透明矩形底");
  assert.doesNotMatch(appCssNoComments, /\[data-kind="loading"\]\[data-density\]/, "自定义背景图下不得再给 StateBlock loading 态铺设底色");
});

test("UnavailableFileCard 保留 48x56 独立格式图标盒，主会话历史失败态与视频错误保持图标同行对齐", () => {
  const unavailableSource = readRepoFile("apps/elves-workspace/src/workspace/reader/MediaLightboxDialogs.tsx");
  assert.doesNotMatch(unavailableSource, /h-\[72px\] w-\[72px\]/, "UnavailableFileCard 不得保留 72x72 图标盒");
  assert.match(unavailableSource, /viewBox="0 0 48 56"/, "UnavailableFileCard 须在标题上方展示 48x56 独立文件图标盒（LP-0364）");
  assert.match(unavailableSource, /file-unavailable-icon[\s\S]*?<text[\s\S]*?format \|\| "FILE"[\s\S]*?<h2[\s\S]*?暂不支持预览此文件/);

  const historyErrorSource = readRepoFile("apps/elves-workspace/src/workspace/conversation/ConversationPaneHelpers.tsx");
  assert.match(historyErrorSource, /data-slot="history-error-head" className="inline-flex max-w-\[420px\] items-start justify-center gap-2 text-left"/);
  assert.match(historyErrorSource, /h-\[1\.55em\][\s\S]*?<Icon name="errorCircle" size=\{18\} \/>/);

  for (const relPath of [
    "apps/elves-workspace/src/workspace/reader/FileVideoPreviewer.tsx",
    "apps/elves-workspace/src/workspace/media/SharedVideoLightbox.tsx",
  ]) {
    const videoSource = readRepoFile(relPath);
    assert.doesNotMatch(videoSource, /<Icon name="errorCircle" size=\{24\}/, `${relPath} 错误图标不得在顶部独占一行`);
    assert.match(videoSource, /inline-flex min-w-0 items-start justify-center gap-1\.5 text-left[\s\S]*?<Icon name="errorCircle" size=\{16\} \/>/);
  }
});

test("启动首屏 index.html 与 boot.css 将星轨彗星与加载文案同行居中且零内联样式/零 !important", () => {
  const html = readRepoFile("assets/harness/index.html");
  assert.match(
    html,
    /<div class="initial-loading-head">[\s\S]*?<svg class="initial-loading-spinner"[\s\S]*?<p id="initial-loading-status">正在加载工作区…<\/p>[\s\S]*?<\/div>/,
  );
  assert.doesNotMatch(html, /\bstyle=/, "index.html 须遵守严苛 CSP（style-src 'self'），禁止内联 style 属性");

  const sheet = loadHarnessCss();
  const headEntries = sheet.getDeclarationEntries(".initial-loading-head");
  assert.ok(headEntries.length > 0, "boot.css 必须包含 .initial-loading-head 规则");
  for (const entry of headEntries) {
    assert.equal(entry.important, false, `boot.css .initial-loading-head 禁止 !important: ${entry.prop}`);
  }
  assert.ok(
    headEntries.some(e => e.prop === "display" && e.value === "inline-flex"),
    "boot.css .initial-loading-head 须为 inline-flex",
  );
  assert.ok(
    headEntries.some(e => e.prop === "align-items" && e.value === "center"),
    "boot.css .initial-loading-head 须垂直居中对齐",
  );

  const reducedMotionRules = sheet.findRules(".initial-loading-spinner .elves-spinner-rotor", {
    media: "prefers-reduced-motion: reduce",
  });
  assert.ok(reducedMotionRules.length > 0, "boot.css 必须为首屏星轨彗星提供 prefers-reduced-motion: reduce 降级");
  const reducedEntries = reducedMotionRules.flatMap(rule => rule.declarations ?? []);
  assert.ok(
    reducedEntries.some(e => e.prop === "animation" && e.value === "none" && e.important === false),
    "boot.css prefers-reduced-motion 降级必须为 animation: none 且零 !important",
  );
});
