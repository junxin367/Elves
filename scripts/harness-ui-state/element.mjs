function tokens(value) {
  return String(value || "")
    .split(/\s+/)
    .filter(Boolean);
}

function classList(node) {
  const read = () => new Set(tokens(node.className));
  const write = set => {
    node.className = [...set].join(" ");
  };
  return {
    get tokens() {
      return read();
    },
    has: name => read().has(name),
    contains: name => read().has(name),
    add(...names) {
      write(new Set([...read(), ...names.flatMap(tokens)]));
    },
    remove(...names) {
      write([...read()].filter(name => !names.includes(name)));
    },
    toggle(name, force) {
      const on = force === undefined ? !this.contains(name) : Boolean(force);
      if (on) this.add(name);
      else this.remove(name);
      return on;
    },
  };
}

const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());

// 局部控件覆写媒体属性、监听器和几何信息时，保留 getter 而不在构造阶段读取。
export function testNode(tag, className, text, overrides) {
  const node = new TestElement(tag, className, text);
  return Object.defineProperties(node, Object.getOwnPropertyDescriptors(overrides));
}

export function compactionBannerElement(tag, className = "", text = "") {
  return {
    tag,
    className,
    text,
    children: [],
    append(...children) {
      this.children.push(...children);
    },
  };
}

// 共享测试节点只负责树、属性与简单选择器。焦点、事件、几何尺寸和观测钩子由场景提供。
export class TestElement {
  constructor(tag, className, text) {
    this.tag = String(tag || "div").toLowerCase();
    this.tagName = this.tag.toUpperCase();
    this.nodeType = this.tag === "#text" ? 3 : 1;
    this.className = String(className || "");
    this.classList = classList(this);
    this._text = String(text ?? "");
    this.children = [];
    this.childNodes = this.children;
    this.parent = this.parentElement = this.parentNode = null;
    this.dataset = {};
    this._attributes = new Map();
    this._eventsByType = new Map();
    this.isConnected = true;
    this.style = {
      setProperty(k, v) {
        this[k] = String(v);
      },
      removeProperty(k) {
        delete this[k];
      },
      getPropertyValue(k) {
        return this[k] || "";
      },
    };
  }

  get childElementCount() {
    return this.children.length;
  }
  get attributes() {
    return this._attributes;
  }
  set attributes(value) {
    this._attributes = value;
  }
  get listeners() {
    return this._eventsByType;
  }
  set listeners(value) {
    this._eventsByType = value;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes.at(-1) ?? null;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get lastElementChild() {
    return this.children.at(-1) ?? null;
  }
  get textContent() {
    return this._text + this.childNodes.map(c => c?.textContent ?? "").join("");
  }
  set textContent(value) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    this._text = String(value ?? "");
  }
  get text() {
    return this.textContent;
  }
  set text(value) {
    this.textContent = value;
  }
  get ownText() {
    return this._text;
  }

  setConnected(value) {
    this.isConnected = value;
    for (const node of this.children) node.setConnected?.(value);
  }

  // 移动现有节点时保留对象身份；分别维护 childNodes 的场景中，children 不包含文本节点。
  insertBefore(raw, ref) {
    return this.insertChild(raw, ref);
  }

  insertChild(raw, ref) {
    if (raw == null || raw === false || raw === ref) return raw;
    if (raw.nodeType === 11) {
      for (const item of [...raw.children]) this.insertChild(item, ref);
      return raw;
    }
    const node = typeof raw === "object" ? raw : { nodeType: 3, textContent: String(raw) };
    const parent = node.parentElement ?? node.parentNode;
    if (parent?.childNodes?.includes(node)) parent.removeChild(node);
    const index = this.childNodes.indexOf(ref);
    node.parentElement = node.parentNode = node.parent = this;
    this.childNodes.splice(index < 0 ? this.childNodes.length : index, 0, node);
    if (this.children !== this.childNodes) this.children = this.childNodes.filter(c => c.nodeType !== 3);
    node.setConnected?.(this.isConnected);
    return node;
  }

  append(...items) {
    for (const item of items) this.insertBefore(item, null);
  }
  appendChild(item) {
    return this.insertBefore(item, null);
  }
  prepend(...items) {
    for (const item of items.reverse()) this.insertBefore(item, this.firstChild);
  }
  before(...items) {
    for (const item of items) this.parentElement?.insertBefore(item, this);
  }
  after(...items) {
    const parent = this.parentElement;
    if (!parent) return;
    const next = parent.childNodes[parent.childNodes.indexOf(this) + 1];
    for (const item of items) parent.insertBefore(item, next);
  }
  replaceWith(...items) {
    // 原位替换和直接 insertBefore 是两种操作，预览页只对后者检查调用方提供的参考节点。
    const parent = this.parentElement;
    if (!parent || items.includes(this)) return;
    for (const item of items) parent.insertChild(item, this);
    this.remove();
  }
  removeChild(node) {
    const index = this.childNodes.indexOf(node);
    if (index < 0) return node;
    this.childNodes.splice(index, 1);
    if (this.children !== this.childNodes) this.children = this.children.filter(c => c !== node);
    node.parent = node.parentNode = node.parentElement = null;
    node.setConnected?.(false);
    if ("detachCount" in node) node.detachCount++;
    return node;
  }
  remove() {
    this.parentElement?.removeChild(this);
    this.setConnected(false);
  }
  replaceChildren(...items) {
    if ("replaceCount" in this) this.replaceCount++;
    this.textContent = "";
    this.append(...items);
  }
  contains(target) {
    return target === this || this.children.some(c => c === target || c.contains?.(target));
  }

  setAttribute(name, value) {
    const str = String(value);
    this.attributes.set(name, str);
    if (name === "class") this.className = str;
    if (name === "id" || name === "title") this[name] = str;
    if (name.startsWith("data-")) this.dataset[dataKey(name)] = str;
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name) {
    return this.attributes.has(name);
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name.startsWith("data-")) delete this.dataset[dataKey(name)];
  }

  matchesSimple(selector) {
    if (selector.includes(":not(:disabled)") && this.disabled) return false;
    const raw = selector.replace(":not(:disabled)", "");
    const attr = /\[([^\]=]+)(?:=["']?([^\]"']*)["']?)?\]/g;
    for (const [, name, expected] of raw.matchAll(attr)) {
      const value = name.startsWith("data-") ? this.dataset[dataKey(name)] : this.getAttribute(name);
      if (value == null || (expected != null && String(value) !== expected)) return false;
    }
    const base = raw.replace(attr, "");
    for (const [, kind, name] of base.matchAll(/([.#])([\w-]+)/g)) {
      if (kind === "#" ? this.id !== name : !this.classList.contains(name)) return false;
    }
    const tag = base.replace(/[.#][\w-]+/g, "");
    return !tag || tag === "*" || tag.toLowerCase() === this.tag;
  }
  matches(selector) {
    return String(selector)
      .split(",")
      .some(part => {
        const parts = tokens(part.replace(/\s*>\s*/g, " > "));
        let node = this;
        if (!parts.length || !node.matchesSimple(parts.pop())) return false;
        while (parts.length) {
          const direct = parts.at(-1) === ">";
          if (direct) parts.pop();
          const ancestor = parts.pop();
          node = node.parentElement;
          while (node && !node.matchesSimple?.(ancestor)) {
            if (direct) return false;
            node = node.parentElement;
          }
          if (!node) return false;
        }
        return true;
      });
  }
  closest(selector) {
    return this.matches(selector) ? this : (this.parentElement?.closest?.(selector) ?? null);
  }
  querySelectorAll(selector) {
    if (/^:scope\s*>/.test(selector)) {
      const direct = selector.replace(/^:scope\s*>\s*/, "");
      return this.children.filter(child => child.matches?.(direct));
    }
    const nodes = [];
    for (const child of this.children) {
      if (child.nodeType === 3) continue;
      if (child.matches?.(selector)) nodes.push(child);
      if (child.querySelectorAll) nodes.push(...child.querySelectorAll(selector));
    }
    return nodes;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
}

// 队列和发送恢复用普通对象保存输入属性。焦点、点击和替换文字的行为由各自场景决定。
export class ComposerInputElement extends TestElement {
  constructor(tag = "div", className = "", text = "") {
    super(tag, className, text);
    Object.assign(this, {
      attributes: {},
      hidden: false,
      disabled: false,
      inert: false,
      value: "",
      title: "",
      placeholder: "",
      id: "",
      type: "",
      open: false,
      returnValue: "",
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      offsetWidth: 240,
      clientWidth: 240,
      selectionStart: 0,
      selectionEnd: 0,
    });
  }
  get ownerDocument() {
    return globalThis.document;
  }
  setAttribute(key, value) {
    this.attributes[key] = String(value);
    if (key === "id") this.id = String(value);
  }
  getAttribute(key) {
    return this.hasAttribute(key) ? this.attributes[key] : null;
  }
  hasAttribute(key) {
    return Object.hasOwn(this.attributes, key);
  }
  removeAttribute(key) {
    delete this.attributes[key];
  }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event?.type) || []) fn(event);
    return true;
  }
  blur() {}
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 120, bottom: 32, width: 120, height: 32 };
  }
}

// 这些场景保留重复注册，移除时清掉同一回调的全部记录。事件参数和触发时机由调用方决定。
export function orderedListeners(listeners) {
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (list) {
        listeners.set(
          type,
          list.filter(item => item !== fn),
        );
      }
    },
  };
}

// 触发过程中添加或移除监听器不影响本次分发。仅接收字符串事件的场景需要自行转换参数。
export function eventHandlers(listeners = new Map(), normalize = event => event) {
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const evt = normalize(event);
      for (const fn of [...(listeners.get(evt?.type) || [])]) fn(evt);
      return true;
    },
  };
}

export function createTestDocument(NodeClass, extraNodes, events) {
  const doc = {
    hidden: false,
    visibilityState: "visible",
    extraById: new Map(),
    createElement: tag => new NodeClass(tag, "", "", doc),
    createTextNode: text => new NodeClass("#text", "", text, doc),
    createDocumentFragment: () => new NodeClass("#fragment", "", "", doc),
    getElementById(id) {
      if (doc.extraById.has(id)) return doc.extraById.get(id);
      for (const root of [doc.body, doc.head]) {
        const match = [root, ...root.querySelectorAll("*")].find(node => node?.id === id);
        if (match) return match;
      }
      return null;
    },
    querySelector(sel) {
      if (typeof sel === "string" && sel.startsWith("#") && !/[\s.[:>]/.test(sel)) {
        const hit = doc.getElementById(sel.slice(1));
        if (hit) return hit;
      }
      return doc.body.querySelector(sel) || doc.head.querySelector(sel) || null;
    },
    querySelectorAll(sel) {
      return [...doc.body.querySelectorAll(sel), ...doc.head.querySelectorAll(sel)];
    },
    ...events,
  };
  doc.documentElement = doc.createElement("html");
  doc.head = doc.createElement("head");
  doc.body = doc.createElement("body");
  doc.activeElement = doc.body;
  for (const [id, node] of Object.entries(extraNodes)) {
    const key = id.startsWith("#") ? id.slice(1) : id;
    if (node && typeof node === "object") {
      node.id ||= key;
      node.ownerDocument ??= doc;
    }
    doc.extraById.set(key, node);
  }
  return doc;
}
