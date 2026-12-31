//! 多实例统一会话领域内核（Unified Session Kernel）公共强类型契约（阶段 U0）。
//! 严格遵守叶级 crate 边界（仅依赖标准库、`serde`、`serde_json`），以互斥代数类型根除非法布尔组合。

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

/// 开放字符串枚举共享宏：统一扁平字符串线协议，反序列化自动 `trim()`、拒绝空白串并优先匹配内置变体。
macro_rules! string_backed_open_enum {
    ($name:ident, { $($variant:ident => $wire:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, PartialEq, Eq, Hash)]
        pub enum $name {
            $($variant,)+
            Custom(String),
        }

        impl $name {
            pub fn as_str(&self) -> &str {
                match self {
                    $(Self::$variant => $wire,)+
                    Self::Custom(s) => s.as_str(),
                }
            }

            pub fn parse(raw: &str) -> Result<Self, &'static str> {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(concat!(stringify!($name), " must not be empty"));
                }
                Ok(match trimmed {
                    $($wire => Self::$variant,)+
                    other => Self::Custom(other.to_owned()),
                })
            }
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let raw = String::deserialize(deserializer)?;
                Self::parse(&raw).map_err(serde::de::Error::custom)
            }
        }
    };
}

pub mod capabilities;
pub mod error;
pub mod input;
pub mod interaction;
pub mod stream;
pub mod turn;
pub mod usage;

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_invariants;

pub use capabilities::{
    BackgroundTaskControlCapability, CanonicalSkillDescriptor, CapabilityBlocker,
    CapabilityPrerequisite, CapabilityState, CatalogCapabilities, CompactCapability,
    ForkCapability, GoalCapability, MessageEditCapability, OpenInCapabilities, OpenInIconKind,
    OpenInTargetCapability, PermissionApplyTiming, PermissionCapability, PermissionSchemaKind,
    PromptOptimizationCapability, SessionCapabilities, SideThreadCapability,
    SidebarRowCapabilities, SkillOriginScope, SkillTriggerSyntax,
};
pub use error::CanonicalTurnError;
pub use input::{
    InputRecordState, InputTransitionError, NormalizedUserInput, VerificationHoldReason,
};
pub use interaction::{
    ApprovalCategory, ApprovalOptionSpec, ApprovalViewSpec, BackgroundStopRequest,
    CanonicalPendingInteraction, HostRequestIdentity, NativeDecisionPayload, QuestionOptionSchema,
    QuestionSchema, VerifiedAnswers,
};
pub use stream::{PlanScope, SessionStreamEvent, StreamEventPayload};
pub use turn::{
    CanonicalTurnItem, CanonicalTurnLifecycle, CompletedOutcome, ConfigTransitionPlan,
    InterruptDisposition, PlanEntrySnapshot, PromptAstNode, PromptInputAst, ToolExecutionStatus,
    ToolSemanticKind, TurnOrigin, WindowPaginationState,
};
pub use usage::{
    AggregatedTokenBreakdown, CanonicalUsageSnapshot, TokenUsageBucket, UsagePoolKind,
    UsageWindowQuota,
};

/// 规范化条目/轮次 ID 最大 UTF-8 字节上限。
pub const MAX_CANONICAL_ID_BYTES: usize = 256;
const ID_HASH_SUFFIX_HEX_LEN: usize = 24;

/// 非空字符串强类型封装：在类型与反序列化边界统一拦截空串及纯空白串（Parse Don't Validate）。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct NonEmptyString(String);

impl NonEmptyString {
    pub fn try_new(raw: impl Into<String>) -> Option<Self> {
        let s = raw.into();
        if s.trim().is_empty() {
            None
        } else {
            Some(Self(s))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_inner(self) -> String {
        self.0
    }
}

impl AsRef<str> for NonEmptyString {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for NonEmptyString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl PartialEq<&str> for NonEmptyString {
    fn eq(&self, other: &&str) -> bool {
        self.0 == *other
    }
}

impl PartialEq<str> for NonEmptyString {
    fn eq(&self, other: &str) -> bool {
        self.0 == other
    }
}

impl Serialize for NonEmptyString {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for NonEmptyString {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::try_new(raw).ok_or_else(|| de::Error::custom("string must not be empty or blank"))
    }
}

const SHA256_INITIAL_STATE: [u32; 8] = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const SHA256_ROUND_CONSTANTS: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

fn compress_sha256_block(state: &mut [u32; 8], block: &[u8; 64]) {
    let mut w = [0u32; 64];
    for (idx, word) in w.iter_mut().take(16).enumerate() {
        let base = idx * 4;
        *word = u32::from_be_bytes([
            block[base],
            block[base + 1],
            block[base + 2],
            block[base + 3],
        ]);
    }
    for idx in 16..64 {
        let s0 = w[idx - 15].rotate_right(7) ^ w[idx - 15].rotate_right(18) ^ (w[idx - 15] >> 3);
        let s1 = w[idx - 2].rotate_right(17) ^ w[idx - 2].rotate_right(19) ^ (w[idx - 2] >> 10);
        w[idx] = w[idx - 16]
            .wrapping_add(s0)
            .wrapping_add(w[idx - 7])
            .wrapping_add(s1);
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for idx in 0..64 {
        let big_s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let ch = (e & f) ^ ((!e) & g);
        let temp1 = h
            .wrapping_add(big_s1)
            .wrapping_add(ch)
            .wrapping_add(SHA256_ROUND_CONSTANTS[idx])
            .wrapping_add(w[idx]);
        let big_s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let maj = (a & b) ^ (a & c) ^ (b & c);
        let temp2 = big_s0.wrapping_add(maj);
        h = g;
        g = f;
        f = e;
        e = d.wrapping_add(temp1);
        d = c;
        c = b;
        b = a;
        a = temp1.wrapping_add(temp2);
    }

    for (dst, addend) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
        *dst = dst.wrapping_add(addend);
    }
}

/// 纯标准库 FIPS 180-4 SHA-256 十六进制小写摘要（供 `norm_sha256` 与 `canonical_id_part` 共用，保持零外部加密依赖）。
pub fn kernel_sha256_hex(bytes: &[u8]) -> String {
    const HEX_LUT: &[u8; 16] = b"0123456789abcdef";
    let mut state = SHA256_INITIAL_STATE;
    let mut chunks = bytes.chunks_exact(64);
    for chunk in &mut chunks {
        let mut block = [0u8; 64];
        block.copy_from_slice(chunk);
        compress_sha256_block(&mut state, &block);
    }

    let rem = chunks.remainder();
    let bit_len = (bytes.len() as u64).wrapping_mul(8).to_be_bytes();
    let mut tail = [0u8; 128];
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 0x80;
    let total_tail_len = if rem.len() < 56 { 64 } else { 128 };
    tail[total_tail_len - 8..total_tail_len].copy_from_slice(&bit_len);

    for chunk in tail[..total_tail_len].chunks_exact(64) {
        let mut block = [0u8; 64];
        block.copy_from_slice(chunk);
        compress_sha256_block(&mut state, &block);
    }

    let mut out = String::with_capacity(64);
    for word in state {
        for byte in word.to_be_bytes() {
            out.push(HEX_LUT[(byte >> 4) as usize] as char);
            out.push(HEX_LUT[(byte & 0x0F) as usize] as char);
        }
    }
    out
}

/// 驱动实例类型（`Custom(String)` 零侵入承载 `DummyProvider` 等第 4 实例，符合开闭原则）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ProviderKind {
    Codex,
    Claude,
    Antigravity,
    Custom(String),
}

impl ProviderKind {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Antigravity => "antigravity",
            Self::Custom(name) => name.as_str(),
        }
    }

    /// 规范化解析实例类型：剥离可选 `"custom:"` 前缀后重新匹配内置变体，确保序列化-反序列化严格双射。
    pub fn parse(raw: &str) -> Result<Self, &'static str> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("provider kind must not be empty");
        }
        let candidate = match trimmed.strip_prefix("custom:") {
            Some(rest) => {
                let inner = rest.trim();
                if inner.is_empty() {
                    return Err("custom provider kind must not be empty");
                }
                if inner.starts_with("custom:") {
                    return Err("nested custom: prefix is not allowed in provider kind");
                }
                inner
            }
            None => trimmed,
        };
        match candidate {
            "codex" => Ok(Self::Codex),
            "claude" => Ok(Self::Claude),
            "antigravity" => Ok(Self::Antigravity),
            other => Ok(Self::Custom(other.to_owned())),
        }
    }
}

impl Serialize for ProviderKind {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ProviderKind {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(de::Error::custom)
    }
}

/// Expand-Contract 客户端协议握手版本（`X-Elves-Client-Schema: 2` / `?schema=2`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ClientSchemaVersion {
    #[default]
    V1Legacy,
    V2Canonical,
}

impl ClientSchemaVersion {
    pub fn from_wire_hint(raw: Option<&str>) -> Self {
        match raw.and_then(|s| s.trim().parse::<u32>().ok()) {
            Some(v) if v >= 2 => Self::V2Canonical,
            _ => Self::V1Legacy,
        }
    }
}

/// 超长原生条目/轮次 ID（`> 256 B`）安全压缩纯函数：`前段 UTF-8 字符边界安全截断 + "#" + sha256(full_id)[..24]`。
pub fn canonical_id_part(raw_id: &str) -> String {
    if raw_id.len() <= MAX_CANONICAL_ID_BYTES {
        return raw_id.to_owned();
    }
    let digest = kernel_sha256_hex(raw_id.as_bytes());
    let suffix_len = 1 + ID_HASH_SUFFIX_HEX_LEN;
    let mut prefix_end = MAX_CANONICAL_ID_BYTES - suffix_len;
    while prefix_end > 0 && !raw_id.is_char_boundary(prefix_end) {
        prefix_end -= 1;
    }
    let mut out = String::with_capacity(prefix_end + suffix_len);
    out.push_str(&raw_id[..prefix_end]);
    out.push('#');
    out.push_str(&digest[..ID_HASH_SUFFIX_HEX_LEN]);
    out
}
