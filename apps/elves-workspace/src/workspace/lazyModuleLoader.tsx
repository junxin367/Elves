// 按 6072e9be6 恢复（LP-0408）：旧位置 assets/harness/core/lazy-page.js:1-228；
// 按需页面与延迟模块加载器：首次进入前经普通 GET 预检验证延迟模块依赖可达，
// 严格强制有限重试上限（3 次）避免持续向浏览器 ES Module Map 灌注失败条目，
// 并在加载中/失败态保留 Escape 与 Android elves-native-back 返回监听及「重试」「刷新页面」「返回」恢复 UI。

import { Button, showToast } from "@elves/ui";
import { Component, type ComponentType, type ErrorInfo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

export const MAX_DEFERRED_MODULE_RETRIES = 3;
export const DEFERRED_MODULE_RETRY_EXHAUSTED = "DEFERRED_MODULE_RETRY_EXHAUSTED";
export const DEFERRED_MODULE_RETRY_EXHAUSTED_MESSAGE = "页面模块多次加载失败，请刷新页面后重试。";
export const DEFERRED_MODULE_LOAD_FAILED_MESSAGE = "页面模块加载失败，请重试。";

const JS_MIME_PATTERN = /^(?:text|application)\/(?:x-)?javascript\b|^application\/ecmascript\b/i;

export interface DeferredModuleError extends Error {
  code?: string;
}

export interface DeferredModuleFetchResponseLike {
  readonly ok?: boolean;
  readonly redirected?: boolean;
  readonly status?: number;
  readonly type?: string;
  readonly url?: string;
  readonly headers?: { readonly get?: (name: string) => string | null };
  readonly arrayBuffer?: () => Promise<ArrayBuffer>;
}

export type DeferredModuleFetchLike = (input: string, init?: RequestInit) => Promise<DeferredModuleFetchResponseLike>;

export interface DeferredModuleLocationLike {
  readonly protocol?: string;
  readonly origin?: string;
  readonly href?: string;
}

export interface DeferredModuleRegistryOptions {
  readonly fetchImpl?: DeferredModuleFetchLike | null;
  readonly getLocation?: () => DeferredModuleLocationLike | null | undefined;
}

export interface LoadDeferredModuleOptions {
  readonly preloadDeps?: readonly string[];
}

export interface DeferredModuleErrorState {
  readonly exhausted: boolean;
  readonly message: string;
  readonly actionLabel: "刷新页面" | "重试";
}

export interface DeferredModuleLoaderRegistry {
  loadDeferredModule<T>(cacheKey: string, loadModule: (retryCount: number) => Promise<T>, options?: LoadDeferredModuleOptions): Promise<T>;
  peekDeferredModule<T>(cacheKey: string): T | undefined;
  getRetryCount(cacheKey: string): number;
  isRetryExhausted(cacheKey: string): boolean;
  resolveErrorState(cacheKey: string, error: unknown): DeferredModuleErrorState;
  reset(): void;
}

function defaultGetLocation(): DeferredModuleLocationLike | null {
  return typeof location === "object" && location !== null ? location : null;
}

function defaultGetFetch(): DeferredModuleFetchLike | null {
  return typeof fetch === "function" ? (fetch as unknown as DeferredModuleFetchLike) : null;
}

function canPrefetchInBrowser(fetchImpl: DeferredModuleFetchLike | null, loc: DeferredModuleLocationLike | null | undefined): boolean {
  return typeof fetchImpl === "function" && typeof loc === "object" && loc !== null && /^https?:$/i.test(String(loc.protocol || ""));
}

function isSameOriginUrl(url: string | undefined, loc: DeferredModuleLocationLike): boolean {
  if (!url) return true;
  try {
    return new URL(url, loc.href).origin === loc.origin;
  } catch {
    return false;
  }
}

export function createDeferredModuleLoaderRegistry(options: DeferredModuleRegistryOptions = {}): DeferredModuleLoaderRegistry {
  const moduleCache = new Map<string, unknown>();
  const moduleRetryCounts = new Map<string, number>();
  const inflightLoads = new Map<string, Promise<unknown>>();
  const reachableDepPaths = new Set<string>();

  const resolveFetch = () => (options.fetchImpl !== undefined ? options.fetchImpl : defaultGetFetch());
  const resolveLocation = () => (options.getLocation ? options.getLocation() : defaultGetLocation());

  async function ensureDepsReachable(preloadDeps: readonly string[] | undefined): Promise<void> {
    if (!Array.isArray(preloadDeps) || !preloadDeps.length) return;
    const fetchImpl = resolveFetch();
    const loc = resolveLocation();
    if (!canPrefetchInBrowser(fetchImpl, loc) || !fetchImpl || !loc) return;
    const pending = preloadDeps.filter(depPath => !reachableDepPaths.has(depPath));
    if (!pending.length) return;
    const results = await Promise.all(
      pending.map(async depPath => {
        let response: DeferredModuleFetchResponseLike;
        try {
          // 严禁跨源或登录门户 302 重定向伪装成脚本 200，避免后续 import() 永久污染 ES Module Map。（LP-0408 按 6072e9be6 恢复）
          response = await fetchImpl(depPath, { credentials: "same-origin", redirect: "error" });
        } catch {
          return { path: depPath, ok: false as const, reason: "网络未连接或请求被拦截" };
        }
        if (
          !response ||
          !response.ok ||
          response.redirected ||
          response.type === "opaque" ||
          response.type === "opaqueredirect" ||
          !isSameOriginUrl(response.url, loc)
        ) {
          return { path: depPath, ok: false as const, reason: `HTTP ${response?.status || "redirect"}` };
        }
        const getHeader = response.headers && typeof response.headers.get === "function" ? response.headers.get.bind(response.headers) : null;
        const contentType = String((getHeader ? getHeader("content-type") : "") || "").trim();
        if (!JS_MIME_PATTERN.test(contentType)) {
          return { path: depPath, ok: false as const, reason: "响应类型非 JavaScript" };
        }
        // 消费完响应体，确保 SW / HTTP 缓存完整提交后再交给原生 ESM loader 读取。（LP-0408 按 6072e9be6 恢复）
        if (typeof response.arrayBuffer === "function") {
          try {
            await response.arrayBuffer();
          } catch {
            return { path: depPath, ok: false as const, reason: "读取中断" };
          }
        }
        reachableDepPaths.add(depPath);
        return { path: depPath, ok: true as const };
      }),
    );
    const failed = results.find(item => !item.ok);
    if (failed && !failed.ok) {
      throw new Error(`页面模块暂不可用（${failed.reason}），请检查网络后重试。`);
    }
  }

  function loadDeferredModule<T>(cacheKey: string, loadModule: (retryCount: number) => Promise<T>, loadOptions: LoadDeferredModuleOptions = {}): Promise<T> {
    const preloadDeps = loadOptions.preloadDeps ?? [];
    if (moduleCache.has(cacheKey)) {
      return Promise.resolve(moduleCache.get(cacheKey) as T);
    }
    const existing = inflightLoads.get(cacheKey);
    if (existing) {
      return existing as Promise<T>;
    }
    const retryCount = moduleRetryCounts.get(cacheKey) || 0;
    // 严格强制有限重试上限，防止反复关闭重开或点击持续向 Module Map 灌注 ?retry=4,5,6... 条目。（LP-0408 按 6072e9be6 恢复）
    if (retryCount >= MAX_DEFERRED_MODULE_RETRIES) {
      const error: DeferredModuleError = new Error(DEFERRED_MODULE_RETRY_EXHAUSTED_MESSAGE);
      error.code = DEFERRED_MODULE_RETRY_EXHAUSTED;
      return Promise.reject(error);
    }
    const request = (async () => {
      await ensureDepsReachable(preloadDeps);
      try {
        const mod = await loadModule(retryCount);
        moduleCache.set(cacheKey, mod);
        moduleRetryCounts.delete(cacheKey);
        return mod;
      } catch (error) {
        // 仅在真正触碰 import() 且失败时递增 retry 计数，同时清除已标可达缓存以防陈旧。（LP-0408 按 6072e9be6 恢复）
        for (const depPath of preloadDeps) reachableDepPaths.delete(depPath);
        // 按 6072e9be6 恢复（LP-0409）：动态 chunk 未显式传 preloadDeps 时，对同源失败模块 URL 补做一次 fetch 预检分类（断网 / HTTP 状态 / 非 JS MIME）。
        if (preloadDeps.length === 0) {
          const rawMsg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
          const urlMatch = rawMsg.match(/https?:\/\/[^\s'"]+/i);
          const loc = resolveLocation();
          const failedUrl = urlMatch?.[0] ?? "";
          if (failedUrl && loc && isSameOriginUrl(failedUrl, loc)) {
            reachableDepPaths.delete(failedUrl);
            await ensureDepsReachable([failedUrl]);
          }
        }
        moduleRetryCounts.set(cacheKey, retryCount + 1);
        throw error;
      }
    })().finally(() => {
      if (inflightLoads.get(cacheKey) === request) {
        inflightLoads.delete(cacheKey);
      }
    });
    inflightLoads.set(cacheKey, request);
    return request;
  }

  function peekDeferredModule<T>(cacheKey: string): T | undefined {
    return moduleCache.has(cacheKey) ? (moduleCache.get(cacheKey) as T) : undefined;
  }

  function getRetryCount(cacheKey: string): number {
    return moduleRetryCounts.get(cacheKey) || 0;
  }

  function isRetryExhausted(cacheKey: string): boolean {
    return getRetryCount(cacheKey) >= MAX_DEFERRED_MODULE_RETRIES;
  }

  function resolveErrorState(cacheKey: string, error: unknown): DeferredModuleErrorState {
    const errObj = error as { readonly code?: unknown; readonly message?: unknown } | null | undefined;
    const exhausted = getRetryCount(cacheKey) >= MAX_DEFERRED_MODULE_RETRIES || errObj?.code === DEFERRED_MODULE_RETRY_EXHAUSTED;
    const rawMessage = typeof errObj?.message === "string" ? errObj.message.trim() : "";
    const message = exhausted ? DEFERRED_MODULE_RETRY_EXHAUSTED_MESSAGE : rawMessage || DEFERRED_MODULE_LOAD_FAILED_MESSAGE;
    return {
      exhausted,
      message,
      actionLabel: exhausted ? "刷新页面" : "重试",
    };
  }

  function reset(): void {
    moduleCache.clear();
    moduleRetryCounts.clear();
    inflightLoads.clear();
    reachableDepPaths.clear();
  }

  return {
    loadDeferredModule,
    peekDeferredModule,
    getRetryCount,
    isRetryExhausted,
    resolveErrorState,
    reset,
  };
}

const defaultRegistry = createDeferredModuleLoaderRegistry();

export function loadDeferredModule<T>(cacheKey: string, loadModule: (retryCount: number) => Promise<T>, options: LoadDeferredModuleOptions = {}): Promise<T> {
  return defaultRegistry.loadDeferredModule(cacheKey, loadModule, options);
}

export function peekDeferredModule<T>(cacheKey: string): T | undefined {
  return defaultRegistry.peekDeferredModule<T>(cacheKey);
}

export function getDeferredModuleRetryCount(cacheKey: string): number {
  return defaultRegistry.getRetryCount(cacheKey);
}

export function isDeferredModuleRetryExhausted(cacheKey: string): boolean {
  return defaultRegistry.isRetryExhausted(cacheKey);
}

export function resolveDeferredModuleErrorState(cacheKey: string, error: unknown): DeferredModuleErrorState {
  return defaultRegistry.resolveErrorState(cacheKey, error);
}

export function resetDeferredModuleLoader(): void {
  defaultRegistry.reset();
}

export interface PendingBackEventLike {
  readonly defaultPrevented?: boolean;
  readonly key?: string;
  preventDefault(): void;
  stopImmediatePropagation?: () => void;
}

// 按 6072e9be6 恢复（LP-0408）：旧位置 assets/harness/core/lazy-page.js:119-128；
// 模块加载中与失败态期间在 window capture 阶段拦截 Escape 与 Android elves-native-back，待真实页面挂载完成后立即放行。
export function createPendingBackListener({
  isBlocked,
  onBack,
  requiredKey = null,
}: {
  readonly isBlocked: () => boolean;
  readonly onBack?: (() => void) | null;
  readonly requiredKey?: string | null;
}): (event: PendingBackEventLike) => void {
  return event => {
    if (isBlocked() || event.defaultPrevented) return;
    if (requiredKey !== null && event.key !== requiredKey) return;
    if (typeof onBack !== "function") return;
    event.preventDefault();
    if (typeof event.stopImmediatePropagation === "function") {
      event.stopImmediatePropagation();
    }
    onBack();
  };
}

interface DeferredRenderErrorBoundaryProps {
  readonly resetKey: number;
  readonly onError: (error: Error) => void;
  readonly children: ReactNode;
}

interface DeferredRenderErrorBoundaryState {
  readonly hasError: boolean;
}

class DeferredRenderErrorBoundary extends Component<DeferredRenderErrorBoundaryProps, DeferredRenderErrorBoundaryState> {
  constructor(props: DeferredRenderErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): DeferredRenderErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: DeferredRenderErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  override componentDidCatch(error: Error, _info: ErrorInfo): void {
    this.props.onError(error);
  }

  override render(): ReactNode {
    if (this.state.hasError) return null;
    return this.props.children;
  }
}

export interface DeferredPageHostProps<TModule> {
  readonly cacheKey: string;
  readonly loadModule: (retryCount: number) => Promise<TModule>;
  readonly preloadDeps?: readonly string[];
  readonly renderModule: (mod: TModule) => ReactNode;
  readonly loadingFallback?: ReactNode;
  readonly loadingText?: string;
  readonly onBack?: () => void;
  readonly onErrorNotice?: (message: string) => void;
  readonly reloadPage?: () => void;
  readonly registry?: DeferredModuleLoaderRegistry;
}

interface DeferredPageLoadState<TModule> {
  readonly status: "loading" | "loaded" | "error";
  readonly module: TModule | null;
  readonly errorState: DeferredModuleErrorState | null;
  readonly renderAttempt: number;
}

/**
 * 延迟页面模块宿主（LP-0408 按 6072e9be6 core/lazy-page.js:130-228 恢复）：
 * - 命中模块缓存时同步直渲染（零加载骨架闪现）；
 * - 未命中缓存时经 loadDeferredModule 执行预检与有限 3 次重试上限加载，加载期与失败态均在捕获阶段监听 Escape 与 elves-native-back；
 * - 失败时渲染 role="alert" 恢复视图（「重试」或达上限后「刷新页面」调用 location.reload()，存在 onBack 时提供「返回」）并弹出错误 Toast。
 */
export function DeferredPageHost<TModule>({
  cacheKey,
  loadModule,
  preloadDeps,
  renderModule,
  loadingFallback,
  loadingText = "正在加载…",
  onBack,
  onErrorNotice,
  reloadPage,
  registry = defaultRegistry,
}: DeferredPageHostProps<TModule>) {
  const [state, setState] = useState<DeferredPageLoadState<TModule>>(() => {
    const cached = registry.peekDeferredModule<TModule>(cacheKey);
    if (cached !== undefined) {
      return { status: "loaded", module: cached, errorState: null, renderAttempt: 0 };
    }
    return { status: "loading", module: null, errorState: null, renderAttempt: 0 };
  });

  const disposedRef = useRef(false);
  const mountedReadyRef = useRef(state.status === "loaded");
  const attemptRef = useRef(0);
  const loadModuleRef = useRef(loadModule);
  loadModuleRef.current = loadModule;
  const preloadDepsRef = useRef(preloadDeps);
  preloadDepsRef.current = preloadDeps;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onErrorNoticeRef = useRef(onErrorNotice);
  onErrorNoticeRef.current = onErrorNotice;

  const notifyError = useCallback((message: string) => {
    if (typeof onErrorNoticeRef.current === "function") {
      onErrorNoticeRef.current(message);
    } else {
      showToast(message, { variant: "danger" });
    }
  }, []);

  const startLoad = useCallback(() => {
    if (disposedRef.current) return;
    const cached = registry.peekDeferredModule<TModule>(cacheKey);
    if (cached !== undefined) {
      setState(prev => ({ status: "loaded", module: cached, errorState: null, renderAttempt: prev.renderAttempt + 1 }));
      return;
    }
    const currentAttempt = ++attemptRef.current;
    mountedReadyRef.current = false;
    setState(prev => ({ status: "loading", module: null, errorState: null, renderAttempt: prev.renderAttempt + 1 }));
    void registry
      .loadDeferredModule<TModule>(cacheKey, retryCount => loadModuleRef.current(retryCount), {
        preloadDeps: preloadDepsRef.current,
      })
      .then(mod => {
        if (disposedRef.current || currentAttempt !== attemptRef.current) return;
        setState(prev => ({ status: "loaded", module: mod, errorState: null, renderAttempt: prev.renderAttempt + 1 }));
      })
      .catch(error => {
        if (disposedRef.current || currentAttempt !== attemptRef.current) return;
        const errorState = registry.resolveErrorState(cacheKey, error);
        mountedReadyRef.current = false;
        setState(prev => ({ status: "error", module: null, errorState, renderAttempt: prev.renderAttempt + 1 }));
        notifyError(errorState.message);
      });
  }, [cacheKey, notifyError, registry]);

  useEffect(() => {
    disposedRef.current = false;
    const cached = registry.peekDeferredModule<TModule>(cacheKey);
    if (cached !== undefined) {
      setState(prev =>
        prev.status === "loaded" && prev.module === cached
          ? prev
          : { status: "loaded", module: cached, errorState: null, renderAttempt: prev.renderAttempt + 1 },
      );
    } else {
      startLoad();
    }
    return () => {
      disposedRef.current = true;
      attemptRef.current += 1;
    };
  }, [cacheKey, registry, startLoad]);

  // 仅在真实页面同步挂载成功后再解绑临时返回监听，避免首屏渲染抛错进入错误视图后丢失 Esc/系统返回键退出能力。（LP-0408 按 6072e9be6 恢复）
  useEffect(() => {
    if (state.status === "loaded" && state.module !== null) {
      mountedReadyRef.current = true;
    } else {
      mountedReadyRef.current = false;
    }
  }, [state.module, state.status]);

  const needPendingBackListeners = state.status !== "loaded" && typeof onBack === "function";
  useEffect(() => {
    if (!needPendingBackListeners || typeof window === "undefined") return;
    const isBlocked = () => disposedRef.current || mountedReadyRef.current;
    const triggerBack = () => {
      if (typeof onBackRef.current === "function") {
        onBackRef.current();
      }
    };
    const keyListener = createPendingBackListener({ isBlocked, onBack: triggerBack, requiredKey: "Escape" });
    const nativeBackListener = createPendingBackListener({ isBlocked, onBack: triggerBack });
    const domKeyListener = (event: KeyboardEvent) => keyListener(event);
    const domNativeBackListener = (event: Event) => nativeBackListener(event);
    window.addEventListener("keydown", domKeyListener, true);
    window.addEventListener("elves-native-back", domNativeBackListener, true);
    return () => {
      window.removeEventListener("keydown", domKeyListener, true);
      window.removeEventListener("elves-native-back", domNativeBackListener, true);
    };
  }, [needPendingBackListeners]);

  const handleRenderError = useCallback(
    (error: Error) => {
      if (disposedRef.current) return;
      mountedReadyRef.current = false;
      const errorState = registry.resolveErrorState(cacheKey, error);
      setState(prev => ({ status: "error", module: null, errorState, renderAttempt: prev.renderAttempt + 1 }));
      notifyError(errorState.message);
    },
    [cacheKey, notifyError, registry],
  );

  if (state.status === "loaded" && state.module !== null) {
    return (
      <DeferredRenderErrorBoundary resetKey={state.renderAttempt} onError={handleRenderError}>
        {renderModule(state.module)}
      </DeferredRenderErrorBoundary>
    );
  }

  if (state.status === "error" && state.errorState) {
    const { exhausted, message, actionLabel } = state.errorState;
    return (
      <div
        className="initial-loading flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        role="alert"
        data-slot="deferred-module-error"
        data-exhausted={exhausted ? "true" : "false"}
      >
        <p className="m-0 text-sm text-fg-secondary">{message}</p>
        <div className="dialog-actions flex items-center justify-center gap-2">
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => {
              if (exhausted) {
                if (typeof reloadPage === "function") {
                  reloadPage();
                } else if (typeof location !== "undefined" && typeof location.reload === "function") {
                  location.reload();
                }
                return;
              }
              startLoad();
            }}
          >
            {actionLabel}
          </Button>
          {typeof onBack === "function" ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                onBack();
              }}
            >
              返回
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  if (loadingFallback !== undefined) {
    return <>{loadingFallback}</>;
  }
  return (
    <div className="initial-loading flex flex-1 items-center justify-center p-6 text-sm text-muted" role="status" aria-live="polite">
      {loadingText}
    </div>
  );
}

/**
 * 为 Island 注册表创建带有限重试、错误恢复 UI 与加载期返回监听的延迟组件，替代裸 React.lazy。（LP-0408 按 6072e9be6 恢复）
 */
export function createDeferredLazyComponent<TProps extends object, TModule>({
  cacheKey,
  loadModule,
  pickComponent,
  preloadDeps,
  loadingFallback,
  loadingText,
}: {
  readonly cacheKey: string;
  readonly loadModule: (retryCount: number) => Promise<TModule>;
  readonly pickComponent: (mod: TModule) => ComponentType<TProps>;
  readonly preloadDeps?: readonly string[];
  readonly loadingFallback?: ReactNode;
  readonly loadingText?: string;
}): ComponentType<TProps> {
  function DeferredLazyComponent(props: TProps) {
    const maybeOnBack = (props as { readonly onBack?: unknown }).onBack;
    const onBack = typeof maybeOnBack === "function" ? (maybeOnBack as () => void) : undefined;
    return (
      <DeferredPageHost
        cacheKey={cacheKey}
        loadModule={loadModule}
        preloadDeps={preloadDeps}
        loadingFallback={loadingFallback}
        loadingText={loadingText}
        onBack={onBack}
        renderModule={mod => {
          const Resolved = pickComponent(mod);
          return <Resolved {...props} />;
        }}
      />
    );
  }
  DeferredLazyComponent.displayName = `DeferredLazy(${cacheKey})`;
  return DeferredLazyComponent;
}
