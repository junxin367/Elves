import { Button, ConfirmDialog, Icon, Select, type SelectOption, Spinner, cn } from "@elves/ui";
import { useMemo, useState } from "react";
import type { ConversationBackend, TranscriptItem } from "./conversationCoreModel";

/* ---------- 1. 新建会话项目与环境选择条（N-01 ~ N-05，与 .composer 顶部 1px 无缝阶梯叠合） ---------- */

export interface NewChatProjectOption {
  readonly id: string;
  readonly name: string;
  readonly path?: string;
}

export interface NewChatInstanceOption {
  readonly id: string;
  readonly backend: ConversationBackend;
  readonly label: string;
  readonly ready?: boolean;
  readonly disabled?: boolean;
  readonly connectionMode?: "api" | "account";
}

export const NO_PROJECT_OPTION_VALUE = "__no_project__";

export interface NewChatCreationBarProps {
  readonly projects: readonly NewChatProjectOption[];
  readonly selectedProjectId: string | null;
  readonly onProjectChange?: (projectId: string | null) => void;
  readonly gitBranch?: string | null;
  readonly instances: readonly NewChatInstanceOption[];
  readonly selectedInstanceId: string;
  readonly onInstanceChange?: (instanceId: string) => void;
  readonly disabled?: boolean;
  readonly className?: string;
}

/**
 * 新建会话项目与环境选择条（N-01 ~ N-05，对齐 6072e9be6 composer-dom.js:53-109 与 conversation.css:392-447）：
 * - N-01：宽 `calc(100% - 24px)`、`mx-[12px] -mb-[1px]`（手机 `calc(100% - 16px)`、`mx-[8px]`），无底边圆角，与 `.composer` 顶部 1px 无缝阶梯叠合；
 * - N-02：项目选择触发器采用无外框透明胶囊 `triggerVariant="ghost-pill"`（最小高 30px），已选项目时左侧展示 14px `folder` 图标，
 *   悬停或键盘焦点进入时在原位切换为 `22×22px` `14px closeCircle` 清除按钮并隐藏 `folder` 图标；
 * - N-03：项目下拉向上展开 `400×400`、`searchLabelOnly`（仅按项目名搜索，不匹配路径）、每项带 `folder` 图标、仅重名项显路径副标题，
 *   底部固定带分割线「不在项目中工作」（`pinned: "footer"`, `excludeFromSearchThreshold: true`），无“打开文件夹”入口；
 * - N-04：Git 分支徽章 `ml-2 max-w-[min(45%,24em)] px-1.5 py-0.5 border border-line rounded-[5px] bg-side text-[0.75rem] text-muted` + `13px gitBranch`；
 *   “不在项目中工作”时不显示分支标签；
 * - N-05：实例选择触发器为无箭头透明胶囊 `triggerVariant="ghost-pill"` + `hideChevron` + `1em` 彩色品牌图标（3px 间距），下拉单行去冗余后端副标题、最小宽 200px 自适应向上展开；
 * - 用户要求新建会话采用全局单一草稿 `$new`，切项目/实例不清空正文、图片、附件、`@file` 与工作区引用。
 */
export function NewChatCreationBar({
  projects,
  selectedProjectId,
  onProjectChange,
  gitBranch,
  instances,
  selectedInstanceId,
  onInstanceChange,
  disabled = false,
  className,
}: NewChatCreationBarProps) {
  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const project of projects) {
      const key = project.name;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [projects]);

  const projectOptions = useMemo<SelectOption<string>[]>(
    () => [
      ...projects.map(project => {
        const isDup = (duplicateNames.get(project.name) ?? 0) > 1;
        return {
          value: project.id,
          label: project.name,
          // 对齐 6072e9be6 shared-ui.css:422 & conversation.css:443：菜单项图标 1em 随菜单字号缩放，项目图标用 muted。
          icon: <Icon name="folder" size="1em" className="text-muted" />,
          description: isDup ? project.path : undefined,
          searchLabelOnly: true,
        };
      }),
      {
        value: NO_PROJECT_OPTION_VALUE,
        label: "不在项目中工作",
        icon: <Icon name="close" size="1em" className="text-muted" />,
        pinned: "footer",
        excludeFromSearchThreshold: true,
      },
    ],
    [duplicateNames, projects],
  );

  const instanceOptions = useMemo<SelectOption<string>[]>(
    () =>
      instances.map(inst => ({
        value: inst.id,
        label: inst.label,
        icon: <Icon name={inst.backend} size="1em" />,
        disabled: inst.disabled || inst.ready === false,
      })),
    [instances],
  );

  const hasSelectedProject = Boolean(selectedProjectId);
  const showBranch = Boolean(hasSelectedProject && gitBranch);

  return (
    <div
      data-role="new-chat-creation-bar"
      className={cn(
        "new-chat-project relative z-[1] mx-[12px] -mb-[1px] flex w-[calc(100%-24px)] min-w-0 flex-wrap items-center gap-y-[3px]",
        "rounded-t-[12px] rounded-b-none border border-b-0 border-line bg-side px-2 py-[3px]",
        "max-[760px]:mx-[8px] max-[760px]:w-[calc(100%-16px)]",
        className,
      )}
    >
      <div
        data-role="new-chat-project-control"
        data-selected={hasSelectedProject ? "true" : undefined}
        className="new-chat-project-control group/proj relative inline-flex min-w-0 max-w-[min(100%,320px)] shrink"
      >
        <Select
          id="project-select"
          ariaLabel="新会话项目"
          options={projectOptions}
          value={selectedProjectId || NO_PROJECT_OPTION_VALUE}
          onValueChange={nextVal => onProjectChange?.(nextVal === NO_PROJECT_OPTION_VALUE ? null : nextVal)}
          triggerVariant="ghost-pill"
          size="sm"
          width="auto"
          side="top"
          searchMode="auto"
          focusSearchOnOpen
          searchLabelOnly
          searchPlaceholder="搜索项目名称"
          emptyText="没有匹配的项目，请修改搜索条件"
          menuWidth={400}
          popupMaxHeight={400}
          popupAutoWidth={false}
          disabled={disabled}
          menuClassName="project-picker-popup"
          className="new-chat-project-select min-h-[30px] max-w-full rounded-full px-[10px] py-[3px] text-[length:var(--control-font-size-md,13px)] leading-[1.2] text-fg group-hover/proj:bg-hover"
          // 按 v0.1.3 基线还原（UIP-0113）：#project-select 直排图标与标签，由 ghost-pill 的 8px gap 统一驱动间距并保留 1px 透明边框（桌面与手机共用）。
          renderValue={selected => {
            const isSelectedProject = Boolean(selected && selected.value !== NO_PROJECT_OPTION_VALUE);
            return (
              <>
                {isSelectedProject ? (
                  <Icon
                    name="folder"
                    size={14}
                    className={cn(
                      "shrink-0 text-muted transition-opacity duration-100",
                      !disabled && "group-hover/proj:opacity-0 group-focus-within/proj:opacity-0",
                    )}
                  />
                ) : null}
                <span className="select-label min-w-0 truncate">{isSelectedProject ? selected!.label : "不在项目中工作"}</span>
              </>
            );
          }}
        />

        {hasSelectedProject && !disabled && onProjectChange ? (
          <button
            type="button"
            data-role="clear-new-chat-project"
            aria-label="不在项目中工作"
            title="不在项目中工作"
            onClick={event => {
              event.stopPropagation();
              onProjectChange(null);
            }}
            className={cn(
              "new-chat-project-clear elves-focus-ring pointer-events-none absolute top-1/2 left-[6px] z-[2] grid h-[22px] w-[22px] -translate-y-1/2 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-1 text-muted opacity-0",
              "group-hover/proj:pointer-events-auto group-hover/proj:opacity-100 group-focus-within/proj:pointer-events-auto group-focus-within/proj:opacity-100 hover:text-fg",
              "[&_svg_circle]:fill-current [&_svg_circle]:stroke-none [&_svg_path]:stroke-[var(--side)]",
            )}
          >
            <Icon name="closeCircle" size={14} />
          </button>
        ) : null}
      </div>

      {showBranch ? (
        <span
          data-role="new-chat-git-branch"
          aria-live="polite"
          title={gitBranch ?? undefined}
          className="new-chat-branch ml-2 inline-flex max-w-[min(45%,24em)] min-w-0 items-center gap-1 rounded-[5px] border border-line bg-side px-1.5 py-0.5 text-[0.75rem] leading-[1.35] text-muted select-none"
        >
          <Icon name="gitBranch" size={13} className="shrink-0" />
          <span className="min-w-0 truncate">{gitBranch}</span>
        </span>
      ) : null}

      {instanceOptions.length > 0 ? (
        <Select
          id="new-chat-backend"
          ariaLabel="会话实例"
          options={instanceOptions}
          value={selectedInstanceId}
          onValueChange={nextVal => onInstanceChange?.(nextVal)}
          triggerVariant="ghost-pill"
          hideChevron
          size="sm"
          width="auto"
          side="top"
          searchMode="off"
          menuWidth={200}
          menuMinWidth={200}
          popupAutoWidth
          disabled={disabled}
          menuClassName="backend-picker-popup"
          // 按 v0.1.3 基线还原（UIP-0111）：#new-chat-backend 显式 border-0（0px 边框、桌面宽 72.09px），避免继承 ghost-pill 的 1px 透明边框（桌面与手机共用）。
          className="new-chat-backend ml-2 min-h-[30px] max-w-full shrink-0 gap-[3px] rounded-full border-0 px-[10px] py-[3px] text-[length:var(--control-font-size-md,13px)] leading-[1.2] text-fg"
          renderValue={selected => (
            <>
              {selected?.icon}
              <span className="select-label min-w-0 truncate">{selected?.label || "暂无可用会话实例"}</span>
            </>
          )}
        />
      ) : null}
    </div>
  );
}

/* ---------- 2. 外部占用锁提示横幅（C-17：rounded-[18px] + 20px 裸 lock 图标 + 纯文本按钮） ---------- */

export interface ExternalOwnershipBannerProps {
  readonly description?: string;
  readonly canRelease?: boolean;
  readonly releaseConfirmDescription?: string;
  readonly buttonVariant?: "text" | "secondary";
  readonly semanticIds?: boolean;
  readonly retrying?: boolean;
  readonly releasing?: boolean;
  readonly disabled?: boolean;
  readonly onRetry?: () => void;
  readonly onRelease?: () => void;
  readonly className?: string;
}

/**
 * 外部写入占用锁提示横幅（C-17，对齐 composer-dom.js:122-160、session-composer.js:313-350 与 style.css:1155-1166）：
 * - 用户要求参考 Codex 的占用提示，只提供重试，不提供“创建聊天分叉”；Claude 会话在各端另有“关闭其他占用”；
 * - 不同实例按钮差异由服务端 externalHolders + capabilities.releaseExternalHolders 决定：
 *   Codex / Antigravity 仅显示「重试」，Claude 显示「重试」+「关闭其他占用」；
 * - 标题使用“已在另一个应用中打开”，左侧 20px 裸 `lock` 图标（无底框），主会话右侧为纯文本按钮、侧边会话为 secondary 按钮；
 * - 用户要求关闭其他占用前必须确认：它会结束别的应用的进程，弹窗写明影响范围；Elves 自己的会话进程不受影响。
 */
export function ExternalOwnershipBanner({
  description = "请先在那边关闭会话，才能在这里继续。",
  canRelease = false,
  releaseConfirmDescription = "将结束正在使用这个会话的其他进程。它们正在执行的任务会被中断，未保存的内容可能丢失；Elves 自己的会话进程不受影响。结束后可在这里继续使用该会话。",
  buttonVariant = "text",
  semanticIds = false,
  retrying = false,
  releasing = false,
  disabled = false,
  onRetry,
  onRelease,
  className,
}: ExternalOwnershipBannerProps) {
  const [confirmReleaseOpen, setConfirmReleaseOpen] = useState(false);
  const busy = retrying || releasing;
  const showRelease = Boolean(canRelease && onRelease);
  const hasActions = Boolean(onRetry || showRelease);
  const isTextBtn = buttonVariant === "text";

  return (
    <>
      <div
        id={semanticIds ? "thread-ownership" : undefined}
        role="status"
        aria-live="polite"
        data-role="external-ownership-banner"
        className={cn(
          "thread-ownership-banner flex min-h-[76px] w-full min-w-0 items-center gap-3 rounded-[18px] border border-line bg-composer px-5 py-4 text-fg",
          "max-[760px]:gap-2 max-[760px]:p-3",
          className,
        )}
      >
        <span id={semanticIds ? "thread-ownership-icon" : undefined} aria-hidden="true" className="thread-ownership-icon flex shrink-0 text-fg">
          <Icon name="lock" size={20} />
        </span>
        <div className="thread-ownership-copy flex min-w-0 flex-1 flex-col gap-1 leading-[1.5] break-words">
          <strong className="text-[1rem] font-semibold text-fg">已在另一个应用中打开</strong>
          <span className="text-[0.85714rem] text-muted">{description}</span>
        </div>
        {hasActions ? (
          <div className="thread-ownership-actions flex shrink-0 items-center gap-2 border-l border-line pl-3 max-[760px]:pl-2">
            {onRetry ? (
              <Button
                id={semanticIds ? "thread-ownership-retry" : undefined}
                variant={buttonVariant}
                size="sm"
                aria-label="重试检查会话占用状态"
                aria-busy={retrying ? "true" : "false"}
                disabled={disabled || busy}
                loading={retrying}
                onClick={onRetry}
                className={cn(isTextBtn && "min-h-[32px] min-w-[64px] whitespace-nowrap max-[760px]:min-w-[56px]")}
              >
                {retrying ? "重试中…" : "重试"}
              </Button>
            ) : null}
            {showRelease ? (
              <Button
                id={semanticIds ? "thread-ownership-release" : undefined}
                variant={buttonVariant}
                size="sm"
                aria-label="关闭其他应用对该会话的占用"
                aria-busy={releasing ? "true" : "false"}
                disabled={disabled || busy}
                loading={releasing}
                onClick={() => setConfirmReleaseOpen(true)}
                className={cn("whitespace-nowrap", isTextBtn && "min-h-[32px] min-w-[calc(6em+18px)] text-danger hover:text-danger")}
              >
                {releasing ? "关闭中…" : "关闭其他占用"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {showRelease ? (
        <ConfirmDialog
          open={confirmReleaseOpen}
          onOpenChange={setConfirmReleaseOpen}
          title="关闭其他占用"
          description={releaseConfirmDescription}
          confirmLabel="关闭其他占用"
          cancelLabel="取消"
          tone="danger"
          onConfirm={() => {
            setConfirmReleaseOpen(false);
            onRelease?.();
          }}
        />
      ) : null}
    </>
  );
}

/* ---------- 3. 侧边会话过期提示块（C-17：与完整输入框严格等高） ---------- */

export interface SideExpiredBannerProps {
  readonly mode: "expired" | "idle_released";
  readonly className?: string;
}

/**
 * 侧边会话过期 / 临时侧边闲置退订提示块（C-17，同步核对原 conversation.css:1389-1402）：
 * 用户特定要求：
 * - 过期提示块仅调整高度，与完整展开的空输入框保持等高（`calc(100px + var(--control-toolbar-size, 36px))`）：
 *   桌面：80px 输入区 + 12px 上下内边距（6px×2）+ 2px 边框 + 6px 工具栏间距 + 工具栏高度（默认 132px）；
 *   手机（<=760px）：80px 输入区 + 同样的 20px 固定间距 + 工具栏高度（默认 136px）；
 * - 保留原 `rounded-[10px] px-[14px] py-[12px]`、浅红边框与底色，使用 `min-height` 允许大字号/窄屏折行撑高防裁切；
 * - 调整 `.composer`、`.prompt-editor`、`.composer-toolbar` 或 `--control-toolbar-size` 时须同步核对本组件与 760px 断点。
 */
export function SideExpiredBanner({ mode, className }: SideExpiredBannerProps) {
  const isIdleReleased = mode === "idle_released";
  const title = isIdleReleased ? "临时侧边已闲置退订" : "侧边会话已过期";
  const description = isIdleReleased ? "已保留当前消息供查看；临时会话无法恢复执行，请新建侧边会话继续。" : "该会话已结束，当前仅可查看已保留的消息。";

  return (
    <div
      role="status"
      data-role="side-expired-banner"
      data-expired-mode={mode}
      className={cn(
        "side-thread-expired-banner flex min-h-[calc(100px+var(--control-toolbar-size,36px))] w-full flex-col justify-center gap-1 rounded-[10px] border border-[color-mix(in_srgb,var(--danger)_28%,var(--line))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--side))] px-[14px] py-[12px] leading-[1.6] text-fg",
        className,
      )}
    >
      <strong className="text-[0.85714rem] font-semibold text-danger">{title}</strong>
      <span className="text-[0.78571rem] text-muted">{description}</span>
    </div>
  );
}

/* ---------- 4. 待确认回执区（发送中 / 结果未知 / 超时「放弃等待」，严禁提前入正文） ---------- */

export interface PendingReceiptItem {
  readonly id: string;
  readonly text: string;
  readonly status: "sending" | "guiding" | "unknown";
  readonly backend?: ConversationBackend;
  readonly createdAtMs?: number;
  readonly allowGiveUp?: boolean;
  readonly receipt?: TranscriptItem;
}

export interface PendingReceiptsBannerProps {
  readonly receipts: readonly PendingReceiptItem[];
  readonly backend?: ConversationBackend;
  readonly giveUpTimeoutMs?: number;
  readonly nowMs?: number;
  readonly onCheckReceipt?: (receipt: PendingReceiptItem) => void;
  readonly onManualConfirm?: (receipt: PendingReceiptItem) => void;
  readonly onGiveUpWaiting?: (receipt: PendingReceiptItem) => void;
  readonly className?: string;
}

const DEFAULT_GIVE_UP_DELAY_MS = 15_000;

/**
 * 待确认回执区（AGENTS.md 远程会话发送与显示硬约束 + 对齐 session-aux-controller.js:439,602 & composer-dom.js:21）：
 * - 承载发送中（sending）、引导中（guiding）及结果未知（unknown）的在途回执；
 * - 绝不冒充正文成功、绝不自动重发；超过等待阈值后提供「放弃等待」将原文恢复至输入框；
 * - 用户要求 Claude 与 Antigravity 的发送/编辑由 Harness 自动结案，不显示“查回执”或“已人工确认”；
 * - 用户明确要求移除“排队消息已在其他操作中完成”提示，不再渲染任何 queue-edit-ended 恢复横幅。
 */
export function PendingReceiptsBanner({
  receipts,
  backend,
  giveUpTimeoutMs = DEFAULT_GIVE_UP_DELAY_MS,
  nowMs,
  onCheckReceipt,
  onManualConfirm,
  onGiveUpWaiting,
  className,
}: PendingReceiptsBannerProps) {
  if (receipts.length === 0) return null;
  const currentNow = nowMs ?? Date.now();

  return (
    <div data-role="pending-receipts-banner" className={cn("pending-area mb-2 flex w-full flex-col gap-1.5", className)}>
      {receipts.map(item => {
        const isUnknown = item.status === "unknown";
        const effectiveBackend = item.backend ?? backend;
        const autoSettledByHarness = effectiveBackend === "claude" || effectiveBackend === "antigravity";
        const timedOut =
          item.allowGiveUp === true ||
          (typeof item.createdAtMs === "number" && Number.isFinite(item.createdAtMs) && currentNow - item.createdAtMs >= giveUpTimeoutMs);
        const label = isUnknown ? "消息发送结果待核对（不会自动重发）" : item.status === "guiding" ? "正在引导发送消息" : "正在发送并确认送达回执";

        return (
          <div
            key={item.id}
            role="status"
            data-role="pending-receipt-row"
            data-receipt-status={item.status}
            className={cn(
              "pending-banner flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-l-[3px] px-3 py-2 text-[0.78571rem] leading-[1.8] text-fg",
              isUnknown ? "border-warning-text/45 border-l-warning-text bg-warning-text/10" : "border-line border-l-accent-solid bg-side",
            )}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              {isUnknown ? <Icon name="alertTriangle" size={14} className="shrink-0 text-warning-text" /> : <Spinner size={13} data-icon="sessionActive" />}
              <span className="truncate">
                {label}：{item.text}
              </span>
            </span>

            <div className="flex shrink-0 items-center gap-1">
              {!autoSettledByHarness && onCheckReceipt ? (
                <Button variant="text" size="sm" compact onClick={() => onCheckReceipt(item)}>
                  核对状态
                </Button>
              ) : null}
              {!autoSettledByHarness && isUnknown && onManualConfirm ? (
                <Button variant="text" size="sm" compact onClick={() => onManualConfirm(item)}>
                  已人工确认
                </Button>
              ) : null}
              {timedOut && onGiveUpWaiting ? (
                <Button variant="text" size="sm" compact onClick={() => onGiveUpWaiting(item)}>
                  放弃等待
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}
