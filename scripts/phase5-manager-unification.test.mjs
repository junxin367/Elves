import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createWorkspaceSsrLoader } from "./fixtures/logic-parity-test-helpers.mjs";
import { findCalls, findJsxOpenings, getImportSources, getObjProp, getStaticStringValue, parseTsxFile, unwrapTsExpr, walkAst } from "./harness-ast.mjs";
import { loadHarnessCss, normalizeSelector, parseCss } from "./harness-css-helper.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const MANAGEMENT_ROOT = path.join(REPO_ROOT, "apps/elves-management");
const MANAGEMENT_SRC = path.join(MANAGEMENT_ROOT, "src");
const { getSsr: getUiSsr, closeSsr: closeUiSsr } = createWorkspaceSsrLoader(REPO_ROOT);

test.after(async () => {
  await closeUiSsr();
});

function getNamedImportsFromSource(program, sourceSpecifier) {
  const names = new Set();
  for (const stmt of program.body || []) {
    if (stmt.type !== "ImportDeclaration" || stmt.source?.value !== sourceSpecifier) continue;
    for (const spec of stmt.specifiers || []) {
      if (spec.type === "ImportSpecifier") {
        const imported = spec.imported?.name ?? spec.imported?.value;
        if (imported) names.add(imported);
      }
    }
  }
  return names;
}

function walkFiles(dir, ignoreDirs = new Set(["node_modules", "dist", ".git"])) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (ignoreDirs.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, ignoreDirs));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

test("F 组静态守卫：彻底清除 components/harness 17 文件适配层、孤立远程旧文件与 @harness-ui 残留", () => {
  const files = walkFiles(MANAGEMENT_ROOT);
  assert.ok(files.length > 0, "应扫描到 apps/elves-management 源码文件");

  // 1. 适配层目录与孤立旧文件全部彻底删除
  assert.equal(existsSync(path.join(MANAGEMENT_SRC, "components/harness")), false, "apps/elves-management/src/components/harness 目录必须彻底删除");
  for (const orphanRel of [
    "src/types/harness-ui.d.ts",
    "src/components/RemoteAccessScreen.tsx",
    "src/components/PrimaryRouteControls.tsx",
    "src/remote-access.css",
    "src/remote-access-types.ts",
  ]) {
    assert.equal(existsSync(path.join(MANAGEMENT_ROOT, orphanRel)), false, `孤立旧文件必须彻底删除：${orphanRel}`);
  }

  // 2. 全管理器源码与测试夹具零适配层/旧桥接引用
  const forbiddenPattern =
    /@harness-ui|virtual:harness-ui-components\.css|components\/harness|HarnessButton|HarnessIconButton|HarnessInput|HarnessUnitInput|HarnessActionInput|HarnessInputActionButton|HarnessSelect|HarnessSwitch|HarnessCheckbox|HarnessBadge|HarnessSegmented|HarnessStateBlock|HarnessTextarea|HarnessDateTimePicker|HarnessModalDialog|HarnessConfirmHost|HarnessToastViewport|CometSpinnerSvg|overlay-bridge|harness-bridge|RemoteAccessScreen|PrimaryRouteControls|remote-access\.css|remote-access-types/;

  const forbiddenMatches = [];
  for (const file of files) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, "/");
    if (!/\.(?:[cm]?[jt]sx?|css|json|html)$/.test(rel)) continue;
    const content = readFileSync(file, "utf8");
    const match = content.match(forbiddenPattern);
    if (match) {
      forbiddenMatches.push(`${rel}: 命中禁用符号 ${match[0]}`);
    }
  }
  assert.deepEqual(forbiddenMatches, [], `发现未清理的旧适配层或孤立文件引用：\n${forbiddenMatches.join("\n")}`);
});

test("F 组静态守卫：页面与测试夹具直接导入 @elves/ui 组件，且 danger-soft 变体直连单一真源", async () => {
  const appAst = parseTsxFile(path.join(MANAGEMENT_SRC, "ManagementApp.tsx"));
  const screensAst = parseTsxFile(path.join(MANAGEMENT_SRC, "management-screens.tsx"));
  const fixtureAst = parseTsxFile(path.join(MANAGEMENT_ROOT, "scripts/manager-fixture.jsx"));

  const appImports = getNamedImportsFromSource(appAst.program, "@elves/ui");
  for (const symbol of ["Button", "ConfirmDialog", "StateBlock", "ToastProvider", "ToastViewport", "showToast"]) {
    assert.equal(appImports.has(symbol), true, `ManagementApp.tsx 必须直接从 @elves/ui 导入 ${symbol}`);
  }

  const screensImports = getNamedImportsFromSource(screensAst.program, "@elves/ui");
  for (const symbol of [
    "ActionInput",
    "ActionInputButton",
    "Badge",
    "Button",
    "Checkbox",
    "ContainerDialog",
    "DialogBackdrop",
    "DialogClose",
    "DialogPopup",
    "DialogPortal",
    "DialogRoot",
    "DialogTitle",
    "DialogViewport",
    "Input",
    "Segmented",
    "Select",
    "StateBlock",
    "Switch",
    "Textarea",
    "UnitInput",
  ]) {
    assert.equal(screensImports.has(symbol), true, `management-screens.tsx 必须直接从 @elves/ui 导入 ${symbol}`);
  }
  assert.equal(getImportSources(fixtureAst.program).includes("@elves/ui"), true, "manager-fixture.jsx 必须直接从 @elves/ui 导入组件");

  // 实测 @elves/ui Button 单一真源 buttonVariants({ variant: "danger-soft" }) 运行时返回值（对齐 6072e9be6 shared-ui.css）
  const ssr = await getUiSsr();
  const buttonMod = await ssr.ssrLoadModule(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Button.tsx"));
  const dangerSoftTokens = new Set(
    String(buttonMod.buttonVariants({ variant: "danger-soft" }))
      .split(/\s+/)
      .filter(Boolean),
  );
  assert.equal(dangerSoftTokens.has("border-[color-mix(in_srgb,var(--danger)_45%,transparent)]"), true, "danger-soft 边框必须为 45% danger 混色");
  assert.equal(dangerSoftTokens.has("bg-[color-mix(in_srgb,var(--danger)_12%,transparent)]"), true, "danger-soft 底色必须为 12% danger 混色");
  assert.equal(
    dangerSoftTokens.has("hover:enabled:bg-[color-mix(in_srgb,var(--danger)_20%,transparent)]"),
    false,
    "用户要求（2026-12-21）：danger-soft 去除悬停背景变化",
  );
  assert.equal(
    [...dangerSoftTokens].some(tok => tok.startsWith("hover:")),
    false,
    "用户要求（2026-12-21）：danger-soft 不得包含 hover: 背景变化类",
  );
  assert.equal(dangerSoftTokens.has("active:enabled:bg-[color-mix(in_srgb,var(--danger)_26%,transparent)]"), true, "danger-soft 按压色必须为 26% danger 混色");
  assert.equal(dangerSoftTokens.has("text-danger"), true, "danger-soft 文字色必须使用 text-danger");
});

test("F 组构建与依赖配置：package.json 依赖 @elves/ui、vite.config.ts 无虚拟 CSS 插件并去重 React 与分包", () => {
  const pkg = JSON.parse(readFileSync(path.join(MANAGEMENT_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies?.["@elves/ui"], "*", "package.json dependencies 必须声明 @elves/ui: *");

  const tsconfig = JSON.parse(readFileSync(path.join(MANAGEMENT_ROOT, "tsconfig.json"), "utf8"));
  assert.equal(tsconfig.compilerOptions?.paths?.["@harness-ui/*"], undefined, "tsconfig.json 必须删除 @harness-ui/* 映射");
  assert.ok(tsconfig.compilerOptions?.paths?.["@elves/ui"], "tsconfig.json 应配置 @elves/ui 源码路径映射");

  const viteConfig = readFileSync(path.join(MANAGEMENT_ROOT, "vite.config.ts"), "utf8");
  assert.equal(viteConfig.includes("harnessSharedStylesPlugin"), false, "vite.config.ts 不得保留 harnessSharedStylesPlugin");
  assert.equal(viteConfig.includes("HARNESS_UI_DIR"), false, "vite.config.ts 不得保留 HARNESS_UI_DIR");
  assert.equal(viteConfig.includes("shared-ui.css"), false, "vite.config.ts 不得再读取 shared-ui.css");
  assert.match(viteConfig, /dedupe:\s*\[\s*["']react["']\s*,\s*["']react-dom["']\s*\]/, "vite.config.ts 必须配置 resolve.dedupe 去重 react/react-dom");
  assert.match(viteConfig, /codeSplitting/, "vite.config.ts 必须配置 Rolldown codeSplitting 消除 >500kB chunk warning");
  assert.match(viteConfig, /vendor-react/, "vite.config.ts 必须拆分 vendor-react chunk");
  assert.match(viteConfig, /vendor-baseui/, "vite.config.ts 必须拆分 vendor-baseui chunk");

  const buildScript = readFileSync(path.join(MANAGEMENT_ROOT, "scripts/build-frontend.mjs"), "utf8");
  assert.equal(buildScript.includes("assets/harness/ui"), false, "build-frontend.mjs 不得继续监控旧 assets/harness/ui");
  assert.equal(buildScript.includes("shared-ui.css"), false, "build-frontend.mjs 不得继续监控 shared-ui.css");
  assert.equal(buildScript.includes("packages/elves-ui/src"), true, "build-frontend.mjs 必须追踪 packages/elves-ui/src 指纹");
});

test("F 组根应用装配：ManagementApp 直连 @elves/ui 样式、三页结构、useLayoutEffect 同步主题并挂载 ToastProvider / ConfirmDialog", () => {
  const { program } = parseTsxFile(path.join(MANAGEMENT_SRC, "ManagementApp.tsx"));
  const importSources = getImportSources(program);
  const stylesIdx = importSources.indexOf("./styles.css");
  const uiStyleIdx = importSources.indexOf("@elves/ui/styles/workspace.css");
  const themeIdx = importSources.indexOf("./manager-theme.css");
  const managementIdx = importSources.indexOf("./management.css");

  assert.ok(stylesIdx >= 0 && uiStyleIdx > stylesIdx, "ManagementApp.tsx 应在 styles.css 后导入 @elves/ui/styles/workspace.css");
  assert.ok(themeIdx > uiStyleIdx, "manager-theme.css 必须位于 @elves/ui/styles/workspace.css 之后以完成主题变量映射");
  assert.ok(managementIdx > themeIdx, "management.css 业务覆写必须位于最后");

  assert.equal(getNamedImportsFromSource(program, "@elves/ui").has("TooltipProvider"), false, "ManagementApp.tsx 不得导入未使用的 TooltipProvider");
  assert.equal(findJsxOpenings(program, "TooltipProvider").length, 0, "ManagementApp.tsx 不得包装未使用的 TooltipProvider");

  const hasThemeLayoutEffect = findCalls(program, "useLayoutEffect").some(call => {
    const cb = call.arguments?.[0];
    return findCalls(cb, "document.documentElement.classList.toggle").some(toggleCall => getStaticStringValue(toggleCall.arguments?.[0]) === "dark");
  });
  assert.equal(hasThemeLayoutEffect, true, "ManagementApp.tsx 必须用 useLayoutEffect 同步 html 主题类避免首帧 Portal 闪暗");

  for (const tag of ["ToastProvider", "ConfirmDialog", "ToastViewport"]) {
    assert.ok(findJsxOpenings(program, tag).length > 0, `ManagementApp.tsx 必须直接挂载 @elves/ui ${tag}`);
  }
  assert.equal(
    findCalls(program, "invoke").some(call => getStaticStringValue(call.arguments?.[0]) === "manager_command"),
    true,
    "必须完整保留 Tauri manager_command 契约",
  );

  const navPageIds = [];
  walkAst(program, node => {
    if (node.type !== "VariableDeclarator" || node.id?.type !== "Identifier" || node.id.name !== "navItems") return;
    const init = unwrapTsExpr(node.init);
    if (init?.type !== "ArrayExpression") return;
    for (const el of init.elements || []) {
      const idProp = getObjProp(el, "id");
      const idVal = getStaticStringValue(idProp?.value);
      if (idVal) navPageIds.push(idVal);
    }
  });
  assert.deepEqual(navPageIds, ["relay", "localProxy", "compaction"], "独立代理管理器必须保留既有三页导航且不得引入远程会话或会话管理页");
});

test("F 组主题映射：manager-theme.css 完整映射浅/深色 @elves/ui 语义令牌、窄屏收缩公式与 .ui-state-stage 4:6 舞台", () => {
  const themeCss = readFileSync(path.join(MANAGEMENT_SRC, "manager-theme.css"), "utf8");
  const themeSheet = parseCss(themeCss, { source: "apps/elves-management/src/manager-theme.css" });

  const requiredBothThemes = [
    "--bg",
    "--side",
    "--appearance-card-bg",
    "--composer-bg",
    "--composer-hover",
    "--control-bg",
    "--control-hover",
    "--hover",
    "--line",
    "--line-heavy",
    "--scrollbar-thumb",
    "--scrollbar-thumb-hover",
    "--text",
    "--text-secondary",
    "--muted",
    "--focus-ring",
    "--tooltip-bg",
    "--tooltip-text",
    "--danger",
    "--danger-text",
    "--danger-solid",
    "--green",
    "--green-text",
    "--warning",
    "--warning-text",
    "--info",
    "--accent-solid",
    "--accent-text",
    "--on-accent",
    "--button-bg",
    "--button-text",
    "--notice-bg",
    "--notice-text",
    "--notice-border",
    "--notice-error-bg",
    "--notice-error-text",
    "--notice-error-border",
    "--menu-shadow",
  ];

  for (const token of requiredBothThemes) {
    assert.ok(themeSheet.getDeclarationValue(":root", token), `深色主题（:root）缺少映射令牌 ${token}`);
    assert.ok(themeSheet.getDeclarationValue(".light", token), `浅色主题（.light）缺少映射令牌 ${token}`);
  }

  for (const rootOnlyToken of ["--spacing", "--safe-area-top", "--z-overlay", "--z-menu", "--layer-modal", "--layer-toast"]) {
    assert.ok(themeSheet.getDeclarationValue(":root", rootOnlyToken), `:root 缺少层级/布局令牌 ${rootOnlyToken}`);
  }
  assert.equal(
    themeSheet.getDeclarationValue(":root", "--spacing"),
    "4px",
    "manager-theme.css 必须锁定 --spacing: 4px 对齐 14px 根字号下的 @elves/ui 像素高度",
  );
  assert.equal(themeSheet.getDeclarationValue(":root", "--layer-modal"), "20000", "manager-theme.css 必须显式声明 --layer-modal: 20000 消除循环引用");
  assert.equal(themeSheet.getDeclarationValue(":root", "--z-modal-menu"), "20050", "manager-theme.css 必须显式声明 --z-modal-menu: 20050");
  assert.equal(themeSheet.getDeclarationValue(":root", "--z-modal-tooltip"), "20100", "manager-theme.css 必须显式声明 --z-modal-tooltip: 20100");

  // 校验 360px～760px 窄屏连续线性收缩变量对齐 6072e9be6 shared-ui.css
  for (const responsiveToken of ["--ui-narrow-unit", "--ui-control-pad-x", "--ui-control-gap-tight", "--ui-select-gap"]) {
    const val = themeSheet.getDeclarationValue(":root", responsiveToken) ?? "";
    assert.match(val, /clamp\(360px,\s*100vw,\s*760px\)/, `${responsiveToken} 必须保留 360px～760px 连续线性收缩公式`);
  }

  assert.equal(themeSheet.hasDeclaration(".ui-state-stage", "display", "flex"), true, "manager-theme.css 必须提供 .ui-state-stage flex 舞台");
  assert.equal(themeSheet.hasDeclaration(".ui-state-stage::before", "flex", "4 0 0"), true, ".ui-state-stage 上留白应占 4 份");
  assert.equal(themeSheet.hasDeclaration(".ui-state-stage::after", "flex", "6 0 0"), true, ".ui-state-stage 下留白应占 6 份");

  // 未分层 Segmented 对比度修正位于 @layer components 之外
  const layerCloseIdx = themeCss.indexOf("}\n\n/* 代理管理器分段切换器");
  assert.ok(layerCloseIdx > 0, '[role="tablist"] 覆写必须位于 @layer components 之外以高于 Tailwind @layer utilities');
  assert.match(
    themeCss.slice(layerCloseIdx),
    /\.light\s+\[role="tablist"\]\s*\{[\s\S]*--control-bg:\s*hsl\(var\(--card\)\)/,
    "浅色分段器必须区分轨道与激活滑块色",
  );
});

test("F 组运行时与跨包层级回归：Switch 禁用态选择器、overlayObserver 协调、Tooltip Esc 礼让与 z-index 派生", async () => {
  const stylesPath = path.join(MANAGEMENT_SRC, "styles.css");
  const stylesSheet = parseCss(readFileSync(stylesPath, "utf8"), { source: "apps/elves-management/src/styles.css" });
  const hasOldSwitch = stylesSheet.allRules.some(rule => rule.selectors.some(sel => sel.includes(".ui-switch")));
  assert.equal(hasOldSwitch, false, "styles.css 不得再依赖已删除的旧 .ui-switch 包装类");

  const expectedDisabledSel = normalizeSelector('.proxy-inline-toggle:has([role="switch"]:is(:disabled, [data-disabled], [aria-disabled="true"]))');
  const hasDisabledSwitchSel = stylesSheet.allRules.some(rule => rule.selectors.some(sel => normalizeSelector(sel).includes(expectedDisabledSel)));
  assert.equal(hasDisabledSwitchSel, true, "禁用态开关外层标签须同时兼容 :disabled、data-disabled 与 aria-disabled");

  const ssr = await getUiSsr();
  const runtimeMod = await ssr.ssrLoadModule(path.join(MANAGEMENT_SRC, "lib/manager-runtime.ts"));

  // 1) 实测宿主引用计数：StrictMode 双挂载期间卸载其一不得误拒挂起确认请求，全部卸载后在微任务取消
  const releaseHost1 = runtimeMod.registerConfirmHost();
  const releaseHost2 = runtimeMod.registerConfirmHost();
  let host1Released = false;
  let host2Released = false;
  try {
    const confirmPromise = runtimeMod.requestConfirm("标题", "内容", "确认");
    releaseHost1();
    host1Released = true;
    await Promise.resolve();
    let settled = false;
    void confirmPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    assert.equal(settled, false, "StrictMode 双挂载下卸载单个宿主不得误拒首帧确认请求");
    releaseHost2();
    host2Released = true;
    assert.equal(await confirmPromise, false, "全部确认宿主卸载后挂起请求应兜底取消为 false");
  } finally {
    if (!host1Released) releaseHost1();
    if (!host2Released) releaseHost2();
  }

  // 2) 实测 Tooltip Esc 礼让
  const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    let tooltipOpen = true;
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: { querySelector: sel => (tooltipOpen && sel === '[role="tooltip"]' ? {} : null) },
    });
    assert.equal(runtimeMod.shouldDeferEscapeToTooltip({ reason: "escape-key" }), true, "存在活跃 tooltip 时 Esc 必须礼让");
    tooltipOpen = false;
    assert.equal(runtimeMod.shouldDeferEscapeToTooltip({ reason: "escape-key" }), false, "无活跃 tooltip 时 Esc 正常消费");
    assert.equal(
      runtimeMod.shouldDeferEscapeToTooltip({ reason: "escape-key", event: { defaultPrevented: true } }),
      true,
      "已被 defaultPrevented 的 Esc 必须礼让",
    );
  } finally {
    if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
    else delete globalThis.document;
  }

  // 3) 实测浮层清理异常隔离与注销
  let secondCleanupRan = false;
  const unregisterBad = runtimeMod.registerFloatingOverlayDismiss(() => {
    throw new Error("boom");
  });
  const unregisterGood = runtimeMod.registerFloatingOverlayDismiss(() => {
    secondCleanupRan = true;
  });
  try {
    assert.doesNotThrow(() => runtimeMod.dismissFloatingOverlays(), "单个浮层清理异常不得向外抛出阻断模态窗");
    assert.equal(secondCleanupRan, true, "单个浮层清理抛错后其余浮层清理仍必须执行");
  } finally {
    unregisterBad();
    unregisterGood();
  }

  // 4) AST 校验 installManagerRuntime 经 @elves/ui registerOverlayObserver 并在模态窗打开时调用 ensureTopmostDialogFocused
  const { program: runtimeProgram } = parseTsxFile(path.join(MANAGEMENT_SRC, "lib/manager-runtime.ts"));
  assert.equal(
    getNamedImportsFromSource(runtimeProgram, "@elves/ui").has("registerOverlayObserver"),
    true,
    "manager-runtime.ts 必须从 @elves/ui 导入 registerOverlayObserver",
  );
  const observerCalls = findCalls(runtimeProgram, "registerOverlayObserver");
  assert.ok(observerCalls.length > 0, "manager-runtime.ts 必须调用 registerOverlayObserver 监听弹窗与浮层");
  const onOpenCallsEnsureFocus = observerCalls.some(call => {
    const onOpenProp = getObjProp(call.arguments?.[0], "onOpen");
    const hasMethodFn = onOpenProp && (onOpenProp.method ? onOpenProp.value : unwrapTsExpr(onOpenProp.value));
    return Boolean(hasMethodFn && findCalls(hasMethodFn, "ensureTopmostDialogFocused").length > 0);
  });
  assert.equal(onOpenCallsEnsureFocus, true, "manager-runtime.ts 必须在模态窗打开清理浮层后确保最顶层弹窗持有焦点");

  // 5) 跨包 z-index 派生层级回归（CSS 编译产物 + OverlayLayerContext 实际运行时返回类名）
  const islandsCssPath = path.join(REPO_ROOT, "assets/harness/app/workspace-islands.css");
  if (existsSync(islandsCssPath)) {
    const islandsSheet = loadHarnessCss(islandsCssPath);
    const modalMenuDecl = islandsSheet.getDeclarationValue(":root", "--z-modal-menu") ?? "";
    const modalTooltipDecl = islandsSheet.getDeclarationValue(":root", "--z-modal-tooltip") ?? "";
    assert.match(modalMenuDecl, /^calc\(var\(--z-modal,\s*500\)\s*\+\s*20\)$/, "编译产物 --z-modal-menu 必须基于 --z-modal 动态派生");
    assert.match(modalTooltipDecl, /^calc\(var\(--z-modal,\s*500\)\s*\+\s*40\)$/, "编译产物 --z-modal-tooltip 必须基于 --z-modal 动态派生");
  }

  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const overlayCtxMod = await ssr.ssrLoadModule(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/OverlayLayerContext.tsx"));
  let capturedClasses = null;
  function Probe() {
    capturedClasses = overlayCtxMod.useOverlayZIndex();
    return null;
  }
  renderToStaticMarkup(React.createElement(overlayCtxMod.OverlayLayerProvider, { inModal: true }, React.createElement(Probe)));
  assert.ok(capturedClasses && capturedClasses.inModal === true, "OverlayLayerProvider(inModal=true) 应返回模态层 z-index 类");
  const normalizeZ = value => String(value || "").replace(/\s+/g, "");
  for (const field of ["menu", "submenu", "nestedSelect", "tooltip"]) {
    const normalized = normalizeZ(capturedClasses[field]);
    assert.ok(typeof capturedClasses[field] === "string" && normalized.length > 0, `MODAL_OVERLAY_Z_CLASSES.${field} 必须非空有效`);
    assert.equal(normalized.includes("var(--z-modal-menu,520)"), false, `MODAL_OVERLAY_Z_CLASSES.${field} 不得写死字面量 var(--z-modal-menu,520)`);
    assert.equal(normalized.includes("var(--z-modal-tooltip,540)"), false, `MODAL_OVERLAY_Z_CLASSES.${field} 不得写死字面量 var(--z-modal-tooltip,540)`);
  }
  assert.equal(normalizeZ(capturedClasses.menu).includes("calc(var(--z-modal,500)+20)"), true, "MODAL_OVERLAY_Z_CLASSES 必须从 --z-modal 派生 menu 层级");
  assert.equal(
    normalizeZ(capturedClasses.submenu).includes("calc(var(--z-modal-menu,calc(var(--z-modal,500)+20))+5)"),
    true,
    "MODAL_OVERLAY_Z_CLASSES 必须从 --z-modal 派生 submenu 层级",
  );
  assert.equal(
    normalizeZ(capturedClasses.nestedSelect).includes("calc(var(--z-modal-menu,calc(var(--z-modal,500)+20))+10)"),
    true,
    "MODAL_OVERLAY_Z_CLASSES 必须从 --z-modal 派生 nestedSelect 层级",
  );
  assert.equal(normalizeZ(capturedClasses.tooltip).includes("calc(var(--z-modal,500)+40)"), true, "MODAL_OVERLAY_Z_CLASSES 必须从 --z-modal 派生 tooltip 层级");
});
