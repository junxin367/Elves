// 实例权限与自定义指令适配器（adapter/configAdapter.ts）：
// - 对接 POST /api/settings/permissions 与 POST /api/settings/instructions；
// - 提供 CRLF / LF 行尾检测与无损还原函数；
// - 内建按 scope + instanceId 隔离的跨切页内存指令草稿 Map（严禁落盘）与 60s 内存只读热缓存。

import type { ExtensionBackend } from "../model/extensionMatrixModel";
import type { SettingsHttpClient } from "./httpClient";

const CACHE_TTL_MS = 60_000;

export type InstructionLineEnding = "\r\n" | "\n";

/** 识别文件原始内容行尾风格（包含 CRLF 即判定为 "\r\n"，其余为 "\n"）。 */
export function detectInstructionLineEnding(raw: string): InstructionLineEnding {
  return String(raw || "").includes("\r\n") ? "\r\n" : "\n";
}

/** 将编辑器/文件文本规范为 LF 以便跨平台比较草稿脏状态。 */
export function normalizeInstructionText(value: string): string {
  return String(value ?? "").replace(/\r\n?/g, "\n");
}

/** 按读取时识别的原文件行尾格式还原待保存文本。 */
export function restoreInstructionLineEnding(value: string, lineEnding: InstructionLineEnding): string {
  const normalized = normalizeInstructionText(value);
  return lineEnding === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

/* ---------- 跨切页内存指令草稿存储（按 scope + instanceId 隔离） ---------- */

export interface InstructionDraftRecord {
  readonly content: string;
  readonly revision: string;
  readonly updatedAt: number;
}

const instructionDraftStore = new Map<string, InstructionDraftRecord>();

export function buildInstructionDraftKey(scope: string, instanceId: string, instanceFingerprint = ""): string {
  return JSON.stringify([String(scope || ""), String(instanceId || ""), String(instanceFingerprint || "")]);
}

export function getInstructionDraft(scope: string, instanceId: string, instanceFingerprint = ""): InstructionDraftRecord | null {
  return instructionDraftStore.get(buildInstructionDraftKey(scope, instanceId, instanceFingerprint)) ?? null;
}

export function hasInstructionDraft(scope: string, instanceId: string, instanceFingerprint = ""): boolean {
  return instructionDraftStore.has(buildInstructionDraftKey(scope, instanceId, instanceFingerprint));
}

export function setInstructionDraft(scope: string, instanceId: string, content: string, revision: string, instanceFingerprint = ""): void {
  const key = buildInstructionDraftKey(scope, instanceId, instanceFingerprint);
  instructionDraftStore.set(key, {
    content: normalizeInstructionText(content),
    revision: String(revision || ""),
    updatedAt: Date.now(),
  });
}

export function deleteInstructionDraft(scope: string, instanceId: string, instanceFingerprint = ""): void {
  instructionDraftStore.delete(buildInstructionDraftKey(scope, instanceId, instanceFingerprint));
}

export function clearInstructionDraftsForScope(scope: string): void {
  const prefix = JSON.stringify([String(scope || ""), ""]).slice(0, -3);
  for (const key of [...instructionDraftStore.keys()]) {
    if (key.startsWith(prefix)) {
      instructionDraftStore.delete(key);
    }
  }
}

export function clearAllInstructionDrafts(): void {
  instructionDraftStore.clear();
}

/* ---------- 权限与自定义指令 HTTP 载荷类型 ---------- */

export interface InstancePermissionsSettingsValues {
  approvalPolicy?: string;
  sandboxMode?: string;
  customApproval?: boolean;
  permissionMode?: string;
  permissionProfile?: boolean;
  [key: string]: unknown;
}

export interface InstancePermissionsResult {
  instanceId: string;
  backend: ExtensionBackend;
  path: string;
  revision: string;
  readOnly: boolean;
  supportedModes?: string[];
  permissionProfile?: boolean;
  settings: InstancePermissionsSettingsValues;
  raw: Record<string, unknown>;
}

export interface SavePermissionsInput {
  instanceId: string;
  expectedRevision: string;
  settings: Record<string, string>;
}

export interface InstanceInstructionsResult {
  instanceId: string;
  path: string;
  revision: string;
  exists: boolean;
  rawContent: string;
  content: string;
  lineEnding: InstructionLineEnding;
  raw: Record<string, unknown>;
}

export interface SaveInstructionsInput {
  instanceId: string;
  content: string;
  lineEnding: InstructionLineEnding;
  expectedRevision: string;
}

export interface ConfigReadOptions {
  force?: boolean;
  background?: boolean;
  signal?: AbortSignal;
}

export interface SettingsConfigAdapter {
  readPermissions: (instanceId: string, options?: ConfigReadOptions) => Promise<InstancePermissionsResult>;
  savePermissions: (input: SavePermissionsInput, signal?: AbortSignal) => Promise<InstancePermissionsResult>;
  readInstructions: (instanceId: string, options?: ConfigReadOptions) => Promise<InstanceInstructionsResult>;
  saveInstructions: (input: SaveInstructionsInput, signal?: AbortSignal) => Promise<InstanceInstructionsResult>;
  peekPermissions: (instanceId: string) => { value: InstancePermissionsResult; fresh: boolean; blocked: boolean } | null;
  peekInstructions: (instanceId: string) => { value: InstanceInstructionsResult; fresh: boolean; blocked: boolean } | null;
  invalidateInstance: (instanceId?: string) => void;
  clearCache: () => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function normalizeBackend(value: unknown): ExtensionBackend {
  return value === "claude" || value === "antigravity" ? value : "codex";
}

function parsePermissionsResponse(raw: unknown, instanceId: string): InstancePermissionsResult {
  const root = asRecord(raw);
  const settings = asRecord(root.settings);
  if (root.instanceId !== instanceId || typeof root.revision !== "string" || typeof root.path !== "string" || !root.settings || Array.isArray(root.settings)) {
    throw new Error("实例权限读取结果不匹配，请重新读取。");
  }
  return {
    instanceId,
    backend: normalizeBackend(root.backend),
    path: root.path,
    revision: root.revision,
    readOnly: Boolean(root.readOnly),
    supportedModes: Array.isArray(root.supportedModes) ? root.supportedModes.filter((m): m is string => typeof m === "string") : undefined,
    permissionProfile: Boolean(root.permissionProfile || settings.permissionProfile),
    settings: settings as InstancePermissionsSettingsValues,
    raw: root,
  };
}

function parseInstructionsResponse(raw: unknown, instanceId: string): InstanceInstructionsResult {
  const root = asRecord(raw);
  if (typeof root.content !== "string" || typeof root.revision !== "string" || typeof root.path !== "string") {
    throw new Error("指令文件返回格式无效。");
  }
  if (root.instanceId != null && root.instanceId !== instanceId) {
    throw new Error("指令文件归属实例不匹配，请重新读取。");
  }
  const lineEnding = detectInstructionLineEnding(root.content);
  return {
    instanceId,
    path: root.path,
    revision: root.revision,
    exists: Boolean(root.exists),
    rawContent: root.content,
    content: normalizeInstructionText(root.content),
    lineEnding,
    raw: root,
  };
}

interface ConfigCacheEntry<T> {
  value: T;
  loadedAt: number;
  blocked: boolean;
}

export function createSettingsConfigAdapter(client: SettingsHttpClient, options: { getScopeKey?: () => string } = {}): SettingsConfigAdapter {
  const getScopeKey = options.getScopeKey ?? (() => "default");
  let activeScope = "";
  const permCache = new Map<string, ConfigCacheEntry<InstancePermissionsResult>>();
  const permInflight = new Map<string, Promise<InstancePermissionsResult>>();
  const instCache = new Map<string, ConfigCacheEntry<InstanceInstructionsResult>>();
  const instInflight = new Map<string, Promise<InstanceInstructionsResult>>();

  const ensureScope = () => {
    const scope = getScopeKey();
    if (scope !== activeScope) {
      activeScope = scope;
      permCache.clear();
      permInflight.clear();
      instCache.clear();
      instInflight.clear();
    }
    return scope;
  };

  return {
    readPermissions: async (instanceId, reqOpts = {}) => {
      const scope = ensureScope();
      const force = Boolean(reqOpts.force);
      if (!force) {
        const cached = permCache.get(instanceId);
        if (cached && !cached.blocked && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
          return cached.value;
        }
        const inflight = permInflight.get(instanceId);
        if (inflight) return inflight;
      }
      const task = client
        .post("/api/settings/permissions", { instanceId }, { signal: reqOpts.signal, resourcePriority: reqOpts.background ? "background" : "foreground" })
        .then(raw => {
          const parsed = parsePermissionsResponse(raw, instanceId);
          if (getScopeKey() === scope) {
            permCache.set(instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
          }
          return parsed;
        })
        .catch(error => {
          const existing = permCache.get(instanceId);
          if (existing) existing.blocked = true;
          throw error;
        })
        .finally(() => {
          if (permInflight.get(instanceId) === task) permInflight.delete(instanceId);
        });
      permInflight.set(instanceId, task);
      return task;
    },

    savePermissions: async (input, signal) => {
      const scope = ensureScope();
      const existing = permCache.get(input.instanceId);
      if (existing) existing.blocked = true;
      const raw = await client.post(
        "/api/settings/permissions",
        {
          operation: "save",
          instanceId: input.instanceId,
          expectedRevision: input.expectedRevision,
          settings: input.settings,
        },
        { signal },
      );
      const parsed = parsePermissionsResponse(raw, input.instanceId);
      for (const [key, value] of Object.entries(input.settings)) {
        const actual = typeof parsed.settings[key] === "string" ? parsed.settings[key] : "";
        const aliasMatch = key === "permissionMode" && (actual === "manual" || actual === "default") && (value === "manual" || value === "default");
        if (actual !== value && !aliasMatch) {
          throw new Error("权限保存回执与提交不一致，请重新读取核对。");
        }
      }
      if (getScopeKey() === scope) {
        permCache.set(input.instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
      }
      return parsed;
    },

    readInstructions: async (instanceId, reqOpts = {}) => {
      const scope = ensureScope();
      const force = Boolean(reqOpts.force);
      if (!force) {
        const cached = instCache.get(instanceId);
        if (cached && !cached.blocked && Date.now() - cached.loadedAt < CACHE_TTL_MS) {
          return cached.value;
        }
        const inflight = instInflight.get(instanceId);
        if (inflight) return inflight;
      }
      const task = client
        .post("/api/settings/instructions", { instanceId }, { signal: reqOpts.signal, resourcePriority: reqOpts.background ? "background" : "foreground" })
        .then(raw => {
          const parsed = parseInstructionsResponse(raw, instanceId);
          if (getScopeKey() === scope) {
            instCache.set(instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
          }
          return parsed;
        })
        .catch(error => {
          const existing = instCache.get(instanceId);
          if (existing) existing.blocked = true;
          throw error;
        })
        .finally(() => {
          if (instInflight.get(instanceId) === task) instInflight.delete(instanceId);
        });
      instInflight.set(instanceId, task);
      return task;
    },

    saveInstructions: async (input, signal) => {
      const scope = ensureScope();
      const existing = instCache.get(input.instanceId);
      if (existing) existing.blocked = true;
      const normalizedTarget = normalizeInstructionText(input.content);
      const raw = await client.post(
        "/api/settings/instructions",
        {
          instanceId: input.instanceId,
          content: restoreInstructionLineEnding(normalizedTarget, input.lineEnding),
          expectedRevision: input.expectedRevision,
        },
        { signal },
      );
      const parsed = parseInstructionsResponse(raw, input.instanceId);
      if (parsed.content !== normalizedTarget) {
        throw new Error("保存结果无法确认，请重新读取。");
      }
      if (getScopeKey() === scope) {
        instCache.set(input.instanceId, { value: parsed, loadedAt: Date.now(), blocked: false });
      }
      return parsed;
    },

    peekPermissions: instanceId => {
      ensureScope();
      const entry = permCache.get(instanceId);
      if (!entry) return null;
      return { value: entry.value, blocked: entry.blocked, fresh: !entry.blocked && Date.now() - entry.loadedAt < CACHE_TTL_MS };
    },

    peekInstructions: instanceId => {
      ensureScope();
      const entry = instCache.get(instanceId);
      if (!entry) return null;
      return { value: entry.value, blocked: entry.blocked, fresh: !entry.blocked && Date.now() - entry.loadedAt < CACHE_TTL_MS };
    },

    invalidateInstance: instanceId => {
      ensureScope();
      if (!instanceId) {
        for (const entry of permCache.values()) entry.blocked = true;
        for (const entry of instCache.values()) entry.blocked = true;
        return;
      }
      const p = permCache.get(instanceId);
      if (p) p.blocked = true;
      const i = instCache.get(instanceId);
      if (i) i.blocked = true;
    },

    clearCache: () => {
      permCache.clear();
      permInflight.clear();
      instCache.clear();
      instInflight.clear();
    },
  };
}
