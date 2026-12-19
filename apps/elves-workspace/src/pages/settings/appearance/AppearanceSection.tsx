import { Button, ConfirmDialog, cn, showToast } from "@elves/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SettingsAppearanceRuntimeState, SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingsSection } from "../shared/SettingRow";
import { BackgroundImageCard } from "./BackgroundImageCard";
import { ColorOverrideList } from "./ColorOverrideList";
import { ThemeModeCards } from "./ThemeModeCards";
import { TypographyAdvancedCard } from "./TypographyAdvancedCard";

export interface AppearanceSectionProps {
  bridge: SettingsRuntimeBridge;
  className?: string;
}

/**
 * 按 6072e9be6 恢复（LP-0333）：旧位置 assets/harness/features/appearance/dialog.js:1784-1796。
 * 确认恢复默认外观前核对设置页仍挂载打开、无并发背景操作且授权 scope 未变更，任一不满足均中止不改原设置。
 */
export function canExecuteAppearanceReset({
  mounted,
  confirmOpen,
  backgroundBusy,
  resetting,
  capturedScope,
  currentScope,
}: {
  mounted: boolean;
  confirmOpen: boolean;
  backgroundBusy: boolean;
  resetting: boolean;
  capturedScope: string;
  currentScope: string;
}): boolean {
  if (!mounted || !confirmOpen || backgroundBusy || resetting) return false;
  return capturedScope === currentScope;
}

/**
 * 按 6072e9be6 恢复（LP-0333）：旧位置 assets/harness/features/appearance/dialog.js:1798-1816。
 * 异步背景删除完成后再次核对组件仍挂载、授权 scope 未变且操作序号仍是最新，防止过期回调覆盖原设置。
 */
export function shouldApplyAppearanceResetResult({
  mounted,
  capturedScope,
  currentScope,
  operation,
  latestOperation,
}: {
  mounted: boolean;
  capturedScope: string;
  currentScope: string;
  operation: number;
  latestOperation: number;
}): boolean {
  return mounted && capturedScope === currentScope && operation === latestOperation;
}

/**
 * 设置子页：个人 → 外观（改动即生效，仅保存于当前客户端）。
 * - 视觉风格：自动/浅色/深色三卡双色预览（含 Android 光照阈值）+ 主题预设 + 四色自定义 + 对比度滑块；
 * - 背景图片：图片上传/移除/预览 + 透明度 + 铺法；
 * - 高级折叠区：界面/代码字体字重字号与实时预览 + 文件阅读字号；
 * - 页头「恢复默认外观」经 ConfirmDialog 二次确认后仅重置当前客户端外观与 IDB 背景图，保留全部共享设置。
 */
export function AppearanceSection({ bridge, className }: AppearanceSectionProps) {
  const [appearanceState, setAppearanceState] = useState<SettingsAppearanceRuntimeState>(() => bridge.appearance.getState());
  const [backgroundBusy, setBackgroundBusy] = useState<boolean>(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState<boolean>(false);
  const [resetting, setResetting] = useState<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const backgroundBusyRef = useRef<boolean>(false);
  const resetConfirmOpenRef = useRef<boolean>(false);
  const resetScopeRef = useRef<string>(bridge.platform.authorizationScope());
  const resetOperationRef = useRef<number>(0);

  backgroundBusyRef.current = backgroundBusy;
  resetConfirmOpenRef.current = resetConfirmOpen;

  const refreshAppearanceState = useCallback(() => {
    setAppearanceState({ ...bridge.appearance.getState() });
  }, [bridge]);

  useEffect(() => {
    mountedRef.current = true;
    refreshAppearanceState();
    const onAppearanceChanged = () => refreshAppearanceState();
    if (typeof window !== "undefined") window.addEventListener("elves-appearance-changed", onAppearanceChanged);
    const unsubscribeShared = bridge.sharedSettings.subscribe(() => {
      if (resetConfirmOpenRef.current && bridge.platform.authorizationScope() !== resetScopeRef.current) {
        setResetConfirmOpen(false);
      }
    });
    let cancelled = false;
    // 若宿主尚未把已保存背景图同步进内存快照，挂载时按需补读一次确保缩略图与控件启用态准确。
    if (!bridge.appearance.getState().remoteBackground.dataUrl) {
      void bridge.appearance
        .readRemoteBackground()
        .then(record => {
          if (cancelled || !record?.dataUrl) return;
          bridge.appearance.updateState({ remoteBackground: record });
          refreshAppearanceState();
        })
        .catch(() => {
          // 读取失败保持当前快照，不阻断其余外观项交互
        });
    }
    return () => {
      cancelled = true;
      mountedRef.current = false;
      resetOperationRef.current += 1;
      unsubscribeShared();
      if (typeof window !== "undefined") window.removeEventListener("elves-appearance-changed", onAppearanceChanged);
    };
  }, [bridge, refreshAppearanceState]);

  const handleOpenResetConfirm = () => {
    if (backgroundBusyRef.current || resetting) return;
    resetScopeRef.current = bridge.platform.authorizationScope();
    setResetConfirmOpen(true);
  };

  const handleConfirmReset = async () => {
    const capturedScope = resetScopeRef.current;
    if (
      !canExecuteAppearanceReset({
        mounted: mountedRef.current,
        confirmOpen: resetConfirmOpenRef.current,
        backgroundBusy: backgroundBusyRef.current,
        resetting,
        capturedScope,
        currentScope: bridge.platform.authorizationScope(),
      })
    ) {
      if (mountedRef.current) setResetConfirmOpen(false);
      return;
    }
    const operation = ++resetOperationRef.current;
    setResetting(true);
    try {
      // 用户要求外观恢复先二次确认；名称明确为“恢复默认外观”，只恢复当前客户端外观，不重置共享设置。（LP-0333 按 6072e9be6 恢复）
      await bridge.appearance.resetAppearanceToDefaults();
      if (
        !shouldApplyAppearanceResetResult({
          mounted: mountedRef.current,
          capturedScope,
          currentScope: bridge.platform.authorizationScope(),
          operation,
          latestOperation: resetOperationRef.current,
        })
      ) {
        return;
      }
      bridge.appearance.applyAppearance(true);
      refreshAppearanceState();
      bridge.hostActions.renderSidebar();
      bridge.hostActions.updateComposer();
      setResetConfirmOpen(false);
    } catch (error) {
      if (mountedRef.current && operation === resetOperationRef.current) {
        showToast(error instanceof Error && error.message ? error.message : "恢复默认外观失败。", { variant: "danger" });
      }
    } finally {
      if (mountedRef.current && operation === resetOperationRef.current) {
        setResetting(false);
      }
    }
  };

  return (
    <div data-testid="settings-section-appearance" className={cn("flex flex-col", className)}>
      {/* 对齐 6072e9be6 dialog.js:650-651 & features.css:544,1181-1184：标题与右侧按钮同行垂直居中，副标题位于下方 4px/14px 槽位 */}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">外观</h2>
        <Button id="appearance-reset" variant="secondary" size="md" disabled={backgroundBusy || resetting} onClick={handleOpenResetConfirm}>
          恢复默认外观
        </Button>
      </header>
      <p className="mt-1 mb-3.5 text-[0.85714rem] leading-[1.5] text-fg-secondary max-[760px]:mb-2.5">外观设置仅保存在当前客户端。</p>

      <div className="flex flex-col gap-[30px] max-[760px]:gap-6">
        <SettingsSection title="视觉风格">
          {/* 对齐 6072e9be6 features.css:1206（.appearance-card + .appearance-card { margin-top: 16px }） */}
          <div className="flex flex-col gap-4">
            <ThemeModeCards bridge={bridge} appearanceState={appearanceState} onAppearanceUpdated={refreshAppearanceState} />
            <ColorOverrideList bridge={bridge} appearanceState={appearanceState} onAppearanceUpdated={refreshAppearanceState} />
          </div>
        </SettingsSection>

        <BackgroundImageCard
          bridge={bridge}
          appearanceState={appearanceState}
          externalBusy={resetting}
          onBusyChange={setBackgroundBusy}
          onAppearanceUpdated={refreshAppearanceState}
        />

        <TypographyAdvancedCard bridge={bridge} appearanceState={appearanceState} onAppearanceUpdated={refreshAppearanceState} />
      </div>

      <ConfirmDialog
        open={resetConfirmOpen}
        onOpenChange={setResetConfirmOpen}
        title="恢复默认外观"
        description="将恢复当前客户端的默认配色、字体、字号和默认背景图片，并清除已上传的自定义图片。是否继续？"
        tone="danger"
        confirmLabel="恢复默认外观"
        cancelLabel="取消"
        confirmLoading={resetting}
        onConfirm={handleConfirmReset}
      />
    </div>
  );
}
