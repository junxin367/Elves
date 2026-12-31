import { Button, Icon, MOBILE_SCREEN_EXIT_MS, MobileScreen, cn } from "@elves/ui";
import { type ClipboardHtml, copyRichContent, copyText } from "@elves/ui/lib/clipboard";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { type FloatingSelectionQuotePayload, QuoteSelectionToolbar } from "../conversation/QuoteSelectionToolbar";
import {
  type MobileOverlayBaseContext,
  type MobileOverlayCoordinator,
  type MobileOverlayReenterOutcome,
  getActiveMobileOverlayCoordinator,
} from "../runtime/readerController";
import { RemoteBackgroundMirrorLayer } from "../shell/RemoteBackgroundMirrorLayer";
import { formatSubagentsSummaryLabel } from "./ReaderExtensionViews";
import {
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  formatGitBranchLabel,
  isHtmlPreviewTab,
  resolveMobileReaderBackLabel,
  shouldShowMobileReaderQuoteDock,
} from "./readerStore";

export { resolveMobileReaderBackLabel, shouldShowMobileReaderQuoteDock };

function MobileReaderScreenPane({
  open,
  scopeKey,
  activeTab: incomingTab,
  layer,
  parentTabKind = null,
  suspended = false,
  backPending = false,
  flushSignal,
  restoreFocusTo = null,
  backButtonRef,
  isDesktopClient,
  isAndroidContainer,
  collectedQuoteCount = 0,
  onQuoteSelection,
  onCopySelection,
  onReturnToConversation,
  onBack,
  onRefresh,
  renderTab,
  renderHtmlPreview,
  className,
}: {
  readonly open: boolean;
  readonly scopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly layer: "list" | "detail";
  readonly parentTabKind?: string | null;
  readonly suspended?: boolean;
  readonly backPending?: boolean;
  readonly flushSignal?: number;
  readonly restoreFocusTo?: HTMLElement | null;
  readonly backButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly collectedQuoteCount?: number;
  readonly onQuoteSelection?: (payload: FloatingSelectionQuotePayload) => void;
  readonly onCopySelection?: (text: string, richHtml?: ClipboardHtml) => void;
  readonly onReturnToConversation?: () => void;
  readonly onBack: () => void;
  readonly onRefresh?: () => void;
  readonly renderTab: (scopeKey: string, tab: ReaderTab, visible: boolean) => ReactNode;
  readonly renderHtmlPreview: (scopeKey: string, tab: ReaderTab) => ReactNode;
  readonly className?: string;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  // 退场 165ms 期间保留最后一次有效快照，防止 open 切为 false 时整页变空壳滑出（对准基线 .session-tools-screen / .session-tools-file-screen）。
  const lastSnapshotRef = useRef<{ readonly scopeKey: string; readonly tab: ReaderTab } | null>(null);
  if (open && scopeKey && incomingTab) {
    lastSnapshotRef.current = { scopeKey, tab: incomingTab };
  }
  const renderScopeKey = open && scopeKey ? scopeKey : (lastSnapshotRef.current?.scopeKey ?? scopeKey);
  const activeTab = open && incomingTab ? incomingTab : (lastSnapshotRef.current?.tab ?? incomingTab);

  // 按 v0.1.3 基线还原（手机连带 UIP-0324 / UIP-0346，对齐 S-mobile-READER-003/006 与 style.css:3379-3392）并同步 UIP-0333 根目录文件名去重与 UIP-0359/0363 单页头定制：
  // 1) 文件列表标题固定「文件」+ 工作区路径 + Git 分支胶囊，不挂载刷新按钮；
  // 2) 变更列表与 Diff 详情补回工作区/父目录路径并将带图标的 Git 分支胶囊移至第二行路径行；
  // 3) 文件详情根目录文件（路径与文件名相同）省略第二行重复路径，不加回 Git 分支；
  // 4) 子智能体列表在顶栏第二行展示计数摘要（如「55 已完成」，对齐 S-mobile-READER-009 与 subagent-views.js:724,912），与后台任务列表共由外层单顶栏承载无框刷新与返回，消除双页头；
  // 5) 顶栏维持 48px 最小高度、padding-block 3px、padding-inline 12px 8px、gap 6px，32×32 刷新按钮与 48×32 返回按钮严格等高。
  const headingTitle =
    activeTab?.kind === "files"
      ? "文件"
      : activeTab?.kind === "changes"
        ? "变更"
        : activeTab?.kind === "subagents"
          ? "子智能体"
          : activeTab?.kind === "records"
            ? "后台任务"
            : activeTab?.kind === "task"
              ? "任务详情"
              : activeTab?.kind === "file" || activeTab?.kind === "diff" || activeTab?.kind === "html-preview"
                ? displayWorkspaceName((activeTab.path || activeTab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || activeTab.title || "文件")
                : (activeTab?.title ?? "工作区");

  const headingSubtitle = (() => {
    if (!activeTab) return "";
    if (activeTab.kind === "files") {
      const subPath = activeTab.filesMeta?.path ?? activeTab.path;
      const raw = activeTab.filesMeta?.root ? (subPath ? `${activeTab.filesMeta.root}/${subPath}` : activeTab.filesMeta.root) : subPath || "当前会话工作目录";
      return displayWorkspacePath(raw);
    }
    if (activeTab.kind === "changes") {
      return displayWorkspacePath(activeTab.changesMeta?.root || "当前会话工作目录");
    }
    if (activeTab.kind === "subagents") {
      const snap = activeTab.subagentsData;
      const activeCount = snap?.subagents?.length ?? 0;
      const completedCount = Math.max(snap?.completedSubagents?.length ?? 0, snap?.completedSubagentCount ?? 0);
      return formatSubagentsSummaryLabel(activeCount, completedCount);
    }
    if (activeTab.kind === "diff") {
      const parts = String(activeTab.path || "").split(/[\\/]/);
      parts.pop();
      const dir = displayWorkspacePath(parts.join("/")) || "项目根目录";
      return activeTab.repository ? `${displayWorkspacePath(activeTab.repository)} / ${dir}` : dir;
    }
    if (activeTab.kind === "file" || activeTab.kind === "html-preview") {
      const displayPath = displayWorkspacePath(activeTab.path || "");
      const normalized = displayPath.replace(/^(?:\.[\\/])+/u, "");
      return displayPath && normalized !== headingTitle ? displayPath : "";
    }
    return "";
  })();

  const branchInfo =
    activeTab?.kind === "files"
      ? activeTab.filesMeta?.git
      : activeTab?.kind === "changes"
        ? activeTab.changesMeta?.git
        : activeTab?.kind === "diff"
          ? (activeTab.diffData?.git ?? activeTab.changesMeta?.git)
          : null;
  const branchLabel = formatGitBranchLabel(branchInfo);
  const branchTitle = branchLabel ? (branchInfo?.branch === branchLabel ? `当前分支：${branchLabel}` : branchLabel) : "";
  // 按 6072e9be6 恢复（LP-0774 / LP-0330 / LP-0681）：旧位置 assets/harness/session-tools/changes-pages.js:89-96,123-130、
  // assets/harness/features/session/related.js:180-185 与 scripts/conversation-pane-parity-subagents.test.mjs:963-970，
  // 按真实父层类型输出返回无障碍名称（例如从变更页右键打开文件返回「返回变更列表」，从子智能体打开文件返回「返回会话」）。
  const backAriaLabel = (() => {
    if (layer === "detail" && parentTabKind) {
      switch (parentTabKind) {
        case "files":
          return "返回文件列表";
        case "changes":
          return "返回变更列表";
        case "subagents":
          return "返回子智能体列表";
        case "records":
          return "返回后台任务列表";
        case "subagent":
        case "side":
          return "返回会话";
        case "file":
        case "html-preview":
          return "返回";
      }
    }
    if (layer === "list" && (activeTab?.kind === "subagent" || activeTab?.kind === "side")) {
      return "返回主会话";
    }
    return resolveMobileReaderBackLabel(layer, activeTab?.kind);
  })();
  // 按 6072e9be6 恢复（LP-0191）：子智能体与侧边会话整页由内部 ConversationPane 独立承载 QuoteSelectionToolbar，外层不重复挂载第二个 dock。
  const quoteToolbarEnabled =
    open && !suspended && activeTab?.kind !== "subagent" && activeTab?.kind !== "side" && Boolean(onQuoteSelection || collectedQuoteCount > 0);

  return (
    <MobileScreen
      open={open}
      onClose={onBack}
      showBackButton={false}
      closeOnEscape={!suspended}
      flushSignal={flushSignal}
      restoreFocusTo={restoreFocusTo}
      ariaLabel={headingTitle}
      className={cn("isolate overflow-hidden", suspended && "subagents-mobile-suspended pointer-events-none", className)}
      bodyClassName="overflow-hidden"
    >
      {/* 手机独立工具/阅读器全屏覆盖层保留不透明 var(--bg) 阻隔底层会话，并在隔离层叠上下文内镜像同一背景图 */}
      <RemoteBackgroundMirrorLayer dataSlot="mobile-reader-background" />
      {/* 手机整页头栏（对齐 style.css:3379-3392）：min-h 48px、上下 3px、左 12px / 右 8px、gap 6px，左双行标题/路径+分支，右按页承接 32×32 刷新与 48×32 返回 */}
      <header
        data-slot="mobile-reader-header"
        aria-hidden={suspended ? "true" : undefined}
        inert={suspended || backPending ? true : undefined}
        className="session-tools-heading flex min-h-[48px] shrink-0 items-center justify-between gap-[6px] border-b border-line bg-[color-mix(in_srgb,var(--bg)_72%,transparent)] py-[3px] pr-2 pl-3 [[data-has-background=true]_&]:backdrop-blur-[10px]"
      >
        <div className="session-tools-heading-copy flex min-w-0 flex-1 flex-col gap-[3px]">
          <h1 className="m-0 min-w-0 truncate text-[0.85714rem] leading-[normal] font-semibold text-fg">{headingTitle}</h1>
          {headingSubtitle || branchLabel ? (
            <div className="session-tools-heading-location flex min-h-0 min-w-0 items-center gap-[6px] text-[0.64286rem] leading-[normal]">
              {headingSubtitle ? (
                <span title={headingSubtitle} className="session-tools-heading-path min-w-0 flex-[0_1_auto] truncate text-fg-secondary">
                  {headingSubtitle}
                </span>
              ) : null}
              {branchLabel ? (
                <span
                  title={branchTitle}
                  aria-label={branchTitle}
                  className="workspace-branch inline-flex min-w-0 max-w-[45%] flex-none items-center gap-1 rounded-[5px] border border-line bg-side px-1 py-0 align-middle whitespace-nowrap text-[length:inherit] leading-none text-fg"
                >
                  <span aria-hidden="true" className="workspace-branch-icon inline-flex h-[0.75em] w-[0.75em] shrink-0 items-center justify-center text-muted">
                    <Icon name="gitBranch" size="100%" className="h-full w-full" />
                  </span>
                  <span className="workspace-branch-label min-w-0 truncate">{branchLabel}</span>
                </span>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-[6px]">
          {onRefresh
            ? (() => {
                // 按 v0.1.3 基线还原（UIP-0351 手机连带）：移动端顶栏刷新按钮 title 与 aria-label 统一按页签类型展示。
                const refreshLabel =
                  activeTab?.kind === "changes"
                    ? "刷新变更"
                    : activeTab?.kind === "diff"
                      ? "刷新当前差异"
                      : activeTab?.kind === "subagents"
                        ? "刷新子智能体列表"
                        : activeTab?.kind === "records"
                          ? "刷新后台任务记录"
                          : "刷新";
                return (
                  <Button
                    variant="plain"
                    size="sm"
                    iconOnly
                    aria-label={refreshLabel}
                    title={refreshLabel}
                    onClick={onRefresh}
                    className="session-tools-refresh h-8 w-8 min-h-8 min-w-8 shrink-0 border-0 bg-transparent text-fg-secondary hover:enabled:text-fg"
                  >
                    <Icon name="refresh" size={16} />
                  </Button>
                );
              })()
            : null}
          <Button
            ref={backButtonRef}
            variant="text"
            size="sm"
            compact
            disabled={backPending}
            aria-label={backAriaLabel}
            onClick={onBack}
            className="session-tools-back h-8 min-h-8 min-w-[48px] border-0 px-[5px] text-[length:var(--control-font-size-sm,12px)] font-medium text-fg"
          >
            返回
          </Button>
        </div>
      </header>

      <div
        ref={contentRef}
        key={activeTab ? `mobile-${layer}::${activeTab.id}` : `mobile-${layer}::empty`}
        data-mobile-stack-layer={layer}
        data-mobile-suspended={suspended ? "true" : undefined}
        aria-hidden={suspended ? "true" : undefined}
        inert={suspended || backPending ? true : undefined}
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {renderScopeKey && activeTab
          ? isHtmlPreviewTab(activeTab)
            ? renderHtmlPreview(renderScopeKey, activeTab)
            : renderTab(renderScopeKey, activeTab, open && !suspended)
          : null}
        {/* 按 6072e9be6 恢复（LP-0308）：旧位置 scripts/workspace-tabs.test.mjs:7171-7195，
            移动端全屏工具页接入划词引用与返回条（.quote-mobile-dock），挂起垫底态 .subagents-mobile-suspended 禁止激活返回条。 */}
        {quoteToolbarEnabled ? (
          <QuoteSelectionToolbar
            containerRef={contentRef}
            sessionKey={`${renderScopeKey ?? ""}:${activeTab?.id ?? ""}`}
            enabled={quoteToolbarEnabled}
            isDesktopClient={isDesktopClient}
            isAndroidContainer={isAndroidContainer}
            inMobileFullScreen={open && !suspended}
            collectedQuoteCount={collectedQuoteCount}
            onReturnToConversationFromMobileScreen={onReturnToConversation ?? onBack}
            onQuoteSelection={payload => onQuoteSelection?.(payload)}
            // 按 6072e9be6 恢复（LP-0848）：旧位置 assets/harness/features/quotes/toolbar.js:239-246；透传统一剪贴板复制反馈并保留行内芯片 ClipboardHtml。
            onCopySelection={onCopySelection ?? ((text, richHtml) => void (richHtml ? copyRichContent({ plain: text, html: richHtml }) : copyText(text)))}
          />
        ) : null}
      </div>
    </MobileScreen>
  );
}

/**
 * 手机端双层独立整页栈（用户要求 2026-12-18 13:46 对准基线 #session-tools-screen z-500 与 #session-tools-file-screen z-501）：
 * - 用户要求手机端从子代理列表进入子代理详情时不得先隐藏列表露出下层主会话，且全手机端整页动效统一为 220ms；（LP-0795 按 6072e9be6 恢复）
 * - 用户要求（2026-12-09）：手机端后台任务与文件/变更等整页统一 220ms 右滑进入 / 165ms（75%，不低于 150ms）右滑退出动效，列表进入任务详情采用双层独立 .session-tools-screen 滑入/滑出并保留底层列表滚动位置；仅针对手机端，不影响 PC 多标签页。（LP-0800 按 6072e9be6 恢复）
 * - 第一层承载一级列表（变更/文件/后台任务/子智能体）或直达详情页，从右侧 100% 推入（220ms）/ 推出（165ms）；
 * - 从列表进入二级详情（Diff/文件/HTML预览/任务详情/子智能体详情）时，第一层保持可见垫底（仅置 inert 保活滚动与搜索状态），
 *   第二层作为独立 MobileScreen 从右侧 100% 滑入覆盖，返回时向右 100% 滑出丝滑露出底层列表。
 */
export function MobileReaderOverlay({
  open,
  scopeKey,
  activeTab,
  parentListTab,
  backPending = false,
  restoreFocusTo = null,
  isDesktopClient,
  isAndroidContainer,
  collectedQuoteCount = 0,
  coordinator,
  exitDurationMs = MOBILE_SCREEN_EXIT_MS,
  onOverlayExitStart,
  onOverlayReenter,
  onOverlayChange,
  onQuoteSelection,
  onCopySelection,
  onReturnToConversation,
  onBack,
  onRefreshTab,
  renderTab,
  renderHtmlPreview,
}: {
  readonly open: boolean;
  readonly scopeKey: string | null;
  readonly activeTab: ReaderTab | null;
  readonly parentListTab: ReaderTab | null;
  readonly backPending?: boolean;
  readonly restoreFocusTo?: HTMLElement | null;
  readonly isDesktopClient?: boolean;
  readonly isAndroidContainer?: boolean;
  readonly collectedQuoteCount?: number;
  readonly coordinator?: MobileOverlayCoordinator | null;
  readonly exitDurationMs?: number;
  readonly onOverlayExitStart?: () => void;
  readonly onOverlayReenter?: (matchBaseContext: (base: MobileOverlayBaseContext) => boolean) => MobileOverlayReenterOutcome;
  readonly onOverlayChange?: (active: boolean) => void;
  readonly onQuoteSelection?: (payload: FloatingSelectionQuotePayload) => void;
  readonly onCopySelection?: (text: string, richHtml?: ClipboardHtml) => void;
  readonly onReturnToConversation?: () => void;
  readonly onBack: () => void;
  readonly onRefreshTab?: (tab: ReaderTab) => (() => void) | undefined;
  readonly renderTab: (scopeKey: string, tab: ReaderTab, visible: boolean) => ReactNode;
  readonly renderHtmlPreview: (scopeKey: string, tab: ReaderTab) => ReactNode;
}) {
  // 按 6072e9be6 恢复（LP-0773）：旧位置 assets/harness/session-tools.js:148-177 与 changes-pages.js:440-564，
  // 解耦同步逻辑关闭（onOverlayExitStart）、165ms 退场期内 popstate 重进裁决（onOverlayReenter）与 165ms 视觉退场结束收尾（onOverlayChange）。
  const activeCoordinator = coordinator !== undefined ? coordinator : getActiveMobileOverlayCoordinator();
  const [flushSeq, setFlushSeq] = useState(0);
  const prevOpenRef = useRef<boolean>(false);
  const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const exitingRef = useRef<boolean>(false);
  const callbacksRef = useRef({ activeCoordinator, onOverlayExitStart, onOverlayReenter, onOverlayChange });
  callbacksRef.current = { activeCoordinator, onOverlayExitStart, onOverlayReenter, onOverlayChange };

  if (open && !prevOpenRef.current) {
    if (exitTimerRef.current !== null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    exitingRef.current = false;
    activeCoordinator?.onOverlayChange(true);
    onOverlayChange?.(true);
  } else if (!open && prevOpenRef.current) {
    if (exitTimerRef.current !== null) {
      clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    exitingRef.current = true;
    activeCoordinator?.onOverlayExitStart();
    onOverlayExitStart?.();
    const delay = Number.isFinite(exitDurationMs) && exitDurationMs >= 0 ? exitDurationMs : MOBILE_SCREEN_EXIT_MS;
    exitTimerRef.current = setTimeout(() => {
      exitTimerRef.current = null;
      if (!exitingRef.current) return;
      exitingRef.current = false;
      callbacksRef.current.activeCoordinator?.onOverlayChange(false);
      callbacksRef.current.onOverlayChange?.(false);
    }, delay);
  }
  prevOpenRef.current = open;

  useEffect(() => {
    const coord = callbacksRef.current.activeCoordinator;
    const unsubscribeFlush = coord?.subscribeFlushExit(() => {
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      exitingRef.current = false;
      // 按 6072e9be6 恢复（LP-0330）：旧位置 scripts/conversation-pane-parity-subagents.test.mjs:866-888,1035-1043，
      // 同步递增 flushSignal 冲刷底层 MobileScreen 退场定时器，杜绝快速重开覆盖页或 404 强关时残留退场误抢焦。
      setFlushSeq(seq => seq + 1);
    });
    const handlePopState = (event: PopStateEvent) => {
      if (!exitingRef.current) return;
      const state = event.state as Record<string, unknown> | null;
      // 按 6072e9be6 恢复（LP-0330 / LP-0798）：旧位置 assets/harness/subagent-views.js:883-901 与 task-views.js:906-1000，
      // 165ms 退场期内 popstate 重进裁决须覆盖全部 5 个手机整页路由键（含 elvesSubagentsView 与 elvesTaskView）。
      const route = (state?.elvesTools ?? state?.elvesFiles ?? state?.elvesSubagentsView ?? state?.elvesTaskView ?? state?.elvesSideCreation) as
        | { readonly context?: unknown; readonly parentThreadId?: unknown }
        | undefined;
      if (!route || typeof route !== "object") return;
      const matchBase = (base: MobileOverlayBaseContext): boolean => {
        if (typeof route.parentThreadId === "string" && route.parentThreadId) {
          return route.parentThreadId === (base.threadId || "");
        }
        if (typeof route.context === "string" && route.context) {
          if (base.threadId) return route.context.includes(base.threadId);
          if (base.projectId) return route.context.includes(base.projectId);
        }
        return true;
      };
      const outcome = callbacksRef.current.onOverlayReenter
        ? callbacksRef.current.onOverlayReenter(matchBase)
        : (callbacksRef.current.activeCoordinator?.onOverlayReenter(matchBase) ?? "none");
      if (outcome === "rejected") {
        event.stopImmediatePropagation?.();
      } else if (outcome === "cleared") {
        if (exitTimerRef.current !== null) {
          clearTimeout(exitTimerRef.current);
          exitTimerRef.current = null;
        }
        exitingRef.current = false;
      }
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("popstate", handlePopState, true);
    }
    return () => {
      unsubscribeFlush?.();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("popstate", handlePopState, true);
      }
      if (exitTimerRef.current !== null) {
        clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      // 按 6072e9be6 恢复（LP-0330 / LP-0798）：旧位置 scripts/conversation-pane-parity-subagents.test.mjs:1008-1015,1055-1079，
      // 窄转宽直接卸载 MobileReaderOverlay 时必须同步释放覆盖锁，防止下层主会话与会话菜单永久残留 inert 死锁。
      const hadActiveOverlay = prevOpenRef.current || exitingRef.current;
      exitingRef.current = false;
      if (hadActiveOverlay) {
        prevOpenRef.current = false;
        coord?.onOverlayChange(false);
        callbacksRef.current.onOverlayChange?.(false);
      }
    };
  }, [activeCoordinator]);

  const hasDetailLayer = Boolean(open && parentListTab && activeTab);
  const baseTab = hasDetailLayer ? parentListTab : activeTab;
  const detailTab = hasDetailLayer ? activeTab : null;
  // 按 6072e9be6 恢复（LP-0800）：旧位置 assets/harness/task-views.js:972；
  // 手机端从二级详情层退回一级列表层后，待列表层解除 inert 立即将焦点归还给列表返回按钮。
  const listBackButtonRef = useRef<HTMLButtonElement | null>(null);
  const prevHasDetailLayerRef = useRef(hasDetailLayer);
  useEffect(() => {
    const wasDetail = prevHasDetailLayerRef.current;
    prevHasDetailLayerRef.current = hasDetailLayer;
    if (!wasDetail || hasDetailLayer || !open) return;
    const focusListBack = () => {
      const btn = listBackButtonRef.current;
      if (!btn || btn.disabled || btn.closest("[inert]")) return;
      btn.focus({ preventScroll: true });
    };
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(focusListBack) : null;
    const timer = setTimeout(focusListBack, 40);
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [hasDetailLayer, open]);

  return (
    <>
      <MobileReaderScreenPane
        open={open}
        scopeKey={scopeKey}
        activeTab={baseTab}
        layer="list"
        suspended={hasDetailLayer}
        backPending={backPending && !hasDetailLayer}
        flushSignal={flushSeq}
        restoreFocusTo={restoreFocusTo}
        backButtonRef={listBackButtonRef}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        collectedQuoteCount={collectedQuoteCount}
        onQuoteSelection={onQuoteSelection}
        onCopySelection={onCopySelection}
        onReturnToConversation={onReturnToConversation}
        onBack={onBack}
        onRefresh={baseTab && onRefreshTab ? onRefreshTab(baseTab) : undefined}
        renderTab={renderTab}
        renderHtmlPreview={renderHtmlPreview}
      />
      <MobileReaderScreenPane
        open={hasDetailLayer}
        scopeKey={scopeKey}
        activeTab={detailTab}
        layer="detail"
        parentTabKind={baseTab?.kind ?? null}
        backPending={backPending}
        flushSignal={flushSeq}
        restoreFocusTo={listBackButtonRef.current}
        isDesktopClient={isDesktopClient}
        isAndroidContainer={isAndroidContainer}
        collectedQuoteCount={collectedQuoteCount}
        onQuoteSelection={onQuoteSelection}
        onCopySelection={onCopySelection}
        onReturnToConversation={onReturnToConversation}
        onBack={onBack}
        onRefresh={detailTab && onRefreshTab ? onRefreshTab(detailTab) : undefined}
        renderTab={renderTab}
        renderHtmlPreview={renderHtmlPreview}
        className="session-tools-file-screen z-[calc(var(--z-modal,500)+1)]"
      />
    </>
  );
}
