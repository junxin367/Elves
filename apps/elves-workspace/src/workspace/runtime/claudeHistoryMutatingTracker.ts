const MAX_CLAUDE_BASELINE_OWNERS = 32;
const MUTATING_ITEMS = new Set(["fileChange", "commandExecution", "mcpToolCall", "dynamicToolCall", "toolCall", "collabAgentToolCall"]);

interface ClaudeTurnMutatingEntry {
  readonly id: string;
  readonly status: string;
  readonly fingerprint: string;
}

interface ClaudeHistoryBaseline {
  statusType: string;
  readonly turnMutating: Map<string, string>;
}

function extractClaudeTurnMutatingEntries(turns: unknown, includeBackgroundTask: boolean): ClaudeTurnMutatingEntry[] {
  if (!Array.isArray(turns)) return [];
  const entries: ClaudeTurnMutatingEntry[] = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i] as { readonly id?: unknown; readonly status?: unknown; readonly items?: unknown } | null;
    if (!turn || typeof turn !== "object") continue;
    const id = typeof turn.id === "string" && turn.id ? turn.id : `__idx_${i}`;
    const status = typeof turn.status === "string" ? turn.status : "";
    const parts: string[] = [];
    if (Array.isArray(turn.items)) {
      for (const rawItem of turn.items) {
        const item = rawItem as { readonly id?: unknown; readonly type?: unknown; readonly status?: unknown } | null;
        const type = typeof item?.type === "string" ? item.type : "";
        if (!type) continue;
        if (!MUTATING_ITEMS.has(type) && !(includeBackgroundTask && type === "backgroundTaskContinuation")) continue;
        const itemId = typeof item?.id === "string" ? item.id : "";
        const itemStatus = typeof item?.status === "string" ? item.status : "";
        parts.push(`${itemId}\0${type}\0${itemStatus}`);
      }
    }
    entries.push({ id, status, fingerprint: parts.join("\n") });
  }
  return entries;
}

/**
 * 阶段 3.7（3.7-4 & [MUST-5]）：按 owner + 视图类别持久维护 Claude 轮次级 mutatingItems 基线，
 * 过滤纯文本流式与 metadataOnly 快照、容忍后端增量 changed_turns 分片交替推送，仅在真实变更/状态跃迁/completed 时放行核对。
 */
export function createClaudeHistoryMutatingTracker() {
  const baselines = new Map<string, ClaudeHistoryBaseline>();

  function getOrCreateBaseline(ownerKey: string): { readonly baseline: ClaudeHistoryBaseline; readonly hasBaseline: boolean } {
    const existing = baselines.get(ownerKey);
    if (existing) {
      baselines.delete(ownerKey);
      baselines.set(ownerKey, existing);
      return { baseline: existing, hasBaseline: true };
    }
    const created: ClaudeHistoryBaseline = { statusType: "", turnMutating: new Map<string, string>() };
    baselines.set(ownerKey, created);
    while (baselines.size > MAX_CLAUDE_BASELINE_OWNERS) {
      const oldest = baselines.keys().next().value;
      if (oldest === undefined) break;
      baselines.delete(oldest);
    }
    return { baseline: created, hasBaseline: false };
  }

  return {
    clear(): void {
      baselines.clear();
    },

    shouldInvalidate(owner: string, files: boolean, params: Record<string, unknown>): boolean {
      if (params.metadataOnly === true) return false;
      const thread = params.thread as { readonly status?: { readonly type?: unknown } } | undefined;
      const nextStatusType = typeof thread?.status?.type === "string" ? thread.status.type : "";
      const { baseline, hasBaseline } = getOrCreateBaseline(`${owner}\0${files ? "f" : "t"}`);
      const statusChanged = Boolean(hasBaseline && nextStatusType && baseline.statusType && nextStatusType !== baseline.statusType);
      if (nextStatusType) baseline.statusType = nextStatusType;
      let mutatingChanged = false;
      if (Array.isArray(params.turns)) {
        for (const entry of extractClaudeTurnMutatingEntries(params.turns, !files)) {
          const prevFp = baseline.turnMutating.get(entry.id);
          if (prevFp === undefined) {
            baseline.turnMutating.set(entry.id, entry.fingerprint);
            if (entry.fingerprint.length > 0 && (hasBaseline || entry.status !== "completed")) {
              mutatingChanged = true;
            }
          } else if (prevFp !== entry.fingerprint) {
            baseline.turnMutating.set(entry.id, entry.fingerprint);
            mutatingChanged = true;
          }
        }
      }
      return params.completed === true || statusChanged || mutatingChanged;
    },
  };
}
