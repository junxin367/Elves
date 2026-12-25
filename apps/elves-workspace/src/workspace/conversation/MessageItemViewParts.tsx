import { Button, Icon, type IconName, Spinner, cn } from "@elves/ui";
import { COMPACTION_COPY } from "../../protocol/conversation/compaction";
import { TOOL_PRESENTATION_ICON_MAP } from "../workspaceViewProjectors";
import type { TranscriptErrorPayload } from "./conversationCoreModel";
import { type ActivityStepItem, type ActivityStepStatus, genericToolPresentation, type normalizeActivityStepKind } from "./conversationModel";
import { TranscriptEventLine } from "./TranscriptEventLine";
import {
  type CompactionNativeCommandLike,
  type CompactionStateSnapshot,
  isRetryableTurnError,
  parseTurnError,
  resolveCompactionBannerState,
  splitErrorLinkedSegments,
} from "./transcriptFeaturesModel";

/* ---------- 1. 统一无边框双级语义错误与重试链收敛（对齐 turn-error.js） ---------- */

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
export interface ActivityErrorRowProps {
  readonly error: TranscriptErrorPayload | string;
  readonly itemId?: string;
  readonly className?: string;
}

// 按 6072e9be6 恢复（LP-0097）：旧位置 assets/harness/features/conversation/turn-error.js:458-517；
// 历史过程错误与最终回复后尾部报错按紧凑无边框样式渲染：无额外详情渲染 .activity-error-row，有去重后扩展详情渲染可展开 <details class="activity-error-details">。
export function ActivityErrorRow({ error, itemId, className }: ActivityErrorRowProps) {
  const parsed = parseTurnError(error);
  const seenDetails = new Set<string>([parsed.message.trim()]);
  const extraDetail: string[] = [];
  const rawAdditional = typeof error === "object" && error !== null && typeof error.additionalDetails === "string" ? [error.additionalDetails] : [];
  for (const raw of [...parsed.details, ...rawAdditional]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seenDetails.has(trimmed)) continue;
    seenDetails.add(trimmed);
    extraDetail.push(trimmed);
  }
  const isWarning = parsed.tone === "warning";
  const toneClasses = isWarning ? "tone-warning text-warning-text" : "tone-danger text-danger-text";
  const textNode = (
    <span className={cn("activity-error-text min-w-0 flex-1 break-words select-text", parsed.verbatim && "is-verbatim whitespace-pre-wrap")}>
      {parsed.displayCode ? (
        <span className="turn-error-code mr-1.5 inline-block rounded-[4px] bg-current/12 px-1 py-0.5 font-mono text-[length:var(--menu-description-font-size,11px)] font-semibold leading-none">
          {parsed.displayCode}
        </span>
      ) : null}
      <LinkedErrorText text={parsed.message} />
    </span>
  );

  if (extraDetail.length === 0) {
    return (
      <div
        data-role="activity-error-row"
        data-error-tone={parsed.tone}
        data-item-id={itemId || undefined}
        className={cn(
          "activity-error-row flex w-full min-w-0 items-start gap-[7px] py-1 text-[length:var(--control-font-size-sm,12px)] leading-[1.55] select-text",
          toneClasses,
          className,
        )}
      >
        <span className="activity-error-icon inline-flex h-[1.55em] shrink-0 items-center justify-center" aria-hidden="true">
          <Icon name="alertTriangle" size={14} />
        </span>
        {textNode}
      </div>
    );
  }

  return (
    <details
      data-role="activity-error-details"
      data-error-tone={parsed.tone}
      data-item-id={itemId || undefined}
      className={cn(
        "activity-error-details w-full min-w-0 py-1 text-[length:var(--control-font-size-sm,12px)] leading-[1.55] select-text",
        toneClasses,
        className,
      )}
    >
      <summary className="activity-error-summary flex min-w-0 cursor-pointer list-none items-start gap-[7px] [&::-webkit-details-marker]:hidden">
        <span className="activity-error-icon inline-flex h-[1.55em] shrink-0 items-center justify-center" aria-hidden="true">
          <Icon name="alertTriangle" size={14} />
        </span>
        {textNode}
        {/* 遵循 DESIGN.md 第 12.1 / 56.1 条：折叠箭头首行居中由独立 .activity-error-chevron 槽位承载，.reconnecting-chevron 仅保留 12px 图形与旋转动效。（LP-0097 按 6072e9be6 恢复） */}
        <span className="activity-error-chevron inline-flex h-[1.55em] shrink-0 items-center justify-center" aria-hidden="true">
          <Icon name="chevronDown" size={12} className="reconnecting-chevron shrink-0" />
        </span>
      </summary>
      <div className="activity-error-detail mt-1 pl-5 opacity-85 select-text">
        {extraDetail.map((entry, idx) => (
          <div key={idx} className={cn("activity-error-detail-line", parsed.verbatim && "whitespace-pre-wrap")}>
            <LinkedErrorText text={entry} />
          </div>
        ))}
      </div>
    </details>
  );
}

export function TurnErrorNotice({ error, backend = "codex", canRetry, retrying = false, collapsedRetryCount = 0, onRetry, className }: TurnErrorNoticeProps) {
  // 按 6072e9be6 恢复（LP-0097）：行内过程错误与回复后尾部报错复用 ActivityErrorRow 紧凑无边框行，与轮次终态 turn-error-notice 区分。
  if (typeof error === "object" && error !== null && error.isActivityError === true) {
    return <ActivityErrorRow error={error} className={className} />;
  }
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
        <div className={cn("turn-error-text inline", parsed.verbatim && "is-verbatim whitespace-pre-wrap")}>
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
              parsed.verbatim && "is-verbatim whitespace-pre-wrap",
            )}
          >
            <LinkedErrorText text={detail} />
          </div>
        ))}
      </div>
    </div>
  );
}

// 按 6072e9be6 恢复（LP-0621）：旧位置 assets/harness/features/messages/items.js:170-217；
// 时间线出现 Reconnecting X/Y 错误条目时，无附加详情渲染纯 div.reconnecting-status.muted.is-plain，有附加详情渲染可展开 <details> 与链接化错误详情。
export function ReconnectingStatusNotice({
  itemId,
  label,
  detail = "",
  className,
}: {
  readonly itemId?: string;
  readonly label: string;
  readonly detail?: string;
  readonly className?: string;
}) {
  const trimmedDetail = detail.trim();
  if (!trimmedDetail) {
    return (
      <div
        data-role="reconnecting-status"
        data-item-id={itemId || undefined}
        className={cn("reconnecting-status muted is-plain py-1 text-[length:var(--control-font-size-sm,12px)] text-muted select-text", className)}
      >
        {label}
      </div>
    );
  }
  return (
    <details
      data-role="reconnecting-status"
      data-item-id={itemId || undefined}
      className={cn("reconnecting-status muted py-1 text-[length:var(--control-font-size-sm,12px)] text-muted", className)}
    >
      <summary
        data-reconnect-label={label}
        className="elves-focus-ring inline-flex cursor-pointer list-none items-center gap-1 select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden"
      >
        <span>{label}</span>
        <Icon name="chevronDown" size={12} className="reconnecting-chevron shrink-0" />
      </summary>
      <div
        data-reconnect-detail={trimmedDetail}
        className="reconnecting-error mt-1 break-words text-[length:var(--control-font-size-sm,12px)] text-muted select-text"
      >
        <LinkedErrorText text={trimmedDetail} />
      </div>
    </details>
  );
}

/* ---------- 2. 上下文压缩分隔线与压缩状态/手动解锁横幅（对齐 compaction.js） ---------- */

// 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133 / item-presentation.js:70,140-175 & style.css:2024-2029）：
// 压缩事件行去除圆角胶囊、11px 星芒与实色横线，复用 TranscriptEventLine 呈现无外框文字、14px 压缩图标、两侧渐隐横线、“上下文已压缩”默认文案与右侧 ⓘ 详情气泡入口。
export function CompactionDivider({ label = "上下文已压缩", detail }: { readonly label?: string; readonly detail?: string }) {
  return (
    <TranscriptEventLine
      variantClass="context-compaction"
      iconKind="compaction"
      label={label}
      description={detail || COMPACTION_COPY.completed}
      role="note"
      enableTooltip
    />
  );
}

export interface CompactionStatusBannerProps {
  readonly compaction: CompactionStateSnapshot | null | undefined;
  readonly showInProgressBanner?: boolean;
  readonly online?: boolean;
  readonly canReload?: boolean;
  readonly isClaude?: boolean;
  readonly nativeCommands?: readonly CompactionNativeCommandLike[] | null;
  readonly pendingFeedbackReady?: (record: CompactionStateSnapshot) => boolean;
  readonly onCheckReceipt?: () => void;
  readonly onReload?: () => void;
  readonly onManualUnlock?: () => void;
  readonly className?: string;
}

/**
 * 上下文压缩恢复横幅（按 6072e9be6 恢复（LP-0549）：旧位置 assets/harness/features/conversation/compaction.js:180-239）：
 * - 用户要求（2026-12-07）：彻底去除输入区正常压缩及与正文/占位符/按钮提示重复的横幅（不采用屏蔽方式），
 *   主会话与侧边会话统一复用此函数；仅在旧设备授权异常或回执结果未知/待确认需要人工核对解锁时渲染恢复横幅。（LP-0549 按 6072e9be6 恢复）
 * - 用户要求：Claude 已受理、尚未开始不是异常，空闲多久都不提示；真实结果未知或授权异常仍保留恢复入口。（LP-0549 按 6072e9be6 恢复）
 */
export function CompactionStatusBanner({
  compaction,
  showInProgressBanner = false,
  online = true,
  canReload = true,
  isClaude,
  nativeCommands,
  pendingFeedbackReady,
  onCheckReceipt,
  onReload,
  onManualUnlock,
  className,
}: CompactionStatusBannerProps) {
  const model = resolveCompactionBannerState(compaction, {
    showInProgressBanner,
    isClaude,
    nativeCommands,
    pendingFeedbackReady,
  });
  if (!model.visible) return null;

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
          <Button variant="text" size="sm" compact aria-label="只查询压缩请求回执，不会重新提交" disabled={online === false} onClick={onCheckReceipt}>
            查回执
          </Button>
        ) : null}
        {model.showReload && onReload ? (
          <Button
            variant="text"
            size="sm"
            compact
            aria-label="从原生会话重新读取压缩状态"
            disabled={online === false || canReload === false}
            onClick={onReload}
          >
            重新读取
          </Button>
        ) : null}
        {model.showManualUnlock && onManualUnlock ? (
          <Button variant="text" size="sm" compact aria-label="确认在本机核对后解除压缩锁定" onClick={onManualUnlock}>
            已人工确认
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/* ---------- 3. 活动步骤状态图标与折叠箭头 ---------- */

// 用户要求（2026-12-18 15:38，1:1 对齐基线 v0.1.3 items.js:233-236,286-294 & conversation.css:556-563,679）：
// 1. 通用工具（mcpToolCall / dynamicToolCall）失败用 warning 三角（alertTriangle），中断用 stop，其余按 genericToolPresentation 渲染对应语义图标（eye / search / folderClosed / edit / globe / toolModules 等）；
// 2. 命令/文件修改成功态用 terminal / fileChange（14px muted），网页搜索成功态用 toolDone（✓ 14px muted），思考非运行态隐藏图标；
// 3. 非通用工具运行态使用 12px 同源星轨彗星（sessionActive），非运行态终态图标统一 14px。
export function ActivityStepStateGlyph({
  step,
  kind,
  status,
  isGenericTool,
}: {
  readonly step: ActivityStepItem;
  readonly kind: ReturnType<typeof normalizeActivityStepKind>;
  readonly status: ActivityStepStatus;
  readonly isGenericTool: boolean;
}) {
  if (isGenericTool) {
    if (status === "failed") return <Icon name="alertTriangle" size={14} className="shrink-0 text-danger-text" aria-label="失败" />;
    if (status === "interrupted") return <Icon name="stop" size={14} className="shrink-0 text-muted" aria-label="已中断" />;
    const iconName: IconName = TOOL_PRESENTATION_ICON_MAP[genericToolPresentation(step).icon];
    return <Icon name={iconName} size={14} className="shrink-0 text-muted" aria-hidden="true" />;
  }
  if (status === "running" || status === "inProgress") {
    return <Spinner size={12} data-icon="sessionActive" className="tool-state is-active text-session-active" />;
  }
  if (status === "failed") {
    return <Icon name="toolFailed" size={14} className="tool-state is-failed text-danger-text" aria-label="失败" />;
  }
  if (status === "interrupted") {
    return <Icon name="toolInterrupted" size={14} className="tool-state is-interrupted text-muted opacity-[0.78]" aria-label="已中断" />;
  }
  if (status === "unknown") {
    return <Icon name="toolUnknown" size={14} className="tool-state is-unknown text-warning-text" aria-label="状态未知" />;
  }
  if (kind === "command") return <Icon name="terminal" size={14} className="shrink-0 text-muted" aria-hidden="true" />;
  if (kind === "fileChange") return <Icon name="fileChange" size={14} className="shrink-0 text-muted" aria-hidden="true" />;
  if (kind === "reasoning") return null;
  return <Icon name="toolDone" size={14} className="tool-state is-done text-muted" aria-hidden="true" />;
}

// 按 v0.1.3 基线还原（UIP-0150）：活动组三层折叠箭头统一 12px，使用 transform 旋转（0deg <-> -90deg）与 150ms ease 缓动（桌面与手机共用）。
export function ActivityFoldChevron({
  open,
  withOpacity = false,
  className,
}: {
  readonly open: boolean;
  readonly withOpacity?: boolean;
  readonly className?: string;
}) {
  return (
    <Icon
      name="chevronDown"
      size={12}
      className={cn(
        "shrink-0 duration-150 ease-[ease] motion-reduce:transition-none",
        withOpacity ? "transition-[transform,opacity]" : "transition-[transform]",
        open ? "[transform:rotate(0deg)]" : "[transform:rotate(-90deg)]",
        className,
      )}
    />
  );
}
