import assert from "node:assert/strict";
import test from "node:test";

import {
  MCP_ICON_ONLY_THRESHOLD,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForServer,
  filterMcpServers,
  formatArgsText,
  formatServerTargetPreview,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  maskUrlQuery,
  parseArgsText,
  serverRequiresWslOverride,
  validateMcpDraft,
} from "../assets/harness/features/settings/mcp-header-model.js";

const LOCAL_3 = [
  { id: "codex:local", backend: "codex", name: "Codex", distribution: "", isWsl: false, available: true },
  { id: "claude:local", backend: "claude", name: "Claude", distribution: "", isWsl: false, available: true },
  { id: "antigravity:local", backend: "antigravity", name: "Antigravity", distribution: "", isWsl: false, available: true },
];

const MULTI_5 = [
  ...LOCAL_3,
  { id: "claude:wsl:u", backend: "claude", name: "Claude", distribution: "Ubuntu", isWsl: true, available: true },
  { id: "antigravity:wsl:d", backend: "antigravity", name: "Antigravity", distribution: "Debian", isWsl: true, available: false },
];

test("方案 B+ 表头阈值：<=3 宽桌面带名称，>=4 多实例及窄桌面/手机只显示图标且始终输出环境分组", () => {
  assert.equal(MCP_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyHeader(LOCAL_3), false);
  assert.equal(isIconOnlyHeader(LOCAL_3, { compact: true }), true);
  assert.equal(isIconOnlyHeader(MULTI_5), true);

  // <=3 实例仍输出默认本机分组，保证表头分组行默认常驻、高度不变
  const localGroups = groupInstancesByEnv(LOCAL_3);
  assert.equal(localGroups.length, 1);
  assert.equal(localGroups[0].isWsl, false);
  assert.equal(localGroups[0].items.length, 3);

  const multiGroups = groupInstancesByEnv(MULTI_5);
  assert.deepEqual(
    multiGroups.map(g => ({ isWsl: g.isWsl, distro: g.distro, count: g.items.length })),
    [
      { isWsl: false, distro: "", count: 3 },
      { isWsl: true, distro: "Ubuntu", count: 1 },
      { isWsl: true, distro: "Debian", count: 1 },
    ],
  );

  // 列宽：带名称模式保护 Antigravity 不截断，纯图标模式收紧至 58px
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

test("Windows 路径与 cmd /c 包装检测、URL 脱敏及参数引号解析", () => {
  assert.equal(
    serverRequiresWslOverride({ transport: "stdio", command: "cmd", args: ["/c", "npx", "-y", "context7-mcp"] }),
    false,
  );
  assert.equal(
    serverRequiresWslOverride({ transport: "stdio", command: "cmd", args: ["/c", "E:\\tools\\my.exe"] }),
    true,
  );
  assert.equal(
    serverRequiresWslOverride({ transport: "stdio", command: "powershell", args: ["-File", "run.ps1"] }),
    true,
  );
  assert.equal(
    serverRequiresWslOverride({ transport: "stdio", command: "E:\\Tools\\gitnest.exe", args: ["--stdio"] }),
    true,
  );
  assert.equal(
    serverRequiresWslOverride({
      transport: "stdio",
      command: "E:\\Tools\\gitnest.exe",
      args: ["--stdio"],
      wslCommand: "/usr/local/bin/gitnest",
    }),
    false,
  );

  assert.equal(
    maskUrlQuery("https://mcp.exa.ai/mcp?exaApiKey=secret123&lang=zh"),
    "mcp.exa.ai/mcp?exaApiKey=•••&lang=•••",
  );
  assert.equal(
    formatServerTargetPreview({ transport: "http", url: "https://mcp.exa.ai/mcp?k=1" }, true),
    "",
  );

  const parsed = parseArgsText('-y "@upstash/context7-mcp" --dir "C:\\My Folder"');
  assert.deepEqual(parsed, ["-y", "@upstash/context7-mcp", "--dir", "C:\\My Folder"]);
  assert.equal(formatArgsText(["-y", "a b"]), '-y "a b"');
});

test("筛选计数与表单校验", () => {
  const servers = [
    { id: "context7", transport: "stdio", command: "npx", args: ["-y", "context7"], enabled: { "codex:local": true, "claude:local": true } },
    { id: "tavily", transport: "sse", url: "https://mcp.tavily.com/mcp", enabled: { "codex:local": false } },
  ];
  assert.equal(enabledCountForServer(servers[0], LOCAL_3), 2);
  assert.equal(enabledCountForInstance(LOCAL_3[0], servers), 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { filter: "enabled" }).length, 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { filter: "disabled" }).length, 1);
  assert.equal(filterMcpServers(servers, LOCAL_3, { query: "tavily" }).length, 1);

  const dup = validateMcpDraft(
    { id: "context7", transport: "stdio", command: "npx", envRows: [] },
    { mode: "create", existingIds: new Set(["context7"]) },
  );
  assert.equal(dup.valid, false);
  assert.match(dup.errors.id, /已存在/);

  const badUrl = validateMcpDraft(
    { id: "my-http", transport: "http", url: "ftp://invalid", headerRows: [] },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(badUrl.valid, false);
  assert.match(badUrl.errors.url, /http/);

  const wslArgsOnly = validateMcpDraft(
    { id: "my-wsl", transport: "stdio", command: "npx", wslCommand: "", wslArgsText: "-y demo", envRows: [] },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(wslArgsOnly.valid, false);
  assert.match(wslArgsOnly.errors.wslCommand, /WSL 启动命令/);

  const ok = validateMcpDraft(
    { id: "my-http", transport: "http", url: "https://mcp.example.com/mcp", headerRows: [{ key: "Authorization", value: "Bearer x" }] },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(ok.valid, true);
});
