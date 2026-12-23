import { Button, cn } from "@elves/ui";
import { useEffect, useMemo, useState } from "react";
import {
  type SendShortcutMode,
  type ShortcutEntryItem,
  buildEditorShortcutEntries,
  buildSideSessionShortcutEntries,
  isMacShortcutPlatform,
  normalizeSendShortcut,
} from "../model/sharedSettingsModel";
import type { SettingsRuntimeBridge } from "../runtimeBridge";
import { SettingRow, SettingsCard, SettingsSection } from "../shared/SettingRow";

export interface ShortcutsSectionProps {
  /** 运行时宿主桥接：未显式传入 sendShortcut 时自动订阅共享设置实时联动发送/换行键位 */
  bridge?: SettingsRuntimeBridge;
  /** 可选受控发送快捷键；传入时优先使用该值 */
  sendShortcut?: SendShortcutMode;
  /** 点击右上角「修改发送快捷键」按钮回调：切回常规页并聚焦发送快捷键分段器 */
  onJumpToSendShortcut?: () => void;
  /** 平台覆写（用于测试与跨平台预览确定性展示 ⌘ 或 Ctrl） */
  isMacPlatform?: boolean;
  className?: string;
}

function renderShortcutCard(entries: readonly ShortcutEntryItem[]) {
  return (
    <SettingsCard>
      {entries.map(entry => (
        <div key={entry.id} data-shortcut-row={entry.dynamicKind} className="border-b border-line last:border-b-0">
          <SettingRow
            title={entry.label}
            stackOnNarrow={false}
            className="border-b-0"
            control={
              <kbd className="inline-flex items-center rounded-[6px] border border-line bg-side px-2 py-[3px] font-sans text-[0.85714rem] leading-[1.4] whitespace-nowrap text-fg select-none">
                {entry.keys}
              </kbd>
            }
          />
        </div>
      ))}
    </SettingsCard>
  );
}

/**
 * 设置子页：个人 → 快捷键。
 * - 页头右上角提供「修改发送快捷键」直达按钮；
 * - 用户要求只显示快捷键，且发送/换行两行随「常规 → 会话发送 → 发送快捷键」共享设置实时联动；
 *   按作用域分为「会话编辑区」与「侧边会话」两组，逐项对应已有按键处理（含 PC 端 Ctrl + Alt + S / ⌘ + Option + S 新建侧边会话），不增加未实现的全局快捷键。
 */
export function ShortcutsSection({ bridge, sendShortcut: controlledShortcut, onJumpToSendShortcut, isMacPlatform, className }: ShortcutsSectionProps) {
  const isMac = isMacPlatform ?? isMacShortcutPlatform();

  const [bridgeShortcut, setBridgeShortcut] = useState<SendShortcutMode>(() =>
    normalizeSendShortcut(bridge?.sharedSettings.getSnapshot().settings.sendShortcut),
  );

  useEffect(() => {
    if (!bridge || controlledShortcut !== undefined) return;
    const readLatest = () => {
      setBridgeShortcut(normalizeSendShortcut(bridge.sharedSettings.getSnapshot().settings.sendShortcut));
    };
    readLatest();
    return bridge.sharedSettings.subscribe(readLatest);
  }, [bridge, controlledShortcut]);

  const effectiveShortcut = controlledShortcut !== undefined ? normalizeSendShortcut(controlledShortcut) : bridgeShortcut;
  const editorEntries = useMemo(() => buildEditorShortcutEntries(effectiveShortcut, { isMac }), [effectiveShortcut, isMac]);
  const sideSessionEntries = useMemo(() => buildSideSessionShortcutEntries({ isMac }), [isMac]);

  return (
    <div data-testid="settings-section-shortcuts" className={cn("flex flex-col", className)}>
      <header className="mb-9 flex flex-wrap items-center justify-between gap-2 max-[760px]:mb-8">
        <h2 className="m-0 text-[1.65rem] font-semibold leading-[1.35] text-fg max-[760px]:text-[1.4rem]">快捷键</h2>
        <Button id="appearance-shortcuts-edit-send" variant="secondary" size="md" disabled={!onJumpToSendShortcut} onClick={() => onJumpToSendShortcut?.()}>
          修改发送快捷键
        </Button>
      </header>

      <div className="flex flex-col gap-[30px] max-[760px]:gap-6">
        <SettingsSection id="appearance-shortcuts-editor-section" title="会话编辑区">
          {renderShortcutCard(editorEntries)}
        </SettingsSection>

        <SettingsSection id="appearance-shortcuts-side-section" title="侧边会话">
          {renderShortcutCard(sideSessionEntries)}
        </SettingsSection>
      </div>

      {/* 对齐 6072e9be6 features.css:1094,1185：快捷键卡片下方说明提示与卡片保持 24px 间距、1.6 行高 */}
      <p className="mt-6 mb-0 px-0.5 text-[0.85714rem] leading-[1.6] text-muted">
        编辑快捷键在输入框获得焦点时生效；命令菜单中的 Enter / Tab 用于选择当前项。新建侧边会话在 PC 端已选中有效主会话、在线可写且服务支持侧边会话时生效。
      </p>
    </div>
  );
}
