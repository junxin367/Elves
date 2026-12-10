import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import {
  app,
  nodeVm,
  remoteSource,
  sessionTools,
  sourceSection,
  vm,
} from "./shared-core.mjs";
import {
  appearanceColorModelSource,
  claudeSlashMenuHarness,
  composerMetricsHarness,
  queuedEditPersistenceHarness,
  sideCreationNavigationHarness,
  unfinishedQueueEditHarness,
  workspaceChangeContract,
} from "./shared-harnesses.mjs";

test("项目选择只保留已保存项目，真实同名项目显示路径，合成项目不参与重名判断", () => {
  const context = {};
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function newChatProjectOptions(", "function syncNewChatProjectPicker("), context);
  const projects = [
    { id: "saved-z", name: "同名项目", roots: ["C:\\repo\\one"] },
    { id: "saved-a", name: "同名项目", roots: ["D:\\repo\\two"] },
    { id: "saved-unique", name: "唯一项目", roots: ["E:\\repo\\unique"] },
    { id: "workspace-old", name: "唯一项目", roots: ["C:\\tmp\\unique"], synthetic: true }
  ];
  const options = context.newChatProjectOptions(projects);
  assert.deepEqual(Array.from(options, option => option.value), ["saved-z", "saved-a", "saved-unique", ""]);
  assert.deepEqual(Array.from(options.slice(0, 3), option => option.description),
    ["C:\\repo\\one", "D:\\repo\\two", ""]);
  assert.ok(options.slice(0, 3).every(option => option.searchText === undefined && option.searchLabelOnly === true),
    "项目选择选项不得注入路径 searchText，且须仅按项目名搜索");
  assert.equal(options.at(-1).label, "不在项目中工作");
  assert.deepEqual(options, context.newChatProjectOptions(projects.filter(project => !project.synthetic)));
});


test("多仓库变更按仓库隔离同名路径，保留分组信息和各仓库折叠状态", () => {
  const contract = workspaceChangeContract();
  const alpha = { repository: "web/alpha", path: "src/app.ts", section: "unstaged", status: "M" };
  const beta = { ...alpha, repository: "web/beta" };
  assert.notEqual(contract.detailKey(alpha), contract.detailKey(beta));
  assert.equal(contract.displayedPath(beta), "web/beta/src/app.ts");
  const response = contract.listResponse({
    ok: true, root: "D:/workspace", revision: "a".repeat(64), truncated: false,
    git: { branch: "main", detachedHead: null },
    repositories: ["web/alpha", "web/beta"].map(path => ({
      path, root: `D:/workspace/${path}`, fileCount: 1, truncated: false, error: null,
      git: { branch: path === "web/alpha" ? "feature/alpha" : "release/beta", detachedHead: null }
    })),
    files: [alpha, beta],
  });
  assert.equal(response.repositories.length, 2);
  assert.equal(response.files[1].repository, "web/beta");
  assert.equal(response.files[1].path, "src/app.ts");
  assert.equal(response.git.branch, "main");
  assert.equal(response.repositories[0].git.branch, "feature/alpha");
  assert.equal(response.repositories[1].git.branch, "release/beta");
  const alphaGroup = JSON.stringify(["web/alpha", "unstaged"]);
  const betaGroup = JSON.stringify(["web/beta", "unstaged"]);
  const ui = contract.uiState({ collapsed: { [alphaGroup]: true, [betaGroup]: false } });
  assert.equal(ui.collapsed[alphaGroup], true);
  assert.notEqual(ui.collapsed[betaGroup], true);
});


test("多仓库变更拒绝越界、重复仓库和错误仓库的详情，同时兼容单仓库旧响应", () => {
  const contract = workspaceChangeContract();
  const file = { repository: "alpha", path: "same.txt", section: "untracked", status: "A" };
  const repository = { path: "alpha", root: "D:/workspace/alpha", fileCount: 1, truncated: false, error: null };
  const response = { ok: true, root: "D:/workspace", revision: "b".repeat(64), truncated: false,
    repositories: [repository], files: [file] };
  for (const path of ["../outside", "/outside", "C:/outside", "alpha/.git/objects"]) {
    assert.equal(contract.listResponse({ ...response, files: [{ ...file, repository: path }] }), null);
  }
  assert.equal(contract.listResponse({ ...response, repositories: [repository, repository] }), null);
  const detail = { ...file, root: response.root, revision: response.revision, kind: "text", truncated: false, diff: "+alpha" };
  assert.ok(contract.detailResponse(detail, file));
  assert.equal(contract.detailResponse({ ...detail, repository: "beta" }, file), null);
  const { repository: _repository, ...legacyFile } = file;
  const legacy = contract.listResponse({ ok: true, root: response.root, revision: response.revision,
    truncated: false, files: [legacyFile] });
  assert.ok(legacy);
  assert.equal(legacy.repositories, undefined);
  assert.equal(legacy.files[0].repository, undefined);
});


test("新版多仓库页面连接旧后台时仅对旧白名单拒绝回退，并暂时记住旧能力", async () => {
  const calls = [];
  const context = vm.createContext({ nativeConnectionVersion: 1,
    legacyChangesUntil: 0,
    request: async (path, payload) => {
      calls.push({ path, payload });
      if (payload.allRepositories) throw Object.assign(new Error("只能通过会话或项目标识读取变更"), { code: 400 });
      return { ok: true, legacy: true };
    },
  });
  vm.runInContext(sessionTools.slice(sessionTools.indexOf("  async function requestChanges("), sessionTools.indexOf("  function status(")), context);
  assert.equal((await context.requestChanges({ threadId: "thread" })).legacy, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].payload.allRepositories, true);
  assert.equal(calls[1].payload.allRepositories, undefined);
  await context.requestChanges({ threadId: "thread" });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].payload.allRepositories, undefined);
  context.legacyChangesUntil = 0;
  context.request = async () => { throw Object.assign(new Error("访问已撤销"), { code: 403 }); };
  await assert.rejects(context.requestChanges({ threadId: "thread" }), error => error.code === 403);
});


test("主会话保留背景透明度与铺法，无底图时隐藏且同文档侧边面板天然共用顶层底图", () => {
  const attributes = new Map();
  const image = {
    hidden: true, style: {},
    getAttribute: name => attributes.get(name) ?? null,
    removeAttribute: name => attributes.delete(name),
    set src(value) { attributes.set("src", value); },
  };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    $: () => image,
    remoteBackground: { dataUrl: "data:image/png;base64,cHJldmlldw==" },
    appearance: { backgroundOpacity: 30, backgroundFit: "cover" },
  });
  nodeVm.runInContext(sourceSection("function syncRem", "function app"), context);
  context.syncRemoteBackground();
  assert.equal(image.hidden, false);
  assert.equal(image.style.opacity, "0.3");
  assert.equal(image.style.objectFit, "cover");
  assert.equal(image.getAttribute("src"), context.remoteBackground.dataUrl);
  context.appearance.backgroundOpacity = 3;
  context.appearance.backgroundFit = "contain";
  context.syncRemoteBackground();
  assert.equal(image.style.opacity, "0.03");
  assert.equal(image.style.objectFit, "contain");
  context.remoteBackground.dataUrl = "";
  context.syncRemoteBackground();
  assert.equal(image.hidden, true);
  assert.equal(image.getAttribute("src"), null);
});


test("会话状态语义色覆盖浅深与自定义主题，保持至少三比一且不改异常色", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(appearanceColorModelSource, context);
  const names = ["occupied", "reply", "active", "scheduled", "background"];
  const palettes = [
    ["light", "#ffffff", "#3b3b3b", 45],
    ["dark", "#1e1e1e", "#cccccc", 60],
    ["light", "#e7dfca", "#353027", 0],
    ["dark", "#3f293a", "#f8e8f2", 100],
    ["light", "#222222", "#eeeeee", 100],
    ["dark", "#fafafa", "#292929", 45]
  ];
  for (const [theme, background, foreground, contrast] of palettes) {
    const palette = { background, foreground, contrast, accent: "#16a34a" };
    const colors = context.appearanceThemeColors(theme, palette);
    const alpha = Number(Math.min(1, Math.max(0,
      (theme === "dark" ? .06 : .04) + .03 * context.appearanceContrast(theme, contrast))).toFixed(3));
    const selected = context.mixColor(colors.side, foreground, alpha);
    for (const name of names) {
      const color = colors[`session-status-${name}`];
      for (const surface of [colors.side, colors.bg, colors["control-bg"], selected])
        assert.ok(context.appearanceContrastRatio(color, surface) >= 3,
          `${theme} ${background} ${name} 对 ${surface} 可辨认`);
    }
    assert.equal(colors.danger, theme === "dark" ? "#ff9c97" : "#b42318");
  }
  const light = context.appearanceThemeColors("light", { background: "#ffffff", foreground: "#3b3b3b", contrast: 45 });
  const dark = context.appearanceThemeColors("dark", { background: "#1e1e1e", foreground: "#cccccc", contrast: 60 });
  assert.equal(light["session-status-reply"], "#626b77");
  assert.equal(dark["session-status-reply"], "#e6e8ed");
});


test("普通主按钮保留按钮色并按程序背景选择文字", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(appearanceColorModelSource, context);
  const palette = { background: "#1e1e1e", foreground: "#cccccc", accent: "#16a34a", button: "#16a34a", contrast: 60 };
  const saved = { ...palette };
  const colors = context.appearanceThemeColors("dark", palette);
  assert.equal(colors["button-bg"], "#16a34a"); assert.equal(colors["button-text"], "#ffffff");
  assert.equal(colors["button-side-bg"], "#16a34a"); assert.equal(colors["button-side-text"], "#ffffff");
  assert.equal(colors["appearance-card-bg"], "#2d2d2d");
  assert.equal(colors["button-card-bg"], "#16a34a"); assert.equal(colors["button-card-text"], "#ffffff");
  assert.equal(colors["button-composer-bg"], "#16a34a");
  assert.equal(colors["button-composer-text"], "#ffffff");
  assert.equal(colors["button-control-bg"], "#16a34a");
  assert.equal(colors["button-control-text"], "#ffffff");
  assert.deepEqual(palette, saved);
  const light = context.appearanceThemeColors("light", { ...palette, background: "#ffffff", foreground: "#3b3b3b", contrast: 45 });
  assert.equal(light["button-bg"], "#16a34a"); assert.equal(light["button-text"], "#000000");
  const inverseMode = context.appearanceThemeColors("light", palette);
  assert.equal(inverseMode["button-bg"], "#16a34a"); assert.equal(inverseMode["button-text"], "#ffffff");
  const customDark = context.appearanceThemeColors("dark",
    { ...palette, background: "#2c2a2a", accent: "#0078d4" });
  assert.equal(customDark["button-bg"], "#16a34a");
  assert.equal(customDark["button-text"], "#ffffff", "程序背景暗时白字优先");
  const withoutButton = context.appearanceThemeColors("dark", { ...palette, button: undefined });
  for (const key of ["primary-bg", "primary-text", "primary-hover", "primary-active", "accent-solid", "danger", "user-message-bg"])
    assert.equal(colors[key], withoutButton[key], `独立按钮配色不得影响 ${key}`);
  for (const part of ["bg", "text", "hover", "active"])
    assert.equal(withoutButton[`button-${part}`], withoutButton[`primary-${part}`], "未配置颜色保留中性配色");
});


test("普通主按钮三个状态保留按钮色和文字色，使用固定状态层并保持文字可读", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(appearanceColorModelSource, context);
  const prefixes = ["button", "button-side", "button-card", "button-composer", "button-control"];
  for (const theme of ["light", "dark"]) {
    for (const background of ["#000000", "#1e1e1e", "#2d2d2d", "#2e2e2e", "#333333", "#776633", "#ffffff"]) {
      for (const button of ["#000000", "#171717", "#16a34a", "#767676", "#339cff", "#fff500", "#ffffff"]) {
        for (const contrast of [0, 45, 60, 100]) {
          const colors = context.appearanceThemeColors(theme, { background, foreground: "#cccccc", button, contrast });
          for (const prefix of prefixes) {
            const { appearanceContrastRatio: ratio } = context;
            assert.equal(colors[`${prefix}-bg`], button, `底色 ${theme} ${background} ${button} ${prefix}`);
            for (const state of ["bg", "hover", "active"]) {
              const fill = colors[`${prefix}-${state}`], label = `${theme} ${background} ${button} ${contrast} ${prefix} ${state}`;
              assert.ok(ratio(fill, colors[`${prefix}-text`]) >= 3, `文字 ${label}`);
            }
          }
        }
      }
    }
  }
  const darkGreen = context.appearanceButtonColors("#16a34a", "#1e1e1e");
  assert.equal(darkGreen.bg, "#16a34a"); assert.equal(darkGreen.text, "#ffffff");
  const lightGreen = context.appearanceButtonColors("#16a34a", "#ffffff");
  assert.equal(lightGreen.bg, "#16a34a"); assert.equal(lightGreen.text, "#000000");
  const darkButton = context.appearanceButtonColors("#1e1e1e", "#1e1e1e");
  assert.equal(darkButton.bg, "#1e1e1e"); assert.equal(darkButton.text, "#ffffff");
});


test("外观表面与原生 Codex 默认调色一致，并区分输入框、控件及浅色普通提示", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(appearanceColorModelSource, context);
  const dark = context.appearanceSurfaceColors("dark", { background: "#181818", foreground: "#ffffff" });
  assert.equal(dark["composer-bg"], "#363636");
  assert.equal(dark["control-bg"], "#2d2d2d");
  assert.equal(dark["control-hover"], "#3d3d3d");
  assert.equal(dark["tooltip-bg"], dark["control-bg"]);
  assert.equal(dark["tooltip-text"], "#ffffff");
  const light = context.appearanceSurfaceColors("light", { background: "#ffffff", foreground: "#1a1c1f" });
  assert.equal(light["composer-bg"], "#ffffff");
  assert.equal(light["control-bg"], "#ffffff");
  assert.equal(light["tooltip-bg"], "#1a1c1f");
  assert.equal(light["tooltip-text"], "#ffffff");
});


test("自定义背景和前景分别参与明暗调色，不复用默认主题色或透明表面", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(appearanceColorModelSource, context);
  const dark = context.appearanceSurfaceColors("dark", { background: "#102030", foreground: "#f0e0d0" });
  assert.equal(dark["control-bg"], "#24313e");
  assert.equal(dark["composer-bg"], "#2d3944");
  assert.equal(dark["control-hover"], "#343f49");
  const light = context.appearanceSurfaceColors("light", { background: "#f0e0d0", foreground: "#182838" });
  assert.equal(light["control-bg"], "#f2e3d5");
  assert.equal(light["composer-bg"], "#f3e7da");
  assert.equal(light["tooltip-bg"], "#182838");
  assert.equal(light["tooltip-text"], "#f0e0d0");
  for (const value of [...Object.values(dark), ...Object.values(light)]) assert.match(value, /^#[0-9a-f]{6}$/);
});


test("模型按钮 hover 在输入框上合成，深色分组线增强，浅色仍沿用原线色", () => {
  const context = nodeVm.createContext();
  nodeVm.runInContext(appearanceColorModelSource, context);
  const dark = context.appearanceSurfaceColors("dark", { background: "#1e1e1e", foreground: "#d4d4d4" });
  assert.equal(dark["composer-bg"], "#353535");
  assert.equal(dark["composer-hover"], "#414141", "模型按钮应高亮，不能变成更暗的页面 hover");
  assert.equal(dark["control-bg"], "#2e2e2e");
  assert.equal(dark["menu-divider"], "#484848");
  assert.notEqual(dark["composer-hover"], dark["control-hover"], "按钮和弹出菜单有不同的底色");
  const light = context.appearanceSurfaceColors("light", { background: "#ffffff", foreground: "#1f1f1f" });
  assert.equal(light["composer-hover"], "#f3f3f3");
  assert.equal(light["menu-divider"], "#e0e0e0", "浅色不附带加深分组线");
  const custom = context.appearanceSurfaceColors("dark", { background: "#102030", foreground: "#f0e0d0" });
  assert.notEqual(custom["composer-hover"], dark["composer-hover"]);
  assert.notEqual(custom["menu-divider"], dark["menu-divider"]);
});


test("设置 HEX 可独立编辑，非法草稿不保存，失焦或 Escape 恢复实际颜色", () => {
  let color = "#16a34a", saves = 0;
  const attributes = new Map(), document = { activeElement: null };
  const input = { value: "", setAttribute: (key, value) => attributes.set(key, value),
    getAttribute: key => attributes.get(key) ?? null,
    blur() { document.activeElement = null; this.onblur(); } };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, document });
  nodeVm.runInContext(sourceSection("function bindAppearanceColorValue(", "function appearanceHexToHsv("), context);
  const sync = context.bindAppearanceColorValue(input, () => color, value => { color = value; saves++; sync(); });
  sync();
  assert.equal(input.value, "#16A34A");
  document.activeElement = input; input.value = "#12"; input.oninput();
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.equal(color, "#16a34a"); assert.equal(saves, 0);
  sync(); assert.equal(input.value, "#12", "同步其它设置不能覆盖正在编辑的颜色草稿");
  input.onblur(); assert.equal(input.value, "#16A34A");
  input.value = "#ABCDEF"; input.oninput();
  assert.equal(color, "#abcdef"); assert.equal(saves, 1);
  input.value = "#bad";
  const event = { key: "Escape", preventDefault() { this.prevented = true; }, stopPropagation() {} };
  input.onkeydown(event);
  assert.equal(event.prevented, true);
  assert.equal(input.value, "#ABCDEF");
  assert.equal(saves, 1);
  color = "#2563eb"; document.activeElement = null; sync();
  assert.equal(input.value, "#2563EB", "换主题或通过取色器选择后显示当前真实色值");
});


test("字号和背景透明度在确认后保存整数，非法或禁用输入恢复，重复失焦不重复保存", () => {
  const document = { activeElement: null };
  const context = nodeVm.createContext({ document });
  nodeVm.runInContext(sourceSection("function bindAppearanceFontSize(", "function appearanceHexToHsv("), context);
  for (const [min, max, initial, unit] of [[10, 20, 14, "px"], [8, 24, 14, "px"], [6, 14, 12, "px"], [1, 100, 35, "%"]]) {
    let size = initial, saves = 0;
    const attributes = new Map(), input = { value: String(initial),
      setAttribute: (key, value) => attributes.set(key, value),
      getAttribute: key => attributes.get(key) ?? null, blur() { document.activeElement = null; this.onblur(); } };
    const get = () => size, change = value => { size = value; saves++; };
    const sync = unit === "%" ? context.bindAppearanceNumberValue(input, min, max, get, change, unit)
      : context.bindAppearanceFontSize(input, min, max, get, change);
    for (const invalid of ["", "not-a-number", "12.5", String(min - 1), String(max + 1)]) {
      input.value = invalid; input.oninput();
      assert.equal(input.getAttribute("aria-invalid"), "true");
      assert.equal(size, initial);
      input.onblur();
      assert.equal(input.value, String(initial));
      assert.equal(saves, 0);
    }
    input.value = String(max); input.oninput();
    assert.equal(size, initial, "输入过程中不应用半成品数字");
    input.onchange(); input.onblur();
    assert.equal(size, max); assert.equal(saves, 1);
    input.value = String(min);
    input.onkeydown({ key: "Enter", preventDefault() {}, stopPropagation() {} });
    assert.equal(size, min); assert.equal(saves, 2);
    input.value = String(max);
    input.onkeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
    assert.equal(input.value, String(min));
    assert.equal(size, min); assert.equal(saves, 2);
    if (unit === "%") {
      document.activeElement = input; input.value = "70"; input.oninput(); sync();
      assert.equal(input.value, "70", "同步设置时保留正在编辑的透明度");
      input.disabled = true; input.onchange(); sync();
      assert.equal(input.value, String(min), "背景不可用时不提交旧草稿");
      assert.equal(size, min); assert.equal(saves, 2);
    }
  }
});


test("外观切换会重新写入全部表面变量，保存时不修改用户选定的颜色", () => {
  const styles = new Map(), saved = [];
  const appearance = { theme: "dark", colors: {
    dark: { background: "#102030", foreground: "#f0e0d0", accent: "#339cff" },
    light: { background: "#f0e0d0", foreground: "#182838", accent: "#0078d4" },
  } };
  const initial = JSON.stringify(appearance.colors);
  const context = nodeVm.createContext({ nativeConnectionVersion: 1,
    appearance, appearanceTransition: null, editingMessage: null, document: {
      documentElement: { dataset: {}, style: { setProperty: (name, value) => styles.set(name, value) },
        classList: { add() {}, remove() {} } },
    },
    $: () => null, fontStack: () => "fixture", defaultUiFont: "", defaultCodeFont: "",
    currentFileReadingFontSize: () => 14, syncRemoteBackground() {}, resizeComposerInput() {},
    resizeEditorInput() {}, refitComposerMenus() {}, clearTimeout() {}, setTimeout: () => 1,
    localStorage: { setItem: (_key, value) => saved.push(JSON.parse(value)) },
  });
  nodeVm.runInContext(appearanceColorModelSource + "\n" + sourceSection("function applyAp", "function sta"), context);
  context.applyAppearance(true);
  assert.equal(styles.get("--control-bg"), "#24313e");
  appearance.theme = "light";
  context.applyAppearance(true);
  assert.equal(styles.get("--control-bg"), "#f2e3d5");
  assert.equal(styles.get("--tooltip-bg"), "#182838");
  assert.equal(styles.get("--tooltip-text"), "#f0e0d0");
  assert.equal(JSON.stringify(appearance.colors), initial);
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[1].colors, appearance.colors);
});


test("编辑区主题提示接管并恢复 title，保留无障碍说明，触屏不弹出，隐藏目标后清理", () => {
  const listeners = new Map(), winListeners = new Map(), vvListeners = new Map(), timers = new Map(), nodes = [], observers = [];
  let timerId = 0;
  function element(_tag, className = "", textContent = "") {
    const attrs = new Map();
    const el = { id: "", className, textContent, style: {}, dataset: {}, isConnected: true, inScope: true, hidden: false,
      classList: { contains: name => String(el.className || "").split(/\s+/).includes(name) },
      setAttribute: (name, value) => attrs.set(name, value),
      getAttribute: name => attrs.get(name) ?? null,
      hasAttribute: name => attrs.has(name), removeAttribute: name => attrs.delete(name),
      querySelector() { return null; },
      contains(other) { return other === this; },
      closest(selector) { return selector === "[title]" ? attrs.has("title") ? this : null
        : selector === "[hidden],[inert]" ? this.hidden ? this : null
          : selector === ".context-compaction" ? this.isCompaction ? this : null
            : selector === ".transcript-event" ? (this.isCompaction || this.isTranscriptEvent ? this : null)
              : selector === "#messages,.messages" ? null
                : selector.includes("#session-metrics") || selector.includes(".composer-metrics")
                  ? (this.id === "session-metrics" || this.className.includes("composer-metrics") ? this : null)
                  : this.inScope ? this : null; },
      getBoundingClientRect: () => ({ left: 100, top: 200, bottom: 228, width: 120, height: 28 }),
      showPopover() {}, remove() { const index = nodes.indexOf(this); if (index >= 0) nodes.splice(index, 1); },
    };
    return el;
  }
  const document = { documentElement: { dataset: { inputModality: "pointer" } },
    body: { append: node => nodes.push(node) },
    addEventListener: (name, handler, capture) => listeners.set(capture ? `${name}:capture` : name, handler) };
  const visualViewport = { offsetLeft: 0, offsetTop: 0, width: 800, height: 600,
    addEventListener: (name, handler) => vvListeners.set(name, handler) };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, document, element,
    window: { innerWidth: 800, innerHeight: 600, visualViewport,
      addEventListener: (name, handler) => winListeners.set(name, handler) },
    setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; }, clearTimeout: id => timers.delete(id),
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {} disconnect() {}
    },
  });
  nodeVm.runInContext(sourceSection("function installComposerTooltips(", "\nlet composerTooltips ="), context);
  const tooltip = context.installComposerTooltips();
  const trigger = element("button");
  trigger.setAttribute("title", "选择模型"); trigger.setAttribute("aria-describedby", "existing-help");
  listeners.get("pointerover")({ target: trigger, pointerType: "touch" });
  assert.equal(timers.size, 0);
  listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
  assert.equal(nodes.length, 0, "鼠标悬停不得在 300ms 前立即弹出气泡");
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 300, "输入区 hover 气泡必须至少延迟 300ms 后显示");
  assert.equal(trigger.hasAttribute("title"), false, "等待期间也不出现浏览器原生提示");
  listeners.get("pointerout")({ target: trigger, relatedTarget: null });
  assert.equal(timers.size, 0, "300ms 等待期间移出鼠标必须取消挂起计时");
  assert.equal(nodes.length, 0);
  assert.equal(trigger.getAttribute("title"), "选择模型");
  listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
  assert.equal([...timers.values()][0].delay, 300);
  const flush = () => { const entries = [...timers.values()]; timers.clear(); for (const entry of entries) entry.fn(); };
  flush();
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].textContent, "选择模型");
  assert.equal(trigger.getAttribute("aria-describedby"), "existing-help composer-hover-tooltip");
  listeners.get("pointerout")({ target: trigger, relatedTarget: null });
  assert.equal(nodes.length, 0);
  assert.equal(trigger.getAttribute("title"), "选择模型");
  assert.equal(trigger.getAttribute("aria-describedby"), "existing-help");
  document.documentElement.dataset.inputModality = "keyboard";
  listeners.get("focusin")({ target: trigger });
  assert.equal(timers.size, 0, "键盘聚焦按规范及时显示，不等待鼠标 300ms 悬停延迟");
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].style.left, "100px", "键盘聚焦仍以控件为锚点");
  trigger.hidden = true; observers.at(-1).callback();
  assert.equal(nodes.length, 0);
  assert.equal(trigger.getAttribute("title"), "选择模型");
  trigger.hidden = false;
  trigger.setAttribute("title", "正在读取 Fast 能力");
  listeners.get("pointerover")({ target: trigger, pointerType: "mouse" });
  tooltip.update(trigger, "本会话 Fast 已关闭，点击开启");
  flush();
  assert.equal(nodes[0].textContent, "本会话 Fast 已关闭，点击开启", "300ms 等待期间也采用最新状态");
  tooltip.update(trigger, "本会话 Fast 已开启，点击关闭");
  assert.equal(nodes[0].textContent, "本会话 Fast 已开启，点击关闭", "保持悬停时及时接替旧提示");
  listeners.get("pointerout")({ target: trigger, relatedTarget: null });
  assert.equal(trigger.getAttribute("title"), "本会话 Fast 已开启，点击关闭");
  const metrics = element("span", "composer-metrics");
  metrics.id = "session-metrics"; metrics.setAttribute("title", "首 Token 时间 1.24 秒 · 缓存命中率 96.8%");
  metrics.querySelector = selector => selector === ".composer-metric-group"
    ? { getBoundingClientRect: () => ({ left: 114 }) } : null;
  tooltip.update(metrics, "首 Token 时间 1.24 秒 · 缓存命中率 96.8%");
  assert.equal(metrics.hasAttribute("title"), false, "Token 统计由弹层托管后立即移除 DOM 原生 title，避免悬停触发浏览器原生提示");
  listeners.get("pointerover")({ target: metrics, pointerType: "mouse" });
  assert.equal(timers.size, 0, "鼠标悬停 Token 统计不启动 hover 计时");
  flush();
  assert.equal(nodes.length, 0, "鼠标悬停 Token 统计不弹出弹窗");
  document.documentElement.dataset.inputModality = "keyboard";
  listeners.get("focusin")({ target: metrics });
  assert.equal(nodes.length, 0, "键盘 Tab 聚焦 Token 统计不自动弹出弹窗，须显式点击或按键");
  const enterKey = { target: metrics, key: "Enter", preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  listeners.get("keydown:capture")(enterKey);
  assert.equal(nodes.length, 1, "键盘 Enter 显式打开 Token 统计弹窗");
  assert.equal(enterKey.prevented, true);
  assert.equal(metrics.getAttribute("aria-expanded"), "true");
  listeners.get("keydown:capture")({ ...enterKey, key: " " });
  assert.equal(nodes.length, 0, "键盘 Space 可收起已打开的 Token 统计弹窗");
  assert.equal(metrics.getAttribute("aria-expanded"), "false");
  assert.equal(metrics.hasAttribute("title"), false, "关闭 Token 统计弹窗后不回写 DOM 原生 title");
  document.documentElement.dataset.inputModality = "pointer";
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 1, "点击 Token 统计立即显示弹窗");
  assert.equal(nodes[0].className, "composer-tooltip composer-metrics-tooltip");
  assert.equal(nodes[0].style.left, "114px", "卡片左侧边框与统计文字对齐，包含控件内边距");
  assert.equal(nodes[0].style.maxWidth, "678px", "最大宽度从统计文字左侧算到视口右侧 8px");
  assert.equal(metrics.getAttribute("aria-expanded"), "true");
  listeners.get("pointerout")({ target: metrics, relatedTarget: null });
  assert.equal(nodes.length, 1, "点击展开的 Token 统计弹窗移开鼠标不自动关闭");
  listeners.get("focusout")({ target: metrics, relatedTarget: null });
  assert.equal(nodes.length, 1, "点击弹窗内选中文字导致入口失焦时不关闭弹窗");
  const messagesScroller = element("div", "messages");
  const toolBodyScroller = element("div", "tool-body");
  const sidebarScroller = element("div", "sidebar-content");
  listeners.get("scroll:capture")({ target: messagesScroller });
  assert.equal(nodes.length, 1, "会话生成导致消息区自动滚动时不得自动关闭 Token 统计弹窗");
  listeners.get("scroll:capture")({ target: toolBodyScroller });
  assert.equal(nodes.length, 1, "工具输出区滚动时不得自动关闭 Token 统计弹窗");
  listeners.get("scroll:capture")({ target: sidebarScroller });
  assert.equal(nodes.length, 1, "侧栏等页面其他滚动区域滚动时不得自动关闭 Token 统计弹窗");
  winListeners.get("blur")();
  assert.equal(nodes.length, 1, "切到其他窗口触发 window blur 时不得自动关闭 Token 统计弹窗");
  const metricsCardBeforeResize = nodes[0];
  const savedMetricsRect = metrics.getBoundingClientRect;
  metrics.getBoundingClientRect = () => ({ left: 100, top: 260, bottom: 288, width: 120, height: 28 });
  winListeners.get("resize")();
  assert.deepEqual(nodes, [metricsCardBeforeResize], "窗口缩放时保留同一 Token 统计弹窗");
  assert.equal(nodes[0].style.top, "226px", "窗口缩放时跟随底部入口原位重定位");
  metrics.getBoundingClientRect = () => ({ left: 100, top: 280, bottom: 308, width: 120, height: 28 });
  vvListeners.get("resize")();
  assert.equal(nodes[0].style.top, "246px", "visualViewport 缩放时保留并重定位 Token 统计弹窗");
  metrics.getBoundingClientRect = () => ({ left: 100, top: 290, bottom: 318, width: 120, height: 28 });
  vvListeners.get("scroll")();
  assert.equal(nodes[0].style.top, "256px", "visualViewport 滚动时保留并重定位 Token 统计弹窗");
  metrics.getBoundingClientRect = () => ({ left: 100, top: 300, bottom: 328, width: 120, height: 28 });
  listeners.get("scroll:capture")({ target: document });
  assert.equal(nodes[0].style.top, "266px", "文档级滚动时保留并重定位 Token 统计弹窗");
  metrics.getBoundingClientRect = () => ({ left: 100, top: 310, bottom: 338, width: 120, height: 28 });
  assert.equal(tooltip.reposition(metrics), true, "面板缩放触发 reposition 时应原位重定位 Token 统计弹窗");
  assert.equal(nodes[0].style.top, "276px");
  metrics.getBoundingClientRect = () => ({ left: 100, top: 700, bottom: 728, width: 120, height: 28 });
  winListeners.get("resize")();
  assert.equal(nodes.length, 0, "仅当底部入口自身移出可见区域时才收起 Token 统计弹窗");
  metrics.getBoundingClientRect = savedMetricsRect;
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 1);
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 0, "再次点击收起弹窗");
  assert.equal(metrics.getAttribute("aria-expanded"), "false");
  let sideHidden = false;
  const origClosest = metrics.closest.bind(metrics);
  metrics.closest = selector => {
    if (selector === "[hidden],[inert]") return sideHidden ? {} : null;
    if (selector.includes(".conversation-pane--side")) return {};
    return origClosest(selector);
  };
  listeners.get("pointerover")({ target: metrics, pointerType: "mouse", clientX: 114, clientY: 203 });
  listeners.get("pointermove")({ target: metrics, pointerType: "mouse", clientX: 204, clientY: 226 });
  assert.equal(timers.size, 0, "侧边会话鼠标悬停 Token 统计同样不触发 hover 弹窗");
  flush();
  assert.equal(nodes.length, 0);
  listeners.get("pointerdown:capture")({ target: metrics });
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 1, "侧边 Token 统计点击后立即展开");
  assert.equal(nodes[0].style.left, "114px", "侧边统计沿文字左边缘向右展开，不跟随鼠标点");
  assert.equal(nodes[0].style.top, "166px", "侧边统计使用底部入口上边缘和 6px 间距");
  listeners.get("pointerdown:capture")({ target: metrics });
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 0, "侧边 Token 提示点击后可再次收起");
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 1);
  sideHidden = true; observers.at(-1).callback();
  assert.equal(nodes.length, 0, "隐藏同文档侧边标签时收起原气泡");
  sideHidden = false;
  Object.assign(visualViewport, { offsetLeft: 50, offsetTop: 30, width: 320, height: 260 });
  listeners.get("click")({ target: metrics });
  assert.equal(nodes[0].style.left, "114px", "窄视口仍左对齐，不按卡片宽度向左挪动");
  assert.equal(nodes[0].style.maxWidth, "248px", "右边界使用 visualViewport 偏移及 8px 留白");
  assert.equal(nodes[0].style.maxHeight, "244px");
  listeners.get("click")({ target: metrics });
  const originalMetricsRect = metrics.getBoundingClientRect;
  metrics.getBoundingClientRect = () => ({ left: 100, top: 40, bottom: 68, width: 120, height: 28 });
  listeners.get("click")({ target: metrics });
  assert.equal(nodes[0].style.top, "74px", "上方不足时继续在入口下方留 6px");
  listeners.get("click")({ target: metrics });
  metrics.querySelector = () => null;
  metrics.getBoundingClientRect = () => ({ left: 20, top: 200, bottom: 228, width: 120, height: 28 });
  listeners.get("click")({ target: metrics });
  assert.equal(nodes[0].style.left, "58px", "文字结构缺失时回退入口，并保留可视区域左边 8px");
  tooltip.clearContent(metrics);
  assert.equal(nodes.length, 0, "clearContent 清理 Token 统计缓存并收起弹窗");
  listeners.get("click")({ target: metrics });
  assert.equal(nodes.length, 0, "清理后点击不弹出空弹窗");
  metrics.getBoundingClientRect = originalMetricsRect;
  Object.assign(visualViewport, { offsetLeft: 0, offsetTop: 0, width: 800, height: 600 });
  listeners.get("pointerover")({ target: trigger, pointerType: "mouse", clientX: 114, clientY: 203 });
  listeners.get("pointermove")({ target: trigger, pointerType: "mouse", clientX: 204, clientY: 226 });
  flush();
  assert.equal(nodes[0].style.left, "144px", "非统计类侧边 hover 保留按鼠标点居中");
  assert.equal(nodes[0].style.top, "192px", "非统计类侧边 hover 保留鼠标上方 6px");
  winListeners.get("blur")();
  assert.equal(nodes.length, 0, "普通悬停气泡在窗口失焦时仍自动关闭");
  const compaction = element("button");
  const details = "压缩模型：actual-model\n压缩前：1,000 Token";
  compaction.isCompaction = true; compaction.setAttribute("title", details);
  compaction.setAttribute("aria-expanded", "false");
  listeners.get("pointerover")({ target: compaction, pointerType: "mouse" }); flush();
  assert.equal(nodes[0].className, "composer-tooltip compaction-tooltip");
  assert.equal(nodes[0].textContent, details);
  const hover = nodes[0], press = target => listeners.get("pointerdown:capture")({ target });
  const leave = target => listeners.get("pointerout")({ target, relatedTarget: null });
  press(compaction); tooltip.toggleCompaction(compaction);
  leave(compaction);
  assert.deepEqual(nodes, [hover], "点击悬停中的图标固定同一提示，移出后保留");
  assert.equal(compaction.getAttribute("aria-expanded"), "true");
  listeners.get("focusout")({ target: compaction, relatedTarget: null });
  assert.deepEqual(nodes, [hover], "布局调整造成的无目标失焦不能关闭固定压缩详情");
  tooltip.update(compaction, `${details}\n压缩后：100 Token`);
  assert.equal(hover.textContent, `${details}\n压缩后：100 Token`);
  const fixedTop = hover.style.top, originalCompactionRect = compaction.getBoundingClientRect;
  compaction.getBoundingClientRect = () => ({ left: 100, top: 240, bottom: 268, width: 120, height: 28 });
  listeners.get("scroll:capture")({ target: document });
  assert.deepEqual(nodes, [hover], "自动跟随滚动时复用气泡");
  assert.notEqual(hover.style.top, fixedTop, "固定气泡跟随仍可见的原事件重新定位");
  observers.at(-1).callback();
  assert.deepEqual(nodes, [hover], "正文内容刷新不关闭仍可见的固定气泡");
  compaction.getBoundingClientRect = originalCompactionRect;
  tooltip.update(compaction, details);
  listeners.get("pointerover")({ target: trigger, pointerType: "mouse" }); flush();
  assert.deepEqual(nodes, [hover], "展开详情后经过其他提示不抢占");
  press(compaction); tooltip.toggleCompaction(compaction);
  assert.equal(nodes.length, 0);
  assert.equal(compaction.getAttribute("aria-expanded"), "false");
  assert.equal(compaction.getAttribute("title"), details);

  listeners.get("pointerover")({ target: compaction, pointerType: "touch" });
  assert.equal(timers.size, 0);
  press(compaction); tooltip.toggleCompaction(compaction);
  assert.equal(nodes[0].textContent, details, "触屏点击不等待 300ms");
  press(trigger);
  assert.equal(nodes.length, 0);

  listeners.get("pointerover")({ target: compaction, pointerType: "mouse" });
  assert.equal(timers.size, 1);
  press(compaction); tooltip.toggleCompaction(compaction);
  assert.equal(timers.size, 0, "点击取消尚未执行的悬停计时");
  const escape = { key: "Escape", preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  listeners.get("keydown:capture")(escape);
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true);
  assert.equal(nodes.length, 0);
  tooltip.toggleCompaction(compaction);
  compaction.getBoundingClientRect = () => ({ left: 100, top: 700, bottom: 728, width: 120, height: 28 });
  listeners.get("scroll:capture")({ target: document });
  assert.equal(nodes.length, 0, "原压缩事件滚出可见区域后关闭，而非把旧详情钳回屏幕");
  compaction.getBoundingClientRect = originalCompactionRect;
  tooltip.toggleCompaction(compaction);
  compaction.isConnected = false; observers.at(-1).callback();
  assert.equal(nodes.length, 0);
  assert.equal(compaction.getAttribute("aria-expanded"), "false");
});


test("会话底栏统计按步数在前展示，百万与千单位一致，未知和非法字段不伪装为零", async () => {
  const h = composerMetricsHarness(), c = h.context;
  assert.equal(c.composerMetricsCompact(1000000000), "1B");
  assert.equal(c.composerMetricsCompact(1000000), "1M");
  assert.equal(c.composerMetricsCompact(12400), "12.4k");
  assert.equal(c.composerMetricsCompact(null), "—");
  c.syncComposerMetrics();
  assert.equal(h.node.hidden, true, "尚无实测数据时不显示统计底栏");
  assert.equal(h.text(), "");
  h.complete(); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  assert.equal(h.node.hidden, false);
  for (const invalid of [-1, NaN, Infinity, "20", true, Number.MAX_SAFE_INTEGER + 1])
    assert.equal(c.normalizeComposerMetrics(h.value({ steps: invalid })).steps, null);
  assert.equal(c.normalizeComposerMetrics(h.value({ steps: 0 })).steps, 0);
  assert.equal(c.normalizeComposerMetrics(h.value({ cacheHitRate: 0 })).cacheHitRate, 0);
  assert.equal(c.normalizeComposerMetrics(h.value({ source: "codex-side" })).source, "codex-side");
  for (const invalid of [-0.1, 1.1, NaN, Infinity, "0.5", true])
    assert.equal(c.normalizeComposerMetrics(h.value({ cacheHitRate: invalid })).cacheHitRate, null);
  assert.equal(c.normalizeComposerMetrics(h.value({ source: "estimated" })), null);
});

test("累计金额暂时算不出时沿用上次金额，回退或本次已有金额时不沿用", async () => {
  // 用户要求（2026-12-09）：累计金额不因当前数据暂未落地而置空，沿用同会话上一次已算出的金额直到后端重新算出。
  const h = composerMetricsHarness(), c = h.context;
  const fee = (sessionTotalCostUsd, totalTokens = 5_000_000) => h.value({ totalTokens,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd } });
  const previous = c.normalizeComposerMetrics(fee(9.89));
  assert.equal(previous.billing.sessionTotalCostUsd, 9.89);
  assert.equal(c.normalizeComposerMetrics(fee(null, 5_500_000), previous).billing.sessionTotalCostUsd, 9.89, "后端暂时算不出时沿用上次金额");
  assert.equal(c.normalizeComposerMetrics(fee(12.5, 5_500_000), previous).billing.sessionTotalCostUsd, 12.5, "后端重新算出后以新值为准");
  assert.equal(c.normalizeComposerMetrics(fee(null, 4_000_000), previous).billing.sessionTotalCostUsd, null, "累计 Token 下降说明发生回退，不沿用旧金额");
  assert.equal(c.normalizeComposerMetrics(fee(null)).billing.sessionTotalCostUsd, null, "没有上一次金额时仍显示 —");
  assert.equal(c.normalizeComposerMetrics(h.value({ totalTokens: 5_500_000, totalIncomplete: true,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: null } }), previous)
    .billing.sessionTotalCostUsd, null, "整会话总量不完整时不沿用");
});

test("后端瞬态读库失败标记 requestTimingUnavailable 时保留同轮速度与平均速度，新轮/回退/确认空计时不沿用", async () => {
  const h = composerMetricsHarness(), c = h.context;
  const base = c.normalizeComposerMetrics(h.value({
    source: "antigravity-acp",
    turnId: "agy-t1",
    steps: 4,
    turnTokens: 200_000,
    totalTokens: 5_000_000,
    timedRequests: 4,
    timedOutputTokens: 1_200,
    requestDurationMs: 20_000,
    avgFirstTokenMs: 1_500,
    avgTokensPerSecond: 87.4,
    avgSpeedTurns: 12,
  }));
  assert.equal(base.tokensPerSecond, 60);
  assert.equal(base.avgTokensPerSecond, 87.4);

  const unavailableRaw = h.value({
    source: "antigravity-acp",
    turnId: "agy-t1",
    steps: 4,
    turnTokens: 200_000,
    totalTokens: 5_000_000,
    timedRequests: null,
    timedOutputTokens: null,
    requestDurationMs: null,
    tokensPerSecond: null,
    avgFirstTokenMs: null,
    avgTokensPerSecond: null,
    avgSpeedTurns: null,
    requestTimingUnavailable: true,
  });
  const kept = c.normalizeComposerMetrics(unavailableRaw, base);
  assert.equal(kept.tokensPerSecond, 60, "同轮瞬态不可用保留上次确认速度");
  assert.equal(kept.requestDurationMs, 20_000);
  assert.equal(kept.avgFirstTokenMs, 1_500);
  assert.equal(kept.avgTokensPerSecond, 87.4, "同轮完整快照保留平均速度");
  assert.equal(kept.avgSpeedTurns, 12);
  assert.equal("requestTimingUnavailable" in kept, false, "瞬态标记不写入持久化快照");

  const nextTurn = c.normalizeComposerMetrics({ ...unavailableRaw, turnId: "agy-t2", totalTokens: 5_200_000 }, base);
  assert.equal(nextTurn.tokensPerSecond, null, "新轮次绝不借用上一轮速度");
  assert.equal(nextTurn.avgTokensPerSecond, null, "跨轮瞬态不可用不借用上一轮快照");

  const rewound = c.normalizeComposerMetrics({ ...unavailableRaw, steps: 3 }, base);
  assert.equal(rewound.tokensPerSecond, null, "步数下降说明发生回退，不沿用旧速度");
  assert.equal(rewound.avgTokensPerSecond, null);

  const incomplete = c.normalizeComposerMetrics({ ...unavailableRaw, totalIncomplete: true, totalTokens: null }, base);
  assert.equal(incomplete.tokensPerSecond, 60, "本轮步数未退仍可保留当前轮速度");
  assert.equal(incomplete.avgTokensPerSecond, null, "整会话不完整时不沿用平均速度");

  const confirmedEmpty = c.normalizeComposerMetrics({ ...unavailableRaw, requestTimingUnavailable: false }, base);
  assert.equal(confirmedEmpty.tokensPerSecond, null, "无瞬态标记说明已确认空计时，必须清空速度");
  assert.equal(confirmedEmpty.avgTokensPerSecond, null);
});


test("Token hover 按当前轮次单行展示实测字段，未返回字段整项隐藏", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(); await h.flush();
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%");
  assert.equal(h.node.title, undefined, "不得向 DOM 写入原生 title 触发浏览器 hover 提示");
  assert.doesNotMatch(h.tooltip(), /输入：|输出：|模型调用|会话累计/);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { firstTokenMs: 1, durationMs: null, cacheHitRate: null }); await h.flush();
  assert.equal(h.tooltip(), "平均首字 1ms");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { firstTokenMs: null, durationMs: null, cacheHitRate: null }); await h.flush();
  assert.equal(h.tooltip(), "");
});


test("Token hover 只展示本轮工具实测区间并集和去重后的上下文压缩耗时", async () => {
  const h = composerMetricsHarness(), c = h.context;
  const turn = c.turns.get("turn-current");
  const tool = (id, fields) => ({ id, type: "commandExecution", status: "completed", ...fields });
  const compact = (id, fields) => ({ id, type: "contextCompaction", status: "completed", ...fields });
  Object.assign(turn, { turnStartedAtMs: 1000, turnCompletedAtMs: 30000, itemsComplete: true, items: [
    tool("parallel-a", { startedAtMs: 2000, completedAtMs: 6000 }),
    tool("parallel-b", { startedAtMs: 4000, completedAtMs: 8000 }),
    tool("event-pair", { startedAtMs: 9500, hoverObservedStartedAtMs: 10000, hoverObservedCompletedAtMs: 12000 }),
    tool("different-clocks", { startedAtMs: 14000, hoverObservedCompletedAtMs: 16000 }),
    tool("outside-turn", { startedAtMs: 200, completedAtMs: 1500 }),
    tool("unsettled", { startedAtMs: 18000, completedAtMs: 22000, status: "inProgress" }),
    tool("question", { type: "dynamicToolCall", tool: "request_user_input", startedAtMs: 18000, completedAtMs: 22000 }),
    compact("compact-a", { nativeId: "native-a", durationMs: 1500, completedAtMs: 13500 }),
    compact("duplicate-a", { nativeId: "native-a", startedAtMs: 11000, completedAtMs: 13500 }),
    compact("compact-b", { hoverObservedStartedAtMs: 14000, hoverObservedCompletedAtMs: 15500 }),
    compact("finish-only", { hoverObservedCompletedAtMs: 16000 }),
    compact("noop", { outcome: "noop", durationMs: 5800 }),
    compact("manual", { source: "manual", durationMs: 1000 }),
  ] });
  c.syncComposerMetrics(); h.complete(); await h.flush();
  assert.match(h.tooltip(), /工具耗时 8s（按事件计时） · 上下文压缩耗时 3s（按事件计时）$/u);
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新增数据不进入底栏");
  assert.equal(h.requests.length, 1, "新增数据不发起额外读取");
  turn.itemsComplete = false; c.messageVersion++; c.renderComposerMetrics();
  assert.doesNotMatch(h.tooltip(), /工具耗时|压缩耗时/u);
  turn.itemsComplete = true; turn.items = [tool("zero", { startedAtMs: 2000, completedAtMs: 2000 })];
  c.messageVersion++; c.renderComposerMetrics();
  assert.match(h.tooltip(), /工具耗时 0ms$/u, "同一个轮次对象发生实时变化后仍重新计算");
  c.turns.set("next-turn", { id: "next-turn", itemsComplete: true, items: [tool("next-only", { startedAtMs: 2000, completedAtMs: 12000 })] }); c.renderComposerMetrics();
  assert.match(h.tooltip(), /工具耗时 0ms$/u, "等新轮统计时弹窗继续保留上一轮已有工具耗时，不混入新轮工具项");

  const claude = composerMetricsHarness(), ctx = claude.context;
  ctx.backend = "claude";
  ctx.turns.get("turn-current").items = [
    tool("native", { toolCallAtMs: 1000, toolResultAtMs: 1250 }),
    tool("other-clock", { toolCallAtMs: 2100, completedAtMs: 5300 }),
    compact("legacy-mixed-clocks", { backend: "claude", startedAtMs: 2000, completedAtMs: 3100 }),
  ];
  ctx.syncComposerMetrics(); claude.complete(0, { source: "claude-native" }); await claude.flush();
  assert.match(claude.tooltip(), /工具耗时 250ms（调用至结果）$/u);
  assert.doesNotMatch(claude.tooltip(), /上下文压缩耗时/u);
});


test("缓存倒计时在总 Token 后显示，满一分钟用分钟，到期隐藏", async () => {
  const h = composerMetricsHarness(), c = h.context, now = c.Date.now();
  for (const [remaining, label] of [[55 * 60_000, "缓存 55分"], [12 * 3_600_000, "缓存 720分"],
    [119_000, "缓存 1分"], [60_000, "缓存 1分"], [59_999, "缓存 60秒"], [59_000, "缓存 59秒"], [1, "缓存 1秒"]]) {
    assert.equal(c.composerMetricsCacheCountdown({ cacheExpiresAtMs: now + remaining }).label, label);
  }
  for (const expiry of [now, now - 1, null, NaN, "120000"])
    assert.equal(c.composerMetricsCacheCountdown({ cacheExpiresAtMs: expiry }), null);
  c.syncComposerMetrics(); h.complete(0, { cacheRemainingMs: 59_000, cacheObservedAtMs: 12,
    cacheExpirySource: "response" }); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M  缓存 59秒");
  assert.equal(h.node.children.at(-1).title, undefined, "底栏缓存项不写入 title，不弹出悬停气泡");
  assert.match(h.node.children.at(-1).attributes["aria-label"], /响应缓存明细估算/);
  const tick = () => {
    const id = c.composerMetricsState.cacheTimer, task = h.timers.get(id);
    h.timers.delete(id); h.advance(task.delay); task.callback();
  };
  tick();
  assert.match(h.text(), /缓存 58秒$/);
  assert.equal(h.requests.length, 1, "本地倒计时不触发统计请求");
  h.advance(58_000); tick();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  assert.equal(c.composerMetricsState.cacheTimer, null);
});


test("缓存截止时间以本机接收时刻换算，同一观察轮询及存档重读不会续期", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(0, { cacheRemainingMs: 3_300_000, cacheExpiresAtMs: 1,
    cacheObservedAtMs: 200, cacheExpirySource: "request" }); await h.flush();
  const expiry = c.composerMetricsState.value.cacheExpiresAtMs;
  assert.equal(expiry, c.Date.now() + 3_300_000, "忽略服务端与客户端的绝对时钟差异");
  assert.equal(Object.hasOwn(c.composerMetricsState.value, "cacheRemainingMs"), false);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { cacheRemainingMs: 3_300_000, cacheObservedAtMs: 200,
    cacheExpirySource: "request" }); await h.flush();
  assert.equal(c.composerMetricsState.value.cacheExpiresAtMs, expiry);
  h.advance(3000);
  assert.equal(c.normalizeComposerMetrics(c.composerMetricsState.value).cacheExpiresAtMs, expiry);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { cacheRemainingMs: 3_600_000, cacheObservedAtMs: 300,
    cacheExpirySource: "response" }); await h.flush();
  assert.ok(c.composerMetricsState.value.cacheExpiresAtMs > expiry, "新的真实缓存观察允许续期");
  for (const remaining of [-1, 86_400_001, NaN, Infinity, "300000"])
    assert.equal(c.normalizeComposerMetrics(h.value({ cacheRemainingMs: remaining })).cacheExpiresAtMs, null);
});


test("缓存倒计时无总用量时隐藏，切换会话、隐藏页面及离线均清理旧计时器", async () => {
  for (const stop of [
    c => { c.document.hidden = true; },
    c => { c.connected = false; },
    c => { c.pageLeaving = true; },
    c => { c.selectedId = "other"; c.thread = { id: "other" }; ++c.selectionVersion; },
  ]) {
    const h = composerMetricsHarness(), c = h.context;
    c.syncComposerMetrics(); h.complete(0, { cacheRemainingMs: 59_000, cacheObservedAtMs: 12 }); await h.flush();
    const timer = c.composerMetricsState.cacheTimer;
    assert.ok(h.timers.has(timer));
    stop(c); c.syncComposerMetrics();
    assert.equal(h.timers.has(timer), false);
  }
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(0, { totalTokens: null, cacheRemainingMs: 59_000 }); await h.flush();
  assert.doesNotMatch(h.text(), /缓存/);
  assert.equal(c.composerMetricsState.cacheTimer, null);
});


test("Token hover 本轮耗时沿用目标的天时分秒格式", async () => {
  const h = composerMetricsHarness(), c = h.context;
  const cases = [
    [5876390, "1h37m56s"],
    [0, "0s"], [999, "0s"], [1000, "1s"], [18620, "18s"],
    [59999, "59s"], [60000, "1m"], [61000, "1m1s"],
    [3599999, "59m59s"], [3600000, "1h0m"],
    [86400000, "1d0h0m"], [90061000, "1d1h1m1s"],
  ];
  for (const [index, [durationMs, expected]] of cases.entries()) {
    h.advance(2001); c.syncComposerMetrics();
    h.complete(index, { durationMs }); await h.flush();
    assert.equal(h.tooltip(), `平均首字 1.24s · 本轮耗时 ${expected} · 缓存命中率 96.8%`);
  }
});


test("侧边会话按自身身份读取 Token 统计，主会话迟到回执不能覆盖", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  c.selectedId = "side-session"; c.thread = { id: "side-session", viewKind: "side", sessionMetrics: h.value() };
  c.turns = new Map([["side-turn", { id: "side-turn", status: "completed" }]]); ++c.selectionVersion;
  c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].payload.threadId, "side-session");
  h.complete(0); await h.flush();
  assert.equal(c.composerMetricsState.value, null);
  h.complete(1); await h.flush();
  assert.equal(c.composerMetricsState.value, null, "即使请求 ID 匹配，也不采信主会话统计源");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { source: "codex-side", turnId: "side-turn", steps: 2, turnTokens: 400, totalTokens: 400,
    requestDurationMs: 1920, firstTokenMs: 1000, durationMs: 4000, cacheHitRate: 0.4 }); await h.flush();
  assert.equal(h.text(), "25tk/s  本轮 2步 400  总 400");
  assert.equal(h.tooltip(), "平均首字 1s · 本轮耗时 4s · 缓存命中率 40%");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(3, { source: "codex-side", turnId: "side-turn", steps: null, turnTokens: null,
    totalTokens: null, tokensPerSecond: null, totalIncomplete: true }); await h.flush();
  assert.equal(h.node.hidden, true, "有缺口时隐藏底栏，不显示 —tk/s 或沿用先前总量");
  h.advance(2001); c.syncComposerMetrics();
  c.document.hidden = true;
  c.syncComposerMetrics();
  assert.equal(h.requests[4].signal.aborted, true, "页面隐藏立即停止统计读取");
  assert.equal(h.timers.size, 0);
});


test("会话底栏统计重复输入不增加读取，后台优先级且与发送状态无依赖", async () => {
  const h = composerMetricsHarness(), c = h.context;
  for (let index = 0; index < 10; ++index) c.syncComposerMetrics();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, "/api/read/sessionMetrics");
  assert.equal(h.requests[0].options.resourcePriority, "background");
  h.complete(); await h.flush();
  assert.equal(h.requests.length, 1);
  assert.equal(h.properties.get("--composer-quota-width"), "120px");
  assert.equal(h.node.dataset.overflow, undefined, "未溢出时不得开启尾部渐隐");
  h.node.clientWidth = 180; h.node.scrollWidth = 210;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, "true", "单行真实溢出时应标记 data-overflow 开启透明渐隐");
  h.node.closest = selector => selector.includes("conversation-pane--side") ? {} : null;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, undefined, "侧边折行会话不应对 Token 统计追加单行渐隐");
  h.node.closest = () => null;
  h.node.scrollWidth = 180;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, undefined, "视口拉宽恢复完整显示后应清除渐隐标记");
  h.node.scrollWidth = 210;
  c.fitComposerMetrics();
  assert.equal(h.node.dataset.overflow, "true");
  h.quota.hidden = true; c.fitComposerMetrics();
  assert.equal(h.properties.get("--composer-quota-width"), "0px");
  const styleCss = loadHarnessCss();
  assert.ok(
    styleCss.hasDeclaration(".composer-anchor > .composer-metrics", "padding", "0 0 0 2px", { media: null }),
    "方案 1 仅保留左侧 2px 内边距以多释放右侧空间",
  );
  assert.ok(
    styleCss.hasDeclaration(
      ".composer-anchor > .composer-metrics[data-overflow=true]",
      "mask-image",
      /^linear-gradient\(to right,\s*#000 calc\(100% - 10px\),\s*transparent\)$/,
      { media: null },
    ),
    "仅溢出时启用 10px 透明 mask-image 渐隐以兼容背景图",
  );
  assert.equal(h.timers.size, 1);
  h.advance(2001); c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
  c.resetComposerMetrics();
  assert.equal(h.node.dataset.overflow, undefined, "重置底栏统计时必须清除残留的渐隐标记");
});


test("会话底栏统计切换实例和授权后中止旧请求，迟到结果不能覆盖新会话", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  c.selectedId = "claude-thread-b"; c.thread = { id: c.selectedId };
  c.instance = "claude:wsl:test"; c.backend = "claude"; ++c.selectionVersion;
  c.session.device.id = "new-device";
  c.syncComposerMetrics();
  assert.equal(h.requests[0].signal.aborted, true);
  h.complete(0); await h.flush();
  assert.equal(c.composerMetricsState.value, null);
  h.complete(1, { source: "claude-native" }); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  assert.equal(h.remembered.length, 1);
  assert.equal(h.remembered[0].value.id, "claude-thread-b");
});


test("新轮未出数前保留上一轮完整底栏，拒绝错会话响应，第一笔请求结算后一并替换", async () => {
  const h = composerMetricsHarness(), c = h.context;
  const legacy = h.value({ tokensPerSecond: 96 });
  delete legacy.requestDurationMs; delete legacy.timedRequests; delete legacy.timedOutputTokens;
  assert.equal(c.normalizeComposerMetrics(legacy).tokensPerSecond, null, "旧缓存不能恢复可见分片推算的速度");
  const partial = c.normalizeComposerMetrics(h.value({ steps: 100, timedRequests: 1, timedOutputTokens: 473, requestDurationMs: 11524, requestTimingSource: "client" }));
  assert.equal(Math.round(partial.tokensPerSecond), 41);
  assert.equal(c.composerRequestDuration(partial), "11.52s", "卡片模型耗时只显示纯耗时数值，不附带括号说明");
  assert.match(c.composerRequestDurationDetail(partial), /1\/100步，473 输出/);
  assert.match(c.composerRequestDurationDetail(partial), /客户端计时/);
  const corrected = c.normalizeComposerMetrics(h.value({ steps: 8, outputTokens: 900, tokensPerSecond: null }), partial);
  assert.equal(corrected.tokensPerSecond, null, "完整同轮快照不复用无法核对身份的旧请求");
  assert.equal(c.normalizeComposerMetrics(h.value({ requestTimingSource: "unknown" })).tokensPerSecond, null);
  assert.equal(c.normalizeComposerMetrics(h.value({ requestTimingSource: "mixed", requestTimingVersion: 2 })).tokensPerSecond, null);
  assert.equal(c.normalizeComposerMetrics(h.value({ requestTimingSource: "proxy", requestTimingVersion: null })).tokensPerSecond, 48);
  assert.equal(c.composerRequestDuration({ ...partial, steps: null }), "11.52s");
  assert.match(c.composerRequestDurationDetail({ ...partial, steps: null }), /已计 1 笔，总步数未知/);
  c.syncComposerMetrics(); h.complete(); await h.flush();
  c.turns.set("next", { id: "next", status: "inProgress" }); ++c.messageVersion;
  c.syncComposerMetrics();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新轮首个有效数据生成前应继续完整显示上一轮数据，绝不显示 —tk/s");
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%", "新轮次尚未返回时弹窗继续保留上一轮已有数据，确保点击可正常打开");
  h.requests[1].resolve({ ok: true, backend: "codex", threadId: "other-thread", metrics: h.value({ turnId: "next" }) });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "turn-current");
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { turnId: "next", inputTokens: null, outputTokens: null, turnTokens: null, steps: null,
    durationMs: 500, tokensPerSecond: null });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "turn-current", "仅有累计值不能覆盖上一轮统计");
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(3, { turnId: "next", inputTokens: 1200, outputTokens: 100, turnTokens: 1300,
    steps: 1, totalTokens: 5001300, requestDurationMs: 1000 });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "next");
  assert.equal(h.text(), "100tk/s  本轮 1步 1.3k  总 5M");
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%");
});


test("会话底栏统计空数据保持隐藏，部分数据仅展示已知项且保留真实零值", async () => {
  const h = composerMetricsHarness(), c = h.context;
  const empty = { inputTokens: null, outputTokens: null, turnTokens: null, steps: null,
    totalTokens: null, durationMs: 200, firstTokenMs: 8560, tokensPerSecond: null };
  c.syncComposerMetrics(); h.complete(0, empty); await h.flush();
  assert.equal(h.node.hidden, true, "仅有 turnId/首 Token 而无实测底栏数据时必须保持隐藏");
  assert.equal(h.text(), "");
  assert.equal(c.composerMetricsState.value, null);
  h.advance(2001); c.syncComposerMetrics();
  h.complete(1, { ...empty, turnTokens: 1234 }); await h.flush();
  assert.equal(h.node.hidden, false);
  assert.equal(h.text(), "本轮 1.2k", "无速度时不显示 —tk/s 占位");
  h.advance(2001); c.syncComposerMetrics();
  h.complete(2, { inputTokens: 0, outputTokens: 0, turnTokens: 0, steps: 0, totalTokens: 0, tokensPerSecond: 0 });
  await h.flush();
  assert.equal(h.text(), "本轮 0步 0  总 0");
});


test("Codex、Claude 和 AGY 新轮次的空响应及失败都保留上一轮统计，不写入空快照", async () => {
  for (const [backend, source] of [["codex", "codex-rollout"], ["claude", "claude-native"], ["antigravity", "antigravity-acp"]]) {
    const h = composerMetricsHarness(), c = h.context;
    c.backend = backend; c.instance = `${backend}:fixture`;
    c.syncComposerMetrics(); h.complete(0, { source }); await h.flush();
    c.turns.set("next", { id: "next", status: "inProgress" }); ++c.messageVersion;
    c.syncComposerMetrics();
    h.requests[1].resolve({ ok: true, threadId: c.selectedId, backend, metrics: null }); await h.flush();
    assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
    assert.equal(h.remembered.length, 1);
    h.advance(2001); c.syncComposerMetrics();
    h.requests[2].reject(new Error("新轮次统计暂不可用")); await h.flush();
    assert.equal(h.node.hidden, false);
    assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
    assert.equal(c.composerMetricsState.value.turnId, "turn-current");
  }
});

test("有速度后回放同轮空占位、读取失败、有效计时清空与恢复，原生用量不被误清", async () => {
  for (const [backend, source] of [["codex", "codex-rollout"], ["antigravity", "antigravity-acp"]]) {
    const h = composerMetricsHarness(), c = h.context;
    c.backend = backend; c.instance = `${backend}:fixture`;
    c.syncComposerMetrics(); h.complete(0, { source }); await h.flush();
    const confirmed = h.text(), initial = c.composerMetricsState.value;
    h.advance(2001); c.syncComposerMetrics();
    h.requests[1].resolve({ ok: true, threadId: c.selectedId, backend, metrics: { source, turnId: initial.turnId } }); await h.flush();
    assert.equal(h.text(), confirmed);
    assert.equal(h.remembered.length, 1, "只有身份的占位不能写回空快照");
    h.advance(2001); c.syncComposerMetrics();
    h.requests[2].reject(new Error("暂不可读")); await h.flush();
    assert.equal(c.composerMetricsState.value, initial);
    h.advance(15001); c.syncComposerMetrics();
    h.complete(3, { source, tokensPerSecond: null }); await h.flush();
    assert.equal(h.text(), "本轮 20步 1M  总 5M", "同轮有效计时缺失时隐藏速度项，绝不显示 —tk/s，并保留原生用量");
    h.advance(2001); c.syncComposerMetrics(); h.complete(4, { source }); await h.flush();
    assert.equal(h.text(), confirmed);
  }
});


test("AGY Token 逐步更新复用数字动画与 hover，结束后降频，重新打开先恢复缓存", async () => {
  const h = composerMetricsHarness({ animate: true }), c = h.context, details = [];
  c.backend = "antigravity"; c.instance = "antigravity:local";
  c.composerTooltips = { update: (_node, _title, content) => details.push(content), clearContent() {} };
  const first = { source: "antigravity-acp", inputTokens: 120, outputTokens: 10, cachedInputTokens: 20,
    turnTokens: 130, totalTokens: 130, steps: 1, requestDurationMs: 2000, durationMs: 2000, cacheHitRate: 1 / 6 };
  const second = { ...first, inputTokens: 255, outputTokens: 25, cachedInputTokens: 45,
    turnTokens: 280, totalTokens: 280, steps: 2, requestDurationMs: 4000, durationMs: 4000, cacheHitRate: 45 / 255 };
  c.syncComposerMetrics(); h.complete(0, first); await h.flush();
  assert.equal(h.text(), "5tk/s  本轮 1步 130  总 130");
  assert.equal(h.animations.length, 0, "首次实际值不从虚构的零滚动");
  assert.ok([...h.timers.values()].some(timer => timer.delay === 2000));
  const number = c.composerMetricsState.metricNumbers.get("turnTokens").node;
  const oldDetails = details.at(-1).key;
  h.advance(2000); c.syncComposerMetrics(); h.complete(1, second); await h.flush();
  assert.equal(h.text(), "6tk/s  本轮 2步 280  总 280");
  assert.equal(c.composerMetricsState.metricNumbers.get("turnTokens").node, number);
  assert.ok(h.animations.length > 0, "实际新用量驱动共用数字动画");
  assert.notEqual(details.at(-1).key, oldDetails, "已打开的明细跟随用量更新");
  c.active = false; c.syncComposerMetrics(); h.complete(2, second); await h.flush();
  assert.ok([...h.timers.values()].some(timer => timer.delay === 15000));
  c.resetComposerMetrics(); c.syncComposerMetrics();
  assert.equal(h.text(), "6tk/s  本轮 2步 280  总 280", "重新打开先复用同会话缓存");
  c.turns.clear(); ++c.messageVersion; c.renderComposerMetrics();
  assert.equal(h.text(), "6tk/s  本轮 2步 280  总 280", "turns 尚未就绪时继续完整展示已恢复缓存，不显示 —tk/s");
  c.turns.set("turn-current", { id: "turn-current", status: "completed" }); ++c.messageVersion;
  const beforeRefresh = h.animations.length;
  h.complete(3, { ...second, outputTokens: 26, turnTokens: 281, totalTokens: 281 });
  await h.flush();
  assert.ok(h.animations.length > beforeRefresh, "缓存恢复后收到新值仍使用数字动画");
  c.resetComposerMetrics();
});


test("AGY 不完整统计不显示尾部小计为总量，全部未知时关闭旧明细", async () => {
  const h = composerMetricsHarness(), c = h.context, cleared = [];
  c.backend = "antigravity"; c.instance = "antigravity:local";
  c.composerTooltips = { update() {}, clearContent: node => cleared.push(node) };
  c.syncComposerMetrics(); h.complete(0, { source: "antigravity-acp" }); await h.flush();
  h.advance(2000); c.syncComposerMetrics();
  h.complete(1, { source: "antigravity-acp", totalIncomplete: true,
    inputTokens: null, outputTokens: null, turnTokens: null, totalTokens: null, steps: null, tokensPerSecond: null });
  await h.flush();
  assert.equal(h.node.hidden, true, "全部未知时隐藏底栏，不显示 —tk/s");
  assert.equal(cleared.at(-1), h.node, "全部未知时关闭旧明细");
  h.advance(2000); c.syncComposerMetrics();
  h.complete(2, { source: "antigravity-acp", totalIncomplete: true,
    inputTokens: 90, outputTokens: 10, cachedInputTokens: 0, turnTokens: 100, totalTokens: null, steps: 1, tokensPerSecond: null });
  await h.flush();
  assert.equal(h.text(), "本轮 1步 100");
});


test("AGY 编辑重发新轮次过渡期收到 totalIncomplete 与仅累计快照时保留上一轮完整底栏", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.backend = "antigravity"; c.instance = "antigravity:local";
  c.syncComposerMetrics();
  h.complete(0, { source: "antigravity-acp", turnId: "turn-current" });
  await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");

  // 模拟原位 editMessage 启动新轮次：先命中 rewound_transcript_len 返回 totalIncomplete 空快照，
  // 随后新 USER_INPUT 落盘返回仅有 totalTokens 与 durationMs 的半成品快照，均不得冲掉上一轮完整底栏。
  c.turns.set("turn-edited", { id: "turn-edited", status: "inProgress" }); ++c.messageVersion;
  c.syncComposerMetrics();
  h.complete(1, {
    source: "antigravity-acp",
    turnId: "turn-edited",
    inputTokens: null, outputTokens: null, turnTokens: null,
    totalTokens: null, steps: null, tokensPerSecond: null,
    totalIncomplete: true,
  });
  await h.flush();
  assert.equal(h.node.hidden, false, "新轮次暂态 totalIncomplete 不得隐藏上一轮底栏");
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "过渡期保留上一轮完整底栏含速度，不显示 —tk/s");
  assert.equal(c.composerMetricsState.value.turnId, "turn-current");
  assert.equal(h.tooltip(), "平均首字 1.24s · 本轮耗时 18s · 缓存命中率 96.8%", "新轮次尚无实测值时弹窗保留上一轮完整详情，不展示残缺数据");

  h.advance(2000); c.syncComposerMetrics();
  h.complete(2, {
    source: "antigravity-acp",
    turnId: "turn-edited",
    inputTokens: null, outputTokens: null, turnTokens: null,
    totalTokens: 9_439_371, steps: null, tokensPerSecond: null,
    durationMs: 13_000,
    billing: { models: [], rows: [], totalTokens: null, totalCostUsd: null, sessionTotalCostUsd: 3.29 },
  });
  await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M", "新轮未生成完整数据前继续保留上一轮完整底栏，待新数据一并替换");
  assert.equal(c.composerMetricsState.value.turnId, "turn-current");

  // 新轮次首步实测值到达后正常切换。
  h.advance(2000); c.syncComposerMetrics();
  h.complete(3, {
    source: "antigravity-acp",
    turnId: "turn-edited",
    inputTokens: 250_000, outputTokens: 256, turnTokens: 250_256,
    totalTokens: 9_689_627, steps: 1, requestDurationMs: 1384,
  });
  await h.flush();
  assert.equal(c.composerMetricsState.value.turnId, "turn-edited");
  assert.equal(h.text(), "185tk/s  本轮 1步 250.3k  总 9.7M");
});


test("会话底栏统计读取失败保留最后实测值，离页停止轮询且旧服务不请求新接口", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics(); h.complete(); await h.flush();
  h.advance(2001); c.syncComposerMetrics();
  h.requests[1].reject(new Error("暂时不可用")); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
  c.document.hidden = true; c.syncComposerMetrics();
  assert.equal(h.node.hidden, true);
  assert.equal(h.timers.size, 0);
  c.document.hidden = false; c.session.capabilities.sessionMetrics = false; c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
});


test("会话底栏统计离线中止读取，旧回执不回写且重新连接立即补读", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.syncComposerMetrics();
  c.connected = false; c.syncComposerMetrics();
  assert.equal(h.requests[0].signal.aborted, true);
  h.complete(); await h.flush();
  assert.equal(c.composerMetricsState.value, null);
  assert.equal(h.requests.length, 1);
  c.connected = true; c.syncComposerMetrics();
  assert.equal(h.requests.length, 2);
  h.complete(1); await h.flush();
  assert.equal(h.text(), "48tk/s  本轮 20步 1M  总 5M");
});


test("会话底栏统计收到 tokenUsageVersion 事件后防抖 120ms 提前拉取，不清空旧快照也不混入占用数据", async () => {
  const h = composerMetricsHarness(), c = h.context;
  c.backend = "antigravity"; c.instance = "antigravity:local";
  const step1 = { source: "antigravity-acp", turnId: "turn-current", steps: 1, turnTokens: 400_000,
    totalTokens: 2_000_000, requestDurationMs: 40_000, inputTokens: 398_000, outputTokens: 2_000 };
  const step2 = { ...step1, steps: 2, turnTokens: 820_000, totalTokens: 2_420_000, outputTokens: 4_060, requestDurationMs: 70_000 };
  const fireMetricsTimer = () => {
    const id = c.composerMetricsState.timer, task = h.timers.get(id);
    assert.ok(task, "应存在待触发的统计定时器");
    h.timers.delete(id); h.advance(task.delay); task.callback();
  };
  c.syncComposerMetrics(); h.complete(0, step1); await h.flush();
  assert.equal(h.text(), "50tk/s  本轮 1步 400k  总 2M");
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 2000);

  // 单步完成触发 thread/tokenUsage/updated，但底栏不读取上下文占用数据，先保留第 1 步快照并改排 120ms 防抖刷新。
  h.advance(300);
  c.thread.tokenUsage = { last: { totalTokens: 422_933 }, modelContextWindow: 1_048_576 };
  c.tokenUsageVersion += 1;
  c.syncComposerMetrics();
  assert.equal(h.requests.length, 1, "防抖窗口内不立刻发请求，等待转录落盘");
  assert.equal(h.text(), "50tk/s  本轮 1步 400k  总 2M", "事件本身不改写或清空底栏");
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 120);

  // 50ms 后突发第二次用量通知，合并为距末次事件 120ms 的单次请求。
  h.advance(50);
  c.tokenUsageVersion += 1;
  c.syncComposerMetrics();
  assert.equal(h.requests.length, 1);
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 120);

  fireMetricsTimer();
  assert.equal(h.requests.length, 2, "120ms 到期后提前拉取，不必空等剩余 2 秒轮询");
  // 若请求在途又收到新用量通知，20ms 后请求完成时应按剩余防抖时间（100ms）补拉。
  c.tokenUsageVersion += 1;
  c.syncComposerMetrics();
  h.advance(20);
  h.complete(1, step2); await h.flush();
  assert.equal(h.text(), "58tk/s  本轮 2步 820k  总 2.4M");
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 100, "在途期间的新事件按剩余防抖时间补拉");

  fireMetricsTimer();
  assert.equal(h.requests.length, 3);
  h.complete(2, step2); await h.flush();
  assert.equal(h.timers.get(c.composerMetricsState.timer).delay, 2000, "无新事件后恢复 2 秒正常执行轮询");
});


test("轮次结束首读未落盘或缺少步数时仅短补刷 2 次后回归 15 秒空闲轮询，不清空上一轮快照", async () => {
  const fireMetricsTimer = (h, c) => {
    const id = c.composerMetricsState.timer, task = h.timers.get(id);
    assert.ok(task, "应存在待触发的统计定时器");
    h.timers.delete(id); h.advance(task.delay); task.callback();
  };

  // 场景 1：新轮次结束时首读只拿到无 steps 的回执，300ms 补刷拿到完整转录后直接回到 15 秒空闲周期。
  const h1 = composerMetricsHarness(), c1 = h1.context;
  c1.backend = "antigravity"; c1.instance = "antigravity:local";
  const prev = { source: "antigravity-acp", turnId: "turn-current", steps: 4, turnTokens: 1_600_000,
    totalTokens: 24_000_000, requestDurationMs: 800 };
  c1.syncComposerMetrics(); h1.complete(0, prev); await h1.flush();
  c1.turns.set("turn-next", { id: "turn-next", status: "inProgress" }); ++c1.messageVersion;
  c1.syncComposerMetrics();
  h1.requests[1].resolve({ ok: true, threadId: c1.selectedId, backend: "antigravity", metrics: null });
  await h1.flush();
  assert.equal(h1.text(), "60tk/s  本轮 4步 1.6M  总 24M", "补刷时保留上一轮完整数据，不显示 —tk/s");

  c1.turns.get("turn-next").status = "completed"; c1.active = false; ++c1.messageVersion;
  c1.syncComposerMetrics();
  assert.equal(h1.requests.length, 3);
  h1.complete(2, { source: "antigravity-acp", turnId: "turn-next", steps: null, turnTokens: 422_933,
    totalTokens: 24_422_933, requestDurationMs: 738 });
  await h1.flush();
  assert.equal(h1.timers.get(c1.composerMetricsState.timer).delay, 300, "缺少 steps 时安排 300ms 短补刷");

  fireMetricsTimer(h1, c1);
  assert.equal(h1.requests.length, 4);
  h1.complete(3, { source: "antigravity-acp", turnId: "turn-next", steps: 1, turnTokens: 422_933,
    totalTokens: 24_422_933, requestDurationMs: 738 });
  await h1.flush();
  assert.equal(h1.text(), "65tk/s  本轮 1步 422.9k  总 24.4M");
  assert.equal(h1.timers.get(c1.composerMetricsState.timer).delay, 15000, "补齐后立刻回到 15 秒空闲周期");

  // 场景 2：首读及 300ms、1000ms 均未落盘（如空轮/取消），最多补刷 2 次后收敛回 15 秒。
  const h2 = composerMetricsHarness(), c2 = h2.context;
  c2.syncComposerMetrics(); h2.complete(0); await h2.flush();
  c2.turns.set("turn-empty", { id: "turn-empty", status: "completed" }); c2.active = false; ++c2.messageVersion;
  c2.syncComposerMetrics();
  h2.requests[1].resolve({ ok: true, threadId: c2.selectedId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.text(), "48tk/s  本轮 20步 1M  总 5M", "补刷扑空仍保留上一轮完整数据，不显示 —tk/s");
  assert.equal(h2.timers.get(c2.composerMetricsState.timer).delay, 300);
  fireMetricsTimer(h2, c2);
  h2.requests[2].resolve({ ok: true, threadId: c2.selectedId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.timers.get(c2.composerMetricsState.timer).delay, 1000);
  fireMetricsTimer(h2, c2);
  h2.requests[3].resolve({ ok: true, threadId: c2.selectedId, backend: "codex", metrics: null });
  await h2.flush();
  assert.equal(h2.timers.get(c2.composerMetricsState.timer).delay, 15000, "2 次短补刷后收敛回 15 秒");

  // 场景 3：多步末步刚收到 tokenUsageVersion 5ms 后轮次结束，若首读仍是旧步数则短补刷拿到末步。
  const h3 = composerMetricsHarness(), c3 = h3.context;
  c3.backend = "antigravity"; c3.instance = "antigravity:local";
  const s1 = { source: "antigravity-acp", turnId: "turn-current", steps: 1, turnTokens: 400_000,
    totalTokens: 1_400_000, requestDurationMs: 960 };
  const s2 = { ...s1, steps: 2, turnTokens: 820_000, totalTokens: 1_820_000, outputTokens: 120, requestDurationMs: 2000 };
  c3.syncComposerMetrics(); h3.complete(0, s1); await h3.flush();
  h3.advance(500);
  c3.tokenUsageVersion += 1; c3.syncComposerMetrics();
  h3.advance(5);
  c3.active = false; c3.syncComposerMetrics();
  assert.equal(h3.requests.length, 2, "turn/completed 立即触发首读");
  h3.complete(1, s1); await h3.flush();
  assert.equal(h3.timers.get(c3.composerMetricsState.timer).delay, 300, "刚有新用量通知但步数未前进时补刷一次");
  fireMetricsTimer(h3, c3);
  h3.complete(2, s2); await h3.flush();
  assert.equal(h3.text(), "60tk/s  本轮 2步 820k  总 1.8M");
  assert.equal(h3.timers.get(c3.composerMetricsState.timer).delay, 15000);
  const late = composerMetricsHarness(), lc = late.context;
  lc.syncComposerMetrics(); late.complete(0); await late.flush();
  lc.active = false; ++lc.messageVersion; lc.syncComposerMetrics();
  late.complete(1, { steps: 2, timedRequests: 1, timedOutputTokens: 48, requestDurationMs: 1000 }); await late.flush();
  assert.equal(late.timers.get(lc.composerMetricsState.timer).delay, 300, "最终步数已到但时长尚缺也要补读");
});


test("Token 数字从个位开始向上滚动到 11，下降时反向经过数字且首次显示不补零", async () => {
  const h = composerMetricsHarness({ animate: true }), state = {}, c = h.context;
  const node = c.composerMetricNumber(state, "tokens", 0);
  assert.equal(node.textContent, "0");
  assert.equal(h.animations.length, 0, "首次真实值不从虚构的零滚入");
  c.composerMetricNumber(state, "tokens", 11);
  assert.equal(node.textContent, "11", "动画轨道不污染真实文本、复制或读屏内容");
  const tracks = h.animations.filter(animation => animation.target.className === "composer-metric-track");
  const ones = tracks.find(animation => animation.options.delay === 0);
  assert.equal(ones.target.dataset.digits, "0\n1\n2\n3\n4\n5\n6\n7\n8\n9\n0\n1");
  assert.equal(ones.frames[0].transform, "translateY(0em)");
  assert.equal(ones.frames[1].transform, "translateY(-11em)");
  assert.ok(tracks.some(animation => animation.options.delay > 0), "个位先动，高位随后启动");
  for (const animation of h.animations) animation.finish();
  await h.flush();
  assert.equal(node.classList.contains("composer-metric-animating"), false);
  const before = h.animations.length;
  c.composerMetricNumber(state, "tokens", 9);
  const down = h.animations.slice(before).find(animation => animation.target.className === "composer-metric-track");
  assert.equal(down.target.dataset.digits, "9\n0\n1");
  assert.equal(down.frames[0].transform, "translateY(-2em)");
  assert.equal(down.frames[1].transform, "translateY(0em)");
  assert.equal(node.textContent, "9");
});


test("Token 大跳变滚动圈数和时长有上限，单位切换过渡且数值格式不回退", () => {
  const h = composerMetricsHarness({ animate: true }), c = h.context, state = {};
  c.composerMetricNumber(state, "tokens", 0);
  c.composerMetricNumber(state, "tokens", Number.MAX_SAFE_INTEGER);
  for (const animation of h.animations) {
    assert.ok(animation.options.delay + animation.options.duration <= 700);
    if (animation.target.className === "composer-metric-track")
      assert.ok(animation.target.dataset.digits.split("\n").length <= 20);
  }
  const compact = {}, start = h.animations.length;
  const node = c.composerMetricNumber(compact, "total", 999, c.composerMetricsCompact);
  c.composerMetricNumber(compact, "total", 1000, c.composerMetricsCompact);
  assert.equal(node.textContent, "1k");
  assert.equal(h.animations.length, start + 1);
  assert.equal(h.animations.at(-1).target, node, "跨单位时整体过渡，不显示混用单位的中间数");
  c.composerMetricNumber(compact, "total", 1001, c.composerMetricsCompact);
  assert.equal(h.animations.length, start + 1, "格式化结果未变化不重复启动动画");
  c.composerMetricNumber(compact, "total", 980, c.composerMetricsCompact);
  assert.equal(h.animations.at(-1).frames[0].transform, "translateY(-.4em)");
});


test("Token 新数值取消旧动画，迟到完成不清理新动画，切换会话会释放全部轨道", async () => {
  const h = composerMetricsHarness({ animate: true }), c = h.context, state = {};
  c.composerMetricNumber(state, "tokens", 0);
  const node = c.composerMetricNumber(state, "tokens", 11), old = [...h.animations];
  c.composerMetricNumber(state, "tokens", 12);
  assert.ok(old.every(animation => animation.cancelled));
  await h.flush();
  assert.equal(node.textContent, "12");
  assert.equal(node.classList.contains("composer-metric-animating"), true, "旧 Promise 不能清理最新动画");
  c.composerMetricsState = state;
  c.resetComposerMetrics();
  await h.flush();
  assert.ok(h.animations.every(animation => animation.cancelled));
  assert.equal(node.classList.contains("composer-metric-animating"), false);
  assert.equal(node.children.length, 1, "释放动画层，只留下真实数值");
  assert.equal(h.node.hidden, true);
});


test("Token 减少动态效果时直接更新，等待新轮次数据也不会重复触发滚动", async () => {
  const reduced = composerMetricsHarness({ animate: true, reducedMotion: true }), state = {};
  reduced.context.composerMetricNumber(state, "tokens", 0);
  reduced.context.composerMetricNumber(state, "tokens", 11);
  assert.equal(reduced.animations.length, 0);
  assert.equal(state.metricNumbers.get("tokens").node.textContent, "11");
  const h = composerMetricsHarness({ animate: true }), c = h.context;
  c.syncComposerMetrics(); h.complete(); await h.flush();
  assert.equal(h.animations.length, 0);
  c.turns.set("next", { id: "next", status: "inProgress" }); ++c.messageVersion;
  c.syncComposerMetrics();
  assert.equal(h.animations.length, 0, "保留上一轮时不重播旧数字");
  h.complete(1, { turnId: "next", steps: 21, turnTokens: 1100000 }); await h.flush();
  assert.ok(h.animations.length > 0);
  assert.equal(h.text(), "48tk/s  本轮 21步 1.1M  总 5M");
});


function promptEndFocusHarness({ android = false, elvesClient = false, coarseTouch = false } = {}) {
  const listeners = new Map(), restores = [], resized = [];
  const events = {
    addEventListener(name, action) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(action);
    },
    removeEventListener(name, action) { listeners.get(name)?.delete(action); }
  };
  const document = { ...events, activeElement: null, hidden: false, documentElement: { dataset: {} },
    hasFocus: () => true, querySelector: () => context.dialog ? {} : null };
  const prompt = { value: "保留的多行草稿\n接着编辑", isConnected: true, disabled: false, focusCalls: 0,
    querySelector: () => context.tokenOnly ? {} : null,
    closest: () => context.inert ? {} : null,
    focus(options) { ++this.focusCalls; this.focusOptions = options; document.activeElement = this; } };
  const context = nodeVm.createContext({ document, window: events, selectedId: "thread-b", selectionVersion: 2,
    session: { device: { id: "device", createdAtMs: 1 } }, pageLeaving: false, dialog: false, inert: false, tokenOnly: false,
    isAndroidContainer: () => android,
    isElvesClient: () => elvesClient,
    matchMedia: query => ({ matches: /\(hover:\s*none\)\s*and\s*\(pointer:\s*coarse\)/.test(query) ? coarseTouch : false }),
    $: () => prompt, privateInputScope: value => JSON.stringify(value.device),
    setPromptSelection: (...values) => restores.push(values),
    resizeEditorInput: (...values) => resized.push(values) });
  nodeVm.runInContext(sourceSection("function promptHasContent(", "function skillToken("), context);
  return { context, prompt, document, restores, resized, listeners,
    emit(name) { for (const action of [...listeners.get(name) || []]) action(); } };
}


test("切换到有草稿的会话后只定位末尾一次，空编辑框在 PC 端自动聚焦且触屏与 Android 不误弹软键盘", () => {
  const h = promptEndFocusHarness();
  h.context.requestPromptEndFocus();
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.prompt.focusOptions.preventScroll, true);
  assert.equal(h.restores[0][1], h.prompt.value.length);
  assert.equal(h.resized[0][1].followEnd, true);
  assert.equal(h.prompt.value, "保留的多行草稿\n接着编辑");
  h.context.syncRequestedPromptEndFocus();
  assert.equal(h.restores.length, 1);
  assert.ok([...h.listeners.values()].every(items => items.size === 0), "成功定位后释放监听");

  // PC 网页与 Elves 客户端：无内容会话切换后自动将光标放入编辑区。
  for (const options of [{}, { elvesClient: true, coarseTouch: true }]) {
    const empty = promptEndFocusHarness(options);
    empty.prompt.value = "";
    assert.equal(empty.context.focusPromptEnd(empty.prompt), false, "未传 allowEmpty 时保持原有有内容才聚焦契约");
    empty.context.requestPromptEndFocus();
    assert.equal(empty.prompt.focusCalls, 1, "PC 端空编辑框切换会话后应自动获得焦点");
    assert.equal(empty.prompt.focusOptions.preventScroll, true);
    assert.equal(empty.restores[0][1], 0);
    assert.ok([...empty.listeners.values()].every(items => items.size === 0), "空编辑框聚焦成功后同样释放监听");
  }

  // Android 容器与纯触屏移动网页：空编辑框不自动聚焦以免弹出软键盘；有行内标签或正文时仍按原规则定位末尾。
  for (const options of [{ android: true }, { coarseTouch: true }]) {
    const mobileEmpty = promptEndFocusHarness(options);
    mobileEmpty.prompt.value = "";
    mobileEmpty.context.requestPromptEndFocus();
    assert.equal(mobileEmpty.prompt.focusCalls, 0, "Android 与纯触屏空编辑框不自动聚焦");
    mobileEmpty.context.tokenOnly = true;
    mobileEmpty.context.requestPromptEndFocus();
    assert.equal(mobileEmpty.prompt.focusCalls, 1);
    assert.equal(mobileEmpty.restores[0][1], 0, "仅标签也按正文末尾定位，由选区函数越过不可编辑标记");
  }
});


test("会话输入框延迟启用后才定位，等待期间的新操作和归属变化取消旧请求", () => {
  for (const initialValue of ["保留的多行草稿\n接着编辑", ""]) {
    const delayed = promptEndFocusHarness();
    delayed.prompt.value = initialValue;
    delayed.prompt.disabled = true;
    delayed.context.requestPromptEndFocus();
    assert.equal(delayed.restores.length, 0);
    delayed.prompt.disabled = false;
    delayed.context.syncRequestedPromptEndFocus();
    assert.equal(delayed.restores.length, 1);
    assert.equal(delayed.restores[0][1], initialValue.length);
  }
  for (const cancel of [
    h => h.emit("pointerdown"), h => h.emit("keydown"), h => h.emit("beforeinput"),
    h => h.emit("compositionstart"), h => h.emit("visibilitychange"), h => h.emit("blur"), h => h.emit("pagehide"),
    h => { h.context.selectedId = "thread-c"; }, h => { h.context.selectionVersion++; },
    h => { h.context.session.device.createdAtMs++; }, h => { h.context.pageLeaving = true; },
    h => { h.context.dialog = true; }, h => { h.context.inert = true; }, h => { h.document.hidden = true; },
  ]) {
    const h = promptEndFocusHarness();
    h.prompt.value = "";
    h.prompt.disabled = true; h.context.requestPromptEndFocus();
    cancel(h);
    h.prompt.disabled = false; h.context.syncRequestedPromptEndFocus();
    assert.equal(h.restores.length, 0);
    assert.ok([...h.listeners.values()].every(items => items.size === 0), "取消后释放全部旧监听");
  }
});


test("会话切换在最终草稿恢复后请求末尾定位，同一会话刷新不新增请求", async () => {
  const h = sideCreationNavigationHarness(), requests = [];
  Object.assign(h.context, { threadEphemeralState: () => false, isMissingThreadError: () => false,
    notifiedQueue: null, notifiedQueueEdits: null });
  h.context.requestPromptEndFocus = () => requests.push(h.prompt.value);
  h.context.syncRequestedPromptEndFocus = () => {};
  h.context.restoreQueuedMessageEdit = () => { h.prompt.value = "排队编辑的最新内容"; };
  await h.context.selectThread("other");
  assert.deepEqual(requests, ["排队编辑的最新内容"], "必须在普通草稿被排队编辑接替后取最终内容");
  await h.context.selectThread("other", { force: true });
  assert.equal(requests.length, 1, "强制补读当前会话也不能重置光标");

  // 用户要求（2026-12-09）：不再跨端自动拉回服务端未提交排队编辑事务，也不抢占输入框焦点。
  const focusedRestore = unfinishedQueueEditHarness();
  let refocusCount = 0;
  focusedRestore.context.document = { activeElement: focusedRestore.prompt };
  focusedRestore.context.requestPromptEndFocus = () => { ++refocusCount; };
  assert.equal(focusedRestore.context.restoreUnfinishedQueuedMessageEdit(), false);
  assert.equal(refocusCount, 0, "不再跨端拉回排队编辑或触发额外焦点请求");

  const unfocusedRestore = unfinishedQueueEditHarness();
  let unfocusedRefocus = 0;
  unfocusedRestore.context.document = { activeElement: {} };
  unfocusedRestore.context.requestPromptEndFocus = () => { ++unfocusedRefocus; };
  assert.equal(unfocusedRestore.context.restoreUnfinishedQueuedMessageEdit(), false);
  assert.equal(unfocusedRefocus, 0, "焦点不在编辑区时同样不拉回排队编辑或抢焦点");

  // startNewChat 统一走 canMainPaneTakeFocus + focusPromptEnd(..., { allowEmpty: true })，与切会话共用跨端焦点策略。
  assert.match(remoteSource.moduleText("features/conversation/selection.js"),
    /const mainPromptEl = getMainPaneRef\("prompt"\);\s*if \(focus && canMainPaneTakeFocus\(mainPromptEl\)\) focusPromptEnd\(mainPromptEl, \{ allowEmpty: true \}\);/);
});


test("独立客户端切回前台时恢复编辑框焦点和光标，其他控件不抢焦点", () => {
  const selection = { start: 4, end: 4, startTokens: new Set(), endTokens: new Set() }, restores = [];
  const prompt = { isConnected: true, disabled: false, focusCalls: 0,
    focus(options) { this.focusCalls += 1; this.focusOptions = options; document.activeElement = this; } };
  const document = { activeElement: prompt, hidden: false, focused: true, hasFocus() { return this.focused; } };
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, document, selectedId: "main",
    selectionToken: "main-selection", session: { device: { id: "device" } }, privateInputScope: () => "device",
    $: selector => selector === "#prompt" ? prompt : null, promptSelection: () => selection,
    setPromptSelection: (...args) => restores.push(args) });
  nodeVm.runInContext(sourceSection("let promptFocusSnapshot", "function resumePage"), context);
  context.rememberPromptFocus(); document.activeElement = null; context.restorePromptFocus();
  assert.equal(prompt.focusCalls, 1);
  assert.equal(prompt.focusOptions.preventScroll, true);
  assert.equal(restores.length, 1);
  assert.equal(restores[0][0], prompt);
  assert.equal(restores[0][1], 4);
  assert.equal(restores[0][2], 4);
  context.restorePromptFocus();
  assert.equal(prompt.focusCalls, 1, "focus 与 visible 连续触发不能重复恢复");
  document.activeElement = {}; context.rememberPromptFocus(); context.restorePromptFocus();
  assert.equal(prompt.focusCalls, 1, "后台前使用其他控件时不能抢走焦点");
  document.activeElement = prompt; context.rememberPromptFocus(); document.focused = false; context.restorePromptFocus();
  assert.equal(prompt.focusCalls, 1, "窗口尚未取得前台焦点时保留快照等待");
  document.focused = true; context.restorePromptFocus();
  assert.equal(prompt.focusCalls, 2);
  assert.match(app, /window\.addEventListener\("focus", restorePromptFocus\)/);
});


function composerFocusHarness() {
  const listeners = new Map(), restores = [], body = {}, root = {};
  const document = { activeElement: null, body, documentElement: root, hidden: false, focused: true,
    hasFocus() { return this.focused; },
    querySelector: () => context.dialog ? {} : null,
    addEventListener: (type, action) => listeners.set(type, action) };
  const prompt = { isConnected: true, disabled: false, focusCalls: 0,
    contains: target => target === prompt,
    closest: () => context.inert ? {} : null,
    focus() { this.focusCalls++; if (context.focusEffective) document.activeElement = this; } };
  document.activeElement = prompt;
  const context = nodeVm.createContext({ document, selectedId: "main", selectionToken: "main-selection",
    session: { device: { id: "device", createdAtMs: 1 } }, focusEffective: true, dialog: false, inert: false,
    $: selector => selector === "#prompt" ? prompt : null,
    privateInputScope: session => JSON.stringify(session.device),
    promptSelection: () => ({ start: 4, end: 9 }),
    setPromptSelection: (...args) => restores.push(args) });
  nodeVm.runInContext(sourceSection("let promptFocusSnapshot", "function resumePage"), context);
  context.installPromptFocusTracking();
  const losePromptFirst = () => {
    document.activeElement = body;
    listeners.get("focusout")({ target: prompt, relatedTarget: null });
    context.rememberPromptFocus();
  };
  return { context, document, prompt, listeners, restores, losePromptFirst };
}


test("编辑框先于窗口失焦时仍保存原选区，切回后可以继续编辑和粘贴", () => {
  const h = composerFocusHarness();
  h.losePromptFirst();
  h.context.restorePromptFocus();
  assert.equal(h.document.activeElement, h.prompt);
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.restores[0][1], 4);
  assert.equal(h.restores[0][2], 9);
  h.context.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1, "多个前台事件不能重复改写选区");
});


test("WebView 尚未拿到焦点或 focus 未生效时保留选区，实际成功后才结束恢复", () => {
  const h = composerFocusHarness();
  h.losePromptFirst();
  h.document.focused = false;
  h.context.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 0);
  h.document.focused = true;
  h.context.focusEffective = false;
  h.context.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 1);
  assert.equal(h.restores.length, 0);
  h.context.focusEffective = true;
  h.context.restorePromptFocus();
  assert.equal(h.prompt.focusCalls, 2);
  assert.equal(h.restores.length, 1);
});


test("切换会话、授权、弹窗、禁用及主动改变焦点后，旧编辑框快照不得抢焦点", () => {
  for (const change of [
    h => { h.context.selectedId = "other"; },
    h => { h.context.selectionToken = "new-selection"; },
    h => { h.context.session.device.createdAtMs++; },
    h => { h.context.$ = () => ({ ...h.prompt }); },
    h => { h.context.dialog = true; },
    h => { h.context.inert = true; },
    h => { h.prompt.disabled = true; },
    h => { h.document.activeElement = {}; },
    h => { h.listeners.get("focusin")({ target: {} }); },
    h => { h.listeners.get("pointerdown")({ target: {} }); },
    h => { h.listeners.get("focusout")({ target: h.prompt, relatedTarget: {} }); },
  ]) {
    const h = composerFocusHarness();
    h.losePromptFirst();
    change(h);
    h.context.restorePromptFocus();
    assert.equal(h.prompt.focusCalls, 0);
    assert.equal(h.restores.length, 0);
  }
});


test("编辑器被动刷新保留手动滚动位置，仅实际末尾输入时跟随底部", () => {
  const input = { isConnected: true, style: {}, value: "line\n", selectionStart: 5, selectionEnd: 5,
    scrollHeight: 240, scrollTop: 0 };
  let height = "";
  Object.defineProperty(input.style, "height", {
    get: () => height,
    set(value) { height = value; if (value === "auto") input.scrollTop = 0; }
  });
  const context = nodeVm.createContext({ nativeConnectionVersion: 1, document: { activeElement: input },
    getComputedStyle: () => ({ minHeight: "80", maxHeight: "180" }) });
  nodeVm.runInContext(sourceSection("function resizeEditorInput(", "function resizeComposerInput("), context);
  context.resizeEditorInput(input);
  assert.equal(input.style.height, "180px");
  assert.equal(input.style.overflowY, "auto");
  assert.equal(input.scrollTop, 0, "光标仍在末尾，手动滚到顶部后普通刷新不能拉回底部");
  input.scrollTop = 72; context.resizeEditorInput(input);
  assert.equal(input.scrollTop, 72, "重算高度可能临时重置滚动位置，普通刷新须恢复原位置");
  context.resizeEditorInput(input, { followEnd: true });
  assert.equal(input.scrollTop, 240, "末尾回车后跟随到最新内容底部");
  input.selectionStart = input.selectionEnd = 1; input.scrollTop = 72;
  context.resizeEditorInput(input, { followEnd: true });
  assert.equal(input.scrollTop, 72, "编辑中间内容不能强制跳到底部");
  input.selectionEnd = 5; context.resizeEditorInput(input, { followEnd: true });
  assert.equal(input.scrollTop, 72, "存在选区时不强制跳到底部");
  input.selectionStart = 5; context.document.activeElement = null;
  context.resizeEditorInput(input, { followEnd: true });
  assert.equal(input.scrollTop, 72, "非当前编辑框不能因迟到输入回调跳到底部");
  input.selectionStart = input.selectionEnd = 5; input.scrollHeight = 80; context.resizeEditorInput(input);
  assert.equal(input.scrollTop, 0, "内容无需滚动时沿用原顶部位置");
});


test("普通输入、换行、粘贴和输入法允许跟随末尾，撤销重做保留恢复的阅读位置", () => {
  const { context } = queuedEditPersistenceHarness(), updates = [];
  context.updateComposer = options => updates.push(options);
  for (const event of [
    { inputType: "insertText" }, { inputType: "insertParagraph" }, { key: "Enter" }, { type: "paste" },
    { inputType: "insertCompositionText", isComposing: true }, { type: "compositionend" },
    { inputType: "historyUndo" }, { inputType: "historyRedo" }
  ]) {
    context.handlePromptInput(event, { preserveCanonical: true });
    assert.equal(updates.at(-1)?.followEnd, !["historyUndo", "historyRedo"].includes(event.inputType),
      `跟随请求须区分实际编辑与恢复历史：${JSON.stringify(event)}`);
  }
});


test("会话编辑区 ProseMirror 单源文档模型：剪切、清空、跨原子删标签不复活、多行尾换行与历史撤销均由规范文档驱动", async () => {
  const pmVendor = await import("../../assets/harness/vendor/prosemirror.esm.js");
  const skillPathMod = await import("../../assets/harness/skill-path.js");
  const pmCtx = rawVm.createContext({
    ...pmVendor,
    ...skillPathMod,
    Set, Map, WeakMap, WeakSet, Array, String, Number, Math, Object, JSON, RegExp, Date, Error, Promise, Boolean,
    element: () => ({}),
    icon: () => ({}),
    goalComposerIcon: () => ({}),
    scheduledTimeLabel: () => "10:00"
  });
  rawVm.runInContext(remoteSource.moduleText("features/composer/prosemirror-prompt.js"), pmCtx);

  const makeState = (text, skills = [], goalMode = false, scheduledAt = null) => {
    const doc = pmCtx.buildDocFromParts(text, skills, goalMode, scheduledAt);
    return pmVendor.EditorState.create({
      doc,
      plugins: [pmVendor.history({ depth: 100, newGroupDelay: 0 }), pmCtx.createInvariantsPlugin()]
    });
  };

  // 1) 删除部分内容保留剩余正文，且单步 prosemirror-history 可精准撤销/重做。
  let st = makeState("Hello world");
  st = st.apply(st.tr.delete(7, 12).setMeta("inputType", "deleteByCut"));
  assert.equal(pmCtx.docToPlainText(st.doc), "Hello ", "剪切后文档纯文本应为剩余内容");
  let nextState = st;
  assert.equal(pmVendor.undo(st, tr => { nextState = st.apply(tr); }), true, "剪切后必须支持撤销");
  assert.equal(pmCtx.docToPlainText(nextState.doc), "Hello world", "撤销后应完整恢复原文本");

  // 2) 全选删除多行内容后文档彻底清空。
  st = makeState("第一行\n第二行");
  st = st.apply(st.tr.delete(1, st.doc.content.size - 1));
  assert.equal(pmCtx.docToPlainText(st.doc), "", "全选删除后编辑区纯文本应为空");

  // 3) 跨目标/定时/Skill 原子节点剪切后，extractStateFromDoc 不得复活已删标签。
  const skill = { name: "demo-skill", path: "/skills/demo/SKILL.md", _offset: 0 };
  st = makeState("alpha beta", [skill], true, null);
  const beforeCut = pmCtx.extractStateFromDoc(st.doc);
  assert.equal(beforeCut.hasGoal, true);
  assert.equal(beforeCut.skills.length, 1);
  // 删掉 goalBadge(1..2) + skillMention(2..3) + "alpha "(3..9)，仅留 "beta"
  st = st.apply(st.tr.delete(1, 9));
  const afterGoalCut = pmCtx.extractStateFromDoc(st.doc);
  assert.equal(afterGoalCut.text, "beta", "跨目标与 Skill 剪切后应保留剩余文本");
  assert.equal(afterGoalCut.hasGoal, false, "被剪掉的目标标签不得复活");
  assert.deepEqual([...afterGoalCut.skills], [], "被剪掉的内联 Skill 不得复活");

  st = makeState(" scheduled text", [], false, Date.now() + 60_000);
  // 删掉 scheduledBadge(1..2) + " scheduled "(2..13)，仅留 "text"
  st = st.apply(st.tr.delete(1, 13));
  const afterScheduledCut = pmCtx.extractStateFromDoc(st.doc);
  assert.equal(afterScheduledCut.text, "text");
  assert.equal(afterScheduledCut.scheduledAtMs, null, "被剪掉的定时标签不得复活");

  // 4) 仅剩目标标签而正文被删空时应标记 goal-only；删除次行留下末尾换行时以两段落自然表达，无需 <br data-prompt-tail>。
  const classState = new Set();
  const fakePrompt = {
    classList: {
      toggle(name, force) {
        if (force) classState.add(name); else classState.delete(name);
        return Boolean(force);
      },
      contains: name => classState.has(name)
    }
  };
  st = makeState("body", [], true, null);
  st = st.apply(st.tr.delete(2, 6));
  pmCtx.syncPromptEmptyClasses(fakePrompt, st.doc);
  assert.equal(fakePrompt.classList.contains("goal-only"), true, "剪空正文仅剩目标标签时应进入 goal-only 状态");
  assert.equal(fakePrompt.classList.contains("is-empty"), false);

  st = makeState("line1\nline2");
  st = st.apply(st.tr.delete(8, 13));
  assert.equal(pmCtx.docToPlainText(st.doc), "line1\n", "删去次行内容后两段落文档应自然表达末尾换行");
  assert.equal(st.doc.childCount, 2);

  // 5) 多行纯文本切片替换直接更新单源文档，不依赖旁路规范文本缓存。
  st = makeState("old");
  st = st.apply(st.tr.replaceRange(4, 4, pmCtx.buildPlainTextSlice("+pasted\nnext")));
  assert.equal(pmCtx.docToPlainText(st.doc), "old+pasted\nnext");

  const promptEditorSrc = await readFile(new URL("../../assets/harness/features/composer/prompt-editor.js", import.meta.url), "utf8");
  assert.doesNotMatch(promptEditorSrc, /_elvesCanonicalText/, "切换 ProseMirror 后不得保留旁路 _elvesCanonicalText 缓存");
});


test("编辑区加号保持正常前景色和交互背景，提示词优化始终使用同一个彩色图标", async () => {
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".composer-add-button", "color", "var(--text)", { media: null }));
  assert.ok(css.hasDeclaration(".prompt-optimize-button", "color", "var(--text)", { media: null }));
  assert.ok(
    css.hasDeclaration(".slash-command-option .slash-command-icon", "color", "var(--text)", { media: null }),
    "未选中的 / 命令图标应使用正文前景色",
  );
  assert.ok(css.hasDeclaration(
    ".composer-toolbar .composer-add-button:is(:focus-visible, :active, [aria-expanded=true])",
    "background",
    /^var\(--composer-hover,\s*var\(--hover\)\)$/,
  ));
  assert.ok(css.hasDeclaration(
    ".composer-toolbar .composer-add-button:hover:not(:disabled)",
    "background",
    /^var\(--composer-hover,\s*var\(--hover\)\)$/,
  ));
  assert.ok(css.hasDeclaration(".composer-add-button:active:not(:disabled)", "opacity", "1"));
  const control = { children: [], append(...children) { this.children.push(...children); } };
  const context = rawVm.createContext({
    optimizeBtn: control,
    element: (tag, className, textContent) => ({ tag, className, textContent, setAttribute() {} }),
  });
  rawVm.runInContext(sourceSection("function promptOptimizationIcon(", "function icon(")
    + sourceSection("  optimizeBtn.append(promptOptimizationIcon());", "  const contextInfoBtn ="), context);
  assert.equal(control.children.length, 1, "工具栏只创建彩色图标，不保留完成态单色替代图标");
  assert.equal(control.children[0].className, "prompt-optimize-emoji");
  assert.equal(control.children[0].textContent, "\u2728\uFE0F");
  assert.equal(
    css.findRules(/\.prompt-optimize-button\[data-state=optimized\]/)
      .some(rule => rule.declarations.some(d => d.prop === "display" && d.value === "none")),
    false,
  );
  assert.ok(css.hasDeclaration(
    ".prompt-optimize-emoji",
    "font-family",
    /"Segoe UI Emoji",\s*"Apple Color Emoji",\s*"Noto Color Emoji"/,
  ));
});


test("Claude 斜杠菜单复用 Skill 列表与压缩目标底栏，支持搜索、键盘和原生命令插入", async () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  c.skillScope = c.activeSkillCatalogContext().scope;
  c.skillChoices = [h.skill("review"), h.skill("plugin:check")];
  c.renderSkillMenu();
  assert.equal(h.menu.hidden, false);
  assert.equal(h.menu.children[0].children.length, 2);
  assert.ok(h.menu.children[1].className.split(" ").includes("skill-menu-footer"));
  assert.equal(h.menu.children[1].children.length, 3);
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["skill", "skill", "compact", "goal", "promptOptimize"]);
  c.moveSlashIndex(c.slashMenuEntries(), 1);
  assert.equal(c.skillIndex, 1);
  h.prompt.value = "/rev"; h.prompt.selectionStart = h.prompt.selectionEnd = 4;
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.skill?.name), ["review"]);
  c.selectSkill(h.skill("review"));
  assert.equal(h.prompt.value, "/review ");
  assert.equal(c.selectedSkills.length, 0, "Claude 不发送 Codex 的 Skill 路径");
  assert.equal(h.menu.hidden, true);
  // 用户要求在已有文字或文件内容后面输入 / 时同样显示并可原位插入 Skill（Claude 与 Antigravity 共用规则）。
  h.prompt.value = "解释 /"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["skill", "skill", "compact", "goal", "promptOptimize"],
    "已有内容后输入 / 必须同样展示可用 Skill");
  c.selectSkill(h.skill("review"));
  assert.equal(h.prompt.value, "解释 /review ", "选中 Skill 应原位替换 / 查询并保留前文");
  h.prompt.value = "文件路径 README.md /plug"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.skill?.name), ["plugin:check"]);
  c.selectSkill(h.skill("plugin:check"));
  assert.equal(h.prompt.value, "文件路径 README.md /plugin:check ");
  h.prompt.value = "解释 /"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  c.skillChoices = [];
  c.modelDefaults.nativeCapabilities = { compact: false, goal: false };
  assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["promptOptimize"],
    "原生压缩和目标能力不影响独立提示词优化");
  c.modelDefaults.nativeCapabilities = { compact: true, goal: true };
  h.prompt.value = "/"; h.prompt.selectionStart = h.prompt.selectionEnd = 1; c.skillChoices = [];
  c.renderSkillMenu("Skill 暂不可用");
  assert.equal(h.menu.children[1].children.length, 3, "Skill 读取失败不能隐藏压缩、目标和提示词优化");
  // 校验 / 菜单样式：底部功能区不压缩、不出独立滚动条，Skill 描述最多单行省略，空 Skill 区不留顶部分隔线。
  const css = loadHarnessCss();
  assert.ok(css.hasDeclaration(".skill-menu-footer", "flex", "0 0 auto"));
  assert.ok(css.hasDeclaration(".skill-menu-footer", "overflow", "visible"));
  assert.ok(css.hasDeclaration(".skill-options .skill-option .menu-description", "overflow", "hidden"));
  assert.ok(css.hasDeclaration(".skill-options .skill-option .menu-description", "text-overflow", "ellipsis"));
  assert.ok(css.hasDeclaration(".skill-options .skill-option .menu-description", "white-space", "nowrap"));
  assert.ok(css.hasDeclaration(".skill-options:empty + .skill-menu-footer", "border-top", "0"));
});


test("Slash 后台重绘分别保留 Skill 和底部命令的滚动位置", () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  c.skillScope = c.activeSkillCatalogContext().scope;
  c.skillChoices = [h.skill("review")];
  c.renderSkillMenu();
  h.menu.children[0].scrollTop = 80;
  h.menu.children[1].scrollTop = 120;
  const focused = c.document.activeElement;
  c.renderSkillMenu();
  assert.equal(h.menu.children[0].scrollTop, 80);
  assert.equal(h.menu.children[1].scrollTop, 120);
  assert.equal(c.document.activeElement, focused, "重绘不能抢编辑器焦点");
  h.prompt.value = "/goal"; h.prompt.selectionStart = h.prompt.selectionEnd = 5;
  c.renderSkillMenu();
  assert.equal(h.menu.children[0].scrollTop, 0);
  assert.equal(h.menu.children[1].scrollTop, 0, "更改查询后从新结果顶部开始");
});


test("斜杠菜单提供提示词优化，支持搜索并保留命令外输入", () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  for (const query of ["提示", "optimize", "prompt"]) {
    h.prompt.value = `/${query}`; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
    assert.deepEqual(Array.from(c.slashMenuEntries(), entry => entry.type), ["promptOptimize"]);
  }
  h.prompt.value = "请整理需求 /prompt"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  let activated = 0, drafts = 0;
  c.activatePromptOptimization = () => { activated += 1; }; c.rememberDraft = () => { drafts += 1; };
  c.renderSkillMenu();
  const option = h.menu.children[1].children[0];
  assert.match(option.children[0].className, /\bprompt-optimize-emoji\b/);
  assert.equal(option.children[0].textContent, "\u2728\uFE0F", "斜杠菜单与工具栏使用同一个彩色图标");
  assert.equal(option.children[0].getAttribute("aria-hidden"), "true");
  assert.equal(option.children[1].children[0].textContent, "提示词优化");
  option.onclick();
  assert.equal(h.prompt.value, "请整理需求 ");
  assert.equal(activated, 1);
  assert.equal(drafts, 1);
  h.prompt.value = "/optimize"; h.prompt.selectionStart = h.prompt.selectionEnd = h.prompt.value.length;
  h.optimize.disabled = true;
  assert.equal(c.slashMenuEntries()[0].enabled, false);
  c.selectPromptOptimizationCommand();
  assert.equal(activated, 1, "工具栏优化不可用时不从斜杠菜单绕过限制");
  assert.match(remoteSource.moduleText("features/composer/session-menu-controller.js"), /if \(entry\.type === "promptOptimize"\)[\s\S]*?activateOptimization\(\)/);
});


test("Claude Skill 目录与 Codex 全局目录隔离，同一实例项目复用缓存", async () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  const active = c.activeSkillCatalogContext();
  const loading = c.loadSkillChoices(active.scope, active.payload);
  await new Promise(setImmediate);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].payload.backend, "claude");
  assert.equal(h.calls[0].payload.instanceId, "claude:wsl:test");
  h.calls[0].resolve(h.response("review")); await loading;
  assert.deepEqual(Array.from(c.skillChoices, skill => skill.name), ["review"]);
  assert.equal(c.globalSkillChoices[0].name, "codex-only");
  assert.ok(h.writes.every(([, key]) => key !== "global"));
  await c.loadSkillChoices(active.scope, active.payload);
  assert.equal(h.calls.length, 1);
  c.creationBackend = "codex"; c.creationInstanceId = "codex:local";
  const codex = c.activeSkillCatalogContext();
  assert.notEqual(c.skillScopeKey(active.scope), c.skillScopeKey(codex.scope));
});


test("Claude Skill 读取迟到时不覆盖另一实例，授权切换后不写入旧目录", async () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  const first = c.activeSkillCatalogContext(), a = c.loadSkillChoices(first.scope, first.payload);
  await new Promise(setImmediate);
  c.creationInstanceId = "claude:wsl:other"; c.modelsScope = "claude:wsl:other"; c.selectionVersion++;
  const second = c.activeSkillCatalogContext(), b = c.loadSkillChoices(second.scope, second.payload);
  await new Promise(setImmediate);
  h.calls[0].resolve(h.response("old-instance")); await a;
  assert.equal(c.skillChoices.length, 0);
  h.calls[1].resolve(h.response("new-instance", "claude:wsl:other")); await b;
  assert.equal(c.skillChoices[0].name, "new-instance");
  const pending = c.loadSkillChoices(second.scope, second.payload, { force: true });
  await new Promise(setImmediate);
  const writes = h.writes.length;
  c.session.device.id = "new-device";
  h.calls[2].resolve(h.response("wrong-owner", "claude:wsl:other")); await pending;
  assert.equal(h.writes.length, writes);
  assert.equal(c.skillChoices[0].name, "new-instance");
});


test("Claude 无项目 Skill 目录刷新保持同一缓存键", async () => {
  const h = claudeSlashMenuHarness(), c = h.context;
  h.project.value = "";
  const active = c.activeSkillCatalogContext();
  const first = c.loadSkillChoices(active.scope, active.payload);
  await new Promise(setImmediate);
  h.calls[0].resolve({ ...h.response("review"), cwd: "" }); await first;
  const key = c.skillScopeKey(active.scope);
  const refreshed = c.loadSkillChoices(active.scope, active.payload, { force: true });
  await new Promise(setImmediate);
  h.calls[1].resolve({ ...h.response("simplify"), cwd: "" }); await refreshed;
  assert.equal(c.skillScopeKey(active.scope), key);
  assert.equal(c.skillCatalogs.size, 1);
  assert.equal(c.skillChoices[0].name, "simplify");
});


test("Skill 目录读取连续失败时按次数退避重试，成功后归零，用户显式读取不受退避限制", async () => {
  // 用户要求减少日志里的重复异常：读不到的会话以前每分钟请求一次（实测 2 小时 138 次失败），现在逐次翻倍、30 分钟封顶。
  const h = claudeSlashMenuHarness(), c = h.context;
  const active = c.activeSkillCatalogContext();
  const settle = () => new Promise(setImmediate);
  const initial = c.loadSkillChoices(active.scope, active.payload);
  await settle();
  h.calls[0].resolve(h.response("review")); await initial;
  // 首次读取成功后缓存键会按实际工作目录别名化，退避记录以此后的键为准。
  const key = c.skillScopeKey(active.scope);
  async function failRead() {
    const started = Date.now(), read = c.loadSkillChoices(active.scope, active.payload, { force: true });
    await settle();
    h.calls.at(-1).reject(new Error("thread/read failed"));
    await assert.rejects(read, /thread\/read failed/);
    return Math.round((c.skillCatalogRetryAt.get(key) - started) / 1000);
  }
  // 本上下文 catalogRetryMs=15000：第 n 次失败后等 15 × 2^(n-1) 秒，1800 秒（30 分钟）封顶。
  const delays = [];
  for (let attempt = 0; attempt < 8; attempt++) delays.push(await failRead());
  assert.deepEqual(delays, [15, 30, 60, 120, 240, 480, 960, 1800]);
  assert.equal(await failRead(), 1800, "封顶后不再增长");
  // 退避只约束后台自动刷新；用户显式读取在退避期内仍立即发请求，成功后失败计数与退避时间一并清除。
  const before = h.calls.length, explicit = c.loadSkillChoices(active.scope, active.payload, { force: true });
  await settle();
  assert.equal(h.calls.length, before + 1, "显式读取不看退避时间");
  h.calls.at(-1).resolve(h.response("review")); await explicit;
  assert.equal(c.skillCatalogRetryAt.has(key), false);
  assert.equal(c.skillCatalogFailures.has(key), false);
  assert.equal(await failRead(), 15, "成功后重新从第一档开始");
});


test("Claude 压缩已受理后不按等待时长提示，真实未知仍可重新读取", () => {
  const element = (tag, className = "", text = "") => ({ tag, className, text, children: [],
    append(...children) { this.children.push(...children); } });
  let now = 1_000_000, reloads = 0;
  const compaction = { state: "pending", receiptId: "receipt", acknowledged: true, time: now };
  const context = vm.createContext({
    element, button: (text, label, action) => ({ tag: "button", text, click: action }),
    Date: { now: () => now }, session: { device: { id: "device" } }, selectedId: "claude-fixture", connected: true,
    isClaude: () => true, isActiveThread: () => context.thread.status.type === "active",
    compactionLocked: () => true, compactionQueueSendReason: () => "", pendingFeedbackReady: () => true,
    currentCompaction: () => compaction, recoverCompaction: () => { reloads += 1; },
    thread: { id: "claude-fixture", backend: "claude", status: { type: "idle" }, requests: [],
      nativeCommands: [{ name: "compact", state: "pending" }] },
  });
  vm.runInContext(sourceSection("function renderCompactionBanner(", "async function applyCompactionReceipt("), context);
  const render = () => {
    const root = element("div");
    context.renderCompactionBanner(root, "claude-fixture", compaction);
    return root.children;
  };
  assert.equal(render().length, 0, "刚受理时静默");
  now += 300000;
  assert.equal(render().length, 0, "空闲五分钟仍未开始也不表示结果未知");
  context.thread.status = { type: "active" };
  assert.equal(render().length, 0, "执行中排队不提示");
  context.thread.status = { type: "idle" };
  context.thread.requests = [{ method: "remote/nativeDialog" }];
  assert.equal(render().length, 0);
  compaction.state = "unknown";
  const [banner] = render();
  banner.children.find(child => child.text === "重新读取").click();
  assert.equal(reloads, 1);
});
