// 本机客户端的工作区打开入口；目录、应用检测与启动均由独立 Harness 完成。
import { button, element } from "../../ui/dom.js";
import { icon } from "../../ui/icons.js";
import { notice } from "../../ui/notice.js";
import { confirmAction } from "../../ui/dialog.js";
import { activePopup, closePopup, openPopup, renderPopup } from "../../ui/popup.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { getNativeConnectionVersion, getPageLeaving, session, getSidebar } from "../../core/state.js";
import { randomId } from "../../core/util.js";
import { validateRemoteReceipt } from "../../channels.js";
import { reloadThread } from "../../core/actions.js";
import { api } from "../api.js";
import { privateInputScope, threadReadOnlyApartFromOwnership } from "./capabilities.js";
import { relatedSessionView } from "./related-state.js";
import { currentThreadDisplay } from "./thread-cache.js";

// 用户要求统一实例相关 Open in 入口：
// 1) 实例 CLI 会话入口（codexCli / claudeCli / antigravityCli）：点击进入当前会话，无可用原图标时显示对应实例标识；
// 2) 纯 WSL 入口（wsl）：仅对 WSL 会话开放，使用 WSL 企鹅图标，点击只进入对应 WSL 系统终端；
// ID 须与独立服务 open_in.rs 的 TARGET_SPECS 同步，不能在前端再次过滤掉已支持应用。
const applicationIds = new Set([
  "vscode",
  "visualStudio",
  "sublimeText",
  "githubDesktop",
  "fileManager",
  "gitBash",
  "cmder",
  "rider",
  "intellij",
  "powershell",
  "wsl",
  "codexCli",
  "claudeCli",
  "antigravityCli",
]);
const CLI_ICON_BY_TARGET = Object.freeze({
  codexCli: "codex",
  claudeCli: "claude",
  antigravityCli: "antigravity",
});
function isSessionCliTarget(targetId) {
  return targetId === "codexCli" || targetId === "claudeCli" || targetId === "antigravityCli";
}
function sessionTargetAllowed(targetId, context) {
  if (targetId === "wsl") return !context?.path && !context?.projectId && context?.wslInstance === true;
  if (isSessionCliTarget(targetId)) {
    return !context?.path && !context?.projectId && context?.cliTarget === targetId;
  }
  return true;
}
const applicationPaths = {
  vscode:
    '<path d="M17.25 2.8 7.57 11.6 3.4 8.43 1.5 9.5v5l1.9 1.08 4.17-3.18 9.68 8.8L22.5 19V5l-5.25-2.2Zm-.2 5.08v8.24L11.75 12l5.3-4.12Z"/>',
  // 仅当 Windows 没有返回所选文件的默认应用图标时，保留浅色底与蓝黄色文件夹。
  defaultApp:
    '<rect x="2" y="2" width="20" height="20" rx="5" fill="#f5f5f5"/><path d="M6 9a1.5 1.5 0 0 1 1.5-1.5h3L12 9h4.5a1.5 1.5 0 0 1 1.5 1.5v5A1.5 1.5 0 0 1 16.5 17h-9A1.5 1.5 0 0 1 6 15.5Z" fill="#eeb23e"/><path d="M8 11h8v4H8z" fill="#287acb"/><path d="M6 13.5h4l1 1.5h2l1-1.5h4v2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 15.5Z" fill="#f7c454"/>',
  visualStudio:
    '<path d="m17.34 2.5-8.8 6.7-4.42-3.42L1.5 7.1v9.8l2.62 1.32 4.42-3.42 8.8 6.7 5.16-2.06V4.56L17.34 2.5ZM4.65 9.35 7.7 12l-3.05 2.65v-5.3Zm12.5-1.82v8.94L11.28 12l5.87-4.47Z"/>',
  githubDesktop:
    '<path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.86c-2.78.6-3.37-1.18-3.37-1.18-.45-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.52 2.34 1.08 2.91.83.09-.64.35-1.08.64-1.33-2.22-.25-4.55-1.11-4.55-4.94 0-1.09.39-1.98 1.03-2.68-.1-.26-.45-1.27.1-2.64 0 0 .84-.27 2.75 1.02A9.6 9.6 0 0 1 12 6.84c.85 0 1.71.11 2.51.34 1.91-1.29 2.75-1.02 2.75-1.02.55 1.37.2 2.38.1 2.64.64.7 1.03 1.59 1.03 2.68 0 3.84-2.34 4.69-4.57 4.94.36.31.68.92.68 1.85v2.74c0 .27.18.58.69.48A10 10 0 0 0 12 2Z"/>',
  fileManager: '<path d="M2 6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/>',
};

function workspaceOpenInAvailable() {
  // 用户要求远程 PC、手机、PWA 和 Android 屏蔽宿主机应用入口；本机身份必须来自服务端，不能只判断原生桥或屏幕尺寸。
  return session?.transport === "desktop" && session?.capabilities?.workspaceOpenIn === true;
}

function selectedOpenInThread(id) {
  if (readMainSessionState().thread?.id === id) return readMainSessionState().thread;
  // 用户要求切换会话时 Open in 不得先隐藏再显示：selection.js 切会话初期会先置空 thread 再异步请求 /api/read/thread，
  // 此时复用侧栏摘要与线程展示缓存保留当前会话元数据，避免按钮闪隐；无可用元数据或确认只读/子代理时再隐藏。
  const cached = currentThreadDisplay();
  const cachedItem = cached?.id === id ? cached : null;
  const list = getSidebar()
    ? [
        ...(getSidebar().recent || []),
        ...(getSidebar().pinnedThreads || []),
        ...(getSidebar().projects || []).flatMap(project => project.threads || []),
      ]
    : [];
  const summary = list.find(item => item?.id === id) || null;
  if (!summary && !cachedItem) return null;
  return { ...summary, ...cachedItem, cwd: cachedItem?.cwd || summary?.cwd || "" };
}

export function clientOpenInContext() {
  // 顶部入口另要求 Windows 独立客户端；关联阅读页及无会话页面不新增入口。
  // 用户要求会话被其他应用占用并不影响 Open in：占用只让输入区只读，这里不能因此隐藏入口（WSL 项在点击时再按占用状态处理）。
  if (
    typeof window.__TAURI__?.core?.invoke !== "function" ||
    getPageLeaving() ||
    readMainSessionState().creating ||
    !readMainSessionState().selectedId ||
    !workspaceOpenInAvailable() ||
    threadReadOnlyApartFromOwnership() ||
    relatedSessionView
  )
    return null;
  const active = selectedOpenInThread(readMainSessionState().selectedId);
  if (!active || active.viewKind === "subagent" || (active.readOnly === true && active.externalWriter !== true)) return null;
  const scope = privateInputScope(session);
  if (!scope) return null;
  // 用户要求实例相关 Open in 入口按实际执行实例严格区分：
  // WSL 实例同时开放纯 WSL 系统入口（wsl）与对应实例 CLI 入口；本机实例只开放对应实例 CLI 入口，不能按 cwd 路径格式推断。
  const instanceId = typeof active.instanceId === "string" ? active.instanceId : "";
  const wslInstance = instanceId.includes(":wsl:") && typeof active.wslDistribution === "string" && !!active.wslDistribution;
  const backend =
    active.backend || (instanceId.startsWith("claude:") ? "claude" : instanceId.startsWith("antigravity:") ? "antigravity" : "codex");
  const cliTarget =
    backend === "claude" ? "claudeCli" : backend === "antigravity" ? "antigravityCli" : backend === "codex" ? "codexCli" : null;
  const cwd = active.cwd || "";
  return {
    scope,
    threadId: readMainSessionState().selectedId,
    cwd,
    wslInstance,
    cliTarget,
    key: JSON.stringify([
      scope,
      readMainSessionState().selectedId,
      getNativeConnectionVersion(),
      cwd,
      active.backend || "",
      instanceId,
      active.wslDistribution || "",
      active.wslUser || "",
    ]),
  };
}

export function applicationIcon(target) {
  const id = typeof target === "string" ? target : target?.target;
  const node = element("span", `workspace-open-in-app-icon workspace-open-in-${id || "fallback"}`);
  node.setAttribute("aria-hidden", "true");
  const fallback = () => {
    if (CLI_ICON_BY_TARGET[id]) node.append(icon(CLI_ICON_BY_TARGET[id]));
    else if (id === "wsl") node.append(icon("wsl"));
    else if (applicationPaths[id]) node.innerHTML = `<svg viewBox="0 0 24 24" fill="currentColor">${applicationPaths[id]}</svg>`;
    else if (id === "sublimeText") node.textContent = "S";
    else if (["rider", "intellij"].includes(id)) node.append(element("span", "", id === "intellij" ? "IJ" : "RD"));
    else node.append(icon(["gitBash", "cmder", "powershell"].includes(id) ? "terminal" : "window"));
  };
  // 用户要求所有入口优先使用实际程序原图；项目和文件一级菜单没有目标列表，从当前本机授权取同一 Explorer 图标。
  const installedIcon =
    nativeIconData(target?.icon) ||
    (id === "fileManager" && workspaceOpenInAvailable() ? nativeIconData(session.openInExplorerIcon) : null);
  if (installedIcon) {
    const image = element("img");
    image.alt = "";
    image.addEventListener(
      "error",
      () => {
        node.replaceChildren();
        fallback();
      },
      { once: true },
    );
    image.src = installedIcon;
    node.append(image);
  } else fallback();
  return node;
}

function normalizeTargets(result, context) {
  if (
    result?.ok !== true ||
    typeof result.root !== "string" ||
    !result.root ||
    result.root.length > 32768 ||
    !Array.isArray(result.targets)
  )
    throw new Error("工作区应用列表无效，请重新打开会话。");
  if (context?.path && result.path !== context.path) throw new Error("应用列表与所选文件不一致，请重新打开文件菜单。");
  const seen = new Set();
  // Default app 只属于正文文件的打开方式；实例相关 CLI/WSL 项仅放行与当前会话归属匹配的目标。
  const targets = result.targets
    .filter(
      target =>
        target &&
        (target.target === "defaultApp" ? !!context?.path : applicationIds.has(target.target)) &&
        sessionTargetAllowed(target.target, context) &&
        target.available === true &&
        typeof target.label === "string" &&
        target.label.length <= 80 &&
        target.label.trim() &&
        !seen.has(target.target) &&
        seen.add(target.target),
    )
    .map(({ target, label, icon, occupancy }) => {
      const installedIcon = nativeIconData(icon);
      // 仅实例 CLI 会话入口带会话占用状态；纯 WSL 入口只进入系统终端，不参与会话占用锁定。
      const held = isSessionCliTarget(target) && ["free", "harnessIdle", "harnessBusy", "external"].includes(occupancy) ? occupancy : null;
      return { target, label, ...(installedIcon ? { icon: installedIcon } : {}), ...(held ? { occupancy: held } : {}) };
    });
  return { root: result.root, targets };
}

function nativeIconData(value) {
  return typeof value === "string" && value.length <= 200000 && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

function preferenceKey(context, root) {
  // 与原逻辑一致按目录记住首选应用；仅保存应用 ID，按当前服务 Origin、设备授权和目录隔离。
  return `elves-open-in-v1:${JSON.stringify([context.scope, root])}`;
}
function preferredTarget(context, result) {
  let preferred = "";
  try {
    preferred = localStorage.getItem(preferenceKey(context, result.root)) || "";
  } catch {}
  return result.targets.find(target => target.target === preferred) || result.targets[0] || null;
}

// 用户要求：通过实例 CLI 入口（无论本机还是 WSL）进入当前会话时，别的应用已持有就在页面内提示“已在另一个应用中打开”；
// Elves 自己持有且空闲时，弹窗询问是否关闭当前会话占用，确认后才同步关闭再在终端打开同一个会话；
// Elves 自己正在执行任务时不能关闭。纯 WSL 系统入口只开系统终端，不走此占用拦截。
function isTerminalSessionTarget(targetId) {
  return targetId === "codexCli" || targetId === "claudeCli" || targetId === "antigravityCli";
}
async function sessionOpenDecision(chosen) {
  const dest = chosen.label || "终端";
  switch (chosen.occupancy) {
    case "external":
      notice(
        chosen.target === "claudeCli"
          ? "该会话已在另一个应用中打开，请先在那边关闭会话，或在输入区点“关闭其他占用”。"
          : "该会话已在另一个应用中打开，请先在那边关闭会话后再试。",
        true,
      );
      return null;
    case "harnessBusy":
      notice(`会话正在执行任务，无法关闭占用。请先停止任务或等待完成后再打开 ${dest}。`, true);
      return null;
    case "harnessIdle":
      return (await confirmAction(
        `在 ${dest} 中打开`,
        `Elves 正在占用这个会话。继续会先关闭 Elves 对它的占用，再在 ${dest} 中打开同一个会话；之后要回到 Elves 继续，需要先在 ${dest} 里关闭该会话。`,
        "关闭占用并打开",
      ))
        ? "release"
        : null;
    default:
      return "open";
  }
}

// 终端里的 CLI 启动并登记占用需要一到两秒；稍后重新读取会话，让“已在另一个应用中打开”提示及时出现，用户不必手动重试。
function recheckOwnershipAfterTerminalOpen(threadId) {
  for (const delay of [2500, 7000])
    setTimeout(() => {
      if (!getPageLeaving() && readMainSessionState().selectedId === threadId) void reloadThread().catch(() => {});
    }, delay);
}

const workspaceOpenRequests = new Set();
async function performWorkspaceOpenIn(context, chosen, owns, { rememberPreference = !context?.path && !context?.projectId } = {}) {
  const key = JSON.stringify([
    context?.scope,
    ...(context?.projectId ? ["project", context.projectId] : [context?.threadId]),
    context?.path || "",
  ]);
  if (!owns(context) || workspaceOpenRequests.has(key)) return null;
  workspaceOpenRequests.add(key);
  let releaseHarness = false;
  if (isTerminalSessionTarget(chosen.target)) {
    // 弹窗期间会话或授权可能已变化；确认后重新核对身份，不能把旧点击派发给新会话。
    const decision = await sessionOpenDecision(chosen).catch(() => null);
    if (!decision || !owns(context)) {
      workspaceOpenRequests.delete(key);
      return null;
    }
    releaseHarness = decision === "release";
  }
  let dispatching = false,
    timer = null,
    operationKey = null;
  try {
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 45000);
    // 顶部 Open in、会话与项目右键菜单共用持久回执；结果未知时仅核对同一请求，不能重复启动应用。
    // 文件与项目操作各自按身份隔离回执；会话目录操作保留既有存储键，结果未知时不能互相覆盖。
    operationKey = context.projectId
      ? `elves-open-in-request-v1:${JSON.stringify([
          context.scope,
          "project",
          context.projectId,
          chosen.target,
          ...(context.path ? [context.path] : []),
        ])}`
      : `elves-open-in-request-v1:${JSON.stringify([
          context.scope,
          context.threadId,
          chosen.target,
          ...(context.path ? [context.path] : []),
        ])}`;
    let requestId;
    try {
      requestId = sessionStorage.getItem(operationKey);
      if (!/^[A-Za-z0-9-]{1,100}$/.test(requestId || "")) {
        requestId = randomId();
        sessionStorage.setItem(operationKey, requestId);
      }
    } catch {
      throw new Error("无法保留工作区打开请求，请允许客户端存储后重试。");
    }
    if (!owns(context)) return null;
    dispatching = true;
    const identityPayload = context.projectId ? { projectId: context.projectId } : { threadId: context.threadId };
    const response = await api(
      "/api/workspace/open-in",
      {
        ...identityPayload,
        target: chosen.target,
        ...(context.path ? { path: context.path } : {}),
        ...(releaseHarness ? { releaseHarness: true } : {}),
      },
      requestId,
      controller.signal,
    );
    const receipt = validateRemoteReceipt(response, requestId);
    if (receipt.state === "failed") {
      sessionStorage.removeItem(operationKey);
      throw Object.assign(new Error(receipt.result?.message || "无法打开工作区"), { code: receipt.result?.code || 422 });
    }
    if (receipt.state !== "completed") throw new Error("无法确认应用启动结果");
    const opened = receipt.result;
    if (opened.target !== chosen.target || typeof opened.root !== "string" || (context.path && opened.path !== context.path))
      throw new Error("无法确认应用启动结果");
    sessionStorage.removeItem(operationKey);
    if (!owns(context)) return null;
    // 正文选择某个文件的打开程序或项目右键直达资源管理器，均不改变顶部按工作目录记忆的首选应用。
    if (rememberPreference) {
      try {
        localStorage.setItem(preferenceKey(context, opened.root), chosen.target);
      } catch {
        notice("应用启动请求已提交，但首选打开方式未能保存。", true);
      }
    }
    // 用户要求去除部分程序打开成功但前台未确认时的提示（含兼容旧服务端可能返回的 warning）；
    // 仍保留成功回执清理与首选应用记忆，不因前台未确认而重复启动。
    if (isTerminalSessionTarget(chosen.target)) recheckOwnershipAfterTerminalOpen(context.threadId);
    return opened;
  } catch (error) {
    if (!owns(context)) return null;
    const unknown = dispatching && (error.outcomeUnknown === true || (!error.notSubmitted && !Number.isInteger(error.code)));
    if (dispatching && !unknown && (error.notSubmitted || Number.isInteger(error.code)))
      try {
        sessionStorage.removeItem(operationKey);
      } catch {}
    notice(unknown ? "未能确认应用启动结果，请先查看远程电脑，勿重复点击。" : error.message || "无法打开工作区", true);
    return null;
  } finally {
    clearTimeout(timer);
    workspaceOpenRequests.delete(key);
  }
}

export function mountWorkspaceOpenIn({ anchor, beforeOpen = () => {} }) {
  const group = element("div", "workspace-open-in");
  group.hidden = true;
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "打开工作区");
  const primary = button("", "用首选应用打开工作区", () => void activate(), "workspace-open-in-primary");
  const arrow = button("", "选择打开方式", () => void showMenu(), "workspace-open-in-arrow");
  primary.type = arrow.type = "button";
  arrow.setAttribute("aria-haspopup", "menu");
  arrow.setAttribute("aria-expanded", "false");
  arrow.append(icon("chevron"));
  arrow.popupClassName = "workspace-open-in-menu";
  arrow.popupWidth = 178;
  // 用户要求 Open in 固定向左；首次打开、列表刷新和全局重定位均使用自身定位，保留 178px 宽度及 6px 垂直间隔。
  arrow.popupFit = fitMenu;
  group.append(primary, arrow);
  anchor.before(group);

  let contextKey = null,
    loaded = null,
    pending = null,
    opening = false,
    disposed = false;
  let displayedPrimaryKey = null,
    lastPrimary = null,
    lastScope = null;
  const targetsCache = new Map();
  const current = () => (!disposed && group.isConnected ? clientOpenInContext() : null);
  const owns = context => !!context && current()?.key === context.key;
  const ownsPopup = () => activePopup?.trigger === arrow;
  function rememberTargetsCache(context, result) {
    if (!context?.scope) return;
    for (const root of new Set([context.cwd || "", result.root || ""].filter(Boolean))) {
      const key = JSON.stringify([context.scope, root, !!context.wslInstance, context.cliTarget || ""]);
      targetsCache.delete(key);
      targetsCache.set(key, result);
      while (targetsCache.size > 32) targetsCache.delete(targetsCache.keys().next().value);
    }
  }
  function previewPrimary(context) {
    if (!context) return null;
    if (context.cwd) {
      const cached = targetsCache.get(JSON.stringify([context.scope, context.cwd, !!context.wslInstance, context.cliTarget || ""]));
      if (cached) return preferredTarget(context, cached);
      let preferred = "";
      try {
        preferred = localStorage.getItem(preferenceKey(context, context.cwd)) || "";
      } catch {}
      if (applicationIds.has(preferred) && sessionTargetAllowed(preferred, context))
        return lastPrimary?.target === preferred ? lastPrimary : { target: preferred };
    }
    return lastPrimary && sessionTargetAllowed(lastPrimary.target, context) ? lastPrimary : null;
  }
  function setPrimary(target) {
    // 切换会话期间首选图标未变时跳过重建 DOM，避免应用图标或 PNG 短暂闪回默认窗口图标。
    const key = target ? JSON.stringify([target.target || "", target.icon || ""]) : "fallback";
    if (key !== displayedPrimaryKey) {
      displayedPrimaryKey = key;
      primary.replaceChildren(applicationIcon(target));
    }
    const title = target?.label ? `用 ${target.label} 打开工作区` : "用首选应用打开工作区";
    primary.title = title;
    primary.setAttribute("aria-label", title);
    lastPrimary = target?.target ? target : null;
  }
  function syncDisabled() {
    const valid = !!current();
    primary.disabled = !valid || opening || loaded?.targets.length === 0;
    arrow.disabled = !valid || opening;
    primary.setAttribute("aria-busy", String(opening));
  }
  function close() {
    if (ownsPopup()) closePopup();
  }
  function cancelRead() {
    pending?.controller.abort();
    pending = null;
  }
  async function readTargets(context, force = false) {
    if (!force && loaded && loaded.key === context.key && Date.now() - loaded.at < 5000) return loaded;
    if (pending?.key === context.key) return pending.promise;
    const request = { key: context.key, controller: new AbortController(), promise: null };
    pending = request;
    request.promise = api("/api/workspace/open-in-targets", { threadId: context.threadId }, undefined, request.controller.signal)
      .then(value => {
        const result = normalizeTargets(value, context);
        rememberTargetsCache(context, result);
        if (typeof rememberWorkspaceOpenInTargets === "function") rememberWorkspaceOpenInTargets(context, result);
        if (owns(context) && pending === request) {
          loaded = { ...result, key: context.key, at: Date.now() };
          setPrimary(preferredTarget(context, result));
          syncDisabled();
        }
        return result;
      })
      .finally(() => {
        if (pending === request) pending = null;
      });
    return request.promise;
  }
  function fitMenu() {
    if (!ownsPopup()) return;
    const box = group.getBoundingClientRect(),
      viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0,
      top = viewport?.offsetTop || 0;
    const width = viewport?.width || window.innerWidth,
      height = viewport?.height || window.innerHeight;
    if (group.hidden || !current() || box.bottom <= top || box.top >= top + height) {
      close();
      return;
    }
    const popup = activePopup.node,
      below = Math.max(0, top + height - box.bottom - 14);
    const above = Math.max(0, box.top - top - 14);
    popup.style.width = `${Math.min(178, width - 16)}px`;
    popup.style.maxHeight = `${Math.min(360, Math.max(below, above))}px`;
    const menuHeight = popup.getBoundingClientRect().height;
    const upward = menuHeight > below && above > below;
    // 用户要求远程 Open in 固定向左展开，右边缘对齐整个按钮组；两侧保留 8px 留白，空间不足时只平移、不反向展开。
    const menuWidth = popup.getBoundingClientRect().width;
    popup.style.left = `${Math.max(left + 8, Math.min(box.right - menuWidth, left + width - menuWidth - 8))}px`;
    popup.style.top = `${upward ? Math.max(top + 8, box.top - menuHeight - 6) : box.bottom + 6}px`;
  }
  function menuOptions(context, result) {
    // 用户要求顶部 Open in 下拉菜单图标按公共菜单规范使用 1em（随字号缩放），
    // 与右键“打开方式”子菜单一致通过 renderIcon 交给 ui/menu-parts.js 附加 .menu-icon，不得手工 prepend 绕过。
    return result.targets.length
      ? result.targets.map(target => ({
          value: target.target,
          label: target.label,
          iconKey: target.icon || "",
          renderIcon: () => applicationIcon(target),
          action: () => activate(target, context),
        }))
      : [{ label: "未检测到可用应用", disabled: true }];
  }
  async function showMenu() {
    if (ownsPopup()) {
      closePopup(true);
      return;
    }
    const context = current();
    if (!context || opening) return;
    beforeOpen();
    // 用户要求去掉弹出菜单顶部的 Open in 描述：只展示应用列表，保留按钮的无障碍名称。
    arrow.menuOptions = loaded?.key === context.key ? menuOptions(context, loaded) : [{ label: "正在加载可用应用…", disabled: true }];
    openPopup(arrow);
    try {
      const result = await readTargets(context, true);
      if (!owns(context) || !ownsPopup()) return;
      arrow.menuOptions = menuOptions(context, result);
      renderPopup();
      fitMenu();
      const first = activePopup.list.querySelector("button:not(:disabled)");
      if (document.activeElement === arrow || !activePopup.node.contains(document.activeElement)) first?.focus();
    } catch (error) {
      if (!owns(context) || !ownsPopup() || error.name === "AbortError") return;
      arrow.menuOptions = [{ label: "重新加载应用列表", action: () => showMenu() }];
      renderPopup();
      fitMenu();
      notice(error.message || "无法读取工作区应用", true);
    }
  }
  async function activate(target = null, expected = null) {
    const context = expected || current();
    if (opening || !owns(context)) return;
    opening = true;
    close();
    syncDisabled();
    try {
      // 首选按钮同样先刷新真实可用应用；异步准备后再次核对会话，旧点击不能打开切换后的会话目录。
      const result = await readTargets(context, true);
      if (!owns(context)) return;
      const chosen = target ? result.targets.find(value => value.target === target.target) : preferredTarget(context, result);
      if (!chosen) throw new Error("未找到可用的打开方式，请重新选择应用。");
      const opened = await performWorkspaceOpenIn(context, chosen, owns);
      if (opened && owns(context)) setPrimary(chosen);
    } catch (error) {
      if (owns(context) && error.name !== "AbortError") notice(error.message || "无法打开工作区", true);
    } finally {
      opening = false;
      if (!disposed) syncDisabled();
    }
  }
  function updateContext() {
    const context = current();
    if ((context?.key || null) === contextKey) {
      syncDisabled();
      return;
    }
    contextKey = context?.key || null;
    close();
    cancelRead();
    loaded = null;
    if (lastScope && context?.scope && lastScope !== context.scope) {
      targetsCache.clear();
      if (typeof clearWorkspaceOpenInTargetsCache === "function") clearWorkspaceOpenInTargetsCache();
      lastPrimary = null;
    }
    if (context) lastScope = context.scope;
    setPrimary(previewPrimary(context));
    group.hidden = !context;
    syncDisabled();
    if (context)
      void readTargets(context).catch(error => {
        if (owns(context) && error.name !== "AbortError") primary.title = error.message || "无法读取工作区应用";
      });
  }
  const resize = typeof ResizeObserver === "function" ? new ResizeObserver(fitMenu) : null;
  resize?.observe(anchor.parentElement);
  const visibility = () => {
    if (document.hidden) {
      close();
      cancelRead();
    }
  };
  window.addEventListener("resize", fitMenu);
  window.addEventListener("blur", close);
  window.visualViewport?.addEventListener("resize", fitMenu);
  document.addEventListener("visibilitychange", visibility);
  setPrimary(null);
  updateContext();
  return {
    updateContext,
    close,
    dispose() {
      if (disposed) return;
      close();
      cancelRead();
      targetsCache.clear();
      lastPrimary = null;
      disposed = true;
      resize?.disconnect();
      group.remove();
      window.removeEventListener("resize", fitMenu);
      window.removeEventListener("blur", close);
      window.visualViewport?.removeEventListener("resize", fitMenu);
      document.removeEventListener("visibilitychange", visibility);
    },
  };
}

function sidebarOpenInContext(item) {
  // 与顶部入口一致：被其他应用占用的会话，右键菜单里的“打开方式”同样保留。
  if (getPageLeaving() || !item?.id || !workspaceOpenInAvailable() || threadReadOnlyApartFromOwnership(item.id)) return null;
  const scope = privateInputScope(session);
  if (!scope) return null;
  const instanceId = typeof item.instanceId === "string" ? item.instanceId : "";
  const wslInstance = instanceId.includes(":wsl:") && typeof item.wslDistribution === "string" && !!item.wslDistribution;
  const backend =
    item.backend || (instanceId.startsWith("claude:") ? "claude" : instanceId.startsWith("antigravity:") ? "antigravity" : "codex");
  const cliTarget =
    backend === "claude" ? "claudeCli" : backend === "antigravity" ? "antigravityCli" : backend === "codex" ? "codexCli" : null;
  return {
    scope,
    threadId: item.id,
    wslInstance,
    cliTarget,
    key: JSON.stringify([
      scope,
      item.id,
      getNativeConnectionVersion(),
      item.cwd || "",
      item.backend || "",
      instanceId,
      item.wslDistribution || "",
      item.wslUser || "",
    ]),
  };
}

export function threadOpenInMenu(item, { isAvailable = () => true } = {}) {
  if (!workspaceOpenInAvailable()) return null;
  const context = sidebarOpenInContext(item);
  // 本机“打开方式”跟随被右键的会话；不切换聊天或借用当前选中会话。
  const current = () =>
    isAvailable()
      ? sidebarOpenInContext(
          [
            ...(getSidebar()?.recent || []),
            ...(getSidebar()?.pinnedThreads || []),
            ...(getSidebar()?.projects || []).flatMap(project => project.threads || []),
          ].find(value => value.id === item.id),
        )
      : null;
  return createWorkspaceOpenInMenu(context, current);
}

export function fileOpenInMenu(path, { getItem, getProject } = {}) {
  if (!workspaceOpenInAvailable()) return null;
  // 文件路径只附着于原会话或新建项目身份；实际相对目录、Windows/WSL 映射及文件权限均由独立服务验证。
  const current = () => {
    const item = getItem?.();
    const context = item ? sidebarOpenInContext(item) : typeof getProject === "function" ? projectOpenInContext(getProject()) : null;
    return context && typeof path === "string" && path.trim() ? { ...context, path, key: JSON.stringify([context.key, path]) } : null;
  };
  const context = current();
  const menu = createWorkspaceOpenInMenu(context, current);
  const owns = expected => !!expected && current()?.key === expected.key;
  // 用户确认 UI-005 精简口径：文件级「打开方式」子菜单已去除与一级菜单重复的 File Explorer，
  // 因此一级「在 File Explorer 打开」直接派发 fileManager（与项目右键一致），不再依赖 open-in-targets 返回 fileManager。
  menu.revealFile = () => performWorkspaceOpenIn(context, { target: "fileManager" }, owns, { rememberPreference: false });
  return menu;
}

function projectOpenInContext(project) {
  if (
    getPageLeaving() ||
    !project?.id ||
    typeof project.cwd !== "string" ||
    !project.cwd.trim() ||
    !workspaceOpenInAvailable() ||
    session?.readOnly
  )
    return null;
  const scope = privateInputScope(session);
  if (!scope) return null;
  return {
    scope,
    projectId: project.id,
    key: JSON.stringify([scope, "project", project.id, getNativeConnectionVersion(), project.cwd]),
  };
}

export function projectOpenInExplorer(project) {
  // 用户要求项目右键菜单增加“在资源管理器中打开”；仅本机桌面可写工作区提供，远程 PC、手机、PWA 和 Android 不显示。
  if (!workspaceOpenInAvailable()) return null;
  const context = projectOpenInContext(project);
  const current = () => projectOpenInContext((getSidebar()?.projects || []).find(value => value?.id === project?.id));
  const owns = expected => !!expected && current()?.key === expected.key;
  return {
    disabled: !context,
    open: () => performWorkspaceOpenIn(context, { target: "fileManager" }, owns, { rememberPreference: false }),
  };
}

// 用户要求右键菜单的「打开方式」二级菜单提前加载、点击即可直接显示：
// 顶部 Open in 与右键「打开方式」共享按完整上下文键（授权范围/会话或项目/连接代次/目录/实例/文件路径）隔离的 30 秒短缓存，
// 供父菜单刚打开且后台预加载尚在途中时零闪现渲染，预加载返回与点击启动前复核仍始终请求服务端真实结果。
const OPEN_IN_SUBMENU_CACHE_TTL_MS = 30000;
const OPEN_IN_SUBMENU_CACHE_MAX = 64;
const workspaceOpenInTargetsCache = new Map();
const workspaceOpenInTargetsInFlight = new Map();
const workspaceOpenInTextEditorsCache = new Map();
let workspaceOpenInCacheScope = null;
let workspaceOpenInCacheEpoch = 0;

function clearWorkspaceOpenInTargetsCache() {
  workspaceOpenInTargetsCache.clear();
  workspaceOpenInTargetsInFlight.clear();
  workspaceOpenInTextEditorsCache.clear();
  workspaceOpenInCacheEpoch++;
}
function textEditorsCacheKey(context) {
  if (!context?.scope || !context?.path) return "";
  const identity = context.projectId ? `project:${context.projectId}` : context.threadId || "";
  if (!identity) return "";
  return JSON.stringify([context.scope, identity, getNativeConnectionVersion(), context.cwd || ""]);
}
function rememberWorkspaceOpenInTargets(context, result) {
  if (!context?.key || !context?.scope || !result) return;
  if (workspaceOpenInCacheScope && workspaceOpenInCacheScope !== context.scope) {
    clearWorkspaceOpenInTargetsCache();
  }
  workspaceOpenInCacheScope = context.scope;
  workspaceOpenInTargetsCache.delete(context.key);
  workspaceOpenInTargetsCache.set(context.key, {
    key: context.key,
    scope: context.scope,
    result,
    at: Date.now(),
  });
  while (workspaceOpenInTargetsCache.size > OPEN_IN_SUBMENU_CACHE_MAX) {
    workspaceOpenInTargetsCache.delete(workspaceOpenInTargetsCache.keys().next().value);
  }
  // 同一会话/工作区下的文本类文件共享通用编辑器列表（排除文件专属 defaultApp），
  // 让右键新文本文件展开「打开方式」时零闪现渲染通用编辑器，后台预加载返回后再静默补齐 defaultApp。
  const editorKey = textEditorsCacheKey(context);
  if (editorKey) {
    const sharedEditors = result.targets.filter(item => item.target !== "defaultApp");
    if (sharedEditors.length) {
      workspaceOpenInTextEditorsCache.delete(editorKey);
      workspaceOpenInTextEditorsCache.set(editorKey, {
        scope: context.scope,
        result: { root: result.root, targets: sharedEditors },
        at: Date.now(),
      });
      while (workspaceOpenInTextEditorsCache.size > 32) {
        workspaceOpenInTextEditorsCache.delete(workspaceOpenInTextEditorsCache.keys().next().value);
      }
    }
  }
}
function forgetWorkspaceOpenInTargets(context) {
  if (context?.key) {
    workspaceOpenInTargetsCache.delete(context.key);
    workspaceOpenInTargetsInFlight.delete(context.key);
  }
}
function peekWorkspaceOpenInTargets(context) {
  if (!context?.key || !context?.scope) return null;
  if (workspaceOpenInCacheScope && workspaceOpenInCacheScope !== context.scope) {
    clearWorkspaceOpenInTargetsCache();
    workspaceOpenInCacheScope = context.scope;
    return null;
  }
  const entry = workspaceOpenInTargetsCache.get(context.key);
  if (entry) {
    if (Date.now() - entry.at < OPEN_IN_SUBMENU_CACHE_TTL_MS) return entry.result;
    workspaceOpenInTargetsCache.delete(context.key);
  }
  const editorKey = textEditorsCacheKey(context);
  if (editorKey) {
    const shared = workspaceOpenInTextEditorsCache.get(editorKey);
    if (shared) {
      if (Date.now() - shared.at < OPEN_IN_SUBMENU_CACHE_TTL_MS) return shared.result;
      workspaceOpenInTextEditorsCache.delete(editorKey);
    }
  }
  return null;
}

function raceOpenInSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener?.("abort", onAbort);
      fn(value);
    };
    const onAbort = () => done(reject, Object.assign(new Error("Aborted"), { name: "AbortError" }));
    signal.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      v => done(resolve, v),
      e => done(reject, e),
    );
  });
}

function createWorkspaceOpenInMenu(context, current) {
  const owns = expected => !!expected && current()?.key === expected.key;
  const fetchTargets = (signal, { reuseInFlight = false } = {}) => {
    if (!owns(context)) return Promise.reject(new Error("会话已变化，请重新打开菜单。"));
    const existing = reuseInFlight && context?.key ? workspaceOpenInTargetsInFlight.get(context.key) : null;
    if (existing && existing.epoch === workspaceOpenInCacheEpoch && !existing.signal?.aborted) {
      return raceOpenInSignal(existing.promise, signal);
    }
    const epoch = workspaceOpenInCacheEpoch;
    const identityPayload = context.projectId ? { projectId: context.projectId } : { threadId: context.threadId };
    let rawPromise;
    try {
      rawPromise = Promise.resolve(
        api("/api/workspace/open-in-targets", { ...identityPayload, ...(context.path ? { path: context.path } : {}) }, undefined, signal),
      );
    } catch (error) {
      rawPromise = Promise.reject(error);
    }
    const promise = rawPromise
      .then(
        value => {
          if (!owns(context)) throw new Error("会话已变化，请重新打开菜单。");
          const normalized = normalizeTargets(value, context);
          if (epoch === workspaceOpenInCacheEpoch) rememberWorkspaceOpenInTargets(context, normalized);
          return normalized;
        },
        error => {
          if (error?.name !== "AbortError") forgetWorkspaceOpenInTargets(context);
          throw error;
        },
      )
      .finally(() => {
        if (context?.key && workspaceOpenInTargetsInFlight.get(context.key)?.promise === promise) {
          workspaceOpenInTargetsInFlight.delete(context.key);
        }
      });
    if (reuseInFlight && context?.key) {
      workspaceOpenInTargetsInFlight.set(context.key, { epoch, promise, signal });
      signal?.addEventListener?.(
        "abort",
        () => {
          if (workspaceOpenInTargetsInFlight.get(context.key)?.promise === promise) {
            workspaceOpenInTargetsInFlight.delete(context.key);
          }
        },
        { once: true },
      );
    }
    return promise;
  };
  const read = (signal, options) => fetchTargets(signal, options);
  const activate = async target => {
    try {
      // 应用列表和启动间再次核对真实可用目标；异步准备期间更换授权或删除会话时不再派发。
      const result = await read(undefined, { reuseInFlight: false });
      if (!owns(context)) return;
      const chosen = result.targets.find(value => value.target === target.target);
      if (!chosen) throw new Error("该应用已不可用，请重新选择打开方式。");
      await performWorkspaceOpenIn(context, chosen, owns);
    } catch (error) {
      if (owns(context) && error.name !== "AbortError") notice(error.message || "无法打开工作区", true);
    }
  };
  const buildChoices = result =>
    result.targets.length
      ? result.targets.map(target => ({
          value: target.target,
          label: target.label,
          iconKey: target.icon || "",
          renderIcon: () => applicationIcon(target),
          action: () => activate(target),
        }))
      : [{ label: "未检测到可用应用", disabled: true }];
  return {
    disabled: !context,
    submenuKey: context?.key,
    submenuWidth: 178,
    openTarget: activate,
    submenuClassName: "workspace-open-in-menu",
    preloadSubmenu: true,
    prefetchSubmenu: () => {
      if (!owns(context) || !context?.key) return null;
      const hit = workspaceOpenInTargetsCache.get(context.key);
      if (hit && Date.now() - hit.at < OPEN_IN_SUBMENU_CACHE_TTL_MS) return null;
      const existing = workspaceOpenInTargetsInFlight.get(context.key);
      if (existing && existing.epoch === workspaceOpenInCacheEpoch) return existing.promise;
      return fetchTargets(null, { reuseInFlight: true }).catch(() => null);
    },
    peekSubmenu: () => {
      if (!owns(context)) return null;
      const cached = peekWorkspaceOpenInTargets(context);
      return cached ? buildChoices(cached) : null;
    },
    submenu: async ({ signal }) => buildChoices(await read(signal, { reuseInFlight: true })),
  };
}
