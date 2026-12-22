// 工具调用展示模型（1:1 对齐基线 v0.1.3：features/messages/item-presentation.js + tool-info.js + activity-state.js）：
// - 用户要求（2026-12-18 15:38）：会话内容工具调用展示（标题、图标、内置工具语义、分组摘要、展开结果与命令输出）全部对回基线，
//   仅保留新版代码高亮与 diff 块效果。
// - 零 DOM、零 React 依赖，供 workspaceViewProjectors / activityStreamModel / ActivityGroup / MessageItemViews 共用单一真源。

import { formatDuration } from "../../../../../assets/harness/format.js";
import { isSessionStoreSyncingError, sessionStoreSyncingMessage } from "../../protocol/core/store";

// 按 6072e9be6 恢复（LP-0620）：旧位置 assets/harness/features/messages/items.js:222-232
export const ITEM_FALLBACK_TITLES: Readonly<Record<string, string>> = {
  reasoning: "思考",
  commandExecution: "执行命令",
  fileChange: "修改文件",
  mcpToolCall: "调用工具",
  dynamicToolCall: "调用工具",
  webSearch: "搜索网页",
  imageGeneration: "生成图片",
  collabAgentToolCall: "协作任务",
  error: "执行出错",
};

export function fallbackItemTitle(type: string | undefined): string {
  if (!type) return "调用工具";
  return ITEM_FALLBACK_TITLES[type] ?? type;
}

export type ToolPresentationIcon =
  | "thinking"
  | "terminal"
  | "file"
  | "globe"
  | "sparkles"
  | "settings"
  | "image"
  | "eye"
  | "search"
  | "folderClosed"
  | "edit"
  | "queue"
  | "chat"
  | "target"
  | "recent"
  | "stop";

export interface GenericToolPresentation {
  readonly icon: ToolPresentationIcon;
  readonly description: string;
  readonly explore?: boolean;
}

export type ToolResultPart =
  { readonly type: "text"; readonly text: string } | { readonly type: "image"; readonly source: string; readonly placeholderText?: string };

export function formatViewInNativeClientClause(backend?: string | null): string {
  if (backend === "claude") return "请在 Claude 查看";
  if (backend === "antigravity") return "请在 Antigravity 查看";
  return "请在 Codex 桌面查看";
}

export interface ToolPresentationInput {
  readonly kind?: string;
  readonly type?: string;
  readonly title?: string;
  readonly server?: string;
  readonly tool?: string;
  readonly source?: string;
  readonly pluginId?: string;
  readonly arguments?: Record<string, unknown>;
  readonly argumentsText?: string;
  readonly toolSurface?: Record<string, unknown>;
  readonly backgroundKind?: string;
  readonly backgroundStatus?: string;
}

const MAX_RESULT_JSON_UNWRAP_DEPTH = 4;
const ALLOWED_NESTED_RESULT_KEYS = new Set(["content", "structuredContent", "_meta", "isError"]);

function clipText(value: unknown, maxChars = 80): string {
  return Array.from(
    String(value ?? "")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, maxChars)
    .join("");
}

function fileBasename(value: unknown): string {
  return clipText(
    String(value || "")
      .split(/[\\/]/u)
      .filter(Boolean)
      .at(-1) || "",
  );
}

function joinParts(...parts: readonly string[]): string {
  return parts.filter(Boolean).join(" · ");
}

function formatHost(value: unknown): string {
  try {
    return new URL(String(value)).host;
  } catch {
    return clipText(value);
  }
}

function formatTaskRef(value: unknown): string {
  if ((typeof value === "string" && value.trim()) || (typeof value === "number" && Number.isSafeInteger(value))) {
    return `#${clipText(value)}`;
  }
  return "";
}

function resolveArgumentsObject(item: ToolPresentationInput): Record<string, unknown> {
  if (item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)) {
    return item.arguments;
  }
  if (typeof item.argumentsText === "string" && item.argumentsText.trimStart().startsWith("{")) {
    try {
      const parsed = JSON.parse(item.argumentsText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* 忽略非 JSON 入参字符串 */
    }
  }
  return {};
}

function isDynamicToolItem(item: ToolPresentationInput): boolean {
  return item.kind === "dynamicToolCall" || item.type === "dynamicToolCall";
}

/** 对齐基线 item-presentation.js:246-251::readableToolName & items.js:226-230（LP-0620 按 6072e9be6 恢复）。 */
export function readableToolName(item: ToolPresentationInput): string {
  const words = (value: unknown) =>
    String(value || "")
      .replace(/^mcp__/u, "")
      .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
      .replace(/[._/-]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim();
  const joined = [words(item.server), words(item.tool)].filter(Boolean).join(" · ");
  if (joined) return joined;
  const raw = (item.title || "").trim();
  if (raw) {
    if (raw.includes(" · ")) {
      return raw
        .split(/\s*·\s*/u)
        .map(words)
        .filter(Boolean)
        .join(" · ");
    }
    if (raw.includes(" / ") && !/^[a-zA-Z]:[\\/]|^\/|^\.\.?\//u.test(raw)) {
      return raw
        .split(/\s+\/\s+/u)
        .map(words)
        .filter(Boolean)
        .join(" · ");
    }
    return words(raw) || raw;
  }
  if (item.type === "collabAgentToolCall" || item.kind === "collabAgentToolCall") {
    return ITEM_FALLBACK_TITLES.collabAgentToolCall ?? "协作任务";
  }
  // 用户要求不显示“动态工具”，通用工具缺省名称统一回退“调用工具”（LP-0620 按 6072e9be6 恢复）。
  return ITEM_FALLBACK_TITLES.dynamicToolCall ?? "调用工具";
}

// 用户要求 Claude 实例按原生工具语义展示：内置工具显示动作和关键参数，不显示“动态工具”或英文工具名。（LP-0619 按 6072e9be6 恢复）
/** 对齐基线 item-presentation.js:255-304::claudeToolPresentation（完整覆盖 25 类 Claude 内置工具）。 */
export function claudeToolPresentation(item: ToolPresentationInput): GenericToolPresentation {
  const input = resolveArgumentsObject(item);
  const tool = String(item.tool || "");
  switch (tool) {
    case "Read":
      return { icon: "eye", description: joinParts("读取文件", fileBasename(input.file_path)), explore: true };
    case "NotebookRead":
      return { icon: "eye", description: joinParts("读取笔记本", fileBasename(input.notebook_path)), explore: true };
    case "Grep":
      return {
        icon: "search",
        description: joinParts("搜索", input.pattern ? `“${clipText(input.pattern)}”` : "", fileBasename(input.path)),
        explore: true,
      };
    case "Glob":
      return { icon: "search", description: joinParts("查找文件", clipText(input.pattern), fileBasename(input.path)), explore: true };
    case "LS":
      return { icon: "folderClosed", description: joinParts("列出目录", fileBasename(input.path)), explore: true };
    case "WebFetch":
      return { icon: "globe", description: joinParts("读取网页", input.url ? formatHost(input.url) : "") };
    case "Edit":
    case "MultiEdit":
      return { icon: "edit", description: joinParts("修改文件", fileBasename(input.file_path)) };
    case "Write":
      return { icon: "edit", description: joinParts("写入文件", fileBasename(input.file_path)) };
    case "NotebookEdit":
      return { icon: "edit", description: joinParts("修改笔记本", fileBasename(input.notebook_path)) };
    case "Skill":
      return { icon: "sparkles", description: joinParts("使用技能", clipText(input.skill)) };
    case "ToolSearch":
      return { icon: "search", description: joinParts("加载工具", clipText(input.query).replace(/^select:/u, "")) };
    case "TaskCreate":
      return { icon: "queue", description: joinParts("创建任务", clipText(input.subject)) };
    case "TaskUpdate":
      return { icon: "queue", description: joinParts("更新任务", formatTaskRef(input.taskId)) };
    case "TodoWrite":
      return { icon: "queue", description: "更新任务清单" };
    case "TaskList":
      return { icon: "queue", description: "查看任务清单" };
    case "TaskGet":
      return { icon: "queue", description: joinParts("查看任务", formatTaskRef(input.taskId)) };
    case "TaskOutput":
    case "BashOutput":
      return { icon: "terminal", description: joinParts("查看后台任务输出", clipText(input.task_id || input.bash_id)) };
    case "TaskStop":
    case "KillShell":
    case "KillBash":
      return { icon: "stop", description: joinParts("停止后台任务", clipText(input.task_id || input.shell_id)) };
    case "Monitor":
      return { icon: "eye", description: joinParts("监控", clipText(input.description || input.command)) };
    case "AskUserQuestion": {
      const questions = Array.isArray(input.questions) ? input.questions : [];
      const firstQuestion = questions[0] && typeof questions[0] === "object" ? (questions[0] as { question?: unknown }).question : "";
      return { icon: "chat", description: joinParts("提问", clipText(firstQuestion)) };
    }
    case "ExitPlanMode":
      return { icon: "target", description: "提交计划" };
    case "EnterPlanMode":
      return { icon: "target", description: "进入计划模式" };
    case "ScheduleWakeup": {
      const delay = typeof input.delaySeconds === "number" ? formatDuration(input.delaySeconds) : null;
      return { icon: "recent", description: joinParts("定时唤醒", delay ? `${delay} 后` : "") };
    }
    case "CronCreate":
      return { icon: "recent", description: joinParts("创建定时任务", clipText(input.cron || input.schedule)) };
    case "CronDelete":
      return { icon: "recent", description: joinParts("删除定时任务", clipText(input.id)) };
    case "CronList":
      return { icon: "recent", description: "查看定时任务" };
    case "SendMessage":
      return { icon: "chat", description: joinParts("发送消息", clipText(input.to)) };
    case "EnterWorktree":
      return { icon: "folderClosed", description: "进入工作树" };
    case "ExitWorktree":
      return { icon: "folderClosed", description: "离开工作树" };
    default:
      return { icon: "settings", description: readableToolName(item) };
  }
}

/** 对齐基线 item-presentation.js:305-352::antigravityToolPresentation（完整覆盖 Antigravity 内置工具）。 */
export function antigravityToolPresentation(item: ToolPresentationInput): GenericToolPresentation {
  const input = resolveArgumentsObject(item);
  const tool = String(item.tool || "");
  switch (tool) {
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
      return { icon: "eye", description: joinParts("读取文件", fileBasename(input.Path || input.AbsolutePath || input.File || input.path)), explore: true };
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return { icon: "edit", description: joinParts("修改文件", fileBasename(input.Path || input.TargetFile || input.path)) };
    case "write_file":
    case "write_to_file":
      return { icon: "edit", description: joinParts("写入文件", fileBasename(input.Path || input.TargetFile || input.path)) };
    case "grep_search":
      return {
        icon: "search",
        description: joinParts("搜索", input.Query ? `“${clipText(input.Query)}”` : "", fileBasename(input.SearchPath)),
        explore: true,
      };
    case "find_by_name":
      return { icon: "search", description: joinParts("查找文件", clipText(input.Pattern), fileBasename(input.SearchDirectory)), explore: true };
    case "list_dir":
      return { icon: "folderClosed", description: joinParts("列出目录", fileBasename(input.DirectoryPath || input.path)), explore: true };
    case "read_url_content":
      return { icon: "globe", description: joinParts("读取网页", input.Url ? formatHost(input.Url) : "") };
    case "invoke_subagent":
      return { icon: "settings", description: joinParts("调用子代理", clipText(input.Role || input.TypeName)) };
    case "send_message":
      return { icon: "chat", description: joinParts("发送子代理消息", clipText(input.Recipient)) };
    case "manage_subagents":
      return { icon: "settings", description: "管理子代理" };
    case "manage_task":
      return { icon: "terminal", description: joinParts("管理后台任务", clipText(input.Action)) };
    case "ask_question": {
      const questions = Array.isArray(input.questions) ? input.questions : [];
      const firstQuestion = questions[0] && typeof questions[0] === "object" ? (questions[0] as { question?: unknown }).question : "";
      return { icon: "chat", description: joinParts("提问", clipText(firstQuestion)) };
    }
    case "update_steps":
    case "update_focus":
      return { icon: "queue", description: clipText(input.focus) || "更新任务状态" };
    case "schedule": {
      const statusText =
        item.backgroundKind === "timer"
          ? ({ completed: "定时器已触发", stopped: "定时器已停止", unknown: "已登记后台定时器" }[item.backgroundStatus || ""] ?? "设置计划唤醒")
          : "设置计划唤醒";
      return { icon: "recent", description: statusText };
    }
    default: {
      const title = typeof input.title === "string" ? clipText(input.title) : "";
      const explore = /^(?:read|view|list|find|grep|search)\b/iu.test(tool);
      return { icon: explore ? "eye" : "settings", description: title || readableToolName(item), explore };
    }
  }
}

/** 对齐基线 item-presentation.js:353-367::genericToolPresentation。 */
export function genericToolPresentation(item: ToolPresentationInput): GenericToolPresentation {
  if (item.type === "collabAgentToolCall" || item.kind === "collabAgentToolCall") {
    return { icon: "settings", description: ITEM_FALLBACK_TITLES.collabAgentToolCall ?? "协作任务" };
  }
  if (item.source === "claude" && isDynamicToolItem(item)) return claudeToolPresentation(item);
  if (item.source === "antigravity" && isDynamicToolItem(item)) return antigravityToolPresentation(item);
  const input = resolveArgumentsObject(item);
  const isBrowser =
    item.toolSurface?.kind === "browserUse" ||
    item.pluginId === "unified-computer-use@openai-bundled" ||
    /(?:^|[\s_-])(?:browser|chrome|cua)(?:$|[\s_-])/iu.test(`${item.server || ""} ${item.tool || ""}`);
  const title = typeof input.title === "string" ? clipText(input.title) : "";
  return { icon: isBrowser ? "globe" : "settings", description: title || readableToolName(item) };
}

/** 对齐基线 activity-state.js:165-167：Claude 与 Antigravity 的内置 dynamicToolCall 不计入外部集成名称。 */
export function isBuiltinToolStep(item: ToolPresentationInput): boolean {
  return (item.source === "claude" || item.source === "antigravity") && isDynamicToolItem(item);
}

/** 对齐基线 activity-state.js:173-182：外部集成工具按浏览器 surface/pluginId 或 server/tool 命名。 */
export function resolveIntegrationToolName(item: ToolPresentationInput): string {
  const surface = item.toolSurface;
  if (surface?.kind === "browserUse") {
    if (surface.backend === "chrome" || surface.browserFamily === "chrome") return "Chrome";
    if (surface.backend === "edge" || surface.browserFamily === "edge") return "Edge";
    return "浏览器";
  }
  if (item.pluginId === "unified-computer-use@openai-bundled") return "Chrome";
  if (/(?:^|[\s_-])(?:browser|chrome|cua)(?:$|[\s_-])/iu.test(`${item.server || ""} ${item.tool || ""}`)) return "浏览器";
  return (item.server || item.tool || "工具").trim() || "工具";
}

/** 对齐基线 items.js:229：通用工具除 status==="failed" 外，success===false / error / result.isError 均视为失败。 */
export function isGenericToolFailed(raw: Record<string, unknown>): boolean {
  if (raw.status === "failed") return true;
  if (raw.success === false) return true;
  if (raw.error) return true;
  const result = raw.result;
  return Boolean(result && typeof result === "object" && (result as Record<string, unknown>).isError === true);
}

/** 对齐基线 items.js:279-282：后台命令状态标题映射。 */
export function formatBackgroundCommandLabel(backgroundStatus: string | undefined): string {
  if (!backgroundStatus) return "";
  return (
    {
      running: "已转入后台",
      completed: "后台已完成",
      failed: "后台失败",
      killed: "后台已停止",
      stopped: "后台已停止",
      canceled: "后台已停止",
      cancelled: "后台已停止",
      unknown: "后台结果未知",
    }[backgroundStatus] ?? ""
  );
}

/** 对齐基线 tool-info.js:8-12::commandText：优先提取 commandActions 中去壳后的真实命令。 */
export function extractCommandText(raw: Record<string, unknown>): string {
  const actions = Array.isArray(raw.commandActions) ? raw.commandActions : [];
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    const entry = actions[i];
    if (!entry || typeof entry !== "object") continue;
    const cmd = (entry as { command?: unknown }).command;
    if (
      typeof cmd === "string" &&
      cmd.trim() &&
      !/^(?:["']?(?:[a-z]:[\\/].*[\\/])?(?:bash|cmd|fish|powershell|pwsh|sh|zsh)(?:\.exe)?["']?\s)/iu.test(cmd.trim())
    ) {
      return cmd;
    }
  }
  return typeof raw.command === "string" ? raw.command : "";
}

/** 对齐基线 tool-info.js:27-47,145-155：从 commandExecution 识别原生/命令式 Skill 读取。 */
export function detectSkillReadInfo(raw: Record<string, unknown>): { readonly name: string; readonly path: string } | null {
  if (raw.type !== "commandExecution") return null;
  const extractFromPath = (value: unknown, displayName = ""): { readonly name: string; readonly path: string } | null => {
    if (typeof value !== "string" || !value.trim()) return null;
    const trimmed = value.trim();
    const match = trimmed.replace(/\\/gu, "/").match(/(?:^|\/)skills\/(?:[^/]+\/)*([^/]+)\/SKILL\.md$/iu);
    if (!match) return null;
    const name = String(displayName || match[1] || "")
      .trim()
      .replace(/\s+(?:skill|技能)$/iu, "");
    return name ? { name, path: trimmed } : null;
  };
  const meta = raw._meta && typeof raw._meta === "object" ? (raw._meta as Record<string, unknown>) : undefined;
  const result = raw.result && typeof raw.result === "object" ? (raw.result as Record<string, unknown>) : undefined;
  const resultMeta = result?._meta && typeof result._meta === "object" ? (result._meta as Record<string, unknown>) : undefined;
  const surfaces = [raw.toolSurface, meta?.["codex/toolSurface"], resultMeta?.["codex/toolSurface"]];
  const actions = Array.isArray(raw.commandActions) ? raw.commandActions : [];
  let nativeInfo: { readonly name: string; readonly path: string } | null = null;
  for (const candidate of [...surfaces, ...actions]) {
    if (!candidate || typeof candidate !== "object") continue;
    const c = candidate as Record<string, unknown>;
    const marker = [c.kind, c.type, c.action, c.title].filter(v => typeof v === "string").join(" ");
    if (!/skill/iu.test(marker) || !/(?:read|load|view|open)/iu.test(marker)) continue;
    const displayName = String(c.displayName || c.skillDisplayName || c.skillName || c.name || "").trim();
    const byPath = extractFromPath(c.skillPath || c.path || c.literalPath, displayName);
    if (byPath) {
      nativeInfo = byPath;
      break;
    }
    const clean = displayName.replace(/\s+(?:skill|技能)$/iu, "").trim();
    if (clean) {
      nativeInfo = { name: clean, path: "" };
      break;
    }
  }
  const cmd = extractCommandText(raw).trim();
  if (cmd) {
    const literalMatch = cmd.match(/Get-Content\b[^|;\r\n]*?-LiteralPath\s+(['"])([^'"]+?skills[\\/][^'"]+?[\\/]SKILL\.md)\1/iu);
    if (literalMatch?.[2] && !/(?:&&|\|\||[&<>`()]|\$\()/u.test(cmd.replace(/^if\s*\([^()]*\)\s*\{([^{}]+)\}$/iu, "$1"))) {
      const detected = extractFromPath(literalMatch[2]);
      if (detected) return { ...detected, name: nativeInfo?.name || detected.name };
    }
    return null;
  }
  return nativeInfo;
}

/** 对齐基线 tool-info.js:183-224::toolResultParts：递归解包 MCP / 动态工具 / Claude&AGY 网页搜索的全部结果段。 */
export function extractToolResultParts(raw: Record<string, unknown>, backend?: string | null): readonly ToolResultPart[] {
  const parts: ToolResultPart[] = [];
  const nativeClientClause = formatViewInNativeClientClause(backend);
  const imageUnavailableText = `工具返回的图片暂不可用，${nativeClientClause}。`;
  const unsupportedPartText = `此类型工具结果${nativeClientClause}。`;
  const append = (content: unknown, depth = 0) => {
    if (!Array.isArray(content)) return;
    for (const entry of content) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const type = typeof rec.type === "string" ? rec.type : "";
      if ((type === "text" || type === "inputText") && typeof rec.text === "string") {
        let nested: Record<string, unknown> | null = null;
        if (depth < MAX_RESULT_JSON_UNWRAP_DEPTH && rec.text.trimStart().startsWith("{")) {
          try {
            const parsed = JSON.parse(rec.text) as unknown;
            if (
              parsed &&
              typeof parsed === "object" &&
              !Array.isArray(parsed) &&
              Array.isArray((parsed as Record<string, unknown>).content) &&
              Object.keys(parsed).every(k => ALLOWED_NESTED_RESULT_KEYS.has(k)) &&
              ((parsed as Record<string, unknown>).content as unknown[]).every(
                part => part && typeof part === "object" && typeof (part as Record<string, unknown>).type === "string",
              )
            ) {
              nested = parsed as Record<string, unknown>;
            }
          } catch {
            /* 非嵌套 MCP JSON，按普通纯文本保留 */
          }
        }
        if (nested) {
          const nestedContent = nested.content as unknown[];
          append(nestedContent, depth + 1);
          if (nestedContent.length === 0 && nested.structuredContent != null) {
            parts.push({ type: "text", text: JSON.stringify(nested.structuredContent, null, 2) });
          }
        } else if (rec.text) {
          parts.push({ type: "text", text: rec.text });
        }
      } else if (type === "image" || type === "inputImage") {
        const source =
          type === "inputImage"
            ? typeof rec.imageUrl === "string"
              ? rec.imageUrl
              : ""
            : typeof rec.data === "string" && typeof rec.mimeType === "string"
              ? `data:${rec.mimeType};base64,${rec.data}`
              : "";
        parts.push(source ? { type: "image", source } : { type: "image", source, placeholderText: imageUnavailableText });
      } else if (
        (type === "resource" || type === "embedded_resource") &&
        rec.resource &&
        typeof rec.resource === "object" &&
        typeof (rec.resource as Record<string, unknown>).text === "string"
      ) {
        parts.push({ type: "text", text: String((rec.resource as Record<string, unknown>).text) });
      } else if (type === "resource_link") {
        const text = [rec.title || rec.name || "资源", rec.uri, rec.description].filter(v => typeof v === "string" && v).join("\n");
        parts.push({ type: "text", text });
      } else {
        parts.push({ type: "text", text: unsupportedPartText });
      }
    }
  };

  const itemType = typeof raw.type === "string" ? raw.type : "";
  const result = raw.result && typeof raw.result === "object" ? (raw.result as Record<string, unknown>) : undefined;
  append(itemType === "dynamicToolCall" || itemType === "webSearch" ? raw.contentItems : result?.content);
  if (parts.length === 0 && result?.structuredContent != null) {
    parts.push({ type: "text", text: JSON.stringify(result.structuredContent, null, 2) });
  }
  const errorObj = raw.error && typeof raw.error === "object" ? (raw.error as Record<string, unknown>) : undefined;
  const errorMsg = typeof errorObj?.message === "string" ? errorObj.message : typeof raw.error === "string" ? raw.error : "";
  if (errorMsg && !parts.some(part => part.type === "text" && part.text === errorMsg)) {
    parts.unshift({ type: "text", text: errorMsg });
  }
  return parts;
}

/* ---------- 延迟输出补水状态与错误裁决（LP-0635 按 6072e9be6 恢复） ---------- */

export interface ToolHydrateFailureResult {
  readonly syncing: boolean;
  readonly buttonLabel: string;
  readonly errorText: string;
}

export interface ToolHydrateState {
  readonly hydrating: boolean;
  readonly defaultLabel: string;
  readonly buttonLabel: string;
  readonly errorText: string;
}

export type ToolHydrateAction = { readonly type: "start" } | { readonly type: "succeed" } | { readonly type: "fail"; readonly error: unknown };

/** 按 6072e9be6 恢复（LP-0635）：旧位置 assets/harness/features/messages/tool-output.js:173-178。 */
export function resolveToolHydrateFailure(error: unknown, defaultLabel = "加载完整输出"): ToolHydrateFailureResult {
  const syncing = isSessionStoreSyncingError(error);
  const buttonLabel = syncing ? "重试加载完整输出" : defaultLabel || "加载完整输出";
  const rawReason = error instanceof Error && error.message ? error.message.trim() : typeof error === "string" && error.trim() ? error.trim() : "";
  // 当服务端返回空 error（HTTP 500 { ok: false, error: "" }）时，传输层合成的裸 "HTTP 500" 按空原因处理以输出带句号兜底文案。（LP-0635）
  const reason = /^HTTP\s+\d{3}$/iu.test(rawReason) ? "" : rawReason;
  const errorText = syncing ? sessionStoreSyncingMessage(error) : reason ? `加载完整输出失败：${reason}` : "加载完整输出失败，请重试。";
  return { syncing, buttonLabel, errorText };
}

export function createInitialToolHydrateState(defaultLabel = "加载完整输出"): ToolHydrateState {
  const label = defaultLabel || "加载完整输出";
  return { hydrating: false, defaultLabel: label, buttonLabel: label, errorText: "" };
}

export function reduceToolHydrateState(state: ToolHydrateState, action: ToolHydrateAction): ToolHydrateState {
  if (action.type === "start") {
    return { hydrating: true, defaultLabel: state.defaultLabel, buttonLabel: "正在加载完整输出...", errorText: "" };
  }
  if (action.type === "succeed") {
    return { hydrating: false, defaultLabel: state.defaultLabel, buttonLabel: state.defaultLabel, errorText: "" };
  }
  const failure = resolveToolHydrateFailure(action.error, state.defaultLabel);
  return { hydrating: false, defaultLabel: state.defaultLabel, buttonLabel: failure.buttonLabel, errorText: failure.errorText };
}

/* ---------- 工具输出 20,000 字分页、流式滚底与服务端截断提示（LP-0637 按 6072e9be6 恢复） ---------- */

export const TOOL_OUTPUT_PAGE_CHARS = 20_000;
export const TOOL_OUTPUT_AT_BOTTOM_THRESHOLD_PX = 24;
export const TOOL_OUTPUT_REENGAGE_THRESHOLD_PX = 8;

/** 按 6072e9be6 恢复（LP-0637）：旧位置 assets/harness/features/messages/tool-output.js:394,432,483；仅在切换条目/命令时重置分页，流式追加保留已展开字符数。 */
export function resolveNextShownChars(prevShown: number, prevResetKey: string, nextResetKey: string): number {
  if (prevResetKey !== nextResetKey) return TOOL_OUTPUT_PAGE_CHARS;
  return Number.isFinite(prevShown) && prevShown >= TOOL_OUTPUT_PAGE_CHARS ? prevShown : TOOL_OUTPUT_PAGE_CHARS;
}

export interface OutputScrollFollowInput {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly wasFollowing: boolean;
  readonly streaming: boolean;
}

/** 按 6072e9be6 恢复（LP-0637）：旧位置 assets/harness/features/messages/tool-output.js:80-96。 */
export function resolveOutputScrollFollow(input: OutputScrollFollowInput): {
  readonly shouldScrollToBottom: boolean;
  readonly nextFollowing: boolean;
} {
  const distanceFromBottom = Math.max(0, input.scrollHeight - input.clientHeight - input.scrollTop);
  const atBottom = distanceFromBottom <= (input.wasFollowing ? TOOL_OUTPUT_AT_BOTTOM_THRESHOLD_PX : TOOL_OUTPUT_REENGAGE_THRESHOLD_PX);
  const nextFollowing = input.wasFollowing ? atBottom || input.streaming : atBottom;
  const shouldScrollToBottom = input.wasFollowing ? input.streaming || atBottom : atBottom;
  return { shouldScrollToBottom, nextFollowing };
}

export function slicePaginatedText(text: string, shownChars: number): { readonly visibleText: string; readonly hasMore: boolean } {
  const limit = Math.max(TOOL_OUTPUT_PAGE_CHARS, shownChars);
  return {
    visibleText: text.slice(0, limit),
    hasMore: text.length > limit,
  };
}

/** 按 6072e9be6 恢复（LP-0637）：旧位置 assets/harness/features/messages/tool-output.js:522。 */
export function resolveBackendTruncatedNote(backendTruncated: boolean | undefined, summaryText?: string): string {
  if (backendTruncated !== true) return "";
  const trimmed = typeof summaryText === "string" ? summaryText.trim() : "";
  return trimmed || "输出已在服务端截取";
}
