import { Button, ConfirmDialog, Icon, PopoverMenu, Tooltip, cn, type PopoverMenuItem } from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { connectionRttDescription } from "../../protocol/session/connection-state";
import { runAfterMainFirstReveal } from "../sessionSwitchCoordinator";
import { InstanceBackendIcon } from "./ShellIcons";
import {
  OPEN_IN_INSTANCE_CLI_IDS,
  OPEN_IN_SUBMENU_WIDTH,
  canShowWorkspaceOpenIn,
  computeOpenInMenuPosition,
  filterOpenInTargetsForInstance,
  formatConnectionIndicatorText,
  isWslExecutionInstance,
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
// 4. 关联会话整页顶栏附加项（思考深度 UI-004 / 返回；「只读子智能体」徽章已按用户要求双端移除）。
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
  /** 当前授权作用域（用于按 [scope, root] 持久化 Open in 首选应用）。 */
  authScope?: string;
  /** File Explorer 原生 PNG 兜底图标（由会话状态提供）。 */
  explorerIconFallback?: string | null;
  /** 拉取最新 Open in 列表（用于下拉打开与启动前复核）；可返回列表或含 root 的结果对象。 */
  onFetchTargets?: (
    signal?: AbortSignal,
    options?: { readonly force?: boolean },
  ) => Promise<readonly OpenInTargetItem[] | { readonly root?: string; readonly targets: readonly OpenInTargetItem[] }>;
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
  /** 按 6072e9be6 恢复（LP-0681）：退出期间置禁用态防止重复触发返回。 */
  backPending?: boolean;
  /** 按 6072e9be6 恢复（LP-0681）：从挂起的手机子智能体列表进入时返回无障碍文案切为「返回子智能体列表」。 */
  returnsToSubagentList?: boolean;
  /** 可选自定义返回无障碍文案。 */
  backAriaLabel?: string;
  onBack?: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0681）：旧位置 assets/harness/features/session/related.js:180-185。
 * 区分从挂起子智能体列表进入（返回子智能体列表）与主会话进入/直达 URL（返回主会话）。
 */
export function resolveRelatedSessionBackAriaLabel(state: Pick<RelatedSessionHeaderState, "kind" | "returnsToSubagentList" | "backAriaLabel">): string {
  if (typeof state.backAriaLabel === "string" && state.backAriaLabel.trim()) {
    return state.backAriaLabel.trim();
  }
  return state.kind === "subagent" && state.returnsToSubagentList === true ? "返回子智能体列表" : "返回主会话";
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
    const channelRows = channels.map(ch => {
      const label =
        ch.status === "online" && typeof ch.rttMs === "number" && Number.isFinite(ch.rttMs)
          ? `${Math.round(ch.rttMs)}ms`
          : ch.status === "unavailable"
            ? "中断"
            : "…";
      const routeTone = ch.status === "online" ? "text-success" : ch.status === "unavailable" ? "text-danger" : "text-muted";
      return {
        key: ch.origin || ch.name,
        name: ch.name,
        status: ch.status,
        text: `${ch.name} ${label}`,
        routeTone,
      };
    });
    const dualAriaLabel = `${channelRows.map(row => row.text).join("；")}。${connectionRttDescription}`;
    return (
      <Tooltip content={connectionRttDescription} delay={300}>
        <button
          id="connection-state"
          type="button"
          data-slot="connection-state"
          data-mode="multi-channel"
          data-probing={state.probing ? "true" : "false"}
          aria-label={dualAriaLabel}
          onClick={handleClick}
          className={cn(
            // 对齐旧基线 layout.css:330-344 与 v0.1.3 还原（UIP-0017 / UIP-0018 / UIP-0019，style.css:471,2754,2759 & connection-state.js:146）：
            // 无圆点纯文本指示，圆角 8px、四边 padding 0px、aria-label 使用中文句号「。」分隔（桌面与手机共用）。
            "connection-state dual-channel elves-focus-ring inline-flex min-h-8 shrink-0 cursor-pointer flex-col items-end justify-center gap-0.5 rounded-[8px] border-0 bg-transparent p-0 text-[0.71429rem] leading-[1.2] transition-opacity hover:opacity-85 max-[760px]:min-h-10 max-[760px]:text-[0.64286rem]",
            className,
          )}
        >
          {channelRows.map(row => (
            <span
              key={row.key}
              data-channel-name={row.name}
              data-channel-status={row.status}
              className={cn("connection-route block whitespace-nowrap tabular-nums", row.routeTone)}
            >
              {row.text}
            </span>
          ))}
        </button>
      </Tooltip>
    );
  }

  // 对齐旧基线 layout.css:90,330-336：单通道去圆点，在线用 --green（text-success）、中断用 --danger（text-danger）、探测/重连用 --muted（text-muted）。
  // 按 v0.1.3 基线还原（UIP-0017 / UIP-0018 / UIP-0019，style.css:471,2754,2759 & connection-state.js:146）：
  // 按钮圆角 8px、上下内边距 0px（p-0）、aria-label 以中文句号「。」连接延迟与说明（桌面与手机共用）。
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
        aria-label={`${single.text}。${connectionRttDescription}`}
        onClick={handleClick}
        className={cn(
          "connection-state elves-focus-ring inline-flex min-h-8 shrink-0 cursor-pointer items-center justify-end rounded-[8px] border-0 bg-transparent p-0 text-[0.71429rem] leading-[1.2] whitespace-nowrap tabular-nums transition-opacity hover:opacity-85 max-[760px]:min-h-10 max-[760px]:max-w-[80px] max-[760px]:text-right max-[760px]:text-[0.64286rem] max-[760px]:whitespace-normal",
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

function OpenInFallbackGlyph({ targetId, sizeClass, isWsl }: { readonly targetId: string; readonly sizeClass: string; readonly isWsl?: boolean }) {
  // 对齐 6072e9be6 features/session/open-in.js:53-63,127-138 & features.css:564-575：
  // 无实际程序 PNG 原图时按目标 ID 渲染对应品牌矢量/徽标与语义色，避免统一回退灰阶外链图标。
  if (targetId === "vscode") {
    return (
      <span
        aria-hidden="true"
        className={cn("workspace-open-in-app-icon workspace-open-in-vscode inline-flex shrink-0 items-center justify-center text-[#23a8f2]", sizeClass)}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className="block size-full">
          <path d="M17.25 2.8 7.57 11.6 3.4 8.43 1.5 9.5v5l1.9 1.08 4.17-3.18 9.68 8.8L22.5 19V5l-5.25-2.2Zm-.2 5.08v8.24L11.75 12l5.3-4.12Z" />
        </svg>
      </span>
    );
  }
  if (targetId === "defaultApp") {
    return (
      <span
        aria-hidden="true"
        className={cn("workspace-open-in-app-icon workspace-open-in-defaultApp inline-flex shrink-0 items-center justify-center", sizeClass)}
      >
        <svg viewBox="0 0 24 24" fill="none" className="block size-full">
          <rect x="2" y="2" width="20" height="20" rx="5" fill="#f5f5f5" />
          <path d="M6 9a1.5 1.5 0 0 1 1.5-1.5h3L12 9h4.5a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 16.5 17h-9A1.5 1.5 0 0 1 6 15.5Z" fill="#eeb23e" />
          <path d="M8 11h8v4H8z" fill="#287acb" />
          <path d="M6 13.5h4l1 1.5h2l1-1.5h4v2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 15.5Z" fill="#f7c454" />
        </svg>
      </span>
    );
  }
  if (targetId === "visualStudio") {
    return (
      <span
        aria-hidden="true"
        className={cn("workspace-open-in-app-icon workspace-open-in-visualStudio inline-flex shrink-0 items-center justify-center text-[#b587e6]", sizeClass)}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className="block size-full">
          <path d="m17.34 2.5-8.8 6.7-4.42-3.42L1.5 7.1v9.8l2.62 1.32 4.42-3.42 8.8 6.7 5.16-2.06V4.56L17.34 2.5ZM4.65 9.35 7.7 12l-3.05 2.65v-5.3Zm12.5-1.82v8.94L11.28 12l5.87-4.47Z" />
        </svg>
      </span>
    );
  }
  if (targetId === "githubDesktop") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "workspace-open-in-app-icon workspace-open-in-githubDesktop inline-flex shrink-0 items-center justify-center text-[#7650a1] dark:text-[#c6b0ef]",
          sizeClass,
        )}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className="block size-full">
          <path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.86c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.52 2.34 1.08 2.91.83.09-.64.35-1.08.64-1.33-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.26-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02A9.6 9.6 0 0 1 12 6.84c.85 0 1.71.11 2.51.34 1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.38.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.69-4.57 4.94.36.31.68.92.68 1.85v2.74c0 .27.18.58.69.48A10 10 0 0 0 12 2Z" />
        </svg>
      </span>
    );
  }
  if (targetId === "fileManager" || targetId === "explorer") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "workspace-open-in-app-icon workspace-open-in-fileManager inline-flex shrink-0 items-center justify-center text-[#b77c13] dark:text-[#efc15c]",
          sizeClass,
        )}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className="block size-full">
          <path d="M2 6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z" />
        </svg>
      </span>
    );
  }
  if (targetId === "sublimeText" || targetId === "sublime") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "workspace-open-in-app-icon workspace-open-in-sublimeText inline-flex shrink-0 items-center justify-center font-['Segoe_UI',sans-serif] leading-none font-extrabold text-[#f8a13d]",
          sizeClass,
        )}
      >
        S
      </span>
    );
  }
  if (targetId === "winc") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "workspace-open-in-app-icon workspace-open-in-winc inline-flex shrink-0 items-center justify-center font-['Segoe_UI',sans-serif] leading-none font-extrabold text-[#3b82f6] dark:text-[#60a5fa]",
          sizeClass,
        )}
      >
        W
      </span>
    );
  }
  if (targetId === "rider" || targetId === "intellij" || targetId === "idea") {
    return (
      <span aria-hidden="true" className={cn("workspace-open-in-app-icon inline-flex shrink-0 items-center justify-center", sizeClass)}>
        <span className="grid size-full place-items-center rounded-[2px] bg-[linear-gradient(135deg,#f2673e,#d94583_55%,#8771e5)] font-['Segoe_UI',sans-serif] text-[0.5em] leading-none font-bold text-white">
          {targetId === "rider" ? "RD" : "IJ"}
        </span>
      </span>
    );
  }
  const fallbackKind = resolveOpenInFallbackIconKind(targetId);
  if (fallbackKind === "codex" || fallbackKind === "claude" || fallbackKind === "antigravity") {
    const cliColor = fallbackKind === "claude" ? "text-[#d97757]" : fallbackKind === "antigravity" ? "text-[#3186ff]" : "text-fg dark:text-white";
    return <InstanceBackendIcon backend={fallbackKind} isWsl={isWsl} className={cn(sizeClass, cliColor)} />;
  }
  const terminalColor = targetId === "gitBash" ? "text-[#ee7054]" : targetId === "cmder" ? "text-[#377332] dark:text-[#a3cda0]" : undefined;
  return <Icon name={fallbackKind} className={cn(sizeClass, terminalColor)} />;
}

function OpenInTargetIcon({
  target,
  sizeClass,
  explorerIconFallback,
  isWsl,
}: {
  readonly target: OpenInTargetItem;
  readonly sizeClass: string;
  readonly explorerIconFallback?: string | null;
  readonly isWsl?: boolean;
}) {
  const rawIcon = target.iconData ?? target.icon ?? (target.target === "fileManager" || target.target === "explorer" ? explorerIconFallback : null);
  const pngSrc = resolveOpenInNativeIcon(rawIcon);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (pngSrc && failedSrc !== pngSrc) {
    return (
      <img src={pngSrc} alt="" aria-hidden="true" onError={() => setFailedSrc(pngSrc)} className={cn(sizeClass, "shrink-0 rounded-[2px] object-contain")} />
    );
  }
  return <OpenInFallbackGlyph targetId={target.target} sizeClass={sizeClass} isWsl={isWsl} />;
}

/**
 * 渲染 Open in 菜单/按钮图标（优先原生 PNG 原图，失败回退品牌/通用图标，菜单内统一 1em 随字号缩放）。
 * 供顶栏 WorkspaceOpenInControl 与侧栏/文件右键「打开方式 >」二级子菜单共同复用，避免重复图标映射逻辑。
 */
export function renderOpenInTargetIcon(target: OpenInTargetItem, sizeClass = "size-[1em]", explorerIconFallback?: string | null, isWsl?: boolean): ReactNode {
  // 用户要求顶部 Open in 下拉菜单图标按公共菜单规范使用 1em（随字号缩放），
  // 与右键“打开方式”子菜单一致通过公共菜单附加图标，不得手工绕过。
  return <OpenInTargetIcon target={target} sizeClass={sizeClass} explorerIconFallback={explorerIconFallback} isWsl={isWsl} />;
}

function openInPreferenceStorageKey(scope: string, root: string): string {
  return `elves-open-in-v1:${JSON.stringify([scope || "local", root])}`;
}

function readStoredOpenInPreference(scope: string, root: string): string | null {
  if (!root || typeof window === "undefined") return null;
  try {
    const val = window.localStorage.getItem(openInPreferenceStorageKey(scope, root));
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

// 按 6072e9be6 恢复（LP-0676）：旧位置 assets/harness/features/session/open-in.js:317-321，
// 保存首选打开方式失败时不得用空 catch 吞错，必须提示「应用启动请求已提交，但首选打开方式未能保存。」。
export function persistWorkspaceOpenInPreference(scope: string, root: string, targetId: string, onNoticeError?: (message: string) => void): boolean {
  if (!root || !targetId || typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(openInPreferenceStorageKey(scope, root), targetId);
    return true;
  } catch {
    onNoticeError?.("应用启动请求已提交，但首选打开方式未能保存。");
    return false;
  }
}

interface OpenInFetchedTargets {
  readonly root: string;
  readonly targets: readonly OpenInTargetItem[];
}

interface PendingOpenInCliDialog {
  readonly target: OpenInTargetItem;
  readonly title: string;
  readonly message: string;
  readonly contextKey: string;
  readonly authScope: string;
}

interface OpenInIdentitySnapshot {
  readonly threadContextKey: string;
  readonly authScope: string;
  readonly visible: boolean;
}

function normalizeFetchedOpenInTargets(res: unknown, fallbackRoot: string): OpenInFetchedTargets {
  if (Array.isArray(res)) {
    return { root: fallbackRoot, targets: res };
  }
  if (res && typeof res === "object" && Array.isArray((res as { targets?: unknown }).targets)) {
    return {
      root: (res as { root?: string }).root || fallbackRoot,
      targets: (res as { targets: readonly OpenInTargetItem[] }).targets,
    };
  }
  return { root: fallbackRoot, targets: [] as readonly OpenInTargetItem[] };
}

function resolvePrimaryOpenInTarget(filteredTargets: readonly OpenInTargetItem[], preferredId: string | null): OpenInTargetItem | null {
  if (filteredTargets.length === 0) return null;
  if (preferredId) {
    const matched = filteredTargets.find(item => item.target === preferredId);
    if (matched) return matched;
  }
  return filteredTargets.find(item => item.preferred || item.isDefault) ?? filteredTargets[0] ?? null;
}

async function loadWorkspaceOpenInTargets(params: {
  readonly fetcher: WorkspaceOpenInState["onFetchTargets"] | undefined;
  readonly fallbackTargets: readonly OpenInTargetItem[] | undefined;
  readonly fallbackRoot: string;
  readonly preferredTargetId: string | null | undefined;
  readonly authScope: string;
  readonly activeFetchAbortRef: { current: AbortController | null };
  readonly cancelActiveFetch: () => void;
  readonly stateRef: { readonly current: WorkspaceOpenInState };
  readonly setFetchLoading: (value: boolean) => void;
  readonly setFetchError: (value: string | null) => void;
  readonly setFetchedResult: (value: OpenInFetchedTargets | null) => void;
  readonly setPreferredId: (value: string | null) => void;
  readonly signal?: AbortSignal;
  readonly opts?: { readonly force?: boolean; readonly notifyError?: boolean; readonly rethrow?: boolean };
}): Promise<OpenInFetchedTargets | null> {
  const {
    fetcher,
    fallbackTargets,
    fallbackRoot,
    preferredTargetId,
    authScope,
    activeFetchAbortRef,
    cancelActiveFetch,
    stateRef,
    setFetchLoading,
    setFetchError,
    setFetchedResult,
    setPreferredId,
    signal,
    opts,
  } = params;
  if (!fetcher) return fallbackTargets ? { root: fallbackRoot, targets: fallbackTargets } : null;
  cancelActiveFetch();
  const ownController = typeof AbortController === "function" ? new AbortController() : null;
  activeFetchAbortRef.current = ownController;
  const onExternalAbort = () => ownController?.abort();
  if (signal?.aborted) ownController?.abort();
  else signal?.addEventListener?.("abort", onExternalAbort, { once: true });
  const effectiveSignal = ownController?.signal ?? signal;
  setFetchLoading(true);
  setFetchError(null);
  try {
    const res = await Promise.resolve(fetcher(effectiveSignal, opts));
    if (effectiveSignal?.aborted) return null;
    const normalized = normalizeFetchedOpenInTargets(res, fallbackRoot);
    setFetchedResult(normalized);
    if (normalized.root && preferredTargetId === undefined) {
      setPreferredId(readStoredOpenInPreference(authScope, normalized.root));
    }
    return normalized;
  } catch (err) {
    if (effectiveSignal?.aborted || (err instanceof Error && err.name === "AbortError")) return null;
    const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "无法读取工作区应用";
    // 按 6072e9be6 恢复（LP-0677）：加载失败时清空过期目标列表，使菜单立即展示「重新加载应用列表」重试项。
    setFetchedResult(null);
    setFetchError(msg);
    // 按 6072e9be6 恢复（LP-0677）：旧位置 assets/harness/features/session/open-in.js:488-494，主动展开菜单/重试失败时弹出 toast。
    if (opts?.notifyError) {
      stateRef.current.onNoticeError?.(msg);
    }
    if (opts?.rethrow) throw new Error(msg);
    return null;
  } finally {
    signal?.removeEventListener?.("abort", onExternalAbort);
    if (ownController && activeFetchAbortRef.current === ownController) {
      activeFetchAbortRef.current = null;
    }
    if (!effectiveSignal?.aborted) setFetchLoading(false);
  }
}

async function executeWorkspaceOpenInTarget(params: {
  readonly target: OpenInTargetItem;
  readonly releaseElvesOwnership: boolean;
  readonly state: WorkspaceOpenInState;
  readonly activeRoot: string;
  readonly authScope: string;
  readonly setPreferredId: (value: string | null) => void;
}): Promise<void> {
  const { target, releaseElvesOwnership, state, activeRoot, authScope, setPreferredId } = params;
  try {
    const res = await state.onOpenTarget?.(target, { releaseElvesOwnership });
    if (res && typeof res === "object") {
      const normalized = normalizeOpenInLaunchResult(res);
      if (!normalized.ok && normalized.error) {
        state.onNoticeError?.(normalized.error);
        return;
      }
      const nextPref = normalized.preferredTarget || target.target;
      const openedRoot = typeof (res as { root?: unknown }).root === "string" && (res as { root: string }).root ? (res as { root: string }).root : activeRoot;
      setPreferredId(nextPref);
      if (openedRoot) persistWorkspaceOpenInPreference(authScope, openedRoot, nextPref, state.onNoticeError);
    } else {
      setPreferredId(target.target);
      if (activeRoot) persistWorkspaceOpenInPreference(authScope, activeRoot, target.target, state.onNoticeError);
    }
  } catch (error) {
    const msg = error instanceof Error && error.message.trim() ? error.message.trim() : String(error || "无法打开工作区");
    state.onNoticeError?.(msg);
  }
}

// 按 6072e9be6 恢复（LP-0196 / LP-0677）：旧位置 assets/harness/features/session/open-in.js:496-516,797-808；
// 点击首选主按钮或菜单任一应用前均设 opening 防连点并强刷最新可用列表，复核上下文与目标可用性后再裁决或派发。
async function activateWorkspaceOpenInTarget(params: {
  readonly target: OpenInTargetItem | null;
  readonly openingRef: { current: boolean };
  readonly threadContextKey: string;
  readonly authScope: string;
  readonly latestIdentityRef: { readonly current: OpenInIdentitySnapshot };
  readonly fetchTargetsRef: { readonly current: WorkspaceOpenInState["onFetchTargets"] };
  readonly loadTargetsNow: (
    signal?: AbortSignal,
    opts?: { readonly force?: boolean; readonly notifyError?: boolean; readonly rethrow?: boolean },
  ) => Promise<OpenInFetchedTargets | null>;
  readonly filteredTargets: readonly OpenInTargetItem[];
  readonly activeRoot: string;
  readonly effectiveThread: OpenInThreadMetadata | null;
  readonly preferredId: string | null;
  readonly state: WorkspaceOpenInState;
  readonly setOpening: (value: boolean) => void;
  readonly setMenuOpen: (value: boolean) => void;
  readonly setPendingCliDialog: (value: PendingOpenInCliDialog | null) => void;
  readonly executeOpenTarget: (target: OpenInTargetItem, releaseElvesOwnership?: boolean) => Promise<void>;
}): Promise<void> {
  const {
    target,
    openingRef,
    threadContextKey,
    authScope,
    latestIdentityRef,
    fetchTargetsRef,
    loadTargetsNow,
    filteredTargets,
    activeRoot,
    effectiveThread,
    preferredId,
    state,
    setOpening,
    setMenuOpen,
    setPendingCliDialog,
    executeOpenTarget,
  } = params;
  if (openingRef.current) return;
  const startContextKey = threadContextKey;
  const startAuthScope = authScope;
  const isStillSameContext = () =>
    latestIdentityRef.current.visible &&
    latestIdentityRef.current.threadContextKey === startContextKey &&
    latestIdentityRef.current.authScope === startAuthScope;
  if (!isStillSameContext()) return;

  openingRef.current = true;
  setOpening(true);
  setMenuOpen(false);
  try {
    let latestTargets: readonly OpenInTargetItem[] = filteredTargets;
    let latestRoot = activeRoot;
    if (fetchTargetsRef.current) {
      const fresh = await loadTargetsNow(undefined, { force: true, rethrow: true });
      if (!isStillSameContext() || !fresh) return;
      latestRoot = fresh.root || latestRoot;
      latestTargets = filterOpenInTargetsForInstance(fresh.targets, {
        backend: effectiveThread?.backend,
        instanceId: effectiveThread?.instanceId,
        wslDistribution: effectiveThread?.wslDistribution,
      });
    }

    let effectiveTarget: OpenInTargetItem | null = null;
    if (target) {
      effectiveTarget = latestTargets.find(item => item.target === target.target) ?? null;
      if (!effectiveTarget) {
        state.onNoticeError?.("该应用已不可用，请重新选择打开方式。");
        return;
      }
    } else {
      const storedPref =
        state.preferredTargetId !== undefined ? state.preferredTargetId : latestRoot ? readStoredOpenInPreference(authScope, latestRoot) : preferredId;
      effectiveTarget = resolvePrimaryOpenInTarget(latestTargets, storedPref ?? null);
      if (!effectiveTarget) {
        state.onNoticeError?.("未找到可用的打开方式，请重新选择应用。");
        return;
      }
    }

    const decision = resolveOpenInCliOccupancyDecision({
      targetId: effectiveTarget.target,
      targetLabel: effectiveTarget.label,
      occupancy: effectiveTarget.occupancy,
      externalWriter: effectiveThread?.externalWriter ?? null,
      elvesOwnsSession: state.elvesOwnsSession,
      sessionRunning: Boolean(effectiveThread?.running || effectiveThread?.hasActiveTurn || effectiveThread?.status === "running"),
    });
    if (decision.kind === "blocked_external" || decision.kind === "blocked_running") {
      state.onNoticeError?.(decision.message);
      return;
    }
    if (decision.kind === "confirm_release") {
      setPendingCliDialog({
        target: effectiveTarget,
        title: decision.title,
        message: decision.message,
        contextKey: startContextKey,
        authScope: startAuthScope,
      });
      return;
    }
    await executeOpenTarget(effectiveTarget, false);
  } catch (error) {
    if (isStillSameContext() && !(error instanceof Error && error.name === "AbortError")) {
      const msg = error instanceof Error && error.message.trim() ? error.message.trim() : "无法打开工作区";
      state.onNoticeError?.(msg);
    }
  } finally {
    openingRef.current = false;
    setOpening(false);
  }
}

async function confirmReleaseWorkspaceOpenInCli(params: {
  readonly pendingCliDialog: PendingOpenInCliDialog | null;
  readonly latestIdentityRef: { readonly current: OpenInIdentitySnapshot };
  readonly setPendingCliDialog: (value: PendingOpenInCliDialog | null) => void;
  readonly setReleasingCli: (value: boolean) => void;
  readonly executeOpenTarget: (target: OpenInTargetItem, releaseElvesOwnership?: boolean) => Promise<void>;
}): Promise<void> {
  const { pendingCliDialog, latestIdentityRef, setPendingCliDialog, setReleasingCli, executeOpenTarget } = params;
  if (!pendingCliDialog) return;
  const dialog = pendingCliDialog;
  if (
    !latestIdentityRef.current.visible ||
    latestIdentityRef.current.threadContextKey !== dialog.contextKey ||
    latestIdentityRef.current.authScope !== dialog.authScope
  ) {
    setPendingCliDialog(null);
    return;
  }
  setReleasingCli(true);
  try {
    await executeOpenTarget(dialog.target, true);
    setPendingCliDialog(null);
  } finally {
    setReleasingCli(false);
  }
}

function WorkspaceOpenInSplitGroup({
  groupRef,
  className,
  menuPos,
  primaryTitle,
  primaryAriaLabel,
  primaryTarget,
  opening,
  fetchLoading,
  fetchError,
  filteredTargets,
  explorerIconFallback,
  effectiveIsWsl,
  menuOpen,
  onPrimaryClick,
  onSelectTarget,
  onRetryLoad,
  onMenuOpenChange,
}: {
  readonly groupRef: { current: HTMLDivElement | null };
  readonly className?: string;
  readonly menuPos: { readonly left: number; readonly top: number } | null;
  readonly primaryTitle: string;
  readonly primaryAriaLabel: string;
  readonly primaryTarget: OpenInTargetItem | null;
  readonly opening: boolean;
  readonly fetchLoading: boolean;
  readonly fetchError: string | null;
  readonly filteredTargets: readonly OpenInTargetItem[];
  readonly explorerIconFallback?: string | null;
  readonly effectiveIsWsl: boolean;
  readonly menuOpen: boolean;
  readonly onPrimaryClick: () => void | Promise<unknown>;
  readonly onSelectTarget: (target: OpenInTargetItem) => void | Promise<unknown>;
  readonly onRetryLoad: () => void;
  readonly onMenuOpenChange: (nextOpen: boolean) => void;
}) {
  const menuItems: PopoverMenuItem[] =
    filteredTargets.length > 0
      ? filteredTargets.map(target => ({
          id: `open-in-${target.target}`,
          label: target.label,
          icon: renderOpenInTargetIcon(target, "size-[1em]", explorerIconFallback, effectiveIsWsl),
          disabled: target.disabled === true,
          onSelect: () => onSelectTarget(target),
        }))
      : fetchLoading
        ? [{ id: "open-in-loading", label: "正在加载可用应用…", disabled: true }]
        : fetchError
          ? [
              {
                id: "open-in-retry",
                label: "重新加载应用列表",
                icon: <Icon name="refresh" className="size-[1em] text-muted" />,
                onSelect: onRetryLoad,
              },
            ]
          : [{ id: "open-in-empty", label: "未检测到可用应用", disabled: true }];

  return (
    /* 按 v0.1.3 基线还原（UIP-0020，open-in.js:272）：Open in 拆分按钮组外层容器补齐 role="group" 与 aria-label="打开工作区"。 */
    <div
      ref={groupRef}
      role="group"
      aria-label="打开工作区"
      data-slot="workspace-open-in"
      data-menu-left={menuPos ? String(Math.round(menuPos.left)) : undefined}
      className={cn(
        "workspace-open-in inline-flex h-[28px] shrink-0 items-center gap-0 overflow-hidden rounded-[7px] border border-transparent bg-[color-mix(in_oklab,var(--text)_5%,transparent)] text-fg",
        className,
      )}
    >
      <Tooltip content={primaryTitle} delay={300}>
        <button
          type="button"
          data-action="open-in-primary"
          title={primaryTitle}
          aria-label={primaryAriaLabel}
          aria-busy={opening ? "true" : "false"}
          disabled={opening || (!primaryTarget && fetchLoading)}
          onClick={onPrimaryClick}
          className="workspace-open-in-primary elves-focus-ring inline-grid h-[26px] w-[30px] shrink-0 cursor-pointer place-items-center border-0 bg-transparent p-0 text-inherit transition-colors hover:enabled:bg-[color-mix(in_oklab,var(--text)_10%,transparent)] disabled:cursor-not-allowed disabled:opacity-50"
        >
          {primaryTarget ? (
            renderOpenInTargetIcon(primaryTarget, "size-[14px] text-[14px]", explorerIconFallback, effectiveIsWsl)
          ) : (
            <Icon name="externalLink" className="size-[14px]" />
          )}
        </button>
      </Tooltip>

      {/* 按 v0.1.3 基线还原（UIP-0022，baseline-src features/session/open-in.js:274 & ui/popup.js:229-245）：Open in 菜单显式声明无障碍名称「选择打开方式」并仅暴露单层 role="menu"。 */}
      <PopoverMenu
        open={menuOpen}
        onOpenChange={onMenuOpenChange}
        align="end"
        side="bottom"
        sideOffset={6}
        searchMode="off"
        menuWidth={OPEN_IN_SUBMENU_WIDTH}
        popupAutoWidth={false}
        menuLabel="选择打开方式"
        className="workspace-open-in-menu"
        items={menuItems}
        emptyText="未检测到可用应用"
        trigger={
          <button
            type="button"
            data-action="open-in-menu"
            aria-label="选择打开方式"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={opening}
            className="workspace-open-in-arrow elves-focus-ring inline-grid h-[26px] w-[14px] shrink-0 cursor-pointer place-items-center border-0 border-l border-[color-mix(in_srgb,var(--line)_48%,transparent)] bg-transparent p-0 text-inherit transition-colors hover:enabled:bg-[color-mix(in_oklab,var(--text)_10%,transparent)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {/* 对齐 6072e9be6 features.css:555-557：Open in 下拉箭头固定 10px 并按 2.24 补偿描边，展开时旋转 180°。 */}
            <Icon
              name="chevronDown"
              size={10}
              strokeWidth={2.24}
              className={cn("transition-transform duration-120 ease-out motion-reduce:transition-none", menuOpen && "rotate-180")}
            />
          </button>
        }
      />
    </div>
  );
}

function useWorkspaceOpenInLifecycle(params: {
  readonly visible: boolean;
  readonly state: WorkspaceOpenInState;
  readonly effectiveThreadId: string | undefined;
  readonly threadContextKey: string;
  readonly authScope: string;
  readonly activeRoot: string;
  readonly menuOpen: boolean;
  readonly stateRef: { current: WorkspaceOpenInState };
  readonly fetchTargetsRef: { current: WorkspaceOpenInState["onFetchTargets"] };
  readonly latestIdentityRef: { current: OpenInIdentitySnapshot };
  readonly loadTargetsNowRef: {
    current: (
      signal?: AbortSignal,
      opts?: { readonly force?: boolean; readonly notifyError?: boolean; readonly rethrow?: boolean },
    ) => Promise<OpenInFetchedTargets | null>;
  };
  readonly loadTargetsNow: (
    signal?: AbortSignal,
    opts?: { readonly force?: boolean; readonly notifyError?: boolean; readonly rethrow?: boolean },
  ) => Promise<OpenInFetchedTargets | null>;
  readonly syncLeftAlignedPosition: () => void;
  readonly cancelActiveFetch: () => void;
  readonly setPreferredId: (value: string | null) => void;
  readonly setPendingCliDialog: (updater: (prev: PendingOpenInCliDialog | null) => PendingOpenInCliDialog | null) => void;
  readonly setFetchedResult: (value: OpenInFetchedTargets | null) => void;
  readonly setFetchError: (value: string | null) => void;
  readonly setFetchLoading: (value: boolean) => void;
  readonly setMenuOpen: (value: boolean) => void;
}): void {
  const {
    visible,
    state,
    effectiveThreadId,
    threadContextKey,
    authScope,
    activeRoot,
    menuOpen,
    stateRef,
    fetchTargetsRef,
    latestIdentityRef,
    loadTargetsNowRef,
    loadTargetsNow,
    syncLeftAlignedPosition,
    cancelActiveFetch,
    setPreferredId,
    setPendingCliDialog,
    setFetchedResult,
    setFetchError,
    setFetchLoading,
    setMenuOpen,
  } = params;

  useLayoutEffect(() => {
    stateRef.current = state;
    fetchTargetsRef.current = state.onFetchTargets;
    latestIdentityRef.current = { threadContextKey, authScope, visible };
    loadTargetsNowRef.current = loadTargetsNow;
  });

  useEffect(() => {
    if (state.preferredTargetId !== undefined) {
      setPreferredId(state.preferredTargetId ?? null);
      return;
    }
    if (activeRoot) {
      setPreferredId(readStoredOpenInPreference(authScope, activeRoot));
    }
  }, [activeRoot, authScope, setPreferredId, state.preferredTargetId]);

  // 按 6072e9be6 恢复（LP-0196）：会话、授权域或可见能力变化时立即关闭过期的 CLI 占用确认弹窗。
  useEffect(() => {
    setPendingCliDialog(prev => (prev && (prev.contextKey !== threadContextKey || prev.authScope !== authScope || !visible) ? null : prev));
  }, [authScope, setPendingCliDialog, threadContextKey, visible]);

  // 当宿主仅传 onFetchTargets 而未预传 targets 时，按会话上下文静默预拉可用打开目标；加载中保留上次可用图标避免切换会话时按钮闪隐。
  // 按 6072e9be6 恢复（LP-0677）：仅在 visible / threadContextKey / state.targets 变化时重拉，避免父级重渲染误中止启动前强刷。
  useEffect(() => {
    if (!visible || state.targets !== undefined || !fetchTargetsRef.current) {
      if (!visible) {
        setFetchedResult(null);
        setFetchError(null);
        setFetchLoading(false);
      }
      return;
    }
    const controller = new AbortController();
    // 阶段 2-3：冷切主会话首屏期间延后预拉打开目标，待正文落位后再发请求。
    const cancelDeferred = runAfterMainFirstReveal(effectiveThreadId, () => {
      if (!controller.signal.aborted) {
        void loadTargetsNowRef.current(controller.signal);
      }
    });
    return () => {
      cancelDeferred();
      controller.abort();
    };
  }, [effectiveThreadId, fetchTargetsRef, loadTargetsNowRef, setFetchError, setFetchLoading, setFetchedResult, state.targets, threadContextKey, visible]);

  useEffect(() => {
    if (!menuOpen) return;
    syncLeftAlignedPosition();
    if (typeof window === "undefined") return;
    const handleResize = () => syncLeftAlignedPosition();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [menuOpen, syncLeftAlignedPosition]);

  // 按 6072e9be6 恢复（LP-0677）：旧位置 assets/harness/features/session/open-in.js:543-552，
  // 监听 window.blur 自动关菜单，监听 document.visibilitychange 在页面隐藏时关菜单并取消在途应用列表读取。
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const handleBlur = () => setMenuOpen(false);
    const handleVisibility = () => {
      if (document.hidden) {
        setMenuOpen(false);
        cancelActiveFetch();
      }
    };
    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibility);
      cancelActiveFetch();
    };
  }, [cancelActiveFetch, setMenuOpen]);
}

/**
 * 顶栏 Open in 拆分按钮组（位于会话菜单左侧）。
 * 用户要求独立客户端在会话菜单左侧沿用 6072e9be6 Open in：28px 高、30px 纯图标主按钮（14px 图标）+ 14px 箭头按钮（10px 箭头、2.24 描边、展开旋转 180°），
 * 两端 1px 透明边框合计宽 46px；下拉菜单固定 178px 向左展开，仅放应用列表不加顶标题。
 */
export function WorkspaceOpenInControl({ state, className }: { state: WorkspaceOpenInState; className?: string }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [fetchedResult, setFetchedResult] = useState<OpenInFetchedTargets | null>(null);
  const [fetchLoading, setFetchLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [preferredId, setPreferredId] = useState<string | null>(state.preferredTargetId ?? null);
  const [pendingCliDialog, setPendingCliDialog] = useState<PendingOpenInCliDialog | null>(null);
  const [releasingCli, setReleasingCli] = useState(false);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const activeFetchAbortRef = useRef<AbortController | null>(null);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const authScope = state.authScope || "local";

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
  const activeRoot = fetchedResult?.root || effectiveThread?.cwd || "";
  const threadContextKey = effectiveThread ? `${effectiveThread.id}::${effectiveThread.cwd ?? ""}::${effectiveThread.instanceId ?? ""}` : "";

  const stateRef = useRef(state);
  const fetchTargetsRef = useRef(state.onFetchTargets);
  const latestIdentityRef = useRef<OpenInIdentitySnapshot>({ threadContextKey, authScope, visible });

  const cancelActiveFetch = useCallback(() => {
    activeFetchAbortRef.current?.abort();
    activeFetchAbortRef.current = null;
  }, []);

  const loadTargetsNow = useCallback(
    (signal?: AbortSignal, opts?: { readonly force?: boolean; readonly notifyError?: boolean; readonly rethrow?: boolean }) =>
      loadWorkspaceOpenInTargets({
        fetcher: fetchTargetsRef.current,
        fallbackTargets: state.targets,
        fallbackRoot: effectiveThread?.cwd || "",
        preferredTargetId: state.preferredTargetId,
        authScope,
        activeFetchAbortRef,
        cancelActiveFetch,
        stateRef,
        setFetchLoading,
        setFetchError,
        setFetchedResult,
        setPreferredId,
        signal,
        opts,
      }),
    // 按 6072e9be6 恢复（LP-0677）：通过 stateRef 读取宿主回调，避免父级内联 state 对象重渲染触发预拉 useEffect 误中止启动前强刷。
    [authScope, cancelActiveFetch, effectiveThread?.cwd, state.preferredTargetId, state.targets],
  );

  const loadTargetsNowRef = useRef(loadTargetsNow);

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

  useWorkspaceOpenInLifecycle({
    visible,
    state,
    effectiveThreadId: effectiveThread?.id,
    threadContextKey,
    authScope,
    activeRoot,
    menuOpen,
    stateRef,
    fetchTargetsRef,
    latestIdentityRef,
    loadTargetsNowRef,
    loadTargetsNow,
    syncLeftAlignedPosition,
    cancelActiveFetch,
    setPreferredId,
    setPendingCliDialog,
    setFetchedResult,
    setFetchError,
    setFetchLoading,
    setMenuOpen,
  });

  const rawTargets = fetchedResult?.targets ?? state.targets ?? [];
  const filteredTargets = useMemo(
    () =>
      filterOpenInTargetsForInstance(rawTargets, {
        backend: effectiveThread?.backend,
        instanceId: effectiveThread?.instanceId,
        wslDistribution: effectiveThread?.wslDistribution,
      }),
    [effectiveThread?.backend, effectiveThread?.instanceId, effectiveThread?.wslDistribution, rawTargets],
  );

  const primaryTarget = useMemo(() => resolvePrimaryOpenInTarget(filteredTargets, preferredId), [filteredTargets, preferredId]);

  const executeOpenTarget = useCallback(
    (target: OpenInTargetItem, releaseElvesOwnership = false) =>
      executeWorkspaceOpenInTarget({ target, releaseElvesOwnership, state, activeRoot, authScope, setPreferredId }),
    [activeRoot, authScope, state],
  );

  const handleActivateTarget = useCallback(
    (target: OpenInTargetItem | null) =>
      activateWorkspaceOpenInTarget({
        target,
        openingRef,
        threadContextKey,
        authScope,
        latestIdentityRef,
        fetchTargetsRef,
        loadTargetsNow,
        filteredTargets,
        activeRoot,
        effectiveThread,
        preferredId,
        state,
        setOpening,
        setMenuOpen,
        setPendingCliDialog,
        executeOpenTarget,
      }),
    [activeRoot, authScope, effectiveThread, executeOpenTarget, filteredTargets, loadTargetsNow, preferredId, state, threadContextKey],
  );

  const handleToggleMenu = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && openingRef.current) return;
      setMenuOpen(nextOpen);
      if (nextOpen) {
        syncLeftAlignedPosition();
        if (fetchTargetsRef.current) {
          void loadTargetsNow(undefined, { force: true, notifyError: true });
        }
      }
    },
    [loadTargetsNow, syncLeftAlignedPosition],
  );

  // 用户要求：当无 workspaceOpenIn 能力，或服务端已确认可用打开方式为空且未发生加载错误时隐藏 Open in 按钮组；
  // 切换会话加载中或加载失败时保持按钮可见，允许用户打开下拉重试，避免切会话先隐后显闪动。
  if (!visible) return null;
  if (filteredTargets.length === 0 && !fetchLoading && !fetchError) return null;

  // 用户要求去掉弹出菜单顶部的 Open in 描述：只展示应用列表，保留按钮的无障碍名称。（LP-0677 按 6072e9be6 恢复）
  const primaryAriaLabel = primaryTarget?.label ? `用 ${primaryTarget.label} 打开工作区` : "用首选应用打开工作区";
  const primaryTitle = primaryTarget?.label ? primaryAriaLabel : fetchError || primaryAriaLabel;
  const effectiveIsWsl = isWslExecutionInstance(effectiveThread?.instanceId, effectiveThread?.wslDistribution);

  const menuItemsRetry = () => void loadTargetsNow(undefined, { force: true, notifyError: true });

  return (
    <>
      <WorkspaceOpenInSplitGroup
        groupRef={groupRef}
        className={className}
        menuPos={menuPos}
        primaryTitle={primaryTitle}
        primaryAriaLabel={primaryAriaLabel}
        primaryTarget={primaryTarget}
        opening={opening}
        fetchLoading={fetchLoading}
        fetchError={fetchError}
        filteredTargets={filteredTargets}
        explorerIconFallback={state.explorerIconFallback}
        effectiveIsWsl={effectiveIsWsl}
        menuOpen={menuOpen}
        onPrimaryClick={() => {
          if (primaryTarget) return handleActivateTarget(null);
          handleToggleMenu(true);
        }}
        onSelectTarget={target => handleActivateTarget(target)}
        onRetryLoad={menuItemsRetry}
        onMenuOpenChange={handleToggleMenu}
      />

      <ConfirmDialog
        open={Boolean(pendingCliDialog)}
        onOpenChange={next => {
          if (!next) setPendingCliDialog(null);
        }}
        title={pendingCliDialog?.title ?? "在终端中打开当前会话"}
        description={pendingCliDialog?.message ?? "当前会话正由 Elves 持有。确认后将先关闭当前会话占用，再在终端中打开同一个会话。"}
        confirmLabel="关闭占用并打开"
        cancelLabel="取消"
        confirmLoading={releasingCli}
        onConfirm={() =>
          confirmReleaseWorkspaceOpenInCli({
            pendingCliDialog,
            latestIdentityRef,
            setPendingCliDialog,
            setReleasingCli,
            executeOpenTarget,
          })
        }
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
  sessionMenuNode,
  onOpenReaderFiles,
  onOpenReaderChanges,
  readerOpen,
  showReaderToggle,
  showEmptyTrigger = false,
  onToggleReader,
}: {
  state?: WorkspaceSessionToolsState;
  /** 对齐基线 session-menu.js：接入完整 SideSessionMenu 时直接替代兜底 PopoverMenu */
  sessionMenuNode?: ReactNode;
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

    if (state?.onOpenBackgroundTasks) {
      // 用户要求会话菜单顶部固定包含「后台任务」入口（对齐 docs/product-standards/sessions/conversation.md#后台任务展示 与 SideSessionMenu.tsx），
      // 即使当前无运行中任务也可查看已完成/失败的历史后台任务记录，避免手机端缺失入口。
      const bgCount = state.backgroundTasks?.length ?? 0;
      list.push({
        id: "session-tool-bg-tasks",
        label: bgCount > 0 ? state.backgroundTaskSummary || `后台任务 (${bgCount})` : "后台任务",
        icon: <Icon name={bgCount > 0 ? "terminal" : "clock"} className="size-[1em]" />,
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
  const renderSessionMenu = Boolean(sessionMenuNode && !state?.hidden);
  const renderFallbackTools = !sessionMenuNode && hasToolsTrigger;
  const renderReaderToggle = Boolean(showReaderToggle && onToggleReader);
  // 关联会话整页等场景下菜单与阅读器开关均隐藏时不得输出空 div，避免外层 flex gap-2/gap-3 把 #related-session-back 向左多推 8px/12px。
  if (!renderSessionMenu && !renderFallbackTools && !renderReaderToggle) {
    return null;
  }

  return (
    <div className="flex shrink-0 items-center gap-3 max-[760px]:gap-2" data-slot="workspace-header-tools">
      {renderSessionMenu ? (
        sessionMenuNode
      ) : renderFallbackTools ? (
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
          menuLabel="会话菜单"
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
                // 按 v0.1.3 基线还原（UIP-0009，baseline-src style.css:468,534,2909）：#open-session-tools 常态使用主前景色 var(--text)（暗色 rgb(212,212,212)、浅色 rgb(26,28,31)）、悬停保持透明无灰底（仅展开态 aria-expanded=true 有底色）并沿用基线 0.15s ease 过渡（桌面与手机共用）。
                "elves-focus-ring relative inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border-0 bg-transparent p-0 text-fg active:enabled:opacity-65 aria-[expanded=true]:bg-hover",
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
      {/* 按 v0.1.3 基线还原（UIP-0010，baseline-src style.css:468,534,3055）：收起态阅读器开关按钮常态使用主前景色 var(--text)（暗色 rgb(212,212,212)、浅色 rgb(26,28,31)）。 */}
      {showReaderToggle && onToggleReader ? (
        <Tooltip content={readerOpen ? "隐藏标签页" : "打开标签页"} delay={300}>
          <Button
            type="button"
            variant="plain"
            size="sm"
            iconOnly
            data-action="toggle-reader"
            aria-label={readerOpen ? "隐藏标签页" : "打开标签页"}
            aria-expanded={readerOpen}
            onClick={onToggleReader}
            className="workspace-reader-toggle size-8 shrink-0 border-0 text-fg"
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
 * 按 6072e9be6 恢复（LP-0681）：旧位置 assets/harness/features/session/related.js:176-188。
 */
export function RelatedSessionHeaderExtras({ state }: { state: RelatedSessionHeaderState }) {
  const backAriaLabel = resolveRelatedSessionBackAriaLabel(state);
  return (
    <div data-slot="related-session-header-extras" className="flex shrink-0 items-center gap-1.5">
      {/* 用户要求（2026-12-20）并按 6072e9be6 基线还原（thread-display.js:49-53）：
          仅只读子智能体在关联整页顶栏显示模型与思考深度标签，侧边会话顶栏不展示该标签信息。 */}
      {state.kind === "subagent" && (state.modelLabel || state.effortLabel) ? (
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
      {/* 用户要求（2026-12-24）：双端（PC 与手机/Android）统一移除「只读子智能体」描述文案。 */}
      {state.onBack ? (
        <Button
          id="related-session-back"
          type="button"
          variant="text"
          size="sm"
          disabled={Boolean(state.backPending)}
          aria-label={backAriaLabel}
          onClick={state.onBack}
          className="h-auto min-h-[var(--control-menu-height,36px)] shrink-0 border-0 px-[var(--ui-control-pad-x,10px)] py-0 text-[length:var(--control-font-size-sm,12px)] whitespace-nowrap"
        >
          {/* 对齐 6072e9be6 layout.css:75 & shell.js:161：关联会话返回按钮保持纯文字「返回」无边框，桌面高 36px、手机/触屏高 44px（--control-menu-height），水平内边距跟随 --ui-control-pad-x（5~10px）。 */}
          返回
        </Button>
      ) : null}
    </div>
  );
}
