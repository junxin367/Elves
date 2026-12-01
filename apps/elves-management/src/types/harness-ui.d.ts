// Harness 公共 UI 模块（assets/harness/ui/*）与共享样式虚拟模块的 TypeScript 类型声明。

declare module "virtual:harness-ui-components.css" {}

declare module "@harness-ui/button.js" {
  export type HarnessButtonVariant =
    | "secondary"
    | "primary"
    | "text"
    | "danger"
    | "danger-soft"
    | "accent";
  export type HarnessButtonSize = "sm" | "md" | "lg";

  export const BUTTON_HEIGHTS: Readonly<Record<HarnessButtonSize, number>>;
  export const BUTTON_MIN_WIDTHS: Readonly<Record<HarnessButtonSize, number>>;
  export const BUTTON_SIZES: readonly HarnessButtonSize[];
  export const BUTTON_VARIANTS: readonly HarnessButtonVariant[];

  export interface ApplyButtonOptions {
    variant?: HarnessButtonVariant;
    size?: HarnessButtonSize;
    compact?: boolean;
    type?: HTMLButtonElement["type"] | "";
    className?: string;
  }

  export interface CreateButtonOptions extends ApplyButtonOptions {
    label?: string;
    ariaLabel?: string;
    accessibleLabel?: string;
    title?: string | false;
    icon?: string | HTMLElement | SVGElement | null;
    iconPosition?: "start" | "end";
    loading?: boolean;
    supportLoading?: boolean;
    busyLabel?: string;
    disabled?: boolean;
    id?: string;
    labelClassName?: string;
    onClick?: ((event: MouseEvent) => void) | null;
  }

  export function applyButton(node: HTMLButtonElement | null, options?: ApplyButtonOptions): HTMLButtonElement | null;
  export function createButton(options?: CreateButtonOptions): HTMLButtonElement;
  export function setButtonLabel(node: HTMLButtonElement | null, label: string): void;
  export function setButtonLoading(
    node: HTMLButtonElement | null,
    loading: boolean,
    options?: { busyLabel?: string; disabled?: boolean | null },
  ): void;
}

declare module "@harness-ui/input.js" {
  export type HarnessInputSize = "sm" | "md" | "lg";

  export const INPUT_HEIGHTS: Readonly<Record<HarnessInputSize, number>>;
  export const INPUT_WIDTHS: readonly number[];
  export const INPUT_SIZES: readonly HarnessInputSize[];

  export interface ApplyTextInputOptions {
    size?: HarnessInputSize;
    width?: number | string | null;
    compact?: boolean;
    className?: string;
  }

  export interface ApplyUnitInputOptions extends ApplyTextInputOptions {
    inputClassName?: string;
    unitClassName?: string;
  }

  export interface ApplyActionInputOptions extends ApplyTextInputOptions {
    inputClassName?: string;
  }

  export interface ApplySearchInputOptions extends ApplyActionInputOptions {
    clearLabel?: string;
    clearOnEscape?: boolean;
    clearClassName?: string;
    onInput?: ((value: string, event: Event) => void) | null;
    onClear?: ((input: HTMLInputElement) => void) | null;
  }

  export interface SearchInputHandle {
    wrap: HTMLElement;
    input: HTMLInputElement | null;
    clearButton: HTMLButtonElement;
    sync: () => void;
    clear: (options?: { focus?: boolean }) => void;
    dispose: () => void;
  }

  export function applyTextInput(
    input: HTMLInputElement | null,
    options?: ApplyTextInputOptions,
  ): HTMLInputElement | null;
  export function createTextInput(
    options?: ApplyTextInputOptions & {
      id?: string;
      name?: string;
      type?: string;
      ariaLabel?: string;
      ariaDescribedBy?: string;
      value?: string | number;
      placeholder?: string;
      disabled?: boolean;
      readOnly?: boolean;
      required?: boolean;
      autocomplete?: string;
      spellcheck?: boolean | null;
      minLength?: number | string | null;
      maxLength?: number | string | null;
      min?: number | string | null;
      max?: number | string | null;
      step?: number | string | null;
      inputMode?: string;
    },
  ): HTMLInputElement;
  export function applyUnitInput(
    wrap: HTMLElement | null,
    options?: ApplyUnitInputOptions,
  ): { wrap: HTMLElement; input: HTMLInputElement | null; suffix: HTMLElement | null } | null;
  export function createUnitInput(
    options?: ApplyUnitInputOptions & {
      input?: HTMLInputElement | null;
      id?: string;
      ariaLabel?: string;
      ariaDescribedBy?: string;
      min?: number | string | null;
      max?: number | string | null;
      step?: number | string | null;
      value?: number | string | null;
      placeholder?: string;
      unit?: string;
      disabled?: boolean;
      inputMode?: string;
    },
  ): { wrap: HTMLElement; input: HTMLInputElement; suffix: HTMLElement };
  export function applyActionInput(
    wrap: HTMLElement | null,
    options?: ApplyActionInputOptions,
  ): { wrap: HTMLElement; input: HTMLInputElement | null } | null;
  export function createActionInput(
    options?: ApplyActionInputOptions & {
      input?: HTMLInputElement | null;
      id?: string;
      name?: string;
      type?: string;
      ariaLabel?: string;
      ariaDescribedBy?: string;
      value?: string | number;
      placeholder?: string;
      disabled?: boolean;
      readOnly?: boolean;
      required?: boolean;
      autocomplete?: string;
      spellcheck?: boolean | null;
      minLength?: number | string | null;
      maxLength?: number | string | null;
      inputMode?: string;
      actions?: HTMLElement | HTMLElement[];
      actionsClassName?: string;
    },
  ): { wrap: HTMLElement; input: HTMLInputElement; actionsWrap: HTMLElement | null };
  export function applySearchInput(
    wrap: HTMLElement | null,
    options?: ApplySearchInputOptions,
  ): SearchInputHandle | null;
  export function createSearchInput(
    options?: ApplySearchInputOptions & {
      input?: HTMLInputElement | null;
      id?: string;
      name?: string;
      value?: string;
      placeholder?: string;
      ariaLabel?: string;
      ariaDescribedBy?: string;
      disabled?: boolean;
      leadingIcon?: boolean;
    },
  ): SearchInputHandle;
}

declare module "@harness-ui/select.js" {
  export interface HarnessSelectOption {
    value: string;
    label: string;
    description?: string;
    descriptionPlacement?: "below" | "inline";
    searchText?: string;
    icon?: string;
    disabled?: boolean;
    danger?: boolean;
    footer?: boolean;
    separatorBefore?: boolean;
  }

  export interface HarnessSelectTrigger extends HTMLButtonElement {
    value: string;
    selectOptions: HarnessSelectOption[];
    selectAllowEmpty?: boolean;
    searchMode?: "off" | "auto" | "on";
    selectSearchLabel?: string;
    selectSearchPlaceholder?: string;
    selectFocusSearch?: () => boolean;
    popupWidth?: number;
    popupMaxWidth?: number;
    popupAutoWidth?: boolean;
    popupMaxHeight?: number;
    popupClassName?: string;
    popupLabel?: string;
    popupEmptyText?: string;
    popupDirection?: "up" | "down";
    renderSelectValue?: ((selected: HarnessSelectOption | null) => Node[] | null) | null;
  }

  export function selectControl(
    id: string,
    label: string,
    options: HarnessSelectOption[],
    value: string,
    className?: string,
    renderValue?: ((selected: HarnessSelectOption | null) => Node[] | null) | null,
  ): HarnessSelectTrigger;
  export function setSelectValue(node: HarnessSelectTrigger, value: string): void;
  export function setSelectOptions(
    node: HarnessSelectTrigger,
    options: HarnessSelectOption[],
    value?: string,
  ): void;
  export function commitSelectValue(node: HarnessSelectTrigger, value: string): boolean;
}

declare module "@harness-ui/popup.js" {
  export interface ActiveHarnessPopup {
    node: HTMLElement;
    trigger: HTMLElement;
  }

  export const activePopup: ActiveHarnessPopup | null;
  export function openPopup(trigger: HTMLElement, options?: Record<string, unknown>): void;
  export function togglePopup(trigger: HTMLElement): void;
  export function closePopup(restoreFocus?: boolean): void;
  export function renderPopup(): void;
  export function fitPopup(): void;
  export function registerAppMenuCloser(close: () => void): void;
}

declare module "@harness-ui/menu-parts.js" {
  export const MODEL_MENU_MIN_WIDTH: number;
  export const MODEL_MENU_MAX_WIDTH: number;
  export function configureModelMenuWidth<T extends HTMLElement>(trigger: T): T;
  export function shouldShowMenuSearch(
    mode?: "off" | "auto" | "on",
    candidateCount?: number,
    wasVisible?: boolean,
  ): boolean;
}

declare module "@harness-ui/datetime.js" {
  export type HarnessDateTimeSize = "sm" | "md" | "lg";
  export type HarnessDateTimeMode = "datetime" | "date" | "date-range";
  export type HarnessDateTimeTriggerMode = "icon" | "trigger";

  export interface HarnessDateTimePreset {
    label: string;
    value?: number | string | Date | null;
    start?: number | string | Date | null;
    end?: number | string | Date | null;
    resolve?: () => number | string | Date | { start?: number | string | Date | null; end?: number | string | Date | null } | null;
  }

  export interface HarnessDateTimeTrigger extends HTMLElement {
    value: string;
    valueMs: number;
    startMs: number | null;
    endMs: number | null;
    disabled: boolean;
    min: string;
    max: string;
    readonly triggerMode: HarnessDateTimeTriggerMode;
    readonly inputElement: HTMLInputElement | null;
    readonly iconButton: HTMLButtonElement | null;
  }

  export interface ActiveHarnessDateTimePicker {
    node: HTMLElement;
    trigger: HarnessDateTimeTrigger;
    sync: () => void;
  }

  export const DATETIME_HEIGHTS: Readonly<Record<HarnessDateTimeSize, number>>;
  export const DATETIME_SIZES: readonly HarnessDateTimeSize[];
  export const DATETIME_MODES: readonly HarnessDateTimeMode[];
  export const DATETIME_TRIGGER_MODES: readonly HarnessDateTimeTriggerMode[];
  export const activeDateTimePicker: ActiveHarnessDateTimePicker | null;

  export function createDateTimePicker(options?: {
    id?: string;
    label?: string;
    ariaLabel?: string;
    accessibleLabel?: string;
    title?: string | false;
    mode?: HarnessDateTimeMode;
    triggerMode?: HarnessDateTimeTriggerMode;
    size?: HarnessDateTimeSize;
    compact?: boolean;
    value?: string | number | Date | null;
    startValue?: string | number | Date | null;
    endValue?: string | number | Date | null;
    min?: string | number | Date | null;
    max?: string | number | Date | null;
    placeholder?: string;
    presets?: HarnessDateTimePreset[];
    disabled?: boolean;
    invalid?: boolean;
    className?: string;
    onChange?: ((value: string, valueMs: number, trigger: HarnessDateTimeTrigger) => void) | null;
    onRangeChange?: ((startMs: number | null, endMs: number | null, trigger: HarnessDateTimeTrigger) => void) | null;
  }): HarnessDateTimeTrigger;

  export function setDateTimeValue(node: HarnessDateTimeTrigger, value: string | number | Date | null): HarnessDateTimeTrigger;
  export function setDateTimeRange(
    node: HarnessDateTimeTrigger,
    range?: { start?: string | number | Date | null; end?: string | number | Date | null },
  ): HarnessDateTimeTrigger;
  export function setDateTimeBounds(
    node: HarnessDateTimeTrigger,
    bounds?: { min?: string | number | Date | null; max?: string | number | Date | null },
  ): HarnessDateTimeTrigger;
  export function setDateTimeInvalid(node: HarnessDateTimeTrigger, invalid: boolean): HarnessDateTimeTrigger;
  export function setDateTimePresets(node: HarnessDateTimeTrigger, presets?: HarnessDateTimePreset[]): HarnessDateTimeTrigger;
  export function openDateTimePicker(trigger: HarnessDateTimeTrigger): HTMLElement | null;
  export function closeDateTimePicker(options?: { restoreFocus?: boolean; revert?: boolean }): void;
  export function fitDateTimePicker(): void;
  export function isDateTimeOwnedPopup(popup?: unknown): boolean;
}

declare module "@harness-ui/dialog.js" {
  export function confirmAction(
    title: string,
    message: string,
    action: string,
    danger?: boolean,
    className?: string,
  ): Promise<boolean>;
}

declare module "@harness-ui/notice.js" {
  export function notice(message: string, error?: boolean, owner?: (() => boolean) | null): void;
  export function syncNoticeOwner(): void;
}

declare module "@harness-ui/icons.js" {
  export function icon(name: string): HTMLSpanElement;
}
