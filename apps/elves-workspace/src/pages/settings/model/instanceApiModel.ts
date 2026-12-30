// 单实例 API 设置（Codex / Claude）模型、序列化与表单校验。
// 零 DOM、零 React 依赖，对齐 assets/harness/features/settings/instance-api-settings.js。

export const DEFAULT_INSTANCE_API_CONTEXT_WINDOW = 1_000_000;
export const MAX_INSTANCE_API_CONTEXT_WINDOW = 10_000_000;

export type ClaudeAuthMode = "auth_token" | "api_key";
export type ClaudeMappingRole = "sonnet" | "opus" | "fable" | "haiku" | "custom";

export const CLAUDE_FIXED_ROLES: ReadonlyArray<{ readonly role: Exclude<ClaudeMappingRole, "custom">; readonly label: string }> = Object.freeze([
  Object.freeze({ role: "sonnet" as const, label: "Sonnet" }),
  Object.freeze({ role: "opus" as const, label: "Opus" }),
  Object.freeze({ role: "fable" as const, label: "Fable" }),
  Object.freeze({ role: "haiku" as const, label: "Haiku" }),
]);

export interface CodexApiModelRow {
  request: string;
  alias: string;
  context: string;
}

export interface ClaudeApiMappingRow {
  role: ClaudeMappingRole;
  alias: string;
  request: string;
  supports1m: boolean;
}

export interface InstanceApiModelChoice {
  model: string;
  context?: number;
}

export interface InstanceApiModelsFetchInput {
  instanceId: string;
  url: string;
  key: string;
  authMode?: ClaudeAuthMode;
}

export interface InstanceApiModelsFetchResult {
  endpoint: string;
  models: InstanceApiModelChoice[];
}

export type InstanceApiModelsFetchStatus = "idle" | "loading" | "ready" | "error";

export interface InstanceApiDraft {
  name: string;
  url: string;
  key: string;
  authMode: ClaudeAuthMode;
  models: CodexApiModelRow[];
  mappings: ClaudeApiMappingRow[];
}

export interface InstanceApiReadResult {
  revision: string;
  preferenceRevision: string;
  name: string;
  url: string;
  key: string;
  authMode: ClaudeAuthMode;
  models: CodexApiModelRow[];
  mappings: ClaudeApiMappingRow[];
  modelChoices: InstanceApiModelChoice[];
}

export interface InstanceApiValidatedCodexPayload {
  name: string;
  url: string;
  key: string;
  models: Array<{ request: string; alias: string; context: number }>;
}

export interface InstanceApiValidatedClaudePayload {
  name: string;
  url: string;
  key: string;
  authMode: ClaudeAuthMode;
  mappings: Array<{ role: ClaudeMappingRole; alias: string; request: string; supports1m: boolean }>;
}

export interface InstanceApiValidationErrors {
  name: string;
  url: string;
  key: string;
  model: string;
  modelRowIndex: number;
  modelField: "request" | "alias" | "context" | "";
}

export interface InstanceApiValidationResult {
  valid: boolean;
  errors: InstanceApiValidationErrors;
  payload: InstanceApiValidatedCodexPayload | InstanceApiValidatedClaudePayload | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function strip1mSuffix(raw: unknown): { base: string; had1m: boolean } {
  const trimmed = String(raw ?? "").trim();
  if (trimmed.length >= 4 && trimmed.slice(-4).toLowerCase() === "[1m]") {
    return { base: trimmed.slice(0, -4).trim(), had1m: true };
  }
  return { base: trimmed, had1m: false };
}

export function normalizeCodexModelRow(row: Partial<CodexApiModelRow> | null | undefined): CodexApiModelRow {
  return {
    request: String(row?.request ?? "").trim(),
    alias: String(row?.alias ?? "").trim(),
    context: String(row?.context ?? "").trim(),
  };
}

export function normalizeCodexModelRows(rows: unknown): CodexApiModelRow[] {
  return (Array.isArray(rows) ? rows : []).map(row => normalizeCodexModelRow(isPlainRecord(row) ? (row as Partial<CodexApiModelRow>) : undefined));
}

export function normalizeClaudeMappings(rows: unknown): ClaudeApiMappingRow[] {
  const list = Array.isArray(rows) ? rows : [];
  const fixedMap = new Map<string, ClaudeApiMappingRow>();
  const customRows: ClaudeApiMappingRow[] = [];
  for (const item of list) {
    const rec = isPlainRecord(item) ? item : {};
    const role = String(rec.role ?? "")
      .trim()
      .toLowerCase();
    const { base, had1m } = strip1mSuffix(rec.request);
    const normalized: ClaudeApiMappingRow = {
      role: (CLAUDE_FIXED_ROLES.some(r => r.role === role) ? role : "custom") as ClaudeMappingRole,
      alias: String(rec.alias ?? "").trim(),
      request: base,
      supports1m: rec.supports1m === true || had1m,
    };
    if (CLAUDE_FIXED_ROLES.some(r => r.role === role) && !fixedMap.has(role)) {
      fixedMap.set(role, normalized);
    } else if (role === "custom" && base) {
      customRows.push({ ...normalized, role: "custom" });
    }
  }
  return [
    ...CLAUDE_FIXED_ROLES.map(
      ({ role }) =>
        fixedMap.get(role) ?? {
          role,
          alias: "",
          request: "",
          supports1m: false,
        },
    ),
    ...customRows,
  ];
}

export function getClaudeRoleLabel(role: ClaudeMappingRole | string): string {
  return CLAUDE_FIXED_ROLES.find(item => item.role === role)?.label ?? "自定义";
}

/** 严格对齐 instance-api-settings.js serializeClaudeMappingRow：剥离 [1m] 后缀并写入 supports1m。 */
export function serializeClaudeMappingRow(row: Pick<ClaudeApiMappingRow, "role" | "alias" | "request" | "supports1m">): ClaudeApiMappingRow {
  const { base, had1m } = strip1mSuffix(row.request);
  return {
    role: row.role,
    alias: String(row.alias ?? "").trim(),
    request: base,
    supports1m: row.supports1m === true || had1m,
  };
}

export function serializeInstanceApiDraft(draft: InstanceApiDraft, backend: "codex" | "claude"): string {
  if (backend === "claude") {
    return JSON.stringify({
      name: draft.name.trim(),
      url: draft.url.trim(),
      key: draft.key.trim(),
      authMode: draft.authMode === "api_key" ? "api_key" : "auth_token",
      mappings: draft.mappings.map(serializeClaudeMappingRow),
    });
  }
  return JSON.stringify({
    name: draft.name.trim(),
    url: draft.url.trim(),
    key: draft.key.trim(),
    models: draft.models.map(normalizeCodexModelRow),
  });
}

export function isValidInstanceApiUrl(rawUrl: string): boolean {
  const url = String(rawUrl ?? "").trim();
  if (!url || /[\u0000-\u001f\u007f]/u.test(url)) return false;
  try {
    const parsed = new URL(url.replace(/#+$/u, ""));
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isValidInstanceApiKey(rawKey: string): boolean {
  const key = String(rawKey ?? "").trim();
  return Boolean(key) && !/[\u0000-\u001f\u007f]/u.test(key);
}

/** 校验当前填写的 API 请求地址与 API Key 是否满足从上游拉取模型列表的前置条件。 */
export function canFetchInstanceApiModels(rawUrl: string, rawKey: string): boolean {
  return isValidInstanceApiUrl(rawUrl) && isValidInstanceApiKey(rawKey);
}

function validateCommonApiFields(draft: InstanceApiDraft, errors: InstanceApiValidationErrors): { name: string; url: string; key: string } {
  const name = draft.name.trim();
  if (Array.from(name).length > 100 || /[\u0000-\u001f\u007f]/u.test(name)) {
    errors.name = "名称最多 100 个字符且不能包含控制字符。";
  }

  const url = draft.url.trim();
  if (!isValidInstanceApiUrl(url)) {
    errors.url = "请输入有效的 http 或 https API 请求地址。";
  }

  const key = draft.key.trim();
  if (!isValidInstanceApiKey(key)) {
    errors.key = "请输入有效的 API Key。";
  }

  return { name, url, key };
}

function validateClaudeMappingsDraft(mappings: readonly ClaudeApiMappingRow[], errors: InstanceApiValidationErrors): void {
  let hasAny = false;
  const customSeen = new Set<string>();
  for (let idx = 0; idx < mappings.length; idx += 1) {
    const row = mappings[idx];
    if (!row) continue;
    const { base } = strip1mSuffix(row.request);
    const rawReq = String(row.request ?? "");
    const alias = String(row.alias ?? "").trim();
    if (Array.from(base).length > 200 || /[\u0000-\u001f\u007f]/u.test(rawReq)) {
      errors.model = `第 ${idx + 1} 行实际请求模型过长或包含非法字符。`;
      errors.modelRowIndex = idx;
      errors.modelField = "request";
      return;
    }
    if (Array.from(alias).length > 120 || /[\u0000-\u001f\u007f]/u.test(alias)) {
      errors.model = `第 ${idx + 1} 行菜单显示名过长或包含非法字符。`;
      errors.modelRowIndex = idx;
      errors.modelField = "alias";
      return;
    }
    if (base) hasAny = true;
    if (row.role === "custom") {
      if (!base) {
        errors.model = `请填写第 ${idx + 1} 行（自定义）的实际请求模型，或删除该行。`;
        errors.modelRowIndex = idx;
        errors.modelField = "request";
        return;
      }
      const lowered = base.toLowerCase();
      if (customSeen.has(lowered)) {
        errors.model = `自定义模型“${base}”重复，请保留唯一项。`;
        errors.modelRowIndex = idx;
        errors.modelField = "request";
        return;
      }
      customSeen.add(lowered);
    }
  }
  if (!hasAny) {
    errors.model = "请至少为一个模型角色填写实际请求模型。";
    errors.modelRowIndex = 0;
    errors.modelField = "request";
  }
}

function validateCodexModelsDraft(models: readonly CodexApiModelRow[], errors: InstanceApiValidationErrors): void {
  if (!models.length) {
    errors.model = "请至少保留 1 个模型后再保存。";
    return;
  }
  const seen = new Set<string>();
  for (let idx = 0; idx < models.length; idx += 1) {
    const item = models[idx];
    if (!item) continue;
    const req = item.request.trim();
    if (!req || Array.from(req).length > 200 || /[\u0000-\u001f\u007f]/u.test(req)) {
      errors.model = `第 ${idx + 1} 行请填写有效的实际请求模型。`;
      errors.modelRowIndex = idx;
      errors.modelField = "request";
      return;
    }
    const lowered = req.toLowerCase();
    if (seen.has(lowered)) {
      errors.model = `实际请求模型“${req}”重复，请保留唯一项。`;
      errors.modelRowIndex = idx;
      errors.modelField = "request";
      return;
    }
    seen.add(lowered);
    const ctx = Number(String(item.context ?? "").trim());
    if (!Number.isSafeInteger(ctx) || ctx < 1 || ctx > MAX_INSTANCE_API_CONTEXT_WINDOW) {
      errors.model = `第 ${idx + 1} 行上下文窗口需为 1～${MAX_INSTANCE_API_CONTEXT_WINDOW} 的正整数。`;
      errors.modelRowIndex = idx;
      errors.modelField = "context";
      return;
    }
  }
}

/** 校验 Codex / Claude 单实例 API 表单（对齐 instance-api-settings.js validateForm）。 */
export function validateInstanceApiDraft(draft: InstanceApiDraft, backend: "codex" | "claude"): InstanceApiValidationResult {
  const errors: InstanceApiValidationErrors = {
    name: "",
    url: "",
    key: "",
    model: "",
    modelRowIndex: -1,
    modelField: "",
  };
  const { name, url, key } = validateCommonApiFields(draft, errors);

  if (backend === "claude") {
    validateClaudeMappingsDraft(draft.mappings, errors);
    const valid = !errors.name && !errors.url && !errors.key && !errors.model;
    return {
      valid,
      errors,
      payload: valid
        ? {
            name,
            url,
            key,
            authMode: draft.authMode === "api_key" ? "api_key" : "auth_token",
            mappings: draft.mappings.map(serializeClaudeMappingRow),
          }
        : null,
    };
  }

  validateCodexModelsDraft(draft.models, errors);
  const valid = !errors.name && !errors.url && !errors.key && !errors.model;
  return {
    valid,
    errors,
    payload: valid
      ? {
          name,
          url,
          key,
          models: draft.models.map(item => ({
            request: item.request.trim(),
            alias: item.alias.trim(),
            context: Number(String(item.context ?? "").trim()),
          })),
        }
      : null,
  };
}
