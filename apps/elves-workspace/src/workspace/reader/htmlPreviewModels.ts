import { normalizeReaderPath, normalizeScopeKey } from "./readerModels";
import type {
  HtmlPreviewLeaseRevokeHandler,
  HtmlPreviewLeaseRevokeReason,
  KeptAliveHtmlPreviewEntry,
  ReaderFileContent,
  ReaderHtmlPreviewContent,
  ReaderSessionState,
  ReaderTab,
  ReaderTabKind,
} from "./readerTypes";

/*
 * HTML 隔离预览纯模型与租约辅助（与 Markdown 共用同一个 file 标签页，通过 viewMode 原地切换）：
 * - HTML 扩展名、默认预览判定、HTTP 413 超限判定与安全隔离预览 URL 白名单；
 * - 跨会话 3 槽 LRU 活跃 HTML 预览保活集合计算；
 * - 预览租约描述符提取与去重撤销。
 */

/** 跨会话全局 HTML 预览保活 iframe 最大 LRU 槽位数，防止多会话长期停留造成内存与脚本堆积 */
export const HTML_PREVIEW_MAX_KEPT_ALIVE = 3;

/** HTML 独立隔离源预览体积上限（4 MiB）；超出后直接以大文本源码流滚动加载查看。 */
export const HTML_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;

/**
 * OPT-018 HTML 预览隔离沙盒属性：
 * - 纯内联 srcDoc 严格仅允许 allow-scripts（不透明 origin，绝不开放同源）；
 * - 经 isSafeHtmlPreviewUrl 校验通过的本机隔离预览子域（elves-preview-<40hex>.localhost）使用隔离源白名单，
 *   保障隔离子域内的相对 ES 模块、表单与 Canvas/fetch 正常可用且与主站严格跨源隔离。
 */
export const HTML_PREVIEW_SANDBOX = "allow-scripts" as const;
export const HTML_PREVIEW_ISOLATED_ORIGIN_SANDBOX = "allow-scripts allow-same-origin allow-forms" as const;

const HTML_EXTENSIONS = new Set([".html", ".htm", ".xhtml"]);
const ISOLATED_PREVIEW_HOST_RE = /^elves-preview-[0-9a-f]{40}\.localhost$/i;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

function htmlFileExtensionLower(filePath: string): string {
  const normalized = normalizeReaderPath(filePath);
  const slashIdx = normalized.lastIndexOf("/");
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0) return "";
  return base.slice(dotIdx).toLowerCase();
}

export function isHtmlFilePath(filePath: string): boolean {
  return HTML_EXTENSIONS.has(htmlFileExtensionLower(filePath));
}

/**
 * 用户要求（2026-12-20）：HTML 文件的「预览」与「源码」在同一个文件标签内原地切换，不再新开独立标签页。
 * 统一判断标签当前是否处于 HTML 隔离预览模式（兼容历史/测试显式构造的 kind === "html-preview" 快照）。
 */
export function isHtmlPreviewTab(
  tab: { readonly kind: ReaderTabKind; readonly path: string; readonly viewMode?: string; readonly fileData?: ReaderFileContent | null } | null | undefined,
): boolean {
  if (!tab) return false;
  if (tab.kind === "html-preview") return true;
  return tab.kind === "file" && tab.viewMode === "preview" && isHtmlFilePath(tab.fileData?.path || tab.path);
}

/**
 * 用户要求（2026-12-18 15:33，对齐 workspace-tools-and-side-sessions.md#内容查看）：
 * 所有入口打开 .html/.htm/.xhtml 文件时，只要当前端支持 HTML 隔离预览（本机桌面端 workspaceHtmlPreview=true）、
 * 未指定正整数行号且未显式请求源码模式（preferSource），一律默认进入独立隔离源 HTML 预览显示。
 */
export function shouldOpenHtmlAsPreview(
  filePath: string,
  options: { readonly allowHtmlPreview?: boolean; readonly line?: number | null; readonly preferSource?: boolean } = {},
): boolean {
  if (!options.allowHtmlPreview || options.preferSource) return false;
  if (typeof options.line === "number" && Number.isInteger(options.line) && options.line > 0) return false;
  return isHtmlFilePath(filePath);
}

/**
 * 判定 HTML 隔离预览租约错误是否为「超过 4 MiB」的 HTTP 413 响应（html_preview.rs:475）：
 * 仅依据结构化 status===413 判定，禁止匹配错误文本子串；命中的超大 HTML 自动无缝降级为分块源码视图。
 */
export function isOversizedHtmlPreviewError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { readonly status?: unknown }).status;
  return typeof status === "number" && status === 413;
}

/** 校验 HTML 预览 URL 仅允许受控本机隔离预览来源（http://elves-preview-<40hex>.localhost:<port>/preview/...，拒绝凭据/非法主机/协议） */
export function isSafeHtmlPreviewUrl(rawUrl: string | null | undefined): boolean {
  const raw = String(rawUrl ?? "");
  if (CONTROL_CHAR_RE.test(raw) || raw.includes("\\")) return false;
  const candidate = raw.trim();
  if (!candidate) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:") return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.port) return false;
    if (!ISOLATED_PREVIEW_HOST_RE.test(parsed.hostname)) return false;
    if (!parsed.pathname.startsWith("/preview/")) return false;
    return true;
  } catch {
    return false;
  }
}

export function extractLeaseDescriptor(preview: ReaderHtmlPreviewContent | null | undefined): { leaseId: string; previewUrl?: string } | null {
  if (!preview) return null;
  const leaseId = String(preview.leaseId ?? "").trim();
  const previewUrl = String(preview.previewUrl ?? "").trim() || undefined;
  if (!leaseId && !previewUrl) return null;
  return { leaseId, previewUrl };
}

export function revokeHtmlLeasesFromTabs(
  tabs: ReadonlyArray<ReaderTab>,
  handler: HtmlPreviewLeaseRevokeHandler | null,
  reason: HtmlPreviewLeaseRevokeReason,
): number {
  let count = 0;
  const seen = new Set<string>();
  for (const tab of tabs) {
    // HTML 预览与源码已统一到同一个 file 标签内；只要标签仍持有预览租约（不论 kind 为 file 或历史 html-preview）均须撤销。
    const desc = extractLeaseDescriptor(tab.htmlPreviewData);
    if (!desc) continue;
    const key = `${desc.leaseId}\u0000${desc.previewUrl ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    count += 1;
    if (handler) {
      try {
        handler(desc.leaseId, desc.previewUrl, reason);
      } catch {
        // 租约撤销回调异常不得阻断标签清理与授权重置流程
      }
    }
  }
  return count;
}

/** 收集全部会话中处于 HTML 预览模式的标签并按稳定创建序排列（供桌面隐藏保活层稳定挂载，不因 LRU 重排卸载 iframe）。 */
export function collectAllHtmlPreviewTabs(sessions: Readonly<Record<string, ReaderSessionState>>): ReadonlyArray<KeptAliveHtmlPreviewEntry> {
  const entries: KeptAliveHtmlPreviewEntry[] = [];
  for (const session of Object.values(sessions)) {
    for (const tab of session.tabs) {
      if (isHtmlPreviewTab(tab)) entries.push({ scopeKey: session.scopeKey, tab });
    }
  }
  entries.sort((a, b) => (a.tab.createdAt !== b.tab.createdAt ? a.tab.createdAt - b.tab.createdAt : a.tab.id.localeCompare(b.tab.id)));
  return entries;
}

/**
 * 收集全部已打开会话中处于 HTML 预览模式的标签，执行跨会话全局 LRU 槽位上限（默认 3 槽）淘汰最久未活跃项；
 * - 当传入 `activeScopeKey` 且该会话面板打开、当前激活标签处于 HTML 预览模式时，无条件优先保留该标签在槽位内，杜绝切回驱逐会话后白屏；
 * - 对保留槽位按稳定创建序输出，确保 WorkspaceReader 持久化挂载的 <iframe> 在切会话/切标签时不发生重排卸载。
 */
export function collectKeptAliveHtmlPreviewTabs(
  sessions: Readonly<Record<string, ReaderSessionState>>,
  options: { readonly maxKeptAlive?: number; readonly activeScopeKey?: string | null } = {},
): ReadonlyArray<KeptAliveHtmlPreviewEntry> {
  const entries: KeptAliveHtmlPreviewEntry[] = [];
  for (const session of Object.values(sessions)) {
    for (const tab of session.tabs) {
      if (isHtmlPreviewTab(tab)) {
        entries.push({ scopeKey: session.scopeKey, tab });
      }
    }
  }
  const rawLimit = options.maxKeptAlive;
  const maxKeptAlive = typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1 ? rawLimit : HTML_PREVIEW_MAX_KEPT_ALIVE;

  const activeScopeKey = normalizeScopeKey(options.activeScopeKey);
  const activeSession = activeScopeKey ? sessions[activeScopeKey] : undefined;
  const pinnedActiveTabId = activeSession?.open && activeSession.activeTabId ? activeSession.activeTabId : null;
  const pinnedEntry =
    pinnedActiveTabId && activeScopeKey ? (entries.find(entry => entry.scopeKey === activeScopeKey && entry.tab.id === pinnedActiveTabId) ?? null) : null;

  let retained: KeptAliveHtmlPreviewEntry[];
  if (entries.length > maxKeptAlive) {
    const compareByRecency = (a: KeptAliveHtmlPreviewEntry, b: KeptAliveHtmlPreviewEntry) => {
      if (b.tab.lastActiveAt !== a.tab.lastActiveAt) return b.tab.lastActiveAt - a.tab.lastActiveAt;
      if (b.tab.createdAt !== a.tab.createdAt) return b.tab.createdAt - a.tab.createdAt;
      return b.tab.id.localeCompare(a.tab.id);
    };
    if (pinnedEntry) {
      const others = entries.filter(entry => entry !== pinnedEntry).sort(compareByRecency);
      retained = [pinnedEntry, ...others.slice(0, Math.max(0, maxKeptAlive - 1))];
    } else {
      retained = [...entries].sort(compareByRecency).slice(0, maxKeptAlive);
    }
  } else {
    retained = entries;
  }

  retained.sort((a, b) => {
    if (a.tab.createdAt !== b.tab.createdAt) return a.tab.createdAt - b.tab.createdAt;
    return a.tab.id.localeCompare(b.tab.id);
  });
  return retained;
}
