// 远程会话配置页内部共享语义样式类常量（集中定义，避免跨分区重复声明）。
// 用户要求远程会话保留在 Elves 本机 Harness 主导航：采用 1000px 居中单卡三分区（.remote-access-panel + .remote-access-section），
// 不拆成多张独立圆角卡片，完整继承工作区当前主题色、字体与按钮色。

export const REMOTE_PANEL_SURFACE_CLASS =
  "w-full overflow-hidden rounded-[12px] border border-line bg-card divide-y divide-line [--surface-button-bg:var(--button-card-bg,var(--button-bg))] [--surface-button-text:var(--button-card-text,var(--button-text))] [--surface-button-hover:var(--button-card-hover,var(--button-hover))] [--surface-button-active:var(--button-card-active,var(--button-active))] [--surface-button-outline:var(--button-card-outline,var(--button-outline,transparent))]";

export const REMOTE_SECTION_CLASS = "px-6 py-[22px] max-[760px]:px-4 max-[760px]:py-[18px]";

export const REMOTE_FIELD_LABEL_CLASS = "text-[0.84rem] font-semibold leading-[1.35] text-fg";
export const REMOTE_FIELD_HINT_CLASS = "m-0 text-[0.76rem] leading-[1.55] text-muted";
export const REMOTE_FIELD_ERROR_CLASS = "m-0 text-[0.76rem] leading-[1.55] text-danger";
