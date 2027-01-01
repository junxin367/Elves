use std::collections::HashSet;

use elves_protocol_types::{TurnMut, TurnRef};

use super::*;
use crate::wsl_sidecar::{LeaseKind, SidecarError, SidecarKey, WslSidecarManager};

/// 标记被动搭便车命中 `Cold`/`Starting`/`Draining` Sidecar 已被静默跳过（供后台轮询无报错短路）。
#[derive(Debug, Clone)]
pub(super) struct SidecarColdPassiveSkippedError {
    pub distro: String,
}

impl std::fmt::Display for SidecarColdPassiveSkippedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "WSL 发行版 {} Sidecar 非 Ready 态，已跳过被动访问",
            self.distro
        )
    }
}

impl std::error::Error for SidecarColdPassiveSkippedError {}

/// 将 `WslSidecar` 结构化错误映射为与既有 `control_response` 完全一致的 Claude 控制错误。
pub(super) fn map_sidecar_claude_error(err: SidecarError) -> anyhow::Error {
    if let Some(stopped) = err.wsl_stopped_error().cloned() {
        return anyhow::Error::new(stopped);
    }
    match err {
        SidecarError::WslStopped(stopped) => anyhow::Error::new(stopped),
        SidecarError::ShuttingDown { reason } => error(
            503,
            format!("Claude 控制请求失败：Sidecar 正在关闭（{reason}）"),
        ),
        SidecarError::ColdPassiveSkipped { distro } => {
            let msg = format!("WSL 发行版 {distro} Sidecar 空闲冷态，已跳过被动访问");
            anyhow::Error::new(SidecarColdPassiveSkippedError { distro })
                .context(ApiError::new(503, msg))
        }
        SidecarError::SlotColdForInFlight { distro } => error(
            503,
            format!("Claude 控制请求失败：WSL 发行版 {distro} 原 Sidecar 已退出"),
        ),
        SidecarError::PreDispatchDisconnected { reason } => error(
            503,
            format!("Claude 控制请求失败：Sidecar 派发前未连接（{reason}）"),
        ),
        SidecarError::AfterDispatchDisconnected { reason } => dispatched_unknown(ApiError::new(
            503,
            format!("Claude 控制请求已派发，等待回执期间 Sidecar 断开（{reason}）"),
        ))
        .into(),
        SidecarError::Timeout(_) => {
            dispatched_unknown(ApiError::new(503, "Claude 控制请求已派发，回执等待超时")).into()
        }
        SidecarError::StdoutLimitExceeded { .. } => {
            error(503, "Claude 控制请求失败：读取器输出超过大小限制")
        }
        SidecarError::Forbidden { message, .. } => {
            error(403, format!("Claude 控制请求失败：{message}"))
        }
        SidecarError::Conflict { message, .. } => {
            error(409, format!("Claude 控制请求失败：{message}"))
        }
        SidecarError::PayloadTooLarge { message, .. } => {
            error(413, format!("Claude 控制请求失败：{message}"))
        }
        SidecarError::InvalidEncoding { message, .. } => {
            error(422, format!("Claude 控制请求失败：{message}"))
        }
        SidecarError::Remote {
            code,
            message,
            not_sent,
            http_status,
        } => {
            let full_message = format!("Claude 控制请求失败：{message}");
            let status = match code.as_str() {
                "EBUSY" | "ESTEER_RESTRICTED" | "EUNSUPPORTED" | "EDIALOGCHANGED" | "ESTALE"
                | "ESESSION" | "EQUESTIONCHANGED" => 409,
                "EINVAL" | "EIMAGE" => 400,
                "ENOENT" => 404,
                _ => http_status.unwrap_or(503),
            };
            let mut failure = ApiError::new(status, full_message);
            if code == "ESTEER_RESTRICTED" {
                failure = failure.with_error_code("STEER_RESTRICTED");
            }
            if not_sent {
                failure.into()
            } else {
                dispatched_unknown(failure).into()
            }
        }
        SidecarError::Io(io_err) => error(
            503,
            format!("Claude 控制请求失败：Sidecar 通信异常（{io_err}）"),
        ),
    }
}

/// Claude 快通道只读/控制读取器句柄（OPT-046 阶段 2）：
/// - 本机 Windows 实例继续使用进程内 Rust 读取器（`Local`）；
/// - WSL 实例不再启动独立常驻 `claude-shared.py` 子进程，统一转发至单 `(distro, user)` `WslSidecar`。
pub(super) enum NativeFastReader {
    Local(Arc<Process>),
    WslSidecar {
        key: SidecarKey,
        cli: String,
        lease: LeaseKind,
        wake_policy: crate::wsl_gateway::WakePolicy,
    },
}

impl NativeFastReader {
    pub(super) async fn control(
        &self,
        request: Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        match self {
            Self::Local(process) => process.control(request, authorization).await,
            Self::WslSidecar {
                key,
                cli,
                lease,
                wake_policy,
            } => {
                if let Some(auth) = authorization {
                    let permit = auth.prepare_dispatch().await?;
                    permit.commit(|| Ok(()))?;
                }
                let started = Instant::now();
                let subtype = request["subtype"].as_str().unwrap_or("").to_owned();
                let response = WslSidecarManager::global()
                    .claude_read_fast(key, cli, request, *lease, *wake_policy, INITIALIZE_TIMEOUT)
                    .await
                    .map_err(map_sidecar_claude_error);
                record_slow_control(started, &subtype, response.is_ok());
                response
            }
        }
    }
}

impl Claude {
    /// 只读查找当前实例已挂载的存活进程内读取器（生产中仅本机实例会写入，单测可用于 mock 注入）。
    pub(super) async fn cached_discovery_process(
        &self,
        config: &WslConfig,
    ) -> Option<Arc<Process>> {
        let key = serde_json::to_string(config).ok()?;
        let state = self.discovery.lock().await.get(&key).cloned()?;
        let guard = state.lock().await;
        if guard.config.as_ref() == Some(config) {
            guard
                .process
                .as_ref()
                .filter(|p| p.channel.live.load(Ordering::Acquire))
                .cloned()
        } else {
            None
        }
    }

    async fn reuse_or_spawn_local_reader(
        self: &Arc<Self>,
        config: &WslConfig,
        slot_config: &mut Option<WslConfig>,
        slot_process: &mut Option<Arc<Process>>,
        reset_checked: Option<&mut Option<Instant>>,
    ) -> anyhow::Result<Arc<Process>> {
        if slot_config.as_ref() != Some(config) {
            *slot_config = Some(config.clone());
            *slot_process = None;
            if let Some(checked) = reset_checked {
                *checked = None;
            }
        }
        if let Some(process) = slot_process
            .as_ref()
            .filter(|process| process.channel.live.load(Ordering::Acquire))
            .cloned()
        {
            return Ok(process);
        }
        let process = self.spawn_local_native_reader_process(config).await?;
        *slot_process = Some(process.clone());
        Ok(process)
    }

    /// 本机 Windows 进程内发现读取器（WSL 实例已统一收编至 `WslSidecar::claude_discover`）。
    async fn native_local_discovery_reader(
        self: &Arc<Self>,
        config: &WslConfig,
    ) -> anyhow::Result<Arc<Process>> {
        let state = self.discovery_state(config).await?;
        let mut state = state.lock().await;
        let DiscoveryState {
            config: slot_cfg,
            process: slot_proc,
            checked,
        } = &mut *state;
        self.reuse_or_spawn_local_reader(config, slot_cfg, slot_proc, Some(checked))
            .await
    }

    /// 快通道读取器（默认 `ActiveForeground` + `RequireRunning`）：专用于单会话 `read_history`、`holders`、
    /// `release_holders`、子代理与指标回填；WSL 实例经单 `(distro, user)` `WslSidecar` 多路复用。
    pub(super) async fn native_fast_reader(
        self: &Arc<Self>,
        config: &WslConfig,
    ) -> anyhow::Result<NativeFastReader> {
        self.native_fast_reader_with_options(
            config,
            LeaseKind::ActiveForeground,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
    }

    /// 带显式 `WakePolicy` 的快通道读取器：主动新建/目录信任确认传 `AllowWake(UserSendOrCreate)`，
    /// 被动历史扫描与后台刷新传 `RequireRunning`。
    pub(super) async fn native_fast_reader_with_policy(
        self: &Arc<Self>,
        config: &WslConfig,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<NativeFastReader> {
        self.native_fast_reader_with_options(config, LeaseKind::ActiveForeground, wake_policy)
            .await
    }

    /// 带显式 `LeaseKind` 与 `WakePolicy` 的快通道读取器入口。
    pub(super) async fn native_fast_reader_with_options(
        self: &Arc<Self>,
        config: &WslConfig,
        lease: LeaseKind,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<NativeFastReader> {
        crate::instances::validate_instance_env_config(config)?;
        {
            let _gate = self
                .lifecycle_gate
                .try_read()
                .map_err(|_| error(503, "Claude 服务正在关闭，请稍后重试"))?;
            if !self.accepting() {
                return Err(error(503, "Claude 服务正在关闭，请稍后重试"));
            }
        }
        if let Some(process) = self.cached_discovery_process(config).await {
            return Ok(NativeFastReader::Local(process));
        }
        if config.is_local() {
            let state = self.fast_reader_state(config).await?;
            let mut state = state.lock().await;
            let FastReaderState {
                config: slot_cfg,
                process: slot_proc,
            } = &mut *state;
            let process = self
                .reuse_or_spawn_local_reader(config, slot_cfg, slot_proc, None)
                .await?;
            return Ok(NativeFastReader::Local(process));
        }
        // WSL 实例：零独立子进程；RequireRunning 停机前置拦截，绝不唤醒停机 WSL。
        if matches!(wake_policy, crate::wsl_gateway::WakePolicy::RequireRunning) {
            self.check_wsl_wake(config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .map_err(anyhow::Error::new)?;
        }
        Ok(NativeFastReader::WslSidecar {
            key: SidecarKey::new(&config.distribution, &config.user),
            cli: config.executable.clone(),
            lease,
            wake_policy,
        })
    }

    pub async fn discover(self: &Arc<Self>, sidebar: &Value) -> anyhow::Result<()> {
        let config = self.config()?;
        self.discover_in(&config, sidebar).await
    }

    pub async fn discover_in(
        self: &Arc<Self>,
        config: &WslConfig,
        sidebar: &Value,
    ) -> anyhow::Result<()> {
        let _ = self.discover_in_checked(config, sidebar).await?;
        Ok(())
    }

    /// 执行原生 Claude 发现并返回是否实际完成了扫描（`Ok(false)` 表示命中 10 秒冷却跳过，
    /// 供后台调度器区分真实恢复与冷却跳过，避免 3~10 秒内误擦前序发现报错）。
    pub(crate) async fn discover_in_checked(
        self: &Arc<Self>,
        config: &WslConfig,
        sidebar: &Value,
    ) -> anyhow::Result<bool> {
        let lock = crate::keyed_locks::keyed_lock(
            &self.locks,
            &format!("native-discovery:{}", config.instance_id()),
        )
        .await;
        let guard = lock.lock_owned().await;
        let discovery_state = self.discovery_state(config).await?;
        {
            let state = discovery_state.lock().await;
            if state.config.as_ref() == Some(config)
                && state
                    .checked
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(10))
            {
                return Ok(false);
            }
        }
        // 用户要求（2026-12-09）：已停止的 WSL 发行版不可能产生新的原生 Claude 会话，
        // 侧栏被动发现前必须先检查共享运行态缓存；未运行时静默跳过并推进冷却，绝不冷启 WSL 或拉起常驻读取器。
        if !config.is_local() && !self.is_wsl_running(config).await {
            let mut state = discovery_state.lock().await;
            if state.config.as_ref() != Some(config) {
                state.process = None;
                state.config = Some(config.clone());
            }
            state.checked = Some(Instant::now());
            return Ok(true);
        }
        // 将 10s 冷却写入、WSL 发现读取器启动、discover 扫描、水位推进（register_native_sessions）与已打开会话补读
        // 统一放入持有发现串行锁的不可取消任务：既避免 rpcCancel 提前毒化 10s 冷却并腰斩冷启读取器，
        // 也防止水位推进后被取消截断导致已打开会话永久跳过补读。
        let service = self.clone();
        let config_owned = config.clone();
        let sidebar_owned = sidebar.clone();
        tokio::spawn(async move {
            let _guard = guard;
            {
                let mut state = discovery_state.lock().await;
                if state.config.as_ref() != Some(&config_owned) {
                    state.process = None;
                    state.config = Some(config_owned.clone());
                }
                // 用户要求普通列表高频刷新不能反复扫描：同一显式 WSL 最多十秒发现一次，失败也按相同间隔退避。
                state.checked = Some(Instant::now());
            }
            let result = if config_owned.is_local() {
                let process = service.native_local_discovery_reader(&config_owned).await?;
                process.control(json!({"subtype":"discover"}), None).await?
            } else if let Some(process) = service.cached_discovery_process(&config_owned).await {
                process.control(json!({"subtype":"discover"}), None).await?
            } else {
                // 用户要求发现只读：经 WslSidecar 只做文件读取扫描，不执行 Claude、探测模型、恢复任务或复制网页登记文件。
                // OPT-046（2-b2）：WSL 周期发现统一经 `WslSidecar` 执行，使用 PassivePiggyback + RequireRunning：
                // Sidecar 空闲处于 Cold 态或 WSL 停机时静默跳过，推进 10s 冷却、绝不冷启 Sidecar 或刷新空闲时钟。
                let key = SidecarKey::new(&config_owned.distribution, &config_owned.user);
                match WslSidecarManager::global()
                    .claude_discover(
                        &key,
                        &config_owned.executable,
                        json!({"subtype": "discover"}),
                        LeaseKind::PassivePiggyback,
                        crate::wsl_gateway::WakePolicy::RequireRunning,
                        INITIALIZE_TIMEOUT,
                    )
                    .await
                {
                    Ok(value) => value,
                    Err(SidecarError::ColdPassiveSkipped { .. })
                    | Err(SidecarError::WslStopped(_)) => {
                        return Ok(true);
                    }
                    Err(err) => return Err(map_sidecar_claude_error(err)),
                }
            };
            let rows = result["sessions"]
                .as_array()
                .context("Claude 原生发现返回格式无效")?;
            // 并发首次打开中的发现会话虽尚未写回 turns，但其会话锁已处于占用态：
            // 将其一并纳入 opened，待首开旧读释放锁后按 bypass_recent_dedup=true 补读 >= T2，防漏同步。
            let busy_ids: std::collections::HashSet<String> = {
                let locks = service.locks.lock().await;
                locks
                    .iter()
                    .filter_map(|(k, m)| m.try_lock().is_err().then(|| k.clone()))
                    .collect()
            };
            // 用户要求首次网页发送前也同步 CLI 后续内容；只在原生正文时间/状态变化时补读已打开会话，避免轮询重发旧快照。
            let mut opened: Vec<_> = service
                .saved
                .read_snapshot()
                .values()
                .filter(|c| {
                    c.config.instance_id() == config_owned.instance_id()
                        && c.discovered
                        && !c.deleted
                        && (store::conversation_has_any_content(
                            &c.turns,
                            &service.directory,
                            &c.id,
                            &service.session_store,
                        ) || busy_ids.contains(&c.id))
                        && rows.iter().any(|row| {
                            row["nativeId"] == c.native_id
                                && (row["updatedAt"].as_u64().unwrap_or(0) > c.updated_at
                                    || row["nativeStatus"] != c.native_status)
                        })
                })
                .map(|c| c.id.clone())
                .collect();
            service
                .register_native_sessions(&config_owned, rows, &sidebar_owned)
                .await?;
            opened.extend(
                service
                    .saved
                    .read_snapshot()
                    .values()
                    .filter(|c| {
                        c.config.instance_id() == config_owned.instance_id()
                            && c.discovered
                            && !c.deleted
                            && c.native_title.is_empty()
                            && !store::conversation_has_any_content(
                                &c.turns,
                                &service.directory,
                                &c.id,
                                &service.session_store,
                            )
                    })
                    .map(|c| c.id.clone()),
            );
            for id in opened {
                // 发现结果已确认磁盘时间/状态变化并推进了水位：持会话锁后强制绕过 1500ms 读去重缓存，
                // 彻底消除锁外 remove 与并发旧读回写 discovered_synced_at 之间的 TOCTOU。
                let _ = service.sync_discovered_inner(&id, None, true, true).await;
            }
            Ok::<bool, anyhow::Error>(true)
        })
        .await
        .context("Claude 原生发现提交任务异常")?
    }

    pub(super) async fn register_native_sessions(
        &self,
        config: &WslConfig,
        rows: &[Value],
        sidebar: &Value,
    ) -> anyhow::Result<()> {
        let connected: std::collections::HashSet<_> = self
            .processes
            .lock()
            .await
            .iter()
            .filter(|(_, process)| process.channel.live.load(Ordering::Acquire))
            .map(|(id, _)| id.clone())
            .collect();
        // 发现结果可由原生会话列表重建，所以只改内存并合并落盘；同一显式 WSL 每十秒才发现一次，
        // 未变化的会话不记入改动，避免每次发现都重写存档。确有变化时统一 `touch`。
        let mut saved = self.saved.lock().await;
        let mut changed = false;
        let mut inserted = false;
        for row in rows {
            let Some(native) = row["nativeId"]
                .as_str()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            else {
                continue;
            };
            let Some(linux_cwd) = row["cwd"].as_str().filter(|cwd| {
                if config.is_local() {
                    !cwd.is_empty() && !cwd.contains('\0') && Path::new(cwd).is_absolute()
                } else {
                    cwd.starts_with('/')
                }
            }) else {
                continue;
            };
            if self.deletions.deleted(&config.instance_id(), native) {
                continue;
            }
            let (project_id, cwd) = native_project(sidebar, config, linux_cwd);
            let title = row["title"]
                .as_str()
                .filter(|title| !title.is_empty())
                .unwrap_or("Claude 会话");
            // 发行版+Linux 用户+原生 UUID 是登记键；删除墓碑也参与去重，不能靠再次扫描复活旧会话。
            let existing = saved
                .conversations
                .iter()
                .find(|(_, c)| {
                    c.native_id == native
                        && c.config
                            .distribution
                            .eq_ignore_ascii_case(&config.distribution)
                        && c.config.user == config.user
                })
                .map(|(existing_key, _)| existing_key.clone());
            if let Some(existing_key) = existing {
                let c = saved
                    .conversations
                    .get_mut_silent(&existing_key)
                    .expect("刚在会话表中找到的键");
                if c.deleted {
                    continue;
                }
                // 旧网页明确选择的“无项目”和手动标题必须保留；只有原生自动命名来源随目录补归属。
                if c.discovered
                    && !c.native_title.is_empty()
                    && c.project_id.is_null()
                    && !project_id.is_null()
                {
                    c.project_id = project_id;
                    c.cwd = cwd;
                    changed = true;
                }
                // 用户要求早期 print 登记也读取完整原生历史，保留原 web ID；不接管仍连接或执行中的进程。
                if !c.shared && !c.active() && !connected.contains(&c.id) {
                    c.shared = true;
                    c.resumed = true;
                    c.discovered = true;
                    c.turns.clear();
                    changed = true;
                }
                if c.discovered {
                    let automatic_title = !c.native_title.is_empty();
                    if automatic_title && c.title == c.native_title && c.title != title {
                        c.title = title.into();
                        changed = true;
                    }
                    if automatic_title && c.native_title != title {
                        c.native_title = title.into();
                        changed = true;
                    }
                    let at = row["updatedAt"].as_u64().unwrap_or(0);
                    if at > c.updated_at {
                        c.updated_at = at;
                        c.external_transcript_dirty = true;
                        changed = true;
                    }
                    for (target, key) in [(&mut c.model, "model"), (&mut c.effort, "effort")] {
                        if let Some(value) = row[key].as_str().filter(|value| !value.is_empty())
                            && target.as_str() != value
                        {
                            *target = value.into();
                            changed = true;
                        }
                    }
                    if row["nativeStatus"].is_object() && c.native_status != row["nativeStatus"] {
                        c.native_status = row["nativeStatus"].clone();
                        c.external_transcript_dirty = true;
                        changed = true;
                    }
                } else if !connected.contains(&c.id) {
                    // OPT-046（1-b5）：解耦 discovered，对已钝化的托管历史会话同样感知外部原生 JSONL 更新，
                    // 仅置轻量 external_transcript_dirty 水位，严格保留用户自定义标题与项目归属。
                    let at = row["updatedAt"].as_u64().unwrap_or(0);
                    let status_changed =
                        row["nativeStatus"].is_object() && c.native_status != row["nativeStatus"];
                    if (at > c.updated_at || status_changed) && !c.external_transcript_dirty {
                        c.external_transcript_dirty = true;
                        changed = true;
                    }
                }
                continue;
            }
            let mut c = Conversation::new_empty(
                format!("claude-{}", uuid::Uuid::new_v4()),
                native.into(),
                project_id,
                cwd,
                linux_cwd.into(),
                config.clone(),
                title.into(),
                true,
            );
            c.model = row["model"].as_str().unwrap_or("").into();
            c.effort = row["effort"].as_str().unwrap_or("").into();
            c.created_at = row["createdAt"].as_u64().unwrap_or(0);
            c.updated_at = row["updatedAt"].as_u64().unwrap_or(0);
            c.resumed = true;
            c.native_status = row["nativeStatus"].clone();
            c.discovered = true;
            c.native_title = title.into();
            saved.conversations.insert(c.id.clone(), c);
            changed = true;
            inserted = true;
        }
        if changed {
            saved.conversations.touch();
            drop(saved);
            if inserted {
                // 新会话的网页 ID 是随机生成的，崩溃后重新发现会换一个 ID，已打开的页面和书签会失效，所以立即落盘；
                // 放在独立不可取消任务中执行，避免 /api/read/sidebar 被 rpcCancel 中止时丢失本次落盘与失败重排。
                if let Some(service) = self.weak.upgrade() {
                    let _ = tokio::spawn(async move {
                        service.flush_or_retry_later().await;
                    })
                    .await;
                } else {
                    self.flush_or_retry_later().await;
                }
            } else {
                self.schedule_flush();
            }
        }
        Ok(())
    }

    /// 会话有尚未确认的原生命令（目标、压缩）：读取时需要补读原生记录来核对。
    pub(super) fn has_pending_native_control(c: &Conversation) -> bool {
        c.native_control["commands"]
            .as_array()
            .is_some_and(|commands| {
                commands.iter().any(|command| {
                    matches!(
                        command["state"].as_str(),
                        Some("pending" | "running" | "unknown")
                    )
                })
            })
    }

    pub(super) async fn has_live_process(&self, id: &str) -> bool {
        self.processes
            .lock()
            .await
            .get(id)
            .is_some_and(|p| p.channel.live.load(Ordering::Acquire))
    }

    pub(super) fn is_missing_native_history_error(failure: &anyhow::Error) -> bool {
        failure.downcast_ref::<ApiError>().is_some_and(|failure| {
            failure.status_code() == 503
                && matches!(
                    failure.message.as_str(),
                    "Claude 控制请求失败：指定 WSL 内没有该原生会话的有效历史"
                        | "Claude 控制请求失败：本机 Claude 内没有该原生会话的有效历史"
                )
        })
    }

    /// OPT-046（1-b5）：轻量探测原生 JSONL 文件的 `(mtime_ms, size)`（只做 `stat`，绝不读取文件内容）；
    /// WSL 路径必须先通过 `guard_wsl_unc_path_sync(..., RequireRunning)` 门控，绝不隐式唤醒停机 WSL。
    pub(super) fn probe_native_transcript_meta(&self, c: &Conversation) -> Option<(u64, u64)> {
        if !c.shared || c.deleted || uuid::Uuid::parse_str(&c.native_id).is_err() {
            return None;
        }
        let projects_dir = if c.config.is_local() {
            Claude::local_claude_home().ok()?.join("projects")
        } else {
            if !cfg!(windows) {
                return None;
            }
            let user_home = if c.config.user == "root" {
                "root".to_owned()
            } else {
                format!("home\\{}", c.config.user)
            };
            let unc = PathBuf::from(format!(
                r"\\wsl.localhost\{}\{}\.claude\projects",
                c.config.distribution, user_home
            ));
            if crate::wsl_gateway::guard_wsl_unc_path_sync(
                &unc,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .is_err()
            {
                return None;
            }
            unc
        };
        let files = local::find_session_jsonl(&projects_dir, &c.native_id);
        let mut best: Option<(u64, u64)> = None;
        for path in files {
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX));
            let size = meta.len();
            let candidate = (mtime_ms, size);
            if best.is_none_or(|cur| candidate > cur) {
                best = Some(candidate);
            }
        }
        best
    }

    /// 读取前是否需要补读原生历史（OPT-046 1-b5 解耦 `discovered`）：
    /// 任意无存活连接的已钝化共享会话，当存在 `discovered`、`external_transcript_dirty`、待确认原生命令或
    /// 原生 JSONL `(mtime_ms, size)` 变化时按需只读同步。
    pub(super) async fn needs_discovery_sync(&self, id: &str) -> anyhow::Result<(bool, bool)> {
        let c = self.conversation(id).await?;
        if !c.config.is_local()
            && self
                .check_wsl_wake(&c.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .is_err()
        {
            // Stopped WSL：绝不唤醒、不做 9P stat，直接回报 wsl_stopped = true 走 SQLite 缓存。
            return Ok((false, true));
        }
        if self.has_live_process(id).await {
            return Ok((false, false));
        }
        let transcript_changed = self.probe_native_transcript_meta(&c).is_some_and(|meta| {
            meta != (c.transcript_mtime_ms, c.transcript_size) && (meta.0 > 0 || meta.1 > 0)
        });
        let wanted = c.discovered
            || c.external_transcript_dirty
            || Self::has_pending_native_control(&c)
            || transcript_changed;
        Ok((wanted, false))
    }

    /// OPT-055：异步轻量判断会话是否已有正文内容，绝不调用 `c.turns.is_empty()` 唤醒冷会话 `TurnSlot`。
    async fn conversation_has_any_content_async(&self, c: &Conversation, id: &str) -> bool {
        if let Some(loaded) = c.turns.loaded_arc() {
            return !loaded.is_empty();
        }
        if let Ok(Some(meta)) = self.session_store.get_session_meta(id.to_owned()).await {
            return meta.turn_count > 0;
        }
        store::turns_path(&self.directory, id)
            .is_some_and(|path| std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 2))
    }

    /// 返回 `Ok(true)` 表示目标 WSL 当前处于 `Stopped` 态（已零唤醒短路，调用方直读 SQLite 缓存并附离线提示）。
    pub(super) async fn sync_discovered(
        self: &Arc<Self>,
        id: &str,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<bool> {
        self.sync_discovered_inner(id, authorization, true, false)
            .await
    }

    pub(super) async fn sync_discovered_inner(
        self: &Arc<Self>,
        id: &str,
        authorization: Option<&HarnessAuthorization>,
        clear_unread_on_missing: bool,
        bypass_recent_dedup: bool,
    ) -> anyhow::Result<bool> {
        // 用户要求缩短操作等待：多数读取（会话已由本程序接入，或未发生变化）不需要补读，
        // 不能为了做这个判断而排在可能持续数十秒的发送、停止之后；确实要补读时才取会话锁并重新判断。
        let (needs_sync, wsl_stopped) = self.needs_discovery_sync(id).await?;
        if wsl_stopped {
            return Ok(true);
        }
        if !needs_sync {
            return Ok(false);
        }
        let lock = crate::keyed_locks::keyed_lock(&self.locks, id).await;
        let guard = lock.lock_owned().await;
        let c = self.conversation(id).await?;
        if !c.config.is_local()
            && self
                .check_wsl_wake(&c.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .is_err()
        {
            return Ok(true);
        }
        let pending_control = Self::has_pending_native_control(&c);
        let probed_meta = self.probe_native_transcript_meta(&c);
        let transcript_changed = probed_meta.is_some_and(|meta| {
            meta != (c.transcript_mtime_ms, c.transcript_size) && (meta.0 > 0 || meta.1 > 0)
        });
        if (!c.discovered
            && !c.external_transcript_dirty
            && !pending_control
            && !transcript_changed)
            || self.has_live_process(id).await
        {
            return Ok(false);
        }
        // 切换会话时前端并发请求 /api/read/thread 与 /api/read/history，两者会在 self.lock(id) 上先后进入此处；
        // 1500ms 内刚成功同步且无待确认原生控制指令/外部文件变化时直接复用最新快照，避免对同一大 JSONL 连做两次全量传输与投影。
        let has_existing_content = self.conversation_has_any_content_async(&c, id).await;
        if !bypass_recent_dedup
            && !pending_control
            && !c.external_transcript_dirty
            && !transcript_changed
            && has_existing_content
            && self
                .discovered_synced_at
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(id)
                .is_some_and(|at| at.elapsed() < Duration::from_millis(1500))
        {
            return Ok(false);
        }
        // 已通过去重判定准备重新同步（含 bypass_recent_dedup=true）：先在持锁状态下作废旧时间戳，
        // 覆盖 native_fast_reader / read_history / apply_shared_snapshot 失败或取消的全部路径。
        self.discovered_synced_at
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let process = self.native_fast_reader(&c.config).await?;
        let mut pending = c.queued_messages.clone();
        pending.extend(c.remote_queue.native_intents());
        let result = process
            .control(
                json!({"subtype":"read_history","native_id":c.native_id,
            "clients":c.native_clients,"pending":pending,"model":c.model,"native_control":c.native_control}),
                None,
            )
            .await;
        let frame = match result {
            Ok(frame) => frame,
            Err(failure) => {
                self.discovered_synced_at
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(id);
                // 后台命名等只读调用传入 clear_unread_on_missing = false，避免绕过权限校验静默清除未读。
                if clear_unread_on_missing {
                    self.clear_missing_history_unread(&c, &failure, authorization)
                        .await?;
                }
                return Err(failure);
            }
        };
        // 初次导入的旧历史不置未读；之后真正新增正文仍沿用已有判断。稳定代次使重启/重复读取不会回弹未读。
        // 拿到原生快照后的整段提交（内存投影、回退落盘、requests 同步、事件广播与同步时间戳）在独立不可取消任务中
        // 连同会话锁一起原子完成，防止 Read-Over-WS 的 rpcCancel 在中途截断导致事件/落盘永久丢失。
        let service = self.clone();
        let id_owned = id.to_owned();
        let generation = format!("native-history-{}", c.native_id);
        let track_unread = has_existing_content;
        tokio::spawn(async move {
            let _guard = guard;
            let applied = service
                .apply_shared_snapshot(&id_owned, &generation, &frame, json!({}), track_unread)
                .await;
            if applied.is_ok() {
                // 刷新轻量水位与文件指纹，避免同一未变 JSONL 重复触发只读同步。
                let _ = service
                    .change_if_changed(|saved| {
                        let Some(cur) = saved.conversations.get_mut_silent(&id_owned) else {
                            return Ok(((), false));
                        };
                        let mut changed = false;
                        if cur.external_transcript_dirty {
                            cur.external_transcript_dirty = false;
                            changed = true;
                        }
                        if let Some((mtime_ms, size)) = probed_meta
                            && (cur.transcript_mtime_ms != mtime_ms || cur.transcript_size != size)
                        {
                            cur.transcript_mtime_ms = mtime_ms;
                            cur.transcript_size = size;
                            changed = true;
                        }
                        if changed {
                            saved.conversations.touch();
                        }
                        Ok(((), changed))
                    })
                    .await;
                let mut synced = service
                    .discovered_synced_at
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if synced.len() >= 256 && !synced.contains_key(&id_owned) {
                    synced.retain(|_, at| at.elapsed() < Duration::from_secs(5));
                    if synced.len() >= 256 {
                        synced.clear();
                    }
                }
                synced.insert(id_owned, Instant::now());
            }
            applied.map(|()| false)
        })
        .await
        .context("Claude 发现会话快照提交任务异常")?
    }

    pub(super) async fn clear_missing_history_unread(
        &self,
        observed: &Conversation,
        failure: &anyhow::Error,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<()> {
        // 用户要求此类无有效原生历史的会话也消除未读；只匹配读取器明确回报的缺失历史错误，超时、断网等错误仍保留未读。
        // 本机文案与 `claude_local/discovery.rs::LocalNativeDiscovery::refresh_native` 强联动。
        if !observed.unread || !Self::is_missing_native_history_error(failure) {
            return Ok(());
        }
        // 本机读取按本机身份确认已读，不受远程只读开关影响；只读或已撤销的远程身份仍不能修改未读。
        if let Some(authorization) = authorization {
            if authorization
                .controller
                .authorization(authorization.device.clone(), Some("markRead"))
                .check()
                .await
                .is_err()
            {
                return Ok(());
            }
        } else if let Some(controller) = self.controller.get().and_then(Weak::upgrade)
            && controller.auth.is_read_only()
        {
            return Ok(());
        }
        // 只读路径可能被 Read-Over-WS 的 rpcCancel 中止；把持锁落盘段连同 remote/sidebarChanged 广播
        // 放到同一独立不可取消任务中原子收尾，保证 ClaudeSavedGuard 完整执行且未读消除事件不丢失。
        if let Some(service) = self.weak.upgrade() {
            let observed_snapshot = observed.clone();
            tokio::spawn(async move {
                let acknowledged = service
                    .change(|saved| {
                        let unchanged = saved
                            .conversations
                            .get(&observed_snapshot.id)
                            .is_some_and(|current| {
                                !current.deleted
                                    && current.unread
                                    && current.native_id == observed_snapshot.native_id
                                    && current.config == observed_snapshot.config
                                    && current.updated_at == observed_snapshot.updated_at
                                    && current.turns == observed_snapshot.turns
                            });
                        // 只确认本次读取所见的内容；较早失败不能消除读取期间新到达回复的未读标记。
                        if !unchanged {
                            return Ok(false);
                        }
                        saved.conversations.get_mut(&observed_snapshot.id).unwrap().unread = false;
                        Ok(true)
                    })
                    .await?;
                if acknowledged {
                    service.publish(json!({"method":"remote/sidebarChanged","params":{"threadId":observed_snapshot.id}}));
                }
                Ok::<(), anyhow::Error>(())
            })
            .await
            .context("Claude 已读同步任务异常")??;
        }
        Ok(())
    }

    pub async fn merge_sidebar(self: &Arc<Self>, sidebar: &mut Value) {
        self.merge_sidebar_with_options(sidebar, true).await;
    }

    pub async fn merge_sidebar_lightweight(self: &Arc<Self>, sidebar: &mut Value) {
        self.merge_sidebar_with_options(sidebar, false).await;
    }

    async fn merge_sidebar_with_options(
        self: &Arc<Self>,
        sidebar: &mut Value,
        include_occupancy: bool,
    ) {
        let ids: Vec<_> = self
            .config()
            .ok()
            .map(|config| config.instance_id())
            .into_iter()
            .collect();
        self.merge_sidebar_instances_with_options(sidebar, Some(&ids), include_occupancy)
            .await;
    }

    /// 供 `clearRecentPriority` 使用的纯内存轻量投影：仅读取命中 `requested` 的已保存会话与挂起请求，
    /// 不触发 WSL/本机原生发现（`discover_in`）或外部进程占用扫描（`external_writers_for_sidebar`），
    /// 因为 `recent_priority::clearable` 仅依赖空闲/已读/异常/等待状态，不读取 `externalWriter`。
    pub async fn priority_clear_rows(
        &self,
        enabled: Option<&[String]>,
        requested: &std::collections::HashSet<&str>,
    ) -> Vec<Value> {
        if !requested.iter().any(|id| Self::owns_id(id)) {
            return Vec::new();
        }
        let rows: Vec<Value> = {
            let conversations = self.saved.read_snapshot();
            conversations
                .values()
                .filter(|c| {
                    requested.contains(c.id.as_str())
                        && crate::session_deletion::is_visible_conversation(
                            &self.deletions,
                            c.deleted,
                            &c.config.instance_id(),
                            &c.native_id,
                            enabled,
                        )
                })
                .map(Conversation::view)
                .collect()
        };
        if rows.is_empty() {
            return rows;
        }
        let waiting = {
            let guard = self.requests.lock().await;
            crate::service_history::collect_waiting_request_method_summaries(
                &guard,
                |id| requested.contains(id),
                |request| &request["method"],
            )
        };
        rows.into_iter()
            .map(|mut row| {
                let row_requests = waiting
                    .get(row["id"].as_str().unwrap_or(""))
                    .cloned()
                    .unwrap_or_default();
                crate::service_history::apply_waiting_requests(&mut row, row_requests);
                row
            })
            .collect()
    }

    pub async fn merge_sidebar_instances(
        self: &Arc<Self>,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
    ) {
        self.merge_sidebar_instances_with_options(sidebar, enabled, true)
            .await;
    }

    /// 供托盘后台未读角标轮询使用的纯内存侧栏投影：跳过 `external_writers_for_sidebar` 跨进程/WSL `/proc` 占用核对。
    pub async fn merge_sidebar_instances_lightweight(
        self: &Arc<Self>,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
    ) {
        self.merge_sidebar_instances_with_options(sidebar, enabled, false)
            .await;
    }

    async fn merge_sidebar_instances_with_options(
        self: &Arc<Self>,
        sidebar: &mut Value,
        enabled: Option<&[String]>,
        include_occupancy: bool,
    ) {
        // 先读取会话快照再紧接读取挂起请求，缩小两者间的状态竞态窗口；只投影请求方法，不把正文带入目录。
        let (rows, instances) = {
            let conversations = self.saved.read_snapshot();
            let mut instances = BTreeMap::<String, (WslConfig, Vec<String>)>::new();
            let rows: Vec<_> = conversations
                .values()
                .filter(|c| {
                    crate::session_deletion::is_visible_conversation(
                        &self.deletions,
                        c.deleted,
                        &c.config.instance_id(),
                        &c.native_id,
                        enabled,
                    )
                })
                .map(|c| {
                    if include_occupancy && c.resumed && uuid::Uuid::parse_str(&c.native_id).is_ok()
                    {
                        instances
                            .entry(c.config.instance_id())
                            .or_insert_with(|| (c.config.clone(), Vec::new()))
                            .1
                            .push(c.native_id.clone());
                    }
                    c.view()
                })
                .collect();
            (rows, instances)
        };
        let waiting = {
            let guard = self.requests.lock().await;
            crate::service_history::collect_waiting_request_method_summaries(
                &guard,
                |_| true,
                |request| &request["method"],
            )
        };
        let mut rows = rows;
        // 用户要求列表无需先打开正文即可显示占用；每实例并发只读核对，不持有会话存储锁等待 WSL。
        // 引入 4 秒进程内短 TTL 缓存（按实例 + ID 列表签名），避免热刷新反复枚举 Windows 全系统进程或高频打 WSL holders。
        // 托盘未读角标等轻量读取（include_occupancy=false）直接跳过外部占用核对。
        let mut ownership = HashMap::new();
        if include_occupancy && !instances.is_empty() {
            const CLAUDE_OCCUPANCY_CACHE_TTL: Duration = Duration::from_secs(4);
            const CLAUDE_OCCUPANCY_STALE_TTL: Duration = Duration::from_secs(120);
            type ClaudeOccupancyCacheMap =
                HashMap<(u64, (String, Vec<String>)), (Instant, HashMap<String, bool>)>;
            static CLAUDE_OCCUPANCY_CACHE: OnceLock<std::sync::Mutex<ClaudeOccupancyCacheMap>> =
                OnceLock::new();
            static CLAUDE_OCCUPANCY_REFRESHING: OnceLock<std::sync::Mutex<HashSet<String>>> =
                OnceLock::new();
            let cache =
                CLAUDE_OCCUPANCY_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
            let probe_epoch_before = self.occupancy_cache_epoch.load(Ordering::Acquire);
            let probe_results = futures_util::future::join_all(instances.into_iter().map(
                |(instance, (config, mut ids))| {
                    let service = self.clone();
                    async move {
                        ids.sort();
                        let cache_key = (probe_epoch_before, (instance.clone(), ids.clone()));
                        if service.controller.get().and_then(Weak::upgrade).is_some() {
                            let (fresh_hit, stale_hit) = {
                                let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
                                if let Some((at, states)) = guard.get(&cache_key) {
                                    let age = at.elapsed();
                                    if age < CLAUDE_OCCUPANCY_CACHE_TTL {
                                        (Some(states.clone()), None)
                                    } else if age < CLAUDE_OCCUPANCY_STALE_TTL {
                                        (None, Some(states.clone()))
                                    } else {
                                        (None, None)
                                    }
                                } else {
                                    (None, None)
                                }
                            };
                            if let Some(hit) = fresh_hit {
                                return (instance, hit);
                            }
                            let prev_states = stale_hit.unwrap_or_default();
                            let refreshing = CLAUDE_OCCUPANCY_REFRESHING
                                .get_or_init(|| std::sync::Mutex::new(HashSet::new()));
                            let should_spawn = refreshing
                                .lock()
                                .unwrap_or_else(|error| error.into_inner())
                                .insert(instance.clone());
                            if should_spawn {
                                let inst_owned = instance.clone();
                                let prev_for_cmp = prev_states.clone();
                                tokio::spawn(async move {
                                    struct ClaudeGuard(
                                        &'static std::sync::Mutex<HashSet<String>>,
                                        String,
                                    );
                                    impl Drop for ClaudeGuard {
                                        fn drop(&mut self) {
                                            self.0
                                                .lock()
                                                .unwrap_or_else(|e| e.into_inner())
                                                .remove(&self.1);
                                        }
                                    }
                                    let _guard = ClaudeGuard(refreshing, inst_owned);
                                    let mut merged = HashMap::new();
                                    let mut all_chunks_ok = true;
                                    for chunk in ids.chunks(4096) {
                                        match service
                                            .external_writers_for_sidebar(&config, chunk)
                                            .await
                                        {
                                            Ok(states) => merged.extend(states),
                                            Err(_) => {
                                                all_chunks_ok = false;
                                            }
                                        }
                                    }
                                    let changed = all_chunks_ok
                                        && merged.iter().any(|(id, held)| {
                                            prev_for_cmp.get(id).copied().unwrap_or(false) != *held
                                        });
                                    let inserted = crate::cache::insert_epoch_ttl_cache(
                                        cache,
                                        all_chunks_ok,
                                        &service.occupancy_cache_epoch,
                                        CLAUDE_OCCUPANCY_STALE_TTL,
                                        32,
                                        cache_key,
                                        merged,
                                    );
                                    if inserted && changed {
                                        service
                                            .publish(json!({ "method": "remote/sidebarChanged" }));
                                    }
                                });
                            }
                            return (instance, prev_states);
                        }
                        let mut merged = HashMap::new();
                        for chunk in ids.chunks(4096) {
                            if let Ok(states) =
                                service.external_writers_for_sidebar(&config, chunk).await
                            {
                                merged.extend(states);
                            }
                        }
                        (instance, merged)
                    }
                },
            ))
            .await;
            for (instance, states) in probe_results {
                ownership.extend(
                    states
                        .into_iter()
                        .map(|(id, held)| ((instance.clone(), id), held)),
                );
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row["updatedAt"].as_u64().unwrap_or(0)));
        for mut row in rows {
            row["externalWriter"] = json!(ownership.get(&(
                row["instanceId"].as_str().unwrap_or("").to_owned(),
                row["nativeId"].as_str().unwrap_or("").to_owned(),
            )));
            let row_requests = waiting
                .get(row["id"].as_str().unwrap_or(""))
                .cloned()
                .unwrap_or_default();
            crate::service_history::apply_waiting_requests(&mut row, row_requests);
            // 用户要求共享 App 添加的项目；历史 Claude 记录中的 App 项目 ID 映射到同一目录的原生 ID。
            if let Some(project) = crate::instances::find_sidebar_project_by_id(
                sidebar,
                &row["projectId"],
                &["id", "desktopProjectId", "serverProjectId"],
            ) {
                row["projectId"] = project["id"].clone();
            }
            if let Some(recent) = sidebar["recent"].as_array_mut() {
                recent.push(row.clone());
            }
            if row["pinned"] == true
                && let Some(pins) = sidebar["pinnedThreads"].as_array_mut()
            {
                pins.push(row.clone());
            }
            if let Some(projects) = sidebar["projects"].as_array_mut()
                && let Some(project) = projects.iter_mut().find(|p| p["id"] == row["projectId"])
                && let Some(threads) = project["threads"].as_array_mut()
            {
                // 用户要求共享 Codex 项目及其原 ID；不根据 WSL 路径生成另一份项目。
                threads.push(row);
            }
        }
    }

    /// 纯内存提取所有未删除 Claude 会话的宿主机工作目录（含 WSL UNC 映射，零外部进程开销），
    /// 供无 Codex 环境下的跨项目只读文件边界核验使用。
    pub(crate) fn registered_conversation_roots(&self) -> Vec<std::path::PathBuf> {
        let conversations = self.saved.read_snapshot();
        crate::preferences::collect_visible_conversation_roots(
            &self.deletions,
            conversations.values().map(|c| {
                crate::preferences::ConversationRootEntry::new(
                    (c.deleted, false, c.config.is_local()),
                    c.config.instance_id(),
                    &c.native_id,
                    &c.config.distribution,
                    &c.linux_cwd,
                    &c.cwd,
                )
            }),
        )
    }

    pub(crate) fn session_wsl_distribution(&self, id: &str) -> Option<String> {
        let lookup = Self::subagent_parent_id(id);
        let key = lookup.as_deref().unwrap_or(id);
        let conversations = self.saved.read_snapshot();
        let c = conversations.get(key)?;
        crate::preferences::wsl_distribution_for_conversation(
            c.deleted,
            c.config.is_local(),
            &c.config.distribution,
        )
    }

    pub async fn naming_context(
        self: &Arc<Self>,
        id: &str,
        initial: bool,
        sync: bool,
    ) -> anyhow::Result<Value> {
        anyhow::ensure!(!Self::is_subagent_id(id), "子智能体会话不参与自动命名");
        let mut c = self.conversation(id).await?;
        // 仅在允许同步且需要最新轮次（刷新模式或首次命名尚无首条文字）时按需只读补读磁盘历史；
        // unknown 核对（sync=false）直接读本地元数据，且绝不在此路径静默清除未读标记。
        if sync
            && (!initial
                || crate::conversation_naming::first_user_message(&c.turns, true).is_none())
        {
            self.sync_discovered_inner(id, None, false, false).await?;
            c = self.conversation(id).await?;
        }
        Ok(
            crate::conversation_naming::assemble_naming_context_from_turns(
                &c.title,
                &c.turns,
                initial,
                None,
                c.native_title.is_empty(),
                |first, first_raw| {
                    let fallback =
                        crate::conversation_naming::compact_title_preview(first.unwrap_or(""), 30);
                    c.native_title.is_empty()
                        && (c.title.is_empty()
                            || c.title == fallback
                            || first_raw.or(first).is_some_and(|raw| {
                                crate::quote_refs::matches_default_title(&c.title, raw, 30)
                            }))
                },
            ),
        )
    }

    #[cfg(test)]
    pub async fn detail(self: &Arc<Self>, id: &str) -> anyhow::Result<Value> {
        self.detail_authorized(id, None).await
    }

    fn project_detail_latest_turn(
        pending_last: Option<&Value>,
        native_last: Option<&Value>,
        live_preview: Option<&super::SharedPreview>,
    ) -> Option<Value> {
        if let Some(pending) = pending_last {
            let mut filtered = pending.clone();
            if let Some(items) = filtered["items"].as_array_mut() {
                items.retain(is_displayed_claude_item);
            }
            Some(filtered)
        } else {
            native_last.map(|turn| {
                let mut filtered = turn.clone();
                if let Some(items) = filtered["items"].as_array_mut() {
                    items.retain(is_displayed_claude_item);
                }
                super::append_unsettled_live_preview_items(&mut filtered, live_preview);
                filtered
            })
        }
    }

    pub async fn detail_authorized(
        self: &Arc<Self>,
        id: &str,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            return self.subagent_detail(id).await;
        }
        let wsl_stopped = self.sync_discovered(id, authorization).await?;
        let c = self.conversation(id).await?;
        // OPT-055：热会话沿用内存计算；冷会话（`loaded_arc()` 为 None）绝不调用 `c.turns.as_arcs()`/`len()`/`last()`
        // 水合 `TurnSlot`，改经 SQLite 只读单页查询获取总轮次数与最新 1 轮构造 `historyFingerprint`。
        let (turns_len, latest_projected) = if let Some(loaded) = c.turns.loaded_arc() {
            let pending_turns = c.remote_queue.pending_steering_turns(&loaded);
            let turns_len = loaded.len() + pending_turns.len();
            let latest = Self::project_detail_latest_turn(
                pending_turns.last(),
                loaded.last().map(Arc::as_ref),
                c.live_preview.as_ref(),
            );
            (turns_len, latest)
        } else {
            let _ = self
                .session_store
                .resolve_fresh_read_source(id, None, || self.export_session_store_snapshot(id))
                .await?;
            let page = self
                .session_store
                .query_history_page(id.to_owned(), None, 1, false)
                .await?;
            let pending_turns: Vec<Value> = c
                .remote_queue
                .pending_steerings
                .iter()
                .filter(|ps| !page.turn_ids.iter().any(|tid| tid == &ps.id))
                .map(super::remote_queue::PendingSteering::to_turn)
                .collect();
            let turns_len = page.turn_ids.len() + pending_turns.len();
            let latest_stored = page
                .turns_desc
                .into_iter()
                .next()
                .map(elves_session_store::StoredTurn::into_internal_turn);
            let latest = Self::project_detail_latest_turn(
                pending_turns.last(),
                latest_stored.as_ref(),
                c.live_preview.as_ref(),
            );
            (turns_len, latest)
        };
        let mut thread = c.view();
        for (key, value) in c.queue_snapshot(&self.epoch).as_object().unwrap() {
            if key != "ok" && key != "threadId" {
                thread[key] = value.clone();
            }
        }
        // 克隆请求列表后立即释放 self.requests 锁，严禁跨越后续 WSL 异步占用检测持锁。
        let req_list: Vec<Value> = {
            let requests = self.requests.lock().await;
            requests
                .get(id)
                .map(|r| r.values().cloned().collect::<Vec<_>>())
                .unwrap_or_default()
        };
        crate::service_history::apply_waiting_requests(&mut thread, req_list);
        thread["requestsKnown"] = json!(true);
        thread["requestsEpoch"] = json!(self.epoch);
        thread["requestsRevision"] = json!(self.request_revision.load(Ordering::Acquire));
        // 按与 displayed_turn() 一致的可见条目谓词过滤（不含瞬态 live_preview）构造历史校验指纹，
        // 避免隐藏控制类 claudeTaskNotification 引发假阴性误重拉。
        thread["historyFingerprint"] = crate::service_history::build_history_fingerprint(
            Some(turns_len),
            latest_projected.as_ref(),
            false,
        );
        // 用户要求参考 Codex：会话被别的应用持有时输入区原位提示“已在另一个应用中打开”，并只读保护所有输入入口；
        // 草稿和排队消息不清理。核对失败（例如 WSL 暂时不可用）不能挡住历史读取，发送时会再次核对。
        let holders = self.external_holders(&c).await.unwrap_or_default();
        let held = !holders.is_empty();
        thread["externalWriter"] = json!(held);
        if held {
            thread["readOnly"] = json!(true);
            thread["readOnlyReason"] = json!("请先在那边关闭会话，才能在这里继续。");
            // 用户要求在提示旁提供“关闭其他占用”，并让人知道是什么在占用：只给进程类型和 PID，
            // 不含命令行、工作目录或环境；网页据此在确认弹窗里说明，也以该字段判断本会话支持关闭。
            thread["externalHolders"] = json!(
                holders
                    .iter()
                    .take(8)
                    .map(|holder| json!({
                        "pid": holder["pid"],
                        "kind": holder["kind"],
                        "entrypoint": holder["entrypoint"],
                    }))
                    .collect::<Vec<_>>()
            );
        }
        if wsl_stopped {
            thread["wslStopped"] = json!(true);
        }
        let mut resp = json!({"ok":true,"thread":thread,"nativeBridge":"claude"});
        if wsl_stopped {
            resp["wslStopped"] = json!(true);
        }
        Ok(resp)
    }

    fn turns_need_metrics_backfill<T: std::borrow::Borrow<Value>>(
        c: &Conversation,
        turns: &[T],
        missing_spent_empty: bool,
    ) -> bool {
        // 空 turns 场景（如已发现但尚未打开历史，或 sidecar 缺失/损坏）不能因 `.all(...)` 空真直接跳过补读。
        c.shared
            && !c.native_id.is_empty()
            && (!missing_spent_empty
                || turns.is_empty()
                || !turns
                    .iter()
                    .all(|t| crate::session_metrics::claude_billing_checked(t.borrow())))
    }

    /// OPT-055（RW-1 / A2+B4）：构建冷统计缓存状态签名，覆盖存储内容代次、内存修订号、末轮状态与退役用量，
    /// 确保同 `updated_at` 下的轮次修订或历史补写立即失效旧缓存，无需改动 `Claude` 结构体定义。
    fn cold_metrics_state_sig(&self, id: &str, c: &Conversation) -> String {
        let content_gen = self.session_store.expected_content_generation(id);
        let turns_rev = c.turns.policy().rev;
        let spent_sig = serde_json::to_string(&c.spent_requests).unwrap_or_default();
        format!(
            "{content_gen}:{turns_rev}:{}:{spent_sig}",
            c.last_turn_status
        )
    }

    /// OPT-055（RW-1 / A3）：冷会话活跃/审批阻塞态判定——避免 `loaded_arc() == None` 时 `c.active()`
    /// 误判 `tempo == "blocked"` 或末轮 `inProgress` 为非活跃从而写入静态冷缓存冻结 `durationMs`。
    fn is_cold_active_for_metrics(c: &Conversation, turns: Option<&[Value]>) -> bool {
        if c.active() {
            return true;
        }
        let last_in_progress =
            |ts: &[Value]| ts.last().is_some_and(|t| t["status"] == "inProgress");
        if c.shared {
            c.native_status["tempo"] == "blocked"
                && turns.map_or_else(
                    || c.last_turn_status.is_empty() || c.last_turn_status == "inProgress",
                    last_in_progress,
                )
        } else {
            turns.map_or_else(|| c.last_turn_status == "inProgress", last_in_progress)
        }
    }

    /// 冷会话统计基线计算：当冷态处于审批阻塞/进行中但 `c.active()` 因未加载正文返回 false 时，
    /// 仍向 `claude_at` 传入实时 `Some(now_ms())`，防止等待审批期间 `durationMs` 冻结。
    fn metrics_base_for_cold_turns(c: &Conversation, turns: &[Value], live_active: bool) -> Value {
        if !live_active || c.active() {
            return c.metrics_base_from_turns(turns);
        }
        let live_now = Some(now_ms());
        if c.spent_requests.is_empty() {
            return crate::session_metrics::claude_at(turns, live_now);
        }
        let mut combined: Vec<std::borrow::Cow<'_, Value>> = Vec::with_capacity(turns.len() + 1);
        combined.extend(turns.iter().map(std::borrow::Cow::Borrowed));
        let mut retired = json!({});
        let mut rm = TurnMut::new(&mut retired);
        rm.set_metrics_retired(true);
        rm.set_metrics_requests(json!(c.spent_requests));
        combined.push(std::borrow::Cow::Owned(retired));
        crate::session_metrics::claude_at(&combined, live_now)
    }

    /// OPT-055（RW-1）：查询非活跃冷会话有界基线缓存，命中时按实时墙钟重算 `cacheRemainingMs` 并叠加 `with_cache_expiry`。
    fn lookup_cold_metrics_base(
        &self,
        id: &str,
        c: &Conversation,
        state_sig: &str,
    ) -> Option<Value> {
        if Self::is_cold_active_for_metrics(c, None) {
            return None;
        }
        let mut base = self
            .cold_metrics_backfill_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .filter(|(nid, updated_at, model, sig, _)| {
                *nid == c.native_id
                    && *updated_at == c.updated_at
                    && *model == c.model
                    && sig == state_sig
            })
            .map(|(_, _, _, _, metrics)| metrics.clone())?;
        // OPT-055（R2-2）：命中基线缓存后必须按实时墙钟刷新 `cacheRemainingMs` 并叠加 `with_cache_expiry`，
        // 杜绝前端提示词缓存倒计时永久冻结在首次查询时的假剩余值。
        if let Some(expires_at) = base["cacheExpiresAtMs"].as_u64() {
            base["cacheRemainingMs"] = json!(expires_at.saturating_sub(now_ms()));
        }
        Some(crate::session_metrics::with_cache_expiry(
            base,
            &c.native_id,
        ))
    }

    /// OPT-055（RW-1）：将非活跃冷会话的统计基线结果写入有界内存缓存（上限 256 项），
    /// 供已封顶与回补完成两条只读冷路径复用，避免 15s 空闲轮询重复扫描 SQLite 或 JSONL。
    fn store_cold_metrics_base(&self, id: &str, c: &Conversation, state_sig: String, base: &Value) {
        if Self::is_cold_active_for_metrics(c, None) {
            return;
        }
        let mut cache = self
            .cold_metrics_backfill_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if cache.len() >= 256 && !cache.contains_key(id) {
            cache.clear();
        }
        cache.insert(
            id.to_owned(),
            (
                c.native_id.clone(),
                c.updated_at,
                c.model.clone(),
                state_sig,
                base.clone(),
            ),
        );
    }

    /// OPT-046（1-b5）：冷会话遇 `Stopped` WSL 或原生 JSONL 未变时的轻量统计回退（零唤醒、零大文件重读）。
    fn cold_metrics_fallback_response(
        &self,
        id: &str,
        c_snapshot: &Conversation,
        cold_readonly_turns: Option<(Vec<Value>, String, bool)>,
        wsl_stopped: bool,
    ) -> Value {
        let (turns_for_base, sig_opt, cacheable) = match cold_readonly_turns {
            Some((turns, sig, cacheable)) => (turns, Some(sig), cacheable),
            None => (
                c_snapshot
                    .turns
                    .loaded_arc()
                    .map(|arc| arc.iter().map(|t| (**t).clone()).collect())
                    .unwrap_or_default(),
                None,
                false,
            ),
        };
        let last_in_progress = turns_for_base
            .last()
            .is_some_and(|t| t["status"] == "inProgress");
        let cold_live_active = Self::is_cold_active_for_metrics(c_snapshot, Some(&turns_for_base));
        let base = Self::metrics_base_for_cold_turns(c_snapshot, &turns_for_base, cold_live_active);
        if cacheable
            && !cold_live_active
            && !last_in_progress
            && let Some(sig) = sig_opt
        {
            self.store_cold_metrics_base(id, c_snapshot, sig, &base);
        }
        let mut result = crate::session_metrics::with_cache_expiry(base, &c_snapshot.native_id);
        if wsl_stopped {
            result["wslStopped"] = json!(true);
        }
        result
    }

    pub async fn session_metrics(self: &Arc<Self>, id: &str) -> anyhow::Result<Value> {
        let (c_snapshot, loaded_turns, missing_spent) = {
            let conversations = self.saved.read_snapshot();
            let c = conversations
                .get(id)
                .filter(|c| !c.deleted)
                .ok_or_else(|| error(404, "Claude 会话不存在"))?;
            let missing_spent: Vec<_> = c
                .spent_requests
                .iter()
                .filter(|(_, r)| r.get("billingParts").is_none())
                .map(|(id, r)| {
                    (
                        id.clone(),
                        r["inputTokens"].clone(),
                        r["outputTokens"].clone(),
                    )
                })
                .collect();
            (c.clone(), c.turns.loaded_arc(), missing_spent)
        };
        let mut cold_readonly_turns: Option<(Vec<Value>, String, bool)> = None;
        // OPT-055（RW-1）：热会话沿用内存轮次检查与统计；冷会话（`loaded_turns` 为 None）先查有界基线缓存，
        // 未命中再锁外异步只读轻量 `session_turns`（零触碰/零解压 `session_item_outputs`），
        // 已封顶非活跃冷会话首次读取后同样写入有界缓存，使第 2 次及后续 15s 空闲轮询 0 次 SQLite 查询。
        if let Some(loaded) = loaded_turns {
            if !Self::turns_need_metrics_backfill(&c_snapshot, &loaded, missing_spent.is_empty()) {
                return Ok(c_snapshot.metrics_from_turns(&loaded));
            }
        } else {
            let start_sig = self.cold_metrics_state_sig(id, &c_snapshot);
            if let Some(cached) = self.lookup_cold_metrics_base(id, &c_snapshot, &start_sig) {
                return Ok(cached);
            }
            let (readonly_turns, cacheable) = match self
                .session_store
                .load_cold_turns_unhydrated_if_fresh(id, || self.export_session_store_snapshot(id))
                .await
            {
                crate::session_store_bridge::ColdTurnsLoadResult::Deleted => {
                    return Err(error(404, "Claude 会话不存在"));
                }
                crate::session_store_bridge::ColdTurnsLoadResult::Memory(turns) => {
                    (turns.iter().map(|t| (**t).clone()).collect(), false)
                }
                crate::session_store_bridge::ColdTurnsLoadResult::Sqlite(turns) => (turns, true),
                crate::session_store_bridge::ColdTurnsLoadResult::Unavailable => {
                    (Vec::new(), false)
                }
            };
            if !Self::turns_need_metrics_backfill(
                &c_snapshot,
                &readonly_turns,
                missing_spent.is_empty(),
            ) {
                let last_in_progress = readonly_turns
                    .last()
                    .is_some_and(|t| t["status"] == "inProgress");
                let cold_live_active =
                    Self::is_cold_active_for_metrics(&c_snapshot, Some(&readonly_turns));
                let base = Self::metrics_base_for_cold_turns(
                    &c_snapshot,
                    &readonly_turns,
                    cold_live_active,
                );
                if cacheable
                    && !cold_live_active
                    && !last_in_progress
                    && self.saved.read_snapshot().get(id).is_some_and(|cur| {
                        !cur.deleted
                            && !Self::is_cold_active_for_metrics(cur, None)
                            && cur.native_id == c_snapshot.native_id
                            && cur.updated_at == c_snapshot.updated_at
                            && cur.model == c_snapshot.model
                            && self.cold_metrics_state_sig(id, cur) == start_sig
                    })
                {
                    self.store_cold_metrics_base(id, &c_snapshot, start_sig, &base);
                }
                return Ok(crate::session_metrics::with_cache_expiry(
                    base,
                    &c_snapshot.native_id,
                ));
            }
            cold_readonly_turns = Some((readonly_turns, start_sig, cacheable));
        }
        // OPT-046（1-b5）：冷会话在目标 WSL 处于 Stopped 态，或原生 JSONL `(mtime_ms, size)` 未变化且此前已核验过时，
        // 直接返回轻量统计缓存，绝不唤醒停机 WSL 或在 15s 轮询中反复重读几十 MiB 原生 JSONL。
        let wsl_stopped = !c_snapshot.config.is_local()
            && self
                .check_wsl_wake(
                    &c_snapshot.config,
                    crate::wsl_gateway::WakePolicy::RequireRunning,
                )
                .await
                .is_err();
        let probed_transcript_meta = if wsl_stopped {
            None
        } else {
            self.probe_native_transcript_meta(&c_snapshot)
        };
        let transcript_unchanged_after_check = probed_transcript_meta.is_some_and(|meta| {
            self.cold_metrics_transcript_checked
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(id)
                .copied()
                == Some(meta)
        });
        if wsl_stopped || (cold_readonly_turns.is_some() && transcript_unchanged_after_check) {
            return Ok(self.cold_metrics_fallback_response(
                id,
                &c_snapshot,
                cold_readonly_turns,
                wsl_stopped,
            ));
        }
        let backfill = (
            c_snapshot.config,
            c_snapshot.native_id,
            c_snapshot.native_clients,
            c_snapshot.model,
            missing_spent,
        );
        // 旧存档只在独立统计请求中按需补读一次当前 JSONL；不进入 thread/send 路径，不取得发送锁、不启动 Claude。
        let reader = self.native_fast_reader(&backfill.0).await?;
        let frame = reader
            .control(
                json!({"subtype":"read_history","native_id":backfill.1,
            "clients":backfill.2,"pending":[],"model":backfill.3}),
                None,
            )
            .await?;
        if let Some(meta) = probed_transcript_meta {
            let mut checked = self
                .cold_metrics_transcript_checked
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if checked.len() >= 256 && !checked.contains_key(id) {
                checked.clear();
            }
            checked.insert(id.to_owned(), meta);
        }
        anyhow::ensure!(
            frame["native_id"] == backfill.1 && frame["messages"].is_array(),
            "Claude 统计原生身份不匹配"
        );
        let projected = project_shared_history(&frame, "metrics-readonly");
        let retired_requests = frame["retired_usage"]
            .as_array()
            .filter(|rows| !rows.is_empty())
            .map(|rows| {
                let mut ledger = json!({});
                TurnMut::new(&mut ledger).set_metrics_requests(json!({}));
                for usage in rows {
                    crate::session_metrics::observe_claude(&mut ledger, usage);
                }
                TurnRef::new(&ledger)
                    .metrics_requests()
                    .cloned()
                    .unwrap_or(Value::Null)
            });
        // 仅收录实际包含非空用量对象的轮次，避免 user 行已落盘但 assistant 用量未落盘的进行中轮次
        // 以 Value::Null 命中 by_id 并提前封顶 _metricsVersion = 2。
        let by_id: HashMap<_, _> = projected
            .iter()
            .filter_map(|turn| {
                let id = turn["id"].as_str()?;
                let requests = TurnRef::new(turn)
                    .metrics_requests()
                    .filter(|v| v.is_object())
                    .cloned()?;
                Some((id, requests))
            })
            .collect();
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut_silent(id)
            .filter(|c| !c.deleted && c.native_id == backfill.1)
            .ok_or_else(|| error(404, "Claude 会话不存在"))?;
        let loaded_in_lock = c.turns.loaded_arc();
        // 补读期间原生快照或另一页可能已补齐数字，不能让较早的只读结果覆盖新统计。
        if let Some(ref loaded) = loaded_in_lock
            && backfill.4.is_empty()
            && !loaded.is_empty()
            && loaded
                .iter()
                .all(|t| crate::session_metrics::claude_billing_checked(t))
        {
            return Ok(c.metrics_from_turns(loaded));
        }
        // 同步吸收本次只读补读中的 retired_usage 到内存 spent_requests（仅补全缺失或更大值，不改动正文与未读状态）。
        if let Some(retired) = retired_requests.as_ref().and_then(Value::as_object) {
            for (req_id, usage) in retired {
                merge_spent_request(&mut c.spent_requests, req_id, usage);
            }
        }
        // 旧账本也可能只剩已经退役的请求缺费用。只修复本次读取前已经存在、输入输出仍一致的身份。
        for (id, input, output) in &backfill.4 {
            let Some(req) = c.spent_requests.get_mut(id) else {
                continue;
            };
            if req.get("billingParts").is_some()
                || req["inputTokens"] != *input
                || req["outputTokens"] != *output
            {
                continue;
            }
            if let Some(row) = by_id.values().find_map(|requests| requests.get(id)) {
                crate::session_metrics::restore_claude_request_fee(req, row);
            }
            if req.get("billingParts").is_none() {
                req["billingParts"] = Value::Null;
            }
        }
        // OPT-055：冷会话（`loaded_in_lock` 为 None）或内存轮次为空时，直接基于只读投影与退役账本返回统计，
        // 绝不调用 `c.turns.is_empty()` / `untracked_arcs_mut()` 唤醒 `TurnSlot` 或钉死 `view_pin`；
        // 对非活跃冷会话将本次只读回补结果记入有界内存缓存，杜绝未封顶历史旧轮次触发 2s/15s 重读风暴。
        let Some(loaded_in_lock) = loaded_in_lock.filter(|loaded| !loaded.is_empty()) else {
            let last_in_progress = projected
                .last()
                .is_some_and(|t| t["status"] == "inProgress");
            let cold_live_active = Self::is_cold_active_for_metrics(c, Some(&projected));
            let base = Self::metrics_base_for_cold_turns(c, &projected, cold_live_active);
            if !cold_live_active && !last_in_progress {
                let sig = self.cold_metrics_state_sig(id, c);
                self.store_cold_metrics_base(id, c, sig, &base);
            }
            return Ok(crate::session_metrics::with_cache_expiry(
                base,
                &c.native_id,
            ));
        };
        let last_index = loaded_in_lock.len().saturating_sub(1);
        let had_staged = c.turns.has_staged();
        let has_slot = c.turns.has_slot();
        for (idx, turn_arc) in c.turns.untracked_arcs_mut().iter_mut().enumerate() {
            // 已确认过费用来源与逐请求耗时的轮次直接跳过，避免滞后磁盘快照覆写实时统计或触发无谓单轮 COW。
            if crate::session_metrics::claude_billing_checked(turn_arc) {
                continue;
            }
            let turn = Arc::make_mut(turn_arc);
            if let Some(requests) = turn["id"].as_str().and_then(|id| by_id.get(id)) {
                if matches!(TurnRef::new(turn).metrics_version(), Some(2 | 3)) {
                    // 旧 v2/v3 的原生用量仍有效；仅按同一请求身份和用量补齐费用与原生请求耗时，不覆盖并发实时数据。
                    crate::session_metrics::restore_claude_billing(turn, requests);
                } else {
                    let prev = turn.clone();
                    TurnMut::new(turn).set_metrics_requests(requests.clone());
                    crate::session_metrics::retain_claude_first_tokens(
                        std::slice::from_mut(turn),
                        &[prev],
                    );
                }
                if !matches!(
                    turn["status"].as_str(),
                    Some("inProgress" | "pending" | "unknown")
                ) || crate::session_metrics::claude_billing_checked(turn)
                {
                    TurnMut::new(turn).set_metrics_version(4);
                }
            } else {
                // 仅对执行中/待定轮次（或缺少状态的末轮）保持未封顶等待日志落盘；
                // 已终态（completed/failed/interrupted）的历史未命中旧轮封顶标记，杜绝 2 秒全量重读风暴。
                let still_pending = matches!(
                    turn["status"].as_str(),
                    Some("inProgress" | "pending" | "unknown")
                ) || (idx == last_index && turn["status"].is_null());
                if !still_pending {
                    TurnMut::new(turn).set_metrics_version(4);
                }
            }
        }
        let metrics = c.metrics();
        // OPT-055：热会话经 `untracked_arcs_mut()` 补全纯内存统计字段后，若原本无待落盘 `staged` 且已挂 `TurnSlot`，
        // 立即归还缓存槽并清零 `staged`，杜绝非脏 `staged` 逃逸后续 `BoundedTurnCache` 驱逐造成隐形永久强引用泄漏。
        if !had_staged && has_slot {
            c.turns.commit_to_slot(c.active());
        }
        // 只补内存数字，不持久化整份正文、不发布历史更新，也不改变未读、执行或回执状态。
        Ok(metrics)
    }

    #[cfg(test)]
    pub async fn history(self: &Arc<Self>, payload: &Value) -> anyhow::Result<Value> {
        self.history_authorized(payload, None).await
    }

    pub async fn history_authorized(
        self: &Arc<Self>,
        payload: &Value,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"]
            .as_str()
            .context("缺少 Claude 会话 ID")?;
        if Self::is_subagent_id(id) {
            return self.subagent_history(payload).await;
        }
        let wsl_stopped = self.sync_discovered(id, authorization).await?;
        let c = self.conversation(id).await?;
        // 阶段 0.6（0.6-3）/ OPT-055：热会话先检查内存切片，未命中原生轮次时返回待生效引导；
        // 冷会话先走 SQLite 查单轮（防止残留待生效引导遮蔽 SQLite 中已落盘的原生完整轮次），仅确认 404 时再回退。
        let requested_turn_items_id =
            crate::session_store_bridge::parse_history_turn_items_request(payload, "Claude")?;
        if let Some(turn_id) = requested_turn_items_id
            && let Some(loaded) = c.turns.loaded_arc()
            && !loaded.iter().any(|t| t["id"] == turn_id)
            && let Some(ps) = c.remote_queue.pending_steering(turn_id)
        {
            let mut turn = ps.to_turn();
            super::project_claude_displayed_turn(&mut turn, c.shared, c.live_preview.as_ref());
            return Ok(
                crate::session_store_bridge::build_history_turn_items_response(
                    id, turn_id, turn, "claude",
                ),
            );
        }
        // ARCH-R02 阶段 A：Claude `/api/read/history` 与 Read-Over-WS `history` 的 SQLite 主读路径。
        // 冷会话仅在首次读取时按需惰性导入 SQLite（绝不唤醒内存 `OnceLock`），超阈值工具输出返回
        // `deferOutput` 存根由前端按需经 `/api/read/hydrateOutput` 补齐。
        let read_result = crate::session_store_bridge::read_history_from_session_store(
            &self.session_store,
            id,
            payload,
            self.loaded_session_store_memory_snapshot(id),
            || self.export_session_store_snapshot(id),
            true,
            "Claude",
        )
        .await;
        let read_result = match read_result {
            Ok(res) => res,
            Err(err) => {
                if let Some(turn_id) = requested_turn_items_id
                    && err
                        .downcast_ref::<crate::api_error::ApiError>()
                        .is_some_and(|api| api.status_code() == 404)
                    && let Some(ps) = c.remote_queue.pending_steering(turn_id)
                {
                    let mut turn = ps.to_turn();
                    super::project_claude_displayed_turn(
                        &mut turn,
                        c.shared,
                        c.live_preview.as_ref(),
                    );
                    return Ok(
                        crate::session_store_bridge::build_history_turn_items_response(
                            id, turn_id, turn, "claude",
                        ),
                    );
                }
                return Err(err);
            }
        };
        let attach_wsl_stopped = |mut value: Value| -> Value {
            if wsl_stopped && value.is_object() {
                value["wslStopped"] = json!(true);
            }
            value
        };
        match read_result {
            crate::session_store_bridge::HistoryStoreReadResult::Memory(mem) => {
                if c.remote_queue.has_pending_steerings() {
                    let pending = c.remote_queue.pending_steering_turns(&mem.turns);
                    if !pending.is_empty() {
                        let mut combined: Vec<Value> =
                            mem.turns.iter().map(|t| (**t).clone()).collect();
                        combined.extend(pending);
                        return self
                            .history_from_turns_slice(&c, id, &combined, payload, true)
                            .map(attach_wsl_stopped);
                    }
                }
                self.history_from_turns_slice(&c, id, &mem.turns, payload, true)
                    .map(attach_wsl_stopped)
            }
            crate::session_store_bridge::HistoryStoreReadResult::TurnItem {
                turn_id,
                stored,
                ..
            } => {
                let mut turn = stored.into_internal_turn();
                super::project_claude_displayed_turn(&mut turn, c.shared, c.live_preview.as_ref());
                Ok(attach_wsl_stopped(
                    crate::session_store_bridge::build_history_turn_items_response(
                        id, &turn_id, turn, "claude",
                    ),
                ))
            }
            crate::session_store_bridge::HistoryStoreReadResult::Page(page) => {
                let mut turns: Vec<Value> = page
                    .turns_desc
                    .into_iter()
                    .map(|stored| {
                        let mut turn = stored.into_internal_turn();
                        super::project_claude_displayed_turn(
                            &mut turn,
                            c.shared,
                            c.live_preview.as_ref(),
                        );
                        turn
                    })
                    .collect();
                let mut turn_ids = page.turn_ids;
                // 阶段 0.6（0.6-3）：读历史接口同样作为末尾轮次带出尚未在原生记录生效的引导，
                // 刷新页面或另一台设备查看时立即可见；原生记录落盘后自动由原生轮次接替。
                let pending_projected: Vec<Value> = c
                    .remote_queue
                    .pending_steerings
                    .iter()
                    .filter(|ps| !turn_ids.iter().any(|tid| tid == &ps.id))
                    .map(|ps| {
                        let mut turn = ps.to_turn();
                        super::project_claude_displayed_turn(
                            &mut turn,
                            c.shared,
                            c.live_preview.as_ref(),
                        );
                        turn
                    })
                    .collect();
                for pt in &pending_projected {
                    if let Some(tid) = pt["id"].as_str() {
                        turn_ids.push(tid.to_owned());
                    }
                }
                if payload["cursor"].is_null() && !pending_projected.is_empty() {
                    let mut latest_first: Vec<Value> =
                        pending_projected.into_iter().rev().collect();
                    latest_first.extend(turns);
                    turns = latest_first;
                }
                Ok(attach_wsl_stopped(json!({
                    "ok": true,
                    "threadId": id,
                    "data": turns,
                    // 用户要求修复中断假消息；HTTP 分页也提供完整有效 ID，旧缓存无需等待事件流才能退役错误轮次。
                    "turnIds": turn_ids,
                    "nextCursor": if page.start_index == 0 { Value::Null } else { json!(page.start_index.to_string()) },
                    "transcriptEvents": [],
                    "backend": "claude",
                    "sessionPlan": page.latest_plan.unwrap_or_else(|| json!([])),
                })))
            }
        }
    }

    fn history_from_turns_slice<T: std::borrow::Borrow<Value>>(
        &self,
        c: &Conversation,
        id: &str,
        turns_slice: &[T],
        payload: &Value,
        defer_outputs: bool,
    ) -> anyhow::Result<Value> {
        let project_one = |turn_seq: usize, raw: &Value| -> anyhow::Result<Value> {
            let mut turn = if defer_outputs {
                crate::session_store_bridge::defer_turn_outputs_for_view(
                    raw,
                    i64::try_from(turn_seq).unwrap_or(i64::MAX),
                    crate::session_store_bridge::DEFAULT_DEFER_OUTPUT_BYTES,
                )?
                .0
            } else {
                raw.clone()
            };
            super::project_claude_displayed_turn(&mut turn, c.shared, c.live_preview.as_ref());
            Ok(turn)
        };
        // 与 Codex/Antigravity 一致支持按 turnId 返回 scope="items"，供重试失效图片重新向内存注册。
        if let Some(response) = crate::service_history::resolve_turn_items_from_slice(
            turns_slice,
            id,
            "claude",
            payload,
            crate::service_history::TurnItemsMessages {
                invalid_turn_id: "Claude 轮次标识无效",
                invalid_item_cursor: "Claude 消息分页游标无效",
                turn_not_found: "Claude 会话轮次不存在",
            },
            |seq, turn| project_one(seq, turn).map(std::borrow::Cow::Owned),
        )? {
            return Ok(response);
        }
        let end = match &payload["cursor"] {
            Value::Null => turns_slice.len(),
            Value::String(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| *n <= turns_slice.len())
                .ok_or_else(|| error(400, "Claude 历史游标无效"))?,
            _ => return Err(error(400, "Claude 历史游标无效")),
        };
        // 支持前端首屏按更轻分页（如 limit=4）拉取，未传 limit 保持默认 10 轮兼容旧调用与测试；非法值返回 400。
        let page_limit = crate::service_history::parse_history_page_limit(&payload["limit"], 10)
            .map_err(|msg| error(400, msg))?;
        let start = end.saturating_sub(page_limit);
        let mut turns = Vec::with_capacity(end.saturating_sub(start));
        for seq in (start..end).rev() {
            turns.push(project_one(seq, turns_slice[seq].borrow())?);
        }
        Ok(json!({"ok":true,"threadId":id,"data":turns,
            // 用户要求修复中断假消息；HTTP 分页也提供完整有效 ID，旧缓存无需等待事件流才能退役错误轮次。
            "turnIds":turns_slice.iter().map(|turn| &turn.borrow()["id"]).collect::<Vec<_>>(),
            "nextCursor":if start == 0 {Value::Null} else {json!(start.to_string())},
            "transcriptEvents":[],"backend":"claude","sessionPlan":tools::session_plan(turns_slice)}))
    }

    pub async fn background_tasks(
        self: &Arc<Self>,
        action: &str,
        payload: &Value,
        auth: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let id = payload["threadId"].as_str().context("缺少会话标识")?;
        let detail = payload["taskId"].as_str();
        if action == "backgroundTaskRecords" {
            self.sync_discovered(id, Some(auth)).await?;
        }
        let c = self.conversation(id).await?;
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .filter(|p| p.shared && p.channel.live.load(Ordering::Acquire))
            .cloned();
        let items = background_task_items(&c.native_status, now_ms());
        if action == "backgroundTasks" {
            return Ok(
                json!({"ok":true,"threadId":id,"items":if process.is_some(){items}else{Value::Null}}),
            );
        }
        let mut rows = crate::background_tasks::historical(&c.turns, detail);
        for receipt in c.native_status["taskReceipts"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let Some(task) = receipt["taskId"]
                .as_str()
                .filter(|t| detail.is_none_or(|d| d == *t))
            else {
                continue;
            };
            if receipt["confirmedBackground"] != true && !rows.contains_key(task) {
                continue;
            }
            let Some(status) = crate::background_tasks::terminal(&receipt["status"]) else {
                continue;
            };
            let row = rows.entry(task.into()).or_insert_with(|| {
                crate::background_tasks::describe(
                    task,
                    receipt["kind"].as_str().unwrap_or("task"),
                    &receipt["name"],
                )
            });
            if row["status"] != "failed" || status != "completed" {
                row["status"] = json!(status);
            }
            for field in ["name", "startedAtMs", "completedAtMs"] {
                if row[field].is_null() && !receipt[field].is_null() {
                    row[field] = receipt[field].clone();
                }
            }
            if detail.is_some() && row["summary"].is_null() {
                row["summary"] = receipt["summary"].clone();
            }
            if detail.is_some() && receipt["output"].is_string() {
                row["output"] = receipt["output"].clone();
                row["outputKind"] = json!("final");
                row["outputTruncated"] = receipt["outputTruncated"].clone();
            }
            if detail.is_some() {
                row["outputPending"] = json!(receipt["outputPending"] == true && process.is_some());
                if receipt["outputError"].is_string() {
                    row["outputError"] = receipt["outputError"].clone();
                }
            }
        }
        if let (Some(task), Some(proc), Some(active)) = (
            detail,
            process.as_ref(),
            items
                .as_array()
                .and_then(|items| items.iter().find(|row| row["id"] == payload["taskId"])),
        ) {
            let row = rows.entry(task.into()).or_insert_with(|| json!({}));
            for field in ["id", "name", "kind", "status", "startedAtMs", "elapsedMs"] {
                row[field] = active[field].clone();
            }
            let run = active["runId"].as_str().unwrap_or_default();
            let token = format!("{}:{run}", proc.channel.generation);
            let allowed = !run.is_empty() && active["kind"] == "local_bash";
            row["stopRequested"] = json!(active["stopRequested"] == true);
            row["canStop"] = json!(
                allowed
                    && active["stopRequested"] != true
                    && c.native_status["taskStopSupported"] == true
            );
            row["token"] = json!(token);
            if allowed {
                match proc
                    .control(
                        json!({"subtype":"get_task_output","task_id":task,"run_id":run}),
                        None,
                    )
                    .await
                {
                    Ok(reply) if reply["output"].is_string() => {
                        row["output"] = reply["output"].clone();
                        row["outputKind"] = json!("live");
                        row["outputTruncated"] = reply["truncated"].clone();
                    }
                    Ok(_) => {
                        row["canStop"] = json!(false);
                        row["outputError"] = json!("原生 CLI 未返回任务输出");
                    }
                    Err(e) => {
                        row["canStop"] = json!(false);
                        row["outputError"] = json!(e.to_string());
                    }
                }
            }
        }
        Ok(crate::background_tasks::result(
            id,
            rows.into_values().collect(),
            detail,
            None,
        ))
    }

    pub async fn queue(&self, id: &str) -> anyhow::Result<Value> {
        if let Some((parent, _)) = subagents::parse_id(id) {
            self.conversation(&parent).await?;
            return Ok(crate::queue_input::empty_queue_snapshot(id, &self.epoch));
        }
        let conversation = self.conversation(id).await?;
        Ok(conversation.queue_snapshot(&self.epoch))
    }

    #[cfg(test)]
    pub(crate) async fn test_set_model(&self, id: &str, model: &str) -> anyhow::Result<()> {
        let mut saved = self.saved.lock().await;
        let c = saved
            .conversations
            .get_mut(id)
            .context("测试 Claude 会话不存在")?;
        c.model = model.to_owned();
        self.persist_locked(&mut saved).await
    }
}
