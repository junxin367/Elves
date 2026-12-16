import {
  Icon,
  MODEL_MENU_MAX_WIDTH,
  MODEL_MENU_MIN_WIDTH,
  PopoverContent,
  PopoverMenu,
  type PopoverMenuItem,
  PopoverRoot,
  PopoverTrigger,
  SearchInput,
  Select,
  type SelectOption,
  cn,
  resolveMenuPopupWidthStyle,
  shouldShowMenuSearch,
} from "@elves/ui";
import { useEffect, useMemo, useState } from "react";
import { compactUsageDescription, contextUsage } from "../../protocol/composer/metrics";
import type { ContextWindowUsageInput } from "./ComposerFooterBar";
import {
  type ComposerModelCapability,
  type ConversationBackend,
  type ConversationPaneCapabilities,
  PERMISSION_MODES_BY_BACKEND,
  REASONING_EFFORT_FIELD_LABEL,
  clampReasoningEffort,
  formatReasoningEffortLabel,
  resolveComposerReasoningEffortOptions,
} from "./conversationModel";

/* ---------- 1. `+` 添加菜单（300px 宽，固定 5 项顺序 + 前三项同行说明） ---------- */

export interface ComposerAddMenuButtonProps {
  readonly backend: ConversationBackend;
  readonly capabilities: ConversationPaneCapabilities;
  readonly creating?: boolean;
  readonly isSidePane?: boolean;
  readonly disabled?: boolean;
  readonly scheduledAtMs?: number | null;
  readonly scheduledLabel?: string;
  readonly goalMode?: boolean;
  readonly goalDisabledReason?: string;
  readonly canCompact?: boolean;
  readonly compactionDisabled?: boolean;
  readonly contextWindowInfo?: ContextWindowUsageInput | null;
  readonly onOpenScheduleDialog?: () => void;
  readonly onTriggerCompaction?: () => void;
  readonly onToggleGoalMode?: () => void;
  readonly onPickFilesAndFolders?: () => void;
  readonly onPickImages?: () => void;
  readonly onOpenIntent?: () => void;
}

/**
 * 输入区左侧 `+` 添加菜单（对齐 session-menu-controller.js:840,1910）：
 * - 用户要求左侧“+”菜单从上到下固定为定时发送、压缩、目标、文件和文件夹、图片，并按当前会话/面板能力同步禁用与同行说明；
 * - 用户要求临时侧边直接移除“目标”按钮，/ 菜单需同步隐藏；三端新建页均稳定展示禁用态“压缩”（除非实例明确不支持），Antigravity 目标入口按 ACP 动态能力探测开放。
 */
export function ComposerAddMenuButton({
  capabilities,
  creating = false,
  isSidePane = false,
  disabled = false,
  scheduledAtMs = null,
  scheduledLabel = "",
  goalMode = false,
  goalDisabledReason = "",
  canCompact = true,
  compactionDisabled = false,
  contextWindowInfo = null,
  onOpenScheduleDialog,
  onTriggerCompaction,
  onToggleGoalMode,
  onPickFilesAndFolders,
  onPickImages,
  onOpenIntent,
}: ComposerAddMenuButtonProps) {
  const usage = useMemo(() => (contextWindowInfo ? contextUsage(contextWindowInfo) : null), [contextWindowInfo]);
  const compactUsageText = compactUsageDescription(usage);

  const items = useMemo<PopoverMenuItem[]>(() => {
    const list: PopoverMenuItem[] = [];
    // 1. 定时发送（同行说明）
    if (capabilities.canUseGoalAndSchedule && !isSidePane) {
      list.push({
        id: "schedule",
        label: "定时发送",
        icon: <Icon name="clock" size={14} />,
        description: scheduledAtMs ? scheduledLabel || "已设置定时" : "定时自动发送",
        descriptionPlacement: "inline",
        disabled: disabled || goalMode || !onOpenScheduleDialog,
        onSelect: () => onOpenScheduleDialog?.(),
      });
    }
    // 2. 压缩（同行说明；三端新建页稳定展示禁用态“压缩”，除非实例明确不支持）
    if (canCompact) {
      list.push({
        id: "compact",
        label: "压缩",
        icon: <Icon name="eraser" size={14} />,
        description: creating ? "开始会话后可用" : compactUsageText || "压缩当前上下文",
        descriptionPlacement: "inline",
        disabled: disabled || creating || compactionDisabled || !onTriggerCompaction,
        onSelect: () => onTriggerCompaction?.(),
      });
    }
    // 3. 目标（同行说明；临时侧边直接移除）
    if (capabilities.canUseGoalAndSchedule && !isSidePane) {
      list.push({
        id: "goal",
        label: "目标",
        icon: <Icon name="sparkles" size={14} />,
        description: goalMode ? "点击取消目标模式" : goalDisabledReason || "持续推进直到目标完成",
        descriptionPlacement: "inline",
        disabled: disabled || Boolean(scheduledAtMs) || Boolean(goalDisabledReason) || !onToggleGoalMode,
        onSelect: () => onToggleGoalMode?.(),
      });
    }
    // 4. 文件和文件夹
    list.push({
      id: "files",
      label: "文件和文件夹",
      icon: <Icon name="folder" size={14} />,
      disabled: disabled || !capabilities.canManageAttachments || !onPickFilesAndFolders,
      onSelect: () => onPickFilesAndFolders?.(),
    });
    // 5. 图片
    list.push({
      id: "images",
      label: "图片",
      icon: <Icon name="file" size={14} />,
      disabled: disabled || !capabilities.canManageAttachments || !(onPickImages || onPickFilesAndFolders),
      onSelect: () => (onPickImages ? onPickImages() : onPickFilesAndFolders?.()),
    });
    return list;
  }, [
    canCompact,
    capabilities.canManageAttachments,
    capabilities.canUseGoalAndSchedule,
    compactUsageText,
    compactionDisabled,
    creating,
    disabled,
    goalDisabledReason,
    goalMode,
    isSidePane,
    onOpenScheduleDialog,
    onPickFilesAndFolders,
    onPickImages,
    onToggleGoalMode,
    onTriggerCompaction,
    scheduledAtMs,
    scheduledLabel,
  ]);

  if (items.length === 0) return null;

  return (
    <PopoverMenu
      items={items}
      side="top"
      align="start"
      menuWidth={300}
      popupAutoWidth={false}
      onOpenChange={open => {
        if (open) onOpenIntent?.();
      }}
      trigger={
        <button
          type="button"
          data-role="composer-attach-btn"
          aria-label="添加消息选项、文件或图片"
          title="添加消息选项、文件或图片"
          disabled={disabled}
          className="elves-focus-ring inline-grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-[8px] border-0 bg-transparent text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon name="plus" size={15} />
        </button>
      }
    />
  );
}

/* ---------- 2. 合并后的模型 + 思考深度复合弹层（W-17：250～350px 自适应 + 两组独立滚动） ---------- */

export interface ComposerModelEffortMenuProps {
  readonly isMainPane?: boolean;
  readonly models: readonly ComposerModelCapability[];
  readonly selectedModelId: string;
  readonly reasoningEffort: string;
  readonly allowUltraEffort?: boolean;
  readonly canSwitchEffort?: boolean;
  readonly disabled?: boolean;
  readonly onModelChange?: (modelId: string, nextReasoningEffort?: string) => void;
  readonly onReasoningEffortChange?: (effort: string) => void;
  readonly onOpenIntent?: () => void;
}

/**
 * 合并后的模型 + 思考深度复合弹层（W-17 修复 + 对齐 session-menu-controller.js:531,549,592 与 model-choice.js:40）：
 * - 使用 `menuWidth: "model"`（`MODEL_MENU_MIN_WIDTH = 250px` ～ `MODEL_MENU_MAX_WIDTH = 350px` 自适应），不再写死 320px；
 * - 用户要求共用菜单项，但模型与思考深度的选择、独立滚动和焦点恢复仍归本模块管理；
 * - 用户要求（OPT-001）：已有模型目录优先展示，更新在后台静默完成，不打断选择；与提示词优化共用同一份按实例保存的目录缓存：
 *   有缓存时模型与思考深度立即可选、保存按钮不因读取而禁用，回包只替换选项并保留用户此刻选择的模型与思考深度（所选模型不在目录才回退）；
 *   无缓存时保持“正在读取模型…”并禁用，已有缓存时刷新失败不清空、不弹错误；
 * - 用户要求所有会话实例统一支持按实例隐藏模型；完整目录保留用于当前模型和能力判断，仅过滤可重新选择的条目；
 * - 用户要求切换模型不丢弃思考深度，Claude 和 Codex 的已有及新建会话共用此规则：
 *   必须先读取当前深度再更新模型；仅在目标模型未报告支持原深度时才回退到其可用默认值；
 * - 用户要求深度和模型成对记忆；旧模型失效、能力变化或切换模型后不能套用另一模型的等级。
 */
export function ComposerModelEffortMenu({
  isMainPane = false,
  models,
  selectedModelId,
  reasoningEffort,
  allowUltraEffort = true,
  canSwitchEffort = true,
  disabled = false,
  onModelChange,
  onReasoningEffortChange,
  onOpenIntent,
}: ComposerModelEffortMenuProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchLatched, setSearchLatched] = useState(false);

  const visibleModels = useMemo(() => models.filter(m => m.hidden !== true), [models]);
  const activeModel = useMemo(() => models.find(m => m.id === selectedModelId) ?? visibleModels[0] ?? null, [models, selectedModelId, visibleModels]);
  const effortOptions = useMemo(
    () => (canSwitchEffort ? resolveComposerReasoningEffortOptions(activeModel, { allowUltra: allowUltraEffort }) : []),
    [activeModel, allowUltraEffort, canSwitchEffort],
  );

  const showSearch = shouldShowMenuSearch("auto", visibleModels.length, searchLatched);

  useEffect(() => {
    if (open && showSearch && !searchLatched) {
      setSearchLatched(true);
    }
    if (!open) {
      setQuery("");
      setSearchLatched(false);
    }
  }, [open, searchLatched, showSearch]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    if (!trimmedQuery) return visibleModels;
    return visibleModels.filter(m => `${m.displayName || ""} ${m.id}`.toLowerCase().includes(trimmedQuery));
  }, [trimmedQuery, visibleModels]);

  if (visibleModels.length === 0 && !activeModel) return null;

  const modelLabel = activeModel?.displayName || selectedModelId || "选择模型";
  const activeEffortOption = effortOptions.find(opt => opt.value === reasoningEffort) ?? null;
  const effortLabel = activeEffortOption ? activeEffortOption.label : reasoningEffort ? formatReasoningEffortLabel(reasoningEffort) : "";
  const triggerText = effortOptions.length > 0 && effortLabel ? `${modelLabel} · ${effortLabel}` : modelLabel;

  const showHiddenCurrent =
    Boolean(selectedModelId) &&
    (!activeModel || activeModel.hidden === true) &&
    `${activeModel?.displayName || ""} ${selectedModelId}`.toLowerCase().includes(trimmedQuery);

  const popupWidthStyle = resolveMenuPopupWidthStyle({
    menuWidth: "model",
    menuMinWidth: MODEL_MENU_MIN_WIDTH,
    menuMaxWidth: MODEL_MENU_MAX_WIDTH,
    searchMode: "auto",
  });

  const handleSelectModel = (target: ComposerModelCapability) => {
    const supported = resolveComposerReasoningEffortOptions(target, { allowUltra: allowUltraEffort }).map(o => o.value);
    const preferred = reasoningEffort || target.defaultReasoningEffort || "";
    const resolvedEffort = supported.length > 0 ? clampReasoningEffort(target.id, preferred || supported[0] || "", supported) : "";
    onModelChange?.(target.id, resolvedEffort);
    if (resolvedEffort && resolvedEffort !== reasoningEffort) {
      onReasoningEffortChange?.(resolvedEffort);
    }
    setOpen(false);
  };

  return (
    <PopoverRoot
      open={open}
      onOpenChange={nextOpen => {
        setOpen(nextOpen);
        if (nextOpen) onOpenIntent?.();
      }}
    >
      <PopoverTrigger
        render={
          <button
            id={isMainPane ? "model-button" : undefined}
            type="button"
            data-role="composer-model-effort-trigger"
            data-menu-width="model"
            aria-label={`选择模型与${REASONING_EFFORT_FIELD_LABEL}：${triggerText}`}
            disabled={disabled}
            className="elves-focus-ring inline-flex h-7 max-w-[240px] cursor-pointer items-center gap-1 rounded-[8px] border border-transparent bg-transparent px-2 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary select-none hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
          >
            <span className="truncate">{triggerText}</span>
            <Icon name="chevronDown" size={12} className="shrink-0 text-muted" />
          </button>
        }
      />

      <PopoverContent
        id={isMainPane ? "model-settings" : undefined}
        side="top"
        align="start"
        aria-label={`模型与${REASONING_EFFORT_FIELD_LABEL}`}
        data-role="composer-model-effort-menu"
        data-menu-width="model"
        style={popupWidthStyle}
        className="flex flex-col overflow-hidden p-1.5"
      >
        {showSearch ? (
          <div className="shrink-0 px-1 pb-1.5">
            <SearchInput
              aria-label="搜索模型"
              placeholder="搜索模型…"
              value={query}
              onChange={event => setQuery(event.target.value)}
              onClear={() => setQuery("")}
            />
          </div>
        ) : null}

        <div data-role="model-options-group" className="flex max-h-[220px] min-h-0 flex-col overflow-y-auto">
          <div
            role="presentation"
            className="shrink-0 px-[var(--menu-item-padding-inline,10px)] pt-[5px] pb-[3px] text-[length:var(--menu-description-font-size,11px)] leading-[1.4] text-muted select-none"
          >
            模型
          </div>
          {showHiddenCurrent ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked="true"
              disabled
              className="flex w-full items-center justify-between gap-2 rounded-[8px] border-0 bg-hover/60 px-2 py-1.5 text-left text-[length:var(--control-font-size-sm,12px)] text-muted opacity-70"
            >
              <span className="flex min-w-0 flex-col">
                <span className="truncate font-medium text-fg">{activeModel?.displayName || selectedModelId}</span>
                <span className="truncate text-[length:var(--menu-description-font-size,11px)]">
                  {activeModel?.hidden ? "当前所选模型，已在实例设置中隐藏" : "当前会话模型，原生模型列表暂未提供"}
                </span>
              </span>
              <Icon name="check" size={13} className="shrink-0 text-accent-text" />
            </button>
          ) : null}
          {filteredModels.length === 0 ? (
            <div className="px-2 py-2.5 text-[length:var(--menu-description-font-size,11px)] text-muted">
              {models.length > 0 && visibleModels.length === 0 ? "当前实例的模型均已隐藏，可在会话实例设置中恢复显示" : "没有匹配的模型，请修改搜索条件"}
            </div>
          ) : (
            filteredModels.map(item => {
              const selected = item.id === selectedModelId;
              const label = item.displayName || item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  title={label}
                  onClick={() => handleSelectModel(item)}
                  className={cn(
                    "elves-focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2 py-1.5 text-left text-[length:var(--control-font-size-sm,12px)]",
                    selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/65",
                  )}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate font-medium">{label}</span>
                    {item.displayName && item.displayName !== item.id ? (
                      <span className="truncate text-[length:var(--menu-description-font-size,11px)] text-muted">{item.id}</span>
                    ) : null}
                  </span>
                  {selected ? <Icon name="check" size={13} className="shrink-0 text-accent-text" /> : null}
                </button>
              );
            })
          )}
        </div>

        {effortOptions.length > 0 ? (
          <div data-role="effort-options-group" className="mt-1 flex max-h-[160px] shrink-0 flex-col overflow-y-auto border-t border-line pt-1">
            <div
              role="presentation"
              className="shrink-0 px-[var(--menu-item-padding-inline,10px)] pt-[5px] pb-[3px] text-[length:var(--menu-description-font-size,11px)] leading-[1.4] text-muted select-none"
            >
              {REASONING_EFFORT_FIELD_LABEL}
            </div>
            {effortOptions.map(opt => {
              const selected = opt.value === reasoningEffort;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => {
                    onReasoningEffortChange?.(opt.value);
                    setOpen(false);
                  }}
                  className={cn(
                    "elves-focus-ring flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] border-0 px-2 py-1.5 text-left text-[length:var(--control-font-size-sm,12px)]",
                    selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/65",
                  )}
                >
                  <span className="truncate">{opt.label}</span>
                  {selected ? <Icon name="check" size={13} className="shrink-0 text-accent-text" /> : null}
                </button>
              );
            })}
          </div>
        ) : null}
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 3. 权限模式选择（紧邻 `+`、侧边隐藏、待生效与 CLI 实际权限分别展示） ---------- */

export interface ComposerPermissionSelectProps {
  readonly backend: ConversationBackend;
  readonly isSidePane?: boolean;
  readonly visible?: boolean;
  readonly permissionMode: string;
  readonly pendingMode?: string | null;
  readonly effectiveMode?: string | null;
  readonly allowBypass?: boolean;
  readonly disabled?: boolean;
  readonly onPermissionModeChange?: (mode: string) => void;
  readonly onOpenIntent?: () => void;
}

/**
 * 权限模式入口（对齐 composer-dom.js:195 与 permissions.js:91,120,148,195,202,240）：
 * - 用户要求权限紧邻“+”；小屏只展示图标，空白由此入口后的自动外边距吸收；
 * - 用户要求侧边继承创建时的主会话权限且不显示权限按钮；加载中也按关联视图隐藏，避免短暂闪出入口；
 * - 用户要求 Claude 与 Antigravity 新建均沿用当前实例记住的权限；没有记住选择时继承实例默认权限设置；
 * - 用户要求实例全局已将默认权限设为 bypassPermissions 时，视为该实例已明确允许绕过权限；这样已有会话也能显示该选项，后端会用同一实例配置再次校验，不能只靠前端放开；
 * - 用户要求切换不能影响正常会话：选中值与 CLI 实际权限分别展示，待生效不冒充已切换，也不锁住发送；
 * - 用户要求未主动切换时不显示待生效；只有对应切换仍在等待且原生值尚未达到目标才说明；
 * - 用户要求两类实例都记住新建选择；按远程授权及实例保存，不修改原生全局配置。
 */
export function ComposerPermissionSelect({
  backend,
  isSidePane = false,
  visible = true,
  permissionMode,
  pendingMode = null,
  effectiveMode = null,
  allowBypass = true,
  disabled = false,
  onPermissionModeChange,
  onOpenIntent,
}: ComposerPermissionSelectProps) {
  const options = useMemo<SelectOption<string>[]>(() => {
    const raw = PERMISSION_MODES_BY_BACKEND[backend];
    return raw
      .filter(opt => allowBypass || opt.value !== "bypassPermissions")
      .map(opt => ({
        value: opt.value,
        label: opt.label,
        description: opt.description,
        icon: <Icon name={opt.elevated ? "permissionFull" : "permissionAsk"} size={13} />,
      }));
  }, [allowBypass, backend]);

  if (!visible || isSidePane || options.length === 0) return null;

  const showPendingNote = Boolean(pendingMode && effectiveMode && pendingMode !== effectiveMode);
  const noteText = showPendingNote ? `已请求切换权限，CLI 当前实际为「${effectiveMode}」，不影响继续发送。` : undefined;

  return (
    <Select
      ariaLabel="权限模式"
      options={options}
      value={permissionMode}
      onValueChange={nextValue => onPermissionModeChange?.(nextValue)}
      onOpenChange={open => {
        if (open) onOpenIntent?.();
      }}
      size="sm"
      width="auto"
      compact
      searchMode="off"
      note={noteText}
      notePosition={backend === "claude" ? "top" : "bottom"}
      side="top"
      align="start"
      disabled={disabled}
      className="max-sm:min-w-0 max-sm:px-2"
      renderValue={selected => (
        <span className="inline-flex items-center gap-1">
          {selected?.icon}
          <span className="hidden sm:inline">{selected?.label || "权限"}</span>
        </span>
      )}
    />
  );
}
