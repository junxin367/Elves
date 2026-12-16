import { Button, Icon, cn } from "@elves/ui";
import {
  type SettingsNavigationContext,
  type SettingsPageIconKey,
  type SettingsPageId,
  type SettingsPageNavGroup,
  getSettingsPageAvailability,
} from "../model/navigation";

export interface SettingsNavSidebarProps {
  groups: readonly SettingsPageNavGroup[];
  currentPage: SettingsPageId;
  navContext: SettingsNavigationContext;
  fromLogin: boolean;
  showBackAction: boolean;
  onSelectPage: (pageId: SettingsPageId) => void;
  onPreloadPage: (pageId: SettingsPageId) => void;
  onRequestBack: () => void;
}

/** 设置页左侧单层分组导航图标（统一复用 @elves/ui Icon 24×24、1.6 线宽与 0 边距规范；Skills 统一为 skillCard）。 */
export function SettingsNavIcon({ iconKey }: { iconKey: SettingsPageIconKey }) {
  return <Icon name={iconKey} size={15} />;
}

/**
 * 设置页单层分组侧栏导航：
 * - 桌面端固定 232px 独立滚动，按 4 大分组展示（设备工具仅 Android 显示）；
 * - 窄屏（<=760px）自动折叠为顶部可横向滚动单层分组条，顶部保留返回入口；
 * - 仅在悬停或键盘聚焦导航项时触发 onPreloadPage 按需预读目标页数据。
 */
export function SettingsNavSidebar({
  groups,
  currentPage,
  navContext,
  fromLogin,
  showBackAction,
  onSelectPage,
  onPreloadPage,
  onRequestBack,
}: SettingsNavSidebarProps) {
  return (
    <aside
      aria-label="设置分类"
      className={cn("flex w-[232px] shrink-0 flex-col border-r border-line bg-side", "max-[760px]:w-full max-[760px]:border-r-0 max-[760px]:border-b")}
    >
      {/* 用户要求手机端保留顶部关闭按钮，不提供返回箭头；桌面端依靠主导航，系统返回仍按既有层级处理。 */}
      <div className="flex items-center justify-between gap-2 border-b border-line px-3.5 py-3">
        {fromLogin ? (
          <Button variant="ghost" size="sm" leadingIcon={<Icon name="chevronLeft" size={15} />} data-testid="settings-login-return" onClick={onRequestBack}>
            返回登录
          </Button>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <h1 id="appearance-title" tabIndex={-1} className="m-0 text-[15px] font-semibold leading-[1.3] text-fg outline-none">
              设置
            </h1>
          </div>
        )}
        {showBackAction ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            title="关闭"
            aria-label="关闭"
            data-testid="settings-close-button"
            onClick={onRequestBack}
            className="appearance-close hidden max-[760px]:inline-flex"
          >
            <Icon name="close" size={16} />
          </Button>
        ) : null}
      </div>

      <nav
        aria-label="设置导航"
        className={cn(
          "flex flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-3",
          "max-[760px]:flex-row max-[760px]:items-center max-[760px]:gap-1.5 max-[760px]:overflow-x-auto max-[760px]:overflow-y-hidden max-[760px]:px-2 max-[760px]:py-2",
        )}
      >
        {groups.map(group => (
          <div key={group.id} data-nav-group={group.id} className="flex flex-col gap-1 max-[760px]:flex-row max-[760px]:items-center max-[760px]:gap-1">
            <div className="px-2.5 py-1 text-[length:var(--menu-description-font-size,11px)] font-medium text-muted select-none max-[760px]:hidden">
              {group.label}
            </div>
            {group.items.map(item => {
              const active = item.id === currentPage;
              const availability = getSettingsPageAvailability(item.id, navContext);
              const navDisabled = fromLogin && Boolean(item.requiresConnection);
              return (
                <button
                  key={item.id}
                  id={`appearance-${item.legacyId}-entry`}
                  type="button"
                  data-testid={`settings-nav-${item.id}`}
                  data-settings-page={item.id}
                  aria-current={active ? "page" : undefined}
                  disabled={navDisabled}
                  title={navDisabled ? availability.disabledReason : undefined}
                  onPointerEnter={() => onPreloadPage(item.id)}
                  onFocus={() => onPreloadPage(item.id)}
                  onClick={() => onSelectPage(item.id)}
                  className={cn(
                    "elves-focus-ring flex w-full items-center gap-2.5 rounded-[var(--radius-control,8px)] border-0 px-2.5 py-2 text-left text-[length:var(--control-font-size-md,13px)]",
                    "cursor-pointer select-none whitespace-nowrap transition-[background-color,color] duration-150 motion-reduce:transition-none",
                    "max-[760px]:w-auto max-[760px]:shrink-0 max-[760px]:px-2.5 max-[760px]:py-1.5",
                    active ? "bg-selected font-medium text-fg" : "bg-transparent font-normal text-fg-secondary hover:bg-hover hover:text-fg",
                    navDisabled && "cursor-not-allowed opacity-45",
                  )}
                >
                  <SettingsNavIcon iconKey={item.icon} />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </nav>
    </aside>
  );
}
