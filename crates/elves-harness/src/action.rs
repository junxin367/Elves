//! Harness 后端动作强类型枚举（对外协议字符串零变更）。
//!
//! ARCH-001：真源已迁入叶级协议 crate [`elves_protocol_types::action`]，
//! 本文件作为薄重导出层保持 `crate::action::*` 100% 兼容。

#[allow(unused_imports)]
pub(crate) use elves_protocol_types::action::*;
