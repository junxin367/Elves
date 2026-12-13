import { isNetworkFailure, measurementsExcludingOrigin, requestReadOverWs, requestRemote } from "./channels.js";
import { bindLocalFileReferences, markdown, releaseMermaidBlocks, renderMermaidBlocks, withStableMessageLayout } from "./markdown.js";
import { safeInlineImageSource } from "./attachments.js";
import { createButton } from "./ui/button.js";
import { createSearchInput } from "./ui/input.js";
import { icon } from "./ui/icons.js";
import { applyWorkspaceFileIcon } from "./ui/file-icons.js";
import { activePopup, cancelPendingPopup, closePopup, pendingPopup } from "./ui/popup.js";
import {
  acquireWorkspaceInertLock,
  cancelMobileScreenExit,
  clearMobileScreenRoutes,
  enterMobileScreen,
  exitMobileScreen,
  hasTopModalOrPopup,
  releaseWorkspaceInertLock,
  restoreMobileScreenFocus,
  stripRelatedReturnToParent,
  trapMobileScreenTabFocus,
} from "./ui/mobile-screen.js";
import { createWorkspaceBranch, setWorkspaceBranch, workspaceBranchLabel } from "./ui/workspace-branch.js";
export { createWorkspaceBranch, setWorkspaceBranch, workspaceBranchLabel };
import {
  validFileWindow,
  renderTextWindow,
  virtualSource,
  validResource,
  mountFileMedia,
  validFormat,
  formatNav,
  mountPicture,
  renderArchive,
  renderUnavailableFile,
} from "./file-preview.js";
import { isHtmlFilePath, mountHtmlPreview } from "./session-tools/html-preview.js";
export { isHtmlFilePath };

const node = (tag, className = "", text = "") => {
  const result = document.createElement(tag);
  result.className = className;
  result.textContent = text;
  return result;
};
const control = (label, action, className = "text-button") => {
  const result = node("button", className, label);
  result.type = "button";
  result.addEventListener("click", action);
  return result;
};
// 用户要求去掉 Windows 长路径前缀；只处理展示文本，读取参数、目录边界和缓存身份仍使用原路径。
export function displayWorkspacePath(value) {
  const path = String(value || "");
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/iu.test(path)) return displayWorkspaceName(`\\\\${path.slice(8)}`);
  return displayWorkspaceName(path.replace(/^(?:\\\\\?\\|\/\/\?\/)/u, ""));
}
export function displayWorkspaceName(value) {
  // 用户要求文件名不显示方框：还原 WSL/DrvFS 的 8 类可打印保留字符（U+F000 + ASCII）。
  // 只处理显示文本，不转换其他私用字符；目录分层、请求、缓存和选中身份始终使用原始路径。
  return String(value || "").replace(/[\uf022\uf02a\uf03a\uf03c\uf03e\uf03f\uf05c\uf07c]/gu, character =>
    String.fromCharCode(character.charCodeAt(0) - 0xf000),
  );
}
export function createWorkspaceRepository(repository) {
  if (
    !repository ||
    typeof repository.name !== "string" ||
    !repository.name ||
    repository.name.length > 16384 ||
    /[\u0000-\u001f\u007f]/u.test(repository.name)
  )
    return null;
  // 用户要求仓库行右侧显示该仓库的真实分支，不能用仓库名或外层项目分支兜底。
  const badge = createWorkspaceBranch(repository.git, "分支不可用");
  badge.classList.add("session-files-repository");
  return badge;
}
export function createWorkspaceLocation(initialPath = "") {
  // 用户要求路径与分支清楚区分：路径和带图标、边框的分支标签使用独立元素，长文本分别省略。
  const element = node("div", "session-tools-heading-location");
  const path = node("span", "session-tools-heading-path");
  const branch = createWorkspaceBranch();
  element.append(path, branch);
  const set = (value, git) => {
    path.textContent = displayWorkspacePath(value);
    path.title = path.textContent;
    setWorkspaceBranch(branch, git);
  };
  set(initialPath);
  return { element, path, branch, set };
}
const parentPath = path => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const fileName = path => path.replaceAll("\\", "/").split("/").at(-1) || "文件";
const revisionValid = value => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
// 用户要求文件与变更预览支持 ICO 图标；允许后端返回的 image/x-icon data URL。
const imageValid = value =>
  typeof value === "string" && /^data:image\/(?:png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,[a-zA-Z0-9+/=]+$/u.test(value);
// 与 document_preview.rs 同步：只接收结构化文字，不把办公文档的 HTML、宏或链接作为可执行内容。
export function validRichFilePreview(value) {
  let characters = 0,
    cells = 0,
    blocks = 0;
  const text = (value, maximum = 1024 * 1024) => {
    if (typeof value !== "string" || value.length > maximum) return false;
    characters += value.length;
    return characters <= 1024 * 1024 + 60 * 1024;
  };
  const rows = values =>
    Array.isArray(values) &&
    values.length <= 1000 &&
    values.every(row => Array.isArray(row) && row.length <= 100 && (cells += row.length) <= 100000 && row.every(value => text(value, 16 * 1024)));
  // 行号递增检查独立于单元格数组，避免将稀疏表格的真实行号误作连续下标。
  const numberedRows = sheet =>
    Array.isArray(sheet.rows) &&
    sheet.rows.length <= 1000 &&
    sheet.rows.every(
      (row, index) =>
        Number.isSafeInteger(row?.number) &&
        row.number > 0 &&
        row.number <= 4294967295 &&
        (!index || row.number > sheet.rows[index - 1].number) &&
        (row.height == null || (Number.isFinite(row.height) && row.height >= 1 && row.height <= 2048)) &&
        Array.isArray(row.cells) &&
        row.cells.length <= sheet.columnCount &&
        (cells += row.cells.length) <= 100000 &&
        row.cells.every(value => text(value, 16 * 1024)),
    );
  const layout = sheet => {
    if (sheet.defaultRowHeight != null && (!Number.isFinite(sheet.defaultRowHeight) || sheet.defaultRowHeight < 1 || sheet.defaultRowHeight > 2048))
      return false;
    if (
      sheet.styles != null &&
      (!Array.isArray(sheet.styles) ||
        sheet.styles.length > 4096 ||
        sheet.styles.some(
          style =>
            !style ||
            [style.color, style.background].some(color => color != null && !/^#[0-9a-f]{6}$/iu.test(color)) ||
            (style.fontSize != null && (!Number.isFinite(style.fontSize) || style.fontSize < 6 || style.fontSize > 72)) ||
            ["bold", "italic", "underline", "strike", "wrap"].some(key => typeof style[key] !== "boolean") ||
            !["left", "center", "right", "justify"].includes(style.horizontal) ||
            !["top", "middle", "bottom"].includes(style.vertical),
        ))
    )
      return false;
    if (
      sheet.rows.some(
        row =>
          row.styleIds != null &&
          (!Array.isArray(row.styleIds) ||
            row.styleIds.length !== sheet.columnCount ||
            row.styleIds.some(id => !Number.isSafeInteger(id) || id < 0 || id >= (sheet.styles?.length || 0))),
      )
    )
      return false;
    // CSV/TSV/ODS 没有原始列宽时后台返回 []，原始布局回退 120px；非空宽度允许窄列，仍须逐列完整且不超过 480px。
    if (
      sheet.columnWidths != null &&
      (!Array.isArray(sheet.columnWidths) ||
        (sheet.columnWidths.length !== 0 && sheet.columnWidths.length !== sheet.columnCount) ||
        sheet.columnWidths.some(width => !Number.isSafeInteger(width) || width < 1 || width > 480))
    )
      return false;
    if (sheet.merges == null) return true;
    if (!Array.isArray(sheet.merges) || sheet.merges.length > 10000) return false;
    const rowNumbers = new Set(sheet.rows.map(row => row.number)),
      occupied = new Set();
    return sheet.merges.every(merge => {
      if (
        !merge ||
        ![merge.startRow, merge.endRow, merge.startColumn, merge.endColumn].every(Number.isSafeInteger) ||
        merge.startRow < 1 ||
        merge.endRow > 4294967295 ||
        merge.startRow > merge.endRow ||
        merge.endRow - merge.startRow >= 1000 ||
        merge.startColumn < 0 ||
        merge.startColumn > merge.endColumn ||
        merge.endColumn >= sheet.columnCount
      )
        return false;
      for (let row = merge.startRow; row <= merge.endRow; row++) {
        if (!rowNumbers.has(row)) return false;
        for (let column = merge.startColumn; column <= merge.endColumn; column++) {
          const key = `${row}:${column}`;
          if (occupied.has(key) || occupied.size >= 100000) return false;
          occupied.add(key);
        }
      }
      return true;
    });
  };
  if (value?.kind === "spreadsheet")
    return (
      Array.isArray(value.sheets) &&
      value.sheets.length <= 20 &&
      value.sheets.every(
        sheet =>
          sheet &&
          text(sheet.name, 512) &&
          Number.isSafeInteger(sheet.columnCount) &&
          sheet.columnCount >= 0 &&
          sheet.columnCount <= 100 &&
          typeof sheet.truncated === "boolean" &&
          numberedRows(sheet) &&
          layout(sheet),
      )
    );
  if (value?.kind === "document")
    return (
      Array.isArray(value.sections) &&
      value.sections.length <= 100 &&
      value.sections.every(
        section =>
          section &&
          text(section.title, 512) &&
          Array.isArray(section.blocks) &&
          section.blocks.every(
            block =>
              ++blocks <= 2000 && block && (["paragraph", "heading"].includes(block.kind) ? text(block.text) : block.kind === "table" && rows(block.rows)),
          ),
      )
    );
  return false;
}
function spreadsheetColumn(index) {
  let label = "";
  for (let value = index + 1; value > 0; value = Math.floor((value - 1) / 26)) label = String.fromCharCode(65 + ((value - 1) % 26)) + label;
  return label;
}
function spreadsheetTextMeasurer() {
  const context = typeof document !== "undefined" ? document.createElement("canvas").getContext?.("2d") : null;
  const family = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement).fontFamily : "sans-serif";
  return (text, style) => {
    const size = style?.fontSize ? (style.fontSize * 4) / 3 : 12;
    if (context) {
      context.font = `${style?.italic ? "italic " : ""}${style?.bold ? "700" : "400"} ${size}px ${family}`;
      return Math.max(0, ...text.split(/\r\n?|\n/u).map(line => context.measureText(line).width));
    }
    // 无 Canvas 的环境保留有界估算；正常网页使用真实字体测量，不按文件的宽列猜紧凑宽度。
    return Math.max(
      0,
      ...text.split(/\r\n?|\n/u).map(line => Array.from(line).reduce((sum, character) => sum + (/[^\x00-\xff]/u.test(character) ? size : size * 0.65), 0)),
    );
  };
}
export function compactSpreadsheetWidths(rows, columnCount, styles = [], merges = [], measure = spreadsheetTextMeasurer()) {
  const widths = Array(columnCount).fill(0),
    covered = new Set(),
    merged = [],
    sourceRows = new Map(rows.map(row => [row.number, row]));
  for (const merge of merges) {
    for (let row = merge.startRow; row <= merge.endRow; row++)
      for (let column = merge.startColumn; column <= merge.endColumn; column++)
        if (row !== merge.startRow || column !== merge.startColumn || merge.endColumn > merge.startColumn) covered.add(`${row}:${column}`);
    if (merge.endColumn > merge.startColumn) merged.push(merge);
  }
  // 按整张已读取工作表计算，翻页不改变列宽；合并标题约束整体跨度，不能单独撑宽第一列。
  const cache = new Map();
  const textWidth = (row, column) => {
    const text = row?.cells[column] || "",
      id = row?.styleIds?.[column],
      key = `${id ?? ""}:${text}`;
    if (!cache.has(key)) cache.set(key, Math.ceil(measure(text, styles[id])));
    return cache.get(key);
  };
  for (const row of rows)
    for (let column = 0; column < row.cells.length; column++)
      if (!covered.has(`${row.number}:${column}`)) widths[column] = Math.max(widths[column], textWidth(row, column));
  for (const merge of merged) {
    const count = merge.endColumn - merge.startColumn + 1;
    const available = widths.slice(merge.startColumn, merge.endColumn + 1).reduce((sum, width) => sum + Math.max(48, Math.min(480, width + 10)), 0);
    const needed = Math.min(count * 480, textWidth(sourceRows.get(merge.startRow), merge.startColumn) + 10);
    let remaining = needed - available;
    let expandable = Array.from({ length: count }, (_, index) => merge.startColumn + index).filter(column => widths[column] + 10 < 480);
    while (remaining > 0.01 && expandable.length) {
      const share = remaining / expandable.length;
      for (const column of expandable) {
        const before = Math.max(48, widths[column] + 10),
          extra = Math.min(480 - before, share);
        widths[column] = before + extra - 10;
        remaining -= extra;
      }
      expandable = expandable.filter(column => widths[column] + 10 < 479.99);
    }
  }
  // 最小 48px、最大 480px；10px 包含左右各 4px、1px 边框及 1px 测量余量。
  // 文本宽度以 12px 为测量基数，CSS 按阅读字号（默认 13px）同比缩放后再封顶；内容再长也不会突破最大列宽。
  return widths.map(width => `clamp(48px,calc(${Math.ceil(width) / 12} * var(--file-reading-font-size,13px) + 10px),480px)`);
}
function applySpreadsheetStyle(cell, style) {
  if (!style) return;
  if (style.background) cell.style.backgroundColor = style.background;
  if (style.color) cell.style.color = style.color;
  // 原文件字号以 pt 记录：12px 基线下按 1pt=4/3px 还原，随文件阅读字号（默认 13px）同比缩放。
  if (style.fontSize != null) cell.style.fontSize = `calc(var(--file-reading-font-size,13px) * ${style.fontSize / 9})`;
  cell.style.fontWeight = style.bold ? "700" : "400";
  cell.style.fontStyle = style.italic ? "italic" : "normal";
  cell.style.textDecoration = [style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ") || "none";
  cell.style.textAlign = style.horizontal;
  cell.style.verticalAlign = style.vertical;
  cell.style.whiteSpace = style.wrap ? "pre-wrap" : "pre";
  cell.style.overflow = "hidden";
}
function previewTable(
  rows,
  columnCount,
  {
    numbered = false,
    page = 0,
    onPage = null,
    merges = [],
    columnWidths = [],
    styles = [],
    onRange = null,
    layout = "compact",
    wrap = false,
    defaultRowHeight = 20,
  } = {},
) {
  // 每页最多渲染 100 行；与后台每表 1000 行上限区分，手机翻页不会一次创建整张大表的 DOM。
  const pageSize = 100,
    pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  page = Math.min(Math.max(0, page), pageCount - 1);
  const root = node("div", "session-files-table-group");
  const compactWidths = numbered && layout === "compact" ? compactSpreadsheetWidths(rows, columnCount, styles, merges) : null;
  const rowHeight = row => row.height ?? defaultRowHeight;
  const sizeCell = (element, height) => {
    if (layout !== "original") return;
    // 原始布局使用文件行高；主动开启自动换行时，以原行高为下限增高，避免宽列封顶后正文被裁掉。
    element.style[wrap ? "minHeight" : "height"] = `${Math.max(0, height - 1)}px`;
  };
  const draw = () => {
    root.replaceChildren();
    if (!rows.length || !columnCount) {
      if (onRange) onRange(node("span", "", "0 / 0 行"));
      root.append(node("p", "session-files-empty", "此表格为空"));
      return;
    }
    const start = page * pageSize,
      visible = rows.slice(start, start + pageSize);
    const pagination = node("div", "session-files-table-pagination");
    const rangeText = node("span", "", `${start + 1}–${start + visible.length} / ${rows.length} 行`);
    rangeText.title = rangeText.textContent;
    pagination.append(rangeText);
    if (pageCount > 1) {
      const change = next => {
        page = next;
        onPage?.(page);
        draw();
      };
      const previous = control(numbered ? "‹" : "上一页", () => change(page - 1));
      const next = control(numbered ? "›" : "下一页", () => change(page + 1));
      for (const [button, label] of [
        [previous, "上一页"],
        [next, "下一页"],
      ]) {
        button.title = label;
        button.setAttribute("aria-label", label);
        if (numbered) button.className += " session-files-page-button";
      }
      previous.disabled = page === 0;
      next.disabled = page === pageCount - 1;
      pagination.append(previous, next);
    }
    // 用户要求行数与文件大小同一行；文档的小表不再另占一行，长表翻页控件仍可用。
    if (onRange) onRange(pagination);
    else if (numbered || pageCount > 1) root.append(pagination);
    const scroller = node("div", "session-files-table-scroll");
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", "表格内容，可横向滚动");
    const table = node("table", "session-files-table");
    const covered = new Set(),
      anchors = new Map();
    if (numbered) {
      // 用户要求合并单元格与稳定首列：按原文件列宽固定网格，合并标题不参与单列自动撑宽。
      const widths = Array.from({ length: columnCount }, (_, index) => Math.min(480, columnWidths[index] || 120));
      table.className += " session-files-spreadsheet";
      table.setAttribute("data-layout", layout);
      table.setAttribute("data-wrap", String(wrap));
      // 用户要求手机行号栏紧凑：实际宽度交给 CSS；总宽与行号 col 共用变量，旋转后不挤压数据列。
      // 按整张工作表最大行号的位数预留空间，长行号完整显示，翻页时宽度不跳变。
      table.style.setProperty("--sheet-row-number-digits", String(String(rows.at(-1).number).length));
      table.style.width = `calc(${compactWidths ? compactWidths.join(" + ") : `${widths.reduce((sum, width) => sum + width, 0)}px`} + var(--sheet-row-number-width,44px))`;
      const columns = node("colgroup"),
        rowNumbers = node("col");
      rowNumbers.style.width = "var(--sheet-row-number-width,44px)";
      columns.append(rowNumbers);
      for (const [index, width] of widths.entries()) {
        const column = node("col");
        column.style.width = compactWidths?.[index] || `${width}px`;
        columns.append(column);
      }
      table.append(columns);
      const sourceRows = new Map(rows.map(row => [row.number, row]));
      for (const merge of merges) {
        const included = visible.filter(row => row.number >= merge.startRow && row.number <= merge.endRow);
        if (!included.length) continue;
        const firstRow = included[0].number,
          key = `${firstRow}:${merge.startColumn}`;
        // 跨页纵向合并在每页可见段延续；内容始终取原始左上角，不能从被覆盖的空格猜值。
        anchors.set(key, {
          rows: included.length,
          columns: merge.endColumn - merge.startColumn + 1,
          text: sourceRows.get(merge.startRow)?.cells[merge.startColumn] || "",
          height: included.reduce((sum, row) => sum + rowHeight(row), 0),
          styleId: sourceRows.get(merge.startRow)?.styleIds?.[merge.startColumn],
        });
        for (const row of included)
          for (let column = merge.startColumn; column <= merge.endColumn; column++)
            if (`${row.number}:${column}` !== key) covered.add(`${row.number}:${column}`);
      }
    }
    if (numbered) {
      const heading = node("tr"),
        head = node("thead");
      const corner = node("th", "session-files-row-number", "");
      corner.scope = "col";
      heading.append(corner);
      for (let column = 0; column < columnCount; column++) {
        const label = node("th", "", spreadsheetColumn(column));
        label.scope = "col";
        heading.append(label);
      }
      head.append(heading);
      table.append(head);
    }
    const body = node("tbody");
    for (const value of visible) {
      const row = node("tr"),
        cells = numbered ? value.cells : value;
      if (numbered) {
        const number = node("th", "session-files-row-number");
        const label = node("div", "session-files-row-number-label", String(value.number));
        sizeCell(label, rowHeight(value));
        number.append(label);
        if (layout === "original") row.style.height = `${rowHeight(value)}px`;
        number.scope = "row";
        row.append(number);
      }
      for (let column = 0; column < columnCount; column++) {
        const key = `${value.number}:${column}`;
        if (numbered && covered.has(key)) continue;
        const merge = numbered && anchors.get(key);
        const text = merge ? merge.text : cells[column] || "";
        const cell = node("td", "", numbered ? "" : text);
        if (merge) {
          cell.rowSpan = merge.rows;
          cell.colSpan = merge.columns;
        }
        if (numbered) {
          applySpreadsheetStyle(cell, styles[merge ? merge.styleId : value.styleIds?.[column]]);
          cell.style.whiteSpace = wrap ? "pre-wrap" : "pre";
          const content = node("div", "session-files-cell-content", text);
          sizeCell(content, merge ? merge.height : rowHeight(value));
          const vertical = styles[merge ? merge.styleId : value.styleIds?.[column]]?.vertical;
          content.style.justifyContent = vertical === "middle" ? "center" : vertical === "bottom" ? "flex-end" : "flex-start";
          cell.append(content);
          cell.setAttribute("data-row", String(value.number));
          // OPT-011：单元格列号采用表格真实字母列标（A/B/...），与表头一致供引用位置直接展示如 `Sheet1!A1:B3`。
          cell.setAttribute("data-column", spreadsheetColumn(column));
        }
        row.append(cell);
      }
      body.append(row);
    }
    table.append(body);
    scroller.append(table);
    root.append(scroller);
  };
  draw();
  return root;
}
export function renderRichFilePreview(value, state = {}, onNavigate = null, { onRange = null } = {}) {
  const root = node("div", "session-files-rich-preview");
  if (value.kind === "spreadsheet") {
    root.className += " session-files-spreadsheet-preview";
    if (!value.sheets.length) {
      root.append(node("p", "session-files-empty", "此文件没有可读取的工作表"));
      return root;
    }
    const draw = () => {
      root.replaceChildren();
      state.sheet = Number.isSafeInteger(state.sheet) ? Math.min(Math.max(0, state.sheet), value.sheets.length - 1) : 0;
      state.page = Number.isSafeInteger(state.page) ? Math.max(0, state.page) : 0;
      const tabs = node("div", "session-files-sheet-tabs");
      tabs.setAttribute("role", "tablist");
      tabs.setAttribute("aria-label", "工作表");
      const panel = node("div", "session-files-sheet-panel");
      panel.setAttribute("role", "tabpanel");
      value.sheets.forEach((sheet, index) => {
        const button = control(displayWorkspaceName(sheet.name || `工作表 ${index + 1}`), () => {
          state.sheet = index;
          state.page = 0;
          onNavigate?.();
          draw();
        });
        button.setAttribute("role", "tab");
        button.setAttribute("aria-selected", String(index === state.sheet));
        button.title = button.textContent;
        tabs.append(button);
      });
      const sheet = value.sheets[state.sheet];
      panel.setAttribute("aria-label", displayWorkspaceName(sheet.name || "工作表"));
      if (root.dataset) root.dataset.quoteSheetName = String(sheet.name || "");
      const detailHost = root.closest?.(".session-files-content");
      if (detailHost?.dataset) detailHost.dataset.quoteSheetName = String(sheet.name || "");
      if (sheet.truncated) panel.append(node("p", "session-files-empty", "此工作表仅显示限额内的内容"));
      panel.append(
        previewTable(sheet.rows, sheet.columnCount, {
          numbered: true,
          page: state.page,
          merges: sheet.merges || [],
          columnWidths: sheet.columnWidths || [],
          styles: sheet.styles || [],
          onRange,
          defaultRowHeight: sheet.defaultRowHeight ?? 20,
          layout: state.layout === "original" ? "original" : "compact",
          wrap: state.wrap === true,
          onPage: page => {
            state.page = page;
            onNavigate?.();
          },
        }),
      );
      root.append(tabs, panel);
    };
    draw();
  } else {
    if (!value.sections.length) root.append(node("p", "session-files-empty", "此文档没有可读取的正文"));
    for (const section of value.sections) {
      const page = node("section", "session-files-document-section");
      if (section.title) {
        if (page.dataset) page.dataset.sectionTitle = String(section.title);
        page.append(node("h2", "", section.title));
      }
      for (const block of section.blocks) {
        if (block.kind === "table") page.append(previewTable(block.rows, Math.max(0, ...block.rows.map(row => row.length))));
        else page.append(node(block.kind === "heading" ? "h3" : "p", "", block.text));
      }
      root.append(page);
    }
  }
  return root;
}
const bytesLabel = size => (size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`);
const fileSort = (left, right) => {
  const leftDirectory = left.kind === "directory" ? 0 : 1;
  const rightDirectory = right.kind === "directory" ? 0 : 1;
  return (
    leftDirectory - rightDirectory ||
    left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" }) ||
    left.path.localeCompare(right.path, "zh-CN", { numeric: true, sensitivity: "base" })
  );
};
const sortedFiles = files => [...(files || [])].sort(fileSort);
// OPT-018：统一识别标签页/独立预览窗/移动端共享的 Markdown 文件扩展名，供默认预览、切换按钮、语言归类与行号回退共用。
const markdownFilePattern = /\.(?:md|mdx|markdown|mdown|mkd)$/iu;
export const isMarkdownFilePath = path => markdownFilePattern.test(String(path ?? ""));
// 旧分类继续用于语法高亮；文件图标使用 ui/file-icons.js，避免新增媒体类型改变语言识别。
const fileIconKind = path => {
  const name = fileName(path).toLowerCase(),
    lower = path.toLowerCase();
  if (name === "package.json" || name === "tsconfig.json" || name === "cargo.toml") return "package";
  if (name === "package-lock.json" || name === "pnpm-lock.yaml" || name === "yarn.lock" || name === "cargo.lock") return "lock";
  if (name === "dockerfile" || name.startsWith(".dockerfile")) return "docker";
  if (name === ".gitignore" || name === ".gitattributes" || name === ".editorconfig") return "git";
  if (isMarkdownFilePath(lower) || /\.(?:rst|txt|log|docx?|odt|pdf)$/u.test(lower)) return "document";
  if (/\.(?:xlsx?|xlsm|xltx|ods|csv|tsv)$/u.test(lower)) return "spreadsheet";
  if (/\.(?:pptx?)$/u.test(lower)) return "presentation";
  if (/\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/u.test(lower)) return "image";
  if (/\.(?:css|scss|sass|less|styl)$/u.test(lower)) return "style";
  if (/\.(?:html?|xhtml)$/u.test(lower)) return "html";
  if (/\.(?:js|jsx|mjs|cjs)$/u.test(lower)) return "javascript";
  if (/\.(?:ts|tsx)$/u.test(lower)) return "typescript";
  if (/\.(?:vue|svelte|astro)$/u.test(lower)) return "component";
  if (/\.json$/u.test(lower)) return "json";
  if (/\.(?:ya?ml|toml|ini|conf|config|properties|env)$/u.test(lower)) return "config";
  if (/\.(?:rs)$/u.test(lower)) return "rust";
  if (/\.(?:py)$/u.test(lower)) return "python";
  if (/\.(?:java|kt|kts)$/u.test(lower)) return "java";
  if (/\.(?:go)$/u.test(lower)) return "go";
  if (/\.(?:c|h|cc|cpp|hpp|cs|swift)$/u.test(lower)) return "native";
  if (/\.(?:sh|bash|zsh|ps1|bat|cmd)$/u.test(lower)) return "shell";
  if (/\.(?:sql|graphql|gql|proto)$/u.test(lower)) return "data";
  return "file";
};
const syntaxKeywords = {
  java: "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while record sealed permits var yield".split(
    " ",
  ),
  javascript:
    "as async await break case catch class const continue debugger default delete do else export extends finally for from function get if implements import in instanceof interface let new of package private protected public return set static super switch this throw try typeof undefined var void while with yield".split(
      " ",
    ),
  typescript:
    "as async await break case catch class const constructor continue debugger declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface keyof let module namespace never new of package private protected public readonly return satisfies set static super switch this throw try type typeof undefined var void while with yield".split(
      " ",
    ),
  rust: "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async dyn".split(
    " ",
  ),
  python:
    "and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return try while with yield".split(
      " ",
    ),
  json: "true false null".split(" "),
  css: "and as calc case container else extends from if import important media not or supports".split(" "),
  html: "async await checked class defer disabled enctype for hidden id is loading media method name rel required selected slot src style target title type value".split(
    " ",
  ),
  sql: "all alter and as asc begin between by case commit create delete desc distinct drop else end exists from group having in insert into is join like not null on or order select set table then union update values when where".split(
    " ",
  ),
  shell: "case do done elif else esac fi for function if in select then time until while".split(" "),
};
const syntaxTypes = {
  java: "Boolean Byte Character Double Exception Float Integer Long Object RuntimeException Short String System Thread Void List Map Set Optional Override".split(
    " ",
  ),
  javascript: "Array Boolean Date Error Function JSON Math Number Object Promise RegExp Set String Symbol TypeError URL WeakMap WeakSet".split(" "),
  typescript:
    "Array Boolean Date Error Function JSON Math Number Object Promise RegExp Set String Symbol TypeError URL WeakMap WeakSet Record Partial Pick Omit".split(
      " ",
    ),
  rust: "Arc Box Cell HashMap HashSet Option Rc Result String Vec".split(" "),
  python: "Any Dict List Optional Set Tuple Type".split(" "),
  css: "rgb rgba hsl hsla var".split(" "),
  html: "html head body div span script style".split(" "),
  sql: "bigint boolean date decimal integer text timestamp varchar".split(" "),
};
const syntaxLiterals = new Set(["true", "false", "null", "undefined", "None", "True", "False", "nil", "Some", "Ok", "Err"]);
const syntaxHashCommentLanguages = new Set(["python", "shell"]);
function syntaxLanguage(path) {
  const kind = fileIconKind(path);
  return kind === "component" ? "javascript" : kind;
}
function syntaxSet(language, table) {
  return new Set(table[language] || []);
}
function syntaxQuoteEnd(source, start, quote) {
  for (let index = start; index < source.length; index++) {
    if (source[index] === "\\") {
      index++;
      continue;
    }
    if (source.startsWith(quote, index)) return index + quote.length;
  }
  return -1;
}
function highlightSourceLine(source, language, state) {
  const fragment = document.createDocumentFragment();
  const keywords = syntaxSet(language, syntaxKeywords);
  const types = syntaxSet(language, syntaxTypes);
  let plain = "";
  let index = 0;
  const flushPlain = () => {
    if (!plain) return;
    fragment.append(document.createTextNode(plain));
    plain = "";
  };
  const appendToken = (className, value) => {
    if (!value) return;
    flushPlain();
    const token = node("span", `session-files-token-${className}`, value);
    fragment.append(token);
  };
  while (index < source.length) {
    if (state.blockComment) {
      const end = source.indexOf("*/", index);
      if (end < 0) {
        appendToken("comment", source.slice(index));
        return fragment;
      }
      appendToken("comment", source.slice(index, end + 2));
      state.blockComment = false;
      index = end + 2;
      continue;
    }
    if (state.quote) {
      const end = syntaxQuoteEnd(source, index, state.quote);
      if (end < 0) {
        appendToken("string", source.slice(index));
        return fragment;
      }
      appendToken("string", source.slice(index, end));
      state.quote = "";
      index = end;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) {
        state.blockComment = true;
        appendToken("comment", source.slice(index));
        return fragment;
      }
      appendToken("comment", source.slice(index, end + 2));
      index = end + 2;
      continue;
    }
    if (source.startsWith("//", index) || source.startsWith("<!--", index) || (syntaxHashCommentLanguages.has(language) && source[index] === "#")) {
      appendToken("comment", source.slice(index));
      return fragment;
    }
    if (source[index] === "@" && /[A-Za-z_$]/u.test(source[index + 1] || "")) {
      const annotation = source.slice(index).match(/^@[A-Za-z_$][\w$.-]*/u)?.[0];
      if (annotation) {
        appendToken("annotation", annotation);
        index += annotation.length;
        continue;
      }
    }
    if (source.startsWith('"""', index) || source.startsWith("'''", index) || source[index] === '"' || source[index] === "'" || source[index] === "`") {
      const quote = source.startsWith('"""', index) || source.startsWith("'''", index) ? source.slice(index, index + 3) : source[index];
      const end = syntaxQuoteEnd(source, index + quote.length, quote);
      if (end < 0) state.quote = quote;
      appendToken("string", source.slice(index, end < 0 ? source.length : end));
      if (end < 0) return fragment;
      index = end;
      continue;
    }
    const number = source.slice(index).match(/^(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[fFdDlL]?)/u)?.[0];
    if (number) {
      appendToken("number", number);
      index += number.length;
      continue;
    }
    const word = source.slice(index).match(/^[A-Za-z_$][\w$]*/u)?.[0];
    if (word) {
      const after = source.slice(index + word.length).match(/^\s*\(/u);
      const className = syntaxLiterals.has(word)
        ? "literal"
        : keywords.has(word)
          ? "keyword"
          : types.has(word) || /^[A-Z][A-Za-z\d_$]*$/u.test(word)
            ? "type"
            : after
              ? "function"
              : "";
      if (className) appendToken(className, word);
      else plain += word;
      index += word.length;
      continue;
    }
    const operator = source.slice(index).match(/^(?:===|!==|==|!=|=>|<=|>=|&&|\|\||\+\+|--|::|->|<<|>>|[+\-*%=!<>/&|^~?:])/u)?.[0];
    if (operator) {
      appendToken("operator", operator);
      index += operator.length;
      continue;
    }
    plain += source[index++];
  }
  flushPlain();
  return fragment;
}
function fileIcon(path, folder = false, expanded = false) {
  const result = node("span", `session-files-icon${folder ? " session-files-icon-folder" : ""}`);
  result.dataset.icon = applyWorkspaceFileIcon(result, path, { folder, expanded });
  return result;
}
function fileTwisty(isFolder, expanded = false) {
  const result = node("span", "session-files-twist");
  result.setAttribute("aria-hidden", "true");
  if (isFolder) {
    result.dataset.expanded = String(expanded);
    result.append(node("span", "session-files-folder-chevron", "›"));
  }
  return result;
}

// 用户要求两种文件预览的第二行随阅读手势渐隐、收起；只处理用户输入，不把缓存恢复和布局变化当成滚动意图。
export function mountPreviewControlsScroll({ body, controls, isActive = () => true }) {
  const shell = node("div", "session-preview-controls");
  const clip = node("div", "session-preview-controls-content");
  controls.before(shell);
  clip.append(controls);
  shell.append(clip);
  let reveal = 1,
    touch = null;
  const setReveal = value => {
    reveal = Math.max(0, Math.min(1, value));
    if (reveal === 1) shell.style.removeProperty("--preview-controls-rows");
    else shell.style.setProperty("--preview-controls-rows", `${reveal}fr`);
    shell.style.setProperty("--preview-controls-reveal", String(reveal));
    shell.inert = reveal === 0;
    shell.style.pointerEvents = reveal === 0 ? "none" : "";
  };
  const expand = () => setReveal(1);
  const scroll = (delta, target) => {
    if (!isActive() || controls.hidden || !delta) return;
    for (let element = target instanceof Element ? target : target?.parentElement; element && element !== body; element = element.parentElement) {
      if (
        element.scrollHeight > element.clientHeight + 1 &&
        /auto|scroll/.test(getComputedStyle(element).overflowY) &&
        (delta < 0 ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight - 1)
      )
        return;
    }
    // 上滑令正文向上、scrollTop 增加时收起，反向回滑展开；短文件和滚动到底后的继续上滑不收起。
    if (delta > 0 && (body.scrollHeight <= body.clientHeight + 1 || body.scrollTop + body.clientHeight >= body.scrollHeight - 1)) return;
    // 用户要求预览第二行更快收展：滚动距离减半为至少 80px 或一倍工具行高度；
    // 文件与变更预览共用此处，style.css 同步缩短为 .10s，短文件、缩放及内层滚动保护保持有效。
    const distance = Math.max(80, controls.scrollHeight);
    setReveal(reveal - delta / distance);
  };
  const onWheel = event => {
    if (event.ctrlKey || event.defaultPrevented || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? body.clientHeight : 1;
    scroll(event.deltaY * unit, event.target);
  };
  const onTouchStart = event => {
    touch = event.touches.length === 1 ? { x: event.touches[0].clientX, y: event.touches[0].clientY } : null;
  };
  const onTouchMove = event => {
    const previous = touch;
    onTouchStart(event);
    if (!previous || !touch || event.defaultPrevented) return;
    const delta = previous.y - touch.y;
    if (Math.abs(delta) >= Math.abs(previous.x - touch.x)) scroll(delta, event.target);
  };
  const onTouchEnd = () => {
    touch = null;
  };
  body.addEventListener("wheel", onWheel, { passive: true });
  body.addEventListener("touchstart", onTouchStart, { passive: true });
  body.addEventListener("touchmove", onTouchMove, { passive: true });
  body.addEventListener("touchend", onTouchEnd, { passive: true });
  body.addEventListener("touchcancel", onTouchEnd, { passive: true });
  controls.addEventListener("focusin", expand);
  return {
    reset() {
      touch = null;
      expand();
    },
    dispose() {
      body.removeEventListener("wheel", onWheel);
      body.removeEventListener("touchstart", onTouchStart);
      body.removeEventListener("touchmove", onTouchMove);
      body.removeEventListener("touchend", onTouchEnd);
      body.removeEventListener("touchcancel", onTouchEnd);
      controls.removeEventListener("focusin", expand);
      shell.replaceWith(controls);
    },
  };
}

// OPT-011：将文件名扩展名映射为标准 Markdown 代码围栏语言标签（避免误用内部语法高亮分组名如 "c"）。
function markdownQuoteLanguage(path) {
  const base =
    String(path || "")
      .replaceAll("\\", "/")
      .split("/")
      .at(-1) || "";
  const lower = base.toLowerCase();
  if (lower === "dockerfile") return "dockerfile";
  if (lower === "makefile") return "makefile";
  if (lower === "cmakelists.txt") return "cmake";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return "";
  const ext = lower.slice(dot + 1);
  const map = {
    rs: "rust",
    ts: "ts",
    tsx: "tsx",
    mts: "ts",
    cts: "ts",
    js: "js",
    jsx: "jsx",
    mjs: "js",
    cjs: "js",
    py: "python",
    go: "go",
    java: "java",
    kt: "kotlin",
    kts: "kotlin",
    swift: "swift",
    c: "c",
    h: "c",
    cc: "cpp",
    cpp: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    hxx: "cpp",
    cs: "csharp",
    rb: "ruby",
    php: "php",
    sh: "bash",
    bash: "bash",
    zsh: "zsh",
    fish: "fish",
    ps1: "powershell",
    psm1: "powershell",
    bat: "bat",
    cmd: "bat",
    sql: "sql",
    html: "html",
    htm: "html",
    css: "css",
    scss: "scss",
    less: "less",
    json: "json",
    jsonc: "jsonc",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    xml: "xml",
    svg: "xml",
    ini: "ini",
    env: "dotenv",
    md: "markdown",
    mdx: "mdx",
    markdown: "markdown",
    mdown: "markdown",
    mkd: "markdown",
    vue: "vue",
    svelte: "svelte",
    proto: "protobuf",
    graphql: "graphql",
    gql: "graphql",
    lua: "lua",
    dart: "dart",
    zig: "zig",
    scala: "scala",
    r: "r",
    tf: "hcl",
    gradle: "groovy",
    groovy: "groovy",
    diff: "diff",
    patch: "diff",
  };
  return map[ext] || "";
}

function focusFileSourceLine(body, line) {
  if (!Number.isSafeInteger(line) || line <= 0) return;
  const highlight = () => {
    const row = body.querySelector(`[data-line="${line}"]`);
    if (!row) return false;
    row.scrollIntoView?.({ block: "center" });
    row.classList.remove("quote-locate-pulse");
    void row.offsetWidth;
    row.classList.add("quote-locate-pulse");
    window.setTimeout(() => row.classList.remove("quote-locate-pulse"), 1600);
    return true;
  };
  if (!highlight()) {
    window.requestAnimationFrame?.(() => {
      highlight();
    });
  }
}

export function mountSessionFiles({
  workspace,
  trigger,
  getContext,
  beforeOpen,
  beforeShow = null,
  onUnauthorized,
  openImagePreview,
  openVideoPreview,
  copyText,
  onFileContextMenu,
  onOverlayChange = null,
  embedded = null,
  isAvailable = () => true,
  request = requestRemote,
}) {
  const historyKey = "elvesFiles";
  const lockOwner = Symbol("mobile-files-view");
  let navigationOwner = Math.random().toString(36).slice(2);
  const screens = [],
    controllers = new Set();
  const screenExitHandles = new Map();
  let inertLocked = false,
    backPending = false;
  const resetBackPending = () => {
    backPending = false;
    for (const screen of screens) {
      const btn = screen.querySelector?.(".session-tools-back");
      if (btn) btn.disabled = false;
    }
  };
  const responses = new Map(),
    views = new Map();
  const pendingDirectories = new Map();
  let disposed = false,
    contextKey = "",
    authorizationKey = "",
    target = null,
    route = null,
    overlayActive = false;
  const setOverlay = active => {
    if (embedded || overlayActive === active) return;
    overlayActive = active;
    onOverlayChange?.(active);
  };
  let listEpoch = 0,
    fileEpoch = 0,
    listController = null,
    fileController = null;
  let listResponse = null,
    contentResponse = null,
    currentDirectory = "",
    renderedFile = "",
    lastKnownRoot = "";
  const activePressCleanups = new Set();
  const clearActiveLongPresses = () => {
    for (const cleanup of [...activePressCleanups]) cleanup();
    activePressCleanups.clear();
  };
  let expanded = new Set(),
    searchMatches = null,
    searchEpoch = 0,
    searchController = null,
    searchTimer = null;
  let sourceMode = false,
    preferredSourceMode = null,
    wrap = false,
    richView = {},
    returnView = null,
    pendingRestoreFocus = true;
  let releasePreview = null;
  const createScreen = (id, title) => {
    const screen = node("section", "session-tools-screen session-files-screen");
    if (embedded) id = `${embedded.id}-${id}`;
    screen.id = id;
    screen.hidden = true;
    screen.inert = true;
    const heading = node("header", "session-tools-heading");
    const copy = node("div", "session-tools-heading-copy");
    const label = node("h1", "", title),
      location = createWorkspaceLocation();
    label.id = `${id}-title`;
    screen.setAttribute("aria-labelledby", label.id);
    copy.append(label, location.element);
    heading.append(
      copy,
      createButton({
        label: "返回",
        variant: "text",
        size: "md",
        className: "session-tools-back",
        onClick: back,
      }),
    );
    screen.append(heading);
    workspace.append(screen);
    screens.push(screen);
    return { screen, heading, label, path: location.path, location };
  };
  const listing = createScreen("session-files-list", "文件");
  const content = createScreen("session-files-content", "文件");
  content.screen.classList.add("session-tools-file-screen");
  const searchControl = createSearchInput({
    size: "md",
    placeholder: "搜索项目文件",
    ariaLabel: "搜索项目文件",
    clearLabel: "清除项目文件搜索",
    className: "session-tools-file-search-control session-files-search-host",
    inputClassName: "session-tools-file-search",
  });
  const search = searchControl.input;
  const searchSpinner = node("span", "session-files-search-spinner");
  searchSpinner.setAttribute("aria-hidden", "true");
  searchSpinner.hidden = true;
  const searchComet = node("span", "ui-mini-spinner");
  searchComet.append(icon("sessionActive"));
  searchSpinner.append(searchComet);
  // 插在清除按钮之前作为 Flex 槽位：既保留清除按钮 :last-child 右侧圆角，又避免长搜索词穿过旋转环重叠。
  if (typeof searchControl.clearButton?.before === "function") searchControl.clearButton.before(searchSpinner);
  else if (typeof searchControl.wrap.insertBefore === "function" && searchControl.clearButton)
    searchControl.wrap.insertBefore(searchSpinner, searchControl.clearButton);
  else searchControl.wrap.append(searchSpinner);
  const parentButton = control("上级目录", back);
  // 遵循 DESIGN.md 第 31.1 条与用户要求：使用常驻固定 28px 元信息栏替代反复显隐的 listStatus，
  // 搜索或切换目录时文件树顶边坐标 0px 跳动，且不再在搜索框与列表间插入“正在搜索项目文件…”。
  const listStatus = node("div", "session-files-meta-bar");
  listStatus.setAttribute("role", "status");
  const listStatusText = node("span", "session-files-meta-text");
  const listStatusRight = node("span", "session-files-meta-actions");
  listStatus.append(listStatusText, listStatusRight);
  const list = node("div", "session-tools-file-list session-files-list");
  list.setAttribute("role", "tree");
  list.setAttribute("aria-label", "项目文件树");
  const listingBody = node("div", "session-tools-page session-tools-changes");
  listingBody.append(searchControl.wrap, parentButton, listStatus, list);
  listing.screen.append(listingBody);
  const contentControls = node("div", "session-tools-detail-controls");
  const metadata = node("span", "session-files-metadata");
  const richRange = node("div", "session-files-range");
  richRange.hidden = true;
  const pageNav = node("div", "file-preview-paging");
  pageNav.hidden = true;
  const modeButton = control("源码", () => {
    sourceMode = !sourceMode;
    preferredSourceMode = sourceMode;
    renderContent();
  });
  modeButton.setAttribute("aria-label", "切换源码和预览");
  const refreshHtmlButton = control("刷新", () => {
    releasePreview?.reload?.();
  });
  refreshHtmlButton.setAttribute("aria-label", "刷新 HTML 预览");
  refreshHtmlButton.hidden = true;
  const openBrowserHtmlButton = control("浏览器打开", () => {
    void openCurrentFileInBrowser();
  });
  openBrowserHtmlButton.setAttribute("aria-label", "在系统默认浏览器中打开当前 HTML 文件");
  openBrowserHtmlButton.hidden = true;
  const wrapButton = control("自动换行", () => {
    if (contentResponse?.kind === "spreadsheet") {
      richView.wrap = richView.wrap !== true;
      renderSpreadsheetControlsChange();
    } else {
      wrap = !wrap;
      renderContent();
    }
  });
  // 用户要求信息栏右侧为“自动换行 → 原始/紧凑布局”；参照 Markdown 源码/预览按钮，文字表示点击后的目标模式，不使用选中高亮。
  // 用户要求表格默认紧凑布局且保留手动切换；缺省状态按紧凑处理，第一次点击切换原始布局。
  // 自动换行默认关闭；选择跟随文件页缓存。PC 切换会话保留所属标签，手机切换目标或更换授权时清空。
  const layoutButton = control("原始布局", () => {
    richView.layout = richView.layout === "original" ? "compact" : "original";
    renderSpreadsheetControlsChange();
  });
  layoutButton.setAttribute("aria-label", "切换原始布局和紧凑布局");
  contentControls.append(metadata, pageNav, richRange, wrapButton, layoutButton, refreshHtmlButton, openBrowserHtmlButton, modeButton);
  const fileStatus = node("p", "session-tools-status");
  fileStatus.setAttribute("role", "status");
  const body = node("div", "session-tools-detail session-files-content");
  content.screen.append(contentControls, fileStatus, body);
  let panelVisible = true;
  const isHtmlPreviewEnabled = () => getContext()?.workspaceHtmlPreview === true;
  const isPreviewableTextFile = path => isMarkdownFilePath(path) || (isHtmlPreviewEnabled() && isHtmlFilePath(path));
  const isHtmlPreviewActive = (value = contentResponse, path = value?.path || route?.path) =>
    value?.kind === "text" && !sourceMode && isHtmlPreviewEnabled() && isHtmlFilePath(path);
  const currentFileRequestPath = (value = contentResponse) => {
    if (value?.outsideWorkspace) {
      if (typeof route?.path === "string" && route.path) return route.path;
      if (typeof value.root === "string" && value.root && typeof value.path === "string" && value.path) {
        return `${value.root.replace(/[\\/]+$/u, "")}/${value.path.replace(/^\/+/u, "")}`;
      }
    }
    return value?.path || route?.path || "";
  };
  async function openCurrentFileInBrowser() {
    const filePath = currentFileRequestPath();
    if (!target || typeof filePath !== "string" || !filePath) {
      message(fileStatus, "当前会话没有可用的工作区文件", true);
      return;
    }
    try {
      await request(
        "/api/workspace/open-browser",
        {
          method: "POST",
          credentials: "same-origin",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...target, path: filePath }),
        },
        async response => {
          const data = await response.json();
          if (!response.ok || data?.ok === false) {
            throw Object.assign(new Error(data?.message || data?.error || `浏览器打开失败（HTTP ${response.status}）`), {
              code: response.status,
            });
          }
          return data;
        },
      );
    } catch (error) {
      if (error?.code === 401) onUnauthorized?.();
      message(fileStatus, error?.message || "无法在浏览器中打开该文件", true);
    }
  }
  const controlsScroll = mountPreviewControlsScroll({
    body,
    controls: contentControls,
    isActive: () =>
      !disposed && route?.kind === "file" && !content.screen.inert && !["picture", "image", "media"].includes(contentResponse?.kind) && !isHtmlPreviewActive(),
  });
  function message(element, text = "", failed = false) {
    if (element === listStatus) {
      listStatus.classList.toggle("error-text", failed);
      listStatusText.textContent = text;
      listStatusRight.replaceChildren();
      return;
    }
    element.textContent = text;
    element.hidden = !text;
    element.classList.toggle("error-text", failed);
  }
  function directoryMetaText(res) {
    if (!res) return "";
    if (res.truncated) return "目录较大，仅显示前 2000 项。";
    return res.files?.length ? `${res.files.length} 项` : "此目录为空。";
  }
  function cancelSearch() {
    clearTimeout(searchTimer);
    searchTimer = null;
    searchEpoch++;
    searchController?.abort();
    searchController = null;
    if (typeof searchSpinner !== "undefined" && searchSpinner) searchSpinner.hidden = true;
  }
  function makeFileSkelRow(width) {
    const row = node("div", "session-tools-file session-tools-file-skeleton");
    row.dataset.depth = "0";
    row.setAttribute("aria-hidden", "true");
    const iconSkel = node("span", "ui-skel");
    if (iconSkel.style) {
      iconSkel.style.width = "16px";
      iconSkel.style.height = "16px";
    }
    const nameSkel = node("span", "ui-skel");
    if (nameSkel.style) {
      nameSkel.style.width = width;
      nameSkel.style.height = "13px";
    }
    const sizeSkel = node("span", "ui-skel");
    if (sizeSkel.style) {
      sizeSkel.style.width = "36px";
      sizeSkel.style.height = "11px";
      sizeSkel.style.marginLeft = "auto";
    }
    row.append(iconSkel, nameSkel, sizeSkel);
    return row;
  }
  function showDirectorySkeleton() {
    list._treeNodes?.clear();
    list.replaceChildren(...["44%", "58%", "66%", "50%", "62%", "48%"].map(makeFileSkelRow));
  }
  function showFileSkeleton() {
    const skel = node("div", "session-tools-diff-skeleton");
    skel.setAttribute("aria-hidden", "true");
    for (const w of ["62%", "46%", "84%", "90%", "54%", "76%"]) {
      const line = node("span", "ui-skel");
      if (line.style) {
        line.style.width = w;
        line.style.height = "12px";
      }
      skel.append(line);
    }
    body.replaceChildren(skel);
  }
  function saveView() {
    if (route?.kind === "list")
      views.set("list:root", {
        query: search.value,
        scroll: list.scrollTop,
        expanded: [...expanded],
      });
    if (route?.kind === "file") {
      const previous = views.get(`file:${route.path}`);
      // OPT-018：只持久化用户手动切换的源码/预览偏好；带行号跳转临时切入源码不污染后续无行号默认预览及原预览滚动位置。
      const lineForcedSource = Boolean(route.line) && preferredSourceMode === null && isPreviewableTextFile(contentResponse?.path || route.path);
      const fileView = {
        scroll: lineForcedSource ? previous?.scroll || 0 : body.scrollTop,
        wrap,
        richView: { ...richView },
      };
      if (typeof preferredSourceMode === "boolean") fileView.sourceMode = preferredSourceMode;
      views.set(`file:${route.path}`, fileView);
    }
    while (views.size > 64) views.delete(views.keys().next().value);
  }
  function updateContext() {
    if (disposed) return;
    const value = getContext() || {};
    const nextTarget = value.threadId ? { threadId: value.threadId } : value.creating && value.projectId ? { projectId: value.projectId } : null;
    const nextAuthorization = JSON.stringify([value.deviceId || "", value.cacheScope || ""]);
    const nextKey = JSON.stringify([nextAuthorization, nextTarget]);
    if (contextKey === nextKey) return;
    // The conversation may already show another thread when this runs. Do not
    // restore the previous thread's scroll position or reactivate its pages.
    returnView = null;
    releasePreview?.();
    releasePreview = null;
    cancelSearch();
    hideAll(true);
    ++listEpoch;
    ++fileEpoch;
    navigationOwner = Math.random().toString(36).slice(2);
    for (const controller of controllers) controller.abort();
    clearActiveLongPresses();
    target = nextTarget;
    contextKey = nextKey;
    authorizationKey = nextAuthorization;
    responses.clear();
    views.clear();
    sourceMode = false;
    preferredSourceMode = null;
    listResponse = contentResponse = null;
    lastKnownRoot = "";
    listing.location.set("");
    content.location.set("");
    expanded = new Set();
    pendingDirectories.clear();
    searchMatches = null;
    search.value = "";
    searchControl.sync();
    currentDirectory = renderedFile = "";
    list.replaceChildren();
    body.replaceChildren();
    message(listStatus, "");
    message(fileStatus, "");
    list._treeNodes?.clear();
    listDataSignature = "";
  }
  function retain(key, value) {
    responses.delete(key);
    responses.set(key, value);
    let size = 0,
      count = 0;
    for (const [id, result] of [...responses].reverse()) {
      size += JSON.stringify(result).length * 2;
      if (size > 16 * 1024 * 1024 || ++count > 24) responses.delete(id);
    }
  }
  async function read(path, kind, controller, query = "", windowRequest = null) {
    if (!target) throw new Error("请先选择已有会话，或为新建会话选择项目。");
    const normalizedQuery = query.trim();
    const owner = contextKey,
      authorization = authorizationKey;
    const enhanced = kind === "file" && getContext()?.workspaceFilePreview === true;
    const key = `${kind}:${path}:${normalizedQuery}${windowRequest ? JSON.stringify(windowRequest) : ""}`;
    const cached = responses.get(key);
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new DOMException("读取超时", "TimeoutError")), 45000);
    const current = () => !disposed && owner === contextKey && authorization === authorizationKey && !controller.signal.aborted;
    try {
      const endpoint = `/api/workspace/${enhanced ? "preview" : kind}`;
      const payloadObject = {
        ...target,
        path,
        ...(enhanced && windowRequest ? { window: windowRequest } : {}),
        ...(kind === "files" && normalizedQuery ? { query: normalizedQuery } : {}),
        ...(cached ? { ifRevision: cached.revision } : {}),
      };
      let value = null;
      let wsFallbackOrigin = null;
      // 工作区文件树与预览（默认走 requestRemote 或经 shell.js 显式标记 readOverWs 时）优先复用已连通的 /api/events/ws 快车道，
      // 避免与发消息 POST 及视频分片抢占 HTTP/1.1 6 并发池；断连/429/413/次通道异常时平滑回落 HTTP。
      if (request === requestRemote || request?.readOverWs === true) {
        try {
          const rpc = await requestReadOverWs(endpoint.slice("/api/".length), payloadObject, controller.signal);
          if (rpc) {
            if (rpc.status >= 200 && rpc.status < 300) {
              if (rpc.body?.ok !== true) {
                throw Object.assign(new Error(rpc.body?.message || rpc.body?.error || `读取失败（HTTP ${rpc.status}）`), {
                  code: rpc.status,
                  ...(rpc.secondaryChannel ? { secondaryChannel: true } : {}),
                });
              }
              value = rpc.body;
            } else {
              const wsLargePayload = rpc.status === 413 && rpc.body?.wsPayloadTooLarge === true;
              const wsChannelFailure =
                (rpc.status === 401 && rpc.secondaryChannel) || ([502, 503, 504].includes(rpc.status) && rpc.secondaryChannel && rpc.body?.ok !== false);
              if (wsChannelFailure && rpc.origin) wsFallbackOrigin = rpc.origin;
              if (rpc.status !== 429 && !wsLargePayload && !wsChannelFailure) {
                throw Object.assign(new Error(rpc.body?.message || rpc.body?.error || `读取失败（HTTP ${rpc.status}）`), {
                  code: rpc.status,
                  ...(rpc.secondaryChannel ? { secondaryChannel: true } : {}),
                });
              }
            }
          }
        } catch (wsError) {
          if (!wsError?.wsTransportUnavailable || controller.signal.aborted) throw wsError;
          if (wsError.secondaryChannel && wsError.origin) wsFallbackOrigin = wsError.origin;
        }
      }
      if (value === null) {
        if (!current()) throw new DOMException("已取消", "AbortError");
        const httpMeasurements = wsFallbackOrigin ? measurementsExcludingOrigin(wsFallbackOrigin) : undefined;
        value = await request(
          endpoint,
          {
            method: "POST",
            credentials: "same-origin",
            redirect: "error",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payloadObject),
          },
          async response => {
            const result = await response.json();
            if (!response.ok || result?.ok !== true)
              throw Object.assign(new Error(result?.message || result?.error || `读取失败（HTTP ${response.status}）`), {
                code: response.status,
              });
            return result;
          },
          httpMeasurements,
        );
      }
      if (!current()) throw new DOMException("已取消", "AbortError");
      if (!revisionValid(value.revision) || typeof value.root !== "string") throw new Error("文件响应格式无效");
      if (value.notModified === true) {
        if (!cached || value.revision !== cached.revision || value.root !== cached.root) throw new Error("文件缓存已失效，请重新打开");
        return cached;
      }
      if (
        typeof value.path !== "string" ||
        typeof value.truncated !== "boolean" ||
        (kind === "files" &&
          (!Array.isArray(value.files) ||
            value.files.length > 2000 ||
            value.files.some(
              file => !file || typeof file.name !== "string" || typeof file.path !== "string" || !["directory", "file", "unsupported"].includes(file.kind),
            ))) ||
        (kind === "file" &&
          (!(
            ["text", "image", "binary", "unsupported", "spreadsheet", "document", "directory"].includes(value.kind) ||
            (enhanced &&
              revisionValid(value.fileVersion) &&
              (validFormat(value) ||
                (value.kind === "textWindow" && validFileWindow(value)) ||
                (value.kind === "media" && validResource(value) && /^(video|audio)\/[a-z0-9.+-]+$/u.test(value.mime))))
          ) ||
            (value.paging != null &&
              (!Number.isSafeInteger(value.paging.page) ||
                value.paging.page < 0 ||
                !Number.isSafeInteger(value.paging.sheet) ||
                typeof value.paging.more !== "boolean" ||
                !Array.isArray(value.paging.names) ||
                value.paging.names.length > 20 ||
                value.paging.names.some(n => typeof n !== "string" || n.length > 512))) ||
            (value.kind === "directory" &&
              (!Array.isArray(value.files) ||
                value.files.length > 2000 ||
                value.files.some(
                  file => !file || typeof file.name !== "string" || typeof file.path !== "string" || !["directory", "file", "unsupported"].includes(file.kind),
                ))) ||
            (value.kind === "text" && (typeof value.text !== "string" || value.text.length > 4 * 1024 * 1024)) ||
            (["spreadsheet", "document"].includes(value.kind) && !validRichFilePreview(value)) ||
            (value.kind === "image" && !imageValid(value.dataUrl))))
      )
        throw new Error("文件响应格式无效");
      if (!enhanced || !windowRequest) retain(key, value);
      if (value.root) lastKnownRoot = value.root;
      return value;
    } catch (error) {
      if (current() && error.code === 401 && !error.secondaryChannel) {
        releasePreview?.();
        releasePreview = null;
        responses.clear();
        views.clear();
        body.replaceChildren();
        list.replaceChildren();
        list._treeNodes?.clear();
        listDataSignature = "";
        onUnauthorized?.();
      }
      if (current() && [403, 404, 409, 422].includes(error.code)) responses.delete(key);
      if (controller.signal.reason?.name === "TimeoutError") throw new Error("读取超时，请检查远程连接后重试。");
      if (isNetworkFailure(error)) throw new Error("无法连接电脑端服务，请重试。");
      throw error;
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
    }
  }
  function cancelAllScreenExits() {
    for (const handle of screenExitHandles.values()) handle.cancel();
    screenExitHandles.clear();
  }
  function prepare(next, recordHistory) {
    // 切换列表或另一文件前先关闭当前预览弹窗，确保非嵌入式模式切页/后退时先回写最新播放进度再保存视图。
    updateContext();
    beforeOpen?.();
    if (!embedded) beforeShow?.();
    releasePreview?.closePreview?.();
    saveView();
    resetBackPending();
    cancelAllScreenExits();
    if (!route) {
      const messages = workspace.querySelector("#messages");
      returnView = { messages, scroll: messages?.scrollTop || 0, key: contextKey };
    }
    route = next;
    if (!embedded) {
      inertLocked = true;
      acquireWorkspaceInertLock(workspace, lockOwner, { exclude: screens });
    }
    pendingRestoreFocus = true;
    setOverlay(true);
    if (recordHistory && !embedded) {
      const state = clearMobileScreenRoutes(history.state);
      state[historyKey] = { owner: navigationOwner, context: contextKey, ...next };
      history.pushState(state, "", location.href);
    }
  }
  function show(screen) {
    screenExitHandles.get(screen)?.cancel?.();
    screenExitHandles.delete(screen);
    enterMobileScreen(screen, { animate: !embedded });
    if (!embedded) screen.querySelector(".session-tools-back").focus({ preventScroll: true });
  }
  function hide(screen, { animate = !embedded, onFinish = null } = {}) {
    if (screen === content.screen) {
      releasePreview?.();
      releasePreview = null;
      releaseMermaidBlocks(body);
    }
    screenExitHandles.get(screen)?.cancel?.();
    let handle = null;
    handle = exitMobileScreen(screen, {
      animate: !embedded && animate,
      remove: false,
      onFinish: finishedHandle => {
        if (screenExitHandles.get(screen) === finishedHandle) screenExitHandles.delete(screen);
        onFinish?.(finishedHandle);
      },
    });
    if (handle.active) screenExitHandles.set(screen, handle);
    else screenExitHandles.delete(screen);
    return handle;
  }
  async function openDirectory(path = "", { recordHistory = true } = {}) {
    if (disposed) return;
    prepare({ kind: "list", path }, recordHistory);
    cancelSearch();
    ++fileEpoch;
    fileController?.abort();
    hide(content.screen);
    const epoch = ++listEpoch;
    listController?.abort();
    listController = new AbortController();
    for (const controller of pendingDirectories.values()) controller.abort();
    pendingDirectories.clear();
    show(listing.screen);
    currentDirectory = path;
    parentButton.hidden = true;
    const listView = views.get("list:root") || {};
    search.value = listView.query || "";
    searchControl.sync();
    expanded = new Set(Array.isArray(listView.expanded) ? listView.expanded : []);
    searchMatches = null;
    if (search.value.trim()) {
      listResponse = responses.get("files::") || null;
      listing.location.set(listResponse?.root || "当前会话工作目录", listResponse?.git);
      renderDirectory();
      list.scrollTop = listView.scroll || 0;
      void searchProject(search.value);
      return;
    }
    const cached = responses.get(`files:${path}:`);
    listResponse = cached || null;
    listDataSignature = cached ? JSON.stringify(cached) : "";
    searchSpinner.hidden = true;
    if (cached) {
      renderDirectory();
      list.scrollTop = listView.scroll || 0;
      message(listStatus, directoryMetaText(cached));
    } else {
      showDirectorySkeleton();
      message(listStatus, "");
    }
    listing.location.set(cached?.root ? `${cached.root}${path ? `/${path}` : ""}` : path || "当前会话工作目录", cached?.git);
    try {
      const value = await read(path, "files", listController, "");
      if (disposed || epoch !== listEpoch || route?.kind !== "list" || currentDirectory !== path) return;
      const scroll = list.scrollTop;
      const nextSignature = JSON.stringify(value);
      // 后端每次返回全新 JSON 对象；按内容签名判变而非引用比较，目录未变时不重建文件树避免 hover 闪烁。
      if (nextSignature !== listDataSignature) {
        listResponse = value;
        listDataSignature = nextSignature;
        renderDirectory();
        list.scrollTop = scroll;
      } else {
        listResponse = value;
      }
      // 重新进入文件页也须核对已展开子目录；根目录未变化不能代表子仓库分支未变化。
      for (const row of list.querySelectorAll(".session-tools-file[aria-expanded='true']")) void loadDirectoryChildren(row.dataset.path);
      listing.location.set(`${value.root}${path ? `/${path}` : ""}`, value.git);
      message(listStatus, directoryMetaText(value));
    } catch (error) {
      if (epoch !== listEpoch || error.name === "AbortError") return;
      if ([401, 403, 404, 409, 422].includes(error.code) || !listResponse) {
        listResponse = null;
        listDataSignature = "";
        list._treeNodes?.clear();
        list.replaceChildren();
        if ([401, 403, 404, 409, 422].includes(error.code)) listing.location.set("");
      }
      message(listStatus, `${listResponse ? "正在显示上次内容：" : ""}${error.message}`, true);
      listStatusRight.append(createButton({ label: "重试", variant: "text", size: "sm", onClick: () => void openDirectory(path, { recordHistory: false }) }));
    }
  }
  let listDataSignature = "";
  function reconcileListChildren(desired) {
    if (typeof list.insertBefore !== "function" || typeof list.removeChild !== "function") {
      list.replaceChildren(...desired);
      return;
    }
    const keep = new Set(desired);
    for (const child of [...list.children]) if (!keep.has(child)) list.removeChild(child);
    for (let index = 0; index < desired.length; index++) {
      const next = desired[index],
        current = list.children[index] || null;
      if (current !== next) list.insertBefore(next, current);
    }
  }
  function renderDirectory() {
    const query = search.value.trim().toLocaleLowerCase();
    const desired = [];
    const seenKeys = new Set();
    if (query) {
      for (const file of searchMatches || []) renderTreeRow(file, 0, true, desired, seenKeys);
    } else {
      for (const file of sortedFiles(listResponse?.files)) renderTreeRow(file, 0, false, desired, seenKeys);
    }
    if (query && searchMatches && !searchMatches.length) desired.push(node("p", "session-tools-empty", "没有匹配的文件。"));
    if (!query && listResponse?.files.length && !desired.length) desired.push(node("p", "session-tools-empty", "此目录为空。"));
    const treeNodes = list._treeNodes;
    if (treeNodes) for (const key of treeNodes.keys()) if (!seenKeys.has(key)) treeNodes.delete(key);
    reconcileListChildren(desired);
  }
  function renderTreeRow(file, depth, searchResult, desired = null, seenKeys = null) {
    const treeNodes = list._treeNodes || (list._treeNodes = new Map());
    const isFolder = file.kind === "directory";
    const isExpanded = expanded.has(file.path);
    const selected = !isFolder && renderedFile === file.path;
    const key = `${searchResult ? "search" : "tree"}:${file.path}:${file.kind}`;
    const rowSig = JSON.stringify([
      file.path,
      file.name,
      file.kind,
      file.size ?? null,
      depth,
      isExpanded,
      searchResult,
      isFolder ? (file.repository ?? null) : null,
    ]);
    let entry = seenKeys && seenKeys.has(key) ? null : desired ? treeNodes.get(key) : null;
    seenKeys?.add(key);
    let created = false;
    // 刷新目录或展开/收起其他子目录时，按文件路径原位复用未变化的文件树按钮，避免打断悬停态。
    if (!entry) {
      created = true;
      const state = { file };
      const openFileItem = () => (embedded?.onOpenFile ? embedded.onOpenFile(state.file.path) : void openFile(state.file.path));
      const button = control(
        "",
        event => {
          const suppressedUntil = Number(button.dataset?.workspaceFileClickSuppressedUntil) || 0;
          if (suppressedUntil > Date.now()) {
            delete button.dataset.workspaceFileClickSuppressedUntil;
            event?.preventDefault?.();
            return;
          }
          return state.file.kind === "directory" ? toggleDirectory(state.file.path) : openFileItem();
        },
        "session-tools-file",
      );
      // 用户要求文件树中的文件与目录右键/手机长按均使用工作区上下文菜单（目录开放「引用此目录到输入框」与路径复制，不含纯文件打开项）；不支持项保持原交互。
      if (file.kind !== "unsupported" && typeof onFileContextMenu === "function") {
        let press = null;
        let lastLongPressOpenedAt = 0;
        const cancelPress = (suppressClick = false) => {
          if (!press) return;
          clearTimeout(press.timer);
          press.controller?.abort();
          if (typeof activePressCleanups !== "undefined") activePressCleanups.delete(press.cleanup);
          if ((suppressClick || press.opened) && button.dataset) {
            button.dataset.workspaceFileClickSuppressedUntil = String(Date.now() + 1200);
          }
          press = null;
        };
        const buildFileMenuPayload = () => {
          const itemIsFolder = state.file.kind === "directory";
          return {
            kind: itemIsFolder ? "directory" : "file",
            path: state.file.path,
            size: !itemIsFolder && Number.isFinite(state.file.size) ? state.file.size : null,
            root: (typeof listResponse !== "undefined" && listResponse?.root) || (typeof lastKnownRoot !== "undefined" ? lastKnownRoot : ""),
            ...(itemIsFolder ? {} : { open: openFileItem }),
          };
        };
        let hoverPrefetchTimer = null;
        const clearHoverPrefetch = () => {
          if (hoverPrefetchTimer !== null) {
            clearTimeout(hoverPrefetchTimer);
            hoverPrefetchTimer = null;
          }
        };
        const prefetchFileMenu = () => {
          if (typeof onFileContextMenu.prefetch !== "function" || !button.isConnected) return;
          void onFileContextMenu.prefetch(buildFileMenuPayload(), { ...getContext() });
        };
        const openFileMenu = event => {
          clearHoverPrefetch();
          return onFileContextMenu(event, buildFileMenuPayload(), { ...getContext() });
        };
        // 与正文文件链接一致：鼠标短暂停留 60ms 防抖预热，快速划过时 pointerleave 立即取消，不产生冗余请求。
        button.addEventListener("pointerenter", event => {
          if (event.pointerType !== "mouse" || typeof onFileContextMenu.prefetch !== "function") return;
          clearHoverPrefetch();
          hoverPrefetchTimer = setTimeout(() => {
            hoverPrefetchTimer = null;
            prefetchFileMenu();
          }, 60);
        });
        button.addEventListener("pointerleave", clearHoverPrefetch);
        button.addEventListener("pointerdown", event => {
          if (event.button === 2) {
            clearHoverPrefetch();
            prefetchFileMenu();
            return;
          }
          if (event.isPrimary === false || event.button !== 0 || !["touch", "pen"].includes(event.pointerType)) return;
          cancelPress(false);
          if (button.dataset) delete button.dataset.workspaceFileClickSuppressedUntil;
          prefetchFileMenu();
          const controller = typeof AbortController === "function" ? new AbortController() : null;
          const cleanup = () => cancelPress(false);
          const current = (press = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            opened: false,
            controller,
            cleanup,
            timer: setTimeout(() => {
              if (press !== current) return;
              if (!button.isConnected || button.closest?.("[hidden]") || button.closest?.("[inert]")) {
                cancelPress(false);
                return;
              }
              current.opened = true;
              lastLongPressOpenedAt = Date.now();
              if (button.dataset) button.dataset.workspaceFileClickSuppressedUntil = String(lastLongPressOpenedAt + 1200);
              openFileMenu({
                currentTarget: button,
                clientX: current.x,
                clientY: current.y,
                preventDefault() {},
                stopPropagation() {},
              });
            }, 500),
          });
          if (typeof activePressCleanups !== "undefined") activePressCleanups.add(cleanup);
          if (controller && typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener(
              "scroll",
              () => {
                if (!current.opened || !button.isConnected || button.closest?.("[hidden]") || button.closest?.("[inert]")) cancelPress(false);
              },
              { capture: true, signal: controller.signal },
            );
          }
        });
        button.addEventListener("pointermove", event => {
          if (press && event.pointerId === press.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancelPress(false);
        });
        button.addEventListener("pointerup", event => {
          if (!press || event.pointerId !== press.pointerId) return;
          if (press.opened) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
          }
          cancelPress(press.opened);
        });
        button.addEventListener("pointercancel", () => cancelPress(false));
        button.addEventListener("contextmenu", event => {
          const alreadyOpened = !!press?.opened || Date.now() - lastLongPressOpenedAt < 800;
          cancelPress(alreadyOpened);
          if (alreadyOpened) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          openFileMenu(event);
        });
        button.addEventListener("keydown", event => {
          if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
            cancelPress(false);
            openFileMenu(event);
          }
        });
      }
      entry = { button, state, sig: "" };
      if (desired) treeNodes.set(key, entry);
    }
    entry.state.file = file;
    const { button } = entry;
    if (entry.sig !== rowSig) {
      entry.sig = rowSig;
      button.title = displayWorkspacePath(file.path);
      button.disabled = file.kind === "unsupported";
      button.style.setProperty("--file-depth", String(depth));
      button.dataset.path = file.path;
      button.dataset.depth = String(depth);
      button.setAttribute("role", "treeitem");
      button.setAttribute("aria-level", String(depth + 1));
      if (isFolder) button.setAttribute("aria-expanded", String(isExpanded));
      else if (typeof button.removeAttribute === "function") button.removeAttribute("aria-expanded");
      const copy = node("span", "session-tools-file-copy");
      copy.append(node("strong", "session-tools-file-name", displayWorkspaceName(file.name)));
      if (searchResult) copy.append(node("span", "session-tools-file-directory", displayWorkspacePath(parentPath(file.path)) || "项目根目录"));
      const repository = isFolder ? createWorkspaceRepository(file.repository) : null;
      const parts = [
        fileTwisty(isFolder, isExpanded),
        fileIcon(file.path, isFolder, isExpanded),
        copy,
        repository || node("span", "session-files-metadata", isFolder ? "文件夹" : file.kind === "unsupported" ? "不支持预览" : bytesLabel(file.size)),
      ];
      if (created || typeof button.replaceChildren !== "function") button.append(...parts);
      else button.replaceChildren(...parts);
    }
    button.setAttribute("aria-selected", String(selected));
    button.classList.toggle("session-files-selected", selected);
    if (desired) desired.push(button);
    else list.append(button);
    if (isFolder && isExpanded && !searchResult) {
      const children = sortedFiles(responses.get(`files:${file.path}:`)?.files);
      for (const child of children) renderTreeRow(child, depth + 1, false, desired, seenKeys);
      if (!responses.has(`files:${file.path}:`) && !pendingDirectories.has(file.path)) {
        const loading = node("p", "session-files-tree-status", "正在读取目录…");
        loading.style.setProperty("--file-depth", String(depth + 1));
        if (desired) desired.push(loading);
        else list.append(loading);
        void loadDirectoryChildren(file.path);
      }
    }
  }
  function toggleDirectory(path) {
    if (expanded.has(path)) expanded.delete(path);
    else expanded.add(path);
    renderDirectory();
    if (expanded.has(path)) void loadDirectoryChildren(path);
  }
  async function loadDirectoryChildren(path) {
    if (pendingDirectories.has(path)) return;
    const controller = new AbortController(),
      epoch = listEpoch;
    pendingDirectories.set(path, controller);
    try {
      const value = await read(path, "files", controller, "");
      if (value && epoch === listEpoch && route?.kind === "list" && !search.value.trim()) renderDirectory();
    } catch (error) {
      if (epoch === listEpoch && route?.kind === "list" && error.name !== "AbortError") {
        const failure = node("p", "session-files-tree-status error-text", error.message);
        failure.style.setProperty("--file-depth", String(path.split("/").length + 1));
        list.append(failure);
      }
    } finally {
      if (pendingDirectories.get(path) === controller) pendingDirectories.delete(path);
    }
  }
  async function searchProject(query) {
    const normalized = query.trim();
    if (!normalized) {
      if (typeof searchSpinner !== "undefined" && searchSpinner) searchSpinner.hidden = true;
      searchMatches = null;
      renderDirectory();
      const emptyMeta =
        typeof directoryMetaText === "function"
          ? directoryMetaText(listResponse)
          : listResponse?.truncated
            ? "目录较大，仅显示前 2000 项。"
            : listResponse
              ? listResponse.files?.length
                ? `${listResponse.files.length} 项`
                : "此目录为空。"
              : "";
      message(listStatus, emptyMeta);
      return;
    }
    const epoch = ++searchEpoch;
    searchController?.abort();
    searchController = new AbortController();
    const cached = responses.get(`files::${normalized}`);
    // 首次目录尚未返回时两侧 root 都可能为空，只有真实缓存存在才可命中，避免提前搜索抛错。
    if (cached && cached.root === listResponse?.root) {
      searchMatches = cached.files || [];
      listing.location.set(cached.root, cached.git);
      renderDirectory();
      message(listStatus, cached.truncated ? "搜索结果较多，仅显示前 2000 项。" : `${searchMatches.length} 个匹配文件`);
    }
    // 搜索中通过搜索框内联微旋转环反馈，不插入状态条顶推下方文件树。
    if (typeof searchSpinner !== "undefined" && searchSpinner) searchSpinner.hidden = false;
    try {
      const value = await read("", "files", searchController, normalized);
      if (epoch !== searchEpoch || route?.kind !== "list") return;
      searchMatches = value.files || [];
      renderDirectory();
      listing.location.set(value.root, value.git);
      message(listStatus, value.truncated ? "搜索结果较多，仅显示前 2000 项。" : `${searchMatches.length} 个匹配文件`);
    } catch (error) {
      if (epoch !== searchEpoch || error.name === "AbortError") return;
      message(listStatus, error.message, true);
    } finally {
      if (epoch === searchEpoch && typeof searchSpinner !== "undefined" && searchSpinner) searchSpinner.hidden = true;
    }
  }
  function closeOwnedFilePopup() {
    const isOwned = trigger => !!trigger && screens.some(screen => screen?.contains?.(trigger));
    const pendingTrigger = typeof pendingPopup !== "undefined" ? pendingPopup?.trigger : null;
    const pendingOwned = isOwned(pendingTrigger);
    if (pendingOwned) cancelPendingPopup();
    if (typeof activePopup !== "undefined" && isOwned(activePopup?.trigger)) {
      closePopup(false, pendingOwned || !pendingTrigger ? undefined : { exceptTrigger: pendingTrigger });
    }
  }
  async function openFile(path, line = null, { recordHistory = true } = {}) {
    if (disposed || typeof path !== "string") return;
    closeOwnedFilePopup();
    const normalizedLine = Number.isSafeInteger(line) && line > 0 ? line : null;
    prepare({ kind: "file", path, line: normalizedLine }, recordHistory);
    cancelSearch();
    clearActiveLongPresses();
    ++listEpoch;
    listController?.abort();
    listing.screen.inert = true;
    if (embedded) listing.screen.hidden = true;
    show(content.screen);
    content.label.textContent = displayWorkspaceName(fileName(path));
    const saved = views.get(`file:${path}`);
    controlsScroll.reset();
    // OPT-018：标签页/独立预览窗打开 Markdown（以及本机桌面端 HTML）默认以预览模式展示；仅显式正整数行号或用户手动切换偏好才进入源码。
    preferredSourceMode = typeof saved?.sourceMode === "boolean" ? saved.sourceMode : null;
    sourceMode = normalizedLine ? true : (preferredSourceMode ?? !isPreviewableTextFile(path));
    wrap = saved?.wrap || false;
    richView = { ...saved?.richView };
    // 只有本目标的已确认预览可在复核期间显示，不能因更换设备或实例借用其他标签的片段。
    contentResponse = responses.get(`file:${path}:`) || null;
    renderedFile = path;
    content.location.set(contentResponse ? `${contentResponse.root}/${contentResponse.path}` : path, contentResponse?.git);
    if (contentResponse) {
      renderContent();
      if (!["picture", "image", "media"].includes(contentResponse?.kind)) {
        if (route?.line) focusFileSourceLine(body, route.line);
        else body.scrollTop = saved?.scroll || 0;
      }
    } else {
      // 先调用 renderContent() 彻底释放上一个文件的媒体播放/虚拟滚动/Mermaid 并隐藏旧顶部工具栏，再渲染纯骨架，防止跨文件混搭。
      renderContent();
      message(fileStatus, "");
      showFileSkeleton();
    }
    const epoch = ++fileEpoch;
    fileController?.abort();
    fileController = new AbortController();
    try {
      const value = await read(path, "file", fileController);
      if (disposed || epoch !== fileEpoch || route?.kind !== "file" || route.path !== path) return;
      const scroll = body.scrollTop;
      const nextSourceMode = value.kind === "text" && !route?.line && preferredSourceMode === null ? !isPreviewableTextFile(value.path || path) : sourceMode;
      if (value !== contentResponse || nextSourceMode !== sourceMode) {
        sourceMode = nextSourceMode;
        contentResponse = value;
        renderContent();
        if (!["picture", "image", "media"].includes(value?.kind) && !route?.line) body.scrollTop = scroll;
      }
      content.location.set(`${value.root}/${value.path}`, value.git);
      // 与 renderContent 的缺省分支一致：异步读取完成后不能再把同一原因补回顶部，造成重复提示。
      if (!["unsupported", "binary"].includes(value.kind)) {
        const largeHtmlWindow = value.kind === "textWindow" && isHtmlPreviewEnabled() && isHtmlFilePath(value.path || path);
        message(
          fileStatus,
          largeHtmlWindow
            ? value.message || "HTML 文件超过 4 MiB，已切换为分块源码查看，可点击「浏览器打开」预览完整页面。"
            : !getContext()?.workspaceFilePreview && value.truncated && value.size > 4 * 1024 * 1024
              ? `${value.message || "仅显示部分内容"}；更新 Harness 后可使用分块预览。`
              : value.message,
        );
      }
      if (route?.line) focusFileSourceLine(body, route.line);
    } catch (error) {
      if (epoch !== fileEpoch || error.name === "AbortError") return;
      if ([401, 403, 404, 409, 422].includes(error.code) || !contentResponse) {
        contentResponse = null;
        renderContent();
        if ([401, 403, 404, 409, 422].includes(error.code)) content.location.set(path);
      }
      message(fileStatus, `${contentResponse ? "正在显示上次内容：" : ""}${error.message}`, true);
      fileStatus.append(createButton({ label: "重试", variant: "text", size: "sm", onClick: () => void openFile(path, line, { recordHistory: false }) }));
    }
  }
  function resolveDocumentReference(path) {
    path = path.replaceAll("\\", "/");
    if (/^(?:[a-z]:\/|\/)/iu.test(path)) return path;
    const parts = parentPath(contentResponse?.path || renderedFile)
      .split("/")
      .filter(Boolean);
    for (const part of path.replaceAll("\\", "/").split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.length) return null;
        parts.pop();
      } else parts.push(part);
    }
    // 用户要求 harness 文件也能查看；相对链接须沿当前文件的真实根目录解析，不能落回会话项目。
    const root = contentResponse?.root;
    return root ? `${root.replace(/[\\/]$/u, "")}/${parts.join("/")}` : parts.join("/");
  }
  function renderContent() {
    releasePreview?.();
    releasePreview = null;
    releaseMermaidBlocks(body);
    body.replaceChildren();
    body.classList.toggle("session-files-wrap", wrap);
    richRange.replaceChildren();
    richRange.hidden = true;
    pageNav.replaceChildren();
    pageNav.hidden = true;
    const value = contentResponse;
    const unavailable = ["unsupported", "binary"].includes(value?.kind);
    body.classList.toggle("session-files-unavailable-content", unavailable);
    // 用户要求文件图片仅在内容区静态完整展示、不允许滚动；音视频继续直接占用剩余区域，切入媒体文件时清零遗留滚动偏移。
    const isMediaContent = ["picture", "image", "media"].includes(value?.kind);
    const htmlPreviewActive = isHtmlPreviewActive(value);
    body.classList.toggle("session-files-media-content", isMediaContent);
    body.classList.toggle("session-files-html-content", htmlPreviewActive);
    if (isMediaContent || htmlPreviewActive) {
      body.scrollTop = 0;
      body.scrollLeft = 0;
    }
    const isSpreadsheet = value?.kind === "spreadsheet",
      compact = richView.layout !== "original";
    contentControls.classList.toggle("session-files-spreadsheet-controls", isSpreadsheet);
    contentControls.hidden = !value;
    modeButton.hidden = value?.kind !== "text" || !isPreviewableTextFile(value.path || route?.path);
    refreshHtmlButton.hidden = !htmlPreviewActive;
    openBrowserHtmlButton.hidden = !(
      isHtmlPreviewEnabled() &&
      isHtmlFilePath(value?.path || route?.path) &&
      (value?.kind === "text" || value?.kind === "textWindow")
    );
    wrapButton.hidden = !isSpreadsheet && (value?.kind !== "text" || !sourceMode);
    layoutButton.hidden = !isSpreadsheet;
    layoutButton.textContent = compact ? "原始布局" : "紧凑布局";
    layoutButton.title = compact ? "切换到原始布局" : "切换到紧凑布局";
    modeButton.textContent = sourceMode ? "预览" : "源码";
    modeButton.title = sourceMode ? "切换到预览" : "切换到源码";
    wrapButton.setAttribute("aria-pressed", String(isSpreadsheet ? richView.wrap === true : wrap));
    if (!value) {
      if (body.dataset) {
        delete body.dataset.quoteFilePath;
        delete body.dataset.quoteFileOutside;
        delete body.dataset.quoteFileLang;
        delete body.dataset.quoteSheetName;
        delete body.dataset.quoteSourceThreadId;
      }
      return;
    }
    // OPT-011：向文件预览主容器写入来源元数据，供划词提取器精确识别路径、语言、来源会话，
    // 当打开项目外绝对路径（无工作区相对路径或外部 root）时标为 outside，降级为纯文本引用防止泄漏本机路径。
    const ctx = getContext?.() || {};
    const rawRelPath = typeof value.path === "string" ? value.path : "";
    const isAbsoluteTarget = /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(rawRelPath);
    const isOutside = isAbsoluteTarget || Boolean(value.outsideWorkspace);
    if (body.dataset) {
      body.dataset.quoteFilePath = isOutside ? "" : rawRelPath;
      body.dataset.quoteFileOutside = isOutside ? "true" : "false";
      body.dataset.quoteFileLang = markdownQuoteLanguage(rawRelPath);
      body.dataset.quoteSourceThreadId = typeof ctx.threadId === "string" ? ctx.threadId : "";
      if (value.kind !== "spreadsheet") delete body.dataset.quoteSheetName;
    }
    metadata.textContent =
      value.kind === "directory"
        ? [`${value.files.length} 项${value.truncated ? "+" : ""}`, "目录"].join(" · ")
        : [bytesLabel(value.size), value.format, value.width > 0 && value.height > 0 ? `${value.width}×${value.height}` : ""].filter(Boolean).join(" · ");
    message(fileStatus, unavailable ? "" : value.message);
    const invalidatePreview = status => {
      if (contentResponse !== value) return;
      responses.clear();
      contentResponse = null;
      renderContent();
      message(fileStatus, status === 401 || status === 403 ? "文件访问授权已失效" : "文件已变化或不可用，请重新打开", true);
      if (status === 401) onUnauthorized?.();
    };
    formatNav(value, pageNav, readWindow);
    if (unavailable) {
      renderUnavailableFile(value, body, {
        legacyLargeFile: !getContext()?.workspaceFilePreview && value.truncated && value.size > 4 * 1024 * 1024,
      });
    } else if (value.kind === "directory") {
      // 用户要求直接预览目录路径（含符号链接目录）时展示目录列表；沿用文件树排序、图标与条目样式，
      // 子目录在当前预览区进入，文件沿用既有打开入口，并按当前响应真实根目录解析以兼容引擎目录。
      const resolveEntryTarget = relativePath => {
        if (!value.root) return relativePath;
        return value.root.endsWith("/") || value.root.endsWith("\\") ? `${value.root}${relativePath}` : `${value.root}/${relativePath}`;
      };
      const panel = node("div", "session-files-directory-preview");
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", `目录列表：${value.path || value.root || ""}`);
      const parent = parentPath(value.path);
      if (parent) {
        const upButton = control(
          "",
          () => void openFile(resolveEntryTarget(parent)),
          "session-tools-file session-files-directory-entry session-files-directory-parent",
        );
        upButton.title = displayWorkspacePath(parent);
        const copy = node("span", "session-tools-file-copy");
        copy.append(node("strong", "session-tools-file-name", ".."));
        upButton.append(fileIcon(parent, true, false), copy, node("span", "session-files-metadata", "上级目录"));
        panel.append(upButton);
      }
      const entries = sortedFiles(value.files);
      if (!entries.length) {
        panel.append(node("p", "session-tools-status", "此目录为空。"));
      } else {
        for (const entry of entries) {
          const isFolder = entry.kind === "directory";
          const targetPath = resolveEntryTarget(entry.path);
          const itemButton = control(
            "",
            () => {
              if (isFolder) void openFile(targetPath);
              else if (embedded?.onOpenFile) embedded.onOpenFile(targetPath);
              else void openFile(targetPath);
            },
            "session-tools-file session-files-directory-entry",
          );
          itemButton.title = displayWorkspacePath(entry.path);
          itemButton.disabled = entry.kind === "unsupported";
          const copy = node("span", "session-tools-file-copy");
          copy.append(node("strong", "session-tools-file-name", displayWorkspaceName(entry.name)));
          itemButton.append(
            fileIcon(entry.path, isFolder, false),
            copy,
            node("span", "session-files-metadata", isFolder ? "文件夹" : entry.kind === "unsupported" ? "不支持预览" : bytesLabel(entry.size)),
          );
          panel.append(itemButton);
        }
      }
      if (value.truncated) {
        panel.append(node("p", "session-tools-status", "目录条目较多，仅展示前 2000 项。"));
      }
      body.append(panel);
    } else if (value.kind === "archive") {
      renderArchive(value, body);
    } else if (value.kind === "picture" || value.kind === "pdfPage") {
      releasePreview = mountPicture(value, body, invalidatePreview, openImagePreview);
    } else if (value.kind === "media") {
      releasePreview = mountFileMedia(value, body, richView, invalidatePreview, openVideoPreview);
    } else if (value.kind === "textWindow") {
      releasePreview = renderTextWindow(value, body, richRange, readWindow, route?.line);
    } else if (["spreadsheet", "document"].includes(value.kind)) {
      const rich = renderRichFilePreview(value, richView, saveView, {
        onRange: pagination => {
          richRange.replaceChildren(pagination);
          richRange.hidden = false;
        },
      });
      if (value.paging) rich.querySelector(".session-files-sheet-tabs")?.remove();
      body.append(rich);
      // renderRichFilePreview 首次 draw() 发生在挂入 body 前，挂入后立即把工作表名同步到 body.dataset 供划词引用读取。
      if (value.kind === "spreadsheet" && rich.dataset?.quoteSheetName && body.dataset) {
        body.dataset.quoteSheetName = rich.dataset.quoteSheetName;
      }
    } else if (htmlPreviewActive) {
      // OPT-018：本机桌面端 HTML 默认走独立隔离源跨源沙箱 iframe，单层滚动交由内部文档承担，
      // 保留源码切换、刷新与系统默认浏览器打开兜底。
      releasePreview = mountHtmlPreview({
        body,
        request,
        target,
        path: currentFileRequestPath(value),
        title: `${displayWorkspaceName(fileName(value.path || route?.path || "index.html"))} · HTML 预览`,
        initialVisible: panelVisible,
        onSwitchToSource: () => {
          sourceMode = true;
          preferredSourceMode = true;
          renderContent();
        },
        onOpenBrowser: openCurrentFileInBrowser,
        onUnauthorized,
      });
    } else if (value.kind === "text" && !sourceMode && isMarkdownFilePath(value.path || route?.path)) {
      const document = node("div", "markdown session-files-markdown");
      // 用户此次只限制会话正文；文件预览中的 README.md 等文档相对链接继续按当前文档目录导航。
      document.innerHTML = markdown(value.text, [], { fileDocument: true });
      for (const copy of document.querySelectorAll(".copy-code")) {
        if (copyText) copy.onclick = () => void copyText(copy.closest(".code-block").querySelector("code").textContent);
        else copy.remove();
      }
      bindLocalFileReferences(document, {
        allowFilename: true,
        openFile: (reference, line) => {
          const path = resolveDocumentReference(reference);
          if (path) {
            if (embedded?.onOpenFile) embedded.onOpenFile(path, line);
            else void openFile(path, line);
          } else message(fileStatus, "该路径超出了当前项目。", true);
        },
        openBrowser: reference => {
          const path = resolveDocumentReference(reference);
          if (path) {
            const ctx = getContext() || {};
            window.dispatchEvent(
              new CustomEvent("elves-open-local-file", {
                detail: {
                  path,
                  threadId: ctx.threadId || null,
                  projectId: ctx.projectId || null,
                },
              }),
            );
          } else message(fileStatus, "该路径超出了当前项目。", true);
        },
      });
      body.append(document);
      let activeDiagramPreview = null;
      const closeDiagramPreview = () => {
        activeDiagramPreview?.close?.();
        activeDiagramPreview = null;
      };
      const disposeDiagramPreview = () => closeDiagramPreview();
      disposeDiagramPreview.closePreview = closeDiagramPreview;
      disposeDiagramPreview.openDiagramPreview = (triggerNode, imageNode) => {
        if (disposed || typeof openImagePreview !== "function") return null;
        closeDiagramPreview();
        activeDiagramPreview = openImagePreview(triggerNode, imageNode) || null;
        return activeDiagramPreview;
      };
      releasePreview = disposeDiagramPreview;
      refreshFileDiagrams();
    } else if (value.kind === "text") {
      if (value.text.length > 128 * 1024 || value.text.split("\n", 1501).length > 1500) {
        const language = syntaxLanguage(value.path);
        releasePreview = virtualSource(body, value.text, {
          absolute: true,
          wrap,
          line: route?.line,
          decorate: (s, state) => highlightSourceLine(s, language, state),
        });
        return;
      }
      const code = node("div", "session-files-source");
      code.tabIndex = 0;
      code.setAttribute("aria-label", "文件源码，可横向滚动");
      const fragment = document.createDocumentFragment();
      const state = { blockComment: false, quote: "" };
      const language = syntaxLanguage(value.path);
      value.text.split("\n").forEach((line, index) => {
        const row = node("div", "session-files-source-line");
        row.dataset.line = index + 1;
        row.classList.toggle("session-files-selected-line", route?.line === index + 1);
        const source = node("code", "");
        source.append(line ? highlightSourceLine(line, language, state) : "\u200b");
        row.append(node("span", "session-tools-line-number", String(index + 1)), source);
        fragment.append(row);
      });
      code.append(fragment);
      body.append(code);
    } else if (value.kind === "image") {
      const source = safeInlineImageSource(value.dataUrl, { allowSvg: true });
      if (!source) {
        message(fileStatus, "图片预览数据无效，请刷新后重试。", true);
        return;
      }
      // 安全 SVG 与旧服务返回的图片也统一在内容区静态展示，点击后走同一现有图片预览弹窗。
      releasePreview = mountPicture({ ...value, resource: source }, body, invalidatePreview, openImagePreview);
    }
  }
  async function readWindow(options) {
    const old = contentResponse,
      path = route?.path,
      epoch = ++fileEpoch;
    if (!old?.fileVersion || !path) return;
    fileController?.abort();
    fileController = new AbortController();
    message(fileStatus, "正在读取…");
    try {
      const value = await read(path, "file", fileController, "", { ...options, version: old.fileVersion });
      if (disposed || epoch !== fileEpoch || route?.path !== path) return;
      contentResponse = value;
      body.scrollTop = 0;
      renderContent();
    } catch (error) {
      if (disposed || epoch !== fileEpoch || error.name === "AbortError") return;
      if ([401, 403, 404, 409, 422].includes(error.code)) {
        contentResponse = null;
        responses.clear();
        renderContent();
      }
      message(fileStatus, error.message, true);
      if (error.code !== 401)
        fileStatus.append(
          createButton({
            label: "重新打开",
            variant: "text",
            size: "sm",
            onClick: () => void openFile(path, null, { recordHistory: false }),
          }),
        );
    }
  }
  function renderSpreadsheetControlsChange() {
    const previous = body.querySelector(".session-files-table-scroll");
    const top = previous?.scrollTop || 0,
      left = previous?.scrollLeft || 0;
    renderContent();
    const next = body.querySelector(".session-files-table-scroll");
    if (next) {
      next.scrollTop = top;
      next.scrollLeft = left;
    }
    saveView();
  }
  function finishExit({ restoreFocus = pendingRestoreFocus } = {}) {
    if (route || disposed) return;
    const returning = !!returnView;
    cancelAllScreenExits();
    for (const { screen } of [listing, content]) screen.hidden = true;
    if (inertLocked) {
      inertLocked = false;
      releaseWorkspaceInertLock(lockOwner);
    }
    setOverlay(false);
    resetBackPending();
    if (returnView?.key === contextKey && returnView.messages?.isConnected) returnView.messages.scrollTop = returnView.scroll;
    returnView = null;
    if (!embedded && returning && restoreFocus && isAvailable()) restoreMobileScreenFocus(trigger, workspace);
  }
  function clearCurrentFileRoute() {
    if (embedded || history.state?.[historyKey]?.owner !== navigationOwner) return;
    const state = stripRelatedReturnToParent({ ...history.state });
    delete state[historyKey];
    try {
      history.replaceState(state, "", location.href);
    } catch {}
  }
  function hideAll(immediate = false, { restoreFocus = !immediate } = {}) {
    // 先关闭预览弹窗触发 onStop 回写最新媒体进度，再保存视图状态，避免丢失弹窗内观看进度。
    closeOwnedFilePopup();
    resetBackPending();
    releasePreview?.closePreview?.();
    saveView();
    cancelSearch();
    clearActiveLongPresses();
    route = null;
    ++fileEpoch;
    ++listEpoch;
    fileController?.abort();
    listController?.abort();
    pendingRestoreFocus = restoreFocus;
    if (immediate || embedded) {
      cancelAllScreenExits();
      for (const screen of screens) hide(screen, { animate: false });
      clearCurrentFileRoute();
      finishExit({ restoreFocus });
      return;
    }
    let remaining = 0;
    const onScreenExited = () => {
      remaining -= 1;
      if (remaining <= 0) finishExit({ restoreFocus });
    };
    const activeHandles = [];
    for (const screen of screens) {
      // 若子屏（如刚从文件详情返回列表的 content.screen）已在 165ms 滑出退场中，不中断其动画以免闪烁消失，
      // 直接挂载完成回调等待全部在途退场收尾后再释放底层 inert。
      const existing = screenExitHandles.get(screen);
      if (existing?.active) {
        remaining += 1;
        activeHandles.push(existing);
        existing.afterFinish(onScreenExited);
        continue;
      }
      const handle = hide(screen, {
        animate: true,
        onFinish: finishedHandle => {
          if (finishedHandle?.active) onScreenExited();
        },
      });
      if (handle.active) {
        remaining += 1;
        activeHandles.push(handle);
      }
    }
    if (activeHandles.length === 0) finishExit({ restoreFocus });
  }
  function back() {
    if (!route || disposed || backPending) return;
    if (embedded) {
      embedded.onClose();
      return;
    }
    const preview = document.querySelector("#image-preview-dialog[open], #video-preview-dialog[open]");
    if (preview) {
      preview.close();
      return;
    }
    saveView();
    if (history.state?.[historyKey]?.owner === navigationOwner) {
      // 同步防重入锁：异步 popstate 未到达前阻止快速连点返回/连按 Esc 多次 history.back() 穿透主会话。
      backPending = true;
      const activeScreen = route.kind === "file" ? content.screen : listing.screen;
      const btn = activeScreen.querySelector?.(".session-tools-back");
      if (btn) btn.disabled = true;
      try {
        history.back();
      } catch {
        resetBackPending();
      }
    } else hideAll();
  }
  function pop(event) {
    if (embedded || !isAvailable()) return;
    resetBackPending();
    const next = event.state?.[historyKey];
    if (next?.owner !== navigationOwner || next.context !== contextKey) {
      if (route) hideAll();
      return;
    }
    if (next.kind === "file") void openFile(next.path, next.line, { recordHistory: false });
    else if (next.kind === "list") void openDirectory(next.path, { recordHistory: false });
  }
  function key(event) {
    if (!route || disposed || embedded || !isAvailable() || backPending || event.isComposing || document.querySelector("dialog[open]")) return;
    if (event.key === "Escape") {
      if (typeof activePopup !== "undefined" && activePopup) return;
      // OPT-011：划词浮动条、移动端选区条或活跃引用预览浮层打开时，礼让全局 Esc 仲裁先关闭浮层，不直接退出文件全屏页（均排除 120ms .is-closing 淡出态防吞键）。
      if (
        document.querySelector(
          ".quote-preview-popover:not(.is-closing), .quote-selection-toolbar:not([hidden]):not(.is-closing), .quote-mobile-bar:not([hidden])",
        )
      )
        return;
      if (cancelPendingPopup()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      back();
    }
    if (event.key === "Tab") {
      if ((typeof activePopup !== "undefined" && activePopup) || hasTopModalOrPopup()) return;
      const screen = route.kind === "file" ? content.screen : listing.screen;
      trapMobileScreenTabFocus(screen, event);
    }
  }
  function nativeBack(event) {
    if (!route || disposed || embedded || !isAvailable() || backPending || event.defaultPrevented || hasTopModalOrPopup()) return;
    event.preventDefault();
    back();
  }
  function markdownReady() {
    if (route?.kind === "file" && contentResponse?.kind === "text" && !sourceMode && isMarkdownFilePath(contentResponse?.path || route?.path))
      withStableMessageLayout(body, renderContent);
  }
  function refreshFileDiagrams() {
    if (disposed || route?.kind !== "file" || contentResponse?.kind !== "text" || sourceMode || !isMarkdownFilePath(contentResponse?.path || route?.path))
      return;
    // 用户要求文件 Markdown 与会话共用 Mermaid；按文件滚动区延迟渲染，主题变化只换图，不重建正文或跳动阅读位置。
    // 点击文件内流程图/Mermaid 图表同步复用共享媒体预览容器（#image-preview-dialog），并在切换/隐藏来源标签时关闭弹窗。
    const onPreview =
      typeof releasePreview === "function" && typeof releasePreview.openDiagramPreview === "function" ? releasePreview.openDiagramPreview : undefined;
    renderMermaidBlocks(body, undefined, change => withStableMessageLayout(body, change), onPreview);
  }
  const diagramThemeObserver = typeof MutationObserver === "function" ? new MutationObserver(refreshFileDiagrams) : null;
  diagramThemeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchEpoch++;
    searchController?.abort();
    searchTimer = setTimeout(() => void searchProject(search.value), 180);
    if (!search.value.trim()) {
      if (typeof searchSpinner !== "undefined" && searchSpinner) searchSpinner.hidden = true;
      searchMatches = null;
      message(listStatus, directoryMetaText(listResponse));
      renderDirectory();
    } else {
      // 搜索防抖期间同步点亮搜索框内联微旋转环，不在常驻元信息栏重复写“正在搜索项目文件…”。
      if (typeof searchSpinner !== "undefined" && searchSpinner) searchSpinner.hidden = false;
      renderDirectory();
    }
  });
  document.addEventListener("keydown", key, true);
  window.addEventListener("popstate", pop, true);
  window.addEventListener("elves-native-back", nativeBack);
  window.addEventListener("elves-markdown-ready", markdownReady);
  updateContext();
  return {
    open: () => openDirectory(currentDirectory),
    openFile,
    updateContext,
    close: ({ restoreFocus = false } = {}) => hideAll(true, { restoreFocus }),
    // 切换右侧标签、收起面板或切走会话时关闭该文件标签打开的预览弹窗，并同步通知 HTML 预览 LRU 池更新可见态。
    setVisible(value) {
      panelVisible = Boolean(value);
      if (!panelVisible) {
        closeOwnedFilePopup();
        clearActiveLongPresses();
        releasePreview?.closePreview?.();
      }
      releasePreview?.setVisible?.(panelVisible);
    },
    dispose() {
      if (disposed) return;
      cancelSearch();
      diagramThemeObserver?.disconnect();
      controlsScroll.dispose();
      searchControl.dispose();
      releasePreview?.();
      releasePreview = null;
      hideAll(true);
      setOverlay(false);
      disposed = true;
      for (const screen of screens) cancelMobileScreenExit(screen);
      if (inertLocked) {
        inertLocked = false;
        releaseWorkspaceInertLock(lockOwner);
      }
      clearActiveLongPresses();
      for (const controller of controllers) controller.abort();
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("popstate", pop, true);
      window.removeEventListener("elves-native-back", nativeBack);
      window.removeEventListener("elves-markdown-ready", markdownReady);
      if (history.state?.[historyKey]?.owner === navigationOwner) {
        const state = { ...history.state };
        delete state[historyKey];
        history.replaceState(state, "", location.href);
      }
      for (const screen of screens) screen.remove();
      responses.clear();
      views.clear();
    },
  };
}
