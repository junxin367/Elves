import { Badge, Button, Icon, StateBlock, StateStage } from "@elves/ui";
import { useState } from "react";
import { HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX, HTML_PREVIEW_SANDBOX, type ReaderTab, isSafeHtmlPreviewUrl } from "./readerStore";

export interface HtmlPreviewViewProps {
  tab: ReaderTab;
  onOpenSource: (path: string) => void;
  onOpenExternal?: (path: string, previewUrl?: string) => void;
  onReload?: () => void;
  onClose: () => void;
  /** 移动端整页由顶部头栏承载「返回」，可传 false 避免重复关闭按钮 */
  showCloseButton?: boolean;
}

/**
 * OPT-018 HTML 安全沙盒预览视图（html-preview）：
 * - 内联源码强制使用严格隔离沙盒 <iframe sandbox="allow-scripts">（绝不允许同源权限）；
 * - 独立隔离源预览地址使用受控 <iframe sandbox="allow-scripts allow-same-origin">（需通过 isSafeHtmlPreviewUrl 校验）；
 * - 配合 WorkspaceReader 隐藏保活层挂载，切换会话或标签时隐藏不卸载、切回不重载；
 * - 展示安全沙盒标识与一键浏览器打开、查看源码、刷新、关闭按钮及失败/超大降级卡片。
 */
export function HtmlPreviewView({ tab, onOpenSource, onOpenExternal, onReload, onClose, showCloseButton = true }: HtmlPreviewViewProps) {
  const [localReloadSeq, setLocalReloadSeq] = useState(0);
  const previewData = tab.htmlPreviewData;
  const hasInlineHtml = typeof previewData?.html === "string" && previewData.html.length > 0;
  const hasUrlInput = typeof previewData?.previewUrl === "string" && previewData.previewUrl.trim().length > 0;
  const safeUrl = hasUrlInput && isSafeHtmlPreviewUrl(previewData?.previewUrl) ? previewData.previewUrl?.trim() : null;
  const invalidUrlBlocked = hasUrlInput && !safeUrl && !hasInlineHtml;
  const frameKey = `${tab.id}:${previewData?.reloadSeq ?? 0}:${localReloadSeq}`;

  const handleReload = () => {
    setLocalReloadSeq(seq => seq + 1);
    onReload?.();
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-reader-view="html-preview" data-file-path={tab.path}>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/50 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Badge variant="info" size="sm" title="严格隔离沙盒运行，禁止访问主站 Cookie、DOM 与桌面接口">
            <Icon name="shield" size={12} />
            <span>安全沙盒</span>
          </Badge>
          <span title={tab.path} className="min-w-0 truncate font-mono text-[0.85714rem] text-fg-secondary">
            {tab.path || tab.title}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            compact
            leadingIcon={<Icon name="refresh" size="1em" />}
            onClick={handleReload}
            className="h-7 min-h-7 min-w-0 px-2"
          >
            刷新
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            leadingIcon={<Icon name="file" size="1em" />}
            onClick={() => onOpenSource(tab.path)}
            className="h-7 min-h-7 min-w-0 px-2"
          >
            源码
          </Button>
          {onOpenExternal ? (
            <Button
              variant="secondary"
              size="sm"
              compact
              leadingIcon={<Icon name="externalLink" size="1em" />}
              onClick={() => onOpenExternal(tab.path, safeUrl ?? undefined)}
              className="h-7 min-h-7 min-w-0 px-2"
            >
              浏览器打开
            </Button>
          ) : null}
          {showCloseButton ? (
            <Button variant="ghost" size="sm" iconOnly aria-label="关闭 HTML 预览" title="关闭预览" onClick={onClose} className="h-7 w-7 min-h-7 min-w-7">
              <Icon name="close" size={16} />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col bg-bg">
        {tab.loadState === "loading" && !hasInlineHtml && !safeUrl ? (
          <StateStage className="px-4">
            <StateBlock kind="loading" title="正在准备隔离沙盒预览…" />
          </StateStage>
        ) : invalidUrlBlocked ? (
          <StateStage className="px-4">
            <StateBlock
              kind="permission"
              title="已拦截不受信任的预览地址"
              description="HTML 预览仅允许沙盒内联源码或受控本机隔离预览地址。"
              actions={
                <Button variant="secondary" size="sm" onClick={() => onOpenSource(tab.path)}>
                  查看源码
                </Button>
              }
            />
          </StateStage>
        ) : tab.loadState === "error" && !hasInlineHtml && !safeUrl ? (
          <StateStage className="px-4">
            <div className="session-files-html-error">
              <StateBlock
                kind="error"
                title="HTML 沙盒预览加载失败"
                description={tab.errorMessage || "请尝试重试或切换查看源码。"}
                actions={
                  <>
                    <Button variant="secondary" size="sm" onClick={handleReload}>
                      重试
                    </Button>
                    <Button variant="secondary" size="sm" onClick={() => onOpenSource(tab.path)}>
                      查看源码
                    </Button>
                    {onOpenExternal ? (
                      <Button variant="secondary" size="sm" onClick={() => onOpenExternal(tab.path, safeUrl ?? undefined)}>
                        浏览器打开
                      </Button>
                    ) : null}
                  </>
                }
              />
            </div>
          </StateStage>
        ) : hasInlineHtml ? (
          <iframe
            key={frameKey}
            title={`HTML 安全沙盒预览：${tab.path || tab.title}`}
            sandbox={HTML_PREVIEW_SANDBOX}
            data-sandbox-policy={HTML_PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={previewData?.html}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : safeUrl ? (
          <iframe
            key={frameKey}
            title={`HTML 安全沙盒预览：${tab.path || tab.title}`}
            sandbox={HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX}
            data-sandbox-policy={HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX}
            referrerPolicy="no-referrer"
            src={safeUrl}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : (
          <StateStage className="px-4">
            <StateBlock
              kind="empty"
              title="暂无可预览的 HTML 内容"
              actions={
                <Button variant="secondary" size="sm" onClick={() => onOpenSource(tab.path)}>
                  查看源码
                </Button>
              }
            />
          </StateStage>
        )}
      </div>
    </div>
  );
}
