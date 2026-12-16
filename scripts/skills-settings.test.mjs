import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { formatByteSize } from "../assets/harness/format.js";
import { createSkillChipElement } from "../assets/harness/features/composer/prosemirror-prompt.js";
import {
  LOCAL_3,
  MULTI_5,
  VALID_TEST_PNG,
  browserAssertBulkMoreMenuStates,
  browserClickMatrixCheckbox,
  browserClickRowMenuAction,
  browserCloseOpenMenu,
  browserOpenRowMoreMenu,
  createModalTestDom,
  flushMicrotasks,
  mountSettingsIslandInBrowser,
} from "./extension-settings-test-helper.mjs";
import { createSharedWorkspaceIslandBrowser, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const extensionModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/extensionMatrixModel.ts");
const navModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/navigation.ts");

const {
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  enabledCountForInstance,
  enabledCountForItem,
  executeBatchToggle,
  filterSkills,
  shouldApplySnapshotSeq,
  validateSkillDraft,
} = extensionModel;
const { SETTINGS_PAGE_NAV_GROUPS } = navModel;

let sharedBrowser = null;

test.before(async () => {
  sharedBrowser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-skills-settings-" });
});

test.after(async () => {
  await sharedBrowser?.close();
});

test("Skills 筛选、大小格式化、导航图标 skillCard 与表单校验", () => {
  const skills = [
    { id: "root-cause", name: "Root Cause", description: "故障排查", enabled: { "codex:local": true, "claude:local": true } },
    { id: "logo-maker", name: "Logo Maker", description: "图标生成", enabled: { "codex:local": false } },
  ];
  assert.equal(enabledCountForItem(skills[0], LOCAL_3), 2);
  assert.equal(enabledCountForInstance(LOCAL_3[0], skills), 1);
  assert.equal(filterSkills(skills, LOCAL_3, { filter: "enabled" }).length, 1);
  assert.equal(filterSkills(skills, LOCAL_3, { filter: "disabled" }).length, 1);
  assert.equal(filterSkills(skills, LOCAL_3, { query: "故障" }).length, 1);
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(2048), "2.0 KiB");
  assert.equal(formatByteSize(2 * 1024 * 1024), "2.0 MiB");

  // 校验新 4 组 12 子页设置导航中 Skills 项图标为 skillCard
  const skillsNav = SETTINGS_PAGE_NAV_GROUPS.flatMap(g => g.items).find(item => item.id === "skills");
  assert.equal(skillsNav?.label, "Skills");
  assert.equal(skillsNav?.icon, "skillCard");

  const dup = validateSkillDraft(
    { id: "Root-Cause", name: "Root Cause", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set(["root-cause"]) },
  );
  assert.equal(dup.valid, false);
  assert.match(dup.errors.id, /已存在/);

  const reserved = validateSkillDraft({ id: "CON", name: "Bad", description: "", body: "# Steps" }, { mode: "create", existingIds: new Set() });
  assert.equal(reserved.valid, false);
  assert.match(reserved.errors.id, /保留/);

  const dotStart = validateSkillDraft({ id: ".hidden", name: "Bad", description: "", body: "# Steps" }, { mode: "create", existingIds: new Set() });
  assert.equal(dotStart.valid, false);

  const emptyBody = validateSkillDraft({ id: "valid-skill", name: "Valid", description: "ok", body: "   " }, { mode: "create", existingIds: new Set() });
  assert.equal(emptyBody.valid, false);
  assert.match(emptyBody.errors.body, /正文/);

  const ok = validateSkillDraft({ id: "valid-skill", name: "Valid", description: "ok", body: "# Run\nDo stuff." }, { mode: "create", existingIds: new Set() });
  assert.equal(ok.valid, true);
});

test("编辑框内联 Skill 芯片使用 skillCard 图标，不再保留旧立方体路径", () => {
  const restoreDom = createModalTestDom();
  try {
    const chip = createSkillChipElement({ name: "demo", path: "C:/skills/demo/SKILL.md" });
    assert.ok(chip, "应生成内联 Skill 芯片节点");
    const iconNode = chip.children.find(child => child.className?.includes("inline-skill-icon"));
    assert.ok(iconNode, "Skill 芯片必须包含 .inline-skill-icon 节点");
    const svgHtml = String(iconNode.innerHTML || "");
    assert.match(svgHtml, /skill-card-glow/, "编辑框内联 Skill 芯片图标 SVG 应包含 skill-card-glow");
    assert.match(svgHtml, /skill-card-star/, "编辑框内联 Skill 芯片图标 SVG 应包含 skill-card-star");
    assert.equal(svgHtml.includes("m8 1.75 5.5 3.18"), false, "不得保留旧立方体 Skill 图标路径");
  } finally {
    restoreDom();
  }
});

test("Skills 并发调度器与 executeBatchToggle：跨实例并发、同实例串行、独占互斥、snapshotSeq 与旧服务端串行回退", async () => {
  const deferred = () => {
    let resolve;
    const promise = new Promise(r => {
      resolve = r;
    });
    return { promise, resolve };
  };
  let starts = 0;
  let finishes = 0;
  const scheduler = createInstanceMutationScheduler({
    onStart: () => {
      starts += 1;
    },
    onFinish: () => {
      finishes += 1;
    },
  });

  const dCodex = deferred();
  const dClaude = deferred();
  const events = [];
  const pCodex = scheduler.enqueueInstance("codex:local", async () => {
    events.push("codex:start");
    await dCodex.promise;
    events.push("codex:end");
  });
  const pClaude = scheduler.enqueueInstance("claude:local", async () => {
    events.push("claude:start");
    await dClaude.promise;
    events.push("claude:end");
  });
  await flushMicrotasks();
  assert.deepEqual(events, ["codex:start", "claude:start"]);
  assert.equal(scheduler.pendingCount(), 2);

  const pCodex2 = scheduler.enqueueInstance("codex:local", async () => {
    events.push("codex2:start");
  });
  await flushMicrotasks();
  assert.deepEqual(events, ["codex:start", "claude:start"]);

  dClaude.resolve();
  await pClaude;
  assert.deepEqual(events, ["codex:start", "claude:start", "claude:end"]);

  const dBatch = deferred();
  const pBatch = scheduler.enqueueBatch(["codex:local", "claude:local"], async () => {
    events.push("batch:start");
    await dBatch.promise;
    events.push("batch:end");
  });
  const pAgy = scheduler.enqueueInstance("antigravity:local", async () => {
    events.push("agy:start");
  });
  await pAgy;
  assert.ok(events.includes("agy:start"));
  assert.ok(!events.includes("batch:start"));

  dCodex.resolve();
  await pCodex;
  await pCodex2;
  await flushMicrotasks();
  assert.ok(events.includes("batch:start"));

  const dExclusive = deferred();
  const pExclusive = scheduler.enqueueExclusive(async () => {
    events.push("exclusive:start");
    await dExclusive.promise;
    events.push("exclusive:end");
  });
  const pAfterExclusive = scheduler.enqueueInstance("claude:local", async () => {
    events.push("after-exclusive:start");
  });
  await flushMicrotasks();
  assert.ok(!events.includes("exclusive:start"));

  dBatch.resolve();
  await pBatch;
  await flushMicrotasks();
  assert.ok(events.includes("exclusive:start"));
  assert.ok(!events.includes("after-exclusive:start"));

  dExclusive.resolve();
  await Promise.all([pExclusive, pAfterExclusive]);
  assert.equal(scheduler.pendingCount(), 0);
  assert.equal(starts, finishes);
  assert.ok(events.indexOf("exclusive:end") < events.indexOf("after-exclusive:start"));

  assert.equal(shouldApplySnapshotSeq(5, 6), true);
  assert.equal(shouldApplySnapshotSeq(5, 5), true);
  assert.equal(shouldApplySnapshotSeq(5, 4), false);
  assert.equal(shouldApplySnapshotSeq(5, 0), true);
  assert.equal(shouldApplySnapshotSeq(0, 1), true);

  const runBatchToggle = ({ enabled, latestEnabled, request, applySnapshot }) =>
    executeBatchToggle({
      request,
      id: "root-cause",
      itemLabel: "Root Cause",
      enabled,
      targetIds: ["codex:local", "claude:local", "antigravity:local"],
      latestItem: { id: "root-cause", enabled: latestEnabled },
      latestInstances: LOCAL_3.map(i => ({ ...i, revision: `rev-${i.id}` })),
      registryRevision: "reg-1",
      unsupportedPattern: /不支持的 Skills 操作类型/,
      isPauseWriteError: err => err?.errorCode === "revisionConflict",
      applySnapshot,
      isStale: () => false,
    });

  const appliedSeqs = [];
  const batchRes = await runBatchToggle({
    enabled: true,
    latestEnabled: { "codex:local": false, "claude:local": false, "antigravity:local": true },
    request: async body => {
      assert.equal(body.action, "toggleBatch");
      assert.equal(body.targets.length, 2);
      return {
        snapshotSeq: 12,
        batchReport: {
          succeeded: ["codex:local"],
          failed: [{ instanceId: "claude:local", errorCode: "revisionConflict", conflictInstanceId: "claude:local", message: "目录已变化" }],
        },
      };
    },
    applySnapshot: res => appliedSeqs.push(res.snapshotSeq),
  });
  assert.deepEqual(batchRes.succeeded, ["codex:local"]);
  assert.equal(batchRes.conflictItem?.conflictInstanceId, "claude:local");
  assert.match(batchRes.errorMessage, /已开启 1 个实例，1 个失败：目录已变化/);
  assert.deepEqual(appliedSeqs, [12]);

  const fallbackApplied = [];
  const fallbackActions = [];
  const fallbackRes = await runBatchToggle({
    enabled: false,
    latestEnabled: { "codex:local": true, "claude:local": true, "antigravity:local": true },
    request: async body => {
      fallbackActions.push(`${body.action}:${body.instanceId || ""}`);
      if (body.action === "toggleBatch") {
        throw Object.assign(new Error("不支持的 Skills 操作类型"), { code: 400 });
      }
      if (body.instanceId === "claude:local") {
        throw Object.assign(new Error("目录已在外部变化"), { code: 409, errorCode: "revisionConflict" });
      }
      return { revFor: body.instanceId };
    },
    applySnapshot: res => fallbackApplied.push(res.revFor),
  });
  assert.deepEqual(fallbackActions, ["toggleBatch:", "toggle:codex:local", "toggle:claude:local"]);
  assert.deepEqual(fallbackRes.succeeded, ["codex:local"]);
  assert.deepEqual(fallbackApplied, ["codex:local"]);
  assert.equal(fallbackRes.conflictItem?.instanceId, "claude:local");
});

test("Skills 设置页全链路 UI：双页悬停预读去重与中止隔离、readsAgentsSkills 提示与自由开关、WSL 桌面/移动图标、空态 skillCard、行徽章紧凑排版、弹窗校验与导入锁定", async () => {
  const validPng = VALID_TEST_PNG;
  const directInstances = [
    { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true, readsAgentsSkills: true },
    { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true, readsAgentsSkills: false },
    { id: "antigravity:local", backend: "antigravity", name: "Antigravity", distribution: "", isWsl: false, available: true, readsAgentsSkills: true },
    { id: "claude:wsl:arch", backend: "claude", name: "Claude", distribution: "Arch", isWsl: true, available: true, readsAgentsSkills: false },
  ];

  // 1) 从常规页悬停预读 Skills 再点击进入，验证共享在途 Promise 不双发 read 请求；
  //    同样验证 MCP 页悬停预读去重，以及预读/进入后立即卸载（中止隔离）迟到响应不抛错
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "general",
    wslIcon: validPng,
    apiHandlerSource: `async (path, body) => {
      const state = window.__SETTINGS_TEST__;
      if (path === "/api/settings/mcp" && body?.action === "read") {
        state.mcpReadCalls = (state.mcpReadCalls || 0) + 1;
        return new Promise(resolve => {
          const finish = () => resolve({
            ok: true,
            snapshotSeq: state.mcpReadCalls,
            desktopManagement: true,
            remoteMasked: false,
            readOnly: false,
            instances: ${JSON.stringify(directInstances)},
            servers: [{ id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], enabled: { "codex:local": true } }],
            discovered: [],
          });
          if (state.deferMcpRead && state.mcpReadCalls === 1) {
            state.pendingResolvers.firstMcpRead = finish;
          } else {
            finish();
          }
        });
      }
      if (path === "/api/settings/skills" && body?.action === "read") {
        state.skillReadCalls = (state.skillReadCalls || 0) + 1;
        return new Promise(resolve => {
          const finish = () => resolve({
            ok: true,
            snapshotSeq: state.skillReadCalls,
            desktopManagement: true,
            remoteMasked: false,
            readOnly: false,
            instances: state.mockInstances || ${JSON.stringify(directInstances)},
            skills: state.mockSkills || [{ id: "root-cause", name: "Root Cause", description: "故障排查", fileCount: 2, totalBytes: 2048, enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false } }],
            discovered: [{ id: "my-skill", name: "my-skill", fileCount: 2, sources: ["claude:local"], sourceInstanceId: "claude:local" }],
          });
          if (state.deferFirstSkillRead && state.skillReadCalls === 1) {
            state.pendingResolvers.firstSkillRead = finish;
          } else {
            finish();
          }
        });
      }
      if (path === "/api/settings/skills" && body?.action === "detail") {
        return { ok: true, id: body.id, name: "Root Cause", description: "故障排查", body: "# Steps", fileCount: 2, totalBytes: 1024 };
      }
      if (path === "/api/settings/skills" && body?.action === "upsert") {
        throw new Error("写入磁盘失败");
      }
      if (path === "/api/settings/skills" && body?.action === "import") {
        return new Promise((_, reject) => {
          state.pendingResolvers.rejectImport = () => reject(new Error("导入 Skill 失败测试"));
        });
      }
      return { ok: true };
    }`,
  });

  // 1a) MCP 悬停预读 + 点击进入共享单次在途 read Promise，且 resolve 后复核计数仍为 1
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.deferMcpRead = true");
  await sharedBrowser.cdp.eval(`(() => {
    const nav = document.querySelector('[data-testid="settings-nav-mcp"]');
    nav.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    nav.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.firstMcpRead)");
  assert.equal(await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.mcpReadCalls"), 1, "MCP 悬停预读与打开读取必须复用单次在途 read 请求");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.firstMcpRead()");
  await sharedBrowser.waitFor("Boolean(document.querySelector('[data-testid=\"settings-section-mcp\"] table'))");
  assert.equal(await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.mcpReadCalls"), 1, "MCP 预读完成后不得双发第二次 read 请求");

  // 1b) 检查 MCP 行标题与传输类型小徽章紧凑几何对齐（替代旧 CSS 选择器断言）
  const mcpBadgeMetrics = await sharedBrowser.cdp.eval(`(() => {
    const td = document.querySelector('[data-testid="settings-section-mcp"] tbody td');
    const nameEl = [...td.querySelectorAll("span")].find(s => (s.textContent || "").trim() === "context7");
    const badgeEl = [...td.querySelectorAll("span")].find(s => (s.textContent || "").trim() === "stdio");
    const badgeStyle = badgeEl ? getComputedStyle(badgeEl) : null;
    const badgeRect = badgeEl?.getBoundingClientRect();
    const nameRect = nameEl?.getBoundingClientRect();
    return {
      found: Boolean(nameEl && badgeEl),
      badgeHeight: badgeRect ? Math.round(badgeRect.height) : 0,
      nameHeight: nameRect ? Math.round(nameRect.height) : 0,
      badgeMono: (badgeEl?.className || "").includes("font-mono"),
      badgeRadiusPx: badgeStyle ? Number.parseFloat(badgeStyle.borderTopLeftRadius) : 0,
    };
  })()`);
  assert.equal(mcpBadgeMetrics.found, true, "MCP 列表应同时渲染服务名称与传输类型徽章");
  assert.equal(mcpBadgeMetrics.badgeMono, true, "MCP 传输类型徽章须使用等宽字体");
  assert.ok(mcpBadgeMetrics.badgeHeight > 0 && mcpBadgeMetrics.badgeHeight <= 22, `MCP 行徽章应保持紧凑高度（实测 ${mcpBadgeMetrics.badgeHeight}px）`);
  assert.ok(mcpBadgeMetrics.badgeRadiusPx >= 4, "MCP 行徽章须保留圆角");

  // 1c) Skills 悬停预读 + 点击进入共享单次在途 read Promise，resolve 后复核计数仍为 1
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.deferFirstSkillRead = true");
  await sharedBrowser.cdp.eval(`(() => {
    const nav = document.querySelector('[data-testid="settings-nav-skills"]');
    nav.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    nav.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.firstSkillRead)");
  assert.equal(await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.skillReadCalls"), 1, "Skills 悬停预读与打开读取必须复用单次在途 read 请求");

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.firstSkillRead()");
  await sharedBrowser.waitFor("Boolean(document.querySelector('[data-env=\"wsl\"] img'))");
  assert.equal(await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.skillReadCalls"), 1, "Skills 预读完成后不得双发第二次 read 请求");

  // 2) WSL 桌面+移动图标、readsAgentsSkills 不锁定复选框、行徽章紧凑几何，以及直读 ~/.agents/skills 原生配置提示
  const matrixCheck = await sharedBrowser.cdp.eval(`(() => {
    const img = document.querySelector('[data-env="wsl"] img');
    const codexCb = document.querySelector('[role="checkbox"][aria-label*="Codex"][aria-label*="Root Cause"]');
    const agyCb = document.querySelector('[role="checkbox"][aria-label*="Antigravity"][aria-label*="Root Cause"]');
    const td = document.querySelector('[data-testid="settings-section-skill"] tbody td');
    const nameEl = [...td.querySelectorAll("span")].find(s => (s.textContent || "").trim() === "Root Cause");
    const idBadge = [...td.querySelectorAll("span")].find(s => (s.textContent || "").trim() === "root-cause");
    const filesBadge = [...td.querySelectorAll("span")].find(s => (s.textContent || "").trim() === "2 文件");
    const idRect = idBadge?.getBoundingClientRect();
    const filesRect = filesBadge?.getBoundingClientRect();
    const nameRect = nameEl?.getBoundingClientRect();
    return {
      imgSrc: img?.getAttribute("src") || "",
      imgW: img?.getAttribute("width") || "",
      imgH: img?.getAttribute("height") || "",
      codexDisabled: codexCb?.getAttribute("aria-disabled") === "true" || codexCb?.hasAttribute("disabled"),
      agyDisabled: agyCb?.getAttribute("aria-disabled") === "true" || agyCb?.hasAttribute("disabled"),
      hasIdBadge: Boolean(idBadge),
      idBadgeMono: (idBadge?.className || "").includes("font-mono"),
      idBadgeHeight: idRect ? Math.round(idRect.height) : 0,
      hasFilesBadge: Boolean(filesBadge),
      filesBadgeHeight: filesRect ? Math.round(filesRect.height) : 0,
      nameHeight: nameRect ? Math.round(nameRect.height) : 0,
      alignedVertically: Boolean(idRect && nameRect && Math.abs((idRect.top + idRect.height / 2) - (nameRect.top + nameRect.height / 2)) <= 3),
    };
  })()`);
  assert.equal(matrixCheck.imgSrc, validPng, "Skills 桌面表头 WSL 分组应使用原生 PNG wslIcon");
  assert.equal(matrixCheck.imgW, "12");
  assert.equal(matrixCheck.imgH, "12");
  assert.equal(matrixCheck.codexDisabled, false, "Codex 不得因 readsAgentsSkills 锁定复选框");
  assert.equal(matrixCheck.agyDisabled, false, "Antigravity 不得因 readsAgentsSkills 锁定复选框");
  assert.equal(matrixCheck.hasIdBadge, true, "Skill 名称与目录标识不同时应在名称右侧显示目录标识徽章");
  assert.equal(matrixCheck.idBadgeMono, true, "Skill 目录标识徽章须使用等宽字体");
  assert.ok(matrixCheck.idBadgeHeight > 0 && matrixCheck.idBadgeHeight <= 22, "Skill 目录标识徽章须保持紧凑高度");
  assert.equal(matrixCheck.hasFilesBadge, true, "多文件 Skill 应显示文件数徽章");
  assert.ok(matrixCheck.filesBadgeHeight > 0 && matrixCheck.filesBadgeHeight <= 22, "Skill 文件数徽章须保持紧凑高度");
  assert.equal(matrixCheck.alignedVertically, true, "名称右侧徽章须与名称居中对齐");

  // 2b) 通过真实 CDP 鼠标悬停在直读 ~/.agents/skills 的 Codex 表头上，验证 Tooltip 提示包含 .agents/skills 与 config.toml
  const codexHeaderCenter = await sharedBrowser.cdp.eval(`(() => {
    const header = [...document.querySelectorAll('[data-testid="settings-section-skill"] thead th')].find(th =>
      Boolean(th.querySelector('svg[data-backend="codex"]')),
    );
    const trigger = header?.querySelector("div") || header;
    const r = trigger?.getBoundingClientRect();
    return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`);
  assert.ok(codexHeaderCenter, "应找到 Codex 列表头坐标");
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: codexHeaderCenter.x, y: codexHeaderCenter.y });
  await sharedBrowser.waitFor('(document.body.textContent || "").includes(".agents/skills")', 2500);
  const tipText = await sharedBrowser.cdp.eval('document.body.textContent || ""');
  assert.match(tipText, /\.agents\/skills/, "直读 ~/.agents/skills 实例的表头提示必须包含 .agents/skills 说明");
  assert.match(tipText, /config\.toml/, "Codex 直读实例提示必须说明经 config.toml 独立启停");
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });

  // 2c) 移动端（390×844）验证 Skills 移动端卡片 WSL 图标复用原生 PNG wslIcon（12px）
  await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  try {
    const mobileWsl = await sharedBrowser.cdp.eval(`(() => {
      const mobileCard = [...document.querySelectorAll('[data-testid="settings-section-skill"] div')].find(el =>
        (el.className || "").includes("max-[760px]:block"),
      );
      const envSpans = mobileCard ? [...mobileCard.querySelectorAll('span[aria-hidden="true"]')] : [];
      const wslSpan = envSpans.find(s => s.dataset.env === "wsl" || s.querySelector("img"));
      const img = wslSpan?.querySelector("img");
      return {
        src: img?.getAttribute("src") || "",
        w: img?.getAttribute("width") || "",
        h: img?.getAttribute("height") || "",
      };
    })()`);
    assert.equal(mobileWsl.src, validPng, "Skills 移动端卡片 WSL 分组应使用原生 PNG wslIcon");
    assert.equal(mobileWsl.w, "12");
    assert.equal(mobileWsl.h, "12");
  } finally {
    await sharedBrowser.cdp.send("Emulation.clearDeviceMetricsOverride");
  }

  // 3) 编辑弹窗：正文框位于末项、默认无空错误槽、清空正文报错后重新输入清除字段错、保存失败报错后再修改清除提交错
  await sharedBrowser.cdp.eval("document.querySelector('button[aria-label=\"编辑 Root Cause\"]').click()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]\'))');
  await sharedBrowser.waitFor('document.querySelector(\'[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]\').value === "# Steps"');
  const editLayout = await sharedBrowser.cdp.eval(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const ta = dialog.querySelector('textarea[aria-label="SKILL.md 正文内容"]');
    const fieldSlot = ta?.parentElement;
    const formContainer = fieldSlot?.parentElement;
    return {
      initialAlerts: dialog.querySelectorAll('[role="alert"]').length,
      bodySlotIsLastChild: Boolean(formContainer && formContainer.lastElementChild === fieldSlot),
      bodySlotLastChildIsTextarea: Boolean(fieldSlot && fieldSlot.lastElementChild === ta),
    };
  })()`);
  assert.equal(editLayout.initialAlerts, 0, "Skill 编辑弹窗默认不得渲染空错误占位节点");
  assert.equal(editLayout.bodySlotIsLastChild, true, "编辑态 SKILL.md 正文槽位应位于表单末项（下方无空提交错误槽）");
  assert.equal(editLayout.bodySlotLastChildIsTextarea, true, "默认无报错时正文框下方不得渲染空错误占位元素");

  await sharedBrowser.cdp.eval(`(() => {
    const ta = document.querySelector('[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]');
    window.__ISLAND__.setReactInputValue(ta, "   ");
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "保存");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"] [role="alert"]\')?.textContent || "").includes("正文")');

  // 修正正文内容后，字段错误立即清除移除
  await sharedBrowser.cdp.eval(`(() => {
    const ta = document.querySelector('[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]');
    window.__ISLAND__.setReactInputValue(ta, "# Fixed");
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length === 0');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "补填正文后字段错误应立即移除");

  // 再次提交触发后端保存失败，按需挂载提交错误，再修改正文后立即移除提交错误
  await sharedBrowser.cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "保存");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"] [role="alert"]\')?.textContent || "").includes("写入磁盘失败")');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 1);

  await sharedBrowser.cdp.eval(`(() => {
    const ta = document.querySelector('[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]');
    window.__ISLAND__.setReactInputValue(ta, "# Updated");
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length === 0');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "保存失败后继续编辑应清除提交错误");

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

  // 4) 新建弹窗同样不锁定 readsAgentsSkills 实例复选框
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 Skill");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="checkbox"]\').length === 4');
  const createAllEnabled = await sharedBrowser.cdp.eval(`(() => {
    const cbs = [...document.querySelectorAll('[role="dialog"] [role="checkbox"]')];
    return cbs.every(cb => cb.getAttribute("aria-disabled") !== "true" && !cb.hasAttribute("disabled"));
  })()`);
  assert.equal(createAllEnabled, true, "新建弹窗中直读 ~/.agents/skills 的实例复选框必须均可自由勾选");
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "取消");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");

  // 5) 导入弹窗初始 0 错误槽、导入中锁定复选框与主按钮，失败时解除锁定并按需挂载 alert
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] [role="checkbox"][aria-label="选择导入 my-skill"]\'))');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "Skill 导入弹窗初始不得渲染空错误占位");
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"));
    btn.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.rejectImport)");
  const duringSkillImport = await sharedBrowser.cdp.eval(`(() => {
    const cb = document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 my-skill"]');
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("正在导入"));
    return {
      cbDisabled: cb?.getAttribute("aria-disabled") === "true" || cb?.hasAttribute("disabled"),
      hasBusyBtn: Boolean(btn),
    };
  })()`);
  assert.equal(duringSkillImport.cbDisabled, true, "Skill 导入期间必须禁用列表复选框");
  assert.equal(duringSkillImport.hasBusyBtn, true, "Skill 导入期间按钮应进入忙态");

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.rejectImport()");
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"] [role="alert"]\')?.textContent || "").includes("导入 Skill 失败测试")');
  const afterSkillImportFail = await sharedBrowser.cdp.eval(`(() => {
    const cb = document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 my-skill"]');
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"));
    return {
      alertCount: document.querySelectorAll('[role="dialog"] [role="alert"]').length,
      cbEnabled: cb?.getAttribute("aria-disabled") !== "true" && !cb?.hasAttribute("disabled"),
      btnEnabled: Boolean(btn && !btn.disabled),
    };
  })()`);
  assert.equal(afterSkillImportFail.alertCount, 1, "Skill 导入失败后应按需挂载错误槽");
  assert.equal(afterSkillImportFail.cbEnabled, true, "Skill 导入失败后复选框必须解除禁用");
  assert.equal(afterSkillImportFail.btnEnabled, true, "Skill 导入失败后导入按钮必须解除禁用");
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "取消");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");

  // 6) 两种空态图标均统一为 skillCard（M8.5 6V5）且不含旧 puzzle 图标，以及卸载中止隔离不产生运行时异常
  for (const emptyCase of [
    { label: "无 Skill 空态", instances: LOCAL_3, skills: [], expectedTitle: "还没有统一纳管的 Skill" },
    { label: "无可用实例空态", instances: [], skills: [], expectedTitle: "暂无可同步的会话实例" },
  ]) {
    await mountSettingsIslandInBrowser(sharedBrowser, {
      initialPage: "skills",
      apiHandlerSource: `async () => ({
        ok: true,
        snapshotSeq: 1,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: ${JSON.stringify(emptyCase.instances)},
        skills: ${JSON.stringify(emptyCase.skills)},
        discovered: [],
      })`,
    });
    await sharedBrowser.waitFor(`(document.body.textContent || "").includes(${JSON.stringify(emptyCase.expectedTitle)})`);
    const iconPath = await sharedBrowser.cdp.eval(`(() => {
      const card = document.querySelector('[data-testid="settings-section-skill"] [data-workspace-surface="card"]');
      const paths = [...(card?.querySelectorAll("svg path") || [])].map(p => p.getAttribute("d") || "");
      return paths.join(" | ");
    })()`);
    assert.ok(iconPath.includes("M8.5 6V5"), `${emptyCase.label}必须使用 skillCard 双层技能卡图标`);
    assert.equal(iconPath.includes("m8 1.75 5.5 3.18"), false, `${emptyCase.label}不得使用旧立方体/拼图图标`);
  }

  // 7) 悬停预读后立即卸载页面（中止隔离），迟到 read 响应不得抛出 runtimeErrors
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "general",
    apiHandlerSource: `async (path, body) => {
      if (path === "/api/settings/skills" && body?.action === "read") {
        return new Promise(resolve => {
          window.__SETTINGS_TEST__.pendingResolvers.lateRead = () => resolve({
            ok: true,
            snapshotSeq: 1,
            desktopManagement: true,
            remoteMasked: false,
            readOnly: false,
            instances: ${JSON.stringify(LOCAL_3)},
            skills: [],
            discovered: [],
          });
        });
      }
      return { ok: true };
    }`,
  });
  await sharedBrowser.cdp.eval(`(() => {
    const nav = document.querySelector('[data-testid="settings-nav-skills"]');
    nav.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    nav.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.lateRead)");
  await sharedBrowser.cdp.eval("window.__ISLAND__.unmount()");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.lateRead()");
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(await sharedBrowser.cdp.eval("window.__ISLAND__.runtimeErrors"), [], "卸载中止隔离后迟到响应不得产生未捕获异常");
});

test("Skills 行级更多菜单、toggleBatch、静默成功策略、异常通知与跨实例并发防回滚", async () => {
  const partialSkill = {
    id: "root-cause",
    name: "Root Cause",
    enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allOnSkill = {
    id: "all-on",
    name: "All On",
    enabled: { "codex:local": true, "claude:local": true, "antigravity:local": true, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allOffSkill = {
    id: "all-off",
    name: "All Off",
    enabled: { "codex:local": false, "claude:local": false, "antigravity:local": false, "claude:wsl:u": false, "antigravity:wsl:d": true },
  };

  assert.deepEqual(
    bulkToggleTargetInstances(partialSkill, MULTI_5, true).map(i => i.id),
    ["claude:local", "antigravity:local"],
  );
  assert.deepEqual(
    bulkToggleTargetInstances(partialSkill, MULTI_5, false).map(i => i.id),
    ["codex:local", "claude:wsl:u"],
  );
  assert.deepEqual(bulkToggleTargetInstances(allOnSkill, MULTI_5, true), []);
  assert.equal(bulkToggleTargetInstances(allOnSkill, MULTI_5, false).length, 4);
  assert.equal(bulkToggleTargetInstances(allOffSkill, MULTI_5, true).length, 4);
  assert.deepEqual(bulkToggleTargetInstances(allOffSkill, MULTI_5, false), []);

  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    apiHandlerSource: `async (_path, body) => {
      const state = window.__SETTINGS_TEST__;
      state.seq ||= 10;
      state.mode ||= "ok";
      state.skills ||= ${JSON.stringify([partialSkill, allOnSkill, allOffSkill])};
      const snap = (seq = state.seq, extra = {}) => ({
        ok: true,
        snapshotSeq: seq,
        registryRevision: "reg-" + seq,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: ${JSON.stringify(MULTI_5)}.map(i => ({ ...i, revision: "rev-" + i.id + "-" + seq })),
        skills: structuredClone(state.skills),
        discovered: [],
        ...extra,
      });
      if (body?.action === "read") {
        if (state.mode === "read-fail") throw new Error("读取异常");
        return snap(body.force ? 5 : state.seq);
      }
      if (body?.action === "toggleBatch") {
        if (state.mode === "batch-fail") throw new Error("批量请求失败");
        if (state.mode === "batch-partial") {
          return snap(++state.seq, { batchReport: { succeeded: ["claude:local"], failed: [{ instanceId: "antigravity:local", message: "同步失败" }] } });
        }
        const target = state.skills.find(s => s.id === body.id);
        for (const t of body.targets || []) target.enabled[t.instanceId] = Boolean(body.enabled);
        return snap(++state.seq, { batchReport: { succeeded: (body.targets || []).map(t => t.instanceId), failed: [] } });
      }
      if (body?.action === "toggle") {
        if (state.mode === "toggle-fail") throw new Error("单格切换异常");
        if (state.mode === "toggle-conflict") {
          throw Object.assign(new Error("目录已在外部变化"), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
        }
        if (state.mode === "race" && body.instanceId === "codex:local") {
          const oldSeq = state.seq;
          return new Promise(resolve => {
            state.pendingResolvers.codex = () => {
              const staleSkills = structuredClone(state.skills);
              const target = staleSkills.find(s => s.id === body.id);
              target.enabled[body.instanceId] = Boolean(body.enabled);
              resolve(snap(oldSeq, { skills: staleSkills }));
            };
          });
        }
        if (state.mode === "race" && body.instanceId === "claude:wsl:u") {
          return new Promise(resolve => {
            state.pendingResolvers.wsl = () => {
              const target = state.skills.find(s => s.id === body.id);
              target.enabled[body.instanceId] = Boolean(body.enabled);
              state.seq += 5;
              resolve(snap(state.seq));
            };
          });
        }
        const target = state.skills.find(s => s.id === body.id);
        target.enabled[body.instanceId] = Boolean(body.enabled);
        return snap(++state.seq);
      }
      if (body?.action === "delete") {
        if (state.mode === "delete-fail") throw new Error("删除失败");
        state.skills = state.skills.filter(s => s.id !== body.id);
        return snap(++state.seq, state.mode === "delete-partial" ? { syncReport: { failed: ["codex:local"] } } : {});
      }
      return snap(state.seq);
    }`,
  });

  await sharedBrowser.waitFor("Boolean(document.querySelector('button[aria-label=\"Root Cause 更多操作\"]'))");

  // 1) 更多菜单顺序与禁用态
  await browserAssertBulkMoreMenuStates(sharedBrowser, { partialLabel: "Root Cause", allOnLabel: "All On", allOffLabel: "All Off" });

  // 2) 全开/全关调用 toggleBatch、正常单格/正常删除均静默成功（无信息通知）且刷新输入区 skillCatalog
  await browserClickRowMenuAction(sharedBrowser, "Root Cause", "在全部实例开启");
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.requests.some(r => r.body?.action === "toggleBatch" && r.body?.enabled === true)');
  const enableBatch = await sharedBrowser.cdp.eval(
    'window.__SETTINGS_TEST__.requests.find(r => r.body?.action === "toggleBatch" && r.body?.enabled === true).body',
  );
  assert.deepEqual(
    enableBatch.targets.map(t => t.instanceId),
    ["claude:local", "antigravity:local"],
  );
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常批量开启不得弹出信息通知");
  assert.ok(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.hostCalls.some(c => c.kind === "refreshSkillCatalog")'),
    "Skills 写操作成功后应刷新输入区 skillCatalog",
  );

  // 点击「从全部实例关闭」端到端发起 toggleBatch(enabled: false)
  await browserClickRowMenuAction(sharedBrowser, "All On", "从全部实例关闭");
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.requests.some(r => r.body?.action === "toggleBatch" && r.body?.enabled === false)');
  const disableBatch = await sharedBrowser.cdp.eval(
    'window.__SETTINGS_TEST__.requests.find(r => r.body?.action === "toggleBatch" && r.body?.enabled === false).body',
  );
  assert.equal(disableBatch.id, "all-on");
  assert.equal(disableBatch.enabled, false);
  assert.deepEqual(
    disableBatch.targets.map(t => t.instanceId),
    ["codex:local", "claude:local", "antigravity:local", "claude:wsl:u"],
  );
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常批量关闭不得弹出信息通知");

  // 正常单格切换静默成功（0 通知）
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "开启 All Off"]);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="checkbox"][aria-label*="Codex"][aria-label*="关闭 All Off"]\'))');
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常单格切换 Skill 不得弹出信息通知");

  // 正常删除 Skill 静默成功（0 通知）
  await browserClickRowMenuAction(sharedBrowser, "All Off", "删除 Skill");
  await sharedBrowser.waitFor(
    'Boolean([...document.querySelectorAll(\'[role="alertdialog"] button, [role="dialog"] button\')].find(b => (b.textContent || "").trim() === "删除"))',
  );
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "删除");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('button[aria-label=\"All Off 更多操作\"]')");
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常删除 Skill 不得弹出信息通知");

  // 3) 跨实例并发单格切换 + 在途期间忽略 skillsChanged 广播 + 陈旧 seq 不回滚较新 seq + 校验双复选框最终态
  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "race"');
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 Root Cause"]);
  await browserClickMatrixCheckbox(sharedBrowser, ["Ubuntu", "关闭 Root Cause"]);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.codex && window.__SETTINGS_TEST__.pendingResolvers.wsl)");

  const readsDuringPending = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ skillsChanged: true })");
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length'),
    readsDuringPending,
    "在途写入期间收到 skillsChanged 广播不得触发重读",
  );

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.wsl()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="checkbox"][aria-label*="Ubuntu"][aria-label*="开启 Root Cause"]\'))');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.codex()");
  await new Promise(r => setTimeout(r, 80));
  const afterSkillRace = await sharedBrowser.cdp.eval(`(() => ({
    codexChecked: document.querySelector('[role="checkbox"][aria-label*="Codex"][aria-label*="Root Cause"]')?.getAttribute("aria-checked"),
    wslChecked: document.querySelector('[role="checkbox"][aria-label*="Ubuntu"][aria-label*="Root Cause"]')?.getAttribute("aria-checked"),
  }))()`);
  assert.equal(afterSkillRace.codexChecked, "true", "较旧 snapshotSeq 响应不得回滚较新 seq");
  assert.equal(afterSkillRace.wslChecked, "false", "较新 seq 响应的 Ubuntu 关闭态必须保留");

  // 4) 全部 7 类异常路径弹出 danger toast：toggle-fail / batch-partial / batch-fail / delete-fail / delete-partial / read-fail / toggle-conflict
  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "toggle-fail"');
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 Root Cause"]);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("单格切换异常"))');
  assert.equal(await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("单格切换异常"))'), true);

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "batch-partial"');
  await browserClickRowMenuAction(sharedBrowser, "All On", "在全部实例开启");
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("同步失败"))');
  assert.equal(await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("同步失败"))'), true);

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "batch-fail"');
  await browserClickRowMenuAction(sharedBrowser, "All On", "在全部实例开启");
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("批量请求失败"))');
  assert.equal(await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("批量请求失败"))'), true);

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "delete-fail"');
  await browserClickRowMenuAction(sharedBrowser, "All On", "删除 Skill");
  await sharedBrowser.waitFor(
    'Boolean([...document.querySelectorAll(\'[role="alertdialog"] button, [role="dialog"] button\')].find(b => (b.textContent || "").trim() === "删除"))',
  );
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "删除");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("删除失败"))');
  assert.equal(await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("删除失败"))'), true);

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "delete-partial"');
  await browserClickRowMenuAction(sharedBrowser, "All On", "删除 Skill");
  await sharedBrowser.waitFor(
    'Boolean([...document.querySelectorAll(\'[role="alertdialog"] button, [role="dialog"] button\')].find(b => (b.textContent || "").trim() === "删除"))',
  );
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "删除");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('button[aria-label=\"All On 更多操作\"]')");
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("1 个实例同步失败"))'),
    true,
  );

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "read-fail"');
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "重新读取");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("读取异常"))');
  assert.equal(await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("读取异常"))'), true);

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "toggle-conflict"');
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 Root Cause"]);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("目录已在外部变化"))');
  const conflictMenu = await browserOpenRowMoreMenu(sharedBrowser, "Root Cause");
  assert.equal(conflictMenu.find(i => i.label === "在全部实例开启")?.disabled, true);
  assert.equal(conflictMenu.find(i => i.label === "从全部实例关闭")?.disabled, true);
  await browserCloseOpenMenu(sharedBrowser);

  // 冲突锁定态下收到 skillsChanged 广播同样不得触发静默重读
  const readsInConflict = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ skillsChanged: true })");
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length'),
    readsInConflict,
    "冲突锁定态下收到 skillsChanged 广播不得触发静默重读",
  );

  await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.mode = "ok"');
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "重新读取");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read" && r.body?.force === true).length >= 2');
  await new Promise(r => setTimeout(r, 80));
  const recoveredMenu = await browserOpenRowMoreMenu(sharedBrowser, "Root Cause");
  assert.equal(recoveredMenu.find(i => i.label === "从全部实例关闭")?.disabled, false, "强制重新读取后应清除冲突锁");
  await browserCloseOpenMenu(sharedBrowser);

  const allToasts = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()");
  assert.ok(allToasts.length >= 7 && allToasts.every(t => t.variant === "danger"), "Skills 设置页弹出的通知必须全部为异常通知");
});
