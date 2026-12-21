import { Button, FileIcon, Icon, Segmented, StateBlock, StateStage } from "@elves/ui";
import { useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import {
  HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX,
  HTML_PREVIEW_SANDBOX,
  type ReaderFileViewMode,
  type ReaderTab,
  displayWorkspaceName,
  displayWorkspacePath,
  isSafeHtmlPreviewUrl,
} from "./readerStore";

export interface HtmlPreviewViewProps {
  tab: ReaderTab;
  onOpenSource: (path: string) => void;
  /** 用户要求（2026-12-19 02:15 裁决，LP-0187）：在非法地址拦截、预览加载失败及空态降级卡片中点击「浏览器打开」时触发。 */
  onOpenExternal?: (path: string, previewUrl?: string) => void;
  onReload?: () => void;
  onClose?: () => void;
  /** 移动端整页由顶部头栏承载文件名与返回，可传 true 隐藏重复头栏 */
  hideDetailHeader?: boolean;
  /** 兼容既有调用签名 */
  showCloseButton?: boolean;
}

/**
 * OPT-018 HTML 隔离预览视图（html-preview）：
 * - 用户要求：HTML 与 Markdown 文件查看保持一致，统一仅提供「预览 / 源码」分段切换，
 *   去除「安全沙盒」徽章、「沙盒预览」文案与顶栏「浏览器打开」按钮；
 * - 用户要求（2026-12-19 02:15 裁决，LP-0187）：保留新版顶栏与「预览 / 源码」分段切换，
 *   将非法地址拦截、预览加载失败及空态三处降级卡片的「查看源码」按钮改为「浏览器打开」；
 * - 底层仍严格保留隔离沙盒 <iframe>（内联 allow-scripts / 独立隔离源 allow-scripts allow-same-origin allow-forms + referrerpolicy="no-referrer"）；
 * - 配合 WorkspaceReader 隐藏保活层挂载，切换会话或标签时隐藏不卸载、切回不重载。
 */
export function HtmlPreviewView({ tab, onOpenSource, onOpenExternal, onReload, hideDetailHeader = false }: HtmlPreviewViewProps) {
  const [localReloadSeq, setLocalReloadSeq] = useState(0);
  const previewData = tab.htmlPreviewData;
  const hasInlineHtml = typeof previewData?.html === "string" && previewData.html.length > 0;
  const hasUrlInput = typeof previewData?.previewUrl === "string" && previewData.previewUrl.trim().length > 0;
  const safeUrl = hasUrlInput && isSafeHtmlPreviewUrl(previewData?.previewUrl) ? previewData.previewUrl?.trim() : null;
  const invalidUrlBlocked = hasUrlInput && !safeUrl && !hasInlineHtml;
  const frameKey = `${tab.id}:${previewData?.reloadSeq ?? 0}:${localReloadSeq}`;
  const displayPath = displayWorkspacePath(tab.path || tab.title);
  const displayBaseName = displayWorkspaceName((tab.path || tab.title || "").split(/[\\/]/).filter(Boolean).at(-1) || tab.title || "文件");
  // 与 FileDetailView（UIP-0333）对齐：根目录文件（路径与文件名相同）省略第二行重复路径，避免同标签内切预览/源码时页头高度跳动。
  const showDetailPathSubtitle = Boolean(displayPath && displayPath.replace(/^(?:\.[\\/])+/u, "") !== displayBaseName);
  const sizeBytes =
    typeof previewData?.size === "number"
      ? previewData.size
      : typeof tab.fileData?.totalBytes === "number"
        ? tab.fileData.totalBytes
        : typeof tab.fileData?.size === "number"
          ? tab.fileData.size
          : null;
  const fileSizeLabel = sizeBytes !== null ? formatByteSize(sizeBytes) : "";

  const handleReload = () => {
    setLocalReloadSeq(seq => seq + 1);
    onReload?.();
  };

  // 用户要求（2026-12-19 02:15 裁决，LP-0187）：保留新版顶栏与「预览 / 源码」分段切换，
  // 将非法地址拦截、预览加载失败及空态三处降级卡片的「查看源码」按钮改为「浏览器打开」。
  // 按 6072e9be6 恢复（LP-0762）：旧位置 assets/harness/session-files.js:1166，补齐无障碍标签。
  const openBrowserAction = onOpenExternal ? (
    <Button variant="secondary" size="sm" aria-label="在系统默认浏览器中打开当前 HTML 文件" onClick={() => onOpenExternal(tab.path, safeUrl ?? undefined)}>
      浏览器打开
    </Button>
  ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="html-preview" data-file-path={tab.path}>
      {/* 第 1 层详情页头（与 FileDetailView 保持一致）：粗体文件名 + 路径 + 刷新图标按钮 */}
      {!hideDetailHeader ? (
        <div className="session-tools-heading flex min-h-[52px] shrink-0 items-center justify-between gap-2 border-b border-line bg-bg/60 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <FileIcon path={tab.path || tab.title} size={16} />
            <div className="flex min-w-0 flex-1 flex-col">
              <strong title={displayBaseName} className="truncate text-[0.92857rem] font-semibold leading-[1.3] text-fg">
                {displayBaseName}
              </strong>
              {showDetailPathSubtitle ? (
                <span title={displayPath} className="truncate font-mono text-[0.78571rem] leading-[1.3] text-muted">
                  {displayPath}
                </span>
              ) : null}
            </div>
          </div>
          <Button
            variant="plain"
            size="sm"
            iconOnly
            aria-label="刷新预览"
            title="刷新"
            onClick={handleReload}
            className="h-7 w-7 min-h-7 min-w-7 shrink-0 text-fg-secondary hover:enabled:text-fg"
          >
            <Icon name="refresh" size={16} />
          </Button>
        </div>
      ) : null}

      {/* 第 2 层操作栏（与 FileDetailView 保持同高 min-h-[30px] py-[1px]）：在同一个标签内原地切换「预览 / 源码」，切换零跳动 */}
      <div className="session-tools-detail-controls flex min-h-[30px] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-line bg-side/40 px-3 py-[1px]">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--control-font-size-sm,12px)] text-muted">
          {fileSizeLabel ? (
            <span className="font-mono text-[0.78571rem] tabular-nums" data-file-size="true">
              {fileSizeLabel}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Segmented<ReaderFileViewMode>
            size="sm"
            ariaLabel="切换 HTML 预览与源码"
            value="preview"
            onValueChange={mode => {
              if (mode === "source") onOpenSource(tab.path);
            }}
            options={[
              { value: "preview", label: "预览", title: "切换到预览" },
              { value: "source", label: "源码", title: "切换到源码" },
            ]}
          />
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col bg-bg">
        {tab.loadState === "loading" && !hasInlineHtml && !safeUrl ? (
          <StateStage className="px-4">
            <StateBlock kind="loading" title="正在加载 HTML 预览…" />
          </StateStage>
        ) : invalidUrlBlocked ? (
          <StateStage className="px-4">
            <StateBlock
              kind="permission"
              title="已拦截不受信任的预览地址"
              description="HTML 预览仅允许隔离内联源码或受控本机隔离预览地址。"
              actions={openBrowserAction}
            />
          </StateStage>
        ) : tab.loadState === "error" && !hasInlineHtml && !safeUrl ? (
          <StateStage className="px-4">
            <div className="session-files-html-error">
              <StateBlock
                kind="error"
                title="HTML 预览加载失败"
                description={tab.errorMessage || "请尝试重试或在浏览器中打开。"}
                actions={
                  <>
                    <Button variant="secondary" size="sm" onClick={handleReload}>
                      重试
                    </Button>
                    {openBrowserAction}
                  </>
                }
              />
            </div>
          </StateStage>
        ) : hasInlineHtml ? (
          <iframe
            key={frameKey}
            title={`HTML 预览：${tab.path || tab.title}`}
            sandbox={HTML_PREVIEW_SANDBOX}
            data-sandbox-policy={HTML_PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={previewData?.html}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : safeUrl ? (
          <iframe
            key={frameKey}
            title={`HTML 预览：${tab.path || tab.title}`}
            sandbox={HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX}
            data-sandbox-policy={HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX}
            referrerPolicy="no-referrer"
            src={safeUrl}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : (
          <StateStage className="px-4">
            <StateBlock kind="empty" title="暂无 HTML 预览内容" actions={openBrowserAction} />
          </StateStage>
        )}
      </div>
    </div>
  );
}
