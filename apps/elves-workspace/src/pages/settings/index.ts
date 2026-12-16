// 统一设置中心模块出口：聚合总装页、全量 12 子页、运行时桥、领域模型、后端适配器与共享 UI 底座。

export { SettingsPage, type SettingsPageProps } from "./SettingsPage";

export { GeneralSection, type GeneralSectionProps } from "./general/GeneralSection";
export { ShortcutsSection, type ShortcutsSectionProps } from "./general/ShortcutsSection";
export { AppearanceSection, type AppearanceSectionProps } from "./appearance/AppearanceSection";
export { InstancesSection, type InstanceApiSubpageHeaderInfo, type InstancesSectionProps } from "./instances/InstancesSection";
export { InstanceApiSubpage, type InstanceApiSubpageHandle, type InstanceApiSubpageProps } from "./instances/InstanceApiSubpage";
export { ConversationNamingSection, type ConversationNamingSectionProps } from "./agents/ConversationNamingSection";
export { PermissionsSection, type PermissionsSectionProps } from "./agents/PermissionsSection";
export { InstructionsSection, type InstructionsSectionProps } from "./agents/InstructionsSection";
export { McpSection, type McpSectionProps } from "./extensions/McpSection";
export { SkillsSection, type SkillsSectionProps } from "./extensions/SkillsSection";
export { HooksSection, type HooksSectionProps } from "./extensions/HooksSection";
export { AndroidNotificationsSection, type AndroidNotificationsSectionProps } from "./android/AndroidNotificationsSection";
export { AndroidDiagnosticsSection, type AndroidDiagnosticsSectionProps } from "./android/AndroidDiagnosticsSection";

export * from "./runtimeBridge";
export * from "./settingsModel";
export * from "./settingsAdapter";

export {
  SettingReadonlyValue,
  SettingRow,
  SettingsCard,
  SettingsPageFooter,
  SettingsSection,
  type SettingReadonlyValueProps,
  type SettingRowProps,
  type SettingsCardProps,
  type SettingsPageFooterProps,
  type SettingsSectionProps,
  type SettingsStatusTone,
} from "./shared/SettingRow";
export { SettingsPromptDialog, type SettingsPromptDialogProps } from "./shared/SettingsPromptDialog";
export {
  InstanceBrandIcon,
  InstanceSelectField,
  type InstanceBrandIconProps,
  type InstanceSelectFieldProps,
  type InstanceSelectItem,
} from "./shared/InstanceSelectField";
