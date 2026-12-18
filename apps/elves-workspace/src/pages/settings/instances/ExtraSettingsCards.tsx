import { Button, Input, Select, type SelectOption, SkeletonBox, SkeletonLine, Switch, UnitInput, cn } from "@elves/ui";
import { useEffect, useMemo, useState } from "react";
import type { InstanceExtraSettingOption, InstanceSettingsPayload } from "../model/instanceSettingsModel";
import { InstanceBrandIcon } from "../shared/InstanceSelectField";
import { SettingReadonlyValue, SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";
import { SettingsPromptDialog } from "../shared/SettingsPromptDialog";

// 用户要求默认状态统一口径；实例原生配置的空值称“使用原生默认”，模型能力的默认值单独注明来源。
const INHERIT_OPTION: SelectOption<string> = { value: "", label: "使用原生默认" };
const BOOLEAN_SELECT_OPTIONS: readonly SelectOption<string>[] = Object.freeze([
  INHERIT_OPTION,
  { value: "true", label: "开启" },
  { value: "false", label: "关闭" },
]);

const boolToSelectValue = (value: unknown) => (value == null ? "" : String(value));
const selectValueToBool = (value: string): boolean | null => (value === "true" ? true : value === "false" ? false : null);

function resolveReadonlyExtraText(option: InstanceExtraSettingOption, values: Record<string, unknown>): string {
  const value = values[option.id];
  const configured = option.options?.find(choice => choice.value === value)?.label || String(value ?? "");
  if (option.id === "compactionModel") return option.enabledKey && values[option.enabledKey] === false ? "已关闭" : configured;
  if (option.cliPreview) return option.cliPreview;
  if (option.id === "compactionPrompt") return "不支持";
  if (option.id === "remoteCompactionV2") return value === true ? "默认开启" : "已关闭";
  if (option.valueInvalid) return "配置值无效";
  return value == null ? "使用原生默认" : `配置值：${configured}`;
}

interface PromptEditorSession {
  option: InstanceExtraSettingOption;
  initialValue: string | null;
  expectedRevision: string;
  expectedPreferenceRevision: string;
  identity: string;
  instanceId: string;
}

export interface ExtraSettingsCardsProps {
  instanceId: string;
  record: InstanceSettingsPayload;
  recordIdentity: string;
  canWrite: boolean;
  canReadPrompt: boolean;
  onSaveSetting: (patch: Record<string, unknown>, expected?: { revision: string; preferenceRevision: string }) => Promise<string>;
  onRequestResetMemories: () => void;
  onValidationError?: (message: string) => void;
}

function SectionFootHint({ children, danger = false }: { children: string; danger?: boolean }) {
  return (
    <p className={cn("m-0 px-0.5 text-[length:var(--menu-description-font-size,11px)] leading-[1.45]", danger ? "text-danger-text" : "text-muted")}>
      {children}
    </p>
  );
}

function ExtraSwitchRow({
  idKey,
  label,
  description,
  value,
  disabled,
  title,
  onToggle,
}: {
  idKey: string;
  label: string;
  description?: string;
  value: unknown;
  disabled: boolean;
  title?: string;
  onToggle: (checked: boolean) => void;
}) {
  const inherited = value == null ? "当前使用原生默认设置。" : "";
  const mergedDesc = [description, inherited].filter(Boolean).join(" ");
  return (
    <SettingRow
      title={label}
      description={mergedDesc || undefined}
      control={
        <Switch
          id={`settings-general-${idKey}`}
          aria-label={value == null ? `${label}，使用原生默认` : label}
          title={title}
          checked={value === true}
          disabled={disabled}
          onCheckedChange={checked => onToggle(Boolean(checked))}
        />
      }
    />
  );
}

function ExtraIntegerRow({
  option,
  value,
  disabled,
  onCommit,
  onInvalid,
}: {
  option: InstanceExtraSettingOption;
  value: number | null;
  disabled: boolean;
  onCommit: (next: number | null) => void;
  onInvalid: (message: string) => void;
}) {
  const [draft, setDraft] = useState<string>(() => (value == null ? "" : String(value)));
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setDraft(value == null ? "" : String(value));
    setInvalid(false);
  }, [value, option.id]);

  const min = option.min ?? 1;
  const max = option.max ?? Number.MAX_SAFE_INTEGER;
  const unit = option.unit || "";

  const commitDraft = () => {
    const trimmed = draft.trim();
    const parsed = trimmed === "" ? null : Number(trimmed);
    if (trimmed !== "" && (parsed === null || !Number.isSafeInteger(parsed) || parsed < min || parsed > max)) {
      setDraft(value == null ? "" : String(value));
      setInvalid(true);
      const unitSuffix = unit ? (unit === "%" ? unit : ` ${unit}`) : "";
      onInvalid(`${option.label}需要填写 ${min}～${max}${unitSuffix} 的整数，或留空使用原生默认。`);
      return;
    }
    setInvalid(false);
    if (parsed !== value) onCommit(parsed);
  };

  const sharedInputProps = {
    id: `settings-general-${option.id}`,
    "aria-label": option.label,
    min,
    max,
    step: 1,
    invalid,
    disabled,
    placeholder: option.defaultLabel || "使用原生默认",
    value: draft,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      setDraft(event.target.value);
      if (invalid) setInvalid(false);
    },
    onBlur: commitDraft,
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        event.currentTarget.blur();
      }
    },
  };

  // 用户要求自动压缩阈值三端统一用百分比输入（50～98%）且不展示输入框左侧预览；
  // 上下文大小三端统一按各自配置回显，未配置时输入框保持留空并显示 placeholder，仅在存在 cliPreview 时于左侧显示当前状态；
  // 设置页全部定宽表单 Input 桌面端统一为 120px，并按 360px～760px 视口连续线性收缩（120px→90px）。
  // 按 v0.1.3 基线还原（UIP-0252）：上下文大小左侧 cliPreview 继承界面无衬线字体（0.85714rem + tabular-nums，移除 font-mono）；
  // 带预览或单位的数值行桌面端使用 10px 间距与 max-w-[65%] 靠右对齐，手机端（<=760px）切纵向堆叠、控件区全宽折行双端对齐且预览允许 anywhere 换行（对齐 baseline style.css:3666-3667,4079-4082）。
  const showCliPreview = Boolean(option.cliPreview && option.id !== "autoCompactThreshold");
  const hasMeta = Boolean(showCliPreview || unit);
  return (
    <SettingRow
      title={option.label}
      description={option.description}
      stackOnNarrow={hasMeta}
      controlClassName={hasMeta ? "min-w-0 max-w-[65%] max-[760px]:max-w-full" : undefined}
      control={
        <div
          className={cn(
            "flex min-w-0 items-center justify-end",
            hasMeta
              ? "gap-[10px] max-[760px]:w-full max-[760px]:flex-wrap max-[760px]:justify-between max-[760px]:gap-x-[10px] max-[760px]:gap-y-[6px]"
              : "gap-1.5",
          )}
        >
          {showCliPreview ? (
            <span
              title={option.cliPreview}
              className="min-w-0 truncate text-[0.85714rem] tabular-nums text-muted max-[760px]:overflow-visible max-[760px]:whitespace-normal max-[760px]:[overflow-wrap:anywhere]"
            >
              {option.cliPreview}
            </span>
          ) : null}
          {unit ? (
            <UnitInput {...sharedInputProps} unit={unit} width={120} />
          ) : (
            <Input {...sharedInputProps} type="number" inputMode="numeric" widthPreset="120" />
          )}
        </div>
      }
    />
  );
}

function CompactionModelCompoundRow({
  option,
  values,
  disabled,
  onSave,
}: {
  option: InstanceExtraSettingOption;
  values: Record<string, unknown>;
  disabled: boolean;
  onSave: (patch: Record<string, unknown>) => void;
}) {
  const enabledKey = option.enabledKey || "";
  const enabled = enabledKey ? values[enabledKey] === true : true;
  const modeKey = option.modeKey || "";
  const modeOptions = option.modeOptions ?? [];
  const rawMode = (modeKey ? values[modeKey] : undefined) ?? option.modeValue ?? modeOptions[0]?.value ?? "";
  const modeValue = typeof rawMode === "string" ? rawMode : String(rawMode);
  const modelValue = typeof values[option.id] === "string" && values[option.id] ? String(values[option.id]) : "session";

  const modelChoices = useMemo<SelectOption<string>[]>(() => {
    const base: SelectOption<string>[] = option.options.length
      ? option.options.map(choice => ({ value: choice.value, label: choice.label, description: choice.description }))
      : [{ value: "session", label: "跟随会话模型" }];
    if (!base.some(item => item.value === modelValue)) {
      base.push({ value: modelValue, label: `${modelValue}（当前配置）`, disabled: true });
    }
    return base;
  }, [option.options, modelValue]);

  const modeSelectOptions = useMemo<SelectOption<string>[]>(
    () => modeOptions.map(choice => ({ value: choice.value, label: choice.label, description: choice.description })),
    [modeOptions],
  );

  // 用户要求「手动压缩模型」提供独立开关（默认关闭），关闭时禁用模型与策略选择并保留已选配置。
  return (
    <SettingRow
      title={option.label}
      description={option.description}
      control={
        <div className="flex flex-wrap items-center justify-end gap-2 max-[760px]:w-full max-[760px]:justify-start">
          {/* 对齐 6072e9be6 features.css:1108-1109：手动压缩模型宽 240px（--settings-model-width），使用策略自适应内容宽度 */}
          <Select
            id={`settings-general-${option.id}`}
            ariaLabel={option.label}
            options={modelChoices}
            value={modelValue}
            width={240}
            menuWidth="model"
            searchMode="auto"
            searchLabel="搜索手动压缩模型"
            searchPlaceholder="搜索手动压缩模型"
            disabled={disabled || !enabled}
            onValueChange={next => onSave({ [option.id]: next })}
          />
          {modeKey && modeSelectOptions.length > 0 ? (
            <Select
              id={`settings-general-${modeKey}`}
              ariaLabel={`${option.label}使用策略`}
              options={modeSelectOptions}
              value={modeValue}
              width="auto"
              menuMinWidth={220}
              disabled={disabled || !enabled}
              onValueChange={next => {
                if (next !== modeValue) onSave({ [modeKey]: next });
              }}
            />
          ) : null}
          {enabledKey ? (
            <Switch
              id={`settings-general-${enabledKey}`}
              aria-label={`启用${option.label}`}
              checked={enabled}
              disabled={disabled}
              onCheckedChange={checked => onSave({ [enabledKey]: Boolean(checked) })}
            />
          ) : null}
        </div>
      }
    />
  );
}

function ExtraOptionRow({
  option,
  values,
  canWrite,
  canReadPrompt,
  booleanAsSwitch = false,
  onSave,
  onOpenPrompt,
  onValidationError,
}: {
  option: InstanceExtraSettingOption;
  values: Record<string, unknown>;
  canWrite: boolean;
  canReadPrompt: boolean;
  booleanAsSwitch?: boolean;
  onSave: (patch: Record<string, unknown>) => void;
  onOpenPrompt: (option: InstanceExtraSettingOption) => void;
  onValidationError: (message: string) => void;
}) {
  const value = values[option.id];
  if (option.readOnly) {
    return (
      <SettingRow
        title={option.label}
        description={option.readOnlyReason || option.description}
        control={<SettingReadonlyValue>{resolveReadonlyExtraText(option, values)}</SettingReadonlyValue>}
      />
    );
  }
  if (option.kind === "boolean") {
    if (booleanAsSwitch || option.id === "remoteCompactionV2" || option.id === "threadStoreCompression") {
      return (
        <ExtraSwitchRow
          idKey={option.id}
          label={option.label}
          description={option.description}
          value={value}
          disabled={!canWrite}
          onToggle={c => onSave({ [option.id]: c })}
        />
      );
    }
    return (
      <SettingRow
        title={option.label}
        description={option.description || undefined}
        control={
          <Select
            id={`settings-general-${option.id}`}
            ariaLabel={option.label}
            options={BOOLEAN_SELECT_OPTIONS}
            value={boolToSelectValue(value)}
            width={120}
            disabled={!canWrite}
            onValueChange={next => onSave({ [option.id]: selectValueToBool(next) })}
          />
        }
      />
    );
  }
  if (option.kind === "enum" && option.modeKey && Array.isArray(option.modeOptions)) {
    return <CompactionModelCompoundRow option={option} values={values} disabled={!canWrite} onSave={onSave} />;
  }
  if (option.kind === "enum") {
    const strVal = typeof value === "string" ? value : "";
    const opts: SelectOption<string>[] = [INHERIT_OPTION, ...option.options.map(c => ({ value: c.value, label: c.label, description: c.description }))];
    if (strVal && !opts.some(item => item.value === strVal)) opts.push({ value: strVal, label: `${strVal}（当前配置）`, disabled: true });
    return (
      <SettingRow
        title={option.label}
        description={option.description || undefined}
        control={
          <Select
            id={`settings-general-${option.id}`}
            ariaLabel={option.label}
            options={opts}
            value={strVal}
            width={120}
            disabled={!canWrite}
            onValueChange={next => onSave({ [option.id]: next || null })}
          />
        }
      />
    );
  }
  if (option.kind === "text") {
    return (
      <SettingRow
        title={option.label}
        description={option.description || undefined}
        control={
          <Button
            id={`settings-general-${option.id}-prompt`}
            variant="secondary"
            size="md"
            aria-label={`设置${option.label}`}
            aria-haspopup="dialog"
            disabled={!canReadPrompt}
            onClick={() => onOpenPrompt(option)}
          >
            设置
          </Button>
        }
      />
    );
  }
  if (option.kind === "integer") {
    const numVal = typeof value === "number" && Number.isSafeInteger(value) ? value : null;
    return (
      <ExtraIntegerRow option={option} value={numVal} disabled={!canWrite} onCommit={next => onSave({ [option.id]: next })} onInvalid={onValidationError} />
    );
  }
  return null;
}

interface SharedCardActions {
  canWrite: boolean;
  canReadPrompt: boolean;
  onSave: (patch: Record<string, unknown>) => void;
  onOpenPrompt: (option: InstanceExtraSettingOption) => void;
  onValidationError: (msg: string) => void;
}

function CodexConnectionCard({
  record,
  connectionExtras,
  actions,
}: {
  record: InstanceSettingsPayload;
  connectionExtras: readonly InstanceExtraSettingOption[];
  actions: SharedCardActions;
}) {
  const values = record.settings;
  return (
    <SettingsSection title="连接与模型推理">
      <SettingsCard>
        {/* 用户要求彻底简化 WebSocket 设置：不再探测上游也不限制本地代理，自定义 provider 直接开关 supports_websockets。 */}
        {record.websocket ? (
          <ExtraSwitchRow
            idKey="responsesWebsocketEnabled"
            label="WebSocket"
            description={
              record.websocket.state === "official"
                ? "官方 OpenAI 接入由 Codex 原生自动管理 WebSocket。"
                : "直接修改 config.toml 的 supports_websockets，并同步目录 prefer_websockets。"
            }
            title={record.websocket.canToggle ? undefined : record.websocket.message || "当前接入方式不支持手动切换 WebSocket"}
            value={record.websocket.enabled === true}
            disabled={!actions.canWrite || !record.websocket.canToggle}
            onToggle={c => actions.onSave({ responsesWebsocketEnabled: c })}
          />
        ) : null}
        {typeof values.ultraReasoningEnabled === "boolean" ? (
          <ExtraSwitchRow
            idKey="ultraReasoningEnabled"
            label="开放 Ultra 思考深度"
            description="仅支持的模型可见。"
            value={values.ultraReasoningEnabled}
            disabled={!actions.canWrite}
            onToggle={c => actions.onSave({ ultraReasoningEnabled: c })}
          />
        ) : null}
        {connectionExtras.map(opt => (
          <ExtraOptionRow key={opt.id} option={opt} values={values} {...actions} />
        ))}
      </SettingsCard>
      <SectionFootHint>连接与推理原生项写入所选实例的 config.toml，新会话或重新加载后生效。</SectionFootHint>
    </SettingsSection>
  );
}

// 用户要求记忆设置严格对齐 Codex App：启用记忆功能（已按要求定名）、允许从使用工具的聊天中生成记忆、删除 Codex 记忆。
function CodexMemoryCard({
  instanceId,
  record,
  actions,
  onRequestResetMemories,
}: {
  instanceId: string;
  record: InstanceSettingsPayload;
  actions: SharedCardActions;
  onRequestResetMemories: () => void;
}) {
  const values = record.settings;
  const memoriesEnabled = values.memories === true;
  const allowTools = Object.prototype.hasOwnProperty.call(values, "memoriesAllowTools") ? values.memoriesAllowTools : true;
  return (
    <SettingsSection title="记忆">
      <SettingsCard>
        <ExtraSwitchRow
          idKey="memories"
          label="启用记忆功能"
          description="根据本地聊天创建记忆，并用于后续对话的个性化体验。"
          value={values.memories}
          disabled={!actions.canWrite}
          onToggle={c => actions.onSave({ memories: c })}
        />
        <ExtraSwitchRow
          idKey="memoriesAllowTools"
          label="允许从使用工具的聊天中生成记忆"
          description="从使用过 MCP 工具或网页搜索的聊天生成记忆。"
          title={!memoriesEnabled ? "请先开启上方“启用记忆功能”" : undefined}
          value={memoriesEnabled && allowTools === true}
          disabled={!actions.canWrite || !memoriesEnabled}
          onToggle={c => actions.onSave({ memoriesAllowTools: c })}
        />
        <SettingRow
          title="删除 Codex 记忆"
          description="删除本机上的全部 Codex 记忆。"
          control={
            <Button
              id="settings-general-resetMemories"
              variant="danger-soft"
              size="sm"
              aria-label="删除本机上的全部 Codex 记忆"
              disabled={!actions.canWrite || instanceId !== "codex:local"}
              onClick={onRequestResetMemories}
            >
              删除
            </Button>
          }
        />
      </SettingsCard>
      <SectionFootHint>开关写入所选实例的 config.toml；删除通过独立 Codex CLI app-server memory/reset 清空本地记忆。</SectionFootHint>
    </SettingsSection>
  );
}

function SubagentsAndGeneralCards({
  record,
  subagentExtras,
  actions,
}: {
  record: InstanceSettingsPayload;
  subagentExtras: readonly InstanceExtraSettingOption[];
  actions: SharedCardActions;
}) {
  const { backend, settings: values } = record;
  const modelErrorAlreadyShown = Array.isArray(values.hiddenModelIds) && !(record.models ?? []).length;

  return (
    <>
      {/* 用户要求（2026-12-07）：Antigravity 实例高级选项开放“持久侧边会话”开关（与 Codex 语义一致，默认关闭）。 */}
      {backend === "antigravity" && record.capabilityError && !modelErrorAlreadyShown ? (
        <SectionFootHint danger>{`部分 Antigravity 实例能力核对失败：${record.capabilityError}`}</SectionFootHint>
      ) : null}

      {/* 用户要求：将子智能体 V2 开关与子智能体并发上限收拢到独立卡片，与常规/记忆/高级选项职责清晰分离。 */}
      {backend === "codex" ? (
        <SettingsSection title="子智能体">
          <SettingsCard>
            <ExtraSwitchRow
              idKey="multiAgent"
              label="子智能体（V2 模式）"
              description="控制 features.multi_agent_v2.enabled。"
              value={values.multiAgent}
              disabled={!actions.canWrite}
              onToggle={c => actions.onSave({ multiAgent: c })}
            />
            {subagentExtras.map(opt => (
              <ExtraOptionRow key={opt.id} option={opt} values={values} {...actions} />
            ))}
          </SettingsCard>
          <SectionFootHint>仅修改所选实例的 config.toml，新会话或重新加载后生效。</SectionFootHint>
        </SettingsSection>
      ) : null}

      {backend === "claude" ? (
        <SettingsSection
          title={
            <span className="inline-flex items-center gap-1.5">
              <InstanceBrandIcon backend="claude" size={15} />
              <span>Claude 常规设置</span>
            </span>
          }
        >
          <SettingsCard>
            <ExtraSwitchRow
              idKey="awaySummaryEnabled"
              label="离开期间回顾"
              description="关闭后保留已有回顾。"
              value={values.awaySummaryEnabled}
              disabled={!actions.canWrite}
              onToggle={c => actions.onSave({ awaySummaryEnabled: c })}
            />
            <SettingRow
              title="输入建议"
              control={
                <Select
                  id="settings-general-promptSuggestionEnabled"
                  ariaLabel="输入建议"
                  options={BOOLEAN_SELECT_OPTIONS}
                  value={boolToSelectValue(values.promptSuggestionEnabled)}
                  width={160}
                  disabled={!actions.canWrite || record.capabilities?.promptSuggestions !== true}
                  onValueChange={next => actions.onSave({ promptSuggestionEnabled: selectValueToBool(next) })}
                />
              }
            />
          </SettingsCard>
          <SectionFootHint>回顾和输入建议保存在所选实例的原生配置，新会话生效。</SectionFootHint>
          {record.capabilities?.promptSuggestions !== true ? (
            <SectionFootHint>该实例的 Claude CLI 尚未确认支持输入建议，对应控件暂不可用。</SectionFootHint>
          ) : null}
        </SettingsSection>
      ) : null}
    </>
  );
}

function AdvancedOptionCards({
  record,
  advancedExtras,
  actions,
}: {
  record: InstanceSettingsPayload;
  advancedExtras: readonly InstanceExtraSettingOption[];
  actions: SharedCardActions;
}) {
  const { backend, settings: values } = record;
  return (
    <>
      {/* 用户要求：将任务清单（Todo）、目标模式、持久侧边会话、压缩本地聊天历史统一归入高级选项，废弃 Chronicle 与实验性上下文管理。 */}
      {backend === "codex" ? (
        <SettingsSection title="高级选项">
          <SettingsCard>
            <ExtraSwitchRow
              idKey="todo"
              label="任务清单（Todo）"
              value={values.todo}
              disabled={!actions.canWrite}
              onToggle={c => actions.onSave({ todo: c })}
            />
            <ExtraSwitchRow idKey="goals" label="目标模式" value={values.goals} disabled={!actions.canWrite} onToggle={c => actions.onSave({ goals: c })} />
            <ExtraSwitchRow
              idKey="persistentSideThreads"
              label="持久侧边会话"
              description="仅影响新建侧边，关闭标签或重启后保留历史。"
              value={values.persistentSideThreads === true}
              disabled={!actions.canWrite || typeof values.persistentSideThreads !== "boolean"}
              onToggle={c => actions.onSave({ persistentSideThreads: c })}
            />
            {advancedExtras.map(opt => (
              <ExtraOptionRow key={opt.id} option={opt} values={values} booleanAsSwitch {...actions} />
            ))}
          </SettingsCard>
          <SectionFootHint>原生配置项仅修改所选实例的 config.toml，新会话或重新加载后生效。</SectionFootHint>
          {record.capabilityError ? <SectionFootHint>{`部分原生设置能力核对失败：${record.capabilityError}`}</SectionFootHint> : null}
        </SettingsSection>
      ) : null}

      {/* 用户要求（2026-12-07）：Antigravity 实例高级选项开放“持久侧边会话”开关（与 Codex 语义一致，默认关闭）。 */}
      {backend === "antigravity" &&
      (typeof values.persistentSideThreads === "boolean" || record.capabilities?.sideThreads === false || advancedExtras.length > 0) ? (
        <SettingsSection title="高级选项">
          <SettingsCard>
            {typeof values.persistentSideThreads === "boolean" || record.capabilities?.sideThreads === false ? (
              <ExtraSwitchRow
                idKey="persistentSideThreads"
                label="持久侧边会话"
                description={
                  record.capabilities?.sideThreads === false
                    ? "当前 Antigravity CLI 版本不支持侧边会话，升级 agy CLI 后可开启。"
                    : "仅影响新建侧边，关闭标签或重启后保留历史。"
                }
                value={values.persistentSideThreads === true}
                disabled={!actions.canWrite || typeof values.persistentSideThreads !== "boolean" || record.capabilities?.sideThreads === false}
                onToggle={c => actions.onSave({ persistentSideThreads: c })}
              />
            ) : null}
            {advancedExtras.map(opt => (
              <ExtraOptionRow key={opt.id} option={opt} values={values} booleanAsSwitch {...actions} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {backend === "claude" ? (
        <>
          {record.capabilityError ? <SectionFootHint>{`部分原生设置能力核对失败：${record.capabilityError}`}</SectionFootHint> : null}
          {advancedExtras.length > 0 ? (
            <SettingsSection title="高级选项">
              <SettingsCard>
                {advancedExtras.map(opt => (
                  <ExtraOptionRow key={opt.id} option={opt} values={values} {...actions} />
                ))}
              </SettingsCard>
            </SettingsSection>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/** 会话实例后 5 大区块（缓存与压缩、连接与模型推理、子智能体/Claude 常规、记忆、高级选项）及压缩提示词弹窗。 */
export function ExtraSettingsCards({
  instanceId,
  record,
  recordIdentity,
  canWrite,
  canReadPrompt,
  onSaveSetting,
  onRequestResetMemories,
  onValidationError = () => {},
}: ExtraSettingsCardsProps) {
  const [promptSession, setPromptSession] = useState<PromptEditorSession | null>(null);
  const [promptOpen, setPromptOpen] = useState<boolean>(false);
  const extras = record.extraSettings ?? [];

  const grouped = useMemo(() => {
    const cacheCompaction: InstanceExtraSettingOption[] = [];
    const connectionReasoning: InstanceExtraSettingOption[] = [];
    const subagents: InstanceExtraSettingOption[] = [];
    const advanced: InstanceExtraSettingOption[] = [];
    const others = new Map<string, InstanceExtraSettingOption[]>();
    for (const opt of extras) {
      if (opt.group === "缓存与压缩") cacheCompaction.push(opt);
      else if (opt.group === "连接与模型推理") connectionReasoning.push(opt);
      else if (opt.group === "子智能体与常规设置") subagents.push(opt);
      else if (opt.group === "高级选项") advanced.push(opt);
      else {
        const list = others.get(opt.group) ?? [];
        list.push(opt);
        others.set(opt.group, list);
      }
    }
    return { cacheCompaction, connectionReasoning, subagents, advanced, others: [...others.entries()] };
  }, [extras]);

  const actions: SharedCardActions = {
    canWrite,
    canReadPrompt,
    onSave: patch => void onSaveSetting(patch),
    onValidationError,
    onOpenPrompt: option => {
      if (!canReadPrompt) return;
      const rawVal = record.settings[option.id];
      setPromptSession({
        option,
        initialValue: typeof rawVal === "string" ? rawVal : null,
        expectedRevision: record.revision,
        expectedPreferenceRevision: record.preferenceRevision,
        identity: recordIdentity,
        instanceId,
      });
      setPromptOpen(true);
    },
  };

  const getPromptBlock = () => {
    if (!promptOpen || !promptSession) return "";
    if (!canReadPrompt || instanceId !== promptSession.instanceId || recordIdentity !== promptSession.identity)
      return "实例、服务或授权已变化，请重新打开设置。";
    const raw = record.settings[promptSession.option.id];
    const currentVal = typeof raw === "string" ? raw : null;
    if (
      record.revision !== promptSession.expectedRevision ||
      record.preferenceRevision !== promptSession.expectedPreferenceRevision ||
      currentVal !== promptSession.initialValue
    ) {
      return "实例设置已更新，请关闭后重新打开核对。";
    }
    return canWrite ? "" : "当前无法修改，请核对连接和写入权限，必要时重新读取。";
  };

  return (
    <>
      {grouped.cacheCompaction.length > 0 ? (
        <SettingsSection title="缓存与压缩">
          <SettingsCard>
            {grouped.cacheCompaction.map(opt => (
              <ExtraOptionRow key={opt.id} option={opt} values={record.settings} {...actions} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}

      {record.backend === "codex" ? <CodexConnectionCard record={record} connectionExtras={grouped.connectionReasoning} actions={actions} /> : null}

      <SubagentsAndGeneralCards record={record} subagentExtras={grouped.subagents} actions={actions} />

      {record.backend === "codex" ? (
        <CodexMemoryCard instanceId={instanceId} record={record} actions={actions} onRequestResetMemories={onRequestResetMemories} />
      ) : null}

      <AdvancedOptionCards record={record} advancedExtras={grouped.advanced} actions={actions} />

      {grouped.others.map(([groupName, groupOpts]) => (
        <SettingsSection key={groupName} title={groupName}>
          <SettingsCard>
            {groupOpts.map(opt => (
              <ExtraOptionRow key={opt.id} option={opt} values={record.settings} {...actions} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}

      <SectionFootHint>项目设置、启动参数和组织策略仍按原生优先级生效。</SectionFootHint>

      {/* 用户要求按实例在弹窗设置压缩提示词。恢复默认待保存后才移除覆盖，写入使用打开时的两个版本（revision + preferenceRevision）。 */}
      {/* 按 v0.1.3 基线还原（UIP-0256）：关闭时仅将 promptOpen 置 false 而保留 promptSession，确保 165ms 退场过渡期间 defaultValue 与标题不被清空。 */}
      <SettingsPromptDialog
        open={promptOpen && Boolean(promptSession)}
        onOpenChange={open => {
          if (!open) setPromptOpen(false);
        }}
        title={promptSession?.option.label ?? "压缩提示词"}
        value={promptSession?.initialValue ?? null}
        defaultValue={promptSession ? promptSession.option.defaultValue || (record.backend === "claude" ? null : undefined) : undefined}
        maxLength={promptSession?.option.max ?? 10000}
        getBlock={getPromptBlock}
        onSave={async nextValue => {
          if (!promptSession) return;
          const blocked = getPromptBlock();
          if (blocked) throw new Error(blocked);
          const err = await onSaveSetting(
            { [promptSession.option.id]: nextValue },
            { revision: promptSession.expectedRevision, preferenceRevision: promptSession.expectedPreferenceRevision },
          );
          if (err) throw new Error(err);
        }}
      />
    </>
  );
}

/**
 * 遵循 DESIGN.md 第 28/101/102 条与用户要求：无缓存首次读取时渲染与真实卡片 1:1 等高的整行纯骨架
 * （绝不同行混搭实字与骨架），且底栏不再重复显示“正在读取实例设置…”。
 */
export function InstanceSettingsSkeleton() {
  // 对齐旧版 instance-settings.js:2208-2220 与 features.css:1305-1306（分组间距 26px、字段 copy gap 6px、
  // 手机端 <=760px 版本/路径/模型行上下堆叠并撑满控件宽，第 3 组末行为 46×14 只读值骨架）。
  const groups: ReadonlyArray<{
    title: number;
    rows: ReadonlyArray<{ t: number; s: number; stackMobile?: boolean; right: React.ReactNode }>;
  }> = [
    {
      title: 72,
      rows: [
        {
          t: 58,
          s: 168,
          stackMobile: true,
          right: (
            <div className="flex items-center gap-2 max-[760px]:w-full max-[760px]:flex-wrap max-[760px]:justify-between">
              <SkeletonBox width={62} height={14} />
              <SkeletonBox width={78} height={28} />
            </div>
          ),
        },
        {
          t: 58,
          s: 124,
          stackMobile: true,
          right: (
            <div className="flex items-center gap-2 max-[760px]:w-full max-[760px]:items-start max-[760px]:justify-between">
              <SkeletonBox height={28} className="w-[200px] max-[760px]:min-w-0 max-[760px]:flex-1" />
              <SkeletonBox width={32} height={32} className="shrink-0" />
            </div>
          ),
        },
        { t: 86, s: 228, right: <SkeletonBox rounded="switch" /> },
      ],
    },
    {
      title: 58,
      rows: [
        {
          t: 140,
          s: 220,
          stackMobile: true,
          right: <SkeletonBox height={36} rounded="control" className="w-[210px] max-[760px]:w-full" />,
        },
      ],
    },
    {
      title: 72,
      rows: [
        { t: 86, s: 148, right: <SkeletonBox width={116} height={36} rounded="control" /> },
        { t: 96, s: 178, right: <SkeletonBox width={100} height={36} rounded="control" /> },
        { t: 72, s: 130, right: <SkeletonBox width={46} height={14} /> },
      ],
    },
  ];
  return (
    <div aria-hidden="true" className="flex flex-col gap-[26px] max-[760px]:gap-5">
      {groups.map((g, gIdx) => (
        <SettingsSection key={gIdx} title={<SkeletonLine width={g.title} variant="sm" />}>
          <SettingsCard>
            {g.rows.map((r, rIdx) => (
              <div
                key={rIdx}
                className={cn(
                  "flex min-h-[61px] items-center justify-between gap-4 border-b border-line px-4 py-3 text-[1rem] leading-[1.5] last:min-h-[60px] last:border-b-0 max-[760px]:gap-3 max-[760px]:p-3",
                  r.stackMobile && "max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2",
                )}
              >
                <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
                  <SkeletonLine width={r.t} variant="title" />
                  <SkeletonLine width={r.s} variant="sub" />
                </div>
                {r.right}
              </div>
            ))}
          </SettingsCard>
        </SettingsSection>
      ))}
    </div>
  );
}
