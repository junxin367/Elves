import { useMemo } from "react";
import { Select, type SelectOption, type SelectWidth, cn } from "@elves/ui";
import { InstanceBackendIcon } from "../../../workspace/shell/ShellIcons";
import type { ExtensionBackend } from "../model/extensionTypes";
import { type SettingsInstanceRecord, formatPathTailPreview } from "../model/instanceSettingsModel";

export interface InstanceBrandIconProps {
  backend: ExtensionBackend | string;
  isWsl?: boolean;
  instanceId?: string | null;
  wslDistribution?: string | null;
  size?: number;
  className?: string;
}

/**
 * 实例品牌图标（复用工作区 ShellIcons 官方路径，遵循 1em/指定尺寸且 0 边距）：
 * 用户要求保留现有 Codex 结形、Claude 橙色星芒（#D97757），WSL 实例统一展示方案 3 全彩融合标识。
 */
export function InstanceBrandIcon({ backend, isWsl, instanceId, wslDistribution, size = 15, className }: InstanceBrandIconProps) {
  const normalized = String(backend || "").toLowerCase();
  return (
    <InstanceBackendIcon
      backend={normalized}
      isWsl={isWsl}
      instanceId={instanceId}
      wslDistribution={wslDistribution}
      size={size}
      className={cn(normalized === "claude" && "text-[#D97757]", className)}
    />
  );
}

export interface InstanceSelectItem {
  id: string;
  label?: string;
  name?: string;
  backend: ExtensionBackend;
  installed?: boolean;
  ready?: boolean;
  available?: boolean;
  distribution?: string;
  error?: string;
}

export interface InstanceSelectFieldProps {
  id?: string;
  instances: readonly (SettingsInstanceRecord | InstanceSelectItem)[];
  value: string;
  onValueChange: (instanceId: string) => void;
  /** 左侧标题（path-middle 布局时展示） */
  label?: string;
  /** 右侧/中间显示的文件路径（如 ~/.codex/AGENTS.md 或权限配置文件路径） */
  filePath?: string;
  /** 路径槽占位文案（当 filePath 为空且需要展示时） */
  emptyFilePathText?: string;
  /**
   * 布局模式（严格对齐 6072e9be6 线上基线）：
   * - inline-right（默认）：左侧标签、右侧实例选择框（无路径时自动左右分散，实例下拉框靠右）；
   * - path-middle：左侧标签 + 右侧「右对齐路径 + 实例选择框」（权限页，<=760px 自动竖排左对齐）；
   * - stacked-left：左侧「上方标签 + 下方 200px 实例选择框」+ 紧邻右侧底对齐文件路径（自定义指令页，<=760px 折行全宽）。
   */
  layout?: "inline-right" | "path-middle" | "stacked-left";
  /** Select 触发器宽度：按产品规范会话实例选择框默认 200px。 */
  width?: SelectWidth | number;
  size?: "sm" | "md" | "lg";
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  /** 允许选择未安装实例（默认 false：未安装项置灰禁用并展示「未安装」说明）。 */
  allowUninstalled?: boolean;
  /** 允许选择未就绪/异常实例（默认 true：除未安装或显式 available===false 外可选，以便用户排查与登录）。 */
  allowUnavailable?: boolean;
  className?: string;
}

function formatFallbackInstanceId(rawId: string): { readonly label: string; readonly backend?: string } {
  if (rawId === "codex:local") return { label: "Codex", backend: "codex" };
  if (rawId === "claude:local") return { label: "Claude", backend: "claude" };
  if (rawId === "antigravity:local") return { label: "Antigravity", backend: "antigravity" };
  if (rawId.startsWith("claude:wsl:")) return { label: "Claude · WSL", backend: "claude" };
  if (rawId.startsWith("antigravity:wsl:")) return { label: "Antigravity · WSL", backend: "antigravity" };
  if (rawId.startsWith("codex:")) return { label: "Codex", backend: "codex" };
  return { label: rawId };
}

function resolveInstanceDisplayName(item: SettingsInstanceRecord | InstanceSelectItem): string {
  const label = typeof item.label === "string" && item.label.trim() ? item.label.trim() : "";
  if (label) return label;
  const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : formatFallbackInstanceId(item.id).label;
  return item.distribution ? `${name} · ${item.distribution}` : name;
}

// 用户要求（2026-12-07）：「设置 → 会话实例」下拉列表不显示版本号、新版本提示或“选中后查看版本”，
// 版本与升级信息统一由页面内的「版本与升级」卡片展示；下拉项仅在实例异常或未安装时附带状态说明。
// 用户要求（2026-12-06）：会话实例常规页始终允许选中本机未安装的 Codex / Claude / Antigravity 以触发一键安装（allowUninstalled=true）；
// 扩展页（Skills / MCP / 钩子）与权限/指令页仅允许选择已安装实例（allowUninstalled=false）。
function resolveInstanceDisabledState(
  item: SettingsInstanceRecord | InstanceSelectItem,
  allowUninstalled: boolean,
  allowUnavailable: boolean,
): { disabled: boolean; description?: string } {
  const installed = "installed" in item ? item.installed !== false : true;
  if (!installed) {
    return { disabled: !allowUninstalled, description: "未安装" };
  }
  const available = "available" in item && typeof item.available === "boolean" ? item.available : true;
  if (!available) {
    return { disabled: !allowUnavailable, description: item.error || "暂不可用" };
  }
  if (item.error) {
    return { disabled: !allowUnavailable, description: item.error };
  }
  return { disabled: false, description: undefined };
}

/**
 * 统一会话实例选择栏（带品牌图标、未安装/不可用禁选态、过期选中项保留与右侧文件路径槽）。
 */
export function InstanceSelectField({
  id,
  instances,
  value,
  onValueChange,
  label,
  filePath,
  emptyFilePathText = "",
  layout = "inline-right",
  width = 200,
  size = "md",
  placeholder = "选择会话实例",
  ariaLabel = "选择会话实例",
  disabled = false,
  allowUninstalled = false,
  allowUnavailable = true,
  className,
}: InstanceSelectFieldProps) {
  const options = useMemo<SelectOption<string>[]>(() => {
    const mapped: SelectOption<string>[] = instances.map(item => {
      const displayName = resolveInstanceDisplayName(item);
      const { disabled: itemDisabled, description } = resolveInstanceDisabledState(item, allowUninstalled, allowUnavailable);
      return {
        value: item.id,
        label: displayName,
        description,
        disabled: itemDisabled,
        icon: <InstanceBrandIcon backend={item.backend} instanceId={item.id} wslDistribution={item.distribution} size={15} />,
      };
    });

    // 若外部传入的当前实例尚未返回或已不在目录中，保留原值禁用选项并格式化人类可读实例名（避免裸露 antigravity:local 等内部 ID）。（LP-0711 & UI-023）
    if (value && !mapped.some(opt => opt.value === value)) {
      const fallback = formatFallbackInstanceId(value);
      mapped.unshift({
        value,
        label: fallback.label,
        description: instances.length === 0 ? "正在检测实例环境" : "当前实例暂不可用",
        disabled: true,
        ...(fallback.backend ? { icon: <InstanceBrandIcon backend={fallback.backend} instanceId={value} size={15} /> } : {}),
      });
    }
    return mapped;
  }, [instances, value, allowUninstalled, allowUnavailable]);

  // 用户要求保留 @elves/ui Select 默认触发器渲染（品牌图标 + 实例名 + 右侧 chevronDown 下拉箭头），不再通过 renderValue 抹掉箭头。
  const selectNode = (
    <Select
      id={id}
      options={options}
      value={value}
      onValueChange={onValueChange}
      width={width}
      size={size}
      allowEmpty
      disabled={disabled || options.length === 0}
      placeholder={placeholder}
      ariaLabel={ariaLabel}
    />
  );

  const pathText = filePath?.trim() || emptyFilePathText;
  const displayPath = filePath?.trim() ? formatPathTailPreview(filePath, 64) : pathText;

  if (layout === "path-middle") {
    // 权限页基线（.permission-instance-field，仅 PermissionsSection 使用）：左侧「会话实例」，右侧组合中路径右对齐紧贴 200px 下拉框。
    // 用户明确要求（A27 / UIP-0263）：对齐 v0.1.3 基线 style.css:3839-3858 与 S-mobile-SETTINGS-007/permissions.png，
    // 桌面端行距 14px、路径 12px/1.4 单行省略；<=760px 手机端纵向排列（标签/路径/选择器相邻间距均 8px）、路径保持 12px 字号并正常折行不截断。
    return (
      <div
        className={cn("flex min-h-[36px] items-center justify-between gap-3.5", "max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2", className)}
      >
        {label ? <span className="shrink-0 whitespace-nowrap text-[1rem] font-normal leading-[1.5] text-fg">{label}</span> : null}
        <div className="flex min-w-0 flex-1 items-center justify-end gap-3 max-[760px]:w-full max-[760px]:flex-none max-[760px]:flex-col max-[760px]:items-start max-[760px]:gap-2">
          {pathText ? (
            <span
              title={filePath?.trim() || pathText}
              className="min-w-0 flex-1 truncate text-right text-[0.85714rem] leading-[1.4] text-fg-secondary select-text max-[760px]:w-full max-[760px]:flex-none max-[760px]:overflow-visible max-[760px]:text-left max-[760px]:whitespace-normal max-[760px]:text-clip max-[760px]:[overflow-wrap:anywhere]"
            >
              {displayPath}
            </span>
          ) : null}
          <div className="shrink-0 max-[760px]:max-w-full">{selectNode}</div>
        </div>
      </div>
    );
  }

  if (layout === "stacked-left") {
    // 自定义指令页基线（.instruction-selectors）：左侧竖排「会话实例」标签 + 200px 下拉框，右侧紧邻左对齐底对齐文件路径。
    // 用户明确要求（A27 / UIP-0264）：标签行高还原基线 normal（12px 下 16px，对齐桌面 702.83px 编辑区高度）；
    // 手机端（<=760px，对齐 style.css:3727-3730 与 S-mobile-SETTINGS-007）整行 items-stretch 且路径改为正常折行不截断。
    return (
      <div className={cn("flex flex-wrap items-end gap-3 max-[760px]:items-stretch", className)}>
        <div className="flex w-[200px] shrink-0 flex-col gap-1.5 max-[760px]:w-full">
          {label ? <span className="text-[0.85714rem] font-normal leading-[normal] text-fg">{label}</span> : null}
          {selectNode}
        </div>
        {pathText ? (
          <span
            title={filePath?.trim() || pathText}
            className="min-w-0 flex-1 truncate pb-1.5 text-left text-[0.85714rem] leading-[1.5] text-fg-secondary select-text max-[760px]:basis-full max-[760px]:overflow-visible max-[760px]:pb-0 max-[760px]:text-[0.78571rem] max-[760px]:whitespace-normal max-[760px]:text-clip max-[760px]:[overflow-wrap:anywhere]"
          >
            {displayPath}
          </span>
        ) : null}
      </div>
    );
  }

  // 默认 inline-right：有左侧标题且无路径时（如会话实例页顶部），标题靠左、实例下拉框严格右对齐；手机端保持紧凑左右同行。
  if (label && !pathText) {
    return (
      <div className={cn("flex min-h-[36px] items-center justify-between gap-4 max-[760px]:flex-wrap max-[760px]:gap-2.5", className)}>
        <span className="shrink-0 whitespace-nowrap text-[1rem] font-normal leading-[1.5] text-fg">{label}</span>
        <div className="flex min-w-0 shrink-0 items-center justify-end max-[760px]:ml-auto max-[760px]:max-w-full">{selectNode}</div>
      </div>
    );
  }

  return (
    <div className={cn("flex flex-wrap items-center justify-between gap-3", "max-[760px]:flex-col max-[760px]:items-stretch max-[760px]:gap-2", className)}>
      <div className="flex shrink-0 items-center gap-2.5">
        {label ? <span className="shrink-0 text-[1rem] font-normal leading-[1.5] text-fg">{label}</span> : null}
        {selectNode}
      </div>
      {pathText ? (
        <div className="flex min-w-0 flex-1 justify-end max-[760px]:justify-start">
          <span
            title={filePath?.trim() || pathText}
            className="min-w-0 truncate text-right text-[0.85714rem] leading-[1.5] text-fg-secondary select-text max-[760px]:text-left"
          >
            {displayPath}
          </span>
        </div>
      ) : null}
    </div>
  );
}
