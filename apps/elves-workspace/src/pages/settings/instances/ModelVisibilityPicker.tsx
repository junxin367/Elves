import { Badge, Button, Checkbox, Icon, Input, PopoverMenu, type PopoverMenuItem, Spinner, cn } from "@elves/ui";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type ClaudeApiMappingRow, type InstanceApiModelChoice, type InstanceApiValidationErrors, getClaudeRoleLabel } from "../model/instanceSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

/** 涉及模型列表、超强推理或自定义 API 变更后，硬失效模型目录并按需刷新当前实例模型与输入区。 */
export function notifyModelCatalogHardReset(
  runtimeBridge: SettingsRuntimeBridge,
  scope: string,
  instanceId: string,
  options: { forceModels: boolean; clearUltra?: boolean },
): void {
  const activeInstId = runtimeBridge.hostActions.getActiveInstanceId?.() ?? "";
  if (options.clearUltra && instanceId === activeInstId) {
    runtimeBridge.hostActions.clearUltraEffortInPanes?.();
  }
  void runtimeBridge.hostActions.invalidateModelCatalog(scope, { mode: "hard", instanceId, notifySidePanes: true }).catch(() => {});
  if (instanceId === activeInstId) {
    void runtimeBridge.hostActions.loadModels(options.forceModels, { includeAvailable: true }).catch(() => {});
    runtimeBridge.hostActions.updateComposer();
  }
}

export interface ModelVisibilityItem {
  readonly model: string;
  readonly displayName?: string;
  readonly hiddenByInstance?: boolean;
}

export interface ModelVisibilityPickerProps {
  /** 实例完整原生模型目录 */
  models: readonly ModelVisibilityItem[];
  /** 当前有效隐藏模型列表（由父组件合并乐观 pendingHidden 后传入，避免连续勾选闪烁） */
  hiddenModelIds: readonly string[];
  /** 实例能力核对错误信息（当目录为空时向用户解释原因） */
  capabilityError?: string;
  /** 控件禁用态（连续勾选期间由父组件放行自身保存锁定） */
  disabled?: boolean;
  /** 切换隐藏列表回调：提交期间保持弹层开启，不关闭菜单 */
  onChangeHiddenModelIds: (nextHiddenIds: string[]) => void;
  id?: string;
}

/** 连续勾选隐藏模型防闪烁排队 hook：在途保存期间合并后续勾选并在回执后链式提交。 */
export function useModelVisibilityQueue(params: { canWrite: boolean; identityWritable: boolean; onSaveHiddenIds: (nextHidden: string[]) => Promise<string> }) {
  const { canWrite, identityWritable, onSaveHiddenIds } = params;
  const [pendingHidden, setPendingHidden] = useState<string[] | null>(null);
  const savingHiddenRef = useRef(false);
  const queuedHiddenRef = useRef<string[] | null>(null);

  const resetQueue = useCallback(() => {
    savingHiddenRef.current = false;
    queuedHiddenRef.current = null;
    setPendingHidden(null);
  }, []);

  const submitHiddenIds = useCallback(
    (nextHidden: string[]) => {
      if (savingHiddenRef.current) {
        if (!identityWritable) return;
        queuedHiddenRef.current = nextHidden;
        setPendingHidden(nextHidden);
        return;
      }
      if (!canWrite) return;
      savingHiddenRef.current = true;
      queuedHiddenRef.current = null;
      setPendingHidden(nextHidden);
      void onSaveHiddenIds(nextHidden);
    },
    [canWrite, identityWritable, onSaveHiddenIds],
  );

  const consumeQueued = useCallback((): string[] | null => {
    const next = queuedHiddenRef.current;
    queuedHiddenRef.current = null;
    return next;
  }, []);

  return {
    pendingHidden,
    savingHiddenRef,
    submitHiddenIds,
    consumeQueued,
    resetQueue,
  };
}

function buildVisibilitySummary(models: readonly ModelVisibilityItem[], hiddenIds: readonly string[]): string {
  const hiddenSet = new Set(hiddenIds);
  const hiddenInCatalog = models.filter(item => hiddenSet.has(item.model)).length;
  const visibleCount = models.length - hiddenInCatalog;
  if (!models.length) return hiddenIds.length ? `已隐藏 ${hiddenIds.length} 个模型` : "暂无可选模型";
  if (!hiddenInCatalog) return `全部显示（${models.length}）`;
  if (visibleCount === 0) return `已全部隐藏（0/${models.length}）`;
  return `已显示 ${visibleCount}/${models.length} 个模型`;
}

/**
 * 会话实例「显示模型」多选区块（对齐基线 6072e9be6 features/settings/instance-settings.js:498-514,1448-1478）：
 * 统一复用公共 PopoverMenu（右侧“✓”勾选标记，不使用复选框），支持 9 项起自动搜索、连续勾选保持弹层展开及底部「全部显示」一键恢复。
 */
export function ModelVisibilityPicker({
  models,
  hiddenModelIds,
  capabilityError = "",
  disabled = false,
  onChangeHiddenModelIds,
  id = "settings-general-hiddenModelIds",
}: ModelVisibilityPickerProps) {
  const [open, setOpen] = useState(false);

  const hiddenSet = useMemo(() => new Set(hiddenModelIds), [hiddenModelIds]);
  const summary = useMemo(() => buildVisibilitySummary(models, hiddenModelIds), [models, hiddenModelIds]);
  const triggerDisabled = disabled || (!models.length && !hiddenModelIds.length);

  useEffect(() => {
    if (triggerDisabled && open) setOpen(false);
  }, [triggerDisabled, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (triggerDisabled && nextOpen) return;
    setOpen(nextOpen);
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (triggerDisabled || event.nativeEvent?.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      handleOpenChange(true);
    }
  };

  const toggleModel = useCallback(
    (modelId: string) => {
      if (disabled) return;
      const next = new Set(hiddenModelIds);
      if (next.has(modelId)) next.delete(modelId);
      else next.add(modelId);
      onChangeHiddenModelIds([...next]);
    },
    [disabled, hiddenModelIds, onChangeHiddenModelIds],
  );

  const menuItems = useMemo<PopoverMenuItem[]>(
    () =>
      models.map(item => {
        const label = item.displayName || item.model;
        return {
          id: item.model,
          label,
          description: label === item.model ? undefined : item.model,
          keywords: [item.model],
          checkable: true,
          selected: !hiddenSet.has(item.model),
          keepOpen: true,
          disabled,
          onSelect: () => toggleModel(item.model),
        };
      }),
    [models, hiddenSet, disabled, toggleModel],
  );

  const emptyHint = capabilityError ? `未能返回模型列表（${capabilityError}）` : "尚未取得当前实例的完整模型目录";

  return (
    <SettingsSection title="显示模型">
      <SettingsCard>
        <SettingRow
          title="可选模型"
          description="仅隐藏选择列表，已有会话保留当前模型。"
          stackOnNarrow
          control={
            <PopoverMenu
              open={open}
              onOpenChange={handleOpenChange}
              items={menuItems}
              showCheck
              searchMode="auto"
              searchLabel="搜索模型"
              searchPlaceholder="搜索模型"
              menuWidth="model"
              menuLabel="可选模型列表"
              emptyText={emptyHint}
              trigger={
                <button
                  type="button"
                  id={id}
                  disabled={triggerDisabled}
                  aria-label="显示模型"
                  aria-description={`当前状态：${summary}`}
                  title={`显示模型：${summary}`}
                  onKeyDown={handleTriggerKeyDown}
                  className={cn(
                    // 对齐 6072e9be6 features.css:1622：显示模型多选触发器复用 --settings-model-width（240px，360～760px 连续收缩）
                    "elves-focus-ring inline-flex h-9 min-h-9 w-[calc(240*var(--ui-narrow-unit,1px))] max-w-full shrink-0 items-center justify-between gap-2",
                    "rounded-[var(--radius-control,8px)] border border-line bg-composer px-[var(--ui-control-pad-x,10px)] py-0",
                    "text-left text-[length:var(--control-font-size-md,13px)] leading-[1.2] text-fg select-none cursor-pointer",
                    "transition-[background-color,border-color,opacity] duration-150 hover:not-disabled:bg-composer-hover",
                    "focus-visible:border-transparent aria-[expanded=true]:border-transparent aria-[expanded=true]:bg-composer-hover",
                    "aria-[expanded=true]:outline aria-[expanded=true]:outline-1 aria-[expanded=true]:-outline-offset-1 aria-[expanded=true]:outline-focus-ring",
                    "disabled:opacity-45 disabled:cursor-not-allowed max-[760px]:w-full",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{summary}</span>
                  <Icon name="chevronDown" size={12} className="shrink-0 text-muted" />
                </button>
              }
              footer={
                <button
                  type="button"
                  role="menuitem"
                  disabled={disabled || hiddenModelIds.length === 0}
                  onClick={() => {
                    if (!disabled && hiddenModelIds.length) onChangeHiddenModelIds([]);
                  }}
                  className={cn(
                    "elves-focus-ring flex min-h-[var(--menu-item-height,32px)] w-full min-w-0 items-center rounded-[var(--radius-control,8px)] border-0 bg-transparent",
                    "px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg",
                    "cursor-pointer select-none outline-none hover:not-disabled:bg-hover disabled:opacity-45 disabled:cursor-not-allowed",
                  )}
                >
                  全部显示
                </button>
              }
            />
          }
        />
      </SettingsCard>

      {!models.length ? (
        <p className="m-0 px-0.5 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted">
          {capabilityError
            ? `当前实例未能返回模型列表（${capabilityError}），请确认登录状态后点击重新读取。`
            : "尚未取得当前实例的完整模型目录；可以先在菜单中恢复全部显示，再重新读取。"}
        </p>
      ) : null}
    </SettingsSection>
  );
}

export interface ModelRequestComboboxProps {
  value: string;
  placeholder: string;
  ariaLabel: string;
  invalid: boolean;
  disabled: boolean;
  choices: readonly InstanceApiModelChoice[];
  loading?: boolean;
  loadError?: string;
  unconfigured?: boolean;
  onRetryFetch?: () => void;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onInputChange: (nextValue: string) => void;
  onPickModel: (modelId: string) => void;
  inputRef?: (node: HTMLInputElement | null) => void;
}

const COMBO_LISTBOX_ID = "instance-api-model-listbox";

export interface ComboMenuPosition {
  direction: "up" | "down";
  width: number;
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

// 按 6072e9be6 恢复（LP-0697）：旧位置 features/settings/instance-api-settings.js:588-606
export function computeComboMenuPosition(
  rect: Pick<DOMRect, "top" | "bottom" | "left" | "width">,
  viewportWidth = 1024,
  viewportHeight = 768,
): ComboMenuPosition {
  const spaceBelow = viewportHeight - rect.bottom - 12;
  const menuHeight = Math.min(220, Math.max(120, spaceBelow));
  const width = Math.max(160, rect.width);
  const left = Math.max(8, Math.min(rect.left, viewportWidth - rect.width - 8));
  if (spaceBelow < 140 && rect.top > 180) {
    return {
      direction: "up",
      width,
      left,
      bottom: viewportHeight - rect.top + 4,
      maxHeight: Math.min(220, rect.top - 16),
    };
  }
  return {
    direction: "down",
    width,
    left,
    top: rect.bottom + 4,
    maxHeight: menuHeight,
  };
}

/** 可输入且带远端拉取模型过滤下拉列表的模型 ID 组合框（供实例 API 设置表格复用）。 */
export function ModelRequestCombobox(props: ModelRequestComboboxProps) {
  const {
    value,
    placeholder,
    ariaLabel,
    invalid,
    disabled,
    choices,
    loading = false,
    loadError = "",
    unconfigured = false,
    onRetryFetch,
    isOpen,
    onOpenChange,
    onInputChange,
    onPickModel,
    inputRef,
  } = props;
  const [highlighted, setHighlighted] = useState(-1);
  const [menuPos, setMenuPos] = useState<ComboMenuPosition | null>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    return () => {
      if (blurTimerRef.current !== null) clearTimeout(blurTimerRef.current);
    };
  }, []);

  const assignInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      localInputRef.current = node;
      inputRef?.(node);
    },
    [inputRef],
  );

  const repositionMenu = useCallback(() => {
    const node = localInputRef.current;
    if (!node || typeof node.getBoundingClientRect !== "function") return;
    const rect = node.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth || 1024 : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight || 768 : 768;
    setMenuPos(computeComboMenuPosition(rect, vw, vh));
  }, []);

  // 按 6072e9be6 恢复（LP-0697）：旧位置 features/settings/instance-api-settings.js:467-474,588-606,1179-1205
  useEffect(() => {
    if (!isOpen) {
      setHighlighted(-1);
      return;
    }
    repositionMenu();
    if (typeof window === "undefined") return;
    window.addEventListener("resize", repositionMenu);
    window.addEventListener("scroll", repositionMenu, true);
    return () => {
      window.removeEventListener("resize", repositionMenu);
      window.removeEventListener("scroll", repositionMenu, true);
    };
  }, [isOpen, repositionMenu]);

  const query = value.trim().toLowerCase();
  const showOptions = !loading && !unconfigured && !loadError;
  const filtered = useMemo(
    () => (showOptions ? choices.filter(item => !query || item.model.toLowerCase().includes(query)) : []),
    [showOptions, choices, query],
  );

  useEffect(() => {
    if (isOpen) repositionMenu();
  }, [isOpen, loading, loadError, unconfigured, filtered.length, repositionMenu]);

  useEffect(() => {
    if (highlighted >= filtered.length) {
      setHighlighted(filtered.length ? 0 : -1);
    }
  }, [filtered.length, highlighted]);

  useEffect(() => {
    if (isOpen && highlighted >= 0) {
      optionRefs.current[highlighted]?.scrollIntoView?.({ block: "nearest" });
    }
  }, [isOpen, highlighted]);

  const activeDescendantId = isOpen && highlighted >= 0 && filtered[highlighted] ? `instance-api-model-opt-${highlighted}` : undefined;

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      setHighlighted(-1);
      onOpenChange(false);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!isOpen) onOpenChange(true);
      if (filtered.length) {
        setHighlighted(prev => (event.key === "ArrowDown" ? (prev + 1) % filtered.length : (prev - 1 + filtered.length) % filtered.length));
      }
    } else if (event.key === "Enter" && isOpen && highlighted >= 0 && filtered[highlighted]) {
      event.preventDefault();
      onPickModel(filtered[highlighted].model);
      setHighlighted(-1);
      onOpenChange(false);
    }
  };

  const resolvedPos: ComboMenuPosition =
    menuPos ??
    (localInputRef.current && typeof localInputRef.current.getBoundingClientRect === "function"
      ? computeComboMenuPosition(
          localInputRef.current.getBoundingClientRect(),
          typeof window !== "undefined" ? window.innerWidth || 1024 : 1024,
          typeof window !== "undefined" ? window.innerHeight || 768 : 768,
        )
      : { direction: "down", width: 160, left: 8, top: 8, maxHeight: 220 });

  const listboxNode = isOpen ? (
    <div
      id={COMBO_LISTBOX_ID}
      role="listbox"
      aria-label="选择实际请求模型"
      data-direction={resolvedPos.direction}
      style={{
        width: `${resolvedPos.width}px`,
        left: `${resolvedPos.left}px`,
        ...(resolvedPos.direction === "up" ? { bottom: `${resolvedPos.bottom}px` } : { top: `${resolvedPos.top}px` }),
        maxHeight: `${resolvedPos.maxHeight}px`,
      }}
      className="elves-menu-popup fixed z-50 flex flex-col overflow-y-auto overscroll-contain p-1"
    >
      {loading ? (
        <div role="status" aria-live="polite" className="flex items-center gap-2 px-2.5 py-2 text-[length:var(--menu-description-font-size,11px)] text-muted">
          <Spinner size={14} className="shrink-0" />
          <span>正在从 API 地址拉取模型…</span>
        </div>
      ) : unconfigured ? (
        <div className="px-2.5 py-2 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted">
          请先填写有效的 API 请求地址和 API Key，或直接手动输入
        </div>
      ) : loadError ? (
        <div className="flex items-start justify-between gap-2 px-2.5 py-2 text-[length:var(--menu-description-font-size,11px)] leading-[1.45]">
          <span className="min-w-0 flex-1 break-words text-danger-text">拉取模型失败：{loadError}（可直接手动输入）</span>
          {onRetryFetch ? (
            <button
              type="button"
              onMouseDown={event => {
                event.preventDefault();
                onRetryFetch();
              }}
              className="elves-focus-ring shrink-0 rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-[length:var(--menu-description-font-size,11px)] text-fg cursor-pointer"
            >
              重试
            </button>
          ) : null}
        </div>
      ) : choices.length === 0 ? (
        <div className="px-2.5 py-2 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted">该 API 地址未返回模型，可直接手动输入</div>
      ) : filtered.length === 0 ? (
        <div className="px-2.5 py-2 text-[length:var(--menu-description-font-size,11px)] leading-[1.45] text-muted">无匹配模型，可直接使用当前输入值</div>
      ) : (
        filtered.map((choice, idx) => {
          const selected = choice.model.toLowerCase() === query;
          return (
            <button
              key={choice.model}
              ref={node => {
                optionRefs.current[idx] = node;
              }}
              id={`instance-api-model-opt-${idx}`}
              type="button"
              role="option"
              aria-selected={selected}
              onMouseDown={event => {
                event.preventDefault();
                onPickModel(choice.model);
                setHighlighted(-1);
                onOpenChange(false);
              }}
              onMouseEnter={() => setHighlighted(idx)}
              className={cn(
                "elves-focus-ring flex w-full items-center justify-between gap-2 rounded-[6px] border-0 bg-transparent px-2.5 py-1.5 text-left font-mono text-[length:var(--code-font-size,12px)] text-fg cursor-pointer select-none",
                idx === highlighted && "bg-hover",
              )}
            >
              <span className="min-w-0 flex-1 truncate">{choice.model}</span>
              {selected ? <span aria-hidden="true">✓</span> : null}
            </button>
          );
        })
      )}
    </div>
  ) : null;

  return (
    <div className="relative min-w-0">
      <Input
        ref={assignInputRef}
        type="text"
        size="sm"
        maxLength={200}
        spellCheck={false}
        role="combobox"
        aria-autocomplete="list"
        aria-controls={COMBO_LISTBOX_ID}
        aria-activedescendant={activeDescendantId}
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={value}
        invalid={invalid}
        disabled={disabled}
        onFocus={() => {
          if (blurTimerRef.current !== null) clearTimeout(blurTimerRef.current);
          if (!disabled) onOpenChange(true);
        }}
        onClick={() => {
          if (!disabled && !isOpen) onOpenChange(true);
        }}
        onChange={event => {
          onInputChange(event.target.value);
          if (!isOpen) onOpenChange(true);
        }}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          // 用户要求（OPT-002 & DESIGN.md 99.5）：失焦延迟 120ms 关闭菜单供微缩放淡出与点击选项响应，重开/重聚焦时立即取消清理。
          blurTimerRef.current = setTimeout(() => {
            blurTimerRef.current = null;
            onOpenChange(false);
          }, 120);
        }}
        className="font-mono text-[length:var(--code-font-size,12px)]"
      />
      {listboxNode ? (typeof document !== "undefined" && document.body ? createPortal(listboxNode, document.body) : listboxNode) : null}
    </div>
  );
}

// 用户要求表头使用「支持 1M」替代「声明支持 1M」，配合 68px 固定列宽减少宽度占用。
const CLAUDE_TABLE_COLS = [
  { label: "模型角色", className: "w-[88px] px-3 py-2" },
  { label: "菜单显示名", className: "w-[30%] px-2 py-2" },
  { label: "实际请求模型", className: "px-2 py-2" },
  { label: "支持 1M", className: "w-[68px] px-2 py-2 text-center" },
  { label: "", aria: "操作", className: "w-[44px] px-2 py-2" },
] as const;

/** API 模型映射 / 模型列表共享表壳。 */
export function ApiModelTableShell(props: {
  ariaLabel: string;
  minWidthClass: string;
  columns: ReadonlyArray<{ label: string; aria?: string; className: string }>;
  children: ReactNode;
}) {
  return (
    <div className="overflow-x-auto rounded-[10px] border border-line bg-card" data-workspace-surface="card">
      <table aria-label={props.ariaLabel} className={cn("w-full border-collapse", props.minWidthClass)}>
        <thead>
          <tr className="border-b border-line bg-side text-left text-[length:var(--menu-description-font-size,11px)] font-medium text-muted">
            {props.columns.map((col, idx) => (
              <th key={idx} className={col.className} aria-label={col.aria}>
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{props.children}</tbody>
      </table>
    </div>
  );
}

export interface SharedApiModelTableProps {
  choices: readonly InstanceApiModelChoice[];
  choicesLoading: boolean;
  choicesError: string;
  choicesUnconfigured: boolean;
  onRetryFetchChoices: () => void;
  errors: InstanceApiValidationErrors;
  disabled: boolean;
  openComboRow: number;
  onOpenComboRowChange: (rowIndex: number, open: boolean) => void;
  onRemoveRow: (index: number) => void;
  setFieldRef: (key: string, node: HTMLElement | null) => void;
}

export interface ClaudeMappingsTableProps extends SharedApiModelTableProps {
  mappings: readonly ClaudeApiMappingRow[];
  onUpdateRow: (index: number, updater: (row: ClaudeApiMappingRow) => ClaudeApiMappingRow) => void;
}

/** Claude 单实例 API 模型映射表（固定 4 角色 + 可增删自定义行，含 1M 上下文复选）。 */
export function ClaudeMappingsTable(props: ClaudeMappingsTableProps) {
  const {
    mappings,
    choices,
    choicesLoading,
    choicesError,
    choicesUnconfigured,
    onRetryFetchChoices,
    errors,
    disabled,
    openComboRow,
    onOpenComboRowChange,
    onUpdateRow,
    onRemoveRow,
    setFieldRef,
  } = props;
  const firstCustomIdx = mappings.findIndex(item => item.role === "custom");

  return (
    <ApiModelTableShell ariaLabel="Claude 模型映射" minWidthClass="min-w-[540px]" columns={CLAUDE_TABLE_COLS}>
      {mappings.map((row, index) => {
        const isCustom = row.role === "custom";
        const roleLabel = getClaudeRoleLabel(row.role);
        return (
          <tr key={`${row.role}-${index}`} className={cn("border-b border-line last:border-b-0", index === firstCustomIdx && "border-t-2 border-t-line-heavy")}>
            <td className="px-3 py-2 align-middle">
              <Badge size="sm" variant={isCustom ? "info" : "neutral"}>
                {roleLabel}
              </Badge>
            </td>
            <td className="px-2 py-2 align-middle">
              <Input
                ref={node => setFieldRef(`alias-${index}`, node)}
                size="sm"
                maxLength={120}
                placeholder="留空显示请求模型"
                aria-label={`${roleLabel}菜单显示名`}
                value={row.alias}
                invalid={errors.modelRowIndex === index && errors.modelField === "alias"}
                disabled={disabled}
                onChange={event => onUpdateRow(index, prev => ({ ...prev, alias: event.target.value }))}
              />
            </td>
            <td className="px-2 py-2 align-middle">
              <ModelRequestCombobox
                inputRef={node => setFieldRef(`request-${index}`, node)}
                value={row.request}
                placeholder="点击选择或输入实际请求模型"
                ariaLabel={`${roleLabel}实际请求模型`}
                invalid={errors.modelRowIndex === index && errors.modelField === "request"}
                disabled={disabled}
                choices={choices}
                loading={choicesLoading}
                loadError={choicesError}
                unconfigured={choicesUnconfigured}
                onRetryFetch={onRetryFetchChoices}
                isOpen={openComboRow === index}
                onOpenChange={open => onOpenComboRowChange(index, open)}
                onInputChange={val => onUpdateRow(index, prev => ({ ...prev, request: val }))}
                onPickModel={modelId =>
                  onUpdateRow(index, prev => {
                    const fillAlias = !prev.alias.trim() || prev.alias.trim() === prev.request.trim();
                    return { ...prev, request: modelId, alias: fillAlias ? modelId : prev.alias };
                  })
                }
              />
            </td>
            {/* 用户要求纯复选框，表头已有「支持 1M」，单元格不再重复渲染 1M 文案。 */}
            <td className="px-2 py-2 text-center align-middle">
              <Checkbox
                checked={row.supports1m === true}
                disabled={disabled}
                aria-label={`${roleLabel}支持 1M 上下文`}
                onCheckedChange={checked => onUpdateRow(index, prev => ({ ...prev, supports1m: Boolean(checked) }))}
              />
            </td>
            <td className="px-2 py-2 text-center align-middle">
              {isCustom ? (
                <Button
                  ref={node => setFieldRef(`remove-${index}`, node)}
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label={`删除第 ${index + 1} 行自定义模型`}
                  disabled={disabled}
                  onClick={() => onRemoveRow(index)}
                >
                  <Icon name="trash" size={16} />
                </Button>
              ) : null}
            </td>
          </tr>
        );
      })}
    </ApiModelTableShell>
  );
}
