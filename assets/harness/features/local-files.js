// 在系统默认浏览器中打开会话工作区内的本机文件。

import { desktopWindowBridge, isAndroidContainer, openAndroidBrowser } from "../platform.js";
import { localFileReference } from "../file-reference.js";
import { isOpenableSkillPath, normalizeSkillFilePath } from "../skill-path.js";
import { openWorkspacePreviewWindow } from "../workspace-preview.js";
import { notice } from "../ui/notice.js";
import { copyText } from "../ui/clipboard.js";
import { activePopup, cancelPendingPopup, openDeferredPopup, openPopup } from "../ui/popup.js";
import { readMainSessionState } from "../core/pane-registry.js";
import { pageLeaving, session } from "../core/state.js";
import { api } from "./api.js";
import { privateInputScope } from "./session/capabilities.js";
import { applicationIcon, fileOpenInMenu } from "./session/open-in.js";
import { relatedSessionView } from "./session/related-state.js";

function currentFileBrowserThreadId() {
  const parentThreadId = relatedSessionView?.kind === "side"
    ? relatedSessionView.openedFromThreadId || relatedSessionView.parentThreadId : null;
  return !readMainSessionState().creating ? parentThreadId || readMainSessionState().selectedId : null;
}
function localFileBrowserUrl(path, threadIdOverride = null) {
  const threadId = threadIdOverride || currentFileBrowserThreadId();
  if (!threadId || typeof path !== "string" || !path.trim()) {
    throw new Error("当前会话没有可用的工作区文件");
  }
  const normalized = path.trim().replaceAll("\\", "/");
  // 正文菜单支持 ./README.md；去掉当前目录段后继续保留对上级目录越界的拒绝。
  const segments = normalized.split("/").filter(segment => segment && segment !== ".");
  if (!segments.length || segments.some(segment => segment === "..")) {
    throw new Error("文件路径无效");
  }
  const url = new URL(location.href);
  // Linux/WSL 绝对路径的前导斜杠也须保留在路由参数中；否则 /home/... 会被当成项目内相对路径。
  const absolutePrefix = normalized.startsWith("//") ? "%2F%2F" : normalized.startsWith("/")
    && !/^\/[a-z]:\//i.test(normalized) ? "%2F" : "";
  url.pathname = `/api/workspace/view/${encodeURIComponent(threadId)}/${
    absolutePrefix + segments.map(segment => encodeURIComponent(segment)).join("/")
  }`;
  url.search = "";
  url.hash = "";
  return url.href;
}
export async function openLocalFileInBrowser(path, threadIdOverride = null, projectIdOverride = null) {
  try {
    // 用户要求仅 Android 使用内置浏览器，其他端通过已授权服务调用系统默认浏览器打开原文件；
    // 不能因窗口变窄或来自侧边会话而改用网页预览、新窗口或文件的默认编辑器。
    if (!isAndroidContainer()) {
      const threadId = threadIdOverride || (!projectIdOverride ? currentFileBrowserThreadId() : null);
      const projectId = !threadId && typeof projectIdOverride === "string" && projectIdOverride.trim()
        ? projectIdOverride.trim() : null;
      if ((!threadId && !projectId) || typeof path !== "string" || !path.trim())
        throw new Error("当前会话没有可用的工作区文件");
      await api("/api/workspace/open-browser", { ...(threadId ? { threadId } : { projectId }), path });
      return;
    }
    return openAndroidBrowser(localFileBrowserUrl(path, threadIdOverride))
      .catch(error => notice(error.message || "无法打开浏览器", true));
  } catch (error) {
    notice(error.message || "无法打开本地文件", true);
  }
}
// Markdown 中的本机文件链接通过页面事件交给系统默认浏览器打开。
export function installLocalFileOpenListener() {
  window.addEventListener("codex-elves-open-local-file", event => {
    openLocalFileInBrowser(event.detail?.path);
  });
}

function localFileMenuOwner() {
  const scope = privateInputScope(session), threadId = currentFileBrowserThreadId();
  if (!scope || !threadId || pageLeaving || readMainSessionState().thread?.id !== readMainSessionState().selectedId) return null;
  const item = { ...readMainSessionState().thread, id: threadId };
  return { item, key: JSON.stringify([scope, readMainSessionState().selectedId, threadId, readMainSessionState().thread.cwd || "",
    readMainSessionState().thread.instanceId || "", readMainSessionState().thread.wslDistribution || "", readMainSessionState().thread.wslUser || ""]) };
}

function stripExtendedPathPrefix(value) {
  const text = String(value || "").trim();
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/iu.test(text)) return `\\\\${text.slice(8)}`;
  return text.replace(/^(?:\\\\\?\\|\/\/\?\/)/u, "");
}

function isAbsoluteFilePath(value) {
  const normalized = String(value || "").replaceAll("\\", "/");
  return normalized.startsWith("/") || /^[a-z]:\//iu.test(normalized);
}

function cleanRelativeSegments(value) {
  const parts = String(value || "").replaceAll("\\", "/").split("/");
  const clean = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") return "";
    clean.push(part);
  }
  return clean.join("/");
}

function joinBaseAndRelative(baseDir, relativePath) {
  const rawBase = stripExtendedPathPrefix(baseDir);
  if (!rawBase) return relativePath;
  // Windows 本机路径与 WSL UNC 在嵌套子仓库下可能混含 `/` 与 `\`，统一归一为反斜杠避免复制路径格式错乱。
  const preferBackslash = rawBase.includes("\\");
  const separator = preferBackslash ? "\\" : "/";
  const normalizedBase = preferBackslash ? rawBase.replaceAll("/", "\\") : rawBase;
  const trimmedBase = normalizedBase.replace(/[\\/]+$/u, "");
  const suffix = preferBackslash ? relativePath.replaceAll("/", "\\") : relativePath;
  if (suffix) return `${trimmedBase}${separator}${suffix}`;
  if (/^[a-z]:$/iu.test(trimmedBase)) return `${trimmedBase}${separator}`;
  return trimmedBase || normalizedBase;
}

function relativeFromAbsolute(absolutePath, baseDir) {
  const cleanAbs = stripExtendedPathPrefix(absolutePath).replaceAll("\\", "/");
  const normalizedBase = stripExtendedPathPrefix(baseDir).replaceAll("\\", "/");
  // 保留根目录 "/" 与盘符根目录 "X:/" 的尾斜杠，确保工作目录位于根目录时仍可正确提取相对路径。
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

export function resolveFileCopyPaths(path, {
  baseDirs = [], workspaceRelative = false, repository = "", repositoryRoot = ""
} = {}) {
  const cleanedPath = stripExtendedPathPrefix(path);
  const dirs = (Array.isArray(baseDirs) ? baseDirs : [baseDirs])
    .map(stripExtendedPathPrefix)
    .filter(Boolean);
  if (workspaceRelative) {
    const cleanFile = cleanRelativeSegments(cleanedPath);
    const cleanRepo = repository ? cleanRelativeSegments(repository) : "";
    const relativePath = cleanRepo && cleanFile ? `${cleanRepo}/${cleanFile}` : cleanFile;
    const cleanRepoRoot = stripExtendedPathPrefix(repositoryRoot);
    const fullPath = cleanRepoRoot && cleanFile
      ? joinBaseAndRelative(cleanRepoRoot, cleanFile)
      : dirs[0] && relativePath
        ? joinBaseAndRelative(dirs[0], relativePath)
        : relativePath || cleanedPath;
    return { fullPath, relativePath };
  }
  if (!isAbsoluteFilePath(cleanedPath)) {
    const relativePath = cleanRelativeSegments(cleanedPath);
    const fullPath = dirs[0] && relativePath
      ? joinBaseAndRelative(dirs[0], relativePath)
      : relativePath || cleanedPath;
    return { fullPath, relativePath };
  }
  let relativePath = "";
  for (const dir of dirs) {
    const candidate = relativeFromAbsolute(cleanedPath, dir);
    if (candidate) { relativePath = candidate; break; }
  }
  return { fullPath: cleanedPath, relativePath };
}

function independentFileWindowSupported() {
  // 用户要求仅 Elves 本机桌面客户端宽屏（>760px）显示“独立窗口打开”；远程 PC、手机、PWA 与 Android 均不展示此项。
  return session?.transport === "desktop"
    && typeof desktopWindowBridge === "function"
    && !!desktopWindowBridge("openPreview")
    && (typeof matchMedia !== "function" || matchMedia("(min-width:761px)").matches);
}

// 用户要求（UI-005）：会话正文、文件列表与变更列表右键菜单按真实文件能力隐藏不适用项（不再置灰占位），
// 保持菜单顺序不变，且复制区上方所有打开项都隐藏时不留悬空分隔线。
// 优先采用后端 /api/workspace/file-capabilities 的内容与存在性实测结果；仅在旧服务或慢网兜底时使用本地推断表。
const FILE_MENU_HTML_EXTS = new Set(["html", "htm", "xhtml"]);
const FILE_MENU_RASTER_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const FILE_MENU_OFFICE_PREVIEW_EXTS = new Set(["xlsx", "xlsm", "xltx", "ods", "docx", "odt", "pptx"]);
const FILE_MENU_MEDIA_PREVIEW_EXTS = new Set([
  "mp4", "m4v", "mov", "webm", "ogv", "ogg", "oga", "opus", "mp3", "m4a", "aac", "wav", "flac"
]);
const FILE_MENU_UNSUPPORTED_BINARY_EXTS = new Set([
  "xls", "doc", "ppt", "7z", "rar", "tar", "gz", "bz2", "xz",
  "dwg", "dxf", "psd", "ai", "sketch", "fig",
  "sqlite", "sqlite3", "db", "exe", "dll", "msi",
  "mkv", "avi", "wmv", "bmp", "ico", "avif",
  "wasm", "pyc", "so", "dylib", "bin", "apk", "ipa", "dmg", "iso"
]);
const FILE_MENU_ANDROID_MAX_BROWSER_BYTES = 4 * 1024 * 1024;
const FILE_MENU_PDF_MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const FILE_MENU_LARGE_BINARY_MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
const FILE_MENU_CAPABILITY_CACHE_TTL_MS = 3000;
const FILE_MENU_CAPABILITY_CACHE_MAX = 128;
const FILE_MENU_CAPABILITY_WAIT_MS = 180;

function extractFileMenuExtension(path) {
  const clean = String(path || "").trim()
    .replace(/(?::[1-9]\d*(?::[1-9]\d*)?|#L[1-9]\d*(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/u, "")
    .replaceAll("\\", "/");
  const name = clean.split("/").at(-1) || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

export function inferFallbackFileMenuCapabilities({ path = "", kind = "file", status = "", size = null } = {}) {
  const isChange = kind === "change";
  const deleted = isChange && ["D", "DELETED"].includes(String(status || "").toUpperCase());
  const exists = !deleted;
  const ext = extractFileMenuExtension(path);
  const hasSize = Number.isFinite(size);
  const over4MiB = hasSize && size > FILE_MENU_ANDROID_MAX_BROWSER_BYTES;
  const isHtml = FILE_MENU_HTML_EXTS.has(ext);
  const isRaster = FILE_MENU_RASTER_EXTS.has(ext);
  const isSvg = ext === "svg";
  const isPdf = ext === "pdf";
  const isOffice = FILE_MENU_OFFICE_PREVIEW_EXTS.has(ext);
  const isZip = ext === "zip";
  const isMedia = FILE_MENU_MEDIA_PREVIEW_EXTS.has(ext);
  const isUnsupportedBinary = FILE_MENU_UNSUPPORTED_BINARY_EXTS.has(ext);
  const svgWithinBudget = !hasSize || (size > 0 && size <= FILE_MENU_ANDROID_MAX_BROWSER_BYTES);

  let canPreview;
  if (isChange) {
    // 变更页仅支持文本或图片差异（每侧 <= 4 MiB），已删除的文本/图片仍可读 Git 旧侧；其余二进制均无差异预览。
    if (over4MiB) canPreview = false;
    else if (isSvg) canPreview = svgWithinBudget;
    else if (isHtml || isRaster) canPreview = true;
    else if (isPdf || isOffice || isZip || isMedia || isUnsupportedBinary) canPreview = false;
    else canPreview = true;
  } else if (!exists || isUnsupportedBinary) {
    canPreview = false;
  } else if (isSvg) {
    canPreview = svgWithinBudget;
  } else if (isPdf) {
    canPreview = !hasSize || size <= FILE_MENU_PDF_MAX_PREVIEW_BYTES;
  } else if (isOffice || isRaster) {
    canPreview = !hasSize || size <= FILE_MENU_LARGE_BINARY_MAX_PREVIEW_BYTES;
  } else {
    canPreview = true;
  }

  // 用户确认 UI-005 推荐白名单：「浏览器打开」仅对 HTML、支持图片（含安全 SVG）全端显示，PDF 仅非 Android 端显示；
  // 桌面端高分辨率大位图（>64 MiB）不经后端像素解码仍可浏览器打开；Android /api/workspace/view 硬限制 4 MiB，超限隐藏。
  const canOpenBrowserDesktop = exists && (
    isHtml
    || (isRaster && (!hasSize || size > 0))
    || (isSvg && svgWithinBudget)
    || isPdf
  );
  const canOpenBrowserAndroid = exists && !over4MiB && (
    isHtml
    || (isRaster && (!hasSize || size > 0))
    || (isSvg && svgWithinBudget)
  );
  const isNonText = isRaster || isPdf || isOffice || isZip || isMedia || isUnsupportedBinary;
  return {
    exists,
    canPreview,
    canOpenBrowserDesktop,
    canOpenBrowserAndroid,
    canReveal: exists,
    canOpenIn: exists,
    openInCategory: !exists ? "none" : isNonText ? "nonText" : "text"
  };
}

function normalizeFileMenuCapabilities(raw) {
  if (!raw || raw.ok !== true || typeof raw.exists !== "boolean" || typeof raw.canPreview !== "boolean") return null;
  const category = ["text", "nonText", "none"].includes(raw.openInCategory)
    ? raw.openInCategory
    : raw.exists ? "nonText" : "none";
  return {
    exists: raw.exists,
    canPreview: raw.canPreview,
    canOpenBrowserDesktop: raw.canOpenBrowserDesktop === true,
    canOpenBrowserAndroid: raw.canOpenBrowserAndroid === true,
    canReveal: raw.canReveal === true,
    canOpenIn: raw.canOpenIn === true,
    openInCategory: category,
    size: Number.isFinite(raw.size) ? raw.size : null
  };
}

const fileMenuCapabilitiesCache = new Map();

export function invalidateFileMenuCapabilities() {
  fileMenuCapabilitiesCache.clear();
}

export function cancelPendingFileContextMenu() {
  return typeof cancelPendingPopup === "function" ? cancelPendingPopup() : false;
}

export function peekFileMenuCapabilities(cacheKey) {
  if (!cacheKey) return null;
  const hit = fileMenuCapabilitiesCache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() - hit.at > FILE_MENU_CAPABILITY_CACHE_TTL_MS) {
    fileMenuCapabilitiesCache.delete(cacheKey);
    return null;
  }
  return hit.value;
}

export async function probeFileMenuCapabilities(payload, { cacheKey = "", signal = null } = {}) {
  if (session?.capabilities?.workspaceFileCapabilities !== true || typeof api !== "function" || !payload) return null;
  const cached = peekFileMenuCapabilities(cacheKey);
  if (cached) return cached;
  try {
    const raw = await api("/api/workspace/file-capabilities", payload, undefined, signal);
    const normalized = normalizeFileMenuCapabilities(raw);
    if (normalized && cacheKey) {
      fileMenuCapabilitiesCache.delete(cacheKey);
      fileMenuCapabilitiesCache.set(cacheKey, { value: normalized, at: Date.now() });
      while (fileMenuCapabilitiesCache.size > FILE_MENU_CAPABILITY_CACHE_MAX) {
        fileMenuCapabilitiesCache.delete(fileMenuCapabilitiesCache.keys().next().value);
      }
    }
    return normalized;
  } catch {
    return null;
  }
}

export function openPopupWithFileCapabilities({
  trigger, position = null, cancelOnScroll = true, owns = () => true, buildOptions, probe = null, onOpen = null
} = {}) {
  if (!trigger || typeof buildOptions !== "function") return () => {};
  const canProbe = session?.capabilities?.workspaceFileCapabilities === true
    && typeof api === "function" && !!probe?.payload;
  const cached = canProbe ? peekFileMenuCapabilities(probe.cacheKey) : null;
  if (!canProbe || cached) {
    if (typeof cancelPendingPopup === "function") cancelPendingPopup();
    trigger.menuOptions = buildOptions(cached);
    if (typeof openPopup === "function") openPopup(trigger, { position });
    if (typeof activePopup === "undefined" || activePopup?.trigger === trigger) onOpen?.(trigger);
    return () => {};
  }
  // 异步等待窗、慢网兜底、取消与子菜单保护统一交给 ui/popup.js::openDeferredPopup。
  return openDeferredPopup({
    trigger,
    position,
    waitMs: FILE_MENU_CAPABILITY_WAIT_MS,
    cancelOnScroll,
    owns,
    load: signal => probeFileMenuCapabilities(probe.payload, { cacheKey: probe.cacheKey, signal }),
    buildOptions,
    onOpen
  });
}

// 会话正文、文件列表与变更列表共用此菜单工厂，确保三处右键菜单项顺序、图标、分隔线与跨端裁剪完全一致：
// 本机桌面端最多依次为：打开文件 → 独立窗口打开 → 浏览器打开 → 在 File Explorer 打开 → 打开方式 →（分隔线）复制路径 → 复制相对路径；
// 远程 PC / 手机 / PWA / Android 移除独立窗口、Explorer 与打开方式；
// 用户要求（UI-005）：不适用当前文件或场景的菜单项直接隐藏（不置灰占位），复制区上方无打开项时不渲染悬空分隔线。
export function buildFileContextMenuOptions({
  valid = true,
  path = "",
  kind = "file",
  status = "",
  size = null,
  capabilities = null,
  android = typeof isAndroidContainer === "function" ? isAndroidContainer() : false,
  readOnly = !!session?.readOnly,
  canOpenFile = true,
  onOpenFile = null,
  showIndependentWindow = false,
  canOpenIndependentWindow = valid,
  onOpenIndependentWindow = null,
  canOpenBrowser = valid,
  onOpenBrowser = null,
  opening = null,
  fullPath = "",
  relativePath = "",
  onCopyFullPath = null,
  onCopyRelativePath = null
} = {}) {
  const resolved = capabilities || inferFallbackFileMenuCapabilities({
    path: path || relativePath || fullPath,
    kind,
    status,
    size
  });
  const openItems = [];
  if (resolved.canPreview && canOpenFile && typeof onOpenFile === "function") {
    openItems.push({
      value: "openFile", label: "打开文件", icon: "folder",
      disabled: !valid,
      action: () => onOpenFile?.()
    });
  }
  if (showIndependentWindow && resolved.canPreview
      && (!valid || canOpenIndependentWindow) && typeof onOpenIndependentWindow === "function") {
    openItems.push({
      value: "openPreviewWindow", label: "独立窗口打开", icon: "window",
      disabled: !valid,
      action: () => onOpenIndependentWindow?.()
    });
  }
  // 非 Android 端调用宿主机 /api/workspace/open-browser 会触发写操作只读校验（403），故只读端隐藏；
  // Android 端走只读 /api/workspace/view（需已有会话 threadId 且 <= 4 MiB），新建页无 threadId 直接隐藏而非置灰。
  const browserAllowedByFormat = android
    ? resolved.canOpenBrowserAndroid
    : (!readOnly && resolved.canOpenBrowserDesktop);
  if (browserAllowedByFormat && (!valid || canOpenBrowser) && typeof onOpenBrowser === "function") {
    openItems.push({
      value: "openBrowser", label: "浏览器打开", icon: "globe",
      disabled: !valid,
      action: () => onOpenBrowser?.()
    });
  }
  if (opening && resolved.canReveal && (!valid || !opening.disabled)) {
    openItems.push({
      value: "revealFile", label: "在 File Explorer 打开",
      renderIcon: () => applicationIcon("fileManager"),
      disabled: !valid || opening.disabled,
      action: () => (typeof opening.revealFile === "function"
        ? opening.revealFile()
        : opening.openTarget({ target: "fileManager" }))
    });
  }
  if (opening && resolved.canOpenIn && resolved.openInCategory !== "none" && (!valid || !opening.disabled)) {
    openItems.push({
      ...opening,
      value: "openIn",
      label: "打开方式",
      icon: "window",
      disabled: !valid || opening.disabled
    });
  }
  const copyItems = [];
  if (fullPath) {
    copyItems.push({
      value: "copyPath", label: "复制路径", icon: "copy",
      disabled: !valid,
      action: () => onCopyFullPath ? onCopyFullPath(fullPath) : void copyText(fullPath)
    });
  }
  if (relativePath) {
    copyItems.push({
      value: "copyRelativePath", label: "复制相对路径", icon: "copy",
      disabled: !valid,
      action: () => onCopyRelativePath ? onCopyRelativePath(relativePath) : void copyText(relativePath)
    });
  }
  if (openItems.length > 0 && copyItems.length > 0) {
    copyItems[0].separatorBefore = true;
  }
  return [...openItems, ...copyItems];
}

export function localFileReferenceActions({ openFile, getThread = null, getThreadId = null } = {}) {
  // 用户要求缓存正文恢复后文件菜单正常可用：渲染时只固定授权和所属会话，完整工作区身份在打开菜单或点击时读取。
  // 不能永久捕获尚未返回的 thread，也不能让旧正文借用切换后的会话；每次打开的菜单仍固定自己的完整身份。
  // 同文档侧边/子智能体面板通过 getThread/getThreadId 显式绑定自身会话身份，切主会话绝不串用。
  const scope = privateInputScope(session);
  const customOwner = typeof getThread === "function" || typeof getThreadId === "function";
  const sourceId = customOwner ? (getThreadId?.() || getThread?.()?.id || null) : (!readMainSessionState().creating ? readMainSessionState().selectedId : null);
  const currentOwner = () => {
    if (!scope || !sourceId || pageLeaving || privateInputScope(session) !== scope) return null;
    if (customOwner) {
      const targetId = getThreadId?.() || sourceId;
      const targetThread = getThread?.() || null;
      if (!targetId || targetId !== sourceId || targetThread?.id !== sourceId) return null;
      const item = { ...targetThread, id: targetId };
      return {
        item,
        key: JSON.stringify([scope, sourceId, targetId, targetThread.cwd || "",
          targetThread.instanceId || "", targetThread.wslDistribution || "", targetThread.wslUser || ""])
      };
    }
    return !readMainSessionState().creating && readMainSessionState().selectedId === sourceId ? localFileMenuOwner() : null;
  };
  const owns = owner => !!owner && currentOwner()?.key === owner.key;
  const resolvePreviewTarget = (path, line, owner) => {
    if (!owns(owner)) return null;
    const reference = localFileReference(path, true);
    if (!reference) return null;
    const normalizedPath = reference.path;
    // 文件页原本按 Git 根目录处理相对路径；正文引用必须相对会话 cwd，先附着明确目录，避免子目录会话打开同名根文件。
    const cwd = owner.item.cwd?.replaceAll("\\", "/").replace(/\/+$/, "");
    const target = !/^(?:\/|[a-z]:\/)/i.test(normalizedPath) && cwd
      ? `${cwd}/${normalizedPath.split("/").filter(part => part !== ".").join("/")}` : normalizedPath;
    return { target, line: line ?? reference.line };
  };
  const preview = (path, line, owner = currentOwner()) => {
    const resolved = resolvePreviewTarget(path, line, owner);
    if (!resolved) return;
    return openFile?.(resolved.target, resolved.line);
  };
  // 气泡中的 Skill 标签路径来自原生目录/消息结构（可能含 `\\?\`、WSL UNC 或字面 `%`/`#`），
  // 不经过面向 Markdown URL 的 localFileReference，保留完整会话与授权归属校验后走白名单直接打开。
  const openSkillFile = (path, owner = currentOwner()) => {
    if (!owns(owner)) return;
    const normalized = normalizeSkillFilePath(path);
    if (!isOpenableSkillPath(normalized)) return;
    return openFile?.(normalized);
  };
  const buildOptions = (path, line, owner, capabilities = null) => {
    const opening = fileOpenInMenu(path, { getItem: () => owns(owner) ? owner.item : null });
    const showIndependentWindow = independentFileWindowSupported();
    const wslUncCwd = owner?.item?.wslDistribution && owner?.item?.linuxCwd?.startsWith("/")
      ? `//wsl.localhost/${owner.item.wslDistribution}${owner.item.linuxCwd}` : "";
    const baseDirs = [owner?.item?.cwd, owner?.item?.linuxCwd, wslUncCwd].filter(Boolean);
    const { fullPath, relativePath } = resolveFileCopyPaths(path, { baseDirs, workspaceRelative: false });
    const resolvedPreview = resolvePreviewTarget(path, line, owner);
    // 用户要求（UI-005）：按真实文件能力与场景隐藏不适用项，保持固定顺序；
    // 浏览器打开沿用 Android 内置/其他端系统默认浏览器，复制均不附加行号，旧会话/授权的操作不得借用当前身份。
    return buildFileContextMenuOptions({
      valid: owns(owner),
      path,
      kind: "file",
      capabilities,
      canOpenFile: typeof openFile === "function",
      onOpenFile: () => preview(path, line, owner),
      showIndependentWindow,
      canOpenIndependentWindow: owns(owner) && !!resolvedPreview,
      onOpenIndependentWindow: () => {
        const resolved = resolvePreviewTarget(path, line, owner);
        if (!resolved || !independentFileWindowSupported()) return;
        const payload = {
          kind: "file",
          path: resolved.target,
          threadId: owner.item.id,
          ...(resolved.line ? { line: resolved.line } : {})
        };
        openWorkspacePreviewWindow(payload, session, message => notice(message, true));
      },
      canOpenBrowser: owns(owner) && !!resolvedPreview,
      onOpenBrowser: () => {
        // 正文相对路径必须基于会话 cwd 展开，避免会话位于 Git 仓库子目录时被后端误按仓库根目录解析。
        const resolved = resolvePreviewTarget(path, line, owner);
        if (resolved) void openLocalFileInBrowser(resolved.target, customOwner ? owner.item.id : null);
      },
      opening,
      fullPath,
      relativePath,
      onCopyFullPath: value => { if (owns(owner)) void copyText(value); },
      onCopyRelativePath: value => { if (owns(owner)) void copyText(value); }
    });
  };
  return {
    openFile: preview,
    openSkillFile,
    getMenuOptions(path, line, capabilities = null) {
      return buildOptions(path, line, currentOwner(), capabilities);
    },
    openContextMenu(link, path, line, position, onOpen = null) {
      const owner = currentOwner();
      const reference = owns(owner) ? localFileReference(path, true) : null;
      // 能力探测接口显式传入 pathBase: "cwd"，由服务端按真实会话 cwd 与仓库边界解析，避免前端拼接宿主机绝对路径。
      const probe = owner && reference
        ? {
          cacheKey: JSON.stringify([owner.key, "file", "cwd", reference.path]),
          payload: { threadId: owner.item.id, kind: "file", path: reference.path, pathBase: "cwd" }
        }
        : null;
      return openPopupWithFileCapabilities({
        trigger: link,
        position,
        // 遵循 markdown.js 防误关约定：AI 流式输出或图片排版引发 .messages 自动滚屏时不得吞掉正文文件右键菜单。
        cancelOnScroll: false,
        owns: () => owns(owner),
        buildOptions: capabilities => buildOptions(path, line, owner, capabilities),
        probe,
        onOpen
      });
    }
  };
}
