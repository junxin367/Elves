import { Button, DraftInput, Select, type SelectOption, cn } from "@elves/ui";
import { type ReactNode, useMemo, useState } from "react";
import { detectAvailableFontOptions, isValidFontFamily } from "../model/appearanceColorFont";
import { APPEARANCE_BOUNDS, FONT_WEIGHT_CHOICES, type FontWeightChoice, parseAppearanceNumberInput } from "../model/appearanceModel";
import type { SettingsAppearanceRuntimeState, SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface TypographyAdvancedCardProps {
  bridge: SettingsRuntimeBridge;
  /** 当前外观状态快照 */
  appearanceState: SettingsAppearanceRuntimeState;
  /** 字体、字重或字号变更后通知父级刷新快照 */
  onAppearanceUpdated: () => void;
  /** 是否默认展开高级折叠区，默认 false */
  defaultOpen?: boolean;
  className?: string;
}

const DEFAULT_UI_FONT_STACK = '-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
const DEFAULT_CODE_FONT_STACK = 'ui-monospace,"SFMono-Regular","SF Mono",Menlo,Consolas,"Liberation Mono",monospace';

const FONT_WEIGHT_OPTIONS: ReadonlyArray<SelectOption<string>> = [
  { value: "400", label: "常规" },
  { value: "500", label: "中等" },
  { value: "600", label: "半粗" },
];

function buildPreviewFontStack(family: string, fallback: string): string {
  const trimmed = family.trim();
  return trimmed ? `${JSON.stringify(trimmed)}, ${fallback}` : fallback;
}

interface FontSizeRowProps {
  id: string;
  title: string;
  description?: string;
  min: number;
  max: number;
  value: number;
  leadingControl?: ReactNode;
  onCommit: (nextSize: number) => void;
}

/**
 * 统一字号输入行（用户特定要求：所有字号统一改为带单位数字输入框并接入公共内嵌后缀数字框组件，Enter 或失焦才应用；
 * 界面 10～32、代码 8～32、文件阅读 6～32，最大值统一 32px 且超出按 32 填入，低于下限/空值/小数恢复旧值，并接入 0 增高错误容器）。
 */
function FontSizeRow({ id, title, description, min, max, value, leadingControl, onCommit }: FontSizeRowProps) {
  const [error, setError] = useState<string>("");

  return (
    <SettingRow
      title={title}
      description={description}
      error={error}
      reserveErrorSlot={!description}
      control={
        <div className="inline-flex items-center gap-2">
          {leadingControl}
          <DraftInput<number>
            id={id}
            unit="px"
            width={120}
            size="md"
            min={min}
            max={max}
            step={1}
            aria-label={title}
            aria-description={`输入 ${min}～${max}px，按 Enter 或离开输入框应用`}
            data-appearance-escape="restore"
            value={String(value)}
            parse={raw => {
              const parsed = parseAppearanceNumberInput(raw, { min, max, clampToMax: true });
              if (!parsed.valid || parsed.value === null) {
                return { valid: false, error: `范围 ${min}～${max}px 整数` };
              }
              return { valid: true, value: parsed.value, normalizedDraft: String(parsed.value) };
            }}
            onErrorChange={setError}
            onCommit={nextValue => {
              if (nextValue !== value) onCommit(nextValue);
            }}
          />
        </div>
      }
    />
  );
}

interface FontGroupRowsProps {
  fontId: string;
  fontLabel: string;
  fontValue: string;
  fontOptions: ReadonlyArray<SelectOption<string>>;
  sizeId: string;
  sizeLabel: string;
  sizeMin: number;
  sizeMax: number;
  sizeValue: number;
  weightId: string;
  weightLabel: string;
  weightValue: FontWeightChoice;
  onFontChange: (family: string) => void;
  onSizeCommit: (size: number) => void;
  onWeightChange: (weight: string) => void;
  preview: ReactNode;
}

function FontGroupRows({
  fontId,
  fontLabel,
  fontValue,
  fontOptions,
  sizeId,
  sizeLabel,
  sizeMin,
  sizeMax,
  sizeValue,
  weightId,
  weightLabel,
  weightValue,
  onFontChange,
  onSizeCommit,
  onWeightChange,
  preview,
}: FontGroupRowsProps) {
  // 用户要求界面字体位于界面字号上方（同属字体与排版分组）；字体与两种字重均复用统一 Select 组件，不请求本地字体权限。
  return (
    <>
      <SettingRow
        title={fontLabel}
        /* 对齐 6072e9be6 features.css:1619：界面字体与代码字体 Select 桌面端统一 120px */
        control={<Select id={fontId} ariaLabel={fontLabel} size="md" width={120} options={fontOptions} value={fontValue} onValueChange={onFontChange} />}
      />
      <FontSizeRow id={sizeId} title={sizeLabel} min={sizeMin} max={sizeMax} value={sizeValue} onCommit={onSizeCommit} />
      <SettingRow
        title={weightLabel}
        control={
          <Select
            id={weightId}
            ariaLabel={weightLabel}
            size="md"
            width={120}
            options={FONT_WEIGHT_OPTIONS}
            value={String(weightValue)}
            onValueChange={onWeightChange}
          />
        }
      />
      {preview}
    </>
  );
}

/**
 * 外观设置：「高级」折叠区内的字体与排版卡片。
 * - 通过 detectAvailableFontOptions 在当前设备 Canvas 探测 39 种字体并保留已存自定义字体；
 * - 提供界面字体/字号/字重与实时预览句、代码字体/字号/字重与实时预览块，以及文件阅读字号与恢复默认 (13px)。
 */
export function TypographyAdvancedCard({ bridge, appearanceState, onAppearanceUpdated, defaultOpen = false, className }: TypographyAdvancedCardProps) {
  const uiFontOptions = useMemo<SelectOption<string>[]>(() => detectAvailableFontOptions(appearanceState.uiFont), [appearanceState.uiFont]);
  const codeFontOptions = useMemo<SelectOption<string>[]>(() => detectAvailableFontOptions(appearanceState.codeFont), [appearanceState.codeFont]);

  const applyUpdate = (patch: Partial<SettingsAppearanceRuntimeState>) => {
    bridge.appearance.updateState(patch);
    bridge.appearance.applyAppearance(true);
    onAppearanceUpdated();
  };

  const handleFontChange = (key: "uiFont" | "codeFont", nextFamily: string) => {
    const trimmed = nextFamily.trim();
    if (isValidFontFamily(trimmed)) applyUpdate({ [key]: trimmed });
  };

  const handleWeightChange = (key: "uiFontWeight" | "codeFontWeight", rawWeight: string) => {
    const parsed = Number(rawWeight) as FontWeightChoice;
    if (FONT_WEIGHT_CHOICES.includes(parsed)) applyUpdate({ [key]: parsed });
  };

  const readingBounds = APPEARANCE_BOUNDS.fileReadingFontSize;

  return (
    <details open={defaultOpen || undefined} className={cn("group", className)}>
      {/* 按 v0.1.3 基线还原（UIP-0249 / style.css:3824-3827,490）：summary 去除水平内边距与圆角、gap 8px、字重 400、悬停保持 var(--muted)、focus-visible 内缩 -1px，箭头使用 20px 行高 1 的 › 字符（总宽 40.31px）；同步保留 UIP-0250 的 150ms 旋转过渡。 */}
      <summary className="elves-focus-ring flex min-h-8 w-fit cursor-pointer list-none items-center gap-2 rounded-none px-0 text-[length:var(--control-font-size-md,13px)] font-normal text-muted select-none focus-visible:-outline-offset-1 [&::-webkit-details-marker]:hidden">
        高级
        <span
          aria-hidden="true"
          className="inline-block text-[20px] leading-none transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
        >
          ›
        </span>
      </summary>

      <div className="mt-3">
        <SettingsSection title="字体与排版">
          <SettingsCard>
            <FontGroupRows
              fontId="appearance-ui-font"
              fontLabel="界面字体"
              fontValue={appearanceState.uiFont}
              fontOptions={uiFontOptions}
              sizeId="appearance-font"
              sizeLabel="界面字号"
              sizeMin={APPEARANCE_BOUNDS.fontSize.min}
              sizeMax={APPEARANCE_BOUNDS.fontSize.max}
              sizeValue={appearanceState.fontSize}
              weightId="appearance-ui-font-weight"
              weightLabel="界面字重"
              weightValue={appearanceState.uiFontWeight}
              onFontChange={value => handleFontChange("uiFont", value)}
              onSizeCommit={fontSize => applyUpdate({ fontSize })}
              onWeightChange={value => handleWeightChange("uiFontWeight", value)}
              preview={
                <p
                  data-workspace-surface="subtle"
                  className="m-0 border-b border-line bg-side px-4 py-3 text-fg select-text"
                  style={{
                    fontFamily: buildPreviewFontStack(appearanceState.uiFont, DEFAULT_UI_FONT_STACK),
                    fontSize: `${appearanceState.fontSize}px`,
                    fontWeight: appearanceState.uiFontWeight,
                    lineHeight: 1.5,
                  }}
                >
                  Elves · 你好，开始新的会话 Aa 012345
                </p>
              }
            />

            <FontGroupRows
              fontId="appearance-code-font"
              fontLabel="代码字体"
              fontValue={appearanceState.codeFont}
              fontOptions={codeFontOptions}
              sizeId="appearance-code-font-size"
              sizeLabel="代码字号"
              sizeMin={APPEARANCE_BOUNDS.codeFontSize.min}
              sizeMax={APPEARANCE_BOUNDS.codeFontSize.max}
              sizeValue={appearanceState.codeFontSize}
              weightId="appearance-code-font-weight"
              weightLabel="代码字重"
              weightValue={appearanceState.codeFontWeight}
              onFontChange={value => handleFontChange("codeFont", value)}
              onSizeCommit={codeFontSize => applyUpdate({ codeFontSize })}
              onWeightChange={value => handleWeightChange("codeFontWeight", value)}
              preview={
                // 按 v0.1.3 基线还原（UIP-0248 / style.css:4878）：代码预览块使用独立 code-preview 表面标记，开启背景图时应用 65% 半透明 --code 底色，避免被 subtle(--side-tint) 覆写。
                <pre
                  data-workspace-surface="code-preview"
                  className="m-0 overflow-x-auto border-b border-line bg-code px-4 py-3 text-fg select-text"
                  style={{
                    fontFamily: buildPreviewFontStack(appearanceState.codeFont, DEFAULT_CODE_FONT_STACK),
                    fontSize: `${appearanceState.codeFontSize}px`,
                    fontWeight: appearanceState.codeFontWeight,
                    lineHeight: 1.7,
                  }}
                >
                  {'const greeting = "Hello, 你好";\n0123456789  () [] {} =>'}
                </pre>
              }
            />

            <FontSizeRow
              id="appearance-file-reading-font"
              title="文件阅读字号"
              description="用于变更预览与文件查看。"
              min={readingBounds.min}
              max={readingBounds.max}
              value={appearanceState.fileReadingFontSize}
              leadingControl={
                <Button
                  id="appearance-file-reading-font-reset"
                  variant="text"
                  size="md"
                  disabled={appearanceState.fileReadingFontSize === readingBounds.default}
                  title={`恢复为 ${readingBounds.default}px`}
                  onClick={() => applyUpdate({ fileReadingFontSize: readingBounds.default })}
                >
                  恢复默认
                </Button>
              }
              onCommit={fileReadingFontSize => applyUpdate({ fileReadingFontSize })}
            />
          </SettingsCard>
        </SettingsSection>
      </div>
    </details>
  );
}
