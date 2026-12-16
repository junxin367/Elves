// 补充 assets/harness 留存原生 JS 模块的会话探活相关导出类型声明（不修改白名单外 harness-js-shims.d.ts）。

declare module "../../../../../assets/harness/channels.js" {
  export function observeChannelConfiguration(listener: (configuration: any, meta?: any) => void): () => void;
  export function raceRemoteRead(path?: any, options?: any, measurements?: any, onLatency?: any, extra?: any): Promise<any>;
}

declare module "../../../../../assets/harness/events-client.js" {
  export function createRemoteEventStream(): any;
  export function sharedEventsAvailable(): boolean;
}

declare module "../../../../../assets/harness/features/appearance/theme.js" {
  export function getSyncAppearanceThemeControls(): (() => void) | null;
}
