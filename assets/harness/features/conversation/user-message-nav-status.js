// ARCH-R17：由 user-message-nav.js 独占静态导入，承载导航失败文案归一化与消息目录“同步中”提示状态，不进入首屏预加载。

import {
  SESSION_STORE_SYNCING_DEFAULT_MESSAGE,
  isSessionStoreSyncingError,
  sessionStoreSyncingMessage
} from "../../core/store.js";
import { element } from "../../ui/dom.js";

const NAV_JUMP_FAILURE_REASON_MESSAGES = {
  session_store_syncing: SESSION_STORE_SYNCING_DEFAULT_MESSAGE,
  not_found_or_unavailable: "目标消息已不存在或暂不可用",
  aborted_or_stale: "会话已切换，定位已取消",
  aborted: "定位已取消",
  disposed_or_unbound: "当前会话暂不可定位，请稍后重试",
  unavailable: "当前会话暂不可定位，请稍后重试",
  invalid_target: "目标消息标识无效",
  read_failed: "加载目标消息失败，请稍后重试"
};

const INTERNAL_REASON_CODE_RE = /^[a-z0-9]+(?:[_.-][a-z0-9]+)+$/i;

// ARCH-R02：导航跳转失败原因归一化，确保界面与 Toast 只显示可读中文，严禁透出 not_found_or_unavailable 等内部码。
export function formatNavJumpFailureMessage(result, fallback = "目标消息已不存在或加载失败") {
  if (
    isSessionStoreSyncingError(result)
    || isSessionStoreSyncingError(result?.error)
    || result?.reason === "session_store_syncing"
  ) {
    return sessionStoreSyncingMessage(result?.error || result);
  }
  const directMsg = typeof result?.message === "string" ? result.message.trim() : "";
  if (directMsg && !INTERNAL_REASON_CODE_RE.test(directMsg)) return directMsg;
  const errMsg = typeof result?.error?.message === "string"
    ? result.error.message.trim()
    : (typeof result?.error === "string" ? result.error.trim() : "");
  if (errMsg && !INTERNAL_REASON_CODE_RE.test(errMsg)) return errMsg;
  const reason = typeof result?.reason === "string" ? result.reason.trim() : "";
  if (reason && Object.prototype.hasOwnProperty.call(NAV_JUMP_FAILURE_REASON_MESSAGES, reason)) {
    return NAV_JUMP_FAILURE_REASON_MESSAGES[reason];
  }
  return fallback;
}

export function createTurnIndexSyncNotice({ isLoading, onRetry, onNotify } = {}) {
  let syncError = "";
  let noticeEl = null;
  let textEl = null;
  let retryBtn = null;

  function sync() {
    if (!noticeEl || !textEl) return;
    textEl.textContent = syncError;
    noticeEl.hidden = !syncError;
    if (retryBtn) {
      retryBtn.disabled = Boolean(isLoading?.());
    }
  }

  function handleRetryClick() {
    onRetry?.();
  }

  function mount() {
    noticeEl = element("div", "user-msg-nav-sync-notice");
    noticeEl.setAttribute("role", "status");
    noticeEl.hidden = true;
    textEl = element("span", "user-msg-nav-sync-text");
    retryBtn = element("button", "user-msg-nav-retry-btn", "重试");
    retryBtn.type = "button";
    retryBtn.setAttribute("aria-label", "重试加载消息目录");
    retryBtn.addEventListener("click", handleRetryClick);
    noticeEl.append(textEl, retryBtn);
    sync();
    return noticeEl;
  }

  function clear() {
    syncError = "";
    sync();
  }

  function handleError(error) {
    if (!isSessionStoreSyncingError(error)) {
      sync();
      return false;
    }
    syncError = sessionStoreSyncingMessage(error);
    onNotify?.(syncError);
    sync();
    return true;
  }

  function dispose() {
    retryBtn?.removeEventListener?.("click", handleRetryClick);
    syncError = "";
    noticeEl = null;
    textEl = null;
    retryBtn = null;
  }

  return {
    mount,
    sync,
    clear,
    handleError,
    dispose,
    hasError: () => Boolean(syncError),
    getError: () => syncError,
    getNoticeEl: () => noticeEl,
    getRetryBtn: () => retryBtn
  };
}
