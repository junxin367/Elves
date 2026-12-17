import { Button, Icon, StateStage } from "@elves/ui";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import {
  IMAGE_PREVIEW_LOAD_DELAY_MS,
  MEDIA_LOAD_TIMEOUT_MS,
  VIDEO_PREVIEW_LOADING_DELAY_MS,
  activeMediaDialogClosers,
  closeActiveMediaPreviews,
} from "../media";
import type { ReaderFileContent, ReaderFileFormatRequest } from "./readerTypes";

/*
 * 不可预览降级卡；媒体弹窗互斥注册表统一由 ../media 单一真源提供（底座 B，已移除旧 ContainerDialog 视频弹窗）。
 * 超过 4 MiB 大文本已改为正文滚动自动加载，不再提供独立的分窗翻页工具条。
 */

export { IMAGE_PREVIEW_LOAD_DELAY_MS, MEDIA_LOAD_TIMEOUT_MS, VIDEO_PREVIEW_LOADING_DELAY_MS, activeMediaDialogClosers, closeActiveMediaPreviews };

/* ---------- 不可预览 / 二进制 / 超大文件降级卡 ---------- */

export interface UnavailableFileCardProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
}

/*
 * 用户确认不支持预览使用内容区 4/6 线视觉居中展示，顶部文件名、路径与大小保留；
 * 用户要求全站缺省/加载/错误态不再让图标在顶部独占一行，改为 17px 线性文件图标与标题同行居中，说明文字与操作按钮居中排布在下方；
 * 220px 最小高度容纳状态组，窄矮面板允许滚动（4:6 弹簧留白自动归零不裁切）。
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
  // 用户要求：表格去除「按文本查看」按钮功能，此处仅保留 PDF 的「提取文字」及其他通用操作。
  const hasActions = Boolean((fileData.pdfTextAvailable && onRequestFormat) || onOpenInDefaultApp || onDownloadFile);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-reader-preview="unavailable">
      <StateStage className="min-h-[max(100%,220px)] px-6 py-6">
        <section role="status" className="file-unavailable-preview mx-auto flex w-full max-w-[400px] min-w-0 flex-col items-center gap-2 text-center">
          <div data-slot="file-unavailable-head" className="inline-flex min-w-0 items-center justify-center gap-[7px]">
            <span aria-hidden="true" className="file-unavailable-icon inline-grid h-[18px] w-[18px] shrink-0 place-items-center text-fg-secondary">
              <svg
                viewBox="0 0 20 20"
                width={17}
                height={17}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.6}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M5.5 3.5h6l3.5 3.5v9.5a1 1 0 0 1-1 1h-8.5a1 1 0 0 1-1-1v-12a1 1 0 0 1 1-1Z" />
                <path d="M11.5 3.5V7H15" />
              </svg>
            </span>
            <h2 className="m-0 font-semibold leading-[1.4] text-fg text-[length:var(--control-font-size-lg,14px)]">暂不支持预览此文件</h2>
          </div>
          <div className="file-unavailable-copy w-full max-w-[380px] min-w-0">
            <p className="m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.55] text-muted break-words">{fullDesc}</p>
          </div>
          {hasActions ? (
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
              {fileData.pdfTextAvailable && onRequestFormat ? (
                <Button variant="secondary" size="sm" onClick={() => onRequestFormat({ representation: "text" })}>
                  提取文字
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
