import { DraftInput, Icon, Select, type SelectOption, cn } from "@elves/ui";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { readAndValidateBackgroundFile } from "../model/appearanceColorFont";
import {
  APPEARANCE_BOUNDS,
  BACKGROUND_PRESET_CUSTOM,
  BACKGROUND_PRESET_NONE,
  BUILTIN_BACKGROUND_PRESETS,
  type BackgroundFit,
  type BackgroundPresetId,
  defaultBackgroundPresetForTheme,
  normalizeBackgroundPreset,
  parseAppearanceNumberInput,
  resolveActiveBackground,
} from "../model/appearanceModel";
import type { SettingsAppearanceRuntimeState, SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface BackgroundImageCardProps {
  bridge: SettingsRuntimeBridge;
  /** 当前外观状态快照 */
  appearanceState: SettingsAppearanceRuntimeState;
  /** 外部互斥忙碌态（例如「恢复默认外观」执行中） */
  externalBusy?: boolean;
  /** 背景图上传/删除忙碌态变化时通知父组件，避免并发重置冲突 */
  onBusyChange?: (busy: boolean) => void;
  /** 背景图、透明度或铺法变更后通知父组件刷新快照 */
  onAppearanceUpdated: () => void;
  className?: string;
}

const BACKGROUND_FIT_OPTIONS: ReadonlyArray<SelectOption<BackgroundFit>> = [
  { value: "cover", label: "铺满裁切" },
  { value: "contain", label: "完整不裁" },
];

function BackgroundImageGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="m-0 block shrink-0 p-0"
    >
      <rect x={3} y={3} width={18} height={18} rx={3} />
      <circle cx={8} cy={8} r={1.5} />
      <path d="m21 15-6-6L3 21" />
    </svg>
  );
}

function BackgroundNoneGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="m-0 block shrink-0 p-0"
    >
      <circle cx={12} cy={12} r={9} />
      <line x1={5.6} y1={5.6} x2={18.4} y2={18.4} />
    </svg>
  );
}

function SelectedCheckBadge({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute top-[5px] left-[5px] grid h-4 w-4 place-items-center rounded-full bg-focus-ring text-white shadow-[0_1px_4px_rgba(0,0,0,0.32)]"
    >
      <svg
        viewBox="0 0 24 24"
        width="10"
        height="10"
        fill="none"
        stroke="currentColor"
        strokeWidth={3}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="m-0 block shrink-0 p-0"
      >
        <polyline points="20 6 9 17 4 12" />
      </svg>
    </span>
  );
}

// 用户特定要求（2026-12-17）：背景图片透明度为纯数字输入（不显示滑块），默认 30%（范围 1～100%），
// 统一接入 120px 带单位数字框并在「无背景」时禁用，配合 0 位移预留错误槽防止挤压。
function BackgroundOpacityRow({ value, disabled, onChange }: { value: number; disabled: boolean; onChange: (nextOpacity: number) => void }) {
  const bounds = APPEARANCE_BOUNDS.backgroundOpacity;
  const [error, setError] = useState<string>("");

  return (
    <SettingRow
      title="透明度"
      error={error}
      reserveErrorSlot
      disabled={disabled}
      control={
        <DraftInput<number>
          id="appearance-background-opacity"
          unit="%"
          width={120}
          size="md"
          min={bounds.min}
          max={bounds.max}
          step={1}
          disabled={disabled}
          aria-label="背景透明度"
          aria-description={`输入 ${bounds.min}～${bounds.max}%，按 Enter 或离开输入框应用`}
          data-appearance-escape="restore"
          value={String(value)}
          parse={raw => {
            const parsed = parseAppearanceNumberInput(raw, { min: bounds.min, max: bounds.max, clampToMax: false });
            if (!parsed.valid || parsed.value === null) {
              return { valid: false, error: `范围 ${bounds.min}～${bounds.max}% 整数` };
            }
            return { valid: true, value: parsed.value, normalizedDraft: String(parsed.value) };
          }}
          onErrorChange={setError}
          onCommit={nextValue => {
            if (nextValue !== value) onChange(nextValue);
          }}
        />
      }
    />
  );
}

function useBackgroundFileActions(
  bridge: SettingsRuntimeBridge,
  externalBusy: boolean,
  onBusyChange: ((busy: boolean) => void) | undefined,
  onAppearanceUpdated: () => void,
) {
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const operationRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runFileTask = async (task: () => Promise<void>, errorFallback: string) => {
    if (busy || externalBusy) return;
    const operation = ++operationRef.current;
    setBusy(true);
    onBusyChange?.(true);
    setErrorMessage("");
    try {
      await task();
      if (!mountedRef.current || operation !== operationRef.current) return;
      onAppearanceUpdated();
    } catch (error) {
      if (!mountedRef.current || operation !== operationRef.current) return;
      setErrorMessage(error instanceof Error && error.message ? error.message : errorFallback);
    } finally {
      if (mountedRef.current && operation === operationRef.current) {
        setBusy(false);
        onBusyChange?.(false);
      }
    }
  };

  const uploadFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void runFileTask(async () => {
      const record = await readAndValidateBackgroundFile(file);
      await bridge.appearance.saveRemoteBackground(record);
    }, "背景图片保存失败。");
  };

  const removeFile = () => {
    void runFileTask(async () => {
      await bridge.appearance.clearRemoteBackground();
    }, "背景图片移除失败。");
  };

  const clearError = () => {
    if (errorMessage) setErrorMessage("");
  };

  return { busy, errorMessage, uploadFile, removeFile, clearError };
}

/**
 * 外观设置：背景图片分组卡片（方案 A 融合版，用户确认 2026-12-17）。
 * - 「图片」与自带背景画廊融合为单一区块，移除重复的「上传 / 移除」行：首格「无背景」一键关闭底图，中间为内置自带背景（未手动选择时浅色默认「晴雾波纹」、深色默认「远山层岚」并随明暗模式切换），
 *   末尾为本地图片槽（未上传时点击上传 PNG/JPG/WebP/GIF，上传后原地展示缩略图、文件名与右上角独立删除按钮，删除后恢复上传入口）；
 * - 选中态统一使用 1px 单线内描边（对齐 ThemeModeCards 与 DESIGN.md 第 42.2 条），自定义卡片采用兄弟按钮结构避免点击歧义（DESIGN.md 第 61 条）；
 * - 下方保留透明度数字框（默认 30%）与图片铺法 Select，以及卡片外 0 位移预留错误槽。
 */
export function BackgroundImageCard({ bridge, appearanceState, externalBusy = false, onBusyChange, onAppearanceUpdated, className }: BackgroundImageCardProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { busy, errorMessage, uploadFile, removeFile, clearError } = useBackgroundFileActions(bridge, externalBusy, onBusyChange, onAppearanceUpdated);

  const presets = bridge.appearance.listBackgroundPresets?.() ?? BUILTIN_BACKGROUND_PRESETS;
  const remoteBackground = appearanceState.remoteBackground;
  const hasCustomFile = Boolean(remoteBackground.dataUrl);
  const selectedPreset = normalizeBackgroundPreset(appearanceState.backgroundPreset, defaultBackgroundPresetForTheme(appearanceState.theme));
  const activeBackground = resolveActiveBackground(selectedPreset, remoteBackground);
  const hasActiveBackground = Boolean(activeBackground);
  const controlsBusy = busy || externalBusy;
  const customFileName = remoteBackground.name || "背景图片";

  const applySetting = (patch: Partial<SettingsAppearanceRuntimeState>) => {
    clearError();
    bridge.appearance.updateState(patch);
    bridge.appearance.applyAppearance(true);
    onAppearanceUpdated();
  };

  const selectPreset = (presetId: BackgroundPresetId) => {
    if (controlsBusy || selectedPreset === presetId) return;
    // 用户特定要求（2026-12-22）：用户手动切换背景后锁定该选择，不再随主题明暗自动切换默认值。
    applySetting({ backgroundPreset: presetId, backgroundPresetCustomized: true });
  };

  const tileButtonClass = (selected: boolean) =>
    cn(
      // 按 v0.1.3 基线还原（UIP-0026）：画廊按钮直接继承 motion-overlays.css 全局 button 规则（响应 --duration-control-color: 0s），避免明暗切换期间叠加 150ms color 二次过渡
      "elves-focus-ring appearance-none m-0 flex w-full min-w-0 flex-col items-center gap-[5px] rounded-[10px] border p-1",
      "bg-transparent font-sans cursor-pointer select-none touch-manipulation",
      "disabled:cursor-not-allowed disabled:opacity-60",
      // 单层 1px 焦点边框，对齐 ThemeModeCards 与 DESIGN.md 第 42.2 条，不叠加 ring/shadow 变粗。
      selected ? "border-focus-ring text-fg" : "border-transparent text-muted hover:bg-hover/60 hover:text-fg",
    );

  return (
    <SettingsSection title="背景图片" className={className}>
      <SettingsCard>
        <div className="flex flex-col gap-3 border-b border-line px-4 pt-3.5 pb-4 max-[760px]:px-3 max-[760px]:pt-3 max-[760px]:pb-3.5">
          <div className="flex items-baseline justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span id="appearance-background-label" className="text-[1rem] font-normal text-fg">
                图片
              </span>
              <span className="text-[length:var(--control-font-size-sm,12px)] text-muted">选择自带背景或上传本地图片</span>
            </div>
            <span
              id="appearance-background-current"
              title={activeBackground ? activeBackground.name : "未启用"}
              className="max-w-[220px] shrink-0 truncate text-[length:var(--control-font-size-sm,12px)] text-muted"
            >
              {activeBackground ? activeBackground.name : "未启用"}
            </span>
          </div>

          <input
            ref={fileInputRef}
            id="appearance-background-input"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={uploadFile}
          />

          <div
            id="appearance-background-gallery"
            role="group"
            aria-labelledby="appearance-background-label"
            className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2.5 max-[760px]:grid-cols-[repeat(auto-fill,minmax(84px,1fr))] max-[760px]:gap-2"
          >
            <div className="relative min-w-0">
              <button
                type="button"
                data-background-preset={BACKGROUND_PRESET_NONE}
                aria-label="无背景"
                aria-pressed={selectedPreset === BACKGROUND_PRESET_NONE}
                disabled={controlsBusy}
                onClick={() => selectPreset(BACKGROUND_PRESET_NONE)}
                className={tileButtonClass(selectedPreset === BACKGROUND_PRESET_NONE)}
              >
                <span
                  aria-hidden="true"
                  className="relative grid aspect-[16/10] w-full place-items-center overflow-hidden rounded-[6px] border border-line-heavy text-muted"
                  style={{
                    backgroundImage: "repeating-linear-gradient(-45deg, transparent, transparent 6px, var(--line) 6px, var(--line) 7px)",
                  }}
                >
                  <BackgroundNoneGlyph />
                  <SelectedCheckBadge visible={selectedPreset === BACKGROUND_PRESET_NONE} />
                </span>
                <span className="w-full truncate text-center text-[length:var(--menu-description-font-size,11px)] leading-[1.25]">无背景</span>
              </button>
            </div>

            {presets.map(preset => {
              const selected = selectedPreset === preset.id;
              return (
                <div key={preset.id} className="relative min-w-0">
                  <button
                    type="button"
                    data-background-preset={preset.id}
                    aria-label={`自带背景 ${preset.label}`}
                    aria-pressed={selected}
                    disabled={controlsBusy}
                    onClick={() => selectPreset(preset.id)}
                    className={tileButtonClass(selected)}
                  >
                    <span aria-hidden="true" className="relative block aspect-[16/10] w-full overflow-hidden rounded-[6px] border border-line-heavy bg-control">
                      <img src={preset.src} alt="" loading="lazy" className="block h-full w-full object-cover" />
                      <SelectedCheckBadge visible={selected} />
                    </span>
                    <span className="w-full truncate text-center text-[length:var(--menu-description-font-size,11px)] leading-[1.25]">{preset.label}</span>
                  </button>
                </div>
              );
            })}

            {hasCustomFile ? (
              <div id="appearance-background-preview" className="relative min-w-0">
                <button
                  type="button"
                  data-background-preset={BACKGROUND_PRESET_CUSTOM}
                  aria-label={`自定义背景 ${customFileName}`}
                  aria-pressed={selectedPreset === BACKGROUND_PRESET_CUSTOM}
                  disabled={controlsBusy}
                  onClick={() => selectPreset(BACKGROUND_PRESET_CUSTOM)}
                  className={tileButtonClass(selectedPreset === BACKGROUND_PRESET_CUSTOM)}
                >
                  <span aria-hidden="true" className="relative block aspect-[16/10] w-full overflow-hidden rounded-[6px] border border-line-heavy bg-control">
                    <img id="appearance-background-thumbnail" src={remoteBackground.dataUrl} alt="" className="block h-full w-full object-cover" />
                    <span className="pointer-events-none absolute bottom-[5px] left-[5px] rounded-[4px] bg-black/60 px-1.5 py-[1px] text-[9px] leading-[1.25] text-white backdrop-blur-[4px]">
                      自定义
                    </span>
                    <SelectedCheckBadge visible={selectedPreset === BACKGROUND_PRESET_CUSTOM} />
                  </span>
                  <span
                    id="appearance-background-name"
                    title={customFileName}
                    className="w-full truncate text-center text-[length:var(--menu-description-font-size,11px)] leading-[1.25]"
                  >
                    {customFileName}
                  </span>
                </button>
                {/* 用户要求上传本地图片后提供删除入口；使用独立兄弟按钮定位在缩略图右上角，避免与卡片选中产生点击歧义。 */}
                <button
                  id="appearance-background-delete"
                  type="button"
                  aria-label="删除自定义背景图片"
                  title="删除自定义图片"
                  disabled={controlsBusy}
                  onClick={removeFile}
                  className={cn(
                    // 按 v0.1.3 基线还原（UIP-0026）：删除按钮继承全局 button 过渡，避免明暗切换期间触发 150ms color 二次过渡
                    "elves-focus-ring appearance-none absolute top-[9px] right-[9px] z-[2] grid h-[22px] w-[22px] place-items-center rounded-[6px] border border-white/25 bg-black/65 p-0 text-white backdrop-blur-[6px]",
                    "cursor-pointer hover:border-white/35 hover:bg-danger-solid disabled:cursor-not-allowed disabled:opacity-50",
                  )}
                >
                  <Icon name="trash" size="12px" />
                </button>
              </div>
            ) : (
              <div className="relative min-w-0">
                <button
                  id="appearance-background-action"
                  type="button"
                  data-background-upload="true"
                  aria-label="上传自定义背景图片"
                  disabled={controlsBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className={tileButtonClass(false)}
                >
                  <span
                    aria-hidden="true"
                    // 按 v0.1.3 基线还原（UIP-0026）：占位框颜色过渡接入 --duration-control-color，切主题期间归零不拖滞
                    className="relative grid aspect-[16/10] w-full place-items-center overflow-hidden rounded-[6px] border border-dashed border-line-heavy bg-transparent text-fg-secondary transition-[background-color,border-color] duration-[var(--duration-control-color,var(--duration-control,150ms))] motion-reduce:transition-none"
                  >
                    <BackgroundImageGlyph />
                  </span>
                  <span className="w-full truncate text-center text-[length:var(--menu-description-font-size,11px)] leading-[1.25]">
                    {busy ? "上传中…" : "上传图片"}
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>

        <BackgroundOpacityRow
          value={appearanceState.backgroundOpacity}
          disabled={controlsBusy || !hasActiveBackground}
          onChange={backgroundOpacity => applySetting({ backgroundOpacity })}
        />

        <SettingRow
          title="图片铺法"
          disabled={controlsBusy || !hasActiveBackground}
          control={
            <Select
              id="appearance-background-fit"
              ariaLabel="图片铺法"
              size="md"
              width={120}
              disabled={controlsBusy || !hasActiveBackground}
              options={BACKGROUND_FIT_OPTIONS}
              value={appearanceState.backgroundFit}
              onValueChange={backgroundFit => applySetting({ backgroundFit })}
            />
          }
        />
      </SettingsCard>

      {/* 用户要求：背景错误提示置于卡片外固定预留槽（margin-top: 6px），避免末行多余底边及报错时推动下方区域跳动。 */}
      <p
        id="appearance-background-status"
        role={errorMessage ? "alert" : "status"}
        aria-live="polite"
        className={cn(
          "-mt-1 mb-0 min-h-[18px] px-0.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.5] break-words text-danger-text",
          !errorMessage && "invisible",
        )}
      >
        {errorMessage || "\u00A0"}
      </p>
    </SettingsSection>
  );
}
