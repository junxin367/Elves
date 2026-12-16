import { showToast } from "@elves/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PrimaryFeedbackState } from "./PrimaryTunnelCard";
import {
  DEFAULT_FRP_CONFIG,
  DEFAULT_LIMITED_DEVICE_SESSION_HOURS,
  DEFAULT_REMOTE_ACCESS_SETTINGS,
  FAST_POLL_INTERVAL_MS,
  type FrpConfig,
  NORMAL_POLL_INTERVAL_MS,
  type PrimaryProvider,
  REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE,
  type RemoteAccessApiAdapter,
  type RemoteAccessCredentialsResponse,
  type RemoteAccessSettings,
  type RemoteAccessStatusResponse,
  frpPublicOrigin,
  isRemoteAccessPermissionError,
  isRemoteAccessPollingFast,
} from "./remoteAccessModel";

export interface UseRemoteAccessStateOptions {
  adapter: RemoteAccessApiAdapter;
  desktopAllowed: boolean;
  disablePolling: boolean;
}

export function formatRemoteActionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error || "操作失败");
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "AbortError");
}

/**
 * 远程会话配置页状态与动态轮询 Hook：
 * 管理服务端快照同步、草稿脏标记保护（防止后台轮询覆盖正在编辑的输入）、
 * 权限受阻态迁移以及 500ms / 5000ms 自适应轮询周期。
 */
export function useRemoteAccessState({ adapter, desktopAllowed, disablePolling }: UseRemoteAccessStateOptions) {
  const mountedRef = useRef(true);
  const hasValidStatusRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const refreshingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const pendingRefreshRef = useRef<{ manual?: boolean; initial?: boolean; force?: boolean } | null>(null);
  const pendingWaitersRef = useRef<Array<() => void>>([]);
  const settingsDirtyRef = useRef(false);
  const initializedPrimaryRef = useRef(false);
  const frpInitializedRef = useRef(false);
  const zrokInputDirtyRef = useRef(false);
  const loadedZrokSetupValueRef = useRef("");
  const fixedNameDirtyRef = useRef(false);
  const frpTokenDirtyRef = useRef(false);
  const loadedFrpTokenRef = useRef<string | undefined>(undefined);
  const ngrokTokenDirtyRef = useRef(false);
  const loadedNgrokTokenRef = useRef<string | null>(null);
  const ngrokTokenRevisionRef = useRef(0);
  const keyDirtyRef = useRef(false);
  const loadedKeyValueRef = useRef<string | null>(null);
  const loginLockRevisionRef = useRef(0);

  const [initialLoading, setInitialLoading] = useState<boolean>(desktopAllowed);
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const [permissionDenied, setPermissionDenied] = useState<boolean>(!desktopAllowed);
  const [permissionMessage, setPermissionMessage] = useState<string>(REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [activeAction, setActiveAction] = useState("");

  const [status, setStatus] = useState<RemoteAccessStatusResponse | null>(null);
  const [credentials, setCredentials] = useState<RemoteAccessCredentialsResponse | null>(null);
  const [loginLocked, setLoginLocked] = useState(false);

  const [settings, setSettings] = useState<RemoteAccessSettings>({ ...DEFAULT_REMOTE_ACCESS_SETTINGS });
  const [portText, setPortText] = useState<string>(String(DEFAULT_REMOTE_ACCESS_SETTINGS.port));
  const [expiryText, setExpiryText] = useState<string>(String(DEFAULT_LIMITED_DEVICE_SESSION_HOURS));

  const [keyValue, setKeyValue] = useState("");
  const [keyDirty, setKeyDirty] = useState(false);
  const [keyVisible, setKeyVisible] = useState(false);

  // 初始按产品规范对齐左侧首个 frp 标签；后端状态到达后由 adoptStatus 同步到运行主链路。
  const [editingPrimary, setEditingPrimary] = useState<PrimaryProvider>("frp");
  const [frpConfig, setFrpConfig] = useState<FrpConfig>({ ...DEFAULT_FRP_CONFIG });
  const [customPublicOrigin, setCustomPublicOrigin] = useState(false);
  const [frpToken, setFrpToken] = useState("");
  const [loadedFrpToken, setLoadedFrpToken] = useState<string | undefined>(undefined);
  const [frpTokenVisible, setFrpTokenVisible] = useState(false);
  const [primaryOperation, setPrimaryOperation] = useState<"test" | "apply" | null>(null);
  const [primaryFeedback, setPrimaryFeedback] = useState<PrimaryFeedbackState | null>(null);
  const [openingDirectory, setOpeningDirectory] = useState(false);

  const [zrokValue, setZrokValue] = useState("");
  const [fixedNameValue, setFixedNameValue] = useState("");

  const [ngrokToken, setNgrokToken] = useState("");
  const [loadedNgrokToken, setLoadedNgrokToken] = useState<string | null>(null);
  const [ngrokTokenConfigured, setNgrokTokenConfigured] = useState(false);
  const [ngrokTokenVisible, setNgrokTokenVisible] = useState(false);

  const updateLoadedFrpToken = useCallback((nextToken: string | undefined) => {
    loadedFrpTokenRef.current = nextToken;
    setLoadedFrpToken(nextToken);
  }, []);

  const updateLoadedNgrokToken = useCallback((nextToken: string | null) => {
    loadedNgrokTokenRef.current = nextToken;
    setLoadedNgrokToken(nextToken);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      pendingRefreshRef.current = null;
      const waiters = pendingWaitersRef.current.splice(0);
      for (const resolve of waiters) resolve();
      controller.abort();
      abortControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!desktopAllowed) {
      setPermissionDenied(true);
      setPermissionMessage(REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE);
      setInitialLoading(false);
    }
  }, [desktopAllowed]);

  const adoptStatus = useCallback((nextStatus: RemoteAccessStatusResponse | null, options: { fromRefresh?: boolean } = {}) => {
    // 写操作直接写回状态时推进单调序号，立刻作废在途旧轮询快照，杜绝旧快照回卷覆盖
    if (!options.fromRefresh) {
      requestSeqRef.current += 1;
    }
    setStatus(nextStatus);
    if (nextStatus?.status === "ok") {
      hasValidStatusRef.current = true;
    }
    if (!nextStatus) return;

    if (nextStatus.settings && !settingsDirtyRef.current) {
      const merged: RemoteAccessSettings = { ...DEFAULT_REMOTE_ACCESS_SETTINGS, ...nextStatus.settings };
      setSettings(merged);
      setPortText(String(merged.port || ""));
      if (merged.deviceSessionHours > 0) {
        setExpiryText(String(merged.deviceSessionHours));
      }
      if (!zrokInputDirtyRef.current && merged.zrokSetupValue !== loadedZrokSetupValueRef.current) {
        loadedZrokSetupValueRef.current = merged.zrokSetupValue;
        setZrokValue(merged.zrokSetupValue);
      }
    }

    if (nextStatus.primary) {
      if (!initializedPrimaryRef.current) {
        initializedPrimaryRef.current = true;
        setEditingPrimary(nextStatus.primary.provider === "frp" ? "frp" : "zrok");
      }
      if (!frpInitializedRef.current && nextStatus.primary.frp?.config) {
        frpInitializedRef.current = true;
        const incoming = nextStatus.primary.frp.config;
        setFrpConfig({ ...DEFAULT_FRP_CONFIG, ...incoming, httpsMode: "provider" });
        const savedOrigin = String(incoming.publicOrigin ?? "").trim();
        const automaticOrigin = frpPublicOrigin({ ...incoming, publicOrigin: "" });
        setCustomPublicOrigin(Boolean(savedOrigin) && savedOrigin !== automaticOrigin);
      }
    } else if (nextStatus.status === "ok" && !initializedPrimaryRef.current) {
      initializedPrimaryRef.current = true;
      setEditingPrimary("zrok");
    }

    if (!fixedNameDirtyRef.current && nextStatus.zrok?.fixedName) {
      setFixedNameValue(nextStatus.zrok.fixedName);
    }
  }, []);

  const refresh = useCallback(
    async (options: { manual?: boolean; initial?: boolean; polling?: boolean; force?: boolean } = {}) => {
      if (!desktopAllowed || !mountedRef.current) return;
      const isBackgroundPoll = Boolean(options.polling && !options.manual && !options.initial && !options.force);

      if (refreshingRef.current) {
        if (isBackgroundPoll) return;
        // 写后刷新或手动刷新遇到在途轮询时绝不静默丢弃：立即递增序号作废在途旧轮询快照，
        // 合并标记至 pendingRefreshRef 并等待最新一轮刷新完成。
        requestSeqRef.current += 1;
        pendingRefreshRef.current = {
          manual: Boolean(pendingRefreshRef.current?.manual || options.manual),
          initial: Boolean(pendingRefreshRef.current?.initial || options.initial),
          force: true,
        };
        await new Promise<void>(resolve => {
          pendingWaitersRef.current.push(resolve);
        });
        return;
      }

      refreshingRef.current = true;
      let currentOptions = options;
      try {
        while (mountedRef.current) {
          const seq = ++requestSeqRef.current;
          if (currentOptions.manual) setManualRefreshing(true);

          const signal = abortControllerRef.current?.signal;
          const lockRev = loginLockRevisionRef.current;
          const ngrokRev = ngrokTokenRevisionRef.current;

          try {
            let credentialsError: string | null = null;
            const saved = await adapter.getCredentials(signal);
            if (!mountedRef.current || seq !== requestSeqRef.current || lockRev !== loginLockRevisionRef.current) {
              // 若期间已有写操作或更新一轮刷新抢占，丢弃过期回包
            } else if (saved?.status === "ok") {
              setCredentials(saved);
              if (typeof saved.loginLocked === "boolean") setLoginLocked(saved.loginLocked);
              const savedKey = saved.key ?? "";
              if (!keyDirtyRef.current && loadedKeyValueRef.current !== savedKey) {
                loadedKeyValueRef.current = savedKey;
                setKeyValue(savedKey);
                setKeyVisible(false);
              }
              if (ngrokRev === ngrokTokenRevisionRef.current && typeof saved.ngrokTokenConfigured === "boolean") {
                setNgrokTokenConfigured(saved.ngrokTokenConfigured);
                const savedToken = saved.ngrokToken ?? "";
                if (!ngrokTokenDirtyRef.current && loadedNgrokTokenRef.current !== savedToken) {
                  updateLoadedNgrokToken(savedToken);
                  setNgrokToken(savedToken);
                  setNgrokTokenVisible(false);
                }
              }
              if (!frpTokenDirtyRef.current && saved.frpToken !== undefined && saved.frpToken !== loadedFrpTokenRef.current) {
                updateLoadedFrpToken(saved.frpToken);
                setFrpToken(saved.frpToken);
                setFrpTokenVisible(false);
              }
            } else {
              setCredentials(null);
              credentialsError = saved?.message || "无法读取远程会话凭据配置";
            }

            if (mountedRef.current && seq === requestSeqRef.current) {
              const result = await adapter.getStatus(signal);
              if (mountedRef.current && seq === requestSeqRef.current) {
                if (result?.status === "ok") {
                  adoptStatus(result, { fromRefresh: true });
                  if (ngrokRev === ngrokTokenRevisionRef.current && typeof result?.ngrok?.configured === "boolean") {
                    setNgrokTokenConfigured(result.ngrok.configured);
                  }
                  if (lockRev === loginLockRevisionRef.current && typeof result.loginLocked === "boolean") {
                    setLoginLocked(result.loginLocked);
                  }
                  if (credentialsError) {
                    setLoadError(credentialsError);
                    if (currentOptions.manual) showToast(credentialsError, { variant: "danger" });
                  } else {
                    setLoadError(null);
                  }
                } else {
                  // HTTP 200 返回非 ok（如 { status: "error", message }）绝不静默吞错：
                  // 首次未成功加载过状态时清空 status 进入整页错误态，已有有效快照时保留页面并弹出顶部错误横幅。
                  const errorMsg = result?.message || credentialsError || "本机服务未连接";
                  if (!hasValidStatusRef.current) {
                    adoptStatus(null, { fromRefresh: true });
                  }
                  setLoadError(errorMsg);
                  if (currentOptions.manual) showToast(errorMsg, { variant: "danger" });
                }
              }
            }
          } catch (error) {
            if (!mountedRef.current) break;
            if (!isAbortError(error) && seq === requestSeqRef.current) {
              if (isRemoteAccessPermissionError(error)) {
                setPermissionDenied(true);
                setPermissionMessage(error.message || REMOTE_ACCESS_DESKTOP_ONLY_MESSAGE);
                pendingRefreshRef.current = null;
                break;
              }
              const message = formatRemoteActionError(error);
              setLoadError(message);
              if (currentOptions.manual) showToast(message, { variant: "danger" });
            }
          } finally {
            if (mountedRef.current) {
              if (currentOptions.initial) setInitialLoading(false);
              if (currentOptions.manual) setManualRefreshing(false);
            }
          }

          const nextPending = pendingRefreshRef.current;
          pendingRefreshRef.current = null;
          if (!nextPending || !mountedRef.current) break;
          currentOptions = nextPending;
        }
      } finally {
        refreshingRef.current = false;
        const waiters = pendingWaitersRef.current.splice(0);
        for (const resolve of waiters) resolve();
      }
    },
    [adapter, adoptStatus, desktopAllowed, updateLoadedFrpToken, updateLoadedNgrokToken],
  );

  useEffect(() => {
    if (!desktopAllowed) return;
    void refresh({ initial: true });
  }, [desktopAllowed, refresh]);

  const fastPolling = isRemoteAccessPollingFast(busy, status);
  useEffect(() => {
    if (!desktopAllowed || permissionDenied || disablePolling || initialLoading) return;
    const intervalMs = fastPolling ? FAST_POLL_INTERVAL_MS : NORMAL_POLL_INTERVAL_MS;
    const timer = window.setInterval(() => {
      void refresh({ polling: true });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [desktopAllowed, permissionDenied, disablePolling, initialLoading, fastPolling, refresh]);

  return {
    refs: {
      mountedRef,
      abortControllerRef,
      settingsDirtyRef,
      initializedPrimaryRef,
      zrokInputDirtyRef,
      loadedZrokSetupValueRef,
      fixedNameDirtyRef,
      frpTokenDirtyRef,
      loadedFrpTokenRef,
      ngrokTokenDirtyRef,
      loadedNgrokTokenRef,
      ngrokTokenRevisionRef,
      keyDirtyRef,
      loadedKeyValueRef,
      loginLockRevisionRef,
    },
    initialLoading,
    manualRefreshing,
    permissionDenied,
    setPermissionDenied,
    permissionMessage,
    setPermissionMessage,
    loadError,
    busy,
    setBusy,
    activeAction,
    setActiveAction,
    status,
    credentials,
    setCredentials,
    loginLocked,
    setLoginLocked,
    settings,
    setSettings,
    portText,
    setPortText,
    expiryText,
    setExpiryText,
    keyValue,
    setKeyValue,
    keyDirty,
    setKeyDirty,
    keyVisible,
    setKeyVisible,
    editingPrimary,
    setEditingPrimary,
    frpConfig,
    setFrpConfig,
    customPublicOrigin,
    setCustomPublicOrigin,
    frpToken,
    setFrpToken,
    loadedFrpToken,
    updateLoadedFrpToken,
    frpTokenVisible,
    setFrpTokenVisible,
    primaryOperation,
    setPrimaryOperation,
    primaryFeedback,
    setPrimaryFeedback,
    openingDirectory,
    setOpeningDirectory,
    zrokValue,
    setZrokValue,
    fixedNameValue,
    setFixedNameValue,
    ngrokToken,
    setNgrokToken,
    loadedNgrokToken,
    updateLoadedNgrokToken,
    ngrokTokenConfigured,
    setNgrokTokenConfigured,
    ngrokTokenVisible,
    setNgrokTokenVisible,
    adoptStatus,
    refresh,
  };
}

export type RemoteAccessStateBundle = ReturnType<typeof useRemoteAccessState>;
