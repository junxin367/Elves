import { Button, Icon, cn } from "@elves/ui";
import { copyText } from "@elves/ui/lib/clipboard";
import { useEffect, useMemo, useRef, useState } from "react";
import { MarkdownView } from "../../engines/markdown";
import { useOnDemandStreamPacedText } from "../../stores/streamPacerStore";
import type { ToolResultPart, TranscriptMediaAsset } from "./conversationModel";
import { formatViewInNativeClientClause, resolveBackendTruncatedNote, slicePaginatedText } from "./toolPresentationModel";
import {
  type PendingHydrationLookup,
  type ToolHydrateCallback,
  type TrackedSubScrollerController,
  type TrackedSubScrollerElement,
  type TrackedSubScrollerState,
  TrackedToolOutputPre,
  collectDeferredBlobIds,
  createTrackedSubScrollerController,
  formatDeferredSummaryText,
  isVerticalScrollbarPointerDown,
  usePaginatedShownChars,
  useToolHydrateState,
  useTrackedSubScroller,
} from "./ToolOutputViewParts";

export {
  collectDeferredBlobIds,
  createTrackedSubScrollerController,
  formatDeferredSummaryText,
  isVerticalScrollbarPointerDown,
  useToolHydrateState,
  useTrackedSubScroller,
};
export type { PendingHydrationLookup, ToolHydrateCallback, TrackedSubScrollerController, TrackedSubScrollerElement, TrackedSubScrollerState };

/**
 * 共享命令执行单卡片（1:1 对齐基线 v0.1.3：tool-output.js:198-348 & style.css:2312-2319）：
 * - 顶栏仅展示 `Shell` / `Shell · 输出已截取` 与右侧复制图标按钮（延迟态与截断态统一为“复制已显示的命令输出”）；
 * - 输出正文默认自动换行（whitespace-pre-wrap + overflow-wrap:anywhere），延迟态在 `<pre>` 中展示 `$ cmd\n` + previewText；
 * - 按 6072e9be6 恢复（LP-0635 / LP-0636 / LP-0637）：流式追加保留分页并自动贴底；延迟态支持 pendingHydrationLookup 重挂恢复与无 onHydrate 静默保滚动位。
 */
export function CommandShellBlock({
  commandText,
  outputText,
  outputPreview,
  outputDeferred = false,
  outputTruncated = false,
  outputSummary,
  streaming = false,
  resetKey,
  deferredBlobIds,
  hydrationActionLabel,
  getPendingHydration,
  showDeferredSummary = true,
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
  readonly outputSummary?: string;
  readonly streaming?: boolean;
  readonly resetKey?: string;
  readonly deferredBlobIds?: readonly string[];
  readonly hydrationActionLabel?: string;
  readonly getPendingHydration?: PendingHydrationLookup;
  readonly showDeferredSummary?: boolean;
  readonly backgroundSummary?: string;
  readonly outputDataRole?: string;
  readonly onHydrate?: ToolHydrateCallback;
  readonly className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const isDeferred = Boolean(outputDeferred && !outputText);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);
  const { shownChars, showMore } = usePaginatedShownChars(resetKey ? `${resetKey}:${commandText}` : commandText);
  const hydrate = useToolHydrateState({
    onHydrate,
    defaultLabel: hydrationActionLabel || "加载完整输出",
    deferredBlobIds,
    fallbackKey: resetKey,
    getPendingHydration,
    active: isDeferred,
  });

  const handleCopy = async () => {
    // 按 6072e9be6 恢复（LP-0636）：旧位置 assets/harness/features/messages/tool-output.js:285；延迟态复制 `$ ${cmd}\n${previewText}`。
    const content = isDeferred
      ? commandText
        ? `$ ${commandText}\n${outputPreview ?? ""}`
        : (outputPreview ?? "")
      : [commandText ? `$ ${commandText}` : "", outputText || outputPreview || ""].filter(Boolean).join("\n");
    if (!content) return;
    // 用户要求（UI-038）：统一经 @elves/ui/lib/clipboard 的 copyText 复制，获得 HTTP execCommand 降级、elves-copy 事件与失败提示，
    // 且仅当 ok === true 时才切换已复制勾号，卸载时清理 1500ms 定时器。
    const ok = await copyText(content);
    if (!ok || !mountedRef.current) return;
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    setCopied(true);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopied(false);
    }, 1500);
  };

  const { visibleText: visibleOutput, hasMore: hasMoreOutput } = slicePaginatedText(outputText, shownChars);
  useTrackedSubScroller(outputRef, isDeferred ? (outputPreview ?? "").length : visibleOutput.length, {
    streaming: isDeferred ? false : streaming,
    initialFollow: !isDeferred,
  });
  const copyLabel = isDeferred || outputTruncated ? "复制已显示的命令输出" : "复制完整命令输出";
  const shellTitle = isDeferred || outputTruncated ? "Shell · 输出已截取" : "Shell";
  const showBgSummary = Boolean(backgroundSummary && backgroundSummary !== outputText);
  const truncatedNote = resolveBackendTruncatedNote(outputTruncated && !outputDeferred, outputSummary);
  const deferredSummaryText = isDeferred ? formatDeferredSummaryText(outputSummary, Boolean(onHydrate)) : "";

  return (
    <div
      data-output-mode={isDeferred ? "deferred" : outputTruncated ? "truncated" : undefined}
      data-blob-id={isDeferred && deferredBlobIds?.[0] ? deferredBlobIds[0] : undefined}
      className={cn(
        "command-shell my-[2px] mb-2 min-w-0 overflow-hidden rounded-[10px] border border-line bg-code text-inherit select-text",
        hydrate.hydrating && "tool-hydrate-loading",
        className,
      )}
    >
      <div className="command-shell-title flex min-h-[28px] items-center justify-between gap-2 px-2 pt-1 text-[0.85714rem] leading-[20px] text-muted select-none [-webkit-user-select:none]">
        <span>{shellTitle}</span>
        <button
          type="button"
          title={copied ? "已复制命令与输出" : copyLabel}
          aria-label={copied ? "已复制命令与输出" : copyLabel}
          onClick={() => void handleCopy()}
          className="command-shell-copy elves-focus-ring inline-grid h-[var(--control-inline-size,28px)] w-[var(--control-inline-size,28px)] cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-muted hover:text-fg"
        >
          {/* 对齐 6072e9be6 conversation.css:821：命令输出复制图标固定 16px。 */}
          <Icon name={copied ? "check" : "copy"} size={16} />
        </button>
      </div>

      <pre
        ref={outputRef}
        data-role={outputDataRole}
        className="tool-output command-output m-0 max-h-[min(180px,32vh)] overflow-auto px-2 pt-1.5 pb-2.5 font-mono text-[0.92857rem] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]"
      >
        <code>
          {commandText ? (
            <span className="command-prompt font-semibold">
              $ {commandText}
              {isDeferred ? "\n" : ""}
            </span>
          ) : null}
          {isDeferred ? <span className="command-result">{outputPreview ?? ""}</span> : visibleOutput ? `${commandText ? "\n" : ""}${visibleOutput}` : ""}
        </code>
      </pre>

      {hasMoreOutput ? (
        <div className="px-1 pb-1.5">
          {/* 用户要求减少会话正文非必要浏览器默认 hover，带可见文字的“显示更多输出”按钮不设原生 title，仅保留 aria-label。（LP-0635 按 6072e9be6 恢复） */}
          <Button variant="text" size="sm" aria-label="显示更多输出" onClick={showMore} className="text-[0.85714rem]">
            显示更多输出
          </Button>
        </div>
      ) : null}

      {showBgSummary ? (
        <TrackedToolOutputPre
          text={backgroundSummary ?? ""}
          streaming={streaming}
          className="tool-output m-0 max-h-[min(180px,32vh)] overflow-auto px-2 pt-1.5 pb-2.5 font-mono text-[length:var(--code-font-size,12px)] leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]"
        />
      ) : null}

      {truncatedNote ? <p className="tool-result-empty muted m-0 px-2 pb-1.5 text-[0.85714rem] text-muted">{truncatedNote}</p> : null}

      {isDeferred && showDeferredSummary ? (
        <div className="flex flex-col gap-1 border-t border-line px-3 py-1.5 text-[length:var(--menu-description-font-size,11px)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="tool-result-empty muted m-0 text-muted select-text">{deferredSummaryText}</p>
            {onHydrate ? (
              <button
                type="button"
                disabled={hydrate.hydrating}
                aria-label={hydrate.buttonLabel}
                onClick={() => hydrate.triggerHydrate()}
                className="elves-focus-ring shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-accent-text select-none hover:bg-hover disabled:cursor-wait disabled:opacity-60"
              >
                {hydrate.buttonLabel}
              </button>
            ) : null}
          </div>
          {hydrate.errorText ? <p className="tool-result-empty muted tool-hydrate-error m-0 text-danger-text select-text">{hydrate.errorText}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 共享通用工具输出结果视图（1:1 对齐基线 v0.1.3：tool-output.js:12-55 & style.css:2295-2300）：
 * - 用户要求回退 Claude 特殊渲染：工具结果、文件修改和工作分组保持原有通用展示。（LP-0635 按 6072e9be6 恢复）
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
  outputSummary,
  backendTruncated = false,
  resetKey,
  deferredBlobIds,
  hydrationActionLabel,
  getPendingHydration,
  outputDataRole,
  backend,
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
  readonly outputSummary?: string;
  readonly backendTruncated?: boolean;
  readonly resetKey?: string;
  readonly deferredBlobIds?: readonly string[];
  readonly hydrationActionLabel?: string;
  readonly getPendingHydration?: PendingHydrationLookup;
  readonly outputDataRole?: string;
  readonly backend?: string | null;
  readonly onHydrate?: ToolHydrateCallback;
  readonly onOpenMediaImage?: (asset: TranscriptMediaAsset, allMedia: readonly TranscriptMediaAsset[]) => void;
  readonly className?: string;
}) {
  const { shownChars, showMore } = usePaginatedShownChars(resetKey ?? "");
  const resolvedParts = useMemo<readonly ToolResultPart[]>(() => {
    if (parts && parts.length > 0) return parts;
    const fallback: ToolResultPart[] = [];
    if (error) fallback.push({ type: "text", text: error });
    if (output && output !== error) fallback.push({ type: "text", text: output });
    return fallback;
  }, [error, output, parts]);
  const isDeferred = resolvedParts.length === 0 && outputDeferred;
  const hydrate = useToolHydrateState({
    onHydrate,
    defaultLabel: hydrationActionLabel || "加载完整输出",
    deferredBlobIds,
    fallbackKey: resetKey,
    getPendingHydration,
    active: isDeferred,
  });

  if (resolvedParts.length === 0) {
    if (outputDeferred) {
      const deferredSummaryText = formatDeferredSummaryText(outputSummary, Boolean(onHydrate));
      return (
        <div
          data-output-mode="deferred"
          data-blob-id={deferredBlobIds?.[0] || undefined}
          className={cn(
            "tool-body generic-tool-body mt-[3px] mb-2 flex min-w-0 flex-col gap-1.5 select-text",
            hydrate.hydrating && "tool-hydrate-loading",
            className,
          )}
        >
          {outputPreview ? (
            <pre className="tool-output m-0 max-h-[min(240px,36vh)] overflow-auto overscroll-contain rounded-[8px] border border-line bg-code px-[10px] py-[8px] font-mono text-[length:var(--code-font-size,12px)] leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]">
              {outputPreview}
            </pre>
          ) : null}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="tool-result-empty muted m-0 text-[length:var(--menu-description-font-size,11px)] text-muted select-text">{deferredSummaryText}</p>
            {onHydrate ? (
              <button
                type="button"
                disabled={hydrate.hydrating}
                aria-label={hydrate.buttonLabel}
                onClick={() => hydrate.triggerHydrate()}
                className="elves-focus-ring shrink-0 cursor-pointer rounded-[6px] border border-line bg-transparent px-2 py-0.5 text-[length:var(--menu-description-font-size,11px)] text-accent-text select-none hover:bg-hover disabled:cursor-wait disabled:opacity-60"
              >
                {hydrate.buttonLabel}
              </button>
            ) : null}
          </div>
          {hydrate.errorText ? (
            <p className="tool-result-empty muted tool-hydrate-error m-0 text-[length:var(--menu-description-font-size,11px)] text-danger-text select-text">
              {hydrate.errorText}
            </p>
          ) : null}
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
  const truncatedNote = resolveBackendTruncatedNote(backendTruncated, outputSummary);

  return (
    <div
      data-output-mode={backendTruncated ? "truncated" : undefined}
      className={cn("tool-body generic-tool-body mt-[3px] mb-2 min-w-0 select-text", className)}
    >
      {visibleEntries.map((entry, idx) => {
        if (entry.part.type === "image") {
          if (!entry.part.source) {
            return (
              <span key={entry.key} className="attachment-placeholder my-2 block text-[0.85714rem] text-muted">
                {entry.part.placeholderText || `工具返回的图片暂不可用，${formatViewInNativeClientClause(backend)}。`}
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
            <TrackedToolOutputPre
              text={entry.slice ?? ""}
              streaming={running}
              dataRole={idx === 0 ? outputDataRole : undefined}
              className="tool-output m-0 max-h-[min(240px,36vh)] overflow-auto overscroll-contain px-[10px] pt-[6px] pb-[10px] font-mono text-[length:var(--code-font-size,12px)] leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere] text-inherit select-text [scrollbar-width:thin]"
            />
          </div>
        );
      })}
      {truncated ? (
        <div className="mt-1">
          {/* 用户要求减少会话正文非必要浏览器默认 hover，带可见文字的“显示更多输出”按钮不设原生 title，仅保留 aria-label。（LP-0635 按 6072e9be6 恢复） */}
          <Button variant="text" size="sm" aria-label="显示更多输出" onClick={showMore} className="text-[0.85714rem]">
            显示更多输出
          </Button>
        </div>
      ) : null}
      {truncatedNote ? <p className="tool-result-empty muted m-0 mt-1 text-[0.85714rem] text-muted">{truncatedNote}</p> : null}
    </div>
  );
}

/**
 * 思考过程展开输出视图（按 6072e9be6 恢复 LP-0637：旧位置 assets/harness/features/messages/tool-output.js:368-424）：
 * - 按 20,000 字分页渲染 Markdown，流式增量保留已展开分页量并自动滚底（用户上滑后脱附保持阅读位置）；
 * - “显示更多输出”按钮不设原生 title，仅保留 aria-label。
 */
export function ReasoningOutputBody({
  text,
  streaming,
  resetKey,
  pacerKey,
  wrapScopeKey,
  paneActive = true,
  onOpenFileLink,
  onCopyCode,
  onMermaidModeToggle,
}: {
  readonly text: string;
  readonly streaming: boolean;
  readonly resetKey: string;
  readonly pacerKey?: string | null;
  readonly wrapScopeKey?: string;
  readonly paneActive?: boolean;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onMermaidModeToggle?: () => void;
}) {
  const outputRef = useRef<HTMLDivElement | null>(null);
  const pacedText = useOnDemandStreamPacedText(pacerKey ?? `reasoning:${resetKey}`, text, streaming, { active: paneActive !== false });
  const effectiveStreaming = streaming || pacedText.length < text.length;
  const { shownChars, showMore } = usePaginatedShownChars(resetKey);
  const { visibleText, hasMore } = slicePaginatedText(pacedText, shownChars);
  useTrackedSubScroller(outputRef, visibleText.length, { streaming: effectiveStreaming });

  return (
    <div className="tool-body mt-1 text-fg-secondary select-text">
      {pacedText ? (
        <>
          <div ref={outputRef} className="tool-output reasoning-output markdown">
            <MarkdownView
              text={visibleText}
              streaming={effectiveStreaming}
              wrapScopeKey={wrapScopeKey}
              onOpenFileLink={onOpenFileLink}
              onCopyCode={onCopyCode}
              onMermaidModeToggle={onMermaidModeToggle}
            />
          </div>
          {hasMore ? (
            <div className="mt-1">
              <Button variant="text" size="sm" aria-label="显示更多输出" onClick={showMore} className="text-[0.85714rem]">
                显示更多输出
              </Button>
            </div>
          ) : null}
        </>
      ) : (
        <p className="m-0 text-muted">{streaming ? "正在思考…" : "无详细思考内容。"}</p>
      )}
    </div>
  );
}

/**
 * 文件变更等 Markdown 展开输出视图（保留 2026-12-18 新版 diff 代码块高亮与顶栏，按 6072e9be6 恢复 LP-0637 20,000 字分页与服务端截断提示）。
 */
export function PaginatedMarkdownOutputBody({
  text,
  streaming,
  resetKey,
  wrapScopeKey,
  backendTruncated = false,
  outputSummary,
  onOpenFileLink,
  onCopyCode,
  onMermaidModeToggle,
}: {
  readonly text?: string;
  readonly streaming: boolean;
  readonly resetKey: string;
  readonly wrapScopeKey?: string;
  readonly backendTruncated?: boolean;
  readonly outputSummary?: string;
  readonly onOpenFileLink?: (path: string, line?: number | null) => void;
  readonly onCopyCode?: (code: string, language: string) => void;
  readonly onMermaidModeToggle?: () => void;
}) {
  const { shownChars, showMore } = usePaginatedShownChars(resetKey);
  const raw = text ?? "";
  const { visibleText, hasMore } = slicePaginatedText(raw, shownChars);
  const truncatedNote = resolveBackendTruncatedNote(backendTruncated, outputSummary);

  return (
    <div
      data-output-mode={backendTruncated ? "truncated" : undefined}
      className="tool-body generic-tool-body mt-1.5 flex flex-col gap-1.5 text-fg-secondary select-text [&_.code-block]:my-0"
    >
      {raw ? (
        <>
          <MarkdownView
            text={visibleText}
            streaming={streaming}
            wrapScopeKey={wrapScopeKey}
            onOpenFileLink={onOpenFileLink}
            onCopyCode={onCopyCode}
            onMermaidModeToggle={onMermaidModeToggle}
          />
          {hasMore ? (
            <div>
              <Button variant="text" size="sm" aria-label="显示更多输出" onClick={showMore} className="text-[0.85714rem]">
                显示更多输出
              </Button>
            </div>
          ) : null}
          {truncatedNote ? <p className="tool-result-empty muted m-0 text-[0.85714rem] text-muted">{truncatedNote}</p> : null}
        </>
      ) : (
        <p className="m-0 text-muted">{streaming ? "执行中…" : "无额外输出内容。"}</p>
      )}
    </div>
  );
}

/** 技能读取单行视图（从 ActivityGroup 抽离，对齐基线 v0.1.3 style.css:2178-2185）。 */
export function SkillReadRow({ id, title, status }: { readonly id: string; readonly title?: string; readonly status: string }) {
  const skillRunning = status === "running" || status === "inProgress";
  const skillFailed = status === "failed";
  const skillInterrupted = status === "interrupted";
  return (
    <div
      data-step-id={id}
      data-step-kind="skill"
      data-running={skillRunning ? "true" : "false"}
      className={cn(
        "skill-read-item mb-1 flex min-h-[28px] min-w-0 items-center gap-[7px] text-[1rem] leading-[1.5] text-muted",
        skillRunning && "running",
        skillFailed && "failed text-danger-text",
        skillInterrupted && "interrupted opacity-[0.72]",
      )}
    >
      {/* 对齐基线 v0.1.3 style.css:2181-2184：技能读取行双层技能卡图标固定 16px，运行中提亮至次主色。 */}
      <Icon name="skillCard" size={16} className={cn("skill-read-icon shrink-0", skillRunning && "text-fg-secondary")} />
      <span className="skill-read-label min-w-0 truncate">{title || "已读取技能"}</span>
    </div>
  );
}
