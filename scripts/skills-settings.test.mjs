import assert from "node:assert/strict";
import path from "node:path";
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
import { findCalls, getMemberPath, hasAstNode, parseTsxFile } from "./harness-ast.mjs";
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
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭");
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

const authControllerMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
const { createAuthController } = authControllerMod;
const { createReceiptStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const { createThreadLiveStore } = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");

async function mountWorkspaceLoginInBrowser(browser, { android = false, apiHandlerSource }) {
  await browser.reset();
  await browser.cdp.eval(`(async () => {
    // 清理共享浏览器标签页前序 401/登出残留的 sessionStorage（如 elves-auth-required），确保独立登录与恢复场景隔离启动。
    sessionStorage.clear();
    const preExisting = new Set([...document.querySelectorAll("[data-toast-id]")].map(el => (el.getAttribute("data-toast-id") || "") + "|" + (el.textContent || "").trim()));
    const apiHandler = (${apiHandlerSource});
    const requests = [];
    const platformMessages = [];
    const recordedToasts = [];
    const captureToasts = () => {
      for (const el of document.querySelectorAll("[data-toast-id]")) {
        const text = (el.textContent || "").trim();
        const variant = el.getAttribute("data-variant") || "";
        const id = el.getAttribute("data-toast-id") || "";
        if (!text || preExisting.has(id + "|" + text)) continue;
        if (!recordedToasts.some(t => t.id === id && t.text === text)) recordedToasts.push({ id, variant, text });
      }
    };
    new MutationObserver(captureToasts).observe(document.body, { childList: true, subtree: true, characterData: true });
    window.__LOGIN_TEST__ = {
      requests,
      platformMessages,
      pendingResolvers: {},
      getToasts: () => {
        captureToasts();
        return recordedToasts.slice();
      },
    };
    await window.__ISLAND__.mount("workspace-root", {
      hostDeps: {
        hostApi: async (path, body, _method, signal) => {
          requests.push({ path, body: body ? structuredClone(body) : null });
          return apiHandler(path, body, signal);
        },
        platform: {
          isElvesClient: () => false,
          isAndroidContainer: () => ${Boolean(android)},
          postPlatformMessage: event => platformMessages.push(event),
        },
      },
    });
  })()`);
}

// LP-0672（旧位置 assets/harness/features/session/login.js:186,191-226；旧用例 01-navigation-settings.case.mjs）
test("[LP-0672] 远程登录页副标题、错误提示预留高度不挤压布局与显示/隐藏密钥按钮保留光标选区", async () => {
  await mountWorkspaceLoginInBrowser(sharedBrowser, {
    apiHandlerSource: `async path => {
      if (path === "/api/session") throw Object.assign(new Error("未授权"), { code: 401 });
      if (path === "/api/login-status") return { loginLocked: false };
      return { ok: true };
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('elves-access-key'))");

  const subtitle = await sharedBrowser.cdp.eval(`document.querySelector('header p')?.textContent?.trim() || ""`);
  assert.equal(subtitle, "输入访问密钥，继续使用你的会话。", "登录页副标题须移除 Codex 单一指代并与 Android 保持一致");

  const measureRects = () =>
    sharedBrowser.cdp.eval(`(() => {
      const top = sel => document.querySelector(sel)?.getBoundingClientRect().top ?? null;
      return {
        headerTop: top("header"),
        inputTop: top("#elves-access-key"),
        submitTop: top("#elves-login-submit"),
        statusTop: top("#pair-status"),
        helpTop: top("details"),
        hintHidden: document.getElementById("elves-login-hint")?.hidden ?? null,
        hintText: document.getElementById("elves-login-hint")?.textContent?.trim() || "",
      };
    })()`);

  const beforeErrorRects = await measureRects();
  assert.equal(beforeErrorRects.hintHidden, false, "提示槽位应始终占位，不使用 hidden 切换引发跳动");
  assert.equal(beforeErrorRects.hintText, "");

  await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    window.__ISLAND__.setReactInputValue(input, "short");
    document.getElementById("elves-login-submit").click();
  })()`);
  await sharedBrowser.waitFor(`(document.getElementById("elves-login-hint")?.textContent || "").includes("8–256")`);
  const withErrorRects = await measureRects();
  assert.equal(withErrorRects.headerTop, beforeErrorRects.headerTop, "校验错误提示出现时标题位置不得上移");
  assert.equal(withErrorRects.inputTop, beforeErrorRects.inputTop, "校验错误提示出现时输入框位置不得偏移");
  assert.equal(withErrorRects.submitTop, beforeErrorRects.submitTop, "校验错误提示出现时主按钮位置不得下移");
  assert.equal(withErrorRects.statusTop, beforeErrorRects.statusTop, "校验错误提示出现时状态文字位置不得下移");
  assert.equal(withErrorRects.helpTop, beforeErrorRects.helpTop, "校验错误提示出现时帮助折叠栏位置不得下移");

  await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    window.__ISLAND__.setReactInputValue(input, "abcdefgh123456");
    input.focus();
    input.setSelectionRange(2, 6);
  })()`);
  await sharedBrowser.waitFor(`!document.querySelector('button[aria-label="显示密钥"]')?.disabled`);
  await sharedBrowser.cdp.eval(`document.querySelector('button[aria-label="显示密钥"]').click()`);
  await sharedBrowser.waitFor(`document.getElementById("elves-access-key")?.type === "text"`);
  const afterShow = await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    const btn = document.querySelector('button[aria-controls="elves-access-key"]');
    return {
      type: input.type,
      focused: document.activeElement === input,
      start: input.selectionStart,
      end: input.selectionEnd,
      ariaLabel: btn?.getAttribute("aria-label"),
      title: btn?.getAttribute("title"),
    };
  })()`);
  assert.equal(afterShow.type, "text");
  assert.equal(afterShow.focused, true, "切换显示密钥后输入框应保持聚焦");
  assert.equal(afterShow.start, 2, "切换为明文后 selectionStart 必须保留原值 2");
  assert.equal(afterShow.end, 6, "切换为明文后 selectionEnd 必须保留原值 6");
  assert.equal(afterShow.ariaLabel, "隐藏密钥");
  assert.equal(afterShow.title, "隐藏密钥");

  await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    input.setSelectionRange(3, 8);
    document.querySelector('button[aria-label="隐藏密钥"]').click();
  })()`);
  await sharedBrowser.waitFor(`document.getElementById("elves-access-key")?.type === "password"`);
  const afterHide = await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    const btn = document.querySelector('button[aria-controls="elves-access-key"]');
    return {
      start: input.selectionStart,
      end: input.selectionEnd,
      ariaLabel: btn?.getAttribute("aria-label"),
      title: btn?.getAttribute("title"),
    };
  })()`);
  assert.equal(afterHide.start, 3, "切回密文后 selectionStart 必须保留原值 3");
  assert.equal(afterHide.end, 8, "切回密文后 selectionEnd 必须保留原值 8");
  assert.equal(afterHide.ariaLabel, "显示密钥");
  assert.equal(afterHide.title, "显示密钥");
});

// LP-0673（旧位置 assets/harness/features/session/login.js:246-248,305-463；旧用例 01-navigation-settings.case.mjs / cross-device-recovery-audit.test.mjs）
test("[LP-0673] 粘贴原位替换、#pair-status 分阶段状态、已验证但会话读取失败停留表单与 pagehide/pageshow 轮询", async () => {
  // 1) authController：/api/connect 成功但 /api/session 失败时保持 unauthenticated + authenticated=true + statusMessage，再次提交跳过 /api/connect
  let connectCalls = 0;
  let sessionCalls = 0;
  const auth = createAuthController({
    receiptStore: createReceiptStore(),
    threadLiveStore: createThreadLiveStore(),
    transport: {
      isElvesClient: () => false,
      requestJson: async path => {
        if (path === "/api/connect") {
          connectCalls += 1;
          return { ok: true };
        }
        if (path === "/api/session") {
          sessionCalls += 1;
          if (sessionCalls === 1) throw Object.assign(new Error("会话加载失败"), { code: 503 });
          return { device: { id: "remote-1", createdAtMs: 100 }, capabilities: {} };
        }
        return { ok: true };
      },
    },
  });
  const phases = [];
  auth.subscribe(st => phases.push({ phase: st.phase, authenticated: st.authenticated, statusMessage: st.statusMessage, errorMessage: st.errorMessage }));
  await assert.rejects(() => auth.loginWithAccessKey("valid-access-key-123"), /会话加载失败/);
  assert.equal(connectCalls, 1);
  assert.equal(auth.getState().authenticated, true, "/api/connect 成功后 authenticated 必须保持 true");
  assert.equal(auth.getState().phase, "unauthenticated", "/api/connect 成功但 /api/session 失败须停留在登录表单，不得跳转 connection_error");
  assert.equal(auth.getState().statusMessage, "密钥已验证，可重新加载，无需再次输入。", "须展示已验证可重载状态文案");
  assert.ok(
    phases.some(p => p.statusMessage === "正在验证访问密钥…"),
    "提交期间应先展示「正在验证访问密钥…」",
  );
  assert.ok(
    phases.some(p => p.statusMessage === "密钥已验证，正在加载会话…"),
    "验证通过后应展示「密钥已验证，正在加载会话…」",
  );

  await auth.loginWithAccessKey("");
  assert.equal(connectCalls, 1, "已验证后重新加载会话必须跳过 /api/connect");
  assert.equal(auth.getState().phase, "connected");
  auth.dispose();

  // 1b) 非安全上下文（无 crypto.randomUUID）+ 非 UUID transport.randomId + 污染缓存自愈 + HTTP 400 真实文案透传
  const uuidV4Re = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const makeMemStorage = (seed = {}) => {
    const map = new Map(Object.entries(seed));
    return {
      getItem: k => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: k => map.delete(k),
    };
  };
  const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const boundGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
  try {
    Object.defineProperty(globalThis, "crypto", { value: { getRandomValues: boundGetRandomValues }, configurable: true });
    const pollutedStorage = makeMemStorage({ "elves-remote-login-client-id": "elv-m5polluted-9x7y3z" });
    const connectBodies = [];
    const authHttp = createAuthController({
      receiptStore: createReceiptStore(),
      threadLiveStore: createThreadLiveStore(),
      clientIdStorage: pollutedStorage,
      transport: {
        isElvesClient: () => false,
        randomId: () => "elv-non-uuid-idempotency-key",
        requestJson: async (path, body) => {
          if (path === "/api/connect") {
            connectBodies.push(body);
            return { ok: true };
          }
          if (path === "/api/session") return { device: { id: "remote-http-1", createdAtMs: 200 }, capabilities: {} };
          return { ok: true };
        },
      },
    });
    await authHttp.loginWithAccessKey("valid-access-key-123");
    assert.equal(connectBodies.length, 1);
    assert.match(String(connectBodies[0]?.clientId || ""), uuidV4Re, "非安全 HTTP 下 /api/connect 必须提交合法 UUID v4 而非幂等键");
    assert.equal(pollutedStorage.getItem("elves-login-client-id"), connectBodies[0].clientId);
    assert.equal(pollutedStorage.getItem("elves-remote-login-client-id"), null, "被污染的旧键必须清除");
    authHttp.dispose();

    // HTTP 400 保留服务端具体错误文案，仅 401 映射为密钥错误；已验证后 /api/session 401 经真实 RuntimeTransport.onUnauthorized 仍保留「授权未生效」
    const [{ createFetchRuntimeTransport }, { randomId }] = await Promise.all([
      importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/runtimeTransport.ts"),
      importWorkspaceModule("apps/elves-workspace/src/protocol/core/util.ts"),
    ]);
    const errStorage = makeMemStorage();
    let mode = "400";
    let authErr = null;
    const realRt = createFetchRuntimeTransport({
      baseUrl: "http://127.0.0.1:1",
      remoteRequestFn: null,
      remoteRaceReadFn: null,
      beginPwaForegroundWork: () => () => {},
      receiveDiagnosticRequest: () => {},
      fetchImpl: async url => {
        const s = String(url);
        if (s.includes("/api/connect")) {
          if (mode === "400") {
            return new Response(JSON.stringify({ ok: false, message: "客户端标识无效，请刷新页面后重试" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (mode === "401") {
            return new Response(JSON.stringify({ ok: false, message: "访问密钥不正确" }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (s.includes("/api/session")) {
          return new Response(JSON.stringify({ ok: false, message: "未授权" }), { status: 401, headers: { "Content-Type": "application/json" } });
        }
        if (s.includes("/api/login-status")) {
          return new Response(JSON.stringify({ ok: true, loginLocked: false }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
      onUnauthorized: err => void authErr?.handleUnauthorized(err),
    });
    authErr = createAuthController({
      receiptStore: createReceiptStore(),
      threadLiveStore: createThreadLiveStore(),
      clientIdStorage: errStorage,
      transport: {
        isElvesClient: () => false,
        requestJson: (p, body, opts) => realRt.request(p, { method: body === undefined ? "GET" : "POST", body, ...opts }),
      },
    });
    await assert.rejects(() => authErr.loginWithAccessKey("valid-access-key-123"));
    assert.equal(authErr.getState().errorMessage, "客户端标识无效，请刷新页面后重试", "HTTP 400 必须透出服务端文案，不得误报访问密钥错误");
    mode = "401";
    await assert.rejects(() => authErr.loginWithAccessKey("valid-access-key-123"));
    assert.equal(authErr.getState().errorMessage, "访问密钥错误，请重试。", "未认证 HTTP 401 须继续提示访问密钥错误");
    mode = "session-401";
    await assert.rejects(() => authErr.loginWithAccessKey("valid-access-key-123"));
    await flushMicrotasks();
    assert.equal(
      authErr.getState().errorMessage,
      "授权未生效，请重新输入访问密钥。",
      "经生产 RuntimeTransport.onUnauthorized 时，/api/connect 200 后 /api/session 401 仍须保留「授权未生效」提示",
    );
    assert.equal(authErr.getState().authenticated, false);
    // 非锁定态复核 /api/login-status 不得误清空当前登录错误文案
    await authErr.checkLoginStatus();
    assert.equal(authErr.getState().errorMessage, "授权未生效，请重新输入访问密钥。");
    authErr.dispose();

    // 本机桌面客户端构造不得向 clientIdStorage 写入无用远程标识
    const nativeStorage = makeMemStorage();
    const authNative = createAuthController({
      receiptStore: createReceiptStore(),
      threadLiveStore: createThreadLiveStore(),
      clientIdStorage: nativeStorage,
      transport: { isElvesClient: () => true, requestJson: async () => ({ ok: true }) },
    });
    assert.equal(authNative.getState().clientId, "");
    assert.equal(nativeStorage.getItem("elves-login-client-id"), null, "本机桌面客户端启动不得写入远程 clientId 缓存");
    authNative.dispose();

    // 极端异常：crypto.getRandomValues 抛错或 crypto 缺失时，远程 clientId 降级空串且 randomId 不崩溃
    for (const badCrypto of [
      undefined,
      {
        getRandomValues() {
          throw new Error("getRandomValues unavailable");
        },
      },
    ]) {
      Object.defineProperty(globalThis, "crypto", { value: badCrypto, configurable: true });
      assert.ok(typeof randomId() === "string" && randomId().length > 0, "randomId 在 crypto 缺失或抛错时须安全降级");
      const noCryptoBodies = [];
      const authNoCrypto = createAuthController({
        receiptStore: createReceiptStore(),
        threadLiveStore: createThreadLiveStore(),
        clientIdStorage: makeMemStorage(),
        transport: {
          isElvesClient: () => false,
          randomId: () => "elv-fallback-id",
          requestJson: async (path, body) => {
            if (path === "/api/connect") {
              noCryptoBodies.push(body);
              return { ok: true };
            }
            if (path === "/api/session") return { device: { id: "remote-nocrypto", createdAtMs: 300 }, capabilities: {} };
            return { ok: true };
          },
        },
      });
      await authNoCrypto.loginWithAccessKey("valid-access-key-123");
      assert.equal(noCryptoBodies[0]?.clientId, "", "Web Crypto 不可用或抛错时 clientId 须降级空串，绝不崩溃或发送非 UUID");
      authNoCrypto.dispose();
    }

    // 受限 WebView（localStorage getter 抛 SecurityError）下 receiptStore 持久化水合不得抛错阻断登录后进工作区
    const origLsDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    try {
      Object.defineProperty(globalThis, "localStorage", {
        get() {
          throw new DOMException("Access is denied", "SecurityError");
        },
        configurable: true,
      });
      const restrictedReceipts = createReceiptStore();
      assert.equal(restrictedReceipts.getState().hydratePersistedPending("scope-restricted"), 0);
    } finally {
      if (origLsDesc) Object.defineProperty(globalThis, "localStorage", origLsDesc);
      else delete globalThis.localStorage;
    }
  } finally {
    if (origCryptoDesc) Object.defineProperty(globalThis, "crypto", origCryptoDesc);
  }

  // 2) 真实浏览器：粘贴原位替换、空粘贴/多行粘贴、#pair-status、/api/login-status 首次检查与 pagehide/pageshow
  await mountWorkspaceLoginInBrowser(sharedBrowser, {
    apiHandlerSource: `async (path, body) => {
      const s = window.__LOGIN_TEST__;
      s.statusCalls = (s.statusCalls || 0) + (path === "/api/login-status" ? 1 : 0);
      if (path === "/api/session") {
        if (s.sessionGate) return new Promise((resolve, reject) => { s.pendingResolvers.session = { resolve, reject }; });
        throw Object.assign(new Error("未授权"), { code: 401 });
      }
      if (path === "/api/login-status") return { loginLocked: Boolean(s.mockLocked) };
      if (path === "/api/connect") {
        s.connectCount = (s.connectCount || 0) + 1;
        return new Promise((resolve, reject) => { s.pendingResolvers.connect = { resolve, reject }; });
      }
      return { ok: true };
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('elves-access-key'))");
  await sharedBrowser.waitFor("window.__LOGIN_TEST__.statusCalls >= 1");

  // 粘贴选区原位替换 + 空粘贴阻止默认 + 多行报错
  const pasteResult = await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    window.__ISLAND__.setReactInputValue(input, "ab--efgh1234");
    input.focus();
    input.setSelectionRange(2, 4);
    const makePaste = text => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { getData: () => text } });
      input.dispatchEvent(ev);
      return ev.defaultPrevented;
    };
    const replacedPrevented = makePaste("CD");
    return { replacedPrevented };
  })()`);
  assert.equal(pasteResult.replacedPrevented, true);
  await sharedBrowser.waitFor(`document.getElementById("elves-access-key")?.value === "abCDefgh1234"`);
  assert.equal(await sharedBrowser.cdp.eval(`document.getElementById("elves-access-key").value`), "abCDefgh1234", "粘贴必须按当前选区原位替换而非整框覆盖");

  const blankAndMultiline = await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    const blankEv = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(blankEv, "clipboardData", { value: { getData: () => "   " } });
    input.dispatchEvent(blankEv);
    const multiEv = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(multiEv, "clipboardData", { value: { getData: () => "line1\\nline2" } });
    input.dispatchEvent(multiEv);
    return { blankPrevented: blankEv.defaultPrevented, multiPrevented: multiEv.defaultPrevented };
  })()`);
  assert.equal(blankAndMultiline.blankPrevented, true, "空粘贴也须阻止默认行为");
  assert.equal(blankAndMultiline.multiPrevented, true);
  await sharedBrowser.waitFor(`(document.getElementById("elves-login-hint")?.textContent || "").includes("访问密钥错误，请重试。")`);

  // 提交并核对 #pair-status 三阶段文案
  await sharedBrowser.cdp.eval(`(() => {
    const input = document.getElementById("elves-access-key");
    window.__ISLAND__.setReactInputValue(input, "valid-key-123456");
    window.__LOGIN_TEST__.sessionGate = true;
    document.getElementById("elves-login-submit").click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__LOGIN_TEST__.pendingResolvers.connect)");
  assert.equal(await sharedBrowser.cdp.eval(`document.getElementById("pair-status")?.textContent?.trim()`), "正在验证访问密钥…");

  await sharedBrowser.cdp.eval(`window.__LOGIN_TEST__.pendingResolvers.connect.resolve({ ok: true })`);
  await sharedBrowser.waitFor("Boolean(window.__LOGIN_TEST__.pendingResolvers.session)");
  assert.equal(await sharedBrowser.cdp.eval(`document.getElementById("pair-status")?.textContent?.trim()`), "密钥已验证，正在加载会话…");
  assert.equal(await sharedBrowser.cdp.eval(`document.getElementById("elves-access-key")?.value`), "", "/api/connect 成功后须立即清空输入框");

  await sharedBrowser.cdp.eval(`window.__LOGIN_TEST__.pendingResolvers.session.reject(Object.assign(new Error("会话暂不可用"), { code: 503 }))`);
  await sharedBrowser.waitFor(`document.getElementById("pair-status")?.textContent?.includes("无需再次输入")`);
  assert.equal(await sharedBrowser.cdp.eval(`document.getElementById("pair-status")?.textContent?.trim()`), "密钥已验证，可重新加载，无需再次输入。");
  assert.equal(await sharedBrowser.cdp.eval(`document.getElementById("elves-login-submit")?.textContent?.trim()`), "重新加载会话");

  // pagehide/pageshow 恢复检查（重新挂载未登录页并模拟锁定态切回前台）
  await mountWorkspaceLoginInBrowser(sharedBrowser, {
    apiHandlerSource: `async path => {
      const s = window.__LOGIN_TEST__;
      if (path === "/api/session") throw Object.assign(new Error("未授权"), { code: 401 });
      if (path === "/api/login-status") {
        s.statusCalls = (s.statusCalls || 0) + 1;
        return { loginLocked: true };
      }
      return { ok: true };
    }`,
  });
  await sharedBrowser.waitFor(`document.getElementById("elves-login-submit")?.textContent?.includes("登录已锁定")`);
  const callsBeforePageShow = await sharedBrowser.cdp.eval("window.__LOGIN_TEST__.statusCalls");
  await sharedBrowser.cdp.eval(`(() => {
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pageshow"));
  })()`);
  await sharedBrowser.waitFor(`window.__LOGIN_TEST__.statusCalls > ${callsBeforePageShow}`);
});

// LP-0674（旧位置 assets/harness/features/session/login.js:695-753；旧用例 08-reconnect-side-drafts.case.mjs / cross-device-recovery-audit.test.mjs）
test("[LP-0674] 连接恢复页重试状态切换、401 跳登录页与断网离线退出容错及提示", async () => {
  // 1) authController：allowOfflineFallback=true 时 /api/logout 失败仍完成本地清理并返回 revoked=false；默认在线登出失败仍抛错（保留 LP-0730）
  const platformEvents = [];
  const receiptStore = createReceiptStore();
  const auth = createAuthController({
    receiptStore,
    threadLiveStore: createThreadLiveStore(),
    transport: {
      isElvesClient: () => false,
      postPlatformMessage: ev => platformEvents.push(ev),
      requestJson: async path => {
        if (path === "/api/session") return { device: { id: "dev-offline", createdAtMs: 1 } };
        if (path === "/api/logout") throw new TypeError("Failed to fetch");
        return { ok: true };
      },
    },
  });
  await auth.connectSession();
  await assert.rejects(() => auth.logout(), /Failed to fetch/, "在线登出默认失败时仍必须抛错（保留 LP-0730）");
  const offlineRes = await auth.logout({ allowOfflineFallback: true });
  assert.deepEqual(offlineRes, { revoked: false }, "断线恢复页离线退出失败时应返回 { revoked: false } 并继续本地退出");
  assert.equal(auth.getState().phase, "unauthenticated");
  assert.equal(auth.getState().authenticated, false);
  assert.ok(platformEvents.includes("logged-out"), "离线退出也必须派发 logged-out 事件");
  auth.dispose();

  // 2) 真实浏览器：首屏断网进入连接恢复页 → 先测 Android 离线退出不弹提示，再测非 Android 端重试状态切换与离线退出提示
  for (const android of [true, false]) {
    await mountWorkspaceLoginInBrowser(sharedBrowser, {
      android,
      apiHandlerSource: `async path => {
        const s = window.__LOGIN_TEST__;
        if (path === "/api/session") {
          s.sessionCalls = (s.sessionCalls || 0) + 1;
          if (s.sessionCalls === 1) throw new TypeError("Failed to fetch");
          return new Promise((resolve, reject) => { s.pendingResolvers.retry = { resolve, reject }; });
        }
        if (path === "/api/logout") throw new TypeError("Failed to fetch");
        if (path === "/api/login-status") return { loginLocked: false };
        return { ok: true };
      }`,
    });
    await sharedBrowser.waitFor(`(document.body.textContent || "").includes("无法连接服务，请检查网络和远程访问地址后重试。")`);

    if (!android) {
      await sharedBrowser.cdp.eval(`(() => {
        const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "重新连接");
        btn.click();
      })()`);
      await sharedBrowser.waitFor("Boolean(window.__LOGIN_TEST__.pendingResolvers.retry)");
      await sharedBrowser.waitFor(`(document.querySelector('main[role="status"] p')?.textContent || "").includes("正在连接远程服务…")`);
      assert.equal(
        await sharedBrowser.cdp.eval(`document.querySelector('main[role="status"] p')?.textContent?.trim()`),
        "正在连接远程服务…",
        "连接恢复页点击重试期间状态行必须切为「正在连接远程服务…」",
      );
      await sharedBrowser.cdp.eval(`window.__LOGIN_TEST__.pendingResolvers.retry.reject(new TypeError("Still offline"))`);
      await sharedBrowser.waitFor(
        `(document.querySelector('[role="alert"]')?.textContent || "").includes("无法连接服务") && (document.body.textContent || "").includes("设备授权仍保留")`,
      );
    }

    await sharedBrowser.cdp.eval(`(() => {
      const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "退出");
      btn.click();
    })()`);
    await sharedBrowser.waitFor(
      `Boolean([...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "退出"))`,
    );
    await sharedBrowser.cdp.eval(`(() => {
      const btn = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "退出");
      btn.click();
    })()`);
    await sharedBrowser.waitFor("Boolean(document.getElementById('elves-access-key'))");
    assert.ok(await sharedBrowser.cdp.eval(`window.__LOGIN_TEST__.platformMessages.includes("logged-out")`));
    if (!android) {
      await sharedBrowser.waitFor(`window.__LOGIN_TEST__.getToasts().some(t => t.text.includes("已退出本地会话；设备授权可在电脑端撤销。"))`, 2000);
    } else {
      await new Promise(r => setTimeout(r, 60));
    }
    const hasOfflineNotice = await sharedBrowser.cdp.eval(
      `window.__LOGIN_TEST__.getToasts().some(t => t.text.includes("已退出本地会话；设备授权可在电脑端撤销。"))`,
    );
    assert.equal(
      hasOfflineNotice,
      !android,
      android ? "Android 端离线退出不弹撤销提示" : "非 Android 端离线退出失败须提示「已退出本地会话；设备授权可在电脑端撤销。」",
    );
  }

  // 3) 真实浏览器：首屏 /api/session 返回 401 直跳登录页且不进入连接恢复页
  await mountWorkspaceLoginInBrowser(sharedBrowser, {
    android: false,
    apiHandlerSource: `async path => {
      const s = window.__LOGIN_TEST__;
      if (path === "/api/session") {
        s.sessionCalls = (s.sessionCalls || 0) + 1;
        throw Object.assign(new Error("未授权"), { code: 401 });
      }
      if (path === "/api/login-status") return { loginLocked: false };
      return { ok: true };
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('elves-access-key'))");
  assert.equal(
    await sharedBrowser.cdp.eval(`(document.body.textContent || "").includes("无法连接服务，请检查网络和远程访问地址后重试。")`),
    false,
    "401 鉴权失效必须直接跳转登录页，不得误入断线恢复页",
  );
  assert.ok((await sharedBrowser.cdp.eval(`window.__LOGIN_TEST__.sessionCalls`)) >= 1, "必须实际发起 /api/session 校验并收到 401");
});

// LP-0210（旧位置 assets/harness/ui/tooltip.js:42-69,265-386,418-423；旧用例 10-workspace-metrics-prosemirror.case.mjs:1470,1649）
test("[LP-0210] Tooltip 固定展开：滚动仍在可见区保留、滚出关闭、window.blur 不关闭、Esc 拦截传播与侧边悬停点定位", async () => {
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    apiHandlerSource: `async () => ({
      ok: true,
      snapshotSeq: 1,
      desktopManagement: true,
      remoteMasked: false,
      readOnly: false,
      instances: ${JSON.stringify(LOCAL_3)},
      skills: [{ id: "root-cause", name: "Root Cause", description: "排查根因", enabled: { "codex:local": true } }],
      discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-tooltip-pin-trigger]'))`);
  await sharedBrowser.cdp.eval(`document.querySelector('[data-tooltip-pin-trigger]').click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-tooltip-pinned="true"]'))`);

  // 1) Skills 页头同步说明开启了 dismissOnViewportChange（LP-0834 锁定设计）：window.blur 与滚动关闭富文本固定提示；
  //    而未开启 dismissOnViewportChange 的普通 pinOnClick（LP-0210）由 Tooltip.tsx 仅在 dismissOnViewportChange 为 true 时绑定 blur。
  await sharedBrowser.cdp.eval(`window.dispatchEvent(new Event("blur"))`);
  await sharedBrowser.waitFor(`!document.querySelector('[data-tooltip-pinned="true"]')`);
  const tooltipAst = parseTsxFile(path.resolve(import.meta.dirname, "../packages/elves-ui/src/primitives/Tooltip.tsx"));
  const hasGuardedBlurListener = hasAstNode(
    tooltipAst.program,
    node =>
      node.type === "IfStatement" &&
      getMemberPath(node.test) === "dismissOnViewportChange" &&
      findCalls(node.consequent, callee => Boolean(callee && callee.endsWith("addEventListener"))).some(call => {
        const eventArg = call.arguments?.[0];
        const listenerArg = call.arguments?.[1];
        return eventArg?.type === "Literal" && eventArg.value === "blur" && listenerArg?.type === "Identifier" && listenerArg.name === "onWindowBlur";
      }),
  );
  assert.equal(hasGuardedBlurListener, true, "LP-0210：Tooltip.tsx 仅可在 dismissOnViewportChange 为 true 时绑定 window blur");
  const hasViewportDismissBranch = hasAstNode(
    tooltipAst.program,
    node =>
      node.type === "IfStatement" &&
      getMemberPath(node.test) === "dismissOnViewportChange" &&
      findCalls(node.consequent, "dismiss").length > 0 &&
      Boolean(node.alternate && findCalls(node.alternate, "checkPinnedVisibility").length > 0),
  );
  assert.equal(hasViewportDismissBranch, true, "LP-0210：scroll/resize 须按 dismissOnViewportChange 区分直接关闭与可见性检查");

  // 2) 重新点击固定后，按 Escape 关闭并 preventDefault + stopPropagation（不冒泡到 document 冒泡监听）
  await sharedBrowser.cdp.eval(`document.querySelector('[data-tooltip-pin-trigger]').click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-tooltip-pinned="true"]'))`);
  const escCheck = await sharedBrowser.cdp.eval(`(() => {
    let bubbleReceived = false;
    const onBubble = () => { bubbleReceived = true; };
    document.addEventListener("keydown", onBubble);
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);
    document.removeEventListener("keydown", onBubble);
    return { defaultPrevented: ev.defaultPrevented, bubbleReceived };
  })()`);
  await sharedBrowser.waitFor(`!document.querySelector('[data-tooltip-pinned="true"]')`);
  assert.equal(escCheck.defaultPrevented, true, "pinOnClick 按 Escape 必须调用 preventDefault()");
  assert.equal(escCheck.bubbleReceived, false, "pinOnClick 按 Escape 必须调用 stopPropagation() 阻止穿透到侧边会话");

  // 4) 再次固定后模拟触发器滚出视口再触发滚动，必须关闭且 aria-expanded="false"
  await sharedBrowser.cdp.eval(`document.querySelector('[data-tooltip-pin-trigger]').click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-tooltip-pinned="true"]'))`);
  await sharedBrowser.cdp.eval(`(() => {
    const trigger = document.querySelector('[data-tooltip-pin-trigger]');
    trigger.getBoundingClientRect = () => ({ top: -100, bottom: -76, left: 10, right: 34, width: 24, height: 24 });
    document.dispatchEvent(new Event("scroll"));
  })()`);
  await sharedBrowser.waitFor(`!document.querySelector('[data-tooltip-pinned="true"]')`);
  assert.equal(await sharedBrowser.cdp.eval(`document.querySelector('[data-tooltip-pin-trigger]')?.getAttribute("aria-expanded")`), "false");

  // 5) 非统计侧边悬停（.conversation-pane--side）：鼠标在宽触发器右侧悬停，气泡必须按鼠标悬停点上方 6px 定位而非触发器几何中心
  const hoverTarget = await sharedBrowser.cdp.eval(`(() => {
    const host = document.getElementById("island-host");
    host.classList.add("conversation-pane--side");
    const desc = [...document.querySelectorAll('[data-testid="settings-section-skill"] tbody td div')].find(
      d => (d.textContent || "").trim() === "排查根因",
    );
    const r = desc?.getBoundingClientRect();
    return r ? { x: Math.round(r.right - 12), y: Math.round(r.top + r.height / 2), centerX: Math.round(r.left + r.width / 2), top: Math.round(r.top) } : null;
  })()`);
  assert.ok(hoverTarget, "应找到带悬停 Tooltip 的文本触发器");
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hoverTarget.x, y: hoverTarget.y });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="tooltip"]'))`, 2500);
  const sideTipRect = await sharedBrowser.cdp.eval(`(() => {
    const tip = document.querySelector('[role="tooltip"]');
    const r = tip?.getBoundingClientRect();
    return r ? { bottom: Math.round(r.bottom), centerX: Math.round(r.left + r.width / 2) } : null;
  })()`);
  assert.ok(sideTipRect, "侧边悬停 350ms 后应显示 Tooltip");
  assert.ok(
    Math.abs(sideTipRect.bottom - (hoverTarget.y - 6)) <= 3,
    `非统计侧边悬停气泡底边应位于鼠标上方 6px（期望 ${hoverTarget.y - 6}，实际 ${sideTipRect.bottom}）`,
  );
  // 窗口失焦时普通悬停气泡应自动关闭
  await sharedBrowser.cdp.eval(`window.dispatchEvent(new Event("blur"))`);
  await sharedBrowser.waitFor(`!document.querySelector('[role="tooltip"]')`, 1000);
  await sharedBrowser.cdp.eval(`document.getElementById("island-host")?.classList.remove("conversation-pane--side")`);
});

// LP-0689（旧位置 assets/harness/features/settings/extension-modals-common.js:213-244；旧用例 skills-settings.test.mjs）
test("[LP-0689] SkillEditModal 校验失败聚焦首个非法输入框、错误区 scrollIntoView 与保存失败兜底文案", async () => {
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    apiHandlerSource: `async (_path, body) => {
      if (body?.action === "upsert") {
        if (body?.skill?.id === "empty-err-skill") throw new Error("");
        throw new Error("保存失败测试");
      }
      return {
        ok: true,
        snapshotSeq: 1,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: ${JSON.stringify(LOCAL_3)},
        skills: [],
        discovered: [],
      };
    }`,
  });
  await sharedBrowser.waitFor(`Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 Skill"))`);
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__ = [];
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function(opts) {
      window.__SCROLL_CALLS__.push({ role: this.getAttribute("role"), text: (this.textContent || "").trim(), opts });
      return orig?.call(this, opts);
    };
    [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 Skill").click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] input[aria-label="Skill 目录标识"]'))`);

  // 先把焦点移到取消按钮，点击「添加 Skill」触发校验失败，应自动聚焦首个 [aria-invalid="true"]（目录标识输入框）
  await sharedBrowser.cdp.eval(`(() => {
    const cancelBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "取消");
    cancelBtn.focus();
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 Skill");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] [aria-invalid="true"]'))`);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(
    await sharedBrowser.cdp.eval(`document.activeElement?.getAttribute("aria-label")`),
    "Skill 目录标识",
    "校验失败必须自动聚焦首个 [aria-invalid='true'] 输入框",
  );

  // 填好目录标识与正文，等 React 状态提交后再提交触发空 message 后端报错：验证兜底文案与 scrollIntoView
  await sharedBrowser.cdp.eval(`(() => {
    window.__SCROLL_CALLS__.length = 0;
    const idInput = document.querySelector('[role="dialog"] input[aria-label="Skill 目录标识"]');
    const bodyTa = document.querySelector('[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]');
    window.__ISLAND__.setReactInputValue(idInput, "demo-skill");
    window.__ISLAND__.setReactInputValue(bodyTa, "# Demo");
  })()`);
  await sharedBrowser.waitFor(
    `document.querySelector('[role="dialog"] input[aria-label="Skill 目录标识"]')?.value === "demo-skill" && document.querySelector('[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]')?.value === "# Demo"`,
  );
  await sharedBrowser.cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 Skill");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor(`(document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").includes("保存失败测试")`);
  const submitErr = await sharedBrowser.cdp.eval(`(() => ({
    text: (document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").trim(),
    scrolled: window.__SCROLL_CALLS__.some(c => c.text.includes("保存失败测试")),
  }))()`);
  assert.equal(submitErr.text, "保存失败测试");
  assert.equal(submitErr.scrolled, true, "提交错误挂载后必须调用 scrollIntoView({ block: 'nearest' })");

  // 实测后端抛出空 message 错误时前端渲染兜底文案「保存失败，请核对后重试」
  await sharedBrowser.cdp.eval(`(() => {
    const idInput = document.querySelector('[role="dialog"] input[aria-label="Skill 目录标识"]');
    window.__ISLAND__.setReactInputValue(idInput, "empty-err-skill");
  })()`);
  await sharedBrowser.waitFor(`document.querySelector('[role="dialog"] input[aria-label="Skill 目录标识"]')?.value === "empty-err-skill"`);
  await sharedBrowser.cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "添加 Skill");
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor(`(document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").includes("保存失败，请核对后重试")`);
  assert.equal(
    await sharedBrowser.cdp.eval(`(document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").trim()`),
    "保存失败，请核对后重试",
    "SkillEditModal 保存失败抛出空 message 时必须渲染兜底文案",
  );
});

// LP-0690（旧位置 assets/harness/features/settings/extension-modals-common.js:300-348,421-434；旧用例 extension-settings-shared.test.mjs）
test("[LP-0690] SkillImportModal 关闭/0选中按钮文案与 MCP/Skills 详情复制失败检查布尔返回值", async () => {
  // 拦截 window.__ISLAND__.mount 捕获 runtimeBridge 以控制 copyText 返回值
  await sharedBrowser.reset();
  await sharedBrowser.cdp.eval(`(() => {
    const origMount = window.__ISLAND__.mount.bind(window.__ISLAND__);
    window.__ISLAND__.mount = async (id, props, hostClass) => {
      if (props?.runtimeBridge) window.__CAPTURED_BRIDGE__ = props.runtimeBridge;
      return origMount(id, props, hostClass);
    };
  })()`);

  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    apiHandlerSource: `async (path, body) => {
      if (path === "/api/settings/skills" && body?.action === "detail") {
        return { ok: true, id: "root-cause", name: "Root Cause", skillMd: "---\\nname: Root Cause\\n---\\n# Body" };
      }
      if (path === "/api/settings/mcp" && body?.action === "preview") {
        return { ok: true, id: "ctx", previews: { codexToml: "[mcp_servers.ctx]" } };
      }
      if (path === "/api/settings/mcp") {
        return {
          ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
          instances: ${JSON.stringify(LOCAL_3)},
          servers: [{ id: "ctx", transport: "stdio", command: "npx", enabled: { "codex:local": true } }],
          discovered: [],
        };
      }
      return {
        ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
        instances: ${JSON.stringify(LOCAL_3)},
        skills: [{ id: "root-cause", name: "Root Cause", enabled: { "codex:local": true } }],
        discovered: [{ id: "imp-1", name: "imp-1", sources: ["codex:local"], sourceInstanceId: "codex:local" }],
      };
    }`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('button[aria-label="Root Cause 更多操作"]'))`);

  // 1) SkillImportModal：关闭按钮为「关闭」，0 选中主按钮为「导入所选」
  await sharedBrowser.cdp.eval(`[...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入").click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 imp-1"]'))`);
  const importInitial = await sharedBrowser.cdp.eval(`(() => {
    const btns = [...document.querySelectorAll('[role="dialog"] button')].map(b => (b.textContent || "").trim());
    return { btns };
  })()`);
  assert.ok(importInitial.btns.includes("关闭"), `导入弹窗次按钮必须为「关闭」，实际=${JSON.stringify(importInitial.btns)}`);
  await sharedBrowser.cdp.eval(`document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 imp-1"]').click()`);
  await sharedBrowser.waitFor(`[...document.querySelectorAll('[role="dialog"] button')].some(b => b.disabled && (b.textContent || "").includes("导入所选"))`);
  const zeroBtnText = await sharedBrowser.cdp.eval(
    `[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"))?.textContent?.trim()`,
  );
  assert.equal(zeroBtnText, "导入所选", "0 选中时主按钮文案必须为「导入所选」（不带（0））");
  await sharedBrowser.cdp.eval(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭").click()`);
  await sharedBrowser.waitFor(`!document.querySelector('[role="dialog"]')`);

  // 2) Skill 详情弹窗：copyText 返回 false 时必须弹出危险提示，不得误报成功
  await browserClickRowMenuAction(sharedBrowser, "Root Cause", "查看 SKILL.md 与文件");
  await sharedBrowser.waitFor(
    `!([...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("复制 SKILL.md"))?.disabled)`,
  );
  await sharedBrowser.cdp.eval(`(() => {
    window.__SETTINGS_TEST__.clearToasts();
    window.__CAPTURED_BRIDGE__.hostActions.copyText = async () => false;
    [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("复制 SKILL.md")).click();
  })()`);
  await sharedBrowser.waitFor(`window.__SETTINGS_TEST__.getToasts().length > 0`);
  const skillCopyFail = await sharedBrowser.cdp.eval(`window.__SETTINGS_TEST__.getToasts()`);
  assert.ok(
    skillCopyFail.some(t => t.variant === "danger" && t.text.includes("复制失败，请手动选中复制")),
    "Skills copyText 返回 false 必须弹错误提示",
  );
  assert.equal(
    skillCopyFail.some(t => t.text.includes("已复制 SKILL.md 原文")),
    false,
    "Skills copyText 返回 false 不得误报成功提示",
  );
  await sharedBrowser.cdp.eval(`[...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭").click()`);
  await sharedBrowser.waitFor(`!document.querySelector('[role="dialog"]')`);

  // 3) MCP 原生配置预览弹窗：copyText 返回 false 时同样必须弹出危险提示
  await sharedBrowser.cdp.eval(`document.querySelector('[data-testid="settings-nav-mcp"]').click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('button[aria-label="ctx 更多操作"]'))`);
  await browserClickRowMenuAction(sharedBrowser, "ctx", "查看原生配置映射");
  await sharedBrowser.waitFor(`!([...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("复制"))?.disabled)`);
  await sharedBrowser.cdp.eval(`(() => {
    window.__SETTINGS_TEST__.clearToasts();
    window.__CAPTURED_BRIDGE__.hostActions.copyText = async () => false;
    [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("复制")).click();
  })()`);
  await sharedBrowser.waitFor(`window.__SETTINGS_TEST__.getToasts().length > 0`);
  const mcpCopyFail = await sharedBrowser.cdp.eval(`window.__SETTINGS_TEST__.getToasts()`);
  assert.ok(
    mcpCopyFail.some(t => t.variant === "danger" && t.text.includes("复制失败，请手动选中复制")),
    "MCP copyText 返回 false 必须弹错误提示",
  );
  assert.equal(
    mcpCopyFail.some(t => t.text.includes("已复制原生配置片段")),
    false,
    "MCP copyText 返回 false 不得误报成功提示",
  );
});

// LP-0723（旧位置 assets/harness/features/settings/skills-modals.js:201-206,220-231）
test("[LP-0723] SkillEditModal 正文辅助提示包含自动维护 YAML frontmatter 且直读实例可自由取消勾选", async () => {
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
      instances: ${JSON.stringify(LOCAL_3.map(i => ({ ...i, readsAgentsSkills: i.backend !== "claude" })))},
      skills: [], discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 Skill"))`);
  await sharedBrowser.cdp.eval(`[...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "添加 Skill").click()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="dialog"] textarea[aria-label="SKILL.md 正文内容"]'))`);
  const dialogText = await sharedBrowser.cdp.eval(`document.querySelector('[role="dialog"]')?.textContent || ""`);
  assert.ok(
    dialogText.includes("支持 Markdown，保存时自动维护 YAML frontmatter"),
    "SKILL.md 正文辅助提示必须包含「支持 Markdown，保存时自动维护 YAML frontmatter」",
  );
  // 取消勾选直读 Codex 实例
  await sharedBrowser.cdp.eval(`document.querySelector('[role="dialog"] [role="checkbox"][aria-label*="Codex"]').click()`);
  assert.equal(
    await sharedBrowser.cdp.eval(`document.querySelector('[role="dialog"] [role="checkbox"][aria-label*="Codex"]')?.getAttribute("aria-checked")`),
    "false",
  );
});

// LP-0724（旧位置 assets/harness/features/settings/skills-settings.js:46-83）
test("[LP-0724] Skills 页头规则说明 aria-label、只读导入/添加区分提示、冲突编辑提示与忙碌态 spinner 标签", async () => {
  // 1) 正常态 + 忙碌态 + 冲突态
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    apiHandlerSource: `async (_path, body) => {
      const s = window.__SETTINGS_TEST__;
      if (body?.action === "toggle") {
        if (s.conflictNext) throw Object.assign(new Error("目录已在外部变化"), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
        return new Promise(resolve => { s.pendingResolvers.toggle = () => resolve({ ok: true, snapshotSeq: 2, desktopManagement: true, remoteMasked: false, readOnly: false, instances: ${JSON.stringify(LOCAL_3)}, skills: [{ id: "root-cause", name: "Root Cause", enabled: { "codex:local": false } }], discovered: [{ id: "imp-1", name: "imp-1", sources: ["codex:local"] }] }); });
      }
      return {
        ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false,
        instances: ${JSON.stringify(LOCAL_3)},
        skills: [{ id: "root-cause", name: "Root Cause", enabled: { "codex:local": true } }],
        discovered: [{ id: "imp-1", name: "imp-1", sources: ["codex:local"] }],
      };
    }`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-skill"] table'))`);

  const headerLabels = await sharedBrowser.cdp.eval(`(() => {
    const infoBtn = document.querySelector('[data-testid="settings-section-skill"] header button[aria-label*="规则说明"]');
    const dot = document.querySelector('[data-testid="settings-section-skill"] header span[aria-label*="发现"]');
    return { infoAria: infoBtn?.getAttribute("aria-label"), dotAria: dot?.getAttribute("aria-label") };
  })()`);
  assert.equal(headerLabels.infoAria, "Skills 统一管理规则说明");
  assert.equal(headerLabels.dotAria, "发现 1 个未纳管或存在差异的 Skill");

  // 触发挂起 toggle，校验忙碌态 spinner aria-label="正在更新开关状态"
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 Root Cause"]);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.toggle)");
  const spinnerAria = await sharedBrowser.cdp.eval(
    `document.querySelector('[data-testid="settings-section-skill"] tbody svg[aria-label]')?.getAttribute("aria-label")`,
  );
  assert.equal(spinnerAria, "正在更新开关状态", "Skills 单元格忙碌态 spinner 必须使用 aria-label='正在更新开关状态'");
  await sharedBrowser.cdp.eval(`window.__SETTINGS_TEST__.pendingResolvers.toggle()`);
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[role="checkbox"][aria-label*="Codex"][aria-label*="开启 Root Cause"]'))`);

  // 触发目录冲突，校验编辑按钮 Tooltip 文案为「请先重新读取核对目录」
  await sharedBrowser.cdp.eval(`window.__SETTINGS_TEST__.conflictNext = true`);
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "开启 Root Cause"]);
  await sharedBrowser.waitFor(`document.querySelector('button[aria-label="编辑 Root Cause"]')?.disabled === true`);
  const editCenter = await sharedBrowser.cdp.eval(`(() => {
    const wrap = document.querySelector('button[aria-label="编辑 Root Cause"]')?.parentElement;
    const r = wrap?.getBoundingClientRect();
    return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
  })()`);
  assert.ok(editCenter, "应找到禁用态编辑按钮坐标");
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: editCenter.x, y: editCenter.y });
  await sharedBrowser.waitFor(`(document.querySelector('[role="tooltip"]')?.textContent || "").includes("请先重新读取核对目录")`, 2500);
  assert.equal(await sharedBrowser.cdp.eval(`(document.querySelector('[role="tooltip"]')?.textContent || "").trim()`), "请先重新读取核对目录");
  await sharedBrowser.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });

  // 2) 只读态：导入/添加按钮分别提示「只读访问无法导入」/「只读访问无法添加」
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "skills",
    readOnly: true,
    apiHandlerSource: `async () => ({
      ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: true,
      instances: ${JSON.stringify(LOCAL_3)},
      skills: [{ id: "root-cause", name: "Root Cause", enabled: { "codex:local": true } }],
      discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('[data-testid="settings-section-skill"] header'))`);
  const roTitles = await sharedBrowser.cdp.eval(`(() => {
    const btns = [...document.querySelectorAll('[data-testid="settings-section-skill"] header button')];
    return {
      importTitle: btns.find(b => (b.textContent || "").includes("从实例导入"))?.getAttribute("title"),
      addTitle: btns.find(b => (b.textContent || "").includes("添加 Skill"))?.getAttribute("title"),
    };
  })()`);
  assert.equal(roTitles.importTitle, "只读访问无法导入");
  assert.equal(roTitles.addTitle, "只读访问无法添加");
});
