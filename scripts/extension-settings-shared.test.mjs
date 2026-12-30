import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import {
  LOCAL_3,
  MULTI_5,
  VALID_TEST_PNG,
  browserClickMatrixCheckbox,
  createModalTestDom,
  makeSettingsSnapshot,
  mountSettingsIslandInBrowser,
} from "./extension-settings-test-helper.mjs";
import { createSharedWorkspaceIslandBrowser, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const extensionModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/extensionMatrixModel.ts");
const extensionAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/extensionAdapter.ts");
const httpClientMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/httpClient.ts");
const sharedAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/sharedAdapter.ts");
const runtimeBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/runtimeBridge.ts");

const { formatSyncReportSuffix, isPauseWriteError } = extensionModel;
const { createExtensionAdapter } = extensionAdapterMod;
const { createSettingsHttpClient } = httpClientMod;
const { createSharedSettingsAdapter } = sharedAdapterMod;
const { createNoopSettingsRuntimeBridge } = runtimeBridgeMod;

let sharedBrowser = null;

test.before(async () => {
  sharedBrowser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-ext-shared-" });
});

test.after(async () => {
  await sharedBrowser?.close();
});

test("extensionAdapter：60s 内存热缓存、共享在途读去重、AbortSignal 独立取消与错误归类", async () => {
  let apiCalls = 0;
  let resolveRead = null;
  let currentScope = "dev-shared";
  const http = createSettingsHttpClient({
    request: (_path, _body, _options) => {
      apiCalls += 1;
      return new Promise(resolve => {
        resolveRead = resolve;
      });
    },
  });
  const adapter = createExtensionAdapter(http, {
    getScopeKey: () => currentScope,
  });

  // 1. 初始缓存为空；preload + readMcpMatrix(useHotCache) 共享单次在途 Promise，且支持传入真实 AbortSignal 独立取消
  assert.equal(adapter.peekMcpCache(), null);
  const ac = new AbortController();
  const p1 = adapter.preloadMcpMatrix();
  const p2 = adapter.readMcpMatrix(false, ac.signal, { useHotCache: true });
  assert.equal(apiCalls, 1, "preloadMcpMatrix 与 readMcpMatrix 应共享同一在途请求");

  // 2. 经生产 awaitWithSignal 独立取消等待方（含预中止与在途 abort），不中断共享底层请求
  const preAbortedMcp = new AbortController();
  preAbortedMcp.abort();
  await assert.rejects(adapter.readMcpMatrix(false, preAbortedMcp.signal, { useHotCache: true }), err => err?.name === "AbortError");
  assert.equal(apiCalls, 1, "已中止的 AbortSignal 应立即拒绝且不发起额外请求");
  ac.abort();
  await assert.rejects(p2, err => err?.name === "AbortError");

  resolveRead(makeSettingsSnapshot({ listKey: "servers", items: [], instances: LOCAL_3 }));
  const res1 = await p1;
  assert.equal(res1.desktopManagement, true);
  assert.equal(adapter.peekMcpCache()?.fresh, true);

  // 3. 命中热缓存不再发请求；scope 变更或 clearMcpCache 后自动失效
  await adapter.readMcpMatrix(false, undefined, { useHotCache: true });
  assert.equal(apiCalls, 1, "60s 热缓存命中不应重复请求");
  currentScope = "dev-other";
  assert.equal(adapter.peekMcpCache(), null, "授权 scope 变化后热缓存必须自动失效");
  currentScope = "dev-shared";
  adapter.clearMcpCache();
  assert.equal(adapter.peekMcpCache(), null);

  // 3.1 Skills 同款热缓存、共享在途 Promise、真实 AbortSignal 独立取消与 scope 隔离
  assert.equal(adapter.peekSkillsCache(), null);
  const sac = new AbortController();
  const sp1 = adapter.preloadSkillsMatrix();
  const sp2 = adapter.readSkillsMatrix(false, sac.signal, { useHotCache: true });
  assert.equal(apiCalls, 2, "preloadSkillsMatrix 与 readSkillsMatrix 应共享同一在途请求");
  const preAbortedSkills = new AbortController();
  preAbortedSkills.abort();
  await assert.rejects(adapter.readSkillsMatrix(false, preAbortedSkills.signal, { useHotCache: true }), err => err?.name === "AbortError");
  assert.equal(apiCalls, 2, "Skills 已中止的 AbortSignal 应立即拒绝且不发起额外请求");
  sac.abort();
  await assert.rejects(sp2, err => err?.name === "AbortError");
  resolveRead(makeSettingsSnapshot({ listKey: "skills", items: [], instances: LOCAL_3 }));
  const sres = await sp1;
  assert.equal(sres.desktopManagement, true);
  assert.equal(adapter.peekSkillsCache()?.fresh, true);
  await adapter.readSkillsMatrix(false, undefined, { useHotCache: true });
  assert.equal(apiCalls, 2, "Skills 60s 热缓存命中不应重复请求");
  currentScope = "dev-skill-other";
  assert.equal(adapter.peekSkillsCache(), null, "授权 scope 变化后 Skills 热缓存必须自动失效");
  currentScope = "dev-shared";
  adapter.clearSkillsCache();
  assert.equal(adapter.peekSkillsCache(), null);

  // 4. formatSyncReportSuffix / isPauseWriteError 全分支
  assert.equal(formatSyncReportSuffix({ skippedOffline: ["a"], failed: ["b", "c"] }), "（1 个离线实例已跳过，2 个实例同步失败）");
  assert.equal(formatSyncReportSuffix({ skippedOffline: ["a", "b"], failed: [] }), "（2 个离线实例已跳过）");
  assert.equal(formatSyncReportSuffix({ skippedOffline: [], failed: ["c"] }), "（1 个实例同步失败）");
  assert.equal(formatSyncReportSuffix({ skippedOffline: [], failed: [] }), "");
  assert.equal(isPauseWriteError({ errorCode: "revisionConflict" }), true);
  assert.equal(isPauseWriteError({ revisionConflict: true }), true);
  assert.equal(isPauseWriteError({ outcomeUnknown: true }), true);
  assert.equal(isPauseWriteError({ errorCode: "outcomeUnknown" }), true);
  assert.equal(isPauseWriteError({ code: 500 }), false);
  assert.equal(isPauseWriteError({ code: 409 }, { allowPlain409: false }), false);
  assert.equal(isPauseWriteError({ code: 409 }, { allowPlain409: true }), true);
});

test("React 扩展设置页远程脱敏隐藏操作与 52px 手机端骨架屏（R24-Q2）", async () => {
  // 1. MCP 与 Skills 远程脱敏视图同时隐藏右上角「从实例导入 / 添加」与「同名覆盖提示」，
  //    且手机视口（<=760px）加载骨架屏均渲染 3×3=9 个 52px×32px 纯图标胶囊（R24-Q2）
  for (const cfg of [
    { page: "mcp", listKey: "servers", addLabel: "添加 MCP" },
    { page: "skills", listKey: "skills", addLabel: "添加 Skill" },
  ]) {
    await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    try {
      await mountSettingsIslandInBrowser(sharedBrowser, {
        initialPage: cfg.page,
        desktop: false,
        mobile: true,
        capabilities: {
          unifiedMcp: true,
          desktopMcpManagement: false,
          unifiedSkills: true,
          desktopSkillsManagement: false,
        },
        apiHandlerSource: `async (_path, body) => {
          if (body?.action === "read") {
            return new Promise(resolve => {
              window.__SETTINGS_TEST__.pendingResolvers.read = () => resolve({
                ok: true,
                snapshotSeq: 1,
                desktopManagement: false,
                remoteMasked: true,
                readOnly: false,
                instances: ${JSON.stringify(MULTI_5)},
                ${cfg.listKey}: [],
                discovered: [],
              });
            });
          }
          return { ok: true };
        }`,
      });

      await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-${cfg.page === "mcp" ? "mcp" : "skill"}"]'))`);
      const loadingCheck = await sharedBrowser.cdp.eval(`(() => {
        const buttons = [...document.querySelectorAll("button")].map(b => (b.textContent || "").trim());
        const text = document.body.textContent || "";
        const skelPills = [...document.querySelectorAll('[aria-hidden="true"] span, [aria-hidden="true"] div')]
          .map(el => {
            const r = el.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height) };
          })
          .filter(p => p.w === 52 && p.h === 32);
        return {
          hasImportBtn: buttons.some(t => t.includes("从实例导入")),
          hasAddBtn: buttons.some(t => t.includes(${JSON.stringify(cfg.addLabel)})),
          hasOverwrite: text.includes("同步将覆盖实例同名"),
          skelPillCount: skelPills.length,
          all52x32: skelPills.length === 9 && skelPills.every(p => p.w === 52 && p.h === 32),
        };
      })()`);
      assert.equal(loadingCheck.hasImportBtn, false, `${cfg.page} 远程脱敏首读期应隐藏「从实例导入」`);
      assert.equal(loadingCheck.hasAddBtn, false, `${cfg.page} 远程脱敏首读期应隐藏新增按钮`);
      assert.equal(loadingCheck.hasOverwrite, false, `${cfg.page} 远程脱敏首读期应隐藏同名覆盖提示`);
      assert.equal(loadingCheck.skelPillCount, 9, `${cfg.page} 手机端骨架屏应渲染 3×3=9 个纯图标胶囊`);
      assert.equal(loadingCheck.all52x32, true, `${cfg.page} 手机端骨架屏胶囊尺寸必须统一为 52px×32px`);

      await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.read()");
      await sharedBrowser.waitFor('(document.body.textContent || "").includes("远程脱敏")');
      const loadedCheck = await sharedBrowser.cdp.eval(`(() => {
        const buttons = [...document.querySelectorAll("button")].map(b => (b.textContent || "").trim());
        const text = document.body.textContent || "";
        return {
          hasRemoteBadge: text.includes("远程脱敏"),
          hasImportBtn: buttons.some(t => t.includes("从实例导入")),
          hasAddBtn: buttons.some(t => t.includes(${JSON.stringify(cfg.addLabel)})),
          hasOverwrite: text.includes("同步将覆盖实例同名"),
        };
      })()`);
      assert.equal(loadedCheck.hasRemoteBadge, true);
      assert.equal(loadedCheck.hasImportBtn, false);
      assert.equal(loadedCheck.hasAddBtn, false);
      assert.equal(loadedCheck.hasOverwrite, false);
    } finally {
      await sharedBrowser.cdp.send("Emulation.clearDeviceMetricsOverride");
    }
  }
});

test("React 扩展设置页公共能力：环境分组图标、表单槽位 SPAN 与按需错误、离线实例徽章、导入锁定与热缓存订阅", async () => {
  // 桌面端：EnvGroupGlyph 本机 SVG vs WSL PNG 区分、ModalFieldSlot 标签 SPAN 与按需错误槽、
  // 离线实例芯片品牌图标+徽章+禁用、导入锁定，以及热缓存广播订阅与在途写入防重读
  const instancesWithOfflineAndWsl = [
    ...LOCAL_3,
    { id: "claude:wsl:arch", backend: "claude", name: "Claude", distribution: "Arch", isWsl: true, available: true },
    { id: "claude:wsl:d", backend: "claude", name: "Claude", distribution: "Debian", isWsl: true, available: false, error: "WSL 已停止" },
  ];
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    wslIcon: VALID_TEST_PNG,
    apiHandlerSource: `async (_path, body) => {
      const state = window.__SETTINGS_TEST__;
      state.servers ||= [{ id: "existing", transport: "stdio", command: "npx", args: [], enabled: { "codex:local": true } }];
      if (body?.action === "toggle") {
        return new Promise(resolve => {
          state.pendingResolvers.toggle = () => {
            state.servers[0].enabled[body.instanceId] = Boolean(body.enabled);
            resolve({
              ok: true,
              snapshotSeq: 2,
              desktopManagement: true,
              remoteMasked: false,
              readOnly: false,
              instances: ${JSON.stringify(instancesWithOfflineAndWsl)},
              servers: structuredClone(state.servers),
              discovered: [],
            });
          };
        });
      }
      if (body?.action === "import") {
        return new Promise(resolve => {
          state.pendingResolvers.import = () => resolve({
            ok: true,
            snapshotSeq: 3,
            desktopManagement: true,
            remoteMasked: false,
            readOnly: false,
            instances: ${JSON.stringify(instancesWithOfflineAndWsl)},
            servers: [...structuredClone(state.servers), { id: "demo", transport: "stdio", command: "npx", args: [], enabled: { "codex:local": true } }],
            discovered: [],
            importedCount: 1,
          });
        });
      }
      return {
        ok: true,
        snapshotSeq: 1,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: ${JSON.stringify(instancesWithOfflineAndWsl)},
        servers: structuredClone(state.servers),
        discovered: [{ id: "demo", transport: "stdio", targetPreview: "npx demo", sources: ["codex:local"], sourceInstanceId: "codex:local" }],
      };
    }`,
  });

  await sharedBrowser.waitFor("Boolean(document.querySelector('[data-env=\"local\"]') && document.querySelector('[data-env=\"wsl\"]'))");

  // 2.1 EnvGroupGlyph 区分本机（SVG 无 IMG）与通用 WSL（原生 PNG IMG 12×12）
  const envGlyphCheck = await sharedBrowser.cdp.eval(`(() => {
    const localPill = document.querySelector('[data-env="local"]');
    const wslPills = [...document.querySelectorAll('[data-env="wsl"]')];
    const genericWsl = wslPills.find(el => el.dataset.distro === "wsl" || el.querySelector("img"));
    const wslImg = genericWsl?.querySelector("img");
    return {
      localHasSvg: Boolean(localPill?.querySelector("svg")),
      localHasImg: Boolean(localPill?.querySelector("img")),
      wslImgSrc: wslImg?.getAttribute("src") || "",
      wslImgWidth: wslImg?.getAttribute("width") || "",
      wslImgHeight: wslImg?.getAttribute("height") || "",
    };
  })()`);
  assert.equal(envGlyphCheck.localHasSvg, true, "本机环境分组应渲染系统矢量 SVG 图标");
  assert.equal(envGlyphCheck.localHasImg, false, "本机环境分组不得渲染 img");
  assert.equal(envGlyphCheck.wslImgSrc, VALID_TEST_PNG, "通用 WSL 环境分组应复用原生 PNG wslIcon");
  assert.equal(envGlyphCheck.wslImgWidth, "12");
  assert.equal(envGlyphCheck.wslImgHeight, "12");

  // 2.2 表单槽位标签固定为 SPAN、默认无 [role="alert"]、校验错误按需挂载与清除、离线实例含品牌图标+徽章+禁用
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 MCP");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('(document.body.textContent || "").includes("离线")');
  const modalCommonCheck = await sharedBrowser.cdp.eval(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const text = dialog?.textContent || "";
    const idLabelEl = [...dialog.querySelectorAll("span, label")].find(el => (el.textContent || "").includes("服务名称（ID）"));
    const disabledCb = dialog?.querySelector('[role="checkbox"][aria-label*="Debian"]');
    const offlineRow = [...dialog.querySelectorAll("div")]
      .filter(el => (el.textContent || "").includes("Debian") && (el.textContent || "").includes("离线"))
      .at(-1);
    const offlineClaudeSvg = offlineRow?.querySelector('svg[data-backend="claude"]');
    return {
      idLabelTag: idLabelEl?.tagName || "",
      initialAlerts: dialog?.querySelectorAll('[role="alert"]').length ?? -1,
      hasOfflineBadge: text.includes("离线"),
      offlineHasClaudeSvg: Boolean(offlineClaudeSvg),
      offlineClaudeIcon: offlineClaudeSvg?.getAttribute("data-icon") || "",
      offlineClaudeWsl: offlineClaudeSvg?.getAttribute("data-wsl") || "",
      debianDisabled: disabledCb?.getAttribute("aria-disabled") === "true" || disabledCb?.hasAttribute("disabled") || !disabledCb,
    };
  })()`);
  assert.equal(modalCommonCheck.idLabelTag, "SPAN", "ModalFieldSlot 字段标题须为非交互 SPAN（避免点击误触）");
  assert.equal(modalCommonCheck.initialAlerts, 0, "新增弹窗默认不得挂载 [role=alert] 错误节点");
  assert.equal(modalCommonCheck.hasOfflineBadge, true, "目标实例选择器应为离线实例显示「离线」徽章");
  assert.equal(modalCommonCheck.offlineHasClaudeSvg, true, "离线实例芯片必须保留品牌 SVG 图标");
  assert.equal(modalCommonCheck.offlineClaudeIcon, "claudeWsl", "WSL 离线实例应使用方案 3 融合图标 claudeWsl");
  assert.equal(modalCommonCheck.offlineClaudeWsl, "true", "WSL 离线实例 SVG 必须标注 data-wsl=true");
  assert.equal(modalCommonCheck.debianDisabled, true, "离线实例复选框不得允许勾选");

  // 提交空表单触发按需错误挂载，补填服务名后对应错误清除
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 MCP");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length > 0');
  const alertsAfterEmptySubmit = await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length');
  assert.ok(alertsAfterEmptySubmit >= 1, "空表单提交后应按需挂载字段校验错误 [role=alert]");
  await sharedBrowser.cdp.eval(`(() => {
    const idInput = document.querySelector('[role="dialog"] input[aria-label="MCP 服务名称"]');
    const cmdInput = document.querySelector('[role="dialog"] input[aria-label="启动命令"]');
    window.__ISLAND__.setReactInputValue(idInput, "new-mcp");
    window.__ISLAND__.setReactInputValue(cmdInput, "npx");
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length === 0');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "补填后字段错误应立即移除");

  // 关闭新增弹窗（因已改脏，走放弃确认）并打开导入弹窗验证初始 0 alert + 导入中锁定
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "取消");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").includes("放弃并关闭")))');
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").includes("放弃并关闭"));
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");

  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] [role="checkbox"][aria-label="选择导入 demo"]\'))');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "导入弹窗初始不得渲染错误节点");
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"));
    btn.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.import)");
  const duringImport = await sharedBrowser.cdp.eval(`(() => {
    const cb = document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 demo"]');
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("正在导入"));
    return {
      cbDisabled: cb?.getAttribute("aria-disabled") === "true" || cb?.hasAttribute("disabled"),
      hasBusyBtn: Boolean(btn),
    };
  })()`);
  assert.equal(duringImport.cbDisabled, true, "导入期间必须禁用列表复选框");
  assert.equal(duringImport.hasBusyBtn, true, "导入期间按钮应切入正在导入忙态");

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.import()");
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");

  // 2.3 热缓存广播订阅：空闲态 mcpChanged 触发静默重读、readOnlyChanged 强制重读、在途写入期忽略 mcpChanged
  const readsBeforeIdleBroadcast = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ mcpChanged: true })");
  await sharedBrowser.waitFor(`window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length > ${readsBeforeIdleBroadcast}`);
  const readsAfterIdleBroadcast = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  assert.equal(readsAfterIdleBroadcast, readsBeforeIdleBroadcast + 1, "无在途写时收到 mcpChanged 广播应清缓存并触发静默重读");

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ readOnlyChanged: true })");
  await sharedBrowser.waitFor(`window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length > ${readsAfterIdleBroadcast}`);
  const lastReadWasForce = await sharedBrowser.cdp.eval(
    'Boolean(window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").at(-1)?.body?.force)',
  );
  assert.equal(lastReadWasForce, true, "收到 readOnlyChanged 广播应强制重新读取");

  // 发起在途 toggle，验证广播期间不清空/不重读
  await sharedBrowser.cdp.eval(`(() => {
    const cb = [...document.querySelectorAll('[role="checkbox"]')].find(el => (el.getAttribute("aria-label") || "").includes("existing") && (el.getAttribute("aria-label") || "").includes("Codex"));
    cb.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.toggle)");
  const readsDuringPendingWrite = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ mcpChanged: true })");
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length'),
    readsDuringPendingWrite,
    "存在在途写入时收到 mcpChanged 不得清空缓存触发重读",
  );
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.toggle()");
  await new Promise(r => setTimeout(r, 50));
});

async function openInstanceApiSubpageInBrowser(browser, { instanceId, backend, label, apiReadPayload, fetchedModels = [], fetchModelsHandlerSource = null }) {
  const envInstance = { id: instanceId, backend, label, name: label, installed: true, ready: true, displayed: true };
  const generalSettings =
    backend === "codex"
      ? { todo: true, memories: true, multiAgent: false, goals: true, hiddenModelIds: [] }
      : { awaySummaryEnabled: null, promptSuggestionEnabled: null, hiddenModelIds: [] };
  const defaultFetchHandler = `async (body) => ({ ok: true, endpoint: (body.url || "") + "/models", models: ${JSON.stringify(fetchedModels)} })`;
  await mountSettingsIslandInBrowser(browser, {
    initialPage: "instances",
    desktop: true,
    apiHandlerSource: `async (path, body) => {
      if (path === "/api/settings/environments") return { ok: true, instances: [${JSON.stringify(envInstance)}], environments: [] };
      if (path === "/api/settings/instance") {
        return {
          ok: true,
          instanceId: ${JSON.stringify(instanceId)},
          backend: ${JSON.stringify(backend)},
          readOnly: false,
          revision: "r1",
          preferenceRevision: "p1",
          settings: ${JSON.stringify(generalSettings)},
          connection: { mode: "api", apiName: "中转 API", apiUrl: "https://gateway.example.com", canConfigureApi: true },
          runtime: { installed: true, path: "cli", version: "1.0.0", updateStrategy: "manual", updating: false },
        };
      }
      if (path === "/api/settings/instance-api" && body?.operation === "read") return ${JSON.stringify(apiReadPayload)};
      if (path === "/api/settings/instance-api" && body?.operation === "fetchModels") {
        window.__FETCH_MODELS_CALLS__ = window.__FETCH_MODELS_CALLS__ || [];
        window.__FETCH_MODELS_CALLS__.push({ instanceId: body.instanceId, url: body.url, key: body.key, authMode: body.authMode });
        const fn = ${fetchModelsHandlerSource || defaultFetchHandler};
        return await fn(body);
      }
      return { ok: true };
    }`,
  });
  await browser.waitFor(`Boolean(document.querySelector('button[aria-label="打开 API 设置"]'))`);
  await browser.cdp.eval(`window.__FETCH_MODELS_CALLS__ = []; window.__FAIL_ATTEMPTS__ = 0;`);
  await browser.cdp.eval(`document.querySelector('button[aria-label="打开 API 设置"]').click()`);
  await browser.waitFor(`Boolean(document.querySelector('section[aria-label="API 设置"] table'))`);
}

// LP-0687（旧位置 assets/harness/features/settings/conversation-naming.js:316,321-322；旧用例 01-navigation-settings.case.mjs:1806-1865）
test("[LP-0687] sharedAdapter 校验畸形命名模型目录抛出错误并在会话命名页状态栏展示", async () => {
  let calls = 0;
  let nextResp = { ok: true, data: null };
  const shared = createSharedSettingsAdapter(
    createSettingsHttpClient({
      request: async () => {
        calls += 1;
        return nextResp;
      },
    }),
  );

  // 1) data 非数组与含 model 非字符串条目必须抛「命名模型目录返回无效。」且不写入缓存
  for (const malformed of [
    { ok: true, data: null },
    { ok: true, data: { invalid: true } },
    { ok: true, data: "not-array" },
    { ok: true, data: [{ model: 123 }] },
    { ok: true, data: [{ displayName: "缺 model 字段" }] },
    { ok: true, data: [null] },
  ]) {
    nextResp = malformed;
    const before = calls;
    await assert.rejects(
      shared.readInstanceModels({ instanceId: "codex:local", backend: "codex", includeAvailable: true }),
      /命名模型目录返回无效。/,
      `畸形响应 ${JSON.stringify(malformed)} 必须抛出「命名模型目录返回无效。」`,
    );
    assert.equal(calls, before + 1);
  }

  // 2) 空数组 [] 与合法数组正常返回，合法数组写入热缓存
  nextResp = { ok: true, catalogComplete: true, data: [] };
  const emptyRes = await shared.readInstanceModels({ instanceId: "codex:empty", backend: "codex", includeAvailable: true });
  assert.deepEqual(emptyRes.data, []);

  nextResp = { ok: true, catalogComplete: true, data: [{ model: "gpt-5.4", displayName: "GPT 5.4" }] };
  const beforeValid = calls;
  const okRes = await shared.readInstanceModels({ instanceId: "codex:ok", backend: "codex", includeAvailable: true });
  assert.equal(okRes.data.length, 1);
  assert.equal(okRes.data[0].model, "gpt-5.4");
  await shared.readInstanceModels({ instanceId: "codex:ok", backend: "codex", includeAvailable: true });
  assert.equal(calls, beforeValid + 1, "合法模型目录应命中缓存");

  // 3) 真实浏览器会话命名页：后端返回畸形 data 时底部状态栏展示「命名模型目录返回无效。」而非「未返回可用模型」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "naming",
    capabilities: { conversationNamingMessages: true },
    sharedSettings: {
      conversationNaming: {
        enabled: true,
        refreshEnabled: true,
        instanceId: "codex:local",
        model: "gpt-5.4",
        maxTitleChars: 24,
        systemPrompt: "生成简短标题",
      },
    },
    apiHandlerSource: `async path => {
      if (path === "/api/settings/conversation-naming") return { ok: true, defaults: { maxTitleChars: 24, systemPrompt: "默认提示词" }, status: null };
      if (path === "/api/settings/environments") {
        return { ok: true, instances: [{ id: "codex:local", backend: "codex", label: "Codex", name: "Codex", installed: true, ready: true, displayed: true }], environments: [] };
      }
      if (path === "/api/read/models") return { ok: true, data: { broken: true } };
      return { ok: true };
    }`,
  });
  await sharedBrowser.waitFor(`(document.body.textContent || "").includes("命名模型目录返回无效。")`);
  const pageText = await sharedBrowser.cdp.eval(`document.body.textContent || ""`);
  assert.ok(pageText.includes("命名模型目录返回无效。"), "畸形命名模型目录须在底部状态栏展示「命名模型目录返回无效。」");
  assert.equal(pageText.includes("所选命名实例未返回可用模型"), false, "畸形返回不得误报为空目录提示");
});

// LP-0689（旧位置 assets/harness/features/settings/extension-modals-common.js:213-244；旧用例 mcp-settings.test.mjs）
test("[LP-0689] McpEditModal 校验失败聚焦首个非法输入框、KV 校验错误与提交错误 scrollIntoView 及兜底文案", async () => {
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async (_path, body) => {
      if (body?.action === "upsert") throw new Error("");
      return { ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false, instances: ${JSON.stringify(LOCAL_3)}, servers: [], discovered: [] };
    }`,
  });
  await sharedBrowser.waitFor(`Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 MCP"))`);
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__ = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function(opts) {
      window.__SCROLL_CALLS__.push({ role: this.getAttribute("role"), text: (this.textContent || "").trim(), opts });
      return orig?.call(this, opts);
    };
    [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 MCP").click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] input[aria-label="MCP 服务名称"]'))`);

  // 1) 空表单提交：先将焦点移到取消按钮，校验失败应自动聚焦首个 [aria-invalid="true"]（服务名称输入框）
  await sharedBrowser.cdp.eval(`(() => {
    const cancel = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "取消");
    cancel.focus();
    const save = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 MCP");
    save.click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] [aria-invalid="true"]'))`);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    await sharedBrowser.cdp.eval(`document.activeElement?.getAttribute("aria-label")`),
    "MCP 服务名称",
    "McpEditModal 校验失败必须聚焦首个 [aria-invalid='true'] 输入框",
  );

  // 2) 仅 KV 校验失败（无 aria-invalid 输入框）：必须将 KV 错误 [role="alert"] 滚入视口
  await sharedBrowser.cdp.eval(`(() => {
    const idInput = document.querySelector('[role="dialog"] input[aria-label="MCP 服务名称"]');
    const cmdInput = document.querySelector('[role="dialog"] input[aria-label="启动命令"]');
    window.__ISLAND__.setReactInputValue(idInput, "demo-mcp");
    window.__ISLAND__.setReactInputValue(cmdInput, "npx");
    [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("添加环境变量")).click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] input[aria-label="变量值 1"]'))`);
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__.length = 0;
    const valInput = document.querySelector('[role="dialog"] input[aria-label="变量值 1"]');
    window.__ISLAND__.setReactInputValue(valInput, "secret");
  })()`);
  await sharedBrowser.waitFor(`document.querySelector('[role="dialog"] input[aria-label="变量值 1"]')?.value === "secret"`);
  await sharedBrowser.cdp.eval(`(() => {
    [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 MCP").click();
  })()`);
  await sharedBrowser.waitFor(`document.querySelectorAll('[role="dialog"] [role="alert"]').length > 0`);
  await new Promise(r => setTimeout(r, 30));
  const kvScroll = await sharedBrowser.cdp.eval(`window.__SCROLL_CALLS__.some(c => c.role === "alert" && c.opts?.block === "nearest")`);
  assert.equal(kvScroll, true, "无非法输入框仅 KV 校验错误时必须将错误节点 scrollIntoView({ block: 'nearest' })");

  // 3) 移除非法 KV 行后提交触发空消息报错：兜底文案「保存失败，请核对后重试」并 scrollIntoView
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__.length = 0;
    document.querySelector('[role="dialog"] button[aria-label="移除此行"]').click();
  })()`);
  await sharedBrowser.waitFor(`!document.querySelector('[role="dialog"] input[aria-label="变量值 1"]')`);
  await sharedBrowser.cdp.eval(`(() => {
    [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 MCP").click();
  })()`);
  await sharedBrowser.waitFor(`document.querySelectorAll('[role="dialog"] [role="alert"]').length > 0`);
  await new Promise(r => setTimeout(r, 30));
  const submitCheck = await sharedBrowser.cdp.eval(`(() => ({
    text: (document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").trim(),
    scrolled: window.__SCROLL_CALLS__.some(c => c.role === "alert" && c.text.includes("保存失败，请核对后重试") && c.opts?.block === "nearest"),
  }))()`);
  assert.equal(submitCheck.text, "保存失败，请核对后重试", "McpEditModal 接口空消息报错兜底文案必须为「保存失败，请核对后重试」");
  assert.equal(submitCheck.scrolled, true, "McpEditModal 提交错误挂载后必须 scrollIntoView({ block: 'nearest' })");
});

// LP-0690（旧位置 assets/harness/features/settings/extension-modals-common.js:300-348 & ui/clipboard.js:16-42）
test("[LP-0690] McpImportModal 关闭/0选中/空列表主按钮文案与错误滚动，及 runtimeBridge 默认 copyText 的 execCommand 降级", async () => {
  // 1) runtimeBridge 默认 copyText：无 navigator.clipboard.writeText 时走 textarea + document.execCommand("copy") 降级并恢复焦点与派发 elves-copy
  const restoreDom = createModalTestDom();
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
    let execReturn = true;
    const execCalls = [];
    const copyEvents = [];
    const focusCalls = [];
    const prevActive = restoreDom.doc.createElement("button");
    prevActive.focus = opts => focusCalls.push(opts);
    restoreDom.doc.body.append(prevActive);
    restoreDom.doc.activeElement = prevActive;
    restoreDom.doc.execCommand = cmd => {
      execCalls.push(cmd);
      return execReturn;
    };
    restoreDom.doc.dispatchEvent = ev => copyEvents.push(ev.type);
    const origCreate = restoreDom.doc.createElement;
    let lastTextarea = null;
    restoreDom.doc.createElement = tag => {
      const el = origCreate(tag);
      if (tag === "textarea") {
        el.select = () => {
          el.selected = true;
        };
        lastTextarea = el;
      }
      return el;
    };

    const bridge = createNoopSettingsRuntimeBridge();
    const ok = await bridge.hostActions.copyText("hello-mcp", { silent: true });
    assert.equal(ok, true, "execCommand('copy') 返回 true 时默认 copyText 应返回 true");
    assert.deepEqual(execCalls, ["copy"]);
    assert.equal(lastTextarea?.value, "hello-mcp");
    assert.equal(lastTextarea?.selected, true);
    assert.equal(lastTextarea?.parentElement, null, "复制后临时 textarea 必须从 DOM 移除");
    assert.deepEqual(focusCalls.at(-1), { preventScroll: true }, "复制后必须恢复原焦点且 preventScroll: true");
    assert.deepEqual(copyEvents, ["elves-copy"], "复制成功必须派发 elves-copy 事件");

    execReturn = false;
    const fail = await bridge.hostActions.copyText("fail-mcp", { silent: true });
    assert.equal(fail, false, "execCommand('copy') 返回 false 时默认 copyText 应返回 false");
    assert.equal(lastTextarea?.parentElement, null, "失败路径同样必须清理临时 textarea");
    assert.equal(copyEvents.length, 1, "复制失败不得派发 elves-copy 事件");
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
    restoreDom();
  }

  // 2) McpImportModal：有待导入项时次按钮为「关闭」、主按钮为「导入所选」（0 选中禁用且不带（0））、导入失败滚入视口；空列表保留禁用「导入所选」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async (_path, body) => {
      if (body?.action === "import") throw new Error("导入失败滚动测试");
      return {
        ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
        instances: ${JSON.stringify(LOCAL_3)},
        servers: [],
        discovered: [{ id: "imp-mcp", transport: "stdio", targetPreview: "npx imp", sources: ["codex:local"], sourceInstanceId: "codex:local" }],
      };
    }`,
  });
  await sharedBrowser.waitFor(`Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入"))`);
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__ = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function(opts) {
      window.__SCROLL_CALLS__.push({ role: this.getAttribute("role"), text: (this.textContent || "").trim(), opts });
      return orig?.call(this, opts);
    };
    [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入").click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 imp-mcp"]'))`);

  const openButtons = await sharedBrowser.cdp.eval(`(() => {
    const btns = [...document.querySelectorAll('[role="dialog"] button')].map(b => ({ text: (b.textContent || "").trim(), disabled: b.disabled }));
    return { btns, footText: (document.querySelector('[role="dialog"]')?.textContent || "") };
  })()`);
  assert.ok(
    openButtons.btns.some(b => b.text === "关闭"),
    `McpImportModal 次按钮必须为「关闭」，实际=${JSON.stringify(openButtons.btns)}`,
  );
  assert.equal(
    openButtons.btns.some(b => b.text === "取消"),
    false,
    "McpImportModal 不得使用「取消」",
  );
  assert.ok(openButtons.footText.includes("已选择 1 / 1 项"));

  // 取消勾选 → 0 选中主按钮禁用且文案精确为「导入所选」
  await sharedBrowser.cdp.eval(`document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 imp-mcp"]').click()`);
  await sharedBrowser.waitFor(`[...document.querySelectorAll('[role="dialog"] button')].some(b => b.disabled && (b.textContent || "").includes("导入所选"))`);
  const zeroBtn = await sharedBrowser.cdp.eval(
    `[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"))?.textContent?.trim()`,
  );
  assert.equal(zeroBtn, "导入所选", "McpImportModal 0 选中主按钮文案必须为「导入所选」而非「导入所选（0）」");

  // 重勾后提交失败 → 报错滚入视口
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__.length = 0;
    document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 imp-mcp"]').click();
  })()`);
  await sharedBrowser.waitFor(`[...document.querySelectorAll('[role="dialog"] button')].some(b => !b.disabled && (b.textContent || "").includes("导入所选"))`);
  await sharedBrowser.cdp.eval(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选")).click()`);
  await sharedBrowser.waitFor(`(document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").includes("导入失败滚动测试")`);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    await sharedBrowser.cdp.eval(`window.__SCROLL_CALLS__.some(c => c.role === "alert" && c.text.includes("导入失败滚动测试") && c.opts?.block === "nearest")`),
    true,
    "McpImportModal 导入失败错误节点必须 scrollIntoView({ block: 'nearest' })",
  );

  // 空列表导入弹窗：仍保留禁用主按钮「导入所选」与「关闭」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
      instances: ${JSON.stringify(LOCAL_3)}, servers: [], discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入"))`);
  await sharedBrowser.cdp.eval(`[...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入").click()`);
  await sharedBrowser.waitFor(`(document.querySelector('[role="dialog"]')?.textContent || "").includes("暂无待导入 MCP")`);
  const emptyBtns = await sharedBrowser.cdp.eval(
    `[...document.querySelectorAll('[role="dialog"] button')].map(b => ({ text: (b.textContent || "").trim(), disabled: b.disabled }))`,
  );
  assert.ok(
    emptyBtns.some(b => b.text === "关闭"),
    "空列表导入弹窗须显示「关闭」",
  );
  assert.ok(
    emptyBtns.some(b => b.text === "导入所选" && b.disabled),
    "空列表导入弹窗须保留禁用态「导入所选」主按钮",
  );
});

// LP-0717（旧位置 assets/harness/features/settings/mcp-settings.js:62-100）
test("[LP-0717] MCP 只读导入/添加区分提示、搜索服务 aria-label、冲突编辑提示与底栏回退文案", async () => {
  // 1) 只读态：区分导入/添加按钮提示与搜索框 aria-label
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    readOnly: true,
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: true,
      instances: ${JSON.stringify(LOCAL_3)},
      servers: [{ id: "context7", transport: "stdio", command: "npx", enabled: { "codex:local": true } }],
      discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-mcp"] header'))`);
  const roAttrs = await sharedBrowser.cdp.eval(`(() => {
    const sec = document.querySelector('[data-testid="settings-section-mcp"]');
    const btns = [...sec.querySelectorAll("header button")];
    const importBtn = btns.find(b => (b.textContent || "").includes("从实例导入"));
    const addBtn = btns.find(b => (b.textContent || "").includes("添加 MCP"));
    const searchInput = sec.querySelector('input[type="search"], input[placeholder*="搜索"]');
    return {
      importTitle: importBtn?.getAttribute("title") || "",
      addTitle: addBtn?.getAttribute("title") || "",
      searchAria: searchInput?.getAttribute("aria-label") || "",
    };
  })()`);
  assert.equal(roAttrs.importTitle, "只读访问无法导入配置", "MCP 只读导入按钮提示必须为「只读访问无法导入配置」");
  assert.equal(roAttrs.addTitle, "只读访问无法添加 MCP", "MCP 只读添加按钮提示必须为「只读访问无法添加 MCP」");
  assert.equal(roAttrs.searchAria, "搜索 MCP 服务", "MCP 搜索框 aria-label 必须为「搜索 MCP 服务」");

  // 2) 冲突态：编辑按钮提示「请先重新读取核对配置」，且底栏无消息时回退包含「实例原生配置文件已在外部变化」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async (_path, body) => {
      if (body?.action === "toggle") throw Object.assign(new Error(""), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
      return {
        ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
        instances: ${JSON.stringify(LOCAL_3)},
        servers: [{ id: "context7", transport: "stdio", command: "npx", enabled: { "codex:local": true } }],
        discovered: [],
      };
    }`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('button[aria-label="编辑 context7"]'))`);
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 context7"]);
  await sharedBrowser.waitFor(`document.querySelector('button[aria-label="编辑 context7"]')?.disabled === true`);
  const editCenter = await sharedBrowser.cdp.eval(`(() => {
    const r = document.querySelector('button[aria-label="编辑 context7"]')?.parentElement?.getBoundingClientRect();
    return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`);
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: editCenter.x, y: editCenter.y });
  await sharedBrowser.waitFor(`(document.querySelector('[role="tooltip"]')?.textContent || "").includes("请先重新读取核对")`, 2500);
  const conflictTip = await sharedBrowser.cdp.eval(`(document.querySelector('[role="tooltip"]')?.textContent || "").trim()`);
  assert.equal(conflictTip, "请先重新读取核对配置", "MCP 冲突态编辑按钮提示必须为「请先重新读取核对配置」");
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
});

// LP-0718（旧位置 assets/harness/features/settings/mcp-settings.js:108-135）
test("[LP-0718] MCP 0 实例计数、0 条目计数空格与无匹配搜索标题", async () => {
  // 1) 0 实例：工具栏右侧计数必须为「0 个实例」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
      instances: [], servers: [], discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`(document.body.textContent || "").includes("暂无已接入的会话实例")`);
  const zeroInstText = await sharedBrowser.cdp.eval(`document.querySelector('[data-testid="settings-section-mcp"]')?.textContent || ""`);
  assert.ok(zeroInstText.includes("0 个实例"), `0 实例时计数必须显示「0 个实例」，实际页面含：${zeroInstText.slice(0, 240)}`);

  // 2) 有实例 0 条目：工具栏右侧计数必须为「0 个 MCP」（含空格）
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
      instances: ${JSON.stringify(LOCAL_3)}, servers: [], discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`(document.body.textContent || "").includes("还没有统一纳管的 MCP 服务")`);
  const zeroItemText = await sharedBrowser.cdp.eval(`document.querySelector('[data-testid="settings-section-mcp"]')?.textContent || ""`);
  assert.ok(zeroItemText.includes("0 个 MCP"), "0 条目时计数必须显示「0 个 MCP」（带空格）");

  // 3) 搜索无匹配：空态标题必须为「没有匹配的 MCP 服务」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    desktop: true,
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
      instances: ${JSON.stringify(LOCAL_3)},
      servers: [{ id: "context7", transport: "stdio", command: "npx", enabled: { "codex:local": true } }],
      discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('button[aria-label="编辑 context7"]'))`);
  await sharedBrowser.cdp.eval(`(() => {
    const input = document.querySelector('[data-testid="settings-section-mcp"] input[placeholder*="搜索"]');
    window.__ISLAND__.setReactInputValue(input, "not-exists-xyz");
  })()`);
  await sharedBrowser.waitFor(`(document.body.textContent || "").includes("清除筛选条件")`);
  const noResultsTitle = await sharedBrowser.cdp.eval(`document.querySelector('[data-testid="settings-section-mcp"]')?.textContent || ""`);
  assert.ok(noResultsTitle.includes("没有匹配的 MCP 服务"), "MCP 无匹配空态标题必须为「没有匹配的 MCP 服务」");
});

// LP-0698（旧位置 assets/harness/features/settings/instance-api-settings.js:654-721,809-828；旧用例 12-instances-ui-components.case.mjs:1665-1735）
test("[LP-0698] Claude API 模型映射表删除自定义行清错与焦点恢复，及组合框键盘高亮", async () => {
  await openInstanceApiSubpageInBrowser(sharedBrowser, {
    instanceId: "claude:local",
    backend: "claude",
    label: "Claude",
    apiReadPayload: {
      ok: true,
      instanceId: "claude:local",
      backend: "claude",
      revision: "rev-1",
      preferenceRevision: "pref-1",
      name: "中转 Claude",
      url: "https://gateway.example.com",
      key: "sk-ant-test",
      authMode: "auth_token",
      mappings: [
        { role: "sonnet", alias: "Sonnet", request: "claude-sonnet", supports1m: true },
        { role: "opus", alias: "", request: "", supports1m: false },
        { role: "fable", alias: "", request: "", supports1m: false },
        { role: "haiku", alias: "", request: "", supports1m: false },
      ],
      modelChoices: [],
    },
    fetchedModels: [
      { model: "claude-sonnet", context: 1000000 },
      { model: "deepseek-reasoner", context: 128000 },
    ],
  });
  await sharedBrowser.waitFor(`(window.__FETCH_MODELS_CALLS__?.length || 0) >= 1`);

  // 1) 组合框键盘高亮同步 aria-activedescendant 与 scrollIntoView({ block: "nearest" })
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__ = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function(opts) {
      window.__SCROLL_CALLS__.push({ id: this.id, role: this.getAttribute("role"), opts });
      return orig?.call(this, opts);
    };
    const req = document.querySelector('input[aria-label="Sonnet实际请求模型"]');
    req.focus();
    req.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  })()`);
  await sharedBrowser.waitFor(
    `document.querySelector('input[aria-label="Sonnet实际请求模型"]')?.getAttribute("aria-activedescendant") === "instance-api-model-opt-0"`,
  );
  assert.equal(
    await sharedBrowser.cdp.eval(`window.__SCROLL_CALLS__.some(c => c.id === "instance-api-model-opt-0" && c.opts?.block === "nearest")`),
    true,
    "组合框键盘高亮必须调用 scrollIntoView({ block: 'nearest' })",
  );
  await sharedBrowser.cdp.eval(
    `document.querySelector('input[aria-label="Sonnet实际请求模型"]').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`,
  );
  await sharedBrowser.waitFor(`!document.querySelector('input[aria-label="Sonnet实际请求模型"]')?.getAttribute("aria-activedescendant")`);

  // 2) 添加 2 行空自定义模型并提交触发 modelError，删第 5 行须清空错误并聚焦剩余自定义行删除按钮，再删最后一行须聚焦「手动添加」按钮
  await sharedBrowser.cdp.eval(`(() => {
    const addBtn = [...document.querySelectorAll('section[aria-label="API 设置"] button')].find(b => (b.textContent || "").includes("手动添加"));
    addBtn.click();
    addBtn.click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('button[aria-label="删除第 6 行自定义模型"]'))`);
  await sharedBrowser.cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('section[aria-label="API 设置"] button')].find(b => (b.textContent || "").trim() === "保存");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor(`(document.querySelector('section[aria-label="API 设置"] [role="alert"]')?.textContent || "").includes("第 5 行（自定义）")`);

  await sharedBrowser.cdp.eval(`document.querySelector('button[aria-label="删除第 5 行自定义模型"]').click()`);
  await sharedBrowser.waitFor(`!document.querySelector('button[aria-label="删除第 6 行自定义模型"]')`);
  await new Promise(r => setTimeout(r, 30));
  const afterFirstDel = await sharedBrowser.cdp.eval(`(() => ({
    alertText: (document.querySelector('section[aria-label="API 设置"] [role="alert"]')?.textContent || "").trim(),
    activeAria: document.activeElement?.getAttribute("aria-label") || "",
  }))()`);
  assert.equal(afterFirstDel.alertText, "", "删除 Claude 自定义行后必须立即清除 modelError");
  assert.equal(afterFirstDel.activeAria, "删除第 5 行自定义模型", "删除后仍有自定义行时焦点必须恢复至下一删除按钮");

  await sharedBrowser.cdp.eval(`document.querySelector('button[aria-label="删除第 5 行自定义模型"]').click()`);
  await sharedBrowser.waitFor(`!document.querySelector('button[aria-label="删除第 5 行自定义模型"]')`);
  await new Promise(r => setTimeout(r, 30));
  const activeTextAfterLastDel = await sharedBrowser.cdp.eval(`(document.activeElement?.textContent || "").trim()`);
  assert.ok(activeTextAfterLastDel.includes("手动添加"), `删除最后一行自定义模型后焦点必须恢复至「手动添加」按钮，实际=${activeTextAfterLastDel}`);
});

// LP-0699（旧位置 assets/harness/features/settings/instance-api-settings.js:925-938,1066-1101）
test("[LP-0699] Codex API 模型表删行清错与 0 模型提交校验聚焦手动添加按钮", async () => {
  await openInstanceApiSubpageInBrowser(sharedBrowser, {
    instanceId: "codex:local",
    backend: "codex",
    label: "Codex",
    apiReadPayload: {
      ok: true,
      instanceId: "codex:local",
      backend: "codex",
      revision: "rev-1",
      preferenceRevision: "pref-1",
      name: "中转 Codex",
      url: "https://api.example.com/v1",
      key: "sk-codex-test",
      models: [
        { request: "gpt-5.4", alias: "GPT 5.4", context: 1000000 },
        { request: "gpt-5.4", alias: "重复行", context: 1000000 },
      ],
      modelChoices: [],
    },
    fetchedModels: [{ model: "gpt-5.4", context: 1000000 }],
  });

  // 1) 提交触发重复模型校验错，点击删除第 2 行后必须立即清除 modelError
  await sharedBrowser.cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('section[aria-label="API 设置"] button')].find(b => (b.textContent || "").trim() === "保存");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor(`(document.querySelector('section[aria-label="API 设置"] [role="alert"]')?.textContent || "").includes("重复")`);
  await sharedBrowser.cdp.eval(`document.querySelector('button[aria-label="删除第 2 行模型"]').click()`);
  await sharedBrowser.waitFor(`!document.querySelector('button[aria-label="删除第 2 行模型"]')`);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    await sharedBrowser.cdp.eval(`(document.querySelector('section[aria-label="API 设置"] [role="alert"]')?.textContent || "").trim()`),
    "",
    "删除 Codex 模型行后必须立即清除 modelError",
  );

  // 2) 删除最后一行变为 0 模型，焦点移到名称输入框后点击保存：校验失败须聚焦「手动添加」按钮
  await sharedBrowser.cdp.eval(`document.querySelector('button[aria-label="删除第 1 行模型"]').click()`);
  await sharedBrowser.waitFor(`(document.body.textContent || "").includes("还没有模型")`);
  await sharedBrowser.cdp.eval(`(() => {
    document.querySelector('#instance-api-name')?.focus();
    const saveBtn = [...document.querySelectorAll('section[aria-label="API 设置"] button')].find(b => (b.textContent || "").trim() === "保存");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor(
    `(document.querySelector('section[aria-label="API 设置"] [role="alert"]')?.textContent || "").includes("请至少保留 1 个模型后再保存")`,
  );
  await new Promise(r => setTimeout(r, 30));
  const focusedText = await sharedBrowser.cdp.eval(`(document.activeElement?.textContent || "").trim()`);
  assert.ok(focusedText.includes("手动添加"), `Codex 0 模型校验失败必须聚焦「手动添加」按钮，实际=${focusedText}`);
});

test("API 设置页从 API 请求地址实时拉取模型列表，不显示内置模型，支持变更地址重拉、失败重试与上下文补填", async () => {
  await openInstanceApiSubpageInBrowser(sharedBrowser, {
    instanceId: "claude:local",
    backend: "claude",
    label: "Claude",
    apiReadPayload: {
      ok: true,
      instanceId: "claude:local",
      backend: "claude",
      revision: "rev-1",
      preferenceRevision: "pref-1",
      name: "",
      url: "https://api.deepseek.com/anthropic",
      key: "sk-ds-live",
      authMode: "auth_token",
      mappings: [
        { role: "sonnet", alias: "deepseek-v4-flash", request: "deepseek-v4-flash", supports1m: true },
        { role: "opus", alias: "deepseek-v4-pro", request: "deepseek-v4-pro", supports1m: true },
        { role: "fable", alias: "", request: "", supports1m: false },
        { role: "haiku", alias: "", request: "", supports1m: false },
      ],
      modelChoices: [],
    },
    fetchModelsHandlerSource: `async (body) => {
      if (body.url.includes("fail.example.com")) {
        window.__FAIL_ATTEMPTS__ = (window.__FAIL_ATTEMPTS__ || 0) + 1;
        if (window.__FAIL_ATTEMPTS__ === 1) {
          throw Object.assign(new Error("上游接口鉴权失败（HTTP 401）"), { status: 502 });
        }
        return { ok: true, endpoint: "https://fail.example.com/v1/models", models: [{ model: "recovered-remote-model", context: 256000 }] };
      }
      return {
        ok: true,
        endpoint: "https://api.deepseek.com/models",
        models: [
          { model: "deepseek-v4-pro", context: 1000000 },
          { model: "deepseek-v4-flash", context: 1000000 },
        ],
      };
    }`,
  });

  // 1) 首屏自动拉取远端模型，点开 Fable 实际请求模型下拉只显示远端模型，绝不出现内置 claude-opus-4-7
  await sharedBrowser.waitFor(`(window.__FETCH_MODELS_CALLS__?.length || 0) === 1`);
  await sharedBrowser.cdp.eval(`document.querySelector('input[aria-label="Fable实际请求模型"]').focus()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('#instance-api-model-listbox [role="option"]'))`);
  const initialOptions = await sharedBrowser.cdp.eval(
    `[...document.querySelectorAll('#instance-api-model-listbox [role="option"]')].map(el => (el.textContent || "").trim())`,
  );
  assert.deepEqual(initialOptions, ["deepseek-v4-pro", "deepseek-v4-flash"]);
  assert.ok(!initialOptions.includes("claude-opus-4-7"), "严禁再展示内置静态模型");

  // 2) 修改 API 请求地址为失败端点：先聚焦并修改 URL（触发清空旧模型与收起旧下拉），再聚焦下拉触发新拉取并展示错误与重试按钮
  await sharedBrowser.cdp.eval(`(() => {
    const urlInput = document.querySelector('#instance-api-url');
    urlInput.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(urlInput, 'https://fail.example.com');
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sharedBrowser.waitFor(`!document.querySelector('#instance-api-model-listbox')`);
  await sharedBrowser.cdp.eval(`document.querySelector('input[aria-label="Fable实际请求模型"]').focus()`);
  await sharedBrowser.waitFor(`(document.querySelector('#instance-api-model-listbox')?.textContent || "").includes("拉取模型失败")`);
  const errOptions = await sharedBrowser.cdp.eval(`document.querySelectorAll('#instance-api-model-listbox [role="option"]').length`);
  assert.equal(errOptions, 0, "新地址拉取失败时不得残留旧地址的模型选项");

  await sharedBrowser.cdp.eval(`(() => {
    const retryBtn = [...document.querySelectorAll('#instance-api-model-listbox button')].find(b => (b.textContent || "").includes("重试"));
    retryBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  })()`);
  await sharedBrowser.waitFor(
    `[...document.querySelectorAll('#instance-api-model-listbox [role="option"]')].some(el => (el.textContent || "").includes("recovered-remote-model"))`,
  );

  // 3) 校验拉取模型按钮与手动添加按钮同行等高（36px），并验证宽屏/窄屏及深浅主题下无溢出且无横向滚动条
  for (const theme of ["dark", "light"]) {
    await sharedBrowser.cdp.eval(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    for (const width of [1280, 520, 390]) {
      await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height: 820,
        deviceScaleFactor: 1,
        mobile: width <= 520,
      });
      await new Promise(r => setTimeout(r, 40));
      const layoutMetrics = await sharedBrowser.cdp.eval(`(() => {
        const section = document.querySelector('section[aria-label="API 设置"]');
        const btns = [...section.querySelectorAll('button')];
        const fetchBtn = btns.find(b => (b.textContent || "").includes("拉取模型"));
        const addBtn = btns.find(b => (b.textContent || "").includes("手动添加"));
        const fetchRect = fetchBtn ? fetchBtn.getBoundingClientRect() : null;
        const addRect = addBtn ? addBtn.getBoundingClientRect() : null;
        return {
          fetchH: fetchRect ? Math.round(fetchRect.height) : 0,
          addH: addRect ? Math.round(addRect.height) : 0,
          fetchW: fetchRect ? Math.round(fetchRect.width) : 0,
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      })()`);
      assert.equal(layoutMetrics.fetchH, layoutMetrics.addH, `[${theme}@${width}px] 拉取模型与手动添加按钮须等高：${JSON.stringify(layoutMetrics)}`);
      assert.ok(layoutMetrics.fetchW >= Math.round(layoutMetrics.fetchH * 1.5), `[${theme}@${width}px] 按钮宽大于高约束：${JSON.stringify(layoutMetrics)}`);
      assert.ok(layoutMetrics.overflowX <= 1, `[${theme}@${width}px] 页面不得出现整体横向溢出：${JSON.stringify(layoutMetrics)}`);
    }
  }
  await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 820,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sharedBrowser.cdp.eval(`document.documentElement.dataset.theme = "dark"`);

  // 4) Codex 实例：选中拉取返回的模型自动补填上下文窗口（不覆盖手动值）
  await openInstanceApiSubpageInBrowser(sharedBrowser, {
    instanceId: "codex:local",
    backend: "codex",
    label: "Codex",
    apiReadPayload: {
      ok: true,
      instanceId: "codex:local",
      backend: "codex",
      revision: "rev-2",
      preferenceRevision: "pref-2",
      name: "Codex Gateway",
      url: "https://api.example.com/v1",
      key: "sk-codex-live",
      models: [{ request: "", alias: "", context: "1000000" }],
      modelChoices: [],
    },
    fetchedModels: [
      { model: "upstream-mini-272k", context: 272000 },
      { model: "upstream-custom-64k", context: 64000 },
    ],
  });
  await sharedBrowser.waitFor(`(window.__FETCH_MODELS_CALLS__?.length || 0) >= 1`);
  await sharedBrowser.cdp.eval(`document.querySelector('input[aria-label="第 1 行实际请求模型"]').focus()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('#instance-api-model-listbox [role="option"]'))`);
  await sharedBrowser.cdp.eval(`(() => {
    const opt = [...document.querySelectorAll('#instance-api-model-listbox [role="option"]')].find(el => (el.textContent || "").includes("upstream-mini-272k"));
    opt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  })()`);
  await sharedBrowser.waitFor(`document.querySelector('input[aria-label="第 1 行上下文窗口"]')?.value === "272000"`);
});
