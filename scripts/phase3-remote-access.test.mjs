import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const model = await importWorkspaceModule("apps/elves-workspace/src/pages/remote-access/remoteAccessModel.ts");

const {
  DEFAULT_FRP_CONFIG,
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  PRIMARY_PROVIDER_ORDER,
  REMOTE_ACCESS_API_PREFIX,
  RESERVED_REMOTE_PORTS,
  RemoteAccessPermissionError,
  buildLocalRemoteAccessEndpoint,
  createDefaultRemoteAccessApiAdapter,
  createRemoteAccessApiAdapterFromCommand,
  detectDesktopWorkspaceEnvironment,
  formatByteSizeMb,
  formatRemoteDateTime,
  formatRemoteTimeOnly,
  frpPublicOrigin,
  getFrpBadgeMeta,
  getNgrokBadgeMeta,
  getZrokBadgeMeta,
  isRemoteAccessPermissionError,
  isRemoteAccessPollingFast,
  normalizeFrpConfig,
  normalizeFrpServerAddress,
  patchFrpConfigWithAutoOrigin,
  validateAccessKey,
  validateFixedTunnelName,
  validateFrpSaveInput,
  validateRemoteAccessFieldErrors,
  validateRemoteAccessSettings,
} = model;

function makeSettings(overrides = {}) {
  return {
    ...DEFAULT_REMOTE_ACCESS_SETTINGS,
    ...overrides,
  };
}

test("常量约束：保留端口固定为 [45221, 45223]，主链路顺序固定为 frp 在前、zrok 在后", () => {
  assert.deepEqual([...RESERVED_REMOTE_PORTS], [45221, 45223]);
  assert.deepEqual([...PRIMARY_PROVIDER_ORDER], ["frp", "zrok"]);
  assert.equal(REMOTE_ACCESS_API_PREFIX, "/api/desktop/remote-access");
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.port, 45222);
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.bindHost, "127.0.0.1");
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.deviceSessionHours, 0);
  assert.equal("readOnly" in DEFAULT_REMOTE_ACCESS_SETTINGS, false, "线上基线无 readOnly 开关");
  assert.equal("allowApprovals" in DEFAULT_REMOTE_ACCESS_SETTINGS, false, "线上基线无 allowApprovals 开关");
  assert.equal("selectRevocableOtherDevices" in model, false, "线上基线无批量撤销其他设备函数");
});

test("validateRemoteAccessSettings：端口范围校验与 45221 / 45223 保留端口拦截", () => {
  // 合法边界端口
  assert.equal(validateRemoteAccessSettings(makeSettings({ port: 1 })), null);
  assert.equal(validateRemoteAccessSettings(makeSettings({ port: 45222 })), null);
  assert.equal(validateRemoteAccessSettings(makeSettings({ port: 65535 })), null);

  // 保留端口 45221（本地代理）与 45223（Elves 本机入口）必须拦截，无论是否启用
  for (const reservedPort of [45221, 45223]) {
    const disabledErr = validateRemoteAccessSettings(makeSettings({ enabled: false, port: reservedPort }));
    const enabledErr = validateRemoteAccessSettings(makeSettings({ enabled: true, port: reservedPort }));
    assert.ok(disabledErr && disabledErr.includes("45221") && disabledErr.includes("45223"), `停用态也应拦截保留端口 ${reservedPort}`);
    assert.ok(enabledErr && enabledErr.includes("45221") && enabledErr.includes("45223"), `启用态必须拦截保留端口 ${reservedPort}`);
  }

  // 越界与非整数端口必须拦截
  for (const invalidPort of [0, -1, 65536, 70000, 45222.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const err = validateRemoteAccessSettings(makeSettings({ port: invalidPort }));
    assert.equal(err, "端口必须在 1–65535 之间。", `应拦截非法端口 ${String(invalidPort)}`);
  }
});

test("validateRemoteAccessSettings：监听 IPv4 / IPv6 合法性与启用态本机回环强约束", () => {
  // 合法回环 IPv4 与 IPv6（启用态放行）
  for (const loopbackHost of ["127.0.0.1", "127.0.1.1", "127.255.255.254", "::1", "0:0:0:0:0:0:0:1", " 127.0.0.1 "]) {
    assert.equal(validateRemoteAccessSettings(makeSettings({ enabled: true, bindHost: loopbackHost })), null, `回环地址 ${loopbackHost} 应放行`);
  }

  // 合法非回环 IPv4 与 IPv6：启用态拦截，停用态放行
  for (const nonLoopbackHost of ["0.0.0.0", "192.168.1.10", "10.0.0.2", "::", "2001:db8::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(
      validateRemoteAccessSettings(makeSettings({ enabled: true, bindHost: nonLoopbackHost })),
      "远程会话网页仅允许监听本机回环地址。",
      `启用态应拦截非回环地址 ${nonLoopbackHost}`,
    );
    assert.equal(
      validateRemoteAccessSettings(makeSettings({ enabled: false, bindHost: nonLoopbackHost })),
      null,
      `停用态应允许保存合法非回环地址 ${nonLoopbackHost}`,
    );
  }

  // 非法 IP（空串、域名、前导零、越界段、带端口、非法 IPv6）：启用/停用均拦截
  for (const invalidHost of ["", "   ", "localhost", "example.com", "256.0.0.1", "127.0.0.01", "127.0.0", "127.0.0.1:45222", "::ggg", "1:2:3:4:5:6:7:8:9"]) {
    assert.equal(
      validateRemoteAccessSettings(makeSettings({ enabled: false, bindHost: invalidHost })),
      "请填写有效的监听 IP 地址。",
      `停用态应拦截非法监听地址 ${invalidHost}`,
    );
    assert.equal(
      validateRemoteAccessSettings(makeSettings({ enabled: true, bindHost: invalidHost })),
      "请填写有效的监听 IP 地址。",
      `启用态应拦截非法监听地址 ${invalidHost}`,
    );
  }
});

test("validateRemoteAccessSettings：设备授权有效期 0 / 1 / 720 放行，721 / 负数 / 小数 / NaN 拦截", () => {
  for (const validHours of [0, 1, 24, 168, 720]) {
    assert.equal(validateRemoteAccessSettings(makeSettings({ deviceSessionHours: validHours })), null, `有效期 ${validHours} 小时应合法`);
  }

  for (const invalidHours of [-1, 0.5, 12.5, 721, 9999, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      validateRemoteAccessSettings(makeSettings({ deviceSessionHours: invalidHours })),
      "设备授权有效期必须在 1–720 小时之间。",
      `有效期 ${String(invalidHours)} 应被拦截`,
    );
  }

  // 字段级错误映射可同时收集多字段错误，便于表单行内独立提示
  const multiErrors = validateRemoteAccessFieldErrors(
    makeSettings({
      enabled: true,
      bindHost: "0.0.0.0",
      port: 45221,
      deviceSessionHours: 721,
    }),
  );
  assert.ok(multiErrors.bindHost);
  assert.ok(multiErrors.port);
  assert.ok(multiErrors.deviceSessionHours);
});

test("FRP 地址规范化、公网 Origin 推导与自动联动补丁", () => {
  // normalizeFrpServerAddress：支持粘贴 URL，提取主机名但不覆写端口；拒绝非 http/https 或含凭据
  assert.equal(normalizeFrpServerAddress("frp.example.com"), "frp.example.com");
  assert.equal(normalizeFrpServerAddress("  https://frp.example.com:8443/path?x=1  "), "frp.example.com");
  assert.equal(normalizeFrpServerAddress("http://198.51.100.12:7000"), "198.51.100.12");
  assert.equal(normalizeFrpServerAddress("ftp://frp.example.com"), "ftp://frp.example.com");
  assert.equal(normalizeFrpServerAddress("https://user:pass@frp.example.com"), "https://user:pass@frp.example.com");
  assert.equal(normalizeFrpServerAddress(""), "");

  // frpPublicOrigin：留空按 http://host:remotePort 自动生成；自定义须为纯净 http/https 根地址
  assert.equal(frpPublicOrigin({ serverAddr: "https://frp.example.com:7000", remotePort: 45222, publicOrigin: "" }), "http://frp.example.com:45222");
  assert.equal(frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 80, publicOrigin: "" }), "http://frp.example.com");
  assert.equal(
    frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 45222, publicOrigin: "https://remote.example.com/" }),
    "https://remote.example.com",
  );
  assert.equal(frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 45222, publicOrigin: "https://remote.example.com/sub" }), "");
  assert.equal(frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 45222, publicOrigin: "https://remote.example.com?a=1" }), "");
  assert.equal(frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 45222, publicOrigin: "https://remote.example.com#hash" }), "");
  assert.equal(frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 45222, publicOrigin: "ftp://remote.example.com" }), "");
  assert.equal(frpPublicOrigin({ serverAddr: "", remotePort: 45222, publicOrigin: "https://remote.example.com" }), "");
  assert.equal(frpPublicOrigin({ serverAddr: "frp.example.com", remotePort: 0, publicOrigin: "" }), "");

  // normalizeFrpConfig
  const normalized = normalizeFrpConfig({
    serverAddr: "https://node1.example.com:7000/admin",
    serverPort: 7000,
    remotePort: 45222,
    publicOrigin: "",
  });
  assert.deepEqual(normalized, {
    serverAddr: "node1.example.com",
    serverPort: 7000,
    remotePort: 45222,
    publicOrigin: "http://node1.example.com:45222",
    httpsMode: "provider",
  });

  // patchFrpConfigWithAutoOrigin：未自定义时清空 publicOrigin，已自定义时保留
  const baseFrp = { ...DEFAULT_FRP_CONFIG, serverAddr: "a.example.com", remotePort: 9001, publicOrigin: "https://custom.example.com" };
  assert.equal(patchFrpConfigWithAutoOrigin(baseFrp, { remotePort: 9002 }, false).publicOrigin, "");
  assert.equal(patchFrpConfigWithAutoOrigin(baseFrp, { remotePort: 9002 }, true).publicOrigin, "https://custom.example.com");

  // validateFrpSaveInput
  assert.equal(validateFrpSaveInput(normalized, "secret-token"), null);
  assert.ok(validateFrpSaveInput(normalized, "   "));
  assert.ok(validateFrpSaveInput({ ...normalized, serverPort: 0 }, "secret-token"));
  assert.ok(validateFrpSaveInput({ ...normalized, publicOrigin: "https://bad.example.com/path" }, "secret-token"));
});

test("validateAccessKey：严格校验 8–64 位可打印非空格 ASCII（[\\x21-\\x7e]）", () => {
  // 合法边界与符号集
  assert.equal(validateAccessKey("a".repeat(8)), null);
  assert.equal(validateAccessKey("Z".repeat(64)), null);
  assert.equal(validateAccessKey("!@#$%^&*()_+-=~`|[]{};:',.<>?/"), null);
  assert.equal(validateAccessKey("Elves-Key_2026!"), null);

  // 非法：长度不足/超长、空格、控制字符、非 ASCII
  assert.ok(validateAccessKey(""));
  assert.ok(validateAccessKey("a".repeat(7)));
  assert.ok(validateAccessKey("a".repeat(65)));
  assert.ok(validateAccessKey("abcd efgh"));
  assert.ok(validateAccessKey(" abcdefgh"));
  assert.ok(validateAccessKey("abcdefgh "));
  assert.ok(validateAccessKey("abcd\tefgh"));
  assert.ok(validateAccessKey("abcd\nefgh"));
  assert.ok(validateAccessKey("abcd\x7fefgh"));
  assert.ok(validateAccessKey("中文访问密钥1234"));
});

test("validateFixedTunnelName：严格校验 3–63 位小写字母/数字/连字符且首尾为字母数字", () => {
  // 合法边界
  assert.equal(validateFixedTunnelName("abc"), null);
  assert.equal(validateFixedTunnelName("a-b"), null);
  assert.equal(validateFixedTunnelName("0-9"), null);
  assert.equal(validateFixedTunnelName("elves-home-01"), null);
  assert.equal(validateFixedTunnelName(`a${"b".repeat(61)}c`), null);

  // 非法：空串、1 位、2 位、64 位、首尾连字符、大写、下划线、点号、空格
  for (const invalidName of ["", "a", "ab", `a${"b".repeat(62)}c`, "-abc", "abc-", "Abc", "my_tunnel", "my.tunnel", "my tunnel", "中文名称"]) {
    assert.ok(validateFixedTunnelName(invalidName), `非法固定公网名称 ${JSON.stringify(invalidName)} 应被拒绝`);
  }
});

test("本机桌面环境判定与 RemoteAccessApiAdapter：仅访问 /api/desktop/remote-access/*，非本机零请求直接受阻", async () => {
  // 环境探测：仅同时具备 __ELVES_CLIENT__ 且非远端域名时返回 true
  assert.equal(detectDesktopWorkspaceEnvironment({ __ELVES_CLIENT__: { open() {} }, location: { hostname: "127.0.0.1" } }), true);
  assert.equal(detectDesktopWorkspaceEnvironment({ window: { __ELVES_CLIENT__: { open() {} }, location: { hostname: "localhost" } } }), true);
  assert.equal(detectDesktopWorkspaceEnvironment({ __ELVES_CLIENT__: { open() {} }, location: { hostname: "::1" } }), true);
  assert.equal(detectDesktopWorkspaceEnvironment({ location: { hostname: "127.0.0.1" } }), false);
  assert.equal(detectDesktopWorkspaceEnvironment({ __ELVES_CLIENT__: { open() {} }, location: { hostname: "demo.zrok.io" } }), false);
  assert.equal(detectDesktopWorkspaceEnvironment({ __ELVES_CLIENT__: { open() {} }, location: { hostname: "192.168.1.5" } }), false);

  // 白名单端点构造
  assert.equal(buildLocalRemoteAccessEndpoint("status"), "/api/desktop/remote-access/status");
  assert.equal(buildLocalRemoteAccessEndpoint("saveSettings"), "/api/desktop/remote-access/saveSettings");
  assert.throws(() => buildLocalRemoteAccessEndpoint("../status"), /不支持/);
  assert.throws(() => buildLocalRemoteAccessEndpoint("https://evil.example.com/status"), /不支持/);

  // 非本机客户端：严禁发起 fetch，立即抛出 RemoteAccessPermissionError
  let fetchCalled = false;
  const blockedAdapter = createDefaultRemoteAccessApiAdapter({
    isDesktopClient: () => false,
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    },
  });
  assert.equal(blockedAdapter.isDesktopClient(), false);
  await assert.rejects(
    () => blockedAdapter.getStatus(),
    error => error instanceof RemoteAccessPermissionError && isRemoteAccessPermissionError(error) && error.code === 403,
  );
  assert.equal(fetchCalled, false, "非本机端受阻时绝不得发起任何网络请求");

  // 本机客户端：仅 POST 同源 /api/desktop/remote-access/<action>，并在收到 403 时转换为权限错误
  const requests = [];
  const localAdapter = createDefaultRemoteAccessApiAdapter({
    isDesktopClient: () => true,
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), method: init?.method, credentials: init?.credentials, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (String(url).endsWith("/credentials")) {
        return new Response(JSON.stringify({ status: "ok", accessKeyConfigured: true, key: "12345678" }), { status: 200 });
      }
      if (String(url).endsWith("/revoke")) {
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }
      if (String(url).endsWith("/testZrok")) {
        return new Response(JSON.stringify({ message: "远程会话管理仅可在 Elves 本机客户端使用" }), { status: 403 });
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    },
  });

  const creds = await localAdapter.getCredentials();
  assert.equal(creds.status, "ok");
  assert.equal(creds.accessKeyConfigured, true);
  assert.equal(requests[0].url, "/api/desktop/remote-access/credentials");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].credentials, "same-origin");

  // 单设备撤销：逐台调用 /api/desktop/remote-access/revoke（基线无批量撤销其他全部设备）
  assert.equal("revokeAllOtherDevices" in localAdapter, false, "适配器不得保留超范围批量撤销接口");
  const revokeOutcome = await localAdapter.revokeDevice("dev-phone");
  assert.equal(revokeOutcome.status, "ok");
  assert.deepEqual(requests[1], {
    url: "/api/desktop/remote-access/revoke",
    method: "POST",
    credentials: "same-origin",
    body: { deviceId: "dev-phone" },
  });

  // 403 响应转换为 RemoteAccessPermissionError
  await assert.rejects(
    () => localAdapter.testZrok(),
    error => isRemoteAccessPermissionError(error) && error.code === 403,
  );

  // createRemoteAccessApiAdapterFromCommand：单台设备撤销支持错误返回透传
  const cmdAdapter = createRemoteAccessApiAdapterFromCommand(
    async (_action, payload) => {
      if (payload?.deviceId === "dev-fail") return { status: "failed", message: "设备不存在" };
      return { status: "ok" };
    },
    { isDesktopClient: () => true },
  );
  assert.equal((await cmdAdapter.revokeDevice("dev-ok")).status, "ok");
  const failRes = await cmdAdapter.revokeDevice("dev-fail");
  assert.equal(failRes.status, "failed");
  assert.equal(failRes.message, "设备不存在");
});

test("状态徽章映射、轮询频率判定与格式化辅助函数", () => {
  assert.equal(getZrokBadgeMeta({ state: "ready" }, true).variant, "success");
  assert.equal(getZrokBadgeMeta({ state: "ready" }, false).variant, "warning");
  assert.equal(getZrokBadgeMeta({ state: "error", error: "timeout" }, true).variant, "danger");
  assert.equal(getFrpBadgeMeta("ready").variant, "success");
  assert.equal(getFrpBadgeMeta("downloading").variant, "warning");
  assert.equal(getFrpBadgeMeta("error").variant, "danger");
  assert.equal(getNgrokBadgeMeta({ state: "ready" }, true, true).variant, "success");
  assert.equal(getNgrokBadgeMeta({ state: "ready" }, false, true).label, "已停用");
  assert.equal(getNgrokBadgeMeta({ state: "stopped", configured: false }, true, false).label, "待网页启用");

  assert.equal(isRemoteAccessPollingFast(true, null), true);
  assert.equal(isRemoteAccessPollingFast(false, { status: "ok", primary: { switching: true } }), true);
  assert.equal(isRemoteAccessPollingFast(false, { status: "ok", primary: { frp: { state: "downloading" } } }), true);
  assert.equal(isRemoteAccessPollingFast(false, { status: "ok", zrok: { state: "connecting" } }), true);
  assert.equal(isRemoteAccessPollingFast(false, { status: "ok", zrok: { state: "ready" }, primary: { frp: { state: "ready" } } }), false);

  assert.equal(formatByteSizeMb(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatRemoteDateTime(null), "—");
  assert.equal(formatRemoteTimeOnly(0), "—");
  const sampleMs = new Date(2026, 11, 15, 9, 5, 7, 0).getTime();
  assert.equal(formatRemoteDateTime(sampleMs), "2026-12-15 09:05:07");
  assert.equal(formatRemoteTimeOnly(sampleMs), "09:05:07");
});

test("源码结构核验：RemoteAccessPage 接入 @elves/ui 全部核心原语且严守本机边界", () => {
  const pageDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access");
  const pageSource = readFileSync(path.join(pageDir, "RemoteAccessPage.tsx"), "utf8");
  const coreSource = readFileSync(path.join(pageDir, "CoreConfigCard.tsx"), "utf8");
  const primarySource = readFileSync(path.join(pageDir, "PrimaryTunnelCard.tsx"), "utf8");
  const skeletonSource = readFileSync(path.join(pageDir, "RemoteAccessSkeleton.tsx"), "utf8");
  const stylesSource = readFileSync(path.join(pageDir, "remoteAccessStyles.ts"), "utf8");
  const ngrokSource = readFileSync(path.join(pageDir, "NgrokSecondaryCard.tsx"), "utf8");
  const devicesSource = readFileSync(path.join(pageDir, "AuthorizedDevicesCard.tsx"), "utf8");
  const indexSource = readFileSync(path.join(pageDir, "index.ts"), "utf8");

  assert.match(pageSource, /max-w-\[1000px\]/, "页面主内容区须为 1000px 居中容器");
  assert.match(pageSource, /<StateBlock[\s\S]*kind="permission"/, '非本机端须展示 StateBlock(kind="permission")');
  assert.match(pageSource, /<RevalidatingContainer/, "刷新期须通过 RevalidatingContainer 保留内容并显示顶部扫描线");
  assert.match(pageSource, /<ConfirmDialog/, "危险/敏感操作须经 ConfirmDialog 二次确认");
  assert.match(coreSource, /远程会话网页/, "分区 1 标题须与基线一致为「远程会话网页」");
  assert.doesNotMatch(coreSource, /settings\.enabled\s*\?\s*"已启用"/, "远程会话网页总开关旁不得显示「已启用/已停用」文字");
  assert.doesNotMatch(coreSource, /expiryEnabled\s*\?\s*"已开启"/, "设备授权有效期开关旁不得显示「已开启/已关闭」文字");
  assert.match(coreSource, /type="number"/, "设备有效期开启态须对齐基线使用纯数字输入框（无重复“小时”后缀）");
  assert.match(coreSource, /长期有效/, "设备有效期关闭态输入框与说明须对齐基线「长期有效」");
  assert.equal(coreSource.includes("只读模式"), false, "超范围清理：远程会话页不得渲染线上没有的只读模式开关");
  assert.equal(coreSource.includes("允许远程审批"), false, "超范围清理：远程会话页不得渲染线上没有的允许远程审批开关");
  assert.match(primarySource, /公网入口/, "分区 2 标题须与基线一致为「公网入口」");
  assert.match(primarySource, /PrimaryProviderTabs/, "公网主链路须对齐基线使用下划线 Tab + / 分隔符（PrimaryProviderTabs）切换 frp / zrok");
  assert.match(primarySource, /⚡️推荐/, "frp 标签徽章须对齐基线为「⚡️推荐」");
  assert.match(primarySource, /测试访问/, "zrok 测试按钮文案须对齐基线为「测试访问」");
  const frpIdx = primarySource.indexOf('value: "frp"');
  const zrokIdx = primarySource.indexOf('value: "zrok"');
  assert.ok(frpIdx > 0 && zrokIdx > frpIdx, "公网主链路 Segmented 顺序必须为 frp 在前、zrok 在后");
  assert.match(ngrokSource, /aria-label="启用 ngrok 第二线路"/, "ngrok 区块须提供启用开关");
  assert.doesNotMatch(ngrokSource, /ngrokEnabled\s*\?\s*"已启用"/, "ngrok 第二线路开关旁不得显示「已启用/已停用」文字");
  assert.equal(ngrokSource.includes("publicUrl"), false, "后端不存在 ngrok.publicUrl，前端不得展示虚假第二线路入口");
  assert.match(pageSource, /secondarySlot=\{\s*<NgrokSecondaryCard/, "RemoteAccessPage 须把 NgrokSecondaryCard 通过 secondarySlot 传入分区 2");
  assert.match(primarySource, /editingPrimary === "zrok" \? secondarySlot : null/, "ngrok 第二线路须在分区 2 选中 zrok 时作为内嵌槽位渲染");
  assert.equal(pageSource.includes("loadedFrpTokenRef.current"), false, "render 期不得读取 loadedFrpTokenRef.current");
  assert.equal(pageSource.includes("loadedNgrokTokenRef.current"), false, "render 期不得读取 loadedNgrokTokenRef.current");
  assert.equal(pageSource.includes("currentDeviceId"), false, "超范围清理：RemoteAccessPage 不得保留 currentDeviceId 属性");
  assert.match(pageSource, /onRequestGenerateKey=\{\(\) => void actions\.executeGenerateKey\(\)\}/, "生成随机访问密钥应直接填入待保存框，无需先弹确认弹窗");

  const modelSource = readFileSync(path.join(pageDir, "remoteAccessModel.ts"), "utf8");
  const stateSource = readFileSync(path.join(pageDir, "useRemoteAccessState.ts"), "utf8");
  const actionsSource = readFileSync(path.join(pageDir, "useRemoteAccessActions.ts"), "utf8");
  assert.match(modelSource, /assets\/harness\/format\.js/, "时间格式化必须复用 assets/harness/format.js 真源");
  assert.match(stateSource, /requestSeqRef/, "须用单调 requestSeqRef 防旧轮询快照覆盖最新写回");
  assert.match(stateSource, /pendingRefreshRef/, "须用 pendingRefreshRef 确保写后刷新绝不静默丢弃");
  assert.match(
    stateSource,
    /if\s*\(refreshingRef\.current\)\s*\{[\s\S]*?requestSeqRef\.current\s*\+=\s*1;[\s\S]*?pendingRefreshRef\.current\s*=/,
    "R2-A P2-1：排队 pendingRefreshRef 时必须同步递增 requestSeqRef 作废在途旧轮询",
  );
  assert.match(stateSource, /useState<string \| undefined>\(undefined\)/, "loadedFrpToken 须为 React state");
  assert.match(stateSource, /useState<string \| null>\(null\)/, "loadedNgrokToken 须为 React state");
  assert.match(actionsSource, /refs\.frpTokenDirtyRef\.current\s*=\s*false;/, "R2-A P2-2：保存 FRP 成功后必须清除 frpTokenDirtyRef 为 false");
  assert.doesNotMatch(
    actionsSource,
    /saveFrp\([\s\S]{0,300}frpTokenDirtyRef\.current\s*=\s*true/,
    "保存 FRP 成功后严禁将 frpTokenDirtyRef 设为 true 锁死后续同步",
  );
  assert.match(actionsSource, /FRP 主链路配置已保存/);
  assert.match(actionsSource, /FRP 候选配置已保存/);

  assert.match(devicesSource, /访问密钥与设备授权/, "分区 3 标题须合并访问密钥与设备授权");
  assert.match(devicesSource, /设置访问密钥/, "分区 3 须包含访问密钥区块");
  assert.match(devicesSource, /const trimmedKey = keyValue\.trim\(\)/, "访问密钥实时校验须对 keyValue.trim() 统一校验");
  assert.match(devicesSource, /aria-label="生成随机访问密钥"/, "密钥生成按钮无障碍标签须对齐基线");
  assert.match(devicesSource, /尚无已授权设备。/, "空设备列表文案须对齐基线");
  assert.equal(devicesSource.includes("撤销全部其他设备"), false, "超范围清理：设备列表不得包含线上没有的批量撤销操作");
  assert.match(indexSource, /export \{ RemoteAccessPage/, "index.ts 须统一导出 RemoteAccessPage");

  // Wave 1A P0/P1 修复守卫：FRP 独立草稿聚焦保护、expiryText 回滚、错误隔离与不确定下载动画（对齐 14-skeleton-scheduled-redesign）
  assert.match(primarySource, /originFocused/, "FRP 固定公网地址输入框必须具备聚焦态保护以允许全选清空重输");
  assert.match(primarySource, /elves-download-indeterminate/, "未知 totalBytes 的下载进度条须启用平滑不确定动画");
  assert.match(actionsSource, /previousExpiryText/, "保存设置失败回滚时须同步恢复 expiryText");
  assert.match(coreSource, /activeAction === "saveService"/, "保存远程会话设置须按独立 activeAction 隔离按钮锁宽 Loading");
  assert.match(stateSource, /function isAbortError\(/, "AbortError 判定须宽泛兼容非 DOMException 实例");
  assert.match(pageSource, /data-testid="remote-access-error-banner"/, "已有状态快照但刷新返回错误时须展示明确错误横幅");

  // FRP 第一行网格列宽守卫：两个端口输入框默认 100px，前两列最小宽同步降至 160px 并由真实表单与骨架屏共用
  assert.match(
    stylesSource,
    /REMOTE_FRP_PRIMARY_ROW_CLASS\s*=\s*"grid grid-cols-\[minmax\(160px,1fr\)_minmax\(160px,1fr\)_100px_100px\] gap-x-3 gap-y-3\.5 max-\[900px\]:grid-cols-2"/,
    "FRP 第一行 4 列网格须定义 100px 双端口列宽并同步收紧前两列最小宽度至 160px",
  );
  assert.match(primarySource, /REMOTE_FRP_PRIMARY_ROW_CLASS/, "PrimaryTunnelCard 须复用 REMOTE_FRP_PRIMARY_ROW_CLASS");
  assert.match(skeletonSource, /REMOTE_FRP_PRIMARY_ROW_CLASS/, "RemoteAccessSkeleton 须复用 REMOTE_FRP_PRIMARY_ROW_CLASS 避免加载前后列宽跳动");

  // UIP-0053 / UIP-0055 / UIP-0056 / UIP-0057 / UIP-0058 基线回归守卫
  assert.match(primarySource, /<strong>frp程序会被误杀需要自行加白<\/strong>/, "UIP-0053：frp 说明语 strong 须不带 text-fg 以继承 --muted");
  assert.match(primarySource, /<strong>ngrok 第二线路<\/strong>/, "UIP-0053：zrok 说明语 strong 须不带 text-fg 以继承 --muted");
  assert.match(primarySource, /text-\[length:var\(--control-font-size-md,13px\)\] leading-\[normal\]/, "UIP-0055：主链路标签按钮行高须恢复 normal");
  assert.doesNotMatch(primarySource, /transition-\[color,border-color\]/, "UIP-0056：主链路标签按钮不得用 Tailwind transition-* 覆盖基线 ease 过渡");

  const inputSource = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Input.tsx"), "utf8");
  assert.match(inputSource, /border-line py-0/, "UIP-0057：公共 Input 须显式声明 py-0 消除 UA 默认上下 1px 内边距");
  assert.match(
    inputSource,
    /md:\s*"h-9 min-h-9 text-\[length:var\(--control-font-size-md,13px\)\] leading-\[1\.4\]"/,
    "UIP-0058：leading-[1.4] 须位于 text-[length:...] 之后防止被 tailwind-merge 剥离",
  );
  assert.doesNotMatch(
    inputSource.slice(0, inputSource.indexOf("SearchInputProps")),
    /transition-\[background-color,border-color,opacity\]/,
    "UIP-0057/0058：Input 须沿用 motion-overlays.css @layer base 的 0.15s ease 过渡",
  );
});
