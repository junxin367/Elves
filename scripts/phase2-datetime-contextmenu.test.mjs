import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import { REPO_ROOT, importWorkspaceModule } from "./workspace-ts-test-loader.mjs";

const dateTimeUtils = await importWorkspaceModule("packages/elves-ui/src/components/dateTimeUtils.ts");
const contextMenuUtils = await importWorkspaceModule("packages/elves-ui/src/components/contextMenuUtils.ts");
const motionLib = await importWorkspaceModule("packages/elves-ui/src/lib/motion.ts");
const positionLib = await importWorkspaceModule("packages/elves-ui/src/lib/position.ts");
const clipboardLib = await importWorkspaceModule("packages/elves-ui/src/lib/clipboard.ts");

const {
  CALENDAR_GRID_CELL_COUNT,
  DATETIME_HEIGHTS,
  DATETIME_MODES,
  DATETIME_TRIGGER_MODES,
  buildCalendarMonthGrid,
  clampToBounds,
  formatDisplayValue,
  formatInputValue,
  formatRangeDisplay,
  getDaysInMonth,
  isDayAllowed,
  isHourAllowed,
  isLeapYear,
  isMinuteAllowed,
  parseDateTimeMs,
  stepCalendarMonth,
} = dateTimeUtils;

const {
  COMPACT_CONTEXT_MENU_MIN_WIDTH,
  CONTEXT_MENU_MAX_HEIGHT,
  CONTEXT_MENU_MIN_WIDTH,
  CONTEXT_MENU_VIEWPORT_MARGIN,
  computeContextMenuPosition,
  computeSubmenuPosition,
  platformContextShortcuts,
  shouldYieldToNativeTouchMenu,
} = contextMenuUtils;

test("dateTimeUtils：高度档位、模式与触发模式常量严格对齐设计规范", () => {
  assert.deepEqual(DATETIME_HEIGHTS, { sm: 32, md: 36, lg: 40 });
  assert.deepEqual([...DATETIME_MODES], ["datetime", "date", "date-range"]);
  assert.deepEqual([...DATETIME_TRIGGER_MODES], ["icon", "trigger"]);
  assert.equal(CALENDAR_GRID_CELL_COUNT, 42);
});

test("dateTimeUtils：parseDateTimeMs 支持多格式并严格拦截闰年与当月越界溢出", () => {
  // 合法格式：YYYY-MM-DD HH:mm / YYYY/M/D H:m / YYYY-MM-DDTHH:mm / YYYY-MM-DD / Date / 时间戳
  const expectedLocal = new Date(2026, 4, 9, 8, 5, 0, 0).getTime();
  assert.equal(parseDateTimeMs("2026-05-09 08:05", "datetime"), expectedLocal);
  assert.equal(parseDateTimeMs("2026/5/9 8:5", "datetime"), expectedLocal);
  assert.equal(parseDateTimeMs("2026-05-09T08:05", "datetime"), expectedLocal);
  assert.equal(parseDateTimeMs("2026-05-09 08:05:45", "datetime"), expectedLocal);
  assert.equal(parseDateTimeMs(new Date(2026, 4, 9, 8, 5, 33, 999), "datetime"), expectedLocal);
  assert.equal(parseDateTimeMs(expectedLocal + 45_000, "datetime"), expectedLocal);

  const expectedDateOnly = new Date(2026, 4, 9, 0, 0, 0, 0).getTime();
  assert.equal(parseDateTimeMs("2026-05-09", "date"), expectedDateOnly);
  assert.equal(parseDateTimeMs("2026/5/9", "date"), expectedDateOnly);
  assert.equal(parseDateTimeMs("2026-05-09 14:30", "date"), expectedDateOnly);
  assert.equal(parseDateTimeMs("2026-05-09", "date-range"), expectedDateOnly);

  // datetime 模式缺少时分必须拒绝
  assert.equal(parseDateTimeMs("2026-05-09", "datetime"), null);

  // 闰年校验：2024 / 2000 为闰年合法，2026 / 2100 非闰年拒绝
  assert.equal(isLeapYear(2024), true);
  assert.equal(isLeapYear(2000), true);
  assert.equal(isLeapYear(2026), false);
  assert.equal(isLeapYear(2100), false);
  assert.equal(getDaysInMonth(2024, 1), 29);
  assert.equal(getDaysInMonth(2026, 1), 28);
  assert.equal(getDaysInMonth(2026, 3), 30);

  assert.equal(parseDateTimeMs("2024-02-29 10:15", "datetime"), new Date(2024, 1, 29, 10, 15, 0, 0).getTime());
  assert.equal(parseDateTimeMs("2024-02-29", "date"), new Date(2024, 1, 29, 0, 0, 0, 0).getTime());
  assert.equal(parseDateTimeMs("2000-02-29", "date"), new Date(2000, 1, 29, 0, 0, 0, 0).getTime());

  // 严格拒绝非法溢出日期（防止 JS Date 自动滚进 3 月 / 5 月）
  assert.equal(parseDateTimeMs("2026-02-29 10:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-02-30 10:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-02-30", "date"), null);
  assert.equal(parseDateTimeMs("2024-02-30 10:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2100-02-29", "date"), null);
  assert.equal(parseDateTimeMs("2026-04-31 09:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-02-30T10:00:00Z", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-13-01 09:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-00-10 09:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-01-00 09:00", "datetime"), null);

  // 非法时分与空值
  assert.equal(parseDateTimeMs("2026-05-09 24:00", "datetime"), null);
  assert.equal(parseDateTimeMs("2026-05-09 12:60", "datetime"), null);
  assert.equal(parseDateTimeMs("", "datetime"), null);
  assert.equal(parseDateTimeMs("   ", "datetime"), null);
  assert.equal(parseDateTimeMs(null, "datetime"), null);
  assert.equal(parseDateTimeMs(undefined, "datetime"), null);
  assert.equal(parseDateTimeMs(0, "datetime"), null);
  assert.equal(parseDateTimeMs(-1000, "datetime"), null);
  assert.equal(parseDateTimeMs(Number.NaN, "datetime"), null);
  assert.equal(parseDateTimeMs(new Date("invalid"), "datetime"), null);
});

test("dateTimeUtils：formatDisplayValue / formatInputValue / formatRangeDisplay 格式化准确", () => {
  const ms = new Date(2026, 0, 5, 7, 3, 45, 0).getTime();
  assert.equal(formatDisplayValue(ms, "datetime"), "2026-01-05 07:03");
  assert.equal(formatDisplayValue(ms, "date"), "2026-01-05");
  assert.equal(formatDisplayValue(ms, "date-range"), "2026-01-05");
  assert.equal(formatInputValue(ms, "datetime"), "2026-01-05T07:03");
  assert.equal(formatInputValue(ms, "date"), "2026-01-05");
  assert.equal(formatDisplayValue(null, "datetime"), "");
  assert.equal(formatDisplayValue(0, "datetime"), "");

  const startMs = new Date(2026, 2, 1, 0, 0, 0, 0).getTime();
  const endMs = new Date(2026, 2, 15, 0, 0, 0, 0).getTime();
  assert.equal(formatRangeDisplay(null, null), "全部时间");
  assert.equal(formatRangeDisplay(null, null, "不限范围"), "不限范围");
  assert.equal(formatRangeDisplay(startMs, null), "2026-03-01 ~ 不限");
  assert.equal(formatRangeDisplay(null, endMs), "不限 ~ 2026-03-15");
  assert.equal(formatRangeDisplay(startMs, endMs), "2026-03-01 ~ 2026-03-15");
});

test("dateTimeUtils：clampToBounds 时间边界夹紧与跨模式归一化", () => {
  const minMs = new Date(2026, 5, 10, 9, 30, 0, 0).getTime();
  const maxMs = new Date(2026, 5, 20, 18, 0, 0, 0).getTime();
  const below = new Date(2026, 5, 1, 8, 0, 0, 0).getTime();
  const inside = new Date(2026, 5, 15, 12, 45, 59, 500).getTime();
  const above = new Date(2026, 5, 25, 22, 0, 0, 0).getTime();

  assert.equal(clampToBounds(below, minMs, maxMs, "datetime"), minMs);
  assert.equal(clampToBounds(above, minMs, maxMs, "datetime"), maxMs);
  assert.equal(clampToBounds(inside, minMs, maxMs, "datetime"), new Date(2026, 5, 15, 12, 45, 0, 0).getTime());
  assert.equal(clampToBounds(inside, minMs, maxMs, "date"), new Date(2026, 5, 15, 0, 0, 0, 0).getTime());
  assert.equal(clampToBounds(below, null, maxMs, "datetime"), below);
  assert.equal(clampToBounds(above, minMs, null, "datetime"), above);
  assert.equal(clampToBounds(null, minMs, maxMs, "datetime"), null);
});

test("dateTimeUtils：stepCalendarMonth 跨年与大跨度翻月", () => {
  assert.deepEqual(stepCalendarMonth(2026, 0, -1), { year: 2025, month: 11 });
  assert.deepEqual(stepCalendarMonth(2026, 11, 1), { year: 2027, month: 0 });
  assert.deepEqual(stepCalendarMonth(2026, 5, 3), { year: 2026, month: 8 });
  assert.deepEqual(stepCalendarMonth(2026, 2, -15), { year: 2024, month: 11 });
  assert.deepEqual(stepCalendarMonth(2026, 0, 25), { year: 2028, month: 1 });
});

test("dateTimeUtils：buildCalendarMonthGrid 恒定生成 6×7 = 42 格且周一/周日起始一致", () => {
  const sampleMonths = [
    [2024, 1], // 闰年 2 月（29 天）
    [2026, 1], // 平年 2 月（28 天，2026-02-01 是周日）
    [2026, 5], // 2026 年 6 月（2026-06-01 是周一，30 天）
    [2026, 7], // 2026 年 8 月（31 天）
    [2026, 11], // 跨年 12 月
  ];

  for (const [year, month] of sampleMonths) {
    const mondayGrid = buildCalendarMonthGrid(year, month, 1);
    assert.equal(mondayGrid.length, 42, `${year}-${month + 1} 周一起始网格必须固定 42 格`);
    assert.equal(mondayGrid[0].weekday, 1, "周一起始首格必须是周一");
    assert.equal(mondayGrid[41].weekday, 0, "周一起始末格必须是周日");

    const inMonthCells = mondayGrid.filter(cell => !cell.outside);
    assert.equal(inMonthCells.length, getDaysInMonth(year, month), "本月有效格数必须等于真实天数");
    assert.equal(inMonthCells[0].day, 1);
    assert.equal(inMonthCells[inMonthCells.length - 1].day, getDaysInMonth(year, month));

    // 校验相邻格严格递增一天
    for (let i = 1; i < mondayGrid.length; i += 1) {
      const prev = mondayGrid[i - 1];
      const curr = mondayGrid[i];
      const expectedNext = new Date(prev.year, prev.month, prev.day + 1, 0, 0, 0, 0);
      assert.equal(curr.year, expectedNext.getFullYear());
      assert.equal(curr.month, expectedNext.getMonth());
      assert.equal(curr.day, expectedNext.getDate());
    }

    // 周日起始同样恒定 42 格
    const sundayGrid = buildCalendarMonthGrid(year, month, 0);
    assert.equal(sundayGrid.length, 42);
    assert.equal(sundayGrid[0].weekday, 0, "周日起始首格必须是周日");
    assert.equal(sundayGrid[41].weekday, 6, "周日起始末格必须是周六");
  }
});

test("dateTimeUtils：isDayAllowed / isHourAllowed / isMinuteAllowed 范围判定精确", () => {
  const minMs = new Date(2026, 5, 10, 9, 30, 0, 0).getTime();
  const maxMs = new Date(2026, 5, 12, 16, 15, 0, 0).getTime();

  // 日级边界
  assert.equal(isDayAllowed(2026, 5, 9, minMs, maxMs), false);
  assert.equal(isDayAllowed(2026, 5, 10, minMs, maxMs), true);
  assert.equal(isDayAllowed(2026, 5, 11, minMs, maxMs), true);
  assert.equal(isDayAllowed(2026, 5, 12, minMs, maxMs), true);
  assert.equal(isDayAllowed(2026, 5, 13, minMs, maxMs), false);

  // 小时级边界
  assert.equal(isHourAllowed(2026, 5, 10, 8, minMs, maxMs), false);
  assert.equal(isHourAllowed(2026, 5, 10, 9, minMs, maxMs), true);
  assert.equal(isHourAllowed(2026, 5, 12, 16, minMs, maxMs), true);
  assert.equal(isHourAllowed(2026, 5, 12, 17, minMs, maxMs), false);

  // 分钟级边界
  assert.equal(isMinuteAllowed(2026, 5, 10, 9, 29, minMs, maxMs), false);
  assert.equal(isMinuteAllowed(2026, 5, 10, 9, 30, minMs, maxMs), true);
  assert.equal(isMinuteAllowed(2026, 5, 12, 16, 15, minMs, maxMs), true);
  assert.equal(isMinuteAllowed(2026, 5, 12, 16, 16, minMs, maxMs), false);

  // 无边界全放行
  assert.equal(isDayAllowed(2026, 5, 1, null, null), true);
  assert.equal(isHourAllowed(2026, 5, 1, 0, null, null), true);
  assert.equal(isMinuteAllowed(2026, 5, 1, 0, 0, null, null), true);
});

test("contextMenuUtils：platformContextShortcuts 准确区分 macOS 与 Windows/Linux", () => {
  assert.equal(CONTEXT_MENU_MIN_WIDTH, 176);
  assert.equal(CONTEXT_MENU_VIEWPORT_MARGIN, 8);

  const mac = platformContextShortcuts("MacIntel");
  assert.deepEqual(mac, {
    cut: "⌘X",
    copy: "⌘C",
    paste: "⌘V",
    selectAll: "⌘A",
    cutAria: "Meta+X",
    copyAria: "Meta+C",
    pasteAria: "Meta+V",
    selectAllAria: "Meta+A",
  });
  assert.equal(platformContextShortcuts("macOS").copy, "⌘C");
  assert.equal(platformContextShortcuts({ userAgentData: { platform: "macOS" } }).pasteAria, "Meta+V");

  const win = platformContextShortcuts("Win32");
  assert.deepEqual(win, {
    cut: "Ctrl+X",
    copy: "Ctrl+C",
    paste: "Ctrl+V",
    selectAll: "Ctrl+A",
    cutAria: "Control+X",
    copyAria: "Control+C",
    pasteAria: "Control+V",
    selectAllAria: "Control+A",
  });
  assert.equal(platformContextShortcuts("Linux x86_64").selectAll, "Ctrl+A");
  assert.equal(platformContextShortcuts("").copyAria, "Control+C");
});

test("contextMenuUtils：shouldYieldToNativeTouchMenu 保护 Android 与移动端原生长按选字气泡", () => {
  // Android 容器无论如何必须退让
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: true, pointerType: "mouse", isDesktopClient: true, coarseNoHover: false }), true);
  // 显式触屏指针退让
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: "touch", isDesktopClient: true, coarseNoHover: false }), true);
  // 桌面客户端鼠标右键不退让（即使存在触控屏 coarseNoHover）
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: "mouse", isDesktopClient: true, coarseNoHover: true }), false);
  // 手机网页 / PWA（coarseNoHover 且非桌面端）退让
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: null, isDesktopClient: false, coarseNoHover: true }), true);
  // 普通桌面浏览器鼠标右键走 HTML 紧凑菜单
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: "mouse", isDesktopClient: false, coarseNoHover: false }), false);
});

test("contextMenuUtils：computeContextMenuPosition 视口四边防溢出与自动翻转", () => {
  // 按 v0.1.3 基线还原（UIP-0098 / UIP-0103，ui/popup.js:628）：一级右键菜单默认最大高度上限为 360px（并与 80% 视口高及视口安全边距取小）。
  assert.equal(CONTEXT_MENU_MAX_HEIGHT, 360);

  // 1. 视口中央不翻转（UIP-0098 / UIP-0103：主视口 maxHeight 受 360px 基线上限钳制）
  const center = computeContextMenuPosition({
    anchorX: 300,
    anchorY: 200,
    menuWidth: 180,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.deepEqual(center, { left: 300, top: 200, flippedX: false, flippedY: false, maxHeight: 360 });

  // 2. 贴右边缘水平向左翻转且不越右边界
  const nearRight = computeContextMenuPosition({
    anchorX: 1200,
    anchorY: 200,
    menuWidth: 180,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(nearRight.flippedX, true);
  assert.equal(nearRight.flippedY, false);
  assert.equal(nearRight.left, 1020);
  assert.ok(nearRight.left >= 8 && nearRight.left + 180 <= 1280 - 8);

  // 3. 贴底边缘垂直向上翻转且不越底边界
  const nearBottom = computeContextMenuPosition({
    anchorX: 300,
    anchorY: 750,
    menuWidth: 180,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(nearBottom.flippedX, false);
  assert.equal(nearBottom.flippedY, true);
  assert.equal(nearBottom.top, 590);
  assert.ok(nearBottom.top >= 8 && nearBottom.top + 160 <= 800 - 8);

  // 4. 贴右下角双轴翻转
  const bottomRight = computeContextMenuPosition({
    anchorX: 1275,
    anchorY: 795,
    menuWidth: 180,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(bottomRight.flippedX, true);
  assert.equal(bottomRight.flippedY, true);
  assert.ok(bottomRight.left >= 8 && bottomRight.left + 180 <= 1280 - 8);
  assert.ok(bottomRight.top >= 8 && bottomRight.top + 160 <= 800 - 8);

  // 5. 锚点越过左上安全边距（负坐标 / 极小坐标）夹紧至 margin（UIP-0098 / UIP-0103：仍受默认 360px 上限约束）
  const topLeftClamp = computeContextMenuPosition({
    anchorX: -12,
    anchorY: 2,
    menuWidth: 180,
    menuHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
    margin: 12,
  });
  assert.equal(topLeftClamp.left, 12);
  assert.equal(topLeftClamp.top, 12);
  assert.equal(topLeftClamp.maxHeight, 360);

  // 6. 极小视口（菜单尺寸超出视口）不产生负坐标并返回 min(vh - 2*margin, floor(min(360, vh * 0.8))) = 144（UIP-0098 / UIP-0103）
  const tiny = computeContextMenuPosition({
    anchorX: 100,
    anchorY: 100,
    menuWidth: 260,
    menuHeight: 300,
    viewportWidth: 200,
    viewportHeight: 180,
  });
  assert.equal(tiny.left, 8);
  assert.equal(tiny.top, 8);
  assert.equal(tiny.maxHeight, 144);

  // 7. 桌面主视口 1920×996 下默认钳制为 360px，显式传入 maxHeightLimit 可覆盖（仍受 80% 视口高约束）
  const desktopMain = computeContextMenuPosition({
    anchorX: 120,
    anchorY: 240,
    menuWidth: 224,
    menuHeight: 252,
    viewportWidth: 1920,
    viewportHeight: 996,
  });
  assert.equal(desktopMain.maxHeight, 360);
  const customLimit = computeContextMenuPosition({
    anchorX: 120,
    anchorY: 240,
    menuWidth: 224,
    menuHeight: 252,
    viewportWidth: 1920,
    viewportHeight: 996,
    maxHeightLimit: 500,
  });
  assert.equal(customLimit.maxHeight, 500);
});

test("contextMenuUtils：computeSubmenuPosition 优先右展、右侧不足向左翻转", () => {
  const expandRight = computeSubmenuPosition({
    parentRect: { left: 200, right: 380, top: 120, bottom: 152 },
    submenuWidth: 176,
    submenuHeight: 120,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(expandRight.direction, "right");
  assert.ok(expandRight.left >= 370 && expandRight.left + 176 <= 1280 - 8);
  // 按 v0.1.3 基线（ui/popup.js:920 & S-desktop-SIDEBAR-012）：二级子菜单继续按 vh - 2*margin 计算，不被一级 360px 误伤
  assert.equal(expandRight.maxHeight, 784);

  const flipLeft = computeSubmenuPosition({
    parentRect: { left: 1080, right: 1260, top: 120, bottom: 152 },
    submenuWidth: 176,
    submenuHeight: 120,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(flipLeft.direction, "left");
  assert.ok(flipLeft.left >= 8 && flipLeft.left <= 1080);
});

test("组件真源约束守卫：DateTimePicker（方案 C）与 ContextMenu（方案 B）符合零偏差设计规范", () => {
  const dtSource = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/DateTimePicker.tsx"), "utf8");
  const cmSource = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");

  // DateTimePicker：使用 @base-ui/react/popover + .elves-menu-popup + 响应式 7 列日历（326px 内每格 38×28 / 6px > 3px）+ ARIA grid/row/gridcell + 禁用原生 <select>
  const dtCodeOnly = dtSource.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.match(dtSource, /@base-ui\/react\/popover/);
  assert.match(dtSource, /elves-menu-popup/);
  assert.match(dtSource, /w-\[326px\]/);
  assert.match(dtSource, /grid-cols-7\s+gap-x-\[6px\]/);
  assert.match(dtSource, /h-\[28px\]\s+w-full\s+max-w-\[38px\]/);
  assert.match(dtSource, /gap-y-\[3px\]/);
  assert.match(dtSource, /role="row"/);
  assert.match(dtSource, /role="gridcell"/);
  assert.match(dtSource, /useOverlayZIndex/);
  assert.match(dtSource, /overlayZ\.nestedSelect/);
  assert.match(dtSource, /prevOpenRef/);
  assert.equal(/<select[\s>]/.test(dtCodeOnly), false, "时间选择禁止使用浏览器原生 <select>");

  // ContextMenu：方案 B 最小宽 176px + .elves-menu-popup + 选区保护 + 触屏退让 + 键盘锚点测量 + 子菜单 120ms 容错与退场
  assert.match(cmSource, /elves-menu-popup/);
  assert.match(cmSource, /min-w-\[176px\]/);
  assert.match(cmSource, /onMouseDown=\{event => event\.preventDefault\(\)\}/);
  assert.match(cmSource, /shouldYieldToNativeTouchMenu/);
  assert.match(cmSource, /resolveKeyboardAnchorRect/);
  assert.match(cmSource, /firstElementChild/);
  assert.match(cmSource, /SUBMENU_CLOSE_DELAY_MS\s*=\s*120/);
  assert.match(cmSource, /submenuClosing/);
  assert.match(cmSource, /useOverlayZIndex/);
});

test("R1 审查回归守卫：Portal z-index 层级上下文、CSS @source 隔离及组件库交互与性能修复", () => {
  const readUi = rel => readFileSync(path.join(REPO_ROOT, rel), "utf8");

  // 1. [R1-B P0-1] OverlayLayerContext 与 theme.css 层级令牌
  const layerCtx = readUi("packages/elves-ui/src/primitives/OverlayLayerContext.tsx");
  const uiIndex = readUi("packages/elves-ui/src/index.ts");
  const themeCss = loadUiStylesheet("ui-theme").strippedCss;
  assert.match(layerCtx, /OverlayLayerProvider/);
  assert.match(layerCtx, /useOverlayZIndex/);
  assert.match(layerCtx, /z-\[var\(--z-modal-menu,calc\(var\(--z-modal,500\)\+20\)\)\]/);
  assert.match(layerCtx, /z-\[calc\(var\(--z-modal-menu,calc\(var\(--z-modal,500\)\+20\)\)\+10\)\]/);
  assert.match(layerCtx, /z-\[var\(--z-modal-tooltip,calc\(var\(--z-modal,500\)\+40\)\)\]/);
  assert.match(uiIndex, /OverlayLayerProvider/);
  assert.match(uiIndex, /useOverlayZIndex/);
  assert.match(themeCss, /--z-modal-menu:\s*calc\(var\(--z-modal,\s*500\)\s*\+\s*20\);/);
  assert.match(themeCss, /--z-modal-tooltip:\s*calc\(var\(--z-modal,\s*500\)\s*\+\s*40\);/);
  assert.match(themeCss, /--button-bg:/);
  assert.match(themeCss, /--button-text:/);

  // 2. [R1-C P1-9] workspace.css 纯净性与 workspace-app.css 拆分
  const pkgWorkspaceCss = loadUiStylesheet("ui-workspace").strippedCss;
  const appWorkspaceCss = loadUiStylesheet("app-workspace").strippedCss;
  const entryTs = readUi("apps/elves-workspace/src/islands/entry.ts");
  assert.equal(pkgWorkspaceCss.includes("apps/elves-workspace"), false, "@elves/ui workspace.css 不得扫描主工作区源码");
  assert.match(pkgWorkspaceCss, /@source "\.\.";/);
  assert.match(appWorkspaceCss, /@import "@elves\/ui\/styles\/workspace\.css";/);
  assert.match(appWorkspaceCss, /@source "\.\.";/);
  assert.match(entryTs, /import "\.\.\/styles\/workspace-app\.css";/);

  // 3. [R1-B P1-1] Select 交互修复
  const selectSrc = readUi("packages/elves-ui/src/primitives/Select.tsx");
  assert.match(selectSrc, /excludeFromSearchThreshold\?:\s*boolean/);
  assert.match(selectSrc, /opt\.disabled \|\| opt\.excludeFromSearchThreshold/);
  assert.match(selectSrc, /initialEdge/);
  assert.match(selectSrc, /prevOpenRef/);
  assert.match(selectSrc, /nextFiltered\.findIndex\(opt => !opt\.disabled\)/);
  assert.match(selectSrc, /useOverlayZIndex/);

  // 4. [R1-B P1-3] MobileScreen Tab 焦点与 mountedRef 修复
  const mobileSrc = readUi("packages/elves-ui/src/primitives/MobileScreen.tsx");
  assert.match(mobileSrc, /<OverlayLayerProvider inModal>/);
  assert.match(mobileSrc, /mountedRef/);
  assert.equal(/,\s*\[open,\s*mounted,\s*lockOwner\]/.test(mobileSrc), false, "open 入场 effect 严禁依赖 mounted 导致自取消 rAF");
  assert.match(mobileSrc, /event\.key === "Tab"[\s\S]{0,80}hasOccludingTopDialog\(screen\)/);

  // 5. [R1-B P1-4] Dialog 遮罩防误关与 ConfirmDialog loading 锁
  const dialogSrc = readUi("packages/elves-ui/src/primitives/Dialog.tsx");
  assert.match(dialogSrc, /<OverlayLayerProvider inModal>/);
  assert.match(dialogSrc, /createBackdropDismissGuard/);
  assert.match(dialogSrc, /BACKDROP_DRAG_THRESHOLD_PX/);
  assert.match(dialogSrc, /if \(!nextOpen && confirmLoading\)/);
  assert.match(dialogSrc, /disabled=\{confirmLoading\}/);

  // 6. [R1-B P1-5] Toast 性能优化与双 rAF
  const toastSrc = readUi("packages/elves-ui/src/primitives/Toast.tsx");
  const providerSlice = toastSrc.slice(toastSrc.indexOf("export function ToastProvider"));
  assert.equal(providerSlice.includes("useSyncExternalStore"), false, "ToastProvider 不得订阅外部 Toast 队列");
  assert.match(providerSlice, /useMemo<ToastContextValue>/);
  assert.match(toastSrc, /requestAnimationFrame\(\(\) => \{\s*requestAnimationFrame\(/);

  // 7. [R1-B P2-2 / P2-4] Button、Input、PopoverMenu、Tooltip 细节对齐
  const buttonSrc = readUi("packages/elves-ui/src/primitives/Button.tsx");
  const inputSrc = readUi("packages/elves-ui/src/primitives/Input.tsx");
  const popoverSrc = readUi("packages/elves-ui/src/primitives/PopoverMenu.tsx");
  const tooltipSrc = readUi("packages/elves-ui/src/primitives/Tooltip.tsx");
  assert.match(buttonSrc, /"danger-soft":/);
  assert.match(buttonSrc, /--surface-button-outline,var\(--button-outline,transparent\)/);
  assert.match(inputSrc, /!disabled && "hover:not-focus-within:bg-composer-hover"/);
  assert.match(popoverSrc, /useOverlayZIndex/);
  assert.match(tooltipSrc, /useOverlayZIndex/);
});

test("W-18 / OPT-002 统一动效模块（lib/motion.ts）：时长常量、幂等等待与唯一真源去重", async () => {
  assert.equal(motionLib.MOTION_ENTER_MS, 220);
  assert.equal(motionLib.MOTION_EXIT_MS, 165);
  assert.equal(motionLib.MOTION_ENTER_FALLBACK_MS, 280);
  assert.equal(motionLib.MOTION_EXIT_FALLBACK_MS, 205);
  assert.equal(motionLib.MENU_EXIT_DURATION_MS, 120);
  assert.equal(motionLib.MENU_EXIT_FALLBACK_MS, 160);
  assert.equal(motionLib.computePanelExitDurationMs(220), 165);
  assert.equal(motionLib.computePanelExitDurationMs(120), 150);
  assert.equal(typeof motionLib.prefersReducedMotion(), "boolean");
  assert.equal(motionLib.canAnimateMotion(null), false);

  // waitForMotionEnd：无节点立即回调一次，带监听节点触发 transitionend 后幂等完成
  let immediateCount = 0;
  const noNodeHandle = motionLib.waitForMotionEnd(null, { onFinish: () => (immediateCount += 1) });
  assert.equal(noNodeHandle.active, false);
  assert.equal(immediateCount, 1);

  const listeners = new Map();
  const fakeNode = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (listeners.get(type) === fn) listeners.delete(type);
    },
  };
  let finishCount = 0;
  const handle = motionLib.waitForMotionEnd(fakeNode, {
    type: "transition",
    name: "opacity",
    fallbackMs: 500,
    onFinish: () => {
      finishCount += 1;
    },
  });
  assert.equal(handle.active, true);
  listeners.get("transitionend")?.({ target: fakeNode, propertyName: "transform" });
  assert.equal(finishCount, 0, "非目标属性 transitionend 不应提前结束");
  listeners.get("transitionend")?.({ target: fakeNode, propertyName: "opacity" });
  handle.finish();
  assert.equal(finishCount, 1, "目标属性 transitionend 触发后应幂等只回调一次");
  assert.equal(listeners.size, 0, "完成后应清理全部监听器");

  // dismissMenuNode：在非 DOM 环境下立即移除 id、置 aria-hidden/inert 并调用 remove()
  let removed = false;
  let idRemoved = false;
  const attrs = new Map();
  const fakePopup = {
    id: "popup-1",
    isConnected: false,
    dataset: {},
    inert: false,
    removeAttribute(name) {
      if (name === "id") idRemoved = true;
    },
    setAttribute(name, value) {
      attrs.set(name, value);
    },
    remove() {
      removed = true;
    },
  };
  motionLib.dismissMenuNode(fakePopup);
  assert.equal(idRemoved, true);
  assert.equal(attrs.get("aria-hidden"), "true");
  assert.equal(fakePopup.inert, true);
  assert.equal(removed, true);

  // 去重守卫：Toast / MobileScreen / ContextMenu 均复用 lib/motion，不再各自定义 function prefersReducedMotion
  for (const rel of [
    "packages/elves-ui/src/primitives/Toast.tsx",
    "packages/elves-ui/src/primitives/MobileScreen.tsx",
    "packages/elves-ui/src/components/ContextMenu.tsx",
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.match(src, /from "\.\.\/lib\/motion"/, `${rel} 必须复用 ../lib/motion`);
    assert.equal(/function prefersReducedMotion\s*\(/.test(src), false, `${rel} 禁止保留重复的 prefersReducedMotion 本地定义`);
  }
});

test("lib/position.ts 与 contextMenuUtils：65%/35% 水平展开、visualViewport 偏移、动态接入与窄屏重叠子菜单", () => {
  assert.equal(COMPACT_CONTEXT_MENU_MIN_WIDTH, 112);
  // 入口中心位于 50%~65% 区间（600px < 650px）-> 向右展开（start）
  assert.equal(positionLib.menuHorizontalAlign({ left: 550, right: 650 }, { left: 0, width: 1000 }), "start");
  assert.equal(positionLib.menuHorizontalLeft({ left: 200, right: 300 }, 240, { left: 0, width: 1000 }), 200);
  // 入口中心恰好到达 65% 分界（650px）-> 归入右侧 35%，向左展开（end）
  assert.equal(positionLib.menuHorizontalAlign({ left: 600, right: 700 }, { left: 0, width: 1000 }), "end");
  assert.equal(positionLib.menuHorizontalLeft({ left: 600, right: 700 }, 240, { left: 0, width: 1000 }), 460);
  // 视口存在水平平移偏移（left=200, width=1000 -> 分界=850）
  assert.equal(positionLib.menuHorizontalAlign({ left: 790, right: 890 }, { left: 200, width: 1000 }), "start");
  assert.equal(positionLib.menuHorizontalAlign({ left: 800, right: 900 }, { left: 200, width: 1000 }), "end");
  // 右边缘 8px 避让
  assert.equal(positionLib.menuHorizontalLeft({ left: 950, right: 998 }, 240, { left: 0, width: 1000 }), 752);

  // 验证 getVisualViewportHorizontalRect 读取 visualViewport.offsetLeft / width
  const prevWindow = globalThis.window;
  try {
    globalThis.window = { innerWidth: 1200, visualViewport: { offsetLeft: 120, width: 800 } };
    assert.deepEqual(positionLib.getVisualViewportHorizontalRect(), { left: 120, width: 800 });
    globalThis.window = { innerWidth: 1200 };
    assert.deepEqual(positionLib.getVisualViewportHorizontalRect(), { left: 0, width: 1200 });
  } finally {
    globalThis.window = prevWindow;
  }

  // 通用菜单组件均须接入 useAutoMenuHorizontalAlign，不得把默认 align 写死为 "start"
  for (const rel of [
    "packages/elves-ui/src/primitives/PopoverMenu.tsx",
    "packages/elves-ui/src/primitives/Select.tsx",
    "packages/elves-ui/src/components/DateTimePicker.tsx",
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.match(src, /useAutoMenuHorizontalAlign/, `${rel} 必须接入统一的 65%/35% 自动水平展开方向 Hook`);
  }

  // 窄屏两侧都放不下 200px 子菜单时返回 overlap 重叠方向并钳在 8px 留白内
  const overlap = computeSubmenuPosition({
    parentRect: { left: 90, right: 270, top: 100, bottom: 260 },
    submenuWidth: 200,
    submenuHeight: 160,
    viewportWidth: 360,
    viewportHeight: 640,
  });
  assert.equal(overlap.direction, "overlap");
  assert.ok(overlap.left >= 8 && overlap.left + 200 <= 360 - 8);
});

test("W-26 统一剪贴板模块（lib/clipboard.ts）：完整导出、降级健壮且零业务依赖", async () => {
  assert.equal(typeof clipboardLib.copyText, "function");
  assert.equal(typeof clipboardLib.copyRichContent, "function");
  assert.equal(typeof clipboardLib.serializeRichSkillSelection, "function");
  assert.equal(typeof clipboardLib.copyImage, "function");
  assert.equal(typeof clipboardLib.setClipboardImageConverter, "function");
  const calls = [];
  clipboardLib.setClipboardImageConverter(async blob => {
    calls.push(blob.type);
    return new Blob(["converted"], { type: "image/png" });
  });
  try {
    const png = await clipboardLib.imageBlob({ src: "data:image/png;base64,YQ==" });
    const jpg = await clipboardLib.imageBlob({ src: "data:image/jpeg;base64,Yg==" });
    assert.equal(await png.text(), "a");
    assert.equal(await jpg.text(), "converted");
    assert.deepEqual(calls, ["image/jpeg"]);
    await assert.rejects(clipboardLib.imageBlob({ src: "data:text/plain,bad" }), /不是图片/);
  } finally {
    clipboardLib.setClipboardImageConverter(undefined);
  }
  assert.equal(typeof clipboardLib.readClipboardText, "function");
  assert.equal(typeof clipboardLib.readClipboardContent, "function");

  const emptyCopy = await clipboardLib.copyText("", { silent: true });
  assert.equal(emptyCopy, false);
  const emptyImageCopy = await clipboardLib.copyImage(null, { silent: true });
  assert.equal(emptyImageCopy, false);
  const readRes = await clipboardLib.readClipboardText();
  assert.equal(typeof readRes.ok, "boolean");
  assert.equal(typeof readRes.text, "string");

  const clipSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/lib/clipboard.ts"), "utf8");
  const clipCodeOnly = clipSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.equal(/apps\/|assets\/harness\//.test(clipCodeOnly), false, "lib/clipboard.ts 代码不得引用业务层或旧脚本目录");
});

test("UI-003 指针焦点抑制、零 !important 及 W-10/15/16/19/20/21/22/24 规格守卫", () => {
  const readFile = rel => readFileSync(path.join(REPO_ROOT, rel), "utf8");

  // 1. workspace.css：经 PostCSS（loadHarnessCss）结构化校验严格 0 !important 与 UI-003 指针焦点规则
  const workspaceSheet = loadUiStylesheet("ui-workspace");
  const strippedCss = workspaceSheet.strippedCss;
  assert.equal((strippedCss.match(/!important/gi) ?? []).length, 0, "workspace.css 手写样式必须严格 0 !important");
  assert.ok(
    workspaceSheet.allRules.every(rule => !Object.values(rule.declarations || {}).some(val => /!important/i.test(String(val)))),
    "workspace.css PostCSS 解析声明中不得残留 !important",
  );
  assert.match(strippedCss, /:root:not\(\[data-input-modality="pointer"\]\)\s+\.elves-focus-ring:focus-visible/);
  assert.match(strippedCss, /:root\[data-input-modality="pointer"\]\s+\.elves-focus-ring/);
  assert.match(strippedCss, /prefers-reduced-motion:\s*reduce/);

  // 2. W-10 Switch indeterminate 第三态 + HooksSection 联动
  const switchSrc = readFile("packages/elves-ui/src/primitives/Switch.tsx");
  const hooksSrc = readFile("apps/elves-workspace/src/pages/settings/extensions/HooksSection.tsx");
  assert.match(switchSrc, /indeterminate\?:\s*boolean/);
  assert.match(switchSrc, /ariaOverrideProps\.role\s*=\s*"checkbox"/);
  assert.match(switchSrc, /ariaOverrideProps\["aria-checked"\]\s*=\s*"mixed"/);
  assert.match(hooksSrc, /indeterminate=\{isDefault\}/);

  // 3. W-15 Spinner 星轨彗星全局 animationstart + visibilitychange 相位同步
  const spinnerSrc = readFile("packages/elves-ui/src/primitives/Spinner.tsx");
  assert.match(spinnerSrc, /addEventListener\("animationstart"/);
  assert.match(spinnerSrc, /addEventListener\("visibilitychange"/);
  assert.match(spinnerSrc, /addEventListener\?\.\("pageshow"/);
  assert.match(spinnerSrc, /syncSpinnerAnimations/);

  // 4. W-16 FileIcons 共享文件/文件夹图标
  const fileIconsSrc = readFile("packages/elves-ui/src/components/FileIcons.tsx");
  const fileIconsCodeOnly = fileIconsSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.match(fileIconsSrc, /WORKSPACE_FILE_ICON_COLORS/);
  assert.match(fileIconsSrc, /folderOpen/);
  assert.match(fileIconsSrc, /tab \? 1\.3 : 1\.35/);
  assert.equal(/dangerouslySetInnerHTML/.test(fileIconsCodeOnly), false, "FileIcons 代码禁止使用 dangerouslySetInnerHTML");

  // 5. W-19 MobileScreen 互斥路由键清理
  const mobileSrc = readFile("packages/elves-ui/src/primitives/MobileScreen.tsx");
  assert.match(mobileSrc, /MOBILE_SCREEN_ROUTE_KEYS/);
  assert.match(mobileSrc, /clearMobileScreenRoutes/);
  assert.match(mobileSrc, /stripRelatedReturnToParent/);
  assert.match(mobileSrc, /elvesTools[\s\S]*elvesFiles[\s\S]*elvesTaskView[\s\S]*elvesSubagentsView[\s\S]*elvesSideCreation/);

  // 6. W-20/21/22/30 Select & PopoverMenu 规格 + 基线回归守卫（UIP-0021/0065/0085/0112/0201/0226/0251/0261/0276/0279）
  const popoverSrc = readFile("packages/elves-ui/src/primitives/PopoverMenu.tsx");
  const selectSrc = readFile("packages/elves-ui/src/primitives/Select.tsx");
  assert.match(popoverSrc, /descriptionPlacement\?:\s*MenuDescriptionPlacement/);
  assert.match(popoverSrc, /popupHelpAfterTitle\?:\s*boolean/);
  assert.match(popoverSrc, /export const DEFAULT_POPUP_MAX_HEIGHT = 360;/);
  assert.match(popoverSrc, /max-h-\[min\(360px,var\(--popup-max-height,80dvh\)\)\]/);
  assert.match(popoverSrc, /export function MenuButton/);
  assert.match(popoverSrc, /resolveMenuPopupWidthStyle/);
  assert.match(popoverSrc, /savedScrollTopRef/);
  assert.match(popoverSrc, /isComposingRef/);
  assert.match(selectSrc, /descriptionPlacement\?:\s*MenuDescriptionPlacement/);
  assert.match(selectSrc, /popupHelpAfterTitle\?:\s*boolean/);
  assert.match(selectSrc, /popupAutoWidth\?:\s*boolean/);
  assert.match(selectSrc, /max-h-\[min\(360px,var\(--popup-max-height,80dvh\)\)\]/);
  assert.match(selectSrc, /"--select-width": `calc\(\$\{width\} \* var\(--ui-narrow-unit, 1px\)\)`/);
  assert.match(selectSrc, /w-\[var\(--select-width\)\]/);
  assert.match(selectSrc, /isInlineDesc \? "shrink-0" : "min-w-0 \[overflow-wrap:anywhere\]"/);
  assert.equal(selectSrc.includes('<Icon name="chevronDown" size={12} className="text-muted" />'), false, "UIP-0226/0279：Select 下拉箭头不得附加 text-muted");
  assert.match(selectSrc, /<Icon name="chevronDown" size=\{12\} \/>/);
  assert.match(selectSrc, /savedScrollTopRef/);
  assert.match(selectSrc, /isComposingRef/);

  // 7. W-24 全局方案 B 文本右键菜单与 @elves/ui 入口导出 + 全包禁止 dangerouslySetInnerHTML
  const textMenuSrc = readFile("packages/elves-ui/src/components/TextContextMenu.tsx");
  const indexSrc = readFile("packages/elves-ui/src/index.ts");
  const motionSrc = readFile("packages/elves-ui/src/lib/motion.ts");
  assert.match(textMenuSrc, /export function installTextContextMenu/);
  assert.match(textMenuSrc, /export function GlobalTextContextMenu/);
  assert.match(textMenuSrc, /export function createImageContextMenuItems/);
  for (const sym of ["canAnimateMotion", "prefersReducedMotion", "waitForMotionEnd"]) {
    assert.ok(motionSrc.includes(`export function ${sym}`), `packages/elves-ui/src/lib/motion.ts 必须唯一导出 ${sym}`);
  }
  for (const sym of [
    "MENU_EXIT_DURATION_MS",
    "copyText",
    "copyImage",
    "readClipboardText",
    "readClipboardContent",
    "MOBILE_SCREEN_ROUTE_KEYS",
    "clearMobileScreenRoutes",
    "stripRelatedReturnToParent",
    "syncSpinnerAnimations",
    "installSpinnerAnimationSync",
    "MenuButton",
    "resolveMenuPopupWidthStyle",
    "HOVER_POPUP_DELAY_MS",
  ]) {
    assert.ok(indexSrc.includes(sym), `packages/elves-ui/src/index.ts 必须导出 ${sym}`);
  }
  const componentsIndexSrc = readFile("packages/elves-ui/src/components/index.ts");
  for (const sym of ["FileIcon", "GlobalTextContextMenu", "installTextContextMenu", "COMPACT_CONTEXT_MENU_MIN_WIDTH"]) {
    assert.ok(componentsIndexSrc.includes(sym), `packages/elves-ui/src/components/index.ts 必须导出 ${sym}`);
  }
});

test("UIP-0275 回归：Select 方向键/Home/End 同步迁移真实 DOM 焦点与 keyboard 模态、清除 hover 灰底及触屏/Android 搜索防抢焦", () => {
  const rawSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Select.tsx"), "utf8");
  const codeOnly = rawSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  // 1) focusOptionAtIndex 必须切入 keyboard 模态、清除鼠标 hover 灰底并同步迁移真实 DOM 焦点到目标选项
  const focusHelperMatch = codeOnly.match(/const focusOptionAtIndex = \(index: number\) => \{[\s\S]*?\n\s*\};/);
  assert.ok(focusHelperMatch, "Select.tsx 必须定义 focusOptionAtIndex 统一处理键盘导航落焦");
  const focusHelper = focusHelperMatch[0];
  assert.match(focusHelper, /document\.documentElement\.dataset\.inputModality\s*=\s*"keyboard"/, "键盘导航必须同步切入 keyboard 输入模态");
  assert.match(focusHelper, /setHoveredIndex\(-1\)/, "键盘导航必须清除鼠标 hover 灰底，保持焦点环与当前项合一");
  assert.match(focusHelper, /optionRefs\.current\[index\]/, "必须定位目标选项真实 DOM 按钮引用");
  assert.match(focusHelper, /targetEl\?\.focus\(\{\s*preventScroll:\s*true\s*\}\)/, "必须同步迁移真实 DOM 焦点到目标选项");
  assert.match(focusHelper, /targetEl\?\.scrollIntoView\(\{\s*block:\s*"nearest"\s*\}\)/, "迁移焦点后必须就近滚入可视区");

  // 2) handlePopupKeyDown 的 ArrowDown/ArrowUp/Home/End 均须经 focusOptionAtIndex 迁移焦点，且不再使用虚拟键盘灰底状态
  const keyDownMatch = codeOnly.match(/const handlePopupKeyDown = [\s\S]*?\n\s*\};\n\n\s*const handleCompositionStart/);
  assert.ok(keyDownMatch, "Select.tsx 必须包含 handlePopupKeyDown");
  const keyDownBody = keyDownMatch[0];
  assert.match(keyDownBody, /event\.key === "ArrowDown"[\s\S]{0,260}focusOptionAtIndex\(next\)/);
  assert.match(keyDownBody, /event\.key === "ArrowUp"[\s\S]{0,260}focusOptionAtIndex\(prev\)/);
  assert.match(keyDownBody, /event\.key === "Home" && !isSearchFocused[\s\S]{0,200}focusOptionAtIndex\(first\)/);
  assert.match(keyDownBody, /event\.key === "End" && !isSearchFocused[\s\S]{0,220}focusOptionAtIndex\(i\)/);
  assert.equal(/highlightVisualActive/.test(codeOnly), false, "不得再使用会给键盘导航叠加灰底的 highlightVisualActive");

  // 3) 鼠标悬停仅在精细指针 (hover: hover) and (pointer: fine) 生效，触屏不残留灰底，移出 listbox 必须无条件清零
  assert.match(codeOnly, /window\.matchMedia\("\(hover: hover\) and \(pointer: fine\)"\)\.matches/);
  assert.match(codeOnly, /onMouseEnter=\{\(\) => \{\s*if \(!option\.disabled && canHoverFinePointer\(\)\) \{\s*setHoveredIndex\(flatIndex\);/);
  assert.match(codeOnly, /onMouseLeave=\{\(\) => \{\s*setHoveredIndex\(-1\);\s*\}\}/);

  // 4) Android 容器与触屏展开不自动聚焦搜索框；initialFocus 精准聚焦当前目标选项而非默认首元素
  assert.match(codeOnly, /globalObj\.ElvesAndroid\?\.postMessage === "function"/);
  assert.match(codeOnly, /dataset\?\.platform === "android"/);
  assert.match(codeOnly, /\/ElvesAndroid\/i\.test/);
  assert.match(codeOnly, /if \(isAndroidContainer\(\)\) return false;/);
  assert.match(codeOnly, /openType !== "touch" && canAutoFocusSearchOnOpen\(\)/);
  assert.match(codeOnly, /initialFocus=\{resolveInitialFocus\}/);
});

test('UIP-0292 回归：ContainerDialog 支持 closeIconVariant="baseline" 还原 24×24 关闭图标，且默认保持 16×16 守护 UIP-0225 与代理管理器', () => {
  const dialogSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Dialog.tsx"), "utf8");
  const iconSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Icon.tsx"), "utf8");
  const dialogCode = dialogSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  assert.match(dialogCode, /export type DialogCloseIconVariant = "default" \| "baseline";/);
  assert.match(dialogCode, /closeIconVariant\?: DialogCloseIconVariant;/);
  assert.match(dialogCode, /closeIconVariant = "default",/);
  assert.match(
    dialogCode,
    /if \(variant === "baseline"\) \{\s*return <Icon name="close" size=\{size\} \/>;\s*\}/,
    "baseline 变体必须复用统一 Icon(close) 以输出 24×24 viewBox 与 m6 6 12 12M18 6 6 18 路径",
  );
  assert.match(
    dialogCode,
    /<svg viewBox="0 0 16 16"[\s\S]{0,160}<path d="m4 4 8 8M12 4l-8 8" \/>/,
    "默认 default 变体必须保持 0 0 16 16 与 m4 4 8 8M12 4l-8 8，不影响 UIP-0225 及代理管理器外观",
  );
  assert.match(dialogCode, /<CloseCrossIcon size=\{16\} variant=\{closeIconVariant\} \/>/);
  assert.match(iconSrc, /close:\s*<path d="m6 6 12 12M18 6 6 18" \/>/);
});
