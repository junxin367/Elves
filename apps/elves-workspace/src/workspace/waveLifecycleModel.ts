// 轮内响应波次单向生命周期状态机（Single Source of Truth，零 React / 零 DOM 依赖）：
// 1. 将 ActivityGroup 的 disclosure（展开/收起）与 running（实时跳秒「已处理」vs 静止「用时」）彻底解耦；
// 2. 以权威完成水位（turn 终态 / _nativeDone / turnCompletedAtMs / 后端 waveCompleted / 已落定 final_answer）驱动波次单向吸收（Absorbing Final State）；
// 3. 一旦波次越过权威水位进入 settled，永久锁存其封口边界与耗时（G(settled -> G settled)），迟到旧快照或瞬态抖动不得将其回退为 live 或重新弹开；
// 4. 封口边界之后若同轮确有后续工作（turn/steer 追问、Stop Hook、AGY 被动唤醒或同轮续跑新工具），一律在封口边界之后开启新波次并独立实时计时（保留 UI-020）。

import type { ThreadTurnItem, ThreadTurnRecord } from "../stores";

export interface SealedWaveBoundary {
  readonly boundaryItemId: string;
  readonly isReplyBoundary: boolean;
  /** 回复条目自身是否已到达完成态（流式打字期 phase=final_answer 仅封口前序活动组，不提前将 inProgress 回复改写为 completed） */
  readonly replyCompleted: boolean;
  readonly collapsible: boolean;
  readonly durationMs: number | null;
  /** durationMs 是否来自非运行权威终态（流式首字暂存值允许被后续权威完成/中断耗时升级，已落定权威值不再被滞后运行态覆盖） */
  readonly durationAuthoritative?: boolean;
}

interface TurnWaveWatermarkEntry {
  /** 按封口先后排列的边界条目 ID -> 封口快照（单调只增，仅在消息编辑回退、会话重置/删除或鉴权切换时清除） */
  readonly boundariesByItemId: Map<string, SealedWaveBoundary>;
  /** 按波次序号隔离的最近一次活跃态起始毫秒时间戳，防止未决瞬态快照丢失起点且杜绝次波串回首波起点 */
  readonly startedAtByWaveIndex: Map<number, number>;
}

const MAX_TRACKED_TURN_WATERMARKS = 512;
const turnWaveWatermarks = new Map<string, TurnWaveWatermarkEntry>();
const turnResetEpochs = new Map<string, number>();
const purgeListeners = new Set<(threadId: string | null, turnIds?: readonly string[]) => void>();

function bumpBoundedCounter(map: Map<string, number>, key: string): void {
  const next = (map.get(key) ?? 0) + 1;
  map.delete(key);
  if (map.size >= MAX_TRACKED_TURN_WATERMARKS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, next);
}

/** 读取轮次重置代数：用于原地编辑复用同 turnId 时让活动组 groupId 递增变更，防止组件层折叠态死锁。 */
export function readTurnWaveResetEpoch(threadId: string | null | undefined, turnId: string | null | undefined): number {
  const key = buildTurnWatermarkKey(threadId, turnId);
  return key ? (turnResetEpochs.get(key) ?? 0) : 0;
}

export function registerWaveWatermarkPurgeListener(listener: (threadId: string | null, turnIds?: readonly string[]) => void): () => void {
  purgeListeners.add(listener);
  return () => {
    purgeListeners.delete(listener);
  };
}

const AUTHORITATIVE_TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled", "canceled"]);

function buildTurnWatermarkKey(threadId: string | null | undefined, turnId: string | null | undefined): string {
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  const uid = typeof turnId === "string" ? turnId.trim() : "";
  // 阶段 3.1 返工（R4）：threadId 为空时禁止读写全局跨调用持久化水位，杜绝多实例/子智能体匿名串扰。
  if (!tid || !uid) return "";
  return `${tid}::${uid}`;
}

function getOrCreateTurnWatermarkEntry(key: string): TurnWaveWatermarkEntry | null {
  if (!key) return null;
  let entry = turnWaveWatermarks.get(key);
  if (entry) {
    turnWaveWatermarks.delete(key);
    turnWaveWatermarks.set(key, entry);
    return entry;
  }
  entry = {
    boundariesByItemId: new Map(),
    startedAtByWaveIndex: new Map(),
  };
  if (turnWaveWatermarks.size >= MAX_TRACKED_TURN_WATERMARKS) {
    const oldest = turnWaveWatermarks.keys().next().value;
    if (oldest !== undefined) turnWaveWatermarks.delete(oldest);
  }
  turnWaveWatermarks.set(key, entry);
  return entry;
}

export function readTurnWaveWatermarks(threadId: string | null | undefined, turnId: string | null | undefined): ReadonlyMap<string, SealedWaveBoundary> | null {
  const key = buildTurnWatermarkKey(threadId, turnId);
  if (!key) return null;
  return turnWaveWatermarks.get(key)?.boundariesByItemId ?? null;
}

export function rememberWaveStartedAtWatermark(
  threadId: string | null | undefined,
  turnId: string | null | undefined,
  waveIndex: number,
  startedAtMs: number | null,
): number | null {
  const key = buildTurnWatermarkKey(threadId, turnId);
  if (!key) return startedAtMs;
  if (typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0) {
    const entry = getOrCreateTurnWatermarkEntry(key);
    if (entry && !entry.startedAtByWaveIndex.has(waveIndex)) {
      entry.startedAtByWaveIndex.set(waveIndex, startedAtMs);
    }
    return startedAtMs;
  }
  return turnWaveWatermarks.get(key)?.startedAtByWaveIndex.get(waveIndex) ?? null;
}

export function sealWaveBoundaryWatermark(
  threadId: string | null | undefined,
  turnId: string | null | undefined,
  boundary: SealedWaveBoundary,
): SealedWaveBoundary {
  const key = buildTurnWatermarkKey(threadId, turnId);
  if (!key || !boundary.boundaryItemId) return boundary;
  const entry = getOrCreateTurnWatermarkEntry(key);
  if (!entry) return boundary;
  const existing = entry.boundariesByItemId.get(boundary.boundaryItemId);
  if (existing) {
    // 单向吸收：已锁存的 collapsible 与 replyCompleted 只升不降；
    // 耗时仅允许从流式暂存升级为权威终态或以最新权威终态修正（确保实时终态与冷重载一致），迟到非权威/空快照绝不覆写或抹回 null。
    const nextAuthoritative = boundary.durationAuthoritative === true;
    const prevAuthoritative = existing.durationAuthoritative === true;
    const mergedDurationMs =
      nextAuthoritative && boundary.durationMs != null
        ? boundary.durationMs
        : !prevAuthoritative && boundary.durationMs != null
          ? boundary.durationMs
          : (existing.durationMs ?? boundary.durationMs);
    const merged: SealedWaveBoundary = {
      boundaryItemId: existing.boundaryItemId,
      isReplyBoundary: existing.isReplyBoundary || boundary.isReplyBoundary,
      replyCompleted: existing.replyCompleted || boundary.replyCompleted,
      collapsible: existing.collapsible || boundary.collapsible,
      durationMs: mergedDurationMs,
      durationAuthoritative: prevAuthoritative || (nextAuthoritative && boundary.durationMs != null),
    };
    entry.boundariesByItemId.set(boundary.boundaryItemId, merged);
    return merged;
  }
  entry.boundariesByItemId.set(boundary.boundaryItemId, boundary);
  return boundary;
}

/** 会话删除、重置或历史消息编辑裁剪旧分支时清理对应水位记录（同步通知观察者清理关联 live 轮次标记）。 */
export function clearWaveWatermarksForThread(threadId: string | null | undefined, turnIds?: Iterable<string>): void {
  const tid = typeof threadId === "string" ? threadId.trim() : "";
  if (!tid) return;
  let normalizedIds: string[] | undefined;
  if (turnIds) {
    normalizedIds = [];
    for (const uid of turnIds) {
      const trimmed = typeof uid === "string" ? uid.trim() : "";
      if (!trimmed) continue;
      normalizedIds.push(trimmed);
      const key = buildTurnWatermarkKey(tid, trimmed);
      if (key) {
        turnWaveWatermarks.delete(key);
        bumpBoundedCounter(turnResetEpochs, key);
      }
    }
  } else {
    const prefix = `${tid}::`;
    // 整会话清理（如页内重载/resync/删除/重置视图）仅清除内存水位，不递增 turnResetEpochs，
    // 确保重读同一批轮次时 groupId 与冷重载完全一致（仅显式传 turnIds 的原地编辑裁剪递增 @r<epoch>）。
    for (const key of [...turnWaveWatermarks.keys()]) {
      if (key.startsWith(prefix)) {
        turnWaveWatermarks.delete(key);
      }
    }
  }
  for (const listener of purgeListeners) {
    listener(tid, normalizedIds);
  }
}

export function clearAllWaveWatermarks(): void {
  turnWaveWatermarks.clear();
  for (const listener of purgeListeners) {
    listener(null);
  }
}

export function clearAllWaveWatermarksForTest(): void {
  turnWaveWatermarks.clear();
  turnResetEpochs.clear();
  for (const listener of purgeListeners) {
    listener(null);
  }
}

function hasPositiveFiniteNumber(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * 判定当前轮次是否已具备权威完成证据（区分真实完成/中断/报错 vs Claude 双通道运行期 `tempo=idle, turn.status=unknown` 瞬态空窗）。
 */
export function hasAuthoritativeTurnEndEvidence(turn: ThreadTurnRecord, turnStatus: string, finalItem: ThreadTurnItem | null): boolean {
  if (AUTHORITATIVE_TERMINAL_TURN_STATUSES.has(turnStatus)) return true;
  const rec = turn as Record<string, unknown>;
  if (rec._nativeDone === true || rec._nativeEndedWithoutReply === true) return true;
  if (hasPositiveFiniteNumber(turn.turnCompletedAtMs) || hasPositiveFiniteNumber(rec.completedAt) || hasPositiveFiniteNumber(rec.durationMs)) {
    return true;
  }
  if (finalItem) {
    const fRec = finalItem as Record<string, unknown>;
    const phase = typeof fRec.phase === "string" ? fRec.phase : "";
    const itemSettled = finalItem.status !== "inProgress" && finalItem.status !== "unknown";
    if (phase !== "commentary" && fRec.delivery !== "async") {
      if (fRec.waveCompleted === true || finalItem.status === "completed" || (phase === "final_answer" && itemSettled)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 对已登记进权威封口水位的助手回复恢复锁存的 `phase: "final_answer"` 与 `waveCompleted: true`，
 * 防止滞后快照或无字段增量合并抹掉封口标记引发 finalMessageIndex 回退。
 */
export function restoreSealedReplyMetadata(raw: ThreadTurnItem, sealedBoundaries: ReadonlyMap<string, SealedWaveBoundary> | null): ThreadTurnItem {
  if (!sealedBoundaries || !raw?.id) return raw;
  if (raw.type !== "agentMessage" && raw.type !== "assistantMessage") return raw;
  const sealed = sealedBoundaries.get(raw.id);
  if (!sealed || !sealed.isReplyBoundary) return raw;
  const rec = raw as Record<string, unknown>;
  if (rec.phase === "commentary" || raw.agyTaskProgress === true) return raw;
  if (!sealed.replyCompleted) {
    // 流式输出中的 final_answer：仅保护 phase 不被无字段增量抹掉，绝不提前把 status="inProgress" 篡改为 "completed"（避免打断 StreamPacer 流式出字节奏）
    if (rec.phase === "final_answer") return raw;
    return {
      ...raw,
      phase: "final_answer",
    } as ThreadTurnItem;
  }
  if (rec.phase === "final_answer" && rec.waveCompleted === true && raw.status === "completed") {
    return raw;
  }
  return {
    ...raw,
    status: raw.status === "inProgress" || raw.status === "unknown" || !raw.status ? "completed" : raw.status,
    phase: "final_answer",
    waveCompleted: true,
    ...(sealed.durationMs != null && rec.waveDurationMs == null ? { waveDurationMs: sealed.durationMs } : {}),
  } as ThreadTurnItem;
}

export interface WaveDisclosureAndTimingDecision {
  readonly running: boolean;
  readonly collapsible: boolean;
  readonly autoCollapsed: boolean;
  readonly sealedBoundary: SealedWaveBoundary | null;
}

/**
 * 计算单个波次的解耦状态（running 计时态 vs collapsible/autoCollapsed 折叠态），并在命中权威水位时原子锁存吸收终态。
 */
export function resolveWaveLifecycleDecision(input: {
  readonly threadId: string | null | undefined;
  readonly turn: ThreadTurnRecord;
  readonly turnStatus: string;
  readonly wasTurnObservedLive: boolean;
  readonly isLastWave: boolean;
  readonly waveRunning: boolean;
  readonly waveStatus: string;
  readonly waveEntriesRaw: readonly ThreadTurnItem[];
  readonly finalItem: ThreadTurnItem | null;
  readonly finalPhase: string | undefined;
  readonly candidateDurationMs: number | null;
}): WaveDisclosureAndTimingDecision {
  const { threadId, turn, turnStatus, wasTurnObservedLive, isLastWave, waveRunning, waveStatus, waveEntriesRaw, finalItem, finalPhase, candidateDurationMs } =
    input;

  const lastEntry = waveEntriesRaw.at(-1);
  // AGY 等待进度（agyTaskProgress: true）属于运行中过程汇报，不得充当或命中波次封口水位边界。
  const lastEntryId = lastEntry && lastEntry.agyTaskProgress !== true ? (lastEntry.id ?? "") : "";
  const boundaryCandidateId = finalItem?.id || lastEntryId;
  const existingMap = readTurnWaveWatermarks(threadId, turn.id);
  const existingSealed = (finalItem?.id ? existingMap?.get(finalItem.id) : undefined) ?? (lastEntryId ? existingMap?.get(lastEntryId) : undefined) ?? null;

  const authoritativeEnd = hasAuthoritativeTurnEndEvidence(turn, turnStatus, finalItem);
  const finalRec = finalItem as Record<string, unknown> | null;
  const finalStatus = finalItem?.status;
  const finalReplyCompleted =
    Boolean(finalItem) &&
    (finalStatus === "completed" || finalRec?.waveCompleted === true || finalRec?.remoteItemCompleted === true || (!waveRunning && authoritativeEnd));
  const durationAuthoritative = !isLastWave || finalReplyCompleted || (!waveRunning && authoritativeEnd);

  if (existingSealed) {
    const updated = sealWaveBoundaryWatermark(threadId, turn.id, {
      ...existingSealed,
      replyCompleted: existingSealed.replyCompleted || finalReplyCompleted || !isLastWave,
      durationMs: durationAuthoritative ? (candidateDurationMs ?? existingSealed.durationMs) : (existingSealed.durationMs ?? candidateDurationMs),
      durationAuthoritative,
    });
    return {
      running: false,
      collapsible: updated.collapsible,
      autoCollapsed: updated.collapsible,
      sealedBoundary: updated,
    };
  }

  const hasValidFinalReply = finalItem !== null && waveStatus !== "interrupted" && finalPhase !== "commentary" && finalStatus !== "unknown";

  // 非末波次一定已被后续波次切开封口
  if (!isLastWave) {
    const collapsible = hasValidFinalReply;
    const sealed = boundaryCandidateId
      ? sealWaveBoundaryWatermark(threadId, turn.id, {
          boundaryItemId: boundaryCandidateId,
          isReplyBoundary: Boolean(finalItem),
          replyCompleted: Boolean(finalItem),
          collapsible,
          durationMs: candidateDurationMs,
          durationAuthoritative: true,
        })
      : null;
    return {
      running: false,
      collapsible,
      autoCollapsed: collapsible,
      sealedBoundary: sealed,
    };
  }

  // 末波次仍在运行中：仅当已进入明确 final_answer（如 Codex 流式回答阶段）或后端已标 waveCompleted 时，单向封口前序过程组
  const explicitFinalSealWhileRunning = hasValidFinalReply && (finalPhase === "final_answer" || finalRec?.waveCompleted === true);
  if (waveRunning) {
    if (explicitFinalSealWhileRunning && finalItem?.id) {
      const sealed = sealWaveBoundaryWatermark(threadId, turn.id, {
        boundaryItemId: finalItem.id,
        isReplyBoundary: true,
        replyCompleted: finalReplyCompleted,
        collapsible: true,
        durationMs: candidateDurationMs,
        durationAuthoritative: finalReplyCompleted,
      });
      return {
        running: false,
        collapsible: true,
        autoCollapsed: true,
        sealedBoundary: sealed,
      };
    }
    return {
      running: true,
      collapsible: false,
      autoCollapsed: false,
      sealedBoundary: null,
    };
  }

  // waveRunning === false：区分权威终态 vs Claude 活跃会话运行期双通道未决瞬态（tempo=idle, turn.status=unknown, 尚无完成证据）
  if (!authoritativeEnd && wasTurnObservedLive && turnStatus === "unknown") {
    return {
      running: true,
      collapsible: false,
      autoCollapsed: false,
      sealedBoundary: null,
    };
  }

  const collapsible = hasValidFinalReply;
  const sealed =
    authoritativeEnd && boundaryCandidateId
      ? sealWaveBoundaryWatermark(threadId, turn.id, {
          boundaryItemId: boundaryCandidateId,
          isReplyBoundary: Boolean(finalItem && hasValidFinalReply),
          replyCompleted: Boolean(finalItem && hasValidFinalReply),
          collapsible,
          durationMs: candidateDurationMs,
          durationAuthoritative: true,
        })
      : null;
  return {
    running: false,
    collapsible,
    autoCollapsed: collapsible,
    sealedBoundary: sealed,
  };
}
