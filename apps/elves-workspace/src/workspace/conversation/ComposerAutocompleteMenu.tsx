import { FileIcon, Icon, MENU_EXIT_DURATION_MS, PROMPT_OPTIMIZATION_EMOJI, cn, isScrollHoverSuppressed } from "@elves/ui";
import { type ReactNode, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { prefersReducedMotion } from "../../../../../packages/elves-ui/src/lib/motion";
import { ComposerHoverTooltip } from "./ComposerToolbarMenus";
import { getAutocompleteOptionId } from "./composerFileMentions";
import {
  type ActiveTriggerQuery,
  type FileMentionMenuPhase,
  type SelectedSkillIdentityLike,
  type SlashAutocompleteItem,
  type WorkspaceFileCandidate,
  buildAutocompleteQuerySegmentKey,
  clampEnabledAutocompleteIndex,
  filterFileMentionCandidates,
  filterSlashAutocompleteItems,
  resolveFileMentionMenuDisplayState,
  resolveFileMentionOptionAccessibleLabel,
  resolveSlashMenuDisplayState,
  shouldAcceptAsyncSkillError,
  syncAutocompleteMenuScroll,
} from "./composerAutocompleteModel";

export {
  buildAutocompleteQuerySegmentKey,
  getAutocompleteOptionId,
  resolveFileMentionMenuDisplayState,
  resolveFileMentionOptionAccessibleLabel,
  resolveSlashMenuDisplayState,
  shouldAcceptAsyncSkillError,
  syncAutocompleteMenuScroll,
  type FileMentionMenuPhase,
};

export interface ComposerAutocompleteMenuProps {
  readonly menuId?: string;
  readonly activeQuery: ActiveTriggerQuery | null;
  readonly slashItems?: readonly SlashAutocompleteItem[];
  readonly selectedSkills?: readonly SelectedSkillIdentityLike[];
  readonly workspaceFiles?: readonly WorkspaceFileCandidate[];
  readonly activeIndex: number;
  readonly onActiveIndexChange: (nextIndex: number) => void;
  readonly onSelectSlashItem: (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => void;
  readonly onSelectFileMention: (file: WorkspaceFileCandidate, query: ActiveTriggerQuery) => void;
  readonly onDismissEscape?: () => void;
  readonly loadingFiles?: boolean;
  readonly loadingSkills?: boolean;
  /** 按 6072e9be6 恢复（LP-0529）：旧位置 session-menu-controller.js:1183-1185，Slash 目录读取失败时展示错误态。 */
  readonly slashErrorMessage?: string;
  /** 按 6072e9be6 恢复（LP-0530）：旧位置 session-menu-controller.js:1425-1433,1666-1671,1751-1760，@ 文件检索错误文案与阶段态。 */
  readonly fileErrorMessage?: string;
  readonly filePhase?: FileMentionMenuPhase;
  /** 是否已选择工作区项目（供 `@` 补全空态区分未选项目与无匹配） */
  readonly hasProject?: boolean;
  readonly className?: string;
}

export interface ComposerFileMentionStateContextValue {
  readonly phase?: FileMentionMenuPhase;
  readonly errorMessage?: string;
}

/** 按 6072e9be6 恢复（LP-0530）：供 WorkspaceRootApp 将 @ 文件搜索阶段与离线/能力降级错误态直传 ComposerAutocompleteMenu。 */
export const ComposerFileMentionStateContext = createContext<ComposerFileMentionStateContextValue | null>(null);

export type SlashAutocompleteItemWithHint = SlashAutocompleteItem & {
  readonly argumentHint?: string;
};

/**
 * 按 6072e9be6 恢复（LP-0529）：旧位置 assets/harness/features/composer/session-menu-controller.js:1159。
 * Skill 项带 argumentHint 时拼入无障碍名称，其余回退描述或名称。
 */
export function resolveSlashOptionAccessibleLabel(item: SlashAutocompleteItemWithHint): string {
  const label = item.kind === "command" ? formatSlashCommandLabel(item) : (item.displayName || item.name).replace(/^\/+/, "");
  const hint = typeof item.argumentHint === "string" ? item.argumentHint.trim() : "";
  if (item.kind === "skill" && hint) {
    return `${label} ${hint}`;
  }
  return item.disabledReason || item.description || label;
}

export interface FlattenedAutocompleteEntry {
  readonly id: string;
  readonly trigger: "/" | "@";
  readonly slashItem?: SlashAutocompleteItem;
  readonly fileItem?: WorkspaceFileCandidate;
}

/** 构造扁平键盘导航列表，保证 ↑/↓/Enter/Tab 在技能列表与底部命令组之间无缝移动。 */
export function buildFlattenedAutocompleteEntries(
  activeQuery: ActiveTriggerQuery | null,
  slashItems: readonly SlashAutocompleteItem[],
  workspaceFiles: readonly WorkspaceFileCandidate[],
  selectedSkills: readonly SelectedSkillIdentityLike[] = [],
): {
  readonly skills: SlashAutocompleteItem[];
  readonly commands: SlashAutocompleteItem[];
  readonly files: WorkspaceFileCandidate[];
  readonly flat: FlattenedAutocompleteEntry[];
} {
  if (!activeQuery) return { skills: [], commands: [], files: [], flat: [] };
  if (activeQuery.trigger === "/") {
    const { skills, commands } = filterSlashAutocompleteItems(slashItems, activeQuery.query, selectedSkills);
    const flat: FlattenedAutocompleteEntry[] = [
      ...skills.map(slashItem => ({ id: `skill:${slashItem.id}`, trigger: "/" as const, slashItem })),
      ...commands.map(slashItem => ({ id: `cmd:${slashItem.id}`, trigger: "/" as const, slashItem })),
    ];
    return { skills, commands, files: [], flat };
  }
  const files = filterFileMentionCandidates(workspaceFiles, activeQuery.query);
  const flat: FlattenedAutocompleteEntry[] = files.map(fileItem => ({
    id: `file:${fileItem.projectId ?? ""}:${fileItem.path}`,
    trigger: "@" as const,
    fileItem,
  }));
  return { skills: [], commands: [], files, flat };
}

function renderSlashCommandLeadingIcon(item: SlashAutocompleteItem): ReactNode {
  const key = `${item.id} ${item.name} ${item.displayName ?? ""}`.toLowerCase();
  if (key.includes("optimize") || key.includes("优化")) {
    return (
      <span aria-hidden="true" className="prompt-optimize-emoji inline-grid h-4 w-4 shrink-0 place-items-center text-[1.07143rem] leading-none">
        {PROMPT_OPTIMIZATION_EMOJI}
      </span>
    );
  }
  // 对齐 6072e9be6 shared-ui.css:422：命令补全菜单前置图标按所属文字 1em 缩放。
  if (key.includes("compact") || key.includes("压缩")) {
    return <Icon name="compactContext" size="1em" className="slash-command-icon shrink-0 text-fg" />;
  }
  if (key.includes("goal") || key.includes("目标")) {
    return <Icon name="target" size="1em" className="slash-command-icon shrink-0 text-fg" />;
  }
  return <Icon name="terminal" size="1em" className="slash-command-icon shrink-0 text-fg" />;
}

function formatSlashCommandLabel(item: SlashAutocompleteItem): string {
  const raw = (item.displayName || item.name || "").replace(/^\/+/, "");
  const lower = raw.toLowerCase();
  if (lower === "compact") return "压缩";
  if (lower === "goal") return "目标";
  if (lower === "optimize" || lower === "prompt-optimization") return "提示词优化";
  return raw;
}

function gitStatusBadgeClass(status: string): string {
  if (status === "A" || status === "?" || status === "U") {
    return "text-[color:var(--green-text,var(--green))] bg-[color-mix(in_srgb,var(--green)_10%,var(--bg))]";
  }
  if (status === "M" || status === "R") {
    return "text-[color:var(--skill-text,var(--skill))] bg-[color-mix(in_srgb,var(--skill)_10%,var(--bg))]";
  }
  if (status === "D") {
    return "text-danger-text bg-[color-mix(in_srgb,var(--danger)_10%,var(--bg))]";
  }
  return "text-muted bg-[color-mix(in_srgb,var(--text)_7%,transparent)]";
}

/**
 * `/` 斜杠命令/Skill 与 `@` 工作区文件补全浮层（C-07 + C-08 + 修复 W-30 & W-33）：
 * - 外层采用 `bottom-[calc(100%+10px)] left-0 w-[min(380px,100%)] max-h-[min(480px,80vh)] bg-control`；
 * - W-33：外层容器采用 `overflow-y-auto`（严禁 `overflow-hidden`），极端低视口下外层可兜底滚动，同时保持 Skill 滚动区与底部命令组 `shrink-0` 完整露出；
 * - W-30：为 `role="listbox"` 绑定 `id={menuId}`，为每个 `role="option"` 分配稳定 `id`，与编辑器 `aria-activedescendant` 同步；
 * - C-07：`/` 弹层去除分组标题、去除 Skill 图标与 `/` 前缀、改双行纵向（名称 + 单行截断描述）；底栏透明背景 + 顶分隔线 + 无 `/` 前缀 3 项内置命令（`压缩` / `目标` / `提示词优化 ✨️`）；
 * - C-08：`@` 弹层改双行纵向 + `FileIcon` / `folderClosed` + 单字母彩色 Git 状态徽章（`M`/`A`/`?`/`U`/`R`/`D`）；`@` 候选区禁止 hover `title`，保留完整 `aria-label`；
 * - 用户要求 Slash 菜单保持编辑器焦点，不能点击菜单按钮时抢走光标（所有选项 `onMouseDown={e => e.preventDefault()}`）；
 * - 用户要求 Skill 缓存优先且静默更新：有可用缓存时绝不进入 loading 阶段，仅冷加载且无候选时展示轻量读取提示。
 */
export interface AutocompleteMenuVisibilityTransition {
  readonly renderedQuery: ActiveTriggerQuery | null;
  readonly closing: boolean;
  readonly shouldScheduleClose: boolean;
  readonly exitDurationMs: number;
}

/**
 * 按 6072e9be6 恢复（LP-0226 / OPT-002）：旧位置 scripts/conversation-pane-dom.test.mjs:5982, docs/product-standards/core/product-behavior.md:312。
 * 斜杠命令/Skill 与 `@` 文件补全菜单保持 0ms 即时打开、120ms 关闭淡出（退场期间冻结快照防止首帧塌陷）、
 * 淡出中途快速重开立即复位无双层残留，且在 `prefers-reduced-motion: reduce` 下立即卸载。
 */
export function resolveAutocompleteMenuVisibilityTransition(params: {
  readonly activeQuery: ActiveTriggerQuery | null;
  readonly prevRenderedQuery: ActiveTriggerQuery | null;
  readonly reducedMotion: boolean;
}): AutocompleteMenuVisibilityTransition {
  if (params.activeQuery) {
    return {
      renderedQuery: params.activeQuery,
      closing: false,
      shouldScheduleClose: false,
      exitDurationMs: MENU_EXIT_DURATION_MS,
    };
  }
  if (!params.prevRenderedQuery || params.reducedMotion) {
    return {
      renderedQuery: null,
      closing: false,
      shouldScheduleClose: false,
      exitDurationMs: MENU_EXIT_DURATION_MS,
    };
  }
  return {
    renderedQuery: params.prevRenderedQuery,
    closing: true,
    shouldScheduleClose: true,
    exitDurationMs: MENU_EXIT_DURATION_MS,
  };
}

/** 生成补全菜单容器在打开与 120ms 退场态的逻辑/无障碍属性：关闭瞬间立即剥离 id、禁交互并挂 ui-menu-closing。 */
export function buildAutocompleteMenuSurfaceAttrs(params: { readonly menuId: string; readonly isSlash: boolean; readonly closing: boolean }): {
  readonly id: string | undefined;
  readonly "aria-label": string;
  readonly "aria-hidden": "true" | undefined;
  readonly "data-side": "top";
  readonly "data-menu-closing": "true" | undefined;
  readonly inert: true | undefined;
  readonly closingClassName: string;
} {
  return {
    id: params.closing ? undefined : params.menuId,
    // 按 6072e9be6 恢复（LP-0469）：旧位置 assets/harness/features/composer/composer-dom.js:275,282
    "aria-label": params.isSlash ? "命令与 Skill" : "工作区文件与目录",
    "aria-hidden": params.closing ? "true" : undefined,
    "data-side": "top",
    "data-menu-closing": params.closing ? "true" : undefined,
    inert: params.closing ? true : undefined,
    closingClassName: params.closing ? "ui-menu-closing pointer-events-none" : "",
  };
}

interface SlashAutocompleteBodyProps {
  readonly menuId: string;
  readonly activeQuery: ActiveTriggerQuery | null;
  readonly skills: readonly SlashAutocompleteItem[];
  readonly commands: readonly SlashAutocompleteItem[];
  readonly activeIndex: number;
  readonly showSlashError: boolean;
  readonly showColdSkillLoading: boolean;
  readonly showEmpty: boolean;
  readonly showFooter: boolean;
  readonly hasTopSlashSection: boolean;
  readonly trimmedSlashError: string;
  readonly skillsListRef: { current: HTMLDivElement | null };
  readonly commandsFooterRef: { current: HTMLDivElement | null };
  readonly onListScroll: (scrollTop: number) => void;
  readonly onFooterScroll: (scrollTop: number) => void;
  readonly onActiveIndexChange: (nextIndex: number) => void;
  readonly onSelectSlashItem: (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => void;
}

function SlashAutocompleteBody({
  menuId,
  activeQuery,
  skills,
  commands,
  activeIndex,
  showSlashError,
  showColdSkillLoading,
  showEmpty,
  showFooter,
  hasTopSlashSection,
  trimmedSlashError,
  skillsListRef,
  commandsFooterRef,
  onListScroll,
  onFooterScroll,
  onActiveIndexChange,
  onSelectSlashItem,
}: SlashAutocompleteBodyProps) {
  return (
    <>
      {hasTopSlashSection ? (
        <div
          ref={skillsListRef}
          data-role="autocomplete-skills-list"
          onScroll={event => onListScroll(event.currentTarget.scrollTop)}
          className="skill-options min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          {showSlashError ? (
            <div className="popover-empty px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">{trimmedSlashError}</div>
          ) : showColdSkillLoading ? (
            <div className="popover-empty px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">正在读取 Skill…</div>
          ) : showEmpty ? (
            <div className="popover-empty px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">没有匹配的可用 Skill</div>
          ) : (
            skills.map((item, idx) => {
              const selected = idx === activeIndex;
              const optionId = getAutocompleteOptionId(menuId, `skill:${item.id}`);
              const label = (item.displayName || item.name).replace(/^\/+/, "");
              const accessibleLabel = resolveSlashOptionAccessibleLabel(item as SlashAutocompleteItemWithHint);
              return (
                // 按 6072e9be6 恢复（LP-0835）：旧位置 assets/harness/ui/tooltip.js:5-160；Slash 技能候选项改用主题化 300ms 提示层，不再设置原生 title。
                <ComposerHoverTooltip key={item.id} content={item.description || label} className="block w-full min-w-0">
                  <button
                    id={optionId}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    aria-label={accessibleLabel}
                    disabled={item.disabled}
                    aria-disabled={item.disabled || undefined}
                    onMouseEnter={() => {
                      if (!item.disabled && !isScrollHoverSuppressed()) onActiveIndexChange(idx);
                    }}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => activeQuery && !item.disabled && onSelectSlashItem(item, activeQuery)}
                    className={cn(
                      "skill-option elves-focus-ring flex w-full min-w-0 cursor-pointer flex-col items-start gap-0.5 rounded-[8px] border-0 px-2.5 py-1.5 text-left text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
                      selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/70",
                      item.disabled && "cursor-not-allowed opacity-45",
                    )}
                  >
                    <strong className="menu-item-name block max-w-full truncate font-medium text-fg">{label}</strong>
                    {item.description ? (
                      <span className="menu-description block max-w-full truncate text-[length:var(--menu-description-font-size,11px)] text-muted">
                        {item.description}
                      </span>
                    ) : null}
                  </button>
                </ComposerHoverTooltip>
              );
            })
          )}
        </div>
      ) : null}

      {/* 用户要求：底部内置命令组绝不收缩（shrink-0），透明底色 + 顶分隔线完整露出；Skill 错误态/冷加载态同样保留底栏 */}
      {showFooter ? (
        <div
          ref={commandsFooterRef}
          data-role="autocomplete-commands-group"
          onScroll={event => onFooterScroll(event.currentTarget.scrollTop)}
          className={cn("skill-menu-footer shrink-0 overflow-visible bg-transparent", hasTopSlashSection && "mt-1 border-t border-menu-divider pt-1")}
        >
          {commands.map((item, cmdIdx) => {
            const flatIdx = skills.length + cmdIdx;
            const selected = flatIdx === activeIndex;
            const optionId = getAutocompleteOptionId(menuId, `cmd:${item.id}`);
            const label = formatSlashCommandLabel(item);
            const desc = item.disabledReason || item.description;
            const accessibleLabel = resolveSlashOptionAccessibleLabel(item as SlashAutocompleteItemWithHint);
            return (
              <button
                key={item.id}
                id={optionId}
                type="button"
                role="option"
                aria-selected={selected}
                aria-label={accessibleLabel}
                disabled={item.disabled}
                aria-disabled={item.disabled || undefined}
                onMouseEnter={() => {
                  if (!item.disabled && !isScrollHoverSuppressed()) onActiveIndexChange(flatIdx);
                }}
                onMouseDown={event => event.preventDefault()}
                onClick={() => activeQuery && !item.disabled && onSelectSlashItem(item, activeQuery)}
                className={cn(
                  "slash-command-option elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[8px] border-0 px-2.5 py-1.5 text-left text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
                  selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/70",
                  item.disabled && "cursor-not-allowed opacity-45",
                )}
              >
                {renderSlashCommandLeadingIcon(item)}
                <span className="menu-item-name shrink-0 font-medium text-fg">{label}</span>
                {desc ? (
                  <span className="menu-description min-w-0 flex-1 truncate text-[length:var(--menu-description-font-size,11px)] text-muted">{desc}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

// 用户要求 Slash 复用菜单视觉时仍由编辑器持有焦点，不能通过菜单按钮抢走光标。（LP-0529 按 6072e9be6 恢复）
export function ComposerAutocompleteMenu({
  menuId = "composer-autocomplete-menu",
  activeQuery,
  slashItems = [],
  selectedSkills = [],
  workspaceFiles = [],
  activeIndex,
  onActiveIndexChange,
  onSelectSlashItem,
  onSelectFileMention,
  loadingFiles = false,
  loadingSkills = false,
  slashErrorMessage = "",
  fileErrorMessage,
  filePhase,
  hasProject = true,
  className,
}: ComposerAutocompleteMenuProps) {
  const fileMentionCtx = useContext(ComposerFileMentionStateContext);
  const [renderedQuery, setRenderedQuery] = useState<ActiveTriggerQuery | null>(activeQuery);
  const [closing, setClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);
  const renderedQueryRef = useRef<ActiveTriggerQuery | null>(activeQuery);
  renderedQueryRef.current = renderedQuery;
  const menuRef = useRef<HTMLDivElement | null>(null);
  const skillsListRef = useRef<HTMLDivElement | null>(null);
  const commandsFooterRef = useRef<HTMLDivElement | null>(null);
  const filesListRef = useRef<HTMLDivElement | null>(null);
  const prevQueryKeyRef = useRef<string>("");
  const prevActiveIndexRef = useRef<number>(-1);
  const savedScrollRef = useRef<{ list: number; footer: number }>({ list: 0, footer: 0 });

  useEffect(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    const transition = resolveAutocompleteMenuVisibilityTransition({
      activeQuery,
      prevRenderedQuery: renderedQueryRef.current,
      reducedMotion: prefersReducedMotion(),
    });
    setRenderedQuery(transition.renderedQuery);
    setClosing(transition.closing);
    if (transition.shouldScheduleClose && typeof window !== "undefined") {
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        setClosing(false);
        setRenderedQuery(null);
      }, transition.exitDurationMs);
    }
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [activeQuery]);

  const effectiveQuery = activeQuery ?? (closing ? renderedQuery : null);
  const liveEntries = useMemo(
    () => buildFlattenedAutocompleteEntries(effectiveQuery, slashItems, workspaceFiles, selectedSkills),
    [effectiveQuery, selectedSkills, slashItems, workspaceFiles],
  );
  const frozenEntriesRef = useRef(liveEntries);
  if (activeQuery && (liveEntries.flat.length > 0 || !closing)) {
    frozenEntriesRef.current = liveEntries;
  }
  const { skills, commands, files, flat } = !activeQuery && closing ? frozenEntriesRef.current : liveEntries;

  const activeQueryKey = buildAutocompleteQuerySegmentKey(activeQuery);
  const prevIndexResetQueryKeyRef = useRef<string>("");

  // 按 6072e9be6 恢复（LP-0217）：光标跨两处相同 `/open` 跳转或更换查词区段时，立即将高亮索引重置为 0。
  useEffect(() => {
    if (!activeQuery) {
      prevIndexResetQueryKeyRef.current = "";
      return;
    }
    if (prevIndexResetQueryKeyRef.current && prevIndexResetQueryKeyRef.current !== activeQueryKey && activeIndex !== 0) {
      onActiveIndexChange(0);
    }
    prevIndexResetQueryKeyRef.current = activeQueryKey;
  }, [activeIndex, activeQuery, activeQueryKey, onActiveIndexChange]);

  useEffect(() => {
    if (!activeQuery || flat.length === 0) return;
    const clamped = clampEnabledAutocompleteIndex(flat, activeIndex);
    if (clamped !== activeIndex) {
      onActiveIndexChange(clamped);
    }
  }, [activeIndex, activeQuery, flat, onActiveIndexChange]);

  useLayoutEffect(() => {
    if (!activeQuery) {
      prevQueryKeyRef.current = "";
      prevActiveIndexRef.current = -1;
      savedScrollRef.current = { list: 0, footer: 0 };
      return;
    }
    const queryChanged = prevQueryKeyRef.current !== activeQueryKey;
    const activeChanged = prevActiveIndexRef.current !== activeIndex;
    prevQueryKeyRef.current = activeQueryKey;
    prevActiveIndexRef.current = activeIndex;

    const listEl = activeQuery.trigger === "/" ? skillsListRef.current : filesListRef.current;
    const footerEl = activeQuery.trigger === "/" ? commandsFooterRef.current : null;
    const activeNode = menuRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ?? null;
    syncAutocompleteMenuScroll({
      queryChanged,
      activeChanged,
      listEl,
      footerEl,
      activeNode,
      prevListScrollTop: savedScrollRef.current.list,
      prevFooterScrollTop: savedScrollRef.current.footer,
    });
    savedScrollRef.current = {
      list: listEl?.scrollTop ?? 0,
      footer: footerEl?.scrollTop ?? 0,
    };
  }, [activeIndex, activeQuery, activeQueryKey, flat.length]);

  if (!effectiveQuery) return null;

  const isSlash = effectiveQuery.trigger === "/";
  const trimmedSlashError = slashErrorMessage.trim();
  const slashDisplay = resolveSlashMenuDisplayState({
    isSlash,
    slashErrorMessage: trimmedSlashError,
    loadingSkills,
    skillCount: skills.length,
    commandCount: commands.length,
  });
  const effectiveFilePhase = filePhase ?? fileMentionCtx?.phase;
  const effectiveFileError = (fileErrorMessage ?? fileMentionCtx?.errorMessage ?? "").trim();
  const fileDisplay = resolveFileMentionMenuDisplayState({
    hasProject,
    filePhase: effectiveFilePhase,
    fileErrorMessage: effectiveFileError,
    loadingFiles,
    fileCount: files.length,
  });
  const showSlashError = slashDisplay.showTopError;
  const showColdSkillLoading = slashDisplay.showColdLoading;
  const hasTopSlashSection = showSlashError || showColdSkillLoading || slashDisplay.showEmpty || skills.length > 0;
  const surfaceAttrs = buildAutocompleteMenuSurfaceAttrs({ menuId, isSlash, closing: !activeQuery && closing });
  const menuDataState = isSlash
    ? showSlashError
      ? "error"
      : showColdSkillLoading
        ? "loading"
        : undefined
    : fileDisplay.phase === "ready" || fileDisplay.phase === "empty"
      ? undefined
      : fileDisplay.phase;

  return (
    <div
      ref={menuRef}
      id={surfaceAttrs.id}
      role="listbox"
      aria-label={surfaceAttrs["aria-label"]}
      aria-hidden={surfaceAttrs["aria-hidden"]}
      inert={surfaceAttrs.inert}
      data-role="composer-autocomplete-menu"
      data-trigger={effectiveQuery.trigger}
      data-state={menuDataState}
      data-side={surfaceAttrs["data-side"]}
      data-menu-closing={surfaceAttrs["data-menu-closing"]}
      className={cn(
        "elves-menu-popup composer-popover absolute bottom-[calc(100%+10px)] left-0 z-[40] flex max-h-[min(480px,80vh)] w-[min(380px,100%)] flex-col overflow-x-hidden overflow-y-auto overscroll-contain rounded-[12px] border border-line bg-control p-1 text-fg shadow-lg",
        isSlash ? "skill-menu" : "file-mention-menu",
        surfaceAttrs.closingClassName,
        className,
      )}
    >
      {isSlash ? (
        <SlashAutocompleteBody
          menuId={menuId}
          activeQuery={activeQuery}
          skills={skills}
          commands={commands}
          activeIndex={activeIndex}
          showSlashError={showSlashError}
          showColdSkillLoading={showColdSkillLoading}
          showEmpty={slashDisplay.showEmpty}
          showFooter={slashDisplay.showFooter}
          hasTopSlashSection={hasTopSlashSection}
          trimmedSlashError={trimmedSlashError}
          skillsListRef={skillsListRef}
          commandsFooterRef={commandsFooterRef}
          onListScroll={scrollTop => {
            savedScrollRef.current.list = scrollTop;
          }}
          onFooterScroll={scrollTop => {
            savedScrollRef.current.footer = scrollTop;
          }}
          onActiveIndexChange={onActiveIndexChange}
          onSelectSlashItem={onSelectSlashItem}
        />
      ) : (
        <div
          ref={filesListRef}
          data-role="autocomplete-files-list"
          onScroll={event => {
            savedScrollRef.current.list = event.currentTarget.scrollTop;
          }}
          className="file-mention-options min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          {fileDisplay.phase !== "ready" ? (
            <div className="popover-empty px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">{fileDisplay.message}</div>
          ) : (
            files.map((file, idx) => {
              const selected = idx === activeIndex;
              const baseName = file.path.split("/").at(-1) || file.path;
              const entryKey = `file:${file.projectId ?? ""}:${file.path}`;
              const optionId = getAutocompleteOptionId(menuId, entryKey);
              const gitStatus = (file.changeStatus || (file.modified ? "M" : "")).trim().toUpperCase().slice(0, 1);
              const relPath = file.isDir ? (file.path.endsWith("/") ? file.path : `${file.path}/`) : file.path;

              return (
                // 用户要求（2026-12-09）：@ 文件候选弹窗鼠标指向文件项时不显示 hover 提示（保留 aria-label 供无障碍读屏）。（LP-0530 按 6072e9be6 恢复）
                <button
                  key={`${file.projectId ?? ""}:${file.path}`}
                  id={optionId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-label={resolveFileMentionOptionAccessibleLabel(file)}
                  onMouseEnter={() => {
                    if (!isScrollHoverSuppressed()) onActiveIndexChange(idx);
                  }}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => activeQuery && onSelectFileMention(file, activeQuery)}
                  className={cn(
                    "file-mention-option elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[8px] border-0 px-2.5 py-1.5 text-left text-[length:var(--control-font-size-md,13px)] leading-[1.35]",
                    selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/70",
                  )}
                >
                  {/* 对齐 6072e9be6 shared-ui.css:422：文件补全菜单目录/文件图标按文字 1em 缩放。 */}
                  {file.isDir ? (
                    <Icon name="folderClosed" size="1em" className="shrink-0 text-muted" />
                  ) : (
                    <FileIcon path={file.path} tab size="1em" className="shrink-0" />
                  )}
                  <span className="flex min-w-0 flex-1 flex-col">
                    <strong className="menu-item-name block max-w-full truncate font-medium text-fg">{file.isDir ? `${baseName}/` : baseName}</strong>
                    <span className="menu-description block max-w-full truncate font-mono text-[0.78em] text-muted">{relPath}</span>
                  </span>
                  {gitStatus ? (
                    <span
                      data-status={gitStatus}
                      aria-hidden="true"
                      className={cn(
                        "file-mention-git-badge inline-flex min-w-[1.6em] shrink-0 items-center justify-center rounded-[4px] px-[5px] py-[1px] font-mono text-[0.71429rem] font-semibold leading-[1.3]",
                        gitStatusBadgeClass(gitStatus),
                      )}
                    >
                      {gitStatus}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}
