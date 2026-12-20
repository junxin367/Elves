import { Button, Icon, StateStage } from "@elves/ui";
import type { RefObject } from "react";
import { formatMediaTime } from "../../../../../assets/harness/format.js";
import { formatDiffLineRangeLabel } from "../../engines/diff";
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

const GENERAL_UNAVAILABLE_REASONS = new Set(["仅提供文件信息，不展开或执行此类型的文件", "此文件类型暂不支持内容预览", "此文件为二进制格式，暂不支持内容预览"]);

/** 按 6072e9be6 恢复（LP-0745）：旧位置 assets/harness/file-preview.js:203-222。 */
export function resolveUnavailableFileCopy(
  filePath: string,
  fileData: ReaderFileContent,
): { readonly format: string; readonly reason: string; readonly hint: string; readonly general: boolean } {
  const rawFormat = typeof fileData.format === "string" ? fileData.format : String(filePath || fileData.path || "").match(/\.([a-z0-9]{1,6})$/iu)?.[1] || "";
  const format = /^[a-z0-9]{1,6}$/iu.test(rawFormat) ? rawFormat.toUpperCase() : "";
  const original = (fileData.unavailableReason ?? fileData.message ?? "").trim();
  const general = !original || GENERAL_UNAVAILABLE_REASONS.has(original.replace(/[。.]$/u, ""));
  // 用户确认不支持预览使用居中缺省态；只改写通用格式提示，超限、加密、解析失败等实际原因必须保留。（LP-0745 按 6072e9be6 恢复）
  const reason = general ? (format ? `当前不支持 ${format} 格式的内容预览。` : "当前暂不支持此文件的内容预览。") : original;
  const derivedHint = fileData.legacyLargeFile
    ? "更新 Harness 后可使用分块预览。"
    : fileData.pdfTextAvailable
      ? "可尝试上方的“提取文字”。"
      : general
        ? "可使用支持该格式的应用打开。"
        : "";
  const explicitHint = fileData.unavailableHint?.trim() || "";
  const hint = derivedHint || explicitHint;
  return { format, reason, hint, general };
}

export interface UnavailableFileCardProps {
  readonly filePath: string;
  readonly fileData: ReaderFileContent;
  readonly onOpenInDefaultApp?: (path: string) => void;
  readonly onDownloadFile?: (path: string) => void;
  readonly onRequestFormat?: (request: ReaderFileFormatRequest) => void;
}

/*
 * 用户确认不支持预览使用内容区 4/6 线视觉居中展示，顶部文件名、路径与大小保留；
 * 按 6072e9be6 恢复（LP-0364 / C7-0017）：标题上方展示独立 48x56 文件图标盒与短格式名（如 BIN / FILE），
 * 220px 最小高度容纳状态组，窄矮面板允许滚动（4:6 弹簧留白自动归零不裁切）。
 */
export function UnavailableFileCard({ filePath, fileData, onOpenInDefaultApp, onDownloadFile, onRequestFormat }: UnavailableFileCardProps) {
  const { format, reason, hint } = resolveUnavailableFileCopy(filePath, fileData);
  // 用户要求：表格去除「按文本查看」按钮功能，此处仅保留 PDF 的「提取文字」及其他通用操作。
  const hasActions = Boolean((fileData.pdfTextAvailable && onRequestFormat) || onOpenInDefaultApp || onDownloadFile);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-reader-preview="unavailable">
      <StateStage className="min-h-[max(100%,220px)] px-6 py-6">
        <section role="status" className="file-unavailable-preview mx-auto flex w-full max-w-[400px] min-w-0 flex-col items-center gap-2 text-center">
          <div aria-hidden="true" className="file-unavailable-icon inline-flex h-[56px] w-[48px] shrink-0 items-center justify-center text-fg-secondary">
            <svg viewBox="0 0 48 56" width={48} height={56} fill="none" aria-hidden="true">
              <path d="M12 4h17l9 9v37a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
              <path d="M29 4v9h9" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" />
              <path d="M17 21h14M17 27h10" stroke="currentColor" strokeOpacity={0.45} strokeWidth={1.5} strokeLinecap="round" />
              <rect x={3} y={34} width={42} height={17} rx={4} fill="var(--bg)" stroke="currentColor" strokeOpacity={0.5} />
              <text x={24} y={46} textAnchor="middle" fontFamily="Arial,sans-serif" fontSize={10} fontWeight={600} fill="currentColor">
                {format || "FILE"}
              </text>
            </svg>
          </div>
          <h2 className="m-0 font-semibold leading-[1.4] text-fg text-[length:var(--control-font-size-lg,14px)]">暂不支持预览此文件</h2>
          <div className="file-unavailable-copy w-full max-w-[380px] min-w-0">
            <p className="m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.55] text-muted break-words">
              {reason}
              {hint ? (
                <>
                  <br />
                  {hint}
                </>
              ) : null}
            </p>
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

/* ---------- 共享媒体播放探活与视频控制栏（LP-0746 / LP-0747 / LP-0749 / LP-0750） ---------- */

export type WorkspaceMediaProbeResult = { readonly kind: "invalidate"; readonly status: number } | { readonly kind: "error"; readonly reason: string } | null;

/** 按 6072e9be6 恢复（LP-0746）：旧位置 assets/harness/file-preview.js:368-372。 */
export function startMediaPlayback(
  media: Pick<HTMLMediaElement, "play" | "error">,
  opts: {
    readonly isRetired: () => boolean;
    readonly isSuspended: () => boolean;
    readonly onFailure: (reason: string) => void;
  },
): Promise<void> {
  return Promise.resolve(media.play()).catch(error => {
    if (!opts.isRetired() && !opts.isSuspended() && !media.error && (error as { name?: string })?.name !== "AbortError") {
      opts.onFailure("请点击播放器中的播放按钮继续。");
    }
  });
}

/** 按 6072e9be6 恢复（LP-0747 / LP-0750）：旧位置 assets/harness/file-preview.js:789-813，音视频共享 HEAD 探活与 401/403/404/409/410 失效判定。 */
export async function probeWorkspaceMediaHead(url: string, errorCode: number | undefined, signal: AbortSignal): Promise<WorkspaceMediaProbeResult> {
  let reason =
    errorCode === 4 ? "当前设备不支持这种媒体格式或编码。" : errorCode === 3 ? "媒体解码失败，可能已损坏或编码不受支持。" : "播放中断，请检查线路后重试。";
  try {
    const reply = await fetch(url, {
      method: "HEAD",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    if (signal.aborted) return null;
    if ([401, 403, 404, 409, 410].includes(reply.status)) {
      return { kind: "invalidate", status: reply.status };
    }
    if (reply.status === 429) reason = "当前设备的播放请求过多，请暂停其他媒体后重试。";
  } catch {
    if (signal.aborted) return null;
  }
  return { kind: "error", reason };
}

export function FileVideoControlsBar({
  filePath,
  playBtnRef,
  playing,
  playLabel,
  currentTime,
  effectiveDuration,
  canSeek,
  muted,
  onTogglePlay,
  onSeekInput,
  onSeekChange,
  onSeekPointerUp,
  onSeekCancel,
  onToggleMute,
  onFullscreen,
}: {
  readonly filePath: string;
  readonly playBtnRef: RefObject<HTMLButtonElement | null>;
  readonly playing: boolean;
  readonly playLabel: string;
  readonly currentTime: number;
  readonly effectiveDuration: number;
  readonly canSeek: boolean;
  readonly muted: boolean;
  readonly onTogglePlay: () => void;
  readonly onSeekInput: (nextTime: number) => void;
  readonly onSeekChange: (nextTime: number) => void;
  readonly onSeekPointerUp: () => void;
  readonly onSeekCancel: () => void;
  readonly onToggleMute: () => void;
  readonly onFullscreen: () => void;
}) {
  return (
    <div
      style={{ background: "linear-gradient(to top, rgba(0, 0, 0, 0.78) 0%, rgba(0, 0, 0, 0.42) 65%, transparent 100%)" }}
      className="file-video-controls absolute inset-x-0 bottom-0 z-[3] flex min-w-0 items-center gap-1 px-2 pt-5 pb-1.5 text-[#f3f4f6]"
    >
      <button
        ref={playBtnRef}
        type="button"
        aria-label={playLabel}
        title={playLabel}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onTogglePlay();
        }}
        className="file-video-btn elves-focus-ring inline-grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-inherit hover:bg-white/15"
      >
        <Icon name={playing ? "pause" : "play"} size={16} />
      </button>

      {/* 按 6072e9be6 恢复（LP-0749）：旧位置 assets/harness/file-preview.js:985-991，补齐 pointercancel 与 blur 复位 seeking */}
      <input
        type="range"
        aria-label="播放进度"
        aria-valuetext={`${formatMediaTime(currentTime)} / ${formatMediaTime(effectiveDuration)}`}
        min={0}
        max={effectiveDuration || 1}
        step={0.1}
        value={Math.min(currentTime, effectiveDuration || 1)}
        disabled={!canSeek}
        onInput={event => onSeekInput(Number(event.currentTarget.value))}
        onChange={event => onSeekChange(Number(event.currentTarget.value))}
        onPointerUp={onSeekPointerUp}
        onPointerCancel={onSeekCancel}
        onBlur={onSeekCancel}
        className="file-video-progress m-0 w-0 min-w-[min(36px,100%)] flex-1 cursor-pointer border-0 bg-transparent p-0 accent-[var(--accent-solid)]"
      />

      <span className="file-video-time flex-none select-none px-0.5 text-[0.75rem] whitespace-nowrap text-[#e5e7eb] tabular-nums">
        {formatMediaTime(currentTime)} / {formatMediaTime(effectiveDuration)}
      </span>

      <button
        type="button"
        aria-label={muted ? "取消静音" : "静音"}
        title={muted ? "取消静音" : "静音"}
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onToggleMute();
        }}
        className="file-video-btn elves-focus-ring inline-grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-inherit hover:bg-white/15"
      >
        <Icon name={muted ? "volumeOff" : "volume"} size={16} />
      </button>

      {/* 按 6072e9be6 恢复（LP-0747）：旧位置 assets/harness/file-preview.js:460-462，补齐 aria-haspopup、含路径 aria-label 与 title */}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-label={filePath ? `在弹窗中全屏查看视频：${filePath}` : "在弹窗中全屏查看视频"}
        title="全屏查看"
        onClick={event => {
          event.preventDefault();
          event.stopPropagation();
          onFullscreen();
        }}
        className="file-video-btn file-video-expand elves-focus-ring inline-grid h-7 w-7 flex-none cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-inherit hover:bg-white/15"
      >
        <Icon name="fullscreen" size={16} />
      </button>
    </div>
  );
}

export interface ReaderCodeQuotePayload {
  kind: "file";
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
  lineRangeLabel: string;
}

export function extractCodeSelectionQuote(rootEl: HTMLDivElement | null, filePath: string): ReaderCodeQuotePayload | null {
  if (typeof window === "undefined" || !rootEl) return null;
  const selection = window.getSelection?.();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!rootEl.contains(range.startContainer) || !rootEl.contains(range.endContainer)) return null;
  const text = selection.toString().trim();
  if (!text) return null;

  const resolveLine = (node: Node): number | null => {
    const el = node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
    const lineRow = el?.closest<HTMLElement>("[data-file-line]");
    const raw = lineRow?.getAttribute("data-file-line");
    const parsed = raw ? Number(raw) : Number.NaN;
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
  };

  const startLineRaw = resolveLine(range.startContainer) ?? 1;
  const endLineRaw = resolveLine(range.endContainer) ?? startLineRaw;
  const startLine = Math.min(startLineRaw, endLineRaw);
  const endLine = Math.max(startLineRaw, endLineRaw);

  return {
    kind: "file",
    filePath,
    startLine,
    endLine,
    text,
    lineRangeLabel: formatDiffLineRangeLabel(startLine, endLine),
  };
}
