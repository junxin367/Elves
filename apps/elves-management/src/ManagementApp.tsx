import {
  Button,
  ConfirmDialog,
  StateBlock,
  ToastProvider,
  ToastViewport,
  showToast,
} from "@elves/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  KeyRound,
  Minimize2,
  Moon,
  Network,
  RefreshCw,
  Sun,
} from "lucide-react";
import { TooltipLayer } from "@/components/ui/tooltip-layer";
import {
  installManagerRuntime,
  registerConfirmHost,
  requestConfirm,
  settleConfirmRequest,
  shouldDeferEscapeToTooltip,
  useConfirmQueue,
} from "@/lib/manager-runtime";
import { copyToClipboard } from "@/lib/utils";
import {
  CompactionScreen,
  LocalProxyScreen,
  RelayScreen,
  defaultSettings,
  normalizeSettings,
  type Actions,
  type ActiveRelayModelsResult,
  type BackendSettings,
  type CcsProvidersResult,
  type LocalProxyLogDetailResult,
  type LocalProxyLogsResult,
  type LocalProxyStatusResult,
  type ProbeRelayProtocolsResult,
  type ProxyToggleKey,
  type SettingsResult,
  type Status,
} from "./management-screens";
// 样式加载顺序与 Tailwind v4 层序（@layer tokens, theme, base, components, utilities）严格对齐：
// 1) styles.css 声明层序与 Tailwind theme/base/utilities；
// 2) @elves/ui/styles/workspace.css 提供共享组件与动效唯一真源；
// 3) manager-theme.css 在 @layer components 尾部映射浅/深色 HSL 变量、4:6 缺省舞台与滚动条色板，并在未分层尾段保留指针焦点抑制；
// 4) management.css 承载管理页未分层业务覆写。
import "./styles.css";
import "@elves/ui/styles/workspace.css";
import "./manager-theme.css";
import "./management.css";
import elvesLogoUrl from "../../../assets/harness/icons/elves-logo.svg";
import elvesLogoLightUrl from "../../../assets/harness/icons/elves-logo-light.svg";

// 用户要求独立代理管理器删除会话管理，改为三页结构：渠道管理、本地代理、上下文压缩（恢复自定义上下文压缩功能）。
type Page = "relay" | "localProxy" | "compaction";
type Theme = "dark" | "light";

const THEME_STORAGE_KEY = "elves-manager-theme";

const titles: Record<Page, string> = {
  relay: "渠道管理",
  localProxy: "本地代理",
  compaction: "上下文压缩",
};
const subtitles: Record<Page, string> = {
  relay: "管理上游渠道池、四协议自动探测与聚合路由",
  localProxy: "查看本地多协议网关状态、请求日志和完整返回内容",
  compaction: "配置本地上下文压缩、保留最近一轮记录、独立压缩模型与自定义压缩提示词",
};
const navItems: Array<{ id: Page; label: string; icon: typeof KeyRound }> = [
  { id: "relay", label: "渠道管理", icon: KeyRound },
  { id: "localProxy", label: "本地代理", icon: Network },
  { id: "compaction", label: "上下文压缩", icon: Minimize2 },
];
const isPage = (value: unknown): value is Page =>
  typeof value === "string" && Object.hasOwn(titles, value);
const initialPage =
  document.documentElement.dataset.managementPage ||
  new URLSearchParams(location.search).get("page");

const PROXY_AFFECTING_KEYS: ReadonlyArray<keyof BackendSettings> = [
  "localProxyStartupEnabled",
  "lanProxyEnabled",
  "relayProfilesEnabled",
  "activeRelayId",
  "activeAggregateRelayId",
  "relayProfiles",
  "aggregateRelayProfiles",
];

const PROXY_TOGGLE_KEYS: ReadonlyArray<ProxyToggleKey> = [
  "localProxyStartupEnabled",
  "relayProfilesEnabled",
  "lanProxyEnabled",
];

const ROUTE_AFFECTING_KEYS: ReadonlyArray<keyof BackendSettings> = [
  "activeRelayId",
  "activeAggregateRelayId",
  "relayProfiles",
  "aggregateRelayProfiles",
];

type ManagerCommandError = Error & {
  payload?: Record<string, unknown>;
};

function computeActiveRouteSignature(value: BackendSettings): string {
  return JSON.stringify({
    activeRelayId: value.activeRelayId,
    activeAggregateRelayId: value.activeAggregateRelayId,
    relayProfiles: value.relayProfiles.map((p) => [
      p.id,
      p.name,
      p.baseUrl,
      p.apiKey,
      p.userAgent,
      p.enabled,
    ]),
    aggregateRelayProfiles: value.aggregateRelayProfiles.map((g) => [
      g.id,
      g.name,
      g.members.map((m) => m.relayId),
    ]),
  });
}

function hasPersistedSettingsPayload(value: unknown): value is SettingsResult {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Boolean(record.settings && typeof record.settings === "object" && !Array.isArray(record.settings));
}

function loadInitialTheme(): Theme {
  if (typeof window === "undefined") return "dark";
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

type TauriWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  };
  __TAURI_INTERNALS__?: {
    invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
};

function standaloneInvoke() {
  const current = window as TauriWindow;
  return current.__TAURI__?.core?.invoke || current.__TAURI_INTERNALS__?.invoke || null;
}

function resolveNoticeHost(): HTMLElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  const existing = document.getElementById("notice");
  if (existing) return existing;
  const host = document.createElement("div");
  host.id = "notice";
  host.className = "contents";
  document.body.append(host);
  return host;
}

function stringifyError(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export function App() {
  const initialRoute =
    initialPage === "proxy" || initialPage === "sessions" ? "relay" : initialPage;
  const [page, setPage] = useState<Page>(isPage(initialRoute) ? initialRoute : "relay");
  const [theme, setTheme] = useState<Theme>(loadInitialTheme);
  const [initialized, setInitialized] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [form, setForm] = useState<BackendSettings>(defaultSettings);
  const [settings, setSettings] = useState<SettingsResult | null>(null);
  const [providers, setProviders] = useState<CcsProvidersResult | null>(null);
  const [activeRelayModels, setActiveRelayModels] = useState<ActiveRelayModelsResult | null>(null);
  const [loadingRelayModels, setLoadingRelayModels] = useState(false);
  const [relayModelsError, setRelayModelsError] = useState<string | null>(null);
  const [proxyStatus, setProxyStatus] = useState<LocalProxyStatusResult | null>(null);
  const [proxyLogs, setProxyLogs] = useState<LocalProxyLogsResult | null>(null);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [detail, setDetail] = useState<LocalProxyLogDetailResult | null>(null);
  const [selectedLog, setSelectedLog] = useState<string | null>(null);
  const [loadingLog, setLoadingLog] = useState<string | null>(null);
  const [launchingProxy, setLaunchingProxy] = useState(false);
  const [pendingProxyToggles, setPendingProxyToggles] = useState<Partial<Record<ProxyToggleKey, boolean>>>({});
  const [savingProxyConfig, setSavingProxyConfig] = useState(false);
  const [reloadEpoch, setReloadEpoch] = useState(0);
  const [noticeHost, setNoticeHost] = useState<HTMLElement | null>(() => resolveNoticeHost());
  const confirmQueue = useConfirmQueue();
  const activeConfirm = confirmQueue[0] ?? null;

  const revision = useRef("");
  const persisted = useRef<BackendSettings>(defaultSettings);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const generation = useRef(0);
  const detailGeneration = useRef(0);
  const relayModelsGeneration = useRef(0);
  const statusGeneration = useRef(0);
  const statusLoadedRef = useRef(false);
  const ensureReportedRunningRef = useRef(false);
  const initialLocalProxyBootstrapped = useRef(false);
  const uncertain = useRef(false);
  const alive = useRef(true);
  const visible = useRef(true);
  const pageRef = useRef<Page>(page);
  pageRef.current = page;
  const proxyListeningRef = useRef(false);
  const draft = useRef(form);
  draft.current = form;
  const localEdits = useRef(false);
  const subpageDirty = useRef(false);
  const queued = useRef(0);
  const checking = useRef(false);
  const conflictNotice = useRef("");
  const proxySyncCount = useRef(0);
  const launchingProxyRef = useRef(false);
  const proxyToggleCounts = useRef<Record<ProxyToggleKey, number>>({
    localProxyStartupEnabled: 0,
    relayProfilesEnabled: 0,
    lanProxyEnabled: 0,
  });

  const reportSubpageDirty = useCallback((dirty: boolean) => {
    subpageDirty.current = dirty;
  }, []);

  const hasUnsavedChanges = () =>
    localEdits.current ||
    subpageDirty.current ||
    JSON.stringify(draft.current) !== JSON.stringify(persisted.current);

  const syncProxyTogglePendingState = () => {
    if (!alive.current) return;
    setSavingProxyConfig(proxySyncCount.current > 0);
    setPendingProxyToggles({
      localProxyStartupEnabled: proxyToggleCounts.current.localProxyStartupEnabled > 0,
      relayProfilesEnabled: proxyToggleCounts.current.relayProfilesEnabled > 0,
      lanProxyEnabled: proxyToggleCounts.current.lanProxyEnabled > 0,
    });
  };

  // 统一复用 @elves/ui Toast（顶部居中浮动）呈现通知，彻底移除旧原生 DOM 提示条。
  const showNotice = (title: string, value: unknown, failed = false) => {
    if (!alive.current) return;
    const text = stringifyError(value).trim();
    if (!text) return;
    if (failed && !initialized) setLoadFailed(true);
    const cleanTitle = title.trim();
    const combined =
      cleanTitle && text && !text.startsWith(cleanTitle) ? `${cleanTitle}：${text}` : text || cleanTitle;
    showToast(combined, { variant: failed ? "error" : "default" });
  };

  const noteEdit = () => {
    localEdits.current = true;
    generation.current++;
  };

  const edit = (value: BackendSettings) => {
    noteEdit();
    draft.current = value;
    setForm(value);
  };

  // 在首次绘制前同步 <html>.light / .dark 类名，消除浅色模式下 Portal（弹窗/浮层/Toast）首帧闪暗。
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.classList.toggle("light", theme === "light");
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // 忽略受限存储环境写入失败
    }
  }, [theme]);

  async function call<T>(command: string, args: Record<string, unknown> = {}, write = false): Promise<T> {
    if (write && uncertain.current) {
      throw new Error("上次保存结果尚未确认，请先刷新配置，再继续修改。");
    }
    const invoke = standaloneInvoke();
    if (!invoke) throw new Error("代理管理器本机命令不可用，请从 Elves 代理管理器启动。");
    let value: Record<string, unknown>;
    try {
      value = (await invoke("manager_command", {
        command,
        payload: { args, revision: revision.current },
      })) as Record<string, unknown>;
    } catch (failure) {
      if (write) uncertain.current = true;
      throw failure;
    }
    // 写命令即使返回 status="failed"（例如配置已落盘但代理监听同步失败），也要先同步最新 revision，
    // 避免客户端滞留旧 revision 引发后续所有写操作死锁。
    if (write && typeof value.revision === "string" && value.revision) {
      revision.current = value.revision;
    }
    if (value.status === "failed") {
      const error: ManagerCommandError = new Error(
        typeof value.message === "string" && value.message ? value.message : "操作失败。",
      );
      error.payload = value;
      throw error;
    }
    return value as T;
  }

  async function run<T>(operation: () => Promise<T>, errorTitle = "操作失败"): Promise<T | null> {
    try {
      return await operation();
    } catch (failure) {
      showNotice(errorTitle, failure, true);
      return null;
    }
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    queued.current++;
    const result = queue.current.then(operation).finally(() => {
      queued.current--;
    });
    queue.current = result.catch(() => {});
    return result;
  }

  function invalidateActiveRelayModelsCache() {
    relayModelsGeneration.current++;
    if (!alive.current) return;
    setActiveRelayModels(null);
    setRelayModelsError(null);
    setLoadingRelayModels(false);
  }

  function acceptSettings(result: SettingsResult, editVersion: number) {
    const prevRouteSignature = computeActiveRouteSignature(persisted.current);
    const next = normalizeSettings(result.settings);
    const nextRouteSignature = computeActiveRouteSignature(next);
    persisted.current = next;
    if (generation.current === editVersion) {
      draft.current = next;
      localEdits.current = false;
      setForm(next);
    }
    if (prevRouteSignature !== nextRouteSignature) {
      invalidateActiveRelayModelsCache();
    }
    setSettings(result);
  }

  async function refreshSettings() {
    const editVersion = generation.current;
    const result = await call<SettingsResult & { revision: string }>("load_settings");
    if (!alive.current) return false;
    if (generation.current !== editVersion) {
      showNotice("配置提醒", "读取期间产生了新输入，已保留当前草稿，请刷新后合并配置。", true);
      return false;
    }
    revision.current = result.revision;
    uncertain.current = false;
    setLoadFailed(false);
    acceptSettings(result, editVersion);
    setInitialized(true);
    return true;
  }

  async function checkConfiguration() {
    if (!visible.current || !revision.current || queued.current || checking.current) return;
    checking.current = true;
    try {
      const result = await call<{ revision: string }>("settings_revision");
      if (result.revision === revision.current) return;
      if (hasUnsavedChanges() || uncertain.current) {
        if (conflictNotice.current !== result.revision) {
          conflictNotice.current = result.revision;
          showNotice("配置冲突", "配置文件已更新，当前输入已保留，请刷新后合并配置。", true);
        }
        return;
      }
      await enqueue(async () => {
        if (hasUnsavedChanges() || uncertain.current) return;
        if (await refreshSettings()) await refreshStatus();
      });
    } catch (failure) {
      showNotice("配置同步失败", failure, true);
    } finally {
      checking.current = false;
    }
  }

  const refreshActiveRelayModels = async (forceRefresh = false) => {
    const version = ++relayModelsGeneration.current;
    if (alive.current) {
      setLoadingRelayModels(true);
      setRelayModelsError(null);
      if (forceRefresh) {
        // 强制刷新或切换路由前清空过期的旧模型列表，避免请求中或失败时残留旧数据。
        setActiveRelayModels((prev) => (prev ? { ...prev, models: [] } : null));
      }
    }
    try {
      const result = await call<ActiveRelayModelsResult>("list_active_relay_models", {
        forceRefresh,
      });
      if (!alive.current || relayModelsGeneration.current !== version) return null;
      setActiveRelayModels(result);
      setRelayModelsError(null);
      return result;
    } catch (failure) {
      if (!alive.current || relayModelsGeneration.current !== version) return null;
      const payload = (failure as ManagerCommandError)?.payload;
      const nextRouteName =
        typeof payload?.activeRouteName === "string" ? payload.activeRouteName : "";
      const errMsg = stringifyError(failure);
      setActiveRelayModels({
        status: "failed",
        message: errMsg,
        activeRouteName: nextRouteName,
        models: [],
      });
      setRelayModelsError(errMsg);
      throw failure;
    } finally {
      if (alive.current && relayModelsGeneration.current === version) {
        setLoadingRelayModels(false);
      }
    }
  };
  const refreshStatus = async (includeSummary = pageRef.current === "localProxy") => {
    const version = ++statusGeneration.current;
    const result = await call<LocalProxyStatusResult>("local_proxy_status", { includeSummary });
    if (alive.current && statusGeneration.current === version) {
      statusLoadedRef.current = true;
      proxyListeningRef.current = Boolean(result.listening);
      setProxyStatus(result);
      // 消费一次性启动协调标记：若并行 ensure_proxy_service 先于首屏返回 "running" 但本次结果是陈旧的 listening=false，补刷一次对齐真实监听态；
      // 无论首屏返回 true 还是 false 都必须清零，避免后续代理真实停止时残留误触发。
      const shouldRecheckListening = ensureReportedRunningRef.current;
      ensureReportedRunningRef.current = false;
      if (!result.listening && shouldRecheckListening) {
        void refreshStatus(pageRef.current === "localProxy").catch(() => {});
      }
    }
    return result;
  };
  const refreshLogs = async () => {
    try {
      const result = await call<LocalProxyLogsResult>("read_local_proxy_logs", {
        request: { limit: 1000 },
      });
      if (alive.current) {
        setProxyLogs(result);
        setProxyError(null);
      }
      return result;
    } catch (failure) {
      if (alive.current) setProxyError(stringifyError(failure));
      throw failure;
    }
  };
  const refreshProviders = async () => {
    const result = await call<CcsProvidersResult>("load_ccs_providers");
    if (alive.current) setProviders(result);
    return result;
  };

  async function save(
    value: BackendSettings,
    silent = false,
    explicitPatch?: Partial<BackendSettings>,
  ) {
    const editVersion = generation.current;
    const snapshot = explicitPatch ? null : { ...value };
    const fixedPatch = explicitPatch ? { ...explicitPatch } : null;

    // 入队前立即标记涉及的代理开关与同步状态，阻止用户在写盘与代理收敛期间并发连点。
    const prePatch = fixedPatch
      ? fixedPatch
      : (Object.fromEntries(
          Object.entries(snapshot!).filter(
            ([key, entry]) =>
              JSON.stringify(entry) !== JSON.stringify(persisted.current[key as keyof BackendSettings]),
          ),
        ) as Partial<BackendSettings>);
    const toggledProxyKeys = PROXY_TOGGLE_KEYS.filter((key) => Object.hasOwn(prePatch, key));
    const affectsProxyAtEnqueue =
      toggledProxyKeys.length > 0 || PROXY_AFFECTING_KEYS.some((key) => Object.hasOwn(prePatch, key));
    if (affectsProxyAtEnqueue) {
      proxySyncCount.current++;
      for (const key of toggledProxyKeys) {
        proxyToggleCounts.current[key]++;
      }
      syncProxyTogglePendingState();
    }

    return enqueue(async () => {
      let proxyChanged = affectsProxyAtEnqueue;
      let routeChanged = ROUTE_AFFECTING_KEYS.some((key) => Object.hasOwn(prePatch, key));
      try {
        const base = persisted.current;
        const patch = fixedPatch
          ? fixedPatch
          : (Object.fromEntries(
              Object.entries(snapshot!).filter(
                ([key, entry]) =>
                  JSON.stringify(entry) !== JSON.stringify(base[key as keyof BackendSettings]),
              ),
            ) as Partial<BackendSettings>);
        proxyChanged = PROXY_AFFECTING_KEYS.some((key) => Object.hasOwn(patch, key));
        routeChanged = ROUTE_AFFECTING_KEYS.some((key) => Object.hasOwn(patch, key));
        const next = { ...base, ...patch };
        const result = await call<SettingsResult>("save_settings", { settings: next }, true);
        if (alive.current) {
          acceptSettings(result, editVersion);
          if (routeChanged) {
            invalidateActiveRelayModelsCache();
          }
          if (proxyChanged) {
            await refreshStatus().catch(() => {});
          }
          if (!silent) showNotice("配置已保存", result.message, false);
        }
      } catch (failure) {
        const payload = (failure as ManagerCommandError)?.payload;
        if (alive.current) {
          if (hasPersistedSettingsPayload(payload)) {
            // 写盘成功但代理同步失败（或写盘失败回读权威快照）时，按服务端最新落盘配置同步 UI 与 persisted，
            // 避免把已落盘配置错回滚为旧状态。
            acceptSettings(payload, editVersion);
            if (routeChanged) {
              invalidateActiveRelayModelsCache();
            }
            if (proxyChanged) {
              await refreshStatus().catch(() => {});
            }
          } else if (generation.current === editVersion) {
            draft.current = persisted.current;
            localEdits.current = false;
            setForm(persisted.current);
          }
        }
        throw failure;
      } finally {
        if (affectsProxyAtEnqueue) {
          proxySyncCount.current = Math.max(0, proxySyncCount.current - 1);
          for (const key of toggledProxyKeys) {
            proxyToggleCounts.current[key] = Math.max(0, proxyToggleCounts.current[key] - 1);
          }
          syncProxyTogglePendingState();
        }
      }
    });
  }

  async function switchPage(nextPage: Page) {
    if (nextPage === page) return;
    if (
      initialized &&
      hasUnsavedChanges() &&
      !(await requestConfirm(
        "切换页面",
        "当前页面有尚未保存的修改，切换页面会放弃这些未保存修改，继续？",
        "放弃并切换",
        false,
      ))
    ) {
      return;
    }
    subpageDirty.current = false;
    if (nextPage !== "localProxy") initialLocalProxyBootstrapped.current = false;
    setPage(nextPage);
  }

  async function launchProxyFromTopbar() {
    // 同步互斥：本地代理配置保存/收敛期间或启动中禁止重复触发顶栏启动。
    if (
      launchingProxyRef.current ||
      proxySyncCount.current > 0 ||
      !proxyStatus ||
      !proxyStatus.enabled ||
      proxyStatus.listening
    ) {
      return;
    }
    if (!proxyStatus.startupEnabled) {
      await switchPage("localProxy");
      showNotice("本地代理", "当前已关闭“随 Elves 启动”，请在本地代理页开启开关后再启动。", true);
      return;
    }
    const invoke = standaloneInvoke();
    if (!invoke) return;
    launchingProxyRef.current = true;
    setLaunchingProxy(true);
    try {
      await invoke("ensure_proxy_service");
      const status = await refreshStatus();
      if (status?.listening) {
        showNotice("本地代理", status.message || "本地代理已启动。", false);
      } else {
        showNotice("本地代理", status?.message || "本地代理尚未监听端口，请检查配置。", true);
      }
    } catch (failure) {
      showNotice("本地代理", failure, true);
    } finally {
      launchingProxyRef.current = false;
      if (alive.current) setLaunchingProxy(false);
    }
  }

  async function refresh() {
    if (
      initialized &&
      hasUnsavedChanges() &&
      !(await requestConfirm(
        "刷新配置",
        "刷新会重新读取最新配置，并放弃当前尚未保存的修改，继续？",
        "继续刷新",
        false,
      ))
    ) {
      return;
    }
    subpageDirty.current = false;
    generation.current++;
    if (!(await enqueue(refreshSettings))) return;
    setReloadEpoch((value) => value + 1);
    // await refreshSettings 期间用户可能已切页，必须读取最新 pageRef.current 避免用旧页参数冲刷新页状态。
    const activePage = pageRef.current;
    if (activePage === "relay") await Promise.all([refreshProviders(), refreshStatus(false)]);
    if (activePage === "localProxy") await Promise.all([refreshStatus(true), refreshLogs()]);
    let relayModelsFailed = false;
    if (activePage === "compaction") {
      const [modelsResult] = await Promise.all([
        run(() => refreshActiveRelayModels(true), "读取渠道模型列表失败"),
        refreshStatus(false),
      ]);
      relayModelsFailed = modelsResult === null;
    }
    if (!relayModelsFailed) {
      showNotice("刷新完成", "已读取最新配置。", false);
    }
  }

  const actions: Actions = {
    saveSettingsValue: async (value, silent, requireSuccess, patch) => {
      try {
        await save(value, silent, patch);
      } catch (failure) {
        showNotice("保存失败", failure, true);
        if (requireSuccess) throw failure;
      }
    },
    probeRelayProtocols: async (profile, model) =>
      run(
        async () => {
          const result = await call<ProbeRelayProtocolsResult>("probe_relay_protocols", {
            profile,
            model: model?.trim() || undefined,
          });
          showNotice("四协议探测", result.message, false);
          return result;
        },
        "四协议探测失败",
      ),
    refreshCcsProviders: () => run(refreshProviders, "读取 cc-switch 渠道失败"),
    importCcsProviders: async () => {
      const editVersion = generation.current;
      await run(
        () =>
          enqueue(async () => {
            try {
              const result = await call<SettingsResult>("import_ccs_providers", {}, true);
              acceptSettings(result, editVersion);
              showNotice("导入渠道", result.message, false);
            } catch (failure) {
              const payload = (failure as ManagerCommandError)?.payload;
              if (alive.current && hasPersistedSettingsPayload(payload)) {
                // 失败分支若带回权威落盘快照与新 revision，必须同步更新 persisted/form，防止 revision 脱离基线单独前进。
                acceptSettings(payload, editVersion);
              }
              throw failure;
            }
          }),
        "导入渠道失败",
      );
    },
    refreshActiveRelayModels: (forceRefresh = false) =>
      run(() => refreshActiveRelayModels(forceRefresh), "读取渠道模型列表失败"),
    refreshLocalProxyStatus: () => run(refreshStatus, "读取代理状态失败"),
    refreshLocalProxyLogs: () => run(refreshLogs, "读取代理日志失败"),
    loadLocalProxyLogDetail: async (id) => {
      const version = ++detailGeneration.current;
      setSelectedLog(id);
      setLoadingLog(id);
      setDetail(null);
      const result = await run(
        () => call<LocalProxyLogDetailResult>("read_local_proxy_log_detail", { request: { id } }),
        "读取日志详情失败",
      );
      if (alive.current && detailGeneration.current === version) {
        setDetail(result);
        setLoadingLog(null);
      }
    },
    closeLocalProxyLogDetail: () => {
      detailGeneration.current++;
      setSelectedLog(null);
      setDetail(null);
      setLoadingLog(null);
    },
    clearLocalProxyLogs: async () => {
      if (
        !(await requestConfirm(
          "清空代理日志",
          "将清空全部代理请求日志及报文内容，不可恢复。",
          "清空日志",
          true,
        ))
      ) {
        return;
      }
      const result = await run(
        () => call<LocalProxyLogsResult>("clear_local_proxy_logs"),
        "清空代理日志失败",
      );
      if (result) {
        setProxyLogs(result);
        actions.closeLocalProxyLogDetail();
        showNotice("代理日志", result.message, false);
      }
    },
    showMessage: async (title, value, status?: Status) =>
      showNotice(title, value, status === "failed"),
    copyLocalProxyRequest: async (text) => {
      if (text) {
        await run(async () => {
          await copyToClipboard(text);
          showNotice("已复制", "请求内容已复制到剪贴板。", false);
        }, "复制失败");
      }
    },
    copyLocalProxyResponse: async (text) => {
      if (text) {
        await run(async () => {
          await copyToClipboard(text);
          showNotice("已复制", "返回内容已复制到剪贴板。", false);
        }, "复制失败");
      }
    },
    copyLocalProxyAddress: async (text) => {
      await run(async () => {
        await copyToClipboard(text);
        showNotice("已复制", "代理地址已复制到剪贴板。", false);
      }, "复制失败");
    },
  };

  useEffect(() => {
    const cleanupRuntime = installManagerRuntime();
    const cleanupConfirmHost = registerConfirmHost();
    return () => {
      cleanupConfirmHost();
      cleanupRuntime();
    };
  }, []);

  useEffect(() => {
    if (!noticeHost || !noticeHost.isConnected) {
      setNoticeHost(resolveNoticeHost());
    }
  }, [noticeHost]);

  useEffect(() => {
    alive.current = true;
    // 首屏并行读取配置、渠道来源与顶栏代理状态，不等待 ensure_proxy_service 进程拉起阻塞渲染；
    // 仅首屏直接进入 localProxy 页时并发拉取日志并标记已首启，避免随后 [page, initialized] 重复双拉。
    const startOnLocalProxy = pageRef.current === "localProxy";
    if (startOnLocalProxy) initialLocalProxyBootstrapped.current = true;
    const initialTasks: Array<Promise<unknown>> = [
      run(refreshSettings, "初始化失败"),
      run(refreshProviders, "读取 cc-switch 渠道失败"),
      run(() => refreshStatus(startOnLocalProxy), "读取代理状态失败"),
    ];
    if (startOnLocalProxy) {
      initialTasks.push(run(refreshLogs, "读取代理日志失败"));
    }
    void Promise.all(initialTasks);
    const invoke = standaloneInvoke();
    if (invoke) {
      void invoke("ensure_proxy_service")
        .then((result) => {
          if (!alive.current) return;
          const status =
            result && typeof result === "object"
              ? (result as { status?: unknown }).status
              : undefined;
          if (
            status === "started" ||
            (status === "running" && statusLoadedRef.current && !proxyListeningRef.current)
          ) {
            ensureReportedRunningRef.current = false;
            void refreshStatus(pageRef.current === "localProxy").catch(() => {});
          } else if (status === "running" && !statusLoadedRef.current) {
            ensureReportedRunningRef.current = true;
          }
        })
        .catch((failure) => {
          if (!alive.current) return;
          showNotice("本地代理", failure, true);
        });
    }
    const settingsTimer = window.setInterval(() => void checkConfiguration(), 15000);
    return () => {
      clearInterval(settingsTimer);
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!initialized) return;
    if (page === "compaction") {
      initialLocalProxyBootstrapped.current = false;
      void run(() => refreshActiveRelayModels(false), "读取渠道模型列表失败");
      return;
    }
    if (page !== "localProxy") {
      initialLocalProxyBootstrapped.current = false;
      return;
    }
    let cancelled = false;
    let polling = false;
    const poll = async (force = false) => {
      if (cancelled || polling) return;
      if (!force && (!visible.current || document.hidden)) return;
      polling = true;
      try {
        await Promise.all([refreshStatus(true), refreshLogs()]);
      } catch (failure) {
        if (!cancelled) showNotice("代理状态刷新失败", failure, true);
      } finally {
        polling = false;
      }
    };
    if (initialLocalProxyBootstrapped.current) {
      initialLocalProxyBootstrapped.current = false;
    } else {
      void poll(true);
    }
    const timer = window.setInterval(() => void poll(false), 10000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [page, initialized]);

  const proxyActionBusy = savingProxyConfig || launchingProxy;
  const canLaunchProxyFromTopbar = Boolean(
    proxyStatus && !proxyStatus.settingsError && proxyStatus.enabled && !proxyStatus.listening,
  );
  const proxyStatusLabel = launchingProxy
    ? "代理启动中…"
    : !proxyStatus
      ? ""
      : proxyStatus.settingsError
        ? "设置读取失败"
        : proxyStatus.listening
          ? proxyStatus.lanListening
            ? `代理运行中（局域网）· ${proxyStatus.port}`
            : `代理运行中 · ${proxyStatus.port}`
          : proxyStatus.enabled
            ? proxyStatus.startupEnabled
              ? "代理未运行（点击启动）"
              : "代理已关闭随 Elves 启动"
            : "代理未就绪";

  return (
    <ToastProvider renderViewport={false} clearOnUnmount>
      <div className={`shell ${theme}`}>
      <aside className="sidebar">
        <div className="brand">
          {/* 用户指定双主题品牌 Logo：浅色用 A2 晴空琉璃，深色用方案 A 主版。 */}
          <img className="brand-mark" src={theme === "light" ? elvesLogoLightUrl : elvesLogoUrl} alt="" aria-hidden="true" />
          <div className="brand-copy">
            <div className="brand-title">Elves</div>
            <div className="brand-subtitle">代理管理器</div>
          </div>
        </div>
        <nav aria-label="管理器页面" className="nav">
          <div className="nav-groups">
            <div className="nav-group" role="group" aria-labelledby="manager-nav-group">
              <div className="nav-group-label" id="manager-nav-group">
                工作台
              </div>
              <div className="nav-group-items">
                {navItems.map(({ id, label, icon: Icon }) => {
                  const active = page === id;
                  return (
                    <button
                      aria-current={active ? "page" : undefined}
                      aria-label={label}
                      className={`nav-item ${active ? "active" : ""}`}
                      data-tooltip={label}
                      key={id}
                      onClick={() => void switchPage(id)}
                      type="button"
                    >
                      <span className="nav-icon">
                        <Icon className="h-[14px] w-[14px]" aria-hidden="true" />
                      </span>
                      <span className="nav-label">{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </nav>
      </aside>
      <main className="workspace">
        <header className="topbar">
          <div>
            <h1>{titles[page]}</h1>
            <p>{subtitles[page]}</p>
          </div>
          <div className="topbar-actions">
            {proxyStatus ? (
              canLaunchProxyFromTopbar ? (
                <button
                  className={`manager-proxy-status clickable ${launchingProxy ? "launching" : ""}`}
                  data-tooltip={proxyStatus.message || "点击启动独立本地代理"}
                  disabled={proxyActionBusy}
                  onClick={() => void launchProxyFromTopbar()}
                  type="button"
                >
                  <span className="proxy-status-dot" aria-hidden="true" />
                  <span>{proxyStatusLabel}</span>
                </button>
              ) : (
                <span
                  className={`manager-proxy-status ${proxyStatus.settingsError ? "failed" : proxyStatus.listening ? "running" : ""}`}
                  data-tooltip={proxyStatus.message || undefined}
                >
                  <span className="proxy-status-dot" aria-hidden="true" />
                  <span>{proxyStatusLabel}</span>
                </span>
              )
            ) : null}
            <Button
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              className="text-[16px]"
              data-tooltip={theme === "dark" ? "切换到浅色" : "切换到深色"}
              iconOnly
              onClick={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
              size="md"
              variant="secondary"
            >
              {theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}
            </Button>
            <Button
              aria-label="刷新当前页面"
              leadingIcon={<RefreshCw className="h-[1em] w-[1em]" aria-hidden="true" />}
              onClick={() => void run(refresh, "刷新失败")}
              variant="secondary"
            >
              刷新
            </Button>
          </div>
        </header>
        {/* 用户要求整页独占缺省态（首次读取/配置读取失败）复用共享 .ui-state-stage 置于主内容区 4/6 线，卡片内嵌缺省态保持原位。 */}
        <section className={initialized ? "screen" : "screen ui-state-stage"} key={`${page}-${reloadEpoch}`}>
          {!initialized ? (
            <StateBlock
              className="ui-state-block"
              density="default"
              kind={loadFailed ? "error" : "loading"}
              title={loadFailed ? "配置读取失败" : "正在读取本地配置…"}
              description={loadFailed ? "请刷新后重试，或检查本地配置文件完整性。" : undefined}
              actions={
                loadFailed ? (
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void run(refresh, "刷新失败")}
                  >
                    重试读取
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <>
              {page === "relay" ? (
                <RelayScreen
                  settings={settings}
                  ccsProviders={providers}
                  form={form}
                  onFormChange={edit}
                  onDirtyChange={reportSubpageDirty}
                  actions={actions}
                />
              ) : null}
              {page === "localProxy" ? (
                <LocalProxyScreen
                  status={proxyStatus}
                  logs={proxyLogs}
                  logsError={proxyError}
                  detail={detail}
                  selectedId={selectedLog}
                  loadingDetailId={loadingLog}
                  form={form}
                  pendingProxyToggles={pendingProxyToggles}
                  savingProxyConfig={proxyActionBusy}
                  onFormChange={edit}
                  actions={actions}
                />
              ) : null}
              {page === "compaction" ? (
                <CompactionScreen
                  settings={settings}
                  activeRelayModels={activeRelayModels}
                  loadingRelayModels={loadingRelayModels}
                  relayModelsError={relayModelsError}
                  form={form}
                  onFormChange={edit}
                  onDirtyChange={reportSubpageDirty}
                  actions={actions}
                />
              ) : null}
            </>
          )}
        </section>
      </main>
        <TooltipLayer theme={theme} />
        {activeConfirm ? (
          <ConfirmDialog
            key={activeConfirm.id}
            open
            title={activeConfirm.title}
            description={activeConfirm.message}
            tone={activeConfirm.danger ? "danger" : "info"}
            confirmLabel={activeConfirm.action}
            cancelLabel="取消"
            className={activeConfirm.className}
            onConfirm={() => settleConfirmRequest(activeConfirm.id, true)}
            onCancel={() => settleConfirmRequest(activeConfirm.id, false)}
            onOpenChange={(nextOpen, eventDetails) => {
              if (nextOpen) return;
              if (shouldDeferEscapeToTooltip(eventDetails)) {
                eventDetails.cancel();
                return;
              }
              settleConfirmRequest(activeConfirm.id, false);
            }}
          />
        ) : null}
        {noticeHost ? createPortal(<ToastViewport portal={false} />, noticeHost) : null}
      </div>
    </ToastProvider>
  );
}
