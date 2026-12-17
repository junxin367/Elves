import {
  Badge,
  Button,
  ContainerDialog,
  DateTimePicker,
  Icon,
  PROMPT_OPTIMIZATION_EMOJI,
  PopoverContent,
  PopoverMenu,
  type PopoverMenuItem,
  PopoverRoot,
  PopoverTrigger,
  Segmented,
  Select,
  Spinner,
  Switch,
  cn,
} from "@elves/ui";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import type { NewChatInstanceOption } from "./ComposerBanners";
import {
  type ActiveGoalSnapshot,
  type ComposerModelCapability,
  type InstanceQuotaSummary,
  PROMPT_OPTIMIZATION_STYLES,
  type PromptOptimizationSettings,
  type PromptOptimizationState,
  type PromptOptimizationStyle,
  REASONING_EFFORT_FIELD_LABEL,
  type ScheduledMessageItem,
  buildSchedulePresets,
  maxScheduledAtMs,
  minScheduledAtMs,
  resolveComposerReasoningEffortOptions,
  sortAntigravityQuotaGroups,
  validateScheduledAtMs,
} from "./composerModel";

/* ---------- 1. 定时发送时间选择弹窗（复用 @elves/ui DateTimePicker）与定时消息列表 ---------- */

export interface ScheduledSendDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialAtMs?: number | null;
  readonly onConfirm: (scheduledAtMs: number) => void;
}

export function ScheduledSendDialog({ open, onOpenChange, initialAtMs = null, onConfirm }: ScheduledSendDialogProps) {
  const [selectedMs, setSelectedMs] = useState<number | null>(() => initialAtMs ?? minScheduledAtMs());
  const [errorMsg, setErrorMsg] = useState("");
  const presets = useMemo(() => buildSchedulePresets(), []);

  useEffect(() => {
    if (open) {
      setSelectedMs(initialAtMs ?? minScheduledAtMs());
      setErrorMsg("");
    }
  }, [initialAtMs, open]);

  const handleConfirm = () => {
    const check = validateScheduledAtMs(selectedMs);
    if (!check.valid || selectedMs === null) {
      setErrorMsg(check.reason);
      return;
    }
    setErrorMsg("");
    onConfirm(selectedMs);
    onOpenChange(false);
  };

  return (
    <ContainerDialog
      open={open}
      onOpenChange={nextOpen => {
        if (!nextOpen) setErrorMsg("");
        onOpenChange(nextOpen);
      }}
      title="定时发送"
      description="可设置当前时间起未来 24 小时内的发送时间"
      closeOnBackdropClick={false}
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" size="sm" onClick={handleConfirm}>
            确定
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        {/* 用户要求触发器顶部的标题不触发日期时间组件（使用 span 而非 label 转发点击或聚焦） */}
        <span className="text-[length:var(--control-font-size-sm,12px)] font-medium text-fg">发送时间</span>
        <DateTimePicker
          mode="datetime"
          size="md"
          ariaLabel="发送时间"
          value={selectedMs}
          minMs={minScheduledAtMs()}
          maxMs={maxScheduledAtMs()}
          presets={presets}
          invalid={Boolean(errorMsg)}
          onChange={nextMs => {
            setSelectedMs(nextMs);
            if (errorMsg) setErrorMsg("");
          }}
        />
        {errorMsg ? (
          <p role="alert" className="m-0 text-[length:var(--menu-description-font-size,11px)] text-danger-text">
            {errorMsg}
          </p>
        ) : null}
      </div>
    </ContainerDialog>
  );
}

function formatDateTimeCompact(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export interface ScheduledMessagesListBarProps {
  readonly items: readonly ScheduledMessageItem[];
  readonly disabled?: boolean;
  /** 嵌入 `.composer-context` 统一面板时采用无套盒平铺行样式（Q-01） */
  readonly embedded?: boolean;
  readonly onEditScheduled?: (item: ScheduledMessageItem) => void;
  readonly onCancelScheduled?: (itemId: string) => void;
  readonly className?: string;
}

/** 输入框上方定时消息列表（在 `.composer-context` 内无边框无缝叠合，与排队消息统一 `⋯` 展开编辑/删除）。 */
export function ScheduledMessagesListBar({
  items,
  disabled = false,
  embedded = false,
  onEditScheduled,
  onCancelScheduled,
  className,
}: ScheduledMessagesListBarProps) {
  if (items.length === 0) return null;

  return (
    <section
      data-role="scheduled-messages-bar"
      role="list"
      aria-label="当前会话定时消息"
      className={cn(
        "scheduled-area scheduled-messages flex w-full min-w-0 flex-col text-fg",
        embedded ? "border-0 bg-transparent p-0" : "rounded-[12px] border border-line bg-control overflow-hidden",
        className,
      )}
    >
      {items.map((item, idx) => {
        const statusLabel = item.status === "running" ? "发送中" : item.status === "error" ? "发送失败" : item.status === "unknown" ? "结果待确认" : "";
        const menuItems: PopoverMenuItem[] = [
          ...(onEditScheduled
            ? [
                {
                  id: "edit",
                  label: "编辑消息",
                  icon: <Icon name="edit" size={14} />,
                  disabled: disabled || item.canEdit === false,
                  onSelect: () => onEditScheduled(item),
                },
              ]
            : []),
          ...(onCancelScheduled
            ? [
                {
                  id: "delete",
                  label: "删除消息",
                  icon: <Icon name="trash" size={14} />,
                  danger: true,
                  disabled,
                  onSelect: () => onCancelScheduled(item.id),
                },
              ]
            : []),
        ];

        return (
          <div
            key={item.id}
            role="listitem"
            data-role="scheduled-message-row"
            className={cn(
              "scheduled-message-row flex min-h-[34px] max-[760px]:min-h-[36px] min-w-0 items-center justify-between gap-2 pr-[7px] pl-[10px] py-1 text-[length:var(--font-size,14px)]",
              (idx > 0 || embedded) && "shadow-[inset_0_1px_var(--line)]",
            )}
          >
            <div className="scheduled-message-info flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
              {/* 对齐 6072e9be6 conversation.css:1123：定时消息列表时钟图标固定 16px。 */}
              <Icon name="clock" size={16} className="shrink-0 text-muted" />
              <span className="scheduled-message-time shrink-0 text-[0.78571rem] font-medium tabular-nums whitespace-nowrap text-fg">
                {formatDateTimeCompact(item.scheduledAtMs)}
              </span>
              <span className="min-w-0 flex-1 truncate text-muted">{item.prompt}</span>
              {statusLabel ? (
                <span
                  className={cn(
                    "shrink-0 text-[0.78571rem]",
                    item.status === "error" ? "text-danger-text" : item.status === "unknown" ? "text-warning-text" : "text-muted",
                  )}
                >
                  {statusLabel}
                </span>
              ) : null}
            </div>

            {menuItems.length > 0 ? (
              <div className="scheduled-message-actions flex shrink-0 items-center gap-0.5">
                <PopoverMenu
                  items={menuItems}
                  side="top"
                  align="end"
                  menuWidth={112}
                  popupAutoWidth
                  trigger={
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label="定时消息操作"
                      className="queued-menu-button elves-focus-ring inline-grid h-7 w-7 max-[760px]:h-8 max-[760px]:w-8 cursor-pointer place-items-center rounded-[7px] border-0 bg-transparent text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Icon name="moreHorizontal" size={16} />
                    </button>
                  }
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/* ---------- 2. /goal 会话目标状态栏 ---------- */

export interface GoalStatusBarProps {
  readonly goal: ActiveGoalSnapshot | null | undefined;
  readonly disabled?: boolean;
  /** 嵌入 `.composer-context` 统一面板时采用无套盒平铺条样式（Q-01） */
  readonly embedded?: boolean;
  readonly onPause?: () => void;
  readonly onResume?: () => void;
  readonly onEdit?: () => void;
  readonly onCancel?: () => void;
  readonly className?: string;
}

export function GoalStatusBar({ goal, disabled = false, embedded = false, onPause, onResume, onEdit, onCancel, className }: GoalStatusBarProps) {
  if (!goal) return null;
  const statusText =
    goal.status === "running" ? "目标推进中" : goal.status === "paused" ? "目标已暂停" : goal.status === "completed" ? "目标已完成" : "目标已取消";

  return (
    <section
      data-role="goal-status-bar"
      data-goal-status={goal.status}
      aria-label="持续目标状态"
      className={cn(
        "goal-area goal-status flex min-h-[34px] max-[760px]:min-h-[36px] w-full flex-wrap items-center justify-between gap-2 pr-[7px] pl-[10px] py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg",
        embedded ? "shadow-[inset_0_1px_var(--line)]" : "rounded-[10px] border border-line bg-control",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {goal.status === "running" ? <Spinner size={13} data-icon="sessionActive" /> : <Icon name="target" size={14} className="shrink-0 text-accent-text" />}
        <span className="shrink-0 font-semibold text-fg">{statusText}</span>
        <span className="min-w-0 flex-1 truncate text-muted">{goal.title || goal.prompt}</span>
        {typeof goal.iterationCount === "number" && goal.iterationCount > 0 ? (
          <span className="shrink-0 text-[0.78571rem] tabular-nums text-muted">第 {goal.iterationCount} 轮</span>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {goal.status === "running" && onPause ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onPause}>
            暂停
          </Button>
        ) : null}
        {goal.status === "paused" && onResume ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onResume}>
            继续
          </Button>
        ) : null}
        {onEdit && (goal.status === "running" || goal.status === "paused") ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onEdit}>
            编辑目标
          </Button>
        ) : null}
        {onCancel && (goal.status === "running" || goal.status === "paused") ? (
          <Button variant="text" size="sm" compact disabled={disabled} onClick={onCancel}>
            结束
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/* ---------- 3. 提示词优化纯 ✨️ 按钮 + 右键 600px 设置 Dialog（C-13） ---------- */

export interface PromptOptimizationControlsProps {
  readonly state: PromptOptimizationState;
  readonly disabled?: boolean;
  readonly hasPromptText?: boolean;
  readonly instances?: readonly NewChatInstanceOption[];
  readonly models?: readonly ComposerModelCapability[];
  readonly defaultSystemPrompt?: string;
  readonly onTrigger?: () => void;
  readonly onCancel?: () => void;
  readonly onUndo?: () => void;
  readonly onUpdateSettings?: (patch: Partial<PromptOptimizationSettings>) => void;
  readonly onSaveSettings?: (settings: PromptOptimizationSettings) => void | Promise<void>;
}

/**
 * 过滤提示词优化可选的会话实例列表：
 * - 用户要求提示词优化仅开放 Codex 与 API 接入模式的 Claude 实例；
 * - Claude 账号登录方式（connectionMode !== "api"）与 Antigravity 一律禁用且不出现在实例选择下拉中。
 */
export function filterPromptOptimizationInstances(instances: readonly NewChatInstanceOption[]): NewChatInstanceOption[] {
  return instances.filter(item => item.backend === "codex" || (item.backend === "claude" && item.connectionMode === "api"));
}

/**
 * 提示词优化入口与右键 600px 设置弹窗（C-13，对齐 conversation.css:236-274 与 prompt-optimization.js）：
 * - 用户要求提示词优化在普通、加载和完成状态均固定显示彩色 `✨️`（24×28px 无文字按钮），加载态脉冲、完成态淡绿色底；
 * - 用户确认右键设置弹窗效果稿：600px 宽、最大 760px 高；上方 2×2 四个 Select（会话实例 / 模型 / 思考深度 / 优化风格）+
 *   跨整行非交互 `<div>` 上下文开关行（点击标题和说明文字不误触右侧 Switch）+ 系统提示词 textarea + 恢复默认 / 取消 / 保存。
 */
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
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<PromptOptimizationSettings>(() => ({
    instanceId: state.settings?.instanceId ?? eligibleInstances[0]?.id ?? "",
    model: state.settings?.model ?? "",
    reasoningEffort: state.settings?.reasoningEffort ?? "",
    style: state.settings?.style ?? "concise",
    includeRecentContext: Boolean(state.settings?.includeRecentContext),
    systemPrompt: state.settings?.systemPrompt ?? defaultSystemPrompt,
  }));

  useEffect(() => {
    if (!settingsOpen) return;
    setDraft({
      instanceId: state.settings?.instanceId ?? eligibleInstances[0]?.id ?? "",
      model: state.settings?.model ?? "",
      reasoningEffort: state.settings?.reasoningEffort ?? "",
      style: state.settings?.style ?? "concise",
      includeRecentContext: Boolean(state.settings?.includeRecentContext),
      systemPrompt: state.settings?.systemPrompt ?? defaultSystemPrompt,
    });
  }, [defaultSystemPrompt, eligibleInstances, settingsOpen, state.settings]);

  const isLoading = state.status === "loading";
  const canUndo = state.status === "applied" && state.canUndo !== false && Boolean(onUndo);
  const buttonState = isLoading ? "loading" : canUndo ? "optimized" : "idle";
  const canOpenSettings = Boolean(onSaveSettings || onUpdateSettings);

  const selectedModelCap = useMemo(() => models.find(m => m.id === draft.model) ?? null, [draft.model, models]);
  const effortOptions = useMemo(() => resolveComposerReasoningEffortOptions(selectedModelCap), [selectedModelCap]);
  const selectedInstanceEligible = useMemo(() => {
    const matched = eligibleInstances.find(inst => inst.id === draft.instanceId);
    return Boolean(matched && !matched.disabled && matched.ready !== false);
  }, [draft.instanceId, eligibleInstances]);
  const instanceSelectOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string; icon?: ReactNode; disabled?: boolean }> = eligibleInstances.map(inst => ({
      value: inst.id,
      label: inst.label,
      icon: <Icon name={inst.backend} size="1em" />,
      disabled: inst.disabled || inst.ready === false,
    }));
    if (draft.instanceId && !opts.some(opt => opt.value === draft.instanceId)) {
      const known = instances.find(inst => inst.id === draft.instanceId);
      const isClaudeAccount = known?.backend === "claude" && known.connectionMode !== "api";
      const label = known ? (isClaudeAccount ? `${known.label}（账号登录暂不支持）` : `${known.label}（暂不可用）`) : `${draft.instanceId}（暂不可用）`;
      opts.push({
        value: draft.instanceId,
        label,
        icon: known ? <Icon name={known.backend} size="1em" /> : undefined,
        disabled: true,
      });
    } else if (opts.length === 0) {
      opts.push({ value: "", label: "暂无可用实例", disabled: true });
    }
    return opts;
  }, [draft.instanceId, eligibleInstances, instances]);

  const handleSave = async () => {
    if (!selectedInstanceEligible) return;
    setSaving(true);
    try {
      if (onSaveSettings) {
        await onSaveSettings(draft);
      } else {
        onUpdateSettings?.(draft);
      }
      setSettingsOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-role="prompt-optimization-controls" className="inline-flex shrink-0 items-center">
      <button
        type="button"
        data-role="prompt-optimize-btn"
        data-state={buttonState}
        aria-busy={isLoading}
        aria-label={isLoading ? "取消提示词优化" : canUndo ? "恢复优化前原文" : "优化提示词"}
        title={isLoading ? "点击取消优化" : canUndo ? "点击恢复原文，右键打开优化设置" : "优化提示词（右键打开设置）"}
        // 对齐 6072e9be6 session-send-controller.js:895：空输入时保持按钮启用高亮（不因 !hasPromptText 置灰），仅在整体禁用态下禁用。
        disabled={disabled}
        onContextMenu={event => {
          if (!canOpenSettings) return;
          event.preventDefault();
          event.stopPropagation();
          setSettingsOpen(true);
        }}
        onClick={event => {
          event.preventDefault();
          if (isLoading) onCancel?.();
          else if (canUndo) onUndo?.();
          else if (hasPromptText) onTrigger?.();
        }}
        className={cn(
          "prompt-optimize-button elves-focus-ring grid h-7 w-6 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 p-0 text-fg select-none",
          buttonState === "optimized"
            ? "bg-[color-mix(in_srgb,var(--green)_14%,transparent)] hover:enabled:bg-[color-mix(in_srgb,var(--green)_20%,transparent)]"
            : "bg-transparent hover:enabled:bg-hover",
          buttonState === "loading" && "animate-pulse motion-reduce:animate-none",
          "disabled:cursor-not-allowed disabled:opacity-45",
        )}
      >
        {/* 对齐 6072e9be6 conversation.css:235：提示词优化 ✨️ 固定 16px 字号。 */}
        <span aria-hidden="true" className="prompt-optimize-emoji text-[16px] leading-none">
          {PROMPT_OPTIMIZATION_EMOJI}
        </span>
      </button>

      {canOpenSettings ? (
        <ContainerDialog
          open={settingsOpen}
          onOpenChange={setSettingsOpen}
          title="提示词优化设置"
          className="prompt-optimization-settings w-[min(600px,calc(100vw-40px))] max-h-[min(760px,calc(100dvh-40px))]"
          footer={
            <>
              <Button variant="ghost" size="md" disabled={saving} onClick={() => setSettingsOpen(false)}>
                取消
              </Button>
              <Button variant="primary" size="md" loading={saving} disabled={!selectedInstanceEligible} onClick={() => void handleSave()}>
                保存
              </Button>
            </>
          }
        >
          <div data-role="prompt-optimization-settings-dialog" className="flex flex-col gap-3.5">
            {/* 上方 2×2 四个 Select（会话实例 / 模型 / 思考深度 / 优化风格） */}
            <div className="prompt-optimization-settings-grid grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
              <div className="prompt-optimization-settings-field flex min-w-0 flex-col gap-[7px]">
                <span className="text-[0.857143rem] text-muted">会话实例</span>
                <Select
                  ariaLabel="优化会话实例"
                  width="full"
                  size="md"
                  searchMode="off"
                  value={draft.instanceId}
                  onValueChange={val => setDraft(prev => ({ ...prev, instanceId: val }))}
                  options={instanceSelectOptions}
                />
              </div>

              <div className="prompt-optimization-settings-field flex min-w-0 flex-col gap-[7px]">
                <span className="text-[0.857143rem] text-muted">模型</span>
                <Select
                  ariaLabel="优化模型"
                  width="full"
                  size="md"
                  searchMode="on"
                  searchPlaceholder="搜索或选择模型"
                  value={draft.model}
                  onValueChange={val => setDraft(prev => ({ ...prev, model: val }))}
                  options={
                    models.length > 0
                      ? models
                          .filter(m => m.hidden !== true)
                          .map(m => ({
                            value: m.id,
                            label: m.displayName || m.id,
                            description: m.displayName && m.displayName !== m.id ? m.id : undefined,
                          }))
                      : [{ value: draft.model || "", label: draft.model || "沿用默认模型" }]
                  }
                />
              </div>

              <div className="prompt-optimization-settings-field flex min-w-0 flex-col gap-[7px]">
                <span className="text-[0.857143rem] text-muted">{REASONING_EFFORT_FIELD_LABEL}</span>
                <Select
                  ariaLabel={`优化${REASONING_EFFORT_FIELD_LABEL}`}
                  width="full"
                  size="md"
                  searchMode="off"
                  disabled={effortOptions.length === 0}
                  value={draft.reasoningEffort}
                  onValueChange={val => setDraft(prev => ({ ...prev, reasoningEffort: val }))}
                  options={
                    effortOptions.length > 0
                      ? effortOptions.map(opt => ({ value: opt.value, label: opt.label }))
                      : [{ value: draft.reasoningEffort || "", label: "默认" }]
                  }
                />
              </div>

              <div className="prompt-optimization-settings-field flex min-w-0 flex-col gap-[7px]">
                <span className="text-[0.857143rem] text-muted">优化风格</span>
                <Select
                  ariaLabel="优化风格"
                  width="full"
                  size="md"
                  searchMode="off"
                  value={draft.style}
                  onValueChange={val => setDraft(prev => ({ ...prev, style: val as PromptOptimizationStyle }))}
                  options={PROMPT_OPTIMIZATION_STYLES.map(s => ({ value: s.value, label: s.label }))}
                />
              </div>

              {/* 用户要求跨整行开关行使用非交互 div，点击标题与说明文字绝不误触右侧 Switch */}
              <div className="prompt-optimization-context-row col-span-full mt-0.5 flex min-h-[36px] items-center justify-between gap-3 border-t border-line/70 pt-1.5">
                <div className="prompt-optimization-context-copy inline-flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1.5 cursor-default select-none">
                  <span className="prompt-optimization-context-title text-[length:var(--control-font-size-md,13px)] text-fg">结合近期对话上下文</span>
                  <span className="prompt-optimization-context-hint text-[length:var(--control-font-size-sm,12px)] text-muted">
                    携带本会话近期消息辅助补全意图
                  </span>
                </div>
                <Switch
                  aria-label="结合近期对话上下文"
                  checked={draft.includeRecentContext}
                  onCheckedChange={checked => setDraft(prev => ({ ...prev, includeRecentContext: checked }))}
                />
              </div>
            </div>

            <div className="prompt-optimization-settings-prompt flex flex-col">
              <div className="prompt-optimization-prompt-heading mb-[7px] flex min-h-[32px] items-center justify-between gap-3 text-[0.857143rem] text-muted">
                <span>系统提示词</span>
                <button
                  type="button"
                  onClick={() => setDraft(prev => ({ ...prev, systemPrompt: defaultSystemPrompt }))}
                  className="elves-focus-ring cursor-pointer border-0 bg-transparent p-0 text-[length:var(--control-font-size-sm,12px)] text-muted hover:text-fg"
                >
                  恢复默认
                </button>
              </div>
              <textarea
                aria-label="提示词优化系统提示词"
                value={draft.systemPrompt ?? ""}
                onChange={event => setDraft(prev => ({ ...prev, systemPrompt: event.target.value }))}
                className="elves-focus-ring block min-h-[210px] max-h-[45dvh] w-full resize-y rounded-[10px] border border-line bg-composer px-3 py-2.5 font-mono text-[0.857143rem] leading-[1.65] text-fg outline-none"
              />
            </div>
          </div>
        </ContainerDialog>
      ) : null}
    </div>
  );
}

/* ---------- 4. Fast 纯闪电 SVG 开关（C-13：28×28px + #3b82f6 + fast-flow 动效 + -6px 贴模型钮） ---------- */

export interface FastModeToggleProps {
  readonly enabled: boolean;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly reason?: string;
  readonly onToggle: (nextEnabled: boolean) => void;
}

/**
 * 输入区 Fast 闪电按钮（C-13，对齐 conversation.css:324-342 与 workspace-app.css:407-446）：
 * - 28×28px（手机 32×36px）纯闪电图标按钮，关闭态空心 muted，开启态（`aria-pressed="true"`）经 `.fast-bolt::after` 驱动 2s 1.5 遍蓝色流光；
 * - 桌面端工具栏内通过 `.fast-button + .model-button` 负外边距 `-6px` 紧贴模型名称左侧（手机归零避免重叠）。
 */
export function FastModeToggle({ enabled, loading = false, disabled = false, reason, onToggle }: FastModeToggleProps) {
  return (
    <button
      type="button"
      data-role="composer-fast-toggle"
      aria-pressed={enabled}
      aria-busy={loading}
      aria-label={enabled ? "关闭本会话 Fast" : "开启本会话 Fast"}
      title={reason || (enabled ? "Fast 模式已开启" : "开启本会话 Fast")}
      disabled={disabled || loading}
      onClick={() => onToggle(!enabled)}
      className={cn(
        "fast-button elves-focus-ring grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted select-none",
        "hover:enabled:bg-composer-hover disabled:cursor-not-allowed disabled:opacity-45",
        "max-[760px]:h-9 max-[760px]:w-8 [&+.model-button]:-ml-1.5 max-[760px]:[&+.model-button]:ml-0",
      )}
    >
      <span className="fast-bolt relative block h-[18px] w-[18px]" aria-hidden="true">
        <Icon name="fastLightning" size={18} className="block h-full w-full" />
      </span>
    </button>
  );
}

function formatResetTime(resetAtMs: number | null): string {
  if (!resetAtMs || !Number.isFinite(resetAtMs)) return "—";
  const diffMin = Math.max(0, Math.round((resetAtMs - Date.now()) / 60_000));
  if (diffMin < 60) return `${diffMin} 分钟后重置`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分后重置` : `${hours} 小时后重置`;
}

export interface InstanceQuotaIndicatorProps {
  readonly quota: InstanceQuotaSummary | null | undefined;
  readonly className?: string;
}

/** Claude / Antigravity 5h/7d 额度条与固定 320px 详情弹层（独立复用入口）。 */
export function InstanceQuotaIndicator({ quota, className }: InstanceQuotaIndicatorProps) {
  const sortedGroups = useMemo(() => sortAntigravityQuotaGroups(quota?.groups), [quota?.groups]);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(() => sortedGroups[0]?.id ?? "gemini");

  if (!quota) return null;

  const activeGroup = sortedGroups.find(g => g.id === selectedGroupId) ?? sortedGroups[0] ?? null;
  const windows = activeGroup ? activeGroup.windows : (quota.windows ?? []);
  if (windows.length === 0 && !quota.accountEmail && !quota.subscriptionLabel) return null;

  const compactLabel = windows.map(w => `${w.short} ${w.remainingPercent}%`).join(" ");

  return (
    <PopoverRoot>
      <PopoverTrigger
        data-role="instance-quota-trigger"
        aria-label={`查看 ${quota.backend === "antigravity" ? "Antigravity" : "Claude"} 5h/7d 额度详情`}
        className={cn(
          "elves-focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[8px] border border-transparent bg-transparent px-2",
          "text-[length:var(--menu-description-font-size,11px)] tabular-nums text-fg select-none hover:bg-hover",
          className,
        )}
      >
        <span>{compactLabel || "额度"}</span>
      </PopoverTrigger>

      <PopoverContent side="top" align="end" data-role="instance-quota-popover" className="w-[320px] max-w-[calc(100vw-16px)] p-[14px]">
        <div className="flex flex-col gap-2.5 text-[length:var(--control-font-size-sm,12px)]">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-medium text-fg">{quota.accountEmail || (quota.backend === "antigravity" ? "Antigravity 额度" : "Claude 额度")}</span>
            {quota.subscriptionLabel ? (
              <Badge variant="accent" size="sm">
                {quota.subscriptionLabel}
              </Badge>
            ) : null}
          </div>

          {sortedGroups.length > 1 ? (
            <Segmented
              size="sm"
              value={activeGroup?.id ?? sortedGroups[0]!.id}
              onValueChange={val => setSelectedGroupId(val)}
              options={sortedGroups.map(g => ({ value: g.id, label: g.label }))}
            />
          ) : null}

          <div className="flex flex-col gap-3">
            {windows.map(win => (
              <div key={win.key} className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-[length:var(--menu-description-font-size,11px)] tabular-nums">
                  <span className="font-medium text-fg">{win.label}窗口</span>
                  <span className="text-muted">
                    剩余 {win.remainingPercent}% · {formatResetTime(win.resetAtMs)}
                  </span>
                </div>
                <div className="h-[3px] w-full overflow-hidden rounded-[2px] bg-[color-mix(in_srgb,var(--text)_18%,transparent)]">
                  <div
                    className="h-full bg-[color-mix(in_srgb,var(--text)_70%,transparent)] transition-[width] duration-150"
                    style={{ width: `${Math.min(100, Math.max(0, win.remainingPercent))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </PopoverContent>
    </PopoverRoot>
  );
}
