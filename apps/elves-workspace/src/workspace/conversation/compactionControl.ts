import { compactionInProgress as isProtocolCompactionInProgress } from "../../protocol/conversation/compaction";
import { claudeCompactMenuVisible } from "../../protocol/session/action-capabilities";
import { readNonEmptyString } from "../workspaceViewProjectors";
import type { ConversationBackend } from "./conversationCoreModel";
import type { CompactionStateSnapshot } from "./transcriptFeaturesModel";

export interface ThreadCompactionControlParams {
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly thread: Readonly<Record<string, unknown>> | null | undefined;
  readonly compaction: Readonly<Record<string, unknown>> | null | undefined;
  readonly activeBackend: ConversationBackend;
  readonly instanceId?: string;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly readOnly: boolean;
  readonly activeConnected: boolean;
  readonly isRunning: boolean;
  readonly sendingOrBusy: boolean;
  readonly hasPendingReceipts: boolean;
  readonly editingMessage: boolean;
  readonly editingQueued: boolean;
}

export interface ThreadCompactionControlState {
  readonly compacting: boolean;
  readonly compactionLocked: boolean;
  readonly compactionState: CompactionStateSnapshot | null;
  readonly canCompact: boolean;
  readonly compactionDisabled: boolean;
}

/**
 * 主会话与侧边会话共用的上下文压缩门禁计算（单源真源，对齐 6072e9be6 session-menu-controller.js:798-845）：
 * - 区分压缩锁定态（compactionLocked: recordState !== "idle"，驱动恢复横幅与禁用重复压缩）与压缩进行态（compacting: 仅认已确认状态，Claude 仅认 running）；
 * - 执行中允许压缩的后端规则与基线一致：Antigravity（threadCaps.compact !== false）与支持原生排队的 Claude 允许执行中压缩，Codex 执行中禁用。
 */
export function resolveThreadCompactionControlState(params: ThreadCompactionControlParams): ThreadCompactionControlState {
  const rawCaps = params.thread?.capabilities;
  const threadCaps = rawCaps && typeof rawCaps === "object" && !Array.isArray(rawCaps) ? (rawCaps as Record<string, unknown>) : null;
  const rawState = params.compaction?.state;
  const recordState: CompactionStateSnapshot["state"] =
    rawState === "pending" || rawState === "running" || rawState === "unknown" ? rawState : params.compaction?.active === true ? "running" : "idle";
  // 按 6072e9be6 恢复（LP-0061 C2-0448）：旧位置 scripts/harness-ui-state/04-permissions-composer-theme.case.mjs:7068-7140 & features/conversation/compaction.js:58-67；
  // unknown 绝不误判为压缩中或强制排队普通消息。
  const compactionLocked = recordState !== "idle";
  const acknowledged = params.compaction?.acknowledged === true;
  const nativeConfirmed = Boolean(params.compaction?.turnId || params.compaction?.itemId);
  const compacting =
    params.activeBackend === "claude"
      ? recordState === "running"
      : Boolean(
          isProtocolCompactionInProgress({ state: recordState, acknowledged, nativeConfirmed, threadId: params.selectedThreadId }, params.selectedThreadId),
        );
  const compactionState: CompactionStateSnapshot | null = compactionLocked
    ? {
        state: recordState,
        receiptId: readNonEmptyString(params.compaction?.receiptId) ?? null,
        acknowledged,
        nativeConfirmed,
      }
    : null;
  // 按 v0.1.3 基线还原（UIP-0196 / session-menu-controller.js:773-805）并按 6072e9be6 恢复（LP-0061 C2-0448）：
  // Claude 按当前实例目录经 claudeCompactMenuVisible / claudeCommandSupported 判定 compact 能力，不跨实例借用且旧 print 会话禁用。
  const canCompact =
    params.capabilities.compact !== false &&
    (params.activeBackend === "claude"
      ? Boolean(claudeCompactMenuVisible({ creating: params.creating, instanceId: params.instanceId, thread: params.thread }))
      : params.creating || threadCaps?.compact !== false);
  const runningCompactAllowed =
    params.activeBackend === "claude"
      ? threadCaps?.remoteQueue === true || threadCaps?.nativeQueue === true
      : params.activeBackend === "antigravity"
        ? threadCaps?.compact !== false
        : false;
  const compactionDisabled =
    params.creating ||
    !params.selectedThreadId ||
    params.thread?.id !== params.selectedThreadId ||
    params.readOnly ||
    !params.activeConnected ||
    params.sendingOrBusy ||
    params.hasPendingReceipts ||
    (params.isRunning && !runningCompactAllowed) ||
    params.editingMessage ||
    params.editingQueued ||
    compactionLocked ||
    (params.activeBackend === "antigravity" && threadCaps?.compact === false);
  return { compacting, compactionLocked, compactionState, canCompact, compactionDisabled };
}
