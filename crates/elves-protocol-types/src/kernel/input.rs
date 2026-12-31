//! 输入控制字符无损清洗原语与互斥单向 `InputRecordState`（U0-1 / ARCH-101）。

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

use super::{NonEmptyString, kernel_sha256_hex};

/// 无损确定性用户输入规范化产物（根治 `UI-046` 分支 B `U+0008` 核销失配与 `0x7F` 连环报错）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedUserInput {
    pub text: String,
    pub stripped_control_count: usize,
    pub norm_sha256: String,
}

impl NormalizedUserInput {
    /// 清洗换行符（`\r\n` / `\r` -> `\n`）并剥离除 `\n`、`\t` 外的 C0 控制字符（含 `U+0008`）与 `0x7F` DEL。
    pub fn sanitize(raw: &str) -> Self {
        let mut text = String::with_capacity(raw.len());
        let mut stripped_control_count = 0usize;
        let mut chars = raw.chars().peekable();

        while let Some(ch) = chars.next() {
            if ch == '\r' {
                if chars.peek() == Some(&'\n') {
                    let _ = chars.next();
                }
                text.push('\n');
                continue;
            }
            let code = ch as u32;
            if (code <= 0x1F && ch != '\n' && ch != '\t') || code == 0x7F {
                stripped_control_count += 1;
                continue;
            }
            text.push(ch);
        }

        let norm_sha256 = kernel_sha256_hex(text.as_bytes());
        Self {
            text,
            stripped_control_count,
            norm_sha256,
        }
    }
}

/// 待人工或后台退避核实的挂起原因枚举。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    remote = "Self",
    tag = "kind",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum VerificationHoldReason {
    /// 同轮多条同文无原生 ID 引导部分丢包（`0 < observed_native_count < pending_count`），严禁盲配串认。
    #[serde(rename_all = "camelCase")]
    AmbiguousDuplicateWithoutNativeId {
        pending_count: u32,
        observed_native_count: u32,
    },
    /// 发送请求超时或传输中断导致回执未知。
    UnknownDeliveryReceipt,
    /// 宿主在回执落定前断连或退出。
    HostDisconnectedBeforeAck,
    /// 存储或 WSL 宿主暂不可达。
    #[serde(rename_all = "camelCase")]
    StorageOrTransportTransient { detail: String },
}

impl VerificationHoldReason {
    pub const fn validate_invariants(&self) -> Result<(), &'static str> {
        if let Self::AmbiguousDuplicateWithoutNativeId {
            pending_count,
            observed_native_count,
        } = self
            && (*observed_native_count == 0 || *observed_native_count >= *pending_count)
        {
            return Err(
                "AmbiguousDuplicateWithoutNativeId requires 0 < observed_native_count < pending_count",
            );
        }
        Ok(())
    }
}

impl Serialize for VerificationHoldReason {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for VerificationHoldReason {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        if let Some(obj) = value.as_object()
            && matches!(
                obj.get("kind").and_then(|v| v.as_str()),
                Some("unknownDeliveryReceipt" | "hostDisconnectedBeforeAck")
            )
            && obj.len() > 1
        {
            return Err(de::Error::custom(
                "unknown field in VerificationHoldReason unit variant",
            ));
        }
        let parsed = Self::deserialize(value).map_err(de::Error::custom)?;
        parsed.validate_invariants().map_err(de::Error::custom)?;
        Ok(parsed)
    }
}

/// 输入账本状态非法逆向或终态变更报错。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputTransitionError {
    pub from: &'static str,
    pub to: &'static str,
    pub detail: &'static str,
}

impl fmt::Display for InputTransitionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "illegal InputRecordState transition {} -> {}: {}",
            self.from, self.to, self.detail
        )
    }
}

impl std::error::Error for InputTransitionError {}

/// 输入与引导账本单调互斥状态机（物理消灭 `pendingSteering + nativeMatched + settled` 布尔双写）。
///
/// 不变量：`Committed` 与 `Cancelled` 为不可逆终态，且 `Committed` 物理不含任何待生效布尔字段；
/// `ReturnedToQueue` 为非终态，允许按 `paused` 标记恢复重入 `Queued` 或转入 `Cancelled`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    remote = "Self",
    tag = "state",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum InputRecordState {
    #[serde(rename_all = "camelCase")]
    Queued { position: u32, paused: bool },
    #[serde(rename_all = "camelCase")]
    Dispatched { dispatched_at_ms: i64, attempt: u32 },
    #[serde(rename_all = "camelCase")]
    PendingSteer {
        accepted_at_ms: i64,
        target_turn_id: NonEmptyString,
    },
    #[serde(rename_all = "camelCase")]
    PendingVerification {
        since_ms: i64,
        hold_reason: VerificationHoldReason,
        abandon_unlock_at_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    Committed {
        turn_id: NonEmptyString,
        native_item_id: NonEmptyString,
        committed_at_ms: i64,
    },
    #[serde(rename_all = "camelCase")]
    ReturnedToQueue {
        returned_at_ms: i64,
        paused: bool,
        reason: NonEmptyString,
    },
    #[serde(rename_all = "camelCase")]
    Cancelled {
        cancelled_at_ms: i64,
        reason: NonEmptyString,
    },
}

impl InputRecordState {
    pub const fn state_name(&self) -> &'static str {
        match self {
            Self::Queued { .. } => "queued",
            Self::Dispatched { .. } => "dispatched",
            Self::PendingSteer { .. } => "pendingSteer",
            Self::PendingVerification { .. } => "pendingVerification",
            Self::Committed { .. } => "committed",
            Self::ReturnedToQueue { .. } => "returnedToQueue",
            Self::Cancelled { .. } => "cancelled",
        }
    }

    pub const fn is_terminal(&self) -> bool {
        matches!(self, Self::Committed { .. } | Self::Cancelled { .. })
    }

    pub const fn validate_invariants(&self) -> Result<(), &'static str> {
        match self {
            Self::Dispatched { attempt, .. } if *attempt < 1 => {
                Err("Dispatched.attempt must be >= 1")
            }
            Self::PendingVerification {
                since_ms,
                hold_reason,
                abandon_unlock_at_ms,
            } => {
                if *abandon_unlock_at_ms < *since_ms {
                    return Err("PendingVerification.abandon_unlock_at_ms must be >= since_ms");
                }
                hold_reason.validate_invariants()
            }
            _ => Ok(()),
        }
    }

    pub fn can_transition_to(&self, next: &Self) -> bool {
        self.validate_transition(next).is_ok()
    }

    fn validate_transition(&self, next: &Self) -> Result<(), InputTransitionError> {
        let err = |detail: &'static str| InputTransitionError {
            from: self.state_name(),
            to: next.state_name(),
            detail,
        };
        if let Err(detail) = self.validate_invariants() {
            return Err(err(detail));
        }
        if let Err(detail) = next.validate_invariants() {
            return Err(err(detail));
        }
        match (self, next) {
            (Self::Committed { .. }, _) | (Self::Cancelled { .. }, _) => {
                Err(err("terminal InputRecordState cannot transition further"))
            }
            (
                Self::Queued { .. },
                Self::Queued { .. }
                | Self::Dispatched { .. }
                | Self::PendingSteer { .. }
                | Self::Cancelled { .. },
            ) => Ok(()),
            (Self::Dispatched { attempt: cur, .. }, Self::Dispatched { attempt: nxt, .. }) => {
                if nxt > cur {
                    Ok(())
                } else {
                    Err(err("Dispatched retry attempt must strictly increase"))
                }
            }
            (
                Self::Dispatched { .. },
                Self::PendingSteer { .. }
                | Self::PendingVerification { .. }
                | Self::Committed { .. }
                | Self::ReturnedToQueue { .. }
                | Self::Cancelled { .. },
            ) => Ok(()),
            (
                Self::PendingSteer { .. },
                Self::PendingVerification { .. }
                | Self::Committed { .. }
                | Self::ReturnedToQueue { .. }
                | Self::Cancelled { .. },
            ) => Ok(()),
            (
                Self::PendingVerification { .. },
                Self::PendingVerification { .. }
                | Self::Committed { .. }
                | Self::ReturnedToQueue { .. }
                | Self::Cancelled { .. },
            ) => Ok(()),
            (Self::ReturnedToQueue { .. }, Self::Queued { .. } | Self::Cancelled { .. }) => Ok(()),
            _ => Err(err("reverse or skipping-backward transition is forbidden")),
        }
    }

    /// 执行单向状态转移；非法逆向回跳、非法不变量或终态二次修改将被拒绝且原状态保持不变。
    pub fn transition_to(&mut self, next: Self) -> Result<(), InputTransitionError> {
        self.validate_transition(&next)?;
        *self = next;
        Ok(())
    }
}

impl Serialize for InputRecordState {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        Self::serialize(self, serializer)
    }
}

impl<'de> Deserialize<'de> for InputRecordState {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let state = Self::deserialize(deserializer)?;
        state.validate_invariants().map_err(de::Error::custom)?;
        Ok(state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nes(s: &str) -> NonEmptyString {
        NonEmptyString::try_new(s).unwrap()
    }

    #[test]
    fn sanitize_strips_u0008_reproducing_ui046_564_to_563_alignment() {
        let prefix = "请优先收敛多实例统一内核账本".repeat(20);
        let suffix = "并确保水平水位扫描零盲配串认".repeat(20);
        let raw = format!("{prefix}\u{0008}{suffix}收口!");
        assert_eq!(raw.chars().count(), 564);
        let sanitized = NormalizedUserInput::sanitize(&raw);
        let clean = NormalizedUserInput::sanitize(&format!("{prefix}{suffix}收口!"));
        assert_eq!(sanitized.text.chars().count(), 563);
        assert_eq!(sanitized.stripped_control_count, 1);
        assert_eq!(sanitized.norm_sha256, clean.norm_sha256);
    }

    #[test]
    fn sanitize_strips_c0_and_del_while_preserving_tab_lf_crlf_and_multibyte_utf8() {
        let raw = "line1\tindent\x00\x07\x08\x0B\x0C\x1B\x1F\x7F\r\nline2\r你好👨‍👩‍👧‍👦 `raw`";
        let res = NormalizedUserInput::sanitize(raw);
        assert_eq!(res.text, "line1\tindent\nline2\n你好👨‍👩‍👧‍👦 `raw`");
        assert_eq!(res.stripped_control_count, 8);
        assert_eq!(
            NormalizedUserInput::sanitize(&res.text).norm_sha256,
            res.norm_sha256
        );
    }

    #[test]
    fn returned_to_queue_reenters_queued_or_cancels_and_cancelled_is_terminal() {
        let mut st = InputRecordState::PendingSteer {
            accepted_at_ms: 100,
            target_turn_id: nes("turn-1"),
        };
        st.transition_to(InputRecordState::ReturnedToQueue {
            returned_at_ms: 200,
            paused: true,
            reason: nes("host_exited"),
        })
        .unwrap();
        assert!(!st.is_terminal());
        assert!(
            st.transition_to(InputRecordState::Dispatched {
                dispatched_at_ms: 250,
                attempt: 1,
            })
            .is_err()
        );
        st.transition_to(InputRecordState::Queued {
            position: 0,
            paused: false,
        })
        .unwrap();
        st.transition_to(InputRecordState::Cancelled {
            cancelled_at_ms: 300,
            reason: nes("user_deleted"),
        })
        .unwrap();
        assert!(st.is_terminal());
        assert!(
            st.transition_to(InputRecordState::Queued {
                position: 0,
                paused: false,
            })
            .is_err()
        );
    }
}
