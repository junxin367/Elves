// 当前主会话与侧栏列表行的一致性复核：只做判定，不读网络、不碰 DOM，由侧栏刷新后调用。
//
// 用户要求（AGY-007）：先在 Elves 打开会话、之后才被 CLI 占用时，列表行已显示占用，
// 已打开的会话内容区也要同步显示“已在另一个应用中打开”，释放时同样同步。主会话没有独立详情轮询，
// 输入区只读详情里的 externalWriter，所以要在列表发现差异时安排一次权威详情重读，且所有实例共用。
// 用户要求（AGY-008 遗留）：外部 CLI 在已打开的 AGY 会话里继续或回退后，列表行的 updatedAt 会先于详情推进，
// 此时也要静默重读；后端读取详情时才会同步原生转录，不重读就发现不了外部变化。

// 占用持续不一致时，距上一次补读至少间隔多久才允许再补读最后 1 次；列表刷新周期更长时以刷新周期为准。
export const OWNERSHIP_RETRY_DELAY_MS = 3000;

function finiteTimestamp(value: any): number | null {
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function createSelectedThreadReconciler({ now = () => Date.now() }: { now?: () => number } = {}) {
  let record: any = null;
  return {
    // 返回 { reload, reason }；reason 为 "ownership" 或 "content"。
    // row: { externalWriter, updatedAt(毫秒或 null) }；thread: { id, externalWriter }；
    // active: 当前会话正在执行；busy: 页面隐藏、选择中、已有读取在途等不宜再触发读取的状态；
    // contentReconcile: 是否对该会话启用内容过期重读。
    evaluate({ scope, id, row, thread, active = false, busy = false, contentReconcile = false }: any) {
      const none = { reload: false, reason: "" };
      if (!id || !row || !thread || thread.id !== id) return none;
      const key = `${scope ?? ""}|${id}`;
      if (record?.key !== key) {
        // 刚选中或换了会话：详情刚读完，把当前列表值当基线，不立即重读。
        record = {
          key,
          rowUpdatedAt: finiteTimestamp(row.updatedAt),
          wasActive: !!active,
          ownershipKey: "",
          ownershipAttempts: 0,
          ownershipAt: 0,
        };
        return none;
      }
      let reason = "";
      // 一、占用：两边都是明确布尔值才比较；null/缺失表示探测失败或旧后端，不能当作已占用或已释放。
      if (typeof row.externalWriter === "boolean" && typeof thread.externalWriter === "boolean") {
        if (row.externalWriter === thread.externalWriter) {
          record.ownershipKey = "";
          record.ownershipAttempts = 0;
        } else {
          const valueKey = row.externalWriter ? "owned" : "released";
          if (record.ownershipKey !== valueKey) {
            record.ownershipKey = valueKey;
            record.ownershipAttempts = 0;
          }
          // 详情与列表持续不一致时（占用探测缓存或实例口径差异）同一列表值最多补读 1 次，
          // 避免每个刷新周期都重读；以详情为准，它同时决定发送、编辑等写保护。
          const retryReady = record.ownershipAttempts === 1 && now() - record.ownershipAt >= OWNERSHIP_RETRY_DELAY_MS;
          if (!busy && (record.ownershipAttempts === 0 || retryReady)) {
            record.ownershipAttempts += 1;
            record.ownershipAt = now();
            reason = "ownership";
          }
        }
      }
      // 二、内容：列表 updatedAt 相比上次刷新推进，且本会话自己没有在执行，才视为外部变化。
      // 本会话执行期间后端 updatedAt 随每个事件推进，执行刚结束的第一次刷新也要吸收，不能重读。
      const rowUpdatedAt = finiteTimestamp(row.updatedAt);
      if (rowUpdatedAt != null) {
        const advanced = record.rowUpdatedAt != null && rowUpdatedAt > record.rowUpdatedAt;
        if (record.rowUpdatedAt == null || !advanced) {
          if (record.rowUpdatedAt == null) record.rowUpdatedAt = rowUpdatedAt;
        } else if (active || record.wasActive) {
          record.rowUpdatedAt = rowUpdatedAt;
        } else if (!busy) {
          record.rowUpdatedAt = rowUpdatedAt;
          if (contentReconcile && !reason) reason = "content";
        }
        // busy 时保留旧基线，下一次刷新再判断，不丢失外部变化。
      }
      record.wasActive = !!active;
      return reason ? { reload: true, reason } : none;
    },
    reset() {
      record = null;
    },
  };
}
