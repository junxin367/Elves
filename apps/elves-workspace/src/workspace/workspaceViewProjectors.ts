// Elves 工作区根视图纯数据投影与只读加载器工厂（零 React 组件依赖）：
// 负责将 stores 原始状态投影为 ConversationPane / WorkspaceSidebar 数据结构，并提供 ReaderTabLoaders 装配。

import {
  anyBackendConnected as protocolAnyBackendConnected,
  approvalsAllowed as protocolApprovalsAllowed,
  backendAvailableFor as protocolBackendAvailableFor,
  backendConnected as protocolBackendConnected,
  conversationBackend as protocolConversationBackend,
  isTransportConnected as protocolIsTransportConnected,
} from "../protocol/session/capabilities";
import type {
  PendingReceiptEntry,
  ReceiptApprovalEntry,
  ReceiptQuestionEntry,
  SidebarState,
  ThreadQueueMessage,
  ThreadTurnItem,
  ThreadTurnRecord,
} from "../stores";
import type {
  ActivityStepItem,
  ActivityStepStatus,
  ApprovalRequestItem,
  ComposerAttachmentRef,
  ConversationBackend,
  ElicitationRequestItem,
  FileMentionChip,
  InlineQuoteChip,
  NewChatProjectOption,
  PendingReceiptItem,
  QuestionRequestItem,
  QueuedMessageItem,
  SkillChip,
  TopQuoteCard,
  TranscriptItem,
  TranscriptMediaAsset,
} from "./conversation/index";
import type { ReaderScopedLoadContext, ReaderTabLoaders } from "./reader/index";
import { useReaderStore } from "./reader/readerStore";
import type { QuestionAnswerMap } from "./runtime/approvalController";
import type { ComposerDraftPayload } from "./runtime/composerController";
import type { ReaderController } from "./runtime/readerController";
import type { DesktopPreviewTarget } from "./runtime/useWorkspaceRuntime";
import type { SidebarProjectEntry, SidebarThreadEntry } from "./shell/index";

export const EMPTY_COMPOSER_DRAFT: ComposerDraftPayload = {
  text: "",
  fileMentions: [],
  skills: [],
  inlineQuotes: [],
  quotes: [],
  attachments: [],
  goalMode: false,
  scheduledAtMs: null,
};

export const readNonEmptyString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export function inferConversationBackend(raw?: string | null, threadId?: string | null): ConversationBackend {
  if (raw === "claude" || raw === "antigravity" || raw === "codex") return raw;
  if (threadId && /^claude[-:]/i.test(threadId)) return "claude";
  if (threadId && /^(?:antigravity|agy)[-:]/i.test(threadId)) return "antigravity";
  return "codex";
}

function readItemText(item: ThreadTurnItem): string {
  const direct = readNonEmptyString(item.text) ?? readNonEmptyString(item.prompt) ?? readNonEmptyString(item.message);
  if (direct || !Array.isArray(item.content)) return direct ?? "";
  const parts = item.content.map(part => (typeof part === "string" ? part : (readNonEmptyString((part as { text?: unknown } | null)?.text) ?? "")));
  return parts.filter(Boolean).join("\n");
}

function normalizeActivityStatus(rawStatus: unknown): ActivityStepStatus {
  if (rawStatus === "inProgress" || rawStatus === "running") return "running";
  if (rawStatus === "failed" || rawStatus === "error") return "failed";
  if (rawStatus === "interrupted" || rawStatus === "cancelled") return "interrupted";
  if (rawStatus === "completed" || rawStatus === "done") return "completed";
  return "completed";
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) out.push(entry);
    else if (entry && typeof entry === "object") {
      const txt = readNonEmptyString((entry as { text?: unknown }).text);
      if (txt) out.push(txt);
    }
  }
  return out;
}

function projectUserMedia(raw: ThreadTurnItem): TranscriptMediaAsset[] {
  const rec = raw as Record<string, unknown>;
  const media: TranscriptMediaAsset[] = [];
  const remoteImages = Array.isArray(rec.remoteImages) ? rec.remoteImages : Array.isArray(rec.images) ? rec.images : [];
  for (let i = 0; i < remoteImages.length; i++) {
    const img = remoteImages[i] as Record<string, unknown> | null;
    if (!img || typeof img !== "object") continue;
    const url = readNonEmptyString(img.url) ?? readNonEmptyString(img.dataUrl) ?? readNonEmptyString(img.src);
    if (!url) continue;
    media.push({
      id: readNonEmptyString(img.id) ?? readNonEmptyString(img.source) ?? `${raw.id}-img-${i}`,
      kind: "image",
      url,
      alt: readNonEmptyString(img.name) ?? readNonEmptyString(img.alt) ?? "图片附件",
      mime: readNonEmptyString(img.mime),
    });
  }
  const remoteVideos = Array.isArray(rec.remoteVideos) ? rec.remoteVideos : [];
  for (let i = 0; i < remoteVideos.length; i++) {
    const vid = remoteVideos[i] as Record<string, unknown> | null;
    if (!vid || typeof vid !== "object") continue;
    const url = readNonEmptyString(vid.url) ?? readNonEmptyString(vid.src);
    if (!url) continue;
    media.push({
      id: readNonEmptyString(vid.id) ?? readNonEmptyString(vid.source) ?? `${raw.id}-vid-${i}`,
      kind: "video",
      url,
      alt: readNonEmptyString(vid.name) ?? "视频附件",
      posterUrl: readNonEmptyString(vid.posterUrl),
      mime: readNonEmptyString(vid.mime),
    });
  }
  return media;
}

function projectUserFileAttachments(raw: ThreadTurnItem): ComposerAttachmentRef[] {
  const rec = raw as Record<string, unknown>;
  const list = Array.isArray(rec.fileAttachments) ? rec.fileAttachments : Array.isArray(rec.attachments) ? rec.attachments : [];
  const out: ComposerAttachmentRef[] = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i] as Record<string, unknown> | null;
    if (!entry || typeof entry !== "object") continue;
    const kind = entry.kind === "folder" || entry.isDir === true ? "folder" : "file";
    const path = readNonEmptyString(entry.path);
    const name = readNonEmptyString(entry.name) ?? (path ? path.split(/[\\/]/).at(-1) || path : "文件");
    out.push({
      id: readNonEmptyString(entry.id) ?? `${raw.id}-att-${i}`,
      kind,
      name,
      path,
      sizeBytes: typeof entry.size === "number" ? entry.size : typeof entry.sizeBytes === "number" ? entry.sizeBytes : undefined,
      mime: readNonEmptyString(entry.mime),
    });
  }
  return out;
}

function projectUserQuotes(raw: ThreadTurnItem): { quotes: TopQuoteCard[]; inlineQuotes: InlineQuoteChip[] } {
  const rec = raw as Record<string, unknown>;
  const rawList = Array.isArray(rec.quotedReferences) ? rec.quotedReferences : Array.isArray(rec.quotes) ? rec.quotes : [];
  const quotes: TopQuoteCard[] = [];
  const inlineQuotes: InlineQuoteChip[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const q = rawList[i] as Record<string, unknown> | null;
    if (!q || typeof q !== "object") continue;
    const id = readNonEmptyString(q.id) ?? `${raw.id}-quote-${i}`;
    const text = readNonEmptyString(q.text) ?? readNonEmptyString(q.preview) ?? "";
    if (q.placement === "inline") {
      inlineQuotes.push({
        id,
        kind: q.kind === "code" ? "code" : "message",
        text,
        role: readNonEmptyString(q.role),
        sourceMessageId: readNonEmptyString(q.sourceMessageId),
        sourceThreadId: readNonEmptyString(q.sourceThreadId),
        language: readNonEmptyString(q.language),
      });
      continue;
    }
    const lineStart = typeof q.lineStart === "number" ? q.lineStart : undefined;
    const lineEnd = typeof q.lineEnd === "number" ? q.lineEnd : undefined;
    const lineRange =
      readNonEmptyString(q.lineRange) ??
      (lineStart !== undefined ? (lineEnd !== undefined && lineEnd !== lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`) : undefined);
    const kind: TopQuoteCard["kind"] =
      q.kind === "diff" || q.kind === "file" || q.kind === "code" || q.kind === "doc" || q.kind === "workspaceFile" ? q.kind : "message";
    quotes.push({
      id,
      kind,
      text,
      title: readNonEmptyString(q.title),
      role: readNonEmptyString(q.role),
      sourcePath: readNonEmptyString(q.sourcePath) ?? readNonEmptyString(q.path),
      sourceMessageId: readNonEmptyString(q.sourceMessageId),
      sourceThreadId: readNonEmptyString(q.sourceThreadId),
      lineRange,
      lineStart,
      lineEnd,
      preview: readNonEmptyString(q.preview),
      language: readNonEmptyString(q.language),
    });
  }
  return { quotes, inlineQuotes };
}

function projectActivityStep(raw: ThreadTurnItem): ActivityStepItem | null {
  const rec = raw as Record<string, unknown>;
  const status = normalizeActivityStatus(raw.status);
  if (raw.type === "reasoning") {
    const summaryLines = readStringArray(rec.summary);
    const contentLines = readStringArray(rec.content);
    const title = summaryLines[0] ?? "思考过程";
    const detailParts = [...summaryLines.slice(1), ...contentLines];
    if (detailParts.length === 0 && summaryLines.length > 0) detailParts.push(summaryLines[0]!);
    return {
      id: raw.id,
      kind: "reasoning",
      title,
      status,
      detail: detailParts.join("\n\n") || readItemText(raw) || undefined,
    };
  }
  if (raw.type === "commandExecution") {
    const command = readNonEmptyString(raw.command);
    const output = readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output);
    return {
      id: raw.id,
      kind: "command",
      title: command || "执行命令",
      status,
      command,
      output,
      outputDeferred: raw.outputDeferred === true,
    };
  }
  if (raw.type === "fileChange") {
    const changes = Array.isArray(rec.changes) ? (rec.changes as Array<Record<string, unknown>>) : [];
    const paths = changes.map(c => readNonEmptyString(c?.path)).filter((p): p is string => Boolean(p));
    const diffs = changes
      .map(c => {
        const p = readNonEmptyString(c?.path) ?? "";
        const d = readNonEmptyString(c?.diff) ?? "";
        return d ? `\`\`\`diff\n--- ${p}\n${d}\n\`\`\`` : p;
      })
      .filter(Boolean);
    return {
      id: raw.id,
      kind: "fileChange",
      title: paths.length > 0 ? `文件变更 · ${paths.join(", ")}` : "文件变更",
      status,
      detail: diffs.join("\n\n") || undefined,
    };
  }
  if (raw.type === "mcpToolCall" || raw.type === "toolCall" || raw.type === "webSearch") {
    const server = readNonEmptyString(rec.server);
    const tool = readNonEmptyString(rec.tool) ?? readNonEmptyString(raw.toolName);
    const title = [server, tool].filter(Boolean).join(" / ") || readNonEmptyString(rec.query) || raw.type;
    const resultObj = rec.result as Record<string, unknown> | undefined;
    const resultText =
      readNonEmptyString(raw.aggregatedOutput) ??
      readNonEmptyString(raw.output) ??
      readStringArray(resultObj?.content).join("\n") ??
      readNonEmptyString(rec.error);
    const errMsg =
      typeof rec.error === "object" && rec.error ? readNonEmptyString((rec.error as Record<string, unknown>).message) : readNonEmptyString(rec.error);
    return {
      id: raw.id,
      kind: raw.type === "webSearch" ? "webSearch" : "tool",
      title,
      status,
      command: readNonEmptyString(raw.command),
      output: resultText || errMsg || undefined,
      outputDeferred: raw.outputDeferred === true,
    };
  }
  return null;
}

export function projectTurnsToTranscript(turns: readonly ThreadTurnRecord[] | undefined): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (const turn of turns ?? []) {
    let pendingSteps: ActivityStepItem[] = [];
    let pendingGroupIndex = 0;
    const flushPendingSteps = () => {
      if (pendingSteps.length === 0) return;
      const steps = pendingSteps;
      pendingSteps = [];
      pendingGroupIndex += 1;
      const running = steps.some(step => step.status === "running" || step.status === "inProgress");
      const groupId = `${turn.id}-activity-${pendingGroupIndex}`;
      items.push({
        id: groupId,
        role: "activity",
        text: "",
        turnId: turn.id,
        activityGroupId: groupId,
        activitySteps: steps,
        activityRunning: running,
      });
    };

    for (const raw of turn.items ?? []) {
      if (!raw || raw.remotePendingInput === true) continue;
      const step = projectActivityStep(raw);
      if (step) {
        pendingSteps.push(step);
        continue;
      }
      flushPendingSteps();

      const text = readItemText(raw);
      const base = { id: raw.id, text, turnId: turn.id };
      if (raw.type === "userMessage") {
        const media = projectUserMedia(raw);
        const attachments = projectUserFileAttachments(raw);
        const { quotes, inlineQuotes } = projectUserQuotes(raw);
        const rec = raw as Record<string, unknown>;
        const fileMentions = Array.isArray(rec.fileMentions) ? (rec.fileMentions as FileMentionChip[]) : undefined;
        const skills = Array.isArray(rec.skills) ? (rec.skills as SkillChip[]) : undefined;
        items.push({
          ...base,
          role: "user",
          nativeId: raw.id,
          sendStatus: "native_received",
          canForkTurn: true,
          ...(media.length > 0 ? { media } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(quotes.length > 0 ? { quotes } : {}),
          ...(inlineQuotes.length > 0 ? { inlineQuotes } : {}),
          ...(fileMentions && fileMentions.length > 0 ? { fileMentions } : {}),
          ...(skills && skills.length > 0 ? { skills } : {}),
        });
      } else if (raw.type === "agentMessage" || raw.type === "assistantMessage") {
        const streaming = raw.status === "inProgress" && raw.remoteItemCompleted !== true;
        items.push({ ...base, role: "assistant", nativeId: raw.id, streaming });
      } else if (raw.type === "contextCompaction") {
        items.push({ ...base, role: "compaction", compactionLabel: raw.completed ? "已压缩上下文" : "正在压缩上下文" });
      } else if (raw.type === "error") {
        items.push({ ...base, role: "error", errorMessage: text || "执行出错" });
      }
    }
    flushPendingSteps();

    if (turn.error && typeof turn.error === "object") {
      const errObj = turn.error as Record<string, unknown>;
      const msg = readNonEmptyString(errObj.message) ?? "本轮执行失败";
      const statusCode = typeof errObj.statusCode === "number" ? errObj.statusCode : undefined;
      items.push({
        id: `turn-error-${turn.id}`,
        role: "error",
        text: msg,
        turnId: turn.id,
        errorMessage: msg,
        errorPayload: { message: msg, additionalDetails: readNonEmptyString(errObj.additionalDetails), statusCode, canRetry: true },
      });
    }
  }
  return items;
}

export function projectDockEntries(approvalsRaw: readonly ReceiptApprovalEntry[], questionsRaw: readonly ReceiptQuestionEntry[]) {
  const approvals: ApprovalRequestItem[] = approvalsRaw.map(entry => {
    const p = entry.params ?? {};
    const kind: ApprovalRequestItem["kind"] =
      entry.kind === "command" || entry.kind === "file" || entry.kind === "mcp" || entry.kind === "permission" ? entry.kind : "permission";
    const title = readNonEmptyString(p.title) ?? readNonEmptyString(p.reason) ?? entry.serverName ?? "请求执行权限";
    return {
      id: entry.id,
      kind,
      status: entry.status,
      allowAlways: p.allowAlways !== false,
      title,
      description: readNonEmptyString(p.description),
      command: readNonEmptyString(p.command),
    };
  });
  const questions: QuestionRequestItem[] = [];
  const elicitations: ElicitationRequestItem[] = [];
  for (const entry of questionsRaw) {
    const p = entry.params ?? {};
    const base = {
      id: entry.id,
      title: readNonEmptyString(p.title),
      allowCancel: p.allowCancel !== false,
      allowDeny: p.allowDeny !== false,
      status: entry.status,
    };
    if (entry.isElicitation || entry.kind === "elicitation") {
      const requestedSchema = p.requestedSchema as ElicitationRequestItem["requestedSchema"];
      elicitations.push({ ...base, message: readNonEmptyString(p.message), serverName: entry.serverName ?? undefined, requestedSchema });
    } else {
      const qs = Array.isArray(p.questions) ? (p.questions as QuestionRequestItem["questions"]) : [];
      questions.push({ ...base, intro: readNonEmptyString(p.intro) ?? readNonEmptyString(p.message), questions: qs });
    }
  }
  return { approvals, questions, elicitations };
}

export function projectQueuedMessages(list: readonly ThreadQueueMessage[] | undefined): QueuedMessageItem[] {
  return (list ?? []).map((msg, idx) => ({
    id: msg.id || `queued-${idx}`,
    prompt: readNonEmptyString(msg.prompt) ?? readNonEmptyString(msg.text) ?? "",
    displayPrompt: readNonEmptyString(msg.displayPrompt),
    status: msg.status === "steering" || msg.status === "accepted" || msg.status === "failed" ? msg.status : "queued",
    canSteer: true,
    canEdit: true,
    canDelete: true,
  }));
}

export function projectPendingReceipts(pending: PendingReceiptEntry | null | undefined): PendingReceiptItem[] {
  if (pending?.state !== "unknown") return [];
  return [
    {
      id: pending.receiptId || pending.clientMessageId,
      text: pending.error || "待核对消息回执",
      status: "unknown",
      createdAtMs: pending.createdAt,
      allowGiveUp: pending.receiptMissing === true,
    },
  ];
}

export function projectSidebarData(sidebar: SidebarState | null): {
  readonly groups: SidebarProjectEntry[];
  readonly recent: SidebarThreadEntry[];
  readonly pinned: SidebarThreadEntry[];
  readonly projects: NewChatProjectOption[];
} {
  const groups: SidebarProjectEntry[] = (sidebar?.projects ?? []).map((p, idx) => ({
    id: p.id || `project-${idx}`,
    name: p.name || p.path || p.cwd || "未命名项目",
    path: p.path ?? p.cwd,
    threads: (p.threads ?? []) as SidebarThreadEntry[],
  }));
  return {
    groups,
    recent: (sidebar?.threads ?? []) as SidebarThreadEntry[],
    pinned: (sidebar?.pinned ?? []) as SidebarThreadEntry[],
    projects: groups.map(g => ({ id: g.id, name: g.name ?? g.id, path: g.path })),
  };
}

export function buildQuestionAnswerMap(
  answers: Readonly<Record<string, readonly string[]>>,
  customInputs: Readonly<Record<string, string>>,
): QuestionAnswerMap {
  return Object.fromEntries(
    Object.entries(answers).map(([id, vals]) => {
      const custom = customInputs[id]?.trim();
      return [id, { answers: custom ? [...vals, custom] : vals }];
    }),
  );
}

export function createQuoteCardFromMessage(message: TranscriptItem, selectedText: string, threadId: string | null): TopQuoteCard {
  return {
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: "message",
    text: selectedText,
    role: message.role === "user" ? "user" : "assistant",
    sourceMessageId: message.id,
    sourceThreadId: threadId ?? undefined,
  };
}

export function buildPreviewWindowTarget(
  target: { readonly kind: string; readonly path: string; readonly section?: string | null; readonly repository?: string | null },
  scope: { readonly creating: boolean; readonly selectedThreadId: string | null; readonly selectedProjectId: string | null },
): DesktopPreviewTarget {
  const scopeField =
    scope.selectedThreadId && !scope.creating ? { threadId: scope.selectedThreadId } : scope.selectedProjectId ? { projectId: scope.selectedProjectId } : {};
  return {
    kind: target.kind === "change" ? "change" : "file",
    path: target.path,
    ...scopeField,
    ...(target.section ? { section: target.section as "staged" | "unstaged" | "untracked", repository: target.repository ?? "" } : {}),
  };
}

const ctxIdentity = (ctx: ReaderScopedLoadContext) => {
  // 严格从当前标签绑定的原始 scopeKey 还原 threadId/projectId，仅在无显式 source* 时生效，绝不借用全局活动会话身份。
  const threadId = ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : undefined;
  const projectId = ctx.scopeKey.startsWith("new:") ? ctx.scopeKey.slice(4) : undefined;
  return {
    scopeKey: ctx.scopeKey,
    threadId,
    projectId,
    sourceThreadId: ctx.sourceThreadId,
    sourceProjectId: ctx.sourceProjectId,
  };
};

function requireLoaded<T>(value: T | null | undefined, message: string): T {
  if (value == null) throw new Error(message);
  return value;
}

export function createWorkspaceReaderLoaders(reader: ReaderController): ReaderTabLoaders {
  return {
    onLoadFiles: async ctx => (await reader.loadDirectory(ctxIdentity(ctx), ctx.tab.id)) ?? [],
    onLoadChanges: async ctx => (await reader.loadChanges(ctxIdentity(ctx), ctx.tab.id)) ?? { files: [] },
    onLoadFile: async ctx => {
      const res = await reader.loadFile(ctxIdentity(ctx), ctx.tab.id, ctx.path, { window: ctx.window, format: ctx.format });
      return requireLoaded(res, "无法读取文件内容");
    },
    onLoadDiff: async ctx => {
      const res = await reader.loadDiff(ctxIdentity(ctx), ctx.tab.id, { path: ctx.path, section: ctx.section, repository: ctx.repository });
      return requireLoaded(res, "无法读取文件差异");
    },
    onLoadHtmlPreview: async ctx => {
      const id = await reader.openHtmlPreviewTab(ctxIdentity(ctx), ctx.path);
      const data = id ? useReaderStore.getState().sessions[ctx.scopeKey]?.tabs.find(t => t.id === id)?.htmlPreviewData : null;
      return requireLoaded(data, "无法准备 HTML 隔离预览");
    },
    onLoadSubagents: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      const s = tid ? await reader.refreshRelatedSnapshot(tid, { scopeKey: ctx.scopeKey, signal: ctx.signal }) : null;
      return {
        threadId: tid,
        loadedAtMs: s?.loadedAtMs ?? Date.now(),
        subagents: s?.subagents ?? [],
        completedSubagents: s?.completedSubagents ?? [],
        completedSubagentCount: s?.completedSubagentCount ?? 0,
        subagentsComplete: s?.subagentsComplete ?? true,
      };
    },
  };
}

/**
 * 用户要求（独立会话窗口任务栏标题同步）：
 * 仅在独立会话窗口（isSessionWindow=true）下同步当前会话标题为「<标题> · Elves」；
 * 普通主窗口、未登录或默认占位标题时保留页面原标题。
 */
export function resolveSessionWindowDocumentTitle(input: {
  readonly isSessionWindow: boolean;
  readonly authenticated: boolean;
  readonly title: string | null | undefined;
  readonly fallbackTitle: string;
}): string {
  if (!input.isSessionWindow || !input.authenticated) return input.fallbackTitle;
  const text = String(input.title ?? "").trim();
  if (!text || text === "远程会话" || text === "会话" || text === "新建会话") return input.fallbackTitle;
  return `${text} · Elves`;
}

// ============================================================================
// W-01 / W-02：多后端独立判活、审批裁决与全局壳层动作守卫（委托 protocol/session/capabilities.ts）
// ============================================================================

export interface BackendCapabilitySessionSnapshot {
  readonly serviceConnected?: boolean | null;
  readonly allowApprovals?: boolean | null;
  readonly claudeAllowApprovals?: boolean | null;
  readonly antigravityAllowApprovals?: boolean | null;
  readonly capabilities?: {
    readonly claudeSessions?: boolean | null;
    readonly antigravitySessions?: boolean | null;
    readonly workspaceOpenIn?: boolean | null;
    readonly [key: string]: unknown;
  } | null;
}

export type BackendCapabilityTarget =
  "codex" | "claude" | "antigravity" | { readonly id?: string | null; readonly backend?: string | null } | string | null | undefined;

export interface BackendAvailabilitySnapshot {
  /** 传输层是否在线（与单个后端服务在线态解耦；未提供时回退 protocol/session/capabilities.ts）。 */
  readonly transportConnected?: boolean | null;
  /** 可选服务端 session 快照（未提供时直接读 protocol/core/state.ts 实时 session）。 */
  readonly session?: BackendCapabilitySessionSnapshot | null;
}

/**
 * 解析目标（线程对象、线程 ID 或后端名）所属后端，与 protocol/session/capabilities.ts 保持单源一致。
 */
export function resolveTargetBackend(target: BackendCapabilityTarget): ConversationBackend {
  if (target === "codex" || target === "claude" || target === "antigravity") return target;
  if (typeof target === "string") {
    const resolved = protocolConversationBackend({ id: target }, target);
    return inferConversationBackend(resolved, target);
  }
  if (target && typeof target === "object") {
    const resolved = protocolConversationBackend(target, target.id ?? "");
    return inferConversationBackend(resolved, target.id ?? undefined);
  }
  return "codex";
}

/**
 * W-01：按目标会话/后端独立判定连接可用性。
 * 当 Codex 离线但 Claude / Antigravity 在线时，Claude / Antigravity 目标会话及其右侧侧边面板必须独立可用，
 * 不被主面板选中了离线后端而连坐锁死。
 */
export function resolveBackendConnected(target: BackendCapabilityTarget, snapshot?: BackendAvailabilitySnapshot): boolean {
  if (!snapshot || (snapshot.transportConnected === undefined && snapshot.session === undefined)) {
    return Boolean(protocolBackendConnected(target ?? null));
  }
  const transportOnline = typeof snapshot.transportConnected === "boolean" ? snapshot.transportConnected : Boolean(protocolIsTransportConnected());
  if (!transportOnline) return false;
  const backend = resolveTargetBackend(target);
  if (snapshot.session !== undefined) {
    return Boolean(protocolBackendAvailableFor(backend, snapshot.session));
  }
  return Boolean(protocolBackendConnected(backend));
}

/**
 * W-01：按目标会话/后端独立判定审批与问答操作权限。
 * 主面板与右侧侧边面板跨后端双开时，审批权限严格按目标所属后端独立裁决，不得互相串用主面板权限标记。
 */
export function resolveApprovalsAllowed(target: BackendCapabilityTarget, snapshot?: { readonly session?: BackendCapabilitySessionSnapshot | null }): boolean {
  if (!snapshot || snapshot.session === undefined) {
    return Boolean(protocolApprovalsAllowed(target ?? null));
  }
  const backend = resolveTargetBackend(target);
  if (backend === "claude") return snapshot.session?.claudeAllowApprovals === true;
  if (backend === "antigravity") return snapshot.session?.antigravityAllowApprovals === true;
  return snapshot.session?.allowApprovals === true;
}

/**
 * W-02：判定任意已启用后端是否在线（用于全局「新建会话」按钮与侧栏行菜单触发器守卫）。
 */
export function resolveAnyBackendConnected(snapshot?: BackendAvailabilitySnapshot): boolean {
  if (!snapshot || (snapshot.transportConnected === undefined && snapshot.session === undefined)) {
    return Boolean(protocolAnyBackendConnected());
  }
  const transportOnline = typeof snapshot.transportConnected === "boolean" ? snapshot.transportConnected : Boolean(protocolIsTransportConnected());
  if (!transportOnline) return false;
  if (snapshot.session !== undefined) {
    return (
      Boolean(protocolBackendAvailableFor("codex", snapshot.session)) ||
      Boolean(protocolBackendAvailableFor("claude", snapshot.session)) ||
      Boolean(protocolBackendAvailableFor("antigravity", snapshot.session))
    );
  }
  return Boolean(protocolAnyBackendConnected());
}

export interface GlobalShellActionGuardsInput extends BackendAvailabilitySnapshot {
  /** 全局只读访问权限（session.access === "readOnly"）；注意：不得传入主会话局部只读态。 */
  readonly globalReadOnly?: boolean;
  /** 侧栏结构写操作（批量清除/移出/排序提交等）是否正在进行中。 */
  readonly sidebarBusy?: boolean;
}

export interface GlobalShellActionGuards {
  /** 任意后端在线（W-02）。 */
  readonly anyBackendOnline: boolean;
  /** 是否允许发起新建会话：仅受 globalReadOnly 与 anyBackendOnline 约束，不被主会话局部只读连坐禁用。 */
  readonly canCreateNewThread: boolean;
  /** 是否允许展开侧栏行菜单按钮：受 globalReadOnly、sidebarBusy 与 anyBackendOnline 约束，不被主会话局部只读连坐禁用。 */
  readonly canOpenSidebarRowMenu: boolean;
  /** 判定单条目标会话是否允许执行后端写操作（按目标所属后端独立判活，W-01）。 */
  readonly canMutateThread: (target: BackendCapabilityTarget) => boolean;
}

/**
 * W-01 / W-02 壳层与侧栏全局动作守卫投影。
 */
export function resolveGlobalShellActionGuards(input: GlobalShellActionGuardsInput): GlobalShellActionGuards {
  const anyBackendOnline = resolveAnyBackendConnected(input);
  const globalReadOnly = input.globalReadOnly === true;
  const sidebarBusy = input.sidebarBusy === true;
  return {
    anyBackendOnline,
    canCreateNewThread: !globalReadOnly && anyBackendOnline,
    canOpenSidebarRowMenu: !globalReadOnly && !sidebarBusy && anyBackendOnline,
    canMutateThread: target => !globalReadOnly && resolveBackendConnected(target, input),
  };
}

// ============================================================================
// Claude 终端回退与目标原生提示、共享实例设置与关联视图约束投影
// （对齐 assets/harness/features/{claude-notices.js,session/instance-catalog.js,session/related.js,session/lifecycle.js}）
// ============================================================================

export interface ClaudeNativeNoticeProjection {
  /** 是否展示原版终端打开回退菜单（/rewind）的排队提示。 */
  readonly showRewindNotice: boolean;
  readonly rewindNoticeText: string;
  /** 目标暂停/结束的原生原因折叠说明（去除与顶部目标栏/回执横幅重复的 nativeCommands(goal) 提示）。 */
  readonly goalPauseReason: string | null;
}

export function projectClaudeNativeNotices(input: {
  readonly rewindMenuOpen?: boolean;
  readonly goalStoppedReason?: string | null;
}): ClaudeNativeNoticeProjection {
  // 用户要求网页能看出原版终端打开了回退菜单（/rewind，2.1.323 实测）：
  // 菜单打开期间网页消息只进入原生队列，终端完成或取消回退后才执行；终端确认回退时，这些消息接在回退点之后执行。
  // 用户要求（2026-12-07）：去除输入区与顶部目标栏/回执横幅重复的 nativeCommands(goal) 提示；
  // 后台任务已收口至会话菜单，压缩异常统一走 renderCompactionBanner；此处仅保留目标暂停/结束的原生原因折叠说明。
  const showRewindNotice = input.rewindMenuOpen === true;
  const goalPauseReason = readNonEmptyString(input.goalStoppedReason) ?? null;
  return {
    showRewindNotice,
    rewindNoticeText: showRewindNotice ? "原版终端正在回退菜单（/rewind）中：此时发送的消息将进入原生队列，待终端完成或取消回退后再执行。" : "",
    goalPauseReason,
  };
}

/**
 * 共享实例展示配置投影规范（session/instance-catalog.js & session/lifecycle.js OPT-001）：
 * 用户要求实例显示设置跨端共享；只改显示入口，不停止任一实例的原生任务。
 * 用户要求设置内实例开关行使用非交互 div 容器，避免点击实例名称或路径误切开关。
 * 用户要求（OPT-001）：重启后首次使用非本机 Codex 实例（如 Claude / Antigravity）也应直接命中历史缓存；
 * 共享设置拿到已启用实例开关后，静默把各启用实例的持久化模型目录预热进内存热缓存（不发网络、不阻塞首屏）。
 * 用户要求首次进入及上次停在新建时立即可编辑；侧栏读取不能阻塞新建页，已有会话仍先恢复缓存和原会话身份，不在后台刷新结束后覆盖用户的新选择。
 */
export function resolveEnabledInstancePrewarmIds(instances: readonly { readonly id: string; readonly enabled?: boolean }[]): string[] {
  return instances.filter(item => item.enabled !== false && Boolean(item.id)).map(item => item.id);
}

/**
 * 关联会话（侧边会话 / 只读子智能体）展示与生命周期策略常量（session/related.js）：
 * - 用户要求关联整页、手机新建侧边等待页及文件/变更/后台任务/子智能体列表整页覆盖期间冻结主会话菜单，返回时直接露出原菜单；退出快照移走前保持下层不可交互。PC 右侧标签不切换主会话视图，因此不会覆盖外层菜单。
 * - 用户要求其他 Codex 持有时隐藏原编辑器，保留节点与草稿；解除占用后沿用原输入内容。
 * - 用户要求 Codex 仅保留服务模式；关联会话统一每 2 秒只读补齐，隐藏或离页时停止，不恢复执行。
 * - 用户要求 PC 子会话也进入侧边标签；原生只读规则和手机/Android 整页导航保留，不改变主会话选中状态。
 * - 用户要求关闭持久侧边只卸载标签，关联列表和历史仍可重开；临时侧边继续终态释放。
 */
export const RELATED_SESSION_POLL_INTERVAL_MS = 2000;

export function resolveRelatedClosePolicy(ephemeral: boolean | undefined): "dispose-ephemeral" | "unmount-tab-only" {
  return ephemeral === true ? "dispose-ephemeral" : "unmount-tab-only";
}
