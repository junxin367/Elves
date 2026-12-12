// 输入区浮层协调：跨所有已挂载会话面板（主面板 + 侧边面板）统一收起菜单、适配视口与审批区，零全局 #id 查找。

import { activePopup, fitPopup } from "../../ui/popup.js";
import {
  closeAllPaneMenus,
  getAllRegisteredConversationPanes,
  getMainPaneComposer,
  getMainPaneRef,
  refitAllPaneMenus,
} from "../../core/pane-registry.js";
import { fitClaudeUsageTip } from "./claude-usage.js";
import { fitFloatingApprovalArea } from "./composer-rules.js";
import { closeContextUsageTip, fitComposerMetrics, fitContextUsageTip } from "./metrics.js";
import { fitGoalEditor } from "../goal/state.js";

export function closeComposerMenus({ keepContextUsage = false, exceptPane = null } = {}) {
  closeAllPaneMenus({ keepContextUsage, exceptPane });
  if (!keepContextUsage) closeContextUsageTip();
}

export function fitApprovalArea() {
  const composer = getMainPaneComposer();
  if (typeof composer?.fitApprovalArea === "function") {
    composer.fitApprovalArea();
    return;
  }
  fitFloatingApprovalArea(getMainPaneRef("approvalArea"));
}

export function refitComposerMenus() {
  fitPopup();
  fitContextUsageTip();
  fitClaudeUsageTip();
  fitComposerMetrics();
  fitGoalEditor();
  refitAllPaneMenus();
}

// 视口尺寸或滚动变化时统一重新适配所有面板的输入区浮层。
export function installComposerMenuViewportListeners() {
  window.addEventListener("resize", refitComposerMenus);
  window.visualViewport?.addEventListener("resize", refitComposerMenus);
  window.visualViewport?.addEventListener("scroll", refitComposerMenus);
  document.addEventListener(
    "scroll",
    event => {
      fitContextUsageTip();
      fitClaudeUsageTip();
      if (activePopup && !activePopup.node.contains(event.target)) fitPopup();
      for (const pane of getAllRegisteredConversationPanes()) {
        pane.fitApprovalArea?.();
        const menu = pane.refs?.modelMenu;
        if (menu && !menu.hidden && !menu.contains(event.target)) pane.refitMenus?.();
      }
    },
    true,
  );
}
