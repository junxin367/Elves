import { type ChangeEvent, type FocusEvent, type InputHTMLAttributes, type KeyboardEvent, type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { type InputControlSize, type InputWidthPreset, UnitInput } from "./ActionInput";
import { Input, type InputProps } from "./Input";

export type DraftInputCommitMode = "blur" | "change";

export interface DraftParseResult<T> {
  readonly valid: boolean;
  readonly value?: T;
  /** 校验通过且需要规范回显时提供的草稿文本（例如数值钳位上限后回填 "32"） */
  readonly normalizedDraft?: string;
  readonly error?: string;
}

export interface DraftInputProps<T = string> extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "value" | "defaultValue" | "type"> {
  /** 外部已确认值的文本表示；输入框未聚焦时自动同步草稿并清空错误 */
  value: string;
  /** 解析并校验当前输入草稿 */
  parse: (raw: string) => DraftParseResult<T>;
  /**
   * 提交回调：
   * - commitMode="blur"（默认）：在失焦或按 Enter 且校验通过时触发；异步返回 false 且当前未聚焦时自动回滚草稿；
   * - commitMode="change"：输入期间只要校验通过即实时触发。
   */
  onCommit: (parsed: T, raw: string) => boolean | void | Promise<boolean | void>;
  /** 提交时机：默认 "blur"（失焦/Enter 提交），实时生效场景传 "change" */
  commitMode?: DraftInputCommitMode;
  /** 仅当草稿与外部值不同或当前存在校验错误时才消费 Escape（用于弹层内输入框放行干净态 Esc 关闭弹层） */
  escapeOnlyWhenDirty?: boolean;
  /** 校验错误文案变化时同步给外层容器（如 SettingRow 预留错误槽） */
  onErrorChange?: (error: string) => void;
  /** 传入右侧单位后缀时渲染 UnitInput，否则渲染普通 Input */
  unit?: ReactNode;
  size?: InputControlSize;
  /** UnitInput 宽度（数字接入 360px～760px 线性收缩） */
  width?: InputWidthPreset | number;
  /** 普通 Input 预设宽度 */
  widthPreset?: InputProps["widthPreset"];
  compact?: boolean;
  type?: "text" | "number";
  inputClassName?: string;
  unitClassName?: string;
  ref?: Ref<HTMLInputElement>;
}

/**
 * 带草稿态的单行输入原语（收敛聚焦保护、外部值同步、Enter 提交与 Escape 撤销/失焦逻辑）：
 * - 聚焦期间不因外部快照刷新覆盖正在输入的内容；
 * - 通过 skipNextBlurCommitRef 防止 Enter / Escape 同步调用 blur() 触发双重提交或误保存；
 * - 传入 unit 时复用 UnitInput，未传时复用 Input，保持外观与焦点描边完全一致。
 */
export function DraftInput<T = string>({
  value,
  parse,
  onCommit,
  commitMode = "blur",
  escapeOnlyWhenDirty = false,
  onErrorChange,
  unit,
  size = "md",
  width = 100,
  widthPreset = "full",
  compact = false,
  type,
  disabled = false,
  className,
  inputClassName,
  unitClassName,
  onFocus,
  onBlur,
  onChange,
  onKeyDown,
  ref,
  ...rest
}: DraftInputProps<T>) {
  const [draft, setDraft] = useState<string>(() => value);
  const [error, setError] = useState<string>("");

  const focusedRef = useRef<boolean>(false);
  const skipNextBlurCommitRef = useRef<boolean>(false);
  const errorRef = useRef<string>("");
  const latestValueRef = useRef<string>(value);
  latestValueRef.current = value;

  const updateError = (nextError: string) => {
    if (errorRef.current === nextError) return;
    errorRef.current = nextError;
    setError(nextError);
    onErrorChange?.(nextError);
  };

  const resetToExternal = (next = latestValueRef.current) => {
    setDraft(next);
    updateError("");
  };

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(value);
      updateError("");
    }
  }, [value]);

  const commitBlurDraft = () => {
    const parsed = parse(draft);
    if (disabled || !parsed.valid || parsed.value === undefined) {
      resetToExternal();
      return;
    }
    const nextDraft = parsed.normalizedDraft ?? draft;
    setDraft(nextDraft);
    updateError("");
    const result = onCommit(parsed.value, draft);
    if (result && typeof (result as Promise<boolean | void>).then === "function") {
      void Promise.resolve(result).then(ok => {
        if (ok === false && !focusedRef.current) {
          resetToExternal();
        }
      });
    } else if (result === false && !focusedRef.current) {
      resetToExternal();
    }
  };

  const handleFocus = (event: FocusEvent<HTMLInputElement>) => {
    focusedRef.current = true;
    skipNextBlurCommitRef.current = false;
    onFocus?.(event);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    const raw = event.target.value;
    setDraft(raw);
    const parsed = parse(raw);
    updateError(parsed.valid ? "" : parsed.error || "输入格式不正确");
    if (commitMode === "change" && !disabled && parsed.valid && parsed.value !== undefined) {
      onCommit(parsed.value, raw);
    }
    onChange?.(event);
  };

  const handleBlur = (event: FocusEvent<HTMLInputElement>) => {
    focusedRef.current = false;
    if (skipNextBlurCommitRef.current) {
      skipNextBlurCommitRef.current = false;
      onBlur?.(event);
      return;
    }
    if (commitMode === "blur") {
      commitBlurDraft();
    } else {
      resetToExternal();
    }
    onBlur?.(event);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      const dirty = Boolean(errorRef.current) || draft.trim().toLowerCase() !== latestValueRef.current.trim().toLowerCase();
      if (escapeOnlyWhenDirty && !dirty) {
        onKeyDown?.(event);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      // 防止同步 blur() 在状态提交前用旧闭包再次触发 commit。
      skipNextBlurCommitRef.current = true;
      resetToExternal();
      event.currentTarget.blur();
      onKeyDown?.(event);
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (commitMode === "blur") {
        skipNextBlurCommitRef.current = true;
        commitBlurDraft();
        event.currentTarget.blur();
      } else if (!errorRef.current) {
        event.currentTarget.blur();
      }
      onKeyDown?.(event);
      return;
    }

    onKeyDown?.(event);
  };

  const invalid = Boolean(error);

  if (unit !== undefined) {
    return (
      <UnitInput
        {...rest}
        ref={ref}
        unit={unit}
        size={size}
        width={width}
        compact={compact}
        type={type ?? "number"}
        disabled={disabled}
        invalid={invalid}
        value={draft}
        className={className}
        inputClassName={inputClassName}
        unitClassName={unitClassName}
        onFocus={handleFocus}
        onChange={handleChange}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
      />
    );
  }

  return (
    <Input
      {...rest}
      ref={ref}
      size={size}
      widthPreset={widthPreset}
      compact={compact}
      type={type ?? "text"}
      disabled={disabled}
      invalid={invalid}
      value={draft}
      className={className}
      onFocus={handleFocus}
      onChange={handleChange}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
    />
  );
}
