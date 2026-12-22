import { Button, ConfirmDialog, type ConfirmDialogTone, Icon, RevalidatingContainer, StateBlock, StateStage, Tooltip, showToast } from "@elves/ui";
import { useCallback, useMemo, useState } from "react";
import { AuthorizedDevicesCard } from "./AuthorizedDevicesCard";
import { CoreConfigCard } from "./CoreConfigCard";
import { NgrokSecondaryCard } from "./NgrokSecondaryCard";
import { PrimaryTunnelCard } from "./PrimaryTunnelCard";
import { RemoteAccessSkeleton } from "./RemoteAccessSkeleton";
import {
  DEFAULT_LIMITED_DEVICE_SESSION_HOURS,
  type RemoteAccessApiAdapter,
  type RemoteAccessDevice,
  createDefaultRemoteAccessApiAdapter,
  resolvePrimaryTabChange,
  validateAccessKey,
  validateRemoteAccessFieldErrors,
} from "./remoteAccessModel";
import { REMOTE_PANEL_SURFACE_CLASS } from "./remoteAccessStyles";
import { useRemoteAccessActions } from "./useRemoteAccessActions";
import { useRemoteAccessState } from "./useRemoteAccessState";

export interface RemoteAccessPageProps {
  /** 可注入自定义本机 API 适配器（便于测试 Mock 或宿主桥接）；默认严格调用同源 /api/desktop/remote-access/* */
  adapter?: RemoteAccessApiAdapter;
  /** 显式覆盖本机工作区客户端判定；省略时使用 adapter.isDesktopClient() */
  isDesktopClient?: boolean;
  /** 非本机权限受阻态的可选返回操作回调 */
  onNavigateBack?: () => void;
  /** 可选剪贴板写入覆写 */
  onCopyText?: (value: string) => Promise<boolean> | boolean;
  /** 测试环境可关闭定时轮询 */
  disablePolling?: boolean;
}

type PendingConfirm = { kind: "replaceKey"; nextKey: string } | { kind: "revokeDevice"; device: RemoteAccessDevice };

interface ConfirmDialogState {
  open: boolean;
  payload: PendingConfirm | null;
}

function buildConfirmDialogConfig(payload: PendingConfirm | null): { title: string; description: string; tone: ConfirmDialogTone; confirmLabel: string } {
  if (!payload) {
    return { title: "", description: "", tone: "info", confirmLabel: "确认" };
  }
  switch (payload.kind) {
    case "replaceKey":
      return {
        title: "更换访问密钥",
        description: "更换访问密钥会使所有已授权设备失效，需要重新输入新密钥。继续？",
        tone: "danger",
        confirmLabel: "保存新密钥",
      };
    case "revokeDevice":
      return {
        title: "撤销设备授权",
        description: `撤销「${payload.device.name || "未命名设备"}」的授权？此设备将立即失去会话访问权限。`,
        tone: "danger",
        confirmLabel: "撤销",
      };
  }
}

/**
 * 远程会话配置页（用户要求远程会话配置保留在 Elves 本机 Harness 中，不放进独立代理管理器）：
 * 仅在 Elves 本机客户端主导航显示，调用本机独占接口 /api/desktop/remote-access/*；
 * 严格对齐 6072e9be6 三段分区结构：远程会话网页、公网入口（含 zrok 下的 ngrok 第二线路）、访问密钥与设备授权。
 */
function useRemoteAccessConfirm(params: {
  readonly actions: ReturnType<typeof useRemoteAccessActions>;
  readonly accessKeyConfigured: boolean | undefined;
  readonly keyValue: string;
  readonly mountedRef: { readonly current: boolean };
}) {
  const { actions, accessKeyConfigured, keyValue, mountedRef } = params;
  // 统一危险/重要确认弹窗状态（保留退场期间文案不闪空，DESIGN.md 第 99.4 条）
  const [confirmState, setConfirmState] = useState<ConfirmDialogState>({ open: false, payload: null });
  const [confirmBusy, setConfirmBusy] = useState(false);
  const confirmDialogConfig = useMemo(() => buildConfirmDialogConfig(confirmState.payload), [confirmState.payload]);

  const handleRequestSaveKey = useCallback(() => {
    const nextKey = keyValue.trim();
    const error = validateAccessKey(nextKey);
    if (error) {
      showToast(error, { variant: "danger" });
      return;
    }
    if (accessKeyConfigured !== false) {
      setConfirmState({ open: true, payload: { kind: "replaceKey", nextKey } });
      return;
    }
    void actions.executeSaveKey(nextKey);
  }, [accessKeyConfigured, actions, keyValue]);

  const handleConfirmAction = useCallback(async () => {
    const payload = confirmState.payload;
    if (!payload) return;
    setConfirmBusy(true);
    try {
      if (payload.kind === "replaceKey") {
        await actions.executeSaveKey(payload.nextKey);
      } else if (payload.kind === "revokeDevice") {
        await actions.executeRevokeDevice(payload.device);
      }
    } finally {
      if (mountedRef.current) {
        setConfirmBusy(false);
        setConfirmState(prev => ({ ...prev, open: false }));
      }
    }
  }, [actions, confirmState.payload, mountedRef]);

  return { confirmState, setConfirmState, confirmBusy, confirmDialogConfig, handleRequestSaveKey, handleConfirmAction };
}

export function RemoteAccessPage({
  adapter: injectedAdapter,
  isDesktopClient: desktopOverride,
  onNavigateBack,
  onCopyText,
  disablePolling = false,
}: RemoteAccessPageProps) {
  const defaultAdapter = useMemo(() => createDefaultRemoteAccessApiAdapter(), []);
  const adapter = injectedAdapter ?? defaultAdapter;
  const desktopAllowed = desktopOverride ?? adapter.isDesktopClient();

  const state = useRemoteAccessState({ adapter, desktopAllowed, disablePolling });
  const actions = useRemoteAccessActions({ adapter, state, onCopyText });

  const fieldErrors = useMemo(() => validateRemoteAccessFieldErrors(state.settings), [state.settings]);
  const { confirmState, setConfirmState, confirmBusy, confirmDialogConfig, handleRequestSaveKey, handleConfirmAction } = useRemoteAccessConfirm({
    actions,
    accessKeyConfigured: state.credentials?.accessKeyConfigured,
    keyValue: state.keyValue,
    mountedRef: state.refs.mountedRef,
  });

  const devices = Array.isArray(state.status?.devices) ? state.status.devices : [];

  // 仅 macOS Overlay 标题栏桌面端开启拖拽属性，Windows/Web/Android 禁止通过页面标题拖动窗口。
  const macDragRegion = typeof document !== "undefined" && document.documentElement.dataset.platform === "macos" ? "" : undefined;

  return (
    <section
      aria-label="远程会话"
      data-testid="remote-access-page"
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-bg px-[clamp(20px,4vw,56px)] pt-7 pb-10 text-fg max-[760px]:px-4 max-[760px]:pt-5 max-[760px]:pb-8"
    >
      <div className="mx-auto flex w-full max-w-[1000px] flex-1 flex-col">
        <header data-tauri-drag-region={macDragRegion} className="mb-6 flex flex-wrap items-center justify-between gap-4">
          <div data-tauri-drag-region={macDragRegion} className="flex min-w-0 items-center gap-2.5">
            <h1 data-tauri-drag-region={macDragRegion} className="m-0 text-[1.5rem] font-semibold leading-[1.3] text-fg">
              远程会话
            </h1>

            {!state.permissionDenied ? (
              <Tooltip content="刷新远程会话状态">
                <Button
                  variant="plain"
                  size="sm"
                  iconOnly
                  loading={state.manualRefreshing}
                  disabled={state.initialLoading}
                  aria-label="刷新远程会话状态"
                  onClick={() => void state.refresh({ manual: true })}
                  className="text-muted hover:enabled:text-fg"
                >
                  <Icon name="refresh" size={16} />
                </Button>
              </Tooltip>
            ) : null}
          </div>
        </header>

        {state.permissionDenied ? (
          <StateStage>
            <StateBlock
              kind="permission"
              title="仅限 Elves 本机工作区使用"
              description={state.permissionMessage}
              actions={
                onNavigateBack ? (
                  <Button variant="secondary" size="md" onClick={onNavigateBack}>
                    返回会话
                  </Button>
                ) : undefined
              }
            />
          </StateStage>
        ) : state.initialLoading ? (
          <RemoteAccessSkeleton />
        ) : !state.status && state.loadError ? (
          <StateStage>
            <StateBlock
              kind="error"
              title="无法读取远程会话状态"
              description={state.loadError}
              actions={
                <Button variant="primary" size="md" loading={state.manualRefreshing} onClick={() => void state.refresh({ manual: true })}>
                  重新加载
                </Button>
              }
            />
          </StateStage>
        ) : (
          <RevalidatingContainer revalidating={state.manualRefreshing} bodyClassName="flex flex-col gap-4">
            {state.loadError ? (
              <div
                role="alert"
                data-testid="remote-access-error-banner"
                className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control,8px)] border border-danger/35 bg-danger/10 px-4 py-3 text-[0.92857rem] leading-[1.5] text-danger-text"
              >
                <span className="min-w-0 flex-1 break-words">{state.loadError}</span>
                <Button variant="secondary" size="sm" loading={state.manualRefreshing} onClick={() => void state.refresh({ manual: true })}>
                  重试
                </Button>
              </div>
            ) : null}

            {/* 用户要求：远程会话使用 1000px 单卡三分区结构（由分隔线划分三个业务区），不拆分为三张独立圆角卡片。 */}
            <div data-workspace-surface="card" className={REMOTE_PANEL_SURFACE_CLASS}>
              <CoreConfigCard
                settings={state.settings}
                portText={state.portText}
                expiryText={state.expiryText}
                fieldErrors={fieldErrors}
                serviceError={state.status?.error}
                busy={state.busy}
                activeAction={state.activeAction}
                onToggleWebService={actions.handleToggleWebService}
                onSaveServiceSettings={actions.handleSaveServiceSettings}
                onBindHostChange={value => {
                  state.refs.settingsDirtyRef.current = true;
                  state.setSettings(prev => ({ ...prev, bindHost: value.trim() }));
                }}
                onPortTextChange={value => {
                  state.refs.settingsDirtyRef.current = true;
                  state.setPortText(value);
                  state.setSettings(prev => ({ ...prev, port: value.trim() === "" ? Number.NaN : Number(value) }));
                }}
                onExpiryEnabledChange={enabled => {
                  state.refs.settingsDirtyRef.current = true;
                  const nextHours = enabled ? DEFAULT_LIMITED_DEVICE_SESSION_HOURS : 0;
                  if (enabled) state.setExpiryText(String(nextHours));
                  state.setSettings(prev => ({ ...prev, deviceSessionHours: nextHours }));
                }}
                onExpiryTextChange={value => {
                  // 按 6072e9be6 恢复（LP-0659）：旧位置 assets/harness/features/remote-access.js；设备授权有效期输入实时夹逼至 1..720。
                  state.refs.settingsDirtyRef.current = true;
                  const trimmed = value.trim();
                  if (trimmed === "") {
                    state.setExpiryText("");
                    state.setSettings(prev => ({ ...prev, deviceSessionHours: Number.NaN }));
                    return;
                  }
                  const parsed = Number(trimmed);
                  if (Number.isFinite(parsed)) {
                    const clamped = Math.min(720, Math.max(1, Math.trunc(parsed)));
                    state.setExpiryText(String(clamped));
                    state.setSettings(prev => ({ ...prev, deviceSessionHours: clamped }));
                    return;
                  }
                  state.setExpiryText(value);
                  state.setSettings(prev => ({ ...prev, deviceSessionHours: Number.NaN }));
                }}
              />

              <PrimaryTunnelCard
                settings={state.settings}
                serviceConnected={state.status?.serviceConnected === true}
                serviceRunning={state.status?.running === true}
                statusOk={state.status?.status === "ok"}
                zrok={state.status?.zrok}
                primary={state.status?.primary}
                editingPrimary={state.editingPrimary}
                onEditingPrimaryChange={next => {
                  // 按 6072e9be6 恢复（LP-0659）：旧位置 assets/harness/features/remote-access.js:436-457
                  const decision = resolvePrimaryTabChange(state.editingPrimary, next);
                  if (!decision.changed) return;
                  state.refs.initializedPrimaryRef.current = true;
                  state.setEditingPrimary(decision.next);
                  if (decision.clearFeedback) state.setPrimaryFeedback(null);
                }}
                busy={state.busy}
                activeAction={state.activeAction}
                primaryOperation={state.primaryOperation}
                primaryFeedback={state.primaryFeedback}
                openingDirectory={state.openingDirectory}
                frpConfig={state.frpConfig}
                customPublicOrigin={state.customPublicOrigin}
                frpToken={state.frpToken}
                loadedFrpToken={state.loadedFrpToken}
                frpTokenVisible={state.frpTokenVisible}
                onFrpConfigChange={(nextConfig, nextCustomOrigin, options) => {
                  // 按 6072e9be6 恢复（LP-0660）：旧位置 assets/harness/features/remote-access.js:614-626
                  state.setFrpConfig(nextConfig);
                  state.setCustomPublicOrigin(nextCustomOrigin);
                  if (!options?.preserveFeedback) state.setPrimaryFeedback(null);
                }}
                onFrpTokenChange={value => {
                  state.refs.frpTokenDirtyRef.current = true;
                  state.setFrpToken(value);
                  state.setPrimaryFeedback(null);
                }}
                onFrpTokenVisibleChange={state.setFrpTokenVisible}
                zrokValue={state.zrokValue}
                fixedNameValue={state.fixedNameValue}
                onZrokValueChange={value => {
                  state.refs.zrokInputDirtyRef.current = true;
                  state.setZrokValue(value);
                }}
                onFixedNameChange={value => {
                  state.refs.fixedNameDirtyRef.current = true;
                  state.setFixedNameValue(value);
                }}
                onZrokAction={actions.handleZrokAction}
                onTestZrokUrl={actions.handleTestZrokUrl}
                onExecutePrimary={actions.handleExecutePrimary}
                onOpenFrpDirectory={() => void actions.handleOpenFrpDirectory()}
                onCopyText={(value, scope) => void actions.handleCopyText(value, scope)}
                secondarySlot={
                  <NgrokSecondaryCard
                    webEnabled={state.settings.enabled}
                    ngrokEnabled={state.settings.ngrokEnabled}
                    ngrokStatus={state.status?.ngrok}
                    ngrokToken={state.ngrokToken}
                    ngrokTokenConfigured={state.ngrokTokenConfigured}
                    loadedNgrokToken={state.loadedNgrokToken}
                    ngrokTokenVisible={state.ngrokTokenVisible}
                    busy={state.busy}
                    activeAction={state.activeAction}
                    onToggleNgrok={actions.handleToggleNgrok}
                    onNgrokTokenChange={value => {
                      state.refs.ngrokTokenDirtyRef.current = true;
                      state.setNgrokToken(value);
                    }}
                    onNgrokTokenVisibleChange={state.setNgrokTokenVisible}
                    onSaveNgrokToken={actions.handleSaveNgrokToken}
                    onCopyText={value => void actions.handleCopyText(value, "status")}
                  />
                }
              />

              <AuthorizedDevicesCard
                credentials={state.credentials}
                loginLocked={state.loginLocked}
                keyValue={state.keyValue}
                keyDirty={state.keyDirty}
                keyVisible={state.keyVisible}
                devices={devices}
                busy={state.busy}
                activeAction={state.activeAction}
                onKeyValueChange={value => {
                  state.refs.keyDirtyRef.current = true;
                  state.setKeyDirty(true);
                  state.setKeyValue(value);
                }}
                onKeyVisibleChange={state.setKeyVisible}
                onCopyKey={value => void actions.handleCopyText(value, "status")}
                // 与原基线一致：生成直接填入待保存框，未点击「保存」不影响当前已生效密钥
                onRequestGenerateKey={() => void actions.executeGenerateKey()}
                onRequestSaveKey={handleRequestSaveKey}
                onRequestRevokeDevice={device => setConfirmState({ open: true, payload: { kind: "revokeDevice", device } })}
              />
            </div>
          </RevalidatingContainer>
        )}
      </div>

      <ConfirmDialog
        open={confirmState.open}
        onOpenChange={open => {
          if (!open && !confirmBusy) {
            setConfirmState(prev => ({ ...prev, open: false }));
          }
        }}
        title={confirmDialogConfig.title}
        description={confirmDialogConfig.description}
        tone={confirmDialogConfig.tone}
        confirmLabel={confirmDialogConfig.confirmLabel}
        confirmLoading={confirmBusy}
        onConfirm={handleConfirmAction}
      />
    </section>
  );
}
