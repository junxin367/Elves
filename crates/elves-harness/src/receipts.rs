//! 写操作回执的保留规则与落盘。
//!
//! 回执按“设备 + 请求 ID”记录每次写操作（发送、新建、停止、删除、编辑等）的受理与结果，
//! 客户端用同一请求 ID 重试时直接返回原结果，避免重复执行；定时消息重启后也靠它判断是否已发出。
//!
//! 用户要求（2026-11-29）修复回执存档触达上限后全部写操作失败的问题，并降低每次写操作的落盘开销：
//! - 保留规则：受理中、结果未知、受保护删除的回执一直保留；已完成、已失败的回执保留完整结果 7 天，
//!   之后只留请求 ID、内容摘要、状态和结果里的简短字段，客户端重试时仍判定为“已处理”，不会重复执行；
//!   总数超过上限时先淘汰最旧的精简记录，再淘汰最旧的已完成、已失败回执，不再因堆积返回 429。
//! - 落盘：通过 Harness 统一写线程更新 SQLite 回执表，提交成功后才允许派发。
//!   旧主存档与 journal 的解析仅属于安装迁移，业务运行不再双写旧格式。

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use serde_json::{Value, json};

use super::Receipt;

#[cfg(test)]
const SNAPSHOT_FILE: &str = "remote-access-receipts.json";
#[cfg(test)]
const JOURNAL_FILE: &str = "remote-access-receipts.journal";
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
/// 累计这么多次变更或序列化字节后同步精简结果。每次写操作通常变更两次（受理、完成），约 2000 次同步一次。
const COMPACT_AFTER_LINES: usize = 4096;
const COMPACT_AFTER_BYTES: u64 = 32 * 1024 * 1024;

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

/// 正常运行只读当前业务库；旧 JSON/journal 在安装阶段导入。
pub(crate) fn load(state_dir: &Path) -> anyhow::Result<(HashMap<String, Receipt>, bool)> {
    let records = crate::storage::load(state_dir, crate::storage::Domain::Receipts)?;
    validate_records(&records)?;
    Ok((records, false))
}

fn validate_records(records: &HashMap<String, Receipt>) -> anyhow::Result<()> {
    for (key, receipt) in records {
        anyhow::ensure!(
            !receipt.device_id.is_empty()
                && !receipt.request_id.is_empty()
                && *key == format!("{}:{}", receipt.device_id, receipt.request_id),
            "回执身份与主键不一致"
        );
        anyhow::ensure!(
            matches!(
                receipt.state.as_str(),
                "pending" | "unknown" | "completed" | "failed"
            ),
            "不支持的回执状态，未改写原记录"
        );
    }
    Ok(())
}

// 安装迁移和业务启动核对同一身份、状态约束，不在运行时尝试修补未知回执。
pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    validate_records(&serde_json::from_value(value.clone())?)
}

pub(crate) struct ReceiptLog {
    database: crate::storage::Database,
    pending_lines: AtomicUsize,
    pending_bytes: AtomicU64,
}

pub(crate) struct ReceiptWrite(crate::storage::Write);
impl ReceiptWrite {
    pub(crate) async fn finished(self) -> anyhow::Result<()> {
        self.0.finished().await
    }
}

impl ReceiptLog {
    #[cfg(test)]
    pub(crate) fn start(
        state_dir: &Path,
        receipts: &HashMap<String, Receipt>,
        rewrite: bool,
    ) -> anyhow::Result<Self> {
        let database = crate::storage::Database::open(state_dir)?;
        if rewrite {
            database.write(crate::storage::Domain::Receipts, receipts)?;
        }
        Ok(Self {
            database,
            pending_lines: AtomicUsize::new(0),
            pending_bytes: AtomicU64::new(0),
        })
    }

    /// 增量持久化启动期恢复的少量 `pending -> unknown` 回执，避免整域重写全部 20,000 条回执表，
    /// 并经单事务同步提交确认落盘，防止启动阶段数据库写入错误被静默吞掉。
    pub(crate) fn start_with_recovered(
        state_dir: &Path,
        receipts: &HashMap<String, Receipt>,
        recovered_keys: &[String],
        rewrite_all: bool,
    ) -> anyhow::Result<Self> {
        let database = crate::storage::Database::open(state_dir)?;
        if rewrite_all {
            database.write(crate::storage::Domain::Receipts, receipts)?;
        } else if !recovered_keys.is_empty() {
            let mut updates = Vec::with_capacity(recovered_keys.len());
            for key in recovered_keys {
                if let Some(receipt) = receipts.get(key) {
                    updates.push((key.clone(), Some(serde_json::to_value(receipt)?)));
                }
            }
            database.write_records(crate::storage::Domain::Receipts, updates)?;
        }
        Ok(Self {
            database,
            pending_lines: AtomicUsize::new(0),
            pending_bytes: AtomicU64::new(0),
        })
    }

    // 必须在持有授权锁时提交，释放锁后才 await；同一存储线程保证受理和完成不会乱序覆盖。
    pub(crate) fn append(&self, key: &str, receipt: Option<&Receipt>) -> ReceiptWrite {
        let value = receipt.map(serde_json::to_value).transpose();
        match value {
            Ok(value) => {
                self.pending_lines.fetch_add(1, Ordering::AcqRel);
                self.pending_bytes.fetch_add(
                    value.as_ref().map_or(0, |v| v.to_string().len() as u64),
                    Ordering::AcqRel,
                );
                ReceiptWrite(self.database.submit_record(
                    crate::storage::Domain::Receipts,
                    key.into(),
                    value,
                ))
            }
            Err(error) => ReceiptWrite(crate::storage::Write::failed(error.to_string())),
        }
    }

    // 分级保留仍在业务内存中计算；定期事务同步精简与淘汰，不清理 unknown/pending/删除保护记录。
    pub(crate) fn compact_if_needed(&self, receipts: &HashMap<String, Receipt>) {
        if self.pending_lines.load(Ordering::Acquire) >= COMPACT_AFTER_LINES
            || self.pending_bytes.load(Ordering::Acquire) >= COMPACT_AFTER_BYTES
        {
            drop(self.compact(receipts));
        }
    }

    pub(crate) fn compact(&self, receipts: &HashMap<String, Receipt>) -> ReceiptWrite {
        match serde_json::to_value(receipts) {
            Ok(value) => {
                self.pending_lines.store(0, Ordering::Release);
                self.pending_bytes.store(0, Ordering::Release);
                ReceiptWrite(
                    self.database
                        .submit(crate::storage::Domain::Receipts, value),
                )
            }
            Err(error) => ReceiptWrite(crate::storage::Write::failed(error.to_string())),
        }
    }
}

/// 测试与诊断用：读出 SQLite 中已提交的回执，与重启后加载的内容一致。
#[cfg(test)]
pub(crate) fn persisted(state_dir: &Path) -> HashMap<String, Value> {
    let (receipts, _) = load(state_dir).unwrap();
    receipts
        .into_iter()
        .map(|(key, receipt)| (key, serde_json::to_value(receipt).unwrap()))
        .collect()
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
    fn storage_handoff_receipt_load_and_upgrade_reject_the_same_invalid_records() {
        for (key, device, request, state) in [
            ("wrong-key", "device", "request", "pending"),
            (":request", "", "request", "pending"),
            ("device:", "device", "", "pending"),
            ("device:request", "device", "request", "unsupported"),
        ] {
            let directory = tempfile::tempdir().unwrap();
            let value = serde_json::to_value(HashMap::from([(
                key.to_owned(),
                receipt(device, request, state, 1, Value::Null),
            )]))
            .unwrap();
            crate::storage::save(directory.path(), crate::storage::Domain::Receipts, &value)
                .unwrap();
            assert!(validate_storage(&value).is_err());
            assert!(load(directory.path()).is_err());
            assert_eq!(
                crate::storage::read_only(directory.path(), crate::storage::Domain::Receipts)
                    .unwrap(),
                Some(value),
                "校验失败必须保留原回执"
            );
        }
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
    async fn sqlite_receipts_preserve_submission_order_and_compaction_results() {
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
        assert!(
            !directory.path().join(SNAPSHOT_FILE).exists(),
            "追加不重写主存档"
        );
        let (replayed, dirty) = load(directory.path()).unwrap();
        assert!(!dirty);
        assert_eq!(replayed.len(), 1);
        assert_eq!(replayed["d:r1"].state, "completed", "较晚的状态覆盖较早的");

        log.compact(&replayed).finished().await.unwrap();
        assert!(!directory.path().join(JOURNAL_FILE).exists());
        // 只保留当前业务库，不再双写旧版存档。
        let snapshot: HashMap<String, Value> = serde_json::from_slice(&crate::storage::test_bytes(
            directory.path(),
            crate::storage::Domain::Receipts,
        ))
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
        assert!(load(directory.path()).is_err());
        crate::storage_upgrade::migrate_fixture(directory.path()).unwrap();
        let (receipts, _) = load(directory.path()).unwrap();
        assert_eq!(receipts.len(), 1);
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join(JOURNAL_FILE),
            format!("{{broken\n{good}\n"),
        )
        .unwrap();
        let Err(error) = crate::storage_upgrade::migrate_fixture(directory.path()) else {
            panic!("中间行损坏时必须拒绝加载");
        };
        assert!(format!("{error:#}").contains("日志损坏"), "{error:#}");
    }

    #[tokio::test]
    async fn failed_compaction_is_reported_and_keeps_committed_receipts() {
        let directory = tempfile::tempdir().unwrap();
        let log = ReceiptLog::start(directory.path(), &HashMap::new(), false).unwrap();
        log.append(
            "d:r1",
            Some(&receipt("d", "r1", "completed", 1, json!({"ok":true}))),
        )
        .finished()
        .await
        .unwrap();
        let blocked = crate::storage::block_writes_for_tests(directory.path());
        let error = log.compact(&HashMap::new()).finished().await.unwrap_err();
        assert!(error.to_string().contains("readonly"), "{error:#}");
        drop(blocked);
        assert!(!directory.path().join(JOURNAL_FILE).exists());
        let (receipts, _) = load(directory.path()).unwrap();
        assert_eq!(receipts.len(), 1);
    }
}
