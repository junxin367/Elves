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
  isSafeHtmlPreviewUrl,
  isSafeImageSourceUrl,
  isSafeMediaStreamUrl,
  isSafeNativePngIconUrl,
  normalizeReaderPath,
} from "../reader/readerModels";
import { useReaderStore } from "../reader/readerStore";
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
  ReaderFileWindowRequest,
  ReaderHtmlPreviewContent,
  ReaderSideSessionData,
  ReaderStoreHook,
  ReaderSubagentItem,
  ReaderSubagentsSnapshot,
  ReaderTabPatch,
  ReaderTaskRecordsSnapshot,
  ScopedRequestToken,
} from "../reader/readerTypes";
import {
  type RuntimeRequestOptions,
  type RuntimeTransport,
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

function resolveScopeTarget(target: ReaderTargetIdentity): ResolvedScope | null {
  const scopeKey = target.scopeKey?.trim() || buildSessionScopeKey({ threadId: target.threadId, projectId: target.projectId });
  if (!scopeKey) return null;
  // 侧边正文文件与跨项目引用固定使用显式来源身份，严禁借用当前活动会话。
  const effectiveThreadId = target.sourceThreadId?.trim() || target.threadId?.trim() || "";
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
    list.push({
      path,
      name,
      isDirectory: rec.kind === "directory" || rec.isDirectory === true,
      size: asOptionalNumber(rec.size),
      absolutePath: asString(rec.absolutePath),
    });
  }
  return list.sort((a, b) =>
    a.isDirectory !== b.isDirectory ? (a.isDirectory ? -1 : 1) : collator.compare(a.name, b.name) || collator.compare(a.path, b.path),
  );
}

function mergeDirectoryChildren(tree: readonly ReaderFileEntry[], dirPath: string, children: readonly ReaderFileEntry[]): readonly ReaderFileEntry[] {
  if (!dirPath) return children;
  const targetNorm = normalizeReaderPath(dirPath);
  const visit = (nodes: readonly ReaderFileEntry[]): readonly ReaderFileEntry[] =>
    nodes.map(n =>
      normalizeReaderPath(n.path) === targetNorm ? { ...n, isDirectory: true, children } : n.children?.length ? { ...n, children: visit(n.children) } : n,
    );
  return visit(tree);
}

function normalizeFilePreview(raw: Record<string, unknown>, requestedPath: string): ReaderFileContent {
  const kind = asString(raw.kind) ?? "text";
  const base: ReaderFileContent = {
    path: asOptionalString(raw.path) ?? requestedPath,
    text: asString(raw.text) ?? "",
    size: asOptionalNumber(raw.size),
    truncated: asBoolean(raw.truncated),
    revision: asString(raw.revision),
    outsideWorkspace: asBoolean(raw.outsideWorkspace),
    absolutePath: asString(raw.absolutePath),
    pdfTextAvailable: asBoolean(raw.pdfTextAvailable),
    tableTextAvailable: asBoolean(raw.tableTextAvailable),
  };
  if (kind === "textWindow") {
    return {
      ...base,
      previewKind: "text-window",
      windowStart: asOptionalNumber(raw.start) ?? 0,
      windowEnd: asOptionalNumber(raw.end) ?? 0,
      windowFirst: asOptionalNumber(raw.first) ?? 0,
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
        tableTextAvailable: raw.tableTextAvailable === true,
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
  private readonly changesCache: ChangesLruCache;
  private disposed = false;
  private legacyChangesUntil = 0;
  private openInCacheEpoch = 0;
  private readonly fileCache = new Map<string, { readonly value: Record<string, unknown>; readonly bytes: number }>();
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
      ifRevision: revision && !fresh ? revision : undefined,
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
    fetcher: (ifRevision?: string) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const cached = useCache ? this.fileCache.get(cacheKey)?.value : undefined;
    const raw = await fetcher(asString(cached?.revision));
    const eff = raw?.notModified === true && cached ? cached : raw;
    if (useCache && eff !== cached && eff) this.retainFileResponse(cacheKey, eff);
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
      readonly fallbackError: string;
      readonly keepReadyOnError?: boolean;
      readonly onError?: (error: unknown) => ReaderTabPatch | null;
      readonly execute: (token: ScopedRequestToken) => Promise<{ readonly value: T; readonly patch: ReaderTabPatch } | null>;
    },
  ): Promise<T | null> {
    const token = this.store.beginScopedRequest(scopeKey, undefined, tabId);
    this.store.updateTab(tabId, params.initialPatch ?? { loadState: "loading", errorMessage: null }, scopeKey, token);
    try {
      const result = await params.execute(token);
      if (!result || !this.store.isScopedRequestValid(token)) return null;
      this.store.updateTab(tabId, { loadState: "ready", errorMessage: null, ...result.patch }, scopeKey, token);
      return result.value;
    } catch (error) {
      if (!isAbortError(error) && this.store.isScopedRequestValid(token)) {
        const patch = params.onError?.(error) ?? {
          loadState: params.keepReadyOnError ? "ready" : "error",
          errorMessage: toRuntimeApiError(error, params.fallbackError).message,
        };
        this.store.updateTab(tabId, patch, scopeKey, token);
      }
      return null;
    } finally {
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

  loadDirectory = async (
    target: ReaderTargetIdentity,
    tabId: string,
    path = "",
    opts: { readonly query?: string } = {},
  ): Promise<readonly ReaderFileEntry[] | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed) return null;
    const query = (opts.query ?? "").trim();
    const cacheKey = `files:${resolved.projectCacheKey}:${path}:${query}`;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      fallbackError: "读取工作区文件列表失败。",
      execute: async token => {
        const eff = await this.fetchWithFileCache(cacheKey, true, ifRevision =>
          this.postJson("/api/workspace/files", { ...resolved.payload, path, query: query || undefined, ifRevision }, { signal: token.signal }),
        );
        const entries = normalizeDirectoryEntries(eff.files);
        const prevData = this.store.sessions[resolved.scopeKey]?.tabs.find(t => t.id === tabId)?.filesData;
        const filesData = !query && path && prevData ? mergeDirectoryChildren(prevData, path, entries) : entries;
        return { value: filesData, patch: { filesData } };
      },
    });
  };

  openFilesTab = (target: ReaderTargetIdentity, opts: { readonly path?: string; readonly query?: string } = {}): Promise<string | null> =>
    this.openScopedTab(target, { kind: "files", filterQuery: opts.query ?? "" }, (_r, tabId) =>
      this.loadDirectory(target, tabId, opts.path ?? "", { query: opts.query }),
    );

  loadFile = async (
    target: ReaderTargetIdentity,
    tabId: string,
    path: string,
    opts: { readonly window?: ReaderFileWindowRequest; readonly format?: ReaderFileFormatRequest } = {},
  ): Promise<ReaderFileContent | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed || !path) return null;
    const enhanced = this.options.getCapabilities?.().workspaceFilePreview !== false;
    const cacheKey = `file:${resolved.projectCacheKey}:${path}:${JSON.stringify([opts.window ?? null, opts.format ?? null])}`;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      fallbackError: "读取文件内容失败。",
      execute: async token => {
        const eff = await this.fetchWithFileCache(cacheKey, !opts.window && !opts.format, ifRevision =>
          this.postJson(
            enhanced ? "/api/workspace/preview" : "/api/workspace/file",
            {
              ...resolved.payload,
              path,
              ifRevision,
              window: enhanced ? opts.window : undefined,
              page: enhanced ? opts.format?.page : undefined,
              sheet: enhanced ? opts.format?.sheet : undefined,
              representation: enhanced ? opts.format?.representation : undefined,
            },
            { signal: token.signal },
          ),
        );
        const fileData = normalizeFilePreview(eff, path);
        return { value: fileData, patch: { fileData } };
      },
    });
  };

  openFileTab = (
    target: ReaderTargetIdentity,
    path: string,
    opts: { readonly line?: number | null; readonly window?: ReaderFileWindowRequest; readonly format?: ReaderFileFormatRequest } = {},
  ): Promise<string | null> =>
    this.openScopedTab(
      target,
      { kind: "file", path, line: opts.line ?? null },
      (_r, tabId) => this.loadFile(target, tabId, path, { window: opts.window, format: opts.format }),
      { includeSourceThread: true, guard: Boolean(path) },
    );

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

  loadChanges = async (target: ReaderTargetIdentity, tabId: string, opts: { readonly fresh?: boolean } = {}): Promise<ReaderChangesPayload | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed) return null;
    const cached = this.changesCache.getList(resolved.projectCacheKey);
    const cachedParts = cached ? splitChanges(cached) : null;
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      initialPatch: cachedParts
        ? { changesData: cachedParts.files, changesMeta: cachedParts.meta, errorMessage: null }
        : { loadState: "loading", errorMessage: null },
      fallbackError: "读取变更列表失败。",
      keepReadyOnError: Boolean(cached),
      execute: async token => {
        const raw = await this.requestChangesRaw(this.buildLiveBody(resolved, {}, opts.fresh === true, cached?.revision), token.signal);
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
        const { files, meta } = splitChanges(payload);
        return { value: payload, patch: { changesData: files, changesMeta: meta } };
      },
    });
  };

  openChangesTab = (target: ReaderTargetIdentity, opts: { readonly fresh?: boolean } = {}): Promise<string | null> =>
    this.openScopedTab(target, { kind: "changes" }, (_r, tabId) => this.loadChanges(target, tabId, opts));

  loadDiff = async (
    target: ReaderTargetIdentity,
    tabId: string,
    change: ReaderDiffTarget,
    opts: { readonly fresh?: boolean } = {},
  ): Promise<ReaderDiffContent | null> => {
    const resolved = resolveScopeTarget(target);
    if (!resolved || this.disposed || !change.path) return null;
    const detailKey = buildChangeKey(change);
    this.changesCache.pinActiveDetail(resolved.projectCacheKey, detailKey);
    const cached = this.changesCache.getDetail(resolved.projectCacheKey, detailKey);
    return this.runScopedTabLoad(resolved.scopeKey, tabId, {
      initialPatch: cached ? { diffData: cached, errorMessage: null } : { loadState: "loading", errorMessage: null },
      fallbackError: "读取文件差异失败。",
      keepReadyOnError: Boolean(cached),
      onError: error => {
        const apiErr = toRuntimeApiError(error, "读取文件差异失败。");
        if (apiErr.status !== 409) return null;
        this.changesCache.invalidateProject(resolved.projectCacheKey);
        return { loadState: "error", errorMessage: formatMissingChangeMessage(this.changesCache.getList(resolved.projectCacheKey), change) || apiErr.message };
      },
      execute: async token => {
        const raw = await this.postJson(
          "/api/workspace/change",
          this.buildLiveBody(resolved, { path: change.path, section: change.section, repository: change.repository }, opts.fresh === true, cached?.revision),
          { signal: token.signal },
        );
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
    this.openScopedTab(
      target,
      { kind: "html-preview", path },
      (resolved, tabId) =>
        this.runScopedTabLoad(resolved.scopeKey, tabId, {
          fallbackError: "无法初始化 HTML 隔离预览。",
          execute: async token => {
            const result = await this.postJson(
              "/api/workspace/html-preview-session",
              { ...resolved.payload, path },
              { signal: token.signal, preferWsRead: false },
            );
            const leaseId = asOptionalString(result?.leaseId) ?? "";
            const previewUrl = asOptionalString(result?.url) ?? "";
            // 标签中途关闭或授权切换、或地址非法时立即撤销孤儿租约，杜绝服务端泄漏。
            const valid = this.store.isScopedRequestValid(token);
            if (!valid || result?.ok !== true || !leaseId || !isSafeHtmlPreviewUrl(previewUrl)) {
              if (leaseId) void this.revokeHtmlPreviewLease(leaseId);
              if (!valid) return null;
              throw new Error("服务端返回的 HTML 隔离预览地址无效。");
            }
            const htmlPreviewData: ReaderHtmlPreviewContent = { path, leaseId, previewUrl, reloadSeq: opts.reloadSeq ?? 0 };
            return { value: htmlPreviewData, patch: { htmlPreviewData } };
          },
        }),
      { includeSourceThread: true, requireLoadResult: true, guard: Boolean(path) },
    );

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
    opts: { readonly scopeKey?: string; readonly signal?: AbortSignal; readonly force?: boolean } = {},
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
        const subTab = this.store.sessions[scopeKey]?.tabs.find(tab => tab.kind === "subagents");
        if (subTab) {
          const { sideThreads: _a, sideThreadsComplete: _b, sideThreadsError: _c, canCreateSideThread: _d, ...subagentsData } = merged;
          this.store.updateTab(
            subTab.id,
            { loadState: "ready", errorMessage: null, subagentsData: subagentsData satisfies ReaderSubagentsSnapshot },
            scopeKey,
            token,
          );
        }
        for (const side of merged.sideThreads) this.store.updateSideTabState(side.threadId, side, scopeKey);
        return merged;
      } catch (error) {
        if (!isAbortError(error)) this.options.onNotice?.(toRuntimeApiError(error, "读取关联会话失败。").message, true);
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

  private openTaskTab(
    target: ReaderTargetIdentity,
    tabInput: OpenReaderTabInput,
    endpoint: string,
    extraBody: Record<string, unknown>,
    fallbackError: string,
    toPatch: (raw: Record<string, unknown>, threadId: string) => ReaderTabPatch,
  ): Promise<string | null> {
    const threadId = target.sourceThreadId?.trim() || target.threadId?.trim() || "";
    if (!threadId) return Promise.resolve(null);
    return this.openScopedTab(target, tabInput, (resolved, tabId) =>
      this.runScopedTabLoad(resolved.scopeKey, tabId, {
        fallbackError,
        execute: async token => {
          const patch = toPatch(await this.postJson(endpoint, { threadId, ...extraBody }, { signal: token.signal }), threadId);
          return { value: patch, patch };
        },
      }),
    );
  }

  openTaskRecordsTab = (target: ReaderTargetIdentity): Promise<string | null> =>
    this.openTaskTab(target, { kind: "records" }, "/api/read/backgroundTaskRecords", {}, "读取后台任务列表失败。", (raw, threadId) => ({
      taskRecordsData: {
        threadId,
        records: asArray<ReaderBackgroundTaskItem>(raw?.records ?? raw?.items),
        supported: raw?.supported !== false,
        reason: asString(raw?.reason) ?? null,
        loadedAtMs: this.now(),
      } satisfies ReaderTaskRecordsSnapshot,
    }));

  openTaskDetailTab = (target: ReaderTargetIdentity, taskId: string, title?: string): Promise<string | null> =>
    taskId
      ? this.openTaskTab(target, { kind: "task", taskId, title }, "/api/read/backgroundTaskDetail", { taskId }, "读取任务详情失败。", raw => ({
          taskDetailData: (raw?.task && typeof raw.task === "object" ? raw.task : raw) as ReaderBackgroundTaskItem,
        }))
      : Promise.resolve(null);

  stopBackgroundTask = (
    threadId: string,
    taskId: string,
    opts: { readonly token?: string; readonly receiptId?: string } = {},
  ): Promise<Record<string, unknown>> =>
    this.options.transport.action<Record<string, unknown>>("stopBackgroundTask", compactRecord({ threadId, taskId, token: opts.token }), {
      receiptId: opts.receiptId,
    });

  handleWorkspaceChanged = (_watchId?: string): void => {
    const { activeScopeKey: activeScope, sessions } = this.store;
    const session = activeScope ? sessions[activeScope] : undefined;
    if (!activeScope || !session?.open) return;
    const target: ReaderTargetIdentity = {
      scopeKey: activeScope,
      threadId: activeScope.startsWith("thread:") ? activeScope.slice(7) : undefined,
      projectId: activeScope.startsWith("new:") ? activeScope.slice(4) : undefined,
    };
    for (const tab of session.tabs) {
      if (tab.kind === "changes") void this.loadChanges({ ...target, sourceProjectId: tab.sourceProjectId }, tab.id, { fresh: true });
      else if (tab.kind === "diff" && tab.id === session.activeTabId && tab.path && tab.section) {
        void this.loadDiff(
          { ...target, sourceThreadId: tab.sourceThreadId, sourceProjectId: tab.sourceProjectId },
          tab.id,
          { path: tab.path, section: tab.section, repository: tab.repository },
          { fresh: true },
        );
      }
    }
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
