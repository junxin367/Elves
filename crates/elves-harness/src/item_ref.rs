//! 会话条目与轮次的零拷贝只读视图（OPT-007 WP-C 最小试点）。
//!
//! ARCH-001：真源已迁入叶级协议 crate [`elves_protocol_types::item_ref`]，
//! 本文件作为薄重导出层保持 `crate::item_ref::*` 100% 兼容。

#[allow(unused_imports)]
pub(crate) use elves_protocol_types::item_ref::*;
