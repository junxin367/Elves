// 用户指定双主题无底板品牌源：elves-logo.svg（深色主版，蝶翼折光琉璃，光学居中 X +30px）与 elves-logo-light.svg（浅色配对）。
// Windows 桌面端（主程序与代理管理器）、网页与桌面界面直接使用无底板满幅图形；
// Android 自适应图标与 PWA / Apple touch 采用用户选定的「暗色 2 · 炭石墨灰金属底（#32394A → #222734 → #171A24）」+ 提亮悬浮前景；
// Android 自适应前景缩放至 54% 严格落入 66dp 安全圆，浅色登录页使用浅色无底板版。
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(resolve(root, "apps/elves-management/package.json"));
const { Resvg } = require("@resvg/resvg-js");
const darkSource = resolve(root, "assets/harness/icons/elves-logo.svg");
const lightSource = resolve(root, "assets/harness/icons/elves-logo-light.svg");
const darkSvg = await readFile(darkSource, "utf8");
const lightSvg = await readFile(lightSource, "utf8");

for (const [label, value] of [
  ["elves-logo.svg", darkSvg],
  ["elves-logo-light.svg", lightSvg],
]) {
  if (!/viewBox="0 0 1024 1024"/.test(value) || /<(?:script|image|foreignObject)\b/i.test(value)) {
    throw new Error(`${label} 必须是 1024 方形矢量图，不能包含脚本、外部图片或嵌入页面。`);
  }
}

async function save(path, bytes) {
  const target = resolve(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

function png(value, size) {
  return new Resvg(value, {
    fitTo: { mode: "width", value: size },
    font: { loadSystemFonts: false },
  })
    .render()
    .asPng();
}

function innerSvg(svgText) {
  return svgText.replace(/^[\s\S]*?<svg\b[^>]*>/, "").replace(/<\/svg>\s*$/, "");
}

function sourceTag(svgText, tag, attribute) {
  const matches = [...svgText.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "g"))].map(match => match[0]).filter(value => value.includes(attribute));
  if (matches.length !== 1) throw new Error(`品牌单色图缺少唯一形状：${attribute}`);
  return matches[0];
}

function cleanMonoShape(tag, fillOpacity) {
  return tag
    .replace(/\s*fill="[^"]*"/g, "")
    .replace(/\s*fill-opacity="[^"]*"/g, "")
    .replace(/\s*stroke="[^"]*"/g, "")
    .replace(/\s*stroke-opacity="[^"]*"/g, "")
    .replace(/\s*stroke-width="[^"]*"/g, "")
    .replace(/\s*\/>$/, ` fill="white"${fillOpacity ? ` fill-opacity="${fillOpacity}"` : ""}/>`);
}

function monochrome(svgText) {
  // 蝶翼折光琉璃单色剪影：下翼降不透明度保留叠翼层次，中枢羽刃与上翼保持纯白实心。
  const lower = cleanMonoShape(sourceTag(svgText, "path", 'id="mark-lower"'), "0.68");
  const mid = cleanMonoShape(sourceTag(svgText, "path", 'id="mark-mid"'));
  const upper = cleanMonoShape(sourceTag(svgText, "path", 'id="mark-upper"'));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    ${lower}${mid}${upper}</svg>`;
}

function centeredScale(value, scale) {
  const offset = +(512 * (1 - scale)).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <g transform="translate(${offset} ${offset}) scale(${scale})">${innerSvg(value)}</g></svg>`;
}

function pathData(svgText, id) {
  const tag = sourceTag(svgText, "path", `id="${id}"`);
  const match = tag.match(/\bd="([^"]+)"/);
  if (!match) throw new Error(`品牌路径缺少 d 属性：${id}`);
  return match[1];
}

function graphiteForeground(svgText) {
  // 用户选定「暗色 2 · 炭石墨灰金属底」前景：复用 elves-logo.svg 光学居中几何坐标，
  // 提亮下翼暗端（#312E81 → #6366F1）并加强折光白边与微悬浮投影，确保暗色金属底上对比度清晰。
  const lower = pathData(svgText, "mark-lower");
  const mid = pathData(svgText, "mark-mid");
  const core = pathData(svgText, "mark-core");
  const upper = pathData(svgText, "mark-upper");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs>
      <linearGradient id="gp-lower" x1="0.05" y1="0.94" x2="0.94" y2="0.12"><stop offset="0%" stop-color="#F0ABFC"/><stop offset="42%" stop-color="#A855F7"/><stop offset="100%" stop-color="#6366F1"/></linearGradient>
      <linearGradient id="gp-mid" x1="0" y1="0.5" x2="1" y2="0.5"><stop offset="0%" stop-color="#2DD4BF"/><stop offset="55%" stop-color="#38BDF8"/><stop offset="100%" stop-color="#93C5FD"/></linearGradient>
      <linearGradient id="gp-core" x1="0" y1="0.5" x2="1" y2="0.5"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.38"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.55"/></linearGradient>
      <linearGradient id="gp-upper" x1="0.04" y1="0.06" x2="0.94" y2="0.94"><stop offset="0%" stop-color="#34D399"/><stop offset="44%" stop-color="#22D3EE"/><stop offset="100%" stop-color="#3B82F6"/></linearGradient>
    </defs>
    <g transform="translate(0 20)" opacity="0.34">
      <path d="${lower}" fill="#000000"/>
      <path d="${mid}" fill="#000000"/>
      <path d="${upper}" fill="#000000"/>
    </g>
    <path d="${lower}" fill="url(#gp-lower)" fill-opacity="0.95" stroke="#F5D0FE" stroke-opacity="0.45" stroke-width="9"/>
    <path d="${mid}" fill="url(#gp-mid)" fill-opacity="0.96" stroke="#CCFBF1" stroke-opacity="0.58" stroke-width="8"/>
    <path d="${core}" fill="url(#gp-core)"/>
    <path d="${upper}" fill="url(#gp-upper)" fill-opacity="0.84" stroke="#E0F2FE" stroke-opacity="0.72" stroke-width="9"/>
  </svg>`;
}

function adaptive(value) {
  // 无底板主图形占 1024 画布约 86%（最远角距中心约 552px）；缩放到 54% 后最大半径约 298px，
  // 严格落在 Android 108dp 自适应图标 66dp 安全圆（半径 313px）内且保持光学居中，外围由 elves_launcher_background 炭石墨灰底补齐。
  return centeredScale(value, 0.54);
}

function withGraphitePlate(value, { rx = 224, scale = 0.7 } = {}) {
  // PWA 与 iOS Apple Touch Icon（iOS 不透明全铺由系统裁圆角）同步使用「暗色 2 · 炭石墨灰金属底」，与 Android 桌面图标视觉统一。
  const offset = +(512 * (1 - scale)).toFixed(2);
  const border =
    rx > 0
      ? `<rect x="14" y="14" width="996" height="996" rx="${Math.max(0, rx - 12)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.1" stroke-width="4"/>`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs>
      <linearGradient id="plate-bg" x1="0.1" y1="0" x2="0.9" y2="1"><stop offset="0%" stop-color="#32394A"/><stop offset="52%" stop-color="#222734"/><stop offset="100%" stop-color="#171A24"/></linearGradient>
      <radialGradient id="plate-sheen" cx="30%" cy="15%" r="68%"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.09"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>
    </defs>
    <rect x="0" y="0" width="1024" height="1024" rx="${rx}" fill="url(#plate-bg)"/>
    <rect x="0" y="0" width="1024" height="1024" rx="${rx}" fill="url(#plate-sheen)"/>
    ${border}
    <g transform="translate(${offset} ${offset}) scale(${scale})">${innerSvg(value)}</g>
  </svg>`;
}

function ico(svgText) {
  // Windows 窗口、托盘、任务栏与安装程序共享同一无底板满幅 ICO，包含小图标及高 DPI 尺寸，不能仅封装单张 256px 图片。
  const sizes = [16, 20, 24, 32, 48, 64, 128, 256];
  const frames = sizes.map(size => png(svgText, size));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  for (let index = 0; index < sizes.length; index += 1) {
    const entry = 6 + index * 16;
    header[entry] = header[entry + 1] = sizes[index] === 256 ? 0 : sizes[index];
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(frames[index].length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += frames[index].length;
  }
  return Buffer.concat([header, ...frames]);
}

function debugVariant(svgText) {
  // 用户要求（2026-12-11）：Debug 独立并存版使用高辨识度橙色 D 角标图标，
  // 便于人类与 AI CUA 在任务栏、托盘、顶栏及资源管理器中一眼区分正式版；
  // 字母 D 使用纯矢量路径绘制，不依赖系统字体，确保 16px～256px 全尺寸清晰锐利。
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs>
      <linearGradient id="dbg-badge-bg" x1="0.15" y1="0.1" x2="0.88" y2="0.92">
        <stop offset="0%" stop-color="#F97316"/>
        <stop offset="55%" stop-color="#EA580C"/>
        <stop offset="100%" stop-color="#C2410C"/>
      </linearGradient>
    </defs>
    <g transform="translate(24 20) scale(0.86)">${innerSvg(svgText)}</g>
    <circle cx="738" cy="738" r="246" fill="url(#dbg-badge-bg)" stroke="#111827" stroke-width="36"/>
    <path fill="#FFFFFF" fill-rule="evenodd" d="M 628 608 H 736 C 808 608 854 658 854 738 C 854 818 808 868 736 868 H 628 Z M 682 656 V 820 H 732 C 776 820 800 788 800 738 C 800 688 776 656 732 656 Z"/>
  </svg>`;
}

function macosTrayMonochrome(svgText) {
  // macOS 菜单栏 Template Image 规范要求纯黑（#000000）+ Alpha 通道；系统根据深浅壁纸自动着色，
  // 下翼保留 0.68 半透明与中/上翼实心叠层，避免 22pt 小尺寸下退化为无层次色块。
  const lower = cleanMonoShape(sourceTag(svgText, "path", 'id="mark-lower"'), "0.68").replace('fill="white"', 'fill="#000000"');
  const mid = cleanMonoShape(sourceTag(svgText, "path", 'id="mark-mid"')).replace('fill="white"', 'fill="#000000"');
  const upper = cleanMonoShape(sourceTag(svgText, "path", 'id="mark-upper"')).replace('fill="white"', 'fill="#000000"');
  return centeredScale(`<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">${lower}${mid}${upper}</svg>`, 0.86);
}

function withMacosSquirclePlate(value, { scale = 0.58 } = {}) {
  // 遵循 Apple HIG macOS 11+ 应用图标网格规范：1024×1024 透明画布居中承载 824×824 圆角矩形底板（四周留出 100px 光学呼吸区，圆角 185px），
  // 复用炭石墨灰金属底与悬浮前景，避免满铺无边距图形在 Dock 中显得异常硕大或糊成一团。
  const offset = +(512 * (1 - scale)).toFixed(2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs>
      <linearGradient id="mac-plate-bg" x1="0.1" y1="0" x2="0.9" y2="1"><stop offset="0%" stop-color="#32394A"/><stop offset="52%" stop-color="#222734"/><stop offset="100%" stop-color="#171A24"/></linearGradient>
      <radialGradient id="mac-plate-sheen" cx="30%" cy="15%" r="68%"><stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.1"/><stop offset="100%" stop-color="#FFFFFF" stop-opacity="0"/></radialGradient>
    </defs>
    <rect x="100" y="112" width="824" height="824" rx="185" fill="#000000" fill-opacity="0.22"/>
    <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#mac-plate-bg)"/>
    <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#mac-plate-sheen)"/>
    <rect x="108" y="108" width="808" height="808" rx="177" fill="none" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="4"/>
    <g transform="translate(${offset} ${offset}) scale(${scale})">${innerSvg(value)}</g>
  </svg>`;
}

const appIconPng = png(darkSvg, 256);
const appIconIco = ico(darkSvg);
const debugSvg = debugVariant(darkSvg);
const debugIconPng = png(debugSvg, 256);
const debugIconIco = ico(debugSvg);
const mobileDarkFgSvg = graphiteForeground(darkSvg);
const pwaSvg = withGraphitePlate(mobileDarkFgSvg, { rx: 224, scale: 0.7 });
const appleTouchSvg = withGraphitePlate(mobileDarkFgSvg, { rx: 0, scale: 0.7 });
function icns(svgText) {
  // 直接按 Apple ICNS 容器格式封装 16～1024 全档 PNG 槽位（含 Retina @2x），
  // 供 Tauri macOS bundler 原样拷贝至 Contents/Resources，彻底规避其运行时 PNG→ICNS 转换报 `No matching IconType`。
  const slots = [
    ["icp4", 16],
    ["ic11", 32],
    ["icp5", 32],
    ["ic12", 64],
    ["ic07", 128],
    ["ic13", 256],
    ["ic08", 256],
    ["ic14", 512],
    ["ic09", 512],
    ["ic10", 1024],
  ];
  const frameCache = new Map();
  const chunks = [];
  let totalLength = 8;
  for (const [osType, size] of slots) {
    if (!frameCache.has(size)) frameCache.set(size, png(svgText, size));
    const frame = frameCache.get(size);
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write(osType, 0, 4, "ascii");
    chunkHeader.writeUInt32BE(8 + frame.length, 4);
    chunks.push(chunkHeader, frame);
    totalLength += 8 + frame.length;
  }
  const fileHeader = Buffer.alloc(8);
  fileHeader.write("icns", 0, 4, "ascii");
  fileHeader.writeUInt32BE(totalLength, 4);
  return Buffer.concat([fileHeader, ...chunks]);
}

const macosSquircleSvg = withMacosSquirclePlate(mobileDarkFgSvg);
// 同时保留 32 / 128 / 256 / 512 / 1024 PNG 资产并生成标准多槽位 .icns 供 tauri.macos.conf.json 直接打包。
const macosAppIconIcns = icns(macosSquircleSvg);
const macosAppIconFrames = [
  [32, "32"],
  [128, "128"],
  [256, "256"],
  [512, "512"],
  [1024, ""],
].map(([size, suffix]) => ({
  size,
  suffix,
  bytes: png(macosSquircleSvg, size),
}));
const macosTrayTemplatePng = png(macosTrayMonochrome(darkSvg), 44);

for (const [path, bytes] of [
  ["apps/elves/src-tauri/icons/elves-app-icon.png", appIconPng],
  ["apps/elves/src-tauri/icons/elves-debug-icon.png", debugIconPng],
  ...macosAppIconFrames.map(({ suffix, bytes }) => [
    suffix ? `apps/elves/src-tauri/icons/elves-macos-icon-${suffix}.png` : "apps/elves/src-tauri/icons/elves-macos-icon.png",
    bytes,
  ]),
  ["apps/elves/src-tauri/icons/elves-macos-tray-template.png", macosTrayTemplatePng],
  ["apps/elves-manager/src-tauri/icons/icon.png", appIconPng],
  ...macosAppIconFrames.map(({ suffix, bytes }) => [
    suffix ? `apps/elves-manager/src-tauri/icons/macos-icon-${suffix}.png` : "apps/elves-manager/src-tauri/icons/macos-icon.png",
    bytes,
  ]),
  ["apps/elves-manager/src-tauri/icons/macos-tray-template.png", macosTrayTemplatePng],
  ["assets/harness/icons/elves-pwa-192.png", png(pwaSvg, 192)],
  ["assets/harness/icons/elves-pwa-512.png", png(pwaSvg, 512)],
  ["assets/harness/icons/elves-apple-touch-icon.png", png(appleTouchSvg, 180)],
  // 用户要求 Android 原生登录页 Logo 可跟随远端资源包自动同步；由 Harness 随静态资源分发，供 ResourceStore 本地校验加载。
  ["assets/harness/icons/elves-login-logo.png", png(lightSvg, 256)],
  // Android 原生登录页为纯白浅色界面（login_background=#FFFFFF），内置兜底图与远端同步图同源。
  ["apps/elves-android/app/src/main/res/drawable-nodpi/elves_login_logo.png", png(lightSvg, 512)],
]) {
  await save(path, bytes);
}
await save("apps/elves/src-tauri/icons/elves-app-icon.ico", appIconIco);
await save("apps/elves/src-tauri/icons/elves-debug-icon.ico", debugIconIco);
await save("apps/elves/src-tauri/icons/elves-macos-icon.icns", macosAppIconIcns);
await save("apps/elves-manager/src-tauri/icons/icon.ico", appIconIco);
await save("apps/elves-manager/src-tauri/icons/macos-icon.icns", macosAppIconIcns);
await copyFile(darkSource, resolve(root, "apps/elves/web/elves-startup-logo.svg"));
await copyFile(lightSource, resolve(root, "apps/elves/web/elves-startup-logo-light.svg"));
await copyFile(darkSource, resolve(root, "apps/elves/web/elves-about-logo.svg"));
await copyFile(lightSource, resolve(root, "apps/elves/web/elves-about-logo-light.svg"));
await save("apps/elves-android/app/src/main/res/drawable-nodpi/elves_launcher_foreground.png", png(adaptive(mobileDarkFgSvg), 1024));
await save("apps/elves-android/app/src/main/res/drawable-nodpi/elves_launcher_monochrome.png", png(adaptive(monochrome(darkSvg)), 1024));
console.log("已从双主题无底板品牌 SVG 生成 Windows、macOS（32/128/256/512/1024 图标与菜单栏单色模板）、PWA、Apple touch、Android 图标及深浅启动/关于页 SVG。");
