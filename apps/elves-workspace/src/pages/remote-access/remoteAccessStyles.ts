// 远程会话配置页内部共享语义样式类常量（集中定义，避免跨卡片重复声明）。

export const REMOTE_CARD_SURFACE_CLASS =
  "rounded-[var(--radius-popup,12px)] border border-line bg-card p-5 sm:p-6 [--surface-button-bg:var(--button-card-bg,var(--button-bg))] [--surface-button-text:var(--button-card-text,var(--button-text))] [--surface-button-hover:var(--button-card-hover,var(--button-hover))] [--surface-button-active:var(--button-card-active,var(--button-active))]";

export const REMOTE_FIELD_LABEL_CLASS = "text-[13px] font-semibold leading-[1.35] text-fg";
export const REMOTE_FIELD_HINT_CLASS = "m-0 text-[12px] leading-[1.55] text-muted";
export const REMOTE_FIELD_ERROR_CLASS = "m-0 text-[12px] leading-[1.55] text-danger-text";
