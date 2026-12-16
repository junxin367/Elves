import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { LOCAL_3, MULTI_5, VALID_TEST_PNG, makeSettingsSnapshot, mountSettingsIslandInBrowser } from "./extension-settings-test-helper.mjs";
import { createSharedWorkspaceIslandBrowser, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

const extensionModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/extensionMatrixModel.ts");
const extensionAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/extensionAdapter.ts");
const httpClientMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/httpClient.ts");

const { formatSyncReportSuffix, isPauseWriteError } = extensionModel;
const { createExtensionAdapter } = extensionAdapterMod;
const { createSettingsHttpClient } = httpClientMod;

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

  // 1. 初始缓存为空；preload + readMcpMatrix(useHotCache) 共享单次在途 Promise
  assert.equal(adapter.peekMcpCache(), null);
  const p1 = adapter.preloadMcpMatrix();
  const p2 = adapter.readMcpMatrix(false, undefined, { useHotCache: true });
  assert.equal(apiCalls, 1, "preloadMcpMatrix 与 readMcpMatrix 应共享同一在途请求");

  // 2. AbortSignal 独立取消等待方，不中断共享底层请求
  const ac = new AbortController();
  const abortedPromise = awaitWithAbort(p2, ac.signal);
  ac.abort();
  await assert.rejects(abortedPromise, err => err?.name === "AbortError");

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

  // 3.1 Skills 同款热缓存、共享在途 Promise、AbortSignal 独立取消与 scope 隔离
  assert.equal(adapter.peekSkillsCache(), null);
  const sp1 = adapter.preloadSkillsMatrix();
  const sp2 = adapter.readSkillsMatrix(false, undefined, { useHotCache: true });
  assert.equal(apiCalls, 2, "preloadSkillsMatrix 与 readSkillsMatrix 应共享同一在途请求");
  const sac = new AbortController();
  const abortedSkill = awaitWithAbort(sp2, sac.signal);
  sac.abort();
  await assert.rejects(abortedSkill, err => err?.name === "AbortError");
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
        const skelPills = [...document.querySelectorAll('[aria-hidden="true"] [class*="w-[52px]"]')].map(el => {
          const r = el.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height) };
        });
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
    const offlineRow = [...dialog.querySelectorAll("div")].find(el => (el.textContent || "").includes("Debian") && (el.textContent || "").includes("离线"));
    return {
      idLabelTag: idLabelEl?.tagName || "",
      initialAlerts: dialog?.querySelectorAll('[role="alert"]').length ?? -1,
      hasOfflineBadge: text.includes("离线"),
      offlineHasClaudeSvg: Boolean(offlineRow?.querySelector('svg[data-backend="claude"]')),
      debianDisabled: disabledCb?.getAttribute("aria-disabled") === "true" || disabledCb?.hasAttribute("disabled") || !disabledCb,
    };
  })()`);
  assert.equal(modalCommonCheck.idLabelTag, "SPAN", "ModalFieldSlot 字段标题须为非交互 SPAN（避免点击误触）");
  assert.equal(modalCommonCheck.initialAlerts, 0, "新增弹窗默认不得挂载 [role=alert] 错误节点");
  assert.equal(modalCommonCheck.hasOfflineBadge, true, "目标实例选择器应为离线实例显示「离线」徽章");
  assert.equal(modalCommonCheck.offlineHasClaudeSvg, true, "离线实例芯片必须保留品牌 SVG 图标");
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
