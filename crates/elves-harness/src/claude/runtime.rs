use super::*;
use elves_protocol_types::{FrameRef, TurnMut as ProtoTurnMut, TurnRef};

struct SharedLaunchOptions {
    shared_catalog: Option<Value>,
    attach: bool,
    eager_cli: bool,
    catalog_from_cli: bool,
    catalog_epoch_override: Option<u64>,
    launch_permission_mode: Option<String>,
}

/// 判断单轮是否已处于终态（`completed`/`interrupted`/`failed`）且与另一轮仅在纯运行时 `_process` 代次上不同。
fn turn_equal_ignoring_terminal_process(old: &Value, new: &Value) -> bool {
    if old == new {
        return true;
    }
    let is_terminal = matches!(
        new["status"].as_str(),
        Some("completed" | "interrupted" | "failed")
    );
    is_terminal && TurnRef::new(old).differs_only_by_process_from(TurnRef::new(new))
}

/// OPT-046（1-b2）：比对整份历史轮次时忽略终态轮次的纯运行时 `_process` 代次差异，
/// 防止重启或重新接入生成新 `generation` 后把未变化的旧轮次误判为变更并重写 SQLite。
fn turns_equal_ignoring_terminal_process(old: &[Arc<Value>], new: &[Value]) -> bool {
    old.len() == new.len()
        && old
            .iter()
            .zip(new.iter())
            .all(|(a, b)| turn_equal_ignoring_terminal_process(a.as_ref(), b))
}

/// 当历史新增新轮次时，对前序未变化的终态旧轮沿用既有 `_process` 值，
/// 使 `TurnList::set` 精准复用旧轮 `Arc<Value>` 且只对真正变化的新轮次标脏写 SQLite。
fn preserve_terminal_process_generations(old: &[Arc<Value>], new: &mut [Value]) {
    for (old_turn, new_turn) in old.iter().zip(new.iter_mut()) {
        if old_turn.as_ref() != new_turn
            && turn_equal_ignoring_terminal_process(old_turn.as_ref(), new_turn)
        {
            if let Some(prev_proc) = TurnRef::new(old_turn.as_ref()).process() {
                ProtoTurnMut::new(new_turn).set_process(prev_proc);
            }
        }
    }
}

/// 合并 `shared_snapshot` 内的 `native_control` 并生成权限状态变更广播事件（热/冷两条路径共用，零重复）。
/// 返回 `(是否修改了 native_control/model/effort, 可选 thread/settings/updated 载荷)`。
fn apply_snapshot_native_control(
    id: &str,
    c: &mut Conversation,
    frame: &Value,
    previous_view: &Value,
) -> (bool, Option<Value>) {
    let was_perm_pending = previous_view["nativeSettings"]["changes"]["permissionMode"]["state"]
        .as_str()
        == Some("pending");
    let prev_native_perm = previous_view["nativeSettings"]["permissionMode"]
        .as_str()
        .map(str::to_owned);
    let prev_queued_perm_control =
        (c.native_control["settings"]["changes"]["permissionMode"]["state"].as_str()
            == Some("pending")
            && c.native_control["settings"]["changes"]["permissionMode"]["reason"].as_str()
                == Some("queued"))
        .then(|| c.native_control.clone());
    let mut mutated = false;
    if frame["native_control"].is_object() {
        let prev_nc_val = c.native_control.clone();
        let prev_model = c.model.clone();
        let prev_effort = c.effort.clone();
        c.native_control = frame["native_control"].clone();
        c.apply_native_settings(&frame["native_control"]["settings"]);
        if let Some(prev_nc) = prev_queued_perm_control.as_ref() {
            preserve_queued_permission_change_across_snapshot(
                prev_nc,
                &mut c.native_control,
                c.permission_mode.as_deref(),
            );
        }
        if c.native_control != prev_nc_val || c.model != prev_model || c.effort != prev_effort {
            mutated = true;
        }
        c.remote_queue.pause_for_version_recovery(
            c.native_control["versionRecovery"]["reason"]
                .as_str()
                .unwrap_or_default(),
        );
    }
    let now_perm_pending = c.native_control["settings"]["changes"]["permissionMode"]["state"]
        .as_str()
        == Some("pending");
    let next_native_perm = c.native_control["settings"]["permissionMode"]
        .as_str()
        .filter(|s| !s.trim().is_empty());
    let perm_settings_event = if (was_perm_pending && !now_perm_pending)
        || (next_native_perm.is_some() && prev_native_perm.as_deref() != next_native_perm)
    {
        Some(json!({
            "ok": true,
            "threadId": id,
            "instanceId": c.config.instance_id(),
            "permissionMode": c.permission_mode,
            "permissionRevision": c.permission_revision,
            "permissionPending": now_perm_pending,
            "nativePermissionMode": c.native_control["settings"]["permissionMode"],
            "nativeSettings": c.native_control["settings"],
            "appliesTo": if now_perm_pending { "whenReady" } else { "immediate" },
        }))
    } else {
        None
    };
    (mutated, perm_settings_event)
}

/// 将 `shared_snapshot["retired_usage"]` 合并入 `c.spent_requests`，返回是否发生变化（热/冷两条路径共用）。
fn merge_snapshot_retired_usage(c: &mut Conversation, frame: &Value) -> anyhow::Result<bool> {
    let Some(retired) = frame["retired_usage"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    else {
        return Ok(false);
    };
    let mut ledger = json!({});
    ProtoTurnMut::new(&mut ledger).set_metrics_requests(json!(c.spent_requests));
    for usage in retired {
        crate::session_metrics::observe_claude(&mut ledger, usage);
    }
    let next_spent: BTreeMap<String, Value> = serde_json::from_value(
        TurnRef::new(&ledger)
            .metrics_requests()
            .cloned()
            .unwrap_or(Value::Null),
    )?;
    if next_spent != c.spent_requests {
        c.spent_requests = next_spent;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// 冷会话零 `TurnSlot` 击穿快照比对结果。
pub(super) struct ColdUnchangedPage {
    turn_ids: Vec<String>,
    latest_plan: Value,
}

/// 判断轮次是否处于 `inProgress` 且满足可选进程代次约束（`None` 时不限定代次）。
pub(super) fn is_in_progress_turn_for_generation(turn: &Value, generation: Option<&str>) -> bool {
    turn["status"] == "inProgress"
        && generation.is_none_or(|g| TurnRef::new(turn).process() == Some(g))
}

fn turn_has_visible_change(recent_old: &[&Value], turn: &Value) -> bool {
    let Some(old) = recent_old.iter().find(|old| old["id"] == turn["id"]) else {
        return true;
    };
    if **old == *turn {
        return false;
    }
    let is_terminal = matches!(
        turn["status"].as_str(),
        Some("completed" | "interrupted" | "failed")
    );
    let only_process_diff = TurnRef::new(old).differs_only_by_process_from(TurnRef::new(turn));
    !(is_terminal && only_process_diff)
}

impl Claude {
    /// 读取指定 Claude 实例配置的默认权限模式（单测可经 `test_configured_claude_mode` 隔离宿主机环境）。
    pub(super) async fn configured_claude_mode_for_instance(
        &self,
        instance_id: &str,
    ) -> anyhow::Result<String> {
        self.configured_claude_mode_for_instance_with_policy(
            instance_id,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::ActiveSessionRecovery,
            ),
        )
        .await
    }

    async fn configured_claude_mode_for_instance_with_policy(
        &self,
        instance_id: &str,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<String> {
        #[cfg(test)]
        if let Some(override_mode) = self
            .test_configured_claude_mode
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
        {
            return Ok(override_mode);
        }
        crate::permissions::configured_claude_mode_with_policy(
            &self.directory,
            instance_id,
            wake_policy,
        )
        .await
        .map_err(Into::into)
    }

    /// 解析会话冷启 CLI 或终端打开时应携带的权限模式参数；
    /// 保留 `c.permission_mode` 原值，并在实例默认配置为 `bypassPermissions` 等显式模式时一步补齐启动参数。
    pub(super) async fn resolve_launch_permission_mode(&self, c: &Conversation) -> Option<String> {
        self.resolve_launch_permission_mode_with_policy(
            c,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            ),
        )
        .await
    }

    async fn resolve_launch_permission_mode_with_policy(
        &self,
        c: &Conversation,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> Option<String> {
        if let Some(fast) = resolve_launch_permission_mode_with_configured(c, None) {
            return Some(fast);
        }
        let configured = self
            .configured_claude_mode_for_instance_with_policy(&c.config.instance_id(), wake_policy)
            .await
            .ok();
        resolve_launch_permission_mode_with_configured(c, configured.as_deref())
    }

    pub(super) async fn spawn_stdio_with_policy(
        self: &Arc<Self>,
        c: &Conversation,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<Arc<Process>> {
        // 用户要求保持原生系统提示、MCP、Skills、Hooks 和权限；不传 bare、替代提示或跳过审批参数。
        let mut command = Self::cli_command(&c.config, Some(&c.linux_cwd))?;
        command.args([
            "--print",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
        ]);
        if c.resumed {
            command.args(["--resume", &c.native_id]);
        } else {
            command.args(["--session-id", &c.native_id]);
        }
        if !c.id.is_empty()
            && let Some(mode) = self.resolve_launch_permission_mode(c).await
        {
            command.args(cli_permission_args(&c.config, &mode).await?);
        }
        self.launch(c, command, None, wake_policy).await
    }

    /// Claude Agent SDK 传输：由 WSL 内宿主持有的原版 CLI 经 stream-json 控制协议执行，
    /// 上层沿用共享连接端的帧协议（见 claude_sdk 模块）。
    ///
    /// 用户要求改用 Claude Agent SDK 对接，新版本不再有 daemon 后台任务和终端画面识别，也不兼容旧版本遗留的后台任务：
    /// 旧版 Elves 的后台任务仍持有会话时，按“已在另一个应用中打开”处理，既不迁移也不停止它们。
    pub(super) async fn spawn(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Arc<Process>> {
        self.spawn_with_options(
            c,
            false,
            false,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            ),
        )
        .await
    }

    /// OPT-046（1-b1）：启动对账专用入口，始终强制 `attach_only = true` 且 `RequireRunning` 探测已有宿主，绝不冷启新 CLI 或唤醒停机 WSL。
    pub(super) async fn spawn_for_reconcile(
        self: &Arc<Self>,
        c: &Conversation,
    ) -> anyhow::Result<Arc<Process>> {
        self.spawn_with_options(
            c,
            false,
            true,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
    }

    /// 新建会话专用启动入口：并发拉起历史读取器与真实会话宿主 CLI，并在目录未缓存时由真实 CLI 的
    /// `initialize` 回包直接反哺 `sdk_catalogs` 与 `catalog_store`，省去一次临时探测 CLI 冷启动。
    pub(super) async fn spawn_for_create(
        self: &Arc<Self>,
        c: &Conversation,
    ) -> anyhow::Result<Arc<Process>> {
        self.spawn_with_options(
            c,
            true,
            false,
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            ),
        )
        .await
    }

    async fn spawn_with_options(
        self: &Arc<Self>,
        c: &Conversation,
        eager_cli: bool,
        force_attach_only: bool,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<Arc<Process>> {
        self.deletions
            .barrier(&c.config.instance_id(), &c.native_id)?;
        let catalog_key = format!("{}\n{}", c.config.instance_id(), c.linux_cwd);
        // 在获取 sdk_catalog 前同步采样 catalog_epoch，避免后续异步检查期间发生 invalidate_models_cache 后旧目录复活。
        let epoch_before = self.catalog_store.epoch();
        let test_backend_override = self
            .sdk_backend_override
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let (catalog, catalog_epoch, catalog_from_cli) = {
            let _stage = crate::send_timing::stage("claudeSpawnCatalogMs");
            let modes = if test_backend_override.is_some() {
                vec!["default".to_owned()]
            } else {
                crate::permissions::claude_modes_with_policy(&c.config, wake_policy).await
            };
            if eager_cli {
                let fresh_cached = self
                    .sdk_catalogs
                    .lock()
                    .await
                    .get(&catalog_key)
                    .and_then(|(at, val)| (at.elapsed() < MODEL_CATALOG_TTL).then(|| val.clone()));
                if let Some(mut catalog) = fresh_cached {
                    catalog["permissionModes"] = json!(modes);
                    let effective_epoch = if self.catalog_store.epoch() == epoch_before {
                        epoch_before
                    } else {
                        u64::MAX
                    };
                    (catalog, effective_epoch, false)
                } else {
                    (json!({"permissionModes": modes}), epoch_before, true)
                }
            } else {
                let (mut catalog, fresh) = self
                    .sdk_catalog_with_freshness_with_policy(c, wake_policy)
                    .await?;
                catalog["permissionModes"] = json!(modes);
                let effective_epoch = if fresh && self.catalog_store.epoch() == epoch_before {
                    epoch_before
                } else {
                    u64::MAX
                };
                (catalog, effective_epoch, false)
            }
        };
        // 用户要求别的应用持有会话时不能在这里继续：两个 CLI 写同一份记录会损坏历史。
        // 接回自己宿主里仍在执行的 CLI 不受影响（WSL 按脚本路径识别，本机按 `--claude-host` / 当前进程识别）。
        let backend: Arc<dyn sdk::Backend> = if let Some(backend) = test_backend_override {
            backend
        } else if c.config.is_local() {
            {
                let _stage = crate::send_timing::stage("claudeSpawnHolderCheckMs");
                self.ensure_not_held_elsewhere(c).await?;
            }
            Arc::new(sdk::LocalBackend {
                config: c.config.clone(),
                cwd: c.linux_cwd.clone(),
            })
        } else {
            let scripts = {
                let _stage = crate::send_timing::stage("claudeSpawnScriptsMs");
                self.sdk_scripts_with_policy(&c.config, wake_policy).await?
            };
            {
                let _stage = crate::send_timing::stage("claudeSpawnHolderCheckMs");
                self.ensure_not_held_elsewhere(c).await?;
            }
            Arc::new(sdk::WslBackend {
                session_id: c.id.clone(),
                config: c.config.clone(),
                linux_cwd: c.linux_cwd.clone(),
                scripts,
                wake_policy,
            })
        };
        let (writer, reader) = sdk::connect(backend, &c.native_id, c.resumed);
        // 重启前仍在执行、有后台任务或存在待生效引导的会话：接回继续运行的宿主；空闲且无待生效引导的会话不启动 CLI。
        let attach = force_attach_only
            || c.resumed
                && (c.active()
                    || matches!(
                        c.native_status["tempo"].as_str(),
                        Some("active" | "blocked")
                    )
                    || c.native_status["background"].is_string()
                    || c.remote_queue.has_pending_steerings());
        let launch_permission_mode = if c.id.is_empty() {
            None
        } else {
            self.resolve_launch_permission_mode_with_policy(c, wake_policy)
                .await
        };
        let process = {
            let _stage = crate::send_timing::stage("claudeSpawnLaunchIoMs");
            self.launch_io_with_options(
                c,
                writer,
                reader,
                None,
                None,
                SharedLaunchOptions {
                    shared_catalog: Some(catalog),
                    attach,
                    eager_cli,
                    catalog_from_cli,
                    catalog_epoch_override: Some(catalog_epoch),
                    launch_permission_mode,
                },
            )
            .await?
        };
        if catalog_from_cli {
            self.commit_cli_backfilled_catalog(
                &c.config,
                &catalog_key,
                epoch_before,
                &process.initialization,
            )
            .await;
        }
        Ok(process)
    }

    async fn commit_cli_backfilled_catalog(
        &self,
        config: &WslConfig,
        catalog_key: &str,
        epoch_before: u64,
        initialization: &Value,
    ) {
        if !initialization["models"].is_array() && !initialization["data"].is_array() {
            return;
        }
        {
            let mut cache = self.sdk_catalogs.lock().await;
            if self.catalog_store.epoch() != epoch_before {
                return;
            }
            cache.insert(
                catalog_key.to_owned(),
                (Instant::now(), initialization.clone()),
            );
        }
        let data = normalize_models(initialization);
        if data["data"].as_array().is_some_and(|m| !m.is_empty()) {
            let inst_key = config.instance_id();
            self.catalog_store
                .commit_fresh(&inst_key, epoch_before, data, |v| {
                    crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
                        &inst_key,
                        "claude",
                        v,
                        crate::model_catalog_cache::PersistedCatalogExtras::default(),
                    )
                })
                .await;
        }
    }

    /// 宿主和读取器脚本写入数据目录并换算成该实例里的路径（每个实例只换算一次，脚本内容随程序版本固定）。
    pub(super) async fn sdk_scripts(&self, config: &WslConfig) -> anyhow::Result<sdk::Scripts> {
        self.sdk_scripts_with_policy(config, crate::wsl_gateway::WakePolicy::RequireRunning)
            .await
    }

    pub(super) async fn sdk_scripts_with_policy(
        &self,
        config: &WslConfig,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<sdk::Scripts> {
        let key = config.instance_id();
        if let Some(scripts) = self.sdk_scripts.lock().await.get(&key) {
            return Ok(scripts.clone());
        }
        let scripts = sdk::install_scripts(&self.directory, config, wake_policy).await?;
        self.sdk_scripts.lock().await.insert(key, scripts.clone());
        Ok(scripts)
    }

    pub(super) async fn own_holder_markers(
        &self,
        config: &WslConfig,
    ) -> anyhow::Result<Vec<String>> {
        if config.is_local() {
            return Ok(local::local_own_markers());
        }
        let scripts = self.sdk_scripts(config).await?;
        Ok(vec![scripts.host])
    }

    /// 别的进程（用户终端里的 claude、旧版 Elves 的后台任务、其他应用的 SDK 宿主等）是否持有这个原生会话。
    /// 只读核对 CLI 的进程登记，不恢复会话、不抢占、不停止对方；本程序自己的宿主和 CLI 不算在内。
    pub(super) async fn external_holders(
        self: &Arc<Self>,
        c: &Conversation,
    ) -> anyhow::Result<Vec<Value>> {
        self.holders(c, true).await
    }

    pub(super) async fn external_writers_for_sidebar(
        self: &Arc<Self>,
        config: &WslConfig,
        ids: &[String],
    ) -> anyhow::Result<HashMap<String, bool>> {
        #[cfg(test)]
        if self.test_skip_holders.load(Ordering::Relaxed) {
            return Ok(ids.iter().cloned().map(|id| (id, false)).collect());
        }
        let all_false = || ids.iter().cloned().map(|id| (id, false)).collect();
        // 已停止的 WSL 发行版不可能存在外部进程占锁：直接返回全部未占用，绝不为侧栏轮询冷启 WSL。
        if !config.is_local() && !self.is_wsl_running(config).await {
            return Ok(all_false());
        }
        // OPT-046（2-b2 / D-13）：侧栏后台占用轮询使用 PassivePiggyback；若目标 WSL Sidecar 非 Ready 态
        //（Cold / Starting / Draining）且无测试 mock 注入，直接静默跳过（不冷启 Sidecar，也不触发 own_holder_markers）。
        if !config.is_local() && self.cached_discovery_process(config).await.is_none() {
            let key = crate::wsl_sidecar::SidecarKey::new(&config.distribution, &config.user);
            if crate::wsl_sidecar::WslSidecarManager::global()
                .state_of(&key)
                .await
                != crate::wsl_sidecar::SidecarState::Ready
            {
                return Ok(all_false());
            }
        }
        let own = self.own_holder_markers(config).await?;
        let reader = match self
            .native_fast_reader_with_options(
                config,
                crate::wsl_sidecar::LeaseKind::PassivePiggyback,
                crate::wsl_gateway::WakePolicy::RequireRunning,
            )
            .await
        {
            Ok(reader) => reader,
            Err(err)
                if err.chain().any(|e| {
                    e.is::<crate::wsl_gateway::WslStoppedError>()
                        || e.is::<discovery::SidecarColdPassiveSkippedError>()
                }) =>
            {
                return Ok(all_false());
            }
            Err(err) => return Err(err),
        };
        let response = match reader
            .control(
                json!({
                    "subtype":"holders", "native_ids":ids, "own":own
                }),
                None,
            )
            .await
        {
            Ok(resp) => resp,
            Err(err)
                if err.chain().any(|e| {
                    e.is::<crate::wsl_gateway::WslStoppedError>()
                        || e.is::<discovery::SidecarColdPassiveSkippedError>()
                }) =>
            {
                return Ok(all_false());
            }
            Err(err) => return Err(err),
        };
        let states = response["externalWriters"]
            .as_object()
            .context("Claude 会话占用摘要格式无效")?;
        Ok(ids
            .iter()
            .filter_map(|id| {
                states
                    .get(id)
                    .and_then(Value::as_bool)
                    .map(|held| (id.clone(), held))
            })
            .collect())
    }

    /// 登记为这个原生会话的全部 CLI 进程；`exclude_own` 为真时去掉 Elves 自己的宿主、CLI 和它们的子进程。
    pub(super) async fn holders(
        self: &Arc<Self>,
        c: &Conversation,
        exclude_own: bool,
    ) -> anyhow::Result<Vec<Value>> {
        if c.deleted || uuid::Uuid::parse_str(&c.native_id).is_err() || !c.resumed {
            return Ok(Vec::new());
        }
        #[cfg(test)]
        if self.test_skip_holders.load(Ordering::Relaxed) {
            return Ok(Vec::new());
        }
        // OPT-046（1-b5）：已停止的 WSL 发行版不可能存在外部进程占锁，只读查占用前必须前置 RequireRunning，绝不唤醒停机 WSL。
        if !c.config.is_local()
            && self
                .check_wsl_wake(&c.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .is_err()
        {
            return Ok(Vec::new());
        }
        let own = if exclude_own {
            self.own_holder_markers(&c.config).await?
        } else {
            Vec::new()
        };
        let reader = self.native_fast_reader(&c.config).await?;
        let result = reader
            .control(
                json!({"subtype":"holders","native_id":c.native_id,"own":own}),
                None,
            )
            .await?;
        Ok(result["holders"].as_array().cloned().unwrap_or_default())
    }

    /// 用户在会话提示“已在另一个应用中打开”旁确认“关闭其他占用”后，结束别的进程对这个会话的持有：
    /// 用户终端里的 claude、旧版 Elves 的后台任务、其他应用的 SDK 宿主等。持有者由读取器重新枚举，
    /// 不信任页面给出的任何进程信息；Elves 自己的宿主和 CLI 不受影响，仍在执行的任务照常继续。
    /// 用户要求本机客户端、网页、PWA、手机和 Android 一样可用，这里不按设备区分；只读访问由 HTTP 入口统一拒绝。
    pub(super) async fn release_external_holders(
        self: &Arc<Self>,
        c: &Conversation,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        if c.deleted || uuid::Uuid::parse_str(&c.native_id).is_err() || !c.resumed {
            return Ok(json!({"ok":true,"threadId":c.id,"released":0}));
        }
        if !c.config.is_local()
            && self
                .check_wsl_wake(&c.config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .is_err()
        {
            return Ok(json!({"ok":true,"threadId":c.id,"released":0}));
        }
        let own = self.own_holder_markers(&c.config).await?;
        let reader = self.native_fast_reader(&c.config).await?;
        let result = reader
            .control(
                json!({"subtype":"release_holders","native_id":c.native_id,"own":own}),
                Some(authorization),
            )
            .await?;
        let released = result["released"].as_array().map_or(0, Vec::len);
        let remaining = result["remaining"].as_array().map_or(0, Vec::len);
        let stop_failed = result["stopFailed"].as_array().map_or(0, Vec::len);
        // 释放尝试后立即令侧栏外部占用短缓存失效，避免随后 4 秒内继续显示旧 externalWriter 状态。
        self.invalidate_occupancy_cache();
        diagnose_event(
            "claude.holders.release",
            json!({"native_id":c.native_id.chars().take(8).collect::<String>(),
                "released":released,"remaining":remaining,"stopFailed":stop_failed}),
        );
        if remaining > 0 {
            return Err(error(
                409,
                format!(
                    "仍有 {remaining} 个进程没有退出，未能关闭其他占用{}",
                    if stop_failed > 0 {
                        "（其中旧版后台任务未能通过 claude stop 停止）"
                    } else {
                        ""
                    }
                ),
            ));
        }
        Ok(json!({"ok":true,"threadId":c.id,"released":released}))
    }

    pub(super) async fn ensure_not_held_elsewhere(
        self: &Arc<Self>,
        c: &Conversation,
    ) -> anyhow::Result<()> {
        let holders = self
            .external_holders(c)
            .await
            .context("无法确认会话是否已在另一个应用中打开")?;
        if holders.is_empty() {
            return Ok(());
        }
        Err(error(409, HELD_ELSEWHERE))
    }

    /// 模型目录、命令目录仍由同一 WSL 的原生 CLI 初始化响应提供（探测进程不恢复会话、不发送模型消息）。
    /// 同一实例和项目目录五分钟内共用一次探测结果；用户要求缩短操作等待：过期的结果先继续使用并在后台重新探测，
    /// 发送和重连不再为了更新目录多等一次完整的 CLI 启动（实测冷启动一次 6–29 秒）。只有从未探测过才同步等待。
    pub(super) async fn sdk_catalog_with_freshness_with_policy(
        self: &Arc<Self>,
        c: &Conversation,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<(Value, bool)> {
        let key = format!("{}\n{}", c.config.instance_id(), c.linux_cwd);
        let cached = self.sdk_catalogs.lock().await.get(&key).cloned();
        match catalog_plan(cached.as_ref().map(|(at, _)| at.elapsed())) {
            CatalogPlan::Serve => return Ok((cached.unwrap().1, true)),
            CatalogPlan::ServeAndRefresh => {
                self.refresh_sdk_catalog_in_background(c, key);
                return Ok((cached.unwrap().1, false));
            }
            CatalogPlan::Probe => {}
        }
        let gate = crate::keyed_locks::keyed_lock(&self.locks, &format!("sdk-catalog:{key}")).await;
        let _serial = gate.lock().await;
        // 等锁期间别的调用可能已经探测完成。
        if let Some((at, catalog)) = self.sdk_catalogs.lock().await.get(&key) {
            return Ok((catalog.clone(), at.elapsed() < MODEL_CATALOG_TTL));
        }
        let epoch = self.catalog_store.epoch();
        let catalog = self.probe_sdk_catalog_with_policy(c, wake_policy).await?;
        let committed = {
            let mut cache = self.sdk_catalogs.lock().await;
            if self.catalog_store.epoch() == epoch {
                cache.insert(key, (Instant::now(), catalog.clone()));
                true
            } else {
                false
            }
        };
        Ok((catalog, committed))
    }

    #[cfg(test)]
    pub(super) async fn sdk_catalog(self: &Arc<Self>, c: &Conversation) -> anyhow::Result<Value> {
        self.sdk_catalog_with_freshness_with_policy(
            c,
            crate::wsl_gateway::WakePolicy::RequireRunning,
        )
        .await
        .map(|(v, _)| v)
    }

    pub(super) async fn probe_sdk_catalog_with_policy(
        self: &Arc<Self>,
        c: &Conversation,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<Value> {
        let probe = Conversation {
            id: String::new(),
            shared: false,
            resumed: false,
            native_id: uuid::Uuid::new_v4().to_string(),
            permission_mode: None,
            ..c.clone()
        };
        Ok(self
            .spawn_stdio_with_policy(&probe, wake_policy)
            .await?
            .initialization
            .clone())
    }

    /// 后台重新探测过期的目录；通过 `InflightRefreshTracker` RAII 单飞去重，失败保留旧结果，下次使用时再试。
    pub(super) fn refresh_sdk_catalog_in_background(
        self: &Arc<Self>,
        c: &Conversation,
        key: String,
    ) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let (service, conversation) = (self.clone(), c.clone());
        runtime.spawn(async move {
            let Some(_guard) = service.sdk_catalog_refreshing.try_acquire(key.clone()) else {
                return;
            };
            let epoch = service.catalog_store.epoch();
            let probed = service
                .probe_sdk_catalog_with_policy(
                    &conversation,
                    crate::wsl_gateway::WakePolicy::RequireRunning,
                )
                .await;
            // 探测开始后实例配置被改写（保存 API 设置）：在持 `sdk_catalogs` 锁内复核代数，过期则丢弃。
            if let Ok(catalog) = probed {
                let mut cache = service.sdk_catalogs.lock().await;
                if service.catalog_store.epoch() == epoch {
                    cache.insert(key, (Instant::now(), catalog));
                }
            }
        });
    }

    pub(super) async fn launch(
        self: &Arc<Self>,
        c: &Conversation,
        mut command: Command,
        shared_catalog: Option<Value>,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<Arc<Process>> {
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if c.config.is_local() {
            let mut child = command.spawn().context("无法启动本机 Claude CLI")?;
            let stdin = child.stdin.take().context("Claude stdin 不可用")?;
            let stdout = child.stdout.take().context("Claude stdout 不可用")?;
            let stderr: Box<dyn AsyncRead + Send + Unpin> =
                Box::new(child.stderr.take().context("Claude stderr 不可用")?);
            return self
                .launch_io(
                    c,
                    stdin,
                    stdout,
                    Some(stderr),
                    Some(Box::new(child)),
                    shared_catalog,
                    false,
                )
                .await;
        }
        // OPT-046（1-b1 / MUST-1）：所有受管 WSL 子进程先经 wsl_gateway::check_wsl_wake 准入与记账，
        // 注入 ELVES_WSL_TOKEN 并由 SupervisedWslChild 执行 4 阶段优雅回收，彻底消除裸硬杀孤儿泄漏。
        let mut supervised = Self::spawn_supervised_wsl_command(
            &c.config,
            command,
            "无法启动指定 WSL 中的 Claude CLI",
            wake_policy,
        )
        .await?;
        let stdin = supervised.take_stdin().context("Claude stdin 不可用")?;
        let stdout = supervised.take_stdout().context("Claude stdout 不可用")?;
        let stderr: Box<dyn AsyncRead + Send + Unpin> =
            Box::new(supervised.take_stderr().context("Claude stderr 不可用")?);
        self.launch_io(
            c,
            stdin,
            stdout,
            Some(stderr),
            Some(Box::new(supervised)),
            shared_catalog,
            false,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn launch_io(
        self: &Arc<Self>,
        c: &Conversation,
        stdin: impl AsyncWrite + Send + Unpin + 'static,
        stdout: impl AsyncRead + Send + Unpin + 'static,
        stderr: Option<Box<dyn AsyncRead + Send + Unpin>>,
        guard: Option<Box<dyn std::any::Any + Send>>,
        shared_catalog: Option<Value>,
        attach: bool,
    ) -> anyhow::Result<Arc<Process>> {
        self.launch_io_with_options(
            c,
            stdin,
            stdout,
            stderr,
            guard,
            SharedLaunchOptions {
                shared_catalog,
                attach,
                eager_cli: false,
                catalog_from_cli: false,
                catalog_epoch_override: None,
                launch_permission_mode: None,
            },
        )
        .await
    }

    async fn launch_io_with_options(
        self: &Arc<Self>,
        c: &Conversation,
        stdin: impl AsyncWrite + Send + Unpin + 'static,
        stdout: impl AsyncRead + Send + Unpin + 'static,
        stderr: Option<Box<dyn AsyncRead + Send + Unpin>>,
        guard: Option<Box<dyn std::any::Any + Send>>,
        opts: SharedLaunchOptions,
    ) -> anyhow::Result<Arc<Process>> {
        let SharedLaunchOptions {
            shared_catalog,
            attach,
            eager_cli,
            catalog_from_cli,
            catalog_epoch_override,
            launch_permission_mode,
        } = opts;
        let (inner_writer, _) = spawn_writer(stdin, WRITE_TIMEOUT);
        let (writer, mut bridge_rx) = mpsc::channel::<WriteFrame>(64);
        let (writer_close_tx, mut writer_close_rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    _ = &mut writer_close_rx => break,
                    msg = bridge_rx.recv() => {
                        match msg {
                            Some(frame) => {
                                if inner_writer.send(frame).await.is_err() {
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
            // 显式释放底层 writer 触发 `spawn_writer` 关闭 stdin，使对端立即收到 EOF 并刷出尾帧。
            drop(inner_writer);
        });
        let channel = Arc::new(Channel {
            live: AtomicBool::new(true),
            generation: uuid::Uuid::new_v4().to_string(),
            pending: Mutex::new(HashMap::new()),
        });
        let reader_done = Arc::new(tokio::sync::Notify::new());
        let reader_finished = Arc::new(AtomicBool::new(false));
        self.register_process_lifecycle(
            channel.generation.clone(),
            Arc::new(ProcessLifecycleHandle::new(
                writer_close_tx,
                Arc::clone(&reader_done),
                Arc::clone(&reader_finished),
            )),
        );
        let read_channel = channel.clone();
        let read_done = Arc::clone(&reader_done);
        let read_finished = Arc::clone(&reader_finished);
        // 共享帧包含整段原生历史投影，与已有 64 MiB 会话存储上限一致；stdio 单消息仍为 16 MiB。
        let frame_limit = if shared_catalog.is_some() {
            MAX_SHARED_FRAME_BYTES
        } else {
            MAX_FRAME_BYTES
        };
        let weak = Arc::downgrade(self);
        let id = c.id.clone();
        if let Some(stderr) = stderr {
            let errors = Arc::new(Mutex::new(String::new()));
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    // stderr 只用于本次启动失败说明，不写包含用户配置或凭据的诊断日志。
                    let mut output = errors.lock().await;
                    if output.len() < 8192 {
                        output.push_str(&line);
                        output.push('\n');
                    }
                }
            });
        }
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            let outcome: anyhow::Result<()> = async {
                loop {
                    line.clear();
                    // 每个 JSON 帧限长；不能让异常进程在换行前无限占用内存。
                    let size = tokio::io::AsyncReadExt::take(&mut reader, (frame_limit + 1) as u64)
                        .read_until(b'\n', &mut line)
                        .await?;
                    if size == 0 {
                        break;
                    }
                    anyhow::ensure!(size <= frame_limit, "Claude 输出帧超过大小限制");
                    let frame: Value =
                        serde_json::from_slice(&line).context("Claude 输出不是有效 JSON")?;
                    if frame["type"] == "control_response" {
                        let response = &frame["response"];
                        if let Some(id) = response["request_id"].as_str()
                            && let Some(sender) = read_channel.pending.lock().await.remove(id)
                        {
                            let result = if response["subtype"] == "success" {
                                Ok(response["response"].clone())
                            } else {
                                let message = format!(
                                    "Claude 控制请求失败：{}",
                                    response["error"].as_str().unwrap_or("原生请求失败")
                                );
                                let code = response["code"].as_str();
                                let mut failure = ApiError::new(
                                    match code {
                                        Some(
                                            "EBUSY" | "ESTEER_RESTRICTED" | "EUNSUPPORTED"
                                            | "EDIALOGCHANGED" | "ESTALE" | "ESESSION"
                                            | "EQUESTIONCHANGED",
                                        ) => 409,
                                        Some("EINVAL" | "EIMAGE") => 400,
                                        Some("ENOENT") => 404,
                                        _ => 503,
                                    },
                                    message,
                                );
                                if code == Some("ESTEER_RESTRICTED") {
                                    failure = failure.with_error_code("STEER_RESTRICTED");
                                }
                                Err(if response["not_sent"] == true {
                                    failure.into()
                                } else {
                                    dispatched_unknown(failure).into()
                                })
                            };
                            let _ = sender.send(result);
                        }
                    } else if let Some(service) = weak.upgrade() {
                        service.ingest(&id, &read_channel.generation, frame).await?;
                    } else {
                        break;
                    }
                }
                Ok(())
            }
            .await;
            read_channel.live.store(false, Ordering::Release);
            let detail = outcome
                .err()
                .map(|e| e.to_string())
                .unwrap_or_else(|| "Claude 进程已退出，请检查新测试环境中的安装和登录".into());
            // CLI 的 stderr 可能包含配置内容；不把原文传到远程页面或写入通用读取失败日志。
            for (_, sender) in read_channel.pending.lock().await.drain() {
                let _ = sender.send(Err(
                    dispatched_unknown(ApiError::new(503, detail.clone())).into()
                ));
            }
            if let Some(service) = weak.upgrade() {
                let replaced = {
                    let mut processes = service.processes.lock().await;
                    if processes
                        .get(&id)
                        .is_some_and(|p| p.channel.generation == read_channel.generation)
                    {
                        processes.remove(&id);
                        false
                    } else {
                        processes
                            .get(&id)
                            .is_some_and(|p| p.channel.live.load(Ordering::Acquire))
                    }
                };
                if let Ok(conversation) = service.conversation(&id).await
                    && !conversation.shared
                {
                    let _ = service
                        .finish(&id, Some(&detail), true, Some(&read_channel.generation))
                        .await;
                }
                // 进程读循环断开且无更新进程接替时，若会话已非活跃但仍残留待生效权限，立即离线转正并广播；
                // 若仍存在待生效引导，按阶段 0.6 返工（T1）启动后台核实（绝不把断线当 CLI 已退出，只经 attach_only 探测宿主）。
                if !id.is_empty() && !replaced {
                    if service.actor_state(&id) != reclaim::ClaudeActorState::Draining {
                        service.set_actor_state(
                            &id,
                            "",
                            reclaim::ClaudeActorState::Passivated,
                            Some(false),
                        );
                    }
                    service.settle_pending_permission_on_disconnect(&id).await;
                    if let Ok(conv) = service.conversation(&id).await
                        && conv.remote_queue.has_pending_steerings()
                    {
                        service.spawn_verify_pending_steerings(id.clone());
                    }
                }
                service.cleanup_process_lifecycle(&read_channel.generation);
            }
            // 所有尾帧均已喂完 `service.ingest` 并完成收尾后才触发自然 EOF 屏障通知。
            read_finished.store(true, Ordering::Release);
            read_done.notify_waiters();
        });
        let mut process = Process {
            _child: Mutex::new(guard),
            writer,
            channel,
            initialization: Value::Null,
            shared: shared_catalog.is_some(),
            stateless_reader: c.id.is_empty(),
            catalog_epoch: catalog_epoch_override.unwrap_or_else(|| self.catalog_store.epoch()),
        };
        process.initialization = process
            .control(if let Some(catalog) = shared_catalog {
                let mut pending = c.queued_messages.clone();
                pending.extend(c.remote_queue.native_intents());
                let init_permission_mode = launch_permission_mode
                    .as_deref()
                    .or(c.permission_mode.as_deref());
                json!({"subtype":"initialize","catalog":catalog,"model":c.model,"effort":c.effort,
                    "permission_mode":init_permission_mode,"attach":attach,
                    "eager_cli":eager_cli,"catalog_from_cli":catalog_from_cli,
                    "clients":c.native_clients,"pending":pending,"native_control":c.native_control})
            } else {json!({"subtype":"initialize"})}, None)
            .await?;
        // 触发式更新：会话或模型目录启动时原生 initialize 已返回所属 WSL 账号信息，顺带更新持久化账号档案并在缺失版本标签时按需补齐。
        self.observe_native_account_init(&c.config, &process.initialization)
            .await;
        // 仅当本次启动了非 shared 原生 CLI 进程（排除 SdkReader 回传旧 sdk_catalog 的场景）时，
        // 在持 metadata 锁内复核 catalog_epoch 未变化后再写入，消除与 invalidate_models_cache 的 TOCTOU 窗口。
        if !process.shared {
            let data = normalize_models(&process.initialization);
            if data["data"].as_array().is_some_and(|m| !m.is_empty()) {
                let key = c.config.instance_id();
                self.catalog_store
                    .commit_fresh(&key, process.catalog_epoch, data, |v| {
                        crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
                            &key,
                            "claude",
                            v,
                            crate::model_catalog_cache::PersistedCatalogExtras::default(),
                        )
                    })
                    .await;
            }
        }
        Ok(Arc::new(process))
    }

    /// 后台单飞探测：仅在锁内复核内存缓存仍缺失或已过期时才真正启动 CLI，避免与空闲预热或并发请求撞车双重冷启。
    pub(super) async fn probe_models_if_needed(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
    ) -> anyhow::Result<()> {
        crate::instances::validate_instance_env_config(&config)?;
        let key = config.instance_id();
        let probe_lock =
            crate::keyed_locks::keyed_lock(&self.locks, &format!("models:{key}")).await;
        let _probe_guard = probe_lock.lock().await;
        if self.catalog_store.get_fresh(&key).await.is_some() {
            return Ok(());
        }
        if !config.is_local() {
            self.check_wsl_wake(&config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await?;
        }
        let process = self
            .catalog_process(config, cwd, crate::wsl_gateway::WakePolicy::RequireRunning)
            .await?;
        let data = normalize_models(&process.initialization);
        anyhow::ensure!(
            data["data"].as_array().is_some_and(|m| !m.is_empty()),
            "Claude 未返回可用模型"
        );
        // `catalog_process -> spawn_stdio -> launch_io` 已对非 shared 原生进程执行原子 `commit_fresh`，此处无需重复写 L1+L2。
        Ok(())
    }

    fn refresh_models_in_background(self: &Arc<Self>, config: &WslConfig, cwd: &str) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let key = config.instance_id();
        let service = self.clone();
        let cfg = config.clone();
        let cwd_owned = cwd.to_owned();
        runtime.spawn(async move {
            // OPT-046（MUST-1）：后台单飞刷新对 WSL 统一前置 RequireRunning，Stopped 时静默跳过零唤醒。
            if !cfg.is_local()
                && service
                    .check_wsl_wake(&cfg, crate::wsl_gateway::WakePolicy::RequireRunning)
                    .await
                    .is_err()
            {
                return;
            }
            let Some(_guard) = service.catalog_store.try_begin_refresh(key) else {
                return;
            };
            let _ = service.probe_models_if_needed(cfg, &cwd_owned).await;
        });
    }

    fn session_readonly_models_payload(model: &str, effort: &str) -> Value {
        let efforts: Vec<_> = (!effort.is_empty())
            .then(|| json!({"reasoningEffort": effort}))
            .into_iter()
            .collect();
        let rows: Vec<_> = (!model.is_empty())
            .then(|| {
                json!({
                    "id": model,
                    "model": model,
                    "displayName": model,
                    "supportedReasoningEfforts": efforts,
                })
            })
            .into_iter()
            .collect();
        json!({
            "ok": true,
            "backend": "claude",
            "data": rows,
            "catalogComplete": false,
            "defaultModel": model,
            "defaultReasoningEffort": effort,
        })
    }

    /// OPT-046（MUST-1）：`Stopped` WSL 下 `/api/read/models` 零唤醒只读降级：
    /// 无论 `include_available` / `force` 取何值，绝不拉起 `catalog_process` 或后台刷新；
    /// 优先返回 L1/L2 已持久化目录并标 `"wslStopped": true`，无缓存则返回只读降级快照。
    async fn try_stopped_wsl_models_fallback(
        &self,
        config: &WslConfig,
        session_fallback: Option<(&str, &str)>,
    ) -> anyhow::Result<Option<Value>> {
        if config.is_local()
            || self
                .check_wsl_wake(config, crate::wsl_gateway::WakePolicy::RequireRunning)
                .await
                .is_ok()
        {
            return Ok(None);
        }
        let key = config.instance_id();
        let cached = match self.catalog_store.get_any(&key).await {
            Some((data, _)) => Some(data),
            None => self
                .catalog_store
                .restore_from_disk(&key, |record| record.models)
                .await
                .map(|(data, _)| data),
        };
        let base = if let Some(data) = cached {
            data
        } else {
            let (model, effort) = session_fallback.unwrap_or(("", ""));
            Self::session_readonly_models_payload(model, effort)
        };
        let mut decorated = self.model_visibility(&key, base).await?;
        // OPT-046（R2-MUST-3）：停机回退无论命中旧盘缓存还是无缓存降级，一律标 catalogComplete=false，
        // 避免前端 composerCatalogController 用停机旧快照覆写 loadedAt = now()。
        decorated["catalogComplete"] = json!(false);
        decorated["wslStopped"] = json!(true);
        Ok(Some(decorated))
    }

    /// 实例的 API 设置等原生配置已改写：先持 `sdk_catalogs` 锁清除目标实例缓存，
    /// 再在同临界区内通过统一 `catalog_store` 非阻塞原子推进代数并硬驱逐 L1+L2，
    /// 确保并发 `spawn()` 一旦观测到新 `epoch` 必无法读到失效前的旧 `sdk_catalogs` 目录，
    /// 彻底消除旧目录复活窗口且不阻塞 Tokio worker（`catalog_store.entries` 为内部叶子锁，无死锁风险）。
    pub async fn invalidate_models_cache(&self, instance_id: &str) {
        let prefix = format!("{instance_id}\n");
        let mut sdk_catalogs = self.sdk_catalogs.lock().await;
        sdk_catalogs.retain(|key, _| !key.starts_with(&prefix));
        drop(sdk_catalogs);
        self.wsl_paths
            .lock()
            .await
            .retain(|(inst, _), _| inst != instance_id);
        self.catalog_store.hard_invalidate(instance_id).await;
    }

    pub async fn models_in(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
        force: bool,
    ) -> anyhow::Result<Value> {
        crate::instances::validate_instance_env_config(&config)?;
        if let Some(fallback) = self.try_stopped_wsl_models_fallback(&config, None).await? {
            return Ok(fallback);
        }
        // 用户要求同一类型实例共用模型目录；项目及会话不参与缓存键，刷新仍沿用五分钟有效期。
        let key = config.instance_id();
        if !force {
            // 三层 SWR：经统一 `catalog_store` 查 L1 -> 查 L2 持久化盘（内部自动带 epoch 校验与精确剩余新鲜期）。
            let hit = match self.catalog_store.get_any(&key).await {
                Some(entry) => Some(entry),
                None => {
                    self.catalog_store
                        .restore_from_disk(&key, |record| record.models)
                        .await
                }
            };
            if let Some((data, fresh)) = hit {
                if !fresh {
                    self.refresh_models_in_background(&config, "");
                }
                return self.model_visibility(&key, data).await;
            }
        }
        let probe_lock =
            crate::keyed_locks::keyed_lock(&self.locks, &format!("models:{key}")).await;
        let _probe_guard = probe_lock.lock().await;
        if !force && let Some(data) = self.catalog_store.get_fresh(&key).await {
            return self.model_visibility(&key, data).await;
        }
        if let Some(fallback) = self.try_stopped_wsl_models_fallback(&config, None).await? {
            return Ok(fallback);
        }
        let process = self
            .catalog_process(config, cwd, crate::wsl_gateway::WakePolicy::RequireRunning)
            .await?;
        let data = normalize_models(&process.initialization);
        anyhow::ensure!(
            data["data"].as_array().is_some_and(|m| !m.is_empty()),
            "Claude 未返回可用模型"
        );
        // `catalog_process -> spawn_stdio -> launch_io` 已按精确 `process.catalog_epoch` 原子提交 L1+L2，无需重复提交。
        self.model_visibility(&key, data).await
    }

    pub(super) async fn model_visibility(
        &self,
        instance: &str,
        catalog: Value,
    ) -> anyhow::Result<Value> {
        // 仅在目标 Claude 实例当前原生配置确为 API 模式时叠加 apiModels 显示名，
        // 切回账号登录后即使残留旧 apiModels 偏好也不覆盖账号原生目录。
        let environments = crate::preferences::detect(&self.directory, false).await;
        let is_api_mode =
            crate::instance_settings::is_claude_instance_api_mode(&environments, instance);
        // 模型能力仍来自同一 WSL CLI；展示偏好按请求时的实例重新叠加，不污染五分钟原生目录缓存。
        Ok(
            crate::instance_settings::decorate_claude_model_visibility_for_mode(
                &self.directory,
                instance,
                catalog,
                is_api_mode,
            )?,
        )
    }

    pub(super) async fn catalog_process(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<Arc<Process>> {
        let linux_cwd = self
            .resolve_linux_cwd_with_policy(&config, cwd, wake_policy)
            .await?;
        let c = Conversation::new_empty(
            String::new(),
            uuid::Uuid::new_v4().to_string(),
            Value::Null,
            cwd.into(),
            linux_cwd,
            config,
            String::new(),
            false,
        );
        // 模型与 Skill 目录共用原生初始化方式；探测不恢复已有会话，不发送模型消息。
        self.spawn_stdio_with_policy(&c, wake_policy).await
    }

    pub async fn session_models(
        self: &Arc<Self>,
        id: &str,
        include_available: bool,
        force: bool,
    ) -> anyhow::Result<Value> {
        if Self::is_subagent_id(id) {
            let catalog = self.subagent_models(id).await?;
            return self
                .model_visibility(&self.instance_id(id).await?, catalog)
                .await;
        }
        let c = self.conversation(id).await?;
        if let Some(fallback) = self
            .try_stopped_wsl_models_fallback(&c.config, Some((&c.model, &c.effort)))
            .await?
        {
            return Ok(fallback);
        }
        let key = c.config.instance_id();
        if (!force || !include_available)
            && let Some((data, fresh)) = self.catalog_store.get_any(&key).await
        {
            // 浏览历史（!include_available）只复用已有实例目录，不启动 CLI；
            // 显式打开选择器（include_available && !force）命中过期缓存时先返回旧目录并在用户 Home 后台单飞刷新。
            if !fresh && include_available {
                self.refresh_models_in_background(&c.config, "");
            }
            return self.model_visibility(&key, data).await;
        }
        if !force {
            let process = self
                .processes
                .lock()
                .await
                .get(id)
                .filter(|p| p.channel.live.load(Ordering::Acquire))
                .cloned();
            if let Some(process) = process {
                let data = normalize_models(&process.initialization);
                if data["data"].as_array().is_some_and(|rows| !rows.is_empty()) {
                    // 仅在 L1 尚无该实例缓存且 `process.catalog_epoch` 一致时原子回填，
                    // 既兼容 API 变更后新启动进程补填缓存，又杜绝锁外判空 TOCTOU 覆盖更新目录或老进程非法续命。
                    self.catalog_store
                        .commit_fresh_if_missing(&key, process.catalog_epoch, data.clone(), |v| {
                            crate::model_catalog_cache::PersistedModelCatalog::from_fresh_models(
                                &key,
                                "claude",
                                v,
                                crate::model_catalog_cache::PersistedCatalogExtras::default(),
                            )
                        })
                        .await;
                    return self.model_visibility(&key, data).await;
                }
            }
        }
        if !force || !include_available {
            if let Some((persisted, fresh)) = self
                .catalog_store
                .restore_from_disk(&key, |record| record.models)
                .await
            {
                if !fresh && include_available {
                    self.refresh_models_in_background(&c.config, "");
                }
                return self.model_visibility(&key, persisted).await;
            }
        }
        if c.discovered && !include_available {
            // 浏览历史及自动刷新保持只读；完整选项仅在用户打开模型选择器时初始化同一实例的 CLI。
            let payload = Self::session_readonly_models_payload(&c.model, &c.effort);
            return self.model_visibility(&key, payload).await;
        }
        // 历史与新建共用同一实例目录及默认值，当前模型/等级仍由各会话自身保存。
        self.models_in(c.config.clone(), &c.cwd, force).await
    }

    pub async fn project_trust(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
        confirmed_path: Option<&str>,
        authorization: Option<&HarnessAuthorization>,
    ) -> anyhow::Result<Value> {
        let wake_policy = if confirmed_path.is_some() {
            crate::wsl_gateway::WakePolicy::AllowWake(
                crate::wsl_gateway::WakeReason::UserSendOrCreate,
            )
        } else {
            crate::wsl_gateway::WakePolicy::RequireRunning
        };
        self.project_trust_with_linux_cwd(
            config,
            cwd,
            None,
            confirmed_path,
            authorization,
            wake_policy,
        )
        .await
    }

    pub(super) async fn project_trust_with_linux_cwd(
        self: &Arc<Self>,
        config: WslConfig,
        cwd: &str,
        pre_resolved_linux_cwd: Option<&str>,
        confirmed_path: Option<&str>,
        authorization: Option<&HarnessAuthorization>,
        wake_policy: crate::wsl_gateway::WakePolicy,
    ) -> anyhow::Result<Value> {
        if confirmed_path.is_some() && authorization.is_none() {
            return Err(error(403, "确认目录信任需要当前写入授权"));
        }
        crate::instances::validate_instance_env_config(&config)?;
        let managed = cwd.is_empty();
        let linux_cwd = if let Some(resolved) = pre_resolved_linux_cwd.filter(|_| !managed) {
            resolved.to_owned()
        } else {
            let directory = if managed {
                self.directory.join("claude-workspaces")
            } else {
                PathBuf::from(cwd)
            };
            self.resolve_linux_cwd_with_policy(
                &config,
                directory.to_str().context("Claude 项目目录编码无效")?,
                wake_policy,
            )
            .await?
        };
        let mut result = if config.is_local() {
            if confirmed_path.is_some()
                && let Some(auth) = authorization
            {
                auth.check().await?;
            }
            let service = self.clone();
            let cwd_owned = linux_cwd.clone();
            let expected_owned = confirmed_path.map(str::to_owned);
            tokio::time::timeout(
                Duration::from_secs(15),
                tokio::task::spawn_blocking(move || {
                    local::trust::inspect_or_confirm_cached(
                        &service.local_trust_cache,
                        &cwd_owned,
                        managed,
                        expected_owned.as_deref(),
                    )
                }),
            )
            .await
            .map_err(|_| error(503, "目录信任检查超时，首条消息尚未发送"))?
            .map_err(|_| error(503, "目录信任检查失败，首条消息尚未发送"))?
        } else {
            // WSL 实例直接复用实例级常驻快通道读取器进程与内存配置文件指纹缓存，避免每次写脚本并连起多次 wsl.exe / bash -lc。
            let reader = self
                .native_fast_reader_with_policy(&config, wake_policy)
                .await
                .context("无法检查 Claude 项目目录信任，首条消息尚未发送")?;
            tokio::time::timeout(
                Duration::from_secs(15),
                reader.control(
                    json!({
                        "subtype": "project_trust",
                        "cwd": linux_cwd,
                        "managed": managed,
                        "confirm": confirmed_path.is_some(),
                        "expectedPath": confirmed_path,
                    }),
                    authorization,
                ),
            )
            .await
            .map_err(|_| error(503, "目录信任检查超时，首条消息尚未发送"))?
            .map_err(|err| {
                if err.downcast_ref::<ApiError>().is_some_and(|e| {
                    e.is_device_auth() || e.is_backend_auth_required() || e.status_code() == 403
                }) {
                    err
                } else {
                    error(503, "目录信任检查失败，首条消息尚未发送")
                }
            })?
        };
        if result["ok"] != true {
            return Err(error(
                409,
                "无法安全确认或保存 Claude 目录信任，首条消息尚未发送，请核对后重试",
            ));
        }
        result["instanceId"] = json!(config.instance_id());
        result["instanceLabel"] = json!(crate::instances::label(
            "claude",
            &config.distribution,
            &config.user
        ));
        Ok(result)
    }

    pub(super) async fn start_turn(
        &self,
        id: &str,
        process: &Process,
        content: Vec<Value>,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        self.check_permanent_deletion(id).await?;
        if process.shared {
            return self
                .enqueue_shared(id, process, payload, authorization)
                .await;
        }
        let turn_id = uuid::Uuid::new_v4().to_string();
        let user_id = payload["clientUserMessageId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let view_content: Vec<_> = content
            .iter()
            .map(|part| {
                projection::base64_image_part_to_data_url(part).unwrap_or_else(|| part.clone())
            })
            .collect();
        let started_at_ms = now_ms();
        let mut turn = json!({
            "id": turn_id,
            "status": "inProgress",
            "itemsView": "full",
            "itemsComplete": true,
            "startedAt": started_at_ms,
            "turnStartedAtMs": started_at_ms,
            "items": [{
                "type": "userMessage",
                "id": user_id,
                "clientId": user_id,
                "content": view_content,
                "sentAtMs": started_at_ms
            }]
        });
        ProtoTurnMut::new(&mut turn).set_process(process.channel.generation.as_str());
        self.change(|saved| {
            let c = saved
                .conversations
                .get_mut(id)
                .context("Claude 会话不存在")?;
            let mut turn = turn.clone();
            // 原生任务清单跨轮次延续：新轮次从上一轮的最终清单开始。
            if let Some(tasks) = c.turns.last().and_then(tools::carried_tasks) {
                ProtoTurnMut::new(&mut turn).set_claude_task_seed(tasks);
            }
            c.turns.push(turn);
            c.updated_at = now_ms();
            // 用户要求（OPT-017）：发送新消息开始新轮次时同步清除此前保留的手动/自动未读标记。
            c.unread = false;
            // 发送前持久保存原生会话身份和派发意图；成功写入后不再因另一次落盘失败误报“未发送”。
            c.resumed = true;
            // OPT-058 MUST-1：非共享直发在落盘新轮次时同步记录受管暂存批次（出站 Base64 后正文不含磁盘路径）。
            c.record_staged_batches_from_payload(
                &self.directory,
                payload,
                Some(authorization.device.id.as_str()),
            );
            Ok(())
        })
        .await?;
        let mut emitted_turn = turn;
        crate::public_sanitize::sanitize_public_turn(
            &mut emitted_turn,
            crate::public_sanitize::SanitizeProfile::ClaudeCompat,
        );
        self.publish(json!({"method":"turn/started","params":{"threadId":id,"turn":emitted_turn}}));
        let conv = self.conversation(id).await?;
        let native_id = conv.native_id;
        let is_local = conv.config.is_local();
        crate::send_timing::set_turn_id(&turn_id);
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            controller
                .tunnel
                .send_timing_tracker()
                .register_current(id, Some(&turn_id));
        }
        let write_result = {
            let _stage = crate::send_timing::stage("claudeWriteInputMs");
            process
                .write(
                    json!({"type":"user","session_id":native_id,
                "uuid":user_id,"parent_tool_use_id":null,"message":{"role":"user","content":content}}),
                    Some(authorization),
                )
                .await
        };
        if let Err(failure) = write_result {
            let _ = self
                .finish(
                    id,
                    Some("消息派发结果待核对，未自动重发"),
                    true,
                    Some(&process.channel.generation),
                )
                .await;
            return Err(failure);
        }
        let transport = if is_local {
            "claude-local-stdio"
        } else {
            "claude-wsl-stdio"
        };
        Ok(
            json!({"ok":true,"threadId":id,"confirmed":true,"turnId":turn_id,
            "clientUserMessageId":user_id,"executionTransport":transport}),
        )
    }

    /// 仅当当前运行进程代次与 `generation` 匹配时持久修改会话（先释放 `processes` 锁再进入 `self.change`）。
    async fn change_if_generation_matches(
        &self,
        id: &str,
        generation: &str,
        mutate: impl FnOnce(&mut Conversation),
    ) -> anyhow::Result<()> {
        if self
            .processes
            .lock()
            .await
            .get(id)
            .is_some_and(|p| p.channel.generation == generation)
        {
            self.change(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                mutate(c);
                Ok(())
            })
            .await?;
        }
        Ok(())
    }

    pub(super) async fn ingest(
        &self,
        id: &str,
        generation: &str,
        mut frame: Value,
    ) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) {
            return Ok(());
        }
        if id.is_empty() {
            return Ok(());
        } // 模型能力探测没有用户会话，不产生列表记录。
        if frame["type"] == "shared_snapshot" {
            return self.ingest_shared(id, generation, &frame).await;
        }
        if frame["type"] == "shared_delta" {
            return self.ingest_shared_delta(id, generation, &frame).await;
        }
        if frame["type"] == "shared_preview" {
            return self.ingest_shared_preview(id, generation, &frame).await;
        }
        if frame["type"] == "shared_compaction_started" {
            self.ingest_compaction_start(id, generation, &frame).await;
            return Ok(());
        }
        if frame["type"] == "shared_edit_progress" {
            if let Some(stage) = frame["stage"].as_str() {
                self.publish(json!({
                    "method": "thread/editProgress",
                    "params": { "threadId": id, "stage": stage }
                }));
            }
            return Ok(());
        }
        if frame["type"] == "shared_native_command_intent" {
            self.change_if_generation_matches(id, generation, |c| {
                c.native_control = frame["native_control"].clone();
            })
            .await?;
            return Ok(());
        }
        if frame["type"] == "shared_delivery_intent" {
            self.change_if_generation_matches(id, generation, |c| {
                c.remote_queue.remember_intent(&frame["intent"]);
            })
            .await?;
            return Ok(());
        }
        // 每轮绑定实际进程代次；退出或重连中的旧进程不能修改新轮次、审批和正文。
        if !self
            .saved
            .read_snapshot()
            .get(id)
            .and_then(|c| c.turns.last())
            .is_some_and(|t| is_in_progress_turn_for_generation(t, Some(generation)))
        {
            return Ok(());
        }
        if frame["type"] == "control_request" {
            let request_id = frame["request_id"].as_str().context("Claude 请求缺少 ID")?;
            let request = {
                let saved = self.saved.lock().await;
                let perm_ctx = saved
                    .conversations
                    .get(id)
                    .filter(|c| !c.deleted)
                    .map(claude_permission_context_from_conversation)
                    .unwrap_or_default();
                permission_request_with_context(id, request_id, &frame["request"], perm_ctx)?
            };
            self.requests
                .lock()
                .await
                .entry(id.into())
                .or_default()
                .insert(request_id.into(), request);
            self.requests_changed(id).await;
            return Ok(());
        }
        if frame["type"] == "control_cancel_request" {
            if let Some(requests) = self.requests.lock().await.get_mut(id) {
                requests.remove(frame["request_id"].as_str().unwrap_or(""));
            }
            self.requests_changed(id).await;
            return Ok(());
        }
        if frame["type"] == "result" {
            // SDK 的 modelUsage.contextWindow 是原生报告；只补最后请求所属模型的容量，不拿结果累计 tokens 替换请求用量。
            let usage = self
                .change(|saved| {
                    let Some(c) = saved.conversations.get_mut(id).filter(|c| !c.deleted) else {
                        return Ok(None);
                    };
                    let model = c.token_usage["model"].as_str().unwrap_or("");
                    let (capacity, source) =
                        model_context_capacity(model, &json!({"modelUsage":frame["modelUsage"]}));
                    let Some(capacity) = capacity else {
                        return Ok(None);
                    };
                    let previous = c.token_usage.clone();
                    c.token_usage["modelContextWindow"] = json!(capacity);
                    c.token_usage["modelContextWindowSource"] = source;
                    if let Some(usage) = c.token_usage.as_object_mut() {
                        usage.remove("usedPercentage");
                    }
                    Ok((previous != c.token_usage).then(|| c.token_usage.clone()))
                })
                .await?;
            if let Some(usage) = usage {
                self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
            }
            let failure = (frame["is_error"] == true).then(|| {
                frame["result"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| frame["errors"].to_string())
            });
            return self
                .finish(id, failure.as_deref(), false, Some(generation))
                .await;
        }
        let mut usage = if frame["type"] == "assistant" {
            let initialization = self
                .processes
                .lock()
                .await
                .get(id)
                .map(|process| process.initialization.clone())
                .unwrap_or(Value::Null);
            native_token_usage(std::slice::from_ref(&frame), &initialization)
        } else {
            Value::Null
        };
        let mut saved = self.saved.lock().await;
        let Some(c) = saved.conversations.get_mut(id).filter(|c| !c.deleted) else {
            return Ok(());
        };
        if frame["type"] == "system"
            && frame["subtype"] == "init"
            && c.model.is_empty()
            && let Some(model) = frame["model"].as_str()
        {
            c.model = model.into();
        }
        let Some(turn) = c.turns.last_mut().filter(|t| t["status"] == "inProgress") else {
            // 非共享路径下压缩边界可能在轮末或独立压缩完成时到达，此时没有 inProgress 轮次也不能直接丢弃。
            if frame["type"] == "system" && frame["subtype"] == "compact_boundary" {
                usage = c.token_usage.clone();
                super::projection::apply_compact_boundary(&mut usage, &frame);
                let usage_changed = !usage.is_null() && c.token_usage != usage;
                if usage_changed {
                    c.token_usage = usage.clone();
                    c.updated_at = now_ms();
                    self.persist_locked(&mut saved).await?;
                    drop(saved);
                    self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
                }
            }
            return Ok(());
        };
        if frame["type"] == "stream_event"
            && frame["event"]["type"] == "content_block_delta"
            && frame["timestampMs"].is_null()
        {
            // 原生流式片段没有时间戳时，以独立服务实际收到片段的毫秒时间记录首 Token；不用完整回复时间替代。
            frame["timestampMs"] = json!(now_ms());
        }
        let turn_id = turn["id"].clone();
        let previous_plan = turn["plan"].clone();
        let changed = project_frame(turn, &frame);
        if frame["type"] == "system" && frame["subtype"] == "compact_boundary" {
            usage = c.token_usage.clone();
            super::projection::apply_compact_boundary(&mut usage, &frame);
        }
        // 任务清单合成的计划沿用 Codex 计划事件推送，网页按轮次字段版本合并。
        let plan = (turn["plan"] != previous_plan).then(|| turn["plan"].clone());
        c.updated_at = now_ms();
        let usage_changed = !usage.is_null() && c.token_usage != usage;
        if usage_changed {
            c.token_usage = usage.clone();
        }
        if frame["type"] != "stream_event" {
            self.persist_locked(&mut saved).await?;
        }
        drop(saved);
        for mut item in changed {
            crate::public_sanitize::sanitize_public_item(
                &mut item,
                crate::public_sanitize::SanitizeProfile::ClaudeCompat,
            );
            self.publish(json!({"method":"item/updated","params":{"threadId":id,"turnId":turn_id,"item":item}}));
        }
        if let Some(plan) = plan {
            self.publish(json!({"method":"turn/plan/updated","params":{"threadId":id,"turnId":turn_id,"plan":plan}}));
        }
        if usage_changed {
            self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
        }
        Ok(())
    }

    async fn live_process_for_generation(
        &self,
        id: &str,
        generation: &str,
    ) -> Option<Arc<Process>> {
        if self.deletions.confirmed_thread(id) {
            return None;
        }
        let processes = self.processes.lock().await;
        processes
            .get(id)
            .filter(|p| p.channel.generation == generation)
            .cloned()
    }

    pub(super) async fn ingest_shared(
        &self,
        id: &str,
        generation: &str,
        frame: &Value,
    ) -> anyhow::Result<()> {
        let Some(process) = self.live_process_for_generation(id, generation).await else {
            return Ok(());
        };
        let initialization = process.initialization.clone();
        if let Some((payload, Some((offset, inode)))) =
            sdk::parse_shared_transcript_payload("shared_snapshot", None, None, frame.clone())
        {
            let mut cache = self
                .shared_delta_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if cache.len() >= 64
                && !cache.contains_key(id)
                && let Some(oldest_key) = cache
                    .iter()
                    .min_by_key(|(_, (_, _, touched_at))| *touched_at)
                    .map(|(k, _)| k.clone())
            {
                cache.remove(&oldest_key);
            }
            let mut slot = None;
            let mut baseline = sdk::TranscriptBaseline::default();
            if sdk::apply_shared_transcript_payload(
                &mut slot,
                &mut baseline,
                payload,
                Some((offset, inode)),
            )
            .is_ok()
                && let Some(snapshot) = slot
            {
                cache.insert(id.to_owned(), (snapshot, baseline, Instant::now()));
            }
        }
        self.apply_shared_snapshot(id, generation, frame, initialization, true)
            .await
    }

    /// OPT-046（2-b3）：处理上层直接收到的 `shared_delta`（`SharedTranscriptPayload::AppendDelta`）帧：
    /// 偏移与 inode 衔接时在有界缓存内增量合并并复用 `apply_shared_snapshot`；
    /// 发生偏移/inode 失配或缺少基线时绝不脏改原历史，立即异步触发全量 `FullSnapshot` 重同步。
    pub(super) async fn ingest_shared_delta(
        &self,
        id: &str,
        generation: &str,
        frame: &Value,
    ) -> anyhow::Result<()> {
        let Some(process) = self.live_process_for_generation(id, generation).await else {
            return Ok(());
        };
        let Some((payload, cursor)) =
            sdk::parse_shared_transcript_payload("shared_delta", None, None, frame.clone())
        else {
            return Ok(());
        };
        let merged = {
            let mut cache = self
                .shared_delta_cache
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match cache.get_mut(id) {
                Some((snapshot, baseline, touched_at)) => {
                    let mut slot = Some(snapshot.clone());
                    let mut next_baseline = *baseline;
                    match sdk::apply_shared_transcript_payload(
                        &mut slot,
                        &mut next_baseline,
                        payload,
                        cursor,
                    ) {
                        Ok(()) => {
                            let updated = slot.unwrap_or_else(|| snapshot.clone());
                            *snapshot = updated.clone();
                            *baseline = next_baseline;
                            *touched_at = Instant::now();
                            Ok(updated)
                        }
                        Err(mismatch) => Err(mismatch),
                    }
                }
                None => Err(sdk::TranscriptDeltaApplyError::MissingBaseSnapshot),
            }
        };
        match merged {
            Ok(snapshot) => {
                self.apply_shared_snapshot(
                    id,
                    generation,
                    &snapshot,
                    process.initialization.clone(),
                    true,
                )
                .await
            }
            Err(mismatch) => {
                diagnose_event(
                    "claude.runtime.delta_mismatch_resync",
                    json!({
                        "threadId": id,
                        "reason": format!("{mismatch:?}"),
                    }),
                );
                drop(process.spawn_detached_control(json!({
                    "subtype": "shared_sync",
                    "full_snapshot": true,
                })));
                Ok(())
            }
        }
    }
}

/// 递归计算全轮次投影列表的确定性 FNV-1a 64 位内容摘要（经 `TurnRef` 忽略终态轮次纯运行时进程代次）；
/// 永不返回 `0`（`0` 保留给尚未计算摘要的旧版存量会话）。
pub(super) fn digest_projected_turns_ignoring_process<T: std::borrow::Borrow<Value>>(
    turns: &[T],
) -> u64 {
    fn feed(h: &mut u64, bytes: &[u8]) {
        for &b in bytes {
            *h = (*h ^ u64::from(b)).wrapping_mul(0x1000_0000_01b3);
        }
        *h = (*h ^ 0xff).wrapping_mul(0x1000_0000_01b3);
    }
    fn hash_val(h: &mut u64, v: &Value) {
        match v {
            Value::Null => feed(h, b"N"),
            Value::Bool(b) => feed(h, if *b { b"T" } else { b"F" }),
            Value::Number(n) => {
                feed(h, b"D");
                feed(h, n.to_string().as_bytes());
            }
            Value::String(s) => {
                feed(h, b"S");
                feed(h, &(s.len() as u64).to_le_bytes());
                feed(h, s.as_bytes());
            }
            Value::Array(arr) => {
                feed(h, b"A");
                feed(h, &(arr.len() as u64).to_le_bytes());
                for item in arr {
                    hash_val(h, item);
                }
            }
            Value::Object(map) => {
                feed(h, b"O");
                let mut entries: Vec<(&str, &Value)> =
                    map.iter().map(|(k, val)| (k.as_str(), val)).collect();
                entries.sort_unstable_by_key(|(k, _)| *k);
                for (k, val) in entries {
                    feed(h, k.as_bytes());
                    hash_val(h, val);
                }
                feed(h, b"E");
            }
        }
    }
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    feed(&mut h, &(turns.len() as u64).to_le_bytes());
    for turn in turns {
        let val = turn.borrow();
        let terminal = matches!(
            val["status"].as_str(),
            Some("completed" | "failed" | "interrupted")
        );
        if val.is_object() {
            feed(&mut h, b"O");
            let mut entries: Vec<(&str, &Value)> = Vec::new();
            TurnRef::new(val).for_each_field_ignoring_process(terminal, |k, item| {
                entries.push((k, item));
            });
            entries.sort_unstable_by_key(|(k, _)| *k);
            for (k, item) in entries {
                feed(&mut h, k.as_bytes());
                hash_val(&mut h, item);
            }
            feed(&mut h, b"E");
        } else {
            hash_val(&mut h, val);
        }
    }
    if h == 0 { 1 } else { h }
}

struct ColdSnapshotApplyInput<'a> {
    id: &'a str,
    generation: &'a str,
    frame: &'a Value,
    native_id: &'a str,
    usage: &'a Value,
    native_clients: &'a BTreeMap<String, String>,
    anchor: &'a Option<native_controls::CompactionAnchor>,
    completed_replies: &'a std::collections::HashSet<&'a str>,
    cold_page: &'a ColdUnchangedPage,
}

type SharedSnapshotApplyResult = (
    Option<Value>,
    bool,
    bool,
    bool,
    Vec<(Value, String)>,
    Vec<crate::conversation_naming::SettledTurn>,
    Vec<String>,
    bool,
    bool,
    bool,
    Option<Value>,
    bool,
    String,
    bool,
    bool,
);

impl Claude {
    /// OPT-046（1-b2）：冷会话锁外轻量核对 `projected` 与已落盘历史是否全轮次等价（忽略终态 `_process` 代次差异），
    /// 命中时全程不访问 `c.turns` 加载路径，保证 0 字节 `TurnSlot` 零击穿、SQLite 零重写；
    /// 任意前序或末轮变更均会改变全轮次摘要，安全回退完整同步绝不静默丢数据。
    pub(super) async fn check_cold_snapshot_unchanged(
        &self,
        id: &str,
        c: &Conversation,
        frame: &Value,
        projected: &[Value],
        projected_digest: u64,
    ) -> Option<ColdUnchangedPage> {
        if !c.shared || c.deleted || c.turns.loaded_arc().is_some() {
            return None;
        }
        let native_id = frame["native_id"].as_str()?;
        if c.resumed && c.native_id != native_id {
            return None;
        }
        if frame["first_tokens"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
            || frame["first_tokens"]["messages"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
        {
            return None;
        }
        // 已落盘全轮次摘要时先 O(1) 校验全轮次内容一致（覆盖前序 0..N-1 轮与含拆离大输出/图片的末轮）。
        if c.projected_turns_digest != 0 && c.projected_turns_digest != projected_digest {
            return None;
        }
        let _ = self
            .session_store
            .resolve_fresh_read_source(id, None, || self.export_session_store_snapshot(id))
            .await
            .ok()?;
        let page = self
            .session_store
            .query_history_page(id.to_owned(), None, 1, false)
            .await
            .ok()?;
        if page.turn_ids.len() != projected.len() {
            return None;
        }
        let ids_match = page
            .turn_ids
            .iter()
            .zip(projected.iter())
            .all(|(stored_id, turn)| turn["id"].as_str() == Some(stored_id.as_str()));
        if !ids_match {
            return None;
        }
        if c.projected_turns_digest == 0 {
            // 尚未记录全轮次摘要的存量旧会话：仅单轮且未裁剪输出时允许直走冷快路径；
            // 多轮或含拆离输出回退一次完整比对并补写 projected_turns_digest，确保前序轮次零静默漏更。
            if projected.len() > 1 {
                return None;
            }
            if let Some(last_proj) = projected.last() {
                let stored_entry = page.turns_desc.into_iter().next()?;
                let has_deferred_output = stored_entry.has_deferred_output;
                let stored_last = stored_entry.into_internal_turn();
                let item_output_truncated = stored_last["items"].as_array().is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| elves_protocol_types::ItemRef::new(item).is_output_truncated())
                });
                if has_deferred_output
                    || item_output_truncated
                    || !turn_equal_ignoring_terminal_process(&stored_last, last_proj)
                {
                    return None;
                }
            }
        }
        Some(ColdUnchangedPage {
            turn_ids: page.turn_ids,
            latest_plan: page.latest_plan.unwrap_or_else(|| json!([])),
        })
    }

    /// 针对已确认历史未变化的冷会话在锁内仅更新轻量元数据（零触碰 `c.turns`，无元数据改动时零写盘）。
    async fn try_apply_cold_unchanged_snapshot(
        &self,
        input: &ColdSnapshotApplyInput<'_>,
        projected: &mut [Value],
    ) -> anyhow::Result<Option<SharedSnapshotApplyResult>> {
        let ColdSnapshotApplyInput {
            id,
            generation,
            frame,
            native_id,
            usage,
            native_clients,
            anchor,
            completed_replies,
            cold_page,
        } = *input;
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        let mut saved_guard = self.saved.lock().await;
        if self.is_storage_failed() {
            return Err(Self::storage_failed_error());
        }
        let saved: &mut Saved = &mut saved_guard;
        // 若持锁期间已被其他路径加载，退出冷快路径交由热路径处理。
        let Some(ro) = saved.conversations.get(id) else {
            return Err(anyhow::anyhow!("Claude 会话不存在"));
        };
        if ro.turns.loaded_arc().is_some() {
            return Ok(None);
        }
        self.saved.suppress_drop_publish();
        let prev_published = self.saved.read_snapshot();
        let c = saved
            .conversations
            .get_mut_silent(id)
            .context("Claude 会话不存在")?;
        anyhow::ensure!(c.shared && !c.deleted, "会话不使用共享传输");
        anyhow::ensure!(
            !c.resumed || c.native_id == native_id,
            "原生会话 UUID 不匹配，未替换原历史"
        );
        let mut mutated = false;
        let spent_before = c.spent_requests.clone();
        c.compaction_anchor = anchor.clone();
        let view_time = now_ms();
        let previous_view = c.view_at(view_time);
        let (nc_mutated, perm_settings_event) =
            apply_snapshot_native_control(id, c, frame, &previous_view);
        if nc_mutated {
            mutated = true;
        }
        let previous_queue = c.queue_snapshot(&self.epoch);
        if c.native_id != native_id {
            c.native_id = native_id.into();
            mutated = true;
        }
        if c.native_status != frame["native_status"] {
            c.native_status = frame["native_status"].clone();
            mutated = true;
        }
        if let Some(receipts) = frame["background_task_results"].as_array()
            && let Some(map) = c.native_status.as_object_mut()
            && map.get("taskReceipts") != Some(&json!(receipts))
        {
            map.insert("taskReceipts".into(), json!(receipts));
            mutated = true;
        }
        let usage_changed = c.token_usage != *usage;
        if usage_changed {
            c.token_usage = usage.clone();
            mutated = true;
        }
        if c.native_clients != *native_clients {
            c.native_clients = native_clients.clone();
            mutated = true;
        }
        let pending = frame["pending"].as_array().cloned().unwrap_or_default();
        let raw_messages = frame["messages"].as_array().map(Vec::as_slice);
        let naming_accepted = c.remote_queue.naming_confirmations(
            projected,
            &c.native_clients,
            &pending,
            raw_messages,
        );
        let pending_steerings_changed = c.remote_queue.reconcile_with_staged(
            &self.directory,
            &mut c.staged_batches,
            projected,
            &c.native_clients,
            &pending,
            raw_messages,
        );
        if pending_steerings_changed {
            mutated = true;
        }
        let accepted: Vec<_> = pending
            .into_iter()
            .filter(|p| p["deliveryConfirmed"] != false)
            .collect();
        if c.queued_messages != accepted {
            c.remote_queue.changed();
            c.queued_messages = accepted;
            mutated = true;
        }
        if !c.resumed {
            c.resumed = true;
            mutated = true;
        }
        if merge_snapshot_retired_usage(c, frame)? {
            mutated = true;
        }
        if let Some(head) = frame.get("history_head") {
            let next_head = head.as_str().unwrap_or("");
            if c.native_history_head != next_head {
                c.native_history_head = next_head.into();
                mutated = true;
            }
        }
        if !generation.starts_with("native-history-") && c.discovered {
            c.discovered = false;
            mutated = true;
        }
        c.remote_queue.observe_turns(projected, &c.native_status);
        c.remote_queue.observe_final_reply(completed_replies);
        c.remote_queue.observe_compaction(&c.native_control);
        let needs_compaction_restore = c.compaction_model_restore.is_some()
            && !c.active()
            && !matches!(
                c.native_control["compaction"]["state"].as_str(),
                Some("pending" | "running")
            )
            && !c.remote_queue.is_awaiting_compaction();
        let needs_idle_permission_sync = c.has_idle_permission_sync_hint();
        let view = c.view_at(view_time);
        let changed = pending_steerings_changed
            || previous_view != view
            || previous_queue != c.queue_snapshot(&self.epoch);
        let update = changed.then(|| {
            if pending_steerings_changed {
                c.build_history_update_params_from_cold_page(
                    &self.epoch,
                    view_time,
                    &cold_page.turn_ids,
                    &cold_page.latest_plan,
                )
            } else {
                c.build_history_update_params(&self.epoch, view_time, false, &[], false)
            }
        });
        let needs_pending_steering_check = !generation.starts_with("native-history-")
            && c.native_status["sessionAlive"] == false
            && c.remote_queue.has_pending_steerings();
        let ledger_changed = c.spent_requests != spent_before;
        let inst_id = c.config.instance_id();
        let cli_alive = c.native_status["sessionAlive"] == true;
        let active_now = c.active();
        if mutated {
            saved.conversations.touch();
            let changed_ids =
                Self::diff_mirror_conversation_ids(&prev_published, &saved.conversations);
            self.saved.publish(saved);
            self.saved.record_pending_mirror_ids(changed_ids);
            drop(saved_guard);
            self.schedule_flush();
        } else {
            drop(saved_guard);
        }
        Ok(Some((
            update,
            usage_changed,
            false,
            false,
            naming_accepted,
            Vec::new(),
            Vec::new(),
            ledger_changed,
            needs_compaction_restore,
            needs_idle_permission_sync,
            perm_settings_event,
            needs_pending_steering_check,
            inst_id,
            cli_alive,
            pending_steerings_changed || active_now,
        )))
    }

    pub(super) async fn apply_shared_snapshot(
        &self,
        id: &str,
        generation: &str,
        frame: &Value,
        mut initialization: Value,
        track_unread: bool,
    ) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) {
            return Ok(());
        }
        // 用户要求重连及配置变化后容量同步更新；只使用本代 WSL 桥接报告，空配置也明确清除旧值，不能串到其他模型/环境。
        if let Some(context) = frame.get("context_configuration") {
            initialization["contextConfiguration"] = context.clone();
        }
        let usage = native_token_usage(
            frame["messages"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default(),
            &initialization,
        );
        let native_id = frame["native_id"]
            .as_str()
            .context("共享会话缺少原生身份")?;
        anyhow::ensure!(
            uuid::Uuid::parse_str(native_id).is_ok(),
            "Claude 原生会话身份无效"
        );
        // 用户要求缩短操作等待：先在持锁之外完成会话无关的解析与投影（实测 19 MB 历史约 0.3 秒），
        // 持锁期间只做与当前会话状态相关的合并，其他请求不再排在整段投影之后。
        let native_clients: BTreeMap<String, String> =
            serde_json::from_value(frame["clients"].clone())?;
        let (mut projected, anchor, completed_replies) =
            project_anchored_history(frame, generation);
        subagents::decorate_turns(id, &mut projected);
        let projected_digest = digest_projected_turns_ignoring_process(&projected);
        // OPT-046（1-b2）：若目标会话当前为冷态（TurnSlot 未加载）且原生历史与 SQLite 一致（忽略终态 _process 代次），
        // 走零击穿冷快路径仅更新必要轻量元数据，绝不反序列化击穿 TurnSlot 或重写 SQLite。
        let cold_unchanged = {
            let cold_snap = self
                .saved
                .read_snapshot()
                .get(id)
                .filter(|c| c.shared && !c.deleted && c.turns.loaded_arc().is_none())
                .cloned();
            match cold_snap {
                Some(ref c) => {
                    self.check_cold_snapshot_unchanged(id, c, frame, &projected, projected_digest)
                        .await
                }
                None => None,
            }
        };
        let cold_result = if let Some(ref cold_page) = cold_unchanged {
            let input = ColdSnapshotApplyInput {
                id,
                generation,
                frame,
                native_id,
                usage: &usage,
                native_clients: &native_clients,
                anchor: &anchor,
                completed_replies: &completed_replies,
                cold_page,
            };
            self.try_apply_cold_unchanged_snapshot(&input, &mut projected)
                .await?
        } else {
            None
        };
        let update = if let Some(res) = cold_result {
            res
        } else {
            self.change_lazy(|saved| {
                let c = saved
                    .conversations
                    .get_mut(id)
                    .context("Claude 会话不存在")?;
                anyhow::ensure!(c.shared && !c.deleted, "会话不使用共享传输");
                let spent_before = c.spent_requests.clone();
                // 用户要求没有后台 job 也可读原生历史；UUID 必须始终是原会话，不能伪造 job 或换 UUID 掩盖恢复失败。
                anyhow::ensure!(
                    !c.resumed || c.native_id == native_id,
                    "原生会话 UUID 不匹配，未替换原历史"
                );
                let initial_import = c.discovered && c.turns.is_empty();
                // 仅当磁盘加载阶段标记了正文侧文件待重建（history_baseline_pending）、懒加载发现侧文件损坏
                // 或原生发现导入时跳过首帧全量 diff，避免新建共享会话首帧空快照提前把 c.resumed 置 true 后误吞首轮单帧快回合。
                let needs_baseline = self
                    .history_baseline_pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(id);
                let baseline_rebuild =
                    c.turns.is_empty() && (c.discovered || needs_baseline || c.turns.was_corrupt());
                c.compaction_anchor = anchor;
                // 同一次快照前后使用同一计时基准，不能仅因后台任务多运行了几毫秒就重发整段历史。
                let view_time = now_ms();
                let previous_view = c.view_at(view_time);
                let (_, perm_settings_event) =
                    apply_snapshot_native_control(id, c, frame, &previous_view);
                let previous_queue = c.queue_snapshot(&self.epoch);
                c.native_id = native_id.into();
                c.native_status = frame["native_status"].clone();
                if let Some(receipts) = frame["background_task_results"].as_array()
                    && let Some(map) = c.native_status.as_object_mut()
                {
                    map.insert("taskReceipts".into(), json!(receipts));
                }
                let usage_changed = c.token_usage != usage;
                c.token_usage = usage.clone();
                c.native_clients = native_clients;
                let pending = frame["pending"].as_array().cloned().unwrap_or_default();
                let raw_messages = frame["messages"].as_array().map(Vec::as_slice);
                let naming_accepted = c.remote_queue.naming_confirmations(
                    &projected,
                    &c.native_clients,
                    &pending,
                    raw_messages,
                );
                let pending_steerings_changed = c.remote_queue.reconcile_with_staged(
                    &self.directory,
                    &mut c.staged_batches,
                    &mut projected,
                    &c.native_clients,
                    &pending,
                    raw_messages,
                );
                let accepted: Vec<_> = pending
                    .into_iter()
                    .filter(|p| p["deliveryConfirmed"] != false)
                    .collect();
                if c.queued_messages != accepted {
                    c.remote_queue.changed();
                }
                c.queued_messages = accepted;
                c.resumed = true;
                restore_shared_images(&c.turns, &mut projected);
                // 首字耗时独立于正文：两份同源投影在比较前补同一数字，单独的首字回执不刷新正文、侧栏和未读。
                let first_tokens_receipt = &frame["first_tokens"];
                // 仅当正文已成功加载且确实存在非空首字回执时才可变更新，避免空回执无条件调 tracked_arcs_mut 标脏 turns 触发重写 SQLite。
                let has_first_tokens = first_tokens_receipt
                    .as_array()
                    .is_some_and(|rows| !rows.is_empty())
                    || first_tokens_receipt["messages"]
                        .as_array()
                        .is_some_and(|rows| !rows.is_empty());
                if has_first_tokens && c.turns.loaded_arc().is_some_and(|slice| !slice.is_empty()) {
                    crate::session_metrics::observe_claude_first_tokens(
                        c.turns.tracked_arcs_mut(),
                        first_tokens_receipt,
                        native_id,
                    );
                }
                crate::session_metrics::retain_claude_first_tokens(&mut projected, &c.turns);
                crate::session_metrics::observe_claude_first_tokens(
                    &mut projected,
                    first_tokens_receipt,
                    native_id,
                );
                tools::retain_command_receipts(&c.turns, &mut projected);
                let reverted = frame.get("history_head").is_some()
                    && c.turns.iter().any(|old| {
                        old["items"].as_array().is_some_and(|items| {
                            items.iter().any(|item| item["type"] == "userMessage")
                        }) && !projected.iter().any(|turn| turn["id"] == old["id"])
                    });
                if reverted {
                    for old in c
                        .turns
                        .iter()
                        .filter(|old| !projected.iter().any(|turn| turn["id"] == old["id"]))
                    {
                        for (request, usage) in TurnRef::new(old)
                            .metrics_requests_map()
                            .into_iter()
                            .flatten()
                        {
                            merge_spent_request(&mut c.spent_requests, request, usage);
                        }
                    }
                }
                let _ = merge_snapshot_retired_usage(c, frame)?;
                if let Some(head) = frame.get("history_head") {
                    c.native_history_head = head.as_str().unwrap_or("").into();
                }
                for turn in &mut projected {
                    // 已确认结束且无回复的输入保留正文与终态；后续新轮次不能让它再次等待启动。
                    if let Some(old) = c.turns.iter().find(|old| {
                        old["id"] == turn["id"] && TurnRef::new(old).native_ended_without_reply()
                    }) && matches!(
                        turn["status"].as_str(),
                        Some("completed" | "pending" | "unknown")
                    ) && turn["items"]
                        .as_array()
                        .is_some_and(|items| items.iter().all(|item| item["type"] == "userMessage"))
                    {
                        turn["status"] = json!("completed");
                        turn["turnCompletedAtMs"] = old["turnCompletedAtMs"].clone();
                        let mut turn_mut = ProtoTurnMut::new(turn);
                        turn_mut.set_native_done(true);
                        turn_mut.set_native_ended_without_reply(true);
                        if TurnRef::new(old).native_withdrawn() {
                            turn_mut.set_native_withdrawn(true);
                        }
                    }
                    if c.turns.iter().any(|old| {
                        old["id"] == turn["id"]
                            && TurnRef::new(old).stop_requested()
                            && !TurnRef::new(old).native_done()
                    }) {
                        ProtoTurnMut::new(turn).set_stop_requested(true);
                        if turn["status"] != "inProgress" {
                            turn["status"] = json!("interrupted");
                        }
                    }
                }
                let completed = projected.iter().any(|t| {
                    matches!(
                        t["status"].as_str(),
                        Some("completed" | "failed" | "interrupted")
                    ) && c
                        .turns
                        .iter()
                        .any(|old| old["id"] == t["id"] && old["status"] == "inProgress")
                });
                // OPT-046（1-b2）：比对轮次相等性时忽略终态轮次的纯运行时 `_process` 代次差异，
                // 并复用前序未变终态轮次的旧 `_process`，避免冷启新 generation 误触全量重写 SQLite。
                preserve_terminal_process_generations(c.turns.as_arcs(), &mut projected);
                let history_changed =
                    !turns_equal_ignoring_terminal_process(c.turns.as_arcs(), &projected);
                if history_changed {
                    // 用户要求服务重启只恢复原生历史，不改变最近会话顺序；
                    // 快照没有可信原生时间戳时保留旧值，不能用服务当前时间伪造活动。
                    if let Some(at) = frame["updated_at"].as_u64() {
                        c.updated_at = c.updated_at.max(at);
                    }
                    // 用户要求已读不因重连、状态变化或预览替换恢复蓝点；首次发现导入不置未读，后续新增正文仍沿用原判断。
                    if track_unread && !initial_import {
                        let repaired = repaired_history_baseline(c.turns.as_arcs(), frame);
                        let has_new = match repaired.as_deref() {
                            Some(baseline) => shared_history_has_new_content(baseline, &projected),
                            None => shared_history_has_new_content(c.turns.as_arcs(), &projected),
                        };
                        c.unread = c.unread || has_new;
                    }
                }
                if !generation.starts_with("native-history-") {
                    c.discovered = false;
                }
                // 冷启动时所有轮次的内部进程代次都会改变。已结束正文完全相同时，不为它重传旧消息。
                let changed_turns: Vec<_> = if history_changed {
                    let recent_old: Vec<_> = c.turns.iter().rev().take(20).collect();
                    projected
                        .iter()
                        .rev()
                        .take(20)
                        .filter(|t| turn_has_visible_change(&recent_old, t))
                        .map(|t| t["id"].clone())
                        .collect()
                } else {
                    vec![]
                };
                let (naming_settled, naming_compactions) = if history_changed
                    && !baseline_rebuild
                    && !reverted
                    && !Self::is_subagent_id(id)
                {
                    crate::conversation_naming::diff_settled_and_compactions(&c.turns, &projected)
                } else {
                    (Vec::new(), Vec::new())
                };
                let subagents_changed = history_changed
                    && !Self::is_subagent_id(id)
                    && subagents::turns_subagent_digest(c.turns.as_arcs())
                        != subagents::turns_subagent_digest(&projected);
                if history_changed {
                    if !projected.is_empty() {
                        self.history_baseline_pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(id);
                    }
                    // 保存裸盘面投影摘要 projected_digest（不含 firstTokenMs 等内存注入字段），
                    // 使含 firstTokenMs 的真实冷会话在后续收到无 first_tokens 的磁盘快照时仍精确命中零击穿快路径。
                    c.projected_turns_digest = projected_digest;
                    c.turns.set(projected);
                } else if !pending_steerings_changed && c.projected_turns_digest != projected_digest
                {
                    c.projected_turns_digest = projected_digest;
                }
                // 用户要求正文不反复出现/隐藏：元数据快照沿用同一预览，同编号正式正文落盘或轮次变化时逐条退役。
                let clear_preview = match (c.live_preview.as_mut(), c.turns.last()) {
                    (Some(preview), Some(turn)) => preview.retain_unsettled(turn),
                    (Some(_), None) => true,
                    (None, _) => false,
                };
                if clear_preview {
                    c.live_preview = None;
                }
                c.remote_queue.observe_turns(&c.turns, &c.native_status);
                c.remote_queue.observe_final_reply(&completed_replies);
                c.remote_queue.observe_compaction(&c.native_control);
                let needs_compaction_restore = c.compaction_model_restore.is_some()
                    && !c.active()
                    && !matches!(
                        c.native_control["compaction"]["state"].as_str(),
                        Some("pending" | "running")
                    )
                    && !c.remote_queue.is_awaiting_compaction();
                let needs_idle_permission_sync = c.has_idle_permission_sync_hint();
                let effective_history_changed = history_changed || pending_steerings_changed;
                let view = c.view_at(view_time);
                let changed = effective_history_changed
                    || previous_view != view
                    || previous_queue != c.queue_snapshot(&self.epoch);
                // 没有变化时不整理发布内容：最近 20 轮的展示副本、全部轮次 ID 和计划都要遍历正文。
                let update = changed.then(|| {
                    c.build_history_update_params(
                        &self.epoch,
                        view_time,
                        effective_history_changed,
                        &changed_turns,
                        completed,
                    )
                });
                // 阶段 0.6 返工（T1）：快照里 `sessionAlive == false` 绝不算 CLI 已退出，
                // 仅作为触发信号交由后台经唯一 `check_cli_state`（`attach_only` 探测宿主）核实真实状态。
                let needs_pending_steering_check = !generation.starts_with("native-history-")
                    && c.native_status["sessionAlive"] == false
                    && c.remote_queue.has_pending_steerings();
                // 回退分支已消耗的用量只能在回退发生时由旧正文算出；写盘前崩溃可能让旧正文先于账本被替换，
                // 所以账本变化时不等合并落盘（用户要求回退不能被当成消费撤销）。
                let ledger_changed = c.spent_requests != spent_before;
                let inst_id = c.config.instance_id();
                let cli_alive = c.native_status["sessionAlive"] == true;
                let refresh_activity = effective_history_changed || c.active();
                Ok((
                    update,
                    usage_changed,
                    reverted,
                    subagents_changed,
                    naming_accepted,
                    naming_settled,
                    naming_compactions,
                    ledger_changed,
                    needs_compaction_restore,
                    needs_idle_permission_sync,
                    perm_settings_event,
                    needs_pending_steering_check,
                    inst_id,
                    cli_alive,
                    refresh_activity,
                ))
            })
            .await?
        };
        let (
            update,
            usage_changed,
            reverted,
            subagents_changed,
            naming_accepted,
            naming_settled,
            naming_compactions,
            ledger_changed,
            needs_compaction_restore,
            needs_idle_permission_sync,
            perm_settings_event,
            needs_pending_steering_check,
            inst_id,
            cli_alive,
            refresh_activity,
        ) = update;
        if !generation.starts_with("native-history-") {
            self.update_actor_cli_alive(id, &inst_id, cli_alive, refresh_activity);
        }
        if reverted || ledger_changed {
            self.flush_or_retry_later().await;
        }
        if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
            for (payload, owner) in naming_accepted {
                controller.engines.conversation_naming().accepted("send", &payload, &json!({
                    "ok":true,"threadId":id,"clientUserMessageId":payload["clientUserMessageId"],
                    "deliveryState":"accepted","confirmed":true
                }), &owner);
            }
            // 按时间正序发射权威回合终态与独立手动 `/compact` 领域事件，消除跨轮队列串消费与倒序快照猜测。
            for settled in naming_settled {
                controller
                    .engines
                    .conversation_naming()
                    .on_turn_settled(id, settled);
            }
            for compaction_id in naming_compactions {
                controller
                    .engines
                    .conversation_naming()
                    .on_standalone_compaction(id, &compaction_id);
            }
        }
        self.observed
            .lock()
            .await
            .insert(id.into(), generation.into());
        let mut requests = BTreeMap::new();
        if let Some(raw_map) = frame["requests"].as_object() {
            let saved = self.saved.lock().await;
            let perm_ctx = saved
                .conversations
                .get(id)
                .filter(|c| !c.deleted)
                .map(claude_permission_context_from_conversation)
                .unwrap_or_default();
            for (request_id, raw) in raw_map {
                requests.insert(
                    request_id.clone(),
                    permission_request_with_context(id, request_id, raw, perm_ctx)?,
                );
            }
        }
        let snapshot_requests: Vec<Value> = requests.values().cloned().collect();
        let mut all_requests = self.requests.lock().await;
        let requests_changed = all_requests.get(id) != Some(&requests);
        all_requests.insert(id.into(), requests);
        drop(all_requests);
        if requests_changed {
            self.requests_changed(id).await;
        }
        if let Some(perm_ev) = perm_settings_event {
            self.publish(json!({ "method": "thread/settings/updated", "params": perm_ev }));
            if !requests_changed {
                self.refresh_pending_approval_hints(id).await;
            }
        }
        // 用户要求沿用网页聊天组件；共享消息按原生 UUID 投影成完整轮次，不把终端画面塞进聊天区。
        if reverted {
            // 显式原生回退沿用已有缓存失效事件；已确认消息的防丢逻辑不能把被回退的旧分支补回来。
            self.publish(json!({"method":"remote/threadReverted","params":{"threadId":id}}));
        }
        if let Some(mut params) = update {
            // 将本帧挂起请求同步写入 thread 视图，避免晚于 remote/requestsChanged 发送的快照覆盖精确等待状态。
            crate::service_history::apply_waiting_requests(
                &mut params["thread"],
                snapshot_requests,
            );
            self.publish(json!({"method":"claude/history/updated","params":params}));
            self.publish(json!({"method":"remote/sidebarChanged","params":{"threadId":id}}));
        }
        if subagents_changed {
            self.publish(json!({"method":"remote/relatedThreadsChanged","params":{"threadId":id}}));
        }
        if usage_changed {
            self.publish(json!({"method":"thread/tokenUsage/updated","params":{"threadId":id,"tokenUsage":usage}}));
        }
        if needs_compaction_restore && let Some(service) = self.weak.upgrade() {
            let thread_id = id.to_owned();
            tokio::spawn(async move {
                service
                    .restore_compaction_model_background(&thread_id)
                    .await;
            });
        }
        if needs_idle_permission_sync && let Some(service) = self.weak.upgrade() {
            let thread_id = id.to_owned();
            tokio::spawn(async move {
                service.sync_pending_permission_background(&thread_id).await;
            });
        }
        if needs_pending_steering_check && let Some(service) = self.weak.upgrade() {
            service.spawn_verify_pending_steerings(id.to_owned());
        }
        Ok(())
    }

    pub(super) async fn ingest_shared_preview(
        &self,
        id: &str,
        generation: &str,
        frame: &Value,
    ) -> anyhow::Result<()> {
        if self
            .processes
            .lock()
            .await
            .get(id)
            .is_none_or(|p| p.channel.generation != generation)
        {
            return Ok(());
        }
        let (Some(native_user_id), Some(message_id), Some(entries)) = (
            frame["native_user_id"]
                .as_str()
                .filter(|value| !value.is_empty()),
            frame["message_id"]
                .as_str()
                .filter(|value| !value.is_empty()),
            frame["items"].as_array().filter(|items| !items.is_empty()),
        ) else {
            return Ok(());
        };
        let mut saved = self.saved.lock().await;
        let Some(c) = saved
            .conversations
            .get(id)
            .filter(|c| c.shared && !c.deleted)
        else {
            return Ok(());
        };
        let Some(turn) = c.turns.last().filter(|turn| {
            let turn_ref = TurnRef::new(turn);
            turn["status"] == "inProgress"
                && !turn_ref.native_done()
                && turn_ref.process() == Some(generation)
                && turn_ref.native_user_id() == Some(native_user_id)
        }) else {
            return Ok(());
        };
        let turn_id = turn["id"].clone();
        let existing_preview = c.live_preview.as_ref().filter(|prev| prev.matches(turn));
        let mut accepted: Vec<(String, String)> = Vec::new();
        for entry in entries {
            let (Some(block_index), Some(text)) = (entry["index"].as_u64(), entry["text"].as_str())
            else {
                continue;
            };
            // 预览最多 64 KiB，超过时等待正式历史；不把未落盘流式数据扩展成无界正文。
            if text.trim().is_empty() || text.len() > 64 * 1024 {
                continue;
            }
            let item_id = format!("{message_id}-{block_index}");
            if accepted.iter().any(|(seen_id, _)| seen_id == &item_id) {
                continue;
            }
            // 迟到的流式内容不能覆盖正式正文：同编号条目已完成，或文字不是接着现有内容往下写（变短或内容不同），直接忽略。
            if let Some(canonical) = turn["items"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|item| item["id"] == item_id)
            {
                if canonical["status"] != "inProgress" {
                    continue;
                }
                if let Some(existing_text) = canonical["text"].as_str()
                    && (text.len() <= existing_text.len() || !text.starts_with(existing_text))
                {
                    continue;
                }
            }
            if let Some(prev_text) = existing_preview.and_then(|prev| prev.text_for(&item_id))
                && (text.len() <= prev_text.len() || !text.starts_with(prev_text))
            {
                continue;
            }
            accepted.push((item_id, text.to_owned()));
        }
        if accepted.is_empty() {
            return Ok(());
        }
        // 实时正文只属于当前连接的内存视图（`live_preview` 不序列化），不记入改动，避免每个流式帧都触发落盘。
        let Some(c) = saved.conversations.get_mut_silent(id) else {
            return Ok(());
        };
        let preview =
            match c.live_preview.as_mut().filter(|prev| {
                prev.generation == generation && prev.native_user_id == native_user_id
            }) {
                Some(prev) => prev,
                None => c.live_preview.insert(SharedPreview {
                    generation: generation.into(),
                    native_user_id: native_user_id.into(),
                    items: Vec::new(),
                }),
            };
        for (item_id, text) in &accepted {
            preview.upsert(item_id.clone(), text.clone());
        }
        // 在释放 saved 写锁前同步更新只读快照并发出 item/updated（与 AGY 一致），避免与正式快照先后颠倒；
        // 内联 item 字段结构以便 E20 推送契约指纹独立追踪流式推送字段变更。
        self.saved.publish(&saved);
        self.saved.suppress_drop_publish();
        for (item_id, text) in accepted {
            self.publish(json!({
                "method": "item/updated",
                "params": {
                    "threadId": id,
                    "turnId": turn_id,
                    "item": {
                        "id": item_id,
                        "type": "agentMessage",
                        "text": text,
                        "status": "inProgress",
                    }
                }
            }));
        }
        drop(saved);
        Ok(())
    }

    pub(super) async fn finish(
        &self,
        id: &str,
        failure: Option<&str>,
        interrupted: bool,
        generation: Option<&str>,
    ) -> anyhow::Result<()> {
        if self.deletions.confirmed_thread(id) {
            return Ok(());
        }
        if id.is_empty() {
            return Ok(());
        }
        if !self.saved.read_snapshot().get(id).is_some_and(|c| {
            c.active()
                && generation.is_none_or(|g| {
                    c.turns
                        .last()
                        .is_some_and(|t| TurnRef::new(t).process() == Some(g))
                })
        }) {
            return Ok(());
        }
        let settled = self
            .change(|saved| {
                let Some(c) = saved.conversations.get_mut(id).filter(|c| !c.deleted) else {
                    return Ok(None);
                };
                let raw_turn = {
                    let Some(turn) = c
                        .turns
                        .last_mut()
                        .filter(|t| is_in_progress_turn_for_generation(t, generation))
                    else {
                        return Ok(None);
                    };
                    let interrupted = interrupted || TurnRef::new(turn).stop_requested();
                    turn["status"] = json!(if interrupted {
                        "interrupted"
                    } else if failure.is_some() {
                        "failed"
                    } else {
                        "completed"
                    });
                    turn["turnCompletedAtMs"] = json!(now_ms());
                    if let Some(message) = failure {
                        turn["error"] = json!({"message":message});
                    }
                    for item in turn["items"].as_array_mut().into_iter().flatten() {
                        if item["status"] == "inProgress" {
                            item["status"] = json!(if interrupted {
                                "interrupted"
                            } else {
                                "completed"
                            });
                        }
                    }
                    turn.clone()
                };
                c.updated_at = now_ms();
                c.unread = true;
                // 广播 turn/completed 必须与 history/claude_history_updated 同样走 displayed_turn 清洗，
                // 防止 12 个轮次/条目级内部字段进入 WS/SSE 与 Journal 回放缓存。
                let displayed_turn = c.displayed_turn(&raw_turn);
                Ok(Some((raw_turn, displayed_turn)))
            })
            .await?;
        self.requests.lock().await.remove(id);
        self.requests_changed(id).await;
        if let Some((raw_turn, displayed_turn)) = settled {
            if let Some(controller) = self.controller.get().and_then(Weak::upgrade) {
                controller.engines.conversation_naming().on_turn_settled(
                    id,
                    crate::conversation_naming::SettledTurn::from_turn(&raw_turn, None),
                );
            }
            self.publish(
                json!({"method":"turn/completed","params":{"threadId":id,"turn":displayed_turn}}),
            );
        }
        Ok(())
    }

    /// 进程读循环断开且无更新进程接替时，若会话已非活跃但仍残留 `pending` 权限变更，
    /// 结清本地持久化状态并主动广播 `thread/settings/updated` 与挂起审批提示刷新。
    pub(super) async fn settle_pending_permission_on_disconnect(&self, id: &str) {
        let has_pending = self.saved.read_snapshot().get(id).is_some_and(|c| {
            !c.deleted
                && !c.active()
                && c.native_control["settings"]["changes"]["permissionMode"]["state"].as_str()
                    == Some("pending")
        });
        if !has_pending {
            return;
        }
        let Ok(settled_event) = self
            .change(|saved| {
                let Some(c) = saved.conversations.get_mut(id) else {
                    return Ok(None);
                };
                if !c.settle_pending_permission_when_inactive() {
                    return Ok(None);
                }
                Ok(Some(json!({
                    "ok": true,
                    "threadId": id,
                    "instanceId": c.config.instance_id(),
                    "permissionMode": c.permission_mode,
                    "permissionRevision": c.permission_revision,
                    "permissionPending": false,
                    "nativePermissionMode": c.native_control["settings"]["permissionMode"],
                    "nativeSettings": c.native_control["settings"],
                    "appliesTo": "immediate",
                })))
            })
            .await
        else {
            return;
        };
        if let Some(event) = settled_event {
            self.publish(json!({"method": "thread/settings/updated", "params": event}));
            self.refresh_pending_approval_hints(id).await;
        }
    }

    /// 会话权限在挂起审批期间发生切换或撤回时，按最新会话权限上下文重算挂起 `can_use_tool` 请求的 `approvalHeaderHint` 并推送刷新。
    pub(super) async fn refresh_pending_approval_hints(&self, id: &str) {
        let changed = {
            let saved = self.saved.lock().await;
            let Some(c) = saved.conversations.get(id).filter(|c| !c.deleted) else {
                return;
            };
            let perm_ctx = claude_permission_context_from_conversation(c);
            let mut all_requests = self.requests.lock().await;
            let Some(thread_requests) = all_requests.get_mut(id) else {
                return;
            };
            let mut any_changed = false;
            for (request_id, existing) in thread_requests.iter_mut() {
                let Some(raw) = FrameRef::new(existing).claude_request().cloned() else {
                    continue;
                };
                if raw["subtype"] != "can_use_tool" || raw["tool_name"] == "AskUserQuestion" {
                    continue;
                }
                if let Ok(rebuilt) = permission_request_with_context(id, request_id, &raw, perm_ctx)
                    && *existing != rebuilt
                {
                    *existing = rebuilt;
                    any_changed = true;
                }
            }
            any_changed
        };
        if changed {
            self.requests_changed(id).await;
        }
    }

    pub(super) async fn requests_changed(&self, id: &str) {
        let guard = self.requests.lock().await;
        let requests = public_requests(
            guard
                .get(id)
                .map(|r| r.values().cloned().collect())
                .unwrap_or_default(),
        );
        let revision = self.request_revision.fetch_add(1, Ordering::AcqRel) + 1;
        drop(guard);
        self.publish(json!({"method":"remote/requestsChanged","params":{
            "threadId":id,"requests":requests,"requestsKnown":true,
            "requestsEpoch":self.epoch,"requestsRevision":revision}}));
    }

    pub(super) async fn respond(
        &self,
        id: &str,
        payload: &Value,
        authorization: &HarnessAuthorization,
    ) -> anyhow::Result<Value> {
        let request_id = payload["requestId"]
            .as_str()
            .context("缺少 Claude 审批 ID")?;
        let request = self
            .requests
            .lock()
            .await
            .get(id)
            .and_then(|r| r.get(request_id))
            .cloned()
            .ok_or_else(|| error(409, "Claude 请求已经结束，请刷新会话"))?;
        let process = self
            .processes
            .lock()
            .await
            .get(id)
            .cloned()
            .context("Claude 进程已退出")?;
        let original = FrameRef::new(&request)
            .claude_request()
            .unwrap_or(&Value::Null);
        if original["nativeQuestion"].is_object()
            && original["nativeQuestion"]["state"] != "waiting"
        {
            return Err(error(409, "回答已经提交，正在核对原生结果，不会重复提交"));
        }
        if original["subtype"] == "native_dialog"
            && (original["dialog"]["remoteSupported"] != true
                || original["dialog"]["state"] != "waiting"
                || !matches!(payload["decision"].as_str(), Some("accept" | "decline")))
        {
            return Err(error(
                409,
                "该原生确认已提交或需在 Claude CLI 中处理，请重新读取状态",
            ));
        }
        // 用户要求网页只能关闭终端回退菜单（decline），不能从网页确认回退。
        if original["subtype"] == "native_dialog"
            && original["dialog"]["kind"] == "rewind"
            && payload["decision"] != "decline"
        {
            return Err(error(
                409,
                "网页只能关闭终端回退菜单，确认回退请在原版 Claude CLI 中操作",
            ));
        }
        let response = if request["method"] == "item/tool/requestUserInput" {
            let answers = payload["response"]["answers"]
                .as_object()
                .context("问题回答格式无效")?;
            let mut values = serde_json::Map::new();
            for question in original["input"]["questions"]
                .as_array()
                .context("Claude 问题格式无效")?
            {
                let key = question["question"]
                    .as_str()
                    .context("Claude 问题缺少文字")?;
                let answer = answers
                    .get(key)
                    .and_then(|a| a["answers"].as_array())
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .filter(|answer| !answer.trim().is_empty())
                    .context("请回答所有问题")?;
                values.insert(key.into(), json!(answer));
            }
            let mut input = original["input"].clone();
            input["answers"] = json!(values);
            json!({"behavior":"allow","updatedInput":input})
        } else {
            let mut response = if original["subtype"] != "native_dialog"
                && let Some(option_id) = payload["optionId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                // OPT-020 安全白名单：从挂起请求内部白名单解析原生 `can_use_tool` 回复（含 `updatedPermissions` 与 `interrupt`），
                // 防止前端自由伪造写盘规则。
                let mut resolved =
                    crate::approval_view::resolve_private_option_payload(&request, option_id)
                        .ok_or_else(|| error(400, "此 Claude 审批请求不允许该选项"))?
                        .clone();
                if resolved["behavior"] == "allow" {
                    resolved["updatedInput"] = original["input"].clone();
                }
                resolved
            } else {
                match payload["decision"].as_str() {
                    Some("accept") => json!({"behavior":"allow","updatedInput":original["input"]}),
                    Some("decline" | "cancel") => {
                        json!({"behavior":"deny","message":"用户拒绝本次操作",
                        "interrupt":payload["decision"]=="cancel"})
                    }
                    _ => return Err(error(400, "Claude 仅支持本次允许、拒绝或取消")),
                }
            };
            // 计划审批：批准时带所选原生编号，拒绝时带修改意见；只发给共享连接端，不进入 print 控制协议。
            if original["subtype"] == "native_dialog" && original["dialog"]["kind"] == "plan" {
                response["option"] = payload["option"].clone();
                response["feedback"] = payload["feedback"].clone();
            }
            response
        };
        let response = json!({"subtype":"success","request_id":request_id,"response":response});
        if process.shared {
            process
                .control(
                    json!({"subtype":"shared_answer","response":response}),
                    Some(authorization),
                )
                .await?;
        } else {
            process
                .write(
                    json!({"type":"control_response","response":response}),
                    Some(authorization),
                )
                .await?;
        }
        if let Some(requests) = self.requests.lock().await.get_mut(id) {
            requests.remove(request_id);
        }
        self.requests_changed(id).await;
        Ok(json!({"ok":true,"threadId":id,"requestId":request_id,"approvalState":"submitted"}))
    }
}
