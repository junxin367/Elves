import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import rawVm from "node:vm";
import { loadHarnessCss } from "../harness-css-helper.mjs";
import { menuHorizontalLeft } from "../../assets/harness/ui/position.js";
import { localFileReference } from "../../assets/harness/file-reference.js";
import {
  app,
  deferred,
  nodeVm,
  platform,
  popupSource,
  sessionFiles,
  sessionMenuSource,
  sourceSection,
  storage,
  vm,
  wiredVm,
  workspaceOpenInSource,
} from "./shared-core.mjs";
import {
  sessionFilterPopupHarness,
  sessionMenuPositionHarness,
  themeDiagnosticsHarness,
} from "./shared-harnesses.mjs";

function richFileHarness() {
  const node = (tag, className = "", textContent = "") => ({
    tag, className, text: textContent, children: [], attributes: {},
    get textContent() { return this.text + this.children.map(child => child.textContent).join(""); },
    set textContent(value) { this.text = value; this.children = []; },
    style: { setProperty(name, value) { this[name] = value; } }, disabled: false,
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.text = ""; this.children = children; },
    setAttribute(name, value) { this.attributes[name] = value; },
  });
  const context = vm.createContext({ nativeConnectionVersion: 1,
    node, displayWorkspaceName: value => value,
    control: (label, click) => Object.assign(node("button", "", label), { click }),
  });
  const from = sessionFiles.indexOf("export function validRichFilePreview(");
  const to = sessionFiles.indexOf("const bytesLabel =", from);
  vm.runInContext(sessionFiles.slice(from, to).replace(/^export /gm, ""), context);
  const all = root => [root, ...root.children.flatMap(all)];
  return { context, all };
}


test("表格文档预览验证结构与总量，拒绝错误行号、越界列和未知内容块", () => {
  const h = richFileHarness();
  const value = { kind: "spreadsheet", sheets: [{
    name: "中文表", columnCount: 2, truncated: false,
    rows: [{ number: 1, cells: ["号码", "说明"] }, { number: 1048576, cells: ["00123", "<script>"] }],
  }] };
  assert.equal(h.context.validRichFilePreview(value), true);
  for (const change of [
    value => value.sheets[0].rows[1].number = 1,
    value => value.sheets[0].rows[1].number = -1,
    value => value.sheets[0].columnCount = 101,
    value => value.sheets[0].rows[1].cells = [1],
    value => value.sheets[0].rows[1].cells = ["x".repeat(16385)],
    value => value.sheets = Array.from({ length: 21 }, () => value.sheets[0]),
  ]) {
    const invalid = structuredClone(value); change(invalid);
    assert.equal(h.context.validRichFilePreview(invalid), false);
  }
  const document = { kind: "document", sections: [{ title: "第 1 页", blocks: [
    { kind: "heading", text: "标题" }, { kind: "paragraph", text: "正文" },
    { kind: "table", rows: [["单元格"]] },
  ] }] };
  assert.equal(h.context.validRichFilePreview(document), true);
  document.sections[0].blocks.push({ kind: "html", text: "<script>" });
  assert.equal(h.context.validRichFilePreview(document), false);
});


test("CSV、TSV、ODS 的空布局数组可预览，缺省列宽与完整列宽兼容，残缺列宽仍拒绝", () => {
  const h = richFileHarness();
  // 对齐 SheetBuilder::finish 实际序列化：无原始列宽时返回 []，不能只测省略字段的手写响应。
  const value = { kind: "spreadsheet", sheets: [{
    name: "工作表", columnCount: 3, truncated: false, merges: [], columnWidths: [], styles: [],
    rows: [{ number: 1, cells: ["名称", "号码", "说明"] },
      { number: 2, cells: ["示例", "001234", "换行\n逗号,引号"] }, { number: 3, cells: ["短行"] }],
  }] };
  assert.equal(h.context.validRichFilePreview(value), true);
  const root = h.context.renderRichFilePreview(value, { layout: "original" }), nodes = h.all(root);
  assert.equal(nodes.find(node => node.tag === "table").style.width, "calc(360px + var(--sheet-row-number-width,44px))");
  assert.deepEqual(nodes.filter(node => node.tag === "col").map(node => node.style.width),
    ["var(--sheet-row-number-width,44px)", "120px", "120px", "120px"]);
  assert.equal(nodes.some(node => node.tag === "td" && node.textContent === "001234"), true);
  assert.equal(nodes.some(node => node.tag === "td" && node.textContent === "换行\n逗号,引号"), true);
  for (const columnWidths of [undefined, null, [], [1, 32, 480], [54, 120, 180]]) {
    const compatible = structuredClone(value);
    compatible.sheets[0].columnWidths = columnWidths;
    assert.equal(h.context.validRichFilePreview(compatible), true);
  }
  for (const columnWidths of [[120], [120, 120, 120, 120], [120, 0, 120],
    [120, 481, 120], [120, 120.5, 120], ["120", 120, 120], ""]) {
    const invalid = structuredClone(value);
    invalid.sheets[0].columnWidths = columnWidths;
    assert.equal(h.context.validRichFilePreview(invalid), false);
  }
});


test("Excel 多表切换和每页100行保留页码，空表与稀疏行号可以阅读", () => {
  const h = richFileHarness(), state = {};
  const value = { kind: "spreadsheet", sheets: [
    { name: "数据", columnCount: 2, truncated: false,
      rows: Array.from({ length: 215 }, (_, index) => ({ number: index + 1000, cells: [`row-${index}`, "00123"] })) },
    { name: "空表", columnCount: 0, truncated: false, rows: [] },
  ] };
  let changes = 0;
  const root = h.context.renderRichFilePreview(value, state, () => changes++);
  const find = predicate => h.all(root).filter(predicate);
  assert.equal(find(node => node.tag === "td").length, 200);
  assert.equal(find(node => node.tag === "th" && node.scope === "row")[0].textContent, "1000");
  find(node => node.tag === "button" && node.attributes["aria-label"] === "下一页")[0].click();
  assert.equal(state.page, 1);
  assert.equal(find(node => node.tag === "td")[0].textContent, "row-100");
  const restored = h.context.renderRichFilePreview(value, { ...state });
  assert.equal(h.all(restored).find(node => node.tag === "td").textContent, "row-100");
  find(node => node.attributes.role === "tab" && node.textContent === "空表")[0].click();
  assert.equal(state.sheet, 1);
  assert.equal(state.page, 0);
  assert.equal(find(node => node.tag === "p" && node.textContent === "此表格为空").length, 1);
  assert.equal(changes, 2);
  assert.equal(h.context.spreadsheetColumn(26), "AA");
});


test("文档正文和表格中的HTML只作为文字，不创建脚本、图片或外链", () => {
  const h = richFileHarness();
  const source = '<img src="https://example.invalid" onerror="alert(1)"><script>bad()</script>';
  const value = { kind: "document", sections: [{ title: "文档", blocks: [
    { kind: "paragraph", text: source }, { kind: "table", rows: [[source, "00123"]] },
  ] }] };
  const root = h.context.renderRichFilePreview(value), nodes = h.all(root);
  assert.equal(nodes.filter(node => ["img", "script", "iframe", "a"].includes(node.tag)).length, 0);
  assert.equal(nodes.filter(node => node.textContent === source).length, 2);
  assert.equal(nodes.some(node => node.tag === "td" && node.textContent === "00123"), true);
});


test("Excel 合并范围保留横纵跨度、固定列宽和跨页左上角内容，不复制被覆盖的空格", () => {
  const h = richFileHarness(), rows = Array.from({ length: 105 }, (_, index) => ({
    number: index + 1, cells: index === 0 ? ["横向标题", "", "第三列"]
      : index === 98 ? ["纵向合并", "", "值"] : ["", "", `row-${index + 1}`],
  }));
  const sheet = { name: "合并表", columnCount: 3, truncated: false,
    columnWidths: [54, 96, 130], rows, merges: [
      { startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 },
      { startRow: 99, endRow: 103, startColumn: 0, endColumn: 1 },
    ] };
  const value = { kind: "spreadsheet", sheets: [sheet] };
  assert.equal(h.context.validRichFilePreview(value), true);
  const root = h.context.renderRichFilePreview(value, { layout: "original" });
  let cells = h.all(root).filter(node => node.tag === "td");
  const heading = cells.find(node => node.textContent === "横向标题");
  assert.equal(heading.colSpan, 2); assert.equal(heading.rowSpan, 1);
  assert.equal(cells.filter(node => node.attributes["data-row"] === "1").length, 2);
  const merged = cells.find(node => node.textContent === "纵向合并");
  assert.equal(merged.rowSpan, 2); assert.equal(merged.colSpan, 2);
  assert.equal(h.all(root).find(node => node.tag === "table").style.width, "calc(280px + var(--sheet-row-number-width,44px))");
  assert.deepEqual(h.all(root).filter(node => node.tag === "col").map(node => node.style.width),
    ["var(--sheet-row-number-width,44px)", "54px", "96px", "130px"]);
  h.all(root).find(node => node.tag === "button" && node.attributes["aria-label"] === "下一页").click();
  cells = h.all(root).filter(node => node.tag === "td");
  const continued = cells.find(node => node.textContent === "纵向合并");
  assert.equal(continued.rowSpan, 3);
  assert.equal(continued.attributes["data-row"], "101");
  assert.equal(cells.filter(node => node.attributes["data-row"] === "102").length, 1);
  assert.equal(sheet.rows[100].cells[0], "", "分页渲染不能改写原始数据");
  for (const change of [
    sheet => sheet.merges.push({ ...sheet.merges[0] }),
    sheet => sheet.merges[0].endColumn = 3,
    sheet => sheet.merges[0].endRow = 10000,
    sheet => sheet.columnWidths[0] = -1,
    sheet => sheet.rows = sheet.rows.filter(row => row.number !== 100),
  ]) {
    const invalid = structuredClone(value); change(invalid.sheets[0]);
    assert.equal(h.context.validRichFilePreview(invalid), false);
  }
});


test("Excel 原始背景字号和文字效果按样式索引应用，行数交给文件大小信息行", () => {
  const h = richFileHarness(), style = {
    background: "#17365D", color: "#FFFFFF", fontSize: 16,
    bold: true, italic: true, underline: true, strike: false,
    horizontal: "center", vertical: "middle", wrap: true,
  };
  const value = { kind: "spreadsheet", sheets: [{ name: "样式", columnCount: 2, truncated: false,
    rows: [{ number: 1, cells: ["标题", ""], styleIds: [0, 0] }],
    styles: [style], merges: [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }],
  }] };
  assert.equal(h.context.validRichFilePreview(value), true);
  let range;
  const root = h.context.renderRichFilePreview(value, {}, null, { onRange: value => { range = value; } });
  const cell = h.all(root).find(node => node.tag === "td");
  assert.equal(cell.style.backgroundColor, "#17365D");
  assert.equal(cell.style.color, "#FFFFFF");
  assert.match(cell.style.fontSize, /file-reading-font-size/);
  assert.equal(cell.style.fontWeight, "700");
  assert.equal(cell.style.fontStyle, "italic");
  assert.equal(cell.style.textAlign, "center");
  assert.equal(cell.style.verticalAlign, "middle");
  assert.equal(h.all(range).some(node => node.textContent === "1–1 / 1 行"), true);
  assert.equal(h.all(root).some(node => node.textContent === "1–1 / 1 行"), false);
  for (const change of [
    value => value.sheets[0].styles[0].background = "url(https://example.invalid)",
    value => value.sheets[0].styles[0].fontSize = 1000,
    value => value.sheets[0].rows[0].styleIds = [10, 0],
  ]) {
    const invalid = structuredClone(value); change(invalid);
    assert.equal(h.context.validRichFilePreview(invalid), false);
  }
});


test("原始布局使用文件行高，自动换行允许增高，紧凑布局解除文件固定高度", () => {
  const h = richFileHarness(), value = { kind: "spreadsheet", sheets: [{
    name: "尺寸", columnCount: 2, columnWidths: [480, 200], defaultRowHeight: 24, truncated: false,
    rows: [{ number: 1, height: 80, cells: ["短", "一行\n第二行"] }, { number: 2, cells: ["末行", "值"] }],
  }] };
  assert.equal(h.context.validRichFilePreview(value), true);
  const fixed = h.context.renderRichFilePreview(value, { layout: "original", wrap: false });
  const fixedCells = h.all(fixed).filter(node => node.className === "session-files-cell-content");
  assert.equal(fixedCells[0].style.height, "79px");
  assert.equal(fixedCells[2].style.height, "23px");
  assert.equal(h.all(fixed).find(node => node.tag === "td").style.whiteSpace, "pre");
  const wrapped = h.context.renderRichFilePreview(value, { layout: "original", wrap: true });
  assert.equal(h.all(wrapped).find(node => node.className === "session-files-cell-content").style.minHeight, "79px");
  assert.equal(h.all(wrapped).find(node => node.tag === "td").style.whiteSpace, "pre-wrap");
  const compact = h.context.renderRichFilePreview(value, { layout: "compact", wrap: true });
  assert.equal(h.all(compact).find(node => node.className === "session-files-cell-content").style.height, undefined);
  assert.equal(h.all(compact).find(node => node.className === "session-files-cell-content").style.minHeight, undefined);
  assert.equal(h.all(compact).find(node => node.tag === "table").attributes["data-layout"], "compact");
  assert.equal(h.all(compact).filter(node => node.tag === "col")[1].style.width.startsWith("clamp(48px,"), true);
  for (const change of [
    value => value.sheets[0].rows[0].height = 0,
    value => value.sheets[0].rows[0].height = Infinity,
    value => value.sheets[0].rows[0].height = "80",
    value => value.sheets[0].defaultRowHeight = 2049,
    value => value.sheets[0].defaultRowHeight = -1,
  ]) {
    const invalid = structuredClone(value); change(invalid);
    assert.equal(h.context.validRichFilePreview(invalid), false);
  }
});


test("紧凑列宽测量整张表且有上限，合并标题分摊宽度，翻页不跳变", () => {
  const h = richFileHarness(), measure = text => text.length * 10;
  const rows = [{ number: 1, cells: ["合并标题".repeat(10), "", "短"] },
    { number: 2, cells: ["A", "B", "多".repeat(100)] }];
  const widths = h.context.compactSpreadsheetWidths(rows, 3, [],
    [{ startRow: 1, endRow: 1, startColumn: 0, endColumn: 1 }], measure);
  assert.equal(widths[0], widths[1], "合并标题不能只撑宽 A 列");
  assert.match(widths[0], /^clamp\(48px,calc\(/);
  assert.match(widths[2], /,480px\)$/);
  const value = { kind: "spreadsheet", sheets: [{
    name: "跨页", columnCount: 1, columnWidths: [480], truncated: false,
    rows: Array.from({ length: 105 }, (_, index) => ({ number: index + 1, cells: [index === 104 ? "很长的末页内容".repeat(30) : "短"] })),
  }] }, state = { layout: "compact", wrap: false };
  const root = h.context.renderRichFilePreview(value, state);
  const firstWidth = h.all(root).find(node => node.tag === "table").style.width;
  h.all(root).find(node => node.attributes["aria-label"] === "下一页").click();
  assert.equal(h.all(root).find(node => node.tag === "table").style.width, firstWidth);
  assert.equal(state.layout, "compact");
  assert.equal(state.wrap, false);
  assert.equal(state.page, 1);
});


test("服务子智能体按独立能力启用，旧后台保持禁用且子会话始终只读", () => {
  const context = { session: { readOnly: false, capabilities: {} },
    selectedId: "child", thread: { id: "child", viewKind: "subagent", readOnly: true },
    relatedThreadViews: new Map(), relatedSessionView: null, normalizeRelatedView: value => value };
  vm.createContext(context);
  context.nativeConnectionVersion ??= 1;
  vm.runInContext(sourceSection("function subagentsEnabled(", "function threadReadOnlyMessage("), context);
  assert.equal(context.subagentsEnabled(), false);
  context.session.capabilities.serviceSubagents = true;
  assert.equal(context.subagentsEnabled(), true);
  assert.equal(context.sideThreadsEnabled(), false);
  context.session.capabilities.serviceSideThreads = true;
  assert.equal(context.sideThreadsEnabled(), true);
  assert.equal(context.threadReadOnly(), true);
  assert.equal(context.threadReadOnly("main"), false);
  delete context.session.capabilities.serviceSubagents;
  assert.equal(context.subagentsEnabled(), false);
});


test("只把活跃 computer-use 工具识别为 Escape 关闭目标，不误判普通工具", () => {
  const context = { turns: new Map() };
  vm.createContext(context);
  vm.runInContext(sourceSection("function computerUseTool("), context);
  const active = item => ({ id: "tool", status: "inProgress", ...item });
  context.turns.set("ordinary", { status: "inProgress", items: [
    { id: "shell", type: "commandExecution", status: "inProgress" }
  ] });
  assert.equal(context.isComputerUseActive(), false);
  context.turns.set("browser", { status: "inProgress", items: [
    active({ pluginId: "unified-computer-use@openai-bundled" })
  ] });
  assert.equal(context.isComputerUseActive(), true);
  context.turns.set("completed", { status: "completed", items: [
    { id: "tool", pluginId: "unified-computer-use@openai-bundled", status: "completed" }
  ] });
  assert.equal(context.isComputerUseActive(), true, "旧完成轮次不能覆盖仍活跃的 computer-use 轮次");
  context.turns.delete("browser");
  assert.equal(context.isComputerUseActive(), false);
});


test("全局 Escape 只在 computer-use 活跃时发送 turn interrupt", () => {
  const listeners = new Map(), stops = [];
  const workspace = { classList: { contains: () => false } };
  const document = {
    documentElement: { dataset: {} },
    addEventListener: (name, handler) => listeners.set(name, handler),
    querySelector: () => null
  };
  const context = nodeVm.createContext({
    document,
    window: { addEventListener() {} },
    $: selector => selector === ".workspace[hidden]" ? null
      : selector === ".workspace" ? workspace
      : ["#model-settings", "#skill-menu"].includes(selector) ? { hidden: true }
      : null,
    activePopup: null, contextUsageTip: null, claudeUsageState: null, queueDrag: null,
    closeComposerMenus() {}, closeContextUsageTip() {}, closeClaudeUsageTip() {},
    closePopup() {}, closeMobileSidebar() {}, handleSideThreadShortcut: () => false,
    workspaceSidePanel: false, requestSidePanelClose: () => assert.fail("侧边 Esc 不得请求关闭面板"),
    relatedSessionView: null, sideCreationView: null,
    isComputerUseActive: () => context.computerUse,
    stopGeneration: () => { stops.push(true); return Promise.resolve(); },
    getMainConversationPane: () => ({ mode: "main", capabilities: { escComputerUseStop: true }, stopGeneration: () => context.stopGeneration() }),
    notice() {}, selectedId: "thread-a", selectionToken: "token",
    computerUse: true
  });
  vm.runInContext(sourceSection("function installGlobalInputHandlers()"), context);
  context.installGlobalInputHandlers();
  const pressEscape = (target = null) => {
    const event = { key: "Escape", isComposing: false, defaultPrevented: false, target,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} };
    listeners.get("keydown")(event);
    return event;
  };
  assert.equal(pressEscape().defaultPrevented, true);
  assert.equal(stops.length, 1);
  context.computerUse = false;
  assert.equal(pressEscape().defaultPrevented, false);
  assert.equal(stops.length, 1);
  let returned = 0, popupClosed = 0;
  const dockTarget = { closest: sel => sel === ".workspace-reader" ? {} : null };
  context.relatedSessionView = { kind: "side", threadId: "side-a" };
  context.returnToParentSession = async () => returned++;
  assert.equal(pressEscape(dockTarget).defaultPrevented, false, "侧边 Esc 不拦截默认操作，也不关闭或返回");
  assert.equal(returned, 0);
  assert.equal(stops.length, 1);
  context.activePopup = {};
  context.closePopup = () => { popupClosed++; context.activePopup = null; };
  assert.equal(pressEscape(dockTarget).defaultPrevented, true);
  assert.equal(popupClosed, 1, "侧边菜单仍优先响应 Esc");
  context.document.querySelector = () => ({ open: true });
  assert.equal(pressEscape(dockTarget).defaultPrevented, false, "弹窗原生 Escape 取消不能被侧边标签阻止");
  assert.equal(returned, 0);
  context.document.querySelector = () => null;
  assert.equal(pressEscape().defaultPrevented, true);
  assert.equal(returned, 1, "手机整页关联会话的返回行为保持");
});


test("会话菜单分离子智能体读取和侧边写入，并按连接代次退役旧请求", () => {
  let current = { deviceId: "device", cacheScope: "scope", threadId: "parent", connected: true,
    subagentsEnabled: true, sideThreadsEnabled: false, relatedScope: "service:1" };
  const context = vm.createContext({ nativeConnectionVersion: 1, getContext: () => current, nonempty: value => typeof value === "string" && !!value });
  vm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function readContext("),
    sessionMenuSource.indexOf("  function syncContext(")) + sessionMenuSource.slice(
      sessionMenuSource.indexOf("  const canRead ="), sessionMenuSource.indexOf("  function entryFor("))
      + "\nglobalThis.permissions = value => [canRead(value), canMutate(value)];", context);
  const service = context.readContext();
  assert.deepEqual(Array.from(context.permissions(service)), [true, false]);
  current = { ...current, sideThreadsEnabled: true, relatedScope: "service:2" };
  const reconnected = context.readContext();
  assert.deepEqual(Array.from(context.permissions(reconnected)), [true, true]);
  assert.notEqual(reconnected.owner, service.owner);
  current = { ...current, subagentsEnabled: false, sideThreadsEnabled: false };
  assert.deepEqual(Array.from(context.permissions(context.readContext())), [false, false]);
});


test("本机会话列表右键菜单固定六项顺序，复制子菜单使用工作路径与统一封装的会话 ID 格式", async () => {
  const { formatSessionIdForCopy, copySessionId } = await import("../../assets/harness/session-id-copy.js");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    backend: "claude",
    instanceId: "claude:wsl:fixture",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us claude xxxxxxxx");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    backend: "claude",
    instanceId: "claude:local",
    wslDistribution: null,
  }), "claude xxxxxxxx");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-abc123",
    nativeId: "abc123",
    backend: "antigravity",
    instanceId: "antigravity:wsl:fixture",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us antigravity abc123");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-abc123",
    nativeId: "abc123",
    instanceId: "antigravity:local",
  }), "antigravity abc123");
  assert.equal(formatSessionIdForCopy({
    id: "codex-thread-1",
    instanceId: "codex:local",
    cwd: "\\\\wsl.localhost\\wsl-cc-us\\home\\junes",
  }), "codex codex-thread-1");
  // 大小写混合、首尾空白、nativeId 空白回退、缺省 instanceId 及冲突判定
  assert.equal(formatSessionIdForCopy({
    id: " x ",
    nativeId: "   ",
    instanceId: " CLAUDE:WSL:FIXTURE ",
    wslDistribution: " wsl-cc-us ",
  }), "wsl-cc-us claude x", "instanceId 大小写混合与 nativeId 空白回退应稳定规范化");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
    wslDistribution: "wsl-cc-us",
  }), "claude xxxxxxxx", "明确本机 instanceId 不应被残留 wslDistribution 改判为 WSL");
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us claude xxxxxxxx", "缺省 instanceId 时可按 wslDistribution 与标准 id 前缀解析");
  assert.equal(formatSessionIdForCopy({
    id: "claude-agent-01234567-89ab-4cde-8fab-0123456789ab-sub1",
    nativeId: "sub1",
  }), "claude sub1", "无 backend/instanceId 时可识别标准 Claude 子智能体 id");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-agent-parent__child",
    nativeId: "child",
  }), "antigravity child", "无 backend/instanceId 时可识别标准 Antigravity 子智能体 id");
  assert.equal(formatSessionIdForCopy({ id: "legacy-codex-id" }), "codex legacy-codex-id");
  // 畸形、矛盾、含空白/控制字符及缺失信息一律拒绝返回空串
  assert.equal(formatSessionIdForCopy({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:wsl:fixture",
  }), "", "已确认 WSL 却缺少发行版名称时不得生成不完整 ID");
  assert.equal(formatSessionIdForCopy({ nativeId: "only-native-id" }), "", "无法确认实例名称时不得生成不完整 ID");
  assert.equal(formatSessionIdForCopy({ id: "   ", nativeId: "  " }), "", "空白会话 ID 应返回空串");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: ":wsl:fixture", wslDistribution: "wsl-cc-us" }), "",
    "冒号首位的畸形 instanceId 不得回退为 codex");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude" }), "",
    "缺少冒号的畸形 instanceId 应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude:" }), "",
    "缺少作用域段的畸形 instanceId 应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude:wsl", wslDistribution: "wsl-cc-us" }), "",
    "缺少标识段的残缺 WSL instanceId 不得误判为本机会话");
  assert.equal(formatSessionIdForCopy({ id: "x", instanceId: "claude:wsl:", wslDistribution: "wsl-cc-us" }), "",
    "尾随空段的残缺 WSL instanceId 应拒绝");
  assert.equal(formatSessionIdForCopy({
    id: "antigravity-abc123",
    nativeId: "abc123",
    instanceId: "antigravity:wsl:wsl-cc-us:junes",
    wslDistribution: "wsl-cc-us",
  }), "wsl-cc-us antigravity abc123", "多段 WSL instanceId 应正常识别为 WSL 会话");
  assert.equal(formatSessionIdForCopy({ id: "x", backend: "codex", instanceId: "claude:local" }), "",
    "backend 与 instanceId 前缀矛盾时应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "claude-123" }), "",
    "非标 claude- 前缀且缺少 backend/instanceId 时不得误归为 codex");
  assert.equal(formatSessionIdForCopy({
    id: "x", backend: "claude", instanceId: "claude:wsl:fixture", wslDistribution: "wsl\ncc",
  }), "", "含换行/控制字符的发行版名称应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", backend: "claude wsl" }), "", "含空格的 backend 应拒绝");
  assert.equal(formatSessionIdForCopy({ id: "x", nativeId: "bad id", backend: "claude" }), "", "含空格的 nativeId 应拒绝");

  const written = [];
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:wsl:fixture",
    wslDistribution: "wsl-cc-us",
  }, { writeText: async (text, opts) => { written.push({ text, opts }); return 1; } }), true);
  assert.deepEqual(written, [{ text: "wsl-cc-us claude xxxxxxxx", opts: undefined }]);
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { silent: true, writeText: async (text, opts) => { written.push({ text, opts }); } }), true);
  assert.deepEqual(written.at(-1), { text: "claude xxxxxxxx", opts: { silent: true } });
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { writeText: async () => false }), false);
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { writeText: async () => { throw new Error("clipboard denied"); } }), false);
  assert.equal(await copySessionId({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "xxxxxxxx",
    instanceId: "claude:local",
  }, { writeText: null }), false);
  assert.equal(await copySessionId({
    id: "wsl-id",
    instanceId: "claude:wsl:fixture",
  }, { writeText: async text => { written.push({ text }); return true; } }), false);
  assert.equal(written.length, 2, "无效或不完整会话 ID 不应触发剪贴板写入");

  // VM 装配边界：未提供 copyText 不抛 ReferenceError、后置挂载 copyText 生效、源码内声明同名绑定不冲突、options=null 安全
  const lateCopied = [], vmNoCopyCtx = nodeVm.createContext({});
  nodeVm.runInContext("globalThis.runCopy = (item, opts) => copySessionId(item, opts);", vmNoCopyCtx);
  assert.equal(await vmNoCopyCtx.runCopy({ id: "t-1", instanceId: "codex:local" }, null), false);
  vmNoCopyCtx.copyText = value => { lateCopied.push(value); return true; };
  assert.equal(await vmNoCopyCtx.runCopy({ id: "t-1", instanceId: "codex:local" }, null), true);
  assert.deepEqual(lateCopied, ["codex t-1"]);
  const localDeclCtx = nodeVm.createContext({});
  nodeVm.runInContext("const formatSessionIdForCopy = () => 'custom'; globalThis.out = formatSessionIdForCopy();", localDeclCtx);
  assert.equal(localDeclCtx.out, "custom", "片段内已声明同名函数时 wireVm 不得提前注入导致重声明报错");

  const copied = [], context = nodeVm.createContext({
    copyText: value => copied.push(value),
  });
  nodeVm.runInContext(sourceSection("function threadMenuOptions(", "function syncClientUnreadBadge("), context);
  const callbacks = {
    openWindow() {}, togglePinned() {}, rename() {}, deleteThread() {},
  };
  const options = context.threadMenuOptions({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "native-session-id", instanceId: "claude:wsl:fixture", wslDistribution: "claude-us",
    cliCommand: "wsl.exe --distribution claude-us --user junes claude attach 1234",
    cwd: "E:\\workspace\\Elves",
  }, { ...callbacks, independentWindow: true, openIn: { submenu: [], disabled: false } });
  assert.deepEqual(Array.from(options, option => option.label), [
    "重命名", "置顶", "独立窗口打开", "复制", "打开方式", "删除会话"
  ]);
  assert.equal(options[2].disabled, false);
  assert.equal(options[4].disabled, false);
  assert.deepEqual(Array.from(options[3].submenu, option => option.label), ["复制工作路径", "复制会话 ID"]);
  options[3].submenu[0].action(); options[3].submenu[1].action();
  assert.deepEqual(copied, [
    "E:\\workspace\\Elves",
    "claude-us claude native-session-id",
  ]);
  const local = context.threadMenuOptions({ id: "local-id", instanceId: "codex:local",
    cwd: "\\\\wsl.localhost\\claude-us\\home\\junes" }, {
      ...callbacks, pinned: true, independentWindow: true, openIn: { disabled: true } });
  assert.equal(local[1].label, "取消置顶");
  assert.equal(local[2].disabled, false);
  assert.equal(local[4].disabled, true);
  local[3].submenu[1].action();
  assert.equal(copied.at(-1), "codex local-id", "WSL 目录不能将本机会话改成 WSL 实例");
  const localClaude = context.threadMenuOptions({
    id: "claude-01234567-89ab-4cde-8fab-0123456789ab",
    nativeId: "local-claude-id",
    backend: "claude",
    instanceId: "claude:local",
  }, callbacks);
  localClaude[2].submenu[1].action();
  assert.equal(copied.at(-1), "claude local-claude-id", "本机 Claude 会话应按 实例名称 会话 ID 格式复制");
  const missing = context.threadMenuOptions({ id: "wsl-id", instanceId: "claude:wsl:fixture" }, callbacks);
  assert.ok(missing.find(option => option.value === "copy").submenu.every(option => option.disabled),
    "缺少路径或 WSL 名称时保留禁用项");
  const pending = context.threadMenuOptions({ id: "local-id" }, { ...callbacks, deletion: { state: "confirming" },
    independentWindow: true, openIn: { submenu: [], disabled: false } });
  assert.ok([0, 1, 2, 4, 5].every(index => pending[index].disabled));
  assert.equal(options.some(option => option.label === "复制会话命令" || option.label === "打开会话"), false);
});


test("独立窗口只限可信本机，远程旧链接、文件右键和旧菜单回调都不能打开窗口", async () => {
  const previewSource = await readFile(new URL("../../assets/harness/workspace-preview.js", import.meta.url), "utf8");
  const section = (source, start, end) => {
    const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
    assert.ok(first >= 0 && last > first);
    return source.slice(first, last).replace(/^export /gm, "");
  };
  const windowActions = [
    section(platform, "export function isAndroidContainer(", "export function performAndroidHapticFeedback("),
    section(previewSource, "export function normalizeWorkspacePreview(", "function publishAppearance("),
    section(previewSource, "export function openWorkspacePreviewWindow(", "function applyAppearance("),
    sourceSection("function stripExtendedPathPrefix(", "function localFileReferenceActions("),
    sourceSection("function openWorkspaceFileContextMenu(", "function renameSidebarThread("),
    sourceSection("function applyWorkspaceWindowMode(", "function installSessionWindowTitleSync("),
  ].join("\n");
  const item = { id: "thread-a", cwd: "E:/repo" }, file = {
    kind: "change", path: "src/main.rs", repository: "nested", section: "staged",
    root: "E:/repo", repositoryRoot: "E:/repo/nested"
  };
  for (const fixture of [
    { label: "本机", local: true, bridge: true },
    { label: "远程 PC" },
    { label: "远程手机", width: 390 },
    { label: "PWA" },
    { label: "Android 宽屏", android: true },
    { label: "远程即使有桥也不可打开", bridge: true },
    { label: "没有原生桥的本机入口", local: true },
  ]) {
    const opened = [], previews = [], popups = [], notices = [], copied = [], browsers = [], openedItems = [], nativeOpens = [];
    const owner = { threadId: item.id, deviceId: "device-a", cacheScope: "device-a" };
    const trigger = { isConnected: true, setAttribute() {}, getAttribute() { return null; } };
    const context = rawVm.createContext({
      URLSearchParams,
      window: { open: (...args) => popups.push(args) },
      location: { search: "?sessionWindow=1", hash: "#thread=thread-a" },
      document: { documentElement: { dataset: {} } }, workspaceSidePanel: false,
      __ELVES_CLIENT__: fixture.bridge ? { open: id => opened.push(id), openPreview: target => previews.push(target) } : null,
      __TAURI__: fixture.bridge ? { core: { invoke() {} } } : null,
      ElvesAndroid: fixture.android ? { postMessage() {} } : null,
      session: { transport: fixture.local ? "desktop" : "remote", device: { id: owner.deviceId } },
      thread: item,
      sidebar: { recent: [item], pinnedThreads: [], projects: [] },
      validRelatedThreadId: id => id === item.id, privateInputScope: value => value?.device.id,
      matchMedia: () => ({ matches: (fixture.width || 1440) >= 761 }),
      publishAppearance() {}, notice: message => notices.push(message), openPopup() {},
      copyText: value => copied.push(value),
      openLocalFileInBrowser: (...args) => browsers.push(args),
      applicationIcon: name => name,
      fileOpenInMenu: fixture.local && fixture.bridge ? (path, { getItem }) => ({
        disabled: !getItem(), submenu: [], openTarget: target => { if (getItem()) nativeOpens.push([path, target.target]); }
      }) : () => null,
    });
    wiredVm.runInContext(windowActions, context);
    context.applyWorkspaceWindowMode();
    const supported = fixture.local && fixture.bridge;
    // 同时确认本机授权和原生桥后才解释布局参数；远程地址中的会话定位不变。
    assert.equal(context.document.documentElement.dataset.sessionWindow, supported ? "true" : undefined, fixture.label);
    assert.equal(context.location.hash, "#thread=thread-a");
    assert.equal(context.independentThreadWindowAvailable(), !!supported, fixture.label);
    context.openIndependentThreadWindow(item);
    let stopped = 0;
    context.openWorkspaceFileContextMenu({ currentTarget: trigger,
      preventDefault: () => ++stopped, stopPropagation: () => ++stopped },
      { ...file, open: () => openedItems.push("opened") }, owner);
    // 全端文件/变更右键均弹出同款菜单并阻止默认系统菜单。
    assert.equal(stopped, 2, fixture.label);
    assert.equal(trigger.popupClassName, "workspace-file-context-popup local-file-reference-popup thread-row-popup", fixture.label);
    assert.equal(trigger.popupWidth, 112, fixture.label);
    assert.equal(trigger.popupAutoWidth, true, fixture.label);
    assert.match(trigger.popupLabel, /nested\/src\/main\.rs 文件操作/, fixture.label);
    const labels = Array.from(trigger.menuOptions, option => option.label);
    const byValue = value => trigger.menuOptions.find(option => option.value === value);
    if (supported) {
      assert.deepEqual(opened, [item.id]);
      // 代码变更（.rs）按 UI-005 隐藏「浏览器打开」，保留其余六项。
      assert.deepEqual(labels, [
        "打开文件", "独立窗口打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"
      ], fixture.label);
      byValue("openFile").action();
      byValue("openPreviewWindow").action();
      byValue("revealFile").action();
      byValue("copyPath").action();
      byValue("copyRelativePath").action();
      assert.deepEqual(openedItems, ["opened"], fixture.label);
      assert.deepEqual(JSON.parse(JSON.stringify(previews)), [{
        kind: "change", path: "src/main.rs", repository: "nested", section: "staged", threadId: item.id
      }]);
      assert.deepEqual(nativeOpens, [["E:/repo/nested/src/main.rs", "fileManager"]], fixture.label);
      assert.deepEqual(copied, ["E:/repo/nested/src/main.rs", "nested/src/main.rs"], fixture.label);
      // HTML 变更显示全部七项（含「浏览器打开」）。
      context.openWorkspaceFileContextMenu({ currentTarget: trigger,
        preventDefault: () => ++stopped, stopPropagation: () => ++stopped },
        { ...file, path: "pages/demo.html", open: () => openedItems.push("opened-html") }, owner);
      assert.deepEqual(Array.from(trigger.menuOptions, option => option.label), [
        "打开文件", "独立窗口打开", "浏览器打开", "在 File Explorer 打开", "打开方式", "复制路径", "复制相对路径"
      ], fixture.label);
      trigger.menuOptions.find(option => option.value === "openBrowser").action();
      assert.deepEqual(browsers, [[fixture.android ? "nested/pages/demo.html" : "E:/repo/nested/pages/demo.html", item.id, null]], fixture.label);
      context.session.transport = "remote";
      byValue("openPreviewWindow").action();
      assert.equal(previews.length, 1, "旧回调不能用变化后的授权打开独立窗口");
    } else {
      assert.deepEqual(labels, ["打开文件", "复制路径", "复制相对路径"], fixture.label);
      assert.equal(byValue("openPreviewWindow"), undefined, "远程及手机端不显示独立窗口打开");
      assert.equal(byValue("openBrowser"), undefined, "代码变更隐藏浏览器打开");
      byValue("openFile").action();
      byValue("copyPath").action();
      byValue("copyRelativePath").action();
      assert.deepEqual(openedItems, ["opened"], fixture.label);
      assert.deepEqual(copied, ["E:/repo/nested/src/main.rs", "nested/src/main.rs"], fixture.label);
      // HTML 变更在远程及 Android 端显示「浏览器打开」。
      context.openWorkspaceFileContextMenu({ currentTarget: trigger,
        preventDefault: () => ++stopped, stopPropagation: () => ++stopped },
        { ...file, path: "pages/demo.html", open: () => openedItems.push("opened-html") }, owner);
      assert.deepEqual(Array.from(trigger.menuOptions, option => option.label), [
        "打开文件", "浏览器打开", "复制路径", "复制相对路径"
      ], fixture.label);
      trigger.menuOptions.find(option => option.value === "openBrowser").action();
      assert.deepEqual(browsers, [[fixture.android ? "nested/pages/demo.html" : "E:/repo/nested/pages/demo.html", item.id, null]], fixture.label);
      assert.deepEqual(opened, [], fixture.label);
    }
    const previewCount = previews.length;
    context.openWorkspacePreviewWindow({ kind: "change", path: "src/main.rs", repository: "nested", section: "staged", threadId: item.id }, context.session);
    assert.equal(previews.length, previewCount, fixture.label);
    assert.deepEqual(popups, [], fixture.label);
    assert.deepEqual(notices, [], fixture.label);
    context.workspaceSidePanel = true;
    context.applyWorkspaceWindowMode();
    context.document.documentElement.dataset.workspaceSidePanelVisible = "true";
    context.applyWorkspaceWindowMode();
    assert.equal(context.document.documentElement.dataset.workspaceSidePanelVisible, "true");
  }
});


test("Claude 原生子代理身份走本类型路由，读取能力独立于侧边会话且详情保持只读", () => {
  const parent = "claude-00000000-0000-4000-8000-000000000001";
  const child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
  const context = vm.createContext({ nativeConnectionVersion: 1, selectedId: child,
    session: { capabilities: { serviceSubagents: true } },
    thread: { id: child, backend: "claude", viewKind: "subagent", readOnly: true, capabilities: {} },
    relatedThreadViews: new Map(), relatedSessionView: null, normalizeRelatedView: value => value });
  vm.runInContext(sourceSection("function subagentsEnabled(", "function threadReadOnlyMessage("), context);
  assert.equal(context.claudeThreadId(child), true);
  assert.equal(context.conversationBackend({ id: child }), "claude");
  assert.equal(context.claudeThreadId("claude-agent-invalid-parent-agent_fixture"), false);
  assert.equal(context.subagentsEnabled(), false, "Codex 的能力不能替代 Claude 自己的能力声明");
  context.thread.capabilities.subagents = true;
  assert.equal(context.subagentsEnabled(), true);
  assert.equal(context.sideThreadsEnabled(), false);
  assert.equal(context.threadReadOnly(), true);
  context.thread = { id: parent, backend: "claude", capabilities: { subagents: true } };
  context.selectedId = parent;
  assert.equal(context.threadReadOnly(), false);
  assert.equal(context.subagentsEnabled(), true);
});


test("Claude 子代理每两秒只读补齐，离开后旧请求不继续刷新", async () => {
  const timers = [], reads = [];
  const child = "claude-agent-00000000-0000-4000-8000-000000000001-agent_fixture";
  const context = vm.createContext({ nativeConnectionVersion: 1,
    relatedSessionCheckTimer: null, relatedSessionView: { kind: "subagent", threadId: child },
    selectedId: child, selectionVersion: 1, thread: { backend: "claude" },
    session: { }, document: { hidden: false }, connected: true,
    privateInputScope: () => "scope", subagentsEnabled: () => true, normalizeRelatedView: value => value,
    clearTimeout() {}, setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    reloadThread: async () => reads.push(context.selectedId),
  });
  vm.runInContext(sourceSection("function scheduleRelatedSessionCheck(", "function isMissingThreadError("), context);
  context.scheduleRelatedSessionCheck();
  assert.equal(timers[0].delay, 2000);
  await timers[0].callback();
  assert.deepEqual(reads, [child]);
  context.selectedId = "parent"; context.selectionVersion++; context.relatedSessionView = null;
  await timers[1].callback();
  assert.deepEqual(reads, [child]);
});


test("服务子智能体刷新失败保留旧列表并明确标记未同步", async () => {
  const previous = { loadedAtMs: 1, data: { threadId: "parent", subagentsComplete: true,
    subagents: [{ id: "child", status: "active" }], completedSubagents: [], completedSubagentCount: 0 } };
  const entry = { snapshot: previous, dirty: true, revision: 1, request: null, again: false };
  const value = { threadId: "parent", owner: "owner", connected: true };
  let applied;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    disposed: false, opened: true, covered: false, cached: previous, context: value, message: "", refreshAgeMs: 30000,
    syncContext: () => value, entryFor: () => entry, restore() {}, updatePermissions() {}, render() {},
    accepts: () => true, owns: () => true,
    load: async () => { throw new Error("引擎暂时不可用"); },
    applySnapshot: (_entry, snapshot) => { applied = snapshot; },
    report: () => assert.fail("后台刷新不弹出重复通知"),
  });
  vm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function refresh("),
    sessionMenuSource.indexOf("  function open(")), context);
  await context.refresh({ background: true });
  assert.equal(applied.data.subagents[0].id, "child");
  assert.equal(applied.data.subagentsComplete, false);
  assert.equal(applied.data.subagentsStale, true);
  assert.equal(applied.data.subagentsError, "引擎暂时不可用");
  assert.equal(entry.dirty, true);
  assert.equal(entry.request, null);
});


test("服务子智能体补读只在当前可见只读页运行，返回主会话后旧定时器不再读取", async () => {
  const timers = [], reads = [];
  const context = vm.createContext({ nativeConnectionVersion: 1,
    relatedSessionCheckTimer: null, relatedSessionView: { kind: "subagent", threadId: "child" },
    selectedId: "child", selectionVersion: 1, session: { },
    document: { hidden: false }, connected: true, privateInputScope: () => "scope",
    subagentsEnabled: () => true, normalizeRelatedView: value => value,
    clearTimeout() {}, setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    reloadThread: async () => { reads.push(context.selectedId); },
  });
  vm.runInContext(sourceSection("function scheduleRelatedSessionCheck(", "function isMissingThreadError("), context);
  context.scheduleRelatedSessionCheck();
  assert.equal(timers[0].delay, 2000);
  await timers[0].callback();
  assert.deepEqual(reads, ["child"]);
  context.selectedId = "main"; context.selectionVersion++;
  await timers[1].callback();
  assert.deepEqual(reads, ["child"]);
  context.selectedId = "child"; context.document.hidden = true;
  context.scheduleRelatedSessionCheck();
  assert.equal(timers.length, 2);
});


test("服务菜单实际展示子智能体并继续禁用侧边会话，旧侧边缓存不渲染", () => {
  class MenuNode {
    constructor(text = "") {
      this.textContent = text; this.children = []; this.dataset = {}; this.attributes = new Map();
      const classes = new Set();
      this.classList = { add: (...values) => values.forEach(value => classes.add(value)),
        contains: value => classes.has(value),
        toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value) };
    }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    contains() { return false; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    removeAttribute(name) { this.attributes.delete(name); }
    addEventListener() {}
    querySelector() { return this.header; }
    get childElementCount() { return this.children.length; }
  }
  const groups = new Map(), buttons = [], mutationButtons = new Map(), menu = new MenuNode();
  const element = (_tag, _className, text = "") => new MenuNode(text);
  const itemButton = (label, callback, _args, kind, _item, { leadingIcon = null } = {}) => {
    const button = new MenuNode(label); button.disabled = typeof callback !== "function";
    if (leadingIcon) button.append(leadingIcon);
    if (kind) mutationButtons.set(button, kind);
    buttons.push(button); return button;
  };
  const section = (label, action) => {
    const node = new MenuNode(label); node.header = new MenuNode(label);
    node.append(node.header); if (action) node.header.append(action);
    groups.set(label, node); menu.append(node); return node;
  };
  let openSubagentsCalls = 0;
  const invokeCalls = [];
  const context = vm.createContext({ nativeConnectionVersion: 1,
    menu, groups, mutationButtons, element, itemButton, section, times: [], document: { activeElement: null },
    icon: name => Object.assign(new MenuNode(), { iconName: name }),
    backgroundGroup: null, backgroundTimes: [], syncBackgroundTasks() {}, renderBackgroundTasks() {},
    layer: { classList: { toggle() {} } }, pinned: () => false, desktop: () => false,
    context: { subagentsEnabled: true, sideThreadsEnabled: false, connected: true, threadId: "parent" },
    cached: { loadedAtMs: 1, data: { subagents: [{ id: "child", name: "工作中的子智能体", status: "active" }],
      completedSubagentCount: 1, completedSubagents: [{ id: "done", name: "已结束子智能体", outcome: "failed" }],
      sideThreads: [{ id: "old-side", title: "旧侧边缓存" }], canCreateSideThread: false, subagentsComplete: true } },
    entries: new Map([["owner", { subagentsExpanded: true }]]),
    owner: "owner", id: "menu", opened: false, covered: false, renderPending: false, message: "",
    renameAction: new MenuNode(), renameSideThread: undefined,
    closeAction: new MenuNode(), createSideThread() {}, closeSideThread() {}, openSideThread() {}, openSubagent() {},
    openSubagents: () => { openSubagentsCalls += 1; },
    invoke: (cb, args, _exp, _mut, _onSuccess, opts) => { invokeCalls.push({ cb, args, opts }); cb?.(...args); },
    owns: () => true,
    openChanges() {}, openFiles() {}, openBrowser() {},
    renderSubagentIcon: item => Object.assign(new MenuNode(), { subagentIconFor: item.name }),
    nonempty: value => typeof value === "string" && !!value,
    cancelPress() {}, hideContext() {}, fit() {}, updateTimes() {}, canRead: () => true,
    canMutate: value => value.sideThreadsEnabled && value.connected && !value.readOnly,
  });
  vm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  function updatePermissions("),
    sessionMenuSource.indexOf("  function updateTimes("))
    + sessionMenuSource.slice(sessionMenuSource.indexOf("  function render("), sessionMenuSource.indexOf("  function viewport(")), context);
  context.render();
  const runningSubagentBtn = buttons.find(button => button.textContent === "工作中的子智能体" && !button.disabled);
  assert.ok(runningSubagentBtn);
  assert.equal(runningSubagentBtn.children[0]?.subagentIconFor, "工作中的子智能体", "运行中子智能体行前应渲染对应图标");
  assert.equal(runningSubagentBtn.children[0]?.classList.contains("session-related-menu-agent-icon"), true);
  assert.equal(buttons.some(button => button.textContent === "已结束子智能体"), false, "已完成子智能体不再在会话菜单原地展开");
  const subagentsBox = groups.get("子智能体").children[1];
  const completedBtn = subagentsBox.children.find(node => node.dataset?.menuKey === "open-subagents-list");
  assert.ok(completedBtn, "应存在“1 完成”入口按钮");
  assert.equal(completedBtn.attributes.has("aria-expanded"), false, "“1 完成”改为打开标签页，不再携带 aria-expanded");
  assert.equal(completedBtn.children.length, 2, "“1 完成”行仅含左侧图标组与右侧数量文字，不加右箭头");
  completedBtn.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(openSubagentsCalls, 1, "点击“1 完成”应触发打开子智能体列表回调");
  assert.equal(invokeCalls.at(-1)?.opts?.keepMenu, true);
  // 侧边会话整页中应禁用“1 完成”入口，避免嵌套遮挡与身份错配
  context.context.sideThreadView = true;
  context.render();
  const sideCompletedBtn = groups.get("子智能体").children[1].children.find(node => node.dataset?.menuKey === "open-subagents-list");
  assert.equal(sideCompletedBtn.disabled, true, "侧边会话整页中应禁用子智能体列表入口");
  sideCompletedBtn.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(openSubagentsCalls, 1);
  context.context.sideThreadView = false;
  context.render();
  assert.equal(buttons.some(button => button.textContent === "旧侧边缓存"), false);
  assert.equal(groups.get("侧边会话").attributes.get("aria-disabled"), "true");
  assert.equal(groups.get("子智能体").attributes.has("aria-disabled"), false);
  assert.ok([...mutationButtons.keys()].every(button => button.disabled));
  context.context.sideThreadsEnabled = true;
  context.cached.data.canCreateSideThread = true;
  context.cached.data.sideThreads = [{ id: "service-side", title: "服务侧边会话" }];
  buttons.length = 0;
  context.render();
  assert.ok(buttons.some(button => button.textContent === "服务侧边会话" && !button.disabled));
  assert.ok([...mutationButtons.keys()].every(button => !button.disabled));
  const scheduled = { count: 1, nextSendAtMs: Date.now() + 60_000 };
  const rows = [
    { id: "occupied", externalWriter: true, running: true, requests: [{ method: "item/tool/requestUserInput" }] },
    { id: "approval", requests: [{ method: "item/commandExecution/requestApproval" }], running: true },
    { id: "reply", requests: [{ method: "item/tool/requestUserInput" }] },
    { id: "active", running: true, hasUnreadTurn: true },
    { id: "error", lastTurnOutcome: { kind: "rateLimit" }, hasUnreadTurn: true },
    { id: "unread", hasUnreadTurn: true, scheduledMessageSummary: scheduled },
    { id: "scheduled", scheduledMessageSummary: scheduled },
    { id: "background", backgroundTaskItems: [{ id: "native-task", status: "running" }], scheduledMessageSummary: scheduled },
    { id: "idle" },
  ];
  context.cached.data.sideThreads = rows.map(item => ({ ...item, title: item.id }));
  buttons.length = 0; context.render();
  for (const item of rows) {
    const button = buttons.find(button => button.textContent === item.id), mark = button.children[0];
    if (item.id === "idle") assert.equal(mark, undefined);
    else assert.equal(mark.classList.contains(item.id), true, `侧边菜单的 ${item.id} 状态`);
  }
  assert.equal(buttons.find(button => button.textContent === "approval").children[0].iconName, "textCheck");
  assert.equal(buttons.find(button => button.textContent === "reply").children[0].iconName, "chatMore");
  assert.equal(buttons.find(button => button.textContent === "occupied").children[0].iconName, "sessionLock");
  assert.equal(buttons.find(button => button.textContent === "background").children[0].iconName, "terminal");
  assert.equal(buttons.find(button => button.textContent === "scheduled").children[0].iconName, "clock");
});


test("会话菜单在 Android 横屏/平板宽屏容器下与 session-tools 保持移动端模式一致", () => {
  const desktopSlice = sessionMenuSource.slice(
    sessionMenuSource.indexOf("  const androidContainer ="),
    sessionMenuSource.indexOf("  const pinned =")
  );
  const runDesktop = ({ narrow = false, androidFn = false, androidBridge = false } = {}) => {
    const ctx = rawVm.createContext({
      matchMedia: () => ({ matches: narrow }),
      ...(androidFn ? { isAndroidContainer: () => true } : {}),
      ...(androidBridge ? { ElvesAndroid: { postMessage() {} } } : {}),
    });
    rawVm.runInContext(`${desktopSlice}\nglobalThis.__desktop = desktop();`, ctx);
    return ctx.__desktop;
  };
  assert.equal(runDesktop({ narrow: false }), true, "PC 宽屏应识别为桌面模式");
  assert.equal(runDesktop({ narrow: true }), false, "窄屏应识别为移动模式");
  assert.equal(runDesktop({ narrow: false, androidFn: true }), false, "Android 横屏/平板（isAndroidContainer）须识别为移动模式");
  assert.equal(runDesktop({ narrow: false, androidBridge: true }), false, "Android 宽屏容器桥（ElvesAndroid.postMessage）须识别为移动模式");
});


test("会话菜单轮询与无变化刷新原位保留按钮节点，避免 hover 高亮每秒闪烁", async () => {
  function makeNode(tag = "div", className = "", text = "") {
    const attrs = new Map(), classes = new Set(String(className).split(/\s+/).filter(Boolean));
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(), className, textContent: text, children: [], hidden: false, disabled: false,
      dataset: {}, style: {}, scrollTop: 0, isConnected: true, tabIndex: 0, replaceCount: 0,
      classList: {
        add: (...v) => v.forEach(x => classes.add(x)),
        remove: (...v) => v.forEach(x => classes.delete(x)),
        toggle: (x, on) => (on ?? !classes.has(x)) ? classes.add(x) : classes.delete(x),
        contains: x => classes.has(x)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.has(k) ? attrs.get(k) : null,
      hasAttribute: k => attrs.has(k),
      removeAttribute: k => attrs.delete(k),
      addEventListener: (k, fn) => { if (!listeners.has(k)) listeners.set(k, []); listeners.get(k).push(fn); },
      removeEventListener() {},
      append(...xs) { this.children.push(...xs.filter(Boolean)); },
      insertBefore(x, ref) { const i = this.children.indexOf(ref); if (i >= 0) this.children.splice(i, 0, x); else this.children.push(x); },
      replaceChildren(...xs) { this.replaceCount += 1; this.children = xs.filter(Boolean); },
      remove() {}, contains: () => false, closest: () => null, focus() {},
      getBoundingClientRect: () => ({ left: 800, top: 10, right: 836, bottom: 46, width: 36, height: 36 }),
      querySelector(sel) {
        const cls = sel.startsWith(".") ? sel.slice(1) : null;
        const walk = n => {
          for (const c of n.children || []) {
            if (cls && String(c.className || "").split(/\s+/).includes(cls)) return c;
            const found = walk(c); if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
      querySelectorAll() { return []; },
      get childElementCount() { return this.children.length; }
    };
  }
  const intervals = [], windowListeners = new Map();
  let mobile = false, connected = true, subagentsEnabled = false, sideThreadsEnabled = false, relatedScope = "dev:1";
  let loadReply = { ok: true, threadId: "thread-1", subagentsComplete: false, subagents: [], completedSubagentCount: 0, sideThreads: [] };
  let tickNow = 1_000_000;
  const body = makeNode("body"), trigger = makeNode("button");
  const context = rawVm.createContext({
    Date: class extends Date { static now() { return tickNow; } },
    document: { createElement: makeNode, body, hidden: false, activeElement: null, addEventListener() {}, removeEventListener() {} },
    window: {
      innerWidth: 1280, innerHeight: 800,
      addEventListener: (k, fn) => { if (!windowListeners.has(k)) windowListeners.set(k, []); windowListeners.get(k).push(fn); },
      removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {}
    },
    navigator: { platform: "Win32" },
    matchMedia: () => ({ matches: mobile }),
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; },
    clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    menuHorizontalLeft: () => 0, icon: () => makeNode("span"), formatDurationMs: () => "0s",
    normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }),
    backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [], updateSessionMenuAria() {}
  });
  rawVm.runInContext(sessionMenuSource.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, ""), context);
  const api = context.mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "thread-1", connected,
      subagentsEnabled, sideThreadsEnabled, relatedScope
    }),
    load: async () => structuredClone(loadReply),
    openChanges() {}, openFiles() {}, openBrowser() {}
  });
  // 1) Antigravity / 双禁用态：打开后只渲染一次，多次 1s 定时器轮询与未跨断点 resize 不得销毁重建按钮节点。
  await api.open();
  const menuNode = body.children[0].children[0];
  const changesButton = menuNode.children[0].children[0];
  const replacesAfterOpen = menuNode.replaceCount;
  for (let i = 0; i < 5; i++) intervals[0].fn();
  for (const fn of windowListeners.get("resize") || []) fn();
  assert.equal(menuNode.replaceCount, replacesAfterOpen, "无变化轮询与普通 resize 不得重建菜单 DOM");
  assert.equal(menuNode.children[0].children[0], changesButton, "变更按钮须保持原 DOM 节点，避免 hover 闪烁");
  // 跨过 760px 断点切到手机端时，必须正常重绘以展示“浏览器”入口。
  mobile = true;
  for (const fn of windowListeners.get("resize") || []) fn();
  assert.ok(menuNode.replaceCount > replacesAfterOpen, "跨断点切换后应重绘工具项");
  mobile = false;
  for (const fn of windowListeners.get("resize") || []) fn();
  // 2) 启用子智能体且带有未完整状态条（.session-related-menu-status）：相同快照 2s 轮询同样不得反复重建 DOM。
  subagentsEnabled = true;
  api.updateContext();
  await new Promise(resolve => setImmediate(resolve));
  const statusChangesBtn = menuNode.children[0].children[0];
  const replacesWithStatus = menuNode.replaceCount;
  tickNow += 3000;
  await api.refresh({ background: true });
  assert.equal(menuNode.replaceCount, replacesWithStatus, "存在状态条但快照内容未变时不得重建菜单 DOM");
  assert.equal(menuNode.children[0].children[0], statusChangesBtn);
  // 3) 快照真正变化（状态条消失）或连接离线时，必须立即重绘反映最新状态。
  loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [], completedSubagentCount: 0, sideThreads: [] };
  tickNow += 3000;
  await api.refresh({ background: true });
  assert.equal(menuNode.replaceCount, replacesWithStatus + 1, "快照变化后应正常重绘清除状态条");
  connected = false;
  await api.refresh({ background: true });
  const replacesOffline = menuNode.replaceCount;
  await api.refresh({ background: true });
  assert.equal(menuNode.replaceCount, replacesOffline, "持续离线期间重复刷新不得反复重建 DOM");
  // 4) 重连切换 relatedScope 后，getSubagentsSnapshot 不得命中 LRU 头部旧作用域缓存，应命中当前作用域最新快照
  connected = true;
  loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [{ id: "old-sa", name: "Old" }], completedSubagentCount: 0, sideThreads: [] };
  tickNow += 3000;
  await api.refresh({ background: true });
  assert.equal(api.getSubagentsSnapshot("thread-1")?.data.subagents[0]?.id, "old-sa");
  relatedScope = "dev:2";
  assert.equal(api.getSubagentsSnapshot("thread-1"), null, "重连切换 relatedScope 后不得返回旧作用域缓存");
  loadReply = { ok: true, threadId: "thread-1", subagentsComplete: true, subagents: [{ id: "new-sa", name: "New", elapsedMs: 5000 }], completedSubagentCount: 0, sideThreads: [] };
  api.updateContext();
  await new Promise(resolve => setImmediate(resolve));
  const snapBeforePartialFail = api.getSubagentsSnapshot("thread-1");
  assert.equal(snapBeforePartialFail?.data.subagents[0]?.id, "new-sa", "重连后应返回新作用域最新快照");
  // 5) 部分读取失败返回 subagentsError 且空数组时，保留上次条目的同时必须保留原 loadedAtMs，防止计时倒退
  tickNow += 15000;
  loadReply = {
    ok: true, threadId: "thread-1", subagentsComplete: false, subagentsError: "部分查询失败",
    subagents: [], completedSubagents: [], completedSubagentCount: 0, sideThreads: []
  };
  await api.refresh({ background: true });
  const snapAfterPartialFail = api.getSubagentsSnapshot("thread-1");
  assert.equal(snapAfterPartialFail?.data.subagents[0]?.id, "new-sa");
  assert.equal(snapAfterPartialFail?.data.subagentsStale, true);
  assert.equal(snapAfterPartialFail?.loadedAtMs, snapBeforePartialFail?.loadedAtMs, "部分失败合并旧数据时必须保留原 loadedAtMs 防止计时回退");
  api.dispose();
});


test("手机侧栏遮罩100ms后接受独立点击，早期触摸和跨区域手势仍不会误关", () => {
  const classes = new Set(), nodes = new Map();
  for (const selector of [".workspace", "#session-sidebar", ".sidebar-backdrop", ".conversation", "#open-sidebar"]) {
    nodes.set(selector, {
      inert: false, setAttribute() {}, focus() {}, querySelector() { return this; },
      classList: {
        contains: name => classes.has(name),
        remove: name => classes.delete(name),
        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)
      }
    });
  }
  let now = 1000;
  const context = vm.createContext({ nativeConnectionVersion: 1,
    $: selector => nodes.get(selector), performance: { now: () => now },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    desktopSidebarOpen: true, relatedSessionView: null,
    closePopup() {}, closeComposerMenus() {}, renderSidebar() {}
  });
  vm.runInContext(sourceSection('  const workspace = $(".workspace"), sidebarPanel = $("#session-sidebar");',
    '  const searchInput = $("#sidebar-search")'), context);
  const backdrop = nodes.get(".sidebar-backdrop");
  const event = (timeStamp, target = backdrop) => ({
    timeStamp, target, pointerId: 1, button: 0, isPrimary: true,
    preventDefault() {}, stopPropagation() {}
  });
  const open = () => nodes.get("#open-sidebar").onclick();
  const click = (down, up = down) => {
    backdrop.onpointerdown(down); backdrop.onpointerup(up); backdrop.onclick(up);
  };
  open();
  click(event(1099), event(1101));
  assert.equal(classes.has("sidebar-open"), true, "保护期内开始的触摸不能因晚松手而关闭");
  click(event(1100));
  assert.equal(classes.has("sidebar-open"), false, "100ms时独立点击即可关闭，不需等待300ms");
  now = 2000; open();
  backdrop.onclick(event(2200));
  assert.equal(classes.has("sidebar-open"), true, "没有独立按下和松开记录时不能关闭");
  click(event(2200), event(2201, nodes.get("#session-sidebar")));
  assert.equal(classes.has("sidebar-open"), true);
  backdrop.onpointerdown(event(2200)); backdrop.onpointercancel();
  backdrop.onpointerup(event(2201)); backdrop.onclick(event(2201));
  assert.equal(classes.has("sidebar-open"), true);
  click(event(2202));
  assert.equal(classes.has("sidebar-open"), false);
});


test("文件阅读字号默认13，旧配置和新设置都限制在6至32且独立于全局字号", () => {
  const disk = storage();
  const context = vm.createContext({ nativeConnectionVersion: 1, localStorage: disk, matchMedia: () => ({ matches: false }) });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  for (const [saved, expected] of [[undefined, 13], [null, 13], [6, 6], [12, 12], [13, 13], [14, 14], [16, 16], [32, 32], [40, 32], [5, 6], ["8", 13]]) {
    disk.setItem("elves-web-appearance", JSON.stringify({ fontSize: 20, fileReadingFontSize: saved }));
    context.appearance = context.readAppearance();
    assert.equal(context.currentFileReadingFontSize(), expected);
    assert.equal(context.appearance.fontSize, 20);
  }
  assert.equal(context.defaultAppearance().fileReadingFontSize, 13);
});


test("新会话设置默认仅 Codex、正文950和界面14代码12文件阅读13px字体，兼容旧颜色及隔离主题", () => {
  const disk = storage();
  const context = vm.createContext({ nativeConnectionVersion: 1, localStorage: disk, matchMedia: () => ({ matches: false }) });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  const defaults = context.readAppearance();
  assert.deepEqual(JSON.parse(JSON.stringify(defaults.sessionTypes)), { codex: true, claude: false, antigravity: false });
  assert.equal(defaults.conversationWidth, 950);
  assert.equal(defaults.fontSize, 14); assert.equal(defaults.codeFontSize, 12);
  assert.equal(defaults.fileReadingFontSize, 13);
  assert.equal(defaults.uiFont, ""); assert.equal(defaults.codeFont, "");
  assert.equal(defaults.themePreset, "elver");
  assert.deepEqual(JSON.parse(JSON.stringify(defaults.colors)), {
    light: { background: "#ffffff", foreground: "#1a1c1f", accent: "#0078d4", button: "#16a34a", contrast: 45 },
    dark: { background: "#222222", foreground: "#d4d4d4", accent: "#0078d4", button: "#16a34a", contrast: 60 }
  });
  assert.equal(defaults.backgroundOpacity, 5);
  disk.setItem("elves-web-appearance", JSON.stringify({ fontSize: 17, codeFontSize: 18, fileReadingFontSize: 15, conversationWidth: 100000,
    uiFont: "Consolas;url(invalid)", colors: { dark: { background: "#232323" } } }));
  const migrated = context.readAppearance();
  assert.equal(migrated.fontSize, 17); assert.equal(migrated.conversationWidth, 950);
  assert.equal(migrated.codeFontSize, 18); assert.equal(migrated.fileReadingFontSize, 15);
  assert.equal(migrated.uiFont, "");
  assert.equal(migrated.colors.dark.background, "#232323");
  assert.equal(migrated.palettes["vscode-plus"].dark.background, "#1f1f1f");
  migrated.palettes["vscode-plus"].dark.background = "#123456";
  assert.equal(migrated.palettes.chatgpt.dark.background, "#232323");
  disk.setItem("elves-web-appearance", JSON.stringify({ theme: "dark", themePreset: "vscode-plus",
    palettes: { elver: { light: { button: "#123456", contrast: 0 } },
      "vscode-plus": { dark: { button: "#abcdef", contrast: 100 } } }, backgroundOpacity: 1 }));
  const configured = context.readAppearance();
  assert.equal(configured.themePreset, "vscode-plus");
  assert.equal(configured.colors.dark.button, "#abcdef"); assert.equal(configured.colors.dark.contrast, 100);
  assert.equal(configured.palettes.elver.light.button, "#123456"); assert.equal(configured.palettes.elver.light.contrast, 0);
  assert.equal(configured.palettes.elver.dark.button, "#16a34a"); assert.equal(configured.palettes.elver.dark.contrast, 60);
  assert.equal(configured.backgroundOpacity, 1);
});


function appearanceResetHarness() {
  const confirmation = deferred(), deletion = deferred(), calls = [];
  const control = {}, screen = { hidden: false, isConnected: true };
  const original = { theme: "dark", fontSize: 18, themePreset: "custom" };
  const background = { dataUrl: "data:image/png;base64,fixture", name: "custom.png" };
  const defaults = { theme: "dark", fontSize: 14, themePreset: "chatgpt" };
  const context = vm.createContext({ nativeConnectionVersion: 1,
    resetButton: control, isOpen: () => !screen.hidden && screen.isConnected,
    session: { device: { id: "appearance-device", createdAtMs: 1 } },
    appearance: original, remoteBackground: background, remoteBackgroundBusy: false,
    remoteBackgroundError: "", remoteBackgroundOperation: 3, creating: true,
    privateInputScope: value => JSON.stringify([value?.device?.id, value?.device?.createdAtMs]),
    confirmAction: (...values) => { calls.push(["confirm", ...values]); return confirmation.promise; },
    deleteRemoteBackground: () => { calls.push(["deleteBackground"]); return deletion.promise; },
    defaultAppearance: theme => { calls.push(["defaults", theme]); return defaults; },
    setCreationBackend: backend => calls.push(["backend", backend]),
    applyAppearance: persist => calls.push(["apply", persist]),
    projectVisibleThreadCounts: new Map([["project-a", 20]]),
    renderSidebar: () => calls.push(["renderSidebar"]),
    updateComposer: () => calls.push(["updateComposer"]),
    sessionMenu: { close: () => calls.push(["closeMenu"]) },
    loadSidebar: async (cursor, options) => { calls.push(["loadSidebar", cursor, options.fresh]); },
    notice: message => calls.push(["notice", message]),
    sync: () => calls.push(["sync"]),
    syncAppearanceThemeControls: () => calls.push(["syncControls"]),
  });
  vm.runInContext(sourceSection("  resetButton.onclick = async () => {",
    "  const unsubscribeShared ="), context);
  return { context, control, screen, original, background, defaults, calls, confirmation, deletion,
    flush: () => new Promise(resolve => setImmediate(resolve)) };
}


test("外观恢复默认先说明范围并等待二次确认，取消不修改设置或背景", async () => {
  const h = appearanceResetHarness(), operation = h.control.onclick();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], "confirm");
  assert.equal(h.calls[0][1], "恢复默认外观");
  assert.match(h.calls[0][2], /当前客户端.*配色.*字体.*字号.*背景图片/);
  assert.doesNotMatch(h.calls[0][2], /会话宽度|项目会话数|会话筛选|实例开关/);
  assert.equal(h.calls[0][3], "恢复默认外观");
  assert.equal(h.context.remoteBackgroundBusy, false, "等待确认不启动背景删除");
  assert.equal(h.context.appearance, h.original);
  assert.equal(h.context.remoteBackground, h.background);
  h.confirmation.resolve(false); await operation;
  assert.equal(h.calls.length, 1);
  assert.equal(h.context.remoteBackgroundOperation, 3);
  assert.equal(h.context.appearance, h.original);
  assert.equal(h.context.remoteBackground, h.background);
  assert.equal(h.context.projectVisibleThreadCounts.get("project-a"), 20);
});


test("外观恢复默认仅在确认后删除背景并保存默认设置，完成后保留设置窗口", async () => {
  const h = appearanceResetHarness(), operation = h.control.onclick();
  h.confirmation.resolve(true); await h.flush();
  assert.equal(h.context.remoteBackgroundBusy, true);
  assert.equal(h.context.remoteBackgroundOperation, 4);
  assert.deepEqual(h.calls.map(call => call[0]), ["confirm", "sync", "deleteBackground"]);
  assert.equal(h.context.appearance, h.original, "背景删除完成前不提前覆盖原设置");
  h.deletion.resolve(); await operation;
  assert.equal(h.context.appearance.fontSize, h.defaults.fontSize);
  assert.equal(h.context.appearance.themePreset, h.defaults.themePreset);
  assert.deepEqual(JSON.parse(JSON.stringify(h.context.remoteBackground)), { dataUrl: "", name: "" });
  assert.equal(h.context.projectVisibleThreadCounts.size, 0);
  assert.deepEqual(h.calls.slice(3), [
    ["defaults", "dark"], ["apply", true], ["renderSidebar"],
    ["updateComposer"], ["closeMenu"], ["loadSidebar", null, true], ["syncControls"]
  ]);
  assert.equal(h.context.remoteBackgroundBusy, false);
  assert.equal(h.screen.hidden, false);
});


test("外观恢复默认在关闭设置、更换授权或背景操作进行中时不执行，删除失败保留原设置", async () => {
  for (const change of ["closed", "removed", "device", "reauthorize", "busy"]) {
    const h = appearanceResetHarness(), operation = h.control.onclick();
    if (change === "closed") h.screen.hidden = true;
    else if (change === "removed") h.screen.isConnected = false;
    else if (change === "device") h.context.session.device.id = "another-device";
    else if (change === "reauthorize") h.context.session.device.createdAtMs = 2;
    else h.context.remoteBackgroundBusy = true;
    h.confirmation.resolve(true); await operation;
    assert.equal(h.calls.length, 1, change);
    assert.equal(h.context.appearance, h.original);
    assert.equal(h.context.remoteBackground, h.background);
    assert.equal(h.context.remoteBackgroundOperation, 3);
  }
  const busy = appearanceResetHarness(); busy.context.remoteBackgroundBusy = true;
  await busy.control.onclick();
  assert.equal(busy.calls.length, 0, "已有背景操作时不弹出多余确认");
  const failed = appearanceResetHarness(), operation = failed.control.onclick();
  failed.confirmation.resolve(true); await failed.flush();
  failed.deletion.reject(new Error("无法删除背景图片")); await operation;
  assert.equal(failed.context.appearance, failed.original);
  assert.equal(failed.context.remoteBackground, failed.background);
  assert.equal(failed.context.remoteBackgroundBusy, false);
  assert.equal(failed.context.remoteBackgroundError, "无法删除背景图片");
  assert.equal(failed.calls.some(call => call[0] === "apply"), false);
});


test("连续取色的 HSV 与 HEX 往返保留原色，灰阶和色相边界保持有效", () => {
  const context = vm.createContext();
  vm.runInContext(sourceSection("function appearanceHexToHsv(", "function openAppearanceColorPicker("), context);
  for (const color of ["#000000", "#ffffff", "#808080", "#ff0000", "#00ff00", "#0000ff", "#007acc", "#a561df", "#fe0010"]) {
    const hsv = context.appearanceHexToHsv(color);
    assert.ok(hsv.h >= 0 && hsv.h < 360 && hsv.s >= 0 && hsv.s <= 1 && hsv.v >= 0 && hsv.v <= 1);
    assert.equal(context.appearanceHsvToHex(hsv), color);
  }
  assert.equal(context.appearanceHexToHsv("#bad"), null);
  assert.equal(context.appearanceHexToHsv("not-a-color"), null);
  assert.equal(context.appearanceHsvToHex({ h: 360, s: 1, v: 1 }), "#ff0000");
});


test("字体 Select 提供系统选项及设备可用字体，并保留已保存的自定义字体", () => {
  const metrics = { font: "", measureText() {
    return { width: /Segoe UI|Consolas/.test(this.font) ? 120 : 100 };
  } };
  const context = vm.createContext({ nativeConnectionVersion: 1,
    localStorage: storage(), matchMedia: () => ({ matches: false }),
    document: { createElement: () => ({ getContext: () => metrics }) },
  });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  vm.runInContext(sourceSection("const appearanceFontFamilies =", "function appearanceHexToHsv("), context);
  assert.deepEqual(Array.from(context.appearanceFontOptions("Custom Font"), option => option.value),
    ["", "Consolas", "Custom Font", "Segoe UI"]);
  assert.equal(context.appearanceFontOptions("")[0].label, "系统");
  assert.equal(context.appearanceFontOptions("bad;font").some(option => option.value === "bad;font"), false);
});


test("浅色与深色预览选择沿用 manual 存储，自动选择仍由自动主题决定", async () => {
  const h = await themeDiagnosticsHarness();
  h.context.setAppearanceThemeMode("manual", { theme: "dark" });
  assert.equal(h.appearance.themeMode, "manual");
  assert.equal(h.appearance.theme, "dark");
  h.context.setAppearanceThemeMode("manual", { theme: "light" });
  assert.equal(h.appearance.theme, "light");
  h.hour(21);
  h.context.setAppearanceThemeMode("auto");
  assert.equal(h.appearance.themeMode, "auto");
  assert.equal(h.appearance.theme, "dark");
});


test("会话类型筛选与启用开关取交集，原生 Claude ID 也按同一规则过滤", () => {
  const context = vm.createContext();
  vm.runInContext((sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  const codex = { id: "codex-thread" }, claude = { id: "claude-12345678-1234-1234-1234-123456789abc" };
  for (const [enabled, filter, expected] of [
    [{ codex: true, claude: false }, "all", [true, false]],
    [{ codex: true, claude: true }, "all", [true, true]],
    [{ codex: true, claude: true }, "codex", [true, false]],
    [{ codex: true, claude: true }, "claude", [false, true]],
    [{ codex: true, claude: false }, "claude", [false, false]],
  ]) {
    const preferences = { sessionTypes: enabled, sessionFilter: filter };
    assert.deepEqual([context.sessionTypeVisible(codex, preferences), context.sessionTypeVisible(claude, preferences)], expected);
  }
});


test("项目筛选保留 Codex App 空项目和置顶项目，关闭实例及 Claude 筛选仍按各自范围显示", () => {
  const context = vm.createContext();
  vm.runInContext(sourceSection("function projectTypeVisible("), context);
  const empty = { id: "app-empty", backend: "codex", instanceId: "codex:local", threads: [] };
  const pinned = { ...empty, id: "app-pinned", pinned: true };
  const shared = { ...empty, id: "shared", threads: [
    { id: "claude-thread", backend: "claude", instanceId: "claude:wsl:test" }
  ] };
  for (const filter of ["all", ["codex:local"], ["codex:local", "claude:wsl:test"]]) {
    const preferences = { sessionTypes: { codex: true, claude: true }, sessionFilter: filter };
    assert.equal(context.projectTypeVisible(empty, preferences), true);
    assert.equal(context.projectTypeVisible(pinned, preferences), true);
  }
  const claudeOnly = { sessionTypes: { codex: true, claude: true }, sessionFilter: ["claude:wsl:test"] };
  assert.equal(context.projectTypeVisible(empty, claudeOnly), false);
  assert.equal(context.projectTypeVisible(shared, claudeOnly), true);
  const codexDisabled = { sessionTypes: { codex: false, claude: true }, sessionFilter: "all" };
  assert.equal(context.projectTypeVisible(pinned, codexDisabled), false);
  assert.equal(context.projectTypeVisible(shared, codexDisabled), true);
  assert.match(app, /if \(!projectTypeVisible\(project\)\) return null/);
  assert.doesNotMatch(app, /filter !== "all" && !project\.threads\.some\(typeMatches\)/);
});


test("会话实例筛选分别显示同类型 WSL 选项，精确匹配实例并遵循各自启用开关", () => {
  const instances = [
    { id: "codex:local", backend: "codex", label: "Codex", legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · Ubuntu", distribution: "Ubuntu", legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · Debian", distribution: "Debian" },
  ];
  const appearance = { sessionFilter: "claude:wsl:b",
    sessionInstances: { "codex:local": true, "claude:wsl:a": true, "claude:wsl:b": true } };
  const context = vm.createContext({ nativeConnectionVersion: 1, sessionInstances: instances, appearance });
  const rows = [{ id: "codex", instanceId: "codex:local" },
    { id: "a", backend: "claude", instanceId: "claude:wsl:a" },
    { id: "b", backend: "claude", instanceId: "claude:wsl:b" },
    { id: "legacy-b", backend: "claude", wslDistribution: "Debian" }];
  assert.deepEqual(Array.from(context.sessionFilterOptions(), option => [option.value, option.label]), [
    ["all", "全部会话"], ["codex:local", "Codex"],
    ["claude:wsl:a", "Claude · Ubuntu"], ["claude:wsl:b", "Claude · Debian"],
  ]);
  assert.deepEqual(rows.map(row => context.sessionTypeVisible(row)), [false, false, true, true]);
  appearance.sessionInstances["claude:wsl:b"] = false;
  assert.deepEqual(rows.map(row => context.sessionTypeVisible(row)), [false, false, false, false]);
  assert.equal(context.sessionFilterOptions().some(option => option.value === "claude:wsl:b"), false,
    "未开启的实例直接隐藏，不能只置灰");
  appearance.sessionFilter = ["codex:local", "claude:wsl:a"];
  assert.deepEqual(rows.map(row => context.sessionTypeVisible(row)), [true, true, false, false]);
  appearance.sessionFilter = "all";
  assert.deepEqual(rows.map(row => context.sessionTypeVisible(row)), [true, true, false, false]);
  assert.equal(rows.length, 4, "筛选不能改写原列表快照");
});


test("实例筛选可持久保存，旧类型选择迁到启用的默认实例且不扩大到其他类型", () => {
  const disk = storage(), instances = [
    { id: "codex:local", backend: "codex", label: "Codex", legacyDefault: true },
    { id: "claude:wsl:a", backend: "claude", label: "Claude · Ubuntu", legacyDefault: true },
    { id: "claude:wsl:b", backend: "claude", label: "Claude · Debian" },
  ];
  const context = vm.createContext({ nativeConnectionVersion: 1, localStorage: disk, sessionInstances: instances,
    matchMedia: () => ({ matches: false }) });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  disk.setItem("elves-web-appearance", JSON.stringify({ sessionFilter: "claude:wsl:b",
    sessionInstances: { "codex:local": true, "claude:wsl:a": true, "claude:wsl:b": true } }));
  const preferences = { ...context.readAppearance(), ...context.legacySharedAppearance() };
  assert.deepEqual(Array.from(preferences.sessionFilter), ["claude:wsl:b"]);
  preferences.sessionFilter = "claude";
  assert.deepEqual(Array.from(context.sessionFilterValue(preferences)), ["claude:wsl:a"]);
  preferences.sessionInstances["claude:wsl:a"] = false;
  assert.deepEqual(Array.from(context.sessionFilterValue(preferences)), ["claude:wsl:b"]);
  preferences.sessionInstances["claude:wsl:b"] = false;
  assert.deepEqual(Array.from(context.sessionFilterValue(preferences)), ["claude:wsl:a"]);
  assert.equal(context.sessionTypeVisible({ instanceId: "codex:local" }, preferences), false);
});


test("侧栏刷新保留同一个右键菜单并按新行位置修正锚点", () => {
  const trigger = (left, top) => ({
    disabled: false, attributes: new Map(),
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    removeAttribute(name) { this.attributes.delete(name); },
    getBoundingClientRect: () => ({ left, top }),
  });
  const oldTrigger = trigger(200, 400), newTrigger = trigger(220, 460);
  const popup = { trigger: oldTrigger, node: { id: "active-popup" }, position: { x: 260, y: 425 } };
  let renders = 0, closes = 0, opens = 0;
  const context = nodeVm.createContext({
    activePopup: popup, document: { getElementById: () => newTrigger },
    renderPopup() { ++renders; }, closePopup() { ++closes; }, openPopup() { ++opens; },
  });
  nodeVm.runInContext(sourceSection("function captureSidebarPopup(", "function restoreSidebarPopup(")
    + sourceSection("function restoreSidebarPopup(", "function renderSidebar("), context);
  const state = context.captureSidebarPopup({ contains: node => node === oldTrigger });
  assert.equal(state.popup, popup);
  assert.deepEqual([state.position.x, state.position.y], [60, 25], "刷新前保存行内偏移而非旧屏幕坐标");
  context.restoreSidebarPopup(state);
  assert.equal(context.activePopup, popup, "侧栏刷新不能销毁并重新创建弹层");
  assert.equal(popup.trigger, newTrigger);
  assert.deepEqual([popup.position.x, popup.position.y], [280, 485], "按新行位置恢复同一右键锚点");
  assert.equal(renders, 1, "只更新当前弹层内容");
  assert.equal(opens, 0, "不能再次执行打开动画和 showPopover");
  assert.equal(closes, 0);
  assert.equal(newTrigger.attributes.get("aria-expanded"), "true");
  assert.equal(newTrigger.attributes.get("aria-controls"), "active-popup");
  context.document.getElementById = () => null;
  context.restoreSidebarPopup(state);
  assert.equal(closes, 1, "原会话行消失时关闭旧菜单，不能重绑到其他会话");
  assert.equal(opens, 0);
});


test("二级菜单支持键盘进入返回，父菜单刷新保留子弹层且旧父项不能再触发", () => {
  const h = sessionFilterPopupHarness(), copied = [];
  h.trigger.menuOptions = [{ value: "copy", label: "复制", submenuKey: "same",
    submenu: [{ value: "id", label: "复制会话 ID", action: () => copied.push("id") }] }];
  h.context.openPopup(h.trigger);
  const popup = h.context.activePopup, source = popup.list.querySelector("button");
  const key = (target, value) => ({ target, key: value, preventDefault() {}, stopPropagation() {} });
  popup.node.onkeydown(key(source, "ArrowRight"));
  const submenu = popup.submenu, child = submenu.list.querySelector("button");
  assert.equal(h.context.document.activeElement, child);
  assert.equal(popup.node.contains(child), true, "子菜单仍属于同一菜单，点击不会被全局外部点击处理抢先关闭");
  h.context.renderPopup();
  assert.equal(popup.submenu, submenu);
  assert.equal(submenu.list.querySelector("button"), child, "刷新不重建子菜单或丢失焦点");
  assert.notEqual(submenu.source, source);
  source.click();
  assert.equal(popup.submenu, submenu, "旧父项点击无效");
  submenu.node.onkeydown(key(child, "Escape"));
  assert.equal(popup.submenu, null);
  assert.equal(h.context.activePopup, popup);
  assert.equal(h.context.document.activeElement, popup.list.querySelector("button"));
  popup.list.querySelector("button").click();
  popup.submenu.list.querySelector("button").click();
  assert.deepEqual(copied, ["id"]);
  assert.equal(h.context.activePopup, null);
});


test("空子菜单使用公共说明内容且保留键盘返回入口", () => {
  const h = sessionFilterPopupHarness();
  h.trigger.menuOptions = [{ value: "empty", label: "空目录", submenu: [] }];
  h.context.openPopup(h.trigger);
  h.click("empty");
  const popup = h.context.activePopup, submenu = popup.submenu;
  assert.equal(submenu.list.querySelectorAll("button").length, 0);
  assert.equal(submenu.list.children[0].textContent, "暂无可用选项");
  assert.ok(submenu.list.children[0].className.split(" ").includes("menu-description"));
  submenu.node.onkeydown({ key: "ArrowLeft", preventDefault() {}, stopPropagation() {} });
  assert.equal(popup.submenu, null);
  assert.equal(h.context.document.activeElement.dataset.value, "empty");
});


test("异步子菜单关闭后取消读取，迟到应用列表不能污染新菜单", async () => {
  const h = sessionFilterPopupHarness();
  let finish, signal;
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "old",
    submenu: input => { signal = input.signal; return new Promise(resolve => { finish = resolve; }); } }];
  h.context.openPopup(h.trigger);
  h.context.activePopup.list.querySelector("button").click();
  assert.equal(h.context.activePopup.submenu.node.getAttribute("aria-busy"), "true");
  h.context.closePopup();
  assert.equal(signal.aborted, true);
  h.trigger.menuOptions = [{ value: "rename", label: "重命名", action() {} }];
  h.context.openPopup(h.trigger);
  const current = h.context.activePopup;
  finish([{ value: "vscode", label: "VS Code", action() {} }]);
  await Promise.resolve(); await Promise.resolve();
  assert.equal(h.context.activePopup, current);
  assert.equal(current.submenu, undefined);
  assert.deepEqual(current.list.querySelectorAll("button").map(node => node.dataset.value), ["rename"]);
});


test("异步子菜单读取失败原地重试，父项失效后释放子菜单", async () => {
  const h = sessionFilterPopupHarness();
  let reads = 0;
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "same",
    submenu: async () => { if (++reads === 1) throw new Error("读取失败");
      return [{ value: "powershell", label: "PowerShell", action() {} }]; } }];
  h.context.openPopup(h.trigger); h.context.activePopup.list.querySelector("button").click();
  await new Promise(setImmediate);
  const popup = h.context.activePopup, submenu = popup.submenu;
  assert.equal(submenu.list.querySelector("button").title, "重新加载打开方式");
  submenu.list.querySelector("button").click();
  await new Promise(setImmediate);
  assert.equal(popup.submenu, submenu);
  assert.equal(submenu.list.querySelector("button").dataset.value, "powershell");
  h.trigger.menuOptions[0].disabled = true; h.context.renderPopup();
  assert.equal(popup.submenu, null);
});


test("文件不存在时打开方式只显示简短删除提示，不提供重新加载按钮", async () => {
  const h = sessionFilterPopupHarness();
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "missing",
    submenu: async () => { throw new Error("文件不存在或已被删除"); } }];
  h.context.openPopup(h.trigger); h.context.activePopup.list.querySelector("button").click();
  await new Promise(setImmediate);
  const submenu = h.context.activePopup.submenu;
  const option = submenu.list.querySelector("button");
  assert.equal(option.children[0].children[0].textContent, "文件不存在或已删除");
  assert.equal(option.disabled, true);
  assert.equal(option.title, "文件不存在或已删除");
});


test("打开方式二级菜单在父菜单打开时提前预加载，就绪后点击直接同步显示且不重复请求", async () => {
  const h = sessionFilterPopupHarness();
  let reads = 0, resolveFirst, firstSignal;
  h.trigger.menuOptions = [
    { value: "rename", label: "重命名", action() {} },
    { value: "openIn", label: "打开方式", submenuKey: "thread-1",
      submenu: ({ signal }) => {
        reads += 1;
        firstSignal = signal;
        return new Promise(resolve => { resolveFirst = resolve; });
      } }
  ];
  // 1) 父菜单打开瞬间即开始预加载，无需等待点击“打开方式”
  h.context.openPopup(h.trigger);
  assert.equal(reads, 1, "父菜单展开时必须立即触发异步子菜单预加载");
  assert.equal(firstSignal.aborted, false);
  // 2) 预加载完成后点击“打开方式”，须在同一同步帧内直接渲染真实列表，无“正在加载打开方式…”占位
  resolveFirst([
    { value: "vscode", label: "VS Code", action() {} },
    { value: "powershell", label: "PowerShell", action() {} }
  ]);
  await new Promise(setImmediate);
  h.click("openIn");
  const submenu = h.context.activePopup.submenu;
  assert.equal(submenu.node.getAttribute("aria-busy"), null, "预加载已就绪时不应进入 aria-busy 加载态");
  assert.deepEqual(
    submenu.list.querySelectorAll("button").map(node => node.dataset.value),
    ["vscode", "powershell"],
    "点击打开方式须同步直接呈现完整应用列表，而非先显示加载占位"
  );
  assert.equal(reads, 1, "点击已预加载子菜单不得重复请求");
  // 3) 仅收起二级子菜单再重新展开同一父菜单下的“打开方式”，仍直接复用预加载结果
  submenu.node.onkeydown({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(h.context.activePopup.submenu, null);
  assert.equal(firstSignal.aborted, false, "仅收起子菜单不应中止父菜单预加载");
  h.click("openIn");
  assert.deepEqual(
    h.context.activePopup.submenu.list.querySelectorAll("button").map(node => node.dataset.value),
    ["vscode", "powershell"]
  );
  assert.equal(reads, 1);
  // 4) 父菜单在预加载尚未完成时直接关闭，必须自动中止在途预加载
  h.context.closePopup();
  let pendingSignal;
  h.trigger.menuOptions = [{ value: "openIn", label: "打开方式", submenuKey: "thread-2",
    submenu: ({ signal }) => { pendingSignal = signal; return new Promise(() => {}); } }];
  h.context.openPopup(h.trigger);
  assert.equal(pendingSignal.aborted, false);
  h.context.closePopup();
  assert.equal(pendingSignal.aborted, true, "关闭父菜单必须取消未完成的子菜单预加载");
});


test("打开方式预加载在途时通过同身份短缓存零闪现渲染，预加载返回后静默核对且失败清空缓存", async () => {
  const h = sessionFilterPopupHarness();
  let resolveFresh, rejectFresh;
  const cachedItems = [{ value: "vscode", label: "VS Code", action() {} }];
  h.trigger.menuOptions = [{
    value: "openIn", label: "打开方式", submenuKey: "cached-1",
    peekSubmenu: () => cachedItems,
    submenu: () => new Promise((resolve, reject) => { resolveFresh = resolve; rejectFresh = reject; })
  }];
  h.context.openPopup(h.trigger);
  // 预加载尚在途中就立刻点击“打开方式”，须直接展示缓存项而非“正在加载打开方式…”
  h.click("openIn");
  const submenu = h.context.activePopup.submenu;
  assert.equal(submenu.node.getAttribute("aria-busy"), null);
  assert.deepEqual(submenu.list.querySelectorAll("button").map(node => node.dataset.value), ["vscode"]);
  const cachedBtn = submenu.list.querySelector("button");
  // 预加载返回相同列表时原位保留按钮节点（skipUnchanged），不闪烁重建
  resolveFresh([{ value: "vscode", label: "VS Code", action() {} }]);
  await new Promise(setImmediate);
  assert.equal(submenu.list.querySelector("button"), cachedBtn, "预加载结果与缓存一致时应原位保留按钮节点");
  h.context.closePopup();

  // 若预加载返回文件已删除，必须覆盖先展示的缓存并显示删除提示
  h.trigger.menuOptions = [{
    value: "openIn", label: "打开方式", submenuKey: "cached-deleted",
    peekSubmenu: () => cachedItems,
    submenu: () => new Promise((_, reject) => { rejectFresh = reject; })
  }];
  h.context.openPopup(h.trigger);
  h.click("openIn");
  assert.deepEqual(h.context.activePopup.submenu.list.querySelectorAll("button").map(node => node.dataset.value), ["vscode"]);
  rejectFresh(new Error("文件不存在或已被删除"));
  await new Promise(setImmediate);
  const errBtn = h.context.activePopup.submenu.list.querySelector("button");
  assert.equal(errBtn.title, "文件不存在或已删除");
  assert.equal(errBtn.disabled, true);
});


test("open-in 右键菜单共享同身份 30 秒短缓存供 peekSubmenu 即时返回，切换授权或失败后自动失效", async () => {
  const item = { id: "right-clicked", cwd: "E:\\项目", instanceId: "codex:local" };
  let failNext = false;
  const context = rawVm.createContext({
    nativeConnectionVersion: 1, pageLeaving: false,
    sidebar: { recent: [item] },
    session: { transport: "desktop", device: { id: "dev-1" }, capabilities: { workspaceOpenIn: true } },
    privateInputScope: value => value.device.id,
    threadReadOnlyApartFromOwnership: () => false,
    element: (_tag, className) => ({ className, setAttribute() {}, append() {} }),
    icon: () => ({}),
    AbortController, setTimeout, clearTimeout, notice() {},
    api: async () => {
      if (failNext) throw new Error("文件不存在或已被删除");
      return {
        ok: true, root: item.cwd,
        targets: [
          { target: "vscode", label: "VS Code", available: true },
          { target: "powershell", label: "PowerShell", available: true }
        ]
      };
    }
  });
  rawVm.runInContext(
    workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
      workspaceOpenInSource.indexOf("export function clientOpenInContext("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function applicationIcon("),
      workspaceOpenInSource.indexOf("function preferenceKey("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
      .replace(/^export /gm, ""), context);
  const firstMenu = context.threadOpenInMenu(item);
  assert.equal(firstMenu.preloadSubmenu, true);
  assert.equal(firstMenu.peekSubmenu(), null, "首次未拉取前 peekSubmenu 为空");
  await firstMenu.submenu({});
  const secondMenu = context.threadOpenInMenu(item);
  assert.deepEqual(Array.from(secondMenu.peekSubmenu(), entry => entry.value), ["vscode", "powershell"]);
  // 授权范围变更后不得跨授权复用旧缓存
  context.session.device.id = "dev-2";
  assert.equal(secondMenu.peekSubmenu(), null, "授权变化后原菜单 peekSubmenu 必须返回空");
  assert.equal(context.threadOpenInMenu(item).peekSubmenu(), null, "新授权不得命中旧授权缓存");
  // 拉取失败后必须清理缓存，避免残留已失效项
  await context.threadOpenInMenu(item).submenu({});
  assert.equal(context.threadOpenInMenu(item).peekSubmenu().length, 2);
  failNext = true;
  await assert.rejects(context.threadOpenInMenu(item).submenu({}), /文件不存在或已被删除/);
  assert.equal(context.threadOpenInMenu(item).peekSubmenu(), null, "拉取失败后必须清除旧缓存");
});


test("二级菜单按实际视口向右或向左避让，窄屏重叠保留八像素边距且不显示返回按钮", () => {
  const h = sessionFilterPopupHarness();
  h.trigger.menuOptions = [{ value: "copy", label: "复制", submenuWidth: 200,
    submenu: [{ value: "id", label: "复制会话 ID", action() {} }] }];
  h.context.openPopup(h.trigger); h.context.activePopup.list.querySelector("button").click();
  const popup = h.context.activePopup, submenu = popup.submenu;
  assert.equal(submenu.node.dataset.direction, "right");
  assert.equal(submenu.node.style.left, "327px");
  assert.equal(submenu.back, undefined);
  assert.equal(submenu.node.querySelector(".popup-submenu-back"), null);
  popup.node.rect = { left: 960, right: 1184, top: 100, bottom: 420, width: 224, height: 320 };
  submenu.source.rect = { left: 965, right: 1179, top: 230, bottom: 266 };
  h.context.fitPopupSubmenu();
  assert.equal(submenu.node.dataset.direction, "left");
  assert.equal(submenu.node.style.left, "757px");
  assert.equal(submenu.node.querySelector(".popup-submenu-back"), null);
  h.context.window.visualViewport = { offsetLeft: 50, offsetTop: 30, width: 360, height: 700 };
  popup.node.rect = { left: 100, right: 324, top: 100, bottom: 710 };
  submenu.source.rect = { left: 105, right: 319, top: 660, bottom: 696 };
  h.context.fitPopupSubmenu();
  assert.equal(submenu.node.dataset.direction, "overlap");
  assert.equal(submenu.node.querySelector(".popup-submenu-back"), null, "窄屏重叠展开子菜单不得额外渲染返回按钮");
  assert.ok(Number.parseFloat(submenu.node.style.left) >= 58);
  assert.ok(Number.parseFloat(submenu.node.style.left) + 200 <= 402);
  assert.ok(Number.parseFloat(submenu.node.style.top) >= 38);
  assert.ok(Number.parseFloat(submenu.node.style.top) + 320 <= 722);
  // 点击露出的父菜单空白区域仅关闭子菜单，保留父菜单
  popup.node.onclick({ target: popup.list });
  assert.equal(popup.submenu, null, "点击父菜单非按钮区域应收起子菜单");
  assert.equal(h.context.activePopup, popup, "收起子菜单后保留父菜单");
  // 触屏再次点击已展开子菜单的同一父项应收起子菜单（含旧版 WebView 经 pointerdown 捕获触控类型），桌面鼠标顺手点击仍保持展开
  const parentBtn = popup.list.querySelector("button");
  popup.node.onpointerdown({ pointerType: "touch", target: parentBtn });
  parentBtn.onclick({ detail: 1 });
  assert.ok(popup.submenu);
  popup.node.onpointerdown({ pointerType: "mouse", target: parentBtn });
  parentBtn.onclick({ pointerType: "mouse", detail: 1 });
  assert.ok(popup.submenu, "桌面鼠标点击已展开父项保持子菜单展开");
  popup.node.onpointerdown({ pointerType: "touch", target: parentBtn });
  parentBtn.onclick({ detail: 1 });
  assert.equal(popup.submenu, null, "触屏再次点击已展开父项应收起子菜单");
  parentBtn.click();
  popup.submenu.source.rect = { left: 105, right: 319, top: 0, bottom: 36 };
  h.context.fitPopupSubmenu();
  assert.equal(popup.submenu, null, "父项滚出菜单后关闭子菜单");
});


test("实例多选菜单连续选择并显示勾选，全部会话同步清除其它项且迟到旧节点不覆盖", () => {
  const h = sessionFilterPopupHarness(); h.open();
  assert.deepEqual(h.options().map(node => node.dataset.value),
    ["all", "codex:local", "claude:wsl:a", "claude:wsl:b"]);
  assert.ok(h.options().every(node => node.getAttribute("role") === "menuitemcheckbox"));
  assert.deepEqual(h.checked(), ["all"]);
  const popup = h.context.activePopup.node;
  const originalOption = h.find("codex:local");
  h.context.renderSidebar();
  assert.equal(h.find("codex:local"), originalOption, "普通会话刷新不能替换正被点击的菜单项");
  h.click("codex:local"); h.click("claude:wsl:a");
  assert.equal(h.context.activePopup.node, popup);
  assert.deepEqual(h.checked(), ["codex:local", "claude:wsl:a"]);
  assert.match(h.trigger.getAttribute("aria-label"), /已选 2 个会话实例/);
  const stale = h.find("claude:wsl:b"), writes = h.saved.length;
  h.click("all");
  assert.equal(h.context.appearance.sessionFilter, "all");
  assert.deepEqual(h.checked(), ["all"]);
  stale.onclick();
  assert.equal(h.saved.length, writes + 1, "重绘前节点的迟到点击必须忽略");
  assert.deepEqual(h.checked(), ["all"]);
  h.click("claude:wsl:b");
  assert.deepEqual(h.checked(), ["claude:wsl:b"], "从全部切换具体实例时不能恢复之前的多选");
  h.click("claude:wsl:b");
  assert.deepEqual(h.checked(), ["all"], "取消最后一个实例后恢复全部");
  h.outside(); assert.equal(h.context.activePopup, null);
});


test("优先事项菜单连续切换置顶并统一显示✓，不关闭或改动实际会话置顶", () => {
  const h = sessionFilterPopupHarness();
  vm.runInContext(sourceSection("function recentPriorityMenuOptions(", "function renderSidebar("), h.context);
  let selected = false;
  const update = () => {
    h.trigger.menuOptions = h.context.recentPriorityMenuOptions(selected, () => {
      selected = !selected; update(); h.context.renderPopup();
    });
  };
  update(); h.context.openPopup(h.trigger);
  const popup = h.context.activePopup, before = popup.list.querySelector("button");
  assert.equal(before.dataset.value, "pinned");
  assert.equal(before.getAttribute("role"), "menuitemcheckbox");
  assert.equal(before.getAttribute("aria-checked"), "false");
  before.click();
  const checked = popup.list.querySelector("button");
  assert.equal(h.context.activePopup, popup);
  assert.equal(checked.getAttribute("aria-checked"), "true");
  assert.equal(checked.children.find(node => node.className.split(" ").includes("choice-check")).textContent, "✓");
  before.click();
  assert.equal(selected, true, "重绘前选项的迟到点击不重复切换");
  checked.click();
  assert.equal(selected, false);
  assert.equal(popup.list.querySelector("button").getAttribute("aria-checked"), "false");
  assert.equal(popup.list.querySelector("button").children.find(node => node.className.split(" ").includes("choice-check")).textContent, "");
});


test("只有一个已开启实例时点击关闭菜单，多个实例时留到点击或聚焦外部再关闭", () => {
  for (const enabled of [[], ["claude:wsl:a"], ["codex:local", "claude:wsl:a"]]) {
    for (const choice of ["all", enabled[0]].filter(Boolean)) {
      const h = sessionFilterPopupHarness({ enabled }); h.open(); h.click(choice);
      assert.equal(!!h.context.activePopup, enabled.length > 1);
      if (h.context.activePopup) { h.focusOutside(); assert.equal(h.context.activePopup, null); }
    }
  }
});


test("实例开关变化保留其余多选，菜单立即隐藏关闭的实例并更新选择后的收起规则", () => {
  const h = sessionFilterPopupHarness({ filter: ["claude:wsl:a", "claude:wsl:b"] });
  const root = h.element("div"); h.nodes.set("#appearance-session-instances", root);
  h.context.renderSessionInstances(); h.open();
  const controls = root.querySelectorAll("input");
  const disable = id => {
    const control = controls.find(node => node.dataset.instanceId === id);
    assert.ok(control); control.checked = false; control.onchange();
  };
  disable("claude:wsl:a");
  assert.deepEqual(h.checked(), ["claude:wsl:b"]);
  assert.equal(h.find("claude:wsl:a"), undefined);
  assert.equal(h.context.toggleSessionFilter("claude:wsl:a"), false, "已关闭的旧目标不能被迟到事件重新选中");
  disable("claude:wsl:b");
  assert.deepEqual(h.options().map(node => node.dataset.value), ["all", "codex:local"]);
  assert.deepEqual(h.checked(), ["all"]);
  h.click("codex:local"); assert.equal(h.context.activePopup, null);
});


test("实例目录的迟到读取使用当前多选状态，不能在选择全部后恢复旧筛选", () => {
  const h = sessionFilterPopupHarness(); h.open(); h.click("codex:local"); h.click("claude:wsl:a");
  const result = { instances: h.instances, types: [{ id: "codex", label: "Codex" }, { id: "claude", label: "Claude" }] };
  h.click("all"); h.context.applySessionCatalog(result); h.context.renderSessionFilter();
  assert.deepEqual(h.checked(), ["all"]);
  h.click("claude:wsl:b"); h.context.applySessionCatalog(result); h.context.renderSessionFilter();
  assert.deepEqual(h.checked(), ["claude:wsl:b"]);
  assert.equal(h.context.sessionTypeVisible({ instanceId: "codex:local" }), false);
  assert.equal(h.context.sessionTypeVisible({ instanceId: "claude:wsl:b" }), true);
});


test("多选筛选持久恢复时去重，混入全部项时以全部为准，损坏项不能进入筛选", () => {
  const disk = storage(), context = vm.createContext({ nativeConnectionVersion: 1, localStorage: disk, matchMedia: () => ({ matches: false }) });
  vm.runInContext((sourceSection("const APPEARANCE_COLOR_FIELDS =", "let ambientLightStatus =") + sourceSection("function conversationBackend(", "function privateInputScope(") + sourceSection("function sessionFilterValue(")), context);
  for (const [saved, expected] of [
    [["codex:local", "claude:wsl:test", "codex:local"], ["codex:local", "claude:wsl:test"]],
    [["codex:local", "all", "claude:wsl:test"], "all"],
    [[{}, null, 1, "../other", "claude:wsl:test"], ["claude:wsl:test"]],
    [[], "all"],
  ]) {
    disk.setItem("elves-web-appearance", JSON.stringify({ sessionFilter: saved }));
    const filter = context.legacySharedAppearance().sessionFilter || "all";
    assert.deepEqual(Array.isArray(filter) ? Array.from(filter) : filter, expected);
  }
});


test("手机和 PC 会话菜单的普通操作保持展开，图标切换及生命周期清理可关闭", async () => {
  for (const desktop of [true, false]) {
    const context = vm.createContext({ nativeConnectionVersion: 1,
      opened: true, suspended: false, covered: false, renderPending: false, ticker: null, cached: null,
      desktop: () => desktop, clearInterval() {}, cancelPress() {}, hideContext() {}, stopPositionTracking() {},
      trigger: { isConnected: true, disabled: false, setAttribute() {}, focus() {} },
      layer: { hidden: false, hasAttribute: () => false, classList: { remove() {} } },
      open: async () => { context.opened = true; context.layer.hidden = false; },
    });
    vm.runInContext(sessionMenuSource.slice(sessionMenuSource.indexOf("  const pinned ="),
      sessionMenuSource.indexOf("\n\n  function listen("))
      + sessionMenuSource.slice(sessionMenuSource.indexOf("  function close("),
      sessionMenuSource.indexOf("  function suspend(")) + sessionMenuSource.slice(
      sessionMenuSource.indexOf("  function toggle()"), sessionMenuSource.indexOf('  listen(trigger, "click"')), context);
    context.close(true);
    assert.equal(context.opened, true, "普通关闭入口不得让菜单功能点击或返回自动隐藏菜单");
    context.opened = true; context.layer.hidden = false;
    await context.toggle();
    assert.equal(context.opened, false, "再次点击图标必须关闭");
    await context.toggle();
    assert.equal(context.opened, true, "点击图标重新打开");
    context.close(false, true);
    assert.equal(context.opened, false, "授权变化或销毁必须清理菜单");
  }
});


test("PC 保持点击与滚动正文不关会话菜单，手机端点击、滑动或滚动主会话菜单外关闭且不影响子页进入与返回", () => {
  const outsideSlice = sessionMenuSource.slice(
    sessionMenuSource.indexOf("  let outsideDismiss = null;"),
    sessionMenuSource.indexOf('  listen(window, "resize"')
  );
  function makeTarget(id, { inConversation = false, inLayer = false, inTrigger = false,
      selectorMatches = [], nodeType = 1, parentElement = null } = {}) {
    return {
      id, nodeType, parentElement, inConversation, inLayer, inTrigger,
      closest: selector => selectorMatches.some(item => selector.includes(item)) ? {} : null,
      contains(node) { return node === this || node?.parentElement === this; },
    };
  }
  function createHarness({ desktop = false, coarse = false, android = false, elvesClient = false,
      covered = false, sideThreadView = false, relatedView = false, conversationInert = false,
      toolScreenOpen = false, dialogOpen = false } = {}) {
    let closed = false, restoredFocus = null, now = 1000;
    const handlers = new Map();
    const conversation = {
      inert: conversationInert,
      closest: selector => (conversationInert && selector.includes("[inert]"))
        || (relatedView && selector.includes(".related-session-view")) ? {} : null,
      contains: node => node?.inConversation === true,
    };
    const trigger = {
      contains: node => node?.inTrigger === true,
      closest: selector => selector === ".conversation" ? conversation
        : relatedView && selector === ".related-session-view" ? {} : null,
    };
    const layer = { contains: node => node?.inLayer === true };
    const screenNode = { closest: () => null };
    const context = vm.createContext({
      nativeConnectionVersion: 1,
      opened: true, suspended: false, covered, press: null, suppressedClick: null, blockedContext: null,
      desktop: () => desktop,
      isAndroidContainer: () => android,
      __ELVES_CLIENT__: elvesClient ? { open() {} } : undefined,
      matchMedia: query => ({ matches: query.includes("pointer: coarse") ? coarse : !desktop }),
      window: {},
      document: {
        querySelectorAll: selector => toolScreenOpen && selector.includes(".session-tools-screen") ? [screenNode] : [],
        querySelector: selector => dialogOpen && selector === "dialog[open]" ? {} : null,
      },
      Date: { now: () => now },
      cancelPress() {}, hideContext() {}, fit() {},
      actionMenu: { hidden: true, contains: () => false },
      listen(_target, type, handler) {
        if (!handlers.has(type)) handlers.set(type, []);
        handlers.get(type).push(handler);
      },
      readContext: () => ({ sideThreadView }),
      layer, trigger,
      close: (restoreFocus, force) => {
        assert.equal(force, true, "外点关闭必须使用显式 force");
        restoredFocus = restoreFocus;
        closed = true;
        context.opened = false;
      },
    });
    vm.runInContext(outsideSlice, context);
    const fire = (type, event) => {
      for (const fn of handlers.get(type) || []) fn({ type, ...event });
    };
    return {
      context, fire,
      advance(ms) { now += ms; },
      get closed() { return closed; },
      get restoredFocus() { return restoredFocus; },
    };
  }

  const bodyNode = makeTarget("messages", { inConversation: true });
  const textNode = makeTarget("text", { nodeType: 3, parentElement: bodyNode, inConversation: false });
  const backNode = makeTarget("back", { inConversation: true, selectorMatches: ["#related-session-back"] });
  const menuNode = makeTarget("menu", { inLayer: true });
  const triggerNode = makeTarget("trigger", { inConversation: true, inTrigger: true });
  const toolScreenNode = makeTarget("tool-back", { selectorMatches: [".session-tools-screen"] });
  const outsideConversationNode = makeTarget("sidebar");

  // 1) PC 宽屏和缩窄后的 Windows 独立客户端点击主会话正文均保持不关闭。
  for (const scenario of [{ desktop: true }, { desktop: false, elvesClient: true }]) {
    const h = createHarness(scenario);
    h.fire("pointerdown", { target: bodyNode, pointerId: 1, button: 0, clientX: 50, clientY: 120 });
    h.fire("pointerup", { target: bodyNode, pointerId: 1, button: 0, clientX: 50, clientY: 120 });
    h.fire("click", { target: bodyNode });
    assert.equal(h.closed, false, `PC/独立客户端不得关闭: ${JSON.stringify(scenario)}`);
  }

  // 2) 手机端三种形态（<=760px、粗指针横屏、Android 容器）轻点主会话菜单外（含文本节点）应关闭且不抢回焦点。
  for (const scenario of [
    { desktop: false },
    { desktop: true, coarse: true },
    { desktop: true, android: true },
  ]) {
    for (const target of [bodyNode, textNode]) {
      const tap = createHarness(scenario);
      tap.fire("pointerdown", { target, pointerId: 1, button: 0, clientX: 80, clientY: 180 });
      tap.fire("pointerup", { target, pointerId: 1, button: 0, clientX: 82, clientY: 181 });
      assert.equal(tap.closed, true, `触控轻点应关闭: ${JSON.stringify({ scenario, target: target.id })}`);
      assert.equal(tap.restoredFocus, false, "不得将焦点抢回菜单入口");
      const clickOnly = createHarness(scenario);
      clickOnly.fire("click", { target });
      assert.equal(clickOnly.closed, true, `直接 click 也应关闭: ${JSON.stringify({ scenario, target: target.id })}`);
      assert.equal(clickOnly.restoredFocus, false);
    }
  }

  // 3) 手机端点击菜单内部、入口图标、关联页返回按钮、工具子页或主会话外区域，以及子页/弹窗覆盖期间，均不得误关。
  for (const [label, opts, target] of [
    ["菜单内部", {}, menuNode],
    ["菜单入口图标", {}, triggerNode],
    ["关联会话返回按钮", {}, backNode],
    ["全屏工具页内容/返回按钮", {}, toolScreenNode],
    ["主会话区域之外（如侧栏）", {}, outsideConversationNode],
    ["关联会话覆盖期间", { covered: true }, bodyNode],
    ["related-session-view 期间", { relatedView: true }, bodyNode],
    ["侧边会话视图期间", { sideThreadView: true }, bodyNode],
    ["主会话 inert（侧栏/子页动画期间）", { conversationInert: true }, bodyNode],
    ["全屏工具子页显示期间", { toolScreenOpen: true }, bodyNode],
    ["模态 dialog 打开期间", { dialogOpen: true }, bodyNode],
  ]) {
    const h = createHarness({ desktop: false, ...opts });
    h.fire("pointerdown", { target, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    h.fire("pointerup", { target, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    h.fire("click", { target });
    assert.equal(h.closed, false, `场景不应误关会话菜单: ${label}`);
  }

  // 4) 手机端滑屏拖动、触控滚动（含 pointercancel 后紧随 scroll 与 touchmove）及滚轮滚动主会话均应关闭会话菜单；
  //    但流式自动滚动、菜单内滚动、PC 端滚动、长按、右键、双指缩放仍不得误关。
  {
    const drag = createHarness({ desktop: false });
    drag.fire("pointerdown", { target: bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    drag.fire("pointermove", { target: bodyNode, pointerId: 1, clientX: 40, clientY: 140 });
    assert.equal(drag.closed, true, "手机端上下滑动主会话区应关闭会话菜单");
    assert.equal(drag.restoredFocus, false, "滑动关闭不得抢回菜单焦点");

    const touchSwipe = createHarness({ desktop: true, android: true });
    touchSwipe.fire("touchstart", { target: bodyNode, touches: [{ clientX: 40, clientY: 180 }] });
    touchSwipe.fire("touchmove", { target: bodyNode, touches: [{ clientX: 40, clientY: 120 }] });
    assert.equal(touchSwipe.closed, true, "Android 触控滑屏主会话区应关闭会话菜单");

    const nativeScroll = createHarness({ desktop: true, android: true });
    nativeScroll.fire("pointerdown", { target: bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 200 });
    nativeScroll.fire("pointercancel", { target: bodyNode, pointerId: 1, clientX: 40, clientY: 204 });
    nativeScroll.fire("scroll", { target: bodyNode });
    assert.equal(nativeScroll.closed, true, "原生触控滚动接管（pointercancel + scroll）应关闭会话菜单");

    const wheelScroll = createHarness({ desktop: false });
    wheelScroll.fire("wheel", { target: bodyNode });
    assert.equal(wheelScroll.closed, true, "窄屏网页滚轮滚动主会话应关闭会话菜单");

    const autoScroll = createHarness({ desktop: false });
    autoScroll.fire("scroll", { target: bodyNode });
    assert.equal(autoScroll.closed, false, "流式输出触发的非用户主动 scroll 不得误关会话菜单");

    const menuScroll = createHarness({ desktop: false });
    menuScroll.fire("pointerdown", { target: menuNode, pointerId: 1, button: 0, clientX: 200, clientY: 120 });
    menuScroll.fire("pointermove", { target: menuNode, pointerId: 1, clientX: 200, clientY: 170 });
    menuScroll.fire("scroll", { target: menuNode });
    menuScroll.fire("wheel", { target: menuNode });
    assert.equal(menuScroll.closed, false, "菜单内部滑动/滚动不得关闭会话菜单");

    for (const scenario of [{ desktop: true }, { desktop: false, elvesClient: true }]) {
      const pcDrag = createHarness(scenario);
      pcDrag.fire("pointerdown", { target: bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
      pcDrag.fire("pointermove", { target: bodyNode, pointerId: 1, clientX: 40, clientY: 160 });
      pcDrag.fire("wheel", { target: bodyNode });
      assert.equal(pcDrag.closed, false, `PC/独立客户端滑动或滚动不得关闭: ${JSON.stringify(scenario)}`);
    }

    const longPress = createHarness({ desktop: false });
    longPress.fire("pointerdown", { target: bodyNode, pointerId: 1, button: 0, clientX: 40, clientY: 100 });
    longPress.advance(550);
    longPress.fire("pointerup", { target: bodyNode, pointerId: 1, clientX: 40, clientY: 100 });
    longPress.fire("click", { target: bodyNode });
    assert.equal(longPress.closed, false, "长按主会话内容不得误关会话菜单");

    const rightClick = createHarness({ desktop: false });
    rightClick.fire("pointerdown", { target: bodyNode, pointerId: 1, button: 2, clientX: 40, clientY: 100 });
    rightClick.fire("contextmenu", { target: bodyNode });
    rightClick.fire("pointerup", { target: bodyNode, pointerId: 1, button: 2, clientX: 40, clientY: 100 });
    rightClick.fire("click", { target: bodyNode });
    assert.equal(rightClick.closed, false, "右键/上下文菜单不得误关会话菜单");

    const pinch = createHarness({ desktop: false });
    pinch.fire("pointerdown", { target: bodyNode, pointerId: 1, isPrimary: true, button: 0, clientX: 40, clientY: 100 });
    pinch.fire("pointerdown", { target: bodyNode, pointerId: 2, isPrimary: false, button: 0, clientX: 120, clientY: 100 });
    pinch.fire("pointermove", { target: bodyNode, pointerId: 1, clientX: 20, clientY: 100 });
    pinch.fire("pointerup", { target: bodyNode, pointerId: 1, isPrimary: true, button: 0, clientX: 20, clientY: 100 });
    pinch.fire("click", { target: bodyNode });
    assert.equal(pinch.closed, false, "双指手势不得误关会话菜单");
  }
});


test("手机端完整流程：从会话菜单进入变更或关联子页返回仍保持展开，回到主会话后点菜单外可关闭", async () => {
  const windowListeners = new Map();
  let relatedView = false, toolScreenOpen = false, changesOpened = 0, sideOpened = 0;
  function makeNode(tag) {
    const classes = new Set(), attrs = new Map(), listeners = new Map();
    return {
      tagName: tag.toUpperCase(), nodeType: 1, className: "", textContent: "", title: "", innerHTML: "",
      hidden: false, disabled: false, inert: false, isConnected: true, tabIndex: 0, scrollTop: 0,
      dataset: {}, style: {}, children: [], parentElement: null,
      get childElementCount() { return this.children.length; },
      classList: {
        add(...names) { names.forEach(n => classes.add(n)); },
        remove(...names) { names.forEach(n => classes.delete(n)); },
        toggle(name, force) { force ? classes.add(name) : classes.delete(name); },
        contains: name => classes.has(name),
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      append(...items) { for (const i of items) { i.parentElement = this; this.children.push(i); } },
      insertBefore(item, ref) {
        item.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, item); else this.children.push(item);
      },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      remove() {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
        this.parentElement = null;
      },
      contains(target) {
        if (!target) return false;
        if (target === this) return true;
        return this.children.some(child => child.contains?.(target));
      },
      querySelector(selector) {
        const cls = selector.startsWith(".") ? selector.slice(1) : "";
        for (const child of this.children) {
          if (cls && (child.className.split(/\s+/).includes(cls) || child.classList.contains(cls))) return child;
          const nested = child.querySelector?.(selector);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll() { return []; },
      closest(selector) {
        for (let cur = this; cur; cur = cur.parentElement) {
          if (selector.includes(".conversation-header") && cur.className.includes("conversation-header")) return cur;
          if (selector.includes(".conversation") && cur.className === "conversation") return cur;
          if (selector.includes(".related-session-view") && relatedView && cur.className === "workspace") return cur;
          if (selector.includes("#related-session-back") && cur.id === "related-session-back") return cur;
          if (selector.includes(".session-tools-screen") && cur.className.includes("session-tools-screen")) return cur;
          if (selector.includes("[inert]") && cur.inert) return cur;
        }
        return null;
      },
      getBoundingClientRect() { return { left: 0, top: 0, right: 390, bottom: 600, width: 390, height: 600 }; },
      focus() {}, blur() {},
      addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
      removeEventListener() {},
      dispatch(type, extra = {}) {
        const event = { target: this, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...extra };
        for (const fn of listeners.get(type) || []) fn(event);
      },
    };
  }
  const body = makeNode("body");
  const workspace = makeNode("div"); workspace.className = "workspace";
  const conversation = makeNode("main"); conversation.className = "conversation";
  const header = makeNode("header"); header.className = "conversation-header";
  const trigger = makeNode("button"); trigger.id = "open-session-tools";
  trigger.getBoundingClientRect = () => ({ left: 340, top: 10, right: 372, bottom: 42, width: 32, height: 32 });
  const relatedBack = makeNode("button"); relatedBack.id = "related-session-back";
  const messages = makeNode("div"); messages.id = "messages";
  header.append(trigger, relatedBack);
  conversation.append(header, messages);
  const toolsScreen = makeNode("section"); toolsScreen.className = "session-tools-screen"; toolsScreen.hidden = true;
  const toolsBack = makeNode("button"); toolsBack.className = "session-tools-back";
  toolsScreen.append(toolsBack);
  workspace.append(conversation, toolsScreen);
  body.append(workspace);

  const fireWindow = (type, event) => {
    for (const fn of windowListeners.get(type) || []) fn({
      type, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...event
    });
  };
  const context = rawVm.createContext({
    Date,
    document: {
      createElement: makeNode, body, hidden: false, activeElement: null,
      addEventListener() {}, removeEventListener() {},
      querySelectorAll: selector => toolScreenOpen && selector.includes(".session-tools-screen") ? [toolsScreen] : [],
      querySelector: () => null,
    },
    window: {
      innerWidth: 390, innerHeight: 844,
      addEventListener: (k, fn) => { if (!windowListeners.has(k)) windowListeners.set(k, []); windowListeners.get(k).push(fn); },
      removeEventListener() {}, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    },
    navigator: { platform: "Linux armv8l" },
    matchMedia: query => ({ matches: query.includes("760px") }),
    isAndroidContainer: () => false,
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    menuHorizontalLeft: () => 0, icon: () => makeNode("span"), formatDurationMs: () => "0s",
    normalizeSessionStatus: () => null, sessionStatusPresentation: () => ({ state: "idle", label: "" }),
    backgroundTaskCount: () => null, normalizeBackgroundTasks: () => [], updateSessionMenuAria() {},
  });
  rawVm.runInContext(sessionMenuSource.replace(/^import[\s\S]*?;\s*$/gm, "").replace(/^export /gm, ""), context);
  const menuApi = context.mountSessionMenu({
    trigger,
    getContext: () => ({
      deviceId: "dev", cacheScope: "scope", threadId: "main-thread", connected: true,
      subagentsEnabled: true, sideThreadsEnabled: true, sideThreadView: relatedView,
    }),
    load: async () => ({
      ok: true, threadId: "main-thread", subagents: [], completedSubagents: [], completedSubagentCount: 0,
      sideThreads: [{ id: "side-1", title: "侧边 1" }],
    }),
    openChanges: () => {
      changesOpened++;
      menuApi.close(); // 模拟 sessionTools beforeOpen 普通关闭入口
      toolScreenOpen = true; toolsScreen.hidden = false; conversation.inert = true;
    },
    openFiles() {}, openBrowser() {},
    openSideThread: () => {
      sideOpened++;
      relatedView = true;
      menuApi.setCovered(true);
    },
  });

  // 1) 打开菜单 → 点菜单中“变更”进入子页 → 在子页点“返回” → 返回主会话后菜单仍保持展开。
  await menuApi.open();
  assert.equal(menuApi.isOpen(), true);
  const menuNode = body.children.find(n => n.className === "session-related-menu-layer").children[0];
  const changesButton = menuNode.children[0].children[0];
  fireWindow("pointerdown", { target: changesButton, pointerId: 1, button: 0, clientX: 200, clientY: 120 });
  fireWindow("pointerup", { target: changesButton, pointerId: 1, button: 0, clientX: 200, clientY: 120 });
  fireWindow("click", { target: changesButton });
  changesButton.dispatch("click");
  assert.equal(changesOpened, 1);
  assert.equal(menuApi.isOpen(), true, "从菜单进入变更子页后菜单仍应保持展开");
  // 点击变更子页的“返回”按钮退回主会话
  fireWindow("pointerdown", { target: toolsBack, pointerId: 2, button: 0, clientX: 350, clientY: 20 });
  fireWindow("pointerup", { target: toolsBack, pointerId: 2, button: 0, clientX: 350, clientY: 20 });
  fireWindow("click", { target: toolsBack });
  toolScreenOpen = false; toolsScreen.hidden = true; conversation.inert = false;
  assert.equal(menuApi.isOpen(), true, "从变更子页返回主会话后原有菜单必须保持展开");

  // 2) 从菜单进入侧边会话关联整页 → 在关联整页点正文和“返回” → 返回主会话后菜单仍保持展开。
  const sideButton = menuNode.children.at(-1).children.at(-1);
  fireWindow("pointerdown", { target: sideButton, pointerId: 3, button: 0, clientX: 200, clientY: 220 });
  fireWindow("pointerup", { target: sideButton, pointerId: 3, button: 0, clientX: 200, clientY: 220 });
  fireWindow("click", { target: sideButton });
  sideButton.dispatch("click");
  assert.equal(sideOpened, 1);
  assert.equal(menuApi.isOpen(), true);
  // 关联整页内点正文与返回按钮（节点位于 .conversation 内，但菜单被覆盖）
  for (const target of [messages, relatedBack]) {
    fireWindow("pointerdown", { target, pointerId: 4, button: 0, clientX: 120, clientY: 300 });
    fireWindow("pointerup", { target, pointerId: 4, button: 0, clientX: 120, clientY: 300 });
    fireWindow("click", { target });
  }
  relatedView = false;
  menuApi.setCovered(false);
  assert.equal(menuApi.isOpen(), true, "从关联会话整页返回主会话后原菜单必须继续保持展开");

  // 3) 回到主会话后点击主会话区域菜单外空白 → 关闭会话菜单。
  fireWindow("pointerdown", { target: messages, pointerId: 5, button: 0, clientX: 80, clientY: 400 });
  fireWindow("pointerup", { target: messages, pointerId: 5, button: 0, clientX: 80, clientY: 400 });
  fireWindow("click", { target: messages });
  assert.equal(menuApi.isOpen(), false, "回到主会话后点击主会话区域菜单以外位置应关闭会话菜单");

  // 4) 再次点击图标重新打开，再点击图标正常关闭（不得出现先关后开）。
  await menuApi.open();
  assert.equal(menuApi.isOpen(), true);
  fireWindow("pointerdown", { target: trigger, pointerId: 6, button: 0, clientX: 355, clientY: 24 });
  fireWindow("pointerup", { target: trigger, pointerId: 6, button: 0, clientX: 355, clientY: 24 });
  fireWindow("click", { target: trigger });
  assert.equal(menuApi.isOpen(), true, "外点监听不得抢先关闭 trigger 点击");
  trigger.dispatch("click");
  assert.equal(menuApi.isOpen(), false, "点击 trigger 应正常切换关闭菜单");
  menuApi.dispose();
});


test("Open in 前端接受独立服务的全部目标，统一实例入口按 WSL/本机归属严格隔离", async () => {
  const server = await readFile(new URL("../../crates/elves-harness/src/open_in.rs", import.meta.url), "utf8");
  const table = server.slice(server.indexOf("const TARGET_SPECS:"), server.indexOf("\n];", server.indexOf("const TARGET_SPECS:")));
  const targets = [...table.matchAll(/id:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)]
    .map(([, target, label]) => ({ target, label, available: true }));
  assert.ok(targets.length >= 14);
  const context = rawVm.createContext({ input: { ok: true, root: "E:\\项目", targets } });
  rawVm.runInContext(
    workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
      workspaceOpenInSource.indexOf("const applicationPaths ="))
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function normalizeTargets("),
        workspaceOpenInSource.indexOf("function preferenceKey(")), context);
  const commonIds = targets
    .map(t => t.target)
    .filter(id => !["wsl", "codexCli", "claudeCli", "antigravityCli"].includes(id));

  // WSL 实例同时接受纯 WSL 入口与对应实例 CLI 入口（不接受其他实例 CLI 入口）
  for (const cliTarget of ["claudeCli", "antigravityCli"]) {
    const wslAccepted = Array.from(context.normalizeTargets(context.input, { wslInstance: true, cliTarget }).targets, t => t.target);
    assert.deepEqual(wslAccepted, [...commonIds, "wsl", cliTarget], `WSL ${cliTarget} 应同时开放 wsl 与 ${cliTarget}`);
  }

  // 本机三类实例各自仅接受对应 CLI 项，且拒绝 wsl 与其他实例 CLI 项
  for (const cliTarget of ["codexCli", "claudeCli", "antigravityCli"]) {
    const accepted = Array.from(context.normalizeTargets(context.input, { wslInstance: false, cliTarget }).targets, t => t.target);
    assert.deepEqual(accepted, [...commonIds, cliTarget], `本机 ${cliTarget} 只能接收对应 CLI 项`);
  }

  context.input.targets = [...targets, { target: "defaultApp", label: "Default app", available: true }];
  assert.equal(context.normalizeTargets(context.input, { wslInstance: true, cliTarget: "claudeCli" }).targets
    .some(target => target.target === "defaultApp"), false, "工作区和会话行不得接收正文专属项");
  assert.equal(context.normalizeTargets(context.input, { wslInstance: false, cliTarget: "codexCli" }).targets
    .some(target => target.target === "wsl"), false, "本机实例不能被旧后台的 WSL 项误启用");
});


test("Open in 所有程序优先使用原生 PNG，无图标时保留对应备用标识", () => {
  const element = (tag, className = "", text = "") => ({
    tag, className, textContent: text, children: [], attributes: {}, events: {},
    setAttribute(name, value) { this.attributes[name] = String(value); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, callback) { this.events[name] = callback; },
  });
  const context = rawVm.createContext({ element, icon: name => element("span", `ui-icon ${name}`) });
  rawVm.runInContext(workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
    workspaceOpenInSource.indexOf("const applicationPaths ="))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationPaths ="),
      workspaceOpenInSource.indexOf("export function clientOpenInContext("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function applicationIcon("),
      workspaceOpenInSource.indexOf("function preferenceKey(")), context);
  const icon = "data:image/png;base64,iVBORw0KGgo=";
  const result = context.normalizeTargets({ ok: true, root: "E:\\项目", targets: [
    { target: "gitBash", label: "Git Bash", available: true, icon },
    { target: "wsl", label: "WSL", available: true, icon },
    { target: "vscode", label: "VS Code", available: true, icon: "https://example.com/icon.png" },
  ] }, { wslInstance: true, cliTarget: "claudeCli" });
  assert.equal(result.targets[0].icon, icon);
  assert.equal(result.targets[1].icon, icon);
  assert.equal(result.targets[2].icon, undefined, "非 PNG 数据不能进入图片地址");
  for (const target of ["vscode", "visualStudio", "sublimeText", "intellij", "rider", "fileManager",
    "githubDesktop", "cmder", "powershell", "defaultApp"]) {
    const img = context.applicationIcon({ target, icon }).children[0];
    assert.equal(img.src, icon, target);
    assert.equal(img.tag, "img", target);
  }
  const sublime = context.applicationIcon({ target: "sublimeText", icon });
  sublime.children[0].events.error();
  assert.equal(sublime.textContent, "S");
  const fileContext = { path: "file.md" };
  const defaultRow = { target: "defaultApp", label: "Default app", available: true, icon };
  const defaults = context.normalizeTargets({ ok: true, root: "E:\\项目", path: fileContext.path,
    targets: [defaultRow] }, fileContext);
  assert.equal(context.applicationIcon(defaults.targets[0]).children[0].src, icon);
  assert.equal(context.applicationIcon({ target: "sublimeText", icon: "file:///icon.png" }).textContent, "S");

  // Git Bash 使用安装程序图标，加载失败回退终端图标
  const gitNode = context.applicationIcon(result.targets[0]), gitImg = gitNode.children[0];
  assert.equal(gitImg.tag, "img");
  assert.equal(gitImg.src, icon);
  gitImg.events.error();
  assert.equal(gitNode.children.at(-1).className, "ui-icon terminal", "Git Bash 图片失败保留原终端图标");

  // 纯 WSL 系统入口优先使用 wsl.exe 原生企鹅 PNG，加载失败回退矢量企鹅图标
  const wslNode = context.applicationIcon(result.targets[1]), wslImg = wslNode.children[0];
  assert.equal(wslImg.tag, "img");
  assert.equal(wslImg.src, icon);
  wslImg.events.error();
  assert.equal(wslNode.children.at(-1).className, "ui-icon wsl", "WSL 图片失败回退企鹅图标");
  assert.equal(context.applicationIcon({ target: "wsl" }).children[0].className, "ui-icon wsl");

  // 只有本机可提取的 CLI 报原生图标；原图缺失或加载失败时才使用对应实例标识。
  for (const [targetId, brand] of [["codexCli", "codex"], ["claudeCli", "claude"], ["antigravityCli", "antigravity"]]) {
    const cliNode = context.applicationIcon({ target: targetId, icon });
    assert.equal(cliNode.children[0].src, icon);
    cliNode.children[0].events.error();
    assert.equal(cliNode.children[0].className, `ui-icon ${brand}`);
    assert.equal(context.applicationIcon({ target: targetId }).children[0].className, `ui-icon ${brand}`);
  }
});


test("仅实例 CLI 会话项接收服务端会话占用状态，纯 WSL 系统入口与普通编辑器不带该字段", () => {
  const context = rawVm.createContext({ input: {} });
  rawVm.runInContext(
    workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
      workspaceOpenInSource.indexOf("const applicationPaths ="))
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function normalizeTargets("),
        workspaceOpenInSource.indexOf("function preferenceKey(")), context);
  const read = (ctx, targets) => context.normalizeTargets({ ok: true, root: "E:\\项目", targets }, ctx).targets;
  for (const occupancy of ["free", "harnessIdle", "harnessBusy", "external"]) {
    assert.equal(read({ wslInstance: false, cliTarget: "codexCli" }, [{ target: "codexCli", label: "Codex CLI", available: true, occupancy }])[0].occupancy, occupancy);
    assert.equal(read({ wslInstance: true, cliTarget: "claudeCli" }, [{ target: "claudeCli", label: "Claude CLI", available: true, occupancy }])[0].occupancy, occupancy);
    assert.equal(read({ wslInstance: true, cliTarget: "antigravityCli" }, [{ target: "antigravityCli", label: "Antigravity CLI", available: true, occupancy }])[0].occupancy, occupancy);
  }
  assert.equal(read({ wslInstance: true, cliTarget: "claudeCli" }, [{ target: "claudeCli", label: "Claude CLI", available: true, occupancy: "伪造" }])[0].occupancy, undefined,
    "未知状态不能进入点击逻辑");
  assert.equal(read({ wslInstance: true, cliTarget: "claudeCli" }, [{ target: "wsl", label: "WSL", available: true, occupancy: "external" }])[0].occupancy,
    undefined, "纯 WSL 系统入口不参与 CLI 会话占用锁定");
  assert.equal(read({ wslInstance: true, cliTarget: "claudeCli" }, [{ target: "vscode", label: "VS Code", available: true, occupancy: "external" }])[0].occupancy,
    undefined, "普通编辑器不带会话占用状态");
});


test("在实例 CLI 打开：别的应用持有直接提示，Elves 空闲持有先确认再关闭，执行中不能关闭；纯 WSL 入口直接打开", async () => {
  const calls = [], notices = [], confirms = [], reloads = [], timers = [];
  let answer = true;
  const context = rawVm.createContext({
    notice: (message, error) => notices.push([message, !!error]),
    confirmAction: async (...args) => { confirms.push(args); return answer; },
    api: async (path, body, requestId) => {
      calls.push({ path, body, requestId });
      return { state: "completed", result: { target: body.target, root: "E:\\项目", foreground: true } };
    },
    validateRemoteReceipt: response => response,
    randomId: () => "request-1",
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {} },
    reloadThread: async () => { reloads.push(selectedId); },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout() {}, AbortController, Error, Number, JSON, Set, Promise,
    pageLeaving: false, selectedId: "thread-1"
  });
  const selectedId = "thread-1";
  wiredVm.runInContext(
    workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function preferenceKey("),
      workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn("))
      + "\nglobalThis.perform = performWorkspaceOpenIn;", context);
  const scope = "scope", target = occupancy => ({ target: "claudeCli", label: "Claude CLI", ...(occupancy ? { occupancy } : {}) });
  const open = (chosen, extra = {}) => context.perform(
    { scope, threadId: "thread-1", key: "k", ...extra }, chosen, () => true);

  assert.equal(await open(target("external")), null);
  assert.match(notices.at(-1)[0], /已在另一个应用中打开/);
  assert.equal(notices.at(-1)[1], true);
  assert.equal(await open(target("harnessBusy")), null);
  assert.match(notices.at(-1)[0], /无法关闭占用/);
  assert.equal(calls.length, 0, "被其他应用持有或正在执行时不向服务端发起打开请求");
  assert.equal(confirms.length, 0, "这两种情况不弹确认框");

  answer = false;
  assert.equal(await open(target("harnessIdle")), null);
  assert.equal(confirms.length, 1);
  assert.equal(confirms[0][0], "在 Claude CLI 中打开");
  assert.match(confirms[0][1], /关闭 Elves 对它的占用/);
  assert.equal(confirms[0][2], "关闭占用并打开");
  assert.equal(calls.length, 0, "取消后不关闭占用，也不打开终端");

  answer = true;
  const opened = await open(target("harnessIdle"));
  assert.equal(opened.target, "claudeCli");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.releaseHarness, true, "只有用户确认后才请求服务端关闭 Elves 的占用");
  assert.equal(calls[0].body.target, "claudeCli");
  const rechecks = timers.filter(timer => timer.delay !== 45000);
  assert.deepEqual(rechecks.map(timer => timer.delay), [2500, 7000], "打开后稍后重新读取会话，及时显示占用提示");
  for (const timer of rechecks) timer.callback();
  await Promise.resolve();
  assert.deepEqual(reloads, ["thread-1", "thread-1"]);

  // 纯 WSL 系统入口不弹窗、不拦截、不带 releaseHarness
  const confirmsBeforeWsl = confirms.length;
  const wslOpened = await open({ target: "wsl", label: "WSL" });
  assert.equal(wslOpened.target, "wsl");
  assert.equal(calls.at(-1).body.releaseHarness, undefined);
  assert.equal(confirms.length, confirmsBeforeWsl);

  const before = confirms.length;
  await open(target("free"));
  await open(target(null));
  await open({ target: "vscode", label: "VS Code" });
  assert.equal(confirms.length, before, "没有占用或其他应用不弹确认框");
  assert.ok(calls.slice(1).every(call => call.body.releaseHarness === undefined), "无占用时不请求关闭");
});


test("远程 PC、手机、PWA 和 Android 移除宿主机应用入口，伪造原生桥或缺少本机身份也不开放", () => {
  for (const fixture of [
    { label: "PC 网页", width: 1440 },
    { label: "手机网页", width: 390 },
    { label: "PWA", width: 390, standalone: true },
    { label: "Android", width: 390, android: true },
    { label: "伪造原生客户端", width: 1440, native: true },
    { label: "缺少本机身份", width: 1440, native: true, transport: null },
    { label: "本机缺少能力", width: 1440, native: true, transport: "desktop", capability: false },
  ]) {
    const opened = [], copied = [], browsers = [], requests = [];
    const item = { id: "main", cwd: "E:/repo", instanceId: "codex:local" };
    const context = rawVm.createContext({ nativeConnectionVersion: 1, pageLeaving: false, creating: false,
      selectedId: item.id, thread: item, sidebar: { recent: [item] },
      session: { transport: fixture.transport === null ? undefined : fixture.transport || "remote",
        device: { id: "device" }, capabilities: { workspaceOpenIn: fixture.capability !== false } },
      window: fixture.native ? { __TAURI__: { core: { invoke() { requests.push("native"); } } } } : {},
      innerWidth: fixture.width, navigator: { standalone: fixture.standalone },
      isAndroidContainer: () => fixture.android, relatedSessionView: null, workspaceSidePanel: false,
      threadReadOnlyApartFromOwnership: () => false, privateInputScope: value => value?.device.id,
      currentFileBrowserThreadId: () => item.id, localFileReference,
      copyText: path => copied.push(path), openLocalFileInBrowser: path => browsers.push(path),
      api: (...args) => { requests.push(args); } });
    wiredVm.runInContext(
      workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function workspaceOpenInAvailable("),
        workspaceOpenInSource.indexOf("export function applicationIcon(")).replace(/^export /gm, "")
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
        .replace(/^export /gm, "")
      + sourceSection("function localFileMenuOwner(")
      + sourceSection("function threadMenuOptions(", "function syncClientUnreadBadge("), context);
    assert.equal(context.clientOpenInContext(), null, fixture.label);
    const openIn = context.threadOpenInMenu(item);
    assert.equal(openIn, null, fixture.label);
    assert.equal(context.fileOpenInMenu("src/app.ts", { getItem: () => item }), null, fixture.label);
    const projectExplorer = context.projectOpenInExplorer({ id: "project-1", cwd: "E:/repo" });
    assert.equal(projectExplorer, null, fixture.label);
    assert.deepEqual(Array.from(context.projectMenuOptions({ id: "project-1", cwd: "E:/repo" }, { openInExplorer: projectExplorer }), option => option.value),
      ["newChat", "pin"], fixture.label);
    assert.deepEqual(Array.from(context.threadMenuOptions(item, { openIn }), option => option.value),
      ["rename", "pin", "copy", "deleteThread"], fixture.label);
    const actions = context.localFileReferenceActions({ openFile: (...args) => opened.push(args) });
    const files = actions.getMenuOptions("src/app.ts", 12);
    assert.deepEqual(Array.from(files, option => option.value),
      ["openFile", "copyPath", "copyRelativePath"], fixture.label);
    files.forEach(option => option.action());
    const htmlFiles = actions.getMenuOptions("docs/index.html", null);
    assert.deepEqual(Array.from(htmlFiles, option => option.value),
      ["openFile", "openBrowser", "copyPath", "copyRelativePath"], fixture.label);
    htmlFiles.find(option => option.value === "openBrowser").action();
    assert.deepEqual(opened, [["E:/repo/src/app.ts", 12]], fixture.label);
    assert.deepEqual(browsers, ["E:/repo/docs/index.html"], fixture.label);
    assert.deepEqual(copied, ["E:/repo/src/app.ts", "src/app.ts"], fixture.label);
    assert.equal(requests.length, 0, fixture.label);
  }
});


test("项目右键菜单在本机桌面端提供“在资源管理器中打开”，仅传 projectId 且不覆盖首选应用", async () => {
  const requests = [], notices = [], sessionDisk = new Map(), localDisk = new Map([
    ['elves-open-in-v1:["device-a","E:\\\\repo"]', "vscode"]
  ]);
  const project = { id: "project-1", name: "cpa-apikey-manager", cwd: "E:\\repo", pinned: false, threads: [] };
  const makeNode = (tag, className = "") => ({
    tag, className, children: [], attributes: {}, innerHTML: "", textContent: "",
    setAttribute(k, v) { this.attributes[k] = v; },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    addEventListener() {},
  });
  const context = rawVm.createContext({
    nativeConnectionVersion: 1, pageLeaving: false, creating: false, selectedId: null, thread: null,
    sidebar: { projects: [project], recent: [], pinnedThreads: [] },
    session: { transport: "desktop", readOnly: false, device: { id: "device-a" },
      capabilities: { workspaceOpenIn: true }, openInExplorerIcon: "data:image/png;base64,iVBORw0KGgo=" },
    privateInputScope: value => value?.device?.id || null,
    randomId: () => "req-project-explorer-1",
    validateRemoteReceipt: (response, requestId) => ({ state: "completed", requestId, result: response }),
    sessionStorage: { getItem: k => sessionDisk.get(k) ?? null, setItem: (k, v) => sessionDisk.set(k, v), removeItem: k => sessionDisk.delete(k) },
    localStorage: { getItem: k => localDisk.get(k) ?? null, setItem: (k, v) => localDisk.set(k, v) },
    element: makeNode, icon: name => makeNode("span", `ui-icon ${name}`),
    notice: (message, error) => notices.push({ message, error }),
    setTimeout() { return 1; }, clearTimeout() {}, AbortController,
    api: async (path, payload, requestId) => {
      requests.push({ path, payload, requestId });
      return { ok: true, target: payload.target, root: "E:\\repo", foreground: true };
    },
  });
  rawVm.runInContext(
    workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
      workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn(")).replace(/^export /gm, "")
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext(")).replace(/^export /gm, "")
    + sourceSection("function threadMenuOptions(", "function syncClientUnreadBadge("), context);
  const explorer = context.projectOpenInExplorer(project);
  assert.ok(explorer && explorer.disabled === false);
  const options = context.projectMenuOptions(project, { openInExplorer: explorer, startChat() {}, togglePinned() {} });
  assert.deepEqual(Array.from(options, option => [option.value, option.label]), [
    ["newChat", "在此项目新建会话"],
    ["pin", "置顶项目"],
    ["openInExplorer", "在资源管理器中打开"],
  ]);
  const renderedIcon = options[2].renderIcon();
  assert.equal(renderedIcon.children[0].src, context.session.openInExplorerIcon, "无需先展开顶部菜单即可显示 Explorer 原图");
  await explorer.open();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, "/api/workspace/open-in");
  assert.deepEqual(JSON.parse(JSON.stringify(requests[0].payload)), { projectId: "project-1", target: "fileManager" });
  assert.equal(requests[0].requestId, "req-project-explorer-1");
  assert.equal(localDisk.get('elves-open-in-v1:["device-a","E:\\\\repo"]'), "vscode",
    "项目右键打开资源管理器不得改写顶部 Open in 记住的首选 IDE");
  assert.equal(notices.length, 0);

  // 缺少 cwd 时保持禁用；项目移除后旧点击不再派发。
  const noCwd = context.projectOpenInExplorer({ id: "project-empty", name: "empty", cwd: "" });
  assert.equal(noCwd.disabled, true);
  context.sidebar.projects = [];
  await explorer.open();
  assert.equal(requests.length, 1, "项目消失后不得继续派发旧操作");

  // 侧栏项目行必须绑定右键/长按菜单并同时传入项目菜单选项。
  const listSource = await readFile(new URL("../../assets/harness/features/sidebar/list.js", import.meta.url), "utf8");
  assert.match(listSource, /bindSidebarRowMenu\(header,\s*projectMenu\)/);
  const actionsSource = await readFile(new URL("../../assets/harness/features/sidebar/actions.js", import.meta.url), "utf8");
  assert.match(actionsSource, /\.closest\("\.thread-row,\.project-header"\)/);
});


test("Open in 按执行实例显示 WSL，Windows 挂载目录保留 WSL 身份且更换用户使旧请求失效", () => {
  const context = rawVm.createContext({
    window: { __TAURI__: { core: { invoke() {} } } }, pageLeaving: false, creating: false,
    selectedId: "main", nativeConnectionVersion: 1, session: { transport: "desktop", capabilities: { workspaceOpenIn: true } },
    thread: { id: "main", instanceId: "claude:wsl:fixture", wslDistribution: "claude-test",
      wslUser: "junes", cwd: "E:\\code" },
    threadReadOnlyApartFromOwnership: () => false, relatedSessionView: null, workspaceSidePanel: false,
    privateInputScope: () => "scope",
  });
  wiredVm.runInContext(workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function workspaceOpenInAvailable("),
    workspaceOpenInSource.indexOf("export function applicationIcon(")).replace(/^export /gm, ""), context);
  const first = context.clientOpenInContext();
  assert.equal(first.wslInstance, true);
  context.thread.wslUser = "other";
  assert.notEqual(context.clientOpenInContext().key, first.key);
  context.thread.instanceId = "codex:local";
  context.thread.cwd = "\\\\wsl.localhost\\claude-test\\home\\junes";
  assert.equal(context.clientOpenInContext().wslInstance, false, "WSL 目录不能让本机实例获得入口");
});


test("Open in 前台未确认时不弹出提示，静默保留成功回执与首选应用且不重复启动", async () => {
  for (const warning of ["已打开，但未能确认窗口已切到前台", ""]) {
    const requests = [], notices = [], selected = [];
    const disk = storage(), preferences = storage();
    disk.removeItem = key => disk.records.delete(key);
    const current = { key: "current", scope: "scope", threadId: "main" };
    const context = rawVm.createContext({
      current: () => current, owns: value => value.key === current.key,
      opening: false, disposed: false, close() {}, syncDisabled() {},
      readTargets: async () => ({ root: "E:\\项目", targets: [{ target: "powershell", label: "PowerShell" }] }),
      api: async (...args) => { requests.push(args); return { state: "completed",
        result: { target: "powershell", root: "E:\\项目", foreground: !warning, ...(warning ? { warning } : {}) } }; },
      validateRemoteReceipt: value => value,
      setPrimary: value => selected.push(value.target), notice: message => notices.push(message),
      sessionStorage: disk, localStorage: preferences, randomId: () => "request-one",
      AbortController, setTimeout: () => 1, clearTimeout() {},
    });
    rawVm.runInContext(
      workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function preferenceKey("),
        workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn("))
        + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("  async function activate("),
          workspaceOpenInSource.indexOf("  function updateContext(")), context);
    await context.activate();
    assert.equal(requests.length, 1);
    assert.deepEqual(selected, ["powershell"]);
    assert.equal(disk.records.size, 0, "已完成的请求不能保留成待重试");
    assert.deepEqual([...preferences.records.values()], ["powershell"]);
    assert.deepEqual(notices, [], "启动成功但前台未确认（含兼容旧服务端 warning）时不得弹出提示");
    assert.equal(context.opening, false);
  }
});


test("会话右键打开方式按该行读取并启动，切换当前聊天不借用其他会话", async () => {
  const requests = [], copied = storage(), preferences = storage();
  copied.removeItem = key => copied.records.delete(key);
  const item = { id: "right-clicked", instanceId: "claude:wsl:fixture",
    wslDistribution: "claude-us", wslUser: "junes", cwd: "E:\\项目" };
  const context = rawVm.createContext({ nativeConnectionVersion: 1, pageLeaving: false,
    selectedId: "another-session", sidebar: { recent: [item] },
    session: { transport: "desktop", device: { id: "device", createdAtMs: 1 }, capabilities: { workspaceOpenIn: true } },
    privateInputScope: value => JSON.stringify(value.device), threadReadOnlyApartFromOwnership: () => false,
    sessionStorage: copied, localStorage: preferences, randomId: () => "fixture-request",
    AbortController, setTimeout, clearTimeout, notice() {},
    api: async (path, payload, idempotency) => {
      requests.push({ path, payload: JSON.parse(JSON.stringify(payload)), idempotency });
      return path.endsWith("targets") ? { ok: true, root: item.cwd, targets: [
        { target: "powershell", label: "PowerShell", available: true },
        { target: "wsl", label: "WSL", available: true }
      ] } : { state: "completed", result: { target: payload.target, root: item.cwd } };
    }, validateRemoteReceipt: value => value });
  rawVm.runInContext(
    workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
      workspaceOpenInSource.indexOf("const applicationPaths ="))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function normalizeTargets("),
      workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function workspaceOpenInAvailable("),
      workspaceOpenInSource.indexOf("export function clientOpenInContext("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
      .replace(/^export /gm, ""), context);
  const menu = context.threadOpenInMenu(item);
  const targets = await menu.submenu({ signal: new AbortController().signal });
  assert.deepEqual(Array.from(targets, target => target.value), ["powershell", "wsl"]);
  await targets[0].action();
  assert.equal(requests.length, 3, "展开、点击前复核和原生启动分别只请求一次");
  assert.ok(requests.every(request => request.payload.threadId === item.id));
  assert.equal(requests[2].payload.target, "powershell");
  assert.equal(requests[2].idempotency, "fixture-request");
  assert.equal(context.selectedId, "another-session");
  assert.equal(copied.records.size, 0, "成功后清除待确认请求");
});


test("会话右键打开方式在异步准备后复核授权、入口身份、能力和删除状态，不派发过期点击", async () => {
  for (const change of ["authorization", "transport", "capability", "deletion", "instance"]) {
    const item = { id: "right-clicked", cwd: "E:\\项目", instanceId: "codex:local" };
    let available = true, writes = 0;
    const context = rawVm.createContext({ nativeConnectionVersion: 1, pageLeaving: false,
      sidebar: { recent: [item] }, session: { transport: "desktop", device: { id: "device" }, capabilities: { workspaceOpenIn: true } },
      privateInputScope: value => value.device.id, threadReadOnlyApartFromOwnership: () => false,
      notice() {}, performWorkspaceOpenIn: async () => { ++writes; },
      api: async () => ({ ok: true, root: item.cwd, targets: [
        { target: "powershell", label: "PowerShell", available: true }
      ] }) });
    rawVm.runInContext(
      workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
        workspaceOpenInSource.indexOf("const applicationPaths ="))
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function normalizeTargets("),
        workspaceOpenInSource.indexOf("function preferenceKey("))
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function workspaceOpenInAvailable("),
        workspaceOpenInSource.indexOf("export function clientOpenInContext("))
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
        .replace(/^export /gm, ""), context);
    const targets = await context.threadOpenInMenu(item, { isAvailable: () => available }).submenu({});
    context.api = async () => {
      if (change === "authorization") context.session.device.id = "other-device";
      else if (change === "transport") context.session.transport = "remote";
      else if (change === "capability") context.session.capabilities.workspaceOpenIn = false;
      else if (change === "deletion") available = false;
      else item.instanceId = "claude:wsl:other";
      return { ok: true, root: item.cwd, targets: [
        { target: "powershell", label: "PowerShell", available: true }
      ] };
    };
    await targets[0].action();
    assert.equal(writes, 0, change);
  }
});


test("正文文件打开方式在 VS Code 后显示 Default app，携带所点路径且不改写首选程序", async () => {
  const requests = [], disk = storage(), preferences = storage();
  disk.removeItem = key => disk.records.delete(key);
  preferences.setItem("existing-workspace-preference", "vscode");
  const item = { id: "main", cwd: "E:\\repo\\packages\\client", instanceId: "codex:local" };
  const context = rawVm.createContext({ nativeConnectionVersion: 1, pageLeaving: false,
    session: { transport: "desktop", device: { id: "device" }, capabilities: { workspaceOpenIn: true } },
    privateInputScope: value => value.device.id, threadReadOnlyApartFromOwnership: () => false,
    element: (_tag, className) => ({ className, setAttribute() {} }),
    AbortController, setTimeout, clearTimeout, notice() {}, sessionStorage: disk, localStorage: preferences,
    randomId: () => "file-request", validateRemoteReceipt: value => value,
    api: async (path, payload, requestId) => {
      requests.push({ path, payload: JSON.parse(JSON.stringify(payload)), requestId });
      return path.endsWith("targets") ? { ok: true, root: item.cwd, path: payload.path, targets: [
        { target: "vscode", label: "VS Code", available: true },
        { target: "defaultApp", label: "Default app", available: true },
        { target: "fileManager", label: "File Explorer", available: true }
      ] } : { state: "completed", result: { target: payload.target, root: item.cwd, path: payload.path } };
    } });
  rawVm.runInContext(workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
    workspaceOpenInSource.indexOf("export function clientOpenInContext("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function applicationIcon("),
      workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
      .replace(/^export /gm, ""), context);
  const menu = context.fileOpenInMenu("src/app.ts", { getItem: () => item });
  const targets = await menu.submenu({});
  assert.deepEqual(Array.from(targets, target => target.value), ["vscode", "defaultApp", "fileManager"]);
  assert.equal(targets[1].label, "Default app");
  assert.match(targets[1].renderIcon().innerHTML, /<rect[^>]+rx="5"/);
  await targets[1].action();
  assert.equal(requests.length, 3);
  assert.ok(requests.every(request => request.payload.threadId === item.id && request.payload.path === "src/app.ts"));
  assert.equal(requests[2].payload.target, "defaultApp");
  assert.equal(preferences.records.size, 1); assert.equal(disk.records.size, 0);
  context.api = async () => ({ ok: true, root: item.cwd, path: "other/file.ts", targets: [] });
  await assert.rejects(menu.submenu({}), /所选文件不一致/);
});


test("正文不同文件的打开回执分别保留，结果未知不自动重发或打开工作区兜底", async () => {
  const disk = storage(), writes = [], notices = [];
  disk.removeItem = key => disk.records.delete(key);
  const item = { id: "main", cwd: "E:\\repo", instanceId: "codex:local" };
  let sequence = 0;
  const context = rawVm.createContext({ nativeConnectionVersion: 1, pageLeaving: false,
    session: { transport: "desktop", device: { id: "device" }, capabilities: { workspaceOpenIn: true } },
    privateInputScope: value => value.device.id, threadReadOnlyApartFromOwnership: () => false,
    AbortController, setTimeout, clearTimeout, notice: value => notices.push(value), sessionStorage: disk,
    localStorage: storage(), randomId: () => `file-request-${++sequence}`, validateRemoteReceipt: value => value,
    api: async (path, payload, requestId) => {
      if (path.endsWith("targets")) return { ok: true, root: item.cwd, path: payload.path,
        targets: [{ target: "fileManager", label: "File Explorer", available: true }] };
      writes.push([payload.path, requestId]); return { state: "accepted" };
    } });
  rawVm.runInContext(workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("const applicationIds ="),
    workspaceOpenInSource.indexOf("const applicationPaths ="))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function normalizeTargets("),
      workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function workspaceOpenInAvailable("),
      workspaceOpenInSource.indexOf("export function clientOpenInContext("))
    + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("function sidebarOpenInContext("))
      .replace(/^export /gm, ""), context);
  for (const path of ["src/first.ts", "./README.md"])
    await context.fileOpenInMenu(path, { getItem: () => item }).openTarget({ target: "fileManager" });
  assert.deepEqual(writes, [["src/first.ts", "file-request-1"], ["./README.md", "file-request-2"]]);
  assert.equal(disk.records.size, 2);
  assert.ok(notices.every(value => value.includes("未能确认应用启动结果")));
});


function workspaceOpenInPositionHarness() {
  let anchor = { left: 577, top: 20, width: 46, height: 28 };
  const rectangle = box => ({ ...box, right: box.left + box.width, bottom: box.top + box.height });
  const control = className => ({ isConnected: true, hidden: false, disabled: false,
    setAttribute() {}, append() {}, closest: () => null,
    getBoundingClientRect: () => rectangle(className === "workspace-open-in-arrow"
      ? { left: anchor.left + 31, top: anchor.top + 1, width: 14, height: 26 } : anchor),
  });
  const context = rawVm.createContext({
    element: (_tag, className) => control(className),
    button: (_text, _label, _action, className) => control(className), icon: () => ({}),
    window: { innerWidth: 1200, innerHeight: 800 }, menuHorizontalLeft,
    current: () => ({}), close() { context.activePopup = null; },
    closePopup() { context.activePopup = null; },
  });
  const mountStart = workspaceOpenInSource.indexOf("export function mountWorkspaceOpenIn(");
  const mountEnd = workspaceOpenInSource.indexOf("\n  let contextKey", mountStart);
  rawVm.runInContext(
    workspaceOpenInSource.slice(mountStart, mountEnd).replace(/^export /, "")
      + "\n  return { group, arrow };\n}\n"
      + workspaceOpenInSource.slice(workspaceOpenInSource.indexOf("  function fitMenu("),
        workspaceOpenInSource.indexOf("  function menuOptions("))
      + popupSource.slice(popupSource.indexOf("export function fitPopup(")).replace(/^export /, ""), context);
  const controls = context.mountWorkspaceOpenIn({ anchor: { before() {} } });
  context.group = controls.group; context.group.hidden = false;
  context.ownsPopup = () => context.activePopup?.trigger === controls.arrow;
  const popup = { style: {}, dataset: {},
    getBoundingClientRect() { return { width: parseFloat(this.style.width) || 178, height: 100 }; } };
  context.activePopup = { trigger: controls.arrow, node: popup };
  return { context, popup, controls, control, move(box) { anchor = { ...anchor, ...box }; } };
}


test("Open in 固定向左，首次打开、列表刷新与全局重定位沿用同一按钮组锚点", () => {
  const h = workspaceOpenInPositionHarness(), { context, popup } = h;
  for (const [left, expectedLeft] of [[577, 445], [756, 624], [757, 625], [758, 626],
    [1000, 868], [20, 8], [1150, 1014]]) {
    h.move({ left });
    context.fitMenu();
    assert.equal(popup.style.left, `${expectedLeft}px`);
    context.fitPopup(); context.fitPopup();
    assert.equal(popup.style.left, `${expectedLeft}px`, "通用重定位不得改回 65% 分界或改用箭头边缘");
    assert.equal(popup.style.width, "178px");
    assert.equal(popup.style.top, "54px", "保持按钮组下方 6px 间隔");
  }
});


test("Open in 保留偏移视口的 8px 边缘留白、上下避让和失效入口清理", () => {
  const h = workspaceOpenInPositionHarness(), { context, popup } = h;
  context.window.visualViewport = { offsetLeft: 100, offsetTop: 40, width: 700, height: 400 };
  for (const [left, top, expectedLeft, expectedTop] of [
    [531, 50, 399, 84], [532, 50, 400, 84], [104, 50, 108, 84],
    [740, 50, 608, 84], [531, 400, 399, 294],
  ]) {
    h.move({ left, top }); context.fitPopup();
    assert.equal(popup.style.left, `${expectedLeft}px`);
    assert.equal(popup.style.top, `${expectedTop}px`);
    assert.equal(popup.style.width, "178px");
  }
  h.controls.arrow.disabled = true; context.fitPopup();
  assert.equal(context.activePopup, null, "入口失效时仍清理菜单");
});


test("未注册专用定位的普通菜单继续使用 65% 分界和原有垂直间隔", () => {
  const h = workspaceOpenInPositionHarness(), { context, popup } = h;
  context.activePopup.trigger = h.control("ordinary");
  context.activePopup.trigger.popupWidth = 178;
  for (const [left, expectedLeft] of [[577, 577], [756, 756], [757, 625], [758, 626]]) {
    h.move({ left }); context.fitPopup();
    assert.equal(popup.style.left, `${expectedLeft}px`);
    assert.equal(popup.style.top, "52px", "普通菜单继续保持 4px 垂直间隔");
  }
});


test("顶部 Open in 下拉菜单图标走公共 renderIcon 附加 menu-icon 按 1em 缩放，顶部主按钮保留 14px", async () => {
  const sheet = loadHarnessCss();
  assert.doesNotMatch(workspaceOpenInSource, /function decorateMenu\(/, "顶部 Open in 不得绕过公共菜单手工 prepend 图标");
  assert.ok(
    sheet.hasDeclaration(".workspace-open-in-primary > .workspace-open-in-app-icon", "width", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-open-in-primary > .workspace-open-in-app-icon", "height", "14px", { media: null })
      && sheet.hasDeclaration(".workspace-open-in-primary > .workspace-open-in-app-icon", "font-size", "14px", { media: null }),
  );
  assert.ok(
    sheet.hasDeclaration(".workspace-open-in-app-icon", "width", "1em", { media: null })
      && sheet.hasDeclaration(".workspace-open-in-app-icon", "height", "1em", { media: null }),
  );
  assert.equal(
    sheet.getDeclarationEntries(".workspace-open-in-app-icon").some(entry => /\b18px\b/.test(entry.value)),
    false,
  );
  assert.ok(sheet.hasDeclaration(".workspace-open-in-sublimeText", "font-size", "1em", { media: null }));
  assert.equal(
    sheet.getDeclarationEntries(".workspace-open-in-sublimeText").some(entry => /\b19px\b/.test(entry.value)),
    false,
  );

  const makeNode = (tag, className = "", textContent = "") => {
    const classes = new Set(String(className || "").split(/\s+/).filter(Boolean));
    const node = {
      tag, className, textContent, children: [], attrs: {},
      classList: {
        add(...names) { for (const name of names) classes.add(name); node.className = [...classes].join(" "); },
        contains(name) { return classes.has(name); },
      },
      append(...children) { this.children.push(...children); },
      addEventListener() {},
      setAttribute(key, value) { this.attrs[key] = value; },
      removeAttribute(key) { delete this.attrs[key]; },
    };
    return node;
  };
  const element = (tag, className = "", textContent = "") => makeNode(tag, className, textContent);
  const button = (text, label, onclick, className = "") => {
    const node = makeNode("button", className, text);
    node.onclick = onclick;
    node.setAttribute("aria-label", label);
    return node;
  };
  const menuPartsSource = await readFile(new URL("../../assets/harness/ui/menu-parts.js", import.meta.url), "utf8");
  const menuFnStart = workspaceOpenInSource.indexOf("  function menuOptions(");
  const menuFnEnd = workspaceOpenInSource.indexOf("\n  async function showMenu(", menuFnStart);
  const iconPng = "data:image/png;base64,iVBORw0KGgo=";
  const ctx = rawVm.createContext({
    Set, Object, Array, String, Number, Boolean,
    element, button,
    icon: name => makeNode("span", `ui-icon ${name}`),
    session: { transport: "desktop", capabilities: { workspaceOpenIn: true } },
    activate() {},
  });
  rawVm.runInContext(
    menuPartsSource
      .replace(/^import .*$/gm, "")
      .replace(/^export /gm, "")
      + "\n"
      + workspaceOpenInSource.slice(
        workspaceOpenInSource.indexOf("const CLI_ICON_BY_TARGET ="),
        workspaceOpenInSource.indexOf("function normalizeTargets(")
      ).replace(/^export /gm, "")
      + "\n"
      + workspaceOpenInSource.slice(
        workspaceOpenInSource.indexOf("function nativeIconData("),
        workspaceOpenInSource.indexOf("function preferenceKey(")
      )
      + "\n"
      + workspaceOpenInSource.slice(menuFnStart, menuFnEnd),
    ctx
  );
  const options = ctx.menuOptions({ threadId: "t1" }, {
    targets: [
      { target: "vscode", label: "VS Code", icon: iconPng },
      { target: "sublimeText", label: "Sublime Text" },
    ]
  });
  assert.equal(options.length, 2);
  assert.equal(options[0].iconKey, iconPng);
  assert.equal(options[1].iconKey, "");
  assert.equal(typeof options[0].renderIcon, "function");
  const itemNode = ctx.createMenuItem(options[0]);
  const renderedIcon = itemNode.children[0];
  assert.equal(renderedIcon.classList.contains("workspace-open-in-app-icon"), true);
  assert.equal(renderedIcon.classList.contains("menu-icon"), true, "公共 createMenuItem 须自动附加 menu-icon 以命中 1em 规范");
  assert.equal(renderedIcon.children[0]?.src, iconPng);
});


test("会话菜单始终距主会话标题栏和右边缘各 12px，分栏和标题变化无 resize 也更新", () => {
  for (const related of [false, true]) {
    const h = sessionMenuPositionHarness({ related }), { context, frames, writes } = h;
    context.fit(); context.startPositionTracking(); context.startPositionTracking();
    assert.equal(context.menu.style.left, "888px");
    assert.equal(context.menu.style.top, "76px");
    assert.equal(frames.size, 1, "重复启动不能累积跟踪任务");
    const initialWrites = writes.length;
    h.frame();
    assert.equal(writes.length, initialWrites, "布局不变时只读锚点，不反复写样式");
    for (const [left, top] of [[1000, 24], [500, 28], [584, 28], [763, 28], [850, 28], [1138, 20]]) {
      h.move({ left, top }); h.frame();
      assert.equal(context.menu.style.left, "888px", "按钮和标签开关的相对位置不能改变区域内间距");
      assert.equal(context.menu.style.top, "76px");
      assert.equal(frames.size, 1, "没有 resize 或 scroll 事件也持续跟随");
    }
    h.move({ left: 650 });
    for (const [left, width, expectedLeft] of [[280, 440, 408], [0, 720, 408],
      [280, 680, 648], [0, 1200, 888]]) {
      h.moveConversation({ left, width }); h.frame();
      assert.equal(context.menu.style.left, `${expectedLeft}px`, "只改变主会话边界、按钮不动时也必须跟随");
      assert.equal(context.menu.style.top, "76px");
    }
    h.moveHeader({ height: 80 }); h.frame();
    assert.equal(context.menu.style.top, "92px");
    h.moveHeader({ top: 10 }); h.frame();
    assert.equal(context.menu.style.top, "102px", "标题栏移动与高度变化均保持底部 12px");
    context.close(false, true);
    assert.equal(frames.size, 0);
  }
});


test("会话菜单保持 PC 短窗口宽度、手机比例及可视视口边界", () => {
  const desktop = sessionMenuPositionHarness({ height: 500 });
  desktop.context.fit();
  assert.equal(desktop.context.menu.style.width, "300px");
  const phone = sessionMenuPositionHarness({ width: 390, height: 844 });
  phone.context.fit();
  assert.equal(phone.context.menu.style.width, "253.5px");
  assert.equal(phone.context.menu.style.left, "124.5px");
  phone.move({ left: 230 }); phone.context.fit();
  assert.equal(phone.context.menu.style.left, "124.5px", "手机按钮移动不改变距会话右侧 12px 的规则");
  assert.equal(phone.context.menu.style.width, "253.5px", "区域定位不改变手机默认菜单宽度");
  const h = sessionMenuPositionHarness(), { context } = h;
  context.fit(); context.startPositionTracking();
  context.window.visualViewport = { offsetLeft: 100, offsetTop: 40, width: 700, height: 400 };
  h.move({ left: 780, top: 50 }); h.frame();
  assert.equal(context.menu.style.left, "488px", "可见主会话右侧保留 12px");
  assert.equal(context.menu.style.top, "76px");
  assert.equal(context.menu.style.maxHeight, "320px");
  h.move({ left: 538, top: 50 }); h.frame();
  assert.equal(context.menu.style.left, "488px", "带偏移视口仍使用可见主会话边界");
  h.move({ left: 539, top: 50 }); h.frame();
  assert.equal(context.menu.style.left, "488px", "跨过 65% 分界不改变位置");
  h.move({ left: 104, top: 400 }); h.frame();
  assert.equal(context.menu.style.left, "488px");
  assert.equal(context.menu.style.top, "76px", "按钮下移不能覆盖主会话顶部定位");
  h.moveConversation({ left: 650, width: 550 }); h.frame();
  assert.equal(context.menu.style.width, "126px", "区域变窄时缩小菜单，左右各保留 12px");
  assert.equal(context.menu.style.left, "662px");
  h.moveHeader({ height: 430 }); h.frame();
  assert.equal(context.menu.style.top, "442px");
  assert.equal(context.menu.style.maxHeight, "0px", "底边空间不足时不溢出视口");
  context.close(false, true);
});


test("会话菜单挂起、后台和强制关闭会取消跟踪，恢复后重新对齐", () => {
  const h = sessionMenuPositionHarness(), { context, frames } = h;
  context.fit(); context.startPositionTracking();
  context.close();
  assert.equal(frames.size, 1, "PC 普通关闭仍保留菜单及跟踪");
  context.suspend();
  assert.equal(frames.size, 0);
  h.move({ left: 900 }); h.moveConversation({ width: 700 });
  context.resume(); h.frame();
  assert.equal(context.menu.style.left, "668px");
  assert.equal(frames.size, 1);
  h.visibility(true);
  assert.equal(context.opened, true, "PC 菜单在后台保留打开状态");
  assert.equal(frames.size, 0);
  h.move({ left: 800 }); h.moveConversation({ width: 600 });
  h.visibility(false);
  assert.equal(context.menu.style.left, "568px");
  assert.equal(frames.size, 1);
  context.close(false, true);
  assert.equal(frames.size, 0);
  assert.equal(context.layer.hidden, true);
});
