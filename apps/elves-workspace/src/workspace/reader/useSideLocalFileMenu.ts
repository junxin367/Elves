import { useMemo } from "react";
import type { ActiveGoalSnapshot } from "../conversation/index";
import { useLocalFileContextMenu } from "../localFileMenuController";
import type { SideSessionViewProps } from "./SideSessionViewParts";

/** 按 6072e9be6 恢复（LP-0122 / LP-0605）：解析侧边会话目标快照供顶部紧凑目标条展示。 */
export function resolveSideActiveGoalSnapshot(rawGoal: unknown): ActiveGoalSnapshot | null {
  if (!rawGoal || typeof rawGoal !== "object" || Array.isArray(rawGoal)) return null;
  const rec = rawGoal as Record<string, unknown>;
  const objective = typeof rec.objective === "string" ? rec.objective.trim() : "";
  const rawStatus = typeof rec.status === "string" ? rec.status.trim() : "";
  if (!objective || !rawStatus || rawStatus === "complete" || rawStatus === "completed") return null;
  const mappedStatus = (rawStatus === "active" ? "running" : rawStatus) as ActiveGoalSnapshot["status"];
  return { ...(rec as unknown as ActiveGoalSnapshot), prompt: objective, status: mappedStatus };
}

/**
 * 按 6072e9be6 恢复（LP-0135）：侧边会话正文文件链接右键菜单复用 useLocalFileContextMenu，
 * 能力探测与浏览器打开统一绑定原父会话身份（parentThreadId），避免漏探或切回父会话后串用。
 */
export function useSideLocalFileMenu(params: {
  readonly props: SideSessionViewProps;
  readonly threadId: string;
  readonly rawThread: Readonly<Record<string, unknown>> | undefined;
  readonly isReadOnly: boolean;
  readonly onOpenFile?: (path: string, line?: number | null) => void;
}) {
  const { props, threadId, rawThread, isReadOnly, onOpenFile } = params;
  const parentFromScope = props.context.scopeKey.startsWith("thread:") ? props.context.scopeKey.slice(7) : null;
  const effectiveParentId = parentFromScope || props.parentThreadId || null;
  const sideCwd = (typeof rawThread?.cwd === "string" && rawThread.cwd.trim()) || props.workspaceCwd || "";
  const sideLinuxCwd = typeof rawThread?.linuxCwd === "string" ? rawThread.linuxCwd : null;
  const sideWslDistro = typeof rawThread?.wslDistribution === "string" ? rawThread.wslDistribution : null;
  const readerIdentity = useMemo(
    () => ({ scopeKey: props.context.scopeKey, threadId: effectiveParentId || threadId }),
    [effectiveParentId, props.context.scopeKey, threadId],
  );
  const noopReader = useMemo(
    () =>
      ({
        loadOpenInTargets: async () => ({ targets: [], root: "" }),
        openInApplication: async () => {},
      }) as unknown as NonNullable<SideSessionViewProps["reader"]>,
    [],
  );
  return useLocalFileContextMenu({
    scopeKey: props.context.scopeKey,
    authEpoch: props.authEpoch ?? 0,
    readerIdentity,
    workspaceCwd: sideCwd,
    workspaceLinuxCwd: sideLinuxCwd,
    wslDistribution: sideWslDistro,
    isDesktopClient: props.isDesktopClient === true,
    isAndroidContainer: props.isAndroidContainer === true,
    workspaceOpenIn: props.workspaceOpenInSupported === true,
    workspaceFileCapabilities: props.workspaceFileCapabilities !== false,
    explorerIconFallback: props.explorerIconFallback ?? null,
    readOnly: isReadOnly,
    creating: false,
    selectedThreadId: threadId,
    selectedProjectId: null,
    parentThreadId: effectiveParentId,
    viewKind: "side",
    skipGlobalOpenListener: true,
    transport: props.transport,
    reader: props.reader ?? noopReader,
    onOpenFile: (path, line) => onOpenFile?.(path, line ?? null),
    onQuoteFileMention: () => {},
    onCopyText: text => props.onCopyText?.(text),
    onShowNotice: (msg, isError) => props.onNotice?.(msg, isError),
  });
}
