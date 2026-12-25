import { buildWorkspaceTargetMenuDescriptors } from "../../../../../assets/harness/core/object-capabilities.js";
import { formatDurationMs, nativePngIconData } from "../../../../../assets/harness/format.js";

// ============================================================================
// Open in（打开方式）协议与菜单模型（严格对齐基线 assets/harness/features/session/open-in.js）
// ============================================================================

// 用户要求统一实例相关 Open in 入口：
// 1) 实例 CLI 会话入口（codexCli / claudeCli / antigravityCli）：点击进入当前会话，无可用原图标时显示对应实例标识；
// 2) 纯 WSL 入口（wsl）：仅对 WSL 会话开放，使用 WSL 企鹅图标，点击只进入对应 WSL 系统终端；
// ID 须与独立服务 open_in.rs 的 TARGET_SPECS 同步，不能在前端再次过滤掉已支持应用。
export interface OpenInTargetSpec {
  readonly id: string;
  readonly label: string;
  readonly fallbackKind: "explorer" | "editor" | "terminal" | "wsl" | "codex" | "claude" | "antigravity" | "defaultApp";
  readonly isInstanceCli?: boolean;
  readonly backend?: "codex" | "claude" | "antigravity";
  readonly wslOnly?: boolean;
  readonly fileOnly?: boolean;
}

export const OPEN_IN_TARGET_SPECS: readonly OpenInTargetSpec[] = [
  { id: "fileManager", label: "File Explorer", fallbackKind: "explorer" },
  { id: "explorer", label: "File Explorer", fallbackKind: "explorer" },
  { id: "vscode", label: "VS Code", fallbackKind: "editor" },
  // 按 6072e9be6 恢复（LP-0335）：旧位置 assets/harness/features/session/open-in.js:56-57,178-183；
  // Default app 只属于正文文件的打开方式，排在 VS Code 之后。
  { id: "defaultApp", label: "Default app", fallbackKind: "defaultApp", fileOnly: true },
  { id: "visualStudio", label: "Visual Studio", fallbackKind: "editor" },
  { id: "intellij", label: "IntelliJ IDEA", fallbackKind: "editor" },
  { id: "sublimeText", label: "Sublime Text", fallbackKind: "editor" },
  { id: "githubDesktop", label: "GitHub Desktop", fallbackKind: "editor" },
  { id: "gitBash", label: "Git Bash", fallbackKind: "terminal" },
  { id: "cmder", label: "Cmder", fallbackKind: "terminal" },
  { id: "rider", label: "Rider", fallbackKind: "editor" },
  // 用户要求 Open in 增加 Winc 程序支持，与后端 open_in.rs TARGET_SPECS 同步维护。
  { id: "winc", label: "Winc", fallbackKind: "editor" },
  { id: "powershell", label: "PowerShell", fallbackKind: "terminal" },
  { id: "vscodeInsiders", label: "VS Code Insiders", fallbackKind: "editor" },
  { id: "cursor", label: "Cursor", fallbackKind: "editor" },
  { id: "windsurf", label: "Windsurf", fallbackKind: "editor" },
  { id: "antigravity", label: "Antigravity", fallbackKind: "antigravity" },
  { id: "trae", label: "Trae", fallbackKind: "editor" },
  { id: "zed", label: "Zed", fallbackKind: "editor" },
  { id: "idea", label: "IntelliJ IDEA", fallbackKind: "editor" },
  { id: "webstorm", label: "WebStorm", fallbackKind: "editor" },
  { id: "pycharm", label: "PyCharm", fallbackKind: "editor" },
  { id: "goland", label: "GoLand", fallbackKind: "editor" },
  { id: "clion", label: "CLion", fallbackKind: "editor" },
  { id: "rustrover", label: "RustRover", fallbackKind: "editor" },
  { id: "sublime", label: "Sublime Text", fallbackKind: "editor" },
  { id: "notepadPlusPlus", label: "Notepad++", fallbackKind: "editor" },
  { id: "windowsTerminal", label: "Windows Terminal", fallbackKind: "terminal" },
  { id: "cmd", label: "命令提示符", fallbackKind: "terminal" },
  { id: "wsl", label: "WSL", fallbackKind: "wsl", wslOnly: true },
  { id: "codexCli", label: "Codex CLI", fallbackKind: "codex", isInstanceCli: true, backend: "codex" },
  { id: "claudeCli", label: "Claude CLI", fallbackKind: "claude", isInstanceCli: true, backend: "claude" },
  { id: "antigravityCli", label: "Antigravity CLI", fallbackKind: "antigravity", isInstanceCli: true, backend: "antigravity" },
];

export const OPEN_IN_INSTANCE_CLI_IDS = new Set(["codexCli", "claudeCli", "antigravityCli"]);

// 按 6072e9be6 恢复（LP-0676）：旧位置 assets/harness/features/session/open-in.js:22-37，Open in 目标白名单（不含仅文件级使用的 defaultApp）。
export const OPEN_IN_APPLICATION_IDS = new Set(OPEN_IN_TARGET_SPECS.filter(spec => !spec.fileOnly).map(spec => spec.id));

// 用户要求 Open in 固定向左；首次打开、列表刷新和全局重定位均使用自身定位，保留 178px 宽度及 6px 垂直间隔。
export const OPEN_IN_SUBMENU_WIDTH = 178;
export const OPEN_IN_SUBMENU_GAP = 6;
export const OPEN_IN_SUBMENU_EDGE_PADDING = 8;

// 用户要求右键菜单的「打开方式」二级菜单提前加载、点击即可直接显示：
// 顶部 Open in 与右键「打开方式」共享按完整上下文键（授权范围/会话或项目/连接代次/目录/实例/文件路径）隔离的 30 秒短缓存，
// 供父菜单刚打开且后台预加载尚在途中时零闪现渲染，预加载返回与点击启动前复核仍始终请求服务端真实结果。
export const OPEN_IN_SUBMENU_CACHE_TTL_MS = 30_000;

export interface OpenInTargetItem {
  target: string;
  label: string;
  iconData?: string | null;
  /** 兼容 readerController.loadOpenInTargets 返回的原生 PNG 图标字段名 */
  icon?: string | null;
  available?: boolean;
  preferred?: boolean;
  isDefault?: boolean;
  disabled?: boolean;
  reason?: string;
  /** 仅实例 CLI 会话入口由服务端返回：free / harnessIdle / harnessBusy / external。 */
  occupancy?: "free" | "harnessIdle" | "harnessBusy" | "external";
}

export interface OpenInThreadMetadata {
  id: string;
  backend?: string | null;
  instanceId?: string | null;
  wslDistribution?: string | null;
  cwd?: string | null;
  readOnly?: boolean;
  viewKind?: string | null;
  ephemeral?: boolean;
  externalWriter?: { owner?: string | null; pid?: number | null } | null;
  status?: string | null;
  running?: boolean;
  hasActiveTurn?: boolean;
}

export interface OpenInVisibilityInput {
  /** 是否服务端确认本机桌面能力（来自 session.capabilities.workspaceOpenIn）。 */
  workspaceOpenIn?: boolean;
  /** 是否 Windows/桌面独立客户端。 */
  isDesktopClient?: boolean;
  /** 当前会话元数据（切会话初期可传入侧栏摘要或展示缓存，避免按钮闪隐）。 */
  thread?: OpenInThreadMetadata | null;
  /** 切会话初期的侧栏摘要/展示缓存兜底元数据。 */
  fallbackThreadMeta?: OpenInThreadMetadata | null;
  /** 是否处于新建会话态。 */
  creating?: boolean;
  /** 是否处于关联会话整页（侧边/子智能体）。 */
  relatedViewKind?: string | null;
  /** 除外部占用外的只读状态（例如连接断开或用户全局只读）。 */
  readOnlyApartFromOwnership?: boolean;
}

/**
 * 判定顶部 Open in 按钮组是否应展示。
 */
export function canShowWorkspaceOpenIn(input: OpenInVisibilityInput): boolean {
  // 用户要求远程 PC、手机、PWA 和 Android 屏蔽宿主机应用入口；本机身份必须来自服务端，不能只判断原生桥或屏幕尺寸。
  if (input.workspaceOpenIn !== true) return false;
  // 顶部入口另要求 Windows 独立客户端；关联阅读页及无会话页面不新增入口。
  // 用户要求会话被其他应用占用并不影响 Open in：占用只让输入区只读，这里不能因此隐藏入口（WSL 项在点击时再按占用状态处理）。
  if (input.isDesktopClient !== true) return false;
  if (input.creating === true) return false;
  if (input.relatedViewKind) return false;
  if (input.readOnlyApartFromOwnership === true) return false;

  // 用户要求切换会话时 Open in 不得先隐藏再显示：selection.js 切会话初期会先置空 thread 再异步请求 /api/read/thread，
  // 此时复用侧栏摘要与线程展示缓存保留当前会话元数据，避免按钮闪隐；无可用元数据或确认只读/子代理时再隐藏。
  const effectiveThread = input.thread ?? input.fallbackThreadMeta ?? null;
  if (!effectiveThread || !effectiveThread.id) return false;
  if (effectiveThread.viewKind === "subagent") return false;
  if (effectiveThread.readOnly === true && !effectiveThread.externalWriter) return false;
  return true;
}

export interface OpenInContextKeyInput {
  scope?: string | null;
  threadId?: string | null;
  projectId?: string | null;
  connectionVersion?: number | string | null;
  cwd?: string | null;
  instanceId?: string | null;
  filePath?: string | null;
}

/**
 * 构造按完整上下文隔离的 Open in 缓存键（授权范围/会话或项目/连接代次/目录/实例/文件路径）。
 */
export function buildOpenInContextKey(input: OpenInContextKeyInput): string {
  return JSON.stringify([
    input.scope || "",
    input.threadId || "",
    input.projectId || "",
    String(input.connectionVersion ?? 0),
    input.cwd || "",
    input.instanceId || "",
    input.filePath || "",
  ]);
}

/**
 * 判定实例是否为 WSL 实际执行实例（绝不按 cwd 路径格式推断）。
 */
export function isWslExecutionInstance(instanceId?: string | null, wslDistribution?: string | null): boolean {
  const normalized = typeof instanceId === "string" ? instanceId.trim().toLowerCase() : "";
  if (normalized) {
    return normalized.includes(":wsl:");
  }
  return Boolean(typeof wslDistribution === "string" && wslDistribution.trim());
}

/**
 * 规范化 Open in 后端标识（用于与实例 CLI 入口对齐）。
 */
export function resolveOpenInInstanceBackend(backend?: string | null, instanceId?: string | null): "codex" | "claude" | "antigravity" | "" {
  const raw = typeof backend === "string" ? backend.trim().toLowerCase() : "";
  if (raw === "codex" || raw === "claude" || raw === "antigravity") return raw;
  const inst = typeof instanceId === "string" ? instanceId.trim().toLowerCase() : "";
  if (inst.startsWith("claude:")) return "claude";
  if (inst.startsWith("antigravity:")) return "antigravity";
  if (inst.startsWith("codex:")) return "codex";
  return "";
}

/**
 * 按实际执行实例过滤实例相关 Open in 入口（其余服务端支持应用一律保留，不私自过滤）。
 */
export function filterOpenInTargetsForInstance(
  targets: readonly OpenInTargetItem[],
  options: {
    backend?: string | null;
    instanceId?: string | null;
    wslDistribution?: string | null;
    isFile?: boolean;
    path?: string | null;
  },
): OpenInTargetItem[] {
  // 用户要求实例相关 Open in 入口按实际执行实例严格区分：WSL 实例同时开放纯 WSL 系统入口（wsl）与对应实例 CLI 入口；
  // 本机实例只开放对应实例 CLI 入口，不能按 cwd 路径格式推断。
  // 按 6072e9be6 恢复（LP-0335）：旧位置 assets/harness/features/session/open-in.js:178-184；
  // Default app 只属于正文文件的打开方式；非文件工作区上下文过滤掉 defaultApp。
  const isFileContext = Boolean(options.isFile || (typeof options.path === "string" && options.path.trim()));
  const isWsl = isWslExecutionInstance(options.instanceId, options.wslDistribution);
  const resolvedBackend = resolveOpenInInstanceBackend(options.backend, options.instanceId);
  const allowedCliId =
    resolvedBackend === "claude" ? "claudeCli" : resolvedBackend === "antigravity" ? "antigravityCli" : resolvedBackend === "codex" ? "codexCli" : "";

  return targets.filter(item => {
    if (item.target === "defaultApp") return isFileContext;
    if (item.target === "wsl") return !isFileContext && isWsl;
    if (OPEN_IN_INSTANCE_CLI_IDS.has(item.target)) {
      return !isFileContext && Boolean(allowedCliId && item.target === allowedCliId);
    }
    return true;
  });
}

export type OpenInCliOccupancyDecision =
  | { kind: "proceed" }
  | { kind: "blocked_external"; message: string }
  | { kind: "blocked_running"; message: string }
  | { kind: "confirm_release"; title: string; message: string };

/**
 * 判定点击 Open in 目标前的实例 CLI 占用拦截逻辑。
 */
export function resolveOpenInCliOccupancyDecision(input: {
  targetId: string;
  targetLabel?: string;
  occupancy?: "free" | "harnessIdle" | "harnessBusy" | "external";
  externalWriter?: { owner?: string | null; pid?: number | null } | null;
  elvesOwnsSession?: boolean;
  sessionRunning?: boolean;
}): OpenInCliOccupancyDecision {
  // 用户要求：通过实例 CLI 入口（无论本机还是 WSL）进入当前会话时，别的应用已持有就在页面内提示“已在另一个应用中打开”；
  // Elves 自己持有且空闲时，弹窗询问是否关闭当前会话占用，确认后才同步关闭再在终端打开同一个会话；
  // Elves 自己正在执行任务时不能关闭。纯 WSL 系统入口只开系统终端，不走此占用拦截。
  if (!OPEN_IN_INSTANCE_CLI_IDS.has(input.targetId)) {
    return { kind: "proceed" };
  }
  const dest = input.targetLabel?.trim() || "终端";
  if (input.occupancy === "external" || (!input.occupancy && input.externalWriter)) {
    return {
      kind: "blocked_external",
      message:
        input.targetId === "claudeCli"
          ? "该会话已在另一个应用中打开，请先在那边关闭会话，或在输入区点“关闭其他占用”。"
          : "该会话已在另一个应用中打开，请先在那边关闭会话后再试。",
    };
  }
  if (input.occupancy === "harnessBusy" || (!input.occupancy && input.elvesOwnsSession && input.sessionRunning)) {
    return {
      kind: "blocked_running",
      message: `会话正在执行任务，无法关闭占用。请先停止任务或等待完成后再打开 ${dest}。`,
    };
  }
  if (input.occupancy === "harnessIdle" || (!input.occupancy && input.elvesOwnsSession)) {
    return {
      kind: "confirm_release",
      title: `在 ${dest} 中打开`,
      message: `Elves 正在占用这个会话。继续会先关闭 Elves 对它的占用，再在 ${dest} 中打开同一个会话；之后要回到 Elves 继续，需要先在 ${dest} 里关闭该会话。`,
    };
  }
  return { kind: "proceed" };
}

/**
 * 解析 Open in 响应结果：忽略“打开成功但前台未确认”的冗余 warning，仅在真正失败时抛错，同时保留首选记忆标志。
 */
export function normalizeOpenInLaunchResult(response: { ok?: boolean; warning?: string | null; error?: string | null; preferredTarget?: string | null }): {
  ok: boolean;
  preferredTarget: string | null;
  error: string | null;
} {
  // 用户要求去除部分程序打开成功但前台未确认时的提示（含兼容旧服务端可能返回的 warning）；
  // 仍保留成功回执清理与首选应用记忆，不因前台未确认而重复启动。
  if (response.ok === false || response.error) {
    return {
      ok: false,
      preferredTarget: null,
      error: response.error || "无法打开工作区",
    };
  }
  return {
    ok: true,
    preferredTarget: response.preferredTarget ?? null,
    error: null,
  };
}

/**
 * 解析目标原生 PNG 图标（优先使用实际程序原图，不合法时返回 null 回退内置图标）。
 */
export function resolveOpenInNativeIcon(iconData?: string | null): string | null {
  // 用户要求所有入口优先使用实际程序原图；项目和文件一级菜单没有目标列表，从当前本机授权取同一 Explorer 图标。
  return nativePngIconData(iconData);
}

export type OpenInFallbackIconKind = "codex" | "claude" | "antigravity" | "folder" | "wsl" | "terminal" | "externalLink";

/**
 * 根据 Open in 目标 ID 解析无原生 PNG 原图时的内置图标种类（供顶栏 Open in 与侧栏「打开方式 >」二级菜单共用）。
 */
export function resolveOpenInFallbackIconKind(targetId: string): OpenInFallbackIconKind {
  if (targetId === "codexCli") return "codex";
  if (targetId === "claudeCli") return "claude";
  if (targetId === "antigravityCli" || targetId === "antigravity") return "antigravity";
  if (targetId === "explorer" || targetId === "fileManager") return "folder";
  if (targetId === "wsl") return "wsl";
  if (targetId.includes("Terminal") || targetId === "powershell" || targetId === "cmd" || targetId === "gitBash" || targetId === "cmder") {
    return "terminal";
  }
  return "externalLink";
}

/**
 * 计算顶部 Open in 下拉菜单的固定向左定位坐标（右边缘对齐整个按钮组，保留 8px 视口留白与 6px 垂直间隔，空间不足只平移不反向）。
 */
export function computeOpenInMenuPosition(input: {
  groupRect: { left: number; right: number; top: number; bottom: number };
  viewportWidth: number;
  viewportHeight: number;
  menuWidth?: number;
  menuHeight?: number;
}): { left: number; top: number; width: number } {
  // 用户要求远程 Open in 固定向左展开，右边缘对齐整个按钮组；两侧保留 8px 留白，空间不足时只平移、不反向展开。
  const width = input.menuWidth ?? OPEN_IN_SUBMENU_WIDTH;
  const maxLeft = Math.max(OPEN_IN_SUBMENU_EDGE_PADDING, input.viewportWidth - width - OPEN_IN_SUBMENU_EDGE_PADDING);
  const preferredLeft = input.groupRect.right - width;
  const left = Math.min(maxLeft, Math.max(OPEN_IN_SUBMENU_EDGE_PADDING, preferredLeft));

  const belowTop = input.groupRect.bottom + OPEN_IN_SUBMENU_GAP;
  const menuHeight = input.menuHeight ?? 0;
  let top = belowTop;
  if (menuHeight > 0 && belowTop + menuHeight > input.viewportHeight - OPEN_IN_SUBMENU_EDGE_PADDING) {
    const aboveTop = input.groupRect.top - OPEN_IN_SUBMENU_GAP - menuHeight;
    top =
      aboveTop >= OPEN_IN_SUBMENU_EDGE_PADDING
        ? aboveTop
        : Math.max(OPEN_IN_SUBMENU_EDGE_PADDING, input.viewportHeight - menuHeight - OPEN_IN_SUBMENU_EDGE_PADDING);
  }
  return { left, top, width };
}

/**
 * 判定项目右键菜单是否展示「在资源管理器中打开」。
 */
export function shouldShowProjectOpenInExplorer(input: { workspaceOpenIn?: boolean; isDesktopClient?: boolean; readOnly?: boolean }): boolean {
  // 用户要求项目右键菜单增加“在资源管理器中打开”；仅本机桌面可写工作区提供，远程 PC、手机、PWA 和 Android 不显示。
  return input.workspaceOpenIn === true && input.isDesktopClient === true && input.readOnly !== true;
}

export interface OpenInCacheEntry {
  targets: OpenInTargetItem[];
  preferredTarget?: string | null;
  explorerIconData?: string | null;
  at: number;
}

export interface OpenInTargetsCache {
  peek(key: string, now?: number): OpenInCacheEntry | null;
  set(key: string, entry: Omit<OpenInCacheEntry, "at">, now?: number): OpenInCacheEntry;
  delete(key: string): void;
  getOrFetch(
    key: string,
    fetcher: (signal?: AbortSignal) => Promise<Omit<OpenInCacheEntry, "at">>,
    options?: { signal?: AbortSignal; forceRefresh?: boolean; now?: number },
  ): Promise<OpenInCacheEntry>;
  invalidateAll(): void;
}

/**
 * 创建带 30s TTL、在途请求复用与授权代次失效隔离的 Open in 目标缓存。
 */
export function createOpenInTargetsCache(ttlMs = OPEN_IN_SUBMENU_CACHE_TTL_MS): OpenInTargetsCache {
  const entries = new Map<string, OpenInCacheEntry>();
  const inFlight = new Map<string, { epoch: number; promise: Promise<OpenInCacheEntry> }>();
  let epoch = 0;

  return {
    peek(key, now = Date.now()) {
      const hit = entries.get(key);
      if (!hit) return null;
      if (now - hit.at >= ttlMs) {
        entries.delete(key);
        return null;
      }
      return hit;
    },
    set(key, entry, now = Date.now()) {
      const record: OpenInCacheEntry = { ...entry, at: now };
      entries.set(key, record);
      return record;
    },
    delete(key) {
      entries.delete(key);
      inFlight.delete(key);
    },
    async getOrFetch(key, fetcher, options = {}) {
      const now = options.now ?? Date.now();
      if (!options.forceRefresh) {
        const hit = this.peek(key, now);
        if (hit) return hit;
        const pending = inFlight.get(key);
        if (pending && pending.epoch === epoch) {
          return pending.promise;
        }
      }
      const runEpoch = epoch;
      const promise = Promise.resolve(fetcher(options.signal))
        .then(
          result => {
            const saved: OpenInCacheEntry = { ...result, at: Date.now() };
            if (epoch === runEpoch) {
              entries.set(key, saved);
            }
            return saved;
          },
          error => {
            // 按 6072e9be6 恢复（LP-0334）：旧位置 assets/harness/features/session/open-in.js:772-775；
            // 拉取或强制复核失败（非 AbortError）时立即清除旧缓存，避免残留已失效目标。
            if (!(error instanceof Error && error.name === "AbortError")) {
              entries.delete(key);
            }
            throw error;
          },
        )
        .finally(() => {
          const cur = inFlight.get(key);
          if (cur && cur.promise === promise) {
            inFlight.delete(key);
          }
        });
      inFlight.set(key, { epoch: runEpoch, promise });
      return promise;
    },
    invalidateAll() {
      epoch += 1;
      entries.clear();
      inFlight.clear();
    },
  };
}

// ============================================================================
// UI-005 本地/跨端文件右键能力裁剪模型（对齐 assets/harness/features/local-files.js）
// ============================================================================

// 用户要求优化会话右键菜单「引用」项判断速度：将文件能力缓存延长至 15s（与 paths-exist 对齐），
// 并结合在途请求复用与右键前预热，让菜单弹出时直接命中完整能力；授权或会话变更由 invalidateFileMenuCapabilities 清空。
export const FILE_MENU_CAPABILITY_CACHE_TTL_MS = 15_000;

export type LocalFileActionId =
  "open-file" | "open-window" | "open-browser" | "open-explorer" | "open-with" | "quote-file" | "copy-path" | "copy-relative-path";

export interface LocalFileContextCapabilityInput {
  isDesktopClient: boolean;
  isWideDesktop: boolean;
  isAndroid: boolean;
  workspaceOpenIn: boolean;
  isDirectory: boolean;
  canOpenFile: boolean;
  canOpenWindow: boolean;
  canOpenBrowser: boolean;
  canQuote?: boolean;
  hasAbsolutePath: boolean;
  hasRelativePath: boolean;
  /** 可选目标路径/类型/变更态/体积/探活结果；提供时直接委托 core/object-capabilities.js 推导真实能力。 */
  path?: string;
  kind?: "file" | "directory" | "change";
  status?: string;
  size?: number | null;
  readOnly?: boolean;
  outsideWorkspace?: boolean;
  capabilities?: Record<string, unknown> | null;
  /** 渲染或缓存恢复时须绑定原授权/会话身份，不得借用当前会话身份。 */
  scopeMatchesCurrent?: boolean;
}

export interface LocalFileContextActionDescriptor {
  id: LocalFileActionId;
  label: string;
  section: "open" | "quote" | "copy";
  /** 仅 Android 使用内置浏览器，本机桌面端通过已授权服务调用系统默认浏览器打开原文件，远程网页/PWA 隐藏此项。 */
  browserTarget?: "android-in-app" | "system-default";
  /** 用户拍板（2026-12-08）：正文文件链接右键「引用此文件/目录到输入框」改为直接向编辑框光标处插入行内 `@path` 芯片。 */
  quoteInsertionMode?: "inline-mention";
}

/**
 * 判断宽屏桌面本机客户端是否显示「独立窗口打开」。
 */
export function canShowOpenInSeparateWindow(input: {
  isDesktopClient: boolean;
  isWideDesktop: boolean;
  workspaceOpenIn: boolean;
  isDirectory?: boolean;
}): boolean {
  // 用户要求仅 Elves 本机桌面客户端宽屏（>760px）显示“独立窗口打开”；远程 PC、手机、PWA 与 Android 均不展示此项。
  // 会话行与文件／变更菜单都只接受已获服务端确认的本机工作区，不以浏览器弹窗代替原生窗口。
  if (!input.isDesktopClient || !input.isWideDesktop || !input.workspaceOpenIn) return false;
  if (input.isDirectory) return false;
  return true;
}

/**
 * 解析浏览器打开策略：仅 Android 使用内置浏览器，本机桌面端调用系统默认浏览器，远程网页/PWA 隐藏此项。
 */
export function resolveBrowserOpenStrategy(isAndroid: boolean): "android-in-app" | "system-default" {
  // 用户要求仅 Android 使用内置浏览器，本机桌面端通过已授权服务调用系统默认浏览器打开原文件，远程网页/PWA 不暴露宿主机浏览器入口；
  // 不能因窗口变窄或来自侧边会话而改用网页预览、新窗口或文件的默认编辑器。
  return isAndroid ? "android-in-app" : "system-default";
}

/**
 * 会话正文、文件列表与变更列表共用此菜单工厂（UI-005）：
 * 确保三处右键菜单项顺序、图标、分隔线与跨端裁剪完全一致，不适用项直接隐藏（不置灰占位），
 * 且复制区上方所有打开项都隐藏时不留悬空分隔线。
 */
export function resolveLocalFileContextActions(input: LocalFileContextCapabilityInput): {
  actions: LocalFileContextActionDescriptor[];
  showSeparatorBeforeCopy: boolean;
} {
  // 用户要求缓存正文恢复后文件菜单正常可用：渲染时只固定授权与会话上下文，打开菜单时按当前有效能力求值；
  // 旧会话/授权的操作不得借用当前身份。
  if (input.scopeMatchesCurrent === false) {
    return { actions: [], showSeparatorBeforeCopy: false };
  }

  // 用户要求（UI-005）：会话正文、文件列表与变更列表右键菜单按真实文件能力隐藏不适用项（不再置灰占位），
  // 保持菜单顺序不变，且复制区上方所有打开项都隐藏时不留悬空分隔线；
  // 优先采用后端 /api/workspace/file-capabilities 实测结果，本地兜底能力推断（含 ICO 光栅图片支持与各端尺寸/格式白名单）已统一收口至 core/object-capabilities.js。
  // 会话正文、文件列表与变更列表共用此菜单工厂，确保三处右键菜单项顺序、图标、分隔线与跨端裁剪完全一致：
  // 本机桌面端最多依次为：打开文件 → 独立窗口打开 → 浏览器打开 → 在 File Explorer 打开 → 打开方式 →（分隔线）复制路径 → 复制相对路径；
  // 远程 PC / 手机 / PWA / Android 移除独立窗口、Explorer 与打开方式；
  // 用户要求（UI-005）：不适用当前文件或场景的菜单项直接隐藏（不置灰占位），复制区上方无打开项时不渲染悬空分隔线。
  // 用户要求（UI-005）：会话正文文件链接与侧栏文件/变更共用同一右键菜单构造入口，按真实文件能力与场景隐藏不适用项，保持固定顺序；
  // 目录链接禁止误放行「打开文件」或独立文件预览窗口；浏览器打开沿用 Android 内置/其他端系统默认浏览器，复制均不附加行号，旧会话/授权的操作不得借用当前身份。
  // 用户拍板（2026-12-08）：正文文件链接右键「引用此文件/目录到输入框」改为直接向编辑框光标处插入行内 `@path` 芯片，不再塞入顶部引用胶囊栏，保持与侧栏文件树/变更列表右键一致。
  // 按 6072e9be6 恢复（LP-0414）：旧位置 assets/harness/core/object-capabilities.js:649-860；
  // 唯一委托 core/object-capabilities.js::buildWorkspaceTargetMenuDescriptors 推导文件/目录/变更动作与裁剪规则，
  // 避免在 openInModel.ts 另写一套独立能力规则导致漏掉格式白名单、Android 4 MiB、PDF 32 MiB 与只读/工作区外限制。
  const targetKind = input.kind ?? (input.isDirectory ? "directory" : "file");
  const hasRealProbeInput = Boolean(input.path || input.capabilities || input.kind === "change" || typeof input.size === "number");
  const syntheticCapabilities = hasRealProbeInput
    ? (input.capabilities ?? undefined)
    : {
        exists: true,
        kind: input.isDirectory ? "directory" : "file",
        outsideWorkspace: input.outsideWorkspace === true,
        workspaceRelativePath: input.hasRelativePath ? "file" : "",
        canPreview: !input.isDirectory && input.canOpenFile,
        canOpenBrowserDesktop: !input.isDirectory && input.canOpenBrowser,
        canOpenBrowserAndroid: !input.isDirectory && input.canOpenBrowser,
        canReveal: input.isDesktopClient && input.workspaceOpenIn,
        canOpenIn: input.isDesktopClient && input.workspaceOpenIn,
        openInCategory: input.isDesktopClient && input.workspaceOpenIn ? "text" : "none",
      };
  const showIndependentWindow = canShowOpenInSeparateWindow({
    isDesktopClient: input.isDesktopClient,
    isWideDesktop: input.isWideDesktop,
    workspaceOpenIn: input.workspaceOpenIn,
    isDirectory: input.isDirectory,
  });
  const descriptors = buildWorkspaceTargetMenuDescriptors(
    {
      path: input.path || (input.hasRelativePath ? "file" : input.hasAbsolutePath ? "/file" : ""),
      fullPath: input.hasAbsolutePath ? input.path || "/file" : "",
      relativePath: input.hasRelativePath ? input.path || "file" : "",
      kind: targetKind,
      status: input.status ?? "",
      size: typeof input.size === "number" ? input.size : null,
      outsideWorkspace: input.outsideWorkspace === true,
      capabilities: syntheticCapabilities,
    },
    {
      valid: true,
      readOnly: input.readOnly === true,
      android: input.isAndroid,
      isDesktop: input.isDesktopClient && !input.isAndroid,
      isRemote: !input.isDesktopClient && !input.isAndroid,
      canOpenFile: !input.isDirectory && input.canOpenFile,
      showIndependentWindow,
      canOpenIndependentWindow: !input.isDirectory && input.canOpenWindow && showIndependentWindow,
      canOpenBrowser: !input.isDirectory && input.canOpenBrowser,
      supportsOpenIn: input.isDesktopClient && input.workspaceOpenIn,
      supportsRevealInExplorer: input.isDesktopClient && input.workspaceOpenIn,
      canQuote: Boolean(input.canQuote),
    },
    {
      onOpenFile: () => {},
      onOpenIndependentWindow: () => {},
      onOpenBrowser: () => {},
      onRevealInExplorer: () => {},
      onOpenInExternal: () => {},
      onQuote: () => {},
      onCopyPath: () => {},
      onCopyRelativePath: () => {},
    },
  );

  const actions: LocalFileContextActionDescriptor[] = [];
  let showSeparatorBeforeCopy = false;
  for (const desc of descriptors) {
    switch (desc.value) {
      case "openFile":
        actions.push({ id: "open-file", label: desc.label, section: "open" });
        break;
      case "openPreviewWindow":
        actions.push({ id: "open-window", label: desc.label, section: "open" });
        break;
      case "openBrowser":
        actions.push({
          id: "open-browser",
          label: desc.label,
          section: "open",
          browserTarget: resolveBrowserOpenStrategy(input.isAndroid),
        });
        break;
      case "revealFile":
        actions.push({ id: "open-explorer", label: desc.label, section: "open" });
        break;
      case "openIn":
        actions.push({ id: "open-with", label: desc.label, section: "open" });
        break;
      case "quoteFile":
        actions.push({
          id: "quote-file",
          label: desc.label,
          section: "quote",
          quoteInsertionMode: "inline-mention",
        });
        break;
      case "copyPath":
        if (desc.separatorBefore === true) showSeparatorBeforeCopy = true;
        actions.push({ id: "copy-path", label: desc.label, section: "copy" });
        break;
      case "copyRelativePath":
        if (desc.separatorBefore === true) showSeparatorBeforeCopy = true;
        actions.push({ id: "copy-relative-path", label: desc.label, section: "copy" });
        break;
    }
  }
  return { actions, showSeparatorBeforeCopy };
}

// ============================================================================
// 顶栏网络延迟探测指示文案格式化（零 React 依赖，对齐 connection-state 与 session/lifecycle.js）
// ============================================================================

export type ConnectionChannelStatus = "online" | "pending" | "unavailable" | "unknown";

export interface ConnectionChannelState {
  name: string;
  origin?: string;
  status: ConnectionChannelStatus;
  rttMs?: number | null;
}

export interface WorkspaceConnectionIndicatorState {
  /** 是否在线。 */
  connected: boolean;
  /** 已鉴权但尚未完成首次实时连接。 */
  connecting?: boolean;
  /** 是否处于手机 Wi-Fi 切换 / 短时波动 4.5s～6s 软重连宽限期。 */
  reconnecting?: boolean;
  /** 单通道往返延迟（毫秒）。 */
  rttMs?: number | null;
  /** 双通道探测结果列表（>=2 条时自动切换双通道多行展示）。 */
  channels?: readonly ConnectionChannelState[];
  /** 是否正在后台静默探测（注意：已在线非宽限态时不得切换文本或变灰禁用）。 */
  probing?: boolean;
  /** 点击探测并刷新会话（主动探测复用单次请求，保留草稿和未知写回执）。 */
  onProbe?: () => void | Promise<void>;
}

/**
 * 格式化连接状态显示文案（复用 assets/harness/format.js::formatDurationMs 与基线 connection-state 规则）。
 * 用户要求优化手机端 Wi-Fi 切换与短时网络波动探测：已在线时遇到短暂断流/offline/单次轮询失败，
 * 先进入 4.5s～6s 软重连宽限期（仅顶栏柔和显示“重连中…”），保持编辑框焦点、浮层菜单与按钮交互不中断；
 * 宽限期满仍未恢复再正式切入硬离线。
 * 用户要求点击“连接中断”和网络恢复都主动探测；复用同一请求，保留草稿和未知写回执。
 * 用户要求静默探测不切换当前状态展示：已在线且非宽限态时保留现有延迟显示（如 11ms），仅取消旧在途探测。
 */
export function formatConnectionIndicatorText(state: WorkspaceConnectionIndicatorState): {
  text: string;
  tone: "online" | "pending" | "offline";
} {
  if (state.reconnecting) {
    return { text: "重连中…", tone: "pending" };
  }
  if (state.connecting) {
    return { text: "连接中…", tone: "pending" };
  }
  if (!state.connected) {
    return { text: "连接中断", tone: "offline" };
  }
  if (typeof state.rttMs === "number" && Number.isFinite(state.rttMs) && state.rttMs >= 0) {
    const formatted = formatDurationMs(Math.round(state.rttMs), { fallback: `${Math.round(state.rttMs)}ms` });
    return { text: formatted || `${Math.round(state.rttMs)}ms`, tone: "online" };
  }
  return { text: "连接中…", tone: "pending" };
}
