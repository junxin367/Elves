import { cn } from "@elves/ui";
import { HiddenCurrentModelOption } from "./ComposerToolbarMenusParts";
import type { NormalizedComposerModelEntry } from "./composerViewModel";

export function ModelOptionsGroupList({
  showHiddenCurrent,
  activeEntry,
  selectedModelId,
  activeEntryHidden,
  modelsHaveBelowDescription,
  filteredModels,
  emptyMessage,
  effortOptionsLength,
  onSelectModel,
}: {
  readonly showHiddenCurrent: boolean;
  readonly activeEntry: NormalizedComposerModelEntry | null;
  readonly selectedModelId: string;
  readonly activeEntryHidden: boolean;
  readonly modelsHaveBelowDescription: boolean;
  readonly filteredModels: readonly NormalizedComposerModelEntry[];
  readonly emptyMessage: string;
  readonly effortOptionsLength: number;
  readonly onSelectModel: (entry: NormalizedComposerModelEntry) => void;
}) {
  return (
    /* 按 v0.1.3 基线还原（UIP-0205）：1px 分隔线归属 .model-options 底部（高 197px），使 .effort-options 精确为 164px（5 档×32px+4px）且弹层总高 371px。 */
    <div
      data-role="model-options-group"
      role="group"
      aria-label="模型"
      className={cn(
        "model-options flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain",
        effortOptionsLength > 0 && "border-b border-menu-divider pb-[var(--menu-padding,4px)]",
      )}
    >
      {showHiddenCurrent ? (
        <HiddenCurrentModelOption
          activeEntry={activeEntry}
          selectedModelId={selectedModelId}
          activeEntryHidden={activeEntryHidden}
          modelsHaveBelowDescription={modelsHaveBelowDescription}
        />
      ) : null}
      {filteredModels.length === 0 && !showHiddenCurrent ? (
        <div className="menu-empty px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">
          {emptyMessage}
        </div>
      ) : (
        filteredModels.map(entry => {
          const selected = activeEntry ? entry.id === activeEntry.id : entry.id === selectedModelId;
          const hasSeparateId = Boolean(entry.raw.displayName && entry.raw.displayName.trim() && entry.raw.displayName.trim() !== entry.id);
          return (
            <button
              key={entry.id}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              aria-label={entry.displayName}
              onClick={() => onSelectModel(entry)}
              className={cn(
                "elves-focus-ring flex w-full shrink-0 cursor-pointer items-center justify-between gap-[var(--menu-item-gap,8px)] rounded-[var(--radius-control,8px)] border-0 bg-transparent px-[var(--menu-item-padding-inline,10px)] py-[var(--menu-item-padding-block,5px)] text-left text-[length:var(--menu-font-size,13px)] leading-[1.4] text-fg select-none hover:bg-hover",
                modelsHaveBelowDescription ? "min-h-[var(--menu-item-described-height,52px)]" : "min-h-[var(--menu-item-height,32px)]",
              )}
            >
              <span className="model-option-label flex min-w-0 flex-1 flex-col gap-[var(--menu-label-gap,4px)]">
                <span className="menu-item-name truncate">{entry.displayName}</span>
                {hasSeparateId ? (
                  <span className="menu-description truncate text-[length:var(--menu-description-font-size,11px)] leading-[1.5] text-muted">{entry.id}</span>
                ) : modelsHaveBelowDescription ? (
                  /* 用户要求：模型菜单没有第二行消息时，模型名称仍停留在第一行位置、第二行空出（按说明字号 1.5em 精确占位且不污染文本内容）。 */
                  <span
                    aria-hidden="true"
                    data-slot="menu-description-spacer"
                    className="menu-description block h-[1.5em] max-w-full min-w-0 text-[length:var(--menu-description-font-size,11px)] leading-[1.5]"
                  />
                ) : null}
              </span>
              <span aria-hidden="true" className="choice-check menu-check inline-flex h-[1em] w-[1em] shrink-0 items-center justify-center">
                {selected ? "✓" : ""}
              </span>
            </button>
          );
        })
      )}
    </div>
  );
}
