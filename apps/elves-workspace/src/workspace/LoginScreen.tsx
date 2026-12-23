import { ActionInput, ActionInputButton, Button, ConfirmDialog, Icon, Spinner, StateBlock, StateStage, cn, showToast } from "@elves/ui";
import { type ClipboardEvent, type FormEvent, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PwaCacheState, SettingsRuntimeBridge } from "../pages/settings/runtimeBridge";
import { DeferredPageHost } from "./lazyModuleLoader";
import { ACCESS_KEY_PATTERN, type AuthControllerState } from "./runtime/authController";
import { RemoteBackgroundMirrorLayer } from "./shell/RemoteBackgroundMirrorLayer";
import { SettingsStage, useSettingsStageTransition } from "./shell/SettingsStage";

const LOGIN_LOCKED_POLL_MS = 5_000;
const LOCKED_MESSAGE = "访问密钥连续输错超过3次，登录已锁定。请在本机客户端的远程会话页重新生成并保存密钥后再登录。";
const DEFAULT_PWA_CACHE_STATE: PwaCacheState = { status: "unsupported", message: "", retryable: false };
const PWA_RECOVERY_AUTO_OPEN_STATES = new Set(["failed", "recovery-required", "waiting"]);
const PWA_RETRY_BUSY_STATES = new Set(["checking", "installing", "waiting"]);

// 用户要求冷启动优化防闪与跳帧阈值：首帧仅显示无底板 Logo + Elves，150ms 后才显示当前描述；
// 已显示描述后每个中间步骤至少停留 180ms（更短步骤直接跳到最新文案）；超过 4s 才在预留 92px 槽位淡入恢复入口，避免快启闪烁与 Logo 位移。
export const BOOT_CAPTION_INITIAL_DELAY_MS = 150;
export const BOOT_CAPTION_MIN_DWELL_MS = 180;
export const BOOT_SLOW_RECOVERY_DELAY_MS = 4_000;
export const BOOT_OVERLAY_EXIT_MS = 220;

const MODULE_BOOT_ORIGIN_MS = typeof performance !== "undefined" ? performance.now() : Date.now();
const readBootClockMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const sharedBootCaptionState: { shownAtMs: number | null; displayed: string } = {
  shownAtMs: null,
  displayed: "",
};
const BOOT_CAPTION_SWAP_DELAY_MS = 90;

// 按 v0.1.3 基线还原（UIP-0029/0030/0062）：.pair-page 采用 3:7 视觉偏上重心、全透明背景与安全区留白，
// 并同步还原 @media (max-width: 760px), (pointer: coarse) 与 (max-width: 520px), (max-height: 620px) 手机/窄矮屏断点（baseline style.css:941-943, 979-987）。
const PAIR_PAGE_CLASS = [
  "flex min-h-dvh w-full flex-col overflow-y-auto bg-transparent text-[var(--text)]",
  "pt-[max(48px,var(--safe-area-top,0px))] pr-[max(24px,var(--safe-area-right,0px))] pb-[max(32px,var(--safe-area-bottom,0px))] pl-[max(24px,var(--safe-area-left,0px))]",
  "[@media(max-width:760px),(pointer:coarse)]:pt-[max(24px,var(--safe-area-top,0px))] [@media(max-width:760px),(pointer:coarse)]:pb-[max(24px,var(--safe-area-bottom,0px))]",
  "[@media(max-width:520px),(max-height:620px)]:pt-[max(24px,var(--safe-area-top,0px))] [@media(max-width:520px),(max-height:620px)]:pr-[max(18px,var(--safe-area-right,0px))] [@media(max-width:520px),(max-height:620px)]:pb-[max(24px,var(--safe-area-bottom,0px))] [@media(max-width:520px),(max-height:620px)]:pl-[max(18px,var(--safe-area-left,0px))]",
  "before:block before:shrink-0 before:grow-3 before:basis-0 before:content-['']",
  "after:block after:shrink-0 after:grow-7 after:basis-0 after:content-['']",
].join(" ");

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
  readonly onLogout?: (options?: { readonly expectedDeviceId?: string; readonly allowOfflineFallback?: boolean }) => Promise<unknown>;
  readonly className?: string;
}

function resolveSubmitLabel(isLocked: boolean, isAuthenticating: boolean, isChecking: boolean, authenticated: boolean): string {
  if (isLocked) return "登录已锁定";
  if (isAuthenticating) return authenticated ? "正在打开…" : "连接中…";
  if (isChecking) return "正在检查…";
  return authenticated ? "重新加载会话" : "连接";
}

// 启动加载页与 PWA 缓存状态文案：Android / 桌面无缓存与初始 deferred 均使用中性文案，避免残留“正在加载远程会话…”；
// 非桌面 SW 浏览器在超过 4s 慢启动仍停留在 ready 态时恢复提示文案，指导用户关闭所有标签页后重开。
export function resolveInitialLoadingStatus(
  cacheState: PwaCacheState,
  isOffline: boolean,
  options?: { readonly slow?: boolean; readonly isDesktopClient?: boolean },
): string {
  if (cacheState.status === "unsupported") return "正在加载工作区…";
  if (isOffline) return "网络暂不可用，请联网后检查网页更新。";
  if (cacheState.status === "ready") {
    return !options?.isDesktopClient && options?.slow ? "页面资源已准备好。若仍停留在此处，请关闭此网站所有页面后重新打开。" : "正在加载工作区…";
  }
  if (cacheState.status !== "deferred") return cacheState.message || "正在加载工作区…";
  return "正在加载工作区…";
}

function resolvePwaRetryLabel(status: string): string {
  if (status === "waiting") return "更新已准备好";
  if (status === "checking") return "正在检查更新…";
  if (status === "installing") return "正在准备更新…";
  return "检查并准备更新";
}

export interface BootCaptionDecision {
  readonly displayed: string;
  readonly delayMs: number | null;
}

/**
 * 纯函数：计算冷启动描述文案的防闪与跳帧策略（供 Hook 与单测复用）。
 * - immediate（错误 / 离线 / 待恢复）立即显示；
 * - 首次显示等待距离启动原点满 initialDelayMs；
 * - 已显示文案切换时距上次切换须满 minDwellMs，期间短步骤会被最新 target 覆盖跳过。
 */
export function computeBootCaptionDecision(params: {
  readonly currentDisplayed: string;
  readonly targetText: string;
  readonly shownAtMs: number | null;
  readonly nowMs: number;
  readonly originMs: number;
  readonly immediate: boolean;
  readonly initialDelayMs?: number;
  readonly minDwellMs?: number;
}): BootCaptionDecision {
  const initialDelayMs = params.initialDelayMs ?? BOOT_CAPTION_INITIAL_DELAY_MS;
  const minDwellMs = params.minDwellMs ?? BOOT_CAPTION_MIN_DWELL_MS;
  if (params.immediate) {
    return { displayed: params.targetText, delayMs: null };
  }
  if (!params.targetText) {
    return { displayed: "", delayMs: null };
  }
  if (params.shownAtMs === null) {
    const remaining = params.originMs + initialDelayMs - params.nowMs;
    if (remaining <= 0) return { displayed: params.targetText, delayMs: null };
    return { displayed: "", delayMs: remaining };
  }
  if (params.currentDisplayed === params.targetText) {
    return { displayed: params.currentDisplayed, delayMs: null };
  }
  const remaining = params.shownAtMs + minDwellMs - params.nowMs;
  if (remaining <= 0) return { displayed: params.targetText, delayMs: null };
  return { displayed: params.currentDisplayed, delayMs: remaining };
}

function useDelayedBootCaption(targetText: string, immediate: boolean, originMs = MODULE_BOOT_ORIGIN_MS): string {
  const latestTargetRef = useRef(targetText);
  latestTargetRef.current = targetText;

  const [displayed, setDisplayed] = useState<string>(() => {
    const now = readBootClockMs();
    const initial = computeBootCaptionDecision({
      currentDisplayed: sharedBootCaptionState.displayed,
      targetText,
      shownAtMs: sharedBootCaptionState.shownAtMs,
      nowMs: now,
      originMs,
      immediate,
    });
    // 仅当展示文案真实变化时更新共享 shownAtMs，防止 InitialLoadingView → ColdStartBootOverlay 交接时清零停留计时。
    if (initial.displayed && initial.displayed !== sharedBootCaptionState.displayed) {
      sharedBootCaptionState.displayed = initial.displayed;
      sharedBootCaptionState.shownAtMs = now;
    }
    return initial.displayed;
  });

  useEffect(() => {
    const now = readBootClockMs();
    const decision = computeBootCaptionDecision({
      currentDisplayed: displayed,
      targetText,
      shownAtMs: sharedBootCaptionState.shownAtMs,
      nowMs: now,
      originMs,
      immediate,
    });
    if (decision.delayMs === null) {
      if (decision.displayed !== displayed) {
        setDisplayed(decision.displayed);
      }
      if (decision.displayed !== sharedBootCaptionState.displayed) {
        sharedBootCaptionState.displayed = decision.displayed;
        sharedBootCaptionState.shownAtMs = decision.displayed ? now : null;
      }
      return;
    }
    const timer = setTimeout(() => {
      const next = latestTargetRef.current;
      const committedAt = readBootClockMs();
      if (next !== sharedBootCaptionState.displayed) {
        sharedBootCaptionState.displayed = next;
        sharedBootCaptionState.shownAtMs = next ? committedAt : null;
      }
      setDisplayed(next);
    }, decision.delayMs);
    return () => clearTimeout(timer);
  }, [displayed, immediate, originMs, targetText]);

  return immediate ? targetText : displayed;
}

function useBootSlowFlag(immediate: boolean, originMs = MODULE_BOOT_ORIGIN_MS): boolean {
  const [slow, setSlow] = useState(() => immediate || readBootClockMs() - originMs >= BOOT_SLOW_RECOVERY_DELAY_MS);
  useEffect(() => {
    if (immediate) {
      setSlow(true);
      return;
    }
    const remaining = originMs + BOOT_SLOW_RECOVERY_DELAY_MS - readBootClockMs();
    if (remaining <= 0) {
      setSlow(true);
      return;
    }
    const timer = setTimeout(() => setSlow(true), remaining);
    return () => clearTimeout(timer);
  }, [immediate, originMs]);
  return slow;
}

function useBootPwaState(settingsRuntimeBridge?: SettingsRuntimeBridge) {
  const platform = settingsRuntimeBridge?.platform;
  const [pwaState, setPwaState] = useState<PwaCacheState>(() => platform?.pwaState?.() ?? DEFAULT_PWA_CACHE_STATE);
  const [isOffline, setIsOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);

  useEffect(() => {
    const syncState = (next: PwaCacheState) =>
      setPwaState(prev => (prev.status === next.status && prev.message === next.message && prev.retryable === next.retryable ? prev : next));
    if (platform?.pwaState) syncState(platform.pwaState());
    const unsubscribe = platform?.subscribePwaState?.(syncState);
    return () => unsubscribe?.();
  }, [platform]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncOnline = () => setIsOffline(typeof navigator !== "undefined" && navigator.onLine === false);
    window.addEventListener("online", syncOnline);
    window.addEventListener("offline", syncOnline);
    return () => {
      window.removeEventListener("online", syncOnline);
      window.removeEventListener("offline", syncOnline);
    };
  }, []);

  const retryCache = useCallback(async () => {
    await platform?.retryPwaCache?.();
    if (platform?.pwaState) {
      const next = platform.pwaState();
      setPwaState(prev => (prev.status === next.status && prev.message === next.message && prev.retryable === next.retryable ? prev : next));
    }
  }, [platform]);

  return { pwaState, isOffline, retryCache };
}

/**
 * 统一冷启动常驻布局（PC 72px / 手机 60px 无底板蝶翼折光琉璃 SVG Logo，非圆形 + Elves 标题 +
 * 固定 24px 原地描述槽 + 固定 92px 预留辅助槽 + 4:6 光学偏上重心），确保首帧 HTML → 鉴权检查 →
 * 恢复上次会话 → 错误重试全程 Logo 0px 位移，并与 PC/Android 原生启动页像素对齐。
 */
function BootSplashLayout({
  slotName,
  caption,
  captionId,
  captionRole = "status",
  isError = false,
  showSpinner = false,
  auxVisible = false,
  auxContent,
  className,
}: {
  readonly slotName?: "elves-native-init-screen" | "elves-login-root" | "elves-boot-overlay";
  readonly caption: string;
  readonly captionId?: string;
  readonly captionRole?: "status" | "alert";
  readonly isError?: boolean;
  readonly showSpinner?: boolean;
  readonly auxVisible?: boolean;
  readonly auxContent?: ReactNode;
  readonly className?: string;
}) {
  const [renderedCaption, setRenderedCaption] = useState(caption);
  const [captionSwapping, setCaptionSwapping] = useState(false);

  useEffect(() => {
    if (caption === renderedCaption) {
      setCaptionSwapping(false);
      return;
    }
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
    // 首显、清空、错误态或减弱动画时直接更新，仅常规非空文案切换播放 150ms 轻淡出/上移过渡。
    if (!renderedCaption || !caption || isError || reducedMotion) {
      setRenderedCaption(caption);
      setCaptionSwapping(false);
      return;
    }
    setCaptionSwapping(true);
    const timer = setTimeout(() => {
      setRenderedCaption(caption);
      setCaptionSwapping(false);
    }, BOOT_CAPTION_SWAP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [caption, isError, renderedCaption]);

  return (
    <main
      data-slot={slotName}
      data-aux-visible={auxVisible ? "true" : undefined}
      role={captionRole === "alert" ? undefined : "status"}
      aria-live={captionRole === "alert" ? undefined : "polite"}
      className={cn(
        "initial-loading boot-splash mx-auto flex min-h-dvh w-full max-w-none flex-col items-center rounded-none border-0 px-6 py-0 text-center text-[var(--text)] shadow-none",
        "before:block before:shrink-0 before:grow-4 before:basis-0 before:content-[''] after:block after:shrink-0 after:grow-6 after:basis-0 after:content-['']",
        className,
      )}
    >
      <div className="boot-splash-anchor flex w-full max-w-[340px] shrink-0 flex-col items-center">
        {/* 产品规范：应用内启动与常驻遮罩使用浅/深配对无底板 SVG（非圆形），由 boot.css 同时兼容系统偏好与 data-theme。 */}
        <div className="boot-splash-logo flex h-[72px] w-[72px] flex-none items-center justify-center [@media(max-width:760px),(pointer:coarse)]:h-[60px] [@media(max-width:760px),(pointer:coarse)]:w-[60px]">
          <img
            src="/icons/elves-logo-light.svg"
            alt=""
            width={72}
            height={72}
            aria-hidden="true"
            className="boot-logo boot-logo--light h-[72px] w-[72px] flex-none object-contain select-none [@media(max-width:760px),(pointer:coarse)]:h-[60px] [@media(max-width:760px),(pointer:coarse)]:w-[60px]"
          />
          <img
            src="/icons/elves-logo.svg"
            alt=""
            width={72}
            height={72}
            aria-hidden="true"
            className="boot-logo boot-logo--dark h-[72px] w-[72px] flex-none object-contain select-none [@media(max-width:760px),(pointer:coarse)]:h-[60px] [@media(max-width:760px),(pointer:coarse)]:w-[60px]"
          />
        </div>
        <h1 className="boot-splash-title mt-[14px] mb-0 text-[24px] leading-[1.2] font-semibold tracking-[-0.01em] text-fg [@media(max-width:760px),(pointer:coarse)]:mt-3 [@media(max-width:760px),(pointer:coarse)]:text-[21px]">
          Elves
        </h1>
        <div className="boot-splash-desc mt-3 flex min-h-[24px] w-full items-center justify-center gap-[7px]">
          {showSpinner && renderedCaption ? <Spinner size={13} className="shrink-0 text-muted" /> : null}
          <p
            id={captionId}
            role={captionRole === "alert" ? "alert" : undefined}
            className={cn(
              "m-0 text-[13.5px] leading-[1.5] transition-[opacity,transform] duration-[150ms] ease-out [overflow-wrap:anywhere] motion-reduce:transition-none [@media(max-width:760px),(pointer:coarse)]:text-[12.5px]",
              captionSwapping ? "translate-y-[2px] opacity-0" : "translate-y-0 opacity-100",
              isError ? "whitespace-pre-wrap text-danger" : "text-muted",
            )}
          >
            {renderedCaption}
          </p>
        </div>
        <div
          className={cn(
            "boot-splash-aux mt-[18px] flex min-h-[92px] w-full flex-col items-center gap-2 transition-opacity duration-200 motion-reduce:transition-none",
            auxVisible ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          {auxContent}
        </div>
      </div>
    </main>
  );
}

/**
 * 鉴权检查期统一冷启动视图：快启时只呈现无底板 Logo + Elves，150ms 后原地淡入描述；
 * 仅在离线、PWA 异常/待更新或超过 4s 慢启动时于预留 92px 槽位淡入恢复说明与按钮。
 */
function InitialLoadingView({
  slotName,
  isDesktopClient = false,
  settingsRuntimeBridge,
  className,
}: {
  readonly slotName: "elves-native-init-screen" | "elves-login-root";
  readonly isDesktopClient?: boolean;
  readonly settingsRuntimeBridge?: SettingsRuntimeBridge;
  readonly className?: string;
}) {
  const { pwaState, isOffline, retryCache } = useBootPwaState(settingsRuntimeBridge);
  const urgent = isOffline || PWA_RECOVERY_AUTO_OPEN_STATES.has(pwaState.status);
  const [recoveryOpen, setRecoveryOpen] = useState(() => PWA_RECOVERY_AUTO_OPEN_STATES.has(pwaState.status));
  const slow = useBootSlowFlag(urgent);

  useEffect(() => {
    if (PWA_RECOVERY_AUTO_OPEN_STATES.has(pwaState.status)) setRecoveryOpen(true);
  }, [pwaState.status]);

  const rawStatusText = resolveInitialLoadingStatus(pwaState, isOffline, { slow, isDesktopClient });
  const displayedCaption = useDelayedBootCaption(rawStatusText, urgent);
  const retryDisabled = isOffline || PWA_RETRY_BUSY_STATES.has(pwaState.status);
  const showSpinner = !urgent && Boolean(displayedCaption);

  return (
    <div className={cn("min-h-dvh w-full bg-transparent text-[var(--text)]", className)}>
      <BootSplashLayout
        slotName={slotName}
        caption={displayedCaption}
        captionId="initial-loading-status"
        showSpinner={showSpinner}
        auxVisible={slow}
        auxContent={
          <details
            id="initial-loading-recovery"
            open={recoveryOpen}
            onToggle={e => setRecoveryOpen(e.currentTarget.open)}
            className="boot-splash-recovery w-full max-w-[300px] text-center text-[12px] leading-[1.55] text-muted"
          >
            <summary className="cursor-pointer list-none text-muted [&::-webkit-details-marker]:hidden">加载耗时较长？查看恢复说明</summary>
            <p className="mt-1.5 mb-0">请先确认网络可用，再检查并准备完整的网页更新。</p>
            <button
              id="initial-cache-retry"
              className="ui-button ui-button--secondary ui-button--md mt-2"
              type="button"
              hidden={pwaState.status === "unsupported"}
              disabled={retryDisabled}
              onClick={() => void retryCache()}
            >
              {resolvePwaRetryLabel(pwaState.status)}
            </button>
            <p className="mt-1.5 mb-0">新版准备完成后，请关闭此网站的所有页面，再从原地址重新打开；普通刷新可能仍使用原有页面缓存。</p>
            <p className="mt-1.5 mb-0">
              如果检查按钮未出现或重试仍失败，请<a href="/cache-recovery.html">打开独立恢复页</a>。恢复页保留本浏览器的授权和草稿，不会强制刷新其他页面。
            </p>
          </details>
        }
      />
    </div>
  );
}

/**
 * 登录后冷启动常驻遮罩（与 InitialLoadingView 共享同一无底板 Logo 视图与时间原点）：
 * 仅在首次打开并恢复上次会话期间覆盖工作区壳，消除“继续本机的工作”欢迎页闪现；
 * 就绪后通过 220ms opacity 淡出一次性显现会话正文，超时 >4s 时在预留槽位提供「直接进入工作区」。
 */
export function ColdStartBootOverlay({
  caption,
  leaving,
  slow,
  onSkip,
}: {
  readonly caption: string;
  readonly leaving: boolean;
  readonly slow: boolean;
  readonly onSkip: () => void;
}) {
  const displayedCaption = useDelayedBootCaption(slow ? "加载耗时较长，请稍候…" : caption, false);
  return (
    <div
      data-slot="elves-boot-overlay"
      aria-hidden={leaving ? "true" : undefined}
      className={cn(
        "fixed inset-0 z-[500] isolate bg-[var(--bg)] text-[var(--text)] transition-opacity duration-[220ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
        leaving ? "pointer-events-none opacity-0" : "opacity-100",
      )}
    >
      {/* 用户要求冷启动遮罩在首帧之后持续保留设置的背景图与透明度：
          不可改为透明底（否则会透出底层正在加载的工作区/欢迎页），须保留不透明 var(--bg) + isolate 并在内部镜像顶层 #remote-background。 */}
      <RemoteBackgroundMirrorLayer dataSlot="boot-overlay-background" />
      <BootSplashLayout
        caption={displayedCaption}
        showSpinner={Boolean(displayedCaption)}
        auxVisible={slow}
        auxContent={
          <Button variant="secondary" size="sm" onClick={onSkip} className="h-[34px] w-full max-w-[240px]">
            直接进入工作区
          </Button>
        }
      />
    </div>
  );
}

// 按 v0.1.3 基线还原（UIP-0029/0030/0062）：420px 宽透明无框无圆角块级主容器（.pair-panel），标题区下边距 28px（<=520px 或矮屏 <=620px 收缩为 24px / 1.75rem）。
function LoginPanel({ description, children }: { readonly description?: string; readonly children: ReactNode }) {
  return (
    <main className="mx-auto block w-full max-w-[420px] shrink-0 rounded-none border-0 bg-transparent p-0 shadow-none">
      <header className="mb-7 flex flex-col gap-2.5 [@media(max-width:520px),(max-height:620px)]:mb-6">
        <div className="flex w-max max-w-full min-w-0 items-center justify-start gap-3">
          {/* 产品规范：Harness 登录页固定使用深色主版 SVG（不随浅/深主题切换），预设 40×40 防止布局偏移 */}
          <img src="/icons/elves-logo.svg" alt="" width={40} height={40} className="brand-mark h-10 w-10 flex-none object-contain select-none" />
          <h1 className="m-0 min-w-0 max-w-full text-[2rem] leading-[1.18] font-semibold [overflow-wrap:anywhere] text-fg [@media(max-width:520px),(max-height:620px)]:text-[1.75rem]">
            Elves
          </h1>
        </div>
        {description ? <p className="m-0 text-left text-[0.92857rem] leading-[1.65] text-muted">{description}</p> : null}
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
 * 登录页离线设置开关与手机滑入 / 滑出过渡（对齐基线 login.js:396-413）：
 * 用户要求手机端进入设置 220ms 滑入期间登录页保持可见（inert），滑入结束后再隐藏；返回滑出开始时立即恢复登录页可见，避免露出空白。
 * 手机端开启 prefers-reduced-motion: reduce 时同步按基线立即隐藏底层登录页。
 */
function useLoginOfflineSettings(isAndroidContainer: boolean, settingsBtnRef: RefObject<HTMLButtonElement | null>) {
  const [open, setOpen] = useState(false);
  const mobile = useLoginSettingsMobileOverlay(isAndroidContainer);
  const stage = useSettingsStageTransition();
  const { beginEnter, settle } = stage;
  const openSettings = useCallback(() => {
    setOpen(true);
    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
    if (mobile && !reducedMotion) beginEnter();
    else settle();
  }, [beginEnter, mobile, settle]);
  const closeSettings = useCallback(() => {
    setOpen(false);
    settle();
    queueMicrotask(() => settingsBtnRef.current?.focus({ preventScroll: true }));
  }, [settingsBtnRef, settle]);
  return { open, mobile, stage, openSettings, closeSettings, loginHidden: open && stage.transition === null };
}

interface NativeInitRecoveryViewProps {
  readonly recovering: boolean;
  readonly errText: string;
  readonly retryLoading: boolean;
  readonly onRetry: () => void;
  readonly className?: string;
}

/**
 * 本机客户端初始化失败 / 授权恢复视图：
 * 严禁展示远程访问密钥或远程地址表单；复用 BootSplashLayout 保持 Logo 与标题 0px 位移，原地切换错误说明与「重试本机连接」。
 */
function NativeInitRecoveryView({ recovering, errText, retryLoading, onRetry, className }: NativeInitRecoveryViewProps) {
  return (
    <div className={cn("min-h-dvh w-full bg-transparent text-[var(--text)]", className)}>
      <BootSplashLayout
        slotName="elves-native-init-screen"
        caption={recovering ? "正在恢复本机会话…" : errText || "本机工作区初始化未完成，请重试。"}
        captionRole={recovering ? "status" : "alert"}
        isError={!recovering}
        showSpinner={recovering}
        auxVisible={true}
        auxContent={
          <>
            {!recovering ? (
              // 保留既有无障碍与测试契约（LP-0671）：「重试本机连接」保留 aria-label，不设冗余 title。
              <Button
                variant="primary"
                size="md"
                aria-label="重试本机连接"
                loading={retryLoading}
                onClick={onRetry}
                className="h-[38px] w-full max-w-[240px] gap-2 font-semibold"
              >
                重试本机连接
              </Button>
            ) : null}
            <p className="m-0 text-[11.5px] leading-[1.4] text-muted">Elves 独立客户端无需输入访问密钥。</p>
          </>
        }
      />
    </div>
  );
}

interface RemoteReconnectPanelProps {
  readonly errorMessage: string;
  readonly busyAction: "retry" | "logout" | null;
  readonly onRetry: () => void;
  readonly onRequestLogout?: () => void;
}

function RemoteReconnectPanel({ errorMessage, busyAction, onRetry, onRequestLogout }: RemoteReconnectPanelProps) {
  const isRetrying = busyAction === "retry";
  return (
    <BootSplashLayout
      caption={isRetrying ? "正在连接远程服务…" : errorMessage || "无法连接服务，请检查网络和远程访问地址后重试。"}
      captionRole={isRetrying ? "status" : "alert"}
      isError={!isRetrying}
      showSpinner={isRetrying}
      auxVisible={true}
      auxContent={
        <>
          <Button
            variant="primary"
            size="md"
            loading={isRetrying}
            disabled={busyAction !== null}
            onClick={onRetry}
            className="h-[38px] w-full max-w-[240px] gap-2 font-semibold"
          >
            {isRetrying ? "正在重试…" : "重新连接"}
          </Button>
          {onRequestLogout ? (
            <Button
              variant="secondary"
              size="sm"
              loading={busyAction === "logout"}
              disabled={busyAction !== null}
              onClick={onRequestLogout}
              className="h-[34px] w-full max-w-[240px]"
            >
              {busyAction === "logout" ? "正在退出…" : "退出"}
            </Button>
          ) : null}
          <p className="m-0 text-[11.5px] leading-[1.4] text-muted">设备授权仍保留，恢复连接后会继续打开会话。</p>
        </>
      }
    />
  );
}

interface RemoteAccessKeyPanelProps {
  readonly authState: AuthControllerState;
  readonly accessKey: string;
  readonly keyVisible: boolean;
  readonly fieldError: string;
  readonly effectiveError: string;
  readonly statusMessage: string;
  readonly submitLabel: string;
  readonly isLocked: boolean;
  readonly isAuthenticating: boolean;
  readonly isChecking: boolean;
  readonly keyInputRef: RefObject<HTMLInputElement | null>;
  readonly settingsBtnRef: RefObject<HTMLButtonElement | null>;
  readonly onChangeKey: (value: string) => void;
  readonly onTrimKey: () => void;
  readonly onToggleKeyVisible: () => void;
  readonly onPasteKey: (event: ClipboardEvent<HTMLInputElement>) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly onOpenSettings: () => void;
}

function RemoteAccessKeyPanel({
  authState,
  accessKey,
  keyVisible,
  fieldError,
  effectiveError,
  statusMessage,
  submitLabel,
  isLocked,
  isAuthenticating,
  isChecking,
  keyInputRef,
  settingsBtnRef,
  onChangeKey,
  onTrimKey,
  onToggleKeyVisible,
  onPasteKey,
  onSubmit,
  onOpenSettings,
}: RemoteAccessKeyPanelProps) {
  return (
    // 用户要求（2026-12-22）：Elves 已支持 Codex/Claude/Antigravity 多实例，移除副标题中的 Codex 单一指代，与 Android strings.xml 保持一致。
    <LoginPanel description="输入访问密钥，继续使用你的会话。">
      <form noValidate aria-busy={isAuthenticating || isChecking} onSubmit={onSubmit} className="m-0 grid gap-0">
        <label htmlFor="elves-access-key" className="mb-2 text-[0.85714rem] leading-[1.5] font-medium text-fg">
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
          invalid={!isLocked && !authState.authenticated && Boolean(fieldError || authState.errorMessage)}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          aria-describedby="elves-login-hint"
          className="h-[50px] min-h-[50px] bg-[var(--bg)] text-[length:var(--control-font-size-lg,14px)] [--ui-control-pad-x:13px]"
          inputClassName="text-[length:var(--control-font-size-lg,14px)] leading-[1.5]"
          onChange={e => onChangeKey(e.target.value)}
          onBlur={onTrimKey}
          onPaste={onPasteKey}
          onKeyDown={e => {
            if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) e.preventDefault();
          }}
          actions={
            <ActionInputButton
              label={keyVisible ? "隐藏密钥" : "显示密钥"}
              aria-controls="elves-access-key"
              disabled={isAuthenticating || authState.authenticated || isLocked || !accessKey}
              className="min-w-[44px] focus-visible:before:h-7 focus-visible:before:w-7"
              onClick={onToggleKeyVisible}
            >
              {/* 对齐 6072e9be6 features.css:353：登录页密钥显隐按钮图标固定 20×20px。 */}
              <Icon name={keyVisible ? "eyeOff" : "eye"} size={20} />
            </ActionInputButton>
          }
        />
        {/* 用户要求（2026-12-22，遵循 DESIGN.md 第 31/31.1 条）：校验与错误提示始终预留 1 行稳定高度（min-h-[1.7em]，留 0.1em 余量覆盖中英文混排与 LayoutUnit 亚像素取整），避免出现/消失时挤压标题与主按钮；需同步核对下方主按钮 mt-2（总间距 6+18.7+8≈33px）。 */}
        <p
          id="elves-login-hint"
          aria-live="polite"
          aria-atomic="true"
          className={cn("mt-1.5 mb-0 min-h-[1.7em] text-[0.78571rem] leading-[1.6]", effectiveError ? "whitespace-pre-wrap text-danger" : "text-muted")}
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
          className="mt-2 flex h-auto min-h-[46px] w-full gap-2 font-semibold"
        >
          {submitLabel}
        </Button>
        {/* 按 6072e9be6 恢复（LP-0673）：旧位置 assets/harness/features/session/login.js:246-248,400,424,453 */}
        <p id="pair-status" role="status" className="mt-2 mb-0 min-h-[1.6em] text-center text-[0.78571rem] leading-[1.6] text-muted">
          {statusMessage}
        </p>
      </form>
      <details className="group mt-[30px] border-y border-line [@media(max-width:520px),(max-height:620px)]:mt-6">
        {/* 对齐 6072e9be6 features.css:366-369：隐藏默认三角，右侧显示 16px 展开旋转箭头。 */}
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-3 select-none text-[0.85714rem] leading-[1.5] text-muted [&::-webkit-details-marker]:hidden">
          <span>在哪里获取访问密钥？</span>
          <Icon
            name="chevronDown"
            size={16}
            className="shrink-0 text-muted transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none"
          />
        </summary>
        <p className="m-0 pt-0 pr-[26px] pb-[14px] pl-0 text-[0.78571rem] leading-[1.7] text-muted">
          访问密钥由 Elves 的「远程会话」页面设置，请使用设置时保存的密钥。它不是 OpenAI API Key。
        </p>
      </details>
      <footer className="mt-[18px] flex items-center justify-between gap-[18px]">
        <small className="block max-w-[30ch] text-[0.75rem] leading-[1.65] text-muted">密钥勿外传</small>
        <Button
          ref={settingsBtnRef}
          variant="text"
          size="sm"
          // 对齐 6072e9be6 features.css:375：底部设置按钮图标随按钮文字 1em 等大缩放。
          leadingIcon={<Icon name="settings" size="1em" />}
          onClick={onOpenSettings}
          className="flex h-auto min-h-[44px] shrink-0 items-center gap-[5px] border-0 p-2 text-[0.78571rem] text-muted hover:text-fg"
        >
          设置
        </Button>
      </footer>
    </LoginPanel>
  );
}

/**
 * 按 6072e9be6 恢复（LP-0673）：旧位置 assets/harness/features/session/login.js:305-358,551-552；
 * 首次进入远程登录页立即调用一次 /api/login-status，锁定态 5 秒轮询，并监听 visibilitychange/pagehide/pageshow 挂起恢复。
 */
function useLoginStatusPolling(active: boolean, isLocked: boolean, onCheckLoginStatus: () => Promise<unknown>) {
  const checkedRef = useRef(false);
  useEffect(() => {
    if (!active || typeof document === "undefined" || typeof window === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    let pageHidden = false;
    let inFlight = false;
    const clearPollTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const schedule = () => {
      clearPollTimer();
      if (!cancelled && isLocked && !document.hidden && !pageHidden) {
        timer = setTimeout(() => void runCheck(), LOGIN_LOCKED_POLL_MS);
      }
    };
    const runCheck = async () => {
      if (cancelled || document.hidden || pageHidden || inFlight) return;
      clearPollTimer();
      inFlight = true;
      try {
        await onCheckLoginStatus();
      } finally {
        inFlight = false;
        checkedRef.current = true;
        schedule();
      }
    };
    const onVisibility = () => {
      if (document.hidden) clearPollTimer();
      else if ((!checkedRef.current || isLocked) && !pageHidden) void runCheck();
    };
    const onPageHide = () => {
      pageHidden = true;
      clearPollTimer();
    };
    const onPageShow = () => {
      pageHidden = false;
      if ((!checkedRef.current || isLocked) && !document.hidden) void runCheck();
    };
    if (!document.hidden && !checkedRef.current) {
      void runCheck();
    } else if (isLocked) {
      schedule();
    }
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      cancelled = true;
      clearPollTimer();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [active, isLocked, onCheckLoginStatus]);
}

interface LoginOfflineSettingsOverlayProps {
  readonly offlineSettings: ReturnType<typeof useLoginOfflineSettings>;
  readonly settingsRuntimeBridge?: LoginScreenProps["settingsRuntimeBridge"];
}

function LoginOfflineSettingsOverlay({ offlineSettings, settingsRuntimeBridge }: LoginOfflineSettingsOverlayProps) {
  return (
    <SettingsStage
      className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--bg)]"
      data-slot="login-offline-settings"
      mobile={offlineSettings.mobile}
      entering={offlineSettings.stage.transition === "entering"}
      onEnterSettled={offlineSettings.stage.settle}
    >
      {/* 按 6072e9be6 恢复（LP-0408）：旧位置 assets/harness/features/session/login.js:505-511 与 core/lazy-page.js */}
      <DeferredPageHost
        cacheKey="settings"
        loadModule={() => import("../pages/settings/index")}
        onBack={offlineSettings.closeSettings}
        loadingFallback={
          <StateStage className="px-4">
            <StateBlock kind="loading" title="正在加载设置…" />
          </StateStage>
        }
        renderModule={mod => (
          <mod.SettingsPage
            fromLogin={true}
            mobileOverlay={offlineSettings.mobile}
            runtimeBridge={settingsRuntimeBridge}
            onBeforeBack={offlineSettings.stage.beginLeave}
            onBack={offlineSettings.closeSettings}
          />
        )}
      />
    </SettingsStage>
  );
}

interface LoginLogoutConfirmDialogProps {
  readonly open: boolean;
  readonly isRemoteReconnect: boolean;
  readonly isAndroidContainer: boolean;
  readonly confirmLoading: boolean;
  readonly logoutExpectedDeviceId: string | undefined;
  readonly onLogout?: LoginScreenProps["onLogout"];
  readonly onOpenChange: (open: boolean) => void;
  readonly onClearLogoutState: () => void;
  readonly onRunBusyLogout: (fn: () => Promise<unknown>) => void;
}

function LoginLogoutConfirmDialog({
  open,
  isRemoteReconnect,
  isAndroidContainer,
  confirmLoading,
  logoutExpectedDeviceId,
  onLogout,
  onOpenChange,
  onClearLogoutState,
  onRunBusyLogout,
}: LoginLogoutConfirmDialogProps) {
  return (
    /* 按 6072e9be6 恢复（LP-0674 / LP-0730）：旧位置 assets/harness/features/session/login.js:717 与 features/shell.js:689 */
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      tone="danger"
      title="退出"
      description={
        isRemoteReconnect
          ? "将清理当前设备的本地草稿并返回连接页面；再次进入需要重新输入访问密钥。"
          : "将撤销当前浏览器的访问授权；再次进入需要重新输入访问密钥。"
      }
      confirmLabel="退出"
      confirmLoading={confirmLoading}
      onConfirm={() =>
        onLogout &&
        onRunBusyLogout(() =>
          // 按 6072e9be6 恢复（LP-0674）：旧位置 assets/harness/features/session/login.js:738-753；
          // 连接恢复页断网退出启用 allowOfflineFallback，/api/logout 失败仍完成本地退出并在非 Android 端提示撤销说明。
          onLogout({ expectedDeviceId: logoutExpectedDeviceId, allowOfflineFallback: true })
            .then(result => {
              onClearLogoutState();
              const revoked = (result as { readonly revoked?: boolean } | null | undefined)?.revoked;
              if (revoked === false && !isAndroidContainer) {
                showToast("已退出本地会话；设备授权可在电脑端撤销。");
              }
            })
            .catch(error => {
              onClearLogoutState();
              const message = error instanceof Error && error.message ? error.message : "退出失败，请重试。";
              showToast(message, { variant: "danger" });
            }),
        )
      }
    />
  );
}

/**
 * Elves 登录与连接恢复根视图：
 * - 桌面本机端（isDesktopClient）严格禁止展示远程访问密钥或远程地址表单，首屏加载阶段展示基线 4:6 静态加载与恢复说明页，初始化/恢复失败时展示具体原因与「重试本机连接」；
 * - 网页 / PWA / Android 首屏连接检查阶段展示同款加载与缓存恢复说明，未授权时展示访问密钥输入、锁定态轮询与离线「设置」（SettingsPage fromLogin={true}），返回保留原表单状态。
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
  const [statusClearedByInput, setStatusClearedByInput] = useState(false);
  const [busyAction, setBusyAction] = useState<"retry" | "logout" | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [logoutExpectedDeviceId, setLogoutExpectedDeviceId] = useState<string | undefined>(undefined);

  const keyInputRef = useRef<HTMLInputElement | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingSelectionRef = useRef<{ readonly start: number; readonly end: number } | null>(null);
  const prevLockedRef = useRef(false);
  const offlineSettings = useLoginOfflineSettings(isAndroidContainer, settingsBtnRef);
  const settingsOpen = offlineSettings.open;

  const isNative = isDesktopClient || authState.mode === "native";
  const isLocked = !isNative && (authState.loginLocked || authState.phase === "locked");
  const isAuthenticating = authState.phase === "authenticating";
  const isChecking = authState.phase === "idle" || authState.phase === "checking" || authState.phase === "recovering";
  // 按 6072e9be6 恢复（LP-0673 / LP-0674）：旧位置 assets/harness/features/session/login.js:428-453,664-758；
  // connection_error 统一渲染连接恢复页（含首屏断网），而 /api/connect 成功但 /api/session 失败保持 unauthenticated 留在登录表单。
  const isRemoteReconnect = !isNative && authState.phase === "connection_error";

  // 按 6072e9be6 恢复（LP-0672 / LP-0673）：旧位置 assets/harness/features/session/login.js:194-200,376；
  // 切换显示/隐藏密钥或选区原位粘贴后，在 DOM type/value 提交完毕后精确恢复聚焦与光标选区。
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending) return;
    pendingSelectionRef.current = null;
    const input = keyInputRef.current;
    if (!input || input.disabled) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(pending.start, pending.end);
  }, [accessKey, keyVisible]);

  // /api/connect 验证成功后立即清空输入框，与 6072e9be6 login.js:419 一致。
  useEffect(() => {
    if (authState.authenticated) setAccessKey("");
  }, [authState.authenticated]);

  // 服务端解除锁定后清空输入框与错误，与 6072e9be6 login.js:280-283 一致。
  useEffect(() => {
    if (prevLockedRef.current && !isLocked) {
      setAccessKey("");
      setFieldError("");
    }
    prevLockedRef.current = isLocked;
  }, [isLocked]);

  useEffect(() => {
    setStatusClearedByInput(false);
  }, [authState.statusMessage, authState.phase]);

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

  const activeLoginForm =
    !isNative &&
    !isRemoteReconnect &&
    !authState.authenticated &&
    authState.phase !== "idle" &&
    authState.phase !== "checking" &&
    authState.phase !== "authenticating";
  useLoginStatusPolling(activeLoginForm, isLocked, onCheckLoginStatus);

  // 按 6072e9be6 恢复（LP-0673）：旧位置 assets/harness/features/session/login.js:368-378；
  // 粘贴始终 preventDefault，多行报错「访问密钥错误，请重试。」，有效文本按当前选区原位替换并定位光标至替换末尾。
  const handleKeyPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (!event.clipboardData || isAuthenticating || isLocked || authState.authenticated) return;
    const pasted = event.clipboardData.getData("text").trim();
    event.preventDefault();
    if (/[\r\n]/.test(pasted)) {
      setFieldError("访问密钥错误，请重试。");
      return;
    }
    const input = event.currentTarget;
    const start = input.selectionStart ?? accessKey.length;
    const end = input.selectionEnd ?? accessKey.length;
    const nextValue = accessKey.slice(0, start) + pasted + accessKey.slice(end);
    const caret = start + pasted.length;
    pendingSelectionRef.current = { start: caret, end: caret };
    setAccessKey(nextValue);
    setFieldError("");
    setStatusClearedByInput(true);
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
    try {
      await fn();
    } catch {
      // 重试或退出失败的界面反馈由调用方状态与提示处理，此处不泄露未捕获拒绝。
    } finally {
      setBusyAction(null);
    }
  };

  // 桌面本机客户端：严禁显示远程登录页；首屏检查阶段还原基线静态加载与恢复说明页，初始化/恢复失败时展示具体原因与「重试本机连接」按钮
  if (isNative) {
    const errText = authState.errorMessage || (authState.phase === "connection_error" ? "无法连接本机工作区服务，请重试。" : "");
    const isInitialBootLoading = (authState.phase === "idle" || authState.phase === "checking") && !errText && busyAction !== "retry";
    if (isInitialBootLoading) {
      return (
        <InitialLoadingView slotName="elves-native-init-screen" isDesktopClient={true} settingsRuntimeBridge={settingsRuntimeBridge} className={className} />
      );
    }
    const recovering = (authState.phase === "recovering" || busyAction === "retry") && !errText;
    return (
      <NativeInitRecoveryView
        recovering={recovering}
        errText={errText}
        retryLoading={busyAction === "retry"}
        onRetry={() => void runBusy("retry", onRetryNative)}
        className={className}
      />
    );
  }

  // 网页 / PWA / Android 首屏连接检查阶段还原基线静态加载与缓存恢复说明（与桌面同根 RC-BOOT-SCREEN-REDESIGN）
  const isRemoteInitialLoading =
    !authState.authenticated && !authState.errorMessage && !settingsOpen && (authState.phase === "idle" || authState.phase === "checking");
  if (isRemoteInitialLoading) {
    return <InitialLoadingView slotName="elves-login-root" settingsRuntimeBridge={settingsRuntimeBridge} className={className} />;
  }

  const effectiveError = isLocked ? LOCKED_MESSAGE : fieldError || authState.errorMessage;
  const statusMessage = isLocked || statusClearedByInput ? "" : authState.statusMessage || "";
  const submitLabel = resolveSubmitLabel(isLocked, isAuthenticating, isChecking, authState.authenticated);

  if (isRemoteReconnect) {
    return (
      <div data-slot="elves-login-root" className={cn("relative min-h-dvh w-full bg-transparent text-[var(--text)]", className)}>
        <RemoteReconnectPanel
          errorMessage={authState.errorMessage}
          busyAction={busyAction}
          onRetry={() => void runBusy("retry", onRetryConnection)}
          onRequestLogout={
            onLogout
              ? () => {
                  setLogoutExpectedDeviceId(authState.deviceId);
                  setLogoutConfirmOpen(true);
                }
              : undefined
          }
        />
        <LoginLogoutConfirmDialog
          open={logoutConfirmOpen}
          isRemoteReconnect={true}
          isAndroidContainer={isAndroidContainer}
          confirmLoading={busyAction === "logout"}
          logoutExpectedDeviceId={logoutExpectedDeviceId}
          onLogout={onLogout}
          onOpenChange={open => {
            setLogoutConfirmOpen(open);
            if (!open) setLogoutExpectedDeviceId(undefined);
          }}
          onClearLogoutState={() => {
            setLogoutConfirmOpen(false);
            setLogoutExpectedDeviceId(undefined);
          }}
          onRunBusyLogout={fn => void runBusy("logout", fn)}
        />
      </div>
    );
  }

  return (
    <div data-slot="elves-login-root" className={cn("relative flex h-full min-h-dvh w-full bg-transparent text-[var(--text)]", className)}>
      <div
        hidden={offlineSettings.loginHidden}
        inert={settingsOpen ? true : undefined}
        aria-hidden={settingsOpen ? "true" : undefined}
        className={cn(PAIR_PAGE_CLASS, offlineSettings.loginHidden ? "hidden" : "flex")}
      >
        <RemoteAccessKeyPanel
          authState={authState}
          accessKey={accessKey}
          keyVisible={keyVisible}
          fieldError={fieldError}
          effectiveError={effectiveError}
          statusMessage={statusMessage}
          submitLabel={submitLabel}
          isLocked={isLocked}
          isAuthenticating={isAuthenticating}
          isChecking={isChecking}
          keyInputRef={keyInputRef}
          settingsBtnRef={settingsBtnRef}
          onChangeKey={value => {
            setAccessKey(value);
            setFieldError("");
            setStatusClearedByInput(true);
          }}
          onTrimKey={() => setAccessKey(prev => prev.trim())}
          onToggleKeyVisible={() => {
            const input = keyInputRef.current;
            const start = input?.selectionStart ?? accessKey.length;
            const end = input?.selectionEnd ?? accessKey.length;
            pendingSelectionRef.current = { start, end };
            setKeyVisible(prev => !prev);
          }}
          onPasteKey={handleKeyPaste}
          onSubmit={e => void handleSubmit(e)}
          onOpenSettings={offlineSettings.openSettings}
        />
      </div>

      {settingsOpen ? <LoginOfflineSettingsOverlay offlineSettings={offlineSettings} settingsRuntimeBridge={settingsRuntimeBridge} /> : null}

      <LoginLogoutConfirmDialog
        open={logoutConfirmOpen}
        isRemoteReconnect={false}
        isAndroidContainer={isAndroidContainer}
        confirmLoading={busyAction === "logout"}
        logoutExpectedDeviceId={logoutExpectedDeviceId}
        onLogout={onLogout}
        onOpenChange={open => {
          setLogoutConfirmOpen(open);
          if (!open) setLogoutExpectedDeviceId(undefined);
        }}
        onClearLogoutState={() => {
          setLogoutConfirmOpen(false);
          setLogoutExpectedDeviceId(undefined);
        }}
        onRunBusyLogout={fn => void runBusy("logout", fn)}
      />
    </div>
  );
}
