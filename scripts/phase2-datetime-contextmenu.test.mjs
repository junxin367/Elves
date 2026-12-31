import "./harness-test-safety.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadUiStylesheet } from "./harness-css-helper.mjs";
import {
  collectStaticStrings,
  findAstNodes,
  findCalls,
  findJsxOpenings,
  getExportedNames,
  getImportSources,
  getJsxAttr,
  getJsxClassTokens,
  getJsxStaticAttrText,
  getMemberPath,
  getObjProp,
  getPropertyKeyName,
  jsxNameOf,
  parseTsxFile,
  unwrapTsExpr,
} from "./harness-ast.mjs";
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
  // UI-045 单一真源：宽屏桌面浏览器即使静态 coarseNoHover，只要非 touch 指针且非 mobile 表面，不吞鼠标右键
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: null, isDesktopClient: false, coarseNoHover: true }), false);
  // mobile 交互表面退让给系统原生长按菜单
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: null, isDesktopClient: false, uiSurface: "mobile" }), true);
  // 普通桌面浏览器鼠标右键走 HTML 紧凑菜单
  assert.equal(shouldYieldToNativeTouchMenu({ isAndroidContainer: false, pointerType: "mouse", isDesktopClient: false, uiSurface: "desktop" }), false);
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

test("contextMenuUtils：computeSubmenuPosition 优先右展、右侧不足向左翻转（对齐基线 6072e9be6）", () => {
  // 基线 assets/harness/ui/popup.js:1089-1113：水平外扩 gap = 3px（不重叠），垂直 source.top - 4px 对齐首项
  const expandRight = computeSubmenuPosition({
    parentRect: { left: 200, right: 380, top: 120, bottom: 152 },
    submenuWidth: 176,
    submenuHeight: 120,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(expandRight.direction, "right");
  assert.equal(expandRight.left, 383);
  assert.equal(expandRight.top, 116);
  // 按 v0.1.3 基线（ui/popup.js:920 & S-desktop-SIDEBAR-012）：二级子菜单继续按 vh - 2*margin 计算，不被一级 360px 误伤
  assert.equal(expandRight.maxHeight, 784);

  // 恰好能放下时（rightSpace = 1280 - 8 - 1093 - 3 = 176）仍向右展开
  const exactRightEdge = computeSubmenuPosition({
    parentRect: { left: 900, right: 1093, top: 120, bottom: 152 },
    submenuWidth: 176,
    submenuHeight: 120,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(exactRightEdge.direction, "right");
  assert.equal(exactRightEdge.left, 1096);

  // 右侧少 1px（rightSpace = 175 < 176）时向左翻转并外扩 3px 间隙
  const flipLeft = computeSubmenuPosition({
    parentRect: { left: 1080, right: 1094, top: 120, bottom: 152 },
    submenuWidth: 176,
    submenuHeight: 120,
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(flipLeft.direction, "left");
  assert.equal(flipLeft.left, 901);
  assert.equal(flipLeft.top, 116);
});

test("组件真源约束守卫：DateTimePicker（方案 C）与 ContextMenu（方案 B）符合零偏差设计规范", () => {
  const dtAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/components/DateTimePicker.tsx"));
  const cmAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"));
  const hasToken = (program, token) => findJsxOpenings(program).some(op => getJsxClassTokens(op).has(token));

  // DateTimePicker：使用 @base-ui/react/popover + .elves-menu-popup + 响应式 7 列日历（326px 内每格 38×28 / 6px > 3px）+ ARIA grid/row/gridcell + 禁用原生 <select>
  assert.ok(getImportSources(dtAst.program).includes("@base-ui/react/popover"), "DateTimePicker 必须使用 @base-ui/react/popover");
  for (const cls of ["elves-menu-popup", "w-[326px]", "grid-cols-7", "gap-x-[6px]", "h-[28px]", "w-full", "max-w-[38px]", "gap-y-[3px]"]) {
    assert.equal(hasToken(dtAst.program, cls), true, `DateTimePicker 必须保留布局类名 ${cls}`);
  }
  const dtRoles = new Set(
    findJsxOpenings(dtAst.program)
      .map(op => getJsxStaticAttrText(op, "role"))
      .filter(Boolean),
  );
  assert.equal(dtRoles.has("row"), true, "DateTimePicker 必须声明 role=row");
  assert.equal(dtRoles.has("gridcell"), true, "DateTimePicker 必须声明 role=gridcell");
  assert.ok(findCalls(dtAst.program, "useOverlayZIndex").length > 0, "DateTimePicker 必须接入 useOverlayZIndex");
  assert.ok(findAstNodes(dtAst.program, n => getMemberPath(n) === "overlayZ.nestedSelect").length > 0, "DateTimePicker 内嵌下拉必须使用 overlayZ.nestedSelect");
  const hasFallbackAxisNone = findJsxOpenings(dtAst.program).some(op => {
    const prop = getObjProp(getJsxAttr(op, "collisionAvoidance")?.value?.expression, "fallbackAxisSide");
    return unwrapTsExpr(prop?.value)?.value === "none";
  });
  assert.equal(hasFallbackAxisNone, true, 'DateTimePicker 须设置 collisionAvoidance={{ fallbackAxisSide: "none" }}');
  const dtStrings = collectStaticStrings(dtAst.program);
  assert.ok(dtStrings.length > 0, "DateTimePicker AST 静态字符串采集不得为空");
  const dtHasBgToken =
    findAstNodes(
      dtAst.program,
      n => n.type === "Literal" && typeof n.value === "string" && n.value.includes("bg-[color-mix(in_srgb,var(--text)_3.2%,var(--control-bg))]"),
    ).length > 0;
  assert.equal(dtHasBgToken, true, "DateTimePicker 须使用标准中性色底 bg-[color-mix(in_srgb,var(--text)_3.2%,var(--control-bg))]");
  assert.equal(
    dtStrings.some(s => /var\(--side\)_(60|45)%,var\(--bg\)/.test(s)),
    false,
    "DateTimePicker 不得回退旧 var(--side)_60%/45% 背景混合",
  );
  assert.ok(findAstNodes(dtAst.program, n => n.type === "Identifier" && n.name === "prevOpenRef").length > 0, "DateTimePicker 须使用 prevOpenRef 追踪开关边沿");
  assert.equal(findJsxOpenings(dtAst.program, "select").length, 0, "时间选择禁止使用浏览器原生 <select>");

  // ContextMenu：方案 B 最小宽 176px + .elves-menu-popup + 选区保护 + 触屏退让 + 键盘锚点测量 + 子菜单 120ms 容错与退场
  assert.equal(hasToken(cmAst.program, "elves-menu-popup"), true, "ContextMenu 必须复用 .elves-menu-popup");
  assert.equal(hasToken(cmAst.program, "min-w-[176px]"), true, "ContextMenu 最小宽度必须为 176px");
  const hasMouseDownPrevent = findJsxOpenings(cmAst.program).some(op => {
    const handler = unwrapTsExpr(getJsxAttr(op, "onMouseDown")?.value?.expression);
    return handler && findCalls(handler, p => Boolean(p?.endsWith(".preventDefault"))).length > 0;
  });
  assert.equal(hasMouseDownPrevent, true, "ContextMenu 须在 onMouseDown 调用 preventDefault() 保护选区");
  assert.ok(findCalls(cmAst.program, "shouldYieldToNativeTouchMenu").length > 0, "ContextMenu 必须接入 shouldYieldToNativeTouchMenu");
  assert.ok(
    findAstNodes(cmAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "resolveKeyboardAnchorRect").length > 0,
    "ContextMenu 必须定义 resolveKeyboardAnchorRect",
  );
  assert.ok(
    findAstNodes(cmAst.program, n => {
      const p = getMemberPath(n);
      return Boolean(p?.includes("firstElementChild"));
    }).length > 0,
    "ContextMenu 键盘锚点测量须读取 firstElementChild",
  );
  const submenuDelayDecl = findAstNodes(
    cmAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "SUBMENU_CLOSE_DELAY_MS",
  )[0];
  assert.equal(unwrapTsExpr(submenuDelayDecl?.init)?.value, 120, "SUBMENU_CLOSE_DELAY_MS 必须为 120");
  assert.ok(findAstNodes(cmAst.program, n => n.type === "Identifier" && n.name === "submenuClosing").length > 0, "ContextMenu 须追踪 submenuClosing 退场态");
  assert.ok(findCalls(cmAst.program, "useOverlayZIndex").length > 0, "ContextMenu 必须接入 useOverlayZIndex");
});

test("R1 审查回归守卫：Portal z-index 层级上下文、CSS @source 隔离及组件库交互与性能修复", () => {
  const parseUi = rel => parseTsxFile(path.join(REPO_ROOT, rel));

  // 1. [R1-B P0-1] OverlayLayerContext 与 theme.css 层级令牌
  const layerCtxAst = parseUi("packages/elves-ui/src/primitives/OverlayLayerContext.tsx");
  const uiIndexAst = parseUi("packages/elves-ui/src/index.ts");
  const themeCss = loadUiStylesheet("ui-theme").strippedCss;
  const layerExports = getExportedNames(layerCtxAst.program);
  assert.equal(layerExports.has("OverlayLayerProvider"), true);
  assert.equal(layerExports.has("useOverlayZIndex"), true);
  const layerStrings = findAstNodes(layerCtxAst.program, n => n.type === "Literal" && typeof n.value === "string").map(n => n.value);
  assert.ok(layerStrings.some(s => s.includes("z-[var(--z-modal-menu,calc(var(--z-modal,500)+20))]")));
  assert.ok(layerStrings.some(s => s.includes("z-[calc(var(--z-modal-menu,calc(var(--z-modal,500)+20))+10)]")));
  assert.ok(layerStrings.some(s => s.includes("z-[var(--z-modal-tooltip,calc(var(--z-modal,500)+40))]")));
  const uiIndexExports = getExportedNames(uiIndexAst.program);
  assert.equal(uiIndexExports.has("OverlayLayerProvider"), true);
  assert.equal(uiIndexExports.has("useOverlayZIndex"), true);
  assert.match(themeCss, /--z-modal-menu:\s*calc\(var\(--z-modal,\s*500\)\s*\+\s*20\);/);
  assert.match(themeCss, /--z-modal-tooltip:\s*calc\(var\(--z-modal,\s*500\)\s*\+\s*40\);/);
  assert.match(themeCss, /--button-bg:/);
  assert.match(themeCss, /--button-text:/);

  // 2. [R1-C P1-9] workspace.css 纯净性与 workspace-app.css 拆分
  const pkgWorkspaceCss = loadUiStylesheet("ui-workspace").strippedCss;
  const appWorkspaceCss = loadUiStylesheet("app-workspace").strippedCss;
  const entryAst = parseUi("apps/elves-workspace/src/islands/entry.ts");
  assert.equal(pkgWorkspaceCss.includes("apps/elves-workspace"), false, "@elves/ui workspace.css 不得扫描主工作区源码");
  assert.match(pkgWorkspaceCss, /@source "\.\.";/);
  assert.match(appWorkspaceCss, /@import "@elves\/ui\/styles\/workspace\.css";/);
  assert.match(appWorkspaceCss, /@source "\.\.";/);
  assert.equal(getImportSources(entryAst.program).includes("../styles/workspace-app.css"), true);

  // 3. [R1-B P1-1] Select 交互修复
  const selectAst = parseUi("packages/elves-ui/src/primitives/Select.tsx");
  assert.ok(
    findAstNodes(selectAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "excludeFromSearchThreshold").length > 0,
    "Select 须声明 excludeFromSearchThreshold 属性",
  );
  const excludesThreshold =
    findAstNodes(
      selectAst.program,
      n =>
        n.type === "LogicalExpression" &&
        n.operator === "||" &&
        getMemberPath(n.left) === "opt.disabled" &&
        findAstNodes(n.right, r => getMemberPath(r) === "opt.excludeFromSearchThreshold").length > 0,
    ).length > 0;
  assert.equal(excludesThreshold, true, "Select 自动搜索阈值统计须跳过 disabled 与 excludeFromSearchThreshold 项");
  assert.ok(findAstNodes(selectAst.program, n => n.type === "Identifier" && n.name === "initialEdge").length > 0);
  assert.ok(findAstNodes(selectAst.program, n => n.type === "Identifier" && n.name === "prevOpenRef").length > 0);
  assert.ok(
    findCalls(selectAst.program, "nextFiltered.findIndex").some(call => {
      const fn = unwrapTsExpr(call.arguments?.[0]);
      return fn && findAstNodes(fn, n => n.type === "UnaryExpression" && n.operator === "!" && getMemberPath(n.argument) === "opt.disabled").length > 0;
    }),
    "Select 过滤后须定位首个非禁用项",
  );
  assert.ok(findCalls(selectAst.program, "useOverlayZIndex").length > 0);

  // 4. [R1-B P1-3] MobileScreen Tab 焦点与 mountedRef 修复
  const mobileAst = parseUi("packages/elves-ui/src/primitives/MobileScreen.tsx");
  assert.ok(
    findJsxOpenings(mobileAst.program, "OverlayLayerProvider").some(op => Boolean(getJsxAttr(op, "inModal"))),
    "MobileScreen 必须包裹 <OverlayLayerProvider inModal>",
  );
  assert.ok(findAstNodes(mobileAst.program, n => n.type === "Identifier" && n.name === "mountedRef").length > 0);
  const entryRafEffectHasMountedDep = findCalls(mobileAst.program, "useEffect").some(call => {
    const body = call.arguments?.[0];
    const deps = unwrapTsExpr(call.arguments?.[1]);
    return (
      findCalls(body, "requestAnimationFrame").length > 0 &&
      deps?.type === "ArrayExpression" &&
      deps.elements.some(e => e?.type === "Identifier" && e.name === "mounted")
    );
  });
  assert.equal(entryRafEffectHasMountedDep, false, "open 入场 rAF effect 严禁依赖 mounted 导致自取消 rAF");
  const tabHandlerGuardsOccluding =
    findAstNodes(
      mobileAst.program,
      n =>
        n.type === "IfStatement" &&
        findAstNodes(n.test, t => t.type === "BinaryExpression" && getMemberPath(t.left) === "event.key" && unwrapTsExpr(t.right)?.value === "Tab").length >
          0 &&
        findCalls(n.consequent, "hasOccludingTopMobileOverlay").length > 0,
    ).length > 0;
  assert.equal(tabHandlerGuardsOccluding, true, "MobileScreen Tab 焦点陷阱须跳过被上层移动弹层遮挡的页面");

  // 5. [R1-B P1-4] Dialog 遮罩防误关与 ConfirmDialog loading 锁
  const dialogAst = parseUi("packages/elves-ui/src/primitives/Dialog.tsx");
  assert.ok(findJsxOpenings(dialogAst.program, "OverlayLayerProvider").some(op => Boolean(getJsxAttr(op, "inModal"))));
  assert.equal(getExportedNames(dialogAst.program).has("createBackdropDismissGuard"), true);
  assert.ok(findAstNodes(dialogAst.program, n => n.type === "VariableDeclarator" && n.id?.name === "BACKDROP_DRAG_THRESHOLD_PX").length > 0);
  assert.ok(
    findAstNodes(
      dialogAst.program,
      n =>
        n.type === "IfStatement" &&
        findAstNodes(n.test, t => t.type === "Identifier" && t.name === "confirmLoading").length > 0 &&
        findAstNodes(n.test, t => t.type === "UnaryExpression" && t.operator === "!" && t.argument?.name === "nextOpen").length > 0,
    ).length > 0,
    "ConfirmDialog confirmLoading 时必须阻止关闭",
  );
  assert.ok(
    findJsxOpenings(dialogAst.program).some(op => getMemberPath(getJsxAttr(op, "disabled")?.value?.expression) === "confirmLoading"),
    "ConfirmDialog confirmLoading 期间须禁用按钮",
  );
  // 退场期（165ms）快照保护：ConfirmDialog / ContainerDialog 须接入 useRetainedDialogDisplay，且 ConfirmDialog 退场期拦截 onConfirm
  assert.equal(getExportedNames(dialogAst.program).has("useRetainedDialogDisplay"), true);
  assert.equal(findCalls(dialogAst.program, "useRetainedDialogDisplay").length, 2, "ConfirmDialog 与 ContainerDialog 均须接入退场期展示快照");
  const confirmExitGuard =
    findAstNodes(
      dialogAst.program,
      n =>
        n.type === "IfStatement" &&
        n.consequent?.type === "ReturnStatement" &&
        n.test?.type === "LogicalExpression" &&
        n.test.operator === "||" &&
        findAstNodes(n.test, t => t.type === "BinaryExpression" && getMemberPath(t.left) === "open" && unwrapTsExpr(t.right)?.value === false).length > 0 &&
        findAstNodes(n.test, t => t.type === "Identifier" && t.name === "confirmLoading").length > 0,
    ).length > 0;
  assert.equal(confirmExitGuard, true, "ConfirmDialog 退场期须拦截 onConfirm 防止误触旧回调");

  // 6. [R1-B P1-5] Toast 性能优化与双 rAF
  const toastAst = parseUi("packages/elves-ui/src/primitives/Toast.tsx");
  const toastProviderFn = findAstNodes(toastAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "ToastProvider")[0];
  assert.ok(toastProviderFn, "Toast.tsx 必须导出 ToastProvider");
  assert.equal(findCalls(toastProviderFn.body, "useSyncExternalStore").length, 0, "ToastProvider 不得订阅外部 Toast 队列");
  assert.ok(findCalls(toastProviderFn.body, "useMemo").length > 0, "ToastProvider 须使用 useMemo 稳定 context value");
  const hasDoubleRaf = findCalls(toastAst.program, "requestAnimationFrame").some(outer => findCalls(outer.arguments?.[0], "requestAnimationFrame").length > 0);
  assert.equal(hasDoubleRaf, true, "Toast 入场须使用双 rAF 确保首帧样式提交");

  // 7. [R1-B P2-2 / P2-4] Button、Input、PopoverMenu、Tooltip 细节对齐
  const buttonAst = parseUi("packages/elves-ui/src/primitives/Button.tsx");
  const inputAst = parseUi("packages/elves-ui/src/primitives/Input.tsx");
  const popoverAst = parseUi("packages/elves-ui/src/primitives/PopoverMenu.tsx");
  const tooltipAst = parseUi("packages/elves-ui/src/primitives/Tooltip.tsx");
  assert.ok(findAstNodes(buttonAst.program, n => n.type === "Property" && getObjProp({ type: "ObjectExpression", properties: [n] }, "danger-soft")).length > 0);
  assert.ok(
    findAstNodes(
      buttonAst.program,
      n => n.type === "Literal" && typeof n.value === "string" && n.value.includes("--surface-button-outline,var(--button-outline,transparent)"),
    ).length > 0,
  );
  assert.ok(findAstNodes(inputAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "hoverHighlight").length > 0);
  // 用户要求（2026-12-21）去除 SearchInput 悬停背景变化
  const inputStrings = collectStaticStrings(inputAst.program);
  assert.ok(inputStrings.length > 0, "Input AST 静态字符串采集不得为空");
  assert.equal(
    inputStrings.some(s => s.includes("hover:not-focus-within:bg-composer-hover")),
    false,
    "用户要求（2026-12-21）去除 SearchInput 悬停背景变化",
  );
  assert.ok(findCalls(popoverAst.program, "useOverlayZIndex").length > 0);
  assert.ok(findCalls(tooltipAst.program, "useOverlayZIndex").length > 0);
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

  // 验证 getVisualViewportHorizontalRect 与 getVisualViewportRect 读取 visualViewport.offsetLeft / offsetTop / width / height 及独立回退
  const prevWindow = globalThis.window;
  try {
    globalThis.window = { innerWidth: 1200, innerHeight: 900, visualViewport: { offsetLeft: 120, offsetTop: 84, width: 800, height: 520 } };
    assert.deepEqual(positionLib.getVisualViewportHorizontalRect(), { left: 120, width: 800 });
    assert.deepEqual(positionLib.getVisualViewportRect(), { left: 120, top: 84, width: 800, height: 520 });
    globalThis.window = { innerWidth: 1200, innerHeight: 900, visualViewport: { offsetLeft: 60, width: 800 } };
    assert.deepEqual(positionLib.getVisualViewportRect(), { left: 60, top: 0, width: 800, height: 900 });
    globalThis.window = { innerWidth: 1200, innerHeight: 900 };
    assert.deepEqual(positionLib.getVisualViewportHorizontalRect(), { left: 0, width: 1200 });
    assert.deepEqual(positionLib.getVisualViewportRect(), { left: 0, top: 0, width: 1200, height: 900 });
  } finally {
    globalThis.window = prevWindow;
  }

  // 验证手机缩放 / 软键盘 / 地址栏偏移（viewportLeft / viewportTop > 0）下一级菜单与二级子菜单的四边安全边距钳位与翻转
  const shiftedTopLeft = computeContextMenuPosition({
    anchorX: 18,
    anchorY: 40,
    menuWidth: 224,
    menuHeight: 180,
    viewportWidth: 350,
    viewportHeight: 460,
    viewportLeft: 40,
    viewportTop: 120,
  });
  assert.equal(shiftedTopLeft.left, 48, "主菜单左边界须计入 viewportLeft + 8px 安全边距");
  assert.equal(shiftedTopLeft.top, 128, "主菜单顶边界须计入 viewportTop + 8px 安全边距");

  const shiftedBottomRight = computeContextMenuPosition({
    anchorX: 360,
    anchorY: 540,
    menuWidth: 224,
    menuHeight: 180,
    viewportWidth: 350,
    viewportHeight: 460,
    viewportLeft: 40,
    viewportTop: 120,
  });
  assert.equal(shiftedBottomRight.flippedX, true);
  assert.equal(shiftedBottomRight.flippedY, true);
  assert.equal(shiftedBottomRight.left, 136);
  assert.equal(shiftedBottomRight.top, 360);

  const shiftedSubmenu = computeSubmenuPosition({
    parentRect: { left: 220, right: 370, top: 122, bottom: 154 },
    submenuWidth: 160,
    submenuHeight: 120,
    viewportWidth: 350,
    viewportHeight: 460,
    viewportLeft: 40,
    viewportTop: 120,
  });
  assert.equal(shiftedSubmenu.direction, "left");
  assert.equal(shiftedSubmenu.left, 57, "向左翻转须对齐基线 6072e9be6 外扩 3px 间隙（220 - 3 - 160 = 57）");
  assert.equal(shiftedSubmenu.top, 128, "子菜单顶边界须计入 viewportTop + 8px 安全边距");

  // 验证 ContextMenu 退场尺寸冻结、退场中途重开同步清 closing、先写限高再测量及 visualViewport/scroll 监听
  const cmSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");
  assert.match(cmSrc, /frozenLayoutRef/, "ContextMenu 退场 120ms 期间须冻结 width / minWidth 防止清空目标瞬间跳宽");
  assert.match(cmSrc, /const isClosing = !currentOpen && closing/, "退场中途快速重开须在渲染期同步清除 data-ending-style");
  assert.match(cmSrc, /node\.style\.maxHeight = `\$\{targetMaxHeight\}px`/, "测量前须先同步当前视口可用 maxHeight 消除上次残留限高失真");
  assert.match(cmSrc, /vv\?\.addEventListener\("scroll",\s*handleResize\)/, "须监听 visualViewport scroll 同步重定位");
  assert.match(cmSrc, /document\.addEventListener\("scroll",\s*handleExternalScroll/, "须监听菜单外部捕获期 scroll 同步重定位");

  // 通用菜单组件均须接入 useAutoMenuHorizontalAlign，不得把默认 align 写死为 "start"
  for (const rel of [
    "packages/elves-ui/src/primitives/PopoverMenu.tsx",
    "packages/elves-ui/src/primitives/Select.tsx",
    "packages/elves-ui/src/components/DateTimePicker.tsx",
  ]) {
    const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.match(src, /useAutoMenuHorizontalAlign/, `${rel} 必须接入统一的 65%/35% 自动水平展开方向 Hook`);
  }

  // 窄屏两侧都放不下 200px 子菜单时返回 overlap 重叠方向，右外缘齐平父菜单右外框（0px 偏移）并钳在 8px 留白内
  const overlap = computeSubmenuPosition({
    parentRect: { left: 90, right: 270, top: 100, bottom: 260 },
    submenuWidth: 200,
    submenuHeight: 160,
    viewportWidth: 360,
    viewportHeight: 640,
  });
  assert.equal(overlap.direction, "overlap");
  assert.equal(overlap.left, 70);
  assert.equal(overlap.left + 200, 270);
  assert.ok(overlap.left >= 8 && overlap.left + 200 <= 360 - 8);

  // 手机典型宽度（360px）与亚像素宽度下，overlap 右外缘齐平且绝不超出父菜单右外框
  const mobileOverlap = computeSubmenuPosition({
    parentRect: { left: 12, right: 236.4, top: 265, bottom: 301 },
    submenuWidth: 132.6,
    submenuHeight: 80,
    viewportWidth: 360,
    viewportHeight: 640,
  });
  assert.equal(mobileOverlap.direction, "overlap");
  assert.equal(mobileOverlap.left, 103);
  assert.ok(mobileOverlap.left + 132.6 <= 236.4, "亚像素下子菜单右缘不得超出父菜单右外框");

  assert.match(cmSrc, /Math\.max\(subNode\.offsetWidth,\s*subRect\?\.width \?\? 0\)/, "ContextMenu 须保留 getBoundingClientRect 亚像素宽度防止叠盖右缘溢出");
  const wsCss = loadUiStylesheet("ui-workspace").strippedCss;
  assert.match(wsCss, /\.elves-menu-popup\[data-direction="left"\],\s*\.elves-menu-popup\[data-direction="overlap"\]\s*\{\s*transform-origin:\s*right top;/);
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

  // 验证 serializeRichSkillSelection 保留命令 Skill backend/前导斜杠与文件提及 projectId/unresolved
  const makeChipEl = (classes, attrs, labelText) => ({
    nodeType: 1,
    tagName: "SPAN",
    classList: { contains: name => classes.includes(name) },
    dataset: {},
    attributes: attrs,
    getAttribute(key) {
      return this.attributes[key] ?? null;
    },
    hasAttribute(key) {
      return Object.prototype.hasOwnProperty.call(this.attributes, key);
    },
    querySelector() {
      return { textContent: labelText };
    },
    textContent: labelText,
    childNodes: [],
  });
  const agySkillEl = makeChipEl(
    ["inline-skill", "message-skill"],
    {
      "data-skill-name": "review",
      "data-skill-path": "antigravity-skill:review",
      "data-skill-backend": "antigravity",
      "data-skill-display-name": "Review",
    },
    "Review",
  );
  const crossFileEl = makeChipEl(
    ["inline-file", "message-file-mention"],
    {
      "data-file-mention-path": "src/app.ts",
      "data-file-mention-dir": "false",
      "data-file-mention-project-id": "proj-b",
      "data-file-mention-unresolved": "true",
    },
    "app.ts",
  );
  const serialized = clipboardLib.serializeRichSkillSelection({
    collapsed: false,
    cloneContents() {
      return {
        querySelector: () => agySkillEl,
        childNodes: [agySkillEl, { nodeType: 3, data: " " }, crossFileEl],
      };
    },
  });
  assert.ok(serialized, "含命令 Skill 与跨项目文件提及的选区须返回富文本剪贴板载荷");
  assert.equal(serialized.plain, "/review @src/app.ts", "Antigravity 命令 Skill 纯文本须保留前导 /");
  assert.match(serialized.html, /data-skill-backend="antigravity"/);
  assert.match(serialized.html, /data-file-mention-project-id="proj-b"/);
  assert.match(serialized.html, /data-file-mention-unresolved="true"/);

  // 验证 serializeRichSkillSelection 保留 goalBadge / scheduledBadge（纯文本为空，HTML 保留 data-elves-* 与时间戳）
  const futureMs = Date.now() + 3600_000;
  const goalEl = makeChipEl(["inline-goal"], { "data-elves-goal": "1" }, "目标");
  const scheduledEl = makeChipEl(["inline-scheduled"], { "data-elves-scheduled": "1", "data-scheduled-at-ms": String(futureMs) }, "定时发送 · 今天 15:00");
  const goalClip = clipboardLib.serializeRichSkillSelection({
    collapsed: false,
    cloneContents: () => ({
      querySelector: () => goalEl,
      childNodes: [goalEl, { nodeType: 3, data: " 推进任务" }],
    }),
  });
  assert.equal(goalClip?.plain, " 推进任务", "goalBadge 纯文本输出须保持为空");
  assert.match(goalClip?.html || "", /data-elves-goal="1"/);

  const schedClip = clipboardLib.serializeRichSkillSelection({
    collapsed: false,
    cloneContents: () => ({
      querySelector: () => scheduledEl,
      childNodes: [scheduledEl],
    }),
  });
  assert.equal(schedClip?.plain, "", "仅选中 scheduledBadge 时纯文本须为空");
  assert.match(schedClip?.html || "", new RegExp(`data-elves-scheduled="1"[^>]*data-scheduled-at-ms="${futureMs}"`));

  // S2：serializeRichSkillSelection 补齐 .inline-compact[data-elves-compact="1"] 序列化支持
  const compactEl = makeChipEl(["inline-compact"], { "data-elves-compact": "1" }, "压缩");
  const compactClip = clipboardLib.serializeRichSkillSelection({
    collapsed: false,
    cloneContents: () => ({
      querySelector: () => compactEl,
      childNodes: [compactEl],
    }),
  });
  assert.equal(compactClip?.plain, "", "仅选中 inline-compact 时纯文本须为空");
  assert.match(compactClip?.html || "", /data-elves-compact="1"/);

  // S4：packages/elves-ui/src/index.ts 禁止通配导出或值级重导出加锁剪贴板原语
  const uiIndexSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/index.ts"), "utf8");
  assert.doesNotMatch(uiIndexSrc, /export\s+\*\s+from\s+["']\.\/lib\/clipboard["']/, "index.ts 禁止 export * from ./lib/clipboard 绕过加锁");
  const uiIndexClipboardBlock = uiIndexSrc.match(/export\s*\{[\s\S]*?\}\s*from\s*["']\.\/lib\/clipboard["'];/)?.[0] ?? "";
  assert.doesNotMatch(uiIndexClipboardBlock, /\b(?:isElvesClipboardHtml|mintClipboardHtml|writeClipboard)\b/, "index.ts 禁止值级重导出加锁函数");

  // UI-038 Stage 1：验证 isElvesClipboardHtml / mintClipboardHtml / writeClipboard、silent 失败不弹默认通知与空 plain 富徽章复制
  assert.equal(typeof clipboardLib.isElvesClipboardHtml, "function");
  assert.equal(typeof clipboardLib.mintClipboardHtml, "function");
  assert.equal(typeof clipboardLib.writeClipboard, "function");
  assert.equal(clipboardLib.isElvesClipboardHtml(goalClip?.html), true);
  assert.equal(clipboardLib.isElvesClipboardHtml(schedClip?.html), true);
  assert.equal(clipboardLib.isElvesClipboardHtml("typescript"), false);
  assert.equal(clipboardLib.mintClipboardHtml("<pre><code>x</code></pre>"), null);
  assert.equal(await clipboardLib.writeClipboard({ kind: "plain", text: "" }, { silent: true }), false);

  const defaultNotices = [];
  clipboardLib.setClipboardNotifier((msg, isError) => defaultNotices.push({ msg, isError }));
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const prevItemDesc = Object.getOwnPropertyDescriptor(globalThis, "ClipboardItem");
  try {
    // 1) silent: true 且未传 notify 时复制失败不得触发默认错误通知
    Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
    const silentFail = await clipboardLib.writeClipboard({ kind: "plain", text: "fail" }, { silent: true });
    assert.equal(silentFail, false);
    assert.equal(defaultNotices.length, 0, "silent: true 且未传 notify 时失败分支不得弹出默认错误通知");

    // 2) 富徽章空 plain（scheduledBadge）经 writeClipboard 正常写入 text/plain="" + text/html
    const writtenItems = [];
    class MockClipboardItem {
      constructor(data) {
        this.data = data;
      }
    }
    Object.defineProperty(globalThis, "ClipboardItem", { value: MockClipboardItem, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          async write(items) {
            writtenItems.push(...items);
          },
          async writeText() {},
        },
      },
      configurable: true,
      writable: true,
    });
    const mintedSched = clipboardLib.mintClipboardHtml(schedClip?.html);
    assert.ok(mintedSched);
    const badgeOk = await clipboardLib.writeClipboard({ kind: "elves-rich", plain: "", html: mintedSched }, { silent: true });
    assert.equal(badgeOk, true, "空 plain 的合法富徽章必须允许 writeClipboard 写入");
    assert.equal(writtenItems.length, 1);
    assert.equal(await writtenItems[0].data["text/plain"].text(), "");
    assert.equal(await writtenItems[0].data["text/html"].text(), mintedSched);
  } finally {
    clipboardLib.setClipboardNotifier(null);
    if (prevNavDesc) Object.defineProperty(globalThis, "navigator", prevNavDesc);
    else delete globalThis.navigator;
    if (prevItemDesc) Object.defineProperty(globalThis, "ClipboardItem", prevItemDesc);
    else delete globalThis.ClipboardItem;
  }
});

test("UI-003 指针焦点抑制、零 !important 及 W-10/15/16/19/20/21/22/24 规格守卫", () => {
  const parseUi = rel => parseTsxFile(path.join(REPO_ROOT, rel));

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

  // 2. W-10 Switch indeterminate 第三态 + HooksSection 联动（AST）
  const switchAst = parseUi("packages/elves-ui/src/primitives/Switch.tsx");
  const hooksAst = parseUi("apps/elves-workspace/src/pages/settings/extensions/HooksSection.tsx");
  assert.ok(findAstNodes(switchAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "indeterminate").length > 0);
  const assignRoleCheckbox =
    findAstNodes(
      switchAst.program,
      n => n.type === "AssignmentExpression" && getMemberPath(n.left) === "ariaOverrideProps.role" && unwrapTsExpr(n.right)?.value === "checkbox",
    ).length > 0;
  const assignAriaMixed =
    findAstNodes(
      switchAst.program,
      n =>
        n.type === "AssignmentExpression" &&
        n.left?.type === "MemberExpression" &&
        getMemberPath(n.left.object) === "ariaOverrideProps" &&
        unwrapTsExpr(n.left.property)?.value === "aria-checked" &&
        unwrapTsExpr(n.right)?.value === "mixed",
    ).length > 0;
  assert.equal(assignRoleCheckbox && assignAriaMixed, true, "Switch indeterminate 第三态须设置 role=checkbox 与 aria-checked=mixed");
  assert.ok(
    findJsxOpenings(hooksAst.program, "Switch").some(op => getMemberPath(getJsxAttr(op, "indeterminate")?.value?.expression) === "isDefault"),
    "HooksSection Switch 必须接入 indeterminate={isDefault}",
  );

  // 3. W-15 Spinner 星轨彗星全局 animationstart + visibilitychange 相位同步（AST）
  const spinnerAst = parseUi("packages/elves-ui/src/primitives/Spinner.tsx");
  const spinnerEventNames = new Set(
    findCalls(spinnerAst.program, p => Boolean(p?.endsWith(".addEventListener")))
      .map(call => unwrapTsExpr(call.arguments?.[0])?.value)
      .filter(Boolean),
  );
  assert.equal(spinnerEventNames.has("animationstart"), true);
  assert.equal(spinnerEventNames.has("visibilitychange"), true);
  assert.equal(spinnerEventNames.has("pageshow"), true);
  assert.equal(getExportedNames(spinnerAst.program).has("syncSpinnerAnimations"), true);

  // 4. W-16 FileIcons 共享文件/文件夹图标（AST 禁止 dangerouslySetInnerHTML）
  const fileIconsAst = parseUi("packages/elves-ui/src/components/FileIcons.tsx");
  assert.equal(getExportedNames(fileIconsAst.program).has("WORKSPACE_FILE_ICON_COLORS"), true);
  assert.ok(findAstNodes(fileIconsAst.program, n => n.type === "Literal" && n.value === "folderOpen").length > 0);
  const hasTabStrokeCond =
    findAstNodes(
      fileIconsAst.program,
      n =>
        n.type === "ConditionalExpression" &&
        getMemberPath(n.test) === "tab" &&
        unwrapTsExpr(n.consequent)?.value === 1.3 &&
        unwrapTsExpr(n.alternate)?.value === 1.35,
    ).length > 0;
  assert.equal(hasTabStrokeCond, true, "FileIcons 描边宽度须为 tab ? 1.3 : 1.35");
  assert.equal(
    findAstNodes(fileIconsAst.program, n => n.type === "JSXAttribute" && jsxNameOf(n.name) === "dangerouslySetInnerHTML").length,
    0,
    "FileIcons 代码禁止使用 dangerouslySetInnerHTML",
  );

  // 5. W-19 MobileScreen 互斥路由键清理（AST 核对数组元素）
  const mobileAst = parseUi("packages/elves-ui/src/primitives/MobileScreen.tsx");
  const mobileExports = getExportedNames(mobileAst.program);
  assert.equal(mobileExports.has("MOBILE_SCREEN_ROUTE_KEYS"), true);
  assert.equal(mobileExports.has("clearMobileScreenRoutes"), true);
  assert.equal(mobileExports.has("stripRelatedReturnToParent"), true);
  const routeKeysDecl = findAstNodes(
    mobileAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "MOBILE_SCREEN_ROUTE_KEYS",
  )[0];
  const routeKeys = collectStaticStrings(routeKeysDecl?.init);
  for (const key of ["elvesTools", "elvesFiles", "elvesTaskView", "elvesSubagentsView", "elvesSideCreation"]) {
    assert.equal(routeKeys.includes(key), true, `MOBILE_SCREEN_ROUTE_KEYS 须包含 ${key}`);
  }

  // 6. W-20/21/22/30 Select & PopoverMenu 规格 + 基线回归守卫（UIP-0021/0065/0085/0112/0201/0226/0251/0261/0276/0279）
  const popoverAst = parseUi("packages/elves-ui/src/primitives/PopoverMenu.tsx");
  const selectAst = parseUi("packages/elves-ui/src/primitives/Select.tsx");
  const popoverExports = getExportedNames(popoverAst.program);
  assert.ok(findAstNodes(popoverAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "descriptionPlacement").length > 0);
  assert.ok(findAstNodes(popoverAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "popupHelpAfterTitle").length > 0);
  const maxHDecl = findAstNodes(
    popoverAst.program,
    n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === "DEFAULT_POPUP_MAX_HEIGHT",
  )[0];
  assert.equal(unwrapTsExpr(maxHDecl?.init)?.value, 360);
  const hasPopupMaxHToken = ast => findJsxOpenings(ast.program).some(op => getJsxClassTokens(op).has("max-h-[min(360px,var(--popup-max-height,80dvh))]"));
  assert.equal(hasPopupMaxHToken(popoverAst), true);
  assert.equal(popoverExports.has("MenuButton"), true);
  assert.equal(popoverExports.has("resolveMenuPopupWidthStyle"), true);
  assert.ok(findAstNodes(popoverAst.program, n => n.type === "Identifier" && n.name === "savedScrollTopRef").length > 0);
  assert.ok(findAstNodes(popoverAst.program, n => n.type === "Identifier" && n.name === "isComposingRef").length > 0);

  assert.ok(findAstNodes(selectAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "descriptionPlacement").length > 0);
  assert.ok(findAstNodes(selectAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "popupHelpAfterTitle").length > 0);
  assert.ok(findAstNodes(selectAst.program, n => n.type === "TSPropertySignature" && n.key?.name === "popupAutoWidth").length > 0);
  assert.equal(hasPopupMaxHToken(selectAst), true);
  const selectWidthProps = findAstNodes(selectAst.program, n => n.type === "Property" && getPropertyKeyName(n.key, n.computed, true) === "--select-width");
  assert.ok(selectWidthProps.length > 0, "Select 须通过 --select-width CSS 变量驱动数字宽度");
  const hasNarrowSelectWidthFormula = selectWidthProps.some(prop => {
    const val = unwrapTsExpr(prop.value);
    if (val?.type !== "TemplateLiteral") return false;
    const quasis = (val.quasis || []).map(q => q?.value?.cooked ?? q?.value?.raw ?? "");
    const hasCalcPrefix = quasis[0]?.includes("calc(");
    const hasNarrowUnit = quasis.slice(1).some(text => /\*\s*var\(--ui-narrow-unit,\s*1px\)/.test(text));
    const hasWidthExpr = (val.expressions || []).some(expr => {
      const unwrapped = unwrapTsExpr(expr);
      return unwrapped?.type === "Identifier" && unwrapped.name === "width";
    });
    return Boolean(hasCalcPrefix && hasNarrowUnit && hasWidthExpr);
  });
  assert.equal(hasNarrowSelectWidthFormula, true, "Select 的 --select-width 必须保持 `calc(${width} * var(--ui-narrow-unit, 1px))` 窄屏缩放公式");
  assert.ok(
    findJsxOpenings(selectAst.program).some(op => getJsxClassTokens(op).has("w-[var(--select-width)]")),
    "Select 触发器须接入 w-[var(--select-width)]",
  );
  const hasInlineDescClass =
    findAstNodes(
      selectAst.program,
      n =>
        n.type === "ConditionalExpression" &&
        getMemberPath(n.test) === "isInlineDesc" &&
        unwrapTsExpr(n.consequent)?.value === "shrink-0" &&
        unwrapTsExpr(n.alternate)?.value === "min-w-0 [overflow-wrap:anywhere]",
    ).length > 0;
  assert.equal(hasInlineDescClass, true);
  const chevronIconOpen = findJsxOpenings(selectAst.program, "Icon").find(op => getJsxStaticAttrText(op, "name") === "chevronDown");
  assert.ok(chevronIconOpen, "Select 须渲染 chevronDown 图标");
  assert.equal(unwrapTsExpr(getJsxAttr(chevronIconOpen, "size")?.value?.expression)?.value, 12);
  assert.equal(getJsxClassTokens(chevronIconOpen).has("text-muted"), false, "UIP-0226/0279：Select 下拉箭头不得附加 text-muted");
  assert.ok(findAstNodes(selectAst.program, n => n.type === "Identifier" && n.name === "savedScrollTopRef").length > 0);
  assert.ok(findAstNodes(selectAst.program, n => n.type === "Identifier" && n.name === "isComposingRef").length > 0);

  // 7. W-24 全局方案 B 文本右键菜单与 @elves/ui 入口导出（AST getExportedNames）
  const textMenuExports = getExportedNames(parseUi("packages/elves-ui/src/components/TextContextMenu.tsx").program);
  const indexExports = getExportedNames(parseUi("packages/elves-ui/src/index.ts").program);
  const motionExports = getExportedNames(parseUi("packages/elves-ui/src/lib/motion.ts").program);
  const componentsIndexExports = getExportedNames(parseUi("packages/elves-ui/src/components/index.ts").program);
  for (const sym of ["installTextContextMenu", "GlobalTextContextMenu", "createImageContextMenuItems"]) {
    assert.equal(textMenuExports.has(sym), true, `TextContextMenu.tsx 必须导出 ${sym}`);
  }
  for (const sym of ["canAnimateMotion", "prefersReducedMotion", "waitForMotionEnd"]) {
    assert.equal(motionExports.has(sym), true, `packages/elves-ui/src/lib/motion.ts 必须唯一导出 ${sym}`);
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
    assert.equal(indexExports.has(sym), true, `packages/elves-ui/src/index.ts 必须导出 ${sym}`);
  }
  for (const sym of ["FileIcon", "GlobalTextContextMenu", "installTextContextMenu", "COMPACT_CONTEXT_MENU_MIN_WIDTH"]) {
    assert.equal(componentsIndexExports.has(sym), true, `packages/elves-ui/src/components/index.ts 必须导出 ${sym}`);
  }
});

test("UIP-0275 回归：Select 方向键/Home/End 同步迁移真实 DOM 焦点与 keyboard 模态、清除 hover 灰底及触屏/Android 搜索防抢焦", () => {
  const selectAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Select.tsx"));
  const getConstInit = name => {
    const decl = findAstNodes(selectAst.program, n => n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === name)[0];
    return decl?.init ?? null;
  };

  // 1) focusOptionAtIndex 必须切入 keyboard 模态、清除鼠标 hover 灰底并同步迁移真实 DOM 焦点到目标选项
  const focusHelperInit = getConstInit("focusOptionAtIndex");
  assert.ok(focusHelperInit, "Select.tsx 必须定义 focusOptionAtIndex 统一处理键盘导航落焦");
  const setsKeyboardModality =
    findAstNodes(
      focusHelperInit,
      n =>
        n.type === "AssignmentExpression" &&
        getMemberPath(n.left) === "document.documentElement.dataset.inputModality" &&
        unwrapTsExpr(n.right)?.value === "keyboard",
    ).length > 0;
  assert.equal(setsKeyboardModality, true, "键盘导航必须同步切入 keyboard 输入模态");
  assert.ok(
    findCalls(focusHelperInit, "setHoveredIndex").some(
      c => unwrapTsExpr(c.arguments?.[0])?.operator === "-" && unwrapTsExpr(c.arguments[0].argument)?.value === 1,
    ),
    "键盘导航必须清除鼠标 hover 灰底，保持焦点环与当前项合一",
  );
  assert.ok(
    findAstNodes(focusHelperInit, n => n.type === "MemberExpression" && getMemberPath(n.object) === "optionRefs.current").length > 0,
    "必须定位目标选项真实 DOM 按钮引用",
  );
  assert.ok(
    findCalls(focusHelperInit, p => Boolean(p?.endsWith(".focus"))).some(
      c => unwrapTsExpr(getObjProp(c.arguments?.[0], "preventScroll")?.value)?.value === true,
    ),
    "必须同步迁移真实 DOM 焦点到目标选项",
  );
  assert.ok(
    findCalls(focusHelperInit, p => Boolean(p?.endsWith(".scrollIntoView"))).some(
      c => unwrapTsExpr(getObjProp(c.arguments?.[0], "block")?.value)?.value === "nearest",
    ),
    "迁移焦点后必须就近滚入可视区",
  );

  // 2) handlePopupKeyDown 的 ArrowDown/ArrowUp/Home/End 均须经 focusOptionAtIndex 迁移焦点，且不再使用虚拟键盘灰底状态
  const keyDownInit = getConstInit("handlePopupKeyDown");
  assert.ok(keyDownInit, "Select.tsx 必须包含 handlePopupKeyDown");
  for (const keyName of ["ArrowDown", "ArrowUp", "Home", "End"]) {
    const branch = findAstNodes(
      keyDownInit,
      n =>
        n.type === "IfStatement" &&
        findAstNodes(n.test, t => t.type === "BinaryExpression" && getMemberPath(t.left) === "event.key" && unwrapTsExpr(t.right)?.value === keyName).length >
          0,
    )[0];
    assert.ok(branch, `handlePopupKeyDown 必须处理 ${keyName}`);
    if (keyName === "Home" || keyName === "End") {
      assert.ok(
        findAstNodes(branch.test, t => t.type === "UnaryExpression" && t.operator === "!" && t.argument?.name === "isSearchFocused").length > 0,
        `${keyName} 仅在搜索框未聚焦时接管选项导航`,
      );
    }
    assert.ok(findCalls(branch.consequent, "focusOptionAtIndex").length > 0, `${keyName} 分支须经 focusOptionAtIndex 迁移焦点`);
  }
  assert.equal(
    findAstNodes(selectAst.program, n => n.type === "Identifier" && n.name === "highlightVisualActive").length,
    0,
    "不得再使用会给键盘导航叠加灰底的 highlightVisualActive",
  );

  // 3) 鼠标悬停仅在桌面表面（UI-045 单一真源 isDesktopUiSurface）生效，移动端不残留灰底，移出 listbox 必须无条件清零
  const finePointerFn = findAstNodes(selectAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "canHoverFinePointer")[0];
  assert.ok(
    finePointerFn && findCalls(finePointerFn.body, "isDesktopUiSurface").length > 0,
    "canHoverFinePointer 须委托 deviceSurface 单一真源 isDesktopUiSurface()",
  );
  const hasGuardedMouseEnter = findJsxOpenings(selectAst.program).some(op => {
    const fn = unwrapTsExpr(getJsxAttr(op, "onMouseEnter")?.value?.expression);
    return (
      fn &&
      findAstNodes(
        fn,
        n => n.type === "IfStatement" && findCalls(n.test, "canHoverFinePointer").length > 0 && findCalls(n.consequent, "setHoveredIndex").length > 0,
      ).length > 0
    );
  });
  assert.equal(hasGuardedMouseEnter, true, "选项 onMouseEnter 须经 canHoverFinePointer() 守卫");
  const hasClearMouseLeave = findJsxOpenings(selectAst.program).some(op => {
    if (getJsxStaticAttrText(op, "role") !== "listbox") return false;
    const fn = unwrapTsExpr(getJsxAttr(op, "onMouseLeave")?.value?.expression);
    return (
      fn && findCalls(fn, "setHoveredIndex").some(c => unwrapTsExpr(c.arguments?.[0])?.operator === "-" && unwrapTsExpr(c.arguments[0].argument)?.value === 1)
    );
  });
  assert.equal(hasClearMouseLeave, true, "移出 listbox 须无条件清零 hoveredIndex");

  // 4) Android 容器与移动端表面展开不自动聚焦搜索框（UI-045 统一委托 isDesktopUiSurface / deviceSurface.ts）；initialFocus 精准聚焦当前目标选项而非默认首元素
  const autoFocusFn = findAstNodes(selectAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "canAutoFocusSearchOnOpen")[0];
  assert.ok(autoFocusFn && findCalls(autoFocusFn.body, "isDesktopUiSurface").length > 0, "canAutoFocusSearchOnOpen 须委托 isDesktopUiSurface()");
  const deviceSurfaceAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/lib/deviceSurface.ts"));
  const detectAndroidFn = findAstNodes(deviceSurfaceAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "detectRuntimeAndroidContainer")[0];
  assert.ok(detectAndroidFn, "deviceSurface.ts 必须定义 detectRuntimeAndroidContainer");
  assert.ok(findAstNodes(detectAndroidFn.body, n => getMemberPath(n)?.includes("ElvesAndroid")).length > 0, "deviceSurface.ts 须保留 ElvesAndroid 桥识别");
  assert.ok(
    findAstNodes(
      detectAndroidFn.body,
      n => n.type === "BinaryExpression" && getMemberPath(n.left)?.endsWith("dataset.platform") && unwrapTsExpr(n.right)?.value === "android",
    ).length > 0,
    "deviceSurface.ts 须保留 dataset.platform === 'android' 识别",
  );
  assert.ok(
    findAstNodes(detectAndroidFn.body, n => n.type === "Literal" && n.regex?.pattern === "ElvesAndroid").length > 0,
    "deviceSurface.ts 须保留 /ElvesAndroid/i UA 识别",
  );
  const searchOpenGuard =
    findAstNodes(
      selectAst.program,
      n =>
        n.type === "IfStatement" &&
        findAstNodes(
          n.test,
          t => t.type === "BinaryExpression" && t.operator === "!==" && t.left?.name === "openType" && unwrapTsExpr(t.right)?.value === "touch",
        ).length > 0 &&
        findCalls(n.test, "canAutoFocusSearchOnOpen").length > 0,
    ).length > 0;
  assert.equal(searchOpenGuard, true, "触屏或 Android 展开不得自动聚焦搜索框");
  assert.ok(
    findJsxOpenings(selectAst.program).some(op => getMemberPath(getJsxAttr(op, "initialFocus")?.value?.expression) === "resolveInitialFocus"),
    "BasePopover.Popup 须接入 initialFocus={resolveInitialFocus}",
  );
});

test('UIP-0292 回归：ContainerDialog 支持 closeIconVariant="baseline" 还原 24×24 关闭图标，且默认保持 16×16 守护 UIP-0225 与代理管理器', () => {
  const dialogAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Dialog.tsx"));
  const iconAst = parseTsxFile(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Icon.tsx"));

  // 1) 类型联合与默认参数
  const variantType = findAstNodes(dialogAst.program, n => n.type === "TSTypeAliasDeclaration" && n.id?.name === "DialogCloseIconVariant")[0];
  const unionValues = (variantType?.typeAnnotation?.types ?? []).map(t => t?.literal?.value);
  assert.deepEqual(unionValues, ["default", "baseline"], 'DialogCloseIconVariant 须为 "default" | "baseline"');
  assert.ok(
    findAstNodes(
      dialogAst.program,
      n =>
        n.type === "TSPropertySignature" && n.key?.name === "closeIconVariant" && n.typeAnnotation?.typeAnnotation?.typeName?.name === "DialogCloseIconVariant",
    ).length > 0,
    "ContainerDialogProps 须声明 closeIconVariant?: DialogCloseIconVariant",
  );
  const containerFn = findAstNodes(dialogAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "ContainerDialog")[0];
  const hasDefaultVariantParam =
    findAstNodes(
      containerFn?.params?.[0],
      n => n.type === "AssignmentPattern" && n.left?.name === "closeIconVariant" && unwrapTsExpr(n.right)?.value === "default",
    ).length > 0;
  assert.equal(hasDefaultVariantParam, true, 'ContainerDialog closeIconVariant 默认值必须为 "default"');

  // 2) CloseCrossIcon 分支：baseline 复用 Icon(close)，default 保持 16×16 SVG
  const closeCrossFn = findAstNodes(dialogAst.program, n => n.type === "FunctionDeclaration" && n.id?.name === "CloseCrossIcon")[0];
  assert.ok(closeCrossFn, "Dialog.tsx 必须定义 CloseCrossIcon");
  const baselineIf = findAstNodes(
    closeCrossFn.body,
    n => n.type === "IfStatement" && n.test?.type === "BinaryExpression" && n.test.left?.name === "variant" && unwrapTsExpr(n.test.right)?.value === "baseline",
  )[0];
  const baselineIcon = baselineIf && findJsxOpenings(baselineIf.consequent, "Icon")[0];
  assert.ok(baselineIcon, "baseline 分支必须渲染统一 Icon(close)");
  assert.equal(getJsxStaticAttrText(baselineIcon, "name"), "close");
  assert.equal(getMemberPath(getJsxAttr(baselineIcon, "size")?.value?.expression), "size");

  const defaultSvg = findJsxOpenings(closeCrossFn.body, "svg")[0];
  assert.ok(defaultSvg, "default 分支必须保留 16×16 svg");
  assert.equal(getJsxStaticAttrText(defaultSvg, "viewBox"), "0 0 16 16");
  const defaultPath = findJsxOpenings(closeCrossFn.body, "path")[0];
  assert.equal(getJsxStaticAttrText(defaultPath, "d"), "m4 4 8 8M12 4l-8 8", "默认 default 变体必须保持 UIP-0225 / 代理管理器 16×16 路径");

  const closeUsage = findJsxOpenings(containerFn.body, "CloseCrossIcon")[0];
  assert.ok(closeUsage, "ContainerDialog 须渲染 CloseCrossIcon");
  assert.equal(unwrapTsExpr(getJsxAttr(closeUsage, "size")?.value?.expression)?.value, 16);
  assert.equal(getMemberPath(getJsxAttr(closeUsage, "variant")?.value?.expression), "display.closeIconVariant");

  const closeIconProp = findAstNodes(iconAst.program, n => n.type === "Property" && !n.computed && n.key?.name === "close")[0];
  const closeIconPath = closeIconProp && findJsxOpenings(closeIconProp.value, "path")[0];
  assert.equal(getJsxStaticAttrText(closeIconPath, "d"), "m6 6 12 12M18 6 6 18", "Icon(close) 必须保留 24×24 路径");
});

// LP-0226：旧用例参考 scripts/conversation-pane-dom.test.mjs:5963「真实浏览器验证（OPT-002）：全部菜单组件与日期时间浮层统一 120ms 关闭淡出、逻辑即时关闭、重开无残留且尊重减少动态」
test("LP-0226：OPT-002 ComposerAutocompleteMenu 0ms 打开、120ms 关闭淡出、重开复位与 prefers-reduced-motion 立即卸载", async () => {
  const { rmSync } = await import("node:fs");
  const os = await import("node:os");
  const React = (await import("react")).default;
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createServer } = await import("vite");
  const cacheDir = path.join(os.tmpdir(), `elves-vite-phase2-menu-${process.pid}-${Date.now()}`);
  const viteServer = await createServer({
    configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
    root: path.join(REPO_ROOT, "apps/elves-workspace"),
    cacheDir,
    server: { middlewareMode: true, ws: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const mod = await viteServer.ssrLoadModule("/src/workspace/conversation/ComposerAutocompleteMenu.tsx");
    const slashQuery = { trigger: "/", query: "co", start: 0, end: 3 };
    const atQuery = { trigger: "@", query: "app", start: 0, end: 4 };

    // 1) 渲染契约：打开态挂接 .elves-menu-popup 与 data-side="top"；退场态立即剥离 id、标 ui-menu-closing / data-menu-closing="true" / aria-hidden="true" / pointer-events-none
    const openHtml = renderToStaticMarkup(
      React.createElement(mod.ComposerAutocompleteMenu, {
        menuId: "composer-ac-opt002",
        activeQuery: slashQuery,
        slashItems: [{ id: "compact", name: "compact", kind: "command", description: "压缩上下文" }],
        activeIndex: 0,
        onActiveIndexChange() {},
        onSelectSlashItem() {},
        onSelectFileMention() {},
      }),
    );
    const openRootTag = openHtml.match(/^<div\b[^>]*>/)?.[0] ?? "";
    assert.equal(/class="[^"]*elves-menu-popup[^"]*skill-menu/.test(openRootTag), true, "打开态必须挂载 .elves-menu-popup 复用 0ms 开 / 120ms 退场样式");
    assert.equal(/data-side="top"/.test(openRootTag), true, "向上弹出的补全菜单必须声明 data-side=top 保持朝触发源轻位移退场");
    assert.equal(/id="composer-ac-opt002"/.test(openRootTag), true);
    assert.equal(/ui-menu-closing|data-menu-closing="true"|aria-hidden="true"/.test(openRootTag), false);

    assert.equal(
      typeof mod.resolveAutocompleteMenuVisibilityTransition,
      "function",
      "ComposerAutocompleteMenu 必须导出 resolveAutocompleteMenuVisibilityTransition 驱动 0ms 打开 / 120ms 退场状态机",
    );

    // 2) 0ms 打开：立即显示且不进入退场态
    const opened = mod.resolveAutocompleteMenuVisibilityTransition({ activeQuery: slashQuery, prevRenderedQuery: null, reducedMotion: false });
    assert.equal(opened.renderedQuery, slashQuery);
    assert.equal(opened.closing, false);
    assert.equal(opened.shouldScheduleClose, false);

    // 3) 关闭：逻辑态立即切出，视觉节点保持冻结并进入 120ms 退场
    const closingState = mod.resolveAutocompleteMenuVisibilityTransition({ activeQuery: null, prevRenderedQuery: slashQuery, reducedMotion: false });
    assert.equal(closingState.renderedQuery, slashQuery, "关闭期间应保留最后一次打开的查询快照防止淡出首帧塌陷");
    assert.equal(closingState.closing, true, "关闭瞬间必须进入 closing 退场态");
    assert.equal(closingState.shouldScheduleClose, true);
    assert.equal(closingState.exitDurationMs, 120, "斜杠/文件补全菜单关闭淡出时长必须严格为 120ms");

    // 4) 淡出中途快速重开：立即复位为新查询，不残留旧退场态
    const reopened = mod.resolveAutocompleteMenuVisibilityTransition({ activeQuery: atQuery, prevRenderedQuery: slashQuery, reducedMotion: false });
    assert.equal(reopened.renderedQuery, atQuery);
    assert.equal(reopened.closing, false);
    assert.equal(reopened.shouldScheduleClose, false);

    // 5) prefers-reduced-motion: reduce 关闭：立即卸载不等待 120ms
    const reduced = mod.resolveAutocompleteMenuVisibilityTransition({ activeQuery: null, prevRenderedQuery: slashQuery, reducedMotion: true });
    assert.equal(reduced.renderedQuery, null, "减少动态模式下关闭必须立即卸载");
    assert.equal(reduced.closing, false);
    assert.equal(reduced.shouldScheduleClose, false);

    assert.equal(typeof mod.buildAutocompleteMenuSurfaceAttrs, "function", "必须导出 buildAutocompleteMenuSurfaceAttrs 统一控制开关态属性");
    const closingAttrs = mod.buildAutocompleteMenuSurfaceAttrs({ menuId: "composer-ac-opt002", isSlash: true, closing: true });
    assert.equal(closingAttrs.id, undefined, "进入 120ms 退场瞬间必须立即剥离逻辑 id");
    assert.equal(closingAttrs["aria-hidden"], "true", "退场期间必须立即标记 aria-hidden=true");
    assert.equal(closingAttrs["data-menu-closing"], "true");
    assert.equal(closingAttrs.inert, true, "退场期间必须立即标记 inert 禁止交互");
    assert.equal(/ui-menu-closing/.test(closingAttrs.closingClassName), true);
    assert.equal(/pointer-events-none/.test(closingAttrs.closingClassName), true);

    // 6) workspace.css 与相关菜单样式守卫：0ms 打开（transition:none）、120ms Ease-In 退场与 pointer-events:none
    const workspaceCss = loadUiStylesheet("ui-workspace");
    assert.ok(workspaceCss.hasDeclaration(".elves-menu-popup", "transition", "none"), ".elves-menu-popup 打开不得附带入场过渡");
    assert.ok(workspaceCss.hasDeclaration('.elves-menu-popup.ui-menu-closing[data-menu-closing="true"]', "pointer-events", "none"));
    assert.ok(workspaceCss.hasDeclaration('.elves-menu-popup.ui-menu-closing[data-menu-closing="true"]', "opacity", "0"));
  } finally {
    await viteServer.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

const uiPrimitivesLoader = {
  promise: null,
  viteServer: null,
  cacheDir: null,
  async load() {
    if (!this.promise) {
      this.promise = (async () => {
        const os = await import("node:os");
        const { createServer } = await import("vite");
        this.cacheDir = path.join(os.tmpdir(), `elves-vite-lpk-ui-prim-${process.pid}-${Date.now()}`);
        this.viteServer = await createServer({
          configFile: path.join(REPO_ROOT, "apps/elves-workspace/vite.config.ts"),
          root: path.join(REPO_ROOT, "apps/elves-workspace"),
          cacheDir: this.cacheDir,
          server: { middlewareMode: true, ws: false },
          appType: "custom",
          logLevel: "error",
          optimizeDeps: { noDiscovery: true },
        });
        const React = (await import("react")).default;
        const { renderToStaticMarkup } = await import("react-dom/server");
        const loadUi = rel => this.viteServer.ssrLoadModule(path.join(REPO_ROOT, rel));
        return { React, renderToStaticMarkup, loadUi };
      })();
    }
    return this.promise;
  },
  async close() {
    const { rmSync } = await import("node:fs");
    if (this.viteServer) {
      await this.viteServer.close();
      this.viteServer = null;
    }
    if (this.cacheDir) {
      rmSync(this.cacheDir, { recursive: true, force: true });
      this.cacheDir = null;
    }
    this.promise = null;
  },
};

test.after(async () => {
  await uiPrimitivesLoader.close();
});

// LP-0801：旧用例参考 scripts/harness-ui-state/12-instances-ui-components.case.mjs:2744-2825（createButton 禁用与 aria-busy 点击拦截）
test("LP-0801：Button 点击守卫在 disabled / loading / 外部仅传 aria-busy=true 或运行时 aria-busy=true 时均拦截点击", async () => {
  const { loadUi } = await uiPrimitivesLoader.load();
  const { Button } = await loadUi("packages/elves-ui/src/primitives/Button.tsx");

  const makeClickEvent = (domAriaBusy = null) => {
    let prevented = false;
    let stopped = false;
    return {
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      currentTarget: {
        getAttribute(name) {
          return name === "aria-busy" ? domAriaBusy : null;
        },
      },
      get prevented() {
        return prevented;
      },
      get stopped() {
        return stopped;
      },
    };
  };

  // 1) 普通可用按钮触发 onClick
  let clicks = 0;
  const enabledEl = Button({
    variant: "primary",
    size: "md",
    children: "保存",
    onClick: () => {
      clicks += 1;
    },
  });
  const enabledEv = makeClickEvent();
  enabledEl.props.onClick(enabledEv);
  assert.equal(clicks, 1);
  assert.equal(enabledEv.prevented, false);

  // 2) disabled=true 拦截点击
  const disabledEl = Button({
    disabled: true,
    children: "保存",
    onClick: () => {
      clicks += 1;
    },
  });
  const disabledEv = makeClickEvent();
  disabledEl.props.onClick(disabledEv);
  assert.equal(clicks, 1, "禁用按钮必须拦截点击回调");
  assert.equal(disabledEl.props.disabled, true);
  assert.equal(disabledEv.prevented, true);

  // 3) loading=true 拦截点击且置 aria-busy="true"
  const loadingEl = Button({
    loading: true,
    children: "保存",
    onClick: () => {
      clicks += 1;
    },
  });
  const loadingEv = makeClickEvent("true");
  loadingEl.props.onClick(loadingEv);
  assert.equal(clicks, 1, "Loading 中按钮禁止重复触发 onClick");
  assert.equal(loadingEl.props["aria-busy"], "true");
  assert.equal(loadingEl.props.disabled, true);

  // 4) 仅通过外部 prop 传 aria-busy="true"（未传 loading/disabled）必须拦截点击
  const busyPropEl = Button({
    "aria-busy": "true",
    children: "刷新",
    onClick: () => {
      clicks += 1;
    },
  });
  assert.equal(busyPropEl.props["aria-busy"], "true");
  assert.equal(busyPropEl.props.disabled, false);
  const busyPropEv = makeClickEvent("true");
  busyPropEl.props.onClick(busyPropEv);
  assert.equal(clicks, 1, '仅传 aria-busy="true" 的按钮必须拦截点击');
  assert.equal(busyPropEv.prevented, true);
  assert.equal(busyPropEv.stopped, true);

  // 5) 节点在运行时被外部置为 aria-busy="true" 时同样拦截点击
  const runtimeBusyEl = Button({
    children: "提交",
    onClick: () => {
      clicks += 1;
    },
  });
  const runtimeBusyEv = makeClickEvent("true");
  runtimeBusyEl.props.onClick(runtimeBusyEv);
  assert.equal(clicks, 1, '运行时 DOM 属性 aria-busy="true" 的按钮必须拦截点击');
  assert.equal(runtimeBusyEv.prevented, true);
  assert.equal(runtimeBusyEv.stopped, true);
});

// LP-0806：旧用例参考 scripts/harness-ui-state/12-instances-ui-components.case.mjs:3551（.ui-datetime-input 与 Alt+ArrowDown 键盘模态联动）
test("LP-0806：DateTimePicker icon 模式输入框保留 ui-datetime-input 类名并与 Alt+ArrowDown 键盘导航模态联动", async () => {
  const { React, renderToStaticMarkup, loadUi } = await uiPrimitivesLoader.load();
  const { DateTimePicker } = await loadUi("packages/elves-ui/src/components/DateTimePicker.tsx");
  const { isKeyboardNavigationKey } = await loadUi("packages/elves-ui/src/components/TextContextMenu.tsx");

  const iconHtml = renderToStaticMarkup(
    React.createElement(DateTimePicker, {
      id: "dt-lp0806",
      triggerMode: "icon",
      ariaLabel: "发送时间",
      value: null,
      onChange() {},
    }),
  );
  const inputTag = iconHtml.match(/<input\b[^>]*>/)?.[0] ?? "";
  assert.ok(inputTag, "icon 模式必须渲染文本输入框");
  const classMatch = inputTag.match(/\bclass="([^"]*)"/);
  const classTokens = (classMatch?.[1] ?? "").split(/\s+/).filter(Boolean);
  assert.equal(classTokens.includes("ui-datetime-input"), true, "icon 模式输入框必须包含 ui-datetime-input 类名");

  const fakeInputTarget = {
    tagName: "INPUT",
    type: "text",
    classList: {
      contains(name) {
        return classTokens.includes(name);
      },
    },
  };
  assert.equal(
    isKeyboardNavigationKey({
      key: "ArrowDown",
      altKey: true,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      target: fakeInputTarget,
    }),
    true,
    "icon 模式输入框按 Alt+ArrowDown 必须被 isKeyboardNavigationKey 识别以切入 keyboard 模态",
  );

  // trigger 模式保持整块触发器按钮与 dialog 语义
  const triggerHtml = renderToStaticMarkup(
    React.createElement(DateTimePicker, {
      id: "dt-lp0806-trigger",
      triggerMode: "trigger",
      mode: "date",
      ariaLabel: "开始日期",
      value: null,
      onChange() {},
    }),
  );
  assert.equal(/data-trigger-mode="trigger"/.test(triggerHtml), true);
  assert.equal(/aria-haspopup="dialog"/.test(triggerHtml), true);
});

function createMinimalHookRunner(React) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals && "H" in internals, "当前 React 19 环境须提供 Hook dispatcher");
  const refSlot = { current: undefined };
  let hasMountedRef = false;
  let pendingLayoutEffect = null;
  return {
    render(fn) {
      pendingLayoutEffect = null;
      const prevDispatcher = internals.H;
      internals.H = {
        useRef(initial) {
          if (!hasMountedRef) {
            refSlot.current = initial;
            hasMountedRef = true;
          }
          return refSlot;
        },
        useLayoutEffect(effect) {
          pendingLayoutEffect = effect;
        },
      };
      try {
        return fn();
      } finally {
        internals.H = prevDispatcher;
      }
    },
    commit() {
      if (typeof pendingLayoutEffect === "function") pendingLayoutEffect();
    },
  };
}

// LP-0807：旧实现参考 ui/dialog.js:100-187（ContainerDialog 默认禁止点击遮罩关闭 + 子浮层展开时拦截外层遮罩关闭）
test("LP-0807：ContainerDialog 默认 closeOnBackdropClick=false 且 BackdropDismissGuard 在子菜单展开时拦截外层遮罩关闭", async () => {
  const { React, loadUi } = await uiPrimitivesLoader.load();
  const { ContainerDialog, createBackdropDismissGuard, hasActiveMenuPopup } = await loadUi("packages/elves-ui/src/primitives/Dialog.tsx");
  const defaultRunner = createMinimalHookRunner(React);
  const explicitRunner = createMinimalHookRunner(React);

  // 1) ContainerDialog 默认禁用点击遮罩关闭（与旧 createModalDialog closeOnBackdrop=false 一致）
  const defaultDialogEl = defaultRunner.render(() =>
    ContainerDialog({
      open: true,
      title: "重命名侧边会话",
      children: "表单内容",
    }),
  );
  assert.equal(defaultDialogEl.props.disablePointerDismissal, true, "ContainerDialog 默认不得允许点击遮罩关闭");

  // 2) 显式传入 closeOnBackdropClick={true} 允许点击遮罩关闭
  const explicitBackdropEl = explicitRunner.render(() =>
    ContainerDialog({
      open: true,
      title: "默认提示词",
      closeOnBackdropClick: true,
      children: "只读内容",
    }),
  );
  assert.equal(explicitBackdropEl.props.disablePointerDismissal, false, "显式 closeOnBackdropClick=true 时应允许点击遮罩关闭");

  // 3) hasActiveMenuPopup 检测独立 Portal 中的活动 .elves-menu-popup（排除退场态）
  assert.equal(typeof hasActiveMenuPopup, "function", "Dialog.tsx 必须导出 hasActiveMenuPopup 供遮罩守卫与测试复用");
  assert.equal(
    hasActiveMenuPopup({
      querySelector(sel) {
        assert.equal(
          /\.elves-menu-popup:not\(\[data-ending-style\]\):not\(\.ui-menu-closing\):not\(\[aria-hidden="true"\]\)/.test(sel),
          true,
          "hasActiveMenuPopup 必须查询非退场态 .elves-menu-popup",
        );
        return { tagName: "DIV" };
      },
    }),
    true,
  );
  assert.equal(hasActiveMenuPopup({ querySelector: () => null }), false);

  // 4) BackdropDismissGuard 在子菜单打开时阻断单指左键遮罩点击，关闭后恢复正常遮罩关闭
  assert.equal(typeof createBackdropDismissGuard, "function", "Dialog.tsx 必须导出 createBackdropDismissGuard");
  let popupOpen = true;
  const guard = createBackdropDismissGuard({ hasOpenPopup: () => popupOpen });
  const backdropTarget = { id: "backdrop" };
  guard.handleBackdropPointerDown({
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 20,
    clientY: 20,
    target: backdropTarget,
    currentTarget: backdropTarget,
  });
  guard.handleBackdropPointerUp({
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 20,
    clientY: 20,
    target: backdropTarget,
    currentTarget: backdropTarget,
  });
  assert.equal(guard.shouldCancelOutsidePress(), true, "子浮层打开时点击外层遮罩必须拦截关闭外层弹窗");

  // 即便未经过 backdrop pointerdown（Base UI 直接触发 outside-press），子浮层仍打开时也必须拦截
  assert.equal(guard.shouldCancelOutsidePress(), true, "子浮层仍打开时 outside-press 必须被拦截");

  // 子浮层关闭后，纯粹遮罩左键点击允许关闭
  popupOpen = false;
  guard.reset();
  guard.handleBackdropPointerDown({
    pointerId: 2,
    pointerType: "mouse",
    button: 0,
    clientX: 30,
    clientY: 30,
    target: backdropTarget,
    currentTarget: backdropTarget,
  });
  guard.handleBackdropPointerUp({
    pointerId: 2,
    pointerType: "mouse",
    button: 0,
    clientX: 32,
    clientY: 31,
    target: backdropTarget,
    currentTarget: backdropTarget,
  });
  assert.equal(guard.shouldCancelOutsidePress(), false, "无子浮层且单指左键短距点击遮罩应允许关闭");
});

// LP-0820：旧实现参考 ui/popup.js:313-323,411-447,467（Tab 往返与越界关闭、单字符首字母快跳、搜索默认无障碍标签与 pointerdown 选区保护）
test("LP-0820：弹出菜单 Tab 往返/关闭、单字符首字母快跳、搜索默认标签与 ContextMenu pointerdown 选区保护", async () => {
  const { loadUi } = await uiPrimitivesLoader.load();
  const popoverMod = await loadUi("packages/elves-ui/src/primitives/PopoverMenu.tsx");
  const selectMod = await loadUi("packages/elves-ui/src/primitives/Select.tsx");
  const cmSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");
  const selectSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Select.tsx"), "utf8");
  const popoverSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/PopoverMenu.tsx"), "utf8");

  assert.equal(typeof popoverMod.resolvePopupTabNavigation, "function", "PopoverMenu 必须导出 resolvePopupTabNavigation");
  assert.equal(typeof popoverMod.findTypeaheadOptionIndex, "function", "PopoverMenu 必须导出 findTypeaheadOptionIndex");

  // 1) Tab / Shift+Tab 在搜索框 <-> 清除按钮 <-> 帮助链接间往返，越界则关闭弹层
  const searchInput = { tagName: "INPUT" };
  const clearBtn = { tagName: "BUTTON", hidden: false, disabled: false };
  const helpLink = { tagName: "A" };
  const lastOpt = { tagName: "BUTTON", disabled: false };

  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: searchInput,
      shiftKey: false,
      searchInput,
      clearButton: clearBtn,
      helpLink,
      lastOption: lastOpt,
    }),
    { action: "focus", element: clearBtn },
    "搜索框按 Tab 且存在可见清除按钮时应切到清除按钮",
  );
  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: clearBtn,
      shiftKey: true,
      searchInput,
      clearButton: clearBtn,
      helpLink,
      lastOption: lastOpt,
    }),
    { action: "focus", element: searchInput },
    "清除按钮按 Shift+Tab 应返回搜索框",
  );
  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: clearBtn,
      shiftKey: false,
      searchInput,
      clearButton: clearBtn,
      helpLink,
      lastOption: lastOpt,
    }),
    { action: "focus", element: helpLink },
    "非帮助链接按 Tab 且存在帮助链接时应切到帮助链接",
  );
  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: helpLink,
      shiftKey: true,
      searchInput,
      clearButton: clearBtn,
      helpLink,
      lastOption: lastOpt,
    }),
    { action: "focus", element: lastOpt },
    "帮助链接按 Shift+Tab 应回退到末项可用选项",
  );
  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: helpLink,
      shiftKey: true,
      searchInput,
      clearButton: clearBtn,
      helpLink,
      lastOption: null,
    }),
    { action: "focus", element: clearBtn },
    "帮助链接按 Shift+Tab 无末项时回退到清除按钮",
  );
  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: helpLink,
      shiftKey: false,
      searchInput,
      clearButton: clearBtn,
      helpLink,
      lastOption: lastOpt,
    }),
    { action: "close" },
    "帮助链接按 Tab 到达边界应关闭弹层",
  );
  assert.deepEqual(
    popoverMod.resolvePopupTabNavigation({
      target: searchInput,
      shiftKey: true,
      searchInput,
      clearButton: null,
      helpLink: null,
      lastOption: lastOpt,
    }),
    { action: "close" },
    "搜索框按 Shift+Tab 越界应关闭弹层",
  );

  // 2) 单字符首字母快跳：大小写不敏感、循环查找、跳过禁用项、忽略修饰键/空格/搜索区内按键
  const opts = [
    { label: "Alpha", disabled: false },
    { label: "beta", disabled: true },
    { label: "Bravo", disabled: false },
    { label: "charlie", disabled: false },
    { label: "Apex", disabled: false },
  ];
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, "b", -1), 2, "跳过禁用的 beta 命中 Bravo");
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, "a", 0), 4, "从 Alpha 之后继续查找命中 Apex");
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, "a", 4), 0, "从末项循环回绕命中 Alpha");
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, "a", 0, { ctrlKey: true }), -1, "Ctrl 组合键不触发首字母快跳");
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, "a", 0, { metaKey: true }), -1, "Meta 组合键不触发首字母快跳");
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, " ", 0), -1, "空格不触发首字母快跳");
  assert.equal(popoverMod.findTypeaheadOptionIndex(opts, "a", 0, { inSearchWrap: true }), -1, "搜索区内按键不触发首字母快跳");

  // 3) 项目选择（searchLabelOnly）默认搜索无障碍标签对齐「搜索可选项目」，且 Select / PopoverMenu 均接入 Tab 与首字母快跳
  assert.equal(typeof selectMod.resolveSelectSearchLabel, "function", "Select.tsx 必须导出 resolveSelectSearchLabel");
  assert.equal(selectMod.resolveSelectSearchLabel(undefined, true), "搜索可选项目", "项目选择搜索框默认无障碍标签应为「搜索可选项目」");
  assert.equal(selectMod.resolveSelectSearchLabel(undefined, false), "搜索选项");
  assert.equal(selectMod.resolveSelectSearchLabel("自定义搜索", true), "自定义搜索");
  assert.equal(selectSrc.includes("aria-label={resolvedSearchLabel}"), true, "Select SearchInput 必须使用 resolvedSearchLabel");
  assert.equal(selectSrc.includes("resolvePopupTabNavigation("), true, "Select 必须接入 resolvePopupTabNavigation");
  assert.equal(selectSrc.includes("findTypeaheadOptionIndex("), true, "Select 必须接入 findTypeaheadOptionIndex");
  assert.equal(popoverSrc.includes("resolvePopupTabNavigation("), true, "PopoverMenu 必须接入 resolvePopupTabNavigation");
  assert.equal(popoverSrc.includes("findTypeaheadOptionIndex("), true, "PopoverMenu 必须接入 findTypeaheadOptionIndex");

  // 4) ContextMenu 同时绑定 onPointerDown 记录 lastPointerType 并阻止非 INPUT 目标抢焦保护选区
  assert.equal(/lastPointerTypeRef/.test(cmSrc), true, "ContextMenu 必须通过 lastPointerTypeRef 记录最近一次指针按下类型");
  assert.equal(/onPointerDown=/.test(cmSrc), true, "ContextMenu 必须绑定 onPointerDown 保护选区并记录指针类型");
});

// LP-0821：旧用例参考 scripts/harness-ui-state/03-files-subagents-filters.case.mjs:3508-3557（空状态区分、触屏/鼠标子菜单点击、悬停 120ms 防抖与异步子菜单原地重试）
test("LP-0821：Select 空态区分无项目与无搜索匹配、ContextMenu 桌面/触屏子菜单切换与异步失败原地重试", async () => {
  const { loadUi } = await uiPrimitivesLoader.load();
  const selectMod = await loadUi("packages/elves-ui/src/primitives/Select.tsx");
  const cmMod = await loadUi("packages/elves-ui/src/components/ContextMenu.tsx");
  const selectSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/primitives/Select.tsx"), "utf8");
  const cmSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");

  // 1) Select 空态区分：无搜索词且含固定项显示「本机暂无可用项目」，有搜索词显示「没有匹配的项目/选项，请修改搜索条件」
  assert.equal(typeof selectMod.resolveSelectEmptyText, "function", "Select.tsx 必须导出 resolveSelectEmptyText");
  assert.equal(
    selectMod.resolveSelectEmptyText({
      normalizedQuery: "",
      hasPinned: true,
      searchLabelOnly: true,
      emptyText: "没有匹配的项目，请修改搜索条件",
    }),
    "本机暂无可用项目",
  );
  assert.equal(
    selectMod.resolveSelectEmptyText({
      normalizedQuery: "zzz",
      hasPinned: true,
      searchLabelOnly: true,
      emptyText: "没有匹配的项目，请修改搜索条件",
    }),
    "没有匹配的项目，请修改搜索条件",
  );
  assert.equal(
    selectMod.resolveSelectEmptyText({
      normalizedQuery: "",
      hasPinned: false,
      searchLabelOnly: false,
    }),
    "暂无可用选项",
  );
  assert.equal(
    selectMod.resolveSelectEmptyText({
      normalizedQuery: "zzz",
      hasPinned: false,
      searchLabelOnly: false,
    }),
    "没有匹配的选项，请修改搜索条件",
  );

  // Select 在 filteredRegularOptions.length === 0 时无条件渲染 resolvedEmptyText（不再因存在 pinnedFooterOptions 而隐藏空态）
  assert.equal(selectSrc.includes("{resolvedEmptyText}"), true, "Select 空态容器必须渲染 resolvedEmptyText");
  assert.equal(
    /\(pinnedHeaderOptions\.length === 0 && pinnedFooterOptions\.length === 0\)\s*\|\|\s*normalizedQuery\.length > 0/.test(selectSrc),
    false,
    "Select 不得在含固定项且无搜索词时吞掉「本机暂无可用项目」空态提示",
  );
  // ContextMenu 悬停使用 onPointerEnter 过滤 touch 并配合 onPointerLeave 清理 120ms 防抖计时器
  assert.equal(/onPointerEnter=\{event => \{\s*if \(event\.pointerType === "touch"/.test(cmSrc), true, "ContextMenu 悬停必须过滤 touch 兼容事件");
  assert.equal(/onPointerLeave=\{\(\) => \{\s*if \(onHoverSubmenuLeave\)/.test(cmSrc), true, "ContextMenu 离开菜单项必须清理悬停防抖计时器");

  // 2) 桌面鼠标点击已展开子菜单父项保持展开，仅触屏再次点击才收起
  assert.equal(typeof cmMod.resolveSubmenuParentClickAction, "function", "ContextMenu.tsx 必须导出 resolveSubmenuParentClickAction");
  assert.equal(cmMod.resolveSubmenuParentClickAction({ isCurrentlyOpen: true, pointerType: "mouse" }), "open", "桌面鼠标再次点击已展开父项必须保持展开");
  assert.equal(cmMod.resolveSubmenuParentClickAction({ isCurrentlyOpen: true, pointerType: "touch" }), "close", "触屏再次点击已展开父项应收起子菜单");
  assert.equal(cmMod.resolveSubmenuParentClickAction({ isCurrentlyOpen: false, pointerType: "touch" }), "open", "触屏首次点击未展开父项应展开子菜单");
  assert.equal(cmMod.resolveSubmenuParentClickAction({ isCurrentlyOpen: true, pointerType: "" }), "open", "键盘触发已展开父项应保持展开并聚焦子菜单");

  // 3) 搬运 03-files-subagents-filters.case.mjs:3508-3557：异步子菜单读取失败显示可点击「重新加载打开方式」(keepOpen: true)，文件不存在仍仅显示禁用简短提示
  assert.equal(typeof cmMod.buildAsyncSubmenuErrorItem, "function", "ContextMenu.tsx 必须导出 buildAsyncSubmenuErrorItem");
  let retried = 0;
  const retryItem = cmMod.buildAsyncSubmenuErrorItem(new Error("读取失败"), () => {
    retried += 1;
  });
  assert.equal(retryItem.label, "重新加载打开方式");
  assert.equal(retryItem.title, "重新加载打开方式");
  assert.equal(retryItem.description, "读取失败");
  assert.equal(Boolean(retryItem.disabled), false, "重试项必须可点击");
  assert.equal(retryItem.keepOpen, true, "点击重试项必须保持菜单展开");
  retryItem.onSelect();
  assert.equal(retried, 1, "点击重新加载打开方式必须触发强制重载回调");

  const fallbackMsgItem = cmMod.buildAsyncSubmenuErrorItem(new Error(""), () => {});
  assert.equal(fallbackMsgItem.description, "读取失败，请重试");

  const missingItem = cmMod.buildAsyncSubmenuErrorItem(new Error("文件不存在或已被删除"), () => {
    retried += 10;
  });
  assert.equal(missingItem.label, "文件不存在或已删除");
  assert.equal(missingItem.title, "文件不存在或已删除");
  assert.equal(missingItem.disabled, true);
  assert.equal(Boolean(missingItem.keepOpen), false);
});

// LP-0822：旧实现参考 ui/popup.js:898-902,935-965,1031-1064（keepOpen、Tab 关闭整套菜单、异步加载后 focusWhenLoaded，同时守护 UIP-0096 Escape）
test("LP-0822：ContextMenu 支持 keepOpen 叶子项、Tab 关闭整套菜单、异步子菜单加载后自动聚焦首项且保留 UIP-0096 Escape", async () => {
  const { loadUi } = await uiPrimitivesLoader.load();
  const cmMod = await loadUi("packages/elves-ui/src/components/ContextMenu.tsx");

  assert.equal(typeof cmMod.shouldCloseMenuAfterLeafActivate, "function", "ContextMenu.tsx 必须导出 shouldCloseMenuAfterLeafActivate");
  assert.equal(cmMod.shouldCloseMenuAfterLeafActivate({ id: "open", label: "打开" }), true);
  assert.equal(cmMod.shouldCloseMenuAfterLeafActivate({ id: "retry", label: "重新加载打开方式", keepOpen: true }), false);

  assert.equal(typeof cmMod.resolveContextMenuKeyAction, "function", "ContextMenu.tsx 必须导出 resolveContextMenuKeyAction");
  assert.equal(cmMod.resolveContextMenuKeyAction({ key: "Tab", isSubmenuOpen: false }), "close-all", "一级菜单按 Tab 应关闭整套菜单");
  assert.equal(cmMod.resolveContextMenuKeyAction({ key: "Tab", isSubmenuOpen: true }), "close-all", "二级子菜单按 Tab 应关闭整套菜单");
  assert.equal(cmMod.resolveContextMenuKeyAction({ key: "Escape", isSubmenuOpen: true }), "close-all", "UIP-0096：展开二级子菜单按 Escape 一次关闭整套菜单");
  assert.equal(cmMod.resolveContextMenuKeyAction({ key: "ArrowLeft", isSubmenuOpen: true }), "close-submenu", "ArrowLeft 仅收起子菜单");

  assert.equal(typeof cmMod.resolveSubmenuFocusAfterLoad, "function", "ContextMenu.tsx 必须导出 resolveSubmenuFocusAfterLoad");
  // 加载中（全为禁用占位）保持 pending 并聚焦子菜单容器
  assert.deepEqual(
    cmMod.resolveSubmenuFocusAfterLoad({
      focusWhenLoaded: true,
      subActions: [{ id: "__submenu-loading", label: "正在加载打开方式…", disabled: true }],
    }),
    { targetIndex: -1, keepPendingFocus: true, focusContainer: true },
  );
  // 加载完成后自动聚焦首个可用项并消费 pending 标志
  assert.deepEqual(
    cmMod.resolveSubmenuFocusAfterLoad({
      focusWhenLoaded: true,
      subActions: [
        { id: "disabled-item", label: "不可用", disabled: true },
        { id: "powershell", label: "PowerShell" },
      ],
    }),
    { targetIndex: 1, keepPendingFocus: false, focusContainer: false },
  );
  // 加载失败生成可点击重试项同样自动聚焦
  assert.deepEqual(
    cmMod.resolveSubmenuFocusAfterLoad({
      focusWhenLoaded: true,
      subActions: [{ id: "__submenu-error", label: "重新加载打开方式", keepOpen: true }],
    }),
    { targetIndex: 0, keepPendingFocus: false, focusContainer: false },
  );
  // 非键盘/点击展开（hover 展开）不抢焦
  assert.deepEqual(
    cmMod.resolveSubmenuFocusAfterLoad({
      focusWhenLoaded: false,
      subActions: [{ id: "powershell", label: "PowerShell" }],
    }),
    { targetIndex: -1, keepPendingFocus: false, focusContainer: false },
  );
});

// LP-0826：旧实现参考 ui/segmented.js:36-44,141-142（ariaLabel / ariaControls 透传与禁用已选项 roving tabIndex 兜底）
test("LP-0826：Segmented 透传选项级 ariaLabel 与 ariaControls，并在当前选中项禁用时保证首个可用项可 Tab 聚焦", async () => {
  const { React, renderToStaticMarkup, loadUi } = await uiPrimitivesLoader.load();
  const { Segmented } = await loadUi("packages/elves-ui/src/primitives/Segmented.tsx");

  const html = renderToStaticMarkup(
    React.createElement(Segmented, {
      ariaLabel: "任务详情视图",
      value: "output",
      options: [
        { value: "preview", label: "预览", ariaLabel: "预览模式", ariaControls: "task-panel-preview" },
        { value: "output", label: "输出", ariaLabel: "输出（已截取）", ariaControls: "task-panel-output" },
      ],
    }),
  );
  assert.equal(html.includes('aria-label="预览模式"'), true, "选项级 ariaLabel 必须透传到首个 tab");
  assert.equal(html.includes('aria-controls="task-panel-preview"'), true, "选项级 ariaControls 必须透传到首个 tab");
  assert.equal(html.includes('aria-label="输出（已截取）"'), true, "选项级 ariaLabel 必须透传到输出 tab");
  assert.equal(html.includes('aria-controls="task-panel-output"'), true, "选项级 ariaControls 必须透传到输出 tab");

  // 当前已选项被禁用时，首个可用 tab 必须授 tabindex="0" 防止整组 Tab 死锁
  const disabledSelectedHtml = renderToStaticMarkup(
    React.createElement(Segmented, {
      ariaLabel: "模式",
      value: "a",
      options: [
        { value: "a", label: "甲", disabled: true },
        { value: "b", label: "乙" },
      ],
    }),
  );
  const buttons = [...disabledSelectedHtml.matchAll(/<button\b[^>]*>/g)].map(m => m[0]);
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].includes('tabindex="-1"'), true, "被禁用的已选项 tabindex 应为 -1");
  assert.equal(buttons[1].includes('tabindex="0"'), true, "当前已选项禁用时首个可用 tab 必须获得 tabindex=0");
});

// LP-0827：旧实现参考 ui/select.js:10-28,44-51（ArrowUp/ArrowDown 均聚焦当前已选项、Home 首项、End 末项，保留实例品牌图标与 aria-description）
test("LP-0827：Select 触发器 ArrowUp / ArrowDown 均按当前已选项展开，Home/End 按首末项展开，且保留品牌图标与无障碍描述", async () => {
  const { React, renderToStaticMarkup, loadUi } = await uiPrimitivesLoader.load();
  const selectMod = await loadUi("packages/elves-ui/src/primitives/Select.tsx");

  assert.equal(typeof selectMod.resolveSelectTriggerOpenEdge, "function", "Select.tsx 必须导出 resolveSelectTriggerOpenEdge");
  assert.equal(selectMod.resolveSelectTriggerOpenEdge("Home"), "first");
  assert.equal(selectMod.resolveSelectTriggerOpenEdge("End"), "last");
  assert.equal(selectMod.resolveSelectTriggerOpenEdge("ArrowDown"), "selected");
  assert.equal(selectMod.resolveSelectTriggerOpenEdge("ArrowUp"), "selected", "ArrowUp 打开应与旧 ui/select.js:49 一致聚焦当前已选项而非末项");
  assert.equal(selectMod.resolveSelectTriggerOpenEdge("Enter"), null);

  const html = renderToStaticMarkup(
    React.createElement(selectMod.Select, {
      id: "instance-select",
      ariaLabel: "会话实例",
      value: "codex-local",
      options: [
        {
          value: "codex-local",
          label: "Codex 本机",
          icon: React.createElement("svg", { "data-brand": "codex" }),
        },
      ],
    }),
  );
  assert.equal(html.includes('aria-description="当前选择：Codex 本机"'), true, "Select 触发器必须保留 aria-description");
  assert.equal(html.includes('title="会话实例：Codex 本机"'), true, "Select 触发器必须保留 title");
  assert.equal(html.includes('data-brand="codex"'), true, "会话实例已选项必须显示品牌图标");
});

// LP-0103：搬运旧用例 scripts/harness-ui-state/12-instances-ui-components.case.mjs:1861,2865,3499（日期格式、Button 规范、DateTimePicker 几何与分层关闭；定时发送属 W1）
test("LP-0103：日期格式午夜补零/时区/消息时间/额度重置、Button 规范契约与 DateTimePicker 分层关闭", async () => {
  // 1) C2-0998：搬运 12-instances-ui-components.case.mjs:1861 全部非 W1 断言
  const formatMod = await import(new URL("../assets/harness/format.js", import.meta.url));
  const localMidnight = new Date(2026, 2, 5, 0, 5, 9).getTime();
  assert.equal(formatMod.formatDateTime(localMidnight), "2026-03-05 00:05:09");
  assert.equal(formatMod.formatDateTime(localMidnight, { includeSeconds: false }), "2026-03-05 00:05");
  assert.equal(formatMod.formatDateTime(localMidnight, { includeYear: false }), "03-05 00:05:09");
  assert.equal(formatMod.formatDate(localMidnight), "2026-03-05");
  assert.equal(formatMod.formatTimeOnly(localMidnight), "00:05:09");
  assert.equal(formatMod.formatTimeOnly(localMidnight, { includeSeconds: false }), "00:05");
  assert.equal(formatMod.formatDateTimeLocalInput(localMidnight), "2026-03-05T00:05");
  assert.deepEqual(formatMod.formatResponsiveDateTimeParts(localMidnight), {
    fullDate: "2026-03-05 ",
    shortDate: "03-05 ",
    time: "00:05:09",
    full: "2026-03-05 00:05:09",
    iso: new Date(localMidnight).toISOString(),
  });
  const utcMidnight = Date.UTC(2026, 2, 5, 0, 5, 9);
  assert.equal(formatMod.formatDateTime(utcMidnight, { includeSeconds: false, timeZone: "UTC", includeTimeZoneName: true }), "2026-03-05 00:05 UTC");
  assert.equal(formatMod.formatDateTime(0, { fallback: "-" }), "-");
  const msgSameDay = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 5, 12, 0, 0).getTime());
  assert.equal(msgSameDay.text, "00:05");
  assert.equal(msgSameDay.title, "2026-03-05 00:05:09");
  assert.equal(msgSameDay.iso, new Date(localMidnight).toISOString());
  const msgYesterday = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 6, 12, 0, 0).getTime());
  assert.equal(msgYesterday.text, "星期四00:05");
  assert.equal(msgYesterday.title, "2026-03-05 00:05:09");
  const msgAcrossMidnight = formatMod.formatMessageTimestamp(new Date(2026, 2, 5, 23, 59, 59).getTime(), new Date(2026, 2, 6, 0, 0, 0).getTime());
  assert.equal(msgAcrossMidnight.text, "星期四23:59");
  // 同周周日（2026-03-08）仍属本周，显示星期四；跨入下周一（2026-03-09）即改显示月日
  const msgSameWeekSunday = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 8, 23, 59, 0).getTime());
  assert.equal(msgSameWeekSunday.text, "星期四00:05");
  const msgNextMonday = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 9, 0, 0, 0).getTime());
  assert.equal(msgNextMonday.text, "3月5日 00:05");
  assert.equal(msgNextMonday.title, "2026-03-05 00:05:09");
  const msgPrevWeekSundayOnMonday = formatMod.formatMessageTimestamp(new Date(2026, 2, 8, 23, 59, 0).getTime(), new Date(2026, 2, 9, 0, 0, 0).getTime());
  assert.equal(msgPrevWeekSundayOnMonday.text, "3月8日 23:59");
  const msgPrevWeekSundayOnTuesday = formatMod.formatMessageTimestamp(new Date(2026, 2, 8, 23, 59, 0).getTime(), new Date(2026, 2, 10, 12, 0, 0).getTime());
  assert.equal(msgPrevWeekSundayOnTuesday.text, "3月8日 23:59");
  const msgMondayOnSunday = formatMod.formatMessageTimestamp(new Date(2026, 2, 2, 0, 0, 0).getTime(), new Date(2026, 2, 8, 23, 59, 0).getTime());
  assert.equal(msgMondayOnSunday.text, "星期一00:00");
  const msgSixDaysAgo = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 11, 23, 59, 0).getTime());
  assert.equal(msgSixDaysAgo.text, "3月5日 00:05");
  const msgSevenDaysAgo = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 12, 0, 0, 0).getTime());
  assert.equal(msgSevenDaysAgo.text, "3月5日 00:05");
  assert.equal(msgSevenDaysAgo.title, "2026-03-05 00:05:09");
  const msgCrossYearSameWeek = formatMod.formatMessageTimestamp(new Date(2026, 11, 28, 23, 50, 0).getTime(), new Date(2027, 0, 1, 10, 0, 0).getTime());
  assert.equal(msgCrossYearSameWeek.text, "星期一23:50");
  const msgCrossYearPrevWeek = formatMod.formatMessageTimestamp(new Date(2026, 11, 27, 23, 50, 0).getTime(), new Date(2027, 0, 1, 10, 0, 0).getTime());
  assert.equal(msgCrossYearPrevWeek.text, "12月27日 23:50");
  const msgLeapDay = formatMod.formatMessageTimestamp(new Date(2024, 1, 29, 9, 8, 7).getTime(), new Date(2024, 2, 7, 9, 8, 7).getTime());
  assert.equal(msgLeapDay.text, "2月29日 09:08");
  assert.equal(msgLeapDay.title, "2024-02-29 09:08:07");
  const msgLastYear = formatMod.formatMessageTimestamp(localMidnight, new Date(2027, 2, 5, 12, 0, 0).getTime());
  assert.equal(msgLastYear.text, "3月5日 00:05");
  assert.equal(msgLastYear.title, "2026-03-05 00:05:09");
  const msgFuture = formatMod.formatMessageTimestamp(localMidnight, new Date(2026, 2, 4, 12, 0, 0).getTime());
  assert.equal(msgFuture.text, "3月5日 00:05");
  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, null, 8640000000000001]) {
    assert.equal(formatMod.formatMessageTimestamp(invalid, localMidnight), null);
  }
  assert.equal(formatMod.formatQuotaResetCompact(1000 + 25 * 60000, 1000), "25m");
  assert.equal(formatMod.formatQuotaResetCompact(1000, 1000, { fullWindow: "5h" }), "5h");
  assert.equal(formatMod.formatQuotaResetCompact(500, 1000), "");
  assert.equal(formatMod.formatQuotaResetDetailed(1000 + 138 * 60000, 1000), "2小时18分钟");
  assert.equal(formatMod.formatQuotaResetDetailed(1000, 1000, { fullWindow: "5小时" }), "5小时");
  assert.equal(formatMod.formatQuotaResetDetailed(500, 1000), "");

  // 2) C2-1005：Button 遵循 DESIGN.md 尺寸/1.5x 最小宽/窄屏线性内边距/1px 内描边/星轨彗星加载（无旧 CSS 圆环）
  const { React, renderToStaticMarkup, loadUi } = await uiPrimitivesLoader.load();
  const { Button } = await loadUi("packages/elves-ui/src/primitives/Button.tsx");
  const uiCss = loadUiStylesheet("ui-workspace");
  assert.ok(uiCss.hasDeclaration(":where(:root)", "--ui-control-pad-x", /^calc\(5px \+ \(clamp\(360px,\s*100vw,\s*760px\) - 360px\) \/ 80\)$/));
  const btnSmHtml = renderToStaticMarkup(React.createElement(Button, { size: "sm" }, "确定"));
  const btnMdHtml = renderToStaticMarkup(React.createElement(Button, { size: "md", variant: "primary" }, "保存"));
  const btnLgHtml = renderToStaticMarkup(React.createElement(Button, { size: "lg", loading: true }, "提交"));
  assert.equal(btnSmHtml.includes("h-8") && btnSmHtml.includes("min-w-[48px]"), true, "sm 按钮应为 32px 高、1.5x=48px 最小宽");
  assert.equal(btnMdHtml.includes("h-9") && btnMdHtml.includes("min-w-[54px]"), true, "md 按钮应为 36px 高、1.5x=54px 最小宽");
  assert.equal(btnLgHtml.includes("h-10") && btnLgHtml.includes("min-w-[60px]"), true, "lg 按钮应为 40px 高、1.5x=60px 最小宽");
  assert.equal(btnLgHtml.includes('aria-busy="true"') && btnLgHtml.includes("invisible"), true, "loading 态必须锁宽隐藏文字并渲染星轨指示器");
  assert.equal(btnLgHtml.includes("<svg"), true, "loading 指示器必须使用星轨 SVG 而非旧 CSS 圆环");

  // 3) C2-1014：DateTimePicker 几何契约与分层关闭（打开小时/分钟子下拉不得顶掉外层，Escape 先关子下拉再关日期浮层）
  const dtMod = await loadUi("packages/elves-ui/src/components/DateTimePicker.tsx");
  const dtSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/DateTimePicker.tsx"), "utf8");
  assert.equal(dtSrc.includes("max-w-[38px]") && dtSrc.includes("h-[28px]"), true, "日期格须满足宽大于高 38×28px");
  assert.equal(dtSrc.includes("w-[326px]") && dtSrc.includes("w-[118px]"), true, "快捷栏 118px + 日历列 326px 几何比例");
  assert.equal(dtSrc.includes('type="datetime-local"'), false, "不得回退原生 datetime-local 控件");
  assert.equal(
    typeof dtMod.resolveDateTimeOverlayDismiss,
    "function",
    "DateTimePicker.tsx 必须导出 resolveDateTimeOverlayDismiss 实现分层关闭与归属子下拉防互斥",
  );
  assert.equal(
    dtMod.resolveDateTimeOverlayDismiss({ reason: "superseded", openTimePopupCount: 1 }),
    "ignore",
    "归属时间子下拉（popup）打开触发 superseded 时不得关闭外层 DateTimePicker",
  );
  assert.equal(
    dtMod.resolveDateTimeOverlayDismiss({ reason: "escape", openTimePopupCount: 1 }),
    "close-time-popup",
    "时间子下拉展开时按 Escape 必须先关子下拉（popup），再由下一次 Escape 关日期时间浮层（datetime）",
  );
  assert.equal(
    dtMod.resolveDateTimeOverlayDismiss({ reason: "escape-key", openTimePopupCount: 0 }),
    "close-escape",
    "无时间子下拉展开时按 Escape 应恢复快照并关闭日期时间浮层",
  );
  assert.equal(dtMod.resolveDateTimeOverlayDismiss({ reason: "superseded", openTimePopupCount: 0 }), "close", "外部其他浮层打开时应正常关闭日期时间浮层");

  // 4) LP-0103 Wave 2 恢复：生产「+」菜单构造器按 supportsScheduled 显隐「定时发送」，并展示 24 小时制已选定时文案（绝不使用原生 datetime-local）
  const controlsMod = await loadUi("apps/elves-workspace/src/workspace/conversation/PromptComposerControls.tsx");
  const menusMod = await loadUi("apps/elves-workspace/src/workspace/conversation/ComposerToolbarMenus.tsx");
  const scheduledAtMs = new Date(2026, 4, 20, 0, 5, 0, 0).getTime();
  const makeToolbar = supportsScheduled => ({
    props: {
      backend: "codex",
      capabilities: {
        canUseGoalAndSchedule: true,
        canManageAttachments: true,
        canSwitchModel: true,
        canSwitchReasoningEffort: true,
        canSwitchPermissionMode: true,
        canUseSkills: true,
        canSend: true,
        readOnly: false,
      },
      supportsScheduled,
      scheduledAtMs,
      onSetScheduledAt() {},
      onTriggerCompaction() {},
      onToggleGoalMode() {},
      onAddAttachments() {},
    },
    isDisabled: false,
    selectedThreadId: "lpv-t103",
    threadMeta: null,
    goalSupported: true,
    localFilesSupported: true,
    imagesDisabled: false,
    onOpenScheduleDialog() {},
    onTriggerAttach() {},
  });
  const withSched = menusMod.buildComposerAddMenuItems(controlsMod.buildComposerAddMenuBaseProps(makeToolbar(true), null));
  assert.equal(withSched[0]?.id, "schedule", "支持 scheduledMessages 时「定时发送」须排在 + 菜单首位");
  assert.match(String(withSched[0]?.description || ""), /00:05/, "LP-0103/LP-0477：已选午夜定时须以 24 小时补零 00:05 展示同行说明");
  const withoutSched = menusMod.buildComposerAddMenuItems(controlsMod.buildComposerAddMenuBaseProps(makeToolbar(false), null));
  assert.equal(
    withoutSched.some(item => item.id === "schedule"),
    false,
    "不支持 scheduledMessages 时必须隐藏定时发送项",
  );
});

// LP-0260：搬运旧用例 scripts/conversation-pane-dom.test.mjs:5313,5336（非法日期置空保留原文、icon 根容器透传 aria-invalid、disabled 关闭浮层）
test("LP-0260：DateTimePicker 直接输入非法日期置空且保留原文、透传根 aria-invalid 且禁用同步关浮层", async () => {
  const { React, renderToStaticMarkup, loadUi } = await uiPrimitivesLoader.load();
  const dtMod = await loadUi("packages/elves-ui/src/components/DateTimePicker.tsx");
  const dtSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/DateTimePicker.tsx"), "utf8");

  // 1) invalid=true/false 时，icon 模式根容器 div 与内部 input 必须同步透传/移除 aria-invalid="true"
  const invalidHtml = renderToStaticMarkup(
    React.createElement(dtMod.DateTimePicker, {
      id: "dt-lp0260-invalid",
      triggerMode: "icon",
      ariaLabel: "选择时间",
      value: "2026-12-01T09:45",
      invalid: true,
      onChange() {},
    }),
  );
  const invalidRootTag = invalidHtml.match(/^<div\b[^>]*>/)?.[0] ?? "";
  const invalidInputTag = invalidHtml.match(/<input\b[^>]*>/)?.[0] ?? "";
  assert.equal(invalidRootTag.includes('aria-invalid="true"'), true, "icon 模式根容器 div 必须透传 aria-invalid=true");
  assert.equal(invalidInputTag.includes('aria-invalid="true"'), true, "icon 模式内部 input 必须透传 aria-invalid=true");

  const validHtml = renderToStaticMarkup(
    React.createElement(dtMod.DateTimePicker, {
      id: "dt-lp0260-valid",
      triggerMode: "icon",
      ariaLabel: "选择时间",
      value: "2026-12-01T09:45",
      invalid: false,
      onChange() {},
    }),
  );
  const validRootTag = validHtml.match(/^<div\b[^>]*>/)?.[0] ?? "";
  const validInputTag = validHtml.match(/<input\b[^>]*>/)?.[0] ?? "";
  assert.equal(validRootTag.includes("aria-invalid"), false, "invalid=false 时根容器不得残留 aria-invalid");
  assert.equal(validInputTag.includes("aria-invalid"), false, "invalid=false 时内部 input 不得残留 aria-invalid");

  assert.equal(typeof dtMod.resolveDirectTextEdit, "function", "DateTimePicker.tsx 必须导出 resolveDirectTextEdit 以验证直接编辑与非法日期行为");

  // 2) 合法输入 "2026/12/1 9:5"：输入时即时解析更新值，失焦时规范化为 "2026-12-01 09:05"
  const minMs = new Date(2026, 11, 1, 9, 0, 0, 0).getTime();
  const maxMs = new Date(2026, 11, 2, 9, 0, 0, 0).getTime();
  const prevMs = new Date(2026, 11, 1, 9, 30, 0, 0).getTime();
  const expectedValidMs = new Date(2026, 11, 1, 9, 5, 0, 0).getTime();

  const typingValid = dtMod.resolveDirectTextEdit("2026/12/1 9:5", {
    mode: "datetime",
    minMs,
    maxMs,
    currentValueMs: prevMs,
    normalizeOnValid: false,
  });
  assert.equal(typingValid.nextValueMs, expectedValidMs);
  assert.equal(typingValid.emitChange, true);
  assert.equal(typingValid.nextInputText, "2026/12/1 9:5", "输入过程中保留用户输入原文不抢改光标");
  assert.equal(typingValid.preserveInvalidText, false);

  const blurredValid = dtMod.resolveDirectTextEdit("2026/12/1 9:5", {
    mode: "datetime",
    minMs,
    maxMs,
    currentValueMs: expectedValidMs,
    normalizeOnValid: true,
  });
  assert.equal(blurredValid.nextValueMs, expectedValidMs);
  assert.equal(blurredValid.emitChange, false);
  assert.equal(blurredValid.nextInputText, "2026-12-01 09:05", "失焦后合法日期必须规范化为标准格式");

  // 3) 非法输入 "2026-02-30 10:00"：立即将当前值置空（emitChange=true, nextValueMs=null）同时保留原文
  const typingInvalid = dtMod.resolveDirectTextEdit("2026-02-30 10:00", {
    mode: "datetime",
    minMs,
    maxMs,
    currentValueMs: expectedValidMs,
    normalizeOnValid: false,
  });
  assert.equal(typingInvalid.nextValueMs, null, "非法日期必须立即把组件当前值置空");
  assert.equal(typingInvalid.emitChange, true, "由合法值变为非法日期必须触发 onChange(null)");
  assert.equal(typingInvalid.nextInputText, "2026-02-30 10:00", "非法日期必须保留用户输入原文");
  assert.equal(typingInvalid.preserveInvalidText, true, "非法日期原文必须受保护，不得被后续受控同步抹空");

  const blurredInvalid = dtMod.resolveDirectTextEdit("2026-02-30 10:00", {
    mode: "datetime",
    minMs,
    maxMs,
    currentValueMs: null,
    normalizeOnValid: true,
  });
  assert.equal(blurredInvalid.nextValueMs, null);
  assert.equal(blurredInvalid.emitChange, false);
  assert.equal(blurredInvalid.nextInputText, "2026-02-30 10:00", "失焦后非法日期仍保留原文");
  assert.equal(blurredInvalid.invalid, true);
  assert.equal(blurredInvalid.preserveInvalidText, true);

  // 4) disabled=true 同步禁用输入框与图标按钮、写 data-disabled="true" 并关闭已开浮层
  const disabledHtml = renderToStaticMarkup(
    React.createElement(dtMod.DateTimePicker, {
      id: "dt-lp0260-disabled",
      triggerMode: "icon",
      ariaLabel: "选择时间",
      value: "2026-12-01T09:45",
      disabled: true,
      onChange() {},
    }),
  );
  const disabledRootTag = disabledHtml.match(/^<div\b[^>]*>/)?.[0] ?? "";
  const disabledInputTag = disabledHtml.match(/<input\b[^>]*>/)?.[0] ?? "";
  const disabledIconBtnTag = disabledHtml.match(/<button\b[^>]*>/)?.[0] ?? "";
  assert.equal(disabledRootTag.includes('data-disabled="true"'), true);
  assert.equal(/\bdisabled(?:=""|\b)/.test(disabledInputTag), true);
  assert.equal(/\bdisabled(?:=""|\b)/.test(disabledIconBtnTag), true);
  assert.equal(
    /if\s*\(\s*disabled\s*&&\s*currentOpen\s*\)\s*\{?\s*setOpenState\(\s*false\s*\)/.test(dtSrc),
    true,
    "disabled 切换为 true 时必须同步关闭已打开的日期浮层",
  );
});

// LP-0333：搬运旧用例 scripts/harness-ui-state/03-files-subagents-filters.case.mjs:2568,2589,2613,2781,3457,3472,3508
test("LP-0333：ContextMenu 空子菜单与异步加载 aria-busy、外观恢复默认中止守卫与 manual/auto 主题存储口径", async () => {
  const { loadUi } = await uiPrimitivesLoader.load();
  const cmMod = await loadUi("packages/elves-ui/src/components/ContextMenu.tsx");
  const cmSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/ContextMenu.tsx"), "utf8");
  const appearanceSectionMod = await loadUi("apps/elves-workspace/src/pages/settings/appearance/AppearanceSection.tsx");
  const appearanceModelMod = await loadUi("apps/elves-workspace/src/pages/settings/model/appearanceModel.ts");

  // 1) C2-0306：空子菜单（submenu: []）可展开、渲染 .menu-description「暂无可用选项」且零按钮，ArrowLeft 返回父项
  assert.equal(typeof cmMod.hasUsableSubmenu, "function", "ContextMenu.tsx 必须导出 hasUsableSubmenu");
  assert.equal(cmMod.hasUsableSubmenu({ id: "empty", label: "空目录", submenu: [] }), true, "空数组 submenu: [] 必须允许展开并展示空态说明");
  assert.equal(cmMod.hasUsableSubmenu({ id: "disabled-empty", label: "禁用空目录", disabled: true, submenu: [] }), false);
  assert.equal(cmMod.hasUsableSubmenu({ id: "leaf", label: "普通项" }), false);
  assert.equal(cmMod.CONTEXT_MENU_EMPTY_TEXT, "暂无可用选项");
  assert.equal(cmSrc.includes("menu-description") && cmSrc.includes("CONTEXT_MENU_EMPTY_TEXT"), true, "空子菜单必须渲染 .menu-description「暂无可用选项」");
  assert.equal(cmMod.resolveContextMenuKeyAction({ key: "ArrowLeft", isSubmenuOpen: true }), "close-submenu");

  // 2) C2-0307 & C2-0308：异步子菜单无缓存加载中必须置 aria-busy="true"，失败提供可点击「重新加载打开方式」原地重试
  assert.equal(/aria-busy=\{[^}]*\?\s*"true"\s*:\s*undefined\}/.test(cmSrc), true, "异步子菜单加载期间子菜单容器必须设置 aria-busy=true");
  let retryCalls = 0;
  const retryAction = cmMod.buildAsyncSubmenuErrorItem(new Error("读取失败"), () => {
    retryCalls += 1;
  });
  assert.equal(retryAction.title, "重新加载打开方式");
  assert.equal(retryAction.keepOpen, true);
  retryAction.onSelect();
  assert.equal(retryCalls, 1);

  // 3) C2-0294/0295/0296：外观恢复默认确认守卫（关闭/卸载、换授权 scope、背景忙态均中止，不改设置）
  assert.equal(typeof appearanceSectionMod.canExecuteAppearanceReset, "function", "AppearanceSection.tsx 必须导出 canExecuteAppearanceReset");
  assert.equal(typeof appearanceSectionMod.shouldApplyAppearanceResetResult, "function", "AppearanceSection.tsx 必须导出 shouldApplyAppearanceResetResult");
  const baseGuard = {
    mounted: true,
    confirmOpen: true,
    backgroundBusy: false,
    resetting: false,
    capturedScope: "device-a:1",
    currentScope: "device-a:1",
  };
  assert.equal(appearanceSectionMod.canExecuteAppearanceReset(baseGuard), true);
  assert.equal(appearanceSectionMod.canExecuteAppearanceReset({ ...baseGuard, mounted: false }), false, "关闭/卸载设置页时必须中止恢复");
  assert.equal(appearanceSectionMod.canExecuteAppearanceReset({ ...baseGuard, confirmOpen: false }), false, "确认框已关闭时必须中止恢复");
  assert.equal(appearanceSectionMod.canExecuteAppearanceReset({ ...baseGuard, currentScope: "device-b:1" }), false, "更换授权设备时必须中止恢复");
  assert.equal(appearanceSectionMod.canExecuteAppearanceReset({ ...baseGuard, currentScope: "device-a:2" }), false, "重新授权后必须中止恢复");
  assert.equal(appearanceSectionMod.canExecuteAppearanceReset({ ...baseGuard, backgroundBusy: true }), false, "背景操作进行中时必须中止恢复");
  assert.equal(
    appearanceSectionMod.shouldApplyAppearanceResetResult({
      mounted: true,
      capturedScope: "device-a:1",
      currentScope: "device-a:1",
      operation: 4,
      latestOperation: 4,
    }),
    true,
  );
  assert.equal(
    appearanceSectionMod.shouldApplyAppearanceResetResult({
      mounted: false,
      capturedScope: "device-a:1",
      currentScope: "device-a:1",
      operation: 4,
      latestOperation: 4,
    }),
    false,
  );
  assert.equal(
    appearanceSectionMod.shouldApplyAppearanceResetResult({
      mounted: true,
      capturedScope: "device-a:1",
      currentScope: "device-a:2",
      operation: 4,
      latestOperation: 4,
    }),
    false,
  );
  assert.equal(
    appearanceSectionMod.shouldApplyAppearanceResetResult({
      mounted: true,
      capturedScope: "device-a:1",
      currentScope: "device-a:1",
      operation: 4,
      latestOperation: 5,
    }),
    false,
  );

  // 4) C2-0299：浅色/深色预览沿用 manual 存储，自动模式持久化 auto 并由自动主题决定显示
  assert.equal(
    typeof appearanceModelMod.resolveStoredAppearanceThemeSelection,
    "function",
    "appearanceModel.ts 必须导出 resolveStoredAppearanceThemeSelection 统一 manual/auto 存储口径",
  );
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("dark", "light"), { themeMode: "manual", theme: "dark" });
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("light", "dark"), { themeMode: "manual", theme: "light" });
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("auto", "dark"), { themeMode: "auto", theme: "dark" });
  assert.deepEqual(appearanceModelMod.resolveStoredAppearanceThemeSelection("system", "light"), { themeMode: "auto", theme: "light" });
});

// LP-0711：旧实现参考 features/settings/instance-settings.js:2911-2984（进入设置恢复记忆实例、显式目标失效保留且不静默切换、HooksSection 对齐）
test("LP-0711：设置页实例记忆恢复、目录刷新/切页显式目标失效保留与 HooksSection 禁用不可用项", async () => {
  const { React, renderToStaticMarkup, loadUi } = await uiPrimitivesLoader.load();
  const runtimeCardMod = await loadUi("apps/elves-workspace/src/pages/settings/instances/InstanceRuntimeCard.tsx");
  const identityRowMod = await loadUi("apps/elves-workspace/src/pages/settings/instances/InstanceIdentityRow.tsx");
  const hooksSrc = readFileSync(path.join(REPO_ROOT, "apps/elves-workspace/src/pages/settings/extensions/HooksSection.tsx"), "utf8");

  assert.equal(typeof runtimeCardMod.resolveInstanceSelectionOnSync, "function", "InstanceRuntimeCard.tsx 必须导出 resolveInstanceSelectionOnSync");

  const codexLocal = { id: "codex:local", backend: "codex", label: "Codex · 本机", installed: true, ready: true };
  const claudeWsl = { id: "claude:wsl:dev", backend: "claude", label: "Claude · WSL · dev", installed: true, ready: true };
  const claudeErrored = { id: "claude:wsl:dev", backend: "claude", label: "Claude · WSL · dev", installed: true, ready: false, error: "WSL 已停止" };
  const agyUninstalled = { id: "antigravity:local", backend: "antigravity", label: "Antigravity · 本机", installed: false, ready: false };

  // 1) 首次进入设置页（无显式目标）：记忆实例可用则恢复，失效或无记忆则回退首个已安装可用实例
  assert.deepEqual(
    runtimeCardMod.resolveInstanceSelectionOnSync({
      sorted: [codexLocal, claudeWsl],
      explicitTarget: "",
      rememberedTarget: "claude:wsl:dev",
      allowUninstalled: true,
      mode: "show",
      userSelected: false,
      hasRecord: false,
    }),
    { kind: "select", instanceId: "claude:wsl:dev" },
  );
  assert.deepEqual(
    runtimeCardMod.resolveInstanceSelectionOnSync({
      sorted: [agyUninstalled, codexLocal],
      explicitTarget: "",
      rememberedTarget: "claude:wsl:gone",
      allowUninstalled: true,
      mode: "show",
      userSelected: false,
      hasRecord: false,
    }),
    { kind: "select", instanceId: "codex:local" },
  );

  // 2) 页面内已显式选中目标在切页重进（mode="show", userSelected=false）或目录刷新中消失/报错时，必须保留原目标并停止写入，不静默切回其他实例
  assert.deepEqual(
    runtimeCardMod.resolveInstanceSelectionOnSync({
      sorted: [codexLocal],
      explicitTarget: "claude:wsl:dev",
      rememberedTarget: "",
      allowUninstalled: true,
      mode: "show",
      userSelected: false,
      hasRecord: false,
    }),
    {
      kind: "unavailable",
      instanceId: "claude:wsl:dev",
      message: "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。",
    },
  );
  assert.deepEqual(
    runtimeCardMod.resolveInstanceSelectionOnSync({
      sorted: [codexLocal, claudeErrored],
      explicitTarget: "claude:wsl:dev",
      rememberedTarget: "",
      allowUninstalled: true,
      mode: "show",
      userSelected: false,
      hasRecord: false,
    }),
    {
      kind: "unavailable",
      instanceId: "claude:wsl:dev",
      message: "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。",
    },
  );
  // 扩展页（allowUninstalled=false）显式目标变为未安装时，保留原目标并输出未安装提示
  assert.deepEqual(
    runtimeCardMod.resolveInstanceSelectionOnSync({
      sorted: [codexLocal, agyUninstalled],
      explicitTarget: "antigravity:local",
      rememberedTarget: "",
      allowUninstalled: false,
      mode: "show",
      userSelected: false,
      hasRecord: false,
    }),
    {
      kind: "unavailable",
      instanceId: "antigravity:local",
      message: "所选实例尚未安装，请先在「会话实例」页完成安装。",
    },
  );
  // 后台静默强扫与手动重读时，已显式选中目标失效同样保留原目标不静默切换
  assert.deepEqual(
    runtimeCardMod.resolveInstanceSelectionOnSync({
      sorted: [codexLocal],
      explicitTarget: "claude:wsl:dev",
      rememberedTarget: "",
      allowUninstalled: true,
      mode: "quiet",
      userSelected: true,
      hasRecord: true,
    }),
    {
      kind: "unavailable",
      instanceId: "claude:wsl:dev",
      message: "所选实例暂不可用，请等待实例目录更新或明确选择其他实例。",
    },
  );

  // 3) InstanceHeaderCard 在 selectedId 已从列表消失时，仍保留该失效目标显示（不静默显示其他实例）
  const headerHtml = renderToStaticMarkup(
    React.createElement(identityRowMod.InstanceHeaderCard, {
      instances: [codexLocal],
      selectedId: "claude:wsl:gone",
      currentInstance: null,
      record: null,
      loadingSkeleton: false,
      controlsLocked: false,
      isUninstalled: false,
      isDisplayed: false,
      displaySwitchDisabled: true,
      loginOp: identityRowMod.DEFAULT_LOGIN_OP,
      canOpenDesktopApi: false,
      canOperateIdentity: false,
      emailRevealed: false,
      onSelectInstance() {},
      onToggleDisplay() {},
      onToggleEmailRevealed() {},
      onOpenApiSettings() {},
      onStartLogin() {},
      onStartLogout() {},
    }),
  );
  assert.equal(headerHtml.includes("claude:wsl:gone"), true, "InstanceHeaderCard 下拉必须保留已失效的显式选中目标");

  // 4) HooksSection 同步接入实例记忆恢复与 allowUnavailable={false}
  assert.equal(hooksSrc.includes("readRememberedSettingsInstance"), true, "HooksSection 必须读取上次设置页记忆实例");
  assert.equal(hooksSrc.includes("rememberSettingsInstance"), true, "HooksSection 切换实例必须写入记忆");
  assert.equal(hooksSrc.includes("allowUnavailable={false}"), true, "HooksSection 下拉必须禁用不可用/报错实例");
});

test("[LP-0802] Checkbox 半选 indeterminate={true} 归零受控 checked 并保留非受控双态与 Switch 对齐", async () => {
  const { loadUi } = await uiPrimitivesLoader.load();
  const { Checkbox } = await loadUi("packages/elves-ui/src/primitives/Checkbox.tsx");
  const { Switch } = await loadUi("packages/elves-ui/src/primitives/Switch.tsx");

  // 1) 同时传 checked=true 与 indeterminate=true：Checkbox 与 Switch 均优先半选并归零底层 checked=false
  const mixedCheckbox = Checkbox({ checked: true, indeterminate: true, onCheckedChange() {} });
  const mixedSwitch = Switch({ checked: true, indeterminate: true, onCheckedChange() {} });
  assert.equal(mixedCheckbox.props.indeterminate, true);
  assert.equal(mixedCheckbox.props.checked, false, "Checkbox 半选态必须归零底层 checked=false，保证点击回调传 true");
  assert.equal(mixedSwitch.props.checked, false);
  assert.equal(mixedSwitch.props["aria-checked"], "mixed");

  // 2) 非受控双态（checked 未传且 indeterminate=false）：不注入 checked 属性
  const uncontrolledCheckbox = Checkbox({ defaultChecked: true });
  assert.equal(Object.hasOwn(uncontrolledCheckbox.props, "checked"), false, "非受控 Checkbox 不得注入 checked");
  assert.equal(uncontrolledCheckbox.props.indeterminate, false);

  // 3) 受控双态透传 checked 与 disabled
  const controlledChecked = Checkbox({ checked: true, disabled: true });
  assert.equal(controlledChecked.props.checked, true);
  assert.equal(controlledChecked.props.disabled, true);
});

test("Dialog 退场期展示快照（useRetainedDialogDisplay）：关闭后冻结上一帧打开内容，重开与非受控保持实时", async () => {
  const { React, loadUi } = await uiPrimitivesLoader.load();
  const { useRetainedDialogDisplay } = await loadUi("packages/elves-ui/src/primitives/Dialog.tsx");
  assert.equal(typeof useRetainedDialogDisplay, "function");

  const runner = createMinimalHookRunner(React);
  const renderFrame = (open, current) => runner.render(() => useRetainedDialogDisplay(open, current));
  const commitFrame = () => runner.commit();

  // 1) 初始关闭挂载：返回初始兜底内容
  const initialFallback = { title: "确认删除？", description: undefined };
  assert.deepEqual(renderFrame(false, initialFallback), initialFallback);
  commitFrame();

  // 2) 打开并渲染业务内容 A
  const openA = { title: "删除 MCP「context7」？", description: "将永久删除" };
  assert.deepEqual(renderFrame(true, openA), openA);
  commitFrame();

  // 3) 打开期间动态更新为 B
  const openB = { title: "删除 MCP「figma」？", description: "影响 2 个实例" };
  assert.deepEqual(renderFrame(true, openB), openB);
  commitFrame();

  // 4) 关闭瞬间业务层清空 payload 落回兜底文案：必须冻结在上一帧 B
  assert.deepEqual(renderFrame(false, { title: "确认删除？", description: undefined }), openB);
  commitFrame();

  // 5) 退场动画期间再次重渲染（内容继续被置空）：依然冻结在 B
  assert.deepEqual(renderFrame(false, { title: "", description: "" }), openB);
  commitFrame();

  // 6) 退场中途直接重开新弹窗 C：立即切换为实时 C 并覆盖快照
  const openC = { title: "退出 Claude 账号", description: "确认退出当前实例登录态" };
  assert.deepEqual(renderFrame(true, openC), openC);
  commitFrame();
  assert.deepEqual(renderFrame(false, { title: "退出账号", description: "" }), openC);
  commitFrame();

  // 7) 非受控 open=undefined：始终返回实时值
  const uncontrolled = { title: "实时更新内容", description: "不冻结" };
  assert.deepEqual(renderFrame(undefined, uncontrolled), uncontrolled);
  commitFrame();
});

function createStatefulHookHarness(React) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  assert.ok(internals && "H" in internals, "当前 React 19 环境须提供 Hook dispatcher");
  const slots = [];
  const pendingEffects = [];
  let stateSetterCalls = 0;

  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  };

  return {
    getSetStateCount() {
      return stateSetterCalls;
    },
    resetSetStateCount() {
      stateSetterCalls = 0;
    },
    render(fn) {
      let cursor = 0;
      const prevDispatcher = internals.H;
      const nextSlot = init => {
        const idx = cursor++;
        if (idx >= slots.length) slots.push(init());
        return slots[idx];
      };
      internals.H = {
        useState(initial) {
          const cell = nextSlot(() => ({
            kind: "state",
            value: typeof initial === "function" ? initial() : initial,
            setter: null,
          }));
          if (!cell.setter) {
            cell.setter = action => {
              stateSetterCalls += 1;
              cell.value = typeof action === "function" ? action(cell.value) : action;
            };
          }
          return [cell.value, cell.setter];
        },
        useRef(initial) {
          return nextSlot(() => ({ current: initial }));
        },
        useMemo(factory, deps) {
          const cell = nextSlot(() => ({ deps: undefined, value: undefined, initialized: false }));
          if (!cell.initialized || depsChanged(cell.deps, deps)) {
            cell.value = factory();
            cell.deps = deps;
            cell.initialized = true;
          }
          return cell.value;
        },
        useCallback(cb, deps) {
          const cell = nextSlot(() => ({ deps: undefined, value: cb, initialized: false }));
          if (!cell.initialized || depsChanged(cell.deps, deps)) {
            cell.value = cb;
            cell.deps = deps;
            cell.initialized = true;
          }
          return cell.value;
        },
        useContext(ctx) {
          return ctx?._currentValue;
        },
        useId() {
          const cell = nextSlot(() => ({ id: `:test-id-${slots.length}:` }));
          return cell.id;
        },
        useEffect(effect, deps) {
          const cell = nextSlot(() => ({ deps: undefined, cleanup: null, initialized: false }));
          if (!cell.initialized || !deps || depsChanged(cell.deps, deps)) {
            cell.deps = deps;
            cell.initialized = true;
            pendingEffects.push({ cell, effect });
          }
        },
        useLayoutEffect(effect, deps) {
          const cell = nextSlot(() => ({ deps: undefined, cleanup: null, initialized: false }));
          if (!cell.initialized || !deps || depsChanged(cell.deps, deps)) {
            cell.deps = deps;
            cell.initialized = true;
            pendingEffects.push({ cell, effect });
          }
        },
      };
      try {
        return fn();
      } finally {
        internals.H = prevDispatcher;
      }
    },
    flushEffects() {
      const batch = pendingEffects.splice(0, pendingEffects.length);
      for (const item of batch) {
        if (typeof item.cell.cleanup === "function") {
          item.cell.cleanup();
          item.cell.cleanup = null;
        }
        const cleanup = item.effect();
        item.cell.cleanup = typeof cleanup === "function" ? cleanup : null;
      }
    },
    cleanup() {
      for (const slot of slots) {
        if (slot && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = null;
        }
      }
    },
  };
}

test("ContextMenu 关闭态防 React #185 回归：重复传入新 items 不触发多余 setState，异步子菜单打开后关闭仍正常中止与重置", async () => {
  const { React, loadUi } = await uiPrimitivesLoader.load();
  const { ContextMenu } = await loadUi("packages/elves-ui/src/components/ContextMenu.tsx");

  const harness = createStatefulHookHarness(React);
  const makeStaticItems = idx => [{ id: "copyImage", label: `复制图片-${idx}`, onSelect() {} }];

  // 1) 初始关闭态挂载并冲刷副作用：零 setState 调度
  harness.render(() => ContextMenu({ open: false, items: makeStaticItems(0) }));
  harness.flushEffects();
  assert.equal(harness.getSetStateCount(), 0, "关闭态初次挂载不得执行多余 setAsyncSubmenus / setSubmenuClosing 调度");

  // 2) 关闭态连续 80 次收到新数组 items（模拟流式输出高频父重渲染）：仍保持零 setState
  for (let i = 1; i <= 80; i += 1) {
    harness.render(() => ContextMenu({ open: false, items: makeStaticItems(i) }));
    harness.flushEffects();
  }
  assert.equal(harness.getSetStateCount(), 0, "关闭态频繁传入新数组 items 不得调度 DefaultLane 状态更新");

  // 3) 打开带异步子菜单的菜单并预加载，再关闭时必须中止 AbortSignal 并重置异步状态；之后继续关闭态重渲染再次归零
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    visualViewport: null,
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false }),
  };
  globalThis.document = {
    activeElement: null,
    body: { nodeType: 1 },
    documentElement: null,
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    let capturedSignal = null;
    let loadCalls = 0;
    const asyncItems = [
      {
        id: "openWith",
        label: "打开方式",
        preloadSubmenu: true,
        loadSubmenu: ({ signal }) => {
          loadCalls += 1;
          capturedSignal = signal;
          return new Promise(() => {});
        },
      },
    ];
    harness.render(() => ContextMenu({ open: true, items: asyncItems, anchorPoint: { x: 20, y: 20 } }));
    harness.flushEffects();
    assert.equal(loadCalls, 1, "打开菜单应触发异步二级菜单预加载");
    assert.equal(capturedSignal?.aborted, false, "打开期间在途预加载信号不得被中止");

    harness.resetSetStateCount();
    harness.render(() => ContextMenu({ open: false, items: asyncItems, anchorPoint: { x: 20, y: 20 } }));
    harness.flushEffects();
    assert.equal(capturedSignal?.aborted, true, "关闭菜单必须中止在途异步二级菜单请求");
    assert.ok(harness.getSetStateCount() > 0, "关闭有异步状态的菜单时必须执行一次异步状态重置");

    harness.resetSetStateCount();
    for (let i = 0; i < 20; i += 1) {
      harness.render(() => ContextMenu({ open: false, items: makeStaticItems(i) }));
      harness.flushEffects();
    }
    assert.equal(harness.getSetStateCount(), 0, "异步子菜单状态清空后，关闭态继续高频重渲染不得再次触发 setState");
  } finally {
    harness.cleanup();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test("useImageContextMenu 与 TextContextMenu：首次打开前延迟挂载、打开后保持稳定 items 引用与关闭退场", async () => {
  const { React, loadUi } = await uiPrimitivesLoader.load();
  const { useImageContextMenu } = await loadUi("apps/elves-workspace/src/workspace/media/useImageContextMenu.tsx");

  const harness = createStatefulHookHarness(React);
  const first = harness.render(() => useImageContextMenu({ ariaLabel: "图片操作" }));
  assert.equal(first.isOpen, false);
  assert.equal(first.contextMenuNode, null, "从未打开图片右键菜单前不得预挂载 ContextMenu 节点");

  // 打开菜单：挂载 ContextMenu 且 open=true
  first.openForImage({ preventDefault() {}, stopPropagation() {}, clientX: 48, clientY: 64 }, { tagName: "IMG" });
  const opened = harness.render(() => useImageContextMenu({ ariaLabel: "图片操作" }));
  assert.equal(opened.isOpen, true);
  assert.ok(opened.contextMenuNode, "打开后必须挂载 ContextMenu 节点");
  const openItemsRef = opened.contextMenuNode.props.items;
  const openOnChangeRef = opened.contextMenuNode.props.onOpenChange;
  assert.equal(opened.contextMenuNode.props.open, true);

  // 关闭菜单后保持挂载以完整播放 120ms 退场动效，且重渲染期间 items / onOpenChange 引用严格稳定
  opened.close();
  const closed1 = harness.render(() => useImageContextMenu({ ariaLabel: "图片操作" }));
  const closed2 = harness.render(() => useImageContextMenu({ ariaLabel: "图片操作" }));
  assert.equal(closed1.isOpen, false);
  assert.ok(closed1.contextMenuNode, "首次打开后关闭须保留节点挂载以播放 120ms 退场动效");
  assert.equal(closed1.contextMenuNode.props.open, false);
  assert.equal(closed1.contextMenuNode.props.items, openItemsRef, "关闭后 items 引用必须保持稳定");
  assert.equal(closed2.contextMenuNode.props.items, openItemsRef, "持续父重渲染期间 items 引用不得重建");
  assert.equal(closed2.contextMenuNode.props.onOpenChange, openOnChangeRef, "持续父重渲染期间 onOpenChange 引用不得重建");

  // TextContextMenu 关闭态不再向 ContextMenu 传入字面量新空数组
  const textMenuSrc = readFileSync(path.join(REPO_ROOT, "packages/elves-ui/src/components/TextContextMenu.tsx"), "utf8");
  assert.doesNotMatch(textMenuSrc, /<ContextMenu[^>]*items=\{\[\]\}/, "TextContextMenu 不得向 ContextMenu 传入字面量 items={[]}");
  assert.doesNotMatch(textMenuSrc, /items=\{menuState\?\.items \?\? \[\]\}/, "TextContextMenu 关闭态不得通过 ?? [] 每次新建数组");
});
