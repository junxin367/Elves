import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";
import {
  collectStaticStrings,
  findAstNodes,
  findCalls,
  findJsxOpenings,
  getExportedNames,
  getImportSources,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp,
  getPropertyKeyName,
  getStaticStringValue,
  parseTsxFile,
  stripModuleSyntaxWithAst,
  unwrapTsExpr,
} from "./harness-ast.mjs";
import { createMinimalReactHookRunner, createWorkspaceSsrLoader, evaluateVirtualModuleCode } from "./fixtures/logic-parity-test-helpers.mjs";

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

function saveGlobalProps(...keys) {
  const saved = keys.map(key => ({
    key,
    hadOwn: Object.prototype.hasOwnProperty.call(globalThis, key),
    desc: Object.getOwnPropertyDescriptor(globalThis, key),
  }));
  return () => {
    for (const { key, hadOwn, desc } of saved) {
      if (!hadOwn) delete globalThis[key];
      else if (desc) Object.defineProperty(globalThis, key, desc);
    }
  };
}

const sharedRemoteAccessSsrLoader = createWorkspaceSsrLoader(REPO_ROOT);
let sharedRemoteAccessSsrPromise = null;
async function getSharedRemoteAccessSsrServer() {
  if (!sharedRemoteAccessSsrPromise) {
    sharedRemoteAccessSsrPromise = sharedRemoteAccessSsrLoader.getSsr();
  }
  return sharedRemoteAccessSsrPromise;
}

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
  // 按 6072e9be6 恢复（LP-0662）：默认设置保留 readOnly/allowApprovals 后端透传字段（UI 仍不渲染对应开关，见下方 CoreConfigCard 核验）
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.readOnly, false, "默认设置须保留 readOnly: false 后端透传字段");
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.allowApprovals, true, "默认设置须保留 allowApprovals: true 后端透传字段");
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

test("源码结构核验：RemoteAccessPage 接入 @elves/ui 全部核心原语且严守本机边界", async () => {
  const pageDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access");
  const pageAst = parseTsxFile(path.join(pageDir, "RemoteAccessPage.tsx"));
  const coreAst = parseTsxFile(path.join(pageDir, "CoreConfigCard.tsx"));
  const primaryAst = parseTsxFile(path.join(pageDir, "PrimaryTunnelCard.tsx"));
  const skeletonAst = parseTsxFile(path.join(pageDir, "RemoteAccessSkeleton.tsx"));
  const stylesAst = parseTsxFile(path.join(pageDir, "remoteAccessStyles.ts"));
  const ngrokAst = parseTsxFile(path.join(pageDir, "NgrokSecondaryCard.tsx"));
  const devicesAst = parseTsxFile(path.join(pageDir, "AuthorizedDevicesCard.tsx"));
  const indexAst = parseTsxFile(path.join(pageDir, "index.ts"));
  const modelAst = parseTsxFile(path.join(pageDir, "remoteAccessModel.ts"));
  const stateAst = parseTsxFile(path.join(pageDir, "useRemoteAccessState.ts"));
  const actionsAst = parseTsxFile(path.join(pageDir, "useRemoteAccessActions.ts"));
  const inputAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Input.tsx"));

  // 1) 通过真实 SSR 渲染核验非本机权限边界、核心分区标题、无多余开关文字、纯数字有效期输入与空设备文案
  {
    const [server, React, { renderToStaticMarkup }] = await Promise.all([getSharedRemoteAccessSsrServer(), import("react"), import("react-dom/server")]);
    const [pageMod, coreMod, primaryMod, ngrokMod, devicesMod, uiMod] = await Promise.all([
      server.ssrLoadModule("/src/pages/remote-access/RemoteAccessPage.tsx"),
      server.ssrLoadModule("/src/pages/remote-access/CoreConfigCard.tsx"),
      server.ssrLoadModule("/src/pages/remote-access/PrimaryTunnelCard.tsx"),
      server.ssrLoadModule("/src/pages/remote-access/NgrokSecondaryCard.tsx"),
      server.ssrLoadModule("/src/pages/remote-access/AuthorizedDevicesCard.tsx"),
      server.ssrLoadModule("@elves/ui"),
    ]);

    const deniedHtml = renderToStaticMarkup(React.createElement(pageMod.RemoteAccessPage, { isDesktopClient: false, disablePolling: true }));
    assert.match(deniedHtml, /仅限 Elves 本机工作区使用/, '非本机端须展示 StateBlock(kind="permission")');
    assert.match(deniedHtml, /max-w-\[1000px\]/, "页面主内容区须为 1000px 居中容器");

    const assertNoCoreSwitchLabels = (html, stateLabel) => {
      assert.equal(html.includes("已启用"), false, `${stateLabel}：远程会话网页总开关旁不得显示「已启用/已停用」文字`);
      assert.equal(html.includes("已停用"), false, `${stateLabel}：远程会话网页总开关旁不得显示「已启用/已停用」文字`);
      assert.equal(html.includes("已开启"), false, `${stateLabel}：设备授权有效期开关旁不得显示「已开启/已关闭」文字`);
      assert.equal(html.includes("已关闭"), false, `${stateLabel}：设备授权有效期开关旁不得显示「已开启/已关闭」文字`);
    };
    const makeCoreCardProps = (settingsOverrides, expiryText = "") => ({
      settings: makeSettings(settingsOverrides),
      portText: "45222",
      expiryText,
      fieldErrors: {},
      serviceError: null,
      busy: false,
      activeAction: "",
      onToggleWebService: () => {},
      onSaveServiceSettings: () => {},
      onBindHostChange: () => {},
      onPortTextChange: () => {},
      onExpiryEnabledChange: () => {},
      onExpiryTextChange: () => {},
    });

    const coreDisabledHtml = renderToStaticMarkup(
      React.createElement(coreMod.CoreConfigCard, makeCoreCardProps({ enabled: false, deviceSessionHours: 0 }, "")),
    );
    assertNoCoreSwitchLabels(coreDisabledHtml, "CoreConfigCard(enabled=false,deviceSessionHours=0)");

    const coreOffHtml = renderToStaticMarkup(React.createElement(coreMod.CoreConfigCard, makeCoreCardProps({ enabled: true, deviceSessionHours: 0 }, "")));
    assert.match(coreOffHtml, /远程会话网页/, "分区 1 标题须与基线一致为「远程会话网页」");
    assert.match(coreOffHtml, /长期有效/, "设备有效期关闭态输入框与说明须对齐基线「长期有效」");
    assertNoCoreSwitchLabels(coreOffHtml, "CoreConfigCard(enabled=true,deviceSessionHours=0)");
    assert.equal(coreOffHtml.includes("只读模式"), false, "超范围清理：远程会话页不得渲染线上没有的只读模式开关");
    assert.equal(coreOffHtml.includes("允许远程审批"), false, "超范围清理：远程会话页不得渲染线上没有的允许远程审批开关");

    const coreOnHtml = renderToStaticMarkup(React.createElement(coreMod.CoreConfigCard, makeCoreCardProps({ enabled: true, deviceSessionHours: 24 }, "24")));
    assertNoCoreSwitchLabels(coreOnHtml, "CoreConfigCard(enabled=true,deviceSessionHours=24)");
    assert.match(coreOnHtml, /id="remote-expiry"[^>]*type="number"/, "设备有效期开启态须对齐基线使用纯数字输入框");

    const makePrimaryProps = editingPrimary => ({
      settings: makeSettings({ enabled: true }),
      serviceConnected: true,
      serviceRunning: true,
      statusOk: true,
      zrok: { state: "ready", installed: true, bound: true, fixedName: "elves-demo" },
      primary: { provider: "frp", frp: { state: "ready", config: DEFAULT_FRP_CONFIG } },
      editingPrimary,
      onEditingPrimaryChange: () => {},
      busy: false,
      activeAction: "",
      primaryOperation: null,
      primaryFeedback: null,
      openingDirectory: false,
      frpConfig: DEFAULT_FRP_CONFIG,
      customPublicOrigin: false,
      frpToken: "tok",
      loadedFrpToken: "tok",
      frpTokenVisible: false,
      onFrpConfigChange: () => {},
      onFrpTokenChange: () => {},
      onFrpTokenVisibleChange: () => {},
      zrokValue: "",
      fixedNameValue: "elves-demo",
      onZrokValueChange: () => {},
      onFixedNameChange: () => {},
      onZrokAction: () => {},
      onTestZrokUrl: () => {},
      onExecutePrimary: () => {},
      onOpenFrpDirectory: () => {},
      onCopyText: () => {},
      secondarySlot: React.createElement("div", { "data-testid": "ngrok-slot-probe" }, "ngrok-slot"),
    });
    const frpHtml = renderToStaticMarkup(React.createElement(primaryMod.PrimaryTunnelCard, makePrimaryProps("frp")));
    const zrokHtml = renderToStaticMarkup(React.createElement(primaryMod.PrimaryTunnelCard, makePrimaryProps("zrok")));
    assert.match(frpHtml, /公网入口/, "分区 2 标题须与基线一致为「公网入口」");
    assert.match(frpHtml, /⚡️推荐/, "frp 标签徽章须对齐基线为「⚡️推荐」");
    assert.match(frpHtml, /<strong>frp程序会被误杀需要自行加白<\/strong>/, "UIP-0053：frp 说明语 strong 须不带 text-fg 以继承 --muted");
    assert.equal(frpHtml.includes("ngrok-slot-probe"), false, "frp 标签下不得渲染 ngrok 第二线路槽位");
    assert.match(zrokHtml, /测试访问/, "zrok 测试按钮文案须对齐基线为「测试访问」");
    assert.match(zrokHtml, /<strong>ngrok 第二线路<\/strong>/, "UIP-0053：zrok 说明语 strong 须不带 text-fg 以继承 --muted");
    assert.match(zrokHtml, /data-testid="ngrok-slot-probe"/, "ngrok 第二线路须在分区 2 选中 zrok 时作为内嵌槽位渲染");

    const makeNgrokProps = ngrokEnabled => ({
      webEnabled: true,
      ngrokEnabled,
      ngrokStatus: { configured: true, state: "ready" },
      ngrokToken: "",
      ngrokTokenConfigured: true,
      loadedNgrokToken: "tok",
      ngrokTokenVisible: false,
      busy: false,
      activeAction: "",
      onToggleNgrok: () => {},
      onNgrokTokenChange: () => {},
      onNgrokTokenVisibleChange: () => {},
      onSaveNgrokToken: () => {},
      onCopyText: () => {},
    });
    const ngrokOnHtml = renderToStaticMarkup(React.createElement(ngrokMod.NgrokSecondaryCard, makeNgrokProps(true)));
    assert.match(ngrokOnHtml, /aria-label="启用 ngrok 第二线路"/, "ngrok 区块须提供启用开关");
    assert.equal(ngrokOnHtml.includes("已启用"), false, "ngrokEnabled=true：ngrok 第二线路开关旁不得显示「已启用/已停用」文字");
    assert.equal(ngrokOnHtml.includes("已停用"), false, "ngrokEnabled=true：ngrok 第二线路开关旁不得显示「已启用/已停用」文字");

    const ngrokOffHtml = renderToStaticMarkup(React.createElement(ngrokMod.NgrokSecondaryCard, makeNgrokProps(false)));
    assert.match(ngrokOffHtml, /aria-label="启用 ngrok 第二线路"/, "ngrok 关闭态仍须保留启用开关");
    assert.equal(ngrokOffHtml.includes("已启用"), false, "ngrokEnabled=false：ngrok 第二线路开关旁不得显示「已启用/已停用」文字");
    assert.equal(ngrokOffHtml.includes("已停用"), false, "ngrokEnabled=false：ngrok 第二线路开关旁不得显示「已启用/已停用」文字");

    const devicesHtml = renderToStaticMarkup(
      React.createElement(devicesMod.AuthorizedDevicesCard, {
        credentials: { status: "ok", accessKeyConfigured: true, key: "12345678" },
        loginLocked: false,
        keyValue: "12345678",
        keyDirty: false,
        keyVisible: false,
        devices: [],
        busy: false,
        activeAction: "",
        onKeyValueChange: () => {},
        onKeyVisibleChange: () => {},
        onCopyKey: () => {},
        onRequestGenerateKey: () => {},
        onRequestSaveKey: () => {},
        onRequestRevokeDevice: () => {},
      }),
    );
    assert.match(devicesHtml, /访问密钥与设备授权/, "分区 3 标题须合并访问密钥与设备授权");
    assert.match(devicesHtml, /设置访问密钥/, "分区 3 须包含访问密钥区块");
    assert.match(devicesHtml, /aria-label="生成随机访问密钥"/, "密钥生成按钮无障碍标签须对齐基线");
    assert.match(devicesHtml, /尚无已授权设备。/, "空设备列表文案须对齐基线");
    assert.equal(devicesHtml.includes("撤销全部其他设备"), false, "超范围清理：设备列表不得包含线上没有的批量撤销操作");

    const inputHtml = renderToStaticMarkup(React.createElement(uiMod.Input, { type: "text" }));
    assert.match(inputHtml, /\bborder-line\b/, "UIP-0057：公共 Input 须渲染 border-line");
    assert.match(inputHtml, /\bpy-0\b/, "UIP-0057：公共 Input 须渲染 py-0 消除 UA 默认上下 1px 内边距");
    assert.match(inputHtml, /\bleading-\[1\.4\]/, "UIP-0058：公共 Input md 档位须保留未被 tailwind-merge 剥离的 leading-[1.4]");
  }

  // 2) AST 结构与本机边界核验（替代跨行/空白敏感正则）
  const pageStateBlocks = findJsxOpenings(pageAst.program, "StateBlock");
  assert.ok(
    pageStateBlocks.some(el => getJsxStaticAttrText(el, "kind") === "permission"),
    '非本机端须展示 StateBlock(kind="permission")',
  );
  assert.ok(findJsxOpenings(pageAst.program, "RevalidatingContainer").length >= 1, "刷新期须通过 RevalidatingContainer 保留内容并显示顶部扫描线");
  assert.ok(findJsxOpenings(pageAst.program, "ConfirmDialog").length >= 1, "危险/敏感操作须经 ConfirmDialog 二次确认");
  assert.ok(
    findJsxOpenings(pageAst.program, "div").some(el => getJsxStaticAttrText(el, "data-testid") === "remote-access-error-banner"),
    "已有状态快照但刷新返回错误时须展示明确错误横幅",
  );
  const pagePrimaryTag = findJsxOpenings(pageAst.program, "PrimaryTunnelCard")[0];
  const secondarySlotAttr = getJsxAttr(pagePrimaryTag, "secondarySlot");
  assert.ok(
    secondarySlotAttr?.value?.type === "JSXExpressionContainer" && findJsxOpenings(secondarySlotAttr.value.expression, "NgrokSecondaryCard").length === 1,
    "RemoteAccessPage 须把 NgrokSecondaryCard 通过 secondarySlot 传入分区 2",
  );
  const pageDevicesTag = findJsxOpenings(pageAst.program, "AuthorizedDevicesCard")[0];
  const onGenAttr = getJsxAttr(pageDevicesTag, "onRequestGenerateKey");
  assert.ok(
    onGenAttr?.value?.type === "JSXExpressionContainer" && findCalls(onGenAttr.value.expression, p => p === "actions.executeGenerateKey").length === 1,
    "生成随机访问密钥应直接填入待保存框，无需先弹确认弹窗",
  );
  assert.equal(
    findAstNodes(pageAst.program, n => n.type === "MemberExpression" && ["loadedFrpTokenRef.current", "loadedNgrokTokenRef.current"].includes(getMemberPath(n)))
      .length,
    0,
    "render 期不得读取 loadedFrpTokenRef.current / loadedNgrokTokenRef.current",
  );
  assert.equal(
    findAstNodes(pageAst.program, n => n.type === "Identifier" && n.name === "currentDeviceId").length,
    0,
    "超范围清理：RemoteAccessPage 不得保留 currentDeviceId 属性",
  );

  // CoreConfigCard：保存按钮仅按独立 activeAction === "saveService" 显示 Loading
  const saveServiceBtn = findJsxOpenings(coreAst.program, "Button").find(el => getJsxStaticAttrText(el, "aria-label") === "保存并应用远程会话设置");
  const saveLoadingExpr = unwrapTsExpr(getJsxAttr(saveServiceBtn, "loading")?.value?.expression);
  assert.ok(
    saveLoadingExpr?.type === "BinaryExpression" &&
      saveLoadingExpr.operator === "===" &&
      getMemberPath(saveLoadingExpr.left) === "activeAction" &&
      getStaticStringValue(saveLoadingExpr.right) === "saveService",
    "保存远程会话设置须按独立 activeAction 隔离按钮锁宽 Loading",
  );

  // PrimaryTunnelCard：主链路 Tab 顺序、样式与聚焦态保护
  const tabsDecl = findAstNodes(
    primaryAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "PRIMARY_PROVIDER_TABS",
  )[0];
  const tabsArray = unwrapTsExpr(tabsDecl?.init);
  assert.deepEqual(
    tabsArray?.elements?.map(el => getStaticStringValue(getObjProp(el, "value")?.value)),
    ["frp", "zrok"],
    "公网主链路 Tab 顺序必须为 frp 在前、zrok 在后",
  );
  assert.ok(findJsxOpenings(primaryAst.program, "PrimaryProviderTabs").length >= 1, "公网主链路须使用 PrimaryProviderTabs");
  const tabButton = findJsxOpenings(primaryAst.program, "button").find(el => getJsxStaticAttrText(el, "role") === "tab");
  const tabButtonClasses = getJsxClassTokens(tabButton);
  assert.ok(tabButtonClasses.has("text-[length:var(--control-font-size-md,13px)]"), "UIP-0055：主链路标签按钮须使用 control-font-size-md");
  assert.ok(tabButtonClasses.has("leading-[normal]"), "UIP-0055：主链路标签按钮行高须恢复 normal");
  assert.equal(tabButtonClasses.has("transition-[color,border-color]"), false, "UIP-0056：主链路标签按钮不得覆盖基线 ease 过渡");
  const strongTags = findJsxOpenings(primaryAst.program, "strong");
  assert.ok(strongTags.length >= 2 && strongTags.every(el => !getJsxClassTokens(el).has("text-fg")), "UIP-0053：说明语 strong 不得带 text-fg");
  assert.ok(
    findAstNodes(primaryAst.program, n => n.type === "Identifier" && n.name === "originFocused").length >= 1,
    "FRP 固定公网地址输入框必须具备聚焦态保护以允许全选清空重输",
  );
  assert.ok(
    findAstNodes(primaryAst.program, n => n.type === "Literal" && typeof n.value === "string" && n.value.includes("elves-download-indeterminate")).length >= 1,
    "未知 totalBytes 的下载进度条须启用平滑不确定动画",
  );
  assert.ok(
    findAstNodes(primaryAst.program, n => n.type === "ConditionalExpression" && getMemberPath(n.consequent) === "secondarySlot" && n.alternate?.value === null)
      .length === 1,
    "ngrok 第二线路须在分区 2 选中 zrok 时作为内嵌槽位渲染",
  );

  // NgrokSecondaryCard 不得读取或引用 publicUrl
  assert.equal(
    findAstNodes(ngrokAst.program, n => (n.type === "Identifier" && n.name === "publicUrl") || (n.type === "Literal" && n.value === "publicUrl")).length,
    0,
    "后端不存在 ngrok.publicUrl，前端不得展示虚假第二线路入口",
  );

  // AuthorizedDevicesCard 对 keyValue.trim() 统一校验
  const trimmedKeyDecl = findAstNodes(devicesAst.program, n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "trimmedKey")[0];
  assert.ok(
    trimmedKeyDecl?.init?.type === "CallExpression" && getMemberPath(trimmedKeyDecl.init.callee) === "keyValue.trim",
    "访问密钥实时校验须对 keyValue.trim() 统一校验",
  );
  assert.ok(getExportedNames(indexAst.program).has("RemoteAccessPage"), "index.ts 须统一导出 RemoteAccessPage");

  // FRP 第一行 4 列网格样式常量由真实表单与骨架屏共用
  const rowConstDecl = findAstNodes(
    stylesAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "REMOTE_FRP_PRIMARY_ROW_CLASS",
  )[0];
  assert.equal(
    getStaticStringValue(rowConstDecl?.init),
    "grid grid-cols-[minmax(160px,1fr)_minmax(160px,1fr)_100px_100px] gap-x-3 gap-y-3.5 max-[900px]:grid-cols-2",
    "FRP 第一行 4 列网格须定义 100px 双端口列宽并同步收紧前两列最小宽度至 160px",
  );
  assert.ok(findAstNodes(primaryAst.program, n => n.type === "Identifier" && n.name === "REMOTE_FRP_PRIMARY_ROW_CLASS").length >= 1);
  assert.ok(findAstNodes(skeletonAst.program, n => n.type === "Identifier" && n.name === "REMOTE_FRP_PRIMARY_ROW_CLASS").length >= 1);

  // model / state / actions AST 守卫
  assert.ok(
    getImportSources(modelAst.program).some(src => src.endsWith("assets/harness/format.js")),
    "时间格式化必须复用 assets/harness/format.js 真源",
  );
  assert.ok(findAstNodes(stateAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "isAbortError").length === 1);
  const refreshingIf = findAstNodes(stateAst.program, n => n.type === "IfStatement" && getMemberPath(n.test) === "refreshingRef.current")[0];
  assert.ok(refreshingIf, "useRemoteAccessState 须用 refreshingRef.current 门控并发刷新");
  assert.ok(
    findAstNodes(
      refreshingIf.consequent,
      n =>
        (n.type === "AssignmentExpression" && getMemberPath(n.left) === "requestSeqRef.current") ||
        (n.type === "UpdateExpression" && getMemberPath(n.argument) === "requestSeqRef.current"),
    ).length >= 1,
    "R2-A P2-1：排队 pendingRefreshRef 时必须同步递增 requestSeqRef 作废在途旧轮询",
  );
  assert.ok(
    findAstNodes(refreshingIf.consequent, n => n.type === "AssignmentExpression" && getMemberPath(n.left) === "pendingRefreshRef.current").length >= 1,
    "须用 pendingRefreshRef 确保写后刷新绝不静默丢弃",
  );
  for (const stateName of ["loadedFrpToken", "loadedNgrokToken"]) {
    const decl = findAstNodes(
      stateAst.program,
      n => n.type === "VariableDeclarator" && n.id?.type === "ArrayPattern" && n.id.elements?.[0]?.type === "Identifier" && n.id.elements[0].name === stateName,
    )[0];
    assert.ok(decl?.init?.type === "CallExpression" && getMemberPath(decl.init.callee) === "useState", `${stateName} 须为 React state`);
  }

  const execPrimaryFn = findAstNodes(actionsAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "performExecutePrimaryAction")[0];
  assert.ok(execPrimaryFn, "useRemoteAccessActions 须定义 performExecutePrimaryAction");
  const dirtyAssignments = findAstNodes(execPrimaryFn, n => n.type === "AssignmentExpression" && getMemberPath(n.left) === "refs.frpTokenDirtyRef.current");
  assert.ok(
    dirtyAssignments.some(n => n.right?.type === "Literal" && n.right.value === false),
    "R2-A P2-2：保存 FRP 成功后必须清除 frpTokenDirtyRef 为 false",
  );
  assert.equal(
    dirtyAssignments.some(n => n.right?.type === "Literal" && n.right.value === true),
    false,
    "保存 FRP 成功后严禁将 frpTokenDirtyRef 设为 true",
  );
  const actionStrings = findAstNodes(execPrimaryFn, n => n.type === "Literal" && typeof n.value === "string").map(n => n.value);
  assert.ok(actionStrings.some(s => s.includes("FRP 主链路配置已保存")));
  assert.ok(actionStrings.some(s => s.includes("FRP 候选配置已保存")));
  assert.ok(
    findAstNodes(actionsAst.program, n => n.type === "Identifier" && n.name === "previousExpiryText").length >= 2,
    "保存设置失败回滚时须同步恢复 previousExpiryText",
  );

  // Input.tsx UIP-0057 / UIP-0058 AST 顺序守卫
  const inputVariantsCall = findCalls(inputAst.program, "cva")[0];
  assert.ok(inputVariantsCall, "Input.tsx 须通过 cva 定义 inputVariants");
  const baseClassText = collectStaticStrings(inputVariantsCall.arguments[0]).join(" ");
  assert.match(baseClassText, /\bborder-line\b/);
  assert.match(baseClassText, /\bpy-0\b/);
  assert.equal(baseClassText.includes("transition-[background-color,border-color,opacity]"), false);
  const mdProp = getObjProp(getObjProp(getObjProp(inputVariantsCall.arguments[1], "variants")?.value, "size")?.value, "md");
  const mdText = getStaticStringValue(mdProp?.value) ?? "";
  assert.ok(
    mdText.includes("text-[length:var(--control-font-size-md,13px)]") &&
      mdText.indexOf("leading-[1.4]") > mdText.indexOf("text-[length:var(--control-font-size-md,13px)]"),
    "UIP-0058：leading-[1.4] 须位于 text-[length:...] 之后防止被 tailwind-merge 剥离",
  );
});

/* ============================================================================
 * LPK-remote-01 行为逻辑对齐回归测试（LP-0730 / LP-0326 / LP-0659 / LP-0660 / LP-0662 / LP-0712）
 * ========================================================================== */

const authMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/runtime/authController.ts");
const receiptStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/receiptStore.ts");
const threadLiveStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/threadLiveStore.ts");
const sidebarStoreMod = await importWorkspaceModule("apps/elves-workspace/src/stores/sidebarStore.ts");
const sidebarListStateMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/sidebar/list-state.ts");

function createMemoryStorage() {
  const data = new Map();
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

test("LP-0730：远程退出先调 /api/logout，失败不清空本地状态与草稿并抛错；确认期 deviceId 变更中止；成功后写 elves-auth-required", async () => {
  const restoreSessionStorage = saveGlobalProps("sessionStorage");
  const memSessionStorage = createMemoryStorage();
  globalThis.sessionStorage = memSessionStorage;
  try {
    // 1) /api/logout 失败：必须抛错且不得清空本地状态/草稿、不得发 logged-out、不得写 elves-auth-required
    let logoutCalls = 0;
    let clearedPrivateInputs = 0;
    const platformMessages = [];
    const failSidebar = sidebarStoreMod.createSidebarStore();
    const failAuth = authMod.createAuthController({
      receiptStore: receiptStoreMod.createReceiptStore(),
      threadLiveStore: threadLiveStoreMod.createThreadLiveStore(),
      sidebarStore: failSidebar,
      onClearPrivateInputs: () => {
        clearedPrivateInputs += 1;
      },
      transport: {
        isElvesClient: () => false,
        postPlatformMessage: msg => platformMessages.push(msg),
        requestJson: async url => {
          if (url === "/api/session") return { device: { id: "dev-remote-1", createdAtMs: 100 }, readOnly: false };
          if (url === "/api/logout") {
            logoutCalls += 1;
            throw new Error("服务端撤销设备失败");
          }
          return {};
        },
      },
    });
    await failAuth.connectSession();
    failSidebar.getState().setScope("dev-remote-1");
    await assert.rejects(() => failAuth.logout({ expectedDeviceId: "dev-remote-1" }), /服务端撤销设备失败/);
    assert.equal(logoutCalls, 1, "应先发起 /api/logout 请求");
    assert.equal(failAuth.getState().authenticated, true, "/api/logout 失败时须保持已登录原工作区");
    assert.equal(failAuth.getState().deviceId, "dev-remote-1", "/api/logout 失败时不得清空 deviceId");
    assert.equal(failSidebar.getState().scope, "dev-remote-1", "/api/logout 失败时不得重置 sidebarStore");
    assert.equal(clearedPrivateInputs, 0, "/api/logout 失败时不得清理私有草稿输入");
    assert.equal(platformMessages.includes("logged-out"), false, "/api/logout 失败时不得派发 logged-out");
    assert.equal(memSessionStorage.getItem("elves-auth-required"), null, "/api/logout 失败时不得写 elves-auth-required");

    // 2) 确认期间 deviceId 已变更：中止不调用 /api/logout，不登出当前新设备
    const aborted = await failAuth.logout({ expectedDeviceId: "dev-stale-0" });
    assert.deepEqual(aborted, { revoked: false }, "确认期 deviceId 变更时须中止不登出");
    assert.equal(logoutCalls, 1, "deviceId 不匹配时不得请求 /api/logout");
    assert.equal(failAuth.getState().authenticated, true);
    failAuth.dispose();

    // 3) /api/logout 成功：按序先调接口，再清理状态/草稿、写 elves-auth-required、发 logged-out 并进入未认证态
    const callOrder = [];
    const okSidebar = sidebarStoreMod.createSidebarStore();
    const okAuth = authMod.createAuthController({
      receiptStore: receiptStoreMod.createReceiptStore(),
      threadLiveStore: threadLiveStoreMod.createThreadLiveStore(),
      sidebarStore: okSidebar,
      onClearPrivateInputs: () => {
        callOrder.push("clearPrivateInputs");
      },
      transport: {
        isElvesClient: () => false,
        postPlatformMessage: msg => callOrder.push(`platform:${msg}`),
        requestJson: async url => {
          if (url === "/api/session") return { device: { id: "dev-remote-2", createdAtMs: 200 }, readOnly: false };
          if (url === "/api/logout") {
            callOrder.push("api:/api/logout");
            assert.equal(okAuth.getState().authenticated, true, "调用 /api/logout 期间本地会话尚未被提前清空");
            return { ok: true };
          }
          return {};
        },
      },
    });
    await okAuth.connectSession();
    callOrder.length = 0;
    const res = await okAuth.logout({ expectedDeviceId: "dev-remote-2" });
    assert.deepEqual(res, { revoked: true });
    assert.deepEqual(callOrder, ["api:/api/logout", "clearPrivateInputs", "platform:logged-out"]);
    assert.equal(okAuth.getState().authenticated, false);
    assert.equal(okAuth.getState().phase, "unauthenticated");
    assert.equal(memSessionStorage.getItem("elves-auth-required"), "1", "远程登出成功后须写入 elves-auth-required=1");
    okAuth.dispose();
  } finally {
    restoreSessionStorage();
  }
});

test("LP-0326：第 2 轮审查回归（搬运自 scripts/priority-sort.test.mjs:1361）：跨 epoch/reset token 不碰撞、空缓存冷启动部分快照零落盘、sortStatus 图标几何不重叠", () => {
  // 1) pendingTargets 跨 epoch 与跨 reset() 迟到回包不得碰撞误清当前周期在途目标
  const store = sidebarStoreMod.createSidebarStore();
  let writesCount = 0;
  store.getState().syncSharedPreferences({ scope: "dev-a", epoch: "epoch-1", ready: true, sidebar: { prioritySort: "default" } });
  const tok1 = store.getState().beginPendingPrioritySort("status");
  assert.notEqual(tok1, null);
  writesCount += 1;
  assert.equal(writesCount, 1);
  assert.equal(store.getState().hasPendingPrioritySort(), true);

  // 经授权切换/reset() 后进入 epoch-2，再次发起 status 写入，token 绝不可归零与 tok1 碰撞
  store.getState().reset();
  store.getState().syncSharedPreferences({ scope: "dev-a", epoch: "epoch-2", ready: true, sidebar: { prioritySort: "default" } });
  const tok2 = store.getState().beginPendingPrioritySort("status");
  assert.notEqual(tok2, null);
  assert.notEqual(tok2, tok1, "reset() 后新 epoch 分配的 prioritySortToken 不得与旧 epoch 碰撞");
  writesCount += 1;
  assert.equal(writesCount, 2);
  assert.equal(store.getState().hasPendingPrioritySort(), true);

  // 旧周期 epoch-1 的请求迟到结算 -> 不得清掉 epoch-2 的在途目标
  store.getState().clearPendingPrioritySort(tok1);
  assert.equal(store.getState().hasPendingPrioritySort(), true, "旧 epoch 迟到请求不得误清当前 epoch 的在途目标");
  // epoch-2 重复点击 status 继续去重，反向切回 default 不得被吞掉
  assert.equal(store.getState().beginPendingPrioritySort("status"), null, "epoch-2 在途目标保持有效，重复点击 status 须继续去重");
  assert.equal(writesCount, 2, "epoch-2 重复点击 status 不应新增写入");
  const tok3 = store.getState().beginPendingPrioritySort("default");
  assert.notEqual(tok3, null, "epoch-2 反向切回 default 不得被吞掉");
  writesCount += 1;
  assert.equal(writesCount, 3, "epoch-2 反向切回 default 须产生第 3 次写入");
  store.getState().clearPendingPrioritySort(tok2);
  assert.equal(store.getState().hasPendingPrioritySort(), true, "旧 token tok2 结算不得清掉 tok3");
  store.getState().clearPendingPrioritySort(tok3);
  assert.equal(store.getState().hasPendingPrioritySort(), false);

  // 同步验证 showPinnedToken 跨 reset() 同样不碰撞
  const pinTok1 = store.getState().beginPendingShowPinned(true);
  store.getState().reset();
  store.getState().syncSharedPreferences({ scope: "dev-a", epoch: "epoch-3", ready: true, sidebar: { showPinned: false } });
  const pinTok2 = store.getState().beginPendingShowPinned(true);
  assert.notEqual(pinTok2, pinTok1, "reset() 后 showPinnedToken 不得碰撞");
  store.getState().clearPendingShowPinned(pinTok1);
  assert.equal(store.getState().pendingTargets.showPinned, true);
  store.getState().clearPendingShowPinned(pinTok2);
  assert.equal(store.getState().pendingTargets.showPinned, null);

  // 2) 空 localStorage 冷启动 + complete:false 部分快照（含 statusUnverified 与缺项）零落盘
  const emptyStorage = createMemoryStorage();
  const coldStore = sidebarStoreMod.createSidebarStore({ localStorage: emptyStorage });
  coldStore.getState().syncSharedPreferences({ scope: "dev-cold", epoch: "ep-cold", ready: true, sidebar: { prioritySort: "status" } });
  const fullThreads = [
    { id: "t1", title: "未读1", hasUnreadTurn: true, status: { type: "idle" }, priority: { attentionState: "unread" } },
    { id: "t2", title: "未读2", hasUnreadTurn: true, status: { type: "idle" }, priority: { attentionState: "unread" } },
    { id: "t3", title: "执行中3", hasUnreadTurn: false, status: { type: "active" }, priority: { attentionState: "active", active: true } },
  ];
  // 冷启动剥离缓存（statusAuthoritative: false）期间零落盘
  const coldSnap = {
    complete: true,
    statusAuthoritative: false,
    recentPriorityIds: ["t1", "t2", "t3"],
    recent: fullThreads.map(t => ({ ...t, hasUnreadTurn: false, status: { type: "idle" }, priority: { attentionState: "idle" } })),
    pinnedThreads: [],
  };
  const countPriorityOrderKeys = storeMap => [...storeMap.data.keys()].filter(k => k.includes("priority")).length;
  coldStore.getState().syncPrioritySnapshot(coldSnap);
  coldStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2", "t3"],
    pendingById: new Map([
      ["t1", false],
      ["t2", false],
      ["t3", false],
    ]),
  });
  assert.equal(countPriorityOrderKeys(emptyStorage), 0, "冷启动剥离缓存期间不得写入空本地缓存");

  // 部分首读（complete: false）仅核验了 t3，经 mergeIncompleteSidebar 后 t1/t2 带 statusUnverified: true -> 零落盘且保序
  const partialRaw = {
    complete: false,
    pinnedThreadsComplete: false,
    recentPriorityIds: ["t1", "t2", "t3"],
    recent: [structuredClone(fullThreads[2])],
    pinnedThreads: [],
  };
  const mergedPartial = sidebarListStateMod.mergeIncompleteSidebar(coldSnap, partialRaw);
  coldStore.getState().syncPrioritySnapshot(mergedPartial);
  const partialRes = coldStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2", "t3"],
    pendingById: new Map([["t3", true]]),
  });
  assert.equal(countPriorityOrderKeys(emptyStorage), 0, "存在 statusUnverified 优先事项条目时不得落盘把未读误记为已消除");
  assert.deepEqual([...partialRes.order], ["t1", "t2", "t3"]);

  // 额外验证直接传 complete: false 时同样零落盘
  const directStorage = createMemoryStorage();
  const directStore = sidebarStoreMod.createSidebarStore({ localStorage: directStorage });
  directStore.getState().syncSharedPreferences({ scope: "dev-direct", epoch: "ep-1", ready: true, sidebar: { prioritySort: "status" } });
  directStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2", "t3"],
    pendingById: new Map([["t3", true]]),
    complete: false,
  });
  assert.equal(countPriorityOrderKeys(directStorage), 0, "complete === false 时 evaluatePriorityStatusOrder 不得落盘残缺排序");

  // 完整首读到达（complete: true），t1/t2/t3 均已核验 -> 严格保持 ["t1", "t2", "t3"] 且落盘 1 次
  const fullSnap = {
    complete: true,
    recentPriorityIds: ["t1", "t2", "t3"],
    recent: structuredClone(fullThreads),
    pinnedThreads: [],
  };
  coldStore.getState().syncPrioritySnapshot(fullSnap);
  const fullRes = coldStore.getState().evaluatePriorityStatusOrder({
    baseIds: ["t1", "t2", "t3"],
    pendingById: new Map([
      ["t1", true],
      ["t2", true],
      ["t3", true],
    ]),
  });
  assert.deepEqual([...fullRes.order], ["t1", "t2", "t3"]);
  assert.equal(countPriorityOrderKeys(emptyStorage), 1);

  // 3) 图标几何检查：检查 packages/elves-ui/src/primitives/Icon.tsx 中 sortStatus 两圆半径与圆心距满足无描边重叠
  const iconSource = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Icon.tsx"), "utf8");
  const sortStatusMatch = iconSource.match(/sortStatus:\s*\(([\s\S]*?)\),/);
  assert.ok(sortStatusMatch, "Icon.tsx 必须定义 sortStatus 图标");
  const circles = [...sortStatusMatch[1].matchAll(/<circle\s+cx=\{([\d.]+)\}\s+cy=\{([\d.]+)\}\s+r=\{([\d.]+)\}/g)].map(m => ({
    cx: Number(m[1]),
    cy: Number(m[2]),
    r: Number(m[3]),
  }));
  assert.equal(circles.length, 2);
  const gap = Math.abs(circles[1].cy - circles[0].cy) - (circles[0].r + circles[1].r + 1.6);
  assert.ok(gap > 0.5, `sortStatus 两圆描边间必须存在正间距，实际为 ${gap}`);
});

test("LP-0659：点击当前已选中主链路 Tab 或禁用态不得清空 primaryFeedback，切换不同 Tab 才清空反馈", () => {
  assert.equal(typeof model.resolvePrimaryTabChange, "function", "remoteAccessModel 须导出 resolvePrimaryTabChange");
  assert.deepEqual(model.resolvePrimaryTabChange("frp", "frp", false), {
    changed: false,
    next: "frp",
    clearFeedback: false,
  });
  assert.deepEqual(model.resolvePrimaryTabChange("zrok", "zrok", false), {
    changed: false,
    next: "zrok",
    clearFeedback: false,
  });
  assert.deepEqual(model.resolvePrimaryTabChange("frp", "zrok", true), {
    changed: false,
    next: "frp",
    clearFeedback: false,
  });
  assert.deepEqual(model.resolvePrimaryTabChange("frp", "zrok", false), {
    changed: true,
    next: "zrok",
    clearFeedback: true,
  });

  const pageDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access");
  const primarySource = readFileSync(path.join(pageDir, "PrimaryTunnelCard.tsx"), "utf8");
  const pageSource = readFileSync(path.join(pageDir, "RemoteAccessPage.tsx"), "utf8");
  assert.match(primarySource, /resolvePrimaryTabChange\(/, "PrimaryTunnelCard 须通过 resolvePrimaryTabChange 拦截同项点击与键盘同项导航");
  assert.match(pageSource, /resolvePrimaryTabChange\(/, "RemoteAccessPage onEditingPrimaryChange 须守卫 next === editingPrimary 不误清 primaryFeedback");
});

test("LP-0660：FRP 服务器地址失焦规范化仅写回归一化主机名，不得清空已有的 primaryFeedback", () => {
  assert.equal(typeof model.resolveFrpServerBlur, "function", "remoteAccessModel 须导出 resolveFrpServerBlur");
  const dirtyConfig = {
    ...DEFAULT_FRP_CONFIG,
    serverAddr: "  https://frp.example.com:8443/path  ",
    remotePort: 7443,
    publicOrigin: "http://frp.example.com:7443",
  };
  const blurChanged = model.resolveFrpServerBlur(dirtyConfig);
  assert.equal(blurChanged.changed, true);
  assert.equal(blurChanged.nextConfig.serverAddr, "frp.example.com");
  assert.equal(blurChanged.nextConfig.publicOrigin, "http://frp.example.com:7443");
  assert.equal(blurChanged.clearFeedback, false, "失焦规范化不得清空 primaryFeedback");

  const cleanConfig = { ...DEFAULT_FRP_CONFIG, serverAddr: "frp.example.com", remotePort: 7443 };
  const blurNoop = model.resolveFrpServerBlur(cleanConfig);
  assert.equal(blurNoop.changed, false);
  assert.equal(blurNoop.clearFeedback, false);

  const pageDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access");
  const primarySource = readFileSync(path.join(pageDir, "PrimaryTunnelCard.tsx"), "utf8");
  const pageSource = readFileSync(path.join(pageDir, "RemoteAccessPage.tsx"), "utf8");
  assert.match(primarySource, /resolveFrpServerBlur\(/, "PrimaryTunnelCard onBlur 须使用 resolveFrpServerBlur");
  assert.match(primarySource, /preserveFeedback:\s*true/, "PrimaryTunnelCard onBlur 须以 preserveFeedback: true 通知上层保留操作反馈");
  assert.match(
    pageSource,
    /if\s*\(!options\?\.preserveFeedback\)\s*state\.setPrimaryFeedback\(null\)/,
    "RemoteAccessPage 仅在非 preserveFeedback 时清空 primaryFeedback",
  );
});

test("LP-0662：DEFAULT_REMOTE_ACCESS_SETTINGS 须保留 readOnly/allowApprovals 透传默认值，saveSettings 合并后不丢失服务端策略字段", async () => {
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.readOnly, false, "默认设置须包含 readOnly: false 透传字段");
  assert.equal(DEFAULT_REMOTE_ACCESS_SETTINGS.allowApprovals, true, "默认设置须包含 allowApprovals: true 透传字段");

  const mergedFromServer = makeSettings({ enabled: true, readOnly: true, allowApprovals: false });
  assert.equal(validateRemoteAccessSettings(mergedFromServer), null);
  const fallbackPayload = makeSettings({ enabled: true });

  // 1) 真实调用 createRemoteAccessApiAdapterFromCommand.saveSettings，验证原样透传 readOnly/allowApprovals 与 apply
  const commandCalls = [];
  const cmdAdapter = createRemoteAccessApiAdapterFromCommand(
    async (action, payload) => {
      commandCalls.push({ action, payload });
      return { status: "ok", settings: payload.settings };
    },
    { isDesktopClient: () => true },
  );
  await cmdAdapter.saveSettings(mergedFromServer, true);
  await cmdAdapter.saveSettings(fallbackPayload, false);
  assert.equal(commandCalls.length, 2, "必须实际通过 command 适配器派发 2 次 saveSettings");
  assert.equal(commandCalls[0].action, "saveSettings");
  assert.equal(commandCalls[0].payload.apply, true);
  assert.equal(commandCalls[0].payload.settings.readOnly, true, "服务端返回的 readOnly: true 须原样透传给 saveSettings");
  assert.equal(commandCalls[0].payload.settings.allowApprovals, false, "服务端返回的 allowApprovals: false 须原样透传给 saveSettings");
  assert.equal(commandCalls[1].action, "saveSettings");
  assert.equal(commandCalls[1].payload.apply, false);
  assert.equal(commandCalls[1].payload.settings.readOnly, false, "未覆盖时须保留 readOnly: false 默认透传字段");
  assert.equal(commandCalls[1].payload.settings.allowApprovals, true, "未覆盖时须保留 allowApprovals: true 默认透传字段");

  // 2) 真实调用 HTTP 适配器 saveSettings，验证 POST /api/desktop/remote-access/settings 请求体完整携带策略字段
  const fetchCalls = [];
  const httpAdapter = createDefaultRemoteAccessApiAdapter({
    isDesktopClient: () => true,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, method: init?.method, body: JSON.parse(String(init?.body ?? "{}")) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ status: "ok", settings: mergedFromServer }),
      };
    },
  });
  await httpAdapter.saveSettings(mergedFromServer, true);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, `${REMOTE_ACCESS_API_PREFIX}/saveSettings`);
  assert.equal(fetchCalls[0].method, "POST");
  assert.equal(fetchCalls[0].body.apply, true);
  assert.equal(fetchCalls[0].body.settings.readOnly, true);
  assert.equal(fetchCalls[0].body.settings.allowApprovals, false);

  // 3) 非本机桌面端调用 saveSettings 必须直接被权限守卫拦截，不得下发配置保存
  const nonDesktopAdapter = createRemoteAccessApiAdapterFromCommand(
    async () => {
      throw new Error("should not reach command handler");
    },
    { isDesktopClient: () => false },
  );
  await assert.rejects(
    () => nonDesktopAdapter.saveSettings(mergedFromServer, true),
    error => isRemoteAccessPermissionError(error) && error instanceof RemoteAccessPermissionError,
    "非桌面客户端严禁调用 saveSettings 保存远程会话配置",
  );
});

test("LP-0712：登录/登出取消或失败后经 flushExternalRefreshIfIdle 补拉外部刷新，且保存返回校验实例与授权 scope 归属", () => {
  const instDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/instances");
  const identityAst = parseTsxFile(path.join(instDir, "InstanceIdentityRow.tsx"));
  const sectionAst = parseTsxFile(path.join(instDir, "InstancesSection.tsx"));

  // 1) InstanceIdentityRow：AST 精确核验 onFlushExternalRefresh 类型、调用次数（>=5）、取消引导/取消登出分支与 loginOpsRef 同步更新
  const authFn = findAstNodes(identityAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "useInstanceAuthController")[0];
  assert.ok(authFn, "InstanceIdentityRow 须定义 useInstanceAuthController");
  assert.ok(
    findAstNodes(identityAst.program, n => n.type === "TSPropertySignature" && getPropertyKeyName(n.key, n.computed, true) === "onFlushExternalRefresh")
      .length >= 1,
    "useInstanceAuthController 须支持 onFlushExternalRefresh 回调",
  );
  const flushCalls = findCalls(identityAst.program, p => p === "onFlushExternalRefresh");
  assert.ok(flushCalls.length >= 5, `登录/登出取消与结束分支应至少有 5 处触发 onFlushExternalRefresh，实际 ${flushCalls.length}`);
  for (const fnName of ["cancelOnboarding", "cancelLogout"]) {
    const fnDecl = findAstNodes(authFn, n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === fnName)[0];
    assert.ok(fnDecl && findCalls(fnDecl.init, p => p === "onFlushExternalRefresh").length >= 1, `${fnName} 分支须触发 onFlushExternalRefresh`);
  }
  const setLoginOpDecl = findAstNodes(authFn, n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "setLoginOpFor")[0];
  assert.ok(
    setLoginOpDecl && findAstNodes(setLoginOpDecl.init, n => n.type === "AssignmentExpression" && getMemberPath(n.left) === "loginOpsRef.current").length >= 1,
    "setLoginOpFor 须同步更新 loginOpsRef.current，避免紧随补拉误读旧忙态",
  );

  // 2) InstancesSection：AST 精确核验 flushExternalRefreshIfIdle 强刷、接入 useInstanceAuthController 与 saveInstancePatch 跨 scope 归属守卫
  const flushDecl = findAstNodes(
    sectionAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "flushExternalRefreshIfIdle",
  )[0];
  assert.ok(
    flushDecl?.init?.type === "CallExpression" && getMemberPath(flushDecl.init.callee) === "useCallback",
    "InstancesSection 须实现 flushExternalRefreshIfIdle",
  );
  assert.ok(
    findCalls(flushDecl.init, "triggerRefresh").some(call => {
      const forceProp = getObjProp(call.arguments?.[1], "force");
      return forceProp?.value?.type === "Literal" && forceProp.value.value === true;
    }),
    "LP-0712：flushExternalRefreshIfIdle 须以 { force: true } 强刷突破热缓存",
  );
  const useAuthCall = findCalls(sectionAst.program, "useInstanceAuthController")[0];
  assert.ok(
    getMemberPath(getObjProp(useAuthCall?.arguments?.[0], "onFlushExternalRefresh")?.value) === "flushExternalRefreshIfIdle",
    "useInstanceAuthController 须接入 flushExternalRefreshIfIdle",
  );

  const saveDecl = findAstNodes(
    sectionAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "saveInstancePatch",
  )[0];
  assert.ok(saveDecl, "InstancesSection 须定义 saveInstancePatch");
  const scopeCaptureDecl = findAstNodes(
    saveDecl.init,
    n =>
      n.type === "VariableDeclarator" &&
      n.id?.type === "Identifier" &&
      n.init?.type === "CallExpression" &&
      getMemberPath(n.init.callee) === "runtimeBridge.platform.authorizationScope",
  )[0];
  assert.ok(scopeCaptureDecl, "saveInstancePatch 发起前须捕获当前授权 scope");
  const scopeVarName = scopeCaptureDecl.id.name;
  const mismatchChecks = findAstNodes(
    saveDecl.init,
    n =>
      n.type === "BinaryExpression" &&
      n.operator === "!==" &&
      ((getMemberPath(n.left) === "runtimeBridge.platform.authorizationScope" && n.right?.name === scopeVarName) ||
        (n.left?.type === "CallExpression" && getMemberPath(n.left.callee) === "runtimeBridge.platform.authorizationScope" && n.right?.name === scopeVarName)),
  );
  assert.ok(mismatchChecks.length >= 2, "saveInstancePatch 返回后与 catch 分支均须校验授权 scope 归属");
  assert.ok(
    findAstNodes(saveDecl.init, n => n.type === "Literal" && typeof n.value === "string" && n.value.includes("保存结果不属于当前实例或授权。")).length >= 1,
    "saveInstancePatch 跨 scope 返回须提示「保存结果不属于当前实例或授权。」",
  );
  assert.ok(
    findCalls(saveDecl.init, "showToast").some(call => getStaticStringValue(getObjProp(call.arguments?.[1], "variant")?.value) === "error"),
    "LP-0712：跨 scope 返回须通过 showToast(..., { variant: 'error' }) 保留错误提示",
  );
});

async function loadTsxModuleInNode(relPath, scope, exportNames) {
  const { transformWithOxc } = await import("vite");
  const fullPath = path.join(REPO_ROOT, relPath);
  const src = readFileSync(fullPath, "utf8");
  const transformed = await transformWithOxc(src, fullPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma: "__h", pragmaFrag: "__Frag" },
  });
  const { code: bodyCode, exported } = stripModuleSyntaxWithAst(transformed.code, `${fullPath}.js`);
  const returnExpr = `{ ${exportNames
    .map(name => {
      const local = exported.get(name) ?? name;
      return `${JSON.stringify(name)}: typeof ${local} !== "undefined" ? ${local} : undefined`;
    })
    .join(", ")} }`;
  return { src, exports: evaluateVirtualModuleCode(fullPath, scope, bodyCode, returnExpr) };
}

function createWorkspaceAppTestScope() {
  const noop = () => {};
  return {
    Button: () => null,
    GlobalTextContextMenu: () => null,
    Icon: () => null,
    SkeletonLine: () => null,
    Tooltip: () => null,
    cn: (...a) => a.filter(Boolean).join(" "),
    Suspense: () => null,
    lazy: () => () => null,
    useCallback: fn => fn,
    useEffect: noop,
    useLayoutEffect: noop,
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useState: v => [typeof v === "function" ? v() : v, noop],
    setCoreActiveRoute: noop,
    resolveContextMenuQuoteAction: () => null,
    DEFAULT_LEFT_PANEL_WIDTH_PX: 260,
    createPanelPushController: () => ({ getState: () => ({}), subscribe: () => noop, dispose: noop }),
    createPanelMotionAnchorOrchestrator: () => ({ onLockAnchor: noop, onUnlockAnchor: noop, dispose: noop }),
    ConversationPane: () => null,
    installQuoteOverflowObserver: () => noop,
    READER_DEFAULT_WIDTH: 420,
    SideSessionMenu: () => null,
    WorkspaceReader: () => null,
    resolveEffectiveReaderWidth: w => w,
    useReaderStore: () => false,
    ConnectionStateButton: () => null,
    InstanceBackendIcon: () => null,
    MOBILE_NAV_BREAKPOINT_PX: 760,
    MainNavigation: () => null,
    RelatedSessionHeaderExtras: () => null,
    WorkspaceOpenInControl: () => null,
    WorkspaceSessionToolsTrigger: () => null,
    WorkspaceSidebar: () => null,
    getMainNavigationPlan: () => ({ useMobileBottomNav: false, useSidebarDrawer: false }),
    resolveSafeNavRoute: (_p, r) => r,
    useShellGlobalInput: noop,
    RemoteBackgroundMirrorLayer: () => null,
    SettingsStage: () => null,
    useSettingsStageTransition: () => ({ transition: null, beginEnter: noop, beginLeave: noop, settle: noop }),
    DeferredPageHost: () => null,
    loadDeferredModule: async () => ({}),
    peekDeferredModule: () => undefined,
    __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    __Frag: "Fragment",
  };
}

// 旧用例：scripts/harness-ui-state/01-navigation-settings.case.mjs:549（设置作为主导航页面切换，保留会话节点，返回前提交输入框失焦）
test("LP-0203（C2-0130）：桌面主导航切离、桌面返回及手机 reducedMotion 返回离开设置页前均须先 blur 提交输入草稿", async () => {
  const noop = () => {};
  const restoreBlurGlobals = saveGlobalProps("document", "window");

  try {
    const effectCleanups = [];
    // 1) SettingsPage.tsx：桌面返回（无 mobile overlay）与手机 reducedMotion 返回均须在 onBack 卸载前先 blur 设置页内焦点
    const { exports: settingsMod } = await loadTsxModuleInNode(
      "apps/elves-workspace/src/pages/settings/SettingsPage.tsx",
      {
        StateBlock: () => null,
        TooltipProvider: () => null,
        cn: (...a) => a.filter(Boolean).join(" "),
        useCallback: fn => fn,
        useEffect: fn => {
          const cleanup = fn();
          if (typeof cleanup === "function") effectCleanups.push(cleanup);
        },
        useMemo: fn => fn(),
        useRef: v => ({ current: v }),
        useState: v => [typeof v === "function" ? v() : v, noop],
        useOverlayStore: { getState: () => ({ hasOpenOverlay: () => false }) },
        useSessionStore: { getState: () => ({ instances: [] }) },
        ConversationNamingSection: () => null,
        InstructionsSection: () => null,
        PermissionsSection: () => null,
        AndroidDiagnosticsSection: () => null,
        AndroidNotificationsSection: () => null,
        AppearanceSection: () => null,
        HooksSection: () => null,
        McpSection: () => null,
        SkillsSection: () => null,
        GeneralSection: () => null,
        ShortcutsSection: () => null,
        readRememberedSettingsInstance: () => "",
        InstancesSection: () => null,
        getSettingsPageAvailability: () => ({ visible: true }),
        getSettingsPageNavItem: () => null,
        getVisibleSettingsNavGroups: () => [],
        normalizeSettingsPageId: id => id,
        resolveInitialSettingsPage: () => "general",
        createNoopSettingsRuntimeBridge: () => ({}),
        createWorkspaceSettingsAdapters: () => ({}),
        InstanceBrandIcon: () => null,
        SettingsNavSidebar: () => null,
        __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
        __Frag: "Fragment",
      },
      ["useSettingsBackTransition"],
    );
    assert.equal(typeof settingsMod.useSettingsBackTransition, "function");

    // 1a) 桌面端返回（closest('[data-settings-overlay][data-settings-mobile="true"]') 返回 null）
    let desktopBlurred = false;
    let desktopBackCalled = false;
    const desktopInput = {
      blur() {
        desktopBlurred = true;
        assert.equal(desktopBackCalled, false, "桌面返回时 blur 必须在 onBack 之前执行");
      },
    };
    const desktopRoot = {
      closest: () => null,
      contains: el => el === desktopInput,
    };
    globalThis.document = { activeElement: desktopInput };
    globalThis.window = {
      matchMedia: () => ({ matches: false }),
      addEventListener: noop,
      removeEventListener: noop,
    };
    const desktopHook = settingsMod.useSettingsBackTransition({
      rootRef: { current: desktopRoot },
      onBeforeBack: noop,
      onBack: () => {
        desktopBackCalled = true;
      },
      apiSubpageControllerRef: { current: null },
    });
    desktopHook.requestBack();
    await Promise.resolve();
    assert.equal(desktopBlurred, true, "桌面返回离开设置页前必须先 blur 设置页内焦点");
    assert.equal(desktopBackCalled, true, "桌面返回须在 blur 后调用 onBack");

    // 1b) 手机端 reducedMotion 返回
    let reducedBlurred = false;
    let reducedBackCalled = false;
    const reducedInput = {
      blur() {
        reducedBlurred = true;
        assert.equal(reducedBackCalled, false, "手机 reducedMotion 返回时 blur 必须在 onBack 之前执行");
      },
    };
    const mobileScreen = {
      dataset: {},
      inert: false,
      contains: el => el === reducedInput,
      addEventListener: noop,
      removeEventListener: noop,
    };
    const mobileRoot = {
      closest: () => mobileScreen,
      contains: el => el === reducedInput,
    };
    globalThis.document = { activeElement: reducedInput };
    globalThis.window = {
      matchMedia: query => ({ matches: query === "(prefers-reduced-motion: reduce)" }),
      addEventListener: noop,
      removeEventListener: noop,
    };
    const reducedHook = settingsMod.useSettingsBackTransition({
      rootRef: { current: mobileRoot },
      onBeforeBack: noop,
      onBack: () => {
        reducedBackCalled = true;
      },
      apiSubpageControllerRef: { current: null },
    });
    reducedHook.requestBack();
    await Promise.resolve();
    assert.equal(reducedBlurred, true, "手机 reducedMotion 返回离开设置页前必须先 blur 设置页内焦点");
    assert.equal(reducedBackCalled, true, "手机 reducedMotion 返回须在 blur 后调用 onBack");

    // 1c) 手机端常规滑出返回：blur -> onBeforeBack -> data-settings-leaving="true" + inert=true，
    // 退场完成回调 onBack 时必须继续保持 data-settings-leaving="true" 与 inert=true 直至卸载 cleanup，杜绝重播入场动画
    effectCleanups.length = 0;
    const order = [];
    const slideInput = {
      blur() {
        order.push("blur");
      },
    };
    const slideListeners = new Map();
    const slideScreen = {
      dataset: {},
      inert: false,
      contains: el => el === slideInput,
      addEventListener(type, fn) {
        slideListeners.set(type, fn);
      },
      removeEventListener(type) {
        slideListeners.delete(type);
      },
    };
    const slideRoot = {
      closest: () => slideScreen,
      contains: el => el === slideInput,
    };
    globalThis.document = { activeElement: slideInput };
    globalThis.window = {
      matchMedia: () => ({ matches: false }),
      addEventListener: noop,
      removeEventListener: noop,
    };
    let apiEscapeCalls = 0;
    const apiSubpageRef = {
      current: {
        requestClose: async () => true,
        handleEscape: () => {
          if (apiEscapeCalls === 0) {
            apiEscapeCalls += 1;
            return true;
          }
          return false;
        },
      },
    };
    const slideHook = settingsMod.useSettingsBackTransition({
      rootRef: { current: slideRoot },
      onBeforeBack: () => order.push("beforeBack"),
      onBack: () => {
        assert.equal(slideScreen.dataset.settingsLeaving, "true", "onBack 卸载前必须保留 data-settings-leaving='true'，防止回退重播滑入动画");
        assert.equal(slideScreen.inert, true, "onBack 卸载前必须保持 inert=true 防二次误触");
        order.push("back");
      },
      apiSubpageControllerRef: apiSubpageRef,
    });
    // Android 原生返回委托入口：首次由 API 二级子页消费，不关闭整个设置页
    assert.equal(slideHook.tryConsumeBackRequest({ isKeyboardEscape: false }), true);
    assert.equal(apiEscapeCalls, 1);
    assert.equal(slideScreen.dataset.settingsLeaving, undefined, "API 子页消费返回时不得提前启动整页滑出");

    // 再次触发原生返回（二级子页已退出）-> 启动 165ms 整页滑出退场
    assert.equal(slideHook.tryConsumeBackRequest({ isKeyboardEscape: false }), true);
    await Promise.resolve();
    assert.deepEqual(order, ["blur", "beforeBack"]);
    assert.equal(slideScreen.dataset.settingsLeaving, "true");
    assert.equal(slideScreen.inert, true);
    slideListeners.get("animationend")?.({ target: slideScreen, animationName: "related-session-exit" });
    assert.deepEqual(order, ["blur", "beforeBack", "back"]);
    assert.equal(slideScreen.dataset.settingsLeaving, "true", "animationend 结算后在宿主卸载前仍须保持屏外退场标记");
    assert.equal(slideListeners.size, 0, "animationend 结算后应卸载动画事件监听");

    // 组件真正卸载时执行 useEffect cleanup 兜底复位
    for (const cleanup of effectCleanups) cleanup();
    assert.equal(slideScreen.dataset.settingsLeaving, undefined);
    assert.equal(slideScreen.inert, false);

    // 1d) CSS 单向入场门控：仅 [data-settings-entering="true"] 挂载 related-session-enter，且关联整页入场完成后 .related-session-entered 停用常驻动画
    const { loadUiStylesheet } = await import("./harness-css-helper.mjs");
    const appSheet = loadUiStylesheet("app-workspace");
    assert.equal(
      appSheet.hasDeclaration('[data-settings-overlay][data-settings-mobile="true"]', "animation", /related-session-enter/, { exact: true }),
      false,
      "裸 [data-settings-overlay][data-settings-mobile='true'] 禁止常驻挂载 related-session-enter，否则退场与卸载空档会二次重播打开动画",
    );
    assert.equal(
      appSheet.hasDeclaration('[data-settings-overlay][data-settings-mobile="true"][data-settings-entering="true"]', "animation", /related-session-enter/),
      true,
      "手机设置覆盖层须仅在 [data-settings-entering='true'] 入场期播放 related-session-enter",
    );
    assert.equal(
      appSheet.hasDeclaration(
        '[data-settings-overlay][data-settings-mobile="true"][data-settings-leaving="true"]',
        "animation",
        /related-session-exit.*forwards/,
      ),
      true,
      "手机设置覆盖层退场期须声明 related-session-exit forwards 保持屏外终态",
    );
    assert.equal(
      appSheet.hasDeclaration(".workspace.related-session-view:is(.related-session-prepared, .related-session-entered) > .conversation", "animation", "none"),
      true,
      "关联会话整页入场收敛（.related-session-entered）后须停用常驻动画，防止外层工作区显隐恢复时二次滑入",
    );

    // 2) WorkspaceApp.tsx：桌面端点击左侧主导航切离设置页前，须对设置页内 activeElement 同步调用 blur()
    const { src: appSrc, exports: appMod } = await loadTsxModuleInNode("apps/elves-workspace/src/workspace/WorkspaceApp.tsx", createWorkspaceAppTestScope(), [
      "blurSettingsActiveElementBeforeLeave",
    ]);
    assert.equal(typeof appMod.blurSettingsActiveElementBeforeLeave, "function", "WorkspaceApp 必须导出 blurSettingsActiveElementBeforeLeave");
    assert.match(
      appSrc,
      /safeRoute === "settings"[\s\S]{0,160}blurSettingsActiveElementBeforeLeave\(/,
      "handleSelectRoute 切离设置页前必须先调用 blurSettingsActiveElementBeforeLeave",
    );

    let blurCount = 0;
    let routeChanged = false;
    const settingsInput = {
      blur() {
        blurCount += 1;
        assert.equal(routeChanged, false, "blur() 必须在设置页卸载 / 切离路由之前同步触发");
      },
    };
    const outsideInput = {
      blur() {
        blurCount += 100;
      },
    };
    const stageNode = {
      contains(el) {
        return el === settingsInput;
      },
    };
    const mockRoot = {
      querySelector(selector) {
        return selector === '[data-slot="workspace-feature-stage"]' ? stageNode : null;
      },
    };
    globalThis.document = { activeElement: settingsInput };
    assert.equal(appMod.blurSettingsActiveElementBeforeLeave(mockRoot), true, "焦点位于设置页舞台内时必须执行 blur 并返回 true");
    assert.equal(blurCount, 1);
    routeChanged = true;

    globalThis.document = { activeElement: outsideInput };
    assert.equal(appMod.blurSettingsActiveElementBeforeLeave(mockRoot), false, "焦点不在设置页舞台内时不得误触发 blur");
    assert.equal(blurCount, 1);
  } finally {
    restoreBlurGlobals();
  }
});

// 旧用例：scripts/harness-ui-state/01-navigation-settings.case.mjs:580,606,629（手机网页与 Android 设置返回后回焦设置按钮，桌面回焦目标导航）
test("LP-0203（C2-0131 / C2-0132 / C2-0133）：设置页返回后手机/Android 回焦侧栏底部设置按钮、桌面回焦目标主导航按钮", async () => {
  const { src: appSrc, exports: appMod } = await loadTsxModuleInNode("apps/elves-workspace/src/workspace/WorkspaceApp.tsx", createWorkspaceAppTestScope(), [
    "focusSettingsBackTarget",
  ]);
  assert.equal(typeof appMod.focusSettingsBackTarget, "function", "WorkspaceApp 必须导出 focusSettingsBackTarget");

  const focusCalls = [];
  const makeBtn = id => ({
    id,
    focus(opts) {
      focusCalls.push({ id, opts });
    },
  });
  const mobileSettingsBtn = makeBtn("mobile-settings-ref");
  const mobileFallbackBtn = makeBtn("mobile-settings-query");
  const desktopSessionsBtn = makeBtn("desktop-sessions");
  const desktopRemoteBtn = makeBtn("desktop-remote");
  const mockAppRoot = {
    querySelector(selector) {
      if (selector === '[data-mobile-bottom-nav="true"] button[aria-label="设置"]') return mobileFallbackBtn;
      if (selector === 'nav[aria-label="主导航"] button[data-nav-route="sessions"]') return desktopSessionsBtn;
      if (selector === 'nav[aria-label="主导航"] button[data-nav-route="remote-access"]') return desktopRemoteBtn;
      return null;
    },
  };

  // 1) 手机网页 / Android：优先通过透传的 mobileSettingsButton ref 回焦，且传入 { preventScroll: true }
  const mobileFocused = appMod.focusSettingsBackTarget({
    mobileNavigation: true,
    destination: "sessions",
    mobileSettingsButton: mobileSettingsBtn,
    appRoot: mockAppRoot,
  });
  assert.equal(mobileFocused, mobileSettingsBtn);
  assert.deepEqual(focusCalls[0], { id: "mobile-settings-ref", opts: { preventScroll: true } });

  // 2) 手机端 ref 暂缺时回退查侧栏底栏设置按钮
  const mobileFallbackFocused = appMod.focusSettingsBackTarget({
    mobileNavigation: true,
    destination: "sessions",
    mobileSettingsButton: null,
    appRoot: mockAppRoot,
  });
  assert.equal(mobileFallbackFocused, mobileFallbackBtn);
  assert.deepEqual(focusCalls[1], { id: "mobile-settings-query", opts: { preventScroll: true } });

  // 3) 桌面端 / Windows 窄窗口：回焦返回目标对应的主导航按钮（sessions 或 remote-access）
  const desktopFocusedSessions = appMod.focusSettingsBackTarget({
    mobileNavigation: false,
    destination: "sessions",
    mobileSettingsButton: mobileSettingsBtn,
    appRoot: mockAppRoot,
  });
  assert.equal(desktopFocusedSessions, desktopSessionsBtn);
  assert.deepEqual(focusCalls[2], { id: "desktop-sessions", opts: { preventScroll: true } });

  const desktopFocusedRemote = appMod.focusSettingsBackTarget({
    mobileNavigation: false,
    destination: "remote-access",
    mobileSettingsButton: mobileSettingsBtn,
    appRoot: mockAppRoot,
  });
  assert.equal(desktopFocusedRemote, desktopRemoteBtn);
  assert.deepEqual(focusCalls[3], { id: "desktop-remote", opts: { preventScroll: true } });

  // 4) 核验生产链路：MobileBottomNav -> WorkspaceSidebar -> WorkspaceApp 完整透传 ref 并在路由切回后通过 useLayoutEffect 回焦
  const mobileNavSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/MobileBottomNav.tsx"), "utf8");
  const sidebarSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/shell/WorkspaceSidebar.tsx"), "utf8");
  assert.match(mobileNavSrc, /settingsButtonRef\?:\s*Ref<HTMLButtonElement>/, "MobileBottomNavProps 须声明 settingsButtonRef");
  assert.match(mobileNavSrc, /ref=\{settingsButtonRef\}/, "MobileBottomNav 设置按钮须绑定 settingsButtonRef");
  assert.match(sidebarSrc, /mobileSettingsButtonRef\?:\s*Ref<HTMLButtonElement>/, "WorkspaceSidebarProps 须声明 mobileSettingsButtonRef");
  assert.match(sidebarSrc, /settingsButtonRef=\{mobileSettingsButtonRef\}/, "WorkspaceSidebar 须向 MobileBottomNav 透传 settingsButtonRef");
  assert.match(appSrc, /mobileSettingsButtonRef=\{mobileSettingsButtonRef\}/, "WorkspaceApp 须向 WorkspaceSidebar 传入 mobileSettingsButtonRef");
  assert.match(
    appSrc,
    /useLayoutEffect\([\s\S]{0,400}focusSettingsBackTarget\(/,
    "WorkspaceApp 须在路由切回后经 useLayoutEffect 调用 focusSettingsBackTarget 回焦",
  );
});

async function loadLazyModuleLoaderForTest(exportNames) {
  const noop = () => {};
  const { exports } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/workspace/lazyModuleLoader.tsx",
    {
      Button: () => null,
      showToast: noop,
      Component: class {},
      useCallback: fn => fn,
      useEffect: noop,
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, noop],
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    exportNames,
  );
  return exports;
}

// 旧用例：scripts/conversation-pane.test.mjs:2740（ARCH-R17）及 temp/logic-parity/ref/assets/harness/core/lazy-page.js 全分支
test("LP-0408（core/lazy-page.js）：loadDeferredModule 依赖预检、并发复用、3 次失败上限 DEFERRED_MODULE_RETRY_EXHAUSTED 与错误恢复文案", async () => {
  const lazyMod = await loadLazyModuleLoaderForTest([
    "MAX_DEFERRED_MODULE_RETRIES",
    "DEFERRED_MODULE_RETRY_EXHAUSTED",
    "DEFERRED_MODULE_RETRY_EXHAUSTED_MESSAGE",
    "DEFERRED_MODULE_LOAD_FAILED_MESSAGE",
    "createDeferredModuleLoaderRegistry",
    "createPendingBackListener",
  ]);

  assert.equal(lazyMod.MAX_DEFERRED_MODULE_RETRIES, 3);
  assert.equal(lazyMod.DEFERRED_MODULE_RETRY_EXHAUSTED, "DEFERRED_MODULE_RETRY_EXHAUSTED");
  assert.equal(lazyMod.DEFERRED_MODULE_RETRY_EXHAUSTED_MESSAGE, "页面模块多次加载失败，请刷新页面后重试。");
  assert.equal(lazyMod.DEFERRED_MODULE_LOAD_FAILED_MESSAGE, "页面模块加载失败，请重试。");

  const browserLocation = { protocol: "https:", origin: "https://elves.local", href: "https://elves.local/" };

  // 1) 依赖预检：网络异常、302 重定向、非 JS MIME 均拦截且绝不调用 loadModule、不递增重试计数
  {
    let loadCalls = 0;
    let mode = "network";
    const reg = lazyMod.createDeferredModuleLoaderRegistry({
      getLocation: () => browserLocation,
      fetchImpl: async url => {
        if (mode === "network") throw new Error("offline");
        if (mode === "redirect")
          return {
            ok: true,
            redirected: true,
            status: 200,
            type: "basic",
            url: "https://elves.local/login",
            headers: { get: () => "application/javascript" },
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        if (mode === "html")
          return {
            ok: true,
            redirected: false,
            status: 200,
            type: "basic",
            url: `https://elves.local${url}`,
            headers: { get: () => "text/html; charset=utf-8" },
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        return {
          ok: true,
          redirected: false,
          status: 200,
          type: "basic",
          url: `https://elves.local${url}`,
          headers: { get: () => "application/javascript; charset=utf-8" },
          arrayBuffer: async () => new ArrayBuffer(4),
        };
      },
    });

    await assert.rejects(
      reg.loadDeferredModule(
        "dep-test",
        async () => {
          loadCalls += 1;
          return { ok: true };
        },
        { preloadDeps: ["/app/chunk-a.js"] },
      ),
      /页面模块暂不可用（网络未连接或请求被拦截），请检查网络后重试。/,
    );
    assert.equal(loadCalls, 0);
    assert.equal(reg.getRetryCount("dep-test"), 0, "预检失败不得递增 import 重试计数");

    mode = "redirect";
    await assert.rejects(
      reg.loadDeferredModule(
        "dep-test",
        async () => {
          loadCalls += 1;
          return { ok: true };
        },
        { preloadDeps: ["/app/chunk-a.js"] },
      ),
      /页面模块暂不可用（HTTP 200），请检查网络后重试。/,
    );
    assert.equal(loadCalls, 0);
    assert.equal(reg.getRetryCount("dep-test"), 0);

    mode = "html";
    await assert.rejects(
      reg.loadDeferredModule(
        "dep-test",
        async () => {
          loadCalls += 1;
          return { ok: true };
        },
        { preloadDeps: ["/app/chunk-a.js"] },
      ),
      /页面模块暂不可用（响应类型非 JavaScript），请检查网络后重试。/,
    );
    assert.equal(loadCalls, 0);
    assert.equal(reg.getRetryCount("dep-test"), 0);

    mode = "ok";
    const loaded = await reg.loadDeferredModule(
      "dep-test",
      async retry => {
        loadCalls += 1;
        return { retry };
      },
      { preloadDeps: ["/app/chunk-a.js"] },
    );
    assert.deepEqual(loaded, { retry: 0 });
    assert.equal(loadCalls, 1);
    assert.deepEqual(reg.peekDeferredModule("dep-test"), { retry: 0 });
  }

  // 2) 并发复用同一 inflight 请求 + 搬运 ARCH-R17 连续 3 次失败后抛出 DEFERRED_MODULE_RETRY_EXHAUSTED 不再自动加载
  {
    const observedRetries = [];
    const reg = lazyMod.createDeferredModuleLoaderRegistry({ getLocation: () => null });

    let releaseFirst;
    const firstGate = new Promise(r => {
      releaseFirst = r;
    });
    const p1 = reg.loadDeferredModule("settings", async retry => {
      observedRetries.push(retry);
      await firstGate;
      throw new Error(`load fail ${retry}`);
    });
    const p2 = reg.loadDeferredModule("settings", async retry => {
      observedRetries.push(retry);
      return { shouldNotRun: true };
    });
    assert.equal(p1, p2, "并发加载同一 cacheKey 必须复用同一在途 Promise");
    releaseFirst();
    await assert.rejects(p1, /load fail 0/);
    assert.deepEqual(observedRetries, [0]);
    assert.deepEqual(reg.resolveErrorState("settings", new Error("")), {
      exhausted: false,
      message: "页面模块加载失败，请重试。",
      actionLabel: "重试",
    });

    await assert.rejects(
      reg.loadDeferredModule("settings", async retry => {
        observedRetries.push(retry);
        throw new Error(`load fail ${retry}`);
      }),
      /load fail 1/,
    );
    assert.deepEqual(observedRetries, [0, 1]);
    assert.equal(reg.isRetryExhausted("settings"), false);

    await assert.rejects(
      reg.loadDeferredModule("settings", async retry => {
        observedRetries.push(retry);
        throw new Error(`load fail ${retry}`);
      }),
      /load fail 2/,
    );
    assert.deepEqual(observedRetries, [0, 1, 2]);
    assert.equal(reg.isRetryExhausted("settings"), true);
    assert.deepEqual(reg.resolveErrorState("settings", new Error("load fail 2")), {
      exhausted: true,
      message: "页面模块多次加载失败，请刷新页面后重试。",
      actionLabel: "刷新页面",
    });

    // 第 4 次触发：命中上限，不再调用 loadModule，直接抛出 DEFERRED_MODULE_RETRY_EXHAUSTED
    await assert.rejects(
      reg.loadDeferredModule("settings", async retry => {
        observedRetries.push(retry);
        return { shouldNotRun: true };
      }),
      err => err?.code === "DEFERRED_MODULE_RETRY_EXHAUSTED" && err?.message === "页面模块多次加载失败，请刷新页面后重试。",
    );
    assert.deepEqual(observedRetries, [0, 1, 2], "达重试上限后不得再触发加载");
  }

  // 3) 重试中途成功后清零 retryCount 并缓存模块
  {
    const reg = lazyMod.createDeferredModuleLoaderRegistry({ getLocation: () => null });
    let count = 0;
    await assert.rejects(
      reg.loadDeferredModule("remote-access", async () => {
        count += 1;
        throw new Error("transient");
      }),
      /transient/,
    );
    assert.equal(reg.getRetryCount("remote-access"), 1);
    const mod = await reg.loadDeferredModule("remote-access", async retry => {
      count += 1;
      return { ok: true, retry };
    });
    assert.deepEqual(mod, { ok: true, retry: 1 });
    assert.equal(reg.getRetryCount("remote-access"), 0, "加载成功后须清零重试计数");
    assert.deepEqual(await reg.loadDeferredModule("remote-access", async () => ({ shouldUseCache: false })), { ok: true, retry: 1 });
    assert.equal(count, 2);
  }
});

test("LP-0408（core/lazy-page.js:119-206）：createPendingBackListener 响应 Escape / elves-native-back，且 WorkspaceApp / LoginScreen / registry 全部接入延迟模块恢复边界", async () => {
  const lazyMod = await loadLazyModuleLoaderForTest(["createPendingBackListener", "DeferredPageHost", "createDeferredLazyComponent"]);

  assert.equal(typeof lazyMod.createPendingBackListener, "function");
  assert.equal(typeof lazyMod.DeferredPageHost, "function");
  assert.equal(typeof lazyMod.createDeferredLazyComponent, "function");

  // 1) Escape 与 Android elves-native-back 返回监听语义
  let blocked = false;
  let backCalls = 0;
  const escListener = lazyMod.createPendingBackListener({
    isBlocked: () => blocked,
    onBack: () => {
      backCalls += 1;
    },
    requiredKey: "Escape",
  });
  const nativeBackListener = lazyMod.createPendingBackListener({
    isBlocked: () => blocked,
    onBack: () => {
      backCalls += 10;
    },
  });

  const makeEvent = (overrides = {}) => ({
    key: "Escape",
    defaultPrevented: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      this.stopped = true;
    },
    ...overrides,
  });

  const enterEv = makeEvent({ key: "Enter" });
  escListener(enterEv);
  assert.equal(backCalls, 0, "非 Escape 键不得触发返回");

  const escEv = makeEvent({ key: "Escape" });
  escListener(escEv);
  assert.equal(backCalls, 1);
  assert.equal(escEv.prevented, true);
  assert.equal(escEv.stopped, true);

  const nativeEv = makeEvent({ key: undefined });
  nativeBackListener(nativeEv);
  assert.equal(backCalls, 11, "Android elves-native-back 必须触发 onBack");
  assert.equal(nativeEv.prevented, true);
  assert.equal(nativeEv.stopped, true);

  const preventedEv = makeEvent({ defaultPrevented: true });
  escListener(preventedEv);
  nativeBackListener(preventedEv);
  assert.equal(backCalls, 11, "defaultPrevented 事件不得重复触发返回");

  blocked = true;
  escListener(makeEvent());
  nativeBackListener(makeEvent({ key: undefined }));
  assert.equal(backCalls, 11, "真实页面挂载完成（isBlocked=true）后不得再拦截返回事件");

  // 2) AST 核验生产入口全部接入 DeferredPageHost / createDeferredLazyComponent（不再使用裸 React.lazy 加载设置页和远程会话页）
  const appAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"));
  const loginAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/LoginScreen.tsx"));
  const registryAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/islands/registry.tsx"));
  const loaderAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/lazyModuleLoader.tsx"));
  const deferredHostFn = findAstNodes(loaderAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "DeferredPageHost")[0];
  assert.ok(deferredHostFn, "lazyModuleLoader.tsx 须定义 DeferredPageHost");
  assert.ok(
    findCalls(deferredHostFn, "window.addEventListener").some(c => getStaticStringValue(c.arguments?.[0]) === "keydown"),
    "DeferredPageHost 须在加载/失败期监听 keydown Escape",
  );
  assert.ok(
    findCalls(deferredHostFn, "window.addEventListener").some(c => getStaticStringValue(c.arguments?.[0]) === "elves-native-back"),
    "DeferredPageHost 须在加载/失败期监听 elves-native-back",
  );
  assert.ok(findCalls(deferredHostFn, "location.reload").length >= 1, "DeferredPageHost 达重试上限点击「刷新页面」须调用 location.reload()");
  assert.ok(findCalls(deferredHostFn, "showToast").length >= 1, "DeferredPageHost 加载失败须调用 showToast 提示错误");
  assert.ok(
    findJsxOpenings(deferredHostFn, "div").some(el => getJsxStaticAttrText(el, "role") === "alert"),
    'DeferredPageHost 错误视图须标记 role="alert"',
  );
  assert.ok(
    findAstNodes(
      deferredHostFn,
      n =>
        n.type === "JSXElement" && n.openingElement?.name?.name === "Button" && (n.children ?? []).some(c => c.type === "JSXText" && c.value.trim() === "返回"),
    ).length >= 1,
    "DeferredPageHost 有 onBack 时须渲染「返回」按钮",
  );

  // 2b) 使用多槽位 Hook 运行器真实执行 DeferredPageHost 状态流：loading -> 返回事件 -> 失败1次显示「重试」+「返回」+通知 -> 连续失败3次切「刷新页面」并触发 reloadPage
  {
    const toastMessages = [];
    const windowListeners = new Map();
    const restoreOfflineWin = saveGlobalProps("window");
    globalThis.window = {
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn);
      },
    };
    try {
      const states = [];
      let stateIdx = 0;
      const refs = [];
      let refIdx = 0;
      const effects = [];
      const hostScope = {
        Button: props => ({ type: "Button", props }),
        showToast: msg => toastMessages.push(msg),
        Component: class {},
        useCallback: fn => fn,
        useEffect: fn => effects.push(fn),
        useMemo: fn => fn(),
        useRef: v => {
          if (refIdx >= refs.length) refs.push({ current: v });
          return refs[refIdx++];
        },
        useState: init => {
          const slot = stateIdx++;
          if (!(slot in states)) states[slot] = typeof init === "function" ? init() : init;
          return [
            states[slot],
            next => {
              states[slot] = typeof next === "function" ? next(states[slot]) : next;
            },
          ];
        },
        __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
        __Frag: "Fragment",
      };
      const { exports: hostMod } = await loadTsxModuleInNode("apps/elves-workspace/src/workspace/lazyModuleLoader.tsx", hostScope, [
        "createDeferredModuleLoaderRegistry",
        "DeferredPageHost",
      ]);
      const reg = hostMod.createDeferredModuleLoaderRegistry({ getLocation: () => null });
      let attempts = 0;
      let reloads = 0;
      let backs = 0;
      const props = {
        cacheKey: "settings-ui-flow",
        registry: reg,
        loadModule: async retry => {
          attempts += 1;
          throw new Error(`chunk failed ${retry}`);
        },
        renderModule: () => ({ type: "Loaded" }),
        onBack: () => {
          backs += 1;
        },
        reloadPage: () => {
          reloads += 1;
        },
      };
      const renderOnce = () => {
        stateIdx = 0;
        refIdx = 0;
        effects.length = 0;
        const tree = hostMod.DeferredPageHost(props);
        for (const eff of effects) eff();
        return tree;
      };
      const findNodes = (node, pred, out = []) => {
        if (!node || typeof node !== "object") return out;
        if (Array.isArray(node)) {
          for (const item of node) findNodes(item, pred, out);
          return out;
        }
        if (pred(node)) out.push(node);
        if (node.props?.children !== undefined) findNodes(node.props.children, pred, out);
        return out;
      };

      // 首次挂载：处于 loading，window 已注册 keydown 与 elves-native-back 且实际触发 onBack
      const loadingTree = renderOnce();
      assert.equal(loadingTree.props.role, "status");
      assert.ok((windowListeners.get("keydown")?.size ?? 0) >= 1, "加载期间须注册 keydown Escape 监听");
      assert.ok((windowListeners.get("elves-native-back")?.size ?? 0) >= 1, "加载期间须注册 elves-native-back 监听");
      for (const fn of [...windowListeners.get("keydown")]) fn(makeEvent({ key: "Escape" }));
      assert.equal(backs, 1, "加载期触发 Escape 须回调 onBack");
      for (const fn of [...windowListeners.get("elves-native-back")]) fn(makeEvent({ key: undefined }));
      assert.equal(backs, 2, "加载期触发 elves-native-back 须回调 onBack");

      // 等待第 1 次失败完成
      await new Promise(r => setTimeout(r, 0));
      const err1 = renderOnce();
      assert.equal(err1.props.role, "alert");
      assert.equal(err1.props["data-exhausted"], "false");
      assert.equal(toastMessages.at(-1), "chunk failed 0");
      const buttons1 = findNodes(err1, n => typeof n.type === "function" && n.props?.type === "button");
      assert.deepEqual(
        buttons1.map(b => b.props.children.join("")),
        ["重试", "返回"],
      );

      // 点击「返回」触发 onBack
      buttons1[1].props.onClick();
      assert.equal(backs, 3);

      // 点击「重试」触发第 2 次、第 3 次失败
      buttons1[0].props.onClick();
      await new Promise(r => setTimeout(r, 0));
      const err2 = renderOnce();
      assert.equal(err2.props["data-exhausted"], "false");
      const buttons2 = findNodes(err2, n => typeof n.type === "function" && n.props?.type === "button");
      buttons2[0].props.onClick();
      await new Promise(r => setTimeout(r, 0));

      const err3 = renderOnce();
      assert.equal(err3.props["data-exhausted"], "true");
      assert.equal(toastMessages.at(-1), "页面模块多次加载失败，请刷新页面后重试。");
      const buttons3 = findNodes(err3, n => typeof n.type === "function" && n.props?.type === "button");
      assert.deepEqual(
        buttons3.map(b => b.props.children.join("")),
        ["刷新页面", "返回"],
      );
      assert.equal(attempts, 3);

      // 达上限后点击「刷新页面」调用 reloadPage，不再触发 loadModule
      buttons3[0].props.onClick();
      assert.equal(reloads, 1);
      assert.equal(attempts, 3);
    } finally {
      restoreOfflineWin();
    }
  }

  const hasBareLazyImport = (program, targetSubstr) =>
    findCalls(program, p => p === "lazy" || p === "React.lazy").some(call => {
      const hasImport = findAstNodes(call, n => n.type === "ImportExpression" && getStaticStringValue(n.source)?.includes(targetSubstr)).length > 0;
      const hasPreload = findCalls(call, "preloadSettingsModule").length > 0 && targetSubstr === "preloadSettingsModule";
      return hasImport || hasPreload;
    });

  assert.equal(hasBareLazyImport(appAst.program, "../pages/remote-access/index"), false, "WorkspaceApp 不得再用裸 React.lazy 加载远程会话页");
  assert.equal(hasBareLazyImport(appAst.program, "preloadSettingsModule"), false, "WorkspaceApp 不得再用裸 React.lazy 加载设置页");
  const appHosts = findJsxOpenings(appAst.program, "DeferredPageHost");
  assert.ok(
    appHosts.some(el => getJsxStaticAttrText(el, "cacheKey") === "remote-access"),
    "WorkspaceApp 远程会话页须经 DeferredPageHost 加载",
  );
  assert.ok(
    appHosts.some(el => getJsxStaticAttrText(el, "cacheKey") === "settings"),
    "WorkspaceApp 设置页须经 DeferredPageHost 加载",
  );

  assert.equal(hasBareLazyImport(loginAst.program, "../pages/settings/index"), false, "LoginScreen 不得再用裸 React.lazy 加载离线设置页");
  const loginSettingsHost = findJsxOpenings(loginAst.program, "DeferredPageHost").find(el => getJsxStaticAttrText(el, "cacheKey") === "settings");
  assert.ok(loginSettingsHost && getJsxAttr(loginSettingsHost, "onBack"), "LoginScreen 离线设置页须经 DeferredPageHost 加载并透传 onBack");

  assert.equal(hasBareLazyImport(registryAst.program, "../pages/remote-access/index"), false, "registry.tsx 不得再用裸 React.lazy 注册远程会话页");
  assert.equal(hasBareLazyImport(registryAst.program, "../pages/settings/index"), false, "registry.tsx 不得再用裸 React.lazy 注册设置页");
  const deferredRegistrations = findCalls(registryAst.program, "createDeferredLazyComponent");
  assert.ok(
    deferredRegistrations.some(c => getStaticStringValue(getObjProp(c.arguments?.[0], "cacheKey")?.value) === "remote-access"),
    "registry.tsx 远程会话页须经 createDeferredLazyComponent 注册",
  );
  assert.ok(
    deferredRegistrations.some(c => getStaticStringValue(getObjProp(c.arguments?.[0], "cacheKey")?.value) === "settings"),
    "registry.tsx 设置页须经 createDeferredLazyComponent 注册",
  );
});

/* ============================================================================
 * LPK-regression-tails-01：LP-0661（分支 2 尾项）与 LP-0682（分支 4 尾项）
 * ========================================================================== */

test("[LP-0661] 访问密钥保存按钮输入期不因格式校验禁用，executeSaveKey 对空或非法输入弹 Toast 拦截且合法输入 trim 后保存", async () => {
  const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
  const Button = props => ({ type: "Button", props });
  const Icon = props => ({ type: "Icon", props });
  const SecretActionInput = props => ({ type: "SecretActionInput", props });

  const { exports: cardExports } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/pages/remote-access/AuthorizedDevicesCard.tsx",
    {
      __h: h,
      __Frag: "Frag",
      Button,
      Icon,
      SecretActionInput,
      formatRemoteDateTime,
      validateAccessKey,
      REMOTE_FIELD_ERROR_CLASS: "err-cls",
      REMOTE_FIELD_HINT_CLASS: "hint-cls",
      REMOTE_FIELD_LABEL_CLASS: "label-cls",
      REMOTE_SECTION_CLASS: "sec-cls",
    },
    ["AuthorizedDevicesCard"],
  );

  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props?.children !== undefined) walk(node.props.children, pred, out);
    return out;
  };

  const baseProps = {
    credentials: { status: "ok", accessKeyConfigured: true, key: "ExistingKey123" },
    loginLocked: false,
    keyValue: "short",
    keyDirty: true,
    keyVisible: false,
    devices: [],
    busy: false,
    activeAction: "",
    onKeyValueChange: () => {},
    onKeyVisibleChange: () => {},
    onCopyKey: () => {},
    onRequestGenerateKey: () => {},
    onRequestSaveKey: () => {},
    onRequestRevokeDevice: () => {},
  };

  // 分支 1：非空且 dirty、但格式不符 8–64 位 ASCII 时，保存按钮保持可点击，输入期不置红错
  const invalidInputTree = cardExports.AuthorizedDevicesCard(baseProps);
  const saveBtnInvalid = walk(invalidInputTree, n => n.type === Button && n.props?.["aria-label"] === "保存访问密钥")[0];
  assert.ok(saveBtnInvalid, "必须渲染「保存访问密钥」按钮");
  assert.equal(saveBtnInvalid.props.disabled, false, "输入期格式不符时不得提前禁用「保存」按钮（对齐 remote-access.js:1575）");
  const secretInput = walk(invalidInputTree, n => n.type === SecretActionInput)[0];
  assert.equal(Boolean(secretInput?.props?.invalid), false, "输入期不得标红 SecretActionInput");
  const hintParagraphs = walk(invalidInputTree, n => n.type === "p" && n.props?.className === "hint-cls");
  assert.ok(
    hintParagraphs.some(p => String(p.props.children.join("")).includes("8–64 位非空格 ASCII 字符；保存后以明文存于本机。")),
    "下方提示须保持静态说明文案而非输入期行内错误",
  );

  // 分支 2：空输入/纯空白或未编辑时，保存按钮禁用
  const emptyTree = cardExports.AuthorizedDevicesCard({ ...baseProps, keyValue: "   ", keyDirty: true });
  const saveBtnEmpty = walk(emptyTree, n => n.type === Button && n.props?.["aria-label"] === "保存访问密钥")[0];
  assert.equal(saveBtnEmpty.props.disabled, true, "空/纯空白输入时「保存」按钮须禁用");
  const cleanTree = cardExports.AuthorizedDevicesCard({ ...baseProps, keyValue: "ValidKey1234", keyDirty: false });
  const saveBtnClean = walk(cleanTree, n => n.type === Button && n.props?.["aria-label"] === "保存访问密钥")[0];
  assert.equal(saveBtnClean.props.disabled, true, "未编辑（!keyDirty）时「保存」按钮须禁用");

  // 分支 3 & 4：useRemoteAccessActions.executeSaveKey 拦截空/非法输入并弹 Toast，合法输入 trim 后提交
  const toasts = [];
  const setKeyCalls = [];
  const { exports: actionsExports } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/pages/remote-access/useRemoteAccessActions.ts",
    {
      __h: h,
      __Frag: "Frag",
      showToast: (msg, opts) => toasts.push({ msg, opts }),
      useCallback: fn => fn,
      REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE: "仅限本机",
      isRemoteAccessPermissionError: () => false,
      isZrokEmail: () => false,
      isZrokToken: () => false,
      normalizeFrpConfig: v => v,
      validateAccessKey,
      validateFixedTunnelName: () => null,
      validateFrpSaveInput: () => null,
      validateRemoteAccessSettings: () => null,
      formatRemoteActionError: err => (err instanceof Error ? err.message : String(err)),
    },
    ["useRemoteAccessActions"],
  );

  const mockState = {
    refs: {
      mountedRef: { current: true },
      abortControllerRef: { current: null },
      loginLockRevisionRef: { current: 0 },
      loadedKeyValueRef: { current: "" },
      keyDirtyRef: { current: true },
    },
    settings: {},
    credentials: { status: "ok", accessKeyConfigured: true },
    loginLocked: false,
    setBusy: () => {},
    setActiveAction: () => {},
    setPermissionDenied: () => {},
    setPermissionMessage: () => {},
    setKeyDirty: () => {},
    setKeyValue: () => {},
    setKeyVisible: () => {},
    setCredentials: () => {},
    setLoginLocked: () => {},
    refresh: async () => {},
  };
  const actions = actionsExports.useRemoteAccessActions({
    adapter: {
      setKey: async key => {
        setKeyCalls.push(key);
        return { status: "ok", key, loginLocked: false };
      },
    },
    state: mockState,
  });

  for (const badKey of ["", "   ", "short", "has space!", "中文访问密钥1234"]) {
    await actions.executeSaveKey(badKey);
  }
  assert.equal(setKeyCalls.length, 0, "空输入或不符合 8–64 位非空格 ASCII 的密钥不得发起 setKey 请求");
  assert.equal(toasts.length, 5, "每次非法保存尝试都必须弹出错误 Toast");
  for (const t of toasts) {
    assert.equal(t.msg, "密钥需为 8–64 个非空格 ASCII 字符。", "非法访问密钥保存提示文案须与 6072e9be6 一致");
    assert.equal(t.opts?.variant, "danger");
  }

  await actions.executeSaveKey("  ValidKey1234  ");
  assert.deepEqual(setKeyCalls, ["ValidKey1234"], "合法访问密钥须 trim 后提交 setKey");
});

test("[LP-0682] PC 侧边新建终态未知解除锁定按钮具备完整 aria-label 并触发 onConfirmClear", async () => {
  const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
  const Button = props => ({ type: "Button", props });
  const Icon = props => ({ type: "Icon", props });
  const Spinner = props => ({ type: "Spinner", props });
  const StateBlock = props => ({ type: "StateBlock", props });
  const StateStage = props => ({ type: "StateStage", props });
  const noop = () => null;

  const { exports: viewExports } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/workspace/reader/ReaderExtensionViews.tsx",
    {
      __h: h,
      __Frag: "Frag",
      Badge: noop,
      Button,
      Icon,
      Segmented: noop,
      SkeletonBox: noop,
      SkeletonLine: noop,
      Spinner,
      StateBlock,
      StateStage,
      cn: (...parts) => parts.filter(Boolean).join(" "),
      copyClipboardText: async () => true,
      useEffect: () => {},
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [v, () => {}],
      formatDateTime: () => "",
      SubagentAvatarIcon: noop,
      resolveReaderTaskViewActions: () => ({}),
      computeLiveElapsedMs: () => 0,
      formatSubagentStatusText: () => "",
      resolveSideThreadStatusBadge: () => null,
      sortSubagentsByRecent: arr => arr,
      formatDurationCompact: () => "",
    },
    ["SideCreationStatusView"],
  );

  const findStateBlock = tree => {
    const queue = [tree];
    while (queue.length > 0) {
      const node = queue.shift();
      if (!node || typeof node !== "object") continue;
      if (node.type === StateBlock) return node;
      if (Array.isArray(node.props?.children)) queue.push(...node.props.children);
    }
    return null;
  };

  // 分支 1：终态未知时渲染「已核对，解除锁定」按钮，携带精确 aria-label 并触发 onConfirmClear(requestId)
  const cleared = [];
  const terminalTree = viewExports.SideCreationStatusView({
    tab: {
      id: "side-creation:req-pc-1",
      kind: "side-creation",
      sideCreationData: { requestId: "req-pc-1", unknown: true, terminalUnknown: true, message: "" },
    },
    onConfirmClear: requestId => cleared.push(requestId),
  });
  const terminalBlock = findStateBlock(terminalTree);
  assert.ok(terminalBlock, "SideCreationStatusView 必须渲染 StateBlock");
  const unlockBtn = terminalBlock.props.actions;
  assert.ok(unlockBtn && unlockBtn.type === Button, "终态未知必须渲染解除锁定按钮");
  assert.equal(unlockBtn.props.children.join(""), "已核对，解除锁定");
  assert.equal(
    unlockBtn.props["aria-label"],
    "确认已核对关联会话列表并解除新建锁定",
    "PC 解除锁定按钮 aria-label 须与 6072e9be6（related.js:928 / reader-tabs.js:45）一致",
  );
  unlockBtn.props.onClick();
  assert.deepEqual(cleared, ["req-pc-1"], "点击解除锁定按钮必须回传原 requestId");

  // 分支 2：非终态未知与创建中不渲染解除锁定按钮
  const nonTerminalBlock = findStateBlock(
    viewExports.SideCreationStatusView({
      tab: { id: "side-creation:req-pc-2", kind: "side-creation", sideCreationData: { requestId: "req-pc-2", unknown: true, terminalUnknown: false } },
      onConfirmClear: () => {},
    }),
  );
  assert.equal(nonTerminalBlock?.props.actions, undefined, "非终态未知不得提前显示解除锁定按钮");

  const pendingBlock = findStateBlock(
    viewExports.SideCreationStatusView({
      tab: { id: "side-creation:req-pc-3", kind: "side-creation", sideCreationData: { requestId: "req-pc-3", unknown: false, terminalUnknown: false } },
      onConfirmClear: () => {},
    }),
  );
  assert.equal(pendingBlock?.props.actions, undefined, "创建中状态不得显示解除锁定按钮");
});

// 旧用例：temp/logic-parity/ref/scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:6505（光照滑块仅在自动主题下显示，5至40可保存并在切换模式后保留）
test("[LP-0428] 外观页光照阈值初始同步已缓存环境光读数、Android/PC 平台分流、滑块边界与系统主题/高对比度/背景图监听", async () => {
  const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
  const applyMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js")).href);
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/runtimeBridge.ts");
  const modelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/appearanceModel.ts");

  // 1) apply.js 桥接与 runtimeBridge 均须暴露 getAmbientLightStatus，实时读取 theme.js 缓存的 ambientLightStatus
  const runtimeBridge = applyMod.createAppearanceRuntimeBridge();
  assert.equal(typeof runtimeBridge.getAmbientLightStatus, "function", "createAppearanceRuntimeBridge 必须暴露 getAmbientLightStatus");
  const noopBridge = bridgeMod.createNoopSettingsRuntimeBridge();
  assert.equal(typeof noopBridge.appearance.getAmbientLightStatus, "function", "createNoopSettingsRuntimeBridge 必须提供 getAmbientLightStatus");
  assert.deepEqual(noopBridge.appearance.getAmbientLightStatus(), { supported: false, lux: null });

  const prevAmbient = { ...themeMod.ambientLightStatus };
  try {
    themeMod.setAmbientLightStatus({ supported: true, lux: 26.544523, sampleAgeMs: 120 });
    assert.deepEqual(runtimeBridge.getAmbientLightStatus(), { supported: true, lux: 26.544523, sampleAgeMs: 120 });
  } finally {
    themeMod.setAmbientLightStatus(prevAmbient);
  }

  // 2) ThemeModeCards：Android 自动模式首次渲染立即读取已缓存环境光读数（不再先闪显 "-- lux"），并响应后续推送与滑块拖动
  const stateSlots = [];
  let stateCursor = 0;
  const effectCleanups = [];
  let effectCursor = 0;
  const SettingRowStub = props => ({ type: "SettingRow", props });
  const SettingsCardStub = props => ({ type: "SettingsCard", props });
  const { exports: themeCardsMod } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/pages/settings/appearance/ThemeModeCards.tsx",
    {
      cn: (...a) => a.filter(Boolean).join(" "),
      useState: initial => {
        const idx = stateCursor++;
        if (!(idx in stateSlots)) {
          stateSlots[idx] = typeof initial === "function" ? initial() : initial;
        }
        return [
          stateSlots[idx],
          next => {
            stateSlots[idx] = typeof next === "function" ? next(stateSlots[idx]) : next;
          },
        ];
      },
      useEffect: fn => {
        const idx = effectCursor++;
        effectCleanups[idx]?.();
        effectCleanups[idx] = fn() || null;
      },
      APPEARANCE_BOUNDS: modelMod.APPEARANCE_BOUNDS,
      clampAutomaticThemeLightLux: modelMod.clampAutomaticThemeLightLux,
      SettingRow: SettingRowStub,
      SettingsCard: SettingsCardStub,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    ["ThemeModeCards"],
  );

  const findNodes = (root, predicate, acc = []) => {
    if (!root || typeof root !== "object") return acc;
    if (predicate(root)) acc.push(root);
    const children = root.props?.children;
    if (Array.isArray(children)) {
      for (const child of children) findNodes(child, predicate, acc);
    } else if (children && typeof children === "object") {
      findNodes(children, predicate, acc);
    }
    if (root.props?.control && typeof root.props.control === "object") {
      findNodes(root.props.control, predicate, acc);
    }
    return acc;
  };

  let ambientCache = { supported: true, lux: 26.544523 };
  let ambientListener = null;
  let updatedCount = 0;
  const androidBridge = bridgeMod.createNoopSettingsRuntimeBridge({
    platform: { isAndroidContainer: true },
    appearance: {
      getAmbientLightStatus: () => ({ ...ambientCache }),
      subscribeAndroidAmbientLight: listener => {
        ambientListener = listener;
        return () => {
          if (ambientListener === listener) ambientListener = null;
        };
      },
    },
  });
  androidBridge.appearance.setAppearanceThemeMode("auto");
  androidBridge.appearance.setAutomaticThemeLightLux(10);

  // 2a) Android 自动模式打开外观页：首次渲染立即读到 26.54 lux，不闪显 "-- lux"
  stateSlots.length = 0;
  const renderAndroid = () => {
    stateCursor = 0;
    effectCursor = 0;
    return themeCardsMod.ThemeModeCards({
      bridge: androidBridge,
      appearanceState: androidBridge.appearance.getState(),
      onAppearanceUpdated: () => {
        updatedCount += 1;
      },
    });
  };
  let tree = renderAndroid();
  let rows = findNodes(tree, n => n.type === SettingRowStub);
  assert.equal(rows.length, 2, "Android 自动模式必须渲染主题模式行与光照阈值行");
  let luxRow = rows[1];
  assert.equal(luxRow.props.title, "光照阈值");
  assert.equal(luxRow.props.description, "光线达到此数值后切换为浅色，当前 26.54 lux", "首次挂载须直接展示缓存光照，不得先闪显 -- lux");
  const rangeInput = findNodes(luxRow, n => n.type === "input")[0];
  const outputNode = findNodes(luxRow, n => n.type === "output")[0];
  assert.equal(rangeInput.props.id, "appearance-auto-light-lux");
  assert.equal(rangeInput.props.min, 5);
  assert.equal(rangeInput.props.max, 40);
  assert.equal(rangeInput.props.step, 1);
  assert.equal(rangeInput.props.value, 10);
  assert.equal(rangeInput.props["aria-label"], "切换浅色的光照阈值");
  assert.equal(rangeInput.props.style["--range-fill"], `${(5 / 35) * 100}%`);
  assert.equal(outputNode.props.htmlFor, "appearance-auto-light-lux");
  assert.equal(outputNode.props.children.join(""), "10 lux");
  assert.equal(luxRow.props.stackOnNarrow, true, "光照阈值行在手机窄屏须上下堆叠，对齐基线 .appearance-mode-card .appearance-field");
  assert.equal(luxRow.props.controlClassName, "max-[760px]:justify-end", "光照阈值滑块组在手机窄屏须靠右对齐");
  assert.match(String(outputNode.props.className ?? ""), /\bwhitespace-nowrap\b/, "光照阈值读数 output 须禁止换行");

  // 2b) 传感器实时读数格式化（两位小数 / 0 / null 不伪装 0 lux）且不覆盖滑块阈值
  for (const [lux, displayed] of [
    [26.544523, "26.54"],
    [79.308532, "79.31"],
    [0, "0"],
    [null, "--"],
  ]) {
    ambientCache = { supported: lux !== null, lux };
    ambientListener?.({ supported: lux !== null, lux });
    tree = renderAndroid();
    luxRow = findNodes(tree, n => n.type === SettingRowStub)[1];
    assert.equal(luxRow.props.description, `光线达到此数值后切换为浅色，当前 ${displayed} lux`);
    assert.equal(findNodes(luxRow, n => n.type === "input")[0].props.value, 10, "实时光照不能覆盖设置的切换阈值");
  }

  // 2c) 拖动滑块至边界 5 / 40 并验证手动模式隐藏后切回自动保留阈值
  for (const value of [5, 40]) {
    const inputNow = findNodes(renderAndroid(), n => n.type === "input")[0];
    inputNow.props.onChange({ target: { value: String(value) } });
    tree = renderAndroid();
    luxRow = findNodes(tree, n => n.type === SettingRowStub)[1];
    const nextInput = findNodes(luxRow, n => n.type === "input")[0];
    const nextOutput = findNodes(luxRow, n => n.type === "output")[0];
    assert.equal(nextOutput.props.children.join(""), `${value} lux`);
    assert.equal(androidBridge.appearance.currentAutomaticThemeLightLux(), value);
    assert.equal(nextInput.props.style["--range-fill"], value === 5 ? "0%" : "100%");
  }
  assert.ok(updatedCount >= 2);
  androidBridge.appearance.setAppearanceThemeMode("manual", { theme: "dark" });
  assert.equal(findNodes(renderAndroid(), n => n.type === SettingRowStub).length, 1, "手动模式必须隐藏光照阈值行");
  assert.equal(androidBridge.appearance.currentAutomaticThemeLightLux(), 40, "切换手动模式后必须保留光照阈值");
  androidBridge.appearance.setAppearanceThemeMode("auto");
  assert.equal(findNodes(renderAndroid(), n => n.type === "input")[0].props.value, 40, "切回自动模式必须恢复保存的阈值");

  // 2d) 非 Android 端（桌面 / 手机网页 / Windows 客户端）自动模式下不挂载光照阈值行
  stateSlots.length = 0;
  stateCursor = 0;
  effectCursor = 0;
  let nonAndroidSubscribed = false;
  const pcBridge = bridgeMod.createNoopSettingsRuntimeBridge({
    platform: { isAndroidContainer: false, isDesktopClient: true },
    appearance: {
      getAmbientLightStatus: () => ({ supported: true, lux: 33 }),
      subscribeAndroidAmbientLight: () => {
        nonAndroidSubscribed = true;
        return () => {};
      },
    },
  });
  pcBridge.appearance.setAppearanceThemeMode("auto");
  const pcTree = themeCardsMod.ThemeModeCards({
    bridge: pcBridge,
    appearanceState: pcBridge.appearance.getState(),
    onAppearanceUpdated: () => {},
  });
  assert.equal(findNodes(pcTree, n => n.type === SettingRowStub).length, 1, "非 Android 端即使自动模式也不得挂载光照阈值行");
  assert.equal(nonAndroidSubscribed, false, "非 Android 端不得订阅 Android 环境光传感器");
  for (const cleanup of effectCleanups) cleanup?.();

  // 3) apply.js 保留远程背景图片 load 同步、系统主题与高对比度 prefers-contrast: more 监听
  const applySrc = readFileSync(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js"), "utf8");
  assert.match(applySrc, /image\.addEventListener\("load",\s*\(\)\s*=>\s*syncCurrentAndroidSystemBars\(\)\)/, "背景图 load 事件须重新同步 Android 系统栏");
  assert.match(applySrc, /matchMedia\("\(prefers-color-scheme: dark\)"\)/, "非 Android 自动主题须监听 prefers-color-scheme");
  assert.match(applySrc, /addEventListener\("elves-system-theme-change"/, "桌面客户端须额外监听 elves-system-theme-change");
  assert.match(applySrc, /matchMedia\("\(prefers-contrast: more\)"\)/, "全端须监听 prefers-contrast: more 自动重应用主题");
});

// 旧用例：temp/logic-parity/ref/scripts/harness-ui-state/13-context-menu-live-store.case.mjs:2275-2481（方案 B 统一右键与复制菜单）
test("[LP-0831] 全局文本右键菜单、#prompt 富文本剪切/复制/粘贴/全选钩子、剪贴板图片/CF_HDROP 粘贴与 WorkspaceApp getQuoteAction", async () => {
  const clipboardMod = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");
  const contextMenuUtilsMod = await importWorkspaceModule("packages/elves-ui/src/components/contextMenuUtils.ts");
  const { exports: textMenuMod } = await loadTsxModuleInNode(
    "packages/elves-ui/src/components/TextContextMenu.tsx",
    {
      useEffect: () => {},
      useState: v => [typeof v === "function" ? v() : v, () => {}],
      createRoot: () => ({ render() {}, unmount() {} }),
      copyImage: clipboardMod.copyImage,
      copyRichContent: clipboardMod.copyRichContent,
      copyText: clipboardMod.copyText,
      readClipboardText: clipboardMod.readClipboardText,
      serializeRichSkillSelection: clipboardMod.serializeRichSkillSelection,
      Icon: props => ({ type: "Icon", props }),
      showToast: () => {},
      ContextMenu: props => ({ type: "ContextMenu", props }),
      COMPACT_CONTEXT_MENU_MIN_WIDTH: contextMenuUtilsMod.COMPACT_CONTEXT_MENU_MIN_WIDTH,
      platformContextShortcuts: contextMenuUtilsMod.platformContextShortcuts,
      shouldYieldToNativeTouchMenu: contextMenuUtilsMod.shouldYieldToNativeTouchMenu,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    ["installTextContextMenu"],
  );
  const pmBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const composerAttachmentsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachments.ts");
  const composerAutocompleteMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
  const composerFileMentionsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const localInputsBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  const composerRulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const { exports: handlersMod } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/workspace/conversation/usePromptComposerHandlers.ts",
    {
      showToast: () => {},
      readClipboardContent: clipboardMod.readClipboardContent,
      useCallback: fn => fn,
      useEffect: () => {},
      useId: () => "uid",
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, () => {}],
      evaluateSlashSuppression: composerRulesMod.evaluateSlashSuppression,
      parsePastedCodexSkills: composerRulesMod.parsePastedCodexSkills,
      parsePastedInlineMentionsFromHtml: composerRulesMod.parsePastedInlineMentionsFromHtml,
      recordSlashSuppression: composerRulesMod.recordSlashSuppression,
      useStagedImageAutoInline: () => "",
      buildFlattenedAutocompleteEntries: () => ({ flat: [] }),
      getAutocompleteOptionId: composerFileMentionsMod.getAutocompleteOptionId,
      captureDropAttachmentsSync: composerAttachmentsMod.captureDropAttachmentsSync,
      classifyLocalInputsBatch: composerAttachmentsMod.classifyLocalInputsBatch,
      dispatchDropAttachments: composerAttachmentsMod.dispatchDropAttachments,
      foldPastedTextAsync: composerAttachmentsMod.foldPastedTextAsync,
      PASTED_TEXT_FOLD_THRESHOLD_CHARS: composerAttachmentsMod.PASTED_TEXT_FOLD_THRESHOLD_CHARS,
      hasTransferFiles: composerAttachmentsMod.hasTransferFiles,
      readImageFilesBatch: composerAttachmentsMod.readImageFilesBatch,
      applyInlineTriggerReplacement: composerAutocompleteMod.applyInlineTriggerReplacement,
      buildEscapedMenuSuppressionEntry: composerAutocompleteMod.buildEscapedMenuSuppressionEntry,
      evaluateEscapedMenuSuppression: composerAutocompleteMod.evaluateEscapedMenuSuppression,
      readAtQuery: composerAutocompleteMod.readAtQuery,
      readSlashQuery: composerAutocompleteMod.readSlashQuery,
      MAX_FILE_MENTIONS: composerFileMentionsMod.MAX_FILE_MENTIONS,
      MAX_INLINE_QUOTES: composerFileMentionsMod.MAX_INLINE_QUOTES,
      formatFileMentionToken: composerFileMentionsMod.formatFileMentionToken,
      getDesktopLocalInputsBridge: localInputsBridgeMod.getDesktopLocalInputsBridge,
      isImageInputFile: localInputsBridgeMod.isImageInputFile,
      pickDesktopLocalInputs: localInputsBridgeMod.pickDesktopLocalInputs,
      createScopedAttachmentSignal: sessionSignal => {
        const ctrl = new AbortController();
        if (sessionSignal?.aborted) ctrl.abort();
        const onAbort = () => ctrl.abort();
        sessionSignal?.addEventListener?.("abort", onAbort, { once: true });
        return { signal: ctrl.signal, isAuthCurrent: () => !ctrl.signal.aborted, dispose: () => sessionSignal?.removeEventListener?.("abort", onAbort) };
      },
      resolveActiveAttachmentSignal: ref => {
        if (!ref.current || ref.current.signal.aborted) ref.current = new AbortController();
        return ref.current.signal;
      },
      getMountedProseMirrorRuntime: pmBridgeMod.getMountedProseMirrorRuntime,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    ["createLocalPasteCoordinator"],
  );

  const restoreContextMenuGlobals = saveGlobalProps(
    "window",
    "document",
    "navigator",
    "Event",
    "InputEvent",
    "ClipboardItem",
    "FileReader",
    "createImageBitmap",
  );

  const setGlobalProp = (name, value) => {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };

  try {
    // Part A：迁移旧用例 13-context-menu-live-store.case.mjs:2275-2481 至 @elves/ui installTextContextMenu
    const listeners = new Map();
    const fakeRoot = {
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: type => listeners.delete(type),
    };
    const notices = [];
    const copiedTexts = [];
    let desktopFlag = true;
    let androidFlag = false;
    let platformName = "Win32";
    let clipboardCopyOk = true;
    let clipboardReadText = "line1\r\nline2";
    let clipboardReadReject = false;
    let selectionState = null;
    let openedMenu = null;
    let closedCount = 0;
    let quoteActionResult = null;

    class FakeEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.bubbles = Boolean(init.bubbles);
      }
    }
    class FakeInputEvent extends FakeEvent {
      constructor(type, init = {}) {
        super(type, init);
        this.inputType = init.inputType || "";
      }
    }

    setGlobalProp("Event", FakeEvent);
    setGlobalProp("InputEvent", FakeInputEvent);
    setGlobalProp("navigator", {
      get platform() {
        return platformName;
      },
      userAgent: "",
      clipboard: {
        writeText: async text => {
          if (!clipboardCopyOk) throw new Error("copy blocked");
          copiedTexts.push(text);
        },
        readText: async () => {
          if (clipboardReadReject) throw new Error("read denied");
          return clipboardReadText;
        },
      },
    });
    setGlobalProp("document", {
      body: { append() {} },
      documentElement: { dataset: {} },
      dispatchEvent() {},
      execCommand: () => false,
    });
    setGlobalProp("window", {
      getSelection: () => selectionState,
      matchMedia: () => ({ matches: false }),
      innerWidth: 1280,
      innerHeight: 800,
    });

    const disposeMenu = textMenuMod.installTextContextMenu({
      root: fakeRoot,
      isDesktopClient: () => desktopFlag,
      isAndroidContainer: () => androidFlag,
      getQuoteAction: ctx => (typeof quoteActionResult === "function" ? quoteActionResult(ctx) : quoteActionResult),
      notify: (msg, isError) => notices.push({ msg, isError }),
      onOpenMenu: req => {
        openedMenu = req;
      },
      onCloseMenu: () => {
        openedMenu = null;
        closedCount += 1;
      },
    });

    const dispatchContext = event => {
      openedMenu = null;
      const ev = {
        defaultPrevented: false,
        clientX: 120,
        clientY: 80,
        pointerType: "mouse",
        button: 2,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...event,
      };
      listeners.get("contextmenu")(ev);
      return ev;
    };

    // A1) 正文选区命中坐标弹出方案 B「引用到输入框」+「复制 Ctrl+C」，未命中空白关闭旧弹层且桌面端屏蔽原生菜单
    const paragraph = {
      nodeType: 1,
      tagName: "P",
      isConnected: true,
      closest: () => null,
      getBoundingClientRect: () => ({ left: 100, top: 60, right: 400, bottom: 100, width: 300, height: 40 }),
    };
    selectionState = {
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "Elves 选中正文",
      getRangeAt: () => ({
        commonAncestorContainer: paragraph,
        startContainer: paragraph,
        endContainer: paragraph,
        getClientRects: () => [{ left: 100, top: 70, right: 220, bottom: 92, width: 120, height: 22 }],
      }),
    };
    let quotedTriggered = false;
    quoteActionResult = {
      label: "引用到输入框",
      action: () => {
        quotedTriggered = true;
      },
    };
    const evSelected = dispatchContext({ target: paragraph, clientX: 150, clientY: 82 });
    assert.equal(evSelected.defaultPrevented, true);
    assert.ok(openedMenu, "选区内右键应弹出 HTML 文本操作菜单");
    assert.equal(openedMenu.minWidth, 112);
    assert.deepEqual(
      openedMenu.items.map(o => [o.id, o.label, o.shortcut ?? ""]),
      [
        ["quote", "引用到输入框", ""],
        ["copy", "复制", "Ctrl+C"],
      ],
    );
    openedMenu.items[0].onSelect();
    assert.equal(quotedTriggered, true, "点击引用菜单项必须执行 getQuoteAction.action");
    openedMenu.items[1].onSelect();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(copiedTexts.at(-1), "Elves 选中正文");

    // 空白处右键关闭已有弹层且桌面端屏蔽原生菜单
    const beforeClose = closedCount;
    const evBlank = dispatchContext({ target: paragraph, clientX: 500, clientY: 300 });
    assert.equal(openedMenu, null, "选区外空白处右键不应弹出复制菜单");
    assert.equal(closedCount, beforeClose + 1, "空白处右键应关闭先前弹层");
    assert.equal(evBlank.defaultPrevented, true, "桌面端空白处右键须屏蔽原生菜单");

    // A2) 业务已消费、已打开弹层内部、Android、触屏长按均不被接管
    dispatchContext({ target: paragraph, clientX: 150, clientY: 82, defaultPrevented: true });
    assert.equal(openedMenu, null, "业务已消费的 contextmenu 不得被全局菜单覆盖");
    const insidePopupNode = { nodeType: 1, tagName: "BUTTON", closest: sel => (sel.includes(".ui-popup") ? {} : null) };
    dispatchContext({ target: insidePopupNode, clientX: 150, clientY: 82 });
    assert.equal(openedMenu, null, "已打开弹层内部不得嵌套打开新菜单");
    androidFlag = true;
    const evAndroid = dispatchContext({ target: paragraph, clientX: 150, clientY: 82 });
    assert.equal(openedMenu, null);
    assert.equal(evAndroid.defaultPrevented, false, "Android 容器保留系统原生选字菜单");
    androidFlag = false;
    const evTouch = dispatchContext({ target: paragraph, clientX: 150, clientY: 82, pointerType: "touch" });
    assert.equal(openedMenu, null);
    assert.equal(evTouch.defaultPrevented, false, "触屏长按保留系统原生选字菜单");

    // A3) 普通 <input>：macOS ⌘ 快捷键、复制失败剪切不删词、复制成功剪切删词、单行去换行、全选、密码框禁用、读取失败提示
    const inputEvents = [];
    const textInput = {
      nodeType: 1,
      tagName: "INPUT",
      type: "text",
      value: "hello world",
      selectionStart: 0,
      selectionEnd: 5,
      readOnly: false,
      disabled: false,
      isConnected: true,
      closest(sel) {
        return sel.includes("input") ? this : null;
      },
      getBoundingClientRect: () => ({ left: 20, top: 20, right: 220, bottom: 56, width: 200, height: 36 }),
      focus() {},
      setSelectionRange(s, e) {
        this.selectionStart = s;
        this.selectionEnd = e;
      },
      setRangeText(rep, s, e, mode) {
        this.value = this.value.slice(0, s) + rep + this.value.slice(e);
        const pos = mode === "start" ? s : s + rep.length;
        this.selectionStart = this.selectionEnd = pos;
      },
      select() {
        this.selectionStart = 0;
        this.selectionEnd = this.value.length;
      },
      dispatchEvent(ev) {
        inputEvents.push(ev);
      },
    };
    platformName = "MacIntel";
    dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
    assert.deepEqual(
      openedMenu.items.map(o => [o.label, o.shortcut, Boolean(o.disabled), Boolean(o.separatorBefore)]),
      [
        ["剪切", "⌘X", false, false],
        ["复制", "⌘C", false, false],
        ["粘贴", "⌘V", false, false],
        ["全选", "⌘A", false, true],
      ],
    );
    clipboardCopyOk = false;
    openedMenu.items[0].onSelect();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(textInput.value, "hello world", "剪贴板写入失败时剪切必须保留原文本");
    clipboardCopyOk = true;
    openedMenu.items[0].onSelect();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(textInput.value, " world");
    assert.equal(inputEvents.at(-1).inputType, "deleteByCut");
    dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
    openedMenu.items[2].onSelect();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(textInput.value, "line1line2 world", "单行 input 粘贴应去除换行符");
    assert.equal(inputEvents.at(-1).inputType, "insertFromPaste");
    openedMenu.items[3].onSelect();
    assert.equal(textInput.selectionStart, 0);
    assert.equal(textInput.selectionEnd, textInput.value.length);
    textInput.type = "password";
    platformName = "Win32";
    dispatchContext({ target: textInput, clientX: 60, clientY: 40 });
    assert.equal(openedMenu.items[0].disabled, true, "密码框禁止剪切");
    assert.equal(openedMenu.items[1].disabled, true, "密码框禁止复制");
    assert.equal(openedMenu.items[2].disabled, false, "密码框允许粘贴");
    clipboardReadReject = true;
    openedMenu.items[2].onSelect();
    await new Promise(r => setTimeout(r, 0));
    assert.match(notices.at(-1).msg, /Ctrl\+V/);
    disposeMenu();

    // Part B：#prompt（ProseMirror 宿主）挂载 handleContextMenuCopy / Cut / captureSelectionRange / selectAllContent / setRangeText / focusForContextMenu
    const richWrites = [];
    const plainWrites = [];
    let allowCopy = true;
    class FakeClipboardItem {
      constructor(map) {
        this.map = map;
        this.types = Object.keys(map);
      }
      async getType(type) {
        return this.map[type];
      }
    }
    setGlobalProp("ClipboardItem", FakeClipboardItem);
    setGlobalProp("navigator", {
      platform: "Win32",
      userAgent: "",
      clipboard: {
        write: async items => {
          if (!allowCopy) throw new Error("write denied");
          richWrites.push(items);
        },
        writeText: async text => {
          if (!allowCopy) throw new Error("writeText denied");
          plainWrites.push(text);
        },
      },
    });

    let docText = "hello skill world";
    let docSkills = [{ name: "demo", path: "/skills/demo/SKILL.md", _offset: 6 }];
    let selFrom = 1;
    let selTo = 12;
    let focusCount = 0;
    let closeHistoryCount = 0;
    const dispatchedTrs = [];
    const createMockDoc = () => ({
      content: { size: docText.length + 2 },
      textBetween: (from, to) => docText.slice(Math.max(0, from - 1), Math.max(0, to - 1)),
    });
    const fakeSelCtor = {
      create: (_doc, from, to = from) => ({ from, to, empty: from === to, constructor: fakeSelCtor }),
    };
    const mockView = {
      isDestroyed: false,
      composing: false,
      hasFocus: () => false,
      focus: () => {
        focusCount += 1;
      },
      destroy: () => {
        mockView.isDestroyed = true;
      },
      dispatch: tr => {
        dispatchedTrs.push(tr);
        if (tr.replaced) {
          const { from, to, text } = tr.replaced;
          const s = Math.max(0, from - 1);
          const e = Math.max(s, to - 1);
          docText = docText.slice(0, s) + text + docText.slice(e);
          selFrom = selTo = s + text.length + 1;
        }
        if (tr.selection) {
          selFrom = tr.selection.from;
          selTo = tr.selection.to;
        }
      },
      get state() {
        const doc = createMockDoc();
        return {
          doc,
          selection: { from: selFrom, to: selTo, empty: selFrom === selTo, constructor: fakeSelCtor },
          get tr() {
            const trObj = {
              doc,
              metas: {},
              replaced: null,
              selection: null,
              mapping: { map: pos => pos },
              replaceRange(from, to, slice) {
                this.replaced = { from, to, text: typeof slice === "string" ? slice : String(slice?.text ?? "") };
                return this;
              },
              setSelection(sel) {
                this.selection = sel;
                return this;
              },
              setMeta(k, v) {
                this.metas[k] = v;
                return this;
              },
              scrollIntoView() {
                return this;
              },
            };
            return trObj;
          },
        };
      },
    };
    let serializedMode = "rich";
    const fakePmModule = {
      mountProseMirrorPrompt: () => ({
        view: mockView,
        getDisabled: () => false,
        setDisabled() {},
        syncEditable() {},
        resetState() {},
        undo: () => false,
        redo: () => false,
        closeHistoryGroup: () => {
          closeHistoryCount += 1;
        },
        destroy: () => {
          mockView.isDestroyed = true;
        },
      }),
      buildDocFromParts: (text = "", skills = []) => ({ text, skills }),
      extractStateFromDoc: () => ({
        text: docText,
        skills: docSkills,
        fileMentions: [],
        inlineQuotes: [],
        hasGoal: false,
        scheduledAtMs: null,
      }),
      docToPlainText: () => docText,
      pmPosToPlainOffset: (_doc, pos) => Math.max(0, Math.min(docText.length, pos - 1)),
      plainOffsetToPmPos: (_doc, offset) => offset + 1,
      clampInlinePos: (doc, pos) => Math.max(1, Math.min(doc.content.size - 1, pos)),
      resolvePmDocRange: (_el, rangeOverride, opts) => {
        const from = Number.isInteger(rangeOverride?.pmFrom) ? rangeOverride.pmFrom : selFrom;
        const to = Number.isInteger(rangeOverride?.pmTo) ? rangeOverride.pmTo : selTo;
        if (opts?.requireNonCollapsed && to <= from) return null;
        return { from, to };
      },
      serializePmRangeForClipboard: (_doc, from, to) => {
        if (to <= from) return null;
        if (serializedMode === "rich") {
          return {
            plain: "hello [$demo](/skills/demo/SKILL.md)",
            html: '<span data-elves-skill="1" data-skill-name="demo" data-skill-path="/skills/demo/SKILL.md">demo</span>',
            plainOnly: false,
          };
        }
        if (serializedMode === "badgeOnly") {
          return { plain: "", html: null, plainOnly: true };
        }
        return { plain: "lineA\nlineB", html: null, plainOnly: true };
      },
      buildPlainTextSlice: text => ({ text }),
      insertPmSkillAtSlash: () => null,
      insertPmFileMentionAtCaret: () => null,
      insertPmInlineQuoteAtCaret: () => null,
      removePmInlineQuoteById: () => false,
    };

    const hostListeners = new Map();
    const pmHost = {
      nodeType: 1,
      tagName: "DIV",
      isConnected: true,
      dataset: {},
      attributes: new Map([["contenteditable", "true"]]),
      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      },
      removeAttribute(k) {
        this.attributes.delete(k);
      },
      closest: () => null,
      contains: () => false,
      addEventListener: (t, fn) => hostListeners.set(t, fn),
      removeEventListener: t => hostListeners.delete(t),
      focus() {},
      blur() {},
    };

    const bridge = pmBridgeMod.createProseMirrorPromptBridge(fakePmModule);
    const editorHandle = bridge.createPromptEditor({
      element: pmHost,
      placeholder: "输入消息",
      readOnly: false,
      disabled: false,
      allowSkills: true,
      allowedSkillBackend: "codex",
      initialSnapshot: { text: docText, skills: docSkills, fileMentions: [], inlineQuotes: [], hasGoal: false, scheduledAtMs: null },
      onDocChanged() {},
    });

    assert.equal(typeof pmHost.captureSelectionRange, "function", "ProseMirror 宿主必须挂载 captureSelectionRange");
    assert.equal(typeof pmHost.focusForContextMenu, "function", "ProseMirror 宿主必须挂载 focusForContextMenu");
    assert.equal(typeof pmHost.selectAllContent, "function", "ProseMirror 宿主必须挂载 selectAllContent");
    assert.equal(typeof pmHost.setRangeText, "function", "ProseMirror 宿主必须挂载 setRangeText");
    assert.equal(typeof pmHost.handleContextMenuCopy, "function", "ProseMirror 宿主必须挂载 handleContextMenuCopy");
    assert.equal(typeof pmHost.handleContextMenuCut, "function", "ProseMirror 宿主必须挂载 handleContextMenuCut");
    assert.deepEqual(pmHost.captureSelectionRange(), { pmFrom: 1, pmTo: 12, collapsed: false });

    // B1) 富文本芯片复制走 copyRichContent；仅选前置徽章不覆写剪贴板；多行纯文本按单换行复制
    serializedMode = "rich";
    assert.deepEqual(await pmHost.handleContextMenuCopy({ snapshot: { pmRange: { pmFrom: 1, pmTo: 12 } } }), { handled: true });
    assert.equal(richWrites.length, 1, "含富文本芯片选区复制必须写入富文本 HTML + plain");

    const plainBeforeBadge = plainWrites.length;
    const richBeforeBadge = richWrites.length;
    serializedMode = "badgeOnly";
    assert.deepEqual(await pmHost.handleContextMenuCopy({ snapshot: { pmRange: { pmFrom: 1, pmTo: 2 } } }), { handled: true });
    assert.equal(plainWrites.length, plainBeforeBadge, "仅选中前置 Goal/Scheduled 徽章时不得覆写剪贴板");
    assert.equal(richWrites.length, richBeforeBadge);

    serializedMode = "plain";
    assert.deepEqual(await pmHost.handleContextMenuCopy({ snapshot: { pmRange: { pmFrom: 1, pmTo: 12 } } }), { handled: true });
    assert.equal(plainWrites.at(-1), "lineA\nlineB", "多行纯文本复制须保持单换行");

    // B2) 剪切：写入失败不删词；跨 await 内容变更中止删词；正常剪切单事务删词并记录 deleteByCut 与独立历史组
    serializedMode = "rich";
    allowCopy = false;
    await pmHost.handleContextMenuCut({ snapshot: { pmRange: { pmFrom: 1, pmTo: 7 } } });
    assert.equal(docText, "hello skill world", "剪贴板写入失败时剪切不得删除编辑器内容");

    allowCopy = true;
    // 跨 await 期间内容被改写，必须取消删除
    const origWrite = globalThis.navigator.clipboard.write;
    globalThis.navigator.clipboard.write = async items => {
      await origWrite(items);
      docText = "mutated during await";
    };
    await pmHost.handleContextMenuCut({ snapshot: { pmRange: { pmFrom: 1, pmTo: 7 } } });
    assert.equal(docText, "mutated during await", "跨 await 文档被修改时剪切不得继续删除");
    globalThis.navigator.clipboard.write = origWrite;

    docText = "hello skill world";
    selFrom = 1;
    selTo = 7;
    const focusBeforeCut = focusCount;
    const historyBeforeCut = closeHistoryCount;
    await pmHost.handleContextMenuCut({ snapshot: { pmRange: { pmFrom: 1, pmTo: 7 } } });
    assert.equal(docText, "skill world", "正常剪切必须删去选区文本");
    assert.ok(focusCount > focusBeforeCut, "剪切删词前必须聚焦编辑区");
    assert.ok(closeHistoryCount > historyBeforeCut, "剪切删词须关闭独立撤销历史组");
    assert.equal(dispatchedTrs.at(-1)?.metas?.inputType, "deleteByCut");

    // B3) 全选与销毁清理
    assert.equal(pmHost.selectAllContent(), true);
    assert.equal(selFrom, 1);
    assert.equal(selTo, docText.length + 1);
    editorHandle.destroy();
    assert.equal(pmHost.handleContextMenuCopy, undefined, "destroy 后须清理宿主 handleContextMenuCopy");
    assert.equal(pmHost.handleContextMenuCut, undefined, "destroy 后须清理宿主 handleContextMenuCut");

    // Part C：usePromptComposerHandlers pasteFromClipboardBridge 支持桌面 CF_HDROP、剪贴板图片与 5000 字符长文本折叠
    const addedAttachments = [];
    const foldCalls = [];
    let desktopBridge = null;
    let clipboardItems = [];
    setGlobalProp("navigator", {
      platform: "Win32",
      userAgent: "",
      clipboard: {
        read: async () => clipboardItems,
        readText: async () => "",
      },
    });
    const coordinator = handlersMod.createLocalPasteCoordinator({
      getBridge: () => desktopBridge,
      getAttachments: () => [],
      isDisabled: () => false,
      isLocked: () => false,
      isReading: () => false,
      setReading() {},
      getVersion: () => 1,
      allowFileInputs: () => true,
      canManageAttachments: () => true,
      isUnifiedStaged: () => false,
      allowDesktopImages: () => false,
      onAddAttachments: (next, notice) => addedAttachments.push({ next, notice }),
      foldPastedTextImpl: async rawText => {
        foldCalls.push(rawText.length);
        return {
          handled: true,
          attachment: { id: "folded-1", kind: "staged", name: "pasted-text-1.txt", mime: "text/plain", size: rawText.length },
          notice: "已折叠超长粘贴文本",
        };
      },
    });

    // C1) 剪贴板图片（image/png，无文本）经右键粘贴桥接自动附加图片并返回 true
    setGlobalProp("createImageBitmap", async () => ({ width: 1, height: 1, close() {} }));
    setGlobalProp(
      "FileReader",
      class FakeFileReader {
        readAsDataURL(blob) {
          void blob.arrayBuffer().then(buf => {
            this.result = `data:${blob.type || "image/png"};base64,${Buffer.from(buf).toString("base64")}`;
            this.onload?.();
          });
        }
      },
    );
    const pngBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const pngBlob = new Blob([pngBytes], { type: "image/png" });
    clipboardItems = [{ types: ["image/png"], getType: async () => pngBlob }];
    const imageAttached = await coordinator.pasteFromClipboardBridge();
    assert.equal(imageAttached, true, "剪贴板包含位图图片时 pasteFromClipboardBridge 必须附加图片并返回 true");
    assert.ok(addedAttachments.length > 0 && addedAttachments.at(-1).next.length === 1, "剪贴板图片必须写入附件列表");
    assert.equal(addedAttachments.at(-1).next[0].mime, "image/png");

    // C2) 4,999 字符不折叠；5,000 字符纯文本右键粘贴自动折叠为附件并返回 true
    const underThresholdText = "A".repeat(4_999);
    clipboardItems = [{ types: ["text/plain"], getType: async () => new Blob([underThresholdText], { type: "text/plain" }) }];
    assert.equal(await coordinator.pasteFromClipboardBridge(), false, "4,999 字符纯文本右键粘贴不得触发折叠");
    assert.equal(foldCalls.length, 0, "4,999 字符纯文本不得调用 foldPastedText");

    const longText = "A".repeat(5_000);
    clipboardItems = [{ types: ["text/plain"], getType: async () => new Blob([longText], { type: "text/plain" }) }];
    const longFolded = await coordinator.pasteFromClipboardBridge();
    assert.equal(longFolded, true, "5,000 字符纯文本右键粘贴必须折叠为附件并返回 true");
    assert.equal(foldCalls.at(-1), longText.length);

    // C3) 普通短文本返回 false 交由上层富文本/文本路径处理
    clipboardItems = [{ types: ["text/plain"], getType: async () => new Blob(["hello"], { type: "text/plain" }) }];
    assert.equal(await coordinator.pasteFromClipboardBridge(), false, "普通短文本应返回 false 交由文本/芯片粘贴路径");

    // Part D：WorkspaceApp 向 GlobalTextContextMenu 注入 getQuoteAction / isDesktopClient / isAndroidContainer，覆盖正文、文件与 Diff 选区
    const composerMentionsMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
    const wsScope = createWorkspaceAppTestScope();
    wsScope.resolveContextMenuQuoteAction = composerMentionsMod.resolveContextMenuQuoteAction;
    wsScope.extractSelectionQuoteCandidate = composerMentionsMod.extractSelectionQuoteCandidate;
    const idleSide = { open: false, isPreparing: false, isTransitioning: false, isEntering: false, isClosing: false, anchorToken: 0 };
    wsScope.createPanelPushController = () => ({
      getState: () => ({ left: idleSide, right: idleSide }),
      getSideState: () => idleSide,
      subscribe: () => () => {},
      completeTransition: () => {},
      dispose: () => {},
    });
    const { exports: wsMod } = await loadTsxModuleInNode("apps/elves-workspace/src/workspace/WorkspaceApp.tsx", wsScope, [
      "WorkspaceApp",
      "createWorkspaceContextMenuQuoteResolver",
    ]);
    assert.equal(typeof wsMod.createWorkspaceContextMenuQuoteResolver, "function", "WorkspaceApp 必须导出 createWorkspaceContextMenuQuoteResolver");

    const quotedMessages = [];
    const quotedFiles = [];
    const quotedDiffs = [];
    let clearedSelections = 0;

    const makeFakeElement = (attrs = {}, parent = null) => ({
      nodeType: 1,
      tagName: attrs.tagName || "DIV",
      dataset: attrs.dataset || {},
      className: attrs.className || "",
      parentElement: parent,
      getAttribute: k => attrs.attrs?.[k] ?? null,
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement || null;
        }
        return false;
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (attrs.matchSelector?.(cur, selector)) return cur;
          cur = cur.parentElement || null;
        }
        return null;
      },
    });

    const stageRoot = makeFakeElement({ tagName: "DIV" });
    const messageEl = makeFakeElement(
      {
        tagName: "DIV",
        dataset: { messageId: "msg-1", messageRole: "assistant" },
        matchSelector: (el, sel) => sel.includes("[data-message-id]") && Boolean(el.dataset.messageId),
      },
      stageRoot,
    );
    const fileScopeEl = makeFakeElement(
      {
        tagName: "DIV",
        dataset: { quoteFilePath: "src/app.ts", lineNumber: "12" },
        matchSelector: (el, sel) =>
          (sel.includes("[data-quote-file-path]") && Boolean(el.dataset.quoteFilePath)) ||
          (sel.includes("[data-line-number]") && Boolean(el.dataset.lineNumber)),
      },
      stageRoot,
    );
    const diffScopeEl = makeFakeElement(
      {
        tagName: "DIV",
        dataset: { quoteDiffPath: "src/diff.ts", lineNumber: "45" },
        matchSelector: (el, sel) =>
          (sel.includes("[data-quote-diff-path]") && Boolean(el.dataset.quoteDiffPath)) ||
          (sel.includes("[data-line-number]") && Boolean(el.dataset.lineNumber)),
      },
      stageRoot,
    );

    const setWindowSelection = (targetEl, text) => {
      setGlobalProp("window", {
        getSelection: () => ({
          isCollapsed: false,
          rangeCount: 1,
          toString: () => text,
          getRangeAt: () => ({ commonAncestorContainer: targetEl, startContainer: targetEl, endContainer: targetEl }),
          removeAllRanges: () => {
            clearedSelections += 1;
          },
        }),
        matchMedia: () => ({ matches: false }),
      });
    };

    const getQuoteAction = wsMod.createWorkspaceContextMenuQuoteResolver({
      getContainer: () => stageRoot,
      isSessionsActive: () => true,
      canQuote: () => true,
      getVisibleItems: () => [{ id: "msg-1", role: "assistant", text: "完整回复" }],
      getThreadId: () => "thread-1",
      onQuoteMessage: payload => quotedMessages.push(payload),
      onQuoteFileCode: payload => quotedFiles.push(payload),
      onQuoteDiffSelection: payload => quotedDiffs.push(payload),
    });

    // D1) 正文消息选区 -> conversation.onQuoteMessage
    setWindowSelection(messageEl, "引用正文片段");
    const msgAction = getQuoteAction();
    assert.equal(msgAction?.label, "引用到输入框");
    msgAction.action();
    assert.equal(clearedSelections, 1, "执行引用前必须清空浏览器选区");
    assert.equal(quotedMessages.length, 1);
    assert.equal(quotedMessages[0].selectedText, "引用正文片段");

    // D2) 文件源码选区 -> reader.onQuoteFileCode
    setWindowSelection(fileScopeEl, "const x = 1;");
    const fileAction = getQuoteAction();
    assert.equal(fileAction?.label, "引用到输入框");
    fileAction.action();
    assert.equal(quotedFiles.length, 1);
    assert.equal(quotedFiles[0].filePath, "src/app.ts");
    assert.equal(quotedFiles[0].startLine, 12);

    // D3) Diff 选区 -> reader.onQuoteDiffSelection
    setWindowSelection(diffScopeEl, "+const y = 2;");
    const diffAction = getQuoteAction();
    assert.equal(diffAction?.label, "引用到输入框");
    diffAction.action();
    assert.equal(quotedDiffs.length, 1);
    assert.equal(quotedDiffs[0].filePath, "src/diff.ts");

    // D4) 只读态或非会话路由时返回 null
    const readOnlyResolver = wsMod.createWorkspaceContextMenuQuoteResolver({
      getContainer: () => stageRoot,
      isSessionsActive: () => true,
      canQuote: () => false,
      getVisibleItems: () => [],
      getThreadId: () => "thread-1",
      onQuoteMessage: () => {},
    });
    assert.equal(readOnlyResolver(), null, "只读/无引用能力时不得返回引用菜单项");

    const settingsRouteResolver = wsMod.createWorkspaceContextMenuQuoteResolver({
      getContainer: () => stageRoot,
      isSessionsActive: () => false,
      canQuote: () => true,
      getVisibleItems: () => [],
      getThreadId: () => "thread-1",
      onQuoteMessage: () => {},
    });
    assert.equal(settingsRouteResolver(), null, "非会话页激活时不得返回引用菜单项");

    // D5) WorkspaceApp 渲染树中 GlobalTextContextMenu 必须实际传入 getQuoteAction / isDesktopClient / isAndroidContainer
    const renderedApp = wsMod.WorkspaceApp({
      navigation: { platform: "desktop", osPlatform: "windows" },
      sidebar: {},
      conversation: {
        pane: { paneId: "main", paneKind: "main", threadId: "t1", capabilities: { canQuote: true } },
        items: [],
        onQuoteMessage: () => {},
      },
      reader: {
        onQuoteFileCode: () => {},
        onQuoteDiffSelection: () => {},
      },
    });
    const menuEl = renderedApp.props.children.find(c => c && typeof c === "object" && c.type === wsScope.GlobalTextContextMenu);
    assert.ok(menuEl, "WorkspaceApp 必须渲染 GlobalTextContextMenu");
    assert.equal(typeof menuEl.props.getQuoteAction, "function", "GlobalTextContextMenu 必须传入 getQuoteAction");
    assert.equal(typeof menuEl.props.isDesktopClient, "function", "GlobalTextContextMenu 必须传入 isDesktopClient");
    assert.equal(menuEl.props.isDesktopClient(), true);
    assert.equal(typeof menuEl.props.isAndroidContainer, "function", "GlobalTextContextMenu 必须传入 isAndroidContainer");
    assert.equal(menuEl.props.isAndroidContainer(), false);
  } finally {
    restoreContextMenuGlobals();
  }
});

// LP-0299：搬运旧用例 scripts/harness-ui-state/02-attachments-fast-usage.case.mjs:1939 与 :2652
test("[LP-0299] 本机 Codex 选择/拖放/截图粘贴/侧边拖放保留大图字节与引用；额外格式转 PNG、JPEG 别名保留、危险 SVG 解码前拒绝", async () => {
  const attMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAttachments.ts");
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/localInputsBridge.ts");
  const acMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerAutocompleteModel.ts");
  const fmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/composerFileMentions.ts");
  const pmMod = await importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/prosemirrorPromptBridge.ts");
  const rulesMod = await importWorkspaceModule("apps/elves-workspace/src/protocol/composer/composer-rules.ts");
  const { exports: handlersMod } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/workspace/conversation/usePromptComposerHandlers.ts",
    {
      showToast: () => {},
      readClipboardContent: async () => ({ ok: false, text: "", html: "", images: [] }),
      useCallback: fn => fn,
      useEffect: () => {},
      useId: () => "lp299",
      useMemo: fn => fn(),
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, () => {}],
      evaluateSlashSuppression: rulesMod.evaluateSlashSuppression,
      parsePastedCodexSkills: rulesMod.parsePastedCodexSkills,
      parsePastedInlineMentionsFromHtml: rulesMod.parsePastedInlineMentionsFromHtml,
      recordSlashSuppression: rulesMod.recordSlashSuppression,
      useStagedImageAutoInline: () => "",
      buildFlattenedAutocompleteEntries: () => ({ flat: [] }),
      getAutocompleteOptionId: fmMod.getAutocompleteOptionId,
      captureDropAttachmentsSync: attMod.captureDropAttachmentsSync,
      classifyLocalInputsBatch: attMod.classifyLocalInputsBatch,
      dispatchDropAttachments: attMod.dispatchDropAttachments,
      foldPastedTextAsync: attMod.foldPastedTextAsync,
      PASTED_TEXT_FOLD_THRESHOLD_CHARS: attMod.PASTED_TEXT_FOLD_THRESHOLD_CHARS,
      hasTransferFiles: attMod.hasTransferFiles,
      readImageFilesBatch: attMod.readImageFilesBatch,
      applyInlineTriggerReplacement: acMod.applyInlineTriggerReplacement,
      buildEscapedMenuSuppressionEntry: acMod.buildEscapedMenuSuppressionEntry,
      evaluateEscapedMenuSuppression: acMod.evaluateEscapedMenuSuppression,
      readAtQuery: acMod.readAtQuery,
      readSlashQuery: acMod.readSlashQuery,
      MAX_FILE_MENTIONS: fmMod.MAX_FILE_MENTIONS,
      MAX_INLINE_QUOTES: fmMod.MAX_INLINE_QUOTES,
      formatFileMentionToken: fmMod.formatFileMentionToken,
      getDesktopLocalInputsBridge: bridgeMod.getDesktopLocalInputsBridge,
      isImageInputFile: bridgeMod.isImageInputFile,
      pickDesktopLocalInputs: bridgeMod.pickDesktopLocalInputs,
      createScopedAttachmentSignal: sessionSignal => {
        const ctrl = new AbortController();
        if (sessionSignal?.aborted) ctrl.abort();
        const onAbort = () => ctrl.abort();
        sessionSignal?.addEventListener?.("abort", onAbort, { once: true });
        return { signal: ctrl.signal, isAuthCurrent: () => !ctrl.signal.aborted, dispose: () => sessionSignal?.removeEventListener?.("abort", onAbort) };
      },
      resolveActiveAttachmentSignal: ref => {
        if (!ref.current || ref.current.signal.aborted) ref.current = new AbortController();
        return ref.current.signal;
      },
      getMountedProseMirrorRuntime: pmMod.getMountedProseMirrorRuntime,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    ["createLocalPasteCoordinator"],
  );

  const restoreAttachmentGlobals = saveGlobalProps("document", "FileReader", "createImageBitmap");
  const setG = (k, v) => Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  const makeTestBlob = (name, data, type) => Object.assign(new Blob([data], { type }), { name });

  try {
    // Part A：旧用例 02-attachments-fast-usage.case.mjs:1939 四种来源（picker / drop / paste / side-panel-drop）
    for (const source of ["picker", "drop", "paste", "side-panel-drop"]) {
      const bytes = new Uint8Array(13 * 1024 * 1024);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const file = makeTestBlob("截图.png", bytes, "image/png");
      file.arrayBuffer = () => assert.fail("本机大图不能整体转成 Base64");
      const entry = {
        kind: "file",
        name: file.name,
        size: file.size,
        staged: { id: "00000000-0000-4000-8000-000000000002", index: 0, entries: 1 },
      };
      const expectedUrl = bridgeMod.stagedImageUrl(entry);
      const calls = [];
      const notices = [];
      let stagedItems = [];
      let reading = false;
      const stageImpl = async (manifest, blobs) => {
        assert.equal(blobs[0], file);
        assert.equal(manifest[0].size, file.size);
        calls.push("stage");
        return [entry];
      };
      const fetchImpl = async (url, opts) => {
        assert.equal(url, expectedUrl);
        assert.equal(opts.method, "HEAD");
        calls.push("verify");
        return { ok: true, status: 200, headers: new Headers({ "Content-Type": "image/png" }) };
      };
      const bridge =
        source === "side-panel-drop" ? null : { pick: async () => [], pickStaged: async () => [], paste: async () => [], pasteStaged: async () => [] };

      if (source === "picker") {
        const res = await attMod.readImageFilesBatch([file], {
          existingAttachments: [],
          unifiedStagedInputs: false,
          allowDesktopImages: true,
          stageTransferredInputsImpl: stageImpl,
          fetchImpl,
        });
        stagedItems = [...res.attachments];
        notices.push(...res.errors);
      } else if (source === "drop" || source === "side-panel-drop") {
        await attMod.dispatchDropAttachments({
          dataTransfer: { files: [file], items: [{ kind: "file", getAsFile: () => file }], types: ["Files"] },
          isDisabled: false,
          canManageAttachments: true,
          existingCount: 0,
          existingAttachments: [],
          unifiedStagedInputs: false,
          desktopStagedSupported: Boolean(bridge?.pickStaged),
          allowDesktopImages: true,
          stageTransferredInputsImpl: stageImpl,
          fetchImpl,
          onAddAttachments: (next, notice) => {
            stagedItems.push(...next);
            if (notice) notices.push(notice);
          },
        });
      } else {
        const coord = handlersMod.createLocalPasteCoordinator({
          getBridge: () => bridge,
          getAttachments: () => stagedItems,
          isDisabled: () => false,
          isLocked: () => false,
          isReading: () => reading,
          setReading: next => {
            reading = next;
          },
          getVersion: () => 1,
          isUnifiedStaged: () => false,
          allowDesktopImages: () => true,
          stageTransferredInputsImpl: stageImpl,
          fetchImpl,
          onAddAttachments: (next, notice) => {
            stagedItems.push(...next);
            if (notice) notices.push(notice);
          },
        });
        let prevented = false;
        const handled = coord.handlePaste({
          clipboardData: { files: [file], items: [{ kind: "file", getAsFile: () => file }], types: ["Files"], getData: () => "" },
          preventDefault() {
            prevented = true;
          },
        });
        assert.equal(handled, true);
        assert.equal(prevented, true);
        for (let i = 0; i < 40 && reading; i += 1) await new Promise(r => setTimeout(r, 5));
      }

      assert.deepEqual(calls, ["stage", "verify"], `${source} 必须顺序执行 stage -> verify`);
      assert.deepEqual(notices, [], `${source} 本机大图暂存不应报错`);
      assert.equal(stagedItems.length, 1);
      assert.equal(stagedItems[0].kind, "staged-image");
      assert.deepEqual(
        { name: stagedItems[0].name, mime: stagedItems[0].mime, size: stagedItems[0].sizeBytes, staged: stagedItems[0].staged },
        { name: entry.name, mime: "image/png", size: file.size, staged: entry.staged },
      );

      // 缩略图加载走 /thumbnail，originalImageSource 保留原图地址
      const thumbnail = {};
      bridgeMod.loadAttachmentThumbnail(thumbnail, expectedUrl, "image/png");
      assert.equal(thumbnail.src, `${expectedUrl}/thumbnail`);
      assert.equal(thumbnail.originalImageSource, expectedUrl);

      // 其他端（非本机 Codex、未启用统一暂存）按 12 MiB 拒绝，不调用 stage/verify
      const rejectedPicker = await attMod.readImageFilesBatch([file], {
        existingAttachments: [],
        unifiedStagedInputs: false,
        allowDesktopImages: false,
        stageTransferredInputsImpl: stageImpl,
        fetchImpl,
      });
      assert.match(rejectedPicker.errors.at(-1) || "", /12 MiB/);
      assert.deepEqual(calls, ["stage", "verify"], `${source} 非本机端不得触发暂存`);

      // readDroppedTransferAttachments 未显式传 unifiedStagedInputs 且 allowDesktopImages=false 时也必须按 12 MiB 拒绝
      await assert.rejects(
        () => attMod.readDroppedTransferAttachments({ hasFiles: true, entries: [{ file }], files: [file] }, { allowDesktopImages: false }),
        /12 MiB/,
      );
      assert.deepEqual(calls, ["stage", "verify"]);
    }

    // 补充：readNativePaste 桥接返回空数组后必须消费 fallbackCaptured，且读取中截图粘贴必须拒绝重入
    const fallbackBytes = new Uint8Array(13 * 1024 * 1024);
    fallbackBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fallbackFile = makeTestBlob("回退大图.png", fallbackBytes, "image/png");
    fallbackFile.arrayBuffer = () => assert.fail("回退大图不能整文件转 Base64");
    const fbCalls = [];
    const fbAdded = [];
    let fbReading = false;
    const fbCoord = handlersMod.createLocalPasteCoordinator({
      getBridge: () => ({ pick: async () => [], pickStaged: async () => [], paste: async () => [], pasteStaged: async () => [] }),
      getAttachments: () => [],
      isDisabled: () => false,
      isLocked: () => false,
      isReading: () => fbReading,
      setReading: next => {
        fbReading = next;
      },
      getVersion: () => 1,
      isUnifiedStaged: () => false,
      allowDesktopImages: () => true,
      stageTransferredInputsImpl: async manifest => {
        fbCalls.push("stage");
        return [{ kind: "file", name: manifest[0].name, size: manifest[0].size, staged: { id: "00000000-0000-4000-8000-000000000003", index: 0, entries: 1 } }];
      },
      fetchImpl: async () => {
        fbCalls.push("verify");
        return { ok: true, status: 200, headers: new Headers({ "Content-Type": "image/png" }) };
      },
      onAddAttachments: (next, notice) => fbAdded.push({ next, notice }),
    });
    fbCoord.handlePaste({
      clipboardData: {
        files: [],
        items: [{ kind: "file", getAsFile: () => fallbackFile }],
        types: ["Files"],
        getData: () => "",
      },
      preventDefault() {},
    });
    for (let i = 0; i < 40 && (fbReading || fbCalls.length < 2); i += 1) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(fbCalls, ["stage", "verify"], "桌面桥接返回空数组后必须回退消费 fallbackCaptured 暂存大图");
    assert.equal(fbAdded.at(-1)?.next?.[0]?.kind, "staged-image");

    fbReading = true;
    fbAdded.length = 0;
    const busyHandled = fbCoord.handlePaste({
      clipboardData: { files: [fallbackFile], items: [{ kind: "file", getAsFile: () => fallbackFile }], types: ["Files"], getData: () => "" },
      preventDefault() {},
    });
    assert.equal(busyHandled, true);
    assert.equal(fbAdded.at(-1)?.notice, "当前不能添加图片", "读取中粘贴图片必须拦截并提示当前不能添加图片");

    // Part B：旧用例 02-attachments-fast-usage.case.mjs:2652 额外图片格式解码转 PNG、JPEG 别名保留、危险 SVG 拒绝
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
    let draws = 0;
    setG("createImageBitmap", async () => ({ width: 1, height: 1, close() {} }));
    setG(
      "FileReader",
      class Lp299FileReader {
        readAsDataURL(blob) {
          void blob.arrayBuffer().then(buf => {
            this.result = `data:${blob.type || "image/png"};base64,${Buffer.from(buf).toString("base64")}`;
            this.onload?.();
          });
        }
      },
    );
    setG("document", {
      createElement: tag => {
        if (tag === "canvas") {
          return {
            width: 0,
            height: 0,
            getContext: () => ({
              drawImage() {
                draws += 1;
              },
            }),
            toBlob: cb => cb(new Blob([png], { type: "image/png" })),
          };
        }
        return {};
      },
    });
    const bmp = Buffer.alloc(14);
    bmp.write("BM");
    const avif = Buffer.alloc(24);
    avif.writeUInt32BE(24);
    avif.write("ftypavif", 4);
    const icon = Uint8Array.from([0, 0, 1, 0, 1, 0]);
    const cursor = Uint8Array.from([0, 0, 2, 0, 1, 0]);
    for (const [name, content, type] of [
      ["one.bmp", bmp, "image/x-ms-bmp"],
      ["one.avif", avif, "image/avif"],
      ["one.ico", icon, "image/vnd.microsoft.icon"],
      ["one.cur", cursor, ""],
      ["one.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>', "image/svg+xml"],
    ]) {
      const res = await attMod.readImageFilesBatch([makeTestBlob(name, content, type)], {
        existingAttachments: [],
        unifiedStagedInputs: false,
        allowDesktopImages: false,
      });
      assert.deepEqual(res.errors, [], `${name} 转换不应报错`);
      const [result] = res.attachments;
      assert.equal(result.mime, "image/png");
      assert.equal(result.sizeBytes, png.length);
      assert.equal(result.name, name);
      assert.match(result.dataUrl, /^data:image\/png;base64,/);
    }
    assert.equal(draws, 5);

    const jpegRes = await attMod.readImageFilesBatch([makeTestBlob("one.jfif", Uint8Array.from([255, 216, 255, 0]), "image/pjpeg")], {
      existingAttachments: [],
      unifiedStagedInputs: false,
      allowDesktopImages: false,
    });
    assert.equal(jpegRes.attachments[0]?.mime, "image/jpeg");
    assert.equal(attMod.isAcceptedImageMime("image/pjpeg"), true, "JPEG 别名 image/pjpeg 必须归一化为 image/jpeg 放行");
    assert.deepEqual(
      bridgeMod.validatePastedImages(
        [
          { name: "one.jfif", type: "image/pjpeg", size: 1024 },
          { name: "bad.svg", type: "image/svg+xml", size: 1024 },
        ],
        0,
      ).acceptedIndices,
      [0],
      "validatePastedImages 必须归一化 image/pjpeg 并继续拒绝未转换 SVG",
    );

    for (const body of [
      "<svg><script>alert(1)</script></svg>",
      '<svg><image href="file:///secret"/></svg>',
      '<svg><image href="/api/secret"/></svg>',
      "<svg><style>rect{fill:url(other.svg)}</style></svg>",
    ]) {
      const blocked = await attMod.readImageFilesBatch([makeTestBlob("blocked.svg", body, "image/svg+xml")], {
        existingAttachments: [],
        unifiedStagedInputs: false,
        allowDesktopImages: false,
      });
      assert.equal(blocked.attachments.length, 0);
      assert.match(blocked.errors.at(-1) || "", /SVG/);
    }
    assert.equal(draws, 5, "脚本或外部引用不能进入图片解码和转换");
  } finally {
    restoreAttachmentGlobals();
  }
});

// LP-0772：对应旧实现 assets/harness/session-tools.js:61-98（空面板开 launcher、展开侧边会话自动聚焦输入区）
test("[LP-0772] 右侧标签面板开关在空面板直开 launcher、展开已有侧边会话自动聚焦输入框，移动端不执行桌面开关", async () => {
  const wsScope = createWorkspaceAppTestScope();
  const focusToggleCalls = [];
  wsScope.focusWorkspaceReaderToggle = () => {
    focusToggleCalls.push("toggle");
    return true;
  };
  const { exports: wsMod } = await loadTsxModuleInNode("apps/elves-workspace/src/workspace/WorkspaceApp.tsx", wsScope, [
    "toggleWorkspaceReaderPanel",
    "focusActiveSideTabComposer",
  ]);
  assert.equal(typeof wsMod.toggleWorkspaceReaderPanel, "function", "WorkspaceApp 必须导出 toggleWorkspaceReaderPanel");
  assert.equal(typeof wsMod.focusActiveSideTabComposer, "function", "WorkspaceApp 必须导出 focusActiveSideTabComposer");

  const makeMockStore = initial => {
    const state = {
      sessions: initial,
      setPanelOpen(open, scopeKey) {
        if (!state.sessions[scopeKey]) state.sessions[scopeKey] = { open: false, tabs: [], activeTabId: null };
        state.sessions[scopeKey].open = open;
      },
      openTab(tab, scopeKey) {
        if (!state.sessions[scopeKey]) state.sessions[scopeKey] = { open: false, tabs: [], activeTabId: null };
        const id = `${tab.kind}:1`;
        state.sessions[scopeKey].tabs.push({ id, ...tab });
        state.sessions[scopeKey].activeTabId = id;
        state.sessions[scopeKey].open = true;
      },
    };
    return { getState: () => state };
  };

  // 1) 空面板点击显隐开关 -> 自动 openTab({ kind: "launcher" }) 且焦点回到开关，不呈现空占位
  const emptyStore = makeMockStore({});
  const resEmpty = wsMod.toggleWorkspaceReaderPanel({
    isDesktopReaderMode: true,
    activeScopeKey: "thread:t1",
    store: emptyStore,
    launcherCapabilities: { canFiles: true },
  });
  assert.equal(resEmpty.action, "open-launcher");
  assert.equal(emptyStore.getState().sessions["thread:t1"].open, true);
  assert.equal(emptyStore.getState().sessions["thread:t1"].tabs[0]?.kind, "launcher");
  assert.equal(focusToggleCalls.length, 1);

  // 2) 展开已有侧边会话标签 -> setPanelOpen(true) + 自动聚焦该侧边会话输入框
  let composerFocused = 0;
  let disabledFocused = 0;
  const sideComposerEl = {
    disabled: false,
    getAttribute: () => null,
    closest: () => null,
    focus(opts) {
      composerFocused += 1;
      this.lastFocusOpts = opts;
    },
  };
  const readOnlyComposerEl = {
    disabled: true,
    getAttribute: () => "true",
    closest: () => null,
    focus() {
      disabledFocused += 1;
    },
  };
  const makeFakeDoc = (slotEl, hidden = false) => ({
    querySelector: sel => {
      if (sel.includes('data-session-keepalive-scope="thread:t1"') && sel.includes('data-session-keepalive-tab="side:s1"')) {
        return {
          hidden,
          inert: false,
          getAttribute: attr => (attr === "aria-hidden" && hidden ? "true" : null),
          querySelector: innerSel => (innerSel.includes("contenteditable") ? slotEl : null),
        };
      }
      return null;
    },
  });

  const sideStore = makeMockStore({
    "thread:t1": {
      open: false,
      activeTabId: "side:s1",
      tabs: [{ id: "side:s1", kind: "side", threadId: "side-1" }],
    },
  });
  const resExpand = wsMod.toggleWorkspaceReaderPanel({
    isDesktopReaderMode: true,
    activeScopeKey: "thread:t1",
    store: sideStore,
    doc: makeFakeDoc(sideComposerEl, false),
    scheduleFrame: fn => fn(),
  });
  assert.equal(resExpand.action, "expand");
  assert.equal(sideStore.getState().sessions["thread:t1"].open, true);
  assert.equal(composerFocused, 1, "展开已有侧边会话标签必须自动聚焦侧边输入框");
  assert.deepEqual(sideComposerEl.lastFocusOpts, { preventScroll: true });

  // 3) 只读/禁用或隐藏容器不强行聚焦；非 side 标签不误聚焦侧边输入框
  assert.equal(wsMod.focusActiveSideTabComposer(makeFakeDoc(readOnlyComposerEl, false), "thread:t1", "side:s1"), false);
  assert.equal(disabledFocused, 0);
  assert.equal(wsMod.focusActiveSideTabComposer(makeFakeDoc(sideComposerEl, true), "thread:t1", "side:s1"), false);

  // 4) 收起已展开面板 -> setPanelOpen(false) 且不触发侧边聚焦
  const resCollapse = wsMod.toggleWorkspaceReaderPanel({
    isDesktopReaderMode: true,
    activeScopeKey: "thread:t1",
    store: sideStore,
    doc: makeFakeDoc(sideComposerEl, false),
  });
  assert.equal(resCollapse.action, "collapse");
  assert.equal(sideStore.getState().sessions["thread:t1"].open, false);
  assert.equal(composerFocused, 1);

  // 5) 手机/Android 端不执行桌面标签面板开关
  const mobileStore = makeMockStore({});
  const resMobile = wsMod.toggleWorkspaceReaderPanel({
    isDesktopReaderMode: false,
    activeScopeKey: "thread:t1",
    store: mobileStore,
  });
  assert.equal(resMobile.action, "noop");
  assert.equal(mobileStore.getState().sessions["thread:t1"], undefined);
});

/* ---------- LPK-p0-consistent-tests-02：LP-0374 ---------- */

test("LP-0374：登录页共用设置组件与返回恢复（C7-0045）、@elves/ui 动效原语统一收口（C7-0059）与公共 UI 组件零业务依赖边界（C7-0079）", async () => {
  const { readdirSync } = await import("node:fs");
  const [motionMod, coreModelMod, readerStoreMod] = await Promise.all([
    importWorkspaceModule("packages/elves-ui/src/lib/motion.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/conversation/conversationCoreModel.ts"),
    importWorkspaceModule("apps/elves-workspace/src/workspace/reader/readerStore.ts"),
  ]);

  // 1) C7-0045：通过 AST 解耦私有变量名，核验登录页共用 SettingsPage、保留原登录表单（hidden + inert）、返回聚焦及事件卸载清理
  const loginAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/LoginScreen.tsx"));
  const workspaceAppAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/WorkspaceApp.tsx"));
  assert.ok(
    findJsxOpenings(loginAst.program, "div").some(el => getJsxAttr(el, "hidden") && getJsxAttr(el, "inert")),
    "登录页打开设置时必须隐藏并设 inert 而非销毁原登录表单容器",
  );
  const loginSettingsHost = findJsxOpenings(loginAst.program, "DeferredPageHost").find(el => getJsxStaticAttrText(el, "cacheKey") === "settings");
  assert.ok(
    loginSettingsHost &&
      findAstNodes(
        getJsxAttr(loginSettingsHost, "loadModule")?.value,
        n => n.type === "ImportExpression" && getStaticStringValue(n.source) === "../pages/settings/index",
      ).length === 1,
    "登录页必须复用同一 SettingsPage 模块",
  );
  const loginSettingsRenderTag = findJsxOpenings(getJsxAttr(loginSettingsHost, "renderModule")?.value, name => name.endsWith("SettingsPage"))[0];
  const fromLoginAttr = getJsxAttr(loginSettingsRenderTag, "fromLogin");
  assert.ok(
    fromLoginAttr?.value?.type === "JSXExpressionContainer" &&
      fromLoginAttr.value.expression?.type === "Literal" &&
      fromLoginAttr.value.expression.value === true,
    "登录页必须以 fromLogin={true} 挂载共用 SettingsPage",
  );
  assert.ok(
    findCalls(loginAst.program, p => Boolean(p?.endsWith(".focus"))).some(call => {
      const prevent = getObjProp(call.arguments?.[0], "preventScroll");
      return prevent?.value?.type === "Literal" && prevent.value.value === true;
    }),
    "关闭登录离线设置页返回时必须以 preventScroll: true 恢复触发按钮焦点",
  );
  for (const [calleeSuffix, eventName] of [
    ["document.removeEventListener", "visibilitychange"],
    ["window.removeEventListener", "pagehide"],
    ["window.removeEventListener", "pageshow"],
    [".removeEventListener", "change"],
  ]) {
    assert.ok(
      findCalls(loginAst.program, p => Boolean(p && (p === calleeSuffix || p.endsWith(calleeSuffix)))).some(
        call => getStaticStringValue(call.arguments?.[0]) === eventName,
      ),
      `离开登录页时必须注销 ${eventName} 事件订阅`,
    );
  }
  assert.equal(findJsxOpenings(loginAst.program, "iframe").length, 0, "登录页离线设置区不得复用管理 iframe");
  assert.ok(
    findAstNodes(workspaceAppAst.program, n => n.type === "ImportExpression" && getStaticStringValue(n.source) === "../pages/settings/index").length >= 1,
    "主导航设置区同样经独立内容区挂载同一 SettingsPage 模块",
  );

  // 通过 Vite SSR 渲染 LoginScreen，验证未授权态输出独立登录表单节点与离线「设置」入口（无 iframe）
  {
    const [server, React, { renderToStaticMarkup }] = await Promise.all([getSharedRemoteAccessSsrServer(), import("react"), import("react-dom/server")]);
    const loginMod = await server.ssrLoadModule("/src/workspace/LoginScreen.tsx");
    const html = renderToStaticMarkup(
      React.createElement(loginMod.LoginScreen, {
        authState: {
          phase: "unauthenticated",
          mode: "remote",
          authenticated: false,
          loginLocked: false,
          errorMessage: "",
          statusMessage: "",
        },
        isDesktopClient: false,
        onSubmitAccessKey: async () => {},
        onCheckLoginStatus: async () => {},
        onRetryNative: async () => {},
        onRetryConnection: async () => {},
      }),
    );
    assert.match(html, /data-slot="elves-login-root"/);
    assert.match(html, /elves-access-key/, "远程未授权态必须渲染原登录密钥表单");
    assert.match(html, />设置</, "登录页必须提供离线设置入口按钮");
    assert.doesNotMatch(html, /<iframe\b/, "登录页不得挂载管理 iframe");
  }

  // 2) C7-0059：@elves/ui/lib/motion.ts 动效常量（220/165/280/205/120/160）与等待原语完整一致
  assert.equal(motionMod.MOTION_EXIT_RATIO, 0.75);
  assert.equal(motionMod.MOTION_EXIT_MIN_MS, 150);
  assert.equal(motionMod.MOTION_ENTER_MS, 220);
  assert.equal(motionMod.MOTION_EXIT_MS, 165);
  assert.equal(motionMod.MOTION_ENTER_FALLBACK_MS, 280);
  assert.equal(motionMod.MOTION_EXIT_FALLBACK_MS, 205);
  assert.equal(motionMod.MENU_EXIT_DURATION_MS, 120);
  assert.equal(motionMod.MENU_EXIT_FALLBACK_MS, 160);
  assert.equal(motionMod.MOTION_EASE_ENTER, "cubic-bezier(0.22, 1, 0.36, 1)");
  assert.equal(motionMod.MOTION_EASE_EXIT, "cubic-bezier(0.4, 0, 1, 1)");
  assert.equal(motionMod.computePanelExitDurationMs(220), 165);
  assert.equal(motionMod.computePanelExitDurationMs(100), 150);
  assert.equal(motionMod.computePanelExitDurationMs(400), 300);
  assert.equal(motionMod.computePanelExitDurationMs(0), 150);

  const restoreMotionGlobals = saveGlobalProps("matchMedia", "window");
  try {
    globalThis.matchMedia = q => ({ matches: q.includes("prefers-reduced-motion: reduce") });
    assert.equal(motionMod.prefersReducedMotion(), true);
    assert.equal(motionMod.canAnimateMotion({ addEventListener() {} }), false, "减少动态模式下 canAnimateMotion 必须返回 false");

    globalThis.matchMedia = () => ({ matches: false });
    globalThis.window = { getComputedStyle: () => ({}) };
    assert.equal(motionMod.prefersReducedMotion(), false);
    assert.equal(motionMod.canAnimateMotion({ addEventListener() {} }), true);

    // waitForMotionEnd：过滤非目标元素与非匹配属性，命中后仅触发一次并移除监听
    const listeners = new Map();
    const fakeNode = {
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name, fn) => {
        if (listeners.get(name) === fn) listeners.delete(name);
      },
    };
    let finishedCount = 0;
    const handle = motionMod.waitForMotionEnd(fakeNode, {
      type: "transition",
      name: "opacity",
      fallbackMs: 5_000,
      onFinish: () => {
        finishedCount += 1;
      },
    });
    assert.equal(handle.active, true);
    listeners.get("transitionend")?.({ target: {}, propertyName: "opacity" });
    assert.equal(finishedCount, 0, "冒泡自子节点的 transitionend 不得误触发结算");
    listeners.get("transitionend")?.({ target: fakeNode, propertyName: "transform" });
    assert.equal(finishedCount, 0, "非目标属性名的 transitionend 不得误触发结算");
    listeners.get("transitionend")?.({ target: fakeNode, propertyName: "opacity" });
    assert.equal(finishedCount, 1);
    assert.equal(listeners.size, 0, "动效结算后必须清理事件监听");
    handle.finish();
    assert.equal(finishedCount, 1, "重复 finish() 必须幂等");

    // dismissMenuNode(immediate: true)：移除 id、设 aria-hidden/inert 并卸载节点
    let removed = false;
    const attrs = new Map();
    const menuNode = {
      id: "tmp-menu-lp0374",
      inert: false,
      isConnected: true,
      dataset: {},
      classList: { add() {} },
      removeAttribute: name => {
        if (name === "id") menuNode.id = "";
      },
      setAttribute: (k, v) => attrs.set(k, v),
      remove: () => {
        removed = true;
      },
    };
    motionMod.dismissMenuNode(menuNode, { immediate: true });
    assert.equal(menuNode.id, "");
    assert.equal(attrs.get("aria-hidden"), "true");
    assert.equal(menuNode.inert, true);
    assert.equal(removed, true);
  } finally {
    restoreMotionGlobals();
  }

  // 3) C7-0079：@elves/ui 公共 UI 组件零业务依赖、不发起业务会话请求，归属与失效校验统一由业务层承担
  const uiSrcRoot = path.join(REPO_ROOT, "packages/elves-ui/src");
  const uiFiles = [];
  const walkUi = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkUi(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) uiFiles.push(full);
    }
  };
  walkUi(uiSrcRoot);
  assert.ok(uiFiles.length >= 10, "packages/elves-ui/src 应包含公共 UI 组件与原语源码");

  const forbiddenBusinessImportRe = /^(?:@\/|.*apps\/elves-workspace|.*workspace\/runtime|.*protocol\/|.*stores\/|.*assets\/harness\/features\/)/;
  const forbiddenBusinessApiRe = /\/api\/(?:action\/|threads|settings\/|login|logout|receipts|workspace\/)/;
  for (const file of uiFiles) {
    const ast = parseTsxFile(file);
    const rel = path.relative(REPO_ROOT, file);
    const importSources = [
      ...getImportSources(ast.program),
      ...findAstNodes(ast.program, n => n.type === "ImportExpression")
        .map(n => getStaticStringValue(n.source))
        .filter(Boolean),
    ];
    for (const src of importSources) {
      assert.doesNotMatch(src, forbiddenBusinessImportRe, `公共 UI 模块 ${rel} 不得导入任何业务模块（发现 ${src}）`);
    }
    const staticStrings = collectStaticStrings(ast.program);
    for (const text of staticStrings) {
      assert.doesNotMatch(text, forbiddenBusinessApiRe, `公共 UI 模块 ${rel} 不得直接提交会话或设置请求（发现 ${text}）`);
    }
    for (const tpl of findAstNodes(ast.program, n => n.type === "TemplateLiteral")) {
      const quasisText = (tpl.quasis || []).map(q => q?.value?.cooked ?? q?.value?.raw ?? "");
      assert.doesNotMatch(quasisText.join(""), forbiddenBusinessApiRe, `公共 UI 模块 ${rel} 模板字符串不得直接提交会话或设置请求`);
      assert.doesNotMatch(quasisText.join("${}"), forbiddenBusinessApiRe, `公共 UI 模块 ${rel} 模板字符串不得直接提交会话或设置请求`);
    }
  }

  // 业务层归属与失效校验实测：会话面板 bindingEpoch/threadId 与侧边阅读器 authEpoch 拦截过期/跨归属写入
  const mainPane = coreModelMod.createConversationPaneIdentity({
    paneId: "main-lp0374",
    paneKind: "main",
    threadId: "t-current",
    backend: "codex",
  });
  const rebound = coreModelMod.rebindConversationPane(mainPane, "t-next");
  assert.equal(coreModelMod.isPaneEventStale(rebound, 1, "t-next"), true, "业务层必须拦截过期 bindingEpoch 事件");
  assert.equal(coreModelMod.isPaneEventStale(rebound, 2, "t-current"), true, "业务层必须拦截跨 threadId 归属事件");
  assert.equal(coreModelMod.isPaneEventStale(rebound, 2, "t-next"), false);

  const rStore = readerStoreMod.createReaderStore({ storage: null });
  rStore.getState().setActiveSessionScope("thread:t-next");
  const staleEpoch = rStore.getState().authEpoch;
  rStore.getState().openTab({ kind: "side", threadId: "side-lp0374", title: "初始标题" }, "thread:t-next");
  rStore.getState().disposeAllSessions();
  rStore.getState().setActiveSessionScope("thread:t-next");
  rStore.getState().openTab({ kind: "side", threadId: "side-lp0374", title: "新授权标题" }, "thread:t-next");
  rStore.getState().updateThreadTitleAcrossSessions("side-lp0374", "过期授权标题", "event", staleEpoch);
  const currentTab = rStore.getState().sessions["thread:t-next"]?.tabs.find(t => t.threadId === "side-lp0374");
  assert.equal(currentTab?.title, "新授权标题", "业务层 authEpoch 守卫必须拦截过期授权写回标题");
});

test("[LP-0428] ThemeModeCards 光照阈值滑块实时同步受控状态且 apply.js 变更后派发 elves-appearance-changed", async () => {
  const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
  const applyMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js")).href);
  const bridgeMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/runtimeBridge.ts");
  const modelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/appearanceModel.ts");

  // 1) 真实调用 ThemeModeCards：拖动滑块时受控 lightLux 实时更新 value 与 <output> 不回弹旧值
  const runner = createMinimalReactHookRunner("ThemeModeCards 状态更新未收敛");
  const SettingRowStub = props => ({ type: "SettingRow", props });
  const SettingsCardStub = props => ({ type: "SettingsCard", props });
  const { exports: themeCardsMod } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/pages/settings/appearance/ThemeModeCards.tsx",
    {
      cn: (...a) => a.filter(Boolean).join(" "),
      ...runner.hooks,
      useEffect: () => {},
      APPEARANCE_BOUNDS: modelMod.APPEARANCE_BOUNDS,
      clampAutomaticThemeLightLux: modelMod.clampAutomaticThemeLightLux,
      SettingRow: SettingRowStub,
      SettingsCard: SettingsCardStub,
      __h: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      __Frag: "Fragment",
    },
    ["ThemeModeCards"],
  );
  const androidBridge = bridgeMod.createNoopSettingsRuntimeBridge({
    platform: { isAndroidContainer: true },
    appearance: {
      getAmbientLightStatus: () => ({ supported: true, lux: 18 }),
      subscribeAndroidAmbientLight: () => () => {},
    },
  });
  androidBridge.appearance.setAppearanceThemeMode("auto");
  androidBridge.appearance.setAutomaticThemeLightLux(12);
  let updatedCount = 0;
  // 模拟父级尚未刷新 appearanceState（仍传 12），验证组件自身受控状态当帧更新至 32 不回弹
  const staleAppearanceState = androidBridge.appearance.getState();
  const findSliderAndOutput = tree => {
    const collect = (node, pred, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (pred(node)) out.push(node);
      const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
      for (const child of children.flat(Infinity)) collect(child, pred, out);
      if (node.props?.control) collect(node.props.control, pred, out);
      return out;
    };
    return {
      slider: collect(tree, n => n.type === "input" && n.props?.type === "range")[0],
      output: collect(tree, n => n.type === "output")[0],
    };
  };
  let tree = runner.renderComponent(themeCardsMod.ThemeModeCards, {
    bridge: androidBridge,
    appearanceState: staleAppearanceState,
    onAppearanceUpdated: () => {
      updatedCount += 1;
    },
  });
  let parts = findSliderAndOutput(tree);
  assert.equal(parts.slider?.props.value, 12);
  parts.slider.props.onChange({ target: { value: "32" } });
  assert.equal(updatedCount, 1);
  tree = runner.renderComponent(themeCardsMod.ThemeModeCards, {
    bridge: androidBridge,
    appearanceState: staleAppearanceState,
    onAppearanceUpdated: () => {
      updatedCount += 1;
    },
  });
  parts = findSliderAndOutput(tree);
  assert.equal(parts.slider?.props.value, 32, "LP-0428：拖动滑块后受控 value 须当帧更新为 32 不回弹旧值");
  assert.match(String(parts.output?.props.children ?? ""), /32/, "LP-0428：滑块 <output> 读数须同步更新为 32");

  // 2) 真实调用 apply.js setAutomaticThemeLightLux，验证派发 elves-appearance-changed（非法值/同值不派发）
  const restoreThemeLuxGlobals = saveGlobalProps("document", "localStorage", "dispatchEvent");
  const prevLux = themeMod.currentAutomaticThemeLightLux();
  const events = [];
  const rootEl = {
    dataset: { theme: "light", customButtonColor: "false" },
    style: { setProperty() {}, colorScheme: "" },
    classList: { add() {}, remove() {} },
    getAnimations: () => [],
    offsetWidth: 0,
  };
  globalThis.document = {
    documentElement: rootEl,
    querySelector: () => null,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
  globalThis.localStorage = createMemoryStorage();
  globalThis.dispatchEvent = ev => {
    events.push(ev);
    return true;
  };
  try {
    const nextLux = prevLux === 28 ? 22 : 28;
    assert.equal(applyMod.setAutomaticThemeLightLux(4), false);
    assert.equal(applyMod.setAutomaticThemeLightLux(41), false);
    assert.equal(events.length, 0, "非法阈值不得派发外观变更事件");

    assert.equal(applyMod.setAutomaticThemeLightLux(nextLux), true);
    const hit = events.find(ev => ev?.type === "elves-appearance-changed" && ev.detail?.automaticThemeLightLux === nextLux);
    assert.ok(hit, "LP-0428：setAutomaticThemeLightLux 变更后须派发携带新 automaticThemeLightLux 的 elves-appearance-changed");
    assert.equal(hit.detail?.automaticThemeLightLux, nextLux);

    events.length = 0;
    assert.equal(applyMod.setAutomaticThemeLightLux(nextLux), true);
    assert.equal(events.length, 0, "阈值未变化时不应重复派发外观变更事件");
  } finally {
    applyMod.setAutomaticThemeLightLux(prevLux);
    restoreThemeLuxGlobals();
  }
});

test("[LP-0659] 远程会话有效期实时夹逼 1..720 且保存按钮仅在 busy 时禁用（无效端口点击 Toast 报错）", async () => {
  {
    const [server, React, { renderToStaticMarkup }] = await Promise.all([getSharedRemoteAccessSsrServer(), import("react"), import("react-dom/server")]);
    const coreMod = await server.ssrLoadModule("/src/pages/remote-access/CoreConfigCard.tsx");
    const renderCore = (busy, fieldErrors) =>
      renderToStaticMarkup(
        React.createElement(coreMod.CoreConfigCard, {
          settings: makeSettings({ enabled: true, port: 45221 }),
          portText: "45221",
          expiryText: "24",
          fieldErrors,
          serviceError: null,
          busy,
          activeAction: "",
          onToggleWebService: () => {},
          onSaveServiceSettings: () => {},
          onBindHostChange: () => {},
          onPortTextChange: () => {},
          onExpiryEnabledChange: () => {},
          onExpiryTextChange: () => {},
        }),
      );
    const hasDisabledAttr = tag => /\bdisabled(?:=""|="disabled"|\s|>|$)/.test(tag.replace(/\bclass="[^"]*"/g, ""));
    const invalidIdleHtml = renderCore(false, { port: "端口必须在 1–65535 之间。" });
    const saveBtnMatch = invalidIdleHtml.match(/<button\b[^>]*aria-label="保存并应用远程会话设置"[^>]*>/);
    assert.ok(saveBtnMatch, "必须渲染保存并应用远程会话设置按钮");
    assert.equal(hasDisabledAttr(saveBtnMatch[0]), false, "LP-0659：存在字段校验错误但非 busy 时保存按钮不得预禁用");

    const busyHtml = renderCore(true, {});
    const busyBtnMatch = busyHtml.match(/<button\b[^>]*aria-label="保存并应用远程会话设置"[^>]*>/);
    assert.ok(busyBtnMatch && hasDisabledAttr(busyBtnMatch[0]), "LP-0659：busy 态保存按钮必须禁用");
  }

  // 通过 AST 精确提取并核验 RemoteAccessPage 中 CoreConfigCard 的 onExpiryTextChange 实时夹逼 1..720 逻辑
  const pageAst = parseTsxFile(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access/RemoteAccessPage.tsx"));
  const coreTag = findJsxOpenings(pageAst.program, "CoreConfigCard")[0];
  const expiryAttr = getJsxAttr(coreTag, "onExpiryTextChange");
  assert.ok(expiryAttr?.value?.type === "JSXExpressionContainer", "RemoteAccessPage 必须为 CoreConfigCard 绑定 onExpiryTextChange");
  const clampMinCalls = findCalls(expiryAttr.value.expression, "Math.min");
  const clampMaxCalls = findCalls(expiryAttr.value.expression, "Math.max");
  assert.ok(
    clampMinCalls.some(c => c.arguments?.some(a => (a.type === "Literal" && a.value === 720) || a.name === "MAX_DEVICE_SESSION_HOURS")),
    "LP-0659：有效期输入须用 Math.min 夹逼上界至 720",
  );
  assert.ok(
    clampMaxCalls.some(c => c.arguments?.some(a => a.type === "Literal" && a.value === 1)),
    "LP-0659：有效期输入须用 Math.max 夹逼下界至 1",
  );
});

test("[LP-0663] PrimaryTunnelCard 三个操作按钮在加载/下载态须提供对应无障碍 aria-label", async () => {
  {
    const [server, React, { renderToStaticMarkup }] = await Promise.all([getSharedRemoteAccessSsrServer(), import("react"), import("react-dom/server")]);
    const primaryMod = await server.ssrLoadModule("/src/pages/remote-access/PrimaryTunnelCard.tsx");
    const renderPrimary = overrides =>
      renderToStaticMarkup(
        React.createElement(primaryMod.PrimaryTunnelCard, {
          settings: makeSettings({ enabled: true }),
          serviceConnected: true,
          serviceRunning: true,
          statusOk: true,
          zrok: { state: "ready", installed: true, bound: true, fixedName: "elves-demo" },
          primary: { provider: "frp", frp: { state: "ready", config: DEFAULT_FRP_CONFIG } },
          editingPrimary: "frp",
          onEditingPrimaryChange: () => {},
          busy: false,
          activeAction: "",
          primaryOperation: null,
          primaryFeedback: null,
          openingDirectory: false,
          frpConfig: DEFAULT_FRP_CONFIG,
          customPublicOrigin: false,
          frpToken: "tok",
          loadedFrpToken: "tok",
          frpTokenVisible: false,
          onFrpConfigChange: () => {},
          onFrpTokenChange: () => {},
          onFrpTokenVisibleChange: () => {},
          zrokValue: "",
          fixedNameValue: "elves-demo",
          onZrokValueChange: () => {},
          onFixedNameChange: () => {},
          onZrokAction: () => {},
          onTestZrokUrl: () => {},
          onExecutePrimary: () => {},
          onOpenFrpDirectory: () => {},
          onCopyText: () => {},
          ...overrides,
        }),
      );

    assert.match(renderPrimary({ openingDirectory: true }), /aria-label="正在打开…"/, "LP-0663：openFrpDirButton 加载态 aria-label 须为「正在打开…」");
    assert.match(renderPrimary({ primaryOperation: "test" }), /aria-label="正在处理…"/, "LP-0663：primaryTestButton 测试态 aria-label 须为「正在处理…」");
    assert.match(
      renderPrimary({
        primaryOperation: null,
        primary: { provider: "frp", frp: { state: "downloading", downloadedBytes: 1024, downloadTotalBytes: 4096, config: DEFAULT_FRP_CONFIG } },
      }),
      /aria-label="下载中…"/,
      "LP-0663：primaryTestButton 下载态 aria-label 须为「下载中…」",
    );
    assert.match(renderPrimary({ primaryOperation: "apply" }), /aria-label="正在切换…"/, "LP-0663：primaryApplyButton 切换态 aria-label 须为「正在切换…」");
  }
});

test("[LP-0409] loadDeferredModule 未传 preloadDeps 时从动态导入失败中分类断网/HTTP 500/非 JS MIME 为标准中文原因", async () => {
  const { exports } = await loadTsxModuleInNode(
    "apps/elves-workspace/src/workspace/lazyModuleLoader.tsx",
    {
      React: { createElement: () => null },
      Component: class {},
      __h: () => null,
      __Frag: () => null,
      useCallback: fn => fn,
      useEffect: () => {},
      useRef: v => ({ current: v }),
      useState: v => [typeof v === "function" ? v() : v, () => {}],
      Button: () => null,
      showToast: () => {},
      installDeferredPageDismissGuards: () => () => {},
      isNativeBackEventTarget: () => false,
    },
    ["createDeferredModuleLoaderRegistry"],
  );
  const chunkUrl = "http://127.0.0.1:46223/app/chunks/settings-demo.js";
  const cases = [
    {
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      expected: "页面模块暂不可用（网络未连接或请求被拦截），请检查网络后重试。",
    },
    {
      fetchImpl: async () => ({ ok: false, status: 500, redirected: false, type: "basic", url: chunkUrl, headers: new Headers() }),
      expected: "页面模块暂不可用（HTTP 500），请检查网络后重试。",
    },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        redirected: false,
        type: "basic",
        url: chunkUrl,
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
      }),
      expected: "页面模块暂不可用（响应类型非 JavaScript），请检查网络后重试。",
    },
  ];
  for (const c of cases) {
    const reg = exports.createDeferredModuleLoaderRegistry({
      fetchImpl: c.fetchImpl,
      getLocation: () => ({ protocol: "http:", origin: "http://127.0.0.1:46223", href: "http://127.0.0.1:46223/" }),
    });
    await assert.rejects(
      () =>
        reg.loadDeferredModule("settings", async () => {
          throw new TypeError(`Failed to fetch dynamically imported module: ${chunkUrl}`);
        }),
      err => err.message === c.expected,
    );
  }
});

test("[P0-4] InstancesSection 与 InstanceRuntimeCard 对远程端收口宿主机 CLI 安装与升级门禁（canManageRuntime）", async () => {
  const sectionSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx"), "utf8");
  assert.match(
    sectionSrc,
    /canManageRuntime=\{canOpenDesktopApi\}/,
    "InstancesSection 必须将宿主机安装/升级权限直接绑定到 canOpenDesktopApi（不耦合 canWrite，避免桌面保存忙碌期误闪现仅本机可升级）",
  );

  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  {
    const ssr = await getSharedRemoteAccessSsrServer();
    const cardMod = await ssr.ssrLoadModule("/src/pages/settings/instances/InstanceRuntimeCard.tsx");
    const baseProps = {
      instanceLabel: "Codex",
      backend: "codex",
      runtime: {
        installed: true,
        version: "0.170.0",
        latestVersion: "0.172.0",
        hasUpdate: true,
        updating: false,
        updateStrategy: "two-step",
        path: "redacted:0123456789abcdef",
      },
      disableAutoUpdate: false,
      readOnly: false,
      canWrite: true,
      canManageRuntime: false,
      runtimeOp: { phase: "idle", message: "", output: "", failedAction: "" },
      onCheckUpdate: () => {},
      onUpgrade: () => {},
      onInstall: () => {},
      onToggleDisableAutoUpdate: () => {},
      onCopyText: async () => true,
    };

    const uninstalledHtml = renderToStaticMarkup(
      React.createElement(cardMod.InstanceRuntimeCard, {
        ...baseProps,
        runtime: { installed: false, version: null, latestVersion: null, hasUpdate: false, updating: false, updateStrategy: "installable", path: "" },
      }),
    );
    assert.doesNotMatch(uninstalledHtml, /id="settings-general-version-action"/, "远程端未安装实例不得渲染一键安装按钮");
    assert.match(uninstalledHtml, /未安装/, "远程端未安装实例应展示未安装状态徽章");

    const hasUpdateHtml = renderToStaticMarkup(React.createElement(cardMod.InstanceRuntimeCard, baseProps));
    assert.doesNotMatch(hasUpdateHtml, /id="settings-general-version-action"/, "远程端有更新态不得渲染宿主机升级按钮");
    assert.match(hasUpdateHtml, /仅本机可升级/, "远程端有更新态应展示「仅本机可升级」徽章");

    const remoteCheckErrorHtml = renderToStaticMarkup(
      React.createElement(cardMod.InstanceRuntimeCard, {
        ...baseProps,
        runtime: { ...baseProps.runtime, hasUpdate: false, latestVersion: null },
        runtimeOp: { phase: "error", message: "网络超时", output: "", failedAction: "check" },
      }),
    );
    assert.match(remoteCheckErrorHtml, /id="settings-general-version-action"/, "远程端 two-step 检查更新失败后必须提供重试检查按钮");
    assert.match(remoteCheckErrorHtml, /重试检查/, "远程端 two-step 检查更新失败后按钮文案应为「重试检查」");

    const remoteCheckUpToDateHtml = renderToStaticMarkup(
      React.createElement(cardMod.InstanceRuntimeCard, {
        ...baseProps,
        runtime: { ...baseProps.runtime, hasUpdate: false, latestVersion: "0.170.0" },
        runtimeOp: { phase: "success", message: "已是最新版本", output: "", failedAction: "" },
      }),
    );
    assert.match(remoteCheckUpToDateHtml, /已是最新版本/, "远程端 two-step 检查已是最新版时应优先展示本次检查成功文案");

    const desktopHtml = renderToStaticMarkup(React.createElement(cardMod.InstanceRuntimeCard, { ...baseProps, canManageRuntime: true }));
    assert.match(desktopHtml, /id="settings-general-version-action"/, "本机桌面可写端必须正常渲染升级按钮");

    const desktopBusyHtml = renderToStaticMarkup(React.createElement(cardMod.InstanceRuntimeCard, { ...baseProps, canManageRuntime: true, canWrite: false }));
    assert.match(desktopBusyHtml, /id="settings-general-version-action"[^>]*disabled/, "本机桌面端保存/校验忙碌期应保持禁用态升级按钮");
    assert.doesNotMatch(desktopBusyHtml, /仅本机可升级/, "本机桌面端保存/校验忙碌期不得误闪现「仅本机可升级」徽章");

    // 真实加载 InstancesSection.tsx 并渲染 InstanceGeneralBody，杜绝漏解构 canOpenDesktopApi 导致的运行时 ReferenceError。
    const sectionMod = await ssr.ssrLoadModule("/src/pages/settings/instances/InstancesSection.tsx");
    const makeGeneralBodyProps = canOpenDesktopApi => ({
      ctrl: {
        s: {
          selectedId: "codex:local",
          recordIdentity: "id-codex-local",
          record: {
            backend: "codex",
            readOnly: false,
            runtime: baseProps.runtime,
            settings: { disableAutoUpdate: false },
            models: [],
          },
        },
        io: { showingSkeleton: false, detecting: false, statusMessage: "" },
        core: { patchIo: () => {} },
        currentInstance: { id: "codex:local", label: "Codex" },
        canOpenDesktopApi,
        globalReadOnly: false,
        canWrite: true,
        identityWritable: true,
        canReadPrompt: true,
        runtime: { currentOp: baseProps.runtimeOp, runAction: async () => {} },
        visibilityQueue: { savingHiddenRef: { current: false }, submitHiddenIds: () => {} },
        mutations: { saveInstancePatch: async () => {} },
      },
      runtimeBridge: { hostActions: { copyText: async () => true } },
      effectiveHidden: [],
      showManualReloadSpinner: false,
    });
    const remoteBodyHtml = renderToStaticMarkup(React.createElement(sectionMod.InstanceGeneralBody, makeGeneralBodyProps(false)));
    assert.doesNotMatch(remoteBodyHtml, /id="settings-general-version-action"/, "InstanceGeneralBody 远程态不得渲染宿主机升级按钮");
    assert.match(remoteBodyHtml, /仅本机可升级/, "InstanceGeneralBody 远程态应透传 canOpenDesktopApi=false 并展示「仅本机可升级」");
    const desktopBodyHtml = renderToStaticMarkup(React.createElement(sectionMod.InstanceGeneralBody, makeGeneralBodyProps(true)));
    assert.match(desktopBodyHtml, /id="settings-general-version-action"/, "InstanceGeneralBody 桌面态应透传 canOpenDesktopApi=true 并渲染升级按钮");

    const htmlPreviewMod = await ssr.ssrLoadModule("/src/workspace/reader/HtmlPreviewView.tsx");
    const remoteHtmlPreview = renderToStaticMarkup(
      React.createElement(htmlPreviewMod.HtmlPreviewView, {
        tab: {
          id: "html-1",
          scopeKey: "s1",
          kind: "html-preview",
          path: "index.html",
          title: "index.html",
          loadState: "error",
          errorMessage: "预览加载失败",
          htmlPreviewData: {},
        },
        onOpenSource: () => {},
      }),
    );
    assert.doesNotMatch(remoteHtmlPreview, /浏览器打开/, "远程端未传递 onOpenExternal 时 HTML 降级视图不得展示「浏览器打开」按钮");
  }
});

// 必须置于文件末尾（所有顶层 await 与 test() 之后），防止 --test-name-pattern 过滤时提前触发关闭钩子。
test.after(async () => {
  sharedRemoteAccessSsrPromise = null;
  await sharedRemoteAccessSsrLoader.closeSsr();
});
