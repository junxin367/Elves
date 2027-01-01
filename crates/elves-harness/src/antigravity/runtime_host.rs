//! Antigravity ACP 宿主进程启动、预热、共享宿主复用与会话挂载。

use super::*;

pub(super) struct ForkedSessionMountRequest<'a> {
    pub(super) reservation: acp_pool::HostSlotReservation,
    pub(super) config: &'a EnvConfig,
    pub(super) new_native_id: String,
    pub(super) new_id: &'a str,
    pub(super) setup: Value,
    pub(super) startup_lease: Option<OwnedSessionLease>,
    pub(super) command_epoch_before: u64,
}

#[derive(Clone, Copy)]
pub(super) struct RuntimeBindEpochs {
    pub(super) version_epoch_before: u64,
    pub(super) command_epoch_before: u64,
}

/// 用户要求（2026-12-10）：冷启动握手发生超时时自动杀旧进程并静默重建重试 1 次（总计最多 2 次尝试），
/// 避免 Google 上游 `loadCodeAssist` 单连接偶发挂起直接导致新建/恢复会话失败；未登录等非超时错误绝不重试。
const HANDSHAKE_MAX_ATTEMPTS: usize = 2;

/// 非阻塞排空更新通道中已到达的 `available_commands_update` 帧：
/// `stop_on_first == true` 时命中首条即早退；否则完整排空通道并保留最后一条（丢弃历史回放等非目标帧）。
pub(super) fn drain_available_commands_updates(
    updates: &mut tokio::sync::mpsc::UnboundedReceiver<Value>,
    stop_on_first: bool,
) -> Option<(Vec<Value>, bool)> {
    let mut found = None;
    while let Ok(frame) = updates.try_recv() {
        if let Some(parsed) = projection::extract_available_commands_update(&frame) {
            found = Some(parsed);
            if stop_on_first {
                break;
            }
        }
    }
    found
}

/// 在单次冷启动握手预算内依次执行 `initialize`、`session/list` 登录预检与 `authenticate`。
/// 与 `acp::HANDSHAKE_RPC_TIMEOUT`（18s）联动：三次 RPC 共享单次尝试总预算，避免 `session/list` 与 `authenticate` 叠加等待。
async fn handshake_client_once(
    client: &AcpClient,
    handshake_timeout: Duration,
) -> anyhow::Result<(Value, Value)> {
    let deadline = tokio::time::Instant::now() + handshake_timeout;
    let remaining = || {
        deadline
            .saturating_duration_since(tokio::time::Instant::now())
            .max(Duration::from_millis(1))
    };
    let init = {
        let _stage = crate::send_timing::stage("agyAcpInitializeMs");
        client.initialize_with_timeout(remaining()).await?
    };
    // 用户要求（2026-12-09）：账号未登录时新建/启动会话必须直接失败并提示“账号未登录”，
    // 绝不能直接调用 `authenticate("oauth-personal")` 触发 `agy acp` 自动拉起浏览器弹出 OAuth 登录链接。
    // 与 discovery_read.rs / usage.rs 保持一致：先调用只读 `session/list` 预检登录态，
    // 未登录时立即返回 -32000（backendAuthRequired）；若预检超时或连接已中断必须立即中止并交由外层重建，
    // 仅非未登录的兼容错误（如未实现 session/list 的单测桩）才继续握手。
    let mut session_list_ok = false;
    let session_list_res = {
        let _stage = crate::send_timing::stage("agyAcpSessionListMs");
        client.session_list_with_timeout(remaining()).await
    };
    match session_list_res {
        Ok(_) => session_list_ok = true,
        Err(err) => {
            if acp::needs_login(&err) {
                return Err(ApiError::backend_auth_required("账号未登录").into());
            }
            if acp::is_rpc_timeout(&err) || !client.is_live() {
                return Err(err);
            }
        }
    }
    let auth_timeout = if session_list_ok {
        // `session/list` 已成功说明 `agy acp` 后端与 `loadCodeAssist` 已就绪，给后续确认留至少 2s 避免临界误杀。
        remaining().max(Duration::from_secs(2))
    } else {
        remaining()
    };
    let auth = {
        let _stage = crate::send_timing::stage("agyAcpAuthenticateMs");
        client
            .authenticate_with_timeout("oauth-personal", auth_timeout)
            .await?
    };
    Ok((init, auth))
}

/// 拉起 `agy acp` 并完成握手；仅在发生本机握手 RPC 超时（`acp::is_rpc_timeout`）时立即销毁旧进程树并静默重建重试。
async fn spawn_and_handshake_with_retry<F, Fut>(
    instance_id: &str,
    handshake_timeout: Duration,
    max_attempts: usize,
    mut spawn_client: F,
) -> anyhow::Result<(Arc<AcpClient>, Value, Value)>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<Arc<AcpClient>>>,
{
    let attempts = max_attempts.max(1);
    for attempt in 1..=attempts {
        let client = {
            let _stage = crate::send_timing::stage("agyAcpSpawnMs");
            spawn_client().await?
        };
        match handshake_client_once(&client, handshake_timeout).await {
            Ok((init, auth)) => return Ok((client, init, auth)),
            Err(err) => {
                client.close().await;
                if acp::is_rpc_timeout(&err) && attempt < attempts {
                    let _ = crate::diagnostic_log::append_diagnostic_log(
                        "antigravity.handshake_timeout_retry",
                        json!({
                            "instanceId": instance_id,
                            "attempt": attempt,
                            "maxAttempts": attempts,
                            "timeoutMs": handshake_timeout.as_millis() as u64,
                        }),
                    );
                    continue;
                }
                return Err(err);
            }
        }
    }
    unreachable!("max_attempts.max(1) guarantees at least one iteration")
}

/// 共享 `agy acp` 宿主启动分组规格及附带运行环境物料。
pub(super) struct HostLaunchSpec {
    pub(super) key: acp_pool::HostKey,
    pub(super) gemini_root: Option<PathBuf>,
    pub(super) app_data_dir: Option<&'static str>,
    pub(super) account: Option<quota_identity::Identity>,
    pub(super) dangerously_skip_permissions: bool,
    pub(super) auto_compact_override: Option<String>,
    pub(super) effective_cwd: String,
}

impl Antigravity {
    /// 解析共享宿主分组键及附带运行环境物料（`HostKey`、本地 `.gemini` 根与额度账号身份）。
    pub(super) async fn resolve_host_launch_spec(
        &self,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<HostLaunchSpec> {
        let effective_cwd = c.effective_cwd().to_owned();
        let _stage = crate::send_timing::stage("agyResolveEnvMs");
        let wake_policy = crate::wsl_gateway::WakePolicy::AllowWake(
            crate::wsl_gateway::WakeReason::UserSendOrCreate,
        );
        // OPT-046（MUST-2）：用户主动创建/恢复/发送进入宿主解析时先经 AllowWake 记账并刷新前台活跃时钟，
        // 并将 AllowWake 透传给 app_data_dir 探测，避免 Stopped WSL 下被 RequireRunning 静默吞成 None。
        if !c.config.is_local() {
            crate::wsl_gateway::check_wsl_wake(&c.config.distribution, wake_policy).await?;
        }
        let gemini_root = self.resolve_gemini_root(&c.config).await;
        let app_data_dir = if create_new || c.native_id.is_empty() {
            None
        } else {
            self.resolve_session_app_data_dir_with_policy(
                &c.config,
                gemini_root.clone(),
                &c.native_id,
                wake_policy,
            )
            .await
        };
        // /usage 使用默认 CLI 数据目录；桌面或 IDE 专用目录的登录结果不能给 CLI 额度标注账号或等级。
        let account = if matches!(app_data_dir, None | Some("antigravity-cli")) {
            Some(self.quota_identity(&c.config).await)
        } else {
            None
        };
        let dangerously_skip_permissions =
            c.permission_mode.as_deref() == Some("bypassPermissions");
        let auto_compact_override = crate::instance_settings::antigravity_auto_compact_override(
            &self.directory,
            &c.config.instance_id(),
        )?;
        let key = acp_pool::HostKey::new(
            &c.config,
            &effective_cwd,
            dangerously_skip_permissions,
            app_data_dir,
            auto_compact_override.clone(),
        );
        Ok(HostLaunchSpec {
            key,
            gemini_root,
            app_data_dir,
            account,
            dangerously_skip_permissions,
            auto_compact_override,
            effective_cwd,
        })
    }

    /// 启动并完成 `initialize + authenticate` 的多路复用共享 `agy acp` 宿主物料（未绑定具体会话、未触碰 `.db` 锁）。
    /// 供进程池按需冷启动及 `/rewind` 期间并行预热共用。
    pub(super) async fn spawn_ready_host_bundle(
        self: &Arc<Self>,
        c: &Conversation,
        key: acp_pool::HostKey,
        gemini_root: Option<PathBuf>,
        app_data_dir: Option<&'static str>,
        account: Option<quota_identity::Identity>,
        dangerously_skip_permissions: bool,
        auto_compact_override: Option<String>,
    ) -> anyhow::Result<acp_pool::ReadyHostBundle> {
        // 真正触发冷启动拉起新 `agy acp` 进程时即刻标记 coldStart=true，
        // 并在进程拉起前采样该物理宿主真实的命令诞生代次（覆盖 acquire/warm/prewarm/isolated 全部冷启路径）。
        crate::send_timing::set_cold_start(true);
        let instance_id = c.config.instance_id();
        let spawn_born_epoch = self.current_command_epoch(&instance_id);
        let handshake = spawn_and_handshake_with_retry(
            &instance_id,
            acp::HANDSHAKE_RPC_TIMEOUT,
            HANDSHAKE_MAX_ATTEMPTS,
            || {
                let config = &c.config;
                let cwd = &c.cwd;
                let linux_cwd = &c.linux_cwd;
                let override_ref = auto_compact_override.as_deref();
                AcpClient::spawn_multiplexed(
                    config,
                    cwd,
                    linux_cwd,
                    app_data_dir,
                    dangerously_skip_permissions,
                    override_ref,
                )
            },
        )
        .await;
        match handshake {
            Ok((client, init, auth)) => {
                let supports_fork = projection::supports_session_fork(&init);
                let supports_fork_history = projection::supports_session_fork_at_turn(&init);
                let supports_side = projection::supports_side_threads(&init);
                let target_tid =
                    (!c.id.starts_with("antigravity-pending-")).then_some(c.id.as_str());
                self.record_native_capability_support(
                    super::discovery_read::NativeCapabilityKind::Fork,
                    &instance_id,
                    target_tid,
                    supports_fork,
                )
                .await;
                self.record_native_capability_support(
                    super::discovery_read::NativeCapabilityKind::ForkHistory,
                    &instance_id,
                    target_tid,
                    supports_fork_history,
                )
                .await;
                self.record_native_capability_support(
                    super::discovery_read::NativeCapabilityKind::Side,
                    &instance_id,
                    target_tid,
                    supports_side,
                )
                .await;
                self.record_spawned_client_epoch(&client, spawn_born_epoch);
                Ok(acp_pool::ReadyHostBundle {
                    key,
                    client,
                    init,
                    auth,
                    gemini_root,
                    account,
                })
            }
            Err(err) => {
                let is_login_required = acp::needs_login(&err);
                if let Some(account) = &account
                    && is_login_required
                {
                    self.update_quota_identity(&c.config, Some((&account.scope, None, None, true)))
                        .await;
                }
                if is_login_required {
                    return Err(ApiError::backend_auth_required("账号未登录").into());
                }
                Err(err)
            }
        }
    }

    /// OPT-015：Windows 本机 `antigravity:local` 宿主准备与指纹计算前执行幂等快速对账，
    /// 将 `~/.agents/skills/` 下已启用的外部 NTFS Directory Junction 真实父目录同步到 `~/.gemini/config/skills.json`。
    /// - 仅作用于 Windows 本机实例（WSL 使用原生 Linux 软链，官方 `agy` 已原生识别）；
    /// - 无差异零写盘；对账失败仅记诊断日志并放行，绝不阻塞会话启动；
    /// - 单测环境仅在显式配置隔离 `test_gemini_root` 时触发，绝不触碰本机真实配置。
    async fn reconcile_local_junction_skills_before_host_prepare(
        &self,
        config: &EnvConfig,
        gemini_root: Option<&Path>,
    ) {
        if !cfg!(windows) || !config.is_local() {
            return;
        }
        #[cfg(test)]
        if self
            .test_gemini_root
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .is_none()
        {
            return;
        }
        let Some(root) = gemini_root.filter(|p| p.is_absolute()) else {
            return;
        };
        let _ =
            crate::skills::antigravity_junction::reconcile_local_antigravity_junctions_best_effort(
                &self.directory,
                root,
                None,
            )
            .await;
    }

    /// 加载钩子指纹前清理已下线的旧版命令超时钩子，避免新宿主再次执行遗留脚本。
    /// - 无差异零写盘，对账异常仅记日志不阻塞会话启动；单测仅在显式配置隔离 `test_gemini_root` 时触发。
    async fn remove_legacy_timeout_before_host_prepare(
        &self,
        config: &EnvConfig,
        gemini_root: Option<&Path>,
    ) {
        #[cfg(test)]
        if self
            .test_gemini_root
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .is_none()
        {
            return;
        }
        let Some(root) = gemini_root
            .filter(|p| p.is_absolute())
            .map(Path::to_path_buf)
        else {
            return;
        };
        let state_dir = self.directory.clone();
        let instance_id = config.instance_id();
        let is_local = config.is_local();
        let distribution = config.distribution.clone();
        let user = config.user.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let user_home = root.parent();
            let target = crate::managed_hooks::AntigravityHookTarget {
                instance_id: &instance_id,
                is_local,
                distribution: &distribution,
                user: &user,
                gemini_root: &root,
                user_home_root: user_home,
            };
            if let Err(error) =
                crate::managed_hooks::remove_legacy_timeout_hook(&state_dir, &target)
            {
                let _ = elves_core::diagnostic_log::append_diagnostic_log(
                    "managed_hooks.legacy_cleanup_failed",
                    serde_json::json!({"instanceId": instance_id, "error": error.to_string()}),
                );
            }
        })
        .await;
    }

    /// 已完成进程启动、`initialize` 与 `authenticate` 握手但尚未绑定具体会话（未触碰任何 `.db` 或 `presence/*.lock`）
    /// 的预热多路复用 ACP 宿主，供 `/rewind` 期间并行预热并在回退完成后直接接棒入池执行 `session/resume` 或 `session/new`。
    pub(super) async fn prewarm_acp_client(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<PrewarmedAcpClient> {
        let spec = self.resolve_host_launch_spec(c, create_new).await?;
        self.reconcile_local_junction_skills_before_host_prepare(
            &c.config,
            spec.gemini_root.as_deref(),
        )
        .await;
        self.remove_legacy_timeout_before_host_prepare(&c.config, spec.gemini_root.as_deref())
            .await;
        let inst_id = c.config.instance_id();
        let born_epoch = self.current_command_epoch(&inst_id);
        let bundle = self
            .spawn_ready_host_bundle(
                c,
                spec.key,
                spec.gemini_root,
                spec.app_data_dir,
                spec.account,
                spec.dangerously_skip_permissions,
                spec.auto_compact_override,
            )
            .await?;
        Ok(PrewarmedAcpClient {
            bundle,
            effective_cwd: spec.effective_cwd,
            born_epoch,
        })
    }

    /// 统一准备共享宿主分组键、前置幂等对账（本机 NTFS Junction 与受管 Hooks）与 Skills/MCP 指纹；
    /// `drain_stale_active == true` 且池中旧 `Active` 宿主指纹已过旧时温和标为 `Draining`。
    /// 供 `acquire_shared_host` 与 `warm_host_for_conversation` 共用。
    async fn prepare_host_key_and_fingerprint(
        &self,
        c: &Conversation,
        create_new: bool,
        drain_stale_active: bool,
    ) -> anyhow::Result<(HostLaunchSpec, String)> {
        let spec = self.resolve_host_launch_spec(c, create_new).await?;
        // OPT-015：在指纹计算与复用/冷启动前先完成本机外部 NTFS Junction 幂等对账，
        // 若 `skills.json` 发生增量更新，紧随的指纹比对会自然感知并温和 Draining 旧宿主换代。
        self.reconcile_local_junction_skills_before_host_prepare(
            &c.config,
            spec.gemini_root.as_deref(),
        )
        .await;
        self.remove_legacy_timeout_before_host_prepare(&c.config, spec.gemini_root.as_deref())
            .await;
        // 用户要求（2026-12-08，方案 A）：每次获取宿主前做毫秒级只读元数据指纹比对，
        // 若磁盘上 Skills 或 MCP 配置已变动，先温和 Draining 旧宿主（不打断运行中父会话）再按需拉起最新宿主；
        // AGY-018 独立附属分叉宿主走 `drain_stale_active = false`，严禁触碰或降级同 `HostKey` 原 `Active` 宿主。
        let skills_mcp_fingerprint = if let Some(root) = spec.gemini_root.clone() {
            let trimmed_cwd = c.cwd.trim();
            let ws = (!trimmed_cwd.is_empty()).then(|| PathBuf::from(trimmed_cwd));
            tokio::task::spawn_blocking(move || {
                local_store::compute_skills_mcp_fingerprint(Some(&root), ws.as_deref())
            })
            .await
            .unwrap_or_default()
        } else {
            String::new()
        };
        if drain_stale_active && !skills_mcp_fingerprint.is_empty() {
            self.acp_pool.drain_stale_fingerprint_hosts(
                &spec.key,
                &skills_mcp_fingerprint,
                "skills_or_mcp_changed",
            );
        }
        Ok((spec, skills_mcp_fingerprint))
    }

    /// 构造与给定分组物料绑定的共享宿主冷启动任务（供 `acquire_shared_host` 与 `warm_host_for_conversation` 共用）。
    fn spawn_host_bundle_task(
        self: &Arc<Self>,
        c: &Conversation,
        spec: &HostLaunchSpec,
        check_accepting: bool,
    ) -> impl std::future::Future<Output = anyhow::Result<acp_pool::ReadyHostBundle>> + use<> {
        let service = self.clone();
        let conv = c.clone();
        let k = spec.key.clone();
        let gr = spec.gemini_root.clone();
        let app_data_dir = spec.app_data_dir;
        let acc = spec.account.clone();
        let dangerously_skip_permissions = spec.dangerously_skip_permissions;
        let ov = spec.auto_compact_override.clone();
        async move {
            if check_accepting {
                anyhow::ensure!(service.is_accepting(), "服务正在关闭，跳过宿主预热");
            }
            let bundle = service
                .spawn_ready_host_bundle(
                    &conv,
                    k,
                    gr,
                    app_data_dir,
                    acc,
                    dangerously_skip_permissions,
                    ov,
                )
                .await?;
            if check_accepting && !service.is_accepting() {
                bundle.client.close().await;
                anyhow::bail!("服务正在关闭，回收刚预热的宿主");
            }
            Ok(bundle)
        }
    }

    /// 按会话/目标规格在共享 `AcpPool` 中预热匹配的 `agy acp` 宿主（不绑定会话、不触碰 `.db` 锁）。
    /// `exclude_native_dirty` 非空时（历史编辑预热），跳过曾加载过该 `native_id` 的旧宿主且不提前降级，
    /// 确保池中提前就绪一个 `/rewind` 后可直接零毫秒接管的干净宿主；任一失败均静默返回 `Unavailable`。
    async fn warm_host_for_conversation(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
        exclude_native_dirty: Option<&str>,
    ) -> crate::session_warm::WarmOutcome {
        use crate::session_warm::{WarmOutcome, WarmSkipReason};

        let Ok((spec, skills_mcp_fingerprint)) = self
            .prepare_host_key_and_fingerprint(c, create_new, true)
            .await
        else {
            return WarmOutcome::skipped(WarmSkipReason::Unavailable);
        };
        if spec.effective_cwd.trim().is_empty()
            || (c.config.is_local() && !Path::new(c.cwd.trim()).is_dir())
        {
            return WarmOutcome::skipped(WarmSkipReason::MissingProject);
        }
        let warm_result = self
            .acp_pool
            .warm_host_if_absent(
                spec.key.clone(),
                &skills_mcp_fingerprint,
                exclude_native_dirty,
                || self.spawn_host_bundle_task(c, &spec, true),
            )
            .await;
        match warm_result {
            Ok(acp_pool::WarmHostResult::Warmed) => WarmOutcome::warmed(),
            Ok(acp_pool::WarmHostResult::AlreadyWarm) => WarmOutcome::already_warm(),
            Err(_) => WarmOutcome::skipped(WarmSkipReason::Unavailable),
        }
    }

    /// 供 `cmd_edit_message` 在启动 `/rewind` 并行 `prewarm_acp_client` 前判定池中是否已存在（或正在启动）
    /// 匹配当前最终分组规格且未加载过目标 `native_id` 的干净共享宿主；命中时可跳过冗余进程并在回退后直接复用。
    pub(super) async fn has_clean_host_for_edit(&self, c: &Conversation, create_new: bool) -> bool {
        let Ok((spec, _)) = self
            .prepare_host_key_and_fingerprint(c, create_new, true)
            .await
        else {
            return false;
        };
        let dirty = (!c.native_id.is_empty()).then_some(c.native_id.as_str());
        self.acp_pool
            .touch_or_has_clean_active_or_starting_host(&spec.key, dirty)
    }

    /// 跨后端统一预热（已有 Antigravity 会话）：不持有 `thread_lock`，不绑定具体会话也不触碰 `.db` 锁，
    /// 复用与 Claude 一致的空闲、非只读、外部占用静默跳过契约，并按 `HostKey` 预热共享 `AcpHost`。
    /// 当 `payload.intent == "edit"` 时按编辑意图校验可编辑前提（空 `native_id`、未确认队列、待处理审批静默跳过）
    /// 并跳过曾加载过本会话 `native_id` 的旧宿主以预热干净宿主。
    pub(super) async fn warm_session_for_thread(
        self: &Arc<Self>,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use crate::session_warm::{WarmIntent, WarmOutcome, WarmSkipReason, parse_warm_intent};

        authorization.check().await?;
        let c = self.conversation(id).await?;
        let inst_id = c.config.instance_id();
        let respond = |outcome: WarmOutcome| outcome.into_json(Some(id), Some(&inst_id));
        let is_edit = parse_warm_intent(payload) == WarmIntent::Edit;
        if is_edit && c.is_side() {
            return Ok(respond(WarmOutcome::skipped(WarmSkipReason::Unsupported)));
        }
        if c.deleted
            || c.active()
            || c.compacting()
            || self.deletions.barrier(&inst_id, &c.native_id).is_err()
            || c.side.as_ref().and_then(|s| s.readonly_reason()).is_some()
        {
            return Ok(respond(WarmOutcome::skipped(WarmSkipReason::NotIdle)));
        }
        if is_edit {
            let has_unconfirmed = crate::queue_input::has_unconfirmed_message_state(
                c.remote_queue.messages.iter().map(|m| m.state.as_str()),
            );
            let has_pending_requests = self
                .requests
                .lock()
                .await
                .get(id)
                .is_some_and(|r| !r.is_empty());
            if c.native_id.is_empty() || has_unconfirmed || has_pending_requests {
                return Ok(respond(WarmOutcome::skipped(WarmSkipReason::NotIdle)));
            }
        }
        let want_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
        if !is_edit
            && let Some(existing) = self.runtimes.lock().await.get(id).cloned()
            && existing.client.is_live()
            && existing.client.is_healthy_for_pool()
            && existing.dangerously_skip_permissions == want_skip
            && existing
                .host
                .as_ref()
                .is_none_or(|h| !h.requires_idle_migration())
        {
            existing.touch_activity();
            return Ok(respond(WarmOutcome::already_warm()));
        }
        if !c.native_id.is_empty()
            && let Err(err) = self.ensure_not_externally_occupied(&c).await
        {
            let is_conflict = err
                .downcast_ref::<ApiError>()
                .is_some_and(|api| api.status_code() == 409);
            let reason = if is_conflict {
                WarmSkipReason::HeldElsewhere
            } else {
                WarmSkipReason::Unavailable
            };
            return Ok(respond(WarmOutcome::skipped(reason)));
        }
        let exclude_native = (is_edit && !c.native_id.is_empty()).then_some(c.native_id.as_str());
        let create_new = c.native_id.is_empty() || (is_edit && c.turns.len() <= 1);
        let outcome = self
            .warm_host_for_conversation(&c, create_new, exclude_native)
            .await;
        Ok(respond(outcome))
    }

    /// 跨后端统一预热（新建 / 待切换目标 Antigravity 宿主）：要求已选定本机项目目录（无项目新建会在创建时
    /// 分配随机临时目录无法对齐 `HostKey`，静默跳过），与 `create_in` 共用权限解析与共享宿主池。
    pub(crate) async fn warm_target_in(
        self: &Arc<Self>,
        config: EnvConfig,
        cwd: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        use crate::session_warm::{WarmOutcome, WarmSkipReason};

        let _lifecycle = self.lifecycle_gate.read().await;
        anyhow::ensure!(
            self.is_accepting(),
            "远程服务正在关闭，Antigravity 操作尚未派发"
        );
        if self.storage_failed.load(Ordering::Acquire) {
            return Err(error(
                503,
                "Antigravity 业务数据保存失败，已暂停新操作；请检查磁盘后退出并重新启动 Elves",
            ));
        }
        authorization.check().await?;
        let inst_id = config.instance_id();
        let respond = |outcome: WarmOutcome| outcome.into_json(None, Some(&inst_id));
        if cwd.trim().is_empty() || (config.is_local() && !Path::new(cwd).is_dir()) {
            return Ok(respond(WarmOutcome::skipped(
                WarmSkipReason::MissingProject,
            )));
        }
        if crate::instances::validate_instance_env_config(&config).is_err() {
            return Ok(respond(WarmOutcome::skipped(WarmSkipReason::Unavailable)));
        }
        let Ok(linux_cwd) = Self::linux_cwd(&config, cwd).await else {
            return Ok(respond(WarmOutcome::skipped(WarmSkipReason::Unavailable)));
        };
        let (_, temp_conv) =
            self.prepare_pending_create_conversation(&config, cwd, &linux_cwd, payload, now_ms());
        let outcome = self
            .warm_host_for_conversation(&temp_conv, true, None)
            .await;
        Ok(respond(outcome))
    }

    /// 判断分叉源会话是否处于活跃、压缩中、待审批/提问、持未落定原生后台等待或运行中后台任务态。
    ///
    /// 用户要求（AGY-018）：命中任一忙态时禁止在父会话所在共享 `agy acp` 宿主进程内直接执行 `session/fork`
    /// （规避上游 `fork.CancelInheritedWork` 浅拷贝原地改写共享步骤状态），必须切走独立附属分叉宿主。
    pub(super) async fn fork_source_requires_isolated_host(&self, conv: &Conversation) -> bool {
        // 先确保冷会话正文已加载，防止 `has_pending_native_wait()` 与末轮 `inProgress` 判定因懒加载空转漏检。
        let _ = conv.turns.as_arcs();
        if conv.active() || conv.compacting() || conv.has_pending_native_wait() {
            return true;
        }
        if self
            .requests
            .lock()
            .await
            .get(&conv.id)
            .is_some_and(|map| !map.is_empty())
        {
            return true;
        }
        let live_rt = self
            .runtimes
            .lock()
            .await
            .get(&conv.id)
            .filter(|rt| rt.client.is_live() && rt.native_session_id == conv.native_id)
            .cloned();
        if let Some(rt) = live_rt
            && (self.has_live_tracked_background_tasks(&conv.id)
                || rt.has_pending_elicitation()
                || rt.has_in_flight_requests().await)
        {
            return true;
        }
        false
    }

    /// 供 `sides::create_side_thread` 与 `turn_dispatch::fork_thread` 在持有 `discover:<inst_id>` 锁后复用：
    /// 若锁前判定源会话空闲而复用了共享宿主，加锁后二次复核源会话若已变忙，
    /// 立即释放原共享宿主预占位（不降级原 `Active` 宿主）并切换为独立附属分叉宿主；返回是否发生了切换。
    pub(super) async fn switch_to_isolated_fork_host_if_source_became_busy(
        self: &Arc<Self>,
        latest_source: &Conversation,
        source_busy: &mut bool,
        reservation: &mut Option<acp_pool::HostSlotReservation>,
        effective_cwd: &mut String,
    ) -> anyhow::Result<bool> {
        if *source_busy {
            return Ok(false);
        }
        if !self.fork_source_requires_isolated_host(latest_source).await {
            return Ok(false);
        }
        // 先释放锁前共享宿主预占位，再开辟独立附属分叉宿主，避免误占原 Active 宿主槽位；
        // 使用 Box::pin 避免嵌套 acquire_shared_host 放大外层 command() Future 栈帧。
        drop(reservation.take());
        let (isolated_res, isolated_cwd, _) = Box::pin(self.acquire_shared_host(
            latest_source,
            HostAcquireIntent::for_fork(true),
            None,
        ))
        .await?;
        *reservation = Some(isolated_res);
        *effective_cwd = isolated_cwd;
        *source_busy = true;
        Ok(true)
    }

    /// 从共享 `AcpPool` 获取或冷启动匹配的宿主并预占槽位，返回 `(reservation, effective_cwd, cold_start)`。
    /// 通过强类型 `HostAcquireIntent` 在编译期约束 `create_new`、`isolated_auxiliary_host`、
    /// `exclude_native_dirty` 与 `avoid_attached_native` 的唯一合法组合。
    pub(super) async fn acquire_shared_host(
        self: &Arc<Self>,
        c: &Conversation,
        intent: HostAcquireIntent<'_>,
        prewarmed: Option<PrewarmedAcpClient>,
    ) -> anyhow::Result<(acp_pool::HostSlotReservation, String, bool)> {
        let isolated_aux = intent.isolated_auxiliary_host();
        let (spec, skills_mcp_fingerprint) = self
            .prepare_host_key_and_fingerprint(c, intent.create_new(), !isolated_aux)
            .await?;
        let prewarmed_epoch = prewarmed.as_ref().map(|p| p.born_epoch);
        let prewarmed_bundle = prewarmed.map(|p| p.bundle);
        let (reservation, cold_start) = if isolated_aux {
            if let Some(bundle) = prewarmed_bundle {
                bundle.client.close().await;
            }
            // 用户要求（AGY-018）：独立附属分叉宿主不计入常态 Active 宿主预驱逐，
            // 即使同实例已满 4 个宿主也直接放行，严禁降级或踢掉父会话正在运行的原 Active 宿主。
            Box::pin(
                self.acp_pool
                    .spawn_isolated_auxiliary_host(|| self.spawn_host_bundle_task(c, &spec, false)),
            )
            .await?
        } else {
            // 用户要求（2026-12-28 OPT-046 决策 3B）：即将为新不同 HostKey 冷启动宿主且池中无直接可复用的
            // 同 Key Active 宿主时，若同实例存活宿主数已达常态热待机上限（4），优先同步关闭 0 会话空宿主，
            // 其次解绑“全部挂载会话均非 busy、非 pinned 且安静满 30s”的最久空闲热待机宿主并关闭；
            // 若现有宿主全部含 busy / < 30s / pinned 会话，必须直接放行新建，严禁返回 503 阻断并发。
            if !self.acp_pool.has_reusable_active_host(
                &spec.key,
                intent.exclude_native_dirty(),
                intent.avoid_attached_native(),
            ) {
                Box::pin(self.reclaim_standby_hosts_before_acquire(&spec.key, &c.id)).await;
            }
            Box::pin(self.acp_pool.acquire_or_spawn_for_session(
                spec.key.clone(),
                intent.exclude_native_dirty(),
                intent.avoid_attached_native(),
                prewarmed_bundle,
                || self.spawn_host_bundle_task(c, &spec, false),
            ))
            .await?
        };
        // OPT-061（复验 Carbon #3 / Neon P1）：仅真实冷启创建者（或已记录 `spawned_client_epochs`）才落位 `host_command_epochs`，
        // `cold_start == false` 复用的 follower 绝不用外层新代次覆盖或洗白旧宿主。
        if cold_start {
            let fallback_epoch = if !isolated_aux && let Some(pw_epoch) = prewarmed_epoch {
                pw_epoch
            } else {
                self.current_command_epoch(&c.config.instance_id())
            };
            self.register_host_command_epoch_if_absent(reservation.host(), fallback_epoch);
        }
        if !skills_mcp_fingerprint.is_empty() {
            reservation
                .host()
                .init_skills_mcp_fingerprint_if_unset(skills_mcp_fingerprint);
        }
        Ok((reservation, spec.effective_cwd, cold_start))
    }

    /// 在已预占槽位的共享 `AcpHost` 上绑定会话（`session/new` / `session/resume` / `session/load`），
    /// 并返回统一挂载事务 `PendingRuntimeMount`：调用方须经 `install()` 完成入表起泵或经 `abort_and_close()` 显式关闭；
    /// 任意 `.await` 提前返回或任务取消时，由内部 `CommittedSessionGuard::drop` 自动发 `session/close` + 按令牌 `detach`。
    pub(super) async fn bind_session_on_host(
        self: &Arc<Self>,
        reservation: acp_pool::HostSlotReservation,
        effective_cwd: &str,
        c: &Conversation,
        create_new: bool,
        cold_start: bool,
        epochs: RuntimeBindEpochs,
    ) -> anyhow::Result<PendingRuntimeMount> {
        let RuntimeBindEpochs {
            version_epoch_before,
            command_epoch_before,
        } = epochs;
        let host = reservation.host().clone();
        // 优先从 `spawned_client_epochs` 落位物理进程真实冷启诞生代次；仅单测直接注入绕过 spawn 时以 `command_epoch_before` 兜底。
        self.register_host_command_epoch_if_absent(&host, command_epoch_before);
        let client = host.client.clone();
        let init = host.init.clone();
        let auth = host.auth.clone();
        let gemini_root = host.gemini_root.clone();
        let app_data_dir = host.key.app_data_dir;
        let account = host.account.clone();
        let dangerously_skip_permissions = host.key.dangerously_skip_permissions;

        // 侧边会话恢复必须走 session/resume 或 session/load 并强制重注入 _meta.antigravity.systemPrompt.append；
        // 严禁侧边退化为 session/new 或在不支持 systemPrompt.append 的旧 CLI 上无边界恢复。
        let side_system_prompt = if let Some(side) = &c.side {
            if create_new || c.native_id.is_empty() {
                return Err(error(409, "侧边会话缺少有效原生身份，无法恢复上下文"));
            }
            if !projection::supports_system_prompt_append(&init) {
                return Err(error(
                    409,
                    "当前 Antigravity CLI 版本不支持侧边会话所需的 ACP systemPrompt.append 能力，无法安全恢复侧边会话",
                ));
            }
            Some(
                self.resolve_side_system_prompt(
                    &c.config,
                    &c.cwd,
                    gemini_root.clone(),
                    side.parent_native_id(),
                )
                .await,
            )
        } else {
            None
        };
        let inst_id = c.config.instance_id();
        let is_new_session = create_new || c.native_id.is_empty();
        // 恢复已有原生会话前先登记启动过渡租约并预先挂载路由通道（避免 session/load 大量历史回放撑爆早到帧缓冲）。
        // `PreAttachGuard` 声明于参数 `reservation` 之后，按 Rust 逆序 Drop 必先于 `HostSlotReservation::drop` 执行：
        // 若 `session/resume` / `session/load` 期间遭取消或 504 超时（服务端可能已打开并握住 `presence/<nid>.lock`），
        // 守卫先在 `pending_slots >= 1` 窗口内登记临时附着槽位，再于不可取消后台任务中持租约发 `session/close` + 按令牌解绑。
        struct PreAttachGuard {
            pool: Arc<acp_pool::AcpPool>,
            host: Arc<acp_pool::AcpHost>,
            thread_id: String,
            native_id: String,
            attach_token: u64,
            lease: Option<OwnedSessionLease>,
            may_have_opened: bool,
            disarmed: bool,
        }
        impl PreAttachGuard {
            fn disarm(&mut self) -> Option<OwnedSessionLease> {
                self.disarmed = true;
                self.lease.take()
            }
        }
        impl Drop for PreAttachGuard {
            fn drop(&mut self) {
                if self.disarmed || self.native_id.is_empty() {
                    return;
                }
                if !self.may_have_opened || !self.host.client.is_live() {
                    self.host
                        .client
                        .detach_session_if_token(&self.native_id, Some(self.attach_token));
                    return;
                }
                let inserted = self.host.register_closing_attach(
                    &self.native_id,
                    &self.thread_id,
                    self.attach_token,
                );
                if !inserted {
                    self.host
                        .client
                        .detach_session_if_token(&self.native_id, Some(self.attach_token));
                    return;
                }
                self.pool.spawn_close_and_detach_session(
                    self.host.clone(),
                    self.native_id.clone(),
                    self.attach_token,
                    self.lease.take(),
                );
            }
        }
        let mut startup_lease: Option<OwnedSessionLease> = None;
        let mut pre_attached = if !is_new_session {
            let lease =
                self.acquire_owned_session_lease(&inst_id, &c.native_id, Some(&c.id), "starting");
            host.record_loaded_native(&c.native_id);
            let attached = client.attach_session(&c.native_id);
            let token = attached.attach_token;
            Some((
                attached,
                PreAttachGuard {
                    pool: self.acp_pool.clone(),
                    host: host.clone(),
                    thread_id: c.id.clone(),
                    native_id: c.native_id.clone(),
                    attach_token: token,
                    lease,
                    may_have_opened: true,
                    disarmed: false,
                },
            ))
        } else {
            None
        };

        let setup_res = async {
            let setup = if is_new_session {
                let _stage = crate::send_timing::stage("agyAcpSessionNewMs");
                client.session_new(effective_cwd).await?
            } else {
                let resume_res = {
                    let _stage = crate::send_timing::stage("agyAcpSessionResumeMs");
                    client
                        .session_open(
                            acp::SessionOpenMethod::Resume,
                            &c.native_id,
                            effective_cwd,
                            side_system_prompt.as_deref(),
                        )
                        .await
                };
                match resume_res {
                    Ok(res) => res,
                    // agy 1.5.20/1.5.23 对未知 sessionId 及跨应用会话统一返回标准 -32002（404），
                    // 登录态失效返回 -32000（401），传输写入失败（DispatchFailure）或超时/断管（503/504）说明管道不可用或服务端可能已打开会话：
                    // 均不得再回退发一次 `session/load`（避免二次等待、二次误派发或覆盖 `may_have_opened` 清理判定）。
                    Err(err)
                        if acp::is_session_not_found(&err)
                            || acp::needs_login(&err)
                            || err
                                .downcast_ref::<crate::service_transport::DispatchFailure>()
                                .is_some()
                            || err
                                .downcast_ref::<ApiError>()
                                .is_some_and(|e| matches!(e.status_code(), 503 | 504)) =>
                    {
                        return Err(err);
                    }
                    Err(_) => {
                        let _stage = crate::send_timing::stage("agyAcpSessionLoadMs");
                        client
                            .session_open(
                                acp::SessionOpenMethod::Load,
                                &c.native_id,
                                effective_cwd,
                                side_system_prompt.as_deref(),
                            )
                            .await?
                    }
                }
            };
            let tier = projection::extract_tier(&auth).or_else(|| projection::extract_tier(&setup));
            Ok::<_, anyhow::Error>((setup, tier))
        }
        .await;
        let (setup, tier) = match setup_res {
            Ok((setup, tier)) => {
                if pre_attached.is_none()
                    && let Some(new_nid) = setup["sessionId"].as_str().filter(|s| !s.is_empty())
                {
                    let owner_tid = if c.id.starts_with("antigravity-pending-") {
                        format!("antigravity-{new_nid}")
                    } else {
                        c.id.clone()
                    };
                    startup_lease = self.acquire_owned_session_lease(
                        &inst_id,
                        new_nid,
                        Some(&owner_tid),
                        "starting",
                    );
                }
                (setup, tier)
            }
            Err(err) => {
                // 若收到明确的服务端拒绝（非 503/504 超时或断管）或根本未写出管道，则确认未打开会话，无需多发 `session/close`；
                // 504/503 或不确定状态保留 `may_have_opened = true`，由 `PreAttachGuard::drop` 自动补发 `session/close`。
                let definitely_not_opened = acp::is_session_not_found(&err)
                    || acp::needs_login(&err)
                    || err
                        .downcast_ref::<crate::service_transport::DispatchFailure>()
                        .is_some_and(|d| !d.dispatched)
                    || err
                        .downcast_ref::<ApiError>()
                        .is_some_and(|e| e.status_code() != 503 && e.status_code() != 504);
                if definitely_not_opened && let Some((_, guard)) = pre_attached.as_mut() {
                    guard.may_have_opened = false;
                }
                drop(pre_attached);
                if let Some(account) = &account
                    && acp::needs_login(&err)
                {
                    self.update_quota_identity(&c.config, Some((&account.scope, None, None, true)))
                        .await;
                }
                // 共享宿主模式下绝不因单会话 resume/new 失败杀掉整棵共享进程树（Drop reservation 自动释放预占位）；
                // 若遇到未登录 401 或写入任务已断链（writer_broken），立即将宿主标为 Draining 促使换代退出。
                if acp::needs_login(&err) {
                    self.acp_pool.drain_host(&host, "auth_required");
                } else if host.client.is_writer_broken() {
                    self.acp_pool.drain_host(&host, "writer_broken");
                }
                return Err(err);
            }
        };

        // `session/new` / `session/resume` / `session/load` 已在共享宿主上打开会话并持有 `presence/<nid>.lock`：
        // 必须早于 `remember_quota_login().await` 立即完成 `attach_session + commit_guarded` 登记，
        // 确保后续任何 `.await` 遭遇请求取消时由 `CommittedSessionGuard::drop` 自动发 `session/close` 释放锁。
        let native_session_id = setup["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| c.native_id.clone());
        let owner_tid = if c.id.starts_with("antigravity-pending-") && !native_session_id.is_empty()
        {
            format!("antigravity-{native_session_id}")
        } else {
            c.id.clone()
        };
        let attached = match pre_attached {
            Some((attached, mut guard)) if native_session_id == c.native_id => {
                startup_lease = guard.disarm();
                attached
            }
            Some((_, mut guard)) => {
                guard.may_have_opened = false;
                drop(guard);
                if startup_lease.is_none() && !native_session_id.is_empty() {
                    startup_lease = self.acquire_owned_session_lease(
                        &inst_id,
                        &native_session_id,
                        Some(&owner_tid),
                        "starting",
                    );
                }
                client.attach_session(&native_session_id)
            }
            None => client.attach_session(&native_session_id),
        };
        let acp::AttachedSession {
            attach_token,
            mut channels,
            order,
            last_activity_ms,
        } = attached;
        let (committed_host, commit_guard) = reservation.commit_guarded(
            &self.acp_pool,
            &native_session_id,
            &owner_tid,
            attach_token,
            startup_lease,
        );
        if let Some(account) = &account {
            let _stage = crate::send_timing::stage("agyQuotaRememberMs");
            self.remember_quota_login(&c.config, &account.scope, &client, tier.as_ref())
                .await;
        }
        // 仅当本次是默认 CLI 数据目录的全新冷启宿主（cold_start，排除 Desktop/IDE 专属 app_data_dir）
        // 且版本代次未发生失效时，在非阻塞抢占 catalog 锁后顺手回填目录缓存，
        // 避免 Desktop/IDE 登录态污染 CLI 账号视图或旧复用宿主覆盖强刷探测。
        if cold_start
            && matches!(app_data_dir, None | Some("antigravity-cli"))
            && self
                .quota_version_epoch
                .load(std::sync::atomic::Ordering::Acquire)
                == version_epoch_before
        {
            let models = projection::normalize_models_from_setup(&setup);
            if models["data"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
            {
                let inst_id = c.config.instance_id();
                let gate = self.lock(&format!("catalog:{inst_id}")).await;
                if let Ok(_guard) = gate.try_lock() {
                    let supports_session_fork = projection::supports_session_fork(&init);
                    let supports_fork_history = projection::supports_session_fork_at_turn(&init);
                    let supports_side_threads = projection::supports_side_threads(&init);
                    let new_agent_version = init["agentInfo"]["version"]
                        .as_str()
                        .filter(|v| !v.is_empty());
                    // OPT-061（MUST-2）：活跃宿主启动观测到外部升级 CLI 版本变更时，立即清理旧版本内存与磁盘命令缓存。
                    let prev_version_mismatch = {
                        let cat_prev =
                            self.catalog_store
                                .get_any(&inst_id)
                                .await
                                .and_then(|(c, _)| {
                                    c.agent_info["version"]
                                        .as_str()
                                        .filter(|v| !v.is_empty())
                                        .map(str::to_owned)
                                });
                        let cmd_prev = self
                            .instance_command_catalogs
                            .lock()
                            .await
                            .get(&inst_id)
                            .and_then(|c| c.agent_version.clone());
                        new_agent_version.is_some_and(|new_ver| {
                            cat_prev.as_deref().is_some_and(|old| old != new_ver)
                                || cmd_prev.as_deref().is_some_and(|old| old != new_ver)
                        })
                    };
                    if prev_version_mismatch && let Some(new_ver) = new_agent_version {
                        // OPT-061（第 3 轮 MUST-3）：观测到外部升级 CLI 版本变更时走版本升级失效通道，
                        // 仅推进版本水线不推进非版本水线，允许所有存活的同版本新宿主（含并发冷启、复用与分叉/侧边）自动对齐不自锁。
                        self.invalidate_instance_command_caches_for_version_upgrade(
                            &inst_id, new_ver,
                        )
                        .await;
                    }
                    let account_scope_hash = account
                        .as_ref()
                        .filter(|acc| !acc.signed_out)
                        .map(|acc| Self::hash_account_scope(&acc.scope));
                    let cached = CachedCatalog {
                        models,
                        tier: tier.clone(),
                        agent_info: init["agentInfo"].clone(),
                        supports_session_fork,
                        supports_fork_history,
                        supports_side_threads,
                    };
                    self.catalog_store
                        .commit_fresh_if(
                            &inst_id,
                            || {
                                self.quota_version_epoch
                                    .load(std::sync::atomic::Ordering::Acquire)
                                    == version_epoch_before
                            },
                            cached,
                            |cat| {
                                crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
                                    &inst_id,
                                    "antigravity",
                                    &cat.models,
                                    crate::model_catalog_cache::PersistedCatalogExtras {
                                        tier: cat.tier.clone(),
                                        agent_info: cat.agent_info.clone(),
                                        supports_session_fork: Some(cat.supports_session_fork),
                                        supports_side_threads: Some(cat.supports_side_threads),
                                    },
                                )
                                .map(|rec| {
                                    let rec = rec.with_account_scope_hash(account_scope_hash);
                                    if prev_version_mismatch {
                                        rec.without_command_inheritance()
                                    } else {
                                        rec
                                    }
                                })
                            },
                        )
                        .await;
                    {
                        let mut fork_map = self.fork_support.lock().await;
                        if self
                            .quota_version_epoch
                            .load(std::sync::atomic::Ordering::Acquire)
                            == version_epoch_before
                        {
                            fork_map.insert(inst_id.clone(), supports_session_fork);
                        }
                    }
                    {
                        let mut fork_history_map = self.fork_history_support.lock().await;
                        if self
                            .quota_version_epoch
                            .load(std::sync::atomic::Ordering::Acquire)
                            == version_epoch_before
                        {
                            fork_history_map.insert(inst_id.clone(), supports_fork_history);
                        }
                    }
                    {
                        let mut side_map = self.side_support.lock().await;
                        if self
                            .quota_version_epoch
                            .load(std::sync::atomic::Ordering::Acquire)
                            == version_epoch_before
                        {
                            side_map.insert(inst_id, supports_side_threads);
                        }
                    }
                }
            }
        }

        // load/resume 返回前的历史回放属于恢复过程，不能被下一次发送误认成接收证据；
        // 但握手期随 session/new/load/resume 到达的 available_commands_update 属于最新能力宣告，必须截留保存。
        let initial_commands = drain_available_commands_updates(&mut channels.updates, false);

        let prompt_caps = projection::PromptCapabilities::from_initialize(&init);
        let supports_steering = projection::supports_prompt_steering(&init);
        let has_own_turns = c.turns.iter().any(|t| !is_inherited_turn(t));
        let receipt_source = gemini_root.and_then(|root| {
            input_receipt::Source::new(
                root,
                app_data_dir.unwrap_or("antigravity-cli"),
                &native_session_id,
                create_new
                    || c.native_id.is_empty()
                    || (!has_own_turns && c.local_transcript_len == 0),
            )
        });
        let initial_acp_mode = ActiveRuntime::normalize_active_acp_mode(
            extract_setup_current_mode(&setup).or_else(|| {
                (!dangerously_skip_permissions)
                    .then_some(c.permission_mode.as_deref())
                    .flatten()
            }),
        );
        let runtime = Arc::new(ActiveRuntime {
            client: client.clone(),
            host: Some(committed_host),
            attach_token,
            order,
            last_activity_ms,
            native_session_id,
            receipt_source,
            initialize_result: init,
            supports_image: prompt_caps.image,
            supports_audio: prompt_caps.audio,
            supports_embedded_context: prompt_caps.embedded_context,
            supports_steering,
            dangerously_skip_permissions,
            active_acp_mode: std::sync::RwLock::new(initial_acp_mode),
        });
        let effective_command_epoch = self
            .resolve_effective_command_epoch_for_host(
                &inst_id,
                Some(&host),
                &runtime,
                command_epoch_before,
            )
            .unwrap_or(command_epoch_before);
        Ok(PendingRuntimeMount {
            runtime,
            setup,
            channels,
            initial_commands,
            command_epoch: effective_command_epoch,
            commit_guard,
        })
    }

    /// 供 `fork_thread` 与 `sides::create_side_thread` 共用：将 `session/fork` 返回的新原生会话
    /// 统一登记到共享宿主并封装为 `PendingRuntimeMount` 事务，避免在多处手写 `attach + commit_guarded + ActiveRuntime`。
    pub(super) async fn commit_forked_session_mount(
        self: &Arc<Self>,
        req: ForkedSessionMountRequest<'_>,
    ) -> PendingRuntimeMount {
        let ForkedSessionMountRequest {
            reservation,
            config,
            new_native_id,
            new_id,
            setup,
            startup_lease,
            command_epoch_before,
        } = req;
        let inst_id = config.instance_id();
        let host = reservation.host().clone();
        self.register_host_command_epoch_if_absent(&host, command_epoch_before);
        let client = host.client.clone();
        let init = host.init.clone();
        let auth = host.auth.clone();
        let gemini_root = host.gemini_root.clone();
        let app_data_dir = host.key.app_data_dir;
        let account = host.account.clone();
        let dangerously_skip_permissions = host.key.dangerously_skip_permissions;

        let attached = client.attach_session(&new_native_id);
        let acp::AttachedSession {
            attach_token,
            mut channels,
            order,
            last_activity_ms,
        } = attached;
        let (committed_host, commit_guard) = reservation.commit_guarded(
            &self.acp_pool,
            &new_native_id,
            new_id,
            attach_token,
            startup_lease,
        );
        let tier = projection::extract_tier(&auth).or_else(|| projection::extract_tier(&setup));
        if let Some(account) = &account {
            self.remember_quota_login(config, &account.scope, &client, tier.as_ref())
                .await;
        }
        let initial_commands = drain_available_commands_updates(&mut channels.updates, false);
        let prompt_caps = projection::PromptCapabilities::from_initialize(&init);
        let supports_steering = projection::supports_prompt_steering(&init);
        let receipt_source = gemini_root.and_then(|root| {
            input_receipt::Source::new(
                root,
                app_data_dir.unwrap_or("antigravity-cli"),
                &new_native_id,
                // 实测 `agy acp` `session/fork` 创建的新会话在发出首条新消息前尚未生成 `transcript_full.jsonl`。
                true,
            )
        });
        let initial_acp_mode =
            ActiveRuntime::normalize_active_acp_mode(extract_setup_current_mode(&setup));
        let runtime = Arc::new(ActiveRuntime {
            client,
            host: Some(committed_host),
            attach_token,
            order,
            last_activity_ms,
            native_session_id: new_native_id,
            receipt_source,
            initialize_result: init,
            supports_image: prompt_caps.image,
            supports_audio: prompt_caps.audio,
            supports_embedded_context: prompt_caps.embedded_context,
            supports_steering,
            dangerously_skip_permissions,
            active_acp_mode: std::sync::RwLock::new(initial_acp_mode),
        });
        let effective_command_epoch = self
            .resolve_effective_command_epoch_for_host(
                &inst_id,
                Some(&host),
                &runtime,
                command_epoch_before,
            )
            .unwrap_or(command_epoch_before);
        PendingRuntimeMount {
            runtime,
            setup,
            channels,
            initial_commands,
            command_epoch: effective_command_epoch,
            commit_guard,
        }
    }

    /// 从共享进程池复用或启动匹配的 `agy acp` 宿主并建/恢会话（可选接管预热 ACP 客户端），
    /// 返回尚未挂载监听泵的挂载事务，供新建会话在写入正式会话 ID 后再经 `install()` 绑定 `spawn_runtime_pumps`，
    /// 避免事件误投到临时 ID。
    pub(super) async fn start_runtime(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
        prewarmed: Option<PrewarmedAcpClient>,
    ) -> anyhow::Result<PendingRuntimeMount> {
        let version_epoch_before = self
            .quota_version_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let command_epoch_before = self.current_command_epoch(&c.config.instance_id());
        let intent = HostAcquireIntent::from_bind(c, create_new, prewarmed.is_some());
        let (reservation, effective_cwd, cold_start) =
            self.acquire_shared_host(c, intent, prewarmed).await?;
        crate::send_timing::set_cold_start(cold_start);
        self.bind_session_on_host(
            reservation,
            &effective_cwd,
            c,
            create_new,
            cold_start,
            RuntimeBindEpochs {
                version_epoch_before,
                command_epoch_before,
            },
        )
        .await
    }

    /// 确保目标会话已有活跃的 `agy acp` 会话绑定（优先复用同组共享宿主），并绑定更新和审批监听任务。
    pub(super) async fn ensure_runtime(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
    ) -> anyhow::Result<(Arc<ActiveRuntime>, Value)> {
        self.ensure_runtime_with_prewarm(c, create_new, None).await
    }

    pub(super) async fn ensure_runtime_with_prewarm(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
        prewarmed: Option<PrewarmedAcpClient>,
    ) -> anyhow::Result<(Arc<ActiveRuntime>, Value)> {
        self.ensure_runtime_inner(c, create_new, prewarmed, false)
            .await
    }

    pub(super) async fn ensure_runtime_inner(
        self: &Arc<Self>,
        c: &Conversation,
        create_new: bool,
        mut prewarmed: Option<PrewarmedAcpClient>,
        force_fresh_host: bool,
    ) -> anyhow::Result<(Arc<ActiveRuntime>, Value)> {
        let _ensure_stage = crate::send_timing::stage("agyEnsureRuntimeMs");
        if let Err(err) = self
            .deletions
            .barrier(&c.config.instance_id(), &c.native_id)
        {
            if let Some(p) = prewarmed.take() {
                p.bundle.client.close().await;
            }
            return Err(err);
        }
        let want_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
        let mut switched_permissions_runtime = false;
        // 克隆后立即释放表锁；后续切换启动参数会移除旧连接，不能在同一分支重复持锁。
        let existing = self.runtimes.lock().await.get(&c.id).cloned();
        if !create_new
            && !force_fresh_host
            && let Some(existing) = existing
            && existing.client.is_live()
        {
            let client_unhealthy = !existing.client.is_healthy_for_pool();
            if client_unhealthy && let Some(host) = &existing.host {
                self.acp_pool.drain_host(host, "writer_broken");
            }
            let host_draining = client_unhealthy
                || existing
                    .host
                    .as_ref()
                    .is_some_and(|h| h.requires_idle_migration());
            let need_switch_permissions = existing.dangerously_skip_permissions != want_skip;
            if (!need_switch_permissions && !host_draining) || c.active() {
                if let Some(p) = prewarmed.take() {
                    p.bundle.client.close().await;
                }
                crate::send_timing::set_cold_start(false);
                return Ok((existing, Value::Null));
            }
            // 切入或切出“无限制模式”（需调整 `--dangerously-skip-permissions`）、当前宿主写入器已断链，
            // 或当前共享宿主已进入 `Draining`（如实例压缩阈值变更、重新登录换代、延迟删除排空）：
            // 通过单一门禁 `try_detach_idle_runtime` 原子核对空闲不变量后摘除旧绑定并迁移至新一代 `Active` 宿主。
            let detach_reason = if need_switch_permissions {
                "permission_mode_restart"
            } else if client_unhealthy {
                "writer_broken_migrate"
            } else {
                "draining_host_migrate"
            };
            match self
                .try_detach_idle_runtime(
                    &c.id,
                    IdleDetachSpec {
                        expected_runtime: Some(&existing),
                        protect_unsettled_command: host_draining
                            && !need_switch_permissions
                            && !client_unhealthy,
                        lease_reason: detach_reason,
                    },
                    |_| true,
                    |_| true,
                )
                .await
            {
                IdleDetachOutcome::Busy => {
                    if let Some(p) = prewarmed.take() {
                        p.bundle.client.close().await;
                    }
                    crate::send_timing::set_cold_start(false);
                    return Ok((existing, Value::Null));
                }
                IdleDetachOutcome::NotMatched => {}
                IdleDetachOutcome::Detached {
                    runtime: old_rt,
                    closing_lease,
                    ..
                } => {
                    let _close_stage = crate::send_timing::stage("agyRuntimeReuseCloseMs");
                    let old_nid = old_rt.native_session_id.clone();
                    let inst_id = c.config.instance_id();
                    let _ = spawn_close_runtime_with_lease(
                        self.acp_pool.clone(),
                        old_rt,
                        closing_lease,
                        CloseRuntimeMode::SessionCloseThenClose,
                    )
                    .await;
                    if need_switch_permissions {
                        switched_permissions_runtime = true;
                        if !old_nid.is_empty() {
                            // 切入/切出无限制模式会在新权限组宿主上续聊；将曾加载过该会话的旧宿主标为 Draining，
                            // 避免用户随后再切回原权限模式时命中内存脏缓存。
                            self.acp_pool.drain_hosts_holding_native(
                                &inst_id,
                                &old_nid,
                                "permission_mode_switched",
                            );
                        }
                    }
                }
            }
        }
        if !create_new && !c.native_id.is_empty() {
            let _stage = crate::send_timing::stage("agyExternalOccupiedCheckMs");
            if let Err(err) = self.ensure_not_externally_occupied(c).await {
                if let Some(p) = prewarmed.take() {
                    p.bundle.client.close().await;
                }
                return Err(err);
            }
            // 冷启动恢复 ACP 连接前，若内存尚未缓存 `last_known_tail` 且非脏，先以 O(1) 有界尾读捕获精确 `step_index` 基线，
            // 防止 `deliver_queued` 等路径在 `sync_local_transcript_before_write` 前建连触发即时被动唤醒时回退到单水位比较。
            if !c.active()
                && !c.compacting()
                && !c.passive_wakeup.dirty_since_sync
                && c.passive_wakeup.last_known_tail.is_none()
            {
                let start_settle_gen = self.current_passive_settle_gen(&c.id);
                let snap = self.probe_passive_transcript_tail(&c.id).await;
                let mut saved = self.saved.lock().await;
                if let Some(conv) = saved.conversations.get_mut(&c.id).filter(|conv| {
                    !conv.deleted
                        && !conv.active()
                        && !conv.compacting()
                        && !conv.passive_wakeup.dirty_since_sync
                        && conv.passive_wakeup.last_known_tail.is_none()
                        && conv.native_id == c.native_id
                        && conv.edit_history_head == c.edit_history_head
                        && conv.rewound_transcript_len == c.rewound_transcript_len
                        && self.current_passive_settle_gen(&c.id) == start_settle_gen
                }) {
                    let prev_canonical = conv.passive_wakeup.effective_canonical_watermark(
                        conv.local_transcript_mtime_ms,
                        conv.local_transcript_len,
                    );
                    if matches!(
                        snap.state,
                        local_store::TranscriptTailState::IdleYielded
                            | local_store::TranscriptTailState::ActiveOrPending
                    ) {
                        conv.passive_wakeup
                            .record_observed_tail(&snap, prev_canonical, None);
                    } else if prev_canonical.is_some() {
                        // 冷启动预读返回 Unknown（如 WSL 停机 / 瞬时 9P 错误 / 超 1 MiB 尾行）时，
                        // 不得继续沿用 DB 遗留的旧轮水位当权威基线，立即失效旧水位并置脏维持 Fail-Closed。
                        conv.local_transcript_mtime_ms = 0;
                        conv.local_transcript_len = 0;
                        conv.passive_wakeup.dirty_since_sync = true;
                        conv.passive_wakeup.pre_dirty_baseline = None;
                        conv.passive_wakeup.allow_unbaselined_idle_capture = false;
                        conv.passive_wakeup.dirty_authorization_consumed = false;
                        conv.passive_wakeup.last_canonical_watermark = None;
                    }
                }
            }
        }
        let compatible_prewarm = match prewarmed.take() {
            Some(p) if p.is_compatible(c, create_new) => Some(p),
            Some(p) => {
                p.bundle.client.close().await;
                None
            }
            None => None,
        };
        let version_epoch_before = self
            .quota_version_epoch
            .load(std::sync::atomic::Ordering::Acquire);
        let command_epoch_before = self.current_command_epoch(&c.config.instance_id());
        let intent = HostAcquireIntent::from_bind(c, create_new, force_fresh_host);
        let (reservation, effective_cwd, cold_start) = self
            .acquire_shared_host(c, intent, compatible_prewarm)
            .await?;
        crate::send_timing::set_cold_start(cold_start);
        let mount = self
            .bind_session_on_host(
                reservation,
                &effective_cwd,
                c,
                create_new,
                cold_start,
                RuntimeBindEpochs {
                    version_epoch_before,
                    command_epoch_before,
                },
            )
            .await?;
        if c.native_id.is_empty() && !mount.runtime.native_session_id.is_empty() {
            // 单轮 `/rewind` 清空后若首次拉起新会话失败导致 native_id 为空，后续正常发送成功建连后即刻落盘新 native_id。
            let mut saved = self.saved.lock().await;
            if let Some(conv) = saved
                .conversations
                .get_mut(&c.id)
                .filter(|conv| !conv.deleted && conv.native_id.is_empty())
            {
                conv.native_id = mount.runtime.native_session_id.clone();
                if let Err(err) = self.persist_locked(&mut saved, None).await {
                    drop(saved);
                    mount
                        .abort_and_close(
                            self.acp_pool.clone(),
                            CloseRuntimeMode::SessionCloseThenClose,
                        )
                        .await;
                    return Err(err);
                }
            }
        }
        let setup = mount.setup.clone();
        let runtime = mount
            .install(
                self,
                c.id.clone(),
                &c.config.instance_id(),
                Vec::new(),
                true,
            )
            .await;
        if switched_permissions_runtime {
            // 若新轮次派发（如 drain_queues / cmd_send / start_compaction）抢先完成跨权限组宿主切换，
            // 必须同步广播 thread/settings/updated 转正，避免前端 `· 待生效` 提示跨轮滞留。
            self.publish_settled_permission_settings(&c.id, Some(&runtime));
        }
        Ok((runtime, setup))
    }

    /// 按全局锁序（`lifecycle_gate -> thread_lock -> saved -> requests -> runtimes`）获取会话锁后，
    /// 检查并分离与已保存权限组不匹配的空闲旧 ACP 宿主，防止与 `deliver_queued` / `cmd_set_permissions` 发生并发竞态。
    pub(super) async fn settle_pending_permission_runtime_if_idle(&self, thread_id: &str) {
        let Ok(_lifecycle) = self.lifecycle_gate.try_read() else {
            return;
        };
        if !self
            .has_pending_permission_runtime_mismatch(thread_id)
            .await
        {
            return;
        }
        let _guard = self.lock(thread_id).await.lock_owned().await;
        self.settle_pending_permission_runtime_if_idle_locked(thread_id)
            .await;
    }

    /// 已持有目标会话 `thread_lock` 时调用：在轮次结束、被动唤醒收敛、压缩完成或挂起审批/问答解决归于空闲后，
    /// 自动检查并分离与已保存权限组不匹配的空闲旧 ACP 宿主（同时开启 `protect_unsettled_command: true`
    /// 保护等待原生 `schedule` 定时器、运行中子代理或后台命令被动唤醒的活跃连接），关闭旧连接并广播转正。
    pub(super) async fn settle_pending_permission_runtime_if_idle_locked(&self, thread_id: &str) {
        let Some(rt) = self
            .runtimes
            .lock()
            .await
            .get(thread_id)
            .filter(|rt| rt.client.is_live())
            .cloned()
        else {
            return;
        };
        let initial_mismatch = {
            let saved = self.saved.read_snapshot();
            saved
                .conversations
                .get(thread_id)
                .filter(|c| !c.deleted)
                .is_some_and(|c| {
                    let want_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
                    rt.dangerously_skip_permissions != want_skip
                })
        };
        if !initial_mismatch {
            return;
        }
        let rt_skip = rt.dangerously_skip_permissions;
        let IdleDetachOutcome::Detached {
            runtime: old_rt,
            closing_lease,
            ..
        } = self
            .try_detach_idle_runtime(
                thread_id,
                IdleDetachSpec {
                    expected_runtime: Some(&rt),
                    protect_unsettled_command: true,
                    lease_reason: "set_permissions_turn_end",
                },
                |conv| {
                    let want_skip = conv.permission_mode.as_deref() == Some("bypassPermissions");
                    rt_skip != want_skip
                },
                |_| true,
            )
            .await
        else {
            return;
        };
        let old_nid = old_rt.native_session_id.clone();
        let _ = spawn_close_runtime_with_lease(
            self.acp_pool.clone(),
            old_rt,
            closing_lease,
            CloseRuntimeMode::SessionCloseThenClose,
        )
        .await;
        let cur_rt = self
            .runtimes
            .lock()
            .await
            .get(thread_id)
            .filter(|cur| cur.client.is_live())
            .cloned();
        if let Some(conv) = self.saved.read_snapshot().conversations.get(thread_id)
            && !conv.deleted
            && !old_nid.is_empty()
        {
            self.acp_pool.drain_hosts_holding_native(
                &conv.config.instance_id(),
                &old_nid,
                "permission_mode_switched",
            );
        }
        self.publish_settled_permission_settings(thread_id, cur_rt.as_deref());
    }

    /// 当某个已从 `self.runtimes` 摘除的旧运行时与当前会话已保存权限组不一致（即此前曾使该会话处于 `permissionPending: true`），
    /// 且当前会话已无其他权限组不匹配的存活运行时时，补发 `thread/settings/updated` 转正事件，
    /// 覆盖转录同步驱逐（`transcript_sync_evict`）、死连接清理与空闲回收等全部分离路径，杜绝前端滞留 `· 待生效`。
    pub(super) async fn notify_permission_settled_on_runtime_detached(
        &self,
        thread_id: &str,
        detached_skip_permissions: bool,
    ) {
        let want_skip = {
            let saved = self.saved.read_snapshot();
            let Some(c) = saved.conversations.get(thread_id).filter(|c| !c.deleted) else {
                return;
            };
            c.permission_mode.as_deref() == Some("bypassPermissions")
        };
        if detached_skip_permissions == want_skip {
            return;
        }
        let cur_rt = self
            .runtimes
            .lock()
            .await
            .get(thread_id)
            .filter(|cur| cur.client.is_live())
            .cloned();
        self.publish_settled_permission_settings(thread_id, cur_rt.as_deref());
    }

    async fn has_pending_permission_runtime_mismatch(&self, thread_id: &str) -> bool {
        let Some(rt) = self
            .runtimes
            .lock()
            .await
            .get(thread_id)
            .filter(|rt| rt.client.is_live())
            .cloned()
        else {
            return false;
        };
        self.saved
            .read_snapshot()
            .conversations
            .get(thread_id)
            .filter(|c| !c.deleted)
            .is_some_and(|c| {
                let want_skip = c.permission_mode.as_deref() == Some("bypassPermissions");
                rt.dangerously_skip_permissions != want_skip
            })
    }

    fn publish_settled_permission_settings(&self, thread_id: &str, cur_rt: Option<&ActiveRuntime>) {
        let latest = {
            let saved = self.saved.read_snapshot();
            saved
                .conversations
                .get(thread_id)
                .filter(|c| !c.deleted)
                .map(|c| {
                    (
                        c.config.instance_id(),
                        c.permission_mode
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or("default")
                            .to_owned(),
                        c.permission_revision,
                    )
                })
        };
        let Some((instance_id, mode, rev)) = latest else {
            return;
        };
        let (native_settings, is_pending, pending_reason) =
            build_antigravity_native_permission_settings(Some(&mode), cur_rt);
        if !is_pending {
            self.publish(json!({
                "method": "thread/settings/updated",
                "params": {
                    "threadId": thread_id,
                    "instanceId": instance_id,
                    "permissionMode": mode,
                    "permissionRevision": rev,
                    "appliesTo": "immediate",
                    "permissionPending": false,
                    "pendingReason": pending_reason,
                    "nativeSettings": native_settings,
                }
            }));
        }
    }
}

/// 从 ACP `session/new` / `session/load` / `session/resume` / `session/fork` 返回的 setup 中提取当前常规模式 ID，
/// 同时兼容 `modes.currentModeId` 与 `configOptions`（`id == "mode"` 或 `category == "mode"`）的 `currentValue`。
fn extract_setup_current_mode(setup: &Value) -> Option<&str> {
    if let Some(id) = setup["modes"]["currentModeId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(id);
    }
    setup["configOptions"]
        .as_array()?
        .iter()
        .find(|opt| opt["id"].as_str() == Some("mode") || opt["category"].as_str() == Some("mode"))
        .and_then(|opt| opt["currentValue"].as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// 用户定稿（方案 A）：构建 Antigravity `nativeSettings` 投影与权限待生效原因。
/// 仅当存在存活 ACP 运行时且其 `--dangerously-skip-permissions` 与会话目标权限组不一致时标为 pending；
/// 提示文案固定以“本轮结束后自动生效。”结尾，严禁写“自动重连生效”。
pub(super) fn build_antigravity_native_permission_settings(
    requested_mode: Option<&str>,
    live_runtime: Option<&ActiveRuntime>,
) -> (Value, bool, Option<String>) {
    let req_mode = requested_mode
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("default");
    let want_skip = req_mode == "bypassPermissions";
    if let Some(rt) = live_runtime
        && rt.client.is_live()
        && rt.dangerously_skip_permissions != want_skip
    {
        let effective_mode = rt.effective_permission_mode();
        let effective_label = crate::approval_view::agy_permission_short_label(&effective_mode);
        let reason = if want_skip {
            format!("当前轮次（含运行中引导）仍按“{effective_label}”执行，本轮结束后自动生效。")
        } else {
            "当前轮次仍按“无限制”执行，本轮结束后自动生效。".to_owned()
        };
        let settings = json!({
            "permissionMode": effective_mode,
            "changes": {
                "permissionMode": {
                    "requested": req_mode,
                    "state": "pending",
                    "reason": reason,
                }
            }
        });
        return (settings, true, Some(reason));
    }
    (
        json!({
            "permissionMode": req_mode,
            "changes": {
                "permissionMode": Value::Null
            }
        }),
        false,
        None,
    )
}
