import { type ReactNode, type Ref, type SVGProps, useId } from "react";
import { cn } from "../lib/cn";

// 用户要求 Harness 品牌 Logo 默认固定使用深色主版（elves-logo.svg），不随浅/深主题切换，与桌面原生标题栏图标保持一致。
export const PRODUCT_LOGO_SRC = "/icons/elves-logo.svg";

export function productLogoSrc(): string {
  // 用户要求 Harness 品牌标识固定使用深色主版 SVG（不随主题变化）；Codex、Claude、Antigravity 实例图标沿用下方原有路径。
  return PRODUCT_LOGO_SRC;
}

// 用户要求工具栏和 / 菜单共用彩色星标；保留 Emoji 呈现，避免回退为单色矢量图。
export const PROMPT_OPTIMIZATION_EMOJI = "\u2728\uFE0F";

const REFRESH_GLYPH = (
  <>
    <path d="M3 10a9 9 0 1 1 2.4 8" />
    <path d="M3 4v6h6" />
  </>
);

const GIT_BRANCH_GLYPH = (
  <>
    <circle cx={6} cy={5} r={2} />
    <circle cx={18} cy={5} r={2} />
    <circle cx={6} cy={19} r={2} />
    <path d="M6 7v10M18 7v1a6 6 0 0 1-6 6H6" />
  </>
);

const EXTERNAL_LINK_GLYPH = (
  <>
    <path d="M14 3h7v7M21 3l-9 9" />
    <path d="M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" />
  </>
);

const PAUSE_GLYPH = <path d="M8 5v14M16 5v14" />;
const CHAT_BUBBLE_D = "M12 3a9 9 0 0 0-7.8 13.5L3 21l4.5-1.2A9 9 0 1 0 12 3Z";
const SKILL_STAR_D = "M10.5 10.6c.25 1.85 1 2.6 2.85 2.85-1.85.25-2.6 1-2.85 2.85-.25-1.85-1-2.6-2.85-2.85 1.85-.25 2.6-1 2.85-2.85Z";
const SPEAKER_BODY_PATH = <path d="M11 5 6 9H3v6h3l5 4Z" />;

// 实例品牌矢量真源：本机图标与 WSL 融合图标共用同一路径常量，确保轮廓与视觉重心完全一致。
const CODEX_BRAND_PATH_D =
  "M304.246 295.411V249.828C304.246 245.989 305.687 243.109 309.044 241.191L400.692 188.412C413.167 181.215 428.042 177.858 443.394 177.858C500.971 177.858 537.44 222.482 537.44 269.982C537.44 273.34 537.44 277.179 536.959 281.018L441.954 225.358C436.197 222 430.437 222 424.68 225.358L304.246 295.411ZM518.245 472.945V364.024C518.245 357.304 515.364 352.507 509.608 349.149L389.174 279.096L428.519 256.543C431.877 254.626 434.757 254.626 438.115 256.543L529.762 309.323C556.154 324.679 573.905 357.304 573.905 388.971C573.905 425.436 552.315 459.024 518.245 472.941V472.945ZM275.937 376.982L236.592 353.952C233.235 352.034 231.794 349.154 231.794 345.315V239.756C231.794 188.416 271.139 149.548 324.4 149.548C344.555 149.548 363.264 156.268 379.102 168.262L284.578 222.964C278.822 226.321 275.942 231.119 275.942 237.838V376.986L275.937 376.982ZM360.626 425.922L304.246 394.255V327.083L360.626 295.416L417.002 327.083V394.255L360.626 425.922ZM396.852 571.789C376.698 571.789 357.989 565.07 342.151 553.075L436.674 498.374C442.431 495.017 445.311 490.219 445.311 483.499V344.352L485.138 367.382C488.495 369.299 489.936 372.179 489.936 376.018V481.577C489.936 532.917 450.109 571.785 396.852 571.785V571.789ZM283.134 464.79L191.486 412.01C165.094 396.654 147.343 364.029 147.343 332.362C147.343 295.416 169.415 262.309 203.48 248.393V357.791C203.48 364.51 206.361 369.308 212.117 372.665L332.074 442.237L292.729 464.79C289.372 466.707 286.491 466.707 283.134 464.79ZM277.859 543.48C223.639 543.48 183.813 502.695 183.813 452.314C183.813 448.475 184.294 444.636 184.771 440.797L279.295 495.498C285.051 498.856 290.812 498.856 296.568 495.498L417.002 425.927V471.509C417.002 475.349 415.562 478.229 412.204 480.146L320.557 532.926C308.081 540.122 293.206 543.48 277.854 543.48H277.859ZM396.852 600.576C454.911 600.576 503.37 559.313 514.41 504.612C568.149 490.696 602.696 440.315 602.696 388.976C602.696 355.387 588.303 322.762 562.392 299.25C564.791 289.173 566.231 279.096 566.231 269.024C566.231 200.411 510.571 149.067 446.274 149.067C433.322 149.067 420.846 150.984 408.37 155.305C386.775 134.192 357.026 120.758 324.4 120.758C266.342 120.758 217.883 162.02 206.843 216.721C153.104 230.637 118.557 281.018 118.557 332.357C118.557 365.946 132.95 398.571 158.861 422.083C156.462 432.16 155.022 442.237 155.022 452.309C155.022 520.922 210.682 572.266 274.978 572.266C287.931 572.266 300.407 570.349 312.883 566.028C334.473 587.141 364.222 600.576 396.852 600.576Z";
const CLAUDE_BRAND_PATH_D =
  "m4.714 15.956l4.718-2.648l.079-.23l-.08-.128h-.23l-.79-.048l-2.695-.073l-2.337-.097l-2.265-.122l-.57-.121l-.535-.704l.055-.353l.48-.321l.685.06l1.518.104l2.277.157l1.651.098l2.447.255h.389l.054-.158l-.133-.097l-.103-.098l-2.356-1.596l-2.55-1.688l-1.336-.972l-.722-.491L2 6.223l-.158-1.008l.656-.722l.88.06l.224.061l.893.686l1.906 1.476l2.49 1.833l.364.304l.146-.104l.018-.072l-.164-.274l-1.354-2.446l-1.445-2.49l-.644-1.032l-.17-.619a3 3 0 0 1-.103-.729L6.287.133L6.7 0l.995.134l.42.364l.619 1.415L9.735 4.14l1.555 3.03l.455.898l.243.832l.09.255h.159V9.01l.127-1.706l.237-2.095l.23-2.695l.08-.76l.376-.91l.747-.492l.583.28l.48.685l-.067.444l-.286 1.851l-.558 2.903l-.365 1.942h.213l.243-.242l.983-1.306l1.652-2.064l.728-.82l.85-.904l.547-.431h1.032l.759 1.129l-.34 1.166l-1.063 1.347l-.88 1.142l-1.263 1.7l-.79 1.36l.074.11l.188-.02l2.853-.606l1.542-.28l1.84-.315l.832.388l.09.395l-.327.807l-1.967.486l-2.307.462l-3.436.813l-.043.03l.049.061l1.548.146l.662.036h1.62l3.018.225l.79.522l.473.638l-.08.485l-1.213.62l-1.64-.389l-3.825-.91l-1.31-.329h-.183v.11l1.093 1.068l2.003 1.81l2.508 2.33l.127.578l-.321.455l-.34-.049l-2.204-1.657l-.85-.747l-1.925-1.62h-.127v.17l.443.649l2.343 3.521l.122 1.08l-.17.353l-.607.213l-.668-.122l-1.372-1.924l-1.415-2.168l-1.141-1.943l-.14.08l-.674 7.254l-.316.37l-.728.28l-.607-.461l-.322-.747l.322-1.476l.388-1.924l.316-1.53l.285-1.9l.17-.632l-.012-.042l-.14.018l-1.432 1.967l-2.18 2.945l-1.724 1.845l-.413.164l-.716-.37l.066-.662l.401-.589l2.386-3.036l1.439-1.882l.929-1.086l-.006-.158h-.055L4.138 18.56l-1.13.146l-.485-.456l.06-.746l.231-.243l1.907-1.312Z";
const ANTIGRAVITY_BRAND_PATH_D =
  "M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z";
const WSL_TUX_MASK_BODY_D =
  "M12 1.6C15.0 1.6 16.7 3.4 16.7 6.1c0 1.2-.2 2.0-.2 2.7 2.9 1.6 5.4 4.7 4.3 7.0-.7 1.3-2.0.7-2.8-.4.3 2.0 0 3.6-.9 4.5 1.8.4 2.7 1.6 1.6 2.3-1.2.6-4.7.2-6.7-1.3-2.0 1.5-5.5 1.9-6.7 1.3-1.1-.7-.2-1.9 1.6-2.3-.9-.9-1.2-2.5-.9-4.5-.8 1.1-2.1 1.7-2.8.4-1.1-2.3 1.4-5.4 4.3-7.0 0-.7-.2-1.5-.2-2.7 0-2.7 1.7-4.5 4.7-4.5Z";
const WSL_TUX_BODY_D =
  "M12 1.8C15.0 1.8 16.6 3.5 16.6 6.1c0 1.2-.2 2.0-.2 2.7 2.8 1.5 5.2 4.5 4.2 6.7-.7 1.3-2.0.7-2.8-.4.2 1.9 0 3.5-.9 4.4-1.3 1.2-3.0 1.6-4.9 1.6s-3.6-.4-4.9-1.6c-.9-.9-1.1-2.5-.9-4.4-.8 1.1-2.1 1.7-2.8.4-1.0-2.2 1.4-5.2 4.2-6.7 0-.7-.2-1.5-.2-2.7 0-2.6 1.6-4.3 4.6-4.3Z";

const WSL_COLORED_TUX_GLYPH = (
  <>
    <path d={WSL_TUX_BODY_D} fill="var(--wsl-tux-body, #23272f)" stroke="var(--wsl-tux-rim, transparent)" strokeWidth={0.9} strokeLinejoin="round" />
    <ellipse cx={12} cy={14.9} rx={4.2} ry={4.6} fill="var(--wsl-tux-belly, #ffffff)" stroke="none" />
    <circle cx={9.9} cy={5.5} r={1.45} fill="#ffffff" stroke="none" />
    <circle cx={14.1} cy={5.5} r={1.45} fill="#ffffff" stroke="none" />
    <circle cx={10.1} cy={5.55} r={0.72} fill="var(--wsl-tux-eye, #1a1c1f)" stroke="none" />
    <circle cx={13.9} cy={5.55} r={0.72} fill="var(--wsl-tux-eye, #1a1c1f)" stroke="none" />
    <path d="M9.6 7.5 Q12 6.6 14.4 7.5 L12 10.1 Z" fill="var(--wsl-tux-beak, #f59e0b)" stroke="none" />
    <ellipse cx={8.2} cy={21.0} rx={3.1} ry={1.65} transform="rotate(-10 8.2 21.0)" fill="var(--wsl-tux-feet, #f59e0b)" stroke="none" />
    <ellipse cx={15.8} cy={21.0} rx={3.1} ry={1.65} transform="rotate(10 15.8 21.0)" fill="var(--wsl-tux-feet, #f59e0b)" stroke="none" />
  </>
);

type BrandBackendKey = "codex" | "claude" | "antigravity";

/**
 * 渲染用户定稿的 WSL 实例融合图标（方案 3：右下负空间咬合 · 全彩 Tux 企鹅）：
 * 主品牌沿用外层 [data-backend] 提供的 currentColor，右下按 0.52 比例叠合全彩企鹅，
 * 并通过组件实例隔离的 maskId 裁出 3.8 宽度负空间呼吸沟，确保同页多实例无 SVG ID 碰撞。
 */
function renderWslBrandGlyph(backend: BrandBackendKey, maskId: string): ReactNode {
  const isAntigravity = backend === "antigravity";
  const brandTransform = isAntigravity ? "translate(0.0, 0.2) scale(0.80)" : "translate(0.4, 0.4) scale(0.82)";
  const tuxTransform = isAntigravity ? "translate(11.8, 11.3) scale(0.52)" : "translate(11.4, 11.1) scale(0.52)";
  const brandNode =
    backend === "codex" ? (
      <g transform="translate(-5.8, -5.8) scale(0.0495)">
        <path d={CODEX_BRAND_PATH_D} fill="currentColor" stroke="none" />
      </g>
    ) : (
      <path d={backend === "claude" ? CLAUDE_BRAND_PATH_D : ANTIGRAVITY_BRAND_PATH_D} fill="currentColor" stroke="none" />
    );

  return (
    <>
      <defs>
        <mask id={maskId}>
          <rect width={24} height={24} fill="white" stroke="none" />
          <g transform={tuxTransform}>
            <path d={WSL_TUX_MASK_BODY_D} fill="black" stroke="black" strokeWidth={3.8} strokeLinejoin="round" />
          </g>
        </mask>
      </defs>
      <g mask={`url(#${maskId})`} transform={brandTransform}>
        {brandNode}
      </g>
      <g transform={tuxTransform}>{WSL_COLORED_TUX_GLYPH}</g>
    </>
  );
}

function renderReaderToggleGlyph(expanded: boolean): ReactNode {
  return (
    <>
      <rect x={4} y={4} width={16} height={16} rx={3} />
      <path
        className="workspace-reader-toggle-pane"
        d="M14 4h3a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3h-3z"
        fill={expanded ? "currentColor" : "none"}
        fillOpacity={expanded ? 0.14 : undefined}
      />
      <path d="M14 4v16" />
    </>
  );
}

/*
 * Elves 统一线性 SVG 图标库（对齐 assets/harness/ui/icons.js 24×24 画布与 1.6 线宽规格）：
 * 严格遵循 DESIGN.md 第 12.1 / 56.1 条：
 * 图标本体仅声明图形宽/高（width / height），不承载内边距、外边距、底框或点击热区职责；
 * 留白间距、居中对齐与点击热区一律由外层按钮或独立布局容器承担。
 */
const ICON_GLYPHS = {
  copy: (
    <>
      <rect x={8} y={8} width={12} height={13} rx={2} />
      <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3" />
    </>
  ),
  check: <path d="m5 12 4 4L19 6" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  chevronDown: <path d="m6 9 6 6 6-6" />,
  chevronRight: <path d="m9 6 6 6-6 6" />,
  chevronLeft: <path d="m15 18-6-6 6-6" />,
  // 用户确认过程行运行态微动效（6072e9be6 ui/icons.js:64）：柔焦放大镜内芯微光 .search-lens-glint 静态与终态隐藏（opacity=0），
  // 仅在 .command-group[data-running="true"] 期间由 motion-conversation.css 的 search-lens-glint 关键帧呼吸；隐藏写成属性，管理器等未导入会话样式的入口也保持静态外观不变。
  search: (
    <>
      <circle cx={10.5} cy={10.5} r={6.5} />
      <circle className="search-lens-glint" cx={10.5} cy={10.5} r={2.6} fill="currentColor" stroke="none" opacity={0} />
      <path d="m16 16 5 5" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  trash: <path d="M4 7h16M9 7V4h6v3m3 0-1 14H7L6 7m4 4v6m4-6v6" />,
  eraser: (
    <>
      <path d="m18.8 4.6 1.6 1.6a2 2 0 0 1 0 2.8L9 20H5l-2.4-2.4a2 2 0 0 1 0-2.8L14.6 4.6a3 3 0 0 1 4.2 0Z" />
      <path d="m6 11 7 7M9 20h13" />
    </>
  ),
  allSessions: (
    <>
      <rect x={3} y={3} width={7} height={7} rx={2} />
      <rect x={14} y={3} width={7} height={7} rx={2} />
      <rect x={3} y={14} width={7} height={7} rx={2} />
      <rect x={14} y={14} width={7} height={7} rx={2} />
    </>
  ),
  edit: (
    <>
      <path d="m16 3 5 5-12 12-6 1 1-6Z" />
      <path d="m13 6 5 5" />
    </>
  ),
  refresh: REFRESH_GLYPH,
  settings: (
    <>
      <path d="M10 2h4l.5 2.5 1.1.5 2.3-1.3 2.4 2.4L19 8.4l.5 1.1L22 10v4l-2.5.5-.5 1.1 1.3 2.3-2.4 2.4L15.6 19l-1.1.5L14 22h-4l-.5-2.5-1.1-.5-2.3 1.3-2.4-2.4L5 15.6l-.5-1.1L2 14v-4l2.5-.5L5 8.4 3.7 6.1l2.4-2.4L8.4 5l1.1-.5Z" />
      <circle cx={12} cy={12} r={3} />
    </>
  ),
  calendar: (
    <>
      <rect x={3} y={4.5} width={18} height={16.5} rx={2.5} />
      <path d="M8 2.5v4M16 2.5v4M3 9.5h18" />
    </>
  ),
  clock: (
    <>
      <circle cx={12} cy={12} r={9} />
      <path d="M12 7v5l3 2" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
      <circle cx={12} cy={12} r={3} />
    </>
  ),
  eyeOff: (
    <path d="m3 3 18 18M10.6 5.1A12 12 0 0 1 12 5c6.5 0 10 7 10 7a20 20 0 0 1-3.1 4.2M6.1 6.1A22 22 0 0 0 2 12s3.5 7 10 7a12 12 0 0 0 5.9-1.9M10 10a3 3 0 0 0 4 4" />
  ),
  send: (
    <>
      <path d="M12 19V5" />
      <path d="m6 11 6-6 6 6" />
    </>
  ),
  stop: <rect x={6} y={6} width={12} height={12} rx={2} fill="currentColor" stroke="none" />,
  folder: (
    <>
      <path d="M3 9V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v2" />
      <path d="M3 10h18l-3 10H3a1 1 0 0 1-1-1Z" />
    </>
  ),
  // 用户要求本地文件与文件夹使用两种简洁图标，预览中心与选择菜单共用。
  file: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
    </>
  ),
  gitBranch: GIT_BRANCH_GLYPH,
  // 用户确认过程行运行态微动效（6072e9be6 ui/icons.js:155）：终端光标 .terminal-cursor 在运行态呼吸，静态外观不变。
  terminal: (
    <>
      <rect x={3} y={4} width={18} height={16} rx={3} />
      <path d="m7 9 3 3-3 3" />
      <path className="terminal-cursor" d="M13 15h4" />
    </>
  ),
  sparkles: (
    <>
      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" />
      <path d="M5 3v4M3 5h4M19 17v4M17 19h4" />
    </>
  ),
  // 用户确认过程行运行态微动效（6072e9be6 ui/icons.js:160）：赤道线 0.68 不透明度、经线 .globe-meridian 在运行态扫光呼吸。
  globe: (
    <>
      <circle cx={12} cy={12} r={9} />
      <path d="M3 12h18" opacity={0.68} />
      <path className="globe-meridian" d="M12 3c5 5 5 13 0 18-5-5-5-13 0-18Z" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 4 6v6c0 4.5 5 7.7 8 9 3-1.3 8-4.5 8-9V6Z" />
      <path d="m8.5 11.5 2.5 2.5 4.5-5" />
    </>
  ),
  // 用户要求权限图标与 App 同义；菜单和编辑区入口共用选项中的图标，选择后必须同步变化。
  permissionAsk: (
    <>
      <path d="M18 11V7a2 2 0 0 0-4 0v4M14 10V5a2 2 0 0 0-4 0v6M10 10.5V7a2 2 0 0 0-4 0v9" />
      <path d="M18 8a2 2 0 1 1 4 0v8a7 7 0 0 1-7 7h-2c-2.8 0-4.5-1.4-6-3.5l-4-5a2 2 0 0 1 3-2.5l2 2.5" />
    </>
  ),
  permissionFull: (
    <>
      <path d="M12 3 4 6v6c0 4.5 5 7.7 8 9 3-1.3 8-4.5 8-9V6Z" />
      <path d="M12 8v5m0 3h.01" />
    </>
  ),
  // 用户指定优先事项右侧使用参考图中的双横向滑杆：上方滑块靠右、下方靠左。
  slidersHorizontal: (
    <>
      <path d="M3 7h8m6 0h4M3 17h4m6 0h8" />
      <rect x={11} y={4.5} width={6} height={5} rx={1.5} />
      <rect x={7} y={14.5} width={6} height={5} rx={1.5} />
    </>
  ),
  // 用户要求新标签页与子智能体列表提供统一“子智能体”入口图标：主节点派生子节点的简洁拓扑图。
  subagents: (
    <>
      <circle cx={12} cy={5} r={2.5} />
      <circle cx={6} cy={18} r={2.5} />
      <circle cx={18} cy={18} r={2.5} />
      <path d="M12 7.5V12M12 12H8.5A2.5 2.5 0 0 0 6 14.5v1M12 12h3.5a2.5 2.5 0 0 1 2.5 2.5v1" />
    </>
  ),
  // 用户指定 Codex 使用真实结形标识，不用终端图；原始路径取自 OpenAI 官方文档，仅填色随主题适配。
  // https://openai.github.io/openai-agents-python/assets/logo.svg
  codex: <path d={CODEX_BRAND_PATH_D} fill="currentColor" stroke="none" />,
  // 用户要求 Claude 实例图标与 Codex、Antigravity 在小尺寸（13px/16px 等）下视觉大小一致：
  // 原手绘 10 角尖刺多边形外端趋零，在 13px～16px 抗锯齿后外圈虚化导致视觉直径明显偏小（墨迹均方根半径仅 0.252，
  // 远小于 Codex 的 0.369 与 Antigravity 的 0.319）；改用 Claude 官方 12 瓣圆端星芒剪影（满幅 0..24 画布、实心填充），
  // 使实心覆盖率与视觉半径（0.313）与另外两个官方实例标识自然对齐，无需偏离 1em 图标盒规格。
  claude: <path d={CLAUDE_BRAND_PATH_D} fill="currentColor" stroke="none" />,
  antigravity: <path d={ANTIGRAVITY_BRAND_PATH_D} fill="currentColor" stroke="none" />,
  win: <path d="M3 4.5 10.5 3.5V11H3ZM12 3.3 21 2V11H12ZM3 12.5H10.5V20L3 19ZM12 12.5H21V21.5L12 20.2Z" fill="currentColor" stroke="none" />,
  // 用户要求修复 WSL 环境分组图标：自定义/通用 WSL 发行版使用实心 Linux 企鹅剪影，与 win 实心视觉重量对齐，不再回退为模糊的终端细线框。
  wsl: (
    <path
      d="M12 1.6C14.9 1.6 16.5 3.4 16.5 6c0 1.3-.3 2.2-.3 2.9 2.8 1.6 5.3 4.8 4.2 7-.7 1.3-2 .7-2.8-.4.3 2 0 3.6-.8 4.5 1.8.4 2.7 1.6 1.6 2.3-1.1.6-4.6.2-6.4-1.3-1.8 1.5-5.3 1.9-6.4 1.3-1.1-.7-.2-1.9 1.6-2.3-.8-.9-1.1-2.5-.8-4.5-.8 1.1-2.1 1.7-2.8.4-1.1-2.2 1.4-5.4 4.2-7 0-.7-.3-1.6-.3-2.9 0-2.6 1.6-4.4 4.5-4.4ZM12 11a3.7 4.4 0 1 0 0 8.8 3.7 4.4 0 1 0 0-8.8Zm-1.9-6.7a1 1.1 0 1 0 0 2.2 1 1.1 0 1 0 0-2.2Zm3.8 0a1 1.1 0 1 0 0 2.2 1 1.1 0 1 0 0-2.2Zm-3.8 2.9h3.8L12 9.4Z"
      fill="currentColor"
      fillRule="evenodd"
      stroke="none"
    />
  ),
  quote: (
    <>
      <path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6l-4 3v-3H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z" />
      <path d="M10.2 9.2 8.8 13M15.2 9.2 13.8 13" />
    </>
  ),
  moreHorizontal: (
    <>
      <circle cx={5} cy={12} r={1.2} fill="currentColor" stroke="none" />
      <circle cx={12} cy={12} r={1.2} fill="currentColor" stroke="none" />
      <circle cx={19} cy={12} r={1.2} fill="currentColor" stroke="none" />
    </>
  ),
  arrowDown: (
    <>
      <path d="M12 5v14" />
      <path d="m6 13 6 6 6-6" />
    </>
  ),
  externalLink: EXTERNAL_LINK_GLYPH,
  pin: (
    <>
      <path d="m16 3 5 5-4 1-3 5-4-4 5-3Z" />
      <path d="m10 14-7 7" />
    </>
  ),
  alertTriangle: (
    <>
      <path d="m12 3 10 18H2Z" />
      <path d="M12 9v5m0 3h.01" />
    </>
  ),
  info: (
    <>
      <circle cx={12} cy={12} r={9} />
      <path d="M12 11v6M12 7h.01" />
    </>
  ),
  play: <path d="m8 4 12 8-12 8Z" />,
  pause: PAUSE_GLYPH,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  sidebar: (
    <>
      <rect x={3} y={4} width={18} height={16} rx={2.5} />
      <path d="M9 4v16" />
    </>
  ),
  panelRight: (
    <>
      <rect x={3} y={4} width={18} height={16} rx={2.5} />
      <path d="M15 4v16" />
    </>
  ),
  sun: (
    <>
      <circle cx={12} cy={12} r={4} />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z" />,
  laptop: <path d="M5 4h14v12H5ZM2 20h20l-3-4H5Z" />,
  server: (
    <>
      <rect x={3} y={4} width={18} height={6.5} rx={2} />
      <rect x={3} y={13.5} width={18} height={6.5} rx={2} />
      <path d="M7 7.25h.01M7 16.75h.01M11 7.25h6M11 16.75h6" />
    </>
  ),
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.93" />
      <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.07" />
    </>
  ),
  // ── 以下补齐 6072e9be6 assets/harness/ui/icons.js 与工具栏/灯箱原版矢量图标 ──
  window: EXTERNAL_LINK_GLYPH,
  usageConsumed: <path d="M4 4v16h16M8 14l4-5 4 3 4-5" />,
  usageForecast: <path d="m4 17 6-6 4 3 6-8M14 6h6v6" />,
  chevronUp: <path d="m18 15-6-6-6 6" />,
  chat: <path d="M20 11.5a8.5 8.5 0 0 1-8.5 8.5 9 9 0 0 1-4-.9L3 21l1.9-4.5A9 9 0 0 1 4 12.5 8.5 8.5 0 0 1 12.5 4h.5a8.5 8.5 0 0 1 7 7.5Z" />,
  chatQuestion: (
    <>
      <path d={CHAT_BUBBLE_D} />
      <path d="M9.5 9a2.5 2.5 0 0 1 5 .5c0 1.5-2.5 1.5-2.5 3M12 16h.01" />
    </>
  ),
  chatMore: (
    <>
      <path d={CHAT_BUBBLE_D} />
      <g fill="currentColor" stroke="none">
        <circle cx={8} cy={11.5} r={1.1} />
        <circle cx={12} cy={11.5} r={1.1} />
        <circle cx={16} cy={11.5} r={1.1} />
      </g>
    </>
  ),
  textCheck: (
    <>
      <path d="M3 4h18M3 9h18M3 14h7M3 19h7" />
      <path d="m12 17 3 3 6-7" />
    </>
  ),
  sessionLock: (
    <>
      <rect x={4} y={10} width={16} height={11} rx={2.5} />
      <path d="M7 10V7a5 5 0 0 1 10 0v3" />
      <circle cx={12} cy={15} r={1.1} fill="currentColor" stroke="none" />
      <path d="M12 16v2" />
    </>
  ),
  // 用户确认方案 B（星轨彗星）：统一侧栏列表、右侧侧边标签与相关会话菜单的执行中状态图标（16×16 画布、12px 呈现）。
  sessionActive: (
    <>
      <circle className="session-active-track" cx={8} cy={8} r={5.5} strokeWidth={1.2} />
      <g className="session-active-rotor">
        <circle cx={8} cy={8} r={5.5} pathLength={100} strokeWidth={1.2} strokeDasharray="58 42" strokeDashoffset={-42} opacity={0.2} />
        <circle cx={8} cy={8} r={5.5} pathLength={100} strokeWidth={1.5} strokeDasharray="36 64" strokeDashoffset={-64} opacity={0.46} />
        <circle cx={8} cy={8} r={5.5} pathLength={100} strokeWidth={1.8} strokeDasharray="17 83" strokeDashoffset={-83} opacity={0.84} />
        <circle className="session-active-halo" cx={13.5} cy={8} r={2.5} fill="currentColor" stroke="none" />
        <circle cx={13.5} cy={8} r={1.55} fill="currentColor" stroke="none" />
      </g>
    </>
  ),
  recent: (
    <>
      <path d="M8 3a5 5 0 1 1-4.4 2.6" />
      <path d="M1.5 3.5v3h3" />
      <path d="M8 5v3l2 1.5" />
    </>
  ),
  fork: GIT_BRANCH_GLYPH,
  sortOrder: (
    <>
      <path d="M3 7h11M3 12h8M3 17h6" />
      <path d="m15 14 3 3 3-3M18 7v10" />
    </>
  ),
  sortStatus: (
    <>
      <circle cx={6} cy={6.5} r={1.7} />
      <path d="M11 6.5h9" />
      <circle cx={6} cy={12.5} r={1.7} />
      <path d="M11 12.5h9" />
      <path d="M4.5 18.5h15.5" />
    </>
  ),
  folderClosed: (
    <>
      <path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2Z" />
      <path d="M2 10h20" />
    </>
  ),
  lock: (
    <>
      <rect x={5} y={10} width={14} height={11} rx={2} />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </>
  ),
  image: (
    <>
      <rect x={3} y={3} width={18} height={18} rx={3} />
      <circle cx={8} cy={8} r={1.5} />
      <path d="m21 15-6-6L3 21" />
    </>
  ),
  // Claude 模式使用原生扩展的 20px SVG，菜单与入口共享路径和 currentColor。
  claudeManual: (
    <path
      d="M10.25 2C11.0283 2 11.6867 2.50842 11.9141 3.21094C12.1623 3.07581 12.4475 3 12.75 3C13.7165 3 14.5 3.7835 14.5 4.75V6.16992C14.7275 6.06176 14.9814 6 15.25 6C16.2165 6 17 6.7835 17 7.75V11.25C17 14.9779 13.9779 18 10.25 18C6.52208 18 3.5 14.9779 3.5 11.25V8C3.5 7.44772 3.94772 7 4.5 7H5C5.36464 7 5.70563 7.09906 6 7.26953V4.75C6 3.7835 6.7835 3 7.75 3C8.05224 3 8.33688 3.07606 8.58496 3.21094C8.81229 2.50827 9.47163 2 10.25 2ZM10.25 3C9.83579 3 9.5 3.33579 9.5 3.75V9.5C9.5 9.77614 9.27614 10 9 10C8.72386 10 8.5 9.77614 8.5 9.5V4.75C8.5 4.33579 8.16421 4 7.75 4C7.33579 4 7 4.33579 7 4.75V11.002C8.32553 11.0277 9.48461 11.8814 9.90918 13.1221L9.98535 13.3789L10 13.4785C10.0102 13.711 9.85565 13.9267 9.62109 13.9854C9.38677 14.0438 9.1493 13.9264 9.04883 13.7168L9.01465 13.6211L8.96289 13.4463C8.66901 12.5877 7.85929 12 6.93848 12H6.5C6.22386 12 6 11.7761 6 11.5V9C6 8.44772 5.55228 8 5 8H4.5V11.25C4.5 14.4256 7.07436 17 10.25 17C13.4256 17 16 14.4256 16 11.25V7.75C16 7.33579 15.6642 7 15.25 7C14.8358 7 14.5 7.33579 14.5 7.75V10.5C14.5 10.7761 14.2761 11 14 11C13.7239 11 13.5 10.7761 13.5 10.5V4.75C13.5 4.33579 13.1642 4 12.75 4C12.3358 4 12 4.33579 12 4.75V9.5C12 9.77614 11.7761 10 11.5 10C11.2239 10 11 9.77614 11 9.5V3.75C11 3.33579 10.6642 3 10.25 3Z"
      fill="currentColor"
      stroke="none"
      fillRule="evenodd"
    />
  ),
  claudeEdits: (
    <path
      d="M11.6318 4.01755C11.898 4.0903 12.055 4.36553 11.9824 4.63181L8.98242 15.6318C8.90966 15.8981 8.63449 16.0551 8.36816 15.9824C8.10193 15.9096 7.94495 15.6345 8.01758 15.3682L11.0176 4.36814C11.0904 4.10198 11.3656 3.94496 11.6318 4.01755ZM13.124 6.17088C13.3059 5.96324 13.6213 5.94229 13.8291 6.124L17.8291 9.62401L17.9014 9.70213C17.9647 9.78753 18 9.8918 18 9.99999C18 10.1441 17.9375 10.281 17.8291 10.376L13.8291 13.876L13.7471 13.9346C13.5449 14.0498 13.2833 14.011 13.124 13.8291C12.9649 13.6472 12.9606 13.3824 13.1016 13.1973L13.1709 13.124L16.7412 9.99999L13.1709 6.87596C12.9632 6.69409 12.9422 6.37865 13.124 6.17088ZM6.25293 6.06541C6.45509 5.95024 6.71675 5.98907 6.87598 6.17088C7.03513 6.35277 7.03933 6.61758 6.89844 6.80271L6.8291 6.87596L3.25879 9.99999L6.8291 13.124C7.03682 13.3058 7.05771 13.6213 6.87598 13.8291C6.69413 14.0368 6.37869 14.0578 6.1709 13.876L2.1709 10.376L2.09863 10.2978C2.03528 10.2124 2 10.1082 2 9.99999C2.00005 9.8559 2.06247 9.71891 2.1709 9.62401L6.1709 6.124L6.25293 6.06541Z"
      fill="currentColor"
      stroke="none"
      fillRule="evenodd"
    />
  ),
  claudePlan: (
    <>
      <path
        d="M13.04 7.30371C13.1486 7.05001 13.4425 6.93174 13.6963 7.04004C13.95 7.14863 14.0683 7.44253 13.96 7.69629C13.6651 8.38527 13.089 9 12.2998 9C11.8132 8.99994 11.408 8.76633 11.0996 8.42578C10.7913 8.76607 10.3867 8.99987 9.90039 9C9.41365 9 9.00769 8.76648 8.69922 8.42578C8.39083 8.76606 7.98636 9 7.5 9C7.22386 9 7 8.77614 7 8.5C7 8.22386 7.22386 8 7.5 8C7.71245 8 8.01918 7.8199 8.24023 7.30371C8.31897 7.11975 8.50009 7 8.7002 7C8.90022 7.00008 9.08145 7.11981 9.16016 7.30371C9.38121 7.8198 9.68796 8 9.90039 8C10.1128 7.99978 10.4197 7.81969 10.6406 7.30371L10.6748 7.2373C10.7649 7.09147 10.9248 7.00014 11.0996 7C11.2997 7 11.4808 7.11975 11.5596 7.30371C11.7806 7.8198 12.0874 7.99989 12.2998 8C12.5122 8 12.819 7.81985 13.04 7.30371Z"
        fill="currentColor"
        stroke="none"
        fillRule="evenodd"
      />
      <path
        d="M14 3C15.1046 3 16 3.89543 16 5V13H17.5C17.7761 13 18 13.2239 18 13.5V15C18 16.1046 17.1046 17 16 17H7C5.89543 17 5 16.1046 5 15V4H4C3.44772 4 3 4.44772 3 5C3 5.25644 3.09624 5.48974 3.25488 5.66699C3.43863 5.87277 3.42144 6.18901 3.21582 6.37305C3.01006 6.5572 2.69393 6.53877 2.50977 6.33301C2.1934 5.97951 2 5.51189 2 5C2 3.89543 2.89543 3 4 3H14ZM6 15C6 15.5523 6.44772 16 7 16C7.55228 16 8 15.5523 8 15V13.5C8 13.2239 8.22386 13 8.5 13H15V5C15 4.44772 14.5523 4 14 4H6V15ZM9 15C9 15.3646 8.90094 15.7056 8.73047 16H16C16.5523 16 17 15.5523 17 15V14H9V15Z"
        fill="currentColor"
        stroke="none"
        fillRule="evenodd"
      />
    </>
  ),
  claudeAuto: (
    <path
      d="M8.95808 2.62966C9.93062 1.31904 12.0004 2.28461 11.6212 3.87186L10.6339 7.99985H15.0128C16.2452 7.99985 16.9519 9.40362 16.2179 10.3934L11.0421 17.3701C10.0696 18.6811 7.99935 17.7154 8.37898 16.1279L9.36629 11.9999H4.98734C3.75494 11.9999 3.04807 10.5961 3.78225 9.60632L8.95808 2.62966ZM10.6485 3.63944C10.7748 3.11051 10.085 2.78874 9.76083 3.22537L4.58499 10.202C4.3405 10.532 4.57663 10.9999 4.98734 10.9999H10.0001C10.1531 10.9999 10.2978 11.0703 10.3927 11.1903C10.4873 11.3104 10.5218 11.4674 10.4864 11.6161L9.35164 16.3603C9.22504 16.8895 9.91515 17.2114 10.2393 16.7744L15.4152 9.79773C15.6594 9.46781 15.4235 8.99987 15.0128 8.99987H10.0001C9.84702 8.99986 9.70232 8.92961 9.6075 8.80944C9.51291 8.68933 9.47822 8.53235 9.51375 8.38365L10.6485 3.63944Z"
      fill="currentColor"
      stroke="none"
      fillRule="evenodd"
    />
  ),
  claudeBypass: (
    <path
      d="M5 2.5C5.93171 2.5 6.71235 3.13768 6.93457 4H13.75C15.5449 4 17 5.45507 17 7.25C17 9.04493 15.5449 10.5 13.75 10.5H12.707L10.3535 12.8535C10.1583 13.0488 9.84175 13.0488 9.64648 12.8535L7.29297 10.5H6.25C5.00736 10.5 4 11.5074 4 12.75C4 13.9926 5.00736 15 6.25 15H13.0654C13.2877 14.1377 14.0683 13.5 15 13.5C16.1046 13.5 17 14.3954 17 15.5C17 16.6046 16.1046 17.5 15 17.5C14.0683 17.5 13.2877 16.8623 13.0654 16H6.25C4.45507 16 3 14.5449 3 12.75C3 10.9551 4.45507 9.5 6.25 9.5H7.29297L9.64648 7.14648L9.72461 7.08203C9.91869 6.95387 10.1827 6.97562 10.3535 7.14648L12.707 9.5H13.75C14.9926 9.5 16 8.49264 16 7.25C16 6.00736 14.9926 5 13.75 5H6.93457C6.71235 5.86232 5.93171 6.5 5 6.5C3.89543 6.5 3 5.60457 3 4.5C3 3.39543 3.89543 2.5 5 2.5ZM15 14.5C14.4477 14.5 14 14.9477 14 15.5C14 16.0523 14.4477 16.5 15 16.5C15.5523 16.5 16 16.0523 16 15.5C16 14.9477 15.5523 14.5 15 14.5ZM8.20703 10L10 11.793L11.793 10L10 8.20703L8.20703 10ZM5 3.5C4.44772 3.5 4 3.94772 4 4.5C4 5.05228 4.44772 5.5 5 5.5C5.55228 5.5 6 5.05228 6 4.5C6 3.94772 5.55228 3.5 5 3.5Z"
      fill="currentColor"
      stroke="none"
      fillRule="evenodd"
    />
  ),
  closeOthers: <path d="M12 5v14M9 12H4m3-3-3 3 3 3M15 12h5m-3-3 3 3-3 3" />,
  closeLeft: <path d="M5 5v14M19 12H9m4-4-4 4 4 4" />,
  closeRight: <path d="M19 5v14M5 12h10m-4-4 4 4-4 4" />,
  back: (
    <>
      <path d="m15 18-6-6 6-6" />
      <path d="M20 12H9" />
    </>
  ),
  closeCircle: (
    <>
      <circle cx={12} cy={12} r={9} />
      <path d="m9 9 6 6m0-6-6 6" />
    </>
  ),
  queue: (
    <>
      <path d="M8 6h12M8 12h12M8 18h8" />
      <circle cx={4} cy={6} r={1} />
      <circle cx={4} cy={12} r={1} />
      <circle cx={4} cy={18} r={1} />
    </>
  ),
  target: (
    <>
      <circle cx={12} cy={12} r={8} />
      <circle cx={12} cy={12} r={3} />
    </>
  ),
  goalComplete: (
    <>
      <circle cx={12} cy={12} r={8.5} />
      <path d="m8.6 12.2 2.3 2.3 4.6-4.8" strokeWidth={1.9} />
    </>
  ),
  removeFromGroup: (
    <>
      <path d="M3 6h12M3 12h7M3 18h12" />
      <path d="M14 12h7m-3-3 3 3-3 3" />
    </>
  ),
  markUnread: (
    <>
      <path d="M12 3a9 9 0 0 0-7.8 13.5L3 21l4.5-1.2A9 9 0 0 0 21 12" />
      <circle cx={19} cy={5} r={2.5} fill="currentColor" stroke="none" />
    </>
  ),
  markRead: (
    <>
      <path d={CHAT_BUBBLE_D} />
      <path d="m8.8 12.2 2.2 2.2 4.3-4.6" />
    </>
  ),
  keyboard: (
    <>
      <rect x={2} y={5} width={20} height={14} rx={2} />
      <path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 12h.01M10 12h.01M14 12h.01M18 12h.01M7 16h10" />
    </>
  ),
  puzzle: <path d="M9 3h6v3a2 2 0 1 0 4 0h2v6h-3a2 2 0 1 0 0 4h3v5h-6v-3a2 2 0 1 0-4 0v3H5v-6H2v-4h3V6h4Z" />,
  network: (
    <>
      <circle cx={12} cy={4} r={2} />
      <circle cx={4} cy={19} r={2} />
      <circle cx={20} cy={19} r={2} />
      <path d="M12 6v6M4 17v-5h16v5" />
    </>
  ),
  hook: (
    <>
      <path d="M14 3v12a5 5 0 0 1-10 0v-3l4 3" />
      <circle cx={14} cy={3} r={1} />
      <path d="M18 6h3" />
    </>
  ),
  logout: <path d="M9 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M9 12h12m-4-4 4 4-4 4" />,
  login: (
    <>
      <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
      <path d="m10 17 5-5-5-5" />
      <path d="M15 12H3" />
    </>
  ),
  key: (
    <>
      <circle cx={7.5} cy={15.5} r={4.5} />
      <path d="m11 12 9-9" />
      <path d="m17 6 3 3" />
      <path d="m14.5 8.5 2.5 2.5" />
    </>
  ),
  errorCircle: (
    <>
      <circle cx={12} cy={12} r={9} />
      <path d="M12 8v5" />
      <circle cx={12} cy={16.25} r={0.75} fill="currentColor" stroke="none" />
    </>
  ),
  arrowUp: <path d="M12 19V5m-6 6 6-6 6 6" />,
  download: <path d="M12 4v11m-5-4 5 5 5-5M5 20h14" />,
  steer: <path d="M4 5v5a4 4 0 0 0 4 4h12m-5-5 5 5-5 5" />,
  retry: REFRESH_GLYPH,
  thinking: (
    <>
      {/* 用户确认方案 A（过程行）+ 柔光呼吸思考灯泡：静态态隐藏内芯微光（opacity=0），仅运行态由 motion-conversation.css 呼吸。 */}
      <circle className="thinking-bulb-core" cx={12} cy={10} r={3.6} fill="currentColor" stroke="none" opacity={0} />
      <path d="M12 3.5a6.5 6.5 0 0 0-3.8 11.77c.53.4.8.95.8 1.56V17.5h6v-.67c0-.61.27-1.16.8-1.56A6.5 6.5 0 0 0 12 3.5Z" />
      <path d="M9.5 20.5h5" />
      <path className="thinking-bulb-spark" d="M12 8.2v3.6M10.2 10h3.6" strokeWidth={1.5} opacity={0} />
    </>
  ),
  toolModules: (
    <>
      <path className="tool-mod-a" d="M12 3 4.5 7.2 12 11.4l7.5-4.2Z" />
      <path className="tool-mod-b" d="M4.5 12 12 16.2l7.5-4.2" />
      <path className="tool-mod-a" d="M4.5 16.8 12 21l7.5-4.2" />
    </>
  ),
  skillCard: (
    <>
      <path d="M8.5 6V5a2 2 0 0 1 2-2h7.5a2 2 0 0 1 2 2v10.5a2 2 0 0 1-2 2h-1" />
      <rect x={4.5} y={6.5} width={12} height={14.5} rx={2.2} />
      {/* 用户确认方案 J1：静态与终态隐藏中央柔光晕（opacity=0），仅运行态星辉柔呼吸。 */}
      <path className="skill-card-glow" d={SKILL_STAR_D} fill="currentColor" stroke="none" opacity={0} />
      <path className="skill-card-star" d={SKILL_STAR_D} />
    </>
  ),
  toolDone: <path d="m6 12.5 4 4 8-8.5" strokeWidth={2} />,
  toolFailed: (
    <>
      <path d="M12 5.5v8.2" strokeWidth={2.2} />
      <circle cx={12} cy={17.8} r={1.35} fill="currentColor" stroke="none" />
    </>
  ),
  toolInterrupted: <rect x={7.5} y={7.5} width={9} height={9} rx={2.2} fill="currentColor" stroke="none" />,
  toolUnknown: (
    <>
      <path d="M9.2 9a3 3 0 0 1 5.6 1.2c0 1.8-2.8 2.2-2.8 3.8" strokeWidth={1.95} />
      <circle cx={12} cy={17.8} r={1.25} fill="currentColor" stroke="none" />
    </>
  ),
  // 用户确认右上格换为后台命令图标并柔和呼吸；9/24 的缩放只作用于该格，左下侧边未读独立保留。
  tools: (
    <>
      <rect x={3} y={3} width={6} height={6} rx={2} />
      <rect className="session-tools-upper-right" x={15} y={3} width={6} height={6} rx={2} />
      <g className="session-tools-background-task">
        <g transform="translate(13.5 1.5) scale(.375)" strokeWidth={2}>
          <rect x={3} y={4} width={18} height={16} rx={3} />
          <path d="m7 9 3 3-3 3m6 0h4" />
        </g>
      </g>
      <rect className="session-tools-lower-left" x={3} y={15} width={6} height={6} rx={2} />
      <rect x={15} y={15} width={6} height={6} rx={2} />
      <circle className="session-tools-unread-dot" cx={6} cy={18} r={3} />
    </>
  ),
  smartphone: (
    <>
      <rect x={6} y={2} width={12} height={20} rx={2} />
      <path d="M12 18h.01" />
    </>
  ),
  wrapText: <path d="M3 6h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 17h4" />,
  pauseMenu: PAUSE_GLYPH,
  wrench: <path d="M14.5 7.75a4 4 0 0 0-5-5l2.1 2.1-2.4 2.4-2.1-2.1a4 4 0 0 0 5 5L3.8 18.45l3 3 8.3-8.3a4 4 0 0 0 5-5l-2.1 2.1-2.4-2.4 2.1-2.1Z" />,
  fileChange: (
    <>
      <path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9Z" />
      <path d="M14 3v6h6M8 14h8m-4-4v8" />
    </>
  ),
  model: (
    <>
      <path d="m12 3 7.5 4.3v8.7L12 20.3 4.5 16V7.3Z" />
      <path d="m4.5 7.3 7.5 4.4 7.5-4.4M12 11.7v8.6" />
    </>
  ),
  compaction: (
    <>
      <g className="compaction-arrow-top">
        <path d="M12 2.5v5.5m-3-2.5 3 2.5 3-2.5" />
      </g>
      <path className="compaction-mid-bar" d="M4.5 12h15" />
      <g className="compaction-arrow-bottom">
        <path d="M12 21.5V16m-3 2.5 3-2.5 3 2.5" />
      </g>
    </>
  ),
  compactContext: <path d="m4 4 5 5m-4 0h4V5m11-1-5 5m4 0h-4V5M4 20l5-5m-4 0h4v4m11 1-5-5m4 0h-4v4" />,
  fullscreen: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  volume: (
    <>
      {SPEAKER_BODY_PATH}
      <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />
    </>
  ),
  volumeOff: (
    <>
      {SPEAKER_BODY_PATH}
      <path d="m16 9 6 6m0-6-6 6" />
    </>
  ),
  grip: (
    <g fill="currentColor" stroke="none">
      <circle cx={9} cy={6} r={1.4} />
      <circle cx={15} cy={6} r={1.4} />
      <circle cx={9} cy={12} r={1.4} />
      <circle cx={15} cy={12} r={1.4} />
      <circle cx={9} cy={18} r={1.4} />
      <circle cx={15} cy={18} r={1.4} />
    </g>
  ),
  ubuntu: (
    <>
      <circle cx={12} cy={12} r={6} strokeWidth={2} />
      <circle cx={12} cy={4.5} r={2} fill="currentColor" stroke="none" />
      <circle cx={5.5} cy={16} r={2} fill="currentColor" stroke="none" />
      <circle cx={18.5} cy={16} r={2} fill="currentColor" stroke="none" />
    </>
  ),
  debian: <path d="M12 4a8 8 0 1 1-6.5 12.6A5.2 5.2 0 1 1 15 11.2a2.6 2.6 0 1 1-4.5 1.8" strokeWidth={2.1} />,
  code: <path d="m8 7-5 5 5 5m8-10 5 5-5 5m-3-12-2 14" />,
  locate: <path d="M7 17 17 7M9 7h8v8" />,
  fastLightning: <path d="M13 2 3 14h8l-1 8 11-12h-8V2Z" />,
  film: (
    <>
      <rect x={2} y={4} width={20} height={16} rx={2} />
      <path d="M7 4v16M17 4v16M2 9h5M2 15h5M17 9h5M17 15h5" />
    </>
  ),
  readerToggle: renderReaderToggleGlyph(false),
  readerToggleExpanded: renderReaderToggleGlyph(true),
  // 用户要求（OPT-034 方案 A）：会话任务列表 5 种状态图标统一采用 16×16 viewBox 静态线性圆环，
  // 共享 cx=8 cy=8 r=5.8、strokeWidth=1.4（外缘半径 6.5），保证横向并排时视觉大小完全一致且无动画效果。
  taskCompleted: (
    <>
      <circle cx={8} cy={8} r={5.8} />
      <path d="M5.5 8.15 7.2 9.85 10.65 6.35" />
    </>
  ),
  taskInProgress: (
    <>
      <circle cx={8} cy={8} r={5.8} />
      <circle cx={8} cy={8} r={2.45} fill="currentColor" stroke="none" />
    </>
  ),
  taskPending: <circle cx={8} cy={8} r={5.8} />,
  taskCancelled: (
    <>
      <circle cx={8} cy={8} r={5.8} strokeOpacity={0.72} />
      <path d="M5.4 8h5.2" />
    </>
  ),
  taskFailed: (
    <>
      <circle cx={8} cy={8} r={5.8} />
      <path d="M6.1 6.1 9.9 9.9M9.9 6.1 6.1 9.9" />
    </>
  ),
} as const satisfies Record<string, ReactNode>;

const WSL_BACKEND_BRAND_MAP = {
  codexWsl: "codex",
  claudeWsl: "claude",
  antigravityWsl: "antigravity",
} as const satisfies Record<string, BrandBackendKey>;

type StaticIconName = keyof typeof ICON_GLYPHS;
type WslBrandIconName = keyof typeof WSL_BACKEND_BRAND_MAP;

export type IconName = StaticIconName | WslBrandIconName;

export const ICON_NAMES = [...Object.keys(ICON_GLYPHS), ...Object.keys(WSL_BACKEND_BRAND_MAP)] as ReadonlyArray<IconName>;

const BACKEND_BRAND_ICONS = new Set<IconName>(["codex", "claude", "antigravity"]);
const VIEWBOX_20_ICONS = new Set<IconName>(["claudeManual", "claudeEdits", "claudePlan", "claudeAuto", "claudeBypass"]);
const TASK_PLAN_STATUS_ICONS = new Set<IconName>(["taskCompleted", "taskInProgress", "taskPending", "taskCancelled", "taskFailed"]);
const VIEWBOX_16_ICONS = new Set<IconName>(["recent", "sessionActive", ...TASK_PLAN_STATUS_ICONS]);

function isWslBrandIconName(name: IconName): name is WslBrandIconName {
  return name in WSL_BACKEND_BRAND_MAP;
}

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "width" | "height" | "children"> {
  /** 图标名称 */
  name: IconName;
  /** 图形边长（像素数字或 CSS 长度如 "1em"），默认 16px */
  size?: number | string;
  /** 描边线宽，默认 1.6 与 Elves 线性图标统一 */
  strokeWidth?: number;
  ref?: Ref<SVGSVGElement>;
}

export function Icon({ name, size = 16, strokeWidth, className, "aria-label": ariaLabel, "aria-hidden": ariaHidden, role, ref, ...props }: IconProps) {
  const reactId = useId();
  const isDecorative = ariaHidden ?? !ariaLabel;
  // 用户要求 WSL 实例全站使用方案 3 融合标识，并保留 data-backend="codex|claude|antigravity" 兼容既有品牌着色与测试选择器；
  // 同时输出 data-wsl="true" 供样式与断言精确区分本机与 WSL 实例。
  const wslBackend = isWslBrandIconName(name) ? WSL_BACKEND_BRAND_MAP[name] : undefined;
  const backendBrand = wslBackend ?? (BACKEND_BRAND_ICONS.has(name) ? name : undefined);
  const viewBox =
    name === "codex" ? "118.557 120.758 484.139 479.818" : VIEWBOX_20_ICONS.has(name) ? "0 0 20 20" : VIEWBOX_16_ICONS.has(name) ? "0 0 16 16" : "0 0 24 24";
  const resolvedStrokeWidth =
    strokeWidth ??
    (TASK_PLAN_STATUS_ICONS.has(name)
      ? 1.4
      : name === "recent"
        ? 1.3
        : name === "sessionActive"
          ? 1.2
          : name === "readerToggle" || name === "readerToggleExpanded"
            ? 1.5
            : 1.6);
  const glyphContent = wslBackend
    ? renderWslBrandGlyph(wslBackend, `elves-wsl-mask-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`)
    : ICON_GLYPHS[name as StaticIconName];

  return (
    <svg
      ref={ref}
      viewBox={viewBox}
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={resolvedStrokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-label={ariaLabel}
      aria-hidden={isDecorative ? true : undefined}
      role={role ?? (ariaLabel ? "img" : undefined)}
      data-icon={name}
      data-backend={backendBrand}
      data-wsl={wslBackend ? "true" : undefined}
      // DESIGN.md 第 12.1 条：强制图标自身零内边距与零外边距，不承担布局职责
      className={cn("block shrink-0 p-0 m-0", className)}
      {...props}
    >
      {glyphContent}
    </svg>
  );
}
