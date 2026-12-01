// 代理管理器多行文本框适配层：直接复用 Harness ui/input.js（applyTextarea）与共享 .ui-textarea 样式。

import * as React from "react";
import { applyTextarea } from "@harness-ui/input.js";

export interface HarnessTextareaProps
  extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  mono?: boolean;
}

export const HarnessTextarea = React.forwardRef<HTMLTextAreaElement, HarnessTextareaProps>(
  ({ mono = false, className = "", "aria-invalid": ariaInvalid, ...rest }, forwardedRef) => {
    const innerRef = React.useRef<HTMLTextAreaElement | null>(null);

    React.useLayoutEffect(() => {
      if (!innerRef.current) return;
      applyTextarea(innerRef.current, {
        mono,
        className,
        ariaInvalid:
          ariaInvalid === true || ariaInvalid === "true"
            ? true
            : ariaInvalid === false || ariaInvalid === "false"
              ? false
              : null,
      });
    }, [mono, className, ariaInvalid]);

    return (
      <textarea
        {...rest}
        ref={(node) => {
          innerRef.current = node;
          if (typeof forwardedRef === "function") forwardedRef(node);
          else if (forwardedRef) forwardedRef.current = node;
        }}
        aria-invalid={ariaInvalid}
        className={["ui-textarea", mono ? "ui-textarea--mono" : "", className].filter(Boolean).join(" ")}
      />
    );
  },
);
HarnessTextarea.displayName = "HarnessTextarea";
