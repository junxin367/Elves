//! 用户要求三类实例均永久删除原生历史。此处保存删除意图和完成证据；
//! 未知结果只核对原计划，禁止再次派发删除，保护跨重启、队列和关联会话写入。
use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tokio::sync::Mutex as AsyncMutex;

pub(crate) mod agy;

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

pub(crate) struct Store {
    path: PathBuf,
    records: Mutex<BTreeMap<String, Record>>,
    // 删除串行锁必须先于任何会话锁，避免祖先、后代同时删除造成互相等待。
    pub serial: AsyncMutex<()>,
}

impl Store {
    pub fn new(directory: &Path, backend: &str) -> anyhow::Result<Self> {
        let path = directory.join(format!("{backend}-permanent-deletions.json"));
        let records = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<BTreeMap<String, Record>>(&bytes)
                .context("删除保护记录损坏，禁止继续会话写入")?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        anyhow::ensure!(
            records.iter().all(|(id, r)| id == &r.thread_id
                && !r.thread_id.is_empty()
                && !r.instance_id.is_empty()
                && !r.native_ids.is_empty()
                && r.native_ids.len() <= 4096
                && r.native_ids
                    .iter()
                    .all(|id| uuid::Uuid::parse_str(id).is_ok())
                && r.thread_ids.contains(&r.thread_id)
                && r.payload_hash.len() == 64
                && matches!(r.state.as_str(), "pending" | "deleted" | "cleaned")),
            "删除保护记录状态无效，禁止继续会话写入"
        );
        Ok(Self {
            path,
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

    pub fn save(&self, record: Record) -> anyhow::Result<()> {
        let mut records = self.records.lock().unwrap();
        let mut next = records.clone();
        next.insert(record.thread_id.clone(), record);
        crate::settings::atomic_write(&self.path, &serde_json::to_vec(&next)?)?;
        *records = next;
        Ok(())
    }

    pub fn remove_unsent(&self, id: &str) -> anyhow::Result<()> {
        let mut records = self.records.lock().unwrap();
        let mut next = records.clone();
        next.remove(id);
        crate::settings::atomic_write(&self.path, &serde_json::to_vec(&next)?)?;
        *records = next;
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
            && ids.len() <= 4096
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
    let mut command = tokio::process::Command::new("wsl.exe");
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
    #[cfg(windows)]
    command.creation_flags(crate::windows_create_hidden_process());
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

/// 清理早期 Elves 正文迁移备份中的同一记录，不能让保留备份重新提供已删除历史。
pub(crate) fn legacy_cache(directory: &Path, ids: &[String]) -> anyhow::Result<()> {
    let path = directory.join("remote-claude-sessions.json.pre-sharding");
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let mut value: Value = serde_json::from_slice(&bytes)?;
    let rows = value["conversations"]
        .as_object_mut()
        .context("旧会话缓存格式无效")?;
    let before = rows.len();
    rows.retain(|id, _| !ids.contains(id));
    if before != rows.len() {
        crate::settings::atomic_write(&path, &serde_json::to_vec(&value)?)?;
    }
    Ok(())
}
