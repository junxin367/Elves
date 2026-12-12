//! Harness 后端动作强类型枚举（对外协议字符串零变更）。
//!
//! ARCH-001：真源已迁入叶级协议 crate [`elves_protocol_types::action`]，
//! 【向后兼容薄重导出层（计划退役：v0.3.0 或 2026-06-30 前将 crate 内引用统一改为直引 `elves_protocol_types::action` 后删除，已在架构优化方向索引退役清理台账登记）】。

#[allow(unused_imports)]
pub(crate) use elves_protocol_types::action::*;
