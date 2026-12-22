import { Button, DraftInput, Segmented, type SegmentedOption, Select, type SelectOption, cn, showToast } from "@elves/ui";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { APPEARANCE_BOUNDS, PROJECT_THREAD_LIMITS, type ProjectThreadLimit, parseAppearanceNumberInput } from "../model/appearanceModel";
import {
  type GeneralDisplaySettings,
  type GeneralSendSettings,
  type SendShortcutMode,
  type SessionSendMode,
  formatSendShortcutLabels,
  formatSessionSendModeLabels,
  isMacShortcutPlatform,
  normalizeGeneralDisplaySettings,
  normalizeGeneralSendSettings,
  normalizeSendShortcut,
  normalizeSessionSendMode,
} from "../model/sharedSettingsModel";
import type { PwaCacheState, SettingsAppearanceRuntimeState, SettingsRuntimeBridge, SettingsSharedRuntimeState } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface GeneralSectionProps {
  bridge: SettingsRuntimeBridge;
  /** 登录前进入设置页：禁用依赖服务连接的共享设置并说明原因 */
  fromLogin?: boolean;
  /** 外部递增令牌：> 0 且变化时滚动到「会话发送」分组并聚焦发送快捷键分段器 */
  focusSendShortcutToken?: number;
  /** 平台覆写（用于测试与跨平台预览确定性展示 ⌘+Enter / Ctrl+Enter） */
  isMacPlatform?: boolean;
  className?: string;
}

const PROJECT_THREAD_LIMIT_OPTIONS: ReadonlyArray<SelectOption<string>> = PROJECT_THREAD_LIMITS.map(limit => ({
  value: String(limit),
  label: `${limit}个`,
}));

const SESSION_SEND_MODE_OPTIONS: ReadonlyArray<SegmentedOption<SessionSendMode>> = [
  { value: "queue", label: "排队方式" },
  { value: "steer", label: "引导方式" },
];

function formatError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

async function saveSharedLeaf(
  bridge: SettingsRuntimeBridge,
  patch: Record<string, unknown>,
  onSync: () => void,
  errorFallback: string,
  afterSave?: () => void,
): Promise<boolean> {
  try {
    // 仅提交叶子字段 patch，防止覆盖同服务其他客户端已更新的共享项。
    await bridge.sharedSettings.saveSharedSettings(patch);
    afterSave?.();
    onSync();
    return true;
  } catch (error) {
    onSync();
    showToast(formatError(error, errorFallback), { variant: "danger" });
    return false;
  }
}

interface BoundNumberRowProps {
  id: string;
  title: string;
  description: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  value: number;
  errorMessage: string;
  disabled?: boolean;
  busy?: boolean;
  onCommit: (nextValue: number) => boolean | void | Promise<boolean | void>;
}

// 用户要求设置页定宽带单位数字输入框桌面端统一为 120px（360px～760px 线性收缩），改动即保存且不依赖返回或“完成”按钮。
function BoundNumberRow({ id, title, description, unit, min, max, step, value, errorMessage, disabled = false, busy = false, onCommit }: BoundNumberRowProps) {
  const [error, setError] = useState<string>("");

  return (
    <SettingRow
      title={title}
      description={description}
      error={error}
      disabled={disabled}
      stackOnNarrow
      control={
        <DraftInput<number>
          id={id}
          unit={unit}
          width={120}
          size="md"
          min={min}
          max={max}
          step={step}
          disabled={disabled || busy}
          aria-label={title}
          aria-description={`输入 ${min}～${max}${unit}，按 Enter 或离开输入框应用`}
          data-appearance-escape="restore"
          value={String(value)}
          parse={raw => {
            const parsed = parseAppearanceNumberInput(raw, { min, max, clampToMax: false });
            if (!parsed.valid || parsed.value === null) {
              return { valid: false, error: errorMessage };
            }
            return { valid: true, value: parsed.value, normalizedDraft: String(parsed.value) };
          }}
          onErrorChange={setError}
          onCommit={nextValue => {
            if (nextValue === value) return;
            return onCommit(nextValue);
          }}
        />
      }
    />
  );
}

interface GeneralCardBaseProps {
  bridge: SettingsRuntimeBridge;
  sharedWritable: boolean;
  onSync: () => void;
}

interface GeneralDisplayCardProps extends GeneralCardBaseProps {
  displayValues: GeneralDisplaySettings;
}

function GeneralDisplayCard({ bridge, displayValues, sharedWritable, onSync }: GeneralDisplayCardProps) {
  const { conversationWidth: widthBounds, liveThreadCacheLimit: cacheBounds } = APPEARANCE_BOUNDS;
  const [savingKey, setSavingKey] = useState<"width" | "limit" | null>(null);

  const runSave = async (key: "width" | "limit", patch: Record<string, unknown>, errorFallback: string, afterSave: () => void): Promise<boolean> => {
    if (!sharedWritable || savingKey === key) return false;
    setSavingKey(key);
    const ok = await saveSharedLeaf(bridge, patch, onSync, errorFallback, afterSave);
    setSavingKey(prev => (prev === key ? null : prev));
    return ok;
  };

  return (
    <SettingsSection title="会话显示">
      <SettingsCard>
        <BoundNumberRow
          id="appearance-conversation-width"
          title="会话正文宽度上限"
          description="默认 950px，仅在右侧可用空间不足时自动收窄。"
          unit="px"
          min={widthBounds.min}
          max={widthBounds.max}
          step={10}
          value={displayValues.conversationWidth}
          errorMessage={`请输入 ${widthBounds.min}～${widthBounds.max}px 的整数。`}
          disabled={!sharedWritable}
          busy={savingKey === "width"}
          onCommit={nextValue =>
            runSave("width", { conversationWidth: nextValue }, "保存会话正文宽度上限失败。", () => {
              bridge.appearance.updateState({ conversationWidth: nextValue });
              bridge.appearance.applyAppearance(false);
            })
          }
        />
        <SettingRow
          title="每个项目显示会话数"
          disabled={!sharedWritable}
          stackOnNarrow
          control={
            <Select
              id="appearance-project-thread-limit"
              ariaLabel="每个项目显示会话数"
              size="md"
              width={120}
              disabled={!sharedWritable || savingKey === "limit"}
              options={PROJECT_THREAD_LIMIT_OPTIONS}
              value={String(displayValues.projectThreadLimit)}
              onValueChange={rawValue => {
                const parsed = Number(rawValue) as ProjectThreadLimit;
                if (!PROJECT_THREAD_LIMITS.includes(parsed) || parsed === displayValues.projectThreadLimit) return;
                void runSave("limit", { projectThreadLimit: parsed }, "保存每个项目显示会话数失败。", () => {
                  bridge.appearance.updateState({ projectThreadLimit: parsed });
                  bridge.hostActions.renderSidebar();
                });
              }}
            />
          }
        />
        {/* 用户要求（2026-12-09）：常规设置中原“快速切换保留会话数”更名为“会话缓存数”，默认 4 个（范围 1～20 个），仅保存于当前客户端；副标题明确内存中保留最近打开的空闲会话且执行中始终保留。（LP-0432 按 6072e9be6 恢复） */}
        <BoundNumberRow
          id="appearance-live-thread-limit"
          title="会话缓存数"
          description={`默认 ${cacheBounds.default} 个，仅保存于当前客户端。内存中保留最近打开的空闲会话，切回直接显示并后台同步；执行中始终保留。`}
          unit="个"
          min={cacheBounds.min}
          max={cacheBounds.max}
          step={1}
          value={displayValues.liveThreadCacheLimit}
          errorMessage={`请输入 ${cacheBounds.min}～${cacheBounds.max} 个的整数。`}
          onCommit={nextValue => {
            // 用户要求：会话缓存数仅保存于当前客户端，修改后立即落盘并裁剪超出上限的内存空闲会话。（LP-0432 按 6072e9be6 恢复）
            bridge.appearance.updateState({ liveThreadCacheLimit: nextValue });
            bridge.appearance.applyAppearance(true);
            bridge.hostActions.pruneLiveThreadStores(bridge.platform.authorizationScope());
            onSync();
          }}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

interface GeneralSendCardProps extends GeneralCardBaseProps {
  sendValues: GeneralSendSettings;
  connected: boolean;
  isMac: boolean;
  sendSectionRef: RefObject<HTMLDivElement | null>;
  sendShortcutRef: RefObject<HTMLDivElement | null>;
}

// 用户要求 / 用户拍板（UIP-0241 / A27 / OPT-010 + OPT-003 审定稿，对齐 style.css:4299-4308）：
// - 常规页「会话发送」分段切换器外框保持 min-height: 36px（1px×2 边框 + 2px×2 内边距 + 30px 项高），
//   并用块级 .appearance-send-control-slot 包裹，避免被 SettingRow 外层 flex 块化为 display: flex 而偏离桌面 display: inline-flex；
// - 手机端（<=760px）外层槽位撑满 100% 宽度，分段切换器切为两列等宽 grid 紧凑布局。
// 须与 workspace-app.css（:root[data-has-background="true"] [role="tablist"][data-size]）同步核对。
const SEND_CONTROL_SLOT_CLASS = "appearance-send-control-slot block shrink-0 leading-none max-[760px]:w-full max-[760px]:max-w-full";
const SEND_SEGMENTED_CLASS =
  "min-h-[var(--control-height-md,36px)] shrink-0 align-top max-[760px]:grid max-[760px]:w-full max-[760px]:grid-cols-2 [&>button]:h-[30px] [&>button]:px-[11px] [&>button]:text-[length:var(--control-font-size-md,13px)] [&>button]:leading-none [&>button]:max-[760px]:w-full [&>button]:max-[760px]:min-w-0 [&>button]:max-[760px]:px-2";

function GeneralSendCard({ bridge, sendValues, connected, sharedWritable, isMac, sendSectionRef, sendShortcutRef, onSync }: GeneralSendCardProps) {
  const [pending, setPending] = useState<Partial<GeneralSendSettings>>({});
  // 用户要求（OPT-010 + OPT-003）：常规页「会话发送」分组使用公共分段切换器（36px 等高对齐），修改即保存并存入服务端共享设置；
  // 连接旧版服务（未声明对应 capabilities）时禁用并显示更新提示；离线/只读态禁用但保留正常副标题说明。（LP-0436 按 6072e9be6 恢复）
  const shortcutUnsupported = connected && bridge.platform.capabilities.sendShortcut !== true;
  const modeUnsupported = connected && bridge.platform.capabilities.sessionSendMode !== true;
  const activeShortcut = pending.sendShortcut ?? sendValues.sendShortcut;
  const activeMode = pending.sessionSendMode ?? sendValues.sessionSendMode;

  const shortcutOptions = useMemo<ReadonlyArray<SegmentedOption<SendShortcutMode>>>(
    () => [
      { value: "enter", label: "Enter" },
      { value: "ctrl_enter", label: formatSendShortcutLabels("ctrl_enter", { isMac }).ctrlEnterOptionLabel },
    ],
    [isMac],
  );

  const commitSendField = async <K extends keyof GeneralSendSettings>(field: K, value: GeneralSendSettings[K], errorFallback: string) => {
    if (!sharedWritable || pending[field] !== undefined || value === sendValues[field]) return;
    setPending(prev => ({ ...prev, [field]: value }));
    await saveSharedLeaf(bridge, { [field]: value }, onSync, errorFallback, () => bridge.hostActions.updateComposer());
    setPending(prev => ({ ...prev, [field]: undefined }));
  };

  return (
    <div ref={sendSectionRef}>
      <SettingsSection id="appearance-send-section" title="会话发送">
        <SettingsCard>
          <SettingRow
            title="发送快捷键"
            description={shortcutUnsupported ? "当前服务版本暂不支持切换，请更新服务。" : formatSendShortcutLabels(activeShortcut, { isMac }).settingSummary}
            disabled={!sharedWritable || shortcutUnsupported}
            stackOnNarrow
            control={
              <div className={SEND_CONTROL_SLOT_CLASS}>
                <Segmented
                  ref={sendShortcutRef}
                  ariaLabel="发送快捷键"
                  size="md"
                  className={SEND_SEGMENTED_CLASS}
                  disabled={!sharedWritable || shortcutUnsupported || pending.sendShortcut !== undefined}
                  options={shortcutOptions}
                  value={activeShortcut}
                  onValueChange={value => {
                    if (!shortcutUnsupported) void commitSendField("sendShortcut", normalizeSendShortcut(value), "保存发送快捷键失败。");
                  }}
                />
              </div>
            }
          />
          <SettingRow
            title="发送当前"
            description={modeUnsupported ? "当前服务版本暂不支持切换，请更新服务。" : formatSessionSendModeLabels(activeMode, { isMac }).settingSummary}
            disabled={!sharedWritable || modeUnsupported}
            stackOnNarrow
            control={
              <div className={SEND_CONTROL_SLOT_CLASS}>
                <Segmented
                  ariaLabel="发送当前"
                  size="md"
                  className={SEND_SEGMENTED_CLASS}
                  disabled={!sharedWritable || modeUnsupported || pending.sessionSendMode !== undefined}
                  options={SESSION_SEND_MODE_OPTIONS}
                  value={activeMode}
                  onValueChange={value => {
                    if (!modeUnsupported) void commitSendField("sessionSendMode", normalizeSessionSendMode(value), "保存会话发送方式失败。");
                  }}
                />
              </div>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}

function PwaCacheBanner({ bridge }: { bridge: SettingsRuntimeBridge }) {
  const [pwaState, setPwaState] = useState<PwaCacheState>(() => bridge.platform.pwaState());
  const [retrying, setRetrying] = useState<boolean>(false);

  useEffect(() => {
    setPwaState(bridge.platform.pwaState());
    return bridge.platform.subscribePwaState(setPwaState);
  }, [bridge]);

  const visible = pwaState.status !== "ready" && pwaState.status !== "unsupported";

  const handleRetry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await bridge.platform.retryPwaCache();
      setPwaState(bridge.platform.pwaState());
    } catch (error) {
      showToast(formatError(error, "缓存检查失败，请稍后重试。"), { variant: "danger" });
    } finally {
      setRetrying(false);
    }
  };

  if (!visible) {
    return <div id="appearance-cache-state" role="status" aria-live="polite" hidden className="hidden" />;
  }

  // 用户要求：离线缓存提示独立置于常规页卡片外底部，长文案弹性折行且绝不挤压右侧重试按钮。
  return (
    <div
      id="appearance-cache-state"
      role="status"
      aria-live="polite"
      className="flex items-center justify-between gap-3 rounded-[12px] border border-[color-mix(in_srgb,var(--warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3.5 py-2.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.5] text-fg"
    >
      <span className="min-w-0 flex-1 break-words">{pwaState.message}</span>
      {pwaState.retryable ? (
        <Button variant="secondary" size="sm" loading={retrying} aria-label="重新检查离线页面缓存" onClick={() => void handleRetry()}>
          重试
        </Button>
      ) : null}
    </div>
  );
}

/**
 * 设置子页：个人 → 常规（改动即保存）。
 * - 「会话显示」与「会话发送」分组采用独立设置卡片，修改共享项仅提交叶子 patch；
 * - 离线或登录前自动锁定共享项并说明原因，本地「会话缓存数」仍可独立修改。
 */
export function GeneralSection({ bridge, fromLogin = false, focusSendShortcutToken, isMacPlatform, className }: GeneralSectionProps) {
  const isMac = isMacPlatform ?? isMacShortcutPlatform();
  const [appearanceState, setAppearanceState] = useState<SettingsAppearanceRuntimeState>(() => bridge.appearance.getState());
  const [sharedState, setSharedState] = useState<SettingsSharedRuntimeState>(() => bridge.sharedSettings.getSnapshot());
  const sendSectionRef = useRef<HTMLDivElement | null>(null);
  const sendShortcutRef = useRef<HTMLDivElement | null>(null);
  const lastFocusTokenRef = useRef<number>(0);

  const syncFromBridge = useCallback(() => {
    setAppearanceState({ ...bridge.appearance.getState() });
    setSharedState({ ...bridge.sharedSettings.getSnapshot() });
  }, [bridge]);

  useEffect(() => {
    syncFromBridge();
    return bridge.sharedSettings.subscribe(syncFromBridge);
  }, [bridge, syncFromBridge]);

  // 响应快捷键页「修改发送快捷键」跳转：滚动至「会话发送」分组并聚焦发送快捷键分段器。
  useEffect(() => {
    if (!focusSendShortcutToken || focusSendShortcutToken === lastFocusTokenRef.current) return;
    lastFocusTokenRef.current = focusSendShortcutToken;
    const reduced = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    sendSectionRef.current?.scrollIntoView?.({ block: "nearest", behavior: reduced ? "auto" : "smooth" });
    const tabs = Array.from(sendShortcutRef.current?.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)') ?? []);
    (tabs.find(item => item.tabIndex === 0) ?? tabs[0])?.focus({ preventScroll: true });
  }, [focusSendShortcutToken]);

  const sharedRaw = sharedState.ready ? sharedState.settings : {};
  const displayValues = normalizeGeneralDisplaySettings({
    conversationWidth: sharedRaw.conversationWidth ?? appearanceState.conversationWidth,
    projectThreadLimit: sharedRaw.projectThreadLimit ?? appearanceState.projectThreadLimit,
    liveThreadCacheLimit: appearanceState.liveThreadCacheLimit,
  });
  const sendValues = normalizeGeneralSendSettings({
    sendShortcut: sharedState.settings.sendShortcut,
    sessionSendMode: sharedState.settings.sessionSendMode,
  });

  const connected = !fromLogin && bridge.platform.isConnected();
  const sharedWritable = connected && !bridge.platform.readOnly() && bridge.sharedSettings.sharedSettingsWritable();
  const disabledReason = fromLogin
    ? "登录并连接到 Harness 服务后可修改跨端共享设置；「会话缓存数」仍保存在当前客户端。"
    : !connected
      ? "当前离线，连接服务后可修改跨端共享设置；「会话缓存数」仍保存在当前客户端。"
      : sharedWritable
        ? ""
        : "当前处于只读模式，跨端共享设置已锁定。";

  return (
    <div data-testid="settings-section-general" className={cn("flex flex-col", className)}>
      <header className={cn("flex flex-col", disabledReason ? "mb-3.5 max-[760px]:mb-2.5" : "mb-9 max-[760px]:mb-8")}>
        <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">常规</h2>
        {disabledReason ? (
          <p role="status" className="mt-1 mb-0 text-[0.85714rem] leading-[1.5] text-fg-secondary">
            {disabledReason}
          </p>
        ) : null}
      </header>

      <div className="flex flex-col gap-[30px] max-[760px]:gap-6">
        <GeneralDisplayCard bridge={bridge} displayValues={displayValues} sharedWritable={sharedWritable} onSync={syncFromBridge} />
        <GeneralSendCard
          bridge={bridge}
          sendValues={sendValues}
          connected={connected}
          sharedWritable={sharedWritable}
          isMac={isMac}
          sendSectionRef={sendSectionRef}
          sendShortcutRef={sendShortcutRef}
          onSync={syncFromBridge}
        />
        <PwaCacheBanner bridge={bridge} />
      </div>
    </div>
  );
}
