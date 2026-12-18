// Elves 工作区根视图纯数据投影与只读加载器工厂（零 React 组件依赖）：
// 负责将 stores 原始状态投影为 ConversationPane / WorkspaceSidebar 数据结构，并提供 ReaderTabLoaders 装配。

import { stripGoalSentinelForDisplay } from "../engines/markdown/markdown";
import { transcriptEventTypes as PROTOCOL_TRANSCRIPT_EVENT_TYPES } from "../protocol/conversation/history-state";
import { compactionAfterTurn as protocolCompactionAfterTurn } from "../protocol/conversation/transcript-events";
import { claudeTurnAwaitingStart, finalMessageIndex as protocolFinalMessageIndex } from "../protocol/messages/activity-state";
import {
  isSubagentItem as protocolIsSubagentItem,
  subagentName as protocolSubagentName,
  subagentTool as protocolSubagentTool,
} from "../protocol/messages/subagents";
import {
  anyBackendConnected as protocolAnyBackendConnected,
  approvalsAllowed as protocolApprovalsAllowed,
  backendAvailableFor as protocolBackendAvailableFor,
  backendConnected as protocolBackendConnected,
  conversationBackend as protocolConversationBackend,
  isTransportConnected as protocolIsTransportConnected,
  validRelatedThreadId,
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
import {
  type ActivityBlockEntry,
  type ToolResultPart,
  detectSkillReadInfo,
  extractCommandText,
  extractToolResultParts,
  genericToolPresentation,
  isGenericToolFailed,
  splitActivityBlocks,
} from "./conversation/conversationModel";
import type {
  ActivityStepItem,
  ActivityStepStatus,
  ApprovalRequestItem,
  ComposerAttachmentRef,
  ConversationBackend,
  ElicitationFieldKind,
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
import type { TranscriptEventPayload } from "./conversation/TranscriptEventLine";
import type { ExtendedTranscriptItem } from "./conversation/UserMessageLayers";
import type { ReaderScopedLoadContext, ReaderTabLoaders } from "./reader/index";
import { useReaderStore } from "./reader/readerStore";
import type { QuestionAnswerMap } from "./runtime/approvalController";
import type { ComposerDraftPayload } from "./runtime/composerController";
import type { ReaderController } from "./runtime/readerController";
import type { DesktopPreviewTarget } from "./runtime/useWorkspaceRuntime";
import type { SidebarProjectEntry, SidebarThreadEntry } from "./shell/index";

export type ActivityExtraBodyEntry =
  | {
      readonly kind: "commentary";
      readonly id: string;
      readonly text: string;
      readonly streaming?: boolean;
      readonly remoteImages?: readonly Record<string, unknown>[];
      readonly remoteVideos?: readonly Record<string, unknown>[];
    }
  | {
      readonly kind: "subagent";
      readonly id: string;
      readonly subagent: TranscriptSubagentInfo;
    }
  | {
      readonly kind: "error";
      readonly id: string;
      readonly message: string;
      readonly additionalDetails?: string;
    };

export type ActivityBodyEntry = { readonly kind: "step"; readonly step: ActivityStepItem } | ActivityExtraBodyEntry;

export type MixedActivityRenderBlock = ActivityBlockEntry | { readonly kind: "extra"; readonly id: string; readonly entry: ActivityExtraBodyEntry };

declare module "./conversation/conversationCoreModel" {
  interface TranscriptItem {
    /** 活动组按原始时间线排布的混合条目（步骤 / 过程说明 commentary / 子智能体 / 中段错误），用于还原 v0.1.3 活动组归并（UIP-0127、UIP-0128、UIP-0129） */
    readonly activityEntries?: readonly ActivityBodyEntry[];
    /** 活动组是否可折叠（false 时保持展开、隐藏箭头与底线，对齐 activity.js:405-420） */
    readonly activityCollapsible?: boolean;
    /** 活动组是否显示顶部摘要行（false 时为 activity-continuation 续接组，对齐 history-view.js:620-626） */
    readonly activityShowSummary?: boolean;
    /** 运行中活动组计时起点毫秒时间戳（用于 1s 实时跳秒展示“已处理 X秒”，UIP-0126） */
    readonly activityStartedAtMs?: number | null;
    /** 活动组摘要显式覆盖文案（如等待 Claude 启动时的“已接收，等待 Claude 开始”） */
    readonly activitySummaryLabel?: string | null;
    /** 活动组归并原始工作条目数（供摘要 aria-label 播报） */
    readonly activityWorkCount?: number;
    /** 标记该助手消息属于中间过程说明/活动组内正文（不渲染底部操作栏，UIP-0128） */
    readonly isCommentary?: boolean;
  }
}

// 按 v0.1.3 基线还原（UIP-0127 / activity.js:438-473）：连续命令/工具/思考归并为 command-group，中间过程说明（commentary）与子智能体按原始时间线穿插在 .activity-body 内。
export function splitMixedActivityBlocks(
  entries: readonly ActivityBodyEntry[] | undefined,
  fallbackSteps: readonly ActivityStepItem[],
): readonly MixedActivityRenderBlock[] {
  if (!entries) return splitActivityBlocks(fallbackSteps);
  const out: MixedActivityRenderBlock[] = [];
  let stepRun: ActivityStepItem[] = [];
  let runSeq = 0;
  const flushSteps = () => {
    if (stepRun.length === 0) return;
    const blocks = splitActivityBlocks(stepRun);
    runSeq += 1;
    for (const block of blocks) {
      out.push({ ...block, id: `run-${runSeq}-${block.id}` });
    }
    stepRun = [];
  };
  for (const entry of entries) {
    if (entry.kind === "step") {
      stepRun.push(entry.step);
      continue;
    }
    flushSteps();
    out.push({ kind: "extra", id: `${entry.kind}-${entry.id}`, entry });
  }
  flushSteps();
  return out;
}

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

// 按 v0.1.3 基线还原（UIP-0156、UIP-0294 / items.js:70-73）：非 data:/inline: 源路径提取末尾文件名，内联资源不暴露内部 ID（桌面与手机共用）
export function deriveMediaFileName(source: string | undefined): string | undefined {
  if (!source || /^(?:data|inline):/iu.test(source)) return undefined;
  const trimmed = source.split(/[?#]/, 1)[0]?.replace(/[\\/]+$/, "") ?? "";
  const fileName = trimmed.split(/[\\/]/).at(-1)?.trim();
  return fileName || undefined;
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
    const source = readNonEmptyString(img.source) ?? readNonEmptyString(img.localPath) ?? readNonEmptyString(img.path);
    const derivedName = deriveMediaFileName(source);
    const explicitName = readNonEmptyString(img.name);
    media.push({
      id: readNonEmptyString(img.id) ?? source ?? `${raw.id}-img-${i}`,
      kind: "image",
      url,
      alt: explicitName ?? readNonEmptyString(img.alt) ?? derivedName ?? "图片附件",
      mime: readNonEmptyString(img.mime),
      source,
      name: explicitName ?? derivedName,
    });
  }
  const remoteVideos = Array.isArray(rec.remoteVideos) ? rec.remoteVideos : [];
  for (let i = 0; i < remoteVideos.length; i++) {
    const vid = remoteVideos[i] as Record<string, unknown> | null;
    if (!vid || typeof vid !== "object") continue;
    const url = readNonEmptyString(vid.url) ?? readNonEmptyString(vid.src);
    if (!url) continue;
    const source = readNonEmptyString(vid.source) ?? readNonEmptyString(vid.localPath) ?? readNonEmptyString(vid.path);
    const derivedName = deriveMediaFileName(source);
    const explicitName = readNonEmptyString(vid.name);
    media.push({
      id: readNonEmptyString(vid.id) ?? source ?? `${raw.id}-vid-${i}`,
      kind: "video",
      url,
      alt: explicitName ?? derivedName ?? "视频附件",
      // V-01：服务端下发封面字段为 poster，兼容回退 posterUrl
      posterUrl: readNonEmptyString(vid.poster) ?? readNonEmptyString(vid.posterUrl),
      mime: readNonEmptyString(vid.mime),
      source,
      name: explicitName ?? derivedName,
    });
  }
  return media;
}

function readRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
}

const EDITED_FILE_DIFF_LIMIT = 1_048_576;
const EDITED_FILE_CHANGE_LIMIT = 4_096;
const EDITED_FILE_LINE_DIFF_LIMIT = 4_000_000;

interface EditedFileLineStats {
  additions: number;
  deletions: number;
}

interface ParsedDiffHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  oldSeen: number;
  newSeen: number;
  additions: number;
  deletions: number;
  readonly lines: string[];
}

interface ParsedDiffFile {
  oldPath: string;
  newPath: string;
  readonly hunks: ParsedDiffHunk[];
  valid: boolean;
  isBinary: boolean;
  isRename: boolean;
  isCopy: boolean;
  isCreate: boolean;
  isDelete: boolean;
  oldMode: boolean;
  newMode: boolean;
}

interface EditedFilePatchEntry {
  readonly kind: "add" | "delete" | "update";
  readonly path: string;
  readonly diff: string;
  readonly explicitStats?: EditedFileLineStats;
}

type MergedPatchStateEntry = string | { readonly start: number; readonly count: number };

function readOptionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function editedFileStatus(value: unknown): string {
  return String(typeof value === "string" ? value : ((value as { type?: unknown } | null)?.type ?? "")).toLowerCase();
}

function editedFilePathKey(pathValue: string): string {
  const normalized = String(pathValue || "")
    .trim()
    .replace(/\\/g, "/");
  return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function editedFileDisplayPath(pathValue: string, cwdOverride?: string): string {
  const normalized = String(pathValue || "")
    .trim()
    .replace(/\\/g, "/");
  const rawCwd = String(cwdOverride || "")
    .trim()
    .replace(/\\/g, "/");
  if (!normalized || !rawCwd) return String(pathValue || "").trim();
  const cwd = rawCwd.replace(/\/+$/, "");
  const windows = /^[a-z]:\//i.test(normalized) && /^[a-z]:(?:\/|$)/i.test(cwd);
  const comparedPath = windows ? normalized.toLowerCase() : normalized;
  const comparedCwd = windows ? cwd.toLowerCase() : cwd;
  const prefix = comparedCwd === "/" ? "/" : `${comparedCwd}/`;
  return comparedPath.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

function editedFilePatchKind(raw: unknown): "add" | "delete" | "update" | "" {
  const value = editedFileStatus(raw);
  if (value === "add" || value === "create" || value === "created") return "add";
  if (value === "delete" || value === "remove" || value === "deleted") return "delete";
  return value === "update" ? "update" : "";
}

function editedFileContentLines(value: string): string[] {
  const lines = String(value || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function unquoteGitDiffPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  return raw.slice(1, -1).replace(/\\([\\"tnr])/g, (_, ch: string) => {
    if (ch === "t") return "\t";
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    return ch;
  });
}

function editedFileDiffPath(value: string): string {
  const raw = unquoteGitDiffPath(
    String(value || "")
      .trim()
      .split("\t", 1)[0] ?? "",
  );
  if (raw === "/dev/null") return "";
  return raw.replace(/^[ab]\//, "");
}

// 按 v0.1.3 基线还原（UIP-0130 / edited-files.js:43-323）：支持 turn.diff、add/delete 纯内容、空 diff 与多补丁 LCS 净增删行统计。
function parseEditedFileDiff(value: string, fallbackPath = ""): ParsedDiffFile[] | null {
  if (typeof value !== "string" || value.length > EDITED_FILE_DIFF_LIMIT) return null;
  const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];
  const state: { file: ParsedDiffFile | null; hunk: ParsedDiffHunk | null } = { file: null, hunk: null };
  const startFile = () => {
    state.file = {
      oldPath: "",
      newPath: "",
      hunks: [],
      valid: true,
      isBinary: false,
      isRename: false,
      isCopy: false,
      isCreate: false,
      isDelete: false,
      oldMode: false,
      newMode: false,
    };
  };
  const finishHunk = () => {
    if (!state.hunk || !state.file) return;
    if (state.hunk.oldSeen !== state.hunk.oldLines || state.hunk.newSeen !== state.hunk.newLines) state.file.valid = false;
    state.hunk = null;
  };
  const finishFile = () => {
    if (!state.file) return;
    finishHunk();
    if (state.file.hunks.length > 0 || state.file.oldPath || state.file.newPath || state.file.isBinary) files.push(state.file);
    state.file = null;
  };
  const startHunk = (line: string): boolean => {
    if (!state.file) return false;
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) return false;
    const nextHunk: ParsedDiffHunk = {
      oldStart: Number(match[1]),
      oldLines: match[2] == null ? 1 : Number(match[2]),
      newStart: Number(match[3]),
      newLines: match[4] == null ? 1 : Number(match[4]),
      oldSeen: 0,
      newSeen: 0,
      additions: 0,
      deletions: 0,
      lines: [],
    };
    if (![nextHunk.oldStart, nextHunk.oldLines, nextHunk.newStart, nextHunk.newLines].every(Number.isSafeInteger)) state.file.valid = false;
    state.file.hunks.push(nextHunk);
    state.hunk = nextHunk;
    return true;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.startsWith("diff --git ")) {
      finishFile();
      startFile();
      continue;
    }
    if (!state.file && (line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("@@ "))) startFile();
    const currentFile = state.file;
    if (!currentFile) continue;
    const currentHunk = state.hunk;
    if (currentHunk) {
      if (line.startsWith("@@ ")) {
        finishHunk();
        if (!startHunk(line)) currentFile.valid = false;
      } else if (line.startsWith("\\")) {
        currentHunk.lines.push(line);
      } else if (line[0] === " " || line[0] === "+" || line[0] === "-") {
        currentHunk.lines.push(line);
        if (line[0] === " ") {
          currentHunk.oldSeen += 1;
          currentHunk.newSeen += 1;
        } else if (line[0] === "+") {
          currentHunk.newSeen += 1;
          currentHunk.additions += 1;
        } else {
          currentHunk.oldSeen += 1;
          currentHunk.deletions += 1;
        }
      } else if (currentHunk.oldSeen === currentHunk.oldLines && currentHunk.newSeen === currentHunk.newLines) {
        finishHunk();
        index -= 1;
      } else {
        currentFile.valid = false;
      }
      continue;
    }
    if (startHunk(line)) continue;
    if (line.startsWith("--- ")) currentFile.oldPath = editedFileDiffPath(line.slice(4));
    else if (line.startsWith("+++ ")) currentFile.newPath = editedFileDiffPath(line.slice(4));
    else if (line.startsWith("new file mode ")) currentFile.isCreate = true;
    else if (line.startsWith("deleted file mode ")) currentFile.isDelete = true;
    else if (line.startsWith("rename from ") || line.startsWith("rename to ")) currentFile.isRename = true;
    else if (line.startsWith("copy from ") || line.startsWith("copy to ")) currentFile.isCopy = true;
    else if (line.startsWith("old mode ")) currentFile.oldMode = true;
    else if (line.startsWith("new mode ")) currentFile.newMode = true;
    else if (line.startsWith("Binary files ") || line === "GIT binary patch") currentFile.isBinary = true;
  }
  finishFile();
  if (files.length === 0 && fallbackPath && !value.trim()) {
    startFile();
    if (state.file) {
      state.file.oldPath = fallbackPath;
      state.file.newPath = fallbackPath;
    }
    finishFile();
  }
  return files;
}

function addEditedFileStats(statistics: Map<string, EditedFileLineStats>, pathValue: string, additions: number, deletions: number) {
  const key = editedFilePathKey(pathValue);
  if (!key || !Number.isSafeInteger(additions) || !Number.isSafeInteger(deletions) || additions < 0 || deletions < 0) return;
  const current = statistics.get(key);
  if (current) {
    current.additions += additions;
    current.deletions += deletions;
  } else {
    statistics.set(key, { additions, deletions });
  }
}

function computeEditedFileDiffStatistics(value: string, fallbackPath = ""): Map<string, EditedFileLineStats> {
  const statistics = new Map<string, EditedFileLineStats>();
  const files = parseEditedFileDiff(value, fallbackPath);
  if (!files) return statistics;
  for (const file of files) {
    if (!file.valid || file.isBinary) continue;
    const pathValue = file.newPath || file.oldPath || fallbackPath;
    const additions = file.hunks.reduce((total, entry) => total + entry.additions, 0);
    const deletions = file.hunks.reduce((total, entry) => total + entry.deletions, 0);
    addEditedFileStats(statistics, pathValue, additions, deletions);
  }
  return statistics;
}

function computeDirectPatchStats(patch: EditedFilePatchEntry): EditedFileLineStats | null {
  if (patch.explicitStats) return patch.explicitStats;
  if (patch.kind === "add") return { additions: editedFileContentLines(patch.diff).length, deletions: 0 };
  if (patch.kind === "delete") return { additions: 0, deletions: editedFileContentLines(patch.diff).length };
  const files = parseEditedFileDiff(patch.diff, patch.path);
  if (!files || files.length !== 1 || !files[0]!.valid || files[0]!.isBinary) return null;
  return {
    additions: files[0]!.hunks.reduce((total, entry) => total + entry.additions, 0),
    deletions: files[0]!.hunks.reduce((total, entry) => total + entry.deletions, 0),
  };
}

function splitMergedPatchState(state: MergedPatchStateEntry[], offset: number): number | null {
  if (offset < 0) return null;
  let remaining = offset;
  for (let index = 0; index < state.length; index += 1) {
    if (remaining === 0) return index;
    const entry = state[index]!;
    const count = typeof entry === "string" ? 1 : entry.count;
    if (remaining < count && typeof entry !== "string") {
      state.splice(index, 1, { start: entry.start, count: remaining }, { start: entry.start + remaining, count: entry.count - remaining });
      return index + 1;
    }
    remaining -= count;
  }
  return remaining === 0 ? state.length : null;
}

function computeLineChangeDelta(before: readonly string[], after: readonly string[]): EditedFileLineStats | null {
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start += 1;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  const oldLines = before.slice(start, beforeEnd);
  const newLines = after.slice(start, afterEnd);
  if (oldLines.length * newLines.length > EDITED_FILE_LINE_DIFF_LIMIT) return null;
  const common = new Uint32Array(newLines.length + 1);
  for (const oldLine of oldLines) {
    let diagonal = 0;
    for (let index = 1; index <= newLines.length; index += 1) {
      const above = common[index]!;
      common[index] = oldLine === newLines[index - 1] ? diagonal + 1 : Math.max(above, common[index - 1]!);
      diagonal = above;
    }
  }
  const shared = common[newLines.length]!;
  return { additions: newLines.length - shared, deletions: oldLines.length - shared };
}

function computeMergedPatchStats(patches: readonly EditedFilePatchEntry[]): EditedFileLineStats | null {
  const parsed: ParsedDiffFile[] = [];
  for (const patch of patches) {
    if (patch.explicitStats) return null;
    if (patch.kind === "add") {
      const contentLines = editedFileContentLines(patch.diff);
      parsed.push({
        oldPath: "",
        newPath: patch.path,
        valid: true,
        isCreate: true,
        isDelete: false,
        isBinary: false,
        isRename: false,
        isCopy: false,
        oldMode: false,
        newMode: false,
        hunks: [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: contentLines.length,
            oldSeen: 0,
            newSeen: contentLines.length,
            additions: contentLines.length,
            deletions: 0,
            lines: contentLines.map(line => `+${line}`),
          },
        ],
      });
      continue;
    }
    if (patch.kind !== "update") return null;
    const files = parseEditedFileDiff(patch.diff, patch.path);
    if (!files || files.length !== 1 || !files[0]!.valid) return null;
    parsed.push(files[0]!);
  }
  if (parsed.length === 0) return null;
  const created = parsed[0]!.isCreate;
  if (
    parsed.some(
      (file, index) =>
        file.isBinary || file.isRename || file.isCopy || file.isDelete || file.oldMode || (file.newMode && !file.isCreate) || (file.isCreate && index !== 0),
    )
  ) {
    return null;
  }
  const state: MergedPatchStateEntry[] = created ? [] : [{ start: 0, count: Number.POSITIVE_INFINITY }];
  const originals = new Map<number, string>();
  for (const file of parsed) {
    let delta = 0;
    for (const hunk of file.hunks) {
      const oldOffset = (hunk.oldLines === 0 ? hunk.oldStart : hunk.oldStart - 1) + delta;
      const start = splitMergedPatchState(state, oldOffset);
      const end = splitMergedPatchState(state, oldOffset + hunk.oldLines);
      if (start === null || end === null) return null;
      const previous = state
        .slice(start, end)
        .flatMap<string | number>(entry => (typeof entry === "string" ? [entry] : Array.from({ length: entry.count }, (_, idx) => entry.start + idx)));
      const replacement: MergedPatchStateEntry[] = [];
      let consumed = 0;
      for (let index = 0; index < hunk.lines.length; index += 1) {
        const line = hunk.lines[index]!;
        if (line.startsWith("\\")) continue;
        const content = line.slice(1) + (hunk.lines[index + 1]?.startsWith("\\") ? "" : "\n");
        if (line.startsWith("+")) {
          replacement.push(content);
          continue;
        }
        const original = previous[consumed];
        consumed += 1;
        if (original === undefined) return null;
        if (typeof original === "number") {
          const saved = originals.get(original);
          if (saved != null && saved !== content) return null;
          originals.set(original, content);
        } else if (original !== content) {
          return null;
        }
        if (line.startsWith(" ")) replacement.push(typeof original === "number" ? { start: original, count: 1 } : original);
      }
      if (consumed !== previous.length) return null;
      state.splice(start, end - start, ...replacement);
      delta += hunk.newLines - hunk.oldLines;
    }
  }
  let additions = 0;
  let deletions = 0;
  let originalStart = 0;
  let current: string[] = [];
  const flush = (originalEnd: number): boolean => {
    const before: string[] = [];
    for (let index = originalStart; index < originalEnd; index += 1) {
      const saved = originals.get(index);
      if (saved === undefined) return false;
      before.push(saved);
    }
    const changes = computeLineChangeDelta(before, current);
    if (!changes) return false;
    additions += changes.additions;
    deletions += changes.deletions;
    current = [];
    originalStart = originalEnd;
    return true;
  };
  for (const entry of state) {
    if (typeof entry === "string") {
      current.push(entry);
    } else if (entry.count === 1 && originals.has(entry.start)) {
      current.push(originals.get(entry.start)!);
    } else {
      if (!flush(entry.start)) return null;
      originalStart += entry.count;
    }
  }
  if (created && !flush(0)) return null;
  return { additions, deletions };
}

function computeTurnEditedFileStatistics(turn: ThreadTurnRecord): { readonly statistics: Map<string, EditedFileLineStats>; readonly fromTurnDiff: boolean } {
  if (typeof turn.diff === "string" && turn.diff.length > 0 && turn.diff.length <= EDITED_FILE_DIFF_LIMIT) {
    return { statistics: computeEditedFileDiffStatistics(turn.diff), fromTurnDiff: true };
  }
  const groups: Array<{ readonly path: string; readonly patches: EditedFilePatchEntry[] }> = [];
  const active = new Map<string, { readonly path: string; readonly patches: EditedFilePatchEntry[] }>();
  let size = 0;
  let count = 0;
  for (const item of turn.items ?? []) {
    const itemStatus = editedFileStatus(item?.status);
    if (item?.type !== "fileChange" || (itemStatus && itemStatus !== "completed")) continue;
    const rec = item as Record<string, unknown>;
    for (const change of readRecordArray(rec.changes)) {
      const changeStatus = editedFileStatus(change.status);
      const pathValue = String(change.path ?? "").trim();
      const kind = editedFilePatchKind(change.kind);
      const diff = typeof change.diff === "string" ? change.diff : "";
      if (!pathValue || !kind || (changeStatus && changeStatus !== "completed")) continue;
      size += diff.length;
      count += 1;
      if (size > EDITED_FILE_DIFF_LIMIT || count > EDITED_FILE_CHANGE_LIMIT) {
        return { statistics: new Map(), fromTurnDiff: false };
      }
      const explicitStats =
        typeof change.additions === "number" &&
        typeof change.deletions === "number" &&
        Number.isSafeInteger(change.additions) &&
        Number.isSafeInteger(change.deletions) &&
        change.additions >= 0 &&
        change.deletions >= 0
          ? { additions: change.additions, deletions: change.deletions }
          : undefined;
      const movePath =
        kind === "update" && change.kind && typeof change.kind === "object" ? String((change.kind as Record<string, unknown>).move_path ?? "").trim() : "";
      const key = editedFilePathKey(pathValue);
      const patch: EditedFilePatchEntry = { kind, path: pathValue, diff, explicitStats };
      if (kind === "update" && !movePath) {
        let group = active.get(key);
        if (!group) {
          group = { path: pathValue, patches: [] };
          groups.push(group);
          active.set(key, group);
        }
        group.patches.push(patch);
      } else {
        const group = { path: movePath || pathValue, patches: [patch] };
        groups.push(group);
        if (kind === "add") active.set(key, group);
        else {
          active.delete(key);
          if (movePath) active.delete(editedFilePathKey(movePath));
        }
      }
    }
  }
  const statistics = new Map<string, EditedFileLineStats>();
  const unavailable = new Set<string>();
  for (const group of groups) {
    const merged = group.patches.length > 1 ? computeMergedPatchStats(group.patches) : null;
    if (merged) {
      addEditedFileStats(statistics, group.path, merged.additions, merged.deletions);
    } else {
      for (const patch of group.patches) {
        const current = computeDirectPatchStats(patch);
        if (current) addEditedFileStats(statistics, group.path, current.additions, current.deletions);
        else unavailable.add(editedFilePathKey(group.path));
      }
    }
  }
  for (const key of unavailable) statistics.delete(key);
  return { statistics, fromTurnDiff: false };
}

function lookupEditedFileStats(
  statistics: ReadonlyMap<string, EditedFileLineStats>,
  fileKey: string,
  displayPath: string,
  fromTurnDiff: boolean,
): EditedFileLineStats | undefined {
  const direct = statistics.get(fileKey) ?? statistics.get(editedFilePathKey(displayPath));
  if (direct || !fromTurnDiff) return direct;
  let matched: EditedFileLineStats | undefined;
  for (const [diffKey, stats] of statistics.entries()) {
    if (!diffKey || diffKey.startsWith("/") || /^[a-z]:\//i.test(diffKey)) continue;
    if (fileKey.endsWith(`/${diffKey}`)) {
      if (matched) return undefined;
      matched = stats;
    }
  }
  return matched;
}

function resolveProjectedMessageSentAtMs(raw: ThreadTurnItem): number | undefined {
  const rec = raw as Record<string, unknown>;
  const metadata = rec.messageMetadata && typeof rec.messageMetadata === "object" ? (rec.messageMetadata as Record<string, unknown>) : null;
  const candidate = rec.sentAtMs ?? metadata?.sentAtMs ?? rec.createdAtMs ?? metadata?.createdAtMs;
  return typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
}

function normalizeEditedFileKind(raw: unknown): TranscriptEditedFileEntry["kind"] {
  const kind = editedFileStatus(raw);
  if (kind === "add" || kind === "create" || kind === "created") return "add";
  if (kind === "delete" || kind === "remove" || kind === "deleted") return "delete";
  if (kind === "rename" || kind === "move" || kind === "renamed") return "rename";
  return "update";
}

interface TurnEditedFileAccumulator {
  readonly key: string;
  readonly path: string;
  readonly displayPath: string;
  readonly kind: TranscriptEditedFileEntry["kind"];
  readonly diffs: string[];
  readonly records: Array<{ readonly kind?: string; readonly diff?: string }>;
}

function collectTurnFileChanges(raw: ThreadTurnItem, target: Map<string, TurnEditedFileAccumulator>, cwd?: string) {
  const itemStatus = editedFileStatus(raw.status);
  if (itemStatus && itemStatus !== "completed") return;
  const rec = raw as Record<string, unknown>;
  const changes = readRecordArray(rec.changes);
  for (const change of changes) {
    const changeStatus = editedFileStatus(change.status);
    const filePath = readNonEmptyString(typeof change.path === "string" ? change.path.trim() : change.path);
    if (!filePath || (changeStatus && changeStatus !== "completed")) continue;
    const key = editedFilePathKey(filePath);
    const kind = normalizeEditedFileKind(change.kind);
    const diff = readNonEmptyString(change.diff);
    const existing = target.get(key);
    if (existing) {
      if (diff) existing.diffs.push(diff);
      existing.records.push({ kind, diff });
    } else {
      target.set(key, {
        key,
        path: filePath,
        displayPath: editedFileDisplayPath(filePath, cwd),
        kind,
        diffs: diff ? [diff] : [],
        records: [{ kind, diff }],
      });
    }
  }
}

// 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133 / item-presentation.js:140-208）：构建完整 contextCompaction 事件载荷，驱动 TranscriptEventLine 呈现“上下文已压缩”与 ⓘ 详情气泡。
function projectCompactionEventPayload(raw: ThreadTurnItem, backend?: ConversationBackend): TranscriptEventPayload {
  const rec = raw as Record<string, unknown>;
  const statusVal =
    typeof rec.status === "string"
      ? rec.status
      : rec.status && typeof rec.status === "object"
        ? { type: readNonEmptyString((rec.status as Record<string, unknown>).type) }
        : undefined;
  return {
    id: raw.id,
    type: "contextCompaction",
    backend: readNonEmptyString(rec.backend) ?? backend,
    status: statusVal,
    completed: typeof rec.completed === "boolean" ? rec.completed : undefined,
    phase: readNonEmptyString(rec.phase),
    source: readNonEmptyString(rec.source),
    outcome: readNonEmptyString(rec.outcome),
    compactionModel: readNonEmptyString(rec.compactionModel),
    model: readNonEmptyString(rec.model),
    compactionModelSource: readNonEmptyString(rec.compactionModelSource),
    recordedAtMs: readOptionalFiniteNumber(rec.recordedAtMs),
    startedAtMs: readOptionalFiniteNumber(rec.startedAtMs),
    completedAtMs: readOptionalFiniteNumber(rec.completedAtMs),
    durationMs: readOptionalFiniteNumber(rec.durationMs),
    compactionDurationSource: readNonEmptyString(rec.compactionDurationSource),
    summaryInputTokens: readOptionalFiniteNumber(rec.summaryInputTokens),
    summaryOutputTokens: readOptionalFiniteNumber(rec.summaryOutputTokens),
    preTokens: readOptionalFiniteNumber(rec.preTokens),
    postTokens: readOptionalFiniteNumber(rec.postTokens),
    remoteInlineEvent: typeof rec.remoteInlineEvent === "boolean" ? rec.remoteInlineEvent : undefined,
  };
}

function resolveCompactionFallbackLabel(event: TranscriptEventPayload): string {
  const status = typeof event.status === "string" ? event.status : (event.status?.type ?? "");
  const ended =
    event.completed === true || Number.isFinite(event.completedAtMs) || ["completed", "failed", "interrupted", "cancelled", "canceled"].includes(status);
  const compacting =
    !ended && status !== "unknown" && (event.completed === false || Number.isFinite(event.startedAtMs) || ["inProgress", "running"].includes(status));
  if (status === "failed") return "上下文压缩失败";
  if (["interrupted", "cancelled", "canceled"].includes(status)) return "上下文压缩已中断";
  if (event.outcome === "noop") return "当前历史无需压缩";
  if (status === "unknown") return "压缩结果待确认";
  if (compacting && event.phase === "stopping") return "正在停止压缩";
  if (compacting) return "正在压缩上下文 · 可能需要几分钟";
  if (ended && event.source === "automatic") return "上下文已自动压缩";
  if (ended) return "上下文已压缩";
  return "上下文压缩状态已更新";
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
      const rawRange = q.promptRange;
      const promptRange =
        Array.isArray(rawRange) &&
        rawRange.length === 2 &&
        Number.isInteger(rawRange[0]) &&
        Number.isInteger(rawRange[1]) &&
        rawRange[0] >= 0 &&
        rawRange[1] > rawRange[0]
          ? ([rawRange[0], rawRange[1]] as readonly [number, number])
          : undefined;
      inlineQuotes.push({
        id,
        kind: q.kind === "code" ? "code" : "message",
        placement: "inline",
        text,
        preview: readNonEmptyString(q.preview),
        ...(promptRange ? { promptRange } : {}),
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

function readDeferredOutputStub(value: unknown): {
  readonly blobId: string;
  readonly byteLen?: number;
  readonly preview?: string;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (rec.deferred !== true) return null;
  const blobId = readNonEmptyString(rec.blobId);
  if (!blobId) return null;
  return {
    blobId,
    byteLen: typeof rec.byteLen === "number" && Number.isFinite(rec.byteLen) ? rec.byteLen : undefined,
    preview: readNonEmptyString(rec.preview),
  };
}

function readToolSurface(rec: Record<string, unknown>): Record<string, unknown> | undefined {
  const meta = rec._meta && typeof rec._meta === "object" ? (rec._meta as Record<string, unknown>) : undefined;
  const result = rec.result && typeof rec.result === "object" ? (rec.result as Record<string, unknown>) : undefined;
  const resultMeta = result?._meta && typeof result._meta === "object" ? (result._meta as Record<string, unknown>) : undefined;
  for (const candidate of [rec.toolSurface, meta?.["codex/toolSurface"], resultMeta?.["codex/toolSurface"]]) {
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  return undefined;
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
    const exitCode = typeof rec.exitCode === "number" && Number.isFinite(rec.exitCode) ? rec.exitCode : undefined;
    // 对齐基线 v0.1.3（tool-info.js:145-182）：Skill 读取命令单独投影为 skill 项，不归入普通命令。
    const skillInfo = detectSkillReadInfo(rec);
    if (skillInfo) {
      const runningSkill = status === "running" || status === "inProgress";
      const interruptedSkill = status === "interrupted";
      const failedSkill = !interruptedSkill && (status === "failed" || (exitCode != null && exitCode !== 0));
      const skillTitle = runningSkill
        ? `正在读取 ${skillInfo.name} 技能`
        : interruptedSkill
          ? `已中断读取 ${skillInfo.name} 技能`
          : failedSkill
            ? `读取 ${skillInfo.name} 技能失败`
            : `已读取 ${skillInfo.name} 技能`;
      return {
        id: raw.id,
        kind: "skill",
        title: skillTitle,
        status: failedSkill ? "failed" : status,
        durationMs,
      };
    }
    const command = extractCommandText(rec) || readNonEmptyString(raw.command);
    const deferredStub = readDeferredOutputStub(rec.aggregatedOutput) ?? readDeferredOutputStub(rec.output);
    const hasFinalBackground = typeof rec.backgroundOutput === "string";
    const output = hasFinalBackground ? (rec.backgroundOutput as string) : (readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output));
    return {
      id: raw.id,
      kind: "command",
      title: command || "执行命令",
      status,
      durationMs,
      command,
      output,
      exitCode,
      outputDeferred: raw.outputDeferred === true || Boolean(deferredStub),
      deferredBlobId: readNonEmptyString(rec.deferredBlobId) ?? readNonEmptyString(rec.outputBlobId) ?? deferredStub?.blobId,
      outputPreview: readNonEmptyString(rec.outputPreview) ?? deferredStub?.preview,
      deferredByteLen: typeof rec.deferredByteLen === "number" ? rec.deferredByteLen : deferredStub?.byteLen,
      backgroundStatus: readNonEmptyString(rec.backgroundStatus),
      backgroundOutputTruncated: hasFinalBackground && rec.backgroundOutputTruncated === true,
      backgroundSummary: readNonEmptyString(rec.backgroundSummary),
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
  if (raw.type === "dynamicToolCall" || raw.type === "mcpToolCall" || raw.type === "toolCall" || raw.type === "webSearch") {
    const server = readNonEmptyString(rec.server);
    const tool = readNonEmptyString(rec.tool) ?? readNonEmptyString(raw.toolName) ?? (raw.type === "dynamicToolCall" ? "动态工具" : undefined);
    const source = readNonEmptyString(rec.source);
    const pluginId = readNonEmptyString(rec.pluginId);
    const toolSurface = readToolSurface(rec);
    const actionObj = rec.action && typeof rec.action === "object" ? (rec.action as Record<string, unknown>) : undefined;
    const searchQuery = readNonEmptyString(actionObj?.query) ?? readNonEmptyString(rec.query);
    const argsRaw = rec.arguments;
    const argsObj = argsRaw && typeof argsRaw === "object" && !Array.isArray(argsRaw) ? (argsRaw as Record<string, unknown>) : undefined;
    const argumentsText = typeof argsRaw === "string" ? argsRaw : argsObj ? JSON.stringify(argsObj, null, 2) : undefined;
    const errMsg =
      typeof rec.error === "object" && rec.error ? readNonEmptyString((rec.error as Record<string, unknown>).message) : readNonEmptyString(rec.error);
    const deferredStub = readDeferredOutputStub(rec.aggregatedOutput) ?? readDeferredOutputStub(rec.output);
    const rawParts = extractToolResultParts(rec);
    const fallbackOutput = readNonEmptyString(raw.aggregatedOutput) ?? readNonEmptyString(raw.output);
    const resultParts: readonly ToolResultPart[] = rawParts.length > 0 ? rawParts : fallbackOutput ? [{ type: "text", text: fallbackOutput }] : [];
    const textOutput =
      resultParts
        .filter((p): p is { readonly type: "text"; readonly text: string } => p.type === "text")
        .map(p => p.text)
        .join("\n") || undefined;
    const stepKind = raw.type === "webSearch" ? "webSearch" : raw.type === "dynamicToolCall" ? "dynamicToolCall" : "tool";
    const effectiveStatus: ActivityStepStatus = stepKind !== "webSearch" && status !== "interrupted" && isGenericToolFailed(rec) ? "failed" : status;
    const backgroundKind = readNonEmptyString(rec.backgroundKind);
    const backgroundStatus = readNonEmptyString(rec.backgroundStatus);
    const title =
      stepKind === "webSearch"
        ? searchQuery || "网页搜索"
        : genericToolPresentation({
            kind: stepKind,
            type: raw.type,
            server,
            tool,
            source,
            pluginId,
            arguments: argsObj,
            toolSurface,
            backgroundKind,
            backgroundStatus,
          }).description;
    return {
      id: raw.id,
      kind: stepKind,
      title,
      status: effectiveStatus,
      durationMs,
      server,
      tool,
      source,
      pluginId,
      toolSurface,
      query: searchQuery,
      action: searchQuery ? { query: searchQuery } : undefined,
      arguments: argsObj,
      argumentsText,
      command: readNonEmptyString(raw.command),
      output: textOutput,
      resultParts: resultParts.length > 0 ? resultParts : undefined,
      error: errMsg,
      backgroundKind,
      backgroundStatus,
      outputDeferred: raw.outputDeferred === true || Boolean(deferredStub),
      deferredBlobId: readNonEmptyString(rec.deferredBlobId) ?? readNonEmptyString(rec.outputBlobId) ?? deferredStub?.blobId,
      outputPreview: readNonEmptyString(rec.outputPreview) ?? deferredStub?.preview,
      deferredByteLen: typeof rec.deferredByteLen === "number" ? rec.deferredByteLen : deferredStub?.byteLen,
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

function isWaitSubagentItem(raw: ThreadTurnItem): boolean {
  if (!protocolIsSubagentItem(raw)) return false;
  const tool = protocolSubagentTool(raw);
  return tool === "wait" || tool === "wait_agent";
}

// 按 v0.1.3 基线还原（UIP-0129 / subagents.js:19-50,143,163）：聚合全部子智能体线程 ID 并校验唯一有效非自指目标，复用 protocol/messages/subagents 名称真源。
function projectSubagentInfo(raw: ThreadTurnItem, currentThreadId?: string | null): TranscriptSubagentInfo | null {
  if (!protocolIsSubagentItem(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const receiverThreads = readRecordArray(rec.receiverThreads);
  const agentsStatesObj = (rec.agentsStates ?? rec.agents_states) as Record<string, unknown> | undefined;
  const candidateIds = [
    rec.agentThreadId,
    rec.agent_thread_id,
    ...(Array.isArray(rec.receiverThreadIds) ? rec.receiverThreadIds : []),
    ...(Array.isArray(rec.receiver_thread_ids) ? rec.receiver_thread_ids : []),
    ...receiverThreads.map(receiver => receiver.threadId),
    ...(agentsStatesObj && typeof agentsStatesObj === "object" ? Object.keys(agentsStatesObj) : []),
  ]
    .map(id => (typeof id === "string" ? id.trim() : ""))
    .filter(Boolean);
  const validIds = [...new Set(candidateIds)].filter(id => validRelatedThreadId(id) && id !== currentThreadId);
  const subagentId = validIds.length === 1 ? validIds[0]! : "";
  const name = readNonEmptyString(protocolSubagentName(raw)) ?? "子代理";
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
  readonly cwd?: string;
  readonly threadId?: string | null;
  readonly threadRunning?: boolean;
  readonly passiveActiveTurnId?: string | null;
  readonly passiveStartedAtMs?: number | null;
  readonly nowMs?: number;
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

function readTurnStatusString(status: unknown): string {
  if (typeof status === "string") return status;
  if (status && typeof status === "object") {
    const typeVal = (status as { readonly type?: unknown }).type;
    if (typeof typeVal === "string") return typeVal;
  }
  return "";
}

function resolveActivityTimestampMs(value: unknown, milliseconds = false): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return milliseconds || value >= 100_000_000_000 ? value : value * 1000;
}

function isAgentMessageType(type: string): boolean {
  return type === "agentMessage" || type === "assistantMessage";
}

function visibleAgentText(raw: ThreadTurnItem, running: boolean): string {
  return stripGoalSentinelForDisplay(readItemText(raw), { streaming: running }).trim();
}

function hasReasoningContent(raw: ThreadTurnItem): boolean {
  const rec = raw as Record<string, unknown>;
  return readStringArray(rec.summary).length > 0 || readStringArray(rec.content).length > 0 || readItemText(raw).trim().length > 0;
}

// 按 v0.1.3 基线还原（UIP-0127 / activity-state.js:24-52）：直接委托 protocol/messages/activity-state::finalMessageIndex 定位唯一最终助手回复索引。
function resolveFinalMessageIndex(turn: ThreadTurnRecord, timelineItems: readonly ThreadTurnItem[], running: boolean): number {
  const normalized = timelineItems.map(item => (item.type === "assistantMessage" ? { ...item, type: "agentMessage" } : item));
  const idx = protocolFinalMessageIndex({ ...turn, items: normalized }, { running });
  return typeof idx === "number" ? idx : -1;
}

interface TurnActivityTiming {
  readonly live: boolean;
  readonly durationMs: number | null;
  readonly startedAtMs: number | null;
  readonly summaryLabel: string | null;
}

// 按 v0.1.3 基线还原（UIP-0126 / activity-state.js:69-109）：按 turn.durationMs 与起止时间戳推导整轮耗时及运行态计时起点（桌面与手机共用）。
function resolveTurnActivityTiming(
  turn: ThreadTurnRecord,
  timelineItems: readonly ThreadTurnItem[],
  turnRunning: boolean,
  options: { readonly passiveStartedAtMs: number | null; readonly nowMs: number },
): TurnActivityTiming {
  if (claudeTurnAwaitingStart(turn)) {
    return { live: false, durationMs: null, startedAtMs: null, summaryLabel: "已接收，等待 Claude 开始" };
  }
  const turnRec = turn as Record<string, unknown>;
  const turnStatus = readTurnStatusString(turn.status);
  let finalAnswer: ThreadTurnItem | undefined;
  for (let i = timelineItems.length - 1; i >= 0; i -= 1) {
    const item = timelineItems[i]!;
    const rec = item as Record<string, unknown>;
    if (!isAgentMessageType(item.type) || rec.phase !== "final_answer" || rec.delivery === "async" || rec.requestUserInputAsync != null) continue;
    if (visibleAgentText(item, turnRunning)) {
      finalAnswer = item;
      break;
    }
  }
  const passiveRunning = turnRunning && turnStatus !== "inProgress";
  const started = passiveRunning
    ? resolveActivityTimestampMs(options.passiveStartedAtMs, true)
    : (resolveActivityTimestampMs(turn.turnStartedAtMs, true) ?? resolveActivityTimestampMs(turnRec.startedAt));
  const live = turnRunning && !finalAnswer;
  let durationMs: number | null = null;
  if (live || turnStatus !== "interrupted") {
    if (live && started != null) {
      durationMs = Math.max(options.nowMs - started, 0);
    } else if (!live && typeof turnRec.durationMs === "number" && Number.isFinite(turnRec.durationMs) && turnRec.durationMs >= 0) {
      durationMs = turnRec.durationMs;
    } else if (!live && started != null) {
      const finalRec = finalAnswer as Record<string, unknown> | undefined;
      const finalMeta =
        finalRec?.messageMetadata && typeof finalRec.messageMetadata === "object" ? (finalRec.messageMetadata as Record<string, unknown>) : null;
      const completed =
        resolveActivityTimestampMs(turn.turnCompletedAtMs, true) ??
        resolveActivityTimestampMs(turnRec.completedAt) ??
        resolveActivityTimestampMs(finalRec?.startedAtMs ?? finalRec?.sentAtMs ?? finalMeta?.sentAtMs, true);
      if (completed != null && completed >= started) {
        durationMs = completed - started;
      }
    }
  }
  return { live, durationMs, startedAtMs: live ? started : null, summaryLabel: null };
}

// 按 v0.1.3 基线还原（UIP-0127 / history-view.js:279-286）：定位分页轮次的前置上下文（remoteHistoryContext）与尾页分界，生成 activity-continuation 续接组。
function computeHistoryGapIndex(turn: ThreadTurnRecord, items: readonly ThreadTurnItem[]): number {
  const rec = turn as Record<string, unknown>;
  const anchorId =
    readNonEmptyString(rec.itemsCursorAnchor) ?? items.find(item => item.remoteCompactionInput !== true && item.remoteHistoryContext !== true)?.id ?? null;
  let index = anchorId ? items.findIndex(item => item.id === anchorId) : -1;
  if (index < 0) index = items.findIndex(item => !["userMessage", "modelChanged", "modelRerouted"].includes(item.type));
  if (index < 0) index = items.length;
  while (index > 0 && PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(items[index - 1]!.type) && items[index - 1]!.remoteHistoryContext !== true) {
    index -= 1;
  }
  return index;
}

// 对齐基线 v0.1.3（user-content.js:87-99）：服务端通过 `quotePromptText` / `displayText` 将附件路径块
// （`\n\n附加的本地文件和文件夹：\n"..."`）与引用块从展示正文中分离，但保留原生 `content[].text` 供历史与重发保真；
// 前端必须优先消费 `quotePromptText`（带引用时）与 `displayText`（显式 `null` 表示服务端撤回失效展示，回退原生文本），
// 同时把原生完整文本透传至 `rawTextForQuoteUnwrap` 供行内编辑脱壳还原。
function resolveUserMessageDisplayText(raw: ThreadTurnItem): { readonly text: string; readonly rawText: string } {
  const rawText = readItemText(raw);
  const rec = raw as Record<string, unknown>;
  const hasQuotedRefs = Array.isArray(rec.quotedReferences) && rec.quotedReferences.length > 0;
  if (hasQuotedRefs && typeof rec.quotePromptText === "string") {
    return { text: rec.quotePromptText, rawText };
  }
  if (Object.prototype.hasOwnProperty.call(rec, "displayText")) {
    return { text: typeof rec.displayText === "string" ? rec.displayText : rawText, rawText };
  }
  return { text: rawText, rawText };
}

function projectUserMessageItem(raw: ThreadTurnItem, turnId: string, pendingSteering = false): ExtendedTranscriptItem {
  const { text, rawText } = resolveUserMessageDisplayText(raw);
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  const media = projectUserMedia(raw);
  const attachments = projectUserFileAttachments(raw);
  const { quotes, inlineQuotes } = projectUserQuotes(raw);
  const rec = raw as Record<string, unknown>;
  const fileMentions = Array.isArray(rec.fileMentions) ? (rec.fileMentions as FileMentionChip[]) : undefined;
  const skills = Array.isArray(rec.skills) ? (rec.skills as SkillChip[]) : undefined;
  return {
    id: raw.id,
    text,
    ...(rawText && rawText !== text ? { rawTextForQuoteUnwrap: rawText } : {}),
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "user",
    nativeId: raw.id,
    sendStatus: "native_received",
    canForkTurn: true,
    ...(pendingSteering ? { pendingSteering: true } : {}),
    ...(media.length > 0 ? { media } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(inlineQuotes.length > 0 ? { inlineQuotes } : {}),
    ...(fileMentions && fileMentions.length > 0 ? { fileMentions } : {}),
    ...(skills && skills.length > 0 ? { skills } : {}),
  };
}

function projectAssistantMessageItem(raw: ThreadTurnItem, turnId: string, turnRunning: boolean): ExtendedTranscriptItem {
  const streaming = (turnRunning || raw.status === "inProgress") && raw.status === "inProgress" && raw.remoteItemCompleted !== true;
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  const rec = raw as Record<string, unknown>;
  const remoteImages = readRecordArray(rec.remoteImages);
  const remoteVideos = readRecordArray(rec.remoteVideos);
  return {
    id: raw.id,
    text: stripGoalSentinelForDisplay(readItemText(raw), { streaming }),
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "assistant",
    nativeId: raw.id,
    streaming,
    // I-07 / V-04：透传助手正文远程图片与视频映射，避免 Markdown 内联图退化为文字占位
    ...(remoteImages.length > 0 ? { remoteImages } : {}),
    ...(remoteVideos.length > 0 ? { remoteVideos } : {}),
  };
}

function projectCompactionTranscriptItem(raw: ThreadTurnItem, turnId: string, backend?: ConversationBackend): ExtendedTranscriptItem {
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  // 按 v0.1.3 基线还原（UIP-0131、UIP-0132、UIP-0133）：透传压缩事件载荷以渲染“上下文已压缩”、14px 图标、渐隐横线与 ⓘ 详情气泡。
  const eventPayload = projectCompactionEventPayload(raw, backend);
  return {
    id: raw.id,
    text: readItemText(raw),
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "compaction",
    compactionLabel: resolveCompactionFallbackLabel(eventPayload),
    eventPayload,
  };
}

function projectInlineErrorItem(raw: ThreadTurnItem, turnId: string): ExtendedTranscriptItem {
  const text = readItemText(raw);
  const createdAtMs = resolveProjectedMessageSentAtMs(raw);
  return {
    id: raw.id,
    text,
    turnId,
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    role: "error",
    errorMessage: text || "执行出错",
  };
}

type TurnContentPart =
  | { readonly kind: "item"; readonly item: ExtendedTranscriptItem }
  | {
      readonly kind: "activity";
      readonly steps: readonly ActivityStepItem[];
      readonly entries: readonly ActivityBodyEntry[];
      readonly collapsible: boolean;
    }
  | { readonly kind: "historyGap" };

// 按 v0.1.3 基线还原（UIP-0126、UIP-0127、UIP-0128、UIP-0129 / history-view.js:426-694）：
// 将整轮中间过程说明（commentary）、工具步骤与子智能体归并至统一活动组（含 activity-continuation 续接组与整轮耗时），仅最终回复独立挂载操作栏（桌面与手机共用）。
export function projectTurnsToTranscript(turns: readonly ThreadTurnRecord[] | undefined, options?: ProjectTurnsOptions): ExtendedTranscriptItem[] {
  const items: ExtendedTranscriptItem[] = [];
  const turnList = turns ?? [];
  const isClaudeSession = options?.backend === "claude";
  const nowMs = options?.nowMs ?? Date.now();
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
    const rawItems = (turn.items ?? []).filter((raw): raw is ThreadTurnItem => Boolean(raw && raw.remotePendingInput !== true));
    const turnStatus = readTurnStatusString(turn.status);
    const isLastRealTurn = turnIndex === lastRealTurnIndex;
    const passiveAgyRunning =
      isLastRealTurn &&
      options?.backend === "antigravity" &&
      Boolean(options?.passiveActiveTurnId && options.passiveActiveTurnId === turn.id) &&
      options?.threadRunning === true &&
      turnStatus !== "inProgress";
    const turnRunning = isLastRealTurn && (turnStatus === "inProgress" || passiveAgyRunning) && options?.threadRunning !== false;
    const pendingSteerings = turnRunning ? rawItems.filter(item => item.type === "userMessage" && item.pendingSteering === true) : [];
    const timelineItems = pendingSteerings.length > 0 ? rawItems.filter(item => !(item.type === "userMessage" && item.pendingSteering === true)) : rawItems;
    const timelineFinalIndex = resolveFinalMessageIndex(turn, timelineItems, turnRunning);
    const finalItem = timelineFinalIndex >= 0 ? timelineItems[timelineFinalIndex] : null;
    const finalPhase = readNonEmptyString((finalItem as Record<string, unknown> | null)?.phase);
    const turnCollapsible =
      timelineFinalIndex >= 0 && turnStatus !== "interrupted" && finalPhase !== "commentary" && (!turnRunning || finalPhase === "final_answer");
    const timing = resolveTurnActivityTiming(turn, timelineItems, turnRunning, {
      passiveStartedAtMs: passiveAgyRunning ? (options?.passiveStartedAtMs ?? null) : null,
      nowMs,
    });
    const hasHistoryLoad = Boolean(readNonEmptyString((turn as Record<string, unknown>).itemsNextCursor));
    const historyGap = hasHistoryLoad ? computeHistoryGapIndex(turn, timelineItems) : -1;

    const turnEditedFiles = new Map<string, TurnEditedFileAccumulator>();
    const content: TurnContentPart[] = [];
    const afterFinalEvents: ThreadTurnItem[] = [];
    const afterTurnEvents: ThreadTurnItem[] = [];
    let workSteps: ActivityStepItem[] = [];
    let workEntries: ActivityBodyEntry[] = [];
    const flushActivity = () => {
      if (workEntries.length === 0) return;
      content.push({ kind: "activity", steps: workSteps, entries: workEntries, collapsible: turnCollapsible });
      workSteps = [];
      workEntries = [];
    };

    for (let index = 0; index < timelineItems.length; index += 1) {
      if (hasHistoryLoad && index === historyGap) {
        flushActivity();
        content.push({ kind: "historyGap" });
      }
      const raw = timelineItems[index]!;
      if (raw.type === "fileChange") collectTurnFileChanges(raw, turnEditedFiles, options?.cwd);
      if (index === timelineFinalIndex) continue;
      if ((timelineFinalIndex >= 0 || (raw as Record<string, unknown>).backend === "claude") && protocolCompactionAfterTurn(raw, timelineItems, index)) {
        afterTurnEvents.push(raw);
        continue;
      }
      if (timelineFinalIndex >= 0 && index > timelineFinalIndex && (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type) || raw.type === "error")) {
        afterFinalEvents.push(raw);
        continue;
      }
      if (isWaitSubagentItem(raw)) continue;
      if (raw.type === "reasoning" && !hasReasoningContent(raw) && !(turnRunning && index === timelineItems.length - 1)) continue;
      if ((isAgentMessageType(raw.type) || raw.type === "plan") && !visibleAgentText(raw, turnRunning)) continue;

      if (raw.type === "userMessage") {
        flushActivity();
        content.push({ kind: "item", item: projectUserMessageItem(raw, turn.id) });
        continue;
      }
      if (raw.type === "contextCompaction") {
        flushActivity();
        content.push({ kind: "item", item: projectCompactionTranscriptItem(raw, turn.id, options?.backend) });
        continue;
      }
      if (PROTOCOL_TRANSCRIPT_EVENT_TYPES.has(raw.type)) {
        flushActivity();
        continue;
      }
      if (raw.type === "error") {
        if (timelineFinalIndex < 0) {
          flushActivity();
          content.push({ kind: "item", item: projectInlineErrorItem(raw, turn.id) });
        } else {
          workEntries.push({
            kind: "error",
            id: raw.id,
            message: readItemText(raw) || "执行出错",
            additionalDetails: readNonEmptyString((raw as Record<string, unknown>).additionalDetails),
          });
        }
        continue;
      }
      const step = projectActivityStep(raw);
      if (step) {
        workSteps.push(step);
        workEntries.push({ kind: "step", step });
        continue;
      }
      if (isAgentMessageType(raw.type) || raw.type === "plan") {
        const streaming = turnRunning && raw.status === "inProgress" && raw.remoteItemCompleted !== true;
        const rec = raw as Record<string, unknown>;
        const remoteImages = readRecordArray(rec.remoteImages);
        const remoteVideos = readRecordArray(rec.remoteVideos);
        workEntries.push({
          kind: "commentary",
          id: raw.id,
          text: stripGoalSentinelForDisplay(readItemText(raw), { streaming }),
          streaming,
          ...(remoteImages.length > 0 ? { remoteImages } : {}),
          ...(remoteVideos.length > 0 ? { remoteVideos } : {}),
        });
        continue;
      }
      const subagent = projectSubagentInfo(raw, options?.threadId);
      if (subagent) {
        workEntries.push({ kind: "subagent", id: raw.id, subagent });
      }
    }
    flushActivity();
    if (hasHistoryLoad && historyGap === timelineItems.length) {
      content.push({ kind: "historyGap" });
    }
    if (hasHistoryLoad) {
      const gapIdx = content.findIndex(part => part.kind === "historyGap");
      if (gapIdx >= 0) {
        const nextActivity = content.slice(gapIdx + 1).find(part => part.kind === "activity");
        if (nextActivity) content.splice(gapIdx, 1);
        else content.splice(gapIdx, 1, { kind: "activity", steps: [], entries: [], collapsible: false });
      }
    }

    const activityParts = content.filter((part): part is Extract<TurnContentPart, { readonly kind: "activity" }> => part.kind === "activity");
    const headerPart = timing.live ? activityParts[0] : activityParts.at(-1);
    let activitySeq = 0;
    for (const part of content) {
      if (part.kind === "item") {
        items.push(part.item);
        continue;
      }
      if (part.kind !== "activity") continue;
      activitySeq += 1;
      const showSummary = part === headerPart;
      const collapsible = part.collapsible && showSummary;
      const groupId = `${turn.id}-activity-${activitySeq}`;
      items.push({
        id: groupId,
        role: "activity",
        text: "",
        turnId: turn.id,
        activityGroupId: groupId,
        activitySteps: part.steps,
        activityEntries: part.entries,
        activityRunning: timing.live,
        activityDurationMs: showSummary ? timing.durationMs : null,
        activityStartedAtMs: showSummary ? timing.startedAtMs : null,
        activityCollapsible: collapsible,
        activityShowSummary: showSummary,
        activitySummaryLabel: showSummary ? timing.summaryLabel : null,
        activityWorkCount: part.entries.length,
      });
    }

    if (timelineFinalIndex >= 0) {
      items.push(projectAssistantMessageItem(timelineItems[timelineFinalIndex]!, turn.id, turnRunning));
      for (const trailing of afterFinalEvents) {
        if (trailing.type === "contextCompaction") items.push(projectCompactionTranscriptItem(trailing, turn.id, options?.backend));
        else if (trailing.type === "error") items.push(projectInlineErrorItem(trailing, turn.id));
      }
    }

    // 按 v0.1.3 基线还原（UIP-0130 / edited-files.js:274-368）：结合 turn.diff 与补丁归并计算每文件及标题总增删行统计，并透传 turn.itemsComplete。
    if (turnEditedFiles.size > 0) {
      const { statistics, fromTurnDiff } = computeTurnEditedFileStatistics(turn);
      const editedFiles: TranscriptEditedFileEntry[] = [...turnEditedFiles.values()].map(entry => {
        const stats = lookupEditedFileStats(statistics, entry.key, entry.displayPath, fromTurnDiff);
        return {
          path: entry.path,
          displayPath: entry.displayPath,
          kind: entry.kind,
          additions: stats?.additions,
          deletions: stats?.deletions,
          diff: entry.diffs.join("\n") || undefined,
          records: entry.records,
        };
      });
      items.push({
        id: `${turn.id}-edited-files`,
        role: "edited_files",
        kind: "editedFilesSummary",
        turnId: turn.id,
        text: "",
        editedFiles,
        editedFilesIncomplete: turn.itemsComplete === false,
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

    for (const trailing of afterTurnEvents) {
      if (trailing.type === "contextCompaction") items.push(projectCompactionTranscriptItem(trailing, turn.id, options?.backend));
    }
    for (const pendingItem of pendingSteerings) {
      items.push(projectUserMessageItem(pendingItem, turn.id, true));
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
    const title = readNonEmptyString(p.title) ?? readNonEmptyString(p.toolName) ?? readNonEmptyString(p.reason) ?? entry.serverName ?? "请求执行权限";
    const availableDecisions = Array.isArray(p.availableDecisions)
      ? p.availableDecisions.filter((d): d is string => typeof d === "string")
      : entry.method === "item/permissions/requestApproval"
        ? ["accept", "acceptForSession", "decline"]
        : undefined;
    const rawNativeOptions = Array.isArray(p.nativeOptions) ? (p.nativeOptions as Array<Record<string, unknown>>) : [];
    const seenOptionIds = new Set<string>();
    const nativeOptions = rawNativeOptions
      .map(opt => {
        const optionId = readNonEmptyString(opt?.optionId);
        if (!optionId || seenOptionIds.has(optionId)) return null;
        seenOptionIds.add(optionId);
        return {
          optionId,
          kind: readNonEmptyString(opt.kind),
          decision: readNonEmptyString(opt.decision),
          name: readNonEmptyString(opt.name),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
    const command =
      readNonEmptyString(p.command) ??
      (Array.isArray(p.command) ? p.command.filter((part): part is string => typeof part === "string" && part.length > 0).join(" ") || undefined : undefined);
    const parameters: Array<{ readonly name: string; readonly displayName?: string; readonly value: unknown }> = [];
    if (p.permissions && typeof p.permissions === "object") {
      parameters.push({ name: "permissions", displayName: "请求权限", value: p.permissions });
    }
    if (Array.isArray(p.changes) && p.changes.length > 0) {
      parameters.push({ name: "changes", displayName: "涉及变更", value: p.changes });
    }
    if (readNonEmptyString(p.grantRoot)) {
      parameters.push({ name: "grantRoot", displayName: "授权根目录", value: p.grantRoot });
    }
    if (p.input && typeof p.input === "object" && Object.keys(p.input as Record<string, unknown>).length > 0) {
      parameters.push({ name: "input", displayName: "工具输入", value: p.input });
    }
    const description =
      readNonEmptyString(p.description) ??
      (entry.method === "item/permissions/requestApproval" && p.permissions ? JSON.stringify(p.permissions, null, 2) : undefined);
    return {
      id: entry.id,
      kind,
      status: entry.status,
      allowAlways: p.allowAlways !== false,
      title,
      reason: readNonEmptyString(p.reason),
      description,
      command,
      cwd: readNonEmptyString(p.cwd),
      planMarkdown: readNonEmptyString(p.planMarkdown) ?? readNonEmptyString(p.plan),
      availableDecisions,
      ...(nativeOptions.length > 0 ? { nativeOptions } : {}),
      ...(parameters.length > 0 ? { parameters } : {}),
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
    const isNativeForm = entry.method === "item/tool/requestUserInput" && p.nativeForm === true;
    if (entry.isElicitation || entry.kind === "elicitation" || isNativeForm) {
      const requestedSchema = p.requestedSchema as ElicitationRequestItem["requestedSchema"];
      const nativeFields =
        isNativeForm && Array.isArray(p.questions)
          ? (p.questions as Array<Record<string, unknown>>).map((rawField, idx) => {
              const fieldId = readNonEmptyString(rawField.id) ?? `field-${idx}`;
              const rawKind = readNonEmptyString(rawField.kind);
              const kind: ElicitationFieldKind =
                rawKind === "number" || rawKind === "integer" || rawKind === "boolean" || rawKind === "singleSelect" || rawKind === "multiSelect"
                  ? rawKind
                  : "string";
              const rawOpts = Array.isArray(rawField.options) ? (rawField.options as Array<Record<string, unknown>>) : undefined;
              const options =
                kind === "boolean"
                  ? [
                      { value: "true", label: "是" },
                      { value: "false", label: "否" },
                    ]
                  : rawOpts?.map((opt, optIdx) => ({
                      value: readNonEmptyString(opt.value) ?? readNonEmptyString(opt.id) ?? readNonEmptyString(opt.label) ?? `opt-${optIdx}`,
                      label: readNonEmptyString(opt.label) ?? readNonEmptyString(opt.value) ?? `选项 ${optIdx + 1}`,
                      description: readNonEmptyString(opt.description),
                    }));
              const hasDefault = Object.hasOwn(rawField, "default");
              return {
                id: fieldId,
                kind,
                question: readNonEmptyString(rawField.question) ?? readNonEmptyString(rawField.title) ?? fieldId,
                description: readNonEmptyString(rawField.description),
                required: rawField.required !== false,
                ...(options && options.length > 0 ? { options } : {}),
                format: readNonEmptyString(rawField.format),
                hasDefault,
                ...(hasDefault ? { defaultValue: rawField.default } : {}),
                minimum: typeof rawField.minimum === "number" && Number.isFinite(rawField.minimum) ? rawField.minimum : undefined,
                maximum: typeof rawField.maximum === "number" && Number.isFinite(rawField.maximum) ? rawField.maximum : undefined,
                minLength: typeof rawField.minLength === "number" && Number.isInteger(rawField.minLength) ? rawField.minLength : undefined,
                maxLength: typeof rawField.maxLength === "number" && Number.isInteger(rawField.maxLength) ? rawField.maxLength : undefined,
                minItems: typeof rawField.minItems === "number" && Number.isInteger(rawField.minItems) ? rawField.minItems : undefined,
                maxItems: typeof rawField.maxItems === "number" && Number.isInteger(rawField.maxItems) ? rawField.maxItems : undefined,
                pattern: readNonEmptyString(rawField.pattern),
              };
            })
          : undefined;
      elicitations.push({
        ...base,
        method: entry.method,
        message: readNonEmptyString(p.message),
        serverName: entry.serverName ?? undefined,
        requestedSchema,
        ...(nativeFields && nativeFields.length > 0 ? { fields: nativeFields } : {}),
      });
    } else {
      const rawQs = Array.isArray(p.questions) ? (p.questions as Array<Record<string, unknown>>) : [];
      const allOptionsOnly = rawQs.length > 0 && rawQs.every(q => q.optionsOnly === true);
      const isAsync = entry.isAsync === true || entry.method === "remote/requestUserInputAsync";
      const qs: QuestionFieldItem[] = rawQs.map((q, idx) => {
        const isOptionsOnly = q.optionsOnly === true;
        const rawOpts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : undefined;
        // 对齐基线 approvals.js:542：普通提问提交选项 label，optionsOnly 提问优先提交协议 value。
        const options = rawOpts?.map((opt, optIdx) => ({
          id: isOptionsOnly
            ? (readNonEmptyString(opt.value) ?? readNonEmptyString(opt.id) ?? readNonEmptyString(opt.label) ?? `opt-${optIdx}`)
            : (readNonEmptyString(opt.label) ?? readNonEmptyString(opt.value) ?? readNonEmptyString(opt.id) ?? `opt-${optIdx}`),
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
          allowCustomInput: isOptionsOnly ? false : q.allowCustomInput !== false && q.isOther !== false && q.allowOther !== false,
          isSecret: q.isSecret === true,
          options,
        };
      });
      questions.push({
        ...base,
        allowSkip: typeof p.allowSkip === "boolean" ? p.allowSkip : isAsync || allOptionsOnly,
        isAsync,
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
  questionIds?: readonly string[],
): QuestionAnswerMap {
  // 对齐基线 approvals.js:576,682 与后端三实例契约（Codex async_reply_message 要求 answers.len() == 1、Claude 仅取 answers[0]）：
  // 合并全部问题 ID（含仅填写自由输入未选预设项的题目），每题输出单元素 [joined] 字符串数组。
  const keys = new Set<string>([...(questionIds ?? []), ...Object.keys(answers), ...Object.keys(customInputs)]);
  const out: Record<string, { readonly answers: readonly string[] }> = {};
  for (const id of keys) {
    const vals = (answers[id] ?? []).filter(v => typeof v === "string" && v.trim().length > 0);
    const custom = customInputs[id]?.trim();
    const merged = custom ? [...vals, custom] : vals;
    out[id] = { answers: [merged.join(", ")] };
  }
  return out;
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

export function createWorkspaceReaderLoaders(reader: ReaderController): ReaderTabLoaders {
  return {
    // 按 v0.1.3 基线还原（UIP-0324）：透传包含 root 与 git 元数据的 ReaderFilesPayload 供文件树 52px 页头渲染。
    onLoadFiles: async ctx => requireLoaded(await reader.loadDirectory(ctxIdentity(ctx), ctx.tab.id, ctx.tab.path), "读取工作区文件列表失败。"),
    onLoadChanges: async ctx => requireLoaded(await reader.loadChanges(ctxIdentity(ctx), ctx.tab.id, { fresh: ctx.force }), "读取变更列表失败。"),
    onLoadFile: async ctx => {
      const res = await reader.loadFile(ctxIdentity(ctx), ctx.tab.id, ctx.path, { window: ctx.window, format: ctx.format });
      return requireLoaded(res, "无法读取文件内容");
    },
    onLoadDiff: async ctx => {
      const res = await reader.loadDiff(
        ctxIdentity(ctx),
        ctx.tab.id,
        { path: ctx.path, section: ctx.section, repository: ctx.repository },
        { fresh: ctx.force },
      );
      return requireLoaded(res, "无法读取文件差异");
    },
    onLoadHtmlPreview: async ctx => {
      const id = await reader.openHtmlPreviewTab(ctxIdentity(ctx), ctx.path);
      const data = id ? useReaderStore.getState().sessions[ctx.scopeKey]?.tabs.find(t => t.id === id)?.htmlPreviewData : null;
      return requireLoaded(data, "无法准备 HTML 隔离预览");
    },
    onLoadSubagents: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      const s = tid ? await reader.refreshRelatedSnapshot(tid, { scopeKey: ctx.scopeKey, signal: ctx.signal, tabId: ctx.tab.id }) : null;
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
      if (!tid) return { threadId: tid, supported: false, records: [], reason: "当前会话暂无后台任务记录" };
      return reader.readTaskRecords(tid, ctx.signal);
    },
    onLoadTaskDetail: async ctx => {
      const tid = ctx.sourceThreadId || (ctx.scopeKey.startsWith("thread:") ? ctx.scopeKey.slice(7) : "");
      if (!tid) throw new Error("无法读取后台任务详情");
      return reader.readTaskDetail(tid, ctx.taskId, ctx.signal);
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
