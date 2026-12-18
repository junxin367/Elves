// Elves 工作区核心对话与输入区纯 TS 模型统一出口（零 DOM、零 React 依赖，按职责拆分为清晰子模块并保持 100% 向后兼容）。

export * from "./activityStreamModel";
export * from "./toolPresentationModel";
export * from "./conversationCoreModel";
export * from "./approvalElicitationModel";
export * from "./composerAutocompleteModel";
export * from "./composerModel";
export * from "./turnErrorModel";
export * from "./transcriptFeaturesModel";
export * from "./localInputsBridge";
export * from "./composerAttachments";
export * from "./composerFileMentions";

declare module "./conversationCoreModel" {
  interface TranscriptItem {
    /** 兼容结构化项类型标记（如 editedFilesSummary，用于直接驱动整轮末尾编辑文件汇总卡） */
    readonly kind?: string;
    /** 助手/用户正文内联引用的远程图片映射（供 MarkdownView 将 inline:/本地图片路径渲染为真实图片） */
    readonly remoteImages?: readonly Record<string, unknown>[];
    /** 助手/用户正文内联引用的远程视频映射（供 MarkdownView 渲染视频静态封面卡片） */
    readonly remoteVideos?: readonly Record<string, unknown>[];
    /** 整轮编辑文件汇总卡归属工作目录（用于相对路径裁剪） */
    readonly editedFilesCwd?: string;
  }

  interface TranscriptEditedFileEntry {
    /** 单文件内联 diff 文本（无外部右侧 Diff 回调时可在卡片内展开查看） */
    readonly diff?: string;
    /** 单文件多条变更记录（对齐 6072e9be6:features/messages/edited-files.js） */
    readonly records?: ReadonlyArray<{ readonly kind?: string; readonly diff?: string }>;
  }

  interface TranscriptMediaAsset {
    readonly source?: string;
    readonly name?: string;
  }
}
