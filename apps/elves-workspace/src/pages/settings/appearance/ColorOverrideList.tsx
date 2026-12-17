import { DraftInput, Select, type SelectOption } from "@elves/ui";
import { useMemo, useState } from "react";
import { APPEARANCE_COLOR_FIELDS, type AppearanceColorFieldKey, isValidHexColor, normalizeHexColor } from "../model/appearanceColorFont";
import { APPEARANCE_BOUNDS, type ThemePaletteColors } from "../model/appearanceModel";
import type { SettingsAppearanceRuntimeState, SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard } from "../shared/SettingRow";
import { ColorPickerPopover } from "./ColorPickerPopover";

export interface ColorOverrideListProps {
  bridge: SettingsRuntimeBridge;
  /** 当前外观状态快照 */
  appearanceState: SettingsAppearanceRuntimeState;
  /** 主题、配色或对比度变更后通知父级刷新快照 */
  onAppearanceUpdated: () => void;
  className?: string;
}

interface ColorFieldRowProps {
  field: AppearanceColorFieldKey;
  label: string;
  color: string;
  onChange: (nextHex: string) => void;
}

// 用户要求 HEX 可直接修改、只有色块打开取色器；不保存输入到一半或非法的颜色，失焦时恢复实际色值。
function ColorFieldRow({ field, label, color, onChange }: ColorFieldRowProps) {
  const normalizedColor = normalizeHexColor(color, "#000000");
  const [error, setError] = useState<string>("");

  return (
    <SettingRow
      title={label}
      error={error}
      reserveErrorSlot
      control={
        <div className="inline-flex min-w-0 max-w-full items-center gap-1.5">
          <ColorPickerPopover
            triggerId={`appearance-${field}-swatch`}
            triggerAriaLabel={field === "button" ? label : `${label}颜色`}
            label={label}
            color={normalizedColor}
            onChange={onChange}
          />
          <DraftInput<string>
            commitMode="change"
            id={`appearance-${field}-hex`}
            size="md"
            widthPreset="120"
            maxLength={7}
            spellCheck={false}
            autoComplete="off"
            aria-label={field === "button" ? "按钮色值" : `${label}色值`}
            data-appearance-escape="restore"
            value={normalizedColor.toUpperCase()}
            parse={raw => {
              const trimmed = raw.trim();
              if (!isValidHexColor(trimmed)) return { valid: false, error: "格式 #RRGGBB" };
              return { valid: true, value: trimmed.toLowerCase() };
            }}
            onErrorChange={setError}
            onCommit={nextHex => onChange(nextHex)}
            className="font-mono uppercase"
          />
        </div>
      }
    />
  );
}

/**
 * 外观设置：主题预设选择、四色自定义（按当前 themePreset 与 light|dark 独立覆写）与对比度滑块。
 * - 用户要求只增加普通按钮配色，复用现有色盘、HEX 校验和主题/明暗隔离，不改其他设置项；
 * - 四色包含强调色（accent）、背景（background）、前景（foreground）与按钮颜色（button）；
 * - 任意修改即时写入本地外观并同步更新页面 CSS 变量。
 */
export function ColorOverrideList({ bridge, appearanceState, onAppearanceUpdated, className }: ColorOverrideListProps) {
  const themeOptions = useMemo<SelectOption<string>[]>(() => {
    const list = bridge.appearance.listAppearanceThemes().map(preset => ({
      value: preset.id,
      label: preset.label,
    }));
    return list.length > 0 ? list : [{ value: appearanceState.themePreset, label: appearanceState.themePreset }];
  }, [bridge, appearanceState.themePreset]);

  const currentMode = appearanceState.theme;
  const currentPalette = appearanceState.colors[currentMode];
  const contrastBounds = APPEARANCE_BOUNDS.contrast;
  const currentContrast = currentPalette.contrast;

  const resolveFieldColor = (field: AppearanceColorFieldKey): string => {
    if (field === "button") {
      return bridge.appearance.appearanceButtonColor(currentPalette) ?? currentPalette.foreground;
    }
    return currentPalette[field];
  };

  const handlePresetChange = (presetId: string) => {
    if (presetId === appearanceState.themePreset) return;
    if (typeof bridge.appearance.selectAppearanceThemePreset === "function") {
      if (!bridge.appearance.selectAppearanceThemePreset(presetId)) return;
    } else {
      const current = bridge.appearance.getState();
      const nextPalette = current.palettes[presetId] ?? bridge.appearance.resolveThemePalette(presetId);
      bridge.appearance.updateState({
        themePreset: presetId,
        palettes: {
          ...current.palettes,
          [presetId]: nextPalette,
        },
        colors: nextPalette,
      });
    }
    bridge.appearance.applyAppearance(true);
    onAppearanceUpdated();
  };

  const updateCurrentModeField = (field: AppearanceColorFieldKey | "contrast", value: string | number) => {
    const current = bridge.appearance.getState();
    const presetId = current.themePreset;
    const mode = current.theme;
    const basePresetPalette = current.palettes[presetId] ?? current.colors;
    const updatedModePalette: ThemePaletteColors = {
      ...basePresetPalette[mode],
      [field]: value,
    };
    const updatedPresetPalette = {
      ...basePresetPalette,
      [mode]: updatedModePalette,
    };

    bridge.appearance.updateState({
      palettes: {
        ...current.palettes,
        [presetId]: updatedPresetPalette,
      },
      colors: updatedPresetPalette,
    });
    bridge.appearance.recordAppearanceColorOverride?.(presetId, mode, field, value);
    bridge.appearance.applyAppearance(true);
    onAppearanceUpdated();
  };

  const handleContrastChange = (rawValue: string) => {
    const nextValue = Number(rawValue);
    if (!Number.isInteger(nextValue) || nextValue < contrastBounds.min || nextValue > contrastBounds.max || nextValue === currentContrast) {
      return;
    }
    updateCurrentModeField("contrast", nextValue);
  };

  return (
    <SettingsCard className={className}>
      <SettingRow
        title="主题"
        control={
          /* 对齐 6072e9be6 features.css:1620：主题预设 Select 固定 140px 档位 */
          <Select
            id="appearance-preset"
            ariaLabel="主题"
            size="md"
            width={140}
            options={themeOptions}
            value={appearanceState.themePreset}
            onValueChange={handlePresetChange}
          />
        }
      />

      {APPEARANCE_COLOR_FIELDS.map(item => (
        <ColorFieldRow
          key={item.key}
          field={item.key}
          label={item.label}
          color={resolveFieldColor(item.key)}
          onChange={nextHex => updateCurrentModeField(item.key, nextHex)}
        />
      ))}

      {/* 用户要求对比度使用滑块，拖动时实时应用，只更新当前主题的明暗模式；行容器使用非交互 div 不转发标题点击。 */}
      <SettingRow
        title="对比度"
        control={
          <div className="inline-flex min-w-[100px] items-center gap-2.5 max-[760px]:flex-1 max-[760px]:justify-end">
            {/* 对齐 6072e9be6 features.css:396,402：对比度滑块宽 160px（手机 <=760px 收缩至 <=120px）、高 32px，右侧数值槽最小 4.5ch，并按 --range-fill 渲染强调色进度条 */}
            <input
              id="appearance-contrast"
              type="range"
              min={contrastBounds.min}
              max={contrastBounds.max}
              step={1}
              value={currentContrast}
              aria-label="外观对比度"
              aria-valuetext={`${currentContrast}%`}
              style={
                {
                  "--range-fill": `${((currentContrast - contrastBounds.min) / Math.max(1, contrastBounds.max - contrastBounds.min)) * 100}%`,
                } as React.CSSProperties
              }
              onChange={event => handleContrastChange(event.target.value)}
              className="h-8 w-[160px] max-w-full min-w-[48px] cursor-pointer max-[760px]:w-full max-[760px]:max-w-[120px]"
            />
            <output
              id="appearance-contrast-value"
              htmlFor="appearance-contrast"
              aria-hidden="true"
              className="min-w-[4.5ch] text-right font-mono text-[0.85714rem] text-fg-secondary tabular-nums"
            >
              {currentContrast}%
            </output>
          </div>
        }
      />
    </SettingsCard>
  );
}
