import { cn } from "@elves/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { MarkdownView } from "../../engines/markdown";
import { captureTrackedToolScrollers, readActivityGroupUiCache, restoreTrackedToolScrollers } from "../workspaceViewProjectors";
import { resolveActivityStepDisplayMeta } from "./activityStepDisplayMeta";
import { type ActivityStepItem, formatBackgroundCommandLabel } from "./conversationModel";
import type { ActivityGroupProps } from "./conversationPaneTypes";
import { ActivityFoldChevron, ActivityStepStateGlyph } from "./MessageItemViews";
import { CommandShellBlock, GenericToolOutputBody, PaginatedMarkdownOutputBody, ReasoningOutputBody } from "./ToolOutputViews";
import { resolveBackendTruncatedNote, TOOL_OUTPUT_PAGE_CHARS } from "./toolPresentationModel";

export type ActivityStepHandlers = Pick<
  ActivityGroupProps,
  "onOpenFileLink" | "onCopyCode" | "onHydrateToolOutput" | "onOpenMediaImage" | "paneActive" | "wrapScopePrefix"
> & {
  readonly onToggleStep?: (open: boolean) => void;
};

/** 第 3 层单步工具/思考折叠项（<details class="tool-item" data-command-group-item>，对齐基线 v0.1.3 items.js & tool-output.js）。 */
export function ActivityStepItemDetails({
  groupId,
  step,
  handlers,
}: {
  readonly groupId: string;
  readonly step: ActivityStepItem;
  readonly handlers: ActivityStepHandlers;
}) {
  const [open, setOpen] = useState(() => readActivityGroupUiCache(groupId)?.openSteps.has(step.id) === true);
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const prevOpenRef = useRef(open);
  useLayoutEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    // 按 6072e9be6 恢复（LP-0617）：第 3 层命令/工具明细重新展开时同步恢复内部 .tool-output 滚动位。
    if (open && !wasOpen) {
      restoreTrackedToolScrollers(detailsRef.current, groupId);
    }
  }, [groupId, open]);
  const meta = useMemo(() => resolveActivityStepDisplayMeta(step, formatBackgroundCommandLabel(step.backgroundStatus)), [step]);
  const stepWrapScope = handlers.wrapScopePrefix ? `${handlers.wrapScopePrefix}::step:${groupId}::${step.id}` : undefined;

  return (
    <details
      ref={detailsRef}
      open={open}
      data-command-group-item={step.id}
      data-item-id={step.id}
      data-step-id={step.id}
      data-step-kind={meta.kind}
      data-running={meta.isRunning ? "true" : "false"}
      aria-busy={meta.isGenericTool ? meta.isRunning : undefined}
      className={cn(
        // 对齐 6072e9be6 conversation.css:15,671,791：保留 1px 透明边框以与基线行高逐像素一致（含 2px 上下边框盒高）。
        "tool-item min-w-0 rounded-[4px] border border-transparent text-muted",
        meta.isGenericTool && "generic-tool-item",
        meta.kind === "command" && "command-item",
        meta.kind === "reasoning" && "reasoning-item",
        meta.isRunning && "running",
        meta.isFailed && "failed is-failed text-danger-text",
        meta.isInterrupted && "interrupted opacity-[0.72]",
      )}
    >
      {/* 用户要求减少会话正文非必要默认 hover，工具/思考/命令折叠行不再设置原生 title，仅保留 aria-label。（LP-0620 按 6072e9be6 恢复） */}
      <summary
        aria-label={meta.summaryAriaLabel}
        onClick={event => {
          event.preventDefault();
          const next = !open;
          if (!next) {
            // 按 6072e9be6 恢复（LP-0617）：第 3 层明细收起卸载前立即采集当前 .tool-output 滚动位。
            captureTrackedToolScrollers(detailsRef.current, groupId, true);
          }
          const cache = readActivityGroupUiCache(groupId, true)!;
          if (next) cache.openSteps.add(step.id);
          else cache.openSteps.delete(step.id);
          setOpen(next);
          handlers.onToggleStep?.(next);
        }}
        className={cn(
          "flex cursor-pointer list-none items-center gap-[6px] min-h-[28px] py-[3px] px-0 text-[1rem] leading-[1.45] text-inherit select-none [-webkit-user-select:none] [&::-webkit-details-marker]:hidden",
          meta.isCompactSummary ? "w-fit max-w-full" : "w-full min-w-0",
        )}
      >
        {!meta.hideReasoningGlyph ? (
          <span className="inline-flex h-[14px] w-[14px] shrink-0 items-center justify-center">
            <ActivityStepStateGlyph step={step} kind={meta.kind} status={step.status} isGenericTool={meta.isGenericTool} />
          </span>
        ) : null}

        {meta.isGenericTool ? (
          <>
            <span className={cn("tool-description min-w-0 truncate text-[1rem]", meta.isRunning && "working-label")}>{meta.genericToolTitle}</span>
            {meta.statusTag ? <small className="tool-status-label shrink-0 text-[0.78571rem] text-muted">{meta.statusTag}</small> : null}
          </>
        ) : (
          <>
            <strong className="shrink-0 font-normal text-inherit">{meta.summaryPrefix}</strong>
            {meta.summaryMeta ? (
              // 6072e9be6 items.js:252 & conversation.css:677-678：命令参数用 0.92857rem 等宽字体，运行中工具描述带 working-label 流光。
              <span
                className={cn(
                  "tool-description min-w-0 truncate text-inherit",
                  !meta.isCompactSummary && "flex-1",
                  meta.kind === "command" && "font-mono text-[0.92857rem]",
                  meta.isRunning && "working-label",
                )}
              >
                {meta.summaryMeta}
              </span>
            ) : !meta.isCompactSummary ? (
              <span className="min-w-0 flex-1" />
            ) : null}
            {meta.statusTag ? <small className="tool-status-label shrink-0 text-[0.78571rem] text-muted">{meta.statusTag}</small> : null}
          </>
        )}

        {meta.showChevron ? (
          <ActivityFoldChevron open={open} className={cn(meta.kind === "command" ? "command-chevron" : "tool-chevron", "opacity-70")} />
        ) : null}
      </summary>

      {open ? (
        meta.kind === "command" ? (
          <CommandShellBlock
            commandText={(step.command || step.title || "").trim()}
            outputText={step.output || step.detail || ""}
            outputPreview={step.outputPreview}
            outputDeferred={step.outputDeferred}
            outputTruncated={Boolean(step.backgroundOutputTruncated || step.backendTruncated)}
            outputSummary={step.outputSummary}
            streaming={meta.isRunning}
            resetKey={step.id}
            backgroundSummary={step.backgroundSummary}
            onHydrate={handlers.onHydrateToolOutput ? () => handlers.onHydrateToolOutput!(step.id) : undefined}
            className="tool-body mt-1.5"
          />
        ) : meta.kind === "reasoning" ? (
          <ReasoningOutputBody
            text={meta.reasoningBody}
            streaming={meta.isRunning}
            resetKey={step.id}
            pacerKey={`reasoning:${groupId}:${step.id}`}
            wrapScopeKey={stepWrapScope}
            paneActive={handlers.paneActive}
            onOpenFileLink={handlers.onOpenFileLink}
            onCopyCode={handlers.onCopyCode}
            onMermaidModeToggle={handlers.onToggleStep ? () => handlers.onToggleStep!(true) : undefined}
          />
        ) : meta.kind === "fileChange" && !(step.outputDeferred && !step.detail) ? (
          // 用户明确要求（2026-12-18 15:38）：fileChange diff 保留新版效果（带 diff 顶栏、复制按钮与语法高亮的 MarkdownView 代码块）；
          // 同时按 6072e9be6 恢复（LP-0637 / LP-0410）超 20,000 字分页、后端截断提示与延迟输出存根补水。
          step.detail && step.detail.length > TOOL_OUTPUT_PAGE_CHARS ? (
            <PaginatedMarkdownOutputBody
              text={step.detail}
              streaming={meta.isRunning}
              resetKey={step.id}
              wrapScopeKey={stepWrapScope}
              backendTruncated={step.backendTruncated}
              outputSummary={step.outputSummary}
              onOpenFileLink={handlers.onOpenFileLink}
              onCopyCode={handlers.onCopyCode}
              onMermaidModeToggle={handlers.onToggleStep ? () => handlers.onToggleStep!(true) : undefined}
            />
          ) : (
            <div
              data-output-mode={step.backendTruncated ? "truncated" : undefined}
              className="tool-body generic-tool-body mt-1.5 flex flex-col gap-1.5 text-fg-secondary select-text [&_.code-block]:my-0"
            >
              {step.detail ? (
                <MarkdownView
                  text={step.detail}
                  streaming={meta.isRunning}
                  onOpenFileLink={handlers.onOpenFileLink}
                  onCopyCode={handlers.onCopyCode}
                  onMermaidModeToggle={handlers.onToggleStep ? () => handlers.onToggleStep!(true) : undefined}
                  wrapScopeKey={stepWrapScope}
                />
              ) : (
                <p className="m-0 text-muted">{meta.isRunning ? "执行中…" : "无额外输出内容。"}</p>
              )}
              {step.backendTruncated ? (
                <p className="tool-result-empty muted m-0 text-[0.85714rem] text-muted">
                  {resolveBackendTruncatedNote(step.backendTruncated, step.outputSummary)}
                </p>
              ) : null}
            </div>
          )
        ) : (
          // 用户要求（2026-12-18 15:38）：通用工具与 Claude/Antigravity 网页搜索展开态 1:1 对回基线 tool-output.js，
          // 不再渲染入参 JSON，统一左侧零缩进以「纯文本」结果卡片与图片结果呈现。
          <GenericToolOutputBody
            parts={step.resultParts}
            output={meta.isGenericTool || meta.isRichWebSearch ? step.output : step.output || step.detail}
            error={step.error}
            running={meta.isRunning}
            outputDeferred={step.outputDeferred}
            outputPreview={step.outputPreview}
            outputSummary={step.outputSummary}
            backendTruncated={step.backendTruncated}
            resetKey={step.id}
            onHydrate={handlers.onHydrateToolOutput ? () => handlers.onHydrateToolOutput!(step.id) : undefined}
            onOpenMediaImage={handlers.onOpenMediaImage}
          />
        )
      ) : null}
    </details>
  );
}
