import { Button, Icon, cn } from "@elves/ui";
import { useEffect, useMemo, useState } from "react";
import type { ToolResultPart, TranscriptMediaAsset } from "./conversationModel";

const TOOL_OUTPUT_PAGE_CHARS = 20_000;

/**
 * 共享命令执行单卡片（1:1 对齐基线 v0.1.3：tool-output.js:198-235 & style.css:2312-2319）：
 * - 顶栏仅展示 `Shell` / `Shell · 输出已截取` 与右侧复制图标按钮（无底部分割线与多余换行切换键）；
 * - 输出正文默认自动换行（whitespace-pre-wrap + overflow-wrap:anywhere），并支持 20,000 字「显示更多输出」分页与后台摘要。
 */
export function CommandShellBlock({
  commandText,
  outputText,
  outputPreview,
  outputDeferred = false,
  outputTruncated = false,
  backgroundSummary,
  outputDataRole,
  onHydrate,
  className,
}: {
  readonly commandText: string;
  readonly outputText: string;
  readonly outputPreview?: string;
  readonly outputDeferred?: boolean;
  readonly outputTruncated?: boolean;
  readonly backgroundSummary?: string;
  readonly outputDataRole?: string;
  readonly onHydrate?: () => void | Promise<void>;
  readonly className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [shownChars, setShownChars] = useState(TOOL_OUTPUT_PAGE_CHARS);

  useEffect(() => {
    setShownChars(TOOL_OUTPUT_PAGE_CHARS);
  }, [commandText, outputText]);

  const handleCopy = async () => {
    const content = [commandText ? `$ ${commandText}` : "", outputText || outputPreview || ""].filter(Boolean).join("\n");
    if (!content) return;
    try {
      if (typeof globalThis.navigator?.clipboard?.writeText === "function") {
        await globalThis.navigator.clipboard.writeText(content);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }
    } catch {
      // 忽略剪贴板权限拒绝
    }
  };

  const visibleOutput = outputText.slice(0, shownChars);
  const hasMoreOutput = outputText.length > shownChars;
  const copyLabel = outputTruncated ? "复制已显示的命令输出" : "复制完整命令输出";
  const shellTitle = outputDeferred && !outputText ? "Shell · 延迟输出" : outputTruncated ? "Shell · 输出已截取" : "Shell";
  const showBgSummary = Boolean(backgroundSummary && backgroundSummary !== outputText);

  return (
    <div className={cn("command-shell my-[2px] mb-2 min-w-0 overflow-hidden rounded-[10px] border border-line bg-code text-inherit select-text", className)}>
      <div className="command-shell-title flex min-h-[28px] items-center justify-between gap-2 px-2 pt-1 text-[0.85714rem] leading-[20px] text-muted select-none [-webkit-user-select:none]">
        <span>{shellTitle}</span>
        <button
          type="button"
          aria-label={copied ? "已复制命令与输出" : copyLabel}
          onClick={() => void handleCopy()}
          className="command-shell-copy elves-focus-ring inline-grid h-[var(--control-inline-size,28px)] w-[var(--control-inline-size,28px)] cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted hover:text-fg"
        >
          {/* 对齐 6072e9be6 conversation.css:821：命令输出复制图标固定 16px。 */}
          <Icon name={copied ? "check" : "copy"} size={16} />
        </button>
      </div>

      <pre
        data-role={outputDataRole}
        className="tool-output command-output m-0 max-h-[min(180px,32vh)] overflow-auto px-2 pt-1.5 pb-2.5 font-mono text-[0.92857rem] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]"
      >
        <code>
          {commandText ? <span className="command-prompt font-semibold">$ {commandText}</span> : null}
          {visibleOutput ? `${commandText ? "\n" : ""}${visibleOutput}` : ""}
        </code>
      </pre>

      {hasMoreOutput ? (
        <div className="px-1 pb-1.5">
          <Button
            variant="text"
            size="sm"
            aria-label="显示更多输出"
            onClick={() => setShownChars(prev => prev + TOOL_OUTPUT_PAGE_CHARS)}
            className="text-[0.85714rem]"
          >
            显示更多输出
          </Button>
        </div>
      ) : null}

      {showBgSummary ? (
        <pre className="tool-output m-0 max-h-[min(180px,32vh)] overflow-auto px-2 pt-1.5 pb-2.5 font-mono text-[length:var(--code-font-size,12px)] leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]">
          {backgroundSummary}
        </pre>
      ) : null}

      {!outputText && outputDeferred && onHydrate ? (
        <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-1.5 text-[length:var(--menu-description-font-size,11px)]">
          <span className="truncate font-mono text-muted select-text">{outputPreview || "完整输出已按需延迟加载"}</span>
          <button
            type="button"
            aria-label="加载完整输出"
            onClick={() => void onHydrate()}
            className="elves-focus-ring shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-accent-text select-none hover:bg-hover"
          >
            加载完整输出
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 共享通用工具输出结果视图（1:1 对齐基线 v0.1.3：tool-output.js:12-55 & style.css:2295-2300）：
 * - 用户要求（2026-12-18 15:38）：展开通用工具不渲染入参 JSON，按基线以 `.tool-result-section` + `纯文本` 顶栏 + 自动换行 `.tool-output`
 *   呈现工具结果，支持图片结果与 20,000 字「显示更多输出」分段加载，左侧 0 缩进。
 */
export function GenericToolOutputBody({
  parts,
  output,
  error,
  running = false,
  outputDeferred = false,
  outputPreview,
  outputDataRole,
  onHydrate,
  onOpenMediaImage,
  className,
}: {
  readonly parts?: readonly ToolResultPart[];
  readonly output?: string;
  readonly error?: string;
  readonly running?: boolean;
  readonly outputDeferred?: boolean;
  readonly outputPreview?: string;
  readonly outputDataRole?: string;
  readonly onHydrate?: () => void | Promise<void>;
  readonly onOpenMediaImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly className?: string;
}) {
  const [shownChars, setShownChars] = useState(TOOL_OUTPUT_PAGE_CHARS);
  const resolvedParts = useMemo<readonly ToolResultPart[]>(() => {
    if (parts && parts.length > 0) return parts;
    const fallback: ToolResultPart[] = [];
    if (error) fallback.push({ type: "text", text: error });
    if (output && output !== error) fallback.push({ type: "text", text: output });
    return fallback;
  }, [error, output, parts]);

  useEffect(() => {
    setShownChars(TOOL_OUTPUT_PAGE_CHARS);
  }, [resolvedParts]);

  if (resolvedParts.length === 0) {
    if (outputDeferred && onHydrate) {
      return (
        <div className={cn("tool-body generic-tool-body mt-[3px] mb-2 min-w-0 select-text", className)}>
          <div className="flex items-center gap-2">
            {outputPreview ? (
              <span className="truncate font-mono text-[length:var(--menu-description-font-size,11px)] text-muted select-text">{outputPreview}</span>
            ) : null}
            <button
              type="button"
              aria-label="加载完整输出"
              onClick={() => void onHydrate()}
              className="elves-focus-ring shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-[length:var(--menu-description-font-size,11px)] text-accent-text select-none hover:bg-hover"
            >
              加载完整输出
            </button>
          </div>
        </div>
      );
    }
    return (
      <div className={cn("tool-body generic-tool-body mt-[3px] mb-2 min-w-0 select-text", className)}>
        <p className="tool-result-empty m-0 my-1 text-[0.85714rem] text-muted">{running ? "工具尚未返回结果。" : "此工具没有返回可展示的内容。"}</p>
      </div>
    );
  }

  let remaining = shownChars;
  let truncated = false;
  const visibleEntries: Array<{ readonly key: string; readonly part: ToolResultPart; readonly slice?: string }> = [];
  for (let i = 0; i < resolvedParts.length; i += 1) {
    const part = resolvedParts[i]!;
    if (truncated) break;
    if (part.type === "image") {
      visibleEntries.push({ key: `img-${i}`, part });
      continue;
    }
    if (remaining <= 0 && part.text.length > 0) {
      truncated = true;
      break;
    }
    const slice = part.text.slice(0, remaining);
    if (part.text.length > remaining) truncated = true;
    remaining = Math.max(0, remaining - part.text.length);
    visibleEntries.push({ key: `txt-${i}`, part, slice });
  }

  return (
    <div className={cn("tool-body generic-tool-body mt-[3px] mb-2 min-w-0 select-text", className)}>
      {visibleEntries.map((entry, idx) => {
        if (entry.part.type === "image") {
          if (!entry.part.source) {
            return (
              <span key={entry.key} className="attachment-placeholder my-2 block text-[0.85714rem] text-muted">
                工具返回的图片暂不可用，请在 Codex 桌面查看。
              </span>
            );
          }
          const mediaAsset: TranscriptMediaAsset = { id: `tool-img-${idx}`, kind: "image", url: entry.part.source, alt: "工具返回的图片" };
          return (
            <button
              key={entry.key}
              type="button"
              aria-label="预览工具返回的图片"
              onClick={() => onOpenMediaImage?.(mediaAsset, [mediaAsset])}
              className="message-image-link my-2 block w-fit max-w-[min(100%,150px)] cursor-pointer border-0 bg-transparent p-0"
            >
              <img
                src={entry.part.source}
                alt="工具返回的图片"
                className="message-image block h-auto max-h-[150px] w-auto max-w-[min(100%,150px)] rounded-[8px] border border-line object-contain"
              />
            </button>
          );
        }
        return (
          <div key={entry.key} className="tool-result-section mb-2 min-w-0 overflow-hidden rounded-[8px] border border-line bg-code last:mb-0">
            <div className="tool-result-label px-[10px] pt-[6px] text-[0.78571rem] leading-[20px] text-muted select-none [-webkit-user-select:none]">
              纯文本
            </div>
            <pre
              data-role={idx === 0 ? outputDataRole : undefined}
              className="tool-output m-0 max-h-[min(240px,36vh)] overflow-auto overscroll-contain px-[10px] pt-[6px] pb-[10px] font-mono text-[length:var(--code-font-size,12px)] leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]"
            >
              {entry.slice}
            </pre>
          </div>
        );
      })}
      {truncated ? (
        <div className="mt-1">
          <Button
            variant="text"
            size="sm"
            aria-label="显示更多输出"
            onClick={() => setShownChars(prev => prev + TOOL_OUTPUT_PAGE_CHARS)}
            className="text-[0.85714rem]"
          >
            显示更多输出
          </Button>
        </div>
      ) : null}
    </div>
  );
}
