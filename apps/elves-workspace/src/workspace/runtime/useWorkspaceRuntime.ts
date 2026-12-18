// Elves 生产工作区运行时总装 Hook（useWorkspaceRuntime.ts）：
// 1. 统一装配 10 大纯 TS 运行时控制器与宿主底层传输/事件流注入（未注入时自动回退 createFetchRuntimeTransport）；
// 2. 接入原样迁移的会话探活与页面生命周期编排（protocol/session/{connection-state,connection,lifecycle,page-lifecycle}.ts），
//    覆盖 4.5s/6s 软重连宽限、[800, 1600, 2600]ms 快速复探、400ms/1000ms 探测合流替换、WS 活跃 45s/15s 降频轮询、
//    navigator.connection / online / offline / visibilitychange / pageshow / elves-network-changed 监听，并向 Shell 顶栏暴露真实延迟状态与探测回调；
// 3. 落实全局快捷键与焦点模态仲裁（仅放行纯 Ctrl+F5、维护 :root[data-input-modality]、捕获阶段 Esc 与 elves-native-back 优先收起 overlayStore 栈顶）；
// 4. 接入桌面原生桥：__ELVES_CLIENT__、__ELVES_UNREAD_BADGE__、__ELVES_DESKTOP_UPDATE__、__ELVES_LOCAL_INPUTS__。

import { showToast } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { registerActions } from "../../protocol/core/actions";
import { resolvePending } from "../../protocol/conversation/pending";
import { coreStateStore, setPageVisible, setSidebar as setCoreSidebar, subscribeSessionSnapshot } from "../../protocol/core/state";
import { isTransportConnected } from "../../protocol/session/capabilities";
import { computeInstanceDisplayed, extractInstanceDisplayPreferences, normalizeEnvironmentInstances } from "../../pages/settings/adapter/instanceAdapter";
import { arbitrateBubbleEscape, arbitrateCaptureEscape, arbitrateNativeBack, syncFocusedPaneAndDismissOutsideOverlays } from "../../protocol/global-input";
import {
  beginConnectionGrace,
  bindConnectionStream,
  clearConnectionGrace,
  installChannelConfigurationObserver,
  observeBackendAvailability,
  observeStreamActivity,
  observeStreamOpen,
  syncConnectionForActiveBackend,
  syncConnectionState,
} from "../../protocol/session/connection";
import {
  type ConnectionIndicatorSnapshot,
  readConnectionIndicatorSnapshot,
  recordRuntimeDiagnostic,
  setStream,
  stream,
  subscribeConnectionIndicator,
} from "../../protocol/session/connection-state";
import {
  disconnect,
  probeConnectionRecovery,
  refreshConnectionFromIndicator,
  scheduleFastRecoveryProbe,
  startConnectionPoll,
  stopConnectionPoll,
  superviseStreamLoss,
} from "../../protocol/session/lifecycle";
import { beginOfflineConnectionGrace, installPageLifecycle, retryConnectionRecovery } from "../../protocol/session/page-lifecycle";
import { registerSessionLifecycleHooks } from "../../protocol/session/session-lifecycle-hooks";
import { stopClientUnreadBadgePolling } from "../../protocol/sidebar/list";
import { registerProtocolUiHooks } from "../../protocol/ui/host-hooks";
import { type SettingsRuntimeBridge, createNoopSettingsRuntimeBridge } from "../../pages/settings/runtimeBridge";
import { type WorkspaceInstanceSummary, workspaceStores } from "../../stores";
import { type PromptEditorBridge, pickDesktopLocalInputs } from "../conversation/index";
import { useReaderStore } from "../reader/readerStore";
import type { WorkspaceConnectionIndicatorState } from "../shell/openInModel";
import type { DesktopUpdateSnapshot, ShellOsPlatform, ShellPlatform } from "../shell/shellModel";
import type { AuthController, AuthControllerState, ConversationTransportDeps } from "./authController";
import { createConversationController, createConversationRuntimeBundle } from "./conversationRuntimeIndex";
import { createWorkspaceRecovery } from "./workspaceRecovery";
import { createWorkspaceEventsBridge } from "./eventsBridge";
import { createReaderController } from "./readerController";
import type {
  HostApiFn,
  HostScheduleRequestFn,
  HostStreamPacerAdapter,
  HostWsReadFn,
  RuntimeEventListener,
  RuntimeServerEvent,
  RuntimeTransport,
} from "./runtimeTransport";
import { createFetchRuntimeTransport, createHostBridgedTransport, generateIdempotencyKey } from "./runtimeTransport";
import { type SharedSettingsController, createSharedSettingsController } from "./sharedSettingsBridge";
import { type SidebarController, createSidebarController } from "./sidebarController";

type MaybePromise<T> = Promise<T> | T;
export type NativeProjectNavigationPayload = { readonly projectId: string; readonly requestId: string };
export type DesktopUnreadBadgeBridge = { readonly setCount?: (count: number) => void };
export type WorkspaceInputGuardOptions = {
  readonly onEscapeFallback?: (event: KeyboardEvent) => boolean | void;
  readonly onNativeBackFallback?: (event: Event) => boolean | void;
  readonly onVisibilityChange?: (hidden: boolean) => void;
};
export interface DesktopPreviewTarget {
  readonly kind: "file" | "change";
  readonly path: string;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly line?: number;
  readonly section?: "staged" | "unstaged" | "untracked";
  readonly repository?: string;
}
export type DesktopClientBridge = {
  readonly open?: (threadId: string) => MaybePromise<unknown>;
  readonly openPreview?: (preview: DesktopPreviewTarget) => MaybePromise<unknown>;
  readonly openExternal?: (url: string) => MaybePromise<unknown>;
  readonly addProject?: () => MaybePromise<unknown>;
  readonly recoverAuthentication?: () => MaybePromise<unknown>;
  readonly projectNavigation?: (acknowledge?: string) => MaybePromise<NativeProjectNavigationPayload | null>;
  readonly getUpdateState?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly triggerUpdateAction?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly checkForUpdate?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly getSystemTheme?: () => "light" | "dark" | null;
};
export type DesktopUpdateBridge = {
  readonly getState?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly getUpdateState?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly triggerAction?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly triggerUpdateAction?: () => MaybePromise<DesktopUpdateSnapshot | null>;
  readonly subscribe?: (listener: (snapshot: DesktopUpdateSnapshot) => void) => () => void;
};
export interface HostPlatformDeps {
  readonly isDesktopClient?: () => boolean;
  readonly isAndroidContainer?: () => boolean;
  readonly postPlatformMessage?: (type: string) => boolean | void;
  readonly openExternalUrl?: (url: string) => void;
  readonly wslIcon?: string | null;
  readonly subscribeAndroidAmbientLight?: SettingsRuntimeBridge["appearance"]["subscribeAndroidAmbientLight"];
  readonly androidNotifications?: Partial<SettingsRuntimeBridge["platform"]["androidNotifications"]>;
  readonly androidDiagnostics?: Partial<SettingsRuntimeBridge["platform"]["androidDiagnostics"]>;
}
/** 宿主底层服务注入契约（供 assets/harness/app.js 注入 channels/events-client/platform/pwa/appearance/sharedSettings；未注入时自动回退 fetch）。 */
export interface WorkspaceHostDeps {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly hostApi?: HostApiFn;
  readonly readOverWs?: HostWsReadFn | null;
  readonly scheduleRequest?: HostScheduleRequestFn | null;
  readonly activateRemoteChannels?: (deviceId: string) => void;
  readonly clearRemoteChannels?: () => void;
  readonly subscribeEvents?: (listener: RuntimeEventListener, bindStream: typeof setStream) => () => void;
  readonly hostStreamPacer?: HostStreamPacerAdapter | null;
  readonly platform?: HostPlatformDeps;
  readonly pwa?: Partial<Pick<SettingsRuntimeBridge["platform"], "pwaState" | "subscribePwaState" | "retryPwaCache">>;
  readonly appearance?: Partial<SettingsRuntimeBridge["appearance"]>;
  readonly sharedSettings?: Partial<SettingsRuntimeBridge["sharedSettings"]>;
  readonly readCache?: SettingsRuntimeBridge["readCache"];
  readonly createPromptEditor?: PromptEditorBridge["createPromptEditor"];
  readonly osPlatform?: ShellOsPlatform;
  readonly isSessionWindow?: boolean;
  readonly initialThreadId?: string | null;
  readonly allowNonDesktopPreview?: boolean;
  readonly onNotice?: (message: string, isError?: boolean) => void;
}

const NON_TEXT_INPUTS = new Set("button submit reset checkbox radio range color file hidden image".split(" "));
const NAV_ARROW_KEYS = new Set("ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown".split(" "));
const PREVIEW_APPEARANCE_KEY = "elves-preview-appearance";
// 完整同步主窗外观颜色、强调色派生色、按钮色、Toast 语义色、控件字号及字体变量，确保独立文件预览窗实时联动。
const PREVIEW_SYNC_TOKENS =
  "bg text text-secondary accent on-accent accent-text accent-text-hover accent-solid accent-solid-hover accent-solid-active accent-soft accent-soft-hover accent-soft-active accent-indicator focus-ring selection-bg selection-text primary-bg primary-text primary-hover primary-active button-bg button-text button-hover button-active button-outline button-card-bg button-card-text button-card-hover button-card-active button-card-outline button-side-bg button-side-text button-side-hover button-side-active button-side-outline notice-bg notice-text notice-border notice-accent notice-error-bg notice-error-text notice-error-border user-message-bg user-message-text appearance-card-bg appearance-card-translucent side-tint muted side code hover line line-heavy line-light composer-bg composer-hover control-bg control-hover menu-divider tooltip-bg tooltip-text info warning warning-text danger danger-text green green-text skill skill-text skill-mention-text file-mention-text font-size control-font-size-lg control-font-size-md control-font-size-sm menu-font-size menu-description-font-size menu-search-font-size code-font-size file-reading-font-size ui-font-family code-font-family ui-font-weight code-font-weight".split(
    " ",
  );

const swallow = (p: Promise<unknown> | undefined) => void p?.catch(() => {});
const safeRun = (fn: () => unknown) => {
  try {
    fn();
  } catch {}
};
const getSession = () => workspaceStores.session.getState();

function isTextEditableTarget(target: EventTarget | null): boolean {
  const el = target && typeof target === "object" ? (target as Partial<HTMLElement & HTMLInputElement>) : null;
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA" || (tag === "INPUT" && !NON_TEXT_INPUTS.has(String(el.type || "text").toLowerCase()))) return !el.readOnly && !el.disabled;
  return Boolean(el.closest?.('[contenteditable="true"],[contenteditable=""],.prompt-editor'));
}

/** 仅把导航键盘事件切入 keyboard 模态（对齐 UI-003 规范）。 */
export function isKeyboardNavigationKey(event: KeyboardEvent | null | undefined): boolean {
  if (!event || event.isComposing) return false;
  if (event.key === "Tab" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) return true;
  const cls = (event.target as HTMLElement | null)?.classList;
  if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowDown" && cls?.contains?.("ui-datetime-input")) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  if ((event.key === "ArrowUp" || event.key === "ArrowDown") && cls?.contains?.("menu-search")) return true;
  return NAV_ARROW_KEYS.has(event.key) && !isTextEditableTarget(event.target);
}

/** 用户要求禁用普通 F5 及非纯 Ctrl+F5 刷新，仅放行纯 Ctrl+F5 强制刷新（须与 desktop.rs WebView2 加速键层保持一致）。 */
export function isBlockedF5Shortcut(event: KeyboardEvent | null | undefined): boolean {
  if (!event || (event.key !== "F5" && event.code !== "F5" && event.keyCode !== 116)) return false;
  return !(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey);
}

/** 安装全局 F5 拦截、:root[data-input-modality] 同步、捕获阶段 Esc 与 elves-native-back 浮层栈顶仲裁。 */
export function installWorkspaceInputGuards(options: WorkspaceInputGuardOptions = {}): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => {};
  const ac = new AbortController();
  const { signal } = ac;
  const setModality = (modality: "pointer" | "keyboard") => {
    const ds = document.documentElement?.dataset;
    if (!ds || ds.inputModality === modality) return;
    ds.inputModality = modality;
    workspaceStores.theme.getState().syncFromDom();
  };
  const syncHidden = (force: boolean | null = null) => {
    const hidden = force ?? document.hidden === true;
    if (document.documentElement?.dataset) document.documentElement.dataset.pageHidden = hidden ? "true" : "false";
    options.onVisibilityChange?.(hidden);
  };
  const halt = (e: Event, immediate = false) => {
    e.preventDefault();
    e.stopPropagation();
    if (immediate) e.stopImmediatePropagation();
  };
  setModality("pointer");
  syncHidden();

  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (isBlockedF5Shortcut(event)) return halt(event, true);
    if (event.isComposing) return;
    if (isKeyboardNavigationKey(event)) setModality("keyboard");
    if (event.key !== "Escape") return;
    // 委托原样迁移真源 `protocol/global-input.ts::arbitrateCaptureEscape` 完成捕获阶段顶层弹层仲裁。
    arbitrateCaptureEscape(event, {
      closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
    });
  };
  const onKeyDownBubble = (event: KeyboardEvent) => {
    if (event.isComposing || event.key !== "Escape") return;
    // 委托原样迁移真源 `protocol/global-input.ts::arbitrateBubbleEscape` 执行 6072e9be6 单一 Esc 优先级与右侧面板保护。
    const handled = arbitrateBubbleEscape(event, {
      closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
      onError: message => showToast(message, { variant: "error" }),
    });
    if (!handled && options.onEscapeFallback?.(event) === true) halt(event);
  };
  const onBack = (event: Event) => {
    if (event.defaultPrevented) return;
    // 委托原样迁移真源 `protocol/global-input.ts::arbitrateNativeBack` 执行 Android 返回键分层仲裁与子智能体挂起底衬放行。
    const handled = arbitrateNativeBack(event, {
      closeTopReactOverlay: reason => workspaceStores.closeTopReactOverlay(reason),
      onError: message => showToast(message, { variant: "error" }),
    });
    if (handled) return;
    const dlg = document.querySelector<HTMLDialogElement>("dialog[open]");
    if (dlg?.close) {
      event.preventDefault();
      dlg.close("cancel");
    } else if (options.onNativeBackFallback?.(event) === true) event.preventDefault();
  };
  registerProtocolUiHooks({
    notice: (message: string, isError?: boolean) => showToast(message, { variant: isError ? "error" : "info" }),
  });
  window.addEventListener(
    "pointerdown",
    event => {
      setModality("pointer");
      syncFocusedPaneAndDismissOutsideOverlays(event);
    },
    { capture: true, signal },
  );
  window.addEventListener("keydown", onKeyDownCapture, { capture: true, signal });
  window.addEventListener("keydown", onKeyDownBubble, { signal });
  window.addEventListener("elves-native-back", onBack, { signal });
  document.addEventListener("visibilitychange", () => syncHidden(), { signal });
  window.addEventListener("pagehide", () => syncHidden(true), { signal });
  window.addEventListener("pageshow", () => syncHidden(false), { signal });
  return () => ac.abort();
}

const readGlobal = <T>(key: string): T | null => {
  const val = typeof globalThis !== "undefined" ? (globalThis as Record<string, unknown>)[key] : undefined;
  return val && typeof val === "object" ? (val as T) : null;
};
export const readDesktopClientBridge = (): DesktopClientBridge | null => readGlobal<DesktopClientBridge>("__ELVES_CLIENT__");
export function readDesktopUpdateBridge(): DesktopUpdateBridge | null {
  const d = readGlobal<DesktopUpdateBridge>("__ELVES_DESKTOP_UPDATE__");
  const c = d ? null : readDesktopClientBridge();
  const getState = d?.getState ?? d?.getUpdateState ?? c?.getUpdateState;
  const triggerAction = d?.triggerAction ?? d?.triggerUpdateAction ?? c?.triggerUpdateAction;
  if (typeof getState !== "function" && typeof triggerAction !== "function") return null;
  return { getState: () => getState?.() ?? null, triggerAction: () => triggerAction?.() ?? null, subscribe: d?.subscribe };
}
export const isNativeAndroidContainer = (hostDeps?: WorkspaceHostDeps): boolean =>
  typeof hostDeps?.platform?.isAndroidContainer === "function"
    ? hostDeps.platform.isAndroidContainer()
    : typeof readGlobal<{ readonly postMessage?: unknown }>("ElvesAndroid")?.postMessage === "function";
export function isNativeDesktopClient(hostDeps?: WorkspaceHostDeps): boolean {
  if (isNativeAndroidContainer(hostDeps)) return false;
  if (typeof hostDeps?.platform?.isDesktopClient === "function") return hostDeps.platform.isDesktopClient();
  const c = readDesktopClientBridge();
  return typeof c?.open === "function" || typeof c?.openPreview === "function";
}
export function detectShellPlatform(hostDeps?: WorkspaceHostDeps): ShellPlatform {
  if (isNativeAndroidContainer(hostDeps)) return "android";
  if (isNativeDesktopClient(hostDeps)) return "desktop";
  if (typeof window === "undefined") return "web";
  const isPwa = window.matchMedia?.("(display-mode: standalone)")?.matches || (window.navigator as Navigator & { readonly standalone?: boolean }).standalone;
  return isPwa ? "pwa" : "web";
}
export function detectOsPlatform(hostDeps?: WorkspaceHostDeps): ShellOsPlatform {
  if (hostDeps?.osPlatform) return hostDeps.osPlatform;
  if (isNativeAndroidContainer(hostDeps)) return "android";
  const raw = typeof navigator !== "undefined" ? `${navigator.platform || ""} ${navigator.userAgent || ""}` : "";
  if (/Mac/i.test(raw)) return "macos";
  if (/Win/i.test(raw)) return "windows";
  if (/Android/i.test(raw)) return "android";
  return /iPhone|iPad|iPod/i.test(raw) ? "ios" : /Linux/i.test(raw) ? "linux" : "unknown";
}

function publishPreviewAppearanceSnapshot(): void {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return;
  safeRun(() => {
    const root = document.documentElement;
    const style = getComputedStyle(root);
    const values = Object.fromEntries(PREVIEW_SYNC_TOKENS.map(t => [t, style.getPropertyValue(`--${t}`).trim()]));
    const snapshot = JSON.stringify({ theme: root.dataset.theme, values });
    if (localStorage.getItem(PREVIEW_APPEARANCE_KEY) !== snapshot) localStorage.setItem(PREVIEW_APPEARANCE_KEY, snapshot);
  });
}

function postAndroidEvent(type: string, hostDeps?: WorkspaceHostDeps): void {
  if (typeof hostDeps?.platform?.postPlatformMessage === "function") return void hostDeps.platform.postPlatformMessage(type);
  safeRun(() => readGlobal<{ readonly postMessage?: (msg: string) => unknown }>("ElvesAndroid")?.postMessage?.(JSON.stringify({ type })));
}

async function consumeNativeProjectBridge(auth: AuthController, sidebar: SidebarController, isSessionWindow: boolean, onReady: (projectId: string) => void) {
  const bridge = readDesktopClientBridge();
  const state = auth.getState();
  if (typeof bridge?.projectNavigation !== "function" || !state.authenticated || state.readOnly || isSessionWindow) return;
  const pending = await bridge.projectNavigation();
  if (!pending?.projectId || !/^elves-project-[0-9a-f]{64}$/.test(pending.projectId)) return;
  await sidebar.loadSidebar({ fresh: true });
  onReady(pending.projectId);
  await bridge.projectNavigation(pending.requestId);
}

function createInstanceCatalog(transport: RuntimeTransport, settings: SharedSettingsController, sidebar: SidebarController) {
  let generation = 0;
  let catalog: ReturnType<typeof normalizeEnvironmentInstances> = [];
  // 目录只描述检测结果；主会话和侧栏按设置页的同一份显示偏好选实例，不能自动开启检测到的 AGY。
  const project = () => {
    const snapshot = settings.getSnapshot();
    const prefs = extractInstanceDisplayPreferences(snapshot.settings);
    return catalog.map(({ id, backend, label, ready, installed, legacyDefault, distribution, connectionMode }) => ({
      id,
      backend,
      label,
      connected: ready,
      wslDistribution: distribution,
      connectionMode,
      enabled: snapshot.ready && computeInstanceDisplayed({ id, backend, installed, legacyDefault }, prefs),
    }));
  };
  const refresh = async (force = false): Promise<readonly WorkspaceInstanceSummary[]> => {
    const request = ++generation;
    const epoch = transport.getAuthEpoch?.();
    const result = await transport.request<{ instances: unknown[]; environments?: unknown[] }>("/api/settings/environments", {
      method: "POST",
      body: { force },
      resourcePriority: "background",
    });
    if (request !== generation || epoch !== transport.getAuthEpoch?.()) return getSession().instances;
    if (!Array.isArray(result?.instances)) throw new Error("服务未返回会话实例目录。");
    catalog = normalizeEnvironmentInstances(result.instances, result.environments).filter(item => item.installed);
    const instances = project();
    workspaceStores.syncFromCoreState({ instances });
    return instances;
  };
  const subscribe = () =>
    settings.subscribe(change => {
      if (change.instance && (!change.instanceId || change.instanceId.startsWith("claude:"))) {
        swallow(refresh(false));
      }
      if (!change.preferences || !catalog.length) return;
      const instances = project();
      const previous = getSession().instances;
      if (!instances.some((item, index) => item.enabled !== previous[index]?.enabled)) return;
      workspaceStores.syncFromCoreState({ instances });
      swallow(sidebar.loadSidebar({ fresh: true }));
    });
  return {
    refresh,
    subscribe,
    reset: () => {
      generation++;
      catalog = [];
    },
  };
}

const hasBrowserDom = () => typeof window !== "undefined" && typeof document !== "undefined";

function createRuntimeAssembly(
  hostDepsRef: { current: WorkspaceHostDeps },
  showNotice: (message: string, isError?: boolean) => void,
  onNativeProjectReady: (projectId: string) => void,
) {
  const late: {
    bundle?: ReturnType<typeof createConversationRuntimeBundle>;
    sidebar?: SidebarController;
    reader?: ReturnType<typeof createReaderController>;
    events?: ReturnType<typeof createWorkspaceEventsBridge>;
    sharedSettings?: SharedSettingsController;
  } = {};
  const { hostApi, baseUrl, fetchImpl, readOverWs, scheduleRequest, initialThreadId, hostStreamPacer } = hostDepsRef.current;
  const ctx = {
    subscribeEvents: (listener: RuntimeEventListener) => {
      const generation = late.bundle?.auth.getRequestSignal();
      return (
        hostDepsRef.current.subscribeEvents?.(event => {
          if (!generation?.aborted) recovery.deliver(event, listener);
        }, bindConnectionStream) ?? (() => {})
      );
    },
    getDeviceId: () => late.bundle?.auth.getState().deviceId || getSession().deviceId,
    getScope: () => late.bundle?.auth.getState().authScope || workspaceStores.sidebar.getState().scope,
    getAuthEpoch: () => late.bundle?.auth.getState().authEpoch ?? workspaceStores.receipt.getState().authEpoch,
    getRequestSignal: () => late.bundle?.auth.getRequestSignal(),
    isRenewing: () => late.bundle?.auth.isRenewing() === true,
    getConnected: isTransportConnected,
    getReadOnly: () => late.bundle?.auth.getState().readOnly === true || getSession().readOnly === true,
    getEnabledInstanceIds: () => {
      const list = getSession().instances;
      return list.filter(i => i.enabled !== false).map(i => i.id);
    },
    onUnauthorized: (err: Error) => void late.bundle?.auth.handleUnauthorized(err),
  };
  const transport: RuntimeTransport =
    typeof hostApi === "function"
      ? createHostBridgedTransport({ ...ctx, hostApi, fetchImpl })
      : createFetchRuntimeTransport({ ...ctx, baseUrl, fetchImpl, readOverWs, scheduleRequest });

  const conversationTransport: ConversationTransportDeps = {
    requestJson: (path, body, reqOpts) => transport.request(path, { method: body === undefined ? "GET" : "POST", body, ...reqOpts }),
    randomId: () => generateIdempotencyKey("elv"),
    isElvesClient: () => isNativeDesktopClient(hostDepsRef.current),
    isAndroidContainer: () => isNativeAndroidContainer(hostDepsRef.current),
    recoverNativeAuthentication: async () => {
      const bridge = readDesktopClientBridge();
      if (typeof bridge?.recoverAuthentication !== "function") throw new Error("当前客户端尚不支持本机授权恢复，请重新启动或更新 Elves。");
      await bridge.recoverAuthentication();
    },
    postPlatformMessage: event => postAndroidEvent(event, hostDepsRef.current),
  };

  const bundle = createConversationRuntimeBundle({
    transport: conversationTransport,
    conversation: { paneId: "main-pane", paneKind: "main", initialThreadId: initialThreadId ?? null },
    auth: {
      onNativeRenewing: () => {
        late.events?.stop();
        recovery.reset();
        stopConnectionPoll();
        setStream(null);
      },
      onSessionConnected: async (_session, state, sameIdentity) => {
        hostDepsRef.current.activateRemoteChannels?.(state.deviceId);
        workspaceStores.sidebar.getState().setScope(state.authScope);
        late.events?.start();
        if (hasBrowserDom()) {
          startConnectionPoll(state.deviceId);
        }
        const rawSharedSnapshot =
          _session && typeof _session === "object" && "sharedSettings" in _session
            ? ((_session as { readonly sharedSettings?: Record<string, unknown> | null }).sharedSettings ?? null)
            : null;
        late.sharedSettings?.applySessionSnapshot({
          scope: state.authScope || state.deviceId || "local",
          snapshot: rawSharedSnapshot,
          supported: state.capabilities.sharedSettings !== false,
        });
        await instanceCatalog.refresh().catch(error => {
          if (state.authEpoch === ctx.getAuthEpoch()) showNotice(error instanceof Error ? error.message : "读取会话实例失败。", true);
        });
        if (state.authEpoch !== ctx.getAuthEpoch()) return;
        swallow(late.sidebar?.syncSharedPreferences());
        if (!sameIdentity) swallow(late.sidebar?.loadSidebar({ fresh: true }));
        else recovery.invalidate();
        const initThread = hostDepsRef.current.initialThreadId?.trim();
        if (initThread && !sameIdentity) swallow(bundle.conversation.selectAndLoadThread(initThread));
        if (late.sidebar) swallow(consumeNativeProjectBridge(bundle.auth, late.sidebar, hostDepsRef.current.isSessionWindow === true, onNativeProjectReady));
      },
      onAfterAuthReset: resetCtx => {
        recovery.reset();
        instanceCatalog.reset();
        hostDepsRef.current.clearRemoteChannels?.();
        late.events?.stop();
        if (hasBrowserDom()) {
          disconnect();
        } else {
          stopConnectionPoll();
          clearConnectionGrace({ render: false });
          setStream(null);
        }
        late.sidebar?.handleAuthChanged("");
        late.reader?.handleAuthChanged(resetCtx.authEpoch);
        late.sharedSettings?.reset();
      },
    },
  });
  late.bundle = bundle;

  const caps = () => bundle.auth.getState().capabilities;
  const clearDeleted = (threadId: string) => {
    late.reader?.disposeSession(`thread:${threadId}`);
    if (getSession().selectedThreadId === threadId) workspaceStores.syncFromCoreState({ selectedThreadId: null });
  };
  const sidebar = createSidebarController({
    transport,
    getCapabilities: () => ({ sharedSettings: caps().sharedSettings !== false, nativePermanentDeletion: caps().nativePermanentDeletion !== false }),
    getActiveThreadState: () => {
      const selectedId = getSession().selectedThreadId;
      const slice = selectedId ? workspaceStores.threadLive.getState().byThreadId[selectedId] : undefined;
      return selectedId ? { selectedId, thread: slice?.thread ?? null, active: slice?.status === "inProgress" } : null;
    },
    onNotice: showNotice,
    onReloadSelectedThread: () => swallow(bundle.conversation.reloadThread()),
    onMarkVisibleThreadRead: threadId => swallow(bundle.conversation.reportThreadRead(threadId)),
    onThreadDeleted: clearDeleted,
    onUnreadBadgeSync: count => safeRun(() => readGlobal<DesktopUnreadBadgeBridge>("__ELVES_UNREAD_BADGE__")?.setCount?.(count)),
  });
  late.sidebar = sidebar;

  const sharedSettings = createSharedSettingsController({
    transport,
    isConnected: () => bundle.auth.getState().authenticated && isTransportConnected(),
    isReadOnly: () => bundle.auth.getState().readOnly,
    isSupported: () => caps().sharedSettings !== false,
  });
  late.sharedSettings = sharedSettings;
  const instanceCatalog = createInstanceCatalog(transport, sharedSettings, sidebar);

  const reader = createReaderController({
    transport,
    getCapabilities: () => ({
      workspaceFilePreview: caps().workspaceFilePreview !== false,
      workspaceHtmlPreview: caps().workspaceHtmlPreview !== false,
      workspaceChangesLive: caps().workspaceChangesLive === true,
      workspaceFilesLive: caps().workspaceFilesLive === true,
      workspaceOpenIn: caps().workspaceOpenIn !== false,
    }),
    onNotice: showNotice,
  });
  late.reader = reader;

  const targets = () => {
    const main = getSession().selectedThreadId;
    const { activeScopeKey, sessions } = useReaderStore.getState();
    const session = activeScopeKey ? sessions[activeScopeKey] : null;
    const ids = new Set<string>(main ? [main] : []);
    if (session?.open) {
      for (const tab of session.tabs) if ((tab.kind === "side" || tab.kind === "subagent") && tab.threadId) ids.add(tab.threadId);
    }
    return [...ids];
  };
  const recovery = createWorkspaceRecovery({
    targets,
    visible: () => bundle.auth.getState().authenticated && !globalThis.document?.hidden && isTransportConnected(),
    diagnostic: recordRuntimeDiagnostic,
    stale: id => workspaceStores.threadLive.getState().markThreadStale(id),
    read: async (id, signal) => {
      const main = getSession().selectedThreadId === id;
      // 侧会话独占自己的读取槽和回执 owner，不复用主面板的绑定，也不切换选中项。
      const pane = main
        ? bundle.conversation
        : createConversationController({
            transport: conversationTransport,
            paneKind: "side",
            initialThreadId: id,
          });
      try {
        const result = await pane.reloadThread(id, { signal, recoveryCurrent: () => targets().includes(id) && !document.hidden });
        if ("superseded" in result && result.superseded) {
          recovery.invalidate(id);
          return true;
        }
        return result.ok;
      } finally {
        if (!main) pane.dispose();
      }
    },
    refreshWorkspace: async () => {
      reader.handleWorkspaceChanged();
      return Boolean(await sidebar.loadSidebar({ fresh: true, resourcePriority: "background" }));
    },
  });
  const recoverOperations = () => {
    sidebar.restorePendingDeletions();
    swallow(bundle.recoverReceipts());
  };
  const eventsBridge = createWorkspaceEventsBridge({
    transport,
    hostStreamPacer,
    streamPacerStore: workspaceStores.streamPacer,
    onUnauthorized: () => swallow(bundle.auth.handleUnauthorized()),
    onScheduleSidebarRefresh: () => sidebar.scheduleRefresh(),
    onReaderEvent: reader.handleReaderEvent,
    onWorkspaceChanged: reader.handleWorkspaceChanged,
    onSettingsChanged: params => {
      late.sharedSettings?.handleSettingsEvent(params);
      swallow(sidebar.syncSharedPreferences());
    },
    onThreadDeleted: clearDeleted,
    onThreadReverted: threadId => swallow(bundle.conversation.reloadThread(threadId)),
    onStreamActivity: (_atMs, method) => {
      if (method !== "remote/reconnected") observeStreamActivity();
    },
    onConnectionFluctuation: reason => superviseStreamLoss(reason, false),
    onDisconnected: (reason, params) => {
      if (params.serviceConnected === false) observeBackendAvailability(false);
      else superviseStreamLoss(reason, true);
      return true;
    },
    onReconnected: params => {
      if (typeof params.initial !== "boolean") {
        observeBackendAvailability(true);
        return true;
      }
      if (!observeStreamOpen()) return true;
      const source = stream;
      const generation = bundle.auth.getRequestSignal();
      void syncConnectionState(stream, { reason: "stream-open" })
        .then(applied => {
          if (!applied || generation.aborted || source !== stream) return;
          recoverOperations();
          if (!params.initial) recovery.invalidate();
          else recovery.flush();
        })
        .catch(() => {});
      return true;
    },
    onResyncThread: id => recovery.invalidate(id),
    onResyncAll: () => recovery.invalidate(),
    onNotice: showNotice,
  });
  late.events = eventsBridge;

  // 将协议层动作注册表与会话生命周期宿主钩子装配到真实控制器，确保探活、轮询与页面恢复全链路可执行。
  registerActions({
    loadSidebar: (_cursor?: string | null, opts?: { readonly fresh?: boolean; readonly resourcePriority?: string }) =>
      sidebar.loadSidebar({
        fresh: opts?.fresh === true,
        resourcePriority: opts?.resourcePriority === "background" ? "background" : "foreground",
      }),
    reloadThread: () => bundle.conversation.reloadThread(),
    selectThread: (id: string) => bundle.conversation.selectAndLoadThread(id),
    loadModels: async (force?: boolean) => {
      if (force) await bundle.composer.clearCaches();
    },
    refreshSkillCatalog: async () => {
      await bundle.composer.clearCaches();
    },
    receive: (event: unknown) => recovery.deliver(event as RuntimeServerEvent, eventsBridge.receive),
    reconnectChangedAuthorization: () => bundle.auth.handleAuthorizationChanged(),
    requireAuthentication: () => {
      swallow(bundle.auth.handleUnauthorized());
    },
    syncSharedSettings: (value?: unknown) => {
      if (value) swallow(sidebar.syncSharedPreferences());
    },
    renderApprovals: () => {},
    renderSidebar: () => {},
    scheduleMessages: () => {},
    updateComposer: () => {},
    resolvePending,
    retryConnectionRecovery: (opts?: Parameters<typeof retryConnectionRecovery>[0]) => retryConnectionRecovery(opts),
    shell: () => {},
    showWelcome: () => {
      workspaceStores.syncFromCoreState({ selectedThreadId: null });
    },
  });
  registerSessionLifecycleHooks({
    recoverWorkspace: refresh => {
      if (stream?.readyState !== EventSource.OPEN || !bundle.auth.getState().authenticated) return;
      recoverOperations();
      if (refresh) recovery.invalidate();
      else recovery.flush();
    },
    loadSessionInstances: () => instanceCatalog.refresh(true),
    handleInitialConnectionError: (error: unknown) => showNotice(error instanceof Error ? error.message : "无法连接服务，请检查网络后重试。", true),
    showConnectionRecovery: (error: unknown) => showNotice(error instanceof Error ? error.message : "网络已离线", true),
  });

  const connectionLifecycle = {
    probeConnectionRecovery,
    refreshConnectionFromIndicator,
    beginConnectionGrace,
    beginOfflineConnectionGrace,
    clearConnectionGrace,
    scheduleFastRecoveryProbe,
    startConnectionPoll,
    stopConnectionPoll,
    syncConnectionState,
    syncConnectionForActiveBackend,
    readIndicatorSnapshot: readConnectionIndicatorSnapshot,
  };

  return { transport, ...bundle, sidebar, reader, sharedSettings, instanceCatalog, eventsBridge, connectionLifecycle, recovery };
}

export type WorkspaceRuntimeControllers = ReturnType<typeof createRuntimeAssembly>;

/** 工作区运行时总装 Hook：统一管理鉴权、10 大控制器、全局快捷键/浮层仲裁与桌面原生桥接。 */
export function useWorkspaceRuntime(hostDeps: WorkspaceHostDeps = {}) {
  const hostDepsRef = useRef<WorkspaceHostDeps>(hostDeps);
  hostDepsRef.current = hostDeps;

  const platform = detectShellPlatform(hostDeps);
  const osPlatform = detectOsPlatform(hostDeps);
  const isDesktopClient = platform === "desktop";
  const isAndroidContainer = platform === "android";
  const isSessionWindow = hostDeps.isSessionWindow === true || (typeof document !== "undefined" && document.documentElement?.dataset?.sessionWindow === "true");

  const [pendingNativeProjectId, setPendingNativeProjectId] = useState<string | null>(null);
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateSnapshot | null>(null);
  const updateNoticeRef = useRef({ initialized: false, seq: 0 });
  const env = { platform, osPlatform, isDesktopClient, isAndroidContainer, isSessionWindow };
  const showNotice = useCallback((message: string, isError = false) => {
    if (!message) return;
    if (typeof hostDepsRef.current.onNotice === "function") hostDepsRef.current.onNotice(message, isError);
    else showToast(message, { variant: isError ? "error" : "info" });
  }, []);

  const controllersRef = useRef<WorkspaceRuntimeControllers | null>(null);
  if (!controllersRef.current) controllersRef.current = createRuntimeAssembly(hostDepsRef, showNotice, setPendingNativeProjectId);
  const controllers = controllersRef.current;
  const [authState, setAuthState] = useState<AuthControllerState>(() => controllers.auth.getState());
  const [indicatorSnapshot, setIndicatorSnapshot] = useState<ConnectionIndicatorSnapshot>(() => readConnectionIndicatorSnapshot());

  useEffect(() => {
    const unsubAuth = controllers.auth.subscribe(setAuthState);
    const unsubInstances = controllers.instanceCatalog.subscribe();
    let previousSettings = controllers.sharedSettings.getSnapshot();
    const unsubModels = controllers.sharedSettings.subscribe(change => {
      const snapshot = controllers.sharedSettings.getSnapshot();
      const sameScope = snapshot.scope && previousSettings.scope === snapshot.scope;
      const restarted = sameScope && previousSettings.epoch && snapshot.epoch && previousSettings.epoch !== snapshot.epoch;
      previousSettings = snapshot;
      if (change.instance && change.modelCatalogChanged !== false) {
        controllers.composer.invalidateModelCatalog(change.instanceId);
      } else if (restarted) {
        // 同一授权的服务换代只软失效，核对新目录期间保留可用菜单。
        controllers.composer.invalidateModelCatalog(null, false);
      }
    });
    const unsubIndicator = subscribeConnectionIndicator(setIndicatorSnapshot);
    setIndicatorSnapshot(readConnectionIndicatorSnapshot());
    // 仅将 protocol/core/state 的连接态变化单向投影至 useSessionStore（不覆盖 sidebar/instances），保证协议层与 React 视图单一真相源一致。
    const unsubCoreConnection = coreStateStore.subscribe((next: { readonly connected?: boolean; readonly transportConnected?: boolean | null }) => {
      workspaceStores.session.getState().syncFromCoreState({
        connected: Boolean(next?.connected),
        transportConnected: next?.transportConnected ?? null,
      });
    });
    // 同步协议层 syncConnectionState 写回的最新 /api/session 快照，修复冷启动/重连后 capabilities（如 fastMode）失步。
    const unsubSessionSnapshot = subscribeSessionSnapshot(latest => {
      controllers.auth.syncSessionSnapshot(latest);
    });
    const unsubSidebarMirror = workspaceStores.session.subscribe(state => {
      if (state.sidebar) setCoreSidebar(state.sidebar);
    });
    const stopTheme = workspaceStores.installThemeObserver();
    const stopChannelObserver = hasBrowserDom() ? installChannelConfigurationObserver() : () => {};
    const stopPageLifecycle = hasBrowserDom() ? installPageLifecycle() : () => {};
    const stopGuards = installWorkspaceInputGuards({
      onVisibilityChange: hidden => {
        setPageVisible(!hidden);
        if (!hidden) controllers.recovery.flush();
      },
    });
    const onAppearanceChanged = () => publishPreviewAppearanceSnapshot();
    if (typeof window !== "undefined") window.addEventListener("elves-appearance-changed", onAppearanceChanged);
    publishPreviewAppearanceSnapshot();
    postAndroidEvent("ready", hostDepsRef.current);
    void controllers.auth.bootstrap();
    return () => {
      if (typeof window !== "undefined") window.removeEventListener("elves-appearance-changed", onAppearanceChanged);
      unsubAuth();
      unsubInstances();
      unsubModels();
      controllers.instanceCatalog.reset();
      unsubIndicator();
      unsubCoreConnection();
      unsubSessionSnapshot();
      unsubSidebarMirror();
      stopPageLifecycle?.();
      stopChannelObserver?.();
      stopGuards();
      stopTheme();
      stopConnectionPoll();
      clearConnectionGrace({ render: false });
      stopClientUnreadBadgePolling(false);
      controllers.eventsBridge.stop();
      controllers.recovery.reset();
      controllers.sidebar.stopUnreadBadgePolling(false);
      useReaderStore.getState().disposeAllSessions();
    };
  }, [controllers]);

  // 订阅桌面自动更新桥与「添加文件夹」原生通知事件（仅异常弹 Toast，正常进度无弹窗）
  useEffect(() => {
    if (!isDesktopClient || isSessionWindow || typeof window === "undefined") return;
    let active = true;
    const ac = new AbortController();
    const applyUpdate = (raw: DesktopUpdateSnapshot | null | undefined, allowNotice: boolean) => {
      if (!active || !raw || typeof raw !== "object") return;
      setDesktopUpdate(raw);
      const rec = raw as DesktopUpdateSnapshot & { readonly noticeSeq?: number; readonly noticeMessage?: string; readonly noticeIsError?: boolean };
      const seq = Number(rec.noticeSeq) || 0;
      const isNew = !updateNoticeRef.current.initialized ? seq > 0 : seq > updateNoticeRef.current.seq;
      updateNoticeRef.current = { initialized: true, seq: Math.max(updateNoticeRef.current.seq, seq) };
      if (allowNotice && rec.noticeIsError === true && isNew && rec.noticeMessage) showNotice(rec.noticeMessage, true);
    };
    const updateBridge = readDesktopUpdateBridge();
    if (updateBridge?.getState) swallow(Promise.resolve(updateBridge.getState()).then(snap => applyUpdate(snap, false)));
    const unsubUpdate = updateBridge?.subscribe?.(snap => applyUpdate(snap, true));
    const onProject = () =>
      void consumeNativeProjectBridge(controllers.auth, controllers.sidebar, isSessionWindow, setPendingNativeProjectId).catch(err =>
        showNotice(err instanceof Error ? err.message : "无法打开所选文件夹", true),
      );
    const sig = { signal: ac.signal };
    window.addEventListener("elves:desktop-update", e => applyUpdate((e as CustomEvent<DesktopUpdateSnapshot>).detail, true), sig);
    window.addEventListener("elves:project-added", onProject, sig);
    window.addEventListener("focus", onProject, sig);
    return () => {
      active = false;
      unsubUpdate?.();
      ac.abort();
    };
  }, [controllers, isDesktopClient, isSessionWindow, showNotice]);

  const refreshInstances = controllers.instanceCatalog.refresh;
  const consumePendingNativeProject = useCallback(() => setPendingNativeProjectId(null), []);
  const refreshConnection = useCallback(() => Promise.resolve(refreshConnectionFromIndicator()).then(() => undefined), []);
  const connectionIndicator = useMemo<WorkspaceConnectionIndicatorState>(
    () => ({
      connected: indicatorSnapshot.connected,
      connecting: indicatorSnapshot.connecting,
      reconnecting: indicatorSnapshot.reconnecting,
      rttMs: indicatorSnapshot.rttMs,
      probing: indicatorSnapshot.probing,
      ...(indicatorSnapshot.channels ? { channels: indicatorSnapshot.channels } : {}),
      onProbe: refreshConnection,
    }),
    [indicatorSnapshot, refreshConnection],
  );

  const nativeActions = useMemo(() => {
    const run = async <T>(fn: () => MaybePromise<T>, fallback: string): Promise<T | undefined> => {
      try {
        return await fn();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : fallback, true);
        return undefined;
      }
    };
    const client = () => (isDesktopClient ? readDesktopClientBridge() : null);
    return {
      triggerDesktopUpdate: async () => {
        const next = await run(() => readDesktopUpdateBridge()?.triggerAction?.() ?? null, "更新操作失败，请稍后重试");
        if (next) setDesktopUpdate(next);
      },
      openThreadInWindow: async (tid: string) => (tid && client()?.open ? void (await run(() => client()!.open!(tid), "无法打开独立会话窗口")) : undefined),
      openPreviewInWindow: async (target: DesktopPreviewTarget) => {
        const openPreview = client()?.openPreview;
        if (!openPreview) return;
        publishPreviewAppearanceSnapshot();
        await run(() => openPreview(target), "无法打开文件预览窗口");
      },
      requestAddFolder: async () => {
        if (!isDesktopClient) return;
        const addProject = client()?.addProject;
        if (addProject) await run(() => addProject(), "无法打开文件夹选择器");
        else showNotice("请通过 Elves 顶部菜单「文件 → 添加文件夹」选择项目目录。", false);
      },
    };
  }, [isDesktopClient, showNotice]);

  const settingsRuntimeBridge = useMemo<SettingsRuntimeBridge>(() => {
    const deps = hostDepsRef.current;
    const plat = deps.platform;
    const clearCaches = async () => controllers.composer.clearCaches();
    return createNoopSettingsRuntimeBridge({
      request: (path, body, methodOrNull, signal, opts) => {
        const method = methodOrNull === "DELETE" ? "DELETE" : body === undefined ? "GET" : "POST";
        return controllers.transport.request(path, { method, body, signal, resourcePriority: opts?.resourcePriority });
      },
      appearance: { ...deps.appearance, ...(plat?.subscribeAndroidAmbientLight ? { subscribeAndroidAmbientLight: plat.subscribeAndroidAmbientLight } : {}) },
      sharedSettings: deps.sharedSettings ?? controllers.sharedSettings,
      readCache: deps.readCache,
      platform: {
        isDesktopClient,
        isAndroidContainer,
        isMobileViewport: () => !isDesktopClient && (isAndroidContainer || (typeof window !== "undefined" && window.innerWidth <= 760)),
        isConnected: () => authState.authenticated && isTransportConnected(),
        readOnly: () => authState.readOnly,
        authorizationScope: () => authState.authScope || "local",
        // 按 v0.1.3 基线还原（UIP-0265）：透传 /api/session 返回的原生 WSL 彩色企鹅 PNG（同时覆盖桌面矩阵表头与手机端卡片分组）。
        wslIcon:
          authState.wslIcon ??
          (typeof authState.sessionSnapshot?.wslIcon === "string" && authState.sessionSnapshot.wslIcon.trim() ? authState.sessionSnapshot.wslIcon : null) ??
          plat?.wslIcon ??
          null,
        capabilities: authState.capabilities,
        ...deps.pwa,
        ...(plat?.androidNotifications ? { androidNotifications: plat.androidNotifications } : {}),
        ...(plat?.androidDiagnostics ? { androidDiagnostics: plat.androidDiagnostics } : {}),
      },
      hostActions: {
        loadModels: async force => (force ? clearCaches() : undefined),
        refreshSkillCatalog: clearCaches,
        invalidateModelCatalog: async (_scope, options) => {
          controllers.composer.invalidateModelCatalog(options?.instanceId, options?.mode !== "soft");
        },
        syncInstanceCatalog: force => refreshInstances(Boolean(force)),
        renderSidebar: () => swallow(controllers.sidebar.loadSidebar({ fresh: true })),
        openExternalHelp: url => {
          const openExt = hostDepsRef.current.platform?.openExternalUrl ?? readDesktopClientBridge()?.openExternal;
          if (typeof openExt === "function") void openExt(url);
          else if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
        },
      },
    });
  }, [authState, controllers, isAndroidContainer, isDesktopClient, refreshInstances]);

  return {
    ...env,
    authState,
    desktopUpdate,
    connectionIndicator,
    refreshConnection,
    controllers,
    settingsRuntimeBridge,
    pendingNativeProjectId,
    consumePendingNativeProject,
    ...nativeActions,
    pickLocalInputs: pickDesktopLocalInputs,
    refreshInstances,
    showNotice,
  };
}

export type UseWorkspaceRuntimeResult = ReturnType<typeof useWorkspaceRuntime>;
