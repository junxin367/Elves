// 页面级输入路由：点击/焦点切换/失焦/Esc 统一收口到 overlay-coordinator 单一仲裁路径，以及原生返回键分层处理。

import { activeDateTimePicker, closeDateTimePicker } from "../ui/datetime.js";
import { $ } from "../ui/dom.js";
import { notice } from "../ui/notice.js";
import { activePopup, closePopup, hasPendingPopup } from "../ui/popup.js";
import {
  WORKSPACE_READER_SELECTOR, dismissOverlaysOutside, dismissUnfocusedOverlays, eventPathNodes,
  handleOverlayEscape, pathMatchesSelector, resolvePaneFromEvent
} from "../core/overlay-coordinator.js";
import {
  conversationPaneFromNode, getFocusedConversationPane, getMainConversationPane, setFocusedConversationPane, readMainSessionState
} from "../core/pane-registry.js";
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
  // 用户要求全库统一焦点治理（UI-003 扩展）：仅把键盘导航键视为切入 keyboard 模态，
  // 弹窗内打字、按 Enter 或 Esc 不把 pointer 模态误切为 keyboard，从而阻断鼠标点开弹窗/预览/菜单后误亮 :focus-visible 蓝框；
  // 辅助函数置于 installGlobalInputHandlers 内部，同时捕获期与冒泡期同步维护，兼容子组件 stopPropagation 与既有单测切片。
  const isTextEditableTarget = target => {
    if (!target || typeof target !== "object") return false;
    if (target.isContentEditable) return true;
    const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
    if (tag === "TEXTAREA") return !target.readOnly && !target.disabled;
    if (tag === "INPUT") {
      const type = String(target.type || "text").toLowerCase();
      if (["button", "submit", "reset", "checkbox", "radio", "range", "color", "file", "image"].includes(type)) return false;
      return !target.readOnly && !target.disabled;
    }
    return !!target.closest?.('[contenteditable="true"],[contenteditable=""],.prompt-editor');
  };
  const isKeyboardNavigationKey = event => {
    if (!event || event.isComposing) return false;
    if (event.key === "Tab" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) return true;
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowDown"
        && event.target?.classList?.contains?.("ui-datetime-input")) return true;
    if (event.ctrlKey || event.metaKey || event.altKey) return false;
    if (["ArrowUp", "ArrowDown"].includes(event.key) && event.target?.classList?.contains?.("menu-search")) return true;
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
      return !isTextEditableTarget(event.target);
    }
    return false;
  };
  const markPointerModality = () => {
    document.documentElement.dataset.inputModality = "pointer";
  };
  // 用户要求禁用 F5 刷新，仅开放纯 Ctrl+F5 强制刷新（须与桌面端 apps/elves/src-tauri/src/desktop.rs
  // 的 WebView2 AcceleratorKeyPressed 及 workspace-preview.js 的拦截规则同步核对）。
  const isBlockedF5Shortcut = event => {
    if (!event) return false;
    const isF5 = event.key === "F5" || event.code === "F5" || event.keyCode === 116;
    if (!isF5) return false;
    return !(event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey);
  };
  const blockF5Shortcut = event => {
    if (!isBlockedF5Shortcut(event)) return false;
    event.preventDefault?.();
    event.stopImmediatePropagation?.();
    return true;
  };
  const syncKeyboardModality = event => {
    if (blockF5Shortcut(event)) return;
    if (isKeyboardNavigationKey(event)) document.documentElement.dataset.inputModality = "keyboard";
  };
  // 在 window 与 document 捕获阶段同时监听：避免 session-menu.js 等挂在 window 捕获阶段的组件调用 stopPropagation() 后
  // 阻断模态更新；同时保留可选链以兼容未模拟 window.addEventListener 的轻量单测上下文。
  window.addEventListener?.("pointerdown", markPointerModality, { capture: true });
  window.addEventListener?.("keydown", syncKeyboardModality, { capture: true });
  document.addEventListener("pointerdown", markPointerModality, { capture: true });
  document.addEventListener("pointerdown", event => {
    document.documentElement.dataset.inputModality = "pointer";
    const targetPane = typeof resolvePaneFromEvent === "function"
      ? resolvePaneFromEvent(event)
      : (typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(event.target) : null);
    if (typeof setFocusedConversationPane === "function") setFocusedConversationPane(targetPane);
    dismissOverlaysOutside(event, { kinds: ["popup", "datetime", "tooltip", "model-menu", "skill-menu", "file-mention-menu"] });
    dismissOverlaysOutside(event, { kinds: ["quote-preview"] });
  });
  document.addEventListener("focusin", event => {
    const targetPane = typeof resolvePaneFromEvent === "function"
      ? resolvePaneFromEvent(event)
      : (typeof conversationPaneFromNode === "function" ? conversationPaneFromNode(event.target) : null);
    if (typeof setFocusedConversationPane === "function") setFocusedConversationPane(targetPane);
    dismissOverlaysOutside(event, { kinds: ["popup", "datetime", "tooltip", "model-menu"] });
    dismissOverlaysOutside(event, { kinds: ["quote-preview"] });
  });
  document.addEventListener("focusout", event => {
    if (event.target?.closest?.(".model-button,.model-settings")
        && !event.relatedTarget?.closest?.(".model-button,.model-settings")) checkModelMenuFocus();
  });
  window.addEventListener("blur", checkModelMenuFocus);
  // 捕获阶段先更新键盘导航模态并由 overlay-coordinator 仲裁通用弹出菜单（如输入框右键菜单），
  // 防止冒泡阶段先触发编辑器/搜索框 Esc 或子菜单 stopPropagation 阻断冒泡导致模态失步或弹层悬空；展开二级子菜单时放行给 ui/popup.js 仅关闭子菜单。
  document.addEventListener("keydown", event => {
    if (blockF5Shortcut(event)) return;
    if (event.isComposing) return;
    if (isKeyboardNavigationKey(event)) document.documentElement.dataset.inputModality = "keyboard";
    if (event.key !== "Escape") return;
    handleOverlayEscape(event, { kinds: ["popup"], capture: true });
  }, { capture: true });
  document.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (!$(".workspace[hidden]") && handleSideThreadShortcut(event)) return;
    if (isKeyboardNavigationKey(event)) document.documentElement.dataset.inputModality = "keyboard";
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
        if (mainPane?.stopGeneration) {
          void mainPane.stopGeneration().catch(error => notice(error.message, true));
        }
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
  window.addEventListener("elves-native-back", event => {
    if (event.defaultPrevented) return;
    const preview = document.querySelector("#image-preview-dialog[open], #video-preview-dialog[open]");
    if (preview) { event.preventDefault(); preview.close(); return; }
    if (activePopup || hasPendingPopup()) { event.preventDefault(); closePopup(true); return; }
    // Android 原生返回键统一接入 overlay-coordinator 优先关闭引用预览 Popover 与划词工具条，避免穿透退页。
    if (handleOverlayEscape(event, { kinds: ["quote-preview", "quote-toolbar"] })) return;
    if (activeDateTimePicker) { event.preventDefault(); closeDateTimePicker({ restoreFocus: true, revert: true }); return; }
    if (sideCreationView && !document.querySelector("dialog[open]")) {
      event.preventDefault(); requestSideCreationBack(); return;
    }
    // 挂起垫底中的移动端子智能体列表（inert / .subagents-mobile-suspended）仅作 170ms 入场底衬，不得拦截子代理详情原生返回键。
    if (relatedSessionView && !document.querySelector("dialog[open], .session-tools-screen.session-tools-visible:not([inert]):not(.subagents-mobile-suspended)")) {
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
    if (!sideCreationView && target?.owner === relatedNavigationOwner && !relatedSessionView
        && !document.querySelector(".workspace[hidden]")) {
      const record = [...relatedThreadOperations.values()].find(record => record.id === target.requestId
        && ownsRelatedOperation(record) && record.parentThreadId === readMainSessionState().selectedId);
      if (record) {
        record.autoOpen = true; record.selectionToken = readMainSessionState().selectionToken;
        showSideCreation(record, { recordHistory: false }); updateSideCreationStatus(record);
      }
    }
  }, true);
}
