import { ActionInput, ActionInputButton, type ActionInputProps, Icon } from "@elves/ui";
import { useState } from "react";

export interface SecretActionInputProps extends Omit<ActionInputProps, "type" | "actions" | "value" | "onChange" | "onCopy"> {
  /** 密钥中文标签（用于显隐与复制按钮的可访问名称，如「访问密钥」「FRP Token」「ngrok Token」） */
  secretLabel: string;
  value: string;
  onValueChange: (nextValue: string) => void;
  onCopy: (value: string) => void | Promise<void>;
  /** 可选受控显隐状态；省略时组件内部自管 */
  visible?: boolean;
  onVisibleChange?: (nextVisible: boolean) => void;
}

/**
 * 带显隐眼睛切换与一键复制按钮的密钥单行输入框：
 * 复用 @elves/ui ActionInput + ActionInputButton（方案 C 透明无底框后置按钮），
 * 默认遮挡为 password，空值或禁用时同步禁用显隐与复制操作。
 */
export function SecretActionInput({
  secretLabel,
  value,
  onValueChange,
  onCopy,
  visible,
  onVisibleChange,
  disabled = false,
  autoComplete = "off",
  spellCheck = false,
  ...rest
}: SecretActionInputProps) {
  const [internalVisible, setInternalVisible] = useState(false);
  const isControlled = visible !== undefined;
  const isVisible = isControlled ? visible : internalVisible;
  const actionsDisabled = disabled || !value;

  const toggleVisible = () => {
    const next = !isVisible;
    if (!isControlled) {
      setInternalVisible(next);
    }
    onVisibleChange?.(next);
  };

  return (
    <ActionInput
      type={isVisible ? "text" : "password"}
      value={value}
      disabled={disabled}
      autoComplete={autoComplete}
      spellCheck={spellCheck}
      onChange={event => onValueChange(event.target.value)}
      actions={
        <>
          <ActionInputButton label={`${isVisible ? "隐藏" : "显示"}${secretLabel}`} aria-pressed={isVisible} disabled={actionsDisabled} onClick={toggleVisible}>
            <Icon name={isVisible ? "eyeOff" : "eye"} size={16} />
          </ActionInputButton>
          <ActionInputButton
            label={`复制${secretLabel}`}
            disabled={actionsDisabled}
            onClick={() => {
              void onCopy(value);
            }}
          >
            <Icon name="copy" size={16} />
          </ActionInputButton>
        </>
      }
      {...rest}
    />
  );
}
