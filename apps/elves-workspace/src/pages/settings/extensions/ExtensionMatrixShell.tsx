// 跨实例统一扩展矩阵（MCP 与 Skills 共用）设置页外壳与内存热缓存管理。
// 用户特定要求与规范对齐：
// 1. 表头采用方案 B+：≤3 实例且宽桌面时单行带名称，≥4 多实例及窄桌面（<680px / <=960px）与手机（<=760px）自动只显示图标不显示名称；
//    顶层环境图标分组条默认常驻，表头总高恒定 48px 零变化，表头不出现“本机/Ubuntu”文字；
// 2. 零位移状态承载（DESIGN.md #26/#30/#31/#31.1/#39.7）：绝不在标题与工具栏之间动态插入横幅，
//    所有状态（未导入发现角标 / 外部冲突 / 远程脱敏 / 只读）统一承载于既有固定槽位，切态 0px 挤压；
// 3. 写操作支持按实例并发调度（createInstanceMutationScheduler）：不同实例单格开关立即并发执行，
//    同实例内按序衔接最新 expectedInstanceRevision 防假冲突；批量开关单次 toggleBatch 并发写入，结构性写独占互斥；
// 4. 用户要求（2026-12-10 Skills & R24-Q1 MCP 对齐）：按钮/勾选/保存/导入/同步/删除正常完成后界面已有即时状态显示，
//    不再弹出正常信息通知，仅在写入/同步/读取失败、部分实例同步失败或外部冲突时保留异常通知；
// 5. 远程脱敏模式下统一隐藏右上角导入/添加操作区与同名覆盖提示，手机端骨架屏胶囊宽统一对齐 52px 纯图标胶囊（R24-Q2）；
// 6. 数据仅保留按授权 scope 隔离的内存热缓存，严禁写入浏览器 IndexedDB/localStorage；
// 7. 富文本 <Tooltip> 显式使用 delay={350}（对齐规范 W-27）。

import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Icon,
  PopoverMenu,
  type PopoverMenuItem,
  RevalidatingContainer,
  SearchInput,
  Segmented,
  SkeletonBox,
  Spinner,
  StateBlock,
  Tooltip,
  cn,
  showToast,
} from "@elves/ui";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { nativePngIconData } from "../../../../../../assets/harness/format.js";
import type {
  ExtensionAdapter,
  ExtensionMatrixInstanceWithRevision,
  McpMatrixResponse,
  SkillsMatrixResponse,
  ToggleBatchTarget,
} from "../adapter/extensionAdapter";
import { isAbortError } from "../adapter/httpClient";
import {
  type ExtensionBackend,
  type ExtensionKind,
  type ExtensionMatrixEntry,
  type ExtensionMatrixInstance,
  type InstanceEnvironmentGroup,
  MATRIX_NARROW_CONTAINER_PX,
  bulkToggleTargetInstances,
  createInstanceMutationScheduler,
  distroIconName,
  distroKey,
  enabledCountForInstance,
  enabledCountForItem,
  entryEnabledMap,
  executeBatchToggle,
  filterMcpServers,
  filterSkills,
  formatInstanceDisplayLabel,
  formatSyncReportSuffix,
  groupInstancesByEnv,
  instanceColumnWidth,
  isIconOnlyHeader,
  isPauseWriteError,
  shouldApplySnapshotSeq,
} from "../model/extensionMatrixModel";
import { isMacShortcutPlatform } from "../model/sharedSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { InstanceBrandIcon } from "../shared/InstanceSelectField";
import { SettingsPageFooter } from "../shared/SettingRow";

export type ExtensionMatrixFilter = "all" | "enabled" | "disabled";
export type ExtensionMatrixSnapshot = McpMatrixResponse | SkillsMatrixResponse;
export type ExtensionGlyphName = "download" | "code" | "lock" | "network" | "skillCard";

export interface ExtensionMatrixMutationContext {
  canDesktopManage: () => boolean;
  isConflictPending: () => boolean;
  getConflictMessage: () => string;
  getSnapshot: () => ExtensionMatrixSnapshot | null;
  applyAndRender: (snapshot: ExtensionMatrixSnapshot) => void;
  runGuardedExclusiveMutation: <T>(options: {
    scopeChangedMessage: string;
    execute: (revs: { expectedRegistryRevision: string; expectedInstanceRevisions: Record<string, string> }) => Promise<T>;
  }) => Promise<T | null>;
}

export interface ExtensionMatrixShellConfig {
  kind: ExtensionKind;
  infoTipTitle: string;
  infoTipText: string;
  subtitleNormal: string;
  subtitleRemote: string;
  searchPlaceholder: string;
  searchRemotePlaceholder?: string;
  overwriteNoteTipText: string;
  remoteBadgeTipText: string;
  footerDiscoveredText: (count: number) => string;
  footerNormalText: string;
  noInstancesTitle: string;
  noInstancesDescription: string;
  emptyTitle: string;
  emptyDescription: (remote: boolean) => string;
  unsupportedCapabilityError: string;
  formatEnvGroupTip: (group: InstanceEnvironmentGroup) => string;
  formatInstanceHeaderTip: (inst: ExtensionMatrixInstance, count: number, total: number) => string;
  describeCellTooltip: (inst: ExtensionMatrixInstance, state: { checked: boolean; remote: boolean; readOnly: boolean; conflictPending: boolean }) => string;
  renderRowBadges?: (item: ExtensionMatrixEntry, state: { activeCount: number; isMobile: boolean }) => ReactNode;
  renderRowSubline?: (item: ExtensionMatrixEntry, state: { remote: boolean; isMobile: boolean }) => ReactNode;
  buildDeleteConfirm: (item: ExtensionMatrixEntry, activeCount: number) => { title: string; description: string };
  onAfterMutation?: () => void;
}

export interface ExtensionMatrixShellProps {
  bridge: SettingsRuntimeBridge;
  adapter: ExtensionAdapter;
  config: ExtensionMatrixShellConfig;
  active?: boolean;
  onOpenCreate: (ctx: ExtensionMatrixMutationContext, state: { instances: ExtensionMatrixInstanceWithRevision[]; existingIds: Set<string> }) => void;
  onOpenEdit: (
    item: ExtensionMatrixEntry,
    ctx: ExtensionMatrixMutationContext,
    state: { instances: ExtensionMatrixInstanceWithRevision[]; existingIds: Set<string> },
  ) => void;
  onOpenImport: (ctx: ExtensionMatrixMutationContext, state: { discovered: unknown[]; instances: ExtensionMatrixInstanceWithRevision[] }) => void;
  onOpenInspect: (
    item: ExtensionMatrixEntry,
    ctx: ExtensionMatrixMutationContext,
    state: { instances: ExtensionMatrixInstanceWithRevision[]; canManage: boolean },
  ) => void;
  className?: string;
}

const TH_BG = "bg-[color-mix(in_srgb,var(--side)_76%,var(--bg))]";
const TD_LINE = "border-b border-[color-mix(in_srgb,var(--line)_68%,transparent)] group-last:border-b-0";
const FS_SM = "text-[length:var(--control-font-size-sm,12px)]";
const FS_XS = "text-[length:var(--menu-description-font-size,11px)]";
const PILL_ON =
  "border-[color-mix(in_srgb,var(--accent-solid)_52%,var(--line))] bg-[color-mix(in_srgb,var(--accent-solid)_12%,var(--composer-bg,var(--bg)))] text-fg";
// 用户要求（2026-12-21）：去除状态胶囊 hover 底色变化，仅保留光标与选中/禁用态。
const PILL_OFF = "border-line bg-composer text-fg-secondary";
// 按 v0.1.3 基线还原（UIP-0265 手机连带，style.css:4720-4721）：手机端纯图标实例胶囊高 30px、左右内边距 8px、图文间距 5px（与 14px 勾选框 + 15px 图标自然宽 52px）。
const PILL_CLS =
  "elves-focus-ring inline-flex h-[30px] shrink-0 items-center justify-center gap-[5px] rounded-[var(--radius-control,8px)] px-2 cursor-pointer select-none touch-manipulation transition-[background-color,border-color,color] duration-150 disabled:opacity-45 disabled:cursor-not-allowed";

// 按 6072e9be6 恢复（LP-0724 / LP-0717 / LP-0718）：旧位置 assets/harness/features/settings/skills-settings.js:46-127、mcp-settings.js:62-135；
// 区分 MCP 与 Skills 各自的规则说明 aria-label、搜索 aria-label、只读导入/添加提示、只读/冲突回退提示、冲突编辑提示、0 实例/0 条目计数与无匹配标题。
const KIND_SPEC = {
  mcp: {
    title: "MCP",
    unit: "MCP",
    noun: "配置文件",
    badge: "配置冲突",
    col: "名称",
    add: "添加 MCP",
    edit: "编辑配置",
    inspect: "查看原生配置映射",
    del: "删除 MCP",
    overwrite: "同步将覆盖实例同名配置",
    offline: "—",
    icon: "network" as const,
    batchRe: /不支持的 MCP 操作类型/,
    changeKey: "mcpChanged" as const,
    dCap: "desktopMcpManagement" as const,
    uCap: "unifiedMcp" as const,
    infoAriaLabel: "MCP 同步规则说明",
    searchAriaLabel: "搜索 MCP 服务",
    importReadOnlyTitle: "只读访问无法导入配置",
    addReadOnlyTitle: "只读访问无法添加 MCP",
    readOnlyBadgeTipText: "当前仅可查看各实例同步状态，无法新增、编辑或切换开关。",
    conflictBadgeDefaultTipText: "原生配置文件已在外部修改，请点击底部「重新读取」核对。",
    footerConflictFallback: "实例原生配置文件已在外部变化，已暂停写入，请点击右侧「重新读取」核对。",
    busySpinnerLabel: "正在同步",
    editConflictTip: "请先重新读取核对配置",
    noInstancesCountLabel: "0 个实例",
    zeroItemsCountLabel: "0 个 MCP",
    noResultsTitle: "没有匹配的 MCP 服务",
    importDotAriaLabel: (count: number) => `发现 ${count} 个未纳管的 MCP`,
  },
  skill: {
    title: "Skills",
    unit: "Skill",
    noun: "Skills 目录",
    badge: "目录冲突",
    col: "Skill",
    add: "添加 Skill",
    edit: "编辑 Skill",
    inspect: "查看 SKILL.md 与文件",
    del: "删除 Skill",
    overwrite: "同步将覆盖实例同名目录",
    offline: "!",
    icon: "skillCard" as const,
    batchRe: /不支持的 Skills 操作类型/,
    changeKey: "skillsChanged" as const,
    dCap: "desktopSkillsManagement" as const,
    uCap: "unifiedSkills" as const,
    infoAriaLabel: "Skills 统一管理规则说明",
    searchAriaLabel: "搜索 Skills",
    importReadOnlyTitle: "只读访问无法导入",
    addReadOnlyTitle: "只读访问无法添加",
    readOnlyBadgeTipText: "当前仅可查看各实例 Skills 同步状态，无法新增、编辑或切换开关。",
    conflictBadgeDefaultTipText: "实例 Skills 目录已在外部修改，请点击底部「重新读取」核对。",
    footerConflictFallback: "实例 Skills 目录已在外部变化，已暂停写入，请点击右侧「重新读取」核对。",
    busySpinnerLabel: "正在更新开关状态",
    editConflictTip: "请先重新读取核对目录",
    noInstancesCountLabel: "0 个 Skill",
    zeroItemsCountLabel: "0 个 Skill",
    noResultsTitle: "没有匹配的 Skill",
    importDotAriaLabel: (count: number) => `发现 ${count} 个未纳管或存在差异的 Skill`,
  },
} as const;

const GLYPH_D: Record<ExtensionGlyphName, string> = {
  download: "M12 4v11m-5-4 5 5 5-5M5 20h14",
  code: "m8 7-5 5 5 5m8-10 5 5-5 5m-3-12-2 14",
  lock: "M7 10h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Zm1 0V7a4 4 0 0 1 8 0v3",
  network: "M12 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM4 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm16 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM12 6v6M4 17v-5h16v5",
  // 用户要求设置里 Skills 图标统一为双层技能卡 skillCard（与左侧设置菜单及会话技能行一致）。
  skillCard:
    "M8.5 6V5a2 2 0 0 1 2-2H18a2 2 0 0 1 2 2v10.5a2 2 0 0 1-2 2h-1M6.7 6.5h7.6a2.2 2.2 0 0 1 2.2 2.2v10.1a2.2 2.2 0 0 1-2.2 2.2H6.7a2.2 2.2 0 0 1-2.2-2.2V8.7a2.2 2.2 0 0 1 2.2-2.2Zm3.8 4.1c.25 1.85 1 2.6 2.85 2.85-1.85.25-2.6 1-2.85 2.85-.25-1.85-1-2.6-2.85-2.85 1.85-.25 2.6-1 2.85-2.85Z",
};

const ENV_SOLID: Record<"win" | "mac" | "wsl", string> = {
  win: "M3 4.5 10.5 3.5V11H3ZM12 3.3 21 2V11H12ZM3 12.5H10.5V20L3 19ZM12 12.5H21V21.5L12 20.2Z",
  mac: "M16.4 12.6c0-2.1 1.7-3.2 1.8-3.2-1-1.4-2.5-1.6-3-1.7-1.3-.1-2.5.8-3.1.8-.6 0-1.6-.8-2.7-.8-1.4 0-2.7.8-3.4 2.1-1.5 2.5-.4 6.2 1 8.3.7 1 1.5 2.1 2.6 2.1 1 0 1.4-.7 2.7-.7 1.2 0 1.6.7 2.7.7 1.1 0 1.8-1 2.5-2 .8-1.2 1.1-2.3 1.1-2.4-.1 0-2.2-.8-2.2-3.2ZM14.3 6.2c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 1.9-.5 2.5-1.2Z",
  wsl: "M12 1.6C14.9 1.6 16.5 3.4 16.5 6c0 1.3-.3 2.2-.3 2.9 2.8 1.6 5.3 4.8 4.2 7-.7 1.3-2 .7-2.8-.4.3 2 0 3.6-.8 4.5 1.8.4 2.7 1.6 1.6 2.3-1.1.6-4.6.2-6.4-1.3-1.8 1.5-5.3 1.9-6.4 1.3-1.1-.7-.2-1.9 1.6-2.3-.8-.9-1.1-2.5-.8-4.5-.8 1.1-2.1 1.7-2.8.4-1.1-2.2 1.4-5.4 4.2-7 0-.7-.3-1.6-.3-2.9 0-2.6 1.6-4.4 4.5-4.4ZM12 11a3.7 4.4 0 1 0 0 8.8 3.7 4.4 0 1 0 0-8.8Zm-1.9-6.7a1 1.1 0 1 0 0 2.2 1 1.1 0 1 0 0-2.2Zm3.8 0a1 1.1 0 1 0 0 2.2 1 1.1 0 1 0 0-2.2Zm-3.8 2.9h3.8L12 9.4Z",
};

export function ExtensionGlyph({ name, size = 16, className }: { name: ExtensionGlyphName; size?: number | string; className?: string }) {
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
      <path d={GLYPH_D[name]} />
    </svg>
  );
}

export function MatrixBrandIcon({
  backend,
  isWsl,
  instanceId,
  wslDistribution,
  size = 15,
  className,
}: {
  backend: ExtensionBackend | string;
  isWsl?: boolean;
  instanceId?: string | null;
  wslDistribution?: string | null;
  size?: number;
  className?: string;
}) {
  const b = String(backend || "").toLowerCase();
  return (
    <InstanceBrandIcon
      backend={b}
      isWsl={isWsl}
      instanceId={instanceId}
      wslDistribution={wslDistribution}
      size={size}
      className={cn(b === "antigravity" && "text-[#3186ff]", b === "codex" && "text-fg", className)}
    />
  );
}

/**
 * 用户要求 MCP 与 Skills 分组里的 WSL 企鹅图标统一使用与 Open in 一致的原生 WSL 图标，且不染成蓝色；
 * Ubuntu/Debian 保留各自发行版图标，原生 PNG 缺失或加载失败时回退中性色内置企鹅矢量图标。
 */
export function EnvGroupGlyph({
  group,
  wslIcon,
  isMac = false,
  size = 12,
}: {
  group: Pick<InstanceEnvironmentGroup, "isWsl" | "distro">;
  wslIcon?: string | null;
  isMac?: boolean;
  size?: number;
}) {
  // 按 v0.1.3 基线还原（UIP-0265）：按失败的 PNG 源记录回退态，避免会话异步补齐或更新 wslIcon 后仍停留在 SVG 兜底。
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const kind = group.isWsl ? distroIconName(group.distro) : isMac ? "mac" : "win";
  const candidateWslIcon = kind === "wsl" ? nativePngIconData(wslIcon) : null;
  const safeWslIcon = candidateWslIcon && candidateWslIcon !== failedSrc ? candidateWslIcon : null;
  if (safeWslIcon) {
    return (
      <img
        src={safeWslIcon}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        onError={() => setFailedSrc(safeWslIcon)}
        className="block shrink-0 object-contain p-0 m-0"
      />
    );
  }
  const stroked = kind === "ubuntu" || kind === "debian";
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={stroked ? "none" : "currentColor"}
      stroke={stroked ? "currentColor" : undefined}
      strokeWidth={stroked ? 2.05 : undefined}
      strokeLinecap={stroked ? "round" : undefined}
      aria-hidden="true"
      className="block shrink-0 p-0 m-0"
    >
      {kind === "ubuntu" ? (
        <>
          <circle cx={12} cy={12} r={6} />
          <path d="M12 4.5h.01M5.5 16h.01M18.5 16h.01" strokeWidth={4} />
        </>
      ) : kind === "debian" ? (
        <path d="M12 4a8 8 0 1 1-6.5 12.6A5.2 5.2 0 1 1 15 11.2a2.6 2.6 0 1 1-4.5 1.8" />
      ) : (
        <path fillRule={kind === "wsl" ? "evenodd" : undefined} d={ENV_SOLID[kind]} />
      )}
    </svg>
  );
}

// 按 v0.1.3 基线还原（UIP-0282 / UIP-0286，style.css:4573-4577）：标题、等宽路径与正文统一继承外层 1.45 行高（12px→17.4px、11px→15.95px）与 color-mix 文字层级，确保 310×85.2px 尺寸对齐。
export function RichTooltipContent({ title, mono, text }: { title?: string; mono?: string; text?: string }) {
  return (
    <div className="flex flex-col gap-0.5 text-left">
      {title ? <div className={cn("font-semibold", FS_SM)}>{title}</div> : null}
      {mono ? <div className={cn("break-all font-mono text-[color:color-mix(in_srgb,var(--tooltip-text)_86%,var(--tooltip-bg))]", FS_XS)}>{mono}</div> : null}
      {text ? <div className={cn("text-[color:color-mix(in_srgb,var(--tooltip-text)_80%,var(--tooltip-bg))]", FS_XS)}>{text}</div> : null}
    </div>
  );
}

function envPillTone(group: InstanceEnvironmentGroup): string {
  if (!group.isWsl) return "bg-[color-mix(in_srgb,var(--text)_4.5%,transparent)] text-muted";
  const d = distroKey(group.distro);
  // 通用 WSL 图标保持中性前景底色，不额外染蓝色强调色。
  return d === "ubuntu"
    ? "bg-[color-mix(in_srgb,#e95420_14%,transparent)] text-[#e95420]"
    : d === "debian"
      ? "bg-[color-mix(in_srgb,#d70a53_14%,transparent)] text-[#d70a53]"
      : "bg-[color-mix(in_srgb,var(--text)_4.5%,transparent)] text-fg-secondary";
}

// 按 v0.1.3 基线还原（UIP-0265 手机连带，style.css:4711-4717）：手机端环境图标槽由外层轻分组条提供底色，图标槽自身保持透明底与中性/发行版前景色。
function mobileEnvGlyphTone(group: InstanceEnvironmentGroup): string {
  if (!group.isWsl) return "text-muted";
  const d = distroKey(group.distro);
  return d === "ubuntu" ? "text-[#e95420]" : d === "debian" ? "text-[#d70a53]" : "text-fg-secondary";
}

const itemLabelOf = (kind: ExtensionKind, item: ExtensionMatrixEntry) => (kind === "skill" ? item.name || item.id : item.id);

/* ---------- 矩阵表体（桌面方案 B+ 双层表头 + 移动端 <=760px 52px 胶囊卡片流） ---------- */

type PreparedRow = { item: ExtensionMatrixEntry; label: string; map: Readonly<Record<string, boolean>>; activeCount: number; conflictRow: boolean };
type MatrixViewProps = {
  config: ExtensionMatrixShellConfig;
  instances: readonly ExtensionMatrixInstanceWithRevision[];
  groups: readonly InstanceEnvironmentGroup[];
  allItems: readonly ExtensionMatrixEntry[];
  rows: readonly PreparedRow[];
  remote: boolean;
  readOnly: boolean;
  conflictPending: boolean;
  iconOnly: boolean;
  busyKeys: ReadonlySet<string>;
  wslIcon?: string | null;
  isMac: boolean;
  onToggleCell: (item: ExtensionMatrixEntry, inst: ExtensionMatrixInstanceWithRevision, nextChecked: boolean) => void;
  onBatchToggle: (item: ExtensionMatrixEntry, targets: ExtensionMatrixInstance[], enabled: boolean) => void;
  onEdit: (item: ExtensionMatrixEntry) => void;
  onInspect: (item: ExtensionMatrixEntry) => void;
  onDelete: (item: ExtensionMatrixEntry) => void;
};

const FALLBACK_SKELETON_INSTANCES: ReadonlyArray<ExtensionMatrixInstance> = Object.freeze([
  { id: "codex:local", name: "Codex", backend: "codex", available: true, isWsl: false, distribution: "" },
  { id: "claude:local", name: "Claude", backend: "claude", available: true, isWsl: false, distribution: "" },
  { id: "antigravity:local", name: "Antigravity", backend: "antigravity", available: true, isWsl: false, distribution: "" },
]);

// 监听扩展矩阵横向滚动容器的真实溢出/滚动位置：
// 仅当左侧或右侧存在未滚出内容（发生遮挡）时标记对应侧 stuck，供 workspace-app.css 在有背景图片时按需将固定首末列恢复实底，
// 未横向滚动时整张 MCP / Skills 卡片与常规/外观等设置卡片保持一致的 52% 半透明透出（对齐 docs/product-standards/core/settings.md#外观与主题）。
function useMatrixHorizontalScrollState(depKey: string) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [stuck, setStuck] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const sync = () => {
      const overflow = el.scrollWidth - el.clientWidth > 1;
      const nextLeft = overflow && el.scrollLeft > 1;
      const nextRight = overflow && el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
      setStuck(prev => (prev.left === nextLeft && prev.right === nextRight ? prev : { left: nextLeft, right: nextRight }));
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(sync);
      observer.observe(el);
      if (el.firstElementChild) observer.observe(el.firstElementChild);
    }
    if (typeof window !== "undefined") window.addEventListener("resize", sync);
    return () => {
      el.removeEventListener("scroll", sync);
      observer?.disconnect();
      if (typeof window !== "undefined") window.removeEventListener("resize", sync);
    };
  }, [depKey]);

  return { scrollRef, leftStuck: stuck.left, rightStuck: stuck.right };
}

/**
 * 遵循 DESIGN.md 第 28/102 条与旧版 extension-settings-shell.js（方案 B+）：
 * 骨架屏复用完全相同的双层 48px 表头（顶层环境分组条 + 下层实例列头）、colgroup 列宽、
 * 5 行桌面骨架（圆点 + 名称 + 标签骨架 + 副说明 + 居中勾选框 + 双操作按钮）与 3 卡手机骨架（52px×32px 胶囊），
 * 确保加载完成后 0px 跳动。
 */
function MatrixSkeleton({
  instances: rawInstances,
  compactHeader,
  showActions,
  tagWidth,
}: {
  instances: readonly ExtensionMatrixInstance[];
  compactHeader: boolean;
  showActions: boolean;
  tagWidth: number;
}) {
  const instances = rawInstances.length > 0 ? rawInstances : FALLBACK_SKELETON_INSTANCES;
  const iconOnly = isIconOnlyHeader(instances, { compact: compactHeader });
  const groups = groupInstancesByEnv(instances);
  const groupStarts = new Set(groups.slice(1).map(g => g.items[0]?.id));
  const minW = Math.max(520, 260 + instances.reduce((sum, inst) => sum + instanceColumnWidth(inst, iconOnly), 0) + (showActions ? 88 : 0));
  const { scrollRef, leftStuck, rightStuck } = useMatrixHorizontalScrollState(`${instances.length}:${minW}:${showActions}`);

  return (
    <div aria-hidden="true">
      <div
        ref={scrollRef}
        data-extension-matrix-scroll="true"
        data-scroll-left-stuck={leftStuck ? "true" : "false"}
        data-scroll-right-stuck={rightStuck ? "true" : "false"}
        className="block w-full overflow-x-auto max-[760px]:hidden"
      >
        <table className="w-full table-fixed border-collapse" style={{ minWidth: minW }}>
          <colgroup>
            <col className="w-auto" />
            {instances.map(inst => (
              <col key={inst.id} style={{ width: instanceColumnWidth(inst, iconOnly) }} />
            ))}
            {showActions ? <col style={{ width: 88 }} /> : null}
          </colgroup>
          <thead>
            <tr>
              <th
                rowSpan={2}
                data-matrix-cell="header"
                data-matrix-sticky="left"
                className={cn("sticky left-0 z-[3] border-b border-line px-4 py-2.5 text-left align-middle", TH_BG)}
              >
                <SkeletonBox width={32} height={12} />
              </th>
              {groups.map((group, idx) => (
                <th
                  key={group.key}
                  colSpan={group.items.length}
                  data-matrix-cell="header"
                  className={cn("h-[21px] px-[5px] pt-1 pb-[1px] text-center align-middle leading-none", TH_BG, idx > 0 && "border-l border-line")}
                >
                  <SkeletonBox width="100%" height={16} rounded="sm" className="block" />
                </th>
              ))}
              {showActions ? (
                <th
                  rowSpan={2}
                  data-matrix-cell="header"
                  data-matrix-sticky="right"
                  className={cn("sticky right-0 z-[3] border-b border-line py-2.5 pr-3 pl-4 text-left align-middle", TH_BG)}
                >
                  <SkeletonBox width={32} height={12} />
                </th>
              ) : null}
            </tr>
            <tr>
              {instances.map(inst => (
                <th
                  key={inst.id}
                  data-matrix-cell="header"
                  className={cn(
                    "h-[27px] border-b border-line px-1 pt-[1px] pb-[5px] text-center align-middle leading-none",
                    TH_BG,
                    groupStarts.has(inst.id) && "border-l border-line",
                  )}
                >
                  <div className="inline-flex h-5 items-center justify-center gap-1 rounded-[6px] px-[5px] leading-none">
                    <SkeletonBox width={16} height={16} />
                    {!iconOnly ? <SkeletonBox width={String(inst.name || "").length >= 9 ? 62 : 40} height={12} /> : null}
                    <SkeletonBox width={iconOnly ? 12 : 18} height={iconOnly ? 12 : 16} rounded="pill" />
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[148, 176, 124, 162, 138].map((w, idx) => (
              <tr key={idx}>
                <td data-matrix-sticky="left" className={cn("sticky left-0 z-[2] bg-card px-4 py-[11px] align-middle", TD_LINE)}>
                  <div className="flex items-center gap-2">
                    <SkeletonBox width={6} height={6} rounded="pill" className="shrink-0" />
                    <SkeletonBox width={w} height={14} />
                    <SkeletonBox width={tagWidth} height={18} />
                  </div>
                  <div className="mt-1.5 pl-[14px]">
                    <SkeletonBox width={w + 64} height={12} className="block" />
                  </div>
                </td>
                {instances.map(inst => (
                  <td key={inst.id} className={cn("px-1 py-1.5 text-center align-middle", TD_LINE, groupStarts.has(inst.id) && "border-l border-line")}>
                    <SkeletonBox width={16} height={16} rounded="sm" />
                  </td>
                ))}
                {showActions ? (
                  <td data-matrix-sticky="right" className={cn("sticky right-0 z-[2] bg-card px-3 py-1.5 text-right align-middle", TD_LINE)}>
                    <div className="inline-flex items-center justify-end gap-1.5">
                      <SkeletonBox width={28} height={28} rounded="control" className="border-0" />
                      <SkeletonBox width={28} height={28} rounded="control" className="border-0" />
                    </div>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 用户要求（R24-Q2）：手机端（<=760px）骨架屏统一 3 卡、胶囊宽对齐 52px×32px 纯图标胶囊。 */}
      <div className="hidden max-[760px]:block">
        {[132, 160, 120].map((w, idx) => (
          <div key={idx} className="border-b border-line px-3.5 py-3 last:border-b-0">
            <SkeletonBox width={w} height={14} className="block" />
            <SkeletonBox width={w + 56} height={12} className="mt-1.5 block" />
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {[0, 1, 2].map(i => (
                <SkeletonBox key={i} width={52} height={32} rounded="control" className="border-0" />
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function RowTitle({ row, view, isMobile }: { row: PreparedRow; view: MatrixViewProps; isMobile: boolean }) {
  // 用户要求（2026-12-07 / 6072e9be6 features.css:1935-1946）：主列表不展示「原生差异」徽章及对应行首黄点，
  // 名称与右侧徽章共用 18px 行高（防撑高行），gap-2，副行左内缩 14px 对齐名称。
  return (
    <>
      <div className="flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden">
        <span
          aria-hidden="true"
          className={cn("h-1.5 w-1.5 shrink-0 rounded-full", row.conflictRow ? "bg-warning" : row.activeCount > 0 ? "bg-success" : "bg-muted/55")}
        />
        <span
          className={cn(
            "min-w-0 truncate text-[length:var(--control-font-size-md,13px)] font-semibold leading-[18px] select-text",
            row.activeCount === 0 ? "text-fg-secondary" : "text-fg",
          )}
        >
          {row.label}
        </span>
        {view.config.renderRowBadges?.(row.item, { activeCount: row.activeCount, isMobile })}
        {row.activeCount === 0 ? (
          <Badge variant="neutral" size="sm" className="h-[18px] shrink-0 rounded-[5px] px-[5px] pb-[1px] leading-[16px]">
            已关闭
          </Badge>
        ) : null}
      </div>
      {view.config.renderRowSubline?.(row.item, { remote: view.remote, isMobile })}
    </>
  );
}

function RowActions({ row, view }: { row: PreparedRow; view: MatrixViewProps }) {
  const spec = KIND_SPEC[view.config.kind];
  const locked = view.readOnly || view.conflictPending;
  const tip = view.readOnly ? "只读访问无法编辑" : view.conflictPending ? spec.editConflictTip : spec.edit;
  // 用户要求（2026-12-10）：MCP 与 Skills 行级更多操作菜单均同时提供「在全部实例开启」与「从全部实例关闭」，
  // 仅作用于当前在线且未处于目标状态的实例，无待切换在线实例时置灰。
  const toEnable = bulkToggleTargetInstances(row.item, view.instances, true);
  const toDisable = bulkToggleTargetInstances(row.item, view.instances, false);
  const items: PopoverMenuItem[] = [
    { id: "edit", label: spec.edit, icon: <Icon name="edit" size={14} />, disabled: locked, onSelect: () => view.onEdit(row.item) },
    { id: "inspect", label: spec.inspect, icon: <ExtensionGlyph name="code" size={14} />, onSelect: () => view.onInspect(row.item) },
    {
      id: "enable-all",
      label: "在全部实例开启",
      icon: <Icon name="check" size={14} />,
      disabled: locked || !toEnable.length,
      onSelect: () => view.onBatchToggle(row.item, toEnable, true),
    },
    {
      id: "disable-all",
      label: "从全部实例关闭",
      icon: <Icon name="close" size={14} />,
      disabled: locked || !toDisable.length,
      onSelect: () => view.onBatchToggle(row.item, toDisable, false),
    },
    {
      id: "delete",
      label: spec.del,
      icon: <Icon name="trash" size={14} />,
      danger: true,
      group: "危险操作",
      disabled: locked,
      onSelect: () => view.onDelete(row.item),
    },
  ];
  return (
    <div className="inline-flex items-center justify-end gap-[2px]">
      {/* 按 6072e9be6 恢复（LP-0834）：编辑操作按钮悬停延迟须至少 350ms。 */}
      <Tooltip delay={350} content={tip}>
        <span className="inline-flex">
          <Button
            variant="plain"
            size="sm"
            iconOnly
            disabled={locked}
            aria-label={`编辑 ${row.label}`}
            onClick={() => view.onEdit(row.item)}
            className="text-muted hover:enabled:text-fg"
          >
            <Icon name="edit" size={16} />
          </Button>
        </span>
      </Tooltip>
      <PopoverMenu
        menuLabel={`${row.label} 操作菜单`}
        widthClassName="min-w-[184px]"
        items={items}
        trigger={
          <Button variant="plain" size="sm" iconOnly aria-label={`${row.label} 更多操作`} className="text-muted hover:enabled:text-fg">
            <Icon name="moreHorizontal" size={16} />
          </Button>
        }
      />
    </div>
  );
}

function CellTip({ row, inst, view, children }: { row: PreparedRow; inst: ExtensionMatrixInstance; view: MatrixViewProps; children: ReactNode }) {
  const checked = Boolean(row.map[inst.id]);
  const text = view.config.describeCellTooltip(inst, { checked, remote: view.remote, readOnly: view.readOnly, conflictPending: view.conflictPending });
  return (
    <Tooltip delay={350} content={<RichTooltipContent title={`${row.label} · ${formatInstanceDisplayLabel(inst)}`} text={text} />}>
      {children}
    </Tooltip>
  );
}

function MatrixDesktopTable({ view }: { view: MatrixViewProps }) {
  const { config, instances, groups, allItems, rows, remote, readOnly, conflictPending, iconOnly, busyKeys, wslIcon, isMac } = view;
  const spec = KIND_SPEC[config.kind];
  const showActions = !remote;
  const groupStarts = useMemo(() => new Set(groups.slice(1).map(g => g.items[0]?.id ?? "")), [groups]);
  const minWidth = 240 + instances.reduce((s, inst) => s + instanceColumnWidth(inst, iconOnly), 0) + (showActions ? 88 : 0);
  const { scrollRef, leftStuck, rightStuck } = useMatrixHorizontalScrollState(`${instances.length}:${minWidth}:${rows.length}:${showActions}`);

  return (
    <div
      ref={scrollRef}
      data-extension-matrix-scroll="true"
      data-scroll-left-stuck={leftStuck ? "true" : "false"}
      data-scroll-right-stuck={rightStuck ? "true" : "false"}
      className="w-full overflow-x-auto max-[760px]:hidden"
    >
      <table className="w-full border-separate border-spacing-0 table-fixed" style={{ minWidth }}>
        <colgroup>
          <col className="w-auto" />
          {instances.map(inst => (
            <col key={inst.id} style={{ width: instanceColumnWidth(inst, iconOnly) }} />
          ))}
          {showActions ? <col style={{ width: 88 }} /> : null}
        </colgroup>
        <thead>
          <tr>
            <th
              rowSpan={2}
              data-matrix-cell="header"
              data-matrix-sticky="left"
              className={cn(
                "sticky left-0 z-[3] border-b border-line px-4 py-2.5 text-left font-medium text-muted select-none whitespace-nowrap",
                FS_SM,
                TH_BG,
              )}
            >
              {spec.col}
            </th>
            {groups.map((group, idx) => (
              <th
                key={group.key}
                colSpan={group.items.length}
                data-matrix-cell="header"
                className={cn("h-[21px] px-[5px] pt-1 pb-[1px] text-center align-middle leading-none select-none", TH_BG, idx > 0 && "border-l border-line")}
              >
                <Tooltip
                  delay={350}
                  content={
                    <RichTooltipContent title={group.isWsl ? `WSL · ${group.distro}` : isMac ? "macOS" : "Windows"} text={config.formatEnvGroupTip(group)} />
                  }
                >
                  <span
                    data-env={group.isWsl ? "wsl" : "local"}
                    data-distro={group.isWsl ? distroKey(group.distro) : undefined}
                    className={cn("flex h-4 w-full items-center justify-center rounded-[4px] cursor-default", envPillTone(group))}
                  >
                    <EnvGroupGlyph group={group} wslIcon={wslIcon} isMac={isMac} size={12} />
                  </span>
                </Tooltip>
              </th>
            ))}
            {showActions ? (
              <th
                rowSpan={2}
                data-matrix-cell="header"
                data-matrix-sticky="right"
                className={cn(
                  "sticky right-0 z-[3] border-b border-line py-2.5 pr-3 pl-4 text-left font-medium text-muted select-none whitespace-nowrap",
                  FS_SM,
                  TH_BG,
                )}
              >
                操作
              </th>
            ) : null}
          </tr>
          <tr>
            {instances.map(inst => {
              const count = enabledCountForInstance(inst, allItems);
              const instPath = !remote ? (config.kind === "skill" ? inst.skillsDirPath : inst.configPath) : undefined;
              // 按 v0.1.3 基线还原（UIP-0266，style.css:4641-4646）：纯图标表头（≥4 实例或窄容器）计数无胶囊底色/内边距，
              // 活跃数字使用中性次文字色 var(--text-secondary)（暗色 rgba(212,212,212,0.765)）；带实例名宽表头保留 18×16px 胶囊态。
              const countCls = iconOnly
                ? cn("h-auto min-w-0 rounded-none bg-transparent p-0", !inst.available ? "text-warning-text" : count > 0 ? "text-fg-secondary" : "text-muted")
                : cn(
                    "h-4 min-w-[18px] rounded-full px-[5px]",
                    !inst.available
                      ? "bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] text-warning-text"
                      : count > 0
                        ? "bg-[color-mix(in_srgb,var(--accent-solid)_13%,transparent)] text-accent-text"
                        : "bg-[color-mix(in_srgb,var(--text)_6%,transparent)] text-muted",
                  );
              return (
                <th
                  key={inst.id}
                  data-matrix-cell="header"
                  className={cn(
                    "h-[27px] border-b border-line px-1 pt-[1px] pb-[5px] text-center align-middle leading-none select-none",
                    TH_BG,
                    groupStarts.has(inst.id) && "border-l border-line",
                  )}
                >
                  <Tooltip
                    delay={350}
                    content={
                      <RichTooltipContent
                        title={formatInstanceDisplayLabel(inst)}
                        mono={instPath}
                        text={config.formatInstanceHeaderTip(inst, count, allItems.length)}
                      />
                    }
                  >
                    <div
                      className={cn(
                        "inline-flex h-5 max-w-full cursor-default items-center justify-center gap-1 rounded-[6px] px-[5px] leading-none",
                        FS_SM,
                        !inst.available && "opacity-[0.58]",
                      )}
                    >
                      <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={16} />
                      {!iconOnly ? <span className="max-w-[96px] truncate font-semibold leading-none text-fg">{inst.name}</span> : null}
                      <span className={cn("inline-flex items-center justify-center font-semibold leading-none tabular-nums", FS_XS, countCls)}>
                        {inst.available ? String(count) : spec.offline}
                      </span>
                    </div>
                  </Tooltip>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            // 用户要求（2026-12-21）：去除扩展矩阵表格行及左右固定列 hover 底色变化。
            <tr key={row.item.id} className="group">
              <td data-matrix-sticky="left" className={cn("sticky left-0 z-[2] bg-card px-4 py-[11px] align-middle", TD_LINE)}>
                <RowTitle row={row} view={view} isMobile={false} />
              </td>
              {instances.map(inst => {
                const busy = busyKeys.has(`${row.item.id}::${inst.id}`);
                const checked = Boolean(row.map[inst.id]);
                return (
                  <td key={inst.id} className={cn("px-1 py-1.5 text-center align-middle", TD_LINE, groupStarts.has(inst.id) && "border-l border-line")}>
                    <CellTip row={row} inst={inst} view={view}>
                      <span className="inline-flex h-8 w-8 items-center justify-center">
                        {busy ? (
                          <Spinner size={16} aria-label={spec.busySpinnerLabel} className="text-status-active" />
                        ) : (
                          <Checkbox
                            checked={checked}
                            disabled={readOnly || !inst.available || busy || conflictPending}
                            aria-label={`为 ${formatInstanceDisplayLabel(inst)} ${checked ? "关闭" : "开启"} ${row.label}`}
                            onCheckedChange={next => view.onToggleCell(row.item, inst, Boolean(next))}
                          />
                        )}
                      </span>
                    </CellTip>
                  </td>
                );
              })}
              {showActions ? (
                <td data-matrix-sticky="right" className={cn("sticky right-0 z-[2] bg-card px-3 py-1.5 text-right align-middle", TD_LINE)}>
                  <RowActions row={row} view={view} />
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function MatrixMobileCards({ view }: { view: MatrixViewProps }) {
  const { instances, groups, rows, remote, readOnly, conflictPending, busyKeys, wslIcon, isMac } = view;
  const instMap = useMemo(() => new Map(instances.map(i => [i.id, i])), [instances]);
  return (
    <div className="hidden max-[760px]:block">
      {rows.map(row => (
        <div key={row.item.id} className="border-b border-[color-mix(in_srgb,var(--line)_68%,transparent)] px-4 py-3.5 last:border-b-0">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <RowTitle row={row} view={view} isMobile={true} />
            </div>
            {!remote ? <RowActions row={row} view={view} /> : null}
          </div>
          {/* 按 v0.1.3 基线还原（UIP-0265 手机连带，style.css:4708-4727）：按环境图标轻分组（10px 圆角边框底条、同组横排不折行），左侧 18×18 透明底图标槽渲染 12px 原生 WSL 企鹅 PNG，右侧 30px 纯图标实例胶囊。 */}
          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
            {groups.map(group => (
              <div
                key={group.key}
                className="inline-flex items-center gap-1.5 rounded-[10px] border border-[color-mix(in_srgb,var(--line)_75%,transparent)] bg-[color-mix(in_srgb,var(--side)_55%,var(--bg))] py-[3px] pr-1.5 pl-[5px]"
              >
                <span
                  aria-hidden="true"
                  data-env={group.isWsl ? "wsl" : "local"}
                  data-distro={group.isWsl ? distroKey(group.distro) : undefined}
                  className={cn("inline-grid h-[18px] w-[18px] shrink-0 place-items-center rounded-[4px]", mobileEnvGlyphTone(group))}
                >
                  <EnvGroupGlyph group={group} wslIcon={wslIcon} isMac={isMac} size={12} />
                </span>
                {group.items.map(inst => {
                  const instWithRev = instMap.get(inst.id);
                  if (!instWithRev) return null;
                  const busy = busyKeys.has(`${row.item.id}::${inst.id}`);
                  const checked = Boolean(row.map[inst.id]);
                  return (
                    <CellTip key={inst.id} row={row} inst={inst} view={view}>
                      <button
                        type="button"
                        disabled={readOnly || !inst.available || busy || conflictPending}
                        aria-pressed={checked}
                        aria-label={`${formatInstanceDisplayLabel(inst)}：${checked ? "已开启" : "已关闭"}`}
                        onClick={() => view.onToggleCell(row.item, instWithRev, !checked)}
                        className={cn("border", PILL_CLS, checked ? PILL_ON : PILL_OFF)}
                      >
                        {busy ? (
                          <Spinner size={14} aria-label={KIND_SPEC[view.config.kind].busySpinnerLabel} className="text-status-active" />
                        ) : (
                          <span
                            aria-hidden="true"
                            className={cn(
                              "inline-grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[4px] border",
                              checked
                                ? "border-accent-solid bg-accent-solid text-on-accent"
                                : "border-[color-mix(in_srgb,var(--line)_75%,var(--muted))] bg-transparent",
                            )}
                          >
                            {checked ? <Icon name="check" size={10} strokeWidth={2.2} /> : null}
                          </span>
                        )}
                        <MatrixBrandIcon backend={inst.backend} isWsl={inst.isWsl} instanceId={inst.id} wslDistribution={inst.distribution} size={15} />
                      </button>
                    </CellTip>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ---------- 并发调度、热缓存与冲突锁写状态机 ---------- */

type MatrixUi = {
  snapshot: ExtensionMatrixSnapshot | null;
  loading: boolean;
  revalidating: boolean;
  error: string;
  conflict: { instanceId: string; message: string } | null;
  busyTick: number;
};

const IDLE_LOAD = { loading: false, revalidating: false } as const;

function createMatrixStore(init: {
  bridge: SettingsRuntimeBridge;
  adapter: ExtensionAdapter;
  config: ExtensionMatrixShellConfig;
  setUi: (fn: (prev: MatrixUi) => MatrixUi) => void;
}) {
  const s = {
    ...init,
    snapshot: null as ExtensionMatrixSnapshot | null,
    seq: 0,
    conflict: null as { instanceId: string; message: string } | null,
    disposed: false,
    token: 0,
    abort: null as AbortController | null,
    busy: new Map<string, number>(),
    pending: 0,
  };
  const spec = () => KIND_SPEC[s.config.kind];
  const ops = () =>
    s.config.kind === "mcp"
      ? {
          read: s.adapter.readMcpMatrix,
          peek: s.adapter.peekMcpCache,
          clear: s.adapter.clearMcpCache,
          toggle: s.adapter.toggleMcp,
          toggleBatch: s.adapter.toggleMcpBatch,
          del: s.adapter.deleteMcp,
        }
      : {
          read: s.adapter.readSkillsMatrix,
          peek: s.adapter.peekSkillsCache,
          clear: s.adapter.clearSkillsCache,
          toggle: s.adapter.toggleSkill,
          toggleBatch: s.adapter.toggleSkillBatch,
          del: s.adapter.deleteSkill,
        };
  const patch = (u: Partial<MatrixUi>) => s.setUi(p => ({ ...p, ...u }));
  const scopeOf = () => {
    const sc = s.bridge.platform.authorizationScope();
    return sc
      ? JSON.stringify([
          sc,
          Boolean(s.bridge.platform.readOnly()),
          s.bridge.platform.capabilities[spec().dCap] === true,
          s.bridge.platform.capabilities[spec().uCap] !== false,
        ])
      : "";
  };
  const stale = (sc: string) => s.disposed || scopeOf() !== sc;
  const revsOf = () => Object.fromEntries((s.snapshot?.instances ?? []).filter(i => i.available && i.revision).map(i => [i.id, i.revision]));
  const cancelRead = () => {
    s.abort?.abort();
    s.abort = null;
    s.token += 1;
    s.setUi(p => (p.loading || p.revalidating ? { ...p, ...IDLE_LOAD } : p));
  };
  const stepBusy = (key: string, delta: 1 | -1) => {
    const next = (s.busy.get(key) ?? 0) + delta;
    if (next <= 0) s.busy.delete(key);
    else s.busy.set(key, next);
    s.setUi(p => ({ ...p, busyTick: p.busyTick + 1 }));
  };
  const markConflict = (err: unknown, fallbackInstId = "", fallbackMsg?: string): string => {
    // 遇 409/503 冲突或结果未知立即清热缓存并进入全页冲突锁写态，防止重开命中脏快照。
    ops().clear();
    const rec = (err && typeof err === "object" ? err : {}) as Record<string, unknown>;
    const instanceId = typeof rec.conflictInstanceId === "string" && rec.conflictInstanceId ? rec.conflictInstanceId : fallbackInstId;
    const message =
      (err instanceof Error && err.message) ||
      (typeof rec.message === "string" && rec.message) ||
      fallbackMsg ||
      `${spec().noun}已在外部变化，请先重新读取核对。`;
    s.conflict = { instanceId, message };
    patch({ conflict: s.conflict });
    return message;
  };
  const reportErr = (err: unknown, sc: string, fallback: string, cf?: { instId: string; msg: string }) => {
    if (!stale(sc))
      showToast(isPauseWriteError(err, { allowPlain409: true }) ? markConflict(err, cf?.instId, cf?.msg) : (err instanceof Error && err.message) || fallback, {
        variant: "danger",
      });
  };
  const apply = (res: ExtensionMatrixSnapshot, opts: { clearConflict?: boolean; forceSeq?: boolean } = {}) => {
    const seq = Number(res.snapshotSeq) || 0;
    if (!opts.forceSeq && !shouldApplySnapshotSeq(s.seq, seq)) return;
    s.snapshot = res;
    if (opts.forceSeq || seq > 0) s.seq = seq;
    if (opts.clearConflict) s.conflict = null;
    else if (s.conflict) ops().clear();
    s.setUi(p => ({ ...p, ...IDLE_LOAD, snapshot: res, error: "", conflict: opts.clearConflict ? null : p.conflict }));
  };
  const commit = (res: ExtensionMatrixSnapshot, partialPrefix?: string) => {
    apply(res);
    s.config.onAfterMutation?.();
    if (partialPrefix && res.syncReport?.failed?.length) showToast(`${partialPrefix}${formatSyncReportSuffix(res.syncReport)}`, { variant: "danger" });
  };
  const scheduler = createInstanceMutationScheduler({
    onStart: () => {
      s.pending += 1;
      cancelRead();
    },
    onFinish: () => {
      s.pending = Math.max(0, s.pending - 1);
    },
  });
  const load = async ({ force = false, silent = false }: { force?: boolean; silent?: boolean } = {}) => {
    if (s.disposed) return;
    const sc = scopeOf();
    if (!sc || !s.bridge.platform.isConnected()) return s.setUi(p => ({ ...p, ...IDLE_LOAD, error: s.snapshot ? p.error : "当前未连接到 Harness 服务。" }));
    if (s.bridge.platform.capabilities[spec().uCap] === false) {
      s.snapshot = null;
      return patch({ ...IDLE_LOAD, snapshot: null, error: s.config.unsupportedCapabilityError });
    }
    const cached = !force ? ops().peek() : null;
    if (cached?.snapshot) {
      s.snapshot = cached.snapshot;
      s.seq = Number(cached.snapshot.snapshotSeq) || 0;
      patch({ snapshot: cached.snapshot, error: "", loading: false, revalidating: !cached.fresh || silent });
      if (cached.fresh && !silent) return;
    }
    s.abort?.abort();
    const controller = new AbortController();
    s.abort = controller;
    const token = ++s.token;
    const bg = silent || Boolean(cached?.snapshot);
    s.setUi(p => ({ ...p, loading: !s.snapshot, revalidating: Boolean(s.snapshot), error: s.snapshot ? p.error : "" }));
    try {
      const res = await ops().read(force, controller.signal, { background: bg, useHotCache: !force && !bg });
      if (!stale(sc) && token === s.token) apply(res, { clearConflict: true, forceSeq: true });
    } catch (err) {
      if (isAbortError(err) || s.disposed || token !== s.token) return;
      const msg = err instanceof Error && err.message ? err.message : "";
      patch({ ...IDLE_LOAD, ...(!s.snapshot ? { error: msg || `读取统一 ${spec().title} 配置失败，请稍后重试。` } : {}) });
      if (s.snapshot && !bg) showToast(msg || `重新读取统一 ${spec().title} 配置失败`, { variant: "danger" });
    }
  };
  return { s, ops, spec, scopeOf, stale, revsOf, cancelRead, stepBusy, markConflict, reportErr, apply, commit, scheduler, load };
}

function createMatrixMutations(store: ReturnType<typeof createMatrixStore>) {
  const { s, ops, spec, scopeOf, stale, revsOf, cancelRead, stepBusy, markConflict, reportErr, apply, commit, scheduler } = store;
  const isReadOnlyNow = () => !s.bridge.platform.isConnected() || s.bridge.platform.readOnly() || Boolean(s.snapshot?.readOnly);
  // 用户要求（2026-12-10）：不同实例的开关切换并发处理，同一实例内按序衔接最新 expectedInstanceRevision；
  // 勾选框/胶囊按钮切换后界面已有明确状态显示，不再弹出正常开启/关闭通知，仅在外部冲突或失败时保留异常通知。
  const toggleCell = async (item: ExtensionMatrixEntry, inst: ExtensionMatrixInstanceWithRevision, nextChecked: boolean) => {
    const cellKey = `${item.id}::${inst.id}`;
    if (isReadOnlyNow() || s.conflict || !inst.available || s.busy.has(cellKey)) return;
    stepBusy(cellKey, 1);
    const sc = scopeOf();
    await scheduler.enqueueInstance(inst.id, async () => {
      cancelRead();
      try {
        if (stale(sc) || s.conflict) return;
        const latestInst = s.snapshot?.instances.find(i => i.id === inst.id) ?? inst;
        const latestItem = s.snapshot?.entries.find(e => e.id === item.id);
        if (!latestInst.available || !latestItem || Boolean(entryEnabledMap(latestItem)[latestInst.id]) === nextChecked) return;
        const res = await ops().toggle({
          id: latestItem.id,
          instanceId: latestInst.id,
          enabled: nextChecked,
          expectedRegistryRevision: s.snapshot?.registryRevision || "",
          expectedInstanceRevision: latestInst.revision || "",
        });
        if (!stale(sc)) commit(res, `更新「${itemLabelOf(s.config.kind, latestItem)}」`);
      } catch (err) {
        reportErr(err, sc, `切换 ${spec().unit} 开关失败，请重试`, {
          instId: inst.id,
          msg: `${formatInstanceDisplayLabel(inst)} ${spec().noun}已在外部变化，已暂停写入，请点击右侧「重新读取」核对。`,
        });
      } finally {
        stepBusy(cellKey, -1);
      }
    });
  };
  // 用户要求（2026-12-10 & R24-Q1）：「在全部实例开启 / 从全部实例关闭」走单次 toggleBatch 并发写入全部目标实例，
  // 队列仅汇合所涉实例、不阻塞无关实例操作；批量开启/关闭完成后矩阵勾选与计数已即时更新，不再弹出正常信息通知，中途失败保留异常通知。
  const batchToggle = async (item: ExtensionMatrixEntry, targets: ExtensionMatrixInstance[], enabled: boolean) => {
    const targetIds = [...new Set(targets.map(i => i.id).filter(Boolean))];
    if (isReadOnlyNow() || !targetIds.length || s.conflict) return;
    const sc = scopeOf();
    const keys = targetIds.map(id => `${item.id}::${id}`);
    for (const k of keys) stepBusy(k, 1);
    await scheduler.enqueueBatch(targetIds, async () => {
      cancelRead();
      try {
        if (stale(sc) || s.conflict) return;
        const latestItem = s.snapshot?.entries.find(e => e.id === item.id);
        const outcome = await executeBatchToggle({
          request: b =>
            b.action === "toggleBatch"
              ? ops().toggleBatch({
                  id: String(b.id),
                  enabled: Boolean(b.enabled),
                  targets: (b.targets as ToggleBatchTarget[]) ?? [],
                  expectedRegistryRevision: String(b.expectedRegistryRevision ?? ""),
                })
              : ops().toggle({
                  id: String(b.id),
                  instanceId: String(b.instanceId),
                  enabled: Boolean(b.enabled),
                  expectedRegistryRevision: String(b.expectedRegistryRevision ?? ""),
                  expectedInstanceRevision: String(b.expectedInstanceRevision ?? ""),
                }),
          id: latestItem?.id || item.id,
          itemLabel: itemLabelOf(s.config.kind, latestItem || item),
          enabled,
          targetIds,
          latestItem,
          latestInstances: s.snapshot?.instances ?? [],
          registryRevision: s.snapshot?.registryRevision || "",
          unsupportedPattern: spec().batchRe,
          isPauseWriteError,
          applySnapshot: res => apply(res),
          isStale: () => stale(sc),
        });
        if (outcome.skipped || outcome.stale) return;
        if (outcome.succeeded.length > 0) s.config.onAfterMutation?.();
        if (outcome.failed.length > 0) {
          if (outcome.conflictItem) markConflict(outcome.conflictItem, outcome.conflictItem.conflictInstanceId || outcome.conflictItem.instanceId);
          showToast(outcome.errorMessage, { variant: "danger" });
        }
      } catch (err) {
        reportErr(err, sc, `批量${enabled ? "开启" : "关闭"}「${itemLabelOf(s.config.kind, item)}」失败，请重试`);
      } finally {
        for (const k of keys) stepBusy(k, -1);
      }
    });
  };
  // 用户要求（2026-12-10 & R24-Q1）：正常删除后列表已即时移除该项，不再弹出正常信息通知；仅实例清理失败或删除异常时保留异常通知。
  const deleteItem = async (item: ExtensionMatrixEntry) => {
    if (isReadOnlyNow() || s.conflict) return;
    const sc = scopeOf();
    await scheduler.enqueueExclusive(async () => {
      cancelRead();
      if (stale(sc) || s.conflict) return;
      try {
        const res = await ops().del({ id: item.id, expectedRegistryRevision: s.snapshot?.registryRevision || "", expectedInstanceRevisions: revsOf() });
        if (!stale(sc)) commit(res, `已删除「${itemLabelOf(s.config.kind, item)}」`);
      } catch (err) {
        reportErr(err, sc, `删除 ${spec().unit} 失败，请重试`);
      }
    });
  };
  const makeCtx = (): ExtensionMatrixMutationContext => {
    const sc = scopeOf();
    return {
      canDesktopManage: () => {
        const rm = s.snapshot ? Boolean(s.snapshot.remoteMasked) : s.bridge.platform.capabilities[spec().dCap] === false;
        return !isReadOnlyNow() && !rm && (s.snapshot ? Boolean(s.snapshot.desktopManagement) : s.bridge.platform.capabilities[spec().dCap] === true);
      },
      isConflictPending: () => Boolean(s.conflict),
      getConflictMessage: () => s.conflict?.message ?? "",
      getSnapshot: () => s.snapshot,
      applyAndRender: res => commit(res),
      runGuardedExclusiveMutation: ({ scopeChangedMessage, execute }) =>
        scheduler.enqueueExclusive(async () => {
          cancelRead();
          if (s.disposed) return null;
          if (s.conflict) throw new Error(s.conflict.message || "外部变化或结果待核对，已暂停写入，请关闭弹窗并点击「重新读取」核对");
          if (scopeOf() !== sc) throw new Error(scopeChangedMessage);
          try {
            const res = await execute({ expectedRegistryRevision: s.snapshot?.registryRevision || "", expectedInstanceRevisions: revsOf() });
            if (s.disposed) return null;
            if (scopeOf() !== sc) throw new Error("当前访问权限或会话状态已变化，请重新读取核对");
            return res;
          } catch (err) {
            if (!stale(sc) && isPauseWriteError(err)) markConflict(err);
            throw err;
          }
        }),
    };
  };
  return { toggleCell, batchToggle, deleteItem, makeCtx };
}

function useExtensionMatrix(bridge: SettingsRuntimeBridge, adapter: ExtensionAdapter, config: ExtensionMatrixShellConfig, active: boolean) {
  const [ui, setUi] = useState<MatrixUi>({ snapshot: null, loading: false, revalidating: false, error: "", conflict: null, busyTick: 0 });
  const [compactHeader, setCompactHeader] = useState(false);
  const cardHostRef = useRef<HTMLDivElement | null>(null);
  const ref = useRef<{ store: ReturnType<typeof createMatrixStore>; muts: ReturnType<typeof createMatrixMutations> } | null>(null);
  if (!ref.current) {
    const store = createMatrixStore({ bridge, adapter, config, setUi });
    ref.current = { store, muts: createMatrixMutations(store) };
  }
  const { store, muts } = ref.current;
  Object.assign(store.s, { bridge, adapter, config, setUi });

  useEffect(() => {
    const mq = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 960px)") : null;
    const detect = () => {
      const w = cardHostRef.current?.getBoundingClientRect().width ?? 0;
      setCompactHeader(Boolean(mq?.matches) || (w > 0 && w < MATRIX_NARROW_CONTAINER_PX));
    };
    detect();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(detect) : null;
    if (cardHostRef.current) ro?.observe(cardHostRef.current);
    mq?.addEventListener?.("change", detect);
    store.s.disposed = false;
    return () => {
      store.s.disposed = true;
      store.s.abort?.abort();
      ro?.disconnect();
      mq?.removeEventListener?.("change", detect);
    };
  }, [store]);

  useEffect(() => {
    if (active && !(store.s.conflict && store.s.snapshot)) void store.load({ force: false, silent: false });
    return bridge.sharedSettings.subscribe(change => {
      if (store.s.disposed || !change) return;
      if (change.readOnlyChanged) {
        store.ops().clear();
        if (active) void store.load({ force: true, silent: true });
      } else if ((change[store.spec().changeKey] || change.instance) && store.s.pending === 0 && store.s.busy.size === 0 && !store.s.conflict) {
        store.ops().clear();
        if (active) void store.load({ force: false, silent: true });
      }
    });
  }, [active, bridge, store]);

  const busyKeys = useMemo(() => new Set(store.s.busy.keys()), [store.s.busy, ui.busyTick]);
  return { cardHostRef, ui, compactHeader, busyKeys, load: store.load, ...muts };
}

/* ---------- 卡片缺省态与主外壳组件 ExtensionMatrixShell ---------- */

function MatrixCardBody({
  loadingInitial,
  compactHeader,
  hasError,
  error,
  discoveredCount,
  canManage,
  view,
  onReload,
  onImport,
  onCreate,
  onResetFilter,
}: {
  loadingInitial: boolean;
  compactHeader: boolean;
  hasError: boolean;
  error: string;
  discoveredCount: number;
  canManage: boolean;
  view: MatrixViewProps;
  onReload: () => void;
  onImport: () => void;
  onCreate: () => void;
  onResetFilter: () => void;
}) {
  const { config, instances, allItems, rows, remote, conflictPending } = view;
  const spec = KIND_SPEC[config.kind];
  if (loadingInitial) {
    return <MatrixSkeleton instances={instances} compactHeader={compactHeader} showActions={!remote} tagWidth={config.kind === "mcp" ? 38 : 46} />;
  }
  if (hasError)
    return (
      <StateBlock
        kind="error"
        className="border-0 rounded-none"
        title={`无法读取统一 ${spec.title} 配置`}
        description={error}
        actions={
          <Button variant="secondary" size="sm" leadingIcon={<Icon name="refresh" size="1em" />} onClick={onReload}>
            重新读取
          </Button>
        }
      />
    );
  if (!instances.length)
    return (
      <StateBlock
        kind="empty"
        className="border-0 rounded-none"
        icon={<ExtensionGlyph name={spec.icon} size={18} />}
        title={config.noInstancesTitle}
        description={config.noInstancesDescription}
      />
    );
  if (!allItems.length) {
    const importFirst = config.kind === "skill" && discoveredCount > 0;
    const actions =
      canManage && !conflictPending ? (
        <>
          {config.kind === "mcp" || discoveredCount > 0 ? (
            <Button variant={importFirst ? "primary" : "secondary"} size="sm" leadingIcon={<ExtensionGlyph name="download" size="1em" />} onClick={onImport}>
              {importFirst ? `从实例导入（${discoveredCount}）` : "从实例导入"}
            </Button>
          ) : null}
          <Button variant={importFirst ? "secondary" : "primary"} size="sm" leadingIcon={<Icon name="plus" size="1em" />} onClick={onCreate}>
            {spec.add}
          </Button>
        </>
      ) : undefined;
    return (
      <StateBlock
        kind="empty"
        className="border-0 rounded-none"
        icon={<ExtensionGlyph name={spec.icon} size={18} />}
        title={config.emptyTitle}
        description={config.emptyDescription(remote)}
        actions={actions}
      />
    );
  }
  if (!rows.length)
    return (
      <StateBlock
        kind="no-results"
        className="border-0 rounded-none"
        title={spec.noResultsTitle}
        description="当前关键词或状态筛选未匹配到结果，请修改条件或清除筛选。"
        actions={
          <Button variant="secondary" size="sm" onClick={onResetFilter}>
            清除筛选条件
          </Button>
        }
      />
    );
  return (
    <>
      <MatrixDesktopTable view={view} />
      <MatrixMobileCards view={view} />
    </>
  );
}

function buildExtensionMatrixChrome(params: {
  readonly spec: (typeof KIND_SPEC)[ExtensionKind];
  readonly config: ExtensionMatrixShellConfig;
  readonly isReadOnly: boolean;
  readonly isRemote: boolean;
  readonly conflict: { readonly message?: string } | null;
  readonly loadingInitial: boolean;
  readonly hasError: boolean;
  readonly showImportDot: boolean;
  readonly discoveredLength: number;
  readonly instancesLength: number;
  readonly itemsLength: number;
  readonly rowsLength: number;
  readonly query: string;
  readonly filter: ExtensionMatrixFilter;
}) {
  const {
    spec,
    config,
    isReadOnly,
    isRemote,
    conflict,
    loadingInitial,
    hasError,
    showImportDot,
    discoveredLength,
    instancesLength,
    itemsLength,
    rowsLength,
    query,
    filter,
  } = params;
  const statusBadge = isReadOnly ? (
    <Tooltip delay={350} content={<RichTooltipContent title="只读访问" text={spec.readOnlyBadgeTipText} />}>
      <Badge variant="warning" size="sm">
        只读
      </Badge>
    </Tooltip>
  ) : conflict ? (
    <Tooltip delay={350} content={<RichTooltipContent title={`外部${spec.noun}已变化`} text={conflict.message || spec.conflictBadgeDefaultTipText} />}>
      <Badge variant="warning" size="sm" dot>
        {spec.badge}
      </Badge>
    </Tooltip>
  ) : isRemote ? (
    <Tooltip delay={350} content={<RichTooltipContent title="远程脱敏视图" text={config.remoteBadgeTipText} />}>
      <Badge variant="neutral" size="sm">
        远程脱敏
      </Badge>
    </Tooltip>
  ) : null;
  const countText = loadingInitial
    ? ""
    : hasError
      ? "读取失败"
      : !instancesLength
        ? spec.noInstancesCountLabel
        : !itemsLength
          ? spec.zeroItemsCountLabel
          : query.trim() || filter !== "all"
            ? `匹配 ${rowsLength} / ${itemsLength} 个 ${spec.unit}`
            : `${itemsLength} 个 ${spec.unit}`;
  const footerStatus = loadingInitial ? null : conflict ? (
    <span className="inline-flex items-center gap-1.5 text-warning-text">
      <Icon name="alertTriangle" size={16} className="shrink-0" />
      <span>{conflict.message || spec.footerConflictFallback}</span>
    </span>
  ) : showImportDot ? (
    <span className="inline-flex items-center gap-1.5 text-info">
      <Icon name="info" size={16} className="shrink-0" />
      <span>{config.footerDiscoveredText(discoveredLength)}</span>
    </span>
  ) : isReadOnly ? (
    <span className="inline-flex items-center gap-1.5 text-warning-text">
      <ExtensionGlyph name="lock" size={16} className="shrink-0" />
      <span>当前为只读访问，仅可查看各实例开关状态，无法修改同步配置。</span>
    </span>
  ) : (
    config.footerNormalText
  );
  return { statusBadge, countText, footerStatus };
}

export function ExtensionMatrixShell({
  bridge,
  adapter,
  config,
  active = true,
  onOpenCreate,
  onOpenEdit,
  onOpenImport,
  onOpenInspect,
  className,
}: ExtensionMatrixShellProps) {
  const { cardHostRef, ui, compactHeader, busyKeys, load, toggleCell, batchToggle, deleteItem, makeCtx } = useExtensionMatrix(bridge, adapter, config, active);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ExtensionMatrixFilter>("all");
  const [deleteTarget, setDeleteTarget] = useState<ExtensionMatrixEntry | null>(null);
  const [deleting, setDeleting] = useState(false);

  const spec = KIND_SPEC[config.kind];
  const isMac = useMemo(() => isMacShortcutPlatform(), []);
  const isReadOnly = !bridge.platform.isConnected() || bridge.platform.readOnly() || Boolean(ui.snapshot?.readOnly);
  const isRemote = ui.snapshot ? Boolean(ui.snapshot.remoteMasked) : bridge.platform.capabilities[spec.dCap] === false;
  const canManage = !isReadOnly && !isRemote && (ui.snapshot ? Boolean(ui.snapshot.desktopManagement) : bridge.platform.capabilities[spec.dCap] === true);
  const instances = ui.snapshot?.instances ?? [];
  const items = ui.snapshot?.entries ?? [];
  const discovered = ui.snapshot?.discovered ?? [];
  const loadingInitial = ui.loading && !ui.snapshot;
  const hasError = Boolean(ui.error) && !ui.snapshot;
  const conflictPending = Boolean(ui.conflict);
  const disableActions = isReadOnly || conflictPending || loadingInitial || hasError;
  const showImportDot = !isRemote && !loadingInitial && !hasError && discovered.length > 0;
  const allCount = loadingInitial || hasError ? 0 : items.length;
  const enabledCount = useMemo(
    () => (loadingInitial || hasError ? 0 : items.filter(i => enabledCountForItem(i, instances) > 0).length),
    [hasError, instances, items, loadingInitial],
  );
  const groups = useMemo(() => groupInstancesByEnv(instances), [instances]);
  const rows = useMemo<PreparedRow[]>(() => {
    const filtered =
      config.kind === "mcp" ? filterMcpServers(items, instances, { query, filter, remoteMasked: isRemote }) : filterSkills(items, instances, { query, filter });
    return filtered.map(item => {
      const map = entryEnabledMap(item);
      return {
        item,
        label: itemLabelOf(config.kind, item),
        map,
        activeCount: enabledCountForItem(item, instances),
        conflictRow: conflictPending && (!ui.conflict?.instanceId || Boolean(map[ui.conflict.instanceId])),
      };
    });
  }, [config.kind, conflictPending, filter, instances, isRemote, items, query, ui.conflict?.instanceId]);

  const reloadForce = () => void load({ force: true, silent: false });
  const guardOpen = (fn: () => void) => {
    if (canManage && !conflictPending) fn();
  };
  const openCreate = () => guardOpen(() => onOpenCreate(makeCtx(), { instances, existingIds: new Set(items.map(i => i.id)) }));
  const openImport = () => guardOpen(() => onOpenImport(makeCtx(), { discovered, instances }));
  const conflictActionTip = conflictPending ? `外部${spec.noun}已变化，请先点击底部「重新读取」核对` : undefined;
  const importLockTip = isReadOnly ? spec.importReadOnlyTitle : conflictActionTip;
  const addLockTip = isReadOnly ? spec.addReadOnlyTitle : conflictActionTip;
  const { statusBadge, countText, footerStatus } = buildExtensionMatrixChrome({
    spec,
    config,
    isReadOnly,
    isRemote,
    conflict: ui.conflict,
    loadingInitial,
    hasError,
    showImportDot,
    discoveredLength: discovered.length,
    instancesLength: instances.length,
    itemsLength: items.length,
    rowsLength: rows.length,
    query,
    filter,
  });

  const deleteConfirm = deleteTarget ? config.buildDeleteConfirm(deleteTarget, enabledCountForItem(deleteTarget, instances)) : null;
  const view: MatrixViewProps = {
    config,
    instances,
    groups,
    allItems: items,
    rows,
    remote: isRemote,
    readOnly: isReadOnly,
    conflictPending,
    iconOnly: isIconOnlyHeader(instances, { compact: compactHeader }),
    busyKeys,
    wslIcon: bridge.platform.wslIcon,
    isMac,
    onToggleCell: (it, inst, next) => void toggleCell(it, inst, next),
    onBatchToggle: (it, tgts, en) => void batchToggle(it, tgts, en),
    onEdit: item => guardOpen(() => onOpenEdit(item, makeCtx(), { instances, existingIds: new Set(items.map(i => i.id)) })),
    onInspect: item => onOpenInspect(item, makeCtx(), { instances, canManage: canManage && !conflictPending }),
    onDelete: setDeleteTarget,
  };

  return (
    <div data-testid={`settings-section-${config.kind}`} className={cn("flex flex-col", className)}>
      {/* 对齐 6072e9be6 features.css:1845-1869：页头底距 14px（手机 10px）、工具栏底距 12px、底栏顶距 14px；手机端（<=760px）页头上下堆叠且操作按钮等宽并排，防标题挤成竖条 */}
      <header className="mb-3.5 flex flex-wrap items-start justify-between gap-4 max-[760px]:mb-2.5 max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-h-[32px] flex-wrap items-center gap-2">
            {/* 用户要求：MCP 与 Skills 页面主标题沿用 1.65rem（手机 1.4rem）统一层级，与常规/外观/会话实例对齐。 */}
            <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">{spec.title}</h2>
            {/* 按 v0.1.3 基线还原（UIP-0282 手机连带 / mcp-settings.js:175 & skills-settings.js:192）：同步规则说明按钮开启 pinOnClick，手机端点按可打开固定富文本 Tooltip，桌面端悬停保持 350ms 延迟。 */}
            {/* 按 6072e9be6 恢复（LP-0834）：富文本说明固定提示在 document scroll / window resize / window blur 时无条件关闭。 */}
            <Tooltip delay={350} pinOnClick dismissOnViewportChange content={<RichTooltipContent title={config.infoTipTitle} text={config.infoTipText} />}>
              <button
                type="button"
                aria-label={spec.infoAriaLabel}
                className="elves-focus-ring inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-0 bg-transparent p-0 text-muted cursor-pointer hover:text-fg"
              >
                <Icon name="info" size={15} />
              </button>
            </Tooltip>
            {/* 标题旁固定 0 位移状态槽，绝不挤压右侧主操作按钮 */}
            <span className="inline-flex min-h-[20px] items-center">{statusBadge}</span>
          </div>
          <p className="mt-1 mb-0 text-[0.85714rem] leading-[1.5] text-fg-secondary">{isRemote ? config.subtitleRemote : config.subtitleNormal}</p>
        </div>
        {!isRemote ? (
          <div className="flex shrink-0 items-center gap-2 max-[760px]:grid max-[760px]:w-full max-[760px]:grid-cols-2">
            <span className="relative inline-flex max-[760px]:w-full">
              <Button
                variant="secondary"
                size="md"
                className="max-[760px]:w-full"
                leadingIcon={<ExtensionGlyph name="download" size="1em" />}
                disabled={disableActions}
                title={importLockTip}
                onClick={openImport}
              >
                从实例导入
              </Button>
              {showImportDot ? (
                /* 对齐线上基线 .mcp-button-dot：未纳管数量角标使用主题强调蓝（bg-accent-solid），不使用危险红。 */
                <span
                  aria-label={spec.importDotAriaLabel(discovered.length)}
                  className={cn(
                    "pointer-events-none absolute -top-1.5 -right-1 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-bg bg-accent-solid px-1 font-semibold leading-none text-on-accent tabular-nums",
                    FS_XS,
                  )}
                >
                  {discovered.length}
                </span>
              ) : null}
            </span>
            <Button
              variant="primary"
              size="md"
              className="max-[760px]:w-full"
              leadingIcon={<Icon name="plus" size="1em" />}
              disabled={disableActions}
              title={addLockTip}
              onClick={openCreate}
            >
              {spec.add}
            </Button>
          </div>
        ) : null}
      </header>

      {/* 用户要求参考 Codex App：Skills 与 MCP 列表共用统一间距并提供 240px 本地搜索（清空后保留焦点），手机端搜索框撑满整行、下方计数与覆盖提示两端对齐。 */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 max-[760px]:w-full">
          <div className="w-[calc(240*var(--ui-narrow-unit,1px))] max-w-full max-[760px]:w-full">
            <SearchInput
              size="md"
              disabled={loadingInitial || hasError}
              placeholder={isRemote && config.searchRemotePlaceholder ? config.searchRemotePlaceholder : config.searchPlaceholder}
              aria-label={spec.searchAriaLabel}
              clearLabel={`清除 ${spec.title} 搜索`}
              value={query}
              onValueChange={setQuery}
              onClear={() => setQuery("")}
            />
          </div>
          <Segmented
            ariaLabel={`按开关状态筛选 ${spec.title}`}
            disabled={loadingInitial || hasError}
            value={filter}
            onValueChange={setFilter}
            className="min-h-9 items-center p-[2px] [&>[role=tab]]:h-[30px] [&>[role=tab]]:gap-[5px] [&>[role=tab]]:px-[10px]"
            options={(
              [
                ["all", "全部", allCount],
                ["enabled", "已开启", enabledCount],
                ["disabled", "已关闭", allCount - enabledCount],
              ] as const
            ).map(([val, text, num]) => ({
              value: val,
              label: (
                <span className="inline-flex items-center gap-[5px]">
                  {text}
                  <span className={cn("text-muted tabular-nums", FS_XS)}>{num}</span>
                </span>
              ),
            }))}
          />
        </div>
        <div
          className={cn(
            "ml-auto flex shrink-0 flex-wrap items-center justify-end gap-3 text-muted select-none max-[760px]:ml-0 max-[760px]:w-full max-[760px]:justify-between",
            FS_SM,
          )}
        >
          {countText ? <span className="whitespace-nowrap tabular-nums">{countText}</span> : null}
          {!isRemote ? (
            <Tooltip delay={350} content={<RichTooltipContent title="同名覆盖提示" text={config.overwriteNoteTipText} />}>
              {/* 对齐线上基线 .mcp-overwrite-note：纯文本提示配合 cursor-help，不额外加虚线下划线。 */}
              <span className="cursor-help whitespace-nowrap">{spec.overwrite}</span>
            </Tooltip>
          ) : null}
        </div>
      </div>

      <div ref={cardHostRef} data-workspace-surface="card" className="overflow-hidden rounded-[16px] border border-line bg-card">
        <RevalidatingContainer revalidating={ui.revalidating && Boolean(ui.snapshot)}>
          <MatrixCardBody
            loadingInitial={loadingInitial}
            compactHeader={compactHeader}
            hasError={hasError}
            error={ui.error}
            discoveredCount={discovered.length}
            canManage={canManage}
            view={view}
            onReload={reloadForce}
            onImport={openImport}
            onCreate={openCreate}
            onResetFilter={() => {
              setQuery("");
              setFilter("all");
            }}
          />
        </RevalidatingContainer>
      </div>
      <SettingsPageFooter
        className="mt-3.5"
        status={footerStatus}
        reloading={ui.loading || ui.revalidating}
        reloadDisabled={ui.loading || ui.revalidating}
        onReload={reloadForce}
      />
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={open => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        tone="danger"
        title={deleteConfirm?.title ?? "确认删除？"}
        description={deleteConfirm?.description}
        confirmLabel="删除"
        confirmLoading={deleting}
        onConfirm={async () => {
          if (!deleteTarget || deleting || !canManage) return;
          setDeleting(true);
          try {
            await deleteItem(deleteTarget);
            setDeleteTarget(null);
          } finally {
            setDeleting(false);
          }
        }}
      />
    </div>
  );
}
