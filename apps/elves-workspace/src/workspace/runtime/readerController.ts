// 右侧多标签阅读器运行时控制器（readerController.ts）：
// - 驱动 useReaderStore 对接真实 Harness 接口：
//   /api/workspace/{files,file,preview,changes,change,html-preview-session,open-in-targets,open-in}
//   与 /api/read/{relatedThreads,backgroundTasks,backgroundTaskRecords,backgroundTaskDetail}、/api/action/stopBackgroundTask；
// - 严格遵守 AGENTS.md 作用域隔离：后台异步读取绑定原始 (scopeKey, authEpoch)，绝不借用当前活动会话身份；
// - 自动挂接 setRevokeHtmlPreviewLeaseHandler，在单关/批量关/换授权/页面卸载时撤销服务端隔离预览租约。

import { isNetworkFailure } from "../../../../../assets/harness/channels.js";
import { createLongPressPointerController } from "../../engines/markdown/markdown";
import { awaitWithAbort } from "../../protocol/core/util";
import {
  relatedNavigationOwner,
  relatedOperationKey,
  relatedOperationStorageKey,
  relatedThreadOperations,
  relatedThreadViews,
  setSideCreationView,
  sideCreationHistoryKey,
  sideCreationView,
} from "../../protocol/session/related-state";
import { sidebarReadRefreshSuppressions } from "../../protocol/sidebar/list-state";
import { useSidebarStore } from "../../stores/sidebarStore";
import {
  type ChangesLruCache,
  MAX_DIFF_TEXT_BYTES,
  type SideSessionMenuSnapshot,
  createChangesLruCache,
  formatMissingChangeMessage,
  mergeSideSessionMenuSnapshot,
  resolveSideThreadStatusBadge,
  sortSubagentsByRecent,
} from "../reader/changesModels";
import {
  buildSessionScopeKey,
  buildTabDedupeKey,
  estimateJsonByteSize,
  isHtmlFilePath,
  isHtmlPreviewTab,
  isMarkdownFilePath,
  isOversizedHtmlPreviewError,
  isSafeHtmlPreviewUrl,
  isSafeImageSourceUrl,
  isSafeMediaStreamUrl,
  isSafeNativePngIconUrl,
  isValidReaderThreadId,
  mergeTextWindowSegment,
  normalizeReaderPath,
  shouldOpenHtmlAsPreview,
  validRichFilePreview,
} from "../reader/readerModels";
import { useReaderStore } from "../reader/readerStore";
import { revokeHtmlLeasesFromTabs } from "../reader/readerStoreHelpers";
import { OPEN_IN_APPLICATION_IDS, OPEN_IN_INSTANCE_CLI_IDS, type OpenInTargetItem, resolveOpenInCliOccupancyDecision } from "../shell/openInModel";
import { type SimpleStorageLike, resolveBrowserStorage } from "./authController";
import { createReaderLiveRefresh } from "./readerLiveRefresh";
import { type SideCreationHandle, createSideCreationHandle } from "./sidePresenceManager";
import type {
  HtmlPreviewLeaseRevokeHandler,
  HtmlPreviewLeaseRevokeReason,
  OpenInAppTarget,
  OpenReaderTabInput,
  ReaderBackgroundTaskItem,
  ReaderChangeEntry,
  ReaderChangeRepository,
  ReaderChangesPayload,
  ReaderDiffContent,
  ReaderDiffSection,
  ReaderFileContent,
  ReaderFileEntry,
  ReaderFileFormatRequest,
  ReaderFilesMeta,
  ReaderFilesPayload,
  ReaderFileWindowRequest,
  ReaderGitBranchInfo,
  ReaderHtmlPreviewContent,
  ReaderLauncherCapabilities,
  ReaderSideSessionData,
  ReaderStoreHook,
  ReaderSubagentItem,
  ReaderSubagentsSnapshot,
  ReaderTab,
  ReaderTabPatch,
  ReaderTaskRecordsSnapshot,
  ScopedRequestToken,
} from "../reader/readerTypes";
import {
  type RuntimeRequestOptions,
  type RuntimeTransport,
  type RuntimeServerEvent,
  asArray,
  asBoolean,
  asOptionalNumber,
  asOptionalString,
  asRecord,
  asString,
  compactRecord,
  generateIdempotencyKey,
  isAbortError,
  toRuntimeApiError,
} from "./runtimeTransport";

const FILE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const FILE_CACHE_MAX_ENTRIES = 24;
const PROJECT_SEARCH_CACHE_MAX_ENTRIES = 32;
const OPEN_IN_CACHE_TTL_MS = 30_000;
const OPEN_IN_CACHE_MAX_ENTRIES = 64;
const OPEN_IN_TEXT_EDITORS_CACHE_MAX_ENTRIES = 32;
const LEGACY_CHANGES_FALLBACK_MS = 30_000;
// 按 6072e9be6 恢复（LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:681-683，409 冲突后 350ms 自动刷新变更列表。
const CHANGES_CONFLICT_REFRESH_DELAY_MS = 350;
const CHANGES_CONFLICT_MESSAGE = "该文件的变更状态已更新，请刷新变更列表";
// 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-store.js:324-394，变更列表与差异请求统一 45s 超时。
export const CHANGES_REQUEST_TIMEOUT_MS = 45_000;
// 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1380-1495，工作区文件/目录读取 45s 超时与标准中文错误文案。
export const FILES_REQUEST_TIMEOUT_MS = 45_000;
const FILES_UNAVAILABLE_MESSAGE = "请先选择已有会话，或为新建会话选择项目。";
const FILES_TIMEOUT_MESSAGE = "读取超时，请检查远程连接后重试。";
const FILES_NETWORK_ERROR_MESSAGE = "无法连接电脑端服务，请重试。";
const FILES_INVALID_FORMAT_MESSAGE = "文件响应格式无效";
const FILES_CACHE_INVALIDATED_MESSAGE = "文件缓存已失效，请重新打开";
const VALID_WORKSPACE_FILE_ENTRY_KINDS = new Set(["directory", "file", "unsupported"]);
const VALID_BASIC_FILE_PREVIEW_KINDS = new Set(["text", "image", "binary", "unsupported", "spreadsheet", "document", "directory"]);
const VALID_ENHANCED_FILE_PREVIEW_KINDS = new Set([
  "text",
  "image",
  "picture",
  "binary",
  "unsupported",
  "spreadsheet",
  "document",
  "directory",
  "textWindow",
  "media",
  "pdfPage",
  "archive",
]);
const VALID_FILE_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-zA-Z0-9+/=]+$/u;
const VALID_FILE_MEDIA_MIME_RE = /^(?:video|audio)\/[a-z0-9.+-]+$/iu;
const CHANGES_ROOT_CHANGED_MESSAGE = "工作目录已变化，请返回列表后重新打开文件。";
// 按 6072e9be6 恢复（LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:195,299,663,830
const CHANGES_UNAVAILABLE_MESSAGE = "请选择一个已有会话，或为新建会话选择项目后查看变更。";
const CHANGES_LIVE_VERIFY_FAILED_MESSAGE = "未能核对变更，请刷新后重试。";
const CHANGES_DETAILS_INVALIDATED_MESSAGE = "文件变更已失效，请返回列表。";
const CHANGES_ROOT_RELOADING_MESSAGE = "工作目录已变化，正在重新读取变更。";
// 按 6072e9be6 恢复（LP-0768）：旧位置 assets/harness/session-menu.js:33,1241,1245
const SESSION_MENU_INVALID_FORMAT_MESSAGE = "会话菜单数据格式无效，请重试。";
const SESSION_MENU_TEMP_UNAVAILABLE_MESSAGE = "暂时无法读取，请稍后重试";
const SESSION_MENU_LOAD_FAILED_MESSAGE = "相关会话读取失败，请重新打开菜单";
const OPEN_IN_SESSION_CHANGED_MESSAGE = "会话已变化，请重新打开菜单。";
// 按 6072e9be6 恢复（LP-0676 / LP-0677）：旧位置 assets/harness/features/session/open-in.js:274,803
const OPEN_IN_REQUEST_TIMEOUT_MS = 45_000;
const OPEN_IN_TARGET_UNAVAILABLE_MESSAGE = "该应用已不可用，请重新选择打开方式。";
// 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:31,450,482
const SUBAGENTS_INVALID_SNAPSHOT_MESSAGE = "子智能体列表响应身份或内容无效";
const SUBAGENTS_UNAVAILABLE_MESSAGE = "当前会话无法读取子智能体";
const SUBAGENTS_LOAD_FAILED_MESSAGE = "子智能体列表读取失败";
// 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:668,696,713,750
const TASK_UNAVAILABLE_MESSAGE = "当前会话无法读取后台任务";
const TASK_INVALID_RESPONSE_MESSAGE = "后台任务响应身份或内容无效";
const TASK_MISSING_NATIVE_STATE_MESSAGE = "未取得此任务的原生状态";
const TASK_READ_FAILED_MESSAGE = "任务读取失败";
const OCCUPANCY_SET = new Set(["free", "harnessIdle", "harnessBusy", "external"]);
// 按 6072e9be6 恢复（LP-0003 / LP-0335）：旧位置 assets/harness/features/session/open-in.js:275-336
export const OPEN_IN_REQUEST_STORAGE_PREFIX = "elves-open-in-request-v1:";
const OPEN_IN_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const VALID_DIFF_KINDS = new Set(["text", "image", "binary", "unsupported"]);
const VALID_CHANGES_IMAGE_DATA_URL_RE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-zA-Z0-9+/=\s]+$/;

// 按 6072e9be6 恢复（LP-0404）：旧位置 assets/harness/channels.js:57、session-files.js:1490、session-tools/changes-store.js:393，
// 统一复用 channels.js::isNetworkFailure（含经 toRuntimeApiError 包装保留在 cause 上的原始 TypeError）。
function isChangesNetworkFailure(error: unknown): boolean {
  if (isNetworkFailure(error)) return true;
  const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  if (rec?.cause !== undefined && isNetworkFailure(rec.cause)) return true;
  if (typeof rec?.status === "number" && Number.isInteger(rec.status) && rec.status > 0) return false;
  if (typeof rec?.code === "number" && Number.isInteger(rec.code) && rec.code > 0) return false;
  const msg = typeof rec?.message === "string" ? rec.message : typeof error === "string" ? error : "";
  return /(?:failed to fetch|networkerror|network request failed|load failed|fetch failed|econnrefused|err_network)/i.test(msg);
}

/** 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-store.js:376,392-393。 */
export function formatChangesRequestError(error: unknown, opts: { readonly timedOut?: boolean; readonly fallback?: string } = {}): string {
  if (opts.timedOut) return "服务响应超时，请检查电脑端服务后重试。";
  const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const status = typeof rec?.status === "number" ? rec.status : typeof rec?.code === "number" ? rec.code : undefined;
  const rawMessage = typeof rec?.message === "string" ? rec.message : "";
  const detailsRec = rec?.details && typeof rec.details === "object" ? (rec.details as Record<string, unknown>) : null;
  if (
    (rec?.responseReadFailed === true || detailsRec?.nonJsonResponse === true || rawMessage.includes("响应读取失败")) &&
    typeof status === "number" &&
    Number.isInteger(status) &&
    status > 0
  ) {
    return `无法读取服务响应（HTTP ${status}）`;
  }
  if (isChangesNetworkFailure(error)) {
    return "无法连接电脑端服务，请检查远程连接后重试。";
  }
  return toRuntimeApiError(error, opts.fallback).message;
}

/** 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1388-1495，映射文件/目录读取超时、网络错、HTTP 空消息与 409 缓存失效提示。 */
export function formatWorkspaceFileRequestError(
  error: unknown,
  opts: { readonly timedOut?: boolean; readonly fallback?: string; readonly isIncrementalWindow?: boolean } = {},
): string {
  const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
  const name = typeof rec?.name === "string" ? rec.name : "";
  if (opts.timedOut || name === "TimeoutError") return FILES_TIMEOUT_MESSAGE;
  if (isChangesNetworkFailure(error)) return FILES_NETWORK_ERROR_MESSAGE;
  const status = typeof rec?.status === "number" ? rec.status : typeof rec?.code === "number" ? rec.code : undefined;
  const rawMessage = extractRawErrorMessage(error);
  // 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1456，transport.request 对空 body 抛出的裸 "HTTP <status>" 视为无服务端自定义消息，交由下方 409 / 读取失败（HTTP N）兜底。
  const meaningfulMessage = typeof status === "number" && rawMessage === `HTTP ${status}` ? "" : rawMessage;
  if (status === 409 && !opts.isIncrementalWindow && !meaningfulMessage) {
    return FILES_CACHE_INVALIDATED_MESSAGE;
  }
  if (typeof status === "number" && Number.isInteger(status) && status > 0 && !meaningfulMessage) {
    return `读取失败（HTTP ${status}）`;
  }
  if (meaningfulMessage) return meaningfulMessage;
  return toRuntimeApiError(error, opts.fallback).message;
}

function isValidWorkspaceFileListPayload(files: unknown): boolean {
  return (
    Array.isArray(files) &&
    files.length <= 2000 &&
    files.every(
      item =>
        isPlainRecord(item) &&
        typeof item.name === "string" &&
        typeof item.path === "string" &&
        (item.kind === undefined || VALID_WORKSPACE_FILE_ENTRY_KINDS.has(String(item.kind))),
    )
  );
}

/**
 * 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1441-1472，
 * 严格校验 /api/workspace/{files,file,preview} 响应结构与 notModified 缓存一致性。
 */
export function validateWorkspaceFileResponse(
  raw: unknown,
  kind: "files" | "file",
  opts: { readonly enhanced?: boolean; readonly cached?: Record<string, unknown> } = {},
): Record<string, unknown> {
  if (!isPlainRecord(raw) || raw.ok === false) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (raw.root !== undefined && typeof raw.root !== "string") {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (raw.revision !== undefined && (typeof raw.revision !== "string" || !raw.revision.trim())) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (raw.notModified === true) {
    const cached = opts.cached;
    const revMismatch = raw.revision !== undefined && cached?.revision !== undefined && raw.revision !== cached.revision;
    const rootMismatch = raw.root !== undefined && cached?.root !== undefined && raw.root !== cached.root;
    if (!cached || revMismatch || rootMismatch) {
      throw new Error(FILES_CACHE_INVALIDATED_MESSAGE);
    }
    return cached;
  }
  if (raw.path !== undefined && typeof raw.path !== "string") {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (raw.truncated !== undefined && typeof raw.truncated !== "boolean") {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (kind === "files") {
    if (!isValidWorkspaceFileListPayload(raw.files)) {
      throw new Error(FILES_INVALID_FORMAT_MESSAGE);
    }
    return raw;
  }
  const enhanced = opts.enhanced !== false;
  const previewKind = typeof raw.kind === "string" ? raw.kind : undefined;
  if (previewKind !== undefined) {
    const allowedKinds = enhanced ? VALID_ENHANCED_FILE_PREVIEW_KINDS : VALID_BASIC_FILE_PREVIEW_KINDS;
    if (!allowedKinds.has(previewKind)) {
      throw new Error(FILES_INVALID_FORMAT_MESSAGE);
    }
  }
  if (raw.paging != null) {
    const paging = isPlainRecord(raw.paging) ? raw.paging : null;
    if (
      !paging ||
      !Number.isSafeInteger(paging.page) ||
      (paging.page as number) < 0 ||
      !Number.isSafeInteger(paging.sheet) ||
      typeof paging.more !== "boolean" ||
      !Array.isArray(paging.names) ||
      paging.names.length > 20 ||
      paging.names.some(n => typeof n !== "string" || n.length > 512)
    ) {
      throw new Error(FILES_INVALID_FORMAT_MESSAGE);
    }
  }
  if (previewKind === "directory" && !isValidWorkspaceFileListPayload(raw.files)) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (previewKind === "text" && (typeof raw.text !== "string" || raw.text.length > 4 * 1024 * 1024)) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if ((previewKind === "spreadsheet" || previewKind === "document") && raw.pdfTextMode !== true && !validRichFilePreview(raw)) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (previewKind === "image" && raw.resource === undefined && raw.dataUrl !== undefined) {
    if (typeof raw.dataUrl !== "string" || !VALID_FILE_IMAGE_DATA_URL_RE.test(raw.dataUrl)) {
      throw new Error(FILES_INVALID_FORMAT_MESSAGE);
    }
  }
  if (previewKind === "textWindow" && (typeof raw.text !== "string" || !Number.isSafeInteger(raw.start) || !Number.isSafeInteger(raw.end))) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  if (previewKind === "media" && (typeof raw.mime !== "string" || !VALID_FILE_MEDIA_MIME_RE.test(raw.mime))) {
    throw new Error(FILES_INVALID_FORMAT_MESSAGE);
  }
  return raw;
}

function formatCachedChangesWarning(message: string): string {
  return message.includes("正在显示上次缓存") ? message : `正在显示上次缓存：${message}`;
}

function formatChangesFailureMessage(message: string): string {
  return message.startsWith("读取变更失败：") ? message : `读取变更失败：${message}`;
}

function formatDiffFailureMessage(message: string): string {
  return message.startsWith("读取差异失败：") ? message : `读取差异失败：${message}`;
}

function extractRawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.trim();
  if (typeof error === "string") return error.trim();
  if (error && typeof error === "object" && typeof (error as Record<string, unknown>).message === "string") {
    return String((error as Record<string, unknown>).message).trim();
  }
  return "";
}

function isNonEmptyMenuItem(item: unknown): item is Record<string, unknown> {
  return isPlainRecord(item) && typeof item.id === "string" && item.id.trim().length > 0;
}

function isNonEmptySideMenuItem(item: unknown): item is Record<string, unknown> {
  return (
    isPlainRecord(item) &&
    ((typeof item.id === "string" && item.id.trim().length > 0) || (typeof item.threadId === "string" && item.threadId.trim().length > 0))
  );
}

/**
 * 严格校验子智能体列表快照协议响应（按 6072e9be6 恢复 LP-0794：旧位置 assets/harness/subagent-views.js:21-40）。
 */
export function normalizeSubagentsSnapshot(value: unknown, threadId: string, loadedAtMs = Date.now()): ReaderSubagentsSnapshot {
  if (
    !isPlainRecord(value) ||
    value.ok !== true ||
    value.threadId !== threadId ||
    !Array.isArray(value.subagents) ||
    !value.subagents.every(isNonEmptyMenuItem) ||
    (value.completedSubagents != null && (!Array.isArray(value.completedSubagents) || !value.completedSubagents.every(isNonEmptyMenuItem)))
  ) {
    throw new Error(SUBAGENTS_INVALID_SNAPSHOT_MESSAGE);
  }
  const subagents = sortSubagentsByRecent(value.subagents as unknown as ReaderSubagentItem[]);
  const completedSubagents = Array.isArray(value.completedSubagents) ? sortSubagentsByRecent(value.completedSubagents as unknown as ReaderSubagentItem[]) : [];
  const completedSubagentCount = Number.isInteger(value.completedSubagentCount) ? (value.completedSubagentCount as number) : completedSubagents.length;
  return {
    threadId,
    subagents,
    completedSubagents,
    completedSubagentCount,
    subagentsComplete: asBoolean(value.subagentsComplete) ?? true,
    subagentsLoading: value.subagentsLoading === true,
    subagentsStale: value.subagentsStale === true,
    subagentsError: asString(value.subagentsError) ?? null,
    loadedAtMs,
  };
}

/**
 * 严格校验 /api/read/relatedThreads 会话菜单协议响应（按 6072e9be6 恢复 LP-0768：旧位置 assets/harness/session-menu.js:11-41）。
 */
export function validateSessionMenuResponse(value: unknown, threadId: string): Record<string, unknown> {
  if (
    !isPlainRecord(value) ||
    value.ok !== true ||
    value.threadId !== threadId ||
    !Array.isArray(value.subagents) ||
    !value.subagents.every(isNonEmptyMenuItem) ||
    (value.completedSubagents != null &&
      (!Array.isArray(value.completedSubagents) ||
        !value.completedSubagents.every(isNonEmptyMenuItem) ||
        value.completedSubagents.length !== value.completedSubagentCount)) ||
    !Array.isArray(value.sideThreads) ||
    !value.sideThreads.every(isNonEmptyMenuItem) ||
    (value.subagentsComplete != null && typeof value.subagentsComplete !== "boolean") ||
    (value.subagentsLoading != null && typeof value.subagentsLoading !== "boolean") ||
    (value.subagentsError != null && typeof value.subagentsError !== "string") ||
    (value.sideThreadsComplete != null && typeof value.sideThreadsComplete !== "boolean") ||
    (value.sideThreadsError != null && typeof value.sideThreadsError !== "string") ||
    !Number.isInteger(value.completedSubagentCount) ||
    (value.completedSubagentCount as number) < 0
  ) {
    throw new Error(SESSION_MENU_INVALID_FORMAT_MESSAGE);
  }
  return {
    ...value,
    subagents: [...value.subagents],
    completedSubagents: [...(Array.isArray(value.completedSubagents) ? value.completedSubagents : [])],
    sideThreads: [...value.sideThreads],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeProtocolString(value: unknown, maximum = 32768): value is string {
  return typeof value === "string" && value.length <= maximum;
}

/**
 * 校验变更协议中的仓库相对路径合法性（按 6072e9be6 恢复 LP-0268：旧位置 assets/harness/session-tools/changes-protocol.js:68-71）。
 * 拒绝绝对路径、反斜杠、冒号、NUL、"."、".."、".git" 段及尾部点/空格。
 */
export function isValidChangesRepositoryPath(value: unknown): value is string {
  return (
    isSafeProtocolString(value, 16384) &&
    (value === "" ||
      (!/[\\:\0]/.test(value) &&
        value.split("/").every(part => Boolean(part) && part !== "." && part !== ".." && part.toLowerCase() !== ".git" && !/[ .]$/.test(part))))
  );
}

/**
 * 严格校验 /api/workspace/changes 多仓库与单仓库兼容响应（按 6072e9be6 恢复 LP-0268：旧位置 changes-protocol.js:96-152）。
 */
export function validateChangesListResponse(raw: unknown): ReaderChangesPayload | null {
  if (!isPlainRecord(raw) || raw.ok === false || !Array.isArray(raw.files) || raw.files.length > 10000) return null;
  if (raw.root !== undefined && raw.root !== null && (!isSafeProtocolString(raw.root) || raw.root.length === 0)) return null;
  if (raw.truncated !== undefined && typeof raw.truncated !== "boolean") return null;
  if (raw.message !== undefined && raw.message !== null && !isSafeProtocolString(raw.message, 10000)) return null;

  const files: ReaderChangeEntry[] = [];
  for (const item of raw.files) {
    if (!isPlainRecord(item)) return null;
    if (!isSafeProtocolString(item.path) || item.path.length === 0) return null;
    if (item.status !== undefined && !isSafeProtocolString(item.status, 64)) return null;
    if (item.repository !== undefined && item.repository !== null && !isValidChangesRepositoryPath(item.repository)) return null;
    if (item.oldPath !== undefined && item.oldPath !== null && !isSafeProtocolString(item.oldPath)) return null;
    files.push({
      path: item.path,
      section: (typeof item.section === "string" && item.section ? item.section : "unstaged") as ReaderDiffSection,
      status: typeof item.status === "string" ? item.status : "M",
      ...(item.repository !== undefined && item.repository !== null ? { repository: item.repository as string } : {}),
      ...(item.oldPath !== undefined && item.oldPath !== null ? { oldPath: item.oldPath as string } : {}),
      ...(typeof item.additions === "number" && Number.isFinite(item.additions) ? { additions: item.additions } : {}),
      ...(typeof item.deletions === "number" && Number.isFinite(item.deletions) ? { deletions: item.deletions } : {}),
      ...(typeof item.binary === "boolean" ? { binary: item.binary } : {}),
    });
  }

  let repositories: ReaderChangeRepository[] | undefined;
  if (raw.repositories !== undefined && raw.repositories !== null) {
    if (!Array.isArray(raw.repositories) || raw.repositories.length > 256) return null;
    const seenPaths = new Set<string>();
    repositories = [];
    for (const repo of raw.repositories) {
      if (!isPlainRecord(repo) || !isValidChangesRepositoryPath(repo.path)) return null;
      if (repo.root !== undefined && (!isSafeProtocolString(repo.root) || repo.root.length === 0)) return null;
      if (repo.fileCount !== undefined && (typeof repo.fileCount !== "number" || !Number.isSafeInteger(repo.fileCount) || repo.fileCount < 0)) return null;
      if (repo.truncated !== undefined && typeof repo.truncated !== "boolean") return null;
      if (repo.error !== undefined && repo.error !== null && !isSafeProtocolString(repo.error, 10000)) return null;
      if (seenPaths.has(repo.path)) return null;
      seenPaths.add(repo.path);
      repositories.push({
        path: repo.path,
        root: typeof repo.root === "string" ? repo.root : "",
        ...(typeof repo.name === "string" ? { name: repo.name } : {}),
        ...(typeof repo.fileCount === "number" ? { fileCount: repo.fileCount } : {}),
        ...(typeof repo.truncated === "boolean" ? { truncated: repo.truncated } : {}),
        error: typeof repo.error === "string" ? repo.error : null,
        git: isPlainRecord(repo.git) ? (repo.git as ReaderGitBranchInfo) : null,
      });
    }
    if (files.some(file => typeof file.repository !== "string" || !seenPaths.has(file.repository))) return null;
  } else if (files.some(file => typeof file.repository === "string" && file.repository !== "")) {
    return null;
  }

  return {
    root: typeof raw.root === "string" ? raw.root : undefined,
    revision: typeof raw.revision === "string" ? raw.revision : undefined,
    truncated: raw.truncated === true,
    message: typeof raw.message === "string" ? raw.message : null,
    git: isPlainRecord(raw.git) ? (raw.git as ReaderGitBranchInfo) : null,
    ...(repositories ? { repositories } : {}),
    files,
  };
}

function isValidChangesDetailSide(side: unknown): boolean {
  if (side === undefined || side === null) return true;
  if (!isPlainRecord(side)) return false;
  if (typeof side.exists !== "boolean") return false;
  if (side.size !== undefined && (typeof side.size !== "number" || !Number.isFinite(side.size) || side.size < 0)) return false;
  if (side.mime !== undefined && side.mime !== null && !isSafeProtocolString(side.mime, 256)) return false;
  if (side.dataUrl !== undefined && side.dataUrl !== null) {
    if (typeof side.dataUrl !== "string" || !VALID_CHANGES_IMAGE_DATA_URL_RE.test(side.dataUrl)) return false;
  }
  return true;
}

/**
 * 严格校验 /api/workspace/change 详情响应（按 6072e9be6 恢复 LP-0268：旧位置 changes-protocol.js:154-204）。
 */
export function validateChangesDetailResponse(
  raw: unknown,
  target: { readonly path: string; readonly section: ReaderDiffSection; readonly repository?: string },
): ReaderDiffContent | null {
  if (!isPlainRecord(raw) || raw.ok === false) return null;
  if (raw.root !== undefined && raw.root !== null && (!isSafeProtocolString(raw.root) || raw.root.length === 0)) return null;
  if (raw.path !== undefined && raw.path !== target.path) return null;
  if (raw.section !== undefined && raw.section !== target.section) return null;
  if (raw.repository !== undefined && raw.repository !== null) {
    if (!isValidChangesRepositoryPath(raw.repository)) return null;
    if ((raw.repository || "") !== (target.repository || "")) return null;
  }
  if (raw.kind !== undefined && (!isSafeProtocolString(raw.kind, 32) || !VALID_DIFF_KINDS.has(raw.kind))) return null;
  if (raw.truncated !== undefined && typeof raw.truncated !== "boolean") return null;
  if (raw.diff !== undefined && raw.diff !== null && !isSafeProtocolString(raw.diff, MAX_DIFF_TEXT_BYTES)) return null;
  if (raw.message !== undefined && raw.message !== null && !isSafeProtocolString(raw.message, 10000)) return null;
  if (!isValidChangesDetailSide(raw.before) || !isValidChangesDetailSide(raw.after)) return null;

  return {
    path: typeof raw.path === "string" ? raw.path : target.path,
    section: (typeof raw.section === "string" ? raw.section : target.section) as ReaderDiffSection,
    repository: typeof raw.repository === "string" ? raw.repository : target.repository,
    diffText: typeof raw.diff === "string" ? raw.diff : "",
    binary: raw.kind === "binary" || raw.binary === true,
    truncated: raw.truncated === true,
    kind: (raw.kind as ReaderDiffContent["kind"]) ?? "text",
    before: (raw.before as ReaderDiffContent["before"]) ?? null,
    after: (raw.after as ReaderDiffContent["after"]) ?? null,
    message: typeof raw.message === "string" ? raw.message : null,
    root: typeof raw.root === "string" ? raw.root : undefined,
    revision: typeof raw.revision === "string" ? raw.revision : undefined,
    git: isPlainRecord(raw.git) ? (raw.git as ReaderGitBranchInfo) : null,
  };
}

export interface ReaderTargetIdentity {
  readonly scopeKey?: string;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly sourceThreadId?: string | null;
  readonly sourceProjectId?: string | null;
}

export interface ReaderCapabilities {
  readonly workspaceFilePreview?: boolean;
  readonly workspaceHtmlPreview?: boolean;
  readonly workspaceChangesLive?: boolean;
  readonly workspaceFilesLive?: boolean;
  readonly workspaceOpenIn?: boolean;
  readonly subagents?: boolean;
  readonly sideThreads?: boolean;
}

export interface OpenInTargetsResult {
  readonly root: string;
  readonly targets: readonly OpenInAppTarget[];
}

export interface ReaderControllerOptions {
  readonly transport: RuntimeTransport;
  readonly readerStore?: ReaderStoreHook;
  readonly changesCache?: ChangesLruCache;
  readonly now?: () => number;
  readonly randomId?: () => string;
  readonly sessionStorage?: SimpleStorageLike | null;
  readonly getAuthScope?: () => string;
  /** 按 6072e9be6 恢复（LP-0022）：连接代次标识，变化时立即退役旧代次关联会话缓存与在途请求 */
  readonly getRelatedScope?: () => string;
  readonly getCapabilities?: () => ReaderCapabilities;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  /** 侧边会话状态变更时同步通知外层关联会话菜单（LP-0201 按 6072e9be6 恢复：旧位置 reader-tabs.js:529） */
  readonly onSideThreadState?: (threadId: string, state: ReaderSideSessionData) => void;
  /** 侧边同文档面板完成已读确认时同步通知外层菜单（LP-0194 按 6072e9be6 恢复：旧位置 scripts/workspace-tabs.test.mjs:2253） */
  readonly onSideThreadRead?: (threadId: string) => void;
  /** 可选变更列表/详情请求超时毫秒数（默认 45_000ms，LP-0778） */
  readonly changesTimeoutMs?: number;
  /** 可选文件/目录读取请求超时毫秒数（默认 45_000ms，LP-0763） */
  readonly filesTimeoutMs?: number;
  /** 可选 409 状态冲突后自动刷新变更列表延迟毫秒数（默认 350ms，LP-0781） */
  readonly changesConflictRefreshDelayMs?: number;
  /** 可选划词选区判定回调（默认读取 DOM Selection，LP-0778） */
  readonly isReadingSelection?: (kind: "changes" | "diff") => boolean;
  /** 可选侧边会话未读抑制判定（默认合并 sidebarReadRefreshSuppressions 与 sidebarStore，LP-0682） */
  readonly isReadRefreshSuppressed?: (threadId: string) => boolean;
}

interface ResolvedScope {
  readonly scopeKey: string;
  readonly payload: { readonly threadId: string } | { readonly projectId: string };
  readonly projectCacheKey: string;
}

type ReaderDiffTarget = { readonly path: string; readonly section: ReaderDiffSection; readonly repository?: string };

const safeUrl = (v: unknown, check: (url: string) => boolean): string | undefined => (typeof v === "string" && check(v) ? v : undefined);
const buildChangeKey = (c: { readonly repository?: string; readonly section: ReaderDiffSection; readonly path: string }) =>
  JSON.stringify([normalizeReaderPath(c.repository), c.section, c.path]);
const splitChanges = (p: ReaderChangesPayload) => {
  const { files, ...meta } = p;
  return { files, meta };
};

// 只比较小型列表快照；本地采样时间不代表内容变化，不能让周期核对重置计时或重建列表。
function sameListSnapshot<T extends ReaderSubagentsSnapshot | ReaderTaskRecordsSnapshot>(previous: T | null | undefined, next: T) {
  return previous && JSON.stringify({ ...previous, loadedAtMs: 0 }) === JSON.stringify({ ...next, loadedAtMs: 0 });
}

function resolveScopeTarget(target: ReaderTargetIdentity): ResolvedScope | null {
  const scopeKey = target.scopeKey?.trim() || buildSessionScopeKey({ threadId: target.threadId, projectId: target.projectId });
  if (!scopeKey) return null;
  // 侧边正文文件与跨项目引用固定使用显式来源身份，严禁借用当前活动会话。
  const effectiveThreadId = target.sourceThreadId?.trim() || (!target.sourceProjectId && target.threadId?.trim()) || "";
  const effectiveProjectId = target.sourceProjectId?.trim() || (!effectiveThreadId ? target.projectId?.trim() || "" : "");
  if (effectiveThreadId) return { scopeKey, payload: { threadId: effectiveThreadId }, projectCacheKey: `thread:${effectiveThreadId}` };
  if (effectiveProjectId) return { scopeKey, payload: { projectId: effectiveProjectId }, projectCacheKey: `project:${effectiveProjectId}` };
  return null;
}

function parseRawFileEntries(rawFiles: unknown): ReaderFileEntry[] {
  const list: ReaderFileEntry[] = [];
  for (const raw of asArray(rawFiles)) {
    const rec = asRecord(raw);
    const path = asString(rec.path) ?? "";
    const name = asString(rec.name) ?? "";
    if (!path || !name) continue;
    const rawRepo = rec.repository && typeof rec.repository === "object" ? asRecord(rec.repository) : null;
    const repoName = rawRepo ? asOptionalString(rawRepo.name) : undefined;
    const repository = repoName
      ? {
          name: repoName,
          git: (rawRepo?.git as ReaderFileEntry["repository"] extends infer R ? (R extends { git?: infer G } ? G : never) : never) ?? null,
        }
      : undefined;
    list.push({
      path,
      name,
      isDirectory: rec.kind === "directory" || rec.isDirectory === true,
      kind: asOptionalString(rec.kind),
      size: asOptionalNumber(rec.size),
      ...(rec.ignored === true ? { ignored: true } : {}),
      repository,
      absolutePath: asString(rec.absolutePath),
    });
  }
  return list;
}

function normalizeDirectoryEntries(rawFiles: unknown): ReaderFileEntry[] {
  const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  return parseRawFileEntries(rawFiles).sort((a, b) =>
    a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : collator.compare(a.name, b.name) || collator.compare(a.path, b.path),
  );
}

/** 搜索结果归一化：严格保留后端 `PathRanker` 返回的多维相关性排序，禁止二次按字母序覆盖。 */
function normalizeSearchEntries(rawFiles: unknown): ReaderFileEntry[] {
  return parseRawFileEntries(rawFiles);
}

function normalizeFilePreview(raw: Record<string, unknown>, requestedPath: string, enhanced = true): ReaderFileContent {
  const kind = asString(raw.kind) ?? "text";
  const rawSize = asOptionalNumber(raw.size) ?? 0;
  // 按 6072e9be6 恢复（LP-0764）：旧位置 assets/harness/session-files.js:1879-1880，
  // 旧版 Harness 不支持 workspaceFilePreview 且文件超 4 MiB 截断时补齐降级提示文案。
  const isLegacyLargeTruncated = !enhanced && raw.truncated === true && rawSize > 4 * 1024 * 1024;
  const rawMessage = asOptionalString(raw.message);
  const resolvedMessage =
    isLegacyLargeTruncated && kind !== "binary" && kind !== "unsupported"
      ? rawMessage && rawMessage.includes("更新 Harness 后可使用分块预览")
        ? rawMessage
        : `${rawMessage || "仅显示部分内容"}；更新 Harness 后可使用分块预览。`
      : rawMessage;
  const base: ReaderFileContent = {
    path: asOptionalString(raw.path) ?? requestedPath,
    root: asOptionalString(raw.root),
    text: asString(raw.text) ?? "",
    size: asOptionalNumber(raw.size),
    truncated: asBoolean(raw.truncated),
    revision: asString(raw.revision),
    fileVersion: kind === "directory" ? undefined : asOptionalString(raw.fileVersion),
    outsideWorkspace: asBoolean(raw.outsideWorkspace),
    message: resolvedMessage,
    legacyLargeFile: raw.legacyLargeFile === true || isLegacyLargeTruncated,
    absolutePath: asString(raw.absolutePath),
    pdfTextAvailable: asBoolean(raw.pdfTextAvailable),
  };
  if (kind === "textWindow") {
    const start = asOptionalNumber(raw.start) ?? 0;
    const end = asOptionalNumber(raw.end) ?? 0;
    return {
      ...base,
      previewKind: "text-window",
      windowStart: start,
      windowEnd: end,
      windowFirst: asOptionalNumber(raw.first) ?? 0,
      windowChunks: [{ start, end, text: base.text }],
      totalBytes: asOptionalNumber(raw.size) ?? 0,
    };
  }
  if (kind === "image" || kind === "picture") {
    // 对齐 I-10 & 6072e9be6:file-preview.js:248：工作区文件图片预览经静态 SVG XML 净化后放行安全 SVG 与 ICO
    const allowImageWithSvg = (url: string) => isSafeImageSourceUrl(url, undefined, { allowSvg: true });
    const dataUrl = safeUrl(raw.dataUrl, allowImageWithSvg);
    return {
      ...base,
      previewKind: "image",
      imageUrl: safeUrl(raw.resource, allowImageWithSvg) ?? dataUrl,
      dataUrl,
      thumbnailUrl: safeUrl(raw.thumbnail, allowImageWithSvg),
      mime: asOptionalString(raw.mime),
      width: asOptionalNumber(raw.width),
      height: asOptionalNumber(raw.height),
    };
  }
  if (kind === "media") {
    const mime = asString(raw.mime) ?? "";
    return {
      ...base,
      previewKind: mime.toLowerCase().startsWith("video/") ? "video" : "audio",
      mime,
      mediaUrl: safeUrl(raw.resource, isSafeMediaStreamUrl),
      posterUrl: safeUrl(raw.poster, isSafeImageSourceUrl),
      duration: asOptionalNumber(raw.duration),
      width: asOptionalNumber(raw.width),
      height: asOptionalNumber(raw.height),
    };
  }
  if (kind === "pdfPage") {
    return {
      ...base,
      previewKind: "pdf",
      document: {
        format: "pdf",
        page: asOptionalNumber(raw.page) ?? 0,
        totalPages: asOptionalNumber(raw.pages) ?? 0,
        pageImageUrl: safeUrl(raw.dataUrl, isSafeImageSourceUrl),
        pdfTextAvailable: raw.pdfTextAvailable === true,
        pdfTextMode: raw.pdfTextMode === true,
        truncated: raw.truncated === true,
      },
    };
  }
  if (kind === "spreadsheet") {
    return {
      ...base,
      previewKind: "spreadsheet",
      spreadsheet: {
        sheets: asArray(raw.sheets),
        activeSheetIndex: asOptionalNumber(asRecord(raw.paging).sheet) ?? 0,
      },
    };
  }
  if (kind === "document") {
    const isPdf = raw.pdfTextMode === true;
    return {
      ...base,
      previewKind: isPdf ? "pdf" : "document",
      document: {
        format: isPdf ? "pdf" : "document",
        sections: asArray(raw.sections),
        page: asOptionalNumber(asRecord(raw.paging).page),
        pdfTextMode: isPdf,
        truncated: raw.truncated === true,
      },
    };
  }
  if (kind === "directory") {
    return {
      ...base,
      previewKind: "directory",
      root: asOptionalString(raw.root),
      directoryEntries: normalizeDirectoryEntries(raw.files),
    };
  }
  if (kind === "archive") {
    return {
      ...base,
      previewKind: "archive",
      archive: {
        items: asArray(raw.items),
        count: asOptionalNumber(raw.count) ?? 0,
        page: asOptionalNumber(raw.page) ?? 0,
        pages: asOptionalNumber(raw.pages) ?? 1,
      },
    };
  }
  if (kind === "binary" || kind === "unsupported") {
    // 按 6072e9be6 恢复（LP-0745）：旧位置 assets/harness/session-files.js:1990-1993，保留服务端原始消息（空则交由降级卡按格式归一化）并标记旧服务大文件。
    const rawSize = asOptionalNumber(raw.size) ?? 0;
    return {
      ...base,
      previewKind: "unavailable",
      binary: kind === "binary",
      format: asOptionalString(raw.format),
      unavailableReason: asOptionalString(raw.message),
      unavailableHint: asOptionalString(raw.hint),
      legacyLargeFile: raw.legacyLargeFile === true || (!enhanced && raw.truncated === true && rawSize > 4 * 1024 * 1024),
    };
  }
  return base;
}

function normalizeRelatedSnapshot(
  raw: Record<string, unknown>,
  threadId: string,
  loadedAtMs: number,
  isReadSuppressed?: (id: string) => boolean,
): SideSessionMenuSnapshot {
  // 用户要求（2026-12-17）：子智能体分组内统一按最近执行的倒序排列（兼容旧服务端或本地快照）。
  const subagents = sortSubagentsByRecent(asArray<ReaderSubagentItem>(raw.subagents));
  const completedSubagents = sortSubagentsByRecent(asArray<ReaderSubagentItem>(raw.completedSubagents));
  const sideThreads: ReaderSideSessionData[] = [];
  for (const entry of asArray(raw.sideThreads)) {
    const rec = asRecord(entry);
    const id = asOptionalString(rec.id) ?? asOptionalString(rec.threadId);
    if (!id) continue;
    // 按 6072e9be6 恢复（LP-0201 / LP-0682）：完整保留高优先级状态字段，并应用 sidebarReadRefreshSuppressions 未读抑制过滤（旧位置 related.js:670）。
    const suppressed = isReadSuppressed?.(id) === true;
    const hasUnread = suppressed ? false : rec.hasUnreadTurn === true || rec.unread === true;
    sideThreads.push({
      threadId: id,
      parentThreadId: asOptionalString(rec.parentThreadId) ?? threadId,
      title: asString(rec.title),
      ephemeral: asBoolean(rec.ephemeral),
      canPersist: rec.canPersist === true,
      running: rec.running === true,
      unread: hasUnread,
      hasUnreadTurn: suppressed ? false : typeof rec.hasUnreadTurn === "boolean" ? rec.hasUnreadTurn : hasUnread,
      externalWriter: rec.externalWriter === true,
      ...(rec.status !== undefined ? { status: rec.status } : {}),
      ...(typeof rec.waiting === "boolean" ? { waiting: rec.waiting } : {}),
      ...(Array.isArray(rec.requests) ? { requests: rec.requests as ReaderSideSessionData["requests"] } : {}),
      ...(rec.lastTurnOutcome && typeof rec.lastTurnOutcome === "object"
        ? { lastTurnOutcome: rec.lastTurnOutcome as ReaderSideSessionData["lastTurnOutcome"] }
        : {}),
      ...(Array.isArray(rec.backgroundTaskItems) ? { backgroundTaskItems: rec.backgroundTaskItems } : {}),
      ...(rec.backgroundTasks !== undefined ? { backgroundTasks: rec.backgroundTasks as ReaderSideSessionData["backgroundTasks"] } : {}),
      ...(rec.displayStatus && typeof rec.displayStatus === "object" ? { displayStatus: rec.displayStatus as ReaderSideSessionData["displayStatus"] } : {}),
      ...(rec.presence && typeof rec.presence === "object" ? { presence: rec.presence as ReaderSideSessionData["presence"] } : {}),
      scheduledMessageSummary:
        typeof rec.scheduledMessageSummary === "string" || (rec.scheduledMessageSummary && typeof rec.scheduledMessageSummary === "object")
          ? (rec.scheduledMessageSummary as ReaderSideSessionData["scheduledMessageSummary"])
          : null,
      scheduledMessageRevision: asOptionalNumber(rec.scheduledMessageRevision),
    });
  }
  return {
    threadId,
    subagents,
    completedSubagents,
    sideThreads,
    completedSubagentCount: asOptionalNumber(raw.completedSubagentCount) ?? completedSubagents.length,
    subagentsComplete: asBoolean(raw.subagentsComplete) ?? true,
    subagentsLoading: raw.subagentsLoading === true,
    subagentsError: asString(raw.subagentsError) ?? null,
    sideThreadsComplete: asBoolean(raw.sideThreadsComplete) ?? true,
    sideThreadsError: asString(raw.sideThreadsError) ?? null,
    canCreateSideThread: raw.canCreateSideThread !== false,
    loadedAtMs,
  };
}

const activeReaderControllers = new Set<ReaderRuntimeController>();

/** 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:2175-2207，跟踪文件分段/格式分页读取态与非 401 重开资格。 */
export interface FileWindowReadState {
  readonly loading: boolean;
  readonly isWindowOrFormatError?: boolean;
  readonly errorStatus?: number;
}

const fileWindowReadStates = new Map<string, FileWindowReadState>();

export function getFileWindowReadState(scopeKey: string, tabId: string): FileWindowReadState | null {
  return fileWindowReadStates.get(`${scopeKey}::${tabId}`) ?? null;
}

/**
 * 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:1766-1811，
 * 供文件树视图直接调用活跃控制器的后端全项目递归搜索（POST /api/workspace/files 带 query）与 root 一致性缓存命中。
 */
export function searchWorkspaceProjectFiles(
  target: ReaderTargetIdentity,
  query: string,
  signal?: AbortSignal,
  opts?: { readonly includeIgnored?: boolean },
): Promise<ReaderFilesPayload | null> {
  for (const controller of activeReaderControllers) {
    if (!controller.isDisposed()) {
      return controller.searchProjectFiles(target, query, { signal, includeIgnored: opts?.includeIgnored });
    }
  }
  return Promise.resolve(null);
}

export function peekWorkspaceProjectSearchCache(
  target: ReaderTargetIdentity,
  query: string,
  expectedRoot?: string | null,
  opts?: { readonly includeIgnored?: boolean },
): ReaderFilesPayload | null {
  for (const controller of activeReaderControllers) {
    if (!controller.isDisposed()) {
      return controller.peekProjectFileSearchCache(target, query, expectedRoot, opts);
    }
  }
  return null;
}

export interface FlattenedFileTreeRow {
  readonly rowKind?: "entry" | "status";
  readonly entry: ReaderFileEntry;
  readonly normalizedPath: string;
  readonly depth: number;
  readonly expanded: boolean;
  readonly statusKind?: "loading" | "error";
  readonly statusText?: string;
}

export interface FlattenFileTreeOptions {
  readonly pendingDirs?: ReadonlySet<string>;
  readonly dirErrors?: Readonly<Record<string, string>>;
  readonly showUnloadedPlaceholder?: boolean;
}

export interface WorkspaceDirectoryLoadState {
  readonly pending: ReadonlySet<string>;
  readonly errors: Readonly<Record<string, string>>;
}

const EMPTY_DIR_LOAD_STATE: WorkspaceDirectoryLoadState = { pending: new Set<string>(), errors: {} };
const directoryLoadStateListeners = new Map<string, Set<() => void>>();

function notifyDirectoryLoadListeners(tabKey: string): void {
  const listeners = directoryLoadStateListeners.get(tabKey);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

/** 按 6072e9be6 恢复（LP-0762）：旧位置 assets/harness/session-files.js:1195-1203，解析浏览器打开所需的文件请求路径（兼容工作区外路径）。 */
export function resolveWorkspaceFileRequestPath(
  value?: { readonly path?: string; readonly root?: string; readonly outsideWorkspace?: boolean } | null,
  routePath?: string | null,
): string {
  if (value?.outsideWorkspace) {
    if (typeof routePath === "string" && routePath) return routePath;
    if (typeof value.root === "string" && value.root && typeof value.path === "string" && value.path) {
      return `${value.root.replace(/[\\/]+$/u, "")}/${value.path.replace(/^\/+/u, "")}`;
    }
  }
  return value?.path || routePath || "";
}

/** 按 6072e9be6 恢复（LP-0767）：不可变地将懒加载到的子目录条目合并回文件树对应节点。 */
export function mergeLoadedDirectoryChildren(
  nodes: ReadonlyArray<ReaderFileEntry>,
  dirPath: string,
  children: ReadonlyArray<ReaderFileEntry>,
): ReadonlyArray<ReaderFileEntry> {
  const target = normalizeReaderPath(dirPath);
  if (!target) return nodes;
  let changed = false;
  const walk = (items: ReadonlyArray<ReaderFileEntry>): ReadonlyArray<ReaderFileEntry> => {
    let next: ReaderFileEntry[] | undefined;
    for (let i = 0; i < items.length; i += 1) {
      const node = items[i];
      if (!node || !node.isDirectory) continue;
      const nodePath = normalizeReaderPath(node.path);
      if (nodePath === target) {
        changed = true;
        next ??= items.slice();
        next[i] = { ...node, children };
        continue;
      }
      if (Array.isArray(node.children) && node.children.length > 0 && (target.startsWith(`${nodePath}/`) || nodePath === "/")) {
        const nextChildren = walk(node.children);
        if (nextChildren !== node.children) {
          changed = true;
          next ??= items.slice();
          next[i] = { ...node, children: nextChildren };
        }
      }
    }
    return next ?? items;
  };
  const updated = walk(nodes);
  return changed ? updated : nodes;
}

function buildFilesTabTarget(tab: Pick<ReaderTab, "scopeKey" | "sourceThreadId" | "sourceProjectId">): ReaderTargetIdentity {
  const scopeKey = tab.scopeKey;
  return {
    scopeKey,
    threadId: scopeKey.startsWith("thread:") ? scopeKey.slice(7) : undefined,
    projectId: scopeKey.startsWith("new:") ? scopeKey.slice(4) : undefined,
    sourceThreadId: tab.sourceThreadId,
    sourceProjectId: tab.sourceProjectId,
  };
}

/** 按 6072e9be6 恢复（LP-0767）：读取当前文件树标签的目录懒加载状态（在途目录与失败提示）。 */
export function getWorkspaceDirectoryLoadState(scopeKey: string, tabId: string): WorkspaceDirectoryLoadState {
  for (const controller of activeReaderControllers) {
    if (!controller.isDisposed()) {
      const state = controller.getDirectoryLoadState(scopeKey, tabId);
      if (state) return state;
    }
  }
  return EMPTY_DIR_LOAD_STATE;
}

/** 按 6072e9be6 恢复（LP-0767）：订阅指定文件树标签的子目录懒加载状态变化。 */
export function subscribeWorkspaceDirectoryLoadState(scopeKey: string, tabId: string, listener: () => void): () => void {
  const key = `${scopeKey}::${tabId}`;
  let bucket = directoryLoadStateListeners.get(key);
  if (!bucket) {
    bucket = new Set();
    directoryLoadStateListeners.set(key, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = directoryLoadStateListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) directoryLoadStateListeners.delete(key);
  };
}

/** 按 6072e9be6 恢复（LP-0767）：展开尚未加载子项的目录时，通过活跃阅读器控制器按需请求子目录。 */
export function loadWorkspaceDirectoryChildren(
  tab: Pick<ReaderTab, "id" | "scopeKey" | "sourceThreadId" | "sourceProjectId">,
  dirPath: string,
): Promise<ReadonlyArray<ReaderFileEntry> | null> {
  const target = buildFilesTabTarget(tab);
  for (const controller of activeReaderControllers) {
    if (!controller.isDisposed()) {
      return controller.loadDirectoryChildren(target, tab.id, dirPath);
    }
  }
  return Promise.resolve(null);
}

/** 按 6072e9be6 恢复（LP-0762）：非根子目录文件视图点击「上级目录」时，通过活跃阅读器控制器回退父目录。 */
export function navigateWorkspaceFilesDirectory(
  tab: Pick<ReaderTab, "id" | "scopeKey" | "sourceThreadId" | "sourceProjectId">,
  nextPath: string,
): Promise<ReaderFilesPayload | null> {
  const target = buildFilesTabTarget(tab);
  for (const controller of activeReaderControllers) {
    if (!controller.isDisposed()) {
      return controller.navigateFilesDirectory(target, tab.id, nextPath);
    }
  }
  return Promise.resolve(null);
}

/**
 * 将可见文件树展平为一维虚拟滚动列表，支持 2,000+ 文件 60fps 滚动渲染。
 * 按 6072e9be6 恢复（LP-0767）：旧位置 assets/harness/session-files.js:1730-1740，
 * 展开尚未加载子项（children === undefined）的目录时在子层级输出「正在读取目录…」或失败状态行。
 */
export function flattenVisibleFileTree(
  nodes: ReadonlyArray<ReaderFileEntry>,
  expandedSet: ReadonlySet<string>,
  isFiltering: boolean,
  options?: FlattenFileTreeOptions,
): ReadonlyArray<FlattenedFileTreeRow> {
  const flat: FlattenedFileTreeRow[] = [];
  const pendingDirs = options?.pendingDirs;
  const dirErrors = options?.dirErrors;
  const showUnloadedPlaceholder = options?.showUnloadedPlaceholder === true;
  const walk = (items: ReadonlyArray<ReaderFileEntry>, depth: number) => {
    for (const node of items) {
      const normalizedPath = normalizeReaderPath(node.path);
      const expanded = node.isDirectory ? isFiltering || expandedSet.has(normalizedPath) : false;
      flat.push({ rowKind: "entry", entry: node, normalizedPath, depth, expanded });
      if (node.isDirectory && expanded) {
        if (Array.isArray(node.children)) {
          if (node.children.length > 0) walk(node.children, depth + 1);
        } else if (!isFiltering) {
          const errorText = dirErrors?.[normalizedPath];
          if (errorText) {
            flat.push({
              rowKind: "status",
              statusKind: "error",
              statusText: errorText,
              entry: node,
              normalizedPath: `__dir-error__:${normalizedPath}`,
              depth: depth + 1,
              expanded: false,
            });
          } else if (pendingDirs?.has(normalizedPath) || showUnloadedPlaceholder) {
            flat.push({
              rowKind: "status",
              statusKind: "loading",
              statusText: "正在读取目录…",
              entry: node,
              normalizedPath: `__dir-loading__:${normalizedPath}`,
              depth: depth + 1,
              expanded: false,
            });
          }
        }
      }
    }
  };
  walk(nodes, 0);
  return flat;
}

// 按 6072e9be6 恢复（LP-0761）：旧位置 assets/harness/session-files.js:104-173 & ui/dom.js:110-189。
const WORKSPACE_LONG_PRESS_MS = 500;
const WORKSPACE_LONG_PRESS_MOVE_LIMIT_PX = 10;
const WORKSPACE_CLICK_SUPPRESS_MS = 1200;
const WORKSPACE_CONTEXTMENU_DEDUPE_MS = 800;
// 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:2371，项目文件递归搜索 180ms 防抖。
const FILE_SEARCH_DEBOUNCE_MS = 180;

export interface WorkspaceRowContextGestureCallbacks {
  readonly onItemContextMenu?: (event: any, target: any) => void;
  readonly onItemHoverPrefetch?: (target: any) => void;
  readonly onItemImmediatePrefetch?: (target: any) => void;
  readonly onItemHoverCancel?: () => void;
}

export interface WorkspaceRowContextGestureController {
  readonly syncCallbacks: (callbacks: WorkspaceRowContextGestureCallbacks) => void;
  readonly onPointerDown: (event: any, target: any, allowPrefetch: boolean) => void;
  readonly onPointerMove: (event: any) => void;
  readonly onPointerUp: (event: any) => void;
  readonly onPointerCancel: () => void;
  readonly onContextMenu: (event: any, target: any) => void;
  readonly onKeyDown: (event: any, target: any) => void;
  readonly shouldSuppressClick: (target: any) => boolean;
  readonly dispose: () => void;
}

function workspaceContextTargetKey(target: {
  readonly kind?: string;
  readonly repository?: string;
  readonly section?: string;
  readonly path?: string;
}): string {
  return `${target.kind ?? ""}::${target.repository ?? ""}::${target.section ?? ""}::${target.path ?? ""}`;
}

/**
 * 按 6072e9be6 恢复（LP-0761 / LP-0810）：旧位置 assets/harness/session-files.js:104-173 & ui/dom.js:98-191，
 * 复用 markdown.ts 导出的统一长按指针内核 createLongPressPointerController，处理右键按下零延迟预热、
 * 触屏/笔 500ms 长按（10px 移动取消、捕获期滚动取消、[hidden]/[inert] 祖先拦截、pointerup 阻断传播、
 * 1200ms 一次性点击抑制、800ms 防重复 contextmenu）与 ContextMenu/Shift+F10 键盘菜单。
 */
export function createWorkspaceRowContextGesture(initialCallbacks: WorkspaceRowContextGestureCallbacks = {}): WorkspaceRowContextGestureController {
  let callbacks = initialCallbacks;
  let activeKey = "";
  let activeTarget: any = null;
  let activeElement: any = null;
  const suppressedUntilByKey = new Map<string, number>();

  const triggerImmediatePrefetch = (target: any, allowPrefetch: boolean) => {
    if (!allowPrefetch) return;
    callbacks.onItemHoverCancel?.();
    (callbacks.onItemImmediatePrefetch ?? callbacks.onItemHoverPrefetch)?.(target);
  };

  const canOpenCurrentTarget = (): boolean => {
    const el = activeElement;
    if (!el) return true;
    if ("isConnected" in el && !el.isConnected) return false;
    if (typeof el.closest === "function" && (el.closest("[hidden]") || el.closest("[inert]"))) return false;
    return true;
  };

  const longPress = createLongPressPointerController<any>({
    delayMs: WORKSPACE_LONG_PRESS_MS,
    moveThresholdPx: WORKSPACE_LONG_PRESS_MOVE_LIMIT_PX,
    suppressClickMs: WORKSPACE_CLICK_SUPPRESS_MS,
    cancelOnScroll: true,
    suppressClickOnCancel: false,
    canTrigger: event => event.isPrimary !== false && event.button === 0 && (event.pointerType === "touch" || event.pointerType === "pen"),
    canOpen: canOpenCurrentTarget,
    onSuppressClick: untilMs => {
      if (activeKey) suppressedUntilByKey.set(activeKey, untilMs);
    },
    onClearSuppressClick: () => {
      if (activeKey) suppressedUntilByKey.delete(activeKey);
    },
    onLongPress: ({ x, y }) => {
      const target = activeTarget;
      const currentTarget = activeElement;
      if (!target) return;
      callbacks.onItemContextMenu?.(
        {
          currentTarget,
          clientX: x,
          clientY: y,
          preventDefault() {},
          stopPropagation() {},
        },
        target,
      );
    },
  });

  return {
    syncCallbacks(next) {
      callbacks = next;
    },
    onPointerDown(event, target, allowPrefetch) {
      if (event.button === 2) {
        triggerImmediatePrefetch(target, allowPrefetch);
        return;
      }
      if (event.isPrimary === false || event.button !== 0 || (event.pointerType !== "touch" && event.pointerType !== "pen")) {
        return;
      }
      longPress.cancel(false);
      activeKey = workspaceContextTargetKey(target);
      activeTarget = target;
      activeElement = event.currentTarget ?? null;
      triggerImmediatePrefetch(target, allowPrefetch);
      longPress.handlePointerDown(event);
    },
    onPointerMove(event) {
      longPress.handlePointerMove(event);
    },
    onPointerUp(event) {
      longPress.handlePointerUp(event);
    },
    onPointerCancel() {
      longPress.handlePointerCancel();
    },
    onContextMenu(event, target) {
      callbacks.onItemHoverCancel?.();
      const alreadyOpened = longPress.wasRecentlyOpened(WORKSPACE_CONTEXTMENU_DEDUPE_MS);
      longPress.cancel(alreadyOpened);
      if (alreadyOpened) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      callbacks.onItemContextMenu?.(event, target);
    },
    onKeyDown(event, target) {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      callbacks.onItemHoverCancel?.();
      longPress.cancel(false);
      event.preventDefault();
      event.stopPropagation();
      callbacks.onItemContextMenu?.(
        {
          currentTarget: event.currentTarget,
          clientX: 0,
          clientY: 0,
          preventDefault: () => event.preventDefault(),
          stopPropagation: () => event.stopPropagation(),
        },
        target,
      );
    },
    shouldSuppressClick(target) {
      const key = workspaceContextTargetKey(target);
      const until = suppressedUntilByKey.get(key) ?? 0;
      if (until > Date.now()) {
        suppressedUntilByKey.delete(key);
        return true;
      }
      if (until > 0) suppressedUntilByKey.delete(key);
      return false;
    },
    dispose() {
      longPress.cancel(false);
      activeKey = "";
      activeTarget = null;
      activeElement = null;
    },
  };
}

export interface ProjectFileSearchState {
  readonly searching: boolean;
  readonly matches: ReadonlyArray<ReaderFileEntry> | null;
  readonly truncated: boolean;
  readonly error: string | null;
  readonly autoIncludedIgnored?: boolean;
  readonly ignoredMatchCount?: number;
}

export interface ProjectFileSearchDriver {
  readonly updateQuery: (
    query: string,
    opts: {
      readonly includeIgnored?: boolean;
      readonly immediate?: boolean;
      readonly onSearchFiles?: (query: string, signal: AbortSignal, opts?: { readonly includeIgnored?: boolean }) => Promise<ReaderFilesPayload | null>;
      readonly peekCachedSearch?: (query: string, opts?: { readonly includeIgnored?: boolean }) => ReaderFilesPayload | null;
    },
  ) => Promise<void> | undefined;
  readonly cancel: () => void;
  readonly reset: () => void;
  readonly navigateParent: (
    tab: Pick<ReaderTab, "id" | "scopeKey" | "sourceThreadId" | "sourceProjectId">,
    nextPath: string,
  ) => Promise<ReaderFilesPayload | null>;
  readonly loadDirChildren: (
    tab: Pick<ReaderTab, "id" | "scopeKey" | "sourceThreadId" | "sourceProjectId">,
    dirPath: string,
  ) => Promise<ReadonlyArray<ReaderFileEntry> | null>;
  readonly getDirLoadState: (scopeKey: string, tabId: string) => WorkspaceDirectoryLoadState;
  readonly subscribeDirLoadState: (scopeKey: string, tabId: string, listener: () => void) => () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:1766-1815,2367-2382，
 * 180ms 防抖发起全项目后端递归搜索（显式切换「包含忽略项」时支持 immediate 零延迟重查），递增 epoch 并中止旧请求。
 */
export function createProjectFileSearchDriver(onStateChange: (next: ProjectFileSearchState) => void): ProjectFileSearchDriver {
  const idleState: ProjectFileSearchState = {
    searching: false,
    matches: null,
    truncated: false,
    error: null,
    autoIncludedIgnored: false,
    ignoredMatchCount: 0,
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let epoch = 0;
  let controller: AbortController | null = null;
  let lastQueryLower = "";
  let currentState: ProjectFileSearchState = idleState;

  const emit = (patch: Partial<ProjectFileSearchState>) => {
    currentState = { ...currentState, ...patch };
    onStateChange(currentState);
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    epoch += 1;
    controller?.abort();
    controller = null;
  };

  const reset = () => {
    cancel();
    lastQueryLower = "";
    currentState = idleState;
    onStateChange(currentState);
  };

  return {
    cancel,
    reset,
    navigateParent: (tab, nextPath) => navigateWorkspaceFilesDirectory(tab, nextPath),
    loadDirChildren: (tab, dirPath) => loadWorkspaceDirectoryChildren(tab, dirPath),
    getDirLoadState: (scopeKey, tabId) => getWorkspaceDirectoryLoadState(scopeKey, tabId),
    subscribeDirLoadState: (scopeKey, tabId, listener) => subscribeWorkspaceDirectoryLoadState(scopeKey, tabId, listener),
    updateQuery(query, { includeIgnored = false, immediate = false, onSearchFiles, peekCachedSearch }) {
      cancel();
      const normalized = query.trim();
      if (!normalized) {
        lastQueryLower = "";
        emit(idleState);
        return;
      }
      if (!onSearchFiles) {
        emit({ searching: false });
        return;
      }
      const nextLower = normalized.toLowerCase();
      const relatedToPrev = Boolean(lastQueryLower) && (nextLower.startsWith(lastQueryLower) || lastQueryLower.startsWith(nextLower));
      lastQueryLower = nextLower;
      const instantCached = peekCachedSearch?.(normalized, { includeIgnored }) ?? null;
      // 搜索防抖期间点亮内联微旋转环；从空查询或无关旧词切换且未命中本地缓存时立即清空旧 matches，彻底杜绝闪现上一次搜索结果（P1-R2-1）。
      if (instantCached) {
        emit({
          searching: true,
          error: null,
          matches: instantCached.files,
          truncated: instantCached.truncated === true,
          autoIncludedIgnored: instantCached.autoIncludedIgnored === true,
          ignoredMatchCount: instantCached.ignoredMatchCount ?? 0,
        });
      } else if (!relatedToPrev) {
        emit({ ...idleState, searching: true });
      } else {
        emit({ searching: true, error: null });
      }
      const activeEpoch = ++epoch;
      const runRequest = () => {
        timer = null;
        if (activeEpoch !== epoch) return;
        const cached = peekCachedSearch?.(normalized, { includeIgnored }) ?? null;
        if (cached) {
          emit({
            matches: cached.files,
            truncated: cached.truncated === true,
            autoIncludedIgnored: cached.autoIncludedIgnored === true,
            ignoredMatchCount: cached.ignoredMatchCount ?? 0,
          });
        }
        const nextController = new AbortController();
        controller = nextController;
        return Promise.resolve(onSearchFiles(normalized, nextController.signal, { includeIgnored }))
          .then(result => {
            if (activeEpoch !== epoch || nextController.signal.aborted) return;
            if (result) {
              emit({
                matches: result.files,
                truncated: result.truncated === true,
                autoIncludedIgnored: result.autoIncludedIgnored === true,
                ignoredMatchCount: result.ignoredMatchCount ?? 0,
                error: null,
              });
            }
          })
          .catch(error => {
            if (activeEpoch !== epoch || isAbortError(error)) return;
            emit({ error: extractRawErrorMessage(error) || "搜索项目文件失败。" });
          })
          .finally(() => {
            if (activeEpoch === epoch) emit({ searching: false });
          });
      };
      if (immediate) {
        return runRequest();
      }
      timer = setTimeout(runRequest, FILE_SEARCH_DEBOUNCE_MS);
      return undefined;
    },
  };
}

export interface FileWindowLocalError {
  readonly message: string;
  readonly isUnauthorized: boolean;
}

/** 按 6072e9be6 恢复（LP-0766）：提取大文本分段/格式分页异常信息与 401 状态标记，供界面决定是否展示「重新打开」按钮。 */
export function parseFileWindowRequestError(error: unknown): FileWindowLocalError {
  const rec = error && typeof error === "object" ? (error as { status?: number; code?: number; message?: string }) : null;
  const status = typeof rec?.status === "number" ? rec.status : typeof rec?.code === "number" ? rec.code : undefined;
  const message = typeof rec?.message === "string" && rec.message.trim() ? rec.message.trim() : "读取文件内容失败。";
  return { message, isUnauthorized: status === 401 };
}

/** 按 6072e9be6 恢复（LP-0761）：旧位置 assets/harness/session-files.js:839-844，文件与变更预览共用的第二行渐进收展壳内联样式。 */
export const PREVIEW_CONTROLS_SHELL_STYLE = {
  display: "grid",
  gridTemplateRows: "minmax(0, var(--preview-controls-rows, 1fr))",
  opacity: "var(--preview-controls-reveal, 1)",
  transition: "grid-template-rows .10s ease-out, opacity .10s ease-out",
} as const;

export function resolveFileWindowBannerState(params: {
  readonly scopeKey: string;
  readonly tabId: string;
  readonly tabErrorMessage: string | null;
  readonly formatLoading: boolean;
  readonly autoLoadingDir: "prev" | "next" | null;
  readonly localWindowError: FileWindowLocalError | null;
}) {
  const ctrlState = getFileWindowReadState(params.scopeKey, params.tabId);
  const isWindowOrFormatLoading = params.formatLoading || params.autoLoadingDir !== null || ctrlState?.loading === true;
  const isWindowOrFormatError = Boolean(params.localWindowError || (ctrlState?.isWindowOrFormatError && params.tabErrorMessage));
  const windowOrFormatUnauthorized = params.localWindowError ? params.localWindowError.isUnauthorized : ctrlState?.errorStatus === 401;
  const effectiveErrorMessage = params.localWindowError?.message || params.tabErrorMessage;
  const canShowAction = !(isWindowOrFormatError && windowOrFormatUnauthorized);
  const actionLabel = isWindowOrFormatError ? "重新打开" : "重试";
  return { isWindowOrFormatLoading, isWindowOrFormatError, effectiveErrorMessage, canShowAction, actionLabel };
}

export interface MobileOverlayOverrideContext {
  readonly threadId?: string;
  readonly projectId?: string;
}

export interface MobileOverlayBaseContext {
  readonly threadId?: string;
  readonly projectId?: string;
  readonly creating?: boolean;
}

export type MobileOverlayReenterOutcome = "none" | "cleared" | "rejected";

export interface MobileOverlayCoordinator {
  readonly setBaseContext: (base: MobileOverlayBaseContext | null) => void;
  readonly getBaseContext: () => MobileOverlayBaseContext;
  readonly getOverride: () => MobileOverlayOverrideContext | null;
  readonly resolveContext: <T extends MobileOverlayBaseContext>(
    base?: T,
  ) => T & { readonly threadId: string; readonly projectId: string; readonly creating?: boolean };
  readonly isOverlayActive: () => boolean;
  readonly isExiting: () => boolean;
  readonly isInSwitch: () => boolean;
  readonly getOpenChangeEpoch: () => number;
  readonly isEpochCurrent: (epoch: number) => boolean;
  readonly advanceEpoch: () => number;
  readonly beginSwitch: <T>(override: MobileOverlayOverrideContext | null, fn: () => T) => T;
  readonly clearStaleMobileOverride: () => void;
  readonly onOverlayExitStart: () => void;
  readonly onOverlayReenter: (matchBaseContext?: (base: MobileOverlayBaseContext) => boolean) => MobileOverlayReenterOutcome;
  readonly onOverlayChange: (active: boolean) => void;
  readonly flushImmediateExit: () => void;
  readonly subscribeFlushExit: (listener: () => void) => () => void;
  readonly subscribeExitStart: (listener: () => void) => () => void;
  readonly subscribeReenterCleared: (listener: () => void) => () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0773 / LP-0285）：旧位置 assets/harness/session-tools.js:114-180,538-565 与 changes-pages.js:440-564，
 * 协调移动端跨项目/跨会话 mobileOverride、165ms 退场逻辑关闭（onOverlayExitStart）、退场期内 popstate 重进裁决（onOverlayReenter）、
 * 165ms 视觉退场结束清理（onOverlayChange）与 mobileOpenChangeEpoch 防迟到 openChange 反杀。
 */
export function createMobileOverlayCoordinator(): MobileOverlayCoordinator {
  let baseContext: MobileOverlayBaseContext = {};
  let mobileOverride: MobileOverlayOverrideContext | null = null;
  let mobileSwitchDepth = 0;
  let mobileOpenChangeEpoch = 0;
  let overlayActive = false;
  let exiting = false;
  const flushListeners = new Set<() => void>();
  const exitStartListeners = new Set<() => void>();
  const reenterClearedListeners = new Set<() => void>();

  const clearStaleMobileOverride = () => {
    if (!mobileOverride) return;
    mobileOverride = null;
  };

  const flushImmediateExit = () => {
    mobileOpenChangeEpoch += 1;
    exiting = false;
    overlayActive = false;
    clearStaleMobileOverride();
    for (const listener of [...flushListeners]) listener();
  };

  return {
    setBaseContext(base) {
      baseContext = base ? { ...base } : {};
    },
    getBaseContext() {
      return { ...baseContext };
    },
    getOverride() {
      return mobileOverride ? { ...mobileOverride } : null;
    },
    resolveContext(base) {
      const effectiveBase = (base ?? baseContext) as MobileOverlayBaseContext;
      if (!mobileOverride) {
        return {
          ...effectiveBase,
          threadId: effectiveBase.threadId || "",
          projectId: effectiveBase.projectId || "",
        } as any;
      }
      if (mobileOverride.threadId) {
        return { ...effectiveBase, threadId: mobileOverride.threadId, projectId: "", creating: false } as any;
      }
      if (mobileOverride.projectId) {
        return { ...effectiveBase, threadId: "", projectId: mobileOverride.projectId, creating: true } as any;
      }
      return {
        ...effectiveBase,
        threadId: effectiveBase.threadId || "",
        projectId: effectiveBase.projectId || "",
      } as any;
    },
    isOverlayActive: () => overlayActive,
    isExiting: () => exiting,
    isInSwitch: () => mobileSwitchDepth > 0,
    getOpenChangeEpoch: () => mobileOpenChangeEpoch,
    isEpochCurrent: epoch => epoch === mobileOpenChangeEpoch,
    advanceEpoch() {
      mobileOpenChangeEpoch += 1;
      return mobileOpenChangeEpoch;
    },
    beginSwitch(override, fn) {
      // 回归防护（StructFix-3 用例 2 6e，LP-0285 按 6072e9be6 恢复）：退场期内切换至另一跨项目目标时先冲刷旧退场，避免旧退场回调误清新的 mobileOverride。
      if (exiting && !mobileSwitchDepth) {
        flushImmediateExit();
      }
      // 回归防护（P1-4）：mobileSwitchDepth 仅包裹同步写入 mobileOverride 与同步切页前缀，绝不跨越 await。
      mobileSwitchDepth += 1;
      try {
        mobileOverride = override && (override.threadId || override.projectId) ? { ...override } : null;
        exiting = false;
        overlayActive = true;
        return fn();
      } finally {
        mobileSwitchDepth -= 1;
        if (!overlayActive && !mobileSwitchDepth) clearStaleMobileOverride();
      }
    },
    clearStaleMobileOverride,
    onOverlayExitStart() {
      exiting = true;
      if (!mobileSwitchDepth) {
        // 回归防护（StructFix-3，LP-0285 按 6072e9be6 恢复）：逻辑关闭与 165ms 视觉退场结束解耦，先于 abort/微任务推进打开代次，
        // 同时退场动画播放期间暂不清空 mobileOverride，避免退场画面闪变标题/内容。
        mobileOpenChangeEpoch += 1;
        for (const listener of [...exitStartListeners]) listener();
      }
    },
    onOverlayReenter(matchBaseContext) {
      if (mobileSwitchDepth) return "none";
      // 按 6072e9be6 恢复（LP-0773）：165ms 退场动画尚未完成时经 popstate 重进，无论此前是否存在跨项目 mobileOverride（主会话退场时为 null），
      // 只要目标路由匹配基础主会话上下文，即取消退场、推进打开代次防止迟到空列表反杀并触发恢复打开。
      if (!exiting && !mobileOverride) return "none";
      if (typeof matchBaseContext === "function" && !matchBaseContext({ ...baseContext })) {
        return "rejected";
      }
      mobileOverride = null;
      exiting = false;
      overlayActive = true;
      mobileOpenChangeEpoch += 1;
      for (const listener of [...reenterClearedListeners]) listener();
      return "cleared";
    },
    onOverlayChange(active) {
      overlayActive = active === true;
      if (active) {
        exiting = false;
      } else if (!mobileSwitchDepth) {
        // 回归防护（P2-7 / StructFix-3）：165ms 视觉退场彻底完成后再清零 mobileOverride 并兜底推进代次。
        exiting = false;
        mobileOpenChangeEpoch += 1;
        clearStaleMobileOverride();
      }
    },
    flushImmediateExit,
    subscribeFlushExit(listener) {
      flushListeners.add(listener);
      return () => {
        flushListeners.delete(listener);
      };
    },
    subscribeExitStart(listener) {
      exitStartListeners.add(listener);
      return () => {
        exitStartListeners.delete(listener);
      };
    },
    subscribeReenterCleared(listener) {
      reenterClearedListeners.add(listener);
      return () => {
        reenterClearedListeners.delete(listener);
      };
    },
  };
}

// 同一会话返回或切回后等待 /api/read/thread 返回能力声明期间，保留已确认开启的 subagentsEnabled，
// 防止短暂回落为禁用态导致菜单子智能体列表闪现置灰/清空（UI-007）。（LP-0284 按 6072e9be6 恢复：旧位置 assets/harness/session-menu.js:206-223）
export function resolveSideMenuPendingSubagents<
  TSnap extends {
    readonly threadId?: string;
    readonly subagents: ReadonlyArray<unknown>;
    readonly completedSubagents: ReadonlyArray<unknown>;
    readonly completedSubagentCount: number;
  },
>(params: {
  readonly base: TSnap | null;
  readonly previousSnapshot?: TSnap | null;
  readonly preservedSnapshot?: TSnap | null;
  readonly subagentsEnabled: boolean;
  readonly keepPendingSubagents: boolean;
}): { readonly snapshot: TSnap | null; readonly effectiveSubagentsEnabled: boolean; readonly nextPreserved: TSnap | null } {
  const hasSubagents = (snap: TSnap | null | undefined): snap is TSnap => Boolean(snap && (snap.subagents.length > 0 || snap.completedSubagentCount > 0));
  const fallbackSource = hasSubagents(params.preservedSnapshot)
    ? params.preservedSnapshot
    : hasSubagents(params.previousSnapshot)
      ? params.previousSnapshot
      : null;
  const resolveNextPreserved = (out: TSnap | null): TSnap | null =>
    params.subagentsEnabled && hasSubagents(out) ? out : !params.subagentsEnabled && !params.keepPendingSubagents ? null : (params.preservedSnapshot ?? null);
  if (!params.keepPendingSubagents) {
    return { snapshot: params.base, effectiveSubagentsEnabled: params.subagentsEnabled, nextPreserved: resolveNextPreserved(params.base) };
  }
  const sameThread = !params.base?.threadId || !fallbackSource?.threadId || params.base.threadId === fallbackSource.threadId;
  const effectiveSubagentsEnabled = params.subagentsEnabled || Boolean(fallbackSource && sameThread);
  if (params.base && fallbackSource && sameThread && params.base.subagents.length === 0 && params.base.completedSubagentCount === 0) {
    const merged: TSnap = {
      ...params.base,
      subagents: fallbackSource.subagents,
      completedSubagents: fallbackSource.completedSubagents,
      completedSubagentCount: fallbackSource.completedSubagentCount,
    };
    return { snapshot: merged, effectiveSubagentsEnabled, nextPreserved: resolveNextPreserved(merged) };
  }
  return { snapshot: params.base, effectiveSubagentsEnabled, nextPreserved: resolveNextPreserved(params.base) };
}

export function getActiveMobileOverlayCoordinator(): MobileOverlayCoordinator | null {
  for (const controller of activeReaderControllers) {
    if (!controller.isDisposed()) return controller.mobileOverlay;
  }
  return null;
}

/**
 * 按 6072e9be6 恢复（LP-0746 / LP-0750）：旧位置 assets/harness/session-files.js:1981-1988。
 * 当图片/音视频资源 HEAD 探活返回 401/403/404/409/410 时，清空外层文件缓存、失效当前预览并按 401 触发未授权处理。
 */
export function invalidateWorkspaceFilePreview(scopeKey: string, tabId: string, status: number, fileDataSnapshot?: ReaderFileContent | null): boolean {
  for (const controller of activeReaderControllers) {
    if (controller.invalidateFilePreview(scopeKey, tabId, status, fileDataSnapshot)) {
      return true;
    }
  }
  return false;
}

class ReaderRuntimeController {
  private readonly sideStateListeners = new Set<(threadId: string, state: ReaderSideSessionData) => void>();
  private readonly sideReadListeners = new Set<(threadId: string) => void>();
  readonly mobileOverlay: MobileOverlayCoordinator = createMobileOverlayCoordinator();
  private readonly options: ReaderControllerOptions;
  private readonly live: ReturnType<typeof createReaderLiveRefresh>;
  readonly changesCache: ChangesLruCache;
  private lastOpenChangeOutcome: "opened" | "missing" | "aborted" = "opened";
  private disposed = false;
  private legacyChangesUntil = 0;
  private openInCacheEpoch = 0;
  private openInCacheScope: string | null = null;
  private diffOpenSeq = 0;
  private selectionListenerBound = false;
  private internalDiffTabReplace = false;
  private unsubscribeStore: (() => void) | null = null;
  private unsubscribeExitStart: (() => void) | null = null;
  private readonly provisionalDiffTabIds = new Set<string>();
  private readonly conflictRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeDiffOpens = new Map<string, { readonly seq: number; readonly controller: AbortController }>();
  private readonly activeDiffLoadTokens = new Map<string, Set<ScopedRequestToken>>();
  private readonly deferredChangesList = new Map<
    string,
    { readonly scopeKey: string; readonly projectCacheKey: string; readonly payload: ReaderChangesPayload; readonly authEpoch: number }
  >();
  private readonly deferredDiffDetail = new Map<
    string,
    { readonly scopeKey: string; readonly projectCacheKey: string; readonly detailKey: string; readonly detail: ReaderDiffContent; readonly authEpoch: number }
  >();
  private readonly fileCache = new Map<string, { readonly value: Record<string, unknown>; readonly bytes: number }>();
  private readonly projectSearchCache = new Map<string, Record<string, unknown>>();
  private readonly directoryRevisions = new WeakMap<readonly ReaderFileEntry[], string>();
  private readonly pendingDirectoryLoads = new Map<string, AbortController>();
  private readonly directoryLoadStates = new Map<string, { pending: Set<string>; errors: Record<string, string> }>();
  private readonly openInCache = new Map<string, { readonly result: OpenInTargetsResult; readonly at: number }>();
  private readonly openInTextEditorsCache = new Map<string, { readonly result: OpenInTargetsResult; readonly at: number }>();
  private readonly openInInFlight = new Map<
    string,
    { readonly epoch: number; readonly promise: Promise<OpenInTargetsResult>; readonly signal?: AbortSignal }
  >();
  private readonly workspaceOpenRequests = new Set<string>();
  private readonly relatedSnapshots = new Map<string, SideSessionMenuSnapshot>();
  private readonly relatedSnapshotScopes = new Map<string, string>();
  private readonly readerEventListeners = new Set<(event: RuntimeServerEvent) => void>();
  // 按 6072e9be6 恢复（LP-0282）：旧位置 assets/harness/task-views.js:468-475,546-566,710-791；
  // 维护任务详情停止状态机（requesting/requested/unknown）、明确失败重试错误、最近实时输出缓存与运行代次 token。
  private readonly taskStopPending = new Map<
    string,
    {
      readonly authEpoch: number;
      readonly scopeKey: string;
      readonly threadId: string;
      readonly taskId: string;
      readonly token: string;
      state: "requesting" | "requested" | "unknown";
      error?: string;
    }
  >();
  private readonly taskStopFailures = new Map<
    string,
    { readonly scopeKey: string; readonly threadId: string; readonly taskId: string; readonly message: string }
  >();
  private readonly taskLiveOutputs = new Map<
    string,
    { readonly scopeKey: string; readonly text: string; readonly truncated: boolean; readonly token?: string }
  >();
  private readonly taskLastTokens = new Map<string, { readonly scopeKey: string; readonly token: string }>();
  private readonly relatedInFlight = new Map<
    string,
    {
      readonly threadId: string;
      readonly scopeKey: string;
      readonly authEpoch: number;
      readonly relatedScope: string;
      readonly token: ScopedRequestToken;
      readonly controller: AbortController;
      readonly promise: Promise<SideSessionMenuSnapshot | null>;
    }
  >();

  constructor(options: ReaderControllerOptions) {
    this.options = options;
    const storeHook = options.readerStore ?? useReaderStore;
    this.live = createReaderLiveRefresh(storeHook, this.refreshVisible);
    this.changesCache = options.changesCache ?? createChangesLruCache();
    activeReaderControllers.add(this);
    // 自动绑定 HTML 预览租约撤销回调：单关/批量关/替换/换授权/卸载均自动撤销服务端租约。
    this.store.setRevokeHtmlPreviewLeaseHandler((leaseId: string, _url?: string, reason?: HtmlPreviewLeaseRevokeReason) => {
      void this.revokeHtmlPreviewLease(leaseId, { keepalive: reason === "page-dispose" });
    });
    // 按 6072e9be6 恢复（LP-0284 / LP-0285）：旧位置 assets/harness/session-tools.js:148-177,495-565，
    // 1) 逻辑关闭启动 165ms 退场时，在递增代次后立即中止移动端在途变更列表请求，避免迟到回包或 AbortError 破坏退场动画；
    // 2) 监听主会话作用域切换（立即 flush 结算退场并清零旧 mobileOverride）及活动标签切换（推进 mobileOpenChangeEpoch 防迟到 openChange 误关新页）。
    this.unsubscribeExitStart = this.mobileOverlay.subscribeExitStart(() => {
      this.abortMobileSingleDiffOpens("移动端退出变更页");
    });
    const syncBaseFromScope = (scopeKey: string | null) => {
      if (!scopeKey) this.mobileOverlay.setBaseContext({});
      else if (scopeKey.startsWith("thread:")) this.mobileOverlay.setBaseContext({ threadId: scopeKey.slice(7) });
      else if (scopeKey.startsWith("new:")) this.mobileOverlay.setBaseContext({ projectId: scopeKey.slice(4), creating: true });
    };
    const initialState = storeHook.getState();
    let prevScopeKey = initialState.activeScopeKey;
    let prevActiveTabId = prevScopeKey ? (initialState.sessions[prevScopeKey]?.activeTabId ?? null) : null;
    syncBaseFromScope(prevScopeKey);
    this.unsubscribeStore = storeHook.subscribe(nextState => {
      const nextScopeKey = nextState.activeScopeKey;
      const nextActiveTabId = nextScopeKey ? (nextState.sessions[nextScopeKey]?.activeTabId ?? null) : null;
      if (nextScopeKey !== prevScopeKey) {
        prevScopeKey = nextScopeKey;
        prevActiveTabId = nextActiveTabId;
        syncBaseFromScope(nextScopeKey);
        this.abortMobileSingleDiffOpens("切换会话上下文");
        this.mobileOverlay.flushImmediateExit();
        return;
      }
      if (nextActiveTabId !== prevActiveTabId) {
        prevActiveTabId = nextActiveTabId;
        if (!this.mobileOverlay.isInSwitch() && !this.internalDiffTabReplace) {
          this.mobileOverlay.advanceEpoch();
        }
      }
    });
  }

  private abortMobileSingleDiffOpens(reason: string): void {
    for (const [slotKey, entry] of [...this.activeDiffOpens.entries()]) {
      if (!slotKey.startsWith("single::")) continue;
      entry.controller.abort(new DOMException(reason, "AbortError"));
      this.activeDiffOpens.delete(slotKey);
    }
  }

  // 按 6072e9be6 恢复（LP-0746 / LP-0750）：旧位置 assets/harness/session-files.js:1981-1988
  invalidateFilePreview = (scopeKey: string, tabId: string, status: number, fileDataSnapshot?: ReaderFileContent | null): boolean => {
    if (this.disposed) return false;
    const tab = this.store.sessions[scopeKey]?.tabs.find(item => item.id === tabId);
    if (!tab) return false;
    if (fileDataSnapshot !== undefined && tab.fileData !== fileDataSnapshot) return false;
    this.fileCache.clear();
    this.projectSearchCache.clear();
    const message = status === 401 || status === 403 ? "文件访问授权已失效" : "文件已变化或不可用，请重新打开";
    this.store.updateTab(tabId, { loadState: "error", fileData: null, errorMessage: message }, scopeKey);
    if (status === 401) {
      this.options.transport.onUnauthorized?.(toRuntimeApiError({ status: 401, code: 401, message }));
    }
    return true;
  };

  private get store() {
    return (this.options.readerStore ?? useReaderStore).getState();
  }
  private now = () => (this.options.now ? this.options.now() : Date.now());
  private postJson = (path: string, body: Record<string, unknown>, opts: Omit<RuntimeRequestOptions, "method" | "body"> = {}) =>
    this.options.transport.request<Record<string, unknown>>(path, { method: "POST", body: compactRecord(body), ...opts });

  // 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-store.js:111-120,245-265。
  private isReadingChangesSelection(kind: "changes" | "diff"): boolean {
    if (typeof this.options.isReadingSelection === "function") {
      return this.options.isReadingSelection(kind) === true;
    }
    if (typeof window === "undefined" || typeof document === "undefined") return false;
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed) return false;
    const hosts = document.querySelectorAll(`[data-reader-view="${kind}"]`);
    for (const host of hosts) {
      if (host.contains(selection.anchorNode) || host.contains(selection.focusNode)) return true;
      if (selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(host)) return true;
    }
    return false;
  }

  private readonly handleSelectionChange = () => {
    this.flushDeferredChangesUpdates();
  };

  private ensureSelectionListener(): void {
    if (this.selectionListenerBound || typeof document === "undefined") return;
    this.selectionListenerBound = true;
    document.addEventListener("selectionchange", this.handleSelectionChange);
  }

  private detachSelectionListener(): void {
    if (!this.selectionListenerBound || typeof document === "undefined") return;
    this.selectionListenerBound = false;
    document.removeEventListener("selectionchange", this.handleSelectionChange);
  }

  /** 按 6072e9be6 恢复（LP-0778）：划词选区结束后回放暂缓的变更列表/详情更新（旧位置 changes-store.js:245-265）。 */
  flushDeferredChangesUpdates = (): void => {
    if (this.disposed) return;
    const currentEpoch = this.store.authEpoch;
    if (!this.isReadingChangesSelection("changes")) {
      for (const [tabId, entry] of [...this.deferredChangesList.entries()]) {
        this.deferredChangesList.delete(tabId);
        if (entry.authEpoch !== currentEpoch) continue;
        const tab = this.store.sessions[entry.scopeKey]?.tabs.find(t => t.id === tabId);
        if (!tab) continue;
        const { files, meta } = splitChanges(entry.payload);
        this.store.updateTab(tabId, { loadState: "ready", errorMessage: null, changesData: files, changesMeta: meta }, entry.scopeKey);
      }
    }
    if (!this.isReadingChangesSelection("diff")) {
      for (const [tabId, entry] of [...this.deferredDiffDetail.entries()]) {
        this.deferredDiffDetail.delete(tabId);
        if (entry.authEpoch !== currentEpoch) continue;
        const tab = this.store.sessions[entry.scopeKey]?.tabs.find(t => t.id === tabId);
        if (!tab) continue;
        this.store.updateTab(tabId, { loadState: "ready", errorMessage: null, diffData: entry.detail }, entry.scopeKey);
      }
    }
    if (this.deferredChangesList.size === 0 && this.deferredDiffDetail.size === 0) {
      this.detachSelectionListener();
    }
  };

  isDisposed = (): boolean => this.disposed;

  private invalidateProjectChanges(scopeKey: string, projectCacheKey: string, message?: string): void {
    // 按 6072e9be6 恢复（LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:652-665，
    // 清空项目变更缓存、中止同作用域所有在途 Diff 请求并清空已打开 Diff 标签内容与失效提示。
    this.changesCache.invalidateProject(projectCacheKey);
    const activeTokens = this.activeDiffLoadTokens.get(scopeKey);
    if (activeTokens) {
      for (const activeToken of [...activeTokens]) {
        activeToken.controller.abort(new DOMException("文件变更已失效", "AbortError"));
      }
      activeTokens.clear();
      this.activeDiffLoadTokens.delete(scopeKey);
    }
    for (const [slotKey, entry] of [...this.activeDiffOpens.entries()]) {
      if (slotKey.includes(`::${scopeKey}`)) {
        entry.controller.abort(new DOMException("文件变更已失效", "AbortError"));
        this.activeDiffOpens.delete(slotKey);
      }
    }
    const notice = message || CHANGES_DETAILS_INVALIDATED_MESSAGE;
    const tabs = this.store.sessions[scopeKey]?.tabs ?? [];
    for (const tab of tabs) {
      if (tab.kind !== "diff") continue;
      this.deferredDiffDetail.delete(tab.id);
      this.store.updateTab(tab.id, { loadState: "error", diffData: null, errorMessage: notice }, scopeKey);
    }
  }

  /** 按 6072e9be6 恢复（LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:652-665（forgetDetails）。 */
  forgetProjectChangeDetails = (target: ReaderTargetIdentity, message?: string): void => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed) return;
    this.invalidateProjectChanges(resolved.scopeKey, resolved.projectCacheKey, message || CHANGES_DETAILS_INVALIDATED_MESSAGE);
  };

  private notifyOpenDiffTabsOnChangesFailure(scopeKey: string, notice: string): void {
    // 按 6072e9be6 恢复（LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:195，
    // 变更列表刷新失败时向当前打开的 Diff 详情页传递错误提示（兜底「未能核对变更，请刷新后重试。」）。
    const tabs = this.store.sessions[scopeKey]?.tabs ?? [];
    for (const tab of tabs) {
      if (tab.kind !== "diff") continue;
      this.store.updateTab(tab.id, { errorMessage: notice || CHANGES_LIVE_VERIFY_FAILED_MESSAGE }, scopeKey);
    }
  }

  private invalidateSessionDiffTabsForRootChange(scopeKey: string, projectCacheKey: string): void {
    this.invalidateProjectChanges(scopeKey, projectCacheKey, CHANGES_ROOT_CHANGED_MESSAGE);
  }

  // 按 6072e9be6 恢复（LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:642,668,683，
  // 详情遇到工作目录变化或 409 状态变更时自动触发同作用域变更列表刷新。
  private refreshChangesTabInScope(target: ReaderTargetIdentity, scopeKey: string): void {
    if (this.disposed) return;
    const changesTab = (this.store.sessions[scopeKey]?.tabs ?? []).find(tab => tab.kind === "changes");
    if (changesTab) {
      void this.loadChanges(target, changesTab.id, { fresh: true });
    }
  }

  private scheduleChangesConflictRefresh(target: ReaderTargetIdentity, scopeKey: string): void {
    if (this.disposed) return;
    const prev = this.conflictRefreshTimers.get(scopeKey);
    if (prev !== undefined) clearTimeout(prev);
    const delayMs =
      typeof this.options.changesConflictRefreshDelayMs === "number" && this.options.changesConflictRefreshDelayMs >= 0
        ? this.options.changesConflictRefreshDelayMs
        : CHANGES_CONFLICT_REFRESH_DELAY_MS;
    const authEpoch = this.store.authEpoch;
    const timer = setTimeout(() => {
      this.conflictRefreshTimers.delete(scopeKey);
      if (this.disposed || this.store.authEpoch !== authEpoch) return;
      this.refreshChangesTabInScope(target, scopeKey);
    }, delayMs);
    this.conflictRefreshTimers.set(scopeKey, timer);
  }

  // 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-store.js:316-400。
  // 变更列表与详情请求统一加 45s 超时与授权/取消守卫，并映射超时、非 JSON 响应与网络失败提示文案。
  private async requestChangesEndpoint(
    path: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    token?: ScopedRequestToken,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    const timeoutMs =
      typeof this.options.changesTimeoutMs === "number" && this.options.changesTimeoutMs > 0 ? this.options.changesTimeoutMs : CHANGES_REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("服务响应超时", "TimeoutError"));
    }, timeoutMs);
    const ensureCurrent = () => {
      if (timedOut) return;
      if (controller.signal.aborted || this.disposed || (token && !this.store.isScopedRequestValid(token))) {
        controller.abort();
        const err = new Error("请求已取消。");
        err.name = "AbortError";
        throw err;
      }
    };
    try {
      ensureCurrent();
      const result = await this.postJson(path, body, { signal: controller.signal });
      ensureCurrent();
      return result;
    } catch (error) {
      if (timedOut) {
        throw new Error(formatChangesRequestError(error, { timedOut: true }));
      }
      if (isAbortError(error) || controller.signal.aborted) {
        const err = new Error("请求已取消。");
        err.name = "AbortError";
        throw err;
      }
      const mapped = formatChangesRequestError(error);
      const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
      const status = typeof rec?.status === "number" ? rec.status : typeof rec?.code === "number" ? rec.code : undefined;
      const rawMessage = typeof rec?.message === "string" ? rec.message : "";
      const isSpecialMapped =
        isChangesNetworkFailure(error) ||
        ((rec?.responseReadFailed === true || rawMessage.includes("响应读取失败")) && typeof status === "number" && Number.isInteger(status) && status > 0);
      if (isSpecialMapped && mapped !== rawMessage) {
        throw Object.assign(new Error(mapped), status !== undefined ? { status, code: status } : {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  private buildLiveBody(resolved: ResolvedScope, extra: Record<string, unknown>, fresh: boolean, revision?: string): Record<string, unknown> {
    const live = this.options.getCapabilities?.().workspaceChangesLive === true;
    return compactRecord({
      ...resolved.payload,
      ...extra,
      live: live ? true : undefined,
      fresh: live && fresh ? true : undefined,
      // fresh 强制服务核对磁盘；ifRevision 同时避免相同内容再次传输和渲染。
      ifRevision: revision,
    });
  }

  private retainFileResponse(cacheKey: string, value: Record<string, unknown>): void {
    this.fileCache.delete(cacheKey);
    this.fileCache.set(cacheKey, { value, bytes: estimateJsonByteSize(value) });
    let totalBytes = 0;
    let count = 0;
    for (const [key, entry] of [...this.fileCache.entries()].reverse()) {
      totalBytes += entry.bytes;
      count += 1;
      if (totalBytes > FILE_CACHE_MAX_BYTES || count > FILE_CACHE_MAX_ENTRIES) this.fileCache.delete(key);
    }
  }

  /** 独立维护 32 槽项目文件搜索 LRU 缓存，避免连续输入搜索词时把已打开文件正文和目录树挤出 24 槽 fileCache。 */
  private retainSearchResponse(cacheKey: string, value: Record<string, unknown>): void {
    this.projectSearchCache.delete(cacheKey);
    this.projectSearchCache.set(cacheKey, value);
    while (this.projectSearchCache.size > PROJECT_SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = this.projectSearchCache.keys().next().value;
      if (oldest === undefined) break;
      this.projectSearchCache.delete(oldest);
    }
  }

  private notifyMissingFileTarget(target: ReaderTargetIdentity, tabId?: string, quiet?: AbortSignal): void {
    const candidateScope = target.scopeKey?.trim() || this.store.activeScopeKey;
    const targetTab = candidateScope && tabId ? this.store.sessions[candidateScope]?.tabs.find(t => t.id === tabId) : undefined;
    if (candidateScope && targetTab) {
      this.store.updateTab(
        targetTab.id,
        {
          loadState: "error",
          errorMessage: FILES_UNAVAILABLE_MESSAGE,
          ...(targetTab.kind === "files" ? { filesData: [], filesMeta: null } : {}),
        },
        candidateScope,
      );
    } else if (!quiet) {
      this.options.onNotice?.(FILES_UNAVAILABLE_MESSAGE, false);
    }
  }

  // 按 6072e9be6 恢复（LP-0763）：旧位置 assets/harness/session-files.js:1388-1495。
  // 工作区文件/目录读取统一 45s 超时、网络/HTTP 错误文案映射、401 清缓存与未授权回调、403/404/409/422 逐键失效及严格格式校验。
  private async requestWorkspaceFileEndpoint(
    path: string,
    body: Record<string, unknown>,
    opts: {
      readonly kind: "files" | "file";
      readonly enhanced?: boolean;
      readonly signal?: AbortSignal;
      readonly token?: ScopedRequestToken;
      readonly cacheKey?: string;
      readonly cached?: Record<string, unknown>;
      readonly isIncrementalWindow?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort(opts.signal?.reason);
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timeoutMs =
      typeof this.options.filesTimeoutMs === "number" && this.options.filesTimeoutMs > 0 ? this.options.filesTimeoutMs : FILES_REQUEST_TIMEOUT_MS;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("读取超时", "TimeoutError"));
    }, timeoutMs);
    const isCurrent = () => !this.disposed && !controller.signal.aborted && (!opts.token || this.store.isScopedRequestValid(opts.token));
    try {
      if (!isCurrent() && !timedOut) throw new DOMException("读取已取消", "AbortError");
      const raw = await this.postJson(path, body, { signal: controller.signal });
      if (!isCurrent() && !timedOut) throw new DOMException("读取已取消", "AbortError");
      if (opts.token?.tabId) this.live.observe(opts.token.tabId, raw);
      return validateWorkspaceFileResponse(raw, opts.kind, { enhanced: opts.enhanced, cached: opts.cached });
    } catch (error) {
      const stillCurrent = !this.disposed && (!opts.token || this.store.isScopedRequestValid(opts.token));
      const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
      const status = typeof rec?.status === "number" ? rec.status : typeof rec?.code === "number" ? rec.code : undefined;
      const secondaryChannel = rec?.secondaryChannel === true;
      if (stillCurrent && status === 401 && !secondaryChannel) {
        this.fileCache.clear();
        this.projectSearchCache.clear();
        this.options.transport.onUnauthorized?.(toRuntimeApiError(error, `读取失败（HTTP 401）`));
      }
      if (stillCurrent && status !== undefined && [403, 404, 409, 422].includes(status) && opts.cacheKey) {
        this.fileCache.delete(opts.cacheKey);
        this.projectSearchCache.delete(opts.cacheKey);
      }
      if (timedOut || controller.signal.reason?.name === "TimeoutError" || rec?.name === "TimeoutError") {
        throw new Error(FILES_TIMEOUT_MESSAGE);
      }
      if (isAbortError(error) || controller.signal.aborted) {
        throw new DOMException("读取已取消", "AbortError");
      }
      if (isChangesNetworkFailure(error)) {
        throw new Error(FILES_NETWORK_ERROR_MESSAGE);
      }
      const mapped = formatWorkspaceFileRequestError(error, { isIncrementalWindow: opts.isIncrementalWindow });
      if (mapped !== extractRawErrorMessage(error)) {
        throw Object.assign(new Error(mapped), status !== undefined ? { status, code: status } : {});
      }
      throw error;
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async fetchWithFileCache(
    cacheKey: string,
    useCache: boolean,
    token: ScopedRequestToken,
    fetcher: (ifRevision: string | undefined, cached: Record<string, unknown> | undefined) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const cached = useCache ? this.fileCache.get(cacheKey)?.value : undefined;
    const eff = await fetcher(asString(cached?.revision), cached);
    if (!this.store.isScopedRequestValid(token)) throw new DOMException("读取已取消", "AbortError");
    if (useCache && eff !== cached && eff && eff.notModified !== true) this.retainFileResponse(cacheKey, eff);
    return asRecord(eff);
  }

  revokeHtmlPreviewLease = async (leaseId: string, opts: { readonly keepalive?: boolean } = {}): Promise<void> => {
    const safeId = leaseId.trim();
    if (!safeId) return;
    try {
      await this.options.transport.request(`/api/workspace/html-preview-session/${encodeURIComponent(safeId)}`, {
        method: "DELETE",
        keepalive: opts.keepalive === true,
        preferWsRead: false,
      });
    } catch {
      /* 撤销租约失败不阻塞关闭或卸载 */
    }
  };

  /** 统一受控作用域标签异步加载封装（绑定原始 scopeKey + authEpoch + tabId，绝不借用当前活动会话） */
  private async runScopedTabLoad<T>(
    scopeKey: string,
    tabId: string,
    params: {
      readonly initialPatch?: ReaderTabPatch;
      readonly quiet?: AbortSignal;
      readonly fallbackError: string;
      readonly keepReadyOnError?: boolean;
      readonly onError?: (error: unknown) => ReaderTabPatch | null;
      readonly execute: (token: ScopedRequestToken) => Promise<{ readonly value: T; readonly patch: ReaderTabPatch } | null>;
    },
  ): Promise<T | null> {
    const token = this.store.beginScopedRequest(scopeKey, undefined, tabId);
    const abort = () => token.controller.abort();
    if (params.quiet?.aborted) abort();
    params.quiet?.addEventListener("abort", abort, { once: true });
    if (!params.quiet) this.store.updateTab(tabId, params.initialPatch ?? { loadState: "loading", errorMessage: null }, scopeKey, token);
    try {
      if (!this.store.isScopedRequestValid(token)) return null;
      const result = await params.execute(token);
      if (!result || !this.store.isScopedRequestValid(token)) return null;
      const previous = this.store.sessions[scopeKey]?.tabs.find(t => t.id === tabId);
      if (params.quiet && previous?.loadState === "ready" && !previous.errorMessage && Object.keys(result.patch).length === 0) return result.value;
      this.store.updateTab(tabId, { loadState: "ready", errorMessage: null, ...result.patch }, scopeKey, token);
      return result.value;
    } catch (error) {
      if (!isAbortError(error) && this.store.isScopedRequestValid(token)) {
        const patch = params.onError?.(error) ?? {
          loadState:
            params.keepReadyOnError || (params.quiet && this.store.sessions[scopeKey]?.tabs.find(t => t.id === tabId)?.loadState === "ready")
              ? "ready"
              : "error",
          errorMessage: toRuntimeApiError(error, params.fallbackError).message,
        };
        this.store.updateTab(tabId, patch, scopeKey, token);
      }
      return null;
    } finally {
      params.quiet?.removeEventListener("abort", abort);
      this.store.completeScopedRequest(token);
    }
  }

  private async openScopedTab(
    target: ReaderTargetIdentity,
    tabInput: OpenReaderTabInput,
    loader: (resolved: ResolvedScope, tabId: string) => Promise<unknown>,
    opts: { readonly includeSourceThread?: boolean; readonly requireLoadResult?: boolean; readonly guard?: boolean } = {},
  ): Promise<string | null> {
    if (opts.guard === false) return null;
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed) return null;
    const input: OpenReaderTabInput = {
      sourceProjectId: target.sourceProjectId ?? undefined,
      ...(opts.includeSourceThread ? { sourceThreadId: target.sourceThreadId ?? undefined } : {}),
      loadState: "loading",
      ...tabInput,
    };
    const opened = this.store.openTab(input, resolved.scopeKey);
    if (!opened) return null;
    const res = await loader(resolved, opened.tab.id);
    return opts.requireLoadResult && !res ? null : opened.tab.id;
  }

  // 按 v0.1.3 基线还原（UIP-0324）并按 6072e9be6 恢复（LP-0763）：
  // 1) 提取并保留 /api/workspace/files 返回的 root/git 元数据供 52px 文件树页头展示；
  // 2) 未选会话且新建未选项目时给出明确中文提示；
  // 3) 已有缓存目录列表时刷新失败（非 401/403/404/409/422）保留上次内容并标「正在显示上次内容：...」，401/403/404/409/422 清空旧列表。
  loadDirectory = async (
    target: ReaderTargetIdentity,
    tabId: string,
    path = "",
    opts: { readonly query?: string; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderFilesPayload | null> => {
    if (this.disposed) return null;
    const resolved = resolveScopeTarget(target);
    if (!resolved) {
      this.notifyMissingFileTarget(target, tabId, opts.quiet);
      return null;
    }
    const query = (opts.query ?? "").trim();
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      fallbackError: "读取工作区文件列表失败。",
      onError: error => {
        const failure = toRuntimeApiError(error, "读取工作区文件列表失败。");
        const message = formatWorkspaceFileRequestError(error, { fallback: "读取工作区文件列表失败。" });
        const currentTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
        const hasCachedEntries = Boolean(currentTab?.filesData && currentTab.filesData.length > 0);
        if ((failure.status !== undefined && [401, 403, 404, 409, 422].includes(failure.status)) || !hasCachedEntries) {
          return { loadState: "error", filesData: [], filesMeta: null, errorMessage: message };
        }
        const warning = message.includes("正在显示上次内容：") ? message : `正在显示上次内容：${message}`;
        return { loadState: "ready", errorMessage: warning };
      },
      execute: async token => {
        const tab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
        this.abortDirectoryChildLoads(`${resolved.scopeKey}::${tabId}`);
        const expanded = new Set(tab?.expandedDirs);
        let rootFilesMeta: ReaderFilesMeta | null = null;
        // 仅沿展开的目录逐级核对，父目录删除后不再读取其子级；全部就绪后一次替换。
        const read = async (directory: string, prev?: readonly ReaderFileEntry[], isRootCall = false): Promise<readonly ReaderFileEntry[]> => {
          const cacheKey = JSON.stringify(["files", resolved.projectCacheKey, directory, query]);
          const eff = await this.fetchWithFileCache(cacheKey, true, token, (ifRevision, cached) =>
            this.requestWorkspaceFileEndpoint(
              "/api/workspace/files",
              {
                ...resolved.payload,
                path: directory,
                query: query || undefined,
                ifRevision,
                live: this.options.getCapabilities?.().workspaceFilesLive || undefined,
              },
              { kind: "files", enhanced: true, signal: token.signal, token, cacheKey, cached },
            ),
          );
          // 同一来源可在多个会话打开，缓存版本不一定等于当前标签正在显示的版本。
          const version = asOptionalString(eff.revision);
          if (isRootCall && eff.notModified !== true) {
            const rawGit = eff.git && typeof eff.git === "object" ? (eff.git as ReaderGitBranchInfo) : null;
            rootFilesMeta = {
              root: asOptionalString(eff.root),
              path: asOptionalString(eff.path) ?? directory,
              revision: version,
              truncated: asBoolean(eff.truncated),
              git: rawGit,
            };
          }
          const entries = version && prev && this.directoryRevisions.get(prev) === version ? prev : normalizeDirectoryEntries(eff.files);
          let next: ReaderFileEntry[] | undefined;
          for (const [index, entry] of entries.entries()) {
            if (query || !entry.isDirectory || !expanded.delete(entry.path) || directory === entry.path) continue;
            const old = entry.children ?? prev?.find(item => item.path === entry.path)?.children;
            const children = await read(entry.path, old, false);
            if (children === entry.children) continue;
            next ??= entries.slice();
            next[index] = { ...entry, children };
          }
          const result = next ?? entries;
          if (version) this.directoryRevisions.set(result, version);
          return result;
        };
        const filesData = await read(path, tab?.filesData, true);
        const nextFilesMeta = rootFilesMeta ?? tab?.filesMeta ?? null;
        const patch: ReaderTabPatch = {};
        if (tab?.filesData !== filesData) patch.filesData = filesData;
        if (rootFilesMeta && JSON.stringify(tab?.filesMeta ?? null) !== JSON.stringify(rootFilesMeta)) {
          patch.filesMeta = rootFilesMeta;
        }
        const payload: ReaderFilesPayload = { ...(nextFilesMeta ?? {}), files: filesData };
        return { value: payload, patch };
      },
    });
  };

  /**
   * 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:1788-1795，
   * 仅当真实缓存存在且 cached.root 与当前目录列表 root 一致时才命中（双空 root 不得误命中）。
   */
  peekProjectFileSearchCache = (
    target: ReaderTargetIdentity,
    query: string,
    expectedRoot?: string | null,
    opts?: { readonly includeIgnored?: boolean },
  ): ReaderFilesPayload | null => {
    const resolved = resolveScopeTarget(target);
    const normalized = query.trim();
    if (!resolved || !normalized || !expectedRoot) return null;
    const includeIgnored = opts?.includeIgnored === true;
    const cacheKey = JSON.stringify(
      includeIgnored ? ["files", resolved.projectCacheKey, "", normalized, true] : ["files", resolved.projectCacheKey, "", normalized],
    );
    const cached = this.projectSearchCache.get(cacheKey);
    if (!cached || asOptionalString(cached.root) !== expectedRoot) return null;
    const rawGit = cached.git && typeof cached.git === "object" ? (cached.git as ReaderGitBranchInfo) : null;
    return {
      root: asOptionalString(cached.root),
      path: asOptionalString(cached.path) ?? "",
      revision: asOptionalString(cached.revision),
      truncated: asBoolean(cached.truncated),
      includeIgnored: asBoolean(cached.includeIgnored),
      autoIncludedIgnored: asBoolean(cached.autoIncludedIgnored),
      ignoredMatchCount: asOptionalNumber(cached.ignoredMatchCount),
      git: rawGit,
      files: normalizeSearchEntries(cached.files),
    };
  };

  /**
   * 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:1766-1811，
   * 向后端 POST /api/workspace/files（带 query 与可选 includeIgnored）发起统一索引搜索，严格保留后端相关性排序。
   */
  searchProjectFiles = async (
    target: ReaderTargetIdentity,
    query: string,
    opts: { readonly signal?: AbortSignal; readonly includeIgnored?: boolean } = {},
  ): Promise<ReaderFilesPayload | null> => {
    if (this.disposed) return null;
    const normalized = query.trim();
    if (!normalized) return null;
    const resolved = resolveScopeTarget(target);
    if (!resolved) {
      throw new Error(FILES_UNAVAILABLE_MESSAGE);
    }
    const authEpoch = this.store.authEpoch;
    const includeIgnored = opts.includeIgnored === true;
    const cacheKey = JSON.stringify(
      includeIgnored ? ["files", resolved.projectCacheKey, "", normalized, true] : ["files", resolved.projectCacheKey, "", normalized],
    );
    const cached = this.projectSearchCache.get(cacheKey);
    const eff = await this.requestWorkspaceFileEndpoint(
      "/api/workspace/files",
      {
        ...resolved.payload,
        path: "",
        query: normalized,
        ...(includeIgnored ? { includeIgnored: true } : {}),
        ifRevision: asString(cached?.revision),
        live: this.options.getCapabilities?.().workspaceFilesLive || undefined,
      },
      { kind: "files", enhanced: true, signal: opts.signal, cacheKey, cached },
    );
    if (this.disposed || this.store.authEpoch !== authEpoch || opts.signal?.aborted) {
      throw new DOMException("搜索已取消", "AbortError");
    }
    if (eff !== cached && eff && eff.notModified !== true) {
      this.retainSearchResponse(cacheKey, eff);
    }
    const rawGit = eff.git && typeof eff.git === "object" ? (eff.git as ReaderGitBranchInfo) : null;
    return {
      root: asOptionalString(eff.root),
      path: asOptionalString(eff.path) ?? "",
      revision: asOptionalString(eff.revision),
      truncated: asBoolean(eff.truncated),
      includeIgnored: asBoolean(eff.includeIgnored),
      autoIncludedIgnored: asBoolean(eff.autoIncludedIgnored),
      ignoredMatchCount: asOptionalNumber(eff.ignoredMatchCount),
      git: rawGit,
      files: normalizeSearchEntries(eff.files),
    };
  };

  openFilesTab = (
    target: ReaderTargetIdentity,
    opts: { readonly path?: string; readonly query?: string; readonly mobileParentTabId?: string | null } = {},
  ): Promise<string | null> => {
    if (!this.disposed && !resolveScopeTarget(target)) {
      this.options.onNotice?.(FILES_UNAVAILABLE_MESSAGE, false);
      return Promise.resolve(null);
    }
    this.mobileOverlay.advanceEpoch();
    return this.openScopedTab(
      target,
      {
        kind: "files",
        path: opts.path,
        filterQuery: opts.query ?? "",
        ...(opts.mobileParentTabId !== undefined ? { mobileParentTabId: opts.mobileParentTabId } : {}),
      },
      (_r, tabId) => this.loadDirectory(target, tabId, opts.path ?? "", { query: opts.query }),
      { includeSourceThread: true },
    );
  };

  private abortDirectoryChildLoads(prefix?: string): void {
    const touchedTabKeys = new Set<string>();
    for (const [flightKey, controller] of [...this.pendingDirectoryLoads.entries()]) {
      if (prefix && !flightKey.startsWith(`${prefix}::`)) continue;
      controller.abort(new DOMException("目录读取已取消", "AbortError"));
      this.pendingDirectoryLoads.delete(flightKey);
      const parts = flightKey.split("::");
      if (parts.length >= 2) touchedTabKeys.add(`${parts[0]}::${parts[1]}`);
    }
    for (const tabKey of [...this.directoryLoadStates.keys()]) {
      if (prefix && tabKey !== prefix && !tabKey.startsWith(`${prefix}::`)) continue;
      this.directoryLoadStates.delete(tabKey);
      touchedTabKeys.add(tabKey);
    }
    for (const tabKey of touchedTabKeys) notifyDirectoryLoadListeners(tabKey);
  }

  getDirectoryLoadState = (scopeKey: string, tabId: string): WorkspaceDirectoryLoadState | null => {
    const entry = this.directoryLoadStates.get(`${scopeKey}::${tabId}`);
    if (!entry) return null;
    return { pending: new Set(entry.pending), errors: { ...entry.errors } };
  };

  /**
   * 按 6072e9be6 恢复（LP-0767）：旧位置 assets/harness/session-files.js:1748-1765，
   * 展开尚未加载子项的目录时按需请求子目录并合并回文件树；同目录并发去重，失败记录错误文案供子层级状态行展示。
   */
  loadDirectoryChildren = async (target: ReaderTargetIdentity, tabId: string, dirPath: string): Promise<ReadonlyArray<ReaderFileEntry> | null> => {
    if (this.disposed) return null;
    const resolved = resolveScopeTarget(target);
    const normalizedDir = normalizeReaderPath(dirPath);
    if (!resolved || !normalizedDir) return null;
    const tabKey = `${resolved.scopeKey}::${tabId}`;
    const flightKey = `${tabKey}::${normalizedDir}`;
    if (this.pendingDirectoryLoads.has(flightKey)) return null;
    const controller = new AbortController();
    const startAuthEpoch = this.store.authEpoch;
    this.pendingDirectoryLoads.set(flightKey, controller);
    let stateEntry = this.directoryLoadStates.get(tabKey);
    if (!stateEntry) {
      stateEntry = { pending: new Set<string>(), errors: {} };
      this.directoryLoadStates.set(tabKey, stateEntry);
    }
    stateEntry.pending.add(normalizedDir);
    delete stateEntry.errors[normalizedDir];
    notifyDirectoryLoadListeners(tabKey);
    try {
      const cacheKey = JSON.stringify(["files", resolved.projectCacheKey, normalizedDir, ""]);
      const cached = this.fileCache.get(cacheKey)?.value;
      const eff = await this.requestWorkspaceFileEndpoint(
        "/api/workspace/files",
        {
          ...resolved.payload,
          path: normalizedDir,
          ifRevision: asString(cached?.revision),
          live: this.options.getCapabilities?.().workspaceFilesLive || undefined,
        },
        { kind: "files", enhanced: true, signal: controller.signal, cacheKey, cached },
      );
      if (this.disposed || controller.signal.aborted || this.store.authEpoch !== startAuthEpoch) return null;
      if (eff !== cached && eff && eff.notModified !== true) {
        this.retainFileResponse(cacheKey, eff);
      }
      const children = normalizeDirectoryEntries(eff.files);
      const version = asOptionalString(eff.revision);
      if (version) this.directoryRevisions.set(children, version);
      const currentTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
      if (currentTab?.filesData) {
        const nextFilesData = mergeLoadedDirectoryChildren(currentTab.filesData, normalizedDir, children);
        if (nextFilesData !== currentTab.filesData) {
          this.store.updateTab(tabId, { filesData: nextFilesData }, resolved.scopeKey);
        }
      }
      return children;
    } catch (error) {
      if (!this.disposed && !isAbortError(error) && !controller.signal.aborted && this.store.authEpoch === startAuthEpoch) {
        const curState = this.directoryLoadStates.get(tabKey);
        if (curState) {
          curState.errors[normalizedDir] = formatWorkspaceFileRequestError(error, { fallback: "读取工作区文件列表失败。" });
        }
      }
      return null;
    } finally {
      if (this.pendingDirectoryLoads.get(flightKey) === controller) {
        this.pendingDirectoryLoads.delete(flightKey);
      }
      const curState = this.directoryLoadStates.get(tabKey);
      if (curState) {
        curState.pending.delete(normalizedDir);
        if (curState.pending.size === 0 && Object.keys(curState.errors).length === 0) {
          this.directoryLoadStates.delete(tabKey);
        }
      }
      notifyDirectoryLoadListeners(tabKey);
    }
  };

  /**
   * 按 6072e9be6 恢复（LP-0762）：旧位置 assets/harness/session-files.js:1132，
   * 非根子目录文件列表视图切换到父目录时同步更新 tab.path 并重载对应目录。
   */
  navigateFilesDirectory = async (target: ReaderTargetIdentity, tabId: string, nextPath = ""): Promise<ReaderFilesPayload | null> => {
    if (this.disposed) return null;
    const resolved = resolveScopeTarget(target);
    if (!resolved) {
      this.notifyMissingFileTarget(target, tabId);
      return null;
    }
    const normalizedNext = normalizeReaderPath(nextPath);
    const currentTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
    this.store.updateTab(tabId, { filesMeta: { ...(currentTab?.filesMeta ?? {}), path: normalizedNext } }, resolved.scopeKey);
    return this.loadDirectory(target, tabId, normalizedNext);
  };

  /**
   * 按 6072e9be6 恢复（LP-0762）：旧位置 assets/harness/session-files.js:1204-1234，
   * 调用 POST /api/workspace/open-browser 在系统默认浏览器中打开文件，401 触发 onUnauthorized，
   * 失败按服务端消息或「浏览器打开失败（HTTP {status}）」/「无法在浏览器中打开该文件」提示。
   */
  openFileInBrowser = async (
    target: ReaderTargetIdentity,
    filePath: string,
    opts: { readonly fileData?: { readonly path?: string; readonly root?: string; readonly outsideWorkspace?: boolean } | null } = {},
  ): Promise<{ readonly ok: boolean; readonly status?: number; readonly message?: string }> => {
    if (this.disposed) return { ok: false, message: "无法在浏览器中打开该文件" };
    const resolved = resolveScopeTarget(target);
    const requestPath = resolveWorkspaceFileRequestPath(opts.fileData, filePath);
    if (!resolved || !requestPath) {
      const msg = "当前会话没有可用的工作区文件";
      this.options.onNotice?.(msg, true);
      return { ok: false, message: msg };
    }
    try {
      const data = await this.postJson("/api/workspace/open-browser", { ...resolved.payload, path: requestPath });
      if (data && data.ok === false) {
        const status = typeof data.status === "number" ? data.status : undefined;
        const msg =
          asOptionalString(data.message) ||
          asOptionalString(data.error) ||
          (status !== undefined ? `浏览器打开失败（HTTP ${status}）` : "无法在浏览器中打开该文件");
        throw Object.assign(new Error(msg), status !== undefined ? { status, code: status } : {});
      }
      return { ok: true };
    } catch (error) {
      const rec = error && typeof error === "object" ? (error as Record<string, unknown>) : null;
      const status = typeof rec?.status === "number" ? rec.status : typeof rec?.code === "number" ? rec.code : undefined;
      const rawMsg = extractRawErrorMessage(error);
      const msg = rawMsg || (status !== undefined ? `浏览器打开失败（HTTP ${status}）` : "无法在浏览器中打开该文件");
      if (status === 401) {
        this.options.transport.onUnauthorized?.(toRuntimeApiError(error, msg));
      }
      this.options.onNotice?.(msg, true);
      return { ok: false, ...(status !== undefined ? { status } : {}), message: msg };
    }
  };

  loadFile = async (
    target: ReaderTargetIdentity,
    tabId: string,
    path: string,
    opts: { readonly window?: ReaderFileWindowRequest; readonly format?: ReaderFileFormatRequest; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderFileContent | null> => {
    if (this.disposed || !path) return null;
    const resolved = resolveScopeTarget(target);
    if (!resolved) {
      this.notifyMissingFileTarget(target, tabId, opts.quiet);
      return null;
    }
    const enhanced = this.options.getCapabilities?.().workspaceFilePreview !== false;
    const live = this.options.getCapabilities?.().workspaceFilesLive === true;
    const isWindowOrFormat = Boolean(opts.window || opts.format);
    const isIncrementalWindow = Boolean(opts.window && (opts.window.mode === "append" || opts.window.mode === "prepend"));
    const windowStateKey = `${resolved.scopeKey}::${tabId}`;
    const cacheKey = `file:${resolved.projectCacheKey}:${path}:${JSON.stringify([opts.window ?? null, opts.format ?? null])}`;
    if (isWindowOrFormat && !opts.quiet) {
      fileWindowReadStates.set(windowStateKey, { loading: true });
    } else if (!opts.quiet) {
      fileWindowReadStates.delete(windowStateKey);
    }
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      keepReadyOnError: isIncrementalWindow,
      fallbackError: "读取文件内容失败。",
      onError: error => {
        const failure = toRuntimeApiError(error, "读取文件内容失败。");
        const formattedMessage = formatWorkspaceFileRequestError(error, {
          fallback: "读取文件内容失败。",
          isIncrementalWindow,
        });
        // 按 6072e9be6 恢复（LP-0766）：旧位置 assets/harness/session-files.js:2189-2206，
        // 大文本分段读取或格式分页切换失败时，401/403/404/409/422 清空缓存与内容，非 401 在界面附带「重新打开」按钮，其他错误不静默吞错。
        if (isWindowOrFormat) {
          fileWindowReadStates.set(windowStateKey, {
            loading: false,
            isWindowOrFormatError: true,
            errorStatus: failure.status,
          });
          if (failure.status !== undefined && [401, 403, 404, 409, 422].includes(failure.status)) {
            this.fileCache.clear();
            return { loadState: "error", fileData: null, errorMessage: formattedMessage };
          }
          const currentFileData = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.fileData;
          if (currentFileData) {
            return { loadState: "ready", errorMessage: formattedMessage };
          }
          return { loadState: "error", fileData: null, errorMessage: formattedMessage };
        }
        fileWindowReadStates.delete(windowStateKey);
        // 按 6072e9be6 恢复（LP-0764 / LP-0763）：旧位置 assets/harness/session-files.js:1886-1894，
        // 401/403/404/409/422 清空旧内容并报错；其余失败在已有内容时保留旧内容并提示「正在显示上次内容：...」。
        if (failure.status !== undefined && [401, 403, 404, 409, 422].includes(failure.status)) {
          return { loadState: "error", fileData: null, errorMessage: formattedMessage };
        }
        const currentFileData = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.fileData;
        if (currentFileData) {
          const msg = formattedMessage.includes("正在显示上次内容：") ? formattedMessage : `正在显示上次内容：${formattedMessage}`;
          return { loadState: "ready", errorMessage: msg };
        }
        return { loadState: "error", fileData: null, errorMessage: formattedMessage };
      },
      execute: async token => {
        const previous = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.fileData;
        // 遵守后端 Window #[serde(deny_unknown_fields)]：仅传白名单字段 direction / offset / version，不透传前端 mode
        const windowPayload =
          enhanced && opts.window
            ? {
                direction: opts.window.direction,
                ...(opts.window.offset !== undefined ? { offset: opts.window.offset } : {}),
                ...((opts.window.version ?? previous?.fileVersion) ? { version: opts.window.version ?? previous?.fileVersion } : {}),
              }
            : undefined;
        let eff: Record<string, unknown>;
        try {
          eff = await this.fetchWithFileCache(cacheKey, !opts.window && !opts.format, token, (ifRevision, cached) =>
            this.requestWorkspaceFileEndpoint(
              enhanced ? "/api/workspace/preview" : "/api/workspace/file",
              {
                ...resolved.payload,
                path,
                live: live || undefined,
                ifRevision: opts.quiet ? previous?.revision : ifRevision,
                ifFileVersion: enhanced && live && opts.quiet ? previous?.fileVersion : undefined,
                window: windowPayload,
                page: enhanced ? opts.format?.page : undefined,
                sheet: enhanced ? opts.format?.sheet : undefined,
                representation: enhanced ? opts.format?.representation : undefined,
              },
              { kind: "file", enhanced, signal: token.signal, token, cacheKey, cached, isIncrementalWindow },
            ),
          );
        } catch (error) {
          // 大文件滚动自动加载若遇 409 文件版本已变化，自动回退重读最新默认窗口避免卡死
          const failure = toRuntimeApiError(error, "读取文件内容失败。");
          if (isIncrementalWindow && failure.status === 409) {
            eff = await this.requestWorkspaceFileEndpoint(
              enhanced ? "/api/workspace/preview" : "/api/workspace/file",
              { ...resolved.payload, path, live: live || undefined },
              { kind: "file", enhanced, signal: token.signal, token, cacheKey, isIncrementalWindow: false },
            );
            const refreshed = normalizeFilePreview(eff, path, enhanced);
            fileWindowReadStates.delete(windowStateKey);
            return { value: refreshed, patch: { fileData: refreshed } };
          }
          throw error;
        }
        fileWindowReadStates.delete(windowStateKey);
        if (opts.quiet && previous && (eff.notModified || (previous.revision && previous.revision === eff.revision))) return { value: previous, patch: {} };
        const incoming = normalizeFilePreview(eff, path, enhanced);
        const fileData = isIncrementalWindow && opts.window ? mergeTextWindowSegment(previous, incoming, opts.window.direction) : incoming;
        const patch: ReaderTabPatch = { fileData };
        // 按 6072e9be6 恢复（LP-0764）：旧位置 assets/harness/session-files.js:1864-1866，
        // 异步回包按后端规范路径 value.path 复核默认预览态（未指定行号且未手动覆盖偏好时）。
        const currentTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
        const isPlainText = fileData.previewKind === undefined || fileData.previewKind === "text" || fileData.previewKind === "markdown";
        if (currentTab && isPlainText && !currentTab.line && !isHtmlPreviewTab(currentTab)) {
          const hasManualPref =
            (currentTab.preferredSourceMode !== null && currentTab.preferredSourceMode !== undefined) ||
            (currentTab.computedViewMode !== undefined && currentTab.viewMode !== currentTab.computedViewMode);
          if (!hasManualPref) {
            const nextViewMode = isMarkdownFilePath(fileData.path || path) ? "preview" : "source";
            if (nextViewMode !== currentTab.viewMode || currentTab.computedViewMode !== nextViewMode) {
              patch.viewMode = nextViewMode;
              patch.computedViewMode = nextViewMode;
            }
          }
        }
        return { value: fileData, patch };
      },
    });
  };

  openFileTab = async (
    target: ReaderTargetIdentity,
    path: string,
    opts: {
      readonly line?: number | null;
      readonly window?: ReaderFileWindowRequest;
      readonly format?: ReaderFileFormatRequest;
      readonly preferSource?: boolean;
      readonly mobileParentTabId?: string | null;
    } = {},
  ): Promise<string | null> => {
    const mobileParentPatch = opts.mobileParentTabId !== undefined ? { mobileParentTabId: opts.mobileParentTabId } : {};
    if (!this.disposed && path && !resolveScopeTarget(target)) {
      this.options.onNotice?.(FILES_UNAVAILABLE_MESSAGE, false);
      return null;
    }
    this.mobileOverlay.advanceEpoch();
    const allowHtmlPreview = this.options.getCapabilities?.().workspaceHtmlPreview === true;
    // 用户要求（2026-12-18 15:33 & 2026-12-20）：所有入口打开 HTML 文件默认使用隔离预览显示，并与源码共用同一个 file 标签页原地切换；
    // 指定正整数行号、显式切回源码或非桌面端继续走源码，且已手动切换为源码的同路径标签不被强行弹回预览。
    if (shouldOpenHtmlAsPreview(path, { allowHtmlPreview, line: opts.line, preferSource: opts.preferSource })) {
      const resolved = resolveScopeTarget(target);
      if (!resolved || this.disposed) return null;
      const dedupeKey = buildTabDedupeKey({
        kind: "file",
        scopeKey: resolved.scopeKey,
        path,
        sourceThreadId: target.sourceThreadId ?? undefined,
        sourceProjectId: target.sourceProjectId ?? undefined,
      });
      const existingTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.dedupeKey === dedupeKey);
      if (existingTab?.preferredSourceMode === true) {
        return this.openScopedTab(
          target,
          { kind: "file", path, line: opts.line ?? null, defaultViewMode: "preview", ...mobileParentPatch },
          (_r, tabId) => this.loadFile(target, tabId, path, { window: opts.window, format: opts.format }),
          { includeSourceThread: true, guard: Boolean(path) },
        );
      }
      let oversized = false;
      const opened = this.store.openTab(
        {
          sourceProjectId: target.sourceProjectId ?? undefined,
          sourceThreadId: target.sourceThreadId ?? undefined,
          loadState: "loading",
          kind: "file",
          path,
          line: null,
          defaultViewMode: "preview",
          ...mobileParentPatch,
        },
        resolved.scopeKey,
      );
      if (!opened) return null;
      await this.loadHtmlPreview(resolved, opened.tab.id, path, {
        onOversized: () => {
          oversized = true;
        },
      });
      if (oversized && !this.disposed) {
        // 超过 4 MiB（HTTP 413）在同一个标签内原地降级为分块源码滚动视图，不关闭重建标签
        this.store.updateTab(
          opened.tab.id,
          { viewMode: "source", computedViewMode: "source", preferredSourceMode: true, htmlPreviewData: null, errorMessage: null },
          resolved.scopeKey,
        );
        await this.loadFile(target, opened.tab.id, path, { window: opts.window, format: opts.format });
      }
      return opened.tab.id;
    }
    return this.openScopedTab(
      target,
      {
        kind: "file",
        path,
        line: opts.line ?? null,
        ...(opts.preferSource ? { viewMode: "source", preferredSourceMode: true } : {}),
        ...(allowHtmlPreview && isHtmlFilePath(path) ? { defaultViewMode: "preview" } : {}),
        ...mobileParentPatch,
      },
      (_r, tabId) => this.loadFile(target, tabId, path, { window: opts.window, format: opts.format }),
      { includeSourceThread: true, guard: Boolean(path) },
    );
  };

  private async requestChangesRaw(payload: Record<string, unknown>, signal: AbortSignal, token?: ScopedRequestToken): Promise<Record<string, unknown>> {
    if (this.now() < this.legacyChangesUntil) return this.requestChangesEndpoint("/api/workspace/changes", payload, signal, token);
    try {
      return await this.requestChangesEndpoint("/api/workspace/changes", { ...payload, allRepositories: true }, signal, token);
    } catch (error) {
      const apiErr = toRuntimeApiError(error);
      if (apiErr.status === 400 && apiErr.message === "只能通过会话或项目标识读取变更") {
        this.legacyChangesUntil = this.now() + LEGACY_CHANGES_FALLBACK_MS;
        return this.requestChangesEndpoint("/api/workspace/changes", payload, signal, token);
      }
      throw error;
    }
  }

  loadChanges = async (
    target: ReaderTargetIdentity,
    tabId: string,
    opts: { readonly fresh?: boolean; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderChangesPayload | null> => {
    if (this.disposed) return null;
    const resolved = resolveScopeTarget(target);
    // 按 6072e9be6 恢复（LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:298-300,808-810，
    // 未选择已有会话且新建会话未选项目时不得静默返回，须给出明确引导提示。
    if (!resolved) {
      const candidateScope = target.scopeKey?.trim() || this.store.activeScopeKey;
      const targetTab = candidateScope ? this.store.sessions[candidateScope]?.tabs.find(t => t.id === tabId) : undefined;
      if (candidateScope && targetTab) {
        this.store.updateTab(tabId, { loadState: "error", changesData: [], changesMeta: null, errorMessage: CHANGES_UNAVAILABLE_MESSAGE }, candidateScope);
      } else if (!opts.quiet) {
        this.options.onNotice?.(CHANGES_UNAVAILABLE_MESSAGE, false);
      }
      return null;
    }
    const cached = this.changesCache.getList(resolved.projectCacheKey);
    const cachedParts = cached ? splitChanges(cached) : null;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      initialPatch: cachedParts
        ? { changesData: cachedParts.files, changesMeta: cachedParts.meta, errorMessage: null }
        : { loadState: "loading", errorMessage: null },
      fallbackError: "读取变更列表失败。",
      keepReadyOnError: Boolean(cached),
      onError: error => {
        const rawErrMsg = extractRawErrorMessage(error);
        const apiErr = toRuntimeApiError(error, "读取变更列表失败。");
        const message = formatChangesRequestError(error, { fallback: "读取变更列表失败。" });
        if (message.includes("变更列表响应无效")) {
          this.notifyOpenDiffTabsOnChangesFailure(resolved.scopeKey, message);
          return { loadState: "error", changesData: [], changesMeta: null, errorMessage: message };
        }
        // 按 6072e9be6 恢复（LP-0778 / LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:195,848-856。
        if (apiErr.status !== undefined && [403, 404, 409, 422].includes(apiErr.status)) {
          const failureMsg = formatChangesFailureMessage(message);
          this.invalidateProjectChanges(resolved.scopeKey, resolved.projectCacheKey, failureMsg);
          return { loadState: "error", changesData: [], changesMeta: null, errorMessage: failureMsg };
        }
        if (cached) {
          const warning = formatCachedChangesWarning(message);
          this.notifyOpenDiffTabsOnChangesFailure(resolved.scopeKey, rawErrMsg ? warning : CHANGES_LIVE_VERIFY_FAILED_MESSAGE);
          return { loadState: "ready", errorMessage: warning };
        }
        const failureMsg = formatChangesFailureMessage(message);
        this.notifyOpenDiffTabsOnChangesFailure(resolved.scopeKey, rawErrMsg ? failureMsg : CHANGES_LIVE_VERIFY_FAILED_MESSAGE);
        return { loadState: "error", errorMessage: failureMsg };
      },
      execute: async token => {
        let raw = await this.requestChangesRaw(this.buildLiveBody(resolved, {}, opts.fresh === true, cached?.revision), token.signal, token);
        if (!this.store.isScopedRequestValid(token)) return null;
        this.live.observe(tabId, raw);
        // 按 6072e9be6 恢复（LP-0778 / LP-0779）：旧位置 assets/harness/session-tools/changes-store.js:829-841，
        // notModified 且 root 变化时立即失效缓存并提示「工作目录已变化，正在重新读取变更。」后自动重读；revision 失配时去 ifRevision 重读。
        if (raw?.notModified === true && cached) {
          if (typeof raw.root === "string" && raw.root && cached.root && raw.root !== cached.root) {
            this.store.updateTab(
              tabId,
              { loadState: "loading", changesData: [], changesMeta: null, errorMessage: CHANGES_ROOT_RELOADING_MESSAGE },
              resolved.scopeKey,
              token,
            );
            this.invalidateProjectChanges(resolved.scopeKey, resolved.projectCacheKey, CHANGES_ROOT_RELOADING_MESSAGE);
            raw = await this.requestChangesRaw(this.buildLiveBody(resolved, {}, opts.fresh === true), token.signal, token);
            if (!this.store.isScopedRequestValid(token)) return null;
            this.live.observe(tabId, raw);
          } else if (raw.revision !== undefined && cached.revision !== undefined && raw.revision !== cached.revision) {
            raw = await this.requestChangesRaw(this.buildLiveBody(resolved, {}, opts.fresh === true), token.signal, token);
            if (!this.store.isScopedRequestValid(token)) return null;
            this.live.observe(tabId, raw);
          }
        }
        // 按 6072e9be6 恢复（LP-0268）：多仓库列表响应严格校验，拒绝越界/重复仓库并兼容旧单仓库响应（旧位置 changes-store.js:843）。
        let payload: ReaderChangesPayload;
        if (raw?.notModified === true && cached) {
          payload = cached;
        } else {
          const validated = validateChangesListResponse(raw);
          if (!validated) throw new Error("变更列表响应无效，请重新打开变更页。");
          payload = validated;
        }
        // 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-store.js:760-772。
        // 工作目录 root 变化时清空旧详情缓存并通知所有已打开 Diff 标签；同 root 且正在划词选区时暂缓覆盖重绘。
        const rootChanged = Boolean(cached?.root && payload.root && cached.root !== payload.root);
        if (rootChanged) {
          this.deferredChangesList.delete(tabId);
          this.invalidateSessionDiffTabsForRootChange(resolved.scopeKey, resolved.projectCacheKey);
        } else if (cached && this.isReadingChangesSelection("changes")) {
          if (payload !== cached) this.changesCache.setList(resolved.projectCacheKey, payload);
          this.deferredChangesList.set(tabId, {
            scopeKey: resolved.scopeKey,
            projectCacheKey: resolved.projectCacheKey,
            payload,
            authEpoch: token.authEpoch,
          });
          this.ensureSelectionListener();
          return { value: payload, patch: {} };
        }
        if (payload !== cached) this.changesCache.setList(resolved.projectCacheKey, payload);
        if (
          opts.quiet &&
          !rootChanged &&
          payload.revision &&
          this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.changesMeta?.revision === payload.revision
        ) {
          return { value: payload, patch: {} };
        }
        const { files, meta } = splitChanges(payload);
        return { value: payload, patch: { changesData: files, changesMeta: meta } };
      },
    });
  };

  hasDeferredChangesList = (tabId: string): boolean => this.deferredChangesList.has(tabId);

  openChangesTab = (target: ReaderTargetIdentity, opts: { readonly fresh?: boolean } = {}): Promise<string | null> =>
    this.openScopedTab(target, { kind: "changes" }, (_r, tabId) => this.loadChanges(target, tabId, opts), { includeSourceThread: true });

  loadDiff = async (
    target: ReaderTargetIdentity,
    tabId: string,
    change: ReaderDiffTarget,
    opts: { readonly fresh?: boolean; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderDiffContent | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed || !change.path) return null;
    const detailKey = buildChangeKey(change);
    this.changesCache.pinActiveDetail(resolved.projectCacheKey, detailKey);
    const cached = this.changesCache.getDetail(resolved.projectCacheKey, detailKey);
    const hadConfirmedDiff = Boolean(cached || this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.diffData);
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      initialPatch: cached ? { diffData: cached, errorMessage: null } : { loadState: "loading", errorMessage: null },
      fallbackError: "读取文件差异失败。",
      keepReadyOnError: Boolean(cached),
      onError: error => {
        const apiErr = toRuntimeApiError(error, "读取文件差异失败。");
        const message = formatChangesRequestError(error, { fallback: "读取文件差异失败。" });
        if (message.includes("变更详情响应无效") || message.includes("文件差异响应无效")) {
          return { loadState: "error", diffData: null, errorMessage: message };
        }
        // 按 6072e9be6 恢复（LP-0284）：首次新开的临时变更标签（从未确认过差异）遇 409/无差异自动关闭不残留空标签；曾确认过差异的既有标签保留不误关。
        if (!hadConfirmedDiff && apiErr.status === 409) {
          this.changesCache.invalidateProject(resolved.projectCacheKey);
          this.store.closeTab(tabId, resolved.scopeKey);
          return { loadState: "error", diffData: null, errorMessage: message };
        }
        // 按 6072e9be6 恢复（LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:681-686，
        // 409 状态变更时非选区清空当前详情并 350ms 后自动刷新变更列表；403/404/422 立即失效项目缓存并提示「读取差异失败：...」。
        if (apiErr.status === 409) {
          const conflictText = apiErr.message && apiErr.message !== "HTTP 409" ? apiErr.message : CHANGES_CONFLICT_MESSAGE;
          this.scheduleChangesConflictRefresh(target, resolved.scopeKey);
          if (this.isReadingChangesSelection("diff") && cached) {
            return { loadState: "ready", errorMessage: conflictText };
          }
          this.changesCache.invalidateProject(resolved.projectCacheKey);
          return { loadState: "error", diffData: null, errorMessage: conflictText };
        }
        if (apiErr.status !== undefined && [403, 404, 409, 422].includes(apiErr.status)) {
          this.changesCache.invalidateProject(resolved.projectCacheKey);
          return { loadState: "error", diffData: null, errorMessage: formatDiffFailureMessage(message) };
        }
        // 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-views.js:687-689。
        if (cached) {
          return { loadState: "ready", errorMessage: formatCachedChangesWarning(message) };
        }
        return { loadState: "error", diffData: null, errorMessage: formatDiffFailureMessage(message) };
      },
      execute: async token => {
        let scopeTokens = this.activeDiffLoadTokens.get(resolved.scopeKey);
        if (!scopeTokens) {
          scopeTokens = new Set();
          this.activeDiffLoadTokens.set(resolved.scopeKey, scopeTokens);
        }
        scopeTokens.add(token);
        try {
          const baseDiffBody = this.buildLiveBody(resolved, { path: change.path, section: change.section, repository: change.repository }, opts.fresh === true);
          let raw = await this.requestChangesEndpoint(
            "/api/workspace/change",
            this.buildLiveBody(resolved, { path: change.path, section: change.section, repository: change.repository }, opts.fresh === true, cached?.revision),
            token.signal,
            token,
          );
          if (!this.store.isScopedRequestValid(token)) return null;
          this.live.observe(tabId, raw);
          // 按 6072e9be6 恢复（LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:639-644，
          // 详情返回 root 与列表 root 不一致时立即清空项目缓存并自动刷新变更列表。
          const cachedListRoot = this.changesCache.getList(resolved.projectCacheKey)?.root;
          if (typeof raw?.root === "string" && raw.root && cachedListRoot && raw.root !== cachedListRoot) {
            this.invalidateSessionDiffTabsForRootChange(resolved.scopeKey, resolved.projectCacheKey);
            this.refreshChangesTabInScope(target, resolved.scopeKey);
            return null;
          }
          // 按 6072e9be6 恢复（LP-0268 / LP-0781）：notModified 但 revision/root 与本地缓存失配时去掉 ifRevision 重读完整差异（旧位置 changes-views.js:654-662）。
          let detail: ReaderDiffContent;
          if (raw?.notModified === true) {
            const revisionMatches = Boolean(cached && raw.revision === cached.revision);
            const rootMatches = Boolean(cached && (!cached.root || raw.root === cached.root) && (!cachedListRoot || !raw.root || raw.root === cachedListRoot));
            if (cached && revisionMatches && rootMatches) {
              detail = cached;
            } else {
              raw = await this.requestChangesEndpoint("/api/workspace/change", baseDiffBody, token.signal, token);
              if (!this.store.isScopedRequestValid(token)) return null;
              this.live.observe(tabId, raw);
              const validated = validateChangesDetailResponse(raw, change);
              if (!validated) throw new Error("变更详情响应无效，请重新打开变更页。");
              detail = validated;
            }
          } else {
            const validated = validateChangesDetailResponse(raw, change);
            if (!validated) throw new Error("变更详情响应无效，请重新打开变更页。");
            detail = validated;
          }
          // 按 6072e9be6 恢复（LP-0778 / LP-0781）：旧位置 assets/harness/session-tools/changes-views.js:665-670，详情 root 与列表不一致时清空旧缓存并自动刷新列表。
          const latestListRoot = this.changesCache.getList(resolved.projectCacheKey)?.root;
          if (latestListRoot && detail.root && detail.root !== latestListRoot) {
            this.invalidateSessionDiffTabsForRootChange(resolved.scopeKey, resolved.projectCacheKey);
            this.refreshChangesTabInScope(target, resolved.scopeKey);
            return null;
          }
          if (detail !== cached) this.changesCache.setDetail(resolved.projectCacheKey, detailKey, detail);
          // 按 6072e9be6 恢复（LP-0778）：旧位置 assets/harness/session-tools/changes-views.js:673，划词选区期间暂缓覆盖 Diff DOM。
          const currentTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
          if (currentTab?.diffData && this.isReadingChangesSelection("diff")) {
            this.deferredDiffDetail.set(tabId, {
              scopeKey: resolved.scopeKey,
              projectCacheKey: resolved.projectCacheKey,
              detailKey,
              detail,
              authEpoch: token.authEpoch,
            });
            this.ensureSelectionListener();
            return { value: detail, patch: {} };
          }
          if (opts.quiet && detail.revision && currentTab?.diffData?.revision === detail.revision) {
            return { value: detail, patch: {} };
          }
          return { value: detail, patch: { diffData: detail } };
        } finally {
          scopeTokens.delete(token);
          if (scopeTokens.size === 0) this.activeDiffLoadTokens.delete(resolved.scopeKey);
        }
      },
    });
  };

  // 按 6072e9be6 恢复（LP-0308 / LP-0775）：旧位置 assets/harness/session-tools/changes-pages.js:691-763 与 changes-store.js:774-795。
  // 按 6072e9be6 恢复（LP-0773）：旧位置 assets/harness/session-tools.js:495-565 与 changes-pages.js:691-763。
  // 外部直达文件变更：多仓自动剥离 repository/ 前缀，先刷新列表，精确匹配 (repository, section, path)，未命中则回退同 (repository, path) 跨分区匹配；
  // 清理旧分区缓存时保护跨分区回退不被误杀；桌面端维护 provisionalDiffTabIds 防止并发双击无差异新文件残留空标签且不误关已确认既有标签；
  // 移动端经 mobileOverlay 协调跨项目 mobileOverride（仅包裹同步切页前缀绝不跨 await）与 mobileOpenChangeEpoch 防迟到回包反杀退场动画或新页。
  getLastOpenChangeOutcome = (): "opened" | "missing" | "aborted" => this.lastOpenChangeOutcome;

  openChange = async (
    target: ReaderTargetIdentity,
    change: ReaderDiffTarget,
    opts: {
      readonly line?: number | null;
      readonly fresh?: boolean;
      readonly snapshot?: unknown;
      readonly singleInstance?: boolean;
      readonly mobileParentTabId?: string | null;
    } = {},
  ): Promise<boolean> => {
    const mobileParentPatch = opts.mobileParentTabId !== undefined ? { mobileParentTabId: opts.mobileParentTabId } : {};
    this.lastOpenChangeOutcome = "missing";
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed || !change.path) return false;
    const singleInstance = opts.singleInstance === true;
    const normalizedRepo = typeof change.repository === "string" ? change.repository.replaceAll("\\", "/").replace(/\/+$/u, "") : "";
    let normalizedPath = change.path.replaceAll("\\", "/");
    if (normalizedRepo && normalizedPath.startsWith(`${normalizedRepo}/`)) {
      normalizedPath = normalizedPath.slice(normalizedRepo.length + 1);
    }
    const normalizedSection: ReaderDiffSection = change.section || "unstaged";
    const normalizedChange: ReaderDiffTarget = {
      path: normalizedPath,
      section: normalizedSection,
      ...(normalizedRepo ? { repository: normalizedRepo } : {}),
    };
    const targetKey = buildChangeKey(normalizedChange);

    const openSlotKey = singleInstance ? `single::${resolved.scopeKey}` : `multi::${resolved.scopeKey}::${targetKey}`;
    const prevOpen = this.activeDiffOpens.get(openSlotKey);
    if (prevOpen) {
      prevOpen.controller.abort(new DOMException("切换变更目标", "AbortError"));
      this.activeDiffOpens.delete(openSlotKey);
    }

    const mobileCrossOverride: MobileOverlayOverrideContext | null = (() => {
      if (!singleInstance) return null;
      if (target.sourceProjectId?.trim()) return { projectId: target.sourceProjectId.trim() };
      if (target.sourceThreadId?.trim()) return { threadId: target.sourceThreadId.trim() };
      const base = this.mobileOverlay.getBaseContext();
      if (target.projectId?.trim() && (base.threadId || target.projectId.trim() !== (base.projectId || ""))) {
        return { projectId: target.projectId.trim() };
      }
      return null;
    })();
    if (singleInstance && this.mobileOverlay.isExiting()) {
      this.mobileOverlay.flushImmediateExit();
    }
    const mobileOpenEpoch = singleInstance ? this.mobileOverlay.advanceEpoch() : 0;

    const openInitialSync = () => {
      const prevDiffTabIds = singleInstance ? (this.store.sessions[resolved.scopeKey]?.tabs ?? []).filter(t => t.kind === "diff").map(t => t.id) : [];
      const res = this.store.openTab(
        {
          sourceProjectId: target.sourceProjectId ?? undefined,
          sourceThreadId: target.sourceThreadId ?? undefined,
          kind: "diff",
          path: normalizedChange.path,
          section: normalizedChange.section,
          repository: normalizedChange.repository,
          line: opts.line ?? null,
          loadState: "loading",
          errorMessage: null,
          ...mobileParentPatch,
        },
        resolved.scopeKey,
      );
      if (res && singleInstance) {
        for (const oldId of prevDiffTabIds) {
          if (oldId !== res.tab.id) {
            this.provisionalDiffTabIds.delete(`${resolved.scopeKey}::${oldId}`);
            this.store.closeTab(oldId, resolved.scopeKey);
          }
        }
      }
      return res;
    };

    const opened = singleInstance ? this.mobileOverlay.beginSwitch(mobileCrossOverride, openInitialSync) : openInitialSync();
    if (!opened) return false;
    const initialTabId = opened.tab.id;
    const provisionalKey = `${resolved.scopeKey}::${initialTabId}`;
    // 回归防护（P1-3）：新建临时变更标签在 provisionalDiffTabIds 登记，
    // 避免并发双击“已无差异”新变更文件时第二次 openTab 返回 reused=true 而跳过关闭残留空标签。
    if (!opened.reused) {
      this.provisionalDiffTabIds.add(provisionalKey);
    }

    const openSeq = ++this.diffOpenSeq;
    const controller = new AbortController();
    this.activeDiffOpens.set(openSlotKey, { seq: openSeq, controller });
    const scopedToken = this.store.beginScopedRequest(resolved.scopeKey, undefined, initialTabId);
    const onTokenAbort = () => controller.abort(scopedToken.signal.reason);
    if (scopedToken.signal.aborted) onTokenAbort();
    else scopedToken.signal.addEventListener("abort", onTokenAbort, { once: true });

    const isStillCurrent = (): boolean => {
      if (this.disposed || controller.signal.aborted) return false;
      if (singleInstance && !this.mobileOverlay.isEpochCurrent(mobileOpenEpoch)) return false;
      if (!this.store.isScopedRequestValid(scopedToken)) return false;
      if (this.activeDiffOpens.get(openSlotKey)?.seq !== openSeq) return false;
      const session = this.store.sessions[resolved.scopeKey];
      if (!session || !session.open) return false;
      const currentTab = session.tabs.find(t => t.id === initialTabId);
      if (!currentTab) return false;
      if (singleInstance && session.activeTabId !== initialTabId) return false;
      return buildChangeKey({ repository: currentTab.repository, section: currentTab.section ?? "unstaged", path: currentTab.path }) === targetKey;
    };

    try {
      const cachedList = this.changesCache.getList(resolved.projectCacheKey);
      let list: ReaderChangesPayload | null = null;
      const snapshotList = opts.snapshot !== undefined ? validateChangesListResponse(opts.snapshot) : null;
      if (snapshotList) {
        list = snapshotList;
      } else {
        try {
          const raw = await this.requestChangesRaw(
            this.buildLiveBody(resolved, {}, opts.fresh !== false, cachedList?.revision),
            controller.signal,
            scopedToken,
          );
          if (!isStillCurrent()) {
            this.lastOpenChangeOutcome = "aborted";
            return false;
          }
          if (raw?.notModified === true && cachedList) {
            list = cachedList;
          } else {
            list = validateChangesListResponse(raw);
          }
        } catch (error) {
          if (isAbortError(error) || !isStillCurrent()) {
            this.lastOpenChangeOutcome = "aborted";
            return false;
          }
          list = null;
        }
      }

      if (!isStillCurrent()) {
        this.lastOpenChangeOutcome = "aborted";
        return false;
      }

      if (list) {
        const nextIds = new Set(list.files.map(buildChangeKey));
        const hasStaleCachedDetail =
          Boolean(cachedList && cachedList.root && list.root && cachedList.root !== list.root) ||
          Boolean(cachedList && cachedList.files.some(entry => !nextIds.has(buildChangeKey(entry))));
        // 清理列表中已失效的旧分区详情缓存，但绝不因旧分区缺席而作废本次 openSeq 跨分区回退（W5-4 回归防护）。
        if (hasStaleCachedDetail) {
          this.changesCache.invalidateProject(resolved.projectCacheKey);
        }
        this.changesCache.setList(resolved.projectCacheKey, list);
      }

      const files = list?.files ?? [];
      const matched =
        files.find(entry => buildChangeKey(entry) === targetKey) ??
        files.find(entry => entry.path === normalizedChange.path && normalizeReaderPath(entry.repository) === normalizedRepo) ??
        null;

      if (!matched) {
        const isProvisional = this.provisionalDiffTabIds.has(provisionalKey);
        if (singleInstance) {
          // 回归防护（W5-4 / StructFix-3）：仅当本次仍为移动端最新打开意图时才收起覆盖层并清理覆写上下文，
          // 防止用户返回触发退场、切上下文或 popstate 重进后被旧请求反杀。
          if (this.mobileOverlay.isEpochCurrent(mobileOpenEpoch) && isStillCurrent()) {
            this.provisionalDiffTabIds.delete(provisionalKey);
            this.store.closeTab(initialTabId, resolved.scopeKey);
            this.store.setPanelOpen(false, resolved.scopeKey);
            this.mobileOverlay.clearStaleMobileOverride();
          }
          return false;
        }
        if (isProvisional && isStillCurrent()) {
          this.provisionalDiffTabIds.delete(provisionalKey);
          this.store.closeTab(initialTabId, resolved.scopeKey);
        } else if (isStillCurrent()) {
          this.store.updateTab(
            initialTabId,
            {
              loadState: "error",
              diffData: null,
              errorMessage: formatMissingChangeMessage(list, normalizedChange) || "当前范围已无差异。",
            },
            resolved.scopeKey,
            scopedToken,
          );
        }
        return false;
      }

      let targetTabId = initialTabId;
      if (matched.section !== normalizedChange.section || normalizeReaderPath(matched.repository) !== normalizedRepo) {
        this.internalDiffTabReplace = true;
        let matchedOpen: { readonly tab: ReaderTab; readonly reused: boolean } | null = null;
        try {
          matchedOpen = this.store.openTab(
            {
              sourceProjectId: target.sourceProjectId ?? undefined,
              sourceThreadId: target.sourceThreadId ?? undefined,
              kind: "diff",
              path: matched.path,
              section: matched.section,
              repository: matched.repository,
              line: opts.line ?? null,
              loadState: "loading",
              errorMessage: null,
              ...mobileParentPatch,
            },
            resolved.scopeKey,
          );
          if (!matchedOpen) return false;
          targetTabId = matchedOpen.tab.id;
          if (!matchedOpen.reused) {
            this.provisionalDiffTabIds.add(`${resolved.scopeKey}::${targetTabId}`);
          }
          if (this.provisionalDiffTabIds.has(provisionalKey) && initialTabId !== targetTabId) {
            this.provisionalDiffTabIds.delete(provisionalKey);
            this.store.closeTab(initialTabId, resolved.scopeKey);
          }
        } finally {
          this.internalDiffTabReplace = false;
        }
      }

      const detail = await this.loadDiff(target, targetTabId, matched, { fresh: opts.fresh !== false });
      if (this.disposed || this.activeDiffOpens.get(openSlotKey)?.seq !== openSeq) {
        this.lastOpenChangeOutcome = "aborted";
        return false;
      }
      if (singleInstance && !this.mobileOverlay.isEpochCurrent(mobileOpenEpoch)) {
        this.lastOpenChangeOutcome = "aborted";
        return false;
      }
      if (detail !== null) {
        this.provisionalDiffTabIds.delete(`${resolved.scopeKey}::${initialTabId}`);
        this.provisionalDiffTabIds.delete(`${resolved.scopeKey}::${targetTabId}`);
        this.lastOpenChangeOutcome = "opened";
        return true;
      }
      // 按 6072e9be6 恢复（LP-0284）：旧位置 scripts/workspace-tabs.test.mjs:9843，
      // 首次新建的临时变更标签在阶段 2 详情 409/无差异失败时也须自动关闭不残留空标签；已确认存在过的既有标签不误关。
      const targetProvisionalKey = `${resolved.scopeKey}::${targetTabId}`;
      const isTargetProvisional = this.provisionalDiffTabIds.has(targetProvisionalKey) || this.provisionalDiffTabIds.has(provisionalKey);
      if (isTargetProvisional && isStillCurrent()) {
        this.provisionalDiffTabIds.delete(provisionalKey);
        this.provisionalDiffTabIds.delete(targetProvisionalKey);
        this.store.closeTab(targetTabId, resolved.scopeKey);
        if (singleInstance) {
          this.store.setPanelOpen(false, resolved.scopeKey);
          this.mobileOverlay.clearStaleMobileOverride();
        }
      }
      return false;
    } finally {
      scopedToken.signal.removeEventListener("abort", onTokenAbort);
      this.store.completeScopedRequest(scopedToken);
      if (this.activeDiffOpens.get(openSlotKey)?.seq === openSeq) {
        this.activeDiffOpens.delete(openSlotKey);
      }
    }
  };

  openDiffTab = (
    target: ReaderTargetIdentity,
    change: ReaderDiffTarget,
    opts: { readonly line?: number | null; readonly fresh?: boolean; readonly mobileParentTabId?: string | null } = {},
  ): Promise<string | null> =>
    this.openScopedTab(
      target,
      {
        kind: "diff",
        path: change.path,
        section: change.section,
        repository: change.repository,
        line: opts.line ?? null,
        ...(opts.mobileParentTabId !== undefined ? { mobileParentTabId: opts.mobileParentTabId } : {}),
      },
      (_r, tabId) => this.loadDiff(target, tabId, change, { fresh: opts.fresh }),
      { includeSourceThread: true, guard: Boolean(change.path) },
    );

  openHtmlPreviewTab = (target: ReaderTargetIdentity, path: string, opts: { readonly reloadSeq?: number } = {}): Promise<string | null> =>
    this.openScopedTab(
      target,
      { kind: "file", path, line: null, viewMode: "preview", preferredSourceMode: false, defaultViewMode: "preview" },
      (resolved, tabId) => this.loadHtmlPreview(resolved, tabId, path, opts),
      {
        includeSourceThread: true,
        requireLoadResult: true,
        guard: Boolean(path),
      },
    );

  private loadHtmlPreview(resolved: ResolvedScope, tabId: string, path: string, opts: { reloadSeq?: number; quiet?: AbortSignal; onOversized?: () => void }) {
    const existingPreview = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.htmlPreviewData ?? null;
    const previous = opts.quiet ? existingPreview : null;
    const live = this.options.getCapabilities?.().workspaceFilesLive;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      fallbackError: "无法初始化 HTML 隔离预览。",
      onError: error => {
        const failure = toRuntimeApiError(error, "无法初始化 HTML 隔离预览。");
        if (isOversizedHtmlPreviewError(failure)) {
          opts.onOversized?.();
          if (opts.onOversized) return {};
        }
        return null;
      },
      execute: async token => {
        const result = await this.postJson(
          "/api/workspace/html-preview-session",
          {
            ...resolved.payload,
            path,
            live: live || undefined,
            leaseId: live ? previous?.leaseId : undefined,
            ifRevision: live ? previous?.revision : undefined,
          },
          { signal: token.signal, preferWsRead: false },
        );
        if (this.store.isScopedRequestValid(token)) this.live.observe(tabId, result);
        if (result.notModified === true && previous) return { value: previous, patch: {} };
        const leaseId = asOptionalString(result?.leaseId) ?? "";
        const previewUrl = asOptionalString(result?.url) ?? "";
        // 标签中途关闭、切回源码、授权切换或地址非法时立即撤销孤儿租约，杜绝服务端泄漏。
        const currentTab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
        const valid = this.store.isScopedRequestValid(token) && isHtmlPreviewTab(currentTab);
        if (!valid || result?.ok !== true || !leaseId || !isSafeHtmlPreviewUrl(previewUrl)) {
          if (leaseId) void this.revokeHtmlPreviewLease(leaseId);
          if (!valid) return null;
          throw new Error("服务端返回的 HTML 隔离预览地址无效。");
        }
        const htmlPreviewData: ReaderHtmlPreviewContent = {
          path,
          leaseId,
          previewUrl,
          revision: asOptionalString(result.revision),
          reloadSeq: opts.reloadSeq ?? (existingPreview ? (existingPreview.reloadSeq ?? 0) + 1 : 0),
        };
        return { value: htmlPreviewData, patch: { htmlPreviewData } };
      },
    });
  }

  private clearOpenInCaches(): void {
    this.openInCacheEpoch += 1;
    this.openInCache.clear();
    this.openInTextEditorsCache.clear();
    this.openInInFlight.clear();
  }

  private syncOpenInCacheScope(): string {
    const scope = this.options.getAuthScope?.() ?? "";
    if (this.openInCacheScope !== null && this.openInCacheScope !== scope) {
      this.clearOpenInCaches();
    }
    this.openInCacheScope = scope;
    return scope;
  }

  // 用户要求右键菜单的「打开方式」二级菜单提前加载、点击即可直接显示：
  // 顶部 Open in 与右键「打开方式」共享按完整上下文键（授权范围/会话或项目/连接代次/目录/实例/文件路径）隔离的 30 秒短缓存，
  // 供父菜单刚打开且后台预加载尚在途中时零闪现渲染，预加载返回与点击启动前复核仍始终请求服务端真实结果。（LP-0678 按 6072e9be6 恢复）
  private rememberOpenInTargets(cacheKey: string, editorKey: string, result: OpenInTargetsResult): void {
    this.openInCache.delete(cacheKey);
    this.openInCache.set(cacheKey, { result, at: this.now() });
    while (this.openInCache.size > OPEN_IN_CACHE_MAX_ENTRIES) {
      const oldest = this.openInCache.keys().next().value;
      if (oldest === undefined) break;
      this.openInCache.delete(oldest);
    }
    // 同一会话/工作区下的文本类文件共享通用编辑器列表（排除文件专属 defaultApp），
    // 让右键新文本文件展开「打开方式」时零闪现渲染通用编辑器，后台预加载返回后再静默补齐 defaultApp。（LP-0678 按 6072e9be6 恢复）
    if (editorKey) {
      const sharedEditors = result.targets.filter(item => item.target !== "defaultApp");
      if (sharedEditors.length > 0) {
        this.openInTextEditorsCache.delete(editorKey);
        this.openInTextEditorsCache.set(editorKey, { result: { root: result.root, targets: sharedEditors }, at: this.now() });
        while (this.openInTextEditorsCache.size > OPEN_IN_TEXT_EDITORS_CACHE_MAX_ENTRIES) {
          const oldest = this.openInTextEditorsCache.keys().next().value;
          if (oldest === undefined) break;
          this.openInTextEditorsCache.delete(oldest);
        }
      }
    }
  }

  // 按 6072e9be6 恢复（LP-0334 / LP-0678）：旧位置 assets/harness/features/session/open-in.js:723-744；
  // 供右键「打开方式」子菜单在预加载尚在途中时同步读取 30 秒同身份短缓存及文本通用编辑器共享缓存，实现零闪现渲染。
  peekOpenInTargets = (target: ReaderTargetIdentity, path?: string): OpenInTargetsResult | null => {
    const resolved = resolveScopeTarget(target);
    if (!resolved) return null;
    this.syncOpenInCacheScope();
    const cleanPath = path?.trim() || "";
    const cacheKey = JSON.stringify([resolved.scopeKey, resolved.projectCacheKey, cleanPath]);
    const cached = this.openInCache.get(cacheKey);
    if (cached) {
      if (this.now() - cached.at < OPEN_IN_CACHE_TTL_MS) return cached.result;
      this.openInCache.delete(cacheKey);
    }
    if (cleanPath) {
      const editorKey = JSON.stringify([resolved.scopeKey, resolved.projectCacheKey]);
      const shared = this.openInTextEditorsCache.get(editorKey);
      if (shared) {
        if (this.now() - shared.at < OPEN_IN_CACHE_TTL_MS) return shared.result;
        this.openInTextEditorsCache.delete(editorKey);
      }
    }
    return null;
  };

  // 按 6072e9be6 恢复（LP-0678）：旧位置 assets/harness/features/session/open-in.js:748-795，
  // 请求前后双重核对会话/授权归属、AbortSignal 隔离复用在途请求及非 AbortError 失败清缓存。
  loadOpenInTargets = async (
    target: ReaderTargetIdentity,
    path?: string,
    opts: { readonly force?: boolean; readonly signal?: AbortSignal; readonly reuseInFlight?: boolean; readonly owns?: () => boolean } = {},
  ): Promise<OpenInTargetsResult> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved) throw new Error("当前会话没有可用的工作区打开目标。");
    const startAuthEpoch = this.store.authEpoch;
    const startAuthScope = this.syncOpenInCacheScope();
    const isStillOwned = () =>
      !this.disposed && this.store.authEpoch === startAuthEpoch && (this.options.getAuthScope?.() ?? "") === startAuthScope && (!opts.owns || opts.owns());
    if (!isStillOwned()) throw new Error(OPEN_IN_SESSION_CHANGED_MESSAGE);

    const cleanPath = path?.trim() || "";
    const cacheKey = JSON.stringify([resolved.scopeKey, resolved.projectCacheKey, cleanPath]);
    const editorKey = cleanPath ? JSON.stringify([resolved.scopeKey, resolved.projectCacheKey]) : "";
    const allowReuse = !opts.force && opts.reuseInFlight !== false;
    if (allowReuse) {
      const cached = this.openInCache.get(cacheKey);
      if (cached && this.now() - cached.at < OPEN_IN_CACHE_TTL_MS) return cached.result;
      const inFlight = this.openInInFlight.get(cacheKey);
      if (inFlight && inFlight.epoch === this.openInCacheEpoch && !inFlight.signal?.aborted) {
        const result = await awaitWithAbort(inFlight.promise, opts.signal);
        if (!isStillOwned()) throw new Error(OPEN_IN_SESSION_CHANGED_MESSAGE);
        return result;
      }
    }
    const epoch = this.openInCacheEpoch;
    const requestPromise = this.postJson("/api/workspace/open-in-targets", { ...resolved.payload, path: cleanPath || undefined }, { signal: opts.signal })
      .then(
        raw => {
          if (!isStillOwned()) throw new Error(OPEN_IN_SESSION_CHANGED_MESSAGE);
          if (raw?.ok !== true || typeof raw.root !== "string" || !raw.root || raw.root.length > 32768 || !Array.isArray(raw.targets)) {
            throw new Error("工作区应用列表无效，请重新打开会话。");
          }
          // 按 6072e9be6 恢复（LP-0335）：旧位置 assets/harness/features/session/open-in.js:176；
          // 文件级打开方式必须校验服务端返回的文件路径与所选文件一致。
          if (cleanPath && raw.path !== cleanPath) {
            throw new Error("应用列表与所选文件不一致，请重新打开文件菜单。");
          }
          const targets: OpenInAppTarget[] = [];
          const seen = new Set<string>();
          for (const entry of raw.targets) {
            const rec = asRecord(entry);
            const id = asString(rec.target) ?? asString(rec.id) ?? "";
            const label = asOptionalString(rec.label);
            // 按 6072e9be6 恢复（LP-0676）：旧位置 assets/harness/features/session/open-in.js:179-185，严格校验 applicationIds 白名单与 available === true。
            if (!id || !label || label.length > 80 || rec.available !== true || seen.has(id)) continue;
            // Default app 只属于正文文件的打开方式（按 6072e9be6 恢复 LP-0335：旧位置 open-in.js:178-183）。
            if (id === "defaultApp" ? !cleanPath : !OPEN_IN_APPLICATION_IDS.has(id)) continue;
            seen.add(id);
            // 仅实例 CLI 会话入口带会话占用状态；纯 WSL 入口只进入系统终端，不参与会话占用锁定。（LP-0196 按 6072e9be6 恢复：旧位置 features/session/open-in.js:189）
            const occupancy =
              OPEN_IN_INSTANCE_CLI_IDS.has(id) && typeof rec.occupancy === "string" && OCCUPANCY_SET.has(rec.occupancy)
                ? (rec.occupancy as OpenInAppTarget["occupancy"])
                : undefined;
            targets.push({ target: id, label, available: true, icon: safeUrl(rec.icon, isSafeNativePngIconUrl), ...(occupancy ? { occupancy } : {}) });
          }
          const normalized: OpenInTargetsResult = { root: raw.root, targets };
          if (epoch === this.openInCacheEpoch) this.rememberOpenInTargets(cacheKey, editorKey, normalized);
          return normalized;
        },
        error => {
          // 按 6072e9be6 恢复（LP-0334 / LP-0678）：旧位置 assets/harness/features/session/open-in.js:772-775；
          // 强制复核或拉取失败（非 AbortError）时必须驱逐同身份旧缓存，避免残留已删除或失效项。
          if (!isAbortError(error)) {
            this.openInCache.delete(cacheKey);
            if (editorKey) this.openInTextEditorsCache.delete(editorKey);
            if (this.openInInFlight.get(cacheKey)?.promise === requestPromise) {
              this.openInInFlight.delete(cacheKey);
            }
          }
          throw error;
        },
      )
      .finally(() => {
        if (this.openInInFlight.get(cacheKey)?.promise === requestPromise) this.openInInFlight.delete(cacheKey);
      });
    if (allowReuse) {
      this.openInInFlight.set(cacheKey, { epoch, promise: requestPromise, signal: opts.signal });
      opts.signal?.addEventListener?.(
        "abort",
        () => {
          if (this.openInInFlight.get(cacheKey)?.promise === requestPromise) {
            this.openInInFlight.delete(cacheKey);
          }
        },
        { once: true },
      );
    }
    return requestPromise;
  };

  prefetchOpenInTargets = (target: ReaderTargetIdentity, path?: string): Promise<OpenInTargetsResult | null> =>
    this.loadOpenInTargets(target, path, { force: false }).catch(() => null);

  openInApplication = async (
    target: ReaderTargetIdentity,
    appTarget: string,
    opts: { readonly path?: string; readonly releaseHarness?: boolean; readonly receiptId?: string } = {},
  ): Promise<Record<string, unknown>> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved) throw new Error("当前会话没有可用的工作区打开目标。");
    const cleanPath = opts.path?.trim() || "";
    const authScope = this.options.getAuthScope?.() || resolved.scopeKey;
    const identityLock = "projectId" in resolved.payload ? ["project", resolved.payload.projectId] : [resolved.payload.threadId];
    const requestLockKey = JSON.stringify([authScope, ...identityLock, cleanPath]);
    if (this.workspaceOpenRequests.has(requestLockKey)) return {};
    this.workspaceOpenRequests.add(requestLockKey);

    // 顶部 Open in、会话与项目右键菜单共用持久回执；结果未知时仅核对同一请求，不能重复启动应用。
    // 文件与项目操作各自按身份隔离回执；会话目录操作保留既有存储键，结果未知时不能互相覆盖。（LP-0003 / LP-0335 按 6072e9be6 恢复：旧位置 open-in.js:275-336）
    const operationKey =
      "projectId" in resolved.payload
        ? `${OPEN_IN_REQUEST_STORAGE_PREFIX}${JSON.stringify([authScope, "project", resolved.payload.projectId, appTarget, ...(cleanPath ? [cleanPath] : [])])}`
        : `${OPEN_IN_REQUEST_STORAGE_PREFIX}${JSON.stringify([authScope, resolved.payload.threadId, appTarget, ...(cleanPath ? [cleanPath] : [])])}`;
    const storage = resolveBrowserStorage("sessionStorage", this.options.sessionStorage);
    const removeOperationKey = () => {
      if (!storage || typeof storage.removeItem !== "function") return;
      try {
        storage.removeItem(operationKey);
      } catch {}
    };

    let dispatching = false;
    try {
      let requestId = opts.receiptId?.trim() || "";
      if (!requestId) {
        // 按 6072e9be6 恢复（LP-0676）：旧位置 assets/harness/features/session/open-in.js:280-289，
        // sessionStorage 不可用或读写抛错时必须拒绝启动并提示允许客户端存储，不得静默跳过持久回执保护。
        if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function") {
          throw new Error("无法保留工作区打开请求，请允许客户端存储后重试。");
        }
        try {
          const existing = storage.getItem(operationKey);
          if (existing && OPEN_IN_REQUEST_ID_RE.test(existing)) {
            requestId = existing;
          } else {
            const customId = this.options.randomId?.();
            requestId = typeof customId === "string" && customId.trim() ? customId.trim() : generateIdempotencyKey("open-in");
            storage.setItem(operationKey, requestId);
          }
        } catch {
          throw new Error("无法保留工作区打开请求，请允许客户端存储后重试。");
        }
      }
      dispatching = true;
      // 按 6072e9be6 恢复（LP-0676）：旧位置 assets/harness/features/session/open-in.js:274，open-in 请求统一 45s 超时保护。
      const response = await this.postJson(
        "/api/workspace/open-in",
        { ...resolved.payload, target: appTarget, path: cleanPath || undefined, releaseHarness: opts.releaseHarness ? true : undefined },
        { idempotencyKey: requestId, preferWsRead: false, timeoutMs: OPEN_IN_REQUEST_TIMEOUT_MS },
      );
      if (response?.state === "failed") {
        removeOperationKey();
        const failedResult = asRecord(response.result);
        const failedCode = typeof failedResult.code === "number" && Number.isInteger(failedResult.code) ? failedResult.code : 422;
        throw Object.assign(new Error(asOptionalString(failedResult.message) ?? "无法打开工作区"), { code: failedCode });
      }
      if (response?.state !== undefined) {
        if (response.state !== "completed") {
          throw Object.assign(new Error("未能确认应用启动结果，请先查看远程电脑，勿重复点击。"), { outcomeUnknown: true });
        }
        const opened = asRecord(response.result);
        if (opened.target !== appTarget || typeof opened.root !== "string" || (cleanPath && opened.path !== cleanPath)) {
          throw Object.assign(new Error("未能确认应用启动结果，请先查看远程电脑，勿重复点击。"), { outcomeUnknown: true });
        }
        removeOperationKey();
        return opened;
      }
      removeOperationKey();
      return response?.result && typeof response.result === "object" ? asRecord(response.result) : response;
    } catch (rawError) {
      const err = rawError as Partial<{ message: string; outcomeUnknown: boolean; notSubmitted: boolean; code: number; status: number }>;
      const hasKnownStatusCode = Number.isInteger(err?.code) || Number.isInteger(err?.status);
      const unknown = dispatching && (err?.outcomeUnknown === true || (!err?.notSubmitted && !hasKnownStatusCode));
      if (dispatching && !unknown && (err?.notSubmitted || hasKnownStatusCode)) {
        removeOperationKey();
      }
      if (unknown) {
        throw Object.assign(new Error("未能确认应用启动结果，请先查看远程电脑，勿重复点击。"), { outcomeUnknown: true });
      }
      throw rawError;
    } finally {
      this.workspaceOpenRequests.delete(requestLockKey);
    }
  };

  // 按 6072e9be6 恢复（LP-0682 分支 3）：旧位置 assets/harness/features/session/related.js:646-672，
  // 双能力关闭时短路返回空结构；校验主会话有效、请求前后授权一致、threadId/数组/完整性字段合法并过滤未读抑制。
  private resolveRelatedScope(explicit?: string): string {
    return (explicit ?? this.options.getRelatedScope?.() ?? "").trim();
  }

  refreshRelatedSnapshot = (
    threadId: string,
    opts: {
      readonly scopeKey?: string;
      readonly relatedScope?: string;
      readonly signal?: AbortSignal;
      readonly force?: boolean;
      readonly quiet?: boolean;
      readonly tabId?: string;
    } = {},
  ): Promise<SideSessionMenuSnapshot | null> => {
    const safeId = threadId.trim();
    if (this.disposed) return Promise.resolve(null);
    const caps = this.options.getCapabilities?.();
    if (caps && caps.subagents === false && caps.sideThreads === false) {
      return Promise.resolve({
        threadId: safeId,
        subagents: [],
        completedSubagents: [],
        sideThreads: [],
        completedSubagentCount: 0,
        subagentsComplete: true,
        subagentsLoading: false,
        subagentsError: null,
        sideThreadsComplete: true,
        sideThreadsError: null,
        canCreateSideThread: false,
        loadedAtMs: this.now(),
      });
    }
    if (!safeId || !isValidReaderThreadId(safeId)) {
      if (!opts.quiet) this.options.onNotice?.("请先选择主会话", true);
      return Promise.resolve(null);
    }
    // 按 6072e9be6 恢复（LP-0022）：旧位置 assets/harness/session-menu.js:746-835,1718；
    // 连接代次 relatedScope 变化后立即退役旧代次缓存与旧在途请求，确保不复用过期快照。
    const startRelatedScope = this.resolveRelatedScope(opts.relatedScope);
    let prev = this.relatedSnapshots.get(safeId) ?? null;
    if (prev && startRelatedScope && this.relatedSnapshotScopes.get(safeId) !== startRelatedScope) {
      this.relatedSnapshots.delete(safeId);
      this.relatedSnapshotScopes.delete(safeId);
      prev = null;
    }
    if (opts.signal?.aborted) return Promise.resolve(prev);
    const scopeKey = opts.scopeKey?.trim() || `thread:${safeId}`;
    const authEpoch = this.store.authEpoch;
    const startAuthScope = this.options.getAuthScope?.() ?? "";
    // 按 6072e9be6 恢复（LP-0150）：切往新主会话拉取 relatedThreads 时立即中止其他主会话的在途请求，确保切回原会话时重新发起拉取。
    for (const [key, entry] of this.relatedInFlight) {
      if (key !== safeId) {
        entry.controller.abort(new DOMException("切换主会话", "AbortError"));
        this.relatedInFlight.delete(key);
      }
    }
    // 同会话 relatedThreads 在途请求复用与去重：短时间并发刷新或能力位收敛时直接复用健康在途 Promise，
    // 绝不自取消也不发出重复 /api/read/relatedThreads 请求；仅 force=true、连接代次变化、作用域销毁或换授权时才中止重发。
    const existing = this.relatedInFlight.get(safeId);
    if (
      !opts.force &&
      existing &&
      existing.authEpoch === authEpoch &&
      existing.relatedScope === startRelatedScope &&
      !existing.controller.signal.aborted &&
      this.store.isScopedRequestValid(existing.token)
    ) {
      return existing.promise;
    }
    if (existing) {
      existing.controller.abort(new DOMException("刷新关联会话", "AbortError"));
      this.relatedInFlight.delete(safeId);
    }
    const token = this.store.beginScopedRequest(scopeKey);
    const controller = new AbortController();
    const abortRequest = () => controller.abort(token.signal.reason ?? opts.signal?.reason);
    if (token.signal.aborted || opts.signal?.aborted) abortRequest();
    else {
      token.signal.addEventListener("abort", abortRequest, { once: true });
      opts.signal?.addEventListener("abort", abortRequest, { once: true });
    }
    const isReadSuppressed = (id: string): boolean =>
      sidebarReadRefreshSuppressions.has(id) || useSidebarStore.getState().isReadRefreshSuppressed(id) || this.options.isReadRefreshSuppressed?.(id) === true;
    let settledPromise: Promise<SideSessionMenuSnapshot | null> | null = null;
    const promise = (async (): Promise<SideSessionMenuSnapshot | null> => {
      try {
        const raw = await this.postJson("/api/read/relatedThreads", { threadId: safeId }, { signal: controller.signal });
        if (controller.signal.aborted) return null;
        if (
          !this.store.isScopedRequestValid(token) ||
          this.store.authEpoch !== authEpoch ||
          (this.options.getAuthScope?.() ?? "") !== startAuthScope ||
          this.resolveRelatedScope(opts.relatedScope) !== startRelatedScope
        ) {
          throw new Error("当前授权已变化");
        }
        const hasValidSubagents = isPlainRecord(raw) && Array.isArray(raw.subagents);
        const hasValidSideThreads = isPlainRecord(raw) && Array.isArray(raw.sideThreads);
        if (
          !isPlainRecord(raw) ||
          raw.threadId !== safeId ||
          (!hasValidSubagents && !hasValidSideThreads) ||
          (raw.subagents !== undefined && !hasValidSubagents) ||
          (raw.sideThreads !== undefined && !hasValidSideThreads)
        ) {
          throw new Error("关联会话返回内容无效");
        }
        if (
          (raw.sideThreadsComplete != null && typeof raw.sideThreadsComplete !== "boolean") ||
          (raw.sideThreadsError != null && typeof raw.sideThreadsError !== "string")
        ) {
          throw new Error("侧边会话完整性字段无效");
        }
        // 按 6072e9be6 恢复（LP-0768）：旧位置 assets/harness/session-menu.js:11-36，
        // 严格校验 ok/子项 id/completedSubagents 长度与计数/subagents 完整性字段，畸形载荷抛「会话菜单数据格式无效，请重试。」。
        if (
          (raw.ok !== undefined && raw.ok !== true) ||
          (Array.isArray(raw.subagents) && !raw.subagents.every(isNonEmptyMenuItem)) ||
          (Array.isArray(raw.sideThreads) && !raw.sideThreads.every(isNonEmptySideMenuItem)) ||
          (raw.completedSubagents != null &&
            (!Array.isArray(raw.completedSubagents) ||
              !raw.completedSubagents.every(isNonEmptyMenuItem) ||
              (raw.completedSubagentCount !== undefined && raw.completedSubagents.length !== raw.completedSubagentCount))) ||
          (raw.completedSubagentCount !== undefined && (!Number.isInteger(raw.completedSubagentCount) || (raw.completedSubagentCount as number) < 0)) ||
          (raw.subagentsComplete != null && typeof raw.subagentsComplete !== "boolean") ||
          (raw.subagentsLoading != null && typeof raw.subagentsLoading !== "boolean") ||
          (raw.subagentsError != null && typeof raw.subagentsError !== "string")
        ) {
          throw new Error(SESSION_MENU_INVALID_FORMAT_MESSAGE);
        }
        const latestPrev =
          startRelatedScope && this.relatedSnapshotScopes.get(safeId) !== startRelatedScope ? null : (this.relatedSnapshots.get(safeId) ?? prev);
        const incoming = normalizeRelatedSnapshot(raw, safeId, this.now(), isReadSuppressed);
        const merged = mergeSideSessionMenuSnapshot(latestPrev, incoming);
        this.relatedSnapshots.set(safeId, merged);
        this.relatedSnapshotScopes.set(safeId, startRelatedScope);
        const subTab = this.store.sessions[scopeKey]?.tabs.find(tab => tab.kind === "subagents" && (!opts.tabId || tab.id === opts.tabId));
        if (subTab) {
          const { sideThreads: _a, sideThreadsComplete: _b, sideThreadsError: _c, canCreateSideThread: _d, ...subagentsData } = merged;
          if (!opts.quiet || subTab.loadState !== "ready" || !sameListSnapshot(subTab.subagentsData, subagentsData)) {
            this.store.updateTab(subTab.id, { loadState: "ready", errorMessage: null, subagentsData }, scopeKey, token);
          }
        }
        // 持久侧边读取不完整时，缺失行不能作为关闭证据；临时侧边仍按本次完整的内存列表处理。（LP-0267 按 6072e9be6 恢复）
        const incomingSideIds = new Set(incoming.sideThreads.map(item => item.threadId));
        const currentSideTabs = (this.store.sessions[scopeKey]?.tabs ?? []).filter(tab => tab.kind === "side" && tab.threadId);
        for (const sideTab of currentSideTabs) {
          if (!sideTab.threadId || incomingSideIds.has(sideTab.threadId)) continue;
          if (incoming.sideThreadsComplete !== false || sideTab.sideSessionData?.ephemeral !== false) {
            this.store.closeThreadTab(sideTab.threadId, scopeKey, "side", token.authEpoch);
          }
        }
        for (const side of merged.sideThreads) this.store.updateSideTabState(side.threadId, side, scopeKey, "related");
        return merged;
      } catch (error) {
        if (isAbortError(error) || controller.signal.aborted) return null;
        // 按 6072e9be6 恢复（LP-0768）：旧位置 assets/harness/session-menu.js:1232-1248，
        // 有缓存时保留旧条目并标记 subagentsStale + subagentsError（兜底「暂时无法读取，请稍后重试」）且不重复弹 Toast；
        // 无缓存时保持缓存为空，返回带「相关会话读取失败，请重新打开菜单」的失败提示占位并按需上报错误。
        const cached = this.relatedSnapshots.get(safeId) ?? prev;
        const rawErrMsg = isChangesNetworkFailure(error) ? FILES_NETWORK_ERROR_MESSAGE : extractRawErrorMessage(error);
        if (cached) {
          // 子智能体查询失败时保留可查看的旧结果，但必须标明未同步，不能继续显示为完整的最新列表。（LP-0768 / LP-0332 按 6072e9be6 恢复）
          const degraded: SideSessionMenuSnapshot = {
            ...cached,
            subagentsComplete: false,
            subagentsLoading: false,
            subagentsStale: true,
            subagentsError: rawErrMsg || SESSION_MENU_TEMP_UNAVAILABLE_MESSAGE,
            loadErrorMessage: null,
          };
          this.relatedSnapshots.set(safeId, degraded);
          this.relatedSnapshotScopes.set(safeId, startRelatedScope);
          // 按 6072e9be6 恢复（LP-0332）：同步将 subagentsStale=true 与错误提示写回已打开的 subagents 标签页。
          const subTab = this.store.sessions[scopeKey]?.tabs.find(tab => tab.kind === "subagents" && (!opts.tabId || tab.id === opts.tabId));
          if (subTab && this.store.isScopedRequestValid(token)) {
            const { sideThreads: _a, sideThreadsComplete: _b, sideThreadsError: _c, canCreateSideThread: _d, ...subagentsData } = degraded;
            this.store.updateTab(subTab.id, { loadState: "ready", errorMessage: null, subagentsData }, scopeKey, token);
          }
          return degraded;
        }
        // 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:480-490，
        // 无缓存刷新失败时必须将已打开的 subagents 标签置为 error 并写入默认文案「子智能体列表读取失败」，避免把失败伪装为空列表。
        const subTabOnError = this.store.sessions[scopeKey]?.tabs.find(tab => tab.kind === "subagents" && (!opts.tabId || tab.id === opts.tabId));
        if (subTabOnError && this.store.isScopedRequestValid(token)) {
          const errMessage = rawErrMsg || SUBAGENTS_LOAD_FAILED_MESSAGE;
          if (subTabOnError.subagentsData && (subTabOnError.subagentsData.subagents.length > 0 || subTabOnError.subagentsData.completedSubagentCount > 0)) {
            this.store.updateTab(
              subTabOnError.id,
              {
                loadState: "ready",
                errorMessage: null,
                subagentsData: { ...subTabOnError.subagentsData, readReason: errMessage },
              },
              scopeKey,
              token,
            );
          } else {
            this.store.updateTab(subTabOnError.id, { loadState: "error", errorMessage: errMessage }, scopeKey, token);
          }
        }
        // 用户要求：会话菜单无缓存读取失败改由菜单/面板内错误缺省态（loadErrorMessage / loadState: "error"）展示，不再弹全局错误 Toast。
        return {
          threadId: safeId,
          subagents: [],
          completedSubagents: [],
          sideThreads: [],
          completedSubagentCount: 0,
          subagentsComplete: false,
          subagentsLoading: false,
          subagentsError: null,
          sideThreadsComplete: true,
          sideThreadsError: null,
          canCreateSideThread: true,
          loadErrorMessage: SESSION_MENU_LOAD_FAILED_MESSAGE,
          loadedAtMs: this.now(),
        };
      } finally {
        token.signal.removeEventListener("abort", abortRequest);
        opts.signal?.removeEventListener("abort", abortRequest);
        if (settledPromise && this.relatedInFlight.get(safeId)?.promise === settledPromise) this.relatedInFlight.delete(safeId);
        this.store.completeScopedRequest(token);
      }
    })();
    settledPromise = promise;
    this.relatedInFlight.set(safeId, { threadId: safeId, scopeKey, authEpoch, relatedScope: startRelatedScope, token, controller, promise });
    return promise;
  };

  getCachedRelatedSnapshot = (threadId: string, opts: { readonly relatedScope?: string } = {}): SideSessionMenuSnapshot | null => {
    const safeId = threadId.trim();
    if (!safeId) return null;
    const cached = this.relatedSnapshots.get(safeId) ?? null;
    if (!cached) return null;
    const currentScope = this.resolveRelatedScope(opts.relatedScope);
    if (currentScope && this.relatedSnapshotScopes.get(safeId) !== currentScope) {
      this.relatedSnapshots.delete(safeId);
      this.relatedSnapshotScopes.delete(safeId);
      return null;
    }
    return cached;
  };

  /** 新建托管会话切换（S2 handover）时预置首帧空关联会话快照，避免菜单首帧闪烁并保障未物化窗口一致性。 */
  seedCreatedThreadRelatedSnapshot = (
    threadId: string,
    opts: {
      readonly canCreateSideThread: boolean;
      readonly relatedScope?: string;
    },
  ): SideSessionMenuSnapshot | null => {
    const safeId = threadId.trim();
    if (this.disposed || !safeId || !isValidReaderThreadId(safeId)) return null;
    const scope = this.resolveRelatedScope(opts.relatedScope);
    const existing = this.getCachedRelatedSnapshot(safeId, { relatedScope: scope });
    if (existing) return existing;
    const snapshot: SideSessionMenuSnapshot = {
      threadId: safeId,
      subagents: [],
      completedSubagents: [],
      sideThreads: [],
      completedSubagentCount: 0,
      subagentsComplete: true,
      subagentsLoading: false,
      subagentsError: null,
      sideThreadsComplete: true,
      sideThreadsError: null,
      canCreateSideThread: opts.canCreateSideThread,
      backgroundTasks: [],
      loadedAtMs: this.now(),
    };
    this.relatedSnapshots.set(safeId, snapshot);
    this.relatedSnapshotScopes.set(safeId, scope);
    return snapshot;
  };

  /** 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:21-40,449-490，严格校验子智能体列表响应身份与内容。 */
  readSubagentsSnapshot = async (threadId: string, signal?: AbortSignal): Promise<ReaderSubagentsSnapshot> => {
    const safeId = threadId.trim();
    if (!safeId) throw new Error(SUBAGENTS_UNAVAILABLE_MESSAGE);
    const raw = await this.postJson("/api/read/relatedThreads", { threadId: safeId }, { signal });
    return normalizeSubagentsSnapshot(raw, safeId, this.now());
  };

  /** 订阅同文档侧边会话状态同步，供外层 SideSessionMenu 保持实时一致（LP-0194 按 6072e9be6 恢复） */
  subscribeSideThreadState = (listener: (threadId: string, state: ReaderSideSessionData) => void): (() => void) => {
    if (this.disposed) return () => {};
    this.sideStateListeners.add(listener);
    return () => {
      this.sideStateListeners.delete(listener);
    };
  };

  /** 订阅同文档侧边面板已读确认通知，切换主会话隐藏期间持续同步，dispose 后停止（LP-0194 按 6072e9be6 恢复） */
  subscribeSideThreadRead = (listener: (threadId: string) => void): (() => void) => {
    if (this.disposed) return () => {};
    this.sideReadListeners.add(listener);
    return () => {
      this.sideReadListeners.delete(listener);
    };
  };

  /**
   * 同步同文档侧边面板（含隐藏标签）的状态变更到标签栏、relatedSnapshots 缓存及外层菜单回调
   * （按 6072e9be6 恢复 LP-0201 / LP-0194：旧位置 assets/harness/session-tools/reader-tabs.js:518-534）。
   */
  syncSideThreadState = (
    threadId: string,
    patch: Partial<ReaderSideSessionData>,
    opts: { readonly scopeKey?: string; readonly source?: "pane" | "related" | "event" } = {},
  ): boolean => {
    const safeId = threadId.trim();
    if (!safeId || this.disposed) return false;
    const source = opts.source ?? "pane";
    const resolvedScope = opts.scopeKey?.trim();
    const findSideTabData = (): ReaderSideSessionData | null => {
      if (resolvedScope) {
        return this.store.sessions[resolvedScope]?.tabs.find(t => t.kind === "side" && t.threadId === safeId)?.sideSessionData ?? null;
      }
      for (const session of Object.values(this.store.sessions)) {
        const hit = session.tabs.find(t => t.kind === "side" && t.threadId === safeId)?.sideSessionData;
        if (hit) return hit;
      }
      return null;
    };
    const isSubagentOnly = (): boolean => {
      const checkTabs = resolvedScope ? (this.store.sessions[resolvedScope]?.tabs ?? []) : Object.values(this.store.sessions).flatMap(s => s.tabs);
      const hasSide = checkTabs.some(t => t.kind === "side" && t.threadId === safeId);
      if (hasSide) return false;
      return checkTabs.some(t => t.kind === "subagent" && t.threadId === safeId);
    };
    if (isSubagentOnly()) return false;

    const updated = this.store.updateSideTabState(safeId, patch, opts.scopeKey, source);
    const latestData = findSideTabData();
    let existingRelatedItem: ReaderSideSessionData | null = null;
    if (!latestData) {
      for (const snapshot of this.relatedSnapshots.values()) {
        const found = snapshot.sideThreads.find(item => item.threadId === safeId);
        if (found) {
          existingRelatedItem = found;
          break;
        }
      }
    }
    const isReadAck = source === "pane" && (patch.hasUnreadTurn === false || patch.unread === false);
    if (!updated && !(isReadAck && latestData) && !existingRelatedItem) return false;

    const mergedRelatedBase: ReaderSideSessionData | null = existingRelatedItem
      ? {
          ...existingRelatedItem,
          ...patch,
          ...(patch.running === true ? { unread: false, hasUnreadTurn: false } : {}),
          ...(patch.displayStatus === undefined &&
          (typeof patch.running === "boolean" || typeof patch.unread === "boolean" || typeof patch.hasUnreadTurn === "boolean")
            ? { displayStatus: null }
            : {}),
        }
      : null;
    const effectiveState: ReaderSideSessionData = latestData ?? mergedRelatedBase ?? { threadId: safeId, ...patch };
    const badge = resolveSideThreadStatusBadge(effectiveState);
    const normalizedPayload: ReaderSideSessionData = {
      ...effectiveState,
      displayStatus: { state: badge.state, label: badge.label },
      externalWriter: badge.state === "occupied",
    };

    for (const [parentId, snapshot] of this.relatedSnapshots.entries()) {
      const idx = snapshot.sideThreads.findIndex(item => item.threadId === safeId);
      if (idx < 0) continue;
      const nextSideThreads = snapshot.sideThreads.slice();
      nextSideThreads[idx] = { ...nextSideThreads[idx], ...normalizedPayload };
      this.relatedSnapshots.set(parentId, { ...snapshot, sideThreads: nextSideThreads });
    }
    this.options.onSideThreadState?.(safeId, normalizedPayload);
    for (const listener of this.sideStateListeners) listener(safeId, normalizedPayload);
    if (isReadAck && latestData) {
      this.options.onSideThreadRead?.(safeId);
      for (const listener of this.sideReadListeners) listener(safeId);
    }
    return true;
  };

  /**
   * 乐观同步新建或更新的侧边会话至父会话 relatedSnapshots 缓存（LP-0029 / UI-007）：
   * 保证手机端新建侧边后立即切入整页再返回父会话时，缓存中已包含新侧边行而不发生消失再跳出。
   */
  upsertCachedSideThread = (parentThreadId: string, item: ReaderSideSessionData): void => {
    const safeParent = parentThreadId.trim();
    const safeSide = item.threadId.trim();
    if (!safeParent || !safeSide || this.disposed) return;
    const existing = this.relatedSnapshots.get(safeParent);
    if (!existing) return;
    const exists = existing.sideThreads.some(entry => entry.threadId === safeSide);
    const nextSideThreads = exists
      ? existing.sideThreads.map(entry => (entry.threadId === safeSide ? { ...entry, ...item } : entry))
      : [item, ...existing.sideThreads];
    this.relatedSnapshots.set(safeParent, { ...existing, sideThreads: nextSideThreads });
  };

  /** 标记已缓存的父会话快照中指定侧边会话为已读，避免手机整页返回后未读蓝点延迟闪烁熄灭。 */
  markCachedSideThreadRead = (sideThreadId: string): void => {
    const safeSide = sideThreadId.trim();
    if (!safeSide || this.disposed) return;
    for (const [parentId, snapshot] of this.relatedSnapshots.entries()) {
      const hasUnread = snapshot.sideThreads.some(
        entry => entry.threadId === safeSide && (entry.hasUnreadTurn === true || entry.unread === true || entry.displayStatus?.state === "unread"),
      );
      if (!hasUnread) continue;
      const nextSideThreads = snapshot.sideThreads.map(entry => {
        if (entry.threadId !== safeSide) return entry;
        return {
          ...entry,
          unread: false,
          hasUnreadTurn: false,
          ...(entry.displayStatus?.state === "unread" ? { displayStatus: null } : {}),
        };
      });
      this.relatedSnapshots.set(parentId, { ...snapshot, sideThreads: nextSideThreads });
    }
  };

  // 按 6072e9be6 恢复（LP-0331）：旧位置 assets/harness/background-tasks.js:195-210，保留完整 ok/threadId/supported/reason/items 响应供 watchTaskList 判定不支持停轮询。
  readBackgroundTaskList = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}): Promise<ReaderBackgroundTaskListResponse> => {
    const safeId = threadId.trim();
    if (!safeId || this.disposed) {
      return { ok: true, threadId: safeId, supported: true, reason: "", items: [] };
    }
    const raw = await this.postJson("/api/read/backgroundTasks", { threadId: safeId }, { signal: opts.signal, resourcePriority: "background" });
    return {
      ok: raw?.ok === true,
      threadId: asOptionalString(raw?.threadId) ?? "",
      ...(raw?.supported !== undefined ? { supported: raw.supported !== false } : {}),
      ...(typeof raw?.reason === "string" ? { reason: raw.reason } : {}),
      items: Array.isArray(raw?.items) ? (raw.items as readonly ReaderBackgroundTaskItem[]) : null,
    };
  };

  refreshBackgroundTasks = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}): Promise<readonly ReaderBackgroundTaskItem[]> => {
    const safeId = threadId.trim();
    if (!safeId || this.disposed) return [];
    const response = await this.readBackgroundTaskList(safeId, opts);
    if (response.supported === false) return [];
    return asArray<ReaderBackgroundTaskItem>(response.items);
  };

  // 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:667-696，
  // 无会话抛「当前会话无法读取后台任务」；严格校验 ok/threadId/records 数组且每项为已确认结束状态，不通过抛「后台任务响应身份或内容无效」。
  async readTaskRecords(threadId: string, signal: AbortSignal): Promise<ReaderTaskRecordsSnapshot> {
    const safeId = threadId.trim();
    if (!safeId) throw new Error(TASK_UNAVAILABLE_MESSAGE);
    const raw = await this.postJson("/api/read/backgroundTaskRecords", { threadId: safeId }, { signal });
    if (!isPlainRecord(raw) || (raw.ok !== undefined && raw.ok !== true) || (raw.threadId !== undefined && raw.threadId !== safeId)) {
      throw new Error(TASK_INVALID_RESPONSE_MESSAGE);
    }
    if (raw.supported === false) {
      return {
        threadId: safeId,
        records: [],
        supported: false,
        reason: asOptionalString(raw.reason) ?? "当前实例不支持后台任务",
        loadedAtMs: this.now(),
      };
    }
    if (
      !Array.isArray(raw.records) ||
      raw.records.some(item => !isPlainRecord(item) || !asOptionalString(item.id) || !isBackgroundTaskTerminal(asString(item.status)))
    ) {
      throw new Error(TASK_INVALID_RESPONSE_MESSAGE);
    }
    return {
      threadId: safeId,
      records: raw.records as unknown as ReadonlyArray<ReaderBackgroundTaskItem>,
      supported: true,
      reason: asString(raw.reason) ?? null,
      loadedAtMs: this.now(),
    };
  }

  private taskStopKey(authEpoch: number, scopeKey: string, threadId: string, taskId: string, token: string): string {
    return JSON.stringify([authEpoch, scopeKey, threadId, taskId, token]);
  }

  private taskIdentityKey(authEpoch: number, scopeKey: string, threadId: string, taskId: string): string {
    return JSON.stringify([authEpoch, scopeKey, threadId, taskId]);
  }

  private clearTaskStopEntries(authEpoch: number, scopeKey: string, threadId: string, taskId: string, token?: string): void {
    for (const [k, entry] of this.taskStopPending) {
      if (
        entry.authEpoch === authEpoch &&
        entry.scopeKey === scopeKey &&
        entry.threadId === threadId &&
        entry.taskId === taskId &&
        (token === undefined || entry.token === token)
      ) {
        this.taskStopPending.delete(k);
      }
    }
    for (const [k, entry] of this.taskStopFailures) {
      if (entry.scopeKey === scopeKey && entry.threadId === threadId && entry.taskId === taskId) {
        if (token === undefined || k === this.taskStopKey(authEpoch, scopeKey, threadId, taskId, token)) {
          this.taskStopFailures.delete(k);
        }
      }
    }
  }

  private patchTaskTabDetail(scopeKey: string, taskId: string, authEpoch: number, updater: (prev: ReaderBackgroundTaskItem) => ReaderBackgroundTaskItem): void {
    if (this.disposed || this.store.authEpoch !== authEpoch) return;
    const session = this.store.sessions[scopeKey];
    const tab = session?.tabs.find(item => item.kind === "task" && item.taskId === taskId);
    if (!tab || !tab.taskDetailData) return;
    this.store.updateTab(tab.id, { taskDetailData: updater(tab.taskDetailData) }, scopeKey);
  }

  // 按 6072e9be6 恢复（LP-0282）：旧位置 assets/harness/task-views.js:546-566,717-736；
  // 合并任务详情快照：运行代次 token 变更清旧输出与旧停止态、终态清除停止 pending、结束输出未补齐保留最近实时输出及真实截取标记。
  private reconcileTaskDetail(
    scopeKey: string,
    threadId: string,
    taskId: string,
    rawTask: ReaderBackgroundTaskItem,
    authEpoch: number,
  ): ReaderBackgroundTaskItem {
    const idKey = this.taskIdentityKey(authEpoch, scopeKey, threadId, taskId);
    const nextToken = (rawTask.token ?? "").trim();
    const prevTokenEntry = this.taskLastTokens.get(idKey);
    const prevToken = prevTokenEntry?.token ?? "";
    if (prevToken && nextToken && prevToken !== nextToken) {
      this.taskLiveOutputs.delete(idKey);
      this.clearTaskStopEntries(authEpoch, scopeKey, threadId, taskId, prevToken);
    }
    if (nextToken) {
      this.taskLastTokens.set(idKey, { scopeKey, token: nextToken });
    }

    const isEnded = isBackgroundTaskTerminal(rawTask.status);
    if (isEnded) {
      this.clearTaskStopEntries(authEpoch, scopeKey, threadId, taskId);
    }

    let merged: ReaderBackgroundTaskItem = { ...rawTask, loadedAtMs: this.now() };
    const hasOutput = typeof rawTask.output === "string";
    if (rawTask.outputKind === "live" && hasOutput) {
      this.taskLiveOutputs.set(idKey, {
        scopeKey,
        text: rawTask.output as string,
        truncated: rawTask.outputTruncated === true,
        token: nextToken || undefined,
      });
    } else if (!hasOutput) {
      const cached = this.taskLiveOutputs.get(idKey);
      if (cached && (!cached.token || !nextToken || cached.token === nextToken)) {
        merged = {
          ...merged,
          output: cached.text,
          outputTruncated: cached.truncated,
          outputKind: "recent",
        };
      }
    }

    if (isEnded) {
      merged = { ...merged, stopState: "none", stopError: null };
    } else {
      const stopKey = this.taskStopKey(authEpoch, scopeKey, threadId, taskId, nextToken);
      const pending = this.taskStopPending.get(stopKey);
      const failure = this.taskStopFailures.get(stopKey);
      if (pending) {
        merged = { ...merged, stopState: pending.state, stopError: pending.error ?? null };
      } else if (failure) {
        merged = { ...merged, stopState: "none", stopError: failure.message };
      } else if (rawTask.stopRequested === true) {
        merged = { ...merged, stopState: "requested", stopError: null };
      } else {
        merged = { ...merged, stopState: "none", stopError: null };
      }
    }
    return merged;
  }

  // 按 6072e9be6 恢复（LP-0283 / LP-0282）：旧位置 assets/harness/task-views.js:690-736，
  // 严格校验响应 ok、threadId、taskId 与 task.id，任一错配抛出含「身份」的错误以禁用停止入口；
  // 合并代次清理、最近实时输出兜底与本地停止状态机。
  async readTaskDetail(threadId: string, taskId: string, signal: AbortSignal, opts: { readonly scopeKey?: string } = {}): Promise<ReaderBackgroundTaskItem> {
    const safeId = threadId.trim();
    if (!safeId) throw new Error(TASK_UNAVAILABLE_MESSAGE);
    const startAuthEpoch = this.store.authEpoch;
    const scopeKey = opts.scopeKey ?? this.store.activeScopeKey ?? `thread:${safeId}`;
    const raw = await this.postJson("/api/read/backgroundTaskDetail", { threadId: safeId, taskId }, { signal });
    if (
      !isPlainRecord(raw) ||
      raw.ok === false ||
      (raw.threadId !== undefined && raw.threadId !== safeId) ||
      (raw.taskId !== undefined && raw.taskId !== taskId)
    ) {
      throw new Error(TASK_INVALID_RESPONSE_MESSAGE);
    }
    if (raw.supported === false) {
      // 按 6072e9be6 恢复（LP-0340）：旧位置 assets/harness/task-views.js:697-708；
      // 旧 Codex 终端记录缺少转后台证据；刷新或升级后清除页面旧结果和停止入口，不删除原会话历史。（LP-0340 按 6072e9be6 恢复）
      const idKey = this.taskIdentityKey(startAuthEpoch, scopeKey, safeId, taskId);
      this.taskLiveOutputs.delete(idKey);
      this.taskLastTokens.delete(idKey);
      this.clearTaskStopEntries(startAuthEpoch, scopeKey, safeId, taskId);
      return {
        id: taskId,
        status: "unknown",
        supported: false,
        canStop: false,
        stopRequested: false,
        stopState: "none",
        stopError: null,
        outputPending: false,
        reason: asOptionalString(raw.reason) ?? "当前实例不支持后台任务",
      } as ReaderBackgroundTaskItem & { readonly supported: false };
    }
    // 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:711-716，
    // 响应身份合法但 r.task 为空时抛出「未取得此任务的原生状态」（或服务端 reason），不误报响应身份无效。
    const hasExplicitMissingTask = raw.task === null || (raw.task === undefined && raw.record === undefined && raw.id === undefined);
    if (hasExplicitMissingTask) {
      throw new Error(asOptionalString(raw.reason) ?? TASK_MISSING_NATIVE_STATE_MESSAGE);
    }
    const candidate = raw.task ?? raw.record ?? raw;
    if (!isPlainRecord(candidate) || candidate.id !== taskId) {
      throw new Error(TASK_INVALID_RESPONSE_MESSAGE);
    }
    const task = candidate as unknown as ReaderBackgroundTaskItem;
    // 按 6072e9be6 恢复（LP-0194）：顶层 reason 代表状态不可靠，须并入任务对象以禁用停止动作。
    const topReason = asOptionalString(raw.reason);
    const normalized = topReason && !task.reason ? { ...task, reason: topReason } : task;
    if (this.disposed || this.store.authEpoch !== startAuthEpoch) return normalized;
    return this.reconcileTaskDetail(scopeKey, safeId, taskId, normalized, startAuthEpoch);
  }

  // 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:786-790，
  // 停止请求收尾后若仍属同会话/授权且运行代次未变，立即主动刷新一次任务详情以核对最新原生状态。
  private async refreshTaskDetailAfterStop(
    scopeKey: string,
    threadId: string,
    taskId: string,
    expectedAuthEpoch: number,
    expectedToken: string,
    expectedCacheScope?: string,
    getCurrentCacheScope?: () => string | null | undefined,
  ): Promise<void> {
    if (this.disposed || this.store.authEpoch !== expectedAuthEpoch || typeof this.options.transport.request !== "function") return;
    if (expectedCacheScope !== undefined && getCurrentCacheScope && getCurrentCacheScope() !== expectedCacheScope) return;
    const tab = this.store.sessions[scopeKey]?.tabs.find(item => item.kind === "task" && item.taskId === taskId);
    if (!tab) return;
    if (expectedToken && tab.taskDetailData?.token && tab.taskDetailData.token.trim() !== expectedToken) return;
    const reqToken = this.store.beginScopedRequest(scopeKey, expectedAuthEpoch, tab.id);
    try {
      const next = await this.readTaskDetail(threadId, taskId, reqToken.signal, { scopeKey });
      if (!this.store.isScopedRequestValid(reqToken) || this.store.authEpoch !== expectedAuthEpoch) return;
      if (expectedCacheScope !== undefined && getCurrentCacheScope && getCurrentCacheScope() !== expectedCacheScope) return;
      this.store.updateTab(tab.id, { taskDetailData: next, loadState: "ready", errorMessage: null }, scopeKey, reqToken);
    } catch (error) {
      if (isAbortError(error) || !this.store.isScopedRequestValid(reqToken)) return;
      const msg = extractRawErrorMessage(error) || TASK_READ_FAILED_MESSAGE;
      this.store.updateTab(tab.id, { loadState: "error", errorMessage: msg }, scopeKey, reqToken);
    } finally {
      this.store.completeScopedRequest(reqToken);
    }
  }

  // 按 6072e9be6 恢复（LP-0283 / LP-0282）：旧位置 assets/harness/task-views.js:476-508,760-791，
  // 停止任务前核对当前会话/授权/cacheScope 身份及任务标签错误状态，完整执行 requesting → requested / unknown / 明确失败重试 状态机，
  // 连点去重，并拦截自然完成先于回执、响应身份不匹配及跨授权迟到回执。
  stopBackgroundTask = async (
    threadId: string,
    taskId: string,
    opts: {
      readonly token?: string;
      readonly receiptId?: string;
      readonly expectedScopeKey?: string;
      readonly expectedAuthEpoch?: number;
      readonly expectedCacheScope?: string;
      readonly getCurrentCacheScope?: () => string | null | undefined;
    } = {},
  ): Promise<Record<string, unknown>> => {
    const blocked = (reason = "identity-mismatch"): Record<string, unknown> => ({ ok: false, blocked: reason });
    if (this.disposed) return blocked();
    const state = this.store;
    const startAuthEpoch = state.authEpoch;
    if (opts.expectedAuthEpoch !== undefined && opts.expectedAuthEpoch !== startAuthEpoch) return blocked();
    if (opts.expectedScopeKey !== undefined && opts.expectedScopeKey !== state.activeScopeKey) return blocked();
    if (opts.expectedCacheScope !== undefined && opts.getCurrentCacheScope && opts.getCurrentCacheScope() !== opts.expectedCacheScope) {
      return blocked();
    }
    const targetScopeKey = `thread:${threadId}`;
    if (state.activeScopeKey && state.activeScopeKey !== targetScopeKey) {
      const activeSession = state.sessions[state.activeScopeKey];
      const activeTab = activeSession?.tabs.find(tab => tab.id === activeSession.activeTabId);
      const isMatchingSideTab = Boolean(activeTab && (activeTab.kind === "side" || activeTab.kind === "subagent") && activeTab.threadId === threadId);
      if (!isMatchingSideTab) return blocked();
    }
    const ownerScopeKey = state.activeScopeKey ?? targetScopeKey;
    const ownerSession = state.sessions[ownerScopeKey];
    const taskTab = ownerSession?.tabs.find(tab => tab.kind === "task" && tab.taskId === taskId);
    const taskData = taskTab?.taskDetailData;
    const effectiveToken = (opts.token ?? taskData?.token ?? "").trim();
    if (
      taskTab &&
      (taskTab.loadState === "error" ||
        taskData?.canStop === false ||
        taskData?.status === "unknown" ||
        Boolean(taskData?.reason) ||
        (taskData !== undefined && !effectiveToken))
    ) {
      return blocked();
    }
    if (taskData && (isBackgroundTaskTerminal(taskData.status) || taskData.stopRequested === true)) {
      return blocked("already-pending");
    }

    const stopKey = this.taskStopKey(startAuthEpoch, ownerScopeKey, threadId, taskId, effectiveToken);
    if (this.taskStopPending.has(stopKey)) {
      return blocked("already-pending");
    }

    const marker = {
      authEpoch: startAuthEpoch,
      scopeKey: ownerScopeKey,
      threadId,
      taskId,
      token: effectiveToken,
      state: "requesting" as "requesting" | "requested" | "unknown",
      error: undefined as string | undefined,
    };
    this.taskStopPending.set(stopKey, marker);
    this.taskStopFailures.delete(stopKey);
    this.patchTaskTabDetail(ownerScopeKey, taskId, startAuthEpoch, prev => ({
      ...prev,
      stopState: "requesting",
      stopError: null,
    }));

    const isStillCurrent = (): boolean => {
      if (this.disposed || this.store.authEpoch !== startAuthEpoch) return false;
      if (opts.expectedCacheScope !== undefined && opts.getCurrentCacheScope && opts.getCurrentCacheScope() !== opts.expectedCacheScope) {
        return false;
      }
      return this.taskStopPending.get(stopKey) === marker;
    };

    try {
      const raw = await this.options.transport.action<Record<string, unknown>>(
        "stopBackgroundTask",
        compactRecord({ threadId, taskId, token: effectiveToken || undefined }),
        {
          receiptId: opts.receiptId,
        },
      );
      if (!isStillCurrent()) return { ok: false, stale: true };
      const payload = asRecord(raw?.result ?? raw);
      const resOk = raw?.ok === true || payload.ok === true;
      const resThreadId = asOptionalString(payload.threadId) ?? asOptionalString(raw?.threadId);
      const resTaskId = asOptionalString(payload.taskId) ?? asOptionalString(raw?.taskId);
      const resStatus = asOptionalString(payload.status) ?? asOptionalString(raw?.status);
      if (!resOk || resThreadId !== threadId || resTaskId !== taskId || resStatus !== "requested") {
        throw Object.assign(new Error("停止结果待核对"), { outcomeUnknown: true });
      }
      marker.state = "requested";
      marker.error = undefined;
      this.patchTaskTabDetail(ownerScopeKey, taskId, startAuthEpoch, prev =>
        isBackgroundTaskTerminal(prev.status) ? prev : { ...prev, stopState: "requested", stopError: null },
      );
      void this.refreshTaskDetailAfterStop(ownerScopeKey, threadId, taskId, startAuthEpoch, effectiveToken, opts.expectedCacheScope, opts.getCurrentCacheScope);
      return raw ?? { ok: true, threadId, taskId, status: "requested" };
    } catch (error) {
      if (!isStillCurrent()) return { ok: false, stale: true };
      const errObj = error as {
        readonly message?: string;
        readonly notSubmitted?: boolean;
        readonly outcomeUnknown?: boolean;
        readonly operationState?: string;
        readonly code?: number;
        readonly status?: number;
        readonly statusCode?: number;
      };
      const code = Number(errObj?.code ?? errObj?.status ?? errObj?.statusCode);
      const isDefiniteFailure =
        errObj?.notSubmitted === true || (errObj?.outcomeUnknown !== true && (errObj?.operationState === "failed" || [400, 403, 404, 409].includes(code)));
      if (isDefiniteFailure) {
        const message = (typeof errObj?.message === "string" && errObj.message) || "停止请求失败";
        this.taskStopPending.delete(stopKey);
        this.taskStopFailures.set(stopKey, { scopeKey: ownerScopeKey, threadId, taskId, message });
        this.patchTaskTabDetail(ownerScopeKey, taskId, startAuthEpoch, prev =>
          isBackgroundTaskTerminal(prev.status) ? prev : { ...prev, stopState: "none", stopError: message },
        );
        void this.refreshTaskDetailAfterStop(
          ownerScopeKey,
          threadId,
          taskId,
          startAuthEpoch,
          effectiveToken,
          opts.expectedCacheScope,
          opts.getCurrentCacheScope,
        );
        return { ok: false, outcomeUnknown: false, message };
      }
      const message = (typeof errObj?.message === "string" && errObj.message) || "停止结果待核对";
      marker.state = "unknown";
      marker.error = message;
      this.patchTaskTabDetail(ownerScopeKey, taskId, startAuthEpoch, prev =>
        isBackgroundTaskTerminal(prev.status) ? prev : { ...prev, stopState: "unknown", stopError: message },
      );
      void this.refreshTaskDetailAfterStop(ownerScopeKey, threadId, taskId, startAuthEpoch, effectiveToken, opts.expectedCacheScope, opts.getCurrentCacheScope);
      return { ok: false, outcomeUnknown: true, message };
    }
  };

  // 按 6072e9be6 恢复（LP-0683）：旧位置 assets/harness/features/session/related.js:1223-1239，冻结透传 model 与 reasoningEffort，并暴露原始回执供严格校验。
  createSideThreadRaw = async (
    parentThreadId: string,
    opts: { readonly receiptId?: string; readonly model?: string; readonly reasoningEffort?: string | null } = {},
  ): Promise<Record<string, unknown>> => {
    const safeParent = parentThreadId.trim();
    if (!safeParent || this.disposed) return {};
    const model = typeof opts.model === "string" ? opts.model.trim() : "";
    const payload: Record<string, unknown> = {
      threadId: safeParent,
      ...(model ? { model, reasoningEffort: opts.reasoningEffort ?? null } : {}),
    };
    return (await this.options.transport.action<Record<string, unknown>>("createSideThread", payload, { receiptId: opts.receiptId })) ?? {};
  };

  closeSideThreadRaw = async (sideThreadId: string, parentThreadId: string, opts: { readonly receiptId?: string } = {}): Promise<Record<string, unknown>> => {
    const safeSide = sideThreadId.trim();
    const safeParent = parentThreadId.trim();
    if (!safeSide || !safeParent || this.disposed) return {};
    return (
      (await this.options.transport.action<Record<string, unknown>>(
        "closeSideThread",
        { threadId: safeSide, parentThreadId: safeParent },
        { receiptId: opts.receiptId },
      )) ?? {}
    );
  };

  persistSideThreadRaw = async (sideThreadId: string, parentThreadId: string): Promise<Record<string, unknown>> => {
    const safeSide = sideThreadId.trim();
    const safeParent = parentThreadId.trim();
    if (!safeSide || !safeParent || this.disposed) return {};
    const raw =
      (await this.options.transport.action<Record<string, unknown>>("persistSideThread", {
        threadId: safeSide,
        parentThreadId: safeParent,
      })) ?? {};
    const result = asRecord(raw.result ?? raw);
    if (raw.ok === false || result.ok === false || result.threadId !== safeSide || result.ephemeral !== false) {
      const msg = asOptionalString(result.message) ?? asOptionalString(raw.message) ?? "转为持久侧边失败";
      throw new Error(msg);
    }
    this.syncSideThreadState(safeSide, { ephemeral: false, canPersist: false }, { scopeKey: `thread:${safeParent}`, source: "event" });
    return result;
  };

  createSideThread = async (
    parentThreadId: string,
    opts: { readonly receiptId?: string; readonly scopeKey?: string; readonly model?: string; readonly reasoningEffort?: string | null } = {},
  ): Promise<ReaderSideSessionData | null> => {
    const safeParent = parentThreadId.trim();
    if (!safeParent || this.disposed) return null;
    const raw = await this.createSideThreadRaw(safeParent, {
      receiptId: opts.receiptId,
      model: opts.model,
      reasoningEffort: opts.reasoningEffort,
    });
    const result = asRecord(raw?.result ?? raw);
    const threadObj = asRecord(result.sideThread ?? result.thread ?? result);
    const threadId = asOptionalString(threadObj.threadId) ?? asOptionalString(threadObj.id) ?? asOptionalString(result.threadId) ?? "";
    const snapshot = await this.refreshRelatedSnapshot(safeParent, { scopeKey: opts.scopeKey, force: true, quiet: true });
    if (threadId) {
      const fromSnapshot = snapshot?.sideThreads.find(item => item.threadId === threadId);
      if (fromSnapshot) return fromSnapshot;
      return {
        threadId,
        parentThreadId: safeParent,
        title: asOptionalString(threadObj.title) ?? "新建侧边会话",
        status: asOptionalString(threadObj.status) ?? "idle",
        ephemeral: asBoolean(threadObj.ephemeral),
        canPersist: threadObj.canPersist === true,
      };
    }
    return snapshot?.sideThreads[0] ?? null;
  };

  closeSideThread = async (
    sideThreadId: string,
    parentThreadId: string,
    opts: { readonly receiptId?: string; readonly scopeKey?: string } = {},
  ): Promise<boolean> => {
    const safeSide = sideThreadId.trim();
    const safeParent = parentThreadId.trim();
    if (!safeSide || !safeParent || this.disposed) return false;
    const startAuthEpoch = this.store.authEpoch;
    const raw = await this.options.transport.action<Record<string, unknown>>(
      "closeSideThread",
      { threadId: safeSide, parentThreadId: safeParent },
      { receiptId: opts.receiptId },
    );
    // 按 6072e9be6 恢复（LP-0267）：未确认关闭（closed !== true）不得误关标签；跨授权迟到回执不得误关新授权标签（旧位置 08-reconnect-side-drafts.case.mjs:4015,4174）。
    const result = asRecord(raw?.result ?? raw);
    if (raw?.ok === false || result.ok === false || (result.closed !== undefined && result.closed !== true)) {
      return false;
    }
    if (this.disposed || this.store.authEpoch !== startAuthEpoch) {
      return false;
    }
    const scopeKey = opts.scopeKey?.trim() || `thread:${safeParent}`;
    this.store.closeThreadTab(safeSide, scopeKey, "side", startAuthEpoch);
    await this.refreshRelatedSnapshot(safeParent, { scopeKey, force: true, quiet: true });
    return true;
  };

  /** 按 6072e9be6 恢复（LP-0331）：订阅进入 ReaderController 的原生实时事件，驱动后台任务轮询器按命令/轮次事件即时核实。 */
  subscribeReaderEvent = (listener: (event: RuntimeServerEvent) => void): (() => void) => {
    if (this.disposed) return () => {};
    this.readerEventListeners.add(listener);
    return () => {
      this.readerEventListeners.delete(listener);
    };
  };

  startLiveRefresh = () => this.live.start();
  handleWorkspaceChanged = (watchId?: string) => {
    this.projectSearchCache.clear();
    return this.live.notify(watchId ? { method: "workspace/changed", params: { watchId } } : { method: "remote/resync" });
  };
  handleReaderEvent = (event: RuntimeServerEvent) => {
    this.live.notify(event);
    for (const listener of this.readerEventListeners) listener(event);
  };

  private refreshVisible = async (scopeKey: string, tab: ReaderTab, quiet: AbortSignal, fresh: boolean) => {
    const target: ReaderTargetIdentity = {
      scopeKey,
      threadId: scopeKey.startsWith("thread:") ? scopeKey.slice(7) : undefined,
      projectId: scopeKey.startsWith("new:") ? scopeKey.slice(4) : undefined,
      sourceThreadId: tab.sourceThreadId,
      sourceProjectId: tab.sourceProjectId,
    };
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed || quiet.aborted) return;
    if (tab.kind === "changes") return this.loadChanges(target, tab.id, { fresh, quiet });
    if (tab.kind === "diff" && tab.section)
      return this.loadDiff(target, tab.id, { path: tab.path, section: tab.section, repository: tab.repository }, { fresh, quiet });
    if (tab.kind === "files") return this.loadDirectory(target, tab.id, tab.filesMeta?.path ?? tab.path, { quiet });
    if (tab.kind === "file") {
      if (isHtmlPreviewTab(tab)) {
        return this.options.getCapabilities?.().workspaceFilesLive ? this.loadHtmlPreview(resolved, tab.id, tab.path, { quiet }) : undefined;
      }
      return this.loadFile(target, tab.id, tab.path, { quiet });
    }
    if (tab.kind === "html-preview" && this.options.getCapabilities?.().workspaceFilesLive) {
      return this.loadHtmlPreview(resolved, tab.id, tab.path, { quiet });
    }
    if (!("threadId" in resolved.payload)) return;
    const { threadId } = resolved.payload;
    if (tab.kind === "subagents") return this.refreshRelatedSnapshot(threadId, { scopeKey, tabId: tab.id, signal: quiet, quiet: true });
    if (tab.kind !== "records" && tab.kind !== "task") return;
    return this.runScopedTabLoad(scopeKey, tab.id, {
      quiet,
      fallbackError: TASK_READ_FAILED_MESSAGE,
      execute: async token => {
        if (tab.kind === "task" && tab.taskId) {
          const taskDetailData = await this.readTaskDetail(threadId, tab.taskId, token.signal, { scopeKey });
          return { value: true, patch: { taskDetailData } };
        }
        const taskRecordsData = await this.readTaskRecords(threadId, token.signal);
        return { value: true, patch: sameListSnapshot(tab.taskRecordsData, taskRecordsData) ? {} : { taskRecordsData } };
      },
    });
  };

  private clearLocalCaches(): void {
    this.clearOpenInCaches();
    this.openInCacheScope = null;
    this.fileCache.clear();
    this.projectSearchCache.clear();
    this.abortDirectoryChildLoads();
    this.changesCache.clearAll();
    for (const timer of this.conflictRefreshTimers.values()) clearTimeout(timer);
    this.conflictRefreshTimers.clear();
    this.deferredChangesList.clear();
    this.deferredDiffDetail.clear();
    this.detachSelectionListener();
    for (const entry of this.activeDiffOpens.values()) {
      entry.controller.abort(new DOMException("缓存已清理", "AbortError"));
    }
    this.activeDiffOpens.clear();
    for (const tokenSet of this.activeDiffLoadTokens.values()) {
      for (const activeToken of tokenSet) {
        activeToken.controller.abort(new DOMException("缓存已清理", "AbortError"));
      }
      tokenSet.clear();
    }
    this.activeDiffLoadTokens.clear();
    fileWindowReadStates.clear();
    this.relatedSnapshots.clear();
    this.relatedSnapshotScopes.clear();
    this.taskStopPending.clear();
    this.taskStopFailures.clear();
    this.taskLiveOutputs.clear();
    this.taskLastTokens.clear();
    for (const entry of this.relatedInFlight.values()) {
      entry.controller.abort(new DOMException("缓存已清理", "AbortError"));
    }
    this.relatedInFlight.clear();
  }

  handleAuthChanged = (nextAuthEpoch?: number): void => {
    this.mobileOverlay.flushImmediateExit();
    this.provisionalDiffTabIds.clear();
    this.clearLocalCaches();
    this.store.resetForAuthChange(nextAuthEpoch);
  };

  disposeSession = (scopeKey: string): void => {
    this.mobileOverlay.flushImmediateExit();
    for (const key of [...this.provisionalDiffTabIds]) {
      if (key.startsWith(`${scopeKey}::`)) this.provisionalDiffTabIds.delete(key);
    }
    const conflictTimer = this.conflictRefreshTimers.get(scopeKey);
    if (conflictTimer !== undefined) {
      clearTimeout(conflictTimer);
      this.conflictRefreshTimers.delete(scopeKey);
    }
    for (const [key, entry] of this.relatedInFlight) {
      if (entry.scopeKey === scopeKey) {
        entry.controller.abort(new DOMException("会话已关闭", "AbortError"));
        this.relatedInFlight.delete(key);
      }
    }
    const diffTokens = this.activeDiffLoadTokens.get(scopeKey);
    if (diffTokens) {
      for (const activeToken of diffTokens) {
        activeToken.controller.abort(new DOMException("会话已关闭", "AbortError"));
      }
      diffTokens.clear();
      this.activeDiffLoadTokens.delete(scopeKey);
    }
    for (const key of [...fileWindowReadStates.keys()]) {
      if (key.startsWith(`${scopeKey}::`)) fileWindowReadStates.delete(key);
    }
    for (const [key, entry] of this.taskStopPending) {
      if (entry.scopeKey === scopeKey) this.taskStopPending.delete(key);
    }
    for (const [key, entry] of this.taskStopFailures) {
      if (entry.scopeKey === scopeKey) this.taskStopFailures.delete(key);
    }
    for (const [key, entry] of this.taskLiveOutputs) {
      if (entry.scopeKey === scopeKey) this.taskLiveOutputs.delete(key);
    }
    for (const [key, entry] of this.taskLastTokens) {
      if (entry.scopeKey === scopeKey) this.taskLastTokens.delete(key);
    }
    this.abortDirectoryChildLoads(scopeKey);
    this.store.disposeSession(scopeKey);
  };

  // 按 6072e9be6 恢复（LP-0285）：旧位置 scripts/workspace-tabs.test.mjs:10161-10192，
  // 退场期内外部触发 closeAllMobileScreens / hideMobileOverlays 时立即结算在途退场、清零 mobileOverride 且静默不抢焦。
  closeAllMobileScreens = (): void => {
    this.abortMobileSingleDiffOpens("closeAllMobileScreens");
    this.mobileOverlay.flushImmediateExit();
    const activeScope = this.store.activeScopeKey;
    if (activeScope) this.store.setPanelOpen(false, activeScope);
  };

  hideMobileOverlays = (): void => {
    this.closeAllMobileScreens();
  };

  dispose = (): void => {
    activeReaderControllers.delete(this);
    this.unsubscribeStore?.();
    this.unsubscribeStore = null;
    this.unsubscribeExitStart?.();
    this.unsubscribeExitStart = null;
    this.live.stop();
    this.disposed = true;
    this.sideStateListeners.clear();
    this.sideReadListeners.clear();
    this.readerEventListeners.clear();
    this.clearLocalCaches();
    this.store.disposeAllSessions();
    this.store.setRevokeHtmlPreviewLeaseHandler(null);
  };
}

export type ReaderController = Pick<ReaderRuntimeController, keyof ReaderRuntimeController>;

/** 创建右侧多标签工作区阅读器运行时控制器。 */
export function createReaderController(options: ReaderControllerOptions): ReaderController {
  return new ReaderRuntimeController(options);
}

/**
 * 按 6072e9be6 恢复（LP-0799）：旧位置 assets/harness/task-views.js:361-428；将新标签页 3×2 入口列表投影收口至运行时模型层（保持原顺序与用户要求注释）。
 * 用户要求新标签页入口卡片设置最小/最大尺寸，整体水平居中、卡片内容左对齐，上下按 4/6 线居中展示；（LP-0799 按 6072e9be6 恢复）
 * 用户要求将原“任务记录”统一改名为“后台任务”，并在新标签页补充“子智能体”入口凑齐 3×2 网格（与会话菜单、标签名、手机页头保持一致）。
 */
export function buildReaderLauncherActions(capabilities?: ReaderLauncherCapabilities | null): ReadonlyArray<{
  readonly id: "changes" | "files" | "side" | "subagents" | "records" | "terminal";
  readonly label: string;
  readonly icon: "fileChange" | "folder" | "chat" | "subagents" | "clock" | "terminal";
  readonly reason: string;
}> {
  const cap = capabilities ?? {};
  const hasExplicitId = cap.threadId !== undefined || cap.projectId !== undefined;
  const hasTarget = cap.hasTarget !== undefined ? cap.hasTarget : hasExplicitId ? Boolean(cap.threadId || cap.projectId) : true;
  const hasThread = cap.hasThread !== undefined ? cap.hasThread : cap.threadId !== undefined ? Boolean(cap.threadId) : hasTarget;
  const isCreating = cap.creating === true;
  const hasRelatedView = Boolean(cap.relatedViewKind);
  return [
    { id: "changes", label: "查看变更", icon: "fileChange", reason: hasTarget ? "" : "请先选择项目或会话" },
    { id: "files", label: "浏览文件", icon: "folder", reason: hasTarget ? "" : "请先选择项目或会话" },
    { id: "side", label: "创建侧边会话", icon: "chat", reason: cap.canCreateSide === false ? "当前会话不可创建侧边会话" : "" },
    {
      id: "subagents",
      label: "子智能体",
      icon: "subagents",
      reason:
        !hasThread || isCreating || hasRelatedView
          ? "当前没有可查看的会话"
          : cap.subagentsPending
            ? "正在读取会话能力"
            : cap.subagentsCapabilityUnknown
              ? cap.connected === false
                ? "当前离线，子智能体能力待核对"
                : "会话读取失败，子智能体能力待核对"
              : cap.subagentsEnabled === false
                ? "当前会话不支持子智能体"
                : "",
    },
    {
      id: "records",
      label: "后台任务",
      icon: "clock",
      reason: !hasThread || isCreating || cap.taskScopeSupported === false ? "当前没有可查看的会话" : "",
    },
    { id: "terminal", label: "终端", icon: "terminal", reason: "待接入" },
  ];
}

/**
 * 按 6072e9be6 恢复（LP-0667）：旧位置 assets/harness/features/session/lazy-session-tools.js:122-171；
 * 移动端（<=760px）或 Android 容器（含宽屏平板）调用桌面分栏侧边/子智能体/新建等待入口时同步返回 false/null，
 * 绝不写入标签或展开右侧面板，放行外层走手机/Android 整页关联会话导航与可返回的新建等待页；桌面端非法或自套目标同步拒绝。
 */
export function openDesktopSideThreadTab(params: {
  readonly store: ReaderStoreHook;
  readonly scopeKey: string | null | undefined;
  readonly parentThreadId: string | null | undefined;
  readonly item: ReaderSideSessionData | null | undefined;
  readonly isMobileLayout: boolean;
  readonly isAndroidContainer?: boolean;
  readonly reveal?: boolean;
}): boolean {
  if (params.isMobileLayout || params.isAndroidContainer === true) return false;
  const scopeKey = typeof params.scopeKey === "string" ? params.scopeKey.trim() : "";
  const parentId = typeof params.parentThreadId === "string" ? params.parentThreadId.trim() : "";
  const targetId = typeof params.item?.threadId === "string" ? params.item.threadId.trim() : "";
  if (!scopeKey || !parentId || !targetId || !isValidReaderThreadId(targetId) || targetId === parentId) return false;
  const state = params.store.getState();
  const opened = state.openTab(
    {
      kind: "side",
      threadId: targetId,
      title: params.item?.title || "侧边会话",
      sideSessionData: { ...params.item, threadId: targetId, parentThreadId: params.item?.parentThreadId ?? parentId },
    },
    scopeKey,
  );
  if (!opened) return false;
  if (params.reveal !== false) state.setPanelOpen(true, scopeKey);
  return true;
}

/** 按 6072e9be6 恢复（LP-0667）：旧位置 assets/harness/features/session/lazy-session-tools.js:122-133,180。 */
export function openDesktopSubagentTab(params: {
  readonly store: ReaderStoreHook;
  readonly scopeKey: string | null | undefined;
  readonly parentThreadId: string | null | undefined;
  readonly item: ReaderSubagentItem | null | undefined;
  readonly isMobileLayout: boolean;
  readonly isAndroidContainer?: boolean;
  readonly reveal?: boolean;
}): boolean {
  if (params.isMobileLayout || params.isAndroidContainer === true) return false;
  const scopeKey = typeof params.scopeKey === "string" ? params.scopeKey.trim() : "";
  const parentId = typeof params.parentThreadId === "string" ? params.parentThreadId.trim() : "";
  const targetId = typeof params.item?.id === "string" ? params.item.id.trim() : "";
  if (!scopeKey || !parentId || !targetId || !isValidReaderThreadId(targetId) || targetId === parentId) return false;
  const state = params.store.getState();
  const opened = state.openTab(
    {
      kind: "subagent",
      threadId: targetId,
      title: params.item?.name || params.item?.title || "子智能体",
      subagentData: {
        threadId: targetId,
        name: params.item?.name || params.item?.title,
        status: params.item?.status,
        outcome: params.item?.outcome,
        elapsedMs: params.item?.elapsedMs,
        startedAtMs: params.item?.startedAtMs,
        ephemeral: params.item?.ephemeral,
        colorToken: params.item?.colorToken,
      },
    },
    scopeKey,
  );
  if (!opened) return false;
  if (params.reveal !== false) state.setPanelOpen(true, scopeKey);
  return true;
}

/** 按 6072e9be6 恢复（LP-0667）：旧位置 assets/harness/features/session/lazy-session-tools.js:134-171。 */
export function openDesktopSideCreationTab(params: {
  readonly store: ReaderStoreHook;
  readonly scopeKey: string | null | undefined;
  readonly parentThreadId: string | null | undefined;
  readonly requestId: string;
  readonly isMobileLayout: boolean;
  readonly isAndroidContainer?: boolean;
  readonly onClose?: () => void;
  readonly createHandle?: typeof createSideCreationHandle;
}): SideCreationHandle | null {
  if (params.isMobileLayout || params.isAndroidContainer === true) return null;
  const scopeKey = typeof params.scopeKey === "string" ? params.scopeKey.trim() : "";
  const parentId = typeof params.parentThreadId === "string" ? params.parentThreadId.trim() : "";
  if (!scopeKey || !parentId) return null;
  const create = params.createHandle ?? createSideCreationHandle;
  return create({
    store: params.store,
    scopeKey,
    requestId: params.requestId,
    onClose: params.onClose,
  });
}

/**
 * 按 6072e9be6 恢复（LP-0729）：旧位置 assets/harness/features/shell.js:959-968；
 * 手机/Android 会话菜单点击「浏览器」前校验 FRP 路由是否已启用，未启用提示开启 FRP；已启用则透传主/父会话 ID 拉起内置浏览器。
 */
export function openSideMenuAndroidBrowser(params: {
  readonly routes: ReadonlyArray<{ readonly name?: string } | null | undefined>;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly relatedSessionView?: { readonly openedFromThreadId?: string | null; readonly parentThreadId?: string | null } | null;
  readonly onNotice: (message: string, isError?: boolean) => void;
  readonly openBrowser: (initialUrl: string, options: { readonly threadId: string }) => Promise<void>;
}): Promise<void> {
  if (!params.routes.some(route => route?.name === "FRP")) {
    params.onNotice("浏览器网络要求较高，需要在管理端开启FRP", true);
    return Promise.resolve();
  }
  // 传入当前主/父会话 ID，使 Android 内置浏览器地址栏可直接打开工作区相对 HTML 路径。
  const parentThreadId = params.relatedSessionView ? params.relatedSessionView.openedFromThreadId || params.relatedSessionView.parentThreadId || null : null;
  const threadId = !params.creating ? parentThreadId || params.selectedThreadId || "" : "";
  return params.openBrowser("", { threadId });
}

/**
 * 按 6072e9be6 恢复（LP-0282）：旧位置 assets/harness/task-views.js:20；
 * 判定后台任务是否已进入原生终态。
 */
export function isBackgroundTaskTerminal(status?: string | null): boolean {
  return status === "completed" || status === "failed" || status === "stopped" || status === "cancelled";
}

/**
 * 按 6072e9be6 恢复（LP-0282 / LP-0340）：旧位置 assets/harness/task-views.js:697-714,736,751；
 * 计算任务详情下一次自动轮询间隔（断线/能力失效 supported===false/终态且无待补齐输出返回 null 停轮询，outputPending 返回 1000ms，running 返回 2000ms，error 返回 5500ms，其余非终态返回 4500ms）。
 */
export function resolveTaskDetailPollDelayMs(
  task: (Pick<ReaderBackgroundTaskItem, "status" | "outputPending"> & { readonly supported?: boolean }) | null | undefined,
  opts: { readonly connected: boolean; readonly loadState?: string | null },
): number | null {
  if (!opts.connected) return null;
  if (task?.supported === false) return null;
  if (opts.loadState === "error") return 5500;
  if (!task) return 4500;
  if (task.outputPending === true) return 1000;
  if (!isBackgroundTaskTerminal(task.status)) return task.status === "running" ? 2000 : 4500;
  return null;
}

/** 按 6072e9be6 恢复（LP-0684）：旧位置 assets/harness/features/session/side-panel.js:127-134 & session-tools/html-preview.js:259；pagehide 默认不清空侧边会话标签。 */
export const DEFAULT_DISPOSE_ON_PAGE_HIDE = false;

export function handleWorkspaceReaderPageHide(params: {
  readonly store: ReaderStoreHook;
  readonly disposeOnPageHide: boolean;
  readonly onRevokeHtmlPreviewLease?: HtmlPreviewLeaseRevokeHandler | null;
  readonly onCloseMediaPreviews?: () => void;
}): { readonly disposed: boolean; readonly revokedHtmlLeases: number } {
  params.onCloseMediaPreviews?.();
  if (params.disposeOnPageHide) {
    return { disposed: true, revokedHtmlLeases: params.store.getState().disposeAllSessions().revokedLeases };
  }
  const allTabs = Object.values(params.store.getState().sessions).flatMap(session => session.tabs);
  return { disposed: false, revokedHtmlLeases: revokeHtmlLeasesFromTabs(allTabs, params.onRevokeHtmlPreviewLease ?? null, "page-dispose") };
}

/**
 * 按 6072e9be6 恢复（LP-0282）：旧位置 assets/harness/task-views.js:534-537,819-823；
 * 调度任务详情下一次自动轮询并在页面隐藏/卸载时清理计时器。
 */
export function scheduleTaskDetailPoll(delayMs: number | null, onTick: (() => void) | undefined): () => void {
  if (delayMs === null || !onTick) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const arm = () => {
    clear();
    if (typeof document !== "undefined" && document.hidden) return;
    timer = setTimeout(() => {
      timer = null;
      onTick();
    }, delayMs);
  };
  arm();
  const onVisibility = () => (typeof document !== "undefined" && document.hidden ? clear() : arm());
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  return () => {
    clear();
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
  };
}

export interface TaskDetailScrollElementLike {
  readonly scrollTop: number;
  readonly scrollLeft: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/**
 * 按 6072e9be6 恢复（LP-0282）：旧位置 assets/harness/task-views.js:175-209；
 * 按子标签（output/command/summary）记忆滚动位置与底部跟随状态：
 * 上翻阅读时刷新不拉回底部；位于底部时新输出自动跟随；切换子标签与自动换行均保留原阅读位置；代次变化时重置。
 */
export function createTaskDetailScrollMemory() {
  const positions = new Map<string, { readonly top: number; readonly left: number; readonly following: boolean }>();
  return {
    remember(subTab: string, el: TaskDetailScrollElementLike | null | undefined): void {
      if (!subTab || !el || el.clientHeight <= 0) return;
      positions.set(subTab, {
        top: el.scrollTop,
        left: el.scrollLeft,
        following: el.scrollHeight - el.clientHeight - el.scrollTop <= 2,
      });
    },
    restore(subTab: string, el: TaskDetailScrollElementLike | null | undefined): { readonly scrollTop: number; readonly scrollLeft: number } {
      const pos = positions.get(subTab);
      if (!pos) return { scrollTop: 0, scrollLeft: 0 };
      const scrollTop = subTab === "output" && pos.following && el ? el.scrollHeight : pos.top;
      return { scrollTop, scrollLeft: pos.left };
    },
    reset(): void {
      positions.clear();
    },
  };
}

export type TaskDetailScrollMemory = ReturnType<typeof createTaskDetailScrollMemory>;

/** 按 6072e9be6 恢复（LP-0282）：运行代次变更重置滚动缓存，否则按子标签还原阅读位置或贴底跟随。 */
export function applyTaskDetailScrollSync(
  mem: TaskDetailScrollMemory,
  el: (TaskDetailScrollElementLike & { scrollTop: number; scrollLeft: number }) | null,
  subTab: string,
  token: string | undefined,
  prevTokenRef: { current: string | undefined },
): void {
  if (prevTokenRef.current && token && prevTokenRef.current !== token) mem.reset();
  prevTokenRef.current = token;
  if (!el) return;
  const next = mem.restore(subTab, el);
  el.scrollTop = next.scrollTop;
  el.scrollLeft = next.scrollLeft;
}

/**
 * 按 6072e9be6 恢复（LP-0194）：旧位置 assets/harness/task-views.js:553；
 * 断线、读取失败、状态不可靠或非实时任务绝不冒充「实时输出」，已定义 output 时统一切为「最近输出」。
 */
export function resolveTaskDetailOutputCaption(
  task: {
    readonly status?: string | null;
    readonly output?: string | null;
    readonly outputKind?: string | null;
    readonly outputError?: string | null;
    readonly reason?: string | null;
  },
  opts: { readonly connected: boolean; readonly ended: boolean },
): "实时输出" | "最近输出" | "输出" {
  const hasOutput = typeof task.output === "string" && task.output.length > 0;
  const live = opts.connected && !opts.ended && task.status === "running" && !task.outputError && task.outputKind !== "recent" && !task.reason;
  if (live) return "实时输出";
  if (hasOutput && task.outputKind === "final") return "输出";
  return task.output !== undefined && task.output !== null ? "最近输出" : "输出";
}

/** 格式化子智能体列表页头计数摘要（如「1 执行中 · 55 已完成」或「55 已完成」），桌面页头与手机顶栏副标题共用单一真源。 */
export function formatSubagentsSummaryLabel(activeCount: number, completedCount: number): string {
  if (activeCount <= 0 && completedCount <= 0) return "";
  return [activeCount > 0 ? `${activeCount} 执行中` : "", completedCount > 0 ? `${completedCount} 已完成` : ""].filter(Boolean).join(" · ");
}

const TASK_STATUS_BADGE_VARIANT: Record<ReaderBackgroundTaskItem["status"], "info" | "success" | "danger" | "neutral" | "warning"> = {
  running: "info",
  completed: "success",
  failed: "danger",
  stopped: "neutral",
  cancelled: "neutral",
  unknown: "warning",
};

export function resolveTaskStatusBadgeVariant(status: string): "info" | "success" | "danger" | "neutral" | "warning" {
  return TASK_STATUS_BADGE_VARIANT[status as ReaderBackgroundTaskItem["status"]] ?? "warning";
}

export function buildTaskDetailTabOptions(
  task: Pick<ReaderBackgroundTaskItem, "command" | "summary" | "output" | "outputTruncated">,
  outputCaption: string,
): Array<{ value: "output" | "command" | "summary"; label: string; title: string; ariaLabel: string }> {
  const options: Array<{ value: "output" | "command" | "summary"; label: string; title: string; ariaLabel: string }> = [
    { value: "output", label: outputCaption, title: outputCaption, ariaLabel: `${outputCaption}${task.outputTruncated ? "（已截取）" : ""}` },
  ];
  if (task.command) options.push({ value: "command", label: "命令", title: "命令", ariaLabel: "命令" });
  if (task.summary && task.summary !== task.output) options.push({ value: "summary", label: "结果摘要", title: "结果摘要", ariaLabel: "结果摘要" });
  return options;
}

/** 按 6072e9be6 恢复（LP-0794 / LP-0798）：旧位置 subagent-views.js:119,248 & task-views.js:477,631，校验列表行点击时的可见与非 hidden/inert 归属。 */
export function isOwnedVisibleRowEvent(
  event: { readonly currentTarget?: { readonly closest?: (selector: string) => unknown } | null } | null | undefined,
  visible: boolean,
): boolean {
  if (!visible) return false;
  if (typeof document !== "undefined" && document.hidden) return false;
  if (event?.currentTarget?.closest?.("[hidden],[inert]")) return false;
  return true;
}

/**
 * 按 6072e9be6 恢复（LP-0794）：旧位置 assets/harness/subagent-views.js:400-490；
 * 计算子智能体列表页的有效上下文、离线/能力未知冻结耗时（frozenNowMs）与全部分支状态提示文案。
 */
export function resolveSubagentsViewState(params: {
  readonly tab: Pick<ReaderTab, "scopeKey" | "sourceThreadId" | "loadState" | "errorMessage" | "subagentsData">;
  readonly sortedActiveItems?: ReadonlyArray<ReaderSubagentItem>;
  readonly sortedCompletedItems?: ReadonlyArray<ReaderSubagentItem>;
  readonly connected?: boolean;
  readonly subagentsEnabled?: boolean;
  readonly subagentsPending?: boolean;
  readonly subagentsCapabilityUnknown?: boolean;
  readonly visible?: boolean;
  readonly threadId?: string | null;
  readonly liveNowMs: number;
  readonly now?: () => number;
  readonly frozenNowRef: { current: number | null };
  readonly hadSnapshotRef: { current: boolean };
}) {
  const snapshot = params.tab.subagentsData;
  const visible = params.visible !== false;
  const effectiveConnected = params.connected ?? snapshot?.connected ?? true;
  const effectivePending = params.subagentsPending ?? snapshot?.subagentsPending ?? false;
  const effectiveCapabilityUnknown = params.subagentsCapabilityUnknown ?? snapshot?.subagentsCapabilityUnknown ?? false;
  const effectiveEnabled = params.subagentsEnabled ?? snapshot?.subagentsEnabled ?? true;
  const effectiveThreadId = (
    params.threadId ??
    snapshot?.threadId ??
    params.tab.sourceThreadId ??
    (params.tab.scopeKey.startsWith("thread:") ? params.tab.scopeKey.slice(7) : "")
  ).trim();

  const isUnsupported = !effectivePending && effectiveConnected && !effectiveCapabilityUnknown && !effectiveEnabled;
  const isMissingThread = !effectivePending && effectiveConnected && !effectiveCapabilityUnknown && effectiveEnabled && !effectiveThreadId;
  const activeItems = isUnsupported ? [] : (params.sortedActiveItems ?? sortSubagentsByRecent(snapshot?.subagents ?? []));
  const completedItems = isUnsupported ? [] : (params.sortedCompletedItems ?? sortSubagentsByRecent(snapshot?.completedSubagents ?? []));
  const completedCount = isUnsupported ? 0 : Math.max(completedItems.length, snapshot?.completedSubagentCount ?? 0);
  const hasCachedSubagents = activeItems.length > 0 || completedItems.length > 0;

  const getNow = params.now ?? Date.now;
  if (effectiveConnected && !effectiveCapabilityUnknown && !effectivePending) {
    params.frozenNowRef.current = null;
  } else if ((!effectiveConnected || effectiveCapabilityUnknown) && snapshot && !isUnsupported) {
    if (params.frozenNowRef.current === null) {
      params.frozenNowRef.current =
        typeof snapshot.frozenNowMs === "number" && Number.isFinite(snapshot.frozenNowMs)
          ? snapshot.frozenNowMs
          : params.hadSnapshotRef.current
            ? getNow()
            : typeof snapshot.loadedAtMs === "number" && Number.isFinite(snapshot.loadedAtMs)
              ? snapshot.loadedAtMs
              : getNow();
    } else if (typeof snapshot.loadedAtMs === "number" && Number.isFinite(snapshot.loadedAtMs)) {
      params.frozenNowRef.current = Math.max(params.frozenNowRef.current, snapshot.loadedAtMs);
    }
  }
  if (snapshot && !isUnsupported) params.hadSnapshotRef.current = true;
  else if (isUnsupported) params.hadSnapshotRef.current = false;

  const nowMs = params.frozenNowRef.current !== null ? params.frozenNowRef.current : params.now ? getNow() : params.liveNowMs;
  let derivedReadReason = snapshot?.readReason || "";
  if (!effectivePending) {
    if (!effectiveConnected) derivedReadReason = hasCachedSubagents ? "连接已断开，当前显示上次记录" : "连接已断开，子智能体状态待核对";
    else if (effectiveCapabilityUnknown) derivedReadReason = hasCachedSubagents ? "会话读取失败，当前显示上次记录" : "会话读取失败，子智能体能力待核对";
    else if (!effectiveEnabled) derivedReadReason = "当前会话不支持子智能体";
    else if (!effectiveThreadId) derivedReadReason = SUBAGENTS_UNAVAILABLE_MESSAGE;
    else if (params.tab.loadState === "error") derivedReadReason = params.tab.errorMessage?.trim() || SUBAGENTS_LOAD_FAILED_MESSAGE;
  }

  const statusNotes: string[] = [];
  if (derivedReadReason) statusNotes.push(derivedReadReason);
  if (!isUnsupported && !isMissingThread) {
    if (snapshot?.subagentsError) {
      statusNotes.push(`子智能体读取失败${snapshot.subagentsStale && hasCachedSubagents ? "，当前显示上次结果" : ""}：${snapshot.subagentsError}`);
    } else if (snapshot?.subagentsStale && hasCachedSubagents) {
      statusNotes.push("当前显示上次子智能体记录，等待同步…");
    } else if (snapshot?.subagentsLoading) {
      statusNotes.push("正在读取子智能体…");
    } else if (snapshot?.subagentsComplete === false || completedCount > completedItems.length) {
      statusNotes.push("子智能体列表尚未完整，正在同步…");
    }
  }

  return {
    snapshot,
    effectiveConnected,
    effectivePending,
    effectiveCapabilityUnknown,
    effectiveEnabled,
    effectiveThreadId,
    isUnsupported,
    isMissingThread,
    activeItems,
    completedItems,
    completedCount,
    hasCachedSubagents,
    canTick: visible && activeItems.length > 0 && effectiveConnected && !effectiveCapabilityUnknown && !effectivePending && effectiveEnabled,
    nowMs,
    loadedAtMs: snapshot?.loadedAtMs ?? nowMs,
    statusNotes,
    isInitialSubagentLoading:
      !isUnsupported &&
      !isMissingThread &&
      effectiveConnected &&
      !effectiveCapabilityUnknown &&
      (params.tab.loadState === "loading" || Boolean(snapshot?.subagentsLoading)) &&
      !hasCachedSubagents &&
      !snapshot?.subagentsError,
  };
}

/** 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:594-605,663-670,750，计算后台任务记录列表状态与提示。 */
export function resolveTaskRecordsViewState(params: {
  readonly tab: Pick<Partial<ReaderTab>, "scopeKey"> & Pick<ReaderTab, "sourceThreadId" | "loadState" | "errorMessage" | "taskRecordsData">;
  readonly connected: boolean;
  readonly threadId?: string | null;
}) {
  const snapshot = params.tab.taskRecordsData;
  const records = snapshot?.records ?? [];
  const rawScopeKey = String(params.tab.scopeKey ?? "");
  const effectiveThreadId = (
    params.threadId ??
    snapshot?.threadId ??
    params.tab.sourceThreadId ??
    (rawScopeKey.startsWith("thread:") ? rawScopeKey.slice(7) : "")
  ).trim();
  const statusNote = !params.connected
    ? "连接已断开，任务状态待核对"
    : !effectiveThreadId
      ? TASK_UNAVAILABLE_MESSAGE
      : params.tab.loadState === "error"
        ? params.tab.errorMessage?.trim() || TASK_READ_FAILED_MESSAGE
        : snapshot?.reason || "";
  return { snapshot, records, effectiveThreadId, statusNote };
}

/** 按 6072e9be6 恢复（LP-0798）：旧位置 assets/harness/task-views.js:351-355,574-576,663-668,713,750，解析任务详情断线降级、缺失文案与截断标签选项。 */
export function resolveTaskDetailViewState<TTask extends ReaderBackgroundTaskItem>(params: {
  readonly tab: Pick<Partial<ReaderTab>, "scopeKey"> & Pick<ReaderTab, "sourceThreadId" | "loadState" | "errorMessage">;
  readonly connected: boolean;
  readonly rawTask: TTask | null | undefined;
}) {
  const rawScopeKey = String(params.tab.scopeKey ?? "");
  const effectiveThreadId = (params.tab.sourceThreadId ?? (rawScopeKey.startsWith("thread:") ? rawScopeKey.slice(7) : "")).trim();
  const task: TTask | null | undefined =
    params.rawTask && !params.connected && !isBackgroundTaskTerminal(params.rawTask.status)
      ? ({ ...params.rawTask, status: "unknown", canStop: false, outputKind: "recent" } as TTask)
      : params.rawTask;
  const missingDescription = !params.connected
    ? "连接已断开，任务状态待核对"
    : !effectiveThreadId
      ? TASK_UNAVAILABLE_MESSAGE
      : params.tab.errorMessage || (params.tab.loadState === "error" ? TASK_READ_FAILED_MESSAGE : TASK_MISSING_NATIVE_STATE_MESSAGE);
  return { task, effectiveThreadId, missingDescription };
}

export interface ThreadContextOpenInSnapshot {
  readonly authScope: string;
  readonly transport: string;
  readonly workspaceOpenIn: boolean;
  readonly isThreadAvailable: () => boolean;
  readonly currentInstanceId: string;
}

export interface ExecuteThreadContextOpenInParams {
  readonly thread: { readonly id: string; readonly instanceId?: string | null };
  readonly target: Pick<OpenInTargetItem, "target" | "label" | "occupancy">;
  readonly getContextSnapshot: () => ThreadContextOpenInSnapshot;
  readonly loadFreshTargets: (thread: { readonly id: string; readonly instanceId?: string | null }) => Promise<readonly OpenInTargetItem[]>;
  readonly confirmRelease: (title: string, message: string, confirmLabel: string) => Promise<boolean>;
  readonly openInApplication: (threadId: string, appTarget: string, opts: { readonly releaseHarness: boolean }) => Promise<Record<string, unknown> | void>;
  readonly onNotice: (message: string, isError?: boolean) => void;
  readonly scheduleReload?: (threadId: string, delays: readonly number[]) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0196）：旧位置 assets/harness/features/session/open-in.js:211-265,580-610；
 * 会话右键「打开方式」与顶部 Open in 共用实时 occupancy 判定、Elves 空闲确认释放、延时重读，
 * 并在异步准备与确认后复核五维归属（授权、入口 transport、workspaceOpenIn 能力、未删除与 instanceId），任一变化即中止零写入。
 */
export async function executeThreadContextOpenIn(params: ExecuteThreadContextOpenInParams): Promise<{ readonly ok: boolean; readonly blocked?: string }> {
  const start = params.getContextSnapshot();
  const owns = (): boolean => {
    const cur = params.getContextSnapshot();
    return (
      Boolean(start.authScope) &&
      cur.authScope === start.authScope &&
      cur.transport === "desktop" &&
      cur.workspaceOpenIn === true &&
      cur.isThreadAvailable() &&
      cur.currentInstanceId === start.currentInstanceId
    );
  };
  if (!owns()) return { ok: false, blocked: "context-invalid" };

  let freshTargets: readonly OpenInTargetItem[] = [];
  try {
    freshTargets = await params.loadFreshTargets(params.thread);
  } catch (error) {
    if (!owns()) return { ok: false, blocked: "context-changed" };
    params.onNotice(error instanceof Error ? error.message : "无法读取工作区打开方式。", true);
    return { ok: false, blocked: "load-failed" };
  }
  if (!owns()) return { ok: false, blocked: "context-changed" };

  const matched = freshTargets.find(item => item.target === params.target.target);
  // 按 6072e9be6 恢复（LP-0677）：旧位置 assets/harness/features/session/open-in.js:802-803，
  // 强刷复核后目标若已从可用列表中消失必须拦截并提示重新选择，不得回落到过期目标继续启动。
  if (!matched) {
    params.onNotice(OPEN_IN_TARGET_UNAVAILABLE_MESSAGE, true);
    return { ok: false, blocked: "target-unavailable" };
  }
  const effectiveTarget = matched;
  const isInstanceCli = OPEN_IN_INSTANCE_CLI_IDS.has(effectiveTarget.target);
  let releaseHarness = false;

  if (isInstanceCli) {
    const decision = resolveOpenInCliOccupancyDecision({
      targetId: effectiveTarget.target,
      targetLabel: effectiveTarget.label,
      occupancy: effectiveTarget.occupancy,
    });
    if (decision.kind === "blocked_external" || decision.kind === "blocked_running") {
      params.onNotice(decision.message, true);
      return { ok: false, blocked: decision.kind };
    }
    if (decision.kind === "confirm_release") {
      const confirmed = await params.confirmRelease(decision.title, decision.message, "关闭占用并打开");
      if (!confirmed) return { ok: false, blocked: "canceled" };
      if (!owns()) return { ok: false, blocked: "context-changed" };
      releaseHarness = true;
    }
  }

  if (!owns()) return { ok: false, blocked: "context-changed" };
  await params.openInApplication(params.thread.id, effectiveTarget.target, { releaseHarness });
  if (isInstanceCli) {
    params.scheduleReload?.(params.thread.id, [2500, 7000]);
  }
  return { ok: true };
}

export interface ReaderBackgroundTaskListResponse {
  readonly ok: boolean;
  readonly threadId: string;
  readonly supported?: boolean;
  readonly reason?: string;
  readonly items: readonly ReaderBackgroundTaskItem[] | null;
}

export interface BackgroundTaskWatcherContext {
  readonly id: string;
  readonly scope: string;
  readonly connected: boolean;
  readonly poll: boolean;
}

export interface BackgroundTaskWatcherSnapshot {
  readonly items: readonly ReaderBackgroundTaskItem[] | null;
  readonly reason: string;
  readonly supported: boolean | null;
}

export interface BackgroundTaskWatcher {
  readonly value: () => BackgroundTaskWatcherSnapshot;
  readonly observe: (threadId: string, method: string, item?: { readonly type?: string; readonly id?: string } | null) => void;
  readonly dispose: () => void;
}

/**
 * 按 6072e9be6 恢复（LP-0331）：旧位置 assets/harness/background-tasks.js:142-280（watchTaskList）。
 * Codex 只查前台当前会话：切换、断线、隐藏页面或更换授权后中止旧查询并丢弃迟到快照；
 * 服务端返回 supported:false 时立即清除旧终端条目并停止轮询，切换连接 scope 后重新核对。
 */
export function createBackgroundTaskWatcher(options: {
  readonly reader: {
    readonly readBackgroundTaskList: (threadId: string, opts?: { readonly signal?: AbortSignal }) => Promise<ReaderBackgroundTaskListResponse>;
  };
  readonly getContext: () => BackgroundTaskWatcherContext;
  readonly onChange: (snapshot: BackgroundTaskWatcherSnapshot) => void;
}): BackgroundTaskWatcher {
  let owner = "";
  let items: readonly ReaderBackgroundTaskItem[] | null = null;
  let reason = "";
  let supported: boolean | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let due = 0;
  let request: AbortController | null = null;
  let closed = false;
  let recheck = false;
  let retryAt = 0;
  let routineDue = 0;
  let startTimer = false;
  const commands = new Map<string, number>();

  const isHidden = () => typeof document !== "undefined" && document.hidden === true;
  const scopeOf = (c: BackgroundTaskWatcherContext) => (!isHidden() && c.connected && c.poll ? c.scope : "");
  const notify = () => options.onChange({ items, reason, supported });

  function schedule(delay: number, onlyForStart = false) {
    if (!owner || closed || supported === false || request) return;
    const at = Math.max(Date.now() + delay, retryAt);
    const key = owner;
    if (timer !== null && due <= at) {
      if (!onlyForStart) startTimer = false;
      return;
    }
    if (timer !== null) clearTimeout(timer);
    due = at;
    startTimer = onlyForStart;
    timer = setTimeout(
      () => {
        timer = null;
        update();
        if (owner === key && !closed && !request) void load(options.getContext(), key);
      },
      Math.max(0, at - Date.now()),
    );
  }

  async function load(c: BackgroundTaskWatcherContext, key: string) {
    const ctrl = new AbortController();
    request = ctrl;
    const current = () => !closed && request === ctrl && scopeOf(options.getContext()) === key;
    try {
      const r = await options.reader.readBackgroundTaskList(c.id, { signal: ctrl.signal });
      if (!current()) return;
      if (r?.threadId !== c.id || r.ok !== true) throw new Error("后台任务列表身份无效");
      supported = r.supported !== false;
      // 命令结束时在途读取可能仍带旧结果；等合并后的新读取确认，不短暂恢复已结束的任务。
      if (!supported || !recheck) {
        items = supported ? (Array.isArray(r.items) ? r.items : null) : [];
        reason = r.reason || "";
        retryAt = supported && items === null ? Date.now() + 15000 : 0;
        notify();
      }
    } catch (error) {
      if (current()) {
        items = null;
        reason = error instanceof Error ? error.message : String(error);
        retryAt = Date.now() + 15000;
        notify();
      }
    } finally {
      if (request === ctrl) {
        request = null;
        const now = Date.now();
        for (const [id, until] of commands) if (until <= now) commands.delete(id);
        const routine = items?.length ? 2500 : items === null ? 15000 : 7000;
        routineDue = now + routine;
        const fast = !recheck && commands.size > 0;
        schedule(recheck ? 100 : fast ? 1000 : routine, fast);
        recheck = false;
      }
    }
  }

  function update() {
    const c = options.getContext();
    const next = scopeOf(c);
    if (closed || next === owner) return;
    if (timer !== null) clearTimeout(timer);
    timer = null;
    request?.abort();
    request = null;
    commands.clear();
    owner = next;
    items = null;
    reason = "";
    supported = null;
    recheck = false;
    retryAt = 0;
    routineDue = 0;
    if (owner) void load(c, owner);
  }

  function observe(threadId: string, method: string, item?: { readonly type?: string; readonly id?: string } | null) {
    const c = options.getContext();
    if (closed || scopeOf(c) === "" || c.id !== threadId) return;
    update();
    if (!owner || supported === false) return;
    if (item?.type === "commandExecution" && typeof item.id === "string" && item.id) {
      if (method === "item/started") {
        // 用户要求及时识别短后台命令：开始事件只开启至多 30 秒的 1 秒复核，不作转后台证据。（LP-0331 按 6072e9be6 恢复）
        // 普通短命令先预留 1 秒完成；同屏并行共用一个查询，事件丢失也不会永久高频轮询。
        if (commands.size >= 64) {
          const oldest = commands.keys().next().value;
          if (oldest !== undefined) commands.delete(oldest);
        }
        commands.set(item.id, Date.now() + 30000);
        schedule(1000, true);
      } else if (method === "item/completed") {
        const tracked = commands.delete(item.id);
        if (tracked && !commands.size && startTimer && timer !== null && !items?.length) {
          // 普通前台命令在首个快查前已结束：恢复原轮询截止点，不为每次 git status 增加一次读盘。
          clearTimeout(timer);
          timer = null;
          schedule(Math.max(0, routineDue - Date.now()));
        }
        if (!items?.some(row => row.id === item.id) && !(tracked && request)) return;
        if (request) recheck = true;
        else schedule(100);
      }
    } else if (method === "turn/completed" || method === "item/commandExecution/terminalInteraction") {
      // 父轮可先结束，后台句柄继续存在。只合并一次快查，不改父轮状态、不唤醒模型。
      if (request) recheck = true;
      else schedule(100);
    }
  }

  const onVisibilityChange = () => {
    update();
    notify();
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  return {
    value() {
      update();
      return { items, reason, supported };
    },
    observe,
    dispose() {
      closed = true;
      owner = "";
      commands.clear();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      request?.abort();
      request = null;
      if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    },
  };
}

export interface SideCreationOperationRecord {
  readonly id: string;
  readonly action: "createSideThread";
  readonly scope: string;
  readonly parentThreadId: string;
  readonly threadId: null;
  state: "submitting" | "pending" | "unknown";
  readonly selectionToken: string;
  autoOpen: boolean;
  readonly time: number;
  terminalUnknown?: boolean;
  message?: string;
}

export interface SideCreationHistoryLike {
  readonly state: Record<string, unknown> | null;
  pushState(state: Record<string, unknown>, title: string, url?: string): void;
  replaceState(state: Record<string, unknown>, title: string, url?: string): void;
  back(): void;
}

export interface CreateSideCreationTransactionControllerOptions {
  readonly storage?: SimpleStorageLike | null;
  readonly history?: SideCreationHistoryLike | null;
  readonly getLocationHref?: () => string;
  readonly getScope: () => string;
  readonly getSelectedThreadId: () => string | null;
  readonly getSelectionToken: () => string;
  readonly now?: () => number;
  readonly onOverlayChange?: (open: boolean, record: SideCreationOperationRecord | null) => void;
  readonly onUpdateParentSideMenu?: (parentThreadId: string, item: ReaderSideSessionData) => void;
  readonly onOpenCreatedSide?: (item: ReaderSideSessionData, opts: { readonly preparedView: boolean }) => void;
}

/**
 * 按 6072e9be6 恢复（LP-0253 / C2-0731 / C2-0733）：旧位置 assets/harness/features/session/related.js:838-1100 & conversation/selection.js:305-314；
 * 管理整页侧边创建事务生命周期：
 * - 发起时写入 relatedThreadOperations 并持久化到 sessionStorage，同时推入 sideCreationHistoryKey；
 * - 通知切换或切至其他会话时立即解除等待面板与 workspace.inert，将原事务置 autoOpen=false 并持久化、replaceState 剥离创建标记且不调 history.back()；
 * - 迟到回执完成时始终登记 relatedThreadViews 与父会话侧边菜单，autoOpen=false 或已切离原会话时绝不回退历史或覆盖当前草稿。
 */
export function createSideCreationTransactionController(options: CreateSideCreationTransactionControllerOptions) {
  const resolveStorage = (): SimpleStorageLike | null => {
    if (options.storage !== undefined) return options.storage;
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  };
  const resolveHistory = (): SideCreationHistoryLike | null => {
    if (options.history !== undefined) return options.history;
    return typeof history !== "undefined" ? (history as unknown as SideCreationHistoryLike) : null;
  };
  const resolveHref = (): string => {
    if (typeof options.getLocationHref === "function") return options.getLocationHref();
    return typeof location !== "undefined" ? location.href : "";
  };
  const nowFn = options.now ?? (() => Date.now());

  const persistOperations = (required = false) => {
    const store = resolveStorage();
    if (!store) return;
    try {
      const records = [...relatedThreadOperations.values()].map(rec => ({
        id: rec.id,
        action: rec.action,
        scope: rec.scope,
        parentThreadId: rec.parentThreadId,
        threadId: rec.threadId,
        state: rec.state,
        selectionToken: rec.selectionToken,
        autoOpen: rec.autoOpen,
        time: rec.time,
        ...(typeof rec.message === "string" && rec.message ? { message: rec.message } : {}),
        ...(rec.terminalUnknown === true ? { terminalUnknown: true } : {}),
      }));
      if (records.length > 0) store.setItem(relatedOperationStorageKey, JSON.stringify(records));
      else store.removeItem?.(relatedOperationStorageKey);
    } catch {
      if (required) throw new Error("无法保存侧边会话操作回执，操作未提交。请允许浏览器会话存储。");
    }
  };

  const ownsRecord = (record: SideCreationOperationRecord): boolean =>
    record.scope === options.getScope() && relatedThreadOperations.get(relatedOperationKey(record)) === record;

  const stripCreationHistoryMark = (requestId: string) => {
    const hist = resolveHistory();
    const curState = hist?.state;
    const route = curState?.[sideCreationHistoryKey] as { readonly owner?: unknown; readonly requestId?: unknown } | undefined;
    if (hist && curState && route?.owner === relatedNavigationOwner && route.requestId === requestId) {
      const nextState: Record<string, unknown> = { ...curState };
      delete nextState[sideCreationHistoryKey];
      hist.replaceState(nextState, "", resolveHref());
    }
  };

  const beginMobileSideCreation = (params: {
    readonly requestId: string;
    readonly parentThreadId: string;
    readonly recordHistory?: boolean;
  }): SideCreationOperationRecord => {
    const record: SideCreationOperationRecord = {
      id: params.requestId,
      action: "createSideThread",
      scope: options.getScope(),
      parentThreadId: params.parentThreadId,
      threadId: null,
      state: "submitting",
      selectionToken: options.getSelectionToken(),
      autoOpen: true,
      time: nowFn(),
    };
    relatedThreadOperations.set(relatedOperationKey(record), record);
    persistOperations();
    setSideCreationView({ record });
    const hist = resolveHistory();
    if (params.recordHistory !== false && hist) {
      const baseState = hist.state && typeof hist.state === "object" ? { ...hist.state } : {};
      baseState[sideCreationHistoryKey] = {
        owner: relatedNavigationOwner,
        requestId: record.id,
      };
      hist.pushState(baseState, "", resolveHref());
    }
    options.onOverlayChange?.(true, record);
    return record;
  };

  const dismissForNavigation = (targetThreadId: string | null | undefined, opts: { readonly preparedView?: boolean } = {}): boolean => {
    const view = sideCreationView as { readonly record?: SideCreationOperationRecord } | null;
    const record = view?.record;
    if (!record || opts.preparedView === true) return false;
    if (targetThreadId && targetThreadId === record.parentThreadId) return false;
    setSideCreationView(null);
    record.autoOpen = false;
    if (ownsRecord(record)) persistOperations();
    options.onOverlayChange?.(false, null);
    stripCreationHistoryMark(record.id);
    return true;
  };

  const requestBack = (): boolean => {
    const view = sideCreationView as { readonly record?: SideCreationOperationRecord } | null;
    const record = view?.record;
    if (!record) return false;
    const hist = resolveHistory();
    const route = hist?.state?.[sideCreationHistoryKey] as { readonly owner?: unknown; readonly requestId?: unknown } | undefined;
    const owned = Boolean(route?.owner === relatedNavigationOwner && route.requestId === record.id);
    setSideCreationView(null);
    record.autoOpen = false;
    if (ownsRecord(record)) persistOperations();
    options.onOverlayChange?.(false, null);
    if (owned) hist?.back();
    return true;
  };

  const completeSideCreation = async (
    record: SideCreationOperationRecord,
    created: ReaderSideSessionData | null,
    opts: { readonly canceled?: boolean } = {},
  ): Promise<{ readonly autoOpened: boolean }> => {
    if (!ownsRecord(record)) return { autoOpened: false };
    relatedThreadOperations.delete(relatedOperationKey(record));
    persistOperations();
    if (created?.threadId) {
      relatedThreadViews.set(created.threadId, {
        kind: "side",
        parentThreadId: record.parentThreadId,
        openedFromThreadId: record.parentThreadId,
        ephemeral: created.ephemeral,
      });
      options.onUpdateParentSideMenu?.(record.parentThreadId, created);
    }
    const prepared = (sideCreationView as { readonly record?: unknown } | null)?.record === record;
    const shouldAutoOpen = Boolean(
      created?.threadId &&
        opts.canceled !== true &&
        record.autoOpen !== false &&
        options.getSelectedThreadId() === record.parentThreadId &&
        (!record.selectionToken || record.selectionToken === options.getSelectionToken()),
    );
    if (shouldAutoOpen && created) {
      if (prepared) {
        stripCreationHistoryMark(record.id);
        setSideCreationView(null);
        options.onOverlayChange?.(false, null);
      }
      options.onOpenCreatedSide?.(created, { preparedView: prepared });
      return { autoOpened: true };
    }
    if (prepared) {
      requestBack();
    }
    return { autoOpened: false };
  };

  const failSideCreation = (record: SideCreationOperationRecord, opts: { readonly outcomeUnknown?: boolean; readonly message?: string } = {}): void => {
    if (!ownsRecord(record)) return;
    if (opts.outcomeUnknown === true) {
      record.state = "unknown";
      record.terminalUnknown = true;
      if (typeof opts.message === "string" && opts.message.trim()) {
        record.message = opts.message.trim();
      }
      persistOperations();
      return;
    }
    relatedThreadOperations.delete(relatedOperationKey(record));
    persistOperations();
    if ((sideCreationView as { readonly record?: unknown } | null)?.record === record) {
      requestBack();
    }
  };

  const clearTerminalUnknown = (requestId: string): boolean => {
    const safeId = requestId.trim();
    if (!safeId) return false;
    for (const [key, rec] of [...relatedThreadOperations.entries()]) {
      if (rec?.id === safeId && rec.scope === options.getScope()) {
        relatedThreadOperations.delete(key);
        persistOperations();
        if ((sideCreationView as { readonly record?: unknown } | null)?.record === rec) {
          requestBack();
        }
        return true;
      }
    }
    return false;
  };

  return {
    beginMobileSideCreation,
    dismissForNavigation,
    requestBack,
    completeSideCreation,
    failSideCreation,
    clearTerminalUnknown,
  };
}
