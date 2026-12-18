// Elves 整壳输入区、可靠发送与草稿持久化控制器（纯 TypeScript，零 React UI 依赖）：
// 1. 严格守住 AGENTS.md 远程会话发送铁律：
//    - 异步准备后二次核对真实执行态，排除自身启动占位与旧队列残留，仅明确执行中才允许入队；
//    - 发送中 / 引导中 / 仅确认入队 / 结果未知绝不提前插入会话正文；
//    - 成功直发后经 recordConfirmedMessage 防消失，失败写入恢复记录支持回填，未知保留原回执只读轮询绝不自动重发；
// 2. 目录、定时、目标、提示词优化与 Claude/AGY 额度委托至 composerCatalogController.ts，对外保持完整兼容方法面。

import { serializeComposerPromptParts } from "../../protocol/composer/prompt-serializer";
import { evaluateSendSubmissionPolicy } from "../../protocol/composer/session-send-rules";
import type { ReceiptOwnerKey } from "../../stores";
import { DEFAULT_ABANDONABLE_AFTER_MS, MAIN_RECEIPT_OWNER_KEY, isPendingReceiptAbandonable, isThreadSliceActive, sideReceiptOwnerKey } from "../../stores";
import { serializeQuotesPayload } from "../conversation/composerFileMentions";
import type { ConversationBackend, DraftPersistenceBacking, PersistedDraftRecord, SendDisposition } from "../conversation/conversationModel";
import { NEW_CHAT_DRAFT_KEY, adaptDraftForInstanceSwitch, adaptDraftForProjectSwitch, createDraftPersistenceAdapter } from "../conversation/conversationModel";
import type { QueueSnapshotFields, ReceiptEnvelope, ResolvedRuntimeDeps } from "./authController";
import {
  classifyOperationErrorState,
  compactFields,
  createIdempotencyKey,
  createLocalApiError,
  normalizeReceiptEnvelopeState,
  resolveBrowserStorage,
  resolveRuntimeStores,
  syncQueueSnapshot,
  toApiError,
} from "./authController";
import { type ComposerCatalogController, type ComposerCatalogControllerOptions, createComposerCatalogController } from "./composerCatalogController";

export {
  type ComposerCatalogController,
  type ComposerCatalogControllerOptions,
  type FileMentionCandidate,
  type LoadModelsParams,
  type LoadQuotaParams,
  type LoadSkillsParams,
  type ModelCatalogSnapshot,
  type PermissionUpdateResult,
  type PromptOptimizationOutcome,
  type QuotaUsageSnapshot,
  type ScheduledMessageItem,
  type SkillCatalogEntry,
  type SkillCatalogSnapshot,
  createComposerCatalogController,
} from "./composerCatalogController";

export type ComposerDraftPayload = Omit<PersistedDraftRecord, "key" | "scope" | "updatedAtMs">;

export interface ComposerSubmitDraft extends Partial<ComposerDraftPayload> {
  readonly text: string;
  readonly prompt?: string;
  readonly images?: readonly unknown[];
  readonly files?: readonly unknown[];
  readonly permissionMode?: string;
  readonly fastMode?: boolean;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly sendMode?: "queue" | "steer";
  readonly queueOnly?: boolean;
  readonly composerDraft?: Readonly<Record<string, unknown>>;
}

export interface ClaudeProjectTrustPrompt {
  readonly instanceId: string;
  readonly instanceLabel: string;
  readonly trustPath: string;
}

export interface SubmitMessageInput {
  readonly ownerKey?: ReceiptOwnerKey;
  readonly creating: boolean;
  readonly threadId?: string | null;
  readonly projectId?: string;
  readonly backend: ConversationBackend;
  readonly instanceId?: string;
  readonly draft: ComposerSubmitDraft;
  readonly clientUserMessageId?: string;
  readonly prepareAsync?: () => Promise<boolean>;
  readonly requireClaudeProjectTrust?: boolean;
  readonly confirmClaudeProjectTrust?: (info: ClaudeProjectTrustPrompt) => Promise<boolean>;
  readonly isSidePanel?: boolean;
  readonly readLiveRunningState?: (threadId: string) => boolean | "unknown";
}

export interface SubmitMessageOutcome {
  readonly status: "completed" | "queued" | "pending" | "unknown" | "failed" | "cancelled";
  readonly action: "send" | "create" | "setGoal" | "createScheduledMessage";
  readonly disposition: SendDisposition;
  readonly receiptId: string;
  readonly clientMessageId: string;
  readonly threadId: string | null;
  readonly turnId?: string | null;
  readonly messageId?: string | null;
  readonly steeringFallback?: boolean;
  readonly error?: string;
  readonly recoveryId?: string;
}

export interface ComposerControllerOptions extends ComposerCatalogControllerOptions {
  readonly draftBacking?: DraftPersistenceBacking;
  readonly catalog?: ComposerCatalogController;
}

type SendResultPayload = QueueSnapshotFields & {
  readonly threadId?: string;
  readonly conversationId?: string;
  readonly turnId?: string;
  readonly messageId?: string;
  readonly deliveryState?: string;
  readonly steeringFallback?: boolean;
};

type SendCtx = {
  readonly ownerKey: ReceiptOwnerKey;
  readonly authEpoch: number;
  readonly receiptId: string;
  readonly clientMessageId: string;
  readonly action: SubmitMessageOutcome["action"];
  readonly input: SubmitMessageInput;
  readonly threadId: string | null;
  disposition: SendDisposition;
};

const validScheduledAt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);

function createDefaultDraftBacking(): DraftPersistenceBacking {
  const mem = new Map<string, string>();
  const st = resolveBrowserStorage("localStorage");
  const safe = <T>(fn: () => T, fb: () => T): T => {
    try {
      return fn();
    } catch {
      return fb();
    }
  };
  return {
    get: k =>
      safe(
        () => (st ? st.getItem(k) : (mem.get(k) ?? null)),
        () => mem.get(k) ?? null,
      ),
    set: (k, v) =>
      safe(
        () => (st ? st.setItem(k, v) : void mem.set(k, v)),
        () => void mem.set(k, v),
      ),
    remove: k =>
      safe(
        () => (st?.removeItem ? st.removeItem(k) : void mem.delete(k)),
        () => void mem.delete(k),
      ),
  };
}

function normalizeDraft(d: ComposerSubmitDraft): ComposerDraftPayload {
  return {
    text: d.text ?? "",
    fileMentions: [...(d.fileMentions ?? [])],
    skills: [...(d.skills ?? [])],
    inlineQuotes: [...(d.inlineQuotes ?? [])],
    quotes: [...(d.quotes ?? [])],
    attachments: [...(d.attachments ?? [])],
    goalMode: d.goalMode === true,
    scheduledAtMs: validScheduledAt(d.scheduledAtMs),
    ...(d.queueInsertBeforeIds ? { queueInsertBeforeIds: [...d.queueInsertBeforeIds] } : {}),
  };
}

function resolveActionKind(input: Pick<SubmitMessageInput, "creating" | "draft">): SubmitMessageOutcome["action"] {
  if (input.creating) return "create";
  if (input.draft.goalMode === true) return "setGoal";
  return validScheduledAt(input.draft.scheduledAtMs) !== null ? "createScheduledMessage" : "send";
}

function buildSubmitPayload(
  input: SubmitMessageInput,
  disposition: SendDisposition,
  clientMessageId: string,
  trustOverride?: { readonly trustProject: true; readonly expectedProjectPath: string } | null,
): Record<string, unknown> {
  const { draft, creating, backend, instanceId, projectId } = input;
  const { model, reasoningEffort, permissionMode, images, files } = draft;
  const action = resolveActionKind(input);
  const skills =
    backend === "codex" ? (draft.skills ?? []).filter(s => typeof s.path === "string" && s.path.trim()).map(({ name, path }) => ({ name, path })) : [];
  const hasInlineParts = (draft.inlineQuotes?.length ?? 0) > 0 || (draft.fileMentions?.length ?? 0) > 0 || (draft.skills?.length ?? 0) > 0;
  let promptText = draft.prompt ?? draft.text;
  let inlineQuotesWithRanges: readonly Record<string, unknown>[] = [];
  if (draft.prompt === undefined && hasInlineParts) {
    // 统一走 prompt-serializer 序列化行内短引用、@file 与 Skill 芯片，生成后端校验所需的精确 Unicode 码点 promptRange。
    const serialized = serializeComposerPromptParts(draft.text, draft.skills ?? [], action === "setGoal", draft.fileMentions ?? [], draft.inlineQuotes ?? []);
    promptText = serialized.prompt;
    inlineQuotesWithRanges = Array.isArray(serialized.inlineQuotesWithRanges) ? serialized.inlineQuotesWithRanges : [];
  }
  const normalizedTopQuotes = (draft.quotes ?? []).map(item => ({
    ...item,
    ...(item.sourcePath && !("path" in item && (item as { path?: string }).path) ? { path: item.sourcePath } : {}),
  }));
  const mergedQuotes = serializeQuotesPayload([...normalizedTopQuotes, ...inlineQuotesWithRanges]);
  const quotes = mergedQuotes.length > 0 ? mergedQuotes : undefined;
  const sendAtMs = action === "createScheduledMessage" ? validScheduledAt(draft.scheduledAtMs) : null;
  const isSend = action === "send";
  const sendMode = isSend ? (draft.sendMode ?? (draft.queueOnly === true || disposition === "enqueue" ? "queue" : undefined)) : undefined;
  const queueInsertBeforeIds = isSend && draft.queueInsertBeforeIds?.length ? [...draft.queueInsertBeforeIds] : undefined;
  const optional = compactFields({
    instanceId,
    clientUserMessageId: !creating && action !== "setGoal" ? clientMessageId : undefined,
    goalMode: action === "setGoal",
    sendAtMs,
    scheduledAtMs: sendAtMs,
    sendMode,
    queueOnly: isSend && draft.queueOnly === true,
    queueInsertBeforeIds,
    composerDraft: action !== "setGoal" ? draft.composerDraft : undefined,
    model,
    reasoningEffort,
    permissionMode,
    skills,
    quotes,
    images,
    files,
  });
  return {
    prompt: promptText,
    ...(creating ? { projectId: projectId ?? "", backend } : { threadId: (input.threadId ?? "").trim() }),
    ...(creating && backend === "codex" && typeof draft.fastMode === "boolean" ? { fastMode: draft.fastMode } : {}),
    ...(creating && trustOverride ? { trustProject: true, expectedProjectPath: trustOverride.expectedProjectPath } : {}),
    ...optional,
  };
}

class ComposerControllerRuntime {
  private readonly deps: ResolvedRuntimeDeps;
  private readonly draftAdapter;
  readonly catalog: ComposerCatalogController;

  constructor(options: ComposerControllerOptions) {
    this.deps = resolveRuntimeStores(options);
    this.draftAdapter = createDraftPersistenceAdapter(options.draftBacking ?? createDefaultDraftBacking());
    this.catalog = options.catalog ?? createComposerCatalogController(options);
  }

  private scope = (): string => this.deps.transport.getAuthScope?.() || this.deps.sessionStore.getState().deviceId || "default";

  private markPendingUnknown(ownerKey: ReceiptOwnerKey, clientMessageId: string, authEpoch: number, error?: string | null, receiptMissing?: boolean): void {
    const patch = {
      state: "unknown" as const,
      abandonableAfterMs: DEFAULT_ABANDONABLE_AFTER_MS,
      agySending: false,
      ...(error !== undefined ? { error } : {}),
      ...(receiptMissing ? { receiptMissing: true } : {}),
    };
    this.deps.receiptStore.getState().updatePendingState(ownerKey, clientMessageId, patch, authEpoch);
  }

  private confirmDirectOrQueued(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    threadId: string | null,
    clientMessageId: string,
    opts: { readonly isQueued: boolean; readonly turnId?: string | null; readonly messageId?: string | null; readonly text?: string },
  ): "queued" | "completed" {
    const store = this.deps.receiptStore.getState();
    // AGENTS.md 远程发送铁律：仅确认入队绝不插正文；仅成功直发回执录入已确认防消失池
    if (!opts.isQueued && threadId) {
      const rec = { clientMessageId, threadId, turnId: opts.turnId ?? null, messageId: opts.messageId ?? null, status: "confirmed" as const, text: opts.text };
      store.recordConfirmedMessage(ownerKey, rec, authEpoch);
    }
    store.clearPending(ownerKey, clientMessageId);
    return opts.isQueued ? "queued" : "completed";
  }

  private resolveDispositionAfterPrepare(ctx: SendCtx): SendDisposition {
    // AGENTS.md 远程会话发送与显示约束：异步准备完成后再次核对真实执行态；
    // 已彻底移除旧新代码编造的 ownLaunchToken 占位令牌，直接委托原样迁移真源
    // `protocol/composer/session-send-rules.ts::evaluateSendSubmissionPolicy` 判定直发或入队。
    const liveSlice = ctx.threadId ? this.deps.liveStore.getState().byThreadId[ctx.threadId] : undefined;
    const confirmedRunning: boolean | "unknown" = !ctx.threadId
      ? false
      : typeof ctx.input.readLiveRunningState === "function"
        ? ctx.input.readLiveRunningState(ctx.threadId)
        : liveSlice
          ? isThreadSliceActive(liveSlice)
          : "unknown";
    const wasActiveOnSend = confirmedRunning === true;
    const compacting = Boolean(liveSlice?.compaction?.active && !liveSlice?.compaction?.completed);
    const policy = evaluateSendSubmissionPolicy({
      wasCreating: ctx.input.creating === true,
      goalMode: ctx.action === "setGoal",
      scheduledAt: ctx.action === "createScheduledMessage" ? ctx.input.draft.scheduledAtMs : null,
      backend: ctx.input.backend ?? "codex",
      compacting,
      wasActiveOnSend,
      supportsSteerNow: ctx.input.draft.sendMode === "steer",
      sessionSendModeCapability: typeof ctx.input.draft.sendMode === "string",
      configuredSendMode: ctx.input.draft.sendMode ?? "queue",
      hasScheduledMessage: ctx.action === "createScheduledMessage",
    });
    return policy.willQueueSubmission ? "enqueue" : "direct";
  }

  private outcomeBase(ctx: SendCtx, threadId: string | null = ctx.threadId) {
    return { action: ctx.action, disposition: ctx.disposition, receiptId: ctx.receiptId, clientMessageId: ctx.clientMessageId, threadId };
  }

  private async settleIncompleteSend(ctx: SendCtx, status: "pending" | "unknown" | "failed", reason?: string): Promise<SubmitMessageOutcome> {
    if (status !== "failed") {
      this.markPendingUnknown(ctx.ownerKey, ctx.clientMessageId, ctx.authEpoch, reason ?? null);
      return { ...this.outcomeBase(ctx), status, error: reason };
    }
    const error = reason || "消息发送失败";
    this.deps.receiptStore.getState().clearPending(ctx.ownerKey, ctx.clientMessageId);
    const rec = await this.draftAdapter.saveFailedRecovery({
      id: ctx.receiptId,
      key: ctx.input.creating ? NEW_CHAT_DRAFT_KEY : (ctx.threadId ?? NEW_CHAT_DRAFT_KEY),
      scope: this.scope(),
      action: ctx.action === "createScheduledMessage" ? "scheduleMessage" : "sendMessage",
      reason: error,
      draft: normalizeDraft(ctx.input.draft),
    });
    return { ...this.outcomeBase(ctx), status: "failed", error, recoveryId: rec.id };
  }

  private async settleCompletedSend(ctx: SendCtx, res: SendResultPayload | undefined): Promise<SubmitMessageOutcome> {
    const tid = res?.threadId ?? res?.conversationId ?? (ctx.input.creating ? null : ctx.threadId);
    const isQueued = ctx.action === "send" && res?.deliveryState === "queued";
    if (tid) syncQueueSnapshot(this.deps.liveStore, tid, res, { authoritative: false, updatedAt: this.deps.now() });
    const opts = { isQueued, turnId: res?.turnId, messageId: res?.messageId, text: ctx.input.draft.text };
    const status = this.confirmDirectOrQueued(ctx.ownerKey, ctx.authEpoch, ctx.action === "send" ? tid : null, ctx.clientMessageId, opts);
    await this.draftAdapter.deleteDraft(this.scope(), ctx.input.creating ? NEW_CHAT_DRAFT_KEY : tid);
    const extra = { turnId: res?.turnId ?? null, messageId: res?.messageId ?? null, steeringFallback: res?.steeringFallback === true };
    return { ...this.outcomeBase(ctx, tid), status, ...extra };
  }

  submitMessage = async (input: SubmitMessageInput): Promise<SubmitMessageOutcome> => {
    const ownerKey = input.ownerKey ?? (input.isSidePanel && input.threadId ? sideReceiptOwnerKey(input.threadId) : MAIN_RECEIPT_OWNER_KEY);
    const threadId = input.creating ? null : (input.threadId ?? "").trim() || null;
    if (this.deps.transport.isReadOnly?.(threadId) === true || this.deps.sessionStore.getState().readOnly === true) {
      throw createLocalApiError("当前设备为只读模式，不能发送消息。", 403);
    }
    const store = this.deps.receiptStore.getState();
    const authEpoch = store.authEpoch;
    const receiptId = createIdempotencyKey(this.deps.transport);
    const clientMessageId = input.clientUserMessageId?.trim() || createIdempotencyKey(this.deps.transport);
    const ctx: SendCtx = { ownerKey, authEpoch, receiptId, clientMessageId, action: resolveActionKind(input), input, threadId, disposition: "direct" };
    // 发送中绝不提前插正文：仅登记 pending 与发送中活动态（绝不伪造 activeTurnId 启动占位令牌）
    const agySending = !input.draft.goalMode && input.backend === "antigravity";
    store.setPending(ownerKey, { clientMessageId, receiptId, threadId, action: ctx.action, state: "sending", agySending, authEpoch });
    store.setActivity(ownerKey, { busy: true, sending: true }, authEpoch);
    try {
      let trustOverride: { readonly trustProject: true; readonly expectedProjectPath: string } | null = null;
      if (input.creating && input.backend === "claude" && input.requireClaudeProjectTrust === true && input.projectId) {
        const expectedInstanceId = input.instanceId ?? "";
        const trustResp = await this.deps.callJson<{
          readonly instanceId?: string;
          readonly instanceLabel?: string;
          readonly trustPath?: string;
          readonly trusted?: boolean;
        }>("/api/read/projectTrust", {
          backend: "claude",
          instanceId: expectedInstanceId,
          projectId: input.projectId,
        });
        if (this.deps.receiptStore.getState().authEpoch !== authEpoch) {
          this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
          return { ...this.outcomeBase(ctx), status: "cancelled" };
        }
        if (trustResp?.instanceId !== expectedInstanceId || typeof trustResp?.trustPath !== "string" || !trustResp.trustPath) {
          throw createLocalApiError("项目目录信任检查结果不匹配，草稿已保留，请重新选择项目后重试。", 409);
        }
        if (trustResp.trusted !== true) {
          // 用户要求（对齐 baseline send-state.js:64-81）：在远程/本机完成一次目录信任确认，明确显示实例与真实信任目录，取消时不写入也不发送。
          const confirmed =
            typeof input.confirmClaudeProjectTrust === "function"
              ? await input.confirmClaudeProjectTrust({
                  instanceId: expectedInstanceId,
                  instanceLabel: trustResp.instanceLabel?.trim() || expectedInstanceId,
                  trustPath: trustResp.trustPath,
                })
              : false;
          if (!confirmed || this.deps.receiptStore.getState().authEpoch !== authEpoch) {
            this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
            return { ...this.outcomeBase(ctx), status: "cancelled" };
          }
          trustOverride = { trustProject: true, expectedProjectPath: trustResp.trustPath };
        }
      }
      if (typeof input.prepareAsync === "function" && !(await input.prepareAsync())) {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        return { ...this.outcomeBase(ctx), status: "cancelled" };
      }
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { ...this.outcomeBase(ctx), status: "cancelled" };
      ctx.disposition = this.resolveDispositionAfterPrepare(ctx);
      const payload = buildSubmitPayload(input, ctx.disposition, clientMessageId, trustOverride);
      const env = await this.deps.callJson<ReceiptEnvelope<SendResultPayload>>(`/api/action/${ctx.action}`, payload, {
        idempotencyKey: receiptId,
        isSidePanel: input.isSidePanel,
      });
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { ...this.outcomeBase(ctx), status: "cancelled" };
      const envState = normalizeReceiptEnvelopeState(env);
      if (envState === "completed") return await this.settleCompletedSend(ctx, env.result);
      return await this.settleIncompleteSend(ctx, envState, env.result?.message);
    } catch (rawError) {
      if (this.deps.receiptStore.getState().authEpoch !== authEpoch) return { ...this.outcomeBase(ctx), status: "cancelled" };
      const err = toApiError(rawError, "消息发送失败");
      return await this.settleIncompleteSend(ctx, classifyOperationErrorState(err) === "failed" ? "failed" : "unknown", err.message);
    } finally {
      this.deps.receiptStore.getState().setActivity(ownerKey, { busy: false, sending: false }, authEpoch);
    }
  };

  recoverPendingSends = async (verifySteer: (ownerKey: ReceiptOwnerKey, threadId: string, clientId: string, receiptId: string) => Promise<unknown>) => {
    const { authEpoch, owners } = this.deps.receiptStore.getState();
    for (const [ownerKey, { pending }] of Object.entries(owners)) {
      const current = this.deps.receiptStore.getState();
      if (current.authEpoch !== authEpoch) return;
      if (!pending?.receiptId || pending.invalid || pending.state === "sending" || current.owners[ownerKey]?.pending !== pending) continue;
      if (pending.action === "steerQueued" && pending.threadId) {
        await verifySteer(ownerKey, pending.threadId, pending.clientMessageId, pending.receiptId);
      } else {
        await this.pollPendingReceipt(ownerKey, pending.receiptId);
      }
    }
  };

  pollPendingReceipt = async (
    ownerKey: ReceiptOwnerKey,
    receiptId: string,
    context: { readonly threadId?: string | null; readonly clientUserMessageId?: string; readonly text?: string } = {},
  ): Promise<{ readonly state: "completed" | "queued" | "pending" | "unknown" | "failed"; readonly confirmed?: boolean; readonly message?: string }> => {
    const { authEpoch, pending, stale } = this.deps.captureReceipt(ownerKey, receiptId);
    if (stale()) return { state: "unknown" };
    const clientMessageId = context.clientUserMessageId ?? pending?.clientMessageId ?? receiptId;
    const threadId = context.threadId ?? pending?.threadId ?? null;
    try {
      const url = `/api/receipts/${encodeURIComponent(receiptId)}`;
      const env = await this.deps.callJson<ReceiptEnvelope<SendResultPayload>>(url, undefined, { resourcePriority: "background" });
      if (stale()) return { state: "unknown" };
      const state = normalizeReceiptEnvelopeState(env);
      if (state === "completed") {
        const r = env.result;
        const opts = { isQueued: r?.deliveryState === "queued", turnId: r?.turnId, messageId: r?.messageId, text: context.text };
        return { state: this.confirmDirectOrQueued(ownerKey, authEpoch, threadId, clientMessageId, opts), confirmed: true };
      }
      if (state === "failed") {
        this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
        return { state: "failed", confirmed: false, message: env.result?.message };
      }
      this.markPendingUnknown(ownerKey, clientMessageId, authEpoch);
      return { state, message: env.result?.message };
    } catch (rawError) {
      const err = toApiError(rawError);
      if (stale()) return { state: "unknown" };
      if (err.code === 404 && threadId && clientMessageId) {
        return await this.verifySendStateAfter404(ownerKey, authEpoch, threadId, clientMessageId, stale, context.text);
      }
      return { state: "unknown", message: err.message };
    }
  };

  private async verifySendStateAfter404(
    ownerKey: ReceiptOwnerKey,
    authEpoch: number,
    threadId: string,
    clientMessageId: string,
    stale: () => boolean,
    text?: string,
  ) {
    try {
      const body = { threadId, clientUserMessageId: clientMessageId };
      const st = await this.deps.callJson<Record<string, unknown>>("/api/read/sendState", body, { resourcePriority: "background" });
      // 同一条消息可对应不同操作回执。二次补证期间换回执时，不能确认或清除新操作。
      if (stale()) return { state: "unknown" as const };
      if (st?.threadId === threadId && st.clientUserMessageId === clientMessageId) {
        if (st.confirmed === true && (st.deliveryState === "accepted" || st.deliveryState === "queued")) {
          const opts = { isQueued: st.deliveryState === "queued", messageId: typeof st.messageId === "string" ? st.messageId : null, text };
          return { state: this.confirmDirectOrQueued(ownerKey, authEpoch, threadId, clientMessageId, opts), confirmed: true };
        }
        if (st.deliveryState === "notDelivered" && st.notSent === true && st.outcomeUnknown !== true) {
          this.deps.receiptStore.getState().clearPending(ownerKey, clientMessageId);
          return { state: "failed" as const, confirmed: false, message: typeof st.message === "string" ? st.message : "原消息未派发" };
        }
      }
    } catch {}
    if (!stale()) this.markPendingUnknown(ownerKey, clientMessageId, authEpoch, undefined, true);
    return { state: "unknown" as const };
  }

  abandonPendingReceipt = (ownerKey: ReceiptOwnerKey): boolean => {
    const store = this.deps.receiptStore.getState();
    const pending = store.owners[ownerKey]?.pending;
    return isPendingReceiptAbandonable(pending, this.deps.now()) ? store.clearPending(ownerKey, pending?.clientMessageId) : false;
  };

  stopGeneration = async (ownerKey: ReceiptOwnerKey, threadId: string): Promise<boolean> => {
    const id = threadId.trim();
    if (!id || this.deps.transport.isReadOnly?.(id) === true) return false;
    const authEpoch = this.deps.receiptStore.getState().authEpoch;
    this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: true }, authEpoch);
    try {
      await this.deps.callJson("/api/action/stop", { threadId: id }, { idempotencyKey: createIdempotencyKey(this.deps.transport) });
      return true;
    } finally {
      this.deps.receiptStore.getState().setActivity(ownerKey, { stopping: false }, authEpoch);
    }
  };

  retryFailedTurn = async (threadId: string, expectedFailedTurnId: string): Promise<boolean> => {
    const id = threadId.trim();
    if (!id || !expectedFailedTurnId || this.deps.transport.isReadOnly?.(id) === true) return false;
    await this.deps.callJson("/api/action/retryTurn", { threadId: id, expectedFailedTurnId }, { idempotencyKey: createIdempotencyKey(this.deps.transport) });
    return true;
  };

  setFastMode = async (threadId: string, enabled: boolean, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const body = { threadId, fastMode: enabled, ...extra };
    const env = await this.deps.callJson<ReceiptEnvelope<Record<string, unknown>>>("/api/action/setFast", body, {
      idempotencyKey: createIdempotencyKey(this.deps.transport),
    });
    return env.result ?? {};
  };

  saveDraft = (threadId: string | null | undefined, draft: ComposerDraftPayload) => this.draftAdapter.saveDraft(this.scope(), threadId, draft);
  loadDraft = (threadId: string | null | undefined) => this.draftAdapter.loadDraft(this.scope(), threadId);
  deleteDraft = (threadId: string | null | undefined) => this.draftAdapter.deleteDraft(this.scope(), threadId);
  switchNewChatProject = adaptDraftForProjectSwitch;
  switchNewChatInstance = adaptDraftForInstanceSwitch;
  listFailedRecoveries = (threadId?: string | null) => this.draftAdapter.listFailedRecoveries(this.scope(), threadId);
  removeFailedRecovery = (recoveryId: string) => this.draftAdapter.removeFailedRecovery(this.scope(), recoveryId);

  // 以下目录、定时、目标、提示词优化与额度方法统一委托至 composerCatalogController.ts
  get loadModels() {
    return this.catalog.loadModels;
  }
  get invalidateModelCatalog() {
    return this.catalog.invalidateModelCatalog;
  }
  get subscribeModelCatalog() {
    return this.catalog.subscribeModelCatalog;
  }
  get resolveReasoningEfforts() {
    return this.catalog.resolveReasoningEfforts;
  }
  get loadPermissions() {
    return this.catalog.loadPermissions;
  }
  get setThreadPermissionMode() {
    return this.catalog.setThreadPermissionMode;
  }
  get loadSkills() {
    return this.catalog.loadSkills;
  }
  get searchFileMentions() {
    return this.catalog.searchFileMentions;
  }
  get loadScheduledMessages() {
    return this.catalog.loadScheduledMessages;
  }
  get cancelScheduledMessage() {
    return this.catalog.cancelScheduledMessage;
  }
  get withdrawScheduledMessage() {
    return this.catalog.withdrawScheduledMessage;
  }
  get updateGoal() {
    return this.catalog.updateGoal;
  }
  get optimizePrompt() {
    return this.catalog.optimizePrompt;
  }
  get cancelPromptOptimization() {
    return this.catalog.cancelPromptOptimization;
  }
  get loadQuotaUsage() {
    return this.catalog.loadQuotaUsage;
  }
  get getCachedQuotaUsage() {
    return this.catalog.getCachedQuotaUsage;
  }
  clearCaches = (): void => {
    this.catalog.clearCaches();
  };
  dispose = (): void => {
    this.catalog.dispose();
  };
}

export type ComposerController = ComposerControllerRuntime;

export function createComposerController(options: ComposerControllerOptions): ComposerController {
  return new ComposerControllerRuntime(options);
}
