// 实时事件同步状态：已通知的状态与 Token 用量版本，以及延迟重载与侧栏刷新调度。

import { notice } from "../ui/host-hooks";
import { loadSidebar, reloadThread } from "../core/actions";
import { readMainSessionState } from "../core/pane-registry";
import { getPageLeaving, session } from "../core/state";
import { privateInputScope } from "../session/capabilities";
import { foregroundReadGeneration, refreshTimer, setRefreshTimer, setSidebarTimer, sidebarTimer } from "../session/connection-state";
import { threadDeleted } from "../sidebar/deletion-state";

export let pendingPassiveReadThreadId: any = null,
  pendingOpenReadVersion: any = null;
export function setPendingPassiveReadThreadId(value?: any): any {
  return (pendingPassiveReadThreadId = typeof value === "string" && value ? value : null);
}
export function setPendingOpenReadVersion(value?: any): any {
  return (pendingOpenReadVersion = Number.isInteger(value) ? value : null);
}
export function resetNotifiedPassiveState(): any {
  pendingPassiveReadThreadId = null;
  pendingOpenReadVersion = null;
}
let emptyTurnReload: any = null;
export function scheduleReload(emptyTurn: any = null): any {
  if (refreshTimer) {
    // 停止、补缺、重连等其他理由也要求重读时，不能被压缩小事件取消。
    if (!emptyTurn || emptyTurn.threadId !== emptyTurnReload?.threadId || emptyTurn.turnId !== emptyTurnReload?.turnId) emptyTurnReload = null;
    return;
  }
  emptyTurnReload = emptyTurn;
  setRefreshTimer(
    setTimeout(() => {
      setRefreshTimer(null);
      const check: any = emptyTurnReload;
      emptyTurnReload = null;
      // Codex 可能先发空 turn/started，再发原生压缩 item；在原有刷新时间点检查，不为完整的压缩行重读历史。
      if (check && check.threadId === readMainSessionState().selectedId) {
        const items: any = readMainSessionState().turns.get(check.turnId)?.items;
        if (items?.length === 1 && items[0].type === "contextCompaction") return;
      }
      const id: any = readMainSessionState().selectedId,
        version: any = readMainSessionState().selectionVersion,
        scope: any = privateInputScope(session),
        generation: any = foregroundReadGeneration;
      void reloadThread().catch((error: any) => {
        // 用户要求删除成功提示不被迟到错误覆盖；错误传播期间也可能切换会话或授权，展示前须再次核对。
        if (
          !getPageLeaving() &&
          id &&
          readMainSessionState().selectedId === id &&
          version === readMainSessionState().selectionVersion &&
          generation === foregroundReadGeneration &&
          scope === privateInputScope(session) &&
          !threadDeleted(id) &&
          error?.name !== "AbortError"
        )
          notice(error.message, true);
      });
    }, 450),
  );
}
export function scheduleSidebarRefresh(): any {
  clearTimeout(sidebarTimer);
  setSidebarTimer(setTimeout(() => void loadSidebar(null, { fresh: true }).catch(() => {}), 1200));
}
