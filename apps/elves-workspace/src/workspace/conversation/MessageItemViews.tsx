import { Badge, Button, Icon, type IconName, Spinner, cn } from "@elves/ui";
import { useEffect, useState } from "react";
import { describeToolOutputPipeline } from "../../../../../assets/harness/core/object-capabilities.js";
import { formatByteSize } from "../../../../../assets/harness/format.js";
import {
  TOOL_PRESENTATION_ICON_MAP,
  buildEditedFilesCardKey,
  clearEditedFilesOpenStateForTest,
  editedFileKindLabel,
  editedFilePathKeyForCard,
  formatEditedFileRecordsText,
  readPersistedEditedFilesOpenKeys,
  resolveToolCallCardPresentation,
  setEditedFileRowOpenStateForTest,
  splitEditedFilePath,
  summarizeEditedFilesTotals,
  writePersistedEditedFilesOpenKeys,
} from "../workspaceViewProjectors";
import type { TranscriptEditedFileEntry, TranscriptSubagentInfo, TranscriptToolCallInfo } from "./conversationCoreModel";
import {
  ActivityErrorRow,
  type ActivityErrorRowProps,
  ActivityFoldChevron,
  ActivityStepStateGlyph,
  CompactionDivider,
  CompactionStatusBanner,
  type CompactionStatusBannerProps,
  ReconnectingStatusNotice,
  TurnErrorNotice,
  type TurnErrorNoticeProps,
} from "./MessageItemViewParts";
import { SUBAGENT_VARIANT_COLORS, SubagentAvatarIcon, hashSubagentVariant } from "./SubagentAvatarIcon";
import { CommandShellBlock, GenericToolOutputBody, type PendingHydrationLookup, collectDeferredBlobIds, useToolHydrateState } from "./ToolOutputViews";
import { resolveToolHydrateFailure } from "./toolPresentationModel";

export {
  ActivityErrorRow,
  ActivityFoldChevron,
  ActivityStepStateGlyph,
  CompactionDivider,
  CompactionStatusBanner,
  ReconnectingStatusNotice,
  SUBAGENT_VARIANT_COLORS,
  SubagentAvatarIcon,
  TOOL_PRESENTATION_ICON_MAP,
  TurnErrorNotice,
  clearEditedFilesOpenStateForTest,
  editedFileKindLabel,
  editedFilePathKeyForCard,
  formatEditedFileRecordsText,
  hashSubagentVariant,
  setEditedFileRowOpenStateForTest,
};
export type { ActivityErrorRowProps, CompactionStatusBannerProps, TurnErrorNoticeProps };

/* ---------- 1. 工具调用详情卡片与延迟工具输出按需水合 ---------- */

export interface ToolCallPipelineInput extends TranscriptToolCallInfo {
  readonly rawItem?: Readonly<Record<string, unknown>>;
}

// 按 6072e9be6 恢复（LP-0413、LP-0157）：旧位置 assets/harness/core/object-capabilities.js:2073-2208 & features/messages/tool-output.js:215；
// ToolCallDetailCard 统一委托 describeToolOutputPipeline 单一真源计算延迟存根、体积摘要、截断态与补水动作文案，消除视图层双份实现。
export function resolveToolCallOutputPipeline(
  toolCall: ToolCallPipelineInput,
  options: { readonly itemId?: string; readonly streaming?: boolean; readonly canHydrate?: boolean } = {},
) {
  const streaming = options.streaming ?? (toolCall.status === "running" || toolCall.status === "inProgress");
  const canHydrate = options.canHydrate !== false;
  if (toolCall.rawItem && typeof toolCall.rawItem === "object") {
    return describeToolOutputPipeline(toolCall.rawItem, { streaming, canHydrate });
  }
  const hasOutput = typeof toolCall.output === "string" && toolCall.output.length > 0;
  const isDeferredStub = Boolean(toolCall.outputDeferred && !hasOutput);
  const blobId = toolCall.deferredBlobId || (isDeferredStub ? options.itemId || "deferred-output" : undefined);
  const deferredStub = isDeferredStub
    ? {
        deferred: true,
        blobId,
        ...(typeof toolCall.deferredByteLen === "number" && Number.isFinite(toolCall.deferredByteLen) ? { byteLen: toolCall.deferredByteLen } : {}),
        ...(typeof toolCall.outputPreview === "string" ? { preview: toolCall.outputPreview } : {}),
      }
    : undefined;
  const descriptorInput: Record<string, unknown> = toolCall.command
    ? {
        type: "commandExecution",
        command: toolCall.command,
        aggregatedOutput: deferredStub ?? toolCall.output ?? "",
        outputTruncated: toolCall.backgroundOutputTruncated === true,
      }
    : {
        type: toolCall.toolName || "toolCall",
        output: deferredStub ?? toolCall.output ?? "",
        outputTruncated: toolCall.backgroundOutputTruncated === true,
      };
  return describeToolOutputPipeline(descriptorInput, { streaming, canHydrate });
}

export interface ToolCallDetailCardProps {
  readonly itemId: string;
  readonly toolCall: ToolCallPipelineInput;
  readonly defaultOpen?: boolean;
  readonly onHydrateToolOutput?: ((itemId: string) => void | Promise<unknown>) & { readonly getPendingHydration?: PendingHydrationLookup };
  readonly getPendingHydration?: PendingHydrationLookup;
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
export function ToolCallDetailCard({ itemId, toolCall, defaultOpen = false, onHydrateToolOutput, getPendingHydration, className }: ToolCallDetailCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const isRunning = toolCall.status === "running" || toolCall.status === "inProgress";
  const isFailed = toolCall.status === "failed";
  const isInterrupted = toolCall.status === "interrupted";
  const pipeline = resolveToolCallOutputPipeline(toolCall, {
    itemId,
    streaming: isRunning,
    canHydrate: Boolean(onHydrateToolOutput),
  });
  const defaultHydrateLabel = pipeline.hydrationActionLabel || "加载完整输出";
  const deferredBlobIds = collectDeferredBlobIds(pipeline);
  const explicitPendingLookup =
    typeof getPendingHydration === "function"
      ? getPendingHydration
      : typeof onHydrateToolOutput?.getPendingHydration === "function"
        ? onHydrateToolOutput.getPendingHydration
        : undefined;
  // 按 6072e9be6 恢复（LP-0410 / LP-0635 / LP-0636）：旧位置 assets/harness/features/messages/tool-output.js:72-79,148-191,335-341；
  // 统一复用 useToolHydrateState（并发锁、区分 sessionStoreSyncing 与普通错误、折叠置 disposed 丢弃迟到回包、虚拟列表重挂经 pendingHydrationLookup 恢复禁用加载态）。
  const hydrate = useToolHydrateState({
    onHydrate: onHydrateToolOutput ? () => onHydrateToolOutput(itemId) : undefined,
    defaultLabel: defaultHydrateLabel,
    deferredBlobIds,
    fallbackKey: itemId,
    getPendingHydration: explicitPendingLookup,
    active: open && pipeline.mode === "deferred" && pipeline.needsHydration,
  });

  const externalFailure = toolCall.hydrateError ? resolveToolHydrateFailure(toolCall.hydrateError, defaultHydrateLabel) : null;
  const isHydrating = Boolean(open && (toolCall.hydrating || hydrate.hydrating));
  const hydrateError = hydrate.errorText || externalFailure?.errorText || "";
  const hydrateButtonLabel = isHydrating
    ? "正在加载完整输出..."
    : hydrate.errorText
      ? hydrate.buttonLabel
      : (externalFailure?.buttonLabel ?? defaultHydrateLabel);
  const needsHydration = pipeline.mode === "deferred" && pipeline.needsHydration;
  const deferredPreview = pipeline.mode === "deferred" ? pipeline.previewText || toolCall.outputPreview : toolCall.outputPreview;
  const bodyOutputMode = pipeline.mode === "deferred" ? "deferred" : pipeline.mode === "truncated" ? "truncated" : undefined;
  const { displayTitle, doneIconName } = resolveToolCallCardPresentation(toolCall);

  const handleToggleOpen = () => {
    setOpen(prev => !prev);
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
        aria-label={`${displayTitle}${isRunning ? "，执行中" : isFailed ? "，失败" : ""}`}
        onClick={handleToggleOpen}
        // 用户要求（2026-12-18，对齐 6072e9be6 conversation.css:15,791）：正文工具折叠卡头悬停不叠加灰底背景。
        className="elves-focus-ring flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-[10px] border-0 bg-transparent px-3 py-2 text-left text-[length:var(--control-font-size-md,13px)] select-none [-webkit-user-select:none]"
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
            <Icon name={doneIconName} size={14} className="text-muted" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-fg">{displayTitle}</span>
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
            {pipeline.formattedSize ||
              (typeof toolCall.deferredByteLen === "number" && Number.isFinite(toolCall.deferredByteLen) && toolCall.deferredByteLen > 0
                ? formatByteSize(toolCall.deferredByteLen)
                : "延迟输出")}
          </Badge>
        ) : null}
        {/* 对齐 6072e9be6 conversation.css:798,813：工具卡折叠箭头固定 12px。 */}
        <Icon name="chevronRight" size={12} className={cn("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")} />
      </button>

      {open ? (
        <div
          data-role="tool-call-body"
          data-output-mode={bodyOutputMode}
          data-blob-id={needsHydration && pipeline.blobId ? pipeline.blobId : undefined}
          className="tool-body flex flex-col gap-2 border-t border-line px-3 py-2.5 text-[length:var(--control-font-size-sm,12px)] text-muted select-text"
        >
          {toolCall.command ? (
            <CommandShellBlock
              commandText={toolCall.command}
              outputText={toolCall.output || ""}
              outputPreview={deferredPreview}
              outputDeferred={needsHydration}
              outputTruncated={pipeline.backendTruncated || toolCall.backgroundOutputTruncated}
              outputSummary={pipeline.summaryText || undefined}
              deferredBlobIds={deferredBlobIds}
              showDeferredSummary={false}
              backgroundSummary={toolCall.backgroundSummary}
              outputDataRole={toolCall.output ? "tool-call-hydrated-output" : undefined}
              className="my-0"
            />
          ) : !needsHydration ? (
            // 用户要求（2026-12-18 15:38）：通用工具展开态对回基线 v0.1.3，不再渲染入参 JSON（argumentsText），统一由 GenericToolOutputBody 渲染纯文本/图片结果。
            <GenericToolOutputBody
              parts={toolCall.resultParts}
              output={toolCall.output}
              running={isRunning}
              outputDataRole={toolCall.output ? "tool-call-hydrated-output" : undefined}
              className="my-0"
            />
          ) : null}

          {!toolCall.output && needsHydration ? (
            <div data-role="tool-call-deferred-stub" className="flex flex-col gap-2">
              {!toolCall.command && deferredPreview ? (
                <pre className="tool-output m-0 max-h-36 overflow-auto rounded-[6px] border border-line bg-bg px-2.5 py-1.5 font-mono text-[length:var(--code-font-size,12px)] text-muted select-text">
                  <code>{deferredPreview}</code>
                </pre>
              ) : null}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="tool-result-empty muted text-[length:var(--menu-description-font-size,11px)] text-muted select-text">
                  {pipeline.summaryText}
                </span>
                {onHydrateToolOutput && pipeline.hydrationActionLabel ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    compact
                    aria-label={hydrateButtonLabel}
                    loading={isHydrating}
                    disabled={isHydrating}
                    onClick={() => hydrate.triggerHydrate()}
                  >
                    {hydrateButtonLabel}
                  </Button>
                ) : null}
              </div>
              {hydrateError ? (
                <p className="tool-result-empty muted tool-hydrate-error m-0 text-[length:var(--menu-description-font-size,11px)] text-danger-text select-text">
                  {hydrateError}
                </p>
              ) : null}
            </div>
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
  readonly cardKey?: string;
  /** 仅实时运行中轮次首次收敛挂载时为 true，触发单次 220ms 纯 opacity 淡入（遵守 UI-021 零 transform，历史会话与虚拟滚动复挂载不重播） */
  readonly liveEntering?: boolean;
  /** @deprecated LP-0004 已移除点击文件行打开未暂存 Git 差异的按钮分支，保留可选类型仅兼容尚未清理的透传方 */
  readonly onOpenDiff?: (path: string) => void;
  readonly onToggleOpen?: () => void;
  readonly className?: string;
}

const MAX_CONSUMED_LIVE_EDITED_FILES_KEYS = 256;
const consumedLiveEditedFilesKeys = new Set<string>();

function consumeLiveEditedFilesCardEntrance(cardKey: string, liveEntering: boolean): boolean {
  if (!liveEntering || !cardKey) return false;
  if (consumedLiveEditedFilesKeys.has(cardKey)) return false;
  if (consumedLiveEditedFilesKeys.size >= MAX_CONSUMED_LIVE_EDITED_FILES_KEYS) {
    const oldest = consumedLiveEditedFilesKeys.values().next().value;
    if (oldest !== undefined) consumedLiveEditedFilesKeys.delete(oldest);
  }
  consumedLiveEditedFilesKeys.add(cardKey);
  return true;
}

export function clearConsumedLiveEditedFilesForTest(): void {
  consumedLiveEditedFilesKeys.clear();
}

// 用户要求（edited-files.js:458 & conversation.css:1061-1087，LP-0004 按 6072e9be6 恢复）：
// - 图标尺寸仅按图形规格设置，不承担布局职责：用户要求（2026-12-22）按基线调整为紧凑单行标题头，底框尺寸（28×28）与居中由独立容器 .edited-files-icon 承载，内部 fileChange 图标保持 16px，左侧图标与标题同行、右侧展示总增删行 +N -M；
// - 文件路径拆分为浅色目录前缀 + 前景色文件名（.edited-files-name），不叠多余标签徽章，右侧展示 +N -M；
// - 每个文件行统一为 <details class="edited-files-row">，点击在卡片内按操作顺序展开此轮修改记录（用户要求 2026-12-22 移除展开详情顶部「此轮文件修改记录（按操作顺序）」标题），跨虚拟列表卸载保留展开状态并触发 onToggleOpen 锚定；
// - 超过 3 个文件时折叠，底部渲染全宽按钮“再显示 N 个文件 / 收起”（select-none 满足 T-D6）；
// - 文件阅读字号覆盖差异正文（var(--file-reading-font-size, 13px)），文件名与汇总列表继续使用原界面字号。
export function EditedFilesSummaryCard({ files, incomplete = false, cardKey, liveEntering = false, onToggleOpen, className }: EditedFilesSummaryCardProps) {
  const [expanded, setExpanded] = useState(files.length <= 3);
  const effectiveCardKey = buildEditedFilesCardKey(files, cardKey);
  const [shouldAnimateEnter] = useState(() => consumeLiveEditedFilesCardEntrance(effectiveCardKey, liveEntering));
  const [openState, setOpenState] = useState<{ readonly cardKey: string; readonly keys: ReadonlySet<string> }>(() => ({
    cardKey: effectiveCardKey,
    keys: readPersistedEditedFilesOpenKeys(effectiveCardKey),
  }));
  const activeOpenPathKeys = openState.cardKey === effectiveCardKey ? openState.keys : readPersistedEditedFilesOpenKeys(effectiveCardKey);

  if (files.length === 0) return null;

  const visibleFiles = expanded ? files : files.slice(0, 3);
  const hiddenCount = Math.max(0, files.length - visibleFiles.length);
  const isExpanded = files.length > 3 ? expanded : false;
  // 按 v0.1.3 基线还原（UIP-0130 / edited-files.js:352-368）：所有文件均具备有效增删行统计时，在标题行展示总增删行（+N -M）。
  const { totalAdditions, totalDeletions } = summarizeEditedFilesTotals(files);

  const handleRowToggle = (pathKey: string, nextOpen: boolean) => {
    const current = readPersistedEditedFilesOpenKeys(effectiveCardKey);
    const wasOpen = current.has(pathKey);
    if (nextOpen === wasOpen) return;
    if (nextOpen) current.add(pathKey);
    else current.delete(pathKey);
    writePersistedEditedFilesOpenKeys(effectiveCardKey, current);
    setOpenState({ cardKey: effectiveCardKey, keys: new Set(current) });
    onToggleOpen?.();
  };

  return (
    <section
      data-role="edited-files-summary-card"
      data-expanded={String(isExpanded)}
      data-live-entering={shouldAnimateEnter ? "true" : undefined}
      aria-label="已编辑文件汇总"
      // 按 v0.1.3 基线还原（UIP-0152 / style.css:2539-2564）：卡片与列表容器恢复 display: block 块级布局，标题行保留 font-semibold（600）与底边距 20px（手机 16px），行间无分隔线，行内边距 7px 14px（手机 12px）。
      className={cn(
        "edited-files-card mb-5 max-[760px]:mb-4 block w-full min-w-0 overflow-hidden rounded-[12px] border border-line bg-side text-[1rem] text-fg",
        shouldAnimateEnter && "is-live-entering",
        className,
      )}
    >
      <div className="edited-files-heading flex items-center justify-between gap-3 px-3.5 max-[760px]:px-3 py-2.5 font-semibold leading-[1.5]">
        <div className="edited-files-title flex min-w-0 flex-1 items-center gap-2.5">
          <span className="edited-files-icon inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[7px] bg-bg text-muted" aria-hidden="true">
            <Icon name="fileChange" size={16} />
          </span>
          <span className="truncate font-semibold text-fg">{incomplete ? `已加载 ${files.length} 个文件的修改` : `已编辑 ${files.length} 个文件`}</span>
        </div>
        {totalAdditions !== null && totalDeletions !== null ? (
          <span
            className="edited-files-counts inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[0.85714rem] font-normal tabular-nums"
            aria-label={`新增 ${totalAdditions} 行，删除 ${totalDeletions} 行`}
          >
            <span className="diff-added text-success-text">+{totalAdditions}</span>
            <span className="diff-deleted text-danger-text">-{totalDeletions}</span>
          </span>
        ) : null}
      </div>

      <div className="edited-files-list block min-w-0 border-t border-line">
        {visibleFiles.map(file => {
          const label = file.displayPath || file.path;
          const pathKey = editedFilePathKeyForCard(file.path);
          const isRowOpen = activeOpenPathKeys.has(pathKey);
          const { dir, name } = splitEditedFilePath(label);
          const hasFileStats = typeof file.additions === "number" && typeof file.deletions === "number";
          const statsNode = hasFileStats ? (
            <span
              className="edited-files-counts inline-flex shrink-0 items-center gap-1 pl-3 whitespace-nowrap text-[0.85714rem] font-normal tabular-nums"
              aria-label={`新增 ${file.additions} 行，删除 ${file.deletions} 行`}
            >
              <span className="diff-added text-success-text">+{file.additions}</span>
              <span className="diff-deleted text-danger-text">-{file.deletions}</span>
            </span>
          ) : null;
          const pathNode = (
            <span className="edited-files-path min-w-0 flex-1 truncate text-[0.92857rem] text-muted">
              {dir ? <span>{dir}</span> : null}
              <span className="edited-files-name text-fg">{name}</span>
            </span>
          );

          // 按 6072e9be6 恢复（LP-0004）：旧位置 assets/harness/features/messages/edited-files.js:464-490
          return (
            <details
              key={pathKey}
              data-role="edited-file-row"
              data-file-path={file.path}
              data-path-key={pathKey}
              open={isRowOpen}
              onToggle={event => handleRowToggle(pathKey, event.currentTarget.open)}
              className="edited-files-row min-w-0"
            >
              <summary
                title={label}
                className="edited-files-summary elves-focus-ring flex w-full min-w-0 cursor-pointer list-none items-center justify-between px-3.5 max-[760px]:px-3 py-[7px] leading-[1.5] text-fg select-none [-webkit-user-select:none] hover:bg-hover [&::-webkit-details-marker]:hidden"
              >
                {pathNode}
                {statsNode}
              </summary>
              {isRowOpen ? (
                <div className="edited-files-detail min-w-0 px-3.5 max-[760px]:px-3 pt-1 pb-3 select-text">
                  <pre className="edited-files-diff m-0 max-h-[300px] overflow-auto rounded-[8px] bg-code px-3 py-2.5 font-mono text-[length:var(--file-reading-font-size,13px)] leading-[1.65] text-fg-secondary select-text">
                    <code>{formatEditedFileRecordsText(file)}</code>
                  </pre>
                </div>
              ) : null}
            </details>
          );
        })}
      </div>

      {files.length > 3 ? (
        <button
          type="button"
          data-role="edited-files-toggle-more"
          aria-expanded={expanded}
          aria-label={expanded ? "收起文件列表" : `再显示 ${hiddenCount} 个文件`}
          onClick={() => {
            setExpanded(prev => !prev);
            onToggleOpen?.();
          }}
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
 * - 用户要求主会话正文的子智能体卡片保持可点击进入对应子智能体页面；同文档侧边/子智能体面板（canOpenInSidePanel === false）
 *   与关联会话整页内禁止嵌套再打开，且非主面板本身不可点击，不跨面板读取主会话 subagentsEnabled()，避免切回主会话 rebind 暂态误置灰残留。（LP-0634 按 6072e9be6 恢复）
 * - 运行态保留 12 套彩色图形与 6s 匀速轻缓自旋（由 motion-conversation.css 驱动，无外扩波纹环），完成态立即定格；
 * - 用户要求减少会话正文非必要默认 hover，子智能体卡片可点击语义改由 aria-label 与光标承载，不设原生 title。（LP-0634 按 6072e9be6 恢复）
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
        // 按 v0.1.3 基线还原（UIP-0129 / subagents.js:147-180 & style.css:2567-2569）：主会话可点击子智能体卡片显示 pointer 光标，悬停反馈限定于精确指针设备以避免触屏粘滞悬停。
        canClick && !isFailed && "cursor-pointer rounded-[4px] [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg active:opacity-75",
        canClick && isFailed && "cursor-pointer rounded-[4px] [@media(hover:hover)_and_(pointer:fine)]:hover:opacity-85 active:opacity-75",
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

/** 统一判定活动摘要动效所属文档是否处于后台或桌面托盘隐藏态（同时覆盖 document.hidden 与 data-page-hidden="true"）。 */
export function isDocumentPageHidden(doc: Document | null | undefined = typeof document === "undefined" ? null : document): boolean {
  return Boolean(doc && (doc.hidden === true || doc.documentElement?.getAttribute?.("data-page-hidden") === "true"));
}

// 用户确认 N1-D 840ms 档（2026-12-23，与 motion-conversation.css / activityStreamModel.ts 等比联动）：
// 摘要行图标变化时，旧图标以 command-group-icon-out（620ms 纯透明度淡出）退场，新图标以 command-group-icon-in（620ms 纯透明度淡入）入场，
// 两者叠放在同一 16px 槽位；优先由 onAnimationEnd 收口，并提供 620+120=740ms 兜底超时。
// 减少动态效果或页面处于后台/托盘隐藏态时直接替换并立即清零在途残影，不播放过渡。
const COMMAND_GROUP_ICON_FALLBACK_MS = 740;

export function CommandGroupStateIcon({ name, reducedMotion }: { readonly name: IconName; readonly reducedMotion: boolean }) {
  const [state, setState] = useState<{ readonly current: IconName; readonly ghost: IconName | null; readonly seq: number }>({
    current: name,
    ghost: null,
    seq: 0,
  });
  if (state.current !== name) {
    // 渲染期同步派生：新旧图标在同一帧并存，避免先出现新图标、再补播放动画造成闪一下。
    const animate = !reducedMotion && !isDocumentPageHidden();
    setState({ current: name, ghost: animate ? state.current : null, seq: animate ? state.seq + 1 : state.seq });
  }
  const ghost = state.current === name && !reducedMotion ? state.ghost : null;
  const activeSeq = state.seq;
  useEffect(() => {
    if (!ghost) return undefined;
    if (reducedMotion || isDocumentPageHidden()) {
      setState(prev => (prev.ghost ? { current: prev.current, ghost: null, seq: prev.seq } : prev));
      return undefined;
    }
    const timer = setTimeout(
      () => setState(prev => (prev.seq === activeSeq && prev.ghost ? { current: prev.current, ghost: null, seq: prev.seq } : prev)),
      COMMAND_GROUP_ICON_FALLBACK_MS,
    );
    return () => clearTimeout(timer);
  }, [activeSeq, ghost, reducedMotion]);
  return (
    <>
      {ghost ? <Icon key={`ghost:${activeSeq}`} name={ghost} size={16} className="is-exiting pointer-events-none" /> : null}
      <Icon
        key={`current:${name}`}
        name={name}
        size={16}
        className={ghost ? "is-entering" : undefined}
        onAnimationEnd={event => {
          if (event.target !== event.currentTarget || event.animationName !== "command-group-icon-in") return;
          setState(prev => (prev.seq === activeSeq && prev.ghost ? { current: prev.current, ghost: null, seq: prev.seq } : prev));
        }}
      />
    </>
  );
}
