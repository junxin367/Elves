// 页面级输入路由：点击/焦点切换/失焦/Esc 统一收口到 overlay-coordinator 单一仲裁路径，以及原生返回键分层处理。

import { activeDateTimePicker, closeDateTimePicker } from "../ui/datetime.js";
import { $ } from "../ui/dom.js";
import { notice } from "../ui/notice.js";
import { activePopup, closePopup } from "../ui/popup.js";
import {
  WORKSPACE_READER_SELECTOR, dismissOverlaysOutside, dismissUnfocusedOverlays, eventPathNodes,
  handleOverlayEscape, pathMatchesSelector, resolvePaneFromEvent
} from "../core/overlay-coordinator.js";
import {
  conversationPaneFromNode, getFocusedConversationPane, getMainConversationPane, setFocusedConversationPane
} from "../core/pane-registry.js";
import { selectedId, selectionToken } from "../core/state.js";
import { stopGeneration } from "./composer/composer.js";
import { finishQueueDrag } from "./queue/queue.js";
import { queueDrag } from "./queue/state.js";
import {
  relatedNavigationOwner, relatedSessionView, relatedThreadOperations, sideCreationHistoryKey,
  sideCreationView
} from "./session/related-state.js";
import {
  dismissSideCreation, handleSideThreadShortcut, handleTransientHistoryPop, ownsRelatedOperation,
  requestSideCreationBack, returnToParentSession, showSideCreation, updateSideCreationStatus
} from "./session/related.js";
import { isComputerUseActive } from "./session/capabilities.js";
import { closeMobileSidebar } from "./shell-state.js";

// 点击、焦点切换与键盘输入统一经 overlay-coordinator 按登记浮层与单一 Esc 优先级收起，不再保留主/侧两套并行路径。
export function installGlobalInputHandlers() {
  document.addEventListener("pointerdown", event => {
    document.documentElement.dataset.inputModality = "pointer";
    const targetPane = typeof resolvePaneFromEvent === "function"
      ? resolvePaneFromEvent(event)
      : (typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(event.target) : null);
    if (typeof setFocusedConversationPane === "function") setFocusedConversationPane(targetPane);
    dismissOverlaysOutside(event, { kinds: ["popup", "datetime", "tooltip", "model-menu", "skill-menu"] });
  });
  document.addEventListener("focusin", event => {
    const targetPane = typeof resolvePaneFromEvent === "function"
      ? resolvePaneFromEvent(event)
      : (typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(event.target) : null);
    if (typeof setFocusedConversationPane === "function") setFocusedConversationPane(targetPane);
    dismissOverlaysOutside(event, { kinds: ["popup", "datetime", "tooltip", "model-menu"] });
  });
  document.addEventListener("focusout", event => {
    if (event.target?.closest?.("#model-button,#model-settings,.model-button,.model-settings")
        && !event.relatedTarget?.closest?.("#model-button,#model-settings,.model-button,.model-settings")) checkModelMenuFocus();
  });
  window.addEventListener("blur", checkModelMenuFocus);
  // 捕获阶段先由 overlay-coordinator 仲裁通用弹出菜单（如输入框右键菜单），
  // 防止冒泡阶段先触发编辑器/搜索框 Esc 并阻断冒泡导致弹层悬空；展开二级子菜单时放行给 ui/popup.js 仅关闭子菜单。
  document.addEventListener("keydown", event => {
    if (event.isComposing || event.key !== "Escape") return;
    handleOverlayEscape(event, { kinds: ["popup"], capture: true });
  }, { capture: true });
  document.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (!$(".workspace[hidden]") && handleSideThreadShortcut(event)) return;
    if (event.key === "Tab") document.documentElement.dataset.inputModality = "keyboard";
    if (event.key === "Escape") {
      const path = eventPathNodes(event);
      if (queueDrag) { event.preventDefault(); finishQueueDrag(); return; }
      const focusedPane = typeof resolvePaneFromEvent === "function"
        ? (resolvePaneFromEvent(event) || (typeof getFocusedConversationPane === "function" ? getFocusedConversationPane() : null))
        : (typeof conversationPaneFromNode === "function"
          ? (conversationPaneFromNode(event.target) || (typeof getFocusedConversationPane === "function" ? getFocusedConversationPane() : null))
          : null);
      // 单一 Esc 仲裁入口：按 overlay-coordinator 注册优先级（tooltip 10 -> popup 20 -> datetime 30 -> model 40 -> skill 45）
      // 逐层消费，同级优先当前焦点所属面板，彻底消除主/侧两套重复 Esc 顺序。
      if (handleOverlayEscape(event, { preferredOwnerPaneId: focusedPane?.id || null })) return;
      if (!document.querySelector("dialog[open]") && $(".workspace")?.classList.contains("sidebar-open")) {
        event.preventDefault(); closeMobileSidebar();
        return;
      }
      // 用户要求右侧侧边会话与子智能体标签不再响应 Esc 关闭/隐藏，也不能借机触发主会话中断或返回；菜单关闭和弹窗原生取消保持原样。
      if ((focusedPane && focusedPane.mode !== "main") || pathMatchesSelector(path, WORKSPACE_READER_SELECTOR, event.target)) return;
      const mainPane = typeof getMainConversationPane === "function" ? getMainConversationPane() : null;
      if (!event.defaultPrevented && !relatedSessionView
          && (!mainPane || mainPane.capabilities?.escComputerUseStop !== false)
          && isComputerUseActive() && !document.querySelector("dialog[open]")) {
        // Codex App 的 Escape 会中断当前 computer-use 轮次；已有 stop action 会发送 turn/interrupt，
        // 由 bundled computer-use 的 Interrupt/Stop hook 结束其控制层，不停止普通会话轮次。
        event.preventDefault();
        const stop = mainPane?.stopGeneration ? () => mainPane.stopGeneration() : stopGeneration;
        void stop().catch(error => notice(error.message, true));
        return;
      }
      if (!event.defaultPrevented && relatedSessionView && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        void returnToParentSession().catch(error => notice(error.message, true));
      }
      if (!event.defaultPrevented && sideCreationView && !document.querySelector("dialog[open]")) {
        event.preventDefault(); requestSideCreationBack();
      }
    }
  });
}
function checkModelMenuFocus() {
  queueMicrotask(() => {
    dismissUnfocusedOverlays({ kinds: ["model-menu"] });
  });
}
// 原生返回键与浏览器后退：依次关闭预览、弹层、侧边会话创建页和关联会话。
export function installBackNavigationHandlers() {
  window.addEventListener("codex-elves-native-back", event => {
    if (event.defaultPrevented) return;
    const preview = document.querySelector("#image-preview-dialog[open], #video-preview-dialog[open]");
    if (preview) { event.preventDefault(); preview.close(); return; }
    if (activePopup) { event.preventDefault(); closePopup(true); return; }
    if (activeDateTimePicker) { event.preventDefault(); closeDateTimePicker({ restoreFocus: true, revert: true }); return; }
    if (sideCreationView && !document.querySelector("dialog[open]")) {
      event.preventDefault(); requestSideCreationBack(); return;
    }
    if (relatedSessionView && !document.querySelector("dialog[open], .session-tools-screen.session-tools-visible")) {
      event.preventDefault();
      void returnToParentSession().catch(error => notice(error.message, true));
    }
  });
  window.addEventListener("popstate", handleTransientHistoryPop, true);
  window.addEventListener("popstate", event => {
    const target = event.state?.[sideCreationHistoryKey];
    if (sideCreationView && (target?.owner !== relatedNavigationOwner
        || target.requestId !== sideCreationView.record.id))
      dismissSideCreation({ canceled: true, animate: true });
    if (!sideCreationView && target?.owner === relatedNavigationOwner && !relatedSessionView) {
      const record = [...relatedThreadOperations.values()].find(record => record.id === target.requestId
        && ownsRelatedOperation(record) && record.parentThreadId === selectedId);
      if (record) {
        record.autoOpen = true; record.selectionToken = selectionToken;
        showSideCreation(record, { recordHistory: false }); updateSideCreationStatus(record);
      }
    }
  }, true);
}
