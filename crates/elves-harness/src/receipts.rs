//! 写操作回执的保留规则与落盘。
//!
//! 回执按“设备 + 请求 ID”记录每次写操作（发送、新建、停止、删除、编辑等）的受理与结果，
//! 客户端用同一请求 ID 重试时直接返回原结果，避免重复执行；定时消息重启后也靠它判断是否已发出。
//!
//! 用户要求（2026-11-29）修复回执存档触达上限后全部写操作失败的问题，并降低每次写操作的落盘开销：
//! - 保留规则：受理中、结果未知、受保护删除的回执一直保留；已完成、已失败的回执保留完整结果 7 天，
//!   之后只留请求 ID、内容摘要、状态和结果里的简短字段，客户端重试时仍判定为“已处理”，不会重复执行；
//!   总数超过上限时先淘汰最旧的精简记录，再淘汰最旧的已完成、已失败回执，不再因堆积返回 429。
//! - 落盘：内存里仍是完整的 `HashMap`；每次改动只向日志 `remote-access-receipts.journal` 追加一行，
//!   由独立写入线程按提交顺序写入并刷盘，写盘不再占用全局授权锁；日志达到阈值、服务启动和正常退出时
//!   把全部回执合并进主存档 `remote-access-receipts.json`。主存档格式不变，回退旧版本仍可读取
//!   （旧版本不读日志，正常退出时已合并，异常退出后最近的日志条目对旧版本不可见）。

use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::Receipt;

pub(crate) const SNAPSHOT_FILE: &str = "remote-access-receipts.json";
pub(crate) const JOURNAL_FILE: &str = "remote-access-receipts.journal";
/// 已完成、已失败回执保留完整结果的时长：7 天。超过后只保留精简结果。
/// 7 天是 2026-11-29 评估报告提出的默认值，用户要求完成 P0 时没有另行指定；调整时同步修改
/// docs/harness-architecture.md、产品规范“会话操作回执的归属”和本模块测试。
/// 前端在收到结果后立即删除本地待确认记录，正常重放都发生在几秒到几分钟内，7 天内行为与原先一致。
pub(crate) const FULL_RESULT_RETENTION_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// 回执总条数上限，与原 `MAX_RECEIPTS` 相同。超过后淘汰到上限的 95%，避免每次写操作都排序全部回执。
pub(crate) const MAX_RECEIPTS: usize = 20_000;
const EVICTION_TARGET: usize = MAX_RECEIPTS / 100 * 95;
/// 精简结果只保留不超过这个长度的字符串字段（如错误提示、会话 ID），数组和对象（队列快照等）一律去掉。
const COMPACT_STRING_LIMIT: usize = 512;
/// 日志超过这么多行或字节就合并进主存档。每次写操作追加两行（受理、完成），约 2000 次写操作合并一次。
const COMPACT_AFTER_LINES: usize = 4096;
const COMPACT_AFTER_BYTES: u64 = 32 * 1024 * 1024;
const JOURNAL_FORMAT_VERSION: u64 = 1;

#[derive(Serialize, Deserialize)]
struct JournalLine {
    v: u64,
    key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    receipt: Option<Receipt>,
}

/// 按保留规则整理内存中的回执。`reserve` 是本次即将新增的条数，整理后保证还有这么多空位（除非剩下的都不能淘汰）。
pub(crate) fn apply_retention(
    receipts: &mut HashMap<String, Receipt>,
    now_ms: u64,
    active_devices: &HashSet<String>,
    protected: &HashSet<String>,
    reserve: usize,
) {
    // 原有规则：设备已撤销或过期时清掉它的回执，受理中和受保护的删除回执除外。
    receipts.retain(|key, receipt| {
        receipt.state == "pending"
            || active_devices.contains(&receipt.device_id)
            || protected.contains(key)
    });
    for (key, receipt) in receipts.iter_mut() {
        if !receipt.compacted
            && matches!(receipt.state.as_str(), "completed" | "failed")
            && !protected.contains(key)
            && now_ms.saturating_sub(receipt.created_at_ms) > FULL_RESULT_RETENTION_MS
        {
            receipt.result = compact_result(receipt.result.take());
            receipt.compacted = true;
        }
    }
    if receipts.len() + reserve <= MAX_RECEIPTS {
        return;
    }
    let mut candidates: Vec<(bool, u64, String)> = receipts
        .iter()
        .filter(|(key, receipt)| {
            matches!(receipt.state.as_str(), "completed" | "failed") && !protected.contains(*key)
        })
        .map(|(key, receipt)| (!receipt.compacted, receipt.created_at_ms, key.clone()))
        .collect();
    // 先精简记录（false 排前），同类按创建时间从旧到新。
    candidates.sort_unstable();
    let excess = (receipts.len() + reserve).saturating_sub(EVICTION_TARGET.min(MAX_RECEIPTS));
    for (_, _, key) in candidates.into_iter().take(excess) {
        receipts.remove(&key);
    }
}

fn compact_result(result: Option<Value>) -> Option<Value> {
    let Some(Value::Object(object)) = result else {
        return result.map(|_| json!({"receiptCompacted":true}));
    };
    let mut slim: serde_json::Map<String, Value> = object
        .into_iter()
        .filter(|(_, value)| match value {
            Value::Null | Value::Bool(_) | Value::Number(_) => true,
            Value::String(text) => text.len() <= COMPACT_STRING_LIMIT,
            Value::Array(_) | Value::Object(_) => false,
        })
        .collect();
    slim.insert("receiptCompacted".into(), json!(true));
    Some(Value::Object(slim))
}

/// 读取主存档并重放日志。日志末尾因进程中断留下的半行会被忽略；其他位置损坏时拒绝启动，原文件不改动。
pub(crate) fn load(state_dir: &Path) -> anyhow::Result<(HashMap<String, Receipt>, bool)> {
    let snapshot = state_dir.join(SNAPSHOT_FILE);
    let mut receipts: HashMap<String, Receipt> = match std::fs::read(&snapshot) {
        Ok(bytes) => serde_json::from_slice(&bytes).with_context(|| {
            format!(
                "回执存档 {} 损坏，已拒绝启动（原文件未改动）",
                snapshot.display()
            )
        })?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
        Err(error) => {
            return Err(error).with_context(|| format!("读取回执存档 {} 失败", snapshot.display()));
        }
    };
    let journal = state_dir.join(JOURNAL_FILE);
    let bytes = match std::fs::read(&journal) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((receipts, false)),
        Err(error) => {
            return Err(error).with_context(|| format!("读取回执日志 {} 失败", journal.display()));
        }
    };
    let lines: Vec<&[u8]> = bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.iter().all(u8::is_ascii_whitespace))
        .collect();
    for (index, line) in lines.iter().enumerate() {
        match serde_json::from_slice::<JournalLine>(line) {
            Ok(entry) => match entry.receipt {
                Some(receipt) => {
                    receipts.insert(entry.key, receipt);
                }
                None => {
                    receipts.remove(&entry.key);
                }
            },
            Err(_) if index + 1 == lines.len() => {
                // 写到一半时进程被结束：这一行没有确认过，调用方当时没有收到成功，忽略即可。
                let _ = crate::diagnostic_log::append_diagnostic_log(
                    "remote_access.receipt_journal_torn_tail",
                    json!({"path":journal.display().to_string(),"line":index + 1}),
                );
            }
            Err(error) => {
                anyhow::bail!(
                    "回执日志 {} 第 {} 行损坏，已拒绝启动（原文件未改动）：{error}",
                    journal.display(),
                    index + 1
                );
            }
        }
    }
    Ok((receipts, !lines.is_empty()))
}

enum Command {
    Append {
        line: Vec<u8>,
        done: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
    Compact {
        snapshot: Vec<u8>,
        done: tokio::sync::oneshot::Sender<Result<(), String>>,
    },
}

/// 回执的落盘通道。追加与合并都在调用方持有授权锁时提交，写入线程按提交顺序执行，
/// 所以较晚的状态不会被较早的覆盖；调用方释放锁之后再等待写入结果。
pub(crate) struct ReceiptLog {
    sender: std::sync::Mutex<mpsc::Sender<Command>>,
    pending_lines: AtomicUsize,
    pending_bytes: AtomicU64,
}

/// 一次已提交的写入；等待它确认已经刷盘。
pub(crate) struct ReceiptWrite(tokio::sync::oneshot::Receiver<Result<(), String>>);

impl ReceiptWrite {
    pub(crate) async fn finished(self) -> anyhow::Result<()> {
        match self.0.await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(anyhow::anyhow!(error)),
            Err(_) => Err(anyhow::anyhow!("回执写入线程已退出")),
        }
    }
}

impl ReceiptLog {
    /// 启动写入线程。`rewrite` 为真（启动时改过回执，或日志里有未合并的内容）时，先同步把全部回执
    /// 写入主存档并清空日志，再开始接受追加。
    pub(crate) fn start(
        state_dir: &Path,
        receipts: &HashMap<String, Receipt>,
        rewrite: bool,
    ) -> anyhow::Result<Self> {
        std::fs::create_dir_all(state_dir)?;
        let snapshot_path = state_dir.join(SNAPSHOT_FILE);
        let journal_path = state_dir.join(JOURNAL_FILE);
        let journal = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&journal_path)
            .with_context(|| format!("无法打开回执日志 {}", journal_path.display()))?;
        if rewrite {
            crate::settings::atomic_write(&snapshot_path, &serde_json::to_vec(receipts)?)?;
            journal.set_len(0)?;
            journal.sync_all()?;
        }
        let good_len = journal.metadata()?.len();
        let (sender, receiver) = mpsc::channel();
        std::thread::Builder::new()
            .name("receipt-log".into())
            .spawn(move || write_loop(receiver, journal, good_len, snapshot_path))
            .context("无法启动回执写入线程")?;
        Ok(Self {
            sender: std::sync::Mutex::new(sender),
            pending_lines: AtomicUsize::new(0),
            pending_bytes: AtomicU64::new(good_len),
        })
    }

    /// 记录一条回执的最新内容；`None` 表示删除。须在持有授权锁、改完内存之后立即调用。
    pub(crate) fn append(&self, key: &str, receipt: Option<&Receipt>) -> ReceiptWrite {
        let (done, wait) = tokio::sync::oneshot::channel();
        let line = serde_json::to_vec(&json!({
            "v": JOURNAL_FORMAT_VERSION,
            "key": key,
            "receipt": receipt,
        }))
        .map(|mut line| {
            line.push(b'\n');
            line
        });
        match line {
            Ok(line) => {
                self.pending_lines.fetch_add(1, Ordering::AcqRel);
                self.pending_bytes
                    .fetch_add(line.len() as u64, Ordering::AcqRel);
                self.send(Command::Append { line, done });
            }
            Err(error) => {
                let _ = done.send(Err(format!("回执序列化失败：{error}")));
            }
        }
        ReceiptWrite(wait)
    }

    /// 日志积累到阈值时，把当前全部回执合并进主存档。须在持有授权锁时调用，保证快照与日志顺序一致。
    pub(crate) fn compact_if_needed(&self, receipts: &HashMap<String, Receipt>) {
        if self.pending_lines.load(Ordering::Acquire) >= COMPACT_AFTER_LINES
            || self.pending_bytes.load(Ordering::Acquire) >= COMPACT_AFTER_BYTES
        {
            drop(self.compact(receipts));
        }
    }

    /// 立即把当前全部回执合并进主存档（正常退出前调用，让回退的旧版本读到完整回执）。须持有授权锁。
    pub(crate) fn compact(&self, receipts: &HashMap<String, Receipt>) -> ReceiptWrite {
        let (done, wait) = tokio::sync::oneshot::channel();
        match serde_json::to_vec(receipts) {
            Ok(snapshot) => {
                self.pending_lines.store(0, Ordering::Release);
                self.pending_bytes.store(0, Ordering::Release);
                self.send(Command::Compact { snapshot, done });
            }
            Err(error) => {
                let _ = done.send(Err(format!("回执序列化失败：{error}")));
            }
        }
        ReceiptWrite(wait)
    }

    fn send(&self, command: Command) {
        let sender = self
            .sender
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Err(mpsc::SendError(command)) = sender.send(command) {
            let done = match command {
                Command::Append { done, .. } | Command::Compact { done, .. } => done,
            };
            let _ = done.send(Err("回执写入线程已退出".into()));
        }
    }
}

fn write_loop(
    receiver: mpsc::Receiver<Command>,
    mut journal: File,
    mut good_len: u64,
    snapshot_path: PathBuf,
) {
    while let Ok(first) = receiver.recv() {
        // 合并同一时刻排队的追加，只刷一次盘；合并命令之前的追加先落盘并确认。
        let mut batch = vec![first];
        while let Ok(next) = receiver.try_recv() {
            batch.push(next);
        }
        let mut appended: Vec<tokio::sync::oneshot::Sender<Result<(), String>>> = Vec::new();
        let mut buffer = Vec::new();
        for command in batch {
            match command {
                Command::Append { line, done } => {
                    buffer.extend_from_slice(&line);
                    appended.push(done);
                }
                Command::Compact { snapshot, done } => {
                    let flushed = flush_appends(&mut journal, &mut good_len, &mut buffer);
                    finish(&mut appended, &flushed);
                    let result = flushed.and_then(|()| {
                        crate::settings::atomic_write(&snapshot_path, &snapshot)
                            .map_err(|error| format!("{error:#}"))?;
                        journal
                            .set_len(0)
                            .map_err(|error| format!("回执日志清空失败：{error}"))?;
                        // 截断成功就从文件开头续写；即使随后刷盘失败，也不能再按旧长度 set_len，
                        // 否则文件会被补零，下次启动时读到损坏的中间行而拒绝启动。
                        good_len = 0;
                        journal
                            .sync_all()
                            .map_err(|error| format!("回执日志刷盘失败：{error}"))
                    });
                    if let Err(error) = &result {
                        let _ = crate::diagnostic_log::append_diagnostic_log(
                            "remote_access.receipt_compaction_failed",
                            json!({"error":error}),
                        );
                    }
                    let _ = done.send(result);
                }
            }
        }
        let flushed = flush_appends(&mut journal, &mut good_len, &mut buffer);
        finish(&mut appended, &flushed);
    }
}

fn flush_appends(
    journal: &mut File,
    good_len: &mut u64,
    buffer: &mut Vec<u8>,
) -> Result<(), String> {
    if buffer.is_empty() {
        return Ok(());
    }
    let bytes = std::mem::take(buffer);
    // 从最后一次确认的位置写起：上一批失败留下的半截内容会被这里覆盖并截掉。
    let result = (|| -> std::io::Result<()> {
        journal.set_len(*good_len)?;
        journal.seek(SeekFrom::Start(*good_len))?;
        journal.write_all(&bytes)?;
        journal.sync_data()
    })();
    match result {
        Ok(()) => {
            *good_len += bytes.len() as u64;
            Ok(())
        }
        Err(error) => Err(format!("回执日志写入失败：{error}")),
    }
}

fn finish(
    waiting: &mut Vec<tokio::sync::oneshot::Sender<Result<(), String>>>,
    result: &Result<(), String>,
) {
    for done in waiting.drain(..) {
        let _ = done.send(result.clone());
    }
}

/// 测试与诊断用：读出磁盘上主存档加日志后的回执，与重启后加载的内容一致。
#[cfg(test)]
pub(crate) fn persisted(state_dir: &Path) -> HashMap<String, Value> {
    let (receipts, _) = load(state_dir).unwrap();
    receipts
        .into_iter()
        .map(|(key, receipt)| (key, serde_json::to_value(receipt).unwrap()))
        .collect()
}

#[cfg(test)]
pub(crate) fn journal_len(state_dir: &Path) -> u64 {
    std::fs::read_to_string(state_dir.join(JOURNAL_FILE))
        .map(|text| text.lines().count() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY_MS: u64 = 24 * 60 * 60 * 1000;

    fn receipt(
        device: &str,
        request: &str,
        state: &str,
        created_at_ms: u64,
        result: Value,
    ) -> Receipt {
        Receipt {
            device_id: device.into(),
            request_id: request.into(),
            payload_hash: "a".repeat(64),
            created_at_ms,
            state: state.into(),
            result: Some(result),
            compacted: false,
        }
    }

    fn devices(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn completed_receipts_keep_full_results_for_seven_days_then_only_short_fields() {
        let now = 100 * DAY_MS;
        let heavy = json!({"ok":true,"threadId":"thread-1","messageId":"m-1","queueRevision":3,
            "queuedMessages":[{"id":"q","prompt":"x".repeat(4096)}],"item":{"text":"y"},
            "message":"已发送","executionTransport":"app-server-stdio"});
        let mut receipts = HashMap::from([
            (
                "d:recent".to_string(),
                receipt("d", "recent", "completed", now - 6 * DAY_MS, heavy.clone()),
            ),
            (
                "d:old".to_string(),
                receipt("d", "old", "completed", now - 8 * DAY_MS, heavy.clone()),
            ),
            (
                "d:unknown".to_string(),
                receipt("d", "unknown", "unknown", now - 30 * DAY_MS, heavy.clone()),
            ),
            (
                "d:pending".to_string(),
                receipt("d", "pending", "pending", now - 30 * DAY_MS, Value::Null),
            ),
            (
                "d:protected".to_string(),
                receipt(
                    "d",
                    "protected",
                    "completed",
                    now - 30 * DAY_MS,
                    heavy.clone(),
                ),
            ),
        ]);
        apply_retention(
            &mut receipts,
            now,
            &devices(&["d"]),
            &devices(&["d:protected"]),
            1,
        );

        assert_eq!(
            receipts["d:recent"].result,
            Some(heavy.clone()),
            "7 天内保留完整结果"
        );
        assert_eq!(
            receipts["d:unknown"].result,
            Some(heavy.clone()),
            "结果未知的回执不精简"
        );
        assert_eq!(
            receipts["d:protected"].result,
            Some(heavy.clone()),
            "受保护的删除回执不精简"
        );
        assert_eq!(receipts["d:pending"].state, "pending");
        let old = &receipts["d:old"];
        assert!(old.compacted);
        let result = old.result.as_ref().unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["threadId"], "thread-1");
        assert_eq!(result["message"], "已发送");
        assert_eq!(result["executionTransport"], "app-server-stdio");
        assert_eq!(result["receiptCompacted"], true);
        assert!(result.get("queuedMessages").is_none() && result.get("item").is_none());
        assert_eq!(
            old.payload_hash,
            "a".repeat(64),
            "内容摘要保留，同一请求 ID 换内容仍会被拒绝"
        );
    }

    #[test]
    fn over_capacity_evicts_oldest_compacted_then_oldest_full_but_never_unresolved() {
        let now = 1_000 * DAY_MS;
        let mut receipts = HashMap::new();
        for index in 0..MAX_RECEIPTS as u64 {
            let (state, age) = match index % 4 {
                0 => ("pending", 0),
                1 => ("unknown", 500 * DAY_MS),
                2 => ("completed", 400 * DAY_MS + index),
                _ => ("failed", DAY_MS + index),
            };
            let key = format!("d:{index}");
            receipts.insert(
                key.clone(),
                receipt(
                    "d",
                    &index.to_string(),
                    state,
                    now - age,
                    json!({"ok":true}),
                ),
            );
        }
        apply_retention(&mut receipts, now, &devices(&["d"]), &HashSet::new(), 1);

        assert!(
            receipts.len() < MAX_RECEIPTS,
            "整理后必须为新回执留出空位，不能再返回 429"
        );
        assert_eq!(
            receipts.len() + 1,
            EVICTION_TARGET,
            "一次淘汰到上限的 95%，含本次新增"
        );
        assert_eq!(
            receipts.values().filter(|r| r.state == "pending").count(),
            MAX_RECEIPTS / 4
        );
        assert_eq!(
            receipts.values().filter(|r| r.state == "unknown").count(),
            MAX_RECEIPTS / 4
        );
        // 超过 7 天的已完成回执先被精简，淘汰时排在 7 天内的完整回执之前。
        let evicted = MAX_RECEIPTS + 1 - EVICTION_TARGET;
        assert_eq!(
            receipts.values().filter(|r| r.state == "completed").count(),
            MAX_RECEIPTS / 4 - evicted
        );
        assert_eq!(
            receipts.values().filter(|r| r.state == "failed").count(),
            MAX_RECEIPTS / 4
        );
    }

    #[test]
    fn revoked_devices_lose_resolved_receipts_but_keep_pending_and_protected() {
        let mut receipts = HashMap::from([
            (
                "gone:done".to_string(),
                receipt("gone", "done", "completed", 1, json!({"ok":true})),
            ),
            (
                "gone:pending".to_string(),
                receipt("gone", "pending", "pending", 1, Value::Null),
            ),
            (
                "gone:delete".to_string(),
                receipt("gone", "delete", "completed", 1, json!({"ok":true})),
            ),
        ]);
        apply_retention(
            &mut receipts,
            2,
            &HashSet::new(),
            &devices(&["gone:delete"]),
            1,
        );
        let mut keys: Vec<_> = receipts.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["gone:delete", "gone:pending"]);
    }

    #[tokio::test]
    async fn journal_replays_in_order_and_compaction_keeps_old_snapshot_format() {
        let directory = tempfile::tempdir().unwrap();
        let (receipts, dirty) = load(directory.path()).unwrap();
        assert!(receipts.is_empty() && !dirty);
        let log = ReceiptLog::start(directory.path(), &receipts, false).unwrap();
        let first = receipt("d", "r1", "pending", 1, Value::Null);
        let done = receipt("d", "r1", "completed", 1, json!({"ok":true}));
        let other = receipt("d", "r2", "completed", 2, json!({"ok":false}));
        let writes = [
            log.append("d:r1", Some(&first)),
            log.append("d:r2", Some(&other)),
            log.append("d:r1", Some(&done)),
            log.append("d:r2", None),
        ];
        for write in writes {
            write.finished().await.unwrap();
        }
        assert_eq!(journal_len(directory.path()), 4);
        assert!(
            !directory.path().join(SNAPSHOT_FILE).exists(),
            "追加不重写主存档"
        );
        let (replayed, dirty) = load(directory.path()).unwrap();
        assert!(dirty);
        assert_eq!(replayed.len(), 1);
        assert_eq!(replayed["d:r1"].state, "completed", "较晚的状态覆盖较早的");

        log.compact(&replayed).finished().await.unwrap();
        assert_eq!(journal_len(directory.path()), 0, "合并后清空日志");
        // 主存档仍是旧版本能读取的回执映射。
        let snapshot: HashMap<String, Value> =
            serde_json::from_slice(&std::fs::read(directory.path().join(SNAPSHOT_FILE)).unwrap())
                .unwrap();
        assert_eq!(snapshot["d:r1"]["state"], "completed");
        assert!(
            snapshot["d:r1"].get("compacted").is_none(),
            "未精简的回执不写新增字段"
        );
    }

    #[test]
    fn torn_last_journal_line_is_ignored_but_damage_elsewhere_refuses_start() {
        let directory = tempfile::tempdir().unwrap();
        let good = serde_json::to_string(&json!({"v":1,"key":"d:r1",
            "receipt":receipt("d","r1","completed",1,json!({"ok":true}))}))
        .unwrap();
        std::fs::write(
            directory.path().join(JOURNAL_FILE),
            format!("{good}\n{{\"v\":1,\"key\":\"d:r2\",\"rec"),
        )
        .unwrap();
        let (receipts, _) = load(directory.path()).unwrap();
        assert_eq!(receipts.len(), 1);

        std::fs::write(
            directory.path().join(JOURNAL_FILE),
            format!("{{broken\n{good}\n"),
        )
        .unwrap();
        let Err(error) = load(directory.path()) else {
            panic!("中间行损坏时必须拒绝加载");
        };
        assert!(format!("{error:#}").contains("第 1 行损坏"), "{error:#}");
    }

    #[tokio::test]
    async fn failed_compaction_is_reported_and_keeps_the_journal() {
        let directory = tempfile::tempdir().unwrap();
        let log = ReceiptLog::start(directory.path(), &HashMap::new(), false).unwrap();
        log.append(
            "d:r1",
            Some(&receipt("d", "r1", "completed", 1, json!({"ok":true}))),
        )
        .finished()
        .await
        .unwrap();
        let blocked =
            crate::settings::block_atomic_writes_for_tests(&directory.path().join(SNAPSHOT_FILE));
        let error = log.compact(&HashMap::new()).finished().await.unwrap_err();
        assert!(error.to_string().contains("temp file"), "{error:#}");
        drop(blocked);
        assert_eq!(journal_len(directory.path()), 1, "合并失败时日志保持原样");
        let (receipts, _) = load(directory.path()).unwrap();
        assert_eq!(receipts.len(), 1);
    }
}
