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
  MessageQuoteSelectionPayload,
  NewChatProjectOption,
  PendingReceiptItem,
  QueueDisplayItem,
  QuestionFieldItem,
  QuestionRequestItem,
  SkillChip,
  TopQuoteCard,
  TranscriptEditedFileEntry,
  TranscriptItem,
  TranscriptMediaAsset,
  TranscriptSubagentInfo,
  TurnPlanStep,
  TurnPlanStepStatus,
} from "./conversation/index";
import type { ReaderBackgroundTaskItem, ReaderScopedLoadContext, ReaderTabLoaders, ReaderTaskRecordsSnapshot } from "./reader/index";
import { useReaderStore } from "./reader/readerStore";
import type { QuestionAnswerMap } from "./runtime/approvalController";
import type { ComposerDraftPayload } from "./runtime/composerController";
import type { ReaderController } from "./runtime/readerController";
import type { RuntimeTransport } from "./runtime/runtimeTransport";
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
      source: readNonEmptyString(img.source),
      name: readNonEmptyString(img.name),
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
      // V-01：服务端下发封面字段为 poster，兼容回退 posterUrl
      posterUrl: readNonEmptyString(vid.poster) ?? readNonEmptyString(vid.posterUrl),
      mime: readNonEmptyString(vid.mime),
      source: readNonEmptyString(vid.source),
      name: readNonEmptyString(vid.name),
    });
  }
  return media;
}

function readRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
}

function countDiffLineStats(diff: string | undefined): { additions: number; deletions: number } | null {
  if (!diff) return null;
  const lines = diff.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  let additions = 0;
  let deletions = 0;
  let hasHunk = false;
  let inHunk = false;
  let oldExpected = 0;
  let newExpected = 0;
  let oldSeen = 0;
  let newSeen = 0;
  const finishHunk = () => {
    if (!inHunk) return true;
    const valid = oldSeen === oldExpected && newSeen === newExpected;
    inHunk = false;
    return valid;
  };
  for (const line of lines) {
    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      if (!finishHunk()) return null;
      hasHunk = true;
      inHunk = true;
      oldExpected = hunkMatch[2] == null ? 1 : Number(hunkMatch[2]);
      newExpected = hunkMatch[4] == null ? 1 : Number(hunkMatch[4]);
      oldSeen = 0;
      newSeen = 0;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("\\")) continue;
    if (line.startsWith(" ")) {
      oldSeen += 1;
      newSeen += 1;
    } else if (line.startsWith("+")) {
      newSeen += 1;
      additions += 1;
    } else if (line.startsWith("-")) {
      oldSeen += 1;
      deletions += 1;
    } else if (oldSeen === oldExpected && newSeen === newExpected) {
      inHunk = false;
    } else {
      return null;
    }
  }
  if (!finishHunk()) return null;
  return hasHunk ? { additions, deletions } : null;
}

function resolveProjectedMessageSentAtMs(raw: ThreadTurnItem): number | undefined {
  const rec = raw as Record<string, unknown>;
  const metadata = rec.messageMetadata && typeof rec.messageMetadata === "object" ? (rec.messageMetadata as Record<string, unknown>) : null;
  const candidate = rec.sentAtMs ?? metadata?.sentAtMs ?? rec.createdAtMs ?? metadata?.createdAtMs;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
}

function normalizeEditedFileKind(raw: unknown): TranscriptEditedFileEntry["kind"] {
  const kind = typeof raw === "string" ? raw : typeof raw === "object" && raw ? readNonEmptyString((raw as Record<string, unknown>).type) : undefined;
  if (kind === "add" || kind === "create" || kind === "created") return "add";
  if (kind === "delete" || kind === "remove" || kind === "deleted") return "delete";
  if (kind === "rename" || kind === "move" || kind === "renamed") return "rename";
  return "update";
}

function collectTurnFileChanges(
  raw: ThreadTurnItem,
  target: Map<
    string,
    {
      path: string;
      kind: TranscriptEditedFileEntry["kind"];
      additions?: number;
      deletions?: number;
      statsValid: boolean;
      diffs: string[];
      records: Array<{ readonly kind?: string; readonly diff?: string }>;
    }
  >,
) {
  const rec = raw as Record<string, unknown>;
  const changes = readRecordArray(rec.changes);
  for (const change of changes) {
    const filePath = readNonEmptyString(change.path);
    if (!filePath) continue;
    const kind = normalizeEditedFileKind(change.kind);
    const diff = readNonEmptyString(change.diff);
    const diffStats = countDiffLineStats(diff);
    const hasExplicitStats = typeof change.additions === "number" && typeof change.deletions === "number";
    const statsValid = hasExplicitStats || diffStats !== null;
    const additions = hasExplicitStats ? (change.additions as number) : diffStats?.additions;
    const deletions = hasExplicitStats ? (change.deletions as number) : diffStats?.deletions;
    const existing = target.get(filePath);
    if (existing) {
      if (existing.statsValid && statsValid && typeof additions === "number" && typeof deletions === "number") {
        existing.additions = (existing.additions ?? 0) + additions;
        existing.deletions = (existing.deletions ?? 0) + deletions;
      } else {
        existing.statsValid = false;
        existing.additions = undefined;
        existing.deletions = undefined;
      }
      if (diff) existing.diffs.push(diff);
      existing.records.push({ kind, diff });
    } else {
      target.set(filePath, {
        path: filePath,
        kind,
        additions: statsValid ? additions : undefined,
        deletions: statsValid ? deletions : undefined,
        statsValid,
        diffs: diff ? [diff] : [],
        records: [{ kind, diff }],
      });
    }
  }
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
  const durationMs = typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) ? rec.durationMs : undefined;
  if (raw.type === "reasoning") {
    const summaryLines = readStringArray(rec.summary);
    const contentLines = readStringArray(rec.content);
    const detailParts = [...summaryLines, ...contentLines];
    return {
      id: raw.id,
      kind: "reasoning",
      title: status === "running" ? "正在思考" : "已完成思考",
      status,
      durationMs,
      detail: detailParts.join("\n\n") || readItemText(raw) || undefined,
    };
  }
  if (raw.type === "commandExecution") {
    const command = readNonEmptyString(raw.command);
    const output = readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output);
    const exitCode = typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode) ? rec.exitCode : undefined;
    return {
      id: raw.id,
      kind: "command",
      title: command || "执行命令",
      status,
      durationMs,
      command,
      output,
      exitCode,
      outputDeferred: raw.outputDeferred === true,
      outputPreview: readNonEmptyString(rec.outputPreview),
      deferredByteLen: typeof rec.deferredByteLen === "number" ? rec.deferredByteLen : undefined,
      backgroundStatus: readNonEmptyString(rec.backgroundStatus),
    };
  }
  if (raw.type === "fileChange") {
    const changes = readRecordArray(rec.changes);
    const paths = changes.map(c => readNonEmptyString(c.path)).filter((p): p is string => Boolean(p));
    const diffs = changes
      .map(c => {
        const p = readNonEmptyString(c.path) ?? "";
        const d = readNonEmptyString(c.diff) ?? "";
        return d ? `\`\`\`diff\n--- ${p}\n${d}\n\`\`\`` : p;
      })
      .filter(Boolean);
    return {
      id: raw.id,
      kind: "fileChange",
      title: paths.length > 0 ? `文件变更 · ${paths.join(", ")}` : "文件变更",
      status,
      durationMs,
      paths,
      detail: diffs.join("\n\n") || undefined,
    };
  }
  if (raw.type === "imageView") {
    const remoteImages = readRecordArray(rec.remoteImages);
    const imagePaths = [
      ...readStringArray(rec.paths),
      ...readStringArray(rec.imagePaths),
      ...(readNonEmptyString(rec.path) ? [readNonEmptyString(rec.path)!] : []),
    ];
    return {
      id: raw.id,
      kind: "imageView",
      title: "查看图像",
      status,
      durationMs,
      imagePaths: imagePaths.length > 0 ? imagePaths : undefined,
      remoteImages: remoteImages.length > 0 ? remoteImages : undefined,
      imageUrl: readNonEmptyString(rec.url) ?? readNonEmptyString(rec.imageUrl),
      source: readNonEmptyString(rec.source),
    };
  }
  if (raw.type === "dynamicToolCall") {
    const tool = readNonEmptyString(rec.tool) ?? readNonEmptyString(raw.toolName) ?? "动态工具";
    const argsRaw = rec.arguments;
    const argumentsText = typeof argsRaw === "string" ? argsRaw : argsRaw && typeof argsRaw === "object" ? JSON.stringify(argsRaw, null, 2) : undefined;
    const contentItems = Array.isArray(rec.contentItems) ? readStringArray(rec.contentItems) : [];
    const output = readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output) ?? (contentItems.join("\n") || undefined);
    const errMsg =
      typeof rec.error === "object" && rec.error ? readNonEmptyString((rec.error as Record<string, unknown>).message) : readNonEmptyString(rec.error);
    return {
      id: raw.id,
      kind: "dynamicToolCall",
      title: tool,
      status,
      durationMs,
      tool,
      argumentsText,
      output,
      error: errMsg,
      outputDeferred: raw.outputDeferred === true,
    };
  }
  if (raw.type === "mcpToolCall" || raw.type === "toolCall" || raw.type === "webSearch") {
    const server = readNonEmptyString(rec.server);
    const tool = readNonEmptyString(rec.tool) ?? readNonEmptyString(raw.toolName);
    const actionObj = rec.action && typeof rec.action === "object" ? (rec.action as Record<string, unknown>) : undefined;
    const searchQuery = readNonEmptyString(actionObj?.query) ?? readNonEmptyString(rec.query);
    const title = raw.type === "webSearch" ? searchQuery || "网页搜索" : [server, tool].filter(Boolean).join(" · ") || searchQuery || raw.type;
    const resultObj = rec.result as Record<string, unknown> | undefined;
    const resultText =
      readNonEmptyString(raw.aggregatedOutput) ??
      readNonEmptyString(raw.output) ??
      readStringArray(resultObj?.content).join("\n") ??
      readNonEmptyString(rec.error);
    const errMsg =
      typeof rec.error === "object" && rec.error ? readNonEmptyString((rec.error as Record<string, unknown>).message) : readNonEmptyString(rec.error);
    const argsRaw = rec.arguments;
    const argumentsText = typeof argsRaw === "string" ? argsRaw : argsRaw && typeof argsRaw === "object" ? JSON.stringify(argsRaw, null, 2) : undefined;
    return {
      id: raw.id,
      kind: raw.type === "webSearch" ? "webSearch" : "tool",
      title,
      status,
      durationMs,
      server,
      tool,
      query: searchQuery,
      action: searchQuery ? { query: searchQuery } : undefined,
      argumentsText,
      command: readNonEmptyString(raw.command),
      output: resultText || errMsg || undefined,
      error: errMsg,
      outputDeferred: raw.outputDeferred === true,
    };
  }
  return null;
}

/** 对齐 6072e9be6:features/messages/subagents.js，识别并投影主会话流中的子代理条目。 */
function normalizeSubagentToken(value: unknown): string {
  return String(value ?? "")
    .replace(/([a-z\d])([A-Z])/gu, "$1_$2")
    .replace(/[\s-]+/gu, "_")
    .toLowerCase();
}

function projectSubagentInfo(raw: ThreadTurnItem): TranscriptSubagentInfo | null {
  const token = normalizeSubagentToken(raw.type);
  if (token !== "sub_agent_activity" && token !== "collab_agent_tool_call" && token !== "multi_agent_action") {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const receiverIds = Array.isArray(rec.receiverThreadIds) ? rec.receiverThreadIds : Array.isArray(rec.receiver_thread_ids) ? rec.receiver_thread_ids : [];
  const subagentId = readNonEmptyString(rec.agentThreadId) ?? readNonEmptyString(rec.agent_thread_id) ?? readNonEmptyString(receiverIds[0]) ?? raw.id;
  const agentPathLast = readNonEmptyString(rec.agentPath ?? rec.agent_path)
    ?.split("/")
    .map(part => part.trim())
    .filter(part => part && part !== "root")
    .at(-1)
    ?.replace(/[_-]+/gu, " ");
  const name =
    readNonEmptyString(rec.displayName) ??
    (agentPathLast ? (agentPathLast[0] ?? "").toLocaleUpperCase() + agentPathLast.slice(1).toLocaleLowerCase() : undefined) ??
    readNonEmptyString(rec.agentNickname) ??
    "子代理";
  const displayToken = normalizeSubagentToken(rec.displayStatus ?? rec.kind ?? raw.status);
  const statusMap: Record<string, { readonly status: TranscriptSubagentInfo["status"]; readonly label: string; readonly running: boolean }> = {
    active: { status: "active", label: "开始工作", running: true },
    started: { status: "active", label: "开始工作", running: true },
    running: { status: "active", label: "执行中", running: true },
    in_progress: { status: "active", label: "执行中", running: true },
    updated: { status: "updated", label: "已更新", running: false },
    interacted: { status: "updated", label: "已更新", running: false },
    interrupted: { status: "interrupted", label: "已中断", running: false },
    completed: { status: "completed", label: "已完成", running: false },
    closed: { status: "closed", label: "已关闭", running: false },
    failed: { status: "failed", label: "执行失败", running: false },
    errored: { status: "failed", label: "执行失败", running: false },
    error: { status: "failed", label: "执行失败", running: false },
    not_found: { status: "failed", label: "执行失败", running: false },
  };
  const resolved = statusMap[displayToken] ?? { status: "unknown" as const, label: "状态未知", running: false };
  return {
    subagentId,
    name,
    status: resolved.status,
    statusLabel: resolved.label,
    running: resolved.running,
  };
}

export interface ProjectTurnsOptions {
  readonly backend?: ConversationBackend;
  readonly sessionPlan?: readonly unknown[] | null;
}

/** 归一化三端计划步骤：兼容 Codex / Claude / Antigravity 全部 5 种状态与字段别名。 */
export function normalizeTurnPlanSteps(raw: unknown): TurnPlanStep[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const steps: TurnPlanStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const rawStepText = readNonEmptyString(rec.step) ?? readNonEmptyString(rec.content) ?? readNonEmptyString(rec.title);
    const stepText = rawStepText?.trim();
    if (!stepText) continue;
    const rawStatus = typeof rec.status === "string" ? rec.status.trim() : "";
    let status: TurnPlanStepStatus = "pending";
    if (rawStatus === "completed" || rawStatus === "done") status = "completed";
    else if (rawStatus === "inProgress" || rawStatus === "in_progress") status = "inProgress";
    else if (rawStatus === "cancelled" || rawStatus === "canceled" || rawStatus === "skipped") status = "cancelled";
    else if (rawStatus === "failed") status = "failed";
    steps.push({ step: stepText, status });
  }
  return steps;
}

export function projectTurnsToTranscript(turns: readonly ThreadTurnRecord[] | undefined, options?: ProjectTurnsOptions): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const turnList = turns ?? [];
  const isClaudeSession = options?.backend === "claude";
  // 仅 Claude 维护会话级最新清单，挂在最后一个真实轮次尾部；旧轮次 plan 保留在数据中不重复渲染。
  let lastRealTurnIndex = turnList.length - 1;
  for (let i = turnList.length - 1; i >= 0; i -= 1) {
    const candidate = turnList[i];
    if (candidate && candidate.pendingUserMessageAdmission !== true) {
      lastRealTurnIndex = i;
      break;
    }
  }
  for (let turnIndex = 0; turnIndex < turnList.length; turnIndex += 1) {
    const turn = turnList[turnIndex]!;
    let pendingSteps: ActivityStepItem[] = [];
    let pendingGroupIndex = 0;
    const turnEditedFiles = new Map<
      string,
      {
        path: string;
        kind: TranscriptEditedFileEntry["kind"];
        additions?: number;
        deletions?: number;
        statsValid: boolean;
        diffs: string[];
        records: Array<{ readonly kind?: string; readonly diff?: string }>;
      }
    >();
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
      if (raw.type === "fileChange") collectTurnFileChanges(raw, turnEditedFiles);
      const step = projectActivityStep(raw);
      if (step) {
        pendingSteps.push(step);
        continue;
      }
      flushPendingSteps();

      const text = readItemText(raw);
      const createdAtMs = resolveProjectedMessageSentAtMs(raw);
      const base = { id: raw.id, text, turnId: turn.id, ...(createdAtMs !== undefined ? { createdAtMs } : {}) };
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
        const rec = raw as Record<string, unknown>;
        const remoteImages = readRecordArray(rec.remoteImages);
        const remoteVideos = readRecordArray(rec.remoteVideos);
        items.push({
          ...base,
          role: "assistant",
          nativeId: raw.id,
          streaming,
          // I-07 / V-04：透传助手正文远程图片与视频映射，避免 Markdown 内联图退化为文字占位
          ...(remoteImages.length > 0 ? { remoteImages } : {}),
          ...(remoteVideos.length > 0 ? { remoteVideos } : {}),
        });
      } else if (raw.type === "contextCompaction") {
        items.push({ ...base, role: "compaction", compactionLabel: raw.completed ? "已压缩上下文" : "正在压缩上下文" });
      } else if (raw.type === "error") {
        items.push({ ...base, role: "error", errorMessage: text || "执行出错" });
      } else {
        const subagent = projectSubagentInfo(raw);
        if (subagent) {
          items.push({ ...base, role: "subagent", subagent });
        }
      }
    }
    flushPendingSteps();

    // 对齐 6072e9be6 features/messages/edited-files.js：整轮末尾聚合展示「已编辑 N 个文件」卡片
    if (turnEditedFiles.size > 0) {
      const editedFiles: TranscriptEditedFileEntry[] = [...turnEditedFiles.values()].map(entry => ({
        path: entry.path,
        displayPath: entry.path,
        kind: entry.kind,
        additions: entry.additions,
        deletions: entry.deletions,
        diff: entry.diffs.join("\n") || undefined,
        records: entry.records,
      }));
      items.push({
        id: `${turn.id}-edited-files`,
        role: "edited_files",
        kind: "editedFilesSummary",
        turnId: turn.id,
        text: "",
        editedFiles,
        editedFilesIncomplete: false,
      });
    }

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

    // 用户要求（OPT-034 & product-behavior.md 会话任务清单恢复）：
    // Codex 与 Antigravity 按轮次渲染各自 turn.plan；Claude 仅在最新真实轮次尾部展示会话级最新清单（优先 sessionPlan，明确空数组表示清空）。
    const rawPlan = isClaudeSession
      ? turnIndex === lastRealTurnIndex
        ? Array.isArray(options?.sessionPlan)
          ? options.sessionPlan
          : turn.plan
        : null
      : turn.plan;
    const planSteps = normalizeTurnPlanSteps(rawPlan);
    if (planSteps.length > 0) {
      items.push({
        id: `${turn.id}-turn-plan`,
        role: "turn_plan",
        turnId: turn.id,
        text: "",
        turnPlan: planSteps,
        turnPlanKey: isClaudeSession ? "claude-session" : turn.id,
      });
    }
  }
  return items;
}

export function projectDockEntries(approvalsRaw: readonly ReceiptApprovalEntry[], questionsRaw: readonly ReceiptQuestionEntry[]) {
  type TaggedEntry =
    | { readonly kind: "approval"; readonly entry: ReceiptApprovalEntry; readonly ts: number; readonly seq: number }
    | { readonly kind: "question"; readonly entry: ReceiptQuestionEntry; readonly ts: number; readonly seq: number };
  const combined: TaggedEntry[] = [
    ...approvalsRaw.map((entry, idx) => ({
      kind: "approval" as const,
      entry,
      ts: typeof (entry as unknown as { updatedAt?: unknown }).updatedAt === "number" ? (entry as unknown as { updatedAt: number }).updatedAt : idx,
      seq: idx,
    })),
    ...questionsRaw.map((entry, idx) => ({
      kind: "question" as const,
      entry,
      ts:
        typeof (entry as unknown as { updatedAt?: unknown }).updatedAt === "number"
          ? (entry as unknown as { updatedAt: number }).updatedAt
          : approvalsRaw.length + idx,
      seq: approvalsRaw.length + idx,
    })),
  ];
  combined.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  const arrivalIndexById = new Map<string, number>();
  const dockRequestOrder: string[] = [];
  combined.forEach((item, idx) => {
    arrivalIndexById.set(item.entry.id, idx);
    dockRequestOrder.push(item.entry.id);
  });

  const approvals: ApprovalRequestItem[] = approvalsRaw.map(entry => {
    const p = entry.params ?? {};
    const rawKind = String(entry.kind || "");
    const kind: ApprovalRequestItem["kind"] =
      rawKind === "command" || rawKind === "file" || rawKind === "mcp" || rawKind === "plan" || rawKind === "permission" ? rawKind : "permission";
    const title = readNonEmptyString(p.title) ?? readNonEmptyString(p.reason) ?? entry.serverName ?? "请求执行权限";
    const availableDecisions = Array.isArray(p.availableDecisions) ? p.availableDecisions.filter((d): d is string => typeof d === "string") : undefined;
    return {
      id: entry.id,
      kind,
      status: entry.status,
      allowAlways: p.allowAlways !== false,
      title,
      reason: readNonEmptyString(p.reason),
      description: readNonEmptyString(p.description),
      command: readNonEmptyString(p.command),
      cwd: readNonEmptyString(p.cwd),
      planMarkdown: readNonEmptyString(p.planMarkdown) ?? readNonEmptyString(p.plan),
      availableDecisions,
      arrivalIndex: arrivalIndexById.get(entry.id),
    };
  });
  const questions: QuestionRequestItem[] = [];
  const elicitations: ElicitationRequestItem[] = [];
  for (const entry of questionsRaw) {
    const p = entry.params ?? {};
    const base = {
      id: entry.id,
      title: readNonEmptyString(p.title),
      allowSkip: p.allowSkip !== false,
      allowCancel: p.allowCancel !== false,
      allowDeny: p.allowDeny !== false,
      status: entry.status,
      arrivalIndex: arrivalIndexById.get(entry.id),
    };
    if (entry.isElicitation || entry.kind === "elicitation") {
      const requestedSchema = p.requestedSchema as ElicitationRequestItem["requestedSchema"];
      elicitations.push({ ...base, message: readNonEmptyString(p.message), serverName: entry.serverName ?? undefined, requestedSchema });
    } else {
      const rawQs = Array.isArray(p.questions) ? (p.questions as Array<Record<string, unknown>>) : [];
      const qs: QuestionFieldItem[] = rawQs.map((q, idx) => {
        const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : undefined;
        const options = rawOpts?.map((opt, optIdx) => ({
          id: readNonEmptyString(opt.id) ?? readNonEmptyString(opt.value) ?? readNonEmptyString(opt.label) ?? `opt-${optIdx}`,
          label: readNonEmptyString(opt.label) ?? readNonEmptyString(opt.value) ?? `选项 ${optIdx + 1}`,
          description: readNonEmptyString(opt.description),
          disabled: opt.disabled === true,
        }));
        const promptText = readNonEmptyString(q.prompt) ?? readNonEmptyString(q.question) ?? "";
        return {
          id: readNonEmptyString(q.id) ?? `q-${idx}`,
          header: readNonEmptyString(q.header),
          prompt: promptText,
          question: readNonEmptyString(q.question),
          required: q.required !== false,
          multiSelect: q.multiSelect === true,
          allowCustomInput: q.allowCustomInput !== false && q.isOther !== false,
          isSecret: q.isSecret === true,
          options,
        };
      });
      questions.push({
        ...base,
        isAsync: entry.isAsync === true || entry.method === "remote/requestUserInputAsync",
        intro: readNonEmptyString(p.intro) ?? readNonEmptyString(p.message),
        questions: qs,
      });
    }
  }
  return { approvals, questions, elicitations, dockRequestOrder };
}

export function projectQueuedMessages(list: readonly ThreadQueueMessage[] | undefined): QueueDisplayItem[] {
  return (list ?? []).map((msg, idx) => {
    const rec = msg as Record<string, unknown>;
    const rawAttachments: ComposerAttachmentRef[] = [];
    const imgs = readRecordArray(rec.images);
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i]!;
      const url = readNonEmptyString(img.url) ?? readNonEmptyString(img.dataUrl) ?? readNonEmptyString(img.src);
      rawAttachments.push({
        id: readNonEmptyString(img.id) ?? `${msg.id || idx}-img-${i}`,
        kind: "image",
        name: readNonEmptyString(img.name) ?? "图片",
        previewUrl: url,
        mime: readNonEmptyString(img.mime),
      });
    }
    const vids = readRecordArray(rec.videos);
    for (let i = 0; i < vids.length; i++) {
      const vid = vids[i]!;
      rawAttachments.push({
        id: readNonEmptyString(vid.id) ?? `${msg.id || idx}-vid-${i}`,
        kind: "video",
        name: readNonEmptyString(vid.name) ?? "视频",
        previewUrl: readNonEmptyString(vid.poster) ?? readNonEmptyString(vid.posterUrl),
        mime: readNonEmptyString(vid.mime),
      });
    }
    const files = readRecordArray(rec.fileAttachments ?? rec.attachments);
    for (let i = 0; i < files.length; i++) {
      const f = files[i]!;
      const kind = f.kind === "folder" || f.isDir === true ? "folder" : f.kind === "image" ? "image" : f.kind === "video" ? "video" : "file";
      const filePath = readNonEmptyString(f.path);
      rawAttachments.push({
        id: readNonEmptyString(f.id) ?? `${msg.id || idx}-att-${i}`,
        kind,
        name: readNonEmptyString(f.name) ?? (filePath ? filePath.split(/[\\/]/).at(-1) || filePath : "文件"),
        path: filePath,
        previewUrl: readNonEmptyString(f.previewUrl) ?? readNonEmptyString(f.url) ?? readNonEmptyString(f.poster),
        sizeBytes: typeof f.size === "number" ? f.size : typeof f.sizeBytes === "number" ? f.sizeBytes : undefined,
        mime: readNonEmptyString(f.mime),
      });
    }
    const { quotes, inlineQuotes } = projectUserQuotes(rec as ThreadTurnItem);
    const fileMentions = Array.isArray(rec.fileMentions) ? (rec.fileMentions as FileMentionChip[]) : undefined;
    const skills = Array.isArray(rec.skills) ? (rec.skills as SkillChip[]) : undefined;
    const rawDelivery = readNonEmptyString(rec.remoteDeliveryState);
    const remoteDeliveryState = rawDelivery === "accepted" || rawDelivery === "queued" ? rawDelivery : undefined;
    return {
      id: msg.id || `queued-${idx}`,
      prompt: readNonEmptyString(msg.prompt) ?? readNonEmptyString(msg.text) ?? "",
      displayPrompt: readNonEmptyString(msg.displayPrompt),
      status: msg.status === "steering" || msg.status === "accepted" || msg.status === "failed" ? msg.status : "queued",
      action: rec.action === "compact" ? "compact" : "message",
      manualPaused: rec.manualPaused === true,
      paused: rec.paused === true || rec.manualPaused === true,
      pausedReason: readNonEmptyString(rec.pausedReason),
      remoteDeliveryState,
      awaitingReceipt: rec.awaitingReceipt === true,
      canSteer: rec.canSteer !== false,
      canEdit: rec.canEdit !== false,
      canDelete: rec.canDelete !== false,
      canSendNow: rec.canSendNow === true,
      createdAtMs: typeof rec.createdAtMs === "number" ? rec.createdAtMs : undefined,
      ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
      ...(fileMentions && fileMentions.length > 0 ? { fileMentions } : {}),
      ...(skills && skills.length > 0 ? { skills } : {}),
      ...(inlineQuotes.length > 0 ? { inlineQuotes } : {}),
      ...(quotes.length > 0 ? { quotes } : {}),
    };
  });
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
  const pinnedIds = new Set((sidebar?.pinned ?? []).map(t => t.id).filter(Boolean));
  const groups: SidebarProjectEntry[] = (sidebar?.projects ?? []).map((p, idx) => ({
    id: p.id || `project-${idx}`,
    name: p.name || p.path || p.cwd || "未命名项目",
    path: p.path ?? p.cwd,
    instanceId: p.instanceId,
    projectInstanceIds: p.projectInstanceIds,
    pinned: p.pinned === true,
    threads: ((p.threads ?? []) as SidebarThreadEntry[]).map(t => (pinnedIds.has(t.id) ? { ...t, pinned: true } : t)),
  }));
  const pinned: SidebarThreadEntry[] = ((sidebar?.pinned ?? []) as SidebarThreadEntry[]).map(t => ({ ...t, pinned: true }));
  const recent: SidebarThreadEntry[] = ((sidebar?.threads ?? []) as SidebarThreadEntry[]).map(t => (pinnedIds.has(t.id) ? { ...t, pinned: true } : t));
  return {
    groups,
    recent,
    pinned,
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

export function createQuoteCardFromMessage(
  message: TranscriptItem,
  selectedText: string,
  threadId: string | null,
  extra?: Partial<Omit<MessageQuoteSelectionPayload, "message" | "selectedText">>,
): TopQuoteCard {
  const lineStart = extra?.lineStart;
  const lineEnd = extra?.lineEnd;
  const lineRange = lineStart !== undefined ? (lineEnd !== undefined && lineEnd !== lineStart ? `L${lineStart}-L${lineEnd}` : `L${lineStart}`) : undefined;
  return {
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: extra?.kind ?? "message",
    text: selectedText,
    role: extra?.role ?? (message.role === "user" ? "user" : "assistant"),
    sourcePath: extra?.sourcePath,
    sourceProjectId: extra?.sourceProjectId,
    sourceMessageId: message.id,
    sourceThreadId: extra?.sourceThreadId ?? threadId ?? undefined,
    lineStart,
    lineEnd,
    lineRange,
    language: extra?.language,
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

export function createWorkspaceReaderLoaders(reader: ReaderController, transport?: RuntimeTransport): ReaderTabLoaders {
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
    onLoadTaskRecords: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      if (!tid || !transport) return { threadId: tid, supported: false, records: [], reason: "当前会话暂无后台任务记录" };
      const res = await transport.request<Record<string, unknown>>("/api/read/backgroundTaskRecords", {
        method: "POST",
        body: { threadId: tid },
        signal: ctx.signal,
      });
      const rawItems = Array.isArray(res?.records) ? res.records : Array.isArray(res?.items) ? res.items : Array.isArray(res?.tasks) ? res.tasks : [];
      const snapshot: ReaderTaskRecordsSnapshot = {
        threadId: tid,
        supported: res?.supported !== false,
        records: rawItems as ReaderBackgroundTaskItem[],
        reason: readNonEmptyString(res?.reason),
        loadedAtMs: Date.now(),
      };
      return snapshot;
    },
    onLoadTaskDetail: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      if (!tid || !transport) throw new Error("无法读取后台任务详情");
      const res = await transport.request<Record<string, unknown>>("/api/read/backgroundTaskDetail", {
        method: "POST",
        body: { threadId: tid, taskId: ctx.taskId },
        signal: ctx.signal,
      });
      const task = (res?.task ?? res?.record ?? res) as ReaderBackgroundTaskItem | null | undefined;
      return requireLoaded(task, "无法读取后台任务详情");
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
