// MCP 与 Skills 命令行参数解析/格式化、草稿表单校验（含 Windows 保留名、大小写不敏感去重与 60 KiB 正文上限）。
// 严格对齐 assets/harness/features/settings/mcp-header-model.js 与 skills-header-model.js。

import { type ExtensionScope, MCP_ID_PATTERN, type McpTransport, SKILL_BODY_MAX_BYTES, SKILL_ID_PATTERN } from "./extensionTypes";

export const WINDOWS_RESERVED_STEMS: ReadonlySet<string> = new Set([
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

/** 解析命令行参数文本（支持单/双引号、双引号内转义与换行分隔）。 */
export function parseArgsText(raw = ""): string[] {
  const text = String(raw || "").trim();
  if (!text) return [];
  const args: string[] = [];
  let current = "";
  let quote = "";
  let inToken = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\" && quote === '"' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "\\")) {
        i += 1;
        current += text[i] ?? "";
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        args.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) args.push(current);
  return args;
}

export function formatArgsText(args: readonly string[] = []): string {
  if (!Array.isArray(args) || !args.length) return "";
  return args
    .map(item => {
      const str = String(item ?? "");
      return /\s|["']/.test(str) ? `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : str;
    })
    .join(" ");
}

export interface McpKeyValueRow {
  key: string;
  value: string;
}

export interface McpDraftInput {
  id: string;
  transport: McpTransport;
  command?: string;
  argsText?: string;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  envRows?: readonly McpKeyValueRow[];
  url?: string;
  headers?: Readonly<Record<string, string>>;
  headerRows?: readonly McpKeyValueRow[];
  scope?: ExtensionScope;
  description?: string;
  enabledInstances?: readonly string[];
}

export interface McpDraftValidation {
  valid: boolean;
  errors: {
    id: string;
    command: string;
    url: string;
    kv: string;
  };
}

export function validateMcpDraft(
  draft: McpDraftInput,
  options: { mode?: "create" | "edit" | "update"; existingIds?: ReadonlySet<string> } = {},
): McpDraftValidation {
  const { mode = "create", existingIds = new Set<string>() } = options;
  const errors = { id: "", command: "", url: "", kv: "" };
  const id = String(draft.id || "").trim();
  if (!id) {
    errors.id = "请输入 MCP 服务名称";
  } else if (id === "." || id === ".." || !MCP_ID_PATTERN.test(id)) {
    errors.id = "仅允许字母、数字及 - _ . @（1～128 字符）";
  } else if (mode === "create" && existingIds.has(id)) {
    errors.id = `已存在名为「${id}」的 MCP 服务`;
  }

  if (draft.transport === "stdio") {
    if (!String(draft.command || "").trim()) {
      errors.command = "请输入启动命令（例如 npx、uvx 或可执行文件路径）";
    }
    const envRows = Array.isArray(draft.envRows) ? draft.envRows : [];
    const seen = new Set<string>();
    for (const row of envRows) {
      const k = String(row?.key || "").trim();
      const v = String(row?.value ?? "");
      if (!k && !v) continue;
      if (!k) {
        errors.kv = "环境变量存在未填写键名的行";
        break;
      }
      if (!/^[a-zA-Z0-9_.-]{1,256}$/.test(k)) {
        errors.kv = `环境变量键名「${k}」格式无效`;
        break;
      }
      if (seen.has(k)) {
        errors.kv = `环境变量键名「${k}」重复`;
        break;
      }
      seen.add(k);
    }
  } else {
    const url = String(draft.url || "").trim();
    if (!url) {
      errors.url = "请输入 http:// 或 https:// 服务地址";
    } else if (!/^https?:\/\/\S+$/i.test(url)) {
      errors.url = "服务地址必须以 http:// 或 https:// 开头";
    }
    const headerRows = Array.isArray(draft.headerRows) ? draft.headerRows : [];
    const seen = new Set<string>();
    for (const row of headerRows) {
      const k = String(row?.key || "").trim();
      const v = String(row?.value ?? "");
      if (!k && !v) continue;
      if (!k) {
        errors.kv = "请求头存在未填写键名的行";
        break;
      }
      if (seen.has(k.toLowerCase())) {
        errors.kv = `请求头「${k}」重复`;
        break;
      }
      seen.add(k.toLowerCase());
    }
  }

  return {
    valid: !errors.id && !errors.command && !errors.url && !errors.kv,
    errors,
  };
}

export const validateMcpEntryDraft = validateMcpDraft;

export interface SkillDraftInput {
  id: string;
  name?: string;
  description?: string;
  body: string;
  enabledInstances?: readonly string[];
}

export interface SkillDraftValidation {
  valid: boolean;
  errors: {
    id: string;
    name: string;
    description: string;
    body: string;
  };
}

export function measureSkillUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** 校验 Skill 新建/编辑草稿（含 Windows 保留名、大小写不敏感去重与 60 KiB UTF-8 正文上限）。 */
export function validateSkillDraft(
  draft: SkillDraftInput,
  options: { mode?: "create" | "edit" | "update"; existingIds?: ReadonlySet<string> } = {},
): SkillDraftValidation {
  const { mode = "create", existingIds = new Set<string>() } = options;
  const errors = { id: "", name: "", description: "", body: "" };
  const id = String(draft?.id || "").trim();
  const lowered = id.toLowerCase();
  const stem = (id.split(".")[0] ?? "").toUpperCase();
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
  } else if (measureSkillUtf8Bytes(body) > SKILL_BODY_MAX_BYTES) {
    errors.body = "SKILL.md 正文超过 60 KiB 限制";
  }

  return {
    valid: !errors.id && !errors.name && !errors.description && !errors.body,
    errors,
  };
}
