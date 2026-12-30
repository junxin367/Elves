// UI-043：流式表格已提交行列宽锁定工具（纯 CSSOM 操作，零内联属性字符串，满足生产 CSP 与零 style 门禁）：
// 1. 流式写入新行时（committedRows >= 1），临时隐藏尚未写完的 activeRow，去锁测量表头与已完成行的自然列宽，
//    再写入动态 <colgroup data-stream-col-lock> 与 table-layout: fixed，防止半行空 <td> 触发列宽反向拉锯；
// 2. 仅在 committedRows.length、表头或容器宽度变化时重测；流式结束或冻结进入 settledBlocks 时移除 <colgroup> 与内联宽归还原生 auto，
//    确保终态排版与整页冷重载 1:1 一致。

const STREAM_COL_LOCK_ATTR = "data-stream-col-lock";

/** 清除流式列宽锁，归还浏览器原生 table-layout: auto。 */
export function unlockStreamingTableColumns(table: HTMLTableElement | null): void {
  if (!table) return;
  const existing = table.querySelector(`:scope > colgroup[${STREAM_COL_LOCK_ATTR}]`);
  if (existing) existing.remove();
  table.style.removeProperty("table-layout");
  table.style.removeProperty("width");
  table.style.removeProperty("min-width");
}

/**
 * 判断流式表格活跃行（trInnerHtml）的最后一列 <td> 是否已有非空白内容：
 * - 右侧仍有空 <td>（返回 false）时，必须隐藏 activeRow 仅按已提交行锁死列宽，避免空 <td> 触发列宽反向拉锯；
 * - 全行所有列均已有内容（返回 true）时，已无空 <td> 干扰，可同步纳入 activeRow 顺滑校准末列宽，避免窄屏末列被旧窄宽硬挤多折 1 行并在提交时回缩。
 */
export function isActiveRowTrailingCellFilled(trInnerHtml: string | undefined): boolean {
  if (!trInnerHtml) return false;
  const lastTdStart = trInnerHtml.lastIndexOf("<td");
  if (lastTdStart < 0) return false;
  const openEnd = trInnerHtml.indexOf(">", lastTdStart);
  if (openEnd < 0) return false;
  const closeStart = trInnerHtml.indexOf("</td>", openEnd + 1);
  const inner = closeStart >= 0 ? trInnerHtml.slice(openEnd + 1, closeStart) : trInnerHtml.slice(openEnd + 1);
  return inner.replace(/<[^>]+>/gu, "").trim().length > 0;
}

function applyColumnLockSnapshot(table: HTMLTableElement, thead: HTMLTableSectionElement, colWidths: readonly number[], tableWidth: number): void {
  const colGroup = document.createElement("colgroup");
  colGroup.setAttribute(STREAM_COL_LOCK_ATTR, "true");
  for (let i = 0; i < colWidths.length; i += 1) {
    const col = document.createElement("col");
    col.style.setProperty("width", `${colWidths[i]!.toFixed(2)}px`);
    colGroup.appendChild(col);
  }
  table.insertBefore(colGroup, thead);
  table.style.setProperty("table-layout", "fixed");
  table.style.setProperty("width", `${tableWidth.toFixed(2)}px`);
}

function measureTableColumns(
  table: HTMLTableElement,
  thead: HTMLTableSectionElement,
): { readonly colWidths: readonly number[]; readonly tableWidth: number } | null {
  const ths = [...thead.querySelectorAll<HTMLTableCellElement>("tr:first-child > th")];
  if (ths.length === 0) return null;
  const colWidths = ths.map(th => th.getBoundingClientRect().width);
  const tableWidth = table.getBoundingClientRect().width;
  return tableWidth > 0 && colWidths.every(w => Number.isFinite(w) && w > 0) ? { colWidths, tableWidth } : null;
}

/**
 * 流式活跃行输出期单调扩宽表格列宽锁（R36-1 / UI-043）：
 * 1. 未满宽表（`prev.tableWidth < containerWidth - 2`）：在容器余量与自然增幅预算内，按比例将增长列单调上调（总宽夹紧 `containerWidth`，任意列宽 `Δ >= 0`）；
 * 2. 已满宽表（`prev.tableWidth >= containerWidth - 2`）：仅当末列已填满且旧窄锁宽将活跃行挤折增高（`trailingCellFilled && lockedHeight > 44 && autoHeight < lockedHeight - 1`）时，
 *    依托 `.table-scroll { overflow: auto }` 仅对增长列单调补齐正增量（`prevW + positiveDeltas[i]`，绝不缩窄其他列），既守住活跃行 `Δ >= 0` 又消除手机窄屏提交瞬间回缩。
 */
export function expandTableLockForOverflowingActiveRow(
  container: HTMLDivElement | null,
  table: HTMLTableElement | null,
  thead: HTMLTableSectionElement | null,
  tbody: HTMLTableSectionElement | null,
  trailingCellFilled: boolean,
): void {
  if (!container || !table || !thead || !tbody) return;
  if (!table.querySelector(`:scope > colgroup[${STREAM_COL_LOCK_ATTR}]`)) return;
  const containerWidth = container.clientWidth;
  if (!(containerWidth > 0)) return;
  const activeTr = tbody.querySelector<HTMLTableRowElement>(':scope > tr[data-table-active-row="true"]');
  if (!activeTr) return;
  const prev = measureTableColumns(table, thead);
  if (!prev || prev.colWidths.length < 2) return;

  const isUnderContainer = prev.tableWidth < containerWidth - 2;
  const lockedHeight = activeTr.getBoundingClientRect().height;
  if (!isUnderContainer && !(trailingCellFilled && lockedHeight > 44)) return;

  unlockStreamingTableColumns(table);
  const autoHeight = activeTr.getBoundingClientRect().height;
  const next = measureTableColumns(table, thead);

  if (!next || next.colWidths.length !== prev.colWidths.length) {
    applyColumnLockSnapshot(table, thead, prev.colWidths, prev.tableWidth);
    return;
  }

  let sumPositiveDelta = 0;
  let hasSignificantGrowth = false;
  const positiveDeltas = prev.colWidths.map((prevW, i) => {
    const delta = Math.max(0, next.colWidths[i]! - prevW);
    if (delta > 1) hasSignificantGrowth = true;
    sumPositiveDelta += delta;
    return delta;
  });

  if (!isUnderContainer) {
    if (hasSignificantGrowth && autoHeight < lockedHeight - 1 && sumPositiveDelta > 0) {
      const updatedWidths = prev.colWidths.map((prevW, i) => prevW + positiveDeltas[i]!);
      applyColumnLockSnapshot(table, thead, updatedWidths, prev.tableWidth + sumPositiveDelta);
    } else {
      applyColumnLockSnapshot(table, thead, prev.colWidths, prev.tableWidth);
    }
    return;
  }

  const tableGrowthBudget = Math.min(Math.max(0, containerWidth - prev.tableWidth), Math.max(0, next.tableWidth - prev.tableWidth));
  if (!hasSignificantGrowth || !(sumPositiveDelta > 0) || !(tableGrowthBudget > 1)) {
    applyColumnLockSnapshot(table, thead, prev.colWidths, prev.tableWidth);
    return;
  }

  const scale = Math.min(1, tableGrowthBudget / sumPositiveDelta);
  const updatedWidths = prev.colWidths.map((prevW, i) => prevW + positiveDeltas[i]! * scale);
  const updatedTableWidth = Math.min(containerWidth, prev.tableWidth + sumPositiveDelta * scale);
  applyColumnLockSnapshot(table, thead, updatedWidths, updatedTableWidth);
}

/**
 * 同步测量自然列宽并锁定表列宽；返回测量时的容器 clientWidth（不可测量时返回 null）。
 */
export function lockStreamingTableColumns(
  container: HTMLDivElement | null,
  table: HTMLTableElement | null,
  thead: HTMLTableSectionElement | null,
  tbody: HTMLTableSectionElement | null,
): number | null {
  if (!container || !table || !thead) return null;
  const containerWidth = container.clientWidth;
  if (!(containerWidth > 0)) return null;

  const activeTr = tbody?.querySelector<HTMLTableRowElement>(':scope > tr[data-table-active-row="true"]') ?? null;
  const prevActiveDisplay = activeTr ? activeTr.style.getPropertyValue("display") : "";
  if (activeTr) {
    activeTr.style.setProperty("display", "none");
  }

  try {
    unlockStreamingTableColumns(table);
    const measured = measureTableColumns(table, thead);
    if (!measured) return containerWidth;
    // R36-1（UI-043）：首行提交后无论表格当前占比多少（含 65%～95% 区间），一律挂 <colgroup data-stream-col-lock> 与 table-layout: fixed，
    // 防止后续行半截输出引发单列大幅暴缩；容器余量内增长交由 expandTableLockForOverflowingActiveRow 单调上调。
    applyColumnLockSnapshot(table, thead, measured.colWidths, measured.tableWidth);
    return containerWidth;
  } finally {
    if (activeTr) {
      if (prevActiveDisplay) activeTr.style.setProperty("display", prevActiveDisplay);
      else activeTr.style.removeProperty("display");
    }
  }
}
