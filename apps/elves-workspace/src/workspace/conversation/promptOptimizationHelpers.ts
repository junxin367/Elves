import {
  canPaneTakeFocus,
  conversationPaneFromNode,
  getAllRegisteredConversationPanes,
  getFocusedConversationPane,
  getMainConversationPane,
} from "../../protocol/core/pane-registry";
import type {
  ConversationBackend,
  FileMentionChip,
  InlineQuoteChip,
  PromptOptimizationSettings,
  PromptOptimizationStyle,
  SkillChip,
} from "./conversationModel";

export interface PromptOptimizationOffsetItem {
  readonly _offset?: number;
  readonly _order?: number;
}

export interface PromptOptimizationSkillLike extends PromptOptimizationOffsetItem {
  readonly name?: string;
  readonly path?: string;
  readonly displayName?: string;
}

export interface PromptOptimizationFileMentionLike extends PromptOptimizationOffsetItem {
  readonly path?: string;
  readonly isDir?: boolean;
}

export interface PromptOptimizationInlineQuoteLike extends PromptOptimizationOffsetItem {
  readonly kind?: string;
  readonly text?: string;
}

export interface PromptOptimizationRecentContext {
  readonly user: string;
  readonly assistant: string;
}

export interface PromptOptimizationDraftSnapshot {
  readonly text: string;
  readonly skills: readonly SkillChip[];
  readonly fileMentions: readonly FileMentionChip[];
  readonly inlineQuotes: readonly InlineQuoteChip[];
  readonly [key: string]: unknown;
}

export interface PromptOptimizationRecord {
  readonly scopeKey: string;
  readonly ownerScope: string;
  readonly deviceId?: string | null;
  readonly draftKey: string;
  readonly queuedEditId: string | null;
  state: "pending" | "optimized" | "cancelled" | "idle";
  requestId?: string | null;
  originalText?: string;
  originalSkills?: readonly PromptOptimizationSkillLike[];
  originalFileMentions?: readonly PromptOptimizationFileMentionLike[];
  originalInlineQuotes?: readonly PromptOptimizationInlineQuoteLike[];
  baseSignature?: string;
  optimizedText?: string;
  optimizedSkills?: readonly PromptOptimizationSkillLike[];
  optimizedFileMentions?: readonly PromptOptimizationFileMentionLike[];
  optimizedInlineQuotes?: readonly PromptOptimizationInlineQuoteLike[];
  optimizedSignature?: string;
  syncedHosts?: WeakSet<PromptOptimizationHost>;
  cancel?: (opts?: { readonly notifyServer?: boolean }) => void;
}

export interface PromptOptimizationHost {
  readonly syncButton?: () => void;
  readonly matchesScope?: (scopeKey: string, opts?: { readonly requireVisible?: boolean }) => boolean;
  readonly isPaneVisible?: () => boolean;
  readonly isVisible?: () => boolean;
  readonly canTakeFocus?: () => boolean;
  readonly readSnapshot?: () => PromptOptimizationDraftSnapshot & { readonly blocked?: boolean };
  readonly writeContent?: (next: PromptOptimizationDraftSnapshot) => string;
  readonly afterApplied?: (opts?: { readonly focus?: boolean }) => void;
}

export interface PromptOptimizationRunnerViewState {
  readonly status: "idle" | "loading" | "applied";
  readonly originalDraftText?: string;
  readonly optimizedText?: string;
  readonly canUndo: boolean;
}

export interface PromptOptimizationAppliedInfo {
  readonly mode: "foreground" | "draft-background" | "queued-background";
  readonly totalTokens?: number;
  readonly focus: boolean;
}

export interface PromptOptimizationRunnerDeps {
  readonly getOwnerScope: () => string;
  readonly getDeviceId?: () => string | null;
  readonly getActiveDraftKey: () => string | null;
  readonly getActiveQueuedEditId: () => string | null;
  readonly isRebinding?: () => boolean;
  readonly canOptimize?: () => boolean;
  /** 后台完成时的全局设备级判定（仅受能力与设备只读约束，不受切走后目标会话局部只读连坐取消）。 */
  readonly canOptimizeBackground?: () => boolean;
  readonly isBlocked?: () => boolean;
  readonly isThreadDeleted?: (threadId: string) => boolean;
  readonly isThreadReadOnly?: (threadId: string) => boolean;
  readonly hasPendingReceiptForThread?: (threadId: string) => boolean;
  readonly isPaneVisible?: () => boolean;
  readonly isSurfaceVisible?: () => boolean;
  readonly paneKind?: "main" | "side";
  readonly paneId?: string;
  readonly canTakeFocus?: () => boolean;
  readonly getRecentContext?: () => PromptOptimizationRecentContext | null;
  readonly getActiveDraft: () => PromptOptimizationDraftSnapshot;
  readonly applyActiveDraft: (next: PromptOptimizationDraftSnapshot) => void;
  readonly persistActiveDraft?: (draft: PromptOptimizationDraftSnapshot) => Promise<void> | void;
  readonly loadBackgroundDraft: (draftKey: string) => Promise<PromptOptimizationDraftSnapshot | null>;
  readonly saveBackgroundDraft: (draftKey: string, next: PromptOptimizationDraftSnapshot) => Promise<void>;
  readonly loadQueuedEdit?: (
    threadId: string,
    editId: string,
  ) => (PromptOptimizationDraftSnapshot & { readonly threadId: string; readonly editId: string }) | null;
  readonly saveQueuedEdit?: (
    threadId: string,
    nextEdit: PromptOptimizationDraftSnapshot & { readonly threadId: string; readonly editId: string },
  ) => Promise<void>;
  readonly optimizePrompt: (params: {
    readonly input: string;
    readonly recentContext?: PromptOptimizationRecentContext | null;
    readonly requestId: string;
    readonly threadId: string | null;
    readonly signal: AbortSignal;
  }) => Promise<{
    readonly status: "completed" | "cancelled" | "model_required" | "failed";
    readonly requestId: string;
    readonly text?: string;
    readonly totalTokens?: number;
    readonly message?: string;
  }>;
  readonly cancelPromptOptimization: (requestId: string) => Promise<void>;
  readonly onModelRequired: (message?: string) => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
  readonly onApplied?: (info: PromptOptimizationAppliedInfo) => void;
  readonly onAfterApplied?: (opts: { readonly focus: boolean }) => void;
  readonly onViewChange?: (view: PromptOptimizationRunnerViewState) => void;
}

export interface PromptOptimizationRegistryContext {
  readonly optimizations: Map<string, PromptOptimizationRecord>;
  readonly hosts: Set<PromptOptimizationHost>;
  readonly prune: () => void;
  readonly notifyHosts: () => void;
}

function readTurnItemPlainText(item: unknown): string {
  if (!item || typeof item !== "object") return "";
  const rec = item as Record<string, unknown>;
  if (typeof rec.text === "string" && rec.text.trim()) return rec.text.trim();
  const content = Array.isArray(rec.content) ? rec.content : [];
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if ((p.type === "text" || p.type === "input_text" || typeof p.text === "string") && typeof p.text === "string") {
      const trimmed = p.text.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return parts.join("\n").trim();
}

// 按 6072e9be6 恢复（LP-0246）：旧位置 assets/harness/features/composer/session-send-controller.js:906-921；
// 逆序查找最近一轮同时包含非空 userMessage 与去重非空 agentMessage 文本的轮次，构造 recentContext: { user, assistant }。
export function extractRecentPromptOptimizationContext(turns: readonly unknown[] | null | undefined): PromptOptimizationRecentContext | null {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i] as { readonly items?: readonly unknown[] } | null | undefined;
    const items = Array.isArray(turn?.items) ? turn.items : [];
    const userItem = items.find(item => Boolean(item && typeof item === "object" && (item as { readonly type?: unknown }).type === "userMessage"));
    const assistantParts = new Set<string>();
    for (const item of items) {
      if (!item || typeof item !== "object" || (item as { readonly type?: unknown }).type !== "agentMessage") continue;
      const text = readTurnItemPlainText(item);
      if (text) assistantParts.add(text);
    }
    const userText = readTurnItemPlainText(userItem);
    const assistantText = [...assistantParts].join("\n\n");
    if (userText && assistantText) return { user: userText, assistant: assistantText };
  }
  return null;
}

export function normalizePromptOptimizationText(text: unknown): string {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

export function clampPromptOptimizationOffsetItem<T>(item: T, maxOffset: number): T {
  if (!item || typeof item !== "object") return item;
  const rec = item as PromptOptimizationOffsetItem;
  const next: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  if (typeof rec._offset === "number" && Number.isFinite(rec._offset)) {
    next._offset = Math.min(maxOffset, Math.max(0, rec._offset));
  }
  if (typeof rec._order === "number" && Number.isFinite(rec._order)) {
    next._order = rec._order;
  }
  return next as T;
}

export function clampPromptOptimizationSkills<T>(text: unknown, skills: readonly T[] | null | undefined): T[] {
  const maxOffset = normalizePromptOptimizationText(text).length;
  return (Array.isArray(skills) ? skills : []).map(skill => clampPromptOptimizationOffsetItem(skill, maxOffset));
}

export function clampPromptOptimizationFileMentions<T>(text: unknown, fileMentions: readonly T[] | null | undefined): T[] {
  const maxOffset = normalizePromptOptimizationText(text).length;
  return (Array.isArray(fileMentions) ? fileMentions : []).map(item => clampPromptOptimizationOffsetItem(item, maxOffset));
}

export function clampPromptOptimizationInlineQuotes<T>(text: unknown, inlineQuotes: readonly T[] | null | undefined): T[] {
  const maxOffset = normalizePromptOptimizationText(text).length;
  return (Array.isArray(inlineQuotes) ? inlineQuotes : []).map(item => clampPromptOptimizationOffsetItem(item, maxOffset));
}

// 统一正文换行、Skill、工作区文件提及与行内短引用偏移（及存在时的内联顺序 _order）签名，确保前景编辑器与后台 storedDraft / queuedEdit 之间比对完全一致。（LP-0507 按 6072e9be6 恢复）
export function promptOptimizationSignature(
  text: unknown,
  skills?: readonly PromptOptimizationSkillLike[] | null,
  fileMentions: readonly PromptOptimizationFileMentionLike[] | null = [],
  inlineQuotes: readonly PromptOptimizationInlineQuoteLike[] | null = [],
): string {
  const normalized = normalizePromptOptimizationText(text);
  const maxOffset = normalized.length;
  const normalizedSkills = (Array.isArray(skills) ? skills : []).map(skill => {
    if (!skill || typeof skill !== "object") return null;
    const name = String(skill.name || "").trim();
    const path = typeof skill.path === "string" ? skill.path.trim() : "";
    const rawDisplay = typeof skill.displayName === "string" ? skill.displayName.trim() : "";
    const displayName = rawDisplay && rawDisplay !== name ? rawDisplay : "";
    const offset = typeof skill._offset === "number" && Number.isFinite(skill._offset) ? Math.min(maxOffset, Math.max(0, skill._offset)) : 0;
    return typeof skill._order === "number" && Number.isFinite(skill._order)
      ? [name, path, displayName, offset, skill._order]
      : [name, path, displayName, offset];
  });
  const normalizedFileMentions = (Array.isArray(fileMentions) ? fileMentions : [])
    .filter(item => item && typeof item === "object" && typeof item.path === "string" && item.path.trim())
    .map(item => {
      const path = (item.path as string).trim();
      const isDir = item.isDir === true;
      const offset = typeof item._offset === "number" && Number.isFinite(item._offset) ? Math.min(maxOffset, Math.max(0, item._offset)) : 0;
      return typeof item._order === "number" && Number.isFinite(item._order) ? [path, isDir, offset, item._order] : [path, isDir, offset];
    });
  const normalizedInlineQuotes = (Array.isArray(inlineQuotes) ? inlineQuotes : [])
    .filter(item => item && typeof item === "object" && typeof item.text === "string" && item.text.trim())
    .map(item => {
      const kind = item.kind === "code" ? "code" : "message";
      const quoteText = (item.text as string).trim();
      const offset = typeof item._offset === "number" && Number.isFinite(item._offset) ? Math.min(maxOffset, Math.max(0, item._offset)) : 0;
      return typeof item._order === "number" && Number.isFinite(item._order) ? [kind, quoteText, offset, item._order] : [kind, quoteText, offset];
    });
  if (normalizedInlineQuotes.length) {
    return JSON.stringify([normalized, normalizedSkills, normalizedFileMentions, normalizedInlineQuotes]);
  }
  return normalizedFileMentions.length
    ? JSON.stringify([normalized, normalizedSkills, normalizedFileMentions])
    : JSON.stringify([normalized, normalizedSkills]);
}

export function promptOptimizationScopeKey(ownerScope: string, draftKey: string | null | undefined, queuedEditId: string | null = null): string {
  if (typeof draftKey !== "string" || !draftKey) return "";
  return JSON.stringify([ownerScope || "", draftKey, queuedEditId || null]);
}

export function draftSnapshotSignature(draft: PromptOptimizationDraftSnapshot): string {
  return promptOptimizationSignature(draft.text, draft.skills, draft.fileMentions, draft.inlineQuotes);
}

export interface PromptOptimizationFocusGuardParams {
  readonly paneKind?: "main" | "side";
  readonly paneId?: string;
  readonly isPaneVisible: boolean;
  readonly isSurfaceVisible: boolean;
  readonly customCanTakeFocus?: (() => boolean) | null;
  readonly getPromptElement?: () => unknown;
  readonly doc?: Pick<Document, "hidden" | "activeElement" | "body" | "documentElement" | "querySelector"> | null;
}

function isEditableFocusNode(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as { readonly tagName?: unknown; readonly isContentEditable?: unknown; readonly getAttribute?: (name: string) => string | null };
  const tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || node.isContentEditable === true || node.getAttribute?.("contenteditable") === "true";
}

// 统一焦点守卫：异步操作完成后的 focus()/setPromptSelection() 仅允许当前活动且可见的归属面板执行，
// 防止后台面板或非聚焦面板在双面板同屏时抢走焦点或改写另一面板选区。（LP-0113 按 6072e9be6 恢复；旧位置 assets/harness/core/pane-registry.js:427-448 & session-send-controller.js:313-320,832-835）
export function canPromptOptimizationHostTakeFocus(params: PromptOptimizationFocusGuardParams): boolean {
  if (!params.isPaneVisible || !params.isSurfaceVisible) return false;
  if (typeof params.customCanTakeFocus === "function") return Boolean(params.customCanTakeFocus());
  const doc = params.doc !== undefined ? params.doc : typeof document !== "undefined" ? document : null;
  if (doc?.hidden === true || doc?.querySelector?.("dialog[open]")) return false;
  const effectiveKind = params.paneKind ?? "main";
  const allPanes = getAllRegisteredConversationPanes() as readonly Record<string, unknown>[];
  const ownPane = params.paneId
    ? (allPanes.find(p => p && !p.disposed && (p.id === params.paneId || p.paneId === params.paneId)) ?? null)
    : effectiveKind === "main"
      ? (getMainConversationPane() as Record<string, unknown> | null)
      : null;
  const activeEl = doc?.activeElement && doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement ? doc.activeElement : null;
  const focused = getFocusedConversationPane() as Record<string, unknown> | null;
  const focusedActive = focused && !focused.disposed && focused.visible !== false ? focused : null;
  if (ownPane) {
    if (ownPane.disposed || ownPane.visible === false) return false;
    const refs = ownPane.refs as { readonly prompt?: unknown } | undefined;
    const root = ownPane.root as { readonly contains?: (n: unknown) => boolean; readonly querySelector?: (sel: string) => unknown } | undefined;
    const promptEl =
      params.getPromptElement?.() ??
      refs?.prompt ??
      root?.querySelector?.('.prompt-editor, [data-role="prompt-textarea"], [contenteditable="true"], textarea') ??
      null;
    if (promptEl && (promptEl as { readonly isConnected?: unknown }).isConnected !== false) return Boolean(canPaneTakeFocus(ownPane, promptEl));
    if (activeEl) {
      if (root?.contains?.(activeEl)) return true;
      const activeOwner = conversationPaneFromNode(activeEl);
      if ((activeOwner && activeOwner !== ownPane) || isEditableFocusNode(activeEl)) return false;
    }
    return (
      !focusedActive || focusedActive === ownPane || (Boolean(params.paneId) && (focusedActive.id === params.paneId || focusedActive.paneId === params.paneId))
    );
  }
  if (focusedActive) {
    if (params.paneId && focusedActive.id !== params.paneId && focusedActive.paneId !== params.paneId) return false;
    if (!params.paneId && typeof focusedActive.mode === "string" && focusedActive.mode !== effectiveKind) return false;
  }
  if (activeEl) {
    const closest = (activeEl as { readonly closest?: (sel: string) => { readonly getAttribute?: (k: string) => string | null } | null }).closest;
    const ownerId = closest?.call(activeEl, "[data-pane-id]")?.getAttribute?.("data-pane-id") ?? null;
    const ownerKind = closest?.call(activeEl, "[data-pane-kind]")?.getAttribute?.("data-pane-kind") ?? null;
    if (params.paneId && ownerId && ownerId !== params.paneId) return false;
    if (ownerKind && ownerKind !== effectiveKind) return false;
    const inOwnDom = Boolean((params.paneId && ownerId === params.paneId) || (!params.paneId && ownerKind === effectiveKind));
    if (!inOwnDom && isEditableFocusNode(activeEl)) return false;
  }
  return true;
}

export function findMatchingOptimizationHosts(hosts: Set<PromptOptimizationHost>, scopeKey: string, requireVisible = false): PromptOptimizationHost[] {
  const matched: PromptOptimizationHost[] = [];
  for (const host of hosts) {
    if (typeof host.matchesScope === "function" && host.matchesScope(scopeKey, { requireVisible })) {
      matched.push(host);
    }
  }
  return matched;
}

export function markRecordOptimized(
  record: PromptOptimizationRecord,
  rewritten: string,
  nextSkills: SkillChip[],
  nextFileMentions: FileMentionChip[],
  nextInlineQuotes: InlineQuoteChip[],
  optimizedSignature: string,
  syncedHosts?: readonly PromptOptimizationHost[],
): void {
  record.state = "optimized";
  record.optimizedText = rewritten;
  record.optimizedSkills = nextSkills;
  record.optimizedFileMentions = nextFileMentions;
  record.optimizedInlineQuotes = nextInlineQuotes;
  record.optimizedSignature = optimizedSignature;
  record.syncedHosts = new WeakSet<PromptOptimizationHost>(syncedHosts ?? []);
}

export async function applyCompletedPromptOptimization(params: {
  readonly registry: PromptOptimizationRegistryContext;
  readonly deps: PromptOptimizationRunnerDeps;
  readonly record: PromptOptimizationRecord;
  readonly scopeKey: string;
  readonly draftKey: string;
  readonly queuedEditId: string | null;
  readonly targetThreadId: string | null;
  readonly baseSignature: string;
  readonly rewritten: string;
  readonly originalSkills: readonly SkillChip[];
  readonly originalFileMentions: readonly FileMentionChip[];
  readonly originalInlineQuotes: readonly InlineQuoteChip[];
  readonly totalTokens: number | undefined;
  readonly authMatchesRecord: (record: PromptOptimizationRecord) => boolean;
}): Promise<void> {
  const {
    registry,
    deps,
    record,
    scopeKey,
    draftKey,
    queuedEditId,
    targetThreadId,
    baseSignature,
    rewritten,
    originalSkills,
    originalFileMentions,
    originalInlineQuotes,
    totalTokens,
    authMatchesRecord,
  } = params;
  const nextSkills = clampPromptOptimizationSkills(rewritten, originalSkills);
  const nextFileMentions = clampPromptOptimizationFileMentions(rewritten, originalFileMentions);
  const nextInlineQuotes = clampPromptOptimizationInlineQuotes(rewritten, originalInlineQuotes);
  const optimizedSignature = promptOptimizationSignature(rewritten, nextSkills, nextFileMentions, nextInlineQuotes);

  const allMatchingHosts = findMatchingOptimizationHosts(registry.hosts, scopeKey, false);
  const visibleTrackedHosts: PromptOptimizationHost[] = [];
  const hiddenMatchingHosts: PromptOptimizationHost[] = [];
  for (const host of allMatchingHosts) {
    const snap = host.readSnapshot?.();
    if (!snap) continue;
    const sameContent = draftSnapshotSignature(snap) === baseSignature;
    if (host.isPaneVisible?.() !== false) {
      if (sameContent) {
        record.syncedHosts?.add(host);
        if (snap.blocked) {
          record.cancel?.({ notifyServer: true });
          registry.notifyHosts();
          return;
        }
        visibleTrackedHosts.push(host);
      } else if (record.syncedHosts?.has(host)) {
        record.cancel?.({ notifyServer: true });
        registry.notifyHosts();
        return;
      }
    } else if (sameContent) {
      if (snap.blocked) {
        record.cancel?.({ notifyServer: true });
        registry.notifyHosts();
        return;
      }
      hiddenMatchingHosts.push(host);
    }
  }

  const liveHosts = visibleTrackedHosts.length > 0 ? [...visibleTrackedHosts, ...hiddenMatchingHosts] : [];
  if (liveHosts.length > 0) {
    const anyVisible = liveHosts.some(host => host.isVisible?.() === true);
    markRecordOptimized(record, rewritten, nextSkills, nextFileMentions, nextInlineQuotes, optimizedSignature, liveHosts);
    for (const host of liveHosts) {
      const snap = host.readSnapshot?.();
      host.writeContent?.({
        ...(snap ?? { text: "", skills: [], fileMentions: [], inlineQuotes: [] }),
        text: rewritten,
        skills: nextSkills,
        fileMentions: nextFileMentions,
        inlineQuotes: nextInlineQuotes,
      });
    }
    registry.prune();
    let anyFocused = false;
    for (const host of liveHosts) {
      // 仅当本面板为当前活动可见面板时才聚焦与设选区，绝不抢占其他面板焦点或改写其选区。（LP-0113 / LP-0246 按 6072e9be6 恢复）
      const allowFocus = host.isVisible?.() === true && (typeof host.canTakeFocus === "function" ? host.canTakeFocus() === true : true);
      if (allowFocus) anyFocused = true;
      host.afterApplied?.({ focus: allowFocus });
    }
    deps.onApplied?.({ mode: anyVisible ? "foreground" : "draft-background", totalTokens, focus: anyFocused });
    registry.notifyHosts();
    return;
  }

  // 后台完成：写回对应 queuedEdit 或后台草稿，绝不覆盖当前前台会话输入框。（LP-0507 / LP-0246 按 6072e9be6 恢复）
  if (queuedEditId && deps.loadQueuedEdit && deps.saveQueuedEdit) {
    const edit = deps.loadQueuedEdit(draftKey, queuedEditId);
    if (!edit || promptOptimizationSignature(edit.text, edit.skills, edit.fileMentions, edit.inlineQuotes) !== baseSignature) {
      record.state = "cancelled";
      registry.optimizations.delete(scopeKey);
      registry.notifyHosts();
      return;
    }
    markRecordOptimized(record, rewritten, nextSkills, nextFileMentions, nextInlineQuotes, optimizedSignature);
    await deps.saveQueuedEdit(draftKey, {
      ...edit,
      text: rewritten,
      skills: nextSkills,
      fileMentions: nextFileMentions,
      inlineQuotes: nextInlineQuotes,
    });
    registry.prune();
    deps.onApplied?.({ mode: "queued-background", totalTokens, focus: false });
    registry.notifyHosts();
    return;
  }

  if (targetThreadId && (deps.isThreadReadOnly?.(targetThreadId) || deps.hasPendingReceiptForThread?.(targetThreadId))) {
    record.cancel?.({ notifyServer: true });
    registry.notifyHosts();
    return;
  }

  const bgDraft = await deps.loadBackgroundDraft(draftKey);
  if (registry.optimizations.get(scopeKey) !== record || record.state !== "pending" || !authMatchesRecord(record)) return;
  if (bgDraft && promptOptimizationSignature(bgDraft.text, bgDraft.skills, bgDraft.fileMentions, bgDraft.inlineQuotes) !== baseSignature) {
    record.state = "cancelled";
    registry.optimizations.delete(scopeKey);
    registry.notifyHosts();
    return;
  }
  if (hiddenMatchingHosts.length > 0) {
    markRecordOptimized(record, rewritten, nextSkills, nextFileMentions, nextInlineQuotes, optimizedSignature, hiddenMatchingHosts);
    for (const host of hiddenMatchingHosts) {
      const snap = host.readSnapshot?.();
      host.writeContent?.({
        ...(snap ?? { text: "", skills: [], fileMentions: [], inlineQuotes: [] }),
        text: rewritten,
        skills: nextSkills,
        fileMentions: nextFileMentions,
        inlineQuotes: nextInlineQuotes,
      });
      host.afterApplied?.({ focus: false });
    }
  } else {
    markRecordOptimized(record, rewritten, nextSkills, nextFileMentions, nextInlineQuotes, optimizedSignature);
  }
  await deps.saveBackgroundDraft(draftKey, {
    ...(bgDraft ?? { text: "", skills: [], fileMentions: [], inlineQuotes: [] }),
    text: rewritten,
    skills: nextSkills,
    fileMentions: nextFileMentions,
    inlineQuotes: nextInlineQuotes,
  });
  registry.prune();
  deps.onApplied?.({ mode: "draft-background", totalTokens, focus: false });
  registry.notifyHosts();
}

export interface PromptOptimizationPromptTemplates {
  readonly concise: string;
  readonly structured: string;
  readonly coding: string;
}

export interface PromptOptimizationSettingsWithTemplates extends PromptOptimizationSettings {
  readonly prompts?: PromptOptimizationPromptTemplates;
}

export interface PromptOptimizationDefaultsSnapshot {
  readonly instanceId: string;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly style: PromptOptimizationStyle;
  readonly includeRecentContext: boolean;
  readonly prompts: PromptOptimizationPromptTemplates;
}

// 用户要求提示词优化仅开放支持独立替换系统提示词的 Codex 与 Claude 实例（不开放 Antigravity），默认选中 codex:local。（LP-0508 按 6072e9be6 恢复；按 W6 提交 2ffa4a867 仅开放 Codex 与 API 接入模式的 Claude）
export const DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID = "codex:local";
export const PROMPT_OPTIMIZATION_READ_ONLY_STATUS = "当前设备为只读模式，无法保存修改。";
export const PROMPT_OPTIMIZATION_MODEL_REQUIRED_STATUS = "请先选择提示词优化的会话实例和模型，保存后即可使用。";

function asOptRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readOptNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

// 按 6072e9be6 恢复（LP-0508 / W6 2ffa4a867）：仅开放 Codex 与 API 接入模式的 Claude 实例。
export function filterEligiblePromptOptimizationInstances<T extends { readonly backend: ConversationBackend; readonly connectionMode?: string }>(
  instances: readonly T[],
): T[] {
  return instances.filter(item => item.backend === "codex" || (item.backend === "claude" && item.connectionMode === "api"));
}

// 按 6072e9be6 恢复（LP-0249 / LP-0511）：旧位置 assets/harness/features/composer/prompt-optimization.js:750-753；
// 校验用户手填的目录外模型名称（非空、≤256 码点、不含 NUL）。
export function buildPromptOptimizationCustomModelOption(
  rawValue: string,
): { readonly value: string; readonly label: string; readonly description: string } | null {
  const value = String(rawValue ?? "").trim();
  if (!value || Array.from(value).length > 256 || value.includes("\0")) return null;
  return { value, label: value, description: "使用此模型名称" };
}

// 按 6072e9be6 恢复（LP-0248 / LP-0511）：旧位置 assets/harness/features/composer/prompt-optimization.js:97-110；
export function diffPromptOptimizationPatch(
  nextSettings: {
    readonly instanceId: string;
    readonly model: string;
    readonly reasoningEffort: string;
    readonly style: PromptOptimizationStyle;
    readonly includeRecentContext: boolean;
    readonly prompts: PromptOptimizationPromptTemplates;
  },
  baseOpt: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const base = asOptRecord(baseOpt) ?? {};
  const patch: Record<string, unknown> = {};
  for (const key of ["instanceId", "model", "reasoningEffort", "style", "includeRecentContext"] as const) {
    if (nextSettings[key] !== base[key]) patch[key] = nextSettings[key];
  }
  const basePrompts = asOptRecord(base.prompts) ?? {};
  const promptsPatch: Record<string, string> = {};
  for (const style of ["concise", "structured", "coding"] as const) {
    if (nextSettings.prompts[style] !== basePrompts[style]) promptsPatch[style] = nextSettings.prompts[style];
  }
  if (Object.keys(promptsPatch).length > 0) patch.prompts = promptsPatch;
  return patch;
}

// 按 6072e9be6 恢复（LP-0511）：旧位置 assets/harness/features/composer/prompt-optimization.js:577-589；
export function validatePromptOptimizationDraft(params: {
  readonly selectedInstanceReady: boolean;
  readonly model: string;
  readonly reasoningEffort: string;
  readonly prompts: PromptOptimizationPromptTemplates;
}): { readonly ok: true } | { readonly ok: false; readonly error: string } {
  if (!params.selectedInstanceReady) {
    return { ok: false, error: "所选实例暂不可用，请重新选择 Codex 或 Claude 实例。" };
  }
  const emptyPrompt = (["concise", "structured", "coding"] as const).find(style => !String(params.prompts[style] ?? "").trim());
  const trimmedModel = String(params.model ?? "").trim();
  const trimmedEffort = String(params.reasoningEffort ?? "").trim();
  const tooLong = (["concise", "structured", "coding"] as const).some(style => Array.from(String(params.prompts[style] ?? "")).length > 20000);
  if (!trimmedModel || !trimmedEffort || emptyPrompt || tooLong) {
    return {
      ok: false,
      error: emptyPrompt ? "各风格系统提示词不能为空" : !trimmedModel ? "请选择模型或输入模型名称" : "请检查思考深度及模板长度（最多 20000 字）",
    };
  }
  return { ok: true };
}

// 按 v0.1.3 基线还原手机/Android 分支（UIP-0218 连带，prompt-optimization.js:121-122, session-send-controller.js:975）：
// 仅 PC 网页与 Windows 客户端响应非触摸右键打开提示词优化设置弹窗，手机窄屏（<=760px）、触摸长按及 Android 容器保持原行为不弹出设置窗。
export function shouldBlockPromptOptimizationSettingsOpen(params: { readonly pointerType?: string; readonly isAndroidContainer?: boolean }): boolean {
  if (params.pointerType === "touch" || params.isAndroidContainer === true) return true;
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 760px)").matches;
}

// 用户要求：首次未手动选择模型时直接打开设置弹窗让用户选择实例与模型，不改动当前输入草稿。（LP-0248 按 6072e9be6 恢复）
export function handlePromptOptimizationModelRequired(params: {
  readonly isAndroidContainer?: boolean;
  readonly isMobileViewport?: boolean;
  readonly readOnly?: boolean;
  readonly settingsSupported?: boolean;
  readonly message?: string;
  readonly onOpenSettings?: (initialStatus: string) => void;
  readonly showNotice: (message: string, isError?: boolean) => void;
}): boolean {
  const blockedByViewport =
    params.isAndroidContainer === true ||
    params.isMobileViewport === true ||
    (params.isMobileViewport === undefined && shouldBlockPromptOptimizationSettingsOpen({ isAndroidContainer: params.isAndroidContainer }));
  if (!blockedByViewport && !params.readOnly && params.settingsSupported !== false && typeof params.onOpenSettings === "function") {
    params.onOpenSettings(PROMPT_OPTIMIZATION_MODEL_REQUIRED_STATUS);
    return true;
  }
  params.showNotice(params.message || "请先在 PC 端打开提示词优化设置选择会话实例和模型", true);
  return false;
}

// 按 v0.1.3 基线还原（UIP-0218 / baseline-src prompt-optimization.js:616-631）：
export function parsePromptOptimizationDefaults(raw: unknown): PromptOptimizationDefaultsSnapshot | null {
  const rec = asOptRecord(raw);
  const defaults = asOptRecord(rec?.defaults);
  const prompts = asOptRecord(defaults?.prompts);
  if (!defaults || !prompts) return null;
  const concise = typeof prompts.concise === "string" ? prompts.concise : "";
  const structured = typeof prompts.structured === "string" ? prompts.structured : "";
  const coding = typeof prompts.coding === "string" ? prompts.coding : "";
  if (!concise && !structured && !coding) return null;
  const styleRaw = readOptNonEmpty(defaults.style);
  const style: PromptOptimizationStyle = styleRaw === "structured" || styleRaw === "coding" ? styleRaw : "concise";
  return {
    instanceId: readOptNonEmpty(defaults.instanceId) ?? DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
    model: typeof defaults.model === "string" ? defaults.model : "",
    reasoningEffort: readOptNonEmpty(defaults.reasoningEffort) ?? "medium",
    style,
    includeRecentContext: Boolean(defaults.includeRecentContext),
    prompts: { concise, structured, coding },
  };
}

// 按 v0.1.3 基线还原（UIP-0218 / baseline-src prompt-optimization.js:83-103）：
export function mergePromptOptimizationConfig(
  defaults: PromptOptimizationDefaultsSnapshot | null | undefined,
  stored: unknown,
): PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates; readonly systemPrompt: string } {
  const src = asOptRecord(stored) ?? {};
  const defPrompts = defaults?.prompts;
  const srcPrompts = asOptRecord(src.prompts) ?? {};
  const styleRaw = readOptNonEmpty(src.style) ?? defaults?.style ?? "concise";
  const style: PromptOptimizationStyle = styleRaw === "structured" || styleRaw === "coding" ? styleRaw : "concise";
  const prompts: PromptOptimizationPromptTemplates = {
    concise: readOptNonEmpty(srcPrompts.concise) ?? defPrompts?.concise ?? "",
    structured: readOptNonEmpty(srcPrompts.structured) ?? defPrompts?.structured ?? "",
    coding: readOptNonEmpty(srcPrompts.coding) ?? defPrompts?.coding ?? "",
  };
  return {
    instanceId: readOptNonEmpty(src.instanceId) ?? defaults?.instanceId ?? DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID,
    model: typeof src.model === "string" ? src.model : (defaults?.model ?? ""),
    reasoningEffort: readOptNonEmpty(src.reasoningEffort) ?? defaults?.reasoningEffort ?? "medium",
    style,
    includeRecentContext: typeof src.includeRecentContext === "boolean" ? src.includeRecentContext : Boolean(defaults?.includeRecentContext),
    prompts,
    systemPrompt: prompts[style],
  };
}

// 按 v0.1.3 基线还原（UIP-0218 / crates/elves-harness/src/prompt_optimization/mod.rs:97-106）：
export function buildPromptOptimizationSavePayload(
  draft: PromptOptimizationSettingsWithTemplates,
  fallback: PromptOptimizationSettingsWithTemplates & { readonly prompts: PromptOptimizationPromptTemplates },
): Record<string, unknown> {
  const style: PromptOptimizationStyle = draft.style === "structured" || draft.style === "coding" ? draft.style : "concise";
  const activePrompt =
    typeof draft.prompts?.[style] === "string" ? draft.prompts[style] : typeof draft.systemPrompt === "string" ? draft.systemPrompt : fallback.prompts[style];
  const prompts: PromptOptimizationPromptTemplates = {
    concise: style === "concise" ? activePrompt : (draft.prompts?.concise ?? fallback.prompts.concise),
    structured: style === "structured" ? activePrompt : (draft.prompts?.structured ?? fallback.prompts.structured),
    coding: style === "coding" ? activePrompt : (draft.prompts?.coding ?? fallback.prompts.coding),
  };
  return {
    instanceId: (draft.instanceId || fallback.instanceId || DEFAULT_PROMPT_OPTIMIZATION_INSTANCE_ID).trim(),
    model: (draft.model ?? "").trim(),
    reasoningEffort: (draft.reasoningEffort || fallback.reasoningEffort || "medium").trim().toLowerCase(),
    style,
    includeRecentContext: Boolean(draft.includeRecentContext),
    prompts,
  };
}
