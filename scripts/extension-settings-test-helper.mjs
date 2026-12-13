import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";

export const LOCAL_3 = [
  { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true },
  { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true },
  { id: "antigravity:local", backend: "antigravity", name: "Antigravity", distribution: "", isWsl: false, available: true },
];

export const MULTI_5 = [
  ...LOCAL_3,
  { id: "claude:wsl:u", backend: "claude", name: "Claude", distribution: "Ubuntu", isWsl: true, available: true },
  { id: "antigravity:wsl:d", backend: "antigravity", name: "Antigravity", distribution: "Debian", isWsl: true, available: false },
];

export function createModalTestDom() {
  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.children = [];
      this.parentElement = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.dataset = {};
      this.style = { setProperty() {}, removeProperty() {} };
      this._className = "";
      this.textContent = "";
      this.innerHTML = "";
      this.value = "";
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.returnValue = "";
      this.classList = {
        add: (...tokens) => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          for (const token of tokens) if (token) set.add(token);
          this._className = [...set].join(" ");
        },
        remove: (...tokens) => {
          const drop = new Set(tokens);
          this._className = this._className
            .split(/\s+/)
            .filter(t => t && !drop.has(t))
            .join(" ");
        },
        contains: token => this._className.split(/\s+/).includes(token),
        toggle: (token, force) => {
          const has = this.classList.contains(token);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(token);
          else this.classList.remove(token);
          return next;
        },
      };
    }
    get className() {
      return this._className;
    }
    set className(v) {
      this._className = String(v ?? "");
    }
    get childElementCount() {
      return this.children.length;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === body) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        if (node.parentElement) node.remove();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentElement) return;
      const list = this.parentElement.children;
      const idx = list.indexOf(this);
      if (idx >= 0) list.splice(idx, 1);
      this.parentElement = null;
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatch(type, extra = {}) {
      const event = { target: this, preventDefault() {}, ...extra };
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    }
    focus() {
      doc.activeElement = this;
    }
    scrollIntoView() {}
    closest(selector) {
      let cur = this;
      while (cur) {
        if (matches(cur, selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const child of node.children) {
          if (matches(child, selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    showModal() {
      this.open = true;
    }
    close(val = "") {
      this.returnValue = val;
      this.open = false;
      this.dispatch("close");
    }
  }
  function collectText(node) {
    if (!node) return "";
    let out = node.textContent || "";
    for (const child of node.children || []) out += collectText(child);
    return out;
  }

  function matches(node, selector) {
    return selector.split(",").some(raw => {
      const s = raw.trim();
      if (!s) return false;
      if (s === "dialog[open]") return node.tagName === "DIALOG" && node.open;
      if (s === "[aria-invalid='true']") return node.getAttribute("aria-invalid") === "true";
      const attrMatch = s.match(/^([A-Za-z0-9_.-]*)\[([A-Za-z0-9_-]+)(?:=["']?([^"'\]]+)["']?)?\]$/);
      if (attrMatch) {
        const [, prefix, attrName, attrVal] = attrMatch;
        if (prefix) {
          if (prefix.startsWith(".")) {
            if (
              !prefix
                .slice(1)
                .split(".")
                .every(cls => node.classList.contains(cls))
            )
              return false;
          } else if (node.tagName.toLowerCase() !== prefix.toLowerCase()) {
            return false;
          }
        }
        const actual = attrName.startsWith("data-")
          ? (node.getAttribute(attrName) ?? node.dataset?.[attrName.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())])
          : node.getAttribute(attrName);
        return attrVal === undefined ? actual != null : String(actual) === attrVal;
      }
      if (s.startsWith("."))
        return s
          .slice(1)
          .split(".")
          .every(cls => node.classList.contains(cls));
      return node.tagName.toLowerCase() === s.toLowerCase();
    });
  }
  const body = new MiniElement("body");
  const doc = {
    body,
    documentElement: new MiniElement("html"),
    activeElement: body,
    createElement: tag => new MiniElement(tag),
    querySelector: sel => body.querySelector(sel),
    querySelectorAll: sel => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = doc;
  globalThis.window = win;
  const restore = () => {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  };
  restore.doc = doc;
  restore.win = win;
  restore.collectText = collectText;
  return restore;
}

export async function mountRealSettingsPageHarness({
  modulePath = "features/settings/skills-settings.js",
  exportName = "mountSkillsSettings",
  sessionConfig = {},
  apiHandler,
  sharedSubscribers = [],
  popupTriggers = [],
  stateBlockCalls = [],
} = {}) {
  const restore = createModalTestDom();
  const notices = [];
  const realDialog = await import("../assets/harness/ui/dialog.js");
  const realStateBlock = await import("../assets/harness/ui/state-block.js");
  const loader = createHarnessModuleLoader({
    globals: {
      document: restore.doc,
      window: restore.win,
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
      cancelAnimationFrame() {},
    },
    mocks: {
      "ui/tooltip.js": { installRichHoverTooltip: () => ({ close() {}, dispose() {} }) },
      "ui/notice.js": { notice: (msg, err = false) => notices.push({ msg, err }) },
      "ui/popup.js": {
        activePopup: null,
        closePopup() {},
        togglePopup(trigger) {
          popupTriggers.push(trigger);
        },
      },
      "ui/dialog.js": { ...realDialog, confirmAction: async () => true },
      "ui/state-block.js": {
        ...realStateBlock,
        createStateBlock: opts => {
          stateBlockCalls.push(opts);
          return realStateBlock.createStateBlock(opts);
        },
      },
      "core/state.js": {
        getConnected: () => true,
        session: {
          transport: "desktop",
          readOnly: false,
          device: { id: "dev-local", createdAtMs: 1 },
          capabilities: { unifiedMcp: true, desktopMcpManagement: true, unifiedSkills: true, desktopSkillsManagement: true },
          ...sessionConfig,
        },
      },
      "features/api.js": { api: (...args) => apiHandler(...args) },
      "features/session/capabilities.js": { privateInputScope: s => s?.device?.id || "dev-local" },
      "features/settings/shared-state.js": {
        subscribeSharedSettings: fn => {
          sharedSubscribers.push(fn);
          return () => {
            const idx = sharedSubscribers.indexOf(fn);
            if (idx >= 0) sharedSubscribers.splice(idx, 1);
          };
        },
      },
    },
  });
  const host = restore.doc.createElement("div");
  restore.doc.body.append(host);
  const mod = await loader.importModule(modulePath);
  const handle = mod[exportName](host);
  return {
    host,
    handle,
    notices,
    collectText: restore.collectText,
    dispose() {
      handle.dispose();
      loader.dispose();
      restore();
    },
  };
}
