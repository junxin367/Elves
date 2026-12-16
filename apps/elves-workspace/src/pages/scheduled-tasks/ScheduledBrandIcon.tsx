import { Icon, cn } from "@elves/ui";
import { InstanceBackendIcon } from "../../workspace/shell/ShellIcons";

export interface ScheduledBrandIconProps {
  backend?: string;
  size?: number | string;
  className?: string;
}

/*
 * 复用 workspace/shell/ShellIcons.tsx 的官方品牌剪影，未知后端回退时钟图标，杜绝跨模块复制 SVG 路径。
 */
export function ScheduledBrandIcon({ backend, size = 14, className }: ScheduledBrandIconProps) {
  const normalized = String(backend || "").toLowerCase();
  if (normalized === "codex" || normalized === "claude" || normalized === "antigravity") {
    const numericSize = typeof size === "number" ? size : Number.parseFloat(size) || 14;
    return <InstanceBackendIcon backend={normalized} size={numericSize} className={className} />;
  }
  return <Icon name="clock" size={size} className={className} />;
}

export function ScheduledModelIcon({ size = 13, className }: { size?: number | string; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn("block shrink-0 p-0 m-0", className)}
    >
      <path d="m12 3 7.5 4.3v8.7L12 20.3 4.5 16V7.3Z" />
      <path d="m4.5 7.3 7.5 4.4 7.5-4.4M12 11.7v8.6" />
    </svg>
  );
}
