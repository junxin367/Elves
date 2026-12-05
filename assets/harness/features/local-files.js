// 在系统默认浏览器中打开会话工作区内的本机文件。

import { desktopWindowBridge, isAndroidContainer, openAndroidBrowser } from "../platform.js";
import { localFileReference } from "../file-reference.js";
import { isOpenableSkillPath, normalizeSkillFilePath } from "../skill-path.js";
import { openWorkspacePreviewWindow } from "../workspace-preview.js";
import { notice } from "../ui/notice.js";
import { copyText } from "../ui/clipboard.js";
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

// 会话正文、文件列表与变更列表共用此菜单工厂，确保三处右键菜单项顺序、图标、分隔线与跨端裁剪完全一致：
// 本机桌面端：打开文件 → 独立窗口打开 → 浏览器打开 → 在 File Explorer 打开 → 打开方式 →（分隔线）复制路径 → 复制相对路径；
// 远程 PC / 手机 / PWA / Android：打开文件 → 浏览器打开 →（分隔线）复制路径 → 复制相对路径（不留独立窗口与本机应用禁用占位）。
export function buildFileContextMenuOptions({
  valid = true,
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
  return [
    { value: "openFile", label: "打开文件", icon: "folder",
      disabled: !valid || !canOpenFile || typeof onOpenFile !== "function",
      action: () => onOpenFile?.() },
    ...(showIndependentWindow ? [
      { value: "openPreviewWindow", label: "独立窗口打开", icon: "window",
        disabled: !valid || !canOpenIndependentWindow || typeof onOpenIndependentWindow !== "function",
        action: () => onOpenIndependentWindow?.() }
    ] : []),
    { value: "openBrowser", label: "浏览器打开", icon: "globe",
      disabled: !valid || !canOpenBrowser || typeof onOpenBrowser !== "function",
      action: () => onOpenBrowser?.() },
    ...(opening ? [
      { value: "revealFile", label: "在 File Explorer 打开",
        renderIcon: () => applicationIcon("fileManager"), disabled: opening.disabled,
        action: () => opening.openTarget({ target: "fileManager" }) },
      { ...opening, value: "openIn", label: "打开方式", icon: "window" }
    ] : []),
    { value: "copyPath", label: "复制路径", icon: "copy", separatorBefore: true,
      disabled: !valid || !fullPath,
      action: () => onCopyFullPath ? onCopyFullPath(fullPath) : void copyText(fullPath) },
    { value: "copyRelativePath", label: "复制相对路径", icon: "copy",
      disabled: !valid || !relativePath,
      action: () => onCopyRelativePath ? onCopyRelativePath(relativePath) : void copyText(relativePath) }
  ];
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
  return { openFile: preview, openSkillFile, getMenuOptions(path, line) {
    const owner = currentOwner();
    const opening = fileOpenInMenu(path, { getItem: () => owns(owner) ? owner.item : null });
    const showIndependentWindow = independentFileWindowSupported();
    const wslUncCwd = owner?.item?.wslDistribution && owner?.item?.linuxCwd?.startsWith("/")
      ? `//wsl.localhost/${owner.item.wslDistribution}${owner.item.linuxCwd}` : "";
    const baseDirs = [owner?.item?.cwd, owner?.item?.linuxCwd, wslUncCwd].filter(Boolean);
    const { fullPath, relativePath } = resolveFileCopyPaths(path, { baseDirs, workspaceRelative: false });
    // 用户要求：打开文件下方增加“独立窗口打开”（仅本机桌面端，手机/远程不显示），复制路径下方增加“复制相对路径”；
    // 浏览器打开沿用 Android 内置/其他端系统默认浏览器，复制均不附加行号，旧会话/授权的操作不得借用当前身份。
    return buildFileContextMenuOptions({
      valid: owns(owner),
      canOpenFile: typeof openFile === "function",
      onOpenFile: () => preview(path, line, owner),
      showIndependentWindow,
      canOpenIndependentWindow: owns(owner) && !!resolvePreviewTarget(path, line, owner),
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
      canOpenBrowser: owns(owner),
      onOpenBrowser: () => { if (owns(owner)) void openLocalFileInBrowser(path, customOwner ? owner.item.id : null); },
      opening,
      fullPath,
      relativePath,
      onCopyFullPath: value => { if (owns(owner)) void copyText(value); },
      onCopyRelativePath: value => { if (owns(owner)) void copyText(value); }
    });
  } };
}
