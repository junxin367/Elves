// UI-043：流式表格已提交行列宽锁定工具（纯 CSSOM 操作，零内联属性字符串，满足生产 CSP 与零 style 门禁）：
// 1. 流式写入新行时（committedRows >= 1），临时隐藏尚未写完的 activeRow，去锁测量表头与已完成行的自然列宽，
//    再写入动态 <colgroup data-stream-col-lock> 与 table-layout: fixed，防止半行空 <td> 触发列宽反向拉锯；
// 2. 仅在 committedRows.length、表头或容器宽度变化时重测；流式结束或冻结进入 settledBlocks 时移除 <colgroup> 与内联宽归还原生 auto，
//    确保终态排版与整页冷重载 1:1 一致。

const STREAM_COL_LOCK_ATTR = "data-stream-col-lock";
// 每条活跃行状态：undefined=未探测，>0=上次探测未重平衡时的行高，-1=已完成本行唯一 1 次容器内重平衡。
const activeRowRebalanceState = new WeakMap<HTMLTableRowElement, number>();
const queryColLock = (table: HTMLTableElement) => table.querySelector(`:scope > colgroup[${STREAM_COL_LOCK_ATTR}]`);
const queryActiveRow = (tbody: HTMLTableSectionElement | null) =>
  tbody?.querySelector<HTMLTableRowElement>(':scope > tr[data-table-active-row="true"]') ?? null;
const rectHeight = (el: Element) => el.getBoundingClientRect().height;

/** 清除流式列宽锁，归还浏览器原生 table-layout: auto。 */
export function unlockStreamingTableColumns(table: HTMLTableElement | null): void {
  if (!table) return;
  queryColLock(table)?.remove();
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

function measureTableColumns(table: HTMLTableElement, thead: HTMLTableSectionElement): readonly [readonly number[], number] | null {
  const ths = [...thead.querySelectorAll<HTMLTableCellElement>("tr:first-child > th")];
  if (ths.length === 0) return null;
  const colWidths = ths.map(th => th.getBoundingClientRect().width);
  const tableWidth = table.getBoundingClientRect().width;
  return tableWidth > 0 && colWidths.every(w => Number.isFinite(w) && w > 0) ? [colWidths, tableWidth] : null;
}

/**
 * 流式活跃行输出期表格列宽锁维护（R36-1 / UI-043 & 阶段 3.6 补修 B2 用户选定方案 A）：
 * 1. 未满宽表（`prevW < containerWidth - 2`）：在容器余量与自然增幅预算内，按比例将增长列单调上调（总宽夹紧 `containerWidth`，任意列宽 `Δ >= 0`）；
 * 2. 已满宽表（`prevW >= containerWidth - 2`）：
 *    - 半行空单元格期（`!trailingCellFilled`）或本活跃行已重平衡过（状态 `-1`）直接返回，严守原列锁与单行最多 1 次重平衡；
 *    - 同高帧跳过避免冗余拆装重排；仅当全列已填满且旧窄锁宽导致活跃行与整张表均显著增高（`lockedHeight > 44 && autoHeight < lockedHeight - 1 && autoTableHeight < lockedTableHeight - 1`）
 *      且原生自然宽未超容器（`nextW <= containerWidth + 1`）时，于容器宽内一次性重平衡列宽，绝不撑超 `containerWidth` 闪出横向滚动条。
 */
function withLockedContainerHeight<T>(container: HTMLDivElement, run: () => T): T {
  if (typeof container.getBoundingClientRect !== "function" || !container.style) return run();
  const lockedHeight = rectHeight(container);
  const prevMinHeight = container.style.getPropertyValue("min-height");
  if (lockedHeight > 0) {
    // 同步测量列宽时会临时解锁表格或隐藏活跃行，锁定外层滚动容器最小高度防止总 scrollHeight 瞬态缩短触发浏览器回夹主会话 scrollTop。
    container.style.setProperty("min-height", `${lockedHeight.toFixed(2)}px`);
  }
  try {
    return run();
  } finally {
    if (prevMinHeight) container.style.setProperty("min-height", prevMinHeight);
    else container.style.removeProperty("min-height");
  }
}

export function expandTableLockForOverflowingActiveRow(
  container: HTMLDivElement | null,
  table: HTMLTableElement | null,
  thead: HTMLTableSectionElement | null,
  tbody: HTMLTableSectionElement | null,
  trailingCellFilled: boolean,
): void {
  if (!container || !table || !thead || !tbody || !queryColLock(table)) return;
  const containerWidth = container.clientWidth;
  const activeTr = containerWidth > 0 ? queryActiveRow(tbody) : null;
  if (!activeTr) return;
  const prev = measureTableColumns(table, thead);
  if (!prev || prev[0].length < 2) return;
  const [prevCols, prevW] = prev;
  const isUnderContainer = prevW < containerWidth - 2;

  // 用户选定方案 A（2026-12-30）+ Carbon #1 / Neon P5：
  // 已满宽表在半行空列、已完成 1 次重平衡（-1）或同高帧直接返回，单行严格 <= 1 次重平衡且零冗余同步重排。
  const prevState = !isUnderContainer ? activeRowRebalanceState.get(activeTr) : undefined;
  if (!isUnderContainer && (!trailingCellFilled || prevState === -1)) return;
  const lockedHeight = !isUnderContainer ? rectHeight(activeTr) : 0;
  if (!isUnderContainer) {
    if (!(lockedHeight > 44) || (prevState !== undefined && Math.abs(lockedHeight - prevState) <= 1)) return;
    activeRowRebalanceState.set(activeTr, lockedHeight);
  }
  const lockedTableHeight = !isUnderContainer ? rectHeight(table) : 0;
  const restore = () => applyColumnLockSnapshot(table, thead, prevCols, prevW);

  withLockedContainerHeight(container, () => {
    unlockStreamingTableColumns(table);
    const autoHeight = !isUnderContainer ? rectHeight(activeTr) : 0;
    const autoTableHeight = !isUnderContainer ? rectHeight(table) : 0;
    const next = measureTableColumns(table, thead);
    if (!next || next[0].length !== prevCols.length) {
      restore();
      return;
    }
    const [nextCols, nextW] = next;

    let sumPositiveDelta = 0;
    let hasSignificantGrowth = false;
    const positiveDeltas = prevCols.map((w, i) => {
      const delta = Math.max(0, nextCols[i]! - w);
      if (delta > 1) hasSignificantGrowth = true;
      sumPositiveDelta += delta;
      return delta;
    });

    if (!isUnderContainer) {
      if (hasSignificantGrowth && autoHeight < lockedHeight - 1 && autoTableHeight < lockedTableHeight - 1 && nextW <= containerWidth + 1) {
        activeRowRebalanceState.set(activeTr, -1);
        applyColumnLockSnapshot(table, thead, nextCols, Math.min(containerWidth, nextW));
      } else {
        restore();
      }
      return;
    }

    const tableGrowthBudget = Math.min(Math.max(0, containerWidth - prevW), Math.max(0, nextW - prevW));
    if (!hasSignificantGrowth || !(sumPositiveDelta > 0) || !(tableGrowthBudget > 1)) {
      restore();
      return;
    }

    const scale = Math.min(1, tableGrowthBudget / sumPositiveDelta);
    applyColumnLockSnapshot(
      table,
      thead,
      prevCols.map((w, i) => w + positiveDeltas[i]! * scale),
      Math.min(containerWidth, prevW + sumPositiveDelta * scale),
    );
  });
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

  return withLockedContainerHeight(container, () => {
    const activeTr = queryActiveRow(tbody);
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
      applyColumnLockSnapshot(table, thead, measured[0], measured[1]);
      return containerWidth;
    } finally {
      if (activeTr) {
        if (prevActiveDisplay) activeTr.style.setProperty("display", prevActiveDisplay);
        else activeTr.style.removeProperty("display");
      }
    }
  });
}
