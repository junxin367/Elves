import { Badge, type BadgeProps, Button, StateBlock, Switch, cn } from "@elves/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type SharedNotificationSettings, normalizeSharedNotifications } from "../model/sharedSettingsModel";
import type { AndroidNotificationSettingsState, SettingsRuntimeBridge, SettingsSharedRuntimeState } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface AndroidNotificationsSectionProps {
  bridge: SettingsRuntimeBridge;
  /** 登录前打开设置页（未连接服务端时禁用共享通知写入） */
  fromLogin?: boolean;
  className?: string;
}

type NotificationToggleKey = "enabled" | "approval" | "question" | "completed";
type PermissionActionMode = "permission" | "system";
type StatusMeta = { readonly text: string; readonly badge: string; readonly variant: NonNullable<BadgeProps["variant"]> };

const CATEGORY_ITEMS: ReadonlyArray<{ readonly key: Exclude<NotificationToggleKey, "enabled">; readonly label: string }> = [
  { key: "approval", label: "需要批准" },
  { key: "question", label: "需要回答" },
  { key: "completed", label: "执行完成" },
];

const PERMISSION_META: Readonly<Record<string, StatusMeta>> = {
  granted: { text: "系统通知权限已开启", badge: "已开启", variant: "success" },
  // 按 6072e9be6 恢复（LP-0429）：旧位置 assets/harness/features/appearance/dialog.js:1005
  denied: { text: "系统通知权限未开启", badge: "未开启", variant: "danger" },
  prompt: { text: "尚未申请系统通知权限", badge: "待申请", variant: "warning" },
};

const DELIVERY_META: Readonly<Record<string, StatusMeta>> = {
  connected: { text: "通知连接已建立", badge: "已连接", variant: "success" },
  connecting: { text: "通知连接正在建立", badge: "连接中", variant: "info" },
  "permission-required": { text: "通知连接等待系统通知权限", badge: "等待权限", variant: "warning" },
  "auth-required": { text: "通知连接需要重新授权", badge: "需重新授权", variant: "warning" },
  disconnected: { text: "通知连接已断开", badge: "已断开", variant: "danger" },
  unsupported: { text: "当前客户端不支持通知连接", badge: "不支持", variant: "neutral" },
};

// 按 6072e9be6 恢复（LP-0434）：旧位置 assets/harness/features/appearance/dialog.js:751-759,810-818；
// 模块级在途通知操作计数，供左侧设置导航禁用 #appearance-notifications-entry 并拦截切走重入触发并发 read()。
let activeAndroidNotificationOps = 0;
const androidNotificationBusyListeners = new Set<() => void>();

export function getAndroidNotificationOpsCount(): number {
  return activeAndroidNotificationOps;
}

export function subscribeAndroidNotificationBusy(listener: () => void): () => void {
  androidNotificationBusyListeners.add(listener);
  return () => {
    androidNotificationBusyListeners.delete(listener);
  };
}

function notifyAndroidNotificationBusy(): void {
  for (const listener of androidNotificationBusyListeners) {
    try {
      listener();
    } catch {}
  }
}

function formatNotificationError(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code ?? "") : "";
  // 按 6072e9be6 恢复（LP-0435）：旧位置 assets/harness/features/appearance/dialog.js:805-809；
  // 未知错误统一使用通用中文兜底「请稍后重试。」，不得裸露原生异常 message。
  if (code === "unsupported" || code === "timeout") return "当前 Android App 版本不支持或未响应通知设置，请更新 App 后重试。";
  if (code === "permission-denied") return "尚未获得系统通知权限，可前往系统通知设置开启。";
  return "请稍后重试。";
}

function getPermissionMeta(permission: string): StatusMeta {
  return PERMISSION_META[permission] ?? { text: "系统通知权限状态未知", badge: "未知", variant: "neutral" };
}

function getDeliveryMeta(delivery: string, enabled: boolean): StatusMeta {
  if (delivery === "disabled") {
    return enabled ? { text: "通知连接等待启动", badge: "等待启动", variant: "neutral" } : { text: "通知连接已关闭", badge: "已关闭", variant: "neutral" };
  }
  return DELIVERY_META[delivery] ?? { text: "通知连接状态未知", badge: "未知", variant: "neutral" };
}

function buildNotificationSummary(androidState: AndroidNotificationSettingsState, settings: SharedNotificationSettings): string {
  const perm = getPermissionMeta(androidState.permission);
  const del = getDeliveryMeta(androidState.delivery, settings.enabled);
  // 按 6072e9be6 恢复（LP-0429）：旧位置 assets/harness/features/appearance/dialog.js:1016-1019
  const deniedSuffix = androidState.permission === "denied" ? "当前设备暂不接收通知，请开启系统通知权限。" : "";
  const extra = androidState.message ? ` ${androidState.message}` : "";
  return `接收通知${settings.enabled ? "已开启" : "已关闭"}；${perm.text}；${del.text}。${deniedSuffix}${extra}`;
}

async function persistNotificationToggle(
  bridge: SettingsRuntimeBridge,
  key: NotificationToggleKey,
  nextChecked: boolean,
): Promise<{ nextState: AndroidNotificationSettingsState; warning: string }> {
  let saveCompleted = false;
  try {
    // 用户要求：failed 始终固定为 false，仅提交本次修改的通知叶子字段 patch。
    await bridge.sharedSettings.saveSharedSettings({ notifications: { [key]: nextChecked, failed: false } });
    saveCompleted = true;
    const refreshed = await bridge.platform.androidNotifications.read();
    if (!refreshed?.supported) {
      throw Object.assign(new Error("当前 Android App 版本暂不支持通知设置，请更新 App。"), { code: "unsupported" });
    }
    if (key !== "enabled" || !nextChecked) return { nextState: refreshed, warning: "" };
    try {
      const permResult = await bridge.platform.androidNotifications.requestPermission();
      return permResult?.supported
        ? { nextState: permResult, warning: "" }
        : { nextState: refreshed, warning: "通知已开启，但当前 Android App 版本无法申请系统权限，请更新 App。" };
    } catch (permError) {
      return { nextState: refreshed, warning: `通知设置已保存；系统权限请求未完成。${formatNotificationError(permError)}` };
    }
  } catch (error) {
    const sharedSaved =
      saveCompleted || Boolean(typeof error === "object" && error !== null && "sharedSaved" in error && (error as { sharedSaved?: unknown }).sharedSaved);
    const prefix = sharedSaved ? "通知设置已保存，但无法确认当前状态；页面保留上次读取的设置。" : "保存失败，页面保留上次读取的设置。";
    throw Object.assign(new Error(`${prefix}${formatNotificationError(error)}`), { preserveQueue: sharedSaved });
  }
}

interface NotificationSwitchesCardProps {
  settings: SharedNotificationSettings;
  canWriteShared: boolean;
  disabledReason: string;
  busy: boolean;
  onToggle: (key: NotificationToggleKey, nextChecked: boolean) => void;
}

function NotificationSwitchesCard({ settings, canWriteShared, disabledReason, busy, onToggle }: NotificationSwitchesCardProps) {
  const masterDisabled = busy || !canWriteShared;
  const subDisabled = masterDisabled || !settings.enabled;

  return (
    <SettingsSection title="事件偏好" description={disabledReason || undefined}>
      <SettingsCard>
        <SettingRow
          title="接收通知"
          disabled={!canWriteShared}
          control={
            <Switch
              aria-label="接收通知"
              data-notification-setting="enabled"
              checked={settings.enabled}
              disabled={masterDisabled}
              onCheckedChange={checked => onToggle("enabled", Boolean(checked))}
            />
          }
        />
        <div aria-disabled={!settings.enabled || undefined} className={cn("transition-opacity duration-150", !settings.enabled && "opacity-55")}>
          {CATEGORY_ITEMS.map(item => (
            <SettingRow
              key={item.key}
              title={item.label}
              disabled={!canWriteShared || !settings.enabled}
              control={
                <Switch
                  aria-label={item.label}
                  data-notification-setting={item.key}
                  checked={settings[item.key]}
                  disabled={subDisabled}
                  onCheckedChange={checked => onToggle(item.key, Boolean(checked))}
                />
              }
            />
          ))}
        </div>
      </SettingsCard>
    </SettingsSection>
  );
}

interface DeviceStatusCardProps {
  androidState: AndroidNotificationSettingsState;
  settings: SharedNotificationSettings;
  busy: boolean;
  pendingAction: PermissionActionMode | null;
  onAction: (mode: PermissionActionMode) => void;
}

function DeviceStatusCard({ androidState, settings, busy, pendingAction, onAction }: DeviceStatusCardProps) {
  const perm = getPermissionMeta(androidState.permission);
  const delivery = getDeliveryMeta(androidState.delivery, settings.enabled);

  return (
    <SettingsSection title="本机状态">
      <SettingsCard>
        {/* 对齐基线 6072e9be6（features.css:430,1536）：手机端窄列下标题、状态徽章与说明占满整行宽度，双操作按钮移至下方右对齐并支持换行，避免挤压竖排或遮挡徽章。 */}
        <SettingRow
          title="系统通知权限"
          badge={
            <Badge variant={perm.variant} size="sm" dot>
              {perm.badge}
            </Badge>
          }
          description={perm.text}
          stackOnNarrow
          controlClassName="max-[760px]:justify-end"
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {androidState.permission !== "granted" ? (
                <Button
                  variant={androidState.permission === "prompt" ? "primary" : "secondary"}
                  size="md"
                  loading={pendingAction === "permission"}
                  disabled={busy}
                  onClick={() => onAction("permission")}
                >
                  申请通知权限
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="md"
                loading={pendingAction === "system"}
                disabled={busy}
                aria-label="打开系统通知设置"
                onClick={() => onAction("system")}
              >
                打开系统设置
              </Button>
            </div>
          }
        />
        <SettingRow
          title="通知投递连接"
          badge={
            <Badge variant={delivery.variant} size="sm" dot>
              {delivery.badge}
            </Badge>
          }
          description={androidState.message ? `${delivery.text} · ${androidState.message}` : delivery.text}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function useAndroidNotificationsController(bridge: SettingsRuntimeBridge) {
  const isAndroid = bridge.platform.isAndroidContainer;
  const [sharedState, setSharedState] = useState<SettingsSharedRuntimeState>(() => bridge.sharedSettings.getSnapshot());
  const [androidState, setAndroidState] = useState<AndroidNotificationSettingsState | null>(null);
  const [preferNativeSettings, setPreferNativeSettings] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(isAndroid);
  const [readError, setReadError] = useState<string>("");
  const [feedback, setFeedback] = useState<{ text: string; isError: boolean }>({ text: "", isError: false });
  const [busy, setBusy] = useState<boolean>(false);
  const [pendingAction, setPendingAction] = useState<PermissionActionMode | null>(null);

  const opsCountRef = useRef<number>(0);
  const changedVersionRef = useRef<number>(0);
  const queuedStateRef = useRef<AndroidNotificationSettingsState | null>(null);
  const mountedRef = useRef<boolean>(true);

  const beginOp = useCallback(() => {
    opsCountRef.current += 1;
    activeAndroidNotificationOps += 1;
    notifyAndroidNotificationBusy();
    setBusy(true);
  }, []);

  const endOp = useCallback(() => {
    opsCountRef.current = Math.max(0, opsCountRef.current - 1);
    activeAndroidNotificationOps = Math.max(0, activeAndroidNotificationOps - 1);
    notifyAndroidNotificationBusy();
    if (opsCountRef.current > 0) return;
    setBusy(false);
    if (queuedStateRef.current && mountedRef.current) {
      const latest = queuedStateRef.current;
      queuedStateRef.current = null;
      setAndroidState(latest);
      if (latest.settings) setPreferNativeSettings(true);
      setReadError("");
      setFeedback({ text: "", isError: false });
    }
  }, []);

  const loadNativeState = useCallback(async () => {
    if (!isAndroid || activeAndroidNotificationOps > 0) return;
    const versionAtStart = changedVersionRef.current;
    setLoading(true);
    setReadError("");
    beginOp();
    try {
      const value = await bridge.platform.androidNotifications.read();
      if (!mountedRef.current || changedVersionRef.current !== versionAtStart) return;
      queuedStateRef.current = null;
      setAndroidState(value);
      setFeedback({ text: "", isError: false });
    } catch (error) {
      if (!mountedRef.current) return;
      const text = `无法读取通知设置：${formatNotificationError(error)}`;
      setReadError(text);
      setFeedback({ text, isError: true });
    } finally {
      if (mountedRef.current) setLoading(false);
      endOp();
    }
  }, [bridge, isAndroid, beginOp, endOp]);

  useEffect(() => {
    mountedRef.current = true;
    if (!isAndroid) return undefined;
    const syncShared = () => setSharedState({ ...bridge.sharedSettings.getSnapshot() });
    syncShared();
    const unsubShared = bridge.sharedSettings.subscribe(syncShared);
    const unsubNative = bridge.platform.androidNotifications.subscribe(nextState => {
      if (!mountedRef.current) return;
      changedVersionRef.current += 1;
      if (opsCountRef.current > 0) {
        queuedStateRef.current = nextState;
      } else {
        setAndroidState(nextState);
        if (nextState.settings) setPreferNativeSettings(true);
        setLoading(false);
        // 按 6072e9be6 恢复（LP-0435）：收到原生通知推送摘要后立即清除陈旧的读取或打开系统设置错误，恢复展示最新摘要。
        setReadError("");
        setFeedback({ text: "", isError: false });
      }
    });
    void loadNativeState();
    return () => {
      mountedRef.current = false;
      unsubShared();
      unsubNative();
    };
  }, [bridge, isAndroid, loadNativeState]);

  const handleToggle = useCallback(
    async (key: NotificationToggleKey, nextChecked: boolean, canWrite: boolean) => {
      if (!androidState?.supported || !canWrite || opsCountRef.current > 0) return;
      beginOp();
      try {
        const { nextState, warning } = await persistNotificationToggle(bridge, key, nextChecked);
        if (!mountedRef.current) return;
        setSharedState({ ...bridge.sharedSettings.getSnapshot() });
        queuedStateRef.current = null;
        setPreferNativeSettings(false);
        setAndroidState(nextState);
        setFeedback({ text: warning, isError: Boolean(warning) });
      } catch (error) {
        if (!mountedRef.current) return;
        const preserveQueue = Boolean(
          typeof error === "object" && error !== null && "preserveQueue" in error && (error as { preserveQueue?: unknown }).preserveQueue,
        );
        if (!preserveQueue) queuedStateRef.current = null;
        setFeedback({ text: error instanceof Error ? error.message : "保存失败，请稍后重试。", isError: true });
      } finally {
        endOp();
      }
    },
    [androidState?.supported, bridge, beginOp, endOp],
  );

  const handlePermissionAction = useCallback(
    async (mode: PermissionActionMode) => {
      if (!androidState?.supported || opsCountRef.current > 0) return;
      setPendingAction(mode);
      beginOp();
      try {
        const result =
          mode === "permission"
            ? await bridge.platform.androidNotifications.requestPermission()
            : await bridge.platform.androidNotifications.openSystemSettings();
        if (!mountedRef.current) return;
        if (result?.supported) {
          queuedStateRef.current = null;
          setAndroidState(result);
          setFeedback({ text: "", isError: false });
        } else {
          setFeedback({ text: "当前 Android App 版本暂不支持通知设置，请更新 App。", isError: true });
        }
      } catch (error) {
        if (mountedRef.current) {
          const prefix = mode === "permission" ? "申请通知权限失败" : "打开系统通知设置失败";
          setFeedback({ text: `${prefix}：${formatNotificationError(error)}`, isError: true });
        }
      } finally {
        setPendingAction(null);
        endOp();
      }
    },
    [androidState?.supported, bridge, beginOp, endOp],
  );

  return {
    sharedState,
    androidState,
    preferNativeSettings,
    loading,
    readError,
    feedback,
    busy,
    pendingAction,
    loadNativeState,
    handleToggle,
    handlePermissionAction,
  };
}

/**
 * 设置子页：设备工具 → 通知事件（仅 Android 容器显示）。
 * - 用户要求设置口径一致：共享的通知偏好与当前设备的系统通知权限、通知连接状态须分别说明；
 * - 总开关与三项子开关（approval / question / completed，failed 固定 false）写入服务端 /api/settings/shared；
 * - 实时读取并订阅 bridge.platform.androidNotifications，展示本机系统通知权限、投递连接状态及权限操作入口。
 */
export function AndroidNotificationsSection({ bridge, fromLogin = false, className }: AndroidNotificationsSectionProps) {
  const {
    sharedState,
    androidState,
    preferNativeSettings,
    loading,
    readError,
    feedback,
    busy,
    pendingAction,
    loadNativeState,
    handleToggle,
    handlePermissionAction,
  } = useAndroidNotificationsController(bridge);

  const effectiveSettings = useMemo<SharedNotificationSettings>(() => {
    // 按 6072e9be6 恢复（LP-0435）：原生推送携带最新 settings 时优先用于状态摘要，避免被旧共享快照覆盖。
    if (preferNativeSettings && androidState?.settings) {
      return normalizeSharedNotifications(androidState.settings);
    }
    if (sharedState.ready && sharedState.settings.notifications !== undefined) {
      return normalizeSharedNotifications(sharedState.settings.notifications);
    }
    return normalizeSharedNotifications(androidState?.settings);
  }, [preferNativeSettings, sharedState, androidState]);

  if (!bridge.platform.isAndroidContainer) return null;

  const connected = !fromLogin && bridge.platform.isConnected();
  const canWriteShared = connected && !bridge.platform.readOnly() && bridge.sharedSettings.sharedSettingsWritable() && sharedState.notificationsReady;
  const disabledReason = fromLogin
    ? "登录并连接到 Harness 服务后可修改通知偏好。"
    : !connected
      ? "当前离线，连接服务后可修改通知偏好。"
      : bridge.platform.readOnly() || !bridge.sharedSettings.sharedSettingsWritable()
        ? "当前为只读模式，不可修改通知偏好。"
        : !sharedState.notificationsReady
          ? "等待服务端同步通知设置后可调整开关。"
          : "";

  const summaryText = feedback.text || (androidState?.supported ? buildNotificationSummary(androidState, effectiveSettings) : "");

  return (
    <div data-testid="settings-section-android-notifications" className={cn("appearance-subpage flex flex-col", className)}>
      <header className="mb-3.5 flex flex-col max-[760px]:mb-2.5">
        <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">通知事件</h2>
        <p className="mt-1 mb-0 text-[0.85714rem] leading-[1.5] text-fg-secondary">
          接收通知和事件类型由同一 Harness 的各客户端共用；系统通知权限与通知连接状态以当前设备为准。
        </p>
      </header>

      {loading && !androidState ? (
        <StateBlock kind="loading" density="compact" title="正在读取通知设置…" />
      ) : readError && !androidState ? (
        <StateBlock
          kind="error"
          density="compact"
          title="无法读取通知设置"
          description={readError}
          actions={
            <Button variant="secondary" size="sm" onClick={() => void loadNativeState()}>
              重试
            </Button>
          }
        />
      ) : androidState && !androidState.supported ? (
        <StateBlock kind="permission" density="compact" title="暂不支持通知设置" description="当前 Android App 版本暂不支持通知设置，请更新 App。" />
      ) : androidState ? (
        <div className="flex flex-col gap-6">
          <NotificationSwitchesCard
            settings={effectiveSettings}
            canWriteShared={canWriteShared}
            disabledReason={disabledReason}
            busy={busy}
            onToggle={(key, nextChecked) => void handleToggle(key, nextChecked, canWriteShared)}
          />
          <DeviceStatusCard
            androidState={androidState}
            settings={effectiveSettings}
            busy={busy}
            pendingAction={pendingAction}
            onAction={mode => void handlePermissionAction(mode)}
          />
          {summaryText ? (
            <p
              role={feedback.isError ? "alert" : "status"}
              aria-live="polite"
              className={cn(
                "m-0 px-0.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.5] break-words",
                feedback.isError ? "text-danger-text" : "text-muted",
              )}
            >
              {summaryText}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
