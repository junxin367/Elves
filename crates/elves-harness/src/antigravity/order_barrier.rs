//! 同一条 ACP 连接上“通知”与“回执 / 反向请求”的先后顺序保证。
//!
//! 用户要求（AGY-009）：同一条原生回复不得被拆成两条消息，审批和问答卡也不能早于它所属的工具卡出现。
//! ACP v1 把一轮的结束放在 `session/prompt` 的 RPC 回执里，而正文片段走 `session/update` 通知；
//! 工具审批、问答则是 Agent 发来的反向请求。收帧任务把三类消息分进各自的队列，由不同任务消费，
//! 谁先处理完谁先生效：回执任务可能先收尾轮次，最后一个文字片段随后才落成第二条消息。
//!
//! 做法：收帧任务读到回执或反向请求时，先在通知队列里追加一个屏障帧，再把回执/请求交给各自的消费者，
//! 并附上等待句柄；通知泵按序读到屏障帧即释放它，消费者在处理前等待释放。这样顺序由同一条通知队列的
//! 先后决定，而不是靠任务调度碰运气。
//!
//! 有意不把三类消息并进一个消费者：请求处理要拿会话锁，而发送、停止、编辑回退等命令会在整个命令期间持锁
//! （回退还会驱动终端界面，可能持锁很久）；并进同一个消费者会让通知流一起被卡住。这里的等待只发生在
//! 请求/回执一侧，通知泵从不等待它们，因此不会形成互相等待。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::watch;

/// 追加在通知队列里的屏障帧方法名；通知泵读到它即放行对应的等待方。
const ORDER_BARRIER_METHOD: &str = "$/elves/order_barrier";
/// 等待通知泵追上的上限；超时只记诊断并按原行为继续，不能因通知泵异常把回执或审批永久挡住。
/// 测试里取 2 秒：既给“故意卡住通知泵 600 毫秒”的用例留足余量，又让超时回退用例在可接受时间内跑完。
#[cfg(not(test))]
pub(super) const ORDER_BARRIER_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(test)]
pub(super) const ORDER_BARRIER_TIMEOUT: Duration = Duration::from_secs(2);
/// 等待超过这个时长但未超时，也记一条诊断，便于现场发现“通知处理变慢”而不必等到超时。
const ORDER_BARRIER_SLOW: Duration = Duration::from_secs(1);

/// 一条 ACP 连接上的全部屏障与通知泵挂载计数。
#[derive(Default)]
pub(crate) struct OrderBarriers {
    open: Mutex<HashMap<u64, watch::Sender<bool>>>,
    next_id: AtomicU64,
    // 用计数而不是布尔值：万一同一连接被挂载过两次泵，先退出的泵不能把仍在工作的泵标记成不存在。
    pumps: AtomicUsize,
}

/// 等待句柄：被释放之前，消费者不应处理对应的回执或请求。
#[derive(Clone, Debug)]
pub(crate) struct OrderWait {
    released: watch::Receiver<bool>,
    // 屏障帧入队的时刻：超时从这里起算，而不是从消费者开始等待起算。请求消费者是顺序处理的，
    // 通知泵长时间卡住时，排在后面的请求不能各自再等满一个上限，否则 N 个请求会累计等 N 倍时长。
    issued: Instant,
}

/// 通知泵存活期间持有；最后一个泵退出时放行全部等待方（之后不会再有人处理通知）。
pub(super) struct PumpGuard {
    barriers: Arc<OrderBarriers>,
}

impl OrderBarriers {
    pub(super) fn attach(self: &Arc<Self>) -> PumpGuard {
        self.pumps.fetch_add(1, Ordering::AcqRel);
        PumpGuard {
            barriers: self.clone(),
        }
    }

    /// 收帧任务在交付回执或请求之前调用：返回应追加到通知队列的屏障帧和等待句柄。
    /// 通知泵尚未挂载（握手阶段、临时连接、单元测试）时返回 `None`，此时没有可等的顺序，也不能白等超时。
    pub(crate) fn issue(&self) -> Option<(Value, OrderWait)> {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        // 在持锁状态下检查泵计数并登记，与泵守卫释放时的清理互斥，避免登记后无人放行。
        if self.pumps.load(Ordering::Acquire) == 0 {
            return None;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (sender, released) = watch::channel(false);
        open.insert(id, sender);
        let marker = json!({ "method": ORDER_BARRIER_METHOD, "params": { "barrierId": id } });
        Some((
            marker,
            OrderWait {
                released,
                issued: Instant::now(),
            },
        ))
    }

    /// 通知泵读到屏障帧时调用，放行对应的等待方。
    pub(super) fn release(&self, id: u64) {
        let sender = self
            .open
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
        if let Some(sender) = sender {
            let _ = sender.send(true);
        }
    }

    #[cfg(test)]
    pub(super) fn pump_count(&self) -> usize {
        self.pumps.load(Ordering::Acquire)
    }

    #[cfg(test)]
    pub(super) fn open_count(&self) -> usize {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

impl Drop for PumpGuard {
    fn drop(&mut self) {
        if self.barriers.pumps.fetch_sub(1, Ordering::AcqRel) == 1 {
            let drained: Vec<_> = self
                .barriers
                .open
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .drain()
                .collect();
            for (_, sender) in drained {
                let _ = sender.send(true);
            }
        }
    }
}

/// 入站帧的方法名是否与屏障帧相同。屏障帧只能由本进程的收帧任务签发；
/// Agent 发来的同名帧一律丢弃，否则它能凭可猜的递增编号提前放行屏障，让排序保证失效。
pub(super) fn is_barrier_method(frame: &Value) -> bool {
    frame["method"] == ORDER_BARRIER_METHOD
}

/// 若该通知队列帧是屏障帧，返回屏障编号。
pub(super) fn barrier_id(frame: &Value) -> Option<u64> {
    (frame["method"] == ORDER_BARRIER_METHOD)
        .then(|| frame["params"]["barrierId"].as_u64())
        .flatten()
}

impl OrderWait {
    /// 等到通知泵处理完排在本回执/请求之前的全部通知；`kind` 只用于诊断（`prompt` 或 `request`）。
    /// 上限从屏障入队时起算，已等够上限的会立即返回。
    pub(crate) async fn wait(mut self, kind: &'static str) {
        if *self.released.borrow() {
            return;
        }
        let remaining = ORDER_BARRIER_TIMEOUT.saturating_sub(self.issued.elapsed());
        // `wait_for` 返回 Err 表示发送端已全部释放（连接和全部泵都已结束，再没有通知要处理），与放行等价，
        // 所以这里只把超时当作“没等到”。
        let outcome =
            tokio::time::timeout(remaining, self.released.wait_for(|released| *released)).await;
        // 记录的是从屏障入队到放行的总耗时，即通知处理落后于收帧的时长。
        let waited = self.issued.elapsed();
        if outcome.is_err() {
            // 不含任何会话正文；超时后保持原行为继续处理，避免通知泵异常时卡住整轮结束或审批。
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.antigravity_order_barrier_timeout",
                json!({"kind": kind, "waitedMs": waited.as_millis() as u64}),
            );
        } else if waited >= ORDER_BARRIER_SLOW {
            let _ = crate::diagnostic_log::append_diagnostic_log(
                "harness.antigravity_order_barrier_slow",
                json!({"kind": kind, "waitedMs": waited.as_millis() as u64}),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issue_is_none_until_a_pump_is_attached() {
        let barriers = Arc::new(OrderBarriers::default());
        assert!(barriers.issue().is_none(), "没有通知泵时没有可等的顺序");
        let guard = barriers.attach();
        assert!(barriers.issue().is_some());
        drop(guard);
        assert!(barriers.issue().is_none(), "泵退出后不再发屏障");
    }

    #[tokio::test]
    async fn wait_returns_only_after_release() {
        let barriers = Arc::new(OrderBarriers::default());
        let _guard = barriers.attach();
        let (marker, wait) = barriers.issue().unwrap();
        let id = barrier_id(&marker).unwrap();
        let waiting = tokio::spawn(wait.wait("request"));
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(!waiting.is_finished(), "屏障未释放前必须一直等");
        barriers.release(id);
        tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(barriers.open_count(), 0);
    }

    #[tokio::test]
    async fn release_before_wait_does_not_block() {
        let barriers = Arc::new(OrderBarriers::default());
        let _guard = barriers.attach();
        let (marker, wait) = barriers.issue().unwrap();
        barriers.release(barrier_id(&marker).unwrap());
        tokio::time::timeout(Duration::from_millis(200), wait.wait("prompt"))
            .await
            .unwrap();
    }

    // 同一连接若被挂载过两次泵，先退出的泵不能提前放行屏障，也不能把仍存活的泵标记成不存在。
    #[tokio::test]
    async fn guard_keeps_barriers_until_last_pump_exits() {
        let barriers = Arc::new(OrderBarriers::default());
        let first = barriers.attach();
        let second = barriers.attach();
        let (_, wait) = barriers.issue().unwrap();
        drop(first);
        assert_eq!(barriers.pump_count(), 1);
        assert_eq!(barriers.open_count(), 1, "仍有泵存活，屏障不能被放行");
        let waiting = tokio::spawn(wait.wait("request"));
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!waiting.is_finished());
        drop(second);
        assert_eq!(barriers.pump_count(), 0);
        tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(barriers.open_count(), 0);
    }

    // 屏障帧只由方法名识别；普通通知和缺少编号的帧不能被误认。
    #[test]
    fn barrier_frame_is_recognized_only_by_method() {
        let barriers = Arc::new(OrderBarriers::default());
        let _guard = barriers.attach();
        let (marker, _wait) = barriers.issue().unwrap();
        assert!(barrier_id(&marker).is_some());
        assert_eq!(
            barrier_id(&json!({"method":"session/update","params":{"barrierId":9}})),
            None
        );
        assert_eq!(
            barrier_id(&json!({"method": ORDER_BARRIER_METHOD, "params": {}})),
            None
        );
    }

    // 通知泵被长时间卡住时，顺序处理的请求消费者不能每个请求各等满一个上限（N 个请求累计 N 倍）；
    // 超时从屏障入队时起算，先到的等满上限后，同一时刻入队的其余屏障应立即放行。
    #[tokio::test]
    async fn stalled_pump_makes_queued_waits_share_one_deadline() {
        let barriers = Arc::new(OrderBarriers::default());
        let _guard = barriers.attach();
        let waits: Vec<_> = (0..4).map(|_| barriers.issue().unwrap().1).collect();
        let started = Instant::now();
        for wait in waits {
            wait.wait("request").await;
        }
        let waited = started.elapsed();
        assert!(
            waited >= ORDER_BARRIER_TIMEOUT.saturating_sub(Duration::from_millis(200)),
            "第一个应等满上限，实际 {waited:?}"
        );
        assert!(
            waited < ORDER_BARRIER_TIMEOUT + Duration::from_millis(800),
            "其余屏障应立即放行而不是各等一个上限，实际 {waited:?}"
        );
    }

    // 屏障编号单调递增且互不覆盖，并发登记的等待方各自独立。
    #[tokio::test]
    async fn concurrent_barriers_are_independent() {
        let barriers = Arc::new(OrderBarriers::default());
        let _guard = barriers.attach();
        let (first, first_wait) = barriers.issue().unwrap();
        let (second, second_wait) = barriers.issue().unwrap();
        assert_ne!(barrier_id(&first), barrier_id(&second));
        barriers.release(barrier_id(&second).unwrap());
        tokio::time::timeout(Duration::from_millis(300), second_wait.wait("request"))
            .await
            .unwrap();
        let still_waiting = tokio::time::timeout(
            Duration::from_millis(150),
            first_wait.clone().wait("prompt"),
        )
        .await;
        assert!(still_waiting.is_err(), "释放第二个屏障不能放行第一个");
        barriers.release(barrier_id(&first).unwrap());
        tokio::time::timeout(Duration::from_millis(300), first_wait.wait("prompt"))
            .await
            .unwrap();
    }
}
