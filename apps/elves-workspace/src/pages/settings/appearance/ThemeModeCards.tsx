import { cn } from "@elves/ui";
import { type CSSProperties, useEffect, useState } from "react";
import { APPEARANCE_BOUNDS, clampAutomaticThemeLightLux } from "../model/appearanceModel";
import type { AndroidAmbientLightStatus, SettingsAppearanceRuntimeState, SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard } from "../shared/SettingRow";

export interface ThemeModeCardsProps {
  bridge: SettingsRuntimeBridge;
  /** 当前外观状态快照（实时驱动双色预览与选中态） */
  appearanceState: SettingsAppearanceRuntimeState;
  /** 主题模式或 Android 自动光照阈值变更后通知父级刷新外观快照 */
  onAppearanceUpdated: () => void;
  className?: string;
}

type ThemeModeCardId = "auto" | "light" | "dark";

const THEME_MODE_ITEMS: ReadonlyArray<{ readonly id: ThemeModeCardId; readonly label: string }> = [
  { id: "auto", label: "自动" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
];

function formatAmbientLux(status: AndroidAmbientLightStatus): string {
  // 用户要求展示当前光照：保留最多两位小数，不套用阈值的 5～40 范围；缺少读数时不伪装成 0 lux。（LP-0428 按 6072e9be6 恢复）
  const lux = status.lux;
  if (status.supported && typeof lux === "number" && Number.isFinite(lux) && lux >= 0) {
    return String(Number(lux.toFixed(2)));
  }
  return "--";
}

function readCachedAmbientLightStatus(bridge: SettingsRuntimeBridge, isAndroid: boolean): AndroidAmbientLightStatus {
  if (!isAndroid || typeof bridge.appearance.getAmbientLightStatus !== "function") {
    return { supported: false, lux: null };
  }
  const current = bridge.appearance.getAmbientLightStatus();
  if (!current || typeof current !== "object") {
    return { supported: false, lux: null };
  }
  return {
    supported: Boolean(current.supported),
    lux: typeof current.lux === "number" && Number.isFinite(current.lux) ? current.lux : null,
    ...(current.sampleAgeMs !== undefined ? { sampleAgeMs: current.sampleAgeMs } : {}),
  };
}

/**
 * 外观设置：主题模式三卡双色预览（自动 / 浅色 / 深色）+ Android 自动光照阈值（5～40 lux）。
 * 用户要求将设置→外观中的“模式”改为“主题模式”；下方光照阈值仅在 Android App 自动模式下挂载与显示。
 * 用户要求现有外观逻辑统一：模式缩略图实时调用 bridge.appearance.appearanceThemeColors 反映所选主题的独立明暗调色，不能仍显示固定黑白示意。
 */
export function ThemeModeCards({ bridge, appearanceState, onAppearanceUpdated, className }: ThemeModeCardsProps) {
  const isAndroid = bridge.platform.isAndroidContainer;
  // 按 6072e9be6 恢复（LP-0428）：旧位置 assets/harness/features/appearance/apply.js:372-391；
  // 挂载时立即读取已缓存的 ambientLightStatus，避免下次传感器推送前先闪显 "-- lux"。
  const [ambientStatus, setAmbientStatus] = useState<AndroidAmbientLightStatus>(() => readCachedAmbientLightStatus(bridge, isAndroid));

  useEffect(() => {
    if (!isAndroid) return;
    if (typeof bridge.appearance.getAmbientLightStatus === "function") {
      setAmbientStatus(readCachedAmbientLightStatus(bridge, true));
    }
    return bridge.appearance.subscribeAndroidAmbientLight(status => {
      setAmbientStatus(status);
    });
  }, [bridge, isAndroid]);

  const presetPalette = appearanceState.palettes[appearanceState.themePreset] ?? appearanceState.colors;
  const lightColors = bridge.appearance.appearanceThemeColors("light", presetPalette.light);
  const darkColors = bridge.appearance.appearanceThemeColors("dark", presetPalette.dark);

  const selectedMode: ThemeModeCardId = appearanceState.themeMode === "auto" ? "auto" : appearanceState.theme;
  const showAndroidLuxRow = isAndroid && appearanceState.themeMode === "auto";
  const luxBounds = APPEARANCE_BOUNDS.automaticThemeLightLux;
  const syncedLightLux = clampAutomaticThemeLightLux(appearanceState.automaticThemeLightLux ?? bridge.appearance.currentAutomaticThemeLightLux());
  // 按 6072e9be6 恢复（LP-0428）：维护受控光照阈值状态并与外部 appearanceState 同步，确保拖动滑块当帧更新 value 与 output 不回弹旧值。
  const [lightLux, setLightLux] = useState<number>(syncedLightLux);
  useEffect(() => {
    setLightLux(syncedLightLux);
  }, [syncedLightLux]);
  const currentLightLux = lightLux;

  const handleSelectMode = (mode: ThemeModeCardId) => {
    bridge.appearance.setAppearanceThemeMode(mode === "auto" ? "auto" : "manual", {
      theme: mode === "auto" ? null : mode,
    });
    onAppearanceUpdated();
  };

  const handleLuxChange = (rawValue: string) => {
    const parsed = Number(rawValue);
    if (!Number.isInteger(parsed)) return;
    if (bridge.appearance.setAutomaticThemeLightLux(parsed)) {
      setLightLux(clampAutomaticThemeLightLux(parsed));
      onAppearanceUpdated();
    }
  };

  const buildPreviewStyles = (mode: ThemeModeCardId): { container: CSSProperties; sidebar: CSSProperties } => {
    const lightBg = lightColors.bg ?? presetPalette.light.background;
    const darkBg = darkColors.bg ?? presetPalette.dark.background;
    const lightSide = lightColors.side ?? presetPalette.light.background;
    const darkSide = darkColors.side ?? presetPalette.dark.background;
    const lightText = lightColors.text ?? presetPalette.light.foreground;
    const darkText = darkColors.text ?? presetPalette.dark.foreground;

    if (mode === "auto") {
      return {
        container: {
          background: `linear-gradient(to right, ${lightBg} 50%, ${darkBg} 50%)`,
          color: appearanceState.theme === "dark" ? darkText : lightText,
        },
        sidebar: {
          background: `linear-gradient(to right, ${lightSide} 50%, ${darkSide} 50%)`,
        },
      };
    }

    const isDark = mode === "dark";
    return {
      container: {
        background: isDark ? darkBg : lightBg,
        color: isDark ? darkText : lightText,
      },
      sidebar: {
        background: isDark ? darkSide : lightSide,
      },
    };
  };

  return (
    <SettingsCard className={className}>
      <SettingRow
        title={<span id="appearance-theme-label">主题模式</span>}
        stackOnNarrow
        controlClassName="max-[760px]:justify-end"
        control={
          /* 对齐 6072e9be6 features.css:1540-1542：手机端（<=760px）三卡同行不折行（总宽 <=210px、gap 4px、单卡缩略图 max-w 54px、3:2 比例） */
          <div
            id="appearance-theme-slot"
            role="group"
            aria-labelledby="appearance-theme-label"
            className="flex flex-wrap items-center gap-2.5 max-[760px]:w-full max-[760px]:max-w-[210px] max-[760px]:flex-nowrap max-[760px]:gap-1"
          >
            {THEME_MODE_ITEMS.map(item => {
              const pressed = selectedMode === item.id;
              const previewStyles = buildPreviewStyles(item.id);
              return (
                <button
                  key={item.id}
                  type="button"
                  title={`${item.label}模式`}
                  aria-label={`${item.label}模式`}
                  aria-pressed={pressed}
                  data-theme-mode={item.id}
                  onClick={() => handleSelectMode(item.id)}
                  className={cn(
                    // 按 v0.1.3 基线还原（UIP-0026 / UIP-0281 / UIP-0302 / UIP-0463）：继承 motion-overlays.css 全局 button 0.15s ease 过渡，补齐按钮 line-height: 1.5（14px 下 21px）与下方 0.71429rem 标签（10px×1.2=12px），桌面总高恢复 71px、14px 根字号下 393px 手机端逐条样式对齐 style.css:3815-3822,4110-4112（实测 57×58.33px）
                    "elves-focus-ring appearance-none m-0 flex min-w-0 flex-col items-center gap-[5px] rounded-[10px] border p-1 leading-[1.5] max-[760px]:flex-1",
                    "bg-transparent font-sans cursor-pointer select-none touch-manipulation",
                    // 用户要求（2026-12-21）：去除主题模式卡片 hover 视觉变化，仅保留光标与选中边框/文字态。
                    pressed ? "border-focus-ring text-fg" : "border-transparent text-muted",
                  )}
                >
                  <span
                    aria-hidden="true"
                    style={previewStyles.container}
                    className="relative block h-[44px] w-[68px] overflow-hidden rounded-[6px] border border-[#8885] shadow-[0_1px_5px_rgba(0,0,0,0.06)] max-[760px]:aspect-[3/2] max-[760px]:h-auto max-[760px]:w-full max-[760px]:max-w-[54px]"
                  >
                    <span style={previewStyles.sidebar} className="absolute inset-y-0 left-0 w-[17%]" />
                    <span
                      className="absolute top-[9px] right-[9px] bottom-[9px] left-[25%] opacity-60"
                      style={{ background: "repeating-linear-gradient(to bottom, currentColor 0 2px, transparent 2px 7px)" }}
                    />
                  </span>
                  <span className="text-[0.71429rem] leading-[1.2]">{item.label}</span>
                </button>
              );
            })}
          </div>
        }
      />

      {/* 用户要求光照阈值设置仅在 Android App 自动模式下显示；PC 端与独立 Harness 网页跟随系统颜色，不挂载此行。（LP-0428 按 6072e9be6 恢复） */}
      {/* 用户要求设置行统一使用非交互 div 容器，避免点击左侧标题误触右侧滑块；无障碍名称由 input aria-label 提供。（LP-0428 按 6072e9be6 恢复） */}
      {showAndroidLuxRow ? (
        <SettingRow
          title="光照阈值"
          description={`光线达到此数值后切换为浅色，当前 ${formatAmbientLux(ambientStatus)} lux`}
          stackOnNarrow
          controlClassName="max-[760px]:justify-end"
          control={
            /* 对齐基线 6072e9be6（features.css:394,412,1537,1545-1546）：手机端（<=760px）与主题模式行一致上下堆叠，
               标题说明占满整行宽度，滑块（80px～120px 弹性）与不换行数值靠右对齐，防止挤压成单字竖条。 */
            <div className="inline-flex min-w-[100px] max-w-full items-center gap-2.5 max-[760px]:w-full max-[760px]:justify-end">
              <input
                id="appearance-auto-light-lux"
                type="range"
                min={luxBounds.min}
                max={luxBounds.max}
                step={1}
                value={currentLightLux}
                aria-label="切换浅色的光照阈值"
                style={
                  {
                    "--range-fill": `${((currentLightLux - luxBounds.min) / Math.max(1, luxBounds.max - luxBounds.min)) * 100}%`,
                  } as CSSProperties
                }
                onChange={event => handleLuxChange(event.target.value)}
                className="h-8 w-[160px] max-w-full min-w-[48px] cursor-pointer max-[760px]:w-[80px] max-[760px]:max-w-[120px] max-[760px]:flex-1"
              />
              <output
                htmlFor="appearance-auto-light-lux"
                aria-hidden="true"
                className="min-w-[46px] shrink-0 whitespace-nowrap text-right font-mono text-[length:var(--control-font-size-sm,12px)] text-fg-secondary tabular-nums"
              >
                {currentLightLux} lux
              </output>
            </div>
          }
        />
      ) : null}
    </SettingsCard>
  );
}
