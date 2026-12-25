import { cn } from "@elves/ui";
import type { ReactNode } from "react";

// 用户要求（6072e9be6 subagents.js:157 & conversation.css:1096，2026-12-24 扩展至 20 套，2026-12-25 调整 #3/#5/#17）：
// 子智能体内置图标扩展为 20 套独立几何图形与 20 色（0～5 除 #3 改亮琥珀橙外保留原色，6～11 一期扩展，12～19 二期扩展且浅深背景均满足非文本 >= 3:1），
// 按显示名称 FNV-1a 哈希稳定映射，保持正文卡片、关联菜单与子智能体列表三处完全同源一致。
export const SUBAGENT_VARIANT_COLORS: readonly string[] = [
  "#35aa87",
  "#df8c4f",
  "#8a70dc",
  // 用户要求（2026-12-25）：替换原偏灰 #d96591，且避免红色系，改用高饱和亮琥珀橙（浅底 3.19:1 / 深底 4.99:1）。
  "#d97706",
  "#4a91d1",
  "#9a9b3c",
  "#2699b0",
  "#d8645a",
  "#6278df",
  "#3d9b4d",
  "#be68c9",
  "#b68422",
  "#c94b57",
  "#cc7033",
  "#769e2e",
  "#2d8c7b",
  "#2b7ea8",
  "#5a6cc7",
  "#8e58b8",
  "#b84c8e",
];

export function hashSubagentVariant(name: string | null | undefined): number {
  const normalized = typeof name === "string" ? name : String(name ?? "");
  let hash = 2166136261;
  for (const ch of normalized) {
    hash ^= ch.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % SUBAGENT_VARIANT_COLORS.length;
}

function SubagentGeometricGlyph({ variant }: { readonly variant: number }): ReactNode {
  switch (variant % SUBAGENT_VARIANT_COLORS.length) {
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
      // 用户要求（2026-12-25）：替换原八角米字星，改用圆润胖海星（纯实心，5 折旋转围绕 (10, 10) 居中自旋）。
      return (
        <path d="M8.35 6.61Q8.22 4.69 9.08 3.26Q10.00 2.40 10.92 3.26Q11.78 4.69 11.65 6.61Q12.09 7.13 12.71 7.38Q14.50 6.67 16.12 7.04Q17.23 7.65 16.69 8.80Q15.60 10.05 13.73 10.52Q13.38 11.10 13.33 11.77Q14.56 13.25 14.71 14.91Q14.47 16.15 13.21 15.99Q11.68 15.34 10.65 13.71Q10.00 13.55 9.35 13.71Q8.32 15.34 6.79 15.99Q5.53 16.15 5.29 14.91Q5.44 13.25 6.67 11.77Q6.62 11.10 6.27 10.52Q4.40 10.05 3.31 8.80Q2.77 7.65 3.88 7.04Q5.50 6.67 7.29 7.38Q7.91 7.13 8.35 6.61Z" />
      );
    case 4:
      return <path d="M10 2 18 10 10 18 2 10Z" />;
    case 5:
      // 用户要求（2026-12-25）：替换原 16 射线太阳芒（小尺寸细碎且旋转辨识度低），改用饱满斜置实心新月（1 折对称，6s 自旋肉眼清晰可辨）。
      return <path d="M15.56 4.98A7.2 7.2 0 1 0 15.56 15.02A5.2 5.2 0 1 1 15.56 4.98Z" transform="rotate(-25 10 10)" />;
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
      // 用户要求（2026-12-24）：替换原纯圆靶心与细线旋臂，改为实心饱满、旋转可见度高的六瓣波浪花。
      return <path d="M10 5.4Q15 1.34 13.98 7.7Q20 10 13.98 12.3Q15 18.66 10 14.6Q5 18.66 6.02 12.3Q0 10 6.02 7.7Q5 1.34 10 5.4Z" />;
    case 9:
      return <path d="M10 1.8 12.1 6.3 17.1 5.9 14.2 10 17.1 14.1 12.1 13.7 10 18.2 7.9 13.7 2.9 14.1 5.8 10 2.9 5.9 7.9 6.3Z" />;
    case 10:
      return (
        <>
          <rect x={7.5} y={2.2} width={5} height={15.6} rx={2.5} />
          <rect x={2.2} y={7.5} width={15.6} height={5} rx={2.5} />
        </>
      );
    case 11:
      // 用户要求（2026-12-24）：替换原四点矩阵，改用饱满实心的八角星。
      return (
        <path d="M10 2.2L11.84 5.57L15.52 4.48L14.43 8.16L17.8 10L14.43 11.84L15.52 15.52L11.84 14.43L10 17.8L8.16 14.43L4.48 15.52L5.57 11.84L2.2 10L5.57 8.16L4.48 4.48L8.16 5.57Z" />
      );
    // 用户要求（2026-12-24）：在 12 套基础上新增 8 套（#12～#19，共 20 套），均避免纯圆以确保 6s 匀速自旋动画肉眼可辨。
    case 12:
      return <path d="M10 2.2L12 7.25L17.42 7.59L13.23 11.05L14.58 16.31L10 13.4L5.42 16.31L6.77 11.05L2.58 7.59L8 7.25Z" />;
    case 13:
      return <path d="M10 2.6L16.41 13.7L3.59 13.7Z" />;
    case 14:
      // 用户要求（2026-12-24）：替换原三叶实心涡轮，改用对称饱满的实心三叶草。
      return (
        <path d="M10 10C5.57 4.33 7.52 1.35 10 2.4C12.48 1.35 14.43 4.33 10 10ZM10 10C17.13 9 18.73 12.18 16.58 13.8C16.25 16.47 12.7 16.68 10 10ZM10 10C7.3 16.68 3.75 16.47 3.42 13.8C1.27 12.18 2.87 9 10 10Z" />
      );
    case 15:
      // 用户要求（2026-12-24）：替换原空心圆角方框，改用饱满实心正五边形。
      return <path d="M10 2.6L17.04 7.71L14.35 15.99L5.65 15.99L2.96 7.71Z" />;
    case 16:
      // 用户要求（2026-12-24）：替换原双翼沙漏，改用四叶饱满圆花（中心补圆确保实心一体）。
      return (
        <>
          <circle cx={10} cy={6} r={3.2} />
          <circle cx={14} cy={10} r={3.2} />
          <circle cx={10} cy={14} r={3.2} />
          <circle cx={6} cy={10} r={3.2} />
          <circle cx={10} cy={10} r={2.6} />
        </>
      );
    case 17:
      // 用户要求（2026-12-25）：由实心叶脉橄榄叶切换为无根部镂空主脉阔叶（1 折对称，6s 自旋辨识度高）。
      // 必须使用 stroke="none" + fillRule="evenodd" 做透明负空间主脉，避免外层 1.2px 描边糊死纹路并保证浅深底色通用。
      return (
        <path
          stroke="none"
          fillRule="evenodd"
          d="M10 2.0C16.8 6.8 17.8 14.4 10 18.0C2.2 14.4 3.2 6.8 10 2.0ZM10.78 15.6Q10.35 11.0 10 6.2Q9.65 11.0 9.22 15.6Q10 16.1 10.78 15.6Z"
          transform="rotate(38 10 10)"
        />
      );
    case 18:
      return (
        <>
          <circle cx={10} cy={5.4} r={2.8} />
          <circle cx={14.37} cy={8.58} r={2.8} />
          <circle cx={12.7} cy={13.72} r={2.8} />
          <circle cx={7.3} cy={13.72} r={2.8} />
          <circle cx={5.63} cy={8.58} r={2.8} />
        </>
      );
    default:
      return <path d="M10 2Q11.56 9.1 16.93 14Q10 11.8 3.07 14Q8.44 9.1 10 2Z" />;
  }
}

export interface SubagentAvatarIconProps {
  /** 子智能体显示名称（用于 FNV-1a 稳定哈希映射 20 套几何图形与 20 色） */
  readonly name: string | null | undefined;
  /** 是否处于运行态：开启 6s 匀速轻缓自旋（无外扩波纹环），完成态立即定格 */
  readonly running?: boolean;
  /** 可选自定义颜色覆写（无传值时默认按 20 色哈希表着色） */
  readonly colorOverride?: string;
  /** 容器尺寸 class，默认对齐 6072e9be6 conversation.css:1092 的 1.14286rem（16px 随界面字号缩放） */
  readonly className?: string;
}

/**
 * 子智能体同源 20 色几何图标（对齐 6072e9be6 subagents.js:181 & conversation.css:1092-1108，2026-12-24 扩展至 20 套）：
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
