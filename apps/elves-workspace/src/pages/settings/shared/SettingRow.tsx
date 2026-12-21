import type { ReactNode } from "react";
import { Button, cn } from "@elves/ui";

export interface SettingsSectionProps {
  id?: string;
  title?: ReactNode;
  description?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
  className?: string;
}

/**
 * 设置页分区容器：标题与可选右侧动作 + 分组内容。
 * 对齐线上基线 .appearance-section > h4：分组小标题采用灰色次级文字（text-muted）与 10px 下间距，卡片圆角 16px，支持自定义背景半透明透出。
 */
export function SettingsSection({ id, title, description, headerAction, children, className }: SettingsSectionProps) {
  return (
    <section id={id} className={cn("flex flex-col gap-[10px]", className)}>
      {title || description || headerAction ? (
        <header className="flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0 flex-1">
            {title ? <h3 className="m-0 text-[0.92857rem] font-semibold leading-[1.5] text-muted">{title}</h3> : null}
            {description ? <p className="mt-1 mb-0 text-[0.85714rem] leading-[1.5] text-fg-secondary">{description}</p> : null}
          </div>
          {headerAction ? <div className="flex shrink-0 items-center gap-2">{headerAction}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export interface SettingsCardProps {
  children: ReactNode;
  className?: string;
  padded?: boolean;
}

/**
 * 标准设置卡片：
 * 显式声明 data-workspace-surface="card"，当开启自定义背景图时自动启用 52% 半透明卡片底色，沿用基线 16px 圆角。
 */
export function SettingsCard({ children, className, padded = false }: SettingsCardProps) {
  return (
    <div data-workspace-surface="card" className={cn("overflow-hidden rounded-[16px] border border-line bg-card", padded && "p-4 max-[760px]:p-3", className)}>
      {children}
    </div>
  );
}

export interface SettingRowProps {
  title: ReactNode;
  description?: ReactNode;
  /** 字段级错误提示：优先原地替换 description 渲染，避免触发表单纵向跳动（DESIGN.md 第 31.1 条）。 */
  error?: string | null;
  /** 无 description 时是否固定预留单行错误高度槽（0 位移防抖动）。 */
  reserveErrorSlot?: boolean;
  /** 仅用于关联标题文本与控件的 htmlFor；外层行本身严格保持非交互 <div>，绝不把整行包进 <label>。 */
  htmlFor?: string;
  /** 标题旁的轻量徽章或补充标签 */
  badge?: ReactNode;
  /** 右侧控件区域 */
  control?: ReactNode;
  /** 行下方展开的补充内容（如多行说明、子面板、错误明细） */
  children?: ReactNode;
  /** 对齐方式：常规单行控件居中对齐，多行控件顶部对齐 */
  align?: "center" | "start";
  /** 窄屏（<=760px）是否自动切换上下堆叠 */
  stackOnNarrow?: boolean;
  disabled?: boolean;
  className?: string;
  copyClassName?: string;
  controlClassName?: string;
}

/**
 * 标准设置行（严格对齐 DESIGN.md 第 31 / 31.1 条）：
 * - 用户要求设置页（含常规/外观/开关/权限/会话命名/会话实例）行容器统一使用非交互 div，
 *   避免点击左侧标题、说明或空白区通过 <label> 转发误触右侧开关、选择器或控件；无障碍名称由各控件独立 aria-label 提供；
 * - 错误提示采用 0 位移预留槽策略：有 description 时原地替换，无 description 且开启 reserveErrorSlot 时预留 16px 固定槽；
 * - 全部字号严格使用 `length:` 类型修饰符配合 CSS 变量，以适配 Tailwind v4 规则。
 */
export function SettingRow({
  title,
  description,
  error,
  reserveErrorSlot = false,
  htmlFor,
  badge,
  control,
  children,
  align = "center",
  // 用户要求手机端（<=760px）设置行默认采用紧凑左右同行排布（对齐 6072e9be6 features.css:1536 flex-wrap + 10px 间距，控件右对齐），
  // 仅显式传入 stackOnNarrow={true} 的超宽行（如主题模式、发送分段、版本/路径/显示模型、命名实例与模型等）才切为上下堆叠。
  stackOnNarrow = false,
  disabled = false,
  className,
  copyClassName,
  controlClassName,
}: SettingRowProps) {
  const hasError = Boolean(error && error.trim());
  // 对齐 6072e9be6 features.css:1224-1226（.appearance-field-copy--compact）：
  // 无副标题的数值/颜色行外层固定 min-h-[36px] 居中：无错时仅渲染标题使标题在 36px 槽内垂直居中；
  // 报错时显示 16px 错误行与 18px 标题 + 2px 间距 = 36px，含 24px 内边距与 1px 底边严格保持 61px 零增高。
  const isCompactErrorSlot = reserveErrorSlot && !description;
  const showMetaSlot = hasError || Boolean(description) || (reserveErrorSlot && !isCompactErrorSlot);

  return (
    <div
      className={cn(
        "flex min-h-[61px] flex-col justify-center border-b border-line px-4 py-3 last:min-h-[60px] last:border-b-0 transition-opacity duration-150 max-[760px]:p-3",
        disabled && "opacity-60",
        className,
      )}
    >
      <div
        className={cn(
          "flex min-h-[36px] justify-between gap-4",
          align === "center" ? "items-center" : "items-start",
          stackOnNarrow ? "max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2" : "max-[760px]:flex-wrap max-[760px]:gap-2.5",
        )}
      >
        <div className={cn("flex min-w-0 flex-1 flex-col", isCompactErrorSlot ? "min-h-[36px] justify-center gap-[2px]" : "gap-1.5", copyClassName)}>
          <div className="flex flex-wrap items-center gap-2">
            {htmlFor ? (
              <label
                htmlFor={htmlFor}
                className={cn("text-[1rem] font-normal text-fg cursor-default select-none", isCompactErrorSlot ? "leading-[18px]" : "leading-[1.5]")}
              >
                {title}
              </label>
            ) : (
              <span className={cn("text-[1rem] font-normal text-fg", isCompactErrorSlot ? "leading-[18px]" : "leading-[1.5]")}>{title}</span>
            )}
            {badge ? <span className="inline-flex items-center">{badge}</span> : null}
          </div>

          {showMetaSlot ? (
            <div
              className={cn(
                "min-h-[16px] text-[0.85714rem] max-[760px]:text-[0.78571rem]",
                isCompactErrorSlot ? "h-[16px] leading-[16px]" : "leading-[1.5]",
                !hasError && !description && "invisible",
              )}
            >
              {hasError ? (
                <span role="alert" className={cn("block text-danger-text", isCompactErrorSlot ? "truncate" : "break-words")}>
                  {error}
                </span>
              ) : description ? (
                <span className="block break-words text-fg-secondary">{description}</span>
              ) : (
                <span aria-hidden="true">&nbsp;</span>
              )}
            </div>
          ) : null}
        </div>

        {control !== undefined && control !== null ? (
          <div
            className={cn(
              "flex shrink-0 items-center justify-end gap-2",
              stackOnNarrow ? "max-[760px]:w-full max-[760px]:justify-start" : "max-[760px]:ml-auto max-[760px]:max-w-full",
              controlClassName,
            )}
          >
            {control}
          </div>
        ) : null}
      </div>

      {children ? <div className="mt-2.5">{children}</div> : null}
    </div>
  );
}

export interface SettingReadonlyValueProps {
  children: ReactNode;
  mono?: boolean;
  title?: string;
  className?: string;
}

/**
 * 只读字段展示值：允许划词复制。
 * 用户要求只读描述项（如「不支持」）与同位置 Select / Button 行保持 36px 完全等高，切换实例不发生高度跳动。
 */
export function SettingReadonlyValue({ children, mono = false, title, className }: SettingReadonlyValueProps) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex min-h-9 max-w-full items-center truncate text-fg-secondary select-text",
        mono ? "font-mono text-[length:var(--code-font-size,12px)] leading-[1.4]" : "text-[length:var(--control-font-size-md,13px)] leading-[1.4]",
        className,
      )}
    >
      {children}
    </span>
  );
}

export type SettingsStatusTone = "muted" | "success" | "warning" | "danger";

export interface SettingsPageFooterProps {
  status?: ReactNode;
  statusTone?: SettingsStatusTone;
  /** 左侧自定义附加内容（例如外部变更提示） */
  leading?: ReactNode;
  /** 右侧完全自定义按钮槽；传入时替代内置重新读取/保存按钮 */
  actions?: ReactNode;
  /** 内置「重新读取」按钮回调 */
  onReload?: () => void;
  reloadLabel?: string;
  /** 按 6072e9be6 恢复（LP-0704）：旧位置 assets/harness/features/settings/instance-settings.js:480-486 */
  reloadAriaLabel?: string;
  /** 按 6072e9be6 恢复（LP-0755）：旧位置 assets/harness/permissions.js:196 */
  reloadBusyAriaLabel?: string;
  reloadDisabled?: boolean;
  reloading?: boolean;
  /** 内置「保存」按钮回调 */
  onSave?: () => void;
  saveLabel?: string;
  /** 按 6072e9be6 恢复（LP-0755）：旧位置 assets/harness/permissions.js:157,193 */
  saveAriaLabel?: string;
  saveBusyAriaLabel?: string;
  saveDisabled?: boolean;
  saving?: boolean;
  className?: string;
}

const statusToneClasses: Record<SettingsStatusTone, string> = {
  muted: "text-muted",
  success: "text-ok",
  warning: "text-warning",
  danger: "text-danger-text",
};

/**
 * 卡片外固定底栏（左状态 + 右重新读取/保存）：
 * - 用户要求全部设置页操作栏统一置于卡片外部底部、采用“左状态 + 右按钮”同行底栏；
 * - 「重新读取」统一使用 secondary 描边按钮并支持锁宽 Loading，「保存」统一文案为「保存」并启用锁宽 Loading（避免改字变宽推挤左侧按钮）；
 * - 左侧状态区单行时与 36px 按钮垂直居中对齐，多行向下换行不挤压右侧按钮；窄屏自动上下堆叠。
 */
export function SettingsPageFooter({
  status,
  statusTone = "muted",
  leading,
  actions,
  onReload,
  reloadLabel = "重新读取",
  reloadAriaLabel,
  reloadBusyAriaLabel,
  reloadDisabled = false,
  reloading = false,
  onSave,
  saveLabel = "保存",
  saveAriaLabel,
  saveBusyAriaLabel,
  saveDisabled = false,
  saving = false,
  className,
}: SettingsPageFooterProps) {
  // 对齐 6072e9be6 features.css:1153-1156：无额外 pt-1，左侧单行提示 py-[9px]（9+18+9=36px）与 36px 按钮精确居中，按钮组 gap-3（12px）。
  return (
    <footer className={cn("flex min-h-9 items-start justify-between gap-3", "max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2.5", className)}>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 py-[9px] max-[760px]:py-0">
        {leading}
        {status ? (
          <p role="status" aria-live="polite" className={cn("m-0 break-words text-[0.85714rem] leading-[1.5]", statusToneClasses[statusTone])}>
            {status}
          </p>
        ) : null}
      </div>

      <div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-3 max-[760px]:justify-end">
        {actions ?? (
          <>
            {onReload ? (
              <Button
                variant="secondary"
                size="md"
                aria-label={reloading ? (reloadBusyAriaLabel ?? reloadAriaLabel) : reloadAriaLabel}
                loading={reloading}
                disabled={reloadDisabled || saving}
                onClick={onReload}
              >
                {reloadLabel}
              </Button>
            ) : null}
            {/* 按 6072e9be6 恢复（LP-0755）：旧位置 assets/harness/permissions.js:157,192-193，保存按钮保留 aria-label 与 busyLabel 且不被后台重读强制禁用。 */}
            {onSave ? (
              <Button
                variant="primary"
                size="md"
                aria-label={saving ? (saveBusyAriaLabel ?? saveAriaLabel) : saveAriaLabel}
                loading={saving}
                disabled={saveDisabled}
                onClick={onSave}
              >
                {saveLabel}
              </Button>
            ) : null}
          </>
        )}
      </div>
    </footer>
  );
}
