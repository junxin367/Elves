import assert from "node:assert/strict";
import test from "node:test";
import "./harness-test-safety.mjs";
import { nativePngIconData } from "../assets/harness/format.js";
import {
  LOCAL_3,
  MULTI_5,
  VALID_TEST_PNG,
  assertMulti5EnvGroups,
  browserAssertBulkMoreMenuStates,
  browserClickMatrixCheckbox,
  browserClickRowMenuAction,
  browserCloseOpenMenu,
  browserOpenRowMoreMenu,
  mountSettingsIslandInBrowser,
} from "./extension-settings-test-helper.mjs";
import { createSharedWorkspaceIslandBrowser, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const extensionModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/extensionMatrixModel.ts");
const { validateInstanceSettingsResponse } = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/instanceSettingsModel.ts");
const {
  MATRIX_ICON_ONLY_THRESHOLD,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForItem,
  filterMcpServers,
  formatArgsText,
  formatServerTargetPreview,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  maskUrlQuery,
  parseArgsText,
  shouldApplySnapshotSeq,
  validateMcpDraft,
} = extensionModel;

let sharedBrowser = null;

test.before(async () => {
  sharedBrowser = await createSharedWorkspaceIslandBrowser({ prefix: "elves-mcp-settings-" });
});

test.after(async () => {
  await sharedBrowser?.close();
});

test("方案 B+ 表头阈值：<=3 宽桌面带名称，>=4 多实例及窄桌面/手机只显示图标且始终输出环境分组", () => {
  assert.equal(MATRIX_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyHeader(LOCAL_3), false);
  assert.equal(isIconOnlyHeader(LOCAL_3, { compact: true }), true);
  assert.equal(isIconOnlyHeader(MULTI_5), true);

  const localGroups = groupInstancesByEnv(LOCAL_3);
  assert.equal(localGroups.length, 1);
  assert.equal(localGroups[0].isWsl, false);
  assert.equal(localGroups[0].items.length, 3);

  assertMulti5EnvGroups(groupInstancesByEnv(MULTI_5));

  assert.equal(instanceColumnWidth(LOCAL_3[0], false), 104);
  assert.equal(instanceColumnWidth(LOCAL_3[2], false), 128);
  assert.equal(instanceColumnWidth(LOCAL_3[2], true), 58);

  assert.equal(distroKey("Ubuntu-24.04"), "ubuntu");
  assert.equal(distroIconName("Ubuntu-24.04"), "ubuntu");
  assert.equal(distroKey("Debian"), "debian");
  assert.equal(distroIconName("Debian"), "debian");
  assert.equal(distroIconName("Arch"), "wsl");
  assert.equal(distroIconName("claude-us"), "wsl");
});

test("URL 脱敏及参数引号解析", () => {
  assert.equal(maskUrlQuery("https://mcp.exa.ai/mcp?exaApiKey=secret123&lang=zh"), "mcp.exa.ai/mcp?exaApiKey=•••&lang=•••");
  assert.equal(formatServerTargetPreview({ transport: "http", url: "https://mcp.exa.ai/mcp?k=1" }, true), "");

  const parsed = parseArgsText('-y "@upstash/context7-mcp" --dir "C:\\My Folder"');
  assert.deepEqual(parsed, ["-y", "@upstash/context7-mcp", "--dir", "C:\\My Folder"]);
  assert.equal(formatArgsText(["-y", "a b"]), '-y "a b"');
});

test("筛选计数与表单校验", () => {
  const servers = [
    { id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], enabled: { "codex:local": true, "claude:local": true } },
    { id: "tavily", transport: "sse", url: "https://mcp.tavily.com/mcp", enabled: { "codex:local": false } },
  ];
  assert.equal(enabledCountForItem(servers[0], LOCAL_3), 2);
  assert.equal(enabledCountForInstance(LOCAL_3[0], servers), 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { filter: "enabled" }).length, 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { filter: "disabled" }).length, 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { query: "tavily" }).length, 1);

  const dup = validateMcpDraft({ id: "context7", transport: "stdio", command: "npx", envRows: [] }, { mode: "create", existingIds: new Set(["context7"]) });
  assert.equal(dup.valid, false);
  assert.match(dup.errors.id, /已存在/);

  const badUrl = validateMcpDraft({ id: "my-http", transport: "http", url: "ftp://invalid", headerRows: [] }, { mode: "create", existingIds: new Set() });
  assert.equal(badUrl.valid, false);
  assert.match(badUrl.errors.url, /http/);

  const ok = validateMcpDraft(
    { id: "my-http", transport: "http", url: "https://mcp.example.com/mcp", headerRows: [{ key: "Authorization", value: "Bearer x" }] },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(ok.valid, true);
});

test("Claude 实例图标采用官方满幅 12 瓣星芒实心填充，与 Codex、Antigravity 视觉体量对齐", async () => {
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    apiHandlerSource: `async () => ({
      ok: true,
      snapshotSeq: 1,
      desktopManagement: true,
      remoteMasked: false,
      readOnly: false,
      instances: ${JSON.stringify(LOCAL_3)},
      servers: [{ id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], enabled: { "claude:local": true } }],
      discovered: [],
    })`,
  });
  await sharedBrowser.waitFor(`Boolean(document.querySelector('svg[data-backend="claude"]'))`);
  const claudeIcon = await sharedBrowser.cdp.eval(`(() => {
    const svg = document.querySelector('svg[data-backend="claude"]');
    const pathEl = svg?.querySelector("path");
    return svg
      ? {
          backend: svg.dataset.backend,
          viewBox: svg.getAttribute("viewBox"),
          fill: pathEl?.getAttribute("fill") || svg.getAttribute("fill"),
          path: pathEl?.getAttribute("d") || "",
        }
      : null;
  })()`);
  assert.ok(claudeIcon, "MCP 矩阵表头应渲染 Claude 实例图标");
  assert.equal(claudeIcon.backend, "claude");
  assert.equal(claudeIcon.viewBox, "0 0 24 24");
  assert.equal(claudeIcon.fill, "currentColor");
  assert.match(claudeIcon.path, /^m4\.714 15\.956/);
});

test("MCP 环境分组 WSL 企鹅图标在桌面与移动端均统一复用原生 wslIcon，尺寸 12px 且不染蓝色，非法值回退矢量图标", async () => {
  const validPng = VALID_TEST_PNG;
  assert.equal(nativePngIconData(validPng), validPng);
  assert.equal(nativePngIconData("data:image/svg+xml;base64,PHN2Zz4="), null);
  assert.equal(nativePngIconData("javascript:alert(1)"), null);
  assert.equal(nativePngIconData(""), null);

  const instancesWithWsl = [
    ...LOCAL_3,
    { id: "claude:wsl:arch", backend: "claude", name: "Claude", distribution: "Arch", isWsl: true, available: true },
    { id: "antigravity:wsl:arch", backend: "antigravity", name: "Antigravity", distribution: "Arch", isWsl: true, available: true },
  ];
  const snapSource = `async () => ({
    ok: true,
    snapshotSeq: 1,
    desktopManagement: true,
    remoteMasked: false,
    readOnly: false,
    instances: ${JSON.stringify(instancesWithWsl)},
    servers: [{ id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], enabled: { "codex:local": true } }],
    discovered: [],
  })`;

  await mountSettingsIslandInBrowser(sharedBrowser, { initialPage: "mcp", wslIcon: validPng, apiHandlerSource: snapSource });
  await sharedBrowser.waitFor("Boolean(document.querySelector('[data-env=\"wsl\"]'))");
  const withIcon = await sharedBrowser.cdp.eval(`(() => {
    const pill = document.querySelector('[data-env="wsl"]');
    const img = pill?.querySelector("img");
    const rect = img?.getBoundingClientRect();
    const color = pill ? getComputedStyle(pill).color : "";
    const infoColor = getComputedStyle(document.documentElement).getPropertyValue("--info").trim();
    const probe = document.createElement("span");
    probe.style.color = "var(--info)";
    document.body.appendChild(probe);
    const resolvedInfoColor = getComputedStyle(probe).color;
    probe.remove();
    return {
      src: img?.getAttribute("src") || "",
      width: img?.getAttribute("width") || "",
      height: img?.getAttribute("height") || "",
      rectW: rect ? Math.round(rect.width) : 0,
      rectH: rect ? Math.round(rect.height) : 0,
      className: pill?.className || "",
      color,
      infoColor,
      resolvedInfoColor,
    };
  })()`);
  assert.equal(withIcon.src, validPng, "桌面表头 WSL 分组应使用原生 PNG wslIcon");
  assert.equal(withIcon.width, "12", "桌面表头 WSL 图标宽属性须为 12");
  assert.equal(withIcon.height, "12", "桌面表头 WSL 图标高属性须为 12");
  assert.equal(withIcon.rectW, 12, "桌面表头 WSL 图标渲染宽度须为 12px");
  assert.equal(withIcon.rectH, 12, "桌面表头 WSL 图标渲染高度须为 12px");
  assert.equal(withIcon.className.includes("text-info"), false, "WSL 分组条不得染成蓝色 info 色");
  assert.notEqual(withIcon.color, withIcon.resolvedInfoColor, "桌面表头 WSL 分组计算颜色不得为 --info 蓝色");

  // 验证表头中本机实例沿用原图标，WSL 实例统一使用方案 3 全彩融合图标且 mask ID 互不碰撞
  const wslFusionIcons = await sharedBrowser.cdp.eval(`(() => {
    const tableIcons = [...document.querySelectorAll('thead svg[data-backend]')];
    const nativeIcons = tableIcons.filter(svg => !svg.dataset.wsl);
    const wslIcons = tableIcons.filter(svg => svg.dataset.wsl === "true");
    const maskIds = wslIcons.map(svg => svg.querySelector("mask")?.id || "");
    return {
      nativeIcons: nativeIcons.map(svg => svg.dataset.icon),
      wslIcons: wslIcons.map(svg => ({
        backend: svg.dataset.backend,
        icon: svg.dataset.icon,
        viewBox: svg.getAttribute("viewBox"),
        hasTuxEllipses: svg.querySelectorAll("ellipse").length >= 3,
        hasTuxEyes: svg.querySelectorAll("circle").length >= 4,
      })),
      maskIds,
      uniqueMaskCount: new Set(maskIds.filter(Boolean)).size,
    };
  })()`);
  assert.deepEqual(wslFusionIcons.nativeIcons, ["codex", "claude", "antigravity"], "本机实例表头应保留原有纯品牌图标且不带 data-wsl");
  assert.deepEqual(
    wslFusionIcons.wslIcons.map(item => `${item.backend}:${item.icon}:${item.viewBox}:${item.hasTuxEllipses}:${item.hasTuxEyes}`),
    ["claude:claudeWsl:0 0 24 24:true:true", "antigravity:antigravityWsl:0 0 24 24:true:true"],
    "WSL 实例表头应统一渲染方案 3 全彩融合图标并保留 data-backend 语义",
  );
  assert.equal(wslFusionIcons.uniqueMaskCount, 2, "同页多个 WSL 融合图标的 SVG mask ID 必须相互隔离无碰撞");

  // 移动端（390×844）卡片 WSL 环境分组同样复用原生 PNG wslIcon、12px 尺寸且不染蓝色
  await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  try {
    await sharedBrowser.waitFor("Boolean(document.querySelector('[data-testid=\"settings-section-mcp\"]'))");
    const mobileWithIcon = await sharedBrowser.cdp.eval(`(() => {
      const mobileCard = [...document.querySelectorAll('[data-testid="settings-section-mcp"] div')].find(el =>
        (el.className || "").includes("max-[760px]:block"),
      );
      const envSpans = mobileCard ? [...mobileCard.querySelectorAll('span[aria-hidden="true"]')] : [];
      const wslSpan = envSpans.find(s => s.dataset.env === "wsl" || s.querySelector("img"));
      const img = wslSpan?.querySelector("img");
      const rect = img?.getBoundingClientRect();
      const probe = document.createElement("span");
      probe.style.color = "var(--info)";
      document.body.appendChild(probe);
      const resolvedInfoColor = getComputedStyle(probe).color;
      probe.remove();
      return {
        src: img?.getAttribute("src") || "",
        width: img?.getAttribute("width") || "",
        height: img?.getAttribute("height") || "",
        rectW: rect ? Math.round(rect.width) : 0,
        rectH: rect ? Math.round(rect.height) : 0,
        className: wslSpan?.className || "",
        color: wslSpan ? getComputedStyle(wslSpan).color : "",
        resolvedInfoColor,
        mobileWslBrandIcons: [...(mobileCard?.querySelectorAll('svg[data-wsl="true"]') || [])].map(svg => svg.dataset.icon),
      };
    })()`);
    assert.equal(mobileWithIcon.src, validPng, "移动端卡片 WSL 分组应使用原生 PNG wslIcon");
    assert.deepEqual(mobileWithIcon.mobileWslBrandIcons, ["claudeWsl", "antigravityWsl"], "移动端卡片 WSL 实例胶囊同样应渲染方案 3 全彩融合图标");
    assert.equal(mobileWithIcon.width, "12", "移动端 WSL 图标宽属性须为 12");
    assert.equal(mobileWithIcon.height, "12", "移动端 WSL 图标高属性须为 12");
    assert.equal(mobileWithIcon.rectW, 12, "移动端 WSL 图标渲染宽度须为 12px");
    assert.equal(mobileWithIcon.rectH, 12, "移动端 WSL 图标渲染高度须为 12px");
    assert.equal(mobileWithIcon.className.includes("text-info"), false, "移动端 WSL 分组不得染成蓝色 info 色");
    assert.notEqual(mobileWithIcon.color, mobileWithIcon.resolvedInfoColor, "移动端 WSL 分组计算颜色不得为 --info 蓝色");
  } finally {
    await sharedBrowser.cdp.send("Emulation.clearDeviceMetricsOverride");
  }

  await mountSettingsIslandInBrowser(sharedBrowser, { initialPage: "mcp", wslIcon: "javascript:alert(1)", apiHandlerSource: snapSource });
  await sharedBrowser.waitFor("Boolean(document.querySelector('[data-env=\"wsl\"]'))");
  const fallback = await sharedBrowser.cdp.eval(`(() => {
    const pill = document.querySelector('[data-env="wsl"]');
    const svg = pill?.querySelector("svg");
    return {
      hasImg: Boolean(pill?.querySelector("img")),
      hasSvg: Boolean(svg),
      svgW: svg?.getAttribute("width") || "",
      svgH: svg?.getAttribute("height") || "",
    };
  })()`);
  assert.equal(fallback.hasImg, false, "非法 wslIcon 不得渲染 img");
  assert.equal(fallback.hasSvg, true, "非法 wslIcon 必须回退内置矢量图标");
  assert.equal(fallback.svgW, "12", "回退矢量图标宽须为 12");
  assert.equal(fallback.svgH, "12", "回退矢量图标高须为 12");

  // 移动端非法 wslIcon 同样回退 12px 内置矢量图标且无 img
  await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  try {
    const mobileFallback = await sharedBrowser.cdp.eval(`(() => {
      const mobileCard = [...document.querySelectorAll('[data-testid="settings-section-mcp"] div')].find(el =>
        (el.className || "").includes("max-[760px]:block"),
      );
      const envSpans = mobileCard ? [...mobileCard.querySelectorAll('span[aria-hidden="true"]')] : [];
      const wslSpan = envSpans.find(s => s.dataset.env === "wsl") || envSpans.filter(s => s.querySelector('svg[width="12"]')).at(-1);
      const svg = wslSpan?.querySelector("svg");
      return {
        hasAnyImg: Boolean(mobileCard?.querySelector("img")),
        hasSvg: Boolean(svg),
        svgW: svg?.getAttribute("width") || "",
        svgH: svg?.getAttribute("height") || "",
      };
    })()`);
    assert.equal(mobileFallback.hasAnyImg, false, "移动端非法 wslIcon 不得渲染 img");
    assert.equal(mobileFallback.hasSvg, true, "移动端非法 wslIcon 必须回退内置矢量图标");
    assert.equal(mobileFallback.svgW, "12", "移动端回退矢量图标宽须为 12");
    assert.equal(mobileFallback.svgH, "12", "移动端回退矢量图标高须为 12");
  } finally {
    await sharedBrowser.cdp.send("Emulation.clearDeviceMetricsOverride");
  }
});

test("MCP 编辑/导入/映射预览弹窗：按需挂载错误槽、多实例凭据单选、差异一键同步与未纳管文案", async () => {
  const discovered = [
    {
      id: "mcp-server-tapd",
      transport: "stdio",
      targetPreview: "uvx mcp-server-tapd",
      sourceInstanceId: "codex:local",
      sources: ["codex:local", "claude:local"],
      hasSourceDiff: true,
      sourceDiffNote: "多实例配置存在差异（环境变量不同（TAPD_ACCESS_TOKEN）），请单选其中一个实例导入。",
      sourceOptions: [
        { instanceId: "codex:local", transport: "stdio", targetPreview: "uvx mcp-server-tapd", enabled: true, variantLabel: "凭据版本 A" },
        { instanceId: "claude:local", transport: "stdio", targetPreview: "uvx mcp-server-tapd", enabled: true, variantLabel: "凭据版本 B" },
      ],
    },
    { id: "ext-2", transport: "http", targetPreview: "https://example.com", sources: ["claude:local"], sourceInstanceId: "claude:local" },
  ];
  const initialServer = {
    id: "context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "context7"],
    env: {},
    enabled: { "codex:local": true },
    instanceDiffs: [{ instanceId: "claude:local", summary: ["环境变量不同（TAPD_ACCESS_TOKEN）"], targetPreview: "npx -y context7" }],
  };

  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    apiHandlerSource: `async (_path, body) => {
      const state = window.__SETTINGS_TEST__;
      state.servers ||= ${JSON.stringify([initialServer])};
      state.discovered ||= ${JSON.stringify(discovered)};
      if (body?.action === "upsert") {
        throw new Error("保存冲突，请重试");
      }
      if (body?.action === "import") {
        if (state.failNextImport) {
          state.failNextImport = false;
          return new Promise((_, reject) => {
            state.pendingResolvers.rejectImport = () => reject(new Error("导入 MCP 失败测试"));
          });
        }
        return new Promise(resolve => {
          state.pendingResolvers.import = () => {
            state.importedItems = structuredClone(body.items);
            state.discovered = [];
            resolve({
              ok: true,
              snapshotSeq: 2,
              desktopManagement: true,
              remoteMasked: false,
              readOnly: false,
              instances: ${JSON.stringify(LOCAL_3)},
              servers: state.servers,
              discovered: [],
              importedCount: body.items.length,
            });
          };
        });
      }
      if (body?.action === "preview") {
        return { ok: true, previews: { codexToml: "[mcp_servers.context7]", claudeJson: "{}", antigravityJson: "{}" } };
      }
      if (body?.action === "sync") {
        return new Promise(resolve => {
          state.pendingResolvers.sync = () => {
            state.syncCalls = (state.syncCalls || 0) + 1;
            state.servers[0].instanceDiffs = [];
            resolve({
              ok: true,
              snapshotSeq: 3,
              desktopManagement: true,
              remoteMasked: false,
              readOnly: false,
              instances: ${JSON.stringify(LOCAL_3)},
              servers: state.servers,
              discovered: state.discovered,
            });
          };
        });
      }
      return {
        ok: true,
        snapshotSeq: 1,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: ${JSON.stringify(LOCAL_3)},
        servers: state.servers,
        discovered: state.discovered,
      };
    }`,
  });

  await sharedBrowser.waitFor("Boolean(document.querySelector('[aria-label=\"发现 2 个未纳管的 MCP\"]'))");
  const pageText = await sharedBrowser.cdp.eval('document.body.textContent || ""');
  assert.doesNotMatch(pageText, /未纳管或存在差异/);
  assert.match(pageText, /发现 2 个未纳管的 MCP/);

  // 1) 编辑弹窗：默认无 [role="alert"] 空错误槽、两类空 KV 列表默认不渲染输入行、按需展示 instanceDiffs 差异块、校验与保存失败按需挂载并在改输入后清除
  await sharedBrowser.cdp.eval("document.querySelector('button[aria-label=\"编辑 context7\"]').click()");
  await sharedBrowser.waitFor("Boolean(document.querySelector('[role=\"dialog\"]'))");
  const initialEditState = await sharedBrowser.cdp.eval(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const text = dialog?.textContent || "";
    return {
      alertCount: dialog?.querySelectorAll('[role="alert"]').length ?? -1,
      envRowsCount: dialog?.querySelectorAll('input[aria-label*="变量名"]').length ?? -1,
      hasDiffBanner: text.includes("有 1 个已开启实例当前配置与统一仓库不一致"),
      hasDiffDetail: text.includes("TAPD_ACCESS_TOKEN"),
    };
  })()`);
  assert.equal(initialEditState.alertCount, 0, "编辑弹窗默认不得渲染空错误占位节点");
  assert.equal(initialEditState.envRowsCount, 0, "空环境变量列表默认不渲染输入行");
  assert.equal(initialEditState.hasDiffBanner, true, "存在 instanceDiffs 时编辑弹窗应展示跨实例差异提示块");
  assert.equal(initialEditState.hasDiffDetail, true, "差异提示块应展示具体差异摘要");

  // 切到 http 校验空请求头列表同样默认 0 行输入，再切回 stdio
  await sharedBrowser.cdp.eval(`(() => {
    const httpTab = [...document.querySelectorAll('[role="dialog"] [role="tab"]')].find(t => (t.textContent || "").includes("http"));
    httpTab?.click();
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="服务 URL 地址"]\'))');
  assert.equal(
    await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] input[aria-label*="Header 名称"]\').length'),
    0,
    "空请求头列表默认不渲染输入行",
  );
  await sharedBrowser.cdp.eval(`(() => {
    const stdioTab = [...document.querySelectorAll('[role="dialog"] [role="tab"]')].find(t => (t.textContent || "").includes("stdio"));
    stdioTab?.click();
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="启动命令"]\'))');

  await sharedBrowser.cdp.eval(`(() => {
    const dialog = document.querySelector('[role="dialog"]');
    const addBtn = [...dialog.querySelectorAll("button")].find(b => (b.textContent || "").includes("添加环境变量"));
    addBtn.click();
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="变量值 1"]\'))');
  await sharedBrowser.cdp.eval(`(() => {
    const valInput = document.querySelector('[role="dialog"] input[aria-label="变量值 1"]');
    window.__ISLAND__.setReactInputValue(valInput, "secret");
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("保存并同步"));
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"] [role="alert"]\')?.textContent || "").includes("未填写键名")');

  await sharedBrowser.cdp.eval(`(() => {
    const keyInput = document.querySelector('[role="dialog"] input[aria-label="变量名（如 API_KEY） 1"]');
    window.__ISLAND__.setReactInputValue(keyInput, "API_KEY");
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length === 0');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "补填变量名后校验错误应移除");

  await sharedBrowser.cdp.eval(`(() => {
    const saveBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("保存并同步"));
    saveBtn.click();
  })()`);
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"] [role="alert"]\')?.textContent || "").includes("保存冲突")');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 1, "保存失败时应按需挂载提交错误");

  // 修改命令输入后，底部提交错误必须立即清除并移除
  await sharedBrowser.cdp.eval(`(() => {
    const cmdInput = document.querySelector('[role="dialog"] input[aria-label="启动命令"]');
    window.__ISLAND__.setReactInputValue(cmdInput, "npx-next");
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length === 0');
  assert.equal(await sharedBrowser.cdp.eval('document.querySelectorAll(\'[role="dialog"] [role="alert"]\').length'), 0, "修改输入后保存提交错误应立即移除");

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

  // 2) 原生配置映射弹窗：展示差异与一键同步，同步期间禁用关闭按钮且点击关闭/Escape 不得强关，同步一致后自动隐藏差异区并恢复关闭按钮
  await browserClickRowMenuAction(sharedBrowser, "context7", "查看原生配置映射");
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"]\')?.textContent || "").includes("同步到全部已开启实例")');
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("同步到全部已开启实例"));
    btn.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.sync)");
  const duringSyncState = await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭");
    const disabled = Boolean(btn?.disabled);
    btn?.click();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    return {
      disabled,
      dialogStillOpen: Boolean(document.querySelector('[role="dialog"]')),
    };
  })()`);
  assert.equal(duringSyncState.disabled, true, "同步期间底栏关闭按钮必须禁用");
  assert.equal(duringSyncState.dialogStillOpen, true, "同步期间点击关闭或按 Escape 不得强行关闭映射弹窗");

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.sync()");
  await sharedBrowser.waitFor('!(document.querySelector(\'[role="dialog"]\')?.textContent || "").includes("同步到全部已开启实例")');
  const closeEnabledAfterSync = await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭");
    return Boolean(btn && !btn.disabled);
  })()`);
  assert.equal(closeEnabledAfterSync, true, "同步完成后关闭按钮应恢复可用");
  assert.equal(await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.syncCalls"), 1);
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");

  // 同步消除差异后重开编辑弹窗，验证不再渲染差异块
  await sharedBrowser.cdp.eval("document.querySelector('button[aria-label=\"编辑 context7\"]').click()");
  await sharedBrowser.waitFor("Boolean(document.querySelector('[role=\"dialog\"]'))");
  assert.equal(
    await sharedBrowser.cdp.eval('(document.querySelector(\'[role="dialog"]\')?.textContent || "").includes("与统一仓库不一致")'),
    false,
    "同步一致后重开编辑弹窗不得再展示差异块",
  );
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "取消");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");

  // 3) 多实例凭据差异导入弹窗：初始 0 错误槽、默认首项 radio 选中、失败按需挂载错误并解锁，成功后导入所选来源且期间禁用复选框与单选框
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "从实例导入");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('document.querySelectorAll(\'[role="dialog"] input[type="radio"]\').length === 2');
  const importInitial = await sharedBrowser.cdp.eval(`(() => {
    const radios = [...document.querySelectorAll('[role="dialog"] input[type="radio"]')];
    return {
      initialAlerts: document.querySelectorAll('[role="dialog"] [role="alert"]').length,
      firstChecked: Boolean(radios[0]?.checked),
      secondChecked: Boolean(radios[1]?.checked),
    };
  })()`);
  assert.equal(importInitial.initialAlerts, 0, "导入弹窗初始不得渲染空错误节点");
  assert.equal(importInitial.firstChecked, true, "多实例凭据差异导入弹窗默认应选中首项单选框");
  assert.equal(importInitial.secondChecked, false, "多实例凭据差异导入弹窗次项默认未选中");

  // 先验证一次导入失败：导入期禁用复选框和单选框，失败后按需挂载错误槽并解锁
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.failNextImport = true");
  await sharedBrowser.cdp.eval(`(() => {
    const radios = [...document.querySelectorAll('[role="dialog"] input[type="radio"]')];
    radios[1].click();
    const ext2Cb = document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 ext-2"]');
    ext2Cb?.click();
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"));
    btn.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.rejectImport)");
  const lockedDuringImport = await sharedBrowser.cdp.eval(`(() => {
    const radios = [...document.querySelectorAll('[role="dialog"] input[type="radio"]')];
    const cbs = [...document.querySelectorAll('[role="dialog"] [role="checkbox"]')];
    return {
      allRadiosDisabled: radios.length === 2 && radios.every(r => r.disabled),
      allCbsDisabled: cbs.length >= 2 && cbs.every(c => c.getAttribute("aria-disabled") === "true" || c.hasAttribute("disabled")),
    };
  })()`);
  assert.equal(lockedDuringImport.allRadiosDisabled, true, "导入期间必须禁用全部单选来源按钮");
  assert.equal(lockedDuringImport.allCbsDisabled, true, "导入期间必须禁用全部导入复选框");

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.rejectImport()");
  await sharedBrowser.waitFor('(document.querySelector(\'[role="dialog"] [role="alert"]\')?.textContent || "").includes("导入 MCP 失败测试")');
  const unlockedAfterImportFail = await sharedBrowser.cdp.eval(`(() => {
    const radios = [...document.querySelectorAll('[role="dialog"] input[type="radio"]')];
    const cb = document.querySelector('[role="dialog"] [role="checkbox"][aria-label="选择导入 mcp-server-tapd"]');
    return {
      alertCount: document.querySelectorAll('[role="dialog"] [role="alert"]').length,
      radiosEnabled: radios.every(r => !r.disabled),
      cbEnabled: cb?.getAttribute("aria-disabled") !== "true" && !cb?.hasAttribute("disabled"),
    };
  })()`);
  assert.equal(unlockedAfterImportFail.alertCount, 1, "导入失败后应按需挂载提交错误");
  assert.equal(unlockedAfterImportFail.radiosEnabled, true, "导入失败后应恢复单选框可用");
  assert.equal(unlockedAfterImportFail.cbEnabled, true, "导入失败后应恢复复选框可用");

  // 再次点击导入成功，校验提交的第二个来源 sourceInstanceId
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("导入所选"));
    btn.click();
  })()`);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.import)");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.import()");
  await sharedBrowser.waitFor("!document.querySelector('[role=\"dialog\"]')");
  const importedItems = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.importedItems");
  assert.deepEqual(importedItems, [{ id: "mcp-server-tapd", sourceInstanceId: "claude:local" }]);
});

test("MCP 行级更多菜单全开/全关、并发调度、snapshotSeq 防回滚、冲突锁写与静默成功策略", async () => {
  const partialServer = {
    id: "context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "context7"],
    enabled: { "codex:local": true, "claude:local": false, "antigravity:local": false, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allOnServer = {
    id: "all-on",
    transport: "stdio",
    command: "npx",
    args: ["-y", "all-on"],
    enabled: { "codex:local": true, "claude:local": true, "antigravity:local": true, "claude:wsl:u": true, "antigravity:wsl:d": false },
  };
  const allOffServer = {
    id: "all-off",
    transport: "stdio",
    command: "npx",
    args: ["-y", "all-off"],
    enabled: { "codex:local": false, "claude:local": false, "antigravity:local": false, "claude:wsl:u": false, "antigravity:wsl:d": true },
  };

  // 纯模型层断言
  assert.deepEqual(
    bulkToggleTargetInstances(partialServer, MULTI_5, true).map(i => i.id),
    ["claude:local", "antigravity:local"],
  );
  assert.deepEqual(
    bulkToggleTargetInstances(partialServer, MULTI_5, false).map(i => i.id),
    ["codex:local", "claude:wsl:u"],
  );
  assert.deepEqual(bulkToggleTargetInstances(allOnServer, MULTI_5, true), []);
  assert.equal(bulkToggleTargetInstances(allOnServer, MULTI_5, false).length, 4);
  assert.equal(bulkToggleTargetInstances(allOffServer, MULTI_5, true).length, 4);
  assert.deepEqual(bulkToggleTargetInstances(allOffServer, MULTI_5, false), []);

  const scheduler = createInstanceMutationScheduler();
  let releaseFirst;
  const firstDone = new Promise(r => {
    releaseFirst = r;
  });
  const order = [];
  const p1 = scheduler.enqueueInstance("codex:local", async () => {
    order.push("codex:start");
    await firstDone;
    order.push("codex:end");
  });
  const p2 = scheduler.enqueueInstance("claude:wsl:u", async () => {
    order.push("wsl:done");
  });
  await p2;
  assert.deepEqual(order, ["codex:start", "wsl:done"]);
  releaseFirst();
  await p1;
  assert.equal(shouldApplySnapshotSeq(10, 9), false);
  assert.equal(shouldApplySnapshotSeq(10, 10), true);

  // 真实浏览器 UI 验证：菜单全开/全关 + toggleBatch + 并发单格 + snapshotSeq 防回滚 + 冲突锁写 + 重新读取恢复 + 静默成功策略
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    apiHandlerSource: `async (_path, body) => {
      const state = window.__SETTINGS_TEST__;
      state.currentSeq ||= 10;
      state.servers ||= ${JSON.stringify([partialServer, allOnServer, allOffServer])};
      const snap = (seq = state.currentSeq, extra = {}) => ({
        ok: true,
        snapshotSeq: seq,
        registryRevision: "reg-" + seq,
        desktopManagement: true,
        remoteMasked: false,
        readOnly: false,
        instances: ${JSON.stringify(MULTI_5)}.map(i => ({ ...i, revision: "rev-" + i.id + "-" + seq })),
        servers: structuredClone(state.servers),
        discovered: [],
        ...extra,
      });
      if (body?.action === "read") {
        return snap(body.force ? 5 : state.currentSeq);
      }
      if (body?.action === "toggleBatch") {
        const target = state.servers.find(s => s.id === body.id);
        for (const t of body.targets || []) target.enabled[t.instanceId] = Boolean(body.enabled);
        state.currentSeq += 1;
        return snap(state.currentSeq, { batchReport: { succeeded: (body.targets || []).map(t => t.instanceId), failed: [] } });
      }
      if (body?.action === "toggle") {
        if (state.nextConflict) {
          state.nextConflict = false;
          throw Object.assign(new Error("配置文件已在外部变化"), { errorCode: "revisionConflict", conflictInstanceId: body.instanceId });
        }
        if (state.nextToggleFail) {
          state.nextToggleFail = false;
          throw new Error("写入原生配置失败");
        }
        if (state.raceMode && body.instanceId === "codex:local") {
          const oldSeq = state.currentSeq;
          return new Promise(resolve => {
            state.pendingResolvers.codex = () => {
              const staleServers = structuredClone(state.servers);
              const target = staleServers.find(s => s.id === body.id);
              target.enabled[body.instanceId] = Boolean(body.enabled);
              resolve(snap(oldSeq, { servers: staleServers }));
            };
          });
        }
        if (state.raceMode && body.instanceId === "claude:wsl:u") {
          return new Promise(resolve => {
            state.pendingResolvers.wsl = () => {
              const target = state.servers.find(s => s.id === body.id);
              target.enabled[body.instanceId] = Boolean(body.enabled);
              state.currentSeq += 2;
              resolve(snap(state.currentSeq));
            };
          });
        }
        const target = state.servers.find(s => s.id === body.id);
        target.enabled[body.instanceId] = Boolean(body.enabled);
        state.currentSeq += 1;
        return snap(state.currentSeq);
      }
      if (body?.action === "delete") {
        state.servers = state.servers.filter(s => s.id !== body.id);
        state.currentSeq += 1;
        if (state.nextDeletePartial) {
          state.nextDeletePartial = false;
          return snap(state.currentSeq, { syncReport: { failed: ["claude:local"] } });
        }
        return snap(state.currentSeq);
      }
      return snap(state.currentSeq);
    }`,
  });

  await sharedBrowser.waitFor("Boolean(document.querySelector('button[aria-label=\"context7 更多操作\"]'))");

  // 1) 菜单顺序、图标与禁用态
  await browserAssertBulkMoreMenuStates(sharedBrowser, { partialLabel: "context7", allOnLabel: "all-on", allOffLabel: "all-off" });
  await browserOpenRowMoreMenu(sharedBrowser, "context7");
  const menuIconsOk = await sharedBrowser.cdp.eval(`(() => {
    const items = [...document.querySelectorAll('[role="menu"][aria-label="context7 操作菜单"] [role="menuitem"]')];
    return items.length >= 4 && items.every(item => Boolean(item.querySelector("svg")));
  })()`);
  assert.equal(menuIconsOk, true, "更多菜单全部操作项均须包含图标 SVG");
  await browserCloseOpenMenu(sharedBrowser);

  // 2) 全开触发单次 toggleBatch 且静默成功（无 Toast），正常单格切换与正常删除同样静默成功（R24-Q1）
  await browserClickRowMenuAction(sharedBrowser, "context7", "在全部实例开启");
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.requests.some(r => r.body?.action === "toggleBatch")');
  const batchCall = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.find(r => r.body?.action === "toggleBatch")?.body');
  assert.ok(batchCall, "点击「在全部实例开启」必须发起 toggleBatch 请求");
  assert.equal(batchCall.enabled, true);
  assert.deepEqual(
    batchCall.targets.map(t => t.instanceId),
    ["claude:local", "antigravity:local"],
  );
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常批量开启不得弹出信息通知");

  // 正常单格切换 MCP 静默成功（0 通知）
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "开启 all-off"]);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="checkbox"][aria-label*="Codex"][aria-label*="关闭 all-off"]\'))');
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常单格切换 MCP 不得弹出信息通知");

  // 正常删除 MCP 静默成功（0 通知）
  await browserClickRowMenuAction(sharedBrowser, "all-off", "删除 MCP");
  await sharedBrowser.waitFor(
    'Boolean([...document.querySelectorAll(\'[role="alertdialog"] button, [role="dialog"] button\')].find(b => (b.textContent || "").trim() === "删除"))',
  );
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "删除");
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!document.querySelector('button[aria-label=\"all-off 更多操作\"]')");
  assert.equal((await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()")).length, 0, "正常删除 MCP 不得弹出信息通知");

  // 3) 跨实例并发单格切换 + 在途屏蔽 mcpChanged + 陈旧 seq=10 不回滚较新 seq=12
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.raceMode = true");
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 context7"]);
  await browserClickMatrixCheckbox(sharedBrowser, ["Ubuntu", "关闭 context7"]);
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.codex && window.__SETTINGS_TEST__.pendingResolvers.wsl)");

  const flushBrowserMicrotasksAndPaint = () =>
    sharedBrowser.cdp.eval(`(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`);

  const readsBeforeBroadcast = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ mcpChanged: true })");
  await flushBrowserMicrotasksAndPaint();
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length'),
    readsBeforeBroadcast,
    "在途变更期间收到 mcpChanged 不得触发重读",
  );

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.wsl()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="checkbox"][aria-label*="Ubuntu"][aria-label*="开启 context7"]\'))');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.codex()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="checkbox"][aria-label*="Codex"][aria-label*="context7"]\'))');
  await flushBrowserMicrotasksAndPaint();
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.raceMode = false");
  const afterRace = await sharedBrowser.cdp.eval(`(() => ({
    codexChecked: document.querySelector('[role="checkbox"][aria-label*="Codex"][aria-label*="context7"]')?.getAttribute("aria-checked"),
    wslChecked: document.querySelector('[role="checkbox"][aria-label*="Ubuntu"][aria-label*="context7"]')?.getAttribute("aria-checked"),
  }))()`);
  assert.equal(afterRace.wslChecked, "false");
  assert.equal(afterRace.codexChecked, "true", "较旧 snapshotSeq=10 响应不得回滚较新 seq=12");

  // 4) 非冲突普通单格切换失败 + 删除部分同步失败均保留 danger 异常通知（R24-Q1）
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.nextToggleFail = true");
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 context7"]);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("写入原生配置失败"))');
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("写入原生配置失败"))'),
    true,
    "非冲突单格切换失败应弹出 danger 异常通知",
  );

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.nextDeletePartial = true");
  await browserClickRowMenuAction(sharedBrowser, "all-on", "删除 MCP");
  await sharedBrowser.waitFor(
    'Boolean([...document.querySelectorAll(\'[role="alertdialog"] button, [role="dialog"] button\')].find(b => (b.textContent || "").trim() === "删除"))',
  );
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "删除");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("同步失败"))');
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("同步失败"))'),
    true,
    "删除 MCP 返回部分同步失败时应弹出 danger 异常通知",
  );

  // 5) 写入冲突：弹出 danger toast、菜单全开/全关置灰且忽略 mcpChanged、底栏「重新读取」强制解锁
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.nextConflict = true");
  await browserClickMatrixCheckbox(sharedBrowser, ["Codex", "关闭 context7"]);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.getToasts().some(t => t.variant === "danger" && t.text.includes("配置文件已在外部变化"))');
  const conflictMenu = await browserOpenRowMoreMenu(sharedBrowser, "context7");
  assert.equal(conflictMenu.find(i => i.label === "在全部实例开启")?.disabled, true);
  assert.equal(conflictMenu.find(i => i.label === "从全部实例关闭")?.disabled, true);
  await browserCloseOpenMenu(sharedBrowser);

  const readsInConflict = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ mcpChanged: true })");
  await flushBrowserMicrotasksAndPaint();
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length'),
    readsInConflict,
    "冲突锁定态下不得因 mcpChanged 静默重读",
  );

  const hasReloadBtn = await sharedBrowser.cdp.eval('Boolean([...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "重新读取"))');
  assert.equal(hasReloadBtn, true, "MCP 底栏必须提供「重新读取」按钮");
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "重新读取");
    btn.click();
  })()`);
  await sharedBrowser.waitFor('window.__SETTINGS_TEST__.requests.some(r => r.body?.action === "read" && r.body?.force === true)');
  await sharedBrowser.waitFor(`(() => {
    const cb = document.querySelector('[role="checkbox"][aria-label*="Codex"][aria-label*="context7"]');
    return Boolean(cb && !cb.disabled && cb.getAttribute("aria-disabled") !== "true");
  })()`);
  const recoveredMenu = await browserOpenRowMoreMenu(sharedBrowser, "context7");
  assert.equal(recoveredMenu.find(i => i.label === "从全部实例关闭")?.disabled, false, "强制重新读取后应清除冲突锁并覆盖快照");
  await browserCloseOpenMenu(sharedBrowser);

  const allToasts = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()");
  assert.ok(allToasts.length >= 3 && allToasts.every(t => t.variant === "danger"), "MCP 设置页弹出的通知必须全部为异常通知");
});

// 共享夹具：构建最小合规的实例设置响应，避免在 LP-0704~LP-0710 回归用例中重复样板。
function makeCodexSettingsPayload(overrides = {}) {
  const base = {
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    readOnly: false,
    revision: "rev-1",
    preferenceRevision: "pref-1",
    connection: { mode: "account", authenticated: true, email: "dev@example.com", plan: "Pro", canLogout: true, canLogin: false, canConfigureApi: true },
    runtime: {
      installed: true,
      version: "0.1.0",
      path: "C:\\tools\\codex.exe",
      updateStrategy: "two-step",
      hasUpdate: true,
      latestVersion: "0.2.0",
    },
    settings: {
      todo: true,
      memories: true,
      memoriesAllowTools: null,
      multiAgent: null,
      goals: false,
      persistentSideThreads: false,
      disableAutoUpdate: false,
      ultraReasoningEnabled: false,
      hiddenModelIds: [],
      compactionModelEnabled: false,
      compactionModel: "session",
      compactionModelMode: "cache_expired",
    },
    models: [{ model: "gpt-5", displayName: "GPT-5", hiddenByInstance: false, supportedReasoningEfforts: [{ reasoningEffort: "high" }] }],
    extraSettings: [],
  };
  return {
    ...base,
    ...overrides,
    connection: overrides.connection ? { ...base.connection, ...overrides.connection } : base.connection,
    runtime: overrides.runtime ? { ...base.runtime, ...overrides.runtime } : base.runtime,
    settings: overrides.settings ? { ...base.settings, ...overrides.settings } : base.settings,
  };
}

function makeCompactionModelExtra(enabledValue) {
  return {
    id: "compactionModel",
    group: "缓存与压缩",
    kind: "enum",
    label: "手动压缩模型",
    description: "仅用于手动压缩，完成后自动切回原模型。",
    readOnly: false,
    enabledKey: "compactionModelEnabled",
    enabledValue,
    modeKey: "compactionModelMode",
    modeValue: "cache_expired",
    modeOptions: [
      { value: "cache_expired", label: "缓存失效使用", description: "无有效缓存时切换" },
      { value: "always", label: "默认使用", description: "手动压缩时始终切换" },
    ],
    options: [
      { value: "session", label: "跟随会话模型" },
      { value: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
    ],
  };
}

async function mountInstancesFixture({ instances, apiHandlerSource, desktop = true }) {
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "instances",
    desktop,
    apiHandlerSource: `async (path, body) => {
      const state = window.__SETTINGS_TEST__;
      if (path === "/api/settings/environments") {
        return { ok: true, environments: [], instances: ${JSON.stringify(instances)} };
      }
      return (${apiHandlerSource})(path, body, state);
    }`,
  });
}

test("LP-0704 会话实例页底部重新读取按钮具备无障碍名称「重新读取当前实例设置」（旧用例 12-instances-ui-components）", async () => {
  const payload = makeCodexSettingsPayload();
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async () => (${JSON.stringify(payload)})`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-multiAgent'))");
  const reloadAria = await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "重新读取");
    return btn ? btn.getAttribute("aria-label") : null;
  })()`);
  assert.equal(reloadAria, "重新读取当前实例设置");
});

test("LP-0705 实例开关保留原生默认 indeterminate 三态，且退出登录按钮具备无障碍名称（旧用例 12-instances-ui-components）", async () => {
  const agyPayload = makeCodexSettingsPayload({
    instanceId: "antigravity:local",
    backend: "antigravity",
    connection: { mode: "account", authenticated: true, email: "user@example.com", plan: "Ultra", canLogout: true, canConfigureApi: false },
    settings: { hiddenModelIds: [], persistentSideThreads: false, disableAutoUpdate: false },
  });
  const codexPayload = makeCodexSettingsPayload();
  await mountInstancesFixture({
    instances: [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", installed: true, ready: true }],
    apiHandlerSource: `async (_path, body, state) => {
      if (body?.operation === "logout") {
        return new Promise(resolve => {
          state.pendingResolvers.logout = () => resolve({ ok: true });
        });
      }
      return ${JSON.stringify(agyPayload)};
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-logout-entry'))");
  assert.equal(
    await sharedBrowser.cdp.eval("document.getElementById('settings-general-logout-entry')?.getAttribute('aria-label')"),
    "退出登录",
    "退出按钮常态应具备 aria-label='退出登录'",
  );
  const logoutRect = await sharedBrowser.cdp.eval(`(() => {
    const r = document.getElementById('settings-general-logout-entry').getBoundingClientRect();
    const eye = document.querySelector('[aria-label="显示完整邮箱"]')?.getBoundingClientRect();
    return { height: r.height, width: r.width, eyeHeight: eye?.height, eyeWidth: eye?.width };
  })()`);
  assert.equal(logoutRect.height, 30, "退出登录按钮常态渲染高度应为 30px");
  assert.ok(logoutRect.width >= 45, "退出登录按钮宽度应满足至少 1.5 倍高度");
  assert.equal(logoutRect.eyeHeight, 30, "邮箱显隐图标按钮渲染高度应为 30px");
  assert.equal(logoutRect.eyeWidth, 30, "邮箱显隐图标按钮渲染宽度应为 30px");
  await sharedBrowser.cdp.eval("document.getElementById('settings-general-logout-entry').click()");
  await sharedBrowser.waitFor(
    "Boolean([...document.querySelectorAll('[role=\"alertdialog\"] button, [role=\"dialog\"] button')].find(b => (b.textContent || '').trim() === '退出登录'))",
  );
  await sharedBrowser.cdp.eval(
    "[...document.querySelectorAll('[role=\"alertdialog\"] button, [role=\"dialog\"] button')].find(b => (b.textContent || '').trim() === '退出登录').click()",
  );
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.logout)");
  assert.equal(
    await sharedBrowser.cdp.eval("document.getElementById('settings-general-logout-entry')?.getAttribute('aria-label')"),
    "正在退出 Antigravity 账号",
    "Antigravity 退出中应具备 aria-label='正在退出 Antigravity 账号'",
  );
  const logoutBusyRect = await sharedBrowser.cdp.eval(`(() => {
    const r = document.getElementById('settings-general-logout-entry').getBoundingClientRect();
    return { height: r.height, width: r.width };
  })()`);
  assert.equal(logoutBusyRect.height, 30, "退出登录按钮加载态渲染高度应保持 30px");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.logout()");
  await sharedBrowser.waitFor("document.getElementById('settings-general-logout-entry')?.getAttribute('aria-busy') !== 'true'");

  // 核对未登录态「登录」按钮渲染高度同为 30px
  const agyLoggedOutPayload = makeCodexSettingsPayload({
    instanceId: "antigravity:local",
    backend: "antigravity",
    connection: { mode: "account", authenticated: false, email: null, plan: null, canLogin: true, canLogout: false, canConfigureApi: false },
    settings: { hiddenModelIds: [], persistentSideThreads: false, disableAutoUpdate: false },
  });
  await mountInstancesFixture({
    instances: [{ id: "antigravity:local", backend: "antigravity", label: "Antigravity", installed: true, ready: true }],
    apiHandlerSource: `async () => (${JSON.stringify(agyLoggedOutPayload)})`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-login-entry'))");
  const loginRect = await sharedBrowser.cdp.eval(`(() => {
    const r = document.getElementById('settings-general-login-entry').getBoundingClientRect();
    return { height: r.height, width: r.width };
  })()`);
  assert.equal(loginRect.height, 30, "登录按钮渲染高度应为 30px");
  assert.ok(loginRect.width >= 45, "登录按钮宽度应满足至少 1.5 倍高度");

  // 核对 Codex 未登录态「API 接入」与「账号登录」同行均渲染为 30px
  const codexLoggedOutPayload = makeCodexSettingsPayload({
    connection: { mode: "account", authenticated: false, email: null, plan: null, canLogin: true, canLogout: false, canConfigureApi: true },
  });
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async () => (${JSON.stringify(codexLoggedOutPayload)})`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-api-entry') && document.getElementById('settings-general-login-entry'))");
  const codexUnauthRects = await sharedBrowser.cdp.eval(`(() => {
    const api = document.getElementById('settings-general-api-entry').getBoundingClientRect();
    const login = document.getElementById('settings-general-login-entry').getBoundingClientRect();
    return { apiH: api.height, apiW: api.width, loginH: login.height, loginW: login.width };
  })()`);
  assert.equal(codexUnauthRects.apiH, 30, "API 接入按钮渲染高度应为 30px");
  assert.ok(codexUnauthRects.apiW >= 45, "API 接入按钮宽度应满足至少 1.5 倍高度");
  assert.equal(codexUnauthRects.loginH, 30, "账号登录按钮渲染高度应为 30px");
  assert.ok(codexUnauthRects.loginW >= 45, "账号登录按钮宽度应满足至少 1.5 倍高度");

  // 核对 Codex API 模式「设置」按钮渲染高度同为 30px
  const codexApiPayload = makeCodexSettingsPayload({
    connection: { mode: "api", authenticated: true, apiName: "MyGateway", apiUrl: "https://api.example.com", canConfigureApi: true, canLogout: false },
  });
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async () => (${JSON.stringify(codexApiPayload)})`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-api-entry'))");
  const codexApiRect = await sharedBrowser.cdp.eval(`(() => {
    const r = document.getElementById('settings-general-api-entry').getBoundingClientRect();
    return { height: r.height, width: r.width };
  })()`);
  assert.equal(codexApiRect.height, 30, "API 模式设置按钮渲染高度应为 30px");
  assert.ok(codexApiRect.width >= 45, "API 模式设置按钮宽度应满足至少 1.5 倍高度");

  // 切换到 Codex 实例，核对原生默认 null 开关呈 indeterminate（role=checkbox + aria-checked=mixed）
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async () => (${JSON.stringify(codexPayload)})`,
  });
  await sharedBrowser.waitFor("Boolean(document.querySelector('[aria-label=\"子智能体（V2 模式），使用原生默认\"]'))");
  const switchStates = await sharedBrowser.cdp.eval(`(() => {
    const read = label => {
      const el = document.querySelector(\`[aria-label="\${label}"]\`);
      return { role: el?.getAttribute("role"), checked: el?.getAttribute("aria-checked") };
    };
    return {
      multiAgent: read("子智能体（V2 模式），使用原生默认"),
      allowTools: read("允许从使用工具的聊天中生成记忆，使用原生默认") || read("允许从使用工具的聊天中生成记忆"),
    };
  })()`);
  assert.deepEqual(switchStates.multiAgent, { role: "checkbox", checked: "mixed" }, "multiAgent=null 应呈原生默认 indeterminate 第三态");
  assert.deepEqual(switchStates.allowTools, { role: "checkbox", checked: "mixed" }, "memoriesAllowTools=null 且记忆开启时应呈 indeterminate 第三态");

  // 无可选实例时，「显示此实例」开关呈 indeterminate 第三态
  await mountInstancesFixture({ instances: [], apiHandlerSource: "async () => ({ ok: true })" });
  await sharedBrowser.waitFor("Boolean(document.querySelector('[aria-label=\"显示此实例\"]'))");
  const displayState = await sharedBrowser.cdp.eval(`(() => {
    const el = document.querySelector('[aria-label="显示此实例"]');
    return { role: el?.getAttribute("role"), checked: el?.getAttribute("aria-checked") };
  })()`);
  assert.deepEqual(displayState, { role: "checkbox", checked: "mixed" }, "无可选实例时显示开关应呈 indeterminate 第三态");
});

test("LP-0706 手动压缩模型策略控件具备策略提示与键盘展开，手机端开关位于首行右侧，且工具记忆保留原生默认三态（旧用例 01-navigation-settings）", async () => {
  const disabledPayload = makeCodexSettingsPayload({
    settings: { compactionModelEnabled: false, compactionModel: "session", compactionModelMode: "cache_expired", memories: true, memoriesAllowTools: null },
    extraSettings: [makeCompactionModelExtra(false)],
  });
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async (_path, body, state) => {
      state.saved ||= [];
      if (body?.operation === "save") {
        state.saved.push(structuredClone(body.settings));
        state.current = { ...state.current, settings: { ...state.current.settings, ...body.settings } };
        return state.current;
      }
      state.current ||= ${JSON.stringify(disabledPayload)};
      return state.current;
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-compactionModelMode'))");
  const disabledCheck = await sharedBrowser.cdp.eval(`(() => {
    const sw = document.querySelector('[aria-label="启用手动压缩模型"]');
    const mode = document.getElementById("settings-general-compactionModelMode");
    const model = document.getElementById("settings-general-compactionModel");
    return {
      swChecked: sw?.getAttribute("aria-checked"),
      modeDisabled: Boolean(mode?.disabled),
      modelDisabled: Boolean(model?.disabled),
      modeHasPopup: mode?.getAttribute("aria-haspopup"),
      modeAriaDesc: mode?.getAttribute("aria-description"),
      modeTitle: mode?.getAttribute("title"),
    };
  })()`);
  assert.equal(disabledCheck.swChecked, "false");
  assert.equal(disabledCheck.modeDisabled, true);
  assert.equal(disabledCheck.modelDisabled, true);
  assert.equal(disabledCheck.modeHasPopup, "menu");
  assert.equal(disabledCheck.modeAriaDesc, "当前策略：缓存失效使用");
  assert.equal(disabledCheck.modeTitle, "手动压缩模型策略：缓存失效使用 · 无有效缓存时切换");

  // 开启独立开关后，通过键盘 End 展开策略菜单并聚焦末项，点击切换为 always
  await sharedBrowser.cdp.eval("document.querySelector('[aria-label=\"启用手动压缩模型\"]').click()");
  await sharedBrowser.waitFor("document.getElementById('settings-general-compactionModelMode')?.disabled === false");
  await sharedBrowser.cdp.eval(`(() => {
    const mode = document.getElementById("settings-general-compactionModelMode");
    mode.focus();
    mode.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="menu"] [role^="menuitem"]\'))');
  const focusedMenuLabel = await sharedBrowser.cdp.eval(`(() => {
    const active = document.activeElement;
    return active?.getAttribute("aria-label") || (active?.textContent || "").trim();
  })()`);
  assert.equal(focusedMenuLabel, "默认使用", "按 End 键打开策略菜单时应定位到末项");
  await sharedBrowser.cdp.eval(`(() => {
    const items = [...document.querySelectorAll('[role="menu"] [role^="menuitem"]')];
    items[1]?.click();
  })()`);
  await sharedBrowser.waitFor("window.__SETTINGS_TEST__.saved.some(s => s.compactionModelMode === 'always')");
  assert.equal(
    await sharedBrowser.cdp.eval("document.getElementById('settings-general-compactionModelMode')?.getAttribute('aria-description')"),
    "当前策略：默认使用",
  );

  // 菜单展开期间关闭开关并重新开启，策略菜单不得意外自动弹出
  await sharedBrowser.cdp.eval(`(() => {
    const mode = document.getElementById("settings-general-compactionModelMode");
    mode.focus();
    mode.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="menu"] [role^="menuitem"]\'))');
  await sharedBrowser.cdp.eval("document.querySelector('[aria-label=\"启用手动压缩模型\"]').click()");
  await sharedBrowser.waitFor("document.getElementById('settings-general-compactionModelMode')?.disabled === true");
  await sharedBrowser.waitFor('!document.querySelector(\'[role="menu"] [role^="menuitem"]\')');
  await sharedBrowser.cdp.eval("document.querySelector('[aria-label=\"启用手动压缩模型\"]').click()");
  await sharedBrowser.waitFor("document.getElementById('settings-general-compactionModelMode')?.disabled === false");
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    await sharedBrowser.cdp.eval('Boolean(document.querySelector(\'[role="menu"] [role^="menuitem"]\'))'),
    false,
    "重新开启手动压缩模型开关后，此前被禁用的策略菜单不得自动弹出",
  );

  // 校验工具记忆开关保留原生默认三态（null -> mixed -> 切换 true/false 往返保存并更新 aria-checked 与 aria-label）
  const readAllowToolsExpr = `(() => {
    const el = document.querySelector('[aria-label^="允许从使用工具的聊天中生成记忆"]');
    return {
      role: el?.getAttribute("role"),
      checked: el?.getAttribute("aria-checked"),
      ariaLabel: el?.getAttribute("aria-label"),
      disabled: Boolean(el?.disabled),
    };
  })()`;
  const allowToolsInit = await sharedBrowser.cdp.eval(readAllowToolsExpr);
  assert.deepEqual(
    allowToolsInit,
    {
      role: "checkbox",
      checked: "mixed",
      ariaLabel: "允许从使用工具的聊天中生成记忆，使用原生默认",
      disabled: false,
    },
    "memoriesAllowTools=null 且记忆开启时应呈 indeterminate 第三态",
  );
  const savesBeforeTools = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.saved.length");
  await sharedBrowser.cdp.eval(`document.querySelector('[aria-label^="允许从使用工具的聊天中生成记忆"]').click()`);
  await sharedBrowser.waitFor(`window.__SETTINGS_TEST__.saved.length > ${savesBeforeTools}`);
  const firstToolVal = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.saved.at(-1)?.memoriesAllowTools");
  assert.equal(typeof firstToolVal, "boolean", "首次点击工具记忆原生默认开关后须提交布尔值");
  await sharedBrowser.waitFor(
    `document.querySelector('[aria-label^="允许从使用工具的聊天中生成记忆"]')?.getAttribute('aria-checked') === ${JSON.stringify(String(firstToolVal))}`,
  );
  assert.equal(
    await sharedBrowser.cdp.eval(`document.querySelector('[aria-label^="允许从使用工具的聊天中生成记忆"]')?.getAttribute('aria-label')`),
    "允许从使用工具的聊天中生成记忆",
  );
  const savesAfterFirstTool = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.saved.length");
  await sharedBrowser.cdp.eval(`document.querySelector('[aria-label^="允许从使用工具的聊天中生成记忆"]').click()`);
  await sharedBrowser.waitFor(`window.__SETTINGS_TEST__.saved.length > ${savesAfterFirstTool}`);
  const secondToolVal = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.saved.at(-1)?.memoriesAllowTools");
  assert.equal(secondToolVal, !firstToolVal, "再次点击工具记忆开关须切换为相反布尔值以覆盖 true/false 两态");
  await sharedBrowser.waitFor(
    `document.querySelector('[aria-label^="允许从使用工具的聊天中生成记忆"]')?.getAttribute('aria-checked') === ${JSON.stringify(String(secondToolVal))}`,
  );

  // 手机端（390px）：开关位于首行右侧与标题同行，模型与策略控件落在次行
  await sharedBrowser.cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  try {
    await new Promise(r => setTimeout(r, 80));
    const mobileGeo = await sharedBrowser.cdp.eval(`(() => {
      const sw = document.querySelector('[aria-label="启用手动压缩模型"]');
      const model = document.getElementById("settings-general-compactionModel");
      const row = sw?.closest("[data-compaction-model-row]");
      const title = row?.querySelector("[data-compaction-model-title]");
      const copy = title?.parentElement;
      if (!sw || !model || !title || !copy) return null;
      const sr = sw.getBoundingClientRect();
      const cr = copy.getBoundingClientRect();
      const mr = model.getBoundingClientRect();
      return { swTop: sr.top, swBottom: sr.bottom, swLeft: sr.left, copyTop: cr.top, copyBottom: cr.bottom, copyRight: cr.right, modelTop: mr.top };
    })()`);
    assert.ok(mobileGeo, "手机端手动压缩模型行应渲染独立布局容器");
    assert.ok(mobileGeo.swTop >= mobileGeo.copyTop - 2 && mobileGeo.swBottom <= mobileGeo.copyBottom + 2, "手机端开关应与标题说明位于同一首行");
    assert.ok(mobileGeo.swLeft >= mobileGeo.copyRight - 4, "手机端开关应位于首行右侧");
    assert.ok(mobileGeo.modelTop >= mobileGeo.copyBottom - 2, "手机端模型与策略选择器应位于次行");
  } finally {
    await sharedBrowser.cdp.send("Emulation.clearDeviceMetricsOverride");
  }
});

test("LP-0707 升级/安装失败详情弹窗具备无障碍标签并将初始焦点落在关闭按钮（旧用例 19-scroll-install-focus-catalog）", async () => {
  const payload = makeCodexSettingsPayload();
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async (_path, body) => {
      if (body?.operation === "upgrade") {
        return { ...${JSON.stringify(payload)}, upgradeResult: { ok: false, upgraded: false, message: "升级失败：EACCES", output: "npm ERR! code EACCES" } };
      }
      return ${JSON.stringify(payload)};
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-version-action'))");
  await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action').click()");
  await sharedBrowser.waitFor("Boolean([...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看详情'))");
  await sharedBrowser.cdp.eval("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看详情').click()");
  await sharedBrowser.waitFor("Boolean(document.querySelector('[role=\"dialog\"] pre'))");
  await new Promise(r => setTimeout(r, 80));
  const dialogCheck = await sharedBrowser.cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const copyBtn = [...dlg.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "复制日志");
    const closeBtn = [...dlg.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "关闭");
    return {
      preText: dlg.querySelector("pre")?.textContent || "",
      copyAria: copyBtn?.getAttribute("aria-label"),
      closeAria: closeBtn?.getAttribute("aria-label"),
      activeIsClose: document.activeElement === closeBtn,
    };
  })()`);
  assert.match(dialogCheck.preText, /EACCES/);
  assert.equal(dialogCheck.copyAria, "复制升级输出日志");
  assert.equal(dialogCheck.closeAria, "关闭升级失败详情弹窗");
  assert.equal(dialogCheck.activeIsClose, true, "失败详情弹窗打开后初始焦点必须落在关闭按钮");
});

test("LP-0708 版本与升级卡片忙碌态按钮与查看详情按钮具备完整无障碍名称（旧用例 19-scroll-install-focus-catalog）", async () => {
  const twoStepPayload = makeCodexSettingsPayload({
    runtime: { installed: true, version: "0.1.0", path: "C:\\tools\\codex.exe", updateStrategy: "two-step", hasUpdate: false },
  });
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async (_path, body, state) => {
      if (body?.operation === "checkUpdate") {
        return new Promise(resolve => {
          state.pendingResolvers.check = () =>
            resolve({ ...${JSON.stringify(twoStepPayload)}, runtime: { ...${JSON.stringify(twoStepPayload.runtime)}, hasUpdate: true, latestVersion: "0.2.0" } });
        });
      }
      if (body?.operation === "upgrade") {
        return new Promise(resolve => {
          state.pendingResolvers.upgrade = () =>
            resolve({ ...${JSON.stringify(twoStepPayload)}, upgradeResult: { ok: false, message: "升级失败", output: "err output" } });
        });
      }
      return ${JSON.stringify(twoStepPayload)};
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-version-action'))");
  await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action').click()");
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.check)");
  assert.equal(await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action')?.getAttribute('aria-label')"), "正在检查更新");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.check()");
  await sharedBrowser.waitFor("(document.getElementById('settings-general-version-action')?.textContent || '').includes('升级')");
  await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action').click()");
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.upgrade)");
  assert.equal(await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action')?.getAttribute('aria-label')"), "正在升级");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.upgrade()");
  await sharedBrowser.waitFor("Boolean([...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看详情'))");
  assert.equal(
    await sharedBrowser.cdp.eval("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看详情')?.getAttribute('aria-label')"),
    "查看升级失败详细输出",
  );

  // 未安装可安装场景：安装中 aria-label='正在安装'，安装失败详情按钮 aria-label='查看安装失败详细输出'
  const installPayload = makeCodexSettingsPayload({
    runtime: { installed: false, updateStrategy: "installable", installDescription: "一键安装" },
  });
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: false, ready: false }],
    apiHandlerSource: `async (_path, body, state) => {
      if (body?.operation === "install") {
        return new Promise(resolve => {
          state.pendingResolvers.install = () =>
            resolve({ ...${JSON.stringify(installPayload)}, installResult: { ok: false, installed: false, message: "安装失败", output: "Invoke-WebRequest error" } });
        });
      }
      return ${JSON.stringify(installPayload)};
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-version-action'))");
  await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action').click()");
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.install)");
  assert.equal(await sharedBrowser.cdp.eval("document.getElementById('settings-general-version-action')?.getAttribute('aria-label')"), "正在安装");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.install()");
  await sharedBrowser.waitFor("Boolean([...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看详情'))");
  assert.equal(
    await sharedBrowser.cdp.eval("[...document.querySelectorAll('button')].find(b => (b.textContent || '').trim() === '查看详情')?.getAttribute('aria-label')"),
    "查看安装失败详细输出",
  );
});

test("LP-0710 实例响应严格校验 models/inventory 行字段，且清空 Codex 记忆校验 scope/identity 与外部补拉", async () => {
  // 1) validateInstanceSettingsResponse：general 页 models 与 Codex ultraReasoningEnabled 校验
  const validGeneral = makeCodexSettingsPayload();
  assert.equal(validateInstanceSettingsResponse(validGeneral, "codex:local", "codex", "general").instanceId, "codex:local");
  for (const bad of [
    { ...validGeneral, models: "not-array" },
    { ...validGeneral, models: [{ displayName: "缺 model 字段" }] },
    { ...validGeneral, models: [{ model: "gpt-5", hiddenByInstance: "yes" }] },
    { ...validGeneral, models: [{ model: "gpt-5", displayName: 123 }] },
    { ...validGeneral, models: [{ model: "gpt-5", supportedReasoningEfforts: [{}] }] },
    { ...validGeneral, settings: { ...validGeneral.settings, ultraReasoningEnabled: "true" } },
  ]) {
    assert.throws(() => validateInstanceSettingsResponse(bad, "codex:local", "codex", "general"), /实例模型设置字段不完整，请重新读取。/);
  }

  // 2) validateInstanceSettingsResponse：非 general 页 inventory.data 逐行校验
  const validHooks = {
    ok: true,
    instanceId: "codex:local",
    backend: "codex",
    readOnly: false,
    revision: "r1",
    preferenceRevision: "p1",
    settings: {},
    inventory: { enabled: true, data: [{ id: "h1", name: "Hook 1", canToggle: true, enabled: true, defaultEnabled: false }] },
  };
  assert.equal(validateInstanceSettingsResponse(validHooks, "codex:local", "codex", "hooks").instanceId, "codex:local");
  for (const badRow of [null, {}, { name: "no-id", canToggle: true }, { id: "h1", enabled: "yes" }, { id: "h1", defaultEnabled: 1 }]) {
    assert.throws(
      () => validateInstanceSettingsResponse({ ...validHooks, inventory: { enabled: true, data: [badRow] } }, "codex:local", "codex", "hooks"),
      /实例扩展列表字段不完整，请重新读取。/,
    );
  }

  // 3) resetCodexMemories：外部刷新标记在 finally 补拉 + identity/scope 变化保护
  const payload = makeCodexSettingsPayload();
  await mountInstancesFixture({
    instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
    apiHandlerSource: `async (_path, body, state) => {
      if (body?.operation === "resetMemories") {
        return new Promise(resolve => {
          state.pendingResolvers.resetMem = () => resolve(${JSON.stringify(payload)});
        });
      }
      return ${JSON.stringify(payload)};
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.getElementById('settings-general-resetMemories'))");
  const readsBefore = await sharedBrowser.cdp.eval(
    "window.__SETTINGS_TEST__.requests.filter(r => r.path === '/api/settings/instance' && !r.body?.operation).length",
  );
  await sharedBrowser.cdp.eval("document.getElementById('settings-general-resetMemories').click()");
  await sharedBrowser.waitFor(
    "Boolean([...document.querySelectorAll('[role=\"alertdialog\"] button, [role=\"dialog\"] button')].find(b => (b.textContent || '').trim() === '确认删除'))",
  );
  await sharedBrowser.cdp.eval(
    "[...document.querySelectorAll('[role=\"alertdialog\"] button, [role=\"dialog\"] button')].find(b => (b.textContent || '').trim() === '确认删除').click()",
  );
  await sharedBrowser.waitFor("Boolean(window.__SETTINGS_TEST__.pendingResolvers.resetMem)");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ instance: true, instanceId: 'codex:local' })");
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.resetMem()");
  await sharedBrowser.waitFor(
    `window.__SETTINGS_TEST__.requests.filter(r => r.path === '/api/settings/instance' && !r.body?.operation).length > ${readsBefore}`,
  );
  assert.ok(
    await sharedBrowser.cdp.eval(
      `window.__SETTINGS_TEST__.requests.filter(r => r.path === '/api/settings/instance' && !r.body?.operation).length > ${readsBefore}`,
    ),
    "resetCodexMemories 期间收到外部实例变更事件时，finally 必须补拉刷新",
  );

  // identity 与 scope 变化保护（在独立挂载实例中分别切换 nativeConnectionVersion 与 authorizationScope）
  await sharedBrowser.reset();
  const guardResult = await sharedBrowser.cdp.eval(`(async () => {
    const runCase = async mode => {
      let scope = "scope-1";
      let connVer = 1;
      let resolveReset = null;
      let resetPromise = null;
      let resetResolved = false;
      let scopeChecksAfterReset = 0;
      const payload = ${JSON.stringify(payload)};
      const bridge = {
        async request(path, body) {
          if (path === "/api/settings/environments") {
            return { ok: true, environments: [], instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }] };
          }
          if (body?.operation === "resetMemories") {
            resetPromise = new Promise(resolve => {
              resolveReset = () => {
                resetResolved = true;
                resolve(payload);
              };
            });
            return resetPromise;
          }
          return payload;
        },
        appearance: { getState: () => ({}), updateState: () => ({}), applyAppearance() {}, listAppearanceThemes: () => [], resolveThemePalette: () => ({}), appearanceThemeColors: () => ({}), appearanceButtonColor: () => null, readRemoteBackground: async () => null, saveRemoteBackground: async () => {}, clearRemoteBackground: async () => {}, setAppearanceThemeMode() {}, resetAppearanceToDefaults: async () => {}, subscribeAndroidAmbientLight: () => () => {}, currentAutomaticThemeLightLux: () => 20, setAutomaticThemeLightLux: () => true, selectAppearanceThemePreset: () => true, recordAppearanceColorOverride() {} },
        sharedSettings: { getSnapshot: () => ({ scope, ready: true, saving: false, notificationsReady: false, error: "", revision: 1, epoch: "e1", instanceRevision: 1, settings: { sessionInstances: null, sessionTypes: { codex: true } }, stored: {} }), subscribe: () => () => {}, saveSharedSettings: async () => ({}), refreshSharedSettings: async () => ({}), sharedSettingsWritable: () => true },
        platform: {
          isDesktopClient: true,
          isAndroidContainer: false,
          isMobileViewport: () => false,
          isConnected: () => true,
          readOnly: () => false,
          authorizationScope: () => {
            if (resetResolved) scopeChecksAfterReset += 1;
            return scope;
          },
          nativeConnectionVersion: () => connVer,
          capabilities: { instanceSettings: true, desktopInstanceApiSettings: true },
          wslIcon: null,
          pwaState: () => ({ status: "ready", message: "", retryable: false }),
          subscribePwaState: () => () => {},
          retryPwaCache: async () => {},
          androidNotifications: { read: async () => ({}), requestPermission: async () => ({}), openSystemSettings: async () => ({}), subscribe: () => () => {} },
          androidDiagnostics: { diagnosticsVersion: async () => null, exportDiagnostics: async () => {}, sendDiagnostics: async () => {} },
        },
        hostActions: { updateComposer() {}, loadModels: async () => {}, refreshSkillCatalog: async () => {}, pruneLiveThreadStores() {}, rememberInstancePermissionCatalog() {}, invalidateModelCatalog: async () => {}, syncInstanceCatalog: async () => [], renderSidebar() {}, copyText: async () => true, openExternalHelp() {}, setInstanceDisplay: async () => {}, getActiveInstanceId: () => "codex:local", clearUltraEffortInPanes() {}, onBeforeBack() {}, onBack() {} },
      };
      await window.__ISLAND__.mount("settings-page", { initialPage: "instances", runtimeBridge: bridge }, "appearance-screen");
      const wait = async (fn, label = "condition", timeoutMs = 4000) => {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          if (fn()) return;
          await new Promise(r => requestAnimationFrame(r));
        }
        if (fn()) return;
        throw new Error("timeout: " + label);
      };
      await wait(() => Boolean(document.getElementById("settings-general-resetMemories")), "resetMemories button");
      document.getElementById("settings-general-resetMemories").click();
      await wait(() => Boolean([...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "确认删除")), "confirm dialog");
      [...document.querySelectorAll('[role="alertdialog"] button, [role="dialog"] button')].find(b => (b.textContent || "").trim() === "确认删除").click();
      await wait(() => Boolean(resolveReset), "resetMemories in-flight");
      if (mode === "identity") connVer = 2;
      if (mode === "scope") scope = "scope-2";
      resolveReset();
      await resetPromise;
      if (mode === "identity") {
        await wait(() => {
          const txt = (document.querySelector("footer [role='status']")?.textContent || "").trim();
          return Boolean(txt) && !txt.includes("正在删除 Codex 记忆");
        }, "identity footer status");
      } else {
        await wait(() => scopeChecksAfterReset >= 1, "scope guard checked after reset");
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      }
      const statusText = document.querySelector("footer [role='status']")?.textContent || "";
      window.__ISLAND__.unmount();
      return statusText;
    };
    return { identityStatus: await runCase("identity"), scopeStatus: await runCase("scope") };
  })()`);
  assert.equal(guardResult.identityStatus, "实例或服务已变化，请重新读取核对结果。");
  assert.doesNotMatch(guardResult.scopeStatus, /已删除本机上的全部 Codex 记忆/, "授权 scope 变化后应静默忽略返回结果，不得写入成功提示");
});

test("LP-0714 MCP 编辑弹窗点击添加环境变量与添加请求头后自动聚焦新行首输入框", async () => {
  const server = { id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], env: {}, enabled: { "codex:local": true } };
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    apiHandlerSource: `async () => ({ ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false, instances: ${JSON.stringify(LOCAL_3)}, servers: ${JSON.stringify([server])}, discovered: [] })`,
  });
  await sharedBrowser.waitFor("Boolean(document.querySelector('button[aria-label=\"编辑 context7\"]'))");
  await sharedBrowser.cdp.eval("document.querySelector('button[aria-label=\"编辑 context7\"]').click()");
  await sharedBrowser.waitFor("Boolean(document.querySelector('[role=\"dialog\"]'))");

  // stdio: 连续点击「添加环境变量」，每次都自动聚焦新行变量名输入框
  await sharedBrowser.cdp.eval("[...document.querySelectorAll('[role=\"dialog\"] button')].find(b => (b.textContent || '').includes('添加环境变量')).click()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="变量名（如 API_KEY） 1"]\'))');
  assert.equal(
    await sharedBrowser.cdp.eval("document.activeElement?.getAttribute('aria-label')"),
    "变量名（如 API_KEY） 1",
    "添加第 1 条环境变量后应自动聚焦其变量名输入框",
  );
  await sharedBrowser.cdp.eval("[...document.querySelectorAll('[role=\"dialog\"] button')].find(b => (b.textContent || '').includes('添加环境变量')).click()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="变量名（如 API_KEY） 2"]\'))');
  assert.equal(
    await sharedBrowser.cdp.eval("document.activeElement?.getAttribute('aria-label')"),
    "变量名（如 API_KEY） 2",
    "添加第 2 条环境变量后应自动聚焦新行变量名输入框",
  );

  // http: 点击「添加请求头」后自动聚焦 Header 名称输入框
  await sharedBrowser.cdp.eval("[...document.querySelectorAll('[role=\"dialog\"] [role=\"tab\"]')].find(t => (t.textContent || '').includes('http')).click()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="服务 URL 地址"]\'))');
  await sharedBrowser.cdp.eval("[...document.querySelectorAll('[role=\"dialog\"] button')].find(b => (b.textContent || '').includes('添加请求头')).click()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] input[aria-label="Header 名称（如 Authorization） 1"]\'))');
  assert.equal(
    await sharedBrowser.cdp.eval("document.activeElement?.getAttribute('aria-label')"),
    "Header 名称（如 Authorization） 1",
    "添加请求头后应自动聚焦其 Header 名称输入框",
  );
});

test("LP-0715 原生配置映射预览弹窗差异块位于代码预览下方、含覆盖说明、同步后回收焦点且失败兜底与滚动可见（旧用例 mcp-settings）", async () => {
  const server = {
    id: "context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "context7"],
    env: {},
    enabled: { "codex:local": true },
    instanceDiffs: [{ instanceId: "claude:local", summary: ["环境变量不同"], targetPreview: "npx -y context7" }],
  };
  await mountSettingsIslandInBrowser(sharedBrowser, {
    initialPage: "mcp",
    apiHandlerSource: `async (_path, body) => {
      const state = window.__SETTINGS_TEST__;
      state.servers ||= ${JSON.stringify([server])};
      if (body?.action === "preview") {
        return { ok: true, previews: { codexToml: "[mcp_servers.context7]", claudeJson: "{}", antigravityJson: "{}" } };
      }
      if (body?.action === "sync") {
        if (state.failSyncEmpty) {
          state.failSyncEmpty = false;
          throw new Error("");
        }
        state.servers[0].instanceDiffs = [];
        return { ok: true, snapshotSeq: 2, desktopManagement: true, remoteMasked: false, readOnly: false, instances: ${JSON.stringify(LOCAL_3)}, servers: state.servers, discovered: [] };
      }
      return { ok: true, snapshotSeq: 1, desktopManagement: true, remoteMasked: false, readOnly: false, instances: ${JSON.stringify(LOCAL_3)}, servers: state.servers, discovered: [] };
    }`,
  });
  await sharedBrowser.waitFor("Boolean(document.querySelector('button[aria-label=\"context7 更多操作\"]'))");
  await browserClickRowMenuAction(sharedBrowser, "context7", "查看原生配置映射");
  await sharedBrowser.waitFor("(document.querySelector('[role=\"dialog\"]')?.textContent || '').includes('同步到全部已开启实例')");

  const layoutCheck = await sharedBrowser.cdp.eval(`(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const pre = dlg.querySelector("pre");
    const syncBtn = [...dlg.querySelectorAll("button")].find(b => (b.textContent || "").includes("同步到全部已开启实例"));
    return {
      hasNote: (dlg.textContent || "").includes("所有实例共用统一仓库配置；同步后将用上方原生映射覆盖上述已开启的在线实例。"),
      diffAfterPre: Boolean(pre && syncBtn && (pre.compareDocumentPosition(syncBtn) & Node.DOCUMENT_POSITION_FOLLOWING)),
    };
  })()`);
  assert.equal(layoutCheck.hasNote, true, "映射预览弹窗差异块必须展示覆盖说明文案");
  assert.equal(layoutCheck.diffAfterPre, true, "映射预览弹窗差异块必须位于代码预览 <pre> 下方");

  // 同步失败（空错误消息）：展示兜底文案并调用 scrollIntoView
  await sharedBrowser.cdp.eval(`(() => {
    window.__SETTINGS_TEST__.failSyncEmpty = true;
    window.__SETTINGS_TEST__.scrollCalledOnAlert = false;
    const orig = Element.prototype.scrollIntoView;
    window.__SETTINGS_TEST__._origScrollIntoView = orig;
    Element.prototype.scrollIntoView = function(...args) {
      if (this.getAttribute("role") === "alert") window.__SETTINGS_TEST__.scrollCalledOnAlert = true;
      return orig.apply(this, args);
    };
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("同步到全部已开启实例"));
    btn.focus();
    btn.click();
  })()`);
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="dialog"] [role="alert"]\'))');
  const failCheck = await sharedBrowser.cdp.eval(`(() => {
    const txt = (document.querySelector('[role="dialog"] [role="alert"]')?.textContent || "").trim();
    const scrolled = Boolean(window.__SETTINGS_TEST__.scrollCalledOnAlert);
    Element.prototype.scrollIntoView = window.__SETTINGS_TEST__._origScrollIntoView;
    return { txt, scrolled };
  })()`);
  assert.equal(failCheck.txt, "同步失败，请重新读取核对后重试");
  assert.equal(failCheck.scrolled, true, "同步失败错误提示必须滚动到可视区");

  // 同步成功清空差异块：若焦点在差异块内，必须回收焦点到关闭按钮
  await sharedBrowser.cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").includes("同步到全部已开启实例"));
    btn.focus();
    btn.click();
  })()`);
  await sharedBrowser.waitFor("!(document.querySelector('[role=\"dialog\"]')?.textContent || '').includes('同步到全部已开启实例')");
  await new Promise(r => setTimeout(r, 60));
  const focusRecovered = await sharedBrowser.cdp.eval(`(() => {
    const closeBtn = [...document.querySelectorAll('[role="dialog"] button')].find(b => (b.textContent || "").trim() === "关闭");
    return document.activeElement === closeBtn;
  })()`);
  assert.equal(focusRecovered, true, "同步清空差异块后焦点必须回收到关闭按钮");
});
