import { Badge, Button, Icon, StateBlock, StateStage, cn, copyText as copyClipboardText } from "@elves/ui";
import { useMemo, useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { type DiffSelectionQuotePayload, VirtualizedDiffView, countPierreDiffStats, parsePierrePatchFiles } from "../../engines/diff";
import { guardDiffTextLimit, isDiffContentMatchingTab } from "./changesModels";
import { ImageDiffPreviewer } from "./RichFilePreviewers";
import {
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  formatDiffSectionLabel,
  formatGitBranchLabel,
  formatMissingChangeMessage,
  normalizeReaderPath,
} from "./readerStore";

function copyTextFallback(value: string, onCopyText?: (text: string) => void) {
  if (onCopyText) {
    onCopyText(value);
    return;
  }
  void copyClipboardText(value);
}

export interface DiffDetailViewProps {
  tab: ReaderTab;
  visible?: boolean;
  /** 移动端整页头栏已承载标题与刷新时隐藏桌面第 1 层详情页头 */
  hideDetailHeader?: boolean;
  isDesktopClient?: boolean;
  isAndroidContainer?: boolean;
  onToggleWrapLines: () => void;
  onCopyText?: (value: string) => void;
  /** 透传 @pierre/diffs VirtualizedDiffView 的 OPT-011 Shadow DOM 选区引用回调 */
  onQuoteSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  onRefresh?: () => void;
}

/**
 * Git 差异详情视图（diff）：
 * - 用户要求（2026-12-16）：对齐 6072e9be6 线上效果，Diff 渲染只用 @pierre/diffs@1.7.3 单栏 unified，不新增 Split 分栏切换；
 * - Elves 侧保留变更标签页双层头部（粗体文件名/路径/分支胶囊/刷新 + 增删计数与非亮蓝“自动换行”按钮）、4 MiB 文本差异上限与截断提示、
 *   图片前后并排对比（透传 visible 切签关灯箱）、二进制/不支持类型元数据展示及过期回包守卫；
 * - 文本差异将 data-quote-file-path / data-quote-diff-section / data-quote-diff-repo / data-quote-source-thread-id 挂载于宿主元素。
 */
export function DiffDetailView({
  tab,
  visible = true,
  hideDetailHeader = false,
  isDesktopClient = false,
  isAndroidContainer = false,
  onToggleWrapLines,
  onCopyText,
  onQuoteSelection,
  onRefresh,
}: DiffDetailViewProps) {
  const [copiedPath, setCopiedPath] = useState(false);
  const rawDiffData = tab.diffData;
  const diffData = rawDiffData && isDiffContentMatchingTab(tab, rawDiffData) ? rawDiffData : null;
  const section = tab.section ?? diffData?.section ?? "unstaged";
  const effectiveFilePath = tab.repository ? `${normalizeReaderPath(tab.repository)}/${normalizeReaderPath(tab.path)}` : tab.path;
  const isInitialLoading = tab.loadState === "loading" && !diffData;
  const isImageDiff = Boolean(
    diffData && (diffData.kind === "image" || diffData.before?.dataUrl || diffData.after?.dataUrl || diffData.before?.url || diffData.after?.url),
  );
  const isBinaryOrUnsupported = Boolean(diffData && !isImageDiff && (diffData.binary || diffData.kind === "binary" || diffData.kind === "unsupported"));
  const guardedText = useMemo(
    () => (diffData && !isImageDiff && !isBinaryOrUnsupported ? guardDiffTextLimit(diffData) : null),
    [diffData, isBinaryOrUnsupported, isImageDiff],
  );
  // 正文和统计只解析一次；正文仍展示首文件，缺少后端计数时按全部文件汇总。
  const files = useMemo(
    () => (guardedText?.diffText ? parsePierrePatchFiles(guardedText.diffText, effectiveFilePath) : []),
    [guardedText?.diffText, effectiveFilePath],
  );
  const computedStats = useMemo(() => {
    if (!diffData || isImageDiff || isBinaryOrUnsupported) return null;
    if (typeof diffData.additions === "number" || typeof diffData.deletions === "number") {
      return {
        additions: typeof diffData.additions === "number" ? diffData.additions : 0,
        deletions: typeof diffData.deletions === "number" ? diffData.deletions : 0,
      };
    }
    return countPierreDiffStats(files);
  }, [diffData, files, isBinaryOrUnsupported, isImageDiff]);

  const handleCopyPath = () => {
    if (!effectiveFilePath) return;
    copyTextFallback(effectiveFilePath, onCopyText);
    setCopiedPath(true);
    window.setTimeout(() => setCopiedPath(false), 1500);
  };

  const renderNonTextMetadata = (data: NonNullable<typeof diffData>) => {
    const sides = [
      { key: "before", label: "修改前", value: data.before },
      { key: "after", label: "修改后", value: data.after },
    ] as const;
    const available = sides.filter(item => item.value != null);
    if (available.length === 0) return null;
    return (
      <div className="mt-2 flex flex-col gap-1 text-[0.85714rem] text-muted" data-diff-non-text-meta="true">
        {available.map(({ key, label, value }) => (
          <p key={key} className="m-0">
            {value?.exists === false
              ? `${label}：文件不存在`
              : `${label}：${value?.mime || "二进制文件"}${typeof value?.size === "number" ? ` · ${formatByteSize(value.size)}` : ""}`}
          </p>
        ))}
      </div>
    );
  };

  const displayDiffPath = displayWorkspacePath(effectiveFilePath || tab.title);
  const displayDiffBaseName = displayWorkspaceName((effectiveFilePath || tab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || tab.title || "变更");
  const branchLabel = formatGitBranchLabel(diffData?.git ?? tab.changesMeta?.git);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="diff" data-file-path={effectiveFilePath} data-diff-section={section}>
      {/* 第 1 层详情页头（D-Read ③）：粗体文件名 + 路径 + 分支胶囊 + 刷新按钮 */}
      {!hideDetailHeader ? (
        <div className="session-tools-heading flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-bg/60 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Icon name="fileChange" size={16} className="shrink-0 text-fg-secondary" />
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <strong title={displayDiffBaseName} className="truncate text-[0.92857rem] font-semibold leading-[1.3] text-fg">
                  {displayDiffBaseName}
                </strong>
                {branchLabel ? (
                  <Badge variant="neutral" size="sm" className="shrink-0 font-mono">
                    {branchLabel}
                  </Badge>
                ) : null}
              </div>
              <span title={displayDiffPath} className="truncate font-mono text-[0.78571rem] leading-[1.3] text-muted">
                {displayDiffPath}
              </span>
            </div>
          </div>
          {onRefresh ? (
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              aria-label="刷新变更差异"
              title="刷新"
              onClick={onRefresh}
              className="h-7 w-7 min-h-7 min-w-7 shrink-0 text-fg-secondary"
            >
              <Icon name="refresh" size={16} />
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 遵循 DESIGN.md 第 26/28/101 条与用户要求（迁自 6072e9be6 changes-views.js:365）：
          首次读取文件差异时保持工具栏占位高度并渲染纯骨架（右侧换行按钮同步以骨架块占位，不同行混搭），
          避免先隐藏工具栏再突然弹出顶推代码正文，也不在上方重复显示“正在读取文件差异…”。 */}
      <div className="session-tools-detail-controls flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/40 px-3 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Badge variant={section === "staged" ? "success" : section === "untracked" ? "info" : "warning"} size="sm">
            {formatDiffSectionLabel(section)}
          </Badge>
          {tab.repository ? (
            <Badge variant="neutral" size="sm">
              {tab.repository}
            </Badge>
          ) : null}
          {isInitialLoading ? (
            <span className="session-tools-diff-stats" aria-hidden="true">
              <span className="ui-skel session-tools-diff-skeleton-stat" />
            </span>
          ) : computedStats ? (
            <span className="session-tools-diff-stats font-mono text-[0.78571rem] tabular-nums">
              <span className="session-tools-additions text-success-text">+{computedStats.additions}</span>
              <span className="session-tools-deletions text-danger-text">−{computedStats.deletions}</span>
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isInitialLoading ? (
            <span className="ui-skel session-tools-diff-skeleton-action" aria-hidden="true" />
          ) : !isImageDiff && !isBinaryOrUnsupported ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              aria-pressed={tab.wrapLines}
              onClick={onToggleWrapLines}
              className={cn("h-7 min-h-7 min-w-0 px-2", tab.wrapLines && "border-line-heavy bg-hover text-fg")}
            >
              自动换行
            </Button>
          ) : null}
          {!isInitialLoading ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              leadingIcon={<Icon name={copiedPath ? "check" : "copy"} size="1em" />}
              onClick={handleCopyPath}
              className="h-7 min-h-7 min-w-0 px-2"
            >
              {copiedPath ? "已复制" : "复制路径"}
            </Button>
          ) : null}
        </div>
      </div>

      {guardedText?.noticeMessage || ((isImageDiff || isBinaryOrUnsupported) && (diffData?.truncated || diffData?.message)) ? (
        <div
          role="status"
          data-diff-truncated={guardedText?.truncated || diffData?.truncated ? "true" : undefined}
          className="shrink-0 border-b border-line bg-side/40 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
        >
          {guardedText?.noticeMessage || diffData?.message || "文件较大，差异或预览已截断。"}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col p-2">
        {isInitialLoading ? (
          <div className="session-tools-diff-skeleton" aria-hidden="true" data-diff-skeleton="true">
            <span className="ui-skel session-tools-diff-skeleton-line session-tools-diff-skeleton-line-65" />
            <span className="ui-skel session-tools-diff-skeleton-line session-tools-diff-skeleton-line-48" />
            <span className="ui-skel session-tools-diff-skeleton-line session-tools-diff-skeleton-line-86" />
            <span className="ui-skel session-tools-diff-skeleton-line session-tools-diff-skeleton-line-92" />
            <span className="ui-skel session-tools-diff-skeleton-line session-tools-diff-skeleton-line-54" />
          </div>
        ) : tab.loadState === "error" && !diffData ? (
          <StateStage className="px-4">
            <StateBlock
              kind="error"
              title="无法读取文件差异"
              description={tab.errorMessage || formatMissingChangeMessage(tab.changesMeta, { path: tab.path, repository: tab.repository })}
              actions={
                onRefresh ? (
                  <Button variant="secondary" size="sm" onClick={onRefresh}>
                    重试
                  </Button>
                ) : undefined
              }
            />
          </StateStage>
        ) : !diffData ? (
          <StateStage className="px-4">
            <StateBlock
              kind="empty"
              title="暂无差异数据"
              description={formatMissingChangeMessage(tab.changesMeta, { path: tab.path, repository: tab.repository })}
            />
          </StateStage>
        ) : isImageDiff ? (
          <ImageDiffPreviewer
            filePath={effectiveFilePath}
            diffData={diffData}
            visible={visible}
            isDesktopClient={isDesktopClient}
            isAndroidContainer={isAndroidContainer}
          />
        ) : isBinaryOrUnsupported ? (
          <StateStage className="px-4">
            <StateBlock
              kind="empty"
              title={diffData.kind === "unsupported" ? "该文件类型暂不支持预览。" : "二进制文件，无法进行文本比较。"}
              description={diffData.message || undefined}
            />
            {renderNonTextMetadata(diffData)}
          </StateStage>
        ) : (
          <VirtualizedDiffView
            filePath={effectiveFilePath}
            section={section}
            repository={tab.repository}
            sourceThreadId={tab.sourceThreadId}
            diffText={guardedText?.diffText ?? diffData.diffText}
            fileDiff={files[0] ?? null}
            wrapLines={tab.wrapLines}
            targetLine={tab.line}
            onQuoteSelection={onQuoteSelection}
            className="min-h-0 flex-1"
          />
        )}
      </div>
    </div>
  );
}
