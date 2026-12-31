import { ContextMenu, type ContextMenuItem, type ContextMenuPoint, FileIcon, Icon, type IconName, Spinner, cn, pulseEnteringAttribute } from "@elves/ui";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  type WheelEvent,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { syncQuoteOverflowInRoot } from "../conversation/quoteOverflowObserver";
import { resolveReaderTabKeyAction, resolveSideThreadStatusBadge } from "./changesModels";
import type { ReaderSessionDisplayState, ReaderSideSessionData, ReaderTab, ReaderTabKind } from "./readerStore";

/** 新增标签入场兜底超时（6072e9be6 reader-tabs.js:291：160ms 入场动画 + 40ms）。 */
const READER_TAB_ENTER_FALLBACK_MS = 200;

export interface ReaderTabBarProps {
  scopeKey: string;
  tabs: ReadonlyArray<ReaderTab>;
  activeTabId: string | null;
  tabBarScrollLeft: number;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  /** 推栏入场过渡中显隐开关仍由主会话页头托管时传 true，预留右侧 59px 占位避免按钮跳动（T-08） */
  toggleDetached?: boolean;
  /** 右侧标签面板是否已展开：仅在面板已展开期间新增的标签才播 160ms 微入场，随面板一起打开的首个标签不重复播放（对齐 6072e9be6 reader-tabs.js:290） */
  panelOpen?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseTabsToLeft?: (tabId: string) => void;
  onCloseTabsToRight: (tabId: string) => void;
  onCloseAllTabs: () => void;
  onHidePanel: () => void;
  onScrollLeftChange: (scrollLeft: number) => void;
  /** 可选将支持 canPersist 的临时侧边会话原地升级为持久侧边 */
  onPersistSideThread?: (side: ReaderSideSessionData) => void;
  /** @deprecated T-01：右侧标签栏不再额外渲染文件/变更快捷钮，保留可选类型兼容 */
  onOpenListTab?: (kind: "files" | "changes") => void;
  /** 可选打开新标签启动器（+ 按钮，紧跟 tablist 之后） */
  onOpenLauncher?: () => void;
  /** @deprecated T-01：关联会话菜单仅归属主会话页头，保留可选类型兼容 */
  headerExtra?: ReactNode;
}

const WHEEL_LINE_PX = 16;

// 按 6072e9be6 恢复（LP-0283）：旧位置 scripts/workspace-tabs.test.mjs:3720-3735，
// 切会话或隐藏面板后，迟到的旧标签右键菜单动作绝不能关闭标签。
export function shouldAcceptTabMenuAction(capturedScopeKey: string, currentScopeKey: string, panelOpen: boolean): boolean {
  return Boolean(capturedScopeKey) && capturedScopeKey === currentScopeKey && panelOpen;
}

export function getReaderTabIconName(kind: ReaderTabKind): IconName {
  switch (kind) {
    case "files":
      return "file";
    case "changes":
    case "diff":
      return "fileChange";
    case "html-preview":
      return "file";
    case "side":
    case "side-creation":
      return "chat";
    case "subagent":
    case "subagents":
      return "subagents";
    case "records":
    case "task":
      return "clock";
    case "launcher":
      return "plus";
    case "file":
    default:
      return "file";
  }
}

// 用户确认方案 B（星轨彗星）：新状态图形（含执行中 Spinner）在 14px 标签槽内居中显示为 12px SVG；error 与 idle 保留 14px，unread 保留 6px 蓝点（对齐 6072e9be6:layout.css:435-437）。
const COMPACT_SIDE_STATUS_ICON_STATES = new Set<ReaderSessionDisplayState>(["occupied", "waiting", "approval", "reply", "background", "scheduled"]);

function getSideStatusIconName(state: ReaderSessionDisplayState): IconName {
  switch (state) {
    case "occupied":
      return "sessionLock";
    case "approval":
      return "textCheck";
    case "reply":
    case "waiting":
      return "chatMore";
    case "error":
      return "alertTriangle";
    case "background":
      return "terminal";
    case "scheduled":
      return "clock";
    case "active":
      return "sessionActive";
    default:
      return "chat";
  }
}

function getTabTooltip(tab: ReaderTab): string {
  const sourceSuffix = tab.sourceThreadId ? ` [来源会话 ${tab.sourceThreadId}]` : tab.sourceProjectId ? ` [来源项目 ${tab.sourceProjectId}]` : "";
  switch (tab.kind) {
    case "files":
      return `打开文件${sourceSuffix}`;
    case "changes":
      return `变更${sourceSuffix}`;
    case "diff": {
      const repoPrefix = tab.repository ? `[${tab.repository}] ` : "";
      const sectionText = tab.section ? ` (${tab.section})` : "";
      return `${repoPrefix}${tab.path || tab.title}${sectionText}${sourceSuffix}`;
    }
    case "html-preview":
      return `${tab.path || tab.title}${sourceSuffix}`;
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

function renderTabLeadingIcon(tab: ReaderTab, sideState: ReaderSessionDisplayState): ReactNode {
  // 用户要求普通文件与 HTML 预览标签与文件树同形同色；其余标签严格对应 6072e9be6 语义图标。
  if (tab.kind === "file" || tab.kind === "html-preview") {
    return <FileIcon path={tab.path || tab.title} tab />;
  }
  if (tab.kind === "side-creation") {
    return (
      <span
        aria-hidden="true"
        data-state="active"
        className="workspace-reader-tab-icon spinner inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-accent-solid"
      >
        <Spinner size={12} data-icon="sessionActive" />
      </span>
    );
  }
  if (tab.kind === "side") {
    return (
      <span
        aria-hidden="true"
        data-state={sideState}
        className={cn(
          "workspace-reader-tab-icon inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center",
          // 对齐 6072e9be6 assets/harness/styles/layout.css:438-444：侧边标签状态图标颜色与主列表保持一致。
          sideState === "active" && "spinner text-status-active",
          sideState === "unread" && "unread",
          sideState === "error" && "text-danger",
          sideState === "occupied" && "text-status-occupied",
          sideState === "approval" && "text-warning",
          (sideState === "reply" || sideState === "waiting") && "text-status-reply",
          sideState === "background" && "text-status-background",
          sideState === "scheduled" && "text-status-scheduled",
          // 按 v0.1.3 基线还原（UIP-0066，style.css:3062,3068）：标签内非状态前置图标统一使用 var(--muted)，不随激活态加深。
          sideState === "idle" && "text-muted",
        )}
      >
        {sideState === "active" ? (
          <Spinner size={12} data-icon="sessionActive" />
        ) : sideState === "unread" ? (
          <span className="block h-[6px] w-[6px] rounded-full bg-[#3076df]" />
        ) : (
          <Icon name={getSideStatusIconName(sideState)} size={COMPACT_SIDE_STATUS_ICON_STATES.has(sideState) ? 12 : 14} />
        )}
      </span>
    );
  }
  if (tab.kind === "subagent") {
    const isRunning = tab.subagentData?.status === "active";
    if (isRunning) {
      return (
        <span aria-hidden="true" className="workspace-reader-tab-icon spinner inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-accent-solid">
          <Spinner size={12} data-icon="sessionActive" />
        </span>
      );
    }
    const colorToken = tab.subagentData?.colorToken;
    return (
      <span
        aria-hidden="true"
        style={colorToken ? { color: colorToken } : undefined}
        className="workspace-reader-tab-icon inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center"
      >
        <Icon name="subagents" size={14} className={cn(!colorToken && "text-muted")} />
      </span>
    );
  }
  if (tab.kind === "task" && tab.taskDetailData?.status === "running") {
    return (
      <span aria-hidden="true" className="workspace-reader-tab-icon spinner inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-accent-solid">
        <Spinner size={12} data-icon="sessionActive" />
      </span>
    );
  }
  // 按 v0.1.3 基线还原（UIP-0040 / UIP-0066，session-tools.js:791-796 & style.css:3068-3069）：
  // 新标签页前置 14×14px 图标采用 viewBox="0 0 20 20"（M5 10h10M10 5v10、stroke-width 1.3）与 var(--muted) 描边色，不随激活态变深。
  if (tab.kind === "launcher") {
    return (
      <span aria-hidden="true" className="workspace-reader-tab-icon inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">
        <svg
          viewBox="0 0 20 20"
          width={14}
          height={14}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.3}
          strokeLinecap="round"
          strokeLinejoin="round"
          className="block h-full w-full"
        >
          <path d="M5 10h10M10 5v10" />
        </svg>
      </span>
    );
  }
  // 按 v0.1.3 基线还原（UIP-0066，style.css:3068-3069）：常规标签前置图标统一使用 var(--muted)（text-muted）。
  return (
    <span aria-hidden="true" className="workspace-reader-tab-icon inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-muted">
      <Icon name={getReaderTabIconName(tab.kind)} size={14} className="shrink-0" />
    </span>
  );
}

interface TabContextMenuState {
  open: boolean;
  tabId: string | null;
  point: ContextMenuPoint | null;
}

function ReaderTabItem({
  tab,
  index,
  isActive,
  onRegisterItem,
  onRegisterButton,
  onSelect,
  onClose,
  onKeyDown,
  onContextMenu,
}: {
  readonly tab: ReaderTab;
  readonly index: number;
  readonly isActive: boolean;
  readonly onRegisterItem: (tabId: string, node: HTMLDivElement | null) => void;
  readonly onRegisterButton: (index: number, node: HTMLButtonElement | null) => void;
  readonly onSelect: (tabId: string) => void;
  readonly onClose: (tabId: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number, tabId: string) => void;
  readonly onContextMenu: (event: MouseEvent<HTMLDivElement>, tabId: string, index: number) => void;
}) {
  const tooltip = getTabTooltip(tab);
  const sideBadge = tab.kind === "side" && tab.sideSessionData ? resolveSideThreadStatusBadge(tab.sideSessionData) : null;
  const sideState: ReaderSessionDisplayState = sideBadge?.state ?? "idle";
  const displayTitle = tab.kind === "task" ? "任务详情" : tab.title;

  return (
    <div
      ref={node => onRegisterItem(tab.id, node)}
      data-reader-tab-id={tab.id}
      data-reader-tab-kind={tab.kind}
      data-active={isActive ? "true" : "false"}
      data-state={tab.kind === "side" ? sideState : undefined}
      onContextMenu={event => onContextMenu(event, tab.id, index)}
      onMouseDown={event => {
        // 用户要求 PC 中键点击关闭标签；按下时阻止浏览器自动滚屏，松开后复用正常关闭，不关闭服务端会话。
        if (event.button === 1) event.preventDefault();
      }}
      onAuxClick={event => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          onClose(tab.id);
        }
      }}
      className={cn(
        // 用户要求（2026-12-22）：右侧标签改为四角闭合的悬浮圆角标签（34px 高、10px 圆角、四边 1px 描边），
        // 在 52px 顶栏（内高 51px）内垂直居中（上下各留 8.5px 间隙，不再贴底压线）；颜色/透明度/阴影/hover 仍由 workspace-app.css 语义变量驱动。
        "workspace-reader-tab group relative flex h-[34px] min-w-[100px] max-w-[220px] flex-[0_1_auto] items-center rounded-[10px] border transition-[background-color,border-color,color,box-shadow] duration-150 ease-out",
        isActive && "selected",
      )}
    >
      {/* 用户要求（2026-12-29，方案 A）：桌面端关闭按钮不单独占位，改为 Hover / 键盘聚焦时浮层叠加在标题右侧并配合渐隐让位；
          - 保留外框 34px 高、100px–220px 宽、10px 圆角与 1px 描边；主按钮维持 font-size 12px、line-height normal、7px 圆角、gap-[6px]；
          - 桌面端（@media (hover: hover) and (pointer: fine)）左右内距对称 9px（220px 宽标题槽 180px、100px 最小宽 60px，各 +25px）；
          - 触屏无悬停设备由 workspace-app.css 回退为 pr 6px + 常规流 24×24 关闭按钮常显占位，防止无法点击关闭或遮挡标题；
          - 标题取消 truncate（... 省略号），静止溢出沿用 quoteOverflowObserver 的 16px → transparent 线性渐隐，Hover / Focus 渐隐规则见 workspace-app.css。 */}
      {/* 用户要求（2026-12-20）：标签页禁止原生 hover 提示（移除 title，保留 aria-label 无障碍名称）。 */}
      <button
        ref={node => onRegisterButton(index, node)}
        type="button"
        role="tab"
        aria-selected={isActive}
        aria-label={tooltip}
        tabIndex={isActive ? 0 : -1}
        onClick={() => onSelect(tab.id)}
        onKeyDown={event => onKeyDown(event, index, tab.id)}
        className="workspace-reader-tab-select elves-focus-ring flex h-full min-w-0 flex-1 cursor-pointer items-center gap-[6px] rounded-[7px] border-0 bg-transparent py-[5px] pr-[9px] pl-[9px] text-left text-[length:var(--control-font-size-sm,12px)] font-normal leading-[normal] text-inherit outline-none"
      >
        {renderTabLeadingIcon(tab, sideState)}
        <span className="workspace-reader-tab-title min-w-0 flex-1 overflow-hidden whitespace-nowrap">{displayTitle}</span>
      </button>
      {/* 用户要求（2026-12-20）：标签页内关闭按钮同步移除原生 title 提示，保留 aria-label 为「关闭<标题>」；
          用户要求（2026-12-29，方案 A + 图标居中修复）：
          - 桌面态（@media (hover: hover) and (pointer: fine)）由 workspace-app.css 设为绝对定位（right: 4px，top/bottom: 0 + margin-block: auto 整数居中，
            34px 高/内高 32px 外框内上/下/右内距全为 4px、含 1px 边框外距全为 5px，与外圆角 10px 满足同心圆角），默认隐藏且不占位，仅 Hover / :focus-visible 显现；
          - 触屏无悬停设备保留常规流 24×24 与 margin-right: 4px 常显占位；
          - 改用几何对称 <Icon name="close" size={14} /> 替代受字体基线度量影响偏下的 Unicode 字符「×」，配合 inline-flex 严格居中（0px 偏移）。 */}
      <button
        type="button"
        aria-label={`关闭${displayTitle}`}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onClose(tab.id);
        }}
        className={cn(
          "workspace-reader-tab-close elves-focus-ring inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[5px] border-0 bg-transparent p-0 text-muted",
          "hover:bg-[color-mix(in_srgb,var(--text)_10%,transparent)] hover:text-fg",
        )}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

/**
 * 右侧多标签工作区 52px 头栏（对齐 T-01~T-06 / 6072e9be6:layout.css:402-502 & session-tools.js）：
 * - 固定 52px 高，与主会话页头底边对齐，padding: 0 24px 0 8px，背景透明度与主会话页头完全对齐（无背景图 72% --bg；自定义背景图下由 workspace-app.css 切换为 36% --bg + 10px 毛玻璃）；
 * - 顺序严格为：tablist → +（32×32，紧跟标签后）→ 唯一显隐开关（32×32，ms-auto 贴右 24px），无多余 files/changes/SideSessionMenu；
 * - 单标签 100px–220px、34px 高、四角 10px 圆角闭合悬浮（52px 顶栏内垂直居中，不压底线），选中态与 hover 效果统一由 workspace-app.css 的 --reader-tab-* 语义变量驱动（全主题与背景图透明态自适应，无顶部蓝条、无竖线）；
 * - 关闭按钮使用几何对称 <Icon name="close" size={14} />；桌面端默认隐藏且不占位，仅 Hover / :focus-visible 时浮层叠加在标题右侧并配合渐隐让位（触屏无悬停设备保留常规流常显占位）；
 * - 右键菜单 112px 紧凑宽度、严格 4 项语义图标（无「关闭当前」、全部关闭非红字+顶分隔线），支持 ContextMenu / Shift+F10。
 */
function ReaderTabBarContextMenu({
  tabs,
  contextMenu,
  contextMenuItems,
  isDesktopClient,
  isAndroidContainer,
  onClose,
}: {
  readonly tabs: readonly ReaderTab[];
  readonly contextMenu: { readonly open: boolean; readonly tabId: string | null; readonly point: { readonly x: number; readonly y: number } | null };
  readonly contextMenuItems: readonly ContextMenuItem[];
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly onClose: () => void;
}) {
  const contextTab = contextMenu.tabId ? (tabs.find(t => t.id === contextMenu.tabId) ?? null) : null;
  const contextTabLabel = contextTab ? (contextTab.kind === "task" ? "任务详情" : contextTab.title) : "";
  return (
    <ContextMenu
      items={contextMenuItems}
      open={contextMenu.open}
      anchorPoint={contextMenu.point}
      minWidth={112}
      onOpenChange={open => {
        if (!open) onClose();
      }}
      isDesktopClient={isDesktopClient}
      isAndroidContainer={isAndroidContainer}
      // 按 6072e9be6 恢复（LP-0788）：旧位置 assets/harness/session-tools/reader-tabs.js:408-410，右键菜单无障碍名严格为「<标签名>标签页操作」（无多余空格）。
      ariaLabel={contextTabLabel ? `${contextTabLabel}标签页操作` : "标签页操作菜单"}
    />
  );
}

function ReaderTabBarTrailingControls({
  onOpenLauncher,
  toggleDetached,
  panelOpen,
  onHidePanel,
}: {
  readonly onOpenLauncher?: () => void;
  readonly toggleDetached: boolean;
  readonly panelOpen: boolean;
  readonly onHidePanel?: () => void;
}) {
  return (
    <>
      {/* 用户要求加号紧跟最后一个标签页后，只新开工具选择页，与最右侧的显隐开关分开（T-01 / T-06） */}
      {/* 按 v0.1.3 基线还原（UIP-0041 / UIP-0046 / UIP-0313 / UIP-0314 / UIP-0316，style.css:3099 & session-tools.js:185）：移除 mb-[3px] 使按钮 top=9.5px、SVG top=17.5px 与显隐开关齐平，aria-label 与 title 均为「新建标签页」，沿用基线 0.15s ease 过渡。 */}
      {onOpenLauncher ? (
        <button
          type="button"
          aria-label="新建标签页"
          title="新建标签页"
          onClick={onOpenLauncher}
          // 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & session-tools.js:68）：阅读器头栏「+」纯图标按钮悬停保持透明无灰底。
          className="workspace-reader-new-tab elves-focus-ring inline-grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-[8px] border-0 bg-transparent p-0 text-fg-secondary hover:text-fg active:enabled:opacity-65"
        >
          <Icon name="plus" size={16} />
        </button>
      ) : null}

      {/* 用户要求显隐开关固定在窗口右上角（32×32，距右缘 24px），与主会话页头完全重合；入场过渡托管期间隐藏并由 padding-right: 59px 占位 */}
      {/* 按 v0.1.3 基线还原（UIP-0010 / UIP-0043 / UIP-0315 / UIP-0316，baseline-src style.css:468,534,3055）：展开态显隐开关按钮常态使用主前景色 var(--text)（暗色 rgb(212,212,212)、浅色 rgb(26,28,31)），声明 aria-expanded={panelOpen} 并沿用基线 0.15s ease 过渡。 */}
      {!toggleDetached ? (
        <button
          type="button"
          data-action="toggle-reader"
          aria-label="隐藏标签页"
          aria-expanded={panelOpen}
          title="隐藏标签页"
          onClick={onHidePanel}
          // 用户要求（2026-12-18，对齐 6072e9be6 tokens.css:142 & session-tools.js:90）：阅读器显隐开关纯图标按钮悬停保持透明无灰底。
          className="workspace-reader-toggle elves-focus-ring ms-auto inline-grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-[8px] border-0 bg-transparent p-0 text-fg active:enabled:opacity-65"
        >
          <Icon name="readerToggleExpanded" size={18} />
        </button>
      ) : null}
    </>
  );
}

function useTabBarQuoteOverflowSync(tablistRef: RefObject<HTMLDivElement | null>, tabs: readonly ReaderTab[], scopeKey: string, panelOpen: boolean) {
  // 用户要求（2026-12-24）：标签标题增删、改名或随右侧面板拖宽收缩时同步更新尾部 16px 渐隐标记，短标题保持实色不渐隐；
  // 阶段 3.7（A-06）：浏览器端统一尾防抖延至推栏动画后测量，避免在 220ms/165ms 推栏帧内反复触发整页强制重排（29ms+）。
  useEffect(() => {
    const el = tablistRef.current;
    if (!el) return undefined;
    if (typeof requestAnimationFrame !== "function") {
      syncQuoteOverflowInRoot(el);
      return undefined;
    }
    const timer = setTimeout(() => {
      syncQuoteOverflowInRoot(el);
    }, 120);
    return () => clearTimeout(timer);
  }, [tablistRef, tabs, scopeKey, panelOpen]);

  useEffect(() => {
    const el = tablistRef.current;
    if (!el || typeof ResizeObserver !== "function") return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new ResizeObserver(() => {
      if (timer !== null) clearTimeout(timer);
      if (typeof requestAnimationFrame === "function") {
        timer = setTimeout(() => {
          timer = null;
          syncQuoteOverflowInRoot(el);
        }, 120);
      } else {
        syncQuoteOverflowInRoot(el);
      }
    });
    observer.observe(el);
    return () => {
      if (timer !== null) clearTimeout(timer);
      observer.disconnect();
    };
  }, [tablistRef]);
}

/**
 * 阶段 3.7（空载热点 #4 & MUST-R2-1）：标签栏仅依赖标签头展示与右键菜单元数据（id/kind/title/path/task/subagent/side 状态等），
 * 刻意忽略 loadState/filesData/changesData/fileData/diffData/scrollTop 等正文载荷变化，
 * 避免 220ms 推栏滑入期间 loadTabData 回写状态引发 ReaderTabBar + 子按钮 15×2=30 组件重算命中 E9 中间帧。
 */
function isReaderTabHeaderEqual(a: ReaderTab, b: ReaderTab): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.kind !== b.kind ||
    a.title !== b.title ||
    a.path !== b.path ||
    a.repository !== b.repository ||
    a.section !== b.section ||
    a.sourceThreadId !== b.sourceThreadId ||
    a.sourceProjectId !== b.sourceProjectId ||
    a.taskDetailData?.name !== b.taskDetailData?.name ||
    a.taskDetailData?.command !== b.taskDetailData?.command ||
    a.taskDetailData?.status !== b.taskDetailData?.status ||
    a.subagentData?.status !== b.subagentData?.status ||
    a.subagentData?.colorToken !== b.subagentData?.colorToken
  ) {
    return false;
  }
  if (a.sideSessionData !== b.sideSessionData) {
    const ba = a.sideSessionData ? resolveSideThreadStatusBadge(a.sideSessionData) : null;
    const bb = b.sideSessionData ? resolveSideThreadStatusBadge(b.sideSessionData) : null;
    if (
      ba?.state !== bb?.state ||
      ba?.label !== bb?.label ||
      a.sideSessionData?.threadId !== b.sideSessionData?.threadId ||
      Boolean(a.sideSessionData?.canPersist) !== Boolean(b.sideSessionData?.canPersist) ||
      (a.sideSessionData?.ephemeral !== false) !== (b.sideSessionData?.ephemeral !== false) ||
      Boolean(a.sideSessionData?.closed) !== Boolean(b.sideSessionData?.closed)
    ) {
      return false;
    }
  }
  return true;
}

export function areReaderTabBarPropsEqual(prev: ReaderTabBarProps, next: ReaderTabBarProps): boolean {
  if (
    prev.scopeKey !== next.scopeKey ||
    prev.activeTabId !== next.activeTabId ||
    prev.tabBarScrollLeft !== next.tabBarScrollLeft ||
    prev.isDesktopClient !== next.isDesktopClient ||
    prev.isAndroidContainer !== next.isAndroidContainer ||
    prev.toggleDetached !== next.toggleDetached ||
    prev.panelOpen !== next.panelOpen ||
    prev.headerExtra !== next.headerExtra ||
    prev.onSelectTab !== next.onSelectTab ||
    prev.onCloseTab !== next.onCloseTab ||
    prev.onCloseOtherTabs !== next.onCloseOtherTabs ||
    prev.onCloseTabsToLeft !== next.onCloseTabsToLeft ||
    prev.onCloseTabsToRight !== next.onCloseTabsToRight ||
    prev.onCloseAllTabs !== next.onCloseAllTabs ||
    prev.onHidePanel !== next.onHidePanel ||
    prev.onScrollLeftChange !== next.onScrollLeftChange ||
    prev.onPersistSideThread !== next.onPersistSideThread ||
    prev.onOpenLauncher !== next.onOpenLauncher ||
    prev.tabs.length !== next.tabs.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.tabs.length; i += 1) {
    if (!isReaderTabHeaderEqual(prev.tabs[i]!, next.tabs[i]!)) return false;
  }
  return true;
}

export const ReaderTabBar = memo(function ReaderTabBar({
  scopeKey,
  tabs,
  activeTabId,
  tabBarScrollLeft,
  isDesktopClient = false,
  isAndroidContainer = false,
  toggleDetached = false,
  panelOpen = true,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToLeft,
  onCloseTabsToRight,
  onCloseAllTabs,
  onHidePanel,
  onScrollLeftChange,
  onPersistSideThread,
  onOpenLauncher,
}: ReaderTabBarProps) {
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabItemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const contextTriggerIdxRef = useRef<number>(-1);
  const liveMenuGuardRef = useRef({ scopeKey, panelOpen });
  liveMenuGuardRef.current = { scopeKey, panelOpen };
  const knownTabsRef = useRef<{ readonly scopeKey: string; readonly ids: ReadonlySet<string>; readonly panelOpen: boolean } | null>(null);
  const [contextMenu, setContextMenu] = useState<TabContextMenuState>({
    open: false,
    tabId: null,
    point: null,
  });

  // 用户要求（workspace-tools-and-side-sessions.md 第 35 行）：PC 右侧标签面板附带 160ms 新增标签微入场（workspace-reader-tab-in，样式见 motion-reader.css）。
  // 仅在“同一会话、上一帧面板已展开”时新增的标签播放；切换会话整批换标签、随面板一起首次打开的标签、减少动态效果均不播（瞬时收敛）。
  useLayoutEffect(() => {
    const known = knownTabsRef.current;
    knownTabsRef.current = { scopeKey, ids: new Set(tabs.map(tab => tab.id)), panelOpen };
    if (!known || known.scopeKey !== scopeKey || !known.panelOpen) return;
    for (const tab of tabs) {
      if (!known.ids.has(tab.id)) pulseEnteringAttribute(tabItemRefs.current.get(tab.id), READER_TAB_ENTER_FALLBACK_MS);
    }
  }, [scopeKey, tabs, panelOpen]);

  useTabBarQuoteOverflowSync(tablistRef, tabs, scopeKey, panelOpen);

  // 切回会话时原地恢复该会话标签栏的横向滚动位置
  useEffect(() => {
    const el = tablistRef.current;
    if (!el) return;
    if (Math.abs(el.scrollLeft - tabBarScrollLeft) > 1) {
      el.scrollLeft = tabBarScrollLeft;
    }
  }, [scopeKey, tabBarScrollLeft]);

  // 活动标签变更时平滑滚动至视口可见（对齐 T-06）
  useEffect(() => {
    if (!activeTabId) return;
    const item = tabItemRefs.current.get(activeTabId);
    if (item && typeof item.scrollIntoView === "function") {
      try {
        item.scrollIntoView({ block: "nearest", inline: "nearest" });
      } catch {}
    }
  }, [activeTabId, scopeKey]);

  // 按 6072e9be6 恢复（LP-0283）：旧位置 scripts/workspace-tabs.test.mjs:3720-3784，
  // 切换会话、切换标签页或隐藏右侧面板时自动收起已打开的标签右键菜单。
  useEffect(() => {
    setContextMenu(prev => {
      if (!prev.open) return prev;
      contextTriggerIdxRef.current = -1;
      return { open: false, tabId: null, point: null };
    });
  }, [scopeKey, activeTabId, panelOpen]);

  // 普通标签右键菜单保持 4 项（无“关闭当前”），全部关闭使用正常文本色+顶分隔线（T-05）；
  // 用户要求：支持 canPersist 的临时侧边会话标签将「转为持久侧边」放在「关闭全部标签页」下方，并保留上方分隔线。
  const contextMenuItems = useMemo<ReadonlyArray<ContextMenuItem>>(() => {
    if (!contextMenu.tabId) return [];
    const targetIdx = tabs.findIndex(tab => tab.id === contextMenu.tabId);
    if (targetIdx < 0) return [];
    const targetTab = tabs[targetIdx];
    const targetId = contextMenu.tabId;
    const capturedScopeKey = scopeKey;
    const guardMenuAction = (fn: () => void) => () => {
      if (!shouldAcceptTabMenuAction(capturedScopeKey, liveMenuGuardRef.current.scopeKey, liveMenuGuardRef.current.panelOpen)) return;
      fn();
    };
    const hasOthers = tabs.length > 1;
    const hasLeft = targetIdx > 0;
    const hasRight = targetIdx < tabs.length - 1;
    const targetSide = targetTab?.kind === "side" ? targetTab.sideSessionData : null;
    const canPersistSide = Boolean(onPersistSideThread && targetSide && targetSide.canPersist === true && targetSide.ephemeral !== false && !targetSide.closed);

    const list: ContextMenuItem[] = [
      {
        id: "close-others",
        label: "关闭其他标签页",
        icon: <Icon name="closeOthers" size={14} />,
        disabled: !hasOthers,
        onSelect: guardMenuAction(() => onCloseOtherTabs(targetId)),
      },
      {
        id: "close-left",
        label: "关闭左侧标签页",
        icon: <Icon name="closeLeft" size={14} />,
        disabled: !hasLeft || !onCloseTabsToLeft,
        onSelect: guardMenuAction(() => onCloseTabsToLeft?.(targetId)),
      },
      {
        id: "close-right",
        label: "关闭右侧标签页",
        icon: <Icon name="closeRight" size={14} />,
        disabled: !hasRight,
        onSelect: guardMenuAction(() => onCloseTabsToRight(targetId)),
      },
      {
        id: "close-all",
        label: "关闭全部标签页",
        icon: <Icon name="closeCircle" size={14} />,
        separatorBefore: true,
        onSelect: guardMenuAction(() => onCloseAllTabs()),
      },
    ];
    if (canPersistSide && targetSide && onPersistSideThread) {
      list.push({
        id: "persist-side",
        label: "转为持久侧边",
        icon: <Icon name="pin" size={14} />,
        separatorBefore: true,
        onSelect: guardMenuAction(() => onPersistSideThread(targetSide)),
      });
    }
    return list;
  }, [contextMenu.tabId, scopeKey, tabs, onCloseOtherTabs, onCloseTabsToLeft, onCloseTabsToRight, onCloseAllTabs, onPersistSideThread]);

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

  const openContextMenuAtElement = (element: HTMLElement, tabId: string, index: number, clientPoint?: { x: number; y: number }) => {
    contextTriggerIdxRef.current = index;
    const rect = element.getBoundingClientRect();
    setContextMenu({
      open: true,
      tabId,
      point: clientPoint ?? { x: Math.round(rect.left + 12), y: Math.round(rect.bottom + 4) },
    });
  };

  // 按 6072e9be6 恢复（LP-0789）：旧位置 assets/harness/session-tools/reader-tabs.js:700-720，
  // 先拦截 altKey / ctrlKey / metaKey 修饰键组合不抢快捷键，再处理方向键/Home/End/Delete/ContextMenu/Shift+F10。
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, tabId: string) => {
    const action = resolveReaderTabKeyAction(event, index, tabs.length);
    if (!action) return;
    if (action.type === "context-menu") {
      event.preventDefault();
      event.stopPropagation();
      openContextMenuAtElement(event.currentTarget, tabId, index);
      return;
    }
    if (action.type === "close") {
      event.preventDefault();
      event.stopPropagation();
      onCloseTab(tabId);
      return;
    }
    const nextTab = tabs[action.nextIndex];
    if (!nextTab) return;
    event.preventDefault();
    event.stopPropagation();
    onSelectTab(nextTab.id);
    tabButtonRefs.current[action.nextIndex]?.focus();
  };

  // 用户要求标签页支持右键菜单（关闭其他、关闭左侧、关闭右侧、关闭全部标签页）；
  // 触发器挂在 tab 容器而非 role="tab" 按钮以免覆盖 aria-controls，关闭菜单时焦点仍回到标签按钮。
  const handleTabContextMenu = (event: MouseEvent<HTMLDivElement>, tabId: string, index: number) => {
    event.preventDefault();
    event.stopPropagation();
    const isKeyboard = event.clientX === 0 && event.clientY === 0;
    openContextMenuAtElement(event.currentTarget, tabId, index, isKeyboard ? undefined : { x: event.clientX, y: event.clientY });
  };

  // 仅 macOS Overlay 标题栏桌面端开启拖拽属性，Windows/Web/Android 禁止通过右侧标签顶栏拖动窗口。
  const macDragRegion = typeof document !== "undefined" && document.documentElement.dataset.platform === "macos" ? "" : undefined;

  return (
    <header
      data-tauri-drag-region={macDragRegion}
      className={cn(
        // 52px 与主会话页头底边对齐；两处右内边距均为 24px、按钮 32px，确保右上角显隐开关坐标完全固定。
        // 用户要求（2026-12-22）：悬浮圆角标签在 52px 顶栏内垂直居中（items-center py-0 pl-[8px] gap-[4px]），不压顶栏底线；
        // 保持背景透明度逻辑完全不变（无背景图态 72% --bg；背景图态由 workspace-app.css 切换 36% --bg + 10px 毛玻璃）。
        "workspace-reader-toolbar flex min-h-[52px] min-w-0 shrink-0 items-center gap-[4px] border-b border-line bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] py-0 pr-[24px] pl-[8px] select-none",
        toggleDetached && "workspace-reader-toolbar-toggle-detached",
      )}
    >
      {/* 按 v0.1.3 基线还原（UIP-0045 / UIP-0311）：tablist 的 aria-label 为「工作区标签页」，随悬浮圆角标签垂直居中（items-center）。 */}
      <div
        ref={tablistRef}
        role="tablist"
        aria-label="工作区标签页"
        onWheel={handleTablistWheel}
        onScroll={event => onScrollLeftChange(event.currentTarget.scrollLeft)}
        className="workspace-reader-tabs flex min-w-0 flex-[0_1_auto] items-center gap-[4px] overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab, index) => (
          <ReaderTabItem
            key={tab.id}
            tab={tab}
            index={index}
            isActive={tab.id === activeTabId}
            onRegisterItem={(id, node) => {
              if (node) tabItemRefs.current.set(id, node);
              else tabItemRefs.current.delete(id);
            }}
            onRegisterButton={(idx, node) => {
              tabButtonRefs.current[idx] = node;
            }}
            onSelect={onSelectTab}
            onClose={onCloseTab}
            onKeyDown={handleTabKeyDown}
            onContextMenu={handleTabContextMenu}
          />
        ))}
      </div>

      <ReaderTabBarTrailingControls onOpenLauncher={onOpenLauncher} toggleDetached={toggleDetached} panelOpen={panelOpen} onHidePanel={onHidePanel} />

      <ReaderTabBarContextMenu
        tabs={tabs}
        contextMenu={contextMenu}
        contextMenuItems={contextMenuItems}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        onClose={() => {
          setContextMenu({ open: false, tabId: null, point: null });
          const idx = contextTriggerIdxRef.current;
          if (idx >= 0) {
            tabButtonRefs.current[idx]?.focus({ preventScroll: true });
          }
        }}
      />
    </header>
  );
}, areReaderTabBarPropsEqual);
