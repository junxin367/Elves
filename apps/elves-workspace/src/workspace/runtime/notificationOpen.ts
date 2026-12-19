// 按 6072e9be6 恢复（LP-0002）：旧位置 assets/harness/features/notifications.js:1-65
// 系统通知跳转：从通知打开关联会话，未就绪时暂存并在页面可用后打开。

export const NOTIFICATION_THREAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,120}$/;

export interface NotificationOpenHostDeps {
  readonly isAndroidContainer: () => boolean;
  readonly isReady: () => boolean;
  readonly showConversationPage: () => boolean | Promise<boolean> | void;
  readonly selectThread: (threadId: string) => Promise<unknown>;
  readonly notice: (message: string, isError?: boolean) => void;
}

export interface NotificationOpenController {
  readonly getPending: () => string | null;
  readonly setPending: (value: string | null) => string | null;
  readonly openThread: (threadId: string) => void;
  readonly drainPending: () => void;
  readonly installListener: () => () => void;
}

export function isValidNotificationOpenEvent(event: Event & { readonly detail?: unknown }): event is CustomEvent<{ readonly threadId: string }> {
  const detail = event?.detail;
  return Boolean(
    event?.cancelable &&
      detail &&
      typeof detail === "object" &&
      !Array.isArray(detail) &&
      Object.keys(detail).length === 1 &&
      Object.hasOwn(detail, "threadId") &&
      typeof (detail as { readonly threadId?: unknown }).threadId === "string" &&
      NOTIFICATION_THREAD_ID_PATTERN.test((detail as { readonly threadId: string }).threadId),
  );
}

export function closeDialogsForNotification(): void {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  for (const dialog of [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].reverse()) {
    if (dialog.classList?.contains?.("confirmation-dialog")) dialog.close?.("cancel");
    else dialog.close?.();
  }
}

export function createNotificationOpenController(deps: NotificationOpenHostDeps): NotificationOpenController {
  let pendingNotificationOpen: string | null = null;

  const triggerSelect = (threadId: string) => {
    void Promise.resolve(deps.selectThread(threadId)).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error ?? "未知错误");
      deps.notice(`无法打开通知关联的会话：${message}`, true);
    });
  };

  const openThread = (threadId: string) => {
    closeDialogsForNotification();
    if (!deps.isReady()) {
      pendingNotificationOpen = threadId;
      return;
    }
    // 通知跳转需要显示目标会话，不能在已改为独立页面的设置后面切换。（LP-0002 按 6072e9be6 恢复）
    const switched = deps.showConversationPage();
    if (switched === false) return;
    if (switched && typeof (switched as Promise<boolean>).then === "function") {
      void (switched as Promise<boolean>).then(ok => {
        if (ok !== false) triggerSelect(threadId);
      });
      return;
    }
    triggerSelect(threadId);
  };

  const drainPending = () => {
    if (!pendingNotificationOpen || !deps.isReady()) return;
    const threadId = pendingNotificationOpen;
    pendingNotificationOpen = null;
    openThread(threadId);
  };

  const setPending = (value: string | null) => {
    pendingNotificationOpen = typeof value === "string" && value ? value : null;
    return pendingNotificationOpen;
  };

  // Android 容器内点击系统通知时打开对应会话；只接受仅含合法 threadId 的事件。（LP-0002 按 6072e9be6 恢复）
  const installListener = () => {
    if (!deps.isAndroidContainer() || typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return () => {};
    }
    const onNotificationOpen = (event: Event) => {
      if (!isValidNotificationOpenEvent(event as Event & { readonly detail?: unknown })) return;
      event.preventDefault();
      openThread((event as CustomEvent<{ readonly threadId: string }>).detail.threadId);
    };
    window.addEventListener("elves-notification-open", onNotificationOpen);
    return () => window.removeEventListener("elves-notification-open", onNotificationOpen);
  };

  return {
    getPending: () => pendingNotificationOpen,
    setPending,
    openThread,
    drainPending,
    installListener,
  };
}

export function installNotificationOpenListener(controller: NotificationOpenController): () => void {
  return controller.installListener();
}
