import { Badge, Button, ConfirmDialog, Icon, Select, type SelectOption, Spinner, cn } from "@elves/ui";
import { useMemo, useState } from "react";
import type { ConversationBackend, TranscriptItem } from "./conversationCoreModel";

/* ---------- 1. 新建会话栏（W-31：searchLabelOnly + 置顶「不在项目中工作」+ 分支 + 实例切换） ---------- */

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
 * 新建会话创建栏（creating 态，修复 W-31 并对齐 composer-dom.js:58,85,101,104 / new-chat*.js）：
 * - 用户要求项目搜索按数量自动显示（searchMode="auto"）；PC 在打开时有搜索框才直接聚焦，少量选项与触屏继续聚焦选项；
 * - W-31：项目选择开启 searchLabelOnly（仅按项目名搜索，不误匹配磁盘路径）与 searchPlaceholder="搜索项目名称"，
 *   「不在项目中工作」配置 pinned: true & excludeFromSearchThreshold: true（固定置顶且不计入 9 项阈值）；
 * - 用户要求“不在项目中工作”不显示分支标签；同时清空旧项目文字，避免切换时短暂残留；
 * - 用户要求新建页展示所选项目的当前分支；按授权、运行方式和本次选择隔离，晚到响应不能串到另一项目；
 * - 用户要求多端共用模型、思考与权限记忆；仅使用当前授权服务的快照，旧本地值由首次迁移单独处理；
 * - 用户要求类型按钮去掉箭头、保留品牌图标和名称；列表中的两类会话也共用相同标识；
 * - 类型菜单原先使用非搜索菜单的 200px 宽度；用户要求将它作为最小宽度，内容较长时自然撑开；
 * - 用户指定入口位于分支右侧，仅新建时可选；已有会话不渲染后端切换入口；
 * - 用户要求对齐 Codex App（方案 B）：新建会话全局单一草稿 `$new`，切项目时不切草稿槽位、不清空正文、图片、附件、`@file` 与工作区引用；
 *   同实例内保留当前模型选择，仅刷新项目分支、Codex 项目默认值与 Skill 目录；
 * - 用户要求对齐 Codex App（方案 B）：切换实例时保留正文、图片/外部文件附件、`@file` 文件提及与工作区引用，清理原实例专属的权限模式、目标模式与定时字段；
 *   跨后端（Codex/Claude/Antigravity）直接清理原 Skill，同后端不同实例保留 Skill 胶囊交由新实例目录同步，并即时更新顶部本机/WSL 创建说明。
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
      const key = project.name.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [projects]);

  const projectOptions = useMemo<SelectOption<string>[]>(
    () => [
      {
        value: NO_PROJECT_OPTION_VALUE,
        label: "不在项目中工作",
        pinned: true,
        excludeFromSearchThreshold: true,
      },
      ...projects.map(project => {
        const isDup = (duplicateNames.get(project.name.trim().toLowerCase()) ?? 0) > 1;
        return {
          value: project.id,
          label: project.name,
          description: isDup ? project.path : undefined,
          searchLabelOnly: true,
        };
      }),
    ],
    [duplicateNames, projects],
  );

  const instanceOptions = useMemo<SelectOption<string>[]>(
    () =>
      instances.map(inst => ({
        value: inst.id,
        label: inst.label,
        icon: <Icon name={inst.backend} size={13} />,
        description: inst.backend === "codex" ? "Codex" : inst.backend === "claude" ? "Claude" : "Antigravity",
        disabled: inst.disabled || inst.ready === false,
      })),
    [instances],
  );

  const showBranch = Boolean(selectedProjectId && gitBranch);

  return (
    <div
      data-role="new-chat-creation-bar"
      className={cn("flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-line bg-side/70 px-3 py-2", className)}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Select
          ariaLabel="选择工作项目"
          options={projectOptions}
          value={selectedProjectId || NO_PROJECT_OPTION_VALUE}
          onValueChange={nextVal => onProjectChange?.(nextVal === NO_PROJECT_OPTION_VALUE ? null : nextVal)}
          size="sm"
          width={210}
          searchMode="auto"
          searchLabelOnly
          searchPlaceholder="搜索项目名称"
          menuWidth={400}
          popupAutoWidth={false}
          disabled={disabled}
        />

        {showBranch ? (
          <Badge variant="neutral" size="sm" data-role="new-chat-git-branch">
            <span className="inline-flex items-center gap-1">
              <Icon name="gitBranch" size={11} />
              <span className="max-w-[140px] truncate">{gitBranch}</span>
            </span>
          </Badge>
        ) : null}

        {instanceOptions.length > 0 ? (
          <Select
            ariaLabel="选择对话实例"
            options={instanceOptions}
            value={selectedInstanceId}
            onValueChange={nextVal => onInstanceChange?.(nextVal)}
            size="sm"
            width="auto"
            searchMode="off"
            menuWidth={200}
            menuMinWidth={200}
            popupAutoWidth
            disabled={disabled}
            renderValue={selected => (
              <span className="inline-flex items-center gap-1.5">
                {selected?.icon}
                <span className="truncate">{selected?.label || "选择实例"}</span>
              </span>
            )}
          />
        ) : null}
      </div>
    </div>
  );
}

/* ---------- 2. 外部占用锁提示横幅（externalWriter） ---------- */

export interface ExternalOwnershipBannerProps {
  readonly description?: string;
  readonly canRelease?: boolean;
  readonly retrying?: boolean;
  readonly releasing?: boolean;
  readonly disabled?: boolean;
  readonly onRetry?: () => void;
  readonly onRelease?: () => void;
  readonly className?: string;
}

/**
 * 外部写入占用锁提示横幅（对齐 composer-dom.js:119,144 与 session-send-controller.js:1421,1456）：
 * - 用户要求参考 Codex 的占用提示，只提供重试，不提供“创建聊天分叉”；Claude 会话在各端另有“关闭其他占用”。
 *   标题使用“已在另一个应用中打开”，明确会话当前已被占用，而非提示执行打开操作；
 * - 用户要求在重试按钮右侧提供“关闭其他占用”，让用户不必知道是哪个应用占用也能继续；
 *   Claude 会话在本机客户端、网页、手机和 Android 都显示；
 * - 用户要求这里只重新核对占用；不恢复其他客户端的会话、不创建分支，也不重发草稿或排队消息；
 * - 用户要求关闭其他占用前必须确认：它会结束别的应用的进程，弹窗写明影响范围；Elves 自己的会话进程不受影响。
 */
export function ExternalOwnershipBanner({
  description = "请先在那边关闭会话，才能在这里继续。",
  canRelease = false,
  retrying = false,
  releasing = false,
  disabled = false,
  onRetry,
  onRelease,
  className,
}: ExternalOwnershipBannerProps) {
  const [confirmReleaseOpen, setConfirmReleaseOpen] = useState(false);
  const busy = retrying || releasing;

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        data-role="external-ownership-banner"
        className={cn(
          "thread-ownership-banner flex min-h-[76px] w-full items-center gap-3 rounded-[14px] border border-line bg-composer px-4 py-3 text-fg",
          className,
        )}
      >
        <span aria-hidden="true" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-side text-muted">
          <Icon name="shield" size={18} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 leading-[1.45]">
          <strong className="text-[length:var(--control-font-size-md,13px)] font-semibold text-fg">已在另一个应用中打开</strong>
          <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">{description}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 border-l border-line pl-3">
          {onRetry ? (
            <Button variant="secondary" size="sm" disabled={disabled || busy} loading={retrying} onClick={onRetry}>
              {retrying ? "重试中…" : "重试"}
            </Button>
          ) : null}
          {canRelease && onRelease ? (
            <Button variant="danger" size="sm" disabled={disabled || busy} loading={releasing} onClick={() => setConfirmReleaseOpen(true)}>
              {releasing ? "关闭中…" : "关闭其他占用"}
            </Button>
          ) : null}
        </div>
      </div>

      {canRelease && onRelease ? (
        <ConfirmDialog
          open={confirmReleaseOpen}
          onOpenChange={setConfirmReleaseOpen}
          title="关闭其他应用中的会话占用"
          description="将结束外部终端或其他应用持有该会话的进程；Elves 自己的会话进程不受影响。确认继续吗？"
          confirmLabel="关闭其他占用"
          cancelLabel="取消"
          tone="danger"
          onConfirm={() => {
            setConfirmReleaseOpen(false);
            onRelease();
          }}
        />
      ) : null}
    </>
  );
}

/* ---------- 3. 侧边会话过期提示块（与完整输入框严格等高） ---------- */

export interface SideExpiredBannerProps {
  readonly mode: "expired" | "idle_released";
  readonly className?: string;
}

/**
 * 侧边会话过期 / 临时侧边闲置退订提示块：
 * 用户特定要求（同步核对原 conversation.css 第 1395-1399 行）：
 * - 过期提示块必须与完整输入框保持等高（`calc(100px + var(--control-toolbar-size, 36px))`），
 *   该高度对应完整 PromptComposer 的编辑输入区（约 52–64px）+ 底部工具栏（`--control-toolbar-size` 36px）+ 上下内边距与 2px 边框之和，
 *   并在桌面与手机断点（`<= 760px`）保持一致，防止侧边会话切换为过期态时上方消息流底部位置突然下坠跳动。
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
        "side-thread-expired-banner flex min-h-[calc(100px+var(--control-toolbar-size,36px))] w-full flex-col justify-center gap-1 rounded-[12px] border border-danger-solid/30 bg-danger-solid/8 px-4 py-3 leading-[1.6] text-fg",
        className,
      )}
    >
      <strong className="text-[length:var(--control-font-size-md,13px)] font-semibold text-danger-text">{title}</strong>
      <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">{description}</span>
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
 * - 用户要求（2026-11-25、2026-12-02 扩展）：Claude 与 Antigravity 的发送/编辑由 Harness 自动结案，不显示“查回执”或“已人工确认”；
 * - 用户要求（2026-12-07）：去除输入区与其他界面位置重复的状态横幅：会话删除核对由侧边栏会话行菜单承担，无项目新建与目标模式拦截说明由发送按钮/菜单提示承担，不再在 pendingArea 重复展示；
 * - 用户明确要求移除“排队消息已在其他操作中完成”提示，不再渲染任何 queue-edit-ended 恢复横幅；
 * - 同步说明：问答与审核弹窗迁移至底部文档流（.composer-dock-stage）避免遮挡正文，问答叠在消息队列上方、审核避让消息队列。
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
    <div data-role="pending-receipts-banner" className={cn("flex w-full flex-col gap-1.5", className)}>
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
              "flex flex-wrap items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg",
              isUnknown ? "border-warning-text/35 bg-warning-text/10" : "border-line bg-side",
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
