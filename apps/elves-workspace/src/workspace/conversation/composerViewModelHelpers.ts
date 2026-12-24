// 按 6072e9be6 恢复（LP-0478 / LP-0479 / LP-0480 / LP-0481 / LP-0482 / LP-0483 / LP-0484 / LP-0061）：
// 从 composerViewModel.ts 拆分出的纯类型、能力判定、模型/权限/菜单映射与按钮/占位符文案推导辅助模块。
// 所有对外导出仍由 composerViewModel.ts 原样 re-export，确保运行时行为 100% 等价。

import { antigravityThreadId, claudeThreadId } from "../../protocol/session/capabilities";
import {
  type ComposerModelCapability,
  type ConversationBackend,
  PERMISSION_MODES_BY_BACKEND,
  type PermissionModeOption,
  formatReasoningEffortLabel,
} from "./conversationModel";

export interface ComposerPendingNativeSetting {
  readonly state?: string;
}

export interface ComposerEditingQueuedRecord {
  readonly state?: string;
  readonly hydrating?: boolean;
  readonly imageEditing?: boolean;
  readonly imageRemoval?: boolean;
  readonly originalImageSources?: readonly unknown[];
  readonly attachments?: readonly unknown[];
}

export interface ComposerOffsetItem {
  readonly _offset?: number;
  readonly [key: string]: unknown;
}

export interface DeriveComposerSnapshotInput {
  readonly backend: ConversationBackend;
  readonly action?: "send" | "stop" | "sending";
  readonly creating?: boolean;
  readonly fixedThread?: boolean;
  readonly dynamicSidePlaceholder?: boolean;
  readonly promptPlaceholderFallback?: string;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly promptReadOnly?: boolean;
  readonly readOnlyReason?: string;
  readonly closed?: boolean;
  readonly deleting?: boolean;
  readonly sessionTypeEnabled?: boolean;
  readonly active?: boolean;
  readonly compacting?: boolean;
  readonly queueOnly?: boolean;
  readonly compactionSendReason?: string;
  readonly text?: string;
  readonly selectedGoal?: unknown;
  readonly selectedSkills?: readonly ComposerOffsetItem[];
  readonly selectedFileMentions?: readonly ComposerOffsetItem[];
  readonly selectedInlineQuotes?: readonly ComposerOffsetItem[];
  readonly quotedReferences?: readonly unknown[];
  readonly goalMode?: boolean;
  readonly goalAllowed?: boolean;
  readonly goalReason?: string;
  readonly goalComposerPlaceholder?: string;
  readonly scheduledAtMs?: number | null;
  readonly compactMode?: boolean;
  readonly supportsScheduled?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly editingQueuedLoading?: boolean;
  readonly editingQueuedRecord?: ComposerEditingQueuedRecord | null;
  readonly attachmentsLoading?: boolean;
  readonly permissionsSaving?: boolean;
  readonly fastSaving?: boolean;
  readonly quotaLimited?: boolean;
  readonly ownedElsewhere?: boolean;
  readonly hasDraft?: boolean;
  readonly compactionBlockedState?: string;
  readonly compactingActive?: boolean;
  readonly claudeModelsReady?: boolean;
  readonly sendingLabel?: string;
  readonly busySending?: boolean;
  readonly busyStopping?: boolean;
  readonly activeSubmissionPhase?: "sending" | "syncing" | "";
  readonly receiptSending?: boolean;
  readonly queuedEditAction?: "editQueued" | "cancelQueuedEdit" | "";
  readonly hasPendingReceipt?: boolean;
  readonly hasPendingRequests?: boolean;
  readonly sendMode?: "queue" | "steer";
  readonly sessionSendModeSupported?: boolean;
  readonly sendShortcut?: "enter" | "ctrl_enter";
  readonly touchOnly?: boolean;
  readonly isMac?: boolean;
  readonly claudeNativeQueue?: boolean;
  readonly remoteQueue?: boolean;
  readonly serviceSide?: boolean;
  readonly thread?: Readonly<Record<string, unknown>> | null;
  readonly threadId?: string | null;
  readonly hasThread?: boolean;
  readonly hasBackgroundTasks?: boolean;
  readonly localInputsCount?: number;
  readonly inputImages?: readonly { readonly staged?: boolean }[];
  readonly sessionCapabilities?: Readonly<Record<string, unknown>> | null;
  readonly localFileInputSupported?: boolean;
  readonly unifiedStagedInputs?: boolean;
  readonly desktopCodexImageInput?: boolean;
  readonly imageInputSupported?: boolean;
  readonly queuedImageEditingSupported?: boolean;
  readonly canInlineStagedImages?: boolean;
  readonly convertingStagedImages?: boolean;
  readonly unsupportedStagedImages?: boolean;
  readonly stagedConversionNote?: string;
  readonly unsupportedImages?: boolean;
  readonly unsupportedFiles?: boolean;
  readonly unsupportedProjectless?: boolean;
  readonly blockedBy?: string;
  readonly activeQuoteConflict?: string;
  readonly quotaLimitedReason?: string;
  readonly models?: readonly ComposerModelCapability[];
  readonly selectedModelId?: string;
  readonly reasoningEffort?: string;
  readonly modelsLoading?: boolean;
  readonly modelLoadError?: string;
  readonly pendingModelChange?: ComposerPendingNativeSetting | null;
  readonly pendingEffortChange?: ComposerPendingNativeSetting | null;
  readonly explicitNativeChangeState?: string;
}

export interface ComposerModelViewSnapshot {
  readonly modelId: string;
  readonly modelName: string;
  readonly effort: string;
  readonly effortText: string;
  readonly nativeChangeState: string;
  readonly modelViewSig: string;
  readonly modelTitle: string;
}

export interface DerivedComposerSnapshot {
  readonly action: "send" | "stop" | "sending";
  readonly goalMode: boolean;
  readonly effectivePrompt: string;
  readonly quoteConflictReason: string;
  readonly unsupportedFiles: boolean;
  readonly adaptingStagedImages: boolean;
  readonly unsupportedStagedImages: boolean;
  readonly unsupportedImages: boolean;
  readonly queueImageNote: string;
  readonly attachmentNoteText: string;
  readonly attachmentNoteHidden: boolean;
  readonly inputAttachmentsDisabled: boolean;
  readonly quotesBarDisabled: boolean;
  readonly sendingLabel: string;
  readonly blockedBy: string;
  readonly sendDisabled: boolean;
  readonly sendLoading: boolean;
  readonly sendIconKind: "loading" | "stop" | "steer" | "arrowUp";
  readonly sendAriaLabel: string;
  readonly sendTitle: string;
  readonly effectiveSendMode: {
    readonly preferred: string;
    readonly effective: string;
    readonly restricted: boolean;
    readonly restrictedReason: string;
  };
  readonly promptPlaceholder: string;
  readonly model: ComposerModelViewSnapshot;
}

export interface NormalizedComposerModelEntry {
  readonly id: string;
  readonly displayName: string;
  readonly raw: ComposerModelCapability;
}

/**
 * 按 6072e9be6 恢复（LP-0061）：旧位置 assets/harness/features/session/capabilities.js:35-41 & 04-permissions-composer-theme.case.mjs:2417；
 * Claude 与 Antigravity 队列能力由当前匹配会话报告，绝不借用全局 Codex sessionCapabilities 或其他会话能力；
 * Codex 桌面离线时保留全局会话能力。
 */
export function resolveThreadQueueCapability(
  name: string,
  params: {
    readonly backend?: ConversationBackend;
    readonly threadId?: string | null;
    readonly thread?: Readonly<Record<string, unknown>> | null;
    readonly sessionCapabilities?: Readonly<Record<string, unknown>> | null;
  },
): boolean {
  const tid = typeof params.threadId === "string" ? params.threadId.trim() : "";
  const thread = params.thread ?? null;
  const threadRecId = typeof thread?.id === "string" ? thread.id.trim() : "";
  const matchedThread = thread && (!tid || threadRecId === tid) ? thread : null;
  const isPerThreadBackend =
    params.backend === "claude" ||
    params.backend === "antigravity" ||
    claudeThreadId(tid) ||
    antigravityThreadId(tid) ||
    Boolean(matchedThread && ["claude", "antigravity"].includes(String(matchedThread.backend ?? "")));
  if (isPerThreadBackend) {
    const caps = (matchedThread?.capabilities ?? null) as Readonly<Record<string, unknown>> | null;
    return Boolean(matchedThread && (!tid || threadRecId === tid) && caps?.[name] === true);
  }
  return params.sessionCapabilities?.[name] === true;
}

/**
 * 对齐 `protocol/session/capabilities.ts::backendCapability` 单一事实源：
 * 按目标 `backend` 解析 `imageInput` / `projectlessCreation` / `sendText` 会话能力（Claude/Antigravity 分别以
 * `claudeSessions` / `antigravitySessions` 布尔声明为准，局部 capabilities 片段未声明时按 `!== false` 放行），
 * 防止无 Codex 或连接旧后端（`serviceConnected: false` 导致顶层 `imageInput: false`）时误锁 Claude / Antigravity。
 */
export function resolveBackendSessionCapability(
  name: "imageInput" | "projectlessCreation" | "sendText",
  backend: ConversationBackend | undefined,
  sessionCapabilities: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!sessionCapabilities) return true;
  if (backend === "claude") {
    if (typeof sessionCapabilities.claudeSessions === "boolean") return sessionCapabilities.claudeSessions;
    return sessionCapabilities[name] !== false;
  }
  if (backend === "antigravity") {
    if (typeof sessionCapabilities.antigravitySessions === "boolean") return sessionCapabilities.antigravitySessions;
    return sessionCapabilities[name] !== false;
  }
  return sessionCapabilities[name] !== false;
}

/** 按 6072e9be6 恢复（LP-0479）：旧位置 assets/harness/features/composer/composer-view-model.js:213-218。 */
export function shiftOffsetItems<T extends ComposerOffsetItem>(items: readonly T[] | undefined, offset: number): T[] {
  return (items || []).map(item => ({
    ...item,
    _offset: Math.max(0, (item._offset ?? 0) - offset),
  }));
}

export function detectTouchShortcutEnvironment(): boolean {
  if (typeof window === "undefined") return false;
  const android = Boolean((window as { ElvesAndroid?: { postMessage?: unknown } }).ElvesAndroid?.postMessage);
  if (android) return true;
  if (typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(hover: none) and (pointer: coarse)").matches;
}

export function resolveNativeChangeStateLabel(change: ComposerPendingNativeSetting | null | undefined): "" | "待确认" | "确认中" | "待生效" {
  if (!change) return "";
  if (change.state === "confirmation") return "待确认";
  if (change.state === "confirming") return "确认中";
  return "待生效";
}

function matchComposerModelDisplayName(models: readonly ComposerModelCapability[], modelId: string, backend: ConversationBackend): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  const direct = models.find(item => item.id?.trim() === trimmed || item.model?.trim() === trimmed);
  if (direct) return (direct.displayName || "").trim() || trimmed;
  if (backend === "claude") {
    const alias = models.find(item => {
      const rec = item as unknown as Record<string, unknown>;
      const resolved = typeof rec.resolvedModel === "string" ? rec.resolvedModel.trim() : "";
      if (resolved && resolved === trimmed) return true;
      return Array.isArray(rec.equivalentModels) && rec.equivalentModels.some(eq => typeof eq === "string" && eq.trim() === trimmed);
    });
    if (alias) return (alias.displayName || "").trim() || trimmed;
  }
  return "";
}

// 用户要求（OPT-001 / UI-012）：已有可用模型目录（modelsCount > 0）时后台静默刷新不得触发加载态，
// 仅在无可用模型目录（冷实例首次加载或硬驱逐重读）且在途或首帧未水合时判定加载中，避免闪现「模型信息暂不可用」。
export function resolvePromptComposerModelsLoading(input: {
  readonly modelsCount: number;
  readonly paneCatalog: { readonly promise?: unknown; readonly loadedAt?: unknown } | null | undefined;
  readonly modelLoadError: string;
  readonly hasTarget: boolean;
}): boolean {
  if (input.modelsCount > 0) return false;
  if (input.paneCatalog?.promise) return true;
  const loadedAt = typeof input.paneCatalog?.loadedAt === "number" ? input.paneCatalog.loadedAt : 0;
  return Boolean(input.hasTarget && !input.modelLoadError && loadedAt <= 0);
}

/**
 * 推导模型按钮文案、待生效标签与悬停 title（LP-0483 / LP-0484，对齐 composer-view-model.js:665-678）。
 */
export function deriveComposerModelView(params: {
  readonly backend?: ConversationBackend;
  readonly models?: readonly ComposerModelCapability[];
  readonly selectedModelId?: string;
  readonly reasoningEffort?: string;
  readonly showEffortInTitle?: boolean;
  readonly modelsLoading?: boolean;
  readonly threadId?: string | null;
  readonly hasThread?: boolean;
  readonly modelLoadError?: string;
  readonly pendingModelChange?: ComposerPendingNativeSetting | null;
  readonly pendingEffortChange?: ComposerPendingNativeSetting | null;
  readonly explicitNativeChangeState?: string;
}): ComposerModelViewSnapshot {
  const backend = params.backend ?? "codex";
  const models = params.models ?? [];
  const modelId = (params.selectedModelId ?? "").trim();
  const effort = (params.reasoningEffort ?? "").trim();
  const matchedDisplayName = matchComposerModelDisplayName(models, modelId, backend);
  const modelName =
    matchedDisplayName || modelId || (params.modelsLoading || (params.threadId && params.hasThread === false) ? "正在读取模型…" : "模型信息暂不可用");
  const nativeChange = params.pendingModelChange || params.pendingEffortChange || null;
  const nativeChangeState = params.explicitNativeChangeState?.trim() || resolveNativeChangeStateLabel(nativeChange);
  const rawEffortText = effort ? formatReasoningEffortLabel(effort) : "";
  const effortText = params.showEffortInTitle === false ? "" : rawEffortText;
  const modelViewSig = JSON.stringify([modelName, effortText, nativeChangeState]);
  const modelTitle =
    (params.modelLoadError || `模型：${modelName}${effortText ? ` · 思考深度：${effortText}` : ""}`) +
    (nativeChangeState ? ` · ${nativeChangeState}，原生确认后生效` : "");
  return {
    modelId,
    modelName,
    effort,
    effortText,
    nativeChangeState,
    modelViewSig,
    modelTitle,
  };
}

// 用户要求当前会话存在后台任务时，编辑区内所有提示文字（只读、压缩、目标及各实例运行/空闲提示）统一加上“后台任务执行中，”前缀。（LP-0482 按 6072e9be6 恢复）
export function withBackgroundTaskPlaceholder(placeholder: string, hasBackgroundTasks: boolean): string {
  if (!hasBackgroundTasks || !placeholder) return placeholder;
  return placeholder.startsWith("后台任务执行中，") ? placeholder : `后台任务执行中，${placeholder}`;
}

// 用户要求压缩执行中空输入显示停止；有正文或附件时仍可加入原生队列，旧 print 会话保留原停止行为。（LP-0480 按 6072e9be6 恢复）
// 用户要求排队取回后沿用普通发送图标和文案；空草稿不能误显示停止当前任务。（LP-0480 按 6072e9be6 恢复）
export function resolveComposerPrimaryAction(params: {
  readonly backend: ConversationBackend;
  readonly sending?: boolean;
  readonly receiptSending?: boolean;
  readonly editingQueued?: boolean;
  readonly editingMessage?: boolean;
  readonly goalMode?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly active?: boolean;
  readonly compacting?: boolean;
  readonly hasSendableInput?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly hasThread?: boolean;
  readonly claudeNativeQueue?: boolean;
}): "sending" | "stop" | "send" {
  if (params.sending || params.receiptSending) return "sending";
  if (params.editingQueued) return "send";
  const hasThread = params.hasThread !== false;
  const hasScheduled = typeof params.scheduledAtMs === "number" && Number.isFinite(params.scheduledAtMs) && params.scheduledAtMs > 0;
  const claudeNativeQ = params.backend === "claude" ? params.claudeNativeQueue !== false : true;
  // 按 6072e9be6 恢复（LP-0205 C2-0494）：设置了定时发送且有正文时可在旧 Claude 执行中直接保存，不受旧会话执行限制；
  // 仅有定时标记无正文时仍显示「停止生成」。
  if (params.backend === "claude" && !claudeNativeQ && params.active && hasThread && !(hasScheduled && params.hasSendableInput)) return "stop";
  const editing = Boolean(params.editingMessage || params.editingQueued);
  if (!params.goalMode && !editing && (params.active || params.compacting) && (!params.hasSendableInput || params.hasPendingReceipt) && hasThread) {
    return "stop";
  }
  return "send";
}

// 用户要求主会话和侧边队列编辑时仍可选择后续模型；执行中选择不写进排队消息，后续新发送才应用。（LP-0482 按 6072e9be6 恢复）
export function resolveModelButtonDisabled(params: {
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly deleting?: boolean;
  readonly editingQueued?: boolean;
  readonly editingMessage?: boolean;
  readonly sending?: boolean;
  readonly busyStopping?: boolean;
  readonly hasPendingReceipt?: boolean;
  readonly connected?: boolean;
}): boolean {
  const editing = Boolean(params.editingMessage || params.editingQueued);
  return Boolean(
    params.disabled ||
      params.readOnly ||
      params.deleting ||
      (editing && (params.sending || params.busyStopping || params.hasPendingReceipt || params.connected === false)),
  );
}

export function hasActiveThreadBackgroundTasks(threadMeta: Readonly<Record<string, unknown>> | null): boolean {
  if (!threadMeta) return false;
  if (threadMeta.hasActiveBackgroundTasks === true) return true;
  const tasks = threadMeta.backgroundTasks;
  if (Array.isArray(tasks)) return tasks.length > 0;
  return typeof tasks === "string" && tasks.trim().length > 0;
}

/**
 * 推导主发送按钮展示（加载态/图标/无障碍标签/悬停提示）与输入区动态占位符
 * （含 5 类能力阻塞、4 类门禁原因、侧边快捷键占位与后台任务前缀）。
 */
export function resolveComposerUiCopy(
  input: DeriveComposerSnapshotInput,
  ctx: {
    readonly resolvedPromptReadOnly: boolean;
    readonly editing: boolean;
    readonly resolvedGoalMode: boolean;
    readonly resolvedSendingLabel: string;
    readonly resolvedBlockedBy: string;
    readonly blockedGuardReason: string;
    readonly quoteConflictReason: string;
    readonly effectiveSendMode: DerivedComposerSnapshot["effectiveSendMode"];
    readonly shortcutLabels: { readonly sendKey: string; readonly sidePlaceholder: string; readonly touchSidePlaceholder: string };
    readonly touchOnly: boolean;
    readonly attachmentState: {
      readonly adaptingStagedImages: boolean;
      readonly unsupportedStagedImages: boolean;
      readonly resolvedStagedConversionNote: string;
      readonly unsupportedImages: boolean;
      readonly unsupportedFiles: boolean;
    };
  },
): {
  readonly sendLoading: boolean;
  readonly sendIconKind: DerivedComposerSnapshot["sendIconKind"];
  readonly sendAriaLabel: string;
  readonly sendTitle: string;
  readonly promptPlaceholder: string;
} {
  const action = input.action ?? "send";
  const isScheduled = typeof input.scheduledAtMs === "number" && Number.isFinite(input.scheduledAtMs) && input.scheduledAtMs > 0;
  const withShortcutHint = (label: string) => (!ctx.touchOnly && label ? `${label}（${ctx.shortcutLabels.sendKey}）` : label);
  const stopLabel = input.compacting ? "停止压缩" : "停止生成";
  const sendLoading = action === "sending" || Boolean(input.queuedEditAction);
  const sendIconKind: DerivedComposerSnapshot["sendIconKind"] = sendLoading
    ? "loading"
    : action === "stop"
      ? "stop"
      : action === "send" && !isScheduled && ctx.effectiveSendMode.effective === "steer"
        ? "steer"
        : "arrowUp";

  const activeSendAriaLabel = ctx.effectiveSendMode.effective === "steer" ? "引导当前任务" : input.active ? "加入待发送队列" : "发送消息";
  const activeSendTitle =
    ctx.effectiveSendMode.effective === "steer"
      ? withShortcutHint("直接引导当前任务")
      : ctx.effectiveSendMode.restricted
        ? withShortcutHint(ctx.effectiveSendMode.restrictedReason)
        : input.active
          ? withShortcutHint("加入待发送队列，当前任务结束后自动发送")
          : withShortcutHint("发送消息");

  // 按 6072e9be6 恢复（LP-0481 C4-0230/0232 / LP-0205）：设置定时发送且为发送态时主按钮文案显示「定时发送」并按桌面/触屏拼接快捷键。
  const sendAriaLabel =
    ctx.resolvedSendingLabel ||
    (input.editingQueued
      ? "发送消息"
      : ctx.resolvedGoalMode
        ? "创建目标"
        : action === "stop"
          ? stopLabel
          : isScheduled
            ? "定时发送"
            : input.queueOnly
              ? "发送到原生消息队列"
              : activeSendAriaLabel);

  let sendTitle =
    ctx.resolvedSendingLabel ||
    (input.editingQueued
      ? withShortcutHint("发送消息")
      : input.editingMessage
        ? "请先完成消息编辑"
        : ctx.resolvedGoalMode
          ? input.goalReason || withShortcutHint("创建目标")
          : action === "stop"
            ? stopLabel
            : isScheduled
              ? withShortcutHint("定时发送")
              : input.queueOnly
                ? "加入原生消息队列，压缩完成后执行"
                : input.compactionSendReason || activeSendTitle);

  const { adaptingStagedImages, unsupportedStagedImages, resolvedStagedConversionNote, unsupportedImages, unsupportedFiles } = ctx.attachmentState;
  if (adaptingStagedImages) sendTitle = "正在适配图片，请稍候";
  else if (unsupportedStagedImages) sendTitle = resolvedStagedConversionNote || "原图仅支持在具备此能力的 Elves 本机 Codex 会话发送";
  else if (unsupportedImages) sendTitle = "当前服务版本尚不支持图片发送，请先更新程序";
  if (unsupportedFiles) sendTitle = "请更新远程服务后发送文件和文件夹";
  if (input.unsupportedProjectless) sendTitle = "当前服务版本尚不支持无项目会话，请先更新程序或选择已有项目";

  const fallbackQuotaReason = input.quotaLimitedReason || ctx.blockedGuardReason;
  if (ctx.resolvedBlockedBy === "quotes-conflict") sendTitle = ctx.quoteConflictReason;
  else if (ctx.resolvedBlockedBy === "offline") sendTitle = "连接中断，恢复连接后可发送";
  else if (ctx.resolvedBlockedBy === "delete") sendTitle = "此会话正在删除或待核对删除结果，可在侧栏菜单核对";
  else if (ctx.resolvedBlockedBy === "quota-limited" && fallbackQuotaReason) {
    sendTitle = fallbackQuotaReason;
  }

  // 用户要求当前会话存在后台任务时，编辑区内所有提示文字（只读、压缩、目标及各实例运行/空闲提示）统一加上“后台任务执行中，”前缀。（LP-0483 按 6072e9be6 恢复）
  // 删除锁定（含待核对删除结果）时在禁用态输入框直接说明原因与侧栏核对入口，避免无横幅时看似莫名锁死。
  // OPT-010 + OPT-003：仅侧边面板（fixedThread === true）使用侧边空闲占位并随当前发送快捷键动态生成（触屏端不拼桌面快捷键）。
  const fixedThread = input.fixedThread ?? false;
  const promptPlaceholderFallback = input.promptPlaceholderFallback ?? "";
  const sideIdlePlaceholder = fixedThread
    ? (input.dynamicSidePlaceholder ?? true)
      ? ctx.touchOnly
        ? ctx.shortcutLabels.touchSidePlaceholder
        : ctx.shortcutLabels.sidePlaceholder
      : promptPlaceholderFallback
    : "";

  const runningPlaceholder =
    ctx.effectiveSendMode.effective === "steer"
      ? "继续输入，发送后将直接引导当前任务…"
      : ctx.effectiveSendMode.restricted
        ? `${ctx.effectiveSendMode.restrictedReason}…`
        : "";

  const basePlaceholder = input.deleting
    ? "此会话正在删除或待核对删除结果，可在侧栏菜单核对…"
    : ctx.resolvedPromptReadOnly
      ? input.readOnlyReason || "当前会话仅支持只读查看"
      : input.connected === false
        ? "连接已中断，可继续编辑草稿，恢复连接后发送…"
        : input.compacting && !ctx.editing && !ctx.resolvedGoalMode
          ? input.queueOnly
            ? "继续输入，发送后会排队等待压缩完成…"
            : "可继续编辑草稿，压缩期间暂不能发送…"
          : ctx.resolvedGoalMode && (input.goalAllowed ?? true)
            ? (input.goalComposerPlaceholder ?? "输入要持续推进的目标…")
            : input.backend === "claude"
              ? input.active
                ? (input.claudeNativeQueue ?? true)
                  ? runningPlaceholder || (input.remoteQueue ? "继续输入，消息会排队等待发送…" : "继续输入，消息会进入 Claude 原生队列…")
                  : "Claude 正在执行，可停止后发送新消息…"
                : sideIdlePlaceholder || "给 Claude 发送消息，输入 / 选择命令…"
              : input.backend === "antigravity"
                ? input.active
                  ? runningPlaceholder || "继续输入，消息会排队等待发送…"
                  : fixedThread && sideIdlePlaceholder
                    ? sideIdlePlaceholder
                    : "给 Antigravity 发送消息，输入 / 选择命令…"
                : input.active
                  ? runningPlaceholder || (input.serviceSide ? "继续输入，消息会排队等待当前任务完成…" : "补充要求，会使用原生消息队列…")
                  : sideIdlePlaceholder || promptPlaceholderFallback || "给 Codex 发送消息，输入 / 选择命令…";

  const promptPlaceholder = withBackgroundTaskPlaceholder(basePlaceholder, Boolean(input.hasBackgroundTasks) && !input.creating);
  return { sendLoading, sendIconKind, sendAriaLabel, sendTitle, promptPlaceholder };
}

/** 过滤并归一化权限模式选项列表与待生效说明文案（供 ComposerPermissionSelect 使用）。 */
export function resolvePermissionMenuDefinitions(
  backend: ConversationBackend,
  allowBypass: boolean,
  supportedModes: readonly string[] | null,
): readonly PermissionModeOption[] {
  const raw = PERMISSION_MODES_BY_BACKEND[backend];
  return raw
    .filter(opt => {
      if (!allowBypass && opt.value === "bypassPermissions") return false;
      if (!supportedModes || supportedModes.length === 0) return true;
      if (backend === "codex" && opt.value === "configured") return true;
      if (supportedModes.includes(opt.value)) return true;
      if (backend === "claude" && opt.value === "default" && supportedModes.includes("manual")) return true;
      return false;
    })
    .map(opt => {
      if (backend === "claude" && opt.value === "default" && supportedModes && !supportedModes.includes("default") && supportedModes.includes("manual")) {
        return { ...opt, value: "manual" };
      }
      return opt;
    });
}

/** 防御性读取模型 ID（兼容上游或接口对象传入 `model` 字段而缺失 `id` 字段的情形，根治 S6-③）。 */
export function resolveModelEntryId(item: ComposerModelCapability): string {
  const direct = typeof item.id === "string" ? item.id.trim() : "";
  if (direct) return direct;
  const legacyModel = item.model;
  return typeof legacyModel === "string" ? legacyModel.trim() : "";
}

export function normalizeComposerModelEntries(models: readonly ComposerModelCapability[]): readonly NormalizedComposerModelEntry[] {
  return models
    .map(raw => {
      const id = resolveModelEntryId(raw);
      if (!id) return null;
      return {
        id,
        displayName: (raw.displayName || "").trim() || id,
        raw: raw.id === id ? raw : { ...raw, id },
      };
    })
    .filter((entry): entry is NormalizedComposerModelEntry => entry !== null);
}

// 按 v0.1.3 基线还原（UIP-0204 / model-identity.js:13-15, session-composer.js:1875）：
// 优先精确匹配 id / model；未命中且为 Claude（或未显式指定非 Claude 后端）时回退匹配 resolvedModel 与 equivalentModels，
// 使持有完整原生 ID（如 claude-opus-5-5）的会话在触发按钮与模型菜单中正确展示目录别名（如 Opus 5.5）并继承对应思考深度（桌面与手机共用）。
export function findComposerModelEntry(
  models: readonly ComposerModelCapability[],
  selectedModelId: string,
  backend?: ConversationBackend,
): ComposerModelCapability | null {
  const trimmed = selectedModelId.trim();
  if (!trimmed) return null;
  const direct = models.find(raw => resolveModelEntryId(raw) === trimmed || (typeof raw.model === "string" && raw.model.trim() === trimmed));
  if (direct) return direct;
  if (backend && backend !== "claude") return null;
  return (
    models.find(raw => {
      const rec = raw as unknown as Record<string, unknown>;
      const resolved = typeof rec.resolvedModel === "string" ? rec.resolvedModel.trim() : "";
      if (resolved && resolved === trimmed) return true;
      return Array.isArray(rec.equivalentModels) && rec.equivalentModels.some(item => typeof item === "string" && item.trim() === trimmed);
    }) ?? null
  );
}

export function isElevatedPermissionMode(backend: ConversationBackend, mode: string): boolean {
  if (backend === "codex") return mode === "full-access";
  return mode === "bypassPermissions";
}

// 按 v0.1.3 基线还原（UIP-0214 / permissions.js:127-128）：Claude 的 default 与 manual 双向归一化到同一菜单项，未命中返回空字符串（桌面与手机共用）。
export function normalizeDisplayPermissionMode(backend: ConversationBackend, mode: string, options: readonly PermissionModeOption[]): string {
  if (backend === "codex") {
    if (mode === "read-only") return "auto";
    if (!mode || mode === "default") return "configured";
    return options.some(item => item.value === mode) ? mode : "configured";
  }
  if (backend === "claude") {
    if (mode === "manual" || mode === "default") {
      return options.find(item => item.value === "manual" || item.value === "default")?.value ?? "";
    }
    return options.find(item => item.value === mode)?.value ?? "";
  }
  return options.find(item => item.value === mode)?.value ?? "default";
}

/** 按 6072e9be6 恢复（LP-0478）：inlineDescriptions=false 时将行内说明菜单项转为完整标题与分隔线布局。 */
export function convertAddMenuItemsToFullTitles<T extends { readonly id: string; readonly label: string }>(
  items: readonly T[],
  opts: {
    readonly scheduledAtMs: number | null;
    readonly scheduledLabel: string;
    readonly compactUsageText: string;
    readonly goalMode: boolean;
    readonly localFilesSupported: boolean;
  },
): T[] {
  return items.map((item, idx) => {
    const base = { ...item, description: undefined, descriptionPlacement: undefined };
    if (item.id === "schedule") {
      return { ...base, label: opts.scheduledAtMs ? `修改定时发送（${opts.scheduledLabel || "已设置定时"}）` : "定时发送" };
    }
    if (item.id === "compact") return { ...base, label: `压缩上下文${opts.compactUsageText}` };
    if (item.id === "goal") return { ...base, label: opts.goalMode ? "取消目标模式" : "目标模式" };
    if (item.id === "files") return { ...base, label: "添加文件或文件夹", ...(idx > 0 ? { separatorBefore: true } : {}) };
    if (item.id === "images") {
      return { ...base, label: "添加图片", ...(!opts.localFilesSupported && idx > 0 ? { separatorBefore: true } : {}) };
    }
    return base;
  });
}
