import { cn } from "@elves/ui";
import type { ReactNode } from "react";

// 用户要求（6072e9be6 subagents.js:157 & conversation.css:1096）：
// 子智能体内置图标扩展为 12 套独立几何图形与 12 色（0～5 保留原色，6～11 新增且浅深背景均满足非文本 >= 3:1），
// 按显示名称 FNV-1a 哈希稳定映射，保持正文卡片、关联菜单与子智能体列表三处完全同源一致。
export const SUBAGENT_VARIANT_COLORS: readonly string[] = [
  "#35aa87",
  "#df8c4f",
  "#8a70dc",
  "#d96591",
  "#4a91d1",
  "#9a9b3c",
  "#2699b0",
  "#d8645a",
  "#6278df",
  "#3d9b4d",
  "#be68c9",
  "#b68422",
];

export function hashSubagentVariant(name: string | null | undefined): number {
  const normalized = typeof name === "string" ? name : String(name ?? "");
  let hash = 2166136261;
  for (const ch of normalized) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 12;
}

const SUNBURST_ANGLES = Array.from({ length: 16 }, (_, idx) => idx * 22.5);

function SubagentGeometricGlyph({ variant }: { readonly variant: number }): ReactNode {
  switch (variant % 12) {
    case 0:
      return (
        <>
          <circle cx={10} cy={5} r={3} />
          <circle cx={14.33} cy={7.5} r={3} />
          <circle cx={14.33} cy={12.5} r={3} />
          <circle cx={10} cy={15} r={3} />
          <circle cx={5.67} cy={12.5} r={3} />
          <circle cx={5.67} cy={7.5} r={3} />
          <circle cx={10} cy={10} r={3} />
        </>
      );
    case 1:
      return (
        <path d="M10 10C3 10 1 5 5 3 9 1 10 6 10 10ZM10 10C10 3 15 1 17 5 19 9 14 10 10 10ZM10 10C17 10 19 15 15 17 11 19 10 14 10 10ZM10 10C10 17 5 19 3 15 1 11 6 10 10 10Z" />
      );
    case 2:
      return <path d="M10 1.5 12.5 7.5 18.5 10 12.5 12.5 10 18.5 7.5 12.5 1.5 10 7.5 7.5Z" />;
    case 3:
      return <path d="M10 2v16M2 10h16M4.35 4.35l11.3 11.3M4.35 15.65l11.3-11.3" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" />;
    case 4:
      return <path d="M10 2 18 10 10 18 2 10Z" />;
    case 5:
      return (
        <>
          {SUNBURST_ANGLES.map(angle => (
            <path key={angle} d="M10 2v5.5" transform={`rotate(${angle} 10 10)`} />
          ))}
        </>
      );
    case 6:
      return <path d="M10 2 16.93 6v8L10 18 3.07 14V6Z" />;
    case 7:
      return (
        <>
          <circle cx={10} cy={6.2} r={3.6} />
          <circle cx={6.7} cy={12.2} r={3.6} />
          <circle cx={13.3} cy={12.2} r={3.6} />
        </>
      );
    case 8:
      return (
        <>
          <circle cx={10} cy={10} r={6.8} fill="none" strokeWidth={2} />
          <circle cx={10} cy={10} r={2.6} />
        </>
      );
    case 9:
      return <path d="M10 1.8 12.1 6.3 17.1 5.9 14.2 10 17.1 14.1 12.1 13.7 10 18.2 7.9 13.7 2.9 14.1 5.8 10 2.9 5.9 7.9 6.3Z" />;
    case 10:
      return (
        <>
          <rect x={7.5} y={2.2} width={5} height={15.6} rx={2.5} />
          <rect x={2.2} y={7.5} width={15.6} height={5} rx={2.5} />
        </>
      );
    default:
      return (
        <>
          <circle cx={6.2} cy={6.2} r={2.8} />
          <circle cx={13.8} cy={6.2} r={2.8} />
          <circle cx={6.2} cy={13.8} r={2.8} />
          <circle cx={13.8} cy={13.8} r={2.8} />
        </>
      );
  }
}

export interface SubagentAvatarIconProps {
  /** 子智能体显示名称（用于 FNV-1a 稳定哈希映射 12 套几何图形与 12 色） */
  readonly name: string | null | undefined;
  /** 是否处于运行态：开启 6s 匀速轻缓自旋（无外扩波纹环），完成态立即定格 */
  readonly running?: boolean;
  /** 可选自定义颜色覆写（无传值时默认按 12 色哈希表着色） */
  readonly colorOverride?: string;
  /** 容器尺寸 class，默认对齐 6072e9be6 conversation.css:1092 的 1.14286rem（16px 随界面字号缩放） */
  readonly className?: string;
}

/**
 * 子智能体同源 12 色几何图标（对齐 6072e9be6 subagents.js:181 & conversation.css:1092-1108）：
 * 供正文 SubagentCard、会话关联菜单与子智能体列表页共用，杜绝用入口拓扑图标代替单条子智能体标识。
 */
export function SubagentAvatarIcon({ name, running = false, colorOverride, className }: SubagentAvatarIconProps) {
  const variant = hashSubagentVariant(name);
  const resolvedColor = colorOverride || SUBAGENT_VARIANT_COLORS[variant] || SUBAGENT_VARIANT_COLORS[0];

  return (
    <span
      data-variant={variant}
      data-running={running ? "true" : "false"}
      aria-hidden="true"
      style={{ color: resolvedColor }}
      className={cn("subagent-icon inline-flex h-[1.14286rem] w-[1.14286rem] shrink-0 items-center justify-center self-center leading-none", className)}
    >
      <svg
        viewBox="0 0 20 20"
        width={16}
        height={16}
        fill="currentColor"
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinecap="round"
        aria-hidden="true"
        focusable="false"
        className={cn("block h-full w-full overflow-visible", running && "animate-[spin_6s_linear_infinite] motion-reduce:animate-none")}
      >
        <SubagentGeometricGlyph variant={variant} />
      </svg>
    </span>
  );
}
