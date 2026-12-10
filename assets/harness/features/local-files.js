// 在系统默认浏览器中打开会话工作区内的本机文件。

import { desktopWindowBridge, isAndroidContainer, openAndroidBrowser } from "../platform.js";
import {
  localFileReference,
  normalizeAbsoluteMentionPath
} from "../file-reference.js";
import { isOpenableSkillPath, normalizeSkillFilePath } from "../skill-path.js";
import { openWorkspacePreviewWindow } from "../workspace-preview.js";
import { notice } from "../ui/notice.js";
import { copyText } from "../ui/clipboard.js";
import { activePopup, cancelPendingPopup, openDeferredPopup, openPopup } from "../ui/popup.js";
import { readMainSessionState } from "../core/pane-registry.js";
import { pageLeaving, session } from "../core/state.js";
import {
  buildWorkspaceTargetMenuDescriptors,
  inferWorkspaceTargetFallbackCapabilities
} from "../core/object-capabilities.js";
import { api } from "./api.js";
import { privateInputScope } from "./session/capabilities.js";
import { applicationIcon, fileOpenInMenu } from "./session/open-in.js";
import { normalizeWorkspaceRelativePath } from "./quotes/model.js";
import { resolveTargetWritablePane } from "./quotes/selection.js";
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
  window.addEventListener("elves-open-local-file", event => {
    openLocalFileInBrowser(
      event.detail?.path,
      event.detail?.threadId || null,
      event.detail?.projectId || null
    );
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
// 用户要求文件预览增加 ICO 格式支持，本地兜底能力推断表同步将 ico 归入光栅图片而非不支持二进制。
const FILE_MENU_RASTER_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "ico"]);
const FILE_MENU_OFFICE_PREVIEW_EXTS = new Set(["xlsx", "xlsm", "xltx", "ods", "docx", "odt", "pptx"]);
const FILE_MENU_MEDIA_PREVIEW_EXTS = new Set([
  "mp4", "m4v", "mov", "webm", "ogv", "ogg", "oga", "opus", "mp3", "m4a", "aac", "wav", "flac"
]);
const FILE_MENU_UNSUPPORTED_BINARY_EXTS = new Set([
  "xls", "doc", "ppt", "7z", "rar", "tar", "gz", "bz2", "xz",
  "dwg", "dxf", "psd", "ai", "sketch", "fig",
  "sqlite", "sqlite3", "db", "exe", "dll", "msi",
  "mkv", "avi", "wmv", "bmp", "avif",
  "wasm", "pyc", "so", "dylib", "bin", "apk", "ipa", "dmg", "iso"
]);
const FILE_MENU_ANDROID_MAX_BROWSER_BYTES = 4 * 1024 * 1024;
const FILE_MENU_PDF_MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const FILE_MENU_LARGE_BINARY_MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
// 用户要求优化会话右键菜单「引用」项判断速度：将文件能力缓存延长至 15s（与 paths-exist 对齐），
// 并结合在途请求复用与右键前预热，让菜单弹出时直接命中完整能力；授权或会话变更由 invalidateFileMenuCapabilities 清空。
const FILE_MENU_CAPABILITY_CACHE_TTL_MS = 15000;
const FILE_MENU_CAPABILITY_CACHE_MAX = 128;
const FILE_MENU_CAPABILITY_WAIT_MS = 180;
// 用户选择方案 2：正文隐式文件引用批量存在性探测缓存（15s 短缓存，最多 512 项，单批上限 64 条且受 192 KiB 字节预算约束）。
const FILE_PATHS_EXIST_CACHE_TTL_MS = 15000;
const FILE_PATHS_EXIST_CACHE_MAX = 512;
const FILE_PATHS_EXIST_BATCH_LIMIT = 64;
const FILE_PATHS_EXIST_MAX_PATH_BYTES = 16 * 1024;
const FILE_PATHS_EXIST_MAX_BATCH_BYTES = 192 * 1024;

function extractFileMenuExtension(path) {
  const clean = String(path || "").trim()
    .replace(/(?::[1-9]\d*(?::[1-9]\d*)?|#L[1-9]\d*(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/u, "")
    .replaceAll("\\", "/");
  const name = clean.split("/").at(-1) || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

export function inferFallbackFileMenuCapabilities({ path = "", kind = "file", status = "", size = null } = {}) {
  // ARCH-005 单源委托：生产与原生 ESM 环境统一由 core/object-capabilities.js 推算文件/目录/变更兜底能力；
  // 下列回退分支仅保留给剥离 import 的历史 harness-ui-state VM 源码切片测试，待 Phase 4 全部迁出至原生 ESM 后退役。
  if (typeof inferWorkspaceTargetFallbackCapabilities === "function") {
    const inferred = inferWorkspaceTargetFallbackCapabilities({ path, kind, status, size });
    return {
      exists: inferred.exists,
      canPreview: inferred.canPreview,
      canOpenBrowserDesktop: inferred.canOpenBrowserDesktop,
      canOpenBrowserAndroid: inferred.canOpenBrowserAndroid,
      canReveal: inferred.canReveal,
      canOpenIn: inferred.canOpenIn,
      openInCategory: inferred.openInCategory
    };
  }
  if (kind === "directory") {
    return {
      exists: true,
      canPreview: true,
      canOpenBrowserDesktop: false,
      canOpenBrowserAndroid: false,
      canReveal: false,
      canOpenIn: false,
      openInCategory: "none"
    };
  }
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
    kind: raw.kind === "directory" ? "directory" : (raw.kind === "file" ? "file" : null),
    outsideWorkspace: typeof raw.outsideWorkspace === "boolean" ? raw.outsideWorkspace : null,
    workspaceRelativePath: typeof raw.workspaceRelativePath === "string" && raw.workspaceRelativePath.trim()
      ? raw.workspaceRelativePath.trim() : "",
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
const fileMenuCapabilitiesInFlight = new Map();
const ownerWorkspaceRootCache = new Map();
let fileMenuCapabilitiesEpoch = 0;
const filePathsExistCache = new Map();
const filePathsExistBatches = new Map();
const filePathsExistInFlight = new Map();
let filePathsExistEpoch = 0;

function utf8ByteLength(value) {
  const text = String(value ?? "");
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

export function invalidateFileMenuCapabilities() {
  fileMenuCapabilitiesCache.clear();
  fileMenuCapabilitiesInFlight.clear();
  ownerWorkspaceRootCache.clear();
  fileMenuCapabilitiesEpoch++;
  filePathsExistCache.clear();
  filePathsExistEpoch++;
  for (const batch of filePathsExistBatches.values()) {
    for (const waiters of batch.waiters.values()) {
      for (const resolve of waiters) resolve(null);
    }
  }
  filePathsExistBatches.clear();
  filePathsExistInFlight.clear();
}

export function supportsWorkspacePathsExist() {
  return session?.capabilities?.workspacePathsExist === true && typeof api === "function";
}

function workspacePathsExistMode(includeDirectories = false) {
  return includeDirectories === true ? "withDirs" : "fileOnly";
}

function isHttp400Error(error) {
  return Number(error?.code ?? error?.status ?? error?.statusCode) === 400;
}

function peekVerifiedFileState(ownerKey, mode, path) {
  if (!ownerKey || !mode || !path) return null;
  const key = JSON.stringify([ownerKey, mode, path]);
  const hit = filePathsExistCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > FILE_PATHS_EXIST_CACHE_TTL_MS) {
    filePathsExistCache.delete(key);
    return null;
  }
  return hit.state;
}

export function peekVerifiedFilePath(ownerKey, path, options = null) {
  // 严格隔离两类探活缓存，防止工作区外绝对路径/harness_roots 与目录提及互相串味：
  // 1) 行内 `@path` 提及（includeDirectories: true）仅读取 withDirs 缓存，绝不复用 fileOnly 的 "missing"（目录在 fileOnly 下恒为 "missing"）；
  // 2) 普通正文隐式路径（fileOnly）先读 fileOnly 缓存，未命中时仅安全复用 withDirs 正结果（file->true, directory->false），
  //    绝不复用 withDirs 的 "missing"（工作区外路径在 withDirs 下恒被拒绝为 "missing"）。
  if (options?.includeDirectories === true) {
    const state = peekVerifiedFileState(ownerKey, "withDirs", path);
    if (state === null) return null;
    if (state === "file" || state === "directory") return { exists: true, kind: state };
    return false;
  }
  const fileOnlyState = peekVerifiedFileState(ownerKey, "fileOnly", path);
  if (fileOnlyState !== null) return fileOnlyState === "file";
  const withDirsState = peekVerifiedFileState(ownerKey, "withDirs", path);
  if (withDirsState === "file") return true;
  if (withDirsState === "directory") return false;
  return null;
}

function storeVerifiedFilePath(ownerKey, mode, path, stateOrExists) {
  if (!ownerKey || !mode || !path) return;
  const key = JSON.stringify([ownerKey, mode, path]);
  const state = stateOrExists === "file" || stateOrExists === "directory" || stateOrExists === "missing"
    ? stateOrExists
    : (stateOrExists === true ? "file" : "missing");
  filePathsExistCache.delete(key);
  filePathsExistCache.set(key, { state, at: Date.now() });
  while (filePathsExistCache.size > FILE_PATHS_EXIST_CACHE_MAX) {
    filePathsExistCache.delete(filePathsExistCache.keys().next().value);
  }
}

function hasActiveBatchOwner(batch) {
  if (!batch?.ownsChecks?.size) return true;
  for (const check of batch.ownsChecks) {
    try { if (check()) return true; } catch {}
  }
  return false;
}

function splitWorkspacePathChunks(paths) {
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  for (const path of paths) {
    const itemBytes = utf8ByteLength(path) + 8;
    if (current.length && (current.length >= FILE_PATHS_EXIST_BATCH_LIMIT
        || currentBytes + itemBytes > FILE_PATHS_EXIST_MAX_BATCH_BYTES)) {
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

async function requestWorkspacePathsExistChunk(batch, chunk) {
  const basePayload = {
    threadId: batch.threadId,
    pathBase: "cwd",
    paths: chunk
  };
  if (batch.mode !== "withDirs") {
    // 普通隐式路径探测严禁携带 includeDirectories，保持后端对 harness_roots 与本机工作区外绝对路径的探测能力。
    return {
      raw: await api("/api/workspace/paths-exist", basePayload),
      degradedFallback: false
    };
  }
  try {
    return {
      raw: await api("/api/workspace/paths-exist", { ...basePayload, includeDirectories: true }),
      degradedFallback: false
    };
  } catch (error) {
    if (!isHttp400Error(error) || batch.epoch !== filePathsExistEpoch || !hasActiveBatchOwner(batch)) throw error;
    // 兼容不支持 includeDirectories 字段的旧版服务端：400 时不写负缓存，自动降级为不带 includeDirectories 重试一次，
    // 且重试结果仅写回本次响应而不污染 withDirs / fileOnly 缓存。
    return {
      raw: await api("/api/workspace/paths-exist", basePayload),
      degradedFallback: true
    };
  }
}

async function flushWorkspacePathsExistBatch(batchKey, batch) {
  // 严格按 batch 对象引用校验后再出队，避免同轮 invalidate 后旧微任务误删并枪毙新批次。
  if (!batch || filePathsExistBatches.get(batchKey) !== batch) return;
  filePathsExistBatches.delete(batchKey);
  const { ownerKey, mode } = batch;
  const paths = [...batch.paths];
  const resolveAll = (pathList, mapper) => {
    for (const path of pathList) {
      const value = mapper(path);
      const waiters = batch.waiters.get(path);
      if (waiters) {
        for (const resolve of waiters) resolve(value);
      }
      const flightKey = JSON.stringify([ownerKey, mode, path]);
      // 仅清理属于本批次的 inFlight 记录，绝不误删新 epoch 创建的在途 Promise。
      if (filePathsExistInFlight.get(flightKey)?.promise === batch.promises.get(path)) {
        filePathsExistInFlight.delete(flightKey);
      }
    }
  };
  if (batch.epoch !== filePathsExistEpoch || !supportsWorkspacePathsExist() || !hasActiveBatchOwner(batch)) {
    resolveAll(paths, () => null);
    return;
  }
  for (const chunk of splitWorkspacePathChunks(paths)) {
    if (batch.epoch !== filePathsExistEpoch || !hasActiveBatchOwner(batch)) {
      resolveAll(chunk, () => null);
      continue;
    }
    try {
      const { raw, degradedFallback } = await requestWorkspacePathsExistChunk(batch, chunk);
      if (batch.epoch !== filePathsExistEpoch || !hasActiveBatchOwner(batch)
          || !raw || raw.ok !== true || !raw.results || typeof raw.results !== "object") {
        resolveAll(chunk, () => null);
        continue;
      }
      resolveAll(chunk, path => {
        if (typeof raw.results[path] !== "boolean") return null;
        const rawKind = raw.kinds?.[path];
        // 向下兼容旧服务端未返回 kinds 时，results[path] === true 视为 "file"。
        const state = !raw.results[path]
          ? "missing"
          : (rawKind === "directory" ? "directory" : "file");
        if (!degradedFallback) {
          storeVerifiedFilePath(ownerKey, mode, path, state);
        }
        return state;
      });
    } catch {
      // 网络失败或超时不写入负缓存，保留原文本/代码展示，避免瞬时抖动永久屏蔽有效本地文件。
      resolveAll(chunk, () => null);
    }
  }
}

export function probeWorkspacePathsExist({ ownerKey = "", threadId = "", paths = [], owns = null, includeKinds = false } = {}) {
  if (!supportsWorkspacePathsExist() || !ownerKey || !threadId || !Array.isArray(paths) || !paths.length) {
    return Promise.resolve(new Map());
  }
  const unique = [...new Set(paths.filter(path => typeof path === "string" && path.length > 0))];
  if (!unique.length) return Promise.resolve(new Map());
  const includeDirectories = includeKinds === true;
  const mode = workspacePathsExistMode(includeDirectories);
  const batchKey = JSON.stringify([ownerKey, mode]);
  const results = new Map();
  const pendingPromises = [];
  const epoch = filePathsExistEpoch;
  for (const path of unique) {
    if (utf8ByteLength(path) > FILE_PATHS_EXIST_MAX_PATH_BYTES) {
      results.set(path, false);
      continue;
    }
    const cached = peekVerifiedFilePath(ownerKey, path, { includeDirectories });
    if (cached !== null) {
      results.set(path, cached);
      continue;
    }
    const flightKey = JSON.stringify([ownerKey, mode, path]);
    let inFlightEntry = filePathsExistInFlight.get(flightKey);
    let promise = inFlightEntry?.promise;
    if (!promise) {
      let batch = filePathsExistBatches.get(batchKey);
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
          scheduled: false
        };
        filePathsExistBatches.set(batchKey, batch);
      }
      if (typeof owns === "function") batch.ownsChecks.add(owns);
      batch.paths.add(path);
      promise = new Promise(resolve => {
        let set = batch.waiters.get(path);
        if (!set) { set = new Set(); batch.waiters.set(path, set); }
        set.add(resolve);
      });
      batch.promises.set(path, promise);
      inFlightEntry = { promise, batch };
      filePathsExistInFlight.set(flightKey, inFlightEntry);
      if (!batch.scheduled) {
        batch.scheduled = true;
        Promise.resolve().then(() => void flushWorkspacePathsExistBatch(batchKey, batch));
      }
    } else if (typeof owns === "function") {
      // 直接挂到正在 await 的原 batch 上（即便该 batch 已从 pending map 出队），防止原面板关闭连坐后到活跃面板。
      inFlightEntry.batch.ownsChecks.add(owns);
    }
    pendingPromises.push(promise.then(state => {
      if (state !== "file" && state !== "directory" && state !== "missing") return;
      if (includeDirectories) {
        results.set(path, state === "missing" ? false : { exists: true, kind: state });
      } else {
        results.set(path, state === "file");
      }
    }));
  }
  if (!pendingPromises.length) return Promise.resolve(results);
  return Promise.all(pendingPromises).then(() => results);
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

function raceWithAbortSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener?.("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    signal.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then(finish, () => finish(null));
  });
}

export async function probeFileMenuCapabilities(payload, {
  cacheKey = "", signal = null, ownerKey = "", requestedPath = ""
} = {}) {
  if (session?.capabilities?.workspaceFileCapabilities !== true || typeof api !== "function" || !payload) return null;
  const cached = peekFileMenuCapabilities(cacheKey);
  if (cached) return cached;
  const existing = cacheKey ? fileMenuCapabilitiesInFlight.get(cacheKey) : null;
  if (existing && existing.epoch === fileMenuCapabilitiesEpoch && !existing.signal?.aborted) {
    return raceWithAbortSignal(existing.promise, signal);
  }
  const epoch = fileMenuCapabilitiesEpoch;
  // 无 signal 的预热请求可由随后到来的 contextmenu 无缝复用；
  // 由打开菜单直接发起的请求同步调用 api() 并保留原始 signal，取消等待时可立即 abort。
  let rawPromise;
  try {
    rawPromise = Promise.resolve(api("/api/workspace/file-capabilities", payload, undefined, signal));
  } catch (error) {
    rawPromise = Promise.reject(error);
  }
  const promise = rawPromise
    .then(raw => {
      if (signal?.aborted) return null;
      const normalized = normalizeFileMenuCapabilities(raw);
      if (normalized && cacheKey && epoch === fileMenuCapabilitiesEpoch) {
        fileMenuCapabilitiesCache.delete(cacheKey);
        fileMenuCapabilitiesCache.set(cacheKey, { value: normalized, at: Date.now() });
        while (fileMenuCapabilitiesCache.size > FILE_MENU_CAPABILITY_CACHE_MAX) {
          fileMenuCapabilitiesCache.delete(fileMenuCapabilitiesCache.keys().next().value);
        }
        if (ownerKey && requestedPath) {
          rememberOwnerWorkspaceRoot(ownerKey, requestedPath, normalized);
        }
      }
      return normalized;
    })
    .catch(() => null)
    .finally(() => {
      if (cacheKey && fileMenuCapabilitiesInFlight.get(cacheKey)?.promise === promise) {
        fileMenuCapabilitiesInFlight.delete(cacheKey);
      }
    });
  if (cacheKey) {
    fileMenuCapabilitiesInFlight.set(cacheKey, { epoch, promise, signal });
    signal?.addEventListener?.("abort", () => {
      if (fileMenuCapabilitiesInFlight.get(cacheKey)?.promise === promise) {
        fileMenuCapabilitiesInFlight.delete(cacheKey);
      }
    }, { once: true });
  }
  return promise;
}

function deriveWorkspaceRootFromCapabilities(requestedPath, workspaceRelativePath) {
  const cleanReq = stripExtendedPathPrefix(requestedPath).replaceAll("\\", "/").replace(/\/+$/u, "");
  const cleanRel = String(workspaceRelativePath || "").trim().replaceAll("\\", "/").replace(/^\/+|\/+$/u, "");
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

function rememberOwnerWorkspaceRoot(ownerKey, requestedPath, capabilities) {
  if (!ownerKey || capabilities?.outsideWorkspace !== false || !capabilities?.workspaceRelativePath) return;
  const root = deriveWorkspaceRootFromCapabilities(requestedPath, capabilities.workspaceRelativePath);
  if (!root) return;
  ownerWorkspaceRootCache.delete(ownerKey);
  ownerWorkspaceRootCache.set(ownerKey, root);
  while (ownerWorkspaceRootCache.size > 32) {
    ownerWorkspaceRootCache.delete(ownerWorkspaceRootCache.keys().next().value);
  }
}

function expandWorkspaceBaseDirs(owner) {
  const wslUncCwd = owner?.item?.wslDistribution && owner?.item?.linuxCwd?.startsWith("/")
    ? `//wsl.localhost/${owner.item.wslDistribution}${owner.item.linuxCwd}` : "";
  const knownRoot = owner?.key ? ownerWorkspaceRootCache.get(owner.key) || "" : "";
  const seeds = [knownRoot, owner?.item?.cwd, owner?.item?.linuxCwd, wslUncCwd].filter(Boolean);
  const expanded = [];
  const pushUnique = dir => {
    const clean = stripExtendedPathPrefix(dir);
    if (clean && !expanded.includes(clean)) expanded.push(clean);
  };
  for (const seed of seeds) {
    pushUnique(seed);
    const slash = stripExtendedPathPrefix(seed).replaceAll("\\", "/");
    const wslMatch = /^\/\/(?:wsl\.localhost|wsl\$)\/[^/]+(\/.*)$/iu.exec(slash);
    if (wslMatch?.[1]) pushUnique(wslMatch[1]);
    const winDrive = /^([a-z]):\/(.*)$/iu.exec(slash);
    if (winDrive) pushUnique(`/mnt/${winDrive[1].toLowerCase()}/${winDrive[2]}`);
    const mntDrive = /^\/mnt\/([a-z])\/(.*)$/u.exec(slash);
    if (mntDrive) pushUnique(`${mntDrive[1].toUpperCase()}:/${mntDrive[2]}`);
  }
  return expanded;
}

export function prefetchFileMenuCapabilities(probe) {
  if (!probe?.payload || !probe?.cacheKey) return null;
  if (session?.capabilities?.workspaceFileCapabilities !== true || typeof api !== "function") return null;
  if (peekFileMenuCapabilities(probe.cacheKey)) return null;
  const existing = fileMenuCapabilitiesInFlight.get(probe.cacheKey);
  if (existing && existing.epoch === fileMenuCapabilitiesEpoch) return existing.promise;
  return probeFileMenuCapabilities(probe.payload, {
    cacheKey: probe.cacheKey,
    ownerKey: probe.ownerKey || "",
    requestedPath: probe.requestedPath || ""
  });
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
    load: signal => probeFileMenuCapabilities(probe.payload, {
      cacheKey: probe.cacheKey,
      signal,
      ownerKey: probe.ownerKey || "",
      requestedPath: probe.requestedPath || ""
    }),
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
  canQuoteFile = false,
  onQuoteFile = null,
  fullPath = "",
  relativePath = "",
  onCopyFullPath = null,
  onCopyRelativePath = null
} = {}) {
  // ARCH-005 首批生产接入：正文链接、文件树与变更列表右键菜单统一经 core/object-capabilities.js
  // 的对象能力描述器生成声明式菜单项，100% 保持 UI-005 既有顺序、图标、文案、分隔线与跨端裁剪；
  // 下方分支仅作为剥离 import 的历史 harness-ui-state VM 源码切片测试兼容兜底，待 Phase 4 迁出至原生 ESM 后退役。
  if (typeof buildWorkspaceTargetMenuDescriptors === "function") {
    return buildWorkspaceTargetMenuDescriptors(
      {
        path: path || relativePath || fullPath,
        fullPath,
        relativePath,
        kind,
        status,
        size,
        capabilities
      },
      {
        valid,
        readOnly,
        android,
        canOpenFile,
        showIndependentWindow,
        canOpenIndependentWindow,
        canOpenBrowser,
        supportsOpenIn: Boolean(opening),
        supportsRevealInExplorer: Boolean(opening),
        openInDisabled: Boolean(opening?.disabled),
        opening,
        canQuote: Boolean(canQuoteFile),
        normalizeRelativePath: typeof normalizeWorkspaceRelativePath === "function"
          ? normalizeWorkspaceRelativePath : null
      },
      {
        onOpenFile,
        onOpenIndependentWindow,
        onOpenBrowser,
        renderRevealIcon: () => applicationIcon("fileManager"),
        onQuote: onQuoteFile,
        onCopyPath: value => (onCopyFullPath ? onCopyFullPath(value) : void copyText(value)),
        onCopyRelativePath: value => (onCopyRelativePath ? onCopyRelativePath(value) : void copyText(value)),
        preserveInvalidItems: true
      }
    );
  }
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
  // OPT-011：可写工作区文件/目录（必须有合法工作区内相对路径，项目外文件不开放整文件引用）新增「引用此文件/目录到输入框」，
  // 优先采用后端权威返回的工作区根相对路径（解决 Git 子目录会话基准错位与目录/文件区分），不拷贝磁盘副本。
  const quoteSourcePath = capabilities?.outsideWorkspace === true
    ? ""
    : (capabilities?.workspaceRelativePath || relativePath || "");
  const normalizedRelPath = quoteSourcePath
    ? (typeof normalizeWorkspaceRelativePath === "function"
      ? normalizeWorkspaceRelativePath(quoteSourcePath)
      : String(quoteSourcePath).replaceAll("\\", "/").replace(/^\.\/+/, ""))
    : "";
  const isDirectoryTarget = capabilities?.kind === "directory" || kind === "directory";
  if (canQuoteFile && !readOnly && resolved.exists && normalizedRelPath && typeof onQuoteFile === "function") {
    openItems.push({
      value: "quoteFile",
      label: isDirectoryTarget ? "引用此目录到输入框" : "引用此文件到输入框",
      icon: "quote",
      disabled: !valid,
      action: () => onQuoteFile(normalizedRelPath, { isDirectory: isDirectoryTarget })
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

export function localFileReferenceActions({ openFile, getThread = null, getThreadId = null, getParentThreadId = null } = {}) {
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
  // 统一解析可执行文件引用：复用 file-reference.js 单源校验（标准本地路径、跨项目绝对路径/受限 WSL UNC 与工作区相对路径），
  // 保持普通公网协议相对 URL（//example.com/...）与非法路径的严格拦截。
  const resolveActionableFileReference = path => {
    const standard = localFileReference(path, true, false, { decode: false });
    if (standard) return standard;
    const abs = normalizeAbsoluteMentionPath(path);
    if (abs) return { path: abs, name: abs.split("/").at(-1) || abs, line: null };
    if (typeof normalizeWorkspaceRelativePath === "function") {
      const normalized = normalizeWorkspaceRelativePath(path);
      if (normalized) return { path: normalized, name: normalized.split("/").at(-1) || normalized, line: null };
      return null;
    }
    return localFileReference(path, true, true, { decode: false });
  };
  const resolvePreviewTarget = (path, line, owner) => {
    if (!owns(owner)) return null;
    const reference = resolveActionableFileReference(path);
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
  const buildOptions = (path, line, owner, capabilities = null, triggerNode = null) => {
    const opening = fileOpenInMenu(path, { getItem: () => owns(owner) ? owner.item : null });
    const showIndependentWindow = independentFileWindowSupported();
    const baseDirs = expandWorkspaceBaseDirs(owner);
    const { fullPath, relativePath } = resolveFileCopyPaths(path, { baseDirs, workspaceRelative: false });
    const resolvedPreview = resolvePreviewTarget(path, line, owner);
    // 兜底阶段（capabilities 为空）优先复用正文渲染期已落库的路径探活结果，避免目录链接先显示「引用此文件」再跳变。
    const fallbackKind = (() => {
      if (triggerNode?.dataset?.fileMentionDir === "true") return "directory";
      if (!capabilities && owner?.key) {
        const ref = resolveActionableFileReference(path);
        const verified = ref ? peekVerifiedFilePath(owner.key, ref.path, { includeDirectories: true }) : null;
        if (verified && typeof verified === "object" && verified.kind === "directory") return "directory";
      }
      return "file";
    })();
    // 用户要求（UI-005）：按真实文件能力与场景隐藏不适用项，保持固定顺序；
    // 浏览器打开沿用 Android 内置/其他端系统默认浏览器，复制均不附加行号，旧会话/授权的操作不得借用当前身份。
    return buildFileContextMenuOptions({
      valid: owns(owner),
      path,
      kind: fallbackKind,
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
        if (!resolved) return;
        // Android 内置浏览器优先传递服务端已确认的工作区相对路径（如 temp/permission-menu-preview.html），
        // 使地址栏展示简洁且 HTML 内 ../assets/... 相对资源直接对齐工作区根目录。
        const browserTarget = typeof isAndroidContainer === "function" && isAndroidContainer()
            && capabilities?.outsideWorkspace !== true && capabilities?.workspaceRelativePath
          ? capabilities.workspaceRelativePath
          : resolved.target;
        void openLocalFileInBrowser(browserTarget, customOwner ? owner.item.id : null);
      },
      opening,
      canQuoteFile: Boolean(
        capabilities?.outsideWorkspace !== true
        && (capabilities?.workspaceRelativePath || relativePath)
        && typeof resolveTargetWritablePane === "function"
        && (() => {
          const targetPane = resolveTargetWritablePane(triggerNode, { sourceThreadId: owner?.item?.id || "" });
          if (!targetPane?.composer) return false;
          if (typeof targetPane.composer.canInsertFileMention === "function") {
            return Boolean(targetPane.composer.canInsertFileMention());
          }
          return typeof targetPane.composer.insertFileMention === "function";
        })()
      ),
      // 用户拍板（2026-12-08）：正文文件链接右键「引用此文件/目录到输入框」改为直接向编辑框光标处插入行内 `@path` 芯片，
      // 不再塞入顶部引用胶囊栏，保持与侧栏文件树/变更列表右键一致。
      onQuoteFile: (relPath, info) => {
        if (!owns(owner) || typeof resolveTargetWritablePane !== "function") return;
        const targetPane = resolveTargetWritablePane(triggerNode, { sourceThreadId: owner?.item?.id || "" });
        if (!targetPane?.composer?.insertFileMention) return;
        const inMobileFullScreen = Boolean(
          triggerNode?.closest?.(".session-tools-screen") && !triggerNode?.closest?.(".workspace-reader")
        );
        const isDir = info?.isDirectory === true || capabilities?.kind === "directory";
        const sourceProjectId = String(owner?.item?.projectId || "").trim();
        const res = targetPane.composer.insertFileMention({
          path: relPath,
          isDir,
          ...(sourceProjectId ? { projectId: sourceProjectId } : {})
        }, {
          focus: !inMobileFullScreen,
          expandApproval: !inMobileFullScreen
        });
        if (!res?.ok && res?.error) notice(res.error, !res.duplicate);
      },
      fullPath,
      relativePath,
      onCopyFullPath: value => { if (owns(owner)) void copyText(value); },
      onCopyRelativePath: value => { if (owns(owner)) void copyText(value); }
    });
  };
  const probeThreadIdFor = owner => {
    const parentId = (typeof getParentThreadId === "function" ? getParentThreadId() : null)
      || owner?.item?.openedFromThreadId || owner?.item?.parentThreadId || null;
    // 侧边会话（含临时/已关闭/空闲释放侧边）与父会话共享工作区；沿用与 currentFileBrowserThreadId 一致的父会话身份探测。
    if (owner?.item?.viewKind === "side" && parentId) return parentId;
    return owner?.item?.id || null;
  };
  return {
    openFile: preview,
    openSkillFile,
    canVerifyPaths() {
      return supportsWorkspacePathsExist();
    },
    isOwnerReady() {
      const owner = currentOwner();
      // 跳过尚未补全 cwd 的初始 stub thread，避免按 cwd="" 发包后因真实 thread 到达产生 owner.key 漂移被丢弃。
      return !!owner && typeof owner.item?.cwd === "string" && owner.item.cwd.trim().length > 0;
    },
    getOwnerKey() {
      return currentOwner()?.key || null;
    },
    ownsKey(expectedKey) {
      return !!expectedKey && currentOwner()?.key === expectedKey;
    },
    peekPathExists(path, options = null) {
      const owner = currentOwner();
      if (!owner || typeof owner.item?.cwd !== "string" || !owner.item.cwd.trim()) return null;
      const reference = resolveActionableFileReference(path);
      return reference ? peekVerifiedFilePath(owner.key, reference.path, options) : false;
    },
    resolveImplicitFileRef(path, options = null) {
      return this.peekPathExists(path, options);
    },
    probePaths(paths, options = null) {
      const owner = currentOwner();
      const threadId = probeThreadIdFor(owner);
      if (!owner || !threadId || typeof owner.item?.cwd !== "string" || !owner.item.cwd.trim()
          || !supportsWorkspacePathsExist()) return Promise.resolve(null);
      const includeKinds = options?.includeKinds === true;
      const rawToNormalized = new Map();
      const normalizedPaths = [];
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
        const invalidMap = new Map();
        for (const raw of rawToNormalized.keys()) invalidMap.set(raw, false);
        return Promise.resolve(invalidMap);
      }
      return probeWorkspacePathsExist({
        ownerKey: owner.key,
        threadId,
        paths: normalizedPaths,
        owns: () => owns(owner),
        includeKinds
      }).then(resolved => {
        const mapped = new Map();
        for (const [raw, normalized] of rawToNormalized) {
          if (normalized === null) mapped.set(raw, false);
          else if (resolved?.has(normalized)) mapped.set(raw, resolved.get(normalized));
        }
        return mapped;
      });
    },
    getMenuOptions(path, line, capabilities = null) {
      return buildOptions(path, line, currentOwner(), capabilities);
    },
    prefetchContextMenu(path) {
      const owner = currentOwner();
      const reference = owns(owner) ? resolveActionableFileReference(path) : null;
      if (!owner || !reference) return null;
      return prefetchFileMenuCapabilities({
        cacheKey: JSON.stringify([owner.key, "file", "cwd", reference.path]),
        payload: { threadId: owner.item.id, kind: "file", path: reference.path, pathBase: "cwd" },
        ownerKey: owner.key,
        requestedPath: reference.path
      });
    },
    openContextMenu(link, path, line, position, onOpen = null) {
      const owner = currentOwner();
      const reference = owns(owner) ? resolveActionableFileReference(path) : null;
      // 能力探测接口显式传入 pathBase: "cwd"，由服务端按真实会话 cwd 与仓库边界解析，避免前端拼接宿主机绝对路径。
      const probe = owner && reference
        ? {
          cacheKey: JSON.stringify([owner.key, "file", "cwd", reference.path]),
          payload: { threadId: owner.item.id, kind: "file", path: reference.path, pathBase: "cwd" },
          ownerKey: owner.key,
          requestedPath: reference.path
        }
        : null;
      return openPopupWithFileCapabilities({
        trigger: link,
        position,
        // 遵循 markdown.js 防误关约定：AI 流式输出或图片排版引发 .messages 自动滚屏时不得吞掉正文文件右键菜单。
        cancelOnScroll: false,
        owns: () => owns(owner),
        buildOptions: capabilities => buildOptions(path, line, owner, capabilities, link),
        probe,
        onOpen
      });
    }
  };
}
