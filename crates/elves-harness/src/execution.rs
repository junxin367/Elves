//! 远程执行路径的约束与诊断；不记录提示词、附件或授权凭据。
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use serde_json::{Value, json};

use super::HarnessAuthorization;

// 只保留最近 256 条请求元数据，限制常驻内存；完整写操作轨迹仍进入已有轮转日志。
const MAX_RECORDS: usize = 256;

// 用户要求（2026-11-29）诊断日志降噪：执行记录原先每次调用都写一条，实测 10 小时约 6,000 条、
// 占诊断日志体积 45%，真正的故障记录因此被提前轮转掉。现在逐条写入的只有写操作（带客户端请求 ID）、
// 结果不是 completed 的调用（失败、拒绝、结果未知、入队）和耗时达到 1 秒的调用；其余快速成功的读取
// 按分钟汇总为一条 `remote_access.execution_summary`（各 action 的次数、50/90 分位与最大耗时）。
// 内存中最近 256 条审计记录（诊断页使用）不受影响，仍逐条保留。
const SLOW_EXECUTION_MS: u64 = 1_000;
const SUMMARY_WINDOW_MS: u64 = 60_000;

tokio::task_local! {
    static CURRENT: Scope;
}

#[derive(Default)]
pub(super) struct Audit {
    records: Mutex<VecDeque<Value>>,
}

impl Audit {
    pub fn snapshot(&self) -> Value {
        json!({
            "records":self.records.lock().unwrap_or_else(|e| e.into_inner()).clone()
        })
    }

    fn record(&self, value: Value) {
        let mut records = self.records.lock().unwrap_or_else(|e| e.into_inner());
        records.push_back(value);
        while records.len() > MAX_RECORDS {
            records.pop_front();
        }
    }
}

#[derive(Default)]
struct Progress {
    transports: BTreeSet<&'static str>,
    transport: Option<&'static str>,
    write_transport: Option<&'static str>,
    phase: String,
}

#[derive(Clone)]
pub(super) struct Scope {
    audit: Arc<Audit>,
    metadata: Value,
    progress: Arc<Mutex<Progress>>,
    /// 带客户端请求 ID 的写操作；这类调用总是逐条写入诊断日志。
    write: bool,
}

impl Scope {
    pub fn service(
        audit: Arc<Audit>,
        action: &str,
        payload: &Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> Self {
        if let Ok(scope) = CURRENT.try_with(Clone::clone)
            && Arc::ptr_eq(&scope.audit, &audit)
        {
            return scope;
        }
        Self::new(audit, action, payload, authorization)
    }

    pub fn new(
        audit: Arc<Audit>,
        action: &str,
        payload: &Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> Self {
        // 所有远程调用都记录在服务执行作用域中。
        let request_id = authorization
            .and_then(|a| a.request_id.clone())
            .or_else(|| {
                CURRENT
                    .try_with(|scope| scope.metadata["requestId"].as_str().map(str::to_owned))
                    .ok()
                    .flatten()
            })
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let write = authorization.is_some_and(|authorization| authorization.request_id.is_some());
        Self {
            audit,
            write,
            metadata: json!({
                "requestId":request_id,"action":action,
                "deviceId":authorization.map(|a| a.device.id.as_str()),
                "threadId":payload["threadId"].as_str().filter(|id| id.len() <= 128
                    && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))),
                "mode":"service"
            }),
            progress: Arc::new(Mutex::new(Progress::default())),
        }
    }

    pub fn run<F: Future>(self, future: F) -> impl Future<Output = F::Output> {
        // 将业务 Future 放到堆上，避免多层权限作用域放大 Windows 工作线程的栈占用。
        let future = Box::pin(future);
        async move { CURRENT.scope(self, future).await }
    }

    pub fn recorded<F>(self, future: F) -> impl Future<Output = anyhow::Result<Value>>
    where
        F: Future<Output = anyhow::Result<Value>>,
    {
        let future = Box::pin(future);
        async move {
            let scope = self;
            let started = Instant::now();
            let mut result = scope.clone().run(future).await;
            let mut record = scope.metadata.clone();
            let progress = scope.progress.lock().unwrap_or_else(|e| e.into_inner());
            record["executionTransport"] = json!(progress.write_transport.or(progress.transport));
            record["transports"] = json!(progress.transports);
            record["phase"] = json!(progress.phase);
            record["durationMs"] = json!(started.elapsed().as_millis() as u64);
            record["timeMs"] = json!(elves_core::now_ms());
            record["outcome"] = json!(match &result {
                Ok(value) if value["outcomeUnknown"] == true => "unknown",
                Ok(value) if value["deliveryState"] == "queued" => "queued",
                Ok(value) if value["ok"] == false => "rejected",
                Ok(_) => "completed",
                Err(_) => "failed",
            });
            if let Ok(value) = &mut result
                && value.is_object()
                && !record["executionTransport"].is_null()
                && value.get("executionTransport").is_none()
            {
                value["executionTransport"] = record["executionTransport"].clone();
            }
            // 每次业务请求保存最终通道；流式轮询不逐次写文件，避免诊断挤占事件处理。
            if scope.metadata["action"] != "events" {
                scope.audit.record(record.clone());
                // 失败原因只写本机诊断日志（不进网页可读的审计记录）：没有它，反复失败的读取只能看到次数。
                if let Some(reason) = failure_summary(&result) {
                    record["error"] = json!(reason);
                }
                let duration_ms = record["durationMs"].as_u64().unwrap_or(0);
                if logs_individually(scope.write, &record["outcome"], duration_ms) {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "remote_access.execution",
                        record,
                    );
                } else {
                    summarize(
                        record["action"].as_str().unwrap_or(""),
                        duration_ms,
                        elves_core::now_ms(),
                    );
                }
            }
            result
        }
    }
}

/// 是否逐条写入诊断日志，规则见 `SLOW_EXECUTION_MS` 处的说明。
fn logs_individually(write: bool, outcome: &Value, duration_ms: u64) -> bool {
    write || outcome != "completed" || duration_ms >= SLOW_EXECUTION_MS
}

/// 当前一分钟窗口内快速成功读取的耗时，按 action 分组。
#[derive(Default)]
struct Summary {
    window_start_ms: u64,
    actions: BTreeMap<String, Vec<u64>>,
}

impl Summary {
    fn add(&mut self, action: &str, duration_ms: u64, now_ms: u64) {
        if self.actions.is_empty() {
            self.window_start_ms = now_ms;
        }
        self.actions
            .entry(action.to_owned())
            .or_default()
            .push(duration_ms);
    }

    /// 窗口满一分钟（或 `force`）时取出汇总记录并清空窗口；没有待汇总的调用时返回 None。
    fn take(&mut self, now_ms: u64, force: bool) -> Option<Value> {
        if self.actions.is_empty()
            || !force && now_ms.saturating_sub(self.window_start_ms) < SUMMARY_WINDOW_MS
        {
            return None;
        }
        let actions = std::mem::take(&mut self.actions)
            .into_iter()
            .map(|(action, mut durations)| {
                durations.sort_unstable();
                let stats = json!({"count":durations.len(),
                    "p50Ms":percentile(&durations, 50),"p90Ms":percentile(&durations, 90),
                    "maxMs":durations.last().copied().unwrap_or(0)});
                (action, stats)
            })
            .collect::<serde_json::Map<_, _>>();
        Some(json!({"windowStartMs":self.window_start_ms,"windowEndMs":now_ms,"actions":actions}))
    }
}

/// 最近秩法分位数；`sorted` 已按升序排列且非空。
fn percentile(sorted: &[u64], percent: usize) -> u64 {
    let rank = (sorted.len() * percent).div_ceil(100).max(1);
    sorted[rank.min(sorted.len()) - 1]
}

fn summary() -> &'static Mutex<Summary> {
    static SUMMARY: OnceLock<Mutex<Summary>> = OnceLock::new();
    SUMMARY.get_or_init(Mutex::default)
}

fn summarize(action: &str, duration_ms: u64, now_ms: u64) {
    let due = {
        let mut summary = summary().lock().unwrap_or_else(|e| e.into_inner());
        let due = summary.take(now_ms, false);
        summary.add(action, duration_ms, now_ms);
        due
    };
    if let Some(record) = due {
        let _ =
            crate::diagnostic_log::append_diagnostic_log("remote_access.execution_summary", record);
    }
}

/// 写出已满一分钟的执行汇总；监控循环每 2 秒调用，空闲时最后一个窗口也能按时落盘。
/// `force` 用于正常退出前写出未满一分钟的窗口。
pub(crate) fn flush_summary(force: bool) {
    let due = summary()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take(elves_core::now_ms(), force);
    if let Some(record) = due {
        let _ =
            crate::diagnostic_log::append_diagnostic_log("remote_access.execution_summary", record);
    }
}

/// 失败或被拒绝时的原因摘要，截断到 240 个字符，避免原生引擎的长错误撑大日志。
fn failure_summary(result: &anyhow::Result<Value>) -> Option<String> {
    let text = match result {
        Err(error) => format!("{error:#}"),
        Ok(value) if value["ok"] == false => value["message"].as_str()?.to_owned(),
        Ok(_) => return None,
    };
    Some(text.chars().take(240).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_and_rejected_calls_keep_a_bounded_reason_for_the_log() {
        assert_eq!(
            failure_summary(&Ok(json!({"ok":true,"message":"正常"}))),
            None
        );
        assert_eq!(
            failure_summary(&Ok(json!({"ok":false,"message":"会话正忙"}))),
            Some("会话正忙".into())
        );
        let error = anyhow::anyhow!("连接已断开").context("读取技能目录失败");
        assert_eq!(
            failure_summary(&Err(error)),
            Some("读取技能目录失败: 连接已断开".into())
        );
        let long = failure_summary(&Err(anyhow::anyhow!("错".repeat(1000)))).unwrap();
        assert_eq!(long.chars().count(), 240);
    }

    #[test]
    fn writes_failures_queued_and_slow_calls_stay_individual_while_fast_reads_are_summarized() {
        assert!(
            logs_individually(true, &json!("completed"), 5),
            "写操作总是逐条记录"
        );
        for outcome in ["failed", "rejected", "unknown", "queued"] {
            assert!(logs_individually(false, &json!(outcome), 5), "{outcome}");
        }
        assert!(logs_individually(
            false,
            &json!("completed"),
            SLOW_EXECUTION_MS
        ));
        assert!(!logs_individually(
            false,
            &json!("completed"),
            SLOW_EXECUTION_MS - 1
        ));
    }

    #[test]
    fn summary_reports_counts_and_percentiles_once_per_minute() {
        let mut summary = Summary::default();
        assert!(summary.take(1_000, true).is_none(), "没有调用时不写空汇总");
        for (index, duration) in [9, 3, 30, 12, 7, 5, 8, 4, 6, 10].into_iter().enumerate() {
            summary.add("sidebar", duration, 1_000 + index as u64);
        }
        summary.add("history", 40, 2_000);
        assert!(
            summary.take(1_000 + SUMMARY_WINDOW_MS - 1, false).is_none(),
            "未满一分钟不写"
        );
        let record = summary.take(1_000 + SUMMARY_WINDOW_MS, false).unwrap();
        assert_eq!(record["windowStartMs"], 1_000);
        assert_eq!(
            record["actions"]["sidebar"],
            json!({"count":10,"p50Ms":7,"p90Ms":12,"maxMs":30})
        );
        assert_eq!(
            record["actions"]["history"],
            json!({"count":1,"p50Ms":40,"p90Ms":40,"maxMs":40})
        );
        assert!(summary.take(10_000_000, true).is_none(), "写出后窗口清空");
        summary.add("thread", 2, 5_000);
        let forced = summary.take(5_001, true).unwrap();
        assert_eq!(
            forced["actions"]["thread"]["count"], 1,
            "退出前强制写出未满一分钟的窗口"
        );
    }
}

pub(crate) fn transport(name: &'static str, phase: &str, write: bool) {
    let _ = CURRENT.try_with(|scope| {
        let mut progress = scope.progress.lock().unwrap_or_else(|e| e.into_inner());
        progress.transports.insert(name);
        progress.transport = Some(name);
        if write {
            progress.write_transport = Some(name);
        }
        progress.phase = phase.to_owned();
    });
}

// 后台队列、目录预热和事件监听显式绑定服务执行作用域。
pub(super) fn spawn_service<F>(
    audit: Arc<Audit>,
    action: &'static str,
    future: F,
) -> tokio::task::JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    let scope = Scope::new(audit, action, &json!({}), None);
    tokio::spawn(scope.run(future))
}

pub(super) fn spawn_inherited<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    let scope = CURRENT
        .try_with(Clone::clone)
        .unwrap_or_else(|_| Scope::new(Arc::new(Audit::default()), "background", &json!({}), None));
    tokio::spawn(scope.run(future))
}
