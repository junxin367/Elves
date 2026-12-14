import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { createHarnessModuleLoader } from "./harness-esm-loader.mjs";
import { mockModules } from "./harness-ui-state/modules.mjs";
import { LOCAL_3, MULTI_5, createModalTestDom, mountRealSettingsPageHarness } from "./extension-settings-test-helper.mjs";
import { awaitWithAbort } from "../assets/harness/core/util.js";
import {
  bindInputValue,
  createDynamicError,
  createExtensionImportModal,
  createFieldSlot,
  createReservedError,
  createTargetInstancesField,
  normalizeReturnFocus,
  setDynamicError,
} from "../assets/harness/features/settings/extension-modals-common.js";

test("extension-modals-common：表单槽位、按需错误节点、离线实例勾选与导入态锁定", async () => {
  const restore = createModalTestDom();
  try {
    // 1. normalizeReturnFocus 与 bindInputValue / createFieldSlot（固定 span 语义）
    const dummyBtn = restore.doc.createElement("button");
    assert.equal(normalizeReturnFocus(dummyBtn)(), dummyBtn);
    assert.equal(normalizeReturnFocus(() => dummyBtn)(), dummyBtn);
    assert.equal(normalizeReturnFocus(null), null);

    let bound = "";
    const inputEl = restore.doc.createElement("input");
    bindInputValue(inputEl, v => {
      bound = v;
    });
    inputEl.value = "hello";
    inputEl.dispatch("input");
    assert.equal(bound, "hello");

    const reservedErr = createReservedError();
    assert.equal(reservedErr.classList.contains("is-visible"), false);
    const slot = createFieldSlot({ label: "标识", required: true, hint: "唯一目录名", control: inputEl, errorNode: reservedErr });
    assert.equal(slot.querySelector(".mcp-form-label").tagName, "SPAN");

    // 2. createDynamicError / setDynamicError 按需挂载并在清空后移除
    const errHost = restore.doc.createElement("div");
    const dynErr = createDynamicError("mcp-modal-submit-error");
    setDynamicError(errHost, dynErr, "写入失败");
    assert.equal(errHost.children.length, 1);
    assert.equal(dynErr.textContent, "写入失败");
    setDynamicError(errHost, dynErr, "");
    assert.equal(errHost.children.length, 0);

    // 3. createTargetInstancesField（R24-Q2）：离线实例统一展示品牌图标、黄色离线徽章与 tooltip title
    const selectedIds = new Set(["codex:local"]);
    const instancesWithOffline = [
      ...LOCAL_3,
      { id: "claude:wsl:d", backend: "claude", name: "Claude", distribution: "Debian", isWsl: true, available: false, error: "WSL 已停止" },
    ];
    const targetField = createTargetInstancesField({
      label: "立即启用的实例",
      hint: "仅在线实例会同步",
      instances: instancesWithOffline,
      selectedIds,
      ariaLabelForInstance: inst => `启用 ${inst.name}`,
    });
    const offlineChip = targetField.querySelector(".mcp-modal-inst-chip.is-disabled");
    assert.ok(offlineChip, "离线实例应渲染禁用态 chip");
    assert.equal(offlineChip.title, "WSL 已停止");
    assert.ok(offlineChip.querySelector(".mcp-modal-brand-icon"), "离线实例应展示品牌图标");
    assert.match(restore.collectText(offlineChip), /离线/);

    // 4. createExtensionImportModal（R24-Q3）：导入期间标记 .is-importing、禁用列表控件并忽略关闭后的迟到完成
    let resolveImport = null;
    const itemInputs = [];
    const demoItem = { id: "demo", sourceInstanceId: "codex:local" };
    const importModal = createExtensionImportModal({
      title: "导入测试",
      subtitle: "验证导入中锁定",
      discovered: [demoItem],
      initialSelected: new Map([[demoItem.id, demoItem]]),
      splitFooter: false,
      emptyText: "暂无",
      buildPayloadItem: item => ({ id: item.id, sourceInstanceId: item.sourceInstanceId }),
      renderItem: (item, { registerControl }) => {
        const row = restore.doc.createElement("div");
        const cb = restore.doc.createElement("input");
        cb.type = "checkbox";
        cb.checked = true;
        registerControl(cb);
        row.append(cb);
        itemInputs.push(cb);
        return row;
      },
      onImport: () =>
        new Promise(resolve => {
          resolveImport = resolve;
        }),
    });
    const primaryBtn = importModal.foot.children[1];
    primaryBtn.dispatch("click");
    assert.equal(importModal.body.querySelector(".mcp-import-list").classList.contains("is-importing"), true);
    assert.equal(itemInputs[0].disabled, true);
    assert.equal(primaryBtn.disabled, true);
    resolveImport();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(importModal.dialog.open, false);
  } finally {
    restore();
  }
});

test("extension-settings-shell：热缓存、共享在途读、Abort 隔离、R24-Q2 远程隐藏与 52px 手机骨架屏", async () => {
  const restore = createModalTestDom();
  const sharedSubs = [];
  let apiCalls = 0;
  let resolveRead = null;
  const sessionState = {
    transport: "desktop",
    readOnly: false,
    device: { id: "dev-shared", createdAtMs: 1 },
    capabilities: { unifiedDemo: true, desktopDemo: true },
    wslIcon: "data:image/png;base64,iVBORw0KGgo=",
  };
  const loader = createHarnessModuleLoader({
    globals: {
      document: restore.doc,
      window: restore.win,
      requestAnimationFrame: fn => {
        fn();
        return 1;
      },
    },
    mocks: mockModules([], {
      coreState: { getConnected: () => true, session: sessionState },
      api: {
        api: () => {
          apiCalls += 1;
          return new Promise(resolve => {
            resolveRead = resolve;
          });
        },
      },
      capabilities: { privateInputScope: s => s?.device?.id || "" },
      sharedState: {
        subscribeSharedSettings: fn => {
          sharedSubs.push(fn);
          return () => {};
        },
      },
    }),
  });
  try {
    const shell = await loader.importModule("features/settings/extension-settings-shell.js");
    const store = shell.createExtensionHotCacheStore({
      endpoint: "/api/settings/demo",
      changeKey: "demoChanged",
      desktopCapKey: "desktopDemo",
      unifiedCapKey: "unifiedDemo",
    });

    // 1. currentScopeKey / readHotCache / writeHotCache / clearHotCache / ensureModuleCacheSubscription
    assert.ok(shell.currentScopeKey(store).includes("dev-shared"));
    assert.equal(shell.readHotCache(store), null);
    shell.writeHotCache(store, { ok: true, items: [] });
    assert.equal(shell.readHotCache(store)?.fresh, true);
    shell.ensureModuleCacheSubscription(store);
    shell.ensureModuleCacheSubscription(store);
    assert.equal(sharedSubs.length, 1, "ensureModuleCacheSubscription 应只注册一次");

    // 存在在途变更时不因同类广播清缓存；清空后同类广播立即失效缓存
    store.activePendingMutations = 1;
    sharedSubs[0]({ demoChanged: true });
    assert.ok(shell.readHotCache(store), "activePendingMutations > 0 时不应清空缓存");
    store.activePendingMutations = 0;
    sharedSubs[0]({ demoChanged: true });
    assert.equal(shell.readHotCache(store), null, "无在途变更时收到广播应清空热缓存");

    // 2. startOrJoinSharedRead 复用在途 Promise + awaitWithAbort 独立取消不中断底层请求
    const epoch = shell.bumpHotCacheEpoch(store);
    const scopeKey = shell.currentScopeKey(store);
    const p1 = shell.startOrJoinSharedRead(store, scopeKey, epoch, "background");
    const p2 = shell.startOrJoinSharedRead(store, scopeKey, epoch, "foreground");
    assert.equal(p1, p2);
    assert.equal(apiCalls, 1);

    const ac = new AbortController();
    const abortedPromise = awaitWithAbort(p1, ac.signal);
    ac.abort();
    await assert.rejects(abortedPromise, err => err?.name === "AbortError");
    resolveRead({ ok: true });
    assert.deepEqual(await p1, { ok: true });

    // 3. formatSyncReportSuffix / renderEnvGroupIcon / isPauseWriteError
    assert.equal(shell.formatSyncReportSuffix({ skippedOffline: ["a"], failed: ["b", "c"] }), "（1 个离线实例已跳过，2 个实例同步失败）");
    assert.equal(shell.formatSyncReportSuffix({ skippedOffline: [], failed: [] }), "");
    assert.equal(shell.isPauseWriteError({ errorCode: "revisionConflict" }), true);
    assert.equal(shell.isPauseWriteError({ outcomeUnknown: true }), true);
    assert.equal(shell.isPauseWriteError({ code: 409 }, { allowPlain409: false }), false);
    assert.equal(shell.isPauseWriteError({ code: 409 }, { allowPlain409: true }), true);

    const wslImg = shell.renderEnvGroupIcon({ isWsl: true, distro: "Arch" });
    assert.equal(wslImg.tagName, "IMG");
    assert.equal(wslImg.src, sessionState.wslIcon);
    const winIcon = shell.renderEnvGroupIcon({ isWsl: false, distro: "" });
    assert.equal(winIcon.classList.contains("ui-icon"), true);
  } finally {
    loader.dispose();
    restore();
  }

  // 4. R24-Q2：MCP 远程脱敏同时隐藏 headerActions 与 overwriteNote，且加载中手机骨架屏胶囊宽度为 52px
  for (const cfg of [
    { modulePath: "features/settings/mcp-settings.js", exportName: "mountMcpSettings", listKey: "servers" },
    { modulePath: "features/settings/skills-settings.js", exportName: "mountSkillsSettings", listKey: "skills" },
  ]) {
    let finishRead = null;
    const h = await mountRealSettingsPageHarness({
      modulePath: cfg.modulePath,
      exportName: cfg.exportName,
      sessionConfig: {
        transport: "remote",
        capabilities: { unifiedMcp: true, desktopMcpManagement: false, unifiedSkills: true, desktopSkillsManagement: false },
      },
      apiHandler: () =>
        new Promise(resolve => {
          finishRead = resolve;
        }),
    });
    try {
      h.handle.show();
      const headerActions = h.host.querySelector(".mcp-header-actions");
      const overwriteNote = h.host.querySelector(".mcp-overwrite-note");
      assert.equal(headerActions.hidden, true, `${cfg.modulePath} 远程脱敏应隐藏右上角操作组`);
      assert.equal(overwriteNote.hidden, true, `${cfg.modulePath} 远程脱敏应隐藏同名覆盖提示`);
      const mobileSkelPills = h.host.querySelectorAll(".mcp-mobile-pills").flatMap(p => p.querySelectorAll(".ui-skel"));
      assert.equal(mobileSkelPills.length, 9);
      assert.ok(
        mobileSkelPills.every(p => String(p.style.cssText || "").includes("width:52px")),
        `${cfg.modulePath} 手机端骨架屏胶囊宽度须统一对齐 52px`,
      );
      finishRead({
        ok: true,
        snapshotSeq: 1,
        desktopManagement: false,
        remoteMasked: true,
        readOnly: false,
        instances: MULTI_5,
        [cfg.listKey]: [],
        discovered: [],
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      assert.equal(headerActions.hidden, true);
      assert.equal(overwriteNote.hidden, true);
    } finally {
      h.dispose();
    }
  }
});
