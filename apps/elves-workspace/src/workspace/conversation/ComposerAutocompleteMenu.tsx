import { FileIcon, Icon, PROMPT_OPTIMIZATION_EMOJI, cn } from "@elves/ui";
import { type ReactNode, useEffect, useMemo } from "react";
import { getAutocompleteOptionId } from "./composerFileMentions";
import {
  type ActiveTriggerQuery,
  type SlashAutocompleteItem,
  type WorkspaceFileCandidate,
  filterFileMentionCandidates,
  filterSlashAutocompleteItems,
} from "./composerModel";

export { getAutocompleteOptionId };

export interface ComposerAutocompleteMenuProps {
  readonly menuId?: string;
  readonly activeQuery: ActiveTriggerQuery | null;
  readonly slashItems?: readonly SlashAutocompleteItem[];
  readonly workspaceFiles?: readonly WorkspaceFileCandidate[];
  readonly activeIndex: number;
  readonly onActiveIndexChange: (nextIndex: number) => void;
  readonly onSelectSlashItem: (item: SlashAutocompleteItem, query: ActiveTriggerQuery) => void;
  readonly onSelectFileMention: (file: WorkspaceFileCandidate, query: ActiveTriggerQuery) => void;
  readonly onDismissEscape?: () => void;
  readonly loadingFiles?: boolean;
  readonly loadingSkills?: boolean;
  /** 是否已选择工作区项目（供 `@` 补全空态区分未选项目与无匹配） */
  readonly hasProject?: boolean;
  readonly className?: string;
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
): {
  readonly skills: SlashAutocompleteItem[];
  readonly commands: SlashAutocompleteItem[];
  readonly files: WorkspaceFileCandidate[];
  readonly flat: FlattenedAutocompleteEntry[];
} {
  if (!activeQuery) return { skills: [], commands: [], files: [], flat: [] };
  if (activeQuery.trigger === "/") {
    const { skills, commands } = filterSlashAutocompleteItems(slashItems, activeQuery.query);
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
export function ComposerAutocompleteMenu({
  menuId = "composer-autocomplete-menu",
  activeQuery,
  slashItems = [],
  workspaceFiles = [],
  activeIndex,
  onActiveIndexChange,
  onSelectSlashItem,
  onSelectFileMention,
  loadingFiles = false,
  loadingSkills = false,
  hasProject = true,
  className,
}: ComposerAutocompleteMenuProps) {
  const { skills, commands, files, flat } = useMemo(
    () => buildFlattenedAutocompleteEntries(activeQuery, slashItems, workspaceFiles),
    [activeQuery, slashItems, workspaceFiles],
  );

  useEffect(() => {
    if (flat.length === 0) return;
    if (activeIndex >= flat.length) {
      onActiveIndexChange(0);
    }
  }, [activeIndex, flat.length, onActiveIndexChange]);

  if (!activeQuery) return null;

  const isSlash = activeQuery.trigger === "/";
  const showColdSkillLoading = isSlash && loadingSkills && skills.length === 0 && commands.length === 0;

  return (
    <div
      id={menuId}
      role="listbox"
      aria-label={isSlash ? "斜杠命令与技能补全" : "工作区文件补全"}
      data-role="composer-autocomplete-menu"
      data-trigger={activeQuery.trigger}
      className={cn(
        "composer-popover absolute bottom-[calc(100%+10px)] left-0 z-[40] flex max-h-[min(480px,80vh)] w-[min(380px,100%)] flex-col overflow-x-hidden overflow-y-auto overscroll-contain rounded-[12px] border border-line bg-control p-1 text-fg shadow-lg",
        isSlash ? "skill-menu" : "file-mention-menu",
        className,
      )}
    >
      {isSlash ? (
        <>
          {showColdSkillLoading ? (
            <div className="px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">正在读取 Skill…</div>
          ) : skills.length === 0 && commands.length === 0 ? (
            <div className="px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">没有匹配的可用 Skill</div>
          ) : (
            <>
              {skills.length > 0 ? (
                <div data-role="autocomplete-skills-list" className="skill-options min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  {skills.map((item, idx) => {
                    const selected = idx === activeIndex;
                    const optionId = getAutocompleteOptionId(menuId, `skill:${item.id}`);
                    const label = (item.displayName || item.name).replace(/^\/+/, "");
                    return (
                      <button
                        key={item.id}
                        id={optionId}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={item.disabled}
                        title={item.description || label}
                        onMouseEnter={() => onActiveIndexChange(idx)}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => onSelectSlashItem(item, activeQuery)}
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
                    );
                  })}
                </div>
              ) : null}

              {/* 用户要求：底部内置命令组绝不收缩（shrink-0），透明底色 + 顶分隔线完整露出 */}
              {commands.length > 0 ? (
                <div
                  data-role="autocomplete-commands-group"
                  className={cn("skill-menu-footer shrink-0 overflow-visible bg-transparent", skills.length > 0 && "mt-1 border-t border-menu-divider pt-1")}
                >
                  {commands.map((item, cmdIdx) => {
                    const flatIdx = skills.length + cmdIdx;
                    const selected = flatIdx === activeIndex;
                    const optionId = getAutocompleteOptionId(menuId, `cmd:${item.id}`);
                    const label = formatSlashCommandLabel(item);
                    const desc = item.disabledReason || item.description;
                    return (
                      <button
                        key={item.id}
                        id={optionId}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={item.disabled}
                        onMouseEnter={() => onActiveIndexChange(flatIdx)}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => onSelectSlashItem(item, activeQuery)}
                        className={cn(
                          "slash-command-option elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[8px] border-0 px-2.5 py-1.5 text-left text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
                          selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/70",
                          item.disabled && "cursor-not-allowed opacity-45",
                        )}
                      >
                        {renderSlashCommandLeadingIcon(item)}
                        <span className="menu-item-name shrink-0 font-medium text-fg">{label}</span>
                        {desc ? (
                          <span className="menu-description min-w-0 flex-1 truncate text-[length:var(--menu-description-font-size,11px)] text-muted">
                            {desc}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </>
          )}
        </>
      ) : (
        <div data-role="autocomplete-files-list" className="file-mention-options min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {loadingFiles ? (
            <div className="px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">正在搜索工作区文件…</div>
          ) : files.length === 0 ? (
            <div className="px-2.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">
              {hasProject ? "没有匹配的工作区文件或目录" : "请先选择项目文件夹，再使用 @ 引用工作区文件"}
            </div>
          ) : (
            files.map((file, idx) => {
              const selected = idx === activeIndex;
              const baseName = file.path.split("/").at(-1) || file.path;
              const entryKey = `file:${file.projectId ?? ""}:${file.path}`;
              const optionId = getAutocompleteOptionId(menuId, entryKey);
              const gitStatus = (file.changeStatus || (file.modified ? "M" : "")).trim().toUpperCase().slice(0, 1);

              return (
                <button
                  key={`${file.projectId ?? ""}:${file.path}`}
                  id={optionId}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-label={file.isDir ? `目录 ${file.path}` : `文件 ${file.path}`}
                  onMouseEnter={() => onActiveIndexChange(idx)}
                  onMouseDown={event => event.preventDefault()}
                  onClick={() => onSelectFileMention(file, activeQuery)}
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
                    <span className="menu-description block max-w-full truncate font-mono text-[0.78em] text-muted">{file.path}</span>
                  </span>
                  {gitStatus ? (
                    <span
                      data-status={gitStatus}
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
