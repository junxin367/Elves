//! 独立原生子进程的标准输入派发；只管理授权和写入回执，不连接 Codex App。
use crate::codex_service::{ServiceDispatchGuard, ServiceDispatchPermit};
use anyhow::ensure;
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

#[derive(Debug)]
pub(crate) struct DispatchFailure {
    pub dispatched: bool,
    message: String,
}

impl DispatchFailure {
    pub(crate) fn unwritten(message: impl Into<String>) -> Self {
        Self {
            dispatched: false,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for DispatchFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DispatchFailure {}

pub(crate) struct WriteFrame {
    bytes: Vec<u8>,
    timeout: Option<Duration>,
    completion: oneshot::Sender<Result<(), String>>,
}

pub(crate) fn spawn_writer<W: AsyncWrite + Unpin + Send + 'static>(
    mut writer: W,
    default_timeout: Duration,
) -> (mpsc::Sender<WriteFrame>, JoinHandle<()>) {
    let (sender, mut receiver) = mpsc::channel::<WriteFrame>(1);
    let task = tokio::spawn(async move {
        while let Some(frame) = receiver.recv().await {
            let effective_timeout = frame.timeout.unwrap_or(default_timeout);
            let result = tokio::time::timeout(effective_timeout, writer.write_all(&frame.bytes))
                .await
                .map_err(|_| "写入 Codex 请求超时".to_string())
                .and_then(|result| result.map_err(|error| error.to_string()));
            let failed = result.is_err();
            let _ = frame.completion.send(result);
            if failed {
                break;
            }
        }
    });
    (sender, task)
}

struct TrustedPermit;
impl ServiceDispatchPermit for TrustedPermit {
    fn commit(
        self: Box<Self>,
        dispatch: Box<dyn FnOnce() -> anyhow::Result<()> + Send>,
    ) -> anyhow::Result<()> {
        dispatch()
    }
}

/// The permit encloses only the synchronous, bounded queue insertion.
pub(crate) async fn guarded_write(
    sender: &mpsc::Sender<WriteFrame>,
    bytes: Vec<u8>,
    guard: Option<&dyn ServiceDispatchGuard>,
    timeout: Duration,
) -> anyhow::Result<()> {
    let permit = match guard {
        Some(guard) => guard.prepare_dispatch().await.map_err(|error| {
            let message = format!("{error:#}");
            error.context(DispatchFailure {
                dispatched: false,
                message,
            })
        })?,
        None => Box::new(TrustedPermit) as Box<dyn ServiceDispatchPermit>,
    };
    let (completion, result) = oneshot::channel();
    let frame = WriteFrame {
        bytes,
        timeout: Some(timeout),
        completion,
    };
    let sender = sender.clone();
    let dispatched = Arc::new(AtomicBool::new(false));
    let queued = Arc::clone(&dispatched);
    let commit = permit.commit(Box::new(move || {
        sender
            .try_send(frame)
            .map_err(|_| anyhow::anyhow!("Codex 请求写入队列不可用"))?;
        queued.store(true, Ordering::Release);
        Ok(())
    }));
    if let Err(error) = commit {
        let message = format!("{error:#}");
        return Err(error.context(DispatchFailure {
            dispatched: dispatched.load(Ordering::Acquire),
            message,
        }));
    }
    ensure!(
        dispatched.load(Ordering::Acquire),
        "Codex 授权派发器未提交请求"
    );
    tokio::time::timeout(timeout, result)
        .await
        .map_err(|_| DispatchFailure {
            dispatched: true,
            message: "Codex 请求已派发，等待写入结果超时".to_string(),
        })?
        .map_err(|_| DispatchFailure {
            dispatched: true,
            message: "Codex 请求已派发，写入连接已关闭".to_string(),
        })?
        .map_err(|message| DispatchFailure {
            dispatched: true,
            message,
        })?;
    Ok(())
}

/// 判定一次派发失败是否属于通道写入前即被取消或拒绝的 `DispatchFailure { dispatched: false }`。
/// 与 `is_confirmed_not_sent` 不同，不匹配 `ApiError { outcome_unknown: false }`（例如 504 超时），
/// 供主/侧边空闲退订等需精确区分“守卫未写入取消”与“远端/超时失败”的调用方复用。
pub(crate) fn is_unwritten_dispatch_failure(err: &anyhow::Error) -> bool {
    err.downcast_ref::<DispatchFailure>()
        .is_some_and(|failure| !failure.dispatched)
}

/// 架构收敛（OPT-003 方案 B）：跨 Codex 主/侧边、Claude 与 Antigravity 统一判定一次派发失败是否“明确未送达”。
/// 覆盖业务/参数显式拒绝（`ApiError { outcome_unknown: false }`）与通道写入前失败（`DispatchFailure { dispatched: false }`），
/// 杜绝各引擎手写 downcast 遗漏分支导致明确未发出的消息误落入 `unknown` 锁死队列。
pub(crate) fn is_confirmed_not_sent(err: &anyhow::Error) -> bool {
    err.downcast_ref::<crate::ApiError>()
        .is_some_and(|error| !error.outcome_unknown)
        || is_unwritten_dispatch_failure(err)
}

/// 架构收敛（OPT-003 方案 B）：统一判定发送/创建回执是否属于“已确认被原生接受”，
/// 同时供 `conversation_naming` 与 `send_timing_tracker` 复用，消除多处散落字符串黑名单漂移。
pub(crate) fn is_confirmed_accepted_send_result(result: &Value) -> bool {
    result["ok"] == true
        && result["queued"] != true
        && !matches!(
            result["deliveryState"].as_str(),
            Some("queued" | "notSent" | "unknown" | "sending")
        )
        && result["rejected"] != true
        && result["confirmed"] != false
        && result["outcomeUnknown"] != true
}

/// 架构收敛（OPT-003 方案 B）：判定临时侧边 `side.sent` 中的回执是否仍处于未确认（在途 `sending` 或结果 `unknown`）保护态。
pub(crate) fn is_unconfirmed_side_receipt(result: &Value) -> bool {
    result["outcomeUnknown"] == true
        || matches!(
            result["deliveryState"].as_str(),
            Some("unknown" | "sending")
        )
}

/// 架构收敛（OPT-003 方案 B）：判定临时侧边 `side.sent` 中的回执是否可经人工 `removeQueued(confirmed: true)` 核销；
/// 严格排除在途 `deliveryState == "sending"` 占位，避免破坏并发防双发门禁。
pub(crate) fn is_removable_unknown_side_receipt(result: &Value) -> bool {
    result["deliveryState"] != "sending"
        && (result["outcomeUnknown"] == true || result["deliveryState"] == "unknown")
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    #[derive(Debug)]
    struct AuthorizationMarker;
    impl std::fmt::Display for AuthorizationMarker {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("authorization-marker")
        }
    }
    impl std::error::Error for AuthorizationMarker {}
    struct DeniedBeforePermit;
    #[async_trait]
    impl ServiceDispatchGuard for DeniedBeforePermit {
        async fn prepare_dispatch(&self) -> anyhow::Result<Box<dyn ServiceDispatchPermit>> {
            Err(AuthorizationMarker.into())
        }
    }

    #[tokio::test]
    async fn authorization_failure_keeps_its_original_error_type_for_http_mapping() {
        let (sender, _receiver) = mpsc::channel(1);
        let error = guarded_write(
            &sender,
            vec![1],
            Some(&DeniedBeforePermit),
            Duration::from_millis(20),
        )
        .await
        .unwrap_err();
        assert!(error.downcast_ref::<AuthorizationMarker>().is_some());
        let failure = error.downcast_ref::<DispatchFailure>().unwrap();
        assert!(!failure.dispatched);
        assert!(is_confirmed_not_sent(&error));
    }

    #[test]
    fn send_outcome_primitives_classify_errors_and_receipts_consistently() {
        use serde_json::json;

        assert!(is_confirmed_not_sent(&anyhow::Error::from(
            crate::ApiError::new(409, "rejected before send")
        )));
        assert!(!is_confirmed_not_sent(&anyhow::Error::from(
            crate::ApiError::new(503, "timeout").with_outcome_unknown(true)
        )));
        assert!(is_confirmed_not_sent(&anyhow::Error::from(
            DispatchFailure::unwritten("queue full")
        )));
        assert!(!is_confirmed_not_sent(&anyhow::Error::from(
            DispatchFailure {
                dispatched: true,
                message: "already written".into(),
            }
        )));
        assert!(!is_confirmed_not_sent(&anyhow::anyhow!("unknown io error")));

        assert!(is_confirmed_accepted_send_result(&json!({
            "ok": true, "confirmed": true, "deliveryState": "accepted"
        })));
        assert!(!is_confirmed_accepted_send_result(&json!({
            "ok": true, "confirmed": true, "deliveryState": "queued"
        })));
        assert!(!is_confirmed_accepted_send_result(&json!({
            "ok": true, "confirmed": true, "deliveryState": "notSent", "rejected": true
        })));
        assert!(!is_confirmed_accepted_send_result(&json!({
            "ok": true, "confirmed": false, "deliveryState": "unknown"
        })));
        assert!(!is_confirmed_accepted_send_result(&json!({
            "ok": true, "outcomeUnknown": true
        })));

        let sending = json!({"outcomeUnknown": true, "deliveryState": "sending"});
        let unknown = json!({"outcomeUnknown": true, "deliveryState": "unknown"});
        let not_sent =
            json!({"ok": true, "confirmed": true, "deliveryState": "notSent", "rejected": true});
        assert!(is_unconfirmed_side_receipt(&sending));
        assert!(is_unconfirmed_side_receipt(&unknown));
        assert!(!is_unconfirmed_side_receipt(&not_sent));
        assert!(!is_removable_unknown_side_receipt(&sending));
        assert!(is_removable_unknown_side_receipt(&unknown));
        assert!(!is_removable_unknown_side_receipt(&not_sent));
    }
}
