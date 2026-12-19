// 声明 workspace/reader 层直接引用的 assets/harness/ 共享真源 JS 模块类型，绝不复制任何 JS 实现。

declare module "../../../../../assets/harness/format.js" {
  export function formatMediaTime(value: unknown): string;
}

declare module "../../../../../assets/harness/file-reference.js" {
  export function normalizeWorkspaceRelativePath(raw: unknown): string;
  export function normalizeAbsoluteMentionPath(raw: unknown): string;
  export function normalizeWslUncFileReference(value: unknown): { path: string; name: string; line: number | null } | null;
}

declare module "../../../../../assets/harness/core/object-capabilities.js" {
  export function utf8ByteLength(value: unknown): number;
  export function inferWorkspaceTargetFallbackCapabilities(input?: Record<string, unknown>): Record<string, unknown>;
  export function describeWorkspaceTarget(target?: Record<string, unknown> | null, env?: Record<string, unknown> | null): Record<string, unknown>;
  export function buildWorkspaceTargetMenuDescriptors(
    target?: Record<string, unknown> | null,
    env?: Record<string, unknown> | null,
    handlers?: Record<string, unknown> | null,
  ): Array<{
    readonly value: string;
    readonly label: string;
    readonly icon?: string;
    readonly disabled?: boolean;
    readonly disabledReason?: string;
    readonly danger?: boolean;
    readonly separatorBefore?: boolean;
    readonly action?: () => unknown;
    readonly [key: string]: unknown;
  }>;
}

declare module "../../../../assets/harness/core/object-capabilities.js" {
  export * from "../../../../../assets/harness/core/object-capabilities.js";
}

declare module "../../../../assets/harness/file-reference.js" {
  export * from "../../../../../assets/harness/file-reference.js";
  export function resolveActionableFileReference(value: unknown, options?: Record<string, unknown>): { path: string; name: string; line: number | null } | null;
}

declare module "../../../../../assets/harness/platform.js" {
  export function isAndroidContainer(): boolean;
  export function openAndroidBrowser(initialUrl?: string, options?: { threadId?: string }): Promise<void>;
}

declare module "../../../../assets/harness/platform.js" {
  export * from "../../../../../assets/harness/platform.js";
}

declare module "../../../../../assets/harness/session-status.js" {
  export type SessionStatusState = "occupied" | "approval" | "reply" | "waiting" | "active" | "error" | "unread" | "background" | "scheduled" | "idle";

  export interface SessionStatusPresentation {
    state: SessionStatusState;
    label: string;
    icon: string | null;
  }

  export function statusTypeOf(status: unknown): string;
  export function isActiveStatusType(type: unknown): boolean;
  export function sessionAttentionState(item: unknown): string;
  export function sessionWaitingDetails(item: unknown): { approval: boolean; reply: boolean; unknown: boolean };
  export function sessionWaitingLabel(item: unknown): string;
  export function sessionScheduledLabel(item: unknown): string;
  export function normalizeSessionStatus(value: unknown): SessionStatusPresentation | null;
  export function sessionStatusPresentation(item: unknown): SessionStatusPresentation;
}
