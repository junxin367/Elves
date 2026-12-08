// 跨实例统一扩展矩阵（MCP 与 Skills 共用）的纯函数表头与分组模型（零 DOM、零副作用）。
// 用户特定要求：
// - 表头采用方案 B+：≤3 实例且宽桌面时单行带名称，≥4 多实例及窄桌面/手机等窄尺寸下自动只显示图标不显示名称；
// - 方案 B 的顶层环境分组条必须默认常驻（不因无 WSL 而隐藏），确保表头总高恒定 48px 不变；
// - 多实例表头、窄尺寸及 WSL 分组不出现“本机”“Ubuntu”等文字描述，仅以环境图标 + 悬停 Tooltip 区分。

export const MATRIX_ICON_ONLY_THRESHOLD = 4;
// 矩阵卡片可用宽度低于 680px（或视口 <= 960px 窄桌面）时，即便 ≤3 实例也自动切换纯图标表头，
// 避免实例名称列挤压左侧名称列或过早触发横向滚动。
export const MATRIX_NARROW_CONTAINER_PX = 680;

export function isIconOnlyHeader(instances = [], { compact = false } = {}) {
  return Boolean(compact) || (Array.isArray(instances) && instances.length >= MATRIX_ICON_ONLY_THRESHOLD);
}

export function instanceColumnWidth(instance, iconOnly) {
  if (iconOnly) return 58;
  const name = String(instance?.name || "");
  return name.length >= 9 ? 128 : 104;
}

export function distroKey(distribution = "") {
  const lowered = String(distribution || "").toLowerCase();
  if (lowered.includes("ubuntu")) return "ubuntu";
  if (lowered.includes("debian")) return "debian";
  return "wsl";
}

export function distroIconName(distribution = "") {
  const key = distroKey(distribution);
  if (key === "ubuntu") return "ubuntu";
  if (key === "debian") return "debian";
  // 用户要求修复 WSL 环境图标：未命中 Ubuntu/Debian 名称的自定义发行版统一使用清晰的 WSL 企鹅图标，不再回退为终端框。
  return "wsl";
}

// 用户要求 MCP 与 Skills 分组里的 WSL 企鹅图标与 Open in 的原生 WSL 图标统一；
// 仅接受后端返回的安全 PNG data URL（与 open-in.js 口径一致），缺失或非法时回退内置矢量图标。
export function nativePngIconData(value) {
  return typeof value === "string" && value.length <= 200000
    && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

export function groupInstancesByEnv(instances = []) {
  const groups = [];
  for (const inst of instances) {
    const isWsl = Boolean(inst?.isWsl);
    const distro = String(inst?.distribution || "");
    const key = isWsl ? `wsl:${distro || "WSL"}` : "local";
    const last = groups.at(-1);
    if (last && last.key === key) {
      last.items.push(inst);
    } else {
      groups.push({ key, isWsl, distro, items: [inst] });
    }
  }
  return groups;
}

export function instanceDisplayLabel(instance) {
  if (!instance) return "";
  if (instance.label) return String(instance.label);
  return instance.distribution
    ? `${instance.name} · ${instance.distribution}`
    : String(instance.name || instance.id || "");
}

export function enabledCountForItem(item, instances = []) {
  const map = item?.enabled || {};
  return instances.reduce((acc, inst) => acc + (inst?.available && map[inst.id] ? 1 : 0), 0);
}

export function enabledCountForInstance(instance, items = []) {
  if (!instance?.available) return 0;
  return items.reduce((acc, item) => acc + (item?.enabled?.[instance.id] ? 1 : 0), 0);
}
