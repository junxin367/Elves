// 跨实例统一 Skills 矩阵纯函数模型（零 DOM、零副作用，可直接由 Node 单元测试验证）。
// 表头方案 B+ 与环境分组直接复用 extension-matrix-model.js，与 MCP 页严格一致。
import {
  MATRIX_ICON_ONLY_THRESHOLD,
  MATRIX_NARROW_CONTAINER_PX,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForItem,
  executeBatchToggle,
  groupInstancesByEnv,
  instanceColumnWidth,
  instanceDisplayLabel,
  isIconOnlyHeader,
  nativePngIconData,
  shouldApplySnapshotSeq,
} from "./extension-matrix-model.js";

export {
  MATRIX_ICON_ONLY_THRESHOLD as SKILL_ICON_ONLY_THRESHOLD,
  MATRIX_NARROW_CONTAINER_PX as SKILL_NARROW_CONTAINER_PX,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForItem as enabledCountForSkill,
  executeBatchToggle,
  groupInstancesByEnv,
  instanceColumnWidth,
  instanceDisplayLabel,
  isIconOnlyHeader,
  nativePngIconData,
  shouldApplySnapshotSeq,
};

export const SKILL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const WINDOWS_RESERVED_STEMS = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

export function filterSkills(skills = [], instances = [], { query = "", filter = "all" } = {}) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  return skills.filter(skill => {
    const active = enabledCountForItem(skill, instances) > 0;
    if (filter === "enabled" && !active) return false;
    if (filter === "disabled" && active) return false;
    if (!q) return true;
    const haystack = `${skill.name || ""} ${skill.id || ""} ${skill.description || ""}`.toLowerCase();
    return haystack.includes(q);
  });
}

export function formatSkillBytes(bytes = 0) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(num < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
}

export function validateSkillDraft(draft, { mode = "create", existingIds = new Set() } = {}) {
  const errors = { id: "", name: "", description: "", body: "" };
  const id = String(draft?.id || "").trim();
  const lowered = id.toLowerCase();
  const stem = id.split(".")[0].toUpperCase();
  if (!id) {
    errors.id = "请输入 Skill 目录标识（如 my-skill）";
  } else if (id === "." || id === ".." || id.startsWith(".") || !SKILL_ID_PATTERN.test(id)) {
    errors.id = "仅允许以字母/数字开头，包含字母、数字及 - _ .（1～128 字符）";
  } else if (WINDOWS_RESERVED_STEMS.has(stem)) {
    errors.id = "不能使用系统保留目录名称";
  } else if (mode === "create" && [...existingIds].some(existing => String(existing).toLowerCase() === lowered)) {
    errors.id = `已存在目录标识为「${id}」（或仅大小写不同）的 Skill`;
  }

  const name = String(draft?.name || "").trim();
  if (name.length > 128) {
    errors.name = "显示名称不能超过 128 个字符";
  }

  const description = String(draft?.description || "").trim();
  if (description.length > 1024) {
    errors.description = "说明文案不能超过 1024 个字符";
  }

  const body = String(draft?.body || "");
  if (!body.trim()) {
    errors.body = "请输入 SKILL.md 指令正文内容";
  } else if (new TextEncoder().encode(body).length > 60 * 1024) {
    errors.body = "SKILL.md 正文超过 60 KiB 限制";
  }

  const valid = Object.values(errors).every(msg => !msg);
  return { valid, errors };
}
