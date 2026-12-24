import { Button, type ContextMenuPoint, Icon, PopoverMenu, type PopoverMenuItem, Tooltip, cn } from "@elves/ui";
import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import type { PreparedRecentSidebarView } from "../../stores/sidebarStore";
import { EraserIcon, InstanceBackendIcon, SlidersHorizontalIcon } from "./ShellIcons";
import { type RowMenuOpenOptions, SidebarThreadActionSlot } from "./SidebarRowBadges";
import {
  buildThreadRowTitleTooltip,
  resolveSessionStatus,
  resolveThreadBackend,
  resolveThreadProjectName,
  resolveThreadSecondaryBadges,
  type SidebarThreadEntry,
  type ThreadDeletionRecord,
} from "./shellModel";

export interface SidebarRecentViewProps {
  readonly view: PreparedRecentSidebarView;
  readonly selectedThreadId: string | null;
  /** 新建会话发送已受理刚插入侧栏时的会话 ID（驱动行纯原地 240ms 透明度淡入，零位移） */
  readonly enteringThreadId?: string | null;
  readonly collapsedSectionIds: ReadonlySet<string>;
  readonly searchActive: boolean;
  readonly showPinned: boolean;
  readonly showMultiInstanceBadge: boolean;
  readonly readOnly: boolean;
  /** W-02：侧栏行菜单按钮全局禁用态（readOnly || sidebarBusy || !anyBackendConnected），不受主会话局部只读连坐禁用 */
  readonly rowMenuDisabled?: boolean;
  /** 手机端/窄窗抽屉态下隐藏会话行 `...` 按钮（保留 42px 占位与长按菜单） */
  readonly showRowMenuAlways?: boolean;
  /** 当前已展开上下文菜单的会话 ID（用于保持行高亮、显现「…」并隐藏状态图标） */
  readonly activeMenuThreadId?: string | null;
  readonly priorityClearing: boolean;
  /** 按 6072e9be6 恢复（LP-0740 / LP-0741）：清除已读按钮完整禁用态（clearing || !scope || !online || readOnly） */
  readonly priorityClearDisabled?: boolean;
  readonly priorityOptionsMenuOpen: boolean;
  readonly priorityMenuItems: readonly PopoverMenuItem[];
  readonly loadingMore: boolean;
  readonly emptyState: ReactNode;
  readonly getThreadDeletion: (threadId: string) => ThreadDeletionRecord | null;
  readonly onToggleSection: (sectionKey: string) => void;
  readonly onClearPriorityRead: (ids: readonly string[]) => void;
  readonly onPriorityOptionsMenuOpenChange: (open: boolean) => void;
  readonly onPriorityAreaHoverChange: (hovering: boolean, pointerType?: string) => void;
  readonly onSidebarPressChange?: (pressing: boolean) => void;
  readonly onSelectThread: (thread: SidebarThreadEntry) => void;
  readonly onOpenThreadContextMenu: (
    thread: SidebarThreadEntry,
    inPrioritySection: boolean,
    point: ContextMenuPoint,
    opts?: RowMenuOpenOptions,
    rowKey?: string,
  ) => void;
  readonly onRowPointerDown: (
    event: ReactPointerEvent<HTMLElement>,
    openMenu: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void,
    rowKey: string,
  ) => void;
  readonly onRowContextMenu?: (
    event: ReactMouseEvent<HTMLElement>,
    openMenu: (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => void,
    rowKey: string,
  ) => void;
  readonly onDisposeRowMenuGesture?: () => void;
  readonly consumeSwallowedLongPressClick: (rowKey: string) => boolean;
  readonly onShowMoreLocalRecent: () => void;
  readonly onLoadMoreServer?: () => void;
}

interface RecentSectionHeaderProps {
  readonly sectionKey: string;
  readonly label: string;
  readonly expanded: boolean;
  readonly actions?: ReactNode;
  readonly onToggle: () => void;
}

function RecentSectionHeader({ sectionKey, label, expanded, actions, onToggle }: RecentSectionHeaderProps) {
  return (
    <div
      data-section-header={sectionKey}
      // 对齐 6072e9be6 layout.css:204-213：分组头统一 36px 最小高度、4px 8px 0 内边距、8px 间距，与项目视图分组头保持同节奏。
      className="section-label flex min-h-[36px] items-center justify-between gap-2 px-2 pt-1 pb-0 select-none [-webkit-user-select:none]"
    >
      {/* 对齐旧基线 sidebar/list.js:1707 与 layout.css:205-206：分组头折叠箭头置于文字右侧，11px 常规字重、悬停无底色且不展示多余数字计数。 */}
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`${label}分组`}
        onClick={onToggle}
        className="section-toggle elves-focus-ring inline-flex min-h-[32px] min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[var(--radius-control,8px)] border-0 bg-transparent p-0 text-left text-[length:var(--menu-description-font-size,11px)] font-normal text-muted"
      >
        <span className="truncate">{label}</span>
        {/* 对齐 6072e9be6 layout.css:207：分组折叠箭头固定 12px。 */}
        <Icon
          name={expanded ? "chevronDown" : "chevronRight"}
          size={12}
          className="shrink-0 text-muted transition-transform duration-150 motion-reduce:transition-none"
        />
      </button>
      {actions ? <div className="priority-section-actions flex shrink-0 items-center gap-1">{actions}</div> : null}
    </div>
  );
}

/**
 * 侧栏「最近」视图渲染器：
 * - 用户要求独立客户端、网页和 Android 共用优先事项。冷启动/恢复只投影服务名单；旧服务没有名单时只显示当前待处理会话，不伪造可写的共享状态。
 * - 用户要求双滑杆图标固定在优先事项最右侧，清除已读紧邻其左侧；操作区不伸缩、不换行，标题可省略，清除按钮出现/消失时不能挪动最右侧入口；
 * - 用户要求设置图标固定在最右侧，清除已读在其左侧；空优先事项也保留标题和入口。内部分组键沿用 list:priority，改名不清除已有折叠及优先事项状态。
 * - 用户要求：优先事项分组内会话只要已读且空闲无待处理，或处于异常状态（无运行/等待/活跃队列）均可立即“移出分组”与通过分组统一清除按钮一并移出，不再等待“状态优先”排序保护期或 5 秒已读抑制补拉延迟；排序自身的聚焦保位与下沉防跳位保护保持不变。
 * - 用户要求移出分组与清除已读会话响应快捷：服务端已核对并返回最新权威名单时直接应用到本地侧栏，跳过关键路径上的二次串行全量 loadSidebar。
 * - 用户要求侧栏参考原版 Codex：悬停、当前选中和菜单展开共用文字基色的透明覆盖层，不重复叠加。
 * - 用户要求选中会话时标题不额外加粗：最近、项目和置顶列表共用选中底色，文字继续继承原程序字重。
 * - 用户要求项目名与日期分组参考 Codex 的辅助文字层级：共用前景色和对比度派生的 muted，禁止固定灰色。
 * - 用户要求 Codex、Claude 与 Antigravity 列表均显示对应品牌，置顶不再用通用聊天图标；最近列表仅在标题行放图标，与项目/置顶列表共用 1em 尺寸、3px 间距和文字居中对齐规则。
 * - 用户要求最近会话图标只占标题行；项目名与标题行同起点，不因图标预留额外一列。
 * - 用户要求 PC 会话行仅 hover 时显示“…”；选中行或标题获得焦点不常显；键盘聚焦按钮（仅非 pointer 模态）、菜单已展开时保留入口，并与右侧执行/未读图标互斥。
 */
export function SidebarRecentView({
  view,
  selectedThreadId,
  enteringThreadId = null,
  collapsedSectionIds,
  searchActive,
  showPinned,
  showMultiInstanceBadge,
  readOnly,
  rowMenuDisabled = false,
  showRowMenuAlways = false,
  activeMenuThreadId = null,
  priorityClearing,
  priorityClearDisabled,
  priorityOptionsMenuOpen,
  priorityMenuItems,
  loadingMore,
  emptyState,
  getThreadDeletion,
  onToggleSection,
  onClearPriorityRead,
  onPriorityOptionsMenuOpenChange,
  onPriorityAreaHoverChange,
  onSelectThread,
  onOpenThreadContextMenu,
  onRowPointerDown,
  onRowContextMenu,
  onDisposeRowMenuGesture,
  consumeSwallowedLongPressClick,
  onShowMoreLocalRecent,
  onLoadMoreServer,
}: SidebarRecentViewProps) {
  const isSectionExpanded = (sectionKey: string) => searchActive || !collapsedSectionIds.has(sectionKey);
  // 按 6072e9be6 恢复（LP-0738）：旧位置 assets/harness/features/sidebar/list.js:1692-1696；搜索态点击分组头短路，不篡改已保存折叠态。
  const handleToggleSection = (sectionKey: string) => {
    if (searchActive) return;
    onToggleSection(sectionKey);
  };
  const effectivePriorityClearDisabled = priorityClearDisabled ?? (priorityClearing || readOnly);

  const renderRecentThreadRow = (thread: SidebarThreadEntry, scopeKey: string, inPrioritySection: boolean) => {
    const rowKey = `${scopeKey}:${thread.id}`;
    const status = resolveSessionStatus(thread);
    const deletion = getThreadDeletion(thread.id);
    const badges = resolveThreadSecondaryBadges(thread, { deletion });
    const titleText = thread.title?.trim() || thread.id;
    const titleTooltip = buildThreadRowTitleTooltip(thread, status, deletion);
    const threadBackend = resolveThreadBackend(thread);
    const projectName = resolveThreadProjectName(thread, view.projectNameById);
    const isSelected = selectedThreadId === thread.id;
    const isMenuOpen = activeMenuThreadId === thread.id;
    const openMenuAt = (point: ContextMenuPoint, opts?: RowMenuOpenOptions) => onOpenThreadContextMenu(thread, inPrioritySection, point, opts, rowKey);

    const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        onDisposeRowMenuGesture?.();
        const rect = event.currentTarget.getBoundingClientRect();
        openMenuAt({ x: Math.round(rect.right), y: Math.round(rect.bottom) }, { restoreFocusOnClose: true, restoreFocusTarget: event.currentTarget });
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!badges.isDeletionLocked) onSelectThread(thread);
      }
    };

    return (
      <div
        key={rowKey}
        role="option"
        tabIndex={0}
        aria-selected={isSelected}
        aria-current={isSelected ? "page" : undefined}
        aria-disabled={badges.isDeletionLocked || undefined}
        data-row-kind="thread"
        data-thread-id={thread.id}
        data-sidebar-row-key={rowKey}
        data-priority-row={inPrioritySection ? "true" : undefined}
        data-deletion-locked={badges.isDeletionLocked ? "true" : undefined}
        onClick={() => {
          if (consumeSwallowedLongPressClick(rowKey)) return;
          if (badges.isDeletionLocked) return;
          onSelectThread(thread);
        }}
        onKeyDown={handleKeyDown}
        onPointerDown={event => {
          onRowPointerDown(event, openMenuAt, rowKey);
        }}
        onContextMenu={(event: ReactMouseEvent<HTMLDivElement>) => {
          event.preventDefault();
          event.stopPropagation();
          if (onRowContextMenu) {
            onRowContextMenu(event, openMenuAt, rowKey);
            return;
          }
          openMenuAt({ x: event.clientX, y: event.clientY });
        }}
        className={cn(
          // 对齐 6072e9be6 layout.css:220-237：最近会话行 48px 最小高度、上下 6px 内边距、左 8px 右 0（右侧 34px/42px 操作槽贴齐行尾），
          // 标题 20px 行高 + 项目名 16px 行高无多余间隙，悬停/选中/菜单展开共用 --sidebar-row-highlight 且不重复叠加。
          // 按 v0.1.3 基线还原（UIP-0070）：最近视图会话行设置上下 1px 外边距（my-[1px]），配合块级分组容器折叠为相邻行 1px 间隔，手机抽屉同步对齐。
          "thread-row thread-row-recent elves-focus-ring group/thread my-[1px] flex min-h-[48px] w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--radius-control,8px)] py-[6px] pl-2 pr-0 text-left text-[length:var(--control-font-size-md,13px)] leading-normal text-fg select-none [-webkit-user-select:none]",
          "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--sidebar-row-highlight,var(--hover))]",
          (isSelected || isMenuOpen) && "bg-[var(--sidebar-row-highlight,var(--hover))]",
          enteringThreadId === thread.id && "thread-row-handover-enter",
          badges.isDeletionLocked && "opacity-60",
        )}
      >
        <div title={titleTooltip} className="thread-copy flex min-w-0 flex-1 flex-col justify-center overflow-hidden">
          <div className="thread-label flex min-w-0 items-center gap-[3px] leading-[20px]">
            {/* 用户要求 Codex、Claude 与 Antigravity 列表均显示对应品牌，置顶不再用通用聊天图标；最近列表仅在标题行放图标，与项目/置顶列表共用 1em 尺寸、3px 间距和文字居中对齐规则。（LP-0738 按 6072e9be6 恢复） */}
            {/* 对齐 6072e9be6 conversation.css:426：保留原品牌配色且按文字 1em 缩放，严禁叠加 text-muted 或 opacity-* 覆盖品牌色。 */}
            <InstanceBackendIcon
              backend={threadBackend}
              instanceId={thread.instanceId}
              wslDistribution={thread.wslDistribution}
              size="1em"
              className="shrink-0"
            />
            <span className="min-w-0 flex-1 truncate">{titleText}</span>
          </div>
          <span className="thread-project truncate text-[0.78571rem] font-normal leading-[16px] text-muted">{projectName}</span>
        </div>

        {/* 对齐旧基线 layout.css:220-224,286-325：状态图标与「…」按钮叠放于行尾同一 34px/42px 槽位，PC 悬停/展开/聚焦时原地互斥替换。 */}
        <SidebarThreadActionSlot
          titleText={titleText}
          status={status}
          badges={badges}
          disabled={rowMenuDisabled}
          hideMenuButton={readOnly}
          hideMenuOnTouch={showRowMenuAlways}
          menuOpen={isMenuOpen}
          onOpenMenu={openMenuAt}
        />
      </div>
    );
  };

  const priorityExpanded = isSectionExpanded("list:priority");
  const pinnedExpanded = isSectionExpanded("list:pinned");
  const visibleClearableIds = view.priorityThreads.filter(thread => view.clearablePriorityIds.includes(thread.id)).map(thread => thread.id);
  const hasVisibleClearable = visibleClearableIds.length > 0;
  const hasAnyRows = view.priorityThreads.length > 0 || view.pinnedThreads.length > 0 || view.dateGroups.length > 0;

  return (
    <div
      role="listbox"
      aria-label="最近会话列表"
      data-sidebar-view="recent"
      className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] pr-[max(0px,calc(12px-var(--sidebar-scrollbar-width,0px)))] [scrollbar-width:thin]"
    >
      {/* 1. 优先事项分组（list:priority）：空态仍保留标题与右侧工具入口；指针悬停保护延迟下沉 */}
      <section
        data-section-id="list:priority"
        onPointerEnter={event => onPriorityAreaHoverChange(true, event.pointerType)}
        onPointerMove={event => onPriorityAreaHoverChange(true, event.pointerType)}
        onPointerLeave={event => onPriorityAreaHoverChange(false, event.pointerType)}
      >
        <RecentSectionHeader
          sectionKey="list:priority"
          label="优先事项"
          expanded={priorityExpanded}
          onToggle={() => handleToggleSection("list:priority")}
          actions={
            <>
              {hasVisibleClearable ? (
                <Tooltip content={priorityClearing ? "正在清除已读和异常会话" : "清除已读和异常会话"} side="bottom">
                  <button
                    type="button"
                    data-priority-clear="true"
                    disabled={effectivePriorityClearDisabled}
                    aria-label={priorityClearing ? "正在清除已读和异常会话" : "清除已读和异常会话"}
                    onClick={() => onClearPriorityRead(visibleClearableIds)}
                    // 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & layout.css:273）：优先事项清除图标按钮悬停保持透明无灰底，仅提亮前景并按压降透。
                    className="priority-clear-button elves-focus-ring inline-flex h-[var(--control-inline-size,28px)] w-[var(--control-inline-size,28px)] cursor-pointer items-center justify-center rounded-[var(--radius-control,8px)] border-0 bg-transparent p-0 text-muted hover:text-fg active:enabled:opacity-65 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {/* 对齐 6072e9be6 layout.css:210：优先事项清除已读图标固定 16px。 */}
                    <EraserIcon size={16} />
                  </button>
                </Tooltip>
              ) : null}

              {/* 按 v0.1.3 基线还原（UIP-0082 / UIP-0083 / UIP-0084）：优先事项菜单最小宽 176px 且按内容自适应，菜单项图标采用次要文字色 var(--muted)。 */}
              <PopoverMenu
                open={priorityOptionsMenuOpen}
                onOpenChange={onPriorityOptionsMenuOpenChange}
                items={priorityMenuItems}
                searchMode="off"
                menuLabel="优先事项更多功能"
                menuMinWidth={176}
                popupAutoWidth
                iconTone="muted"
                side="bottom"
                className="min-w-[176px] sidebar-priority-options-popup"
                trigger={
                  <button
                    type="button"
                    data-priority-options="true"
                    aria-label="优先事项更多功能"
                    title="优先事项更多功能"
                    // 按 6072e9be6 恢复（LP-0741）：旧位置 assets/harness/features/sidebar/list.js:1957；键盘聚焦按 ArrowDown/ArrowUp 展开菜单。
                    onKeyDown={event => {
                      if (
                        !priorityOptionsMenuOpen &&
                        !event.altKey &&
                        !event.ctrlKey &&
                        !event.metaKey &&
                        (event.key === "ArrowDown" || event.key === "ArrowUp")
                      ) {
                        event.preventDefault();
                        onPriorityOptionsMenuOpenChange(true);
                      }
                    }}
                    // 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & layout.css:217）：优先事项选项图标按钮悬停保持透明无灰底，仅展开态 aria-expanded=true 显示底色。
                    className="priority-options-button elves-focus-ring inline-flex h-[var(--control-inline-size,28px)] w-[var(--control-inline-size,28px)] cursor-pointer items-center justify-center rounded-[var(--radius-control,8px)] border-0 bg-transparent p-0 text-muted hover:text-fg active:enabled:opacity-65 aria-[expanded=true]:bg-hover aria-[expanded=true]:text-fg"
                  >
                    {/* 对齐 6072e9be6 layout.css:216：优先事项更多功能双滑杆图标固定 16px。 */}
                    <SlidersHorizontalIcon size={16} />
                  </button>
                }
              />
            </>
          }
        />
        {priorityExpanded && view.priorityThreads.length > 0 ? (
          // 按 v0.1.3 基线还原（UIP-0070）：使用常规块级容器承载 .thread-row，保持上下 1px 外边距正常折叠为 1px 行间距。
          <div className="sidebar-section-body">{view.priorityThreads.map(thread => renderRecentThreadRow(thread, "priority", true))}</div>
        ) : null}
      </section>

      {/* 2. 可选置顶分组（list:pinned）：开启「显示置顶」时始终保留分组标题 */}
      {showPinned ? (
        <section data-section-id="list:pinned">
          <RecentSectionHeader sectionKey="list:pinned" label="置顶" expanded={pinnedExpanded} onToggle={() => handleToggleSection("list:pinned")} />
          {pinnedExpanded && view.pinnedThreads.length > 0 ? (
            <div className="sidebar-section-body">{view.pinnedThreads.map(thread => renderRecentThreadRow(thread, "pinned", false))}</div>
          ) : null}
        </section>
      ) : null}

      {/* 3. 日期分组（今天 / 昨天 / 前天 / 星期X / 历史） */}
      {view.dateGroups.map(group => {
        const sectionKey = `list:${group.key}`;
        const expanded = isSectionExpanded(sectionKey);
        return (
          <section key={sectionKey} data-section-id={sectionKey}>
            <RecentSectionHeader sectionKey={sectionKey} label={group.label} expanded={expanded} onToggle={() => handleToggleSection(sectionKey)} />
            {expanded ? <div className="sidebar-section-body">{group.items.map(thread => renderRecentThreadRow(thread, group.key, false))}</div> : null}
          </section>
        );
      })}

      {/* 4. 本地 +40 展开 / 服务端分页「加载更多会话」 */}
      {view.hasMoreLocalRecent ? (
        <div className="flex justify-center py-2">
          <Button
            variant="ghost"
            size="sm"
            compact
            data-sidebar-show-more-recent="true"
            onClick={onShowMoreLocalRecent}
            className="border-0 text-[length:var(--control-font-size-sm,12px)] text-muted hover:bg-hover hover:text-fg"
          >
            显示更多会话
          </Button>
        </div>
      ) : view.hasMoreServer && onLoadMoreServer ? (
        <div className="flex justify-center py-2">
          <Button
            variant="ghost"
            size="sm"
            compact
            loading={loadingMore}
            disabled={loadingMore}
            data-sidebar-load-more="true"
            onClick={onLoadMoreServer}
            className="border-0 text-[length:var(--control-font-size-sm,12px)] text-muted hover:bg-hover hover:text-fg"
          >
            加载更多会话
          </Button>
        </div>
      ) : null}

      {!hasAnyRows ? emptyState : null}
    </div>
  );
}
