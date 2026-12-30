import {
  Button,
  ConfirmDialog,
  ContainerDialog,
  Icon,
  PROMPT_OPTIMIZATION_EMOJI,
  Select,
  SkeletonBox,
  SkeletonLine,
  Spinner,
  StateBlock,
  Switch,
  cn,
  showToast,
} from "@elves/ui";
import { useMemo } from "react";
import {
  PROMPT_OPT_SKELETON_LABEL_WIDTHS,
  PROMPT_OPT_SKELETON_LINE_WIDTHS,
  type PromptOptimizationDialogBodyState,
  type PromptOptimizationSettingsWithTemplates,
  type PromptOptimizationStateWithConfig,
  buildPromptOptimizationCustomModelOption,
  buildPromptOptimizationTailFields,
  resolvePromptOptimizationEffortSelection,
  resolvePromptOptimizeButtonMeta,
  shouldBlockPromptOptimizationSettingsOpen,
  shouldPreventOptimizeButtonPointerDown,
  usePromptOptimizationDialogController,
} from "../useWorkspaceRootAux";
import { pendingFeedbackReady } from "../../protocol/composer/send-state";
import { goalComposerReceiptMessage, goalRecordThreadId } from "../../protocol/goal/state";
import { InstanceBackendIcon } from "../shell/ShellIcons";
import type { NewChatInstanceOption } from "./ComposerBanners";
import { ComposerHoverTooltip } from "./ComposerToolbarMenus";
import { type ComposerModelCapability, resolveComposerReasoningEffortOptions } from "./composerModel";

export { InstanceQuotaIndicator, ScheduledMessagesListBar, ScheduledSendDialog } from "./ComposerAuxBarsParts";
export type { InstanceQuotaIndicatorProps, ScheduledMessagesListBarProps, ScheduledSendDialogProps } from "./ComposerAuxBarsParts";

/* ---------- 1. 提示词优化纯 ✨️ 按钮 + 右键 600px 设置 Dialog（C-13） ---------- */

export interface PromptOptimizationControlsProps {
  readonly state: PromptOptimizationStateWithConfig;
  readonly disabled?: boolean;
  readonly hasPromptText?: boolean;
  readonly instances?: readonly NewChatInstanceOption[];
  readonly models?: readonly ComposerModelCapability[];
  readonly defaultSystemPrompt?: string;
  readonly onTrigger?: () => void;
  readonly onCancel?: () => void;
  readonly onUndo?: () => void;
  readonly onUpdateSettings?: (patch: Partial<PromptOptimizationSettingsWithTemplates>) => void;
  readonly onSaveSettings?: (settings: PromptOptimizationSettingsWithTemplates) => void | Promise<void>;
}

/**
 * 过滤提示词优化可选的会话实例列表：
 * - 用户要求提示词优化仅开放 Codex 与 API 接入模式的 Claude 实例；
 * - Claude 账号登录方式（connectionMode !== "api"）与 Antigravity 一律禁用且不出现在实例选择下拉中。
 */
export function filterPromptOptimizationInstances(instances: readonly NewChatInstanceOption[]): NewChatInstanceOption[] {
  return instances.filter(item => item.backend === "codex" || (item.backend === "claude" && item.connectionMode === "api"));
}

const PROMPT_OPT_FIELD_CLASS = "prompt-optimization-settings-field flex min-w-0 flex-col gap-[7px]";
const PROMPT_OPT_LABEL_CLASS = "text-[0.857143rem] text-muted";

function renderLoadingModelSelectValue(selected: { readonly label?: string } | null) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <Spinner size={13} className="ui-mini-spinner shrink-0" />
      <span className="select-label truncate">{selected?.label || "正在读取模型…"}</span>
    </span>
  );
}

export interface PromptOptimizationDialogBodyProps {
  readonly dialog: PromptOptimizationDialogBodyState;
  readonly effortOptions?: readonly { readonly value: string; readonly label: string }[];
  readonly effortValue?: string;
}

/**
 * 按 6072e9be6 恢复（LP-0244 / LP-0245 / LP-0248 / LP-0508 / LP-0511）：
 * 提示词优化设置弹窗正文（首读 1:1 骨架 / 失败紧凑错误状态块 + 重试 / 真实 2×2 Select 表单 + 非交互上下文开关行 + 系统提示词区）。
 */
export function PromptOptimizationDialogBody({ dialog, effortOptions, effortValue }: PromptOptimizationDialogBodyProps) {
  const instanceSelectOptions = useMemo(
    () =>
      dialog.instanceOptionSpecs.map(opt => ({
        value: opt.value,
        label: opt.label,
        icon: opt.iconBackend ? <InstanceBackendIcon backend={opt.iconBackend} instanceId={opt.value} size="1em" /> : undefined,
        disabled: opt.disabled,
      })),
    [dialog.instanceOptionSpecs],
  );

  // 首读即展示与最终表单 1:1 等高的纯骨架（4 个无行内 100% 宽度的 .ui-skel--ctrl 占位 + 开关骨架 + 提示词区骨架）。（LP-0248 按 6072e9be6 恢复）
  if (dialog.phase === "loading") {
    return (
      <div className="prompt-optimization-settings-skeleton flex flex-col gap-3.5" aria-hidden="true">
        <div className="prompt-optimization-settings-grid grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
          {PROMPT_OPT_SKELETON_LABEL_WIDTHS.map((w, i) => (
            <div key={`${w}-${i}`} className={PROMPT_OPT_FIELD_CLASS}>
              <SkeletonLine width={w} />
              <SkeletonBox className="ui-skel--ctrl h-9" />
            </div>
          ))}
          <div className="prompt-optimization-context-row col-span-full mt-0.5 flex min-h-[36px] items-center justify-between gap-3 border-t border-line/70 pt-1.5">
            <SkeletonLine width="156px" />
            <SkeletonBox width="34px" height="20px" className="ui-skel--switch" />
          </div>
        </div>
        <div className="prompt-optimization-settings-prompt flex flex-col">
          <div className="prompt-optimization-prompt-heading mb-[7px] flex min-h-[32px] items-center justify-between gap-3">
            <SkeletonLine width="96px" />
            <SkeletonBox width="64px" height="32px" />
          </div>
          <div className="prompt-optimization-settings-skeleton-textarea flex min-h-[210px] flex-col gap-2.5 rounded-[10px] border border-line bg-composer px-3 py-3">
            {PROMPT_OPT_SKELETON_LINE_WIDTHS.map(w => (
              <SkeletonBox key={w} width={w} height="12px" />
            ))}
          </div>
        </div>
      </div>
    );
  }

  // 读取失败时在正文区展示紧凑错误态并提供重试，避免清空 body 导致弹窗塌陷。（LP-0248 按 6072e9be6 恢复）
  if (dialog.phase === "error") {
    return (
      <StateBlock
        kind="error"
        density="compact"
        role="alert"
        title="无法读取提示词优化设置"
        description={dialog.loadError || undefined}
        actions={
          <Button variant="primary" size="sm" onClick={dialog.retryLoad}>
            重试
          </Button>
        }
      />
    );
  }

  const tailFields = buildPromptOptimizationTailFields(dialog, effortOptions, effortValue);

  return (
    <div data-role="prompt-optimization-settings-dialog" className="flex flex-col gap-3.5">
      <div className="prompt-optimization-settings-grid grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
        <div className={PROMPT_OPT_FIELD_CLASS}>
          <span className={PROMPT_OPT_LABEL_CLASS}>会话实例</span>
          <Select
            id="prompt-optimization-instance"
            ariaLabel="优化会话实例"
            width="full"
            size="md"
            searchMode="off"
            disabled={dialog.controlsDisabled}
            value={dialog.draft.instanceId}
            onValueChange={dialog.selectInstance}
            options={instanceSelectOptions}
          />
        </div>
        <div className={PROMPT_OPT_FIELD_CLASS}>
          <span className={PROMPT_OPT_LABEL_CLASS}>模型</span>
          {/* 按 6072e9be6 恢复（LP-0245 / LP-0510 / LP-0512）：旧位置 assets/harness/features/composer/prompt-optimization.js:746-753，配置统一模型菜单宽度与手填自定义模型选项。 */}
          <Select
            id="prompt-optimization-model"
            ariaLabel="优化模型"
            width="full"
            menuWidth="model"
            size="md"
            searchMode="on"
            searchPlaceholder="搜索或输入模型名称"
            searchLabel="搜索或输入优化模型"
            selectCustomOption={buildPromptOptimizationCustomModelOption}
            disabled={dialog.modelControlsDisabled}
            value={dialog.modelSelection.value}
            onValueChange={dialog.selectModel}
            options={dialog.modelSelection.options}
            renderValue={dialog.loadingModels ? renderLoadingModelSelectValue : undefined}
          />
        </div>
        {tailFields.map(field => (
          <div key={field.id} className={PROMPT_OPT_FIELD_CLASS}>
            <span className={PROMPT_OPT_LABEL_CLASS}>{field.label}</span>
            <Select
              id={field.id}
              ariaLabel={field.ariaLabel}
              width="full"
              size="md"
              searchMode="off"
              disabled={field.disabled}
              value={field.value}
              onValueChange={field.onChange}
              options={field.options}
            />
          </div>
        ))}
        {/* 用户要求跨整行开关行使用非交互 div，点击标题与说明文字绝不误触右侧 Switch */}
        <div className="prompt-optimization-context-row col-span-full mt-0.5 flex min-h-[36px] items-center justify-between gap-3 border-t border-line/70 pt-1.5">
          <div className="prompt-optimization-context-copy inline-flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1.5 cursor-default select-none">
            <span className="prompt-optimization-context-title text-[length:var(--control-font-size-md,13px)] text-fg">结合近期对话上下文</span>
            <span className="prompt-optimization-context-hint text-[length:var(--control-font-size-sm,12px)] text-muted">携带本会话近期消息辅助补全意图</span>
          </div>
          <Switch
            aria-label="结合近期对话上下文"
            disabled={dialog.controlsDisabled}
            checked={dialog.draft.includeRecentContext}
            onCheckedChange={dialog.setIncludeContext}
          />
        </div>
      </div>
      <div className="prompt-optimization-settings-prompt flex flex-col">
        <div className="prompt-optimization-prompt-heading mb-[7px] flex min-h-[32px] items-center justify-between gap-3 text-[0.857143rem] text-muted">
          <span>{dialog.promptHeadingText}</span>
          <button
            type="button"
            aria-label="恢复当前风格的默认系统提示词"
            disabled={!dialog.canResetDefault}
            onClick={dialog.resetDefaultPrompt}
            className="elves-focus-ring cursor-pointer border-0 bg-transparent p-0 text-[length:var(--control-font-size-sm,12px)] text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
          >
            恢复默认
          </button>
        </div>
        <textarea
          ref={dialog.textareaRef}
          aria-label={dialog.promptHeadingText}
          spellCheck={false}
          maxLength={40000}
          disabled={dialog.controlsDisabled}
          value={dialog.activeSystemPrompt}
          onChange={event => dialog.setPromptText?.(event.target.value)}
          className="elves-focus-ring block min-h-[210px] max-h-[45dvh] w-full resize-y rounded-[10px] border border-line bg-composer px-3 py-2.5 font-mono text-[0.857143rem] leading-[1.65] text-fg outline-none disabled:cursor-not-allowed disabled:opacity-60"
        />
      </div>
    </div>
  );
}

/** 提示词优化入口与右键 600px 设置弹窗（C-13）。 */
export function PromptOptimizationControls({
  state,
  disabled = false,
  hasPromptText = false,
  instances = [],
  models = [],
  defaultSystemPrompt = "",
  onTrigger,
  onCancel,
  onUndo,
  onUpdateSettings,
  onSaveSettings,
}: PromptOptimizationControlsProps) {
  // 用户要求提示词优化仅开放 Codex 与 API 接入模式的 Claude 实例，Claude 账号登录方式不出现在实例选择中。
  const eligibleInstances = useMemo(() => filterPromptOptimizationInstances(instances), [instances]);
  const dialog = usePromptOptimizationDialogController({
    state,
    eligibleInstances,
    allInstances: instances,
    fallbackModels: models,
    defaultSystemPrompt,
    onUpdateSettings,
    onSaveSettings,
  });
  const btn = resolvePromptOptimizeButtonMeta(state, Boolean(onUndo));
  const hasSettingsHandler = Boolean(onSaveSettings || onUpdateSettings || state.sharedSettings);
  const selectedModelCap = dialog.selectedModelCap;
  const selectedInstanceEligible = dialog.selectedInstanceEligible && dialog.canSave;
  // 按 v0.1.3 基线还原（UIP-0205）：提示词优化沿用模型目录档位（含 minimal），仅会话输入区默认过滤 minimal。
  const effortOptions = useMemo(() => resolveComposerReasoningEffortOptions(selectedModelCap, { allowMinimal: true }), [selectedModelCap]);
  const effortSelection =
    dialog.phase === "ready" && !dialog.selectedInstanceEligible
      ? dialog.effortSelection
      : resolvePromptOptimizationEffortSelection({
          effortOptions,
          selectedModelCap,
          backend: dialog.selectedInstanceBackend,
          allowUltra: dialog.allowUltra,
          savedEffort: dialog.draft.reasoningEffort,
        });

  const handlePromptOptContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const pointerType = (event.nativeEvent as PointerEvent | undefined)?.pointerType;
    // 按 6072e9be6 恢复（LP-0509）：仅 PC 网页与 Windows 客户端响应非触摸右键；只读或服务端不支持时明确弹出提示而非静默无响应。
    if (!hasSettingsHandler || shouldBlockPromptOptimizationSettingsOpen({ pointerType, isAndroidContainer: state.isAndroidContainer })) return;
    dialog.openSettings({ pointerType });
  };

  return (
    <div data-role="prompt-optimization-controls" className="inline-flex shrink-0 items-center" onContextMenu={handlePromptOptContextMenu}>
      {/* 用户要求 hover 信息跟随 Codex 配色；浏览器原生 title 无法应用网页主题，编辑区改用可访问的普通提示层。（LP-0835 按 6072e9be6 恢复） */}
      <ComposerHoverTooltip content={btn.title} className="shrink-0">
        <button
          type="button"
          data-role="prompt-optimize-btn"
          data-state={btn.buttonState}
          aria-busy={btn.isLoading}
          aria-label={btn.ariaLabel}
          title={btn.title}
          // 对齐 6072e9be6 session-send-controller.js:895,1093,1107（LP-0537 / LP-0538 / LP-0509）：空输入保持按钮启用并触发提示；只读时用 aria-disabled 保留右键提示能力。
          disabled={(disabled && !state.readOnly) || btn.disabled}
          aria-disabled={disabled || btn.disabled || state.readOnly || undefined}
          onPointerDown={event => {
            if (shouldPreventOptimizeButtonPointerDown(event, typeof document !== "undefined" ? document.activeElement : null)) event.preventDefault();
          }}
          onContextMenu={handlePromptOptContextMenu}
          onClick={event => {
            event.preventDefault();
            if (disabled || btn.disabled || state.readOnly) return;
            if (btn.isLoading) onCancel?.();
            else if (btn.canUndo) onUndo?.();
            else onTrigger?.();
          }}
          className={cn(
            // 用户要求（2026-12-17）：编辑器中提示词优化按钮悬停时不显示 hover 背景，完成态仅保留静态淡绿底。
            "prompt-optimize-button elves-focus-ring grid h-7 w-6 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 p-0 text-fg select-none",
            btn.buttonState === "optimized" ? "bg-[color-mix(in_srgb,var(--green)_14%,transparent)]" : "bg-transparent",
            btn.buttonState === "loading" && "animate-pulse motion-reduce:animate-none",
            "disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-not-allowed aria-disabled:opacity-45",
          )}
        >
          {/* 对齐 6072e9be6 conversation.css:235：提示词优化 ✨️ 固定 16px 字号。 */}
          <span aria-hidden="true" className="prompt-optimize-emoji text-[16px] leading-none">
            {PROMPT_OPTIMIZATION_EMOJI}
          </span>
        </button>
      </ComposerHoverTooltip>

      {/* 按 6072e9be6 恢复（LP-0248 / LP-0508 / LP-0509）：运行期切换只读不卸载关闭弹窗，保持挂载并禁用控件展示只读提示；遵循 DESIGN.md 第 87 条禁用点击遮罩关闭。 */}
      {hasSettingsHandler ? (
        <>
          <ContainerDialog
            open={dialog.settingsOpen}
            onOpenChange={nextOpen => {
              if (!nextOpen && dialog.saving) return;
              dialog.setSettingsOpen(nextOpen);
            }}
            title="提示词优化设置"
            closeLabel="关闭提示词优化设置"
            closeDisabled={dialog.saving}
            closeOnBackdropClick={false}
            className="prompt-optimization-settings w-[min(600px,calc(100vw-40px))] max-h-[min(760px,calc(100dvh-40px))]"
            footerClassName="justify-between flex-nowrap"
            footer={
              <>
                <ComposerHoverTooltip content={dialog.statusText || undefined} className="min-w-0 flex-1">
                  <p
                    role="status"
                    className={cn(
                      "prompt-optimization-settings-status m-0 w-full min-w-0 truncate text-left text-[12px] leading-[1.35]",
                      dialog.statusIsError ? "error-text text-danger" : "muted text-muted",
                    )}
                    title={dialog.statusText || undefined}
                  >
                    {dialog.statusText}
                  </p>
                </ComposerHoverTooltip>
                <div className="prompt-optimization-settings-actions inline-flex shrink-0 items-center gap-2">
                  {dialog.needsReload || dialog.reloading ? (
                    <Button
                      variant="secondary"
                      size="md"
                      aria-label="重新读取提示词优化设置"
                      loading={dialog.reloading}
                      disabled={dialog.saving || dialog.reloading}
                      onClick={dialog.requestReload}
                    >
                      {dialog.reloading ? "正在读取" : "重新读取"}
                    </Button>
                  ) : null}
                  {/* 按 v0.1.3 基线还原（UIP-0227，baseline-src prompt-optimization.js:215）：取消按钮使用实底带框次按钮（secondary）；底栏高度 61px 按用户亲手保留的 UIP-0223 维持不变（D2）。 */}
                  <Button variant="secondary" size="md" aria-label="取消修改" disabled={dialog.saving} onClick={() => dialog.setSettingsOpen(false)}>
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    size="md"
                    aria-label="保存提示词优化设置"
                    loading={dialog.saving}
                    disabled={!selectedInstanceEligible}
                    onClick={() => void dialog.saveDraft(effortSelection.value)}
                  >
                    {dialog.saving ? "正在保存" : "保存"}
                  </Button>
                </div>
              </>
            }
          >
            <PromptOptimizationDialogBody dialog={dialog} effortOptions={effortSelection.options} effortValue={effortSelection.value} />
          </ContainerDialog>

          <ConfirmDialog
            open={dialog.reloadConfirmOpen}
            onOpenChange={nextOpen => {
              if (!nextOpen) dialog.cancelReloadConfirm();
            }}
            title="重新读取提示词优化设置"
            description="当前未保存的修改将被服务端设置替换。"
            confirmLabel="重新读取"
            onConfirm={dialog.confirmReload}
            onCancel={dialog.cancelReloadConfirm}
          />
        </>
      ) : null}
    </div>
  );
}

/* ---------- 2. Fast 纯闪电 SVG 开关（C-13：28×28px + #3b82f6 + fast-flow 动效 + -6px 贴模型钮） ---------- */

export interface FastModeToggleProps {
  readonly enabled: boolean;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly reason?: string;
  readonly onToggle: (nextEnabled: boolean) => void;
}

/** 用户要求（UI-017 / DESIGN.md 46.1）：计算禁用/加载态 Fast 按钮点击时的明确原因反馈，优先透传已验证业务原因，不猜测未知原因。 */
export function resolveFastToggleBlockedReason(params: { readonly disabled?: boolean; readonly loading?: boolean; readonly reason?: string }): string {
  const explicit = typeof params.reason === "string" ? params.reason.trim() : "";
  if (explicit) return explicit;
  if (params.loading) return "正在读取 Fast 可用状态，请稍候";
  return params.disabled ? "当前暂不可切换 Fast" : "";
}

/**
 * 输入区 Fast 闪电按钮（C-13，按 v0.1.3 基线还原 UIP-0109 / style.css:1361-1373 与 session-send-controller.js:1073-1086）：
 * - 28×28px（手机 max-width:760px 及触屏 pointer:coarse 下 32×36px）纯闪电图标按钮，禁用态 opacity: 0.45 / cursor: not-allowed；
 * - 悬停底色限定在 (hover:hover) and (pointer:fine) 且非禁用态，避免触屏残留 hover 态或禁用态悬停高亮；
 * - 用户要求（UI-017 / DESIGN.md 46.1）：禁用/加载态使用 aria-disabled 保留禁用样式并响应点击展示明确原因提示，绝不静默无反应或触发切换；
 * - 桌面端工具栏内通过 `.fast-button + .model-button` 负外边距 `-6px` 紧贴模型名称左侧（手机 <=760px 归零避免重叠）。
 */
export function FastModeToggle({ enabled, loading = false, disabled = false, reason, onToggle }: FastModeToggleProps) {
  const isBlocked = disabled || loading;
  const blockedReason = isBlocked ? resolveFastToggleBlockedReason({ disabled, loading, reason }) : "";
  const fastTitle = (isBlocked ? blockedReason : reason) || (enabled ? "本会话 Fast 已开启，点击关闭" : "本会话 Fast 已关闭，点击开启");
  return (
    // 按 6072e9be6 恢复（LP-0835）：旧位置 assets/harness/ui/tooltip.js:5-160；Fast 开关改用主题化 300ms 提示层并支持异步状态实时刷新。
    <ComposerHoverTooltip
      content={fastTitle}
      className="shrink-0 [&:not([hidden])~.model-button]:-ml-1.5 [&:not([hidden])~*:has(.model-button)]:-ml-1.5 max-[760px]:[&:not([hidden])~.model-button]:ml-0 max-[760px]:[&:not([hidden])~*:has(.model-button)]:ml-0"
    >
      <button
        type="button"
        data-role="composer-fast-toggle"
        aria-pressed={enabled}
        aria-busy={loading}
        aria-disabled={isBlocked || undefined}
        aria-label={enabled ? "关闭本会话 Fast" : "开启本会话 Fast"}
        title={fastTitle}
        onClick={() => {
          if (isBlocked) {
            if (blockedReason) showToast(blockedReason, { variant: "info" });
            return;
          }
          onToggle(!enabled);
        }}
        className={cn(
          // 按 v0.1.3 基线还原（UIP-0236 / UIP-0116 / UIP-0209，baseline-src style.css:536, 1361-1373）：
          // 沿用 .icon-button 的 20px 字号与 1 倍行高（20px），键盘聚焦态附加输入框悬停底色，focus-visible 偏移 -1px 由 .elves-focus-ring 统一治理；
          // Base UI Popover 展开时会在 .model-button 前插入 focus-guard，改用通用兄弟选择器 ~ 使桌面端闭/展态均保持 margin-left:-6px（手机 <=760px 同步归零 0px）。
          "fast-button elves-focus-ring grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-[20px] leading-none text-muted select-none",
          "[@media(hover:hover)_and_(pointer:fine)]:hover:not([aria-disabled=true]):bg-composer-hover [:root:not([data-input-modality=pointer])_&]:focus-visible:bg-composer-hover aria-disabled:cursor-not-allowed aria-disabled:opacity-45",
          "max-[760px]:h-9 max-[760px]:w-8 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-8 [&:not([hidden])~.model-button]:-ml-1.5 max-[760px]:[&:not([hidden])~.model-button]:ml-0",
        )}
      >
        <span className="fast-bolt relative block h-[18px] w-[18px]" aria-hidden="true">
          <Icon name="fastLightning" size={18} className="block h-full w-full" />
        </span>
      </button>
    </ComposerHoverTooltip>
  );
}

/* ---------- 3. 目标输入提交恢复横幅（LP-0598 按 6072e9be6 恢复） ---------- */

export interface GoalComposerRecoveryRecord {
  readonly id?: string;
  readonly action?: string;
  readonly deviceId?: string;
  readonly createdAt?: number;
  readonly recoveryState?: "unknown" | "failed" | string;
  readonly payload?: {
    readonly threadId?: string | null;
    readonly projectId?: string | null;
    readonly backend?: string | null;
    readonly instanceId?: string | null;
    readonly [key: string]: unknown;
  };
  readonly goalSubmission?: { readonly threadId?: string | null; readonly [key: string]: unknown } | null;
  readonly draft?: unknown;
  readonly result?: unknown;
  readonly [key: string]: unknown;
}

export interface GoalComposerRecoveryModel {
  readonly record: GoalComposerRecoveryRecord;
  readonly recoveryThreadId: string | null;
  readonly message: string;
  readonly showOpenCreatedThread: boolean;
  readonly openCreatedThreadDisabled: boolean;
  readonly showCheckReceipt: boolean;
  readonly checkReceiptDisabled: boolean;
  readonly showManualVerify: boolean;
  readonly manualVerifyDisabled: boolean;
  readonly showRestoreDraft: boolean;
  readonly restoreDraftDisabled: boolean;
  readonly showDismiss: boolean;
}

export interface ResolveGoalComposerRecoveryInput {
  readonly recoveries: ReadonlyMap<string, GoalComposerRecoveryRecord>;
  readonly selectedThreadId: string | null;
  readonly creating: boolean;
  readonly currentNewDraftKey?: string | null;
  readonly currentDeviceId: string;
  readonly activePendingId?: string | null;
  readonly threadPendingReceipt?: { readonly id?: string | null; readonly receiptId?: string | null; readonly threadId?: string | null } | null;
  readonly hasUnfinishedGoal?: boolean;
  readonly connected?: boolean;
  readonly busy?: boolean;
  readonly editingMessage?: boolean;
  readonly editingQueued?: boolean;
  readonly readOnly?: boolean;
  readonly deletionLocked?: boolean;
  readonly isFeedbackReady?: (record: GoalComposerRecoveryRecord) => boolean;
}

function buildGoalRecoveryNewDraftKey(projectId?: string | null, backend?: string | null, instanceId?: string | null): string {
  const b = typeof backend === "string" && backend.trim() ? backend.trim() : "codex";
  const p = typeof projectId === "string" ? projectId.trim() : "";
  const i = typeof instanceId === "string" ? instanceId.trim() : "";
  return `new:${p}:${b}:${i}`;
}

/**
 * 按 6072e9be6 恢复（LP-0598）：旧位置 assets/harness/features/goal/composer-submission.js:238-346。
 * 推导目标提交恢复横幅的展示状态、精确文案与按钮门控（同设备、非活跃 pending、防闪现、同会话 pending 隔离）。
 */
export function resolveGoalComposerRecoveryModel(input: ResolveGoalComposerRecoveryInput): GoalComposerRecoveryModel | null {
  const {
    recoveries,
    selectedThreadId,
    creating,
    currentNewDraftKey = null,
    currentDeviceId,
    activePendingId = null,
    threadPendingReceipt = null,
    hasUnfinishedGoal = false,
    connected = true,
    busy = false,
    editingMessage = false,
    editingQueued = false,
    readOnly = false,
    deletionLocked = false,
    isFeedbackReady = record => pendingFeedbackReady(record),
  } = input;

  const record =
    (selectedThreadId ? recoveries.get(selectedThreadId) : undefined) ||
    (creating
      ? [...recoveries.values()]
          .reverse()
          .find(
            value =>
              (!currentDeviceId || value.deviceId === currentDeviceId) &&
              buildGoalRecoveryNewDraftKey(value.payload?.projectId, value.payload?.backend, value.payload?.instanceId) === currentNewDraftKey,
          )
      : undefined) ||
    null;

  if (!record) return null;
  if (currentDeviceId && record.deviceId && record.deviceId !== currentDeviceId) return null;
  if (activePendingId && record.id && activePendingId === record.id) return null;
  if (record.recoveryState === "unknown" && !isFeedbackReady(record)) return null;

  const recoveryThreadId = (goalRecordThreadId(record) as string | null) || null;
  const message = hasUnfinishedGoal
    ? "此会话已有未完成目标，请从上方目标栏核对或编辑；本次目标草稿仍保留。"
    : record.recoveryState === "unknown"
      ? "正在确认目标设置结果。"
      : String(goalComposerReceiptMessage(record, record.recoveryState) || "");

  const showDismiss = record.recoveryState === "failed";
  if (selectedThreadId !== recoveryThreadId) {
    return {
      record,
      recoveryThreadId,
      message,
      showOpenCreatedThread: true,
      openCreatedThreadDisabled: !connected,
      showCheckReceipt: false,
      checkReceiptDisabled: true,
      showManualVerify: false,
      manualVerifyDisabled: true,
      showRestoreDraft: false,
      restoreDraftDisabled: true,
      showDismiss,
    };
  }

  const isUnknown = record.recoveryState === "unknown";
  // 仅同会话存在其他未结案回执时禁用本会话目标恢复核对，避免其他会话的待确认回执跨会话锁死当前目标恢复。（LP-0598 按 6072e9be6 恢复）
  const pendingReceiptId = threadPendingReceipt?.id || threadPendingReceipt?.receiptId || null;
  const pendingMatchesThread = !recoveryThreadId || !threadPendingReceipt?.threadId || threadPendingReceipt.threadId === recoveryThreadId;
  const hasOtherThreadPending = Boolean(threadPendingReceipt && pendingMatchesThread && pendingReceiptId !== record.id);

  return {
    record,
    recoveryThreadId,
    message,
    showOpenCreatedThread: false,
    openCreatedThreadDisabled: true,
    showCheckReceipt: isUnknown,
    checkReceiptDisabled: !connected,
    showManualVerify: isUnknown,
    manualVerifyDisabled: !connected || busy || hasOtherThreadPending,
    showRestoreDraft: true,
    restoreDraftDisabled: busy || editingMessage || editingQueued || readOnly || deletionLocked,
    showDismiss,
  };
}

export interface GoalComposerRecoveryBannerProps {
  readonly model: GoalComposerRecoveryModel | null | undefined;
  readonly onOpenCreatedThread?: (threadId: string) => void;
  readonly onCheckReceipt?: (record: GoalComposerRecoveryRecord) => void;
  readonly onManualVerify?: (record: GoalComposerRecoveryRecord) => void;
  readonly onRestoreDraft?: (record: GoalComposerRecoveryRecord) => void;
  readonly onDismiss?: (record: GoalComposerRecoveryRecord) => void;
}

/** 按 6072e9be6 恢复（LP-0598）：旧位置 assets/harness/features/goal/composer-submission.js:238-346，目标提交失败/未知恢复横幅。 */
export function GoalComposerRecoveryBanner({
  model,
  onOpenCreatedThread,
  onCheckReceipt,
  onManualVerify,
  onRestoreDraft,
  onDismiss,
}: GoalComposerRecoveryBannerProps) {
  if (!model) return null;
  const { record, recoveryThreadId } = model;
  return (
    <div
      role="status"
      data-role="goal-composer-recovery"
      className="pending-banner goal-composer-recovery mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-line bg-side px-3 py-2 text-[0.78571rem] leading-[1.6] text-fg"
    >
      <span className="min-w-0 flex-1">{model.message}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {model.showOpenCreatedThread && recoveryThreadId ? (
          <Button
            variant="text"
            size="sm"
            aria-label="打开已创建会话中的目标草稿，不会重建或重发首条"
            disabled={model.openCreatedThreadDisabled}
            onClick={() => onOpenCreatedThread?.(recoveryThreadId)}
          >
            打开已创建会话
          </Button>
        ) : null}
        {model.showCheckReceipt ? (
          <Button
            variant="text"
            size="sm"
            aria-label="只查询原目标提交回执，不会重新设置目标"
            disabled={model.checkReceiptDisabled}
            onClick={() => onCheckReceipt?.(record)}
          >
            查原回执
          </Button>
        ) : null}
        {model.showManualVerify ? (
          <Button
            variant="text"
            size="sm"
            aria-label="在本机核对后解除目标设置锁定"
            disabled={model.manualVerifyDisabled}
            onClick={() => onManualVerify?.(record)}
          >
            已人工核对
          </Button>
        ) : null}
        {model.showRestoreDraft ? (
          <Button
            variant="text"
            size="sm"
            aria-label="将本次保留的目标草稿恢复到输入框"
            disabled={model.restoreDraftDisabled}
            onClick={() => onRestoreDraft?.(record)}
          >
            恢复目标草稿
          </Button>
        ) : null}
        {model.showDismiss ? (
          <Button variant="text" size="sm" aria-label="仅关闭本次本地恢复提示，保留当前草稿和已保存目标" onClick={() => onDismiss?.(record)}>
            不再恢复
          </Button>
        ) : null}
      </div>
    </div>
  );
}
