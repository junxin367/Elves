import { Badge, Button, Icon, Spinner, cn } from "@elves/ui";
import { type ReactNode, useState } from "react";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import type { TranscriptEditedFileEntry, TranscriptErrorPayload, TranscriptSubagentInfo, TranscriptToolCallInfo } from "./conversationCoreModel";
import { CommandShellBlock } from "./ConversationPaneHelpers";
import {
  type CompactionStateSnapshot,
  isRetryableTurnError,
  parseTurnError,
  resolveCompactionBannerState,
  splitErrorLinkedSegments,
} from "./transcriptFeaturesModel";

function splitEditedFilePath(pathValue: string): { readonly dir: string; readonly name: string } {
  const normalized = String(pathValue || "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: normalized };
  return { dir: normalized.slice(0, idx + 1), name: normalized.slice(idx + 1) };
}

function resolveEditedFileInlineDiff(file: TranscriptEditedFileEntry): string {
  if (typeof file.diff === "string" && file.diff.trim()) return file.diff;
  if (Array.isArray(file.records) && file.records.length > 0) {
    return file.records
      .map(record => (typeof record.diff === "string" ? record.diff.trim() : ""))
      .filter(Boolean)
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
  const hasAnyStats = files.some(f => typeof f.additions === "number" || typeof f.deletions === "number");
  const totalAdditions = hasAnyStats ? files.reduce((sum, f) => sum + (typeof f.additions === "number" ? f.additions : 0), 0) : null;
  const totalDeletions = hasAnyStats ? files.reduce((sum, f) => sum + (typeof f.deletions === "number" ? f.deletions : 0), 0) : null;

  return (
    <section
      data-role="edited-files-summary-card"
      aria-label="已编辑文件汇总"
      className={cn(
        "edited-files-card mb-2 flex w-full min-w-0 flex-col overflow-hidden rounded-[12px] border border-line bg-side text-[length:var(--font-size,14px)] text-fg",
        className,
      )}
    >
      <div className="edited-files-heading flex items-center gap-3 px-3.5 py-3 leading-[1.5]">
        <span className="edited-files-icon inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-bg text-muted" aria-hidden="true">
          <Icon name="fileChange" size={20} />
        </span>
        <div className="edited-files-title grid min-w-0 flex-1 gap-[3px]">
          <span className="truncate font-semibold text-fg">{incomplete ? `已加载 ${files.length} 个文件的修改` : `已编辑 ${files.length} 个文件`}</span>
          {totalAdditions !== null && totalDeletions !== null ? (
            <span className="edited-files-counts flex items-center gap-2 text-[0.85714rem] font-normal tabular-nums">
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
            <span className="edited-files-stats flex shrink-0 items-center gap-1.5 text-[0.85714rem] tabular-nums">
              {typeof file.additions === "number" ? <span className="diff-added text-success-text">+{file.additions}</span> : null}
              {typeof file.deletions === "number" ? <span className="diff-deleted text-danger-text">-{file.deletions}</span> : null}
            </span>
          );
          const pathNode = (
            <span className="edited-files-path min-w-0 flex-1 truncate text-[0.92857rem]" title={label}>
              {dir ? <span className="text-muted">{dir}</span> : null}
              <span className="edited-files-name font-medium text-fg">{name}</span>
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
                className="edited-files-item-summary elves-focus-ring flex w-full min-w-0 cursor-pointer items-center justify-between gap-2.5 border-0 border-b border-line bg-transparent px-3.5 py-2 text-left leading-[1.45] text-fg select-none [-webkit-user-select:none] last:border-b-0 hover:bg-hover"
              >
                {pathNode}
                {statsNode}
              </button>
            );
          }

          if (inlineDiff) {
            return (
              <details
                key={file.path}
                data-role="edited-file-row"
                data-file-path={file.path}
                className="edited-files-item border-b border-line last:border-b-0"
              >
                <summary className="edited-files-item-summary flex w-full min-w-0 cursor-pointer list-none items-center justify-between gap-2.5 px-3.5 py-2 leading-[1.45] text-fg select-none [-webkit-user-select:none] hover:bg-hover [&::-webkit-details-marker]:hidden">
                  {pathNode}
                  {statsNode}
                </summary>
                <div className="edited-files-detail border-t border-line bg-code px-3.5 py-2 select-text">
                  <pre className="edited-files-diff m-0 max-h-64 overflow-auto font-mono text-[length:var(--file-reading-font-size,13px)] leading-[1.5] text-fg-secondary select-text">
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
              className="edited-files-item-summary flex w-full min-w-0 items-center justify-between gap-2.5 border-b border-line px-3.5 py-2 leading-[1.45] text-fg last:border-b-0"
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
          className="edited-files-more elves-focus-ring flex min-h-9 w-full cursor-pointer items-center justify-between gap-2 border-0 border-t border-line bg-transparent px-3.5 py-2 text-left text-[0.92857rem] font-medium text-muted select-none [-webkit-user-select:none] hover:bg-hover hover:text-fg"
        >
          <span>{expanded ? "收起" : `再显示 ${hiddenCount} 个文件`}</span>
          <Icon name="chevronDown" size={14} className={cn("shrink-0 transition-transform duration-150", expanded && "rotate-180")} />
        </button>
      ) : null}
    </section>
  );
}

/* ---------- 3. 子智能体卡片（12 套独立几何图形与 12 色 + 运行态轻缓自旋） ---------- */

// 用户要求（subagents.js:157 & conversation.css:1096）：
// 子智能体内置图标扩展为 12 套独立几何图形与 12 色（0～5 保留原色，6～11 新增且浅深背景均满足非文本 >= 3:1），
// 按显示名称 FNV-1a 哈希稳定映射，保持正文卡片、关联菜单与子智能体列表同源一致。
export const SUBAGENT_VARIANT_COLORS: readonly string[] = [
  "#35aa87",
  "#df8c4f",
  "#8a70dc",
  "#d96591",
  "#4a91d1",
  "#9a9b3c",
  "#2699b0",
  "#d8645a",
  "#6278df",
  "#3d9b4d",
  "#be68c9",
  "#b68422",
];

export function hashSubagentVariant(name: string | null | undefined): number {
  const normalized = typeof name === "string" ? name : String(name ?? "");
  let hash = 2166136261;
  for (const ch of normalized) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 12;
}

const SUNBURST_ANGLES = Array.from({ length: 16 }, (_, idx) => idx * 22.5);

function SubagentGeometricGlyph({ variant }: { readonly variant: number }): ReactNode {
  switch (variant % 12) {
    case 0:
      return (
        <>
          <circle cx={10} cy={5} r={3} />
          <circle cx={14.33} cy={7.5} r={3} />
          <circle cx={14.33} cy={12.5} r={3} />
          <circle cx={10} cy={15} r={3} />
          <circle cx={5.67} cy={12.5} r={3} />
          <circle cx={5.67} cy={7.5} r={3} />
          <circle cx={10} cy={10} r={3} />
        </>
      );
    case 1:
      return (
        <path d="M10 10C3 10 1 5 5 3 9 1 10 6 10 10ZM10 10C10 3 15 1 17 5 19 9 14 10 10 10ZM10 10C17 10 19 15 15 17 11 19 10 14 10 10ZM10 10C10 17 5 19 3 15 1 11 6 10 10 10Z" />
      );
    case 2:
      return <path d="M10 1.5 12.5 7.5 18.5 10 12.5 12.5 10 18.5 7.5 12.5 1.5 10 7.5 7.5Z" />;
    case 3:
      return <path d="M10 2v16M2 10h16M4.35 4.35l11.3 11.3M4.35 15.65l11.3-11.3" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />;
    case 4:
      return <path d="M10 2 18 10 10 18 2 10Z" />;
    case 5:
      return (
        <>
          {SUNBURST_ANGLES.map(angle => (
            <path key={angle} d="M10 2v5.5" transform={`rotate(${angle} 10 10)`} />
          ))}
        </>
      );
    case 6:
      return <path d="M10 2 16.93 6v8L10 18 3.07 14V6Z" />;
    case 7:
      return (
        <>
          <circle cx={10} cy={6.2} r={3.6} />
          <circle cx={6.7} cy={12.2} r={3.6} />
          <circle cx={13.3} cy={12.2} r={3.6} />
        </>
      );
    case 8:
      return (
        <>
          <circle cx={10} cy={10} r={6.8} fill="none" strokeWidth={2} />
          <circle cx={10} cy={10} r={2.6} />
        </>
      );
    case 9:
      return <path d="M10 1.8 12.1 6.3 17.1 5.9 14.2 10 17.1 14.1 12.1 13.7 10 18.2 7.9 13.7 2.9 14.1 5.8 10 2.9 5.9 7.9 6.3Z" />;
    case 10:
      return (
        <>
          <rect x={7.5} y={2.2} width={5} height={15.6} rx={2.5} />
          <rect x={2.2} y={7.5} width={15.6} height={5} rx={2.5} />
        </>
      );
    default:
      return (
        <>
          <circle cx={6.2} cy={6.2} r={2.8} />
          <circle cx={13.8} cy={6.2} r={2.8} />
          <circle cx={6.2} cy={13.8} r={2.8} />
          <circle cx={13.8} cy={13.8} r={2.8} />
        </>
      );
  }
}

export interface SubagentCardProps {
  readonly subagent: TranscriptSubagentInfo;
  readonly canOpenInSidePanel?: boolean;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly className?: string;
}

/**
 * 子智能体卡片（AGY-011 & subagents.js:157,195,234 & conversation.css:1086,1094,1096）：
 * - 用户要求主会话正文的子智能体卡片保持可点击进入对应子智能体页面，并提供 hover / active / focus-visible 反馈；
 * - 同文档侧边/子智能体面板（canOpenInSidePanel === false）与关联会话整页内禁止嵌套再打开且本身不可点击；
 * - 用户要求运行态保留 12 套彩色图形与轻缓自旋（6s linear infinite），去除外扩波纹环，完成态立即定格；
 * - 用户要求减少会话正文非必要默认 hover，子智能体卡片可点击语义改由 aria-label 与光标承载，不设原生 title。
 */
export function SubagentCard({ subagent, canOpenInSidePanel = true, onOpenSubagent, className }: SubagentCardProps) {
  const rawStatus = String(subagent.status ?? "");
  const isRunning = subagent.running === true || rawStatus === "active" || rawStatus === "running" || rawStatus === "inProgress";
  const isFailed = subagent.status === "failed";
  const isDisabled = canOpenInSidePanel && subagent.disabled === true;
  const canClick = canOpenInSidePanel && !isDisabled && Boolean(onOpenSubagent && subagent.subagentId);
  const variant = hashSubagentVariant(subagent.name || subagent.subagentId);
  const variantColor = SUBAGENT_VARIANT_COLORS[variant] ?? SUBAGENT_VARIANT_COLORS[0];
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
        "subagent-item elves-focus-ring flex w-full min-w-0 items-center justify-between gap-2.5 rounded-[10px] border border-line bg-side/60 px-3 py-2 text-left text-[length:var(--control-font-size-md,13px)] text-fg select-none [-webkit-user-select:none]",
        isRunning && "running",
        isFailed && "failed border-danger-solid/35",
        isDisabled && "subagent-item-disabled opacity-60",
        canClick ? "cursor-pointer hover:bg-hover/75 active:opacity-75" : "cursor-default opacity-80",
        className,
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {/* 对齐 6072e9be6 conversation.css:1092：子智能体图标容器固定 1.14286rem（默认 16px 并随界面字号缩放）。 */}
        <span
          data-variant={variant}
          aria-hidden="true"
          style={{ color: variantColor }}
          className="subagent-icon inline-flex h-[1.14286rem] w-[1.14286rem] shrink-0 items-center justify-center leading-none"
        >
          <svg
            viewBox="0 0 20 20"
            width={16}
            height={16}
            fill="currentColor"
            stroke="currentColor"
            strokeWidth={1.2}
            strokeLinecap="round"
            aria-hidden="true"
            focusable="false"
            className={cn("block h-full w-full overflow-visible", isRunning && "animate-[spin_6s_linear_infinite] motion-reduce:animate-none")}
          >
            <SubagentGeometricGlyph variant={variant} />
          </svg>
        </span>
        <strong className="subagent-title truncate font-medium text-fg">{subagent.name}</strong>
      </span>

      <span className="subagent-state flex shrink-0 items-center gap-1.5">
        <span className={cn("text-[length:var(--control-font-size-sm,12px)]", isFailed ? "text-danger-text" : isRunning ? "text-accent-text" : "text-muted")}>
          {statusLabel}
        </span>
        {canClick ? <Icon name="chevronRight" size={13} className="text-muted" /> : null}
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
