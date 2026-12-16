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

const hooks: ProtocolUiHooks = {};

export function registerProtocolUiHooks(next: ProtocolUiHooks): void {
  Object.assign(hooks, next);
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
