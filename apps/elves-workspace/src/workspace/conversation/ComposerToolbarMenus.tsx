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
  cn,
  resolveMenuPopupWidthStyle,
  shouldShowMenuSearch,
} from "@elves/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  resolveComposerAddMenuDescriptors,
  resolveComposerPermissionControlState,
  type ComposerPermissionControlStateInput,
} from "../../protocol/composer/composer-rules";
import { compactUsageDescription, contextUsage } from "../../protocol/composer/metrics";
import {
  type BuildComposerAddMenuItemsInput,
  type ComposerAddMenuButtonExtendedProps,
  ComposerHoverTooltip,
  type ComposerModelEffortMenuExtendedProps,
  type ComposerPermissionSelectProps,
  HiddenCurrentModelOption,
  ModelEffortOptionButton,
  ModelMenuStatusNotices,
  deriveComposerPermissionView,
  focusSelectedModelMenuOption,
  handleAddMenuTriggerKeyDown,
  handleModelMenuKeyDown,
  installModelMenuDismissListeners,
  isComposerAddMenuTriggerDisabled,
  refreshAntigravityCatalogForAddMenu,
  resolveModelMenuEmptyMessage,
  resolveModelMenuOpenNotice,
  resolvePermissionIconName,
  runModelMenuOpenRefresh,
  shouldAutoCloseModelMenuOnStateChange,
  useAddMenuAutoFocus,
} from "./ComposerToolbarMenusParts";
import {
  type NormalizedComposerModelEntry,
  deriveComposerModelView,
  findComposerModelEntry,
  normalizeComposerModelEntries,
  normalizeDisplayPermissionMode,
  resolveModelEntryId,
  resolvePermissionMenuDefinitions,
} from "./composerViewModel";
import {
  type ComposerModelCapability,
  REASONING_EFFORT_FIELD_LABEL,
  clampReasoningEffort,
  formatReasoningEffortLabel,
  resolveComposerReasoningEffortOptions,
} from "./conversationModel";

export * from "./ComposerToolbarMenusParts";
export { findComposerModelEntry, normalizeDisplayPermissionMode };

/* ---------- 1. `+` 添加菜单（300px 宽，固定 5 项顺序 + 专属图标 + 前三项同行说明） ---------- */

type BuildComposerAddMenuItemsInputWithGuards = BuildComposerAddMenuItemsInput & {
  readonly guards?: unknown;
  readonly guardSnapshot?: unknown;
};

const ADD_MENU_PRESENTATION_SPEC = {
  schedule: { label: "定时发送", descriptionPlacement: "inline" as const, icon: () => <Icon name="recent" size="13px" className="text-muted" /> },
  compact: { label: "压缩", descriptionPlacement: "inline" as const, icon: () => <Icon name="compactContext" size="1em" className="text-muted" /> },
  goal: { label: "目标", descriptionPlacement: "inline" as const, icon: () => <Icon name="target" size="1em" className="text-muted" /> },
  files: { label: "文件和文件夹", icon: () => <Icon name="folderClosed" size="1em" className="text-muted" /> },
  images: { label: "图片", icon: () => <Icon name="image" size="1em" className="text-muted" /> },
} as const;

/**
 * 按 6072e9be6 恢复（LP-0478 / LP-0123 / LP-0126）：旧位置 assets/harness/features/composer/composer-rules.js:1453-1620。
 * 直接复用 protocol/composer/composer-rules.ts 的 buildComposerAddMenuOptions 与统一门禁（guards/guardSnapshot），
 * 保持固定 5 项顺序（定时发送、压缩、目标、文件和文件夹、图片）与 localFileInput 显隐/禁用边界。
 */
export function buildComposerAddMenuItems(input: BuildComposerAddMenuItemsInputWithGuards): PopoverMenuItem[] {
  return resolveComposerAddMenuDescriptors(input).map(opt => {
    const spec = ADD_MENU_PRESENTATION_SPEC[opt.id as keyof typeof ADD_MENU_PRESENTATION_SPEC] ?? ADD_MENU_PRESENTATION_SPEC.images;
    return {
      id: opt.id,
      label: opt.label || spec.label,
      icon: spec.icon(),
      ...(opt.description ? { description: opt.description } : {}),
      ...(opt.descriptionPlacement ? { descriptionPlacement: opt.descriptionPlacement } : {}),
      ...(opt.separatorBefore ? { separatorBefore: true } : {}),
      disabled: opt.disabled,
      onSelect: () => opt.action?.(),
    };
  });
}

/**
 * 输入区左侧 `+` 添加菜单（C-10 + C-11，对齐 session-menu-controller.js:840,1910,2031,2035-2069 与 conversation.css:1251）：
 * - 用户要求左侧“+”菜单从上到下固定为定时发送、压缩、目标、文件和文件夹、图片，并按当前会话/面板能力同步禁用与同行说明。（LP-0531 按 6072e9be6 恢复；定时发送项按 W1 待补 phase4-conversation-composer.test.mjs 租约后同步清理）
 * - 用户要求「+」为 30×30px 圆形按钮并恢复正常前景色（text-fg），在悬停、按下和展开时沿用输入框悬停底色；
 * - 用户要求临时侧边直接移除“目标”按钮，/ 菜单需同步隐藏；三端新建页均稳定展示禁用态“压缩”（除非实例明确不支持）；
 * - 按 6072e9be6 恢复（LP-0532）：点击或 ArrowDown/ArrowUp 展开前刷新 Antigravity 命令/Skill 目录、互斥关闭当前 Slash/@ 补全浮层并按方向聚焦首个或末尾可用项。
 */
export function ComposerAddMenuButton(props: ComposerAddMenuButtonExtendedProps) {
  const {
    backend,
    capabilities,
    isSidePane = false,
    contextWindowInfo = null,
    disabled = false,
    connected = true,
    threadId = null,
    thread = null,
    instanceId = "",
    projectId = null,
    onCloseAutocompleteMenus,
    onRefreshAntigravityCatalog,
    onOpenIntent,
  } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const pendingFocusEdgeRef = useRef<"first" | "last" | null>(null);
  const preparedCurrentOpenRef = useRef(false);
  const usage = useMemo(() => (contextWindowInfo ? contextUsage(contextWindowInfo) : null), [contextWindowInfo]);
  const compactUsageText = compactUsageDescription(usage);
  const items = useMemo<PopoverMenuItem[]>(() => buildComposerAddMenuItems({ ...props, compactUsageText }), [compactUsageText, props]);

  const prepareOpen = () => {
    refreshAntigravityCatalogForAddMenu({
      backend,
      isSidePane,
      connected,
      readOnly: capabilities.readOnly,
      hasSession: true,
      threadId,
      thread,
      instanceId,
      projectId,
      onRefreshAntigravityCatalog,
    });
    onCloseAutocompleteMenus?.();
    onOpenIntent?.();
  };

  useAddMenuAutoFocus(menuOpen, pendingFocusEdgeRef, preparedCurrentOpenRef);

  if (items.length === 0) return null;
  const triggerDisabled = isComposerAddMenuTriggerDisabled(items, disabled);

  return (
    // 按 v0.1.3 基线还原（UIP-0202，baseline-src ui/popup.js:229-245 & session-menu-controller.js:185-200）：
    // ＋ 弹出菜单显式声明无障碍名称「添加附件或会话操作」、触发器声明 aria-haspopup="menu"，配合 PopoverMenu 仅暴露单层 role="menu"（桌面与手机共用）。
    // 禁止用 disabled={menuOpen} 切换 Tooltip 挂载分支，避免展开瞬间卸载重挂 PopoverMenu 破坏定位锚点。
    <ComposerHoverTooltip content="添加附件或会话操作" className="shrink-0">
      <PopoverMenu
        open={menuOpen}
        items={items}
        side="top"
        menuWidth={300}
        popupAutoWidth={false}
        menuLabel="添加附件或会话操作"
        className="composer-add-popup"
        onOpenChange={open => {
          if (open && !preparedCurrentOpenRef.current) {
            prepareOpen();
            pendingFocusEdgeRef.current = pendingFocusEdgeRef.current ?? "first";
          }
          preparedCurrentOpenRef.current = false;
          setMenuOpen(open);
        }}
        trigger={
          <button
            type="button"
            data-role="composer-attach-btn"
            aria-label="添加附件或会话操作"
            aria-haspopup="menu"
            title="添加附件或会话操作"
            disabled={triggerDisabled}
            onKeyDown={event => {
              handleAddMenuTriggerKeyDown(event, {
                disabled: triggerDisabled,
                onPrepareOpen: () => {
                  preparedCurrentOpenRef.current = true;
                  prepareOpen();
                },
                onOpenWithEdge: edge => {
                  pendingFocusEdgeRef.current = edge;
                  setMenuOpen(true);
                },
              });
            }}
            // 按 v0.1.3 基线还原（UIP-0200，baseline-src style.css:2727-2731）：展开/按下/键盘聚焦与细指针悬停底色统一使用 --composer-hover（暗色 rgb(69,69,69)），触屏端不保留悬停底色。
            className="composer-add-button elves-focus-ring inline-grid h-[30px] w-[30px] shrink-0 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-fg [@media(hover:hover)_and_(pointer:fine)]:hover:enabled:bg-composer-hover active:enabled:bg-composer-hover [:root:not([data-input-modality=pointer])_&]:focus-visible:bg-composer-hover aria-expanded:bg-composer-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="plus" size={16} />
          </button>
        }
      />
    </ComposerHoverTooltip>
  );
}

/* ---------- 2. 合并后的模型 + 思考深度复合弹层（W-17 + C-13 + S6-③） ---------- */

function isModelEntryHidden(raw: ComposerModelCapability): boolean {
  return raw.hidden === true || (raw as unknown as { readonly hiddenByInstance?: boolean }).hiddenByInstance === true;
}

function useModelCatalogDerived(
  models: readonly ComposerModelCapability[],
  selectedModelId: string,
  backend: ComposerModelEffortMenuExtendedProps["backend"],
  canSwitchEffort: boolean,
  allowUltraEffort: boolean,
) {
  const normalizedModels = useMemo<readonly NormalizedComposerModelEntry[]>(() => normalizeComposerModelEntries(models), [models]);
  // 用户要求所有会话实例统一支持按实例隐藏模型；完整目录保留用于当前模型和能力判断，仅过滤可重新选择的条目。（LP-0527 按 6072e9be6 恢复）
  const visibleModels = useMemo(() => normalizedModels.filter(m => !isModelEntryHidden(m.raw)), [normalizedModels]);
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
  return { normalizedModels, visibleModels, activeEntry, effortOptions };
}

function useModelMenuAutoEffects(
  open: boolean,
  showSearch: boolean,
  searchLatched: boolean,
  disabled: boolean,
  connected: boolean,
  triggerRef: React.RefObject<HTMLButtonElement | null>,
  menuContentRef: React.RefObject<HTMLDivElement | null>,
  setSearchLatched: (next: boolean) => void,
  setQuery: (next: string) => void,
  setOpen: (next: boolean) => void,
) {
  const prevConnectedRef = useRef<boolean>(connected);

  useEffect(() => {
    if (open && showSearch && !searchLatched) setSearchLatched(true);
    if (!open) {
      setQuery("");
      setSearchLatched(false);
    }
  }, [open, searchLatched, setQuery, setSearchLatched, showSearch]);

  // 按 6072e9be6 恢复（LP-0348）：进入硬离线或按钮禁用时自动收起已打开的模型菜单，宽限期不强关。
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = connected;
    if (open && shouldAutoCloseModelMenuOnStateChange({ disabled, wasConnected, connected })) {
      setOpen(false);
    }
  }, [connected, disabled, open, setOpen]);

  // 按 6072e9be6 恢复（LP-0596）：模型菜单展开期间键盘 Tab 焦点离开或窗口失焦（window blur）自动收起。
  useEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;
    return installModelMenuDismissListeners({
      doc: document,
      win: window,
      getTriggerEl: () => triggerRef.current,
      getMenuEl: () => menuContentRef.current,
      onClose: () => setOpen(false),
    });
  }, [menuContentRef, open, setOpen, triggerRef]);
}

/**
 * 合并后的模型 + 思考深度复合弹层（C-13 + S6-③ + W-17，对齐 session-menu-controller.js:531,549,592 与 conversation.css:323,352-356,462-465）：
 * - 用户要求共用菜单项，但模型与思考深度的选择、独立滚动和焦点恢复仍归本模块管理。（LP-0526 按 6072e9be6 恢复）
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
  connected = true,
  modelsLoading = false,
  modelLoadError = "",
  modelsLoadedAt = 0,
  modelsNeedsRevalidate = false,
  nativeChangeState = "",
  showUnavailable = false,
  modelButtonInitialLabel = "",
  onModelChange,
  onReasoningEffortChange,
  onRestoreEditorFocus,
  onRefreshModels,
  onOpenIntent,
}: ComposerModelEffortMenuExtendedProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchLatched, setSearchLatched] = useState(false);
  const [openRefreshState, setOpenRefreshState] = useState<{ readonly loading: boolean; readonly error: unknown }>({ loading: false, error: "" });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuContentRef = useRef<HTMLDivElement | null>(null);
  const openGenRef = useRef(0);
  const focusedOpenGenRef = useRef(0);

  const { normalizedModels, visibleModels, activeEntry, effortOptions } = useModelCatalogDerived(
    models,
    selectedModelId,
    backend,
    canSwitchEffort,
    allowUltraEffort,
  );
  const showSearch = shouldShowMenuSearch("auto", visibleModels.length, searchLatched);
  useModelMenuAutoEffects(open, showSearch, searchLatched, disabled, connected, triggerRef, menuContentRef, setSearchLatched, setQuery, setOpen);

  // 按 6072e9be6 恢复（LP-0526 / LP-0528）：在模型菜单 Portal 挂载完成或无缓存异步目录到达并提交 DOM 后，
  // 自动聚焦当前已选中项（按 openGenRef 去重，避免搜索/键盘导航期间重复抢焦）。
  useEffect(() => {
    if (!open || openRefreshState.loading || modelsLoading || visibleModels.length === 0) return;
    const gen = openGenRef.current;
    if (focusedOpenGenRef.current === gen) return;
    let raf1 = 0;
    let raf2 = 0;
    const tryFocus = () => {
      if (openGenRef.current !== gen || focusedOpenGenRef.current === gen) return;
      if (focusSelectedModelMenuOption(menuContentRef.current)) {
        focusedOpenGenRef.current = gen;
      }
    };
    tryFocus();
    if (focusedOpenGenRef.current !== gen && typeof requestAnimationFrame === "function") {
      raf1 = requestAnimationFrame(() => {
        tryFocus();
        if (focusedOpenGenRef.current !== gen) {
          raf2 = requestAnimationFrame(tryFocus);
        }
      });
    }
    return () => {
      if (raf1 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf1);
      if (raf2 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf2);
    };
  }, [modelsLoading, open, openRefreshState.loading, visibleModels.length]);

  const trimmedQuery = query.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    if (!trimmedQuery) return visibleModels;
    return visibleModels.filter(m => `${m.displayName} ${m.id}`.toLowerCase().includes(trimmedQuery));
  }, [trimmedQuery, visibleModels]);
  const showHiddenCurrent =
    Boolean(selectedModelId) &&
    (!activeEntry || isModelEntryHidden(activeEntry.raw)) &&
    `${activeEntry?.displayName || ""} ${selectedModelId}`.toLowerCase().includes(trimmedQuery);
  // 用户要求（DESIGN.md 第 54.1 条 & 2026-12-16 反馈）：
  // 仅当当前展示列表中存在任一模型显示第二行副标题（或隐藏当前项说明）时，才启用双行基线并将无第二行项的名称留在第一行、第二行留空；
  // 若当前展示的模型全部只有单行名称（无第二行），则按单行高度（32px）垂直居中展示，与公共 Select / PopoverMenu 保持一致。
  const modelsHaveBelowDescription = useMemo(
    () =>
      showHiddenCurrent ||
      filteredModels.some(entry => Boolean(entry.raw.displayName && entry.raw.displayName.trim() && entry.raw.displayName.trim() !== entry.id)),
    [filteredModels, showHiddenCurrent],
  );

  if (visibleModels.length === 0 && !activeEntry && !selectedModelId && !showUnavailable && !modelsLoading && !modelLoadError && !modelButtonInitialLabel) {
    return null;
  }

  const activeEffortOption = effortOptions.find(opt => opt.value === reasoningEffort) ?? null;
  const effortLabel = activeEffortOption ? activeEffortOption.label : reasoningEffort ? formatReasoningEffortLabel(reasoningEffort) : "";
  const showEffortLabel = effortOptions.length > 0 && Boolean(effortLabel);
  // 按 6072e9be6 恢复（LP-0483 / LP-0484 / LP-0469）：旧位置 assets/harness/features/composer/composer-view-model.js:665-678,829-834 & composer-dom.js:238
  // 统一推导「模型信息暂不可用」「正在读取模型…」「待确认/确认中/待生效」以及「· 思考深度：...，原生确认后生效」title；未就绪时保留 modelButtonInitialLabel 兜底。
  const modelView = deriveComposerModelView({
    backend,
    models: normalizedModels.map(m => m.raw),
    selectedModelId: activeEntry?.id ?? selectedModelId,
    reasoningEffort: showEffortLabel ? reasoningEffort : "",
    showEffortInTitle: showEffortLabel,
    modelsLoading,
    modelLoadError,
    explicitNativeChangeState: nativeChangeState,
  });
  const modelLabel =
    activeEntry?.displayName ||
    (!selectedModelId && !modelsLoading && !modelLoadError && !showUnavailable && modelButtonInitialLabel ? modelButtonInitialLabel : "") ||
    modelView.modelName ||
    modelButtonInitialLabel ||
    "选择模型";
  const popupWidthStyle = resolveMenuPopupWidthStyle({
    menuWidth: "model",
    menuMinWidth: MODEL_MENU_MIN_WIDTH,
    menuMaxWidth: MODEL_MENU_MAX_WIDTH,
    searchMode: "auto",
  });

  const handleSelectModel = (entry: NormalizedComposerModelEntry) => {
    // 用户要求切换模型不丢弃思考深度，Claude 和 Codex 的已有及新建会话共用此规则。（LP-0527 按 6072e9be6 恢复）
    const supported = resolveComposerReasoningEffortOptions(entry.raw, { allowUltra: allowUltraEffort }).map(o => o.value);
    const preferred = reasoningEffort || entry.raw.defaultReasoningEffort || "";
    const resolvedEffort = supported.length > 0 ? clampReasoningEffort(entry.id, preferred || supported[0] || "", supported) : "";
    onModelChange?.(entry.id, resolvedEffort);
    if (resolvedEffort && resolvedEffort !== reasoningEffort) {
      onReasoningEffortChange?.(resolvedEffort);
    }
    setOpen(false);
    onRestoreEditorFocus?.();
  };

  const hasCachedModels = normalizedModels.length > 0 || modelsLoadedAt > 0;
  const openNotice = resolveModelMenuOpenNotice({
    cached: hasCachedModels,
    loading: openRefreshState.loading || modelsLoading,
    error: openRefreshState.error,
  });

  const handleOpenChange = (nextOpen: boolean) => {
    openGenRef.current += 1;
    const gen = openGenRef.current;
    setOpen(nextOpen);
    runModelMenuOpenRefresh({
      nextOpen,
      isMainPane,
      backend,
      cachedAtOpen: normalizedModels.length > 0 || modelsLoadedAt > 0,
      modelsNeedsRevalidate,
      modelsLoadedAt,
      onOpenIntent,
      onRefreshModels,
      isCurrentOpen: () => openGenRef.current === gen,
      onStateChange: setOpenRefreshState,
      getMenuEl: () => menuContentRef.current,
    });
  };

  const activeEntryHidden = Boolean(activeEntry && isModelEntryHidden(activeEntry.raw));
  const emptyMessage = resolveModelMenuEmptyMessage({
    modelsLoading,
    totalModelsCount: normalizedModels.length,
    visibleModelsCount: visibleModels.length,
    modelLoadError,
  });

  return (
    <PopoverRoot open={open} onOpenChange={handleOpenChange}>
      {/* 禁止传 disabled={open}：Tooltip 禁用态会卸掉 BaseTooltip.Root 导致内部 PopoverTrigger 卸载重挂，破坏 65%/35% 水平展开锚点计算。 */}
      <ComposerHoverTooltip content={modelView.modelTitle} className="max-w-full min-w-0 flex-[0_1_auto]">
        <PopoverTrigger
          ref={triggerRef}
          render={
            <button
              id={isMainPane ? "model-button" : undefined}
              type="button"
              data-role="composer-model-effort-trigger"
              data-menu-width="model"
              data-model-view-sig={modelView.modelViewSig}
              // 按 v0.1.3 基线还原（UIP-0120 / UIP-0212，LP-0469 按 6072e9be6 恢复 composer-dom.js:240）：触发按钮 aria-label 固定为「选择模型与思考深度」，当前模型与思考深度由 title 提示（桌面与手机共用）。
              aria-label="选择模型与思考深度"
              aria-haspopup="menu"
              title={modelView.modelTitle}
              disabled={disabled}
              // 按 v0.1.3 基线还原（UIP-0115 / UIP-0117 / UIP-0118 / UIP-0122 / UIP-0206 / UIP-0207 / UIP-0209，baseline-src style.css:471,1356,1377-1378,1444,1923）：
              // 圆角 --radius-control(8px)、外层 overflow:hidden + text-overflow:ellipsis、展开/键盘聚焦与细指针悬停底色 --composer-hover（暗色 rgb(69,69,69)），桌面与手机共用。
              className="model-button elves-focus-ring inline-flex max-w-[260px] min-w-0 flex-[0_1_auto] cursor-pointer items-center gap-1.5 overflow-hidden rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[7px] py-[5px] text-[length:var(--control-font-size-md,13px)] text-ellipsis whitespace-nowrap select-none [@media(hover:hover)_and_(pointer:fine)]:hover:enabled:bg-composer-hover [:root:not([data-input-modality=pointer])_&]:focus-visible:bg-composer-hover aria-expanded:bg-composer-hover disabled:cursor-not-allowed disabled:opacity-45 max-[760px]:min-h-[36px] max-[760px]:max-w-full"
            >
              <span className="model-name min-w-0 truncate text-fg">{modelLabel}</span>
              {showEffortLabel ? <span className="model-effort shrink-0 text-muted">{effortLabel}</span> : null}
              {modelView.nativeChangeState ? <span className="model-effort shrink-0 text-muted">{modelView.nativeChangeState}</span> : null}
            </button>
          }
        />
      </ComposerHoverTooltip>

      {/* 按 v0.1.3 基线还原（UIP-0119 / UIP-0210 / UIP-0211，baseline-src composer-rules.js:1304,1312-1314 & session-menu-controller.js:549-585）：模型与思考深度复合弹层声明 role="menu"，max-height 上限 min(560px, 80dvh, available-height)，思考深度分组 max-height 按 max(0px, (可用上限 - 80px) * 0.45) 计算（560px 时为 216px，桌面与手机共用）。 */}
      <PopoverContent
        ref={menuContentRef}
        id={isMainPane ? "model-settings" : undefined}
        role="menu"
        open={open}
        anchorRef={triggerRef}
        side="top"
        initialFocus={false}
        // 按 6072e9be6 恢复（LP-0469）：旧位置 composer-dom.js:263，模型与思考深度弹层无障碍名称固定为「模型与思考深度」。
        aria-label="模型与思考深度"
        data-role="composer-model-effort-menu"
        data-menu-width="model"
        style={popupWidthStyle}
        onKeyDown={event => {
          handleModelMenuKeyDown(event as unknown as Parameters<typeof handleModelMenuKeyDown>[0], menuContentRef.current);
        }}
        className="model-settings flex [--model-menu-max-height:min(560px,var(--popup-max-height,80dvh),var(--available-height,80dvh))] max-h-[var(--model-menu-max-height)] flex-col overflow-hidden p-[var(--menu-padding,4px)]"
      >
        <ModelMenuStatusNotices openErrorText={openNotice.errorText} openLoadingText={openNotice.loadingText} />
        {showSearch ? (
          <div className="shrink-0 p-[var(--menu-padding,4px)]">
            <SearchInput
              size="sm"
              showSearchIcon={false}
              clearOnEscape={false}
              aria-label="搜索模型"
              placeholder="搜索模型…"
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
            <HiddenCurrentModelOption
              activeEntry={activeEntry}
              selectedModelId={selectedModelId}
              activeEntryHidden={activeEntryHidden}
              modelsHaveBelowDescription={modelsHaveBelowDescription}
            />
          ) : null}
          {filteredModels.length === 0 && !showHiddenCurrent ? (
            <div className="menu-empty px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">
              {emptyMessage}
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
                  <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
                    {selected ? "✓" : ""}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {effortOptions.length > 0 ? (
          <div
            data-role="effort-options-group"
            role="group"
            aria-label={REASONING_EFFORT_FIELD_LABEL}
            className="effort-options flex max-h-[max(0px,calc((var(--model-menu-max-height)_-_80px)_*_0.45))] shrink-0 flex-col overflow-y-auto overscroll-contain pt-[var(--menu-padding,4px)]"
          >
            {effortOptions.map(opt => (
              <ModelEffortOptionButton
                key={opt.value}
                label={opt.label}
                selected={opt.value === reasoningEffort}
                onSelect={() => {
                  onReasoningEffortChange?.(opt.value);
                  setOpen(false);
                  onRestoreEditorFocus?.();
                }}
              />
            ))}
          </div>
        ) : null}
      </PopoverContent>
    </PopoverRoot>
  );
}

/* ---------- 3. 权限模式选择（C-12 + S4：无边框无箭头 + 三后端全量模式与 5 个 20px Claude 图标） ---------- */

/**
 * 权限模式入口（C-12 + S4，对齐 composer-dom.js:195 与 permissions.js:7-110,139-236）：
 * - 用户要求权限紧邻“+”；小屏折叠为 28×36px 纯图标，无边框无下拉箭头（`triggerVariant="toolbar-ghost"` + `hideChevron`）；
 * - 用户要求侧边继承创建时的主会话权限且不显示权限按钮；未宣告 `sessionPermissions` 时由 `visible=false` 隐藏；
 * - Codex（4 项）、Claude（5 项 + 5 个 20px Claude 图标）、Antigravity（4 项）与 6072e9be6 完全一致；
 * - Codex `full-access` / Claude & AGY `bypassPermissions` 入口与菜单项共用 `--permission-elevated-color` 警示色；
 * - 用户要求切换不能影响正常会话：选中值与 CLI 实际权限分别展示，待生效不冒充已切换，也不锁住发送。
 */
type ComposerPermissionSelectExtendedProps = ComposerPermissionSelectProps &
  Partial<Omit<ComposerPermissionControlStateInput, "backend" | "buttonLabel" | "effectiveLabel" | "supportedCount">>;

export function ComposerPermissionSelect(props: ComposerPermissionSelectExtendedProps) {
  const { backend, isSidePane = false, visible = true, onPermissionModeChange, onOpenIntent } = props;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const view = deriveComposerPermissionView(props);
  // 按 6072e9be6 恢复（LP-0504）：旧位置 assets/harness/features/composer/permissions.js:176-233；
  // 补齐原生权限未知待生效说明、保存中 data-saving/aria-busy、完整禁用矩阵与 10 条悬停 title。
  const effectiveMode = props.effectiveMode ?? null;
  const effectiveMatch = (opt: { readonly value: string }) => opt.value === effectiveMode || (effectiveMode === "manual" && opt.value === "default");
  const effectiveDef = effectiveMode
    ? (view.filteredDefinitions.find(effectiveMatch) ?? resolvePermissionMenuDefinitions(backend, true, null).find(effectiveMatch))
    : null;
  const controlState = resolveComposerPermissionControlState({
    ...props,
    permissionMode: view.displayMode,
    buttonLabel: view.buttonLabel,
    effectiveLabel: effectiveMode ? effectiveDef?.shortLabel || effectiveDef?.label || effectiveMode : "",
    supportedCount: view.filteredDefinitions.length,
  });
  const noteText = controlState.showPendingNote ? controlState.pendingDescription : view.noteText;

  useEffect(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    btn.dataset.permissionPending = String(controlState.showPendingNote);
    btn.dataset.permissionMode = view.displayMode;
    btn.dataset.permissionBackend = backend;
    btn.dataset.saving = String(controlState.saving);
    btn.setAttribute("aria-busy", String(controlState.saving));
    if (controlState.triggerTitle) btn.title = controlState.triggerTitle;
    else btn.removeAttribute("title");
  }, [backend, controlState.saving, controlState.showPendingNote, controlState.triggerTitle, view.displayMode]);

  // 按 6072e9be6 恢复（LP-0171）：Claude 权限目录未就绪或读取失败时保留入口按钮供用户点击重新读取，仅非 Claude 空候选或显式不可见/侧边态隐藏。
  if (!visible || isSidePane || (view.options.length === 0 && backend !== "claude")) return null;

  return (
    <Select
      ref={triggerRef}
      ariaLabel={controlState.showPendingNote ? `选择会话权限，已选${view.buttonLabel}，待生效` : `选择会话权限，当前为${view.buttonLabel}`}
      options={view.options}
      value={view.displayMode}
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
      popupMaxHeight={view.isCodex ? 360 : backend === "antigravity" ? 340 : 440}
      title={view.isCodex ? "应如何批准 Codex 操作？" : undefined}
      titleClassName="text-muted"
      help={view.isCodex ? { label: "了解更多", href: "https://developers.openai.com/codex/agent-approvals-security" } : undefined}
      popupHelpAfterTitle={view.isCodex}
      note={noteText}
      notePosition={view.isCodex ? "bottom" : "top"}
      noteClassName={view.isCodex ? "mt-[var(--menu-padding,4px)] border-t border-menu-divider" : "mx-2 mb-1 border-b border-menu-divider"}
      side="top"
      disabled={controlState.disabled}
      menuClassName={cn("composer-permissions-popup", `composer-${backend}-permissions-popup`)}
      className={cn(
        // 按 v0.1.3 基线还原（UIP-0216 桌面与手机连带）：过渡沿用 Select toolbar-ghost 的全局 button 0.15s ease，<=760px 同步重置四边内边距为 0（对齐 style.css:4094）
        "permission-button min-h-[30px] max-w-[150px] gap-[5px] rounded-[7px] px-1.5 py-1 text-[length:var(--control-font-size-md,13px)] whitespace-nowrap",
        "max-[760px]:h-9 max-[760px]:w-7 max-[760px]:max-w-7 max-[760px]:gap-0 max-[760px]:p-0",
        // 提权模式在常态、悬停与菜单展开态（aria-expanded=true）均保持警示色，不被 toolbar-ghost 的 text-fg 覆盖。
        view.elevatedActive
          ? "text-[color:var(--permission-elevated-color)] hover:not-disabled:text-[color:var(--permission-elevated-color)] aria-[expanded=true]:text-[color:var(--permission-elevated-color)]"
          : "text-muted aria-[expanded=true]:text-fg",
      )}
      renderValue={() => (
        <span
          title={controlState.triggerTitle}
          data-permission-pending={String(controlState.showPendingNote)}
          data-permission-mode={view.displayMode}
          data-saving={String(controlState.saving)}
          aria-busy={controlState.saving}
          className="inline-flex min-w-0 items-center gap-[5px] max-[760px]:gap-0"
        >
          <Icon name={view.selectedDef ? resolvePermissionIconName(view.selectedDef) : "shield"} size={16} className="shrink-0" />
          <span className="permission-button-label min-w-0 truncate max-[760px]:hidden">{view.buttonLabel}</span>
        </span>
      )}
    />
  );
}
