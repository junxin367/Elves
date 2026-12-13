//! 原生转后台回执确认身份，运行终端列表只核对已确认任务的实时状态。
use super::{CodexHarness, background_receipts, error};
use crate::HarnessAuthorization;
use futures_util::stream::{self, StreamExt};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

const UNAVAILABLE: &str = "此 Codex 会话暂无可核对的原生后台任务回执，暂时无法提供任务列表和记录；普通命令仍可在会话正文查看。";
const STOP_UNAVAILABLE: &str = "当前 Codex 单任务停止尚未验证，不会按普通命令的进程标识终止任务。";

impl CodexHarness {
    async fn read_cached_background_records(
        &self,
        home: &Path,
        thread: &str,
        detail: Option<&str>,
    ) -> anyhow::Result<Vec<Value>> {
        let native_thread = thread.to_owned();
        let native_home = home.to_path_buf();
        let source = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let Some(path) = crate::context_usage::rollout_path(&native_home, &native_thread)
            else {
                return Ok(None);
            };
            let path = path.canonicalize()?;
            let root = native_home.canonicalize()?;
            anyhow::ensure!(
                path.starts_with(root.join("sessions"))
                    || path.starts_with(root.join("archived_sessions")),
                "Codex 任务记录路径不属于当前实例"
            );
            let metadata = std::fs::metadata(&path)?;
            anyhow::ensure!(
                metadata.is_file() && metadata.len() <= background_receipts::MAX_BYTES,
                "Codex 原生任务记录不可读取或超过 64 MiB"
            );
            Ok(Some((path, metadata.len(), metadata.modified()?)))
        })
        .await??;
        let Some((path, len, modified)) = source else {
            // 新会话可能尚未落盘，读取失败也不等于永久不支持；让现有查询按失败退避重新核对。
            return Err(error(503, UNAVAILABLE));
        };
        // 多端复用有界共享读取缓存，文件长度/修改时间参与键；不另建旧记录兼容库。
        let scope = format!("{}:{thread}", home.display());
        let key = format!("{}:{len}:{modified:?}:{detail:?}", path.display());
        let native_thread = thread.to_owned();
        let native_detail = detail.map(str::to_owned);
        let parsed = self
            .background_reads
            .read(&scope, key, Duration::from_secs(60), async move {
                tokio::task::spawn_blocking(move || {
                    let mut bytes = Vec::new();
                    std::fs::File::open(path)?
                        .take(background_receipts::MAX_BYTES + 1)
                        .read_to_end(&mut bytes)?;
                    let text = std::str::from_utf8(&bytes)?;
                    Ok(json!(background_receipts::parse(
                        text,
                        &native_thread,
                        native_detail.as_deref()
                    )?))
                })
                .await?
            })
            .await?;
        Ok(parsed.as_array().cloned().unwrap_or_default())
    }

    /// 侧栏、详情与关联列表轻量核对 Codex 运行中原生后台终端：
    /// 仅对已加载到当前活跃连接且具备明确 `connection.codex_home` 的非临时会话查询（绝不冷启动或重连引擎），
    /// 并发度限制为 4 以避免持久侧边被串行超时饿死；终端为空时零磁盘读取直接返回 `[]`，
    /// 非空时使用同一 `connection.codex_home` 的缓存 rollout 严格核对原生转后台回执，不把普通前台命令误标为后台任务。
    pub(super) async fn sidebar_background_tasks(
        &self,
        thread_ids: &[String],
        owned: &HashMap<String, String>,
    ) -> HashMap<String, Vec<Value>> {
        let Some(connection) = self.runtime.existing_task_connection().await else {
            return HashMap::new();
        };
        let Some(home) = connection.codex_home.clone() else {
            return HashMap::new();
        };
        let generation = connection.generation.clone();
        let mut seen = HashSet::new();
        let mut candidates = Vec::new();
        for id in thread_ids {
            if !seen.insert(id.as_str()) {
                continue;
            }
            if owned.get(id).map(String::as_str) != Some(generation.as_str())
                || self.known_side(id).await
            {
                continue;
            }
            candidates.push(id.clone());
        }
        if candidates.is_empty() {
            return HashMap::new();
        }
        let deadline = Instant::now() + Duration::from_secs(2);
        let generation_ref = generation.as_str();
        let home_ref = home.as_path();
        let fetched: Vec<(String, Vec<Value>)> = stream::iter(candidates)
            .map(|id| async move {
                let remaining = deadline.checked_duration_since(Instant::now())?;
                let per_thread_budget = remaining.min(Duration::from_millis(800));
                let terminals = tokio::time::timeout(
                    per_thread_budget,
                    self.background_terminals(&id, Some(generation_ref)),
                )
                .await
                .ok()?
                .ok()??;
                if terminals.is_empty() {
                    return Some((id, Vec::new()));
                }
                let remaining = deadline.checked_duration_since(Instant::now())?;
                let mut records = tokio::time::timeout(
                    remaining.min(Duration::from_millis(800)),
                    self.read_cached_background_records(home_ref, &id, None),
                )
                .await
                .ok()?
                .ok()?;
                background_receipts::confirm_running(
                    &mut records,
                    &terminals,
                    elves_core::now_ms(),
                );
                let running: Vec<Value> = records
                    .into_iter()
                    .map(background_receipts::public)
                    .filter(|item| item["status"] == "running")
                    .collect();
                Some((id, running))
            })
            .buffer_unordered(4)
            .filter_map(|entry| async move { entry })
            .collect()
            .await;
        fetched.into_iter().collect()
    }

    pub(super) async fn read_background_tasks(
        &self,
        action: &str,
        payload: &Value,
    ) -> anyhow::Result<Value> {
        let thread = super::required(payload, "threadId")?;
        if self.known_side(thread).await {
            return Err(error(409, "临时侧边会话不保留后台任务记录"));
        }
        let detail = (action == "backgroundTaskDetail")
            .then(|| payload["taskId"].as_str())
            .flatten();
        let home = self.codex_home_dir().await;
        let generation = self
            .runtime
            .existing_task_connection()
            .await
            .filter(|connection| connection.codex_home.as_ref() == Some(&home))
            .map(|connection| connection.generation.clone());
        let mut records = self
            .read_cached_background_records(&home, thread, detail)
            .await?;
        let mut reason = None;
        if action == "backgroundTasks"
            || detail.is_some_and(|id| {
                records.iter().any(|r| {
                    r["id"] == id && crate::background_tasks::terminal(&r["status"]).is_none()
                })
            })
        {
            match self
                .background_terminals(thread, generation.as_deref())
                .await
            {
                Ok(Some(terminals)) => background_receipts::confirm_running(
                    &mut records,
                    &terminals,
                    elves_core::now_ms(),
                ),
                Ok(None) => {
                    reason =
                        Some("当前会话未连接到所属执行引擎，无法确认后台任务的实时状态".to_owned())
                }
                Err(error) => reason = Some(error.to_string()),
            }
        }
        // 普通命令、旧 taskRecords、句柄消失或轮次结束均不生成后台任务，也不推断成功。
        let records: Vec<_> = records
            .into_iter()
            .map(background_receipts::public)
            .collect();
        let mut result = if action == "backgroundTasks" {
            json!({"ok":true,"threadId":thread,
                "items":if reason.is_some() {Value::Null} else {json!(records.into_iter().filter(|r| r["status"] == "running").collect::<Vec<_>>())},
                "reason":reason})
        } else {
            crate::background_tasks::result(thread, records, detail, reason.as_deref())
        };
        result["supported"] = json!(true);
        Ok(result)
    }

    /// 供主会话空闲退订使用的轻量后台终端存在性检查（limit=1，不拉起新引擎）：
    /// - `Some(true)`：明确存在运行中后台终端，必须阻止退订；
    /// - `Some(false)`：明确无运行中后台终端（或旧引擎不支持此方法且本地 `open_commands` 已核对无未结束命令）；
    /// - `None`：连接失活、超时或查询异常，调用方按 fail-closed 保守跳过。
    pub(super) async fn existing_thread_has_background_terminals(
        &self,
        thread: &str,
        generation: &str,
        request_timeout: Duration,
    ) -> Option<bool> {
        let connection = self.runtime.existing_task_connection().await?;
        if connection.generation != generation {
            return None;
        }
        let reply = tokio::time::timeout(
            request_timeout,
            connection.request(
                "thread/backgroundTerminals/list",
                json!({"threadId": thread, "limit": 1, "cursor": Value::Null}),
                None,
            ),
        )
        .await
        .ok()?;
        match reply {
            Ok(page) => page["data"].as_array().map(|rows| !rows.is_empty()),
            Err(err) => {
                let unsupported = err
                    .downcast_ref::<super::runtime::UnsupportedMethod>()
                    .is_some()
                    || err.chain().any(|cause| {
                        cause
                            .downcast_ref::<super::super::ApiError>()
                            .is_some_and(|api| {
                                api.error_kind()
                                    == elves_protocol_types::ElvesErrorKind::MethodNotSupported
                            })
                    })
                    || elves_protocol_types::classify_codex_rpc_error(
                        None,
                        None,
                        &format!("{err:#}"),
                    ) == elves_protocol_types::ElvesErrorKind::MethodNotSupported;
                unsupported.then_some(false)
            }
        }
    }

    async fn background_terminals(
        &self,
        thread: &str,
        generation: Option<&str>,
    ) -> anyhow::Result<Option<Vec<Value>>> {
        let Some(connection) = self.runtime.existing_task_connection().await else {
            return Ok(None);
        };
        if generation != Some(connection.generation.as_str())
            || self.loaded.lock().await.get(thread) != Some(&connection.generation)
        {
            return Ok(None);
        }
        let mut terminals = Vec::new();
        let mut cursors = HashSet::new();
        let mut cursor = Value::Null;
        loop {
            if cursors.len() >= 100 {
                return Err(error(503, "Codex 后台终端分页过多"));
            }
            let page = connection
                .request(
                    "thread/backgroundTerminals/list",
                    json!({"threadId":thread,"limit":100,"cursor":cursor}),
                    None,
                )
                .await?;
            let rows = page["data"]
                .as_array()
                .ok_or_else(|| error(503, "Codex 后台终端列表格式无效，无法确认任务状态"))?;
            if rows
                .iter()
                .any(|row| !row["itemId"].is_string() || !row["processId"].is_string())
            {
                return Err(error(503, "Codex 后台终端缺少原生身份，无法确认任务状态"));
            }
            terminals.extend(rows.iter().cloned());
            if terminals.len() > 10_000 {
                return Err(error(503, "Codex 后台终端列表过大"));
            }
            match &page["nextCursor"] {
                Value::Null => break,
                Value::String(next) if !next.is_empty() && cursors.insert(next.clone()) => {
                    cursor = json!(next)
                }
                _ => return Err(error(503, "Codex 后台终端分页无效")),
            }
        }
        if !self
            .runtime
            .existing_task_connection()
            .await
            .is_some_and(|now| now.generation == connection.generation)
            || self.loaded.lock().await.get(thread) != Some(&connection.generation)
        {
            return Err(error(409, "Codex 执行连接已变化，请重新读取任务状态"));
        }
        let projection = self.projection.read().await;
        if projection.generation == connection.generation
            && let Some(snapshot) = projection.threads.get(thread)
        {
            for terminal in &mut terminals {
                let mut items = snapshot["turns"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|turn| turn["items"].as_array().into_iter().flatten())
                    .filter(|item| {
                        item["type"] == "commandExecution"
                            && item["id"] == terminal["itemId"]
                            && item["processId"] == terminal["processId"]
                    });
                if let Some(item) = items.next()
                    && items.next().is_none()
                    && item["startedAtMs"].as_u64().is_some()
                {
                    terminal["startedAtMs"] = item["startedAtMs"].clone();
                }
            }
        }
        Ok(Some(terminals))
    }

    pub(super) async fn stop_background_task(
        &self,
        _thread: &str,
        _payload: &Value,
        _auth: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        // 旧页面即使持有先前生成的停止 token，也不能把普通执行中的命令当后台任务终止。
        // Codex 未结束命令的保活、退出和升级保护仍由 observe_open_commands 独立维护。
        Err(error(409, STOP_UNAVAILABLE))
    }

    #[cfg(test)]
    pub(crate) async fn seed_test_background_records(
        &self,
        thread: &str,
        records: Vec<Value>,
    ) -> anyhow::Result<()> {
        let directory = self.store.lock().await.directory.clone();
        let path = directory.join("migrations/test-background-records.json");
        let mut archive: Value = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
            Err(error) => return Err(error.into()),
        };
        archive[thread] = json!(records);
        crate::settings::atomic_write(&path, &serde_json::to_vec(&archive)?)
    }
}
