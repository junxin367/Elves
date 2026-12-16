import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const model = await importWorkspaceModule("apps/elves-workspace/src/pages/scheduled-tasks/scheduledTasksModel.ts");
const adapterMod = await importWorkspaceModule("apps/elves-workspace/src/pages/scheduled-tasks/scheduledTasksAdapter.ts");
const displayLabels = await importWorkspaceModule("assets/harness/display-labels.js");
const objectCapabilities = await importWorkspaceModule("assets/harness/core/object-capabilities.js");
const { utf8ByteLength } = objectCapabilities;

const {
  SCHEDULED_CRON_PRESETS,
  SCHEDULED_MAX_INTERVAL_MINUTES,
  SCHEDULED_MAX_NAME_BYTES,
  SCHEDULED_MAX_PROMPT_BYTES,
  SCHEDULED_MODE_OPTIONS,
  SCHEDULED_NO_PROJECT_LABEL,
  SCHEDULED_STATUS_TABS,
  SCHEDULED_THINKING_DEPTH_FIELD_LABEL,
  SCHEDULED_THINKING_DEPTH_LABELS,
  buildFriendlyCronExpression,
  buildLocalSchedulePreview,
  buildSchedulePayloadFromDraft,
  buildScheduledTaskPresets,
  buildThinkingDepthOptions,
  buildWorkspaceProjectSelectOptions,
  canEnableScheduledTask,
  classifyTaskStatus,
  collectRecentRuns,
  countTasksByStatus,
  createInitialDraft,
  filterScheduledTasks,
  formatScheduleCadence,
  formatThinkingDepthLabel,
  isScheduledTaskDraftDirty,
  parseSimpleCron,
  resolveThinkingDepthSelection,
  validateScheduledTaskDraft,
} = model;

const { createDefaultScheduledTasksAdapter } = adapterMod;

const FIXED_NOW_MS = new Date(2026, 4, 15, 10, 0, 0, 0).getTime(); // 2026-05-15 10:00:00 本地时间

function createValidDraft(overrides = {}) {
  return {
    name: "每日 CI 巡检",
    prompt: "检查最近一次构建结果并汇总失败原因",
    instanceId: "codex:local",
    projectId: "proj-elves",
    model: "gpt-5.4",
    reasoningEffort: "medium",
    mode: "once",
    runAtMs: FIXED_NOW_MS + 3_600_000,
    intervalMinutes: 60,
    hour: "09",
    minute: "30",
    weekdays: [1, 3, 5],
    cron: "30 9 * * 1-5",
    enabled: true,
    ...overrides,
  };
}

test("常量、5 态标签、6 模式与思考深度术语严格对齐产品规范与 display-labels.js", () => {
  assert.equal(SCHEDULED_MAX_NAME_BYTES, 160);
  assert.equal(SCHEDULED_MAX_PROMPT_BYTES, 128 * 1024);
  assert.equal(SCHEDULED_NO_PROJECT_LABEL, "不在项目中工作");
  assert.equal(SCHEDULED_THINKING_DEPTH_FIELD_LABEL, displayLabels.REASONING_EFFORT_FIELD_LABEL);
  assert.equal(SCHEDULED_THINKING_DEPTH_FIELD_LABEL, "思考深度");

  assert.deepEqual(
    SCHEDULED_STATUS_TABS.map(item => [item.value, item.label]),
    [
      ["all", "全部"],
      ["enabled", "已启用"],
      ["error", "异常"],
      ["paused", "已暂停"],
      ["completed", "已完成"],
    ],
  );

  assert.deepEqual(
    SCHEDULED_MODE_OPTIONS.map(item => [item.value, item.label]),
    [
      ["once", "一次性"],
      ["interval", "按间隔"],
      ["daily", "每天"],
      ["weekday", "工作日"],
      ["weekly", "每周"],
      ["cron", "Cron"],
    ],
  );

  assert.equal(SCHEDULED_CRON_PRESETS.length >= 4, true);

  // 8 档思考深度文案与 display-labels.js 逐字一致
  assert.deepEqual(SCHEDULED_THINKING_DEPTH_LABELS, displayLabels.effortLabels);
  assert.equal(formatThinkingDepthLabel("none"), "无");
  assert.equal(formatThinkingDepthLabel("minimal"), "最低");
  assert.equal(formatThinkingDepthLabel("low"), "轻度");
  assert.equal(formatThinkingDepthLabel("medium"), "中");
  assert.equal(formatThinkingDepthLabel("high"), "高");
  assert.equal(formatThinkingDepthLabel("xhigh"), "极高");
  assert.equal(formatThinkingDepthLabel("max"), "Max");
  assert.equal(formatThinkingDepthLabel("ultra"), "Ultra");

  const optionsNoUltra = buildThinkingDepthOptions(["high", "low", "ultra", "medium"], { allowUltra: false });
  assert.deepEqual(
    optionsNoUltra.map(o => [o.value, o.label]),
    [
      ["low", "轻度"],
      ["medium", "中"],
      ["high", "高"],
    ],
  );

  const preservedUnavailable = resolveThinkingDepthSelection(
    { id: "m1", supportedReasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
    { ultraEnabled: false, preferredEffort: "ultra", preserveSavedEffort: true },
  );
  assert.equal(preservedUnavailable.unavailableLabel, "Ultra");
  assert.equal(preservedUnavailable.value, "ultra");
  assert.equal(preservedUnavailable.options[0].disabled, true);
});

test("classifyTaskStatus、countTasksByStatus 与 5 态 + 实例 + 关键词筛选", () => {
  const tasks = [
    {
      id: "t-running",
      name: "夜间集成测试",
      prompt: "运行 Rust 与前端回归测试",
      instanceId: "codex:local",
      backend: "codex",
      model: "gpt-5.4",
      projectId: "proj-a",
      schedule: { kind: "cron", cron: "0 2 * * *", timezone: "Asia/Shanghai" },
      enabled: true,
      status: "running",
    },
    {
      id: "t-active",
      name: "周报整理",
      prompt: "整理本周 PR 与发布日志",
      instanceId: "claude:wsl",
      backend: "claude",
      model: "claude-sonnet-4-6",
      projectId: "proj-b",
      schedule: { kind: "cron", cron: "30 9 * * 1-5", timezone: "Asia/Shanghai" },
      enabled: true,
      status: "active",
    },
    {
      id: "t-error",
      name: "构建镜像检查",
      prompt: "检查 Docker 构建日志",
      instanceId: "codex:local",
      backend: "codex",
      model: "gpt-5.4",
      projectId: "",
      schedule: { kind: "interval", startAtMs: FIXED_NOW_MS, intervalMinutes: 30, timezone: "Asia/Shanghai" },
      enabled: true,
      status: "error",
      lastError: "上游超时",
    },
    {
      id: "t-paused",
      name: "旧文档清理",
      prompt: "扫描过期 Markdown",
      instanceId: "antigravity:local",
      backend: "antigravity",
      model: "gemini-4-neon",
      projectId: "proj-a",
      schedule: { kind: "cron", cron: "0 10 * * 1", timezone: "Asia/Shanghai" },
      enabled: false,
      status: "paused",
    },
    {
      id: "t-completed",
      name: "发版一次性通知",
      prompt: "生成 v2.0 公告草稿",
      instanceId: "claude:wsl",
      backend: "claude",
      model: "claude-opus-4-6",
      projectId: "proj-b",
      schedule: { kind: "once", startAtMs: FIXED_NOW_MS - 60_000, timezone: "Asia/Shanghai" },
      enabled: false,
      status: "completed",
    },
  ];

  assert.equal(classifyTaskStatus(tasks[0]), "enabled");
  assert.equal(classifyTaskStatus(tasks[1]), "enabled");
  assert.equal(classifyTaskStatus(tasks[2]), "error");
  assert.equal(classifyTaskStatus(tasks[3]), "paused");
  assert.equal(classifyTaskStatus(tasks[4]), "completed");
  assert.equal(classifyTaskStatus({ enabled: true }), "enabled");
  assert.equal(classifyTaskStatus({ enabled: false }), "paused");

  assert.deepEqual(countTasksByStatus(tasks), {
    all: 5,
    enabled: 2,
    error: 1,
    paused: 1,
    completed: 1,
  });

  const resolvers = {
    resolveInstanceLabel: id => ({ "codex:local": "Codex 本机", "claude:wsl": "Claude WSL", "antigravity:local": "Antigravity 本机" })[id] ?? id,
    resolveProjectName: id => ({ "proj-a": "核心仓库", "proj-b": "文档站" })[id] ?? "独立工作区",
  };

  // 单维度筛选
  assert.deepEqual(
    filterScheduledTasks(tasks, { statusTab: "enabled" }, resolvers).map(t => t.id),
    ["t-running", "t-active"],
  );
  assert.deepEqual(
    filterScheduledTasks(tasks, { statusTab: "error" }, resolvers).map(t => t.id),
    ["t-error"],
  );
  assert.deepEqual(
    filterScheduledTasks(tasks, { statusTab: "paused" }, resolvers).map(t => t.id),
    ["t-paused"],
  );
  assert.deepEqual(
    filterScheduledTasks(tasks, { statusTab: "completed" }, resolvers).map(t => t.id),
    ["t-completed"],
  );

  // 实例筛选
  assert.deepEqual(
    filterScheduledTasks(tasks, { instanceId: "claude:wsl" }, resolvers).map(t => t.id),
    ["t-active", "t-completed"],
  );

  // 关键词匹配：项目名、实例名、提示词、计划摘要与大小写不敏感
  assert.deepEqual(
    filterScheduledTasks(tasks, { query: "文档站" }, resolvers).map(t => t.id),
    ["t-active", "t-completed"],
  );
  assert.deepEqual(
    filterScheduledTasks(tasks, { query: "DOCKER" }, resolvers).map(t => t.id),
    ["t-error"],
  );
  assert.deepEqual(
    filterScheduledTasks(tasks, { query: "工作日 09:30" }, resolvers).map(t => t.id),
    ["t-active"],
  );

  // 组合筛选：状态 + 实例 + 关键词
  assert.deepEqual(
    filterScheduledTasks(tasks, { statusTab: "enabled", instanceId: "codex:local", query: "回归" }, resolvers).map(t => t.id),
    ["t-running"],
  );
  assert.deepEqual(filterScheduledTasks(tasks, { statusTab: "error", instanceId: "claude:wsl" }, resolvers), []);
});

test("utf8ByteLength 与名称 160B / 提示词 128 KiB 精确 UTF-8 字节边界校验", () => {
  assert.equal(utf8ByteLength("abc"), 3);
  assert.equal(utf8ByteLength("中文"), 6);
  assert.equal(utf8ByteLength("🚀"), 4);

  // 53 个汉字(159B) + 1 个 ASCII(1B) = 恰好 160B，必须通过
  const exact160Name = `${"汉".repeat(53)}a`;
  assert.equal(utf8ByteLength(exact160Name), 160);
  assert.equal(validateScheduledTaskDraft(createValidDraft({ name: exact160Name }), { nowMs: FIXED_NOW_MS }).valid, true);

  // 53 个汉字(159B) + 2 个 ASCII(2B) = 161B，必须拒绝
  const over160Name = `${"汉".repeat(53)}ab`;
  assert.equal(utf8ByteLength(over160Name), 161);
  const nameOverResult = validateScheduledTaskDraft(createValidDraft({ name: over160Name }), { nowMs: FIXED_NOW_MS });
  assert.equal(nameOverResult.valid, false);
  assert.equal(nameOverResult.firstErrorField, "name");
  assert.ok(nameOverResult.errors.name);

  // 空白名称必须拒绝
  const emptyNameResult = validateScheduledTaskDraft(createValidDraft({ name: "   " }), { nowMs: FIXED_NOW_MS });
  assert.equal(emptyNameResult.valid, false);
  assert.equal(emptyNameResult.firstErrorField, "name");

  // 恰好 128 KiB 提示词通过，超出 1 字节拒绝
  const exactPrompt = "a".repeat(SCHEDULED_MAX_PROMPT_BYTES);
  assert.equal(utf8ByteLength(exactPrompt), SCHEDULED_MAX_PROMPT_BYTES);
  assert.equal(validateScheduledTaskDraft(createValidDraft({ prompt: exactPrompt }), { nowMs: FIXED_NOW_MS }).valid, true);

  const overPrompt = `${"a".repeat(SCHEDULED_MAX_PROMPT_BYTES - 1)}汉`; // 128KiB - 1 + 3 = 128KiB + 2
  const promptOverResult = validateScheduledTaskDraft(createValidDraft({ prompt: overPrompt }), { nowMs: FIXED_NOW_MS });
  assert.equal(promptOverResult.valid, false);
  assert.equal(promptOverResult.firstErrorField, "prompt");

  // 空提示词拒绝
  assert.equal(validateScheduledTaskDraft(createValidDraft({ prompt: " \n\t " }), { nowMs: FIXED_NOW_MS }).firstErrorField, "prompt");

  // Antigravity 实例拦截 /goal 控制子命令，但允许 /goal <实际目标>
  const agyBlocked = validateScheduledTaskDraft(createValidDraft({ instanceId: "antigravity:local", prompt: "/goal pause" }), { nowMs: FIXED_NOW_MS });
  assert.equal(agyBlocked.valid, false);
  assert.equal(agyBlocked.firstErrorField, "prompt");

  const agyAllowed = validateScheduledTaskDraft(createValidDraft({ instanceId: "antigravity:local", prompt: "/goal 每天巡检错误日志" }), {
    nowMs: FIXED_NOW_MS,
  });
  assert.equal(agyAllowed.valid, true);
});

test("未选有效实例禁止保存模型，且不可用实例与不可用思考深度均被拦截", () => {
  // 未选实例但带 model：同时报错 instanceId 与 model，严禁放行
  const noInstanceWithModel = validateScheduledTaskDraft(createValidDraft({ instanceId: "", model: "gpt-5.4" }), { nowMs: FIXED_NOW_MS });
  assert.equal(noInstanceWithModel.valid, false);
  assert.equal(noInstanceWithModel.firstErrorField, "instanceId");
  assert.ok(noInstanceWithModel.errors.instanceId);
  assert.ok(noInstanceWithModel.errors.model);

  // 已选离线/停用实例同样不得保存模型
  const unavailableInstance = validateScheduledTaskDraft(createValidDraft({ instanceId: "codex:offline", model: "gpt-5.4" }), {
    nowMs: FIXED_NOW_MS,
    availableInstanceIds: new Set(["codex:local"]),
  });
  assert.equal(unavailableInstance.valid, false);
  assert.equal(unavailableInstance.firstErrorField, "instanceId");
  assert.ok(unavailableInstance.errors.model);

  // 已选有效实例但未选模型
  const missingModel = validateScheduledTaskDraft(createValidDraft({ instanceId: "codex:local", model: "" }), {
    nowMs: FIXED_NOW_MS,
    availableInstanceIds: new Set(["codex:local"]),
  });
  assert.equal(missingModel.valid, false);
  assert.equal(missingModel.firstErrorField, "model");

  // 所选思考深度不可用
  const badDepth = validateScheduledTaskDraft(createValidDraft({ reasoningEffort: "ultra" }), {
    nowMs: FIXED_NOW_MS,
    availableInstanceIds: new Set(["codex:local"]),
    unavailableThinkingDepth: true,
  });
  assert.equal(badDepth.valid, false);
  assert.equal(badDepth.firstErrorField, "reasoningEffort");
});

test("6 模式执行计划校验完整覆盖：一次性、按间隔、每天、工作日、每周与 Cron", () => {
  // 1. 一次性：未来合法、过去或等于当前时间拒绝；编辑停用任务且 allowPastOnceWhenPaused 允许保留
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "once", runAtMs: FIXED_NOW_MS + 60_000 }), { nowMs: FIXED_NOW_MS }).valid, true);
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "once", runAtMs: FIXED_NOW_MS }), { nowMs: FIXED_NOW_MS }).firstErrorField, "runAtMs");
  assert.equal(
    validateScheduledTaskDraft(createValidDraft({ mode: "once", runAtMs: FIXED_NOW_MS - 60_000 }), { nowMs: FIXED_NOW_MS }).firstErrorField,
    "runAtMs",
  );
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "once", runAtMs: null }), { nowMs: FIXED_NOW_MS }).firstErrorField, "runAtMs");
  assert.equal(
    validateScheduledTaskDraft(createValidDraft({ mode: "once", runAtMs: FIXED_NOW_MS - 60_000, enabled: false }), {
      nowMs: FIXED_NOW_MS,
      allowPastOnceWhenPaused: true,
    }).valid,
    true,
  );

  // 2. 按间隔：正整数校验（1..525600）与首次执行时间
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "interval", intervalMinutes: 1 }), { nowMs: FIXED_NOW_MS }).valid, true);
  assert.equal(
    validateScheduledTaskDraft(createValidDraft({ mode: "interval", intervalMinutes: SCHEDULED_MAX_INTERVAL_MINUTES }), { nowMs: FIXED_NOW_MS }).valid,
    true,
  );
  for (const invalidMinutes of [0, -5, 1.5, "2.5", "", "abc", SCHEDULED_MAX_INTERVAL_MINUTES + 1]) {
    const res = validateScheduledTaskDraft(createValidDraft({ mode: "interval", intervalMinutes: invalidMinutes }), { nowMs: FIXED_NOW_MS });
    assert.equal(res.valid, false, `间隔 ${String(invalidMinutes)} 必须被拒绝`);
    assert.equal(res.firstErrorField, "intervalMinutes");
  }
  assert.equal(
    validateScheduledTaskDraft(createValidDraft({ mode: "interval", intervalMinutes: 30, runAtMs: null }), { nowMs: FIXED_NOW_MS }).firstErrorField,
    "runAtMs",
  );

  // 3. 每天 / 4. 工作日
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "daily", hour: "08", minute: "15" }), { nowMs: FIXED_NOW_MS }).valid, true);
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "weekday", hour: "09", minute: "30" }), { nowMs: FIXED_NOW_MS }).valid, true);
  assert.equal(buildFriendlyCronExpression("daily", "08", "15"), "15 8 * * *");
  assert.equal(buildFriendlyCronExpression("weekday", "09", "30"), "30 9 * * 1-5");

  // 5. 每周：至少选一天
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "weekly", weekdays: [1, 4] }), { nowMs: FIXED_NOW_MS }).valid, true);
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "weekly", weekdays: [] }), { nowMs: FIXED_NOW_MS }).firstErrorField, "weekdays");
  assert.equal(buildFriendlyCronExpression("weekly", "10", "05", [5, 1, 3, 1]), "5 10 * * 1,3,5");

  // 6. Cron：严格 5 段非空
  assert.equal(validateScheduledTaskDraft(createValidDraft({ mode: "cron", cron: "0 */2 * * 1-5" }), { nowMs: FIXED_NOW_MS }).valid, true);
  for (const badCron of ["", "   ", "0 9 * *", "0 9 * * * *"]) {
    const res = validateScheduledTaskDraft(createValidDraft({ mode: "cron", cron: badCron }), { nowMs: FIXED_NOW_MS });
    assert.equal(res.valid, false, `Cron "${badCron}" 必须被拒绝`);
    assert.equal(res.firstErrorField, "cron");
  }

  // 简单 Cron 反向解析与摘要
  assert.deepEqual(parseSimpleCron("30 9 * * 1-5"), { mode: "weekday", hour: "09", minute: "30", weekdays: [1, 2, 3, 4, 5] });
  assert.equal(formatScheduleCadence({ kind: "cron", cron: "0 10 * * 1,3,5", timezone: "Asia/Shanghai" }), "每周一、三、五 10:00");
  assert.equal(formatScheduleCadence({ kind: "interval", startAtMs: FIXED_NOW_MS, intervalMinutes: 120, timezone: "Asia/Shanghai" }), "每 2 小时");
});

test("canEnableScheduledTask：过期一次性任务拦截并引导进入编辑页重设未来时间", () => {
  const expiredOnce = {
    enabled: false,
    status: "completed",
    schedule: { kind: "once", startAtMs: FIXED_NOW_MS - 1_000, timezone: "Asia/Shanghai" },
  };
  const expiredRes = canEnableScheduledTask(expiredOnce, FIXED_NOW_MS);
  assert.equal(expiredRes.allowed, false);
  assert.equal(expiredRes.shouldEdit, true);
  assert.ok(expiredRes.reason.includes("未来时间"));

  // 恰好等于当前时刻的一次性任务同样视为已过期
  const atNowOnce = {
    enabled: false,
    status: "paused",
    schedule: { kind: "once", startAtMs: FIXED_NOW_MS, timezone: "Asia/Shanghai" },
  };
  assert.equal(canEnableScheduledTask(atNowOnce, FIXED_NOW_MS).allowed, false);
  assert.equal(canEnableScheduledTask(atNowOnce, FIXED_NOW_MS).shouldEdit, true);

  // 未来的 once 允许直接启用
  const futureOnce = {
    enabled: false,
    status: "paused",
    schedule: { kind: "once", startAtMs: FIXED_NOW_MS + 600_000, timezone: "Asia/Shanghai" },
  };
  assert.deepEqual(canEnableScheduledTask(futureOnce, FIXED_NOW_MS), { allowed: true, reason: "", shouldEdit: false });

  // 周期任务即便 startAtMs 在过去仍允许启用（调度器自动推进下一槽位）
  const pastInterval = {
    enabled: false,
    status: "paused",
    schedule: { kind: "interval", startAtMs: FIXED_NOW_MS - 86_400_000, intervalMinutes: 60, timezone: "Asia/Shanghai" },
  };
  assert.equal(canEnableScheduledTask(pastInterval, FIXED_NOW_MS).allowed, true);

  // 运行中任务禁止切换，但不引导编辑
  const runningTask = {
    enabled: true,
    status: "running",
    schedule: { kind: "cron", cron: "0 9 * * *", timezone: "Asia/Shanghai" },
  };
  const runningRes = canEnableScheduledTask(runningTask, FIXED_NOW_MS);
  assert.equal(runningRes.allowed, false);
  assert.equal(runningRes.shouldEdit, false);
});

test("isScheduledTaskDraftDirty 精确检测脏状态并忽略星期排列顺序差异", () => {
  const initial = createValidDraft({ weekdays: [1, 3, 5] });
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial }), false);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, weekdays: [5, 1, 3] }), false);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, intervalMinutes: "60" }), false);
  assert.equal(isScheduledTaskDraftDirty(null, initial), false);

  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, name: "新名称" }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, prompt: `${initial.prompt}\n补充` }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, instanceId: "claude:wsl" }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, projectId: "" }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, model: "gpt-5.4-mini" }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, reasoningEffort: "high" }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, mode: "cron" }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, runAtMs: initial.runAtMs + 60_000 }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, intervalMinutes: 120 }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, weekdays: [1, 2, 3, 5] }), true);
  assert.equal(isScheduledTaskDraftDirty(initial, { ...initial, cron: "0 9 * * *" }), true);
});

test("buildScheduledTaskPresets：18:00 前包含今天 18:00，18:00 后自动跳过并全部落于未来", () => {
  const morningMs = new Date(2026, 4, 15, 10, 15, 0, 0).getTime();
  const morningPresets = buildScheduledTaskPresets(morningMs);
  assert.deepEqual(
    morningPresets.map(p => p.label),
    ["1 小时后", "今天 18:00", "明天 09:00", "下周一 09:00"],
  );
  for (const preset of morningPresets) {
    assert.ok(preset.value > morningMs, `${preset.label} 必须严格晚于当前时间`);
    assert.equal(preset.resolve(), preset.value);
  }
  assert.equal(morningPresets[1].value, new Date(2026, 4, 15, 18, 0, 0, 0).getTime());

  // 17:59:30 距离 18:00 不足 1 分钟，同样必须跳过“今天 18:00”
  const almost18Ms = new Date(2026, 4, 15, 17, 59, 30, 0).getTime();
  assert.deepEqual(
    buildScheduledTaskPresets(almost18Ms).map(p => p.label),
    ["1 小时后", "明天 09:00", "下周一 09:00"],
  );

  // 19:30 已过今天 18:00，必须跳过
  const eveningMs = new Date(2026, 4, 15, 19, 30, 0, 0).getTime();
  const eveningPresets = buildScheduledTaskPresets(eveningMs);
  assert.deepEqual(
    eveningPresets.map(p => p.label),
    ["1 小时后", "明天 09:00", "下周一 09:00"],
  );
  for (const preset of eveningPresets) {
    assert.ok(preset.value > eveningMs);
  }
});

test("buildWorkspaceProjectSelectOptions：固定置顶「不在项目中工作」、过滤 synthetic、全项 searchLabelOnly 与重名路径区分", () => {
  const options = buildWorkspaceProjectSelectOptions(
    [
      { id: "p1", name: "Elves", cwd: "E:/code/elves" },
      { id: "p-syn", name: "历史目录", cwd: "E:/tmp", synthetic: true },
      { id: "p2", name: "Elves", roots: ["D:/work/elves", "D:/work/elves-docs"] },
      { id: "p3", name: "Docs", cwd: "E:/code/docs" },
    ],
    "p-archived",
  );

  // 首位固定「不在项目中工作」且 value=""
  assert.equal(options[0].value, "");
  assert.equal(options[0].label, "不在项目中工作");
  assert.equal(options[0].isNoProject, true);
  assert.equal(options[0].searchLabelOnly, true);

  // 过滤 synthetic
  assert.equal(
    options.some(opt => opt.value === "p-syn"),
    false,
  );

  // 重名项目附带路径 description 以便视觉区分，非重名项目不展示冗余路径
  const p1 = options.find(opt => opt.value === "p1");
  const p2 = options.find(opt => opt.value === "p2");
  const p3 = options.find(opt => opt.value === "p3");
  assert.equal(p1.description, "E:/code/elves");
  assert.equal(p2.description, "D:/work/elves · D:/work/elves-docs");
  assert.equal(p3.description, undefined);

  // 历史绑定但不在当前列表的 selectedId 保留兜底回显
  const fallback = options.find(opt => opt.value === "p-archived");
  assert.ok(fallback);
  assert.equal(fallback.label, "p-archived（已保存项目）");

  // 全部选项均启用 searchLabelOnly
  assert.equal(
    options.every(opt => opt.searchLabelOnly === true),
    true,
  );
});

test("编辑历史周期任务锚点保留、最近 5 次运行记录裁剪与默认适配器接口契约", async () => {
  // 历史周期任务未修改首次执行时间时保留原 startAtMs 锚点
  const oldStartMs = FIXED_NOW_MS - 3 * 3_600_000;
  const legacyIntervalTask = {
    id: "task-1",
    name: "每小时检查",
    prompt: "检查状态",
    instanceId: "codex:local",
    model: "gpt-5.4",
    reasoningEffort: "medium",
    projectId: "",
    schedule: { kind: "interval", startAtMs: oldStartMs, intervalMinutes: 60, timezone: "Asia/Shanghai" },
    enabled: true,
    nextRunAtMs: FIXED_NOW_MS + 3_600_000,
    recentRuns: Array.from({ length: 8 }, (_, idx) => ({
      atMs: FIXED_NOW_MS - (idx + 1) * 3_600_000,
      source: idx === 0 ? "manual" : "scheduled",
      status: idx === 1 ? "failed" : "success",
      threadId: `th-${idx}`,
      error: idx === 1 ? "超时" : null,
    })),
  };

  assert.equal(collectRecentRuns(legacyIntervalTask).length, 5);

  const { draft, originalDisplayRunAtMs } = createInitialDraft(legacyIntervalTask, { nowMs: FIXED_NOW_MS });
  const rebuilt = buildSchedulePayloadFromDraft(draft, {
    timezone: "Asia/Shanghai",
    originalSchedule: legacyIntervalTask.schedule,
    originalDisplayRunAtMs,
  });
  assert.equal(rebuilt.kind, "interval");
  assert.equal(rebuilt.startAtMs, oldStartMs);

  // 本地预览返回未来 3 次时间点
  const localPreview = buildLocalSchedulePreview(rebuilt, { nowMs: FIXED_NOW_MS, count: 3 });
  assert.equal(localPreview.valid, true);
  assert.equal(localPreview.nextRunsMs.length, 3);
  assert.ok(localPreview.nextRunsMs[0] > FIXED_NOW_MS);

  // 默认适配器调用 /api/read/scheduledTaskPreview 与 /api/action/*
  const calls = [];
  const adapter = createDefaultScheduledTasksAdapter({
    request: async (apiPath, payload) => {
      calls.push({ apiPath, payload });
      if (apiPath === "/api/read/scheduledTaskPreview") {
        return { valid: true, timezone: "Asia/Shanghai", nextRunsMs: [FIXED_NOW_MS + 60_000] };
      }
      if (apiPath === "/api/read/scheduledTasks") {
        return { tasks: [legacyIntervalTask] };
      }
      return { state: "completed", result: { ok: true } };
    },
  });

  const previewRes = await adapter.previewSchedule({ schedule: rebuilt, count: 3 });
  assert.equal(previewRes.valid, true);
  assert.equal(previewRes.nextRunsMs.length, 1);

  await adapter.runTask("task-1");
  await adapter.toggleTask("task-1", false);
  await adapter.deleteTask("task-1");

  assert.deepEqual(
    calls.map(c => c.apiPath),
    ["/api/read/scheduledTaskPreview", "/api/action/runScheduledTask", "/api/action/toggleScheduledTask", "/api/action/deleteScheduledTask"],
  );
});

test("源码静态门禁：严禁使用旧思考深度术语，且页面完整复用 @elves/ui 关键原语与规范配置", () => {
  const dir = path.join(REPO_ROOT, "apps/elves-workspace/src/pages/scheduled-tasks");
  const files = [
    "scheduledTasksModel.ts",
    "scheduledTasksAdapter.ts",
    "ScheduledBrandIcon.tsx",
    "ScheduledTaskCard.tsx",
    "ScheduledTaskEditor.tsx",
    "ScheduledTasksPage.tsx",
    "useScheduledTaskEditor.ts",
    "index.ts",
  ];

  let combined = "";
  for (const name of files) {
    const content = readFileSync(path.join(dir, name), "utf8");
    combined += `\n${content}`;
    // 严禁使用旧称“推理等级”“思考等级”
    assert.equal(content.includes("推理等级"), false, `${name} 不得出现旧称“推理等级”`);
    assert.equal(content.includes("思考等级"), false, `${name} 不得出现旧称“思考等级”`);
  }

  // 关键规范与原语接入核对
  assert.ok(combined.includes('kind="permission"'), "非本机工作区必须使用 StateBlock(kind='permission')");
  assert.ok(combined.includes("RevalidatingContainer"), "刷新态必须复用 RevalidatingContainer");
  assert.ok(combined.includes("DateTimePicker"), "一次性/起始时间必须复用 @elves/ui DateTimePicker");
  assert.ok(combined.includes('id="scheduled-interval-value"'), "按间隔必须提供数值输入框 #scheduled-interval-value");
  assert.ok(combined.includes('id="scheduled-interval-unit"'), "按间隔必须提供分钟/小时单位选择器 #scheduled-interval-unit");
  assert.ok(combined.includes('menuWidth="model"'), '模型选择器必须配置 menuWidth="model"（250~350px 规范宽度）');
  assert.ok(combined.includes("searchLabelOnly"), "工作区项目选择器必须开启 searchLabelOnly");
  assert.ok(combined.includes("pinned: true"), "置顶项「不在项目中工作」必须开启 pinned 固定在列表顶部");
  assert.ok(combined.includes("excludeFromSearchThreshold"), "置顶项「不在项目中工作」必须排除出 9 项自动搜索阈值统计");
  assert.ok(combined.includes("/api/read/scheduledTaskPreview"), "实时预览必须调用 /api/read/scheduledTaskPreview");
  assert.ok(combined.includes("ConfirmDialog"), "删除与未保存离开必须使用 ConfirmDialog");
  assert.ok(combined.includes("showToast"), "全局反馈必须复用 showToast");
  assert.ok(combined.includes("max-w-[1000px]"), "主视图必须采用 1000px 居中布局");
  assert.equal(combined.includes("/api/read/instances"), false, "严禁调用不存在的 /api/read/instances 接口");

  const pageSrc = readFileSync(path.join(dir, "ScheduledTasksPage.tsx"), "utf8");
  const cardSrc = readFileSync(path.join(dir, "ScheduledTaskCard.tsx"), "utf8");
  const editorSrc = readFileSync(path.join(dir, "ScheduledTaskEditor.tsx"), "utf8");
  const modelSrc = readFileSync(path.join(dir, "scheduledTasksModel.ts"), "utf8");
  const editorHookSrc = readFileSync(path.join(dir, "useScheduledTaskEditor.ts"), "utf8");

  assert.equal(pageSrc.includes("listInstances(true).catch(() => null)"), false, "禁止静默吞掉实例加载错误");
  assert.match(pageSrc, /useOverlayStore\.getState\(\)\.hasOpenOverlay\(\)/, "Escape 监听必须先检查统一浮层注册栈");
  assert.match(pageSrc, /useLayoutEffect/);
  assert.match(pageSrc, /onOpenThreadRef/);
  assert.match(pageSrc, /:not\(\[data-ending-style\]\)/);
  assert.match(editorHookSrc, /useLayoutEffect/);

  // D 组超范围清理、基线文案对齐与 format.js / display-labels.js 真源去重守卫
  assert.equal(combined.includes("durationMs"), false, "超范围清理：定时任务页不得包含线上不存在的 durationMs 字段或展示");
  assert.equal(combined.includes("formatRunDuration"), false, "超范围清理：定时任务页不得包含 formatRunDuration");
  assert.equal(editorSrc.includes("耗时"), false, "超范围清理：最近运行记录不得展示耗时文案");
  assert.doesNotMatch(cardSrc, />\s*立即运行\s*</, "卡片运行按钮可见文案必须恢复基线「运行」");
  assert.match(cardSrc, />\s*运行\s*</, "卡片运行按钮文案须为「运行」");
  assert.match(pageSrc, /新建任务/, "页头主按钮文案须对齐基线「新建任务」");
  assert.match(pageSrc, /清除筛选/, "筛选清空按钮文案须对齐基线「清除筛选」");
  assert.match(editorSrc, /独立指定执行实例、工作区项目、模型与思考深度/, "编辑页副标题须对齐基线");
  assert.match(editorSrc, /首次执行/, "日期时间字段标题须对齐基线「首次执行」");
  assert.match(editorSrc, /assets\/harness\/format\.js/, "ScheduledTaskEditor 必须直接从 assets/harness/format.js 导入 formatByteSize");
  assert.equal(/\bfunction\s+formatByteSize\b/.test(modelSrc), false, "scheduledTasksModel.ts 不得重新定义 formatByteSize");
  assert.match(modelSrc, /assets\/harness\/format\.js/, "scheduledTasksModel.ts 必须从 assets/harness/format.js 导入 formatDateTime");
  assert.match(modelSrc, /assets\/harness\/display-labels\.js/, "scheduledTasksModel.ts 必须从 assets/harness/display-labels.js 导入思考深度真源");
});

test("按间隔双单位换算：120 分钟自动回显为 2 小时并按单位序列化提交", () => {
  const intervalTask = {
    id: "task-2h",
    name: "两小时巡检",
    prompt: "检查服务",
    instanceId: "codex:local",
    model: "gpt-5.4",
    schedule: { kind: "interval", startAtMs: FIXED_NOW_MS + 600_000, intervalMinutes: 120, timezone: "Asia/Shanghai" },
    enabled: true,
  };
  const { draft } = createInitialDraft(intervalTask, { nowMs: FIXED_NOW_MS });
  assert.equal(draft.mode, "interval");
  assert.equal(draft.intervalValue, 2);
  assert.equal(draft.intervalUnit, "hours");
  assert.equal(buildSchedulePayloadFromDraft(draft, { timezone: "Asia/Shanghai" }).intervalMinutes, 120);

  const minutesDraft = { ...draft, intervalValue: 45, intervalUnit: "minutes", intervalMinutes: 45 };
  assert.equal(buildSchedulePayloadFromDraft(minutesDraft, { timezone: "Asia/Shanghai" }).intervalMinutes, 45);
  assert.equal(validateScheduledTaskDraft(minutesDraft, { nowMs: FIXED_NOW_MS, availableInstanceIds: ["codex:local"] }).valid, true);

  const hoursDraft = { ...draft, intervalValue: 3, intervalUnit: "hours" };
  assert.equal(buildSchedulePayloadFromDraft(hoursDraft, { timezone: "Asia/Shanghai" }).intervalMinutes, 180);
});

test("R1-B P0-2：默认适配器并发对接 /api/settings/environments + /api/settings/shared，并补齐 listProjects(/api/read/sidebar)", async () => {
  const calls = [];
  const adapter = createDefaultScheduledTasksAdapter({
    request: async (apiPath, payload) => {
      calls.push({ apiPath, payload });
      if (apiPath === "/api/settings/environments") {
        return {
          ok: true,
          instances: [
            { id: "codex:local", backend: "codex", label: "Codex", installed: true, ready: true },
            { id: "claude:local", backend: "claude", label: "Claude", installed: false, ready: false },
            { id: "claude:wsl:abc", backend: "claude", label: "Claude · wsl-elves-us", installed: true, ready: true },
            { id: "antigravity:local", backend: "antigravity", label: "Antigravity", installed: true, ready: true },
          ],
        };
      }
      if (apiPath === "/api/settings/shared") {
        return {
          ok: true,
          snapshot: {
            revision: 3,
            settings: {
              sessionInstances: {
                "codex:local": true,
                "claude:wsl:abc": true,
                "antigravity:local": false,
              },
            },
          },
        };
      }
      if (apiPath === "/api/read/sidebar") {
        return {
          ok: true,
          projects: [
            { id: "proj-1", name: "Elves", cwd: "E:/code/elves" },
            { id: "proj-syn", name: "虚拟分组", synthetic: true },
            { id: "proj-2", roots: ["D:/work/app"] },
          ],
        };
      }
      throw new Error(`未预期路径: ${apiPath}`);
    },
  });

  const instances = await adapter.listInstances(true);
  assert.deepEqual(
    instances.map(item => ({ id: item.id, enabled: item.enabled, ready: item.ready })),
    [
      { id: "codex:local", enabled: true, ready: true },
      { id: "claude:wsl:abc", enabled: true, ready: true },
      { id: "antigravity:local", enabled: false, ready: true },
    ],
    "必须过滤 installed=false 的实例，并严格依据 shared.settings.sessionInstances 计算启用态",
  );

  const envCall = calls.find(c => c.apiPath === "/api/settings/environments");
  const sharedCall = calls.find(c => c.apiPath === "/api/settings/shared");
  assert.deepEqual(envCall?.payload, { force: true });
  assert.equal(sharedCall?.payload, undefined, "/api/settings/shared 必须以 GET(无 body) 方式请求");

  const projects = await adapter.listProjects();
  assert.deepEqual(projects, [
    { id: "proj-1", name: "Elves", cwd: "E:/code/elves", synthetic: false },
    { id: "proj-2", roots: ["D:/work/app"], synthetic: false },
  ]);
});

test("基线 14/20 回归补齐：工作日回显、历史间隔锚点保留与切回独立工作区清空 projectId、过期任务切模式用未来锚点", () => {
  // 1) 编辑 30 9 * * 1-5 回显工作日模式，切 Cron 同步表达式
  const weekdayTask = {
    id: "task-weekday",
    name: "工作日晨报",
    prompt: "汇总昨日变更",
    instanceId: "codex:local",
    model: "gpt-5.4",
    reasoningEffort: "high",
    projectId: "proj-1",
    schedule: { kind: "cron", cron: "30 9 * * 1-5", timezone: "Asia/Shanghai" },
    enabled: true,
    recentRuns: [
      { atMs: FIXED_NOW_MS - 3_600_000, source: "scheduled", status: "success", threadId: "th-a" },
      { atMs: FIXED_NOW_MS - 7_200_000, source: "manual", status: "failed", threadId: "th-b", error: "上游超时" },
    ],
  };
  const { draft: wdDraft } = createInitialDraft(weekdayTask, { nowMs: FIXED_NOW_MS });
  assert.equal(wdDraft.mode, "weekday");
  assert.equal(wdDraft.hour, "09");
  assert.equal(wdDraft.minute, "30");
  assert.deepEqual(wdDraft.weekdays, [1, 2, 3, 4, 5]);
  assert.equal(buildFriendlyCronExpression("weekday", wdDraft.hour, wdDraft.minute), "30 9 * * 1-5");

  const runs = collectRecentRuns(weekdayTask);
  assert.equal(runs.length, 2);
  assert.equal("durationMs" in runs[0], false, "运行记录不应伪造 durationMs 字段");
  assert.equal(runs[1].error, "上游超时");

  // 2) 自定义 120 分钟间隔任务：未改时间保留原历史 startAtMs 锚点；切回独立工作区清空 projectId=""
  const historicalStart = FIXED_NOW_MS - 4 * 3_600_000;
  const intervalTask = {
    id: "task-120m",
    name: "双小时巡检",
    prompt: "巡检状态",
    instanceId: "codex:local",
    model: "gpt-5.4",
    projectId: "proj-1",
    schedule: { kind: "interval", startAtMs: historicalStart, intervalMinutes: 120, timezone: "Asia/Shanghai" },
    enabled: true,
  };
  const { draft: intDraft, originalDisplayRunAtMs } = createInitialDraft(intervalTask, { nowMs: FIXED_NOW_MS });
  assert.equal(intDraft.mode, "interval");
  assert.equal(intDraft.intervalValue, 2);
  assert.equal(intDraft.intervalUnit, "hours");
  const standaloneDraft = { ...intDraft, projectId: "" };
  const payload = buildSchedulePayloadFromDraft(standaloneDraft, {
    timezone: "Asia/Shanghai",
    originalSchedule: intervalTask.schedule,
    originalDisplayRunAtMs,
  });
  assert.equal(payload.kind, "interval");
  assert.equal(payload.startAtMs, historicalStart, "未改首次执行时间时必须保留历史锚点");
  assert.equal(standaloneDraft.projectId, "", "切回独立工作区时提交 projectId 为空字符串");

  // 修改了首次执行时间后（避开原展示锚点），不再沿用旧锚点而采用新时间
  const modifiedRunAt = FIXED_NOW_MS + 3 * 3_600_000;
  const modifiedPayload = buildSchedulePayloadFromDraft(
    { ...intDraft, runAtMs: modifiedRunAt },
    { timezone: "Asia/Shanghai", originalSchedule: intervalTask.schedule, originalDisplayRunAtMs },
  );
  assert.equal(modifiedPayload.startAtMs, modifiedRunAt);

  // 3) 过期一次性任务开启拦截后进编辑页，切至 interval 模式自动使用未来锚点时间
  const expiredOnceTask = {
    id: "task-expired",
    name: "旧发版提醒",
    prompt: "发送发版通知",
    instanceId: "codex:local",
    model: "gpt-5.4",
    projectId: "",
    schedule: { kind: "once", startAtMs: FIXED_NOW_MS - 7_200_000, timezone: "Asia/Shanghai" },
    enabled: false,
    status: "completed",
  };
  const gate = canEnableScheduledTask(expiredOnceTask, FIXED_NOW_MS);
  assert.equal(gate.allowed, false);
  assert.equal(gate.shouldEdit, true);
  const { draft: expDraft } = createInitialDraft(expiredOnceTask, { nowMs: FIXED_NOW_MS });
  assert.equal(expDraft.mode, "once");
  // 若用户切到 interval 并将 runAtMs 设为未来时间，则校验放行且本地预览均在未来
  const switchedFuture = buildSchedulePayloadFromDraft(
    { ...expDraft, mode: "interval", runAtMs: FIXED_NOW_MS + 1_800_000, intervalMinutes: 60 },
    { timezone: "Asia/Shanghai" },
  );
  const switchedPreview = buildLocalSchedulePreview(switchedFuture, { nowMs: FIXED_NOW_MS, count: 3 });
  assert.equal(switchedPreview.valid, true);
  assert.ok(switchedPreview.nextRunsMs.every(ts => ts > FIXED_NOW_MS));

  // 4) 项目菜单置顶项与 20-theme-session-isolation-mobile 对齐
  const projOpts = buildWorkspaceProjectSelectOptions(
    Array.from({ length: 8 }, (_, idx) => ({ id: `p-${idx}`, name: `项目 ${idx}`, cwd: `E:/p-${idx}` })),
    "",
  );
  assert.equal(projOpts.length, 9);
  assert.equal(projOpts[0].value, "");
  assert.equal(projOpts[0].label, "不在项目中工作");
  assert.equal(projOpts[0].isNoProject, true);
  assert.equal(
    projOpts.every(o => o.searchLabelOnly === true),
    true,
  );
});
