// 远程会话配置页内部共享语义样式类常量（集中定义，避免跨分区重复声明）。
// 用户要求远程会话保留在 Elves 本机 Harness 主导航：采用 1000px 居中单卡三分区（.remote-access-panel + .remote-access-section），
// 不拆成多张独立圆角卡片，完整继承工作区当前主题色、字体与按钮色。

export const REMOTE_PANEL_SURFACE_CLASS =
  "w-full overflow-hidden rounded-[12px] border border-line bg-card divide-y divide-line [--surface-button-bg:var(--button-card-bg,var(--button-bg))] [--surface-button-text:var(--button-card-text,var(--button-text))] [--surface-button-hover:var(--button-card-hover,var(--button-hover))] [--surface-button-active:var(--button-card-active,var(--button-active))] [--surface-button-outline:var(--button-card-outline,var(--button-outline,transparent))]";

export const REMOTE_SECTION_CLASS = "px-6 py-[22px] max-[760px]:px-4 max-[760px]:py-[18px]";

export const REMOTE_FIELD_LABEL_CLASS = "text-[0.84rem] font-semibold leading-[1.35] text-fg";
export const REMOTE_FIELD_HINT_CLASS = "m-0 text-[0.76rem] leading-[1.55] text-muted";
export const REMOTE_FIELD_ERROR_CLASS = "m-0 text-[0.76rem] leading-[1.55] text-danger";

// 用户要求：FRP 第一行 PC 端按「服务器地址 / Token / 服务端口(100px) / 公网映射端口(100px)」4 列排布；
// 2 个端口输入框默认宽度由 80px 增至 100px（各 +20px），另外 2 个输入框（服务器地址与 Token）通过 1fr 自动各减少 20px，
// 并将最小列宽同步从 180px 降至 160px（总最小宽度保持 160×2 + 100×2 + 12×3 = 556px，与原方案一致）；<=900px 窄屏沿用 2 列网格。
// PrimaryTunnelCard.tsx 与 RemoteAccessSkeleton.tsx 共用此常量，确保骨架屏与真实表单列宽一致。
export const REMOTE_FRP_PRIMARY_ROW_CLASS = "grid grid-cols-[minmax(160px,1fr)_minmax(160px,1fr)_100px_100px] gap-x-3 gap-y-3.5 max-[900px]:grid-cols-2";
