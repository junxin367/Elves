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
  readonly scheduledCompactionDisabled: boolean;
}

/**
 * 主会话与侧边会话共用的上下文压缩门禁计算（单源真源，对齐 6072e9be6 session-menu-controller.js:798-845 与 UI-016）：
 * - 区分压缩锁定态（compactionLocked: recordState !== "idle"，驱动恢复横幅与禁用重复压缩）与压缩进行态（compacting: 仅认已确认状态，Claude 仅认 running）；
 * - 执行中允许压缩入队：Codex 与 Antigravity 按 threadCaps.compact !== false 放行，Claude 按支持原生排队放行。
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
        deviceId: readNonEmptyString(params.compaction?.deviceId) ?? null,
      }
    : null;
  // 按 v0.1.3 基线还原（UIP-0196 / session-menu-controller.js:773-805）并按 6072e9be6 恢复（LP-0061 C2-0448）：
  // Claude 按当前实例目录经 claudeCompactMenuVisible / claudeCommandSupported 判定 compact 能力，不跨实例借用且旧 print 会话禁用。
  const canCompact =
    params.capabilities.compact !== false &&
    (params.activeBackend === "claude"
      ? Boolean(claudeCompactMenuVisible({ creating: params.creating, instanceId: params.instanceId, thread: params.thread }))
      : params.creating || threadCaps?.compact !== false);
  // 用户要求（UI-016 / OPT-003）：Codex 会话执行中允许点击手动压缩进入排队（按 threadCaps?.compact !== false 放行），无需先停止当前轮次。
  const runningCompactAllowed =
    params.activeBackend === "claude"
      ? threadCaps?.remoteQueue === true || threadCaps?.nativeQueue === true
      : params.activeBackend === "antigravity" || params.activeBackend === "codex"
        ? threadCaps?.compact !== false
        : false;
  const baseDisabled =
    params.creating ||
    !params.selectedThreadId ||
    params.thread?.id !== params.selectedThreadId ||
    params.readOnly ||
    !params.activeConnected ||
    params.sendingOrBusy ||
    params.hasPendingReceipts ||
    params.editingMessage ||
    params.editingQueued ||
    (params.activeBackend === "antigravity" && threadCaps?.compact === false);
  const compactionDisabled = baseDisabled || (params.isRunning && !runningCompactAllowed) || compactionLocked;
  // 用户要求已选定时发送时允许结合压缩（在编辑区渲染压缩标签、到期进入定时逻辑触发），
  // 当前正在执行或正在压缩时不阻断设置未来的定时压缩，但旧服务端显式不支持 scheduledCompaction 或当前会话不支持压缩时禁用。
  const scheduledCompactionDisabled = baseDisabled || !canCompact || params.capabilities.scheduledCompaction === false;
  return { compacting, compactionLocked, compactionState, canCompact, compactionDisabled, scheduledCompactionDisabled };
}
