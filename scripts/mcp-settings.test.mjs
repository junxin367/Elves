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
    return svg
      ? {
          backend: svg.dataset.backend,
          viewBox: svg.getAttribute("viewBox"),
          fill: svg.getAttribute("fill"),
          path: svg.querySelector("path")?.getAttribute("d") || "",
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

  const instancesWithWsl = [...LOCAL_3, { id: "claude:wsl:arch", backend: "claude", name: "Claude", distribution: "Arch", isWsl: true, available: true }];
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
      };
    })()`);
    assert.equal(mobileWithIcon.src, validPng, "移动端卡片 WSL 分组应使用原生 PNG wslIcon");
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

  const readsBeforeBroadcast = await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.emitSharedChange({ mcpChanged: true })");
  await new Promise(r => setTimeout(r, 80));
  assert.equal(
    await sharedBrowser.cdp.eval('window.__SETTINGS_TEST__.requests.filter(r => r.body?.action === "read").length'),
    readsBeforeBroadcast,
    "在途变更期间收到 mcpChanged 不得触发重读",
  );

  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.wsl()");
  await sharedBrowser.waitFor('Boolean(document.querySelector(\'[role="checkbox"][aria-label*="Ubuntu"][aria-label*="开启 context7"]\'))');
  await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.pendingResolvers.codex()");
  await new Promise(r => setTimeout(r, 80));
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
  await new Promise(r => setTimeout(r, 80));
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
  await new Promise(r => setTimeout(r, 80));
  const recoveredMenu = await browserOpenRowMoreMenu(sharedBrowser, "context7");
  assert.equal(recoveredMenu.find(i => i.label === "从全部实例关闭")?.disabled, false, "强制重新读取后应清除冲突锁并覆盖快照");
  await browserCloseOpenMenu(sharedBrowser);

  const allToasts = await sharedBrowser.cdp.eval("window.__SETTINGS_TEST__.getToasts()");
  assert.ok(allToasts.length >= 3 && allToasts.every(t => t.variant === "danger"), "MCP 设置页弹出的通知必须全部为异常通知");
});
