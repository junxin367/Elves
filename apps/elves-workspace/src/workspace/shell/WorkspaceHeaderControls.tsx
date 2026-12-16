import { Button, ConfirmDialog, Icon, PopoverMenu, Tooltip, cn, type PopoverMenuItem } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { connectionRttDescription } from "../../protocol/session/connection-state";
import { InstanceBackendIcon } from "./ShellIcons";
import {
  OPEN_IN_SUBMENU_WIDTH,
  canShowWorkspaceOpenIn,
  computeOpenInMenuPosition,
  filterOpenInTargetsForInstance,
  formatConnectionIndicatorText,
  normalizeOpenInLaunchResult,
  resolveOpenInCliOccupancyDecision,
  resolveOpenInFallbackIconKind,
  resolveOpenInNativeIcon,
  type ConnectionChannelState,
  type ConnectionChannelStatus,
  type OpenInTargetItem,
  type OpenInThreadMetadata,
  type WorkspaceConnectionIndicatorState,
} from "./openInModel";

export { formatConnectionIndicatorText, type ConnectionChannelState, type ConnectionChannelStatus, type WorkspaceConnectionIndicatorState };

// ============================================================================
// 顶栏完整控件（严格对照 6072e9be6 assets/harness/features/shell.js + open-in.js + session-menu.js）
// 1. 网络延迟探测指示器（#connection-state）：支持单通道与双通道展示，静默探测期间不切换视觉状态、不闪灰；
// 2. Open in 拆分按钮组：位于会话菜单左侧，仅桌面可写本机工作区显示（外部占用不隐藏），178px 固定向左；
// 3. 会话菜单触发器（#open-session-tools）：收纳变更、文件、窄屏浏览器、后台任务、子智能体、侧边会话；
// 4. 关联会话整页顶栏附加项（思考深度 UI-004 / 只读子智能体徽章 / 返回）。
// ============================================================================

export interface WorkspaceOpenInState {
  /** 是否具备服务端确认的本机 Open in 能力（session.capabilities.workspaceOpenIn）。 */
  workspaceOpenIn?: boolean;
  /** 是否桌面独立客户端。 */
  isDesktopClient?: boolean;
  /** 当前会话元数据。 */
  thread?: OpenInThreadMetadata | null;
  /** 切会话初期的侧栏摘要/线程展示缓存（防止切会话时 Open in 先隐后显闪动）。 */
  fallbackThreadMeta?: OpenInThreadMetadata | null;
  /** 是否处于新建会话态。 */
  creating?: boolean;
  /** 当前是否打开关联会话整页。 */
  relatedViewKind?: string | null;
  /** 除外部占用外的只读态。 */
  readOnlyApartFromOwnership?: boolean;
  /** 当前可用 Open in 应用列表。 */
  targets?: readonly OpenInTargetItem[];
  /** 当前首选应用 ID（默认落到第一项）。 */
  preferredTargetId?: string | null;
  /** 是否由 Elves 自己持有当前会话（供实例 CLI 入口确认关闭占用）。 */
  elvesOwnsSession?: boolean;
  /** 拉取最新 Open in 列表（用于下拉打开与启动前复核）。 */
  onFetchTargets?: (signal?: AbortSignal) => Promise<readonly OpenInTargetItem[]>;
  /** 触发打开指定应用；若返回 { ok, warning, error, preferredTarget } 将按基线静默忽略前台未确认 warning。 */
  onOpenTarget?: (
    target: OpenInTargetItem,
    options?: { releaseElvesOwnership?: boolean },
  ) => Promise<{ ok?: boolean; warning?: string | null; error?: string | null; preferredTarget?: string | null } | void> | void;
  /** 错误提示回调。 */
  onNoticeError?: (message: string) => void;
}

export interface WorkspaceSessionMenuItemSummary {
  id: string;
  title: string;
  subtitle?: string;
  status?: "running" | "waiting" | "unread" | "error" | "idle";
  unread?: boolean;
  ephemeral?: boolean;
}

export interface WorkspaceSessionToolsState {
  /** 是否隐藏会话菜单（例如新建会话未绑定会话且无可展示入口时）。 */
  hidden?: boolean;
  /** 变更计数（可选）。 */
  changesCount?: number;
  /** 是否显示窄屏/Android 内置浏览器入口。 */
  showBrowser?: boolean;
  /** 所属会话实时后台任务（仅展示所属会话任务，不得借用父会话任务）。 */
  backgroundTasks?: readonly { id: string; title: string; status?: string; detail?: string }[];
  /** 运行中后台任务摘要。 */
  backgroundTaskSummary?: string;
  /** 子智能体列表。 */
  subagents?: readonly WorkspaceSessionMenuItemSummary[];
  /** 是否支持子智能体入口。 */
  subagentsEnabled?: boolean;
  /** 侧边会话列表。 */
  sideThreads?: readonly WorkspaceSessionMenuItemSummary[];
  /** 是否支持侧边会话与新建侧边。 */
  sideThreadsEnabled?: boolean;
  /** 是否可新建侧边会话。 */
  canCreateSideThread?: boolean;
  /** 侧边会话创建请求进行中。 */
  createSidePending?: boolean;
  /** 存在活跃后台任务（同步控制图标高亮提示）。 */
  hasActiveBackgroundTasks?: boolean;
  /** 打开变更面板/视图。 */
  onOpenChanges?: () => void;
  /** 打开文件面板/视图。 */
  onOpenFiles?: () => void;
  /** 打开 Android 内置浏览器。 */
  onOpenBrowser?: () => void;
  /** 打开后台任务详情/记录。 */
  onOpenBackgroundTasks?: (taskId?: string) => void;
  /** 打开子智能体列表或指定子智能体。 */
  onOpenSubagents?: () => void;
  onOpenSubagent?: (id: string) => void;
  /** 新建/打开侧边会话。 */
  onCreateSideThread?: () => void;
  onOpenSideThread?: (id: string) => void;
  /** 打开菜单前关闭其他浮层（侧栏抽屉、编辑框菜单等）。 */
  onBeforeOpen?: () => void;
}

export interface RelatedSessionHeaderState {
  kind: "side" | "subagent";
  title?: string;
  modelLabel?: string;
  effortLabel?: string;
  readOnly?: boolean;
  onBack?: () => void;
}

/**
 * 顶栏网络连接延迟探测指示器（#connection-state）。
 */
export function ConnectionStateButton({ state, className }: { state: WorkspaceConnectionIndicatorState; className?: string }) {
  // 用户要求右上角连接指示器静默探测期间不切换视觉状态（避免如 11ms 点击时被全局 button:disabled 闪灰）。
  // 用户要求普通等待不弹回执：服务已返回“处理中”的删除和压缩由现有探测核对，不依赖用户点击横幅。
  // 用户要求手机端 Wi-Fi 切换和短暂网络波动不直接锁死交互：已在线时先进入 4.5s 软重连宽限期，不立即中断输入、弹窗或置灰按钮；持续离线超时后再真正硬离线并退役读取。
  const channels = state.channels && state.channels.length >= 2 ? state.channels : null;
  const single = formatConnectionIndicatorText(state);

  const handleClick = () => {
    void state.onProbe?.();
  };

  if (channels) {
    return (
      <Tooltip content={connectionRttDescription} delay={300}>
        <button
          id="connection-state"
          type="button"
          data-slot="connection-state"
          data-mode="multi-channel"
          data-probing={state.probing ? "true" : "false"}
          aria-label={connectionRttDescription}
          title={connectionRttDescription}
          onClick={handleClick}
          className={cn(
            // 对齐旧基线 layout.css:330-344：无圆点纯文本指示，双通道分行展示，桌面 0.71429rem / 窄屏 0.64286rem。
            "connection-state dual-channel elves-focus-ring inline-flex min-h-8 shrink-0 cursor-pointer flex-col items-end justify-center gap-0.5 rounded-[7px] border-0 bg-transparent px-0 py-0 text-[0.71429rem] leading-[1.2] transition-opacity hover:opacity-85 max-[760px]:min-h-10 max-[760px]:text-[0.64286rem]",
            className,
          )}
        >
          {channels.map(ch => {
            const label =
              ch.status === "online" && typeof ch.rttMs === "number" && Number.isFinite(ch.rttMs)
                ? `${Math.round(ch.rttMs)}ms`
                : ch.status === "unavailable"
                  ? "中断"
                  : "…";
            const routeTone = ch.status === "online" ? "text-success" : ch.status === "unavailable" ? "text-danger" : "text-muted";
            return (
              <span
                key={ch.origin || ch.name}
                data-channel-name={ch.name}
                data-channel-status={ch.status}
                className={cn("connection-route block whitespace-nowrap tabular-nums", routeTone)}
              >
                {ch.name} {label}
              </span>
            );
          })}
        </button>
      </Tooltip>
    );
  }

  // 对齐旧基线 layout.css:90,330-336：单通道去圆点，在线用 --green（text-success）、中断用 --danger（text-danger）、探测/重连用 --muted（text-muted）。
  const textTone = single.tone === "online" ? "text-success" : single.tone === "offline" ? "text-danger" : "text-muted";

  return (
    <Tooltip content={connectionRttDescription} delay={300}>
      <button
        id="connection-state"
        type="button"
        data-slot="connection-state"
        data-mode="single-channel"
        data-tone={single.tone}
        data-probing={state.probing ? "true" : "false"}
        aria-label={`${single.text}，${connectionRttDescription}`}
        title={connectionRttDescription}
        onClick={handleClick}
        className={cn(
          "connection-state elves-focus-ring inline-flex min-h-8 shrink-0 cursor-pointer items-center justify-end rounded-[7px] border-0 bg-transparent px-0 text-[0.71429rem] leading-[1.2] whitespace-nowrap tabular-nums transition-opacity hover:opacity-85 max-[760px]:min-h-10 max-[760px]:max-w-[80px] max-[760px]:text-right max-[760px]:text-[0.64286rem] max-[760px]:whitespace-normal",
          single.tone === "online" && "online",
          single.tone === "pending" && "pending",
          textTone,
          className,
        )}
      >
        <span>{single.text}</span>
      </button>
    </Tooltip>
  );
}

/**
 * 渲染 Open in 菜单/按钮图标（优先原生 PNG 原图，失败回退品牌/通用图标，菜单内统一 1em 随字号缩放）。
 * 供顶栏 WorkspaceOpenInControl 与侧栏会话右键「打开方式 >」二级子菜单共同复用，避免重复图标映射逻辑。
 */
export function renderOpenInTargetIcon(target: OpenInTargetItem, sizeClass = "size-[1em]"): ReactNode {
  // 用户要求顶部 Open in 下拉菜单图标按公共菜单规范使用 1em（随字号缩放），
  // 与右键“打开方式”子菜单一致通过 renderIcon 交给公共菜单附加图标，不得手工绕过。
  const pngSrc = resolveOpenInNativeIcon(target.iconData ?? target.icon);
  if (pngSrc) {
    return <img src={pngSrc} alt="" aria-hidden="true" className={cn(sizeClass, "shrink-0 rounded-[2px] object-contain")} />;
  }
  const fallbackKind = resolveOpenInFallbackIconKind(target.target);
  if (fallbackKind === "codex" || fallbackKind === "claude" || fallbackKind === "antigravity") {
    return <InstanceBackendIcon backend={fallbackKind} className={sizeClass} />;
  }
  return <Icon name={fallbackKind} className={sizeClass} />;
}

/**
 * 顶栏 Open in 拆分按钮组（位于会话菜单左侧）。
 * 用户要求 Open in 位于会话菜单左侧；独立客户端内创建，右侧标签页开关保持原有位置。
 * 用户要求去掉弹出菜单顶部的 Open in 描述：只展示应用列表，保留按钮的无障碍名称。
 */
export function WorkspaceOpenInControl({ state, className }: { state: WorkspaceOpenInState; className?: string }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [fetchedTargets, setFetchedTargets] = useState<readonly OpenInTargetItem[] | null>(null);
  const [preferredId, setPreferredId] = useState<string | null>(state.preferredTargetId ?? null);
  const [pendingCliTarget, setPendingCliTarget] = useState<OpenInTargetItem | null>(null);
  const [releasingCli, setReleasingCli] = useState(false);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    if (state.preferredTargetId !== undefined) {
      setPreferredId(state.preferredTargetId ?? null);
    }
  }, [state.preferredTargetId]);

  const visible = canShowWorkspaceOpenIn({
    workspaceOpenIn: state.workspaceOpenIn,
    isDesktopClient: state.isDesktopClient,
    thread: state.thread,
    fallbackThreadMeta: state.fallbackThreadMeta,
    creating: state.creating,
    relatedViewKind: state.relatedViewKind,
    readOnlyApartFromOwnership: state.readOnlyApartFromOwnership,
  });

  const effectiveThread = state.thread ?? state.fallbackThreadMeta ?? null;
  const fetchTargetsRef = useRef(state.onFetchTargets);
  useEffect(() => {
    fetchTargetsRef.current = state.onFetchTargets;
  }, [state.onFetchTargets]);

  const threadContextKey = effectiveThread ? `${effectiveThread.id}::${effectiveThread.cwd ?? ""}::${effectiveThread.instanceId ?? ""}` : "";

  // 当宿主仅传 onFetchTargets 而未预传 targets 时，按会话上下文静默预拉可用打开目标；无目标时保持彻底隐藏，不显示置灰占位按钮。
  useEffect(() => {
    if (!visible || state.targets !== undefined || !fetchTargetsRef.current) {
      setFetchedTargets(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setFetchedTargets(null);
    void Promise.resolve(fetchTargetsRef.current(controller.signal))
      .then(list => {
        if (!active || controller.signal.aborted) return;
        setFetchedTargets(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        setFetchedTargets([]);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [visible, state.targets, threadContextKey]);

  const rawTargets = fetchedTargets ?? state.targets ?? [];
  const filteredTargets = useMemo(
    () =>
      filterOpenInTargetsForInstance(rawTargets, {
        backend: effectiveThread?.backend,
        instanceId: effectiveThread?.instanceId,
        wslDistribution: effectiveThread?.wslDistribution,
      }),
    [effectiveThread?.backend, effectiveThread?.instanceId, effectiveThread?.wslDistribution, rawTargets],
  );

  const primaryTarget = useMemo(() => {
    if (filteredTargets.length === 0) return null;
    if (preferredId) {
      const matched = filteredTargets.find(item => item.target === preferredId);
      if (matched) return matched;
    }
    return filteredTargets.find(item => item.preferred || item.isDefault) ?? filteredTargets[0] ?? null;
  }, [filteredTargets, preferredId]);

  const syncLeftAlignedPosition = useCallback(() => {
    const el = groupRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const pos = computeOpenInMenuPosition({
      groupRect: rect,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      menuWidth: OPEN_IN_SUBMENU_WIDTH,
    });
    setMenuPos({ left: pos.left, top: pos.top });
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    syncLeftAlignedPosition();
    if (typeof window === "undefined") return;
    const handleResize = () => syncLeftAlignedPosition();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [menuOpen, syncLeftAlignedPosition]);

  const executeOpenTarget = useCallback(
    async (target: OpenInTargetItem, releaseElvesOwnership = false) => {
      try {
        const res = await state.onOpenTarget?.(target, { releaseElvesOwnership });
        if (res && typeof res === "object") {
          const normalized = normalizeOpenInLaunchResult(res);
          if (!normalized.ok && normalized.error) {
            state.onNoticeError?.(normalized.error);
            return;
          }
          setPreferredId(normalized.preferredTarget || target.target);
        } else {
          setPreferredId(target.target);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error || "无法打开工作区");
        state.onNoticeError?.(msg);
      }
    },
    [state],
  );

  const handleActivateTarget = useCallback(
    (target: OpenInTargetItem) => {
      setMenuOpen(false);
      const decision = resolveOpenInCliOccupancyDecision({
        targetId: target.target,
        externalWriter: effectiveThread?.externalWriter ?? null,
        elvesOwnsSession: state.elvesOwnsSession,
        sessionRunning: Boolean(effectiveThread?.running || effectiveThread?.hasActiveTurn || effectiveThread?.status === "running"),
      });
      if (decision.kind === "blocked_external" || decision.kind === "blocked_running") {
        state.onNoticeError?.(decision.message);
        return;
      }
      if (decision.kind === "confirm_release") {
        setPendingCliTarget(target);
        return;
      }
      void executeOpenTarget(target, false);
    },
    [effectiveThread?.externalWriter, effectiveThread?.hasActiveTurn, effectiveThread?.running, effectiveThread?.status, executeOpenTarget, state],
  );

  const handleToggleMenu = useCallback(
    (nextOpen: boolean) => {
      setMenuOpen(nextOpen);
      if (nextOpen) {
        syncLeftAlignedPosition();
        if (state.onFetchTargets) {
          void state
            .onFetchTargets()
            .then(list => {
              if (Array.isArray(list)) setFetchedTargets(list);
            })
            .catch(() => {});
        }
      }
    },
    [state, syncLeftAlignedPosition],
  );

  // 用户要求：当无 workspaceOpenIn 能力或可用打开方式列表为空时彻底隐藏 Open in 按钮组，不显示置灰「打开」占位。
  if (!visible || filteredTargets.length === 0 || !primaryTarget) return null;

  const menuItems: PopoverMenuItem[] = filteredTargets.map(target => ({
    id: `open-in-${target.target}`,
    label: target.label,
    icon: renderOpenInTargetIcon(target, "size-[1em]"),
    disabled: target.disabled === true,
    onSelect: () => handleActivateTarget(target),
  }));

  return (
    <>
      <div
        ref={groupRef}
        data-slot="workspace-open-in"
        data-menu-left={menuPos ? String(Math.round(menuPos.left)) : undefined}
        className={cn("workspace-open-in inline-flex h-8 shrink-0 items-center overflow-hidden rounded-[8px] border border-line bg-bg/60", className)}
      >
        <Tooltip content={primaryTarget ? `在 ${primaryTarget.label} 中打开` : "打开方式"} delay={300}>
          <button
            type="button"
            data-action="open-in-primary"
            aria-label={primaryTarget ? `在 ${primaryTarget.label} 中打开` : "打开方式"}
            disabled={!primaryTarget}
            onClick={() => {
              if (primaryTarget) handleActivateTarget(primaryTarget);
              else handleToggleMenu(true);
            }}
            className="elves-focus-ring inline-flex h-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-2 text-[length:var(--control-font-size-sm,12px)] text-fg transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {primaryTarget ? renderOpenInTargetIcon(primaryTarget, "size-[14px]") : <Icon name="externalLink" className="size-[14px]" />}
            <span className="max-w-[84px] truncate">{primaryTarget ? primaryTarget.label : "打开"}</span>
          </button>
        </Tooltip>

        <PopoverMenu
          open={menuOpen}
          onOpenChange={handleToggleMenu}
          align="end"
          side="bottom"
          sideOffset={6}
          searchMode="off"
          menuWidth={OPEN_IN_SUBMENU_WIDTH}
          popupAutoWidth={false}
          className="workspace-open-in-menu"
          items={menuItems}
          emptyText="暂无可用打开方式"
          trigger={
            <button
              type="button"
              data-action="open-in-menu"
              aria-label="选择打开方式"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              className="elves-focus-ring inline-flex h-full w-6 cursor-pointer items-center justify-center border-0 border-l border-line bg-transparent text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              {/* 对齐 6072e9be6 features.css:555-556：Open in 下拉箭头固定 10px 并按 2.24 补偿描边，与左侧 14px 图标视觉线宽一致。 */}
              <Icon name="chevronDown" size={10} strokeWidth={2.24} />
            </button>
          }
        />
      </div>

      <ConfirmDialog
        open={Boolean(pendingCliTarget)}
        onOpenChange={next => {
          if (!next) setPendingCliTarget(null);
        }}
        title="在终端中打开当前会话"
        description="当前会话正由 Elves 持有。确认后将先关闭当前会话占用，再在终端中打开同一个会话。"
        confirmLabel="关闭占用并打开"
        cancelLabel="取消"
        confirmLoading={releasingCli}
        onConfirm={async () => {
          if (!pendingCliTarget) return;
          setReleasingCli(true);
          try {
            await executeOpenTarget(pendingCliTarget, true);
            setPendingCliTarget(null);
          } finally {
            setReleasingCli(false);
          }
        }}
      />
    </>
  );
}

/**
 * 顶栏会话菜单触发器（#open-session-tools）与固定在窗口右上角的阅读器面板开关。
 * 用户要求只展示所属会话的实时后台任务；侧边菜单虽可读取父关联列表，也不能借用父会话任务。
 * 用户要求开关展开前后固定在窗口右上角：标签栏与 conversation-header 同为右留白 24px、最小高度 52px，
 * 开关点击区 32px、图标 18px；不能跟随会话菜单向左移动。
 */
export function WorkspaceSessionToolsTrigger({
  state,
  onOpenReaderFiles,
  onOpenReaderChanges,
  readerOpen,
  showReaderToggle,
  showEmptyTrigger = false,
  onToggleReader,
}: {
  state?: WorkspaceSessionToolsState;
  onOpenReaderFiles?: () => void;
  onOpenReaderChanges?: () => void;
  readerOpen?: boolean;
  showReaderToggle?: boolean;
  /** 欢迎页/新建页无可用会话子项时仍按旧基线保留 #open-session-tools 按钮可见 */
  showEmptyTrigger?: boolean;
  onToggleReader?: () => void;
}) {
  const [open, setOpen] = useState(false);

  const items = useMemo<PopoverMenuItem[]>(() => {
    const list: PopoverMenuItem[] = [];
    const openChanges = state?.onOpenChanges ?? onOpenReaderChanges;
    const openFiles = state?.onOpenFiles ?? onOpenReaderFiles;

    if (openChanges) {
      list.push({
        id: "session-tool-changes",
        label: state?.changesCount && state.changesCount > 0 ? `变更 (${state.changesCount})` : "变更",
        icon: <Icon name="gitBranch" className="size-[1em]" />,
        onSelect: () => {
          setOpen(false);
          openChanges();
        },
      });
    }
    if (openFiles) {
      list.push({
        id: "session-tool-files",
        label: "文件",
        icon: <Icon name="folder" className="size-[1em]" />,
        onSelect: () => {
          setOpen(false);
          openFiles();
        },
      });
    }
    if (state?.showBrowser && state.onOpenBrowser) {
      list.push({
        id: "session-tool-browser",
        label: "内置浏览器",
        icon: <Icon name="globe" className="size-[1em]" />,
        onSelect: () => {
          setOpen(false);
          state.onOpenBrowser?.();
        },
      });
    }

    if (state?.backgroundTasks && state.backgroundTasks.length > 0 && state.onOpenBackgroundTasks) {
      list.push({
        id: "session-tool-bg-tasks",
        group: "后台任务",
        label: state.backgroundTaskSummary || `后台任务 (${state.backgroundTasks.length})`,
        icon: <Icon name="terminal" className="size-[1em]" />,
        onSelect: () => {
          setOpen(false);
          state.onOpenBackgroundTasks?.();
        },
      });
    }

    if (state?.subagentsEnabled && state.onOpenSubagents) {
      const count = state.subagents?.length ?? 0;
      list.push({
        id: "session-tool-subagents",
        group: "子智能体",
        label: count > 0 ? `子智能体 (${count})` : "子智能体",
        icon: <Icon name="subagents" className="size-[1em]" />,
        onSelect: () => {
          setOpen(false);
          state.onOpenSubagents?.();
        },
      });
    }

    if (state?.sideThreadsEnabled) {
      if (state.onCreateSideThread) {
        list.push({
          id: "session-tool-create-side",
          group: "侧边会话",
          label: state.createSidePending ? "正在新建侧边会话…" : "新建侧边会话",
          icon: <Icon name="plus" className="size-[1em]" />,
          disabled: state.canCreateSideThread === false || state.createSidePending === true,
          onSelect: () => {
            setOpen(false);
            state.onCreateSideThread?.();
          },
        });
      }
      for (const side of state.sideThreads ?? []) {
        list.push({
          id: `session-tool-side-${side.id}`,
          group: "侧边会话",
          label: side.title || "侧边会话",
          description: side.subtitle,
          icon: <Icon name="panelRight" className="size-[1em]" />,
          onSelect: () => {
            setOpen(false);
            state.onOpenSideThread?.(side.id);
          },
        });
      }
    }

    return list;
  }, [onOpenReaderChanges, onOpenReaderFiles, state]);

  const hasToolsTrigger = !state?.hidden && (items.length > 0 || showEmptyTrigger);

  return (
    <div className="flex shrink-0 items-center gap-3 max-[760px]:gap-2" data-slot="workspace-header-tools">
      {hasToolsTrigger ? (
        <PopoverMenu
          open={open}
          onOpenChange={next => {
            if (next) state?.onBeforeOpen?.();
            setOpen(next);
          }}
          align="end"
          side="bottom"
          sideOffset={6}
          searchMode="off"
          items={items}
          emptyText="选择或新建会话后可查看工作区工具"
          trigger={
            <button
              id="open-session-tools"
              type="button"
              data-action="open-session-tools"
              data-has-background-tasks={state?.hasActiveBackgroundTasks ? "true" : "false"}
              aria-label="会话菜单"
              aria-haspopup="menu"
              aria-expanded={open}
              title="会话菜单"
              className={cn(
                "elves-focus-ring relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent p-0 text-muted transition-colors hover:bg-hover hover:text-fg",
                state?.hasActiveBackgroundTasks && "text-accent-text",
              )}
            >
              {/* 用户要求 #open-session-tools 固定使用旧基线四宫格 tools 图标（18px），欢迎页保持可见。 */}
              <Icon name="tools" className="size-[18px]" />
              {state?.hasActiveBackgroundTasks ? (
                <span aria-hidden="true" className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-accent-solid" />
              ) : null}
            </button>
          }
        />
      ) : null}

      {/* T-08：界面上始终只保留唯一一个阅读器显隐开关（桌面展开态由右侧阅读器工具栏最右 24px 接管，此处自动隐藏；收起态在主顶栏最右展示 18px readerToggle 图标）。 */}
      {showReaderToggle && onToggleReader ? (
        <Tooltip content={readerOpen ? "隐藏标签页" : "打开标签页"} delay={300}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            iconOnly
            data-action="toggle-reader"
            aria-label={readerOpen ? "隐藏标签页" : "打开标签页"}
            aria-expanded={readerOpen}
            onClick={onToggleReader}
            className="workspace-reader-toggle size-8 shrink-0 border-0 text-muted hover:text-fg"
          >
            <Icon name={readerOpen ? "readerToggleExpanded" : "readerToggle"} size={18} />
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );
}

/**
 * 关联会话整页顶栏附加元素（侧边会话 / 只读子智能体）。
 * 用户要求（UI-004）：可见名称与无障碍/悬停文案统一称“思考深度”，不混用旧称。
 */
export function RelatedSessionHeaderExtras({ state }: { state: RelatedSessionHeaderState }) {
  return (
    <div data-slot="related-session-header-extras" className="flex shrink-0 items-center gap-1.5">
      {state.modelLabel || state.effortLabel ? (
        <span
          id="related-session-model"
          title={state.effortLabel ? `思考深度：${state.effortLabel}` : state.modelLabel}
          aria-label={state.effortLabel ? `模型 ${state.modelLabel || ""}，思考深度 ${state.effortLabel}` : state.modelLabel}
          className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-fg-secondary"
        >
          {state.modelLabel ? <span>{state.modelLabel}</span> : null}
          {state.effortLabel ? <span className="text-muted">· 思考深度 {state.effortLabel}</span> : null}
        </span>
      ) : null}
      {state.kind === "subagent" || state.readOnly ? (
        <span
          id="related-session-readonly-badge"
          className="inline-flex h-6 items-center rounded-[6px] border border-line bg-side px-2 text-[length:var(--menu-description-font-size,11px)] text-muted"
        >
          只读子智能体
        </span>
      ) : null}
      {state.onBack ? (
        <Button
          id="related-session-back"
          type="button"
          variant="ghost"
          size="sm"
          onClick={state.onBack}
          className="h-7 px-2 text-[length:var(--control-font-size-sm,12px)]"
        >
          {/* 对齐 6072e9be6 shell.js:161：关联会话返回按钮保持纯文字「返回」，不额外叠加左箭头图标。 */}
          返回
        </Button>
      ) : null}
    </div>
  );
}
