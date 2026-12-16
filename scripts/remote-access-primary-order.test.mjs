import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createSharedWorkspaceIslandBrowser } from "./workspace-ts-test-loader.mjs";

let browser = null;

before(async () => {
  browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-remote-primary-order-" });
});

after(async () => {
  await browser?.close();
});

function makeStatusJson(overrides = {}) {
  return JSON.stringify({
    status: "ok",
    running: true,
    enabled: true,
    serviceConnected: true,
    settings: {
      enabled: true,
      bindHost: "127.0.0.1",
      port: 45222,
      deviceSessionHours: 0,
      ngrokEnabled: false,
      zrokSetupValue: "",
    },
    zrok: { installed: true, bound: true, fixedName: "demo", running: true, state: "ready", publicUrl: "https://demo.zrok.io" },
    devices: [],
    ...overrides,
  });
}

async function mountRemotePageWithStatus(statusPayload) {
  await browser.reset();
  const payloadJson = makeStatusJson(statusPayload);
  await browser.cdp.eval(`(async () => {
    const statusData = ${payloadJson};
    window.__applyCalls = [];
    const adapter = {
      isDesktopClient: () => true,
      getCredentials: async () => ({ status: "ok", accessKeyConfigured: true, key: "12345678" }),
      getStatus: async () => structuredClone(statusData),
      saveSettings: async () => structuredClone(statusData),
      generateKey: async () => ({ status: "ok", key: "87654321" }),
      setKey: async key => ({ status: "ok", key, accessKeyConfigured: true }),
      revokeDevice: async () => ({ status: "ok" }),
      downloadZrok: async () => structuredClone(statusData),
      registerZrok: async () => ({ status: "ok" }),
      startZrok: async () => structuredClone(statusData),
      testZrok: async () => ({ status: "ok" }),
      saveFrp: async () => ({ status: "ok" }),
      testPrimaryRoute: async () => ({ status: "ok" }),
      applyPrimaryRoute: async provider => { window.__applyCalls.push(provider); return { status: "ok" }; },
      openFrpDirectory: async () => ({ status: "ok" }),
      saveNgrok: async () => ({ status: "ok" }),
    };
    await window.__ISLAND__.mount("remote-access-page", { adapter, isDesktopClient: true, disablePolling: true }, "remote-access-workspace");
  })()`);
  await browser.waitFor(`Boolean(document.querySelector('[role="tablist"][aria-label="主链路配置"]'))`);
}

test("远程会话公网入口按 FRP / zrok 顺序渲染，且键盘 ArrowRight/Home/End/ArrowLeft 与面板同步", async () => {
  await mountRemotePageWithStatus({
    zrok: { installed: true, bound: false, running: false, state: "stopped" },
    primary: {
      provider: "frp",
      switching: false,
      frp: {
        state: "ready",
        config: { serverAddr: "example.com", serverPort: 7000, remotePort: 45222, publicOrigin: "https://example.com" },
      },
    },
  });

  const initial = await browser.cdp.eval(`(() => {
    const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="主链路配置"] [role="tab"]')];
    return {
      count: tabs.length,
      labels: tabs.map(t => (t.textContent || "").replace(/\\s+/g, "")),
      selected: tabs.map(t => t.getAttribute("aria-selected")),
      hasFrpPanel: Boolean(document.getElementById("remote-primary-panel-frp")),
      hasZrokPanel: Boolean(document.getElementById("remote-primary-panel-zrok")),
    };
  })()`);
  assert.equal(initial.count, 2);
  assert.equal(initial.labels[0], "frp⚡️推荐", "frp 应在最前面且带基线「⚡️推荐」标签");
  assert.equal(initial.labels[1], "zrok免费", "zrok 应在 frp 之后且带免费标签");
  assert.deepEqual(initial.selected, ["true", "false"]);
  assert.equal(initial.hasFrpPanel, true);
  assert.equal(initial.hasZrokPanel, false);

  // 基线三段结构与超范围清理核验：无线上不存在的只读模式 / 允许远程审批 / 撤销全部其他设备
  const structureCheck = await browser.cdp.eval(`(() => {
    const text = document.body.textContent || "";
    return {
      hasSection1: text.includes("远程会话网页"),
      hasSection2: text.includes("公网入口"),
      hasSection3: text.includes("访问密钥与设备授权"),
      hasReadOnly: text.includes("只读模式"),
      hasAllowApprovals: text.includes("允许远程审批"),
      hasRevokeAll: text.includes("撤销全部其他设备"),
    };
  })()`);
  assert.equal(structureCheck.hasSection1, true, "分区 1 标题应为「远程会话网页」");
  assert.equal(structureCheck.hasSection2, true, "分区 2 标题应为「公网入口」");
  assert.equal(structureCheck.hasSection3, true, "分区 3 标题应为「访问密钥与设备授权」");
  assert.equal(structureCheck.hasReadOnly, false, "远程会话页不得渲染超范围的「只读模式」开关");
  assert.equal(structureCheck.hasAllowApprovals, false, "远程会话页不得渲染超范围的「允许远程审批」开关");
  assert.equal(structureCheck.hasRevokeAll, false, "远程会话页不得渲染超范围的「撤销全部其他设备」按钮");

  const sendTabKey = async (tabIndex, key) => {
    await browser.cdp.eval(`(() => {
      const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="主链路配置"] [role="tab"]')];
      const target = tabs[${tabIndex}];
      target.focus();
      target.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
    })()`);
    return browser.cdp.eval(`(() => {
      const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="主链路配置"] [role="tab"]')];
      return {
        selected: tabs.map(t => t.getAttribute("aria-selected")),
        focusedIndex: tabs.indexOf(document.activeElement),
        hasFrpPanel: Boolean(document.getElementById("remote-primary-panel-frp")),
        hasZrokPanel: Boolean(document.getElementById("remote-primary-panel-zrok")),
      };
    })()`);
  };

  const afterRight = await sendTabKey(0, "ArrowRight");
  assert.deepEqual(afterRight.selected, ["false", "true"]);
  assert.equal(afterRight.focusedIndex, 1);
  assert.equal(afterRight.hasZrokPanel, true);

  // 切到 zrok 标签时应内嵌展示「ngrok 第二线路」且关闭态不展示 token 输入框
  const ngrokNested = await browser.cdp.eval(`(() => {
    const text = document.body.textContent || "";
    const toggle = document.querySelector('[aria-label="启用 ngrok 第二线路"]');
    const tokenInput = document.getElementById("remote-ngrok-token");
    return {
      hasNgrokHeading: text.includes("ngrok 第二线路"),
      hasToggle: Boolean(toggle),
      hasTokenInputWhenDisabled: Boolean(tokenInput),
    };
  })()`);
  assert.equal(ngrokNested.hasNgrokHeading, true, "zrok 标签下应内嵌渲染 ngrok 第二线路");
  assert.equal(ngrokNested.hasToggle, true, "应包含 ngrok 第二线路开关");
  assert.equal(ngrokNested.hasTokenInputWhenDisabled, false, "ngrok 关闭态不得展开 authtoken 输入框");

  const afterHome = await sendTabKey(1, "Home");
  assert.deepEqual(afterHome.selected, ["true", "false"], "Home 应回到首个标签 FRP");
  assert.equal(afterHome.focusedIndex, 0);
  assert.equal(afterHome.hasFrpPanel, true);

  const afterEnd = await sendTabKey(0, "End");
  assert.deepEqual(afterEnd.selected, ["false", "true"], "End 应跳到末个标签 zrok");
  assert.equal(afterEnd.focusedIndex, 1);
  assert.equal(afterEnd.hasZrokPanel, true);

  const afterLeft = await sendTabKey(1, "ArrowLeft");
  assert.deepEqual(afterLeft.selected, ["true", "false"]);
  assert.equal(afterLeft.focusedIndex, 0);
  assert.equal(afterLeft.hasFrpPanel, true);
  assert.deepEqual(await browser.cdp.eval("window.__applyCalls"), [], "仅切换查看表单不得修改运行中主链路");
});

test("远程会话状态同步：运行中主链路为 zrok 或旧后台无 primary 时正确对齐 zrok", async () => {
  for (const scenario of [
    { label: "运行中主链路为 zrok", status: { primary: { provider: "zrok", switching: false, frp: { state: "stopped" } } } },
    { label: "旧后台缺失 primary 字段时回退展示 zrok", status: {} },
  ]) {
    await mountRemotePageWithStatus(scenario.status);
    const state = await browser.cdp.eval(`(() => {
      const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="主链路配置"] [role="tab"]')];
      return {
        zrokSelected: tabs[1]?.getAttribute("aria-selected"),
        hasZrokPanel: Boolean(document.getElementById("remote-primary-panel-zrok")),
        hasFrpPanel: Boolean(document.getElementById("remote-primary-panel-frp")),
      };
    })()`);
    assert.equal(state.zrokSelected, "true", scenario.label);
    assert.equal(state.hasZrokPanel, true, scenario.label);
    assert.equal(state.hasFrpPanel, false, scenario.label);
  }
});

test("远程会话交互修复：FRP 固定公网地址可清空重写、自定义背景图真透明且 Toast 单实例不重影", async () => {
  await mountRemotePageWithStatus({
    primary: {
      provider: "frp",
      switching: false,
      frp: {
        state: "ready",
        config: { serverAddr: "frp.example.com", serverPort: 7000, remotePort: 8443, publicOrigin: "" },
      },
    },
  });

  // 1) FRP 固定公网地址：聚焦全选清空后必须保持空字符串允许重新输入，失焦留空后自动推导预览
  const originResult = await browser.cdp.eval(`(async () => {
    const input = document.getElementById("remote-frp-url");
    const beforeFocus = input.value;
    input.focus();
    window.__ISLAND__.setReactInputValue(input, "");
    await new Promise(r => setTimeout(r, 20));
    const whileCleared = input.value;
    window.__ISLAND__.setReactInputValue(input, "https://custom.example.com");
    await new Promise(r => setTimeout(r, 20));
    const whileTyping = input.value;
    window.__ISLAND__.setReactInputValue(input, "");
    input.blur();
    await new Promise(r => setTimeout(r, 20));
    const afterBlur = input.value;
    return { beforeFocus, whileCleared, whileTyping, afterBlur };
  })()`);
  assert.equal(originResult.beforeFocus, "http://frp.example.com:8443");
  assert.equal(originResult.whileCleared, "", "聚焦清空 FRP 固定公网地址时不得立即回填自动推导地址打断输入");
  assert.equal(originResult.whileTyping, "https://custom.example.com");
  assert.equal(originResult.afterBlur, "http://frp.example.com:8443", "失焦留空后应自动预览推导地址");

  // 2) 背景图片开启时画布透明透出底图，卡片使用半透明背景色，且外层宿主不产生双层滚动
  const bgStyle = await browser.cdp.eval(`(() => {
    document.documentElement.dataset.hasBackground = "true";
    const host = document.getElementById("island-host");
    const page = document.querySelector('[data-testid="remote-access-page"]');
    const card = document.querySelector('[data-workspace-surface="card"]');
    return {
      hostOverflow: getComputedStyle(host).overflow,
      hostPaddingTop: getComputedStyle(host).paddingTop,
      pageBg: getComputedStyle(page).backgroundColor,
      cardBg: getComputedStyle(card).backgroundColor,
    };
  })()`);
  assert.equal(bgStyle.hostOverflow, "hidden", "外层宿主壳应 overflow:hidden 防止双层滚动条");
  assert.equal(bgStyle.hostPaddingTop, "0px", "外层宿主壳应 padding:0 防止双倍内边距");
  assert.equal(bgStyle.pageBg, "rgba(0, 0, 0, 0)", "开启背景图时远程会话画布必须透明");
  assert.notEqual(bgStyle.cardBg, "rgba(0, 0, 0, 0)", "开启背景图时卡片仍须保留半透明底色保证可读性");

  // 3) 单实例常驻 ToastViewport：触发 Toast 后卸载页面，唯一容器与活跃 Toast 继续平稳保留不重影、不闪灭
  const toastResult = await browser.cdp.eval(`(async () => {
    const genBtn = document.querySelector('button[aria-label="生成随机访问密钥"]');
    genBtn.click();
    await new Promise(r => setTimeout(r, 40));
    const viewportsBefore = document.querySelectorAll('[data-toast-viewport="true"]').length;
    const toastRootsBefore = document.querySelectorAll('#elves-workspace-toast-root').length;
    const toastsBefore = document.querySelectorAll('[data-toast-id]').length;
    window.__ISLAND__.unmount();
    await new Promise(r => setTimeout(r, 20));
    const toastsAfterUnmount = document.querySelectorAll('[data-toast-id]').length;
    return {
      viewportsBefore,
      toastRootsBefore,
      toastsBefore,
      toastsAfterUnmount,
      errors: window.__ISLAND__.runtimeErrors.slice(),
      csp: window.__ISLAND__.cspViolations.slice(),
    };
  })()`);
  assert.equal(toastResult.toastRootsBefore, 1, "全局只应存在唯一 #elves-workspace-toast-root");
  assert.equal(toastResult.viewportsBefore, 1, "全局只应渲染单一 ToastViewport，严禁重影");
  assert.ok(toastResult.toastsBefore >= 1, "重新生成密钥应展示 Toast 反馈");
  assert.equal(toastResult.toastsAfterUnmount, toastResult.toastsBefore, "卸载页面 Island 时活跃 Toast 不得中途闪灭");
  assert.deepEqual(toastResult.errors, []);
  assert.deepEqual(toastResult.csp, []);
});
