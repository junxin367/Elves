import { Icon, type IconName, type SelectOption } from "@elves/ui";
import { type ComposerPermissionControlStateInput, resolveComposerPermissionControlState } from "../../protocol/composer/composer-rules";
import { isElevatedPermissionMode, normalizeDisplayPermissionMode, resolvePermissionMenuDefinitions } from "./composerViewModel";
import type { ConversationBackend, PermissionModeOption } from "./conversationModel";

export interface ComposerPermissionSelectProps
  extends Partial<Omit<ComposerPermissionControlStateInput, "backend" | "buttonLabel" | "effectiveLabel" | "supportedCount">> {
  readonly backend: ConversationBackend;
  readonly isSidePane?: boolean;
  readonly visible?: boolean;
  readonly permissionMode: string;
  readonly supportedModes?: readonly string[] | null;
  readonly pendingMode?: string | null;
  readonly effectiveMode?: string | null;
  readonly pendingReason?: string | null;
  readonly catalogError?: string | null;
  readonly allowBypass?: boolean;
  readonly disabled?: boolean;
  readonly onPermissionModeChange?: (mode: string) => void;
  readonly onOpenIntent?: () => void;
}

export function resolvePermissionIconName(opt: PermissionModeOption): IconName {
  if (opt.icon) return opt.icon as IconName;
  return opt.elevated ? "permissionFull" : "permissionAsk";
}

export interface DerivedComposerPermissionView {
  readonly filteredDefinitions: readonly PermissionModeOption[];
  readonly options: SelectOption<string>[];
  readonly displayMode: string;
  readonly selectedDef: PermissionModeOption | null;
  readonly elevatedActive: boolean;
  readonly isCodex: boolean;
  readonly buttonLabel: string;
  readonly showPendingNote: boolean;
  readonly noteText: string | undefined;
  readonly triggerTitle: string;
}

/** 推导权限选择器候选项、待生效说明与提示文案（LP-0171 / LP-0504 统一委托 resolveComposerPermissionControlState 单一真源）。 */
export function deriveComposerPermissionView(props: ComposerPermissionSelectProps): DerivedComposerPermissionView {
  const { backend, permissionMode, supportedModes = null, effectiveMode = null, allowBypass = true } = props;
  // 按 6072e9be6 恢复（LP-0171）：旧位置 assets/harness/features/composer/permissions.js:144,158；
  // Claude 权限目录读取失败或返回空列表（supportedModes 为 []）时必须保持空候选，不得回退展示全部 5 项默认模式。
  const filteredDefinitions: readonly PermissionModeOption[] =
    backend === "claude" && Array.isArray(supportedModes) && supportedModes.length === 0
      ? []
      : resolvePermissionMenuDefinitions(backend, allowBypass, supportedModes);

  const options: SelectOption<string>[] = filteredDefinitions.map(opt => {
    const iconName = resolvePermissionIconName(opt);
    const elevated = Boolean(opt.elevated);
    return {
      value: opt.value,
      label: opt.label,
      description: opt.description,
      // 对齐 6072e9be6 conversation.css:384：提权选项（full-access / bypassPermissions）图标与主文字同步着色 --permission-elevated-color，菜单图标 1em。
      icon: <Icon name={iconName} size="1em" className={elevated ? "text-[color:var(--permission-elevated-color)]" : undefined} />,
      labelClassName: elevated ? "text-[color:var(--permission-elevated-color)]" : undefined,
    };
  });

  const displayMode = normalizeDisplayPermissionMode(backend, permissionMode, filteredDefinitions);
  const selectedDef = filteredDefinitions.find(opt => opt.value === displayMode) ?? null;
  const elevatedActive = isElevatedPermissionMode(backend, displayMode);
  const isCodex = backend === "codex";
  const isCodexDefaultsLoading = isCodex && props.nativeDefaultsLoading === true && !permissionMode;
  const buttonLabel = isCodexDefaultsLoading ? "权限" : selectedDef?.shortLabel || selectedDef?.label || "权限";
  // 按 6072e9be6 恢复（LP-0504）：旧位置 assets/harness/features/composer/permissions.js:176-233；
  // 删除本地旧 resolvePermissionMenuNote 与简化 4 分支 triggerTitle，统一委托 resolveComposerPermissionControlState 单一真源。
  const matchEffective = (opt: PermissionModeOption) => opt.value === effectiveMode || (effectiveMode === "manual" && opt.value === "default");
  const effectiveDef = effectiveMode
    ? (filteredDefinitions.find(matchEffective) ?? resolvePermissionMenuDefinitions(backend, true, null).find(matchEffective))
    : null;
  const effectiveLabel = effectiveMode ? effectiveDef?.shortLabel || effectiveDef?.label || effectiveMode : "";
  const controlState = resolveComposerPermissionControlState({
    ...props,
    permissionMode: isCodexDefaultsLoading ? "" : displayMode,
    buttonLabel,
    effectiveLabel,
    supportedCount: filteredDefinitions.length,
  });
  const defaultNote =
    backend === "codex"
      ? undefined
      : backend === "antigravity"
        ? "通过官方 ACP 协议切换权限；无限制模式采用官方免确认参数"
        : "“绕过权限”仅在该实例 CLI 支持且已允许时显示";
  const showPendingNote = controlState.showPendingNote;
  const noteText = showPendingNote ? controlState.pendingDescription : defaultNote;
  const triggerTitle = controlState.triggerTitle;

  return {
    filteredDefinitions,
    options,
    displayMode,
    selectedDef,
    elevatedActive,
    isCodex,
    buttonLabel,
    showPendingNote,
    noteText,
    triggerTitle,
  };
}
