import { type ComputeTarget, workerRuntime } from "../../workers/runtime/workerRuntime";
import type { IncrementalMarkdownSnapshot } from "./types";

/**
 * 已定态会话与 ≤32 KiB 文件 Markdown 解析快照 LRU 缓存（消除切回已打开会话、虚拟列表回滚与关签重开 MD 文件时的重复分词 + 净化开销）：
 * - 会话正文缓存非流式（!streaming）且不含未决隐式文件引用（无 data-pending-file-path）的终态快照；
 * - 文件预览（fileDocument: true）仅在同时含有效 documentTarget（有限整数 authEpoch + 非空 scopeKey）、非空 fileDocumentPath 且 text.length <= 32768 时开放缓存；
 * - 所有读写与统计入口统一先执行 syncAuthEpoch(workerRuntime.authEpoch)，切授权或测试重置时立即清空；
 * - 开启 verifyImplicitFileRefs 时强制绑定工作区级作用域（implicitFileRefCacheKey）与路径存在性失效代次（pathsEpoch），防止跨工作区串味。
 */
const MAX_SETTLED_MARKDOWN_SNAPSHOTS = 256;
const MAX_CACHED_MARKDOWN_TEXT_CHARS = 65_536;
const MAX_CACHED_FILE_DOCUMENT_CHARS = 32 * 1024;
const MAX_SETTLED_PATH_CACHE_TTL_MS = 300_000;
const PENDING_IMPLICIT_FILE_ATTR = "data-pending-file-path=";
const PATH_SCOPED_KEY_PREFIX = "p\u001D";
const NO_IMPLICIT_KEY_PREFIX = "n\u001D";
const FILE_DOCUMENT_KEY_PREFIX = "f\u001D";

export interface SettledMarkdownCacheStats {
  readonly entries: number;
  readonly maxEntries: number;
  readonly authEpoch: number;
  readonly pathsEpoch: number;
}

interface SettledSnapshotCacheEntry {
  readonly pathsEpoch: number | null;
  readonly at: number;
  readonly snapshot: IncrementalMarkdownSnapshot;
}

const settledSnapshotCache = new Map<string, SettledSnapshotCacheEntry>();
let settledMarkdownPathsEpoch = 0;
let settledMarkdownAuthEpoch = workerRuntime.authEpoch;

function syncAuthEpoch(epoch: number): void {
  if (epoch === settledMarkdownAuthEpoch) return;
  settledMarkdownAuthEpoch = epoch;
  settledSnapshotCache.clear();
}

/** 推进工作区路径存在性缓存代次（由 WorkspacePathsExistController.invalidate 联动调用，使含工作区文件判定的快照自动失效）。 */
export function bumpSettledMarkdownPathsEpoch(): number {
  syncAuthEpoch(workerRuntime.authEpoch);
  settledMarkdownPathsEpoch += 1;
  // 立即清理所有路径敏感旧代次条目，避免失效快照继续占用 256 容量 LRU 槽位（no-implicit 条目保留）。
  for (const [key, entry] of settledSnapshotCache) {
    if (entry.pathsEpoch !== null) {
      settledSnapshotCache.delete(key);
    }
  }
  return settledMarkdownPathsEpoch;
}

export function getSettledMarkdownPathsEpoch(): number {
  return settledMarkdownPathsEpoch;
}

export function clearSettledMarkdownSnapshots(): void {
  settledMarkdownAuthEpoch = workerRuntime.authEpoch;
  settledSnapshotCache.clear();
}

export function getSettledMarkdownCacheStats(): SettledMarkdownCacheStats {
  syncAuthEpoch(workerRuntime.authEpoch);
  return {
    entries: settledSnapshotCache.size,
    maxEntries: MAX_SETTLED_MARKDOWN_SNAPSHOTS,
    authEpoch: settledMarkdownAuthEpoch,
    pathsEpoch: settledMarkdownPathsEpoch,
  };
}

/** 检查快照内是否仍含尚未拿到工作区存在性真值的待探活节点（含待定节点的中间态严禁落入定态缓存）。 */
export function snapshotHasPendingImplicitFileRefs(snapshot: IncrementalMarkdownSnapshot): boolean {
  for (let i = 0; i < snapshot.blocks.length; i++) {
    const block = snapshot.blocks[i]!;
    if (block.kind === "html") {
      if (block.html.includes(PENDING_IMPLICIT_FILE_ATTR)) return true;
    } else if (block.kind === "table") {
      if (block.theadInnerHtml.includes(PENDING_IMPLICIT_FILE_ATTR)) return true;
      if (block.activeRow?.trInnerHtml.includes(PENDING_IMPLICIT_FILE_ATTR)) return true;
      for (let r = 0; r < block.committedRows.length; r++) {
        if (block.committedRows[r]!.trInnerHtml.includes(PENDING_IMPLICIT_FILE_ATTR)) return true;
      }
    }
  }
  return false;
}

export interface SettledMarkdownCacheKeyParams {
  readonly text: string;
  readonly streaming: boolean;
  readonly fileDocument: boolean;
  readonly configSignature: string;
  readonly verifyImplicitFileRefs: boolean;
  readonly implicitFileRefCacheKey?: string | null;
  readonly hasCustomSkillLinkOnText?: boolean;
  readonly fileDocumentPath?: string | null;
  readonly documentTarget?: Pick<ComputeTarget, "authEpoch" | "scopeKey"> | null;
}

/**
 * 计算定态 Markdown 快照缓存键；不满足安全复用边界时返回 null（例如流式中、缺省授权上下文的文件预览、超 32 KiB 大文档、workspaceCwd 尚未水合、或含动态闭包 SKILL.md 链接）。
 */
export function buildSettledMarkdownCacheKey(params: SettledMarkdownCacheKeyParams): string | null {
  const {
    text,
    streaming,
    fileDocument,
    configSignature,
    verifyImplicitFileRefs,
    implicitFileRefCacheKey,
    hasCustomSkillLinkOnText,
    fileDocumentPath,
    documentTarget,
  } = params;
  if (streaming || !text || hasCustomSkillLinkOnText) {
    return null;
  }
  if (fileDocument) {
    if (text.length > MAX_CACHED_FILE_DOCUMENT_CHARS) return null;
    const cleanFilePath = typeof fileDocumentPath === "string" ? fileDocumentPath.trim() : "";
    const validTargetAuth =
      documentTarget != null &&
      typeof documentTarget.authEpoch === "number" &&
      Number.isFinite(documentTarget.authEpoch) &&
      Number.isInteger(documentTarget.authEpoch);
    const cleanTargetScope = typeof documentTarget?.scopeKey === "string" ? documentTarget.scopeKey.trim() : "";
    if (!cleanFilePath || !validTargetAuth || !cleanTargetScope) {
      return null;
    }
    const fileIdentity = `${FILE_DOCUMENT_KEY_PREFIX}${documentTarget.authEpoch}\u001D${cleanTargetScope}\u001D${cleanFilePath}`;
    if (verifyImplicitFileRefs) {
      const cleanScope = typeof implicitFileRefCacheKey === "string" ? implicitFileRefCacheKey.trim() : "";
      if (!cleanScope) return null;
      return `${PATH_SCOPED_KEY_PREFIX}${settledMarkdownPathsEpoch}\u001D${fileIdentity}\u001D${cleanScope}\u001D${configSignature}\u001D${text}`;
    }
    return `${fileIdentity}\u001D${configSignature}\u001D${text}`;
  }
  if (text.length > MAX_CACHED_MARKDOWN_TEXT_CHARS) {
    return null;
  }
  if (verifyImplicitFileRefs) {
    const cleanScope = typeof implicitFileRefCacheKey === "string" ? implicitFileRefCacheKey.trim() : "";
    // 工作区目录尚未水合或单测传入匿名 resolveImplicitFileRef 闭包时跳过定态快照缓存，防止跨用例或水合前后串用。
    if (!cleanScope) return null;
    return `${PATH_SCOPED_KEY_PREFIX}${settledMarkdownPathsEpoch}\u001D${cleanScope}\u001D${configSignature}\u001D${text}`;
  }
  return `${NO_IMPLICIT_KEY_PREFIX}${configSignature}\u001D${text}`;
}

export function peekSettledMarkdownSnapshot(cacheKey: string | null): IncrementalMarkdownSnapshot | null {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (!cacheKey) return null;
  const hit = settledSnapshotCache.get(cacheKey);
  if (!hit) return null;
  if (hit.pathsEpoch !== null && (hit.pathsEpoch !== settledMarkdownPathsEpoch || Date.now() - hit.at > MAX_SETTLED_PATH_CACHE_TTL_MS)) {
    settledSnapshotCache.delete(cacheKey);
    return null;
  }
  // 命中后刷新 LRU 顺序，确保活跃会话反复来回切换时视口消息常驻缓存。
  settledSnapshotCache.delete(cacheKey);
  settledSnapshotCache.set(cacheKey, hit);
  return hit.snapshot;
}

export function storeSettledMarkdownSnapshot(cacheKey: string | null, snapshot: IncrementalMarkdownSnapshot): void {
  syncAuthEpoch(workerRuntime.authEpoch);
  if (!cacheKey || snapshot.streaming || snapshotHasPendingImplicitFileRefs(snapshot)) {
    return;
  }
  const pathsEpoch = cacheKey.startsWith(PATH_SCOPED_KEY_PREFIX) ? settledMarkdownPathsEpoch : null;
  if (settledSnapshotCache.has(cacheKey)) {
    settledSnapshotCache.delete(cacheKey);
  }
  settledSnapshotCache.set(cacheKey, { pathsEpoch, at: Date.now(), snapshot });
  while (settledSnapshotCache.size > MAX_SETTLED_MARKDOWN_SNAPSHOTS) {
    const oldestKey = settledSnapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    settledSnapshotCache.delete(oldestKey);
  }
}
