// 仅声明 workspace/shell 层直接引用的 assets/harness/ 共享真源 JS 模块类型，绝不复制任何 JS 实现。

declare module "../../../../../assets/harness/format.js" {
  export function duration(ms: unknown): string;
  export function finiteTime(value: unknown): value is number;
  export function formatByteSize(bytes: unknown, options?: { units?: readonly string[]; kiloDecimals?: number | null }): string;
  export function formatDate(value: unknown, options?: { includeYear?: boolean; timeZone?: string; fallback?: string }): string;
  export function formatDateTime(
    value: unknown,
    options?: {
      includeSeconds?: boolean;
      includeYear?: boolean;
      timeZone?: string;
      includeTimeZoneName?: boolean;
      fallback?: string;
    },
  ): string;
  export function formatDuration(seconds: unknown, options?: { minSeconds?: number; locale?: "en" | "zh"; fallback?: string | null }): string | null;
  export function formatDurationMs(
    milliseconds: unknown,
    options?: { precision?: "auto" | "seconds"; minSeconds?: number; locale?: "en" | "zh"; fallback?: string | null },
  ): string | null;
  export function formatTimeOnly(value: unknown, options?: { includeSeconds?: boolean; timeZone?: string; fallback?: string }): string;
  export function isPlainObject(value: unknown): value is Record<string, unknown>;
  export function nativePngIconData(value: unknown): string | null;
  export function nonempty(value: unknown): value is string;
  export function normalizeUnixTimestampMs<T = null>(value: unknown, fallback?: T): number | T;
}

declare module "../../../../../assets/harness/session-id-copy.js" {
  export interface SessionIdCopyItem {
    id?: string | null;
    nativeId?: string | null;
    backend?: string | null;
    instanceId?: string | null;
    wslDistribution?: string | null;
  }

  export type SessionIdCopyWriter = (text: string, options?: { silent?: boolean }) => boolean | void | Promise<boolean | void>;

  export interface CopySessionIdOptions {
    silent?: boolean;
    writeText?: SessionIdCopyWriter | null;
  }

  export function formatSessionIdForCopy(item: SessionIdCopyItem | null | undefined): string;
  export function copySessionId(item: SessionIdCopyItem | null | undefined, options?: CopySessionIdOptions): Promise<boolean>;
}
