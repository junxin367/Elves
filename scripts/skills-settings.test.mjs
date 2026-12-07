import assert from "node:assert/strict";
import test from "node:test";

import {
  SKILL_ICON_ONLY_THRESHOLD,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForSkill,
  filterSkills,
  formatSkillBytes,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  validateSkillDraft,
} from "../assets/harness/features/settings/skills-header-model.js";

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

test("Skills 矩阵复用方案 B+ 阈值：<=3 宽桌面带名称，>=4 及窄桌面纯图标，环境分组默认常驻", () => {
  assert.equal(SKILL_ICON_ONLY_THRESHOLD, 4);
  assert.equal(isIconOnlyHeader(LOCAL_3), false);
  assert.equal(isIconOnlyHeader(LOCAL_3, { compact: true }), true);
  assert.equal(isIconOnlyHeader(MULTI_5), true);
  assert.equal(instanceColumnWidth(LOCAL_3[0], false), 104);
  assert.equal(instanceColumnWidth(LOCAL_3[2], false), 128);
  assert.equal(instanceColumnWidth(LOCAL_3[2], true), 58);

  const groups = groupInstancesByEnv(MULTI_5);
  assert.deepEqual(
    groups.map(g => ({ isWsl: g.isWsl, distro: g.distro, count: g.items.length })),
    [
      { isWsl: false, distro: "", count: 3 },
      { isWsl: true, distro: "Ubuntu", count: 1 },
      { isWsl: true, distro: "Debian", count: 1 },
    ],
  );
  assert.equal(distroKey("Ubuntu-24.04"), "ubuntu");
  assert.equal(distroIconName("Debian"), "debian");
  assert.equal(distroIconName("claude-us"), "wsl");
});

test("Skills 筛选、大小格式化与表单校验", () => {
  const skills = [
    { id: "root-cause", name: "Root Cause", description: "故障排查", enabled: { "codex:local": true, "claude:local": true } },
    { id: "logo-maker", name: "Logo Maker", description: "图标生成", enabled: { "codex:local": false } },
  ];
  assert.equal(enabledCountForSkill(skills[0], LOCAL_3), 2);
  assert.equal(enabledCountForInstance(LOCAL_3[0], skills), 1);
  assert.equal(filterSkills(skills, LOCAL_3, { filter: "enabled" }).length, 1);
  assert.equal(filterSkills(skills, LOCAL_3, { filter: "disabled" }).length, 1);
  assert.equal(filterSkills(skills, LOCAL_3, { query: "故障" }).length, 1);
  assert.equal(formatSkillBytes(512), "512 B");
  assert.equal(formatSkillBytes(2048), "2.0 KiB");
  assert.equal(formatSkillBytes(2 * 1024 * 1024), "2.0 MiB");

  const dup = validateSkillDraft(
    { id: "Root-Cause", name: "Root Cause", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set(["root-cause"]) },
  );
  assert.equal(dup.valid, false);
  assert.match(dup.errors.id, /已存在/);

  const reserved = validateSkillDraft(
    { id: "CON", name: "Bad", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(reserved.valid, false);
  assert.match(reserved.errors.id, /保留/);

  const dotStart = validateSkillDraft(
    { id: ".hidden", name: "Bad", description: "", body: "# Steps" },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(dotStart.valid, false);

  const emptyBody = validateSkillDraft(
    { id: "valid-skill", name: "Valid", description: "ok", body: "   " },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(emptyBody.valid, false);
  assert.match(emptyBody.errors.body, /正文/);

  const ok = validateSkillDraft(
    { id: "valid-skill", name: "Valid", description: "ok", body: "# Run\nDo stuff." },
    { mode: "create", existingIds: new Set() },
  );
  assert.equal(ok.valid, true);
});
