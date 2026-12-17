import { Badge, Button, Icon, Spinner, cn } from "@elves/ui";
import { useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import { stripDiffFileHeaders } from "../../engines/diff/pierreDiff";
import type { TranscriptEditedFileEntry, TranscriptErrorPayload, TranscriptSubagentInfo, TranscriptToolCallInfo } from "./conversationCoreModel";
import { CommandShellBlock } from "./ConversationPaneHelpers";
import { SUBAGENT_VARIANT_COLORS, SubagentAvatarIcon, hashSubagentVariant } from "./SubagentAvatarIcon";
import {
  type CompactionStateSnapshot,
  isRetryableTurnError,
  parseTurnError,
  resolveCompactionBannerState,
  splitErrorLinkedSegments,
} from "./transcriptFeaturesModel";

export { SUBAGENT_VARIANT_COLORS, SubagentAvatarIcon, hashSubagentVariant };

function splitEditedFilePath(pathValue: string): { readonly dir: string; readonly name: string } {
  const normalized = String(pathValue || "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: normalized };
  return { dir: normalized.slice(0, idx + 1), name: normalized.slice(idx + 1) };
}

// 用户要求（2026-12-17）：会话内联 Diff 展示同样去除 diff --git / index / --- / +++ 等文件头信息，仅保留差异块与代码正文。
function resolveEditedFileInlineDiff(file: TranscriptEditedFileEntry): string {
  if (typeof file.diff === "string" && file.diff.trim()) return stripDiffFileHeaders(file.diff);
  if (Array.isArray(file.records) && file.records.length > 0) {
    return file.records
      .map(record => (typeof record.diff === "string" ? stripDiffFileHeaders(record.diff) : ""))
      .filter(text => text.trim().length > 0)
      .join("\n\n");
  }
  return "";
}

/* ---------- 1. 工具调用详情卡片与延迟工具输出按需水合 ---------- */

export interface ToolCallDetailCardProps {
  readonly itemId: string;
  readonly toolCall: TranscriptToolCallInfo;
  readonly onHydrateToolOutput?: (itemId: string) => void | Promise<void>;
  readonly className?: string;
}

/**
 * 工具调用详情卡片（支持延迟输出存根按需水合）：
 * - 用户要求（tool-output.js:15）：工具结果、文件修改和工作分组保持统一通用展示（不做 Claude 特殊异化渲染）；
 * - 用户要求（T-D6 & items.js:275 & tool-output.js:39）：
 *   1) 折叠标题按钮仅禁选操作标题（select-none）且不设冗余原生 title，仅保留 aria-label；
 *   2) 展开明细区 .tool-body / .tool-output、命令摘要与报错原文严格保持 select-text 可选中复制；
 *   3) 带可见文字的“加载完整输出”按钮同样不设原生 title，仅保留 aria-label。
 */
export function ToolCallDetailCard({ itemId, toolCall, onHydrateToolOutput, className }: ToolCallDetailCardProps) {
  const [open, setOpen] = useState(false);
  const [localHydrating, setLocalHydrating] = useState(false);
  const [localError, setLocalError] = useState("");

  const isRunning = toolCall.status === "running" || toolCall.status === "inProgress";
  const isFailed = toolCall.status === "failed";
  const isInterrupted = toolCall.status === "interrupted";
  const isHydrating = Boolean(toolCall.hydrating || localHydrating);
  const hydrateError = toolCall.hydrateError || localError;
  const needsHydration = Boolean(toolCall.outputDeferred && !toolCall.output);

  const handleHydrate = async () => {
    if (!onHydrateToolOutput || isHydrating) return;
    setLocalHydrating(true);
    setLocalError("");
    try {
      await onHydrateToolOutput(itemId);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : "加载完整输出失败，请重试");
    } finally {
      setLocalHydrating(false);
    }
  };

  return (
    <div
      data-role="tool-call-detail-card"
      data-item-id={itemId}
      data-deferred={needsHydration ? "true" : "false"}
      className={cn(
        "tool-item w-full rounded-[10px] border border-line bg-side/50 text-fg",
        isFailed && "border-danger-solid/35",
        isHydrating && "tool-hydrate-loading",
        className,
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${toolCall.title || toolCall.toolName}${isRunning ? "，执行中" : isFailed ? "，失败" : ""}`}
        onClick={() => setOpen(prev => !prev)}
        className="elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[10px] border-0 bg-transparent px-3 py-2 text-left text-[length:var(--control-font-size-md,13px)] select-none [-webkit-user-select:none] hover:bg-hover/60"
      >
        {/* 对齐 6072e9be6 conversation.css:558,563：工具卡运行态 Spinner 12px，中断及其他终态图标统一 14px。 */}
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
          {isRunning ? (
            <Spinner size={12} data-icon="sessionActive" />
          ) : isFailed ? (
            <Icon name="toolFailed" size={14} className="text-danger-text" />
          ) : isInterrupted ? (
            <Icon name="toolInterrupted" size={14} className="text-warning-text" />
          ) : (
            <Icon name={toolCall.command ? "terminal" : "toolDone"} size={14} className="text-muted" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-fg">{toolCall.title || toolCall.toolName}</span>
        {toolCall.exitCode != null && toolCall.exitCode !== 0 ? (
          <Badge variant="danger" size="sm">
            退出码 {toolCall.exitCode}
          </Badge>
        ) : isFailed ? (
          <Badge variant="danger" size="sm">
            失败
          </Badge>
        ) : isInterrupted ? (
          <Badge variant="warning" size="sm">
            已中断
          </Badge>
        ) : needsHydration ? (
          <Badge variant="neutral" size="sm">
            {typeof toolCall.deferredByteLen === "number" && Number.isFinite(toolCall.deferredByteLen) && toolCall.deferredByteLen > 0
              ? formatByteSize(toolCall.deferredByteLen)
              : "延迟输出"}
          </Badge>
        ) : null}
        {/* 对齐 6072e9be6 conversation.css:798,813：工具卡折叠箭头固定 12px。 */}
        <Icon name="chevronRight" size={12} className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")} />
      </button>

      {open ? (
        <div
          data-role="tool-call-body"
          className="tool-body flex flex-col gap-2 border-t border-line px-3 py-2.5 text-[length:var(--control-font-size-sm,12px)] select-text"
        >
          {toolCall.command ? (
            <CommandShellBlock
              commandText={toolCall.command}
              outputText={toolCall.output || ""}
              outputPreview={toolCall.outputPreview}
              outputDeferred={needsHydration}
              outputDataRole={toolCall.output ? "tool-call-hydrated-output" : undefined}
            />
          ) : (
            <>
              {toolCall.argumentsText ? (
                <pre className="m-0 max-h-36 overflow-auto rounded-[6px] border border-line bg-bg px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] text-fg-secondary select-text">
                  <code>{toolCall.argumentsText}</code>
                </pre>
              ) : null}

              {toolCall.output ? (
                <pre
                  data-role="tool-call-hydrated-output"
                  className="tool-output m-0 max-h-64 overflow-auto rounded-[6px] border border-line bg-bg px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] leading-[1.45] text-fg-secondary select-text"
                >
                  <code>{toolCall.output}</code>
                </pre>
              ) : null}
            </>
          )}

          {!toolCall.output && needsHydration ? (
            <div data-role="tool-call-deferred-stub" className="flex flex-col gap-2">
              {toolCall.outputPreview ? (
                <pre className="tool-output m-0 max-h-36 overflow-auto rounded-[6px] border border-line bg-bg px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] text-muted select-text">
                  <code>{toolCall.outputPreview}</code>
                </pre>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[length:var(--menu-description-font-size,11px)] text-muted select-text">
                  完整输出已按需延迟加载
                  {typeof toolCall.deferredByteLen === "number" && Number.isFinite(toolCall.deferredByteLen) && toolCall.deferredByteLen > 0
                    ? `（约 ${formatByteSize(toolCall.deferredByteLen)}）`
                    : ""}
                </span>
                {onHydrateToolOutput ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    aria-label={isHydrating ? "正在加载完整输出" : hydrateError ? "重试加载完整输出" : "加载完整输出"}
                    loading={isHydrating}
                    disabled={isHydrating}
                    onClick={() => void handleHydrate()}
                  >
                    {isHydrating ? "正在加载完整输出..." : hydrateError ? "重试加载完整输出" : "加载完整输出"}
                  </Button>
                ) : null}
              </div>
              {hydrateError ? <p className="m-0 text-[length:var(--menu-description-font-size,11px)] text-danger-text select-text">{hydrateError}</p> : null}
            </div>
          ) : !toolCall.output && !toolCall.command ? (
            <p className="m-0 text-muted select-text">{isRunning ? "工具尚未返回结果。" : "此工具没有返回可展示的内容。"}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/* ---------- 2. 编辑文件汇总卡（对齐 6072e9be6:edited-files.js & conversation.css:1062-1087） ---------- */

export interface EditedFilesSummaryCardProps {
  readonly files: readonly TranscriptEditedFileEntry[];
  readonly incomplete?: boolean;
  readonly onOpenDiff?: (path: string) => void;
  readonly className?: string;
}

// 用户要求（edited-files.js:458 & conversation.css:1061-1087）：
// - 图标尺寸仅按图形规格设置，不承担布局职责：底框尺寸（40×40）与居中由独立容器 .edited-files-icon 承载，内部 fileChange 图标保持 20px；
// - 文件路径拆分为浅色目录前缀 + 前景色文件名（.edited-files-name），不叠多余标签徽章，右侧展示 +N -M；
// - 超过 3 个文件时折叠，底部渲染全宽按钮“再显示 N 个文件 / 收起”（select-none 满足 T-D6）；
// - 文件阅读字号覆盖差异正文（var(--file-reading-font-size, 13px)），文件名与汇总列表继续使用原界面字号。
export function EditedFilesSummaryCard({ files, incomplete = false, onOpenDiff, className }: EditedFilesSummaryCardProps) {
  const [expanded, setExpanded] = useState(files.length <= 3);
  if (files.length === 0) return null;

  const visibleFiles = expanded ? files : files.slice(0, 3);
  const hiddenCount = Math.max(0, files.length - visibleFiles.length);
  const hasAllStats = files.every(f => typeof f.additions === "number" && typeof f.deletions === "number");
  const totalAdditions = hasAllStats ? files.reduce((sum, f) => sum + (f.additions ?? 0), 0) : null;
  const totalDeletions = hasAllStats ? files.reduce((sum, f) => sum + (f.deletions ?? 0), 0) : null;

  return (
    <section
      data-role="edited-files-summary-card"
      aria-label="已编辑文件汇总"
      // 对齐 6072e9be6 conversation.css:1059-1084：底边距 20px（手机 16px），行间无分隔线，行内边距 7px 14px，文件名常规字重。
      className={cn(
        "edited-files-card mb-5 max-[760px]:mb-4 flex w-full min-w-0 flex-col overflow-hidden rounded-[12px] border border-line bg-side text-[1rem] text-fg",
        className,
      )}
    >
      <div className="edited-files-heading flex items-center gap-3 px-3.5 max-[760px]:px-3 py-3 leading-[1.5]">
        <span className="edited-files-icon inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-bg text-muted" aria-hidden="true">
          <Icon name="fileChange" size={20} />
        </span>
        <div className="edited-files-title grid min-w-0 flex-1 gap-[3px]">
          <span className="truncate font-semibold text-fg">{incomplete ? `已加载 ${files.length} 个文件的修改` : `已编辑 ${files.length} 个文件`}</span>
          {totalAdditions !== null && totalDeletions !== null ? (
            <span className="edited-files-counts inline-flex items-center gap-1 whitespace-nowrap text-[0.85714rem] font-normal tabular-nums">
              <span className="diff-added text-success-text">+{totalAdditions}</span>
              <span className="diff-deleted text-danger-text">-{totalDeletions}</span>
            </span>
          ) : null}
        </div>
      </div>

      <div className="edited-files-list flex flex-col border-t border-line">
        {visibleFiles.map(file => {
          const label = file.displayPath || file.path;
          const { dir, name } = splitEditedFilePath(label);
          const inlineDiff = resolveEditedFileInlineDiff(file);
          const statsNode = (
            <span className="edited-files-counts inline-flex shrink-0 items-center gap-1 pl-3 whitespace-nowrap text-[0.85714rem] font-normal tabular-nums">
              {typeof file.additions === "number" ? <span className="diff-added text-success-text">+{file.additions}</span> : null}
              {typeof file.deletions === "number" ? <span className="diff-deleted text-danger-text">-{file.deletions}</span> : null}
            </span>
          );
          const pathNode = (
            <span className="edited-files-path min-w-0 flex-1 truncate text-[0.92857rem] text-muted" title={label}>
              {dir ? <span>{dir}</span> : null}
              <span className="edited-files-name text-fg">{name}</span>
            </span>
          );

          if (onOpenDiff) {
            return (
              <button
                key={file.path}
                type="button"
                data-role="edited-file-row"
                data-file-path={file.path}
                onClick={() => onOpenDiff(file.path)}
                className="edited-files-summary elves-focus-ring flex w-full min-w-0 cursor-pointer items-center justify-between border-0 bg-transparent px-3.5 max-[760px]:px-3 py-[7px] text-left leading-[1.5] text-fg select-none [-webkit-user-select:none] hover:bg-hover"
              >
                {pathNode}
                {statsNode}
              </button>
            );
          }

          if (inlineDiff) {
            return (
              <details key={file.path} data-role="edited-file-row" data-file-path={file.path} className="edited-files-row min-w-0">
                <summary className="edited-files-summary flex w-full min-w-0 cursor-pointer list-none items-center justify-between px-3.5 max-[760px]:px-3 py-[7px] leading-[1.5] text-fg select-none [-webkit-user-select:none] hover:bg-hover [&::-webkit-details-marker]:hidden">
                  {pathNode}
                  {statsNode}
                </summary>
                <div className="edited-files-detail min-w-0 px-3.5 max-[760px]:px-3 pb-3 select-text">
                  <pre className="edited-files-diff m-0 max-h-[300px] overflow-auto rounded-[8px] bg-code px-3 py-2.5 font-mono text-[length:var(--file-reading-font-size,13px)] leading-[1.65] text-fg-secondary select-text">
                    <code>{inlineDiff}</code>
                  </pre>
                </div>
              </details>
            );
          }

          return (
            <div
              key={file.path}
              data-role="edited-file-row"
              data-file-path={file.path}
              className="edited-files-summary flex w-full min-w-0 items-center justify-between px-3.5 max-[760px]:px-3 py-[7px] leading-[1.5] text-fg"
            >
              {pathNode}
              {statsNode}
            </div>
          );
        })}
      </div>

      {files.length > 3 ? (
        <button
          type="button"
          data-role="edited-files-toggle-more"
          onClick={() => setExpanded(prev => !prev)}
          className="edited-files-more elves-focus-ring flex min-h-9 w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent px-3.5 py-2 text-left text-[0.92857rem] font-medium text-muted select-none [-webkit-user-select:none] hover:bg-hover hover:text-fg"
        >
          <span>{expanded ? "收起" : `再显示 ${hiddenCount} 个文件`}</span>
          <Icon name="chevronDown" size={14} className={cn("shrink-0 transition-transform duration-150", expanded && "rotate-180")} />
        </button>
      ) : null}
    </section>
  );
}

/* ---------- 3. 子智能体卡片（12 套独立几何图形与 12 色 + 运行态轻缓自旋） ---------- */

export interface SubagentCardProps {
  readonly subagent: TranscriptSubagentInfo;
  readonly canOpenInSidePanel?: boolean;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly className?: string;
}

/**
 * 子智能体卡片（AGY-011 & subagents.js:157,195,234 & conversation.css:1085-1114）：
 * - 对齐基线极简紧凑行内网格（无外框、无灰底、无右侧箭头，width:fit-content，0.85714rem / 1.5 行高）；
 * - 主会话正文卡片支持点击进入子智能体页面，并提供 hover（变主色）/ active（0.75）/ focus-visible 反馈；
 * - 同文档侧边/子智能体面板（canOpenInSidePanel === false）与关联会话整页内禁止嵌套再打开且本身不可点击；
 * - 运行态保留 12 套彩色图形与 6s 匀速轻缓自旋（由 motion-conversation.css 驱动，无外扩波纹环），完成态立即定格；
 * - 减少正文默认 hover，可点击语义由 aria-label 与光标承载，不设原生 title。
 */
export function SubagentCard({ subagent, canOpenInSidePanel = true, onOpenSubagent, className }: SubagentCardProps) {
  const rawStatus = String(subagent.status ?? "");
  const isRunning = subagent.running === true || rawStatus === "active" || rawStatus === "running" || rawStatus === "inProgress";
  const isFailed = subagent.status === "failed";
  const isDisabled = canOpenInSidePanel && subagent.disabled === true;
  const canClick = canOpenInSidePanel && !isDisabled && Boolean(onOpenSubagent && subagent.subagentId);
  const statusLabel =
    subagent.statusLabel ||
    (isRunning
      ? "执行中"
      : isFailed
        ? "执行失败"
        : subagent.status === "completed"
          ? "已完成"
          : subagent.status === "interrupted"
            ? "已中断"
            : subagent.status === "closed"
              ? "已关闭"
              : "已更新");

  return (
    <button
      type="button"
      data-role="subagent-card"
      data-subagent-id={subagent.subagentId}
      data-status={subagent.status}
      data-running={isRunning ? "true" : "false"}
      disabled={!canClick}
      aria-disabled={isDisabled ? "true" : undefined}
      aria-label={canClick ? `${subagent.name}，${statusLabel}，查看会话` : `${subagent.name}，${statusLabel}`}
      onClick={() => {
        if (canClick) onOpenSubagent?.(subagent.subagentId);
      }}
      className={cn(
        "subagent-item elves-focus-ring grid w-fit max-w-full min-w-0 grid-cols-[1.14286rem_minmax(0,1fr)_auto] items-center gap-x-2 m-0 border-0 bg-transparent px-0 py-0.5 text-left text-[0.85714rem] leading-[1.5] text-muted select-none [-webkit-user-select:none] transition-[color,opacity] duration-150 motion-reduce:transition-none",
        isRunning && "running",
        isFailed && "failed text-danger-text",
        isDisabled && "subagent-item-disabled opacity-45 cursor-default",
        canClick && !isFailed && "cursor-pointer rounded-[4px] hover:text-fg active:opacity-75",
        canClick && isFailed && "cursor-pointer rounded-[4px] hover:opacity-85 active:opacity-75",
        !canClick && !isDisabled && "cursor-default",
        className,
      )}
    >
      <SubagentAvatarIcon name={subagent.name || subagent.subagentId} running={isRunning} />
      <strong className="subagent-title min-w-0 truncate font-normal text-inherit">{subagent.name}</strong>
      <span
        className={cn(
          "subagent-state flex items-center whitespace-nowrap",
          isFailed ? "text-danger-text" : subagent.status === "completed" || isRunning ? "text-inherit" : "text-muted",
        )}
      >
        {statusLabel}
      </span>
    </button>
  );
}

/* ---------- 4. 统一无边框双级语义错误与重试链收敛（对齐 turn-error.js） ---------- */

export interface TurnErrorNoticeProps {
  readonly error: TranscriptErrorPayload | string;
  readonly backend?: "codex" | "claude" | "antigravity";
  readonly canRetry?: boolean;
  readonly retrying?: boolean;
  readonly collapsedRetryCount?: number;
  readonly onRetry?: () => void;
  readonly className?: string;
}

// 用户要求（turn-error.js:342）：仅用安全节点构造文本与 ^https?:// 外链，绝不使用 innerHTML；
// 当链接位于整段文案末尾时，链接独立换行显示（不和前面句子挤在同一行尾部）；句中链接保持行内，且不丢弃任何尾随标点。
function LinkedErrorText({ text }: { readonly text: string }) {
  const segments = splitErrorLinkedSegments(text);
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.type === "tail-link" && seg.href) {
          return (
            <span key={idx} className="mt-1 block break-all">
              <a href={seg.href} target="_blank" rel="noopener noreferrer" className="text-accent-text underline hover:opacity-80">
                {seg.text}
              </a>
              {seg.trailing ?? ""}
            </span>
          );
        }
        if (seg.type === "link" && seg.href) {
          return (
            <a key={idx} href={seg.href} target="_blank" rel="noopener noreferrer" className="break-all text-accent-text underline hover:opacity-80">
              {seg.text}
            </a>
          );
        }
        return <span key={idx}>{seg.text}</span>;
      })}
    </>
  );
}

/**
 * 统一无边框双级语义错误展示（对齐 turn-error.js:1,110,342,432 & conversation.css:716,776 & T-D6）：
 * - 用户要求三实例（Codex、Claude、Antigravity）会话内终态错误及位于回复后的独立过程错误统一采用无边框扁平样式，
 *   方案 A 双级语义直染：限流/过载采用 warning（--warning-text），其余一切失败采用 danger（--danger-text），取消中性灰错误；
 * - 仅显示真实上游 HTTP 错误码（400–599，过滤 AGY 负 JSON-RPC 码与 localFallback 本地伪造码）；
 * - 左侧 16px 图标由独立首行等高容器 .turn-error-icon（h-[1lh] / 回退 1.65em）垂直居中，绝不硬编码 margin-top；
 * - 用户要求重试按钮仅在对应实例支持重试时显示（Codex 限额/过载终态），不支持的实例绝不渲染；
 * - T-D6：错误原文与副详情严格保持 select-text 可选复制，严禁纳入标题禁选规则。
 */
export function TurnErrorNotice({ error, backend = "codex", canRetry, retrying = false, collapsedRetryCount = 0, onRetry, className }: TurnErrorNoticeProps) {
  const parsed = parseTurnError(error);
  const effectiveCanRetry =
    typeof canRetry === "boolean"
      ? canRetry
      : backend === "codex" && typeof error === "object" && error.canRetry === true && isRetryableTurnError(error, parsed);
  const isWarning = parsed.tone === "warning";

  return (
    <div
      role="alert"
      data-role="transcript-error-item"
      data-error-tone={parsed.tone}
      className={cn(
        "turn-error-notice flex w-full items-start gap-2 border-0 bg-transparent py-1 text-[length:var(--control-font-size-md,13px)] leading-[1.65] select-text",
        isWarning ? "tone-warning text-warning-text" : "tone-danger text-danger-text",
        className,
      )}
    >
      <span className="turn-error-icon inline-flex h-[1.65em] shrink-0 items-center justify-center" aria-hidden="true">
        <Icon name="alertTriangle" size={16} />
      </span>
      <div className="min-w-0 flex-1 break-words select-text">
        <div className={cn("inline", parsed.verbatim && "whitespace-pre-wrap")}>
          {parsed.displayCode ? (
            <span className="mr-1.5 inline-block rounded-[4px] bg-current/12 px-1 py-0.5 font-mono text-[length:var(--menu-description-font-size,11px)] font-semibold leading-none">
              {parsed.displayCode}
            </span>
          ) : null}
          <LinkedErrorText text={parsed.message} />

          {effectiveCanRetry && onRetry ? (
            <button
              type="button"
              data-role="turn-error-retry-button"
              disabled={retrying}
              aria-busy={retrying}
              aria-label={retrying ? "正在重试" : "重试"}
              onClick={onRetry}
              className="elves-focus-ring ml-2 inline-flex align-middle cursor-pointer items-center gap-1 rounded-[6px] border border-current/35 bg-transparent px-2 py-0.5 text-[length:var(--menu-description-font-size,11px)] font-medium text-current select-none hover:bg-current/10 disabled:cursor-wait disabled:opacity-60"
            >
              {/* 对齐 6072e9be6 conversation.css:749：错误内联重试按钮图标固定 13px。 */}
              <Icon name="refresh" size={13} className={cn(retrying && "animate-spin")} />
              <span>{retrying ? "重试中…" : "重试"}</span>
            </button>
          ) : null}
        </div>

        {collapsedRetryCount > 0 ? (
          <div data-role="retry-chain-collapsed-hint" className="mt-1 text-[length:var(--menu-description-font-size,11px)] text-muted select-text">
            已自动折叠前置 {collapsedRetryCount} 次相同重试失败记录
          </div>
        ) : null}

        {parsed.details.map((detail, idx) => (
          <div
            key={idx}
            className={cn(
              "turn-error-subdetail mt-1 text-[length:var(--control-font-size-sm,12px)] opacity-80 select-text",
              parsed.verbatim && "whitespace-pre-wrap",
            )}
          >
            <LinkedErrorText text={detail} />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------- 5. 上下文压缩分隔线与压缩状态/手动解锁横幅（对齐 compaction.js） ---------- */

export function CompactionDivider({ label = "已压缩上下文", detail }: { readonly label?: string; readonly detail?: string }) {
  return (
    <div data-role="compaction-divider" role="separator" aria-label={label} className="my-2 flex w-full items-center gap-3 select-none">
      <span className="h-px flex-1 bg-line" />
      <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-side px-2.5 py-0.5 text-[length:var(--menu-description-font-size,11px)] text-muted">
        <Icon name="sparkles" size={11} />
        <span>{label}</span>
        {detail ? <span className="opacity-75">· {detail}</span> : null}
      </span>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

export interface CompactionStatusBannerProps {
  readonly compaction: CompactionStateSnapshot | null | undefined;
  readonly showInProgressBanner?: boolean;
  readonly onCheckReceipt?: () => void;
  readonly onReload?: () => void;
  readonly onManualUnlock?: () => void;
  readonly className?: string;
}

/**
 * 上下文压缩恢复横幅（对齐 compaction.js:180,187）：
 * - 用户要求（2026-12-07）：彻底去除输入区正常压缩及与正文/占位符/按钮提示重复的横幅（默认 showInProgressBanner=false），
 *   主会话与侧边会话统一复用；仅在旧设备授权异常或回执结果未知/待确认需要人工核对解锁时渲染恢复横幅；
 * - 用户要求：Claude 已受理、尚未开始不是异常，空闲多久都不提示；真实结果未知或授权异常仍保留恢复入口。
 */
export function CompactionStatusBanner({
  compaction,
  showInProgressBanner = false,
  onCheckReceipt,
  onReload,
  onManualUnlock,
  className,
}: CompactionStatusBannerProps) {
  const model = resolveCompactionBannerState(compaction, { showInProgressBanner });
  const isRecoveryNeeded =
    Boolean(compaction?.deviceMismatch) ||
    compaction?.state === "unknown" ||
    (compaction?.state === "pending" && !compaction.acknowledged && !compaction.nativeConfirmed);
  if (!model.visible || (!showInProgressBanner && !isRecoveryNeeded)) return null;

  return (
    <div
      role="status"
      data-role="compaction-status-banner"
      data-compaction-state={compaction?.state ?? "idle"}
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-fg",
        model.tone === "warning" ? "border-warning-text/35 bg-warning-text/10" : "border-line bg-side",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {compaction?.state === "running" ? (
          <Spinner size={13} data-icon="sessionActive" />
        ) : (
          <Icon name="alertTriangle" size={14} className="shrink-0 text-warning-text" />
        )}
        <span className="min-w-0 break-words select-text">{model.text}</span>
      </span>

      <div className="flex shrink-0 items-center gap-1.5">
        {model.showCheckReceipt && onCheckReceipt ? (
          <Button variant="text" size="sm" compact onClick={onCheckReceipt}>
            查回执
          </Button>
        ) : null}
        {model.showReload && onReload ? (
          <Button variant="text" size="sm" compact onClick={onReload}>
            重新读取
          </Button>
        ) : null}
        {model.showManualUnlock && onManualUnlock ? (
          <Button variant="text" size="sm" compact onClick={onManualUnlock}>
            已人工确认
          </Button>
        ) : null}
      </div>
    </div>
  );
}
