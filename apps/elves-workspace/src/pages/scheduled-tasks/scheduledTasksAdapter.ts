/*
 * 定时任务页面数据与操作适配器契约（解耦 Harness 运行时与 React 视图层）：
 * 既可直接注入 Vanilla 宿主的 api() / 会话目录缓存 / 跳转桥，
 * 也提供默认同源 HTTP 适配器用于独立运行或测试替身注入。
 */

import {
  type ScheduledInstanceItem,
  type ScheduledModelItem,
  type ScheduledPreviewResult,
  type ScheduledTaskRecord,
  type ScheduledTaskSchedule,
  type ScheduledWorkspaceProject,
  extractBackendFromInstanceId,
} from "./scheduledTasksModel";

export interface ScheduledTaskSavePayload {
  taskId?: string;
  name: string;
  prompt: string;
  instanceId: string;
  model: string;
  reasoningEffort: string;
  projectId: string;
  schedule: ScheduledTaskSchedule;
  enabled: boolean;
}

export interface ScheduledModelCatalogResult {
  models: ReadonlyArray<ScheduledModelItem>;
  ultraReasoningEnabled: boolean;
}

export interface ScheduledPreviewRequest {
  schedule: ScheduledTaskSchedule;
  count?: number;
  taskId?: string;
  enabled?: boolean;
}

export interface ScheduledTasksAdapter {
  listTasks: () => Promise<ReadonlyArray<ScheduledTaskRecord>>;
  listInstances: (forceRefresh?: boolean) => Promise<ReadonlyArray<ScheduledInstanceItem>>;
  listModels: (instanceId: string) => Promise<ScheduledModelCatalogResult>;
  readCachedModels?: (instanceId: string) => Promise<{ models: ReadonlyArray<ScheduledModelItem> } | null>;
  listProjects?: () => Promise<ReadonlyArray<ScheduledWorkspaceProject>>;
  previewSchedule: (payload: ScheduledPreviewRequest) => Promise<ScheduledPreviewResult>;
  createTask: (task: ScheduledTaskSavePayload) => Promise<void>;
  updateTask: (taskId: string, task: ScheduledTaskSavePayload) => Promise<void>;
  runTask: (taskId: string) => Promise<void>;
  toggleTask: (taskId: string, enabled: boolean) => Promise<void>;
  deleteTask: (taskId: string) => Promise<void>;
  openThread?: (threadId: string) => void | Promise<void>;
  subscribeChanges?: (onChange: () => void) => () => void;
}

export type ScheduledApiRequestFn = (path: string, payload?: unknown, requestId?: string) => Promise<unknown>;

export interface DefaultScheduledTasksAdapterOptions {
  request?: ScheduledApiRequestFn;
  readInstances?: (forceRefresh?: boolean) => Promise<ReadonlyArray<ScheduledInstanceItem>>;
  readCachedModels?: (instanceId: string) => Promise<{ models: ReadonlyArray<ScheduledModelItem> } | null>;
  readProjects?: () => Promise<ReadonlyArray<ScheduledWorkspaceProject>>;
  openThread?: (threadId: string) => void | Promise<void>;
}

function createRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `scheduled-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

async function defaultFetchRequest(path: string, payload?: unknown, requestId?: string): Promise<unknown> {
  const isGet = payload === undefined;
  const headers: Record<string, string> = {};
  if (!isGet) {
    headers["content-type"] = "application/json";
  }
  if (requestId) {
    headers["x-request-id"] = requestId;
  }
  const response = await fetch(path, {
    method: isGet ? "GET" : "POST",
    credentials: "same-origin",
    headers,
    ...(isGet ? {} : { body: JSON.stringify(payload) }),
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!response.ok) {
    const message =
      data && typeof data === "object" && "message" in data && typeof (data as { message?: unknown }).message === "string"
        ? (data as { message: string }).message
        : `请求失败（HTTP ${response.status}）`;
    throw new Error(message);
  }
  return data;
}

interface ActionReceiptShape {
  state?: string;
  ok?: boolean;
  message?: string;
  result?: {
    ok?: boolean;
    message?: string;
  };
}

async function invokeScheduledAction(request: ScheduledApiRequestFn, path: string, payload: unknown): Promise<void> {
  const receipt = (await request(path, payload, createRequestId())) as ActionReceiptShape | null;
  if (receipt?.state && receipt.state !== "completed") {
    throw new Error(receipt.result?.message || "定时任务操作未完成，请重试");
  }
  const result = receipt?.state ? receipt.result : receipt;
  if (result?.ok !== true) {
    throw new Error(result?.message || "定时任务操作失败");
  }
}

function extractSharedInstanceMaps(sharedResponse: unknown): {
  sessionInstances: Record<string, boolean> | null;
  sessionTypes: Record<string, boolean> | null;
} {
  if (!sharedResponse || typeof sharedResponse !== "object") {
    return { sessionInstances: null, sessionTypes: null };
  }
  const root = sharedResponse as Record<string, unknown>;
  const snapshot = root.snapshot && typeof root.snapshot === "object" ? (root.snapshot as Record<string, unknown>) : root;
  const settings = snapshot.settings && typeof snapshot.settings === "object" ? (snapshot.settings as Record<string, unknown>) : null;
  if (!settings) {
    return { sessionInstances: null, sessionTypes: null };
  }
  const rawInstances = settings.sessionInstances;
  const sessionInstances = rawInstances && typeof rawInstances === "object" && !Array.isArray(rawInstances) ? (rawInstances as Record<string, boolean>) : null;
  const rawTypes = settings.sessionTypes;
  const sessionTypes = rawTypes && typeof rawTypes === "object" && !Array.isArray(rawTypes) ? (rawTypes as Record<string, boolean>) : null;
  return { sessionInstances, sessionTypes };
}

function normalizeInstanceRow(
  raw: unknown,
  sharedMaps: {
    sessionInstances: Record<string, boolean> | null;
    sessionTypes: Record<string, boolean> | null;
  },
): ScheduledInstanceItem | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  // 严格过滤未安装实例（对齐后端 /api/settings/environments 返回的 installed 字段）
  if (item.installed === false) return null;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return null;
  const backend = typeof item.backend === "string" && item.backend.trim() ? item.backend.trim() : extractBackendFromInstanceId(id);
  const label = (typeof item.label === "string" && item.label.trim()) || (typeof item.name === "string" && item.name.trim()) || id;
  const ready = item.ready === undefined ? item.connected !== false : Boolean(item.ready);

  let enabled: boolean;
  if (sharedMaps.sessionInstances !== null) {
    enabled = Object.prototype.hasOwnProperty.call(sharedMaps.sessionInstances, id) ? Boolean(sharedMaps.sessionInstances[id]) : false;
  } else if (typeof item.enabled === "boolean") {
    enabled = item.enabled;
  } else if (sharedMaps.sessionTypes && Object.prototype.hasOwnProperty.call(sharedMaps.sessionTypes, backend)) {
    enabled = Boolean(sharedMaps.sessionTypes[backend]);
  } else {
    enabled = item.legacyDefault === true || backend === "codex";
  }

  return { id, label, backend, ready, enabled };
}

function normalizeProjectRow(raw: unknown): ScheduledWorkspaceProject | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (item.synthetic === true) return null;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return null;
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
  const cwd = typeof item.cwd === "string" && item.cwd.trim() ? item.cwd.trim() : undefined;
  const roots = Array.isArray(item.roots) ? item.roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0) : undefined;
  return {
    id,
    ...(name ? { name } : {}),
    ...(cwd ? { cwd } : {}),
    ...(roots && roots.length > 0 ? { roots } : {}),
    synthetic: false,
  };
}

export function createDefaultScheduledTasksAdapter(options: DefaultScheduledTasksAdapterOptions = {}): ScheduledTasksAdapter {
  const request = options.request ?? defaultFetchRequest;

  return {
    listTasks: async () => {
      const response = (await request("/api/read/scheduledTasks", {})) as { tasks?: ReadonlyArray<ScheduledTaskRecord> } | null;
      return Array.isArray(response?.tasks) ? response.tasks : [];
    },

    listInstances: async forceRefresh => {
      if (options.readInstances) {
        return options.readInstances(forceRefresh);
      }
      // 对齐真实后端契约：并发读取 POST /api/settings/environments 与 GET /api/settings/shared
      const [envResponse, sharedResponse] = await Promise.all([
        request("/api/settings/environments", { force: Boolean(forceRefresh) }) as Promise<{
          instances?: ReadonlyArray<unknown>;
          data?: ReadonlyArray<unknown>;
        } | null>,
        request("/api/settings/shared", undefined).catch(() => null),
      ]);
      const sharedMaps = extractSharedInstanceMaps(sharedResponse);
      const rawList = Array.isArray(envResponse?.instances) ? envResponse.instances : Array.isArray(envResponse?.data) ? envResponse.data : [];
      return rawList.map(row => normalizeInstanceRow(row, sharedMaps)).filter((item): item is ScheduledInstanceItem => item !== null);
    },

    listModels: async instanceId => {
      const backend = extractBackendFromInstanceId(instanceId);
      const response = (await request("/api/read/models", {
        backend,
        instanceId,
        includeAvailable: true,
      })) as {
        data?: ReadonlyArray<ScheduledModelItem>;
        models?: ReadonlyArray<ScheduledModelItem>;
        ultraReasoningEnabled?: boolean;
      } | null;
      const models = Array.isArray(response?.data) ? response.data : Array.isArray(response?.models) ? response.models : [];
      return {
        models,
        ultraReasoningEnabled: response?.ultraReasoningEnabled !== false,
      };
    },

    ...(options.readCachedModels ? { readCachedModels: options.readCachedModels } : {}),

    listProjects: async () => {
      if (options.readProjects) {
        return options.readProjects();
      }
      const response = (await request("/api/read/sidebar", { cursor: null, lightweight: true })) as {
        projects?: ReadonlyArray<unknown>;
      } | null;
      const rawProjects = Array.isArray(response?.projects) ? response.projects : [];
      return rawProjects.map(normalizeProjectRow).filter((item): item is ScheduledWorkspaceProject => item !== null);
    },

    previewSchedule: async payload => {
      const response = (await request("/api/read/scheduledTaskPreview", {
        schedule: payload.schedule,
        count: payload.count ?? 3,
        ...(payload.taskId ? { taskId: payload.taskId, enabled: payload.enabled } : {}),
      })) as Partial<ScheduledPreviewResult> | null;
      return {
        valid: Boolean(response?.valid),
        message: typeof response?.message === "string" ? response.message : undefined,
        timezone: typeof response?.timezone === "string" && response.timezone ? response.timezone : payload.schedule.timezone,
        nextRunsMs: Array.isArray(response?.nextRunsMs) ? response.nextRunsMs.filter((n): n is number => typeof n === "number" && Number.isFinite(n)) : [],
      };
    },

    createTask: async task => {
      await invokeScheduledAction(request, "/api/action/createScheduledTask", { task });
    },

    updateTask: async (taskId, task) => {
      await invokeScheduledAction(request, "/api/action/updateScheduledTask", { taskId, task });
    },

    runTask: async taskId => {
      await invokeScheduledAction(request, "/api/action/runScheduledTask", { taskId });
    },

    toggleTask: async (taskId, enabled) => {
      await invokeScheduledAction(request, "/api/action/toggleScheduledTask", { taskId, enabled });
    },

    deleteTask: async taskId => {
      await invokeScheduledAction(request, "/api/action/deleteScheduledTask", { taskId });
    },

    ...(options.openThread ? { openThread: options.openThread } : {}),

    subscribeChanges: onChange => {
      if (typeof window === "undefined") return () => {};
      const listener = () => onChange();
      window.addEventListener("elves-scheduled-tasks-changed", listener);
      return () => {
        window.removeEventListener("elves-scheduled-tasks-changed", listener);
      };
    },
  };
}
