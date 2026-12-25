import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkWorkspaceStoreInvariants,
  findConditionalStoreHooksInBuiltChunk,
  findMemberStoreHookCallsInSource,
  findStoreValueCyclesInGraph,
} from "./check-workspace-store-invariants.mjs";
import { REPO_ROOT, createSharedWorkspaceIslandBrowser } from "./workspace-ts-test-loader.mjs";

test("工作区 Store Hook 与模块循环依赖静态门禁：全仓零违例且正反拦截精准", () => {
  const realCheck = checkWorkspaceStoreInvariants(REPO_ROOT);
  assert.ok(realCheck.checkedFiles > 100, "应扫描 apps/elves-workspace/src 全部 TS/TSX 生产源码");
  assert.deepEqual(realCheck.errors, [], "当前生产源码中不得残留成员表达式 Store Hook 调用或 stores/* 循环值依赖");

  // 负例 1：拦截成员表达式调用 Store Hook，放行 .getState() 与命名 helper
  const badHookSource = `
    import { workspaceStores } from "../stores";
    export function useDemo(id: string) {
      const a = workspaceStores.receipt(s => s.owners[id]);
      const b = workspaceStores.threadLive(s => s.byThreadId[id]);
      const ok1 = workspaceStores.receipt.getState();
      workspaceStores.syncFromCoreState({ selectedThreadId: id });
      return [a, b, ok1];
    }
  `;
  const hookHits = findMemberStoreHookCallsInSource(badHookSource, "demo/BadHook.tsx");
  assert.equal(hookHits.length, 2, "必须精确拦截 workspaceStores.receipt(...) 与 workspaceStores.threadLive(...)");
  assert.deepEqual(
    hookHits.map(h => h.member),
    ["receipt", "threadLive"],
  );

  // 负例 2：拦截 stores/* 回指 stores/index.ts 与 store 间循环值依赖
  const badGraph = new Map([
    ["stores/receiptStore.ts", ["workspace/conversationModel.ts"]],
    ["workspace/conversationModel.ts", ["workspace/workspaceViewProjectors.ts"]],
    ["workspace/workspaceViewProjectors.ts", ["stores/index.ts"]],
    ["stores/aStore.ts", ["stores/bStore.ts"]],
    ["stores/bStore.ts", ["stores/aStore.ts"]],
  ]);
  const cycles = findStoreValueCyclesInGraph(badGraph, "stores/index.ts", ["stores/receiptStore.ts", "stores/aStore.ts", "stores/bStore.ts"]);
  assert.ok(
    cycles.some(c => c.kind === "store-to-barrel" && c.path.includes("stores/receiptStore.ts") && c.path.at(-1) === "stores/index.ts"),
    "必须拦截 stores/receiptStore.ts 间接值依赖回指 stores/index.ts 的环路",
  );
  assert.ok(
    cycles.some(c => c.kind === "store-self-cycle" && c.path[0] === "stores/aStore.ts" && c.path.at(-1) === "stores/aStore.ts"),
    "必须拦截 stores/* 之间的循环值依赖",
  );

  // 负例 3：拦截生产构建产物中被 React Compiler 缓存条件分支包裹的 Store Hook 成员调用
  const badChunk = `function Fi(e,t){let r=c(6),i;return r[0]===e?i=r[1]:(i=W.receipt(s=>s.owners[e]),r[0]=e,r[1]=i),i}`;
  const chunkErrors = findConditionalStoreHooksInBuiltChunk(badChunk, "chunks/WorkspaceRootApp-bad.js");
  assert.equal(chunkErrors.length, 1, "必须拦截生产产物中条件缓存分支内的 Store Hook 成员调用");
  assert.deepEqual(
    findConditionalStoreHooksInBuiltChunk(`function Ji(e){let r=V(s=>s.owners[e]);return r}`, "chunks/WorkspaceRootApp-ok.js"),
    [],
    "无条件直接调用 useReceiptStore 编译产物不得误报",
  );
});

test("真实生产包 /app/workspace-islands.js：桌面与手机、浅/深色主题下 ErrorBoundary 隔离单标签崩溃并支持重试恢复", async t => {
  let browser = null;
  try {
    browser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-error-boundary-smoke-" });
  } catch (err) {
    t.skip(`跳过无头浏览器测试：${err?.message || err}`);
    return;
  }

  try {
    await browser.cdp.eval(`(async () => {
      window.__ISLANDS_MOD__ = await import("/app/workspace-islands.js");
      return Boolean(window.__ISLANDS_MOD__?.registerIsland);
    })()`);

    const matrix = [
      { label: "桌面浅色", width: 1280, height: 860, mobile: false, theme: "light" },
      { label: "桌面深色", width: 1280, height: 860, mobile: false, theme: "dark" },
      { label: "手机浅色", width: 390, height: 844, mobile: true, theme: "light" },
      { label: "手机深色", width: 390, height: 844, mobile: true, theme: "dark" },
    ];

    for (const cfg of matrix) {
      await browser.reset();
      await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
        width: cfg.width,
        height: cfg.height,
        deviceScaleFactor: 1,
        mobile: cfg.mobile,
      });

      // 1) 验证 mountIsland 根级 WorkspaceErrorBoundary：根组件抛错时不白屏，保留 4/6 居中与安全区避让（不压手机状态栏），点击「重新加载」原地恢复
      const safeTopPx = cfg.mobile ? 44 : 0;
      await browser.cdp.eval(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(cfg.theme)};
        document.documentElement.style.setProperty("--safe-area-top", ${JSON.stringify(`${safeTopPx}px`)});
        window.__CRASH_ROOT__ = true;
        window.__ISLANDS_MOD__.registerIsland("test-crash-root-boundary", () => {
          if (window.__CRASH_ROOT__) {
            throw new Error("模拟工作区根渲染异常");
          }
          return "工作区根页面已恢复";
        });
        await window.__ISLAND__.mount("test-crash-root-boundary", {});
      })()`);
      await browser.waitFor(
        `Boolean(document.querySelector('[data-slot="workspace-error-boundary-fallback"][data-boundary-scope="island:test-crash-root-boundary"]'))`,
      );
      const rootFallback = await browser.cdp.eval(`(() => {
        const el = document.querySelector('[data-slot="workspace-error-boundary-fallback"]');
        const block = el?.querySelector('[data-slot="state-block-head"]');
        const rect = el?.getBoundingClientRect();
        const blockRect = block?.getBoundingClientRect();
        return {
          text: (el?.textContent || "").trim(),
          width: rect?.width || 0,
          height: rect?.height || 0,
          blockTop: blockRect?.top ?? -1,
          hasReloadBtn: [...(el?.querySelectorAll("button") || [])].some(b => (b.textContent || "").includes("重新加载")),
          runtimeErrors: window.__ISLAND__.runtimeErrors.slice(),
        };
      })()`);
      assert.match(rootFallback.text, /页面渲染异常/, `${cfg.label}: 根错误边界应展示清晰标题而非白屏`);
      assert.match(rootFallback.text, /模拟工作区根渲染异常/, `${cfg.label}: 根错误边界应展示可读错误摘要`);
      assert.equal(rootFallback.hasReloadBtn, true, `${cfg.label}: 根错误边界应提供重新加载按钮`);
      assert.ok(rootFallback.width > 0 && rootFallback.height >= cfg.height - 2, `${cfg.label}: 根错误边界应占满视口高度以启用 4/6 居中`);
      assert.ok(
        rootFallback.blockTop >= safeTopPx + 16 && rootFallback.blockTop > cfg.height * 0.2,
        `${cfg.label}: 根错误边界内容应避开顶部安全区（${safeTopPx}px）并按 4/6 线居中，实测 top=${rootFallback.blockTop}`,
      );
      assert.deepEqual(rootFallback.runtimeErrors, [], `${cfg.label}: 根错误边界拦截的异常不得沦为未捕获全局错误`);

      if (cfg.mobile && cfg.theme === "light") {
        // 极端矮视口叠加顶部安全区时，弹簧收缩归零仍须靠 --safe-area-top 守住不压状态栏
        await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 390,
          height: 220,
          deviceScaleFactor: 1,
          mobile: true,
        });
        const shortTop = await browser.cdp.eval(`(() => {
          const block = document.querySelector('[data-slot="workspace-error-boundary-fallback"] [data-slot="state-block-head"]');
          return block?.getBoundingClientRect().top ?? -1;
        })()`);
        assert.ok(shortTop >= safeTopPx, `${cfg.label}: 极矮视口下错误块顶部（${shortTop}px）不得侵入状态栏安全区（${safeTopPx}px）`);
        await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
          width: cfg.width,
          height: cfg.height,
          deviceScaleFactor: 1,
          mobile: cfg.mobile,
        });
      }

      await browser.cdp.eval(`(() => {
        document.documentElement.style.removeProperty("--safe-area-top");
        window.__CRASH_ROOT__ = false;
        const btn = [...document.querySelectorAll('[data-slot="workspace-error-boundary-fallback"] button')].find(b => (b.textContent || "").includes("重新加载"));
        btn?.click();
      })()`);
      await browser.waitFor(`(document.getElementById("island-host")?.textContent || "").includes("工作区根页面已恢复")`);
      const afterRootRetry = await browser.cdp.eval(`Boolean(document.querySelector('[data-slot="workspace-error-boundary-fallback"]'))`);
      assert.equal(afterRootRetry, false, `${cfg.label}: 点击重新加载后根错误边界应恢复正常视图`);
    }

    // 2) 在桌面（侧边会话多标签）与手机（MobileReaderOverlay 子智能体整页）真实生产包 workspace-reader 中验证单标签错误边界隔离与重试恢复
    for (const cfg of [
      { label: "桌面单标签隔离", width: 1280, height: 860, mobile: false, theme: "dark", expectedTitle: /侧边会话渲染异常/ },
      { label: "手机整页单标签隔离", width: 390, height: 844, mobile: true, theme: "light", expectedTitle: /子智能体渲染异常/ },
    ]) {
      await browser.reset();
      await browser.cdp.send("Emulation.setDeviceMetricsOverride", {
        width: cfg.width,
        height: cfg.height,
        deviceScaleFactor: 1,
        mobile: cfg.mobile,
      });

      const readerResult = await browser.cdp.eval(`(async () => {
        document.documentElement.dataset.theme = ${JSON.stringify(cfg.theme)};
        window.__CRASH_SLOT__ = true;
        await window.__ISLAND__.mount("workspace-reader", {
          sessionScopeKey: "thread:iso-1",
          isMobile: ${JSON.stringify(cfg.mobile)},
          renderSideSession: ctx => {
            if (ctx.threadId === "side-boom" && window.__CRASH_SLOT__) {
              throw new Error("侧边B模拟崩溃");
            }
            return "侧边正常内容:" + ctx.threadId;
          },
          renderSubagent: ctx => {
            if (ctx.threadId === "sub-boom" && window.__CRASH_SLOT__) {
              throw new Error("子智能体模拟崩溃");
            }
            return "子智能体正常内容:" + ctx.threadId;
          },
        }, "workspace-island-host flex h-screen w-screen");
        return true;
      })()`);
      assert.equal(readerResult, true);

      // 等待 LazyWorkspaceReader 彻底挂载完成（骨架屏消失且桌面态 aside 落盘）后再操作生产 readerStore
      await browser.waitFor(
        cfg.mobile
          ? `!document.querySelector('[data-slot="island-page-skeleton"]') && performance.getEntriesByType("resource").some(r => /\\/app\\/chunks\\/reader-.*\\.js$/.test(r.name))`
          : `Boolean(document.querySelector('[data-workspace-reader="desktop"]'))`,
        8000,
      );

      const sideIsolation = await browser.cdp.eval(`(async () => {
        if (!window.__TEST_READER_STORE__) {
          const chunkUrls = performance
            .getEntriesByType("resource")
            .map(r => r.name)
            .filter(name => /\\/app\\/chunks\\/(?:composer-dock|reader)-.*\\.js$/.test(name));
          for (const url of chunkUrls) {
            const mod = await import(url);
            const candidate = Object.values(mod).find(v => typeof v === "function" && typeof v.getState === "function" && typeof v.getState().openTab === "function");
            if (candidate) {
              window.__TEST_READER_STORE__ = candidate;
              break;
            }
          }
        }
        const storeHook = window.__TEST_READER_STORE__;
        if (!storeHook) return { error: "未找到 readerStore" };
        const st = storeHook.getState();
        st.resetForAuthChange?.((st.authEpoch || 1) + 1);
        st.setActiveSessionScope("thread:iso-1");
        if (${JSON.stringify(cfg.mobile)}) {
          st.openTab({ kind: "subagent", threadId: "sub-boom", title: "异常子智能体", subagentData: { threadId: "sub-boom", name: "异常子智能体" } }, "thread:iso-1");
        } else {
          st.openTab({ kind: "side", threadId: "side-ok", title: "正常侧边A", sideSessionData: { threadId: "side-ok", title: "正常侧边A" } }, "thread:iso-1");
          st.openTab({ kind: "side", threadId: "side-boom", title: "异常侧边B", sideSessionData: { threadId: "side-boom", title: "异常侧边B" } }, "thread:iso-1");
        }
        st.setPanelOpen(true, "thread:iso-1");
        return { ok: true };
      })()`);
      assert.equal(sideIsolation.ok, true, `${cfg.label}: 应成功通过生产 readerStore 打开测试标签 (${JSON.stringify(sideIsolation)})`);

      // 等待异常标签展示错误边界降级视图
      await browser.waitFor(`Boolean(document.querySelector('[data-slot="workspace-error-boundary-fallback"]'))`, 5000);
      const crashedView = await browser.cdp.eval(`(() => {
        const fb = document.querySelector('[data-slot="workspace-error-boundary-fallback"]');
        const bodyText = document.body.textContent || "";
        return {
          scope: fb?.getAttribute("data-boundary-scope") || "",
          fallbackText: (fb?.textContent || "").trim(),
          hasOkSiblingInDom: ${cfg.mobile ? "true" : 'bodyText.includes("侧边正常内容:side-ok")'},
          runtimeErrors: window.__ISLAND__.runtimeErrors.slice(),
        };
      })()`);
      assert.match(crashedView.fallbackText, cfg.expectedTitle, `${cfg.label}: 单标签崩溃必须显示对应错误边界标题而非整页白屏`);
      assert.match(crashedView.fallbackText, cfg.mobile ? /子智能体模拟崩溃/ : /侧边B模拟崩溃/, `${cfg.label}: 降级视图应展示错误摘要`);
      assert.equal(crashedView.hasOkSiblingInDom, true, `${cfg.label}: 桌面态相邻正常侧边标签必须完好保活`);
      assert.deepEqual(crashedView.runtimeErrors, [], `${cfg.label}: 标签错误边界捕获后不得产生未捕获全局异常`);

      // 桌面态：切回正常侧边A，确认正常可见；再切回侧边B后恢复开关点击「重新加载」原地恢复
      if (!cfg.mobile) {
        await browser.cdp.eval(`(() => {
          const st = window.__TEST_READER_STORE__.getState();
          const tabs = st.sessions["thread:iso-1"]?.tabs || [];
          const okTab = tabs.find(t => t.threadId === "side-ok");
          if (okTab) st.selectTab(okTab.id, "thread:iso-1");
        })()`);
        await browser.waitFor(
          `Boolean(document.querySelector('[data-session-keepalive-scope="thread:iso-1"][data-keepalive-visible="true"]')?.textContent?.includes("侧边正常内容:side-ok"))`,
        );
        await browser.cdp.eval(`(() => {
          const st = window.__TEST_READER_STORE__.getState();
          const tabs = st.sessions["thread:iso-1"]?.tabs || [];
          const boomTab = tabs.find(t => t.threadId === "side-boom");
          if (boomTab) st.selectTab(boomTab.id, "thread:iso-1");
        })()`);
      }

      // 恢复异常条件并点击降级视图中的「重新加载」按钮，验证原地恢复正常渲染
      await browser.cdp.eval(`(() => {
        window.__CRASH_SLOT__ = false;
        const btn = [...document.querySelectorAll('[data-slot="workspace-error-boundary-fallback"] button')].find(b => (b.textContent || "").includes("重新加载"));
        btn?.click();
      })()`);
      await browser.waitFor(
        cfg.mobile
          ? `(document.body.textContent || "").includes("子智能体正常内容:sub-boom")`
          : `(document.body.textContent || "").includes("侧边正常内容:side-boom")`,
        5000,
      );
      const afterSideRetry = await browser.cdp.eval(`Boolean(document.querySelector('[data-slot="workspace-error-boundary-fallback"]'))`);
      assert.equal(afterSideRetry, false, `${cfg.label}: 点击重新加载后标签应原地恢复正常渲染`);
    }
  } finally {
    await browser?.close();
  }
});
