// 右侧多标签阅读器运行时控制器（readerController.ts）：
// - 驱动 useReaderStore 对接真实 Harness 接口：
//   /api/workspace/{files,file,preview,changes,change,html-preview-session,open-in-targets,open-in}
//   与 /api/read/{relatedThreads,backgroundTasks,backgroundTaskRecords,backgroundTaskDetail}、/api/action/stopBackgroundTask；
// - 严格遵守 AGENTS.md 作用域隔离：后台异步读取绑定原始 (scopeKey, authEpoch)，绝不借用当前活动会话身份；
// - 自动挂接 setRevokeHtmlPreviewLeaseHandler，在单关/批量关/换授权/页面卸载时撤销服务端隔离预览租约。

import {
  type ChangesLruCache,
  type SideSessionMenuSnapshot,
  createChangesLruCache,
  formatMissingChangeMessage,
  mergeSideSessionMenuSnapshot,
  sortSubagentsByRecent,
} from "../reader/changesModels";
import {
  buildSessionScopeKey,
  estimateJsonByteSize,
  isOversizedHtmlPreviewError,
  isSafeHtmlPreviewUrl,
  isSafeImageSourceUrl,
  isSafeMediaStreamUrl,
  isSafeNativePngIconUrl,
  mergeTextWindowSegment,
  normalizeReaderPath,
  shouldOpenHtmlAsPreview,
} from "../reader/readerModels";
import { useReaderStore } from "../reader/readerStore";
import { createReaderLiveRefresh } from "./readerLiveRefresh";
import type {
  HtmlPreviewLeaseRevokeReason,
  OpenInAppTarget,
  OpenReaderTabInput,
  ReaderBackgroundTaskItem,
  ReaderChangeEntry,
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
const OPEN_IN_CACHE_TTL_MS = 30_000;
const LEGACY_CHANGES_FALLBACK_MS = 30_000;
const OCCUPANCY_SET = new Set(["free", "harnessIdle", "harnessBusy", "external"]);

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
  readonly getCapabilities?: () => ReaderCapabilities;
  readonly onNotice?: (message: string, isError?: boolean) => void;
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

function normalizeDirectoryEntries(rawFiles: unknown): ReaderFileEntry[] {
  const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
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
      repository,
      absolutePath: asString(rec.absolutePath),
    });
  }
  return list.sort((a, b) =>
    a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : collator.compare(a.name, b.name) || collator.compare(a.path, b.path),
  );
}

function normalizeFilePreview(raw: Record<string, unknown>, requestedPath: string): ReaderFileContent {
  const kind = asString(raw.kind) ?? "text";
  const base: ReaderFileContent = {
    path: asOptionalString(raw.path) ?? requestedPath,
    text: asString(raw.text) ?? "",
    size: asOptionalNumber(raw.size),
    truncated: asBoolean(raw.truncated),
    revision: asString(raw.revision),
    fileVersion: kind === "directory" ? undefined : asOptionalString(raw.fileVersion),
    outsideWorkspace: asBoolean(raw.outsideWorkspace),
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
    return {
      ...base,
      previewKind: "unavailable",
      binary: kind === "binary",
      format: asOptionalString(raw.format),
      unavailableReason: asString(raw.message) ?? (kind === "binary" ? "二进制文件，不支持文本预览。" : "当前文件类型暂不支持预览。"),
      unavailableHint: asString(raw.hint),
    };
  }
  return base;
}

function normalizeRelatedSnapshot(raw: Record<string, unknown>, threadId: string, loadedAtMs: number): SideSessionMenuSnapshot {
  // 用户要求（2026-12-17）：子智能体分组内统一按最近执行的倒序排列（兼容旧服务端或本地快照）。
  const subagents = sortSubagentsByRecent(asArray<ReaderSubagentItem>(raw.subagents));
  const completedSubagents = sortSubagentsByRecent(asArray<ReaderSubagentItem>(raw.completedSubagents));
  const sideThreads: ReaderSideSessionData[] = [];
  for (const entry of asArray(raw.sideThreads)) {
    const rec = asRecord(entry);
    const id = asOptionalString(rec.id) ?? asOptionalString(rec.threadId);
    if (!id) continue;
    sideThreads.push({
      threadId: id,
      parentThreadId: asOptionalString(rec.parentThreadId) ?? threadId,
      title: asString(rec.title),
      ephemeral: asBoolean(rec.ephemeral),
      running: rec.running === true,
      unread: rec.hasUnreadTurn === true || rec.unread === true,
      scheduledMessageSummary: asString(rec.scheduledMessageSummary) ?? null,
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

class ReaderRuntimeController {
  private readonly options: ReaderControllerOptions;
  private readonly live: ReturnType<typeof createReaderLiveRefresh>;
  private readonly changesCache: ChangesLruCache;
  private disposed = false;
  private legacyChangesUntil = 0;
  private openInCacheEpoch = 0;
  private readonly fileCache = new Map<string, { readonly value: Record<string, unknown>; readonly bytes: number }>();
  private readonly directoryRevisions = new WeakMap<readonly ReaderFileEntry[], string>();
  private readonly openInCache = new Map<string, { readonly result: OpenInTargetsResult; readonly at: number }>();
  private readonly openInInFlight = new Map<string, { readonly epoch: number; readonly promise: Promise<OpenInTargetsResult> }>();
  private readonly relatedSnapshots = new Map<string, SideSessionMenuSnapshot>();
  private readonly relatedInFlight = new Map<
    string,
    {
      readonly threadId: string;
      readonly scopeKey: string;
      readonly authEpoch: number;
      readonly token: ScopedRequestToken;
      readonly controller: AbortController;
      readonly promise: Promise<SideSessionMenuSnapshot | null>;
    }
  >();

  constructor(options: ReaderControllerOptions) {
    this.options = options;
    this.live = createReaderLiveRefresh(options.readerStore ?? useReaderStore, this.refreshVisible);
    this.changesCache = options.changesCache ?? createChangesLruCache();
    // 自动绑定 HTML 预览租约撤销回调：单关/批量关/替换/换授权/卸载均自动撤销服务端租约。
    this.store.setRevokeHtmlPreviewLeaseHandler((leaseId: string, _url?: string, reason?: HtmlPreviewLeaseRevokeReason) => {
      void this.revokeHtmlPreviewLease(leaseId, { keepalive: reason === "page-dispose" });
    });
  }

  private get store() {
    return (this.options.readerStore ?? useReaderStore).getState();
  }
  private now = () => (this.options.now ? this.options.now() : Date.now());
  private postJson = (path: string, body: Record<string, unknown>, opts: Omit<RuntimeRequestOptions, "method" | "body"> = {}) =>
    this.options.transport.request<Record<string, unknown>>(path, { method: "POST", body: compactRecord(body), ...opts });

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

  private async fetchWithFileCache(
    cacheKey: string,
    useCache: boolean,
    token: ScopedRequestToken,
    fetcher: (ifRevision?: string) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const cached = useCache ? this.fileCache.get(cacheKey)?.value : undefined;
    const raw = await fetcher(asString(cached?.revision));
    if (!this.store.isScopedRequestValid(token)) throw new DOMException("读取已取消", "AbortError");
    if (token.tabId) this.live.observe(token.tabId, raw);
    const eff = raw?.notModified === true && cached && raw.revision === cached.revision ? cached : raw;
    if (useCache && eff !== cached && eff && !eff.notModified) this.retainFileResponse(cacheKey, eff);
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

  // 按 v0.1.3 基线还原（UIP-0324）：提取并保留 /api/workspace/files 返回的 root/git 元数据供 52px 文件树页头展示。
  loadDirectory = async (
    target: ReaderTargetIdentity,
    tabId: string,
    path = "",
    opts: { readonly query?: string; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderFilesPayload | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed) return null;
    const query = (opts.query ?? "").trim();
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      fallbackError: "读取工作区文件列表失败。",
      execute: async token => {
        const tab = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId);
        const expanded = new Set(tab?.expandedDirs);
        let rootFilesMeta: ReaderFilesMeta | null = null;
        // 仅沿展开的目录逐级核对，父目录删除后不再读取其子级；全部就绪后一次替换。
        const read = async (directory: string, prev?: readonly ReaderFileEntry[], isRootCall = false): Promise<readonly ReaderFileEntry[]> => {
          const cacheKey = JSON.stringify(["files", resolved.projectCacheKey, directory, query]);
          const eff = await this.fetchWithFileCache(cacheKey, true, token, ifRevision =>
            this.postJson(
              "/api/workspace/files",
              {
                ...resolved.payload,
                path: directory,
                query: query || undefined,
                ifRevision,
                live: this.options.getCapabilities?.().workspaceFilesLive || undefined,
              },
              { signal: token.signal },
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

  openFilesTab = (target: ReaderTargetIdentity, opts: { readonly path?: string; readonly query?: string } = {}): Promise<string | null> =>
    this.openScopedTab(
      target,
      { kind: "files", path: opts.path, filterQuery: opts.query ?? "" },
      (_r, tabId) => this.loadDirectory(target, tabId, opts.path ?? "", { query: opts.query }),
      { includeSourceThread: true },
    );

  loadFile = async (
    target: ReaderTargetIdentity,
    tabId: string,
    path: string,
    opts: { readonly window?: ReaderFileWindowRequest; readonly format?: ReaderFileFormatRequest; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderFileContent | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed || !path) return null;
    const enhanced = this.options.getCapabilities?.().workspaceFilePreview !== false;
    const live = this.options.getCapabilities?.().workspaceFilesLive === true;
    const isIncrementalWindow = Boolean(opts.window && (opts.window.mode === "append" || opts.window.mode === "prepend"));
    const cacheKey = `file:${resolved.projectCacheKey}:${path}:${JSON.stringify([opts.window ?? null, opts.format ?? null])}`;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      keepReadyOnError: isIncrementalWindow,
      fallbackError: "读取文件内容失败。",
      onError: error => {
        const failure = toRuntimeApiError(error, "读取文件内容失败。");
        return failure.status === 404 || failure.status === 403 ? { loadState: "error", fileData: null, errorMessage: failure.message } : null;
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
          eff = await this.fetchWithFileCache(cacheKey, !opts.window && !opts.format, token, ifRevision =>
            this.postJson(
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
              { signal: token.signal },
            ),
          );
        } catch (error) {
          // 大文件滚动自动加载若遇 409 文件版本已变化，自动回退重读最新默认窗口避免卡死
          const failure = toRuntimeApiError(error, "读取文件内容失败。");
          if (isIncrementalWindow && failure.status === 409) {
            eff = await this.postJson(
              enhanced ? "/api/workspace/preview" : "/api/workspace/file",
              { ...resolved.payload, path, live: live || undefined },
              { signal: token.signal },
            );
            const refreshed = normalizeFilePreview(eff, path);
            return { value: refreshed, patch: { fileData: refreshed } };
          }
          throw error;
        }
        if (opts.quiet && previous && (eff.notModified || (previous.revision && previous.revision === eff.revision))) return { value: previous, patch: {} };
        const incoming = normalizeFilePreview(eff, path);
        const fileData = isIncrementalWindow && opts.window ? mergeTextWindowSegment(previous, incoming, opts.window.direction) : incoming;
        return { value: fileData, patch: { fileData } };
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
    } = {},
  ): Promise<string | null> => {
    const allowHtmlPreview = this.options.getCapabilities?.().workspaceHtmlPreview === true;
    // 用户要求（2026-12-18 15:33）：所有入口打开 HTML 文件默认使用隔离预览显示；指定正整数行号、显式切回源码或非桌面端继续走源码。
    if (shouldOpenHtmlAsPreview(path, { allowHtmlPreview, line: opts.line, preferSource: opts.preferSource })) {
      const resolved = resolveScopeTarget(target);
      if (!resolved || this.disposed) return null;
      let oversized = false;
      const opened = this.store.openTab(
        {
          sourceProjectId: target.sourceProjectId ?? undefined,
          sourceThreadId: target.sourceThreadId ?? undefined,
          loadState: "loading",
          kind: "html-preview",
          path,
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
        // 超过 4 MiB（HTTP 413）自动移除预览标签并无缝降级为分块源码滚动视图
        this.store.closeTab(opened.tab.id, resolved.scopeKey);
        return this.openScopedTab(
          target,
          { kind: "file", path, line: opts.line ?? null },
          (_r, tabId) => this.loadFile(target, tabId, path, { window: opts.window, format: opts.format }),
          { includeSourceThread: true, guard: Boolean(path) },
        );
      }
      return opened.tab.id;
    }
    return this.openScopedTab(
      target,
      { kind: "file", path, line: opts.line ?? null },
      (_r, tabId) => this.loadFile(target, tabId, path, { window: opts.window, format: opts.format }),
      { includeSourceThread: true, guard: Boolean(path) },
    );
  };

  private async requestChangesRaw(payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (this.now() < this.legacyChangesUntil) return this.postJson("/api/workspace/changes", payload, { signal });
    try {
      return await this.postJson("/api/workspace/changes", { ...payload, allRepositories: true }, { signal });
    } catch (error) {
      const apiErr = toRuntimeApiError(error);
      if (apiErr.status === 400 && apiErr.message === "只能通过会话或项目标识读取变更") {
        this.legacyChangesUntil = this.now() + LEGACY_CHANGES_FALLBACK_MS;
        return this.postJson("/api/workspace/changes", payload, { signal });
      }
      throw error;
    }
  }

  loadChanges = async (
    target: ReaderTargetIdentity,
    tabId: string,
    opts: { readonly fresh?: boolean; readonly quiet?: AbortSignal } = {},
  ): Promise<ReaderChangesPayload | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed) return null;
    const cached = this.changesCache.getList(resolved.projectCacheKey);
    const cachedParts = cached ? splitChanges(cached) : null;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      initialPatch: cachedParts
        ? { changesData: cachedParts.files, changesMeta: cachedParts.meta, errorMessage: null }
        : { loadState: "loading", errorMessage: null },
      fallbackError: "读取变更列表失败。",
      keepReadyOnError: Boolean(cached),
      execute: async token => {
        const raw = await this.requestChangesRaw(this.buildLiveBody(resolved, {}, opts.fresh === true, cached?.revision), token.signal);
        if (!this.store.isScopedRequestValid(token)) return null;
        this.live.observe(tabId, raw);
        const payload: ReaderChangesPayload =
          raw?.notModified === true && cached
            ? cached
            : {
                root: asOptionalString(raw.root),
                revision: asOptionalString(raw.revision),
                truncated: raw.truncated === true,
                message: asString(raw.message) ?? null,
                git: (raw.git as ReaderChangesPayload["git"]) ?? null,
                repositories: Array.isArray(raw.repositories) ? (raw.repositories as ReaderChangesPayload["repositories"]) : undefined,
                files: asArray<ReaderChangeEntry>(raw.files),
              };
        if (payload !== cached) this.changesCache.setList(resolved.projectCacheKey, payload);
        if (
          opts.quiet &&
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
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      quiet: opts.quiet,
      initialPatch: cached ? { diffData: cached, errorMessage: null } : { loadState: "loading", errorMessage: null },
      fallbackError: "读取文件差异失败。",
      keepReadyOnError: Boolean(cached),
      onError: error => {
        const apiErr = toRuntimeApiError(error, "读取文件差异失败。");
        if (apiErr.status !== 409) return null;
        this.changesCache.invalidateProject(resolved.projectCacheKey);
        return {
          loadState: "error",
          diffData: null,
          errorMessage: formatMissingChangeMessage(this.changesCache.getList(resolved.projectCacheKey), change) || apiErr.message,
        };
      },
      execute: async token => {
        const raw = await this.postJson(
          "/api/workspace/change",
          this.buildLiveBody(resolved, { path: change.path, section: change.section, repository: change.repository }, opts.fresh === true, cached?.revision),
          { signal: token.signal },
        );
        if (!this.store.isScopedRequestValid(token)) return null;
        this.live.observe(tabId, raw);
        const detail: ReaderDiffContent =
          raw?.notModified === true && cached
            ? cached
            : {
                path: asString(raw.path) ?? change.path,
                section: (asString(raw.section) ?? change.section) as ReaderDiffSection,
                repository: asString(raw.repository) ?? change.repository,
                diffText: asString(raw.diff) ?? "",
                binary: raw.kind === "binary" || raw.binary === true,
                truncated: raw.truncated === true,
                kind: (raw.kind as ReaderDiffContent["kind"]) ?? "text",
                before: (raw.before as ReaderDiffContent["before"]) ?? null,
                after: (raw.after as ReaderDiffContent["after"]) ?? null,
                message: asString(raw.message) ?? null,
                root: asOptionalString(raw.root),
                revision: asOptionalString(raw.revision),
                git: (raw.git as ReaderDiffContent["git"]) ?? null,
              };
        if (detail !== cached) this.changesCache.setDetail(resolved.projectCacheKey, detailKey, detail);
        if (opts.quiet && detail.revision && this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.diffData?.revision === detail.revision) {
          return { value: detail, patch: {} };
        }
        return { value: detail, patch: { diffData: detail } };
      },
    });
  };

  openDiffTab = (
    target: ReaderTargetIdentity,
    change: ReaderDiffTarget,
    opts: { readonly line?: number | null; readonly fresh?: boolean } = {},
  ): Promise<string | null> =>
    this.openScopedTab(
      target,
      { kind: "diff", path: change.path, section: change.section, repository: change.repository, line: opts.line ?? null },
      (_r, tabId) => this.loadDiff(target, tabId, change, { fresh: opts.fresh }),
      { includeSourceThread: true, guard: Boolean(change.path) },
    );

  openHtmlPreviewTab = (target: ReaderTargetIdentity, path: string, opts: { readonly reloadSeq?: number } = {}): Promise<string | null> =>
    this.openScopedTab(target, { kind: "html-preview", path }, (resolved, tabId) => this.loadHtmlPreview(resolved, tabId, path, opts), {
      includeSourceThread: true,
      requireLoadResult: true,
      guard: Boolean(path),
    });

  private loadHtmlPreview(resolved: ResolvedScope, tabId: string, path: string, opts: { reloadSeq?: number; quiet?: AbortSignal; onOversized?: () => void }) {
    const previous = opts.quiet ? this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.htmlPreviewData : null;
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
        // 标签中途关闭或授权切换、或地址非法时立即撤销孤儿租约，杜绝服务端泄漏。
        const valid = this.store.isScopedRequestValid(token);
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
          reloadSeq: opts.reloadSeq ?? (previous ? (previous.reloadSeq ?? 0) + 1 : 0),
        };
        return { value: htmlPreviewData, patch: { htmlPreviewData } };
      },
    });
  }

  loadOpenInTargets = async (target: ReaderTargetIdentity, path?: string, opts: { readonly force?: boolean } = {}): Promise<OpenInTargetsResult> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved) throw new Error("当前会话没有可用的工作区打开目标。");
    const cleanPath = path?.trim() || "";
    const cacheKey = JSON.stringify([resolved.scopeKey, resolved.projectCacheKey, cleanPath]);
    if (!opts.force) {
      const cached = this.openInCache.get(cacheKey);
      if (cached && this.now() - cached.at < OPEN_IN_CACHE_TTL_MS) return cached.result;
      const inFlight = this.openInInFlight.get(cacheKey);
      if (inFlight && inFlight.epoch === this.openInCacheEpoch) return inFlight.promise;
    }
    const epoch = this.openInCacheEpoch;
    const promise = this.postJson("/api/workspace/open-in-targets", { ...resolved.payload, path: cleanPath || undefined })
      .then(raw => {
        if (raw?.ok !== true || typeof raw.root !== "string" || !Array.isArray(raw.targets)) throw new Error("工作区应用列表无效，请重新打开会话。");
        const targets: OpenInAppTarget[] = [];
        for (const entry of raw.targets) {
          const rec = asRecord(entry);
          const id = asString(rec.target) ?? asString(rec.id) ?? "";
          const label = asOptionalString(rec.label);
          if (!id || !label || rec.available === false) continue;
          const occupancy = typeof rec.occupancy === "string" && OCCUPANCY_SET.has(rec.occupancy) ? (rec.occupancy as OpenInAppTarget["occupancy"]) : undefined;
          targets.push({ target: id, label, available: true, icon: safeUrl(rec.icon, isSafeNativePngIconUrl), occupancy });
        }
        const normalized: OpenInTargetsResult = { root: raw.root, targets };
        if (epoch === this.openInCacheEpoch) this.openInCache.set(cacheKey, { result: normalized, at: this.now() });
        return normalized;
      })
      .finally(() => {
        if (this.openInInFlight.get(cacheKey)?.promise === promise) this.openInInFlight.delete(cacheKey);
      });
    this.openInInFlight.set(cacheKey, { epoch, promise });
    return promise;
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
    const response = await this.postJson(
      "/api/workspace/open-in",
      { ...resolved.payload, target: appTarget, path: opts.path?.trim() || undefined, releaseHarness: opts.releaseHarness ? true : undefined },
      { idempotencyKey: opts.receiptId?.trim() || generateIdempotencyKey("open-in"), preferWsRead: false },
    );
    if (response?.state === "failed") throw new Error(asOptionalString(asRecord(response.result).message) ?? "无法打开工作区应用。");
    if (response?.state && response.state !== "completed") throw new Error("无法确认应用启动结果，请核对本机桌面，勿重复点击。");
    return response?.result && typeof response.result === "object" ? asRecord(response.result) : response;
  };

  refreshRelatedSnapshot = (
    threadId: string,
    opts: { readonly scopeKey?: string; readonly signal?: AbortSignal; readonly force?: boolean; readonly quiet?: boolean; readonly tabId?: string } = {},
  ): Promise<SideSessionMenuSnapshot | null> => {
    const safeId = threadId.trim();
    if (!safeId || this.disposed) return Promise.resolve(null);
    const prev = this.relatedSnapshots.get(safeId) ?? null;
    if (opts.signal?.aborted) return Promise.resolve(prev);
    const scopeKey = opts.scopeKey?.trim() || `thread:${safeId}`;
    const authEpoch = this.store.authEpoch;
    // 同会话 relatedThreads 在途请求复用与去重：短时间并发刷新或能力位收敛时直接复用健康在途 Promise，
    // 绝不自取消也不发出重复 /api/read/relatedThreads 请求；仅 force=true、作用域销毁或换授权时才中止重发。
    const existing = this.relatedInFlight.get(safeId);
    if (!opts.force && existing && existing.authEpoch === authEpoch && !existing.controller.signal.aborted && this.store.isScopedRequestValid(existing.token)) {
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
    let settledPromise: Promise<SideSessionMenuSnapshot | null> | null = null;
    const promise = (async (): Promise<SideSessionMenuSnapshot | null> => {
      try {
        const raw = await this.postJson("/api/read/relatedThreads", { threadId: safeId }, { signal: controller.signal });
        if (controller.signal.aborted || !this.store.isScopedRequestValid(token)) return null;
        const latestPrev = this.relatedSnapshots.get(safeId) ?? prev;
        const merged = mergeSideSessionMenuSnapshot(latestPrev, normalizeRelatedSnapshot(asRecord(raw), safeId, this.now()));
        this.relatedSnapshots.set(safeId, merged);
        const subTab = this.store.sessions[scopeKey]?.tabs.find(tab => tab.kind === "subagents" && (!opts.tabId || tab.id === opts.tabId));
        if (subTab) {
          const { sideThreads: _a, sideThreadsComplete: _b, sideThreadsError: _c, canCreateSideThread: _d, ...subagentsData } = merged;
          if (!opts.quiet || subTab.loadState !== "ready" || !sameListSnapshot(subTab.subagentsData, subagentsData)) {
            this.store.updateTab(subTab.id, { loadState: "ready", errorMessage: null, subagentsData }, scopeKey, token);
          }
        }
        for (const side of merged.sideThreads) this.store.updateSideTabState(side.threadId, side, scopeKey);
        return merged;
      } catch (error) {
        if (!opts.quiet && !isAbortError(error)) this.options.onNotice?.(toRuntimeApiError(error, "读取关联会话失败。").message, true);
        return this.relatedSnapshots.get(safeId) ?? prev;
      } finally {
        token.signal.removeEventListener("abort", abortRequest);
        opts.signal?.removeEventListener("abort", abortRequest);
        if (settledPromise && this.relatedInFlight.get(safeId)?.promise === settledPromise) this.relatedInFlight.delete(safeId);
        this.store.completeScopedRequest(token);
      }
    })();
    settledPromise = promise;
    this.relatedInFlight.set(safeId, { threadId: safeId, scopeKey, authEpoch, token, controller, promise });
    return promise;
  };

  getCachedRelatedSnapshot = (threadId: string): SideSessionMenuSnapshot | null => this.relatedSnapshots.get(threadId.trim()) ?? null;

  refreshBackgroundTasks = async (threadId: string, opts: { readonly signal?: AbortSignal } = {}): Promise<readonly ReaderBackgroundTaskItem[]> => {
    const safeId = threadId.trim();
    if (!safeId || this.disposed) return [];
    return asArray<ReaderBackgroundTaskItem>(
      (await this.postJson("/api/read/backgroundTasks", { threadId: safeId }, { signal: opts.signal, resourcePriority: "background" }))?.items,
    );
  };

  async readTaskRecords(threadId: string, signal: AbortSignal): Promise<ReaderTaskRecordsSnapshot> {
    const raw = await this.postJson("/api/read/backgroundTaskRecords", { threadId }, { signal });
    if (raw.threadId && raw.threadId !== threadId) throw new Error("读取后台任务列表失败。");
    return {
      threadId,
      records: asArray<ReaderBackgroundTaskItem>(raw.records ?? raw.items ?? raw.tasks),
      supported: raw.supported !== false,
      reason: asString(raw.reason) ?? null,
      loadedAtMs: this.now(),
    };
  }

  async readTaskDetail(threadId: string, taskId: string, signal: AbortSignal): Promise<ReaderBackgroundTaskItem> {
    const raw = await this.postJson("/api/read/backgroundTaskDetail", { threadId, taskId }, { signal });
    const task = (raw.task ?? raw.record ?? raw) as ReaderBackgroundTaskItem;
    if ((raw.threadId && raw.threadId !== threadId) || task.id !== taskId) throw new Error("无法读取后台任务详情");
    return task;
  }

  stopBackgroundTask = (
    threadId: string,
    taskId: string,
    opts: { readonly token?: string; readonly receiptId?: string } = {},
  ): Promise<Record<string, unknown>> =>
    this.options.transport.action<Record<string, unknown>>("stopBackgroundTask", compactRecord({ threadId, taskId, token: opts.token }), {
      receiptId: opts.receiptId,
    });

  createSideThread = async (
    parentThreadId: string,
    opts: { readonly receiptId?: string; readonly scopeKey?: string } = {},
  ): Promise<ReaderSideSessionData | null> => {
    const safeParent = parentThreadId.trim();
    if (!safeParent || this.disposed) return null;
    const raw = await this.options.transport.action<Record<string, unknown>>("createSideThread", { threadId: safeParent }, { receiptId: opts.receiptId });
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
    await this.options.transport.action<Record<string, unknown>>(
      "closeSideThread",
      { threadId: safeSide, parentThreadId: safeParent },
      { receiptId: opts.receiptId },
    );
    const scopeKey = opts.scopeKey?.trim() || `thread:${safeParent}`;
    const existingTab = this.store.sessions[scopeKey]?.tabs.find(
      tab => tab.kind === "side" && (tab.threadId === safeSide || tab.sideSessionData?.threadId === safeSide),
    );
    if (existingTab) {
      this.store.closeTab(existingTab.id, scopeKey);
    }
    await this.refreshRelatedSnapshot(safeParent, { scopeKey, force: true, quiet: true });
    return true;
  };

  startLiveRefresh = () => this.live.start();
  handleWorkspaceChanged = (watchId?: string) => this.live.notify(watchId ? { method: "workspace/changed", params: { watchId } } : { method: "remote/resync" });
  handleReaderEvent = (event: RuntimeServerEvent) => this.live.notify(event);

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
    if (tab.kind === "files") return this.loadDirectory(target, tab.id, tab.path, { quiet });
    if (tab.kind === "file") return this.loadFile(target, tab.id, tab.path, { quiet });
    if (tab.kind === "html-preview" && this.options.getCapabilities?.().workspaceFilesLive) {
      return this.loadHtmlPreview(resolved, tab.id, tab.path, { quiet });
    }
    if (!("threadId" in resolved.payload)) return;
    const { threadId } = resolved.payload;
    if (tab.kind === "subagents") return this.refreshRelatedSnapshot(threadId, { scopeKey, tabId: tab.id, signal: quiet, quiet: true });
    if (tab.kind !== "records" && tab.kind !== "task") return;
    return this.runScopedTabLoad(scopeKey, tab.id, {
      quiet,
      fallbackError: "读取后台任务失败。",
      execute: async token => {
        if (tab.kind === "task" && tab.taskId) {
          const taskDetailData = await this.readTaskDetail(threadId, tab.taskId, token.signal);
          return { value: true, patch: { taskDetailData } };
        }
        const taskRecordsData = await this.readTaskRecords(threadId, token.signal);
        return { value: true, patch: sameListSnapshot(tab.taskRecordsData, taskRecordsData) ? {} : { taskRecordsData } };
      },
    });
  };

  private clearLocalCaches(): void {
    this.openInCacheEpoch += 1;
    this.openInCache.clear();
    this.openInInFlight.clear();
    this.fileCache.clear();
    this.changesCache.clearAll();
    this.relatedSnapshots.clear();
    for (const entry of this.relatedInFlight.values()) {
      entry.controller.abort(new DOMException("缓存已清理", "AbortError"));
    }
    this.relatedInFlight.clear();
  }

  handleAuthChanged = (nextAuthEpoch?: number): void => {
    this.clearLocalCaches();
    this.store.resetForAuthChange(nextAuthEpoch);
  };

  disposeSession = (scopeKey: string): void => {
    for (const [key, entry] of this.relatedInFlight) {
      if (entry.scopeKey === scopeKey) {
        entry.controller.abort(new DOMException("会话已关闭", "AbortError"));
        this.relatedInFlight.delete(key);
      }
    }
    this.store.disposeSession(scopeKey);
  };

  dispose = (): void => {
    this.live.stop();
    this.disposed = true;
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
