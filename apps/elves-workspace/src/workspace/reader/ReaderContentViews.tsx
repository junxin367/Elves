import { Badge, Button, FileIcon, Icon, Segmented, StateBlock, StateStage, cn, copyText as copyClipboardText } from "@elves/ui";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { type DiffSelectionQuotePayload, VirtualizedDiffView, countPierreDiffStats, formatDiffLineRangeLabel } from "../../engines/diff";
import { MarkdownView } from "../../engines/markdown";
import { guardDiffTextLimit, isDiffContentMatchingTab } from "./changesModels";
import { useRestoredScrollTop } from "./ReaderListViews";
import {
  ArchiveTreePreviewer,
  ImageDiffPreviewer,
  ImageFilePreviewer,
  ImageLightboxDialog,
  MediaFilePreviewer,
  RichDocumentPreviewer,
  SpreadsheetPreviewer,
  TextWindowToolbar,
  UnavailableFileCard,
} from "./RichFilePreviewers";
import {
  type ReaderFileFormatRequest,
  type ReaderFileViewMode,
  type ReaderFileWindowRequest,
  type ReaderTab,
  computeTextWindowNavigation,
  displayWorkspaceName,
  displayWorkspacePath,
  formatDiffSectionLabel,
  formatMissingChangeMessage,
  isHtmlFilePath,
  isMarkdownFilePath,
  normalizeReaderPath,
  resolveFilePreviewKind,
  resolveRelativeFileLink,
} from "./readerStore";

export { HtmlPreviewView, type HtmlPreviewViewProps } from "./HtmlPreviewView";

export {
  ChangesListView,
  type ChangesListViewProps,
  FilesTreeView,
  type FilesTreeViewProps,
  type FlattenedFileTreeRow,
  flattenVisibleFileTree,
} from "./ReaderListViews";

export interface ReaderCodeQuotePayload {
  kind: "file";
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
  lineRangeLabel: string;
}

const FILE_CODE_ROW_HEIGHT_PX = 22;
const HTML_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
// 用户要求预览第二行更快收展：滚动距离减半为至少 80px 或一倍工具行高度；
// 文件与变更预览共用此处，style.css 同步缩短为 .10s，短文件、缩放及内层滚动保护保持有效。
const PREVIEW_SECOND_LINE_SCROLL_THRESHOLD_PX = 80;

function copyTextFallback(value: string, onCopyText?: (text: string) => void) {
  if (onCopyText) {
    onCopyText(value);
    return;
  }
  void copyClipboardText(value);
}

export interface FileDetailViewProps {
  tab: ReaderTab;
  visible?: boolean;
  allowHtmlPreview?: boolean;
  onChangeViewMode: (mode: ReaderFileViewMode) => void;
  onToggleWrapLines: () => void;
  onToggleSpreadsheetLayout?: () => void;
  onToggleLineNumbers?: () => void;
  onLoadTextWindow?: (request: ReaderFileWindowRequest) => void;
  onRequestFormat?: (request: ReaderFileFormatRequest) => void;
  onOpenFileLink?: (path: string, line?: number | null) => void;
  onOpenHtmlPreview?: (path: string) => void;
  onOpenExternalHtml?: (path: string) => void;
  onOpenInDefaultApp?: (path: string) => void;
  onDownloadFile?: (path: string) => void;
  onCopyText?: (value: string) => void;
  onQuoteCode?: (quote: ReaderCodeQuotePayload) => void;
  onRefresh?: () => void;
  onScrollTopChange: (scrollTop: number) => void;
}

/**
 * 全格式文件只读详情视图（file）：
 * - 自动按 resolveFilePreviewKind 分派：大文件分窗文本 / Markdown 渲染与源码 / 图片缩放灯箱 /
 *   音视频安全流式播放 / PDF 与 DOCX 富文档 / CSV 与 XLSX 多 Sheet 表格 / ZIP 与 TAR 归档树 / 不可预览降级卡；
 * - 源码态保留 @tanstack/react-virtual 虚拟化代码行、可切换 select-none 行号列、定位行高亮与划词代码引用。
 */
export function FileDetailView({
  tab,
  visible = true,
  allowHtmlPreview = true,
  onChangeViewMode,
  onToggleWrapLines,
  onToggleSpreadsheetLayout,
  onToggleLineNumbers,
  onLoadTextWindow,
  onRequestFormat,
  onOpenFileLink,
  onOpenHtmlPreview,
  onOpenExternalHtml,
  onOpenInDefaultApp,
  onDownloadFile,
  onCopyText,
  onQuoteCode,
  onRefresh,
  onScrollTopChange,
}: FileDetailViewProps) {
  const { ref: scrollRef, handleScroll } = useRestoredScrollTop(tab.id, tab.scrollTop, onScrollTopChange);
  const codeRootRef = useRef<HTMLDivElement | null>(null);
  const lastGestureScrollRef = useRef<{ top: number; userDriven: boolean }>({ top: 0, userDriven: false });
  const [copiedKey, setCopiedKey] = useState<"path" | "content" | null>(null);
  const [pendingQuote, setPendingQuote] = useState<ReaderCodeQuotePayload | null>(null);
  const [localSheetLayout, setLocalSheetLayout] = useState<"compact" | "original">("compact");
  const [secondLineCollapsed, setSecondLineCollapsed] = useState(false);
  const [markdownLightbox, setMarkdownLightbox] = useState<{ open: boolean; src: string; alt: string; isDiagram: boolean }>({
    open: false,
    src: "",
    alt: "",
    isDiagram: false,
  });

  const fileData = tab.fileData;
  const previewKind = resolveFilePreviewKind(tab.path, fileData);
  const sheetLayout = onToggleSpreadsheetLayout ? (tab.spreadsheetLayout ?? "compact") : localSheetLayout;
  const isMarkdown = isMarkdownFilePath(tab.path);
  const isHtml = allowHtmlPreview && isHtmlFilePath(tab.path);
  const htmlSizeBytes = fileData?.totalBytes ?? fileData?.size ?? 0;
  const isOversizedHtml = isHtmlFilePath(tab.path) && htmlSizeBytes > HTML_PREVIEW_MAX_BYTES;
  const isTextLike = previewKind === "text" || previewKind === "text-window" || previewKind === "markdown";
  const showMarkdownPreview = previewKind === "markdown" && tab.viewMode === "preview";
  const showLineNumbers = tab.showLineNumbers !== false;
  const displayPath = displayWorkspacePath(tab.path || tab.title);

  // 用户要求文件图片仅在内容区静态完整展示、不允许滚动；音视频继续直接占用剩余区域，切入媒体文件时清零遗留滚动偏移。
  useEffect(() => {
    if (previewKind === "image" || previewKind === "audio" || previewKind === "video") {
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      if (tab.scrollTop !== 0) onScrollTopChange(0);
    }
  }, [onScrollTopChange, previewKind, scrollRef, tab.id, tab.scrollTop]);

  // 用户要求文件 Markdown 与会话共用 Mermaid；按文件滚动区延迟渲染，主题变化只换图，不重建正文或跳动阅读位置。
  // 点击文件内流程图/Mermaid 图表同步复用共享媒体预览容器（#image-preview-dialog），并在切换/隐藏来源标签时关闭弹窗。
  useEffect(() => {
    if (!visible) setMarkdownLightbox(prev => (prev.open ? { ...prev, open: false } : prev));
  }, [visible, tab.id]);

  // 用户要求两种文件预览的第二行随阅读手势渐隐、收起；只处理用户输入，不把缓存恢复和布局变化当成滚动意图。
  const handleReaderScroll = useCallback(() => {
    handleScroll();
    const el = scrollRef.current;
    if (!el || !lastGestureScrollRef.current.userDriven) return;
    const delta = el.scrollTop - lastGestureScrollRef.current.top;
    if (delta >= PREVIEW_SECOND_LINE_SCROLL_THRESHOLD_PX) {
      setSecondLineCollapsed(true);
      lastGestureScrollRef.current.top = el.scrollTop;
    } else if (delta <= -PREVIEW_SECOND_LINE_SCROLL_THRESHOLD_PX || el.scrollTop <= 4) {
      setSecondLineCollapsed(false);
      lastGestureScrollRef.current.top = el.scrollTop;
    }
  }, [handleScroll, scrollRef]);

  const handleOpenMarkdownFileLink = useCallback(
    (href: string, line?: number | null) => {
      if (!onOpenFileLink) return;
      // 用户要求 harness 文件也能查看；相对链接须沿当前文件的真实根目录解析，不能落回会话项目。
      const resolved = resolveRelativeFileLink(href, tab.path, fileData?.root) ?? href;
      onOpenFileLink(resolved, line);
    },
    [fileData?.root, onOpenFileLink, tab.path],
  );
  const windowNav = useMemo(() => computeTextWindowNavigation(fileData), [fileData]);
  const lines = useMemo(() => (fileData && isTextLike ? fileData.text.replace(/\r\n?/g, "\n").split("\n") : []), [fileData, isTextLike]);
  const gutterWidthCh = Math.max(3, String(Math.max(1, lines.length)).length + 1);
  const widestLineText = useMemo(() => {
    if (!isTextLike || showMarkdownPreview || tab.wrapLines) return "";
    let widest = "";
    for (const line of lines) {
      if (line.length > widest.length) widest = line;
    }
    return widest;
  }, [isTextLike, lines, showMarkdownPreview, tab.wrapLines]);

  const codeLineVirtualizer = useVirtualizer({
    count: !isTextLike || showMarkdownPreview ? 0 : lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => FILE_CODE_ROW_HEIGHT_PX,
    getItemKey: idx => `${tab.id}:L${idx + 1}`,
    overscan: 20,
  });

  useEffect(() => {
    setPendingQuote(null);
  }, [tab.id, tab.viewMode, fileData?.text]);

  useEffect(() => {
    if (isTextLike && !showMarkdownPreview) {
      codeLineVirtualizer.measure();
    }
  }, [codeLineVirtualizer, isTextLike, showMarkdownPreview, tab.wrapLines, showLineNumbers, tab.id, fileData?.text]);

  useEffect(() => {
    if (!tab.line || !isTextLike || showMarkdownPreview || lines.length === 0) return;
    const targetIdx = Math.max(0, Math.min(lines.length - 1, tab.line - 1));
    codeLineVirtualizer.scrollToIndex(targetIdx, { align: "center" });
  }, [codeLineVirtualizer, isTextLike, lines.length, tab.id, tab.line, showMarkdownPreview, fileData?.text]);

  const triggerCopy = (kind: "path" | "content", text: string) => {
    if (!text) return;
    copyTextFallback(text, onCopyText);
    setCopiedKey(kind);
    window.setTimeout(() => setCopiedKey(prev => (prev === kind ? null : prev)), 1500);
  };

  const inspectCodeSelection = useCallback(() => {
    if (!onQuoteCode || typeof window === "undefined") return;
    const rootEl = codeRootRef.current;
    if (!rootEl) {
      setPendingQuote(null);
      return;
    }
    const selection = window.getSelection?.();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      setPendingQuote(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!rootEl.contains(range.startContainer) || !rootEl.contains(range.endContainer)) {
      setPendingQuote(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setPendingQuote(null);
      return;
    }

    const resolveLine = (node: Node): number | null => {
      const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
      const lineRow = el?.closest<HTMLElement>("[data-file-line]");
      const raw = lineRow?.getAttribute("data-file-line");
      const parsed = raw ? Number(raw) : NaN;
      return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
    };

    const startLineRaw = resolveLine(range.startContainer) ?? 1;
    const endLineRaw = resolveLine(range.endContainer) ?? startLineRaw;
    const startLine = Math.min(startLineRaw, endLineRaw);
    const endLine = Math.max(startLineRaw, endLineRaw);

    setPendingQuote({
      kind: "file",
      filePath: tab.path,
      startLine,
      endLine,
      text,
      lineRangeLabel: formatDiffLineRangeLabel(startLine, endLine),
    });
  }, [onQuoteCode, tab.path]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="file" data-file-path={tab.path} data-preview-kind={previewKind}>
      <div
        data-second-line-collapsed={secondLineCollapsed ? "true" : "false"}
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-1.5 transition-all duration-100"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <FileIcon path={tab.path || tab.title} folder={previewKind === "directory"} size={14} />
          <span title={displayPath} className="min-w-0 truncate font-mono text-[12px] text-fg-secondary">
            {displayPath}
          </span>
          {fileData?.truncated && !windowNav.enabled ? (
            <Badge variant="warning" size="sm">
              已截断
            </Badge>
          ) : null}
        </div>

        <div className={cn("flex shrink-0 flex-wrap items-center gap-1.5", secondLineCollapsed && "opacity-0 pointer-events-none h-0 overflow-hidden")}>
          {pendingQuote && onQuoteCode ? (
            <Button
              variant="accent"
              size="sm"
              compact
              onClick={() => {
                onQuoteCode(pendingQuote);
                setPendingQuote(null);
              }}
              className="h-7 min-h-7 px-2 text-[12px]"
            >
              引用 {pendingQuote.lineRangeLabel}
            </Button>
          ) : null}

          {isMarkdown && isTextLike ? (
            <Segmented<ReaderFileViewMode>
              size="sm"
              ariaLabel="切换 Markdown 预览与源码"
              value={tab.viewMode}
              onValueChange={onChangeViewMode}
              options={[
                { value: "preview", label: "预览" },
                { value: "source", label: "源码" },
              ]}
            />
          ) : null}

          {isHtml && !isOversizedHtml && onOpenHtmlPreview ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              leadingIcon={<Icon name="globe" size={13} />}
              onClick={() => onOpenHtmlPreview(tab.path)}
              className="h-7 min-h-7 px-2 text-[12px]"
            >
              沙盒预览
            </Button>
          ) : null}

          {isOversizedHtml && (onOpenExternalHtml || onOpenInDefaultApp) ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              leadingIcon={<Icon name="externalLink" size={13} />}
              onClick={() => (onOpenExternalHtml ? onOpenExternalHtml(tab.path) : onOpenInDefaultApp?.(tab.path))}
              className="h-7 min-h-7 px-2 text-[12px]"
            >
              浏览器打开
            </Button>
          ) : null}

          {isTextLike && !showMarkdownPreview && onToggleLineNumbers ? (
            <Button
              variant={showLineNumbers ? "accent" : "secondary"}
              size="sm"
              compact
              aria-pressed={showLineNumbers}
              onClick={onToggleLineNumbers}
              className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
            >
              行号
            </Button>
          ) : null}

          {(isTextLike && !showMarkdownPreview) || previewKind === "spreadsheet" ? (
            <Button
              variant={tab.wrapLines ? "accent" : "secondary"}
              size="sm"
              compact
              aria-pressed={tab.wrapLines}
              onClick={onToggleWrapLines}
              className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
            >
              自动换行
            </Button>
          ) : null}

          {/* 用户要求信息栏右侧为“自动换行 → 原始/紧凑布局”；参照 Markdown 源码/预览按钮，文字表示点击后的目标模式，不使用选中高亮。
              用户要求表格默认紧凑布局且保留手动切换；缺省状态按紧凑处理，第一次点击切换原始布局。 */}
          {previewKind === "spreadsheet" ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              onClick={() => {
                if (onToggleSpreadsheetLayout) onToggleSpreadsheetLayout();
                else setLocalSheetLayout(prev => (prev === "compact" ? "original" : "compact"));
              }}
              className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
            >
              {sheetLayout === "compact" ? "原始布局" : "紧凑布局"}
            </Button>
          ) : null}

          {isTextLike && fileData?.text ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              leadingIcon={<Icon name={copiedKey === "content" ? "check" : "copy"} size={13} />}
              onClick={() => triggerCopy("content", fileData.text)}
              className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
            >
              {copiedKey === "content" ? "已复制正文" : "复制"}
            </Button>
          ) : null}

          <Button
            variant="secondary"
            size="sm"
            compact
            leadingIcon={<Icon name={copiedKey === "path" ? "check" : "copy"} size={13} />}
            onClick={() => triggerCopy("path", tab.path)}
            className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
          >
            {copiedKey === "path" ? "已复制" : "复制路径"}
          </Button>
        </div>
      </div>

      {isOversizedHtml ? (
        <div
          role="status"
          className="session-tools-status shrink-0 border-b border-line bg-side/50 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-warning-text"
        >
          文件超过 4 MiB 内联预览上限，已降级为分块源码查看，可点击“浏览器打开”查看完整页面。
        </div>
      ) : null}

      {isTextLike && fileData && windowNav.enabled ? (
        <TextWindowToolbar navigation={windowNav} loading={tab.loadState === "loading"} onLoadWindow={onLoadTextWindow} />
      ) : null}

      {tab.loadState === "loading" && !fileData ? (
        <StateStage className="px-4">
          <StateBlock kind="loading" title="正在读取文件内容…" />
        </StateStage>
      ) : tab.loadState === "error" && !fileData ? (
        <StateStage className="px-4">
          <StateBlock
            kind="error"
            title="无法读取文件内容"
            description={tab.errorMessage || "文件不存在、不可读或授权已失效。"}
            actions={
              onRefresh ? (
                <Button variant="secondary" size="sm" onClick={onRefresh}>
                  重试
                </Button>
              ) : undefined
            }
          />
        </StateStage>
      ) : !fileData ? (
        <StateStage className="px-4">
          <StateBlock kind="empty" title="暂无可预览的文件内容" />
        </StateStage>
      ) : previewKind === "directory" ? (
        // 用户要求直接预览目录路径（含符号链接目录）时展示目录列表；沿用文件树排序、图标与条目样式，
        // 子目录在当前预览区进入，文件沿用既有打开入口，并按当前响应真实根目录解析以兼容引擎目录。
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5" data-reader-preview="directory">
          {(fileData.directoryEntries ?? []).length === 0 ? (
            <StateStage className="px-4">
              <StateBlock kind="empty" title="该目录为空" />
            </StateStage>
          ) : (
            <div role="list" aria-label="目录内容" className="flex flex-col">
              {[...(fileData.directoryEntries ?? [])]
                .sort((a, b) => (a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true })))
                .map(entry => {
                  const targetPath = resolveRelativeFileLink(entry.path || entry.name, `${tab.path}/_`, fileData.root) ?? entry.path;
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => onOpenFileLink?.(targetPath)}
                      className="elves-focus-ring flex h-8 w-full items-center gap-2 border-0 bg-transparent px-3 text-left text-[13px] text-fg cursor-pointer hover:bg-hover"
                    >
                      <FileIcon path={entry.path} folder={entry.isDirectory} size={14} />
                      <span className="min-w-0 flex-1 truncate">{displayWorkspaceName(entry.name || entry.path)}</span>
                    </button>
                  );
                })}
            </div>
          )}
        </div>
      ) : previewKind === "image" ? (
        <ImageFilePreviewer
          filePath={tab.path}
          fileData={fileData}
          visible={visible}
          sourceOwner={tab.id}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
        />
      ) : previewKind === "audio" || previewKind === "video" ? (
        <MediaFilePreviewer
          filePath={tab.path}
          kind={previewKind}
          fileData={fileData}
          visible={visible}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
        />
      ) : previewKind === "pdf" || previewKind === "document" ? (
        <RichDocumentPreviewer filePath={tab.path} fileData={fileData} onRequestFormat={onRequestFormat} />
      ) : previewKind === "spreadsheet" ? (
        <SpreadsheetPreviewer fileData={fileData} wrapLines={tab.wrapLines} layout={sheetLayout} onRequestFormat={onRequestFormat} />
      ) : previewKind === "archive" ? (
        <ArchiveTreePreviewer fileData={fileData} onRequestFormat={onRequestFormat} />
      ) : previewKind === "unavailable" ? (
        <UnavailableFileCard
          filePath={tab.path}
          fileData={fileData}
          onOpenInDefaultApp={onOpenInDefaultApp}
          onDownloadFile={onDownloadFile}
          onRequestFormat={onRequestFormat}
        />
      ) : (
        <div
          ref={scrollRef}
          onWheel={() => {
            lastGestureScrollRef.current.userDriven = true;
          }}
          onTouchMove={() => {
            lastGestureScrollRef.current.userDriven = true;
          }}
          onScroll={handleReaderScroll}
          className="min-h-0 flex-1 overflow-auto overscroll-contain"
        >
          {showMarkdownPreview ? (
            <div className="px-4 py-3 text-[14px] leading-[1.65] text-fg">
              <MarkdownView
                text={fileData.text}
                fileDocument
                onOpenFileLink={handleOpenMarkdownFileLink}
                onPreviewMedia={target =>
                  setMarkdownLightbox({ open: true, src: target.src, alt: target.alt || tab.path, isDiagram: target.kind === "mermaid" })
                }
                onCopyCode={code => copyTextFallback(code, onCopyText)}
              />
            </div>
          ) : (
            <div
              ref={codeRootRef}
              onMouseUp={inspectCodeSelection}
              onKeyUp={inspectCodeSelection}
              style={{
                height: `${codeLineVirtualizer.getTotalSize() + 16}px`,
                minWidth: "100%",
                width: !tab.wrapLines ? "max-content" : "100%",
                position: "relative",
              }}
              className="py-2 font-mono text-[12px] leading-[22px] text-fg"
            >
              {!tab.wrapLines && widestLineText ? (
                <div
                  aria-hidden="true"
                  data-no-quote="true"
                  className="pointer-events-none invisible flex h-0 select-none overflow-hidden font-mono text-[12px] leading-[22px]"
                >
                  {showLineNumbers ? <span style={{ minWidth: `${gutterWidthCh}ch` }} className="shrink-0 px-2" /> : null}
                  <code className="whitespace-pre px-3">{widestLineText}</code>
                </div>
              ) : null}
              {codeLineVirtualizer.getVirtualItems().map(virtualRow => {
                const lineNo = virtualRow.index + 1;
                const lineText = lines[virtualRow.index] ?? "";
                const isTargetLine = tab.line === lineNo && windowNav.isAtStart;
                const linePrefix = windowNav.enabled && !windowNav.isAtStart ? `+${lineNo}` : String(lineNo);
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    data-file-line={lineNo}
                    ref={codeLineVirtualizer.measureElement}
                    style={{
                      position: "absolute",
                      top: 8,
                      left: 0,
                      minWidth: "100%",
                      width: !tab.wrapLines ? "max-content" : "100%",
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                    className={cn("flex items-stretch", isTargetLine && "bg-[color-mix(in_srgb,var(--accent-solid,var(--primary-bg))_14%,transparent)]")}
                  >
                    {showLineNumbers ? (
                      <span
                        aria-hidden="true"
                        data-no-quote="true"
                        style={{ minWidth: `${gutterWidthCh}ch` }}
                        className="shrink-0 select-none border-r border-line/50 px-2 text-right text-[11px] text-muted tabular-nums"
                      >
                        {linePrefix}
                      </span>
                    ) : null}
                    <code className={cn("flex-1 select-text px-3", tab.wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre")}>{lineText || " "}</code>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <ImageLightboxDialog
        open={markdownLightbox.open && visible}
        onOpenChange={open => setMarkdownLightbox(prev => ({ ...prev, open }))}
        src={markdownLightbox.src}
        originalSrc={markdownLightbox.src}
        alt={markdownLightbox.alt}
        sourceOwner={tab.id}
        allowSvg={markdownLightbox.isDiagram}
        isDiagram={markdownLightbox.isDiagram}
      />
    </div>
  );
}

export interface DiffDetailViewProps {
  tab: ReaderTab;
  onToggleWrapLines: () => void;
  onCopyText?: (value: string) => void;
  /** 透传 @pierre/diffs VirtualizedDiffView 的 OPT-011 Shadow DOM 选区引用回调 */
  onQuoteSelection?: (quote: DiffSelectionQuotePayload | null) => void;
  onRefresh?: () => void;
}

/**
 * Git 差异详情视图（diff）：
 * - 用户要求（2026-12-16）：对齐 6072e9be6 线上效果，Diff 渲染只用 @pierre/diffs@1.7.3 单栏 unified，不新增 Split 分栏切换；
 * - Elves 侧保留变更标签页头部、增删计数（session-tools-additions / session-tools-deletions）、4 MiB 文本差异上限与截断提示、
 *   图片前后对比、二进制/不支持类型元数据展示及过期回包守卫；
 * - 文本差异将 data-quote-file-path / data-quote-diff-section / data-quote-diff-repo / data-quote-source-thread-id 挂载于宿主元素。
 */
export function DiffDetailView({ tab, onToggleWrapLines, onCopyText, onQuoteSelection, onRefresh }: DiffDetailViewProps) {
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
  const computedStats = useMemo(() => {
    if (!diffData || isImageDiff || isBinaryOrUnsupported) return null;
    if (typeof diffData.additions === "number" || typeof diffData.deletions === "number") {
      return {
        additions: typeof diffData.additions === "number" ? diffData.additions : 0,
        deletions: typeof diffData.deletions === "number" ? diffData.deletions : 0,
      };
    }
    if (!guardedText?.diffText) return null;
    return countPierreDiffStats(guardedText.diffText, effectiveFilePath);
  }, [diffData, effectiveFilePath, guardedText, isBinaryOrUnsupported, isImageDiff]);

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
      <div className="mt-2 flex flex-col gap-1 text-[12px] text-muted" data-diff-non-text-meta="true">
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

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="diff" data-file-path={effectiveFilePath} data-diff-section={section}>
      {/* 遵循 DESIGN.md 第 26/28/101 条与用户要求（迁自 6072e9be6 changes-views.js:365）：
          首次读取文件差异时保持工具栏占位高度并渲染纯骨架（右侧换行按钮同步以骨架块占位，不同行混搭），
          避免先隐藏工具栏再突然弹出顶推代码正文，也不在上方重复显示“正在读取文件差异…”。 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Badge variant={section === "staged" ? "success" : section === "untracked" ? "info" : "warning"} size="sm">
            {formatDiffSectionLabel(section)}
          </Badge>
          {tab.repository ? (
            <Badge variant="neutral" size="sm">
              {tab.repository}
            </Badge>
          ) : null}
          <span title={effectiveFilePath} className="min-w-0 truncate font-mono text-[12px] text-fg-secondary">
            {effectiveFilePath || tab.title}
          </span>
          {isInitialLoading ? (
            <span className="session-tools-diff-stats" aria-hidden="true">
              <span className="ui-skel session-tools-diff-skeleton-stat" />
            </span>
          ) : computedStats ? (
            <span className="session-tools-diff-stats font-mono text-[11px] tabular-nums">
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
              variant={tab.wrapLines ? "accent" : "secondary"}
              size="sm"
              compact
              aria-pressed={tab.wrapLines}
              onClick={onToggleWrapLines}
              className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
            >
              换行
            </Button>
          ) : null}
          {!isInitialLoading ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              leadingIcon={<Icon name={copiedPath ? "check" : "copy"} size={13} />}
              onClick={handleCopyPath}
              className="h-7 min-h-7 min-w-0 px-2 text-[12px]"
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
          <ImageDiffPreviewer filePath={effectiveFilePath} diffData={diffData} />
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
