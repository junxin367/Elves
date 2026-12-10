// 通用页面通知条：短时提示与错误提示（220ms 微缩放淡入 / 165ms 微缩放淡出后再关闭 popover）。

import { $ } from "./dom.js";
import { MOTION_EXIT_FALLBACK_MS, canAnimateMotion, waitForMotionEnd } from "./motion.js";

let activeHideMotion = null;

function cancelNoticeHideMotion() {
  activeHideMotion?.cancel();
  activeHideMotion = null;
}

export function notice(message, error = false, owner = null) {
  // 线路状态由右上角显示，后台重试不再弹出线路不可用提示。
  if (message === "当前没有可用的请求线路，请等待连接恢复后重试。"
      || message === "线路正在等待重试，请稍后再试。") return;
  const node = $("#notice");
  if (!node) return;
  cancelNoticeHideMotion();
  const wasVisible = Boolean(node.classList?.contains?.("visible"));
  notice.owner = owner;
  node.textContent = message;
  if (typeof node.showPopover === "function") {
    node.setAttribute("popover", "manual");
    // 若模态 dialog 在前一条提示尚在显示时打开，重新置顶 popover 避免“图片已复制”等提示被压在 dialog 之下。
    if (node.matches(":popover-open")) {
      if (document.querySelector?.("dialog[open]")) {
        node.hidePopover();
        node.showPopover();
      }
    } else node.showPopover();
  }
  const baseClass = error ? "error" : "";
  if (!wasVisible && canAnimateMotion(node)) {
    // 先落在初始微缩隐藏态并回流，确保从 scale(.96)/opacity:0 稳定触发 220ms 弹入过渡。
    node.className = baseClass;
    node.getBoundingClientRect?.();
  }
  node.className = `visible${error ? " error" : ""}`;
  clearTimeout(notice.timer);
  notice.timer = setTimeout(hideNotice, 6500);
}
function hideNotice() {
  clearTimeout(notice.timer); notice.owner = null;
  cancelNoticeHideMotion();
  const node = $("#notice");
  if (!node) return;
  const wasVisible = Boolean(node.classList?.contains?.("visible"));
  const finishHide = () => {
    cancelNoticeHideMotion();
    node.className = "";
    if (node.hasAttribute?.("popover") && node.matches?.(":popover-open")) node.hidePopover();
  };
  if (!wasVisible || !canAnimateMotion(node)) {
    finishHide();
    return;
  }
  // 退场期间保留 error 语义底色仅移除 visible，等 165ms 微缩放淡出结束后再清空类名并关闭 popover，避免错误提示闪灰或被 hidePopover 瞬切。
  node.classList?.remove?.("visible");
  activeHideMotion = waitForMotionEnd(node, {
    type: "transition",
    name: "opacity",
    fallbackMs: MOTION_EXIT_FALLBACK_MS,
    onFinish: finishHide,
  });
}
export function syncNoticeOwner() { if (notice.owner && !notice.owner()) hideNotice(); }
