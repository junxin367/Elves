//! 用户要求三类实例均永久删除原生历史。此处保存删除意图和完成证据；
//! 未知结果只核对原计划，禁止再次派发删除，保护跨重启、队列和关联会话写入。
use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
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
    /// 路线 2 延迟物理删盘（Windows 共享 ACP 并发句柄场景）进入 `deferred` 态的时间戳（毫秒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deferred_at_ms: Option<u64>,
    /// 超过 24 小时仍无法物理清盘时是否已记录一次诊断日志，避免每 30 秒刷屏。
    #[serde(default, skip_serializing_if = "is_false")]
    pub deferred_blocked_logged: bool,
    /// 路线 2 原始顶层根原生会话 ID 集合（主会话 + 被替代旧主会话 + 显式侧边会话，不含 BFS 展开的子代理），
    /// 供后台补删重新 `prepare` 时避免把子代理塞入 `extraNativeIds` 触发重复/循环报错。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub root_native_ids: Vec<String>,
    /// 进入路线 2 `deferred` 态时各原生会话的摘要步数基线，补删前用于检测外部客户端是否续聊写入新轮次。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub deferred_step_counts: BTreeMap<String, i64>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn validate_records(records: &BTreeMap<String, Record>) -> anyhow::Result<()> {
    anyhow::ensure!(
        records.iter().all(|(id, r)| id == &r.thread_id
            && !r.thread_id.is_empty()
            && !r.instance_id.is_empty()
            && !r.native_ids.is_empty()
            && r.native_ids.len() <= MAX_NATIVE_IDS
            && r.native_ids
                .iter()
                .all(|id| uuid::Uuid::parse_str(id).is_ok())
            && r.root_native_ids.len() <= MAX_NATIVE_IDS
            && r.root_native_ids
                .iter()
                .all(|id| uuid::Uuid::parse_str(id).is_ok())
            && r.thread_ids.contains(&r.thread_id)
            && r.payload_hash.len() == 64
            && matches!(
                r.state.as_str(),
                "pending" | "deferred" | "deleted" | "cleaned"
            )),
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

    fn has_native_record(&self, instance: &str, native: &str, include_pending: bool) -> bool {
        self.records.lock().unwrap().values().any(|r| {
            r.instance_id == instance
                && (include_pending || r.state != "pending")
                && r.native_ids.iter().any(|id| id == native)
        })
    }

    pub fn barrier(&self, instance: &str, native: &str) -> anyhow::Result<()> {
        if self.has_native_record(instance, native, true) {
            return Err(super::ApiError::new(
                409,
                "该会话已有永久删除记录，当前操作未执行；请核对原删除回执，不要重复删除。",
            )
            .into());
        }
        Ok(())
    }

    /// 校验会话主 `native_id`（非空时）与历史 `superseded_native_ids` 是否命中永久删除屏障。
    pub fn check_conversation_barriers(
        &self,
        instance_id: &str,
        native_id: &str,
        superseded_native_ids: &[String],
    ) -> anyhow::Result<()> {
        if !native_id.is_empty() {
            self.barrier(instance_id, native_id)?;
        }
        for old_id in superseded_native_ids {
            self.barrier(instance_id, old_id)?;
        }
        Ok(())
    }

    pub fn deleted(&self, instance: &str, native: &str) -> bool {
        self.has_native_record(instance, native, false)
    }

    pub fn confirmed_thread(&self, id: &str) -> bool {
        self.records
            .lock()
            .unwrap()
            .values()
            .any(|r| r.state != "pending" && r.thread_ids.iter().any(|thread| thread == id))
    }

    pub fn deferred_records(&self) -> Vec<Record> {
        self.records
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.state == "deferred")
            .cloned()
            .collect()
    }

    fn normalize_record(mut record: Record) -> Record {
        // 仅 pending 与正在派发物理删除的 deferred（崩溃恢复可据此 verify）保留 plan；
        // 进入 deleted / cleaned 后不再读取 plan 与延迟水位，立即清空防膨胀。
        if matches!(record.state.as_str(), "deleted" | "cleaned") {
            record.plan = Value::Null;
            record.root_native_ids.clear();
            record.deferred_step_counts.clear();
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
            .filter_map(|r| receipt_key(&r.device_id, r.request_id.as_deref()))
            .collect()
    }
}

/// 构造受保护删除回执的统一索引键（`<device_id>:<request_id>`）；无 `request_id` 时返回 `None`。
pub(crate) fn receipt_key(device_id: &str, request_id: Option<&str>) -> Option<String> {
    request_id.map(|id| format!("{device_id}:{id}"))
}

/// 保护记录里保存的环境必须通过校验并与记录所属实例一致，避免用别的实例的路径执行或核对删除。
pub(crate) fn parse_deletion_config<T: serde::de::DeserializeOwned>(
    record: &Record,
    validate: impl FnOnce(&T) -> anyhow::Result<()>,
    instance_id: impl FnOnce(&T) -> String,
) -> anyhow::Result<T> {
    let config: T = serde_json::from_value(record.environment.clone())?;
    validate(&config)?;
    anyhow::ensure!(
        instance_id(&config) == record.instance_id,
        "删除回执所属实例不匹配"
    );
    Ok(config)
}

/// 校验原生索引文件长度不超过 `max_bytes` 后读取全部字节；超限时返回调用方指定的业务错误文案。
pub(crate) fn read_bounded_index(
    path: &Path,
    max_bytes: u64,
    oversize_error: &str,
) -> anyhow::Result<Vec<u8>> {
    anyhow::ensure!(
        std::fs::metadata(path)?.len() <= max_bytes,
        "{oversize_error}"
    );
    Ok(std::fs::read(path)?)
}

/// 将相对路径逐段拼接到 `root` 下，拒绝任何非普通路径段（如绝对根、`.`、`..`、盘符前缀），
/// 并对每一级已存在的路径执行 `symlink_metadata` 校验，阻断符号链接与 Windows 重解析点；
/// 缺失路径（`NotFound`）放行，其余 IO 错误原样返回。
pub(crate) fn join_non_link_components(root: &Path, relative: &str) -> anyhow::Result<PathBuf> {
    let mut current = root.to_path_buf();
    for component in Path::new(relative).components() {
        let Component::Normal(part) = component else {
            anyhow::bail!("删除路径越界");
        };
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => anyhow::ensure!(
                !elves_core::is_link_metadata(&meta),
                "会话数据包含链接或重解析点，未删除"
            ),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.into()),
        }
    }
    Ok(current)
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
        .map_err(|e| super::ApiError::new(503, format!("无法保存删除意图，本次未删除：{e:#}")))?;
    let native_started = std::time::Instant::now();
    let reply = backend
        .native_delete(&record)
        .await
        .map_err(|e| unknown(format!("原生删除结果未知：{e:#}")))?;
    let native_ms = native_started.elapsed().as_millis() as u64;
    if reply["ok"] != true || reply["deleted"] != true {
        if reply["changed"] == false {
            // 原生端确认尚未改动任何数据：解除本次保护，不留下“待核对”记录。
            backend
                .store()
                .remove_unsent_async(&record.thread_id)
                .await
                .map_err(|e| unknown(format!("{e:#}")))?;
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
        .map_err(|e| unknown(format!("{e:#}")))?;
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
    if record.state == "deferred" {
        // 路线 2 延迟删盘：已持久化隐藏意图并触发原宿主 Draining，回执恢复直接确认本地隐藏完成，
        // 后台退出回调与 30s 定时任务会继续补完原生磁盘清理。
        let partial = !backend.clean_local(&record).await;
        return Ok(deferred_result(&record.thread_id, partial));
    }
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

/// 已彻底确认永久删除且非 partial 的完成回执直接无锁短路返回原值，
/// 防止只读 GET /api/receipts/:id 反复触发 reconcile / 写盘与重复广播。
pub(crate) fn is_permanently_deleted_completed_receipt(
    receipt: &super::Receipt,
    value: &Value,
) -> bool {
    receipt.state == "completed"
        && value["result"]["ok"] == true
        && value["result"]["deleted"] == true
        && value["result"]["status"] == "permanently_deleted"
}

/// 用同一设备、同一请求和同一摘要的删除记录恢复回执；删除串行锁被占用或记录不存在时原样返回。
pub(crate) async fn recover_receipt<B: Backend>(
    backend: &B,
    receipt: &super::Receipt,
    value: Value,
) -> Value {
    if is_permanently_deleted_completed_receipt(receipt, &value) {
        return value;
    }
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

/// 路线 2 延迟删盘回执：本地已隐藏并阻断重导入，后台将在原共享宿主退出后或定时补删原生磁盘文件。
pub(crate) fn deferred_result(id: &str, partial: bool) -> Value {
    let mut result = result(id, partial);
    result["deferredNativeCleanup"] = json!(true);
    result
}

pub(crate) fn unknown(message: impl Into<String>) -> anyhow::Error {
    super::ApiError::new(503, message)
        .with_outcome_unknown(true)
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

/// Windows `CreateProcessW` 命令行上限为 32,767 字符，而 `native_delete.py` 体积已超 45 KiB；
/// 通过 `crate::wsl_python` 短 `-c` 引导与 `stdin` 首行 Base64 传输彻底根治 WinError 206（`AGY-013`）。
static NATIVE_DELETE_SCRIPT: crate::wsl_python::CachedScript = crate::wsl_python::CachedScript::new(
    "native_delete.py",
    include_str!("session_deletion/native_delete.py"),
);

const WSL_DELETE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(45);
const WSL_DELETE_MAX_STDOUT_BYTES: usize = 16 * 1024 * 1024;
const WSL_DELETE_MAX_STDERR_BYTES: usize = 16 * 1024;

/// WSL 始终使用目标发行版、用户的登录环境；脚本只读写该用户的本地会话数据，不访问官方上游或凭据。
pub(crate) async fn wsl(distribution: &str, user: &str, payload: Value) -> anyhow::Result<Value> {
    anyhow::ensure!(
        super::preferences::valid_distribution_name(distribution)
            && !user.is_empty()
            && !user.contains('\0'),
        "删除目标 WSL 身份无效"
    );
    let mut command =
        crate::wsl_python::build_wsl_python_command(&crate::wsl_python::WslPythonCommandOptions {
            distribution,
            user,
            cd: Some("~"),
            login_shell: true,
            python_args: &["-B"],
            script_label: NATIVE_DELETE_SCRIPT.label(),
            capture_stderr: true,
        });
    let child = command.spawn().context("无法启动目标 WSL 会话清理")?;
    let stdin_payload = NATIVE_DELETE_SCRIPT.encode_payload(&serde_json::to_vec(&payload)?);
    let output = match crate::wsl_python::run_child_with_stdin(
        child,
        stdin_payload,
        WSL_DELETE_TIMEOUT,
        WSL_DELETE_MAX_STDOUT_BYTES,
        WSL_DELETE_MAX_STDERR_BYTES,
    )
    .await
    {
        Ok(output) => output,
        Err(crate::wsl_python::RunError::Timeout(_)) => {
            anyhow::bail!("WSL 会话清理等待超时，请核对原删除回执");
        }
        Err(crate::wsl_python::RunError::StdoutLimitExceeded { .. }) => {
            anyhow::bail!("会话清理结果超出大小限制");
        }
        Err(crate::wsl_python::RunError::Io(err)) => {
            return Err(err).context("WSL 会话清理通道通信失败");
        }
    };
    if !output.status.success() {
        let detail = crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
        if detail.is_empty() {
            anyhow::bail!("WSL 会话清理进程异常退出（{}）", output.status);
        }
        anyhow::bail!("WSL 会话清理进程异常退出（{}）：{detail}", output.status);
    }
    let value: Value = serde_json::from_slice(&output.stdout).with_context(|| {
        let detail = crate::wsl_python::summarize_wsl_diagnostic(&output.stderr, &output.stdout);
        if detail.is_empty() {
            "WSL 会话清理未返回有效回执".to_owned()
        } else {
            format!("WSL 会话清理未返回有效回执（{detail}）")
        }
    })?;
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

/// 判断会话在删除标记、删除回执屏障与启用实例白名单下是否对外可见。
pub(crate) fn is_visible_conversation(
    deletions: &Store,
    deleted: bool,
    instance_id: &str,
    native_id: &str,
    enabled: Option<&[String]>,
) -> bool {
    !deleted
        && !deletions.deleted(instance_id, native_id)
        && enabled.is_none_or(|ids| ids.iter().any(|id| id == instance_id))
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
            deferred_at_ms: None,
            deferred_blocked_logged: false,
            root_native_ids: Vec::new(),
            deferred_step_counts: BTreeMap::new(),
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
        assert!(
            reopened
                .barrier("antigravity:local", &legacy_native)
                .is_err()
        );
        assert!(
            reopened
                .barrier("antigravity:local", &active_native)
                .is_err()
        );
    }

    #[tokio::test]
    async fn deferred_deletion_record_blocks_rediscovery_prunes_plan_and_validates_storage() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path(), "antigravity").unwrap();
        let native = uuid::Uuid::new_v4().to_string();
        let thread_id = format!("antigravity-{native}");
        let mut record = sample_record(&native, "deferred", Value::Null);
        record.deferred_at_ms = Some(123_456);
        record.root_native_ids = vec![native.clone()];
        record.deferred_step_counts.insert(native.clone(), 4);
        store.save_async(record.clone()).await.unwrap();

        let saved = store.get(&thread_id).unwrap();
        assert_eq!(saved.state, "deferred");
        assert_eq!(saved.plan, Value::Null);
        assert_eq!(saved.root_native_ids, vec![native.clone()]);
        assert_eq!(saved.deferred_step_counts.get(&native), Some(&4));
        assert!(
            store.deleted("antigravity:local", &native),
            "deferred 态必须阻断本地只读发现重导入"
        );
        assert!(
            store.confirmed_thread(&thread_id),
            "deferred 态必须阻断事件复活与重复操作"
        );
        assert!(store.barrier("antigravity:local", &native).is_err());
        assert_eq!(store.deferred_records().len(), 1);
        assert_eq!(store.protected_receipts().len(), 1);

        // 重启与 validate_storage 均应接纳 deferred 态，推进至 cleaned 后自动裁剪 plan 与延迟辅助字段。
        let reopened = Store::new(temp.path(), "antigravity").unwrap();
        assert_eq!(reopened.deferred_records().len(), 1);
        let raw_map = BTreeMap::from([(thread_id.clone(), reopened.get(&thread_id).unwrap())]);
        assert!(validate_storage(&serde_json::to_value(raw_map).unwrap()).is_ok());

        let mut cleaned = reopened.get(&thread_id).unwrap();
        cleaned.state = "cleaned".into();
        cleaned.plan = json!({"ids": [native]});
        reopened.save_async(cleaned).await.unwrap();
        let after = reopened.get(&thread_id).unwrap();
        assert_eq!(after.plan, Value::Null);
        assert!(after.root_native_ids.is_empty());
        assert!(after.deferred_step_counts.is_empty());
    }

    #[tokio::test]
    async fn wsl_native_delete_uses_short_stdin_bootstrap_and_rejects_invalid_identity() {
        let bootstrap = NATIVE_DELETE_SCRIPT.bootstrap();
        assert!(
            bootstrap.encode_utf16().count() < 300,
            "native_delete 引导命令行必须远低于 CreateProcessW 上限，实际={}",
            bootstrap.len()
        );
        let req = serde_json::to_vec(&json!({"backend": "antigravity", "action": "discover"}))
            .expect("serialize");
        let payload = NATIVE_DELETE_SCRIPT.encode_payload(&req);
        let nl = payload
            .iter()
            .position(|&b| b == b'\n')
            .expect("payload 必须以首行 Base64 + LF 开头");
        assert_eq!(&payload[nl + 1..], req.as_slice());

        let err = wsl("", "user", json!({})).await.unwrap_err();
        assert!(err.to_string().contains("删除目标 WSL 身份无效"));
    }

    #[test]
    fn parse_deletion_config_enforces_validation_and_instance_match() {
        #[derive(Debug, PartialEq, Eq, Deserialize)]
        struct DummyCfg {
            instance: String,
            valid: bool,
        }
        let native = uuid::Uuid::new_v4().to_string();
        let cases = [
            (
                "valid_matching_instance",
                json!({"instance": "antigravity:local", "valid": true}),
                Ok(DummyCfg {
                    instance: "antigravity:local".into(),
                    valid: true,
                }),
            ),
            (
                "fails_validation_before_instance_check",
                json!({"instance": "antigravity:local", "valid": false}),
                Err("配置校验失败"),
            ),
            (
                "fails_instance_mismatch",
                json!({"instance": "antigravity:wsl:other", "valid": true}),
                Err("删除回执所属实例不匹配"),
            ),
            (
                "fails_invalid_environment_json",
                json!({"wrong": 1}),
                Err("missing field"),
            ),
        ];
        for (name, env, expected) in cases {
            let mut record = sample_record(&native, "pending", Value::Null);
            record.environment = env;
            let actual = parse_deletion_config::<DummyCfg>(
                &record,
                |cfg| {
                    anyhow::ensure!(cfg.valid, "配置校验失败");
                    Ok(())
                },
                |cfg| cfg.instance.clone(),
            );
            match expected {
                Ok(cfg) => assert_eq!(actual.expect(name), cfg, "{name}"),
                Err(needle) => {
                    let msg = format!("{:#}", actual.expect_err(name));
                    assert!(msg.contains(needle), "{name}: {msg}");
                }
            }
        }
    }

    #[test]
    fn read_bounded_index_enforces_size_limit_and_error_message() {
        let temp = tempfile::tempdir().unwrap();
        let cases = [
            (
                "within_limit",
                b"hello".as_slice(),
                8u64,
                "err-a",
                Ok(b"hello".as_slice()),
            ),
            (
                "exact_limit",
                b"12345678".as_slice(),
                8u64,
                "err-b",
                Ok(b"12345678".as_slice()),
            ),
            (
                "over_limit_agy_message",
                b"123456789".as_slice(),
                8u64,
                "原生会话索引过大，未删除",
                Err("原生会话索引过大，未删除"),
            ),
            (
                "over_limit_claude_message",
                b"123456789".as_slice(),
                8u64,
                "会话索引过大，无法安全清理",
                Err("会话索引过大，无法安全清理"),
            ),
        ];
        for (name, content, limit, msg, expected) in cases {
            let path = temp.path().join(format!("{name}.idx"));
            std::fs::write(&path, content).unwrap();
            let actual = read_bounded_index(&path, limit, msg);
            match expected {
                Ok(bytes) => assert_eq!(actual.expect(name), bytes, "{name}"),
                Err(needle) => {
                    let err = format!("{:#}", actual.expect_err(name));
                    assert!(err.contains(needle), "{name}: {err}");
                }
            }
        }
        assert!(read_bounded_index(&temp.path().join("missing.idx"), 8, "err").is_err());
    }

    #[test]
    fn has_native_record_respects_include_pending_flag() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path(), "antigravity").unwrap();
        let states = ["pending", "deferred", "deleted", "cleaned"];
        let mut ids = Vec::new();
        for state in states {
            let native = uuid::Uuid::new_v4().to_string();
            let record = sample_record(&native, state, Value::Null);
            store.save(record).unwrap();
            ids.push((state, native));
        }
        for (state, native) in &ids {
            assert!(
                store.has_native_record("antigravity:local", native, true),
                "{state} 应在 include_pending=true 时命中"
            );
            assert_eq!(
                store.has_native_record("antigravity:local", native, false),
                *state != "pending",
                "{state} 在 include_pending=false 时状态应一致"
            );
            assert!(
                !store.has_native_record("antigravity:wsl:other", native, true),
                "{state} 不应跨实例命中"
            );
        }
        assert!(!store.has_native_record(
            "antigravity:local",
            "00000000-0000-0000-0000-000000000000",
            true
        ));
    }

    #[test]
    fn join_non_link_components_validates_segments_and_rejects_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("root");
        let existing_dir = root.join("sub");
        std::fs::create_dir_all(&existing_dir).unwrap();
        std::fs::write(existing_dir.join("file.json"), b"{}").unwrap();
        let external_dir = temp.path().join("external");
        std::fs::create_dir_all(&external_dir).unwrap();

        #[cfg(windows)]
        let absolute_case = r"C:\evil\session.json";
        #[cfg(not(windows))]
        let absolute_case = "/evil/session.json";

        let cases = [
            ("empty_relative", "", Ok(root.clone())),
            (
                "existing_nested_file",
                "sub/file.json",
                Ok(existing_dir.join("file.json")),
            ),
            (
                "missing_nested_allowed",
                "sub/missing/next.json",
                Ok(existing_dir.join("missing").join("next.json")),
            ),
            ("parent_dir_escape", "../outside", Err("删除路径越界")),
            (
                "nested_parent_escape",
                "sub/../file.json",
                Err("删除路径越界"),
            ),
            ("cur_dir_segment", "./sub", Err("删除路径越界")),
            ("absolute_path", absolute_case, Err("删除路径越界")),
        ];
        for (name, relative, expected) in cases {
            let actual = join_non_link_components(&root, relative);
            match expected {
                Ok(path) => assert_eq!(actual.expect(name), path, "{name}"),
                Err(needle) => {
                    let msg = format!("{:#}", actual.expect_err(name));
                    assert!(msg.contains(needle), "{name}: {msg}");
                }
            }
        }

        #[cfg(windows)]
        {
            let junction = root.join("link-dir");
            let created = elves_core::process::hidden_command("cmd")
                .args([
                    "/C",
                    "mklink",
                    "/J",
                    &junction.to_string_lossy(),
                    &external_dir.to_string_lossy(),
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|status| status.success());
            assert!(created, "创建测试用目录联接点失败");
            for (name, rel) in [
                ("link_leaf", "link-dir"),
                ("link_intermediate", "link-dir/child.json"),
            ] {
                let err = format!(
                    "{:#}",
                    join_non_link_components(&root, rel).expect_err(name)
                );
                assert!(
                    err.contains("会话数据包含链接或重解析点，未删除"),
                    "{name}: {err}"
                );
            }
            let _ = std::fs::remove_dir(&junction);
        }
        #[cfg(unix)]
        {
            let link = root.join("link-dir");
            std::os::unix::fs::symlink(&external_dir, &link).unwrap();
            for (name, rel) in [
                ("link_leaf", "link-dir"),
                ("link_intermediate", "link-dir/child.json"),
            ] {
                let err = format!(
                    "{:#}",
                    join_non_link_components(&root, rel).expect_err(name)
                );
                assert!(
                    err.contains("会话数据包含链接或重解析点，未删除"),
                    "{name}: {err}"
                );
            }
        }
    }

    #[tokio::test]
    async fn is_visible_conversation_enforces_deleted_barrier_and_enabled_filter() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path(), "antigravity").unwrap();
        let deleted_native = uuid::Uuid::new_v4().to_string();
        let active_native = uuid::Uuid::new_v4().to_string();
        store
            .save_async(sample_record(&deleted_native, "deleted", Value::Null))
            .await
            .unwrap();
        let enabled_match = vec!["antigravity:local".to_owned()];
        let enabled_other = vec!["claude:local".to_owned()];
        let cases = [
            (
                "visible_no_enabled_filter",
                false,
                &active_native,
                None,
                true,
            ),
            (
                "visible_matching_enabled",
                false,
                &active_native,
                Some(enabled_match.as_slice()),
                true,
            ),
            (
                "hidden_unmatched_enabled",
                false,
                &active_native,
                Some(enabled_other.as_slice()),
                false,
            ),
            (
                "hidden_local_deleted_flag",
                true,
                &active_native,
                None,
                false,
            ),
            (
                "hidden_deletion_store_barrier",
                false,
                &deleted_native,
                Some(enabled_match.as_slice()),
                false,
            ),
        ];
        for (name, deleted, native_id, enabled, expected) in cases {
            assert_eq!(
                is_visible_conversation(&store, deleted, "antigravity:local", native_id, enabled),
                expected,
                "{name}"
            );
        }
    }
}
