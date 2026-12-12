// 实时事件同步状态：已通知的状态与 Token 用量版本，以及延迟重载与侧栏刷新调度。

import { notice } from "../../ui/notice.js";
import { loadSidebar, reloadThread } from "../../core/actions.js";
import { readMainSessionState } from "../../core/pane-registry.js";
import { getPageLeaving, session } from "../../core/state.js";
import { privateInputScope } from "../session/capabilities.js";
import { foregroundReadGeneration, refreshTimer, setRefreshTimer, setSidebarTimer, sidebarTimer } from "../session/connection-state.js";
import { threadDeleted } from "../sidebar/deletion-state.js";

export let pendingPassiveReadThreadId = null,
  pendingOpenReadVersion = null;
export function setPendingPassiveReadThreadId(value) {
  return (pendingPassiveReadThreadId = typeof value === "string" && value ? value : null);
}
export function setPendingOpenReadVersion(value) {
  return (pendingOpenReadVersion = Number.isInteger(value) ? value : null);
}
export function resetNotifiedPassiveState() {
  pendingPassiveReadThreadId = null;
  pendingOpenReadVersion = null;
}
let emptyTurnReload = null;
export function scheduleReload(emptyTurn = null) {
  if (refreshTimer) {
    // 停止、补缺、重连等其他理由也要求重读时，不能被压缩小事件取消。
    if (!emptyTurn || emptyTurn.threadId !== emptyTurnReload?.threadId || emptyTurn.turnId !== emptyTurnReload?.turnId)
      emptyTurnReload = null;
    return;
  }
  emptyTurnReload = emptyTurn;
  setRefreshTimer(
    setTimeout(() => {
      setRefreshTimer(null);
      const check = emptyTurnReload;
      emptyTurnReload = null;
      // Codex 可能先发空 turn/started，再发原生压缩 item；在原有刷新时间点检查，不为完整的压缩行重读历史。
      if (check && check.threadId === readMainSessionState().selectedId) {
        const items = readMainSessionState().turns.get(check.turnId)?.items;
        if (items?.length === 1 && items[0].type === "contextCompaction") return;
      }
      const id = readMainSessionState().selectedId,
        version = readMainSessionState().selectionVersion,
        scope = privateInputScope(session),
        generation = foregroundReadGeneration;
      void reloadThread().catch(error => {
        // 用户要求删除成功提示不被迟到错误覆盖；错误传播期间也可能切换会话或授权，展示前须再次核对。
        if (
          !getPageLeaving() &&
          id &&
          readMainSessionState().selectedId === id &&
          version === readMainSessionState().selectionVersion &&
          generation === foregroundReadGeneration &&
          scope === privateInputScope(session) &&
          !threadDeleted(id)
        )
          notice(error.message, true);
      });
    }, 450),
  );
}
export function scheduleSidebarRefresh() {
  clearTimeout(sidebarTimer);
  setSidebarTimer(setTimeout(() => void loadSidebar(null, { fresh: true }).catch(() => {}), 1200));
}
