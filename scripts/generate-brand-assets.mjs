// 用户指定双主题品牌源：elves-logo.svg（深色主版，方案 A 星翼终端）与 elves-logo-light.svg（浅色配对，方案 A2 晴空琉璃）。
// 网页与桌面界面按当前主题切换深浅 SVG；Windows / PWA / Apple touch / Android 单图标默认使用深色主版派生，Android 浅色登录页使用浅色配对版。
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

function sourceTag(svgText, tag, attribute) {
  const matches = [...svgText.matchAll(new RegExp(`<${tag}\\b[^>]*>`, "g"))]
    .map(match => match[0]).filter(value => value.includes(attribute));
  if (matches.length !== 1) throw new Error(`品牌单色图缺少唯一形状：${attribute}`);
  return matches[0];
}

function monochrome(svgText) {
  // 方案 A 单色剪影：下折翼降不透明度保留折纸层次，上折翼、中枢光刃与星芒保持纯白实心。
  const lower = sourceTag(svgText, "path", 'id="mark-lower"')
    .replace(/fill="[^"]*"/, 'fill="white" opacity="0.72"');
  const upper = sourceTag(svgText, "path", 'id="mark-upper"')
    .replace(/fill="[^"]*"/, 'fill="white"');
  const mid = sourceTag(svgText, "path", 'id="mark-mid"')
    .replace(/fill="[^"]*"/, 'fill="white"');
  const star = sourceTag(svgText, "path", 'id="mark-star"')
    .replace(/fill="[^"]*"/, 'fill="white"');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    ${lower}${upper}${mid}${star}</svg>`;
}

function stripBgPlate(svgText) {
  // Android 自适应图标前景不保留圆角外框，避免在圆形/泪滴裁切下出现双层套框，由 launcher_background 提供统一深底。
  return svgText.replace(/<g id="bg-plate">[\s\S]*?<\/g>/, "");
}

function adaptive(value) {
  // Android 前景画布为 108dp；缩放到 75% 后，主图形（约 60% 画布）落在 66dp 安全区域内。
  // 外围由 launcher_background（#0B1026）补齐；这里必须与 Android 的背景色和两个 adaptive-icon XML 同步。
  const body = value.replace(/^[\s\S]*?<svg\b[^>]*>/, "").replace(/<\/svg>\s*$/, "");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
    <g transform="translate(128 128) scale(0.75)">${body}</g></svg>`;
}

function ico(svgText) {
  // Windows 窗口、托盘、任务栏与安装程序共享同一 ICO，包含小图标及高 DPI 尺寸，不能仅封装单张 256px 图片。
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

for (const [path, bytes] of [
  ["apps/elves/src-tauri/icons/elves-app-icon.png", appIconPng],
  ["apps/elves-manager/src-tauri/icons/icon.png", appIconPng],
  ["assets/harness/icons/elves-pwa-192.png", png(darkSvg, 192)],
  ["assets/harness/icons/elves-pwa-512.png", png(darkSvg, 512)],
  ["assets/harness/icons/elves-apple-touch-icon.png", png(darkSvg, 180)],
  // Android 原生登录页为纯白浅色界面（login_background=#FFFFFF），使用浅色 A2 配对版保持视觉协调。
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
await save("apps/elves-android/app/src/main/res/drawable-nodpi/elves_launcher_foreground.png", png(adaptive(stripBgPlate(darkSvg)), 1024));
await save("apps/elves-android/app/src/main/res/drawable-nodpi/elves_launcher_monochrome.png", png(adaptive(monochrome(darkSvg)), 1024));
console.log("已从双主题品牌 SVG 生成 Windows（主程序与代理管理器）、PWA、Apple touch、Android 图标及深浅启动/关于页 SVG。");
