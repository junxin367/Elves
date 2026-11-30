import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { desktopImagePattern } from "../assets/harness/local-inputs.js";
import { applyWorkspaceFileIcon } from "../assets/harness/ui/file-icons.js";
import { normalizeSessionStatus, sessionStatusPresentation } from "../assets/harness/session-status.js";
import { formatDateTime, formatDurationMs, formatResponsiveDateTimeParts } from "../assets/harness/format.js";

const source = await readFile(new URL("../assets/harness/session-tools.js", import.meta.url), "utf8");
const wrapper = source.slice(source.indexOf("export function mountSessionTools("),
  source.indexOf("function mountSessionToolPages(")).replace(/^export /gm, "");

function harness({ desktop = true, android = false, sidePanel = false, parentWindow, createSideThread, openImagePreview, openVideoPreview,
  onSideThreadRead, onSideThreadState } = {}) {
  const renderers = [], disk = new Map(), observers = [], messageListeners = new Set();
  const documentListeners = new Map();
  const document = { activeElement: null, hidden: false, querySelector: () => null,
    documentElement: { dataset: { workspaceSidePanelVisible: "true" } },
    addEventListener(name, action) {
      if (!documentListeners.has(name)) documentListeners.set(name, new Set());
      documentListeners.get(name).add(action);
    },
    removeEventListener(name, action) { documentListeners.get(name)?.delete(action); }
  };
  class Element {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.className = className; this.textContent = text;
      this.children = []; this.attributes = new Map(); this.events = new Map();
      this.hidden = false; this.inert = false; this.isConnected = true; this.tabIndex = 0;
      this.scrollLeft = 0;
      const values = new Map();
      this.style = { values, setProperty: (key, value) => values.set(key, value),
        removeProperty: key => values.delete(key) };
      this.classList = {
        toggle: (name, force) => {
          const names = new Set(this.className.split(" ").filter(Boolean));
          const include = force ?? !names.has(name);
          if (include) names.add(name); else names.delete(name);
          this.className = [...names].join(" "); return include;
        },
        add: (...names) => names.forEach(name => this.classList.toggle(name, true)),
        remove: (...names) => names.forEach(name => this.classList.toggle(name, false)),
        contains: name => this.className.split(" ").includes(name),
      };
    }
    get parentElement() { return this.parent || null; }
    append(...children) {
      for (const child of children) {
        if (child.parent) child.parent.children = child.parent.children.filter(value => value !== child);
        child.parent = this; this.children.push(child);
      }
    }
    insertBefore(child, anchor) {
      if(child.parent)child.parent.children=child.parent.children.filter(x=>x!==child);
      child.parent=this;this.children.splice(this.children.indexOf(anchor),0,child);
    }
    after(child) {
      if (child.parent) child.parent.children = child.parent.children.filter(value => value !== child);
      child.parent = this.parent;
      this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child);
    }
    remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    addEventListener(name, action) { this.events.set(name, action); }
    removeEventListener(name) { this.events.delete(name); }
    querySelector(selector) {
      const name = selector.replace(":scope > ", "").slice(1);
      return this.children.find(child => child.classList.contains(name)) || null;
    }
    getBoundingClientRect() { return { width: this.width || 0 }; }
    scrollIntoView() {}
    focus() { document.activeElement = this; }
    setPointerCapture(pointer) { this.pointer = pointer; }
    hasPointerCapture(pointer) { return this.pointer === pointer; }
    releasePointerCapture() { this.pointer = null; }
    emit(name, input = {}) {
      const event = { target: this, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...input };
      this.events.get(name)?.(event); return event;
    }
  }
  const node = (tag, className, text) => new Element(tag, className, text);
  const control = (text, label, action, className) => {
    const button = node("button", className, text);
    button.setAttribute("aria-label", label); button.addEventListener("click", action); return button;
  };
  function renderer(options, kind) {
    const value = { options, kind, calls: [], disposed: false,
      open: (...args) => value.calls.push(["open", ...args]),
      openFile: (...args) => value.calls.push(["file", ...args]),
      openChange: (...args) => value.calls.push(["change", ...args]),
      updateContext: () => value.calls.push(["context"]),
      hide: () => value.calls.push(["hide"]),
      close: () => value.calls.push(["close"]),
      dispose: () => { value.disposed = true; } };
    renderers.push(value); return value;
  }
  const media = { matches: desktop, addEventListener(_event, action) { this.change = action; },
    removeEventListener() { this.change = null; } };
  const workspace = node("div", "workspace"), sidebar = node("aside", "sidebar"), conversation = node("main", "conversation");
  workspace.clientWidth = 1400; sidebar.width = 280;
  workspace.append(sidebar, conversation);
  const trigger = node("button"), state = { deviceId: "test-device", cacheScope: "scope-a", threadId: "thread-a" };
  const header = node("header", "conversation-header");
  header.append(trigger); conversation.append(header);
  class Observer {
    constructor(action) { this.action = action; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  }
  let currentPopup = null;
  const popupHistory = [];
  const openPopup = (popupTrigger, options = {}) => {
    currentPopup = { trigger: popupTrigger, options, menuOptions: popupTrigger.menuOptions };
    popupHistory.push(currentPopup);
  };
  const closePopup = (restoreFocus = false) => {
    if (!currentPopup) return;
    const prev = currentPopup;
    currentPopup = null;
    if (restoreFocus && prev.trigger?.isConnected && !prev.trigger?.disabled) prev.trigger.focus?.();
  };
  const context = vm.createContext({
    node, control, document, URL, URLSearchParams, icon: () => node("span","ui-icon"), applyWorkspaceFileIcon,
    openPopup, closePopup,
    get activePopup() { return currentPopup; },
    normalizeSessionStatus, sessionStatusPresentation,
    window: { matchMedia: () => media, location: { href: "http://127.0.0.1:45222/" },
      addEventListener: (name, callback) => { if (name === "message") messageListeners.add(callback); },
      removeEventListener: (name, callback) => { if (name === "message") messageListeners.delete(callback); } },
    ResizeObserver: Observer,
    localStorage: { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value) },
    isAndroidContainer: () => android, displayWorkspaceName: value => value,
    displayWorkspacePath: value => value,
    detailKey: file => JSON.stringify([file.repository || "", file.section, file.path]),
    displayedPath: file => `${file.repository ? `${file.repository}/` : ""}${file.path}`,
    sections: [["staged", "已暂存"], ["unstaged", "未暂存"], ["untracked", "未跟踪"]],
    mountSessionToolPages: options => renderer(options, "changes"),
    mountSessionFiles: options => renderer(options, "files"),
    mountTaskLauncher: (host, getContext, choose) => Object.assign(renderer({workspace:host,getContext}, "launcher"),{choose}),
    mountTaskView: (host, options) => renderer({...options,workspace:host}, options.item.kind),
  });
  context.window.parent = parentWindow || context.window;
  vm.runInContext(wrapper, context);
  const api = context.mountSessionTools({ workspace, trigger, getContext: () => state, sidePanel,
    createSideThread, openImagePreview, openVideoPreview, onSideThreadRead, onSideThreadState });
  const dock = workspace.children.at(-1), [separator, toolbar, views, empty] = dock.children;
  const tablist = toolbar.children[0], toggle = header.children[1];
  const visibleTabs = () => tablist.children.filter(tab => !tab.hidden);
  const visibleViews = () => views.children.filter(view => !view.hidden);
  const selected = () => visibleTabs().find(tab => tab.children[0].getAttribute("aria-selected") === "true");
  return { api, state, workspace, sidebar, conversation, trigger, dock, separator, views,
    tablist, header, toolbar, toggle, empty, renderers, document, media, disk, observers, selected, visibleTabs, visibleViews, messageListeners,
    popup: () => currentPopup, popupHistory, openPopup, closePopup,
    message: event => { for (const callback of [...messageListeners]) callback(event); } };
}

test("文件标签按类型显示共用图标，专用文件名优先且不改变工具入口图标", () => {
  const h = harness();
  for (const [path, kind] of [
    ["assets/PHOTO.PNG", "image"], ["assets/demo.mp4", "video"], ["sounds/record.wav", "audio"],
    ["docs/guide.pdf", "pdf"], ["src/app.ts", "typescript"], ["config/settings.json", "config"],
    ["package.json", "package"], ["pnpm-lock.yaml", "lock"], ["Dockerfile", "docker"],
    ["files/unknown.bin", "file"],
  ]) {
    h.api.openFile(path);
    const symbol = h.selected().children[0].children[0];
    assert.equal(symbol.getAttribute("data-file-icon"), kind);
    assert.equal(symbol.getAttribute("aria-hidden"), "true");
    assert.match(symbol.innerHTML, /stroke-width="1\.3"/);
    assert.match(symbol.style.values.get("--file-icon-light"), /^#[a-f0-9]{6}$/);
    assert.match(symbol.style.values.get("--file-icon-dark"), /^#[a-f0-9]{6}$/);
  }
  h.api.open("files");
  assert.equal(h.selected().children[0].children[0].getAttribute("data-file-icon"), null);
  h.api.open("changes");
  assert.equal(h.selected().children[0].children[0].getAttribute("data-file-icon"), null);
});

test("桌面文件、变更与详情保留多个标签，重复路径复用，切换保留原视图", () => {
  const h = harness();
  h.api.open("files");
  const list = h.renderers[0], originalView = list.options.workspace;
  originalView.readingPosition = 125;
  list.options.embedded.onOpenFile("src/app.js");
  list.options.embedded.onOpenFile("docs/guide.md", 12);
  assert.equal(h.tablist.children.length, 3);
  assert.equal(h.views.children.length, 3);
  assert.equal(h.conversation.inert, false);
  assert.equal(h.sidebar.inert, false);
  assert.equal(h.dock.hidden, false);
  h.api.openFile("src\\app.js");
  assert.equal(h.tablist.children.length, 3, "重复地址不会建立第二份标签");
  assert.equal(h.renderers[1].options.workspace.hidden, false);
  h.tablist.children[0].children[0].emit("click");
  assert.equal(h.renderers[0].options.workspace, originalView);
  assert.equal(originalView.readingPosition, 125);
  assert.equal(originalView.hidden, false);
  h.api.open("changes");
  const changes = h.renderers.at(-1);
  changes.options.embedded.onOpenChange({ repository: "api", path: "src/app.js", section: "unstaged" }, {});
  changes.options.embedded.onOpenChange({ repository: "web", path: "src/app.js", section: "unstaged" }, {});
  changes.options.embedded.onOpenChange({ repository: "web", path: "src/app.js", section: "staged" }, {});
  assert.equal(h.tablist.children.length, 7, "仓库、分区和文件内容各自独立");
  const calls = h.renderers.map(value => value.calls.length);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, true);
  assert.ok(h.renderers.every(value => !value.disposed));
  assert.equal(h.document.activeElement, h.toggle);
  assert.equal(h.tablist.children.length, 7);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.renderers[0].options.workspace, originalView);
  assert.equal(originalView.readingPosition, 125);
  assert.deepEqual(h.renderers.map(value => value.calls.length), calls, "重新展开不能重新读取或初始化页面");
  h.api.dispose();
  assert.ok(h.renderers.every(value => value.disposed));
});

test("关闭当前标签选择相邻项，键盘与中键关闭不触发聊天导航", () => {
  const h = harness();
  h.api.openFile("one.md"); h.api.openFile("two.md"); h.api.openFile("three.md");
  const middle = h.tablist.children[1].children[0];
  h.tablist.emit("keydown", { target: middle, key: "Home" });
  assert.equal(h.selected(), h.tablist.children[0]);
  assert.equal(h.document.activeElement, h.selected().children[0]);
  h.tablist.emit("keydown", { target: h.selected().children[0], key: "ArrowRight" });
  assert.equal(h.selected(), h.tablist.children[1]);
  h.tablist.emit("keydown", { target: h.selected().children[0], key: "Delete" });
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.renderers[1].disposed, true);
  assert.equal(h.selected(), h.tablist.children[1]);
  h.tablist.children[1].children[1].emit("click");
  h.tablist.children[0].children[1].emit("click");
  assert.equal(h.dock.hidden, true);
  assert.equal(h.workspace.classList.contains("workspace-reader-open"), false);
  h.api.openFile("one.md"); h.api.openFile("two.md"); h.api.openFile("three.md");
  const last = h.selected(), first = h.tablist.children[0];
  assert.equal(first.emit("mousedown", { button: 1 }).prevented, true, "中键按下阻止浏览器自动滚屏");
  assert.equal(h.tablist.children.length, 3, "按下时不提前关闭，等待完整中键点击");
  first.emit("auxclick", { button: 0 }); first.emit("auxclick", { button: 2 });
  assert.equal(h.tablist.children.length, 3, "左键和右键不触发中键关闭");
  assert.equal(first.emit("auxclick", { button: 1 }).prevented, true);
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.selected(), last, "关闭非当前标签不改变选中项");
  assert.equal(h.renderers[3].disposed, true);
  last.emit("auxclick", { button: 1 });
  assert.equal(h.selected(), h.tablist.children[0], "关闭当前标签后选择相邻项");
  h.selected().emit("auxclick", { button: 1 });
  assert.equal(h.tablist.children.length, 0);
  assert.equal(h.dock.hidden, true, "中键关闭最后一个标签后收起面板");
  h.api.dispose();
});

test("标签栏将鼠标竖向滚轮和触控板横向滚动映射到标签，保留浏览器缩放", () => {
  const h = harness(), bar = h.tablist;
  h.api.openFile("one.md");
  bar.clientWidth = 300; bar.scrollWidth = 1000;
  const wheel = values => bar.emit("wheel", { deltaX: 0, deltaY: 0, deltaMode: 0, ...values });
  assert.equal(wheel({ deltaY: 120 }).prevented, true);
  assert.equal(bar.scrollLeft, 120);
  wheel({ deltaX: 80, deltaY: 5 });
  assert.equal(bar.scrollLeft, 200);
  wheel({ deltaY: -3, deltaMode: 1 });
  assert.equal(bar.scrollLeft, 152);
  wheel({ deltaY: 1, deltaMode: 2 });
  assert.equal(bar.scrollLeft, 452);
  wheel({ deltaY: 1000 });
  assert.equal(bar.scrollLeft, 700);
  assert.equal(wheel({ deltaY: 100 }).prevented, true, "到达边缘后也不让滚轮误滚主聊天");
  assert.equal(wheel({ deltaY: -100, ctrlKey: true }).prevented, undefined);
  assert.equal(bar.scrollLeft, 700);
  wheel({ deltaY: -1000 });
  assert.equal(bar.scrollLeft, 0);
  bar.scrollWidth = bar.clientWidth;
  assert.equal(wheel({ deltaY: 50 }).prevented, undefined);
  h.api.dispose();
});

test("拖动及键盘调宽遵守窗口边界，取消恢复，临时窄窗不覆盖已选宽度", () => {
  const h = harness();
  h.api.open("files");
  const width = () => Number(h.separator.getAttribute("aria-valuenow"));
  assert.equal(width(), 480);
  h.separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 1, clientX: 920 });
  h.separator.emit("pointermove", { pointerId: 1, clientX: 800 });
  assert.equal(width(), 600);
  h.separator.emit("pointerup", { pointerId: 1 });
  assert.equal([...h.disk.values()][0], "600");
  h.separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 2, clientX: 800 });
  h.separator.emit("pointermove", { pointerId: 2, clientX: 10000 });
  assert.equal(width(), 320);
  h.separator.emit("pointercancel");
  assert.equal(width(), 600);
  h.separator.emit("keydown", { key: "ArrowLeft" });
  assert.equal(width(), 620);
  h.workspace.clientWidth = 900;
  h.observers[0].action();
  assert.equal(width(), 320, "扣除侧栏只剩 620px 时也不再把面板缩到一半");
  assert.equal(h.separator.getAttribute("aria-valuemin"), "320");
  assert.equal(h.separator.getAttribute("aria-valuemax"), "320");
  assert.equal(h.workspace.style.values.get("--workspace-reader-width"), "320px");
  h.separator.emit("pointerdown", { button: 0, isPrimary: true, pointerId: 3, clientX: 580 });
  h.separator.emit("pointermove", { pointerId: 3, clientX: 850 });
  assert.equal(width(), 320);
  h.separator.emit("pointercancel");
  assert.equal([...h.disk.values()][0], "620");
  h.workspace.clientWidth = 1400;
  h.observers[0].action();
  assert.equal(width(), 620);
  h.separator.emit("keydown", { key: "Home" });
  assert.equal(width(), 320);
  h.separator.emit("keydown", { key: "ArrowRight" });
  assert.equal(width(), 320);
  assert.equal([...h.disk.values()][0], "320");
  h.api.dispose();
  assert.equal(h.workspace.classList.contains("workspace-reader-resizing"), false);
  assert.equal(h.observers[0].disconnected, true);
});

test("切换会话保留各自标签与内容，后台回调不跨目标，授权变化释放全部页面", () => {
  const h = harness();
  h.api.open("files"); h.api.openFile("old.md");
  const original = h.renderers[1], stale = h.renderers[0].options.embedded;
  const oldTab = h.selected();
  original.options.workspace.readingPosition = 125;
  h.state.threadId = "thread-b";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.visibleViews().length, 0);
  assert.equal(h.dock.hidden, true);
  assert.ok(h.renderers.every(value => !value.disposed));
  assert.equal(original.options.getContext().threadId, "thread-a", "后台读取固定在原会话");
  stale.onOpenFile("late.md");
  stale.onOpenChange({ path: "late.md", section: "unstaged" }, {});
  assert.equal(h.visibleTabs().length, 0);
  h.api.openFile("old.md");
  assert.equal(h.visibleTabs().length, 1, "不同会话的同名文件分别创建标签");
  assert.equal(h.renderers[2].options.getContext().threadId, "thread-b");
  oldTab.children[0].emit("click"); oldTab.children[1].emit("click"); oldTab.emit("auxclick", { button: 1 });
  assert.equal(h.visibleTabs().length, 1, "隐藏旧标签的按钮不能选中或关闭新会话的同名标签");
  const calls = original.calls.length;
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 2);
  assert.equal(h.selected(), oldTab);
  assert.equal(h.visibleViews()[0], original.options.workspace);
  assert.equal(original.options.workspace.readingPosition, 125);
  assert.equal(original.calls.length, calls, "切回不能重新读取、初始化或关闭已打开内容");
  stale.onOpenFile("added.md");
  assert.equal(h.visibleTabs().length, 3, "恢复后的原页面可以继续打开所属文件");
  h.state.cacheScope = "scope-b"; h.api.updateContext();
  assert.equal(h.tablist.children.length, 0);
  assert.ok(h.renderers.every(value => value.disposed));
  assert.equal(original.options.getContext().threadId, undefined, "旧授权不能继续提供读取身份");
  stale.onOpenFile("unauthorized.md");
  assert.equal(h.tablist.children.length, 0);
  h.state.cacheScope = "scope-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0, "切回旧授权不能恢复已清理的标签");
  h.api.openFile("device.md");
  h.state.deviceId = "other-device"; h.api.updateContext();
  assert.equal(h.tablist.children.length, 0);
  assert.ok(h.renderers.every(value => value.disposed));
  h.api.dispose();
});

test("各会话分别恢复面板显隐、选中项、调整宽度及标签滚动，新建项目也彼此独立", () => {
  const h = harness(), width = () => Number(h.separator.getAttribute("aria-valuenow"));
  h.api.openFile("one.md"); h.api.openFile("two.md");
  const first = h.tablist.children[0];
  first.children[0].emit("click");
  h.separator.emit("keydown", { key: "End" });
  const firstWidth = width();
  h.tablist.scrollLeft = 130;
  h.toggle.emit("click");
  h.state.threadId = "thread-b"; h.api.updateContext();
  h.api.openFile("other.md");
  h.separator.emit("keydown", { key: "Home" });
  const otherWidth = width();
  h.tablist.scrollLeft = 45;
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.dock.hidden, true, "会话 A 保留关闭状态，不能被会话 B 的展开状态覆盖");
  assert.equal(h.selected(), first);
  h.toggle.emit("click");
  assert.equal(width(), firstWidth);
  assert.equal(h.tablist.scrollLeft, 130);
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.equal(h.dock.hidden, false);
  assert.equal(width(), otherWidth);
  assert.equal(h.tablist.scrollLeft, 45);
  h.state.threadId = null; h.state.creating = true; h.state.projectId = "project-a";
  h.api.updateContext(); h.api.openFile("draft.md");
  const projectView = h.visibleViews()[0];
  h.state.projectId = "project-b"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  h.api.open("changes");
  h.state.projectId = "project-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.visibleViews()[0], projectView);
  h.state.threadId = "thread-a"; h.state.creating = false; h.api.updateContext();
  assert.equal(h.selected(), first);
  assert.equal(width(), firstWidth);
  h.api.dispose();
  assert.ok(h.renderers.every(value => value.disposed));
});

test("窄屏和 Android 沿用原工具页，桌面标签缩窄后仍可恢复", () => {
  const h = harness();
  h.api.openFile("keep.md");
  h.media.matches = false; h.media.change();
  assert.equal(h.dock.hidden, true);
  h.api.open("files");
  assert.equal(h.renderers.at(-1).options.embedded, undefined);
  assert.equal(h.renderers.at(-1).options.isAvailable(), true);
  h.media.matches = true; h.media.change();
  assert.equal(h.dock.hidden, false);
  assert.equal(h.tablist.children.length, 1);
  assert.equal(h.renderers.at(-1).calls.at(-1)[0], "hide");
  h.api.dispose();
  const android = harness({ android: true });
  android.api.open("changes");
  assert.equal(android.dock.hidden, true);
  assert.equal(android.toggle.hidden, true);
  assert.equal(android.renderers[0].options.embedded, undefined);
  android.api.dispose();
});

test("PC 侧边会话与文件共用标签，重复打开不重载，主聊天和滚动状态独立", () => {
  const h = harness();
  h.api.openFile("notes.md");
  assert.equal(h.api.openSideThread({ id: "side-a", title: "侧边 A" }), true);
  const sideView = h.views.children[1], frame = sideView.children[0];
  assert.equal(frame.tag, "iframe");
  assert.equal(new URL(frame.src).pathname, "/side-thread");
  assert.equal(new URL(frame.src).hash, "#thread=side-a");
  assert.equal(h.state.threadId, "thread-a");
  assert.equal(h.conversation.inert, false);
  frame.savedDraft = "侧边独立输入";
  h.tablist.children[0].children[0].emit("click");
  assert.equal(sideView.hidden, true);
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.views.children[1].children[0], frame);
  assert.equal(frame.savedDraft, "侧边独立输入");
  assert.equal(sideView.hidden, false);
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  assert.equal(h.tablist.children.length, 3);
  h.api.close();
  assert.equal(h.tablist.children.length, 3);
  assert.equal(frame.isConnected, true);
  h.toggle.emit("click");
  assert.equal(h.views.children[1].children[0], frame);
  assert.equal(frame.savedDraft, "侧边独立输入");
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(sideView.hidden, true);
  assert.equal(frame.isConnected, true, "切换主会话不能卸载或移动侧边 iframe");
  h.api.openFile("other.md");
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 3);
  assert.equal(sideView.children[0], frame);
  assert.equal(frame.savedDraft, "侧边独立输入");
  assert.equal(h.selected().children[0].getAttribute("aria-label"), "侧边 B");
  h.api.dispose();
  assert.equal(frame.isConnected, false);
});

test("PC 子智能体与侧边会话共用标签，重复打开和切换主会话保留原页面及阅读位置", () => {
  let created = 0;
  const h = harness({ createSideThread: () => { created++; } });
  h.api.openFile("notes.md");
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  assert.equal(h.api.openSubagent({ id: "agent-a", name: "子智能体 A", status: "active" }), true);
  const agentView = h.views.children[2], frame = agentView.children[0];
  assert.equal(frame.tag, "iframe");
  assert.equal(new URL(frame.src).pathname, "/side-thread");
  assert.equal(new URL(frame.src).hash, "#thread=agent-a");
  assert.equal(frame.title, "子智能体 A");
  assert.equal(h.tablist.children[2].children[0].children[0].classList.contains("spinner"), true);
  assert.equal(h.state.threadId, "thread-a");
  assert.equal(h.conversation.inert, false);
  frame.contentWindow = { postMessage() {} };
  h.message({ source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-create-side-thread" } });
  assert.equal(created, 0, "只读子智能体不能借用侧边快捷键创建会话");
  frame.savedScrollTop = 456;
  h.api.openSideThread({ id: "side-a" });
  assert.equal(agentView.hidden, true);
  h.api.openSubagent({ id: "agent-a", name: "子智能体 A" });
  assert.equal(h.tablist.children.length, 3);
  assert.equal(agentView.children[0], frame);
  assert.equal(frame.savedScrollTop, 456);
  assert.equal(agentView.hidden, false);
  h.api.close();
  assert.equal(frame.isConnected, true);
  h.toggle.emit("click");
  assert.equal(agentView.children[0], frame);
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.equal(agentView.hidden, true);
  assert.equal(frame.isConnected, true);
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.selected().children[0].getAttribute("aria-label"), "子智能体 A，正在运行");
  assert.equal(agentView.children[0], frame);
  assert.equal(frame.savedScrollTop, 456);
  h.state.cacheScope = "scope-b"; h.api.updateContext();
  assert.equal(frame.isConnected, false, "授权变化必须释放子智能体页面");
  h.api.dispose();
});

test("手机、Android 和嵌入面板拒绝打开子智能体标签，保留关联会话整页入口", () => {
  for (const options of [{ desktop: false }, { android: true }, { sidePanel: true }]) {
    const h = harness(options);
    assert.equal(h.api.openSubagent({ id: "agent-a" }), false);
    assert.equal(h.tablist.children.length, 0);
    h.api.dispose();
  }
});

test("侧边名称变化原位同步标签、提示与 iframe 标题，后台标签不重载或抢焦点", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "旧名称", unread: true });
  const tab = h.tablist.children[0], view = h.views.children[0], frame = view.children[0];
  frame.contentWindow = { postMessage() {} };
  frame.savedDraft = "未发送草稿"; frame.savedScrollTop = 321;
  const originalSrc = frame.src;
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-a",
      running: false, unread: true, title: "命名后的侧边" } };
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  assert.equal(tab.children[0].children[1].textContent, "旧名称");
  h.message(event);
  assert.equal(tab.children[0].children[1].textContent, "命名后的侧边");
  assert.equal(tab.children[0].getAttribute("aria-label"), "命名后的侧边，有未读消息");
  assert.equal(tab.children[1].getAttribute("aria-label"), "关闭命名后的侧边");
  assert.equal(frame.title, "命名后的侧边");
  h.state.threadId = "thread-b"; h.api.updateContext(); h.api.openFile("other.md");
  const selected = h.selected();
  h.message({ ...event, data: { ...event.data, title: "后台新名称", unread: false, running: true } });
  assert.equal(tab.children[0].getAttribute("aria-label"), "后台新名称，正在运行");
  assert.equal(h.selected(), selected);
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(view.children[0], frame);
  assert.equal(frame.src, originalSrc);
  assert.equal(frame.savedDraft, "未发送草稿");
  assert.equal(frame.savedScrollTop, 321);
  h.message({ ...event, data: { ...event.data, title: "", unread: false, running: false } });
  assert.equal(tab.children[0].getAttribute("aria-label"), "后台新名称", "空名称不覆盖已有有效名称");
  h.api.dispose();
});

test("侧边名称事件能更新其他主会话下的标签，旧授权与子智能体不受影响", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "原名称" });
  const tab = h.tablist.children[0], frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  const stateEvent = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-a", running: false, title: "原名称" } };
  h.message(stateEvent);
  h.api.openSubagent({ id: "agent-a", name: "原子智能体" });
  const agent = h.tablist.children[1];
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.equal(h.api.updateThreadTitle("side-a", "事件名称"), true);
  assert.equal(tab.children[0].children[1].textContent, "事件名称");
  assert.equal(h.api.updateThreadTitle("side-a", "原名称", "related"), false,
    "切回主会话时重复的菜单缓存名称不能回退已收到的命名事件");
  h.message({ ...stateEvent, data: { ...stateEvent.data, running: true } });
  assert.equal(tab.children[0].getAttribute("aria-label"), "事件名称，正在运行",
    "只变化执行状态的旧标题快照不能回退新名称");
  h.message({ ...stateEvent, data: { ...stateEvent.data, title: "事件名称" } });
  h.message({ ...stateEvent, data: { ...stateEvent.data, title: "后续名称" } });
  assert.equal(tab.children[0].children[1].textContent, "后续名称", "后续真实改名仍须同步");
  assert.equal(h.api.updateThreadTitle("side-a", "后续列表名称", "related"), true);
  h.message({ ...stateEvent, data: { ...stateEvent.data, title: "后续名称", running: true } });
  assert.equal(tab.children[0].getAttribute("aria-label"), "后续列表名称，正在运行");
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.api.updateThreadTitle("agent-a", "不应修改"), false);
  assert.equal(agent.children[0].children[1].textContent, "原子智能体");
  h.state.cacheScope = "other-authorization";
  assert.equal(h.api.updateThreadTitle("side-a", "旧授权迟到名称"), false);
  assert.equal(frame.title, "后续列表名称");
  h.api.updateContext();
  assert.equal(frame.isConnected, false);
  h.api.dispose();
});

test("确认关闭的侧边只移除所属标签与监听，背景关闭不影响当前主会话", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const frame = h.views.children[0].children[0]; frame.contentWindow = { postMessage() {} };
  h.api.openSubagent({ id: "agent-a", name: "子智能体" });
  h.state.threadId = "thread-b"; h.api.updateContext(); h.api.openFile("other.md");
  const selected = h.selected(), listeners = h.messageListeners.size;
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-a", running: false, closed: true } };
  h.message({ ...event, data: { ...event.data, threadId: "side-b" } });
  h.message({ ...event, source: {} });
  h.message({ ...event, data: { ...event.data, closed: "true" } });
  assert.equal(frame.isConnected, true);
  h.message(event);
  assert.equal(frame.isConnected, false);
  assert.equal(h.messageListeners.size, listeners - 1);
  assert.equal(h.selected(), selected);
  assert.equal(h.state.threadId, "thread-b");
  h.message(event);
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.visibleTabs()[0].children[0].children[1].textContent, "子智能体");
  h.api.dispose();
});

test("原生关闭事件按会话身份清理保留标签，不依赖当前选中的主会话", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const frame = h.views.children[0].children[0];
  h.state.threadId = "thread-b"; h.api.updateContext(); h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  const selected = h.selected();
  h.api.closeThread("side-a", "side", null);
  assert.equal(frame.isConnected, false);
  assert.equal(h.selected(), selected);
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  h.api.dispose();
});

test("侧边标签向独立页面同步显示状态，隐藏标签不会继续作为可见页面", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a" });
  const frame = h.views.children[0].children[0], visibility = [];
  frame.contentWindow = { postMessage: (message, origin) => visibility.push({ ...message, origin }) };
  frame.emit("load");
  assert.deepEqual(visibility.at(-1), { type: "codex-elves-side-panel-visibility", visible: true,
    origin: "http://127.0.0.1:45222" });
  h.api.open("files");
  assert.equal(visibility.at(-1).visible, false);
  h.api.openSideThread({ id: "side-a" });
  assert.equal(visibility.at(-1).visible, true);
  h.toggle.emit("click");
  assert.equal(visibility.at(-1).visible, false);
  h.toggle.emit("click");
  assert.equal(visibility.at(-1).visible, true);
  h.media.matches = false; h.media.change();
  assert.equal(visibility.at(-1).visible, false);
  h.api.dispose();
  assert.equal(frame.events.has("load"), false);
});

test("侧边 iframe 的旧 Escape 请求不再隐藏面板或关闭标签，手动开关仍可使用", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  const event = {
    source: frame.contentWindow,
    origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-hide-side-panel", threadId: "side-a" }
  };
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  h.message({ ...event, data: { ...event.data, threadId: "side-b" } });
  assert.equal(h.dock.hidden, false);
  h.message(event);
  assert.equal(h.dock.hidden, false, "旧页面的 Esc 消息不能再隐藏标签面板");
  assert.equal(h.state.threadId, "thread-a", "Esc 不能在 iframe 内切换到主会话");
  assert.equal(frame.isConnected, true, "Esc 保留侧边 iframe 和草稿");
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, true, "主动点击开关仍可隐藏面板");
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.views.children[0].children[0], frame);
  h.api.dispose();
});

test("会话标签栏和面板内按 Escape 保持展开，文件标签仍沿用原快捷键", () => {
  const h = harness();
  for (const open of [
    () => h.api.openSideThread({ id: "side-a", title: "侧边 A" }),
    () => h.api.openSubagent({ id: "agent-a", name: "子智能体 A" })
  ]) {
    open();
    const selected = h.selected(), frame = h.visibleViews()[0].children[0];
    const escape = h.dock.emit("keydown", { key: "Escape", target: selected.children[0],
      stopPropagation() { this.stopped = true; } });
    assert.equal(h.dock.hidden, false);
    assert.equal(h.selected(), selected);
    assert.equal(frame.isConnected, true);
    assert.equal(escape.stopped, true, "外层 Esc 不再冒泡影响主会话");
  }
  h.api.openFile("readme.md");
  h.dock.emit("keydown", { key: "Escape" });
  assert.equal(h.dock.hidden, true, "文件标签原有 Esc 隐藏行为保持");
  h.api.dispose();
});

test("侧边资源交给主页面预览，拒绝其他来源及隐藏标签，切换或释放时关闭所属预览", () => {
  const opened = [], closed = [];
  const record = kind => (trigger, ...args) => {
    const value = { kind, trigger, args };
    opened.push(value);
    return { close: () => closed.push(value) };
  };
  const h = harness({ openImagePreview: record("image"), openVideoPreview: record("video") });
  h.api.openSideThread({ id: "side-a" });
  const frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  const resource = { type: "codex-elves-workspace-media-preview", kind: "image",
    source: "/api/images/abcdefghijklmnopqrst", name: "图片.png" };
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222", data: resource };
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  h.message({ ...event, data: { ...resource, kind: "file" } });
  h.message({ ...event, data: { ...resource, source: {} } });
  assert.equal(opened.length, 0);
  h.message(event);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].trigger, frame, "整页预览关闭后将焦点交还原 iframe");
  assert.equal(opened[0].args[0].originalImageSource, resource.source);
  assert.equal(opened[0].args[0].alt, resource.name);
  h.api.open("files");
  assert.deepEqual(closed, [opened[0]]);
  h.message(event);
  assert.equal(opened.length, 1, "保留的后台 iframe 不能弹出资源");
  h.api.openSideThread({ id: "side-a" });
  h.message({ ...event, data: { ...resource, kind: "video", poster: 42 } });
  assert.equal(opened.length, 1);
  const source = `/api/videos/${"a".repeat(64)}`;
  h.message({ ...event, data: { ...resource, kind: "video", source, poster: `${source}/poster` } });
  assert.equal(opened[1].kind, "video");
  assert.deepEqual(opened[1].args, [source, `${source}/poster`, resource.name]);
  frame.emit("load");
  assert.deepEqual(closed, [opened[0], opened[1]], "来源页面重新加载时清理旧预览");
  h.message(event);
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.deepEqual(closed, opened, "切换主会话时关闭旧侧边资源预览，但保留 iframe");
  assert.equal(frame.isConnected, true);
  h.message(event);
  assert.equal(opened.length, 3, "后台会话不能打开整页资源");
  h.state.threadId = "thread-a"; h.api.updateContext();
  h.message(event);
  assert.equal(opened.length, 4, "切回后原 iframe 可以继续打开资源");
  h.state.cacheScope = "scope-b";
  h.api.updateContext();
  assert.deepEqual(closed, opened, "授权切换时关闭预览并移除消息监听");
  h.message(event);
  assert.equal(opened.length, 4);
  assert.equal(h.messageListeners.size, 0);
  h.api.dispose();
});

async function imagePreviewHarness({ sidePanel = false, visible = true, onPost } = {}) {
  const [attachments, media] = await Promise.all([
    readFile(new URL("../assets/harness/attachments.js", import.meta.url), "utf8"),
    readFile(new URL("../assets/harness/features/messages/media-state.js", import.meta.url), "utf8"),
  ]);
  const slice = (source, begin, end) => {
    const start = source.indexOf(begin), finish = source.indexOf(end, start + begin.length);
    assert.ok(start >= 0 && finish > start);
    return source.slice(start, finish).replace(/^export /gm, "");
  };
  const sent = [], classes = { add() {}, remove() {}, toggle() {} };
  const node = tag => ({ tag, children: [], complete: false, style: {}, classList: classes,
    append(...items) { this.children.push(...items); }, prepend(...items) { this.children.unshift(...items); },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, remove() {}, focus() {},
    showModal() { this.open = true; }, close() { this.open = false; } });
  const body = node("body"), window = {};
  window.parent = sidePanel ? { postMessage(data, origin) { sent.push({ data, origin }); onPost?.(data, origin); } } : window;
  const context = vm.createContext({
    window, location: { origin: "http://127.0.0.1:45222" },
    document: { body, activeElement: null, documentElement: {
      dataset: { workspaceSidePanel: String(sidePanel), workspaceSidePanelVisible: String(visible) }
    } },
    desktopImagePattern, atob, TextDecoder,
    $: () => null, element: node, button: () => node("button"),
    createButton: ({ label = "", ariaLabel = "", onClick } = {}) => {
      const b = node("button");
      b.textContent = label;
      if (ariaLabel) b.title = ariaLabel;
      if (typeof onClick === "function") b.addEventListener("click", onClick);
      return b;
    },
    icon: () => node("icon"),
    rememberTransientHistory() {}, remoteMediaUrl: value => value,
    fitMediaPreview: () => ({ resize() {}, dispose() {} }),
    bindImageContextMenu() {}, bindMediaPreviewDismiss: () => () => {},
    setTimeout: () => 0, clearTimeout() {},
  });
  vm.runInContext([
    slice(attachments, "export function requestWorkspaceMediaPreview(", "function loadVideoPoster("),
    slice(attachments, "function detectImageMime(", "function dataUrl("),
    slice(media, "export function openImagePreview(", "export function messageImageOwner("),
  ].join("\n"), context);
  return { body, sent, show: context.openImagePreview,
    open: source => context.openImagePreview({ getAttribute: () => null, isConnected: true, focus() {} },
      { originalImageSource: source, alt: "图片.png" }) };
}

const stagedPreviewImage = "/api/desktop/input-files/00000000-0000-4000-8000-000000000001/0/image";
const previewImageSources = ["/api/images/abcdefghijklmnopqrst", stagedPreviewImage,
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42kAAAAASUVORK5CYII="];

test("侧边本机原图、普通图片和内联图片均转交主页面，原地址与关闭归属保持", async () => {
  for (const source of previewImageSources) {
    const main = await imagePreviewHarness();
    const h = harness({ openImagePreview: main.show });
    h.api.openSideThread({ id: "side-a" });
    const frame = h.views.children[0].children[0]; frame.contentWindow = { postMessage() {} };
    const child = await imagePreviewHarness({ sidePanel: true,
      onPost: (data, origin) => h.message({ source: frame.contentWindow, origin, data }) });
    child.open(source);
    assert.equal(child.body.children.length, 0, "侧边不得创建只能覆盖 iframe 的预览");
    assert.equal(child.sent.length, 1, "每次点击仅转交一次");
    assert.equal(child.sent[0].data.source, source, "本机地址不能被错误替换成空内联地址");
    assert.equal(child.sent[0].origin, "http://127.0.0.1:45222");
    assert.equal(main.body.children.length, 1, "使用主页面已有预览器覆盖 Elves 可视区域");
    const dialog = main.body.children[0];
    assert.equal(dialog.open, true);
    assert.equal(dialog.children[0].children[1].children[0].src, source, "加载原图地址，避免转成缩略图");
    h.api.close();
    assert.equal(dialog.open, false, "收起来源侧边时关闭其主页面预览");
    h.api.dispose();
  }
});

test("主会话与手机整页的图片仍在本页预览，隐藏侧边不转交也不创建本地预览", async () => {
  for (const source of previewImageSources) {
    const page = await imagePreviewHarness();
    page.open(source);
    assert.equal(page.sent.length, 0);
    assert.equal(page.body.children.length, 1);
    const hidden = await imagePreviewHarness({ sidePanel: true, visible: false });
    hidden.open(source);
    assert.equal(hidden.sent.length, 0);
    assert.equal(hidden.body.children.length, 0);
  }
});

test("侧边图片转交保留地址校验，外部地址、越界暂存地址与主动 SVG 均不接受", async () => {
  const child = await imagePreviewHarness({ sidePanel: true });
  for (const source of ["https://other.example/image.png", stagedPreviewImage.replace("/0/", "/16/"),
    "/api/desktop/input-files/../../private/image", `${stagedPreviewImage}?path=other`,
    `data:image/svg+xml;base64,${Buffer.from('<svg><script>alert(1)</script></svg>').toString("base64")}`]) {
    child.open(source);
  }
  assert.equal(child.sent.length, 0);
  assert.equal(child.body.children.length, 0);
});

test("侧边标签只接受自身原生执行状态，隐藏后仍同步旋转图标并在结束时恢复", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A", running: true });
  const button = h.tablist.children[0].children[0], symbol = button.children[0];
  const frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  assert.equal(symbol.classList.contains("spinner"), true);
  assert.match(button.getAttribute("aria-label"), /正在运行/);
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-a", running: false } };
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  h.message({ ...event, data: { ...event.data, threadId: "side-b" } });
  h.message({ ...event, data: { ...event.data, running: "false" } });
  assert.equal(symbol.classList.contains("spinner"), true);
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  h.message(event);
  assert.equal(symbol.classList.contains("spinner"), false);
  assert.equal(button.getAttribute("aria-label"), "侧边 A");
  h.api.close();
  h.message({ ...event, data: { ...event.data, running: true } });
  assert.equal(symbol.classList.contains("spinner"), true);
  const otherSymbol = h.tablist.children[1].children[0].children[0];
  assert.equal(otherSymbol.classList.contains("spinner"), false);
  h.message(event);
  assert.equal(symbol.classList.contains("spinner"), false);
  h.api.dispose();
  assert.equal(h.messageListeners.size, 0);
});

test("侧边执行优先于未读，隐藏标签和切换主会话保持独立并只接受自身已读确认", async () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A", running: true, hasUnreadTurn: true });
  const button = h.tablist.children[0].children[0], symbol = button.children[0];
  const original = symbol.innerHTML, frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-a", running: true, unread: false } };
  assert.equal(symbol.classList.contains("unread"), false);
  assert.equal(symbol.classList.contains("spinner"), true);
  assert.equal(button.children[1].textContent, "侧边 A");
  assert.match(button.getAttribute("aria-label"), /正在运行/);
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  h.api.close();
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  h.message({ ...event, data: { ...event.data, threadId: "side-b" } });
  h.message({ ...event, data: { ...event.data, unread: "false" } });
  assert.equal(symbol.classList.contains("unread"), false);
  h.state.threadId = "thread-b"; h.api.updateContext();
  h.message(event);
  assert.equal(symbol.classList.contains("unread"), false);
  assert.equal(symbol.classList.contains("spinner"), true);
  assert.equal(symbol.innerHTML, original);
  h.message({ ...event, data: { ...event.data, running: false, unread: true } });
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(symbol.classList.contains("unread"), true);
  const otherSymbol = h.tablist.children[1].children[0].children[0];
  assert.equal(otherSymbol.classList.contains("unread"), false);
  h.message({ ...event, data: { ...event.data, running: false, unread: false } });
  assert.equal(symbol.classList.contains("unread"), false);
  assert.equal(symbol.classList.contains("spinner"), false);
  assert.equal(button.getAttribute("aria-label"), "侧边 A");
  const css = await readFile(new URL("../assets/harness/style.css", import.meta.url), "utf8");
  assert.match(css, /\.workspace-reader-tab-icon\.unread>svg\{display:none\}/);
  assert.match(css, /\.workspace-reader-tab-icon\.unread::before\{[^}]*width:6px;[^}]*height:6px;[^}]*background:#3076df/);
  h.api.dispose();
  assert.equal(h.messageListeners.size, 0);
});

test("侧边 iframe 的已读确认转交给外层，只认自身 iframe 与线程，隐藏标签继续转交，释放后不再转交", () => {
  // 回归：已读回调曾直接引用 mountSessionTools 的 options，而侧边标签的挂载函数在模块层，监听里抛 ReferenceError。
  const read = [];
  const h = harness({ onSideThreadRead: threadId => read.push(threadId) });
  h.api.openSideThread({ id: "side-a", title: "侧边 A", hasUnreadTurn: true });
  h.api.openSideThread({ id: "side-b", title: "侧边 B" });
  const frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-thread-read", threadId: "side-a" } };
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  h.message({ ...event, data: { ...event.data, threadId: "side-b" } });
  assert.deepEqual(read, [], "来源窗口、来源地址和线程任一不符都不转交");
  h.message(event);
  assert.deepEqual(read, ["side-a"]);
  h.state.threadId = "thread-b"; h.api.updateContext();
  h.message(event);
  assert.deepEqual(read, ["side-a", "side-a"], "切换主会话后 iframe 仍保留，已读确认继续同步外层");
  h.api.dispose();
  h.message(event);
  assert.deepEqual(read, ["side-a", "side-a"], "释放后监听已移除");
});

test("侧边初次打开区分审批、回复及类型未知的等待，普通文件标签保持图标", () => {
  for (const [state, extra] of [["waiting", { priority: { attentionState: "waiting" } }],
    ["approval", { requests: [{ method: "item/permissions/requestApproval" }] }],
    ["reply", { requests: [{ id: "question", method: "remote/requestUserInputAsync" }] }]]) {
    const h = harness();
    h.api.openSideThread({ id: "side-a", title: "待处理", ...extra });
    assert.equal(h.tablist.children[0].children[0].children[0].classList.contains(state), true);
    assert.equal(h.tablist.children[0].children[0].children[0].classList.contains("unread"), false);
    h.api.openFile("src/app.js");
    assert.equal(h.tablist.children[1].children[0].children[0].classList.contains("unread"), false);
    h.api.dispose();
  }
});

test("侧边标签按统一九状态显示，后台异常与定时更新保留原页面和选中项", () => {
  const updates = [], h = harness({ onSideThreadState: (id, value) => updates.push({ id, value }) });
  const schedule = { count: 2, nextSendAtMs: Date.now() + 60_000 };
  const cases = [
    ["approval", { running: true, hasUnreadTurn: true, requests: [{ method: "item/permissions/requestApproval" }] }],
    ["reply", { requests: [{ method: "item/tool/requestUserInput" }] }],
    ["active", { running: true, hasUnreadTurn: true, scheduledMessageSummary: schedule }],
    ["error", { lastTurnOutcome: { status: "failed", kind: "rateLimit" }, hasUnreadTurn: true }],
    ["unread", { hasUnreadTurn: true, scheduledMessageSummary: schedule }],
    ["scheduled", { scheduledMessageSummary: schedule }],
    ["background", { backgroundTaskItems: [{ id: "native-task", status: "running" }], scheduledMessageSummary: schedule }],
    ["occupied", { externalWriter: true, running: true, hasUnreadTurn: true,
      requests: [{ method: "item/permissions/requestApproval" }], scheduledMessageSummary: schedule }],
    ["idle", {}],
  ];
  for (const [state, detail] of cases) {
    h.api.openSideThread({ id: `side-${state}`, title: state, ...detail });
    const symbol = h.tablist.children.at(-1).children[0].children[0];
    assert.equal(symbol.getAttribute("data-state"), state);
    assert.equal(symbol.classList.contains("spinner"), state === "active");
    assert.equal(symbol.classList.contains("unread"), state === "unread");
  }
  const tab = h.tablist.children[0], frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} }; frame.savedDraft = "保留草稿";
  h.state.threadId = "other-parent"; h.api.updateContext(); h.api.openFile("other.md");
  const selected = h.selected();
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-approval", running: false, unread: false,
      displayStatus: { state: "error", label: "触发流量限制" } } };
  h.message(event);
  assert.equal(tab.children[0].children[0].getAttribute("data-state"), "error");
  assert.match(tab.children[0].title, /触发流量限制/);
  assert.equal(updates.at(-1).id, "side-approval");
  assert.equal(h.selected(), selected);
  assert.equal(frame.savedDraft, "保留草稿");
  h.message({ ...event, data: { ...event.data, displayStatus: { state: "unknown", label: "非法状态" } } });
  assert.equal(tab.children[0].children[0].getAttribute("data-state"), "error");
  assert.equal(updates.length, 1);
  h.api.dispose();
});

test("占用锁只认明确外部持有，解除后恢复剩余状态且隐藏标签同步菜单", () => {
  for (const detail of [{ readOnly: true }, { externalWriter: "true" }, { externalWriter: null },
    { sideThreadAttention: { externalWriter: true } }])
    assert.equal(sessionStatusPresentation(detail).state, "idle");
  const schedule = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  for (const [detail, expected] of [
    [{ requests: [{ method: "item/tool/requestUserInput" }] }, "reply"],
    [{ running: true }, "active"], [{ lastTurnOutcome: { status: "failed" } }, "error"],
    [{ hasUnreadTurn: true }, "unread"], [{ scheduledMessageSummary: schedule }, "scheduled"], [{}, "idle"],
  ]) {
    assert.equal(sessionStatusPresentation({ ...detail, externalWriter: true }).state, "occupied");
    assert.equal(sessionStatusPresentation({ ...detail, externalWriter: false }).state, expected);
  }
  const updates = [], h = harness({ onSideThreadState: (id, value) => updates.push([id, value]) });
  h.api.openSideThread({ id: "held-side", title: "占用的侧边", externalWriter: true, hasUnreadTurn: true });
  const tab = h.tablist.children[0], symbol = tab.children[0].children[0], frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  assert.equal(symbol.getAttribute("data-state"), "occupied");
  assert.equal(symbol.classList.contains("spinner"), false);
  assert.match(tab.children[0].title, /已在另一个应用中打开，当前仅可查看/);
  h.api.openFile("keep.md");
  const selected = h.selected();
  h.message({ source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "held-side", running: false, unread: true,
      displayStatus: { state: "unread", label: "有未读消息" } } });
  assert.equal(symbol.getAttribute("data-state"), "unread");
  assert.equal(symbol.classList.contains("occupied"), false);
  assert.equal(updates.at(-1)[1].displayStatus.state, "unread");
  assert.equal(h.selected(), selected);
  h.api.dispose();
});

test("侧边定时摘要按版本更新，取消后的旧 iframe 和旧目录不能恢复时钟", () => {
  const h = harness(), summary = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  h.api.openSideThread({ id: "side-clock", title: "定时侧边",
    scheduledMessageSummary: summary, scheduledMessageRevision: 10 });
  const symbol = h.tablist.children[0].children[0].children[0], frame = h.views.children[0].children[0];
  frame.contentWindow = { postMessage() {} };
  assert.equal(symbol.getAttribute("data-state"), "scheduled");
  h.api.updateThreadStatus("side-clock", { scheduledMessageSummary: { count: 0, nextSendAtMs: null },
    scheduledMessageRevision: 11 });
  assert.equal(symbol.getAttribute("data-state"), "idle");
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-side-panel-state", threadId: "side-clock", running: false, unread: false,
      displayStatus: { state: "scheduled", label: "旧定时消息" },
      scheduledMessageSummary: summary, scheduledMessageRevision: 10 } };
  h.message(event);
  assert.equal(symbol.getAttribute("data-state"), "idle");
  h.message({ ...event, data: { ...event.data, scheduledMessageRevision: 12 } });
  assert.equal(symbol.getAttribute("data-state"), "scheduled");
  h.api.updateThreadStatus("side-clock", { scheduledMessageSummary: { count: 0, nextSendAtMs: null },
    scheduledMessageRevision: 11 });
  assert.equal(symbol.getAttribute("data-state"), "scheduled");
  h.api.dispose();
});

test("九状态逐级回落：审批优先回复，未读优先后台，隐藏状态不被展示判断清除", () => {
  const task = { id: "native-background", kind: "shell", status: "running" };
  const item = {
    externalWriter: true, running: true, hasUnreadTurn: true,
    requests: [{ method: "item/tool/requestUserInput" }, { method: "item/permissions/requestApproval" }],
    lastTurnOutcome: { status: "failed" }, backgroundTaskItems: [task],
    scheduledMessageSummary: { count: 1, nextSendAtMs: Date.now() + 60_000 }
  };
  const state = expected => {
    const before = structuredClone(item), shown = sessionStatusPresentation(item);
    assert.equal(shown.state, expected);
    assert.deepEqual(item, before, "展示不能消费未读、请求、后台任务或定时摘要");
    return shown;
  };
  state("occupied"); item.externalWriter = false;
  assert.equal(state("approval").label, "等待你的回复或审批");
  item.requests.pop(); state("reply");
  item.requests = []; state("active");
  item.running = false; state("error");
  item.lastTurnOutcome = null; state("unread");
  item.hasUnreadTurn = false;
  assert.equal(state("background").label, "后台任务运行中 · 1 项");
  item.backgroundTaskItems = []; state("scheduled");
  item.scheduledMessageSummary = null; state("idle");
});

test("后台图标只接受原生任务明细或摘要，空明细撤下旧摘要且不会覆盖未读", () => {
  for (const item of [
    { queuedMessages: [{ id: "queued" }], turns: [{ status: "completed" }] },
    { backgroundTaskItems: [], backgroundTasks: "3 shells" },
    { backgroundTaskItems: [{ id: "done", status: "completed" }] },
    { backgroundTaskItems: [{ id: "ambient", status: "running", ambient: true }] },
    { backgroundTasks: "0 shells" }
  ]) assert.equal(sessionStatusPresentation(item).state, "idle");
  assert.equal(sessionStatusPresentation({ backgroundTasks: "2 shells, 1 monitor" }).label, "后台任务运行中 · 3 项");
  assert.equal(sessionStatusPresentation({ hasUnreadTurn: true, backgroundTasks: "1 shell" }).state, "unread");
  const h = harness(), snapshot = { backgroundTaskItems: [{ id: "task", status: "running" }] };
  h.api.openSideThread({ id: "background-side", title: "后台侧边", ...snapshot, hasUnreadTurn: true });
  const symbol = h.tablist.children[0].children[0].children[0];
  assert.equal(symbol.getAttribute("data-state"), "unread");
  h.api.updateThreadStatus("background-side", { ...snapshot, hasUnreadTurn: false });
  assert.equal(symbol.getAttribute("data-state"), "background");
  assert.equal(symbol.classList.contains("unread"), false);
  h.api.updateThreadStatus("background-side", { backgroundTaskItems: [] });
  assert.equal(symbol.getAttribute("data-state"), "idle");
  assert.equal(symbol.classList.contains("background"), false);
  h.api.dispose();
});

test("父会话的回复不会盖住侧边审批，未知等待保留综合提示且 iframe 不能自选图标", () => {
  const item = { requests: [{ method: "remote/requestUserInputAsync" }],
    sideThreadAttention: { waiting: true, approval: true } };
  assert.deepEqual(sessionStatusPresentation(item),
    { state: "approval", label: "等待你的回复或审批", icon: "textCheck" });
  item.sideThreadAttention = { waiting: true, reply: true };
  assert.equal(sessionStatusPresentation(item).state, "reply");
  assert.equal(sessionStatusPresentation(item).label, "等待你的回复");
  assert.equal(sessionStatusPresentation({ priority: { attentionState: "waiting" } }).state, "waiting");
  for (const [state, icon] of [["approval", "textCheck"], ["reply", "chatMore"], ["background", "terminal"]])
    assert.equal(normalizeSessionStatus({ state, label: "说明", icon: "<script>" }).icon, icon);
});

test("手机、Android 和侧边页面本身不嵌套会话标签，非法目标不创建页面", () => {
  for (const options of [{ desktop: false }, { android: true }, { sidePanel: true }]) {
    const h = harness(options);
    assert.equal(h.api.openSideThread({ id: "side-a" }), false);
    assert.equal(h.api.openSideCreation({ requestId: "request-a" }), null);
    assert.equal(h.tablist.children.length, 0);
    assert.equal(h.toggle.hidden, true);
    h.api.dispose();
  }
  const h = harness();
  assert.equal(h.api.openSideThread({ id: "thread-a" }), false);
  assert.equal(h.api.openSideThread({ id: "../outside" }), false);
  assert.equal(h.tablist.children.length, 0);
  h.api.dispose();
});

test("PC 标签开关位于会话菜单右侧，展开空面板默认打开新标签页且不发读取，隐藏复开不重复新建", () => {
  const h = harness();
  assert.equal(h.header.children[1], h.toggle);
  assert.equal(h.toggle.getAttribute("aria-expanded"), "false");
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.toolbar.children.at(-1), h.toggle);
  assert.equal(h.toggle.getAttribute("aria-label"), "隐藏标签页");
  assert.equal(h.empty.hidden, true, "展开空面板默认直接进入新标签页，不显示“暂无打开的标签页”");
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.selected().children[0].children.at(-1).textContent, "新标签页");
  assert.equal(h.renderers.length, 1);
  assert.equal(h.renderers[0].kind, "launcher");
  assert.equal(h.toolbar.children.filter(child=>child.getAttribute("aria-label")==="新建标签页").length,1);
  assert.equal(h.toolbar.children.some(child =>
    child.classList.contains("workspace-reader-add") || child.classList.contains("workspace-reader-close")), false);
  // 隐藏再重新展开复用既有新标签页，不重复新建
  h.toggle.emit("click");
  assert.equal(h.header.children[1], h.toggle);
  assert.equal(h.toggle.getAttribute("aria-label"), "打开标签页");
  assert.equal(h.dock.hidden, true);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.renderers.length, 1);
  // 关闭唯一新标签页后收起面板；再次点击“打开标签页”重新打开新标签页，且选中入口后原位替换
  h.selected().children[1].emit("click");
  assert.equal(h.dock.hidden, true);
  assert.equal(h.visibleTabs().length, 0);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.visibleTabs().length, 1);
  const launcher = h.renderers.at(-1);
  assert.equal(launcher.kind, "launcher");
  launcher.choose("files");
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(launcher.disposed, true);
  assert.equal(h.selected().children[0].children.at(-1).textContent, "打开文件");
  h.api.dispose();
  assert.equal(h.toggle.isConnected, false);
});

const taskViewSource = await readFile(new URL("../assets/harness/task-views.js", import.meta.url), "utf8");
const buttonSource = await readFile(new URL("../assets/harness/ui/button.js", import.meta.url), "utf8");
const settleTask = () => new Promise(resolve => setImmediate(resolve));
function taskHarness({ detail = true, mobile = false } = {}) {
  const timers = new Map(), listeners = new Map(), windowListeners = new Map(), copies = [], reads = [], stops = [];
  let serial = 0;
  const document = { hidden: false, activeElement: null,
    addEventListener: (name, action) => listeners.set(name, action),
    removeEventListener: name => listeners.delete(name) };
  class Node {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.className = className; this.children = []; this.textContent = text;
      this.hidden = this.disabled = this.inert = false; this.attributes = new Map(); this.events = new Map();
      this.clientHeight = 200; this.scrollHeight = 1000; this.scrollTop = this.scrollLeft = 0;
      this.classList = {
        contains: name => this.className.split(" ").includes(name),
        toggle: (name, force) => { const names = new Set(this.className.split(" ").filter(Boolean));
          const active = force ?? !names.has(name); if (active) names.add(name); else names.delete(name);
          this.className = [...names].join(" "); return active; }
      };
    }
    get textContent() { return this.text + this.children.map(node => node.textContent).join(""); }
    set textContent(value) { this.text = String(value); this.children = []; this.writes = (this.writes || 0) + 1; }
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
    replaceChildren(...nodes) { this.textContent = ""; this.append(...nodes); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    removeAttribute(key) { this.attributes.delete(key); }
    addEventListener(name, action) { this.events.set(name, action); }
    focus() { document.activeElement = this; }
    emit(name, input = {}) { const event = { preventDefault() {}, ...input };
      if (name !== "click" || !this.disabled) this.events.get(name)?.(event); return event; }
  }
  const node = (tag, className, text) => new Node(tag, className, text);
  const historyStack = [null], history = { state: null, pushState(state) { historyStack.push(state); this.state = state; },
    back() { historyStack.pop(); this.state = historyStack.at(-1); windowListeners.get("popstate")?.({ state: this.state }); } };
  const context = vm.createContext({ AbortController, element: node, icon: () => node("svg"), document, history,
    formatDateTime, formatDurationMs, formatResponsiveDateTimeParts,
    crypto: { randomUUID: () => "task-test-view" }, copyText: async text => copies.push(text),
    window: { addEventListener: (name, action) => windowListeners.set(name, action), removeEventListener: name => windowListeners.delete(name) },
    button: (text, label, action, className) => { const b = node("button", className, text);
      b.title = label; b.setAttribute("aria-label", label); b.addEventListener("click", action); return b; },
    setTimeout: (action, delay) => { const id = ++serial; timers.set(id, { action, delay }); return id; },
    clearTimeout: id => timers.delete(id)
  });
  vm.runInContext([buttonSource, taskViewSource]
    .map(src => src.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""))
    .join("\n"), context);
  const host = node("main"), pending = new Map();
  const h = { host, timers, listeners, windowListeners, copies, reads, stops, pending, document,
    identity: { deviceId: "device", cacheScope: "scope-a", connectionVersion: 1, threadId: "thread-a", connected: true },
    row: { id: "task-a", name: "验证后台任务的原生命令", status: detail ? "running" : "completed", canStop: true, token: "run-a",
      command: "node ./scripts/example.mjs\n--mode sample", outputKind: "live", output: "第一行\n第二行\n", outputTruncated: true,
      elapsedMs: 92345, startedAtMs: Date.UTC(2026, 10, 28, 14, 32, 12) },
    response: () => ({ ok: true, threadId: "thread-a", ...(detail ? { taskId: "task-a", task: { ...h.row } } : { records: [{ ...h.row }] }) }),
    reader: () => h.response(),
    stopper: () => ({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" }) };
  const options = { item: detail ? { kind: "task", taskId: "task-a", title: h.row.name } : { kind: "records" },
    getContext: () => h.identity, read: async (...args) => { reads.push(args); return h.reader(...args); },
    stop: async args => { stops.push(args); return h.stopper(args); }, pending, openTask() {} };
  h.page = mobile ? context.mountMobileTaskView(host, options) : context.mountTaskView(host, options);
  const flatten = root => [root, ...root.children.flatMap(flatten)];
  h.all = className => flatten(host).filter(node => node.classList.contains(className));
  h.find = className => h.all(className)[0];
  h.start = async () => { if (mobile) h.page.open(options.item); else h.page.setVisible(true); await settleTask(); };
  h.refresh = async () => { h.page.open(); await settleTask(); };
  h.update = async () => { h.page.updateContext(); await settleTask(); };
  h.tab = name => h.all("task-detail-tab").find(tab => tab.id.endsWith(`-${name}`));
  return h;
}

test("后台任务能力失效时清除旧记录、名称与详情内容，不再展示停止按钮或轮询", async () => {
  for (const detail of [false, true]) {
    const h = taskHarness({ detail }); await h.start();
    assert.equal(h.timers.size, 1);
    if (detail) { assert.equal(h.find("task-stop").hidden, false); assert.ok(h.find("task-detail-content").textContent); }
    else assert.equal(h.all("task-record").length, 1);
    h.reader = () => ({ ...h.response(), supported: false, reason: "无法区分后台任务与普通命令" });
    await h.refresh();
    assert.equal(h.reads.length, 2);
    if (detail) {
      assert.equal(h.find("task-detail-name").textContent, "");
      assert.equal(h.find("task-detail-content").textContent, "");
      assert.equal(h.find("task-stop").hidden, true);
      assert.equal(h.find("task-detail-viewer").hidden, true);
    } else assert.equal(h.all("task-record").length, 0);
    assert.match(h.find("task-view-note").textContent, /普通命令/);
    assert.equal(h.timers.size, 0); assert.equal(h.stops.length, 0);
    h.page.dispose(); assert.equal(h.listeners.size, 0);
  }
});

test("任务详情保留完整原名，元数据按状态、耗时、开始时间排列，结束后原位显示真实退出码", async () => {
  const h = taskHarness(); h.row.name = "<script>原生命令</script>\n" + "很长的任务名称".repeat(40); await h.start();
  assert.equal(h.find("task-detail-name").textContent, h.row.name);
  assert.equal(h.find("task-detail-name").title, h.row.name);
  assert.equal(h.all("task-view-heading").length, 0, "PC 内容不重复提供任务详情页头");
  const left = h.find("task-detail-facts");
  assert.equal(left.tabIndex, 0, "窄面板的执行信息可用键盘横向阅读");
  assert.deepEqual(left.children.filter(node => !node.classList.contains("task-detail-separator")).map(node => node.className),
    ["task-state task-running", "task-detail-duration", "task-detail-started"]);
  assert.equal(h.find("task-detail-duration").textContent, "1m32s");
  assert.match(h.find("task-detail-started").textContent, /^\d{4}-\d{2}-\d{2} \d{2}-\d{2} \d{2}:\d{2}:\d{2}开始$/);
  assert.equal(h.find("task-detail-exit").hidden, true);
  const slot = h.find("task-detail-action");
  h.row = { ...h.row, status: "completed", exitCode: 0, outputKind: "final" }; await h.refresh();
  assert.equal(h.find("task-detail-action"), slot); assert.equal(h.find("task-stop").hidden, true);
  assert.equal(h.find("task-state").textContent, "已完成");
  assert.equal(h.find("task-detail-exit").textContent, "退出码0"); assert.equal(h.find("task-detail-exit").hidden, false);
  assert.equal(h.timers.size, 0);
  h.row = { ...h.row, exitCode: null, elapsedMs: -1, startedAtMs: NaN }; await h.refresh();
  assert.equal(h.find("task-detail-exit").hidden, true);
  assert.equal(h.find("task-detail-duration").hidden, true);
  assert.equal(h.find("task-detail-started").hidden, true);
  h.page.dispose();
});

test("任务详情停止在途与已受理保持原生执行状态，重复点击不重发，原生终态接替右侧按钮", async () => {
  const h = taskHarness(); let finish; h.stopper = () => new Promise(resolve => { finish = resolve; }); await h.start();
  const action = h.find("task-stop"); action.emit("click");
  assert.equal(action.textContent, "请求中…"); assert.equal(action.disabled, true);
  assert.equal(h.find("task-state").textContent, "执行中"); action.emit("click"); assert.equal(h.stops.length, 1);
  finish({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" }); await settleTask();
  assert.equal(action.textContent, "已请求停止"); assert.equal(action.disabled, true); assert.equal(action.hidden, false);
  assert.equal(h.find("task-state").textContent, "执行中"); assert.equal(h.pending.size, 1);
  h.row = { ...h.row, status: "stopped", exitCode: 130 }; await h.refresh();
  assert.equal(h.find("task-state").textContent, "已停止"); assert.equal(action.hidden, true);
  assert.equal(h.find("task-detail-exit").textContent, "退出码130"); assert.equal(h.pending.size, 0);
  assert.equal(h.stops[0].threadId, "thread-a"); assert.equal(h.stops[0].token, "run-a"); h.page.dispose();
});

test("任务详情自然完成先于停止回执时保留完成结果，迟到失败也不重建停止状态", async () => {
  for (const failure of [false, true]) {
    const h = taskHarness(); let resolve, reject;
    h.stopper = () => new Promise((ok, fail) => { resolve = ok; reject = fail; }); await h.start();
    h.find("task-stop").emit("click"); h.row = { ...h.row, status: "completed", exitCode: 0 }; await h.refresh();
    if (failure) reject(new Error("迟到传输失败")); else resolve({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    await settleTask();
    assert.equal(h.find("task-state").textContent, "已完成"); assert.equal(h.find("task-stop").hidden, true);
    assert.equal(h.pending.size, 0); assert.equal(h.find("task-view-note").textContent, ""); h.page.dispose();
  }
});

test("任务详情明确停止失败保留错误并允许主动重试，未知回执禁用按钮且不重发", async () => {
  for (const outcomeUnknown of [false, true]) {
    const h = taskHarness(); h.stopper = () => { throw Object.assign(new Error("原生停止失败详情"), { code: 409, outcomeUnknown }); }; await h.start();
    h.find("task-stop").emit("click"); await settleTask(); await h.refresh();
    assert.match(h.find("task-view-note").textContent, /原生停止失败详情/);
    assert.equal(h.find("task-state").textContent, "执行中");
    assert.equal(h.pending.size, outcomeUnknown ? 1 : 0);
    const action = h.find("task-stop");
    assert.equal(action.disabled, outcomeUnknown);
    assert.equal(action.textContent, outcomeUnknown ? "结果待确认" : "停止任务");
    h.stopper = () => ({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" });
    action.emit("click"); await settleTask();
    assert.equal(h.stops.length, outcomeUnknown ? 1 : 2); h.page.dispose();
  }
});

test("任务详情停止响应身份不匹配保留未知回执，原生已请求停止不会再派发", async () => {
  const h = taskHarness(); h.stopper = () => ({ ok: true, threadId: "another", taskId: "task-a", status: "requested" }); await h.start();
  h.find("task-stop").emit("click"); await settleTask();
  assert.equal(h.find("task-stop").textContent, "结果待确认"); assert.equal(h.pending.size, 1); h.page.dispose();
  const native = taskHarness(); native.row.stopRequested = true; await native.start();
  assert.equal(native.find("task-stop").textContent, "已请求停止"); assert.equal(native.find("task-stop").disabled, true);
  native.find("task-stop").emit("click"); assert.equal(native.stops.length, 0); native.page.dispose();
});

test("任务详情只读、断线、缺少停止能力和状态不可靠时不能停止，最近输出不冒充实时输出", async () => {
  for (const kind of ["readonly", "disconnected", "no-capability", "no-token", "unknown", "reason"]) {
    const h = taskHarness(); await h.start();
    if (kind === "readonly") h.identity.readOnly = true;
    if (kind === "disconnected") h.identity.connected = false;
    if (kind === "no-capability") h.row.canStop = false;
    if (kind === "no-token") h.row.token = "";
    if (kind === "unknown") h.row.status = "unknown";
    if (kind === "reason") h.reader = () => ({ ...h.response(), reason: "原生身份待核对" });
    if (["readonly", "disconnected"].includes(kind)) await h.update(); else await h.refresh();
    assert.equal(h.find("task-stop").hidden, true, kind); h.find("task-stop").emit("click"); assert.equal(h.stops.length, 0);
    if (kind === "disconnected") {
      assert.equal(h.tab("output").title, "最近输出"); assert.equal(h.find("task-detail-content").textContent, h.row.output);
      assert.match(h.find("task-view-note").textContent, /断开/); assert.equal(h.timers.size, 0);
    }
    h.page.dispose();
  }
});

test("任务详情标签、换行和复制保留原文，刷新不抢选中标签与阅读位置", async () => {
  const h = taskHarness(); h.row.summary = "原生执行摘要"; await h.start();
  const content = h.find("task-detail-content"), output = h.tab("output"), command = h.tab("command");
  assert.equal(output.getAttribute("aria-selected"), "true"); assert.equal(h.find("task-detail-truncated").hidden, false);
  assert.equal(output.getAttribute("aria-label"), "实时输出（已截取）");
  content.scrollTop = 137; content.scrollLeft = 29; const writes = content.writes; await h.refresh();
  assert.equal(h.find("task-detail-content"), content); assert.equal(content.writes, writes); assert.equal(content.scrollTop, 137);
  command.emit("click"); assert.equal(content.textContent, h.row.command); content.scrollTop = 45; content.scrollLeft = 11;
  h.row.output += "新输出\n"; await h.refresh();
  assert.equal(command.getAttribute("aria-selected"), "true"); assert.equal(content.scrollTop, 45);
  h.find("task-detail-wrap").emit("click"); assert.equal(content.classList.contains("task-detail-no-wrap"), true);
  h.all("task-detail-control").find(node => node.title === "复制命令").emit("click"); await settleTask();
  assert.equal(h.copies.at(-1), h.row.command);
  output.emit("click"); assert.equal(content.scrollTop, 137); assert.equal(content.scrollLeft, 29);
  assert.equal(content.textContent, h.row.output);
  h.all("task-detail-control").find(node => node.title === "复制实时输出").emit("click"); await settleTask();
  assert.equal(h.copies.at(-1), h.row.output, "复制原始输出，不包含截取标签或空状态文字");
  content.scrollTop = content.scrollHeight - content.clientHeight; h.row.output += "底部更新\n"; await h.refresh();
  assert.equal(content.scrollTop, content.scrollHeight, "处于底部才继续跟随输出，真实浏览器会约束到最大 scrollTop");
  output.emit("keydown", { key: "End" }); assert.equal(h.tab("summary").getAttribute("aria-selected"), "true");
  assert.equal(content.textContent, "原生执行摘要"); assert.equal(h.document.activeElement, h.tab("summary"));
  h.page.dispose();
});

test("任务详情保留原生摘要和输出错误，结束输出未补齐时保留最近输出及真实截取标记", async () => {
  const h = taskHarness(); await h.start();
  const original = h.row.output;
  h.row.outputError = "实时读取失败"; await h.refresh();
  assert.equal(h.tab("output").title, "最近输出");
  h.row = { ...h.row, status: "completed", output: undefined, outputKind: "final", outputPending: true, outputError: "原生输出暂不可读", summary: "任务已完成" };
  await h.refresh();
  assert.equal(h.find("task-detail-content").textContent, original);
  assert.equal(h.tab("output").title, "最近输出"); assert.equal(h.find("task-detail-truncated").hidden, false);
  assert.equal(h.tab("summary").hidden, false); assert.match(h.find("task-view-note").textContent, /暂不可读/);
  assert.equal([...h.timers.values()][0].delay, 1000);
  h.row = { ...h.row, output: "最终原文", outputTruncated: false, outputPending: false, outputError: "" }; await h.refresh();
  assert.equal(h.tab("output").title, "输出"); assert.equal(h.find("task-detail-truncated").hidden, true);
  assert.equal(h.find("task-detail-content").textContent, "最终原文"); assert.equal(h.timers.size, 0); h.page.dispose();
});

test("任务详情空输出不伪造退出码或复制占位，原生运行代次变化清掉旧输出", async () => {
  const h = taskHarness(); await h.start();
  h.row = { ...h.row, token: "run-b", output: undefined, command: "", outputKind: undefined, elapsedMs: undefined, startedAtMs: undefined };
  await h.refresh();
  assert.equal(h.find("task-detail-content").textContent, "暂无输出"); assert.equal(h.find("task-detail-exit").hidden, true);
  assert.equal(h.find("task-detail-truncated").hidden, true);
  const copy = h.all("task-detail-control").find(node => node.title === "复制输出"); assert.equal(copy.disabled, true);
  copy.emit("click"); assert.equal(h.copies.length, 0); h.page.dispose();
});

test("任务详情隐藏和关闭只取消读取，迟到读取或停止回执不能污染新授权", async () => {
  const h = taskHarness(); await h.start(); let readDone, stopDone;
  h.find("task-detail-content").scrollTop = 80;
  h.stopper = () => new Promise(resolve => { stopDone = resolve; }); h.find("task-stop").emit("click");
  h.reader = () => new Promise(resolve => { readDone = resolve; }); h.page.open();
  h.page.setVisible(false); assert.equal(h.reads.at(-1)[2].aborted, true); assert.equal(h.timers.size, 0);
  h.identity.cacheScope = "scope-b"; h.pending.clear(); h.page.updateContext();
  assert.equal(h.find("task-detail-name").textContent, ""); assert.equal(h.find("task-detail-content").textContent, "");
  readDone(h.response()); stopDone({ ok: true, threadId: "thread-a", taskId: "task-a", status: "requested" }); await settleTask();
  assert.equal(h.find("task-detail-content").textContent, ""); assert.equal(h.pending.size, 0); assert.equal(h.stops.length, 1);
  h.reader = () => h.response(); h.page.setVisible(true); await settleTask(); assert.equal(h.find("task-state").textContent, "执行中");
  h.page.dispose(); assert.equal(h.listeners.size, 0); assert.equal(h.timers.size, 0); assert.equal(h.stops.length, 1);
});

test("任务详情读取身份错配时禁用停止，未通知刷新前更换会话身份也不能派发", async () => {
  const h = taskHarness(); await h.start(); h.reader = () => ({ ...h.response(), taskId: "wrong-task" }); await h.refresh();
  assert.equal(h.find("task-stop").hidden, true); assert.match(h.find("task-view-note").textContent, /身份/);
  h.reader = () => h.response(); await h.refresh(); h.identity.cacheScope = "scope-other";
  h.find("task-stop").emit("click"); assert.equal(h.stops.length, 0); h.page.dispose();
});

test("手机任务详情页头固定显示任务详情与返回，不带原生长名称，返回仅释放视图", async () => {
  const h = taskHarness({ mobile: true }); h.row.name = "很长的原生命令".repeat(40); await h.start();
  const head = h.find("session-tools-heading"); assert.equal(head.children[0].textContent, "任务详情");
  assert.equal(head.children[1].textContent, "返回"); assert.equal(h.find("task-detail-name").textContent, h.row.name);
  h.page.back(); assert.equal(h.host.children.length, 0); assert.equal(h.stops.length, 0);
  assert.equal(h.listeners.size, 0); assert.equal(h.windowListeners.size, 0);
});

test("新标签入口原位替换、记录按会话复用，失效标签不能借用当前身份",()=>{
  const h=harness();
  h.api.openFile("README.md");const file=h.visibleTabs()[0],view=h.visibleViews()[0];view.readingPosition=47;
  const plus=h.toolbar.children.find(n=>n.getAttribute("aria-label")==="新建标签页");
  plus.emit("click"); const first=h.renderers.at(-1);
  plus.emit("click"); const next=h.renderers.at(-1);
  h.visibleTabs()[1].children[0].emit("click");
  first.choose("records");
  assert.equal(h.visibleTabs()[0],file);assert.equal(h.visibleTabs()[1],h.selected());assert.equal(first.disposed,true);
  const record=h.selected(),records=h.renderers.at(-1);
  h.visibleTabs()[2].children[0].emit("click");next.choose("records");
  assert.equal(h.selected(),record);assert.equal(h.visibleTabs().length,2);assert.equal(view.readingPosition,47);
  records.options.openTask({id:"A",name:"原生命令"});
  assert.equal(h.renderers.at(-1).kind,"task");
  assert.equal(h.selected().children[0].getAttribute("aria-label"),"原生命令");
  assert.equal(h.selected().children[0].children.at(-1).textContent,"任务详情");
  h.state.threadId="thread-b";h.api.updateContext();records.options.openTask({id:"A",name:"旧会话"});
  assert.equal(h.visibleTabs().length,0);h.state.threadId="thread-a";h.api.updateContext();
  assert.equal(h.visibleTabs().length,3);h.api.dispose();
});

test("隐藏创建等待面板保留原操作，迟到会话标签可在隐藏状态接替", () => {
  const h = harness(), closed = [];
  const pending = h.api.openSideCreation({ requestId: "request-a", onClose: () => closed.push(true) });
  h.toggle.emit("click");
  assert.equal(pending.isVisible(), false);
  assert.equal(h.tablist.children.length, 1);
  assert.equal(closed.length, 0, "隐藏不能当成用户关闭等待标签");
  h.api.openSideThread({ id: "side-a" }, { reveal: pending.isVisible() });
  pending.close();
  assert.equal(h.dock.hidden, true);
  assert.equal(h.tablist.children.length, 1);
  h.toggle.emit("click");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.views.children[0].children[0].tag, "iframe");
  h.api.dispose();
});

test("PC 新建等待在右侧标签显示，重复操作复用标签，关闭只结束展示", () => {
  const h = harness(), closed = [];
  h.api.openFile("keep.md");
  const pending = h.api.openSideCreation({ requestId: "request-a", onClose: () => closed.push("a") });
  assert.equal(h.dock.hidden, false);
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.conversation.inert, false);
  const status = h.views.children[1].children[0];
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(status.children[1].textContent, "正在创建侧边会话…");
  h.api.openSideCreation({ requestId: "request-a" });
  assert.equal(h.tablist.children.length, 2);
  pending.update(true);
  assert.equal(status.children[0].hidden, true);
  assert.match(status.children[1].textContent, /确认创建结果/);
  h.api.openSideThread({ id: "side-a" });
  pending.close();
  assert.equal(h.tablist.children.length, 2);
  assert.equal(h.selected(), h.tablist.children[1]);
  assert.deepEqual(closed, ["a"]);
  pending.close();
  assert.deepEqual(closed, ["a"]);
  h.api.dispose();
});

test("后台创建等待句柄只更新或关闭所属会话，不操作当前会话的同名等待标签", () => {
  const h = harness();
  const first = h.api.openSideCreation({ requestId: "request-a" });
  h.state.threadId = "thread-b"; h.api.updateContext();
  const second = h.api.openSideCreation({ requestId: "request-a" });
  const current = h.visibleViews()[0];
  assert.equal(first.isVisible(), false);
  assert.equal(second.isVisible(), true);
  first.update(true);
  assert.equal(current.children[0].children[1].textContent, "正在创建侧边会话…");
  first.close();
  assert.equal(h.visibleTabs().length, 1);
  assert.equal(h.visibleViews()[0], current);
  assert.equal(second.isVisible(), true);
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  second.close();
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.dock.hidden, true);
  h.api.dispose();
});

test("侧边快捷键请求只接受同源可见 iframe，切换后暂停，切回恢复，授权变化释放", () => {
  const created = [], h = harness({ createSideThread: () => created.push(true) });
  h.api.openSideThread({ id: "side-a" });
  const first = h.views.children[0].children[0];
  first.contentWindow = { postMessage() {} };
  const event = { source: first.contentWindow, origin: "http://127.0.0.1:45222",
    data: { type: "codex-elves-create-side-thread" } };
  h.message({ ...event, source: {} });
  h.message({ ...event, origin: "https://other.example" });
  assert.equal(created.length, 0);
  h.message(event);
  assert.equal(created.length, 1);
  h.api.openFile("notes.md");
  h.message(event);
  assert.equal(created.length, 1);
  h.api.openSideThread({ id: "side-a" });
  h.message(event);
  assert.equal(created.length, 2);
  h.state.threadId = "thread-b"; h.api.updateContext();
  h.message(event);
  assert.equal(created.length, 2);
  assert.equal(h.messageListeners.size, 1);
  h.state.threadId = "thread-a"; h.api.updateContext();
  h.message(event);
  assert.equal(created.length, 3);
  h.state.cacheScope = "scope-b"; h.api.updateContext();
  h.message(event);
  assert.equal(created.length, 3);
  assert.equal(h.messageListeners.size, 0);
  h.api.dispose();
});

test("侧边正文打开文件转交外层同级标签，保留侧边页面、行号和读取身份", () => {
  const h = harness();
  h.api.openSideThread({ id: "side-a", title: "侧边 A" });
  const frame = h.views.children[0].children[0], frameView = h.views.children[0];
  const draft = { text: "侧边原草稿", scroll: 120 };
  frame.draft = draft; frame.readingPosition = 260;
  frame.contentWindow = { postMessage() {} };
  const child = harness({ sidePanel: true, parentWindow: { postMessage(data, origin) {
    h.message({ source: frame.contentWindow, origin, data });
  } } });
  child.state.threadId = "side-a";
  child.api.openFile("E:/repo/src/app.js", 12);
  assert.equal(child.renderers.length, 0, "侧边不创建内部整页文件预览");
  assert.equal(h.tablist.children.length, 2);
  assert.equal(frameView.hidden, true);
  assert.equal(frame.isConnected, true); assert.equal(frame.draft, draft);
  assert.equal(frame.readingPosition, 260);
  const file = h.renderers[0];
  assert.deepEqual(file.calls, [["file", "E:/repo/src/app.js", 12]]);
  assert.equal(file.options.getContext().threadId, "side-a", "文件读取使用来源侧边而非当前主会话");
  h.api.openSideThread({ id: "side-a" });
  child.api.openFile("E:/repo/src/app.js", 25);
  assert.equal(h.tablist.children.length, 2, "重复文件复用原来源标签");
  assert.deepEqual(file.calls.at(-1), ["file", "E:/repo/src/app.js", 25]);
  h.api.openSideThread({ id: "side-a" });
  assert.equal(h.views.children[0].children[0], frame);
  assert.equal(frame.draft, draft); assert.equal(frame.readingPosition, 260);
  h.api.dispose(); child.api.dispose();
});

test("侧边文件转交拒绝其他来源、隐藏页面、非法消息及授权失效", () => {
  const h = harness(); h.api.openSideThread({ id: "side-a" });
  const frame = h.views.children[0].children[0]; frame.contentWindow = { postMessage() {} };
  const data = { type: "codex-elves-workspace-open-file", threadId: "side-a", path: "src/app.js", line: 8 };
  const event = { source: frame.contentWindow, origin: "http://127.0.0.1:45222", data };
  h.message({ ...event, source: {} }); h.message({ ...event, origin: "https://other.example" });
  for (const changes of [{ threadId: "other" }, { path: "" }, { path: {} }, { path: "x".repeat(32769) },
    { path: "src/\0bad" }, { line: -1 }, { line: "8" }, { line: 1.5 }]) h.message({ ...event, data: { ...data, ...changes } });
  assert.equal(h.renderers.length, 0);
  h.toggle.emit("click"); h.message(event);
  assert.equal(h.renderers.length, 0, "隐藏面板不接收旧侧边打开请求");
  h.toggle.emit("click"); h.state.threadId = "thread-b"; h.api.updateContext(); h.message(event);
  assert.equal(h.renderers.length, 0, "后台主会话不能在当前会话打开文件");
  h.state.threadId = "thread-a"; h.api.updateContext();
  h.state.cacheScope = "scope-b"; h.message(event);
  assert.equal(h.renderers.length, 0, "授权改变后即使布局尚未刷新也拒绝旧请求");
  h.api.updateContext(); h.message(event); assert.equal(h.messageListeners.size, 0);
  h.api.dispose();
});

test("侧边与主会话及不同侧边的同名文件分别读取，切换后保留来源标签", () => {
  const h = harness(), path = "/repo/readme.md";
  h.api.openFile(path); const mainFile = h.renderers[0];
  const sendFrom = (id, kind = "side") => {
    h.api[kind === "side" ? "openSideThread" : "openSubagent"]({ id });
    const frame = h.visibleViews()[0].children[0]; frame.contentWindow = { postMessage() {} };
    h.message({ source: frame.contentWindow, origin: "http://127.0.0.1:45222",
      data: { type: "codex-elves-workspace-open-file", threadId: id, path, line: 4 } });
  };
  sendFrom("side-a"); const sideA = h.renderers[1];
  sendFrom("side-b"); const sideB = h.renderers[2];
  sendFrom("agent-a", "subagent"); const agent = h.renderers[3];
  assert.equal(h.tablist.children.length, 7);
  assert.deepEqual([mainFile, sideA, sideB, agent].map(file => file.options.getContext().threadId),
    ["thread-a", "side-a", "side-b", "agent-a"]);
  sideA.options.embedded.onOpenFile("/repo/other.md", 9);
  const nested = h.renderers[4]; assert.equal(nested.options.getContext().threadId, "side-a");
  h.state.threadId = "thread-b"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(sideA.options.getContext().threadId, "side-a", "后台读取不借用新的主会话");
  h.state.threadId = "thread-a"; h.api.updateContext();
  assert.equal(h.visibleTabs().length, 8);
  h.state.cacheScope = "scope-b"; h.api.updateContext();
  assert.equal(sideA.options.getContext().threadId, undefined);
  assert.equal(h.visibleTabs().length, 0); h.api.dispose();
});

test("嵌入侧边的隐藏、离开及关闭状态不再转交文件，普通手机和 Android 保留原页预览", () => {
  const sent = [], h = harness({ sidePanel: true, parentWindow: { postMessage: (...args) => sent.push(args) } });
  h.api.openFile("src/app.js", 3); assert.equal(sent.length, 1);
  assert.equal(sent[0][0].threadId, "thread-a"); assert.equal(sent[0][1], "http://127.0.0.1:45222");
  h.document.hidden = true; h.api.openFile("src/app.js");
  h.document.hidden = false; h.document.documentElement.dataset.workspaceSidePanelVisible = "false";
  h.api.openFile("src/app.js"); assert.equal(sent.length, 1);
  h.document.documentElement.dataset.workspaceSidePanelVisible = "true";
  h.api.dispose(); h.api.openFile("src/app.js"); assert.equal(sent.length, 1);
  for (const options of [{ desktop: false }, { android: true }]) {
    const mobile = harness(options); mobile.api.openFile("src/app.js", 7);
    assert.equal(mobile.renderers.length, 1); assert.deepEqual(mobile.renderers[0].calls, [["file", "src/app.js", 7]]);
    mobile.api.dispose();
  }
});

test("新标签页功能入口包在居中内容区中，样式限制卡片最小/最大尺寸并按 4/6 线居中", async () => {
  const h = taskHarness({ detail: false });
  const chosen = [];
  const host = h.host;
  host.replaceChildren();
  const context = vm.createContext({
    element: (tag, className = "", text = "") => {
      const node = { tag, className, text, children: [], attributes: new Map(), disabled: false, title: "",
        append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } },
        remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); },
        setAttribute(k, v) { this.attributes.set(k, String(v)); },
        get textContent() { return this.text + this.children.map(c => c.textContent).join(""); },
        set textContent(v) { this.text = String(v); this.children = []; } };
      return node;
    },
    icon: name => ({ tag: "svg", className: `icon-${name}`, text: "", children: [], get textContent() { return ""; } }),
    button: (text, label, action, className) => ({ tag: "button", className, text, label, action, disabled: false,
      children: [], attributes: new Map(), append(...items) { this.children.push(...items); },
      get textContent() { return this.text + this.children.map(c => c.textContent).join(""); } }),
    formatDateTime, formatDurationMs, formatResponsiveDateTimeParts,
  });
  vm.runInContext(taskViewSource.replace(/^import .*;\r?\n/gm, "").replace(/^export /gm, ""), context);
  const launcher = context.mountTaskLauncher(host, () => ({ threadId: "t1", canCreateSide: true, taskScopeSupported: true }), id => chosen.push(id));
  launcher.open();
  const section = host.children[0];
  assert.equal(section.className, "task-launcher");
  assert.equal(section.children.length, 1);
  const content = section.children[0];
  assert.equal(content.className, "task-launcher-content");
  assert.equal(content.children[0].tag, "h2");
  assert.equal(content.children[0].textContent, "打开");
  const grid = content.children[1];
  assert.equal(grid.className, "task-launcher-grid");
  assert.deepEqual(grid.children.map(card => card.label), ["查看变更", "浏览文件", "创建侧边会话", "任务记录", "终端"]);
  assert.equal(grid.children.at(-1).disabled, true);
  grid.children[0].action();
  assert.deepEqual(chosen, ["changes"]);
  launcher.dispose();
  assert.equal(host.children.length, 0);

  const css = await readFile(new URL("../assets/harness/style.css", import.meta.url), "utf8");
  assert.match(css, /\.task-launcher\{[^}]*--task-launcher-card-min-w:120px;[^}]*--task-launcher-card-max-w:168px;[^}]*--task-launcher-card-min-h:68px;[^}]*--task-launcher-card-max-h:108px;/);
  assert.match(css, /\.task-launcher\{[^}]*grid-template-rows:minmax\(20px,4fr\) auto minmax\(20px,6fr\);justify-items:center;/);
  assert.match(css, /\.task-launcher-content\{grid-row:2;width:100%;max-width:calc\(var\(--task-launcher-card-max-w\) \* 2 \+ var\(--task-launcher-gap\)\);min-width:0\}/);
  assert.match(css, /@container \(min-width:384px\)\{\.task-launcher-content\{max-width:calc\(var\(--task-launcher-card-max-w\) \* 3 \+ var\(--task-launcher-gap\) \* 2\)\}\.task-launcher-grid\{grid-template-columns:repeat\(3,minmax\(var\(--task-launcher-card-min-w\),var\(--task-launcher-card-max-w\)\)\)\}\s*\}/);
  assert.match(css, /\.task-launcher-action\{[^}]*max-width:var\(--task-launcher-card-max-w\);min-height:var\(--task-launcher-card-min-h\);max-height:var\(--task-launcher-card-max-h\);[^}]*align-items:flex-start;[^}]*text-align:left;/);
});

test("标签页去除 hover 底色高亮，并支持右键菜单关闭左侧、右侧和全部标签页", async () => {
  const css = await readFile(new URL("../assets/harness/style.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.workspace-reader-tab:hover\{[^}]*background:/, "标签页本身不再渲染 hover 底色高亮");
  assert.match(css, /:where\(button:not\(:disabled\):not\([^)]*\.workspace-reader-tab-select,\.workspace-reader-tab-close[^)]*\)\):hover\{background:var\(--hover\)\}/);
  assert.match(css, /\.workspace-reader-tab:hover>\.workspace-reader-tab-close\{visibility:visible\}/);

  const h = harness();
  // 在另一个会话中也放一个标签，确认批量关闭只影响当前会话
  h.state.threadId = "thread-other";
  h.api.openFile("other.md");
  h.state.threadId = "thread-a";
  h.api.updateContext();

  const closed = [];
  h.api.openFile("a.md");
  h.api.openFile("b.md");
  h.api.openFile("c.md");
  h.api.openFile("d.md");
  assert.deepEqual(h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent), ["a.md", "b.md", "c.md", "d.md"]);
  assert.equal(h.selected(), h.visibleTabs()[3], "默认选中最后一个打开的 d.md");

  // 1. 在首标签 a.md 右键：不切换当前选中标签，关闭左侧禁用、关闭右侧和全部可用，不覆盖 role=tab 的 aria-controls
  const tabA = h.visibleTabs()[0];
  const ariaControlsBefore = tabA.children[0].getAttribute("aria-controls");
  const ctxEvent = tabA.emit("contextmenu", { clientX: 120, clientY: 28 });
  assert.equal(ctxEvent.prevented, true);
  assert.equal(h.selected(), h.visibleTabs()[3], "右键未选中标签不得切换当前标签");
  assert.equal(tabA.children[0].getAttribute("aria-controls"), ariaControlsBefore);
  assert.ok(h.popup());
  assert.deepEqual({ ...h.popup().options.position }, { x: 120, y: 28 });
  assert.deepEqual(Array.from(h.popup().menuOptions, o => [o.value, o.label, o.disabled]), [
    ["closeLeft", "关闭左侧标签页", true],
    ["closeRight", "关闭右侧标签页", false],
    ["closeAll", "关闭全部标签页", false],
  ]);

  // Esc 关闭标签菜单时仅收起菜单并恢复焦点到标签按钮，不隐藏面板
  const escEvent = h.dock.emit("keydown", { key: "Escape" });
  assert.equal(escEvent.prevented, true);
  assert.equal(h.popup(), null);
  assert.equal(h.dock.hidden, false);
  assert.equal(h.document.activeElement, tabA.children[0]);

  // 2. 在 c.md（index 2）右键执行“关闭左侧标签页”，当前选中 d.md 保持不动
  h.visibleTabs()[2].emit("contextmenu", { clientX: 300, clientY: 28 });
  assert.deepEqual(Array.from(h.popup().menuOptions, o => o.disabled), [false, false, false]);
  const closeLeft = h.popup().menuOptions.find(o => o.value === "closeLeft");
  h.closePopup(true);
  closeLeft.action();
  assert.deepEqual(h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent), ["c.md", "d.md"]);
  assert.equal(h.selected().children[0].children.at(-1).textContent, "d.md", "关闭左侧未命中当前标签时保持原选中标签");
  assert.equal(h.renderers[1].disposed, true);
  assert.equal(h.renderers[2].disposed, true);

  // 3. 再追加 e.md，选中 e.md；在 c.md（index 0）右键执行“关闭右侧标签页”，选中态切回 c.md
  h.api.openFile("e.md");
  assert.equal(h.selected().children[0].children.at(-1).textContent, "e.md");
  h.visibleTabs()[0].emit("contextmenu", { clientX: 110, clientY: 28 });
  const closeRight = h.popup().menuOptions.find(o => o.value === "closeRight");
  h.closePopup(true);
  closeRight.action();
  assert.deepEqual(h.visibleTabs().map(tab => tab.children[0].children.at(-1).textContent), ["c.md"]);
  assert.equal(h.selected().children[0].children.at(-1).textContent, "c.md", "关闭右侧包含原选中标签时切回触发菜单的标签");

  // 4. 仅剩单标签 c.md 时，键盘 ContextMenu 打开菜单，左右关闭均禁用，关闭全部可用
  h.tablist.emit("keydown", { key: "ContextMenu", target: h.visibleTabs()[0].children[0] });
  assert.ok(h.popup());
  assert.equal(h.popup().options.position, null);
  assert.deepEqual(Array.from(h.popup().menuOptions, o => [o.value, o.disabled]), [
    ["closeLeft", true],
    ["closeRight", true],
    ["closeAll", false],
  ]);

  // 5. 切会话后自动收起原标签菜单，且迟到的旧菜单回调不得关闭当前会话标签
  const staleCloseAll = h.popup().menuOptions.find(o => o.value === "closeAll").action;
  h.state.threadId = "thread-other";
  h.api.updateContext();
  assert.equal(h.popup(), null, "切换会话必须关闭原标签右键菜单");
  staleCloseAll();
  assert.equal(h.visibleTabs().length, 1, "旧会话的菜单动作不能关闭新会话标签");
  assert.equal(h.visibleTabs()[0].children[0].children.at(-1).textContent, "other.md");

  // 6. 切回 thread-a 并追加 side-creation，执行“关闭全部标签页”释放全部标签、触发 onClose 并收起面板
  h.state.threadId = "thread-a";
  h.api.updateContext();
  h.api.openSideCreation({ requestId: "req-close-all", onClose: () => closed.push("req-close-all") });
  assert.equal(h.visibleTabs().length, 2);
  h.visibleTabs()[1].emit("contextmenu", { clientX: 220, clientY: 28 });
  assert.deepEqual(Array.from(h.popup().menuOptions, o => [o.value, o.disabled]), [
    ["closeLeft", false],
    ["closeRight", true],
    ["closeAll", false],
  ]);
  const closeAll = h.popup().menuOptions.find(o => o.value === "closeAll");
  h.closePopup(true);
  closeAll.action();
  assert.equal(h.visibleTabs().length, 0);
  assert.equal(h.dock.hidden, true, "关闭全部标签后收起面板并恢复聊天宽度");
  assert.equal(h.document.activeElement, h.trigger);
  assert.deepEqual(closed, ["req-close-all"]);

  // 确认另一个会话的标签未受影响
  h.state.threadId = "thread-other";
  h.api.updateContext();
  assert.equal(h.visibleTabs().length, 1);

  // 面板内文件行打开的右键菜单在按 Esc、切换标签或隐藏面板时也自动收起
  h.api.openFile("second.md");
  const fileRow = { isConnected: true, disabled: false, menuOptions: [{ value: "openPreviewWindow", label: "在独立窗口中打开", action() {} }],
    focus() { h.document.activeElement = this; } };
  h.dock.contains = target => target === fileRow;
  h.openPopup(fileRow, { position: { x: 240, y: 120 } });
  assert.equal(h.popup()?.trigger, fileRow);
  const fileEsc = h.dock.emit("keydown", { key: "Escape" });
  assert.equal(fileEsc.prevented, true);
  assert.equal(h.popup(), null, "在右侧面板内按 Esc 先关闭文件右键菜单，不隐藏整个面板");
  assert.equal(h.dock.hidden, false);
  assert.equal(h.document.activeElement, fileRow);
  h.openPopup(fileRow, { position: { x: 240, y: 120 } });
  h.visibleTabs()[0].children[0].emit("click");
  assert.equal(h.popup(), null, "切换标签页时自动关闭右侧面板内的文件右键菜单");
  h.openPopup(fileRow, { position: { x: 240, y: 120 } });
  h.toggle.emit("click");
  assert.equal(h.popup(), null, "隐藏右侧标签面板时自动关闭面板内的文件右键菜单");
  h.api.dispose();
});
