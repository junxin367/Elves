//! Elves / Harness 构建身份与共享只读文本资源。产品不再向 Codex App 提供任何页面注入。
// 版本交接能力变更时递增；安装器用它拒绝把不支持 handoff 的旧 Harness 当成可接管服务。
pub const DIAGNOSTIC_BUILD_ID: &str = "elves-harness-native-r2";

/// 默认上下文压缩提示词（唯一源），供 Harness 实例设置与未自定义压缩提示词的 Codex 会话复用。
pub const DEFAULT_COMPACTION_PROMPT: &str = include_str!("../assets/default-compaction-prompt.md");
