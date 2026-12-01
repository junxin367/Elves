// 代理管理器状态徽章适配层：直接复用 Harness ui/badge.js（applyBadge）与共享 .ui-badge 样式，取代独立 ui/badge.tsx。

import * as React from "react";
import { applyBadge, type HarnessBadgeSize, type HarnessBadgeVariant } from "@harness-ui/badge.js";

export type { HarnessBadgeSize, HarnessBadgeVariant };

export interface HarnessBadgeProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, "title"> {
  variant?: HarnessBadgeVariant;
  size?: HarnessBadgeSize;
  dot?: boolean;
  title?: string;
}

export const HarnessBadge = React.forwardRef<HTMLSpanElement, HarnessBadgeProps>(
  ({ variant = "neutral", size = "md", dot = false, title, className = "", children, ...rest }, forwardedRef) => {
    const innerRef = React.useRef<HTMLSpanElement | null>(null);
    const tooltip = typeof title === "string" && title.trim() ? title.trim() : undefined;

    React.useLayoutEffect(() => {
      if (!innerRef.current) return;
      applyBadge(innerRef.current, { variant, size, className });
    }, [variant, size, className]);

    return (
      <span
        {...rest}
        ref={(node) => {
          innerRef.current = node;
          if (typeof forwardedRef === "function") forwardedRef(node);
          else if (forwardedRef) forwardedRef.current = node;
        }}
        className={[
          "ui-badge",
          `ui-badge--${variant}`,
          size !== "md" ? `ui-badge--${size}` : "",
          className,
        ]
          .filter(Boolean)
          .join(" ")}
        // 统一通过管理器深色 TooltipLayer 呈现提示，不透传原生 title 避免出现系统白底气泡。
        data-tooltip={rest["data-tooltip" as keyof typeof rest] ?? tooltip}
      >
        {dot ? <span className="ui-badge-dot" aria-hidden="true" /> : null}
        {children}
      </span>
    );
  },
);
HarnessBadge.displayName = "HarnessBadge";
