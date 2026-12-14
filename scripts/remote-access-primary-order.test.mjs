import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";
import { TestElement } from "./harness-ui-state/element.mjs";
import { mockModules } from "./harness-ui-state/modules.mjs";

function createFakeDom() {
  class DomNode extends TestElement {
    constructor(tag, className = "", text = "") {
      super(tag, className, text);
      this.childNodes = [];
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = "";
      this.id = "";
      this.type = "";
      this.tabIndex = 0;
      this.isConnected = false;
    }

    dispatchEvent(event) {
      for (const fn of this.listeners.get(event.type) || []) fn(event);
    }

    focus() {
      doc.activeElement = this;
    }

    click() {
      if (this.disabled) return;
      this.onclick?.({ preventDefault() {} });
      for (const fn of this.listeners.get("click") || []) fn({ preventDefault() {} });
    }
  }

  const el = (tag, className = "", text = "") => new DomNode(tag, className, text);
  const btn = (text, label, action, className = "") => {
    const node = el("button", className, text);
    node.setAttribute("aria-label", label);
    node.title = label;
    node.onclick = action;
    return node;
  };
  const body = el("body");
  body.setConnected(true);
  const doc = {
    body,
    activeElement: null,
    createElement: tag => el(tag),
    createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
  };
  return { doc, el, btn };
}

function makeRemoteStatus(overrides = {}) {
  return {
    status: "ok",
    running: true,
    enabled: true,
    serviceConnected: true,
    settings: { enabled: true, bindHost: "127.0.0.1", port: 45222, deviceSessionHours: 0, ngrokEnabled: false, zrokSetupValue: "" },
    zrok: { installed: true, bound: true, fixedName: "demo", running: true, state: "ready", publicUrl: "https://demo.zrok.io" },
    devices: [],
    ...overrides,
  };
}

const primaryControlsTsx = await readFile(new URL("../apps/elves-management/src/components/PrimaryRouteControls.tsx", import.meta.url), "utf8");

async function mountWithStatus(statusResponder) {
  const { doc, el, btn } = createFakeDom();
  // 通过原生 ESM Loader 真实加载 remote-access.js 及其依赖的 button/input/switch 模块，仅 Mock 边界服务与 DOM 工具
  const loader = createHarnessModuleLoader({
    mocks: mockModules(["dialog", "clipboard", "notice"], {
      dom: { element: el, button: btn },
      icons: { icon: name => el("span", "ui-icon", name) },
      format: { formatDateTime: () => "2026-12-08", formatTimeOnly: () => "12:00" },
      api: {
        api: path => {
          if (path.endsWith("/credentials")) {
            return Promise.resolve({ status: "ok", accessKeyConfigured: true, key: "12345678" });
          }
          if (path.endsWith("/status")) {
            return statusResponder();
          }
          return Promise.resolve({ status: "ok" });
        },
      },
    }),
    globals: {
      document: doc,
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        setInterval: () => 1,
        clearInterval() {},
        addEventListener() {},
        removeEventListener() {},
      },
      setInterval: () => 1,
      clearInterval() {},
    },
  });
  try {
    const { mountRemoteAccessPage } = await loader.importModule("features/remote-access.js");
    const root = el("div");
    doc.body.append(root);
    const disposePage = mountRemoteAccessPage(root);
    return {
      doc,
      root,
      dispose() {
        try {
          disposePage();
        } finally {
          loader.dispose();
        }
      },
    };
  } catch (error) {
    loader.dispose();
    throw error;
  }
}

test("远程会话公网入口按 frp / zrok 顺序渲染，且键盘 Home/End 与面板 DOM 顺序一致", async () => {
  let resolveStatus;
  const { doc, root, dispose } = await mountWithStatus(
    () =>
      new Promise(resolve => {
        resolveStatus = resolve;
      }),
  );
  try {
    // 1) 状态尚未到达前：面包屑按 frp / zrok 排列，且首个标签 frp 默认选中
    const crumbs = root.querySelectorAll(".remote-primary-crumb");
    assert.equal(crumbs.length, 2);
    assert.equal(crumbs[0].querySelector(".remote-primary-tab")?.id, "remote-primary-frp");
    assert.equal(crumbs[0].textContent, "frp⚡️推荐", "frp 应在最前面且前无斜杠分隔符");
    assert.equal(crumbs[1].querySelector(".remote-primary-tab")?.id, "remote-primary-zrok");
    assert.equal(crumbs[1].textContent, "/zrok免费", "zrok 应在 frp 之后并以 / 分隔");

    const panels = root.querySelectorAll(".remote-primary-panel");
    assert.deepEqual(
      panels.map(p => p.id),
      ["remote-primary-panel-frp", "remote-primary-panel-zrok"],
      "面板 DOM 顺序必须与 frp / zrok 面包屑一致",
    );

    const frpTab = root.querySelector("#remote-primary-frp");
    const zrokTab = root.querySelector("#remote-primary-zrok");
    const frpPanel = root.querySelector("#remote-primary-panel-frp");
    const zrokPanel = root.querySelector("#remote-primary-panel-zrok");
    assert.equal(frpTab.getAttribute("aria-selected"), "true");
    assert.equal(zrokTab.getAttribute("aria-selected"), "false");
    assert.equal(frpPanel.hidden, false);
    assert.equal(zrokPanel.hidden, true);

    // 等待 credentials 请求完成后进入 /status 请求
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof resolveStatus, "function", "应已发出 /status 请求");

    // 2) 后端返回当前运行主链路为 frp 时保持 frp 选中
    resolveStatus(
      makeRemoteStatus({
        zrok: { installed: true, bound: false, running: false, state: "stopped" },
        primary: {
          provider: "frp",
          switching: false,
          frp: {
            state: "ready",
            config: { serverAddr: "example.com", serverPort: 7000, remotePort: 45222, publicOrigin: "https://example.com" },
          },
        },
      }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(frpTab.getAttribute("aria-selected"), "true");
    assert.equal(frpPanel.hidden, false);

    // 3) 键盘导航：ArrowRight -> zrok，Home -> frp，End -> zrok，ArrowLeft -> frp
    const sendKey = (target, key) => {
      let prevented = false;
      target.dispatchEvent({
        type: "keydown",
        key,
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
    };

    sendKey(frpTab, "ArrowRight");
    assert.equal(zrokTab.getAttribute("aria-selected"), "true");
    assert.equal(doc.activeElement, zrokTab);
    assert.equal(zrokPanel.hidden, false);

    sendKey(zrokTab, "Home");
    assert.equal(frpTab.getAttribute("aria-selected"), "true", "Home 应回到首个标签 frp");
    assert.equal(doc.activeElement, frpTab);
    assert.equal(frpPanel.hidden, false);

    sendKey(frpTab, "End");
    assert.equal(zrokTab.getAttribute("aria-selected"), "true", "End 应跳到末个标签 zrok");
    assert.equal(doc.activeElement, zrokTab);
    assert.equal(zrokPanel.hidden, false);

    sendKey(zrokTab, "ArrowLeft");
    assert.equal(frpTab.getAttribute("aria-selected"), "true");
    assert.equal(doc.activeElement, frpTab);
  } finally {
    dispose();
  }
});

test("远程会话状态同步：运行中主链路为 zrok 或旧后台无 primary 时仍正确对齐 zrok，不改变后端主链路", async () => {
  const cases = [
    {
      label: "运行中主链路为 zrok",
      status: makeRemoteStatus({ primary: { provider: "zrok", switching: false, frp: { state: "stopped" } } }),
      assertFrpHidden: true,
    },
    {
      label: "旧后台缺失 primary 字段时回退展示 zrok",
      status: makeRemoteStatus(),
      assertFrpHidden: false,
    },
  ];
  for (const scenario of cases) {
    const { root, dispose } = await mountWithStatus(() => Promise.resolve(scenario.status));
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(root.querySelector("#remote-primary-zrok").getAttribute("aria-selected"), "true", scenario.label);
      assert.equal(root.querySelector("#remote-primary-panel-zrok").hidden, false, scenario.label);
      if (scenario.assertFrpHidden) {
        assert.equal(root.querySelector("#remote-primary-panel-frp").hidden, true, scenario.label);
      }
    } finally {
      dispose();
    }
  }
});

test("管理端组件 PrimaryRouteControls.tsx 同步保持 frp / zrok 顺序", () => {
  const frpTabIndex = primaryControlsTsx.indexOf('id: "remote-primary-frp"');
  const zrokTabIndex = primaryControlsTsx.indexOf('id: "remote-primary-zrok"');
  assert.ok(frpTabIndex > 0 && zrokTabIndex > 0 && frpTabIndex < zrokTabIndex, "PrimaryRouteTabs 应先渲染 frp 再渲染 zrok");

  const frpPanelIndex = primaryControlsTsx.indexOf('id="remote-primary-panel-frp"');
  const zrokPanelIndex = primaryControlsTsx.indexOf('id="remote-primary-panel-zrok"');
  assert.ok(frpPanelIndex > 0 && zrokPanelIndex > 0 && frpPanelIndex < zrokPanelIndex, "PrimaryRouteControls 面板顺序应先 frp 后 zrok");
});

test("remote-access.js：patchFrpConfigWithAutoOrigin 在非自定义公网来源时自动清空 publicOrigin 并保留自定义来源", async () => {
  const { doc } = createFakeDom();
  const noop = () => {};
  const loader = createHarnessModuleLoader({
    mocks: {},
    globals: {
      document: {
        ...doc,
        documentElement: doc.createElement("html"),
        hidden: false,
        addEventListener: noop,
        removeEventListener: noop,
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
      },
      window: {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: noop,
        matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
        getComputedStyle: () => ({ getPropertyValue: () => "" }),
        location: { origin: "http://127.0.0.1:45223", pathname: "/", search: "", hash: "" },
      },
    },
  });
  try {
    const { patchFrpConfigWithAutoOrigin } = await loader.importModule("features/remote-access.js");
    const base = {
      serverAddr: "old.example.com",
      serverPort: 7000,
      remotePort: 45222,
      publicOrigin: "https://custom.example.com",
    };
    const autoServer = patchFrpConfigWithAutoOrigin(base, { serverAddr: "new.example.com" }, false);
    assert.deepEqual(autoServer, {
      serverAddr: "new.example.com",
      serverPort: 7000,
      remotePort: 45222,
      publicOrigin: "",
    });
    const autoPort = patchFrpConfigWithAutoOrigin(base, { remotePort: 46000 }, false);
    assert.deepEqual(autoPort, {
      serverAddr: "old.example.com",
      serverPort: 7000,
      remotePort: 46000,
      publicOrigin: "",
    });
    const keepCustom = patchFrpConfigWithAutoOrigin(base, { serverAddr: "new.example.com" }, true);
    assert.deepEqual(keepCustom, {
      serverAddr: "new.example.com",
      serverPort: 7000,
      remotePort: 45222,
      publicOrigin: "https://custom.example.com",
    });
    assert.equal(base.serverAddr, "old.example.com", "不得原地修改传入配置对象");
    assert.equal(base.publicOrigin, "https://custom.example.com");
  } finally {
    loader.dispose();
  }
});
