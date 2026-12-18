import {
  Icon,
  type IconName,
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
import { useEffect, useMemo, useRef, useState } from "react";
import { compactUsageDescription, contextUsage } from "../../protocol/composer/metrics";
import type { ContextWindowUsageInput } from "./ComposerFooterBar";
import {
  type ComposerModelCapability,
  type ConversationBackend,
  type ConversationPaneCapabilities,
  PERMISSION_MODES_BY_BACKEND,
  type PermissionModeOption,
  REASONING_EFFORT_FIELD_LABEL,
  clampReasoningEffort,
  formatReasoningEffortLabel,
  resolveComposerReasoningEffortOptions,
} from "./conversationModel";

/* ---------- 1. `+` 添加菜单（300px 宽，固定 5 项顺序 + 专属图标 + 前三项同行说明） ---------- */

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
 * 输入区左侧 `+` 添加菜单（C-10 + C-11，对齐 session-menu-controller.js:840,1910 与 conversation.css:1251）：
 * - 用户要求「+」为 30×30px 圆形按钮并恢复正常前景色（text-fg），在悬停、按下和展开时沿用输入框悬停底色；
 * - 用户要求左侧“+”菜单宽 300px、从上到下固定为定时发送、压缩、目标、文件和文件夹、图片及旧版专属图标；
 * - 用户要求临时侧边直接移除“目标”按钮，/ 菜单需同步隐藏；三端新建页均稳定展示禁用态“压缩”（除非实例明确不支持）。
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
        // 按 v0.1.3 基线还原（UIP-0197，baseline-src composer-rules.js:1402 & ui/icons.js:74,195）：
        // “定时发送”使用 16×16 逆时针箭头表盘图标 recent（路径哈希 fd34690a、stroke-width 1.3），尺寸 13px×13px，桌面与手机共用。
        icon: <Icon name="recent" size="13px" className="text-muted" />,
        // 按 v0.1.3 基线还原（UIP-0198，baseline-src composer-rules.js:1404）：未设置定时时的同行说明文案（桌面与手机共用）。
        description: scheduledAtMs ? scheduledLabel || "已设置定时" : "设置未来 24 小时内的发送时间",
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
        icon: <Icon name="compactContext" size="1em" className="text-muted" />,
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
        icon: <Icon name="target" size="1em" className="text-muted" />,
        // 按 v0.1.3 基线还原（UIP-0199，baseline-src composer-rules.js:1439）：目标项默认同行说明文案（桌面与手机共用）。
        description: goalMode ? "点击取消目标模式" : goalDisabledReason || "设置要持续追求的目标",
        descriptionPlacement: "inline",
        disabled: disabled || Boolean(scheduledAtMs) || Boolean(goalDisabledReason) || !onToggleGoalMode,
        onSelect: () => onToggleGoalMode?.(),
      });
    }
    // 4. 文件和文件夹
    list.push({
      id: "files",
      label: "文件和文件夹",
      icon: <Icon name="folderClosed" size="1em" className="text-muted" />,
      disabled: disabled || !capabilities.canManageAttachments || !onPickFilesAndFolders,
      onSelect: () => onPickFilesAndFolders?.(),
    });
    // 5. 图片
    list.push({
      id: "images",
      label: "图片",
      icon: <Icon name="image" size="1em" className="text-muted" />,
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
    // 按 v0.1.3 基线还原（UIP-0202，baseline-src ui/popup.js:229-245 & session-menu-controller.js:185-200）：
    // ＋ 弹出菜单显式声明无障碍名称「添加附件或会话操作」、触发器声明 aria-haspopup="menu"，配合 PopoverMenu 仅暴露单层 role="menu"（桌面与手机共用）。
    <PopoverMenu
      items={items}
      side="top"
      menuWidth={300}
      popupAutoWidth={false}
      menuLabel="添加附件或会话操作"
      className="composer-add-popup"
      onOpenChange={open => {
        if (open) onOpenIntent?.();
      }}
      trigger={
        <button
          type="button"
          data-role="composer-attach-btn"
          aria-label="添加附件或会话操作"
          aria-haspopup="menu"
          title="添加附件或会话操作"
          disabled={disabled}
          // 按 v0.1.3 基线还原（UIP-0200，baseline-src style.css:2727-2731）：展开/按下/键盘聚焦与细指针悬停底色统一使用 --composer-hover（暗色 rgb(69,69,69)），触屏端不保留悬停底色。
          className="composer-add-button elves-focus-ring inline-grid h-[30px] w-[30px] shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-fg [@media(hover:hover)_and_(pointer:fine)]:hover:enabled:bg-composer-hover active:enabled:bg-composer-hover [:root:not([data-input-modality=pointer])_&]:focus-visible:bg-composer-hover aria-expanded:bg-composer-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Icon name="plus" size={16} />
        </button>
      }
    />
  );
}

/* ---------- 2. 合并后的模型 + 思考深度复合弹层（W-17 + C-13 + S6-③） ---------- */

export interface ComposerModelEffortMenuProps {
  readonly isMainPane?: boolean;
  readonly backend?: ConversationBackend;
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

interface NormalizedModelEntry {
  readonly id: string;
  readonly displayName: string;
  readonly raw: ComposerModelCapability;
}

/** 防御性读取模型 ID（兼容上游或接口对象传入 `model` 字段而缺失 `id` 字段的情形，根治 S6-③）。 */
function resolveModelEntryId(item: ComposerModelCapability): string {
  const direct = typeof item.id === "string" ? item.id.trim() : "";
  if (direct) return direct;
  const legacyModel = item.model;
  return typeof legacyModel === "string" ? legacyModel.trim() : "";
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

/**
 * 合并后的模型 + 思考深度复合弹层（C-13 + S6-③ + W-17，对齐 session-menu-controller.js:531,549,592 与 conversation.css:323,352-356,462-465）：
 * - 触发器为无边框、无下箭头、无 `·` 中点分隔的简洁文本按钮（空格分隔模型名与思考深度，如 `GPT-5.4 中`）；
 * - 弹层使用 `menuWidth: "model"`（`MODEL_MENU_MIN_WIDTH = 250px` ～ `MODEL_MENU_MAX_WIDTH = 350px` 自适应），不再写死 320px；
 * - 搜索框关闭前置放大镜图标（`showSearchIcon={false}`），去多余可见分组标题（保留 1px 分隔线与两组独立滚动），恢复完整弹层可用高度；
 * - 用户要求切换模型不丢弃思考深度：先读取当前深度，仅在目标模型不支持原深度时回退其可用默认值。
 */
export function ComposerModelEffortMenu({
  isMainPane = false,
  backend,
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

  const normalizedModels = useMemo<readonly NormalizedModelEntry[]>(
    () =>
      models
        .map(raw => {
          const id = resolveModelEntryId(raw);
          if (!id) return null;
          return {
            id,
            displayName: (raw.displayName || "").trim() || id,
            raw: raw.id === id ? raw : { ...raw, id },
          };
        })
        .filter((entry): entry is NormalizedModelEntry => entry !== null),
    [models],
  );

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const visibleModels = useMemo(() => normalizedModels.filter(m => m.raw.hidden !== true), [normalizedModels]);
  // 按 v0.1.3 基线还原（UIP-0204）：通过 findComposerModelEntry 支持 Claude 模型别名（resolvedModel / equivalentModels）匹配展示友好名称。
  const activeEntry = useMemo(() => {
    if (!selectedModelId) return visibleModels[0] ?? null;
    const matchedRaw = findComposerModelEntry(
      normalizedModels.map(m => m.raw),
      selectedModelId,
      backend,
    );
    if (!matchedRaw) return null;
    const matchedId = resolveModelEntryId(matchedRaw);
    return normalizedModels.find(m => m.raw === matchedRaw || m.id === matchedId) ?? null;
  }, [backend, normalizedModels, selectedModelId, visibleModels]);
  const effortOptions = useMemo(
    () => (canSwitchEffort ? resolveComposerReasoningEffortOptions(activeEntry?.raw, { allowUltra: allowUltraEffort }) : []),
    [activeEntry, allowUltraEffort, canSwitchEffort],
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
    return visibleModels.filter(m => `${m.displayName} ${m.id}`.toLowerCase().includes(trimmedQuery));
  }, [trimmedQuery, visibleModels]);

  if (visibleModels.length === 0 && !activeEntry && !selectedModelId) return null;

  const modelLabel = activeEntry?.displayName || selectedModelId || "选择模型";
  const activeEffortOption = effortOptions.find(opt => opt.value === reasoningEffort) ?? null;
  const effortLabel = activeEffortOption ? activeEffortOption.label : reasoningEffort ? formatReasoningEffortLabel(reasoningEffort) : "";
  const showEffortLabel = effortOptions.length > 0 && Boolean(effortLabel);
  const triggerTitle = `模型：${modelLabel}${showEffortLabel ? ` · ${REASONING_EFFORT_FIELD_LABEL}：${effortLabel}` : ""}`;

  const showHiddenCurrent =
    Boolean(selectedModelId) &&
    (!activeEntry || activeEntry.raw.hidden === true) &&
    `${activeEntry?.displayName || ""} ${selectedModelId}`.toLowerCase().includes(trimmedQuery);

  const popupWidthStyle = resolveMenuPopupWidthStyle({
    menuWidth: "model",
    menuMinWidth: MODEL_MENU_MIN_WIDTH,
    menuMaxWidth: MODEL_MENU_MAX_WIDTH,
    searchMode: "auto",
  });

  // 用户要求（DESIGN.md 第 54.1 条 & 2026-12-16 反馈）：
  // 仅当当前展示列表中存在任一模型显示第二行副标题（或隐藏当前项说明）时，才启用双行基线并将无第二行项的名称留在第一行、第二行留空；
  // 若当前展示的模型全部只有单行名称（无第二行），则按单行高度（32px）垂直居中展示，与公共 Select / PopoverMenu 保持一致。
  const modelsHaveBelowDescription = useMemo(
    () =>
      showHiddenCurrent ||
      filteredModels.some(entry => Boolean(entry.raw.displayName && entry.raw.displayName.trim() && entry.raw.displayName.trim() !== entry.id)),
    [filteredModels, showHiddenCurrent],
  );

  const handleSelectModel = (entry: NormalizedModelEntry) => {
    const supported = resolveComposerReasoningEffortOptions(entry.raw, { allowUltra: allowUltraEffort }).map(o => o.value);
    const preferred = reasoningEffort || entry.raw.defaultReasoningEffort || "";
    const resolvedEffort = supported.length > 0 ? clampReasoningEffort(entry.id, preferred || supported[0] || "", supported) : "";
    onModelChange?.(entry.id, resolvedEffort);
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
        ref={triggerRef}
        render={
          <button
            id={isMainPane ? "model-button" : undefined}
            type="button"
            data-role="composer-model-effort-trigger"
            data-menu-width="model"
            // 按 v0.1.3 基线还原（UIP-0120 / UIP-0212，baseline-src session-composer.js:424,1893-1897）：触发按钮 aria-label 固定为「选择模型与思考深度」，当前模型与思考深度由 title 提示（桌面与手机共用）。
            aria-label={`选择模型与${REASONING_EFFORT_FIELD_LABEL}`}
            aria-haspopup="menu"
            title={triggerTitle}
            disabled={disabled}
            // 按 v0.1.3 基线还原（UIP-0115 / UIP-0117 / UIP-0118 / UIP-0122 / UIP-0206 / UIP-0207 / UIP-0209，baseline-src style.css:471,1356,1377-1378,1444,1923）：
            // 圆角 --radius-control(8px)、外层 overflow:hidden + text-overflow:ellipsis、展开/键盘聚焦与细指针悬停底色 --composer-hover（暗色 rgb(69,69,69)），桌面与手机共用。
            className="model-button elves-focus-ring inline-flex max-w-[260px] min-w-0 flex-[0_1_auto] cursor-pointer items-center gap-1.5 overflow-hidden rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[7px] py-[5px] text-[length:var(--control-font-size-md,13px)] text-ellipsis whitespace-nowrap select-none [@media(hover:hover)_and_(pointer:fine)]:hover:enabled:bg-composer-hover [:root:not([data-input-modality=pointer])_&]:focus-visible:bg-composer-hover aria-expanded:bg-composer-hover disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:min-h-[36px] max-[760px]:max-w-full"
          >
            <span className="model-name min-w-0 truncate text-fg">{modelLabel}</span>
            {showEffortLabel ? <span className="model-effort shrink-0 text-muted">{effortLabel}</span> : null}
          </button>
        }
      />

      {/* 按 v0.1.3 基线还原（UIP-0119 / UIP-0210 / UIP-0211，baseline-src composer-rules.js:1304,1312-1314 & session-menu-controller.js:549-585）：模型与思考深度复合弹层声明 role="menu"，max-height 上限 min(560px, 80dvh, available-height)，思考深度分组 max-height 按 max(0px, (可用上限 - 80px) * 0.45) 计算（560px 时为 216px，桌面与手机共用）。 */}
      <PopoverContent
        id={isMainPane ? "model-settings" : undefined}
        role="menu"
        open={open}
        anchorRef={triggerRef}
        side="top"
        initialFocus={false}
        aria-label={`模型与${REASONING_EFFORT_FIELD_LABEL}`}
        data-role="composer-model-effort-menu"
        data-menu-width="model"
        style={popupWidthStyle}
        className="model-settings flex [--model-menu-max-height:min(560px,var(--popup-max-height,80dvh),var(--available-height,80dvh))] max-h-[var(--model-menu-max-height)] flex-col overflow-hidden p-[var(--menu-padding,4px)]"
      >
        {showSearch ? (
          <div className="shrink-0 p-[var(--menu-padding,4px)]">
            <SearchInput
              size="sm"
              showSearchIcon={false}
              clearOnEscape={false}
              aria-label="搜索模型"
              placeholder="搜索模型..."
              className="menu-search-wrap w-full bg-composer [--ui-input-pad-x:8px]"
              inputClassName="menu-search text-[length:var(--menu-search-font-size,12px)]"
              value={query}
              onChange={event => setQuery(event.target.value)}
              onClear={() => setQuery("")}
            />
          </div>
        ) : null}

        {/* 按 v0.1.3 基线还原（UIP-0205）：1px 分隔线归属 .model-options 底部（高 197px），使 .effort-options 精确为 164px（5 档×32px+4px）且弹层总高 371px。 */}
        <div
          data-role="model-options-group"
          role="group"
          aria-label="模型"
          className={cn(
            "model-options flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
            effortOptions.length > 0 && "border-b border-menu-divider pb-[var(--menu-padding,4px)]",
          )}
        >
          {showHiddenCurrent ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked="true"
              aria-label={activeEntry?.displayName || selectedModelId}
              disabled
              className={cn(
                "flex w-full shrink-0 items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-muted opacity-45",
                modelsHaveBelowDescription ? "min-h-[var(--menu-item-described-height,52px)]" : "min-h-[var(--menu-item-height,32px)]",
              )}
            >
              <span className="flex min-w-0 flex-1 flex-col gap-[var(--menu-label-gap,4px)]">
                <span className="truncate text-fg">{activeEntry?.displayName || selectedModelId}</span>
                <span className="truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5]">
                  {activeEntry?.raw.hidden ? "当前所选模型，已在实例设置中隐藏" : "当前会话模型，原生模型列表暂未提供"}
                </span>
              </span>
              {/* 用户要求全项目菜单选中勾号统一使用“✓”并与文字等大（product-behavior.md:243）。 */}
              <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center text-fg">
                ✓
              </span>
            </button>
          ) : null}
          {filteredModels.length === 0 ? (
            <div className="menu-empty px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">
              {normalizedModels.length > 0 && visibleModels.length === 0
                ? "当前实例的模型均已隐藏，可在会话实例设置中恢复显示"
                : "没有匹配的模型，请修改搜索条件"}
            </div>
          ) : (
            filteredModels.map(entry => {
              const selected = activeEntry ? entry.id === activeEntry.id : entry.id === selectedModelId;
              const hasSeparateId = Boolean(entry.raw.displayName && entry.raw.displayName.trim() && entry.raw.displayName.trim() !== entry.id);
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  // 按 v0.1.3 基线还原（UIP-0213，baseline-src ui/menu-parts.js:158 & session-menu-controller.js:579-585）：模型菜单项显式声明 aria-label 为主名称，不拼入副标题 ID（桌面与手机共用）。
                  aria-label={entry.displayName}
                  title={entry.displayName}
                  onClick={() => handleSelectModel(entry)}
                  className={cn(
                    "elves-focus-ring flex w-full shrink-0 cursor-pointer items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none hover:bg-hover",
                    modelsHaveBelowDescription ? "min-h-[var(--menu-item-described-height,52px)]" : "min-h-[var(--menu-item-height,32px)]",
                  )}
                >
                  <span className="model-option-label flex min-w-0 flex-1 flex-col gap-[var(--menu-label-gap,4px)]">
                    <span className="menu-item-name truncate">{entry.displayName}</span>
                    {hasSeparateId ? (
                      <span className="menu-description truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">
                        {entry.id}
                      </span>
                    ) : modelsHaveBelowDescription ? (
                      /* 用户要求：模型菜单没有第二行消息时，模型名称仍停留在第一行位置、第二行空出（按说明字号 1.5em 精确占位且不污染文本内容）。 */
                      <span
                        aria-hidden="true"
                        data-slot="menu-description-spacer"
                        className="menu-description block h-[1.5em] max-w-full min-w-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.5]"
                      />
                    ) : null}
                  </span>
                  {/* 用户要求全项目菜单选中勾号统一使用“✓”并与文字等大，不额外加粗（product-behavior.md:209,243）。 */}
                  <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
                    {selected ? "✓" : ""}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {effortOptions.length > 0 ? (
          // 按 v0.1.3 基线还原（UIP-0119，baseline-src composer-rules.js:1310,1314）：思考深度分组 max-height 为 max(0px, (弹层上限 - 80px) * 0.45)，560px 时精确为 216px，窄高视口与手机随 --available-height 等比收紧。
          <div
            data-role="effort-options-group"
            role="group"
            aria-label={REASONING_EFFORT_FIELD_LABEL}
            className="effort-options flex max-h-[max(0px,calc((var(--model-menu-max-height)_-_80px)_*_0.45))] shrink-0 flex-col overflow-y-auto overscroll-contain pt-[var(--menu-padding,4px)]"
          >
            {effortOptions.map(opt => {
              const selected = opt.value === reasoningEffort;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  aria-label={opt.label}
                  onClick={() => {
                    onReasoningEffortChange?.(opt.value);
                    setOpen(false);
                  }}
                  className="elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full shrink-0 cursor-pointer items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none hover:bg-hover"
                >
                  <span className="menu-item-name truncate">{opt.label}</span>
                  {/* 用户要求全项目菜单选中勾号统一使用“✓”并与文字等大，不额外加粗（product-behavior.md:209,243）。 */}
                  <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
                    {selected ? "✓" : ""}
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 3. 权限模式选择（C-12 + S4：无边框无箭头 + 三后端全量模式与 5 个 20px Claude 图标） ---------- */

export interface ComposerPermissionSelectProps {
  readonly backend: ConversationBackend;
  readonly isSidePane?: boolean;
  readonly visible?: boolean;
  readonly permissionMode: string;
  readonly supportedModes?: readonly string[] | null;
  readonly pendingMode?: string | null;
  readonly effectiveMode?: string | null;
  readonly allowBypass?: boolean;
  readonly disabled?: boolean;
  readonly onPermissionModeChange?: (mode: string) => void;
  readonly onOpenIntent?: () => void;
}

function isElevatedPermissionMode(backend: ConversationBackend, mode: string): boolean {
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

function resolvePermissionIconName(opt: PermissionModeOption): IconName {
  if (opt.icon) return opt.icon as IconName;
  return opt.elevated ? "permissionFull" : "permissionAsk";
}

/**
 * 权限模式入口（C-12 + S4，对齐 composer-dom.js:195 与 permissions.js:7-110,139-236）：
 * - 用户要求权限紧邻“+”；小屏折叠为 28×36px 纯图标，无边框无下拉箭头（`triggerVariant="toolbar-ghost"` + `hideChevron`）；
 * - 用户要求侧边继承创建时的主会话权限且不显示权限按钮；未宣告 `sessionPermissions` 时由 `visible=false` 隐藏；
 * - Codex（4 项）、Claude（5 项 + 5 个 20px Claude 图标）、Antigravity（4 项）与 6072e9be6 完全一致；
 * - Codex `full-access` / Claude & AGY `bypassPermissions` 入口与菜单项共用 `--permission-elevated-color` 警示色；
 * - 用户要求切换不能影响正常会话：选中值与 CLI 实际权限分别展示，待生效不冒充已切换，也不锁住发送。
 */
export function ComposerPermissionSelect({
  backend,
  isSidePane = false,
  visible = true,
  permissionMode,
  supportedModes = null,
  pendingMode = null,
  effectiveMode = null,
  allowBypass = true,
  disabled = false,
  onPermissionModeChange,
  onOpenIntent,
}: ComposerPermissionSelectProps) {
  const filteredDefinitions = useMemo<readonly PermissionModeOption[]>(() => {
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
  }, [allowBypass, backend, supportedModes]);

  const options = useMemo<SelectOption<string>[]>(
    () =>
      filteredDefinitions.map(opt => {
        const iconName = resolvePermissionIconName(opt);
        const elevated = Boolean(opt.elevated);
        return {
          value: opt.value,
          label: opt.label,
          description: opt.description,
          // 对齐 6072e9be6 conversation.css:384：提权选项（full-access / bypassPermissions）图标与主文字同步着色 --permission-elevated-color，菜单图标 1em。
          icon: <Icon name={iconName} size="1em" className={elevated ? "text-[color:var(--permission-elevated-color)]" : undefined} />,
          labelClassName: elevated ? "text-[color:var(--permission-elevated-color)]" : undefined,
        };
      }),
    [filteredDefinitions],
  );

  if (!visible || isSidePane || options.length === 0) return null;

  const displayMode = normalizeDisplayPermissionMode(backend, permissionMode, filteredDefinitions);
  const selectedDef = filteredDefinitions.find(opt => opt.value === displayMode) ?? null;
  const elevatedActive = isElevatedPermissionMode(backend, displayMode);
  const isCodex = backend === "codex";
  const showPendingNote = Boolean(pendingMode && effectiveMode && pendingMode !== effectiveMode);
  const defaultNote = isCodex
    ? undefined
    : backend === "antigravity"
      ? "通过官方 ACP 协议切换权限；无限制模式采用官方免确认参数"
      : "“绕过权限”仅在该实例 CLI 支持且已允许时显示";
  const effectiveLabel = effectiveMode
    ? (PERMISSION_MODES_BY_BACKEND[backend].find(opt => opt.value === effectiveMode || (effectiveMode === "manual" && opt.value === "default"))?.shortLabel ??
      PERMISSION_MODES_BY_BACKEND[backend].find(opt => opt.value === effectiveMode || (effectiveMode === "manual" && opt.value === "default"))?.label ??
      effectiveMode)
    : "";
  const buttonLabel = selectedDef?.shortLabel || selectedDef?.label || "权限";
  const noteText = showPendingNote
    ? `已选“${buttonLabel}”，待生效；${effectiveLabel ? `当前“${effectiveLabel}”` : "当前权限未知"}。原生允许时自动应用，不中断任务。`
    : defaultNote;

  return (
    <Select
      ariaLabel={showPendingNote ? `选择会话权限，已选${buttonLabel}，待生效` : `选择会话权限，当前为${buttonLabel}`}
      options={options}
      value={displayMode}
      allowEmpty
      onValueChange={nextValue => onPermissionModeChange?.(nextValue)}
      onOpenChange={open => {
        if (open) onOpenIntent?.();
      }}
      triggerVariant="toolbar-ghost"
      hideChevron
      size="sm"
      width="auto"
      searchMode="off"
      menuWidth={340}
      popupAutoWidth={false}
      popupMaxHeight={isCodex ? 360 : backend === "antigravity" ? 340 : 440}
      title={isCodex ? "应如何批准 Codex 操作？" : undefined}
      titleClassName="text-muted"
      help={isCodex ? { label: "了解更多", href: "https://developers.openai.com/codex/agent-approvals-security" } : undefined}
      popupHelpAfterTitle={isCodex}
      note={noteText}
      notePosition={isCodex ? "bottom" : "top"}
      noteClassName={isCodex ? "mt-[var(--menu-padding,4px)] border-t border-menu-divider" : "mx-2 mb-1 border-b border-menu-divider"}
      side="top"
      disabled={disabled}
      menuClassName={cn("composer-permissions-popup", `composer-${backend}-permissions-popup`)}
      className={cn(
        // 按 v0.1.3 基线还原（UIP-0216 桌面与手机连带）：过渡沿用 Select toolbar-ghost 的全局 button 0.15s ease，<=760px 同步重置四边内边距为 0（对齐 style.css:4094）
        "permission-button min-h-[30px] max-w-[150px] gap-[5px] rounded-[7px] px-1.5 py-1 text-[length:var(--control-font-size-md,13px)] whitespace-nowrap",
        "max-[760px]:h-9 max-[760px]:w-7 max-[760px]:max-w-7 max-[760px]:gap-0 max-[760px]:p-0",
        // 提权模式在常态、悬停与菜单展开态（aria-expanded=true）均保持警示色，不被 toolbar-ghost 的 text-fg 覆盖。
        elevatedActive
          ? "text-[color:var(--permission-elevated-color)] hover:not-disabled:text-[color:var(--permission-elevated-color)] aria-[expanded=true]:text-[color:var(--permission-elevated-color)]"
          : "text-muted aria-[expanded=true]:text-fg",
      )}
      renderValue={() => (
        <span className="inline-flex min-w-0 items-center gap-[5px] max-[760px]:gap-0">
          <Icon name={selectedDef ? resolvePermissionIconName(selectedDef) : "shield"} size={16} className="shrink-0" />
          <span className="permission-button-label min-w-0 truncate max-[760px]:hidden">{buttonLabel}</span>
        </span>
      )}
    />
  );
}
