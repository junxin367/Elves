import { utf8ByteLength } from "../../../../../assets/harness/core/object-capabilities.js";
import { sessionAttentionState, sessionStatusPresentation } from "../../../../../assets/harness/session-status.js";
import { displayWorkspaceName, displayWorkspacePath, estimateJsonByteSize, formatDurationCompact, normalizeReaderPath } from "./readerModels";
import type {
  ReaderChangeEntry,
  ReaderChangeRepository,
  ReaderChangesPayload,
  ReaderDiffContent,
  ReaderDiffSection,
  ReaderFileEntry,
  ReaderGitBranchInfo,
  ReaderSessionDisplayState,
  ReaderSideSessionData,
  ReaderSubagentItem,
  ReaderBackgroundTaskItem,
} from "./readerTypes";

/*
 * 多仓库变更分组、16 MiB 内存 LRU 缓存、缺失变更友好兜底，
 * 以及关联会话菜单（SideSessionMenu）快照降级合并与状态计算纯逻辑模块。
 */

/** 变更列表与 Diff 详情共享内存缓存上限（16 MiB，对齐旧基线 changes-protocol.js memoryLimit） */
export const CHANGES_CACHE_MEMORY_LIMIT_BYTES = 16 * 1024 * 1024;
export const CHANGES_CACHE_MAX_PROJECTS = 5;
export const CHANGES_CACHE_MAX_DETAILS = 20;

/** 文本差异大小上限（4 MiB，严格对齐 6072e9be6 changes-protocol.js:174） */
export const MAX_DIFF_TEXT_BYTES = 4 * 1024 * 1024;
export const DIFF_TRUNCATED_LIMIT_MESSAGE = "文件差异超过 4 MiB 上限，已截断展示。";
export const DIFF_TRUNCATED_DEFAULT_MESSAGE = "文件较大，差异或预览已截断。";

const DIFF_WRAP_STORAGE_PREFIX = "elves_diff_wrap:";
const diffWrapPreferenceCache = new Map<string, boolean>();

// 用户要求多仓库全部可查：列表、详情缓存和历史导航都包含仓库身份，隔离各仓库的同名文件。
// 用户要求“变更”右键/手机长按使用会话同款右键菜单，独立预览仍保留仓库及暂存分区，不把多仓库同名文件替换成工作区文件预览。
// 同步核对：此处用 [repository, section, path] 三元组作为变更详情主键与请求守卫标识，隔离多仓库同名文件（列表菜单手势见 ReaderListViews.tsx）。
export function buildDiffTargetKey(target: { readonly repository?: string; readonly section?: ReaderDiffSection; readonly path?: string }): string {
  return JSON.stringify([normalizeReaderPath(target.repository), String(target.section ?? "unstaged"), normalizeReaderPath(target.path)]);
}

function sliceUtf8AtLineBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;

  // 先二分定位 UTF-16 截断上限，再回退到最后一个完整换行符，绝不撕裂代理对或半行代码
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    let safeMid = mid;
    if (safeMid > 0 && safeMid < text.length) {
      const prev = text.charCodeAt(safeMid - 1);
      const cur = text.charCodeAt(safeMid);
      if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) {
        safeMid -= 1;
      }
    }
    if (utf8ByteLength(text.slice(0, safeMid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let cut = low;
  if (cut > 0 && cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    const cur = text.charCodeAt(cut);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) {
      cut -= 1;
    }
  }
  const sliced = text.slice(0, cut);
  const lastNewline = sliced.lastIndexOf("\n");
  return lastNewline > 0 ? sliced.slice(0, lastNewline + 1) : sliced;
}

export interface GuardedDiffTextResult {
  readonly diffText: string;
  readonly truncated: boolean;
  readonly exceededLimit: boolean;
  readonly originalBytes: number;
  readonly noticeMessage: string | null;
}

/**
 * 守卫 4 MiB 文本差异上限（对齐 6072e9be6 changes-protocol.js:174 与 changes-views.js:548-549）：
 * - 超出 4 MiB 时在完整换行边界安全截断并强制标记 truncated=true；
 * - 统一产出截断提示或非截断说明文案，交由 Elves 侧变更详情页展示。
 */
export function guardDiffTextLimit(diffData: ReaderDiffContent | null | undefined, maxBytes = MAX_DIFF_TEXT_BYTES): GuardedDiffTextResult {
  const rawText = typeof diffData?.diffText === "string" ? diffData.diffText : "";
  const originalBytes = utf8ByteLength(rawText);
  const exceededLimit = originalBytes > maxBytes;
  const diffText = exceededLimit ? sliceUtf8AtLineBoundary(rawText, maxBytes) : rawText;
  const truncated = Boolean(diffData?.truncated || exceededLimit);
  const rawMessage = typeof diffData?.message === "string" && diffData.message.trim() ? diffData.message.trim() : null;

  let noticeMessage: string | null = null;
  if (truncated) {
    noticeMessage = rawMessage ?? (exceededLimit ? DIFF_TRUNCATED_LIMIT_MESSAGE : DIFF_TRUNCATED_DEFAULT_MESSAGE);
  } else if (rawMessage && (!diffData?.kind || diffData.kind === "text" || diffData.kind === "image")) {
    noticeMessage = rawMessage;
  }

  return {
    diffText,
    truncated,
    exceededLimit,
    originalBytes,
    noticeMessage,
  };
}

/**
 * 校验差异回包是否严格匹配当前激活变更标签（路径、暂存分区、仓库与可选工作树根），
 * 防止切换文件或工作树后陈旧回包误渲染到新目标视图。
 */
export function isDiffContentMatchingTab(
  tab: { readonly path: string; readonly section?: ReaderDiffSection; readonly repository?: string; readonly changesMeta?: { readonly root?: string } | null },
  diffData: ReaderDiffContent | null | undefined,
): boolean {
  if (!diffData) return false;
  if (normalizeReaderPath(diffData.path) !== normalizeReaderPath(tab.path)) return false;
  if (String(diffData.section || "unstaged") !== String(tab.section || "unstaged")) return false;
  if (normalizeReaderPath(diffData.repository) !== normalizeReaderPath(tab.repository)) return false;
  const expectedRoot = tab.changesMeta?.root?.trim();
  const incomingRoot = diffData.root?.trim();
  if (expectedRoot && incomingRoot && expectedRoot !== incomingRoot) return false;
  return true;
}

export interface DiffRequestTarget {
  readonly scopeKey: string;
  readonly fileKey: string;
  readonly workspaceRoot: string;
}

export interface DiffRequestToken {
  readonly epoch: number;
  readonly generation: number;
  readonly target: DiffRequestTarget;
  readonly signal: AbortSignal;
}

export interface DiffRequestGuard {
  begin: (target: DiffRequestTarget) => DiffRequestToken;
  isCurrent: (token: DiffRequestToken, incomingRoot?: string | null) => boolean;
  switchWorkspaceRoot: (nextRoot: string) => void;
  dispose: () => void;
  getState: () => { readonly epoch: number; readonly generation: number; readonly activeTarget: DiffRequestTarget | null; readonly disposed: boolean };
}

/**
 * 变更详情异步请求序列守卫（对齐 6072e9be6 changes-views.js:582-670）：
 * - 切换文件时递增 detailEpoch 并中止上一在途请求；
 * - 切换工作树（workspaceRoot 变化）时递增 generation 并中止旧工作树的在途请求；
 * - 即使底层请求未响应 AbortSignal 而迟到回包，isCurrent() 仍严格按 epoch/generation/fileKey/root 拦截丢弃过期结果。
 */
export function createDiffRequestGuard(): DiffRequestGuard {
  let epoch = 0;
  let generation = 0;
  let disposed = false;
  let activeTarget: DiffRequestTarget | null = null;
  let activeController: AbortController | null = null;

  const abortActive = () => {
    if (activeController && !activeController.signal.aborted) {
      activeController.abort();
    }
    activeController = null;
  };

  return {
    begin(target) {
      abortActive();
      if (activeTarget && activeTarget.workspaceRoot && target.workspaceRoot && activeTarget.workspaceRoot !== target.workspaceRoot) {
        generation += 1;
      }
      epoch += 1;
      const controller = new AbortController();
      activeController = controller;
      activeTarget = { ...target };
      return {
        epoch,
        generation,
        target: { ...target },
        signal: controller.signal,
      };
    },
    isCurrent(token, incomingRoot) {
      if (disposed || token.signal.aborted) return false;
      if (token.epoch !== epoch || token.generation !== generation) return false;
      if (!activeTarget) return false;
      if (activeTarget.scopeKey !== token.target.scopeKey || activeTarget.fileKey !== token.target.fileKey) return false;
      if (activeTarget.workspaceRoot !== token.target.workspaceRoot) return false;
      const trimmedIncomingRoot = typeof incomingRoot === "string" ? incomingRoot.trim() : "";
      if (trimmedIncomingRoot && activeTarget.workspaceRoot && trimmedIncomingRoot !== activeTarget.workspaceRoot) {
        return false;
      }
      return true;
    },
    switchWorkspaceRoot(nextRoot) {
      const normalizedNext = String(nextRoot || "").trim();
      if (activeTarget && activeTarget.workspaceRoot === normalizedNext) return;
      generation += 1;
      epoch += 1;
      abortActive();
      if (activeTarget) {
        activeTarget = { ...activeTarget, workspaceRoot: normalizedNext };
      }
    },
    dispose() {
      disposed = true;
      epoch += 1;
      generation += 1;
      abortActive();
      activeTarget = null;
    },
    getState() {
      return { epoch, generation, activeTarget, disposed };
    },
  };
}

/**
 * 读取指定作用域/项目的 Diff 自动换行偏好（对齐 6072e9be6 changes-views.js:44, 97-99 与 changes-protocol.js:215）：
 * 默认 false（横向滚动），按 scopeKey 独立记忆，切换不同项目互不串味。
 */
export function hasDiffWrapPreference(scopeKey: string): boolean {
  const key = String(scopeKey || "").trim();
  if (!key) return false;
  if (diffWrapPreferenceCache.has(key)) return true;
  try {
    const raw = globalThis.localStorage?.getItem(`${DIFF_WRAP_STORAGE_PREFIX}${key}`);
    if (raw === "true" || raw === "false") {
      diffWrapPreferenceCache.set(key, raw === "true");
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function readDiffWrapPreference(scopeKey: string): boolean {
  const key = String(scopeKey || "").trim();
  if (!key) return false;
  if (diffWrapPreferenceCache.has(key)) {
    return diffWrapPreferenceCache.get(key) === true;
  }
  try {
    const raw = globalThis.localStorage?.getItem(`${DIFF_WRAP_STORAGE_PREFIX}${key}`);
    if (raw === "true" || raw === "false") {
      const parsed = raw === "true";
      diffWrapPreferenceCache.set(key, parsed);
      return parsed;
    }
    return false;
  } catch {
    return false;
  }
}

export function writeDiffWrapPreference(scopeKey: string, wrap: boolean): void {
  const key = String(scopeKey || "").trim();
  if (!key) return;
  const normalized = wrap === true;
  diffWrapPreferenceCache.set(key, normalized);
  try {
    globalThis.localStorage?.setItem(`${DIFF_WRAP_STORAGE_PREFIX}${key}`, String(normalized));
  } catch {
    // 忽略无存储或隐私模式写入限制
  }
}

export function clearDiffWrapPreferences(): void {
  diffWrapPreferenceCache.clear();
}

const DIFF_SECTION_ORDER: ReadonlyArray<ReaderDiffSection> = ["staged", "unstaged", "untracked"];

const REPOSITORY_NAME_CONTROL_RE = /[\u0000-\u001f\u007f]/u;

// 按 v0.1.3 基线还原（UIP-0324 / UIP-0346 / UIP-0347）：对齐 session-files.js::workspaceBranchLabel，
// 支持后端返回的 unavailable、detachedHead 与非 Git 空分支语义，并保留旧测试 { detached, head } 兼容。
export function formatGitBranchLabel(git: ReaderGitBranchInfo | null | undefined): string {
  if (!git || typeof git !== "object") return "";
  if (git.unavailable === true) return "分支不可用";
  const branch = typeof git.branch === "string" ? git.branch.trim() : "";
  if (branch && branch.length <= 16384 && !REPOSITORY_NAME_CONTROL_RE.test(branch)) return branch;
  const detachedHead = typeof git.detachedHead === "string" ? git.detachedHead.trim() : "";
  if (detachedHead && /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu.test(detachedHead)) {
    return `分离 HEAD · ${detachedHead.slice(0, 8)}`;
  }
  const head = typeof git.head === "string" ? git.head.trim() : "";
  if (git.detached && head) return `detached@${head.slice(0, 7)}`;
  if (head) return head.slice(0, 7);
  if (git.branch === null && git.detachedHead === null) return "无 Git 分支";
  return "";
}

// 用户要求（2026-12-20）：去除多仓库全局截断/无仓库重复强提示（各仓库异常与截断由仓库内「分支不可用」/报错/「此仓库仅显示部分变更。」承载，无仓库由空态卡片承载），仅旧单仓库模式保留单行截断提示。
export function formatChangesSummaryLine(entries: ReadonlyArray<ReaderChangeEntry>, meta?: Omit<ReaderChangesPayload, "files"> | null): string {
  if (meta?.repositories) {
    return meta.repositories.length === 0 ? "" : `${meta.repositories.length} 个仓库 · ${entries.length} 项变更`;
  }
  if (meta?.truncated) return "变更较多，仅显示部分文件。";
  return entries.length > 0 ? `${entries.length} 项变更` : "当前项目没有未提交变更。";
}

/**
 * 解析文件树仓库目录行右侧显示的真实 Git 分支文案（对齐基线 6072e9be6 session-files.js:64-77）：
 * - 用户要求仓库行右侧显示该仓库的真实分支，不能用仓库名或外层项目分支兜底；分支缺失时显式显示“分支不可用”。
 */
export function resolveFileEntryRepositoryBranch(entry: Pick<ReaderFileEntry, "isDirectory" | "repository">): string | null {
  if (!entry.isDirectory) return null;
  const repo = entry.repository;
  if (!repo || typeof repo.name !== "string" || !repo.name || repo.name.length > 16384 || REPOSITORY_NAME_CONTROL_RE.test(repo.name)) {
    return null;
  }
  return formatGitBranchLabel(repo.git) || "分支不可用";
}

export function formatDiffSectionLabel(section: ReaderDiffSection): string {
  if (section === "staged") return "已暂存";
  if (section === "unstaged") return "未暂存";
  if (section === "untracked") return "未跟踪";
  return section;
}

export interface ChangesSectionGroup {
  readonly section: ReaderDiffSection;
  readonly label: string;
  readonly items: ReadonlyArray<ReaderChangeEntry>;
}

export interface ChangesRepositoryGroup {
  readonly key: string;
  readonly path: string;
  readonly root: string;
  readonly label: string;
  readonly git: ReaderGitBranchInfo | null;
  readonly branchLabel: string;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly truncated: boolean;
  readonly error: string | null;
  readonly sections: ReadonlyArray<ChangesSectionGroup>;
  readonly useRepoHeader: boolean;
}

/**
 * 将多仓库变更按仓库与暂存分区（staged / unstaged / untracked）两级分组：
 * - 汇总每个仓库的 Git 分支、变更条目数与增删行统计；
 * - 单根仓库且无错误时保持轻量单层展示，多仓库或子目录仓库自动展开独立折叠头。
 */
export function groupChangesByRepository(
  entries: ReadonlyArray<ReaderChangeEntry>,
  meta?: Omit<ReaderChangesPayload, "files"> | null,
  filterQuery = "",
): ReadonlyArray<ChangesRepositoryGroup> {
  // 按 6072e9be6 恢复（LP-0782）：旧位置 assets/harness/session-tools/changes-views.js:150-152，
  // 同时对 WSL/DrvFS 还原后的展示路径、oldPath 展示路径与原始路径执行不区分大小写匹配。
  const needle = filterQuery.trim().toLocaleLowerCase();
  const visible = needle
    ? entries.filter(item => {
        const displayedItemPath = displayWorkspacePath(item.repository ? `${item.repository}/${item.path}` : item.path);
        const displayedOldPath = item.oldPath ? displayWorkspacePath(item.oldPath) : "";
        const haystack = `${displayedItemPath} ${displayedOldPath} ${item.path} ${item.oldPath ?? ""} ${item.repository ?? ""}`.toLocaleLowerCase();
        return haystack.includes(needle);
      })
    : entries;

  const declaredRepos: ReadonlyArray<ReaderChangeRepository> =
    meta?.repositories && meta.repositories.length > 0
      ? meta.repositories
      : (() => {
          const inferred = new Map<string, ReaderChangeRepository>();
          for (const item of entries) {
            const repoPath = normalizeReaderPath(item.repository);
            if (!inferred.has(repoPath)) {
              inferred.set(repoPath, {
                path: repoPath,
                root: meta?.root ?? "",
                git: repoPath === "" ? (meta?.git ?? null) : null,
              });
            }
          }
          if (inferred.size === 0) {
            return [{ path: "", root: meta?.root ?? "", git: meta?.git ?? null }];
          }
          return [...inferred.values()];
        })();

  const groups: ChangesRepositoryGroup[] = [];
  for (const repo of declaredRepos) {
    const normalizedRepoPath = normalizeReaderPath(repo.path);
    const repoFiles = visible.filter(item => normalizeReaderPath(item.repository) === normalizedRepoPath);
    if (repoFiles.length === 0 && !repo.error) continue;
    // 按 6072e9be6 恢复（LP-0782）：旧位置 assets/harness/session-tools/changes-views.js:161，
    // 仅在多仓库、子目录仓库或存在仓库错误时展示仓库分组头，单根无错仓库不重复套一层折叠头。
    const useRepoHeader = Boolean(declaredRepos.length > 1 || normalizedRepoPath || repo.error);

    const bucket = new Map<string, ReaderChangeEntry[]>();
    let additions = 0;
    let deletions = 0;
    for (const item of repoFiles) {
      const secKey = String(item.section || "unstaged");
      const list = bucket.get(secKey) ?? [];
      list.push(item);
      bucket.set(secKey, list);
      if (typeof item.additions === "number" && Number.isFinite(item.additions)) additions += item.additions;
      if (typeof item.deletions === "number" && Number.isFinite(item.deletions)) deletions += item.deletions;
    }

    const orderedSections = [...DIFF_SECTION_ORDER.filter(sec => bucket.has(sec)), ...[...bucket.keys()].filter(sec => !DIFF_SECTION_ORDER.includes(sec))].map(
      section => ({
        section,
        label: formatDiffSectionLabel(section),
        items: bucket.get(section) ?? [],
      }),
    );

    // 按 v0.1.3 基线还原（UIP-0347）：对齐 session-tools.js:2443，兼容 Windows \\?\ 前缀与任意绝对路径，
    // 从真实目录名提取分组标题并经 displayWorkspaceName 还原保留字符，仅路径缺失时回退“当前仓库”。
    const normalizedRoot = normalizeReaderPath(repo.root);
    const rootSegments = (normalizedRoot || displayWorkspacePath(repo.root)).split(/[\\/]/).filter(Boolean);
    const label = displayWorkspaceName(repo.name || normalizedRepoPath || rootSegments[rootSegments.length - 1] || "") || "当前仓库";
    // 用户要求仓库行右侧显示该仓库的真实分支，不能用仓库名或外层项目分支兜底。
    const git = repo.git ?? (normalizedRepoPath === "" ? (meta?.git ?? null) : null);

    groups.push({
      key: `${normalizedRepoPath}\u0000${repo.root || ""}`,
      path: normalizedRepoPath,
      root: repo.root || "",
      label,
      git,
      branchLabel: formatGitBranchLabel(git),
      fileCount: repoFiles.length,
      additions,
      deletions,
      truncated: Boolean(repo.truncated),
      error: repo.error ?? null,
      sections: orderedSections,
      useRepoHeader,
    });
  }

  return groups;
}

/** 对齐 changes-protocol.js::missingChangeMessage，在变更项缺失或失效时返回友好原因提示 */
export function formatMissingChangeMessage(
  payload: Omit<ReaderChangesPayload, "files"> | ReaderChangesPayload | null | undefined,
  file: { repository?: string; path?: string } | null | undefined,
): string {
  if (!payload) return "未能核对变更列表，请刷新后重试。";
  const targetRepo = normalizeReaderPath(file?.repository);
  const repository = payload.repositories?.find(repo => normalizeReaderPath(repo.path) === targetRepo);
  if (repository?.error) return repository.error;
  if (repository?.truncated || (!repository && payload.truncated)) return "变更列表尚未完整读取，请刷新后重试。";
  if (payload.repositories && payload.repositories.length > 0 && !repository) return "所属仓库已不在当前工作目录中，请重新打开变更列表。";
  return "当前范围已无差异，文件可能已提交、撤销或移至其他暂存分区。";
}

export interface ChangesLruCacheOptions {
  readonly maxBytes?: number;
  readonly maxProjects?: number;
  readonly maxDetails?: number;
}

export interface ChangesLruCacheStats {
  readonly totalBytes: number;
  readonly maxBytes: number;
  readonly projectCount: number;
  readonly detailCount: number;
  readonly evictedCount: number;
}

export interface ChangesLruCache {
  setList: (projectKey: string, payload: ReaderChangesPayload) => void;
  getList: (projectKey: string) => ReaderChangesPayload | null;
  setDetail: (projectKey: string, detailKey: string, detail: ReaderDiffContent) => void;
  getDetail: (projectKey: string, detailKey: string) => ReaderDiffContent | null;
  pinActiveDetail: (projectKey: string | null, detailKey: string | null) => void;
  invalidateProject: (projectKey: string) => void;
  clearAll: () => void;
  getStats: () => ChangesLruCacheStats;
}

/**
 * 多仓库变更列表与 Diff 详情 16 MiB LRU 内存缓存：
 * - 对齐 changes-store.js::trimMemory：限制最多 5 个项目、20 条详情与 16 MiB 总字节上限；
 * - 淘汰时自动保护当前正在查看的 pinnedDetail 与其所属项目，避免阅读中途丢数据。
 */
export function createChangesLruCache(options: ChangesLruCacheOptions = {}): ChangesLruCache {
  const maxBytes = typeof options.maxBytes === "number" && options.maxBytes > 0 ? options.maxBytes : CHANGES_CACHE_MEMORY_LIMIT_BYTES;
  const maxProjects = typeof options.maxProjects === "number" && options.maxProjects > 0 ? options.maxProjects : CHANGES_CACHE_MAX_PROJECTS;
  const maxDetails = typeof options.maxDetails === "number" && options.maxDetails > 0 ? options.maxDetails : CHANGES_CACHE_MAX_DETAILS;

  interface CachedDetail {
    readonly key: string;
    readonly detail: ReaderDiffContent;
    readonly bytes: number;
    lastUsedAt: number;
  }
  interface CachedProject {
    readonly key: string;
    list: ReaderChangesPayload | null;
    listBytes: number;
    details: Map<string, CachedDetail>;
    lastUsedAt: number;
  }

  let seq = 0;
  let evictedCount = 0;
  let activeProjectKey: string | null = null;
  let activeDetailKey: string | null = null;
  const projects = new Map<string, CachedProject>();

  const touch = () => ++seq;

  const ensureProject = (projectKey: string): CachedProject => {
    let project = projects.get(projectKey);
    if (!project) {
      project = { key: projectKey, list: null, listBytes: 0, details: new Map(), lastUsedAt: touch() };
      projects.set(projectKey, project);
    } else {
      project.lastUsedAt = touch();
    }
    return project;
  };

  const computeTotals = () => {
    let totalBytes = 0;
    let detailCount = 0;
    for (const p of projects.values()) {
      totalBytes += p.listBytes;
      for (const d of p.details.values()) {
        totalBytes += d.bytes;
        detailCount += 1;
      }
    }
    return { totalBytes, detailCount };
  };

  const trim = () => {
    while (projects.size > maxProjects) {
      const victim = [...projects.values()].filter(p => p.key !== activeProjectKey).sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (!victim) break;
      evictedCount += 1 + victim.details.size;
      projects.delete(victim.key);
    }

    const allDetails = () => [...projects.values()].flatMap(p => [...p.details.values()].map(d => ({ project: p, entry: d })));
    let { totalBytes, detailCount } = computeTotals();
    if (detailCount > maxDetails || totalBytes > maxBytes) {
      const sortedDetails = allDetails().sort((a, b) => a.entry.lastUsedAt - b.entry.lastUsedAt);
      for (const item of sortedDetails) {
        if (detailCount <= maxDetails && totalBytes <= maxBytes) break;
        if (item.project.key === activeProjectKey && item.entry.key === activeDetailKey) continue;
        item.project.details.delete(item.entry.key);
        totalBytes -= item.entry.bytes;
        detailCount -= 1;
        evictedCount += 1;
      }
    }

    if (totalBytes > maxBytes) {
      const candidates = [...projects.values()].filter(p => p.key !== activeProjectKey).sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      for (const candidate of candidates) {
        if (totalBytes <= maxBytes) break;
        const pBytes = candidate.listBytes + [...candidate.details.values()].reduce((s, d) => s + d.bytes, 0);
        evictedCount += 1 + candidate.details.size;
        projects.delete(candidate.key);
        totalBytes -= pBytes;
      }
    }
  };

  return {
    setList(projectKey, payload) {
      const p = ensureProject(projectKey);
      p.list = payload;
      p.listBytes = estimateJsonByteSize(payload);
      p.lastUsedAt = touch();
      trim();
    },
    getList(projectKey) {
      const p = projects.get(projectKey);
      if (!p || !p.list) return null;
      p.lastUsedAt = touch();
      return p.list;
    },
    setDetail(projectKey, detailKey, detail) {
      const p = ensureProject(projectKey);
      p.details.set(detailKey, {
        key: detailKey,
        detail,
        bytes: estimateJsonByteSize(detail),
        lastUsedAt: touch(),
      });
      p.lastUsedAt = touch();
      trim();
    },
    getDetail(projectKey, detailKey) {
      const p = projects.get(projectKey);
      const entry = p?.details.get(detailKey);
      if (!p || !entry) return null;
      const now = touch();
      p.lastUsedAt = now;
      entry.lastUsedAt = now;
      return entry.detail;
    },
    pinActiveDetail(projectKey, detailKey) {
      activeProjectKey = projectKey;
      activeDetailKey = detailKey;
    },
    invalidateProject(projectKey) {
      projects.delete(projectKey);
    },
    clearAll() {
      projects.clear();
      activeProjectKey = null;
      activeDetailKey = null;
    },
    getStats() {
      const { totalBytes, detailCount } = computeTotals();
      return {
        totalBytes,
        maxBytes,
        projectCount: projects.size,
        detailCount,
        evictedCount,
      };
    },
  };
}

export interface SideSessionMenuSnapshot {
  readonly threadId: string;
  readonly subagents: ReadonlyArray<ReaderSubagentItem>;
  readonly completedSubagents: ReadonlyArray<ReaderSubagentItem>;
  readonly completedSubagentCount: number;
  readonly sideThreads: ReadonlyArray<ReaderSideSessionData>;
  readonly backgroundTasks?: ReadonlyArray<ReaderBackgroundTaskItem>;
  /** 按 6072e9be6 恢复（LP-0771）：兼容旧 Claude 宿主仅返回数量摘要字符串的只读非交互展示。 */
  readonly backgroundTasksSummary?: string | null;
  readonly subagentsComplete?: boolean;
  readonly subagentsLoading?: boolean;
  readonly subagentsStale?: boolean;
  readonly subagentsError?: string | null;
  readonly sideThreadsComplete?: boolean;
  readonly sideThreadsError?: string | null;
  readonly canCreateSideThread?: boolean;
  /** 按 6072e9be6 恢复（LP-0768）：无缓存时关联会话刷新失败在菜单底部展示「相关会话读取失败，请重新打开菜单」。 */
  readonly loadErrorMessage?: string | null;
  readonly loadedAtMs: number;
}

/**
 * 对齐 session-menu.js::applySnapshot 的快照降级合并规则：
 * - sideThreadsComplete === false 时保留上次明确为持久（ephemeral === false）的侧边会话行，不因失败快照清空关系；
 * - subagentsError 且返回空数组时，仅在旧快照实际有条目时保留旧快照与旧 loadedAtMs 并标记 subagentsStale=true。
 */
export function mergeSideSessionMenuSnapshot(previous: SideSessionMenuSnapshot | null | undefined, incoming: SideSessionMenuSnapshot): SideSessionMenuSnapshot {
  const effectivePrevious = previous?.loadErrorMessage ? null : previous;
  let nextSideThreads = incoming.sideThreads;
  if (incoming.sideThreadsComplete === false && effectivePrevious) {
    const existingIds = new Set(incoming.sideThreads.map(item => item.threadId));
    const preserved = effectivePrevious.sideThreads.filter(item => item.ephemeral === false && !existingIds.has(item.threadId));
    if (preserved.length > 0) {
      nextSideThreads = [...incoming.sideThreads, ...preserved];
    }
  }

  let nextSubagents = incoming.subagents;
  let nextCompleted = incoming.completedSubagents;
  let nextCompletedCount = incoming.completedSubagentCount;
  let nextStale = incoming.subagentsStale;
  let nextLoadedAtMs = incoming.loadedAtMs;

  if (
    incoming.subagentsError &&
    effectivePrevious &&
    (effectivePrevious.subagents.length > 0 || effectivePrevious.completedSubagentCount > 0) &&
    incoming.subagents.length === 0 &&
    incoming.completedSubagentCount === 0
  ) {
    nextSubagents = effectivePrevious.subagents;
    nextCompleted = effectivePrevious.completedSubagents;
    nextCompletedCount = effectivePrevious.completedSubagentCount;
    nextStale = true;
    nextLoadedAtMs = effectivePrevious.loadedAtMs;
  }

  return {
    ...incoming,
    sideThreads: nextSideThreads,
    subagents: nextSubagents,
    completedSubagents: nextCompleted,
    completedSubagentCount: nextCompletedCount,
    subagentsStale: nextStale,
    loadErrorMessage: incoming.loadErrorMessage ?? null,
    loadedAtMs: nextLoadedAtMs,
  };
}

/**
 * 按菜单归属主会话（ownerThreadId）过滤并保活快照，拦截子会话空快照串入或解除覆盖/同会话重连瞬态下的单帧清空（UI-007）：
 * - 未传 ownerThreadId（独立组件单测）时零干预原样透传；
 * - 传入 ownerThreadId 时自动拒收其他 threadId 的快照，并在同归属会话重连重验或退场露出首帧以 frozenSnapshot 无缝兜底。
 */
export function resolveOwnerScopedMenuSnapshots(params: {
  readonly ownerThreadId?: string | null;
  readonly snapshot?: SideSessionMenuSnapshot | null;
  readonly previousSnapshot?: SideSessionMenuSnapshot | null;
  readonly frozenSnapshot?: SideSessionMenuSnapshot | null;
}): {
  readonly snapshot: SideSessionMenuSnapshot | null;
  readonly previousSnapshot: SideSessionMenuSnapshot | null;
} {
  const owner = typeof params.ownerThreadId === "string" ? params.ownerThreadId.trim() : "";
  const matches = (snap: SideSessionMenuSnapshot | null | undefined): snap is SideSessionMenuSnapshot =>
    Boolean(snap && (!owner || !snap.threadId || snap.threadId === owner));
  const scopedSnapshot = matches(params.snapshot) ? params.snapshot : null;
  const scopedPrev = matches(params.previousSnapshot) ? params.previousSnapshot : null;
  const scopedFrozen = owner && matches(params.frozenSnapshot) ? params.frozenSnapshot : null;
  return {
    snapshot: scopedSnapshot,
    previousSnapshot: scopedPrev ?? scopedFrozen,
  };
}

const SUBAGENT_UNIX_SECONDS_LIMIT = 100_000_000_000;

function normalizeSubagentTimestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value < SUBAGENT_UNIX_SECONDS_LIMIT ? Math.round(value * 1000) : Math.round(value);
}

/**
 * 计算子智能体条目的最近执行毫秒时间戳（取 updatedAtMs / completedAtMs / startedAtMs 中的最大值）。
 * 用户要求（2026-12-17）：子智能体分组内统一按最近执行的倒序排列，与后端 service_history.rs 保持同一口径。
 */
export function resolveSubagentRecentExecutionMs(item: Pick<ReaderSubagentItem, "startedAtMs" | "updatedAtMs" | "completedAtMs">): number | null {
  let latest: number | null = null;
  for (const raw of [item.updatedAtMs, item.completedAtMs, item.startedAtMs]) {
    const ms = normalizeSubagentTimestampMs(raw);
    if (ms !== null && (latest === null || ms > latest)) latest = ms;
  }
  return latest;
}

/**
 * 将单个子智能体分组（执行中 / 已完成）内的条目按最近执行时间倒序排列：
 * 1. 最近执行时间戳（max(updatedAtMs, completedAtMs, startedAtMs)）降序，无时间戳排在末尾；
 * 2. 同时间按 startedAtMs 降序；
 * 3. 最后按 id 字典序升序兜底，保证刷新结果稳定不抖动且不原地修改入参。
 */
export function sortSubagentsByRecent<T extends ReaderSubagentItem>(items: readonly T[]): T[] {
  if (items.length <= 1) return [...items];
  return [...items].sort((a, b) => {
    const recencyA = resolveSubagentRecentExecutionMs(a);
    const recencyB = resolveSubagentRecentExecutionMs(b);
    if (recencyA !== recencyB) {
      if (recencyB === null) return -1;
      if (recencyA === null) return 1;
      return recencyB - recencyA;
    }
    const startA = normalizeSubagentTimestampMs(a.startedAtMs);
    const startB = normalizeSubagentTimestampMs(b.startedAtMs);
    if (startA !== startB) {
      if (startB === null) return -1;
      if (startA === null) return 1;
      return startB - startA;
    }
    const idA = a.id ?? "";
    const idB = b.id ?? "";
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

/** 计算运行中子智能体或后台任务的实时经过毫秒数 */
export function computeLiveElapsedMs(
  item: { elapsedMs?: number; startedAtMs?: number; completedAtMs?: number },
  nowMs: number,
  loadedAtMs: number,
): number | null {
  if (typeof item.completedAtMs === "number" && typeof item.startedAtMs === "number" && Number.isFinite(item.completedAtMs - item.startedAtMs)) {
    return Math.max(0, item.completedAtMs - item.startedAtMs);
  }
  if (typeof item.elapsedMs === "number" && Number.isFinite(item.elapsedMs)) {
    return Math.max(0, item.elapsedMs + Math.max(0, nowMs - loadedAtMs));
  }
  if (typeof item.startedAtMs === "number" && Number.isFinite(item.startedAtMs)) {
    return Math.max(0, nowMs - item.startedAtMs);
  }
  return null;
}

export function formatSubagentStatusText(
  item: ReaderSubagentItem,
  isCompleted: boolean,
  nowMs: number,
  loadedAtMs: number,
  options?: { readonly includeActivePrefix?: boolean },
): { tone: "info" | "success" | "warning" | "danger" | "neutral"; label: string; pulsing: boolean } {
  if (isCompleted) {
    if (item.outcome === "failed") return { tone: "danger", label: "执行失败", pulsing: false };
    if (item.outcome && ["interrupted", "cancelled", "canceled", "stopped"].includes(item.outcome)) {
      return { tone: "neutral", label: "已停止", pulsing: false };
    }
    return { tone: "success", label: "已完成", pulsing: false };
  }
  if (item.status === "unknown") return { tone: "neutral", label: "状态暂不可用", pulsing: false };
  const elapsed = computeLiveElapsedMs(item, nowMs, loadedAtMs);
  const dur = formatDurationCompact(elapsed ?? 0);
  if (item.status === "waiting") return { tone: "warning", label: `等待 · ${dur}`, pulsing: true };
  // 会话菜单基线（6072e9be6:assets/harness/session-menu.js:491）运行中子智能体仅显示纯耗时，子智能体列表页默认保留“执行中 · ”前缀。
  return { tone: "info", label: options?.includeActivePrefix === false ? dur : `执行中 · ${dur}`, pulsing: true };
}

const SESSION_STATE_TONE_MAP: Record<
  ReaderSessionDisplayState,
  { readonly label: string; readonly tone: "info" | "success" | "warning" | "danger" | "neutral" | "accent" }
> = {
  idle: { label: "空闲", tone: "neutral" },
  occupied: { label: "已被占用", tone: "warning" },
  waiting: { label: "等待中", tone: "warning" },
  approval: { label: "待审批", tone: "warning" },
  reply: { label: "待回复", tone: "info" },
  active: { label: "执行中", tone: "accent" },
  error: { label: "出错", tone: "danger" },
  background: { label: "后台任务", tone: "info" },
  scheduled: { label: "定时消息", tone: "info" },
  unread: { label: "有未读", tone: "accent" },
};

/**
 * 统一计算侧边会话九状态展示徽标（直接复用 assets/harness/session-status.js 单一真源）：
 * - 完整遵循「占用 > 审批 > 回复 > 等待 > 执行中 > 异常 > 未读 > 后台任务 > 定时 > 空闲」优先级，绝不篡改原始会话对象；
 * - 忽略恶意或非法外部图标，图标映射始终由 session-status.js 本地白名单决定；
 * - 兼顾仅传入合成 displayState 的轻量调用场景（与 displayStatus 互补）。
 */
export function resolveSideThreadStatusBadge(item: ReaderSideSessionData): {
  state: ReaderSessionDisplayState;
  label: string;
  icon: string | null;
  tone: "info" | "success" | "warning" | "danger" | "neutral" | "accent";
} {
  const normalizedInput =
    typeof item.scheduledMessageSummary === "string" && item.scheduledMessageSummary.trim()
      ? { ...item, scheduledMessageSummary: { count: 1, nextSendAtMs: Date.now() + 60_000 } }
      : item;
  const nativePresentation = sessionStatusPresentation(normalizedInput as unknown as Parameters<typeof sessionStatusPresentation>[0]);

  if (nativePresentation.state !== "idle" || item.displayStatus) {
    const state = nativePresentation.state as ReaderSessionDisplayState;
    const tone = SESSION_STATE_TONE_MAP[state]?.tone ?? "neutral";
    const label =
      item.displayLabel ||
      (state === "scheduled" && typeof item.scheduledMessageSummary === "string" && item.scheduledMessageSummary.trim()
        ? item.scheduledMessageSummary.trim()
        : nativePresentation.label);
    return { state, label, icon: nativePresentation.icon, tone };
  }

  const explicit = item.displayState;
  if (explicit && explicit !== "idle") {
    const fallback = SESSION_STATE_TONE_MAP[explicit];
    const projected = sessionStatusPresentation({ displayStatus: { state: explicit, label: item.displayLabel || fallback.label } });
    return {
      state: explicit,
      label: item.displayLabel || fallback.label,
      icon: projected.icon,
      tone: fallback.tone,
    };
  }

  return {
    state: "idle",
    label: item.displayLabel || nativePresentation.label,
    icon: nativePresentation.icon,
    tone: "neutral",
  };
}

// 按 6072e9be6 恢复（LP-0068）：旧位置 scripts/harness-ui-state/08-reconnect-side-drafts.case.mjs:4989-5020
// 同文档侧边面板执行判断沿用原生状态与等待判断，排队占位、pending 与等待审批/提问均不显示执行中。
export function isSideThreadNativeRunning(
  thread: Readonly<{ readonly status?: unknown; readonly sideThreadClosed?: boolean; readonly [key: string]: unknown }> | null | undefined,
  connected = true,
): boolean {
  if (!connected || !thread || thread.sideThreadClosed === true) return false;
  const rawStatus = thread.status as string | { readonly status?: string | { readonly type?: string }; readonly type?: string } | undefined;
  const nestedStatus = typeof rawStatus === "object" && rawStatus !== null ? (rawStatus.status ?? rawStatus) : rawStatus;
  const statusType = typeof nestedStatus === "string" ? nestedStatus : typeof nestedStatus === "object" && nestedStatus !== null ? nestedStatus.type : "";
  const attention = sessionAttentionState(thread as Parameters<typeof sessionAttentionState>[0]);
  return ["active", "inProgress", "running"].includes(String(statusType ?? "")) && attention !== "waiting";
}

// 按 6072e9be6 恢复（LP-0797）：旧位置 assets/harness/task-views.js:340-346；
// 初始子标签按有内容优先级自动选 output -> summary -> command -> output，且 summary 与 output 相同时不重复切到 summary。
export function resolveInitialTaskDetailSubTab(
  task: Pick<ReaderBackgroundTaskItem, "output" | "summary" | "command"> | null | undefined,
): "output" | "command" | "summary" {
  if (!task) return "output";
  if (typeof task.output === "string" && task.output.length > 0) return "output";
  if (typeof task.summary === "string" && task.summary.length > 0 && task.summary !== task.output) return "summary";
  if (typeof task.command === "string" && task.command.length > 0) return "command";
  return "output";
}

export * from "./readerInteractionModels";
