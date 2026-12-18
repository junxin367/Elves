import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { maskAccountEmail } from "../assets/harness/format.js";
import * as harnessBgPresets from "../assets/harness/features/appearance/background-presets.js";
import { loadHarnessCss } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const settingsModel = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/settingsModel.ts");
const settingsAdapter = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/settingsAdapter.ts");
const navMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/navigation.ts");
const colorFontMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/appearanceColorFont.ts");
const apiModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/instanceApiModel.ts");
const permModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/permissionsModel.ts");
const instModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/instanceSettingsModel.ts");
const sharedModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/sharedSettingsModel.ts");
const appearanceModelMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/model/appearanceModel.ts");
const configAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/configAdapter.ts");
const httpClientMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/httpClient.ts");
const sharedAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/sharedAdapter.ts");
const instAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/instanceAdapter.ts");
const extAdapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/adapter/extensionAdapter.ts");

const {
  applySharedPreferencesToInstances,
  buildMcpServerPayload,
  buildSharedSettingsPatch,
  computeInstanceDisplayed,
  createDefaultSettingsApiAdapter,
  normalizeEnvironmentInstances,
} = settingsAdapter;

const {
  APPEARANCE_BOUNDS,
  BUILTIN_THEME_PRESETS,
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_CONVERSATION_NAMING_PROMPT,
  MATRIX_ICON_ONLY_THRESHOLD,
  REASONING_EFFORT_FIELD_LABEL,
  REASONING_EFFORT_LABELS,
  buildExtensionMatrixRows,
  buildReasoningEffortOptions,
  canManageExtensionOnDesktop,
  canOpenInstanceApiSettings,
  clampAppearanceSettings,
  clampReasoningEffort,
  computeControlFontSizes,
  detectSharedSettingsConflict,
  formatReasoningEffortLabel,
  formatSendShortcutLabels,
  groupInstancesByEnvironment,
  isGemini4Model,
  isGemini4XhighModel,
  isIconOnlyMatrixHeader,
  mergeSharedSettingsDraft,
  resolveSupportedReasoningEfforts,
  validateConversationNamingDraft,
  validateMcpEntryDraft,
} = settingsModel;

/* ---------- 1. 外观默认值与钳位校验 ---------- */

test("clampAppearanceSettings：默认字号与外观边界严格对齐产品规范（14px / 12px / 13px）", () => {
  const defaults = clampAppearanceSettings();
  assert.equal(defaults.fontSize, 14);
  assert.equal(defaults.codeFontSize, 12);
  assert.equal(defaults.fileReadingFontSize, 13);
  assert.equal(defaults.contrast, 45);
  assert.equal(defaults.backgroundPreset, "parity-mist");
  assert.equal(defaults.backgroundOpacity, 30);
  assert.equal(defaults.backgroundFit, "cover");
  assert.equal(defaults.conversationWidth, 950);
  assert.equal(defaults.liveThreadCacheLimit, 4);
  assert.equal(defaults.themePreset, "elver");
  assert.equal(defaults.themeMode, "system");
  assert.deepEqual(defaults, DEFAULT_APPEARANCE_SETTINGS);

  // 确认内置预设包含 Elver / ChatGPT / VS Code Plus
  assert.deepEqual(
    BUILTIN_THEME_PRESETS.map(p => p.id),
    ["elver", "chatgpt", "vscode-plus"],
  );

  // 派生控件字号换算（14px -> 14 / 13 / 12 / 11；16px -> 16 / 15 / 14 / 13；18px -> 18 / 17 / 15 / 14）
  assert.deepEqual(computeControlFontSizes(14), { lg: 14, md: 13, sm: 12, description: 11 });
  assert.deepEqual(computeControlFontSizes(16), { lg: 16, md: 15, sm: 14, description: 13 });
  assert.deepEqual(computeControlFontSizes(18), { lg: 18, md: 17, sm: 15, description: 14 });
});

test("clampAppearanceSettings：上下越界、小数、字符串与非法输入均正确钳位或回退", () => {
  // 下界钳位
  const belowMin = clampAppearanceSettings({
    fontSize: 4,
    codeFontSize: 2,
    fileReadingFontSize: 1,
    contrast: -20,
    backgroundOpacity: 0,
    conversationWidth: 100,
    liveThreadCacheLimit: 0,
  });
  assert.equal(belowMin.fontSize, APPEARANCE_BOUNDS.fontSize.min); // 10
  assert.equal(belowMin.codeFontSize, APPEARANCE_BOUNDS.codeFontSize.min); // 8
  assert.equal(belowMin.fileReadingFontSize, APPEARANCE_BOUNDS.fileReadingFontSize.min); // 6
  assert.equal(belowMin.contrast, APPEARANCE_BOUNDS.contrast.min); // 0
  assert.equal(belowMin.backgroundOpacity, APPEARANCE_BOUNDS.backgroundOpacity.min); // 1
  assert.equal(belowMin.conversationWidth, APPEARANCE_BOUNDS.conversationWidth.min); // 320
  assert.equal(belowMin.liveThreadCacheLimit, APPEARANCE_BOUNDS.liveThreadCacheLimit.min); // 1

  // 上界钳位（三项字号上限统一 32px）
  const aboveMax = clampAppearanceSettings({
    fontSize: 99,
    codeFontSize: 64,
    fileReadingFontSize: 48,
    contrast: 150,
    backgroundOpacity: 180,
    conversationWidth: 9999,
    liveThreadCacheLimit: 100,
  });
  assert.equal(aboveMax.fontSize, 32);
  assert.equal(aboveMax.codeFontSize, 32);
  assert.equal(aboveMax.fileReadingFontSize, 32);
  assert.equal(aboveMax.contrast, 100);
  assert.equal(aboveMax.backgroundOpacity, 100);
  assert.equal(aboveMax.conversationWidth, 3840);
  assert.equal(aboveMax.liveThreadCacheLimit, 20);

  // 小数取整、数字字符串、旧版 "auto" 主题模式与无效字段回退基线
  const base = clampAppearanceSettings({
    themeMode: "dark",
    themePreset: "chatgpt",
    fontSize: 16,
    conversationWidth: 1100,
    backgroundFit: "contain",
  });
  const patched = clampAppearanceSettings(
    {
      themeMode: "auto",
      themePreset: "INVALID PRESET!",
      fontSize: "17.6",
      codeFontSize: Number.NaN,
      fileReadingFontSize: Number.POSITIVE_INFINITY,
      contrast: "62.4",
      backgroundOpacity: "not-a-number",
      backgroundFit: "stretch",
      conversationWidth: null,
      liveThreadCacheLimit: "9",
      uiFont: "Inter;bad{}",
      codeFont: "JetBrains Mono",
    },
    base,
  );
  assert.equal(patched.themeMode, "system");
  assert.equal(patched.themePreset, "chatgpt");
  assert.equal(patched.fontSize, 18);
  assert.equal(patched.codeFontSize, 12);
  assert.equal(patched.fileReadingFontSize, 13);
  assert.equal(patched.contrast, 62);
  assert.equal(patched.backgroundPreset, "parity-mist");
  assert.equal(patched.backgroundOpacity, 30);
  assert.equal(patched.backgroundFit, "contain");
  assert.equal(patched.conversationWidth, 1100);
  assert.equal(patched.liveThreadCacheLimit, 9);
  assert.equal(patched.uiFont, "");
  assert.equal(patched.codeFont, "JetBrains Mono");
});

/* ---------- 2. Gemini 4 与通用思考深度能力表 ---------- */

test("resolveSupportedReasoningEfforts：Gemini 4 Neon / Hydrogen 开放 xhigh 且全系不暴露 minimal", () => {
  const xhighModels = [
    "gemini-4-neon",
    "google/gemini-4-neon",
    "models/gemini-4-neon-xhigh",
    "gemini/gemini-4-neon-20260501",
    "Gemini 4 Neon",
    "gemini-4-hydrogen",
    "google/gemini-4-hydrogen-tiered-high",
    "team/gemini-4-hydrogen-xhigh",
    "Gemini 4 Hydrogen",
  ];

  for (const modelId of xhighModels) {
    assert.equal(isGemini4Model(modelId), true, `${modelId} 应识别为 Gemini 4`);
    assert.equal(isGemini4XhighModel(modelId), true, `${modelId} 应支持 xhigh`);
    const resolved = resolveSupportedReasoningEfforts(modelId);
    assert.deepEqual(resolved, ["low", "medium", "high", "xhigh"], `${modelId} 默认思考深度表不匹配`);
    assert.equal(resolved.includes("minimal"), false, `${modelId} 严禁暴露 minimal`);

    // 即使上游目录传入 minimal 或 max/ultra，也必须过滤 minimal 并保持 Neon/Hydrogen 支持上限 xhigh
    const withExplicit = resolveSupportedReasoningEfforts(modelId, ["minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(withExplicit, ["low", "medium", "high", "xhigh"]);
    assert.equal(withExplicit.includes("minimal"), false);

    // 钳位校验：选择 xhigh 必须保留 xhigh，绝不降成 high；过低 minimal 抬升至 low
    assert.equal(clampReasoningEffort(modelId, "xhigh"), "xhigh");
    assert.equal(clampReasoningEffort(modelId, "minimal"), "low");
  }
});

test("resolveSupportedReasoningEfforts：Gemini 4 Carbon / Argon 及未确认 4 代截断为 high 且不暴露 minimal", () => {
  const highCappedModels = [
    "gemini-4-carbon",
    "google/gemini-4-carbon-xhigh",
    "Gemini 4 Carbon",
    "gemini-4-argon",
    "models/gemini-4-argon-preview",
    "gemini-4-argon-xhigh",
    "Gemini 4 Argon",
    "gemini-4-pro",
    "gemini-4",
  ];

  for (const modelId of highCappedModels) {
    assert.equal(isGemini4Model(modelId), true, `${modelId} 应识别为 Gemini 4`);
    assert.equal(isGemini4XhighModel(modelId), false, `${modelId} 禁止开放 xhigh`);
    const resolved = resolveSupportedReasoningEfforts(modelId);
    assert.deepEqual(resolved, ["low", "medium", "high"], `${modelId} 最高应截断为 high`);
    assert.equal(resolved.includes("xhigh"), false, `${modelId} 不得暴露 xhigh`);
    assert.equal(resolved.includes("minimal"), false, `${modelId} 严禁暴露 minimal`);

    // 上游若误报 minimal / xhigh，必须剥离 minimal 并将 xhigh 截断为 high
    const withExplicit = resolveSupportedReasoningEfforts(modelId, ["minimal", "low", "medium", "high", "xhigh"]);
    assert.deepEqual(withExplicit, ["low", "medium", "high"]);

    // 仅传 ["low", "xhigh"] 时 xhigh 截断归并到 high
    const xhighOnly = resolveSupportedReasoningEfforts(modelId, ["low", "xhigh"]);
    assert.deepEqual(xhighOnly, ["low", "high"]);

    // 钳位校验：xhigh 必须截断为 high，minimal 抬升为 low
    assert.equal(clampReasoningEffort(modelId, "xhigh"), "high");
    assert.equal(clampReasoningEffort(modelId, "minimal"), "low");
  }
});

test("resolveSupportedReasoningEfforts：其他模型家族与标准中文「思考深度」标签严格对齐", () => {
  assert.equal(REASONING_EFFORT_FIELD_LABEL, "思考深度");
  assert.deepEqual(REASONING_EFFORT_LABELS, {
    none: "无",
    minimal: "最低",
    low: "轻度",
    medium: "中",
    high: "高",
    xhigh: "极高",
    max: "Max",
    ultra: "Ultra",
  });
  assert.equal(formatReasoningEffortLabel("xhigh"), "极高");
  assert.equal(formatReasoningEffortLabel("max"), "Max");
  assert.equal(formatReasoningEffortLabel("ultra"), "Ultra");

  // Gemini 3 系列沿用各自能力
  assert.deepEqual(resolveSupportedReasoningEfforts("gemini-3.0-pro"), ["low", "high"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("gemini-3.1-pro"), ["low", "medium", "high"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("gemini-3-flash"), ["minimal", "low", "medium", "high"]);

  // Claude / GPT / DeepSeek
  assert.deepEqual(resolveSupportedReasoningEfforts("claude-opus-4-7"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("claude-sonnet-4-6"), ["low", "medium", "high", "max"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("gpt-6.1-sol"), ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  assert.deepEqual(resolveSupportedReasoningEfforts("deepseek-r1"), ["high", "max"]);

  // 非 Gemini 4 模型透传显式目录并按标准顺序排序
  assert.deepEqual(resolveSupportedReasoningEfforts("custom-model", [{ reasoningEffort: "high" }, "low", { effort: "xhigh" }, "low"]), [
    "low",
    "high",
    "xhigh",
  ]);

  // buildReasoningEffortOptions 返回标准中文标签选项
  const neonOptions = buildReasoningEffortOptions("gemini-4-neon");
  assert.deepEqual(neonOptions, [
    { value: "low", label: "轻度" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
  ]);
});

/* ---------- 3. 跨实例 MCP / Skills 扩展矩阵过滤与归并 ---------- */

test("buildExtensionMatrixRows：跨实例同名条目自动归并并生成完整 (entryId × instanceId) 矩阵", () => {
  const instances = [
    { id: "codex:local", name: "Codex", backend: "codex", available: true, isWsl: false },
    { id: "claude:wsl-us", name: "Claude", backend: "claude", available: true, isWsl: true, distribution: "wsl-elves-us" },
    { id: "antigravity:local", name: "Antigravity", backend: "antigravity", available: false, isWsl: false, error: "CLI 未启动" },
  ];

  // 同名 context7 拆分成两条按实例上报的记录，应自动归并为单行矩阵
  const entries = [
    {
      id: "context7",
      kind: "mcp",
      scope: "user",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      instanceId: "codex:local",
      enabled: true,
    },
    {
      id: "context7",
      kind: "mcp",
      description: "文档检索 MCP",
      enabled: { "claude:wsl-us": true, "antigravity:local": true },
    },
    {
      id: "internal-sse",
      kind: "mcp",
      scope: "project",
      transport: "sse",
      url: "https://mcp.internal.example/sse?token=secret123&env=dev",
      enabled: { "codex:local": false, "claude:wsl-us": false },
    },
  ];

  const rows = buildExtensionMatrixRows(instances, entries);
  assert.equal(rows.length, 2, "重复 id 应归并为 1 行，总计 2 行");

  const ctxRow = rows[0];
  assert.equal(ctxRow.id, "context7");
  assert.equal(ctxRow.description, "文档检索 MCP");
  assert.equal(ctxRow.targetPreview, "npx -y @upstash/context7-mcp");
  assert.equal(ctxRow.cells.length, 3);
  assert.equal(ctxRow.cellsByInstance["codex:local"].enabled, true);
  assert.equal(ctxRow.cellsByInstance["claude:wsl-us"].enabled, true);
  // 不可用实例即便原映射为 true，单元格也必须标为 available=false / enabled=false，并保留原因
  assert.equal(ctxRow.cellsByInstance["antigravity:local"].available, false);
  assert.equal(ctxRow.cellsByInstance["antigravity:local"].enabled, false);
  assert.equal(ctxRow.cellsByInstance["antigravity:local"].disabledReason, "CLI 未启动");
  assert.equal(ctxRow.enabledCount, 2);
  assert.equal(ctxRow.availableCount, 2);
  assert.equal(ctxRow.allEnabled, true);
  assert.deepEqual(ctxRow.bulkEnableTargets, []);
  assert.deepEqual(ctxRow.bulkDisableTargets, ["codex:local", "claude:wsl-us"]);

  // URL 查询参数自动脱敏
  const sseRow = rows[1];
  assert.equal(sseRow.targetPreview, "mcp.internal.example/sse?token=•••&env=•••");
  assert.equal(sseRow.enabledCount, 0);
  assert.deepEqual(sseRow.bulkEnableTargets, ["codex:local", "claude:wsl-us"]);
});

test("buildExtensionMatrixRows：支持 query / scopeFilter / backendFilter 过滤与远程脱敏隔离", () => {
  const instances = [
    { id: "codex:local", name: "Codex", backend: "codex", available: true, isWsl: false, readsAgentsSkills: true },
    { id: "claude:local", name: "Claude", backend: "claude", available: true, isWsl: false },
    { id: "antigravity:local", name: "Antigravity", backend: "antigravity", available: true, isWsl: false, readsAgentsSkills: true },
    { id: "codex:wsl-ubuntu", name: "Codex WSL", backend: "codex", available: true, isWsl: true, distribution: "Ubuntu" },
  ];

  // >=4 实例切换纯图标表头，环境分组正确合并相邻同环境
  assert.equal(MATRIX_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyMatrixHeader(instances), true);
  assert.equal(isIconOnlyMatrixHeader(instances.slice(0, 3)), false);
  assert.equal(isIconOnlyMatrixHeader(instances.slice(0, 2), true), true);
  const envGroups = groupInstancesByEnvironment(instances);
  assert.deepEqual(
    envGroups.map(g => ({ key: g.key, count: g.items.length })),
    [
      { key: "local", count: 3 },
      { key: "wsl:Ubuntu", count: 1 },
    ],
  );

  const skills = [
    {
      id: "root-cause-analysis",
      name: "根因分析",
      kind: "skill",
      scope: "user",
      description: "系统性定位软件缺陷根因",
      path: "C:/Users/demo/.agents/skills/root-cause-analysis/SKILL.md",
      content: "# Secret local workflow",
      enabled: { "codex:local": true, "claude:local": false, "antigravity:local": true },
    },
    {
      id: "project-lint",
      name: "项目规范检查",
      kind: "skill",
      scope: "project",
      description: "仓库内项目级检查脚本",
      path: "E:/repo/.claude/skills/project-lint/SKILL.md",
      enabled: { "codex:local": false, "claude:local": false },
    },
  ];

  // scopeFilter: enabled / disabled / project
  assert.deepEqual(
    buildExtensionMatrixRows(instances, skills, { scopeFilter: "enabled" }).map(r => r.id),
    ["root-cause-analysis"],
  );
  assert.deepEqual(
    buildExtensionMatrixRows(instances, skills, { scopeFilter: "disabled" }).map(r => r.id),
    ["project-lint"],
  );
  assert.deepEqual(
    buildExtensionMatrixRows(instances, skills, { scopeFilter: "project" }).map(r => r.id),
    ["project-lint"],
  );

  // backendFilter 仅保留 claude 实例列，并按可见实例重算 enabledCount
  const claudeOnly = buildExtensionMatrixRows(instances, skills, { backendFilter: "claude", scopeFilter: "enabled" });
  assert.equal(claudeOnly.length, 0, "root-cause-analysis 在 claude:local 未启用，过滤后应为 0 行");

  const codexOnly = buildExtensionMatrixRows(instances, skills, { backendFilter: "codex" });
  assert.equal(codexOnly[0].cells.length, 2);
  assert.deepEqual(
    codexOnly[0].cells.map(c => c.instanceId),
    ["codex:local", "codex:wsl-ubuntu"],
  );

  // 远程脱敏（remoteMasked: true）：隐藏 path / content，且路径关键字不得被搜索命中
  const localPathSearch = buildExtensionMatrixRows(instances, skills, { query: "Users/demo", remoteMasked: false });
  assert.equal(localPathSearch.length, 1);
  assert.equal(localPathSearch[0].path, "C:/Users/demo/.agents/skills/root-cause-analysis/SKILL.md");

  const remotePathSearch = buildExtensionMatrixRows(instances, skills, { query: "Users/demo", remoteMasked: true });
  assert.equal(remotePathSearch.length, 0, "远程脱敏态不得泄露或匹配本机路径");
  const remoteRows = buildExtensionMatrixRows(instances, skills, { remoteMasked: true });
  assert.equal(remoteRows[0].path, "");
  assert.equal(remoteRows[0].content, "");

  // MCP 表单校验
  assert.equal(validateMcpEntryDraft({ id: "", transport: "stdio", command: "" }).valid, false);
  assert.equal(
    validateMcpEntryDraft({ id: "context7", transport: "stdio", command: "npx" }, { mode: "create", existingIds: new Set(["context7"]) }).valid,
    false,
  );
  assert.equal(validateMcpEntryDraft({ id: "remote-mcp", transport: "http", url: "ftp://invalid" }).valid, false);
  assert.equal(validateMcpEntryDraft({ id: "remote-mcp", transport: "http", url: "https://mcp.example.com" }).valid, true);
});

/* ---------- 4. 共享设置 revision 冲突防覆盖逻辑 ---------- */

test("detectSharedSettingsConflict：存在未保存本地草稿且版本不一致时返回冲突态，严禁静默覆盖", () => {
  // 核心冲突场景：服务端版本前进 + 存在未保存本地草稿
  const forwardConflict = detectSharedSettingsConflict({
    localRevision: 5,
    serverRevision: 6,
    hasLocalDraft: true,
  });
  assert.equal(forwardConflict.hasConflict, true);
  assert.equal(forwardConflict.canAutoApplyServer, false);
  assert.equal(forwardConflict.revisionMismatch, true);
  assert.equal(forwardConflict.action, "prompt-merge");
  assert.match(forwardConflict.message, /v5\s*→\s*v6/);

  // 反向/异常版本不一致 + 存在本地草稿：仍返回冲突态，严禁静默丢弃草稿
  const reverseConflict = detectSharedSettingsConflict({
    localRevision: 8,
    serverRevision: 7,
    hasLocalDraft: true,
  });
  assert.equal(reverseConflict.hasConflict, true);
  assert.equal(reverseConflict.canAutoApplyServer, false);
  assert.equal(reverseConflict.action, "prompt-merge");

  // 服务重启 epoch 变更 + 存在本地草稿：即使数字版本相同也必须返回冲突态
  const epochConflict = detectSharedSettingsConflict({
    localRevision: 3,
    serverRevision: 3,
    localEpoch: "epoch-a",
    serverEpoch: "epoch-b",
    hasLocalDraft: true,
  });
  assert.equal(epochConflict.hasConflict, true);
  assert.equal(epochConflict.epochChanged, true);
  assert.equal(epochConflict.canAutoApplyServer, false);
  assert.equal(epochConflict.action, "prompt-merge");

  // 版本一致 + 存在本地草稿：无冲突，正常编辑
  const sameRevision = detectSharedSettingsConflict({
    localRevision: 5,
    serverRevision: 5,
    hasLocalDraft: true,
  });
  assert.equal(sameRevision.hasConflict, false);
  assert.equal(sameRevision.canAutoApplyServer, false);
  assert.equal(sameRevision.action, "none");

  // 无本地草稿 + 服务端版本前进：允许安全自动刷新
  const autoRefresh = detectSharedSettingsConflict({
    localRevision: 5,
    serverRevision: 7,
    hasLocalDraft: false,
  });
  assert.equal(autoRefresh.hasConflict, false);
  assert.equal(autoRefresh.canAutoApplyServer, true);
  assert.equal(autoRefresh.action, "auto-refresh");

  // 无本地草稿 + 同 epoch 迟到旧快照：忽略防止状态回滚
  const staleSnapshot = detectSharedSettingsConflict({
    localRevision: 7,
    serverRevision: 6,
    localEpoch: "epoch-a",
    serverEpoch: "epoch-a",
    hasLocalDraft: false,
  });
  assert.equal(staleSnapshot.hasConflict, false);
  assert.equal(staleSnapshot.canAutoApplyServer, false);
  assert.equal(staleSnapshot.shouldIgnoreStale, true);
  assert.equal(staleSnapshot.action, "ignore-stale");
});

test("mergeSharedSettingsDraft：三方合并采纳服务端无冲突改动并完整保留本地编辑字段", () => {
  const base = {
    conversationWidth: 950,
    sendShortcut: "ctrl_enter",
    sessionSendMode: "queue",
  };
  const server = {
    conversationWidth: 1120, // 服务端改了宽度
    sendShortcut: "enter", // 服务端和本地都改了，但方向不同
    sessionSendMode: "queue",
  };
  const localDraft = {
    conversationWidth: 950, // 本地未改
    sendShortcut: "ctrl_enter", // 未改？改为不同值模拟冲突
    sessionSendMode: "steer", // 仅本地修改
  };

  // 先测无重叠冲突：width 采纳服务端 1120，sendShortcut 采纳服务端 enter，sessionSendMode 保留本地 steer
  const cleanMerge = mergeSharedSettingsDraft(server, localDraft, base);
  assert.deepEqual(cleanMerge.merged, {
    conversationWidth: 1120,
    sendShortcut: "enter",
    sessionSendMode: "steer",
  });
  assert.deepEqual(cleanMerge.adoptedFromServer.sort(), ["conversationWidth", "sendShortcut"]);
  assert.deepEqual(cleanMerge.preservedFromLocal, ["sessionSendMode"]);
  assert.deepEqual(cleanMerge.conflictedFields, []);

  // 再测同字段双端冲突：双方均修改 conversationWidth，保留本地草稿 1280 并显式标出 conflictedFields
  const conflictedMerge = mergeSharedSettingsDraft({ ...base, conversationWidth: 1120 }, { ...base, conversationWidth: 1280 }, base);
  assert.equal(conflictedMerge.merged.conversationWidth, 1280);
  assert.deepEqual(conflictedMerge.conflictedFields, ["conversationWidth"]);
});

/* ---------- 5. 平台快捷键、能力边界与命名校验 ---------- */

test("平台快捷键与能力边界：macOS/Win 快捷键区分、Antigravity 与远程网页禁用桌面 API 入口", () => {
  const macLabels = formatSendShortcutLabels("ctrl_enter", { isMac: true });
  assert.equal(macLabels.ctrlEnterOptionLabel, "⌘ + Enter");
  assert.equal(macLabels.settingSummary, "⌘ + Enter 发送，Enter 换行");

  const winLabels = formatSendShortcutLabels("enter", { isMac: false });
  assert.equal(winLabels.ctrlEnterOptionLabel, "Ctrl + Enter");
  assert.equal(winLabels.settingSummary, "Enter 发送，Ctrl + Enter 换行");

  const desktopCaps = { desktopInstanceApiSettings: true, desktopMcpManagement: true, desktopSkillsManagement: true };
  const webCaps = { desktopInstanceApiSettings: false, desktopMcpManagement: false, desktopSkillsManagement: false };

  // 桌面端仅 Codex / Claude 允许单实例 API 设置，Antigravity 严格禁用
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, desktopCaps, false), true);
  assert.equal(canOpenInstanceApiSettings({ backend: "claude", installed: true, canConfigureApi: true }, desktopCaps, false), true);
  assert.equal(canOpenInstanceApiSettings({ backend: "antigravity", installed: true, canConfigureApi: true }, desktopCaps, false), false);
  // 网页 / PWA / Android 与只读态一律禁止
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, webCaps, false), false);
  assert.equal(canOpenInstanceApiSettings({ backend: "codex", installed: true, canConfigureApi: true }, desktopCaps, true), false);

  assert.equal(canManageExtensionOnDesktop("mcp", desktopCaps, false), true);
  assert.equal(canManageExtensionOnDesktop("mcp", webCaps, false), false);
  assert.equal(canManageExtensionOnDesktop("skill", desktopCaps, true), false);

  // 会话命名校验：标题长度（10～120）与提示词非空强校验（严格对齐 Rust conversation_naming.rs:200）
  assert.ok(DEFAULT_CONVERSATION_NAMING_PROMPT.trim().length > 20, "内置默认会话命名提示词必须非空");
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
      maxTitleChars: 36,
      refreshEnabled: true,
    }).valid,
    true,
  );
  // 留空或纯空白提示词必须拒绝，避免提交后端触发 400
  const emptyPromptCheck = validateConversationNamingDraft({
    enabled: true,
    instanceId: "codex:local",
    model: "gpt-5",
    systemPrompt: "",
    maxTitleChars: 36,
    refreshEnabled: true,
  });
  assert.equal(emptyPromptCheck.valid, false);
  assert.ok(emptyPromptCheck.promptError);
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: "   \n\t  ",
      maxTitleChars: 36,
      refreshEnabled: true,
    }).valid,
    false,
  );
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: "bad\u0007control",
      maxTitleChars: 36,
      refreshEnabled: true,
    }).valid,
    false,
  );
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
      maxTitleChars: 9,
      refreshEnabled: true,
    }).valid,
    false,
  );
  assert.equal(
    validateConversationNamingDraft({
      enabled: true,
      instanceId: "codex:local",
      model: "gpt-5",
      systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
      maxTitleChars: 121,
      refreshEnabled: true,
    }).valid,
    false,
  );
});

test("R1-B P0-3：SettingsApiAdapter 真实对接后端 5 组设置端点、回填服务端 revision 并按需拉取 Skill 详情", async () => {
  const requests = [];
  const adapter = createDefaultSettingsApiAdapter({
    request: async (apiPath, options = {}) => {
      requests.push({ apiPath, method: options.method, body: options.body });
      if (apiPath === "/api/settings/shared" && options.method === "GET") {
        return {
          ok: true,
          snapshot: {
            epoch: "ep-1",
            revision: 7,
            settings: {
              conversationWidth: 1080,
              projectThreadLimit: 20,
              sendShortcut: "enter",
              sessionSendMode: "steer",
              conversationNaming: {
                enabled: true,
                instanceId: "codex:local",
                model: "gpt-5.4",
                systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
                maxTitleChars: 42,
                refreshEnabled: true,
              },
            },
          },
        };
      }
      if (apiPath === "/api/settings/shared" && options.method === "POST") {
        // 模拟后端跳号返回权威 revision=12（而非盲猜 prev+1=8）
        return {
          ok: true,
          snapshot: {
            epoch: "ep-1",
            revision: 12,
            settings: {
              conversationWidth: 1200,
              projectThreadLimit: 20,
              sendShortcut: "enter",
              sessionSendMode: "steer",
              conversationNaming: {
                enabled: true,
                instanceId: "codex:local",
                model: "gpt-5.4",
                systemPrompt: DEFAULT_CONVERSATION_NAMING_PROMPT,
                maxTitleChars: 42,
                refreshEnabled: true,
              },
            },
          },
        };
      }
      if (apiPath === "/api/settings/conversation-naming") {
        return {
          ok: true,
          defaults: {
            enabled: false,
            instanceId: "codex:local",
            model: "",
            systemPrompt: "SERVER_DEFAULT_NAMING_PROMPT",
            maxTitleChars: 36,
            refreshEnabled: true,
          },
          status: {},
        };
      }
      if (apiPath === "/api/settings/environments") {
        return {
          ok: true,
          environments: [],
          types: [],
          instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
        };
      }
      if (apiPath === "/api/settings/mcp") {
        return {
          ok: true,
          registryRevision: "mcp-rev-2",
          desktopManagement: true,
          remoteMasked: false,
          readOnly: false,
          instances: [{ id: "codex:local", name: "Codex", backend: "codex", available: true, revision: "inst-rev-1" }],
          servers: [{ id: "context7", transport: "stdio", command: "npx", args: ["-y", "ctx7"], enabled: { "codex:local": true } }],
          discovered: [],
        };
      }
      if (apiPath === "/api/settings/skills") {
        if (options.body?.action === "detail") {
          return {
            ok: true,
            id: "rca",
            name: "根因分析",
            description: "分析缺陷根因",
            body: "# Body",
            skillMd: "---\nname: rca\n---\n# Body",
            files: [{ path: "SKILL.md", bytes: 24 }],
            fileCount: 1,
            totalBytes: 24,
            canonicalPath: "C:/Users/demo/.agents/skills/rca",
            isExternalLink: false,
            targetPaths: [],
          };
        }
        return {
          ok: true,
          registryRevision: "skill-rev-1",
          canonicalDirPath: "C:/Users/demo/.agents/skills",
          desktopManagement: true,
          remoteMasked: false,
          readOnly: false,
          instances: [{ id: "codex:local", name: "Codex", backend: "codex", available: true, revision: "s-inst-1" }],
          skills: [{ id: "rca", name: "根因分析", description: "分析缺陷根因", fileCount: 1, totalBytes: 24, enabled: { "codex:local": true } }],
          discovered: [],
        };
      }
      throw new Error(`未预期请求: ${apiPath}`);
    },
  });

  const snap = await adapter.readSharedSettings();
  assert.equal(snap.revision, 7);
  assert.equal(snap.settings.projectThreadLimit, 20);

  const patch = buildSharedSettingsPatch(snap.settings, { ...snap.settings, conversationWidth: 1200 });
  assert.deepEqual(patch, { conversationWidth: 1200 });

  const saved = await adapter.saveSharedSettings({
    patch,
    expectedRevision: snap.revision,
    base: snap.rawSettings,
  });
  assert.equal(saved.revision, 12, "必须回填服务端返回的权威 revision，绝不盲猜 prev + 1");
  const saveReq = requests.find(r => r.apiPath === "/api/settings/shared" && r.method === "POST");
  assert.equal(saveReq.body.operation, "save");
  assert.equal(saveReq.body.expectedRevision, 7);
  assert.deepEqual(saveReq.body.patch, { conversationWidth: 1200 });

  const namingDefaults = await adapter.readConversationNamingDefaults();
  assert.equal(namingDefaults.defaults.systemPrompt, "SERVER_DEFAULT_NAMING_PROMPT");

  const envs = await adapter.readEnvironments(true);
  assert.equal(envs.instances.length, 1);
  assert.deepEqual(requests.find(r => r.apiPath === "/api/settings/environments")?.body, { force: true });

  await adapter.upsertMcp({
    mode: "edit",
    draft: { id: "context7", transport: "stdio", command: "npx", argsText: "-y ctx7" },
    expectedRegistryRevision: "mcp-rev-1",
    expectedInstanceRevisions: { "codex:local": "inst-rev-1" },
  });
  const upsertReq = requests.find(r => r.apiPath === "/api/settings/mcp");
  assert.equal(upsertReq.body.action, "upsert");
  assert.equal(upsertReq.body.mode, "update", "编辑模式必须映射为 Rust 协议要求的 mode='update'");

  const detail = await adapter.readSkillDetail("rca");
  assert.equal(detail.skillMd, "---\nname: rca\n---\n# Body");
  const detailReq = requests.find(r => r.apiPath === "/api/settings/skills" && r.body?.action === "detail");
  assert.deepEqual(detailReq?.body, { action: "detail", id: "rca" });
});

/* ---------- 6. 源码边界与产品规范守卫（4 组 12 子页架构） ---------- */

function collectTsFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectTsFiles(full));
    else if (name.endsWith(".ts") || name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

test("源码守卫：SettingsPage 满足 4 组 12 子页架构、1000px 上限、核心原语复用，且严禁泄露代理管理器 / OPT-016 / OPT-020 与禁用术语", () => {
  const settingsDir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings");
  const allFiles = collectTsFiles(settingsDir);
  const relFiles = allFiles.map(f => path.relative(settingsDir, f).replace(/\\/g, "/"));
  assert.ok(relFiles.includes("SettingsPage.tsx"));
  assert.ok(relFiles.includes("runtimeBridge.ts"));
  assert.ok(relFiles.includes("index.ts"));

  // 确认已删除旧顶层 5 扁平组件文件
  for (const removed of ["AppearanceSection.tsx", "InstancesSection.tsx", "McpSection.tsx", "SkillsSection.tsx", "NamingShortcutsSection.tsx"]) {
    assert.equal(relFiles.includes(removed), false, `已退役旧扁平组件不应残留：${removed}`);
  }

  // 确认固定 4 组 12 子页主导航，并已彻底删除旧兼容别名 SETTINGS_NAV_GROUPS / SettingsSectionId / initialSection
  assert.equal("SETTINGS_NAV_GROUPS" in navMod, false, "旧兼容别名 SETTINGS_NAV_GROUPS 必须已删除");
  assert.equal("SETTINGS_NAV_GROUPS" in settingsModel, false, "settingsModel 不得再导出 SETTINGS_NAV_GROUPS");
  const pageIds = navMod.SETTINGS_PAGE_NAV_GROUPS.flatMap(group => group.items.map(item => item.id));
  assert.deepEqual(pageIds, [
    "general",
    "appearance",
    "shortcuts",
    "instances",
    "naming",
    "permissions",
    "instructions",
    "skills",
    "mcp",
    "hooks",
    "notifications",
    "diagnostics",
  ]);

  const combinedSource = allFiles.map(file => readFileSync(file, "utf8")).join("\n");
  const combinedCodeOnly = combinedSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  // 1. 严禁暴露代理管理器业务页面与接口
  for (const forbidden of ["渠道管理", "本地代理", "上下文压缩", "/api/management/", "/management/"]) {
    assert.equal(combinedCodeOnly.includes(forbidden), false, `设置页业务代码严禁暴露代理管理器内容：${forbidden}`);
  }

  // 2. 严禁包含 OPT-016（会话搜索）与 OPT-020（权限弹窗 UI）
  for (const forbidden of ["OPT-016", "OPT-020", "会话搜索", "权限弹窗"]) {
    assert.equal(combinedCodeOnly.includes(forbidden), false, `设置页业务代码严禁包含范围外功能：${forbidden}`);
  }

  // 3. UI-004 术语守卫：严禁使用旧称
  for (const forbiddenTerm of ["推理等级", "思考等级", "思路深度"]) {
    assert.equal(combinedSource.includes(forbiddenTerm), false, `严禁使用已废止术语：${forbiddenTerm}`);
  }

  // 4. 关键布局、表面透传与 12 子页核心契约核对
  const pageSource = readFileSync(path.join(settingsDir, "SettingsPage.tsx"), "utf8");
  const generalSource = readFileSync(path.join(settingsDir, "general/GeneralSection.tsx"), "utf8");
  const appearanceSource = readFileSync(path.join(settingsDir, "appearance/AppearanceSection.tsx"), "utf8");
  const namingSource = readFileSync(path.join(settingsDir, "agents/ConversationNamingSection.tsx"), "utf8");
  const mcpModalsSource = readFileSync(path.join(settingsDir, "extensions/McpModals.tsx"), "utf8");
  const extShellSource = readFileSync(path.join(settingsDir, "extensions/ExtensionMatrixShell.tsx"), "utf8");
  const skillsSource = readFileSync(path.join(settingsDir, "extensions/SkillsSection.tsx"), "utf8");

  const pageCodeOnly = pageSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.match(pageSource, /max-w-\[1000px\]/, "右侧滚动内容区必须约束最大宽度 1000px");
  assert.match(pageSource, /data-workspace-surface="page"/, "设置页根节点必须声明 page 表面契约以支持透明背景图");
  assert.match(pageSource, /hasOpenOverlay\(\)/, "Esc 仲裁必须优先交由统一浮层栈消费");
  assert.match(pageSource, /:not\(\[data-ending-style\]\)/, "Esc 弹层判定必须排除退场中的 [data-ending-style] 节点");
  assert.equal(/setRevision\s*\([^)]*\+\s*1/.test(combinedCodeOnly), false, "禁止盲猜 prev + 1 递增 revision");
  assert.match(generalSource, /projectThreadLimit/, "GeneralSection 必须包含 projectThreadLimit 控制项");
  assert.match(generalSource, /Segmented/);
  assert.match(appearanceSource, /ColorPickerPopover/);
  assert.match(appearanceSource, /背景图片/);
  assert.match(extShellSource, /SearchInput/);
  assert.match(extShellSource, /ConfirmDialog/);
  assert.match(mcpModalsSource, /ContainerDialog/);
  assert.match(mcpModalsSource, /环境变量（env）/);
  assert.match(mcpModalsSource, /请求头（headers）/);
  assert.match(skillsSource, /readSkillDetail/);
  const promptDialogSource = readFileSync(path.join(settingsDir, "shared/SettingsPromptDialog.tsx"), "utf8");
  const navSidebarSource = readFileSync(path.join(settingsDir, "shared/SettingsNavSidebar.tsx"), "utf8");
  const settingRowSource = readFileSync(path.join(settingsDir, "shared/SettingRow.tsx"), "utf8");
  const extraCardsSource = readFileSync(path.join(settingsDir, "instances/ExtraSettingsCards.tsx"), "utf8");
  const permSource = readFileSync(path.join(settingsDir, "agents/PermissionsSection.tsx"), "utf8");
  const skillsModalsSource = readFileSync(path.join(settingsDir, "extensions/SkillsModals.tsx"), "utf8");
  const mcpSectionSource = readFileSync(path.join(settingsDir, "extensions/McpSection.tsx"), "utf8");
  const identityRowSource = readFileSync(path.join(settingsDir, "instances/InstanceIdentityRow.tsx"), "utf8");
  const instModelSource = readFileSync(path.join(settingsDir, "model/instanceSettingsModel.ts"), "utf8");
  const reasoningModelSource = readFileSync(path.join(settingsDir, "model/reasoningEffortModel.ts"), "utf8");

  assert.equal(namingSource.includes("留空则使用内置默认"), false, "必须移除与后端冲突的「留空则使用内置默认」误导文案");
  assert.match(namingSource, /SettingsPromptDialog/);
  assert.match(promptDialogSource, /恢复默认/);

  // 5. D 组收尾纠偏守卫：旧别名删除、5 处 DraftInput 统一复用、format.js/display-labels.js 去重、W-27 delay={350} 与手机关闭按钮
  assert.equal(pageSource.includes("initialSection"), false, "SettingsPage.tsx 不得保留旧别名 initialSection");
  assert.equal(pageSource.includes("activeSection"), false, "SettingsPage.tsx 不得保留旧别名 activeSection");
  assert.equal(pageSource.includes("onSectionChange"), false, "SettingsPage.tsx 不得保留旧别名 onSectionChange");
  assert.match(pageSource, /pageId === "instances" && targetInstance/, "悬停/聚焦会话实例导航应仅预读当前记住的单个实例");

  const uiIndexSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/index.ts"), "utf8");
  const draftInputSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/DraftInput.tsx"), "utf8");
  assert.match(uiIndexSrc, /DraftInput/, "@elves/ui 必须导出 DraftInput");
  assert.match(draftInputSrc, /focusedRef/, "DraftInput 须统一收敛 focusedRef 与草稿同步逻辑");
  for (const relConsumer of [
    "appearance/BackgroundImageCard.tsx",
    "appearance/ColorPickerPopover.tsx",
    "appearance/TypographyAdvancedCard.tsx",
    "appearance/ColorOverrideList.tsx",
    "general/GeneralSection.tsx",
  ]) {
    const src = readFileSync(path.join(settingsDir, relConsumer), "utf8");
    assert.match(src, /<DraftInput/, `${relConsumer} 必须切换为复用 @elves/ui DraftInput`);
    assert.equal(src.includes("skipNextBlurCommitRef"), false, `${relConsumer} 不得保留重复草稿输入状态机`);
    assert.equal(src.includes("focusedRef"), false, `${relConsumer} 不得保留重复 focusedRef`);
  }

  assert.equal(/\bfunction\s+formatByteSize\b/.test(skillsModalsSource), false, "SkillsModals.tsx 不得重定义 formatByteSize");
  assert.match(skillsModalsSource, /assets\/harness\/format\.js/, "SkillsModals.tsx 必须直接从 format.js 导入 formatByteSize");
  assert.match(skillsSource, /assets\/harness\/format\.js/, "SkillsSection.tsx 必须直接从 format.js 导入 formatByteSize");
  assert.equal(/\bfunction\s+maskAccountEmail\b/.test(instModelSource), false, "instanceSettingsModel.ts 不得重定义 maskAccountEmail");
  assert.match(identityRowSource, /assets\/harness\/format\.js/, "InstanceIdentityRow.tsx 必须直接从 format.js 导入 maskAccountEmail");
  assert.match(extShellSource, /nativePngIconData/, "ExtensionMatrixShell.tsx 必须复用 format.js 的 nativePngIconData");
  assert.match(reasoningModelSource, /assets\/harness\/display-labels\.js/, "reasoningEffortModel.ts 必须复用 display-labels.js 真源");

  // W-27：所有富文本 RichTooltipContent 所在 Tooltip 必须显式传 delay={350}
  for (const [label, src] of [
    ["ExtensionMatrixShell.tsx", extShellSource],
    ["McpSection.tsx", mcpSectionSource],
    ["SkillsSection.tsx", skillsSource],
    ["McpModals.tsx", mcpModalsSource],
  ]) {
    const richTooltips = src.match(/<Tooltip\b[^>]*content=\{\s*<RichTooltipContent/gs) ?? [];
    assert.ok(richTooltips.length > 0, `${label} 应包含富文本 Tooltip`);
    for (const tag of richTooltips) {
      assert.match(tag, /delay=\{350\}/, `${label} 中的富文本 Tooltip 必须显式使用 delay={350}（W-27）`);
    }
  }

  // 手机端保留顶部关闭按钮 .appearance-close，不提供返回箭头；显示条件改由 mobileOverlay 显式传入（基线 data-settings-mobile 由宿主写入）
  assert.match(navSidebarSource, /appearance-close/, "手机端顶部必须保留 .appearance-close 关闭按钮");
  assert.match(navSidebarSource, /aria-label="关闭"/, "关闭按钮无障碍名称须对齐基线「关闭」");
  assert.equal(navSidebarSource.includes("settings-back-button"), false, "手机端设置页不得提供返回箭头按钮");
  assert.match(navSidebarSource, /showBackAction && mobileOverlay \?/, "关闭按钮须仅在手机覆盖层显示，不得依赖无人写入的祖先选择器");
  assert.match(navSidebarSource, /fromLogin && !mobileOverlay \?/, "手机覆盖层从登录进入时须显示「设置」标题与关闭按钮，不显示「返回登录」");
  assert.match(pageSource, /closest\?\.\('\[data-settings-overlay\]\[data-settings-mobile="true"\]'\)/, "手机返回滑出须作用于宿主 SettingsStage 覆盖层节点");
  // 基线 .appearance-nav-group 内导航项无额外间隙（桌面 34px / 手机 44px 行距），标题行高两端统一 32px
  assert.equal(/data-nav-group=\{group\.id\} className="[^"]*\bgap-/.test(navSidebarSource), false, "导航分组内不得追加 gap，避免行距比基线多 2px");
  assert.equal(navSidebarSource.includes("max-[760px]:leading-[28px]"), false, "手机端标题行高须保持基线 32px");

  // SettingReadonlyValue 36px 等高、自动压缩阈值隐藏左侧 cliPreview、权限迟到选择绑定 revision
  assert.match(settingRowSource, /min-h-9/, "SettingReadonlyValue 须对齐 36px 控件高度防止切换实例跳动");
  assert.match(extraCardsSource, /option\.id !== "autoCompactThreshold"/, "自动压缩阈值不得展示输入框左侧 cliPreview");
  assert.match(permSource, /target\.revision !== targetRevision/, "权限选择器迟到选择必须核对原 revision 防止写入刚切换的记录");

  // 会话命名方案 A：仅保留自动更新命名开关与精简说明，渲染代码无消息数/字数阈值及上次失败提示条
  const namingCodeOnly = namingSource.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(namingCodeOnly, /主任务切换后自动更新，手动命名保持原名/);
  assert.equal(namingCodeOnly.includes("触发阈值"), false);
  assert.equal(namingCodeOnly.includes("上次自动命名失败"), false);
});

test("Stage 2 全 12 子页核心模型与适配器：导航门控、四色 HSV、单实例 API、权限、指令 CRLF/草稿与扩展全协议", async () => {
  // 1. 导航可见性：非 Android 隐藏设备工具组，fromLogin 禁用需联网子页并默认落到 appearance
  const desktopGroups = navMod.getVisibleSettingsNavGroups({ isAndroidContainer: false, connected: true, fromLogin: false, capabilities: {} });
  assert.equal(
    desktopGroups.some(g => g.id === "device"),
    false,
  );
  const androidGroups = navMod.getVisibleSettingsNavGroups({ isAndroidContainer: true, connected: true, fromLogin: false, capabilities: {} });
  assert.equal(
    androidGroups.some(g => g.id === "device"),
    true,
  );
  assert.equal(navMod.resolveInitialSettingsPage("customization", { fromLogin: true }), "appearance");
  assert.equal(navMod.resolveInitialSettingsPage("types", {}), "instances");
  assert.equal(navMod.resolveInitialSettingsPage("unknown-page", {}), "general");

  // 2. 外观四色 HEX <-> HSV、12 预设色块、38 常用字体与背景图校验
  assert.equal(colorFontMod.APPEARANCE_COLOR_PRESETS.length, 12);
  assert.equal(colorFontMod.APPEARANCE_FONT_FAMILIES.length, 38);
  const hsv = colorFontMod.hexToHsv("#2563eb");
  assert.ok(hsv && hsv.h > 210 && hsv.h < 230);
  assert.equal(colorFontMod.hsvToHex(hsv), "#2563eb");
  assert.equal(colorFontMod.validateBackgroundFileMeta({ type: "image/svg+xml", size: 100 }).valid, false);
  assert.equal(colorFontMod.validateBackgroundFileMeta({ type: "image/png", size: 16 * 1024 * 1024 }).valid, false);
  assert.equal(colorFontMod.validateBackgroundFileMeta({ type: "image/png", size: 1024 }).valid, true);

  // 3. 单实例 API 表单校验与序列化（Codex 模型表 + Claude 4 角色映射 + [1m] 剥离）
  const codexBad = apiModelMod.validateInstanceApiDraft(
    { name: "relay", url: "ftp://bad", key: "", authMode: "auth_token", models: [], mappings: [] },
    "codex",
  );
  assert.equal(codexBad.valid, false);
  assert.ok(codexBad.errors.url && codexBad.errors.key && codexBad.errors.model);
  const codexOk = apiModelMod.validateInstanceApiDraft(
    {
      name: "My Relay",
      url: "https://relay.example.com/v1",
      key: "sk-test",
      authMode: "auth_token",
      models: [{ request: "gpt-5.4", alias: "GPT 5.4", context: "1000000" }],
      mappings: [],
    },
    "codex",
  );
  assert.equal(codexOk.valid, true);
  assert.equal(codexOk.payload.models[0].context, 1000000);

  const claudeNorm = apiModelMod.normalizeClaudeMappings([
    { role: "sonnet", alias: "Sonnet 4.6", request: "claude-sonnet-4-6[1m]", supports1m: false },
    { role: "custom", alias: "Extra", request: "claude-custom", supports1m: true },
  ]);
  assert.equal(claudeNorm.length, 5);
  assert.equal(claudeNorm[0].request, "claude-sonnet-4-6");
  assert.equal(claudeNorm[0].supports1m, true);

  // 4. 权限模式回退：Claude/Antigravity 去除使用原生默认并准确解析兜底模式
  assert.equal(permModelMod.resolveFallbackPermissionMode("claude", ["manual", "acceptEdits"]), "manual");
  assert.equal(permModelMod.resolveFallbackPermissionMode("antigravity"), "default");
  assert.equal(
    permModelMod.getPermissionModeOptions("antigravity").some(o => o.value === "plan"),
    false,
  );

  // 5. 自定义指令 CRLF 无损保留、内存草稿跨切页隔离与命名 /api/read/models 目录拉取
  assert.equal(configAdapterMod.detectInstructionLineEnding("line1\r\nline2"), "\r\n");
  assert.equal(configAdapterMod.restoreInstructionLineEnding("a\nb", "\r\n"), "a\r\nb");
  configAdapterMod.clearAllInstructionDrafts();
  configAdapterMod.setInstructionDraft("scope-a", "codex:local", "draft-a", "rev-1");
  assert.equal(configAdapterMod.getInstructionDraft("scope-a", "codex:local")?.content, "draft-a");
  assert.equal(configAdapterMod.getInstructionDraft("scope-b", "codex:local"), null);
  configAdapterMod.clearInstructionDraftsForScope("scope-a");
  assert.equal(configAdapterMod.hasInstructionDraft("scope-a", "codex:local"), false);

  const calls = [];
  const client = httpClientMod.createSettingsHttpClient({
    request: async (apiPath, options = {}) => {
      const body = options?.body;
      calls.push({ apiPath, body });
      if (apiPath === "/api/read/models") {
        return { ok: true, data: [{ model: "gpt-5.4", displayName: "GPT 5.4" }], catalogComplete: true };
      }
      if (apiPath === "/api/settings/instructions") {
        if (typeof body?.content === "string") {
          return { ok: true, instanceId: "codex:local", path: "C:/AGENTS.md", revision: "i-rev-3", exists: true, content: body.content };
        }
        return { ok: true, instanceId: "codex:local", path: "C:/AGENTS.md", revision: "i-rev-2", exists: true, content: "line1\r\nline2" };
      }
      if (apiPath === "/api/settings/mcp") {
        if (body?.action === "preview") return { ok: true, previews: { codexToml: "[mcp]", claudeJson: "{}", antigravityJson: "{}" } };
        return { ok: true, registryRevision: "m-1", desktopManagement: true, remoteMasked: false, readOnly: false, instances: [], servers: [], discovered: [] };
      }
      if (apiPath === "/api/settings/skills") {
        if (body?.action === "detail")
          return {
            ok: true,
            id: "s1",
            name: "S1",
            description: "",
            body: "# B",
            skillMd: "# B",
            files: [],
            fileCount: 1,
            totalBytes: 3,
            canonicalPath: "",
            isExternalLink: false,
            targetPaths: [],
          };
        return { ok: true, registryRevision: "s-1", desktopManagement: true, remoteMasked: false, readOnly: false, instances: [], skills: [], discovered: [] };
      }
      return { ok: true };
    },
  });
  const sharedAd = sharedAdapterMod.createSharedSettingsAdapter(client);
  const modelsRes = await sharedAd.readInstanceModels({ instanceId: "codex:local", backend: "codex", includeAvailable: true });
  assert.equal(modelsRes.data[0].model, "gpt-5.4");
  const cfgAd = configAdapterMod.createSettingsConfigAdapter(client);
  const instDoc = await cfgAd.readInstructions("codex:local");
  assert.equal(instDoc.lineEnding, "\r\n");
  await cfgAd.saveInstructions({ instanceId: "codex:local", content: "x\ny", lineEnding: "\r\n", expectedRevision: "i-rev-2" });
  const saveInstReq = calls.find(c => c.apiPath === "/api/settings/instructions" && typeof c.body?.content === "string");
  assert.equal(saveInstReq.body.content, "x\r\ny", "保存指令必须还原原始 CRLF 行尾");

  // 6. MCP 8 actions 与 Skills 7 actions 全覆盖验证
  const extAd = extAdapterMod.createExtensionAdapter(client, { getScopeKey: () => "scope-full" });
  await extAd.readMcpMatrix(true);
  await extAd.toggleMcp({ id: "c7", instanceId: "codex:local", enabled: true, expectedRegistryRevision: "m-1", expectedInstanceRevision: "r-1" });
  await extAd.toggleMcpBatch({
    id: "c7",
    enabled: true,
    targets: [{ instanceId: "codex:local", expectedInstanceRevision: "r-1" }],
    expectedRegistryRevision: "m-1",
  });
  await extAd.upsertMcp({ mode: "create", draft: { id: "c7", transport: "stdio", command: "npx" }, expectedRegistryRevision: "m-1" });
  await extAd.deleteMcp({ id: "c7", expectedRegistryRevision: "m-1" });
  await extAd.importMcp({ items: [{ id: "c7", sourceInstanceId: "codex:local" }], expectedRegistryRevision: "m-1" });
  await extAd.previewMcp("c7", false);
  await extAd.syncMcp({ id: "c7", expectedRegistryRevision: "m-1" });
  const mcpActions = new Set(calls.filter(c => c.apiPath === "/api/settings/mcp").map(c => c.body?.action));
  assert.deepEqual([...mcpActions].sort(), ["delete", "import", "preview", "read", "sync", "toggle", "toggleBatch", "upsert"]);

  await extAd.readSkillsMatrix(true);
  await extAd.toggleSkill({ id: "s1", instanceId: "codex:local", enabled: true, expectedRegistryRevision: "s-1", expectedInstanceRevision: "r-1" });
  await extAd.toggleSkillBatch({
    id: "s1",
    enabled: true,
    targets: [{ instanceId: "codex:local", expectedInstanceRevision: "r-1" }],
    expectedRegistryRevision: "s-1",
  });
  await extAd.upsertSkill({ mode: "create", draft: { id: "s1", body: "# B" }, expectedRegistryRevision: "s-1" });
  await extAd.deleteSkill({ id: "s1", expectedRegistryRevision: "s-1" });
  await extAd.importSkills({ items: [{ id: "s1", sourceInstanceId: "codex:local" }], expectedRegistryRevision: "s-1" });
  await extAd.readSkillDetail("s1");
  const skillActions = new Set(calls.filter(c => c.apiPath === "/api/settings/skills").map(c => c.body?.action));
  assert.deepEqual([...skillActions].sort(), ["delete", "detail", "import", "read", "toggle", "toggleBatch", "upsert"]);
});

test("R2-A P1-2 / P1-3 回归：MCP 无损保留 env/cwd/headers/driftedInstances 与环境实例 error 关联和真实 displayed 计算", async () => {
  const requests = [];
  const adapter = createDefaultSettingsApiAdapter({
    request: async (apiPath, options = {}) => {
      requests.push({ apiPath, method: options.method, body: options.body });
      if (apiPath === "/api/settings/mcp") {
        return {
          ok: true,
          registryRevision: "mcp-r3",
          desktopManagement: true,
          remoteMasked: false,
          readOnly: false,
          instances: [{ id: "codex:local", name: "Codex", backend: "codex", available: true, revision: "i-r1" }],
          servers: [
            {
              id: "fs-stdio",
              transport: "stdio",
              command: "npx",
              args: ["-y", "mcp-fs"],
              cwd: "E:/workspace/demo",
              env: { API_TOKEN: "sec-123", DEBUG: "1" },
              driftedInstances: ["codex:local"],
              enabled: { "codex:local": true },
            },
            {
              id: "remote-http",
              transport: "http",
              url: "https://mcp.example.com/v1",
              headers: { Authorization: "Bearer tok-xyz", "X-Team": "elves" },
              enabled: { "codex:local": false },
            },
          ],
          discovered: [],
        };
      }
      if (apiPath === "/api/settings/environments") {
        return {
          ok: true,
          environments: [
            { id: "local", distribution: "", error: null },
            { id: "wsl:Ubuntu", distribution: "Ubuntu", error: "WSL 实例连接超时" },
          ],
          types: [],
          instances: [
            { id: "codex:local", backend: "codex", environmentId: "local", label: "Codex", installed: true, ready: true, legacyDefault: true },
            { id: "claude:local", backend: "claude", environmentId: "local", label: "Claude", installed: true, ready: true, legacyDefault: false },
            {
              id: "claude:wsl:abc",
              backend: "claude",
              environmentId: "wsl:Ubuntu",
              distribution: "Ubuntu",
              label: "Claude · Ubuntu",
              installed: true,
              ready: false,
              legacyDefault: false,
            },
            {
              id: "antigravity:local",
              backend: "antigravity",
              environmentId: "local",
              label: "Antigravity",
              installed: false,
              ready: false,
              legacyDefault: false,
            },
          ],
        };
      }
      throw new Error(`未预期路径: ${apiPath}`);
    },
  });

  // 1. normalizeMcpMatrixResponse 完整保留 env / cwd / headers / driftedInstances
  const mcpRes = await adapter.readMcpMatrix(false);
  const stdioEntry = mcpRes.entries.find(e => e.id === "fs-stdio");
  const httpEntry = mcpRes.entries.find(e => e.id === "remote-http");
  assert.ok(stdioEntry && httpEntry);
  assert.equal(stdioEntry.cwd, "E:/workspace/demo");
  assert.deepEqual(stdioEntry.env, { API_TOKEN: "sec-123", DEBUG: "1" });
  assert.deepEqual(stdioEntry.driftedInstances, ["codex:local"]);
  assert.deepEqual(httpEntry.headers, { Authorization: "Bearer tok-xyz", "X-Team": "elves" });

  // buildExtensionMatrixRows 非脱敏模式必须保留 env/cwd/headers/driftedInstances，远程脱敏模式则彻底隐藏
  const localRows = buildExtensionMatrixRows(mcpRes.instances, mcpRes.entries, { remoteMasked: false });
  assert.equal(localRows[0].entry.cwd, "E:/workspace/demo");
  assert.deepEqual(localRows[0].entry.env, { API_TOKEN: "sec-123", DEBUG: "1" });
  assert.deepEqual(localRows[1].entry.headers, { Authorization: "Bearer tok-xyz", "X-Team": "elves" });
  const maskedRows = buildExtensionMatrixRows(mcpRes.instances, mcpRes.entries, { remoteMasked: true });
  assert.equal(maskedRows[0].entry.env, undefined);
  assert.equal(maskedRows[0].entry.cwd, undefined);
  assert.equal(maskedRows[1].entry.headers, undefined);

  // 2. buildMcpServerPayload & upsertMcp 完整序列化 env / cwd / headers
  assert.deepEqual(
    buildMcpServerPayload({
      id: "fs-stdio",
      transport: "stdio",
      command: "npx",
      argsText: "-y mcp-fs",
      cwd: "E:/workspace/demo",
      env: { API_TOKEN: "sec-123" },
    }),
    {
      id: "fs-stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-fs"],
      env: { API_TOKEN: "sec-123" },
      cwd: "E:/workspace/demo",
    },
  );
  await adapter.upsertMcp({
    mode: "edit",
    draft: {
      id: "remote-http",
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer tok-xyz" },
    },
    expectedRegistryRevision: "mcp-r3",
    expectedInstanceRevisions: { "codex:local": "i-r1" },
  });
  const upsertReq = requests.find(r => r.body?.action === "upsert");
  assert.deepEqual(upsertReq?.body?.server?.headers, { Authorization: "Bearer tok-xyz" });

  // 3. normalizeEnvironmentInstances 关联 root.environments[].error 并按 sessionInstances/sessionTypes 计算真实 displayed
  const envRes = await adapter.readEnvironments(false, undefined, {
    sessionInstances: null,
    sessionTypes: { codex: true, claude: false, antigravity: false },
  });
  const byId = Object.fromEntries(envRes.instances.map(i => [i.id, i]));
  assert.equal(byId["codex:local"].displayed, true);
  assert.equal(byId["claude:local"].displayed, false, "默认 sessionInstances=null 时非 legacyDefault 实例不得硬编码 displayed=true");
  assert.equal(byId["antigravity:local"].displayed, false, "未安装实例 displayed 必须为 false");
  assert.equal(byId["claude:wsl:abc"].error, "WSL 实例连接超时", "必须按 environmentId 关联 root.environments[].error");
  assert.equal(byId["claude:wsl:abc"].connectionStatus, "error");

  // 显式 sessionInstances 覆盖：切换 claude:local=true、codex:local=false，未安装 antigravity:local 即使配置 true 仍为 false
  const applied = applySharedPreferencesToInstances(envRes.instances, {
    sessionInstances: { "codex:local": false, "claude:local": true, "antigravity:local": true },
  });
  const appliedById = Object.fromEntries(applied.map(i => [i.id, i]));
  assert.equal(appliedById["codex:local"].displayed, false);
  assert.equal(appliedById["claude:local"].displayed, true);
  assert.equal(appliedById["antigravity:local"].displayed, false);
  assert.equal(
    computeInstanceDisplayed(
      { id: "codex:local", backend: "codex", installed: true, legacyDefault: true },
      { sessionInstances: null, sessionTypes: { codex: false } },
    ),
    false,
  );
  assert.equal(normalizeEnvironmentInstances([], []).length, 0);
});

/* ---------- 7. 基线 01 / 04 / 11 / 12 / 14 / 20 设置与外观域行为断言补齐 ---------- */

test("基线 01/04/11/12/14/20 补齐：实例 8 区块响应校验、额外数值/压缩模型边界、光照阈值、快捷键、邮箱脱敏与持久化缓存竞速", async () => {
  // 1) 自动主题光照阈值（04-permissions-composer-theme）：默认 10，钳位 5～40
  assert.equal(appearanceModelMod.APPEARANCE_BOUNDS.automaticThemeLightLux.default, 10);
  assert.equal(appearanceModelMod.APPEARANCE_BOUNDS.automaticThemeLightLux.min, 5);
  assert.equal(appearanceModelMod.APPEARANCE_BOUNDS.automaticThemeLightLux.max, 40);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(1), 5);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(99), 40);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(24), 24);
  assert.equal(appearanceModelMod.clampAutomaticThemeLightLux(Number.NaN), 10);

  // 2) 字号数字解析（01-navigation-settings / dialog.js:318）：超 32 按 32 填入，低于下限/空值/小数拒收
  assert.deepEqual(appearanceModelMod.parseAppearanceNumberInput("48", { min: 10, max: 32, clampToMax: true }), { valid: true, value: 32 });
  assert.equal(appearanceModelMod.parseAppearanceNumberInput("8", { min: 10, max: 32, clampToMax: true }).valid, false);
  assert.equal(appearanceModelMod.parseAppearanceNumberInput("14.5", { min: 10, max: 32, clampToMax: true }).valid, false);
  assert.equal(appearanceModelMod.parseAppearanceNumberInput("", { min: 10, max: 32, clampToMax: true }).valid, false);

  // 3) 快捷键动态联动（OPT-010）：7 条编辑快捷键随发送快捷键与平台实时联动
  const winCtrlEnter = sharedModelMod.buildEditorShortcutEntries("ctrl_enter", { isMac: false });
  assert.equal(winCtrlEnter.length, 7);
  assert.equal(winCtrlEnter[0].keys, "Ctrl + Enter");
  assert.equal(winCtrlEnter[1].keys, "Enter");
  const macEnter = sharedModelMod.buildEditorShortcutEntries("enter", { isMac: true });
  assert.equal(macEnter[0].keys, "Enter");
  assert.equal(macEnter[1].keys, "⌘ + Enter / Shift + Enter");

  // 4) 账号邮箱脱敏（真源 format.js）与程序路径保尾截断（11/12）
  assert.equal(maskAccountEmail("alice.smith@example.com"), "ali***@example.com");
  assert.equal(maskAccountEmail("ab@example.com"), "ab***@example.com");
  assert.equal(maskAccountEmail("plain-user"), "plain-user");
  assert.equal(maskAccountEmail(null), "");
  assert.deepEqual(instModelMod.splitExecutablePath("C:\\Users\\demo\\bin\\codex.exe"), {
    prefix: "C:\\Users\\demo\\bin",
    tail: "\\codex.exe",
  });
  const tailPreview = instModelMod.formatPathTailPreview("C:\\Users\\very-long-directory-name\\subfolder\\another-folder\\codex.exe", 32);
  assert.ok(tailPreview.endsWith("\\codex.exe") && tailPreview.includes("…"));

  // 5) 实例 8 区块响应校验与额外设置拒绝非法类型（01-navigation-settings）
  const validClaudeGeneral = instModelMod.validateInstanceSettingsResponse(
    {
      ok: true,
      instanceId: "claude:local",
      backend: "claude",
      readOnly: false,
      revision: "r-1",
      preferenceRevision: "p-1",
      settings: {
        awaySummaryEnabled: false,
        promptSuggestionEnabled: null,
        contextWindow: 200000,
        autoCompactThreshold: 80,
        compactionModelEnabled: true,
        compactionModel: "claude-haiku-4-5",
        compactionModelMode: "default",
      },
      extraSettings: [
        {
          id: "contextWindow",
          label: "上下文大小",
          group: "缓存与压缩",
          description: "Token 上限",
          kind: "integer",
          min: 100000,
          max: 1000000,
          unit: "TK",
          readOnly: false,
          options: [],
        },
        {
          id: "autoCompactThreshold",
          label: "自动压缩阈值",
          group: "缓存与压缩",
          description: "触发百分比",
          kind: "integer",
          min: 50,
          max: 98,
          unit: "%",
          readOnly: false,
          options: [],
        },
        {
          id: "compactionModel",
          label: "手动压缩模型",
          group: "缓存与压缩",
          description: "用于手动压缩",
          kind: "enum",
          readOnly: false,
          enabledKey: "compactionModelEnabled",
          modeKey: "compactionModelMode",
          modeOptions: [
            { value: "default", label: "默认使用" },
            { value: "cache_miss", label: "缓存失效使用" },
          ],
          options: [{ value: "claude-haiku-4-5", label: "Haiku 4.5" }],
        },
      ],
    },
    "claude:local",
    "claude",
    "general",
  );
  assert.equal(validClaudeGeneral.instanceId, "claude:local");
  // 兼容未返回 extraSettings 的旧服务端
  assert.equal(
    instModelMod.validateInstanceSettingsResponse(
      {
        ok: true,
        instanceId: "codex:local",
        backend: "codex",
        readOnly: false,
        revision: "r-2",
        preferenceRevision: "p-2",
        settings: { todo: true, memories: true, multiAgent: false, goals: true },
      },
      "codex:local",
      "codex",
      "general",
    ).backend,
    "codex",
  );
  // 拒绝非法 extraSettings 类型与越界整数
  assert.throws(
    () =>
      instModelMod.validateInstanceSettingsResponse(
        {
          ok: true,
          instanceId: "claude:local",
          backend: "claude",
          readOnly: false,
          revision: "r-3",
          preferenceRevision: "p-3",
          settings: { awaySummaryEnabled: false, promptSuggestionEnabled: null, badField: 1 },
          extraSettings: [{ id: "badField", label: "坏字段", group: "高级选项", description: "", kind: "unknown_kind", readOnly: false, options: [] }],
        },
        "claude:local",
        "claude",
        "general",
      ),
    /无法确认/,
  );

  // 6) 权限选项（04-permissions-composer-theme）：Codex 3 档批准策略 + 4 档沙盒模式、Claude 5 项去重 manual/default、Antigravity 4 项无 plan
  assert.equal(permModelMod.CODEX_APPROVAL_POLICY_OPTIONS.length, 3);
  assert.equal(permModelMod.CODEX_SANDBOX_MODE_OPTIONS.length, 4);
  const claudeModes = permModelMod.getPermissionModeOptions("claude", ["default", "manual", "acceptEdits", "plan", "bypassPermissions"]);
  assert.equal(claudeModes.filter(m => m.value === "default" || m.value === "manual").length, 1, "Claude 手动别名 manual/default 仅保留一项");
  const agyModes = permModelMod.getPermissionModeOptions("antigravity");
  assert.equal(agyModes.length, 4);
  assert.equal(
    agyModes.some(m => m.value === "plan"),
    false,
  );

  // 7) Codex API 模型列表拖拽/键盘重排 moveListItem（12-instances-ui-components）
  assert.deepEqual(instModelMod.moveListItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
  assert.deepEqual(instModelMod.moveListItem(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(instModelMod.moveListItem(["a", "b"], 0, 99), ["a", "b"]);

  // 8) 实例设置持久快照竞速（blocked 锁写 → 实时核对解锁）与 15s 后台强扫防抖（14 & 20）
  const persistedMap = new Map();
  let envCalls = 0;
  let instCalls = 0;
  const mockReadCache = {
    get: async (scope, kind, key) => persistedMap.get(`${scope}:${kind}:${key}`) ?? null,
    put: async (scope, kind, key, value) => {
      persistedMap.set(`${scope}:${kind}:${key}`, structuredClone(value));
      return true;
    },
    remove: async (scope, kind, key) => {
      persistedMap.delete(`${scope}:${kind}:${key}`);
    },
  };
  let releaseLiveInst = null;
  const instHttp = httpClientMod.createSettingsHttpClient({
    request: async (apiPath, options = {}) => {
      if (apiPath === "/api/settings/environments") {
        envCalls += 1;
        return {
          ok: true,
          environments: [],
          types: [],
          instances: [{ id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true }],
        };
      }
      if (apiPath === "/api/settings/instance") {
        instCalls += 1;
        const payload = {
          ok: true,
          instanceId: "codex:local",
          backend: "codex",
          readOnly: false,
          revision: `rev-${instCalls}`,
          preferenceRevision: `pref-${instCalls}`,
          settings: { todo: true, memories: true, multiAgent: true, goals: false },
          runtime: { installed: true, path: "C:\\codex.exe", version: "1.0.0", updateStrategy: "two-step", updating: false },
        };
        if (instCalls === 2) {
          return new Promise(resolve => {
            releaseLiveInst = () => resolve(payload);
          });
        }
        return payload;
      }
      return { ok: true };
    },
  });
  let scopeVal = "scope-inst-cache";
  const instAdapter1 = instAdapterMod.createInstanceSettingsAdapter(instHttp, {
    getScope: () => scopeVal,
    readCache: mockReadCache,
  });
  await instAdapter1.readEnvironments(true);
  assert.equal(envCalls, 1);
  // 15 秒内再次带 quietMaxAgeMs=15000 后台强扫被防抖跳过
  await instAdapter1.readEnvironments(true, undefined, undefined, { quietMaxAgeMs: 15_000 });
  assert.equal(envCalls, 1, "15s 防抖窗口内后台强扫不得重复请求");
  // 手动强制重读（无 quietMaxAgeMs）绕过冷却立即强扫
  await instAdapter1.readEnvironments(true);
  assert.equal(envCalls, 2, "手动点击重新读取应绕过 15s 防抖立即强扫");

  const fp = { id: "codex:local", backend: "codex", installed: true };
  await instAdapter1.readInstanceSettings("codex:local", "general", { instance: fp });
  assert.equal(persistedMap.size, 1, "首次确认读取后应写入非敏感持久快照");

  // 模拟页面重启（新建适配器实例，内存为空但持久缓存命中）→ 先秒回 blocked:true，实时核对后解除锁定
  const instAdapter2 = instAdapterMod.createInstanceSettingsAdapter(instHttp, {
    getScope: () => scopeVal,
    readCache: mockReadCache,
  });
  const hydratedHits = [];
  const livePromise = instAdapter2.readInstanceSettings("codex:local", "general", {
    instance: fp,
    onHydratedSnapshot: hit => hydratedHits.push(hit),
  });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(hydratedHits.length, 1, "冷启动命中持久快照应通过 onHydratedSnapshot 立即回填");
  assert.equal(hydratedHits[0].blocked, true, "持久快照在实时核对前必须保持 blocked=true 锁写");
  assert.equal(instAdapter2.peekInstanceSettings("codex:local", "general", fp)?.blocked, true);
  releaseLiveInst();
  const confirmed = await livePromise;
  assert.equal(confirmed.revision, "rev-2");
  assert.equal(instAdapter2.peekInstanceSettings("codex:local", "general", fp)?.blocked, false, "实时核对完成后应解除锁写");

  // 切换授权 scope 后原热缓存自动失效
  scopeVal = "scope-inst-other";
  assert.equal(instAdapter2.peekInstanceSettings("codex:local", "general", fp), null);
});

test("会话实例账号行退出登录：三端（Codex / Claude / Antigravity）统一在账号右侧展示退出按钮并匹配各自官方 CLI 确认文案", () => {
  const identityRowSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx"), "utf8");
  const instancesSectionSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/instances/InstancesSection.tsx"), "utf8");

  // 1. 退出按钮不得硬编码仅限 Antigravity，应按 connection.canLogout && canOpenDesktopApi 统一展示于账号信息右侧
  assert.doesNotMatch(
    identityRowSource,
    /backend === "antigravity" && connection\.canLogout === true/,
    "退出登录按钮不得仅限 Antigravity，必须覆盖全部已登录实例",
  );
  assert.match(identityRowSource, /connection\.canLogout === true && canOpenDesktopApi/);
  assert.match(identityRowSource, /id="settings-general-logout-entry"/);
  assert.match(identityRowSource, /\{plan \?[\s\S]*?\{logoutNode\}/, "退出按钮须位于已登录账号/订阅徽章右侧");

  // 2. 三端二次确认文案分别对应各自官方无窗口退出命令
  assert.match(identityRowSource, /退出 Codex 账号[\s\S]*?codex logout/);
  assert.match(identityRowSource, /退出 Claude 账号[\s\S]*?claude auth logout/);
  assert.match(identityRowSource, /退出 Antigravity 账号[\s\S]*?agy logout/);

  // 3. 退出登录请求由 InstancesSection 传入当前实例 backend
  assert.match(
    instancesSectionSource,
    /auth\.requestLogout\(s\.selectedId,\s*currentInstance\?\.label \|\| s\.selectedId,\s*s\.record\?\.backend \?\? currentInstance\?\.backend \?\? "codex"\)/,
  );
});

test("会话命名实例过滤：Claude 账号登录方式禁用且不出现在下拉选择中，仅保留 Codex 与 API 接入模式的 Claude", () => {
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "claude", connectionMode: "account" }), true);
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "claude" }), true);
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "claude", connectionMode: "api" }), false);
  assert.equal(instModelMod.isClaudeAccountInstance({ backend: "codex", connectionMode: "account" }), false);

  const normalized = normalizeEnvironmentInstances(
    [
      { id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true },
      { id: "claude:local", backend: "claude", label: "Claude", installed: true, ready: true, connectionMode: "account" },
      { id: "claude:wsl:api", backend: "claude", label: "Claude · API", installed: true, ready: true, connectionMode: "api" },
    ],
    [],
  );
  const byId = Object.fromEntries(normalized.map(item => [item.id, item]));
  assert.equal(byId["claude:local"].connectionMode, "account");
  assert.equal(byId["claude:wsl:api"].connectionMode, "api");

  const namingSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/agents/ConversationNamingSection.tsx"), "utf8");
  assert.match(namingSource, /item\.installed && !isClaudeAccountInstance\(item\)/, "会话命名实例列表必须过滤掉 Claude 账号登录方式");
  assert.match(namingSource, /isClaudeAccountInstance\(known\)\s*\?\s*`\$\{knownLabel\}（账号登录暂不支持）`/);
  assert.match(namingSource, /Claude 账号登录实例暂不支持用于会话命名/);
});

test("内置背景图片预设与方案 A 融合卡片：默认晴雾波纹 + 30% 透明度、资源同步与自定义上传删除链路", async () => {
  const { BUILTIN_BACKGROUND_PRESETS, DEFAULT_BACKGROUND_PRESET_ID, normalizeBackgroundPreset, resolveActiveBackground } = appearanceModelMod;
  const runtimeBridgeMod = await importWorkspaceModule("apps/elves-workspace/src/pages/settings/runtimeBridge.ts");

  // 1. 前后端内置背景预设清单严格同构，默认选中「晴雾波纹」与 30% 默认透明度，且所有静态资源文件真实存在于 assets/harness/backgrounds/
  const harnessThemeSource = readFileSync(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js"), "utf8");
  assert.match(harnessThemeSource, /export const backgroundOpacityDefault = 30;/);
  assert.equal(DEFAULT_BACKGROUND_PRESET_ID, "parity-mist");
  assert.equal(harnessBgPresets.DEFAULT_BACKGROUND_PRESET_ID, "parity-mist");
  assert.deepEqual(
    BUILTIN_BACKGROUND_PRESETS.map(item => ({ id: item.id, label: item.label, src: item.src })),
    harnessBgPresets.BUILTIN_BACKGROUND_PRESETS.map(item => ({ id: item.id, label: item.label, src: item.src })),
  );
  assert.equal(BUILTIN_BACKGROUND_PRESETS[0].id, "parity-mist");
  assert.equal(BUILTIN_BACKGROUND_PRESETS[0].label, "晴雾波纹");
  for (const preset of BUILTIN_BACKGROUND_PRESETS) {
    const assetFile = path.join(REPO_ROOT, "assets/harness", preset.src.replace(/^\//, ""));
    assert.ok(statSync(assetFile).size > 0, `内置背景资源文件必须存在且非空: ${preset.src}`);
  }

  // 2. normalizeBackgroundPreset 与 resolveActiveBackground 边界覆盖
  assert.equal(normalizeBackgroundPreset("none"), "none");
  assert.equal(normalizeBackgroundPreset("custom"), "custom");
  assert.equal(normalizeBackgroundPreset("aurora-mist"), "aurora-mist");
  assert.equal(normalizeBackgroundPreset("non-existent-id"), "parity-mist");
  assert.equal(resolveActiveBackground("none", { dataUrl: "data:image/png;base64,AA==", name: "a.png" }), null);
  assert.deepEqual(resolveActiveBackground("parity-mist", { dataUrl: "", name: "" }), {
    kind: "preset",
    id: "parity-mist",
    src: "/backgrounds/parity-mist.png",
    name: "晴雾波纹",
  });
  assert.equal(resolveActiveBackground("custom", { dataUrl: "", name: "" }), null);
  assert.deepEqual(resolveActiveBackground("custom", { dataUrl: "data:image/png;base64,AA==", name: "my.png" }), {
    kind: "custom",
    id: "custom",
    src: "data:image/png;base64,AA==",
    name: "my.png",
  });

  // 3. 运行时桥接状态联动：默认晴雾波纹 + 30%、上传自动切 custom、删除在 custom 态切 none / 在自带态保留原预设、恢复默认回晴雾波纹
  const bridge = runtimeBridgeMod.createNoopSettingsRuntimeBridge();
  assert.equal(bridge.appearance.getState().backgroundPreset, "parity-mist");
  assert.equal(bridge.appearance.getState().backgroundOpacity, 30);
  await bridge.appearance.saveRemoteBackground({ dataUrl: "data:image/png;base64,AA==", name: "custom.png" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "custom");
  assert.equal(bridge.appearance.getState().remoteBackground.name, "custom.png");

  // 切到自带预设后删除自定义图，不打断当前自带预设
  bridge.appearance.updateState({ backgroundPreset: "aurora-mist" });
  await bridge.appearance.clearRemoteBackground();
  assert.equal(bridge.appearance.getState().backgroundPreset, "aurora-mist");
  assert.equal(bridge.appearance.getState().remoteBackground.dataUrl, "");

  // 当前正使用自定义图时删除，自动切回「无背景」
  await bridge.appearance.saveRemoteBackground({ dataUrl: "data:image/png;base64,BB==", name: "custom2.png" });
  assert.equal(bridge.appearance.getState().backgroundPreset, "custom");
  await bridge.appearance.clearRemoteBackground();
  assert.equal(bridge.appearance.getState().backgroundPreset, "none");

  // 恢复默认外观回到「晴雾波纹」与 30% 透明度
  bridge.appearance.updateState({ backgroundOpacity: 18 });
  await bridge.appearance.resetAppearanceToDefaults();
  assert.equal(bridge.appearance.getState().backgroundPreset, "parity-mist");
  assert.equal(bridge.appearance.getState().backgroundOpacity, 30);

  // 4. BackgroundImageCard 方案 A 融合结构核对（无重复独立移除按钮行、包含画廊网格与独立兄弟删除按钮）
  const bgCardSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/appearance/BackgroundImageCard.tsx"), "utf8");
  assert.match(bgCardSource, /id="appearance-background-gallery"/);
  assert.match(bgCardSource, /data-background-preset=\{BACKGROUND_PRESET_NONE\}/);
  assert.match(bgCardSource, /id="appearance-background-delete"/);
  assert.match(bgCardSource, /data-background-upload="true"/);

  // 5. MCP/Skills 扩展矩阵表格背景透出与桌面切页隐藏优先级回归门禁（经 harness-css-helper 解析实际产出 CSS）
  const matrixSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx"), "utf8");
  assert.match(matrixSource, /data-extension-matrix-scroll="true"/);
  assert.match(matrixSource, /data-scroll-left-stuck=/);
  assert.match(matrixSource, /data-scroll-right-stuck=/);
  assert.match(matrixSource, /data-matrix-cell="header"/);
  assert.match(matrixSource, /data-matrix-sticky="left"/);
  assert.match(matrixSource, /data-matrix-sticky="right"/);

  const sheet = loadHarnessCss();
  const hasRule = (selMatcher, prop, valMatcher) =>
    sheet.allRules.some(
      rule =>
        selMatcher(rule.selectorText) &&
        rule.declarations.some(d => d.prop === prop && (typeof valMatcher === "function" ? valMatcher(d.value) : d.value === valMatcher)),
    );
  assert.equal(
    hasRule(sel => sel.includes(".workspace.workspace-desktop-grid:not([hidden])"), "display", "grid"),
    true,
    "桌面三列网格必须限定 :not([hidden])，避免切往设置/定时任务/远程会话时会话层未隐藏",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes("th[data-matrix-cell"), "background", "var(--side-tint)"),
    true,
    "开启背景图时扩展矩阵表头应采用 --side-tint 微透层",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("td[data-matrix-sticky]"),
      "background",
      val => val === "transparent" || val === "0 0",
    ),
    true,
    "开启背景图且未横向遮挡时，扩展矩阵首末列应保持透明与卡片统一透出",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-scroll-left-stuck") && sel.includes("td[data-matrix-sticky="), "background", "var(--appearance-card-bg)"),
    true,
    "横向滚动发生遮挡时，对应侧固定列必须恢复实底防止文字穿透",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("edited-files-summary-card") && !sel.includes("edited-files-icon"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--side)") && val.includes("78%"),
    ),
    true,
    "开启背景图时，已编辑文件汇总卡应应用 78% 高不透明轻透底色",
  );
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes("subagent-meta-bar"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--side)") && val.includes("78%"),
    ),
    true,
    "开启背景图时，子智能体详情 36px 元信息条应应用 78% 高不透明轻透底色",
  );
  const readerExtSource = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/reader/ReaderExtensionViews.tsx"), "utf8");
  assert.match(readerExtSource, /data-workspace-surface="card"[\s\S]*?className="task-record-skeleton/);
  assert.match(readerExtSource, /data-workspace-surface="card"[\s\S]*?className="task-record /);
  assert.equal(
    hasRule(
      sel => sel.includes("data-has-background") && sel.includes(".task-record") && sel.includes(":hover"),
      "background",
      val => val.includes("color-mix") && val.includes("var(--appearance-card-translucent)"),
    ),
    true,
    "开启背景图时，后台任务卡片悬停应保留基于半透明卡片层的抬升反馈",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes("mobile-sidebar-drawer"), "background", "var(--bg)"),
    true,
    "开启背景图时，移动端侧栏抽屉外层须保留不透明 var(--bg) 阻隔底层聊天正文",
  );
  assert.equal(
    hasRule(sel => sel.includes("data-has-background") && sel.includes("mobile-reader-header"), "background", "var(--side-tint)"),
    true,
    "开启背景图时，移动端全屏阅读器顶栏应采用 --side-tint 保持底图连续性",
  );
});

test("Phase 3 外观背景同步：syncRemoteBackground 仅维护 #remote-background，严禁向 React 容器注入 .remote-background-layer", async () => {
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  const prevLocalStorage = globalThis.localStorage;
  const prevMutationObserver = globalThis.MutationObserver;

  const createStubNode = (tagName, id = "", className = "") => {
    const attrs = new Map();
    const children = [];
    const node = {
      tagName: tagName.toUpperCase(),
      nodeType: 1,
      id,
      className,
      hidden: true,
      style: {},
      dataset: {},
      children,
      firstChild: null,
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      removeAttribute(name) {
        attrs.delete(name);
      },
      set src(value) {
        attrs.set("src", String(value));
      },
      get src() {
        return attrs.get("src") || "";
      },
      prepend(child) {
        children.unshift(child);
        node.firstChild = children[0] || null;
      },
      insertBefore(child) {
        children.unshift(child);
        node.firstChild = children[0] || null;
      },
      append(child) {
        children.push(child);
        node.firstChild = children[0] || null;
      },
      addEventListener() {},
    };
    return node;
  };

  const remoteBg = createStubNode("img", "remote-background");
  const sidebar = createStubNode("aside", "session-sidebar", "sidebar");
  const conversation = createStubNode("div", "", "conversation");
  const docEl = createStubNode("html");
  let createdOverlayImgs = 0;

  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }), localStorage: globalThis.localStorage };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.document = {
    documentElement: docEl,
    querySelector(sel) {
      if (sel === "#remote-background") return remoteBg;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes("#session-sidebar")) return [sidebar, conversation];
      return [];
    },
    getElementById(id) {
      if (id === "remote-background") return remoteBg;
      return null;
    },
    createElement(tag) {
      createdOverlayImgs += 1;
      return createStubNode(tag);
    },
  };

  try {
    const themeMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href);
    const applyMod = await import(pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/apply.js")).href);
    const prevPreset = themeMod.appearance.backgroundPreset;
    const prevOpacity = themeMod.appearance.backgroundOpacity;
    try {
      themeMod.appearance.backgroundPreset = "misty-peaks";
      themeMod.appearance.backgroundOpacity = 30;
      applyMod.syncRemoteBackground();
      assert.equal(docEl.dataset.hasBackground, "true");
      assert.equal(remoteBg.hidden, false);
      assert.equal(remoteBg.getAttribute("src"), "/backgrounds/misty-peaks.svg");
      assert.equal(sidebar.children.length, 0, "桌面/侧栏容器不得被命令式插入 .remote-background-layer");
      assert.equal(conversation.children.length, 0, "主会话容器不得被命令式插入 .remote-background-layer");
      assert.equal(createdOverlayImgs, 0, "syncRemoteBackground 不应创建任何遗留镜像 <img>");

      themeMod.appearance.backgroundPreset = "none";
      applyMod.syncRemoteBackground();
      assert.equal(docEl.dataset.hasBackground, "false");
      assert.equal(remoteBg.hidden, true);
      assert.equal(remoteBg.getAttribute("src"), null);
    } finally {
      themeMod.appearance.backgroundPreset = prevPreset;
      themeMod.appearance.backgroundOpacity = prevOpacity;
    }
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
    globalThis.localStorage = prevLocalStorage;
    globalThis.MutationObserver = prevMutationObserver;
  }
});

test("Phase 3 外观冷启动回归（UIP-0002、UIP-0245）：老版本自定义背景存档模块初始化不受 TDZ 影响回落 parity-mist", async () => {
  const prevLocalStorage = globalThis.localStorage;
  const themeUrl = pathToFileURL(path.join(REPO_ROOT, "assets/harness/features/appearance/theme.js")).href;
  const runColdImport = async (tag, entries) => {
    const store = new Map(Object.entries(entries));
    globalThis.localStorage = {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    };
    // 通过独立查询参数强制 ES 模块冷启动求值顶层 export const appearance = readAppearance()，复现原 TDZ 缺陷路径。
    return import(`${themeUrl}?uip0002-cold=${tag}`);
  };

  try {
    // 1. v0.1.3 实机升级场景：无 backgroundPreset、保留 3% 透明度与自定义背景标记 elves-has-remote-background-v1="1"
    const legacyCustom = await runColdImport("legacy-custom-3", {
      "elves-web-appearance": JSON.stringify({
        theme: "dark",
        themeMode: "auto",
        backgroundOpacity: 3,
        backgroundFit: "cover",
      }),
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(legacyCustom.appearance.backgroundPreset, "custom", "老版本自定义背景存档冷启动必须继承 custom，不得因 TDZ 回落 parity-mist");
    assert.equal(legacyCustom.appearance.backgroundOpacity, 3, "老版本自定义背景存档须保留原有透明度");
    assert.equal(legacyCustom.appearance.backgroundFit, "cover");

    // 2. 老版本自定义背景若原透明度为旧默认值 5%，也必须保留为 custom 与 5%
    const legacyCustomFive = await runColdImport("legacy-custom-5", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundOpacity: 5, backgroundFit: "contain" }),
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(legacyCustomFive.appearance.backgroundPreset, "custom");
    assert.equal(legacyCustomFive.appearance.backgroundOpacity, 5);
    assert.equal(legacyCustomFive.appearance.backgroundFit, "contain");

    // 3. 仅有 elves-has-remote-background-v1="1" 而无 elves-web-appearance 存档时同样继承 custom
    const presenceOnly = await runColdImport("presence-only", {
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(presenceOnly.appearance.backgroundPreset, "custom");

    // 4. 老版本无自定义背景（标记为 "0" 且旧透明度 5%）按新版本升级为 parity-mist + 30%
    const legacyNone = await runColdImport("legacy-no-bg", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundOpacity: 5, backgroundFit: "cover" }),
      "elves-has-remote-background-v1": "0",
    });
    assert.equal(legacyNone.appearance.backgroundPreset, "parity-mist");
    assert.equal(legacyNone.appearance.backgroundOpacity, 30);

    // 5. 新版已显式保存 backgroundPreset（如 none）时优先遵守显式选择，不被 presence="1" 覆写
    const explicitNone = await runColdImport("explicit-none", {
      "elves-web-appearance": JSON.stringify({ theme: "dark", backgroundPreset: "none", backgroundOpacity: 15, backgroundFit: "cover" }),
      "elves-has-remote-background-v1": "1",
    });
    assert.equal(explicitNone.appearance.backgroundPreset, "none");
    assert.equal(explicitNone.appearance.backgroundOpacity, 15);
  } finally {
    globalThis.localStorage = prevLocalStorage;
  }
});

test("提示词弹窗 165ms 退场回归（UIP-0256）：关闭置 open=false 且父级清空会话/defaultValue 时保留正文且不闪现占位文案", async () => {
  const { transformWithOxc } = await import("vite");
  const promptDialogPath = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx");
  const extraCardsPath = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/instances/ExtraSettingsCards.tsx");
  const promptDialogSource = readFileSync(promptDialogPath, "utf8");
  const extraCardsSource = readFileSync(extraCardsPath, "utf8");

  // 1. 源码契约：ExtraSettingsCards 关闭弹窗时仅切 promptOpen=false，不得在 165ms 退场起点立即 setPromptSession(null)
  assert.match(extraCardsSource, /const \[promptOpen,\s*setPromptOpen\] = useState<boolean>\(false\)/);
  assert.match(extraCardsSource, /open=\{promptOpen && Boolean\(promptSession\)\}/);
  assert.equal(/onOpenChange=\{open => \{\s*if \(!open\) setPromptSession\(null\)/.test(extraCardsSource), false);

  // 2. 在纯 Node 环境中编译并驱动真实 SettingsPromptDialog 组件跨 open=true -> open=false -> open=true 多轮渲染
  const transformed = await transformWithOxc(promptDialogSource, promptDialogPath, {
    lang: "tsx",
    jsx: { runtime: "classic", pragma: "__h", pragmaFrag: "__Frag" },
  });
  const bodyCode = transformed.code
    .replace(/^\s*import\s+[\s\S]*?;\s*$/gm, "")
    .replace(/\bexport\s+function\s+SettingsPromptDialog\b/, "function SettingsPromptDialog");

  const states = [];
  const memos = [];
  const refs = [];
  let stateIdx = 0;
  let memoIdx = 0;
  let refIdx = 0;
  let dirtyState = false;
  const hooks = {
    useState(initial) {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      const setState = next => {
        const resolved = typeof next === "function" ? next(states[i]) : next;
        if (!Object.is(states[i], resolved)) {
          states[i] = resolved;
          dirtyState = true;
        }
      };
      return [states[i], setState];
    },
    useMemo(factory, deps) {
      const i = memoIdx++;
      const prev = memos[i];
      if (!prev || !deps || prev.deps.length !== deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        memos[i] = { deps: deps ? [...deps] : [], value: factory() };
      }
      return memos[i].value;
    },
    useRef(initial) {
      const i = refIdx++;
      if (!(i in refs)) refs[i] = { current: initial };
      return refs[i];
    },
  };

  const ContainerDialog = Symbol("ContainerDialog");
  const ConfirmDialog = Symbol("ConfirmDialog");
  const Textarea = Symbol("Textarea");
  const Button = Symbol("Button");
  const Frag = Symbol("Fragment");
  const createEl = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
  const loadDialog = new Function(
    "useMemo",
    "useRef",
    "useState",
    "Button",
    "ConfirmDialog",
    "ContainerDialog",
    "Textarea",
    "cn",
    "__h",
    "__Frag",
    `${bodyCode}\nreturn SettingsPromptDialog;`,
  );
  const SettingsPromptDialog = loadDialog(
    hooks.useMemo,
    hooks.useRef,
    hooks.useState,
    Button,
    ConfirmDialog,
    ContainerDialog,
    Textarea,
    (...parts) => parts.filter(Boolean).join(" "),
    createEl,
    Frag,
  );

  const renderTree = props => {
    let tree = null;
    for (let pass = 0; pass < 10; pass += 1) {
      stateIdx = 0;
      memoIdx = 0;
      refIdx = 0;
      dirtyState = false;
      tree = SettingsPromptDialog(props);
      if (!dirtyState) return tree;
    }
    throw new Error("SettingsPromptDialog 渲染阶段状态更新未收敛");
  };

  const findNode = (node, predicate) => {
    if (!node || typeof node !== "object") return null;
    if (predicate(node)) return node;
    const list = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of list.flat(Infinity)) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
    return null;
  };

  const defaultPrompt = "You are writing a continuation checkpoint for an agent task that is still in progress.";
  const baseProps = {
    onOpenChange() {},
    onSave() {},
  };

  // 场景 A：内置默认态打开 -> 按 Esc 关闭且父组件立即清空 defaultValue=undefined（原 UIP-0256 退场闪空复现路径）
  const openDefaultTree = renderTree({
    ...baseProps,
    open: true,
    title: "压缩提示词",
    value: null,
    defaultValue: defaultPrompt,
  });
  const openTextarea = findNode(openDefaultTree, n => n.type === Textarea);
  assert.equal(openTextarea?.props.value, defaultPrompt, "打开内置默认态时应展示完整默认提示词正文");
  assert.equal(openTextarea?.props.readOnly, false);

  const closingDefaultTree = renderTree({
    ...baseProps,
    open: false,
    title: "压缩提示词",
    value: null,
    defaultValue: undefined,
  });
  const closingTextarea = findNode(closingDefaultTree, n => n.type === Textarea);
  assert.equal(closingTextarea?.props.value, defaultPrompt, "165ms 退场期父级清空 defaultValue 后，textarea 必须保持完整提示词正文而非退回空串闪现占位文案");
  assert.equal(closingTextarea?.props.readOnly, true, "退场期间必须禁止二次输入编辑");

  // 退场期间触发输入回调不得改写草稿正文
  closingTextarea.props.onChange({ target: { value: "should-ignore" } });
  const stillClosingTree = renderTree({
    ...baseProps,
    open: false,
    title: "压缩提示词",
    value: null,
    defaultValue: undefined,
  });
  assert.equal(findNode(stillClosingTree, n => n.type === Textarea)?.props.value, defaultPrompt);

  // 场景 B：自定义已保存提示词 + 默认模板折叠预览 + 阻塞提示态 -> 关闭时父级置空全部实时 props，退场期外观与正文均不跳变
  const customPrompt = "Custom compaction prompt body";
  const openCustomTree = renderTree({
    ...baseProps,
    open: true,
    title: "自定义提示词标题",
    value: customPrompt,
    defaultValue: defaultPrompt,
    maxLength: 5000,
    getBlock: () => "实例设置已更新，请关闭后重新打开核对。",
  });
  assert.equal(findNode(openCustomTree, n => n.type === Textarea)?.props.value, customPrompt);
  assert.ok(
    findNode(openCustomTree, n => n.type === "details"),
    "自定义正文与默认模板不同时应显示内置默认模板折叠预览",
  );

  const closingCustomTree = renderTree({
    ...baseProps,
    open: false,
    title: "压缩提示词",
    value: null,
    defaultValue: undefined,
    maxLength: 10000,
    getBlock: () => "",
  });
  assert.equal(findNode(closingCustomTree, n => n.type === ContainerDialog)?.props.title, "自定义提示词标题");
  assert.equal(findNode(closingCustomTree, n => n.type === Textarea)?.props.value, customPrompt);
  assert.ok(
    findNode(closingCustomTree, n => n.type === "details"),
    "退场期不得因 defaultValue 变 undefined 而卸载默认模板折叠预览造成高度跳动",
  );
  assert.equal(findNode(closingCustomTree, n => n.props?.role === "alert")?.props.children.join(""), "实例设置已更新，请关闭后重新打开核对。");

  // 场景 C：再次以新会话打开时，在首帧即同步重置为最新默认正文，不残留上次草稿
  const reopenTree = renderTree({
    ...baseProps,
    open: true,
    title: "压缩提示词",
    value: null,
    defaultValue: "Fresh default prompt on reopen",
  });
  assert.equal(findNode(reopenTree, n => n.type === Textarea)?.props.value, "Fresh default prompt on reopen");
});

test("UIP-0264 / A27 回归守卫：自定义指令等宽编辑区行高 1.7、标签行高 normal 与手机端路径自动换行，且不影响代理管理器共享 Textarea", () => {
  const instructionsSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/agents/InstructionsSection.tsx"), "utf8");
  const selectFieldSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/shared/InstanceSelectField.tsx"), "utf8");
  const inputSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Input.tsx"), "utf8");

  assert.match(
    instructionsSrc,
    /id="instruction-content"[\s\S]*?leading-\[1\.7\] \[tab-size:2\]/,
    "UIP-0264：自定义指令 textarea 须还原 line-height 1.7 与 tab-size 2",
  );
  assert.match(
    selectFieldSrc,
    /layout === "stacked-left"[\s\S]*?leading-\[normal\][\s\S]*?max-\[760px\]:whitespace-normal/,
    "UIP-0264 / A27：stacked-left 标签须用 leading-[normal] 对齐 702.83px 高度，手机端路径须正常折行不截断",
  );
  assert.match(
    inputSrc,
    /font-mono text-\[length:var\(--code-font-size,12px\)\] leading-\[1\.6\]/,
    "共享 Textarea mono 默认保持 leading-[1.6]，确保 apps/elves-management 外观不受影响",
  );
});

test("UIP-0292 回归守卫：SettingsPromptDialog（桌面与手机共用）启用 baseline 24×24 关闭图标，且不波及 UIP-0225 提示词优化弹窗", () => {
  const promptDialogSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/shared/SettingsPromptDialog.tsx"), "utf8");
  const composerAuxSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/workspace/conversation/ComposerAuxBars.tsx"), "utf8");
  assert.match(
    promptDialogSrc,
    /<ContainerDialog[\s\S]*?closeIconVariant="baseline"/,
    'UIP-0292：SettingsPromptDialog 必须传入 closeIconVariant="baseline" 还原 0 0 24 24（m6 6 12 12M18 6 6 18）关闭图标',
  );
  const optDialogSlice = composerAuxSrc.slice(composerAuxSrc.indexOf('title="提示词优化设置"') - 160, composerAuxSrc.indexOf('title="提示词优化设置"') + 260);
  assert.equal(
    optDialogSlice.includes('closeIconVariant="baseline"'),
    false,
    "UIP-0225（用户亲手保留新版）：提示词优化设置弹窗不得切入 baseline 图标，继续沿用默认 0 0 16 16",
  );
});

test("2026-12-18 回归：远程会话与扩展/MCP 设置纯图标按钮统一使用无悬停灰底的 variant='plain'", () => {
  const remoteSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/remote-access/RemoteAccessPage.tsx"), "utf8");
  const matrixSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/extensions/ExtensionMatrixShell.tsx"), "utf8");
  const mcpSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/extensions/McpModals.tsx"), "utf8");

  assert.match(remoteSrc, /variant="plain"[\s\S]{0,200}aria-label="刷新远程会话状态"/, "远程会话刷新按钮须使用 variant='plain'");
  assert.match(matrixSrc, /variant="plain"[\s\S]{0,160}aria-label=\{`编辑 \$\{row\.label\}`\}/, "扩展矩阵编辑图标按钮须使用 variant='plain'");
  assert.match(matrixSrc, /variant="plain"[\s\S]{0,160}aria-label=\{`\$\{row\.label\} 更多操作`\}/, "扩展矩阵更多操作图标按钮须使用 variant='plain'");
  assert.match(mcpSrc, /variant="plain"[\s\S]{0,180}aria-label=\{row\.visible \? "隐藏值" : "显示值"\}/, "MCP 键值对显隐图标按钮须使用 variant='plain'");
  assert.match(mcpSrc, /variant="plain"[\s\S]{0,180}aria-label="移除此行"/, "MCP 键值对删除行图标按钮须使用 variant='plain'");
});
