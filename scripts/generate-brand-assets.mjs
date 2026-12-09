// 用户指定双主题无底板品牌源：elves-logo.svg（深色主版，蝶翼折光琉璃，光学居中 X +30px）与 elves-logo-light.svg（浅色配对）。
// Windows 桌面端（主程序与代理管理器）、网页与桌面界面直接使用无底板满幅图形；
// PWA / Apple touch 由本脚本自动合成深色圆角/全铺底板；Android 自适应前景缩放至 54% 严格落入 66dp 安全圆，浅色登录页使用浅色无底板版。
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

for (const [label, value] of [["elves-logo.svg", darkSvg], ["elves-logo-light.svg", lightSvg]]) {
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
  }).render().asPng();
}

function innerSvg(svgText) {
  return svgText.replace(/^[\s\S]*?<svg\b[^>]*>/, "").replace(/<\/svg>\s*$/, "");
}

function sourceTag(svgText, tag, attribute) {
  const matches = [...svgText.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "g"))]
    .map(match => match[0]).filter(value => value.includes(attribute));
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

function adaptive(value) {
  // 无底板主图形占 1024 画布约 86%（最远角距中心约 552px）；缩放到 54% 后最大半径约 298px，
  // 严格落在 Android 108dp 自适应图标 66dp 安全圆（半径 313px）内且保持光学居中，外围由 launcher_background（#0B1026）补齐。
  return centeredScale(value, 0.54);
}

function withDarkPlate(value, { rx = 224, scale = 0.72 } = {}) {
  // PWA 与 iOS Apple Touch Icon（iOS 不透明全铺由系统裁圆角）自动合成深邃靛青底板，保持与移动端图标语言统一。
  const offset = +(512 * (1 - scale)).toFixed(2);
  const border = rx > 0
    ? `<rect x="14" y="14" width="996" height="996" rx="${Math.max(0, rx - 12)}" fill="none" stroke="#FFFFFF" stroke-opacity="0.1" stroke-width="4"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <defs>
      <linearGradient id="plate-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0E1738"/><stop offset="52%" stop-color="#0B1026"/><stop offset="100%" stop-color="#19133B"/></linearGradient>
      <radialGradient id="plate-glow" cx="30%" cy="18%" r="72%"><stop offset="0%" stop-color="#38BDF8" stop-opacity="0.26"/><stop offset="55%" stop-color="#6366F1" stop-opacity="0.08"/><stop offset="100%" stop-color="#0B1026" stop-opacity="0"/></radialGradient>
    </defs>
    <rect x="0" y="0" width="1024" height="1024" rx="${rx}" fill="url(#plate-bg)"/>
    <rect x="0" y="0" width="1024" height="1024" rx="${rx}" fill="url(#plate-glow)"/>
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

const appIconPng = png(darkSvg, 256);
const appIconIco = ico(darkSvg);
const pwaSvg = withDarkPlate(darkSvg, { rx: 224, scale: 0.72 });
const appleTouchSvg = withDarkPlate(darkSvg, { rx: 0, scale: 0.72 });

for (const [path, bytes] of [
  ["apps/elves/src-tauri/icons/elves-app-icon.png", appIconPng],
  ["apps/elves-manager/src-tauri/icons/icon.png", appIconPng],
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
await save("apps/elves-manager/src-tauri/icons/icon.ico", appIconIco);
await copyFile(darkSource, resolve(root, "apps/elves/web/elves-startup-logo.svg"));
await copyFile(lightSource, resolve(root, "apps/elves/web/elves-startup-logo-light.svg"));
await copyFile(darkSource, resolve(root, "apps/elves/web/elves-about-logo.svg"));
await copyFile(lightSource, resolve(root, "apps/elves/web/elves-about-logo-light.svg"));
await save("apps/elves-android/app/src/main/res/drawable-nodpi/elves_launcher_foreground.png", png(adaptive(darkSvg), 1024));
await save("apps/elves-android/app/src/main/res/drawable-nodpi/elves_launcher_monochrome.png", png(adaptive(monochrome(darkSvg)), 1024));
console.log("已从双主题无底板品牌 SVG 生成 Windows（主程序与代理管理器）、PWA、Apple touch、Android 图标及深浅启动/关于页 SVG。");
