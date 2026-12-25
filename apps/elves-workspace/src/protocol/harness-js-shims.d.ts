// 仅声明仍在 assets/harness/ 留存的原生 JS 模块类型，绝不复制任何 JS 实现（遵循第 3.4 节第 8 条）。

declare var __ELVES_CLIENT__: any;
interface Window {
  __ELVES_UNREAD_BADGE__?: any;
}

declare module "../../../../../assets/harness/channels.js" {
  export const WORKSPACE_READ_ENDPOINT_BY_PATH: Map<string, any>;
  export function activateRemoteChannels(deviceId?: any): any;
  export function clearRemoteChannels(): any;
  export function handleRemoteChannelEvent(payload?: any): boolean;
  export function isNetworkFailure(error?: any): boolean;
  export function measurementsExcludingOrigin(measurements?: any, origin?: any): any;
  export function raceRemoteRead(path?: any, options?: any, measurements?: any, onLatency?: any): Promise<any>;
  export function readJsonOverWsOrFallback(options?: any): Promise<any>;
  export function remoteChannelRoutes(): any[];
  export function requestRemote(path?: any, options?: any, measurements?: any, extra?: any): Promise<any>;
  export function setRemoteChannelMeasurements(measurements?: any): any;
  export function validateRemoteReceipt(payload?: any, expectedId?: any): any;
}

declare module "../../../../assets/harness/channels.js" {
  export * from "../../../../../assets/harness/channels.js";
}

declare module "../../../../../assets/harness/diagnostics.js" {
  export function recordDiagnostic(name: string, fields?: Record<string, any>): any;
  export function receiveDiagnosticRequest(params?: any): any;
  export function setDiagnosticSink(sink?: any): any;
}

declare module "../../../../assets/harness/diagnostics.js" {
  export * from "../../../../../assets/harness/diagnostics.js";
}

declare module "../../../../../assets/harness/pwa.js" {
  export function beginPwaForegroundWork(options?: any): () => void;
  export function getPwaCacheState(): any;
  export function retryPwaCache(): Promise<any>;
}

declare module "../../../../assets/harness/pwa.js" {
  export * from "../../../../../assets/harness/pwa.js";
}

declare module "../../../../../assets/harness/platform.js" {
  export function isAndroidContainer(): boolean;
  export function performAndroidHapticFeedback(kind?: any): any;
  export function postPlatformMessage(type?: any): any;
}

declare module "../../../../assets/harness/platform.js" {
  export * from "../../../../../assets/harness/platform.js";
}

declare module "../../../../../assets/harness/sha256.js" {
  export function sha256Hex(value: any): Promise<string>;
}

declare module "../../../../../assets/harness/local-inputs.js" {
  export const desktopImagePattern: RegExp;
  export function stagedImageUrl(image: any): string;
}

declare module "../../../../../assets/harness/permissions.js" {
  export function permissionModeKnown(backend: any, mode: any): boolean;
}

declare module "../../../../../assets/harness/recovery-store.js" {
  export function createReadCache(): any;
  export function createRecoveryStore(): any;
  export function createTranscriptCache(): any;
  export function createSidebarPreferenceStore(options?: any): any;
  export function recoveryStorageMessage(error?: any, submitting?: boolean): string;
}

declare module "../../../../../assets/harness/core/request-scheduler.js" {
  export const REQUEST_PRIORITY: Record<string, number>;
  export function bumpReadMutationEpoch(): number;
  export function classifyApiPriority(path: string, options?: any): number;
  export function getReadMutationEpoch(): number;
  export function promoteScheduledSignal(signal: any, priority?: any): any;
  export function runScheduledRequest(options: any): Promise<any>;
}

declare module "../../../../assets/harness/core/request-scheduler.js" {
  export * from "../../../../../assets/harness/core/request-scheduler.js";
}

declare module "../../../../../assets/harness/features/appearance/theme.js" {
  export const appearance: Record<string, any>;
  export const liveThreadCacheDefault: number;
  export const liveThreadCacheMax: number;
  export const liveThreadCacheMin: number;
}

declare module "../../../../../assets/harness/features/composer/file-mentions.js" {
  export const MAX_FILE_MENTIONS: number;
  export function computeFileMentionDisplayMap(entries: any): Map<string, any>;
  export function fileMentionDisplayKey(path: any, projectId?: any): string;
  export function formatFileMentionToken(path: any, isDir?: any): string;
  export function isMentionOwnedByInlineFileMentions(mentionPath: any, text: any, threadCwd?: any): boolean;
  export function normalizeFileMentionEntry(entry: any, textLength?: any): any;
  export function normalizeFileMentionPath(value: any): string;
  export function parseFileMentionPath(value: any): any;
  export function validFileMentionSelection(value: any): boolean;
}

declare module "../../../../../assets/harness/features/quotes/model.js" {
  export const MAX_INLINE_QUOTES: number;
  export const MAX_QUOTES: number;
  export function extractEditableQuotesFromItem(item: any): any;
  export function formatInlineQuoteToken(quote: any): string;
  export function isInlineQuoteCandidate(quote: any): boolean;
  export function normalizeInlineQuoteEntry(entry: any, textLength?: any): any;
  export function normalizeQuoteInput(quote: any): any;
  export function quoteIconName(quote: any): string;
  export function validOptionalInlineQuotes(value: any): boolean;
  export function validOptionalQuotes(value: any): boolean;
}

declare module "../../../../../assets/harness/background-tasks.js" {
  export function backgroundTaskCount(items: any): any;
  export function normalizeBackgroundTaskKind(value: any, options?: any): any;
  export function normalizeBackgroundTasks(items: any, summary?: any): any[];
  export function preserveBackgroundTaskSnapshot(target: any, current: any): any;
  export function taskNoticeText(item: any): string;
  export function updateSessionMenuAria(trigger: any): void;
  export function visibleTaskTurn(turn: any): any;
}
