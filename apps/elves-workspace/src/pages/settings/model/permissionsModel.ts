// 权限设置纯逻辑模型（对齐 assets/harness/permissions.js）：
// 覆盖 Codex 批准策略 / 沙盒模式、Claude 权限模式与 Antigravity 4 档权限模式及兜底模式解析。

import type { ExtensionBackend } from "./extensionTypes";

export interface PermissionModeOption {
  readonly value: string;
  readonly label: string;
  readonly shortLabel?: string;
  readonly icon?: string;
  readonly description?: string;
}

export const CODEX_APPROVAL_POLICY_OPTIONS: readonly PermissionModeOption[] = Object.freeze([
  { value: "", label: "使用原生默认" },
  { value: "on-request", label: "请求批准" },
  { value: "never", label: "从不请求批准" },
]);

export const CODEX_SANDBOX_MODE_OPTIONS: readonly PermissionModeOption[] = Object.freeze([
  { value: "", label: "使用原生默认" },
  { value: "read-only", label: "只读" },
  { value: "workspace-write", label: "工作区写入" },
  { value: "danger-full-access", label: "完全访问权限" },
]);

export const CLAUDE_PERMISSION_MODES: readonly PermissionModeOption[] = Object.freeze([
  { value: "default", label: "手动", icon: "claudeManual", description: "每次更改前都先询问" },
  { value: "acceptEdits", label: "接受编辑", icon: "claudeEdits", description: "自动接受所有文件编辑" },
  { value: "plan", label: "计划", icon: "claudePlan", description: "更改前先制定计划" },
  { value: "auto", label: "自动", icon: "claudeAuto", description: "由 Claude 处理权限决策" },
  { value: "bypassPermissions", label: "绕过权限", icon: "claudeBypass", description: "接受所有权限请求" },
]);

// 用户要求 Antigravity 去除计划模式、提供询问确认 / 自动编辑 / 自动执行 / 无限制模式。
export const ANTIGRAVITY_PERMISSION_MODES: readonly PermissionModeOption[] = Object.freeze([
  { value: "default", label: "询问确认", icon: "claudeManual", description: "按权限设置，在编辑与执行命令前询问" },
  { value: "accept-edits", label: "自动编辑", icon: "claudeEdits", description: "自动接受工作区文件修改，命令仍需确认" },
  { value: "auto", label: "自动执行", icon: "claudeAuto", description: "自动批准文件编辑与安全命令，不可逆操作仍询问" },
  { value: "bypassPermissions", label: "无限制模式", shortLabel: "无限制", icon: "claudeBypass", description: "自动批准所有权限请求，不再询问" },
]);

export function getPermissionModeOptions(backend: ExtensionBackend, supportedModes?: readonly string[] | null): PermissionModeOption[] {
  const base = backend === "claude" ? CLAUDE_PERMISSION_MODES : backend === "antigravity" ? ANTIGRAVITY_PERMISSION_MODES : [];
  if (!supportedModes) return [...base];
  return base
    .filter(opt => supportedModes.includes(opt.value) || (backend === "claude" && opt.value === "default" && supportedModes.includes("manual")))
    .map(opt => ({
      ...opt,
      value: backend === "claude" && opt.value === "default" && !supportedModes.includes("default") && supportedModes.includes("manual") ? "manual" : opt.value,
    }));
}

export function resolveFallbackPermissionMode(backend: ExtensionBackend, supportedModes?: readonly string[] | null): string {
  const options = getPermissionModeOptions(backend, supportedModes);
  return options.find(opt => opt.value === "default" || opt.value === "manual")?.value ?? "";
}
