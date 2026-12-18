import { DraftInput, PopoverContent, PopoverRoot, PopoverTrigger, cn, useOverlayRegistration } from "@elves/ui";
import { type KeyboardEvent, type PointerEvent, type RefObject, useEffect, useRef, useState } from "react";
import { APPEARANCE_COLOR_PRESETS, type HsvColor, hexToHsv, hsvToHex, normalizeHexColor } from "../model/appearanceColorFont";

export interface ColorPickerPopoverProps {
  /** 颜色项名称（用于无障碍标签，如「强调色」「背景」「前景」「按钮颜色」） */
  label: string;
  /** 当前色值（#rrggbb） */
  color: string;
  /** 触发色块按钮 ID */
  triggerId?: string;
  /** 触发色块无障碍名称 */
  triggerAriaLabel?: string;
  /** 颜色变更实时回调（返回小写 #rrggbb） */
  onChange: (nextHex: string) => void;
  disabled?: boolean;
}

interface ColorPlane2DProps {
  label: string;
  hsv: HsvColor;
  currentHex: string;
  planeRef: RefObject<HTMLDivElement | null>;
  onChangeHsv: (nextHsv: HsvColor) => void;
}

function ColorPlane2D({ label, hsv, currentHex, planeRef, onChangeHsv }: ColorPlane2DProps) {
  const activePointerRef = useRef<number | null>(null);

  const updateFromClientPoint = (clientX: number, clientY: number) => {
    const node = planeRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const s = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const v = 1 - Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    onChangeHsv({ h: hsv.h, s, v });
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || (event.pointerType === "mouse" && event.button !== 0)) return;
    event.preventDefault();
    planeRef.current?.focus({ preventScroll: true });
    activePointerRef.current = event.pointerId;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 合成事件或无指针捕获环境安全降级
    }
    updateFromClientPoint(event.clientX, event.clientY);
  };

  const handlePointerFinish = (event: PointerEvent<HTMLDivElement>, commitFinalPoint: boolean) => {
    if (activePointerRef.current !== event.pointerId) return;
    if (commitFinalPoint) updateFromClientPoint(event.clientX, event.clientY);
    activePointerRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // 忽略释放指针捕获异常
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.1 : 0.01;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      onChangeHsv({ h: hsv.h, s: Math.max(0, Math.min(1, hsv.s + (event.key === "ArrowRight" ? step : -step))), v: hsv.v });
    } else {
      onChangeHsv({ h: hsv.h, s: hsv.s, v: Math.max(0, Math.min(1, hsv.v + (event.key === "ArrowUp" ? step : -step))) });
    }
  };

  const satPercent = Math.round(hsv.s * 100);
  const valPercent = Math.round(hsv.v * 100);

  return (
    <div
      ref={planeRef}
      tabIndex={0}
      role="slider"
      aria-label={`${label}饱和度与亮度`}
      aria-description="左右方向键调整饱和度，上下方向键调整亮度，按住 Shift 加快调整"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={satPercent}
      aria-valuetext={`饱和度 ${satPercent}%，亮度 ${valPercent}%`}
      onPointerDown={handlePointerDown}
      onPointerMove={event => {
        if (activePointerRef.current === event.pointerId) updateFromClientPoint(event.clientX, event.clientY);
      }}
      onPointerUp={event => handlePointerFinish(event, true)}
      onPointerCancel={event => handlePointerFinish(event, false)}
      onKeyDown={handleKeyDown}
      style={{
        background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, transparent), hsl(${hsv.h} 100% 50%)`,
      }}
      className="elves-focus-ring relative aspect-[5/4] w-full shrink-0 cursor-crosshair touch-none rounded-[7px]"
    >
      <span
        aria-hidden="true"
        style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, backgroundColor: currentHex }}
        className="pointer-events-none absolute h-[15px] w-[15px] -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_2px_1px_rgba(0,0,0,0.45)]"
      />
    </div>
  );
}

function ColorPresetsGrid({ label, currentHex, onSelect }: { label: string; currentHex: string; onSelect: (hex: string) => void }) {
  return (
    <div role="group" aria-label={`${label}预设颜色`} className="grid shrink-0 grid-cols-6 gap-1.5">
      {APPEARANCE_COLOR_PRESETS.map(preset => {
        const selected = preset === currentHex;
        return (
          <button
            key={preset}
            type="button"
            aria-label={`${label} ${preset.toUpperCase()}`}
            aria-pressed={selected}
            data-color={preset}
            onClick={() => onSelect(preset)}
            style={{ backgroundColor: preset }}
            className={cn(
              "elves-focus-ring appearance-none m-0 h-6 w-full min-w-0 rounded-[5px] border border-[color-mix(in_srgb,var(--text)_20%,transparent)] p-0",
              "cursor-pointer select-none touch-manipulation",
              selected && "outline outline-2 outline-offset-1 outline-fg",
            )}
          />
        );
      })}
    </div>
  );
}

interface ColorHexFooterProps {
  label: string;
  currentHex: string;
  onValidHex: (hex: string, parsedHsv: HsvColor) => void;
}

// 用户要求仅点击色块触发浮层；连续取色、色相条、预设色与 HEX 独立编辑共用保存逻辑，不保存非法或半截 HEX，失焦恢复实际色值。
// 用户要求（A27 / UIP-0246、UIP-0247）：设置页内的 input/button 等控件及手机端紧凑布局按旧版对齐；
// 色盘底部 HEX 输入框保持基线 36px 高度（size="md"，非 compact，桌面 10px 内边距并在 360px～760px 连续线性收缩至 5px），
// 错误提示无错时不占位，仅报错时展示，使色盘无错态总高严格对齐基线 339.19px。
function ColorHexFooter({ label, currentHex, onValidHex }: ColorHexFooterProps) {
  const [error, setError] = useState<string>("");
  const invalid = Boolean(error);

  return (
    <>
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          aria-hidden="true"
          style={{ backgroundColor: currentHex }}
          className="block h-[15px] w-[15px] shrink-0 rounded-full border border-[color-mix(in_srgb,var(--text)_12%,transparent)]"
        />
        <DraftInput<{ hex: string; hsv: HsvColor }>
          commitMode="change"
          escapeOnlyWhenDirty
          size="md"
          widthPreset="full"
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          aria-label={`${label}色值`}
          data-appearance-escape="restore"
          value={currentHex.toUpperCase()}
          parse={raw => {
            const trimmed = raw.trim();
            const parsed = hexToHsv(trimmed);
            if (!parsed) return { valid: false, error: "请输入 # 加六位十六进制字符。" };
            return { valid: true, value: { hex: trimmed.toLowerCase(), hsv: parsed } };
          }}
          onErrorChange={setError}
          onCommit={({ hex, hsv }) => onValidHex(hex, hsv)}
          className="w-auto min-w-0 flex-1 font-mono uppercase"
        />
      </div>
      {invalid ? (
        <small role="alert" className="block text-[0.85714rem] leading-[1.4] text-danger-text">
          {error}
        </small>
      ) : null}
    </>
  );
}

/**
 * 颜色取色器弹层（仅点击色块触发）：
 * - 包含 HSV 2D 平面取色器（鼠标/触屏拖拽 + 方向键/Shift 10% 步进）、色相条、12 固定预设色块与弹窗内 HEX 输入；
 * - 通过 useOverlayRegistration 接入全局浮层栈，支持 Esc / 外部点击有序关闭。
 */
export function ColorPickerPopover({ label, color, triggerId, triggerAriaLabel, onChange, disabled = false }: ColorPickerPopoverProps) {
  const normalizedColor = normalizeHexColor(color, "#000000");
  const [open, setOpen] = useState<boolean>(false);
  const [hsv, setHsv] = useState<HsvColor>(() => hexToHsv(normalizedColor) ?? { h: 0, s: 0, v: 0 });

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const planeRef = useRef<HTMLDivElement | null>(null);
  const lastEmittedRef = useRef<string>(normalizedColor);

  useEffect(() => {
    if (normalizedColor === lastEmittedRef.current) return;
    lastEmittedRef.current = normalizedColor;
    const parsed = hexToHsv(normalizedColor);
    if (parsed) setHsv(prev => ({ ...parsed, h: parsed.s > 0 ? parsed.h : prev.h }));
  }, [normalizedColor]);

  useOverlayRegistration(
    open,
    () => {
      setOpen(false);
    },
    {
      kind: "popover",
      containsNode: node => Boolean(popupRef.current?.contains(node) || triggerRef.current?.contains(node)),
    },
  );

  const commitHsv = (nextHsv: HsvColor) => {
    setHsv(nextHsv);
    const nextHex = hsvToHex(nextHsv);
    lastEmittedRef.current = nextHex;
    onChange(nextHex);
  };

  // 用户要求只点击色块触发浮层；连续取色、色相条与预设色共用保存逻辑，HEX 字段可独立编辑。
  return (
    <PopoverRoot
      open={open}
      onOpenChange={nextOpen => {
        if (disabled && nextOpen) return;
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger
        ref={triggerRef}
        id={triggerId}
        disabled={disabled}
        aria-label={triggerAriaLabel ?? `${label}颜色`}
        aria-description={normalizedColor.toUpperCase()}
        className={cn(
          // 按 v0.1.3 基线还原（UIP-0026）：色块按钮继承 motion-overlays.css 全局 button 过渡（响应 --duration-control-color: 0s），避免主题切换触发 150ms color 过渡
          "elves-focus-ring appearance-none m-0 grid h-8 w-8 min-w-8 shrink-0 place-items-center rounded-full border border-line bg-transparent p-0",
          "cursor-pointer select-none touch-manipulation hover:enabled:bg-hover",
          "disabled:cursor-not-allowed disabled:opacity-45",
        )}
      >
        <span
          aria-hidden="true"
          style={{ backgroundColor: normalizedColor }}
          className="block h-[15px] w-[15px] rounded-full border border-[color-mix(in_srgb,var(--text)_12%,transparent)]"
        />
      </PopoverTrigger>

      {/* 按 v0.1.3 基线还原（UIP-0247）：取色器不套用菜单字号 13px/1.4，恢复 1rem（14px）字号、normal 行高、overflow-auto、max-height 360px 与 339.19px 无错态高度 */}
      <PopoverContent
        ref={popupRef}
        initialFocus={planeRef}
        side="bottom"
        align="end"
        sideOffset={6}
        role="dialog"
        aria-label={`${label}颜色选择`}
        className="w-[240px] max-h-[min(360px,var(--popup-max-height,80dvh))] gap-3 overflow-auto rounded-[14px] p-3 text-[1rem] leading-[normal]"
      >
        <ColorPlane2D label={label} hsv={hsv} currentHex={normalizedColor} planeRef={planeRef} onChangeHsv={commitHsv} />

        {/* 用户要求（A27 / UIP-0246）：设置页 input 控件（桌面与手机端）按 v0.1.3 基线对齐，还原 appearance:none、margin 2px 0、0°～360° 彩虹轨道与 18px 镂空 2px 白边圆环滑块 */}
        <input
          type="range"
          min={0}
          max={360}
          step={1}
          value={Math.round(hsv.h)}
          aria-label={`${label}色相`}
          onChange={event => commitHsv({ h: Number(event.target.value), s: hsv.s, v: hsv.v })}
          className={cn(
            "appearance-color-hue elves-focus-ring appearance-none [-webkit-appearance:none] mx-0 my-0.5 h-3 min-h-3 w-full shrink-0 cursor-pointer rounded-full border-0 p-0",
            "[background:linear-gradient(to_right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)]",
            "[&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:[-webkit-appearance:none] [&::-webkit-slider-thumb]:h-[18px] [&::-webkit-slider-thumb]:w-[18px] [&::-webkit-slider-thumb]:rounded-[50%] [&::-webkit-slider-thumb]:[border:2px_solid_#fff] [&::-webkit-slider-thumb]:bg-transparent [&::-webkit-slider-thumb]:[box-shadow:0_0_2px_#0008]",
            "[&::-moz-range-thumb]:h-[14px] [&::-moz-range-thumb]:w-[14px] [&::-moz-range-thumb]:rounded-[50%] [&::-moz-range-thumb]:[border:2px_solid_#fff] [&::-moz-range-thumb]:bg-transparent [&::-moz-range-thumb]:[box-shadow:0_0_2px_#0008]",
          )}
        />

        {/* 用户要求保留既有 12 个预设色块，按 6 列两行排布在色相条下方 */}
        <ColorPresetsGrid
          label={label}
          currentHex={normalizedColor}
          onSelect={presetHex => {
            const parsed = hexToHsv(presetHex);
            if (parsed) commitHsv({ ...parsed, h: parsed.s > 0 ? parsed.h : hsv.h });
          }}
        />

        <ColorHexFooter
          label={label}
          currentHex={normalizedColor}
          onValidHex={(nextHex, parsed) => {
            setHsv(prev => ({ ...parsed, h: parsed.s > 0 ? parsed.h : prev.h }));
            lastEmittedRef.current = nextHex;
            onChange(nextHex);
          }}
        />
      </PopoverContent>
    </PopoverRoot>
  );
}
