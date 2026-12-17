// Elves 独立桌面文件/变更预览引导入口（薄型壳，挂载 FilePreviewStandaloneApp）。

import { activateRemoteChannels, clearRemoteChannels, handleRemoteChannelEvent, readJsonOverWsOrFallback } from "./channels.js";
import { createRemoteEventStream } from "./events-client.js";

const appearanceKey = "elves-preview-appearance";

// 独立预览只消费刷新信号，不挂载聊天、恢复回执或读取其他会话。
function subscribePreviewEvents(notify) {
  const stream = createRemoteEventStream();
  let initial = true;
  stream.onopen = () => {
    notify({ method: "remote/reconnected", params: { initial } });
    initial = false;
  };
  stream.onerror = () => notify({ method: "remote/disconnected" });
  stream.onmessage = ({ data }) => {
    let payload;
    try {
      payload = typeof data === "string" ? JSON.parse(data) : data;
    } catch {
      notify({ method: "remote/resync" });
      return;
    }
    if (typeof payload?.method === "string" && !handleRemoteChannelEvent(payload)) notify(payload);
  };
  return () => stream.close();
}

export function normalizeWorkspacePreview(value) {
  if (
    !value ||
    typeof value !== "object" ||
    !["file", "change"].includes(value.kind) ||
    typeof value.path !== "string" ||
    !value.path ||
    value.path.length > 32768 ||
    /[\u0000-\u001f\u007f]/u.test(value.path)
  )
    return null;
  const thread = typeof value.threadId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(value.threadId);
  const project =
    typeof value.projectId === "string" && value.projectId.length > 0 && value.projectId.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(value.projectId);
  if (thread === project || (value.threadId != null && !thread) || (value.projectId != null && !project)) return null;
  const result = { kind: value.kind, path: value.path, ...(thread ? { threadId: value.threadId } : { projectId: value.projectId }) };
  if (value.line != null) {
    if (!Number.isSafeInteger(value.line) || value.line < 1 || value.line > 4294967295) return null;
    result.line = value.line;
  }
  if (value.kind === "change") {
    const repository = value.repository ?? "";
    if (
      !["staged", "unstaged", "untracked"].includes(value.section) ||
      typeof repository !== "string" ||
      repository.length > 16384 ||
      /[\\:\u0000-\u001f\u007f]/u.test(repository) ||
      (repository && repository.split("/").some(part => !part || [".", "..", ".git"].includes(part.toLowerCase())))
    )
      return null;
    Object.assign(result, { section: value.section, repository });
  } else if (value.section != null || value.repository != null) return null;
  return result;
}

function applyInitialTheme() {
  try {
    const snapshot = JSON.parse(localStorage.getItem(appearanceKey) || "null");
    if (snapshot?.theme === "light" || snapshot?.theme === "dark") {
      document.documentElement.dataset.theme = snapshot.theme;
      document.documentElement.style.colorScheme = snapshot.theme;
    }
  } catch {
    /* 损坏的显示缓存不影响文件预览加载 */
  }
}

async function bootPreviewPage() {
  const host = document.getElementById("file-preview");
  if (!host) return;
  applyInitialTheme();
  try {
    const mod = await import("./app/workspace-islands.js");
    mod.mountFilePreviewStandalone(host, {
      readOverWs: ({ action, payload, signal }) => readJsonOverWsOrFallback({ action, payload, signal }),
      activateRemoteChannels,
      clearRemoteChannels,
      subscribeEvents: subscribePreviewEvents,
    });
  } catch (error) {
    const status = document.createElement("p");
    status.className = "session-tools-status error-text";
    status.setAttribute("role", "alert");
    status.textContent = `文件预览加载失败：${error?.message || String(error)}`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ui-button ui-button--secondary ui-button--md";
    retry.textContent = "重试";
    retry.addEventListener("click", () => void bootPreviewPage());
    host.replaceChildren(status, retry);
  }
}

if (typeof location !== "undefined" && location.pathname === "/file-preview.html") void bootPreviewPage();
