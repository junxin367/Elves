import type { HTMLAttributes, ReactNode, Ref } from "react";
import { cn } from "../lib/cn";
import { Spinner } from "./Spinner";

export type StateBlockKind = "empty" | "no-results" | "error" | "permission" | "loading";
export type StateBlockDensity = "default" | "compact";

export interface StateBlockProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  kind: StateBlockKind;
  density?: StateBlockDensity;
  title?: ReactNode;
  description?: ReactNode;
  /** 自定义图标；loading 态默认展示星轨彗星 Spinner，其余形态提供对应语义线性 SVG */
  icon?: ReactNode;
  /** 可选操作按钮区（如重试、清除筛选、返回等） */
  actions?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

function DefaultStateIcon({ kind, compact }: { kind: Exclude<StateBlockKind, "loading">; compact: boolean }) {
  const size = compact ? 15 : 18;
  switch (kind) {
    case "error":
      return (
        <svg
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx={10} cy={10} r={7.5} />
          <path d="M10 6.5v4.2" />
          <circle cx={10} cy={13.7} r={0.85} fill="currentColor" stroke="none" />
        </svg>
      );
    case "permission":
      return (
        <svg
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x={4.5} y={9} width={11} height={8} rx={2} />
          <path d="M7 9V6.8a3 3 0 0 1 6 0V9" />
        </svg>
      );
    case "no-results":
      return (
        <svg
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx={9} cy={9} r={5.5} />
          <path d="m13.2 13.2 3.3 3.3M7.2 7.2l3.6 3.6m0-3.6-3.6 3.6" />
        </svg>
      );
    case "empty":
    default:
      return (
        <svg
          viewBox="0 0 20 20"
          width={size}
          height={size}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 11.5h3.3l1.4 2h3.6l1.4-2h3.3" />
          <rect x={3.5} y={4.5} width={13} height={11} rx={2} />
        </svg>
      );
  }
}

/*
 * 统一双密度状态缺省块（DESIGN.md 第 9 节 + Elves 方案 D+E 定稿）：
 * - 覆盖 empty / no-results / error / permission / loading 五态 × default / compact 双密度；
 * - default 用于独立主区纵向居中（40×40px 图标盒 + 细腻径向点阵底纹）；
 * - compact 用于卡片/表格/侧栏横向紧凑（30×30px 图标盒 + 右侧操作槽），避免小容器大空块；
 * - error / permission 仅在图标背后叠加柔和局部光晕，不整块铺红。
 */
export function StateBlock({ kind, density = "default", title, description, icon, actions, role, className, ref, ...props }: StateBlockProps) {
  const isCompact = density === "compact";
  const isLoading = kind === "loading";
  const isError = kind === "error";
  const isPermission = kind === "permission";
  const resolvedRole = role ?? (isError ? "alert" : isLoading ? "status" : undefined);

  return (
    <div
      ref={ref}
      role={resolvedRole}
      aria-live={isLoading ? "polite" : undefined}
      data-kind={kind}
      data-density={density}
      className={cn(
        "relative isolate overflow-hidden border border-line",
        isLoading ? "rounded-[var(--radius-control,8px)] border-dashed bg-side" : "elves-state-block-dots rounded-[var(--radius-popup,12px)] bg-bg",
        isError && "border-[color-mix(in_srgb,var(--danger)_28%,var(--line))]",
        isPermission && "border-[color-mix(in_srgb,var(--warning,#a56200)_28%,var(--line))]",
        isCompact
          ? "flex flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2.5 rounded-[var(--radius-control,8px)] px-3.5 py-3 text-left"
          : isLoading
            ? "flex flex-col items-center justify-center gap-2 p-4 text-center"
            : "flex flex-col items-center justify-center gap-2.5 px-[18px] pt-6 pb-5 text-center",
        className,
      )}
      {...props}
    >
      {/* error / permission 图标后局部柔和光晕，避免大面积染色造成视觉疲劳 */}
      {isError || isPermission ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -z-10 rounded-full blur-[24px]",
            isCompact ? "top-1/2 -left-[18px] h-[92px] w-[132px] -translate-y-1/2" : "-top-[18px] left-1/2 h-[112px] w-[220px] -translate-x-1/2",
            isError
              ? "opacity-72 bg-[radial-gradient(circle,color-mix(in_srgb,var(--danger)_22%,transparent)_0%,transparent_72%)]"
              : "opacity-68 bg-[radial-gradient(circle,color-mix(in_srgb,var(--warning,#a56200)_20%,transparent)_0%,transparent_72%)]",
          )}
        />
      ) : null}

      <div className={cn("flex min-w-0 items-center", isCompact ? "flex-1 basis-[180px] flex-row gap-2.5" : "flex-col gap-1.5")}>
        {/* 用户要求全站加载指示统一采用方案 B 星轨彗星（sessionActive），替代旧 CSS 边框圆环。 */}
        {isLoading ? (
          <span className="inline-flex shrink-0 items-center justify-center text-accent-solid">{icon ?? <Spinner size={16} />}</span>
        ) : (
          <span
            className={cn(
              "inline-grid shrink-0 place-items-center border border-line bg-bg text-fg",
              "shadow-[0_1px_2px_rgba(0,0,0,0.08),0_4px_10px_rgba(0,0,0,0.06)]",
              isCompact
                ? "h-[30px] w-[30px] rounded-[8px] [&>svg]:h-[15px] [&>svg]:w-[15px]"
                : "mb-1 h-10 w-10 rounded-[10px] [&>svg]:h-[18px] [&>svg]:w-[18px]",
              isError && "border-[color-mix(in_srgb,var(--danger)_30%,var(--line))] text-danger",
              isPermission && "border-[color-mix(in_srgb,var(--warning,#a56200)_30%,var(--line))] text-warning",
            )}
          >
            {icon ?? <DefaultStateIcon kind={kind} compact={isCompact} />}
          </span>
        )}

        <div className={cn("flex min-w-0 flex-col", isCompact ? "flex-1 items-start gap-0.5" : "items-center gap-1")}>
          {title ? (
            <div
              className={cn(
                "font-semibold text-fg",
                isCompact ? "text-[length:var(--control-font-size-md,13px)] leading-[1.35]" : "text-[length:var(--control-font-size-lg,14px)] leading-[1.4]",
              )}
            >
              {title}
            </div>
          ) : null}
          {description ? (
            <p
              className={cn(
                "m-0 text-[length:var(--control-font-size-sm,12px)] text-muted break-words",
                isCompact ? "leading-[1.45]" : "max-w-[360px] leading-[1.5]",
              )}
            >
              {description}
            </p>
          ) : null}
        </div>
      </div>

      {actions ? <div className={cn("flex flex-wrap items-center gap-2", isCompact ? "shrink-0 justify-end" : "mt-0.5 justify-center")}>{actions}</div> : null}
    </div>
  );
}

export interface StateStageProps extends HTMLAttributes<HTMLDivElement> {
  ref?: Ref<HTMLDivElement>;
}

/*
 * 用户要求全站独占主内容区的缺省效果统一置于页面高度 4/6 线（上方留白占 4、下方留白占 6），不再默认贴顶或机械 50/50 居中；
 * 仅作用于独立页面或主内容区独占缺省态（会话空态/欢迎态/历史错误态、定时任务列表空态、代理管理器整页初始态、文件不可预览空态、启动加载页等），
 * 卡片/表格/弹窗内的 compact 缺省块保持紧凑原位；
 * 采用 Flex 4:6 弹簧占位，窄矮视口下两端留白自动归零并允许容器安全滚动不裁切顶部；
 * 状态联动一律使用显式组件与 .ui-state-stage 类名控制，不依赖 :has() 以兼容旧版 Android WebView。
 */
export function StateStage({ className, children, ref, ...props }: StateStageProps) {
  return (
    <div ref={ref} className={cn("ui-state-stage flex min-h-full flex-col", className)} {...props}>
      <div className="grow-[4] shrink-0 basis-0" aria-hidden="true" />
      <div className="shrink-0">{children}</div>
      <div className="grow-[6] shrink-0 basis-0" aria-hidden="true" />
    </div>
  );
}
