import { Button, DraftInput, Icon, Select, type SelectOption, cn } from "@elves/ui";
import { type ChangeEvent, useEffect, useRef, useState } from "react";
import { readAndValidateBackgroundFile } from "../model/appearanceColorFont";
import { APPEARANCE_BOUNDS, type BackgroundFit, parseAppearanceNumberInput } from "../model/appearanceModel";
import type { SettingsAppearanceRuntimeState, SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface BackgroundImageCardProps {
  bridge: SettingsRuntimeBridge;
  /** 当前外观状态快照 */
  appearanceState: SettingsAppearanceRuntimeState;
  /** 外部互斥忙碌态（例如「恢复默认外观」执行中） */
  externalBusy?: boolean;
  /** 背景图上传/移除忙碌态变化时通知父组件，避免并发重置冲突 */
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
      width={14}
      height={14}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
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

// 用户要求背景图片透明度默认 5%（范围 1～100%），统一接入带单位数字框并在无背景图时禁用，配合 0 位移预留错误槽防止挤压。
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
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            type="range"
            min={bounds.min}
            max={bounds.max}
            step={1}
            disabled={disabled}
            value={value}
            aria-label="背景透明度滑块"
            onChange={event => {
              const nextValue = Number(event.target.value);
              if (Number.isInteger(nextValue) && nextValue >= bounds.min && nextValue <= bounds.max) {
                setError("");
                onChange(nextValue);
              }
            }}
            className="h-1.5 w-28 cursor-pointer accent-accent-solid disabled:cursor-not-allowed disabled:opacity-45"
          />
          <DraftInput<number>
            id="appearance-background-opacity"
            unit="%"
            width={100}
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
        </div>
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

  const runFileTask = async (task: () => Promise<{ dataUrl: string; name: string }>, errorFallback: string) => {
    if (busy || externalBusy) return;
    const operation = ++operationRef.current;
    setBusy(true);
    onBusyChange?.(true);
    setErrorMessage("");
    try {
      const nextRecord = await task();
      if (!mountedRef.current || operation !== operationRef.current) return;
      bridge.appearance.updateState({ remoteBackground: nextRecord });
      bridge.appearance.applyAppearance(true);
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
      return record;
    }, "背景图片保存失败。");
  };

  const removeFile = () => {
    void runFileTask(async () => {
      await bridge.appearance.clearRemoteBackground();
      return { dataUrl: "", name: "" };
    }, "背景图片移除失败。");
  };

  return { busy, errorMessage, uploadFile, removeFile };
}

/**
 * 外观设置：背景图片分组卡片。
 * - 支持 PNG/JPG/WebP/GIF 上传（≤15MB 且 ≤1 亿像素，经 readAndValidateBackgroundFile 校验后写入本地存储）；
 * - 提供移除、缩略图与文件名预览、透明度滑块 + 百分比数值框、图片铺法 Select 与卡片外 0 位移预留错误槽。
 */
export function BackgroundImageCard({ bridge, appearanceState, externalBusy = false, onBusyChange, onAppearanceUpdated, className }: BackgroundImageCardProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { busy, errorMessage, uploadFile, removeFile } = useBackgroundFileActions(bridge, externalBusy, onBusyChange, onAppearanceUpdated);

  const remoteBackground = appearanceState.remoteBackground;
  const hasBackground = Boolean(remoteBackground.dataUrl);
  const controlsBusy = busy || externalBusy;

  const applySetting = (patch: Partial<SettingsAppearanceRuntimeState>) => {
    bridge.appearance.updateState(patch);
    bridge.appearance.applyAppearance(true);
    onAppearanceUpdated();
  };

  return (
    <SettingsSection title="背景图片" className={className}>
      <SettingsCard>
        <SettingRow
          title="图片"
          control={
            <div className="inline-flex items-center gap-2">
              <input
                ref={fileInputRef}
                id="appearance-background-input"
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                hidden
                onChange={uploadFile}
              />
              <Button
                id="appearance-background-action"
                variant="secondary"
                size="md"
                loading={busy}
                disabled={externalBusy}
                leadingIcon={hasBackground ? <Icon name="trash" size={14} /> : <BackgroundImageGlyph />}
                onClick={() => {
                  if (hasBackground) removeFile();
                  else fileInputRef.current?.click();
                }}
              >
                {hasBackground ? "移除" : "上传"}
              </Button>
            </div>
          }
        />

        {hasBackground ? (
          <div id="appearance-background-preview" className="flex items-center gap-3 border-b border-line px-4 py-2.5">
            <img
              id="appearance-background-thumbnail"
              src={remoteBackground.dataUrl}
              alt=""
              className="h-10 w-16 shrink-0 rounded-[6px] border border-line object-cover"
            />
            <span
              id="appearance-background-name"
              title={remoteBackground.name || "背景图片"}
              className="min-w-0 flex-1 truncate text-[length:var(--control-font-size-sm,12px)] text-fg-secondary"
            >
              {remoteBackground.name || "背景图片"}
            </span>
          </div>
        ) : null}

        <BackgroundOpacityRow
          value={appearanceState.backgroundOpacity}
          disabled={controlsBusy || !hasBackground}
          onChange={backgroundOpacity => applySetting({ backgroundOpacity })}
        />

        <SettingRow
          title="图片铺法"
          disabled={controlsBusy || !hasBackground}
          control={
            <Select
              id="appearance-background-fit"
              ariaLabel="图片铺法"
              size="md"
              width={120}
              disabled={controlsBusy || !hasBackground}
              options={BACKGROUND_FIT_OPTIONS}
              value={appearanceState.backgroundFit}
              onValueChange={backgroundFit => applySetting({ backgroundFit })}
            />
          }
        />
      </SettingsCard>

      {/* 用户要求：背景错误提示置于卡片外固定预留槽，避免末行多余底边及报错时推动下方区域跳动。 */}
      <p
        id="appearance-background-status"
        role={errorMessage ? "alert" : "status"}
        aria-live="polite"
        className={cn(
          "m-0 min-h-[18px] px-0.5 text-[length:var(--control-font-size-sm,12px)] leading-[1.5] break-words text-danger-text",
          !errorMessage && "invisible",
        )}
      >
        {errorMessage || "\u00A0"}
      </p>
    </SettingsSection>
  );
}
