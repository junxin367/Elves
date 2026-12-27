//! Codex 仅是执行引擎；连接、请求关联和事件接收由 Harness 统一管理。
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use serde_json::{Value, json};
use tokio::io::AsyncBufReadExt;
use tokio::sync::{Mutex, mpsc, oneshot};

use super::execution;
use crate::cache::ReadCache;
use crate::codex_service::{ServiceDispatchGuard, ServiceTransport, spawn_service};
use crate::item_ref::FrameMut;
use crate::service_transport::{WriteFrame, guarded_write};

const TIMEOUT: Duration = Duration::from_secs(45);
// 用户要求服务模式新建后能立即打开会话：30 秒覆盖创建和首轮准备。
// 1. 对本连接通过 `thread/start` 新建的非临时主会话缓存初始 `thread/start` 响应，供 `thread` / `history` /
//    `workspace_context` 在 Codex `rollout-*.jsonl` 尚未写出 `session_meta`（`EmptyRolloutMetadata`）时
//    单次探查后立即回退，避免长尾落盘（超过 2.5 秒）与并发读锁串行放大导致新建会话顶部出现「最新记录加载失败，重试」；
// 2. 对 `thread/fork`、后台自动命名及 `thread/turns/list` 仍保留首次失败后最多 3 秒、5 次退避重试
//    （100/200/400/800/1000ms 共 2.5 秒，余量留给 RPC）。
const NEW_THREAD_METADATA_WINDOW: Duration = Duration::from_secs(30);
const NEW_THREAD_METADATA_RETRY_BUDGET: Duration = Duration::from_secs(3);
const NEW_THREAD_METADATA_RETRY_DELAYS_MS: [u64; 5] = [100, 200, 400, 800, 1000];
type Pending = Arc<Mutex<HashMap<u64, PendingRequest>>>;

// 关停诊断需要说明“哪个请求还没返回”，所以在途表同时记录方法名，不只保存回调。
struct PendingRequest {
    method: String,
    reply: oneshot::Sender<Value>,
}

/// 退出判定使用的连接快照：从未建立连接、连接存活、连接已断开三者含义不同。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum ConnectionState {
    NoConnection,
    Alive,
    Lost,
}

/// 阶段 0.6 返工 T2：底层 Codex CLI 进程的存活状态快照（只读，不触发重连或启动进程）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum CliLiveness {
    /// 与 CLI（私有服务 proxy 或 stdio 子进程）的连接仍然存活。
    Connected,
    /// 连接已断开或刚重启尚未连上，但私有 app-server 仍在后台存活，必须等重连后查 `thread/turns/list`。
    PrivateServerAlive,
    /// 已确认 CLI 进程不再持有任务（stdio 兜底连接断开、私有服务进程已退出，或未连过且无运行中私有服务）。
    Exited,
}

fn matches_retryable_codex_api_error(
    failure: &anyhow::Error,
    expected_status: u16,
    expected_kind: elves_protocol_types::ElvesErrorKind,
) -> bool {
    failure
        .downcast_ref::<super::super::ApiError>()
        .is_some_and(|error| {
            error.status_code() == expected_status
                && !error.outcome_unknown
                && (error.error_kind() == expected_kind
                    || elves_protocol_types::classify_codex_rpc_error(
                        None,
                        Some(error.status_code()),
                        &error.message,
                    ) == expected_kind)
        })
}

pub(super) fn is_empty_rollout_metadata_failure(failure: &anyhow::Error) -> bool {
    matches_retryable_codex_api_error(
        failure,
        503,
        elves_protocol_types::ElvesErrorKind::EmptyRolloutMetadata,
    )
}

pub(super) fn is_list_turns_unsupported_failure(failure: &anyhow::Error) -> bool {
    matches_retryable_codex_api_error(
        failure,
        409,
        elves_protocol_types::ElvesErrorKind::ListTurnsUnsupported,
    )
}

fn is_new_thread_read_retryable_failure(method: &str, failure: &anyhow::Error) -> bool {
    is_empty_rollout_metadata_failure(failure)
        || (method == "thread/turns/list" && is_list_turns_unsupported_failure(failure))
}

fn thread_writer_locked(home: &Path, id: &str) -> anyhow::Result<bool> {
    // 原生 writer 使用 UUID 锁名；仅检查现有文件的 OS 锁，不创建、删除锁文件或连接持有者。
    if uuid::Uuid::parse_str(id).is_err() {
        return Ok(false);
    }
    let file =
        match std::fs::File::open(home.join("thread-writer-locks").join(format!("{id}.lock"))) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error).context("读取 Codex 会话写入锁失败"),
        };
    match file.try_lock_shared() {
        Ok(()) => Ok(false),
        Err(std::fs::TryLockError::WouldBlock) => Ok(true),
        Err(std::fs::TryLockError::Error(error)) => Err(error).context("检查 Codex 会话写入锁失败"),
    }
}

#[derive(Debug)]
pub(super) struct UnsupportedMethod;

impl std::fmt::Display for UnsupportedMethod {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("执行引擎不支持此方法")
    }
}

pub(super) fn is_method_not_supported_error(err: &anyhow::Error) -> bool {
    err.downcast_ref::<UnsupportedMethod>().is_some()
        || err.chain().any(|cause| {
            cause
                .downcast_ref::<super::super::ApiError>()
                .is_some_and(|api| {
                    api.error_kind() == elves_protocol_types::ElvesErrorKind::MethodNotSupported
                })
        })
        || elves_protocol_types::classify_codex_rpc_error(None, None, &format!("{err:#}"))
            == elves_protocol_types::ElvesErrorKind::MethodNotSupported
}

pub(super) struct Runtime {
    audit: Arc<execution::Audit>,
    health: Mutex<Option<(Instant, String, Result<(), String>)>>,
    connection: Mutex<Option<Arc<Connection>>>,
    /// 最近建立连接对应的私有服务身份；重连退避期旧连接被取走后仍保留，用于确认私有服务是否存活。
    last_private_server: Mutex<Option<crate::codex_server::PrivateServer>>,
    /// 最近建立连接使用的 `CODEX_HOME`，供断线后只读定位本实例 manifest 与 rollout 而不拉起新引擎。
    last_codex_home: Mutex<Option<PathBuf>>,
    events: mpsc::Sender<Value>,
    next_generation: AtomicU64,
    retry_after: Mutex<Option<Instant>>,
    reads: Arc<ReadCache>,
    #[cfg(test)]
    test_process: Mutex<Option<crate::codex_service::RunningService>>,
    #[cfg(test)]
    test_only: AtomicBool,
}

#[derive(Clone)]
struct NewlyStartedThread {
    started_at: Instant,
    // 仅在首次 `thread/read` 成功前保留 `thread/start` 原始响应；首次成功即清为 None，
    // 既恢复正常 ReadCache 合并，也避免后续真实 rollout 损坏被误回退为未物化空历史。
    initial_response: Option<Value>,
    // 仅在首次 `thread/turns/list` 成功前为 false；首次成功即置 true，彻底解除分页回退。
    turns_materialized: bool,
}

pub(super) struct Connection {
    pub generation: String,
    pub generation_index: u64,
    pub user_agent: OnceLock<String>,
    pub(super) codex_home: Option<PathBuf>,
    transport: ServiceTransport,
    /// 私有服务身份；断线后仍保留，关停判定与空闲换代据此识别私有服务进程与代次。
    pub(super) server: Option<crate::codex_server::PrivateServer>,
    alive: Arc<AtomicBool>,
    stdin: mpsc::Sender<WriteFrame>,
    write_gate: Mutex<()>,
    pending: Pending,
    next_id: AtomicU64,
    active_ops: AtomicUsize,
    new_thread_metadata: Mutex<HashMap<String, Instant>>,
    newly_started_threads: Mutex<HashMap<String, NewlyStartedThread>>,
    reader: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

struct ConnectionOpGuard {
    connection: Arc<Connection>,
}

impl std::ops::Deref for ConnectionOpGuard {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        &self.connection
    }
}

impl Drop for ConnectionOpGuard {
    fn drop(&mut self) {
        self.connection.active_ops.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Some(reader) = self.reader.get_mut().take() {
            reader.abort();
        }
    }
}

/// 从单页 `thread/loaded/list` 行数组提取非空线程 ID，按首次出现顺序去重并追加至 `loaded_ids`；
/// 遇到缺失或空字符串 ID 时返回 `None`，由调用方分别映射为既有错误文案。
pub(super) fn parse_loaded_thread_ids(
    rows: &[Value],
    seen: &mut HashSet<String>,
    loaded_ids: &mut Vec<String>,
) -> Option<()> {
    for row in rows {
        let id = row
            .as_str()
            .or_else(|| row["id"].as_str())
            .or_else(|| row["threadId"].as_str())
            .filter(|id| !id.is_empty())?;
        if seen.insert(id.to_owned()) {
            loaded_ids.push(id.to_owned());
        }
    }
    Some(())
}

impl Runtime {
    #[cfg(test)]
    pub fn has_test_process(&self) -> bool {
        self.test_only.load(Ordering::Acquire)
    }

    pub fn new(events: mpsc::Sender<Value>, audit: Arc<execution::Audit>) -> Self {
        Self {
            audit,
            health: Mutex::new(None),
            connection: Mutex::new(None),
            last_private_server: Mutex::new(None),
            last_codex_home: Mutex::new(None),
            events,
            next_generation: AtomicU64::new(1),
            retry_after: Mutex::new(None),
            reads: Arc::new(ReadCache::default()),
            #[cfg(test)]
            test_process: Mutex::new(None),
            #[cfg(test)]
            test_only: AtomicBool::new(false),
        }
    }

    pub async fn has_live_connection(&self) -> bool {
        self.connection
            .lock()
            .await
            .as_ref()
            .is_some_and(|c| c.alive.load(Ordering::Acquire))
    }

    pub async fn connection(&self) -> anyhow::Result<Arc<Connection>> {
        let mut current = self.connection.lock().await;
        self.ensure_connection_locked(&mut current).await
    }

    async fn connection_for_op(&self) -> anyhow::Result<ConnectionOpGuard> {
        let mut current = self.connection.lock().await;
        let connection = self.ensure_connection_locked(&mut current).await?;
        connection.active_ops.fetch_add(1, Ordering::AcqRel);
        Ok(ConnectionOpGuard { connection })
    }

    async fn existing_connection_for_op(&self, generation: &str) -> Option<ConnectionOpGuard> {
        let current = self.connection.lock().await;
        let connection = current
            .as_ref()
            .filter(|c| c.generation == generation && c.alive.load(Ordering::Acquire))?
            .clone();
        connection.active_ops.fetch_add(1, Ordering::AcqRel);
        Some(ConnectionOpGuard { connection })
    }

    async fn ensure_connection_locked(
        &self,
        current: &mut Option<Arc<Connection>>,
    ) -> anyhow::Result<Arc<Connection>> {
        if let Some(connection) = current.as_ref().filter(|c| c.alive.load(Ordering::Acquire)) {
            return Ok(connection.clone());
        }
        // 本机 Codex 正在执行一键安装或手动升级时，阻止并发健康检查/侧栏请求在升级中途重新拉起 app-server 占用可执行文件，
        // 且不写入 30s retry_after 退避，升级或安装完成后立即恢复可用。
        if crate::instance_settings::runtime::is_upgrading("codex:local") {
            bail!("Codex CLI 正在升级或安装中，请稍后重试");
        }
        if current.take().is_some() {
            *self.retry_after.lock().await = Some(Instant::now() + Duration::from_secs(3));
        }
        if self
            .retry_after
            .lock()
            .await
            .is_some_and(|until| Instant::now() < until)
        {
            bail!("远程会话引擎正在恢复，请稍后重试");
        }
        #[cfg(test)]
        let supplied = self.test_process.lock().await.take();
        #[cfg(not(test))]
        let supplied: Option<crate::codex_service::RunningService> = None;
        #[cfg(test)]
        if supplied.is_none() && self.test_only.load(Ordering::Acquire) {
            bail!("隔离测试引擎已结束，禁止回退到本机真实 Codex");
        }
        let service = match supplied {
            Some(service) => service,
            // 启动链路（私有服务 ensure、proxy 握手、stdio 兜底）的 future 较大，放到堆上：否则会内联进
            // connection/request 的状态机，调试构建下逐层累加，撑爆 2 MiB 的测试线程栈。
            None => match Box::pin(spawn_service()).await {
                Ok(service) => service,
                Err(error) => {
                    *self.retry_after.lock().await = Some(Instant::now() + Duration::from_secs(30));
                    return Err(error);
                }
            },
        };
        let generation = uuid::Uuid::new_v4().to_string();
        let generation_index = self.next_generation.fetch_add(1, Ordering::Relaxed);
        let transport = service.transport;
        let server = service.server.clone();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let reader_pending = pending.clone();
        let reader_alive = alive.clone();
        let events = self.events.clone();
        let reader_generation = generation.clone();
        self.reads.clear().await;
        let reader_reads = self.reads.clone();
        // _server 是私有服务代次：同一代次重连时，原生会话和后台终端仍在服务里运行，需要重新接上。
        let mut connected = json!({
            "method": "harness/connected",
        });
        {
            let mut frame_mut = FrameMut::new(&mut connected);
            frame_mut.set_server(server.as_ref().map(|server| server.generation.clone()));
            frame_mut.set_generation(generation.as_str());
            frame_mut.set_generation_index(generation_index);
        }
        self.events
            .send(connected)
            .await
            .context("会话事件接收器已关闭")?;
        let codex_home = service.codex_home.clone();
        let reader = execution::spawn_service(self.audit.clone(), "engine-reader", async move {
            // 持续接收事件，不能像请求兜底通道那样在等待响应时丢弃通知和审批。
            // 同时托管 stdio 兜底的 Windows KILL_ON_JOB_CLOSE 作业句柄：连接断开、shutdown 或强杀 Elves 时连带终结整棵子进程树。
            #[cfg(windows)]
            let _process_job = service.process_job;
            let mut child = service.child;
            let mut lines = service.stdout.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(mut frame) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if frame.get("method").is_some() {
                    // 只拦截 Elves 自己的观测回调，不展示额外活动项，也不影响用户配置的其他钩子。
                    if crate::codex_request_timing::is_timing_notice(&frame) {
                        continue;
                    }
                    // 在接收原生事件时固定时间，生成计时不能被后续目录刷新、队列核对或落盘等待拉长。
                    FrameMut::new(&mut frame).set_generation_observed_at_ms(elves_core::now_ms());
                    if let Some(id) = frame["params"]["threadId"]
                        .as_str()
                        .or_else(|| frame["params"]["thread"]["id"].as_str())
                    {
                        reader_reads.invalidate(id).await;
                    }
                    if frame["method"] == "skills/changed" {
                        reader_reads.invalidate("skills").await;
                    }
                    let method = frame["method"].as_str().unwrap_or("");
                    if method == "thread/section/changed" {
                        reader_reads.invalidate("thread/list").await;
                    }
                    if method.starts_with("project/") {
                        reader_reads.invalidate("project/list").await;
                    }
                    if method.starts_with("model/") || method.starts_with("config/") {
                        reader_reads.invalidate("model/list").await;
                        reader_reads.invalidate("config/read").await;
                    }
                    {
                        let mut frame_mut = FrameMut::new(&mut frame);
                        frame_mut.set_generation(reader_generation.as_str());
                        frame_mut.set_generation_index(generation_index);
                    }
                    if events.send(frame).await.is_err() {
                        break;
                    }
                } else if let Some(id) = frame["id"].as_u64() {
                    if let Some(pending) = reader_pending.lock().await.remove(&id) {
                        let _ = pending.reply.send(frame);
                    }
                }
            }
            reader_alive.store(false, Ordering::Release);
            reader_pending.lock().await.clear();
            let _ = child.start_kill();
            let _ = child.wait().await;
            let mut disconnected = json!({"method": "harness/disconnected"});
            {
                let mut frame_mut = FrameMut::new(&mut disconnected);
                frame_mut.set_generation(reader_generation);
                frame_mut.set_generation_index(generation_index);
            }
            let _ = events.send(disconnected).await;
        });
        let connection = Arc::new(Connection {
            generation,
            generation_index,
            user_agent: OnceLock::new(),
            codex_home,
            transport,
            server,
            alive,
            stdin: service.stdin,
            write_gate: Mutex::new(()),
            pending,
            next_id: AtomicU64::new(1),
            active_ops: AtomicUsize::new(0),
            new_thread_metadata: Mutex::new(HashMap::new()),
            newly_started_threads: Mutex::new(HashMap::new()),
            reader: Mutex::new(Some(reader)),
        });
        let initialized = connection
            .request(
                "initialize",
                json!({
                    "clientInfo":{"name":"elves-harness","version":env!("CARGO_PKG_VERSION")},
                    "capabilities":{"experimentalApi":true}
                }),
                None,
            )
            .await
            .context("远程会话引擎初始化失败");
        let initialized = match initialized {
            Ok(value) => value,
            Err(error) => {
                *self.retry_after.lock().await = Some(Instant::now() + Duration::from_secs(30));
                return Err(error);
            }
        };
        if let Some(agent) = initialized["userAgent"].as_str() {
            let _ = connection.user_agent.set(agent.to_owned());
        }
        connection
            .write(json!({"method":"initialized","params":{}}), None)
            .await?;
        *self.last_private_server.lock().await = connection.server.clone();
        *self.last_codex_home.lock().await = connection.codex_home.clone();
        *current = Some(connection.clone());
        Ok(connection)
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        guard: Option<&dyn ServiceDispatchGuard>,
    ) -> anyhow::Result<Value> {
        let connection = self.connection_for_op().await?;
        execution::transport(
            connection.transport.execution_label(),
            method,
            guard.is_some(),
        );
        if guard.is_some()
            && let Some(id) = params["threadId"].as_str()
        {
            self.reads.invalidate(id).await;
        }
        let thread_id = params["threadId"].as_str().map(str::to_owned);
        let result = connection.request(method, params, guard).await;
        if guard.is_some()
            && let Some(id) = thread_id
        {
            self.reads.invalidate(&id).await;
        }
        result
    }

    pub async fn read(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        let connection = self.connection_for_op().await?;
        execution::transport(connection.transport.execution_label(), method, false);
        let scope = params["threadId"].as_str().unwrap_or_else(|| {
            if method == "skills/list" {
                "skills"
            } else {
                method
            }
        });
        let max_age = crate::cache::native_read_ttl(method);
        let key = serde_json::to_string(&json!([connection.generation, method, params]))?;
        self.reads
            .read(scope, key, max_age, connection.read(method, params.clone()))
            .await
    }

    /// 对新建主会话未物化窗口在指定活跃连接代次发起单次直连只读探查（不进入 `ReadCache` 互斥锁，
    /// 也不执行 2.5s 退避重试，也不跨代次冷启动新连接）：
    /// - 返回 `Ok(Some(value))`：同代次连接返回原生权威响应；
    /// - 返回 `Ok(None)`：连接已切换或失活，调用方应放弃旧代次快照并走常规路径；
    /// - 返回 `Err(err)`：同代次连接返回原生错误（如 `EmptyRolloutMetadata`）。
    pub(super) async fn probe_read_in_generation(
        &self,
        expected_generation: &str,
        method: &str,
        params: Value,
    ) -> anyhow::Result<Option<Value>> {
        let Some(connection) = self.existing_task_connection().await else {
            return Ok(None);
        };
        if connection.generation != expected_generation {
            return Ok(None);
        }
        execution::transport(connection.transport.execution_label(), method, false);
        connection.request(method, params, None).await.map(Some)
    }

    pub async fn request_in_generation(
        &self,
        generation: &str,
        method: &str,
        params: Value,
        guard: &dyn ServiceDispatchGuard,
    ) -> anyhow::Result<Value> {
        let connection = self.connection_for_op().await?;
        execution::transport(connection.transport.execution_label(), method, true);
        // 临时侧边会话只属于创建它的引擎，断线后不能把旧写入交给新进程或自动 resume。
        if connection.generation != generation {
            return Err(super::error(410, "侧边会话所属的服务连接已结束"));
        }
        let id = params["threadId"].as_str().unwrap_or("");
        self.reads.invalidate(id).await;
        let result = connection
            .request(method, params.clone(), Some(guard))
            .await;
        self.reads.invalidate(id).await;
        result
    }

    pub(super) async fn idle_side_request(
        &self,
        generation: &str,
        id: &str,
        guard: Option<&dyn ServiceDispatchGuard>,
    ) -> anyhow::Result<Option<Value>> {
        // 仅供已核对安全空闲的服务自有侧边使用；不能为了后台回收启动新引擎或复用设备写入授权。
        let Some(connection) = self.existing_connection_for_op(generation).await else {
            return Ok(None);
        };
        let method = if guard.is_some() {
            "thread/unsubscribe"
        } else {
            "thread/read"
        };
        execution::transport(
            connection.transport.execution_label(),
            method,
            guard.is_some(),
        );
        let result = connection
            .request(method, json!({"threadId":id,"includeTurns":false}), guard)
            .await;
        if guard.is_some() {
            self.reads.invalidate(id).await;
        }
        result.map(Some)
    }

    pub(super) async fn idle_side_goal(
        &self,
        generation: &str,
        id: &str,
    ) -> anyhow::Result<Option<Value>> {
        let Some(connection) = self.existing_connection_for_op(generation).await else {
            return Ok(None);
        };
        connection
            .request("thread/goal/get", json!({"threadId":id}), None)
            .await
            .map(Some)
    }

    /// 只读查询当前指定代次存活连接中已加载的全部原生线程 ID；绝不为后台空闲回收自动拉起或重连引擎。
    pub(super) async fn existing_loaded_list(
        &self,
        generation: &str,
        request_timeout: Duration,
    ) -> anyhow::Result<Option<Vec<String>>> {
        let Some(connection) = self.existing_connection_for_op(generation).await else {
            return Ok(None);
        };
        let mut loaded_ids = Vec::new();
        let mut seen = HashSet::new();
        let mut cursors = HashSet::new();
        let mut params = json!({"limit": 100});
        loop {
            let page = tokio::time::timeout(
                request_timeout,
                connection.request("thread/loaded/list", params.clone(), None),
            )
            .await
            .context("查询私有 Codex 已加载线程超时")??;
            if !connection.alive.load(Ordering::Acquire) {
                return Ok(None);
            }
            let rows = page["data"]
                .as_array()
                .context("私有 Codex 已加载会话列表格式无效")?;
            if parse_loaded_thread_ids(rows, &mut seen, &mut loaded_ids).is_none() {
                bail!("私有 Codex 已加载会话列表包含无效 ID");
            }
            let Some(cursor) = page["nextCursor"]
                .as_str()
                .filter(|cursor| !cursor.is_empty())
            else {
                return Ok(Some(loaded_ids));
            };
            anyhow::ensure!(
                cursors.insert(cursor.to_owned()),
                "私有 Codex 已加载会话分页游标重复"
            );
            params["cursor"] = json!(cursor);
        }
    }

    /// 原子换代回收全空闲的私有 Codex 服务：
    /// 在持有 `self.connection` 锁的同一临界区内二次核对代次、服务身份与零在途 RPC，
    /// 随后断开连接并经 `stop_fn` 整树终止旧 `codex.exe` 及其残留 MCP 后代，
    /// 彻底阻断 `poll_health()` 或并发请求在关闭窗口抢连到旧 socket；且不写入 3s `retry_after`，
    /// 释放锁后即可无感建立全新 0-MCP 连接。
    pub(super) async fn recycle_private_server<F>(
        &self,
        expected_generation: &str,
        expected_server_generation: &str,
        stop_fn: F,
    ) -> anyhow::Result<bool>
    where
        F: FnOnce(&crate::codex_server::PrivateServer) -> anyhow::Result<()> + Send + 'static,
    {
        let mut current = self.connection.lock().await;
        let matches = current.as_ref().is_some_and(|c| {
            c.alive.load(Ordering::Acquire)
                && c.generation == expected_generation
                && c.transport == ServiceTransport::PrivateServer
                && c.server
                    .as_ref()
                    .is_some_and(|s| s.generation == expected_server_generation)
        });
        if !matches {
            return Ok(false);
        }
        {
            let conn = current.as_ref().expect("just checked connection present");
            if conn.active_ops.load(Ordering::Acquire) > 0 {
                return Ok(false);
            }
            let mut pending = conn.pending.lock().await;
            pending.retain(|_, req| !req.reply.is_closed());
            if !pending.is_empty() {
                return Ok(false);
            }
        }
        let connection = current.take().expect("just checked connection present");
        let server = connection
            .server
            .clone()
            .expect("PrivateServer transport must carry PrivateServer metadata");
        connection.alive.store(false, Ordering::Release);
        connection.pending.lock().await.clear();
        if let Some(reader) = connection.reader.lock().await.take() {
            reader.abort();
            let _ = reader.await;
        }
        self.reads.clear().await;
        self.health.lock().await.take();
        *self.retry_after.lock().await = None;
        *self.last_private_server.lock().await = None;
        let stop_res = tokio::task::spawn_blocking(move || stop_fn(&server))
            .await
            .context("私有 Codex 服务空闲回收任务异常退出")?;
        drop(current);
        stop_res?;
        Ok(true)
    }

    pub(super) async fn external_thread_writer(
        &self,
        id: &str,
        owned_generation: Option<&str>,
    ) -> anyhow::Result<bool> {
        let owned = owned_generation
            .map(|generation| (id.to_owned(), generation.to_owned()))
            .into_iter()
            .collect();
        self.external_thread_writers(vec![id.to_owned()], &owned)
            .await?
            .remove(id)
            .context("无法确认 Codex 会话写入锁")
    }

    pub(super) async fn external_thread_writers(
        &self,
        ids: Vec<String>,
        owned: &HashMap<String, String>,
    ) -> anyhow::Result<HashMap<String, bool>> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let connection = self.connection_for_op().await?;
        let mut result = HashMap::new();
        // 用户要求列表也显示外部占用；同一批只枚举一次私有服务归属，不能逐行发 RPC。
        let mut unchecked = Vec::new();
        for id in ids {
            if owned.get(&id) == Some(&connection.generation) {
                result.insert(id, false);
            } else {
                unchecked.push(id);
            }
        }
        let Some(home) = connection.codex_home.clone() else {
            result.extend(unchecked.into_iter().map(|id| (id, false)));
            return Ok(result);
        };
        let locks = tokio::task::spawn_blocking(move || {
            unchecked
                .into_iter()
                .map(|id| {
                    let locked = thread_writer_locked(&home, &id);
                    (id, locked)
                })
                .collect::<Vec<_>>()
        })
        .await
        .context("检查 Codex 会话占用失败")?;
        let mut locked = HashSet::new();
        for (id, state) in locks {
            // 无法读取锁的会话保持未知；不能用错误推定它被占用或已释放。
            if let Ok(state) = state {
                if state {
                    locked.insert(id.clone());
                }
                result.insert(id, state);
            }
        }
        if locked.is_empty() || connection.transport != ServiceTransport::PrivateServer {
            return Ok(result);
        }
        // 用户要求重启、升级或重连后，Elves 私有服务保留的会话不能误报为外部占用。
        // loaded 只证明本连接已应用写入配置；缺少记录时须只读核对当前私有服务的真实归属，
        // 不能补写 loaded、resume 会话或查询 Codex App，否则会跳过后续配置加载或抢占外部会话。
        let mut params = json!({"limit":100});
        let mut cursors = HashSet::new();
        loop {
            execution::transport(
                connection.transport.execution_label(),
                "thread/loaded/list",
                false,
            );
            let page = connection
                .request("thread/loaded/list", params.clone(), None)
                .await
                .context("核对 Elves 私有服务会话归属失败")?;
            anyhow::ensure!(
                connection.alive.load(Ordering::Acquire),
                "核对会话归属时 Elves 私有服务连接已断开，请重试"
            );
            let rows = page["data"]
                .as_array()
                .context("Elves 私有服务的已加载会话列表格式无效")?;
            for row in rows {
                let loaded_id = row
                    .as_str()
                    .or_else(|| row["id"].as_str())
                    .or_else(|| row["threadId"].as_str())
                    .filter(|id| !id.is_empty())
                    .context("Elves 私有服务返回了无效的已加载会话 ID")?;
                if locked.remove(loaded_id) {
                    result.insert(loaded_id.to_owned(), false);
                }
            }
            if locked.is_empty() {
                return Ok(result);
            }
            // 只有完整查完仍未找到目标，才能把原生锁判为外部持有；失败或分页异常保留真实错误。
            let cursor = match page.get("nextCursor") {
                None | Some(Value::Null) => return Ok(result),
                Some(Value::String(cursor)) if cursor.is_empty() => return Ok(result),
                Some(Value::String(cursor)) => cursor,
                _ => bail!("Elves 私有服务的已加载会话分页游标无效"),
            };
            anyhow::ensure!(
                cursors.insert(cursor.clone()),
                "Elves 私有服务的已加载会话分页游标重复"
            );
            params["cursor"] = json!(cursor);
        }
    }

    pub async fn invalidate_read(&self, scope: &str) {
        self.reads.invalidate(scope).await;
    }

    pub async fn respond(
        &self,
        generation: &str,
        id: Value,
        result: Value,
        guard: &dyn ServiceDispatchGuard,
    ) -> anyhow::Result<()> {
        let connection = self
            .existing_connection_for_op(generation)
            .await
            .context("审批所属的执行引擎已断开，请刷新会话")?;
        execution::transport(
            connection.transport.execution_label(),
            "approval-response",
            true,
        );
        connection
            .write(json!({"id":id,"result":result}), Some(guard))
            .await
    }

    pub async fn clear_retry_after(&self) {
        *self.retry_after.lock().await = None;
    }

    pub async fn shutdown(&self) {
        let connection = self.connection.lock().await.take();
        // 用户要求断开后能独立恢复；即使旧请求仍持有连接，也须先结束旧引擎，防止两个写入者并存。
        if let Some(connection) = connection {
            connection.alive.store(false, Ordering::Release);
            connection.pending.lock().await.clear();
            if let Some(reader) = connection.reader.lock().await.take() {
                reader.abort();
                let _ = reader.await;
            }
        }
        self.reads.clear().await;
        self.health.lock().await.take();
        *self.retry_after.lock().await = None;
        *self.last_private_server.lock().await = None;
    }

    pub async fn connection_state(&self) -> ConnectionState {
        match self.connection.lock().await.as_ref() {
            None => ConnectionState::NoConnection,
            Some(connection) if connection.alive.load(Ordering::Acquire) => ConnectionState::Alive,
            Some(_) => ConnectionState::Lost,
        }
    }

    pub(super) async fn existing_task_connection(&self) -> Option<Arc<Connection>> {
        self.connection
            .lock()
            .await
            .clone()
            .filter(|c| c.alive.load(Ordering::Acquire))
    }

    /// 若 `thread_id` 是当前存活连接在未物化保护窗内通过 `thread/start` 新建的非临时主会话，返回其连接代次。
    pub(super) async fn newly_started_thread_generation(&self, thread_id: &str) -> Option<String> {
        let connection = self.existing_task_connection().await?;
        let fresh = connection
            .newly_started_threads
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|entry| entry.started_at.elapsed() < NEW_THREAD_METADATA_WINDOW);
        fresh.then(|| connection.generation.clone())
    }

    /// 若 `thread_id` 是当前存活连接在未物化保护窗内通过 `thread/start` 新建、且尚未观察到 `thread/read`
    /// 成功的非临时主会话，返回 `(connection.generation, thread/start 原始响应)` 供空 rollout 时安全回退。
    pub(super) async fn newly_started_thread_snapshot(
        &self,
        thread_id: &str,
    ) -> Option<(String, Value)> {
        let connection = self.existing_task_connection().await?;
        let snapshot = connection
            .newly_started_threads
            .lock()
            .await
            .get(thread_id)
            .filter(|entry| entry.started_at.elapsed() < NEW_THREAD_METADATA_WINDOW)
            .and_then(|entry| entry.initial_response.clone())?;
        Some((connection.generation.clone(), snapshot))
    }

    /// 若 `thread_id` 是当前存活连接在未物化保护窗内通过 `thread/start` 新建、且尚未观察到
    /// `thread/turns/list` 成功的非临时主会话，返回其连接代次。
    pub(super) async fn newly_started_unmaterialized_turns_generation(
        &self,
        thread_id: &str,
    ) -> Option<String> {
        let connection = self.existing_task_connection().await?;
        let unmaterialized = connection
            .newly_started_threads
            .lock()
            .await
            .get(thread_id)
            .is_some_and(|entry| {
                entry.started_at.elapsed() < NEW_THREAD_METADATA_WINDOW && !entry.turns_materialized
            });
        unmaterialized.then(|| connection.generation.clone())
    }

    /// 当前连接上仍在等待引擎响应的请求方法（去重、排序）；没有存活连接时为空。
    pub async fn pending_methods(&self) -> Vec<String> {
        let connection = self.connection.lock().await.clone();
        let Some(connection) = connection.filter(|c| c.alive.load(Ordering::Acquire)) else {
            return Vec::new();
        };
        let mut pending = connection.pending.lock().await;
        pending.retain(|_, request| !request.reply.is_closed());
        let mut methods: Vec<String> = pending
            .values()
            .map(|request| request.method.clone())
            .collect();
        methods.sort();
        methods.dedup();
        methods
    }

    pub async fn handoff_status(&self) -> super::HandoffStatus {
        let connection = self.connection.lock().await;
        match connection.as_ref() {
            Some(connection) if connection.alive.load(Ordering::Acquire) => {
                if connection.transport.supports_handoff() {
                    super::HandoffStatus::PrivateServer
                } else {
                    super::HandoffStatus::Stdio
                }
            }
            Some(_) => super::HandoffStatus::Unknown,
            None => super::HandoffStatus::NoConnection,
        }
    }

    /// 当前（含已断开）连接对应的私有服务；stdio 或从未连接时为空。
    pub async fn private_server(&self) -> Option<crate::codex_server::PrivateServer> {
        self.connection
            .lock()
            .await
            .as_ref()
            .and_then(|connection| connection.server.clone())
    }

    /// 只读获取当前或最近一次连接记录的 `CODEX_HOME`（绝不触发重连或冷启动引擎）。
    pub(super) async fn known_codex_home(&self) -> Option<PathBuf> {
        let from_current = self
            .connection
            .lock()
            .await
            .as_ref()
            .and_then(|connection| connection.codex_home.clone());
        if from_current.is_some() {
            return from_current;
        }
        self.last_codex_home.lock().await.clone()
    }

    /// 阶段 0.6 返工 T2：仅核对当前连接记录与私有服务进程状态，不触发重连或启动进程。
    /// - 存活连接 -> `Connected`；
    /// - 有连接记录且已断开：
    ///   - stdio 兜底（非私有服务）-> `Exited`（它是 Elves 的子进程，随连接一起结束）；
    ///   - 私有服务 -> `codex_server::alive(server)` 为真则 `PrivateServerAlive`，否则 `Exited`；
    /// - 尚无连接记录（Elves 刚重启还没连过，或重连退避期旧连接已被取走）：
    ///   - 若 `last_private_server` 仍存活 -> `PrivateServerAlive`；
    ///   - 若支持私有服务且 `codex_server::running(<本实例 Codex Home>)` 非空 -> `PrivateServerAlive`；
    ///   - 否则 -> `Exited`。
    pub(super) async fn cli_liveness(&self, fallback_codex_home: &Path) -> CliLiveness {
        let disconnected_home = {
            let current = self.connection.lock().await;
            if let Some(connection) = current.as_ref() {
                if connection.alive.load(Ordering::Acquire) {
                    return CliLiveness::Connected;
                }
                if !connection.transport.supports_handoff() {
                    return CliLiveness::Exited;
                }
                if let Some(server) = connection.server.as_ref() {
                    return if crate::codex_server::alive(server) {
                        CliLiveness::PrivateServerAlive
                    } else {
                        CliLiveness::Exited
                    };
                }
                connection.codex_home.clone()
            } else {
                None
            }
        };
        if let Some(server) = self.last_private_server.lock().await.clone()
            && crate::codex_server::alive(&server)
        {
            return CliLiveness::PrivateServerAlive;
        }
        let home = disconnected_home
            .or(self.last_codex_home.lock().await.clone())
            .unwrap_or_else(|| fallback_codex_home.to_path_buf());
        if crate::codex_server::supported() && crate::codex_server::running(&home).is_some() {
            CliLiveness::PrivateServerAlive
        } else {
            CliLiveness::Exited
        }
    }

    pub async fn check_health(&self) -> anyhow::Result<()> {
        let connection = self.connection_for_op().await?;
        let mut health = self.health.lock().await;
        // 用户要求服务健康不依赖桌面注入；5 秒内复用探测结果，限制每分钟最多 12 次只读 RPC，
        // 单次最多等 3 秒；不 resume 会话或发送消息，也不以普通读取缓存冒充引擎可用。
        if let Some((at, generation, result)) = &*health
            && generation == &connection.generation
            && at.elapsed() < Duration::from_secs(5)
        {
            return result.clone().map_err(anyhow::Error::msg);
        }
        let result = tokio::time::timeout(
            Duration::from_secs(3),
            connection.request("thread/list", json!({"limit":1,"archived":false}), None),
        )
        .await
        .map_err(|_| "远程会话引擎健康检查超时".to_owned())
        .and_then(|result| result.map(|_| ()).map_err(|error| error.to_string()));
        *health = Some((
            Instant::now(),
            connection.generation.clone(),
            result.clone(),
        ));
        result.map_err(anyhow::Error::msg)
    }

    #[cfg(test)]
    pub async fn install_test_process(&self, process: crate::codex_service::RunningService) {
        self.test_only.store(true, Ordering::Release);
        *self.test_process.lock().await = Some(process);
    }
}

impl Connection {
    async fn read(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        if !matches!(method, "thread/read" | "thread/turns/list") {
            return self.request(method, params, None).await;
        }
        let thread_id = params["threadId"].as_str().unwrap_or("");
        let created_at = self
            .new_thread_metadata
            .lock()
            .await
            .get(thread_id)
            .copied()
            .filter(|at| at.elapsed() < NEW_THREAD_METADATA_WINDOW);
        let mut result = self.request(method, params.clone(), None).await;
        if let Some(created_at) = created_at {
            let deadline = (created_at + NEW_THREAD_METADATA_WINDOW)
                .min(Instant::now() + NEW_THREAD_METADATA_RETRY_BUDGET);
            for delay_ms in NEW_THREAD_METADATA_RETRY_DELAYS_MS {
                let Err(failure) = &result else { break };
                let delay = Duration::from_millis(delay_ms);
                if !is_new_thread_read_retryable_failure(method, failure)
                    || Instant::now() + delay >= deadline
                {
                    break;
                }
                // 只重复同一连接的只读请求；创建、发送、恢复和结果未知的写入均不得重放。
                tokio::time::sleep(delay).await;
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let Ok(next) =
                    tokio::time::timeout(remaining, self.request(method, params.clone(), None))
                        .await
                else {
                    break;
                };
                result = next;
            }
        }
        // `thread/read(includeTurns: false)` 仅确认 rollout 头可读，此时 Codex SQLite `state_5.sqlite`
        // 分页元数据行可能尚未提交；须待 `thread/turns/list` 成功确认分页索引就绪（或 30s 窗口自然过期）后再移除保护。
        if method == "thread/turns/list" && result.is_ok() {
            self.new_thread_metadata.lock().await.remove(thread_id);
        }
        result
    }

    async fn write(
        &self,
        frame: Value,
        guard: Option<&dyn ServiceDispatchGuard>,
    ) -> anyhow::Result<()> {
        let _gate = self.write_gate.lock().await;
        if !self.alive.load(Ordering::Acquire) {
            bail!("远程会话引擎已断开");
        }
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        guarded_write(&self.stdin, bytes, guard, TIMEOUT).await
    }

    pub(super) async fn request(
        &self,
        method: &str,
        params: Value,
        guard: Option<&dyn ServiceDispatchGuard>,
    ) -> anyhow::Result<Value> {
        let tracked_read_thread_id = matches!(method, "thread/read" | "thread/turns/list")
            .then(|| {
                params["threadId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = oneshot::channel();
        {
            let mut pending = self.pending.lock().await;
            pending.retain(|_, request| !request.reply.is_closed());
            anyhow::ensure!(pending.len() < 128, "远程会话请求过多，请稍后再试");
            pending.insert(
                id,
                PendingRequest {
                    method: method.to_owned(),
                    reply: sender,
                },
            );
        }
        if let Err(error) = self
            .write(json!({"id":id,"method":method,"params":params}), guard)
            .await
        {
            self.pending.lock().await.remove(&id);
            return Err(error);
        }
        let response = tokio::time::timeout(TIMEOUT, receiver).await;
        self.pending.lock().await.remove(&id);
        let frame = response
            .context("请求已派发，等待执行引擎响应超时")?
            .context("请求已派发，执行引擎连接中断")?;
        if let Some(error) = frame.get("error") {
            let rpc_code = error["code"].as_i64();
            let rejected = matches!(rpc_code, Some(-32600 | -32601 | -32602));
            let http_status = if rejected { 409 } else { 503 };
            let raw_msg = error["message"].as_str().unwrap_or("未知错误");
            let error_kind = elves_protocol_types::classify_codex_rpc_error(
                rpc_code,
                Some(http_status),
                raw_msg,
            );
            // 引擎内部错误可能出现在写入之后，不能当作“尚未发送”而允许重放。
            let failure = anyhow::Error::from(
                super::super::ApiError::new(http_status, format!("Codex 操作失败：{raw_msg}"))
                    .with_error_kind(error_kind)
                    .with_outcome_unknown(guard.is_some() && !rejected),
            );
            // 仅 -32601 允许兼容旧引擎；权限、参数、内部错误或超时不能伪装成不支持置顶。
            return Err(if rpc_code == Some(-32601) {
                failure.context(UnsupportedMethod)
            } else {
                failure
            });
        }
        let result = frame.get("result").cloned().unwrap_or(Value::Null);
        if matches!(method, "thread/start" | "thread/fork")
            && result["thread"]["ephemeral"] != true
            && let Some(id) = result["thread"]["id"].as_str().filter(|id| !id.is_empty())
        {
            let now = Instant::now();
            let mut threads = self.new_thread_metadata.lock().await;
            threads.retain(|_, at| at.elapsed() < NEW_THREAD_METADATA_WINDOW);
            threads.insert(id.to_owned(), now);
            drop(threads);
            if method == "thread/start" {
                let mut started = self.newly_started_threads.lock().await;
                started.retain(|_, entry| entry.started_at.elapsed() < NEW_THREAD_METADATA_WINDOW);
                started.insert(
                    id.to_owned(),
                    NewlyStartedThread {
                        started_at: now,
                        initial_response: Some(result.clone()),
                        turns_materialized: false,
                    },
                );
            }
        } else if let Some(read_tid) = tracked_read_thread_id {
            let mut started = self.newly_started_threads.lock().await;
            if let Some(entry) = started.get_mut(&read_tid) {
                if method == "thread/read" {
                    entry.initial_response = None;
                } else if method == "thread/turns/list" {
                    entry.initial_response = None;
                    entry.turns_materialized = true;
                }
            }
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codex::HandoffStatus;
    use crate::codex_service::{RunningService, ServiceTransport};

    const TEST_ENGINE_SCRIPT: &str = r#"
const readline = require('readline');
const input = readline.createInterface({input: process.stdin});
let loadedPages = {'': {data: [], nextCursor: null}};
let listTurnsFailuresRemaining = 0;
const reads = [];
input.on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  switch (request.method) {
    case 'initialize': result = {userAgent: 'test-engine'}; break;
    case 'test/loadedPages': loadedPages = request.params; result = {}; break;
    case 'test/listTurnsFailures': listTurnsFailuresRemaining = Number(request.params.count || 0); result = {}; break;
    case 'test/reads': result = reads; break;
    case 'thread/start': result = {thread: {id: request.params.testThreadId || 'new-thread-1', ephemeral: Boolean(request.params.ephemeral)}}; break;
    case 'thread/read': reads.push(request); result = {thread: {id: request.params.threadId, ephemeral: false}}; break;
    case 'thread/turns/list': {
      reads.push(request);
      if (listTurnsFailuresRemaining > 0) {
        listTurnsFailuresRemaining -= 1;
        process.stdout.write(JSON.stringify({id: request.id,
          error: {code: -32601, message: 'list_turns is not supported yet'}}) + '\n');
        return;
      }
      result = {data: [{id: 'turn-1', status: 'inProgress', items: []}], nextCursor: null};
      break;
    }
    case 'thread/loaded/list': {
      reads.push(request);
      const page = loadedPages[request.params.cursor || ''];
      if (!page || page.error) {
        process.stdout.write(JSON.stringify({id: request.id,
          error: page?.error || {code: -32602, message: 'unknown cursor'}}) + '\n');
        return;
      }
      result = page;
      break;
    }
    default:
      process.stdout.write(JSON.stringify({id: request.id,
        error: {code: -32601, message: 'unexpected write or read: ' + request.method}}) + '\n');
      return;
  }
  process.stdout.write(JSON.stringify({id: request.id, result}) + '\n');
});
"#;

    async fn runtime_with_transport(transport: ServiceTransport) -> Runtime {
        runtime_with_home(transport, None).await
    }

    async fn runtime_with_home(
        transport: ServiceTransport,
        codex_home: Option<PathBuf>,
    ) -> Runtime {
        let (events, _receiver) = mpsc::channel(8);
        let runtime = Runtime::new(events, Arc::new(execution::Audit::default()));
        let mut command = crate::process::hidden_tokio_command("node");
        command
            .args(["-e", TEST_ENGINE_SCRIPT])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        let mut process = RunningService::for_test_with_transport(
            command.spawn().expect("启动隔离测试引擎失败"),
            transport,
        )
        .expect("构造隔离测试服务失败");
        process.codex_home = codex_home;
        runtime.install_test_process(process).await;
        runtime.connection().await.expect("隔离测试引擎初始化失败");
        runtime
    }

    fn hold_writer(home: &Path, id: &str) -> std::fs::File {
        let locks = home.join("thread-writer-locks");
        std::fs::create_dir_all(&locks).unwrap();
        let owner = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(locks.join(format!("{id}.lock")))
            .unwrap();
        owner.lock().unwrap();
        owner
    }

    #[tokio::test]
    async fn private_writer_survives_missing_or_old_connection_ownership() {
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let _owner = hold_writer(directory.path(), &id);
        let runtime = runtime_with_home(
            ServiceTransport::PrivateServer,
            Some(directory.path().to_owned()),
        )
        .await;
        runtime
            .request(
                "test/loadedPages",
                json!({"":{"data":[id],"nextCursor":null}}),
                None,
            )
            .await
            .unwrap();
        for ownership in [None, Some("previous-connection")] {
            assert!(
                !runtime
                    .external_thread_writer(&id, ownership)
                    .await
                    .unwrap(),
                "重启或重连后，私有服务仍持有的会话不能变成外部占用"
            );
        }
        // 已加载列表包含空闲和执行中会话；核对归属无需恢复会话或提前套用写入配置。
        let reads = runtime
            .request("test/reads", json!({}), None)
            .await
            .unwrap();
        assert_eq!(reads.as_array().unwrap().len(), 2);
        assert!(thread_writer_locked(directory.path(), &id).unwrap());
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn private_writer_checks_all_pages_and_rechecks_released_ownership() {
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let owner = hold_writer(directory.path(), &id);
        let runtime = runtime_with_home(
            ServiceTransport::PrivateServer,
            Some(directory.path().to_owned()),
        )
        .await;
        let first_page: Vec<_> = (0..100).map(|_| uuid::Uuid::new_v4().to_string()).collect();
        runtime
            .request(
                "test/loadedPages",
                json!({
                    "":{"data":first_page,"nextCursor":"page-2"},
                    "page-2":{"data":[{"threadId":id}],"nextCursor":null}
                }),
                None,
            )
            .await
            .unwrap();
        assert!(!runtime.external_thread_writer(&id, None).await.unwrap());
        let reads = runtime
            .request("test/reads", json!({}), None)
            .await
            .unwrap();
        assert_eq!(reads.as_array().unwrap().len(), 2);
        assert_eq!(reads[1]["params"]["cursor"], "page-2");

        // 原生服务已卸载而锁转交给别的应用时，不得沿用上一次归属结果放行。
        runtime
            .request(
                "test/loadedPages",
                json!({"":{"data":[],"nextCursor":null}}),
                None,
            )
            .await
            .unwrap();
        assert!(runtime.external_thread_writer(&id, None).await.unwrap());
        owner.unlock().unwrap();
        assert!(!runtime.external_thread_writer(&id, None).await.unwrap());
        let reads = runtime
            .request("test/reads", json!({}), None)
            .await
            .unwrap();
        assert_eq!(reads.as_array().unwrap().len(), 3, "无锁时无需查询原生归属");
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn private_writer_rejects_incomplete_or_failed_ownership_checks() {
        let directory = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let _owner = hold_writer(directory.path(), &id);
        let runtime = runtime_with_home(
            ServiceTransport::PrivateServer,
            Some(directory.path().to_owned()),
        )
        .await;
        for pages in [
            json!({"":{"error":{"code":-32000,"message":"native inspection failed"}}}),
            json!({"":{"data":null,"nextCursor":null}}),
            json!({"":{"data":[{}],"nextCursor":null}}),
            json!({"":{"data":[],"nextCursor":42}}),
            json!({"":{"data":[],"nextCursor":"loop"},"loop":{"data":[],"nextCursor":"loop"}}),
        ] {
            runtime
                .request("test/loadedPages", pages.clone(), None)
                .await
                .unwrap();
            assert!(
                runtime.external_thread_writer(&id, None).await.is_err(),
                "归属查询不完整时不能假定锁属于外部或本服务：{pages}"
            );
        }
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn sidebar_writers_batch_ownership_and_recheck_released_locks() {
        let directory = tempfile::tempdir().unwrap();
        let mine = uuid::Uuid::new_v4().to_string();
        let external = uuid::Uuid::new_v4().to_string();
        let free = uuid::Uuid::new_v4().to_string();
        let _mine = hold_writer(directory.path(), &mine);
        let held = hold_writer(directory.path(), &external);
        let runtime = runtime_with_home(
            ServiceTransport::PrivateServer,
            Some(directory.path().to_owned()),
        )
        .await;
        runtime
            .request(
                "test/loadedPages",
                json!({"":{"data":[mine],"nextCursor":null}}),
                None,
            )
            .await
            .unwrap();
        let ids = vec![mine.clone(), external.clone(), free.clone()];
        let states = runtime
            .external_thread_writers(ids.clone(), &HashMap::new())
            .await
            .unwrap();
        assert_eq!(states[&mine], false);
        assert_eq!(states[&external], true);
        assert_eq!(states[&free], false);
        let reads = runtime
            .request("test/reads", json!({}), None)
            .await
            .unwrap();
        assert_eq!(
            reads.as_array().unwrap().len(),
            1,
            "同一批只读取一次归属列表"
        );
        held.unlock().unwrap();
        let states = runtime
            .external_thread_writers(ids, &HashMap::new())
            .await
            .unwrap();
        assert_eq!(states[&external], false, "释放后重新检查，不缓存占用状态");
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn handoff_status_distinguishes_stdio_and_private_server() {
        let (events, _receiver) = mpsc::channel(8);
        let empty = Runtime::new(events, Arc::new(execution::Audit::default()));
        assert_eq!(empty.handoff_status().await, HandoffStatus::NoConnection);

        let stdio = runtime_with_transport(ServiceTransport::Stdio).await;
        assert_eq!(stdio.handoff_status().await, HandoffStatus::Stdio);
        assert!(!stdio.handoff_status().await.preserves_execution());
        stdio.shutdown().await;

        let private = runtime_with_transport(ServiceTransport::PrivateServer).await;
        assert_eq!(private.handoff_status().await, HandoffStatus::PrivateServer);
        assert!(private.handoff_status().await.preserves_execution());
        private.shutdown().await;
    }

    #[test]
    fn empty_rollout_metadata_failure_classifier_matches_exact_503_shape() {
        let positive = anyhow::Error::new(crate::ApiError::new(
            503,
            "Failed to read session metadata: rollout at /tmp/codex/rollout-1.jsonl is empty  \n",
        ));
        assert!(is_empty_rollout_metadata_failure(&positive));

        // outcome_unknown=true 不得视为可安全重试的空 rollout 503。
        let mut unknown_503 = crate::ApiError::new(
            503,
            "Failed to read session metadata: rollout at /tmp/r.jsonl is empty",
        );
        unknown_503.outcome_unknown = true;
        assert!(!is_empty_rollout_metadata_failure(&anyhow::Error::new(
            unknown_503
        )));

        // 非 503、缺少关键词或非 ApiError 均返回 false。
        let wrong_status = anyhow::Error::new(crate::ApiError::new(
            500,
            "Failed to read session metadata: rollout at /tmp/r.jsonl is empty",
        ));
        assert!(!is_empty_rollout_metadata_failure(&wrong_status));

        let wrong_suffix = anyhow::Error::new(crate::ApiError::new(
            503,
            "Failed to read session metadata: rollout at /tmp/r.jsonl is corrupted",
        ));
        assert!(!is_empty_rollout_metadata_failure(&wrong_suffix));

        let missing_rollout = anyhow::Error::new(crate::ApiError::new(
            503,
            "Failed to read session metadata: file is empty",
        ));
        assert!(!is_empty_rollout_metadata_failure(&missing_rollout));

        let plain_err =
            anyhow::anyhow!("Failed to read session metadata: rollout at /tmp/r.jsonl is empty");
        assert!(!is_empty_rollout_metadata_failure(&plain_err));

        let wrapped_list_turns = anyhow::Error::from(
            crate::ApiError::new(409, "Codex 操作失败：list_turns is not supported yet")
                .with_error_kind(elves_protocol_types::ElvesErrorKind::ListTurnsUnsupported),
        )
        .context(UnsupportedMethod);
        assert!(is_new_thread_read_retryable_failure(
            "thread/turns/list",
            &wrapped_list_turns
        ));
        assert!(!is_new_thread_read_retryable_failure(
            "thread/read",
            &wrapped_list_turns
        ));
    }

    #[tokio::test]
    async fn new_thread_turns_list_retries_transient_sqlite_metadata_lag_after_thread_read() {
        let runtime = runtime_with_transport(ServiceTransport::Stdio).await;
        let started = runtime
            .request(
                "thread/start",
                json!({"testThreadId": "created-codex-1", "ephemeral": false}),
                None,
            )
            .await
            .unwrap();
        assert_eq!(started["thread"]["id"], "created-codex-1");

        // 1) 先执行 thread/read(includeTurns: false) 成功，不得提前移除新建保护标记；
        // 2) 随后 thread/turns/list 遇到瞬态 -32601 `list_turns is not supported yet` 自动重试直至成功。
        runtime
            .request("test/listTurnsFailures", json!({"count": 2}), None)
            .await
            .unwrap();
        let identity = runtime
            .read(
                "thread/read",
                json!({"threadId": "created-codex-1", "includeTurns": false}),
            )
            .await
            .unwrap();
        assert_eq!(identity["thread"]["id"], "created-codex-1");

        let turns = runtime
            .read(
                "thread/turns/list",
                json!({"threadId": "created-codex-1", "limit": 3}),
            )
            .await
            .unwrap();
        assert_eq!(turns["data"].as_array().map(Vec::len), Some(1));

        // 非新建（未登记 new_thread_metadata）的旧格式会话遇到 list_turns is not supported yet 须立即原样报错不空等重试。
        runtime
            .request("test/listTurnsFailures", json!({"count": 2}), None)
            .await
            .unwrap();
        let legacy_err = runtime
            .read(
                "thread/turns/list",
                json!({"threadId": "legacy-thread-old", "limit": 3}),
            )
            .await
            .unwrap_err();
        assert_eq!(
            legacy_err
                .downcast_ref::<crate::ApiError>()
                .map(crate::ApiError::status_code),
            Some(409)
        );
        let reads = runtime
            .request("test/reads", json!({}), None)
            .await
            .unwrap();
        let legacy_attempts = reads
            .as_array()
            .unwrap()
            .iter()
            .filter(|row| row["params"]["threadId"] == "legacy-thread-old")
            .count();
        assert_eq!(legacy_attempts, 1, "非本连接新建会话不得重试 list_turns");
        runtime.shutdown().await;
    }
}
