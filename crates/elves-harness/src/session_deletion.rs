//! 用户要求三类实例均永久删除原生历史。此处保存删除意图和完成证据；
//! 未知结果只核对原计划，禁止再次派发删除，保护跨重启、队列和关联会话写入。
use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::Mutex,
};
use tokio::sync::Mutex as AsyncMutex;

pub(crate) mod agy;
pub(crate) mod claude;

const MAX_NATIVE_IDS: usize = 4096;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    pub thread_id: String,
    pub instance_id: String,
    pub native_ids: Vec<String>,
    pub thread_ids: Vec<String>,
    pub device_id: String,
    pub request_id: Option<String>,
    pub state: String,
    pub plan: Value,
    pub environment: Value,
    pub payload_hash: String,
}

fn validate_records(records: &BTreeMap<String, Record>) -> anyhow::Result<()> {
    anyhow::ensure!(
        records.iter().all(|(id, r)| id == &r.thread_id
            && !r.thread_id.is_empty()
            && !r.instance_id.is_empty()
            && !r.native_ids.is_empty()
            && r.native_ids.len() <= MAX_NATIVE_IDS
            && r.native_ids.iter().all(|id| uuid::Uuid::parse_str(id).is_ok())
            && r.thread_ids.contains(&r.thread_id)
            && r.payload_hash.len() == 64
            && matches!(r.state.as_str(), "pending" | "deleted" | "cleaned")),
        "删除保护记录状态无效，禁止继续会话写入"
    );
    Ok(())
}

// 用户要求安装时完成迁移；安装与运行时复用同一校验，不能启用业务无法读取的记录。
pub(crate) fn validate_storage(value: &Value) -> anyhow::Result<()> {
    validate_records(&serde_json::from_value(value.clone())?)
}

pub(crate) struct Store {
    storage: crate::storage::Database,
    domain: crate::storage::Domain,
    records: Mutex<BTreeMap<String, Record>>,
    // 删除串行锁必须先于任何会话锁，避免祖先、后代同时删除造成互相等待。
    pub serial: AsyncMutex<()>,
}

impl Store {
    pub fn new(directory: &Path, backend: &str) -> anyhow::Result<Self> {
        let domain = match backend {
            "claude" => crate::storage::Domain::ClaudeDeletions,
            "antigravity" => crate::storage::Domain::AntigravityDeletions,
            _ => anyhow::bail!("未知的删除保护类型"),
        };
        let storage = crate::storage::Database::open(directory)?;
        let mut records: BTreeMap<String, Record> = storage.load(domain)?;
        validate_records(&records)?;
        // 历史版本未在 cleaned 态裁剪 record.plan，导致单条记录可达数百 KB 并在内存中常驻；
        // 启动加载时异步按单行瘦身，既释放内存又自动回收 harness.db 历史膨胀。
        for record in records.values_mut() {
            if record.state == "cleaned" && !record.plan.is_null() {
                record.plan = Value::Null;
                if let Ok(value) = serde_json::to_value(&*record) {
                    let _ = storage.submit_record(domain, record.thread_id.clone(), Some(value));
                }
            }
        }
        #[cfg(not(test))]
        if backend == "antigravity"
            && let Some(home) = directories::BaseDirs::new().map(|d| d.home_dir().to_path_buf())
        {
            let gemini_root = home.join(".gemini");
            let _ = std::thread::Builder::new()
                .name("elves-agy-trash-sweep".into())
                .spawn(move || agy::sweep_stale_trash(&gemini_root));
        }
        Ok(Self {
            storage,
            domain,
            records: Mutex::new(records),
            serial: AsyncMutex::new(()),
        })
    }

    pub fn get(&self, id: &str) -> Option<Record> {
        self.records.lock().unwrap().get(id).cloned()
    }

    pub fn barrier(&self, instance: &str, native: &str) -> anyhow::Result<()> {
        if self
            .records
            .lock()
            .unwrap()
            .values()
            .any(|r| r.instance_id == instance && r.native_ids.iter().any(|id| id == native))
        {
            return Err(super::ApiError::new(
                409,
                "该会话已有永久删除记录，当前操作未执行；请核对原删除回执，不要重复删除。",
            )
            .into());
        }
        Ok(())
    }

    pub fn deleted(&self, instance: &str, native: &str) -> bool {
        self.records.lock().unwrap().values().any(|r| {
            r.instance_id == instance
                && r.state != "pending"
                && r.native_ids.iter().any(|id| id == native)
        })
    }

    pub fn confirmed_thread(&self, id: &str) -> bool {
        self.records
            .lock()
            .unwrap()
            .values()
            .any(|r| r.state != "pending" && r.thread_ids.iter().any(|thread| thread == id))
    }

    fn normalize_record(mut record: Record) -> Record {
        // 仅 pending 态需要在崩溃恢复时用 plan 核对原删除范围；
        // 进入 deleted / cleaned 后 plan 不再被读取，立即清空以避免 deletion_guards 持续膨胀。
        if matches!(record.state.as_str(), "deleted" | "cleaned") {
            record.plan = Value::Null;
        }
        record
    }

    #[cfg(test)]
    pub fn save(&self, record: Record) -> anyhow::Result<()> {
        let record = Self::normalize_record(record);
        let value = serde_json::to_value(&record)?;
        let mut records = self.records.lock().unwrap();
        self.storage
            .set_record(self.domain, &record.thread_id, Some(value))?;
        records.insert(record.thread_id.clone(), record);
        Ok(())
    }

    /// 单行异步写入删除保护记录。
    /// 调用前提：调用方须已持有 `self.serial` 并在不可被中途取消的任务上下文中执行，以保证内存映射与 SQLite 严格一致。
    pub async fn save_async(&self, record: Record) -> anyhow::Result<()> {
        let record = Self::normalize_record(record);
        let value = serde_json::to_value(&record)?;
        self.storage
            .submit_record(self.domain, record.thread_id.clone(), Some(value))
            .finished()
            .await?;
        self.records
            .lock()
            .unwrap()
            .insert(record.thread_id.clone(), record);
        Ok(())
    }

    /// 单行异步移除未发出（`changed == false`）的删除意图记录；与 `save_async` 共用 `self.serial` 串行前提。
    pub async fn remove_unsent_async(&self, id: &str) -> anyhow::Result<()> {
        self.storage
            .submit_record(self.domain, id.to_owned(), None)
            .finished()
            .await?;
        self.records.lock().unwrap().remove(id);
        Ok(())
    }

    pub fn receipt_record(&self, receipt: &super::Receipt) -> Option<Record> {
        self.records
            .lock()
            .unwrap()
            .values()
            .find(|r| {
                r.device_id == receipt.device_id
                    && r.request_id.as_deref() == Some(receipt.request_id.as_str())
                    && receipt.payload_hash == r.payload_hash
            })
            .cloned()
    }

    pub fn protected_receipts(&self) -> Vec<String> {
        self.records
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.state != "cleaned")
            .filter_map(|r| {
                r.request_id
                    .as_ref()
                    .map(|id| format!("{}:{id}", r.device_id))
            })
            .collect()
    }
}

/// 原生删除的后端适配。永久删除的事务骨架（落盘意图、应答分类、状态推进、对账、回执恢复）统一在本模块，
/// 后端只提供与原生数据相关的三件事。新增实例时实现本 trait，不得再复制一份骨架；
/// Claude 与 Antigravity 已接入，Codex 使用原生 `thread/delete` RPC 与独立的保护记录，不适用本骨架。
///
/// 保持的约束（用户要求，见产品规范“各实例统一永久删除”）：先落盘意图再派发唯一一次原生删除；
/// 结果未知只核对原计划、绝不重发；原生确认删除后才清理 Elves 缓存，缓存清理失败明确报告部分完成。
pub(crate) trait Backend: Sync {
    fn store(&self) -> &Store;
    /// 按已落盘的 `record.plan` 执行原生删除，返回原生回执（`ok / deleted / changed / message`）；
    /// 返回 Err 一律视为结果未知。
    fn native_delete(
        &self,
        record: &Record,
    ) -> impl std::future::Future<Output = anyhow::Result<Value>> + Send;
    /// 只读核对 `record.plan` 描述的原生数据是否已全部删除（`ok / deleted / message`）。
    fn native_verify(
        &self,
        record: &Record,
    ) -> impl std::future::Future<Output = anyhow::Result<Value>> + Send;
    /// 原生历史确认删除后清理 Elves 缓存与会话状态并通知前端；返回 false 表示本地状态保存失败（部分完成）。
    fn clean_local(&self, record: &Record) -> impl std::future::Future<Output = bool> + Send;
}

/// 一次永久删除的完成结果；`reply` 与耗时供后端写诊断日志。
pub(crate) struct Completed {
    pub result: Value,
    pub reply: Value,
    pub native_ms: u64,
    pub finish_ms: u64,
}

/// 调用方须已持有 `store.serial`，并已完成与后端相关的预检（空闲、占用、关联会话锁）后构造 `record`（state 为 pending）。
pub(crate) async fn run<B: Backend>(
    backend: &B,
    mut record: Record,
    authorization: &super::HarnessAuthorization,
) -> anyhow::Result<Completed> {
    authorization.check().await?;
    backend
        .store()
        .save_async(record.clone())
        .await
        .map_err(|e| super::ApiError::new(503, format!("无法保存删除意图，本次未删除：{e}")))?;
    let native_started = std::time::Instant::now();
    let reply = backend
        .native_delete(&record)
        .await
        .map_err(|e| unknown(format!("原生删除结果未知：{e}")))?;
    let native_ms = native_started.elapsed().as_millis() as u64;
    if reply["ok"] != true || reply["deleted"] != true {
        if reply["changed"] == false {
            // 原生端确认尚未改动任何数据：解除本次保护，不留下“待核对”记录。
            backend
                .store()
                .remove_unsent_async(&record.thread_id)
                .await
                .map_err(|e| unknown(e.to_string()))?;
            return Err(super::ApiError::new(
                409,
                reply["message"].as_str().unwrap_or("原生会话未删除"),
            )
            .into());
        }
        return Err(unknown(
            reply["message"].as_str().unwrap_or("原生删除结果未知"),
        ));
    }
    record.state = "deleted".into();
    record.plan = Value::Null;
    backend
        .store()
        .save_async(record.clone())
        .await
        .map_err(|e| unknown(e.to_string()))?;
    let finish_started = std::time::Instant::now();
    let result = finish(backend, record).await;
    Ok(Completed {
        result,
        reply,
        native_ms,
        finish_ms: finish_started.elapsed().as_millis() as u64,
    })
}

async fn finish<B: Backend>(backend: &B, mut record: Record) -> Value {
    let mut partial = !backend.clean_local(&record).await;
    if !partial {
        record.state = "cleaned".into();
        record.plan = Value::Null;
        partial = backend.store().save_async(record.clone()).await.is_err();
    }
    result(&record.thread_id, partial)
}

/// 按原保存的计划只读核对 pending 记录；确认删除后补齐本地清理。不会重发删除。
pub(crate) async fn reconcile<B: Backend>(
    backend: &B,
    mut record: Record,
) -> anyhow::Result<Value> {
    if record.state == "pending" {
        let value = backend.native_verify(&record).await?;
        if value["ok"] != true || value["deleted"] != true {
            return Err(unknown(
                value["message"]
                    .as_str()
                    .unwrap_or("原生删除尚未全部确认，请核对原会话；不会重发删除"),
            ));
        }
        record.state = "deleted".into();
        record.plan = Value::Null;
        backend.store().save_async(record.clone()).await?;
    }
    Ok(finish(backend, record).await)
}

/// 用同一设备、同一请求和同一摘要的删除记录恢复回执；删除串行锁被占用或记录不存在时原样返回。
pub(crate) async fn recover_receipt<B: Backend>(
    backend: &B,
    receipt: &super::Receipt,
    value: Value,
) -> Value {
    let store = backend.store();
    if store.receipt_record(receipt).is_none() {
        return value;
    }
    let Ok(_serial) = store.serial.try_lock() else {
        return value;
    };
    let Some(record) = store.receipt_record(receipt) else {
        return value;
    };
    match reconcile(backend, record).await {
        Ok(result) => {
            json!({"requestId":receipt.request_id,"state":"completed","result":result})
        }
        Err(_) => value,
    }
}

pub(crate) fn result(id: &str, partial: bool) -> Value {
    let mut result = json!({"ok":true,"threadId":id,"deleted":true,
        "status":if partial {"partial"} else {"permanently_deleted"}});
    if partial {
        result["message"] =
            json!("原生会话已永久删除，部分 Elves 缓存清理未完成；请核对原回执，不要再次删除。");
    }
    result
}

pub(crate) fn unknown(message: impl Into<String>) -> anyhow::Error {
    super::ApiError {
        code: 503,
        message: message.into(),
        outcome_unknown: true,
    }
    .into()
}

pub(crate) fn ids(plan: &Value) -> anyhow::Result<Vec<String>> {
    let ids: Vec<String> = serde_json::from_value(plan["ids"].clone())?;
    anyhow::ensure!(
        !ids.is_empty()
            && ids.len() <= MAX_NATIVE_IDS
            && ids.iter().all(|id| uuid::Uuid::parse_str(id).is_ok()),
        "原生删除目标身份无效"
    );
    Ok(ids)
}

/// WSL 始终使用目标发行版、用户的登录环境；脚本只读写该用户的本地会话数据，不访问官方上游或凭据。
pub(crate) async fn wsl(distribution: &str, user: &str, payload: Value) -> anyhow::Result<Value> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;
    anyhow::ensure!(
        super::preferences::valid_distribution_name(distribution)
            && !user.is_empty()
            && !user.contains('\0'),
        "删除目标 WSL 身份无效"
    );
    let mut command = crate::process::hidden_tokio_command("wsl.exe");
    command.args([
        "--distribution",
        distribution,
        "--user",
        user,
        "--cd",
        "~",
        "--exec",
        "/bin/bash",
        "-lc",
        "exec \"$@\"",
        "--",
        "python3",
        "-B",
        "-c",
        include_str!("session_deletion/native_delete.py"),
    ]);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().context("无法启动目标 WSL 会话清理")?;
    let mut input = child.stdin.take().context("会话清理输入不可用")?;
    input.write_all(&serde_json::to_vec(&payload)?).await?;
    input.shutdown().await?;
    drop(input);
    let output = tokio::time::timeout(std::time::Duration::from_secs(45), child.wait_with_output())
        .await
        .context("WSL 会话清理等待超时，请核对原删除回执")??;
    anyhow::ensure!(
        output.stdout.len() <= 16 * 1024 * 1024,
        "会话清理结果超出大小限制"
    );
    let value: Value =
        serde_json::from_slice(&output.stdout).context("WSL 会话清理未返回有效回执")?;
    anyhow::ensure!(output.status.success(), "WSL 会话清理进程异常退出");
    Ok(value)
}

pub(crate) fn checked(value: Value) -> anyhow::Result<Value> {
    if value["ok"] == true {
        return Ok(value["plan"].clone());
    }
    let message = value["message"].as_str().unwrap_or("原生会话清理失败");
    if value["changed"] == true {
        return Err(unknown(message));
    }
    Err(super::ApiError::new(409, message).into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_record(native: &str, state: &str, plan: Value) -> Record {
        let thread_id = format!("antigravity-{native}");
        Record {
            thread_id: thread_id.clone(),
            instance_id: "antigravity:local".into(),
            native_ids: vec![native.to_owned()],
            thread_ids: vec![thread_id],
            device_id: "desktop".into(),
            request_id: Some(format!("req-{native}")),
            state: state.into(),
            plan,
            environment: json!({"type":"local"}),
            payload_hash: "a".repeat(64),
        }
    }

    #[tokio::test]
    async fn store_single_record_async_prunes_plan_and_compacts_legacy_cleaned_rows() {
        let temp = tempfile::tempdir().unwrap();
        let legacy_native = uuid::Uuid::new_v4().to_string();
        let legacy_thread = format!("antigravity-{legacy_native}");
        let legacy_record = sample_record(
            &legacy_native,
            "cleaned",
            json!({"files": {"huge": {"len": 1, "modified": 1}}, "directories": ["a", "b"]}),
        );
        // 模拟旧版本已落盘的带完整 plan 的 cleaned 记录。
        let legacy_map = BTreeMap::from([(legacy_thread.clone(), legacy_record)]);
        crate::storage::Database::open(temp.path())
            .unwrap()
            .write(crate::storage::Domain::AntigravityDeletions, &legacy_map)
            .unwrap();

        let store = Store::new(temp.path(), "antigravity").unwrap();
        assert_eq!(store.get(&legacy_thread).unwrap().plan, Value::Null);

        let active_native = uuid::Uuid::new_v4().to_string();
        let active_thread = format!("antigravity-{active_native}");
        let mut active = sample_record(
            &active_native,
            "pending",
            json!({"ids": [active_native], "paths": ["antigravity-cli/brain/x"]}),
        );
        store.save_async(active.clone()).await.unwrap();
        assert!(!store.get(&active_thread).unwrap().plan.is_null());

        // pending 未发出前可单条移除，不影响其他记录。
        store.remove_unsent_async(&active_thread).await.unwrap();
        assert!(store.get(&active_thread).is_none());
        assert!(store.get(&legacy_thread).is_some());

        // 正常推进到 deleted / cleaned 后自动裁剪 plan。
        store.save_async(active.clone()).await.unwrap();
        active.state = "deleted".into();
        store.save_async(active.clone()).await.unwrap();
        assert_eq!(store.get(&active_thread).unwrap().plan, Value::Null);
        active.state = "cleaned".into();
        store.save_async(active).await.unwrap();
        assert_eq!(store.get(&active_thread).unwrap().plan, Value::Null);

        // 重启重新读取确认旧 cleaned 行与新行在 SQLite 中均已裁剪 plan。
        let reopened = Store::new(temp.path(), "antigravity").unwrap();
        assert_eq!(reopened.get(&legacy_thread).unwrap().plan, Value::Null);
        assert_eq!(reopened.get(&active_thread).unwrap().plan, Value::Null);
        assert!(reopened.barrier("antigravity:local", &legacy_native).is_err());
        assert!(reopened.barrier("antigravity:local", &active_native).is_err());
    }
}
