import { useCallback, useEffect, useRef } from "react";
import {
  buildWorkspaceTargetMenuDescriptors,
  inferWorkspaceTargetFallbackCapabilities,
  utf8ByteLength,
} from "../../../../assets/harness/core/object-capabilities.js";
import { normalizeWorkspaceRelativePath, resolveActionableFileReference } from "../../../../assets/harness/file-reference.js";
import { openAndroidBrowser } from "../../../../assets/harness/platform.js";
import { type DeferredLocalFileMenuHost, type LocalFileMenuOption, registerDeferredLocalFileMenuDriver } from "../engines/markdown/markdown";
import { bumpSettledMarkdownPathsEpoch } from "../engines/markdown/settledSnapshotCache";
import { stageNextLayoutMotionTarget } from "../engines/panel/layoutMotionTarget";
import { relatedSessionView } from "../protocol/session/related-state";
import type { ReaderController, ReaderTargetIdentity } from "./runtime/readerController";
import type { RuntimeTransport } from "./runtime/runtimeTransport";
import { FILE_MENU_CAPABILITY_CACHE_TTL_MS, OPEN_IN_SUBMENU_WIDTH, type OpenInTargetItem } from "./shell/openInModel";
import { renderOpenInTargetIcon } from "./shell/WorkspaceHeaderControls";

export const FILE_MENU_CAPABILITY_WAIT_MS = 180;
const FILE_MENU_CAPABILITY_CACHE_MAX = 128;
const OWNER_WORKSPACE_ROOT_CACHE_MAX = 32;
// 用户要求右键菜单的「打开方式」二级菜单提前加载、点击即可直接显示：
// 顶部 Open in 与右键「打开方式」共享按完整上下文键（授权范围/会话或项目/连接代次/目录/实例/文件路径）隔离的 30 秒短缓存，
// 供父菜单刚打开且后台预加载尚在途中时零闪现渲染，预加载返回与点击启动前复核仍始终请求服务端真实结果。（LP-0263 按 6072e9be6 恢复）
const OPEN_IN_SUBMENU_CACHE_TTL_MS = 30_000;
const OPEN_IN_SUBMENU_CACHE_MAX = 64;
const OPEN_IN_TEXT_EDITORS_CACHE_MAX = 32;
// 正文隐式文件引用工作区级批量存在性探测缓存：与服务端 workspace/changed 事件及断连/换授权实时失效联动，
// 保留 5 分钟兜底 TTL（最多 512 项，单批上限 64 条且受 192 KiB 字节预算约束），消除同工作区切回已打开会话时的两层跳变重探。
const FILE_PATHS_EXIST_CACHE_TTL_MS = 300_000;
const FILE_PATHS_EXIST_CACHE_MAX = 512;
const FILE_PATHS_EXIST_BATCH_LIMIT = 64;
const FILE_PATHS_EXIST_MAX_PATH_BYTES = 16 * 1024;
const FILE_PATHS_EXIST_MAX_BATCH_BYTES = 192 * 1024;

export interface LocalFileCapabilitySnapshot {
  readonly exists: boolean;
  readonly kind: "file" | "directory" | null;
  readonly outsideWorkspace: boolean | null;
  readonly workspaceRelativePath: string;
  readonly canPreview: boolean;
  readonly canOpenBrowserDesktop: boolean;
  readonly canOpenBrowserAndroid: boolean;
  readonly canReveal: boolean;
  readonly canOpenIn: boolean;
  readonly openInCategory?: "text" | "nonText" | "none";
  readonly size?: number | null;
}

export interface UseLocalFileContextMenuParams {
  readonly scopeKey: string | null;
  readonly authEpoch: number;
  readonly readerIdentity: ReaderTargetIdentity;
  readonly workspaceCwd: string;
  readonly workspaceLinuxCwd?: string | null;
  readonly wslDistribution?: string | null;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly workspaceOpenIn: boolean;
  readonly workspaceFileCapabilities?: boolean;
  readonly workspacePathsExist?: boolean;
  readonly explorerIconFallback?: string | null;
  readonly readOnly: boolean;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly sourceProjectId?: string | null;
  readonly parentThreadId?: string | null;
  readonly viewKind?: string | null;
  readonly skipGlobalOpenListener?: boolean;
  readonly transport: RuntimeTransport;
  readonly reader: ReaderController;
  readonly onOpenFile: (path: string, line?: number | null) => void;
  readonly onOpenIndependentWindow?: (path: string, line?: number | null) => void;
  readonly onQuoteFileMention: (path: string, isDir: boolean, sourceProjectId?: string) => void;
  readonly onCopyText: (value: string) => void;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}

export interface LocalFileTriggerLike {
  readonly dataset?: { readonly fileMentionDir?: string };
  readonly getAttribute?: (name: string) => string | null;
}

function isTriggerDirectoryHint(triggerNode: LocalFileTriggerLike | null | undefined): boolean {
  if (!triggerNode) return false;
  return triggerNode.dataset?.fileMentionDir === "true" || triggerNode.getAttribute?.("data-file-mention-dir") === "true";
}

// UI-050（4.1-3）：左键直开或右键菜单点击「打开文件」通过归属校验后同步登记触发芯片，供首次推开右侧面板时优先垂直锚定被点击芯片。
function maybeStageFileOpenMotionTrigger(triggerNode: LocalFileTriggerLike | null | undefined): void {
  if (!triggerNode) return;
  const candidate = triggerNode as unknown as HTMLElement;
  if ((typeof HTMLElement !== "undefined" && triggerNode instanceof HTMLElement) || typeof candidate.getBoundingClientRect === "function") {
    stageNextLayoutMotionTarget(candidate);
  }
}

function stripExtendedPathPrefix(value: string | null | undefined): string {
  const text = String(value ?? "").trim();
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/iu.test(text)) return `\\\\${text.slice(8)}`;
  return text.replace(/^(?:\\\\\?\\|\/\/\?\/)/u, "");
}

function isAbsoluteFilePath(value: string): boolean {
  const normalized = String(value || "").replaceAll("\\", "/");
  return normalized.startsWith("/") || /^[a-z]:\//iu.test(normalized);
}

function cleanRelativeSegments(value: string): string {
  const parts = String(value || "")
    .replaceAll("\\", "/")
    .split("/");
  const clean: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return "";
    clean.push(part);
  }
  return clean.join("/");
}

function joinBaseAndRelative(baseDir: string, relativePath: string): string {
  const rawBase = stripExtendedPathPrefix(baseDir);
  if (!rawBase) return relativePath;
  // Windows 本机路径与 WSL UNC 在嵌套子仓库下可能混含 `/` 与 `\`，统一归一为反斜杠避免复制路径格式错乱。（LP-0297 按 6072e9be6 恢复）
  const preferBackslash = rawBase.includes("\\");
  const separator = preferBackslash ? "\\" : "/";
  const normalizedBase = preferBackslash ? rawBase.replaceAll("/", "\\") : rawBase;
  const trimmedBase = normalizedBase.replace(/[\\/]+$/u, "");
  const suffix = preferBackslash ? relativePath.replaceAll("/", "\\") : relativePath;
  if (suffix) return `${trimmedBase}${separator}${suffix}`;
  if (/^[a-z]:$/iu.test(trimmedBase)) return `${trimmedBase}${separator}`;
  return trimmedBase || normalizedBase;
}

function relativeFromAbsolute(absolutePath: string, baseDir: string): string {
  const cleanAbs = stripExtendedPathPrefix(absolutePath).replaceAll("\\", "/");
  const normalizedBase = stripExtendedPathPrefix(baseDir).replaceAll("\\", "/");
  // 保留根目录 "/" 与盘符根目录 "X:/" 的尾斜杠，确保工作目录位于根目录时仍可正确提取相对路径。（LP-0297 按 6072e9be6 恢复）
  const cleanBase = /^\/+$/u.test(normalizedBase)
    ? "/"
    : /^[a-z]:\/+$/iu.test(normalizedBase)
      ? `${normalizedBase.slice(0, 2)}/`
      : normalizedBase.replace(/\/+$/u, "");
  if (!cleanAbs || !cleanBase || !isAbsoluteFilePath(cleanAbs) || !isAbsoluteFilePath(cleanBase)) return "";
  const windowsStyle = /^[a-z]:\//iu.test(cleanBase) || cleanBase.startsWith("//");
  const absCmp = windowsStyle ? cleanAbs.toLowerCase() : cleanAbs;
  const baseCmp = windowsStyle ? cleanBase.toLowerCase() : cleanBase;
  const prefix = baseCmp.endsWith("/") ? baseCmp : `${baseCmp}/`;
  if (!absCmp.startsWith(prefix)) return "";
  return cleanRelativeSegments(cleanAbs.slice(prefix.length));
}

// 按 6072e9be6 恢复（LP-0297）：旧位置 assets/harness/features/local-files.js:588-609；
// 展开 WSL UNC ↔ Linux 路径与 Windows 盘符 ↔ /mnt/<drive> 路径，保证兜底首帧即可算出工作区相对路径。
export function expandWorkspaceBaseDirs(
  meta: {
    readonly cwd?: string | null;
    readonly linuxCwd?: string | null;
    readonly wslDistribution?: string | null;
    readonly knownRoot?: string | null;
  } | null,
): string[] {
  if (!meta) return [];
  const wslUncCwd =
    meta.wslDistribution && typeof meta.linuxCwd === "string" && meta.linuxCwd.startsWith("/") ? `//wsl.localhost/${meta.wslDistribution}${meta.linuxCwd}` : "";
  const seeds = [meta.knownRoot, meta.cwd, meta.linuxCwd, wslUncCwd].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  const expanded: string[] = [];
  const pushUnique = (dir: string) => {
    const clean = stripExtendedPathPrefix(dir);
    if (clean && !expanded.includes(clean)) expanded.push(clean);
  };
  for (const seed of seeds) {
    pushUnique(seed);
    const slash = stripExtendedPathPrefix(seed).replaceAll("\\", "/");
    const wslMatch = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)$/iu.exec(slash);
    if (wslMatch?.[1]) pushUnique(wslMatch[1]);
    const winDrive = /^([a-z]):\/(.*)$/iu.exec(slash);
    if (winDrive?.[1] && winDrive[2] !== undefined) pushUnique(`/mnt/${winDrive[1].toLowerCase()}/${winDrive[2]}`);
    const mntDrive = /^\/mnt\/([a-z])\/(.*)$/u.exec(slash);
    if (mntDrive?.[1] && mntDrive[2] !== undefined) pushUnique(`${mntDrive[1].toUpperCase()}:/${mntDrive[2]}`);
  }
  return expanded;
}

// 按 6072e9be6 恢复（LP-0297）：旧位置 assets/harness/features/local-files.js:141-171；
export function resolveFileCopyPaths(
  rawPath: string,
  {
    baseDirs = [],
    workspaceRelative = false,
    repository = "",
    repositoryRoot = "",
  }: {
    readonly baseDirs?: readonly string[] | string;
    readonly workspaceRelative?: boolean;
    readonly repository?: string;
    readonly repositoryRoot?: string;
  } = {},
): { readonly fullPath: string; readonly relativePath: string } {
  const cleanedPath = stripExtendedPathPrefix(rawPath);
  if (!cleanedPath) return { fullPath: "", relativePath: "" };
  const dirs = (Array.isArray(baseDirs) ? baseDirs : [baseDirs]).map(stripExtendedPathPrefix).filter(Boolean);
  if (workspaceRelative) {
    const cleanFile = cleanRelativeSegments(cleanedPath);
    const cleanRepo = repository ? cleanRelativeSegments(repository) : "";
    const relativePath = cleanRepo && cleanFile ? `${cleanRepo}/${cleanFile}` : cleanFile;
    const cleanRepoRoot = stripExtendedPathPrefix(repositoryRoot);
    const fullPath =
      cleanRepoRoot && cleanFile
        ? joinBaseAndRelative(cleanRepoRoot, cleanFile)
        : dirs[0] && relativePath
          ? joinBaseAndRelative(dirs[0], relativePath)
          : relativePath || cleanedPath;
    return { fullPath, relativePath };
  }
  if (!isAbsoluteFilePath(cleanedPath)) {
    const relativePath = cleanRelativeSegments(cleanedPath);
    const fullPath = dirs[0] && relativePath ? joinBaseAndRelative(dirs[0], relativePath) : relativePath || cleanedPath;
    return { fullPath, relativePath };
  }
  let relativePath = "";
  for (const dir of dirs) {
    const candidate = relativeFromAbsolute(cleanedPath, dir);
    if (candidate) {
      relativePath = candidate;
      break;
    }
  }
  return { fullPath: cleanedPath, relativePath };
}

function resolveCopyPaths(
  rawPath: string,
  workspaceCwd: string,
  extra?: { readonly linuxCwd?: string | null; readonly wslDistribution?: string | null; readonly knownRoot?: string | null },
): { readonly fullPath: string; readonly relativePath: string } {
  const baseDirs = expandWorkspaceBaseDirs({
    cwd: workspaceCwd,
    linuxCwd: extra?.linuxCwd,
    wslDistribution: extra?.wslDistribution,
    knownRoot: extra?.knownRoot,
  });
  return resolveFileCopyPaths(rawPath, { baseDirs, workspaceRelative: false });
}

function hasDesktopPreviewBridge(method: "openPreview" | "open" = "openPreview"): boolean {
  if (typeof window === "undefined") return false;
  const g = window as unknown as { __ELVES_CLIENT__?: Record<string, unknown>; __TAURI__?: { core?: { invoke?: unknown } } };
  // 对齐 6072e9be6 platform.js:232-236：独立窗口桥接必须同时具备 Tauri 原生 invoke 与 __ELVES_CLIENT__[method]。
  return typeof g.__TAURI__?.core?.invoke === "function" && typeof g.__ELVES_CLIENT__?.[method] === "function";
}

function isWideDesktopViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(min-width: 761px)").matches;
}

// 用户要求仅 Elves 本机桌面客户端宽屏（>760px）显示“独立窗口打开”；远程 PC、手机、PWA 与 Android 均不展示此项。
// 会话行与文件／变更菜单都只接受已获服务端确认的本机工作区，不以浏览器弹窗代替原生窗口。（LP-0608 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0608）：旧位置 assets/harness/features/local-files.js:173-177
export function independentWindowAvailable(
  params: { readonly isDesktopClient: boolean; readonly method?: "openPreview" | "open" } | "openPreview" | "open" = "openPreview",
): boolean {
  if (typeof params === "string") {
    return hasDesktopPreviewBridge(params) && isWideDesktopViewport();
  }
  return params.isDesktopClient === true && hasDesktopPreviewBridge(params.method ?? "openPreview") && isWideDesktopViewport();
}

// 用户要求（UI-005）：会话正文、文件列表与变更列表右键菜单按真实文件能力隐藏不适用项（不再置灰占位），
// 保持菜单顺序不变，且复制区上方所有打开项都隐藏时不留悬空分隔线；优先采用后端 /api/workspace/file-capabilities
// 实测结果，本地兜底能力推断（含 ICO 光栅图片支持与各端尺寸/格式白名单）已统一收口至 core/object-capabilities.js。（LP-0304 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0304）：旧位置 assets/harness/features/local-files.js:194-205
export function inferFallbackFileMenuCapabilities({
  path = "",
  kind = "file",
  status = "",
  size = null,
}: {
  readonly path?: string;
  readonly kind?: "file" | "directory" | "change";
  readonly status?: string;
  readonly size?: number | null;
} = {}) {
  const inferred = inferWorkspaceTargetFallbackCapabilities({ path, kind, status, size });
  return {
    exists: inferred.exists,
    canPreview: inferred.canPreview,
    canOpenBrowserDesktop: inferred.canOpenBrowserDesktop,
    canOpenBrowserAndroid: inferred.canOpenBrowserAndroid,
    canReveal: inferred.canReveal,
    canOpenIn: inferred.canOpenIn,
    openInCategory: inferred.openInCategory,
  };
}

function normalizeCapabilityResponse(raw: unknown): LocalFileCapabilitySnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.ok !== true || typeof r.exists !== "boolean" || typeof r.canPreview !== "boolean") return null;
  const openInCategory =
    r.openInCategory === "text" || r.openInCategory === "nonText" || r.openInCategory === "none" ? r.openInCategory : r.exists ? "nonText" : "none";
  return {
    exists: r.exists,
    kind: r.kind === "directory" ? "directory" : r.kind === "file" ? "file" : null,
    outsideWorkspace: typeof r.outsideWorkspace === "boolean" ? r.outsideWorkspace : null,
    workspaceRelativePath: typeof r.workspaceRelativePath === "string" ? r.workspaceRelativePath.trim() : "",
    canPreview: r.canPreview,
    canOpenBrowserDesktop: r.canOpenBrowserDesktop === true,
    canOpenBrowserAndroid: r.canOpenBrowserAndroid === true,
    canReveal: r.canReveal === true,
    canOpenIn: r.canOpenIn === true,
    openInCategory,
    size: typeof r.size === "number" && Number.isFinite(r.size) ? r.size : null,
  };
}

// 按 6072e9be6 恢复（LP-0411）：旧位置 assets/harness/features/local-files.js:24-42；
// Android 内置浏览器经 /api/workspace/view/<threadId>/<path> 打开本地文件，保留 Linux/WSL 前导斜杠并拒绝 .. 越界。
export function buildLocalFileBrowserUrl(path: string, threadId: string | null | undefined, baseHref?: string): string {
  const cleanThreadId = typeof threadId === "string" ? threadId.trim() : "";
  if (!cleanThreadId || typeof path !== "string" || !path.trim()) {
    throw new Error("当前会话没有可用的工作区文件");
  }
  const normalized = path.trim().replaceAll("\\", "/");
  // 正文菜单支持 ./README.md；去掉当前目录段后继续保留对上级目录越界的拒绝。
  const segments = normalized.split("/").filter(segment => segment && segment !== ".");
  if (!segments.length || segments.some(segment => segment === "..")) {
    throw new Error("文件路径无效");
  }
  const resolvedBase = baseHref || (typeof location !== "undefined" && location?.href ? location.href : "http://127.0.0.1/");
  const url = new URL(resolvedBase);
  // Linux/WSL 绝对路径的前导斜杠也须保留在路由参数中；否则 /home/... 会被当成项目内相对路径。
  const absolutePrefix = normalized.startsWith("//") ? "%2F%2F" : normalized.startsWith("/") && !/^\/[a-z]:\//i.test(normalized) ? "%2F" : "";
  url.pathname = `/api/workspace/view/${encodeURIComponent(cleanThreadId)}/${absolutePrefix + segments.map(segment => encodeURIComponent(segment)).join("/")}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

export interface RelatedSessionViewLike {
  readonly kind?: string | null;
  readonly openedFromThreadId?: string | null;
  readonly parentThreadId?: string | null;
}

// 按 6072e9be6 恢复（LP-0298）：旧位置 assets/harness/features/local-files.js:20-23；
// 侧边会话浏览本地文件优先使用原项目/父会话身份（openedFromThreadId / parentThreadId），新建会话阶段返回 null。
export function resolveEffectiveFileBrowserThreadId(params: {
  readonly creating?: boolean;
  readonly selectedThreadId?: string | null;
  readonly viewKind?: string | null;
  readonly parentThreadId?: string | null;
  readonly relatedView?: RelatedSessionViewLike | null;
}): string | null {
  if (params.creating) return null;
  const explicitParent =
    params.viewKind === "side" && typeof params.parentThreadId === "string" && params.parentThreadId.trim() ? params.parentThreadId.trim() : null;
  const liveRelated: RelatedSessionViewLike | null =
    params.relatedView !== undefined ? params.relatedView : typeof relatedSessionView !== "undefined" ? relatedSessionView : null;
  const relatedParent =
    liveRelated?.kind === "side"
      ? (typeof liveRelated.openedFromThreadId === "string" && liveRelated.openedFromThreadId.trim()) ||
        (typeof liveRelated.parentThreadId === "string" && liveRelated.parentThreadId.trim()) ||
        null
      : null;
  const selected = typeof params.selectedThreadId === "string" && params.selectedThreadId.trim() ? params.selectedThreadId.trim() : null;
  return explicitParent || relatedParent || selected;
}

// 用户要求仅 Android 使用内置浏览器，其他端通过已授权服务调用系统默认浏览器打开原文件；
// 不能因窗口变窄或来自侧边会话而改用网页预览、新窗口或文件的默认编辑器。（LP-0411 / LP-0298 按 6072e9be6 恢复）
export async function openLocalFileInBrowser(params: {
  readonly path: string;
  readonly isAndroidContainer: boolean;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly creating?: boolean;
  readonly selectedThreadId?: string | null;
  readonly viewKind?: string | null;
  readonly parentThreadId?: string | null;
  readonly relatedView?: RelatedSessionViewLike | null;
  readonly capabilities?: Partial<LocalFileCapabilitySnapshot> | null;
  readonly request?: (endpoint: string, init: { method: "POST"; body: Record<string, unknown> }) => Promise<unknown>;
  readonly openAndroidBrowser?: (url: string, options?: { threadId?: string }) => Promise<void>;
  readonly baseHref?: string;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): Promise<void> {
  const {
    path,
    isAndroidContainer,
    threadId = null,
    projectId = null,
    creating = false,
    selectedThreadId = null,
    viewKind = null,
    parentThreadId = null,
    relatedView,
    capabilities = null,
    request,
    openAndroidBrowser: openAndroidBrowserImpl = openAndroidBrowser,
    baseHref,
    onNotice,
  } = params;
  try {
    const cleanExplicitThreadId = typeof threadId === "string" && threadId.trim() ? threadId.trim() : null;
    const cleanProjectId = !cleanExplicitThreadId && typeof projectId === "string" && projectId.trim() ? projectId.trim() : null;
    const resolvedThreadId =
      cleanExplicitThreadId ||
      (!cleanProjectId
        ? resolveEffectiveFileBrowserThreadId({
            creating,
            selectedThreadId,
            viewKind,
            parentThreadId,
            relatedView,
          })
        : null);
    if (!isAndroidContainer) {
      if ((!resolvedThreadId && !cleanProjectId) || typeof path !== "string" || !path.trim()) {
        throw new Error("当前会话没有可用的工作区文件");
      }
      const body = resolvedThreadId ? { threadId: resolvedThreadId, path } : { projectId: cleanProjectId, path };
      if (!request) throw new Error("无法在浏览器中打开文件");
      await request("/api/workspace/open-browser", { method: "POST", body });
      return;
    }
    const androidThreadId =
      resolvedThreadId ||
      resolveEffectiveFileBrowserThreadId({
        creating,
        selectedThreadId,
        viewKind,
        parentThreadId,
        relatedView,
      });
    // Android 内置浏览器：同会话目标优先传工作区相对路径；跨项目（cleanProjectId 非空回退到当前会话路由）传绝对路径以便后端跨项目安全匹配。
    const crossProjectFallback = !resolvedThreadId && Boolean(cleanProjectId);
    const rawCapAbs =
      typeof (capabilities as { readonly absolutePath?: unknown } | null)?.absolutePath === "string"
        ? (capabilities as { readonly absolutePath: string }).absolutePath.trim()
        : "";
    const browserTarget = crossProjectFallback
      ? rawCapAbs || path
      : capabilities?.outsideWorkspace !== true && typeof capabilities?.workspaceRelativePath === "string" && capabilities.workspaceRelativePath.trim()
        ? capabilities.workspaceRelativePath.trim()
        : path;
    const url = buildLocalFileBrowserUrl(browserTarget, androidThreadId, baseHref);
    // 按 6072e9be6 恢复（LP-0608 / LP-0250 / LP-0757）：旧位置 assets/harness/features/local-files.js:54-57；
    // Android 同步携带当前会话 threadId，空 message 错误按旧口径回落固定中文提示。
    await openAndroidBrowserImpl(url, androidThreadId ? { threadId: androidThreadId } : undefined).catch((error: unknown) => {
      const message = error instanceof Error && error.message ? error.message : "无法打开浏览器";
      onNotice?.(message, true);
    });
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : "无法打开本地文件";
    onNotice?.(message, true);
  }
}

// 按 6072e9be6 恢复（LP-0298 / LP-0754）：旧位置 assets/harness/features/local-files.js:60-64；
// Markdown 文件预览中的本机文件链接通过 elves-open-local-file 自定义事件交给平台浏览器入口打开。
export function installLocalFileOpenListener(params: {
  readonly isAndroidContainer: () => boolean;
  readonly getSelectedThreadId: () => string | null;
  readonly getSelectedProjectId: () => string | null;
  readonly isCreating: () => boolean;
  readonly getViewKind?: () => string | null;
  readonly getParentThreadId?: () => string | null;
  readonly request: (endpoint: string, init: { method: "POST"; body: Record<string, unknown> }) => Promise<unknown>;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<{ path?: string; threadId?: string | null; projectId?: string | null }>).detail;
    // 按 6072e9be6 恢复（LP-0608）：旧位置 assets/harness/features/local-files.js:24-28,60-64，空路径不得静默吞掉，交由 openLocalFileInBrowser 提示「当前会话没有可用的工作区文件」。
    if (!detail || typeof detail.path !== "string") return;
    const creating = params.isCreating();
    void openLocalFileInBrowser({
      path: detail.path,
      isAndroidContainer: params.isAndroidContainer(),
      threadId: detail.threadId || null,
      projectId: detail.projectId || (creating ? params.getSelectedProjectId() : null),
      creating,
      selectedThreadId: params.getSelectedThreadId(),
      viewKind: params.getViewKind?.() ?? null,
      parentThreadId: params.getParentThreadId?.() ?? null,
      request: params.request,
      onNotice: params.onNotice,
    });
  };
  window.addEventListener("elves-open-local-file", listener);
  return () => {
    window.removeEventListener("elves-open-local-file", listener);
  };
}

// 按 6072e9be6 恢复（LP-0754）：旧位置 assets/harness/markdown.js:1124-1129 & features/local-files.js:1038-1061；
// 异步文件右键菜单取消句柄须同时中止等待期探测与关闭已展开的同触发器菜单（左键点击 / Esc / 滚轮外部即收起）。
export function openDeferredMenuWithClose<TTrigger extends DeferredFileMenuTrigger, TOption>(
  controller: ReturnType<typeof createDeferredFileMenuController<TTrigger, TOption>>,
  host: { readonly getActiveTrigger: () => TTrigger | null; readonly close: () => void },
  options: Parameters<ReturnType<typeof createDeferredFileMenuController<TTrigger, TOption>>["openWithCapabilities"]>[0],
): () => void {
  const cancelWait = controller.openWithCapabilities(options);
  return () => {
    cancelWait();
    if (host.getActiveTrigger() === options.trigger) {
      host.close();
    }
  };
}

export interface DeferredFileMenuTrigger {
  readonly isConnected?: boolean;
  disabled?: boolean;
  hidden?: boolean | "until-found";
  closest?: (selector: string) => unknown;
}

export interface DeferredFileMenuProbe {
  readonly cacheKey: string;
  readonly payload: Record<string, unknown>;
  readonly ownerKey?: string;
  readonly requestedPath?: string;
}

// 按 6072e9be6 恢复（LP-0610）：旧位置 assets/harness/features/local-files.js:560-575；
// 由 file-capabilities 返回的 workspaceRelativePath 反推工作区根目录，供同会话后续复制/引用首帧补全。
export function deriveWorkspaceRootFromCapabilities(requestedPath: string, workspaceRelativePath: string): string {
  const cleanReq = stripExtendedPathPrefix(requestedPath).replaceAll("\\", "/").replace(/\/+$/u, "");
  const cleanRel = String(workspaceRelativePath || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/u, "");
  if (!cleanReq || !cleanRel || !isAbsoluteFilePath(cleanReq)) return "";
  const windowsStyle = /^[a-z]:\//iu.test(cleanReq) || cleanReq.startsWith("//");
  const reqCmp = windowsStyle ? cleanReq.toLowerCase() : cleanReq;
  const relCmp = windowsStyle ? cleanRel.toLowerCase() : cleanRel;
  if (!reqCmp.endsWith(`/${relCmp}`)) return "";
  const root = cleanReq.slice(0, cleanReq.length - cleanRel.length - 1);
  if (!root) return "/";
  if (/^[a-z]:$/iu.test(root)) return `${root}/`;
  return root;
}

export type VerifiedFilePathState = "file" | "directory" | "missing";
export type VerifiedFilePathVerdict = boolean | { readonly exists: true; readonly kind: "file" | "directory" };

export interface WorkspacePathsExistController {
  readonly supportsWorkspacePathsExist: () => boolean;
  readonly peekVerifiedFilePath: (ownerKey: string, path: string, options?: { readonly includeDirectories?: boolean } | null) => VerifiedFilePathVerdict | null;
  readonly probeWorkspacePathsExist: (params?: {
    readonly ownerKey?: string;
    readonly threadId?: string;
    readonly paths?: readonly string[];
    readonly owns?: (() => boolean) | null;
    readonly includeKinds?: boolean;
  }) => Promise<Map<string, VerifiedFilePathVerdict>>;
  readonly invalidate: () => void;
}

function isHttp400Error(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { readonly code?: unknown; readonly status?: unknown; readonly statusCode?: unknown };
  return Number(record.code ?? record.status ?? record.statusCode) === 400;
}

function splitWorkspacePathChunks(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const path of paths) {
    const itemBytes = utf8ByteLength(path) + 8;
    if (current.length && (current.length >= FILE_PATHS_EXIST_BATCH_LIMIT || currentBytes + itemBytes > FILE_PATHS_EXIST_MAX_BATCH_BYTES)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(path);
    currentBytes += itemBytes;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

interface PathsExistBatch {
  readonly epoch: number;
  readonly ownerKey: string;
  readonly mode: "fileOnly" | "withDirs";
  readonly threadId: string;
  readonly ownsChecks: Set<() => boolean>;
  readonly paths: Set<string>;
  readonly waiters: Map<string, Set<(state: VerifiedFilePathState | null) => void>>;
  readonly promises: Map<string, Promise<VerifiedFilePathState | null>>;
  scheduled: boolean;
}

interface PathsExistFlushContext {
  readonly batches: Map<string, PathsExistBatch>;
  readonly inFlight: Map<string, { readonly promise: Promise<VerifiedFilePathState | null>; readonly batch: PathsExistBatch }>;
  readonly getCacheEpoch: () => number;
  readonly isSupported: () => boolean;
  readonly request: (endpoint: string, init: { method: "POST"; body: Record<string, unknown> }) => Promise<unknown>;
  readonly storeVerified: (ownerKey: string, mode: "fileOnly" | "withDirs", path: string, state: VerifiedFilePathState) => void;
}

function hasActivePathsExistOwner(batch: PathsExistBatch): boolean {
  if (!batch.ownsChecks.size) return true;
  for (const check of batch.ownsChecks) {
    try {
      if (check()) return true;
    } catch {
      // 单个面板所有权检查异常不阻断其他活跃面板校验。
    }
  }
  return false;
}

async function requestPathsExistChunk(
  ctx: PathsExistFlushContext,
  batch: PathsExistBatch,
  chunk: readonly string[],
): Promise<{ readonly raw: unknown; readonly degradedFallback: boolean }> {
  const basePayload: Record<string, unknown> = {
    threadId: batch.threadId,
    pathBase: "cwd",
    paths: chunk,
  };
  if (batch.mode !== "withDirs") {
    // 普通隐式路径探测严禁携带 includeDirectories，保持后端对 harness_roots 与本机工作区外绝对路径的探测能力。
    return {
      raw: await ctx.request("/api/workspace/paths-exist", { method: "POST", body: basePayload }),
      degradedFallback: false,
    };
  }
  try {
    return {
      raw: await ctx.request("/api/workspace/paths-exist", { method: "POST", body: { ...basePayload, includeDirectories: true } }),
      degradedFallback: false,
    };
  } catch (error) {
    if (!isHttp400Error(error) || batch.epoch !== ctx.getCacheEpoch() || !hasActivePathsExistOwner(batch)) throw error;
    // 兼容不支持 includeDirectories 字段的旧版服务端：400 时不写负缓存，自动降级为不带 includeDirectories 重试一次，
    // 且重试结果仅写回本次响应而不污染 withDirs / fileOnly 缓存。
    return {
      raw: await ctx.request("/api/workspace/paths-exist", { method: "POST", body: basePayload }),
      degradedFallback: true,
    };
  }
}

async function flushPathsExistBatch(ctx: PathsExistFlushContext, batchKey: string, batch: PathsExistBatch): Promise<void> {
  // 严格按 batch 对象引用校验后再出队，避免同轮 invalidate 后旧微任务误删并枪毙新批次。
  if (ctx.batches.get(batchKey) !== batch) return;
  ctx.batches.delete(batchKey);
  const { ownerKey, mode } = batch;
  const paths = [...batch.paths];
  const resolveAll = (pathList: readonly string[], mapper: (path: string) => VerifiedFilePathState | null) => {
    for (const path of pathList) {
      const value = mapper(path);
      const waiters = batch.waiters.get(path);
      if (waiters) {
        for (const resolve of waiters) resolve(value);
      }
      const flightKey = JSON.stringify([ownerKey, mode, path]);
      // 仅清理属于本批次的 inFlight 记录，绝不误删新 epoch 创建的在途 Promise。
      if (ctx.inFlight.get(flightKey)?.promise === batch.promises.get(path)) {
        ctx.inFlight.delete(flightKey);
      }
    }
  };
  if (batch.epoch !== ctx.getCacheEpoch() || !ctx.isSupported() || !hasActivePathsExistOwner(batch)) {
    resolveAll(paths, () => null);
    return;
  }
  for (const chunk of splitWorkspacePathChunks(paths)) {
    if (batch.epoch !== ctx.getCacheEpoch() || !hasActivePathsExistOwner(batch)) {
      resolveAll(chunk, () => null);
      continue;
    }
    try {
      const { raw, degradedFallback } = await requestPathsExistChunk(ctx, batch, chunk);
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
      const rawResults = rec?.results && typeof rec.results === "object" ? (rec.results as Record<string, unknown>) : null;
      const rawKinds = rec?.kinds && typeof rec.kinds === "object" ? (rec.kinds as Record<string, unknown>) : null;
      if (batch.epoch !== ctx.getCacheEpoch() || !hasActivePathsExistOwner(batch) || !rec || rec.ok !== true || !rawResults) {
        resolveAll(chunk, () => null);
        continue;
      }
      resolveAll(chunk, path => {
        if (typeof rawResults[path] !== "boolean") return null;
        const rawKind = rawKinds?.[path];
        // 向下兼容旧服务端未返回 kinds 时，results[path] === true 视为 "file"。
        const state: VerifiedFilePathState = !rawResults[path] ? "missing" : rawKind === "directory" ? "directory" : "file";
        if (!degradedFallback) {
          ctx.storeVerified(ownerKey, mode, path, state);
        }
        return state;
      });
    } catch {
      // 网络失败或超时不写入负缓存，保留原文本/代码展示，避免瞬时抖动永久屏蔽有效本地文件。
      resolveAll(chunk, () => null);
    }
  }
}

// 按 6072e9be6 恢复（LP-0610）：旧位置 assets/harness/features/local-files.js:250-489；
// 正文隐式路径与行内 @path 存在性批探活：能力门控、fileOnly/withDirs 双隔离 15s LRU 缓存、
// 同微任务批合并、64 条/192 KiB 分片、16 KiB 单路径拦截、HTTP 400 自动降级不污染缓存、epoch 失效保护与多面板 owns 共存。
export function createWorkspacePathsExistController(config: {
  readonly isSupported: () => boolean;
  readonly request: (endpoint: string, init: { method: "POST"; body: Record<string, unknown> }) => Promise<unknown>;
  readonly now?: () => number;
}): WorkspacePathsExistController {
  const getNow = config.now ?? (() => Date.now());
  const cache = new Map<string, { readonly state: VerifiedFilePathState; readonly at: number }>();
  const batches = new Map<string, PathsExistBatch>();
  const inFlight = new Map<string, { readonly promise: Promise<VerifiedFilePathState | null>; readonly batch: PathsExistBatch }>();
  let cacheEpoch = 0;

  const isSupported = () => config.isSupported() === true;

  const peekState = (ownerKey: string, mode: "fileOnly" | "withDirs", path: string): VerifiedFilePathState | null => {
    if (!ownerKey || !mode || !path) return null;
    const key = JSON.stringify([ownerKey, mode, path]);
    const hit = cache.get(key);
    if (!hit) return null;
    if (getNow() - hit.at > FILE_PATHS_EXIST_CACHE_TTL_MS) {
      cache.delete(key);
      return null;
    }
    return hit.state;
  };

  const peekVerified = (ownerKey: string, path: string, options: { readonly includeDirectories?: boolean } | null = null): VerifiedFilePathVerdict | null => {
    // 严格隔离两类探活缓存，防止工作区外绝对路径/harness_roots 与目录提及互相串味：
    // 1) 行内 `@path` 提及（includeDirectories: true）仅读取 withDirs 缓存，绝不复用 fileOnly 的 "missing"（目录在 fileOnly 下恒为 "missing"）；
    // 2) 普通正文隐式路径（fileOnly）先读 fileOnly 缓存，未命中时仅安全复用 withDirs 正结果（file->true, directory->false），
    //    绝不复用 withDirs 的 "missing"（工作区外路径在 withDirs 下恒被拒绝为 "missing"）。（LP-0610 按 6072e9be6 恢复）
    if (options?.includeDirectories === true) {
      const state = peekState(ownerKey, "withDirs", path);
      if (state === null) return null;
      if (state === "file" || state === "directory") return { exists: true, kind: state };
      return false;
    }
    const fileOnlyState = peekState(ownerKey, "fileOnly", path);
    if (fileOnlyState !== null) return fileOnlyState === "file";
    const withDirsState = peekState(ownerKey, "withDirs", path);
    if (withDirsState === "file") return true;
    if (withDirsState === "directory") return false;
    return null;
  };

  const storeVerified = (ownerKey: string, mode: "fileOnly" | "withDirs", path: string, state: VerifiedFilePathState) => {
    if (!ownerKey || !mode || !path) return;
    const key = JSON.stringify([ownerKey, mode, path]);
    cache.delete(key);
    cache.set(key, { state, at: getNow() });
    while (cache.size > FILE_PATHS_EXIST_CACHE_MAX) {
      const firstKey = cache.keys().next().value;
      if (firstKey !== undefined) cache.delete(firstKey);
    }
  };

  const flushCtx: PathsExistFlushContext = {
    batches,
    inFlight,
    getCacheEpoch: () => cacheEpoch,
    isSupported,
    request: config.request,
    storeVerified,
  };

  const probe = ({
    ownerKey = "",
    threadId = "",
    paths = [],
    owns = null,
    includeKinds = false,
  }: {
    readonly ownerKey?: string;
    readonly threadId?: string;
    readonly paths?: readonly string[];
    readonly owns?: (() => boolean) | null;
    readonly includeKinds?: boolean;
  } = {}): Promise<Map<string, VerifiedFilePathVerdict>> => {
    if (!isSupported() || !ownerKey || !threadId || !Array.isArray(paths) || !paths.length) {
      return Promise.resolve(new Map());
    }
    const unique = [...new Set(paths.filter((path): path is string => typeof path === "string" && path.length > 0))];
    if (!unique.length) return Promise.resolve(new Map());
    const includeDirectories = includeKinds === true;
    const mode: "fileOnly" | "withDirs" = includeDirectories ? "withDirs" : "fileOnly";
    const batchKey = JSON.stringify([ownerKey, mode]);
    const results = new Map<string, VerifiedFilePathVerdict>();
    const pendingPromises: Promise<void>[] = [];
    const epoch = cacheEpoch;
    for (const path of unique) {
      if (utf8ByteLength(path) > FILE_PATHS_EXIST_MAX_PATH_BYTES) {
        results.set(path, false);
        continue;
      }
      const cached = peekVerified(ownerKey, path, { includeDirectories });
      if (cached !== null) {
        results.set(path, cached);
        continue;
      }
      const flightKey = JSON.stringify([ownerKey, mode, path]);
      let inFlightEntry = inFlight.get(flightKey);
      let promise = inFlightEntry?.promise;
      if (!promise) {
        let batch = batches.get(batchKey);
        if (!batch) {
          batch = {
            epoch,
            ownerKey,
            mode,
            threadId,
            ownsChecks: new Set(),
            paths: new Set(),
            waiters: new Map(),
            promises: new Map(),
            scheduled: false,
          };
          batches.set(batchKey, batch);
        }
        if (typeof owns === "function") batch.ownsChecks.add(owns);
        batch.paths.add(path);
        promise = new Promise<VerifiedFilePathState | null>(resolve => {
          let set = batch!.waiters.get(path);
          if (!set) {
            set = new Set();
            batch!.waiters.set(path, set);
          }
          set.add(resolve);
        });
        batch.promises.set(path, promise);
        inFlightEntry = { promise, batch };
        inFlight.set(flightKey, inFlightEntry);
        if (!batch.scheduled) {
          batch.scheduled = true;
          Promise.resolve().then(() => void flushPathsExistBatch(flushCtx, batchKey, batch!));
        }
      } else if (inFlightEntry && typeof owns === "function") {
        // 直接挂到正在 await 的原 batch 上（即便该 batch 已从 pending map 出队），防止原面板关闭连坐后到活跃面板。
        inFlightEntry.batch.ownsChecks.add(owns);
      }
      pendingPromises.push(
        promise.then(state => {
          if (state !== "file" && state !== "directory" && state !== "missing") return;
          if (includeDirectories) {
            results.set(path, state === "missing" ? false : { exists: true, kind: state });
          } else {
            results.set(path, state === "file");
          }
        }),
      );
    }
    if (!pendingPromises.length) return Promise.resolve(results);
    return Promise.all(pendingPromises).then(() => results);
  };

  const invalidate = () => {
    cache.clear();
    cacheEpoch += 1;
    bumpSettledMarkdownPathsEpoch();
    for (const batch of batches.values()) {
      for (const waiters of batch.waiters.values()) {
        for (const resolve of waiters) resolve(null);
      }
    }
    batches.clear();
    inFlight.clear();
  };

  return {
    supportsWorkspacePathsExist: isSupported,
    peekVerifiedFilePath: peekVerified,
    probeWorkspacePathsExist: probe,
    invalidate,
  };
}

let activePathsExistController: WorkspacePathsExistController | null = null;
let activePathsExistTransport: RuntimeTransport | null = null;

export function supportsWorkspacePathsExist(): boolean {
  return activePathsExistController?.supportsWorkspacePathsExist() === true;
}

export function peekVerifiedFilePath(
  ownerKey: string,
  path: string,
  options: { readonly includeDirectories?: boolean } | null = null,
): VerifiedFilePathVerdict | null {
  return activePathsExistController ? activePathsExistController.peekVerifiedFilePath(ownerKey, path, options) : null;
}

export function probeWorkspacePathsExist(params?: {
  readonly ownerKey?: string;
  readonly threadId?: string;
  readonly paths?: readonly string[];
  readonly owns?: (() => boolean) | null;
  readonly includeKinds?: boolean;
}): Promise<Map<string, VerifiedFilePathVerdict>> {
  return activePathsExistController ? activePathsExistController.probeWorkspacePathsExist(params) : Promise.resolve(new Map());
}

export function invalidateWorkspacePathsExist(): void {
  activePathsExistController?.invalidate();
}

export interface DeferredFileMenuControllerHost<TTrigger extends DeferredFileMenuTrigger = DeferredFileMenuTrigger, TOption = unknown> {
  readonly isActive: () => boolean;
  readonly getActiveTrigger: () => TTrigger | null;
  readonly isSubmenuOpen: () => boolean;
  readonly open: (trigger: TTrigger, options: readonly TOption[], position: { x: number; y: number } | null) => boolean;
  readonly update: (trigger: TTrigger, options: readonly TOption[]) => boolean;
  readonly close: () => void;
}

export interface DeferredFileMenuControllerEnv {
  readonly doc?: {
    addEventListener?: (type: string, listener: (event: any) => void, options?: AddEventListenerOptions) => void;
    querySelector?: (selector: string) => unknown;
    documentElement?: unknown;
    body?: unknown;
  } | null;
  readonly win?: {
    addEventListener?: (type: string, listener: (event: any) => void, options?: AddEventListenerOptions) => void;
  } | null;
  readonly setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  readonly now?: () => number;
}

function awaitPromiseWithAbort<T>(promise: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function createCapabilityProbeCache(config: {
  readonly requestCapabilities: (payload: Record<string, unknown>, signal: AbortSignal | null) => Promise<unknown>;
  readonly canProbe: () => boolean;
  readonly cacheTtlMs: number;
  readonly getNow: () => number;
}) {
  const { requestCapabilities, canProbe, cacheTtlMs, getNow } = config;
  const cache = new Map<string, { readonly value: LocalFileCapabilitySnapshot; readonly at: number }>();
  const inFlight = new Map<
    string,
    { readonly epoch: number; readonly promise: Promise<LocalFileCapabilitySnapshot | null>; readonly signal: AbortSignal | null }
  >();
  const ownerWorkspaceRootCache = new Map<string, string>();
  let cacheEpoch = 0;

  const rememberOwnerWorkspaceRoot = (ownerKey: string, requestedPath: string, capabilities: LocalFileCapabilitySnapshot) => {
    if (!ownerKey || capabilities.outsideWorkspace !== false || !capabilities.workspaceRelativePath) return;
    const root = deriveWorkspaceRootFromCapabilities(requestedPath, capabilities.workspaceRelativePath);
    if (!root) return;
    ownerWorkspaceRootCache.delete(ownerKey);
    ownerWorkspaceRootCache.set(ownerKey, root);
    while (ownerWorkspaceRootCache.size > OWNER_WORKSPACE_ROOT_CACHE_MAX) {
      const firstKey = ownerWorkspaceRootCache.keys().next().value;
      if (firstKey !== undefined) ownerWorkspaceRootCache.delete(firstKey);
    }
  };

  const getOwnerWorkspaceRoot = (ownerKey: string): string => (ownerKey ? ownerWorkspaceRootCache.get(ownerKey) || "" : "");

  const peekCache = (cacheKey: string): LocalFileCapabilitySnapshot | null => {
    if (!cacheKey) return null;
    const hit = cache.get(cacheKey);
    if (!hit) return null;
    if (getNow() - hit.at > cacheTtlMs) {
      cache.delete(cacheKey);
      return null;
    }
    return hit.value;
  };

  const probeCapabilities = async (
    payload: Record<string, unknown>,
    cacheKey: string,
    signal: AbortSignal | null,
    ownerKey = "",
    requestedPath = "",
  ): Promise<LocalFileCapabilitySnapshot | null> => {
    if (!canProbe() || !payload) return null;
    const cached = peekCache(cacheKey);
    if (cached) return cached;
    const existing = cacheKey ? inFlight.get(cacheKey) : null;
    if (existing && existing.epoch === cacheEpoch && !existing.signal?.aborted) {
      return awaitPromiseWithAbort(existing.promise, signal).catch(() => null);
    }
    const epoch = cacheEpoch;
    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(requestCapabilities(payload, signal));
    } catch (error) {
      rawPromise = Promise.reject(error);
    }
    const promise = rawPromise
      .then(raw => {
        if (signal?.aborted) return null;
        const normalized = normalizeCapabilityResponse(raw);
        if (normalized && cacheKey && epoch === cacheEpoch) {
          cache.delete(cacheKey);
          cache.set(cacheKey, { value: normalized, at: getNow() });
          while (cache.size > FILE_MENU_CAPABILITY_CACHE_MAX) {
            const firstKey = cache.keys().next().value;
            if (firstKey !== undefined) cache.delete(firstKey);
          }
          if (ownerKey && requestedPath) {
            rememberOwnerWorkspaceRoot(ownerKey, requestedPath, normalized);
          }
        }
        return normalized;
      })
      .catch(() => null)
      .finally(() => {
        if (cacheKey && inFlight.get(cacheKey)?.promise === promise) {
          inFlight.delete(cacheKey);
        }
      });
    if (cacheKey) {
      inFlight.set(cacheKey, { epoch, promise, signal });
      signal?.addEventListener?.(
        "abort",
        () => {
          if (inFlight.get(cacheKey)?.promise === promise) {
            inFlight.delete(cacheKey);
          }
        },
        { once: true },
      );
    }
    return promise;
  };

  const invalidateCache = () => {
    cache.clear();
    inFlight.clear();
    ownerWorkspaceRootCache.clear();
    cacheEpoch += 1;
  };

  const prefetch = (probe: DeferredFileMenuProbe | null) => {
    if (!probe?.payload || !probe?.cacheKey || !canProbe()) return null;
    if (peekCache(probe.cacheKey)) return null;
    const existing = inFlight.get(probe.cacheKey);
    if (existing && existing.epoch === cacheEpoch) return existing.promise;
    return probeCapabilities(probe.payload, probe.cacheKey, null, probe.ownerKey ?? "", probe.requestedPath ?? "");
  };

  return {
    getOwnerWorkspaceRoot,
    peekCache,
    probeCapabilities,
    invalidateCache,
    prefetch,
  };
}

function bindDeferredMenuWaitListeners(params: {
  readonly doc: DeferredFileMenuControllerEnv["doc"];
  readonly win: DeferredFileMenuControllerEnv["win"];
  readonly waitController: AbortController | null;
  readonly cancelOnScroll: boolean;
  readonly onViewportShift: () => void;
  readonly onEscape: (ev: any) => void;
  readonly onContainerScroll: (event: { readonly target?: { contains?: (node: unknown) => boolean } }) => void;
}): void {
  const { doc, win, waitController, cancelOnScroll, onViewportShift, onEscape, onContainerScroll } = params;
  if (waitController && typeof doc?.addEventListener === "function") {
    doc.addEventListener("pointerdown", onViewportShift, { capture: true, once: true, signal: waitController.signal });
    doc.addEventListener("keydown", onEscape, { capture: true, signal: waitController.signal });
    if (cancelOnScroll) {
      doc.addEventListener("scroll", onContainerScroll, { capture: true, passive: true, signal: waitController.signal });
    }
  }
  if (waitController && typeof win?.addEventListener === "function") {
    win.addEventListener("wheel", onViewportShift, { capture: true, passive: true, signal: waitController.signal });
    win.addEventListener("resize", onViewportShift, { once: true, signal: waitController.signal });
    win.addEventListener("blur", onViewportShift, { once: true, signal: waitController.signal });
  }
}

// 按 6072e9be6 恢复（LP-0152）：旧位置 assets/harness/ui/popup.js:30-162 & features/local-files.js:491-660；
// 异步能力探测菜单控制器：<=180ms 单帧直出、15s 缓存与在途复用、>180ms 慢网兜底后原位刷新、
// 已展开二级子菜单冻结迟到刷新、等待期 Esc / 外部 dialog[open] / 容器滚动 / cancelOnScroll / trigger.disabled 防竞态仲裁。
export function createDeferredFileMenuController<TTrigger extends DeferredFileMenuTrigger = DeferredFileMenuTrigger, TOption = unknown>(config: {
  readonly requestCapabilities: (payload: Record<string, unknown>, signal: AbortSignal | null) => Promise<unknown>;
  readonly host: DeferredFileMenuControllerHost<TTrigger, TOption>;
  readonly canProbe?: () => boolean;
  readonly waitMs?: number;
  readonly cacheTtlMs?: number;
  readonly env?: DeferredFileMenuControllerEnv;
}) {
  const {
    requestCapabilities,
    host,
    canProbe = () => true,
    waitMs = FILE_MENU_CAPABILITY_WAIT_MS,
    cacheTtlMs = FILE_MENU_CAPABILITY_CACHE_TTL_MS,
    env = {},
  } = config;
  const getDoc = () => (env.doc !== undefined ? env.doc : typeof document !== "undefined" ? document : null);
  const getWin = () => (env.win !== undefined ? env.win : typeof window !== "undefined" ? window : null);
  const scheduleTimer = env.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = env.clearTimer ?? (id => clearTimeout(id));
  const getNow = env.now ?? (() => Date.now());

  const { getOwnerWorkspaceRoot, peekCache, probeCapabilities, invalidateCache, prefetch } = createCapabilityProbeCache({
    requestCapabilities,
    canProbe,
    cacheTtlMs,
    getNow,
  });

  interface PendingEntry {
    readonly epoch: number;
    readonly trigger: TTrigger;
    waiting: boolean;
    openedFallback: boolean;
    settled: boolean;
    waitTimer: ReturnType<typeof setTimeout> | null;
    waitController: AbortController | null;
    loadController: AbortController | null;
  }

  let pending: PendingEntry | null = null;
  let pendingEpoch = 0;

  const cancelPending = (exceptTrigger: TTrigger | null = null): boolean => {
    const current = pending;
    if (!current) return false;
    if (exceptTrigger && current.trigger === exceptTrigger) return false;
    const wasWaiting = current.waiting === true;
    pendingEpoch += 1;
    pending = null;
    if (current.waitTimer !== null) cancelTimer(current.waitTimer);
    current.waitController?.abort();
    current.loadController?.abort();
    return wasWaiting;
  };

  const hasPending = (): boolean => pending?.waiting === true;

  const isCoveredByExternalDialog = (trigger: TTrigger): boolean => {
    const doc = getDoc();
    const openDialog = typeof doc?.querySelector === "function" ? doc.querySelector("dialog[open]") : null;
    return Boolean(openDialog && !trigger.closest?.("dialog[open]"));
  };

  const handleEscape = (event: { readonly key?: string; preventDefault?: () => void; stopImmediatePropagation?: () => void }): boolean => {
    if (event?.key !== "Escape") return false;
    const current = pending;
    if (!current || !current.waiting) return false;
    const coveredByDialog = isCoveredByExternalDialog(current.trigger);
    cancelPending();
    if (coveredByDialog) return false;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    return true;
  };

  const dismissOutside = (event: { readonly target?: unknown; readonly composedPath?: () => readonly unknown[] }): boolean => {
    const current = pending;
    if (!current || !current.waiting) return false;
    const path = typeof event?.composedPath === "function" ? event.composedPath() : null;
    if (event?.target === current.trigger || (Array.isArray(path) && path.includes(current.trigger))) {
      return false;
    }
    return cancelPending();
  };

  const openWithCapabilities = ({
    trigger,
    position = null,
    cancelOnScroll = true,
    owns = () => true,
    buildOptions,
    probe = null,
    onOpen = null,
  }: {
    readonly trigger: TTrigger;
    readonly position?: { x: number; y: number } | null;
    readonly cancelOnScroll?: boolean;
    readonly owns?: () => boolean;
    readonly buildOptions: (capabilities: LocalFileCapabilitySnapshot | null) => readonly TOption[];
    readonly probe?: DeferredFileMenuProbe | null;
    readonly onOpen?: ((trigger: TTrigger) => void) | null;
  }): (() => void) => {
    if (!trigger || typeof buildOptions !== "function") return () => {};
    const allowProbe = canProbe() && Boolean(probe?.payload);
    const cached = allowProbe && probe ? peekCache(probe.cacheKey) : null;
    if (!allowProbe || cached) {
      cancelPending();
      const options = buildOptions(cached);
      if (host.open(trigger, options, position)) {
        onOpen?.(trigger);
      }
      return () => {};
    }

    // 启动异步等待窗前先关闭既有弹层消除双态共存。
    cancelPending();
    host.close();
    const epoch = pendingEpoch;
    const loadController = typeof AbortController === "function" ? new AbortController() : null;
    const waitController = typeof AbortController === "function" ? new AbortController() : null;
    const entry: PendingEntry = {
      epoch,
      trigger,
      waiting: true,
      openedFallback: false,
      settled: false,
      waitTimer: null,
      waitController,
      loadController,
    };
    pending = entry;

    const showNow = (value: LocalFileCapabilitySnapshot | null): boolean => {
      const options = buildOptions(value);
      const ok = host.open(trigger, options, position);
      if (!ok || host.getActiveTrigger() !== trigger) return false;
      onOpen?.(trigger);
      return true;
    };

    const stillEligible = (): boolean => {
      if (
        epoch !== pendingEpoch ||
        !owns() ||
        trigger.disabled ||
        trigger.hidden ||
        trigger.isConnected === false ||
        Boolean(trigger.closest?.("[hidden],[inert]"))
      ) {
        return false;
      }
      if (isCoveredByExternalDialog(trigger)) return false;
      if (!entry.openedFallback && host.isActive()) return false;
      return true;
    };

    const cancelOnViewportShift = () => {
      if (pending === entry && entry.waiting) cancelPending();
    };
    const cancelOnContainerScroll = (event: { readonly target?: { contains?: (node: unknown) => boolean } }) => {
      if (pending !== entry || !entry.waiting) return;
      const doc = getDoc();
      const target = event?.target;
      if (!target || target === doc || target === doc?.documentElement || target === doc?.body || target.contains?.(trigger)) {
        cancelPending();
      }
    };

    bindDeferredMenuWaitListeners({
      doc: getDoc(),
      win: getWin(),
      waitController,
      cancelOnScroll: cancelOnScroll !== false,
      onViewportShift: cancelOnViewportShift,
      onEscape: ev => void handleEscape(ev),
      onContainerScroll: cancelOnContainerScroll,
    });

    entry.waitTimer = scheduleTimer(() => {
      if (entry.settled || pending !== entry) return;
      if (!stillEligible()) {
        cancelPending();
        return;
      }
      entry.waiting = false;
      entry.openedFallback = true;
      entry.waitController?.abort();
      entry.waitController = null;
      if (!showNow(null)) cancelPending();
    }, waitMs);

    void probeCapabilities(probe!.payload, probe!.cacheKey, loadController?.signal ?? null, probe?.ownerKey ?? "", probe?.requestedPath ?? "").then(result => {
      entry.settled = true;
      entry.waiting = false;
      if (entry.waitTimer !== null) {
        cancelTimer(entry.waitTimer);
        entry.waitTimer = null;
      }
      entry.waitController?.abort();
      entry.waitController = null;
      if (pending === entry) pending = null;
      if (!stillEligible()) return;
      if (!entry.openedFallback) {
        showNow(result);
        return;
      }
      // 若用户已在慢网兜底菜单上展开二级子菜单（如「打开方式」），冻结迟到原位刷新，防止打断子菜单导航。
      if (result && host.getActiveTrigger() === trigger && !host.isSubmenuOpen()) {
        host.update(trigger, buildOptions(result));
      }
    });

    return () => {
      if (pending === entry) cancelPending();
    };
  };

  return {
    openWithCapabilities,
    prefetch,
    peekCache,
    getOwnerWorkspaceRoot,
    invalidateCache,
    hasPending,
    cancelPending,
    handleEscape,
    dismissOutside,
  };
}

export interface LocalFileReferenceThreadLike {
  readonly id: string;
  readonly cwd?: string;
  readonly linuxCwd?: string;
  readonly projectId?: string;
  readonly instanceId?: string;
  readonly wslDistribution?: string;
  readonly wslUser?: string;
  readonly viewKind?: string;
  readonly openedFromThreadId?: string;
  readonly parentThreadId?: string;
}

interface LocalFileReferenceOwner {
  readonly item: LocalFileReferenceThreadLike;
  readonly key: string;
}

interface LocalFileReferenceActionsConfig {
  readonly getScope: () => string | null;
  readonly getMainState: () => { readonly creating: boolean; readonly selectedId: string | null; readonly thread: LocalFileReferenceThreadLike | null };
  readonly getRelatedSessionView?: () => {
    readonly kind?: string;
    readonly openedFromThreadId?: string | null;
    readonly parentThreadId?: string | null;
  } | null;
  readonly getPageLeaving?: () => boolean;
  readonly getThread?: (() => LocalFileReferenceThreadLike | null) | null;
  readonly getThreadId?: (() => string | null) | null;
  readonly openFile?: ((path: string, line: number | null) => void) | null;
  readonly openIndependentWindow?: ((payload: { kind: "file"; path: string; threadId: string; line?: number }) => void) | null;
  readonly openBrowser?: ((path: string, threadId: string | null) => void) | null;
  readonly request?: (endpoint: string, init: { method: "POST"; body: Record<string, unknown> }) => Promise<unknown>;
  readonly baseHref?: string;
  readonly onNotice?: (message: string, isError?: boolean) => void;
  readonly createOpening?:
    | ((path: string, ctx: { readonly getItem: () => LocalFileReferenceThreadLike | null }) => BuildLocalFileContextMenuInput["opening"])
    | null;
  readonly isAndroid?: () => boolean;
  readonly isReadOnly?: () => boolean;
  readonly isDesktop?: () => boolean;
  readonly isRemote?: () => boolean;
  readonly isIndependentWindowAvailable?: () => boolean;
  readonly canQuoteFile?: (() => boolean) | null;
  readonly onQuoteFile?: ((relPath: string, info: { readonly isDirectory: boolean }, sourceProjectId: string) => void) | null;
  readonly onCopyText?: (value: string) => void;
  readonly pathsProber?: WorkspacePathsExistController | null;
  readonly getOwnerWorkspaceRoot?: ((ownerKey: string) => string) | null;
  readonly getParentThreadId?: (() => string | null) | null;
}

function resolveLocalFileReferenceOwner(params: {
  readonly scope: string | null;
  readonly sourceId: string | null;
  readonly customOwner: boolean;
  readonly getScope: () => string | null;
  readonly getPageLeaving: () => boolean;
  readonly getThreadId: (() => string | null) | null;
  readonly getThread: (() => LocalFileReferenceThreadLike | null) | null;
  readonly getMainState: LocalFileReferenceActionsConfig["getMainState"];
  readonly getRelatedSessionView: NonNullable<LocalFileReferenceActionsConfig["getRelatedSessionView"]>;
}): LocalFileReferenceOwner | null {
  const { scope, sourceId, customOwner, getScope, getPageLeaving, getThreadId, getThread, getMainState, getRelatedSessionView } = params;
  if (!scope || !sourceId || getPageLeaving() || getScope() !== scope) return null;
  if (customOwner) {
    const targetId = getThreadId?.() || sourceId;
    const targetThread = getThread?.() || null;
    if (!targetId || targetId !== sourceId || targetThread?.id !== sourceId) return null;
    const item: LocalFileReferenceThreadLike = { ...targetThread, id: targetId };
    return {
      item,
      key: JSON.stringify([
        scope,
        sourceId,
        targetId,
        targetThread.cwd || "",
        targetThread.instanceId || "",
        targetThread.wslDistribution || "",
        targetThread.wslUser || "",
      ]),
    };
  }
  const main = getMainState();
  const related = getRelatedSessionView();
  const parentThreadId = related?.kind === "side" ? related.openedFromThreadId || related.parentThreadId || null : null;
  const threadId = !main.creating ? parentThreadId || main.selectedId : null;
  if (main.creating || main.selectedId !== sourceId || !threadId || main.thread?.id !== main.selectedId) return null;
  const item: LocalFileReferenceThreadLike = { ...main.thread, id: threadId };
  return {
    item,
    key: JSON.stringify([
      scope,
      main.selectedId,
      threadId,
      main.thread.cwd || "",
      main.thread.instanceId || "",
      main.thread.wslDistribution || "",
      main.thread.wslUser || "",
    ]),
  };
}

function resolveLocalFilePreviewTarget(
  path: string,
  line: number | null,
  owner: LocalFileReferenceOwner | null,
  owns: (owner: LocalFileReferenceOwner | null) => boolean,
): { readonly target: string; readonly line: number | null } | null {
  if (!owns(owner) || !owner) return null;
  const reference = resolveActionableFileReference(path);
  if (!reference) return null;
  const normalizedPath = reference.path;
  const cwd = owner.item.cwd?.replaceAll("\\", "/").replace(/\/+$/, "");
  const target =
    !/^(?:\/|[a-z]:\/)/i.test(normalizedPath) && cwd
      ? `${cwd}/${normalizedPath
          .split("/")
          .filter((part: string) => part !== ".")
          .join("/")}`
      : normalizedPath;
  return { target, line: line ?? reference.line };
}

function resolveLocalFileProbeThreadId(owner: LocalFileReferenceOwner | null, getParentThreadId: (() => string | null) | null): string | null {
  const parentId =
    (typeof getParentThreadId === "function" ? getParentThreadId() : null) || owner?.item?.openedFromThreadId || owner?.item?.parentThreadId || null;
  // 侧边会话（含临时/已关闭/空闲释放侧边）与父会话共享工作区；沿用与 currentFileBrowserThreadId 一致的父会话身份探测。（LP-0610 按 6072e9be6 恢复）
  if (owner?.item?.viewKind === "side" && parentId) return parentId;
  return owner?.item?.id || null;
}

function probeLocalFileReferencePaths(params: {
  readonly paths: readonly string[];
  readonly options: { readonly includeKinds?: boolean } | null;
  readonly owner: LocalFileReferenceOwner | null;
  readonly threadId: string | null;
  readonly pathsProber: WorkspacePathsExistController | null;
  readonly owns: (owner: LocalFileReferenceOwner | null) => boolean;
}): Promise<Map<string, VerifiedFilePathVerdict> | null> {
  const { paths, options, owner, threadId, pathsProber, owns } = params;
  if (!owner || !threadId || typeof owner.item?.cwd !== "string" || !owner.item.cwd.trim() || !pathsProber?.supportsWorkspacePathsExist()) {
    return Promise.resolve(null);
  }
  const includeKinds = options?.includeKinds === true;
  const rawToNormalized = new Map<string, string | null>();
  const normalizedPaths: string[] = [];
  for (const raw of paths || []) {
    if (typeof raw !== "string" || !raw) continue;
    const reference = resolveActionableFileReference(raw);
    if (reference) {
      rawToNormalized.set(raw, reference.path);
      normalizedPaths.push(reference.path);
    } else {
      rawToNormalized.set(raw, null);
    }
  }
  if (!rawToNormalized.size) return Promise.resolve(new Map());
  if (!normalizedPaths.length) {
    const invalidMap = new Map<string, VerifiedFilePathVerdict>();
    for (const raw of rawToNormalized.keys()) invalidMap.set(raw, false);
    return Promise.resolve(invalidMap);
  }
  return pathsProber
    .probeWorkspacePathsExist({
      ownerKey: owner.key,
      threadId,
      paths: normalizedPaths,
      owns: () => owns(owner),
      includeKinds,
    })
    .then(resolved => {
      const mapped = new Map<string, VerifiedFilePathVerdict>();
      for (const [raw, normalized] of rawToNormalized) {
        if (normalized === null) mapped.set(raw, false);
        else if (resolved?.has(normalized)) mapped.set(raw, resolved.get(normalized)!);
      }
      return mapped;
    });
}

function buildLocalFileReferenceMenuOptions(params: {
  readonly path: string;
  readonly line: number | null;
  readonly capabilities: Partial<LocalFileCapabilitySnapshot> | null;
  readonly triggerNode: LocalFileTriggerLike | null;
  readonly owner: LocalFileReferenceOwner | null;
  readonly owns: (owner: LocalFileReferenceOwner | null) => boolean;
  readonly customOwner: boolean;
  readonly preview: (path: string, line?: number | null, owner?: LocalFileReferenceOwner | null) => void;
  readonly openFile: LocalFileReferenceActionsConfig["openFile"];
  readonly openIndependentWindow: LocalFileReferenceActionsConfig["openIndependentWindow"];
  readonly openBrowser: LocalFileReferenceActionsConfig["openBrowser"];
  readonly request: LocalFileReferenceActionsConfig["request"];
  readonly baseHref: LocalFileReferenceActionsConfig["baseHref"];
  readonly onNotice: LocalFileReferenceActionsConfig["onNotice"];
  readonly createOpening: LocalFileReferenceActionsConfig["createOpening"];
  readonly isAndroid: () => boolean;
  readonly isReadOnly: () => boolean;
  readonly isDesktop: LocalFileReferenceActionsConfig["isDesktop"];
  readonly isRemote: LocalFileReferenceActionsConfig["isRemote"];
  readonly isIndependentWindowAvailable: () => boolean;
  readonly canQuoteFile: LocalFileReferenceActionsConfig["canQuoteFile"];
  readonly onQuoteFile: LocalFileReferenceActionsConfig["onQuoteFile"];
  readonly onCopyText: (value: string) => void;
  readonly pathsProber: WorkspacePathsExistController | null;
  readonly getOwnerWorkspaceRoot: LocalFileReferenceActionsConfig["getOwnerWorkspaceRoot"];
}) {
  const {
    path,
    line,
    capabilities,
    triggerNode,
    owner,
    owns,
    customOwner,
    preview,
    openFile,
    openIndependentWindow,
    openBrowser,
    request,
    baseHref,
    onNotice,
    createOpening,
    isAndroid,
    isReadOnly,
    isDesktop,
    isRemote,
    isIndependentWindowAvailable,
    canQuoteFile,
    onQuoteFile,
    onCopyText,
    pathsProber,
    getOwnerWorkspaceRoot,
  } = params;
  const isOwned = () => owns(owner);
  const opening = createOpening ? createOpening(path, { getItem: () => (isOwned() && owner ? owner.item : null) }) : null;
  const showIndep = isIndependentWindowAvailable();
  const { fullPath, relativePath } = resolveCopyPaths(path, owner?.item.cwd || "", {
    linuxCwd: owner?.item.linuxCwd,
    wslDistribution: owner?.item.wslDistribution,
    knownRoot: owner?.key ? getOwnerWorkspaceRoot?.(owner.key) || "" : "",
  });
  const resolvedPreview = resolveLocalFilePreviewTarget(path, line, owner, owns);
  // 按 6072e9be6 恢复（LP-0297 / LP-0610）：旧位置 assets/harness/features/local-files.js:896-905；
  // 兜底阶段（capabilities 为空）优先识别触发节点 data-file-mention-dir="true" 或正文路径探活已落库的目录态，避免目录链接误放行打开项。
  const verifiedDir =
    !capabilities && owner?.key && pathsProber
      ? (() => {
          const ref = resolveActionableFileReference(path);
          const verified = ref ? pathsProber.peekVerifiedFilePath(owner.key, ref.path, { includeDirectories: true }) : null;
          return Boolean(verified && typeof verified === "object" && verified.kind === "directory");
        })()
      : false;
  const isDirectoryTarget = isTriggerDirectoryHint(triggerNode) || verifiedDir || capabilities?.kind === "directory";
  const quotePath = capabilities?.outsideWorkspace !== true ? capabilities?.workspaceRelativePath || relativePath : "";
  const allowQuote = Boolean(quotePath) && !isReadOnly() && (typeof canQuoteFile === "function" ? canQuoteFile() : typeof onQuoteFile === "function");
  const sourceProjectId = owner?.item.projectId || "";
  return buildLocalFileContextMenuOptions({
    valid: isOwned(),
    path,
    kind: isDirectoryTarget ? "directory" : "file",
    capabilities,
    android: isAndroid(),
    readOnly: isReadOnly(),
    ...(typeof isDesktop === "function" ? { isDesktop: isDesktop() } : {}),
    ...(typeof isRemote === "function" ? { isRemote: isRemote() } : {}),
    canOpenFile: !isDirectoryTarget && typeof openFile === "function",
    onOpenFile: () => {
      if (!isOwned()) return;
      maybeStageFileOpenMotionTrigger(triggerNode);
      preview(path, line, owner);
    },
    showIndependentWindow: showIndep,
    canOpenIndependentWindow: !isDirectoryTarget && isOwned() && Boolean(resolvedPreview),
    onOpenIndependentWindow: () => {
      const resolved = resolveLocalFilePreviewTarget(path, line, owner, owns);
      if (!resolved || !owner || !isIndependentWindowAvailable()) return;
      openIndependentWindow?.({
        kind: "file",
        path: resolved.target,
        threadId: owner.item.id,
        ...(resolved.line ? { line: resolved.line } : {}),
      });
    },
    // 按 6072e9be6 恢复（LP-0311）：旧位置 assets/harness/features/local-files.js:600-635；
    // 正文浏览器菜单入口不依赖正文预览回调，按 Android/桌面走对应平台入口并在执行前复核所属会话与授权身份。
    canOpenBrowser: !isDirectoryTarget && isOwned() && Boolean(resolvedPreview),
    onOpenBrowser: () => {
      const resolved = resolveLocalFilePreviewTarget(path, line, owner, owns);
      if (!resolved || !owner) return;
      const targetPath =
        isAndroid() && capabilities?.outsideWorkspace !== true && capabilities?.workspaceRelativePath ? capabilities.workspaceRelativePath : resolved.target;
      if (typeof openBrowser === "function") {
        openBrowser(targetPath, customOwner ? owner.item.id : null);
        return;
      }
      void openLocalFileInBrowser({
        path: targetPath,
        isAndroidContainer: isAndroid(),
        threadId: owner.item.id,
        capabilities,
        request,
        baseHref,
        onNotice,
      });
    },
    opening,
    canQuoteFile: allowQuote,
    onQuoteFile: onQuoteFile
      ? (relPath, info) => {
          if (isOwned()) onQuoteFile(relPath, info, sourceProjectId);
        }
      : null,
    fullPath,
    relativePath,
    onCopyFullPath: value => {
      if (isOwned()) onCopyText(value);
    },
    onCopyRelativePath: value => {
      if (isOwned()) onCopyText(value);
    },
  });
}

// 用户要求缓存正文恢复后文件菜单正常可用：渲染时只固定授权和所属会话，完整工作区身份在打开菜单或点击时读取。
// 不能永久捕获尚未返回的 thread，也不能让旧正文借用切换后的会话；每次打开的菜单仍固定自己的完整身份。
// 同文档侧边/子智能体面板通过 getThread/getThreadId 显式绑定自身会话身份，切主会话绝不串用。（LP-0135 按 6072e9be6 恢复）
export function createLocalFileReferenceActions(config: LocalFileReferenceActionsConfig) {
  const {
    getScope,
    getMainState,
    getRelatedSessionView = () => null,
    getPageLeaving = () => false,
    getThread = null,
    getThreadId = null,
    openFile = null,
    openIndependentWindow = null,
    openBrowser = null,
    request,
    baseHref,
    onNotice,
    createOpening = null,
    isAndroid = () => false,
    isReadOnly = () => false,
    isDesktop,
    isRemote,
    isIndependentWindowAvailable = () => false,
    canQuoteFile = null,
    onQuoteFile = null,
    onCopyText = () => {},
    pathsProber = null,
    getOwnerWorkspaceRoot = null,
    getParentThreadId = null,
  } = config;

  const scope = getScope();
  const customOwner = typeof getThread === "function" || typeof getThreadId === "function";
  const initialMain = getMainState();
  const sourceId = customOwner ? getThreadId?.() || getThread?.()?.id || null : !initialMain.creating ? initialMain.selectedId : null;

  const currentOwner = (): LocalFileReferenceOwner | null =>
    resolveLocalFileReferenceOwner({
      scope,
      sourceId,
      customOwner,
      getScope,
      getPageLeaving,
      getThreadId,
      getThread,
      getMainState,
      getRelatedSessionView,
    });

  const owns = (owner: LocalFileReferenceOwner | null): boolean => Boolean(owner) && currentOwner()?.key === owner?.key;

  const preview = (path: string, line: number | null = null, owner: LocalFileReferenceOwner | null = currentOwner()) => {
    const resolved = resolveLocalFilePreviewTarget(path, line, owner, owns);
    if (!resolved) return;
    openFile?.(resolved.target, resolved.line);
  };

  return {
    openFile: preview,
    canVerifyPaths: () => pathsProber?.supportsWorkspacePathsExist() === true,
    isOwnerReady: () => {
      const owner = currentOwner();
      // 跳过尚未补全 cwd 的初始 stub thread，避免按 cwd="" 发包后因真实 thread 到达产生 owner.key 漂移被丢弃。（LP-0610 按 6072e9be6 恢复）
      return Boolean(owner && typeof owner.item?.cwd === "string" && owner.item.cwd.trim().length > 0);
    },
    getOwnerKey: () => currentOwner()?.key ?? null,
    ownsKey: (expectedKey: string | null) => Boolean(expectedKey) && currentOwner()?.key === expectedKey,
    peekPathExists(path: string, options: { readonly includeDirectories?: boolean } | null = null): VerifiedFilePathVerdict | null {
      const owner = currentOwner();
      if (!owner || typeof owner.item?.cwd !== "string" || !owner.item.cwd.trim() || !pathsProber) return null;
      const reference = resolveActionableFileReference(path);
      return reference ? pathsProber.peekVerifiedFilePath(owner.key, reference.path, options) : false;
    },
    resolveImplicitFileRef(path: string, options: { readonly includeDirectories?: boolean } | null = null): VerifiedFilePathVerdict | null {
      return this.peekPathExists(path, options);
    },
    probePaths(paths: readonly string[], options: { readonly includeKinds?: boolean } | null = null): Promise<Map<string, VerifiedFilePathVerdict> | null> {
      const owner = currentOwner();
      const threadId = resolveLocalFileProbeThreadId(owner, getParentThreadId);
      return probeLocalFileReferencePaths({ paths, options, owner, threadId, pathsProber, owns });
    },
    getMenuOptions(
      path: string,
      line: number | null = null,
      capabilities: Partial<LocalFileCapabilitySnapshot> | null = null,
      triggerNode: LocalFileTriggerLike | null = null,
    ) {
      return buildLocalFileReferenceMenuOptions({
        path,
        line,
        capabilities,
        triggerNode,
        owner: currentOwner(),
        owns,
        customOwner,
        preview,
        openFile,
        openIndependentWindow,
        openBrowser,
        request,
        baseHref,
        onNotice,
        createOpening,
        isAndroid,
        isReadOnly,
        isDesktop,
        isRemote,
        isIndependentWindowAvailable,
        canQuoteFile,
        onQuoteFile,
        onCopyText,
        pathsProber,
        getOwnerWorkspaceRoot,
      });
    },
  };
}

export interface BuildLocalFileContextMenuInput {
  readonly valid?: boolean;
  readonly path?: string;
  readonly kind?: "file" | "directory" | "change";
  readonly status?: string;
  readonly size?: number | null;
  readonly capabilities?: (Partial<LocalFileCapabilitySnapshot> & { readonly openInCategory?: "text" | "nonText" | "none" }) | null;
  readonly android?: boolean;
  readonly readOnly?: boolean;
  readonly isDesktop?: boolean;
  readonly isRemote?: boolean;
  readonly canOpenFile?: boolean;
  readonly onOpenFile?: (() => void) | null;
  readonly showIndependentWindow?: boolean;
  readonly canOpenIndependentWindow?: boolean;
  readonly onOpenIndependentWindow?: (() => void) | null;
  readonly canOpenBrowser?: boolean;
  readonly onOpenBrowser?: (() => void) | null;
  readonly opening?: {
    readonly disabled?: boolean;
    readonly submenu?: readonly unknown[];
    readonly revealFile?: () => void;
    readonly openTarget?: (target: { readonly target: string }) => void;
    readonly [key: string]: unknown;
  } | null;
  readonly canQuoteFile?: boolean;
  readonly onQuoteFile?: ((relPath: string, info: { readonly isDirectory: boolean }) => void) | null;
  readonly fullPath?: string;
  readonly relativePath?: string;
  readonly onCopyFullPath?: ((value: string) => void) | null;
  readonly onCopyRelativePath?: ((value: string) => void) | null;
}

// 用户要求（UI-005）：不适用当前文件或场景的菜单项直接隐藏（不置灰占位），复制区上方无打开项时不渲染悬空分隔线。（LP-0186 按 6072e9be6 恢复）
// 按 6072e9be6 恢复（LP-0186）：旧位置 assets/harness/features/local-files.js:666-728，唯一委托 core/object-capabilities.js::buildWorkspaceTargetMenuDescriptors。
export function buildLocalFileContextMenuOptions({
  valid = true,
  path = "",
  kind = "file",
  status = "",
  size = null,
  capabilities = null,
  android = false,
  readOnly = false,
  isDesktop,
  isRemote,
  canOpenFile = true,
  onOpenFile = null,
  showIndependentWindow = false,
  canOpenIndependentWindow = valid,
  onOpenIndependentWindow = null,
  canOpenBrowser = valid,
  onOpenBrowser = null,
  opening = null,
  canQuoteFile = false,
  onQuoteFile = null,
  fullPath = "",
  relativePath = "",
  onCopyFullPath = null,
  onCopyRelativePath = null,
}: BuildLocalFileContextMenuInput = {}) {
  return buildWorkspaceTargetMenuDescriptors(
    {
      path: path || relativePath || fullPath,
      fullPath,
      relativePath,
      kind,
      status,
      size,
      capabilities: capabilities ?? undefined,
    },
    {
      valid,
      readOnly,
      android,
      ...(typeof isDesktop === "boolean" ? { isDesktop } : {}),
      ...(typeof isRemote === "boolean" ? { isRemote } : {}),
      canOpenFile,
      showIndependentWindow,
      canOpenIndependentWindow,
      canOpenBrowser,
      supportsOpenIn: Boolean(opening),
      supportsRevealInExplorer: Boolean(opening),
      openInDisabled: Boolean(opening?.disabled),
      opening: opening ?? undefined,
      canQuote: Boolean(canQuoteFile),
      normalizeRelativePath: normalizeWorkspaceRelativePath,
    },
    {
      onOpenFile: onOpenFile ?? undefined,
      onOpenIndependentWindow: onOpenIndependentWindow ?? undefined,
      onOpenBrowser: onOpenBrowser ?? undefined,
      onQuote: onQuoteFile ?? undefined,
      onCopyPath: onCopyFullPath ?? undefined,
      onCopyRelativePath: onCopyRelativePath ?? undefined,
      preserveInvalidItems: true,
    },
  );
}

// 用户要求缓存正文恢复后文件菜单正常可用：渲染时只固定授权和所属会话，完整工作区身份在打开菜单或点击时读取。
// 缺详情或工作区目录时归属身份为空（禁用菜单），详情补齐后恢复可用；跨目录、切会话或换授权后已打开菜单与子菜单闭包立即失效。（LP-0310 按 6072e9be6 恢复）
export function resolveLocalFileMenuOwnerKey(params: {
  readonly scopeKey: string | null;
  readonly authEpoch: number;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly effectiveThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly workspaceCwd: string;
}): string | null {
  const { scopeKey, authEpoch, creating, selectedThreadId, effectiveThreadId, selectedProjectId, workspaceCwd } = params;
  const cleanScope = typeof scopeKey === "string" ? scopeKey.trim() : "";
  const cleanCwd = typeof workspaceCwd === "string" ? workspaceCwd.trim() : "";
  if (!cleanScope || !cleanCwd) return null;
  if (creating) {
    if (!selectedProjectId) return null;
  } else if (!selectedThreadId || !effectiveThreadId) {
    return null;
  }
  return JSON.stringify([
    authEpoch,
    cleanScope,
    creating ? "create" : "thread",
    selectedThreadId ?? "",
    effectiveThreadId ?? "",
    selectedProjectId ?? "",
    cleanCwd,
  ]);
}

function normalizeWorkspaceRootForCacheKey(rawPath: string | null | undefined): string {
  const trimmed = typeof rawPath === "string" ? stripExtendedPathPrefix(rawPath).trim() : "";
  if (!trimmed) return "";
  const slashed = trimmed.replaceAll("\\", "/");
  const stripped = slashed.length > 1 ? slashed.replace(/\/+$/u, "") : slashed;
  const normalized = /^[a-z]:$/iu.test(stripped) ? `${stripped}/` : stripped || "/";
  return /^[a-z]:\//iu.test(normalized) ? `${normalized[0]!.toUpperCase()}${normalized.slice(1)}` : normalized;
}

/**
 * 工作区级路径存在性缓存作用域键：路径是否存在取决于工作区文件系统根（cwd / linuxCwd / wslDistribution）与授权代次，
 * 与具体 threadId 解耦，使同一项目下切换主会话或打开侧边会话可直接同步复用已验证的路径真值，避免退回第一层 <code> 闪烁。
 */
export function resolveWorkspacePathsExistOwnerKey(params: {
  readonly authEpoch: number;
  readonly workspaceCwd: string;
  readonly workspaceLinuxCwd?: string | null;
  readonly wslDistribution?: string | null;
}): string | null {
  const cleanCwd = normalizeWorkspaceRootForCacheKey(params.workspaceCwd);
  if (!cleanCwd) return null;
  const cleanLinuxCwd = normalizeWorkspaceRootForCacheKey(params.workspaceLinuxCwd);
  const cleanWsl = typeof params.wslDistribution === "string" ? params.wslDistribution.trim() : "";
  return JSON.stringify([params.authEpoch, cleanCwd, cleanLinuxCwd, cleanWsl]);
}

/**
 * 会话正文内本地文件链接右键菜单控制器（对齐 6072e9be6 features/local-files.js + UI-005）：
 * - 15s 文件能力缓存（/api/workspace/file-capabilities）+ 在途去重 + 悬停/右键按下预热；
 * - 跨端裁剪与固定项顺序：打开文件 → 独立窗口打开 → 浏览器打开 → 在 File Explorer 打开 → 打开方式（178px 预加载子菜单）→ 引用此文件到输入框 → 分隔线 → 复制路径 → 复制相对路径。
 */
export interface LocalFileContextMenuOption extends LocalFileMenuOption {
  readonly prefetchSubmenu?: () => Promise<readonly OpenInTargetItem[] | null> | null;
}

export interface LocalFileOpenInCache {
  readonly peek: (scopeKey: string, workspaceKey: string, filePath: string) => readonly OpenInTargetItem[] | null;
  readonly remember: (scopeKey: string, workspaceKey: string, filePath: string, targets: readonly OpenInTargetItem[]) => void;
  readonly forget: (scopeKey: string, filePath: string) => void;
  readonly prefetch: (
    scopeKey: string,
    workspaceKey: string,
    filePath: string,
    fetcher: () => Promise<{ readonly targets: readonly OpenInTargetItem[] }>,
  ) => Promise<readonly OpenInTargetItem[] | null> | null;
  readonly load: (
    scopeKey: string,
    workspaceKey: string,
    filePath: string,
    fetcher: () => Promise<{ readonly targets: readonly OpenInTargetItem[] }>,
    signal?: AbortSignal | null,
  ) => Promise<readonly OpenInTargetItem[]>;
  readonly clear: () => void;
}

// 按 6072e9be6 恢复（LP-0263）：旧位置 assets/harness/features/session/open-in.js:663-830；
// 打开方式二级菜单 30 秒单文件缓存、同工作区通用文本编辑器共享缓存（排除文件专属 defaultApp）与 prefetch/load 在途请求去重。
export function createLocalFileOpenInCache(options: { readonly now?: () => number; readonly ttlMs?: number } = {}): LocalFileOpenInCache {
  const getNow = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? OPEN_IN_SUBMENU_CACHE_TTL_MS;
  const targetsByKey = new Map<string, { readonly targets: readonly OpenInTargetItem[]; readonly at: number }>();
  const sharedEditorsByWorkspace = new Map<string, { readonly targets: readonly OpenInTargetItem[]; readonly at: number }>();
  const inFlightByKey = new Map<
    string,
    { readonly epoch: number; readonly promise: Promise<readonly OpenInTargetItem[]>; readonly signal: AbortSignal | null }
  >();
  let cacheEpoch = 0;

  const entryKey = (scopeKey: string, filePath: string) => `${scopeKey}::${filePath}`;

  const clear = () => {
    cacheEpoch += 1;
    targetsByKey.clear();
    sharedEditorsByWorkspace.clear();
    inFlightByKey.clear();
  };

  const remember = (scopeKey: string, workspaceKey: string, filePath: string, targets: readonly OpenInTargetItem[]) => {
    if (!scopeKey || !filePath) return;
    const key = entryKey(scopeKey, filePath);
    const at = getNow();
    targetsByKey.delete(key);
    targetsByKey.set(key, { targets, at });
    while (targetsByKey.size > OPEN_IN_SUBMENU_CACHE_MAX) {
      const oldest = targetsByKey.keys().next().value;
      if (oldest === undefined) break;
      targetsByKey.delete(oldest);
    }
    // 同一会话/工作区下的文本类文件共享通用编辑器列表（排除文件专属 defaultApp），
    // 让右键新文本文件展开「打开方式」时零闪现渲染通用编辑器，后台预加载返回后再静默补齐 defaultApp。（LP-0263 按 6072e9be6 恢复）
    if (workspaceKey) {
      const sharedEditors = targets.filter(item => item.target !== "defaultApp");
      if (sharedEditors.length > 0) {
        sharedEditorsByWorkspace.delete(workspaceKey);
        sharedEditorsByWorkspace.set(workspaceKey, { targets: sharedEditors, at });
        while (sharedEditorsByWorkspace.size > OPEN_IN_TEXT_EDITORS_CACHE_MAX) {
          const oldest = sharedEditorsByWorkspace.keys().next().value;
          if (oldest === undefined) break;
          sharedEditorsByWorkspace.delete(oldest);
        }
      }
    }
  };

  const forget = (scopeKey: string, filePath: string) => {
    if (!scopeKey || !filePath) return;
    const key = entryKey(scopeKey, filePath);
    targetsByKey.delete(key);
    inFlightByKey.delete(key);
  };

  const peek = (scopeKey: string, workspaceKey: string, filePath: string): readonly OpenInTargetItem[] | null => {
    if (!scopeKey || !filePath) return null;
    const key = entryKey(scopeKey, filePath);
    const hit = targetsByKey.get(key);
    if (hit) {
      if (getNow() - hit.at < ttlMs) return hit.targets;
      targetsByKey.delete(key);
    }
    if (workspaceKey) {
      const shared = sharedEditorsByWorkspace.get(workspaceKey);
      if (shared) {
        if (getNow() - shared.at < ttlMs) return shared.targets;
        sharedEditorsByWorkspace.delete(workspaceKey);
      }
    }
    return null;
  };

  const fetchShared = (
    scopeKey: string,
    workspaceKey: string,
    filePath: string,
    fetcher: () => Promise<{ readonly targets: readonly OpenInTargetItem[] }>,
    signal: AbortSignal | null = null,
  ): Promise<readonly OpenInTargetItem[]> => {
    const key = entryKey(scopeKey, filePath);
    const existing = inFlightByKey.get(key);
    if (existing && existing.epoch === cacheEpoch && !existing.signal?.aborted) {
      return awaitPromiseWithAbort(existing.promise, signal);
    }
    const epoch = cacheEpoch;
    let rawPromise: Promise<{ readonly targets: readonly OpenInTargetItem[] }>;
    try {
      rawPromise = Promise.resolve(fetcher());
    } catch (error) {
      rawPromise = Promise.reject(error);
    }
    const promise = rawPromise
      .then(
        res => {
          const targets = Array.isArray(res?.targets) ? res.targets : [];
          if (epoch === cacheEpoch) remember(scopeKey, workspaceKey, filePath, targets);
          return targets;
        },
        error => {
          if (!(error instanceof Error && error.name === "AbortError")) {
            forget(scopeKey, filePath);
          }
          throw error;
        },
      )
      .finally(() => {
        if (inFlightByKey.get(key)?.promise === promise) {
          inFlightByKey.delete(key);
        }
      });
    inFlightByKey.set(key, { epoch, promise, signal });
    signal?.addEventListener?.(
      "abort",
      () => {
        if (inFlightByKey.get(key)?.promise === promise) {
          inFlightByKey.delete(key);
        }
      },
      { once: true },
    );
    return promise;
  };

  const prefetch = (
    scopeKey: string,
    workspaceKey: string,
    filePath: string,
    fetcher: () => Promise<{ readonly targets: readonly OpenInTargetItem[] }>,
  ): Promise<readonly OpenInTargetItem[] | null> | null => {
    if (!scopeKey || !filePath) return null;
    const key = entryKey(scopeKey, filePath);
    const hit = targetsByKey.get(key);
    if (hit && getNow() - hit.at < ttlMs) return null;
    const existing = inFlightByKey.get(key);
    if (existing && existing.epoch === cacheEpoch && !existing.signal?.aborted) {
      return existing.promise;
    }
    return fetchShared(scopeKey, workspaceKey, filePath, fetcher, null).catch(() => null);
  };

  return {
    peek,
    remember,
    forget,
    prefetch,
    load: (scopeKey, workspaceKey, filePath, fetcher, signal = null) => fetchShared(scopeKey, workspaceKey, filePath, fetcher, signal),
    clear,
  };
}

const legacyOpenInCacheMapBridge = new WeakMap<Map<string, readonly OpenInTargetItem[]>, LocalFileOpenInCache>();

function resolveOpenInCacheAdapter(cache: LocalFileOpenInCache | Map<string, readonly OpenInTargetItem[]>): LocalFileOpenInCache {
  if (!(cache instanceof Map)) return cache;
  let bridged = legacyOpenInCacheMapBridge.get(cache);
  if (!bridged) {
    const inner = createLocalFileOpenInCache();
    bridged = {
      peek: (scopeKey, workspaceKey, filePath) => inner.peek(scopeKey, workspaceKey, filePath) ?? cache.get(`${scopeKey}::${filePath}`) ?? null,
      remember: (scopeKey, workspaceKey, filePath, targets) => {
        cache.set(`${scopeKey}::${filePath}`, targets);
        inner.remember(scopeKey, workspaceKey, filePath, targets);
      },
      forget: (scopeKey, filePath) => {
        cache.delete(`${scopeKey}::${filePath}`);
        inner.forget(scopeKey, filePath);
      },
      prefetch: (scopeKey, workspaceKey, filePath, fetcher) =>
        inner.prefetch(scopeKey, workspaceKey, filePath, async () => {
          const res = await fetcher();
          cache.set(`${scopeKey}::${filePath}`, res.targets);
          return res;
        }),
      load: async (scopeKey, workspaceKey, filePath, fetcher, signal) => {
        const targets = await inner.load(scopeKey, workspaceKey, filePath, fetcher, signal);
        cache.set(`${scopeKey}::${filePath}`, targets);
        return targets;
      },
      clear: () => {
        cache.clear();
        inner.clear();
      },
    };
    legacyOpenInCacheMapBridge.set(cache, bridged);
  }
  return bridged;
}

function buildOpenInWorkspaceKey(scopeKey: string, readerIdentity: ReaderTargetIdentity): string {
  if (!scopeKey) return "";
  const effectiveProjectId = readerIdentity.sourceProjectId ?? readerIdentity.projectId ?? "";
  const effectiveThreadId = readerIdentity.sourceThreadId ?? readerIdentity.threadId ?? "";
  const identity = effectiveProjectId ? `project:${effectiveProjectId}` : effectiveThreadId ? `thread:${effectiveThreadId}` : "";
  if (!identity) return "";
  return JSON.stringify([scopeKey, identity]);
}

interface LocalFileMenuOpenListenerContext {
  readonly isAndroidContainer: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly creating: boolean;
  readonly viewKind: string | null;
  readonly parentThreadId: string | null;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}

interface LocalFileMenuRuntimeStore {
  ownerKey: string | null;
  pathsOwnerKey: string | null;
  transport: RuntimeTransport;
  workspaceFileCapabilities: boolean;
  workspacePathsExist: boolean;
  activeDeferredHost: DeferredLocalFileMenuHost | null;
  openListenerCtx: LocalFileMenuOpenListenerContext;
  mounted: boolean;
  readonly openInCache: LocalFileOpenInCache;
  readonly deferredController: ReturnType<typeof createDeferredFileMenuController<HTMLElement, LocalFileMenuOption>>;
  readonly pathsExistController: WorkspacePathsExistController;
}

function createLocalFileMenuRuntimeStore(params: {
  readonly ownerKey: string | null;
  readonly pathsOwnerKey: string | null;
  readonly transport: RuntimeTransport;
  readonly workspaceFileCapabilities: boolean;
  readonly workspacePathsExist: boolean;
  readonly skipGlobalOpenListener: boolean;
  readonly openListenerCtx: LocalFileMenuOpenListenerContext;
}): LocalFileMenuRuntimeStore {
  const store: LocalFileMenuRuntimeStore = {
    ownerKey: params.ownerKey,
    pathsOwnerKey: params.pathsOwnerKey,
    transport: params.transport,
    workspaceFileCapabilities: params.workspaceFileCapabilities,
    workspacePathsExist: params.workspacePathsExist,
    activeDeferredHost: null,
    openListenerCtx: params.openListenerCtx,
    mounted: true,
    openInCache: createLocalFileOpenInCache(),
    deferredController: null as unknown as ReturnType<typeof createDeferredFileMenuController<HTMLElement, LocalFileMenuOption>>,
    pathsExistController: null as unknown as WorkspacePathsExistController,
  };

  const deferredController = createDeferredFileMenuController<HTMLElement, LocalFileMenuOption>({
    // 按 6072e9be6 恢复（LP-0297）：旧位置 assets/harness/features/local-files.js:507,613,634；
    // 受 session.capabilities.workspaceFileCapabilities 开关控制，未开启时不发 /api/workspace/file-capabilities。
    canProbe: () => store.workspaceFileCapabilities === true,
    requestCapabilities: (payload, signal) =>
      store.transport.request<Record<string, unknown>>("/api/workspace/file-capabilities", {
        method: "POST",
        body: payload,
        signal: signal ?? undefined,
      }),
    host: {
      isActive: () => store.activeDeferredHost?.isActive() ?? false,
      getActiveTrigger: () => store.activeDeferredHost?.getActiveTrigger() ?? null,
      isSubmenuOpen: () => store.activeDeferredHost?.isSubmenuOpen() ?? false,
      open: (trigger, options, position) => store.activeDeferredHost?.open(trigger as HTMLAnchorElement, options, position) ?? false,
      update: (trigger, options) => store.activeDeferredHost?.update(trigger as HTMLAnchorElement, options) ?? false,
      close: () => {
        store.activeDeferredHost?.close();
      },
    },
  });

  // 同传输实例的侧边/子智能体面板（skipGlobalOpenListener: true）共享主宿主的工作区路径控制器，禁止覆盖全局 activePathsExistController。
  const pathsExistController =
    params.skipGlobalOpenListener && activePathsExistController && activePathsExistTransport === params.transport
      ? activePathsExistController
      : createWorkspacePathsExistController({
          isSupported: () => store.workspacePathsExist === true,
          request: (endpoint, init) => store.transport.request(endpoint, init),
        });
  if (!params.skipGlobalOpenListener) {
    activePathsExistController = pathsExistController;
    activePathsExistTransport = params.transport;
  }

  return Object.assign(store, { deferredController, pathsExistController });
}

function syncLocalFileMenuRuntimeStore(
  store: LocalFileMenuRuntimeStore,
  snapshot: {
    readonly ownerKey: string | null;
    readonly pathsOwnerKey: string | null;
    readonly transport: RuntimeTransport;
    readonly workspaceFileCapabilities: boolean;
    readonly workspacePathsExist: boolean;
    readonly skipGlobalOpenListener: boolean;
    readonly openListenerCtx: LocalFileMenuOpenListenerContext;
  },
): void {
  store.ownerKey = snapshot.ownerKey;
  store.pathsOwnerKey = snapshot.pathsOwnerKey;
  store.transport = snapshot.transport;
  store.workspaceFileCapabilities = snapshot.workspaceFileCapabilities;
  store.workspacePathsExist = snapshot.workspacePathsExist;
  store.openListenerCtx = snapshot.openListenerCtx;
  if (!snapshot.skipGlobalOpenListener) {
    activePathsExistController = store.pathsExistController;
    activePathsExistTransport = snapshot.transport;
  }
}

function buildLocalFileMenuCapabilityPayload(params: {
  readonly path: string;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly viewKind: string | null;
  readonly parentThreadId: string | null;
  readonly extra?: Record<string, unknown>;
}): Record<string, unknown> | null {
  const clean = params.path.trim();
  if (!clean) return null;
  const resolvedThreadId = resolveEffectiveFileBrowserThreadId({
    creating: params.creating,
    selectedThreadId: params.selectedThreadId,
    viewKind: params.viewKind,
    parentThreadId: params.parentThreadId,
  });
  if (!params.creating && resolvedThreadId) return { threadId: resolvedThreadId, path: clean, ...(params.extra ?? {}) };
  if (params.creating && params.selectedProjectId) return { projectId: params.selectedProjectId, path: clean, ...(params.extra ?? {}) };
  return null;
}

// 按 6072e9be6 恢复（LP-0311）：旧位置 assets/harness/features/local-files.js:612-615；
// 相对路径结合当前 workspaceCwd 解析为完整路径后再交给平台浏览器入口（Android 仍优先保留工作区相对路径）。
function openLocalFileMenuBrowser(params: {
  readonly path: string;
  readonly capabilities: LocalFileCapabilitySnapshot | null;
  readonly workspaceCwd: string;
  readonly creating: boolean;
  readonly selectedThreadId: string | null;
  readonly selectedProjectId: string | null;
  readonly viewKind: string | null;
  readonly parentThreadId: string | null;
  readonly isAndroidContainer: boolean;
  readonly transport: RuntimeTransport;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}): void {
  const normalized = params.path.trim().replaceAll("\\", "/");
  const cleanCwd = params.workspaceCwd.replaceAll("\\", "/").replace(/\/+$/, "");
  const resolvedPath =
    !/^(?:\/|[a-z]:\/)/i.test(normalized) && cleanCwd
      ? `${cleanCwd}/${normalized
          .split("/")
          .filter(part => part && part !== ".")
          .join("/")}`
      : normalized;
  const resolvedThreadId = resolveEffectiveFileBrowserThreadId({
    creating: params.creating,
    selectedThreadId: params.selectedThreadId,
    viewKind: params.viewKind,
    parentThreadId: params.parentThreadId,
  });
  void openLocalFileInBrowser({
    path: resolvedPath || params.path,
    isAndroidContainer: params.isAndroidContainer,
    threadId: resolvedThreadId,
    projectId: params.creating ? params.selectedProjectId : null,
    capabilities: params.capabilities,
    request: (endpoint, init) => params.transport.request(endpoint, init),
    onNotice: params.onShowNotice,
  });
}

async function launchVerifiedLocalFileOpenInTarget(params: {
  readonly reader: ReaderController;
  readonly readerIdentity: ReaderTargetIdentity;
  readonly path: string;
  readonly targetId: string;
  readonly isStillOwned: () => boolean;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}): Promise<void> {
  // 按 6072e9be6 恢复（LP-0335）：旧位置 assets/harness/features/session/open-in.js:797-807；
  // 启动前先强制复核该文件真实可用目标与文件路径一致性，再经持久幂等键发起启动，且不改写工作区首选应用。
  try {
    const verified = await params.reader.loadOpenInTargets(params.readerIdentity, params.path, { force: true });
    if (!params.isStillOwned()) return;
    const chosen = verified.targets.find(item => item.target === params.targetId);
    if (!chosen) {
      throw new Error("该应用已不可用，请重新选择打开方式。");
    }
    await params.reader.openInApplication(params.readerIdentity, chosen.target, { path: params.path });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return;
    params.onShowNotice(err instanceof Error ? err.message : "无法打开应用", true);
  }
}

function buildLocalFileOpenInSubmenuOptions(params: {
  readonly path: string;
  readonly targets: readonly OpenInTargetItem[];
  readonly capturedOwnerKey: string | null;
  readonly getLatestOwnerKey: () => string | null;
  readonly explorerIconFallback: string | null | undefined;
  readonly reader: ReaderController;
  readonly readerIdentity: ReaderTargetIdentity;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}): readonly LocalFileMenuOption[] {
  const { path, targets, capturedOwnerKey, getLatestOwnerKey, explorerIconFallback, reader, readerIdentity, onShowNotice } = params;
  const visibleTargets = targets.filter(item => item.target !== "fileManager" && item.target !== "explorer");
  if (visibleTargets.length === 0) {
    return [{ value: "open-with-empty", label: "未检测到可用应用", disabled: true }];
  }
  const isStillOwned = () => Boolean(capturedOwnerKey) && getLatestOwnerKey() === capturedOwnerKey;
  return visibleTargets.map(target => ({
    value: `open-with-${target.target}`,
    label: target.label,
    iconNode: renderOpenInTargetIcon(target, "size-[1em]", explorerIconFallback),
    disabled: target.disabled === true,
    action: () => {
      if (!isStillOwned()) return;
      void launchVerifiedLocalFileOpenInTarget({
        reader,
        readerIdentity,
        path,
        targetId: target.target,
        isStillOwned,
        onShowNotice,
      });
    },
  }));
}

function buildLocalFileMenuOptionsForCapabilities(params: {
  readonly scopeKey: string | null;
  readonly path: string;
  readonly line: number | null;
  readonly cap: LocalFileCapabilitySnapshot | null;
  readonly capturedOwnerKey: string | null;
  readonly triggerNode: LocalFileTriggerLike | null;
  readonly store: LocalFileMenuRuntimeStore;
  readonly workspaceCwd: string;
  readonly workspaceLinuxCwd: string | null;
  readonly wslDistribution: string | null;
  readonly sourceProjectId: string | null;
  readonly selectedProjectId: string | null;
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer: boolean;
  readonly workspaceOpenIn: boolean;
  readonly readOnly: boolean;
  readonly creating: boolean;
  readonly effectiveThreadId: string | null;
  readonly explorerIconFallback: string | null | undefined;
  readonly reader: ReaderController;
  readonly readerIdentity: ReaderTargetIdentity;
  readonly onOpenFile: (path: string, line?: number | null) => void;
  readonly onOpenIndependentWindow?: (path: string, line?: number | null) => void;
  readonly onOpenBrowser: (path: string, cap: LocalFileCapabilitySnapshot | null) => void;
  readonly onQuoteFileMention: (path: string, isDir: boolean, sourceProjectId?: string) => void;
  readonly onCopyText: (value: string) => void;
  readonly onShowNotice: (message: string, isError?: boolean) => void;
}): readonly LocalFileMenuOption[] {
  const {
    scopeKey,
    path,
    line,
    cap,
    capturedOwnerKey,
    triggerNode,
    store,
    workspaceCwd,
    workspaceLinuxCwd,
    wslDistribution,
    sourceProjectId,
    selectedProjectId,
    isDesktopClient,
    isAndroidContainer,
    workspaceOpenIn,
    readOnly,
    creating,
    effectiveThreadId,
    explorerIconFallback,
    reader,
    readerIdentity,
    onOpenFile,
    onOpenIndependentWindow,
    onOpenBrowser,
    onQuoteFileMention,
    onCopyText,
    onShowNotice,
  } = params;
  if (!scopeKey || !path.trim()) return [];
  const isOwned = () => Boolean(capturedOwnerKey) && store.ownerKey === capturedOwnerKey;
  // 用户要求（UI-005）：按真实文件能力与场景隐藏不适用项，保持固定顺序；
  // 目录链接禁止误放行「打开文件」或独立文件预览窗口；
  // 浏览器打开沿用 Android 内置/其他端系统默认浏览器，复制均不附加行号，旧会话/授权的操作不得借用当前身份。（LP-0608 / LP-0297 按 6072e9be6 恢复）
  const isDirectory = isTriggerDirectoryHint(triggerNode) || cap?.kind === "directory";
  const { fullPath, relativePath } = resolveCopyPaths(path, workspaceCwd, {
    linuxCwd: workspaceLinuxCwd,
    wslDistribution,
    knownRoot: capturedOwnerKey ? store.deferredController.getOwnerWorkspaceRoot(capturedOwnerKey) || "" : "",
  });
  const quotePath = cap?.outsideWorkspace !== true ? cap?.workspaceRelativePath || relativePath : "";
  const resolvedSourceProjectId = (sourceProjectId ?? selectedProjectId ?? "").trim() || undefined;
  const hasDistinctRelative = Boolean(relativePath && relativePath !== fullPath);
  const allowDesktopHost = isDesktopClient && !isAndroidContainer;
  const showIndependentWindow = independentWindowAvailable({ isDesktopClient: allowDesktopHost }) && Boolean(onOpenIndependentWindow);
  const opening =
    allowDesktopHost && workspaceOpenIn
      ? {
          disabled: !isOwned(),
          revealFile: () => {
            // 按 6072e9be6 恢复（LP-0135）：旧菜单动作执行前校验当前活动会话/授权身份仍匹配，切回父会话或换授权后立即失效。
            if (!isOwned()) return;
            void reader.openInApplication(readerIdentity, "fileManager", { path }).catch(err => {
              onShowNotice(err instanceof Error ? err.message : "无法在 File Explorer 中打开", true);
            });
          },
        }
      : null;

  // 按 6072e9be6 恢复（LP-0186 / LP-0135 / LP-0411）：统一经 buildWorkspaceTargetMenuDescriptors 动态裁剪，并绑定所属身份校验。
  const descriptors = buildLocalFileContextMenuOptions({
    valid: isOwned(),
    path,
    kind: isDirectory ? "directory" : "file",
    capabilities: cap,
    android: isAndroidContainer,
    readOnly,
    isDesktop: allowDesktopHost,
    isRemote: !isDesktopClient && !isAndroidContainer,
    canOpenFile: !isDirectory,
    onOpenFile: () => {
      if (!isOwned()) return;
      maybeStageFileOpenMotionTrigger(triggerNode);
      onOpenFile(path, line);
    },
    showIndependentWindow,
    canOpenIndependentWindow: !isDirectory && showIndependentWindow && isOwned(),
    onOpenIndependentWindow: onOpenIndependentWindow
      ? () => {
          if (isOwned()) onOpenIndependentWindow(path, line);
        }
      : null,
    // P0-4 安全边界：系统默认浏览器仅允许本机桌面端触发（Android 走内置浏览器），远程网页/PWA 统一收口为 false。
    canOpenBrowser: !isDirectory && isOwned() && (isAndroidContainer ? !creating && Boolean(effectiveThreadId) : allowDesktopHost && !readOnly),
    onOpenBrowser: () => {
      if (isOwned()) onOpenBrowser(path, cap);
    },
    opening,
    canQuoteFile: !readOnly && Boolean(quotePath),
    onQuoteFile: (relPath, info) => {
      if (isOwned()) onQuoteFileMention(relPath, info.isDirectory, resolvedSourceProjectId);
    },
    fullPath,
    relativePath: hasDistinctRelative ? relativePath : "",
    onCopyFullPath: value => {
      if (isOwned()) onCopyText(value);
    },
    onCopyRelativePath: value => {
      if (isOwned()) onCopyText(value);
    },
  });

  return mapDescriptorsToLocalFileMenuOptions({
    descriptors,
    scopeKey: scopeKey ?? "",
    path,
    explorerIconFallback,
    openInCache: store.openInCache,
    reader,
    readerIdentity,
    isOwned,
    mapOpenInTargetsToSubmenu: (targetPath, targets) =>
      buildLocalFileOpenInSubmenuOptions({
        path: targetPath,
        targets,
        capturedOwnerKey,
        getLatestOwnerKey: () => store.ownerKey,
        explorerIconFallback,
        reader,
        readerIdentity,
        onShowNotice,
      }),
  });
}

function useLocalFileMenuLifecycle(params: {
  readonly scopeKey: string | null;
  readonly authEpoch: number;
  readonly skipGlobalOpenListener: boolean;
  readonly transport: RuntimeTransport;
  readonly storeRef: { readonly current: LocalFileMenuRuntimeStore | null };
}): void {
  const { scopeKey, authEpoch, skipGlobalOpenListener, transport, storeRef } = params;

  useEffect(() => {
    if (skipGlobalOpenListener) return;
    return installLocalFileOpenListener({
      isAndroidContainer: () => storeRef.current?.openListenerCtx.isAndroidContainer ?? false,
      getSelectedThreadId: () => storeRef.current?.openListenerCtx.selectedThreadId ?? null,
      getSelectedProjectId: () => storeRef.current?.openListenerCtx.selectedProjectId ?? null,
      isCreating: () => storeRef.current?.openListenerCtx.creating ?? false,
      getViewKind: () => storeRef.current?.openListenerCtx.viewKind ?? null,
      getParentThreadId: () => storeRef.current?.openListenerCtx.parentThreadId ?? null,
      request: (endpoint, init) => storeRef.current!.transport.request(endpoint, init),
      onNotice: (message, isError) => storeRef.current?.openListenerCtx.onShowNotice(message, isError),
    });
  }, [skipGlobalOpenListener, storeRef]);

  useEffect(() => {
    const store = storeRef.current;
    if (!store) return;
    store.mounted = true;
    const ownedController = store.pathsExistController;
    // StrictMode 二次挂载或热更新时重新登记宿主工作区路径控制器，防止 cleanup 置空后侧边面板失联。
    if (!skipGlobalOpenListener && ownedController) {
      activePathsExistController = ownedController;
      activePathsExistTransport = transport;
    }
    return () => {
      store.mounted = false;
      if (!skipGlobalOpenListener && activePathsExistController === ownedController) {
        activePathsExistController = null;
        activePathsExistTransport = null;
      }
    };
  }, [skipGlobalOpenListener, storeRef, transport]);

  // 严格分离「会话标签切换（scopeKey）」与「授权代次变更（authEpoch）」生命周期：
  // 1) 切换会话仅取消上一会话尚未弹出的右键等待菜单，绝不清空工作区路径缓存（防止父级 useEffect 后于子级 HtmlBlockView 执行时误杀同轮在途探活批次）；
  // 2) 仅在授权代次真正变化时清空全部能力与路径缓存（跳过首次挂载，避免首帧误递增 epoch）。
  const prevScopeKeyRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    storeRef.current?.deferredController.cancelPending();
  }, [scopeKey, storeRef]);

  const prevAuthEpochRef = useRef(authEpoch);
  useEffect(() => {
    if (prevAuthEpochRef.current === authEpoch) return;
    prevAuthEpochRef.current = authEpoch;
    const store = storeRef.current;
    if (!store) return;
    store.openInCache.clear();
    store.deferredController.cancelPending();
    store.deferredController.invalidateCache();
    if (!skipGlobalOpenListener || store.pathsExistController !== activePathsExistController) {
      store.pathsExistController.invalidate();
    }
  }, [authEpoch, skipGlobalOpenListener, storeRef]);
}

function useLocalFileMenuActions(params: {
  readonly menuParams: UseLocalFileContextMenuParams;
  readonly effectiveThreadId: string | null;
  readonly currentOwnerKey: string | null;
  readonly storeRef: { readonly current: LocalFileMenuRuntimeStore | null };
}) {
  const { menuParams, effectiveThreadId, currentOwnerKey, storeRef } = params;
  const {
    scopeKey,
    readerIdentity,
    workspaceCwd,
    workspaceLinuxCwd = null,
    wslDistribution = null,
    isDesktopClient,
    isAndroidContainer,
    workspaceOpenIn,
    explorerIconFallback,
    readOnly,
    creating,
    selectedThreadId,
    selectedProjectId,
    sourceProjectId = null,
    parentThreadId = null,
    viewKind = null,
    transport,
    reader,
    onOpenFile,
    onOpenIndependentWindow,
    onQuoteFileMention,
    onCopyText,
    onShowNotice,
  } = menuParams;

  const buildPayload = useCallback(
    (path: string, extra: Record<string, unknown> = {}): Record<string, unknown> | null =>
      buildLocalFileMenuCapabilityPayload({ path, creating, selectedThreadId, selectedProjectId, viewKind, parentThreadId, extra }),
    [creating, parentThreadId, selectedProjectId, selectedThreadId, viewKind],
  );

  const probeCapabilities = useCallback(
    async (path: string): Promise<LocalFileCapabilitySnapshot | null> => {
      const store = storeRef.current;
      if (!store || !store.workspaceFileCapabilities) return null;
      const key = `${currentOwnerKey ?? ""}::${path}`;
      const deferredHit = store.deferredController.peekCache(key);
      if (deferredHit) return deferredHit;
      const body = buildPayload(path, { kind: "file", pathBase: "cwd" });
      if (!body) return null;
      const prefetchPromise = store.deferredController.prefetch({
        cacheKey: key,
        payload: body,
        ownerKey: currentOwnerKey ?? "",
        requestedPath: path,
      });
      if (!prefetchPromise) return null;
      return prefetchPromise.catch(() => null);
    },
    [buildPayload, currentOwnerKey, storeRef],
  );

  const prefetchFileContextMenu = useCallback(
    (path: string) => {
      if (!scopeKey || !path.trim()) return;
      void probeCapabilities(path);
      if (isDesktopClient && workspaceOpenIn) {
        const workspaceKey = buildOpenInWorkspaceKey(scopeKey, readerIdentity);
        void storeRef.current?.openInCache.prefetch(scopeKey, workspaceKey, path, () => reader.loadOpenInTargets(readerIdentity, path));
      }
    },
    [isDesktopClient, probeCapabilities, reader, readerIdentity, scopeKey, storeRef, workspaceOpenIn],
  );

  const openBrowser = useCallback(
    (path: string, capabilities: LocalFileCapabilitySnapshot | null = null) => {
      openLocalFileMenuBrowser({
        path,
        capabilities,
        workspaceCwd,
        creating,
        selectedThreadId,
        selectedProjectId,
        viewKind,
        parentThreadId,
        isAndroidContainer,
        transport,
        onShowNotice,
      });
    },
    [creating, isAndroidContainer, onShowNotice, parentThreadId, selectedProjectId, selectedThreadId, transport, viewKind, workspaceCwd],
  );

  const buildMenuOptionsForCapabilities = useCallback(
    (
      path: string,
      line: number | null,
      cap: LocalFileCapabilitySnapshot | null,
      capturedOwnerKey: string | null,
      triggerNode: LocalFileTriggerLike | null = null,
    ): readonly LocalFileMenuOption[] => {
      const store = storeRef.current;
      if (!store) return [];
      return buildLocalFileMenuOptionsForCapabilities({
        scopeKey,
        path,
        line,
        cap,
        capturedOwnerKey,
        triggerNode,
        store,
        workspaceCwd,
        workspaceLinuxCwd,
        wslDistribution,
        sourceProjectId,
        selectedProjectId,
        isDesktopClient,
        isAndroidContainer,
        workspaceOpenIn,
        readOnly,
        creating,
        effectiveThreadId,
        explorerIconFallback,
        reader,
        readerIdentity,
        onOpenFile,
        onOpenIndependentWindow,
        onOpenBrowser: openBrowser,
        onQuoteFileMention,
        onCopyText,
        onShowNotice,
      });
    },
    [
      creating,
      effectiveThreadId,
      explorerIconFallback,
      isAndroidContainer,
      isDesktopClient,
      onCopyText,
      onOpenFile,
      onOpenIndependentWindow,
      onQuoteFileMention,
      onShowNotice,
      openBrowser,
      readOnly,
      reader,
      readerIdentity,
      scopeKey,
      selectedProjectId,
      sourceProjectId,
      storeRef,
      workspaceCwd,
      workspaceLinuxCwd,
      workspaceOpenIn,
      wslDistribution,
    ],
  );

  const getFileMenuOptions = useCallback(
    (path: string, line: number | null, triggerNode: LocalFileTriggerLike | null = null): readonly LocalFileMenuOption[] => {
      if (!scopeKey || !path.trim()) return [];
      const cacheKey = `${currentOwnerKey ?? ""}::${path}`;
      const cap = storeRef.current?.deferredController.peekCache(cacheKey) ?? null;
      return buildMenuOptionsForCapabilities(path, line, cap, currentOwnerKey, triggerNode);
    },
    [buildMenuOptionsForCapabilities, currentOwnerKey, scopeKey, storeRef],
  );

  const openDeferredFileMenu = useCallback(
    (
      link: HTMLAnchorElement,
      path: string,
      line: number | null,
      position: { x: number; y: number } | null,
      host: DeferredLocalFileMenuHost,
      onOpened?: () => void,
    ) => {
      const store = storeRef.current;
      if (!store || !scopeKey || !path.trim()) return () => {};
      const capturedOwnerKey = currentOwnerKey;
      const payload = buildPayload(path, { kind: "file", pathBase: "cwd" });
      const cacheKey = `${capturedOwnerKey ?? ""}::${path}`;
      store.activeDeferredHost = host;
      return openDeferredMenuWithClose(store.deferredController, host, {
        trigger: link,
        position,
        // 遵循 markdown.js 防误关约定：AI 流式输出或图片排版引发 .messages 自动滚屏时不得吞掉正文文件右键菜单。
        cancelOnScroll: false,
        owns: () => Boolean(capturedOwnerKey) && store.ownerKey === capturedOwnerKey,
        buildOptions: capabilities => buildMenuOptionsForCapabilities(path, line, capabilities, capturedOwnerKey, link),
        probe: payload ? { cacheKey, payload, ownerKey: capturedOwnerKey ?? "", requestedPath: path } : null,
        onOpen: () => onOpened?.(),
      });
    },
    [buildMenuOptionsForCapabilities, buildPayload, currentOwnerKey, scopeKey, storeRef],
  );

  const cancelPendingFileContextMenu = useCallback(() => storeRef.current?.deferredController.cancelPending() ?? false, [storeRef]);

  return {
    getFileMenuOptions,
    prefetchFileContextMenu,
    openBrowser,
    openDeferredFileMenu,
    cancelPendingFileContextMenu,
  };
}

export function useLocalFileContextMenu(params: UseLocalFileContextMenuParams) {
  const {
    scopeKey,
    authEpoch,
    workspaceCwd,
    workspaceLinuxCwd = null,
    wslDistribution = null,
    isAndroidContainer,
    workspaceFileCapabilities = true,
    workspacePathsExist = false,
    creating,
    selectedThreadId,
    selectedProjectId,
    parentThreadId = null,
    viewKind = null,
    skipGlobalOpenListener = false,
    transport,
    onShowNotice,
  } = params;

  const effectiveThreadId = resolveEffectiveFileBrowserThreadId({
    creating,
    selectedThreadId,
    viewKind,
    parentThreadId,
  });
  const currentOwnerKey = resolveLocalFileMenuOwnerKey({
    scopeKey,
    authEpoch,
    creating,
    selectedThreadId,
    effectiveThreadId,
    selectedProjectId,
    workspaceCwd,
  });
  const currentPathsOwnerKey = resolveWorkspacePathsExistOwnerKey({
    authEpoch,
    workspaceCwd,
    workspaceLinuxCwd,
    wslDistribution,
  });

  const storeRef = useRef<LocalFileMenuRuntimeStore | null>(null);
  const nextOpenListenerCtx: LocalFileMenuOpenListenerContext = {
    isAndroidContainer,
    selectedThreadId,
    selectedProjectId,
    creating,
    viewKind,
    parentThreadId,
    onShowNotice,
  };
  if (storeRef.current === null) {
    storeRef.current = createLocalFileMenuRuntimeStore({
      ownerKey: currentOwnerKey,
      pathsOwnerKey: currentPathsOwnerKey,
      transport,
      workspaceFileCapabilities,
      workspacePathsExist,
      skipGlobalOpenListener,
      openListenerCtx: nextOpenListenerCtx,
    });
  } else {
    // 保持与原渲染期 ref 同步更新一致，确保子组件效应与紧随 commit 的右键/驱动调用立即可见最新身份与传输句柄。
    syncLocalFileMenuRuntimeStore(storeRef.current, {
      ownerKey: currentOwnerKey,
      pathsOwnerKey: currentPathsOwnerKey,
      transport,
      workspaceFileCapabilities,
      workspacePathsExist,
      skipGlobalOpenListener,
      openListenerCtx: nextOpenListenerCtx,
    });
  }

  useLocalFileMenuLifecycle({
    scopeKey,
    authEpoch,
    skipGlobalOpenListener,
    transport,
    storeRef,
  });

  const menuActions = useLocalFileMenuActions({
    menuParams: params,
    effectiveThreadId,
    currentOwnerKey,
    storeRef,
  });

  registerDeferredLocalFileMenuDriver(menuActions.getFileMenuOptions, menuActions.openDeferredFileMenu);

  const canVerifyPaths = useCallback(() => storeRef.current?.pathsExistController.supportsWorkspacePathsExist() === true, []);
  const peekPathExists = useCallback(
    (path: string, options: { readonly includeDirectories?: boolean } | null = null): VerifiedFilePathVerdict | null => {
      const store = storeRef.current;
      if (!currentOwnerKey || !currentPathsOwnerKey || !store) return null;
      const reference = resolveActionableFileReference(path);
      return reference ? store.pathsExistController.peekVerifiedFilePath(currentPathsOwnerKey, reference.path, options) : false;
    },
    [currentOwnerKey, currentPathsOwnerKey],
  );
  const probePaths = useCallback(
    (paths: readonly string[], options: { readonly includeKinds?: boolean } | null = null): Promise<Map<string, VerifiedFilePathVerdict> | null> => {
      const store = storeRef.current;
      if (!currentOwnerKey || !currentPathsOwnerKey || !effectiveThreadId || !store?.pathsExistController.supportsWorkspacePathsExist()) {
        return Promise.resolve(null);
      }
      const capturedPathsOwnerKey = currentPathsOwnerKey;
      return store.pathsExistController.probeWorkspacePathsExist({
        ownerKey: capturedPathsOwnerKey,
        threadId: effectiveThreadId,
        paths,
        owns: () => store.mounted && store.pathsOwnerKey === capturedPathsOwnerKey,
        includeKinds: options?.includeKinds === true,
      });
    },
    [currentOwnerKey, currentPathsOwnerKey, effectiveThreadId],
  );
  const invalidateFileMenuCapabilities = useCallback(() => {
    const store = storeRef.current;
    if (!store) return;
    store.openInCache.clear();
    store.deferredController.invalidateCache();
    store.pathsExistController.invalidate();
  }, []);

  return {
    ...menuActions,
    canVerifyPaths,
    peekPathExists,
    probePaths,
    pathsOwnerKey: currentPathsOwnerKey,
    invalidateFileMenuCapabilities,
  };
}

export function mapDescriptorsToLocalFileMenuOptions(params: {
  readonly descriptors: ReturnType<typeof buildLocalFileContextMenuOptions>;
  readonly scopeKey: string;
  readonly path: string;
  readonly explorerIconFallback: string | null | undefined;
  readonly openInCache: LocalFileOpenInCache | Map<string, readonly OpenInTargetItem[]>;
  readonly reader: ReaderController;
  readonly readerIdentity: ReaderTargetIdentity;
  readonly isOwned?: () => boolean;
  readonly mapOpenInTargetsToSubmenu: (path: string, targets: readonly OpenInTargetItem[]) => readonly LocalFileMenuOption[];
}): readonly LocalFileContextMenuOption[] {
  const { descriptors, scopeKey, path, explorerIconFallback, openInCache, reader, readerIdentity, isOwned, mapOpenInTargetsToSubmenu } = params;
  const openInAdapter = resolveOpenInCacheAdapter(openInCache);
  const openInWorkspaceKey = buildOpenInWorkspaceKey(scopeKey, readerIdentity);
  const checkOwned = () => (typeof isOwned === "function" ? Boolean(isOwned()) : true);
  const options: LocalFileContextMenuOption[] = [];
  for (const desc of descriptors) {
    const separatorBefore = desc.separatorBefore === true ? true : undefined;
    switch (desc.value) {
      case "openFile":
        options.push({
          value: "openFile",
          label: desc.label,
          icon: "folder",
          disabled: desc.disabled,
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
      case "openPreviewWindow":
        options.push({
          value: "openWindow",
          label: desc.label,
          icon: "window",
          disabled: desc.disabled,
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
      case "openBrowser":
        options.push({
          value: "openBrowser",
          label: desc.label,
          icon: "globe",
          disabled: desc.disabled,
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
      case "revealFile":
        options.push({
          value: "openExplorer",
          label: desc.label,
          iconNode: renderOpenInTargetIcon({ target: "fileManager", label: "File Explorer" }, "size-[1em]", explorerIconFallback),
          disabled: desc.disabled,
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
      case "openIn": {
        const cacheKey = `${scopeKey}::${path}`;
        options.push({
          value: "openWith",
          label: desc.label,
          icon: "externalLink",
          disabled: desc.disabled,
          preloadSubmenu: true,
          submenuKey: cacheKey,
          submenuWidth: OPEN_IN_SUBMENU_WIDTH,
          submenuAutoWidth: false,
          // 按 6072e9be6 恢复（LP-0263）：旧位置 assets/harness/features/session/open-in.js:816-829；
          // 暴露 prefetchSubmenu 并与 loadSubmenu 复用同一在途请求，同工作区新文本文件 peekSubmenu 零闪现共享通用编辑器（排除 defaultApp）。
          prefetchSubmenu: () => {
            if (!checkOwned()) return null;
            return openInAdapter.prefetch(scopeKey, openInWorkspaceKey, path, () => reader.loadOpenInTargets(readerIdentity, path));
          },
          peekSubmenu: () => {
            // 按 6072e9be6 恢复（LP-0310 / LP-0334 / LP-0263）：旧菜单在切目录或换授权后即时失效，且优先命中 readerController 共享 30 秒短缓存与同工作区通用编辑器缓存。
            if (!checkOwned()) return null;
            const shared = reader.peekOpenInTargets?.(readerIdentity, path);
            if (shared) return mapOpenInTargetsToSubmenu(path, shared.targets);
            const cached = openInAdapter.peek(scopeKey, openInWorkspaceKey, path);
            return cached ? mapOpenInTargetsToSubmenu(path, cached) : null;
          },
          loadSubmenu: async ({ signal }) => {
            if (!checkOwned()) return [];
            const targets = await openInAdapter.load(
              scopeKey,
              openInWorkspaceKey,
              path,
              () => reader.loadOpenInTargets(readerIdentity, path, { signal }),
              signal,
            );
            if (!checkOwned()) return [];
            return mapOpenInTargetsToSubmenu(path, targets);
          },
        });
        break;
      }
      case "quoteFile":
        options.push({
          value: "quoteFile",
          label: desc.label,
          icon: "quote",
          disabled: desc.disabled,
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
      case "copyPath":
        options.push({
          value: "copyPath",
          label: desc.label,
          icon: "copy",
          disabled: desc.disabled,
          ...(separatorBefore ? { separatorBefore } : {}),
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
      case "copyRelativePath":
        options.push({
          value: "copyRelativePath",
          label: desc.label,
          icon: "copy",
          disabled: desc.disabled,
          ...(separatorBefore ? { separatorBefore } : {}),
          action: () => {
            if (checkOwned()) desc.action?.();
          },
        });
        break;
    }
  }
  return options;
}
