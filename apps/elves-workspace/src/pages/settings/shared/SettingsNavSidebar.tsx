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
  /** 手机独立覆盖层（对齐 6072e9be6 `.appearance-screen[data-settings-mobile=true]`），决定是否显示顶部关闭按钮。 */
  mobileOverlay: boolean;
  /** Android 通知页在途操作期间禁用通知导航入口防重入并发读（LP-0434 按 6072e9be6 恢复）。 */
  notificationsBusy?: boolean;
  onSelectPage: (pageId: SettingsPageId) => void;
  onPreloadPage: (pageId: SettingsPageId) => void;
  onRequestBack: () => void;
}

/** 设置页左侧单层分组导航图标（统一复用 @elves/ui Icon 24×24、1.6 线宽与 0 边距规范；Skills 统一为 skillCard）。 */
export function SettingsNavIcon({ iconKey }: { iconKey: SettingsPageIconKey }) {
  return <Icon name={iconKey} size={16} className="h-[1.14286rem] w-[1.14286rem] shrink-0 max-[760px]:h-[1rem] max-[760px]:w-[1rem]" />;
}

/**
 * 设置页单层分组侧栏导航（严格对齐 6072e9be6 线上基线）：
 * - 桌面端固定 222px 独立滚动，顶部不画多余底线；
 * - 手机端（<=760px）保留左侧竖排导航（宽 max(104px, 7.42857rem)），展示分组小标题与 44px 触控行高，不折叠为顶部横滑 Tab；
 * - 选中态采用中性圆角底色（bg-selected），不加粗或显示强调色竖线；
 * - 仅在悬停或键盘聚焦导航项时触发 onPreloadPage 按需预读目标页数据。
 */
export function SettingsNavSidebar({
  groups,
  currentPage,
  navContext,
  fromLogin,
  showBackAction,
  mobileOverlay,
  notificationsBusy = false,
  onSelectPage,
  onPreloadPage,
  onRequestBack,
}: SettingsNavSidebarProps) {
  // 仅 macOS Overlay 标题栏桌面端开启拖拽属性，Windows/Web/Android 禁止通过设置标题拖动窗口。
  const macDragRegion = typeof document !== "undefined" && document.documentElement.dataset.platform === "macos" ? "" : undefined;

  return (
    <aside
      aria-label="设置分类"
      className={cn(
        "flex w-[calc(222px+var(--safe-area-left,0px))] shrink-0 flex-col border-r border-line bg-side pl-[var(--safe-area-left,0px)]",
        "max-[760px]:w-[calc(max(104px,7.42857rem)+var(--safe-area-left,0px))]",
      )}
    >
      {/* 用户要求手机独立覆盖层（mobileOverlay，对应基线 [data-settings-mobile=true]）顶部保留「设置」标题与关闭按钮，不提供返回箭头、也不显示「返回登录」；
          桌面窄窗依靠左侧主导航，不重复显示关闭按钮。标题行高两端统一 32px（基线 .appearance-heading h2 line-height:32px），与 32px 关闭按钮等高；
          顶部与底部补齐 --safe-area-top / --safe-area-bottom（对齐 6072e9be6 features.css:508），避免 Android 沉浸式状态栏遮挡「设置」与关闭按钮且保持 bg-side 通顶通底。 */}
      <div
        data-slot="settings-nav-header"
        data-tauri-drag-region={macDragRegion}
        className="flex items-center justify-between gap-2 pt-[calc(20px+var(--safe-area-top,0px))] pr-3 pb-2 pl-5 max-[760px]:pt-[calc(12px+var(--safe-area-top,0px))] max-[760px]:pr-1.5 max-[760px]:pb-1 max-[760px]:pl-2.5"
      >
        {fromLogin && !mobileOverlay ? (
          <Button variant="ghost" size="md" leadingIcon={<Icon name="chevronLeft" size="1em" />} data-testid="settings-login-return" onClick={onRequestBack}>
            返回登录
          </Button>
        ) : (
          <div data-tauri-drag-region={macDragRegion} className="flex min-w-0 items-center gap-2">
            <h1
              id="appearance-title"
              data-tauri-drag-region={macDragRegion}
              tabIndex={-1}
              className="m-0 text-[1.07143rem] font-semibold leading-[32px] text-fg outline-none"
            >
              设置
            </h1>
          </div>
        )}
        {showBackAction && mobileOverlay ? (
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            title="关闭"
            aria-label="关闭"
            data-testid="settings-close-button"
            onClick={onRequestBack}
            className="appearance-close"
          >
            <Icon name="close" size={16} />
          </Button>
        ) : null}
      </div>

      <nav
        aria-label="设置导航"
        className={cn(
          "flex flex-1 flex-col gap-[28px] overflow-y-auto px-2.5 pt-2 pb-[calc(20px+var(--safe-area-bottom,0px))]",
          // 用户要求（2026-12-22）：手机端（<=760px）分组间距由 24px（gap-6）调整为 12px（gap-3）；外层水平内边距仍保留 4px（px-1）。
          "max-[760px]:gap-3 max-[760px]:px-1 max-[760px]:pt-1.5 max-[760px]:pb-[calc(16px+var(--safe-area-bottom,0px))]",
        )}
      >
        {groups.map(group => (
          // 基线 .appearance-nav-group 内导航项紧密相连、无额外间隙：桌面行高 34px、手机 44px，标题下间距 7px / 5px，不得再加 gap。
          <div key={group.id} data-nav-group={group.id} className="flex flex-col">
            <div className="mb-[7px] px-2.5 text-[0.92857rem] font-medium leading-[1.53846] text-muted select-none max-[760px]:mb-[5px] max-[760px]:px-1.5 max-[760px]:text-[0.78571rem] max-[760px]:leading-[1.81818]">
              {group.label}
            </div>
            {group.items.map(item => {
              const active = item.id === currentPage;
              const availability = getSettingsPageAvailability(item.id, navContext);
              const navDisabled = (fromLogin && Boolean(item.requiresConnection)) || (item.id === "notifications" && notificationsBusy);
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
                    // 按 v0.1.3 基线还原（UIP-0242、UIP-0026）：移除硬编码 150ms cubic-bezier 颜色过渡，桌面与手机（<=760px）均直接继承 motion-overlays.css 的全局 button 过渡（background-color/border-color 响应 --duration-control-color: 0s，opacity 150ms ease）
                    // 用户明确要求（A27 / UIP-0243，baseline-src style.css:2888-2889, 3397-3405, 4223）：设置页导航控件桌面与手机端紧凑布局均按旧版对齐；
                    // 指针态 focus-visible 保持透明底色与 outline-offset: -1px（由 .elves-focus-ring 统一治理），仅键盘导航聚焦未选中项时展示 var(--hover) 反馈。
                    "elves-focus-ring flex min-h-[34px] w-full items-center gap-2.5 rounded-[10px] border-0 px-2.5 py-[7px] text-left text-[1rem] font-normal leading-[1.42857] text-fg",
                    "cursor-pointer select-none whitespace-nowrap",
                    // 用户要求（2026-12-22）：手机端（<=760px）按钮右侧内边距由 6px（px-1.5）调为 0px（保留左 6px / 上下 8px），为「自定义指令」释放 6px 文字槽宽（63px → 69px）。
                    "max-[760px]:min-h-[44px] max-[760px]:gap-1.5 max-[760px]:rounded-[9px] max-[760px]:py-2 max-[760px]:pr-0 max-[760px]:pl-1.5 max-[760px]:text-[0.85714rem] max-[760px]:leading-[1.5]",
                    active
                      ? "bg-selected text-fg"
                      : // 用户要求（2026-12-22）：设置导航项彼此紧挨、没有分界，按 DESIGN.md 第 43.1 条恢复悬停底色，标出当前指向哪一项；
                        // 只作用于未选中且可用的项，选中项保持 bg-selected，移动端不显示（Tailwind hover 变体由 :root:not([data-ui-surface="mobile"]) 单一真源控制）。
                        "bg-transparent text-fg hover:enabled:bg-hover [:root:not([data-input-modality=pointer])_&]:focus-visible:bg-hover",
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
