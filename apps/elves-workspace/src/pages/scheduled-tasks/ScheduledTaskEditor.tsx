import { Badge, Button, DateTimePicker, Icon, Input, Segmented, Select, type SelectOption, Spinner, Textarea, cn } from "@elves/ui";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef } from "react";
import { utf8ByteLength } from "../../../../../assets/harness/core/object-capabilities.js";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { ScheduledBrandIcon } from "./ScheduledBrandIcon";
import {
  SCHEDULED_CRON_PRESETS,
  SCHEDULED_HOUR_OPTIONS,
  SCHEDULED_INTERVAL_UNITS,
  SCHEDULED_MAX_NAME_BYTES,
  SCHEDULED_MAX_PROMPT_BYTES,
  SCHEDULED_MINUTE_OPTIONS,
  SCHEDULED_MODE_OPTIONS,
  SCHEDULED_NO_PROJECT_LABEL,
  SCHEDULED_THINKING_DEPTH_FIELD_LABEL,
  SCHEDULED_WEEKDAYS,
  type ScheduledDateTimePreset,
  type ScheduledInstanceItem,
  type ScheduledIntervalUnit,
  type ScheduledModelItem,
  type ScheduledPreviewResult,
  type ScheduledScheduleMode,
  type ScheduledTaskDraft,
  type ScheduledTaskRecord,
  type ScheduledTaskValidationErrors,
  type ScheduledTaskValidationField,
  type ScheduledThinkingDepthOption,
  type ScheduledWorkspaceProject,
  buildFriendlyCronExpression,
  buildWorkspaceProjectSelectOptions,
  collectRecentRuns,
  detectAntigravityGoalError,
  extractBackendFromInstanceId,
  formatDateTimeMinute,
  formatRelativeTime,
  formatRunSourceLabel,
  formatScheduleCadence,
  getModelOptionId,
  getModelOptionLabel,
  normalizeWeekdays,
  parsePositiveIntegerMinutes,
  resolveLocalTimezone,
} from "./scheduledTasksModel";

export interface ScheduledTaskEditorProps {
  editingTask: ScheduledTaskRecord | null;
  draft: ScheduledTaskDraft;
  instances: ReadonlyArray<ScheduledInstanceItem>;
  availableInstanceIds: ReadonlySet<string>;
  models: ReadonlyArray<ScheduledModelItem>;
  loadingModels: boolean;
  thinkingDepthOptions: ReadonlyArray<ScheduledThinkingDepthOption>;
  unavailableThinkingDepthLabel: string;
  projects: ReadonlyArray<ScheduledWorkspaceProject>;
  dateTimePresets: ReadonlyArray<ScheduledDateTimePreset>;
  preview: ScheduledPreviewResult;
  scheduleForPreviewSummary: ScheduledTaskRecord["schedule"];
  errors: ScheduledTaskValidationErrors;
  focusFieldToken: { field: ScheduledTaskValidationField; seq: number } | null;
  statusMessage: string;
  statusError: boolean;
  saving: boolean;
  focusTimeReason: string;
  onPatchDraft: (patch: Partial<ScheduledTaskDraft>) => void;
  onSelectInstance: (instanceId: string) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThinkingDepth: (effort: string) => void;
  onBack: () => void;
  onSave: () => void;
  onOpenThread: (threadId: string) => void;
}

interface EditorFieldProps {
  label: string;
  htmlFor?: string;
  meta?: ReactNode;
  hint?: ReactNode;
  error?: string;
  className?: string;
  children: ReactNode;
}

function EditorField({ label, htmlFor, meta, hint, error, className, children }: EditorFieldProps) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="text-[0.8rem] font-medium text-fg">
            {label}
          </label>
        ) : (
          <span className="text-[0.8rem] font-medium text-fg">{label}</span>
        )}
        {meta ?? null}
      </div>
      {children}
      {hint ? <small className="text-[0.76rem] leading-[1.5] text-muted">{hint}</small> : null}
      {error ? (
        <small role="alert" className="break-words text-[0.78rem] leading-[1.45] text-danger">
          {error}
        </small>
      ) : null}
    </div>
  );
}

interface TaskContentCardProps {
  draft: ScheduledTaskDraft;
  errors: ScheduledTaskValidationErrors;
  saving: boolean;
  nameInputRef: RefObject<HTMLInputElement | null>;
  promptInputRef: RefObject<HTMLTextAreaElement | null>;
  onPatchDraft: (patch: Partial<ScheduledTaskDraft>) => void;
}

function TaskContentCard({ draft, errors, saving, nameInputRef, promptInputRef, onPatchDraft }: TaskContentCardProps) {
  const nameBytes = utf8ByteLength(draft.name.trim());
  const promptBytes = utf8ByteLength(draft.prompt);
  const backend = extractBackendFromInstanceId(draft.instanceId);
  const liveNameError = errors.name || (nameBytes > SCHEDULED_MAX_NAME_BYTES ? `任务名称超过 ${SCHEDULED_MAX_NAME_BYTES} 字节上限` : "");
  const liveAgyError = detectAntigravityGoalError(backend, draft.prompt);
  const livePromptError = errors.prompt || (promptBytes > SCHEDULED_MAX_PROMPT_BYTES ? "执行提示超过 128 KiB 上限" : liveAgyError);

  return (
    <section data-workspace-surface="card" className="flex flex-col gap-3.5 rounded-[var(--radius-popup,12px)] border border-line bg-card px-5 py-[18px]">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h3 className="m-0 text-[0.95rem] font-semibold leading-[1.35] text-fg">任务内容</h3>
        <span className="text-[0.78rem] leading-[1.45] text-muted">每次到达触发时刻时自动创建新会话并发送此提示</span>
      </div>

      <EditorField
        label="任务名称"
        htmlFor="scheduled-task-name"
        meta={
          <span
            data-testid="scheduled-name-counter"
            className={cn("text-[0.75rem] tabular-nums whitespace-nowrap", nameBytes > SCHEDULED_MAX_NAME_BYTES ? "font-semibold text-danger" : "text-muted")}
          >
            {nameBytes} / {SCHEDULED_MAX_NAME_BYTES} B
          </span>
        }
        error={liveNameError}
      >
        <Input
          ref={nameInputRef}
          id="scheduled-task-name"
          type="text"
          widthPreset="full"
          size="md"
          invalid={Boolean(liveNameError)}
          disabled={saving}
          value={draft.name}
          placeholder="例如：每日检查 CI 与发布状态"
          aria-label="任务名称"
          onChange={event => onPatchDraft({ name: event.target.value })}
        />
      </EditorField>

      <EditorField
        label="执行提示"
        htmlFor="scheduled-task-prompt"
        meta={
          <span
            data-testid="scheduled-prompt-counter"
            className={cn(
              "text-[0.75rem] tabular-nums whitespace-nowrap",
              promptBytes > SCHEDULED_MAX_PROMPT_BYTES ? "font-semibold text-danger" : "text-muted",
            )}
          >
            {formatByteSize(promptBytes, { units: ["B", "KiB"] })} / 128 KiB
          </span>
        }
        hint={backend === "antigravity" ? "Antigravity 定时任务会创建全新会话，不支持 /goal pause、resume、clear、edit 等控制子命令。" : undefined}
        error={livePromptError}
      >
        <Textarea
          ref={promptInputRef}
          id="scheduled-task-prompt"
          rows={10}
          invalid={Boolean(livePromptError)}
          disabled={saving}
          value={draft.prompt}
          placeholder="输入每次执行时发送给模型的完整提示词，支持多行指令与检查清单…"
          aria-label="执行提示"
          className="min-h-[220px]"
          onChange={event => onPatchDraft({ prompt: event.target.value })}
        />
      </EditorField>
    </section>
  );
}

interface RecentRunsCardProps {
  task: ScheduledTaskRecord;
  onOpenThread: (threadId: string) => void;
}

function RecentRunsCard({ task, onOpenThread }: RecentRunsCardProps) {
  const runs = useMemo(() => collectRecentRuns(task), [task]);

  return (
    <section
      data-testid="scheduled-history-card"
      data-workspace-surface="card"
      className="flex flex-col gap-3.5 rounded-[var(--radius-popup,12px)] border border-line bg-card px-5 py-[18px]"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <h3 className="m-0 text-[0.95rem] font-semibold leading-[1.35] text-fg">最近运行记录</h3>
        <span className="text-[0.78rem] leading-[1.45] text-muted">保留最近 5 次执行记录</span>
      </div>

      {runs.length === 0 ? (
        <p className="m-0 text-[0.8rem] text-muted">该任务尚未运行过，执行后将自动记录最近 5 次结果。</p>
      ) : (
        <div className="flex flex-col gap-2">
          {runs.map((record, index) => {
            const isOk = record.status === "success";
            return (
              <div
                key={`${record.atMs}-${record.threadId ?? index}`}
                data-workspace-surface="subtle"
                className="flex items-start justify-between gap-2.5 rounded-[9px] border border-[color-mix(in_srgb,var(--line)_80%,transparent)] bg-[color-mix(in_srgb,var(--bg)_65%,var(--side))] px-3 py-2.5"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2 text-[0.78rem] tabular-nums">
                    <Badge variant={isOk ? "success" : "danger"} size="sm" dot>
                      {isOk ? "成功" : "失败"}
                    </Badge>
                    <span className="font-medium text-fg">{formatDateTimeMinute(record.atMs)}</span>
                    <span className="text-muted">{formatRunSourceLabel(record.source)}</span>
                  </div>
                  {record.error ? <p className="m-0 break-words text-[0.76rem] leading-[1.45] text-danger">{record.error}</p> : null}
                </div>

                {record.threadId ? (
                  <Button
                    variant="text"
                    size="sm"
                    leadingIcon={<Icon name="externalLink" size="1em" />}
                    aria-label="跳转到该次运行的会话"
                    className="shrink-0"
                    onClick={() => onOpenThread(record.threadId!)}
                  >
                    查看会话
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

interface ExecutionTargetCardProps {
  draft: ScheduledTaskDraft;
  instances: ReadonlyArray<ScheduledInstanceItem>;
  availableInstanceIds: ReadonlySet<string>;
  models: ReadonlyArray<ScheduledModelItem>;
  loadingModels: boolean;
  thinkingDepthOptions: ReadonlyArray<ScheduledThinkingDepthOption>;
  unavailableThinkingDepthLabel: string;
  projects: ReadonlyArray<ScheduledWorkspaceProject>;
  errors: ScheduledTaskValidationErrors;
  saving: boolean;
  instanceSelectRef: RefObject<HTMLButtonElement | null>;
  modelSelectRef: RefObject<HTMLButtonElement | null>;
  effortSelectRef: RefObject<HTMLButtonElement | null>;
  onSelectInstance: (instanceId: string) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThinkingDepth: (effort: string) => void;
  onSelectProject: (projectId: string) => void;
}

function ExecutionTargetCard({
  draft,
  instances,
  availableInstanceIds,
  models,
  loadingModels,
  thinkingDepthOptions,
  unavailableThinkingDepthLabel,
  projects,
  errors,
  saving,
  instanceSelectRef,
  modelSelectRef,
  effortSelectRef,
  onSelectInstance,
  onSelectModel,
  onSelectThinkingDepth,
  onSelectProject,
}: ExecutionTargetCardProps) {
  const backend = extractBackendFromInstanceId(draft.instanceId);
  const selectedInstanceUnavailable = Boolean(draft.instanceId) && !availableInstanceIds.has(draft.instanceId);
  const hasValidInstance = Boolean(draft.instanceId) && !selectedInstanceUnavailable;

  const instanceOptions = useMemo<SelectOption<string>[]>(() => {
    const enabled = instances
      .filter(item => availableInstanceIds.has(item.id))
      .map<SelectOption<string>>(item => ({
        value: item.id,
        label: item.label,
        icon: <ScheduledBrandIcon backend={item.backend} size="1em" />,
      }));

    if (selectedInstanceUnavailable) {
      const matched = instances.find(item => item.id === draft.instanceId);
      enabled.push({
        value: draft.instanceId,
        label: `${matched?.label || draft.instanceId}（当前不可用）`,
        icon: <ScheduledBrandIcon backend={matched?.backend || backend} size="1em" />,
      });
    }
    return enabled;
  }, [availableInstanceIds, backend, draft.instanceId, instances, selectedInstanceUnavailable]);

  const modelOptions = useMemo<SelectOption<string>[]>(() => {
    if (!hasValidInstance) return [];
    const items: SelectOption<string>[] = [];
    for (const row of models) {
      if (row.hiddenByInstance === true) continue;
      const value = getModelOptionId(row);
      const label = getModelOptionLabel(row);
      if (!value || !label) continue;
      items.push({ value, label, ...(row.description ? { description: row.description } : {}) });
    }
    return items;
  }, [hasValidInstance, models]);

  const effortSelectOptions = useMemo<SelectOption<string>[]>(() => {
    if (!hasValidInstance || !draft.model) return [{ value: "", label: "默认" }];
    return thinkingDepthOptions.map(option => ({ value: option.value, label: option.label, disabled: option.disabled }));
  }, [draft.model, hasValidInstance, thinkingDepthOptions]);

  const projectSelectOptions = useMemo<SelectOption<string>[]>(() => {
    return buildWorkspaceProjectSelectOptions(projects, draft.projectId).map(option => ({
      value: option.value,
      label: option.label,
      description: option.description,
      searchLabelOnly: true,
      // 用户要求：「不在项目中工作」固定在项目下拉列表顶部，不随搜索过滤消失、不随列表滚动滚走，且不计入 9 项自动搜索阈值统计。
      ...(option.isNoProject ? { pinned: true, excludeFromSearchThreshold: true } : {}),
      icon: option.isNoProject ? <Icon name="close" size="1em" className="text-muted" /> : <Icon name="folder" size="1em" className="text-muted" />,
    }));
  }, [draft.projectId, projects]);

  const targetNotice = selectedInstanceUnavailable
    ? "该任务绑定的会话实例当前未启用或不可用，请重新启用该实例或切换为其他可用实例。"
    : unavailableThinkingDepthLabel
      ? `该任务原保存的思考深度「${unavailableThinkingDepthLabel}」当前不可用，请切换为其他可用档位后再保存。`
      : errors.instanceId || errors.model || errors.reasoningEffort || "";

  const modelDisabled = !hasValidInstance || loadingModels || modelOptions.length === 0;
  const effortDisabled = !hasValidInstance || modelDisabled || !draft.model || effortSelectOptions.length === 0;

  return (
    <section data-workspace-surface="card" className="flex flex-col gap-3.5 rounded-[var(--radius-popup,12px)] border border-line bg-card px-5 py-[18px]">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h3 className="m-0 text-[0.95rem] font-semibold leading-[1.35] text-fg">执行目标</h3>
        <span className="text-[0.78rem] leading-[1.45] text-muted">独立指定执行实例、工作区项目、模型与思考深度</span>
      </div>

      <div className="grid grid-cols-2 gap-3.5 max-md:grid-cols-1">
        <EditorField label="会话实例" htmlFor="scheduled-task-instance">
          <Select
            ref={instanceSelectRef}
            id="scheduled-task-instance"
            width="full"
            size="md"
            allowEmpty
            disabled={saving || instanceOptions.length === 0}
            invalid={Boolean(errors.instanceId || selectedInstanceUnavailable)}
            options={instanceOptions}
            value={draft.instanceId}
            placeholder="先选择会话实例"
            ariaLabel="选择会话实例"
            onValueChange={onSelectInstance}
          />
        </EditorField>

        <EditorField label="工作区项目" htmlFor="scheduled-task-project">
          {/* 用户要求定时任务项目菜单与新建会话项目菜单保持一致：
              1) 未绑定项目时触发器显示“不在项目中工作”（不带关闭图标），已选项目显示文件夹图标与项目名；
              2) 弹层固定 400px 宽、仅按项目名搜索（searchLabelOnly 不匹配路径），将“不在项目中工作”固定在顶部且单行省略不换行。 */}
          <Select
            id="scheduled-task-project"
            width="full"
            size="md"
            allowEmpty
            disabled={saving}
            options={projectSelectOptions}
            value={draft.projectId}
            placeholder={SCHEDULED_NO_PROJECT_LABEL}
            ariaLabel="选择工作区项目"
            searchMode="auto"
            focusSearchOnOpen
            searchLabelOnly
            searchPlaceholder="搜索项目名称"
            searchLabel="搜索工作区项目"
            emptyText="没有匹配的项目，请修改搜索条件"
            menuWidth={400}
            menuMaxWidth={400}
            popupMaxHeight={400}
            popupAutoWidth={false}
            menuClassName="project-picker-popup"
            renderValue={selected => {
              const isProjectSelected = Boolean(selected && selected.value);
              return (
                <>
                  <span className="flex min-w-0 flex-1 items-center gap-[var(--ui-control-gap-tight,6px)]">
                    {isProjectSelected ? <Icon name="folder" size="1em" className="shrink-0 text-muted" /> : null}
                    <span className={cn("min-w-0 flex-1 truncate", !isProjectSelected && "text-muted")}>
                      {isProjectSelected ? selected?.label : SCHEDULED_NO_PROJECT_LABEL}
                    </span>
                  </span>
                  <Icon name="chevronDown" size={12} className="text-muted" />
                </>
              );
            }}
            onValueChange={onSelectProject}
          />
        </EditorField>

        <EditorField label="请求模型" htmlFor="scheduled-task-model">
          <Select
            ref={modelSelectRef}
            id="scheduled-task-model"
            width="full"
            size="md"
            allowEmpty
            disabled={saving || modelDisabled}
            invalid={Boolean(errors.model)}
            options={modelOptions}
            value={hasValidInstance ? draft.model : ""}
            placeholder={hasValidInstance ? "选择请求模型" : "先选择实例"}
            ariaLabel="选择请求模型"
            searchMode="auto"
            searchPlaceholder="搜索模型"
            searchLabel="搜索请求模型"
            menuWidth="model"
            renderValue={selected => {
              if (loadingModels) {
                return (
                  <>
                    <span className="min-w-0 flex-1 truncate text-muted">等待目录…</span>
                    <Spinner size={13} className="shrink-0 text-muted" />
                  </>
                );
              }
              return (
                <>
                  <span className={cn("min-w-0 flex-1 truncate", !selected && "text-muted")}>
                    {selected?.label || (hasValidInstance ? "选择请求模型" : "先选择实例")}
                  </span>
                  <Icon name="chevronDown" size={12} className="text-muted" />
                </>
              );
            }}
            onValueChange={onSelectModel}
          />
        </EditorField>

        <EditorField label={SCHEDULED_THINKING_DEPTH_FIELD_LABEL} htmlFor="scheduled-task-thinking-depth">
          <Select
            ref={effortSelectRef}
            id="scheduled-task-thinking-depth"
            width="full"
            size="md"
            allowEmpty
            disabled={saving || effortDisabled}
            invalid={Boolean(errors.reasoningEffort || unavailableThinkingDepthLabel)}
            options={effortSelectOptions}
            value={hasValidInstance && draft.model ? draft.reasoningEffort : ""}
            placeholder="默认"
            ariaLabel={`选择${SCHEDULED_THINKING_DEPTH_FIELD_LABEL}`}
            onValueChange={onSelectThinkingDepth}
          />
        </EditorField>
      </div>

      {targetNotice ? (
        <small role="alert" className="break-words text-[0.78rem] leading-[1.45] text-danger">
          {targetNotice}
        </small>
      ) : null}
    </section>
  );
}

interface ExecutionScheduleCardProps {
  editingTask: ScheduledTaskRecord | null;
  draft: ScheduledTaskDraft;
  dateTimePresets: ReadonlyArray<ScheduledDateTimePreset>;
  preview: ScheduledPreviewResult;
  scheduleForPreviewSummary: ScheduledTaskRecord["schedule"];
  errors: ScheduledTaskValidationErrors;
  focusTimeReason: string;
  saving: boolean;
  runAtContainerRef: RefObject<HTMLDivElement | null>;
  intervalInputRef: RefObject<HTMLInputElement | null>;
  weekdaysGroupRef: RefObject<HTMLDivElement | null>;
  cronInputRef: RefObject<HTMLInputElement | null>;
  onPatchDraft: (patch: Partial<ScheduledTaskDraft>) => void;
}

function ExecutionScheduleCard({
  editingTask,
  draft,
  dateTimePresets,
  preview,
  scheduleForPreviewSummary,
  errors,
  focusTimeReason,
  saving,
  runAtContainerRef,
  intervalInputRef,
  weekdaysGroupRef,
  cronInputRef,
  onPatchDraft,
}: ExecutionScheduleCardProps) {
  const hourSelectOptions = useMemo<SelectOption<string>[]>(() => SCHEDULED_HOUR_OPTIONS.map(item => ({ value: item.value, label: item.label })), []);
  const minuteSelectOptions = useMemo<SelectOption<string>[]>(() => SCHEDULED_MINUTE_OPTIONS.map(item => ({ value: item.value, label: item.label })), []);
  const intervalUnitOptions = useMemo<SelectOption<ScheduledIntervalUnit>[]>(
    () => SCHEDULED_INTERVAL_UNITS.map(item => ({ value: item.value, label: item.label })),
    [],
  );
  const selectedWeekdaySet = useMemo(() => new Set(normalizeWeekdays(draft.weekdays)), [draft.weekdays]);

  const intervalUnit: ScheduledIntervalUnit = draft.intervalUnit ?? "minutes";
  const intervalDisplayValue = String(draft.intervalValue ?? draft.intervalMinutes ?? "");

  const usesDateTime = draft.mode === "once" || draft.mode === "interval";
  const usesClock = draft.mode === "daily" || draft.mode === "weekday" || draft.mode === "weekly";
  const timeError = errors.runAtMs || focusTimeReason;
  const nowMs = Date.now();

  const updateIntervalDraft = (nextValue: string, nextUnit: ScheduledIntervalUnit) => {
    const parsed = parsePositiveIntegerMinutes(nextValue);
    const totalMinutes = parsed != null ? parsed * (nextUnit === "hours" ? 60 : 1) : nextValue;
    onPatchDraft({
      intervalValue: nextValue,
      intervalUnit: nextUnit,
      intervalMinutes: totalMinutes,
    });
  };

  const handleModeChange = (nextMode: ScheduledScheduleMode) => {
    const previousMode = draft.mode;
    const patch: Partial<ScheduledTaskDraft> = { mode: nextMode };
    // 从友好模式切到自定义 Cron 时自动同步等效 5 段表达式，便于在原基础上微调。
    if (nextMode === "cron" && (previousMode === "daily" || previousMode === "weekday" || previousMode === "weekly")) {
      patch.cron = buildFriendlyCronExpression(previousMode, draft.hour, draft.minute, draft.weekdays);
    }
    onPatchDraft(patch);
  };

  const handleToggleWeekday = (dayValue: number) => {
    const current = normalizeWeekdays(draft.weekdays);
    // 用户要求：每周多选模式必须保持至少选中 1 天，阻止取消最后一天。
    if (current.includes(dayValue) && current.length <= 1) return;
    const next = current.includes(dayValue) ? current.filter(item => item !== dayValue) : [...current, dayValue].sort((a, b) => a - b);
    onPatchDraft({ weekdays: next });
  };

  return (
    <section data-workspace-surface="card" className="flex flex-col gap-3.5 rounded-[var(--radius-popup,12px)] border border-line bg-card px-5 py-[18px]">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h3 className="m-0 text-[0.95rem] font-semibold leading-[1.35] text-fg">执行计划</h3>
        <span className="text-[0.78rem] leading-[1.45] text-muted">按本机 IANA 时区精确计算触发时刻</span>
      </div>

      {editingTask && !draft.enabled ? (
        <small
          data-workspace-surface="subtle"
          className="rounded-[8px] border border-line bg-[color-mix(in_srgb,var(--bg)_68%,var(--side))] px-2.5 py-2 text-[0.78rem] leading-[1.45] text-muted"
        >
          当前任务处于已暂停或已结束状态，保存修改后仍保持停用；如需按计划执行请在列表开启开关。
        </small>
      ) : null}

      <Segmented<ScheduledScheduleMode>
        options={SCHEDULED_MODE_OPTIONS.map(item => ({ value: item.value, label: item.label }))}
        value={draft.mode}
        size="md"
        disabled={saving}
        ariaLabel="选择执行计划模式"
        className="grid w-full grid-cols-6 max-[1080px]:grid-cols-3 [&>button]:w-full [&>button]:min-w-0 [&>button]:px-1"
        onValueChange={handleModeChange}
      />

      {usesDateTime ? (
        /* 用户要求日期时间触发器顶部标题不触发组件，改用非交互 div 容器包裹。 */
        <EditorField label="首次执行" error={timeError}>
          <div ref={runAtContainerRef} className="w-full min-w-0">
            <DateTimePicker
              id="scheduled-task-run-at"
              mode="datetime"
              size="md"
              disabled={saving}
              invalid={Boolean(timeError)}
              value={draft.runAtMs}
              presets={dateTimePresets}
              ariaLabel="首次执行时间"
              className="w-full"
              onChange={nextMs => onPatchDraft({ runAtMs: nextMs })}
            />
          </div>
        </EditorField>
      ) : null}

      {draft.mode === "interval" ? (
        /* 用户要求：按间隔模式支持「分钟 / 小时」单位选择，整小时任务（如 120 分钟）自动回显为 2 小时并按 unit 换算为分钟提交。 */
        <EditorField label="重复间隔" htmlFor="scheduled-interval-value" error={errors.intervalMinutes}>
          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-[0.82rem] text-muted">每隔</span>
            <Input
              ref={intervalInputRef}
              id="scheduled-interval-value"
              type="number"
              inputMode="numeric"
              size="md"
              widthPreset="100"
              min={1}
              max={intervalUnit === "hours" ? 8760 : 525600}
              step={1}
              disabled={saving}
              invalid={Boolean(errors.intervalMinutes)}
              aria-label="间隔数值"
              value={intervalDisplayValue}
              onChange={event => updateIntervalDraft(event.target.value, intervalUnit)}
            />
            <Select<ScheduledIntervalUnit>
              id="scheduled-interval-unit"
              width="full"
              size="md"
              disabled={saving}
              options={intervalUnitOptions}
              value={intervalUnit}
              ariaLabel="间隔单位"
              className="min-w-0 flex-1"
              onValueChange={nextUnit => updateIntervalDraft(intervalDisplayValue, nextUnit)}
            />
          </div>
        </EditorField>
      ) : null}

      {draft.mode === "weekly" ? (
        <EditorField label="重复星期" error={errors.weekdays}>
          <div ref={weekdaysGroupRef} role="group" aria-label="选择执行星期" className="grid grid-cols-7 gap-1.5">
            {SCHEDULED_WEEKDAYS.map(day => {
              const selected = selectedWeekdaySet.has(day.value);
              return (
                <button
                  key={day.value}
                  type="button"
                  disabled={saving}
                  aria-label={day.full}
                  aria-pressed={selected}
                  onClick={() => handleToggleWeekday(day.value)}
                  className={cn(
                    "elves-focus-ring inline-flex h-[34px] items-center justify-center rounded-[8px] border p-0 text-[0.8rem] font-medium cursor-pointer select-none",
                    "transition-[background-color,border-color,color] duration-150 motion-reduce:transition-none",
                    selected
                      ? "border-accent-solid bg-[color-mix(in_srgb,var(--accent-solid,var(--primary-bg))_14%,transparent)] font-semibold text-fg"
                      : "border-line bg-composer text-muted hover:enabled:border-[color-mix(in_srgb,var(--text)_28%,var(--line))] hover:enabled:text-fg",
                    "disabled:cursor-not-allowed disabled:opacity-45",
                  )}
                >
                  {day.label}
                </button>
              );
            })}
          </div>
        </EditorField>
      ) : null}

      {usesClock ? (
        <EditorField label="触发时间">
          <div className="flex min-w-0 items-center gap-2">
            <Select
              id="scheduled-task-hour"
              width="full"
              size="md"
              disabled={saving}
              options={hourSelectOptions}
              value={draft.hour}
              ariaLabel="执行小时"
              className="flex-1"
              onValueChange={hour => onPatchDraft({ hour })}
            />
            <span aria-hidden="true" className="shrink-0 text-[0.82rem] text-muted">
              :
            </span>
            <Select
              id="scheduled-task-minute"
              width="full"
              size="md"
              disabled={saving}
              options={minuteSelectOptions}
              value={draft.minute}
              ariaLabel="执行分钟"
              className="flex-1"
              onValueChange={minute => onPatchDraft({ minute })}
            />
          </div>
        </EditorField>
      ) : null}

      {draft.mode === "cron" ? (
        <EditorField label="Cron 表达式" htmlFor="scheduled-task-cron" hint="标准 5 段格式：分 时 日 月 周（0 或 7 = 周日）" error={errors.cron}>
          <Input
            ref={cronInputRef}
            id="scheduled-task-cron"
            type="text"
            widthPreset="full"
            size="md"
            disabled={saving}
            invalid={Boolean(errors.cron)}
            value={draft.cron}
            placeholder="例如：0 9 * * 1-5"
            aria-label="Cron 表达式"
            className="font-mono"
            onChange={event => onPatchDraft({ cron: event.target.value })}
          />
          <div className="mt-0.5 flex flex-wrap gap-1.5">
            {SCHEDULED_CRON_PRESETS.map(preset => (
              <button
                key={preset.cron}
                type="button"
                disabled={saving}
                title={`填入 ${preset.cron}`}
                onClick={() => onPatchDraft({ cron: preset.cron })}
                className="elves-focus-ring inline-flex h-[26px] items-center rounded-full border border-line bg-composer px-2.5 py-0 text-[0.74rem] text-muted cursor-pointer transition-[background-color,color] duration-150 hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-45"
              >
                {preset.label}
              </button>
            ))}
          </div>
        </EditorField>
      ) : null}

      {/* 实时执行预览盒 */}
      <div
        data-testid="scheduled-preview-box"
        data-workspace-surface={preview.valid ? "subtle" : "invalid"}
        className={cn(
          "flex flex-col gap-2 rounded-[10px] border px-3.5 py-3",
          preview.valid
            ? "border-line bg-[color-mix(in_srgb,var(--bg)_70%,var(--side))]"
            : "border-[color-mix(in_srgb,var(--danger)_48%,var(--line))] bg-[color-mix(in_srgb,var(--danger)_6%,var(--bg))]",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[0.78rem] font-semibold text-fg">执行预览</span>
          <span className="rounded-full bg-[color-mix(in_srgb,var(--text)_6%,transparent)] px-2 py-px text-[0.72rem] text-muted tabular-nums">
            {preview.timezone || resolveLocalTimezone()}
          </span>
        </div>

        <p className={cn("m-0 text-[0.8rem] leading-[1.45]", preview.valid ? "text-fg" : "text-danger")}>
          {preview.valid ? `计划：${formatScheduleCadence(scheduleForPreviewSummary)}` : preview.message || "执行计划无效，请检查后重试"}
        </p>

        {preview.valid ? (
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0 tabular-nums">
            {preview.nextRunsMs.length === 0 ? (
              <li className="text-[0.78rem] text-muted">
                {!draft.enabled && scheduleForPreviewSummary.kind === "once"
                  ? "该一次性任务当前已结束或已暂停，重新启用前需设置新的未来时间"
                  : "保存后由调度器按设定时区计算触发时刻"}
              </li>
            ) : (
              preview.nextRunsMs.slice(0, 3).map((timestamp, index) => (
                <li key={`${timestamp}-${index}`} className="flex items-center gap-2 text-[0.78rem] text-fg">
                  <span className="min-w-5 text-muted">#{index + 1}</span>
                  <span className="font-medium">{formatDateTimeMinute(timestamp)}</span>
                  <span className="ml-auto text-[0.74rem] text-muted">{formatRelativeTime(timestamp, nowMs)}</span>
                </li>
              ))
            )}
          </ol>
        ) : null}
      </div>
    </section>
  );
}

/*
 * 方案 B：页内二级双栏表单页（严格对齐 product-behavior.md 第 53 行）：
 * - 顶部面包屑「定时任务 / 新建|编辑定时任务」，父级可点击返回并保留原列表筛选与滚动位置；
 * - 左栏：任务内容卡 + 编辑态最近 5 次运行记录卡；
 * - 右栏：2×2 执行目标卡 + 6 模式执行计划与未来 3 次触发时间实时预览卡。
 */
export function ScheduledTaskEditor({
  editingTask,
  draft,
  instances,
  availableInstanceIds,
  models,
  loadingModels,
  thinkingDepthOptions,
  unavailableThinkingDepthLabel,
  projects,
  dateTimePresets,
  preview,
  scheduleForPreviewSummary,
  errors,
  focusFieldToken,
  statusMessage,
  statusError,
  saving,
  focusTimeReason,
  onPatchDraft,
  onSelectInstance,
  onSelectModel,
  onSelectThinkingDepth,
  onBack,
  onSave,
  onOpenThread,
}: ScheduledTaskEditorProps) {
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const instanceSelectRef = useRef<HTMLButtonElement | null>(null);
  const modelSelectRef = useRef<HTMLButtonElement | null>(null);
  const effortSelectRef = useRef<HTMLButtonElement | null>(null);
  const runAtContainerRef = useRef<HTMLDivElement | null>(null);
  const intervalInputRef = useRef<HTMLInputElement | null>(null);
  const weekdaysGroupRef = useRef<HTMLDivElement | null>(null);
  const cronInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!focusFieldToken) return;
    const focusMap: Record<ScheduledTaskValidationField, HTMLElement | null> = {
      name: nameInputRef.current,
      prompt: promptInputRef.current,
      instanceId: instanceSelectRef.current,
      model: modelSelectRef.current,
      reasoningEffort: effortSelectRef.current,
      runAtMs: runAtContainerRef.current?.querySelector<HTMLElement>("input, button") ?? runAtContainerRef.current,
      intervalMinutes: intervalInputRef.current,
      weekdays: weekdaysGroupRef.current?.querySelector<HTMLElement>("button") ?? weekdaysGroupRef.current,
      cron: cronInputRef.current,
    };
    const target = focusMap[focusFieldToken.field];
    if (!target) return;
    target.scrollIntoView?.({ block: "center", behavior: "smooth" });
    target.focus?.({ preventScroll: false });
  }, [focusFieldToken]);

  const saveLabel = focusTimeReason ? "保存并启用" : editingTask ? "保存修改" : "创建并启用";
  const pageTitle = editingTask ? "编辑定时任务" : "新建定时任务";

  return (
    <section data-testid="scheduled-editor-page" className="mx-auto flex w-full max-w-[1000px] min-w-0 flex-col gap-[18px]">
      {/* 顶部面包屑与主操作栏（DESIGN.md 第 18 条：父级可点击返回，当前页不可点击） */}
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-3.5 max-md:flex-col max-md:items-stretch">
        <nav aria-label="面包屑" className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            disabled={saving}
            aria-label="返回定时任务列表"
            onClick={onBack}
            className="elves-focus-ring inline-flex shrink-0 items-center gap-1 rounded-[8px] border-0 bg-transparent py-1 pr-2 pl-0.5 text-[0.95rem] text-muted whitespace-nowrap cursor-pointer transition-[background-color,color] duration-150 hover:enabled:bg-hover hover:enabled:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Icon name="chevronLeft" size={18} />
            <span>定时任务</span>
          </button>
          <span aria-hidden="true" className="shrink-0 text-muted opacity-60">
            /
          </span>
          <h2 className="m-0 min-w-0 truncate text-[1.15rem] font-semibold leading-[1.3] text-fg">{pageTitle}</h2>
        </nav>

        <div className="flex shrink-0 items-center justify-end gap-2">
          <Button variant="secondary" size="md" disabled={saving} aria-label="取消并返回列表" onClick={onBack}>
            取消
          </Button>
          <Button variant="primary" size="md" loading={saving} aria-label="保存定时任务" onClick={onSave}>
            {saveLabel}
          </Button>
        </div>
      </header>

      <div className="grid grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)] items-start gap-[18px] max-[900px]:grid-cols-1">
        <div className="flex min-w-0 flex-col gap-4">
          <TaskContentCard
            draft={draft}
            errors={errors}
            saving={saving}
            nameInputRef={nameInputRef}
            promptInputRef={promptInputRef}
            onPatchDraft={onPatchDraft}
          />
          {editingTask ? <RecentRunsCard task={editingTask} onOpenThread={onOpenThread} /> : null}
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <ExecutionTargetCard
            draft={draft}
            instances={instances}
            availableInstanceIds={availableInstanceIds}
            models={models}
            loadingModels={loadingModels}
            thinkingDepthOptions={thinkingDepthOptions}
            unavailableThinkingDepthLabel={unavailableThinkingDepthLabel}
            projects={projects}
            errors={errors}
            saving={saving}
            instanceSelectRef={instanceSelectRef}
            modelSelectRef={modelSelectRef}
            effortSelectRef={effortSelectRef}
            onSelectInstance={onSelectInstance}
            onSelectModel={onSelectModel}
            onSelectThinkingDepth={onSelectThinkingDepth}
            onSelectProject={projectId => onPatchDraft({ projectId })}
          />

          <ExecutionScheduleCard
            editingTask={editingTask}
            draft={draft}
            dateTimePresets={dateTimePresets}
            preview={preview}
            scheduleForPreviewSummary={scheduleForPreviewSummary}
            errors={errors}
            focusTimeReason={focusTimeReason}
            saving={saving}
            runAtContainerRef={runAtContainerRef}
            intervalInputRef={intervalInputRef}
            weekdaysGroupRef={weekdaysGroupRef}
            cronInputRef={cronInputRef}
            onPatchDraft={onPatchDraft}
          />
        </div>
      </div>

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3.5">
        <p className={cn("m-0 min-h-[1.5em] min-w-0 flex-1 whitespace-pre-wrap text-[0.82rem]", statusError ? "text-danger" : "text-muted")}>{statusMessage}</p>
        <div className="flex shrink-0 items-center justify-end gap-2">
          <Button variant="secondary" size="md" disabled={saving} aria-label="取消编辑" onClick={onBack}>
            取消
          </Button>
          <Button variant="primary" size="md" loading={saving} aria-label="保存定时任务" onClick={onSave}>
            {saveLabel}
          </Button>
        </div>
      </footer>
    </section>
  );
}
