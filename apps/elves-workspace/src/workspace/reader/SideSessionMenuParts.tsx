import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, Icon, type IconName, Spinner, cn } from "@elves/ui";
import { useMemo } from "react";
import type { SideSessionMenuSnapshot } from "./changesModels";
import type { ReaderBackgroundTaskItem, ReaderSessionDisplayState, ReaderSideSessionData, ReaderSubagentItem } from "./readerTypes";

/*
 * 关联会话菜单拆分部件（SideSessionMenuParts）：
 * - 承载 SideSessionMenuProps 类型定义、顶部快捷工具分组与侧边会话 9 状态图标渲染；
 * - 与 SideSessionMenu.tsx 共同遵守单文件 <= 850 行约束，不改变原有对外导出与 DOM 契约。
 */

export interface SideSessionMenuProps {
  /** 会话菜单归属的主会话 ID（手机整页查看侧边/子智能体期间固定为原父主会话，拦截子会话快照串入，UI-007） */
  readonly ownerThreadId?: string | null;
  readonly snapshot?: SideSessionMenuSnapshot | null;
  readonly previousSnapshot?: SideSessionMenuSnapshot | null;
  readonly coveredBackgroundTasks?: ReadonlyArray<ReaderBackgroundTaskItem> | null;
  /** 按 6072e9be6 恢复（LP-0021）：后台任务所属作用域标识，断线或切会话时用于退役旧快照防重连复活 */
  readonly backgroundScope?: string;
  /** 按 6072e9be6 恢复（LP-0331）：后台任务列表拉取错误文案，用于触发器 aria-label/title 降级提示 */
  readonly backgroundListError?: string | null;
  /** 可选时钟读取函数（默认 Date.now），便于测试与计时基准稳定续计 */
  readonly clock?: () => number;
  readonly connected?: boolean;
  /** 按 6072e9be6 恢复（LP-0769）：当前授权是否可读，不可读且存在选中会话时底部提示「当前授权不可用」。 */
  readonly canRead?: boolean;
  readonly readOnly?: boolean;
  /** 是否存在已选中的会话（新建会话未选中时为 false） */
  readonly hasSelectedThread?: boolean;
  /** 是否处于手机/Android 侧边会话整页（禁用「N 完成」入口，防止层级遮挡与身份错配，LP-0769） */
  readonly sideThreadView?: boolean;
  /** 是否被移动端关联整页覆盖（保留主会话身份且冻结位置跟踪） */
  readonly covered?: boolean;
  /** 所属会话工作区是否处于可见路由；切离会话页时立即关闭弹层防止锚点隐藏残留于左上角（UIP-0274） */
  readonly workspaceVisible?: boolean;
  /** 是否存在真实可见的全屏工具覆盖层（不含挂起垫底列表）；存在时外部点击不误关下层菜单 */
  readonly hasVisibleFullscreenTool?: boolean;
  /** 跨后端冷加载期间保活挂起态，禁止将旧子智能体列表清空覆写 */
  readonly keepPendingSubagents?: boolean;
  /** 同会话返回等待详情确认侧边能力期间保活已有侧边列表，防止短暂回落禁用导致列表卸载闪跳 */
  readonly keepPendingSideThreads?: boolean;
  /** 授权纪元：变化时立即清理跨会话阅读位置缓存 */
  readonly authEpoch?: number;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly isMobileLayout?: boolean;
  readonly subagentsEnabled?: boolean;
  readonly sideThreadsEnabled?: boolean;
  readonly createSidePending?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly onOpenFiles?: () => void;
  readonly onOpenChanges?: () => void;
  readonly onOpenBrowser?: () => void;
  readonly onOpenTaskRecords?: () => void;
  readonly onOpenTask?: (task: ReaderBackgroundTaskItem) => void;
  /** 按 6072e9be6 恢复（LP-0771）：点击后台任务行前同步最新运行任务列表用于二次核对。 */
  readonly onSyncBackgroundTasks?: () => ReadonlyArray<ReaderBackgroundTaskItem> | undefined;
  readonly onOpenSubagent?: (agent: ReaderSubagentItem) => void;
  readonly onOpenSubagentsList?: () => void;
  readonly onOpenSideThread?: (side: ReaderSideSessionData) => void;
  readonly onCreateSideThread?: () => void;
  readonly onRenameSideThread?: (side: ReaderSideSessionData) => void;
  readonly onPersistSideThread?: (side: ReaderSideSessionData) => void;
  readonly onCloseSideThread?: (side: ReaderSideSessionData) => void;
  readonly onBackgroundTasksSync?: (runningTasks: ReadonlyArray<ReaderBackgroundTaskItem>) => void;
  /** 按 6072e9be6 恢复（LP-0768）：无缓存时关联会话刷新失败在菜单内展示的降级提示文案。 */
  readonly loadErrorMessage?: string | null;
  readonly triggerClassName?: string;
}

export interface SideSessionMenuQuickToolsProps {
  readonly itemClassName: string;
  readonly onOpenChanges?: () => void;
  readonly onOpenFiles?: () => void;
  readonly showMobileBrowserItem: boolean;
  readonly onOpenBrowser?: () => void;
  readonly showMobileTaskRecordsItem: boolean;
  readonly onOpenTaskRecords?: () => void;
  readonly onNavigate: (action?: () => void) => void;
}

/** 顶部快捷工具区（变更 / 文件 / 手机浏览器 / 手机后台任务），保持纯文字左对齐与 role="menuitem" */
export function SideSessionMenuQuickTools({
  itemClassName,
  onOpenChanges,
  onOpenFiles,
  showMobileBrowserItem,
  onOpenBrowser,
  showMobileTaskRecordsItem,
  onOpenTaskRecords,
  onNavigate,
}: SideSessionMenuQuickToolsProps) {
  return (
    <div className="flex flex-col">
      {onOpenChanges ? (
        <button type="button" role="menuitem" data-menu-key="changes" onClick={() => onNavigate(onOpenChanges)} className={itemClassName}>
          <span className="min-w-0 flex-1 truncate">变更</span>
        </button>
      ) : null}
      {onOpenFiles ? (
        <button type="button" role="menuitem" data-menu-key="files" onClick={() => onNavigate(onOpenFiles)} className={itemClassName}>
          <span className="min-w-0 flex-1 truncate">文件</span>
        </button>
      ) : null}
      {showMobileBrowserItem ? (
        <button type="button" role="menuitem" data-menu-key="browser" onClick={() => onNavigate(onOpenBrowser)} className={itemClassName}>
          <span className="min-w-0 flex-1 truncate">浏览器</span>
        </button>
      ) : null}
      {/* 用户要求窄屏会话菜单的原“任务记录”统一改名为“后台任务”，紧随“浏览器”并保留原有会话与能力条件（menuKey 保留兼容）。 */}
      {showMobileTaskRecordsItem ? (
        <button type="button" role="menuitem" data-menu-key="records" onClick={() => onNavigate(onOpenTaskRecords)} className={itemClassName}>
          <span className="min-w-0 flex-1 truncate">后台任务</span>
        </button>
      ) : null}
    </div>
  );
}

export interface SideSessionStatusBadgeInfo {
  readonly state: ReaderSessionDisplayState;
  readonly label: string;
  readonly icon: string | null;
  readonly tone: "info" | "success" | "warning" | "danger" | "neutral" | "accent";
}

const VALID_SIDE_STATUS_ICONS = new Set<string>(["sessionLock", "textCheck", "chatMore", "terminal", "clock", "alertTriangle"]);

/**
 * 用户确认侧边列表与主列表共用状态优先级；审批、回复及后台任务各用独立图形和主题配色。（LP-0022 按 6072e9be6 恢复）
 * 旧位置：assets/harness/session-menu.js:931-945 & assets/harness/styles/features.css:917-928
 */
export function SideSessionStatusMark({ badge }: { readonly badge: SideSessionStatusBadgeInfo }) {
  if (badge.state === "idle") return null;
  if (badge.state === "unread") {
    return (
      <span
        role="img"
        aria-label={badge.label}
        title={badge.label}
        className="session-related-menu-state unread session-related-menu-unread h-[6px] w-[6px] shrink-0 rounded-full bg-[#3076df]"
      />
    );
  }
  if (badge.state === "active") {
    return (
      <span
        role="img"
        aria-label={badge.label}
        title={badge.label}
        className="session-related-menu-state active session-related-menu-running inline-flex h-[12px] w-[12px] shrink-0 items-center justify-center text-[color:var(--session-status-active)]"
      >
        <Spinner size={12} aria-hidden="true" className="shrink-0" />
      </span>
    );
  }
  const normalizedIcon = badge.icon === "warning" ? "alertTriangle" : badge.icon;
  const iconName =
    badge.state === "error" ? "alertTriangle" : normalizedIcon && VALID_SIDE_STATUS_ICONS.has(normalizedIcon) ? (normalizedIcon as IconName) : null;
  if (iconName) {
    const isError = badge.state === "error";
    const iconSize = isError ? 14 : 12;
    const sizeClass = isError ? "h-[14px] w-[14px]" : "h-[12px] w-[12px]";
    const colorClass = isError
      ? "text-danger"
      : badge.state === "occupied"
        ? "text-[color:var(--session-status-occupied)]"
        : badge.state === "approval"
          ? "text-warning"
          : badge.state === "background"
            ? "text-[color:var(--session-status-background)]"
            : badge.state === "scheduled"
              ? "text-[color:var(--session-status-scheduled)]"
              : "text-[color:var(--session-status-reply)]";
    return (
      <span
        role="img"
        aria-label={badge.label}
        title={badge.label}
        data-status-icon={iconName}
        className={cn("session-related-menu-state inline-flex shrink-0 items-center justify-center", sizeClass, badge.state, colorClass)}
      >
        <Icon name={iconName} size={iconSize} className="shrink-0" />
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={badge.label}
      title={badge.label}
      className={cn(
        "session-related-menu-state h-[6px] w-[6px] shrink-0 rounded-full",
        badge.state,
        badge.state === "error"
          ? "bg-danger"
          : badge.state === "occupied"
            ? "bg-[var(--session-status-occupied)]"
            : badge.state === "approval"
              ? "bg-warning"
              : badge.state === "background"
                ? "bg-[var(--session-status-background)]"
                : badge.state === "scheduled"
                  ? "bg-[var(--session-status-scheduled)]"
                  : "bg-[var(--session-status-reply)]",
      )}
    />
  );
}

export interface SideSessionMenuSideContextProps {
  readonly item: ReaderSideSessionData;
  readonly point: ContextMenuPoint | null;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly onRenameSideThread?: (side: ReaderSideSessionData) => void;
  readonly onPersistSideThread?: (side: ReaderSideSessionData) => void;
  readonly onCloseSideThread?: (side: ReaderSideSessionData) => void;
  readonly onClose: () => void;
}

/** 侧边会话右键/长按/键盘操作菜单（重命名 / 按能力位展示转为持久侧边 / 关闭会话） */
export function SideSessionMenuSideContext({
  item,
  point,
  isDesktopClient,
  isAndroidContainer,
  onRenameSideThread,
  onPersistSideThread,
  onCloseSideThread,
  onClose,
}: SideSessionMenuSideContextProps) {
  const items = useMemo<ReadonlyArray<ContextMenuItem>>(() => {
    const list: ContextMenuItem[] = [];
    if (onRenameSideThread) {
      list.push({
        id: "rename-side",
        label: "重命名",
        icon: <Icon name="edit" size={14} />,
        onSelect: () => onRenameSideThread(item),
      });
    }
    if (onPersistSideThread && item.canPersist === true && item.ephemeral !== false && !item.closed) {
      list.push({
        id: "persist-side",
        label: "转为持久侧边",
        icon: <Icon name="pin" size={14} />,
        onSelect: () => onPersistSideThread(item),
      });
    }
    if (onCloseSideThread) {
      list.push({
        id: "close-side",
        label: "关闭会话",
        icon: <Icon name="close" size={14} />,
        danger: true,
        separatorBefore: list.length > 0,
        onSelect: () => onCloseSideThread(item),
      });
    }
    return list;
  }, [item, onCloseSideThread, onPersistSideThread, onRenameSideThread]);

  if (items.length === 0) return null;
  return (
    <ContextMenu
      items={items}
      open
      anchorPoint={point}
      onOpenChange={nextOpen => {
        if (!nextOpen) onClose();
      }}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      ariaLabel="侧边会话操作"
    />
  );
}
