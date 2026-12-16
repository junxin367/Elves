// 真实无头 Chromium 浏览器端到端验收：
// 1. 恢复并对齐原 menu-search-ime.test.mjs 验收口径：验证 @elves/ui Select / PopoverMenu 中文输入法（IME）组字期间不提前筛选、
//    Esc 不误关闭弹层、compositionend 上屏立即按项目名匹配（searchLabelOnly 不命中路径 description）、搜索框锁存且无宽度跳动；
// 2. 验证模型菜单非 searchLabelOnly 搜索与 250~350px 宽度约束；
// 3. 验证 W-10/15/16/20/21/22/24/30 与 UI-003 在真实浏览器 DOM 与样式引擎下的运行时行为。
import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { CdpClient, waitForPageCondition } from "./harness-browser-cdp.mjs";
import { findHeadlessBrowserExecutable, launchHeadlessBrowserProcess } from "./harness-browser-launcher.mjs";
import { DEFAULT_HARNESS_MIME_TYPES, serveHarnessStaticAsset } from "./harness-browser-static-server.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const HARNESS_ROOT = path.join(REPO_ROOT, "assets", "harness");
const UI_SRC_ROOT = path.join(REPO_ROOT, "packages", "elves-ui", "src");

const VIRTUAL_ENTRY_ID = "\0virtual:menu-search-ime-entry.tsx";
const VIRTUAL_ENTRY_CODE = `
import "@elves/ui/styles/workspace.css";
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Button,
  FileIcon,
  GlobalTextContextMenu,
  MenuButton,
  PopoverMenu,
  Select,
  Spinner,
  Switch,
  TooltipProvider,
  clearMobileScreenRoutes,
  installInputModalityAndF5Guards,
  stripRelatedReturnToParent,
} from "@elves/ui";

const PROJECTS = [
  { id: "p-zero", name: "ZeroOne", roots: ["E:\\\\code\\\\junes\\\\github\\\\ZeroOne"] },
  { id: "p-sc-1", name: "sc_code", roots: ["E:\\\\code\\\\junes\\\\github\\\\sc_code"] },
  { id: "p-sc-2", name: "sc_code", roots: ["D:\\\\code\\\\sc\\\\sc_code"] },
  { id: "p-cpp", name: "CodexPlusPlus", roots: ["E:\\\\code\\\\junes\\\\github\\\\CodexPlusPlus"] },
  { id: "p-meteo", name: "MeteoAlpha", roots: ["E:\\\\code\\\\junes\\\\github\\\\MeteoAlpha"] },
  { id: "p-hdoss", name: "hdoss", roots: ["D:\\\\code\\\\hd\\\\hd_code\\\\web\\\\hdoss"] },
  { id: "p-gitnest", name: "GitNest", roots: ["E:\\\\code\\\\junes\\\\github\\\\GitNest"] },
  { id: "p-ws", name: "workspace", roots: ["E:\\\\code\\\\junes\\\\github\\\\workspace"] },
  { id: "p-pal", name: "pal-mcp-server", roots: ["E:\\\\code\\\\junes\\\\github\\\\pal-mcp-server"] },
];

const PROJECT_OPTIONS = [
  {
    value: "",
    label: "不在项目中工作",
    pinned: true,
    excludeFromSearchThreshold: true,
  },
  ...PROJECTS.map(p => ({
    value: p.id,
    label: p.name,
    description: p.roots[0],
  })),
];

const MODEL_OPTIONS = [
  { value: "m1", label: "GPT 5.4", description: "主力推理", keywords: ["gpt-5.4-pro"] },
  { value: "m2", label: "Claude Opus", description: "深度写作", keywords: ["claude-opus-4-6"] },
];

const INITIAL_POPOVER_ITEMS = Array.from({ length: 12 }, (_, idx) => ({
  id: \`item-\${idx + 1}\`,
  label: idx === 4 ? "Alpha Target" : \`操作项 \${idx + 1}\`,
  description: idx === 4 ? "行内说明文本" : \`第 \${idx + 1} 项描述\`,
  descriptionPlacement: idx === 4 ? ("inline" as const) : ("below" as const),
  selected: idx === 4,
}));

function TestApp() {
  const [projectOpen, setProjectOpen] = useState(true);
  const [projectVal, setProjectVal] = useState("");
  const [modelOpen, setModelOpen] = useState(false);
  const [modelVal, setModelVal] = useState("m1");
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [popoverItems, setPopoverItems] = useState(INITIAL_POPOVER_ITEMS);
  const [triState, setTriState] = useState<boolean | null>(null);
  const [folderExpanded, setFolderExpanded] = useState(false);
  const [pasteLog, setPasteLog] = useState<string[]>([]);

  React.useEffect(() => {
    const disposeGuards = installInputModalityAndF5Guards();
    (window as unknown as Record<string, unknown>).__uiHarness = {
      setProjectOpen,
      setModelOpen,
      setPopoverOpen,
      setFolderExpanded,
      refreshPopoverItems: () => {
        setPopoverItems(prev => [
          { id: "item-new-top", label: "新增置顶动态项", description: "动态更新插入" },
          ...prev,
        ]);
      },
      getProjectVal: () => projectVal,
      getTriState: () => triState,
      getPasteLog: () => pasteLog,
      clearMobileScreenRoutes,
      stripRelatedReturnToParent,
    };
    return () => disposeGuards();
  }, [pasteLog, projectVal, triState]);

  return (
    <TooltipProvider>
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <Select
            id="project-select"
            ariaLabel="新会话项目"
            options={PROJECT_OPTIONS}
            value={projectVal}
            onValueChange={v => setProjectVal(v)}
            open={projectOpen}
            onOpenChange={setProjectOpen}
            searchMode="auto"
            searchLabelOnly
            searchPlaceholder="搜索项目名称"
            searchLabel="搜索项目名称"
            menuWidth={400}
            menuClassName="project-picker-popup"
          />

          <Select
            id="model-select"
            ariaLabel="选择模型"
            options={MODEL_OPTIONS}
            value={modelVal}
            onValueChange={v => setModelVal(v)}
            open={modelOpen}
            onOpenChange={setModelOpen}
            searchMode="on"
            searchPlaceholder="搜索模型"
            searchLabel="搜索模型"
            menuWidth="model"
            menuClassName="model-picker-popup"
          />

          <PopoverMenu
            open={popoverOpen}
            onOpenChange={setPopoverOpen}
            title="这是一个用于测试窄屏单行省略的 Codex 权限标题"
            help={{ label: "了解更多", href: "https://example.com/help" }}
            popupHelpAfterTitle
            note="权限说明位于选项上方"
            notePosition="top"
            searchMode="on"
            searchPlaceholder="搜索操作"
            menuWidth={260}
            className="codex-header-popup"
            items={popoverItems}
            footer={<MenuButton label="居中底部操作" />}
            trigger={<Button id="popover-trigger">打开弹层</Button>}
          />
        </div>

        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <Switch
            id="tristate-switch"
            aria-label="钩子开关"
            checked={triState === true}
            indeterminate={triState === null}
            onCheckedChange={next => setTriState(next)}
          />
          <Button id="modality-btn" variant="secondary">焦点按钮</Button>
          <span id="spinners-wrap" style={{ display: "inline-flex", gap: 8 }}>
            <Spinner id="spinner-a" size={16} />
            <Spinner id="spinner-b" size={16} />
          </span>
          <span id="file-icons-wrap" style={{ display: "inline-flex", gap: 8 }}>
            <FileIcon id="icon-ts" path="src/app.ts" />
            <FileIcon id="icon-tab-ts" path="src/app.ts" tab />
            <FileIcon id="icon-pkg" path="Cargo.toml" />
            <FileIcon id="icon-folder" folder expanded={folderExpanded} />
          </span>
        </div>

        <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
          <input id="editable-input" type="text" defaultValue="hello world" />
          <p id="selectable-paragraph" style={{ margin: 0, userSelect: "text" }}>可选中的正文测试文本</p>
          <div id="blank-non-text" style={{ width: 80, height: 32 }}></div>
        </div>

        <GlobalTextContextMenu
          onPaste={async ({ element }) => {
            setPasteLog(prev => [...prev, element.id || element.tagName]);
            return { handled: true };
          }}
        />
      </div>
    </TooltipProvider>
  );
}

const stage = document.getElementById("stage");
if (stage) {
  createRoot(stage).render(<TestApp />);
}
`;

async function buildUiFixtureRoutes() {
  const result = await build({
    root: REPO_ROOT,
    configFile: false,
    logLevel: "error",
    plugins: [
      {
        name: "virtual-menu-search-ime-entry",
        resolveId(id) {
          if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_ID;
          return null;
        },
        load(id) {
          if (id === VIRTUAL_ENTRY_ID) return VIRTUAL_ENTRY_CODE;
          return null;
        },
      },
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: [
        { find: /^@elves\/ui\/styles\/(.*)$/, replacement: `${path.join(UI_SRC_ROOT, "styles")}/$1` },
        { find: "@elves/ui", replacement: path.join(UI_SRC_ROOT, "index.ts") },
      ],
    },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: {
      write: false,
      minify: false,
      cssCodeSplit: false,
      rolldownOptions: {
        input: VIRTUAL_ENTRY_ID,
        output: {
          format: "es",
          entryFileNames: "fixture.js",
          assetFileNames: assetInfo => (assetInfo.names?.some(name => name.endsWith(".css")) ? "fixture.css" : "assets/[name]-[hash][extname]"),
        },
      },
    },
  });

  const outputs = Array.isArray(result) ? result.flatMap(item => item.output) : result.output;
  const routes = Object.create(null);
  let hasCss = false;
  for (const file of outputs) {
    if (file.fileName === "fixture.css") hasCss = true;
    const contentType = DEFAULT_HARNESS_MIME_TYPES[path.extname(file.fileName)] ?? "application/octet-stream";
    routes[`/${file.fileName}`] = { contentType, body: file.type === "chunk" ? file.code : file.source };
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <link rel="stylesheet" href="/style.css">
  ${hasCss ? '<link rel="stylesheet" href="/fixture.css">' : ""}
</head>
<body style="padding:24px">
  <div id="stage"></div>
  <script type="module" src="/fixture.js"></script>
</body>
</html>`;
  routes["/__menu-search-ime-fixture.html"] = { contentType: "text/html; charset=utf-8", body: html };
  return routes;
}

async function startFixtureServer(routes) {
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const entry = routes[urlPath];
    if (entry) {
      res.writeHead(200, { "content-type": entry.contentType });
      res.end(entry.body);
      return;
    }
    await serveHarnessStaticAsset(res, urlPath, { assetRoot: HARNESS_ROOT });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test("真实无头 Chromium 验收：@elves/ui 中文输入法上屏触发搜索、项目仅按名称匹配及通用组件规格回归", async t => {
  const executable = await findHeadlessBrowserExecutable();
  if (!executable) {
    t.skip("本机未检测到 Chromium/Edge，跳过真实浏览器验证");
    return;
  }

  const routes = await buildUiFixtureRoutes();
  const server = await startFixtureServer(routes);
  let browser = null;
  let cdp = null;

  try {
    browser = await launchHeadlessBrowserProcess({
      executablePath: executable,
      prefix: "elves-menu-search-ime-",
      windowSize: "1280,860",
    });
    cdp = new CdpClient(browser.pageWsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Page.navigate", { url: `${server.baseUrl}/__menu-search-ime-fixture.html` });
    await waitForPageCondition(cdp, `Boolean(document.querySelector(".project-picker-popup input.menu-search"))`, { timeoutMs: 8000 });

    const mounted = await cdp.eval(`(() => {
      const popup = document.querySelector(".project-picker-popup");
      const input = popup.querySelector("input.menu-search");
      window.__imeEvents = [];
      for (const evt of ["compositionstart", "compositionupdate", "compositionend", "input", "keydown"]) {
        input.addEventListener(evt, e => {
          window.__imeEvents.push({
            type: e.type,
            value: input.value,
            data: "data" in e ? e.data : undefined,
            isComposing: "isComposing" in e ? e.isComposing : undefined,
            key: "key" in e ? e.key : undefined,
          });
        });
      }
      input.focus();
      const readRegularLabels = () => Array.from(
        document.querySelectorAll(".project-picker-popup [role='option'][data-value]"),
        el => ({ value: el.getAttribute("data-value"), name: el.querySelector(".menu-item-name")?.textContent || "" })
      ).filter(item => item.value !== "").map(item => item.name);
      window.__readProjectLabels = readRegularLabels;
      return {
        placeholder: input.placeholder,
        focused: document.activeElement === input,
        initialCount: readRegularLabels().length,
        initialWidth: Math.round(popup.getBoundingClientRect().width),
      };
    })()`);

    assert.equal(mounted.placeholder, "搜索项目名称");
    assert.equal(mounted.focused, true);
    assert.equal(mounted.initialCount, 9);

    // 1) 输入法组字期间（compositionstart + imeSetComposition）不提前筛选
    await cdp.send("Input.imeSetComposition", { text: "git", selectionStart: 3, selectionEnd: 3 });
    const duringIme = await cdp.eval(`({
      value: document.querySelector(".project-picker-popup input.menu-search").value,
      labels: window.__readProjectLabels(),
    })`);
    assert.equal(duringIme.value, "git");
    assert.equal(duringIme.labels.length, 9, "输入法尚未上屏时不应提前筛选");

    // 2) 输入法直接上屏（不额外按空格），触发 compositionend 后立即按项目名筛选，且搜索框保持锁存、弹层宽度零跳动
    await cdp.send("Input.insertText", { text: "git" });
    await waitForPageCondition(cdp, `window.__readProjectLabels().length === 1`, {
      timeoutMs: 3000,
      onTimeout: async () => {
        const snap = await cdp.eval(`(() => {
          const input = document.querySelector(".project-picker-popup input.menu-search");
          return {
            hasInput: Boolean(input),
            value: input?.value,
            labels: window.__readProjectLabels?.(),
            events: window.__imeEvents,
          };
        })()`);
        return JSON.stringify(snap);
      },
    });
    const afterCommit = await cdp.eval(`(() => {
      const popup = document.querySelector(".project-picker-popup");
      const input = popup.querySelector("input.menu-search");
      return {
        value: input.value,
        labels: window.__readProjectLabels(),
        searchStillVisible: Boolean(input),
        widthAfterFilter: Math.round(popup.getBoundingClientRect().width),
      };
    })()`);
    assert.equal(afterCommit.value, "git");
    assert.deepEqual(afterCommit.labels, ["GitNest"], "上屏 git 后必须只命中项目名含 git 的 GitNest，不得匹配 github 路径 description");
    assert.equal(afterCommit.searchStillVisible, true, "自动搜索在筛选减少到 1 项后仍应锁存保留搜索框");
    assert.equal(afterCommit.widthAfterFilter, mounted.initialWidth, "搜索筛选后弹层宽度不得跳动");

    // 3) 再补一个空格也不应命中 github 路径项目
    await cdp.send("Input.insertText", { text: " " });
    const afterSpace = await cdp.eval(`({
      value: document.querySelector(".project-picker-popup input.menu-search").value,
      labels: window.__readProjectLabels(),
    })`);
    assert.equal(afterSpace.value, "git ");
    assert.deepEqual(afterSpace.labels, ["GitNest"]);

    // 3b) 再次组字期间按下 Esc：不误关闭弹层，且随后继续上屏不会因组字状态残留而锁死筛选
    await cdp.eval(`document.querySelector(".project-picker-popup button[aria-label='清除搜索']")?.click()`);
    await waitForPageCondition(cdp, `window.__readProjectLabels().length === 9`, { timeoutMs: 3000 });
    await cdp.send("Input.imeSetComposition", { text: "codex", selectionStart: 5, selectionEnd: 5 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    const stillOpenDuringIme = await cdp.eval(`Boolean(document.querySelector(".project-picker-popup input.menu-search"))`);
    assert.equal(stillOpenDuringIme, true, "中文 IME 组字期间按下 Esc 不得关闭项目选择弹层");
    await cdp.send("Input.insertText", { text: "codex" });
    await waitForPageCondition(cdp, `window.__readProjectLabels().length === 1`, { timeoutMs: 3000 });
    const afterEscRecover = await cdp.eval(`window.__readProjectLabels()`);
    assert.deepEqual(afterEscRecover, ["CodexPlusPlus"], "组字期间按 Esc 后再输入必须立即恢复筛选不锁死");

    // 4) 非 searchLabelOnly 的模型菜单支持按 keywords/description 搜索，且宽度满足 250~350px
    await cdp.eval(`(() => {
      window.__uiHarness.setProjectOpen(false);
      window.__uiHarness.setModelOpen(true);
    })()`);
    await waitForPageCondition(cdp, `Boolean(document.querySelector(".model-picker-popup input.menu-search"))`, { timeoutMs: 3000 });
    const modelCheck = await cdp.eval(`(() => {
      const popup = document.querySelector(".model-picker-popup");
      const width = Math.round(popup.getBoundingClientRect().width);
      const input = popup.querySelector("input.menu-search");
      window.__imeEvents = [];
      for (const evt of ["compositionstart", "compositionupdate", "compositionend", "input", "keydown"]) {
        input.addEventListener(evt, e => {
          window.__imeEvents.push({
            type: e.type,
            value: input.value,
            data: "data" in e ? e.data : undefined,
            isComposing: "isComposing" in e ? e.isComposing : undefined,
            key: "key" in e ? e.key : undefined,
          });
        });
      }
      input.focus();
      return { width };
    })()`);
    assert.ok(modelCheck.width >= 250 && modelCheck.width <= 350, `模型菜单宽度应落在 250~350px，实际 ${modelCheck.width}`);
    await cdp.send("Input.insertText", { text: "5.4-pro" });
    await waitForPageCondition(cdp, `document.querySelectorAll(".model-picker-popup [role='option']").length === 1`, { timeoutMs: 3000 });
    const modelLabels = await cdp.eval(`Array.from(document.querySelectorAll(".model-picker-popup [role='option'] .menu-item-name"), el => el.textContent)`);
    assert.deepEqual(modelLabels, ["GPT 5.4"], "普通模型菜单应支持按 keywords 搜索");

    // 5) PopoverMenu：单行 .popup-header（标题 + 了解更多）、descriptionPlacement="inline"、MenuButton、IME 防误关与动态重绘保焦点/scrollTop
    await cdp.eval(`(() => {
      window.__uiHarness.setModelOpen(false);
      window.__uiHarness.setPopoverOpen(true);
    })()`);
    await waitForPageCondition(cdp, `Boolean(document.querySelector(".codex-header-popup .popup-header"))`, { timeoutMs: 3000 });
    const popoverMetrics = await cdp.eval(`(() => {
      const popup = document.querySelector(".codex-header-popup");
      const header = popup.querySelector(".popup-header");
      const title = header.querySelector(".popup-title");
      const help = header.querySelector(".menu-help");
      const inlineDesc = popup.querySelector('[data-description-placement="inline"] .menu-description');
      const footerBtn = popup.querySelector(".menu-button");
      const note = popup.querySelector(".popup-note");
      const list = popup.querySelector(".popup-list");
      const hRect = header.getBoundingClientRect();
      const tRect = title.getBoundingClientRect();
      const helpRect = help.getBoundingClientRect();
      const targetItem = popup.querySelector('[data-item-id="item-5"]');
      list.style.maxHeight = "120px";
      list.scrollTop = 48;
      list.dispatchEvent(new Event("scroll"));
      targetItem.focus();
      return {
        sameLine: Math.abs(tRect.top - helpRect.top) < 8 && hRect.height < 40,
        helpVisible: helpRect.width > 20,
        hasInlineDesc: Boolean(inlineDesc),
        hasFooterBtn: Boolean(footerBtn),
        noteBeforeList: Boolean(note && list && (note.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING)),
        focusedBeforeRefresh: document.activeElement?.getAttribute("data-item-id"),
        scrollBeforeRefresh: list.scrollTop,
      };
    })()`);
    assert.equal(popoverMetrics.sameLine, true, "popup-header 标题与帮助应在同一行");
    assert.equal(popoverMetrics.helpVisible, true, "窄屏应优先保留帮助入口");
    assert.equal(popoverMetrics.hasInlineDesc, true, "应渲染 descriptionPlacement='inline' 描述");
    assert.equal(popoverMetrics.hasFooterBtn, true, "应渲染居中 MenuButton");
    assert.equal(popoverMetrics.noteBeforeList, true, "notePosition='top' 应将说明渲染在列表上方");
    assert.equal(popoverMetrics.focusedBeforeRefresh, "item-5");

    // 触发动态列表重绘，确认按稳定 id 恢复焦点并保留 scrollTop
    await cdp.eval(`window.__uiHarness.refreshPopoverItems()`);
    await waitForPageCondition(cdp, `Boolean(document.querySelector('.codex-header-popup [data-item-id="item-new-top"]'))`, { timeoutMs: 3000 });
    const afterRefresh = await cdp.eval(`(() => {
      const popup = document.querySelector(".codex-header-popup");
      const list = popup.querySelector(".popup-list");
      return {
        focusedAfterRefresh: document.activeElement?.getAttribute("data-item-id"),
        scrollAfterRefresh: list.scrollTop,
      };
    })()`);
    assert.equal(afterRefresh.focusedAfterRefresh, "item-5", "动态重绘后应按稳定 id 恢复焦点到原项");
    assert.equal(afterRefresh.scrollAfterRefresh, popoverMetrics.scrollBeforeRefresh, "动态重绘后应保留列表 scrollTop");

    // PopoverMenu 搜索框 IME 组字期间 Esc 不得关闭弹层
    await cdp.eval(`document.querySelector(".codex-header-popup input.menu-search").focus()`);
    await cdp.send("Input.imeSetComposition", { text: "alpha", selectionStart: 5, selectionEnd: 5 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    const popoverStillOpen = await cdp.eval(`Boolean(document.querySelector(".codex-header-popup"))`);
    assert.equal(popoverStillOpen, true, "PopoverMenu 搜索框 IME 组字期间按 Esc 不得关闭弹层");
    await cdp.send("Input.insertText", { text: "alpha" });
    await waitForPageCondition(cdp, `document.querySelectorAll(".codex-header-popup [data-item-id]").length === 1`, { timeoutMs: 3000 });
    await cdp.eval(`window.__uiHarness.setPopoverOpen(false)`);

    // 6) W-10 Switch indeterminate 第三态（Base UI 将 id 绑到隐藏 input，可见开关为带 aria-label 的可视控件）
    const switchBefore = await cdp.eval(`(() => {
      const el = document.querySelector('[aria-label="钩子开关"]');
      return {
        role: el.getAttribute("role"),
        ariaChecked: el.getAttribute("aria-checked"),
        indeterminate: el.getAttribute("data-indeterminate"),
      };
    })()`);
    assert.deepEqual(switchBefore, { role: "checkbox", ariaChecked: "mixed", indeterminate: "true" });
    await cdp.eval(`document.querySelector('[aria-label="钩子开关"]').click()`);
    await waitForPageCondition(cdp, `document.querySelector('[aria-label="钩子开关"]').getAttribute("role") === "switch"`, { timeoutMs: 3000 });
    const switchAfter = await cdp.eval(`(() => {
      const el = document.querySelector('[aria-label="钩子开关"]');
      return {
        role: el.getAttribute("role"),
        ariaChecked: el.getAttribute("aria-checked"),
        indeterminate: el.getAttribute("data-indeterminate"),
      };
    })()`);
    assert.deepEqual(switchAfter, { role: "switch", ariaChecked: "true", indeterminate: null });

    // 7) UI-003 指针焦点抑制 + 键盘焦点恢复
    const modalityCheck = await cdp.eval(`(() => {
      const btn = document.getElementById("modality-btn");
      document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
      btn.focus();
      const pointerModality = document.documentElement.dataset.inputModality;
      const pointerOutline = getComputedStyle(btn).outlineStyle;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      const keyboardModality = document.documentElement.dataset.inputModality;
      return { pointerModality, pointerOutline, keyboardModality };
    })()`);
    assert.equal(modalityCheck.pointerModality, "pointer");
    assert.equal(modalityCheck.pointerOutline, "none", "pointer 模式下按钮不得残留焦点环");
    assert.equal(modalityCheck.keyboardModality, "keyboard");

    // 8) W-15 Spinner 相位同步 & W-16 FileIcon 类型/描边/浅深变量
    const spinnerAndIcons = await cdp.eval(`(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      const rotors = Array.from(document.querySelectorAll("#spinners-wrap .elves-spinner-rotor"));
      const startTimes = rotors.flatMap(el => (el.getAnimations?.() || []).map(anim => anim.startTime));
      const tsIcon = document.getElementById("icon-ts");
      const tabTsIcon = document.getElementById("icon-tab-ts");
      const pkgIcon = document.getElementById("icon-pkg");
      const folderIcon = document.getElementById("icon-folder");
      window.__uiHarness.setFolderExpanded(true);
      return {
        spinnerCount: rotors.length,
        startTimes,
        tsKind: tsIcon.getAttribute("data-file-icon"),
        tsStroke: tsIcon.getAttribute("stroke-width"),
        tabTsStroke: tabTsIcon.getAttribute("stroke-width"),
        tsLightColor: tsIcon.style.getPropertyValue("--file-icon-light"),
        tsDarkColor: tsIcon.style.getPropertyValue("--file-icon-dark"),
        pkgKind: pkgIcon.getAttribute("data-file-icon"),
        folderClosedKind: folderIcon.getAttribute("data-file-icon"),
      };
    })()`);
    assert.equal(spinnerAndIcons.spinnerCount, 2);
    assert.ok(spinnerAndIcons.startTimes.length >= 2 && spinnerAndIcons.startTimes.every(t => t === 0), "所有星轨彗星动画 startTime 应同步归零为 0");
    assert.equal(spinnerAndIcons.tsKind, "typescript");
    assert.equal(spinnerAndIcons.tsStroke, "1.35");
    assert.equal(spinnerAndIcons.tabTsStroke, "1.3");
    assert.ok(spinnerAndIcons.tsLightColor && spinnerAndIcons.tsDarkColor);
    assert.equal(spinnerAndIcons.pkgKind, "package");
    assert.equal(spinnerAndIcons.folderClosedKind, "folder");
    await waitForPageCondition(cdp, `document.getElementById("icon-folder").getAttribute("data-file-icon") === "folderOpen"`, { timeoutMs: 3000 });

    // 9) W-24 GlobalTextContextMenu：可编辑框弹方案 B 菜单 + 触发自定义粘贴钩子；非文本空白不拦截浏览器原生菜单
    const contextCheck = await cdp.eval(`(() => {
      const blank = document.getElementById("blank-non-text");
      const blankEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 40 });
      blank.dispatchEvent(blankEvent);

      const input = document.getElementById("editable-input");
      input.focus();
      input.setSelectionRange(0, 5);
      const rect = input.getBoundingClientRect();
      const inputEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + 12),
        clientY: Math.round(rect.top + 10),
      });
      input.dispatchEvent(inputEvent);
      return {
        blankPrevented: blankEvent.defaultPrevented,
        inputPrevented: inputEvent.defaultPrevented,
      };
    })()`);
    assert.equal(contextCheck.blankPrevented, false, "非文本空白区域不得阻止浏览器原生右键菜单");
    assert.equal(contextCheck.inputPrevented, true, "可编辑输入框右键应由方案 B 文本菜单接管");
    await waitForPageCondition(cdp, `Boolean(document.querySelector('[role="menu"]'))`, { timeoutMs: 3000 });
    const menuItems = await cdp.eval(`(() => {
      const items = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]'), el => el.textContent || "");
      const pasteBtn = Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]')).find(el => (el.textContent || "").includes("粘贴"));
      pasteBtn?.click();
      return items;
    })()`);
    assert.ok(menuItems.some(text => text.includes("复制")) && menuItems.some(text => text.includes("粘贴")));
    await waitForPageCondition(cdp, `window.__uiHarness.getPasteLog().includes("editable-input")`, { timeoutMs: 3000 });

    // 普通文本选区右键应弹出方案 B 复制菜单
    const selectionMenuPrevented = await cdp.eval(`(() => {
      const p = document.getElementById("selectable-paragraph");
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const rect = range.getBoundingClientRect();
      const evt = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + rect.height / 2),
      });
      p.dispatchEvent(evt);
      return evt.defaultPrevented;
    })()`);
    assert.equal(selectionMenuPrevented, true, "普通文本选区右键应由方案 B 复制菜单接管");
    await waitForPageCondition(cdp, `Boolean(document.querySelector('[role="menu"] [role="menuitem"]'))`, { timeoutMs: 3000 });
    const selItems = await cdp.eval(`Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"]'), el => el.textContent || "")`);
    assert.ok(
      selItems.some(text => text.includes("复制")),
      "文本选区菜单应提供复制项",
    );

    // 10) W-19 MobileScreen 互斥路由键清理
    const routeCheck = await cdp.eval(`(() => {
      const cleaned = window.__uiHarness.clearMobileScreenRoutes({
        elvesTools: true,
        elvesFiles: "f1",
        elvesTaskView: "t1",
        elvesSubagentsView: "s1",
        elvesSideCreation: true,
        keepMe: "ok",
      }, { except: "elvesFiles" });
      const stripped = window.__uiHarness.stripRelatedReturnToParent({
        elvesRelatedSession: { id: "rel-1", returnToParent: true },
        other: 1,
      });
      return { cleaned, stripped };
    })()`);
    assert.deepEqual(routeCheck.cleaned, { elvesFiles: "f1", keepMe: "ok" });
    assert.deepEqual(routeCheck.stripped, { elvesRelatedSession: { id: "rel-1" }, other: 1 });

    assert.deepEqual(cdp.exceptions, [], `页面运行期不得出现未捕获异常: ${cdp.exceptions.join("; ")}`);
  } finally {
    if (cdp) await cdp.close();
    if (browser) await browser.close();
    await server.close();
  }
});
