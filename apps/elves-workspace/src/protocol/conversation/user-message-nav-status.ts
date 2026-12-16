import { isNetworkFailure } from "../../../../../assets/harness/channels.js";
import { SESSION_STORE_SYNCING_DEFAULT_MESSAGE, isSessionStoreSyncingError, sessionStoreSyncingMessage } from "../core/store";

// ARCH-R17：由 user-message-nav.js 独占静态导入，承载导航失败文案归一化与消息目录“同步中”提示状态，不进入首屏预加载。

const NAV_JUMP_FAILURE_REASON_MESSAGES: any = {
  session_store_syncing: SESSION_STORE_SYNCING_DEFAULT_MESSAGE,
  not_found_or_unavailable: "目标消息已不存在或暂不可用",
  aborted_or_stale: "会话已切换，定位已取消",
  aborted: "定位已取消",
  disposed_or_unbound: "当前会话暂不可定位，请稍后重试",
  unavailable: "当前会话暂不可定位，请稍后重试",
  invalid_target: "目标消息标识无效",
  read_failed: "加载目标消息失败，请稍后重试",
};

// ARCH-R22：按 DESIGN.md 9.1 与 session-files.js 读取类文案保持一致，绝不透出 Failed to fetch 等浏览器英文。
const NAV_NETWORK_FAILURE_MESSAGE = "无法连接电脑端服务，请重试。";

const INTERNAL_REASON_CODE_RE = /^[a-z0-9]+(?:[_.-][a-z0-9]+)+$/i;

function hasNumericHttpCode(value?: any): any {
  if (!value || typeof value !== "object") return false;
  // DOMException（如 AbortError）自带遗留数字 .code（如 ABORT_ERR = 20），绝非 HTTP 状态码。
  if ((typeof DOMException !== "undefined" && value instanceof DOMException) || value.name === "AbortError") {
    return false;
  }
  return Number.isInteger(value.code) && value.code >= 400 && value.code <= 599;
}

// ARCH-R02 / ARCH-R22：导航跳转失败原因归一化，确保界面与 Toast 只显示可读中文；
// 网络失败返回统一中文提示，仅服务端带数字 HTTP 状态码 `code` 的错误才展示其 `message`，其余异常走中文兜底。
export function formatNavJumpFailureMessage(result?: any, fallback: any = "目标消息已不存在或加载失败"): any {
  if (isSessionStoreSyncingError(result) || isSessionStoreSyncingError(result?.error) || result?.reason === "session_store_syncing") {
    return sessionStoreSyncingMessage(result?.error || result);
  }
  if (isNetworkFailure(result) || isNetworkFailure(result?.error)) {
    return NAV_NETWORK_FAILURE_MESSAGE;
  }
  if (hasNumericHttpCode(result)) {
    const directMsg: any = typeof result.message === "string" ? result.message.trim() : "";
    if (directMsg && !INTERNAL_REASON_CODE_RE.test(directMsg)) return directMsg;
  }
  if (hasNumericHttpCode(result?.error)) {
    const errMsg: any = typeof result.error.message === "string" ? result.error.message.trim() : "";
    if (errMsg && !INTERNAL_REASON_CODE_RE.test(errMsg)) return errMsg;
  }
  const reason: any = typeof result?.reason === "string" ? result.reason.trim() : "";
  if (reason && Object.prototype.hasOwnProperty.call(NAV_JUMP_FAILURE_REASON_MESSAGES, reason)) {
    return NAV_JUMP_FAILURE_REASON_MESSAGES[reason];
  }
  return fallback;
}
