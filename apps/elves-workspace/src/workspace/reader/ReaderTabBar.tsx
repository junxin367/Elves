import { Button, ContextMenu, type ContextMenuItem, type ContextMenuPoint, FileIcon, Icon, type IconName, Spinner, cn } from "@elves/ui";
import { type KeyboardEvent, type MouseEvent, type ReactNode, type WheelEvent, useEffect, useMemo, useRef, useState } from "react";
import { resolveSideThreadStatusBadge } from "./changesModels";
import type { ReaderSessionDisplayState, ReaderTab, ReaderTabKind } from "./readerStore";

export interface ReaderTabBarProps {
  scopeKey: string;
  tabs: ReadonlyArray<ReaderTab>;
  activeTabId: string | null;
  tabBarScrollLeft: number;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseTabsToLeft?: (tabId: string) => void;
  onCloseTabsToRight: (tabId: string) => void;
  onCloseAllTabs: () => void;
  onHidePanel: () => void;
  onScrollLeftChange: (scrollLeft: number) => void;
  onOpenListTab?: (kind: "files" | "changes") => void;
  /** 可选打开新标签启动器（+ 按钮） */
  onOpenLauncher?: () => void;
  /** 可选右侧工具栏附加槽位（如 SideSessionMenu 关联会话入口） */
  headerExtra?: ReactNode;
}

const WHEEL_LINE_PX = 16;

export function getReaderTabIconName(kind: ReaderTabKind): IconName {
  switch (kind) {
    case "files":
      return "folder";
    case "changes":
      return "gitBranch";
    case "diff":
      return "edit";
    case "html-preview":
      return "globe";
    case "side":
    case "side-creation":
      return "sidebar";
    case "subagent":
    case "subagents":
      return "sparkles";
    case "records":
      return "clock";
    case "task":
      return "terminal";
    case "launcher":
      return "plus";
    case "file":
    default:
      return "file";
  }
}

function getSideStatusIconName(state: ReaderSessionDisplayState): IconName {
  switch (state) {
    case "occupied":
      return "shield";
    case "approval":
      return "check";
    case "reply":
    case "waiting":
      return "quote";
    case "error":
      return "alertTriangle";
    case "background":
      return "terminal";
    case "scheduled":
      return "clock";
    case "active":
      return "sparkles";
    default:
      return "sidebar";
  }
}

function getTabTooltip(tab: ReaderTab): string {
  const sourceSuffix = tab.sourceThreadId ? ` [来源会话 ${tab.sourceThreadId}]` : tab.sourceProjectId ? ` [来源项目 ${tab.sourceProjectId}]` : "";
  switch (tab.kind) {
    case "files":
      return `项目文件${sourceSuffix}`;
    case "changes":
      return `Git 变更${sourceSuffix}`;
    case "diff": {
      const repoPrefix = tab.repository ? `[${tab.repository}] ` : "";
      const sectionText = tab.section ? ` (${tab.section})` : "";
      return `${repoPrefix}${tab.path || tab.title}${sectionText}${sourceSuffix}`;
    }
    case "html-preview":
      return `HTML 安全沙盒预览：${tab.path || tab.title}${sourceSuffix}`;
    case "side": {
      const badge = tab.sideSessionData ? resolveSideThreadStatusBadge(tab.sideSessionData) : null;
      return badge && badge.state !== "idle" ? `${tab.title}，${badge.label}` : tab.title;
    }
    case "side-creation":
      return "正在创建侧边会话";
    case "subagent":
      return `子智能体（只读）：${tab.title}`;
    case "subagents":
      return "子智能体列表";
    case "records":
      return "后台任务";
    case "task":
      // 用户要求 PC 只在外层标签显示“任务详情”，原生长名称保留在详情和标签提示，不挤压关闭按钮；
      // 原“任务记录”统一改名为“后台任务”，并新增“子智能体”列表标签页。
      return tab.taskDetailData?.name || tab.taskDetailData?.command || tab.title || "任务详情";
    case "launcher":
      return "新标签页";
    case "file":
    default:
      return `${tab.path || tab.title}${sourceSuffix}`;
  }
}

interface TabContextMenuState {
  open: boolean;
  tabId: string | null;
  point: ContextMenuPoint | null;
}

/**
 * 右侧多标签工作区头栏：
 * - 单标签宽度自适应 100px–220px，鼠标滚轮映射横向滚动（保留 Ctrl 缩放），按会话恢复横向滚动位置；
 * - 支持全 10 类标签图标与侧边会话活跃/未读点、中键关闭、键盘方向键 / Home / End / Delete 导航与 @elves/ui ContextMenu 右键批量关闭。
 */
export function ReaderTabBar({
  scopeKey,
  tabs,
  activeTabId,
  tabBarScrollLeft,
  isDesktopClient = false,
  isAndroidContainer = false,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToLeft,
  onCloseTabsToRight,
  onCloseAllTabs,
  onHidePanel,
  onScrollLeftChange,
  onOpenListTab,
  onOpenLauncher,
  headerExtra,
}: ReaderTabBarProps) {
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const contextTriggerIdxRef = useRef<number>(-1);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState>({
    open: false,
    tabId: null,
    point: null,
  });

  // 切回会话时原地恢复该会话标签栏的横向滚动位置
  useEffect(() => {
    const el = tablistRef.current;
    if (!el) return;
    if (Math.abs(el.scrollLeft - tabBarScrollLeft) > 1) {
      el.scrollLeft = tabBarScrollLeft;
    }
  }, [scopeKey, tabBarScrollLeft]);

  // 切换会话时自动收起可能打开的标签右键菜单
  useEffect(() => {
    setContextMenu(prev => (prev.open ? { open: false, tabId: null, point: null } : prev));
  }, [scopeKey]);

  const contextMenuItems = useMemo<ReadonlyArray<ContextMenuItem>>(() => {
    if (!contextMenu.tabId) return [];
    const targetIdx = tabs.findIndex(tab => tab.id === contextMenu.tabId);
    if (targetIdx < 0) return [];
    const targetId = contextMenu.tabId;
    const hasOthers = tabs.length > 1;
    const hasLeft = targetIdx > 0;
    const hasRight = targetIdx < tabs.length - 1;

    return [
      {
        id: "close-current",
        label: "关闭当前",
        icon: <Icon name="close" size={14} />,
        onSelect: () => onCloseTab(targetId),
      },
      {
        id: "close-others",
        label: "关闭其他",
        disabled: !hasOthers,
        onSelect: () => onCloseOtherTabs(targetId),
      },
      {
        id: "close-left",
        label: "关闭左侧标签页",
        disabled: !hasLeft || !onCloseTabsToLeft,
        onSelect: () => onCloseTabsToLeft?.(targetId),
      },
      {
        id: "close-right",
        label: "关闭右侧",
        disabled: !hasRight,
        onSelect: () => onCloseTabsToRight(targetId),
      },
      {
        id: "close-all",
        label: "关闭全部",
        separatorBefore: true,
        danger: true,
        onSelect: () => onCloseAllTabs(),
      },
    ];
  }, [contextMenu.tabId, tabs, onCloseTab, onCloseOtherTabs, onCloseTabsToLeft, onCloseTabsToRight, onCloseAllTabs]);

  const handleTablistWheel = (event: WheelEvent<HTMLDivElement>) => {
    // 用户要求标签栏滚轮横向浏览：保留触控板主滚动方向，普通竖向滚轮映射到横向。
    // deltaMode 为行时按 16px/行转换，为页时按标签栏可见宽度转换；缩放手势仍交给浏览器。
    if (event.ctrlKey || event.metaKey) return;
    const el = tablistRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;

    const scale = event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? el.clientWidth : 1;
    const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * scale;
    if (delta === 0) return;

    // 含触边场景均阻止冒泡至主聊天区域，避免滚动标签栏时误滚对话正文
    event.preventDefault();
    event.stopPropagation();
    const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
    const nextScrollLeft = Math.max(0, Math.min(maxScroll, el.scrollLeft + delta));
    el.scrollLeft = nextScrollLeft;
    onScrollLeftChange(nextScrollLeft);
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, tabId: string) => {
    if (tabs.length === 0) return;
    let nextIdx = -1;
    if (event.key === "ArrowRight") {
      nextIdx = (index + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIdx = (index - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = tabs.length - 1;
    } else if (event.key === "Delete") {
      event.preventDefault();
      event.stopPropagation();
      onCloseTab(tabId);
      return;
    } else {
      return;
    }

    const nextTab = tabs[nextIdx];
    if (!nextTab) return;
    event.preventDefault();
    event.stopPropagation();
    onSelectTab(nextTab.id);
    tabButtonRefs.current[nextIdx]?.focus();
  };

  // 用户要求标签页支持右键菜单（关闭其他、关闭左侧、关闭右侧、关闭全部标签页）；
  // 触发器挂在 tab 容器而非 role="tab" 按钮以免覆盖 aria-controls，关闭菜单时焦点仍回到标签按钮。
  const handleTabContextMenu = (event: MouseEvent<HTMLDivElement>, tabId: string, index: number) => {
    event.preventDefault();
    event.stopPropagation();
    contextTriggerIdxRef.current = index;
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    const rect = event.currentTarget.getBoundingClientRect();
    setContextMenu({
      open: true,
      tabId,
      point: isKeyboard ? { x: Math.round(rect.left + 12), y: Math.round(rect.bottom + 4) } : { x: event.clientX, y: event.clientY },
    });
  };

  return (
    <div className="flex h-10 shrink-0 items-stretch border-b border-line bg-side select-none">
      <div
        ref={tablistRef}
        role="tablist"
        aria-label="工作区阅读标签栏"
        onWheel={handleTablistWheel}
        onScroll={event => onScrollLeftChange(event.currentTarget.scrollLeft)}
        className="flex min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeTabId;
          const iconName = getReaderTabIconName(tab.kind);
          const tooltip = getTabTooltip(tab);
          const sideBadge = tab.kind === "side" && tab.sideSessionData ? resolveSideThreadStatusBadge(tab.sideSessionData) : null;
          const sideState: ReaderSessionDisplayState = sideBadge?.state ?? "idle";
          const displayTitle = tab.kind === "task" ? "任务详情" : tab.title;

          return (
            <div
              key={tab.id}
              data-reader-tab-id={tab.id}
              data-reader-tab-kind={tab.kind}
              data-active={isActive ? "true" : "false"}
              data-state={tab.kind === "side" ? sideState : undefined}
              onContextMenu={event => handleTabContextMenu(event, tab.id, index)}
              onMouseDown={event => {
                // 用户要求 PC 中键点击关闭标签；按下时阻止浏览器自动滚屏，松开后复用正常关闭，不关闭服务端会话。
                if (event.button === 1) {
                  event.preventDefault();
                }
              }}
              onAuxClick={event => {
                if (event.button === 1) {
                  event.preventDefault();
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }
              }}
              className={cn(
                // 标签宽度受 100px–220px 约束，不设 hover 底色以贴合产品规范，关闭按钮保留占位防标题跳动
                "workspace-reader-tab group relative flex min-w-[100px] max-w-[220px] shrink-0 items-center border-r border-line",
                isActive ? "bg-bg text-fg" : "bg-transparent text-muted",
              )}
            >
              {isActive ? <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-accent-solid" /> : null}
              <button
                ref={node => {
                  tabButtonRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-label={tooltip}
                tabIndex={isActive ? 0 : -1}
                title={tooltip}
                onClick={() => onSelectTab(tab.id)}
                onKeyDown={event => handleTabKeyDown(event, index, tab.id)}
                className={cn(
                  "elves-focus-ring flex h-full min-w-0 flex-1 items-center gap-1.5 border-0 bg-transparent pl-2.5 pr-1 text-left",
                  "text-[12px] font-medium leading-none text-inherit cursor-pointer outline-none",
                )}
              >
                {/* 用户要求普通文件标签与文件树同形同色；文件导航、变更、任务与会话状态仍使用各自图标。 */}
                {tab.kind === "file" ? (
                  <FileIcon path={tab.path || tab.title} tab />
                ) : tab.kind === "side" ? (
                  <span
                    aria-hidden="true"
                    data-state={sideState}
                    className={cn(
                      "workspace-reader-tab-icon inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center",
                      sideState === "active" && "spinner text-accent-solid",
                      sideState === "unread" && "unread",
                      sideState === "error" && "text-danger-text",
                      (sideState === "occupied" || sideState === "approval" || sideState === "waiting") && "text-warning-text",
                      (sideState === "reply" || sideState === "background" || sideState === "scheduled") && "text-info",
                      sideState === "idle" && (isActive ? "text-fg" : "text-muted"),
                    )}
                  >
                    {sideState === "active" ? (
                      <Spinner size={12} />
                    ) : sideState === "unread" ? (
                      <span className="block h-[6px] w-[6px] rounded-full bg-[#3076df]" />
                    ) : (
                      <Icon name={getSideStatusIconName(sideState)} size={14} />
                    )}
                  </span>
                ) : (
                  <Icon name={iconName} size={14} className={cn(isActive ? "text-fg" : "text-muted")} />
                )}
                <span className="min-w-0 flex-1 truncate">{displayTitle}</span>
              </button>
              <button
                type="button"
                aria-label={`关闭标签：${displayTitle}`}
                title={`关闭标签：${tooltip}`}
                onClick={event => {
                  event.preventDefault();
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }}
                className={cn(
                  "elves-focus-ring mr-1 inline-grid h-6 w-6 shrink-0 place-items-center rounded-[5px] border-0 bg-transparent text-muted",
                  "cursor-pointer transition-opacity duration-150 hover:bg-hover hover:text-fg",
                  isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100",
                )}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          );
        })}
      </div>

      <div className="flex shrink-0 items-center gap-1 border-l border-line px-1.5">
        {/* 用户要求加号只新开工具选择页；与最右侧的显隐开关分开，不直接创建会话或终端。 */}
        {onOpenLauncher ? (
          <Button variant="ghost" size="sm" iconOnly aria-label="打开新标签页" title="新标签页" onClick={onOpenLauncher} className="h-7 w-7 min-h-7 min-w-7">
            <Icon name="plus" size={14} />
          </Button>
        ) : null}
        {onOpenListTab ? (
          <>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="打开文件列表"
              title="文件列表"
              onClick={() => onOpenListTab("files")}
              className="h-7 w-7 min-h-7 min-w-7"
            >
              <Icon name="folder" size={14} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="打开变更列表"
              title="变更列表"
              onClick={() => onOpenListTab("changes")}
              className="h-7 w-7 min-h-7 min-w-7"
            >
              <Icon name="gitBranch" size={14} />
            </Button>
          </>
        ) : null}
        {headerExtra}
        {/* 用户要求开关固定在窗口右上角：展开时移到标签栏最右侧，收起时回到会话菜单右侧，避免被主栏与侧栏夹在中间。
            两处右内边距均为 24px，按钮均为 32px；需与样式表的标签栏和会话页头同步保持坐标。
            若当前仍在 220ms 入场推栏中，保持开关托管避免提前搬移踢焦。 */}
        <Button variant="ghost" size="sm" iconOnly aria-label="隐藏标签页" title="隐藏标签页" onClick={onHidePanel} className="h-7 w-7 min-h-7 min-w-7">
          <Icon name="panelRight" size={15} />
        </Button>
      </div>

      <ContextMenu
        items={contextMenuItems}
        open={contextMenu.open}
        anchorPoint={contextMenu.point}
        onOpenChange={open => {
          if (!open) {
            setContextMenu({ open: false, tabId: null, point: null });
            const idx = contextTriggerIdxRef.current;
            if (idx >= 0) {
              tabButtonRefs.current[idx]?.focus({ preventScroll: true });
            }
          }
        }}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        ariaLabel="标签页操作菜单"
      />
    </div>
  );
}
