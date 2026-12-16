import { Badge, Button, Icon, StateStage } from "@elves/ui";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  MEDIA_LOAD_TIMEOUT_MS,
  VIDEO_PREVIEW_LOADING_DELAY_MS,
  activeMediaDialogClosers,
  closeActiveMediaPreviews,
} from "../media";
import type { TextWindowNavigationState } from "./readerModels";
import type { ReaderFileContent, ReaderFileFormatRequest, ReaderFileWindowRequest } from "./readerTypes";

/*
 * 大文件分窗导航与不可预览降级卡；媒体弹窗互斥注册表统一由 ../media 单一真源提供（底座 B，已移除旧 ContainerDialog 视频弹窗）。
 */

export { IMAGE_PREVIEW_LOAD_DELAY_MS, MEDIA_LOAD_TIMEOUT_MS, VIDEO_PREVIEW_LOADING_DELAY_MS, activeMediaDialogClosers, closeActiveMediaPreviews };

/* ---------- 1. 大文件分窗导航条 ---------- */

export interface TextWindowToolbarProps {
  readonly navigation: TextWindowNavigationState;
  readonly loading?: boolean;
  readonly onLoadWindow?: (request: ReaderFileWindowRequest) => void;
}

export function TextWindowToolbar({ navigation, loading = false, onLoadWindow }: TextWindowToolbarProps) {
  if (!navigation.enabled) return null;
  return (
    <div
      data-reader-text-window-bar="true"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-side/70 px-3 py-1.5 text-[length:var(--control-font-size-sm,12px)] text-fg-secondary"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Badge variant="warning" size="sm">
          分窗预览
        </Badge>
        <span className="truncate font-mono tabular-nums" title={navigation.rangeLabel}>
          {navigation.rangeLabel}
        </span>
        <span className="text-muted tabular-nums">({navigation.progressPercent}%)</span>
      </div>

      {onLoadWindow ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canHead}
            onClick={() => onLoadWindow({ direction: "head" })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            开头
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canPrev}
            onClick={() => onLoadWindow({ direction: "prev", offset: navigation.start })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            加载上一段
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canNext}
            onClick={() => onLoadWindow({ direction: "next", offset: navigation.end })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            加载下一段
          </Button>
          <Button
            variant="secondary"
            size="sm"
            compact
            disabled={loading || !navigation.canTail}
            onClick={() => onLoadWindow({ direction: "tail" })}
            className="h-6 min-h-6 min-w-0 px-2 text-[length:var(--menu-description-font-size,11px)]"
          >
            跳至末尾
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- 2. 不可预览 / 二进制 / 超大文件降级卡 ---------- */

export interface UnavailableFileCardProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
}

/*
 * 用户确认不支持预览使用内容区 4/6 线视觉居中的图标、标题和原因，顶部文件名、路径与大小保留。
 * 72×72px 圆角图标底（rounded-[20px]）、48×56px 文档图标 SVG、16px 间距与 24px 留白沿用基线确认稿（6072e9be6:features.css:1826-1834）；
 * 220px 最小高度容纳状态组，窄矮面板允许滚动（4:6 弹簧留白自动归零不裁切）；标题和说明随页面字号缩放，14px 基准下约为 16px / 13px。
 */
export function UnavailableFileCard({ filePath, fileData, onOpenInDefaultApp, onDownloadFile, onRequestFormat }: UnavailableFileCardProps) {
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(filePath || fileData.path || "");
  const format = (fileData.format || extMatch?.[1] || "FILE").toUpperCase();
  const reason =
    fileData.unavailableReason?.trim() ||
    (fileData.binary ? `当前文件为二进制格式（${format}），暂不支持文本预览。` : `当前暂不支持 ${format} 格式的内容预览。`);
  const sizeHint = typeof fileData.size === "number" ? `文件大小：${formatByteSize(fileData.size)}。` : "";
  const extraHint = fileData.unavailableHint?.trim() || "";
  const fullDesc = [reason, sizeHint, extraHint].filter(Boolean).join(" ");
  const hasActions = Boolean(
    (fileData.pdfTextAvailable && onRequestFormat) || (fileData.tableTextAvailable && onRequestFormat) || onOpenInDefaultApp || onDownloadFile,
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-reader-preview="unavailable">
      <StateStage className="min-h-[max(100%,220px)] px-6 py-6">
        <section role="status" className="file-unavailable-preview mx-auto flex min-w-0 flex-col items-center text-center">
          <div
            aria-hidden="true"
            className="file-unavailable-icon mb-4 grid h-[72px] w-[72px] shrink-0 place-items-center rounded-[20px] bg-[color-mix(in_srgb,var(--muted)_7%,transparent)] text-muted"
          >
            <svg viewBox="0 0 48 56" width={48} height={56} fill="none" className="block h-[56px] w-[48px]">
              <path d="M12 4h17l9 9v37a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
              <path d="M29 4v9h9" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
              <path d="M17 21h14M17 27h10" stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.5} strokeLinecap="round" />
              <rect x={3} y={34} width={42} height={17} rx={4} fill="var(--bg)" stroke="currentColor" strokeOpacity={0.5} />
              <text x={24} y={46} textAnchor="middle" fontFamily="Arial,sans-serif" fontSize={10} fontWeight={600} fill="currentColor">
                {format.slice(0, 6)}
              </text>
            </svg>
          </div>
          <div className="file-unavailable-copy w-full max-w-[320px] min-w-0">
            <h2 className="m-0 font-semibold leading-[1.5] text-fg text-[length:calc(var(--font-size,14px)*8/7)]">暂不支持预览此文件</h2>
            <p className="mt-2 mb-0 text-fg-secondary text-[length:calc(var(--font-size,14px)*13/14)] leading-[calc(var(--font-size,14px)*11/7)] break-words">
              {fullDesc}
            </p>
          </div>
          {hasActions ? (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {fileData.pdfTextAvailable && onRequestFormat ? (
                <Button variant="secondary" size="sm" onClick={() => onRequestFormat({ representation: "text" })}>
                  提取文字
                </Button>
              ) : null}
              {fileData.tableTextAvailable && onRequestFormat ? (
                <Button variant="secondary" size="sm" onClick={() => onRequestFormat({ representation: "text" })}>
                  按文本查看
                </Button>
              ) : null}
              {onOpenInDefaultApp ? (
                <Button variant="primary" size="sm" leadingIcon={<Icon name="externalLink" size="1em" />} onClick={() => onOpenInDefaultApp(filePath)}>
                  在本地默认应用打开
                </Button>
              ) : null}
              {onDownloadFile ? (
                <Button variant="secondary" size="sm" leadingIcon={<Icon name="arrowDown" size="1em" />} onClick={() => onDownloadFile(filePath)}>
                  下载
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>
      </StateStage>
    </div>
  );
}
