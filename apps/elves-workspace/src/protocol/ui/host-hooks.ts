// 协议层与新视图壳（@elves/ui）之间的薄宿主回调注册表与只读环境辅助：
// 供原样迁移的协议模块调用 notice / syncNoticeOwner / confirmAction / $ / isElvesClient，
// 不搬入旧 ui/notice.js、ui/dialog.js、ui/dom.js 与 features/main-navigation.js 的命令式 DOM 实现。

export const MODEL_MENU_MIN_WIDTH = 250;
export const MODEL_MENU_MAX_WIDTH = 350;

export const $ = (selector: string, root: any = typeof document !== "undefined" ? document : null): any => root?.querySelector?.(selector) ?? null;

export function isElvesClient(): boolean {
  return typeof (globalThis as any).__ELVES_CLIENT__?.open === "function";
}

export interface ProtocolUiHooks {
  notice?: (message: string, error?: boolean, canShow?: () => boolean) => void;
  syncNoticeOwner?: () => void;
  confirmAction?: (title: string, body: string, confirmLabel?: string, danger?: boolean, kind?: string) => Promise<boolean>;
}

export interface WorkspaceProtocolUiHostDeps {
  readonly showNotice: (message: string, error?: boolean) => string | void;
  readonly dismissNotice: (toastId: string) => void;
  readonly closeOverlays?: (reason: string) => void;
  readonly confirmAction: (title: string, body: string, confirmLabel: string, danger: boolean, kind: string) => Promise<boolean>;
}

const hooks: ProtocolUiHooks = {};

export function registerProtocolUiHooks(next: ProtocolUiHooks): void {
  Object.assign(hooks, next);
}

// 按 6072e9be6 恢复（LP-0019）：暴露已登记回调名供生产启动长期守卫校验。
export function getRegisteredProtocolUiHookNames(): readonly (keyof ProtocolUiHooks)[] {
  return (["notice", "syncNoticeOwner", "confirmAction"] as const).filter(key => typeof hooks[key] === "function");
}

// 用户确认采用方案 A（柔底徽章 · 沉静现代）消息弹窗：区分 danger / info 语义槽。（LP-0140 按 6072e9be6 恢复）
export function resolveConfirmDialogTone(danger?: boolean): "danger" | "info" {
  return danger === true ? "danger" : "info";
}

// 按 6072e9be6 恢复（LP-0019）：旧位置 assets/harness/ui/notice.js:13-69 与 assets/harness/ui/dialog.js:361-420
export function createWorkspaceProtocolUiHostHooks(deps: WorkspaceProtocolUiHostDeps): Required<ProtocolUiHooks> {
  let activeNoticeOwner: { readonly toastId: string; readonly canShow: () => boolean } | null = null;
  let activeConfirmPending = false;

  return {
    notice(message: string, error = false, canShow?: () => boolean): void {
      if (!message) return;
      if (typeof canShow === "function" && !canShow()) return;
      const toastId = deps.showNotice(message, Boolean(error));
      if (typeof canShow === "function" && typeof toastId === "string" && toastId) {
        activeNoticeOwner = { toastId, canShow };
      } else {
        activeNoticeOwner = null;
      }
    },
    syncNoticeOwner(): void {
      if (!activeNoticeOwner) return;
      if (!activeNoticeOwner.canShow()) {
        const toastId = activeNoticeOwner.toastId;
        activeNoticeOwner = null;
        deps.dismissNotice(toastId);
      }
    },
    async confirmAction(title: string, body: string, confirmLabel = "确认", danger = false, kind = ""): Promise<boolean> {
      deps.closeOverlays?.("confirm");
      if (activeConfirmPending) return false;
      activeConfirmPending = true;
      try {
        return Boolean(await deps.confirmAction(title, body, confirmLabel, Boolean(danger), kind));
      } finally {
        activeConfirmPending = false;
      }
    },
  };
}

export function notice(message: string, error = false, canShow?: () => boolean): void {
  if (typeof hooks.notice === "function") {
    hooks.notice(message, error, canShow);
    return;
  }
  if (typeof canShow === "function" && !canShow()) return;
  if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
    globalThis.dispatchEvent(new CustomEvent("elves-notice", { detail: { message, error: Boolean(error) } }));
  }
}

export function syncNoticeOwner(): void {
  hooks.syncNoticeOwner?.();
}

export async function confirmAction(title: string, body: string, confirmLabel = "确认", danger = false, kind = ""): Promise<boolean> {
  if (typeof hooks.confirmAction === "function") {
    return hooks.confirmAction(title, body, confirmLabel, danger, kind);
  }
  return false;
}
