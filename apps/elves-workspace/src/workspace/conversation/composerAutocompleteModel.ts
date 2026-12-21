// `/` 斜杠命令/Skill 与 `@` 工作区文件补全、Esc 防复弹抑制、定时发送预设、提示词优化与额度窗口模型。
// 零 DOM、零 React 依赖，可由 Node 单测直接导入。

import { SLASH_COMMAND_ALIASES, canonicalSkillPathKey, scoreSlashCandidate } from "../../protocol/composer/composer-rules";
import { queueCapability } from "../../protocol/session/capabilities";
import type { ConversationBackend } from "./conversationCoreModel";

/* ---------- 1. `/` 与 `@` 触发查询及 Esc 抑制（对齐 composer-rules.js & session-menu-controller.js） ---------- */

const SLASH_QUERY_BODY_SOURCE = "\\/(?:([\\p{L}\\p{N}\\p{M}.:_\\\\+-]+(?: [\\p{L}\\p{N}\\p{M}.:_\\\\+-]+)* ?))?$";
const SLASH_QUERY_PATTERN_BOUNDARY = new RegExp(`(?:^|\\s)${SLASH_QUERY_BODY_SOURCE}`, "u");
const SLASH_QUERY_PATTERN_MID = new RegExp(`\\s${SLASH_QUERY_BODY_SOURCE}`, "u");
const SLASH_QUERY_MAX_LENGTH = 80;
const SLASH_QUERY_MAX_WORDS = 8;

const AT_QUERY_MAX_LENGTH = 160;
const AT_TRIGGER_DELIMITERS = new Set([..."([{\uFF08\u3010，。、；：！？“‘「『《,;:!?"]);
const AT_UNQUOTED_STOP_RE = /[\s\u00A0@"'`<>，。、；：！？（）【】《》「」『』“”‘’,;!?]/;

export interface ActiveTriggerQuery {
  readonly trigger: "/" | "@";
  readonly query: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly quoted?: boolean;
  readonly hasTrailingSpace?: boolean;
}

export interface EscapedMenuSuppressionEntry {
  readonly reason: "escaped";
  readonly start: number;
  readonly queryRaw: string;
  readonly rawLen: number;
  readonly tailLen: number;
  readonly scope: string;
}

export interface MenuSuppressionState {
  readonly scope: string;
  readonly escaped: EscapedMenuSuppressionEntry | null;
}

export interface SlashAutocompleteItem {
  readonly id: string;
  readonly kind: "skill" | "command";
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly path?: string;
  readonly backend?: ConversationBackend | "";
  readonly aliases?: readonly string[];
  readonly disabled?: boolean;
  readonly disabledReason?: string;
}

export interface WorkspaceFileCandidate {
  readonly path: string;
  readonly isDir?: boolean;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly modified?: boolean;
  /** Git 变更单字母状态码（M / A / ? / U / R / D），缺省且 modified=true 时回退显示 M */
  readonly changeStatus?: string;
}

function normalizeSlashSpaces(text: string): string {
  return text.replace(/\u00A0/g, " ");
}

/** 读取光标处的 `/` 补全查询（支持行首及已有文字/空白之后原位触发 `/`）。 */
export function readSlashQuery(text: string, selectionStart: number, selectionEnd = selectionStart, minStart = 0): ActiveTriggerQuery | null {
  if (selectionStart !== selectionEnd) return null;
  const cursor = Math.min(text.length, Math.max(0, Number.isFinite(selectionStart) ? Math.floor(selectionStart) : 0));
  const boundary = Math.min(cursor, Math.max(0, Number.isFinite(minStart) ? Math.floor(minStart) : 0));
  const scanStart = Math.max(boundary, cursor - SLASH_QUERY_MAX_LENGTH - 2);
  const slice = normalizeSlashSpaces(text.slice(scanStart, cursor));
  const pattern = scanStart === boundary ? SLASH_QUERY_PATTERN_BOUNDARY : SLASH_QUERY_PATTERN_MID;
  const match = pattern.exec(slice);
  if (!match) return null;
  const raw = match[1] ?? "";
  if (raw.length > SLASH_QUERY_MAX_LENGTH) return null;
  const trimmed = raw.trim();
  const words = trimmed ? trimmed.split(" ") : [];
  if (words.length > SLASH_QUERY_MAX_WORDS) return null;
  return {
    trigger: "/",
    query: trimmed.toLowerCase(),
    raw,
    hasTrailingSpace: raw.length > 0 && raw.endsWith(" "),
    start: cursor - raw.length - 1,
    end: cursor,
  };
}

function isAtBoundaryAt(text: string, index: number, boundary: number): boolean {
  if (index === boundary || index === 0) return true;
  if (index < 0 || index > text.length) return false;
  const prev = text[index - 1] ?? "";
  return /\s/.test(prev) || AT_TRIGGER_DELIMITERS.has(prev);
}

/** 读取光标处的 `@` 工作区文件/目录补全查询（支持普通 `@query` 与含空格 `@"query` 并严防邮箱误触）。 */
export function readAtQuery(text: string, selectionStart: number, selectionEnd = selectionStart, minStart = 0): ActiveTriggerQuery | null {
  if (selectionStart !== selectionEnd) return null;
  const cursor = Math.min(text.length, Math.max(0, Math.floor(selectionStart)));
  const boundary = Math.min(cursor, Math.max(0, Math.floor(minStart)));
  const scanStart = Math.max(boundary, cursor - AT_QUERY_MAX_LENGTH - 3);
  const lineStart = Math.max(scanStart, text.lastIndexOf("\n", cursor - 1) + 1);

  for (let i = cursor - 1; i >= lineStart; i -= 1) {
    if (text[i] === "@" && i + 1 < cursor && text[i + 1] === '"') {
      if (!isAtBoundaryAt(text, i, boundary)) break;
      const inner = text.slice(i + 2, cursor);
      if (inner.length > AT_QUERY_MAX_LENGTH) break;
      let hasUnescapedQuote = false;
      let unescaped = "";
      for (let k = 0; k < inner.length; k += 1) {
        if (inner[k] === "\\" && k + 1 < inner.length && (inner[k + 1] === '"' || inner[k + 1] === "\\")) {
          unescaped += inner[k + 1];
          k += 1;
          continue;
        }
        if (inner[k] === '"') {
          hasUnescapedQuote = true;
          break;
        }
        unescaped += inner[k];
      }
      if (!hasUnescapedQuote) {
        return { trigger: "@", query: unescaped, raw: text.slice(i + 1, cursor), quoted: true, start: i, end: cursor };
      }
      break;
    }
  }

  let pos = cursor - 1;
  while (pos >= lineStart) {
    const ch = text[pos] ?? "";
    if (ch === "@") {
      if (!isAtBoundaryAt(text, pos, boundary)) return null;
      const raw = text.slice(pos + 1, cursor);
      if (raw.length > AT_QUERY_MAX_LENGTH) return null;
      return { trigger: "@", query: raw, raw, quoted: false, start: pos, end: cursor };
    }
    if (AT_UNQUOTED_STOP_RE.test(ch)) return null;
    pos -= 1;
  }
  return null;
}

/** 构造 Esc 关闭补全菜单后的防复弹抑制记录（精确对齐 session-menu-controller.js::buildEscapedMenuSuppressionEntry）。 */
export function buildEscapedMenuSuppressionEntry(
  activeQuery: Pick<ActiveTriggerQuery, "start" | "raw" | "query"> | null | undefined,
  promptText: string,
  scope = "",
): EscapedMenuSuppressionEntry | null {
  if (!activeQuery) return null;
  const queryRaw = String(activeQuery.raw ?? activeQuery.query ?? "");
  const rawLen = 1 + queryRaw.length;
  const textLen = String(promptText ?? "").length;
  return {
    reason: "escaped",
    start: activeQuery.start,
    queryRaw,
    rawLen,
    tailLen: Math.max(0, textLen - (activeQuery.start + rawLen)),
    scope,
  };
}

/** 评估 Esc 防复弹抑制状态：原文仍在且光标处于同一触发起点时保持抑制；退格破坏原前缀或作用域变更时解除。 */
export function evaluateEscapedMenuSuppression(
  entry: EscapedMenuSuppressionEntry | null | undefined,
  trigger: "/" | "@",
  query: ActiveTriggerQuery | null,
  promptText: string,
  scope = "",
): { readonly nextEntry: EscapedMenuSuppressionEntry | null; readonly blocked: boolean } {
  if (!entry) return { nextEntry: null, blocked: false };
  if (entry.scope !== scope) return { nextEntry: null, blocked: false };

  const normalizedText = trigger === "/" ? normalizeSlashSpaces(promptText) : promptText;
  const expectedLower = `${trigger}${(trigger === "/" ? normalizeSlashSpaces(entry.queryRaw) : entry.queryRaw).toLowerCase()}`;
  const rawPrefixLen = Number.isInteger(entry.rawLen) && entry.rawLen >= 1 ? entry.rawLen : expectedLower.length;

  const matchesAt = (pos: number): boolean => {
    if (pos < 0 || pos + rawPrefixLen > normalizedText.length) return false;
    return normalizedText.slice(pos, pos + rawPrefixLen).toLowerCase() === expectedLower;
  };

  let activeStart = -1;
  if (matchesAt(entry.start)) {
    activeStart = entry.start;
  } else if (Number.isInteger(entry.tailLen) && entry.tailLen >= 0) {
    const candidate = normalizedText.length - entry.tailLen - rawPrefixLen;
    if (matchesAt(candidate)) activeStart = candidate;
  }

  if (activeStart < 0) return { nextEntry: null, blocked: false };
  const nextTailLen = Math.max(0, normalizedText.length - (activeStart + rawPrefixLen));
  const nextEntry: EscapedMenuSuppressionEntry =
    activeStart === entry.start && nextTailLen === entry.tailLen ? entry : { ...entry, start: activeStart, tailLen: nextTailLen };

  if (!query || query.start !== activeStart) {
    return { nextEntry, blocked: false };
  }
  return { nextEntry, blocked: true };
}

export interface SelectedSkillIdentityLike {
  readonly name?: string;
  readonly path?: string;
  readonly backend?: string;
  readonly command?: string;
}

function slashSkillIdentityKey(item: SelectedSkillIdentityLike): string {
  const pathKey = item.path ? String(canonicalSkillPathKey(item.path) || item.path).toLowerCase() : "";
  if (pathKey) return `path:${pathKey}`;
  const backend = String(item.backend ?? "")
    .trim()
    .toLowerCase();
  const cmd = String(item.command ?? item.name ?? "")
    .trim()
    .toLowerCase();
  return cmd ? `cmd:${backend}:${cmd}` : "";
}

/**
 * 按 6072e9be6 恢复（LP-0534）：旧位置 assets/harness/features/composer/session-menu-controller.js:198-207。
 * 判定排队编辑态是否阻断 `/` Skill 菜单：仅在 completeInput 且当前会话支持 queuedDraftEditing 时放开。
 */
export function isQueuedSkillBlocked(params: {
  readonly editingQueued?: boolean | { readonly completeInput?: boolean } | null;
  readonly completeInput?: boolean;
  readonly threadId?: string | null;
  readonly thread?: unknown;
  readonly queuedDraftEditingSupported?: boolean;
}): boolean {
  // 用户要求取回后复用 Skill 输入；会话操作命令仍由各自可用条件控制，不能随菜单一起放开。（LP-0534 按 6072e9be6 恢复）
  if (!params.editingQueued) return false;
  const completeInput = typeof params.editingQueued === "object" ? params.editingQueued.completeInput === true : params.completeInput === true;
  if (!completeInput) return true;
  const supported =
    params.queuedDraftEditingSupported !== undefined
      ? params.queuedDraftEditingSupported
      : Boolean(queueCapability("queuedDraftEditing", params.threadId ?? undefined, params.thread ?? null));
  return !supported;
}

export interface BuildBuiltinSlashCommandItemsInput {
  readonly creating?: boolean;
  readonly isSidePane?: boolean;
  readonly readOnly?: boolean;
  readonly disabled?: boolean;
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly compactUsageText?: string;
  readonly hasCompactHandler?: boolean;
  readonly goalSupported?: boolean;
  readonly goalMode?: boolean;
  readonly goalDisabledReason?: string;
  readonly scheduledAtMs?: number | null;
  readonly hasGoalHandler?: boolean;
  readonly promptOptimizationSupported?: boolean;
  readonly promptOptimizationStatus?: string;
  readonly hasPromptOptimizeHandler?: boolean;
}

/**
 * 按 6072e9be6 恢复（LP-0247 / LP-0534）：旧位置 assets/harness/features/composer/session-menu-controller.js:900-945。
 * 构造 `/` 菜单底部内置命令组（压缩 / 目标 / 提示词优化），提示词优化独立于 Claude 原生压缩或目标能力，服务未开启时以禁用态展示。
 */
export function buildBuiltinSlashCommandItems(params: BuildBuiltinSlashCommandItemsInput): SlashAutocompleteItem[] {
  const {
    creating = false,
    readOnly = false,
    disabled = false,
    canCompact = false,
    compactionDisabled = false,
    compactUsageText = "",
    hasCompactHandler = false,
    goalSupported = false,
    goalMode = false,
    goalDisabledReason = "",
    scheduledAtMs = null,
    hasGoalHandler = false,
    promptOptimizationSupported = false,
    promptOptimizationStatus = "idle",
    hasPromptOptimizeHandler = false,
  } = params;
  const commands: SlashAutocompleteItem[] = [];
  if (canCompact) {
    commands.push({
      id: "compact",
      kind: "command",
      name: "压缩",
      displayName: "压缩",
      description: creating ? "开始会话后可用" : compactUsageText || "压缩当前上下文",
      aliases: SLASH_COMMAND_ALIASES.compact,
      disabled: Boolean(readOnly || disabled || creating || compactionDisabled || !hasCompactHandler),
    });
  }
  // 用户要求临时侧边直接移除“目标”按钮，/ 菜单需同步隐藏；三端新建页均稳定展示禁用态“压缩”（除非实例明确不支持），Antigravity 目标入口按 ACP 动态能力探测开放。（LP-0085 按 6072e9be6 恢复）
  if (goalSupported) {
    commands.push({
      id: "goal",
      kind: "command",
      name: "目标",
      displayName: "目标",
      description: goalDisabledReason || (goalMode ? "点击取消目标模式" : "设置要持续追求的目标"),
      aliases: SLASH_COMMAND_ALIASES.goal,
      disabled: Boolean(readOnly || disabled || scheduledAtMs || goalDisabledReason || !hasGoalHandler),
    });
  }
  // 用户要求在 / 菜单提供提示词优化；独立优化服务不依赖 Claude 原生压缩或目标能力，服务未开启时以禁用态展示。（LP-0534 按 6072e9be6 恢复）
  commands.push({
    id: "promptOptimize",
    kind: "command",
    name: "提示词优化",
    displayName: "提示词优化",
    description: "使用已配置的模型改写当前输入",
    aliases: SLASH_COMMAND_ALIASES.promptOptimize,
    disabled: Boolean(readOnly || disabled || !promptOptimizationSupported || promptOptimizationStatus === "running" || !hasPromptOptimizeHandler),
  });
  return commands;
}

/** 按 6072e9be6 恢复（LP-0534）：旧位置 assets/harness/features/composer/session-menu-controller.js:948-960；钳制并跳过禁用项。 */
export function clampEnabledAutocompleteIndex(
  entries: readonly { readonly slashItem?: Pick<SlashAutocompleteItem, "disabled"> }[],
  currentIndex: number,
): number {
  if (entries.length === 0) return 0;
  if (currentIndex >= 0 && currentIndex < entries.length && entries[currentIndex]?.slashItem?.disabled !== true) {
    return currentIndex;
  }
  const firstEnabled = entries.findIndex(entry => entry.slashItem?.disabled !== true);
  return firstEnabled < 0 ? 0 : firstEnabled;
}

export function resolveNextEnabledAutocompleteIndex(
  entries: readonly { readonly slashItem?: Pick<SlashAutocompleteItem, "disabled"> }[],
  currentIndex: number,
  delta: 1 | -1,
): number {
  if (entries.length === 0) return 0;
  const enabledIndexes: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]?.slashItem?.disabled !== true) enabledIndexes.push(i);
  }
  if (enabledIndexes.length === 0) return clampEnabledAutocompleteIndex(entries, currentIndex);
  const pos = enabledIndexes.indexOf(currentIndex);
  if (pos < 0) return delta > 0 ? (enabledIndexes[0] ?? 0) : (enabledIndexes[enabledIndexes.length - 1] ?? 0);
  return enabledIndexes[(pos + delta + enabledIndexes.length) % enabledIndexes.length] ?? 0;
}

// 按 6072e9be6 恢复（LP-0247）：从斜杠菜单同步触发「提示词优化」时，先把移除 `/query` 后的剩余正文写入一次性同步槽位，
// 避免在 React 重渲染前由旧闭包读到残留 `/optimize` 的草稿正文。
let pendingSlashPromptOptimizationText: string | null = null;

export function setPendingSlashPromptOptimizationText(nextText: string | null): void {
  pendingSlashPromptOptimizationText = nextText;
}

export function consumePendingSlashPromptOptimizationText(): string | null {
  const value = pendingSlashPromptOptimizationText;
  pendingSlashPromptOptimizationText = null;
  return value;
}

export type FileMentionMenuPhase = "idle" | "no-project" | "loading" | "error" | "ready";

/**
 * 按 6072e9be6 恢复（LP-0530）：旧位置 assets/harness/features/composer/session-menu-controller.js:1436-1443。
 * 生成 @ 文件/目录候选项无障碍标签（目录补尾斜杠 `/`；含 Git 变更时追加 `（变更 <status>）`）。
 */
export function resolveFileMentionOptionAccessibleLabel(
  file: Pick<WorkspaceFileCandidate, "path" | "isDir" | "modified" | "changeStatus"> & { readonly changed?: boolean },
): string {
  const relPath = file.isDir ? (file.path.endsWith("/") ? file.path : `${file.path}/`) : file.path;
  const rawStatus = typeof file.changeStatus === "string" ? file.changeStatus.trim() : "";
  const status = rawStatus || (file.modified ? "M" : "");
  const isChanged = Boolean((file.changed === true || file.modified === true || rawStatus) && status);
  return `${file.isDir ? "目录" : "文件"} ${relPath}${isChanged ? `（变更 ${status}）` : ""}`;
}

/**
 * 按 6072e9be6 恢复（LP-0530）：旧位置 assets/harness/features/composer/session-menu-controller.js:1419-1433。
 * 统一裁决 @ 文件候选菜单展示阶段：no-project > error > loading（无列表时）> empty > ready。
 */
export function resolveFileMentionMenuDisplayState(params: {
  readonly hasProject: boolean;
  readonly filePhase?: FileMentionMenuPhase;
  readonly fileErrorMessage: string;
  readonly loadingFiles: boolean;
  readonly fileCount: number;
}): {
  readonly phase: "no-project" | "error" | "loading" | "empty" | "ready";
  readonly message: string;
} {
  if (!params.hasProject || params.filePhase === "no-project") {
    return { phase: "no-project", message: "请先选择项目文件夹，再使用 @ 引用工作区文件" };
  }
  const trimmedErr = params.fileErrorMessage.trim();
  if (params.filePhase === "error" || trimmedErr) {
    return { phase: "error", message: trimmedErr || "读取工作区文件失败" };
  }
  if ((params.loadingFiles || params.filePhase === "loading") && params.fileCount === 0) {
    return { phase: "loading", message: "正在搜索工作区文件…" };
  }
  if (params.fileCount === 0) {
    return { phase: "empty", message: "没有匹配的工作区文件或目录" };
  }
  return { phase: "ready", message: "" };
}

/**
 * 按 6072e9be6 恢复（LP-0210 / LP-0219 / LP-0220 / LP-0369）：旧位置 assets/harness/features/composer/session-menu-controller.js:1183-1202。
 * Skill 读取失败与冷加载顶部提示均不隐藏底部内置命令组；有可用 Skill 缓存时后台静默更新绝不展示加载占位。
 */
export function resolveSlashMenuDisplayState(params: {
  readonly isSlash: boolean;
  readonly slashErrorMessage: string;
  readonly loadingSkills: boolean;
  readonly skillCount: number;
  readonly commandCount: number;
}): {
  readonly phase: "error" | "loading" | "empty" | "ready";
  readonly showTopError: boolean;
  readonly showColdLoading: boolean;
  readonly showEmpty: boolean;
  readonly showFooter: boolean;
} {
  if (!params.isSlash) {
    return { phase: "ready", showTopError: false, showColdLoading: false, showEmpty: false, showFooter: false };
  }
  const hasError = Boolean(params.slashErrorMessage.trim());
  const showTopError = hasError && params.skillCount === 0;
  const showColdLoading = !showTopError && params.loadingSkills && params.skillCount === 0;
  const showEmpty = !showTopError && !showColdLoading && params.skillCount === 0 && params.commandCount === 0;
  const showFooter = params.commandCount > 0;
  const phase = showTopError ? "error" : showColdLoading ? "loading" : showEmpty ? "empty" : "ready";
  return { phase, showTopError, showColdLoading, showEmpty, showFooter };
}

/**
 * 按 6072e9be6 恢复（LP-0217）：旧位置 assets/harness/features/composer/session-menu-controller.js:1142,1150；
 * 包含起止偏移与查词，确保正文中两处相同 `/open` 间光标跳转被识别为查询区段变化并重置高亮索引为 0。
 */
export function buildAutocompleteQuerySegmentKey(query: ActiveTriggerQuery | null): string {
  if (!query) return "";
  return `${query.trigger}:${query.start}:${query.end}:${String(query.raw ?? query.query ?? "").trim()}`;
}

/**
 * 按 6072e9be6 恢复（LP-0217）：旧位置 scripts/harness-ui-state/17-history-edit-handoff.case.mjs:4024-4068；
 * 异步 Skill 目录加载失败回调须校验授权 owner、面板 bindingEpoch 与最新目录可用态，防过期错误覆盖当前菜单。
 */
export function shouldAcceptAsyncSkillError(params: {
  readonly startOwner: string;
  readonly currentOwner: string;
  readonly startEpoch: number;
  readonly currentEpoch: number;
  readonly catalogUsableNow: boolean;
}): boolean {
  return params.startOwner === params.currentOwner && params.startEpoch === params.currentEpoch && !params.catalogUsableNow;
}

/**
 * 按 6072e9be6 恢复（LP-0529）：旧位置 assets/harness/features/composer/session-menu-controller.js:1144-1150,1204-1213。
 * 同查询重绘保留列表与命令底栏 scrollTop；查询变化时归零并滚入高亮项；键盘移动高亮时将 activeNode 滚入视口（block: "nearest"）。
 */
export function syncAutocompleteMenuScroll(params: {
  readonly queryChanged: boolean;
  readonly activeChanged: boolean;
  readonly listEl?: { scrollTop: number } | null;
  readonly footerEl?: { scrollTop: number } | null;
  readonly activeNode?: { scrollIntoView?: (options?: ScrollIntoViewOptions) => void } | null;
  readonly prevListScrollTop?: number;
  readonly prevFooterScrollTop?: number;
}): void {
  if (params.listEl) {
    params.listEl.scrollTop = params.queryChanged ? 0 : (params.prevListScrollTop ?? params.listEl.scrollTop);
  }
  if (params.footerEl) {
    params.footerEl.scrollTop = params.queryChanged ? 0 : (params.prevFooterScrollTop ?? params.footerEl.scrollTop);
  }
  if (params.queryChanged || params.activeChanged) {
    params.activeNode?.scrollIntoView?.({ block: "nearest" });
  }
}

/** 过滤并按相关度排序 `/` 补全候选项（Skill 列表在前，内置命令组固定保留在底部不与 Skill 混排）。 */
// 按 6072e9be6 恢复（LP-0106 / LP-0534）：旧位置 assets/harness/features/composer/composer-rules.js:483 & session-menu-controller.js:873-898
// 用户要求在已有文字或文件内容后面输入 / 时同样显示 Skill，并对齐 Codex App 支持多词空格、连写与 CamelHumps 匹配及组内按匹配分排序。（LP-0534 按 6072e9be6 恢复）
export function filterSlashAutocompleteItems(
  items: readonly SlashAutocompleteItem[],
  rawQuery: string,
  selectedSkills: readonly SelectedSkillIdentityLike[] = [],
): {
  readonly skills: SlashAutocompleteItem[];
  readonly commands: SlashAutocompleteItem[];
} {
  const q = normalizeSlashSpaces(rawQuery).trim();
  const chosenKeys = new Set<string>();
  const chosenNames = new Set<string>();
  for (const selected of selectedSkills) {
    const key = slashSkillIdentityKey(selected);
    if (key) chosenKeys.add(key);
    const nameKey = String(selected.command ?? selected.name ?? "")
      .trim()
      .toLowerCase();
    if (nameKey && !selected.path) chosenNames.add(nameKey);
  }
  const isAlreadySelectedSkill = (item: SlashAutocompleteItem): boolean => {
    if (item.kind !== "skill" || chosenKeys.size + chosenNames.size === 0) return false;
    const key = slashSkillIdentityKey(item);
    if (key && chosenKeys.has(key)) return true;
    const nameKey = String(item.name ?? "")
      .trim()
      .toLowerCase();
    return Boolean(nameKey && chosenNames.has(nameKey));
  };
  const scoreItem = (item: SlashAutocompleteItem): number => {
    if (!q) return 1;
    const commandAliases =
      item.kind === "command" && Object.prototype.hasOwnProperty.call(SLASH_COMMAND_ALIASES, item.id)
        ? SLASH_COMMAND_ALIASES[item.id as keyof typeof SLASH_COMMAND_ALIASES]
        : [];
    const names = [item.displayName ?? "", item.name, ...(item.aliases ?? []), ...commandAliases].filter(Boolean);
    return Number(scoreSlashCandidate(q, { names, description: item.description ?? "" }) ?? 0);
  };

  const rank = (kind: "skill" | "command") =>
    items
      .filter(item => item.kind === kind && !isAlreadySelectedSkill(item))
      .map((item, order) => ({ item, order, score: scoreItem(item) }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.order - b.order)
      .map(entry => entry.item);

  return { skills: rank("skill"), commands: rank("command") };
}

function subsequenceMentionFuzzyBonus(origPath: string, lowerPath: string, queryLower: string): number {
  if (!queryLower) return 0;
  let qi = 0;
  let prevMatched = false;
  let prevSep = true;
  let bonus = 0;
  const sameLen = origPath.length === lowerPath.length;
  for (let i = 0; i < lowerPath.length; i += 1) {
    const ch = lowerPath[i];
    const prevCode = i > 0 ? origPath.charCodeAt(i - 1) : 0;
    const currCode = origPath.charCodeAt(i);
    const isCamel = sameLen && i > 0 && prevCode >= 97 && prevCode <= 122 && currCode >= 65 && currCode <= 90;
    if (ch === queryLower[qi]) {
      if (prevMatched) bonus += 12;
      if (prevSep || isCamel) bonus += 18;
      prevMatched = true;
      qi += 1;
      if (qi === queryLower.length) return 100 + Math.min(350, bonus);
    } else {
      prevMatched = false;
    }
    prevSep = ch === "/" || ch === "-" || ch === "_" || ch === ".";
  }
  return 0;
}

function scoreSingleMentionToken(orig: string, norm: string, origBase: string, base: string, token: string): number {
  if (base === token || norm === token) return 5000;
  if (base.startsWith(token)) return 4000 - Math.min(500, base.length);
  if (norm.startsWith(token)) return 3000 - Math.min(500, norm.length);
  if (base.includes(token)) return 2000 - Math.min(500, base.indexOf(token));
  if (norm.includes(token)) return 1000 - Math.min(500, norm.indexOf(token));
  const baseFuzzy = subsequenceMentionFuzzyBonus(origBase, base, token);
  return baseFuzzy > 0 ? 500 + baseFuzzy : subsequenceMentionFuzzyBonus(orig, norm, token);
}

/**
 * 过滤并排序 `@` 工作区文件候选项：
 * 与后端 `WorkspaceIndexService` 打分模型对齐（精确 > 前缀 > 子串 > 驼峰/多段路径子序列模糊，并支持 `@"reader views"` 多词分词检索，
 * 同分保留后端 Git 变更与浅层顺序，上限 60 条），杜绝后端已命中的模糊缩写或多词查询被前端二次字面过滤误杀（P1-2）。
 */
export function filterFileMentionCandidates(files: readonly WorkspaceFileCandidate[], rawQuery: string, limit = 60): WorkspaceFileCandidate[] {
  const normalized = rawQuery.trim().replaceAll("\\", "/");
  const cleaned = (normalized.startsWith("./") && normalized.length > 2 ? normalized.slice(2) : normalized).replace(/^\/+|\/+$/g, "");
  const q = cleaned.toLowerCase();
  if (!q) return files.slice(0, limit);
  const tokens = q.split(/\s+/).filter(Boolean);
  return files
    .map((file, order) => {
      const orig = file.path.replaceAll("\\", "/");
      const norm = orig.toLowerCase();
      const slashIdx = norm.lastIndexOf("/");
      const base = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
      const origBase = slashIdx >= 0 && orig.length === norm.length ? orig.slice(slashIdx + 1) : base;
      let score = 0;
      if (tokens.length <= 1) {
        score = scoreSingleMentionToken(orig, norm, origBase, base, tokens[0] ?? q);
      } else {
        let sum = 0;
        let maxTokenScore = 0;
        let allMatched = true;
        for (const token of tokens) {
          const tokenScore = scoreSingleMentionToken(orig, norm, origBase, base, token);
          if (tokenScore <= 0) {
            allMatched = false;
            break;
          }
          sum += tokenScore;
          if (tokenScore > maxTokenScore) maxTokenScore = tokenScore;
        }
        score = allMatched ? Math.trunc((maxTokenScore + sum / tokens.length) / 2) : 0;
      }
      return { file, order, score };
    })
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map(entry => entry.file);
}

/** 在文本中原位替换 `[query.start, query.end]` 触发片段（适用于已有文字后插入 `/` 命令或 `@file`）。 */
export function applyInlineTriggerReplacement(
  text: string,
  query: Pick<ActiveTriggerQuery, "start" | "end">,
  replacement: string,
): { readonly nextText: string; readonly nextCaret: number } {
  const start = Math.max(0, Math.min(text.length, query.start));
  const end = Math.max(start, Math.min(text.length, query.end));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const nextText = `${before}${replacement}${after}`;
  return { nextText, nextCaret: before.length + replacement.length };
}

/* ---------- 2. 定时发送预设/校验、提示词优化与 Claude / AGY 5h/7d 额度 ---------- */

export function minScheduledAtMs(now = Date.now()): number {
  return Math.ceil((now + 60_000) / 60_000) * 60_000;
}

export function maxScheduledAtMs(now = Date.now()): number {
  return now + 24 * 60 * 60 * 1000;
}

export function validateScheduledAtMs(targetMs: number | null | undefined, now = Date.now()): { readonly valid: boolean; readonly reason: string } {
  if (typeof targetMs !== "number" || !Number.isFinite(targetMs) || targetMs <= 0) {
    return { valid: false, reason: "请选择有效的定时发送时间" };
  }
  if (targetMs < now + 30_000) {
    return { valid: false, reason: "发送时间需晚于当前时间" };
  }
  if (targetMs > maxScheduledAtMs(now)) {
    return { valid: false, reason: "仅支持设置未来 24 小时内的定时发送时间" };
  }
  return { valid: true, reason: "" };
}

export function buildSchedulePresets(): ReadonlyArray<{ readonly id: string; readonly label: string; readonly resolve: () => number }> {
  const resolveTomorrowNine = () => {
    const base = new Date(Date.now());
    base.setDate(base.getDate() + 1);
    base.setHours(9, 0, 0, 0);
    return base.getTime();
  };
  return [
    { id: "plus-15m", label: "+15 分钟", resolve: () => Math.ceil((Date.now() + 15 * 60_000) / 60_000) * 60_000 },
    { id: "plus-1h", label: "+1 小时", resolve: () => Math.ceil((Date.now() + 60 * 60_000) / 60_000) * 60_000 },
    { id: "plus-3h", label: "+3 小时", resolve: () => Math.ceil((Date.now() + 180 * 60_000) / 60_000) * 60_000 },
    { id: "tomorrow-9", label: "明天 09:00", resolve: resolveTomorrowNine },
  ];
}

export interface ScheduledMessageItem {
  readonly id: string;
  readonly threadId?: string;
  readonly prompt: string;
  readonly scheduledAtMs: number;
  readonly sendAtMs?: number;
  readonly status?: "pending" | "running" | "error" | "unknown";
  readonly canEdit?: boolean;
  readonly canCancel?: boolean;
  readonly editDisabledReason?: string;
  readonly errorMessage?: string;
  readonly quoteCount?: number;
  readonly updatedAtMs?: number;
}

export interface ActiveGoalSnapshot {
  readonly id?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly status: "running" | "paused" | "completed" | "cancelled";
  readonly startedAtMs?: number;
  readonly elapsedSeconds?: number;
  readonly iterationCount?: number;
}

export type PromptOptimizationStyle = "concise" | "structured" | "coding";

export const PROMPT_OPTIMIZATION_STYLES: ReadonlyArray<{ readonly value: PromptOptimizationStyle; readonly label: string }> = Object.freeze([
  Object.freeze({ value: "concise", label: "简洁" }),
  Object.freeze({ value: "structured", label: "结构化" }),
  Object.freeze({ value: "coding", label: "编程" }),
]);

export interface PromptOptimizationSettings {
  readonly instanceId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly style: PromptOptimizationStyle;
  readonly includeRecentContext: boolean;
  readonly systemPrompt?: string;
}

export interface PromptOptimizationState {
  readonly status: "idle" | "loading" | "applied";
  readonly originalDraftText?: string;
  readonly optimizedText?: string;
  readonly canUndo?: boolean;
  readonly settings?: PromptOptimizationSettings;
}

export interface QuotaWindowMetric {
  readonly key: "fiveHour" | "sevenDay";
  readonly short: "5h" | "7d";
  readonly label: "5 小时" | "7 天";
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetAtMs: number | null;
  readonly historical?: boolean;
}

export interface QuotaGroupSummary {
  readonly id: "gemini" | "thirdParty" | string;
  readonly label: string;
  readonly windows: readonly QuotaWindowMetric[];
}

export interface InstanceQuotaSummary {
  readonly backend: "claude" | "antigravity";
  readonly accountEmail?: string;
  readonly subscriptionLabel?: string;
  readonly windows?: readonly QuotaWindowMetric[];
  readonly groups?: readonly QuotaGroupSummary[];
  readonly observedAtMs?: number;
  readonly refreshing?: boolean;
}

/** 排序并解析 AGY 额度分组（固定左 Gemini、右 Claude · GPT，对齐 claude-usage.js）。 */
export function sortAntigravityQuotaGroups(groups: readonly QuotaGroupSummary[] | undefined): QuotaGroupSummary[] {
  if (!Array.isArray(groups) || groups.length === 0) return [];
  const rank = (id: string) => (id === "gemini" ? 0 : id === "thirdParty" ? 1 : 2);
  return [...groups].sort((a, b) => rank(a.id) - rank(b.id));
}
