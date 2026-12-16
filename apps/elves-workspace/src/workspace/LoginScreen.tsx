import { ActionInput, ActionInputButton, Button, ConfirmDialog, Icon, Spinner, StateBlock, StateStage, cn } from "@elves/ui";
import { type ClipboardEvent, type FormEvent, type ReactNode, type RefObject, Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import type { SettingsRuntimeBridge } from "../pages/settings/runtimeBridge";
import { ACCESS_KEY_PATTERN, type AuthControllerState } from "./runtime/authController";
import { SettingsStage, useSettingsStageTransition } from "./shell/SettingsStage";

const LazySettingsPage = lazy(() => import("../pages/settings/index").then(mod => ({ default: mod.SettingsPage })));
const LOGIN_LOCKED_POLL_MS = 5_000;
const LOCKED_MESSAGE = "访问密钥连续输错超过3次，登录已锁定。请在本机客户端的远程会话页重新生成并保存密钥后再登录。";

export interface LoginScreenProps {
  readonly authState: AuthControllerState;
  /** 是否为 Elves 桌面本机客户端（为 true 时绝不展示远程地址或访问密钥输入框） */
  readonly isDesktopClient: boolean;
  readonly isAndroidContainer?: boolean;
  readonly settingsRuntimeBridge?: SettingsRuntimeBridge;
  readonly onSubmitAccessKey: (key: string) => Promise<unknown>;
  readonly onCheckLoginStatus: () => Promise<unknown>;
  readonly onRetryNative: () => Promise<unknown>;
  readonly onRetryConnection: () => Promise<unknown>;
  readonly onLogout?: () => Promise<unknown>;
  readonly className?: string;
}

function resolveSubmitLabel(isLocked: boolean, isAuthenticating: boolean, isChecking: boolean, authenticated: boolean): string {
  if (isLocked) return "登录已锁定";
  if (isAuthenticating) return authenticated ? "正在打开…" : "连接中…";
  if (isChecking) return "正在检查…";
  return authenticated ? "重新加载会话" : "连接";
}

function LoginCard({ description, children }: { readonly description?: string; readonly children: ReactNode }) {
  return (
    <main className="flex w-full max-w-[400px] flex-col gap-5 rounded-[14px] border border-line bg-side/70 p-6 shadow-sm">
      <header className="flex flex-col gap-2">
        <div className="flex items-center gap-3">
          {/* 产品规范：Harness 登录页固定使用深色主版 SVG（不随浅/深主题切换），预设 40×40 防止布局偏移 */}
          <img src="/icons/elves-logo.svg" alt="" width={40} height={40} className="h-10 w-10 shrink-0 rounded-[10px] select-none" />
          <h1 className="m-0 text-[2rem] max-[520px]:text-[1.75rem] font-semibold leading-[1.3] tracking-[-0.01em] text-fg">Elves</h1>
        </div>
        {description ? <p className="m-0 text-[length:var(--font-size,14px)] leading-[1.5] text-muted">{description}</p> : null}
      </header>
      {children}
    </main>
  );
}

/** 登录页离线设置的手机覆盖层判定：与基线 dialog.js:557 同口径（Android 容器，或 <=760px / 粗指针无悬停），媒体变化时同步。 */
const LOGIN_SETTINGS_MOBILE_MEDIA = "(max-width: 760px), (hover: none) and (pointer: coarse)";

function useLoginSettingsMobileOverlay(isAndroidContainer: boolean): boolean {
  const [mediaMatches, setMediaMatches] = useState(() => typeof window !== "undefined" && window.matchMedia?.(LOGIN_SETTINGS_MOBILE_MEDIA)?.matches === true);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const media = window.matchMedia?.(LOGIN_SETTINGS_MOBILE_MEDIA);
    if (!media) return;
    const sync = () => setMediaMatches(media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);
  return isAndroidContainer || mediaMatches;
}

/**
 * 登录页离线设置开关与手机滑入 / 滑出过渡（对齐基线 login.js:494-535）：
 * 用户要求手机端进入设置 220ms 滑入期间登录页保持可见（inert），滑入结束后再隐藏；返回滑出开始时立即恢复登录页可见，避免露出空白。
 */
function useLoginOfflineSettings(isAndroidContainer: boolean, settingsBtnRef: RefObject<HTMLButtonElement | null>) {
  const [open, setOpen] = useState(false);
  const mobile = useLoginSettingsMobileOverlay(isAndroidContainer);
  const stage = useSettingsStageTransition();
  const { beginEnter, settle } = stage;
  const openSettings = useCallback(() => {
    setOpen(true);
    if (mobile) beginEnter();
    else settle();
  }, [beginEnter, mobile, settle]);
  const closeSettings = useCallback(() => {
    setOpen(false);
    settle();
    queueMicrotask(() => settingsBtnRef.current?.focus({ preventScroll: true }));
  }, [settingsBtnRef, settle]);
  return { open, mobile, stage, openSettings, closeSettings, loginHidden: open && stage.transition === null };
}

/**
 * Elves 登录与连接恢复根视图：
 * - 桌面本机端（isDesktopClient）严格禁止展示远程访问密钥或远程地址表单，仅在初始化/恢复失败时展示具体原因与「重试」；
 * - 网页 / PWA / Android 未授权时展示访问密钥输入、锁定态轮询与离线「设置」（SettingsPage fromLogin={true}），返回保留原表单状态。
 */
export function LoginScreen({
  authState,
  isDesktopClient,
  isAndroidContainer = false,
  settingsRuntimeBridge,
  onSubmitAccessKey,
  onCheckLoginStatus,
  onRetryNative,
  onRetryConnection,
  onLogout,
  className,
}: LoginScreenProps) {
  const [accessKey, setAccessKey] = useState("");
  const [keyVisible, setKeyVisible] = useState(false);
  const [fieldError, setFieldError] = useState("");
  const [busyAction, setBusyAction] = useState<"retry" | "logout" | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);

  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const offlineSettings = useLoginOfflineSettings(isAndroidContainer, settingsBtnRef);
  const settingsOpen = offlineSettings.open;

  const isNative = isDesktopClient || authState.mode === "native";
  const isLocked = !isNative && (authState.loginLocked || authState.phase === "locked");
  const isAuthenticating = authState.phase === "authenticating";
  const isChecking = authState.phase === "idle" || authState.phase === "checking" || authState.phase === "recovering";
  const isRemoteReconnect = !isNative && authState.phase === "connection_error" && authState.authenticated;

  useEffect(() => {
    if (typeof window === "undefined" || !window.location?.hash) return;
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (params.has("pair") || params.has("key")) {
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch {}
    }
  }, []);

  useEffect(() => {
    if (isNative || isRemoteReconnect || settingsOpen || isLocked || typeof window === "undefined") return;
    if (window.matchMedia?.("(min-width: 761px) and (hover: hover) and (pointer: fine)")?.matches) {
      keyInputRef.current?.focus({ preventScroll: true });
    }
  }, [isLocked, isNative, isRemoteReconnect, settingsOpen]);

  useEffect(() => {
    if (isNative || !isLocked || authState.authenticated || typeof document === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const poll = () => {
      if (!cancelled && !document.hidden) void onCheckLoginStatus().finally(schedule);
    };
    const schedule = () => {
      if (!cancelled && !document.hidden) timer = setTimeout(poll, LOGIN_LOCKED_POLL_MS);
    };
    const onVis = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      poll();
    };
    schedule();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [authState.authenticated, isLocked, isNative, onCheckLoginStatus]);

  const handleKeyPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (isAuthenticating || isLocked || authState.authenticated) return;
    const pasted = event.clipboardData?.getData("text")?.trim() ?? "";
    if (!pasted) return;
    event.preventDefault();
    if (/[\r\n]/.test(pasted)) {
      setFieldError("访问密钥错误，请重试。");
      return;
    }
    setAccessKey(pasted);
    setFieldError("");
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isAuthenticating || isChecking || isLocked) return;
    const trimmed = accessKey.trim();
    if (!authState.authenticated && !ACCESS_KEY_PATTERN.test(trimmed)) {
      setFieldError("访问密钥需为 8–256 个非空格 ASCII 字符。");
      keyInputRef.current?.focus();
      return;
    }
    setFieldError("");
    setKeyVisible(false);
    try {
      await onSubmitAccessKey(trimmed);
      setAccessKey("");
    } catch {
      queueMicrotask(() => {
        keyInputRef.current?.focus({ preventScroll: true });
        keyInputRef.current?.select();
      });
    }
  };

  const runBusy = async (kind: "retry" | "logout", fn: () => Promise<unknown>) => {
    if (busyAction !== null) return;
    setBusyAction(kind);
    await fn().finally(() => setBusyAction(null));
  };

  // 桌面本机客户端：严禁显示远程登录页；仅展示本机连接中或初始化失败与「重试」按钮
  if (isNative) {
    const busy = isChecking || busyAction === "retry";
    const errText = authState.errorMessage || (authState.phase === "connection_error" ? "无法连接本机工作区服务，请重试。" : "");
    return (
      <div
        data-slot="elves-native-init-screen"
        className={cn("flex h-full min-h-screen w-full items-center justify-center bg-[var(--bg)] px-4 py-8 text-[var(--text)]", className)}
      >
        <LoginCard>
          {busy && !errText ? (
            <div role="status" className="flex items-center gap-2.5 text-[length:var(--font-size,14px)] text-muted">
              <Spinner size={16} />
              <span>{authState.phase === "recovering" ? "正在恢复本机会话…" : "正在连接本机工作区…"}</span>
            </div>
          ) : (
            <p role="alert" className="m-0 text-[length:var(--font-size,14px)] leading-[1.55] text-danger-text">
              {errText || "本机工作区初始化未完成，请重试。"}
            </p>
          )}
          {!busy || errText ? (
            <Button variant="primary" size="lg" loading={busy} onClick={() => void runBusy("retry", onRetryNative)} className="w-full">
              {busy ? "正在重试…" : "重试"}
            </Button>
          ) : null}
          <p className="m-0 text-[length:var(--control-font-size-sm,12px)] text-muted">Elves 独立客户端无需输入访问密钥。</p>
        </LoginCard>
      </div>
    );
  }

  const effectiveError = isLocked ? LOCKED_MESSAGE : fieldError || authState.errorMessage;
  const submitLabel = resolveSubmitLabel(isLocked, isAuthenticating, isChecking, authState.authenticated);

  return (
    <div data-slot="elves-login-root" className={cn("relative flex h-full min-h-screen w-full bg-[var(--bg)] text-[var(--text)]", className)}>
      <div
        hidden={offlineSettings.loginHidden}
        inert={settingsOpen ? true : undefined}
        aria-hidden={settingsOpen ? "true" : undefined}
        className={cn("flex min-h-full w-full items-center justify-center px-4 py-8", offlineSettings.loginHidden ? "hidden" : "flex")}
      >
        {isRemoteReconnect ? (
          <LoginCard description="当前无法连接远程服务。">
            <p role="alert" className="m-0 text-[length:var(--font-size,14px)] leading-[1.55] text-danger-text">
              {authState.errorMessage || "无法连接服务，请检查网络和远程访问地址后重试。"}
            </p>
            <div className="flex flex-col gap-2.5">
              <Button variant="primary" size="lg" loading={busyAction === "retry"} onClick={() => void runBusy("retry", onRetryConnection)} className="w-full">
                {busyAction === "retry" ? "正在重试…" : "重新连接"}
              </Button>
              {onLogout ? (
                <Button variant="secondary" size="lg" disabled={busyAction !== null} onClick={() => setLogoutConfirmOpen(true)} className="w-full">
                  退出
                </Button>
              ) : null}
            </div>
            <p role="status" className="m-0 text-[length:var(--control-font-size-sm,12px)] text-muted">
              设备授权仍保留，恢复连接后会继续打开会话。
            </p>
          </LoginCard>
        ) : (
          <LoginCard description="输入访问密钥，继续使用你的会话。">
            <form noValidate aria-busy={isAuthenticating || isChecking} onSubmit={e => void handleSubmit(e)} className="flex flex-col gap-3">
              <label htmlFor="elves-access-key" className="text-[length:var(--control-font-size-md,13px)] font-medium text-fg">
                访问密钥
              </label>
              <ActionInput
                ref={keyInputRef}
                id="elves-access-key"
                size="lg"
                type={keyVisible ? "text" : "password"}
                placeholder={authState.authenticated ? "密钥已验证" : "粘贴或输入访问密钥"}
                value={accessKey}
                readOnly={isAuthenticating}
                disabled={authState.authenticated || isLocked}
                invalid={!isLocked && Boolean(fieldError || authState.errorMessage)}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                aria-describedby="elves-login-hint"
                onChange={e => {
                  setAccessKey(e.target.value);
                  setFieldError("");
                }}
                onBlur={() => setAccessKey(prev => prev.trim())}
                onPaste={handleKeyPaste}
                onKeyDown={e => {
                  if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
                }}
                actions={
                  <ActionInputButton
                    label={keyVisible ? "隐藏密钥" : "显示密钥"}
                    aria-controls="elves-access-key"
                    disabled={isAuthenticating || authState.authenticated || isLocked || !accessKey}
                    onClick={() => {
                      setKeyVisible(prev => !prev);
                      keyInputRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    {/* 对齐 6072e9be6 features.css:353：登录页密钥显隐按钮图标固定 20×20px。 */}
                    <Icon name={keyVisible ? "eyeOff" : "eye"} size={20} />
                  </ActionInputButton>
                }
              />
              <p
                id="elves-login-hint"
                aria-live="polite"
                aria-atomic="true"
                hidden={!effectiveError}
                className={cn("m-0 text-[length:var(--control-font-size-sm,12px)] leading-[1.5]", effectiveError ? "text-danger-text" : "text-muted")}
              >
                {effectiveError}
              </p>
              <Button
                id="elves-login-submit"
                variant="primary"
                size="lg"
                type="submit"
                loading={isAuthenticating || isChecking}
                disabled={isAuthenticating || isChecking || isLocked || (!authState.authenticated && !accessKey.trim())}
                className="mt-1 w-full"
              >
                {submitLabel}
              </Button>
            </form>
            <details className="group rounded-[10px] border border-line/80 bg-[var(--bg)]/60 px-3 py-2 text-[length:var(--control-font-size-sm,12px)] text-muted">
              {/* 对齐 6072e9be6 features.css:366-369：隐藏默认三角，右侧显示 16px 展开旋转箭头。 */}
              <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none font-medium text-fg-secondary [&::-webkit-details-marker]:hidden">
                <span>在哪里获取访问密钥？</span>
                <Icon name="chevronDown" size={16} className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180" />
              </summary>
              <p className="mt-2 mb-0 leading-[1.55] text-muted">访问密钥由 Elves 的「远程会话」页面设置，请使用设置时保存的密钥。它不是 OpenAI API Key。</p>
            </details>
            <footer className="flex items-center justify-between border-t border-line/70 pt-3">
              <small className="text-[length:var(--control-font-size-sm,12px)] text-muted">密钥勿外传</small>
              <Button
                ref={settingsBtnRef}
                variant="ghost"
                size="sm"
                // 对齐 6072e9be6 features.css:375：底部设置按钮图标随按钮文字 1em 等大缩放。
                leadingIcon={<Icon name="settings" size="1em" />}
                onClick={offlineSettings.openSettings}
                className="border-0 text-fg-secondary hover:bg-hover hover:text-fg"
              >
                设置
              </Button>
            </footer>
          </LoginCard>
        )}
      </div>

      {settingsOpen ? (
        <SettingsStage
          className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg)]"
          data-slot="login-offline-settings"
          mobile={offlineSettings.mobile}
          entering={offlineSettings.stage.transition === "entering"}
          onEnterSettled={offlineSettings.stage.settle}
        >
          <Suspense
            fallback={
              <StateStage className="px-4">
                <StateBlock kind="loading" title="正在加载设置…" />
              </StateStage>
            }
          >
            <LazySettingsPage
              fromLogin={true}
              mobileOverlay={offlineSettings.mobile}
              runtimeBridge={settingsRuntimeBridge}
              onBeforeBack={offlineSettings.stage.beginLeave}
              onBack={offlineSettings.closeSettings}
            />
          </Suspense>
        </SettingsStage>
      ) : null}

      <ConfirmDialog
        open={logoutConfirmOpen}
        onOpenChange={setLogoutConfirmOpen}
        tone="danger"
        title="退出"
        description="将清理当前设备的本地草稿并返回连接页面；再次进入需要重新输入访问密钥。"
        confirmLabel="退出"
        confirmLoading={busyAction === "logout"}
        onConfirm={() => onLogout && void runBusy("logout", () => onLogout().then(() => setLogoutConfirmOpen(false)))}
      />
    </div>
  );
}
