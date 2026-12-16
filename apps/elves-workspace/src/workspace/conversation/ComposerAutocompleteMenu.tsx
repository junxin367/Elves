import { Badge, Icon, cn } from "@elves/ui";
import { useEffect, useMemo } from "react";
import {
  type ActiveTriggerQuery,
  type SlashAutocompleteItem,
  type WorkspaceFileCandidate,
  filterFileMentionCandidates,
  filterSlashAutocompleteItems,
} from "./composerModel";
import { getAutocompleteOptionId } from "./composerFileMentions";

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

/**
 * `/` 斜杠命令/Skill 与 `@` 工作区文件补全浮层（ComposerAutocompleteMenu，修复 W-30 & W-33）：
 * - W-33：外层容器采用 `overflow-y-auto`（移除阻断滚动的 `overflow-hidden`），极端低视口下外层可作为兜底滚动容器，
 *   同时保持 Skill 内层滚动区与底部命令组 `shrink-0` 永不压缩裁切完整露出；
 * - W-30：为 `role="listbox"` 绑定 `id={menuId}`，为每个 `role="option"` 分配稳定 `id`，与编辑器 `aria-activedescendant` 同步；
 * - 用户要求在已有文字或文件内容后面输入 `/` 时同样显示 Skill，并对齐 Codex App 支持多词空格、连写与 CamelHumps 匹配及组内按匹配分排序；
 * - 用户要求 Slash 复用菜单视觉时仍由编辑器持有焦点，不能通过菜单按钮抢走光标；用户要求 Slash 菜单保持编辑器焦点，不能点击菜单按钮时抢走光标（所有选项 `onMouseDown={e => e.preventDefault()}`）；
 * - 用户要求 Skill 缓存优先且静默更新：有可用缓存（含后台静默刷新）时绝不进入 loading 阶段，仅首次完全无可用缓存且冷加载真正在途时展示轻量读取提示；
 * - 用户要求在 `/` 菜单提供提示词优化（服务未开启时以禁用态展示），点击只移除 `/` 查询文本，保留其余提示词、Skill 和附件；
 * - 用户要求取回后复用 Skill 输入；会话操作命令仍由各自可用条件控制，不能随菜单一起放开；
 * - 用户要求（2026-12-08）将 Codex App 风格无底框行内 Skill 标签统一到 Codex / Claude / Antigravity 全部实例；
 * - 用户要求减少 `@` 候选菜单非必要默认 hover `title`，文件名与路径已完整展示，仅保留 `aria-label`。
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
  // 缓存优先：有可用候选（含后台静默刷新）时绝不显示 loading 占位，仅冷加载且无候选时提示
  const showColdSkillLoading = isSlash && loadingSkills && skills.length === 0 && commands.length === 0;

  return (
    <div
      id={menuId}
      role="listbox"
      aria-label={isSlash ? "斜杠命令与技能补全" : "工作区文件补全"}
      data-role="composer-autocomplete-menu"
      data-trigger={activeQuery.trigger}
      className={cn(
        "absolute right-2 bottom-full left-2 z-[40] mb-1.5 flex max-h-[280px] flex-col overflow-y-auto rounded-[12px] border border-line bg-bg text-fg shadow-lg",
        className,
      )}
    >
      {isSlash ? (
        <>
          {showColdSkillLoading ? (
            <div className="px-3 py-3 text-[length:var(--control-font-size-sm,12px)] text-muted">正在读取技能列表…</div>
          ) : skills.length === 0 && commands.length === 0 ? (
            <div className="px-3 py-3 text-[length:var(--control-font-size-sm,12px)] text-muted">未找到匹配的技能或命令</div>
          ) : (
            <>
              {/* Skill 列表独立滚动区，单行省略描述 */}
              {skills.length > 0 ? (
                <div data-role="autocomplete-skills-list" className="min-h-0 flex-1 overflow-y-auto p-1">
                  <div className="px-2 py-1 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted select-none">技能</div>
                  {skills.map((item, idx) => {
                    const selected = idx === activeIndex;
                    const optionId = getAutocompleteOptionId(menuId, `skill:${item.id}`);
                    return (
                      <button
                        key={item.id}
                        id={optionId}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={item.disabled}
                        onMouseEnter={() => onActiveIndexChange(idx)}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => onSelectSlashItem(item, activeQuery)}
                        className={cn(
                          "elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[8px] border-0 px-2 py-1.5 text-left text-[length:var(--control-font-size-sm,12px)]",
                          selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/60",
                          item.disabled && "cursor-not-allowed opacity-45",
                        )}
                      >
                        <Icon name="sparkles" size={13} className="shrink-0 text-accent-text" />
                        <span className="shrink-0 font-medium">/{item.displayName || item.name}</span>
                        {item.description ? (
                          <span className="min-w-0 flex-1 truncate text-[length:var(--menu-description-font-size,11px)] text-muted">{item.description}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}

              {/* 用户要求：底部内置命令组绝不收缩（shrink-0），始终完整露出 */}
              {commands.length > 0 ? (
                <div data-role="autocomplete-commands-group" className="shrink-0 border-t border-line bg-side/45 p-1">
                  <div className="px-2 py-1 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted select-none">命令</div>
                  {commands.map((item, cmdIdx) => {
                    const flatIdx = skills.length + cmdIdx;
                    const selected = flatIdx === activeIndex;
                    const optionId = getAutocompleteOptionId(menuId, `cmd:${item.id}`);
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
                          "elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[8px] border-0 px-2 py-1.5 text-left text-[length:var(--control-font-size-sm,12px)]",
                          selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/60",
                          item.disabled && "cursor-not-allowed opacity-45",
                        )}
                      >
                        <Icon name="terminal" size={13} className="shrink-0 text-muted" />
                        <span className="shrink-0 font-medium">/{item.displayName || item.name}</span>
                        {item.description || item.disabledReason ? (
                          <span className="min-w-0 flex-1 truncate text-[length:var(--menu-description-font-size,11px)] text-muted">
                            {item.disabledReason || item.description}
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
        <div data-role="autocomplete-files-list" className="min-h-0 flex-1 overflow-y-auto p-1">
          {loadingFiles ? (
            <div className="px-3 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">正在搜索工作区文件…</div>
          ) : files.length === 0 ? (
            <div className="px-3 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted">未找到匹配的工作区文件</div>
          ) : (
            files.map((file, idx) => {
              const selected = idx === activeIndex;
              const baseName = file.path.split("/").at(-1) || file.path;
              const entryKey = `file:${file.projectId ?? ""}:${file.path}`;
              const optionId = getAutocompleteOptionId(menuId, entryKey);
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
                    "elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[8px] border-0 px-2 py-1.5 text-left text-[length:var(--control-font-size-sm,12px)]",
                    selected ? "bg-hover text-fg" : "bg-transparent text-fg hover:bg-hover/60",
                  )}
                >
                  <Icon name={file.isDir ? "folder" : "file"} size={13} className="shrink-0 text-info" />
                  <span className="shrink-0 font-medium">{file.isDir ? `${baseName}/` : baseName}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[length:var(--menu-description-font-size,11px)] text-muted">{file.path}</span>
                  {file.modified ? (
                    <Badge variant="warning" size="sm">
                      已修改
                    </Badge>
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
